import type { ConnectionNextAction, ConversationState } from '../../shared/types/connections';

/** One message as observed in a LinkedIn thread. `direction` null = could not be attributed. */
export interface ObservedMessage {
  direction: 'inbound' | 'outbound' | null;
  text: string;
  /** ISO instant, or null when LinkedIn only showed an unparseable relative time. */
  sentAt: string | null;
}

export interface ClassifierInput {
  messages: ObservedMessage[];
  now: Date;
  /** A reply inside this window counts as an active conversation. */
  activeWindowHours: number;
  /** Operator-set do-not-contact wins over everything. */
  manualDoNotContact: boolean;
  /** The provider could not read the thread at all (as opposed to an empty thread). */
  historyUnavailable?: boolean;
}

export interface Classification {
  state: ConversationState;
  reason: string;
  nextAction: ConnectionNextAction;
  /** Confirmed outbound messages = current conversation stage. */
  stage: number;
  messageCount: number;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  lastOutboundText: string | null;
  lastInboundText: string | null;
  /** True when timestamps were missing where they mattered (follow-up timing must be reviewed). */
  timingUncertain: boolean;
}

/** Explicit opt-out / not-interested intent. Deliberately broad: a false positive costs a message, a false negative costs trust. */
const OPT_OUT_PATTERNS: RegExp[] = [
  /\bnot interested\b/i,
  /\bno(t)? (longer )?interested\b/i,
  /\b(please )?(stop|unsubscribe)\b/i,
  /\bdo not (contact|message|email|reach out)\b/i,
  /\bdon'?t (contact|message|reach out|want)\b/i,
  /\bremove me\b/i,
  /\bno thank(s| you)\b/i,
  /\bnot (the )?right (time|person|fit)\b/i,
  /\bnot for (me|us)\b/i,
  /\bleave me alone\b/i,
  /\bstop (messaging|contacting|emailing)\b/i,
  /\bnot looking\b/i,
  /\bwe'?re (all )?set\b/i,
  /\bnot relevant\b/i
];

export function detectOptOut(text: string): string | null {
  for (const re of OPT_OUT_PATTERNS) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return null;
}

function last<T>(arr: T[]): T | undefined {
  return arr.length ? arr[arr.length - 1] : undefined;
}

function hoursBetween(a: string, b: Date): number | null {
  const t = Date.parse(a);
  return Number.isNaN(t) ? null : (b.getTime() - t) / 3_600_000;
}

/**
 * Pure classification of an existing connection's conversation history.
 * Precedence: manual DNC > opt-out text > empty thread > unattributable
 * messages > activity window > last-message direction.
 */
export function classifyConversation(input: ClassifierInput): Classification {
  // Preserve thread order; sort by time only when every message has one.
  const msgs = input.messages.every((m) => m.sentAt) ? [...input.messages].sort((a, b) => Date.parse(a.sentAt!) - Date.parse(b.sentAt!)) : [...input.messages];
  const inbound = msgs.filter((m) => m.direction === 'inbound');
  const outbound = msgs.filter((m) => m.direction === 'outbound');
  const lastMsg = last(msgs);
  const lastIn = last(inbound);
  const lastOut = last(outbound);

  const base = {
    stage: outbound.length,
    messageCount: msgs.length,
    lastMessageAt: lastMsg?.sentAt ?? null,
    lastInboundAt: lastIn?.sentAt ?? null,
    lastOutboundAt: lastOut?.sentAt ?? null,
    lastOutboundText: lastOut?.text ?? null,
    lastInboundText: lastIn?.text ?? null,
    timingUncertain: msgs.some((m) => !m.sentAt)
  };

  if (input.manualDoNotContact) {
    return { ...base, state: 'OPTED_OUT', nextAction: 'do_not_contact', reason: 'Marked do-not-contact by the operator.' };
  }
  for (const m of inbound) {
    const hit = detectOptOut(m.text);
    if (hit) return { ...base, state: 'OPTED_OUT', nextAction: 'do_not_contact', reason: `The contact opted out ("${hit}").` };
  }
  if (input.historyUnavailable) {
    return { ...base, state: 'UNCLEAR', nextAction: 'manual_review', reason: 'The conversation could not be read; manual review required.' };
  }
  if (msgs.length === 0) {
    return { ...base, state: 'NEVER_CONTACTED', nextAction: 'first_message', reason: 'No prior messages in either direction.' };
  }
  if (msgs.some((m) => m.direction === null)) {
    return { ...base, state: 'UNCLEAR', nextAction: 'manual_review', reason: 'Some messages could not be attributed to a sender; manual review required.' };
  }

  // Active back-and-forth: both sides present and the last inbound is recent.
  if (inbound.length > 0 && outbound.length > 0 && lastIn?.sentAt) {
    const h = hoursBetween(lastIn.sentAt, input.now);
    if (h !== null && h >= 0 && h <= input.activeWindowHours) {
      return { ...base, state: 'ACTIVE_CONVERSATION', nextAction: 'conversation_candidate', reason: `The contact replied ${Math.round(h)} h ago; conversation is active.` };
    }
  }

  if (lastMsg?.direction === 'inbound') {
    return {
      ...base,
      state: 'INBOUND_REPLY',
      nextAction: 'reply_candidate',
      reason: outbound.length > 0 ? 'The contact replied and has not been answered.' : 'The contact messaged first and has not been answered.'
    };
  }

  // Last message is ours.
  if (inbound.length > 0) {
    return {
      ...base,
      state: 'OUTBOUND_NO_REPLY',
      nextAction: 'followup_candidate',
      reason: `Our last message (stage ${outbound.length}) is unanswered; the contact replied earlier in the thread.`
    };
  }
  return {
    ...base,
    state: 'OUTBOUND_NO_REPLY',
    nextAction: 'followup_candidate',
    reason: `${outbound.length} outbound message(s) and no reply.`
  };
}

/** Deterministic short summary of a thread for prompts and the UI. Never includes anything not in the thread. */
export function summariseThread(messages: ObservedMessage[], maxChars = 900): string {
  const lines = messages.map((m) => {
    const who = m.direction === 'inbound' ? 'Contact' : m.direction === 'outbound' ? 'Sender' : 'Unknown';
    const when = m.sentAt ? m.sentAt.slice(0, 10) : 'date unknown';
    const text = m.text.replace(/\s+/g, ' ').trim();
    return `[${when}] ${who}: ${text.length > 240 ? `${text.slice(0, 237)}...` : text}`;
  });
  const joined = lines.join('\n');
  return joined.length > maxChars ? `${joined.slice(joined.length - maxChars)}` : joined;
}
