import type { ReplyIntent } from '../../shared/types/replies';
import type { MeetingProposalTrigger } from '../../shared/types/meetings';

/**
 * Whether a reply is the moment to offer a short call. Pure and rule-based,
 * like the reply routing it builds on (core/replies/reply-intent.ts): the
 * model never decides who gets a meeting proposal.
 */

/** The contact asked about availability / a call themselves. */
const EXPLICIT_MEETING = /\b(call|meet|meeting|zoom|teams|google meet|catch up|jump on|hop on|schedule|book (a|some) (time|slot)|calendar|demo|chat (this|next) week|are you (free|available)|your availability|what times?|when (are|would) you (be )?(free|available)|set up a time|find a time)\b/;

/** Interest in what the client offers (partnerships, lead generation, prospect data, services). */
const BUSINESS_INTEREST = /\b(partner(ship)?s?|collaborat\w*|work together|working together|lead gen\w*|leads?|prospect(s|ing)?|data|database|decision[- ]makers?|outreach|your (services?|offer(ing)?|solution)|how (does|do) (it|this|you) work|what do you (do|offer)|tell me more|more (info|information|details)|interested|sounds (good|interesting|great)|let'?s (talk|discuss|connect)|keen|would love to (know|learn|hear))\b/;

/** Replies that say no, whatever else they contain. */
const NO_MEETING = /\b(not interested|no thanks|no thank you|not (right )?now|maybe later|no need|not a fit|not for us|i'?ll pass|we'?re (all )?(good|set|sorted)|don'?t (call|message|contact) me|unsubscribe|remove me|stop)\b/;

const MEANINGFUL_INTENTS: ReplyIntent[] = ['INTEREST', 'MEETING_INTEREST', 'QUESTION'];

/** A reply that actually says something (not "thanks", "ok", an emoji). */
export function isMeaningfulReply(text: string, intent: ReplyIntent | null): boolean {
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
  const text = input.text.toLowerCase().normalize('NFKC');
  if (input.doNotContact) return { propose: false, reason: 'The contact is marked do-not-contact.' };
  if (input.intent === 'OPT_OUT' || input.intent === 'OPT_OUT_AMBIGUOUS') return { propose: false, reason: 'The reply is (or may be) a refusal.' };
  if (input.intent === 'SENSITIVE') return { propose: false, reason: 'The reply touches a sensitive topic; a person answers it.' };
  if (NO_MEETING.test(text)) return { propose: false, reason: 'The reply declines.' };
  if (input.autoBlocked) return { propose: false, reason: 'An earlier proposal was withdrawn by the operator.' };
  if (input.recentlyDeclined) return { propose: false, reason: 'The contact declined a meeting recently.' };

  const explicit = input.intent === 'MEETING_INTEREST' || EXPLICIT_MEETING.test(text);
  if (explicit) return { propose: true, reason: 'The contact raised a call or asked about availability.', explicit: true };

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
