import { canonicalMessageText } from '../linkedin/linkedin-dom';
import type { ReplyIntent } from '../../shared/types/replies';

/**
 * Deterministic gate between a generated reply and the send path. Every rule
 * here is a reason NOT to send: a reply that fails any of them is never typed
 * into LinkedIn, whatever the model produced. Pure and unit-tested.
 */

export type ReplyRejection =
  | 'EMPTY'
  | 'TOO_SHORT'
  | 'TOO_LONG'
  | 'UNSUPPORTED_CLAIM'
  | 'INVENTED_FACT'
  | 'PROMPT_LEAKAGE'
  | 'METADATA'
  | 'DUPLICATE_OUTBOUND'
  | 'FIRST_MESSAGE_TEMPLATE'
  | 'OPT_OUT_VIOLATION'
  | 'REPEATED_CTA'
  | 'PLACEHOLDER';

export interface ReplyValidationInput {
  reply: string;
  /** The inbound message being answered. */
  inboundText: string;
  /** Recent outbound messages of this conversation (most recent last), to catch repetition. */
  previousOutbound: string[];
  /** The intent this reply was drafted for. */
  intent: ReplyIntent;
  /** Facts the configured context actually supports; anything numeric/pricey outside this is refused. */
  allowPricing?: boolean;
  maxChars?: number;
  minChars?: number;
}

export type ReplyValidation = { ok: true; reply: string } | { ok: false; codes: ReplyRejection[]; message: string };

const DEFAULT_MAX = 700;
const DEFAULT_MIN = 15;

/** Claims we can never make automatically: they are facts about the business, not conversation. */
const UNSUPPORTED_CLAIM_PATTERNS: { re: RegExp; code: ReplyRejection; label: string }[] = [
  { re: /\b(guarantee|guaranteed|we promise|promised results|risk[- ]free|no risk)\b/i, code: 'UNSUPPORTED_CLAIM', label: 'a guarantee' },
  { re: /\b\d{1,3}\s?%/, code: 'INVENTED_FACT', label: 'a percentage figure' },
  { re: /\b(aed|usd|\$|€|£)\s?\d/i, code: 'INVENTED_FACT', label: 'a price' },
  { re: /\b\d+\s?(x|times)\s+(more|better|faster|roi)\b/i, code: 'INVENTED_FACT', label: 'a performance multiple' },
  // Case-sensitive on purpose: the capital letter after the phrase is the signal that a real company was named.
  { re: /\b([Ww]e(?:'ve| have)? worked with|[Ww]e work with|[Oo]ur clients?(?: include| are)?:?)\s+[A-Z][\w&.-]+/, code: 'INVENTED_FACT', label: 'a named client' },
  { re: /\b(case study|proven track record|industry[- ]leading|award[- ]winning|number one|#1)\b/i, code: 'UNSUPPORTED_CLAIM', label: 'an unverifiable claim' },
  { re: /\b(\d+\s?(leads|clients|customers|deals)\s+(per|a)\s+(day|week|month))\b/i, code: 'INVENTED_FACT', label: 'a volume claim' }
];

/** Model scaffolding that must never reach a human. */
const LEAKAGE_PATTERNS: { re: RegExp; code: ReplyRejection }[] = [
  { re: /\b(as an ai|language model|i am an ai|system prompt|your instructions|you are a[n]? .*assistant)\b/i, code: 'PROMPT_LEAKAGE' },
  { re: /^(assistant|user|system)\s*:/im, code: 'PROMPT_LEAKAGE' },
  { re: /```|<\/?(p|div|span|br)>|\{\{|\}\}|^\s*[{[]"/im, code: 'METADATA' },
  { re: /(\breasoning:|\bchain of thought\b|\bstep \d+:|\bdraft \d+:|\boption [ab]:)/i, code: 'METADATA' },
  { re: /\[(your name|name|company|insert|placeholder|first[_ ]?name)\]|\bXX+\b|<name>/i, code: 'PLACEHOLDER' }
];

/** Openers that belong to a cold first message, not to a reply inside a live conversation. */
const FIRST_MESSAGE_PATTERNS = [
  /\bwe are connected here but never had a chance to chat\b/i,
  /\bi came across your profile\b/i,
  /\bi noticed (you|your) (profile|company)\b/i,
  /\bwe have not spoken before\b/i,
  /\blet me introduce (myself|my company)\b/i
];

const CTA_PATTERN = /\b(book|schedule|set up|arrange|jump on|hop on|quick call|15 minutes|catch up)\b/i;

export function validateReply(input: ReplyValidationInput): ReplyValidation {
  const reply = (input.reply ?? '').trim();
  const codes: ReplyRejection[] = [];
  const details: string[] = [];
  const max = input.maxChars ?? DEFAULT_MAX;
  const min = input.minChars ?? DEFAULT_MIN;

  if (reply.length === 0) return { ok: false, codes: ['EMPTY'], message: 'The generated reply was empty.' };
  if (reply.length < min) {
    codes.push('TOO_SHORT');
    details.push(`shorter than ${min} characters`);
  }
  if (reply.length > max) {
    codes.push('TOO_LONG');
    details.push(`longer than ${max} characters`);
  }

  for (const p of UNSUPPORTED_CLAIM_PATTERNS) {
    if (p.code === 'INVENTED_FACT' && p.label === 'a price' && input.allowPricing) continue;
    if (p.re.test(reply)) {
      codes.push(p.code);
      details.push(`it states ${p.label}`);
    }
  }
  for (const p of LEAKAGE_PATTERNS) {
    if (p.re.test(reply)) {
      codes.push(p.code);
      details.push('it contains model scaffolding or placeholder text');
    }
  }
  for (const p of FIRST_MESSAGE_PATTERNS) {
    if (p.test(reply)) {
      codes.push('FIRST_MESSAGE_TEMPLATE');
      details.push('it reads like a cold first message rather than a reply');
      break;
    }
  }

  // Never repeat an outbound message we already sent in this conversation.
  const canonicalReply = canonicalMessageText(reply);
  if (input.previousOutbound.some((p) => canonicalMessageText(p) === canonicalReply)) {
    codes.push('DUPLICATE_OUTBOUND');
    details.push('it repeats a message already sent in this conversation');
  }

  // An opt-out is handled, never answered with sales copy.
  if (input.intent === 'OPT_OUT') {
    codes.push('OPT_OUT_VIOLATION');
    details.push('the contact asked not to be contacted, so no reply may be generated at all');
  }

  // Do not push a call again when the previous outbound already did and the contact did not raise it.
  if (input.intent !== 'MEETING_INTEREST' && CTA_PATTERN.test(reply)) {
    const lastOutbound = input.previousOutbound[input.previousOutbound.length - 1] ?? '';
    if (CTA_PATTERN.test(lastOutbound) && !CTA_PATTERN.test(input.inboundText)) {
      codes.push('REPEATED_CTA');
      details.push('it repeats a call-to-action the previous message already made');
    }
  }

  if (codes.length > 0) {
    return { ok: false, codes: [...new Set(codes)], message: `The generated reply was not sent because ${details.join('; ')}.` };
  }
  return { ok: true, reply };
}
