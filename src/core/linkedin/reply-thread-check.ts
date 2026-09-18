import type { LinkedInThreadMessage } from '../providers';
import { canonicalMessageText, messageTextMatches } from './linkedin-dom';

export type ReplyThreadBlock = 'NO_EXISTING_CONVERSATION' | 'CONVERSATION_MISMATCH' | 'INBOUND_ALREADY_ANSWERED' | 'INBOUND_SUPERSEDED';

export type ReplyThreadCheck = { ok: true } | { ok: false; code: ReplyThreadBlock; message: string };

/**
 * Send-time rule for a REPLY, applied to the SETTLED live thread (see
 * thread-settle.ts) right before anything is typed. A reply answers one
 * specific inbound message, so that message must still be the LAST message in
 * the live thread:
 *  - empty thread                       -> NO_EXISTING_CONVERSATION (nothing to reply to)
 *  - the inbound is not in the thread   -> CONVERSATION_MISMATCH (wrong thread / wrong person)
 *  - the last message is ours           -> INBOUND_ALREADY_ANSWERED: someone (the operator, by hand, or an
 *                                          earlier automatic reply) has already answered it. This is the
 *                                          case that protects the conversations the operator replied to on
 *                                          LinkedIn directly: nothing is sent, the row is reconciled.
 *  - the last message is a NEWER inbound-> INBOUND_SUPERSEDED: the contact said something else after the
 *                                          message we drafted for; the frozen draft no longer answers the
 *                                          conversation and must not be sent
 *  - last message unattributable        -> CONVERSATION_MISMATCH (cannot prove whose turn it is)
 *
 * Pure, so the real browser provider and the test fake apply exactly the same
 * rule. It never decides to send - only whether sending is still legitimate.
 */
export function checkReplyThread(messages: LinkedInThreadMessage[], expectedLastInboundText: string | null | undefined): ReplyThreadCheck {
  const texts = messages.filter((m) => m.text.trim().length > 0);
  if (texts.length === 0) return { ok: false, code: 'NO_EXISTING_CONVERSATION', message: 'A reply requires an existing conversation, but the thread is empty.' };
  const expected = expectedLastInboundText?.trim();
  if (!expected) return { ok: false, code: 'CONVERSATION_MISMATCH', message: 'No inbound message was identified for this reply; refusing to reply unverified.' };
  if (!texts.some((m) => m.direction === 'inbound' && messageTextMatches(m.text, expected))) {
    return { ok: false, code: 'CONVERSATION_MISMATCH', message: 'The open thread does not contain the inbound message this reply answers.' };
  }
  const last = texts[texts.length - 1];
  if (last.direction === 'outbound') {
    return { ok: false, code: 'INBOUND_ALREADY_ANSWERED', message: 'The conversation already ends with an outbound message; this inbound has been answered (manually or earlier) and no automatic reply was sent.' };
  }
  if (last.direction === 'inbound') {
    if (messageTextMatches(last.text, expected)) return { ok: true };
    return { ok: false, code: 'INBOUND_SUPERSEDED', message: 'The contact has sent a newer message since this reply was drafted; the draft no longer answers the conversation and was not sent.' };
  }
  return { ok: false, code: 'CONVERSATION_MISMATCH', message: 'The last message in the thread could not be attributed to a sender; refusing to reply unverified.' };
}

/**
 * Durable identity of one inbound message inside a conversation. LinkedIn gives
 * us no stable inbound id through the DOM, so identity is the canonical text
 * plus the prospect: the same inbound therefore maps to the same candidate row
 * across restarts, re-reads and re-classifications, which is what makes
 * "never reply twice" enforceable in the database (UNIQUE constraint) rather
 * than in memory.
 */
export function inboundFingerprint(prospectId: number, inboundText: string): string {
  return `${prospectId}:${canonicalMessageText(inboundText)}`;
}

/** The last inbound message in a settled thread that no outbound message follows, or null. */
export function unansweredInbound(messages: LinkedInThreadMessage[]): LinkedInThreadMessage | null {
  const texts = messages.filter((m) => m.text.trim().length > 0);
  const last = texts[texts.length - 1];
  return last && last.direction === 'inbound' ? last : null;
}
