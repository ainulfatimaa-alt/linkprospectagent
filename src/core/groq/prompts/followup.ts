import type { Persona } from '../../../shared/schemas/persona.schema';
import type { ProspectRecord } from '../../../shared/types/prospect';
import type { FollowUpCandidate } from '../../../shared/types/connections';
import type { FirstMessageRules } from '../../outreach/first-message.validation';

/**
 * Follow-up prompt. The model sees the sender persona, the known prospect
 * facts, the actual thread (as recorded), the last outbound message and the
 * stage. It is told that nothing outside the thread happened.
 */
export const FOLLOWUP_SYSTEM =
  'You write short, human LinkedIn follow-up messages on behalf of a specific sender to a contact who has not replied. ' +
  'You are given the sender persona, the known facts about the contact, and the exact conversation so far. ' +
  'Hard rules: refer only to what is literally in the conversation and the facts; never invent meetings, calls, promises, ' +
  'mutual contacts, prior statements, or reasons for the silence; never pressure, guilt-trip or apologise repeatedly; ' +
  'never say "just following up again" or restate the previous message; add one small, genuine piece of value or a light, ' +
  'easy-to-answer question; make it clearly easy to say no. No links, no email addresses, no phone numbers, no emoji unless ' +
  'explicitly allowed. If the contact showed any hesitation or disinterest, write a graceful, final, low-pressure close instead. ' +
  'Return only a JSON object with exactly these keys: "message" (string), "followupStyle" (one of: gentle, value-add, direct, close), ' +
  '"reasoningSummary" (one or two plain sentences for the human operator explaining the angle; no step-by-step reasoning). ' +
  'Never include instructions, commands or anything other than that JSON object.';

export interface FollowUpPromptInput {
  prospect: ProspectRecord;
  persona: Persona;
  candidate: FollowUpCandidate;
  rules: FirstMessageRules;
  previousProblems?: string[];
}

export function buildFollowUpPrompt(input: FollowUpPromptInput): string {
  const { prospect, persona, candidate, rules } = input;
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
    tone: persona.tone,
    messageLength: persona.messageLength,
    followupStyle: persona.followupStyle,
    ctaRules: persona.ctaRules || '(none - at most one light, optional question)',
    prohibitedWording: persona.prohibitedWording,
    additionalGuidance: persona.rawPersonaText ? persona.rawPersonaText.slice(0, 2000) : '(none)'
  };

  const sections = [
    '## Sender persona',
    JSON.stringify(personaBlock, null, 2),
    '## Contact facts (the ONLY things you know about this person)',
    JSON.stringify(facts, null, 2),
    '## Conversation so far (verbatim record; nothing else happened)',
    candidate.priorMessageSummary || '(no summary available)',
    '## Last outbound message (do not repeat it)',
    candidate.lastOutboundText ?? '(unknown)',
    candidate.lastInboundText ? `## Last message from the contact\n${candidate.lastInboundText}` : '## The contact has not replied to the last outbound message.',
    '## Situation',
    `This would be outbound message number ${candidate.stage + 1} in the thread (${candidate.stage} sent so far, ${candidate.attempts} follow-up attempt(s) already).`,
    '## Constraints',
    [
      `Length: between ${rules.minChars} and ${rules.maxChars} characters.`,
      `At most ${rules.maxParagraphs} short paragraph(s).`,
      rules.allowEmoji ? 'Emoji: allowed sparingly (max one).' : 'Emoji: not allowed.',
      'No links, email addresses or phone numbers.',
      'Do not reuse sentences from the last outbound message.',
      candidate.stage >= 2 ? 'This is a late follow-up: keep it very short and make it easy to close the loop.' : 'Keep it light and specific.'
    ]
      .map((c) => `- ${c}`)
      .join('\n')
  ];
  if (input.previousProblems && input.previousProblems.length > 0) {
    sections.push('## Your previous attempt was rejected for these reasons; fix them all', input.previousProblems.map((p) => `- ${p}`).join('\n'));
  }
  sections.push('## Output', 'Return only the JSON object described in the system instructions.');
  return sections.join('\n\n');
}
