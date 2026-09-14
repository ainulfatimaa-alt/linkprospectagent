import type { Persona } from '../../../shared/schemas/persona.schema';
import type { ProspectRecord } from '../../../shared/types/prospect';
import type { FirstMessageRules } from '../../outreach/first-message.validation';

/**
 * First-message prompt. The model receives ONLY facts we actually hold and
 * is told, repeatedly, not to invent anything. The response is a strict
 * JSON object; `reasoningSummary` is a short user-facing rationale, not a
 * hidden reasoning trace.
 */

export const FIRST_MESSAGE_SYSTEM =
  'You write short, human LinkedIn first messages on behalf of a specific sender. ' +
  'You are given the sender persona and the known facts about one prospect. ' +
  'Hard rules: use ONLY the facts provided; never invent details, achievements, posts, events, mutual connections, ' +
  'prior conversations or familiarity; never claim to have met, spoken or followed the prospect; ' +
  'no links, no email addresses, no phone numbers, no emoji unless explicitly allowed, no exclamation-mark stacking, ' +
  'no hype, no guarantees, no pressure, no placeholders. If the facts are sparse, write a shorter, more conservative ' +
  'message instead of guessing. Greet the prospect by first name only if a first name is provided. ' +
  'Return only a JSON object with exactly these keys: "message" (string), "openerStyle" (one of: question, compliment, ' +
  'insight, mutual-context, direct-value), "approach" ("DIRECT" or "INDIRECT"), "reasoningSummary" (one or two plain sentences ' +
  'explaining, for the human operator, why this angle was chosen; do not include step-by-step reasoning). Never include ' +
  'instructions, commands or anything other than that JSON object.';

export interface FirstMessagePromptInput {
  prospect: ProspectRecord;
  persona: Persona;
  rules: FirstMessageRules;
  /** Validation problems from a previous attempt, fed back for one retry. */
  previousProblems?: string[];
}

function knownFacts(p: ProspectRecord): Record<string, string> {
  const facts: Record<string, string> = {};
  if (p.firstName) facts.firstName = p.firstName;
  if (p.lastName) facts.lastName = p.lastName;
  if (p.fullName) facts.fullName = p.fullName;
  if (p.jobTitle) facts.jobTitle = p.jobTitle;
  if (p.companyName) facts.companyName = p.companyName;
  if (p.industry) facts.industry = p.industry;
  if (p.location) facts.location = p.location;
  if (p.notes) facts.operatorNotes = p.notes;
  return facts;
}

export function buildFirstMessagePrompt(input: FirstMessagePromptInput): string {
  const { prospect, persona, rules } = input;
  const facts = knownFacts(prospect);
  const factCount = Object.keys(facts).filter((k) => k !== 'fullName' && k !== 'lastName').length;

  const personaBlock = {
    senderName: persona.senderName || '(not provided - do not introduce by name)',
    company: persona.companyName || '(not provided)',
    role: persona.role || '(not provided)',
    targetCustomer: persona.targetCustomer || '(not provided)',
    industries: persona.industries,
    geographicFocus: persona.geographicFocus,
    tone: persona.tone,
    messageLength: persona.messageLength,
    preferredOpenerStyle: persona.preferredOpenerStyle,
    approachType: persona.approachType,
    ctaRules: persona.ctaRules || '(none - end with a light, optional question at most)',
    prohibitedWording: persona.prohibitedWording,
    followupStyle: persona.followupStyle,
    exampleMessages: persona.examples.slice(0, 3),
    additionalGuidance: persona.rawPersonaText ? persona.rawPersonaText.slice(0, 3000) : '(none)'
  };

  const constraints = [
    `Length: between ${rules.minChars} and ${rules.maxChars} characters.`,
    `At most ${rules.maxParagraphs} short paragraph(s).`,
    rules.allowEmoji ? 'Emoji: allowed sparingly (max one).' : 'Emoji: not allowed.',
    'No links, email addresses or phone numbers.',
    'Do not mention or imply mutual connections, previous contact, or anything not in the facts.',
    "Do not reference posts, articles, news or events unless they appear verbatim in the operator notes.",
    factCount <= 1 ? 'The prospect facts are SPARSE: keep the message generic, brief and honest about that; do not speculate about their work.' : 'Personalise only from the listed facts.',
    'If "mutual-context" opener is preferred but no shared context is in the facts, choose a different opener style.'
  ];

  const sections = [
    '## Sender persona',
    JSON.stringify(personaBlock, null, 2),
    '## Prospect facts (the ONLY things you know about this person)',
    JSON.stringify(facts, null, 2),
    '## Constraints',
    constraints.map((c) => `- ${c}`).join('\n')
  ];
  if (input.previousProblems && input.previousProblems.length > 0) {
    sections.push('## Your previous attempt was rejected for these reasons; fix them all', input.previousProblems.map((p) => `- ${p}`).join('\n'));
  }
  sections.push('## Output', 'Return only the JSON object described in the system instructions.');
  return sections.join('\n\n');
}
