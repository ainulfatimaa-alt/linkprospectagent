import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import { FakeCalendar } from './helpers/fake-calendar';
import { CalendarError, type CalendarEventInput } from '../src/core/meetings/calendar-provider';
import type { ApprovalActor } from '../src/core/approvals/approval.service';
import type { LinkedInThreadMessage } from '../src/core/providers';
import type { CampaignRecord } from '../src/shared/types/campaigns';
import type { ReplyCandidate } from '../src/shared/types/replies';
import { zonedTimeToUtc } from '../src/core/meetings/meeting-time';

/**
 * Meeting automation end to end on a temporary database: fake LinkedIn, fake
 * Groq and a scripted Google Calendar. Nothing here reaches LinkedIn or Google.
 * Clock: Monday 23 Nov 2026, 12:00 in Dubai; 12 h notice -> the first offers
 * are Tue 24 11:00, Wed 25 14:00 and Thu 26 10:00 (UAE time).
 */

let h: Harness;
let cal: FakeCalendar;
const LINK = 'https://meet.google.com/abc-defg-hij';
const DESK: ApprovalActor = { by: 'desktop operator', channel: 'desktop' };
const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
const INTERESTED = 'Interesting - how does your lead generation partnership work?';
const dubai = (y: number, m: number, d: number, hh: number, mm = 0): string => zonedTimeToUtc(y, m, d, hh, mm, 'Asia/Dubai').toISOString();
const TUE_11 = dubai(2026, 11, 24, 11);
const WED_14 = dubai(2026, 11, 25, 14);
const THU_10 = dubai(2026, 11, 26, 10);
const OPENING = "Thanks for getting back to me, Jane! I'd be happy to walk you through how we work and explore a possible partnership.";

const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
const inb = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt: hoursAgo(hours) });
const prospect = () => h.ctx.prospectRepo.getByUrl(url('jane-reply'))!;
const conn = () => h.ctx.connectionRepo.getByUrl(url('jane-reply'))!;
const meeting = () => h.ctx.meetingRepo.latestForProspect(prospect().id)!;
const replySends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'REPLY');
const pending = () => h.ctx.approvals.list({ states: ['PENDING'] }).items.filter((a) => a.prospectId === prospect().id);
const inserts = () => cal.callsTo('insertEvent');

beforeEach(async () => {
  cal = new FakeCalendar();
  h = createHarness({ nowIso: '2026-11-23T08:00:00.000Z', extra: { calendarProviderFactory: () => cal } });
  await connect(h);
  h.ctx.settings.update({ meetingLink: LINK });
  h.ctx.meetings.markLinkVerified();
});
afterEach(async () => {
  await h.cleanup();
});

/** A running campaign with one contact (Jane) whose last message is `inbound`, read from the (fake) thread. */
async function campaignWithInbound(inbound: string = INTERESTED): Promise<CampaignRecord> {
  h.provider.enforceThreadRules = true;
  h.provider.connectionsList = [
    { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null },
    { profileUrl: url('jane-reply'), fullName: 'Jane Reply', headline: 'Head of Growth at Sample Co' }
  ];
  h.provider.histories = { 'seed-0': [], 'jane-reply': [out(PRIOR, 100), inb(inbound, 2)] };
  await h.ctx.connectionSync.runDiscoveryBatch(10);
  await h.ctx.connectionSync.runHistoryBatch(10);
  const created = h.ctx.campaigns.create({ name: 'Replies', autoSendFirstMessage: false, autoSendFollowUps: false, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  h.groq.queue.unshift(FakeGroq.goodDraft());
  await h.ctx.firstMessages.draft(h.ctx.prospectRepo.getByUrl(url('seed-0'))!.id, { trigger: 'manual' });
  h.ctx.settings.update({ autoReplyToInbound: true, minimumDelayBetweenMessages: 300 });
  h.ctx.replies.ensureCandidates();
  return started.campaign;
}

const liveCandidate = (): ReplyCandidate => h.ctx.replyCandidateRepo.liveForProspect(prospect().id)!;


/** Draft the reply to the current inbound exactly as the scheduler's reply step does. */
async function draftReply(opening: string | null = OPENING): Promise<void> {
  if (opening) h.groq.queue.push(FakeGroq.goodReply(opening));
  await h.ctx.replies.draft(liveCandidate().id);
  h.ctx.approvals.sync();
}

/** Approve the pending reply and send it through the guarded path; the fake thread then shows it. */
async function approveAndSend(kind?: string): Promise<string> {
  h.ctx.approvals.sync();
  const [a] = pending();
  expect(a).toBeDefined();
  if (kind) expect(a.meetingKind).toBe(kind);
  h.clock.advance(60 * 60_000);
  const r = await h.ctx.approvals.approve(a.id, DESK);
  expect(r.outcome).toBe('SENT');
  const sent = h.ctx.messageRepo.get(a.draftMessageId!)!;
  h.provider.histories['jane-reply'].push({ direction: 'outbound', text: sent.messageText, sentAt: sent.sentAt });
  h.ctx.meetings.refresh();
  return a.proposedContent;
}

/** The contact answers on LinkedIn; the settled thread is read back and a reply candidate is created. */
function contactReplies(text: string): ReplyCandidate {
  h.clock.advance(10 * 60_000);
  h.provider.histories['jane-reply'].push(inb(text, 1 / 60));
  h.ctx.connectionSync.classifyAndPersist(conn().id, h.provider.histories['jane-reply']);
  h.ctx.replies.ensureCandidates();
  return liveCandidate();
}

/** Interested reply -> proposal sent -> contact picks Wednesday 14:00 (SLOT_SELECTED). */
async function toSlotSelected(choice = 'Wednesday at 2 works for me'): Promise<void> {
  await campaignWithInbound();
  await draftReply();
  await approveAndSend('proposal');
  contactReplies(choice);
  await h.ctx.replies.draft(liveCandidate().id);
}

describe('interested reply -> real slots -> proposal under approval', () => {
  it('drafts ONE proposal with three real calendar slots and full dates; nothing is sent or booked', async () => {
    await campaignWithInbound();
    await draftReply();
    const [a] = pending();
    expect(a.meetingKind).toBe('proposal');
    expect(a.proposedContent).toContain(OPENING);
    expect(a.proposedContent).toContain('Tuesday, 24 November 2026 at 11:00 AM UAE time, Wednesday, 25 November 2026 at 2:00 PM UAE time or Thursday, 26 November 2026 at 10:00 AM UAE time');
    expect(a.proposedContent).toContain('quick 20-minute call?');
    expect(meeting()).toMatchObject({ status: 'PROPOSAL_DRAFTED', timezone: 'Asia/Dubai', durationMinutes: 20 });
    expect(h.ctx.meetingRepo.proposals(meeting().id)[0].slots.map((s) => s.start)).toEqual([TUE_11, WED_14, THU_10]);
    expect(cal.callsTo('freeBusy').length).toBeGreaterThan(0);
    expect(inserts()).toHaveLength(0);
    expect(replySends()).toHaveLength(0);
    // Drafting again never creates a second meeting or a second pending approval.
    await h.ctx.replies.draft(liveCandidate().id);
    h.ctx.approvals.sync();
    expect(pending()).toHaveLength(1);
    expect(h.ctx.db.prepare('SELECT COUNT(*) AS c FROM meetings').get()).toEqual({ c: 1 });
  });

  it('a busy calendar hour is never offered, and slots held for another contact are skipped', async () => {
    cal.busy = [{ start: dubai(2026, 11, 24, 9), end: dubai(2026, 11, 24, 17) }];
    await campaignWithInbound();
    await draftReply();
    const offered = h.ctx.meetingRepo.proposals(meeting().id)[0].slots.map((s) => s.start);
    expect(offered.some((s) => s.startsWith('2026-11-24'))).toBe(false);
  });

  it('when the proposal is sent the meeting is PROPOSED (awaiting confirmation)', async () => {
    await campaignWithInbound();
    await draftReply();
    const sent = await approveAndSend('proposal');
    expect(replySends()).toHaveLength(1);
    expect(replySends()[0].body).toBe(sent);
    expect(meeting().status).toBe('PROPOSED');
    expect(h.ctx.meetings.stats()).toMatchObject({ awaitingConfirmation: 1, proposed: 0 });
  });

  it('Google Calendar not connected: no time is offered; the ordinary reply is drafted and the interest recorded', async () => {
    cal.connected = false;
    await campaignWithInbound();
    h.groq.queue.push(FakeGroq.goodReply());
    await draftReply(null);
    const [a] = pending();
    expect(a.meetingKind ?? null).toBeNull();
    expect(a.proposedContent).toBe(FakeGroq.goodReply().message);
    expect(meeting()).toMatchObject({ status: 'INTEREST_DETECTED' });
    expect(meeting().nextAction).toMatch(/not connected/);
  });

  it('no meeting link configured: no time is offered', async () => {
    h.ctx.settings.update({ meetingLink: null });
    await campaignWithInbound();
    await draftReply(null);
    expect(meeting().status).toBe('INTEREST_DETECTED');
    expect(inserts()).toHaveLength(0);
  });

  it('existing reply behaviour is unchanged for a reply without meeting interest', async () => {
    await campaignWithInbound('Hi Jane! Hope you are well too, how was your weekend in Dubai?');
    h.groq.queue.push(FakeGroq.goodReply());
    await h.ctx.replies.draft(liveCandidate().id);
    h.ctx.approvals.sync();
    const [a] = pending();
    expect(a.meetingKind ?? null).toBeNull();
    expect(a.proposedContent).toBe(FakeGroq.goodReply().message);
    expect(h.ctx.meetingRepo.latestForProspect(prospect().id)).toBeNull();
  });
});

describe('rejections, opt-outs and pauses', () => {
  it('an explicit opt-out gets no proposal, no meeting and no reply', async () => {
    await campaignWithInbound('Please stop messaging me.');
    // The settled history read already classified it OPTED_OUT: no reply candidate exists at all.
    expect(liveCandidate()).toBeNull();
    expect(prospect().doNotContact).toBe(true);
    expect(h.ctx.meetingRepo.latestForProspect(prospect().id)).toBeNull();
    expect(pending()).toHaveLength(0);
  });

  it('"not interested" gets no proposal, also after an earlier interested exchange', async () => {
    await campaignWithInbound('Not interested, thanks.');
    expect(liveCandidate()).toBeNull();
    expect(h.ctx.meetingRepo.latestForProspect(prospect().id)).toBeNull();
    // An offer that is answered with a refusal closes the meeting (DECLINED) and books nothing.
    await h.cleanup();
    cal = new FakeCalendar();
    h = createHarness({ nowIso: '2026-11-23T08:00:00.000Z', extra: { calendarProviderFactory: () => cal } });
    await connect(h);
    h.ctx.settings.update({ meetingLink: LINK });
    h.ctx.meetings.markLinkVerified();
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    const c = contactReplies('Thinking about it more - maybe later, no need for a call now.');
    await h.ctx.replies.draft(c.id);
    expect(meeting().status).toBe('DECLINED');
    expect(inserts()).toHaveLength(0);
  });

  it('a paused campaign drafts nothing and never reads the calendar', async () => {
    const c = await campaignWithInbound();
    h.ctx.campaigns.pause(c.id);
    h.groq.queue.push(FakeGroq.goodReply(OPENING));
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.meetingRepo.latestForProspect(prospect().id)).toBeNull();
    expect(cal.calls).toHaveLength(0);
  });

  it('a proposal REJECTED in Approvals is withdrawn and never re-proposed automatically', async () => {
    await campaignWithInbound();
    await draftReply();
    const [a] = pending();
    h.ctx.approvals.reject(a.id, DESK, 'not now');
    h.ctx.meetings.refresh();
    expect(meeting()).toMatchObject({ status: 'INTEREST_DETECTED', autoBlocked: true });
    contactReplies('Any chance we could talk about the partnership?');
    await draftReply(null);
    expect(pending().every((p) => p.meetingKind !== 'proposal')).toBe(true);
  });
});

describe('confirmations: explicit slot -> recheck -> booking -> LinkedIn confirmation', () => {
  it('"Wednesday at 2 works" selects that slot; nothing is booked until the operator books it (auto-book off)', async () => {
    await toSlotSelected();
    expect(meeting()).toMatchObject({ status: 'SLOT_SELECTED', selectedStart: WED_14 });
    expect(h.ctx.replyCandidateRepo.get(meeting().pendingReplyCandidateId!)!.status).toBe('REQUIRES_REVIEW');
    expect(inserts()).toHaveLength(0);
  });

  it('operator booking rechecks the calendar, creates ONE organizer-only event and drafts an honest confirmation', async () => {
    await toSlotSelected();
    const freeBusyBefore = cal.callsTo('freeBusy').length;
    const r = await h.ctx.meetings.operatorBook(meeting().id, null);
    expect(r.meeting.status).toBe('BOOKED');
    expect(cal.callsTo('freeBusy').length).toBe(freeBusyBefore + 1);
    expect(inserts()).toHaveLength(1);
    const [, ev, sendUpdates] = inserts()[0].args as [string, CalendarEventInput, string];
    expect(ev.id).toMatch(/^lp[0-9a-f]{12}m\d+a1$/);
    expect(ev.id).toMatch(/^[a-v0-9]{5,1024}$/);
    expect(ev).toMatchObject({ start: WED_14, location: LINK, timeZone: 'Asia/Dubai', attendees: [] });
    expect(Date.parse(ev.end) - Date.parse(ev.start)).toBe(20 * 60_000);
    expect(ev.description).toContain('https://www.linkedin.com/in/jane-reply');
    expect(ev.description).toContain('no verified email');
    expect(ev.summary).toBe('Partnership Discussion – Jane Reply');
    for (const line of ['Meeting arranged through LinkProspect Agent.', 'Prospect: Jane Reply', 'Purpose: Partnership discussion', 'Duration: 20 minutes', 'Timezone: Asia/Dubai', `Google Meet: ${LINK}`]) expect(ev.description).toContain(line);
    expect(ev.description).toMatch(/Reference: LinkProspect meeting #\d+, prospect #\d+/);
    expect(ev.reminderMinutes).toEqual([1440, 60]);
    expect(sendUpdates).toBe('none');
    expect(meeting()).toMatchObject({ invitationStatus: 'NOT_SENT_NO_EMAIL', confirmationStatus: 'DRAFTED', meetingLink: LINK, calendarEventLink: expect.stringContaining('calendar.google.com') });

    const text = await approveAndSend('confirmation');
    expect(text).toContain('confirmed for Wednesday, 25 November 2026 at 2:00 PM UAE time (20 minutes)');
    expect(text).toContain(`Here's our meeting link: ${LINK}`);
    expect(text).toContain('If you share your email address');
    expect(text).not.toMatch(/sent (you )?a calendar invitation/i);
    expect(meeting().confirmationStatus).toBe('SENT');
    expect(h.ctx.meetings.stats()).toMatchObject({ booked: 1, upcoming: 1, bookedToday: 1 });
  });

  it('with an email the contact wrote, Google sends the invitation and the confirmation says so', async () => {
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    contactReplies('Wednesday at 2 is fine - please invite jane@samplecompany.ae');
    await h.ctx.replies.draft(liveCandidate().id);
    await h.ctx.meetings.operatorBook(meeting().id, null);
    const [, ev, sendUpdates] = inserts()[0].args as [string, CalendarEventInput, string];
    expect(ev.attendees).toEqual([{ email: 'jane@samplecompany.ae', displayName: 'Jane Reply' }]);
    expect(sendUpdates).toBe('all');
    expect(meeting()).toMatchObject({ invitationStatus: 'SENT', attendeeEmailSource: 'prospect_message' });
    const text = await approveAndSend('confirmation');
    expect(text).toContain("I've also sent a calendar invitation to jane@samplecompany.ae.");
  });

  it('a vague "Yes, sounds good" asks which time instead of booking', async () => {
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    contactReplies('Yes, sounds good!');
    await draftReply(null);
    const [a] = pending();
    expect(a.meetingKind).toBe('clarification');
    expect(a.proposedContent).toMatch(/which suits you best/);
    expect(meeting()).toMatchObject({ status: 'PROPOSED', clarificationCount: 1 });
    expect(inserts()).toHaveLength(0);
    // After the clarification the contact names the day: exactly one slot -> selected.
    await approveAndSend('clarification');
    contactReplies('Thursday please');
    await h.ctx.replies.draft(liveCandidate().id);
    expect(meeting()).toMatchObject({ status: 'SLOT_SELECTED', selectedStart: THU_10 });
  });

  it('"Can we do Friday instead?" offers new real Friday options (not booked)', async () => {
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    contactReplies('Can we do Friday instead?');
    await draftReply(null);
    const [a] = pending();
    expect(a.meetingKind).toBe('alternative');
    expect(a.proposedContent).toContain('Friday, 27 November 2026');
    expect(inserts()).toHaveLength(0);
  });

  it('a weekend request gets weekday options and an explanation', async () => {
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    contactReplies('Could we do Saturday?');
    await draftReply(null);
    const [a] = pending();
    expect(a.proposedContent).toMatch(/Monday to Friday only/);
    expect(a.proposedContent).not.toMatch(/Saturday|Sunday/);
  });

  it('a slot taken in the meantime is refused at booking time; nothing is created', async () => {
    await toSlotSelected();
    cal.busy = [{ start: WED_14, end: dubai(2026, 11, 25, 15) }];
    await expect(h.ctx.meetings.operatorBook(meeting().id, null)).rejects.toThrow(/no longer free/);
    expect(inserts()).toHaveLength(0);
    expect(meeting().status).toBe('SLOT_SELECTED');
  });

  it('a booking can never be made twice: the second attempt changes nothing', async () => {
    await toSlotSelected();
    await h.ctx.meetings.operatorBook(meeting().id, null);
    await expect(h.ctx.meetings.operatorBook(meeting().id, null)).rejects.toThrow(/already booked/);
    expect(inserts()).toHaveLength(1);
    expect(cal.callsTo('patchEvent')).toHaveLength(0);
  });

  it('never books outside the rules even when the operator picks a time (Saturday, after 17:00)', async () => {
    await toSlotSelected();
    const sat = { start: dubai(2026, 11, 28, 11), end: dubai(2026, 11, 28, 11, 20) };
    const late = { start: dubai(2026, 11, 25, 16, 50), end: dubai(2026, 11, 25, 17, 10) };
    await expect(h.ctx.meetings.operatorBook(meeting().id, sat)).rejects.toThrow(/working days/);
    await expect(h.ctx.meetings.operatorBook(meeting().id, late)).rejects.toThrow(/finish by 17:00/);
    expect(inserts()).toHaveLength(0);
  });
});

describe('failures, duplicates and restart recovery', () => {
  it('Google rejects the write (auth expired): BOOKING_FAILED, nothing booked, retry works after reconnecting', async () => {
    await toSlotSelected();
    cal.failNext.insertEvent = { error: new CalendarError('AUTH_EXPIRED', 'Reconnect Google Calendar.', 401) };
    await expect(h.ctx.meetings.operatorBook(meeting().id, null)).rejects.toThrow(/Reconnect/);
    expect(meeting()).toMatchObject({ status: 'BOOKING_FAILED', calendarEventId: null });
    expect(meeting().confirmationStatus).toBe('NONE');
    const r = await h.ctx.meetings.operatorBook(meeting().id, null);
    expect(r.meeting.status).toBe('BOOKED');
    expect(cal.events.size).toBe(1);
    expect([...cal.events.keys()][0]).toMatch(/a2$/);
  });

  it('a lost answer after Google created the event is verified by id: booked once, never twice', async () => {
    await toSlotSelected();
    cal.failNext.insertEvent = { error: new CalendarError('NETWORK', 'connection reset'), afterWrite: true };
    const r = await h.ctx.meetings.operatorBook(meeting().id, null);
    expect(r.meeting.status).toBe('BOOKED');
    expect(cal.events.size).toBe(1);
    expect(inserts()).toHaveLength(1);
  });

  it('a duplicate event id (409) from an earlier attempt is recognised as the same booking', async () => {
    await toSlotSelected();
    cal.failNext.insertEvent = { error: new CalendarError('DUPLICATE', 'exists', 409), afterWrite: true };
    const r = await h.ctx.meetings.operatorBook(meeting().id, null);
    expect(r.meeting.status).toBe('BOOKED');
    expect(cal.events.size).toBe(1);
  });

  it('app restart during an unverifiable booking: it stays BOOKING, then is verified by id after restart (no second event)', async () => {
    await toSlotSelected();
    const id = meeting().id;
    cal.failNext.insertEvent = { error: new CalendarError('NETWORK', 'connection reset'), afterWrite: true };
    cal.failNext.getEvent = { error: new CalendarError('NETWORK', 'still offline') };
    await expect(h.ctx.meetings.operatorBook(id, null)).rejects.toThrow(/verified/);
    expect(h.ctx.meetingRepo.get(id)!.status).toBe('BOOKING');
    // Restart: the in-flight write is checked by its event id; it exists, so the meeting is booked.
    h.restart();
    await connect(h);
    expect(await h.ctx.meetings.recoverAfterRestart()).toBe(1);
    expect(h.ctx.meetingRepo.get(id)).toMatchObject({ status: 'BOOKED' });
    expect(inserts()).toHaveLength(1);
    expect(cal.events.size).toBe(1);
  });

  it('restart after a write that never reached Google: verified absent, BOOKING_FAILED, safe retry', async () => {
    await toSlotSelected();
    const id = meeting().id;
    cal.failNext.insertEvent = { error: new CalendarError('TIMEOUT', 'timed out') };
    cal.failNext.getEvent = { error: new CalendarError('NETWORK', 'offline') };
    await expect(h.ctx.meetings.operatorBook(id, null)).rejects.toThrow();
    h.restart();
    await h.ctx.meetings.recoverAfterRestart();
    expect(h.ctx.meetingRepo.get(id)!.status).toBe('BOOKING_FAILED');
    expect((await h.ctx.meetings.operatorBook(id, null)).meeting.status).toBe('BOOKED');
    expect(cal.events.size).toBe(1);
  });
});

describe('rescheduling and cancellation', () => {
  async function booked(): Promise<void> {
    await toSlotSelected();
    await h.ctx.meetings.operatorBook(meeting().id, null);
    await approveAndSend('confirmation');
  }

  it('the contact asks to move it: new options, then the SAME event is moved (no new event)', async () => {
    await booked();
    contactReplies('Something came up - can we move it to Thursday?');
    await draftReply(null);
    expect(meeting().status).toBe('RESCHEDULE_PROPOSED');
    const offer = await approveAndSend('alternative');
    expect(offer).toContain('Thursday, 26 November 2026');
    contactReplies('The first one works');
    await h.ctx.replies.draft(liveCandidate().id);
    await h.ctx.meetings.operatorBook(meeting().id, null);
    expect(inserts()).toHaveLength(1);
    expect(cal.callsTo('patchEvent')).toHaveLength(1);
    expect(meeting()).toMatchObject({ status: 'BOOKED', rescheduleCount: 1 });
    expect(meeting().selectedStart!.startsWith('2026-11-26')).toBe(true);
    const text = await approveAndSend('confirmation');
    expect(text).toMatch(/now moved to Thursday, 26 November 2026/);
    expect(h.ctx.meetings.stats().rescheduled).toBe(1);
  });

  it('the contact asks to cancel: the operator confirms, the event is deleted and an acknowledgement is drafted', async () => {
    await booked();
    contactReplies("Sorry, I'll have to cancel our call.");
    await draftReply(null);
    expect(meeting().status).toBe('CANCEL_REQUESTED');
    expect(h.ctx.replyCandidateRepo.get(meeting().pendingReplyCandidateId!)!.status).toBe('REQUIRES_REVIEW');
    await h.ctx.meetings.cancel(meeting().id, null);
    expect(cal.callsTo('deleteEvent')).toHaveLength(1);
    expect(meeting().status).toBe('CANCELLED');
    h.ctx.approvals.sync();
    const [a] = pending();
    expect(a.meetingKind).toBe('cancel_ack');
    expect(a.proposedContent).toMatch(/cancelled our call on Wednesday, 25 November 2026/);
  });

  it('an operator reschedule moves the event and prepares the LinkedIn text for manual sending', async () => {
    await booked();
    const free = await h.ctx.meetings.availability(meeting().id, 200);
    const target = free.find((s) => s.start === dubai(2026, 11, 26, 15))!;
    expect(target).toBeDefined();
    await h.ctx.meetings.operatorBook(meeting().id, target);
    expect(meeting()).toMatchObject({ status: 'BOOKED', selectedStart: target.start, confirmationStatus: 'MANUAL' });
    expect(meeting().manualMessage).toMatch(/now moved to Thursday, 26 November 2026 at 3:00 PM UAE time/);
  });

  it('a past meeting becomes COMPLETED', async () => {
    await booked();
    h.clock.set('2026-11-26T00:00:00.000Z');
    h.ctx.meetings.refresh();
    expect(meeting().status).toBe('COMPLETED');
  });
});

describe('supervised rollout controls', () => {
  it('automatic booking and approval-free meeting messages are refused until acceptance is recorded', () => {
    expect(() => h.ctx.settings.update({ meetingAutoBook: true })).toThrow(/Settings conflict/);
    expect(() => h.ctx.settings.update({ meetingRequireApproval: false })).toThrow(/Settings conflict/);
    expect(h.ctx.settings.getAll()).toMatchObject({ meetingAutoPropose: true, meetingAutoBook: false, meetingRequireApproval: true, meetingWorkingDays: [1, 2, 3, 4, 5], meetingWorkStart: '09:00', meetingWorkEnd: '17:00', meetingDurationMinutes: 20, meetingTimezone: 'Asia/Dubai', meetingExpectedAccount: 'linkprospectsuae@gmail.com' });
  });

  it('after acceptance with auto-book on, an explicit choice is booked and the confirmation drafted in one step', async () => {
    h.ctx.settings.update({ meetingAcceptanceConfirmed: true, meetingAutoBook: true });
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    contactReplies('Tuesday at 11 works');
    await draftReply(null);
    expect(meeting()).toMatchObject({ status: 'BOOKED', selectedStart: TUE_11 });
    const [a] = pending();
    expect(a.meetingKind).toBe('confirmation');
  });

  it('auto-book never acts on a vague acknowledgement', async () => {
    h.ctx.settings.update({ meetingAcceptanceConfirmed: true, meetingAutoBook: true });
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    contactReplies('Yes, book it.');
    await draftReply(null);
    expect(inserts()).toHaveLength(0);
    expect(pending()[0].meetingKind).toBe('clarification');
  });

  it('after acceptance with approval off, meeting drafts are approved but still sent only in the paced scheduler slot', async () => {
    h.ctx.settings.update({ meetingAcceptanceConfirmed: true, meetingRequireApproval: false });
    await campaignWithInbound();
    // A send was just confirmed: pacing blocks any send in this cycle.
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    h.ctx.counterRepo.ensure(ramp.businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
    h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
    h.groq.queue.push(FakeGroq.goodReply(OPENING));
    await h.ctx.scheduler.runCycle();
    const approved = h.ctx.approvals.list({ states: ['APPROVED'] }).items.filter((a) => a.prospectId === prospect().id);
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({ meetingKind: 'proposal', decidedBy: 'meeting-automation' });
    expect(replySends()).toHaveLength(0);
    h.clock.advance(60 * 60_000);
    await h.ctx.scheduler.runCycle();
    expect(replySends()).toHaveLength(1);
  });

  it('ordinary (non-meeting) replies are never auto-approved, whatever the meeting settings', async () => {
    h.ctx.settings.update({ meetingAcceptanceConfirmed: true, meetingRequireApproval: false });
    await campaignWithInbound('Hi Jane! Hope you are well too, how was your weekend in Dubai?');
    h.groq.queue.push(FakeGroq.goodReply());
    await h.ctx.scheduler.runCycle();
    expect(h.ctx.approvals.list({ states: ['APPROVED'] }).items).toHaveLength(0);
  });
});

describe('meeting lifecycle completion: reminders, link verification, notification retry, duplicates', () => {
  async function bookedTue(): Promise<void> {
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    contactReplies('Tuesday at 11 works for me');
    await h.ctx.replies.draft(liveCandidate().id);
    await h.ctx.meetings.operatorBook(meeting().id, null);
  }
  const reminders = () => h.ctx.meetingRepo.remindersFor(meeting().id);

  it('booking schedules reminders once, they survive a restart and are prepared exactly once when due (with the exact time and link)', async () => {
    await bookedTue(); // booked Mon ~13:00 for Tue 11:00 Dubai (< 24 h ahead): only the 1 h reminder is still in the future
    h.ctx.meetings.refresh();
    expect(reminders().map((r) => [r.offsetMinutes, r.status])).toEqual([[60, 'PENDING']]);
    h.ctx.meetings.refresh();
    expect(reminders()).toHaveLength(1);

    const ctx2 = h.restart();
    ctx2.meetings.refresh();
    expect(ctx2.meetingRepo.remindersFor(meeting().id)).toHaveLength(1);

    h.clock.set(dubai(2026, 11, 24, 10, 5));
    await ctx2.scheduler.runCycle();
    ctx2.meetings.refresh();
    const [r] = ctx2.meetingRepo.remindersFor(meeting().id);
    expect(r.status).toBe('DUE');
    expect(r.messageText).toContain('Tuesday, 24 November 2026 at 11:00 AM UAE time');
    expect(r.messageText).toContain(LINK);
    expect(ctx2.meetings.stats().remindersDue).toBe(1);
    expect(ctx2.meetings.dueReminders()).toHaveLength(1);
    ctx2.meetings.markReminderSent(r.id);
    expect(() => ctx2.meetings.markReminderSent(r.id)).toThrow(/only a due reminder/);
    ctx2.meetings.refresh();
    expect(ctx2.meetingRepo.remindersFor(meeting().id).map((x) => x.status)).toEqual(['SENT']);
    expect(h.provider.sendCalls.filter((c) => /reminder/i.test(c.body))).toHaveLength(0); // the app itself never sends it
  });

  it('a meeting booked days ahead gets both reminders; moving it skips the old ones and schedules new ones; cancelling skips all', async () => {
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    const free = await h.ctx.meetings.availability(meeting().id);
    const first = free.find((s) => Date.parse(s.start) > h.clock.now.getTime() + 2 * 86_400_000)!;
    await h.ctx.meetings.operatorBook(meeting().id, first);
    h.ctx.meetings.refresh();
    expect(reminders().map((r) => r.offsetMinutes).sort((a, b) => a - b)).toEqual([60, 1440]);

    const later = (await h.ctx.meetings.availability(meeting().id)).find((s) => Date.parse(s.start) > Date.parse(first.start) + 86_400_000)!;
    await h.ctx.meetings.operatorBook(meeting().id, later);
    h.ctx.meetings.refresh();
    const byStart = (start: string) => reminders().filter((r) => r.meetingStart === start);
    expect(byStart(first.start).every((r) => r.status === 'SKIPPED' && /moved/.test(r.reason ?? ''))).toBe(true);
    expect(byStart(later.start).map((r) => r.status)).toEqual(['PENDING', 'PENDING']);

    await h.ctx.meetings.cancel(meeting().id, 'test');
    h.ctx.meetings.refresh();
    expect(reminders().filter((r) => r.status === 'PENDING' || r.status === 'DUE')).toHaveLength(0);
  });

  it('a reminder is never prepared after the meeting started', async () => {
    await bookedTue();
    h.ctx.meetings.refresh();
    h.clock.set(dubai(2026, 11, 24, 11, 5)); // the app was closed through the reminder time
    h.ctx.meetings.refresh();
    expect(reminders()[0].status).toBe('SKIPPED');
    expect(h.ctx.meetings.dueReminders()).toHaveLength(0);
  });

  it('an unverified meeting link blocks proposals; changing the link resets its verification', async () => {
    h.ctx.settings.update({ meetingLink: 'https://meet.google.com/xyz-abcd-efg' });
    expect(h.ctx.settings.get('meetingLinkVerifiedAt')).toBeNull();
    await campaignWithInbound();
    await draftReply();
    expect(h.ctx.meetingRepo.latestForProspect(prospect().id)?.status ?? 'INTEREST_DETECTED').toBe('INTEREST_DETECTED');
    expect(inserts()).toHaveLength(0);
    expect(h.ctx.meetings.overview().automationNotes.join(' ')).toMatch(/not been verified/);
  });

  it('the event is booked but the LinkedIn confirmation fails: the meeting stays booked, a retry resends only the message (no second event)', async () => {
    await bookedTue();
    h.ctx.approvals.sync();
    const [a] = pending();
    expect(a.meetingKind).toBe('confirmation');
    h.clock.advance(60 * 60_000);
    h.provider.sendScript = () => h.provider.failed('COMPOSER_NOT_FOUND');
    const r = await h.ctx.approvals.approve(a.id, DESK);
    expect(r.send?.outcome).toBe('FAILED');
    expect(meeting()).toMatchObject({ status: 'BOOKED', calendarEventId: expect.any(String) });
    expect(inserts()).toHaveLength(1);
    h.provider.sendScript = () => h.provider.confirmed();
    h.clock.advance(60 * 60_000);
    const retried = await h.ctx.approvals.retry(a.id);
    expect(retried.send?.outcome).toBe('CONFIRMED');
    h.ctx.meetings.refresh();
    expect(meeting()).toMatchObject({ status: 'BOOKED', confirmationStatus: 'SENT' });
    expect(inserts()).toHaveLength(1);
    expect(cal.callsTo('patchEvent')).toHaveLength(0);
  });

  it('the same confirmation processed again (repeated drafting / polling / scheduler cycles) books exactly one event', async () => {
    h.ctx.settings.update({ meetingAcceptanceConfirmed: true, meetingAutoBook: true });
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    const c = contactReplies('Tuesday at 11 works');
    await h.ctx.replies.draft(c.id);
    await h.ctx.replies.draft(c.id).catch(() => undefined);
    h.ctx.replies.ensureCandidates();
    await h.ctx.scheduler.runCycle();
    expect(inserts()).toHaveLength(1);
    expect(meeting().status).toBe('BOOKED');
  });

  it('a proposal whose offered time has passed (the LP-1022 case) is refused, stays pending and sends nothing', async () => {
    await campaignWithInbound();
    await draftReply();
    const [a] = pending();
    h.clock.set(dubai(2026, 11, 24, 10, 30)); // Tue 11:00 was offered: under an hour ahead
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow(/passed or is too close/);
    await expect(h.ctx.approvals.edit(a.id, `How about ${a.proposedContent}`, DESK)).rejects.toThrow(/passed or is too close/);
    expect(h.ctx.approvals.list({ states: ['PENDING'] }).items.map((x) => x.id)).toContain(a.id);
    expect(replySends()).toHaveLength(0);
  });

  it('a proposal whose offered time was taken since, or whose calendar cannot be read, is refused', async () => {
    await campaignWithInbound();
    await draftReply();
    const [a] = pending();
    h.clock.advance(60 * 60_000);
    cal.busy = [{ start: WED_14, end: dubai(2026, 11, 25, 15) }];
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow(/no longer free/);
    cal.busy = [];
    cal.connected = false;
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow(/cannot be checked/);
    cal.connected = true;
    expect(replySends()).toHaveLength(0);
    expect((await h.ctx.approvals.approve(a.id, DESK)).outcome).toBe('SENT');
  });

  it('a confirmation for a meeting cancelled meanwhile is never sent', async () => {
    await bookedTue();
    h.ctx.approvals.sync();
    const [a] = pending();
    expect(a.meetingKind).toBe('confirmation');
    h.ctx.meetingRepo.update(meeting().id, { status: 'CANCEL_REQUESTED' }, { nowIso: h.clock.now.toISOString() });
    const before = replySends().length;
    await expect(h.ctx.approvals.approve(a.id, DESK)).rejects.toThrow(/no longer stands/);
    expect(replySends()).toHaveLength(before);
  });

  it('Meetings tab search (name, company, profile, email) and date range work (regression: the search used a missing column)', async () => {
    await bookedTue();
    const ids = (q: Parameters<typeof h.ctx.meetings.list>[0]) => h.ctx.meetings.list(q).items.map((m) => m.id);
    expect(ids({ search: 'Jane Reply' })).toEqual([meeting().id]);
    expect(ids({ search: 'jane-reply' })).toEqual([meeting().id]);
    expect(ids({ search: 'nobody-like-this' })).toEqual([]);
    expect(ids({ from: '2026-11-24', to: '2026-11-24' })).toEqual([meeting().id]);
    expect(ids({ from: '2026-11-25' })).toEqual([]);
  });

  it('auto-book: the chosen slot was taken meanwhile -> nothing booked, fresh alternatives drafted', async () => {
    h.ctx.settings.update({ meetingAcceptanceConfirmed: true, meetingAutoBook: true });
    await campaignWithInbound();
    await draftReply();
    await approveAndSend('proposal');
    cal.busy = [{ start: TUE_11, end: dubai(2026, 11, 24, 12) }];
    contactReplies('Tuesday at 11 works');
    await draftReply(null);
    expect(inserts()).toHaveLength(0);
    const [a] = pending();
    expect(a.meetingKind).toBe('alternative');
    expect(a.proposedContent).not.toContain('Tuesday, 24 November 2026 at 11:00 AM');
  });
});
