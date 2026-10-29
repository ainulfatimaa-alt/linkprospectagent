import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { LinkedInSessionService } from '../linkedin/linkedin-session.service';
import type { DailyCounterService } from '../linkedin/daily-counter.service';
import type { CampaignRepository, NewCampaign } from '../database/repositories/campaign.repository';
import type { ConnectionRepository } from '../database/repositories/connection.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ConversationRepository } from '../database/repositories/conversation.repository';
import type { FollowUpRepository } from '../database/repositories/followup.repository';
import type { ReplyCandidateRepository } from '../database/repositories/reply-candidate.repository';
import type { SyncStateRepository } from '../database/repositories/sync-state.repository';
import type { SchedulerHaltRepository } from '../database/repositories/scheduler-halt.repository';
import type {
  CampaignActionResult,
  CampaignAudiencePreview,
  CampaignCreateInput,
  CampaignListItem,
  CampaignMetrics,
  CampaignProspectRecord,
  CampaignProspectState,
  CampaignProspectStateCounts,
  CampaignRecord,
  CampaignScheduleUpdate,
  CampaignSendingStatus
} from '../../shared/types/campaigns';
import type { ProspectRecord } from '../../shared/types/prospect';
import type { CampaignSchedule } from '../linkedin/daily-counter.service';
import type { DailyRampStatus } from '../../shared/types/ramp';
import { LINKEDIN_CHALLENGE_STATES } from '../../shared/types/linkedin';
import { LINKEDIN_HARD_DAILY_CEILING } from '../../shared/constants/app';
import { isValidTimeZone, toBusinessDate } from '../../shared/utils/time';
import { describeActiveWindow, validateActiveWindow } from '../../shared/utils/active-hours';
import { AppError, ValidationError, describeError } from '../errors';
import { deriveMemberState } from './campaign-state';

export const CAMPAIGN_ACTIONS = {
  CAMPAIGN_CREATED: 'CAMPAIGN_CREATED',
  CAMPAIGN_UPDATED: 'CAMPAIGN_UPDATED',
  CAMPAIGN_AUDIENCE_REFRESHED: 'CAMPAIGN_AUDIENCE_REFRESHED',
  CAMPAIGN_STARTED: 'CAMPAIGN_STARTED',
  CAMPAIGN_START_REFUSED: 'CAMPAIGN_START_REFUSED',
  CAMPAIGN_PAUSED: 'CAMPAIGN_PAUSED',
  CAMPAIGN_RESUMED: 'CAMPAIGN_RESUMED',
  CAMPAIGN_RESUME_REFUSED: 'CAMPAIGN_RESUME_REFUSED',
  CAMPAIGN_STOPPED: 'CAMPAIGN_STOPPED',
  CAMPAIGN_SAFETY_STOPPED: 'CAMPAIGN_SAFETY_STOPPED',
  CAMPAIGN_RESTORED: 'CAMPAIGN_RESTORED'
} as const;

export class CampaignNotFoundError extends AppError {
  constructor(id: number) {
    super('CAMPAIGN_NOT_FOUND', `Campaign #${id} was not found.`);
    this.name = 'CampaignNotFoundError';
  }
}

export class CampaignStateError extends AppError {
  constructor(message: string) {
    super('CAMPAIGN_STATE', message);
    this.name = 'CampaignStateError';
  }
}

export interface CampaignServiceDeps {
  campaigns: CampaignRepository;
  connections: ConnectionRepository;
  prospects: ProspectRepository;
  messages: MessageRepository;
  conversations: ConversationRepository;
  followUps: FollowUpRepository;
  /** Inbound reply queue counts for the campaign view (optional: wired after construction). */
  replies?: ReplyCandidateRepository;
  syncState: SyncStateRepository;
  /** Persisted scheduler halt, surfaced in the campaign view (optional so older callers keep working). */
  haltState?: SchedulerHaltRepository;
  settings: SettingsService;
  session: LinkedInSessionService;
  dailyCounter: DailyCounterService;
  activity: ActivityService;
  /** True while a message is inside the browser send path (the shared send lock). A health check would navigate away from it. */
  sendInProgress?: () => boolean;
  now?: () => Date;
}

/**
 * Campaign lifecycle. A campaign is the ONLY thing that turns scheduled
 * outreach on: the scheduler processes members of the RUNNING campaign and
 * nothing else. Creating a campaign never sends; Start is the deliberate
 * action, guarded by a LinkedIn health check. Pause/Safety-stop are
 * persisted, so a restart can never resume sending on its own.
 */
export class CampaignService {
  private readonly now: () => Date;
  /** Start / resume run a live LinkedIn check; one at a time per campaign, a second click is refused, never queued. */
  private readonly transitions = new Set<number>();
  /** The scheduler's view of why a campaign is (not) sending; attached after the scheduler exists. */
  private sendingStatus: ((c: CampaignRecord) => CampaignSendingStatus) | null = null;

  attachSendingStatus(fn: (c: CampaignRecord) => CampaignSendingStatus): void {
    this.sendingStatus = fn;
  }

  constructor(private readonly deps: CampaignServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  // ---- read -------------------------------------------------------------------

  get(id: number): CampaignRecord {
    const c = this.deps.campaigns.get(id);
    if (!c) throw new CampaignNotFoundError(id);
    return c;
  }

  list(): CampaignListItem[] {
    const ramp = this.deps.dailyCounter.getStatus(this.now());
    return this.deps.campaigns.list().map((c) => {
      const counts = this.deps.campaigns.stateCounts(c.id);
      const live = this.deps.campaigns.getLive();
      const isLive = live?.id === c.id;
      const allowance = this.allowance(c, isLive, ramp);
      return {
        ...c,
        audienceCount: this.deps.campaigns.memberCount(c.id),
        sentToday: allowance.sentToday,
        dailyLimit: allowance.dailyLimit,
        replies: this.replyCount(c.id),
        pendingApprovals: counts.WAITING_FOR_APPROVAL
      };
    });
  }

  getLive(): CampaignRecord | null {
    return this.deps.campaigns.getLive();
  }

  getRunning(): CampaignRecord | null {
    return this.deps.campaigns.getRunning();
  }

  /** The schedule the daily counter / pre-send policy must use: the live campaign's, when there is one. */
  effectiveSchedule(): CampaignSchedule | null {
    const c = this.deps.campaigns.getLive();
    if (!c) return null;
    return {
      campaignId: c.id,
      businessTimezone: c.businessTimezone,
      activeHoursStart: c.activeHoursStart,
      activeHoursEnd: c.activeHoursEnd,
      rampEnabled: c.rampEnabled,
      rampStartLimit: c.rampStartLimit,
      rampDailyIncrement: c.rampDailyIncrement,
      rampMaximum: c.rampMaximum,
      rampStartDate: c.rampStartDate
    };
  }

  /** Live campaign the prospect belongs to, if any (used by the send path to refuse sends while paused / safety-stopped). */
  liveCampaignForProspect(prospectId: number): CampaignRecord | null {
    return this.deps.campaigns.campaignsForProspect(prospectId).find((c) => c.status === 'RUNNING' || c.status === 'PAUSED' || c.status === 'SAFETY_STOPPED') ?? null;
  }

  metrics(id: number): CampaignMetrics {
    const c = this.get(id);
    this.refreshMemberStates(c.id);
    const counts = this.deps.campaigns.stateCounts(c.id);
    const live = this.deps.campaigns.getLive();
    const isLive = live?.id === c.id;
    const ramp = this.deps.dailyCounter.getStatus(this.now());
    const session = this.deps.session.getStatus();
    const allowance = this.allowance(c, isLive, ramp);
    const halt = this.deps.haltState?.get() ?? null;
    return {
      campaignId: c.id,
      status: c.status,
      linkedinState: session.state,
      linkedinSessionPaused: session.sessionPaused,
      automationPaused: this.deps.settings.get('pauseAutomation'),
      schedulerHalted: halt?.halted ?? false,
      schedulerHaltReason: halt?.halted ? halt.reason : null,
      schedulerHaltedAt: halt?.halted ? halt.haltedAt : null,
      safetyStopReason: c.safetyStopReason,
      audienceCount: this.deps.campaigns.memberCount(c.id),
      states: counts,
      sentToday: allowance.sentToday,
      dailyLimit: allowance.dailyLimit,
      remainingToday: allowance.remainingToday,
      currentRampDay: allowance.rampDay,
      rampStartDate: c.rampStartDate,
      firstMessagesSentToday: ramp.firstMessagesSentToday,
      followUpsSentToday: ramp.followUpsSentToday,
      replies: this.replyCount(c.id),
      pendingApprovals: counts.WAITING_FOR_APPROVAL,
      queued: counts.QUEUED,
      ...this.queueSplit(c.id),
      autoSendFollowUps: !c.requireApprovalAfterFirstMessage,
      autoReplyToInbound: this.deps.settings.get('autoReplyToInbound'),
      inboundReplies: this.deps.replies?.stats() ?? { waiting: 0, drafted: 0, autoReplied: 0, needsReview: 0, optedOut: 0 },
      optedOut: counts.OPTED_OUT,
      needsReview: counts.NEEDS_REVIEW,
      lastSentAt: ramp.lastMessageSentAt,
      nextEligibleSendAt: isLive && c.status === 'RUNNING' ? ramp.nextEligibleSendAt : null,
      withinActiveHours: isLive ? ramp.withinActiveHours : false,
      activeHoursStart: c.activeHoursStart,
      activeHoursEnd: c.activeHoursEnd,
      businessTimezone: c.businessTimezone,
      campaignConfirmedSends: this.deps.campaigns.confirmedSends(c.id),
      sending: this.sendingStatus ? this.sendingStatus(c) : null,
      transitionInProgress: this.transitions.has(c.id)
    };
  }

  members(id: number, opts: { state?: CampaignProspectState; limit?: number; offset?: number } = {}): (CampaignProspectRecord & { prospect: ProspectRecord | null })[] {
    this.get(id);
    return this.deps.campaigns.members(id, opts).map((m) => ({ ...m, prospect: this.deps.prospects.get(m.prospectId) }));
  }

  previewAudience(): CampaignAudiencePreview {
    const stats = this.deps.connections.stats();
    const sync = this.deps.syncState.get();
    return {
      audienceType: 'EXISTING_CONNECTIONS',
      totalAvailable: stats.total,
      classified: stats.total - stats.pendingHistory,
      pendingHistory: stats.pendingHistory,
      neverContacted: stats.neverContacted,
      outboundNoReply: stats.outboundNoReply,
      inboundReply: stats.inboundReply,
      activeConversation: stats.activeConversation,
      optedOut: stats.optedOut,
      needsReview: stats.unclear,
      lastSyncedAt: sync.last_batch_at
    };
  }

  // ---- create / edit ------------------------------------------------------------

  create(input: CampaignCreateInput): CampaignRecord {
    const s = this.deps.settings.getAll();
    const draft: NewCampaign = {
      name: input.name.trim(),
      audienceType: input.audienceType ?? 'EXISTING_CONNECTIONS',
      businessTimezone: input.businessTimezone ?? s.businessTimezone,
      activeHoursStart: input.activeHoursStart ?? s.activeHoursStart,
      activeHoursEnd: input.activeHoursEnd ?? s.activeHoursEnd,
      rampEnabled: input.rampEnabled ?? true,
      rampStartLimit: input.rampStartLimit ?? 50,
      rampDailyIncrement: input.rampDailyIncrement ?? 10,
      rampMaximum: input.rampMaximum ?? LINKEDIN_HARD_DAILY_CEILING,
      rampStartDate: input.rampStartDate ?? null,
      autoSendFirstMessage: input.autoSendFirstMessage ?? false,
      // Message 2+ approval stays ON unless the operator explicitly turns on "Auto-send no-reply follow-ups".
      requireApprovalAfterFirstMessage: !(input.autoSendFollowUps ?? false)
    };
    const problems = this.validateSchedule(draft);
    if (problems.length > 0) throw new ValidationError('The campaign settings are not valid.', problems);
    const created = this.deps.campaigns.create(draft);
    const added = this.refreshAudienceMembers(created.id);
    this.deps.activity.info('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_CREATED, `Campaign "${created.name}" created with ${added} prospect(s). It will not send anything until it is started.`, {
      entityType: 'campaign',
      entityId: String(created.id),
      metadata: { campaignId: created.id, audience: added, autoSendFirstMessage: created.autoSendFirstMessage, autoSendFollowUps: !created.requireApprovalAfterFirstMessage }
    });
    return this.deps.campaigns.get(created.id) as CampaignRecord;
  }

  /** Schedule / rule changes. Explicit and logged; a RUNNING campaign keeps running and the change affects future sends only. */
  updateSchedule(id: number, update: CampaignScheduleUpdate): CampaignRecord {
    const c = this.get(id);
    if (c.status === 'COMPLETED' || c.status === 'STOPPED') throw new CampaignStateError(`A ${c.status.toLowerCase()} campaign cannot be edited.`);
    const merged: NewCampaign = {
      name: update.name ?? c.name,
      audienceType: c.audienceType,
      businessTimezone: update.businessTimezone ?? c.businessTimezone,
      activeHoursStart: update.activeHoursStart ?? c.activeHoursStart,
      activeHoursEnd: update.activeHoursEnd ?? c.activeHoursEnd,
      rampEnabled: update.rampEnabled ?? c.rampEnabled,
      rampStartLimit: update.rampStartLimit ?? c.rampStartLimit,
      rampDailyIncrement: update.rampDailyIncrement ?? c.rampDailyIncrement,
      rampMaximum: update.rampMaximum ?? c.rampMaximum,
      rampStartDate: c.rampStartDate,
      autoSendFirstMessage: update.autoSendFirstMessage ?? c.autoSendFirstMessage,
      requireApprovalAfterFirstMessage: update.autoSendFollowUps === undefined ? c.requireApprovalAfterFirstMessage : !update.autoSendFollowUps
    };
    const problems = this.validateSchedule(merged);
    if (problems.length > 0) throw new ValidationError('The schedule is not valid.', problems);
    const { autoSendFollowUps, ...rest } = update;
    const changed = Object.entries(rest).filter(([k, v]) => v !== undefined && (c as unknown as Record<string, unknown>)[k] !== v);
    if (autoSendFollowUps !== undefined && merged.requireApprovalAfterFirstMessage !== c.requireApprovalAfterFirstMessage) changed.push(['requireApprovalAfterFirstMessage', merged.requireApprovalAfterFirstMessage]);
    if (changed.length === 0) return c;
    const updated = this.deps.campaigns.update(id, Object.fromEntries(changed));
    const describe = ([k, v]: [string, unknown]): string => (k === 'requireApprovalAfterFirstMessage' ? `Auto-send no-reply follow-ups: ${v ? 'OFF (follow-up drafts require approval before sending)' : 'ON (eligible follow-ups to contacts who have not replied are sent automatically; replies still require handling)'}` : `${k}=${String(v)}`);
    this.deps.activity.info('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_UPDATED, `Campaign "${updated.name}" ${c.status === 'RUNNING' ? 'schedule changed while running; the change affects future sends only' : 'settings changed'}: ${changed.map(describe).join(', ')}.`, {
      entityType: 'campaign',
      entityId: String(id),
      metadata: { campaignId: id, status: c.status, changed: Object.fromEntries(changed) }
    });
    return updated;
  }

  /** Explicit "Refresh audience": adds classified connections that joined since; never syncs LinkedIn. */
  refreshAudience(id: number): { added: number; audienceCount: number } {
    const c = this.get(id);
    const added = this.refreshAudienceMembers(c.id);
    this.refreshMemberStates(c.id);
    const audienceCount = this.deps.campaigns.memberCount(c.id);
    this.deps.activity.info('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_AUDIENCE_REFRESHED, `Campaign "${c.name}" audience refreshed: ${added} new prospect(s), ${audienceCount} total.`, {
      entityType: 'campaign',
      entityId: String(id),
      metadata: { campaignId: id, added, audienceCount }
    });
    return { added, audienceCount };
  }

  /** Test/operator seam: add specific prospects (e.g. CSV prospects) to a campaign. */
  addProspects(id: number, prospectIds: number[]): number {
    this.get(id);
    const added = this.deps.campaigns.addMembers(id, prospectIds);
    this.refreshMemberStates(id);
    return added;
  }

  // ---- lifecycle ----------------------------------------------------------------

  /**
   * Start a DRAFT campaign. Refuses unless LinkedIn is CONNECTED and healthy,
   * there is at least one eligible member and the schedule is valid. Sets the
   * ramp start date to today's business date (campaign timezone) so Day 1 is
   * Day 1 regardless of earlier testing; never bursts (pacing applies).
   */
  async start(id: number): Promise<CampaignActionResult> {
    return this.transition(id, 'start', () => this.startNow(id));
  }

  private async startNow(id: number): Promise<CampaignActionResult> {
    const c = this.get(id);
    if (c.status === 'RUNNING') return { ok: true, campaign: c, problems: [], alreadyInState: true };
    if (c.status !== 'DRAFT') throw new CampaignStateError(`Only a draft campaign can be started (status is ${c.status}). Use Resume for a paused campaign.`);
    const live = this.deps.campaigns.getLive();
    if (live && live.id !== c.id) throw new CampaignStateError(`Campaign "${live.name}" is ${live.status}; only one campaign can be live at a time.`);

    this.refreshAudienceMembers(c.id);
    this.refreshMemberStates(c.id);
    const problems = [...(await this.healthProblems()), ...this.validateSchedule(c)];
    const counts = this.deps.campaigns.stateCounts(c.id);
    if (counts.ELIGIBLE + counts.QUEUED === 0) problems.push('The campaign has no eligible prospects (never-contacted connections). Refresh the audience or classify more connections first.');
    if (problems.length > 0) {
      this.deps.activity.warning('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_START_REFUSED, `Campaign "${c.name}" was not started: ${problems.join(' ')}`, { entityType: 'campaign', entityId: String(id), metadata: { campaignId: id, problems } });
      return { ok: false, campaign: this.get(id), problems };
    }
    // Re-read after the (slow) health check: only the state as it is NOW may be changed.
    const fresh = this.get(id);
    if (fresh.status !== 'DRAFT') {
      const running = fresh.status === 'RUNNING';
      return { ok: running, campaign: fresh, problems: running ? [] : [`The campaign changed to ${fresh.status} while LinkedIn was being checked; nothing was changed.`], alreadyInState: running };
    }
    const nowIso = this.now().toISOString();
    const rampStartDate = c.rampStartDate ?? toBusinessDate(this.now(), c.businessTimezone);
    const updated = this.deps.campaigns.update(id, { status: 'RUNNING', startedAt: nowIso, pausedAt: null, safetyStopReason: null, rampStartDate });
    this.deps.activity.info('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_STARTED, `Campaign "${c.name}" started. Ramp Day 1 = ${rampStartDate} (${c.businessTimezone}), ${counts.ELIGIBLE + counts.QUEUED} eligible prospect(s). Sends are paced within ${describeActiveWindow(c.activeHoursStart, c.activeHoursEnd)}.`, {
      entityType: 'campaign',
      entityId: String(id),
      metadata: { campaignId: id, rampStartDate, eligible: counts.ELIGIBLE + counts.QUEUED, autoSendFirstMessage: c.autoSendFirstMessage }
    });
    return { ok: true, campaign: updated, problems: [] };
  }

  pause(id: number, reason = 'Paused by the operator.'): CampaignRecord {
    const c = this.get(id);
    if (c.status !== 'RUNNING') throw new CampaignStateError(`Only a running campaign can be paused (status is ${c.status}).`);
    const updated = this.deps.campaigns.update(id, { status: 'PAUSED', pausedAt: this.now().toISOString() });
    this.deps.activity.info('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_PAUSED, `Campaign "${c.name}" paused. ${reason} Queue and progress are kept; nothing is sent while paused.`, {
      entityType: 'campaign',
      entityId: String(id),
      metadata: { campaignId: id, reason }
    });
    return updated;
  }

  /**
   * Resume a PAUSED or SAFETY_STOPPED campaign after a fresh LinkedIn health
   * check. Idempotent: an already RUNNING campaign is reported as running and
   * nothing changes. Only one start/resume runs per campaign at a time; the
   * health check is bounded (LinkedInSessionService), so this always settles.
   * Pacing prevents any catch-up burst; nothing is sent by resuming itself.
   */
  async resume(id: number): Promise<CampaignActionResult> {
    return this.transition(id, 'resume', () => this.resumeNow(id));
  }

  /** Is a start / resume for this campaign in progress right now (the UI shows it instead of guessing). */
  transitionInProgress(id: number): boolean {
    return this.transitions.has(id);
  }

  private async resumeNow(id: number): Promise<CampaignActionResult> {
    const c = this.get(id);
    if (c.status === 'RUNNING') return { ok: true, campaign: c, problems: [], alreadyInState: true };
    if (c.status !== 'PAUSED' && c.status !== 'SAFETY_STOPPED') throw new CampaignStateError(`Only a paused or safety-stopped campaign can be resumed (status is ${c.status}).`);
    const problems = await this.healthProblems();
    if (problems.length > 0) {
      this.deps.activity.warning('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_RESUME_REFUSED, `Campaign "${c.name}" was not resumed: ${problems.join(' ')}`, { entityType: 'campaign', entityId: String(id), metadata: { campaignId: id, problems } });
      return { ok: false, campaign: this.get(id), problems };
    }
    // Re-read after the (slow) health check: the operator may have stopped it meanwhile.
    const fresh = this.get(id);
    if (fresh.status === 'RUNNING') return { ok: true, campaign: fresh, problems: [], alreadyInState: true };
    if (fresh.status !== 'PAUSED' && fresh.status !== 'SAFETY_STOPPED') return { ok: false, campaign: fresh, problems: [`The campaign changed to ${fresh.status} while LinkedIn was being checked; it was not resumed.`] };
    this.refreshMemberStates(c.id);
    const updated = this.deps.campaigns.update(id, { status: 'RUNNING', pausedAt: null, safetyStopReason: null });
    this.deps.activity.info('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_RESUMED, `Campaign "${c.name}" resumed${fresh.status === 'SAFETY_STOPPED' ? ' after a safety stop' : ''}. Sending continues at the normal pace; no catch-up.`, {
      entityType: 'campaign',
      entityId: String(id),
      metadata: { campaignId: id, previousStatus: fresh.status }
    });
    return { ok: true, campaign: updated, problems: [] };
  }

  private async transition(id: number, what: 'start' | 'resume', fn: () => Promise<CampaignActionResult>): Promise<CampaignActionResult> {
    if (this.transitions.has(id)) throw new CampaignStateError(`A ${what} for this campaign is already in progress (LinkedIn is being checked). Wait for it to finish; the page shows the real status.`);
    this.transitions.add(id);
    try {
      return await fn();
    } finally {
      this.transitions.delete(id);
    }
  }

  stop(id: number): CampaignRecord {
    const c = this.get(id);
    if (c.status === 'COMPLETED' || c.status === 'STOPPED') return c;
    const updated = this.deps.campaigns.update(id, { status: 'STOPPED', completedAt: this.now().toISOString() });
    this.deps.activity.info('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_STOPPED, `Campaign "${c.name}" stopped by the operator.`, { entityType: 'campaign', entityId: String(id), metadata: { campaignId: id } });
    return updated;
  }

  /** Called by the scheduler when LinkedIn shows a challenge/restriction or the session pauses. Idempotent. */
  safetyStop(id: number, reason: string): CampaignRecord {
    const c = this.get(id);
    if (c.status !== 'RUNNING') return c;
    const updated = this.deps.campaigns.update(id, { status: 'SAFETY_STOPPED', pausedAt: this.now().toISOString(), safetyStopReason: reason });
    this.deps.activity.warning('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_SAFETY_STOPPED, `Campaign "${c.name}" SAFETY STOPPED: ${reason} Resolve it in the LinkedIn browser, check the connection, then resume the campaign.`, {
      entityType: 'campaign',
      entityId: String(id),
      metadata: { campaignId: id, reason }
    });
    return updated;
  }

  /**
   * Startup: a RUNNING campaign stays RUNNING (the scheduler will not send
   * until the LinkedIn health check passes); PAUSED / SAFETY_STOPPED stay as
   * they are. Returns the running campaign so the caller can kick off the
   * health check.
   */
  restoreAfterRestart(): CampaignRecord | null {
    const live = this.deps.campaigns.getLive();
    if (!live) return null;
    this.deps.activity.info('campaign', CAMPAIGN_ACTIONS.CAMPAIGN_RESTORED, `Campaign "${live.name}" restored as ${live.status} after restart.${live.status === 'RUNNING' ? ' Sending waits for the LinkedIn health check.' : ''}`, {
      entityType: 'campaign',
      entityId: String(live.id),
      metadata: { campaignId: live.id, status: live.status }
    });
    return live.status === 'RUNNING' ? live : null;
  }

  // ---- scheduler queries -------------------------------------------------------

  /** QUEUED members with a sendable stage-0 draft (same rules as the global sendable query plus membership). */
  listSendable(id: number, limit: number): ProspectRecord[] {
    return this.deps.campaigns.listSendable(id, limit);
  }

  /** ELIGIBLE members with no first-message row at all; rejected drafts are deliberately excluded (NEEDS_REVIEW). */
  listNeedingDraft(id: number, limit: number): ProspectRecord[] {
    return this.deps.campaigns.listNeedingDraft(id, limit);
  }

  /** Member counts per state as last persisted (call refreshMemberStates first for a fresh view). */
  stateCounts(id: number): CampaignProspectStateCounts {
    return this.deps.campaigns.stateCounts(id);
  }

  /** Every member's prospect record (scheduler sweeps). */
  memberProspects(id: number): ProspectRecord[] {
    return this.deps.campaigns.memberProspects(id);
  }

  isMember(id: number, prospectId: number): boolean {
    return this.deps.campaigns.member(id, prospectId) !== null;
  }

  // ---- member states -----------------------------------------------------------

  /** Recompute every member's campaign state from the underlying records. Cheap enough to run per scheduler cycle. */
  refreshMemberStates(id: number): void {
    for (const p of this.deps.campaigns.memberProspects(id)) {
      const connection = p.connectionId ? this.deps.connections.get(p.connectionId) : this.deps.connections.getByProspect(p.id);
      const first = this.deps.messages.currentFirstMessage(p.id);
      const lastIn = this.deps.messages.lastInbound(p.id);
      const lastOut = this.deps.messages.lastConfirmedOutbound(p.id);
      const unansweredInbound = !!lastIn && (!lastOut || Date.parse(lastIn.sentAt ?? lastIn.createdAt) > Date.parse(lastOut.sentAt ?? lastOut.createdAt));
      const conversation = this.deps.conversations.getForProspect(p.id);
      const result = deriveMemberState({
        prospect: { status: p.status, conversationStage: p.conversationStage, doNotContact: p.doNotContact, requiresReview: p.requiresReview },
        connection: connection ? { conversationState: connection.conversationState, doNotContact: connection.doNotContact } : null,
        firstMessageStatus: first?.status ?? null,
        hasOutboundInSendPath: this.deps.messages.hasOutboundInSendPath(p.id),
        hasUncertainOutbound: this.deps.messages.hasUncertainFirstMessage(p.id) || this.deps.followUps.hasUncertain(p.id),
        unansweredInbound,
        followUpCandidateStatus: this.deps.followUps.liveForProspect(p.id)?.status ?? null,
        followUpAutoSend: !this.get(id).requireApprovalAfterFirstMessage,
        conversationStatus: (conversation?.status as 'open' | 'awaiting_reply' | 'awaiting_approval' | 'paused' | 'closed' | undefined) ?? null,
        hasRecordedHistory: p.conversationStage === 0 && this.deps.messages.countRecordedHistory(p.id) > 0
      });
      this.deps.campaigns.setMemberState(id, p.id, result.state, result.reason);
    }
  }

  /**
   * Effective Message 2+ approval for a prospect: its live campaign's flag when
   * it belongs to one (RUNNING / PAUSED / SAFETY_STOPPED), else null so the
   * caller falls back to the global setting.
   */
  approvalRequiredFor(prospectId: number): boolean | null {
    const c = this.liveCampaignForProspect(prospectId);
    return c ? c.requireApprovalAfterFirstMessage : null;
  }

  // ---- helpers -----------------------------------------------------------------

  /** Truthful queue counts: first-message drafts vs. follow-up drafts vs. follow-ups awaiting approval. */
  private queueSplit(campaignId: number): { queuedFirstMessages: number; queuedFollowUps: number; followUpsAwaitingApproval: number } {
    let queuedFirstMessages = 0;
    let queuedFollowUps = 0;
    let followUpsAwaitingApproval = 0;
    for (const m of this.deps.campaigns.members(campaignId)) {
      const p = this.deps.prospects.get(m.prospectId);
      if (!p) continue;
      if (m.state === 'QUEUED') {
        if (p.conversationStage === 0) queuedFirstMessages++;
        else queuedFollowUps++;
      } else if (m.state === 'WAITING_FOR_APPROVAL' && p.conversationStage > 0 && this.deps.followUps.liveForProspect(p.id)?.status === 'DRAFTED') {
        followUpsAwaitingApproval++;
      }
    }
    return { queuedFirstMessages, queuedFollowUps, followUpsAwaitingApproval };
  }

  private replyCount(campaignId: number): number {
    let n = 0;
    for (const p of this.deps.campaigns.memberProspects(campaignId)) {
      const conn = p.connectionId ? this.deps.connections.get(p.connectionId) : this.deps.connections.getByProspect(p.id);
      if (conn && (conn.conversationState === 'INBOUND_REPLY' || conn.conversationState === 'ACTIVE_CONVERSATION')) n++;
    }
    return n;
  }

  /**
   * Today's allowance as the client sees it. Sent = the GLOBAL confirmed
   * count (every campaign and manual send shares the daily cap). The limit
   * is the live campaign's ramp value, or - for a campaign that has not
   * started - what Day 1 would allow. Remaining is always limit - sent,
   * floored at 0; a campaign's status never zeroes the displayed allowance.
   */
  private allowance(c: CampaignRecord, isLive: boolean, ramp: DailyRampStatus): { sentToday: number; dailyLimit: number; remainingToday: number; rampDay: number } {
    const sentToday = ramp.messagesSentToday;
    const dailyLimit = isLive ? ramp.dailyMessageLimit : this.limitForDay(c, 1);
    return { sentToday, dailyLimit, remainingToday: Math.max(0, dailyLimit - sentToday), rampDay: isLive ? ramp.currentRampDay : 1 };
  }

  private limitForDay(c: CampaignRecord, day: number): number {
    const ceiling = Math.min(c.rampMaximum, LINKEDIN_HARD_DAILY_CEILING, this.deps.settings.get('maxFirstMessagesPerDay'));
    if (!c.rampEnabled) return ceiling;
    return Math.max(0, Math.min(c.rampStartLimit + (day - 1) * c.rampDailyIncrement, ceiling));
  }

  /** Members = every classified connection that has a prospect record (the sync creates one when it classifies). */
  private refreshAudienceMembers(campaignId: number): number {
    const ids = this.deps.prospects.listIdsBySource('connection');
    return this.deps.campaigns.addMembers(campaignId, ids);
  }

  private validateSchedule(c: Pick<NewCampaign, 'businessTimezone' | 'activeHoursStart' | 'activeHoursEnd' | 'rampEnabled' | 'rampStartLimit' | 'rampDailyIncrement' | 'rampMaximum'>): string[] {
    const problems: string[] = [];
    if (!isValidTimeZone(c.businessTimezone)) problems.push(`"${c.businessTimezone}" is not a valid IANA timezone.`);
    // Same-day (09:00-23:00) and overnight (18:00-01:00, crossing midnight) windows are both valid; start == end is not.
    const windowProblem = validateActiveWindow(c.activeHoursStart, c.activeHoursEnd);
    if (windowProblem) problems.push(windowProblem);
    if (c.rampStartLimit > c.rampMaximum) problems.push('The Day 1 limit cannot exceed the maximum.');
    if (c.rampMaximum > LINKEDIN_HARD_DAILY_CEILING) problems.push(`The maximum cannot exceed the hard daily ceiling of ${LINKEDIN_HARD_DAILY_CEILING}.`);
    if (c.rampMaximum <= 0) problems.push('The maximum must be at least 1.');
    return problems;
  }

  /** Fresh LinkedIn check (opens the dedicated browser if needed) + safety flags. */
  private async healthProblems(): Promise<string[]> {
    const problems: string[] = [];
    // The check navigates the LinkedIn window; never do that underneath a message being typed or confirmed.
    if (this.deps.sendInProgress?.()) return ['The LinkedIn browser is busy (a message is being sent or a conversation read). Nothing was changed; try again in a minute.'];
    let status: ReturnType<LinkedInSessionService['getStatus']>;
    try {
      status = await this.deps.session.checkConnection();
    } catch (err) {
      // A failed or timed-out check is a refusal with a reason, never an unhandled error: the UI must always settle.
      return [`The LinkedIn check did not complete: ${err instanceof AppError ? err.userMessage : describeError(err)}`];
    }
    if (status.state !== 'CONNECTED') problems.push(`LinkedIn is ${status.state}${status.reason ? ` (${status.reason})` : ''}; connect LinkedIn first.`);
    if (LINKEDIN_CHALLENGE_STATES.includes(status.state)) problems.push('LinkedIn is showing a security challenge or restriction; resolve it in the browser before starting.');
    if (status.sessionPaused) problems.push(`The LinkedIn session is paused: ${status.sessionPausedReason ?? 'manual attention required'}.`);
    if (this.deps.settings.get('pauseAutomation')) problems.push('Automation is paused in Settings (pauseAutomation).');
    return problems;
  }
}
