import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { LinkedInSessionService } from '../linkedin/linkedin-session.service';
import type { ConnectionSyncService } from '../connections/connection-sync.service';
import type { ConnectionRepository } from '../database/repositories/connection.repository';
import type { CampaignService } from './campaign.service';
import type { CampaignRecord } from '../../shared/types/campaigns';
import type { ReplenishmentStatus } from '../../shared/types/outreach';
import { isUnsafeAutomationState } from '../linkedin/pause-policy';
import {
  OUTREACH_ACTIONS,
  REPLENISH_DISCOVERY_BATCH,
  REPLENISH_FAILURE_BACKOFF_MS,
  REPLENISH_HIGH_WATER,
  REPLENISH_HISTORY_BATCH,
  REPLENISH_LOW_WATER,
  JIT_CHECK_MIN_GAP_MS,
  REPLENISH_MAX_CONSECUTIVE_FAILURES,
  REPLENISH_SEND_PRIORITY_WINDOW_MS,
  REPLY_RECONCILE_BATCH
} from '../../shared/constants/app';
import { AppError, describeError } from '../errors';

export interface ReplenishmentDeps {
  campaigns: CampaignService;
  connectionSync: ConnectionSyncService;
  connections: ConnectionRepository;
  session: LinkedInSessionService;
  settings: SettingsService;
  activity: ActivityService;
  now?: () => Date;
}

/** What the scheduler's outbound step already decided this cycle; replenishment yields to it. */
export interface ReplenishmentContext {
  /** A QUEUED member has a sendable draft. */
  hasSendable: boolean;
  /** When pacing next allows a send (null when no floor applies). */
  sendDueAt: string | null;
  withinActiveHours: boolean;
}

/**
 * Keeps a RUNNING existing-connections campaign supplied with prospects
 * without operator babysitting. Called once per scheduler cycle, AFTER the
 * outbound step, and performs at most ONE bounded read-only LinkedIn
 * operation per cycle through the very same explicit sync batches the
 * Connections screen buttons use (same settled history reader, same routing
 * in persistClassification, same shared browser lock, same live LinkedIn
 * check). It never drafts and never sends; drafting and paced sending happen
 * in the scheduler's normal steps on later cycles, under the daily ramp.
 *
 * Supply = ELIGIBLE + QUEUED members. Hysteresis: replenishment starts when
 * supply < low-water and continues, one operation per cycle, until supply
 * >= high-water or nothing is left (every discovered connection classified
 * and the connections list read to its end). Order of work: classify already
 * discovered connections first (that is what creates prospects), else read
 * one more page of the connections list. Yields to a send that is due within
 * REPLENISH_SEND_PRIORITY_WINDOW_MS, to the operator's own sync loop, and
 * stops between threads as soon as the campaign is no longer RUNNING or the
 * session is no longer healthy. A failed / paused batch backs off; repeated
 * failures halt replenishment until the operator clears the scheduler halt.
 *
 * Reply reconciliation (manual operator replies on LinkedIn) rides on the
 * same slot when no replenishment work is needed: at most one small
 * read-only reconcile batch per cycle.
 */
export class CampaignReplenishmentService {
  private replenishing = false;
  private exhaustedLogged = false;
  private lastAction: string | null = null;
  private lastActionAt: string | null = null;
  private consecutiveFailures = 0;
  private backoffUntil: number | null = null;
  private haltedReason: string | null = null;
  /** Just-in-time mode: when the last conversation check started (spacing only; the daily count is persisted). */
  private lastCheckAt: number | null = null;
  private limitLoggedFor: string | null = null;
  private readonly now: () => Date;

  constructor(private readonly deps: ReplenishmentDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  getStatus(campaign: CampaignRecord | null): ReplenishmentStatus | null {
    if (!campaign) return null;
    const counts = this.deps.campaigns.stateCounts(campaign.id);
    const sync = this.deps.connectionSync.getStatus();
    const pendingHistory = sync.conversationsPending;
    return {
      active: this.replenishing,
      supply: counts.ELIGIBLE + counts.QUEUED,
      lowWater: REPLENISH_LOW_WATER,
      highWater: REPLENISH_HIGH_WATER,
      pendingHistory,
      discoveryComplete: sync.listComplete,
      exhausted: pendingHistory === 0 && sync.listComplete,
      lastAction: this.lastAction,
      lastActionAt: this.lastActionAt,
      consecutiveFailures: this.consecutiveFailures,
      backoffUntil: this.backoffUntil ? new Date(this.backoffUntil).toISOString() : null,
      haltedReason: this.haltedReason,
      replyReconcilePending: this.deps.connections.stats(this.now()).replyReconcilePending
    };
  }

  /** Operator cleared the scheduler halt: replenishment may try again. */
  clearHalt(): void {
    this.haltedReason = null;
    this.consecutiveFailures = 0;
    this.backoffUntil = null;
  }

  /** One cycle's decision. Never throws; returns a short summary for the scheduler's cycle text. */
  async step(campaign: CampaignRecord, ctx: ReplenishmentContext): Promise<string> {
    try {
      return await this.decide(campaign, ctx);
    } catch (err) {
      // The shared browser lock is held by a send that started after our checks: yield, this is not a failure.
      if (err instanceof AppError && err.code === 'BROWSER_BUSY') return 'the LinkedIn browser is busy with a send; yielding.';
      const msg = err instanceof AppError ? err.userMessage : describeError(err);
      this.recordFailure(`Replenishment step failed: ${msg}`);
      this.deps.activity.error('scheduler', 'REPLENISHMENT_ERROR', `Replenishment step failed: ${msg}`, { cause: err });
      return `step failed (${msg}).`;
    }
  }

  private async decide(campaign: CampaignRecord, ctx: ReplenishmentContext): Promise<string> {
    if (this.haltedReason) return `halted - ${this.haltedReason}`;
    if (this.deps.settings.get('campaignTopUpMode') !== 'bulk') return await this.decideJustInTime(campaign, ctx);
    const now = this.now().getTime();
    const counts = this.deps.campaigns.stateCounts(campaign.id);
    const supply = counts.ELIGIBLE + counts.QUEUED;

    if (!this.replenishing) {
      if (supply >= REPLENISH_LOW_WATER) return await this.maybeReconcile(campaign, ctx, `supply ${supply} >= low-water ${REPLENISH_LOW_WATER}; nothing to do.`);
      this.replenishing = true;
      this.exhaustedLogged = false;
      this.deps.activity.info('scheduler', OUTREACH_ACTIONS.REPLENISHMENT_STARTED, `Campaign "${campaign.name}" supply is ${supply} (below ${REPLENISH_LOW_WATER}); replenishing from existing connections one small batch per cycle until ${REPLENISH_HIGH_WATER}.`, {
        entityType: 'campaign',
        entityId: String(campaign.id),
        metadata: { campaignId: campaign.id, supply, lowWater: REPLENISH_LOW_WATER, highWater: REPLENISH_HIGH_WATER }
      });
    } else if (supply >= REPLENISH_HIGH_WATER) {
      this.replenishing = false;
      this.deps.activity.info('scheduler', OUTREACH_ACTIONS.REPLENISHMENT_SATISFIED, `Campaign "${campaign.name}" supply is back to ${supply} (>= ${REPLENISH_HIGH_WATER}); replenishment paused until it drops below ${REPLENISH_LOW_WATER}.`, {
        entityType: 'campaign',
        entityId: String(campaign.id),
        metadata: { campaignId: campaign.id, supply }
      });
      return `supply ${supply} reached high-water ${REPLENISH_HIGH_WATER}; paused.`;
    }

    // Sends keep priority over background reads; everything else must be quiet and healthy.
    const yieldReason = this.yieldReason(ctx, now);
    if (yieldReason) return `supply ${supply}; ${yieldReason}`;

    const sync = this.deps.connectionSync.getStatus();
    const pending = sync.conversationsPending;
    if (pending === 0 && sync.listComplete) {
      this.replenishing = false;
      if (!this.exhaustedLogged) {
        this.exhaustedLogged = true;
        this.deps.activity.warning('scheduler', OUTREACH_ACTIONS.REPLENISHMENT_EXHAUSTED, `Campaign "${campaign.name}" supply is ${supply} but every discovered connection is classified and the connections list is complete; nothing more to replenish.`, {
          entityType: 'campaign',
          entityId: String(campaign.id),
          metadata: { campaignId: campaign.id, supply, discovered: this.deps.connections.count() }
        });
      }
      return await this.maybeReconcile(campaign, ctx, `supply ${supply}; nothing left to discover or classify.`);
    }

    const shouldContinue = this.continueGuard(campaign.id);
    const before = this.deps.connectionSync.getStatus().lastBatchOutcome;
    let action: string;
    if (pending > 0) {
      const size = Math.min(REPLENISH_HISTORY_BATCH, this.deps.settings.get('conversationSyncBatchSize'), pending);
      await this.deps.connectionSync.runHistoryBatch(size, { shouldContinue });
      action = `classified up to ${size} discovered connection(s)`;
    } else {
      const size = Math.min(REPLENISH_DISCOVERY_BATCH, this.deps.settings.get('connectionSyncBatchSize'));
      await this.deps.connectionSync.runDiscoveryBatch(size);
      action = `discovered up to ${size} more connection(s) (offset ${this.deps.connectionSync.getStatus().cursor.offset})`;
    }
    return this.afterOperation(campaign, action, before, pending > 0);
  }

  /**
   * Just-in-time top-up. Nothing is read while anyone is left to message. When nobody is (supply 0), ONE unchecked
   * conversation is opened per check, at least JIT_CHECK_MIN_GAP_MS apart, at most campaignDailyConversationChecks per
   * business day (persisted, so restarts do not reset it). Connections an imported earlier database shows as contacted
   * are never opened, and the connections list itself is never re-read here: discovering more is an operator action.
   */
  private async decideJustInTime(campaign: CampaignRecord, ctx: ReplenishmentContext): Promise<string> {
    this.replenishing = false;
    const counts = this.deps.campaigns.stateCounts(campaign.id);
    const supply = counts.ELIGIBLE + counts.QUEUED;
    if (supply > 0) return await this.maybeReconcile(campaign, ctx, `just-in-time: ${supply} to message; no conversation checks needed.`);

    const now = this.now();
    const yieldReason = this.yieldReason(ctx, now.getTime());
    if (yieldReason) return `just-in-time: nobody left to message; ${yieldReason}`;
    const { day, used, cap } = this.budget(campaign, now);
    if (used >= cap) {
      if (this.limitLoggedFor !== day) {
        this.limitLoggedFor = day;
        this.deps.activity.info('scheduler', OUTREACH_ACTIONS.REPLENISHMENT_DAILY_LIMIT, `Campaign "${campaign.name}": daily conversation-check limit reached (${used}/${cap} on ${day}). No more LinkedIn reads to find people until tomorrow.`, {
          entityType: 'campaign',
          entityId: String(campaign.id),
          metadata: { campaignId: campaign.id, day, used, cap }
        });
      }
      return `just-in-time: daily conversation-check limit reached (${used}/${cap}); no LinkedIn reads until tomorrow.`;
    }
    if (this.lastCheckAt !== null && now.getTime() - this.lastCheckAt < JIT_CHECK_MIN_GAP_MS) {
      return `just-in-time: next conversation check after ${new Date(this.lastCheckAt + JIT_CHECK_MIN_GAP_MS).toISOString()} (${used}/${cap} today).`;
    }
    if (this.deps.connections.countPendingHistory() === 0) {
      if (!this.exhaustedLogged) {
        this.exhaustedLogged = true;
        this.deps.activity.warning('scheduler', OUTREACH_ACTIONS.REPLENISHMENT_EXHAUSTED, `Campaign "${campaign.name}" has nobody left to message and no unchecked connections (${this.deps.connections.countPriorContacts()} skipped as already contacted earlier). The connections list is not re-read automatically in just-in-time mode.`, {
          entityType: 'campaign',
          entityId: String(campaign.id),
          metadata: { campaignId: campaign.id, discovered: this.deps.connections.count(), priorContacts: this.deps.connections.countPriorContacts() }
        });
      }
      return await this.maybeReconcile(campaign, ctx, 'just-in-time: nobody left to message or check.');
    }
    this.exhaustedLogged = false;
    const shouldContinue = this.continueGuard(campaign.id);
    const before = this.deps.connectionSync.getStatus().lastBatchOutcome;
    this.lastCheckAt = now.getTime();
    // Counted before the read: a check that fails still used LinkedIn.
    const total = this.deps.connections.addReads(day, 1, now.toISOString());
    this.deps.activity.info('scheduler', OUTREACH_ACTIONS.REPLENISHMENT_CHECK, `Campaign "${campaign.name}" has nobody left to message: checking one unchecked conversation (${total}/${cap} today).`, {
      entityType: 'campaign',
      entityId: String(campaign.id),
      metadata: { campaignId: campaign.id, day, used: total, cap }
    });
    await this.deps.connectionSync.runHistoryBatch(1, { shouldContinue });
    return this.afterOperation(campaign, `checked 1 conversation (${total}/${cap} today)`, before, true);
  }

  private budget(campaign: CampaignRecord, now: Date): { day: string; used: number; cap: number } {
    const day = businessDay(campaign.businessTimezone, now);
    return { day, used: this.deps.connections.readsOn(day), cap: this.deps.settings.get('campaignDailyConversationChecks') };
  }

  /** Reply reconciliation uses the same single per-cycle slot when replenishment itself has nothing to do. */
  private async maybeReconcile(campaign: CampaignRecord, ctx: ReplenishmentContext, otherwise: string): Promise<string> {
    const due = this.deps.connections.stats(this.now()).replyReconcilePending;
    if (due === 0) return otherwise;
    const yieldReason = this.yieldReason(ctx, this.now().getTime());
    if (yieldReason) return `${otherwise} ${due} replied conversation(s) due for reconcile; ${yieldReason}`;
    if (this.deps.settings.get('campaignTopUpMode') !== 'bulk') {
      // Re-reading replied conversations is LinkedIn reading too: same daily limit and spacing as a check.
      const now = this.now();
      const { day, used, cap } = this.budget(campaign, now);
      if (used + REPLY_RECONCILE_BATCH > cap) return `${otherwise} ${due} replied conversation(s) due for reconcile; daily conversation-check limit (${used}/${cap}).`;
      if (this.lastCheckAt !== null && now.getTime() - this.lastCheckAt < JIT_CHECK_MIN_GAP_MS) return `${otherwise} ${due} replied conversation(s) due for reconcile after the check spacing.`;
      this.lastCheckAt = now.getTime();
      this.deps.connections.addReads(day, REPLY_RECONCILE_BATCH, now.toISOString());
    }
    const before = this.deps.connectionSync.getStatus().lastBatchOutcome;
    await this.deps.connectionSync.runReconcileBatch(REPLY_RECONCILE_BATCH, { shouldContinue: this.continueGuard(campaign.id) });
    return this.afterOperation(campaign, `re-read up to ${REPLY_RECONCILE_BATCH} replied conversation(s) for manual replies (${due} were due)`, before, true);
  }

  private yieldReason(ctx: ReplenishmentContext, now: number): string | null {
    if (!ctx.withinActiveHours) return 'outside the campaign active hours; LinkedIn reads wait for the window.';
    if (ctx.hasSendable && ctx.sendDueAt && Date.parse(ctx.sendDueAt) - now < REPLENISH_SEND_PRIORITY_WINDOW_MS) return `a queued send is due at ${ctx.sendDueAt}; sending keeps priority.`;
    if (this.backoffUntil && now < this.backoffUntil) return `backing off after a failed batch until ${new Date(this.backoffUntil).toISOString()}.`;
    if (this.deps.connectionSync.isLoopActive()) return "the operator's connection sync loop is running; yielding to it.";
    if (this.deps.connectionSync.getStatus().batchInProgress) return 'a connection sync batch is already in progress.';
    if (!this.deps.session.isAutomationAllowed()) return 'LinkedIn is not ready for automation.';
    return null;
  }

  /** Between threads: stop as soon as the campaign is no longer RUNNING or the session is no longer healthy. */
  private continueGuard(campaignId: number): () => boolean {
    return () => {
      const running = this.deps.campaigns.getRunning();
      if (!running || running.id !== campaignId) return false;
      const s = this.deps.session.getStatus();
      if (s.sessionPaused || isUnsafeAutomationState(s.state)) return false;
      return !this.deps.settings.get('pauseAutomation');
    };
  }

  private afterOperation(campaign: CampaignRecord, action: string, before: ReplenishmentStatusOutcome, classified: boolean): string {
    const at = this.now().toISOString();
    this.lastAction = action;
    this.lastActionAt = at;
    const outcome = this.deps.connectionSync.getStatus().lastBatchOutcome;
    const fresh = outcome && outcome !== before ? outcome : null;

    // A challenge / paused session observed during the batch stops the campaign right away (the scheduler would too, next cycle).
    const session = this.deps.session.getStatus();
    if (session.browserOpen && isUnsafeAutomationState(session.state)) {
      this.deps.campaigns.safetyStop(campaign.id, `LinkedIn reported ${session.state} during audience replenishment: ${session.reason}`);
      this.replenishing = false;
      return `${action}; LinkedIn ${session.state} - campaign safety-stopped.`;
    }
    if (session.sessionPaused) {
      this.deps.campaigns.safetyStop(campaign.id, `The LinkedIn session was paused during audience replenishment: ${session.sessionPausedReason ?? 'manual attention required'}.`);
      this.replenishing = false;
      return `${action}; LinkedIn session paused - campaign safety-stopped.`;
    }

    // Classification creates prospects; fold them into the campaign and recompute member states so drafting can pick them up next cycle.
    if (classified) this.deps.campaigns.refreshAudience(campaign.id);

    if (fresh && !fresh.ok) {
      this.recordFailure(fresh.reason ?? 'The batch stopped without a reason.');
      return `${action}; batch stopped (${fresh.reason ?? 'unknown'}); ${this.haltedReason ? 'replenishment halted.' : `retry after ${new Date(this.backoffUntil ?? 0).toISOString()}.`}`;
    }
    this.consecutiveFailures = 0;
    this.backoffUntil = null;
    const counts = this.deps.campaigns.stateCounts(campaign.id);
    return `${action}; supply now ${counts.ELIGIBLE + counts.QUEUED}.`;
  }

  private recordFailure(reason: string): void {
    this.consecutiveFailures++;
    this.backoffUntil = this.now().getTime() + REPLENISH_FAILURE_BACKOFF_MS;
    if (this.consecutiveFailures >= REPLENISH_MAX_CONSECUTIVE_FAILURES && !this.haltedReason) {
      this.haltedReason = `${this.consecutiveFailures} consecutive failed replenishment batches (last: ${reason}). Check the LinkedIn browser and the Connections screen, then clear the scheduler halt.`;
      this.replenishing = false;
      this.deps.activity.warning('scheduler', OUTREACH_ACTIONS.REPLENISHMENT_HALTED, `Audience replenishment halted: ${this.haltedReason}`, { metadata: { consecutiveFailures: this.consecutiveFailures, reason } });
    }
  }
}

/** YYYY-MM-DD in the campaign's business time zone (falls back to UTC for an unknown zone). */
export function businessDay(timeZone: string, at: Date): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

type ReplenishmentStatusOutcome = { ok: boolean; reason: string | null; at: string } | null;
