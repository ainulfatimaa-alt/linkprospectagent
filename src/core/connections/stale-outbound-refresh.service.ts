import type { ActivityService } from '../activity/activity.service';
import type { LinkedInProvider, LinkedInThreadMessage } from '../providers';
import type { SendLock } from '../outreach/send-lock';
import type { LinkedInAccountStateResult, LinkedInSessionStatus } from '../../shared/types/linkedin';
import type { ConnectionRecord, ConversationState, FollowUpCandidate, StaleOutboundReadTraceStep, StaleOutboundRefreshReport, StaleOutboundRefreshResult } from '../../shared/types/connections';
import { OUTREACH_ACTIONS, STALE_OUTBOUND_REFRESH_AFTER_HOURS, STALE_OUTBOUND_REFRESH_BATCH } from '../../shared/constants/app';
import { AppError, ValidationError, describeError } from '../errors';
import { isChallengeState } from '../linkedin/pause-policy';
import { HISTORY_READ_TIMEOUT_MS, describeTimeout, withReadDeadline } from '../linkedin/read-deadline';
import { MAX_HISTORY_BATCH } from './connection-sync.service';
import { normalizeLinkedInProfileUrl } from '../../shared/utils/linkedin-url';

/** Longest threshold the operator may pass (30 days). */
export const MAX_STALE_OUTBOUND_HOURS = 720;

/**
 * Everything the refresh can reach. Deliberately narrow: the ONLY LinkedIn
 * capability is reading a conversation (`reader.getConversationHistory`), and
 * nothing here can send, draft, approve or change a campaign. There is no
 * provider, no OutboundSendService, no scheduler, no reply service and no
 * CampaignService in this type - the batch has no path to an outbound action.
 * AppContext wires `reader` as a closure over the provider's read method only,
 * so not even a cast can reach `sendMessage` from here.
 */
export interface StaleOutboundRefreshDeps {
  reader: Pick<LinkedInProvider, 'getConversationHistory'>;
  session: {
    verifyForAutomation(): Promise<LinkedInSessionStatus>;
    recordObservedState(result: LinkedInAccountStateResult): void;
  };
  isAutomationPaused: () => boolean;
  connections: {
    get(id: number): ConnectionRecord | null;
    listStaleOutboundConversations(limit: number, olderThanIso: string): ConnectionRecord[];
    listStaleOutboundByIds(ids: readonly number[], olderThanIso: string): ConnectionRecord[];
    countStaleOutboundConversations(olderThanIso: string): number;
  };
  countInbound: (prospectId: number) => number;
  /** ConnectionSyncService.persistRefreshedThread: the normal import + classification + routing path (database only). */
  persistThread: (connectionId: number, messages: LinkedInThreadMessage[], threadUrl: string | null, pollsUsed: number) => void;
  /** FollowUpService.withdrawForRepliedProspect: closes unfinished generic follow-ups of a prospect who has replied. */
  withdrawRepliedFollowUps: (prospectId: number, context: string) => FollowUpCandidate[];
  /** Parks a prospect for operator review (blocks drafting and sending of follow-ups). */
  flagForReview: (prospectId: number, reason: string) => void;
  /** Read-only campaign view: which campaign is RUNNING (refuse) and every campaign's status (audit before/after). */
  campaigns: {
    getRunning(): { id: number; name: string } | null;
    statuses(): { id: number; status: string }[];
  };
  /** Runs one prospect's writes atomically. */
  atomically: <T>(fn: () => T) => T;
  activity: ActivityService;
  /** Shared browser lock: no send and no other sync batch can use the browser while the refresh reads. */
  lock: SendLock;
  now?: () => Date;
  waitFn?: (ms: number) => Promise<void>;
  /** Upper bound for one thread read (tests shorten it). Default HISTORY_READ_TIMEOUT_MS. */
  historyReadTimeoutMs?: number;
}

export interface StaleOutboundRefreshOptions {
  batchSize?: number;
  olderThanHours?: number;
  /**
   * Targeted mode (diagnostics / controlled canary): read ONLY these connections, in this order. Each one must
   * still pass every stale-outbound selection rule; one that does not is reported `skipped` and never read, and no
   * other conversation is ever substituted. Cannot be combined with `batchSize`.
   */
  connectionIds?: readonly number[];
}

/** One planned read (targeted mode may also carry requested ids that were refused before any read). */
type PlanItem = { connection: ConnectionRecord } | { rejected: StaleOutboundRefreshResult };

const HOLDER = 'stale-outbound-refresh';
/** Upper bound on trace steps kept per read (the provider's collector is itself capped at 60). */
const MAX_TRACE_STEPS = 60;

/** Bounded copy of a provider read trace: step, timing, URL path (already stripped/masked by the provider), frames, signals. */
function boundedTrace(trace: readonly { step: string; at: string; elapsedMs: number; url: string | null; frames?: string[]; detail?: Record<string, unknown> }[] | undefined): StaleOutboundReadTraceStep[] | undefined {
  if (!trace || trace.length === 0) return undefined;
  return trace.slice(0, MAX_TRACE_STEPS).map((e) => ({
    step: e.step,
    at: e.at,
    elapsedMs: e.elapsedMs,
    url: e.url,
    ...(e.frames && e.frames.length ? { frames: e.frames.slice(0, 8) } : {}),
    ...(e.detail ? { detail: e.detail } : {})
  }));
}

/**
 * Read-only refresh of already-discovered OUTBOUND_NO_REPLY conversations.
 *
 * Why it exists: no other batch revisits such a conversation - discovery reads
 * the connections list, the history batch only reads never-inspected rows,
 * re-verification only NEVER_CONTACTED / unsettled UNCLEAR rows, reply
 * reconciliation only INBOUND_REPLY / ACTIVE_CONVERSATION rows. Before this,
 * a reply to one of our messages was only noticed inside the guarded send path,
 * i.e. with a campaign RUNNING. This lets the operator refresh those threads
 * while the campaign stays PAUSED, before deciding to resume it.
 *
 * Per selected conversation, one at a time:
 *   read the thread through the provider's settled history reader (the same
 *   reader every sync batch uses)
 *   -> refuse to write anything the read cannot prove (failed, unsettled,
 *      ambiguous, or contradicting the recorded outbound history)
 *   -> persist through ConnectionSyncService.persistRefreshedThread (the normal
 *      import / classification / routing path; imports are idempotent)
 *   -> if the contact has ever replied, close unfinished generic follow-ups
 *      (PROSPECT_HAS_REPLIED) so nothing queued for them stays sendable.
 *
 * It never sends, drafts, approves, generates text, or changes campaign
 * lifecycle; it refuses to run while a campaign is RUNNING. Inbound messages
 * it discovers are only recorded - answering them is the reply workflow's job,
 * which runs only inside a RUNNING campaign's scheduler cycle.
 */
export class StaleOutboundRefreshService {
  /** Thread reads that overran their deadline and still occupy the browser (the lock is held until they end). */
  private stragglers: Promise<unknown>[] = [];
  private inFlight: Promise<StaleOutboundRefreshReport> | null = null;
  private readonly now: () => Date;

  constructor(private readonly deps: StaleOutboundRefreshDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  get running(): boolean {
    return this.inFlight !== null;
  }

  async run(options: StaleOutboundRefreshOptions = {}): Promise<StaleOutboundRefreshReport> {
    const batchSize = options.batchSize ?? STALE_OUTBOUND_REFRESH_BATCH;
    const olderThanHours = options.olderThanHours ?? STALE_OUTBOUND_REFRESH_AFTER_HOURS;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_HISTORY_BATCH) {
      throw new ValidationError(`A stale-outbound refresh batch must be between 1 and ${MAX_HISTORY_BATCH} conversations.`, [`Requested: ${String(batchSize)}`]);
    }
    if (!Number.isFinite(olderThanHours) || olderThanHours < 0 || olderThanHours > MAX_STALE_OUTBOUND_HOURS) {
      throw new ValidationError(`The staleness threshold must be between 0 and ${MAX_STALE_OUTBOUND_HOURS} hours.`, [`Requested: ${String(olderThanHours)}`]);
    }
    const connectionIds = options.connectionIds;
    if (connectionIds !== undefined) {
      if (options.batchSize !== undefined) throw new ValidationError('connectionIds cannot be combined with batchSize.', []);
      if (!Array.isArray(connectionIds) || connectionIds.length < 1 || connectionIds.length > MAX_HISTORY_BATCH) {
        throw new ValidationError(`A targeted stale-outbound refresh takes between 1 and ${MAX_HISTORY_BATCH} connection ids.`, [`Requested: ${String(connectionIds?.length)}`]);
      }
      if (connectionIds.some((id) => !Number.isInteger(id) || id < 1)) throw new ValidationError('Connection ids must be positive integers.', [connectionIds.join(', ')]);
      if (new Set(connectionIds).size !== connectionIds.length) throw new ValidationError('Connection ids must not contain duplicates.', [connectionIds.join(', ')]);
    }
    if (this.inFlight) throw new AppError('REFRESH_IN_PROGRESS', 'A stale-outbound refresh is already running.');
    this.inFlight = this.batch(batchSize, olderThanHours, connectionIds ? [...connectionIds] : null).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async batch(batchSize: number, olderThanHours: number, connectionIds: number[] | null): Promise<StaleOutboundRefreshReport> {
    const startedAt = this.now().toISOString();
    const olderThan = new Date(this.now().getTime() - olderThanHours * 3_600_000).toISOString();
    const campaignsBefore = this.deps.campaigns.statuses();
    const report = (partial: Partial<StaleOutboundRefreshReport>): StaleOutboundRefreshReport => {
      const results = partial.results ?? [];
      return {
        refused: null,
        stoppedReason: null,
        olderThanHours,
        olderThan,
        startedAt,
        finishedAt: this.now().toISOString(),
        scanned: results.length,
        verified: results.filter((r) => r.outcome === 'verified').length,
        failed: results.filter((r) => r.outcome === 'failed').length,
        skipped: results.filter((r) => r.outcome === 'skipped').length,
        newInboundDiscovered: results.reduce((n, r) => n + r.newInbound, 0),
        candidatesSuppressed: results.reduce((n, r) => n + r.suppressedCandidateIds.length, 0),
        remaining: this.deps.connections.countStaleOutboundConversations(olderThan),
        campaignsBefore,
        campaignsAfter: this.deps.campaigns.statuses(),
        results,
        ...partial
      };
    };
    const refuse = (reason: string): StaleOutboundRefreshReport => {
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.STALE_OUTBOUND_REFRESHED, `Stale-outbound refresh refused: ${reason}`, { metadata: { refused: reason, olderThanHours, connectionIds } });
      return report({ refused: reason });
    };

    // Guards, cheapest first. None of them changes anything but the audit log.
    const running = this.deps.campaigns.getRunning();
    if (running) return refuse(`campaign #${running.id} "${running.name}" is RUNNING; pause it before refreshing (this refresh is meant to run while campaigns are paused).`);
    if (this.deps.isAutomationPaused()) return refuse('automation is paused (pauseAutomation).');
    const session = await this.deps.session.verifyForAutomation();
    if (!session.browserOpen || session.state !== 'CONNECTED' || session.sessionPaused) {
      return refuse(`LinkedIn is not ready (${session.state}${session.browserOpen ? '' : ', browser closed'}${session.sessionPaused ? ', session paused' : ''}).`);
    }
    const release = this.deps.lock.tryAcquire(HOLDER);
    if (!release) return refuse(`the LinkedIn browser is busy (${this.deps.lock.currentHolder ?? 'another operation'}).`);

    const results: StaleOutboundRefreshResult[] = [];
    let stoppedReason: string | null = null;
    try {
      const plan: PlanItem[] = connectionIds
        ? this.planTargeted(connectionIds, olderThan)
        : this.deps.connections.listStaleOutboundConversations(batchSize, olderThan).map((connection) => ({ connection }));
      for (const [index, item] of plan.entries()) {
        if ('rejected' in item) {
          results.push(item.rejected);
          continue;
        }
        const { connection } = item;
        if (stoppedReason) {
          results.push(this.result(connection, 'skipped', 'BATCH_STOPPED', `Not read: ${stoppedReason}`));
          continue;
        }
        const outcome = await this.refreshOne(connection);
        results.push(outcome.result);
        this.logReadTrace(outcome.result);
        if (outcome.stop) stoppedReason = outcome.stop;
        else if (plan.slice(index + 1).some((next) => 'connection' in next)) await this.wait(1_500 + Math.floor(Math.random() * 1_500));
      }
    } finally {
      // A read that overran its deadline may still be using the browser: keep the lock until it ends.
      const pending = this.stragglers;
      this.stragglers = [];
      if (pending.length === 0) release();
      else void Promise.all(pending).finally(release);
    }

    const final = report({ results, stoppedReason });
    this.deps.activity.info(
      'linkedin',
      OUTREACH_ACTIONS.STALE_OUTBOUND_REFRESHED,
      `Stale-outbound refresh (read-only, nothing sent): ${final.scanned} scanned, ${final.verified} verified, ${final.failed} failed, ${final.skipped} skipped; ${final.newInboundDiscovered} new inbound message(s), ${final.candidatesSuppressed} follow-up candidate(s) suppressed; ${final.remaining} still stale${stoppedReason ? `. Stopped: ${stoppedReason}` : '.'}`,
      {
        metadata: {
          olderThanHours,
          olderThan,
          connectionIds,
          scanned: final.scanned,
          verified: final.verified,
          failed: final.failed,
          skipped: final.skipped,
          newInboundDiscovered: final.newInboundDiscovered,
          candidatesSuppressed: final.candidatesSuppressed,
          remaining: final.remaining,
          stoppedReason,
          results: results.map((r) => ({ connectionId: r.connectionId, prospectId: r.prospectId, outcome: r.outcome, reason: r.reason, stateBefore: r.stateBefore, stateAfter: r.stateAfter, newInbound: r.newInbound, suppressed: r.suppressedCandidateIds }))
        }
      }
    );
    return final;
  }

  /**
   * Targeted mode: the requested ids in the requested order. Eligibility is decided by the repository's normal
   * stale-outbound selection rules (listStaleOutboundByIds) plus a canonical profile-URL check; anything else is
   * reported `skipped` with the rule(s) it fails and is never read. Nothing is ever substituted for it.
   */
  private planTargeted(ids: number[], olderThan: string): PlanItem[] {
    const eligible = new Map(this.deps.connections.listStaleOutboundByIds(ids, olderThan).map((c) => [c.id, c]));
    return ids.map((id): PlanItem => {
      const connection = eligible.get(id);
      if (connection && normalizeLinkedInProfileUrl(connection.linkedinProfileUrl).ok) return { connection };
      const record = connection ?? this.deps.connections.get(id);
      if (!record) {
        return {
          rejected: { connectionId: id, prospectId: null, name: '', outcome: 'skipped', reason: 'NOT_FOUND', detail: `Connection #${id} does not exist; nothing was read.`, stateBefore: 'UNKNOWN', stateAfter: null, newInbound: 0, suppressedCandidateIds: [] }
        };
      }
      const failures = [
        record.conversationState !== 'OUTBOUND_NO_REPLY' ? `WRONG_STATE:${record.conversationState}` : null,
        record.conversationDiscovered ? null : 'NOT_DISCOVERED',
        record.doNotContact ? 'DO_NOT_CONTACT' : null,
        record.prospectId === null ? 'NO_PROSPECT' : null,
        normalizeLinkedInProfileUrl(record.linkedinProfileUrl).ok ? null : 'INVALID_PROFILE_URL',
        record.historySyncedAt !== null && record.historySyncedAt >= olderThan ? 'NOT_STALE' : null
      ].filter((f): f is string => f !== null);
      const reason = `NOT_ELIGIBLE:${failures.length > 0 ? failures.join(',') : 'SELECTION_RULES'}`;
      return { rejected: this.result(record, 'skipped', reason, `Connection #${id} does not meet the stale-outbound refresh rules (${reason}); it was not read and nothing was written.`) };
    });
  }

  /**
   * Read, check and persist one conversation. `stop` ends the batch: a LinkedIn safety state, a closed browser, or
   * a failed read whose account state was not positively CONNECTED (fail-closed: an unproven state is never read past).
   * The provider's step trace (when it returns one) is attached to the result whatever the outcome.
   */
  private async refreshOne(connection: ConnectionRecord): Promise<{ result: StaleOutboundRefreshResult; stop: string | null }> {
    let history: Awaited<ReturnType<LinkedInProvider['getConversationHistory']>>;
    const ms = this.deps.historyReadTimeoutMs ?? HISTORY_READ_TIMEOUT_MS;
    try {
      const read = await withReadDeadline(this.deps.reader.getConversationHistory({ profileUrl: connection.linkedinProfileUrl, expectedFullName: connection.fullName, expectedFirstName: connection.firstName }), ms);
      if (read.timedOut) {
        this.stragglers.push(read.pending);
        const reason = `reading ${connection.fullName || connection.linkedinProfileUrl} did not finish within ${describeTimeout(ms)}; the batch was stopped and the browser is released when that read ends.`;
        return { result: this.result(connection, 'failed', 'READ_TIMEOUT', `The thread read timed out. Nothing was written for this prospect; it stays due.`), stop: reason };
      }
      history = read.value;
    } catch (err) {
      return { result: this.result(connection, 'failed', 'READ_ERROR', `The thread could not be read: ${describeError(err)}`), stop: null };
    }
    const outcome = this.processRead(connection, history);
    const trace = boundedTrace(history.trace);
    return trace ? { ...outcome, result: { ...outcome.result, trace } } : outcome;
  }

  private processRead(connection: ConnectionRecord, history: Awaited<ReturnType<LinkedInProvider['getConversationHistory']>>): { result: StaleOutboundRefreshResult; stop: string | null } {
    const prospectId = connection.prospectId as number; // the selection guarantees a linked prospect
    const who = connection.fullName || connection.linkedinProfileUrl;
    this.observe(history.accountState);
    if (isChallengeState(history.accountState)) {
      const reason = `LinkedIn showed ${history.accountState} while reading ${who}.`;
      return { result: this.result(connection, history.ok ? 'skipped' : 'failed', `SAFETY_STOP:${history.accountState}`, `${reason} Nothing was written for this prospect.`), stop: reason };
    }
    if (!history.ok) {
      const browserGone = history.code === 'BROWSER_CLOSED' || history.accountState === 'DISCONNECTED' || history.accountState === 'LOGIN_REQUIRED';
      // Fail-closed: a failed read lets the batch continue only while LinkedIn is still positively CONNECTED. An
      // unproven (UNKNOWN) state stops it - the browser stays on the page where the read failed, and the next read
      // would start from that same unverified page.
      const stateUnproven = history.accountState !== 'CONNECTED' || history.code === 'LINKEDIN_STATE_UNKNOWN';
      const detail = `The thread could not be read (${history.code}): ${history.message}. Nothing was written; it stays due for the next refresh.`;
      const stop = browserGone
        ? `LinkedIn is no longer usable (${history.code}, ${history.accountState}).`
        : stateUnproven
          ? `LinkedIn state could not be proven CONNECTED while reading ${who} (${history.code}, ${history.accountState}); the batch was stopped so no further thread is read from an unverified page.`
          : null;
      return { result: this.result(connection, 'failed', `READ_FAILED:${history.code}`, detail), stop };
    }
    if (history.emptiness === 'UNKNOWN') {
      return { result: this.result(connection, 'skipped', 'HISTORY_UNSETTLED', 'The thread did not settle within the bounded window; nothing was written and it stays due for the next refresh.'), stop: null };
    }
    if (history.emptiness === 'EXISTING_CONVERSATION' && history.messages.length === 0) {
      // LinkedIn confirmed the conversation exists but none of it rendered: not a contradiction, just an unread thread.
      return { result: this.result(connection, 'skipped', 'HISTORY_NOT_RENDERED', 'LinkedIn reported the conversation but its messages did not load; nothing was written and it stays due for the next refresh.'), stop: null };
    }
    if (history.messages.some((m) => m.direction === null)) {
      const reason = 'Stale-outbound refresh: some messages in this thread could not be attributed to a sender; an operator must review it before any follow-up.';
      this.deps.flagForReview(prospectId, reason);
      return { result: this.result(connection, 'skipped', 'AMBIGUOUS_THREAD', `${reason} Nothing was imported; the prospect is parked for review.`), stop: null };
    }
    if (!history.messages.some((m) => m.direction === 'outbound')) {
      const reason = `Stale-outbound refresh: LinkedIn showed ${history.messages.length === 0 ? 'an empty thread' : 'no message from us'} although this conversation is recorded with outbound messages; an operator must review it before any follow-up.`;
      this.deps.flagForReview(prospectId, reason);
      return { result: this.result(connection, 'skipped', 'HISTORY_CONTRADICTION', `${reason} Nothing was imported; the prospect is parked for review.`), stop: null };
    }

    const inboundBefore = this.deps.countInbound(prospectId);
    const { suppressed, inboundAfter } = this.deps.atomically(() => {
      this.deps.persistThread(connection.id, history.messages, history.threadUrl, history.pollsUsed);
      const after = this.deps.countInbound(prospectId);
      const closed = after > 0 ? this.deps.withdrawRepliedFollowUps(prospectId, 'Closed by the read-only stale-outbound refresh; continue through the reply workflow.') : [];
      return { suppressed: closed, inboundAfter: after };
    });
    const newInbound = Math.max(0, inboundAfter - inboundBefore);
    const stateAfter = this.deps.connections.get(connection.id)?.conversationState ?? null;
    if (newInbound > 0) {
      this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.STALE_OUTBOUND_NEW_INBOUND, `${who}: ${newInbound} new inbound message(s) found by the read-only refresh (${connection.conversationState} -> ${stateAfter}); ${suppressed.length} generic follow-up candidate(s) closed. Nothing was sent.`, {
        entityType: 'prospect',
        entityId: String(prospectId),
        metadata: { connectionId: connection.id, prospectId, newInbound, stateBefore: connection.conversationState, stateAfter, suppressed: suppressed.map((c) => c.id) }
      });
    }
    const reason = newInbound > 0 ? 'NEW_INBOUND' : suppressed.length > 0 ? 'PROSPECT_HAS_REPLIED' : stateAfter !== connection.conversationState ? 'STATE_CHANGED' : 'NO_CHANGE';
    const detail =
      newInbound > 0
        ? `${newInbound} new inbound message(s) recorded; state ${connection.conversationState} -> ${stateAfter}; ${suppressed.length} generic follow-up(s) made non-sendable. Nothing was sent.`
        : suppressed.length > 0
          ? `The contact had already replied earlier; ${suppressed.length} generic follow-up(s) made non-sendable. Nothing was sent.`
          : stateAfter !== connection.conversationState
            ? `State ${connection.conversationState} -> ${stateAfter}.`
            : 'No new message; the conversation is still waiting for a reply.';
    return {
      result: { ...this.result(connection, 'verified', reason, detail), stateAfter, newInbound, suppressedCandidateIds: suppressed.map((c) => c.id) },
      stop: null
    };
  }

  /** One bounded diagnostic row per read (never for rows that were not read). */
  private logReadTrace(r: StaleOutboundRefreshResult): void {
    if (!r.trace) return;
    const last = r.trace[r.trace.length - 1];
    const summary = `Stale-outbound read of ${r.name}: ${r.outcome} (${r.reason}); ${r.trace.length} trace step(s), ${last?.elapsedMs ?? 0} ms.`;
    const options = {
      entityType: 'connection',
      entityId: String(r.connectionId),
      metadata: { connectionId: r.connectionId, prospectId: r.prospectId, outcome: r.outcome, reason: r.reason, durationMs: last?.elapsedMs ?? null, trace: r.trace }
    };
    if (r.outcome === 'verified') this.deps.activity.info('linkedin', OUTREACH_ACTIONS.STALE_OUTBOUND_READ_TRACE, summary, options);
    else this.deps.activity.warning('linkedin', OUTREACH_ACTIONS.STALE_OUTBOUND_READ_TRACE, summary, options);
  }

  private result(connection: ConnectionRecord, outcome: StaleOutboundRefreshResult['outcome'], reason: string, detail: string): StaleOutboundRefreshResult {
    return {
      connectionId: connection.id,
      prospectId: connection.prospectId,
      name: connection.fullName || connection.linkedinProfileUrl,
      outcome,
      reason,
      detail,
      stateBefore: connection.conversationState,
      stateAfter: outcome === 'verified' ? null : (connection.conversationState as ConversationState),
      newInbound: 0,
      suppressedCandidateIds: []
    };
  }

  private observe(state: LinkedInAccountStateResult['state']): void {
    if (state === 'UNKNOWN') return;
    this.deps.session.recordObservedState({ state, isAuthenticated: state === 'CONNECTED', currentUrl: null, reason: 'Observed during the stale-outbound refresh.', detectedAt: this.now().toISOString() });
  }

  private wait(ms: number): Promise<void> {
    if (this.deps.waitFn) return this.deps.waitFn(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
