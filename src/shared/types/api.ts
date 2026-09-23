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
  /** Phase 3.5: follow-up candidates. `sendNow` uses the SAME guarded send path; there is no auto-send. */
  followups: {
    list(query?: { limit?: number; offset?: number; status?: FollowUpStatus }): Promise<IpcResult<FollowUpListResult>>;
    getDetail(candidateId: number): Promise<IpcResult<FollowUpCandidateDetail>>;
    draft(candidateId: number): Promise<IpcResult<MessageRecord>>;
    skip(candidateId: number, reason: string): Promise<IpcResult<FollowUpCandidate>>;
    sendNow(candidateId: number): Promise<IpcResult<FirstMessageSendResult>>;
  };
}
