import { describe, expect, it } from 'vitest';
import {
  attributeThreadMessages,
  nameFromTitle,
  selectMessageControl,
  verifyProfileIdentity,
  type MessageControlCandidate,
  type RawThreadEvent
} from '../src/core/linkedin/linkedin-dom';

const ALEX = { expectedFullName: 'Alex Morgan', expectedFirstName: 'Alex' };
const NOW = new Date('2026-09-14T10:00:00.000Z');
const TZ = 'Asia/Dubai'; // the browser zone reported by the live session (UTC+4)

describe('verifyProfileIdentity (2026 profile page: name in main h2, title cross-check, slug)', () => {
  const base = { headingName: 'Alex Morgan', title: 'Alex Morgan | LinkedIn', currentUrl: 'https://www.linkedin.com/in/alex-morgan-test-123/', expectedSlug: 'alex-morgan-test-123', ...ALEX };

  it('verifies when heading, title and slug agree (synthetic page shaped like the live 2026 profile)', () => {
    const r = verifyProfileIdentity(base);
    expect(r.ok).toBe(true);
    expect(r.reason).toMatch(/Heading, title and URL slug agree/);
  });

  it('accepts suffixes/pronouns in the heading and a title without a name', () => {
    expect(verifyProfileIdentity({ ...base, headingName: 'Alex Morgan (He/Him)' }).ok).toBe(true);
    expect(verifyProfileIdentity({ ...base, title: '(3) LinkedIn' }).ok).toBe(true);
    expect(verifyProfileIdentity({ ...base, title: '' }).reason).toMatch(/title carried no name/);
  });

  it('rejects a slug mismatch even when the names agree', () => {
    const r = verifyProfileIdentity({ ...base, currentUrl: 'https://www.linkedin.com/in/someone-else/' });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/different profile URL/);
  });

  it('rejects a heading/title disagreement (title names someone else)', () => {
    const r = verifyProfileIdentity({ ...base, title: 'Jane Doe | LinkedIn' });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/page title/);
  });

  it('never accepts a first-name-only match', () => {
    expect(verifyProfileIdentity({ ...base, headingName: 'Alex' }).ok).toBe(false);
    expect(verifyProfileIdentity({ ...base, headingName: 'Alex Smith' }).ok).toBe(false);
    expect(verifyProfileIdentity({ ...base, headingName: 'Alex Morgan', title: 'Alex | LinkedIn' }).ok).toBe(false);
  });

  it('reports a missing heading as not found', () => {
    expect(verifyProfileIdentity({ ...base, headingName: null }).reason).toMatch(/did not show a member name/);
  });

  it('nameFromTitle', () => {
    expect(nameFromTitle('Alex Morgan | LinkedIn')).toBe('Alex Morgan');
    expect(nameFromTitle('(2) Alex Morgan | LinkedIn')).toBe('Alex Morgan');
    expect(nameFromTitle('Feed | LinkedIn')).toBe('Feed');
    expect(nameFromTitle('')).toBeNull();
  });
});

describe('selectMessageControl (exact-text "Message" in main, scoped to the top card)', () => {
  /** Candidates shaped like a live 2026 profile page: the top-card anchor (no aria-label) plus the "More profiles for you" rail. */
  const real: MessageControlCandidate[] = [
    { text: 'Message', ariaLabel: null, href: '/messaging/compose/?profileUrn=urn%3Ali%3Afsd_profile%3AACoAA_TEST_CONTACT&recipient=ACoAA_TEST_CONTACT&screenContext=NON_SELF_PROFILE_VIEW&interop=msgOverlay', offsetFromHeading: 109 },
    { text: 'Message', ariaLabel: 'Message Sample Corp', href: '/messaging/compose/?profileUrn=x&interop=msgOverlay', offsetFromHeading: 250 },
    { text: 'Message', ariaLabel: 'Message Casey Rail', href: '/messaging/compose/?profileUrn=y&interop=msgOverlay', offsetFromHeading: 517 }
  ];

  it('picks the top-card control and ignores rail controls addressed to other people', () => {
    expect(selectMessageControl(real, ALEX.expectedFullName, ALEX.expectedFirstName)).toBe(0);
    expect(selectMessageControl(real.slice(1), ALEX.expectedFullName, ALEX.expectedFirstName)).toBeNull();
  });

  it('accepts an <a> with no href and no aria-label (pre-hydration markup) and a legacy aria-labelled button naming the member', () => {
    expect(selectMessageControl([{ text: 'Message', ariaLabel: null, href: null, offsetFromHeading: 100 }], ALEX.expectedFullName, ALEX.expectedFirstName)).toBe(0);
    expect(selectMessageControl([{ text: 'Message', ariaLabel: 'Message Alex Morgan', href: null, offsetFromHeading: 90 }], ALEX.expectedFullName, ALEX.expectedFirstName)).toBe(0);
  });

  it('requires exact text - "Messages", "Send message" or "Message Jane" text never match', () => {
    const c: MessageControlCandidate[] = [
      { text: 'Messages', ariaLabel: null, href: null, offsetFromHeading: 50 },
      { text: 'Send message', ariaLabel: null, href: null, offsetFromHeading: 60 },
      { text: 'Message Jane', ariaLabel: null, href: null, offsetFromHeading: 70 }
    ];
    expect(selectMessageControl(c, ALEX.expectedFullName, ALEX.expectedFirstName)).toBeNull();
  });

  it('rejects controls above the name heading or with a non-messaging href', () => {
    expect(selectMessageControl([{ text: 'Message', ariaLabel: null, href: null, offsetFromHeading: -300 }], ALEX.expectedFullName, ALEX.expectedFirstName)).toBeNull();
    expect(selectMessageControl([{ text: 'Message', ariaLabel: null, href: '/premium/upsell', offsetFromHeading: 100 }], ALEX.expectedFullName, ALEX.expectedFirstName)).toBeNull();
  });
});

describe('attributeThreadMessages - thread markup shaped like the live 2026 overlay (synthetic fixture)', () => {
  /** Same shape the live thread exposed: legacy msg-s-* events, URN-style sender links, uppercase date headings, no datetime attributes. */
  const OWNER = 'https://www.linkedin.com/in/ACoAA_TEST_OWNER';
  const CONTACT = 'https://www.linkedin.com/in/ACoAA_TEST_CONTACT';
  const raw: RawThreadEvent[] = [
    { senderName: 'Sam Owner', senderHref: OWNER, dateText: 'AUG 12', timeText: '2:15 AM', datetime: null, text: 'Hi Jordan, synthetic first message from the owner account.' },
    { senderName: 'Jordan Lee', senderHref: CONTACT, dateText: 'SEP 5', timeText: '9:20 PM', datetime: null, text: 'Hi Sam, synthetic reply from the contact.' }
  ];
  const target = { expectedFullName: 'Jordan Lee', expectedFirstName: 'Jordan', slug: 'jordan-lee-test-456', contactHrefs: [CONTACT] };

  it('attributes outbound/inbound by the header participant href (URN) and converts the uppercase headings from the display timezone (Dubai, UTC+4) to UTC', () => {
    expect(attributeThreadMessages(raw, target, NOW, TZ)).toEqual([
      { direction: 'outbound', text: raw[0].text, sentAt: '2026-08-11T22:15:00.000Z', timing: { rawDateText: 'AUG 12', rawTimeText: '2:15 AM', rawDatetime: null, displayTimeZone: TZ, source: 'display' } },
      { direction: 'inbound', text: raw[1].text, sentAt: '2026-09-05T17:20:00.000Z', timing: { rawDateText: 'SEP 5', rawTimeText: '9:20 PM', rawDatetime: null, displayTimeZone: TZ, source: 'display' } }
    ]);
  });

  it('the same thread displayed in Asia/Karachi (UTC+5) yields instants one hour earlier; the raw text is preserved unchanged', () => {
    const out = attributeThreadMessages(raw, target, NOW, 'Asia/Karachi');
    expect(out.map((m) => m.sentAt)).toEqual(['2026-08-11T21:15:00.000Z', '2026-09-05T16:20:00.000Z']);
    expect(out.map((m) => [m.timing.rawDateText, m.timing.rawTimeText, m.timing.displayTimeZone])).toEqual([['AUG 12', '2:15 AM', 'Asia/Karachi'], ['SEP 5', '9:20 PM', 'Asia/Karachi']]);
  });

  it('with no known display timezone the displayed text is kept but no instant is invented (timing uncertain, still INBOUND_REPLY)', async () => {
    const out = attributeThreadMessages(raw, target, NOW, null);
    expect(out.map((m) => m.sentAt)).toEqual([null, null]);
    expect(out.map((m) => m.timing)).toEqual([
      { rawDateText: 'AUG 12', rawTimeText: '2:15 AM', rawDatetime: null, displayTimeZone: null, source: 'none' },
      { rawDateText: 'SEP 5', rawTimeText: '9:20 PM', rawDatetime: null, displayTimeZone: null, source: 'none' }
    ]);
    const { classifyConversation } = await import('../src/core/connections/conversation-classifier');
    const c = classifyConversation({ messages: out, now: NOW, activeWindowHours: 72, manualDoNotContact: false });
    expect(c.state).toBe('INBOUND_REPLY');
    expect(c.timingUncertain).toBe(true);
    expect(c.lastInboundAt).toBeNull();
  });

  it('still attributes correctly when the header href is unknown: a URN link plus a matching name identifies the contact', () => {
    const out = attributeThreadMessages(raw, { ...target, contactHrefs: [] }, NOW, TZ);
    expect(out.map((m) => m.direction)).toEqual(['outbound', 'inbound']);
  });

  it('classifies the thread as INBOUND_REPLY (contact replied ~9 days ago, unanswered) with corrected UTC instants; stage stays 1', async () => {
    const { classifyConversation } = await import('../src/core/connections/conversation-classifier');
    const msgs = attributeThreadMessages(raw, target, NOW, TZ);
    const c = classifyConversation({ messages: msgs, now: NOW, activeWindowHours: 72, manualDoNotContact: false });
    expect(c.state).toBe('INBOUND_REPLY');
    expect(c.stage).toBe(1);
    expect(c.timingUncertain).toBe(false);
    expect(c.lastInboundAt).toBe('2026-09-05T17:20:00.000Z');
    expect(c.lastOutboundAt).toBe('2026-08-11T22:15:00.000Z');
  });

  it('the ACTIVE_CONVERSATION window is judged on the corrected UTC instant, not the displayed wall-clock read as UTC', async () => {
    const { classifyConversation } = await import('../src/core/connections/conversation-classifier');
    // Displayed "Today 5:00 AM" in Dubai = 01:00Z. At 12:00Z that is 11 h ago; had it been read as UTC it would be 7 h ago. Both inside 72 h,
    // so pick a window where the 4 h offset flips the answer: a reply displayed 73 h ago Dubai-time (= 77 h ago in UTC terms if misread).
    const now = new Date('2026-09-14T12:00:00.000Z');
    const events: RawThreadEvent[] = [
      { senderName: 'Sam Owner', senderHref: OWNER, dateText: 'Sep 10', timeText: '3:00 PM', datetime: null, text: 'ping' },
      { senderName: 'Jordan Lee', senderHref: CONTACT, dateText: 'Sep 11', timeText: '3:30 PM', datetime: null, text: 'pong' }
    ];
    // Sep 11 3:30 PM Dubai = 11:30Z -> 72.5 h before now -> outside the 72 h window -> INBOUND_REPLY.
    const dubai = classifyConversation({ messages: attributeThreadMessages(events, target, now, TZ), now, activeWindowHours: 72, manualDoNotContact: false });
    expect(dubai.state).toBe('INBOUND_REPLY');
    // The same text displayed in Asia/Karachi = 10:30Z -> 73.5 h -> also outside; and in Europe/London (BST) = 14:30Z -> 69.5 h -> ACTIVE.
    const london = classifyConversation({ messages: attributeThreadMessages(events, target, now, 'Europe/London'), now, activeWindowHours: 72, manualDoNotContact: false });
    expect(london.state).toBe('ACTIVE_CONVERSATION');
  });
});

describe('attributeThreadMessages (overlay thread events)', () => {
  const target = { ...ALEX, slug: 'alex-morgan-test-123' };

  it('attributes by sender profile slug first, then by name; consecutive events inherit the sender', () => {
    const raw: RawThreadEvent[] = [
      { senderName: 'Alex Morgan', senderHref: '/in/alex-morgan-test-123/', dateText: 'Today', timeText: '10:32 AM', datetime: null, text: 'Hi there' },
      { senderName: null, senderHref: null, dateText: null, timeText: null, datetime: null, text: 'Second line from Alex' },
      { senderName: 'Sam Owner', senderHref: '/in/sam-owner-test-789/', dateText: null, timeText: '10:40 AM', datetime: null, text: 'Thanks Alex' }
    ];
    expect(attributeThreadMessages(raw, target, NOW, TZ).map((m) => [m.direction, m.sentAt])).toEqual([
      ['inbound', '2026-09-14T06:32:00.000Z'],
      ['inbound', null],
      ['outbound', '2026-09-14T06:40:00.000Z']
    ]);
  });

  it('a <time datetime> attribute is authoritative (no timezone conversion applied, even with no display timezone); ambiguous text stays null', () => {
    const raw: RawThreadEvent[] = [
      { senderName: 'Alex Morgan', senderHref: null, dateText: 'Monday', timeText: '9:00 AM', datetime: '2026-09-07T09:00:00.000Z', text: 'a' },
      { senderName: 'Alex Morgan', senderHref: null, dateText: 'Monday', timeText: '9:05 AM', datetime: null, text: 'b' },
      { senderName: 'Alex Morgan', senderHref: null, dateText: null, timeText: 'a while ago', datetime: 'not-a-date', text: 'c' },
      { senderName: 'Alex Morgan', senderHref: null, dateText: 'Today', timeText: '9:00 AM', datetime: '2026-09-07T09:00:00+04:00', text: 'd' }
    ];
    const withTz = attributeThreadMessages(raw, target, NOW, TZ);
    expect(withTz.map((m) => m.sentAt)).toEqual(['2026-09-07T09:00:00.000Z', null, null, '2026-09-07T05:00:00.000Z']);
    expect(withTz.map((m) => m.timing.source)).toEqual(['datetime', 'none', 'none', 'datetime']);
    expect(withTz[0].timing).toEqual({ rawDateText: 'Monday', rawTimeText: '9:00 AM', rawDatetime: '2026-09-07T09:00:00.000Z', displayTimeZone: TZ, source: 'datetime' });
    const noTz = attributeThreadMessages(raw, target, NOW, null);
    expect(noTz.map((m) => m.sentAt)).toEqual(['2026-09-07T09:00:00.000Z', null, null, '2026-09-07T05:00:00.000Z']);
  });

  it('an event whose sender cannot be determined gets direction null (-> UNCLEAR upstream)', () => {
    const raw: RawThreadEvent[] = [
      { senderName: null, senderHref: null, dateText: null, timeText: null, datetime: null, text: 'orphan' },
      { senderName: 'Sam Owner', senderHref: '/in/sam-owner-test-789/', dateText: null, timeText: null, datetime: null, text: 'ours' }
    ];
    const out = attributeThreadMessages(raw, target, NOW, TZ);
    expect(out[0].direction).toBeNull();
    expect(out[1].direction).toBe('outbound'); // the single non-contact identity in a 1:1 thread is us
  });

  it('two different non-contact senders (a group thread) make every non-contact event ambiguous', () => {
    const raw: RawThreadEvent[] = [
      { senderName: 'Alex Morgan', senderHref: '/in/alex-morgan-test-123/', dateText: null, timeText: null, datetime: null, text: 'hi' },
      { senderName: 'Sam Owner', senderHref: '/in/sam-owner-test-789/', dateText: null, timeText: null, datetime: null, text: 'hello' },
      { senderName: 'Some Third Person', senderHref: '/in/third-person/', dateText: null, timeText: null, datetime: null, text: 'me too' }
    ];
    expect(attributeThreadMessages(raw, target, NOW, TZ).map((m) => m.direction)).toEqual(['inbound', null, null]);
  });
});
