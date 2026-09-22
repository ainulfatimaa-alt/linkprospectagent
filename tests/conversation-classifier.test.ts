import { describe, expect, it } from 'vitest';
import { classifyConversation, detectOptOut, summariseThread, type ObservedMessage } from '../src/core/connections/conversation-classifier';
import { evaluateFollowUp, type FollowUpPolicyInput } from '../src/core/followups/followup-policy';
import { parseLinkedInThreadDate } from '../src/core/linkedin/linkedin-dom';
import { companyFromHeadline } from '../src/core/connections/connection-sync.service';

const NOW = new Date('2026-09-14T08:00:00.000Z');
const ago = (hours: number): string => new Date(NOW.getTime() - hours * 3_600_000).toISOString();
const out = (text: string, hours: number): ObservedMessage => ({ direction: 'outbound', text, sentAt: ago(hours) });
const inb = (text: string, hours: number): ObservedMessage => ({ direction: 'inbound', text, sentAt: ago(hours) });
const classify = (messages: ObservedMessage[], extra: Partial<Parameters<typeof classifyConversation>[0]> = {}) =>
  classifyConversation({ messages, now: NOW, activeWindowHours: 72, manualDoNotContact: false, ...extra });

describe('conversation classifier', () => {
  it('NEVER_CONTACTED: empty thread', () => {
    const c = classify([]);
    expect(c.state).toBe('NEVER_CONTACTED');
    expect(c.nextAction).toBe('first_message');
    expect(c.stage).toBe(0);
  });

  it('OUTBOUND_NO_REPLY: only our messages; stage = outbound count', () => {
    const c = classify([out('Hi Jane, quick intro.', 200), out('Any thoughts?', 100)]);
    expect(c.state).toBe('OUTBOUND_NO_REPLY');
    expect(c.nextAction).toBe('followup_candidate');
    expect(c.stage).toBe(2);
    expect(c.lastOutboundText).toBe('Any thoughts?');
    expect(c.lastInboundAt).toBeNull();
  });

  it('OUTBOUND_NO_REPLY: they replied earlier, we answered, then silence beyond the active window', () => {
    const c = classify([out('Hi', 500), inb('Hello, tell me more', 400), out('Sure, here is more', 300)]);
    expect(c.state).toBe('OUTBOUND_NO_REPLY');
    expect(c.stage).toBe(2);
    expect(c.reason).toMatch(/replied earlier/);
  });

  it('INBOUND_REPLY: contact replied (outside the active window) and is unanswered', () => {
    const c = classify([out('Hi', 300), inb('Interesting, send details', 100)]);
    expect(c.state).toBe('INBOUND_REPLY');
    expect(c.nextAction).toBe('reply_candidate');
  });

  it('INBOUND_REPLY: contact messaged first and was never answered', () => {
    const c = classify([inb('Hey, are you still at Acme?', 400)]);
    expect(c.state).toBe('INBOUND_REPLY');
    expect(c.stage).toBe(0);
  });

  it('ACTIVE_CONVERSATION: recent reply inside the window, regardless of who spoke last', () => {
    expect(classify([out('Hi', 50), inb('Hi back', 10)]).state).toBe('ACTIVE_CONVERSATION');
    expect(classify([out('Hi', 50), inb('Hi back', 10), out('Great', 5)]).state).toBe('ACTIVE_CONVERSATION');
    expect(classify([out('Hi', 50), inb('Hi back', 10)]).nextAction).toBe('conversation_candidate');
    expect(classify([out('Hi', 150), inb('Hi back', 100)], { activeWindowHours: 24 }).state).toBe('INBOUND_REPLY');
    expect(classify([out('Hi', 50), inb('Hi back', 100)], { activeWindowHours: 24 }).state).toBe('OUTBOUND_NO_REPLY');
  });

  it('OPTED_OUT: explicit opt-out text from the contact wins over everything', () => {
    for (const text of ['Not interested, thanks.', 'Please stop messaging me', 'do not contact me again', 'No thanks', 'Unsubscribe', "We're all set here"]) {
      const c = classify([out('Hi', 200), inb(text, 100), out('Sure, no problem', 50)]);
      expect(c.state, text).toBe('OPTED_OUT');
      expect(c.nextAction).toBe('do_not_contact');
    }
    // Our own message saying "not interested" must not opt the contact out.
    expect(classify([out("If you're not interested, no worries.", 100)]).state).toBe('OUTBOUND_NO_REPLY');
  });

  it('OPTED_OUT: manual do-not-contact', () => {
    expect(classify([], { manualDoNotContact: true }).state).toBe('OPTED_OUT');
  });

  it('UNCLEAR: unattributable messages or unreadable history', () => {
    const c = classify([out('Hi', 100), { direction: null, text: 'Who wrote this?', sentAt: ago(50) }]);
    expect(c.state).toBe('UNCLEAR');
    expect(c.nextAction).toBe('manual_review');
    expect(classify([], { historyUnavailable: true }).state).toBe('UNCLEAR');
  });

  it('missing timestamps are flagged, never guessed', () => {
    const c = classify([{ direction: 'outbound', text: 'Hi', sentAt: null }]);
    expect(c.state).toBe('OUTBOUND_NO_REPLY');
    expect(c.timingUncertain).toBe(true);
    expect(c.lastOutboundAt).toBeNull();
  });

  it('detectOptOut + summariseThread helpers', () => {
    expect(detectOptOut('Thanks but not interested right now')).toMatch(/not interested/);
    expect(detectOptOut('Sounds interesting, tell me more')).toBeNull();
    const s = summariseThread([out('Hello there', 10), inb('Hi!', 5)]);
    expect(s).toContain('Sender: Hello there');
    expect(s).toContain('Contact: Hi!');
  });
});

describe('LinkedIn thread date parsing (displayed wall-clock text interpreted in the browser timezone; never guesses)', () => {
  const now = new Date('2026-09-14T10:00:00.000Z'); // 14:00 in Dubai, 15:00 in Karachi
  const DUBAI = 'Asia/Dubai';
  const KARACHI = 'Asia/Karachi';

  it('converts Asia/Dubai (UTC+4) wall-clock readings to UTC', () => {
    expect(parseLinkedInThreadDate('Today', '10:32 AM', now, DUBAI)).toBe('2026-09-14T06:32:00.000Z');
    expect(parseLinkedInThreadDate('Yesterday', '3:05 PM', now, DUBAI)).toBe('2026-09-13T11:05:00.000Z');
    expect(parseLinkedInThreadDate('Jul 12', '9:00 AM', now, DUBAI)).toBe('2026-07-12T05:00:00.000Z');
    expect(parseLinkedInThreadDate('Mar 3, 2025', null, now, DUBAI)).toBe('2025-03-03T08:00:00.000Z'); // no time -> local noon
  });

  it('converts Asia/Karachi (UTC+5) wall-clock readings to UTC', () => {
    expect(parseLinkedInThreadDate('Today', '10:32 AM', now, KARACHI)).toBe('2026-09-14T05:32:00.000Z');
    expect(parseLinkedInThreadDate('AUG 11', '1:46 AM', now, KARACHI)).toBe('2026-08-10T20:46:00.000Z');
  });

  it('converts live-style uppercase headings (no year, no datetime) in Asia/Dubai', () => {
    expect(parseLinkedInThreadDate('AUG 11', '1:46 AM', now, DUBAI)).toBe('2026-08-10T21:46:00.000Z');
    expect(parseLinkedInThreadDate('SEP 6', '10:45 PM', now, DUBAI)).toBe('2026-09-06T18:45:00.000Z');
  });

  it('handles AM/PM edge cases (12 AM = midnight, 12 PM = noon, 24h text)', () => {
    expect(parseLinkedInThreadDate('Today', '12:00 AM', now, DUBAI)).toBe('2026-09-13T20:00:00.000Z');
    expect(parseLinkedInThreadDate('Today', '12:30 PM', now, DUBAI)).toBe('2026-09-14T08:30:00.000Z');
    expect(parseLinkedInThreadDate('Today', '11:59 PM', now, DUBAI)).toBe('2026-09-14T19:59:00.000Z');
    expect(parseLinkedInThreadDate('Today', '23:15', now, DUBAI)).toBe('2026-09-14T19:15:00.000Z');
    expect(parseLinkedInThreadDate('Today', '25:00', now, DUBAI)).toBeNull();
  });

  it('rolls a month/day without a year to the previous year when it lies in the future, judged in the display timezone', () => {
    // 2027-01-01T01:00Z is still 31 Dec 2026 in America/Los_Angeles but already 1 Jan 2027 in Dubai.
    const newYear = new Date('2027-01-01T01:00:00.000Z');
    expect(parseLinkedInThreadDate('Dec 31', '11:30 PM', newYear, DUBAI)).toBe('2026-12-31T19:30:00.000Z'); // last year
    expect(parseLinkedInThreadDate('Jan 1', '12:10 AM', newYear, DUBAI)).toBe('2026-12-31T20:10:00.000Z'); // today (2027) in Dubai
    expect(parseLinkedInThreadDate('Jan 1', '12:10 AM', newYear, 'America/Los_Angeles')).toBe('2026-01-01T08:10:00.000Z'); // still 2026 there -> Jan 1 2026
    expect(parseLinkedInThreadDate('Dec 20', null, now, DUBAI)).toBe('2025-12-20T08:00:00.000Z');
    expect(parseLinkedInThreadDate('Sep 14', '9:00 AM', now, DUBAI)).toBe('2026-09-14T05:00:00.000Z'); // today itself is not "future"
    // Date-boundary case: 20:30Z on 13 Sep is already 14 Sep in Dubai, so "Sep 14" is today there, not next year.
    expect(parseLinkedInThreadDate('Sep 14', '12:15 AM', new Date('2026-09-13T20:30:00.000Z'), DUBAI)).toBe('2026-09-13T20:15:00.000Z');
  });

  it('never assumes UTC: without a confidently known display timezone the instant is null (timing uncertain)', () => {
    expect(parseLinkedInThreadDate('AUG 11', '1:46 AM', now, null)).toBeNull();
    expect(parseLinkedInThreadDate('AUG 11', '1:46 AM', now, '')).toBeNull();
    expect(parseLinkedInThreadDate('AUG 11', '1:46 AM', now, 'Mars/Olympus_Mons')).toBeNull();
  });

  it('returns null for malformed or ambiguous text', () => {
    expect(parseLinkedInThreadDate('Monday', '10:00 AM', now, DUBAI)).toBeNull();
    expect(parseLinkedInThreadDate('last week', null, now, DUBAI)).toBeNull();
    expect(parseLinkedInThreadDate(null, null, now, DUBAI)).toBeNull();
    expect(parseLinkedInThreadDate('Today', 'noon-ish', now, DUBAI)).toBeNull();
    expect(parseLinkedInThreadDate('Feb 30', '9:00 AM', now, DUBAI)).toBeNull();
    expect(parseLinkedInThreadDate('Feb 29', '9:00 AM', now, DUBAI)).toBeNull(); // 2026 is not a leap year
    expect(parseLinkedInThreadDate('13/09/2026', '9:00 AM', now, DUBAI)).toBeNull();
  });

  it('a zone with DST (Europe/London) converts with the offset in force on that date', () => {
    expect(parseLinkedInThreadDate('Jul 12', '9:00 AM', now, 'Europe/London')).toBe('2026-07-12T08:00:00.000Z'); // BST
    expect(parseLinkedInThreadDate('Jan 12', '9:00 AM', now, 'Europe/London')).toBe('2026-01-12T09:00:00.000Z'); // GMT
  });

  it('companyFromHeadline extracts only an explicit "at X"', () => {
    expect(companyFromHeadline('Head of Growth at Acme Fintech | Speaker')).toBe('Acme Fintech');
    expect(companyFromHeadline('Founder @ BuildCo')).toBe('BuildCo');
    expect(companyFromHeadline('Helping teams grow')).toBe('');
    expect(companyFromHeadline(null)).toBe('');
  });
});

describe('follow-up policy', () => {
  const base: FollowUpPolicyInput = {
    followUpEnabled: true,
    followUpRequireApproval: true,
    minimumHoursAfterOutbound: 72,
    maximumAttempts: 2,
    now: NOW,
    conversationState: 'OUTBOUND_NO_REPLY',
    doNotContact: false,
    requiresReview: false,
    lastOutboundAt: ago(100),
    lastInboundAt: null,
    sentFollowUps: 0,
    duplicateStageCandidate: false,
    uncertainPending: false,
    inboundMessageCount: 0,
    trigger: 'manual'
  };
  const run = (o: Partial<FollowUpPolicyInput>) => evaluateFollowUp({ ...base, ...o });

  it('eligible for a manual send when every rule passes', () => {
    const d = run({});
    expect(d.eligible).toBe(true);
    expect(d.status).toBe('CANDIDATE');
    expect(d.eligibleAt).toBe(ago(100 - 72));
  });

  const blocks: [string, Partial<FollowUpPolicyInput>, string, string][] = [
    ['do-not-contact', { doNotContact: true }, 'OPTED_OUT', 'DO_NOT_CONTACT'],
    ['opted out state', { conversationState: 'OPTED_OUT' }, 'OPTED_OUT', 'DO_NOT_CONTACT'],
    ['requires review', { requiresReview: true }, 'REQUIRES_REVIEW', 'REQUIRES_REVIEW'],
    ['unclear', { conversationState: 'UNCLEAR' }, 'REQUIRES_REVIEW', 'REQUIRES_REVIEW'],
    ['active conversation', { conversationState: 'ACTIVE_CONVERSATION' }, 'REQUIRES_REVIEW', 'ACTIVE_CONVERSATION'],
    ['inbound reply state', { conversationState: 'INBOUND_REPLY' }, 'REQUIRES_REVIEW', 'UNANSWERED_INBOUND'],
    ['unanswered inbound by timestamps', { lastInboundAt: ago(50) }, 'REQUIRES_REVIEW', 'UNANSWERED_INBOUND'],
    ['never contacted', { conversationState: 'NEVER_CONTACTED' }, 'SKIPPED', 'FOLLOWUP_NOT_ELIGIBLE'],
    ['uncertain pending', { uncertainPending: true }, 'REQUIRES_REVIEW', 'UNCERTAIN_PENDING_REVIEW'],
    ['disabled', { followUpEnabled: false }, 'SKIPPED', 'FOLLOWUP_DISABLED'],
    ['max attempts', { sentFollowUps: 2 }, 'SKIPPED', 'FOLLOWUP_MAX_ATTEMPTS'],
    ['duplicate stage candidate', { duplicateStageCandidate: true }, 'SKIPPED', 'FOLLOWUP_NOT_ELIGIBLE'],
    ['unknown last outbound time', { lastOutboundAt: null }, 'REQUIRES_REVIEW', 'FOLLOWUP_NOT_ELIGIBLE'],
    ['too soon', { lastOutboundAt: ago(10) }, 'NOT_YET_ELIGIBLE', 'FOLLOWUP_TOO_SOON'],
    ['scheduler never auto-sends while approval is required', { trigger: 'scheduler' }, 'CANDIDATE', 'FOLLOWUP_NOT_ELIGIBLE'],
    // The no-reply sequence is only for contacts who never replied: an old, answered inbound (our message is last,
    // timing and attempts all fine) still blocks, for the manual and the scheduler trigger alike.
    ['replied earlier, our outbound last (manual)', { inboundMessageCount: 1, lastInboundAt: ago(200) }, 'SKIPPED', 'PROSPECT_HAS_REPLIED'],
    ['replied earlier, our outbound last (scheduler, approval off)', { inboundMessageCount: 3, lastInboundAt: ago(200), trigger: 'scheduler', followUpRequireApproval: false }, 'SKIPPED', 'PROSPECT_HAS_REPLIED'],
    ['replied earlier without a recorded timestamp (untimed import)', { inboundMessageCount: 1, lastInboundAt: null }, 'SKIPPED', 'PROSPECT_HAS_REPLIED'],
    // Ordering: the more specific gates keep their own reason when they apply.
    ['unanswered inbound wins over the generic replied gate', { inboundMessageCount: 1, lastInboundAt: ago(50) }, 'REQUIRES_REVIEW', 'UNANSWERED_INBOUND'],
    ['opt-out wins over the generic replied gate', { inboundMessageCount: 1, doNotContact: true }, 'OPTED_OUT', 'DO_NOT_CONTACT']
  ];
  it('allows: the scheduler may send when approval is not required for the prospect (auto-send no-reply follow-ups)', () => {
    const d = run({ trigger: 'scheduler', followUpRequireApproval: false });
    expect(d.eligible).toBe(true);
    expect(d.status).toBe('CANDIDATE');
    expect(d.message).toMatch(/automatic follow-up/);
  });
  for (const [label, o, status, reason] of blocks) {
    it(`blocks: ${label}`, () => {
      const d = run(o);
      expect(d.eligible).toBe(false);
      expect(d.status).toBe(status);
      expect(d.reason).toBe(reason);
    });
  }

  it('too soon reports when it becomes eligible', () => {
    const d = run({ lastOutboundAt: ago(10) });
    expect(d.eligibleAt).toBe(new Date(NOW.getTime() + 62 * 3_600_000).toISOString());
  });
});
