/**
 * Read-only view of the LinkedIn daily ramp + counter state. Computed in the
 * main process; the renderer only displays it.
 */
export interface DailyRampStatus {
  /** Business date (YYYY-MM-DD) the status is for. */
  businessDate: string;
  businessTimezone: string;
  currentRampDay: number;
  rampEnabled: boolean;
  rampStartDate: string | null;
  dailyMessageLimit: number;
  hardDailyCeiling: number;
  messagesEligibleToday: number;
  /** ALL confirmed outbound messages today (first messages + follow-ups + replies). The ramp cap applies to this total. */
  messagesSentToday: number;
  firstMessagesSentToday: number;
  followUpsSentToday: number;
  messagesUncertainToday: number;
  remainingMessagesToday: number;
  nextEligibleSendAt: string | null;
  lastMessageSentAt: string | null;
  /** Suggested pacing interval (seconds) to spread the remaining allowance over the remaining active window. */
  pacingIntervalSeconds: number | null;
  withinActiveHours: boolean;
  automationPaused: boolean;
}
