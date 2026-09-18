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
import { LINKEDIN_CHALLENGE_STATES } from '../../shared/types/linkedin';
import type { SchedulerStatus, SendOutcome } from '../../shared/types/outreach';
import type { CampaignRecord } from '../../shared/types/campaigns';
import type { LinkedInSessionStatus } from '../../shared/types/linkedin';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { AppError, describeError } from '../errors';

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
  /** Inbound replies: detection, reconciliation and drafting (never sends; sending goes through the guarded send path). */
  replies: InboundReplyService;
  /** Keeps the running campaign supplied with prospects (read-only LinkedIn work, after the outbound step). */
  replenishment: CampaignReplenishmentService;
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
      replenishment: this.deps.replenishment.getStatus(running)
    };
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
    if (this.cycleInFlight) return this.cycleInFlight;
    this.cycleInFlight = this.cycle().finally(() => {
      this.cycleInFlight = null;
    });
    return this.cycleInFlight;
  }

  // ---------------------------------------------------------------------------

  private schedule(delayMs: number): void {
    if (!this.running) return;
    if (this.timer) this.clearTimeoutFn(this.timer);
    this.nextCycleAt = new Date(this.now().getTime() + delayMs).toISOString();
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      void this.runCycle().finally(() => this.schedule(this.deps.settings.get('schedulerPollSeconds') * 1000));
    }, delayMs);
  }

  private async cycle(): Promise<void> {
    this.lastCycleAt = this.now().toISOString();
    try {
      const s = this.deps.settings.getAll();
      // Campaign lifecycle is the only trigger for scheduled outreach: no RUNNING campaign, nothing happens.
      const campaign = this.deps.campaigns.getRunning();
      if (!campaign) return this.summarise('No running campaign.');

      // Safety first: a challenge / restriction / paused session stops the campaign before anything else runs.
      const session = this.deps.session.getStatus();
      if (session.browserOpen && LINKEDIN_CHALLENGE_STATES.includes(session.state)) {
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
      // Inbound replies come first, in drafting as in sending: detection and reconciliation always run (database-only,
      // no browser, no model) and are what closes a waiting inbound the operator answered on LinkedIn by hand.
      // Drafting only happens when automatic replies are switched on - with the setting off nothing is generated and
      // nothing can be sent.
      const repliesDrafted = await this.replyStep(campaign, s.autoReplyToInbound);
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
    const followUpCandidate = followUpsAuto ? this.deps.followUps.listSendableForScheduler(isMember, 1)[0] ?? null : null;
    // An inbound reply outranks cold outreach: someone who wrote to us waits for an answer before anyone else is chased.
    const replyCandidate = this.deps.settings.get('autoReplyToInbound') ? this.deps.replies.nextSendable(isMember) : null;
    const hasSendable = replyCandidate !== null || firstMessageCandidate !== null || followUpCandidate !== null;
    const sendDueAt = ramp.nextEligibleSendAt;
    if (!replyCandidate && !campaign.autoSendFirstMessage && !followUpsAuto) return yes(`${drafted} drafted. Campaign "${campaign.name}" has auto-send off: drafts wait for manual Send Now.`);
    if (ramp.remainingMessagesToday <= 0) return yes(`${drafted} drafted. Daily limit reached (${ramp.messagesSentToday}/${ramp.dailyMessageLimit}).`);
    if (sendDueAt && Date.parse(sendDueAt) > this.now().getTime()) {
      return yes(`${drafted} drafted. Pacing: next send eligible at ${sendDueAt}.`, { hasSendable, sendDueAt });
    }
    if (this.deps.sending.sendInProgress) return no('A send is already in progress.');

    // ONE outbound action per cycle, in priority order: an inbound reply first, then a first message to a
    // never-contacted member, then one due follow-up. Whichever is chosen, the cycle is spent: a reply that turns out
    // to be blocked or stale does NOT fall through to sending a different prospect.
    if (!replyCandidate && !firstMessageCandidate && !followUpCandidate) return yes(`${drafted} drafted. No sendable drafts in campaign "${campaign.name}".`);
    const what = replyCandidate
      ? `reply #${replyCandidate.id} to #${replyCandidate.prospectId}`
      : firstMessageCandidate
        ? `#${firstMessageCandidate.id}`
        : `follow-up #${followUpCandidate!.id} to #${followUpCandidate!.prospectId}`;
    const result = replyCandidate
      ? await this.deps.sending.sendReply(replyCandidate.id, 'scheduler')
      : firstMessageCandidate
        ? await this.deps.sending.sendFirstMessage(firstMessageCandidate.id, 'scheduler')
        : await this.deps.sending.sendFollowUp(followUpCandidate!.id, 'scheduler');
    const candidate = { id: replyCandidate?.prospectId ?? firstMessageCandidate?.id ?? followUpCandidate!.prospectId };
    this.lastSendOutcome = result.outcome;
    this.lastSendAt = result.at;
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
        if (result.accountState && LINKEDIN_CHALLENGE_STATES.includes(result.accountState)) {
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
   *  - with automatic replies ON, draft a bounded number of due candidates
   *    (classification decides AUTO_REPLY or REQUIRE_APPROVAL; anything unsafe
   *    is parked for review, an opt-out stops outreach and is never answered).
   * Returns how many replies were drafted.
   */
  private async replyStep(campaign: CampaignRecord, autoReplyEnabled: boolean): Promise<number> {
    const isMember = (prospectId: number): boolean => this.deps.campaigns.isMember(campaign.id, prospectId);
    this.deps.replies.ensureCandidates();
    if (!autoReplyEnabled || !this.deps.groq.isConfigured()) return 0;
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
