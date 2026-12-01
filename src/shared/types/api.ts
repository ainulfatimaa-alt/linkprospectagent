import type { AppSettings, AppSettingsUpdate } from '../schemas/settings.schema';
import type { PersonaRecord, PersonaUpdate } from '../schemas/persona.schema';
import type { ActivityListQuery } from '../schemas/activity.schema';
import type { GroqStatus, GroqTestResult } from '../schemas/groq.schema';
import type { ActivityListResult } from './activity';
import type { DashboardSummary } from './dashboard';
import type { DailyRampStatus } from './ramp';
import type { AppInfo, IpcResult } from './ipc';
import type { LinkedInSessionStatus } from './linkedin';
import type { CsvImportInput, ProspectCreateInput, ProspectListQuery, ProspectUpdate } from '../schemas/prospect.schema';
import type { CsvImportSummary, ProspectListResult, ProspectRecord } from './prospect';
import type { FirstMessageSendResult, MessageRecord, ProspectDetail, SchedulerStatus, UncertainResolutionInput } from './outreach';
import type { RejectDraftRequest } from '../schemas/outreach.schema';
import type { CampaignActionResult, CampaignAudiencePreview, CampaignCreateInput, CampaignListItem, CampaignMetrics, CampaignProspectRecord, CampaignProspectState, CampaignRecord, CampaignScheduleUpdate } from './campaigns';
import type {
  ConnectionListResult,
  ConnectionNextAction,
  ConnectionRecord,
  ConnectionStats,
  StaleOutboundRefreshReport,
  ConnectionSyncStatus,
  ConversationState,
  ConversationSummary,
  FollowUpCandidate,
  FollowUpCandidateDetail,
  FollowUpListResult,
  FollowUpStatus
} from './connections';
import type { ApprovalActionResult, ApprovalDetail, ApprovalListItem, ApprovalState, ApprovalStats } from './approvals';
import type { WhatsAppLogEntry, WhatsAppStatusView } from './whatsapp';
import type { BusinessLead, DiscoveryJob, DiscoveryOverview, DiscoverySource, DiscoverySourceKind, ImportSummary, LeadFilter, ManualImportItem, PropertyLead } from './discovery';
import type { SocialConnectionsSummary, SocialPlatform, SocialResearchOverview, SocialResearchProgress, SocialResearchTask, SocialSessionStatus } from './social';
import type { ResearchOverview, ResearchPlan, ResearchRunDetail, SavedResearch, SourceDiscoveryResult } from './research';
import type { CalendarConnectionStatus, CalendarSummary, CalendarTestCheck, CalendarTestEvent, DueMeetingReminder, MeetingReminder, MeetingActionResult, MeetingDetail, MeetingExportResult, MeetingLinkStatus, MeetingListItem, MeetingListQuery, MeetingOverview, MeetingSlot } from './meetings';

export type SecretName = 'groqApiKey' | 'redditClientId' | 'redditClientSecret' | 'metaAccessToken';
export interface SecretsView {
  /** Windows secure storage is usable; when false nothing can be saved. */
  available: boolean;
  secrets: Record<SecretName, { configured: boolean; hint: string | null; updatedAt: string | null; unreadable: boolean }>;
}
export interface ReportCountsView {
  realEstate: number;
  businesses: number;
  highPriority: number;
  sources: number;
  jobs: number;
}

/**
 * The complete, explicit surface exposed to the renderer via contextBridge as
 * `window.linkprospect`. Nothing else from Node/Electron is reachable.
 */
export interface LinkProspectApi {
  app: {
    getInfo(): Promise<IpcResult<AppInfo>>;
  };
  dashboard: {
    getSummary(): Promise<IpcResult<DashboardSummary>>;
  };
  persona: {
    get(): Promise<IpcResult<PersonaRecord>>;
    update(update: PersonaUpdate): Promise<IpcResult<PersonaRecord>>;
    reset(): Promise<IpcResult<PersonaRecord>>;
  };
  settings: {
    getAll(): Promise<IpcResult<AppSettings>>;
    update(update: AppSettingsUpdate): Promise<IpcResult<AppSettings>>;
    reset(): Promise<IpcResult<AppSettings>>;
    /** Typed confirmation, checked in the main process; pauses running campaigns first. */
    releaseEmergencyStop(confirmation: string): Promise<IpcResult<{ pausedCampaigns: number }>>;
    getRampStatus(): Promise<IpcResult<DailyRampStatus>>;
  };
  activity: {
    list(query?: Partial<ActivityListQuery>): Promise<IpcResult<ActivityListResult>>;
  };
  groq: {
    testConnection(): Promise<IpcResult<GroqTestResult>>;
    getStatus(): Promise<IpcResult<GroqStatus>>;
  };
  /**
   * LinkedIn session controls. Deliberately narrow: no URL, no script, no
   * selector ever crosses this boundary. The renderer can only ask the main
   * process to open the login page, re-check, close, or read status.
   */
  linkedin: {
    getStatus(): Promise<IpcResult<LinkedInSessionStatus>>;
    checkConnection(): Promise<IpcResult<LinkedInSessionStatus>>;
    openLogin(): Promise<IpcResult<LinkedInSessionStatus>>;
    closeBrowser(): Promise<IpcResult<LinkedInSessionStatus>>;
  };
  /** Phase 3: prospect records. CSV content is passed as text; the renderer never touches the filesystem. */
  prospects: {
    list(query?: Partial<ProspectListQuery>): Promise<IpcResult<ProspectListResult>>;
    get(prospectId: number): Promise<IpcResult<ProspectRecord>>;
    create(input: ProspectCreateInput): Promise<IpcResult<ProspectRecord>>;
    update(prospectId: number, update: ProspectUpdate): Promise<IpcResult<ProspectRecord>>;
    importCsv(input: CsvImportInput): Promise<IpcResult<CsvImportSummary>>;
  };
  /**
   * Phase 3: first-message outreach. `sendNow` runs the SAME guarded send
   * path as the scheduler - every pre-send check applies; there is no bypass.
   */
  outreach: {
    getDetail(prospectId: number): Promise<IpcResult<ProspectDetail>>;
    draft(prospectId: number): Promise<IpcResult<MessageRecord>>;
    regenerate(prospectId: number): Promise<IpcResult<MessageRecord>>;
    sendNow(prospectId: number): Promise<IpcResult<FirstMessageSendResult>>;
    resolveUncertain(input: UncertainResolutionInput): Promise<IpcResult<MessageRecord>>;
    /** Withdraw the current draft (kept for audit, never sendable). */
    rejectDraft(input: RejectDraftRequest): Promise<IpcResult<MessageRecord>>;
  };
  scheduler: {
    getStatus(): Promise<IpcResult<SchedulerStatus>>;
    start(): Promise<IpcResult<SchedulerStatus>>;
    stop(): Promise<IpcResult<SchedulerStatus>>;
    runNow(): Promise<IpcResult<SchedulerStatus>>;
    clearHalt(): Promise<IpcResult<SchedulerStatus>>;
  };
  /** Campaigns: the client-facing unit of outreach. Start is the only action that enables scheduled sends. */
  campaigns: {
    list(): Promise<IpcResult<CampaignListItem[]>>;
    get(campaignId: number): Promise<IpcResult<CampaignRecord>>;
    create(input: CampaignCreateInput): Promise<IpcResult<CampaignRecord>>;
    update(campaignId: number, update: CampaignScheduleUpdate): Promise<IpcResult<CampaignRecord>>;
    previewAudience(): Promise<IpcResult<CampaignAudiencePreview>>;
    refreshAudience(campaignId: number): Promise<IpcResult<{ added: number; audienceCount: number }>>;
    start(campaignId: number): Promise<IpcResult<CampaignActionResult>>;
    pause(campaignId: number): Promise<IpcResult<CampaignRecord>>;
    resume(campaignId: number): Promise<IpcResult<CampaignActionResult>>;
    stop(campaignId: number): Promise<IpcResult<CampaignRecord>>;
    getMetrics(campaignId: number): Promise<IpcResult<CampaignMetrics>>;
    listProspects(query: { campaignId: number; state?: CampaignProspectState; limit?: number; offset?: number }): Promise<IpcResult<(CampaignProspectRecord & { prospect: ProspectRecord | null })[]>>;
  };
  /** Phase 3.5: existing connections. Sync is read-only and resumable; the renderer only starts/pauses it. */
  connections: {
    getSyncStatus(): Promise<IpcResult<ConnectionSyncStatus>>;
    startSync(): Promise<IpcResult<ConnectionSyncStatus>>;
    resumeSync(): Promise<IpcResult<ConnectionSyncStatus>>;
    pauseSync(): Promise<IpcResult<ConnectionSyncStatus>>;
    runBatchNow(): Promise<IpcResult<ConnectionSyncStatus>>;
    /** One explicit read-only discovery page (1-50, default = setting). */
    runDiscoveryBatch(batchSize?: number): Promise<IpcResult<ConnectionSyncStatus>>;
    /** One explicit read-only history-check batch (1-25, default = setting). */
    runHistoryBatch(batchSize?: number): Promise<IpcResult<ConnectionSyncStatus>>;
    /** One explicit read-only re-verification batch (1-25, default = setting): re-reads pre-fix NEVER_CONTACTED rows and unsettled-history UNCLEAR rows through the settled history reader. */
    runReverifyBatch(batchSize?: number): Promise<IpcResult<ConnectionSyncStatus>>;
    /** One explicit read-only reconcile batch (1-25, default 2): re-reads replied conversations older than 24 h so a manual operator reply on LinkedIn is recorded. */
    runReconcileBatch(batchSize?: number): Promise<IpcResult<ConnectionSyncStatus>>;
    /** Read-only refresh of stale OUTBOUND_NO_REPLY conversations (batch 1-25, default 10; threshold 0-720 h, default 24). `connectionIds` (diagnostics only, not used by the UI) reads exactly those 1-25 connections, each still subject to every selection rule. Refuses while a campaign is RUNNING; never sends, drafts or resumes anything. */
    runStaleOutboundRefresh(request?: { batchSize?: number; olderThanHours?: number; connectionIds?: number[] }): Promise<IpcResult<StaleOutboundRefreshReport>>;
    getStats(): Promise<IpcResult<ConnectionStats>>;
    list(query?: { limit?: number; offset?: number; state?: ConversationState; nextAction?: ConnectionNextAction; search?: string }): Promise<IpcResult<ConnectionListResult>>;
    setDoNotContact(connectionId: number, on: boolean, reason: string | null): Promise<IpcResult<ConnectionRecord>>;
    markEligible(connectionId: number): Promise<IpcResult<ConnectionRecord>>;
    getConversationSummary(connectionId: number): Promise<IpcResult<ConversationSummary>>;
  };
  /**
   * Reply approvals: once a contact has replied, nothing is sent without one of these decisions. approve() sends the
   * AI suggestion exactly as shown; edit() sends the operator's exact text; reject() guarantees nothing is sent.
   * Every send runs the full guarded LinkedIn send path.
   */
  approvals: {
    list(query?: { states?: ApprovalState[]; limit?: number; offset?: number }): Promise<IpcResult<{ items: ApprovalListItem[]; total: number }>>;
    get(approvalId: number): Promise<IpcResult<ApprovalDetail>>;
    stats(): Promise<IpcResult<ApprovalStats>>;
    approve(approvalId: number): Promise<IpcResult<ApprovalActionResult>>;
    edit(approvalId: number, text: string): Promise<IpcResult<ApprovalActionResult>>;
    reject(approvalId: number, reason?: string | null): Promise<IpcResult<ApprovalActionResult>>;
    /** Try an approved reply again now (it waits for a send slot otherwise). */
    send(approvalId: number): Promise<IpcResult<ApprovalActionResult>>;
    /** Retry a cleanly FAILED send (never available for UNCERTAIN). */
    retry(approvalId: number): Promise<IpcResult<ApprovalActionResult>>;
    generateSuggestion(approvalId: number): Promise<IpcResult<ApprovalListItem>>;
  };
  /** WhatsApp approval channel: connection status, linking and the command audit log (masked numbers only). */
  whatsapp: {
    getStatus(): Promise<IpcResult<WhatsAppStatusView>>;
    connect(): Promise<IpcResult<WhatsAppStatusView>>;
    disconnect(forget?: boolean): Promise<IpcResult<WhatsAppStatusView>>;
    log(): Promise<IpcResult<WhatsAppLogEntry[]>>;
  };
  /** Social lead discovery: sources, leads, search history and manual import. Social posts come from supervised browser research (social.*). Never publishes anything. */
  discovery: {
    overview(): Promise<IpcResult<DiscoveryOverview>>;
    addSource(input: { kind: Exclude<DiscoverySourceKind, 'manual_import'>; name?: string; target: string; query?: string | null }): Promise<IpcResult<DiscoverySource>>;
    updateSource(sourceId: number, fields: { name?: string; query?: string | null; enabled?: boolean }): Promise<IpcResult<DiscoverySource>>;
    removeSource(sourceId: number): Promise<IpcResult<boolean>>;
    /** The daily job now: classify waiting posts and write the daily report (reads no platform). */
    runNow(): Promise<IpcResult<DiscoveryJob>>;
    listJobs(limit?: number): Promise<IpcResult<DiscoveryJob[]>>;
    importPosts(items: ManualImportItem[]): Promise<IpcResult<ImportSummary>>;
    importCsv(csv: string): Promise<IpcResult<ImportSummary>>;
    propertyLeads(filter?: LeadFilter): Promise<IpcResult<{ items: PropertyLead[]; total: number }>>;
    businessLeads(filter?: LeadFilter): Promise<IpcResult<{ items: BusinessLead[]; total: number }>>;
    setLeadStatus(kind: 'property' | 'business', leadId: number, status: 'new' | 'reviewed' | 'contacted' | 'converted' | 'ignored'): Promise<IpcResult<boolean>>;
  };
  /**
   * Facebook / Instagram / Reddit research in the operator's own signed-in, visible browser windows
   * (one dedicated profile per platform). Read-only: nothing posts, comments, likes, votes, messages,
   * follows, joins or sends requests. Sources are discovery sources (discovery.addSource); the
   * research settings are app settings. Runs start only here; the daily schedule just queues them.
   */
  /** One-prompt AI lead research: plan, sources, supervised runs, saved daily research. */
  research: {
    overview(): Promise<IpcResult<ResearchOverview>>;
    previewPlan(prompt: string): Promise<IpcResult<ResearchPlan>>;
    createRun(input: { prompt: string; plan?: ResearchPlan }): Promise<IpcResult<ResearchRunDetail>>;
    get(runId: number): Promise<IpcResult<ResearchRunDetail>>;
    updatePlan(input: { runId: number; plan: ResearchPlan }): Promise<IpcResult<ResearchRunDetail>>;
    discoverSources(input: { runId: number; platform: SocialPlatform }): Promise<IpcResult<SourceDiscoveryResult>>;
    setSourceSelected(input: { sourceId: number; selected: boolean }): Promise<IpcResult<ResearchRunDetail>>;
    /** Start a prepared run. Facebook without a selected group searches for groups first (the run is returned not started), unless skipPlatforms names it. */
    start(input: { runId: number; skipPlatforms?: SocialPlatform[] }): Promise<IpcResult<ResearchRunDetail>>;
    stop(): Promise<IpcResult<boolean>>;
    cancel(runId: number): Promise<IpcResult<ResearchRunDetail>>;
    saveDaily(input: { runId: number; name?: string; dailyTime?: string | null; exportFolder?: string | null; platforms?: SocialPlatform[]; lookbackDays?: number }): Promise<IpcResult<SavedResearch>>;
    setSavedEnabled(input: { savedId: number; enabled: boolean }): Promise<IpcResult<SavedResearch>>;
    updateSaved(input: { savedId: number; name?: string; dailyTime?: string | null; exportFolder?: string | null; enabled?: boolean }): Promise<IpcResult<SavedResearch>>;
    /** Folder picker for the daily Excel destination (main-process dialog); null when cancelled. */
    chooseFolder(): Promise<IpcResult<string | null>>;
    deleteSaved(savedId: number): Promise<IpcResult<boolean>>;
  };
  social: {
    connections(): Promise<IpcResult<SocialConnectionsSummary>>;
    overview(platform: SocialPlatform): Promise<IpcResult<SocialResearchOverview>>;
    openLogin(platform: SocialPlatform): Promise<IpcResult<SocialSessionStatus>>;
    checkConnection(platform: SocialPlatform): Promise<IpcResult<SocialSessionStatus>>;
    closeBrowser(platform: SocialPlatform): Promise<IpcResult<SocialSessionStatus>>;
    /** Close the window and delete the platform's dedicated profile (its saved sign-in). The account itself is not changed. */
    disconnect(platform: SocialPlatform): Promise<IpcResult<SocialSessionStatus>>;
    startResearch(platform: SocialPlatform, taskId?: number): Promise<IpcResult<SocialResearchTask>>;
    stopResearch(platform: SocialPlatform): Promise<IpcResult<SocialResearchProgress | null>>;
    cancelTask(platform: SocialPlatform, taskId: number): Promise<IpcResult<SocialResearchTask>>;
  };
  /** Excel export through the native save dialog; reveal() only works for files written in this session. */
  reports: {
    exportExcel(filter?: LeadFilter): Promise<IpcResult<{ saved: boolean; path: string | null; counts: ReportCountsView | null }>>;
    reveal(path: string): Promise<IpcResult<boolean>>;
  };
  /** Credentials in Windows secure storage: set / clear / masked status. A value can never be read back. */
  secrets: {
    status(): Promise<IpcResult<SecretsView>>;
    set(name: SecretName, value: string): Promise<IpcResult<SecretsView>>;
    clear(name: SecretName): Promise<IpcResult<SecretsView>>;
  };
  backup: {
    create(): Promise<IpcResult<{ saved: boolean; path: string | null }>>;
  };
  /** Phase 3.5: follow-up candidates. `sendNow` uses the SAME guarded send path; there is no auto-send. */
  followups: {
    list(query?: { limit?: number; offset?: number; status?: FollowUpStatus }): Promise<IpcResult<FollowUpListResult>>;
    getDetail(candidateId: number): Promise<IpcResult<FollowUpCandidateDetail>>;
    draft(candidateId: number): Promise<IpcResult<MessageRecord>>;
    skip(candidateId: number, reason: string): Promise<IpcResult<FollowUpCandidate>>;
    sendNow(candidateId: number): Promise<IpcResult<FirstMessageSendResult>>;
  };
  /**
   * Meeting automation. LinkedIn meeting messages are reply drafts approved in Approvals; these calls never send a
   * LinkedIn message. Google tokens and the client secret are never returned.
   */
  meetings: {
    overview(): Promise<IpcResult<MeetingOverview>>;
    list(query?: MeetingListQuery): Promise<IpcResult<{ items: MeetingListItem[]; total: number }>>;
    get(meetingId: number): Promise<IpcResult<MeetingDetail>>;
    availability(meetingId?: number | null): Promise<IpcResult<MeetingSlot[]>>;
    /** Book the chosen slot (or `slot`, chosen by the operator) after a fresh calendar check; moves a booked meeting. */
    book(meetingId: number, slot?: MeetingSlot | null): Promise<IpcResult<MeetingActionResult>>;
    verifyBooking(meetingId: number): Promise<IpcResult<MeetingActionResult>>;
    cancel(meetingId: number, reason?: string | null): Promise<IpcResult<MeetingActionResult>>;
    close(meetingId: number): Promise<IpcResult<MeetingActionResult>>;
    setAttendee(meetingId: number, email: string | null): Promise<IpcResult<MeetingActionResult>>;
    setProspectTimezone(meetingId: number, timeZone: string | null): Promise<IpcResult<MeetingActionResult>>;
    markLinkVerified(): Promise<IpcResult<MeetingLinkStatus>>;
    dueReminders(): Promise<IpcResult<DueMeetingReminder[]>>;
    markReminderSent(reminderId: number): Promise<IpcResult<MeetingReminder>>;
    skipReminder(reminderId: number): Promise<IpcResult<MeetingReminder>>;
    activity(): Promise<IpcResult<{ at: string; severity: string; action: string; summary: string }[]>>;
    exportFile(format: 'csv' | 'xlsx', query?: MeetingListQuery): Promise<IpcResult<MeetingExportResult>>;
    calendarStatus(): Promise<IpcResult<CalendarConnectionStatus>>;
    /** Opens Google's consent page in the system browser and waits for it (up to 5 minutes). */
    connectCalendar(): Promise<IpcResult<CalendarConnectionStatus>>;
    cancelConnect(): Promise<IpcResult<CalendarConnectionStatus>>;
    disconnectCalendar(): Promise<IpcResult<CalendarConnectionStatus>>;
    listCalendars(): Promise<IpcResult<CalendarSummary[]>>;
    selectCalendar(calendarId: string): Promise<IpcResult<CalendarConnectionStatus>>;
    setClientSecret(value: string): Promise<IpcResult<CalendarConnectionStatus>>;
    clearClientSecret(): Promise<IpcResult<CalendarConnectionStatus>>;
    /** Read-only: OAuth, permissions, calendars and free/busy. Creates nothing. */
    testCheck(): Promise<IpcResult<CalendarTestCheck>>;
    /** Creates the clearly-labelled test event; an invitation is sent only when attendeeEmail is given. */
    testCreate(start: string, attendeeEmail: string | null): Promise<IpcResult<CalendarTestEvent>>;
    testReschedule(start: string): Promise<IpcResult<CalendarTestEvent>>;
    testCancel(): Promise<IpcResult<CalendarTestEvent>>;
  };
}
