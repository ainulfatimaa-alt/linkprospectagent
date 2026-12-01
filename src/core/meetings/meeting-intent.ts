import type { ReplyIntent } from '../../shared/types/replies';
import type { MeetingProposalTrigger } from '../../shared/types/meetings';

/**
 * Whether a reply is the moment to offer a short call. Pure and rule-based,
 * like the reply routing it builds on (core/replies/reply-intent.ts): the
 * model never decides who gets a meeting proposal.
 */

/** The contact asked about availability / a call themselves. */
/**
 * Social pleasantries that contain meeting words but are not a request ("nice to meet you", "call it a day",
 * "so-called"). They are removed before any meeting pattern is matched, so a polite first reply is never read
 * as a meeting request.
 */
const SOCIAL_NOISE = /\b((it'?s |it was |was |so |very |really )?(nice|great|good|lovely|glad|pleased|pleasure|delighted|happy) (to |that we )?(meet(ing)?|e-?meet|connect(ing|ed)?|virtually meet) (you|u|ya)( too| as well| here| on linkedin)?|pleasure (meeting|connecting with) you|thanks? (you )?for (connecting|the connection|reaching out)|call(ed|ing)? it a day|so[- ]called|conference call(s)? (are|is) |calendar year|financial year)\b/g;

/** A refusal of a meeting (or of contact) anywhere in the reply. */
const NO_MEETING = /\b(not interested|no thanks|no thank you|not (right )?now|maybe later|no need|not a fit|not for us|i'?ll pass|we'?re (all )?(good|set|sorted)|don'?t (call|message|contact) me|unsubscribe|remove me|stop|(can'?t|cannot|won'?t|unable to|not able to|don'?t have time to) (meet|talk|speak|chat|do a call|join a call|take a call)|too busy|no time (for|to)|(my )?(schedule|calendar) is (full|packed|crazy|busy))\b/;

/**
 * An explicit meeting request, read in context (not single keywords):
 *  - a request verb + a meeting noun ("let's schedule a call", "can we arrange a quick meeting");
 *  - a modal / invitation + a talking verb ("can we discuss this?", "happy to meet", "let's connect next week",
 *    "could we speak sometime", "would love to hop on a zoom");
 *  - an availability ask ("share your availability", "when suits you", "ping me a time that works",
 *    "send me a calendar invite").
 */
const MEETING_ASK: RegExp[] = [
  /\b(schedule|arrange|set ?up|book|organi[sz]e|plan|fix|have|do|jump on|hop on|get on)\b[^.?!]{0,25}\b(call|calls|meeting|meet[- ]?up|chat|catch[- ]?up|conversation|discussion|demo|session|zoom|teams( call)?|google meet|video call|phone call|time|slot|intro)\b/,
  /\b(can|could|shall|should|may|let'?s|let us|happy to|glad to|love to|keen to|like to|want to|open to|available to|free to|wanna|we must|we should)\b[^.?!]{0,20}\b(meet|speak|talk|discuss|chat|connect|catch up|hop on|jump on|get together|sync)\b/,
  /\b(your|share|send( me)?|what('?s| is| are)) [^.?!]{0,12}\b(availability|available (times|slots|dates)|free (times|slots))\b/,
  /\b(what|which) (time|times|day|days|date|slot)s?\b[^.?!]{0,25}\b(work|suit|good|convenient|free|available)/,
  /\bwhen (are|would|is|will|do|does|suits|works)\b[^.?!]{0,30}\b(free|available|good|convenient|suit|work|call|meet|talk|chat|speak|conversation)/,
  /\bwhen suits\b|\b(a|any) time that (works|suits)\b|\b(ping|send|suggest|propose|give) (me |us )?(a |some )?(time|times|slot|slots)\b/,
  /\b(calendar|meeting|zoom|teams) (invite|invitation|link)\b|\bsend (me |us )?(an |a )?invite\b/,
  /\b(are|r) you (free|available)\b/
];

/** Pleasantries removed; lower-case, NFKC. */
export function meetingText(text: string): string {
  return text.toLowerCase().normalize('NFKC').replace(/[‘’]/g, "'").replace(SOCIAL_NOISE, ' ');
}

/** True when the reply explicitly asks for (or agrees to arrange) a call / meeting, read in context. */
export function isMeetingRequest(text: string): boolean {
  const t = meetingText(text);
  if (NO_MEETING.test(t)) return false;
  return MEETING_ASK.some((re) => re.test(t));
}

/** True when the reply turns a meeting down (or asks not to be contacted). */
export function declinesMeeting(text: string): boolean {
  return NO_MEETING.test(meetingText(text));
}

/** True when nothing is left once pleasantries are removed ("Nice to meet you too!"). */
export function isOnlyPleasantry(text: string): boolean {
  return meetingText(text).split(/[^\p{L}\p{N}']+/u).filter((w) => w.length > 1 && !/^(too|thanks?|thank|you|u|cheers|all|best|regards|hi|hello|hey|as|well|and|same|here|likewise|the|for|on|linkedin)$/.test(w)).length === 0;
}

const BUSINESS_INTEREST = /\b(partner(ship)?s?|collaborat\w*|work together|working together|lead gen\w*|leads?|prospect(s|ing)?|database|decision[- ]makers?|outreach|your (services?|offer(ing)?|solution)|how (does|do) (it|this|you) work|what do you (do|offer)|tell me more|more (info|information|details)|interested|let'?s (talk|discuss|connect)|keen|would love to (know|learn|hear))\b/;

const MEANINGFUL_INTENTS: ReplyIntent[] = ['INTEREST', 'MEETING_INTEREST', 'QUESTION'];

/** A reply that actually says something (not "thanks", "ok", an emoji). */
export function isMeaningfulReply(text: string, intent: ReplyIntent | null): boolean {
  if (isOnlyPleasantry(text)) return false;
  if (intent && MEANINGFUL_INTENTS.includes(intent)) return true;
  const words = text.toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean);
  if (words.length < 4) return false;
  return !/^(hi|hello|hey|thanks?|thank you|ok|okay|noted|cheers|great|perfect|welcome|likewise)\b/i.test(text.trim()) || words.length >= 8;
}

export interface ProposalDecisionInput {
  text: string;
  intent: ReplyIntent;
  trigger: MeetingProposalTrigger;
  /** Meaningful replies from the contact so far, including this one. */
  meaningfulReplies: number;
  doNotContact: boolean;
  /** The contact declined a meeting (or the operator withdrew a proposal) recently. */
  recentlyDeclined: boolean;
  autoBlocked: boolean;
}

export type ProposalDecision = { propose: true; reason: string; explicit: boolean } | { propose: false; reason: string };

export function decideProposal(input: ProposalDecisionInput): ProposalDecision {
  const text = meetingText(input.text);
  if (input.doNotContact) return { propose: false, reason: 'The contact is marked do-not-contact.' };
  if (input.intent === 'OPT_OUT' || input.intent === 'OPT_OUT_AMBIGUOUS') return { propose: false, reason: 'The reply is (or may be) a refusal.' };
  if (input.intent === 'SENSITIVE') return { propose: false, reason: 'The reply touches a sensitive topic; a person answers it.' };
  if (NO_MEETING.test(text)) return { propose: false, reason: 'The reply declines.' };
  if (input.autoBlocked) return { propose: false, reason: 'An earlier proposal was withdrawn by the operator.' };
  if (input.recentlyDeclined) return { propose: false, reason: 'The contact declined a meeting recently.' };

  // The contact's own words decide: the general reply classifier's MEETING_INTEREST label alone is not enough
  // ("Nice to meet you too!" is labelled MEETING_INTEREST but is a pleasantry, not a request).
  if (isMeetingRequest(input.text)) return { propose: true, reason: 'The contact asked for a call / meeting or about availability.', explicit: true };
  if (isOnlyPleasantry(input.text)) return { propose: false, reason: 'A pleasantry, not a sign of interest.' };

  const interested = MEANINGFUL_INTENTS.includes(input.intent) || input.intent === 'NEEDS_UNSUPPORTED_FACT';
  const business = BUSINESS_INTEREST.test(text);
  switch (input.trigger) {
    case 'first_reply':
      if (interested && input.meaningfulReplies >= 1) return { propose: true, reason: 'First meaningful reply (trigger: after the first reply).', explicit: false };
      return { propose: false, reason: 'The reply is not a meaningful sign of interest.' };
    case 'second_reply':
      if (interested && input.meaningfulReplies >= 2) return { propose: true, reason: 'Second meaningful reply (trigger: after the second reply).', explicit: false };
      return { propose: false, reason: input.meaningfulReplies < 2 ? 'Waiting for the second meaningful reply.' : 'The reply is not a meaningful sign of interest.' };
    case 'intent':
    default:
      if (interested && business) return { propose: true, reason: 'The contact showed interest in a partnership or the services.', explicit: false };
      if (interested && input.meaningfulReplies >= 2) return { propose: true, reason: 'Second meaningful reply in an engaged conversation.', explicit: false };
      return { propose: false, reason: 'No clear meeting interest yet.' };
  }
}
