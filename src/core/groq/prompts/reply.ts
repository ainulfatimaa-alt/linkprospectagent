import type { Persona } from '../../../shared/schemas/persona.schema';
import type { ProspectRecord } from '../../../shared/types/prospect';
import type { ReplyIntent } from '../../../shared/types/replies';

/**
 * Reply prompt. The model sees the sender persona, the known contact facts and
 * the recent settled conversation in order, and is told to answer the LAST
 * inbound message only. It never decides policy: whether this message may be
 * answered automatically at all was decided by rule before the model was
 * called, and whatever it writes is validated afterwards.
 */
export const REPLY_SYSTEM =
  'You write short, natural LinkedIn replies on behalf of a specific sender, inside an existing conversation. ' +
  'You are given the sender persona, the known facts about the contact, and the recent conversation in order. ' +
  'Answer ONLY the final inbound message, continuing the conversation as it stands. ' +
  'Hard rules: use only what is literally in the conversation, the persona and the facts; never invent prices, discounts, ' +
  'guarantees, case studies, client names, performance numbers, availability, capabilities or profile details; ' +
  'never restate or restart the original pitch; never repeat a message already sent; do not push a call or meeting unless the ' +
  'contact raised it or clearly showed interest; if you cannot answer from the given information, say plainly that you will ' +
  'follow up with specifics rather than guessing. Be concise (normally one short paragraph, at most three sentences), ' +
  'professional, warm and human. No links, no email addresses, no phone numbers, no emoji unless explicitly allowed, ' +
  'no markdown, no signature, no subject line. Write only the message body as the contact will read it. ' +
  'Return only a JSON object with exactly these keys: "message" (string), "reasoningSummary" (one or two plain sentences for ' +
  'the human operator explaining the angle; no step-by-step reasoning). Never include anything other than that JSON object.';

export interface ReplyPromptInput {
  prospect: ProspectRecord;
  persona: Persona;
  /** Recent settled conversation, oldest first; the last entry must be the inbound being answered. */
  conversation: { direction: 'inbound' | 'outbound'; text: string; sentAt: string | null }[];
  /** The inbound message to answer (the last inbound of the conversation). */
  inboundText: string;
  intent: ReplyIntent;
  maxChars: number;
  allowEmoji: boolean;
  previousProblems?: string[];
}

/** What the model is allowed to do for each intent; keeps wording guidance out of the validator. */
const INTENT_GUIDANCE: Record<ReplyIntent, string> = {
  GREETING: 'Acknowledge warmly and briefly, and leave an easy opening to continue. Do not pitch.',
  INTEREST: 'They showed interest: answer directly and give the one most useful next detail you can support from the conversation and persona. Keep it short.',
  MEETING_INTEREST: 'They raised a call or meeting: agree warmly and ask what suits them, without inventing specific times, dates or links.',
  QUESTION: 'Answer the question plainly from the persona and conversation. If part of it cannot be answered from what you know, say you will come back with specifics on that part.',
  OPT_OUT: 'Do not write a reply.',
  OPT_OUT_AMBIGUOUS: 'Do not write a reply.',
  NEEDS_UNSUPPORTED_FACT: 'Do not write a reply.',
  SENSITIVE: 'Do not write a reply.',
  AMBIGUOUS: 'Do not write a reply.'
};

export function buildReplyPrompt(input: ReplyPromptInput): string {
  const { prospect, persona, conversation, inboundText, intent } = input;

  const facts: Record<string, string> = {};
  if (prospect.firstName) facts.firstName = prospect.firstName;
  if (prospect.fullName) facts.fullName = prospect.fullName;
  if (prospect.jobTitle) facts.jobTitleOrHeadline = prospect.jobTitle;
  if (prospect.companyName) facts.companyName = prospect.companyName;
  if (prospect.industry) facts.industry = prospect.industry;
  if (prospect.location) facts.location = prospect.location;
  if (prospect.notes) facts.operatorNotes = prospect.notes;

  const personaBlock = {
    senderName: persona.senderName || '(not provided - do not introduce by name)',
    company: persona.companyName || '(not provided)',
    role: persona.role || '(not provided)',
    targetCustomer: persona.targetCustomer || '(not provided)',
    industries: persona.industries,
    geographicFocus: persona.geographicFocus,
    tone: persona.tone,
    approach: persona.approachType,
    ctaRules: persona.ctaRules || '(none configured)',
    prohibitedWording: persona.prohibitedWording,
    /** Everything the sender has told us about the business. The ONLY source of business facts. */
    businessContext: persona.rawPersonaText || '(none configured)'
  };

  const thread = conversation.map((m) => ({ from: m.direction === 'inbound' ? 'contact' : 'sender', at: m.sentAt ?? '(unknown time)', text: m.text }));

  return [
    'Write one reply to the final message from the contact.',
    '',
    'SENDER PERSONA AND BUSINESS CONTEXT (the only source of business facts):',
    JSON.stringify(personaBlock, null, 2),
    '',
    'KNOWN CONTACT FACTS (do not invent any others):',
    JSON.stringify(facts, null, 2),
    '',
    'CONVERSATION SO FAR (oldest first; nothing outside this happened):',
    JSON.stringify(thread, null, 2),
    '',
    'THE MESSAGE TO ANSWER (the contact just sent this):',
    JSON.stringify(inboundText),
    '',
    `HOW TO ANSWER THIS KIND OF MESSAGE: ${INTENT_GUIDANCE[intent]}`,
    '',
    'CONSTRAINTS:',
    `- at most ${input.maxChars} characters`,
    `- emoji ${input.allowEmoji ? 'allowed sparingly' : 'not allowed'}`,
    '- no links, email addresses or phone numbers',
    '- never repeat a message already in the conversation',
    '- never state a price, discount, guarantee, statistic, client name or availability',
    ...(input.previousProblems && input.previousProblems.length > 0
      ? ['', 'YOUR PREVIOUS ATTEMPT WAS REJECTED FOR THESE REASONS - FIX THEM:', ...input.previousProblems.map((p) => `- ${p}`)]
      : []),
    '',
    'Return only the JSON object.'
  ].join('\n');
}
