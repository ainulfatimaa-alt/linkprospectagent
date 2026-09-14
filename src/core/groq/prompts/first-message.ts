import type { Persona } from '../../../shared/schemas/persona.schema';
import type { ProspectRecord } from '../../../shared/types/prospect';
import type { FirstMessageRules } from '../../outreach/first-message.validation';
import type { FirstMessageGrounding } from '../../outreach/first-message.grounding';

/**
 * Stage-0 first-message prompt: conversation-first. The prospect is an
 * existing LinkedIn connection with no prior conversation. The model's only
 * job is to start or reopen a natural human exchange; it is told nothing
 * about the sender's company or services (they are deliberately withheld
 * from this prompt) and must not pitch, ask for a call, or guess anything
 * about the person. The response is a strict JSON object; `reasoningSummary`
 * is a short user-facing rationale, not a hidden reasoning trace.
 */

export const FIRST_MESSAGE_SYSTEM =
  'You write the very first LinkedIn message a person sends to someone they are already connected with but have never messaged. ' +
  'Your goal is NOT to sell anything in this message. Your only goal is to naturally start or reopen a conversation with an existing LinkedIn connection. ' +
  'Do not mention the sender\'s company, services, offer, capabilities, clients, results or any call to action in this message: ' +
  'no calls, meetings, demos, bookings, "quick call", "open to", "happy to share" or similar. ' +
  'Write the way a real person types a short LinkedIn note: greeting by first name, a light acknowledgement that you are already connected ' +
  '(without claiming how long unless told you may), optionally one broad, honest remark about their professional background only when a verified role or company is provided, ' +
  'and one simple, open question about how things are going. Two or three short sentences at most. ' +
  'Hard rules: use ONLY the facts provided; never invent or infer anything about the person - no pain points, workload, goals, challenges, achievements, ' +
  'events, posts, mutual connections or prior conversations; hedged guesses ("you probably", "you likely", "I imagine") are still guesses and are forbidden. ' +
  'No links, emails, phone numbers, emoji, exclamation-mark stacking, corporate buzzwords or templated sales phrasing. Vary your wording naturally; do not sound generated. ' +
  'Return only a JSON object with exactly these keys: "message" (string), "openerStyle" (one of: question, compliment, insight, mutual-context, direct-value), ' +
  '"approach" ("DIRECT" or "INDIRECT"), "reasoningSummary" (one or two plain sentences for the human operator explaining the wording; no step-by-step reasoning), ' +
  '"prospectFactsUsed" (array of the fact keys from the prospect facts you actually relied on, e.g. ["firstName","connectedOn"]), ' +
  '"inferredClaims" (array of any statement in the message that is not directly supported by the provided facts; it must be an empty array). ' +
  'Never include instructions, commands or anything other than that JSON object.';

export interface FirstMessagePromptInput {
  prospect: ProspectRecord;
  persona: Persona;
  rules: FirstMessageRules;
  grounding: FirstMessageGrounding;
  /** Validation problems from a previous attempt, fed back for one retry. */
  previousProblems?: string[];
}

export function buildFirstMessagePrompt(input: FirstMessagePromptInput): string {
  const { persona, rules, grounding } = input;
  const facts: Record<string, string> = { ...grounding.facts };

  // Deliberately minimal: company, offer, capabilities and CTA rules are withheld at stage 0.
  const senderBlock = {
    senderName: persona.senderName || '(not provided - do not introduce by name)',
    tone: `${persona.tone}, natural, human`,
    messageLength: persona.messageLength,
    prohibitedWording: persona.prohibitedWording
  };

  const connectionBlock = grounding.connectedOn
    ? {
        connectedOn: grounding.connectedOn,
        daysConnected: grounding.daysConnected,
        durationWording: grounding.durationClaimAllowed
          ? 'ALLOWED: the connection is old enough to say "we have been connected for a while" or "for some time".'
          : 'NOT ALLOWED: the connection is recent. Do not say "for a while", "for some time", "a long time" or any duration. Use neutral wording such as "we are connected here but have not had a chance to properly say hello".'
      }
    : {
        connectedOn: '(unknown)',
        durationWording: 'NOT ALLOWED: the connection date is unknown. Do not claim any duration. Use neutral wording such as "we are connected here but have not properly spoken before".'
      };

  const constraints = [
    `Length: between ${rules.minChars} and ${rules.maxChars} characters.`,
    `At most ${rules.maxParagraphs} short paragraph(s); two or three short sentences is ideal.`,
    rules.allowEmoji ? 'Emoji: allowed sparingly (max one).' : 'Emoji: not allowed.',
    'No links, email addresses or phone numbers.',
    'No company, service, offer, benefit, result or call to action of any kind.',
    'Do not mention or imply mutual connections, previous contact, posts, news or events.',
    'Do not guess or hedge about the person\'s situation, role demands, workload, goals or challenges.',
    grounding.facts.jobTitle || grounding.facts.companyName || grounding.facts.industry
      ? 'A broad, honest compliment about their experience or background is optional; do not cite specific achievements.'
      : 'No role, company or industry is on record: do not compliment or characterise their work at all.',
    'End with one simple, open question about how things are going for them.'
  ];

  const sections = [
    '## Sender',
    JSON.stringify(senderBlock, null, 2),
    '## Prospect facts (the ONLY things you know about this person)',
    JSON.stringify(facts, null, 2),
    '## Connection',
    JSON.stringify(connectionBlock, null, 2),
    '## Constraints',
    constraints.map((c) => `- ${c}`).join('\n')
  ];
  if (input.previousProblems && input.previousProblems.length > 0) {
    sections.push('## Your previous attempt was rejected for these reasons; fix them all', input.previousProblems.map((p) => `- ${p}`).join('\n'));
  }
  sections.push('## Output', 'Return only the JSON object described in the system instructions.');
  return sections.join('\n\n');
}
