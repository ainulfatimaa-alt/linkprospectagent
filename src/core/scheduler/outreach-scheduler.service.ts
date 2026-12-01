import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { LinkedInSessionService } from '../linkedin/linkedin-session.service';
import type { DailyCounterService } from '../linkedin/daily-counter.service';
import type { GroqService } from '../groq/groq.service';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { SchedulerHaltRepository } from '../database/repositories/scheduler-halt.repository';
import type { FirstMessageService } from '../outreach/first-message.service';
import type { OutboundSendService } from '../outreach/first-message-send.service';
import type { FollowUpService } from '../followups/followup.service';
import type { SchedulerService } from '../providers';
import type { CampaignService } from '../campaigns/campaign.service';
import type { CampaignReplenishmentService } from '../campaigns/replenishment.service';
import type { InboundReplyService } from '../replies/inbound-reply.service';
import type { ApprovalService } from '../approvals/approval.service';
import { isUnsafeAutomationState } from '../linkedin/pause-policy';
import type { SchedulerStatus, SendOutcome } from '../../shared/types/outreach';
import type { CampaignRecord } from '../../shared/types/campaigns';
import type { LinkedInSessionStatus } from '../../shared/types/linkedin';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { AppError, describeError } from '../errors';
import type { CampaignSendingStatus } from '../../shared/types/campaigns';
import { describeSendingStatus } from './sending-status';

export interface OutreachSchedulerDeps {
  settings: SettingsService;
  session: LinkedInSessionService;
  dailyCounter: DailyCounterService;
  groq: GroqService;
  prospects: ProspectRepository;
  drafting: FirstMessageService;
  sending: OutboundSendService;
  followUps: FollowUpService;
  /** Campaign lifecycle: the scheduler only ever works for the RUNNING campaign. */
  campaigns: CampaignService;
  /** Persisted auto-send halt, so the brake survives a restart or a crash. */
  haltState: SchedulerHaltRepository;
  /** Inbound replies: detection, reconciliation, classification and drafting. Never sent by the scheduler: a reply needs an operator's approval. */
  replies: InboundReplyService;
  /**
   * Reply approvals. The scheduler keeps the approval queue in sync and hands an operator-APPROVED reply to the
   * guarded send path at a paced slot; it never approves anything itself. Optional so older wiring keeps working.
   */
  approvals?: ApprovalService;
  /** Keeps the running campaign supplied with prospects (read-only LinkedIn work, after the outbound step). */
  replenishment: CampaignReplenishmentService;
  /**
   * Meeting automation: state refresh each cycle and - only after supervised acceptance with meeting approval
   * switched off - recording approvals of its own meeting drafts (sent later in the normal paced slot). Optional.
   */
  meetings?: { cycle(): Promise<number>; processReminders?(): unknown };
  activity: ActivityService;
  now?: () => Date;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

/** Drafts per cycle are capped so a big CSV import never floods Groq. */
const MAX_DRAFTS_PER_CYCLE = 2;
/** Follow-up drafts per cycle (only for campaigns that auto-send follow-ups); bounded like first messages. */
const MAX_FOLLOWUP_DRAFTS_PER_CYCLE = 2;
/** Reply drafts per cycle; bounded exactly like first messages and follow-ups. */
const MAX_REPLY_DRAFTS_PER_CYCLE = 2;
/** After this many consecutive FAILED sends the scheduler halts auto-sending until the operator clears it. */
const MAX_CONSECUTIVE_FAILURES = 2;
/**
 * A cycle that has not settled after this long is reported as stalled and no
 * longer blocks the next cycle (live 2026-10-27: one LinkedIn page stopped
 * answering and the scheduler went silent for an hour). Safe because every
 * send still needs the single send lock, which a stuck send keeps holding.
 */
export const CYCLE_STALL_MS = 15 * 60_000;

/**
 * Local outreach scheduler. Runs only while the app is open and only works
 * for the RUNNING campaign (campaign lifecycle is the authoritative switch;
 * `schedulerEnabled` is no longer consulted). It polls gently
 * (default every 60 s), drafts at most two messages per cycle and hands at
 * most ONE prospect per cycle to the guarded send path - the same path
 * "Send Now" uses. It never opens the browser, never logs in, never
 * retries an UNCERTAIN send, and never bursts to catch up: pacing comes
 * from DailyCounterService.nextEligibleSendAt (>= minimum delay, spread
 * over the remaining active window). The daily cap it respects is the
 * GLOBAL outbound count (first messages + follow-ups + replies).
 *
 * Replies: inbound messages are detected, reconciled and (optionally) drafted
 * every cycle, but a reply to a contact who has responded is NEVER sent by the
 * scheduler - it needs an operator's approval (client rule).
 *
 * Follow-ups: every cycle it makes sure app-sent conversations that fell
 * silent get a follow-up candidate once the timing allows, re-evaluates
 * timing, and - ONLY for a campaign with "Auto-send no-reply follow-ups" on
 * (requireApprovalAfterFirstMessage = false) - drafts a bounded number of due
 * candidates and may send one through the same guarded path as a first
 * message (which re-reads the live thread and withdraws a stale draft). With
 * approval on, follow-ups remain operator actions only.
 *
 * After the outbound step of each cycle it gives CampaignReplenishmentService
 * one slot for a bounded read-only LinkedIn operation (classify / discover /
 * reconcile) so a RUNNING campaign never idles with an empty queue while
 * undiscovered connections remain. Sends keep priority; only one browser
 * operation happens per cycle.
 */
export class OutreachSchedulerService implements SchedulerService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private cycleInFlight: Promise<void> | null = null;
  private cycleStartedAt: string | null = null;
  private stallReported = false;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private lastSendCode: string | null = null;
  private lastSendMessage: string | null = null;
  private lastCycleAt: string | null = null;
  private nextCycleAt: string | null = null;
  private lastCycleSummary: string | null = null;
  private lastSendOutcome: SendOutcome | null = null;
  private lastSendAt: string | null = null;
  private draftsThisSession = 0;
  private confirmedSendsThisSession = 0;
  private consecutiveFailures = 0;
  private haltedReason: string | null = null;
  private haltedAt: string | null = null;
  private readonly now: () => Date;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;

  constructor(private readonly deps: OutreachSchedulerDeps) {
    this.now = deps.now ?? (() => new Date());
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
    // A halt outlives the process that decided it: starting the app restores the brake instead of erasing it.
    const persisted = this.deps.haltState.get();
    if (persisted.halted) {
      this.haltedReason = persisted.reason;
      this.haltedAt = persisted.haltedAt;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  isHalted(): boolean {
    return this.haltedReason !== null;
  }

  getStatus(): SchedulerStatus {
    const running = this.deps.campaigns.getRunning();
    return {
      // "Enabled" now means: a campaign is RUNNING. There is no separate hidden switch.
      enabled: running !== null,
      campaignId: running?.id ?? null,
      campaignName: running?.name ?? null,
      running: this.running,
      pollSeconds: this.deps.settings.get('schedulerPollSeconds'),
      lastCycleAt: this.lastCycleAt,
      nextCycleAt: this.nextCycleAt,
      lastCycleSummary: this.lastCycleSummary,
      lastSendOutcome: this.lastSendOutcome,
      lastSendAt: this.lastSendAt,
      draftsThisSession: this.draftsThisSession,
      confirmedSendsThisSession: this.confirmedSendsThisSession,
      haltedReason: this.haltedReason,
      haltedAt: this.haltedAt,
      sendInProgress: this.deps.sending.sendInProgress,
      replenishment: this.deps.replenishment.getStatus(running),
      cycleInProgressSince: this.cycleInFlight ? this.cycleStartedAt : null,
      cycleStalled: this.isCycleStalled(),
      lastSendCode: this.lastSendCode,
      lastSendMessage: this.lastSendMessage
    };
  }

  /**
   * Why this campaign is or is not sending right now (database + in-memory
   * state only; never opens or reads the browser). Shown on the campaign page.
   */
  describeSending(campaign: CampaignRecord): CampaignSendingStatus {
    const now = this.now();
    const ramp = this.deps.dailyCounter.getStatus(now);
    const session = this.deps.session.getStatus();
    const status = this.getStatus();
    const isMember = (prospectId: number): boolean => this.deps.campaigns.isMember(campaign.id, prospectId);
    const followUpsAuto = !campaign.requireApprovalAfterFirstMessage;
    const eligibleFollowUps = followUpsAuto ? this.deps.followUps.listSendableForScheduler(isMember, 200, now).length : 0;
    const eligibleFirst = campaign.autoSendFirstMessage ? this.deps.campaigns.listSendable(campaign.id, 200).length : 0;
    const coolingDown = followUpsAuto ? this.deps.followUps.countCoolingDown(isMember, now) : 0;
    const approvedWaiting = this.deps.approvals?.dispatchableCount() ?? 0;
    return describeSendingStatus({
      now,
      campaignStatus: campaign.status,
      halted: this.haltedReason,
      automationPaused: this.deps.settings.get('pauseAutomation'),
      linkedin: { state: session.state, browserOpen: session.browserOpen, sessionPaused: session.sessionPaused, reason: session.reason, unresponsiveSince: session.unresponsiveSince ?? null, lastError: session.lastError },
      scheduler: { running: status.running, pollSeconds: status.pollSeconds, lastCycleAt: status.lastCycleAt, lastCycleSummary: status.lastCycleSummary, cycleInProgressSince: status.cycleInProgressSince ?? null, cycleStalled: status.cycleStalled ?? false, sendInProgress: status.sendInProgress },
      withinActiveHours: ramp.withinActiveHours,
      remainingToday: ramp.remainingMessagesToday,
      sentToday: ramp.messagesSentToday,
      dailyLimit: ramp.dailyMessageLimit,
      nextEligibleSendAt: ramp.nextEligibleSendAt,
      pacingIntervalSeconds: ramp.pacingIntervalSeconds,
      eligibleRecipients: eligibleFollowUps + eligibleFirst + approvedWaiting,
      coolingDownRecipients: coolingDown,
      blockedRecipients: this.deps.campaigns.stateCounts(campaign.id).NEEDS_REVIEW,
      approvedRepliesWaiting: approvedWaiting,
      approvedRepliesSentToday: this.deps.approvals?.stats().sentToday ?? 0,
      lastSuccessfulSendAt: ramp.lastMessageSentAt,
      lastAttempt: this.lastSendOutcome && this.lastSendAt ? { outcome: this.lastSendOutcome, code: this.lastSendCode ?? this.lastSendOutcome, message: this.lastSendMessage ?? '', at: this.lastSendAt } : null
    });
  }

  /** The cycle in progress has run past the stall limit. */
  isCycleStalled(): boolean {
    return this.cycleInFlight !== null && this.cycleStartedAt !== null && this.now().getTime() - Date.parse(this.cycleStartedAt) >= CYCLE_STALL_MS;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.deps.activity.info('scheduler', OUTREACH_ACTIONS.SCHEDULER_STARTED, `Outreach scheduler started (poll every ${this.deps.settings.get('schedulerPollSeconds')} s).`);
    this.schedule(5_000);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    if (this.watchdog) {
      this.clearTimeoutFn(this.watchdog);
      this.watchdog = null;
    }
    this.nextCycleAt = null;
    this.deps.activity.info('scheduler', OUTREACH_ACTIONS.SCHEDULER_STOPPED, 'Outreach scheduler stopped.');
  }

  /**
   * Operator acknowledged the halt (after reviewing UNCERTAIN / failed sends).
   * The ONLY way a persisted halt is cleared. It clears the brake and nothing
   * else: a PAUSED campaign stays paused, `schedulerEnabled` is not touched,
   * and no queued message is sent as a side effect - the next cycle simply
   * becomes allowed to consider one again. Always audited, including the halt
   * it acknowledged and how long it had stood.
   */
  clearHalt(): void {
    const persisted = this.deps.haltState.get();
    if (!this.haltedReason && !persisted.halted) return;
    const acknowledged = this.haltedReason ?? persisted.reason;
    const since = this.haltedAt ?? persisted.haltedAt;
    this.haltedReason = null;
    this.haltedAt = null;
    this.consecutiveFailures = 0;
    this.deps.haltState.clear(this.now().toISOString());
    this.deps.replenishment.clearHalt();
    this.deps.activity.info('scheduler', OUTREACH_ACTIONS.SCHEDULER_RESUMED, `Scheduler halt cleared by the operator; auto-sending may resume. Acknowledged halt: ${acknowledged ?? 'unknown'}${since ? ` (in force since ${since})` : ''}.`, {
      metadata: { acknowledgedReason: acknowledged, haltedAt: since, clearedAt: this.now().toISOString() }
    });
  }

  /** Run one cycle now (still fully guarded). Used by the UI "Run now" and by tests. */
  async runCycle(): Promise<void> {
    if (this.cycleInFlight) {
      if (!this.isCycleStalled()) return this.cycleInFlight;
      // A stalled cycle no longer blocks the scheduler. It keeps any send lock it holds, so nothing can double-send.
      this.reportStall();
    }
    this.cycleStartedAt = this.now().toISOString();
    this.stallReported = false;
    const run: Promise<void> = this.cycle().finally(() => {
      if (this.cycleInFlight === run) this.cycleInFlight = null;
    });
    this.cycleInFlight = run;
    return run;
  }

  private reportStall(): void {
    if (this.stallReported) return;
    this.stallReported = true;
    this.deps.activity.warning('scheduler', 'SCHEDULER_CYCLE_STALLED', `A scheduler cycle started at ${this.cycleStartedAt} has not finished after ${Math.round(CYCLE_STALL_MS / 60_000)} min (a LinkedIn page or AI request did not answer). The scheduler continues with new cycles; a send still in progress keeps the send lock, so nothing is sent twice.`, {
      metadata: { cycleStartedAt: this.cycleStartedAt, lastCycleSummary: this.lastCycleSummary }
    });
  }

  // ---------------------------------------------------------------------------

  private schedule(delayMs: number): void {
    if (!this.running) return;
    if (this.timer) this.clearTimeoutFn(this.timer);
    this.nextCycleAt = new Date(this.now().getTime() + delayMs).toISOString();
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      // The next cycle is scheduled when this one settles - or by the watchdog if it never does.
      let rescheduled = false;
      const next = (): void => {
        if (rescheduled) return;
        rescheduled = true;
        if (this.watchdog) {
          this.clearTimeoutFn(this.watchdog);
          this.watchdog = null;
        }
        this.schedule(this.deps.settings.get('schedulerPollSeconds') * 1000);
      };
      void this.runCycle().finally(next);
      this.watchdog = this.setTimeoutFn(() => {
        this.watchdog = null;
        if (rescheduled) return;
        this.reportStall();
        next();
      }, CYCLE_STALL_MS);
    }, delayMs);
  }

  private async cycle(): Promise<void> {
    this.lastCycleAt = this.now().toISOString();
    try {
      const s = this.deps.settings.getAll();
      // Meeting reminders are database-only (nothing is sent here) and must keep working while campaigns are paused
      // or the emergency stop is on: a booked meeting still needs its reminder prepared.
      try {
        this.deps.meetings?.processReminders?.();
      } catch (err) {
        this.deps.activity.warning('meetings', 'MEETING_REMINDERS_FAILED', `Meeting reminder step failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Campaign lifecycle is the only trigger for scheduled outreach: no RUNNING campaign, nothing happens.
      const campaign = this.deps.campaigns.getRunning();
      if (!campaign) return this.summarise('No running campaign.');

      // Safety first: a challenge / restriction / sign-out / paused session stops the campaign before anything else runs.
      const session = this.deps.session.getStatus();
      if (session.browserOpen && isUnsafeAutomationState(session.state)) {
        this.deps.campaigns.safetyStop(campaign.id, `LinkedIn reported ${session.state}: ${session.reason}`);
        return this.summarise(`Campaign safety-stopped: LinkedIn ${session.state}.`);
      }
      if (session.sessionPaused) {
        this.deps.campaigns.safetyStop(campaign.id, `The LinkedIn session was paused: ${session.sessionPausedReason ?? 'manual attention required'}.`);
        return this.summarise('Campaign safety-stopped: LinkedIn session paused.');
      }
      if (s.pauseAutomation) return this.summarise('Automation is paused.');

      this.deps.campaigns.refreshMemberStates(campaign.id);
      const drafted = await this.draftMissing(campaign.id, s.autoDraftFirstMessages);
      // Follow-ups: candidates for app-sent conversations whose timing came due (DB only), timing refresh, bounded drafting.
      const ensured = this.deps.followUps.ensureDueCandidates(this.deps.campaigns.memberProspects(campaign.id));
      if (ensured > 0) {
        this.deps.activity.info('scheduler', OUTREACH_ACTIONS.FOLLOWUP_CANDIDATES_ENSURED, `${ensured} follow-up candidate(s) created for campaign "${campaign.name}" members whose first message has had no reply for the minimum follow-up interval.`, { metadata: { campaignId: campaign.id, ensured } });
      }
      this.deps.followUps.refreshEligibility();
      // Inbound replies: detection and reconciliation always run (database-only, no browser, no model) and are what
      // closes a waiting inbound the operator answered on LinkedIn by hand. Drafting (for operator approval) only
      // happens with autoReplyToInbound on. Either way the scheduler never sends a reply.
      const repliesDrafted = await this.replyStep(campaign, s.autoReplyToInbound);
      // Approvals follow the reply queue (database only): new suggestions open approvals, stale ones are cancelled/expired.
      this.deps.approvals?.sync();
      // Meeting state follows delivered / withdrawn messages; meeting drafts are approved automatically only when the
      // operator switched approval off after supervised acceptance (they are still sent only in a paced slot below).
      try {
        await this.deps.meetings?.cycle();
      } catch (err) {
        this.deps.activity.warning('meetings', 'MEETING_CYCLE_FAILED', `Meeting automation step failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Approvals that opened without a suggestion (e.g. messages the rules keep for a person) get one automatic attempt.
      await this.deps.approvals?.autoSuggest();
      const followUpsDrafted = await this.draftFollowUps(campaign, s.autoDraftFirstMessages);
      if (drafted + followUpsDrafted + ensured + repliesDrafted > 0) this.deps.campaigns.refreshMemberStates(campaign.id);

      const outbound = await this.outboundStep(campaign, session, drafted + followUpsDrafted + repliesDrafted);
      if (!outbound.replenishAllowed) return this.summarise(outbound.summary);
      // Replenishment gets the cycle's single browser slot only when no send used it. It is read-only and bounded.
      const replenishment = await this.deps.replenishment.step(campaign, { hasSendable: outbound.hasSendable, sendDueAt: outbound.sendDueAt, withinActiveHours: outbound.withinActiveHours });
      return this.summarise(`${outbound.summary} Replenishment: ${replenishment}`);
    } catch (err) {
      const msg = err instanceof AppError ? err.userMessage : describeError(err);
      this.deps.activity.error('scheduler', 'cycle_failed', `Scheduler cycle failed: ${msg}`, { cause: err });
      this.summarise(`Cycle failed: ${msg}`);
    }
  }

  /**
   * The outbound part of a cycle, unchanged in substance: every guard in the
   * original order, at most ONE send through the guarded path. Reports
   * whether the cycle's browser slot is still free for replenishment and
   * what the pacing floor says, so replenishment can yield to a due send.
   */
  private async outboundStep(campaign: CampaignRecord, session: LinkedInSessionStatus, drafted: number): Promise<OutboundStepResult> {
    const no = (summary: string, extra: Partial<OutboundStepResult> = {}): OutboundStepResult => ({ summary, replenishAllowed: false, hasSendable: false, sendDueAt: null, withinActiveHours: false, ...extra });
    const yes = (summary: string, extra: Partial<OutboundStepResult> = {}): OutboundStepResult => ({ summary, replenishAllowed: true, hasSendable: false, sendDueAt: null, withinActiveHours: true, ...extra });

    if (this.haltedReason) return no(`${drafted} drafted. Auto-sending halted: ${this.haltedReason}`);
    if (!this.deps.session.isAutomationAllowed()) {
      return no(`${drafted} drafted. LinkedIn not ready for automation (${session.state}${session.browserOpen ? '' : ', browser closed'}); waiting for the health check.`);
    }
    const ramp = this.deps.dailyCounter.getStatus(this.now());
    if (!ramp.withinActiveHours) return no(`${drafted} drafted. Outside active hours${ramp.nextEligibleSendAt ? ` (window opens ${ramp.nextEligibleSendAt})` : ''}.`);
    const isMember = (prospectId: number): boolean => this.deps.campaigns.isMember(campaign.id, prospectId);
    const followUpsAuto = !campaign.requireApprovalAfterFirstMessage;
    const firstMessageCandidate = campaign.autoSendFirstMessage ? this.deps.campaigns.listSendable(campaign.id, 1)[0] ?? null : null;
    const followUpCandidate = followUpsAuto ? this.deps.followUps.listSendableForScheduler(isMember, 1, this.now())[0] ?? null : null;
    // Replies to a contact who has responded are NEVER sent from here: they wait for an operator's approval, whatever
    // the autoReplyToInbound setting says. Only first messages and genuine no-reply follow-ups are automatic.
    const hasSendable = firstMessageCandidate !== null || followUpCandidate !== null || (this.deps.approvals?.nextDispatchable() ?? null) !== null;
    const sendDueAt = ramp.nextEligibleSendAt;
    if (!campaign.autoSendFirstMessage && !followUpsAuto && !this.deps.approvals?.nextDispatchable()) return yes(`${drafted} drafted. Campaign "${campaign.name}" has auto-send off: drafts wait for manual Send Now.`);
    if (ramp.remainingMessagesToday <= 0) return yes(`${drafted} drafted. Daily limit reached (${ramp.messagesSentToday}/${ramp.dailyMessageLimit}).`);
    if (sendDueAt && Date.parse(sendDueAt) > this.now().getTime()) {
      return yes(`${drafted} drafted. Pacing: next send eligible at ${sendDueAt}.`, { hasSendable, sendDueAt });
    }
    if (this.deps.sending.sendInProgress) return no('A send is already in progress.');

    // ONE outbound action per cycle, in priority order: a first message to a never-contacted member, then one due
    // follow-up. Whichever is chosen, the cycle is spent: a send that turns out to be blocked does NOT fall through
    // to sending a different prospect.
    // An operator-approved reply goes first: a person already decided it, and the contact is waiting. It still passes
    // every pacing / hours / cap / halt check above and the full guarded send path.
    const approved = this.deps.approvals?.nextDispatchable() ?? null;
    if (approved) {
      const dispatched = await this.deps.approvals!.dispatch(approved.id);
      this.lastSendOutcome = dispatched.send?.outcome ?? null;
      this.lastSendAt = dispatched.send?.at ?? null;
      this.lastSendCode = dispatched.send?.code ?? null;
      this.lastSendMessage = dispatched.send?.message ?? dispatched.message;
      if (dispatched.send?.outcome === 'CONFIRMED') {
        this.confirmedSendsThisSession++;
        this.consecutiveFailures = 0;
      } else if (dispatched.send?.outcome === 'UNCERTAIN') {
        this.halt(`UNCERTAIN approved reply ${approved.code} (${dispatched.send.code}). Review it in LinkedIn, resolve it, then clear the halt.`);
      } else if (dispatched.send?.outcome === 'FAILED') {
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) this.halt(`${this.consecutiveFailures} consecutive failed sends (last: ${dispatched.send.code}). Check the LinkedIn browser, then clear the halt.`);
      }
      return no(`${drafted} drafted. Approved reply ${approved.code}: ${dispatched.outcome}.`);
    }
    if (!firstMessageCandidate && !followUpCandidate) return yes(`${drafted} drafted. No sendable drafts in campaign "${campaign.name}".`);
    const what = firstMessageCandidate ? `#${firstMessageCandidate.id}` : `follow-up #${followUpCandidate!.id} to #${followUpCandidate!.prospectId}`;
    const result = firstMessageCandidate
      ? await this.deps.sending.sendFirstMessage(firstMessageCandidate.id, 'scheduler')
      : await this.deps.sending.sendFollowUp(followUpCandidate!.id, 'scheduler');
    const candidate = { id: firstMessageCandidate?.id ?? followUpCandidate!.prospectId };
    this.lastSendOutcome = result.outcome;
    this.lastSendAt = result.at;
    this.lastSendCode = result.code;
    this.lastSendMessage = result.message;
    switch (result.outcome) {
      case 'CONFIRMED':
        this.confirmedSendsThisSession++;
        this.consecutiveFailures = 0;
        break;
      case 'UNCERTAIN':
        this.halt(`UNCERTAIN send to prospect #${candidate.id} (${result.code}). Review it in LinkedIn, resolve it, then clear the halt.`);
        break;
      case 'FAILED':
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          this.halt(`${this.consecutiveFailures} consecutive failed sends (last: ${result.code}). Check the LinkedIn browser, then clear the halt.`);
        }
        break;
      case 'BLOCKED':
        // A challenge detected inside the send path stops the campaign too.
        if (result.accountState && isUnsafeAutomationState(result.accountState)) {
          this.deps.campaigns.safetyStop(campaign.id, `LinkedIn reported ${result.accountState} during a send (${result.code}).`);
        }
        break;
      default:
        break;
    }
    // The browser slot was used by the send attempt: no background read in the same cycle.
    return no(`${drafted} drafted. Send ${what}: ${result.outcome} (${result.code}).`);
  }

  /**
   * Bounded follow-up drafting, only for a campaign that auto-sends follow-ups
   * (with approval on, drafting stays an operator action so the approval queue
   * is never filled behind their back). Deterministic rejection parks the
   * candidate (inside FollowUpService.draft); a Groq outage ends the step.
   */
  private async draftFollowUps(campaign: CampaignRecord, enabled: boolean): Promise<number> {
    if (!enabled || campaign.requireApprovalAfterFirstMessage || !this.deps.groq.isConfigured()) return 0;
    let drafted = 0;
    for (const candidate of this.deps.followUps.listDueForDrafting((prospectId) => this.deps.campaigns.isMember(campaign.id, prospectId), MAX_FOLLOWUP_DRAFTS_PER_CYCLE)) {
      try {
        await this.deps.followUps.draft(candidate.id, { trigger: 'scheduler' });
        drafted++;
        this.draftsThisSession++;
      } catch (err) {
        if (err instanceof AppError && (err.code === 'CONFIGURATION_ERROR' || err.code === 'GROQ_ERROR')) break;
        // DRAFT_REJECTED (already parked), REQUIRES_REVIEW, DO_NOT_CONTACT: move on.
      }
    }
    return drafted;
  }

  /**
   * Inbound replies, before any sending happens in the cycle:
   *  - detect unanswered inbound messages and reconcile the ones that are no
   *    longer unanswered (the operator replied on LinkedIn, or a newer message
   *    arrived). This runs whatever the setting says: it only reads the
   *    database and closes rows, and it is what keeps the waiting-reply list
   *    honest.
   *  - with reply drafting ON (autoReplyToInbound), classify and draft a
   *    bounded number of due candidates for the operator to approve (anything
   *    unsafe is parked for review, an opt-out stops outreach and is never
   *    answered). A drafted reply is NEVER sent by the scheduler.
   * Returns how many replies were drafted.
   */
  private async replyStep(campaign: CampaignRecord, autoReplyEnabled: boolean): Promise<number> {
    const isMember = (prospectId: number): boolean => this.deps.campaigns.isMember(campaign.id, prospectId);
    this.deps.replies.ensureCandidates();
    if (!autoReplyEnabled || !this.deps.groq.isConfigured()) {
      // Ordinary reply drafting is off, but meeting matters still get their (template-based) proposal drafted:
      // nothing else is written, and every draft still waits for approval.
      if (!this.deps.meetings || !this.deps.settings.get('meetingAutoPropose')) return 0;
      let meetingDrafts = 0;
      for (const candidate of this.deps.replies.listDueForMeetingCheck(isMember, MAX_REPLY_DRAFTS_PER_CYCLE)) {
        try {
          if (await this.deps.replies.draft(candidate.id, { meetingOnly: true })) meetingDrafts++;
        } catch {
          // A calendar or model problem leaves the candidate for the operator; it never stops the cycle.
        }
      }
      return meetingDrafts;
    }
    let drafted = 0;
    for (const candidate of this.deps.replies.listDueForDrafting(isMember, MAX_REPLY_DRAFTS_PER_CYCLE)) {
      try {
        const row = await this.deps.replies.draft(candidate.id);
        if (row) {
          drafted++;
          this.draftsThisSession++;
        }
      } catch (err) {
        // A Groq outage ends the reply step for this cycle; the candidate stays for a later one.
        if (err instanceof AppError && (err.code === 'CONFIGURATION_ERROR' || err.code === 'GROQ_ERROR')) break;
      }
    }
    return drafted;
  }

  private async draftMissing(campaignId: number, enabled: boolean): Promise<number> {
    if (!enabled || !this.deps.groq.isConfigured()) return 0;
    let drafted = 0;
    for (const prospect of this.deps.campaigns.listNeedingDraft(campaignId, MAX_DRAFTS_PER_CYCLE)) {
      try {
        await this.deps.drafting.draft(prospect.id, { trigger: 'scheduler' });
        drafted++;
        this.draftsThisSession++;
      } catch (err) {
        // Already logged by the drafting service; a Groq outage must not stop the cycle.
        if (err instanceof AppError && (err.code === 'CONFIGURATION_ERROR' || err.code === 'GROQ_ERROR')) break;
      }
    }
    return drafted;
  }

  /**
   * Stop auto-sending. Persisted immediately, in the same call that decides it,
   * so a crash or a restart cannot erase the brake (live incident 2026-09-18:
   * the halt after two failed sends existed only in memory and was lost when
   * the machine went down). An existing persisted reason is kept: the first
   * halt is the one an operator was asked to review.
   */
  private halt(reason: string): void {
    const at = this.now().toISOString();
    this.haltedReason = reason;
    this.haltedAt ??= at;
    const state = this.deps.haltState.setHalt(reason, at);
    this.haltedReason = state.reason ?? reason;
    this.haltedAt = state.haltedAt ?? at;
    this.deps.activity.warning('scheduler', OUTREACH_ACTIONS.SCHEDULER_HALTED, `Auto-sending halted: ${reason}`, { metadata: { reason, haltedAt: this.haltedAt, persisted: true } });
  }

  private summarise(text: string): void {
    this.lastCycleSummary = text;
  }
}

interface OutboundStepResult {
  summary: string;
  /** The cycle's single browser slot is still free (no send happened / is in progress) and the session is usable. */
  replenishAllowed: boolean;
  hasSendable: boolean;
  sendDueAt: string | null;
  withinActiveHours: boolean;
}
