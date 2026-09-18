import { z } from 'zod';
import { DEFAULT_BUSINESS_TIMEZONE, DEFAULT_GROQ_MODEL, LINKEDIN_HARD_DAILY_CEILING } from '../constants/app';
import { validateActiveWindow } from '../utils/active-hours';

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
  pauseAutomation: z.boolean().default(false),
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
  connectionSyncBatchSize: z.number().int().min(5).max(100).default(25),
  conversationSyncBatchSize: z.number().int().min(1).max(25).default(8),
  connectionSyncBatchDelaySeconds: z.number().int().min(10).max(3600).default(30),

  // Outreach scheduler (Phase 3)
  /** @deprecated No longer consulted: the campaign lifecycle (RUNNING) is the only switch for scheduled outreach. Kept for settings-file compatibility. */
  schedulerEnabled: z.boolean().default(true),
  /** Non-aggressive polling; one cycle evaluates at most one send. */
  schedulerPollSeconds: z.number().int().min(30).max(3600).default(60),

  // Scheduler / intelligence
  companyScanIntervalHours: z.number().int().min(1).max(168).default(24),
  propertyLeadScanIntervalHours: z.number().int().min(1).max(168).default(24)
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
  return problems;
}
