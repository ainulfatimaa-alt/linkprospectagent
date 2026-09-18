/**
 * What an inbound LinkedIn message asks of us, decided by rule before any
 * model is involved. The model is never asked whether a message is an opt-out,
 * a legal commitment or a payment request: those decide whether a reply may be
 * automatic at all, so they must be deterministic, inspectable and testable.
 *
 * Everything here is pure text analysis. It decides ROUTING, never wording.
 */
import type { ReplyDecisionMode, ReplyIntent } from '../../shared/types/replies';

export type { ReplyDecisionMode, ReplyIntent };
export interface ReplyClassification {
  intent: ReplyIntent;
  /** AUTO_REPLY only for intents that are safe to answer without a human. */
  mode: ReplyDecisionMode;
  /** Short, operator-facing reason; safe for the activity log (never the message text). */
  reason: string;
  /** Matched trigger phrase for auditing a routing decision, never the whole message. */
  matched: string | null;
}

/** Unambiguous do-not-contact requests. Matched on a normalised copy of the text. */
const OPT_OUT_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\bunsubscribe\b/, label: 'unsubscribe' },
  { re: /\bremove me\b/, label: 'remove me' },
  { re: /\btake me off\b/, label: 'take me off' },
  { re: /\bdo ?n[o']?t (ever )?(message|contact|email|call|reach out to|write to) me\b/, label: "don't contact me" },
  { re: /\bdo ?n[o']?t (ever )?(message|contact) me again\b/, label: "don't contact me again" },
  { re: /\bplease (do ?n[o']?t|stop) (message|messaging|contact|contacting|calling)\b/, label: 'please stop contacting' },
  { re: /\bstop (messaging|contacting|emailing|calling) me\b/, label: 'stop messaging me' },
  { re: /\bstop sending\b/, label: 'stop sending' },
  { re: /\bno more (messages|emails)\b/, label: 'no more messages' },
  { re: /\bnot interested[, ]+(please )?(do ?n[o']?t|stop)\b/, label: "not interested, don't contact" },
  { re: /^stop$/, label: 'stop' },
  { re: /^unsubscribe$/, label: 'unsubscribe' }
];

/** Softer refusals: they may or may not mean "never contact me". An operator decides. */
const AMBIGUOUS_OPT_OUT_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\bnot interested\b/, label: 'not interested' },
  { re: /\bno thanks?\b/, label: 'no thanks' },
  { re: /\bnot (right now|at the moment|for now)\b/, label: 'not right now' },
  { re: /\bmaybe later\b/, label: 'maybe later' },
  { re: /\bwe[' ]?re (all )?(good|set|sorted)\b/, label: "we're good" },
  { re: /\bno need\b/, label: 'no need' },
  { re: /\bplease stop\b/, label: 'please stop' },
  { re: /\bstop\b/, label: 'stop' }
];

/** Never automatic, whatever else the message says. */
const SENSITIVE_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\b(contract|agreement|sign|signature|nda|terms and conditions|t&cs|legal|lawyer|liable|liability|sue|lawsuit)\b/, label: 'contract/legal' },
  { re: /\b(invoice|payment|pay you|bank|iban|swift|wire transfer|credit card|deposit|refund|billing)\b/, label: 'payment/banking' },
  { re: /\b(password|credential|otp|one[- ]time code|verification code|api key|token|login details|access to my account)\b/, label: 'credentials/security' },
  { re: /\b(lawsuit|harass|threat|threaten|report you|police|abuse|scam|fraud)\b/, label: 'safety/abuse' },
  { re: /\b(visa|medical|health record|passport number|emirates id)\b/, label: 'sensitive personal data' }
];

/** Answers we do not hold unless the configured context happens to contain them. */
const UNSUPPORTED_FACT_PATTERNS: { re: RegExp; label: string }[] = [
  { re: /\b(how much|what.{0,12}(cost|price|pricing|fee|rate|charge)|price list|quote|budget range)\b/, label: 'pricing' },
  { re: /\b(guarantee|guaranteed|warranty|refund policy|sla)\b/, label: 'guarantee' },
  { re: /\b(case stud(y|ies)|references?|which clients|who.{0,15}(you work|are your clients)|client list|portfolio)\b/, label: 'case studies/clients' },
  { re: /\b(conversion rate|roi|how many leads|what results|success rate|percentage|benchmark)\b/, label: 'performance numbers' },
  { re: /\b(are you free|your availability|what times|calendar link|book a slot)\b/, label: 'availability' }
];

const MEETING_PATTERNS = /\b(call|meet|meeting|zoom|teams|catch up|jump on|schedule|book|coffee|demo)\b/;
const INTEREST_PATTERNS = /\b(tell me more|more info|more details|interested|sounds (good|interesting)|sure|yes please|go ahead|send (it|me)|share (it|more)|let.?s (talk|discuss)|how does it work|what do you do)\b/;
const QUESTION_HINT = /[?]|\b(what|how|why|which|who|when|where|can you|could you|do you|does it|is it)\b/;
const GREETING_PATTERNS = /^(hi|hello|hey|good (morning|afternoon|evening)|thanks?|thank you|thx|noted|ok|okay|sure|welcome|nice to (meet|connect)|likewise|cheers|great|perfect)\b/;

/** Lowercased, punctuation-normalised copy used only for matching. */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

const MIN_ACTIONABLE_CHARS = 2;
/** Below this, a message is not a question or greeting we can answer - it is something to look at. */
const MIN_ACTIONABLE_WORDS = 3;

/**
 * Classify one inbound message. Order matters and is deliberate:
 * safety/sensitive first, then an unambiguous opt-out, then an ambiguous one,
 * then anything needing facts we may not have, and only then the ordinary
 * conversational intents. Anything unrecognised stays AMBIGUOUS, which routes
 * to review rather than to an automatic reply.
 *
 * `knownFacts` are the topics the configured persona/business context can
 * actually support; a question about something outside them is never answered
 * automatically.
 */
export function classifyInbound(inboundText: string, knownFacts: { supportsPricing?: boolean } = {}): ReplyClassification {
  const raw = inboundText ?? '';
  const text = normalise(raw);
  const auto = (intent: ReplyIntent, reason: string, matched: string | null = null): ReplyClassification => ({ intent, mode: 'AUTO_REPLY', reason, matched });
  const review = (intent: ReplyIntent, reason: string, matched: string | null = null): ReplyClassification => ({ intent, mode: 'REQUIRE_APPROVAL', reason, matched });

  if (text.length < MIN_ACTIONABLE_CHARS) return review('AMBIGUOUS', 'The inbound message is too short to act on safely.');

  for (const p of SENSITIVE_PATTERNS) {
    if (p.re.test(text)) return review('SENSITIVE', `The message touches ${p.label}; a person must answer it.`, p.label);
  }
  for (const p of OPT_OUT_PATTERNS) {
    // An explicit do-not-contact request is honoured, never answered with an objection-handling reply.
    if (p.re.test(text)) return { intent: 'OPT_OUT', mode: 'AUTO_REPLY', reason: 'The contact asked not to be contacted; outreach stops and nothing is sent.', matched: p.label };
  }
  for (const p of AMBIGUOUS_OPT_OUT_PATTERNS) {
    if (p.re.test(text)) return review('OPT_OUT_AMBIGUOUS', `"${p.label}" may or may not mean do-not-contact; an operator decides.`, p.label);
  }
  for (const p of UNSUPPORTED_FACT_PATTERNS) {
    if (p.re.test(text)) {
      if (p.label === 'pricing' && knownFacts.supportsPricing) break;
      return review('NEEDS_UNSUPPORTED_FACT', `Answering would need ${p.label}, which is not in the configured context.`, p.label);
    }
  }
  // These two are explicit enough to act on however short they are ("more info", "let's talk").
  if (MEETING_PATTERNS.test(text)) return auto('MEETING_INTEREST', 'The contact raised a call or meeting.');
  if (INTEREST_PATTERNS.test(text)) return auto('INTEREST', 'The contact showed interest or asked for more.');
  // Anything else needs enough words to be sure what it means: "ok?!?!" or a lone emoji is not a question to answer.
  const words = text.split(/[^\p{L}\p{N}']+/u).filter((w) => w.length > 0);
  if (words.length < MIN_ACTIONABLE_WORDS) return review('AMBIGUOUS', 'The inbound message is too short or unclear to answer automatically.');
  if (QUESTION_HINT.test(text)) return auto('QUESTION', 'A question that can be answered from the configured context.');
  if (GREETING_PATTERNS.test(text)) return auto('GREETING', 'A greeting or acknowledgement.');
  return review('AMBIGUOUS', 'The meaning of the message is not clear enough for an automatic reply.');
}

/** True when this classification may be answered by an automatic send (an opt-out is handled, never answered). */
export function mayAutoSend(classification: ReplyClassification): boolean {
  return classification.mode === 'AUTO_REPLY' && classification.intent !== 'OPT_OUT';
}
