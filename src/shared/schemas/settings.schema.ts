import { z } from 'zod';
import { DEFAULT_BUSINESS_TIMEZONE, DEFAULT_GROQ_MODEL, LINKEDIN_HARD_DAILY_CEILING } from '../constants/app';
import { validateActiveWindow } from '../utils/active-hours';
import { checkMeetLink } from '../utils/meeting-link';
import { RESEARCH_CATEGORIES } from '../types/social';

const timeHHMM = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Must be a time in HH:MM (24h) format');

const isoDateOrNull = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a date in YYYY-MM-DD format')
  .nullable();

/**
 * The full, typed application settings model. Every setting has a default so
 * a fresh database can be hydrated and partial updates can be merged safely.
 */
export const AppSettingsSchema = z.object({
  // General
  businessTimezone: z.string().min(1).default(DEFAULT_BUSINESS_TIMEZONE),

  // Groq
  groqModel: z.string().min(1).default(DEFAULT_GROQ_MODEL),

  // LinkedIn automation
  autoSendFirstMessage: z.boolean().default(true),
  approvalTriggerStage: z.number().int().min(0).max(10).default(1),
  maxFirstMessagesPerDay: z.number().int().min(0).max(LINKEDIN_HARD_DAILY_CEILING).default(LINKEDIN_HARD_DAILY_CEILING),
  minimumDelayBetweenMessages: z.number().int().min(30).max(86_400).default(300),
  activeHoursStart: timeHHMM.default('09:00'),
  activeHoursEnd: timeHHMM.default('18:00'),
  /** EMERGENCY STOP. Default ON: a fresh installation (or a missing / corrupt value) can send nothing. */
  pauseAutomation: z.boolean().default(true),
  linkedinReplyPollMinutes: z.number().int().min(1).max(1440).default(15),

  // LinkedIn browser / session (Phase 2)
  /** Installed browser to drive: 'auto' tries Chrome, then Edge. Never the user's everyday profile. */
  linkedinBrowserChannel: z.enum(['auto', 'chrome', 'msedge']).default('auto'),
  linkedinNavigationTimeoutSeconds: z.number().int().min(10).max(180).default(45),
  /** How long "Open LinkedIn Login" keeps watching for the user to finish signing in. */
  linkedinLoginWatchMinutes: z.number().int().min(1).max(60).default(15),

  // LinkedIn daily message ramp
  messageRampEnabled: z.boolean().default(true),
  messageRampStartLimit: z.number().int().min(0).max(LINKEDIN_HARD_DAILY_CEILING).default(50),
  messageRampDailyIncrement: z.number().int().min(0).max(LINKEDIN_HARD_DAILY_CEILING).default(10),
  messageRampMaximum: z.number().int().min(0).max(LINKEDIN_HARD_DAILY_CEILING).default(LINKEDIN_HARD_DAILY_CEILING),
  /** YYYY-MM-DD in business timezone; null until automation first runs. Persisted so restarts do not reset the ramp. */
  messageRampStartDate: isoDateOrNull.default(null),

  // First-message drafting (Phase 3)
  firstMessageMinChars: z.number().int().min(20).max(2000).default(60),
  firstMessageMaxChars: z.number().int().min(80).max(4000).default(500),
  firstMessageMaxParagraphs: z.number().int().min(1).max(10).default(3),
  firstMessageAllowEmoji: z.boolean().default(false),
  /** Let the scheduler create missing drafts for new prospects while the app runs. */
  autoDraftFirstMessages: z.boolean().default(true),

  // Follow-ups + existing connections (Phase 3.5)
  followUpEnabled: z.boolean().default(true),
  followUpMinimumHoursAfterOutbound: z.number().int().min(1).max(24 * 90).default(72),
  followUpMaximumAttempts: z.number().int().min(0).max(10).default(2),
  /** True = follow-ups are only ever sent by an explicit operator action. (Phase 3.5 never auto-sends follow-ups regardless.) */
  followUpRequireApproval: z.boolean().default(true),
  /** A reply inside this window counts as an active conversation (no cold follow-up). */
  activeConversationWindowHours: z.number().int().min(1).max(24 * 30).default(72),
  /**
   * Automatic replies to inbound LinkedIn messages. OFF by default: when it is
   * off, inbound messages are still detected, reconciled and (where the
   * existing behaviour does so) drafted, but nothing is ever sent
   * automatically. Only inbound messages that pass every eligibility and
   * safety check can auto-send when it is on; anything uncertain, sensitive or
   * unsupported is routed to review instead.
   */
  autoReplyToInbound: z.boolean().default(false),
  /** Bounded regeneration: after this many drafts fail validation the reply is parked for review, never retried forever. */
  autoReplyMaxDraftAttempts: z.number().int().min(1).max(5).default(2),
  /** How much recent settled conversation the reply model is given, newest last. */
  autoReplyHistoryMessages: z.number().int().min(2).max(40).default(12),
  /** A reply approval that is not decided within this many hours expires (nothing is sent). */
  approvalExpiryHours: z.number().int().min(1).max(720).default(72),
  /** An approved reply that could not be sent within this many hours of the decision expires: the text is stale. */
  approvalSendWindowHours: z.number().int().min(1).max(168).default(24),

  // WhatsApp approvals (only active when a linked provider is present)
  whatsappEnabled: z.boolean().default(false),
  /** International numbers allowed to APPROVE / REJECT / EDIT by WhatsApp, e.g. +971501234567. Everyone else is ignored. */
  whatsappApproverNumbers: z.array(z.string().trim().regex(/^\+?[0-9 ()-]{8,20}$/, 'Use an international number such as +971501234567')).max(10).default([]),
  /** Commands older than this (e.g. history re-delivered after a reconnect) are refused. */
  whatsappCommandMaxAgeMinutes: z.number().int().min(5).max(7 * 24 * 60).default(24 * 60),
  connectionSyncBatchSize: z.number().int().min(5).max(100).default(25),
  conversationSyncBatchSize: z.number().int().min(1).max(25).default(8),
  connectionSyncBatchDelaySeconds: z.number().int().min(10).max(3600).default(30),
  /**
   * How a RUNNING existing-connections campaign finds new people.
   * 'just-in-time' (default): only when nobody is left to message, ONE unchecked conversation is opened at a time,
   * at most campaignDailyConversationChecks per business day, never re-reading the connections list.
   * 'bulk': the earlier behaviour (batches up to the high-water mark, and more pages of the connections list).
   */
  campaignTopUpMode: z.enum(['just-in-time', 'bulk']).default('just-in-time'),
  /** Just-in-time mode: maximum conversations the campaign may open per business day to find people (0 = none). Reply re-reads count too. */
  campaignDailyConversationChecks: z.number().int().min(0).max(200).default(20),

  // Outreach scheduler (Phase 3)
  /** @deprecated No longer consulted: the campaign lifecycle (RUNNING) is the only switch for scheduled outreach. Kept for settings-file compatibility. */
  schedulerEnabled: z.boolean().default(true),
  /** Non-aggressive polling; one cycle evaluates at most one send. */
  schedulerPollSeconds: z.number().int().min(30).max(3600).default(60),

  // Social lead discovery (independent of LinkedIn outreach)
  /** At discoveryDailyTime (business timezone), while the app is open: queue each platform's supervised research task and classify waiting posts. Off by default. */
  discoveryEnabled: z.boolean().default(false),
  discoveryDailyTime: timeHHMM.default('07:00'),
  /** @deprecated Each platform has its own date window (facebookLookbackDays, instagramLookbackDays, redditLookbackDays). Kept so stored settings stay valid. */
  discoveryLookbackDays: z.number().int().min(1).max(30).default(7),
  /** @deprecated Each platform has its own limit (facebookMaxPostsPerGroup, instagramMaxPostsPerSource, redditMaxPostsPerSource). Kept so stored settings stay valid. */
  discoveryMaxPostsPerSource: z.number().int().min(10).max(500).default(100),
  /** Upper bound on AI classifications per job (cost control); the rest wait for the next job. */
  discoveryMaxClassificationsPerJob: z.number().int().min(0).max(2000).default(200),
  /** Imported posts: leads scoring below this are not stored (the post's classification is still kept). Research runs use their platform's own threshold. */
  discoveryRelevanceThreshold: z.number().int().min(0).max(100).default(40),
  /** Leads at or above this score are "high priority". */
  discoveryHighPriorityThreshold: z.number().int().min(0).max(100).default(75),
  /** Write the day's Excel report after the daily job and after each research run. */
  discoveryAutoReport: z.boolean().default(true),
  /** Folder for automatic reports; null = the app's reports folder. */
  discoveryReportFolder: z.string().trim().min(1).max(500).nullable().default(null),
  /** @deprecated Reddit is researched in the operator's signed-in browser; the API (and this User-Agent name) is no longer used. Kept so stored settings stay valid. */
  redditUsername: z.string().trim().regex(/^[A-Za-z0-9_-]{3,20}$/, 'Reddit usernames are 3-20 letters, digits, _ or -').nullable().default(null),
  /** @deprecated Instagram is researched in the operator's signed-in browser; the Graph API account id is no longer used. Kept so stored settings stay valid. */
  instagramBusinessAccountId: z.string().trim().regex(/^\d{5,30}$/, 'The Instagram account id is a number').nullable().default(null),

  // Facebook group research (operator's own signed-in browser session; supervised runs only)
  /** Natural-language research focus given to the AI with each group post (relevance only, never a source of facts). */
  facebookResearchInstructions: z.string().max(2000).default(''),
  /** Only posts containing at least one of these phrases are kept (empty = no keyword restriction). */
  facebookResearchKeywords: z.array(z.string().trim().min(1).max(60)).max(50).default([]),
  /** UAE cities / areas; leads stating another location are dropped (empty = all of the UAE). */
  facebookResearchLocations: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  facebookResearchCategories: z.array(z.enum(RESEARCH_CATEGORIES)).max(RESEARCH_CATEGORIES.length).default([...RESEARCH_CATEGORIES]),
  /** Posts older than this (when Facebook shows a date) are skipped. */
  facebookLookbackDays: z.number().int().min(1).max(30).default(7),
  /** Top-level posts read per group per run. */
  facebookMaxPostsPerGroup: z.number().int().min(5).max(200).default(40),
  /** Fixed pause after each feed scroll so the page can load. */
  facebookScrollPauseSeconds: z.number().int().min(2).max(30).default(4),
  /** With daily discovery on, queue a supervised Facebook research task each day (never run unattended). */
  facebookDailyQueue: z.boolean().default(true),
  /** Facebook leads scoring below this are not stored. */
  facebookRelevanceThreshold: z.number().int().min(0).max(100).default(40),

  // Instagram research (operator's own signed-in browser session; supervised runs only)
  instagramResearchInstructions: z.string().max(2000).default(''),
  instagramResearchKeywords: z.array(z.string().trim().min(1).max(60)).max(50).default([]),
  /** UAE cities / areas, matched against the post text and its location tag; leads stating another location are dropped. */
  instagramResearchLocations: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  instagramResearchCategories: z.array(z.enum(RESEARCH_CATEGORIES)).max(RESEARCH_CATEGORIES.length).default([...RESEARCH_CATEGORIES]),
  instagramLookbackDays: z.number().int().min(1).max(60).default(14),
  /** Posts opened per account / hashtag per run (each post is one page load). */
  instagramMaxPostsPerSource: z.number().int().min(5).max(100).default(20),
  /** Fixed pause after each page load or scroll. */
  instagramPauseSeconds: z.number().int().min(3).max(60).default(5),
  instagramRelevanceThreshold: z.number().int().min(0).max(100).default(40),
  instagramDailyQueue: z.boolean().default(true),

  // Reddit research (operator's own signed-in browser session; supervised runs only)
  redditResearchInstructions: z.string().max(2000).default(''),
  redditResearchKeywords: z.array(z.string().trim().min(1).max(60)).max(50).default([]),
  redditResearchLocations: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
  redditResearchCategories: z.array(z.enum(RESEARCH_CATEGORIES)).max(RESEARCH_CATEGORIES.length).default([...RESEARCH_CATEGORIES]),
  redditLookbackDays: z.number().int().min(1).max(60).default(7),
  /** Posts opened per subreddit / search per run (each post is one page load). */
  redditMaxPostsPerSource: z.number().int().min(5).max(100).default(25),
  redditPauseSeconds: z.number().int().min(2).max(60).default(4),
  redditRelevanceThreshold: z.number().int().min(0).max(100).default(40),
  redditDailyQueue: z.boolean().default(true),

  // Meeting automation (Google Calendar). Defaults are the client's confirmed schedule; the supervised rollout keeps
  // booking manual and every LinkedIn message under approval until acceptance is recorded.
  /** Draft meeting proposals (with real calendar slots) for genuinely interested replies. Drafts only: sending still needs approval. */
  meetingAutoPropose: z.boolean().default(true),
  /** Book automatically once a prospect explicitly confirms one offered slot. Requires meetingAcceptanceConfirmed. */
  meetingAutoBook: z.boolean().default(false),
  /** Meeting messages (proposal, clarification, confirmation) need an operator's approval. Turning it off requires meetingAcceptanceConfirmed. */
  meetingRequireApproval: z.boolean().default(true),
  /** The operator recorded that supervised live acceptance passed (unlocks automatic booking / approval-free meeting messages). */
  meetingAcceptanceConfirmed: z.boolean().default(false),
  meetingProposalTrigger: z.enum(['intent', 'first_reply', 'second_reply']).default('intent'),
  meetingTimezone: z.string().min(1).default('Asia/Dubai'),
  /** ISO weekdays (1 = Monday ... 7 = Sunday). */
  meetingWorkingDays: z.array(z.number().int().min(1).max(7)).min(1).max(7).default([1, 2, 3, 4, 5]),
  meetingWorkStart: timeHHMM.default('09:00'),
  /** The meeting must END by this time. */
  meetingWorkEnd: timeHHMM.default('17:00'),
  meetingDurationMinutes: z.number().int().min(10).max(120).default(20),
  /** Free time kept before and after every meeting (also between two booked meetings). */
  meetingBufferMinutes: z.number().int().min(0).max(60).default(10),
  /** Earliest offered slot, counted from when the proposal is drafted. */
  meetingMinimumNoticeHours: z.number().int().min(1).max(168).default(12),
  /** Granularity of offered start times. */
  meetingSlotStepMinutes: z.number().int().min(10).max(60).default(30),
  meetingSlotsToOffer: z.number().int().min(2).max(3).default(3),
  /** How far ahead slots are searched (calendar days). */
  meetingLookaheadDays: z.number().int().min(2).max(30).default(10),
  /** Offered slots are kept free for other proposals for this long. */
  meetingProposalHoldHours: z.number().int().min(1).max(168).default(72),
  /** Clarifying questions per meeting before an operator takes over. */
  meetingMaxClarifications: z.number().int().min(1).max(5).default(2),
  /** Prepare meeting reminders (LinkedIn text due for the operator + Google Calendar reminders on the event). */
  meetingRemindersEnabled: z.boolean().default(true),
  /** Minutes before the meeting start (default 24 h and 1 h). */
  meetingReminderOffsetsMinutes: z.array(z.number().int().min(10).max(7 * 24 * 60)).min(1).max(4).default([1440, 60]),
  /** The one reusable Google Meet link (meet.google.com > New meeting > Create a meeting for later). */
  meetingLink: z.string().trim().max(200).nullable().default(null),
  /** When the operator last confirmed the link opens a working meeting room. */
  meetingLinkVerifiedAt: z.string().nullable().default(null),
  meetingAgenda: z
    .string()
    .max(1500)
    .default('Introductions and your current priorities\nHow we help businesses reach relevant decision-makers\nPossible partnership and next steps'),
  /** The Google account the calendar must belong to; a different account is refused at connection time. */
  meetingExpectedAccount: z.string().trim().email().default('linkprospectsuae@gmail.com'),
  /** OAuth client id of the client's own "Desktop app" OAuth client (Google Cloud Console). Not a secret. */
  googleOAuthClientId: z.string().trim().regex(/^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/, 'Paste the client ID ending in .apps.googleusercontent.com').nullable().default(null),
  /** Selected calendar (an owned calendar of the connected account). */
  googleCalendarId: z.string().trim().min(1).max(300).nullable().default(null),
  googleCalendarName: z.string().max(300).nullable().default(null)
});

export type AppSettings = z.infer<typeof AppSettingsSchema>;
export type AppSettingsKey = keyof AppSettings;

/** Partial update payload accepted from the renderer. */
export const AppSettingsUpdateSchema = AppSettingsSchema.partial().strict();
export type AppSettingsUpdate = z.infer<typeof AppSettingsUpdateSchema>;

export const DEFAULT_SETTINGS: AppSettings = AppSettingsSchema.parse({});

/** Cross-field validation that Zod's per-field rules cannot express. */
export function validateSettingsInvariants(settings: AppSettings): string[] {
  const problems: string[] = [];
  // Overnight windows (start > end) are valid; only a zero-length window is refused.
  const windowProblem = validateActiveWindow(settings.activeHoursStart, settings.activeHoursEnd);
  if (windowProblem) problems.push(windowProblem);
  if (settings.messageRampStartLimit > settings.messageRampMaximum) {
    problems.push('Ramp start limit cannot exceed the ramp maximum.');
  }
  if (settings.messageRampMaximum > settings.maxFirstMessagesPerDay) {
    problems.push('Ramp maximum cannot exceed the daily hard ceiling (maxFirstMessagesPerDay).');
  }
  if (settings.firstMessageMinChars >= settings.firstMessageMaxChars) {
    problems.push('First message minimum length must be smaller than the maximum length.');
  }
  if (settings.meetingWorkStart >= settings.meetingWorkEnd) {
    problems.push('Meeting working hours must start before they end (overnight meeting hours are not supported).');
  }
  if (!settings.meetingAcceptanceConfirmed && settings.meetingAutoBook) {
    problems.push('Automatic calendar booking stays off until supervised acceptance is recorded (Meeting Automation > "Supervised acceptance passed").');
  }
  if (!settings.meetingAcceptanceConfirmed && !settings.meetingRequireApproval) {
    problems.push('Meeting messages need operator approval until supervised acceptance is recorded.');
  }
  if (settings.meetingLink) {
    const link = checkMeetLink(settings.meetingLink);
    if (!link.ok) problems.push(`Meeting link: ${link.problem}`);
  }
  if (new Set(settings.meetingWorkingDays).size !== settings.meetingWorkingDays.length) {
    problems.push('Meeting working days contain a duplicate day.');
  }
  return problems;
}
