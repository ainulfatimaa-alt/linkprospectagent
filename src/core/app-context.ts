import { dirname, join } from 'node:path';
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
import { ApprovalRepository } from './database/repositories/approval.repository';
import { ApprovalService } from './approvals/approval.service';
import { WhatsAppCommandRepository } from './database/repositories/whatsapp-command.repository';
import { WhatsAppService } from './whatsapp/whatsapp.service';
import { UnavailableWhatsAppProvider } from './whatsapp/unavailable-whatsapp.provider';
import type { WhatsAppProvider } from './providers';
import { SecretStore, UNAVAILABLE_CIPHER, type SecretCipher } from './secrets/secret-store';
import { DiscoveryRepository } from './database/repositories/discovery.repository';
import { DiscoveryService } from './discovery/discovery.service';
import { DiscoveryScheduler } from './discovery/discovery-scheduler';
import type { FacebookProvider, SocialResearchProvider } from './providers';
import { FacebookBrowserProvider } from './facebook/FacebookBrowserProvider';
import { FacebookSessionService } from './facebook/facebook-session.service';
import { FacebookResearchService } from './facebook/facebook-research.service';
import { FacebookResearchRepository } from './database/repositories/facebook-research.repository';
import { SocialResearchRepository } from './database/repositories/social-research.repository';
import { SocialSessionService } from './social/social-session.service';
import { SocialResearchService } from './social/social-research.service';
import { ResearchRepository } from './database/repositories/research.repository';
import { AiResearchService } from './research/ai-research.service';
import type { SourceDiscoveryProvider } from './providers';
import { InstagramBrowserProvider } from './instagram/InstagramBrowserProvider';
import { RedditBrowserProvider } from './reddit/RedditBrowserProvider';
import { assertIsolatedProfiles, removeDedicatedProfile } from './browser/profile-isolation';
import { FACEBOOK_PROFILE_DIR_NAME, INSTAGRAM_PROFILE_DIR_NAME, REDDIT_PROFILE_DIR_NAME } from './linkedin/browser-paths';
import { SOCIAL_PLATFORMS, type SocialConnectionsSummary, type SocialPlatform } from '../shared/types/social';
import { ExcelReportService } from './reports/excel-report.service';
import { MeetingRepository } from './database/repositories/meeting.repository';
import { MeetingService } from './meetings/meeting.service';
import { applyStartupSafetyHold } from './safety/startup-hold';
import { CalendarTestService } from './meetings/calendar-test.service';
import { GoogleCalendarProvider } from './meetings/google-calendar.provider';
import type { CalendarProvider } from './meetings/calendar-provider';
import { DEFAULT_GROQ_MODEL, OUTREACH_ACTIONS } from '../shared/constants/app';

export interface AppContextOptions {
  databasePath: string;
  /** Dedicated LinkedIn browser profile directory (never the user's everyday browser profile). */
  linkedinProfileDir: string;
  /** Secrets are read from the environment in the main process only. */
  env: { groqApiKey: string | null; groqModel: string | null };
  /** Test seam: inject a fake LinkedIn provider instead of launching a real browser. */
  linkedinProviderFactory?: (opts: { onBrowserClosed: (reason: string) => void }) => LinkedInProvider;
  /** WhatsApp provider. Defaults to the "not available" provider: no unofficial WhatsApp client ships in this build. */
  whatsappProviderFactory?: () => WhatsAppProvider;
  /** OS-protected encryption for stored credentials (Electron safeStorage in the app). Without it, nothing can be stored. */
  secretCipher?: SecretCipher;
  /** Folder for automatic daily Excel reports (userData/reports in the app). */
  reportFolder?: string | null;
  /** Dedicated Facebook research browser profile. Defaults to a "facebook-profile" folder next to the LinkedIn profile. */
  facebookProfileDir?: string;
  /** Test seam: inject a fake Facebook provider instead of launching a real browser. */
  facebookProviderFactory?: (opts: { onBrowserClosed: (reason: string) => void }) => FacebookProvider;
  /** Dedicated Instagram research browser profile. Defaults to an "instagram-profile" folder next to the LinkedIn profile. */
  instagramProfileDir?: string;
  /** Dedicated Reddit research browser profile. Defaults to a "reddit-profile" folder next to the LinkedIn profile. */
  redditProfileDir?: string;
  /** Test seams: inject fake Instagram / Reddit providers instead of launching a real browser. */
  instagramProviderFactory?: (opts: { onBrowserClosed: (reason: string) => void }) => SocialResearchProvider;
  redditProviderFactory?: (opts: { onBrowserClosed: (reason: string) => void }) => SocialResearchProvider;
  /** Test seam: fake fetch for Groq. */
  groqFetch?: typeof fetch;
  /** Test seam: controllable clock for ramp / pacing / scheduler logic. */
  now?: () => Date;
  /** Test seam: bounds for one LinkedIn browser operation (defaults: check 90 s, pre-send verify 60 s). */
  linkedinOperationTimeoutMs?: { check?: number; verify?: number };
  /** Test seam: timers for the scheduler / sync loops and the intra-batch wait. */
  timers?: { setTimeoutFn: typeof setTimeout; clearTimeoutFn: typeof clearTimeout; waitFn?: (ms: number) => Promise<void> };
  /** Opens a URL in the system browser (Google sign-in). Electron shell.openExternal in the app. */
  openExternal?: (url: string) => Promise<void> | void;
  /** Test seam: replace Google Calendar with a scripted calendar. */
  calendarProviderFactory?: () => CalendarProvider;
  /** Test seam: fake fetch for the Google OAuth / Calendar endpoints. */
  googleFetch?: typeof fetch;
  /** Test seam: shorter upper bounds for LinkedIn browser reads (sync + stale-outbound refresh). */
  linkedinReadTimeouts?: { historyMs?: number; connectionsPageMs?: number };
  /** Running app version, recorded with the startup safety hold (which runs on every start regardless). */
  appVersion?: string;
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
  // Reply approvals (desktop; WhatsApp commands use the same service)
  readonly approvalRepo: ApprovalRepository;
  readonly approvals: ApprovalService;
  readonly whatsappProvider: WhatsAppProvider;
  readonly whatsapp: WhatsAppService;
  // Credentials, social discovery, reports
  readonly secrets: SecretStore;
  readonly discoveryRepo: DiscoveryRepository;
  readonly discovery: DiscoveryService;
  readonly reports: ExcelReportService;
  readonly discoveryScheduler: DiscoveryScheduler;
  // Social research in the operator's own browser sessions (supervised runs; one dedicated profile per platform)
  readonly facebookProvider: FacebookProvider;
  readonly facebookSession: FacebookSessionService;
  readonly facebookResearch: FacebookResearchService;
  readonly instagramProvider: SocialResearchProvider;
  readonly instagramSession: SocialSessionService;
  readonly instagramResearch: SocialResearchService;
  readonly redditProvider: SocialResearchProvider;
  readonly redditSession: SocialSessionService;
  readonly redditResearch: SocialResearchService;
  /** The three platforms by name (IPC, scheduler, connection summary). */
  readonly social: Record<SocialPlatform, { session: SocialSessionService; research: SocialResearchService }>;
  /** One-prompt AI lead research (plans, sources, runs over the three platforms; saved daily research). */
  readonly researchRepo: ResearchRepository;
  readonly aiResearch: AiResearchService;
  /** Meeting automation (Google Calendar): proposals, bookings, confirmations through the reply approvals. */
  readonly meetingRepo: MeetingRepository;
  readonly calendar: CalendarProvider;
  readonly meetings: MeetingService;
  /** Supervised calendar acceptance test (operator clicks only). */
  readonly calendarTest: CalendarTestService;

  /**
   * Operator action: release the emergency stop. Running campaigns are PAUSED first, so this never restarts sending:
   * resuming is always a second, separate, explicit action.
   */
  releaseEmergencyStop(confirmation: string): { pausedCampaigns: number } {
    const wasOn = this.settings.isEmergencyStopOn();
    let pausedCampaigns = 0;
    this.db.transaction(() => {
      if (wasOn) pausedCampaigns = this.pauseRunningCampaigns('The emergency stop was released; resume the campaign explicitly when you want it to send.');
      this.settings.releaseEmergencyStop(confirmation);
    })();
    return { pausedCampaigns };
  }

  private pauseRunningCampaigns(reason: string): number {
    const running = this.campaignRepo.list().filter((c) => c.status === 'RUNNING');
    for (const c of running) this.campaigns.pause(c.id, reason);
    return running.length;
  }

  private constructor(opts: AppContextOptions, db: AppDatabase) {
    const now = opts.now ?? (() => new Date());
    this.db = db;
    this.databasePath = opts.databasePath;
    this.activity = new ActivityService(new ActivityRepository(db));
    this.settings = new SettingsService(new SettingsRepository(db), this.activity);
    this.persona = new PersonaService(new PersonaRepository(db), this.activity);
    this.secrets = new SecretStore(db, opts.secretCipher ?? UNAVAILABLE_CIPHER);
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
          // The key saved in Settings (encrypted) wins; GROQ_API_KEY in .env stays a fallback and is never erased.
          apiKey: this.secrets.get('groqApiKey') ?? opts.env.groqApiKey,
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
          onBrowserClosed,
          // Read again from the database immediately before the single Send click.
          isEmergencyStopOn: () => this.settings.isEmergencyStopOn()
        });
    this.linkedinSession = new LinkedInSessionService(this.linkedinProvider, this.settings, this.activity, {
      profilePath: opts.linkedinProfileDir,
      loginPollMs: 3_000,
      operationTimeoutMs: opts.linkedinOperationTimeoutMs,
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
      haltState: this.schedulerHaltRepo,
      replies: this.replyCandidateRepo,
      settings: this.settings,
      session: this.linkedinSession,
      dailyCounter: this.dailyCounter,
      activity: this.activity,
      sendInProgress: () => this.sendLock.isLocked,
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
      waitFn: opts.timers?.waitFn,
      readTimeouts: opts.linkedinReadTimeouts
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
    this.approvalRepo = new ApprovalRepository(db);
    this.approvals = new ApprovalService({
      approvals: this.approvalRepo,
      candidates: this.replyCandidateRepo,
      replies: this.replies,
      messages: this.messageRepo,
      prospects: this.prospectRepo,
      conversations: this.conversationRepo,
      sending: this.sending,
      settings: this.settings,
      activity: this.activity,
      aiConfigured: () => this.groq.isConfigured(),
      meetingProblem: (candidateId, text, edited) => this.meetings.messageProblem(candidateId, text, edited),
      now
    });
    this.meetingRepo = new MeetingRepository(db);
    this.calendar = opts.calendarProviderFactory
      ? opts.calendarProviderFactory()
      : new GoogleCalendarProvider({
          db,
          secrets: this.secrets,
          settings: this.settings,
          activity: this.activity,
          fetchFn: opts.googleFetch,
          openExternal: opts.openExternal ?? (() => {
            throw new Error('Opening the browser is not available in this context.');
          }),
          now
        });
    const replies = this.replies;
    const approvals = this.approvals;
    this.meetings = new MeetingService({
      meetings: this.meetingRepo,
      prospects: this.prospectRepo,
      messages: this.messageRepo,
      candidates: this.replyCandidateRepo,
      conversations: this.conversationRepo,
      calendar: this.calendar,
      settings: this.settings,
      persona: this.persona,
      groq: this.groq,
      activity: this.activity,
      attachDraft: (candidateId, text, reasoning, kind) => replies.draftFromMeeting(candidateId, text, reasoning, kind),
      autoApprove: async (approvalId) => {
        approvals.approveForScheduler(approvalId, { by: 'meeting-automation', channel: 'desktop' });
      },
      pendingMeetingApprovals: () => approvals.pendingMeetingApprovals(),
      now
    });
    this.replies.attachMeetingPlanner(this.meetings);
    this.calendarTest = new CalendarTestService({
      calendar: this.calendar,
      meetingRepo: this.meetingRepo,
      activity: this.activity,
      schedule: () => this.meetings.schedule(),
      linkStatus: () => this.meetings.linkStatus(),
      freeSlots: (limit) => this.meetings.availability(null, limit),
      now
    });
    this.whatsappProvider = opts.whatsappProviderFactory ? opts.whatsappProviderFactory() : new UnavailableWhatsAppProvider();
    this.whatsapp = new WhatsAppService({
      provider: this.whatsappProvider,
      approvals: this.approvals,
      commands: new WhatsAppCommandRepository(db),
      settings: this.settings,
      activity: this.activity,
      now
    });
    this.whatsapp.start();
    this.discoveryRepo = new DiscoveryRepository(db);
    let reportsRef: ExcelReportService | null = null;
    this.discovery = new DiscoveryService({
      repo: this.discoveryRepo,
      settings: this.settings,
      groq: this.groq,
      activity: this.activity,
      now,
      defaultReportFolder: opts.reportFolder ?? null,
      reports: { writeDailyReport: (date, folder) => reportsRef!.writeDailyReport(date, folder) }
    });
    this.reports = new ExcelReportService({ discovery: this.discovery, settings: this.settings, now });
    reportsRef = this.reports;
    // One dedicated browser profile per platform: cookies are never shared (checked before any browser exists).
    const browserRoot = dirname(opts.linkedinProfileDir);
    const profiles: Record<SocialPlatform, string> = {
      facebook: opts.facebookProfileDir ?? join(browserRoot, FACEBOOK_PROFILE_DIR_NAME),
      instagram: opts.instagramProfileDir ?? join(browserRoot, INSTAGRAM_PROFILE_DIR_NAME),
      reddit: opts.redditProfileDir ?? join(browserRoot, REDDIT_PROFILE_DIR_NAME)
    };
    assertIsolatedProfiles({ LinkedIn: opts.linkedinProfileDir, Facebook: profiles.facebook, Instagram: profiles.instagram, Reddit: profiles.reddit });
    const otherProfiles = (platform: SocialPlatform): string[] => [opts.linkedinProfileDir, ...SOCIAL_PLATFORMS.filter((p) => p !== platform).map((p) => profiles[p])];
    const sessionOptions = (platform: SocialPlatform) => ({
      profilePath: profiles[platform],
      loginPollMs: 3_000,
      loginWatchMinutes: 15,
      clearProfile: () => removeDedicatedProfile(profiles[platform], otherProfiles(platform)),
      setTimeoutFn: opts.timers?.setTimeoutFn,
      clearTimeoutFn: opts.timers?.clearTimeoutFn,
      now
    });
    const launchConfig = () => ({ channel: this.settings.get('linkedinBrowserChannel'), navigationTimeoutMs: this.settings.get('linkedinNavigationTimeoutSeconds') * 1000 });
    const sessionRefs: Partial<Record<SocialPlatform, SocialSessionService>> = {};
    const onClosed = (platform: SocialPlatform) => (reason: string): void => sessionRefs[platform]?.handleBrowserClosedExternally(reason);

    this.facebookProvider = opts.facebookProviderFactory
      ? opts.facebookProviderFactory({ onBrowserClosed: onClosed('facebook') })
      : new FacebookBrowserProvider({ profileDir: profiles.facebook, getLaunchConfig: launchConfig, onBrowserClosed: onClosed('facebook') });
    this.facebookSession = new FacebookSessionService(this.facebookProvider, this.activity, sessionOptions('facebook'));
    sessionRefs.facebook = this.facebookSession;
    this.facebookResearch = new FacebookResearchService({
      repo: new FacebookResearchRepository(db),
      discoveryRepo: this.discoveryRepo,
      discovery: this.discovery,
      provider: this.facebookProvider,
      session: this.facebookSession,
      settings: this.settings,
      activity: this.activity,
      now
    });

    this.instagramProvider = opts.instagramProviderFactory
      ? opts.instagramProviderFactory({ onBrowserClosed: onClosed('instagram') })
      : new InstagramBrowserProvider({ profileDir: profiles.instagram, getLaunchConfig: launchConfig, onBrowserClosed: onClosed('instagram') });
    this.instagramSession = new SocialSessionService('instagram', this.instagramProvider, this.activity, sessionOptions('instagram'));
    sessionRefs.instagram = this.instagramSession;
    const instagramProvider = this.instagramProvider;
    this.instagramResearch = new SocialResearchService({
      platform: 'instagram',
      sourceKinds: ['instagram_account', 'instagram_hashtag'],
      sourceNoun: 'Instagram account or hashtag',
      pageName: 'Lead discovery > Instagram',
      read: (source, o) => instagramProvider.readSource(source, o),
      repo: new SocialResearchRepository(db, 'instagram'),
      discoveryRepo: this.discoveryRepo,
      discovery: this.discovery,
      session: this.instagramSession,
      settings: this.settings,
      activity: this.activity,
      now
    });

    this.redditProvider = opts.redditProviderFactory
      ? opts.redditProviderFactory({ onBrowserClosed: onClosed('reddit') })
      : new RedditBrowserProvider({ profileDir: profiles.reddit, getLaunchConfig: launchConfig, onBrowserClosed: onClosed('reddit') });
    this.redditSession = new SocialSessionService('reddit', this.redditProvider, this.activity, sessionOptions('reddit'));
    sessionRefs.reddit = this.redditSession;
    const redditProvider = this.redditProvider;
    this.redditResearch = new SocialResearchService({
      platform: 'reddit',
      sourceKinds: ['reddit_subreddit', 'reddit_search'],
      sourceNoun: 'subreddit or Reddit search',
      pageName: 'Lead discovery > Reddit',
      read: (source, o) => redditProvider.readSource(source, o),
      repo: new SocialResearchRepository(db, 'reddit'),
      discoveryRepo: this.discoveryRepo,
      discovery: this.discovery,
      session: this.redditSession,
      settings: this.settings,
      activity: this.activity,
      now
    });
    this.social = {
      facebook: { session: this.facebookSession, research: this.facebookResearch },
      instagram: { session: this.instagramSession, research: this.instagramResearch },
      reddit: { session: this.redditSession, research: this.redditResearch }
    };
    const discoveryOf = (p: Pick<SocialResearchProvider, 'discoverSources'>, platform: SocialPlatform): SourceDiscoveryProvider => ({
      discoverSources: (plan, o) =>
        p.discoverSources
          ? p.discoverSources(plan, o)
          : Promise.resolve({ outcome: 'ERROR' as const, state: { state: 'UNKNOWN' as const, isAuthenticated: false, reason: 'Not checked.', currentUrl: null, detectedAt: now().toISOString() }, candidates: [], detail: `Searching ${platform} for sources is not available; use the suggested sources.` })
    });
    this.researchRepo = new ResearchRepository(db);
    this.aiResearch = new AiResearchService({
      repo: this.researchRepo,
      discoveryRepo: this.discoveryRepo,
      platforms: {
        facebook: { ...this.social.facebook, discovery: discoveryOf(this.facebookProvider, 'facebook') },
        instagram: { ...this.social.instagram, discovery: discoveryOf(this.instagramProvider, 'instagram') },
        reddit: { ...this.social.reddit, discovery: discoveryOf(this.redditProvider, 'reddit') }
      },
      settings: this.settings,
      activity: this.activity,
      writeDailyReport: (businessDate, folder) => this.reports.writeDailyReport(businessDate, folder),
      now
    });
    const aiResearch = this.aiResearch;
    this.discoveryScheduler = new DiscoveryScheduler({
      discovery: this.discovery,
      prepareResearch: (businessDate) => void aiResearch.queueDaily(businessDate, { onlyDue: true }),
      repo: this.discoveryRepo,
      settings: this.settings,
      activity: this.activity,
      queueSupervised: (businessDate) => {
        // Queue only: every platform's research runs when the operator starts it. One platform failing does not stop the others.
        const failures: string[] = [];
        for (const platform of SOCIAL_PLATFORMS) {
          try {
            this.social[platform].research.queueScheduled(businessDate);
          } catch (err) {
            failures.push(`${platform}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (failures.length > 0) throw new Error(failures.join('; '));
      },
      now,
      setTimeoutFn: opts.timers?.setTimeoutFn,
      clearTimeoutFn: opts.timers?.clearTimeoutFn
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
      waitFn: opts.timers?.waitFn,
      historyReadTimeoutMs: opts.linkedinReadTimeouts?.historyMs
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
      approvals: this.approvals,
      replenishment: this.replenishment,
      meetings: this.meetings,
      activity: this.activity,
      now,
      setTimeoutFn: opts.timers?.setTimeoutFn,
      clearTimeoutFn: opts.timers?.clearTimeoutFn
    });
    schedulerRef = this.scheduler;
    const scheduler = this.scheduler;
    this.campaigns.attachSendingStatus((c) => scheduler.describeSending(c));
  }

  static create(opts: AppContextOptions): AppContext {
    const opened = openDatabase(opts.databasePath);
    // FIRST, on the bare database: emergency stop ON and nothing RUNNING, before any scheduler, worker, provider or send
    // service exists. Throws (the app does not start) when it cannot be applied and verified.
    try {
      applyStartupSafetyHold(opened.db, opts.appVersion ?? null);
    } catch (err) {
      closeDatabase(opened.db);
      throw err;
    }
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
    // After recoverInterruptedSends (which marks stuck message rows uncertain) so approvals see the final message state.
    ctx.approvals.recoverAfterRestart();
    ctx.discovery.recoverAfterRestart();
    for (const platform of SOCIAL_PLATFORMS) ctx.social[platform].research.recoverAfterRestart();
    ctx.aiResearch.recoverAfterRestart();
    ctx.discovery.ensureDefaultSources();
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
    this.calendar.cancelConnect();
    this.discoveryScheduler.stop();
    this.scheduler.stop();
    this.connectionSync.stop();
    await this.linkedinSession.shutdown();
    for (const platform of SOCIAL_PLATFORMS) await this.social[platform].session.shutdown();
    this.close();
  }

  /** Connection status of every social platform (never claims CONNECTED without the window showing a signed-in page). */
  socialConnections(): SocialConnectionsSummary {
    const entry = (platform: SocialPlatform): SocialConnectionsSummary['platforms'][SocialPlatform] => {
      const research = this.social[platform].research;
      const overview = research.overview();
      return { session: overview.session, enabledSources: overview.sources.filter((x) => x.enabled).length, queued: overview.queued.length, running: overview.running !== null };
    };
    return { platforms: { facebook: entry('facebook'), instagram: entry('instagram'), reddit: entry('reddit') } };
  }

  close(): void {
    this.discoveryScheduler.stop();
    this.scheduler.stop();
    this.connectionSync.stop();
    closeDatabase(this.db);
  }
}
