import type { LinkedInAccountState } from '../../shared/types/linkedin';
import type { MessageSendStatus, SendBlockReason, SendMode } from '../../shared/types/outreach';
import type { ProspectStatus } from '../../shared/schemas/prospect.schema';

/**
 * Pure pre-send policy. Every fact is supplied by the caller, so the exact
 * order and wording of the 13 checks is unit-testable without a browser or
 * database. The first failing check wins; nothing else is consulted.
 */
export interface PreSendContext {
  /** Explicit mode; decides which prospect/thread rules apply. */
  mode: SendMode;
  // 1-6: automation + LinkedIn session
  automationPausedSetting: boolean;
  sessionPaused: boolean;
  browserOpen: boolean;
  accountState: LinkedInAccountState;
  // 7-9: timing (all evaluated by the caller in the business timezone)
  withinActiveHours: boolean;
  remainingMessagesToday: number;
  dailyMessageLimit: number;
  /** Last send attempt (confirmed OR uncertain), ISO. */
  lastSendAttemptAt: string | null;
  minimumDelaySeconds: number;
  now: Date;
  // 10-12: prospect + message
  prospect: { status: ProspectStatus; conversationStage: number; doNotContact: boolean; requiresReview: boolean } | null;
  /** FOLLOW_UP only: the contact latest message is newer than our latest outbound. */
  unansweredInbound: boolean;
  /** FOLLOW_UP only: result of the follow-up policy layer (null when not evaluated). */
  followUp: { eligible: boolean; reason: SendBlockReason | null; message: string } | null;
  /** REPLY only: result of the reply policy layer (null when not evaluated). */
  reply?: { eligible: boolean; reason: SendBlockReason | null; message: string } | null;
  draft: { status: MessageSendStatus; fingerprint: string | null } | null;
  hasConfirmedFirstMessage: boolean;
  /** FIRST_MESSAGE only: messages already recorded with this prospect (inbound, imported or sent outbound). Must be 0. */
  recordedHistoryCount?: number;
  /** Any outbound row for this prospect (first message or follow-up) that is UNCERTAIN. */
  hasUncertainFirstMessage: boolean;
  duplicateFingerprintExists: boolean;
  /** Another send already holds the single-send lock. */
  sendInProgress: boolean;
  /** The scheduler halted itself after an UNCERTAIN / repeated FAILED outcome (scheduler trigger only). */
  schedulerHalted: boolean;
  trigger: 'manual' | 'scheduler';
  /** Status of the live campaign the prospect belongs to (null = not in a live campaign). */
  campaignStatus?: 'DRAFT' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'STOPPED' | 'SAFETY_STOPPED' | null;
}

export interface PreSendDecision {
  allowed: boolean;
  reason: SendBlockReason | null;
  message: string;
}

const STATE_REASON: Partial<Record<LinkedInAccountState, SendBlockReason>> = {
  LOGIN_REQUIRED: 'LINKEDIN_LOGIN_REQUIRED',
  CHECKPOINT: 'LINKEDIN_CHECKPOINT',
  CAPTCHA: 'LINKEDIN_CAPTCHA',
  VERIFICATION_REQUIRED: 'LINKEDIN_VERIFICATION_REQUIRED',
  TEMPORARILY_RESTRICTED: 'LINKEDIN_RESTRICTED',
  SUSPICIOUS_ACTIVITY: 'LINKEDIN_SUSPICIOUS_ACTIVITY',
  UNKNOWN: 'LINKEDIN_STATE_UNKNOWN',
  DISCONNECTED: 'BROWSER_CLOSED'
};

export const BLOCK_MESSAGE: Record<SendBlockReason, string> = {
  AUTOMATION_PAUSED: 'Automation is paused (pauseAutomation setting).',
  CAMPAIGN_NOT_RUNNING: 'The campaign this prospect belongs to is not running.',
  SESSION_PAUSED: 'The LinkedIn session is paused after a security challenge. Run "Check Connection" once it is resolved.',
  BROWSER_CLOSED: 'The LinkedIn browser is not open. Open LinkedIn Login and check the connection first.',
  LINKEDIN_LOGIN_REQUIRED: 'LinkedIn requires sign-in.',
  LINKEDIN_CHECKPOINT: 'LinkedIn is showing a security checkpoint.',
  LINKEDIN_CAPTCHA: 'LinkedIn is showing a CAPTCHA.',
  LINKEDIN_VERIFICATION_REQUIRED: 'LinkedIn requires identity verification.',
  LINKEDIN_RESTRICTED: 'LinkedIn has temporarily restricted the account.',
  LINKEDIN_SUSPICIOUS_ACTIVITY: 'LinkedIn flagged suspicious activity on the account.',
  LINKEDIN_STATE_UNKNOWN: 'The LinkedIn account state could not be determined.',
  LINKEDIN_NOT_CONNECTED: 'LinkedIn is not connected.',
  OUTSIDE_ACTIVE_HOURS: 'Outside the configured active hours.',
  DAILY_LIMIT_REACHED: 'The daily first-message limit has been reached.',
  MINIMUM_DELAY_NOT_ELAPSED: 'The minimum delay since the last send has not elapsed.',
  PROSPECT_NOT_FOUND: 'Prospect not found.',
  PROSPECT_NOT_ELIGIBLE: 'The prospect is not eligible for a first message.',
  NO_DRAFT: 'There is no draft to send. Generate a draft first.',
  DRAFT_NOT_SENDABLE: 'The current message is not in a sendable state.',
  ALREADY_SENT: 'A first message has already been sent and confirmed for this prospect.',
  UNCERTAIN_PENDING_REVIEW: 'A previous send is UNCERTAIN. Review it in LinkedIn and resolve it before sending again.',
  DUPLICATE_FINGERPRINT: 'An identical message has already entered the send path for this prospect.',
  SEND_IN_PROGRESS: 'Another message is being sent right now. Only one send runs at a time.',
  BROWSER_BUSY: 'The LinkedIn browser is busy with a connection sync. Try again when the batch finishes.',
  NO_EXISTING_CONVERSATION: 'A follow-up requires an existing conversation, but the thread is empty.',
  COMPOSER_NOT_EMPTY: 'The LinkedIn composer already contains different text; it was left untouched and nothing was sent.',
  COMPOSER_UNSTABLE: 'The LinkedIn message composer kept changing while the page finished loading; nothing was typed or sent. It will be tried again on a later cycle.',
  CONVERSATION_HISTORY_UNCLEAR: 'The conversation history did not settle to a stable result in time; it will not be treated as empty. Try again shortly.',
  CONVERSATION_MISMATCH: 'The open LinkedIn thread does not contain the previous message this follow-up continues.',
  INBOUND_SINCE_DRAFT: 'The contact has sent a newer message since this follow-up was drafted; it needs a reply, not an automated follow-up.',
  CONVERSATION_ADVANCED: 'A newer outbound message is already the last message in the thread; this follow-up no longer fits and was not sent.',
  PROSPECT_HAS_REPLIED: 'The contact has replied in this conversation; the automatic no-reply follow-up sequence does not apply. Continue through the reply workflow.',
  INBOUND_ALREADY_ANSWERED: 'This message has already been answered (you replied on LinkedIn, or an earlier reply went out); nothing was sent and the conversation was reconciled.',
  INBOUND_SUPERSEDED: 'The contact sent a newer message after this reply was drafted; the draft no longer answers the conversation and was not sent.',
  AUTO_REPLY_DISABLED: 'Automatic replies to inbound messages are switched off in Settings.',
  RECORDED_HISTORY_EXISTS: 'Messages with this contact are already recorded in the app (imported or sent); a first message is not appropriate. Review the conversation.',
  REPLY_REQUIRES_APPROVAL: 'Replies to a contact who has responded are never sent automatically; an operator must approve the reply.',
  CONVERSATION_EMPTY_UNVERIFIED: 'The thread showed no messages, but an empty thread could not be positively verified; no first message was sent. Review the conversation on LinkedIn.',
  DO_NOT_CONTACT: 'The contact is marked do-not-contact / opted out. Never message.',
  REQUIRES_REVIEW: 'The conversation history is unclear and must be reviewed by an operator first.',
  UNANSWERED_INBOUND: 'The contact has an unanswered message; a cold send is not appropriate.',
  ACTIVE_CONVERSATION: 'The conversation is active; a cold follow-up is not appropriate.',
  FOLLOWUP_NOT_ELIGIBLE: 'The follow-up is not eligible.',
  FOLLOWUP_DISABLED: 'Follow-ups are disabled in Settings.',
  FOLLOWUP_MAX_ATTEMPTS: 'The maximum number of follow-ups for this contact has been reached.',
  FOLLOWUP_TOO_SOON: 'Not enough time has passed since the last outbound message.',
  SCHEDULER_HALTED: 'The scheduler halted auto-sending after an uncertain or failed send. Clear the halt to resume.',
  RECIPIENT_MISMATCH: 'The LinkedIn page did not match the intended prospect.',
  EXISTING_CONVERSATION: 'LinkedIn already shows a conversation with this person; a first message would not be a first message.',
  INVALID_PROFILE_URL: 'The stored profile URL is not a valid LinkedIn profile URL.'
};

const SENDABLE: readonly MessageSendStatus[] = ['draft', 'failed'];
const CHALLENGE_STATES: readonly LinkedInAccountState[] = ['CHECKPOINT', 'CAPTCHA', 'VERIFICATION_REQUIRED', 'TEMPORARILY_RESTRICTED', 'SUSPICIOUS_ACTIVITY'];

export function evaluatePreSend(ctx: PreSendContext): PreSendDecision {
  const block = (reason: SendBlockReason, extra?: string): PreSendDecision => ({
    allowed: false,
    reason,
    message: extra ? `${BLOCK_MESSAGE[reason]} ${extra}` : BLOCK_MESSAGE[reason]
  });

  // 0. concurrency / scheduler self-halt
  if (ctx.sendInProgress) return block('SEND_IN_PROGRESS');
  // Client rule: once a contact has replied, nothing further goes out without an operator's approval. The scheduler
  // can never send a reply - whatever the autoReplyToInbound setting or the reply's classification says.
  if (ctx.mode === 'REPLY' && ctx.trigger === 'scheduler') return block('REPLY_REQUIRES_APPROVAL');
  if (ctx.trigger === 'scheduler' && ctx.schedulerHalted) return block('SCHEDULER_HALTED');

  // 3-6. A challenge on screen is the most specific reason; report it before the (derived) pause flags.
  if (ctx.browserOpen && CHALLENGE_STATES.includes(ctx.accountState)) return block(STATE_REASON[ctx.accountState] ?? 'LINKEDIN_NOT_CONNECTED');

  // 1. automation not paused (setting or runtime session pause); a paused / safety-stopped campaign blocks every send for its members
  if (ctx.automationPausedSetting) return block('AUTOMATION_PAUSED');
  if (ctx.campaignStatus === 'PAUSED' || ctx.campaignStatus === 'SAFETY_STOPPED' || ctx.campaignStatus === 'STOPPED') return block('CAMPAIGN_NOT_RUNNING', `Campaign status is ${ctx.campaignStatus}.`);
  if (ctx.trigger === 'scheduler' && ctx.campaignStatus !== 'RUNNING') return block('CAMPAIGN_NOT_RUNNING', 'Scheduled sends require a running campaign.');
  if (ctx.sessionPaused) return block('SESSION_PAUSED');

  // 2. LinkedIn: browser open and CONNECTED
  if (!ctx.browserOpen) return block('BROWSER_CLOSED');
  if (ctx.accountState !== 'CONNECTED') return block(STATE_REASON[ctx.accountState] ?? 'LINKEDIN_NOT_CONNECTED');

  // 7. active hours
  if (!ctx.withinActiveHours) return block('OUTSIDE_ACTIVE_HOURS');

  // 8. daily confirmed-send limit
  if (ctx.dailyMessageLimit <= 0 || ctx.remainingMessagesToday <= 0) return block('DAILY_LIMIT_REACHED');

  // 9. minimum delay since the last attempt
  if (ctx.lastSendAttemptAt) {
    const last = Date.parse(ctx.lastSendAttemptAt);
    if (!Number.isNaN(last)) {
      const elapsed = (ctx.now.getTime() - last) / 1000;
      if (elapsed < ctx.minimumDelaySeconds) {
        const wait = Math.ceil(ctx.minimumDelaySeconds - elapsed);
        return block('MINIMUM_DELAY_NOT_ELAPSED', `Next send possible in ${wait} s.`);
      }
    }
  }

  // 10. prospect eligible (both modes: never DNC, never unreviewed)
  if (!ctx.prospect) return block('PROSPECT_NOT_FOUND');
  if (ctx.prospect.doNotContact) return block('DO_NOT_CONTACT');
  if (ctx.prospect.requiresReview) return block('REQUIRES_REVIEW');
  if (ctx.mode === 'FIRST_MESSAGE') {
    if (ctx.prospect.conversationStage !== 0) return block('PROSPECT_NOT_ELIGIBLE', `Conversation stage is ${ctx.prospect.conversationStage}.`);
    if (ctx.prospect.status !== 'new' && ctx.prospect.status !== 'queued') return block('PROSPECT_NOT_ELIGIBLE', `Prospect status is ${ctx.prospect.status}.`);
    // 11. no confirmed first message; no uncertain awaiting review
    if (ctx.hasConfirmedFirstMessage) return block('ALREADY_SENT');
    // Database history protection: any recorded message with this person (imported history counts, timestamp or not)
    // contradicts a "first" message, whatever LinkedIn shows.
    if ((ctx.recordedHistoryCount ?? 0) > 0) return block('RECORDED_HISTORY_EXISTS', `${ctx.recordedHistoryCount} message(s) are already recorded with this contact.`);
  } else if (ctx.mode === 'REPLY') {
    // A reply is the mirror image of a follow-up: it REQUIRES an unanswered inbound message. If the conversation no
    // longer ends with the contact's message (the operator answered on LinkedIn, or an earlier reply went out), there
    // is nothing to answer and nothing is sent.
    if (ctx.prospect.status === 'archived' || ctx.prospect.status === 'disqualified') return block('PROSPECT_NOT_ELIGIBLE', `Prospect status is ${ctx.prospect.status}.`);
    if (!ctx.unansweredInbound) return block('INBOUND_ALREADY_ANSWERED');
    if (ctx.reply && !ctx.reply.eligible) return block(ctx.reply.reason ?? 'REQUIRES_REVIEW', ctx.reply.message);
  } else {
    if (ctx.prospect.conversationStage < 1) return block('NO_EXISTING_CONVERSATION', 'The prospect has no confirmed outbound message yet.');
    if (ctx.prospect.status === 'archived' || ctx.prospect.status === 'disqualified') return block('PROSPECT_NOT_ELIGIBLE', `Prospect status is ${ctx.prospect.status}.`);
    if (ctx.unansweredInbound) return block('UNANSWERED_INBOUND');
    if (ctx.followUp && !ctx.followUp.eligible) return block(ctx.followUp.reason ?? 'FOLLOWUP_NOT_ELIGIBLE', ctx.followUp.message);
  }
  if (ctx.hasUncertainFirstMessage) return block('UNCERTAIN_PENDING_REVIEW');

  // draft present and sendable
  if (!ctx.draft) return block('NO_DRAFT');
  if (ctx.draft.status === 'uncertain') return block('UNCERTAIN_PENDING_REVIEW');
  if (ctx.draft.status === 'sent') return block('ALREADY_SENT');
  if (!SENDABLE.includes(ctx.draft.status)) return block('DRAFT_NOT_SENDABLE', `Status is ${ctx.draft.status}.`);
  if (!ctx.draft.fingerprint) return block('DRAFT_NOT_SENDABLE', 'The draft has no send fingerprint.');

  // 12. duplicate fingerprint
  if (ctx.duplicateFingerprintExists) return block('DUPLICATE_FINGERPRINT');

  // 13 (recipient verification) happens inside the browser provider right before submission.
  return { allowed: true, reason: null, message: 'All pre-send checks passed.' };
}
