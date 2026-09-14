import type { Persona } from '../../shared/schemas/persona.schema';
import type { ProspectRecord } from '../../shared/types/prospect';

export interface FirstMessageRules {
  minChars: number;
  maxChars: number;
  maxParagraphs: number;
  allowEmoji: boolean;
  prohibitedWording: string[];
}

export interface DraftValidationResult {
  ok: boolean;
  problems: string[];
}

// Phrases that imply a relationship or prior contact the sender does not have.
const FAKE_FAMILIARITY = [
  /\b(we|i)\s+(met|spoke|talked|chatted)\b/i,
  /\bgreat (meeting|speaking|talking|chatting) (with )?you\b/i,
  /\bas (we )?discussed\b/i,
  /\bfollowing up on our\b/i,
  /\bper (my|our) (last|previous)\b/i,
  /\bour (conversation|chat|call|meeting)\b/i,
  /\bmutual (friend|connection|contact|acquaintance)s?\b/i,
  /\bwe both know\b/i,
  /\b(a )?friend of mine (mentioned|told|said)\b/i,
  /\b(your|their) (recent )?post (about|on)\b/i,
  /\bi (saw|noticed|read) (your|that you) (recent )?(post|article|comment|update)\b/i,
  /\blong time no\b/i,
  /\bcongrat(ulation)?s on (your|the) (new|recent)\b/i
];

const SPAM = [
  /!{2,}/,
  /\b100 ?% (free|guaranteed)\b/i,
  /\bguaranteed\b/i,
  /\bact now\b/i,
  /\blimited[- ]time\b/i,
  /\bclick (here|below)\b/i,
  /\bno obligation\b/i,
  /\bonce[- ]in[- ]a[- ]lifetime\b/i,
  /\bdon'?t miss (out|this)\b/i,
  /\brisk[- ]free\b/i
];

const PLACEHOLDER = [/\[[^\]]{1,40}\]/, /\{\{[^}]*\}\}/, /<\s*(name|first ?name|company|title)\s*>/i, /\b(insert|your) (name|company) here\b/i];
const LINK = /\b(https?:\/\/|www\.)\S+/i;
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const PHONE = /(\+?\d[\d\s().-]{8,}\d)/;
const EMOJI = /\p{Extended_Pictographic}/u;

export function countParagraphs(text: string): number {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean).length;
}

/**
 * Deterministic guard rails applied to every model output before it is
 * persisted. The model never gets the final say: a draft that fails here is
 * rejected (and, at most once, regenerated with the problems fed back).
 */
export function validateFirstMessage(message: string, prospect: ProspectRecord, persona: Persona, rules: FirstMessageRules): DraftValidationResult {
  const problems: string[] = [];
  const text = message.replace(/\r\n?/g, '\n').trim();

  if (!text) problems.push('Message is empty.');
  if (text.length < rules.minChars) problems.push(`Message is shorter than ${rules.minChars} characters.`);
  if (text.length > rules.maxChars) problems.push(`Message is longer than ${rules.maxChars} characters (${text.length}).`);
  const paragraphs = countParagraphs(text);
  if (paragraphs > rules.maxParagraphs) problems.push(`Message has ${paragraphs} paragraphs; the maximum is ${rules.maxParagraphs}.`);
  if (!rules.allowEmoji && EMOJI.test(text)) problems.push('Message contains emoji.');
  if (LINK.test(text)) problems.push('Message contains a link; first messages must not include URLs.');
  if (EMAIL.test(text)) problems.push('Message contains an email address.');
  if (PHONE.test(text)) problems.push('Message contains a phone number.');
  for (const re of PLACEHOLDER) if (re.test(text)) problems.push('Message contains an unfilled placeholder.');
  for (const re of FAKE_FAMILIARITY) {
    if (re.test(text)) {
      problems.push(`Message implies prior contact or familiarity that is not supported by the data ("${text.match(re)?.[0]}").`);
      break;
    }
  }
  for (const re of SPAM) {
    if (re.test(text)) {
      problems.push(`Message uses spam-like phrasing ("${text.match(re)?.[0]}").`);
      break;
    }
  }
  const upper = text.replace(/[^A-Za-z]/g, '');
  if (upper.length > 30 && upper.replace(/[^A-Z]/g, '').length / upper.length > 0.5) problems.push('Message is mostly upper-case.');

  for (const phrase of rules.prohibitedWording) {
    const p = phrase.trim();
    if (p && text.toLowerCase().includes(p.toLowerCase())) problems.push(`Message uses prohibited wording "${p}".`);
  }

  // Names: never address someone by a name we do not have; never invent a company.
  const greetingName = text.match(/^(?:hi|hello|hey|dear)\s+([A-Z][\w'-]+)/i)?.[1];
  if (greetingName) {
    const known = [prospect.firstName, prospect.fullName.split(/\s+/)[0]].filter(Boolean).map((n) => n.toLowerCase());
    if (known.length > 0 && !known.includes(greetingName.toLowerCase())) problems.push(`Message greets "${greetingName}" but the prospect's first name is "${prospect.firstName || prospect.fullName}".`);
    if (known.length === 0) problems.push(`Message greets "${greetingName}" but no name is on record for this prospect.`);
  }
  const introduced = text.match(/\b(?:my name is|this is)\s+([A-Z][\w'-]+)/i)?.[1];
  if (introduced && persona.senderName) {
    const senderFirst = persona.senderName.split(/\s+/)[0].toLowerCase();
    if (introduced.toLowerCase() !== senderFirst) {
      problems.push(`Message introduces the sender as "${introduced}" but the persona sender is "${persona.senderName}".`);
    }
  }

  return { ok: problems.length === 0, problems: [...new Set(problems)] };
}
