import type { LinkedInThreadMessage } from '../providers';
import { messageTextMatches } from './linkedin-dom';

export type FollowUpThreadBlock = 'NO_EXISTING_CONVERSATION' | 'CONVERSATION_MISMATCH' | 'INBOUND_SINCE_DRAFT' | 'CONVERSATION_ADVANCED' | 'PROSPECT_HAS_REPLIED';

export type FollowUpThreadCheck = { ok: true } | { ok: false; code: FollowUpThreadBlock; message: string };

/**
 * Send-time rule for a FOLLOW_UP, applied to the SETTLED live thread (see
 * thread-settle.ts) right before anything is typed. A follow-up continues a
 * specific previous outbound message, so the live thread must still END with
 * that message:
 *  - empty thread                      -> NO_EXISTING_CONVERSATION (never a "follow-up" to nothing)
 *  - previous outbound not in thread   -> CONVERSATION_MISMATCH (wrong thread / wrong person)
 *  - last message is inbound           -> INBOUND_SINCE_DRAFT: the contact replied after the draft was
 *                                         generated; the automated follow-up is stale and must not be sent -
 *                                         this is a reply to handle, not a silence to chase
 *  - last message is a different one   -> CONVERSATION_ADVANCED: someone (the operator, by hand) already
 *    of ours                              sent something newer; the draft no longer fits the conversation
 *  - last message unattributable       -> CONVERSATION_MISMATCH (cannot prove whose turn it is)
 *  - ANY inbound message in the thread -> PROSPECT_HAS_REPLIED: the contact has replied at some point, so the
 *    (even with our message last)         generic no-reply sequence does not apply; the database gate normally
 *                                         catches this first - this is the live-thread backstop for an inbound
 *                                         the database has not recorded yet
 * Pure: shared by the real browser provider and the test fake so both apply
 * exactly the same rule.
 */
export function checkFollowUpThread(messages: LinkedInThreadMessage[], expectedLastOutboundText: string | null | undefined): FollowUpThreadCheck {
  const texts = messages.filter((m) => m.text.trim().length > 0);
  if (texts.length === 0) return { ok: false, code: 'NO_EXISTING_CONVERSATION', message: 'A follow-up requires an existing conversation, but the thread is empty.' };
  const expected = expectedLastOutboundText?.trim();
  if (!expected) return { ok: true };
  if (!texts.some((m) => messageTextMatches(m.text, expected))) {
    return { ok: false, code: 'CONVERSATION_MISMATCH', message: 'The open thread does not contain the previous outbound message this follow-up continues.' };
  }
  const last = texts[texts.length - 1];
  if (last.direction === 'inbound') {
    return { ok: false, code: 'INBOUND_SINCE_DRAFT', message: 'The contact has sent a newer message since this follow-up was drafted; it needs a reply, not an automated follow-up.' };
  }
  if (last.direction === 'outbound') {
    if (!messageTextMatches(last.text, expected)) {
      return { ok: false, code: 'CONVERSATION_ADVANCED', message: 'A newer outbound message (sent outside the app) is already the last message in the thread; this follow-up no longer fits and was not sent.' };
    }
    if (texts.some((m) => m.direction === 'inbound')) {
      return { ok: false, code: 'PROSPECT_HAS_REPLIED', message: 'The contact has replied earlier in this conversation; the automatic no-reply follow-up sequence does not apply and nothing was sent.' };
    }
    return { ok: true };
  }
  return { ok: false, code: 'CONVERSATION_MISMATCH', message: 'The last message in the thread could not be attributed to a sender; refusing to follow up unverified.' };
}
