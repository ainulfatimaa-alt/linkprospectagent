import { describe, expect, it } from 'vitest';
import { classifyInbound } from '../src/core/replies/reply-intent';
import { decideProposal, isMeaningfulReply, isMeetingRequest } from '../src/core/meetings/meeting-intent';

/** Meeting-interest detection on natural LinkedIn replies (context-aware, never single keywords). */
const propose = (text: string, meaningfulReplies = 1): boolean =>
  decideProposal({ text, intent: classifyInbound(text).intent, trigger: 'intent', meaningfulReplies, doNotContact: false, recentlyDeclined: false, autoBlocked: false }).propose;

describe('meeting interest detection', () => {
  const POSITIVE = [
    "Let's schedule a call.",
    'Can we discuss this?',
    "I'd be happy to meet.",
    'Please share your availability.',
    "Let's connect next week.",
    'Can we arrange a quick meeting?',
    'Send me a calendar invite.',
    "I'm interested in discussing a partnership.",
    'Happy to have a chat about it',
    'Could we speak sometime this week?',
    'When suits you for a quick conversation?',
    "Sure, let's talk",
    'Ping me a time that works',
    'Would love to hop on a quick zoom',
    'Are you free on Thursday?'
  ];
  const NEGATIVE = [
    'Nice to meet you too!',
    'Great to meet you, thanks for connecting',
    'Thanks for connecting',
    'Interesting',
    'Let me think about it',
    'My schedule is crazy this month, not now',
    'Happy new year!',
    "I'll call it a day, cheers",
    'Congrats on the new role',
    'Thanks, appreciate it',
    'We already have a provider for that',
    'Sounds good',
    "Can't meet, sorry - not interested",
    'Please stop messaging me'
  ];
  it.each(POSITIVE)('proposes on: %s', (t) => expect(propose(t)).toBe(true));
  it.each(NEGATIVE)('does not propose on: %s', (t) => expect(propose(t)).toBe(false));

  it('pleasantries are not meaningful replies and not meeting requests', () => {
    expect(isMeetingRequest('Nice to meet you too!')).toBe(false);
    expect(isMeaningfulReply('Nice to meet you too!', 'MEETING_INTEREST')).toBe(false);
    expect(isMeetingRequest('Nice to meet you! Can we set up a call next week?')).toBe(true);
  });

  it('an engaged second reply still qualifies under the intent trigger (unchanged behaviour)', () => {
    expect(propose('Thanks Sam, tell me more about how this works for agencies', 2)).toBe(true);
  });
});
