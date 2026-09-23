import { closeDatabase, openDatabase, type AppDatabase } from './database/database';
import { SettingsRepository } from './database/repositories/settings.repository';
import { PersonaRepository } from './database/repositories/persona.repository';
import { ActivityRepository } from './database/repositories/activity.repository';
import { DashboardRepository } from './database/repositories/dashboard.repository';
import { DailyCounterRepository } from './database/repositories/daily-counter.repository';
import { ProspectRepository } from './database/repositories/prospect.repository';
import { MessageRepository } from './database/repositories/message.repository';
import { ConversationRepository } from './database/repositories/conversation.repository';
import { ConnectionRepository } from './database/repositories/connection.repository';
import { SyncStateRepository } from './database/repositories/sync-state.repository';
import { SchedulerHaltRepository } from './database/repositories/scheduler-halt.repository';
import { ReplyCandidateRepository } from './database/repositories/reply-candidate.repository';
import { FollowUpRepository } from './database/repositories/followup.repository';
import { ActivityService } from './activity/activity.service';
import { SettingsService } from './settings/settings.service';
import { PersonaService } from './persona/persona.service';
import { DashboardService } from './dashboard/dashboard.service';
import { DailyCounterService } from './linkedin/daily-counter.service';
import { GroqService } from './groq/groq.service';
import type { GroqConfig } from './groq/groq.types';
import type { LinkedInProvider } from './providers';
import { LinkedInBrowserProvider } from './linkedin/LinkedInBrowserProvider';
import { LinkedInSessionService } from './linkedin/linkedin-session.service';
import { ProspectService } from './prospects/prospect.service';
import { FirstMessageService } from './outreach/first-message.service';
import { OutboundSendService } from './outreach/first-message-send.service';
import { FollowUpService } from './followups/followup.service';
import { ConnectionSyncService } from './connections/connection-sync.service';
import { StaleOutboundRefreshService } from './connections/stale-outbound-refresh.service';
import { SendLock } from './outreach/send-lock';
import { OutreachSchedulerService } from './scheduler/outreach-scheduler.service';
import { CampaignRepository } from './database/repositories/campaign.repository';
import { CampaignService } from './campaigns/campaign.service';
import { CampaignReplenishmentService } from './campaigns/replenishment.service';
import { InboundReplyService } from './replies/inbound-reply.service';
import { DEFAULT_GROQ_MODEL, OUTREACH_ACTIONS } from '../shared/constants/app';

export interface AppContextOptions {
  databasePath: string;
  /** Dedicated LinkedIn browser profile directory (never the user's everyday browser profile). */
  linkedinProfileDir: string;
  /** Secrets are read from the environment in the main process only. */
  env: { groqApiKey: string | null; groqModel: string | null };
  /** Test seam: inject a fake LinkedIn provider instead of launching a real browser. */
  linkedinProviderFactory?: (opts: { onBrowserClosed: (reason: string) => void }) => LinkedInProvider;
  /** Test seam: fake fetch for Groq. */
  groqFetch?: typeof fetch;
  /** Test seam: controllable clock for ramp / pacing / scheduler logic. */
  now?: () => Date;
  /** Test seam: timers for the scheduler / sync loops and the intra-batch wait. */
  timers?: { setTimeoutFn: typeof setTimeout; clearTimeoutFn: typeof clearTimeout; waitFn?: (ms: number) => Promise<void> };
}

/**
 * Composition root: wires repositories and services together over one
 * database connection. Used by the Electron main process and by CLI scripts.
 */
export class AppContext {
  readonly db: AppDatabase;
  readonly databasePath: string;
  readonly activity: ActivityService;
  readonly settings: SettingsService;
  readonly persona: PersonaService;
  readonly dashboard: DashboardService;
  readonly dailyCounter: DailyCounterService;
  readonly groq: GroqService;
  readonly linkedinProvider: LinkedInProvider;
  readonly linkedinSession: LinkedInSessionService;
  // Phase 3
  readonly prospectRepo: ProspectRepository;
  readonly messageRepo: MessageRepository;
  readonly conversationRepo: ConversationRepository;
  readonly counterRepo: DailyCounterRepository;
  readonly prospects: ProspectService;
  readonly firstMessages: FirstMessageService;
  readonly sending: OutboundSendService;
  readonly sendLock: SendLock;
  readonly scheduler: OutreachSchedulerService;
  // Phase 3.5
  readonly connectionRepo: ConnectionRepository;
  readonly syncStateRepo: SyncStateRepository;
  readonly schedulerHaltRepo: SchedulerHaltRepository;
  readonly replyCandidateRepo: ReplyCandidateRepository;
  readonly followUpRepo: FollowUpRepository;
  readonly followUps: FollowUpService;
  readonly connectionSync: ConnectionSyncService;
  /** Read-only refresh of stale OUTBOUND_NO_REPLY conversations (operator action; never sends). */
  readonly staleOutboundRefresh: StaleOutboundRefreshService;
  // Campaigns
  readonly campaignRepo: CampaignRepository;
  readonly campaigns: CampaignService;
  readonly replenishment: CampaignReplenishmentService;
  readonly replies: InboundReplyService;

  private constructor(opts: AppContextOptions, db: AppDatabase) {
    const now = opts.now ?? (() => new Date());
    this.db = db;
    this.databasePath = opts.databasePath;
    this.activity = new ActivityService(new ActivityRepository(db));
    this.settings = new SettingsService(new SettingsRepository(db), this.activity);
    this.persona = new PersonaService(new PersonaRepository(db), this.activity);
    const dashboardRepo = new DashboardRepository(db);
    this.dashboard = new DashboardService(dashboardRepo, this.settings);
    this.prospectRepo = new ProspectRepository(db);
    this.messageRepo = new MessageRepository(db);
    this.conversationRepo = new ConversationRepository(db);
    this.counterRepo = new DailyCounterRepository(db);
    // The live campaign's schedule (hours + ramp) governs the daily counter; the global hard ceiling still applies on top.
    let campaignsRef: CampaignService | null = null;
    this.dailyCounter = new DailyCounterService(this.settings, this.counterRepo, dashboardRepo, () => this.prospectRepo.countSendable(), () => campaignsRef?.effectiveSchedule() ?? null);
    this.groq = new GroqService(
      {
        getConfig: (): GroqConfig => ({
          apiKey: opts.env.groqApiKey,
          // Settings override the .env default so the model can be changed in the UI.
          model: this.settings.get('groqModel') || opts.env.groqModel || DEFAULT_GROQ_MODEL,
          baseUrl: 'https://api.groq.com/openai/v1'
        })
      },
      this.activity,
      opts.groqFetch ?? fetch
    );

    // LinkedIn session (Phase 2). The provider is the only Playwright user; the
    // service owns login flow, pause policy and status.
    let sessionRef: LinkedInSessionService | null = null;
    const onBrowserClosed = (reason: string): void => sessionRef?.handleBrowserClosedExternally(reason);
    this.linkedinProvider = opts.linkedinProviderFactory
      ? opts.linkedinProviderFactory({ onBrowserClosed })
      : new LinkedInBrowserProvider({
          profileDir: opts.linkedinProfileDir,
          getLaunchConfig: () => ({
            channel: this.settings.get('linkedinBrowserChannel'),
            navigationTimeoutMs: this.settings.get('linkedinNavigationTimeoutSeconds') * 1000
          }),
          onBrowserClosed
        });
    this.linkedinSession = new LinkedInSessionService(this.linkedinProvider, this.settings, this.activity, {
      profilePath: opts.linkedinProfileDir,
      loginPollMs: 3_000,
      now
    });
    sessionRef = this.linkedinSession;

    // Phase 3: prospects -> drafting -> guarded send -> scheduler. One lock, one send path.
    this.prospects = new ProspectService(this.prospectRepo, this.activity);
    this.connectionRepo = new ConnectionRepository(db);
    this.firstMessages = new FirstMessageService({
      prospects: this.prospects,
      prospectRepo: this.prospectRepo,
      connections: this.connectionRepo,
      messages: this.messageRepo,
      conversations: this.conversationRepo,
      persona: this.persona,
      settings: this.settings,
      groq: this.groq,
      activity: this.activity,
      now
    });
    // Phase 3.5: existing connections, follow-ups. One browser lock is shared by sends and sync batches.
    this.syncStateRepo = new SyncStateRepository(db);
    this.schedulerHaltRepo = new SchedulerHaltRepository(db);
    this.replyCandidateRepo = new ReplyCandidateRepository(db);
    this.followUpRepo = new FollowUpRepository(db);
    this.followUps = new FollowUpService({
      candidates: this.followUpRepo,
      messages: this.messageRepo,
      prospects: this.prospectRepo,
      connections: this.connectionRepo,
      persona: this.persona,
      settings: this.settings,
      groq: this.groq,
      activity: this.activity,
      now,
      approvalRequiredFor: (prospectId) => campaignsRef?.approvalRequiredFor(prospectId) ?? null
    });
    this.sendLock = new SendLock();
    this.campaignRepo = new CampaignRepository(db);
    this.campaigns = new CampaignService({
      campaigns: this.campaignRepo,
      connections: this.connectionRepo,
      prospects: this.prospectRepo,
      messages: this.messageRepo,
      conversations: this.conversationRepo,
      followUps: this.followUpRepo,
      syncState: this.syncStateRepo,
      replies: this.replyCandidateRepo,
      settings: this.settings,
      session: this.linkedinSession,
      dailyCounter: this.dailyCounter,
      activity: this.activity,
      now
    });
    campaignsRef = this.campaigns;
    let schedulerRef: OutreachSchedulerService | null = null;
    let connectionSyncRef: ConnectionSyncService | null = null;
    this.sending = new OutboundSendService({
      provider: this.linkedinProvider,
      session: this.linkedinSession,
      settings: this.settings,
      dailyCounter: this.dailyCounter,
      counters: this.counterRepo,
      prospects: this.prospectRepo,
      messages: this.messageRepo,
      conversations: this.conversationRepo,
      followUps: this.followUpRepo,
      replies: this.replyCandidateRepo,
      connections: this.connectionRepo,
      activity: this.activity,
      lock: this.sendLock,
      now,
      isSchedulerHalted: () => schedulerRef?.isHalted() ?? false,
      campaignForProspect: (prospectId) => this.campaigns.liveCampaignForProspect(prospectId),
      approvalRequiredFor: (prospectId) => this.campaigns.approvalRequiredFor(prospectId),
      reclassifyFromThread: (prospectId, messages, threadUrl) => void connectionSyncRef?.classifyObservedThread(prospectId, messages, threadUrl),
      assignMessageToCampaign: (messageId, campaignId) => this.campaignRepo.assignMessage(messageId, campaignId)
    });
    this.connectionSync = new ConnectionSyncService({
      provider: this.linkedinProvider,
      session: this.linkedinSession,
      settings: this.settings,
      connections: this.connectionRepo,
      syncState: this.syncStateRepo,
      prospects: this.prospectRepo,
      messages: this.messageRepo,
      conversations: this.conversationRepo,
      followUps: this.followUps,
      activity: this.activity,
      lock: this.sendLock,
      now,
      setTimeoutFn: opts.timers?.setTimeoutFn,
      clearTimeoutFn: opts.timers?.clearTimeoutFn,
      waitFn: opts.timers?.waitFn
    });
    connectionSyncRef = this.connectionSync;
    this.replies = new InboundReplyService({
      replies: this.replyCandidateRepo,
      messages: this.messageRepo,
      prospects: this.prospectRepo,
      conversations: this.conversationRepo,
      connections: this.connectionRepo,
      followUps: this.followUpRepo,
      persona: this.persona,
      settings: this.settings,
      groq: this.groq,
      activity: this.activity,
      now
    });
    // Deliberately narrow wiring: the only LinkedIn capability handed over is reading a thread (a closure, so the
    // provider object itself - and its sendMessage - is unreachable), and no sending, drafting or campaign service.
    const provider = this.linkedinProvider;
    const connectionSync = this.connectionSync;
    const followUps = this.followUps;
    this.staleOutboundRefresh = new StaleOutboundRefreshService({
      reader: { getConversationHistory: (target) => provider.getConversationHistory(target) },
      session: {
        verifyForAutomation: () => this.linkedinSession.verifyForAutomation(),
        recordObservedState: (result) => this.linkedinSession.recordObservedState(result)
      },
      isAutomationPaused: () => this.settings.get('pauseAutomation'),
      connections: this.connectionRepo,
      countInbound: (prospectId) => this.messageRepo.countInbound(prospectId),
      persistThread: (connectionId, messages, threadUrl, pollsUsed) => void connectionSync.persistRefreshedThread(connectionId, messages, threadUrl, pollsUsed),
      withdrawRepliedFollowUps: (prospectId, context) => followUps.withdrawForRepliedProspect(prospectId, context),
      flagForReview: (prospectId, reason) => this.prospectRepo.setRequiresReview(prospectId, true, reason),
      campaigns: {
        getRunning: () => this.campaignRepo.getRunning(),
        statuses: () => this.campaignRepo.list().map((c) => ({ id: c.id, status: c.status }))
      },
      atomically: (fn) => db.transaction(fn)(),
      activity: this.activity,
      lock: this.sendLock,
      now,
      waitFn: opts.timers?.waitFn
    });
    this.replenishment = new CampaignReplenishmentService({
      campaigns: this.campaigns,
      connectionSync: this.connectionSync,
      connections: this.connectionRepo,
      session: this.linkedinSession,
      settings: this.settings,
      activity: this.activity,
      now
    });
    this.scheduler = new OutreachSchedulerService({
      settings: this.settings,
      session: this.linkedinSession,
      dailyCounter: this.dailyCounter,
      groq: this.groq,
      prospects: this.prospectRepo,
      drafting: this.firstMessages,
      sending: this.sending,
      followUps: this.followUps,
      campaigns: this.campaigns,
      haltState: this.schedulerHaltRepo,
      replies: this.replies,
      replenishment: this.replenishment,
      activity: this.activity,
      now,
      setTimeoutFn: opts.timers?.setTimeoutFn,
      clearTimeoutFn: opts.timers?.clearTimeoutFn
    });
    schedulerRef = this.scheduler;
  }

  static create(opts: AppContextOptions): AppContext {
    const opened = openDatabase(opts.databasePath);
    const ctx = new AppContext(opts, opened.db);
    if (opened.migrations.applied.length > 0) {
      ctx.activity.info(
        'database',
        'migrated',
        `Applied ${opened.migrations.applied.length} migration(s); schema version ${opened.migrations.currentVersion}.`,
        { metadata: { applied: opened.migrations.applied.map((m) => `${m.version}_${m.name}`) } }
      );
    }
    const written = ctx.settings.ensureDefaults();
    // Seed the model setting from GROQ_MODEL the first time the setting is created (it had no stored value until
    // now, so nothing explicit is overwritten); afterwards the in-app setting is authoritative.
    if (opts.env.groqModel && written.includes('groqModel')) {
      ctx.settings.update({ groqModel: opts.env.groqModel });
    }
    ctx.recoverInterruptedSends();
    ctx.recoverInterruptedSync();
    return ctx;
  }

  /**
   * A row left in 'sending' means the process died inside the browser send
   * path. Whether Send was clicked is unknowable, so it becomes UNCERTAIN
   * (never retried automatically) and is surfaced for manual review.
   */
  private recoverInterruptedSends(): void {
    for (const m of this.messageRepo.listStuckSending()) {
      const at = new Date().toISOString();
      this.messageRepo.markUncertain(m.id, 'BROWSER_LOST_AFTER_SUBMIT', 'The app stopped while this message was in the send path; delivery is unknown.', m.submittedAt ?? at);
      if (m.candidateId) this.followUpRepo.setStatus(m.candidateId, 'UNCERTAIN', 'The app stopped while this follow-up was in the send path.');
      this.prospectRepo.recordAction(m.prospectId, OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN, at);
      this.activity.warning('linkedin', OUTREACH_ACTIONS.FIRST_MESSAGE_UNCERTAIN, `Message #${m.id} for prospect #${m.prospectId} was in the send path when the app last stopped; marked UNCERTAIN for manual review.`, {
        entityType: 'prospect',
        entityId: String(m.prospectId),
        metadata: { prospectId: m.prospectId, messageId: m.id, code: 'BROWSER_LOST_AFTER_SUBMIT' }
      });
    }
  }

  /** A sync that was 'running' when the app stopped resumes only when the operator says so. */
  private recoverInterruptedSync(): void {
    const st = this.syncStateRepo.get();
    if (st.status === 'running') {
      this.syncStateRepo.update({ status: 'paused', paused_reason: 'The app stopped while a sync was running. Resume to continue from the saved position.' });
    }
  }

  /** Stop the scheduler and sync, close the browser (profile kept) and then the database. */
  async shutdown(): Promise<void> {
    this.scheduler.stop();
    this.connectionSync.stop();
    await this.linkedinSession.shutdown();
    this.close();
  }

  close(): void {
    this.scheduler.stop();
    this.connectionSync.stop();
    closeDatabase(this.db);
  }
}
