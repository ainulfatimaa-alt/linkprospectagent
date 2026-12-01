import { createHash } from 'node:crypto';
import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { LinkedInSessionService } from '../linkedin/linkedin-session.service';
import type { LinkedInProvider, LinkedInThreadMessage } from '../providers';
import type { ConnectionRepository } from '../database/repositories/connection.repository';
import type { SyncStateRepository } from '../database/repositories/sync-state.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ConversationRepository } from '../database/repositories/conversation.repository';
import type { FollowUpService } from '../followups/followup.service';
import type { SendLock } from '../outreach/send-lock';
import type { ConnectionRecord, ConnectionSyncStatus, ConversationSummary } from '../../shared/types/connections';
import type { LinkedInAccountState } from '../../shared/types/linkedin';
import type { ProspectRecord } from '../../shared/types/prospect';
import { HISTORY_EMPTY_UNVERIFIED_REASON, HISTORY_EXISTING_UNREAD_REASON, HISTORY_UNSETTLED_REASON, OUTREACH_ACTIONS, REPLY_RECONCILE_AFTER_HOURS, REPLY_RECONCILE_BATCH } from '../../shared/constants/app';
import { toBusinessDate } from '../../shared/utils/time';
import { normalizeLinkedInProfileUrl } from '../../shared/utils/linkedin-url';
import { AppError, NotFoundError, ValidationError, describeError } from '../errors';
import { isUnsafeAutomationState } from '../linkedin/pause-policy';
import { CONNECTIONS_PAGE_TIMEOUT_MS, HISTORY_READ_TIMEOUT_MS, describeTimeout, withReadDeadline } from '../linkedin/read-deadline';
import { classifyConversation, summariseThread, type Classification } from './conversation-classifier';

export interface ConnectionSyncDeps {
  provider: LinkedInProvider;
  session: LinkedInSessionService;
  settings: SettingsService;
  connections: ConnectionRepository;
  syncState: SyncStateRepository;
  prospects: ProspectRepository;
  messages: MessageRepository;
  conversations: ConversationRepository;
  followUps: FollowUpService;
  activity: ActivityService;
  /** Shared browser lock (sends and sync never overlap). */
  lock: SendLock;
  now?: () => Date;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  /** Intra-batch pacing wait; tests inject an immediate resolver. */
  waitFn?: (ms: number) => Promise<void>;
  /** Upper bound per browser read (tests shorten it). Defaults: HISTORY_READ_TIMEOUT_MS / CONNECTIONS_PAGE_TIMEOUT_MS. */
  readTimeouts?: { historyMs?: number; connectionsPageMs?: number };
}

/** Hard caps for one explicit batch: never an unlimited / all-at-once pass. */
export const MAX_DISCOVERY_BATCH = 50;
export const MAX_HISTORY_BATCH = 25;

export interface ExplicitBatchOptions {
  /**
   * Consulted before each further thread is opened. Returning false ends the
   * batch after the thread in progress (its result is already persisted).
   * The scheduler uses it so replenishment stops as soon as the campaign is
   * no longer RUNNING or the session is no longer healthy.
   */
  shouldContinue?: () => boolean;
}

/**
 * Conservative, resumable discovery of the client's existing 1st-degree
 * connections and their conversation state.
 *
 * Phase "connections": one batch of the connections list per tick (cursor =
 * offset, persisted after every batch). Phase "conversations": a handful of
 * threads per tick, one at a time, each persisted immediately. The loop
 * never opens the browser or logs in, holds the shared browser lock while a
 * batch runs (so no send can interleave), waits between batches, and pauses
 * itself on any non-CONNECTED state. After a restart it continues from the
 * persisted cursor and from the first connection whose thread is unread.
 */
export class ConnectionSyncService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private loopActive = false;
  /** Set by pause(): the batch in progress stops after the connection it is on (its result is already persisted). */
  private abortBatch = false;
  private batchInFlight: Promise<void> | null = null;
  private nextBatchAt: string | null = null;
  /** Reason the explicit batch in progress was stopped (pause / failure), null while it is healthy. */
  private batchProblem: string | null = null;
  private lastBatchOutcome: ConnectionSyncStatus['lastBatchOutcome'] = null;
  /** Browser reads that overran their deadline and are still running; the browser lock is held until they settle. */
  private stragglers: Promise<unknown>[] = [];
  /** Set while the lock is held for a timed-out read that has not ended yet. */
  private stuckRead: Promise<void> | null = null;
  private readonly now: () => Date;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  constructor(private readonly deps: ConnectionSyncDeps) {
    this.now = deps.now ?? (() => new Date());
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
  }

  getStatus(): ConnectionSyncStatus {
    const st = this.deps.syncState.get();
    const s = this.deps.settings.getAll();
    return {
      status: st.status,
      phase: st.phase,
      cursor: { offset: st.cursor_offset, lastSlug: st.cursor_last_slug },
      connectionsDiscovered: st.connections_discovered,
      conversationsInspected: st.conversations_inspected,
      conversationsPending: this.deps.connections.countPendingHistory(),
      batchesRun: st.batches_run,
      lastBatchAt: st.last_batch_at,
      nextBatchAt: this.loopActive ? this.nextBatchAt : null,
      lastError: st.last_error,
      pausedReason: st.paused_reason,
      startedAt: st.started_at,
      completedAt: st.completed_at,
      batchInProgress: this.batchInFlight !== null,
      batchSize: s.connectionSyncBatchSize,
      historyBatchSize: s.conversationSyncBatchSize,
      historyChecked: this.deps.connections.count() - this.deps.connections.countPendingHistory(),
      listComplete: st.phase === 'conversations' || st.status === 'completed',
      lastBatchOutcome: this.lastBatchOutcome,
      batchDelaySeconds: s.connectionSyncBatchDelaySeconds
    };
  }

  /** True while the operator's automatic sync loop is scheduled; replenishment yields to it instead of double-driving the cursor. */
  isLoopActive(): boolean {
    return this.loopActive;
  }

  /** Start (or restart from the saved cursor if paused/idle). Never resets discovered data. */
  start(): ConnectionSyncStatus {
    const st = this.deps.syncState.get();
    if (st.status === 'completed') {
      // A new full pass: re-scan the list from the top (dedupe keeps existing rows) and re-inspect nothing already inspected.
      this.deps.syncState.update({ status: 'running', phase: 'connections', cursor_offset: 0, cursor_last_slug: null, paused_reason: null, last_error: null, started_at: this.now().toISOString(), completed_at: null });
    } else {
      this.deps.syncState.update({ status: 'running', paused_reason: null, last_error: null, started_at: st.started_at ?? this.now().toISOString() });
    }
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_STARTED, `Connection sync ${st.cursor_offset > 0 || st.phase === 'conversations' ? 'resumed' : 'started'} (phase ${this.deps.syncState.get().phase}, offset ${this.deps.syncState.get().cursor_offset}).`, {
      metadata: { phase: st.phase, offset: st.cursor_offset }
    });
    this.loopActive = true;
    this.schedule(1_000);
    return this.getStatus();
  }

  resume(): ConnectionSyncStatus {
    return this.start();
  }

  /**
   * Stop the automatic loop and record why. `force` also records the reason
   * when the loop was not running (an explicit batch hit a safety state), so
   * the UI always shows what stopped the last operation.
   */
  pause(reason = 'Paused by the operator.', force = false): ConnectionSyncStatus {
    this.loopActive = false;
    this.abortBatch = true;
    this.batchProblem = reason;
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    this.nextBatchAt = null;
    const st = this.deps.syncState.get();
    if (st.status === 'running' || force) {
      this.deps.syncState.update({ status: 'paused', paused_reason: reason });
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_PAUSED, `Connection sync paused: ${reason}`, { metadata: { phase: st.phase, offset: st.cursor_offset } });
    }
    return this.getStatus();
  }

  stop(): void {
    this.loopActive = false;
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
  }

  /** Run exactly one batch now (still fully guarded). Used by the UI and tests. */
  async runBatch(): Promise<ConnectionSyncStatus> {
    if (this.batchInFlight) await this.batchInFlight;
    else {
      this.batchInFlight = this.batch().finally(() => {
        this.batchInFlight = null;
      });
      await this.batchInFlight;
    }
    return this.getStatus();
  }

  /**
   * Explicit operator action: read ONE more page of the connections list
   * from the saved cursor (default = the configured batch size, never more
   * than MAX_DISCOVERY_BATCH). Independent of the automatic loop and of the
   * phase, so a partially discovered list can be worked on. Read-only.
   */
  async runDiscoveryBatch(batchSize?: number): Promise<ConnectionSyncStatus> {
    const size = this.checkedSize(batchSize ?? this.deps.settings.get('connectionSyncBatchSize'), MAX_DISCOVERY_BATCH, 'discovery');
    return this.explicitBatch(() => this.connectionsBatch(size));
  }

  /**
   * Explicit operator action: read the conversation of the next N
   * discovered-but-unchecked connections (default = the configured
   * conversation batch size, never more than MAX_HISTORY_BATCH) and
   * classify each one; every result is persisted before the next thread is
   * opened. Read-only; never drafts or sends.
   */
  async runHistoryBatch(batchSize?: number, opts: ExplicitBatchOptions = {}): Promise<ConnectionSyncStatus> {
    const size = this.checkedSize(batchSize ?? this.deps.settings.get('conversationSyncBatchSize'), MAX_HISTORY_BATCH, 'history');
    return this.explicitBatch(() => this.conversationsBatch(size, { explicit: true, shouldContinue: opts.shouldContinue }));
  }

  /**
   * Explicit / scheduler action: re-read, through the settled history reader,
   * up to N conversations classified INBOUND_REPLY or ACTIVE_CONVERSATION
   * whose last history read is older than REPLY_RECONCILE_AFTER_HOURS. The
   * operator replies to those on LinkedIn by hand; re-reading lets the normal
   * classification path (persistClassification) record the newer outbound
   * message and move the prospect from WAITING_FOR_APPROVAL to the matching
   * waiting-for-reply state. Read-only: nothing is approved, drafted or sent.
   */
  async runReconcileBatch(limit: number = REPLY_RECONCILE_BATCH, opts: ExplicitBatchOptions = {}): Promise<ConnectionSyncStatus> {
    const size = this.checkedSize(limit, MAX_HISTORY_BATCH, 'reconcile');
    return this.explicitBatch(() => this.reconcileBatch(size, opts));
  }

  /**
   * Explicit operator action: re-read, through the settled history reader
   * (thread-settle.ts), the next N connections whose history is not yet
   * trustworthy (ConnectionRepository.listReverifyCandidates): rows still
   * classified NEVER_CONTACTED by the pre-fix single-read reader (migration
   * 008: history_verified_settled = 0) and rows UNCLEAR only because an empty
   * read never settled (HISTORY_UNSETTLED_REASON). Nothing else is ever
   * revisited - not a state reached because messages were found, not a
   * recipient/profile problem, not a do-not-contact row. Those rows are
   * already discovered, so the ordinary history batch never returns them.
   * Each result is persisted through persistClassification before the next
   * thread is opened: a settled result replaces the previous classification,
   * sets history_verified_settled = 1 and clears the review flag only for a
   * genuinely settled NEVER_CONTACTED; a still-unsettled read stays UNCLEAR /
   * NEEDS_REVIEW. Read-only; never drafts or sends.
   */
  async runReverifyBatch(batchSize?: number, opts: ExplicitBatchOptions = {}): Promise<ConnectionSyncStatus> {
    const size = this.checkedSize(batchSize ?? this.deps.settings.get('conversationSyncBatchSize'), MAX_HISTORY_BATCH, 'history');
    return this.explicitBatch(() => this.reverifyBatch(size, opts));
  }

  private checkedSize(size: number, max: number, what: string): number {
    if (!Number.isInteger(size) || size < 1 || size > max) throw new ValidationError(`A ${what} batch must be between 1 and ${max} connections.`, [`Requested: ${String(size)}`]);
    return size;
  }

  /** Same guards as the loop (pause flag, live LinkedIn re-check, shared browser lock) around one explicit batch. */
  private async explicitBatch(work: () => Promise<void>): Promise<ConnectionSyncStatus> {
    if (this.batchInFlight) {
      await this.batchInFlight;
      return this.getStatus();
    }
    this.batchProblem = null;
    this.batchInFlight = (async () => {
      if (this.deps.settings.get('pauseAutomation')) {
        this.pause('Automation is paused (pauseAutomation).', true);
        return;
      }
      const session = await this.deps.session.verifyForAutomation();
      if (!session.browserOpen || session.state !== 'CONNECTED' || session.sessionPaused) {
        this.pause(`LinkedIn is not ready (${session.state}${session.sessionPaused ? ', session paused' : ''}). Open LinkedIn Login / Check Connection, then try again.`, true);
        return;
      }
      if (this.stuckRead) throw new AppError('BROWSER_BUSY', 'The last LinkedIn read timed out and is still running in the browser. Wait for it to end (or close the LinkedIn browser), then try again.');
      const release = this.deps.lock.tryAcquire('sync');
      if (!release) throw new AppError('BROWSER_BUSY', 'The LinkedIn browser is busy with a send. Try again in a moment.');
      this.abortBatch = false;
      try {
        this.deps.syncState.update({ last_error: null });
        await work();
      } catch (err) {
        const msg = err instanceof AppError ? err.userMessage : describeError(err);
        this.deps.syncState.update({ last_error: msg });
        this.deps.activity.error('linkedin', 'CONNECTION_SYNC_ERROR', `Connection sync batch failed: ${msg}`, { cause: err });
        this.pause(`Batch failed: ${msg}`, true);
      } finally {
        this.releaseAfterStragglers(release);
      }
    })().finally(() => {
      this.batchInFlight = null;
      this.lastBatchOutcome = { ok: this.batchProblem === null, reason: this.batchProblem, at: this.now().toISOString() };
    });
    await this.batchInFlight;
    return this.getStatus();
  }

  /** Operator marks a connection do-not-contact (or clears it). Propagates to the prospect and any live candidate. */
  setDoNotContact(connectionId: number, on: boolean, reason: string | null): ConnectionRecord {
    const c = this.deps.connections.get(connectionId);
    if (!c) throw new NotFoundError(`Connection #${connectionId} was not found.`);
    this.deps.connections.setDoNotContact(connectionId, on, reason);
    if (c.prospectId) {
      this.deps.prospects.setDoNotContact(c.prospectId, on, reason);
      if (on) this.deps.followUps.cancelForProspect(c.prospectId, 'OPTED_OUT', reason ?? 'Marked do-not-contact.');
    }
    this.deps.activity.log({
      category: 'linkedin',
      action: on ? OUTREACH_ACTIONS.DO_NOT_CONTACT_SET : OUTREACH_ACTIONS.DO_NOT_CONTACT_CLEARED,
      severity: on ? 'warning' : 'info',
      summary: `${c.fullName || c.linkedinProfileUrl}: do-not-contact ${on ? 'set' : 'cleared'}${reason ? ` (${reason})` : ''}.`,
      entityType: c.prospectId ? 'prospect' : 'connection',
      entityId: String(c.prospectId ?? c.id),
      metadata: { connectionId: c.id, prospectId: c.prospectId, reason }
    });
    const updated = this.deps.connections.get(connectionId);
    if (!updated) throw new NotFoundError(`Connection #${connectionId} was not found.`);
    return updated;
  }

  /** Operator reviewed an UNCLEAR / manual-review connection and confirms it may be worked automatically. */
  markEligible(connectionId: number): ConnectionRecord {
    const c = this.deps.connections.get(connectionId);
    if (!c) throw new NotFoundError(`Connection #${connectionId} was not found.`);
    if (c.doNotContact) throw new AppError('DO_NOT_CONTACT', 'Clear do-not-contact first.');
    const prospect = c.prospectId ? this.deps.prospects.get(c.prospectId) : null;
    const stage = prospect?.conversationStage ?? 0;
    const state = stage > 0 ? 'OUTBOUND_NO_REPLY' : 'NEVER_CONTACTED';
    this.deps.connections.setStateAndAction(c.id, state, stage > 0 ? 'followup_candidate' : 'first_message', 'Reviewed by the operator and marked eligible.');
    if (prospect) {
      this.deps.prospects.setRequiresReview(prospect.id, false, null);
      if (stage > 0) this.deps.followUps.ensureCandidate(prospect, c.id, 'Operator marked eligible after review.');
    }
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONVERSATION_CLASSIFIED, `${c.fullName || c.linkedinProfileUrl} marked eligible by the operator (${state}).`, {
      entityType: c.prospectId ? 'prospect' : 'connection',
      entityId: String(c.prospectId ?? c.id),
      metadata: { connectionId: c.id, prospectId: c.prospectId, state }
    });
    const updated = this.deps.connections.get(connectionId);
    if (!updated) throw new NotFoundError(`Connection #${connectionId} was not found.`);
    return updated;
  }

  conversationSummary(connectionId: number): ConversationSummary {
    const c = this.deps.connections.get(connectionId);
    if (!c) throw new NotFoundError(`Connection #${connectionId} was not found.`);
    const prospect = c.prospectId ? this.deps.prospects.get(c.prospectId) : null;
    return {
      connection: c,
      prospectId: c.prospectId,
      state: c.conversationState,
      reason: c.classificationReason,
      stage: prospect?.conversationStage ?? 0,
      messages: c.prospectId ? this.deps.messages.listHistory(c.prospectId) : []
    };
  }

  // ---------------------------------------------------------------------------

  private schedule(delayMs: number): void {
    if (!this.loopActive) return;
    if (this.timer) this.clearTimeoutFn(this.timer);
    this.nextBatchAt = new Date(this.now().getTime() + delayMs).toISOString();
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      void this.runBatch().finally(() => {
        const st = this.deps.syncState.get();
        if (st.status === 'running' && this.loopActive) this.schedule(this.deps.settings.get('connectionSyncBatchDelaySeconds') * 1000);
      });
    }, delayMs);
  }

  private async batch(): Promise<void> {
    const st = this.deps.syncState.get();
    if (st.status !== 'running') return;
    if (this.deps.settings.get('pauseAutomation')) {
      this.pause('Automation is paused (pauseAutomation).');
      return;
    }
    // Live re-check; never opens the browser.
    const session = await this.deps.session.verifyForAutomation();
    if (!session.browserOpen || session.state !== 'CONNECTED' || session.sessionPaused) {
      this.pause(`LinkedIn is not ready (${session.state}${session.sessionPaused ? ', session paused' : ''}). Open LinkedIn Login / Check Connection, then resume.`);
      return;
    }
    const release = this.deps.lock.tryAcquire('sync');
    if (!release) return; // a send is in the browser; try again next tick
    try {
      this.abortBatch = false;
      if (st.phase === 'connections') await this.connectionsBatch(this.deps.settings.get('connectionSyncBatchSize'));
      else await this.conversationsBatch(this.deps.settings.get('conversationSyncBatchSize'));
    } catch (err) {
      const msg = err instanceof AppError ? err.userMessage : describeError(err);
      this.deps.syncState.update({ last_error: msg });
      this.deps.activity.error('linkedin', 'CONNECTION_SYNC_ERROR', `Connection sync batch failed: ${msg}`, { cause: err });
      this.pause(`Batch failed: ${msg}`);
    } finally {
      this.releaseAfterStragglers(release);
    }
  }

  /**
   * Releases the shared browser lock now, or - when a read overran its deadline and is still running in the
   * browser - only once that read settles, so a send can never start on a page that is still busy.
   */
  private releaseAfterStragglers(release: () => void): void {
    if (this.stragglers.length === 0) {
      release();
      return;
    }
    const pending = this.stragglers;
    this.stragglers = [];
    this.stuckRead = Promise.all(pending).then(() => undefined).finally(() => {
      this.stuckRead = null;
      release();
    });
  }

  private timedOut(reason: string): void {
    this.deps.activity.error('linkedin', 'CONNECTION_SYNC_TIMEOUT', `Connection sync read timed out: ${reason}`, { metadata: { phase: this.deps.syncState.get().phase } });
    this.deps.syncState.update({ last_error: reason });
    this.pause(`Read timed out. ${reason}`, true);
  }

  /** True while a timed-out read still occupies the browser (the lock is held until it ends). */
  get browserReadStuck(): boolean {
    return this.stuckRead !== null || this.stragglers.length > 0;
  }

  private async connectionsBatch(batchSize: number): Promise<void> {
    const st = this.deps.syncState.get();
    const pageMs = this.deps.readTimeouts?.connectionsPageMs ?? CONNECTIONS_PAGE_TIMEOUT_MS;
    const read = await withReadDeadline(this.deps.provider.getExistingConnections({ offset: st.cursor_offset, lastSlug: st.cursor_last_slug }, batchSize), pageMs);
    if (read.timedOut) {
      this.stragglers.push(read.pending);
      this.timedOut(`Reading the connections list did not finish within ${describeTimeout(pageMs)}. Nothing from that read was saved; the cursor is unchanged.`);
      return;
    }
    const page = read.value;
    this.observeState(page.accountState);
    if (!page.ok) {
      this.pause(`Could not read the connections list (${page.code}): ${page.message}`, true);
      return;
    }
    const nowIso = this.now().toISOString();
    let created = 0;
    let skipped = 0;
    for (const raw of page.items) {
      const normalised = normalizeLinkedInProfileUrl(raw.profileUrl);
      if (!normalised.ok) {
        skipped++;
        continue;
      }
      const item = { ...raw, profileUrl: normalised.value.url };
      const parts = item.fullName.split(/\s+/).filter(Boolean);
      const { record, created: isNew } = this.deps.connections.upsert({
        linkedinProfileUrl: item.profileUrl,
        fullName: item.fullName,
        firstName: parts[0] ?? '',
        lastName: parts.slice(1).join(' '),
        headline: item.headline ?? '',
        companyName: companyFromHeadline(item.headline),
        connectedOn: item.connectedOn ?? null,
        syncedAt: nowIso
      });
      // Never duplicate an existing prospect: link by canonical URL.
      const existingProspect = this.deps.prospects.getByUrl(item.profileUrl);
      if (existingProspect && record.prospectId !== existingProspect.id) {
        this.deps.connections.linkProspect(record.id, existingProspect.id);
        this.deps.prospects.linkConnection(existingProspect.id, record.id);
      }
      if (isNew) {
        created++;
        this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_DISCOVERED, `Connection discovered: ${item.fullName || item.profileUrl}.`, {
          entityType: 'connection',
          entityId: String(record.id),
          metadata: { connectionId: record.id, url: item.profileUrl, linkedProspectId: existingProspect?.id ?? null }
        });
      }
    }
    const next = page.nextCursor;
    // The phase only moves forward. Once the list has been read to the end (phase 'conversations'), an explicit
    // "Sync next batch" that finds more connections must not send the loop back to re-reading the list: anything new
    // is simply pending history, which the conversations phase checks anyway.
    const phase = st.phase === 'conversations' ? 'conversations' : next ? 'connections' : 'conversations';
    const updated = this.deps.syncState.update({
      cursor_offset: next?.offset ?? st.cursor_offset + page.items.length,
      cursor_last_slug: next?.lastSlug ?? st.cursor_last_slug,
      connections_discovered: st.connections_discovered + created,
      batches_run: st.batches_run + 1,
      last_batch_at: nowIso,
      phase
    });
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_PROGRESS, `Connections batch: ${page.items.length} read, ${created} new${skipped ? `, ${skipped} skipped (not a profile URL)` : ''} (offset ${updated.cursor_offset}, ${this.deps.connections.count()} total).${next || st.phase === 'conversations' ? '' : ' List complete; inspecting conversations next.'}`, {
      metadata: { read: page.items.length, created, skipped, offset: updated.cursor_offset, total: this.deps.connections.count(), phase: updated.phase }
    });
  }

  private async conversationsBatch(batchSize: number, opts: { explicit?: boolean; shouldContinue?: () => boolean } = {}): Promise<void> {
    const st = this.deps.syncState.get();
    const pending = this.deps.connections.listPendingHistory(batchSize);
    if (pending.length === 0) {
      if (opts.explicit) {
        this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_PROGRESS, 'Conversations batch: nothing pending - every discovered connection has been checked.', { metadata: { inspected: 0, pending: 0 } });
        return;
      }
      this.deps.syncState.update({ status: 'completed', completed_at: this.now().toISOString(), batches_run: st.batches_run + 1, last_batch_at: this.now().toISOString() });
      this.loopActive = false;
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_COMPLETED, `Connection sync completed: ${this.deps.connections.count()} connection(s), ${this.deps.syncState.get().conversations_inspected} conversation(s) inspected.`, {
        metadata: { ...this.deps.connections.stats() }
      });
      return;
    }
    const inspected = await this.inspectThreads(pending, opts);
    const after = this.deps.syncState.get();
    this.deps.syncState.update({ conversations_inspected: after.conversations_inspected + inspected, batches_run: after.batches_run + 1, last_batch_at: this.now().toISOString() });
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_PROGRESS, `Conversations batch: ${inspected} inspected, ${this.deps.connections.countPendingHistory()} pending.`, {
      metadata: { inspected, pending: this.deps.connections.countPendingHistory() }
    });
  }

  /** Settled re-read of pre-fix NEVER_CONTACTED rows (see runReverifyBatch). Same guards, reader and persistence as a history batch. */
  private async reverifyBatch(batchSize: number, opts: ExplicitBatchOptions = {}): Promise<void> {
    const pending = this.deps.connections.listReverifyCandidates(batchSize);
    if (pending.length === 0) {
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_PROGRESS, 'Re-verification batch: nothing pending - no pre-fix NEVER_CONTACTED or unsettled-history connection remains.', { metadata: { reverified: 0, remaining: 0 } });
      return;
    }
    const attempted = pending.map((c) => ({ connectionId: c.id, prospectId: c.prospectId, from: c.conversationState, verified: c.historyVerifiedSettled }));
    const preFix = pending.filter((c) => c.conversationState === 'NEVER_CONTACTED').length;
    const reverified = await this.inspectThreads(pending, { explicit: true, shouldContinue: opts.shouldContinue });
    const st = this.deps.syncState.get();
    this.deps.syncState.update({ batches_run: st.batches_run + 1, last_batch_at: this.now().toISOString() });
    const remaining = this.deps.connections.countReverifyCandidates();
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_PROGRESS, `Re-verification batch: ${reverified} of ${pending.length} connection(s) re-read through the settled history reader (${preFix} pre-fix NEVER_CONTACTED, ${pending.length - preFix} unsettled UNCLEAR); ${remaining} still to re-verify.`, {
      metadata: { reverified, attempted, remaining }
    });
  }

  /** Reply reconciliation (see runReconcileBatch): same reader and persistence as every other classification. */
  private async reconcileBatch(limit: number, opts: ExplicitBatchOptions): Promise<void> {
    const olderThan = new Date(this.now().getTime() - REPLY_RECONCILE_AFTER_HOURS * 3_600_000).toISOString();
    const stale = this.deps.connections.listStaleReplyConversations(limit, olderThan);
    if (stale.length === 0) {
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_PROGRESS, `Reply reconciliation: nothing due - no replied conversation is older than ${REPLY_RECONCILE_AFTER_HOURS} h since its last read.`, { metadata: { reconciled: 0, changed: [] } });
      return;
    }
    const before = new Map(stale.map((c) => [c.id, c.conversationState]));
    const reconciled = await this.inspectThreads(stale, { explicit: true, shouldContinue: opts.shouldContinue });
    const st = this.deps.syncState.get();
    this.deps.syncState.update({ batches_run: st.batches_run + 1, last_batch_at: this.now().toISOString() });
    const changed = stale
      .map((c) => ({ connectionId: c.id, prospectId: c.prospectId, name: c.fullName || c.linkedinProfileUrl, from: before.get(c.id) ?? null, to: this.deps.connections.get(c.id)?.conversationState ?? null }))
      .filter((x) => x.from !== x.to);
    for (const x of changed) {
      this.deps.activity.info('linkedin', OUTREACH_ACTIONS.REPLY_RECONCILED, `${x.name}: ${x.from} -> ${x.to} after a read-only re-read of the conversation (a newer message was found on LinkedIn).`, {
        entityType: 'prospect',
        entityId: String(x.prospectId ?? x.connectionId),
        metadata: x
      });
    }
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONNECTION_SYNC_PROGRESS, `Reply reconciliation: ${reconciled} of ${stale.length} replied conversation(s) re-read, ${changed.length} changed state; ${this.deps.connections.countStaleReplyConversations(olderThan)} still due.`, {
      metadata: { reconciled, attempted: stale.map((c) => c.id), changed }
    });
  }

  /**
   * Read and classify each thread in turn, persisting every result before
   * the next thread is opened. Shared by the history batch, the
   * re-verification batch and reply reconciliation so all go through the
   * same settled reader and the same routing. Returns how many connections
   * were classified; stops early on a safety state, an unreadable thread,
   * when the caller's shouldContinue says so, or when the loop is no longer
   * running (automatic mode only).
   */
  private async inspectThreads(connections: ConnectionRecord[], opts: { explicit?: boolean; shouldContinue?: () => boolean }): Promise<number> {
    let inspected = 0;
    for (const connection of connections) {
      if (opts.shouldContinue && !opts.shouldContinue()) break;
      const historyMs = this.deps.readTimeouts?.historyMs ?? HISTORY_READ_TIMEOUT_MS;
      const read = await withReadDeadline(this.deps.provider.getConversationHistory({ profileUrl: connection.linkedinProfileUrl, expectedFullName: connection.fullName, expectedFirstName: connection.firstName }), historyMs);
      if (read.timedOut) {
        this.stragglers.push(read.pending);
        this.timedOut(`Reading the conversation with ${connection.fullName || connection.linkedinProfileUrl} did not finish within ${describeTimeout(historyMs)}. Nothing was saved for it; it stays unchecked and is read again later.`);
        break;
      }
      const history = read.value;
      this.observeState(history.accountState);
      if (!history.ok) {
        if (history.code === 'RECIPIENT_MISMATCH' || history.code === 'PROFILE_NOT_FOUND') {
          // Not a security problem: classify as UNCLEAR and move on.
          this.persistClassification(connection, [], true, `The profile could not be verified (${history.code}).`);
          inspected++;
          continue;
        }
        this.pause(`Could not read the conversation with ${connection.fullName || connection.linkedinProfileUrl} (${history.code}): ${history.message}`, true);
        break;
      }
      const existingUnread = history.emptiness === 'EXISTING_CONVERSATION' && history.messages.length === 0;
      if (existingUnread || (history.emptiness !== 'EXISTING_CONVERSATION' && history.emptiness !== 'EMPTY_VERIFIED')) {
        // Only a POSITIVELY verified empty thread may become NEVER_CONTACTED (see thread-settle.ts). An empty observation
        // (EMPTY_OBSERVED), an unsettled read (UNKNOWN), or a conversation LinkedIn reported as existing although none of
        // its messages rendered, is UNCLEAR and parked for review.
        const reason = existingUnread ? HISTORY_EXISTING_UNREAD_REASON : history.emptiness === 'EMPTY_OBSERVED' ? HISTORY_EMPTY_UNVERIFIED_REASON : HISTORY_UNSETTLED_REASON;
        this.persistClassification(connection, [], true, reason, history.threadUrl, { pollsUsed: history.pollsUsed });
        inspected++;
        await this.wait(1_500 + Math.floor(Math.random() * 1_500));
        if (this.abortBatch || (!opts.explicit && this.deps.syncState.get().status !== 'running')) break;
        continue;
      }
      this.persistClassification(connection, history.messages, false, null, history.threadUrl, { pollsUsed: history.pollsUsed, emptyVerified: history.emptiness === 'EMPTY_VERIFIED' });
      inspected++;
      // Gentle pacing between threads, in addition to the per-batch delay.
      await this.wait(1_500 + Math.floor(Math.random() * 1_500));
      if (this.abortBatch || (!opts.explicit && this.deps.syncState.get().status !== 'running')) break;
    }
    return inspected;
  }

  /** Persist history + classification + routing for one connection. Exposed for tests via `classifyAndPersist`. */
  private persistClassification(connection: ConnectionRecord, messages: LinkedInThreadMessage[], unavailable: boolean, unavailableReason: string | null, threadUrl: string | null = null, audit: { pollsUsed?: number; refresh?: boolean; emptyVerified?: boolean } = {}): Classification {
    const s = this.deps.settings.getAll();
    const now = this.now();
    const prospect = this.ensureProspect(connection);
    const classification = classifyConversation({
      messages,
      now,
      activeWindowHours: s.activeConversationWindowHours,
      manualDoNotContact: connection.doNotContact || prospect.doNotContact,
      historyUnavailable: unavailable
    });
    if (unavailable && unavailableReason) classification.reason = unavailableReason;

    // Store the thread as ordinary message rows (idempotent via fingerprint) so stage/history read from one place.
    const conversation = this.deps.conversations.ensureForProspect(prospect.id);
    // Messages the app sent itself are already on record (without a history fingerprint). A thread read shows them
    // again; importing them would add a second "sent" copy of each and inflate the stage on every re-read. Each
    // app-sent row absorbs one observed outbound message with the same text.
    const appSent = new Map<string, number>();
    for (const body of this.deps.messages.appOutboundBodies(prospect.id)) appSent.set(normaliseBody(body), (appSent.get(normaliseBody(body)) ?? 0) + 1);
    let outboundIndex = 0;
    for (const m of messages) {
      if (m.direction === 'outbound') outboundIndex++;
      const historyFingerprint = createHash('sha256').update(`${prospect.id}|${m.direction ?? '?'}|${m.sentAt ?? ''}|${normaliseBody(m.text)}`).digest('hex');
      if (m.direction === 'outbound' && !this.deps.messages.historyFingerprintExists(historyFingerprint)) {
        const left = appSent.get(normaliseBody(m.text)) ?? 0;
        if (left > 0) {
          appSent.set(normaliseBody(m.text), left - 1);
          continue;
        }
      }
      this.deps.messages.insertImportedHistory({
        prospectId: prospect.id,
        conversationId: conversation.id,
        direction: m.direction ?? 'inbound',
        messageType: m.direction === 'outbound' ? (outboundIndex === 1 ? 'first_message' : 'followup') : 'reply',
        stage: m.direction === 'outbound' ? outboundIndex : 0,
        text: m.text,
        sentAt: m.sentAt,
        sentBusinessDate: m.sentAt ? toBusinessDate(new Date(m.sentAt), s.businessTimezone) : null,
        timing: m.timing ?? null,
        historyFingerprint
      });
    }
    const stage = Math.max(prospect.conversationStage, this.deps.messages.countConfirmedOutbound(prospect.id));
    this.deps.conversations.applyHistory(conversation.id, {
      stage,
      lastMessageAt: classification.lastMessageAt,
      lastInboundAt: classification.lastInboundAt,
      unreadReply: classification.state === 'INBOUND_REPLY' || classification.state === 'ACTIVE_CONVERSATION',
      status: classification.state === 'OPTED_OUT' ? 'closed' : classification.state === 'OUTBOUND_NO_REPLY' ? 'awaiting_reply' : 'open',
      threadId: threadUrl
    });

    // Prospect gates and status.
    if (stage !== prospect.conversationStage) this.deps.prospects.setStage(prospect.id, stage);
    switch (classification.state) {
      case 'OPTED_OUT':
        this.deps.prospects.setDoNotContact(prospect.id, true, classification.reason);
        this.deps.prospects.setStatus(prospect.id, 'disqualified');
        this.deps.followUps.cancelForProspect(prospect.id, 'OPTED_OUT', classification.reason);
        break;
      case 'UNCLEAR':
        this.deps.prospects.setRequiresReview(prospect.id, true, classification.reason);
        break;
      case 'INBOUND_REPLY':
      case 'ACTIVE_CONVERSATION':
        this.deps.prospects.setRequiresReview(prospect.id, false, null);
        this.deps.prospects.setStatus(prospect.id, 'replied');
        break;
      case 'OUTBOUND_NO_REPLY':
        this.deps.prospects.setRequiresReview(prospect.id, false, null);
        this.deps.prospects.setStatus(prospect.id, 'messaged');
        break;
      case 'NEVER_CONTACTED':
      default:
        this.deps.prospects.setRequiresReview(prospect.id, false, null);
        if (prospect.status === 'new' || prospect.status === 'queued') {
          // stays eligible for the Phase 3 first-message flow
        }
        break;
    }

    // The connection's last_outbound_at is the latest KNOWN outbound time (display only). When the thread does show
    // our messages but the newest one has no parseable time, the classifier reports null; that is "not visible now",
    // not "never sent", so fall back to the latest delivered outbound on record instead of erasing it. Only this
    // stored field changes: the classification (follow-up policy, candidates, activity) still sees the raw value.
    const connectionLastOutboundAt =
      classification.lastOutboundAt ?? (messages.some((m) => m.direction === 'outbound') ? this.deps.messages.latestConfirmedOutboundSentAt(prospect.id) : null);
    this.deps.connections.applyClassification(connection.id, {
      prospectId: prospect.id,
      state: classification.state,
      reason: classification.reason,
      messageCount: classification.messageCount,
      lastMessageAt: classification.lastMessageAt,
      lastInboundAt: classification.lastInboundAt,
      lastOutboundAt: connectionLastOutboundAt,
      nextAction: classification.nextAction,
      historySyncedAt: now.toISOString(),
      emptyEvidenceVerified: audit.emptyVerified === true
    });
    if (classification.state === 'OPTED_OUT' && !connection.doNotContact) this.deps.connections.setDoNotContact(connection.id, true, classification.reason);

    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.CONVERSATION_CLASSIFIED, `${connection.fullName || connection.linkedinProfileUrl}: ${classification.state} - ${classification.reason}`, {
      entityType: 'prospect',
      entityId: String(prospect.id),
      metadata: { connectionId: connection.id, prospectId: prospect.id, state: classification.state, nextAction: classification.nextAction, stage, messageCount: classification.messageCount, timingUncertain: classification.timingUncertain, pollsUsed: audit.pollsUsed ?? null, displayTimeZone: messages.find((m) => m.timing?.displayTimeZone)?.timing?.displayTimeZone ?? null }
    });

    if (classification.state === 'OUTBOUND_NO_REPLY') {
      // Re-read the prospect: the gates above (stage, review flag, status) were just written and the follow-up
      // policy reads requiresReview from the record. Passing the pre-update record turned a decisive
      // OUTBOUND_NO_REPLY re-classification of a parked prospect into a REQUIRES_REVIEW candidate ("history is
      // unclear") although the history had just been found. Approval gating is unaffected: a candidate is
      // still drafted and approved by the operator before any follow-up is sent.
      const current = this.deps.prospects.get(prospect.id) ?? prospect;
      this.deps.followUps.createFromClassification(current, connection.id, conversation.id, classification, summariseThread(messages), { oncePerStage: audit.refresh === true });
    }
    return classification;
  }

  /**
   * Re-classify a prospect's connection from a settled thread the send path
   * just observed (a follow-up withdrawn because the contact replied or the
   * operator sent something newer). Same routing as every classification:
   * imported history rows, stage, review/status gates, follow-up candidates,
   * campaign state on the next refresh. No browser access here.
   */
  classifyObservedThread(prospectId: number, messages: LinkedInThreadMessage[], threadUrl: string | null): Classification | null {
    const connection = this.deps.connections.getByProspect(prospectId);
    if (!connection) return null;
    return this.persistClassification(connection, messages, false, null, threadUrl, { pollsUsed: 1 });
  }

  /**
   * Persist one settled, attributable thread read by the stale-outbound
   * refresh (StaleOutboundRefreshService) through exactly the same path as
   * every other classification. Refresh mode only makes follow-up candidate
   * creation strictly once per prospect + stage. Database only: no browser,
   * no drafting, no sending.
   */
  persistRefreshedThread(connectionId: number, messages: LinkedInThreadMessage[], threadUrl: string | null, pollsUsed: number): Classification {
    const c = this.deps.connections.get(connectionId);
    if (!c) throw new NotFoundError(`Connection #${connectionId} was not found.`);
    return this.persistClassification(c, messages, false, null, threadUrl, { pollsUsed, refresh: true });
  }

  /** Test seam: classify a thread for a connection without touching the browser. */
  classifyAndPersist(connectionId: number, messages: LinkedInThreadMessage[], unavailable = false): Classification {
    const c = this.deps.connections.get(connectionId);
    if (!c) throw new NotFoundError(`Connection #${connectionId} was not found.`);
    return this.persistClassification(c, messages, unavailable, unavailable ? 'The conversation could not be read.' : null);
  }

  private ensureProspect(connection: ConnectionRecord): ProspectRecord {
    const byUrl = this.deps.prospects.getByUrl(connection.linkedinProfileUrl);
    if (byUrl) {
      if (byUrl.connectionId !== connection.id) this.deps.prospects.linkConnection(byUrl.id, connection.id);
      if (connection.prospectId !== byUrl.id) this.deps.connections.linkProspect(connection.id, byUrl.id);
      return byUrl;
    }
    const created = this.deps.prospects.insert({
      linkedinProfileUrl: connection.linkedinProfileUrl,
      firstName: connection.firstName,
      lastName: connection.lastName,
      fullName: connection.fullName,
      companyName: connection.companyName,
      jobTitle: connection.headline,
      industry: '',
      location: '',
      notes: '',
      source: 'connection'
    });
    this.deps.prospects.linkConnection(created.id, connection.id);
    this.deps.connections.linkProspect(connection.id, created.id);
    this.deps.activity.info('linkedin', OUTREACH_ACTIONS.PROSPECT_CREATED, `Prospect created from existing connection: ${created.fullName || created.linkedinProfileUrl}.`, {
      entityType: 'prospect',
      entityId: String(created.id),
      metadata: { prospectId: created.id, connectionId: connection.id, source: 'connection' }
    });
    return this.deps.prospects.get(created.id) ?? created;
  }

  private observeState(state: LinkedInAccountState): void {
    if (state === 'UNKNOWN' || !this.deps.provider.isBrowserOpen()) return;
    this.deps.session.recordObservedState({ state, isAuthenticated: state === 'CONNECTED', currentUrl: null, reason: 'Observed during connection sync.', detectedAt: this.now().toISOString() });
    if (isUnsafeAutomationState(state)) this.pause(`LinkedIn showed ${state} during the sync${state === 'LOGIN_REQUIRED' ? ' (signed out - this can accompany a restriction)' : ''}.`, true);
  }

  private wait(ms: number): Promise<void> {
    if (this.deps.waitFn) return this.deps.waitFn(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function normaliseBody(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** "Head of Growth at Acme" -> "Acme"; anything else -> ''. Never invents. */
export function companyFromHeadline(headline: string | null | undefined): string {
  if (!headline) return '';
  const m = headline.match(/(?:\bat\b|@)\s+([^|,•·]+)/i);
  return m ? m[1].trim().slice(0, 120) : '';
}
