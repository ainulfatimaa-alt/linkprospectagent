import { z } from 'zod';
import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { PersonaService } from '../persona/persona.service';
import type { GroqService } from '../groq/groq.service';
import type { MeetingRepository } from '../database/repositories/meeting.repository';
import type { ProspectRepository } from '../database/repositories/prospect.repository';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { ReplyCandidateRepository } from '../database/repositories/reply-candidate.repository';
import type { ConversationRepository } from '../database/repositories/conversation.repository';
import type { MessageRecord } from '../../shared/types/outreach';
import type { ProspectRecord } from '../../shared/types/prospect';
import type { ReplyCandidate } from '../../shared/types/replies';
import type { ReplyClassification } from '../replies/reply-intent';
import type {
  CalendarConnectionStatus,
  CalendarSummary,
  MeetingActionResult,
  MeetingDetail,
  MeetingInvitationStatus,
  MeetingLinkStatus,
  MeetingListItem,
  MeetingListQuery,
  MeetingMessageKind,
  MeetingOverview,
  MeetingRecord,
  MeetingSlot,
  MeetingStats,
  MeetingStatus,
  MeetingReminder,
  DueMeetingReminder
} from '../../shared/types/meetings';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';
import { checkMeetLink, meetLinkReminderDue } from '../../shared/utils/meeting-link';
import { ConflictError, NotFoundError, ValidationError } from '../errors';
import { validateReply } from '../replies/reply-validation';
import { MEETING_OPENING_SYSTEM, buildMeetingOpeningPrompt } from '../groq/prompts/meeting';
import { CalendarError, type CalendarEvent, type CalendarProvider } from './calendar-provider';
import { findSlots, listFreeSlots, slotIsFree, slotScheduleProblems, type BusyInterval, type MeetingSchedule, type SlotConstraint } from './availability';
import { extractEmails, resolveSlotReply } from './slot-resolver';
import { decideProposal, isMeaningfulReply } from './meeting-intent';
import {
  agendaSentence,
  alternativeMessage,
  cancelAckMessage,
  checkMeetingMessage,
  clarificationMessage,
  confirmationMessage,
  defaultProposalOpening,
  inviteAckMessage,
  labels,
  openingMentionsSchedule,
  proposalMessage,
  singleConfirmMessage,
  type MessageContext
} from './meeting-messages';
import { isValidTimeZoneName, localDateKey, slotLabel, slotShortLabel, zonedTimeToUtc } from './meeting-time';

/** Persists a meeting message as the reply draft of the candidate being answered (supplied by InboundReplyService). */
export type PersistMeetingDraft = (text: string, reasoning: string, kind: MeetingMessageKind) => MessageRecord;

export interface PlanContext {
  candidate: ReplyCandidate;
  prospect: ProspectRecord;
  classification: ReplyClassification;
  /** The operator asked for a suggestion on the approval screen. */
  operatorRequested: boolean;
  persistDraft: PersistMeetingDraft;
}

/** handled=false: not a meeting matter, the ordinary reply flow continues. */
export type PlanOutcome = { handled: false } | { handled: true; message: MessageRecord | null; parkReason: string | null };

export interface MeetingServiceDeps {
  meetings: MeetingRepository;
  prospects: ProspectRepository;
  messages: MessageRepository;
  candidates: ReplyCandidateRepository;
  conversations: ConversationRepository;
  calendar: CalendarProvider;
  settings: SettingsService;
  persona: PersonaService;
  groq: GroqService;
  activity: ActivityService;
  /** Attach a meeting message to a live reply candidate later (after a manual booking). */
  attachDraft: (candidateId: number, text: string, reasoning: string, kind: MeetingMessageKind) => MessageRecord | null;
  /** Records an automatic approval (no dispatch: the scheduler sends it in its paced slot). */
  autoApprove?: (approvalId: number) => Promise<void>;
  pendingMeetingApprovals?: () => { approvalId: number; draftMessageId: number | null }[];
  now?: () => Date;
}

export type BookResult = { ok: true; meeting: MeetingRecord; message: string } | { ok: false; code: 'CONFLICT' | 'NOT_READY' | 'INVALID_SLOT' | 'FAILED' | 'UNKNOWN' | 'BUSY' | 'NOT_ALLOWED'; message: string };

const OpeningSchema = z.object({ message: z.string().trim().min(1).max(600), reasoningSummary: z.string().trim().min(1).max(400) }).strict();

const MINUTE = 60_000;
/** A booking needs at least this much lead time (offered slots already respect the minimum notice). */
const BOOKING_MIN_LEAD_MINUTES = 60;
/** After a DECLINED meeting (or a withdrawn proposal) no automatic proposal for this long. */
const DECLINE_COOLDOWN_DAYS = 30;
const OFFER_KINDS: MeetingMessageKind[] = ['proposal', 'clarification', 'alternative', 'single_confirm'];
const AUTO_APPROVABLE: MeetingMessageKind[] = ['proposal', 'clarification', 'alternative', 'single_confirm', 'confirmation', 'invite_ack', 'cancel_ack'];
export const MEETING_PROMPT_PREFIX = 'meeting-';

/**
 * Meeting automation: turns genuinely interested LinkedIn replies into booked
 * Google Calendar meetings without weakening any LinkedIn safeguard.
 *
 *  - Every LinkedIn message it writes is the reply draft of the inbound it
 *    answers (approval, version binding, freshness, guarded send path).
 *  - Times always come from the calendar (free/busy + the shared meeting room
 *    + slots held for other open proposals) and the schedule rules
 *    (availability.ts); the model never writes a time.
 *  - A booking needs an explicit choice of ONE offered slot
 *    (slot-resolver.ts), a re-check of the calendar immediately before the
 *    write, and Google's confirmation before anything is called "booked".
 *  - Calendar writes use app-chosen event ids recorded before the request, so
 *    a crash or an unknown outcome is verified by id, never repeated blindly.
 */
/** A booking still stands in these states (RESCHEDULE_PROPOSED: the old time holds until a new one is booked). */
const REMINDER_VALID_STATUSES: MeetingStatus[] = ['BOOKED', 'RESCHEDULE_PROPOSED'];

function offsetLabel(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440} day${minutes === 1440 ? '' : 's'}`;
  if (minutes % 60 === 0) return `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
  return `${minutes} minutes`;
}

export class MeetingService {
  private readonly now: () => Date;
  private connectPromise: Promise<CalendarConnectionStatus> | null = null;

  constructor(private readonly deps: MeetingServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  // ===========================================================================
  // configuration snapshot

  schedule(): MeetingSchedule {
    const s = this.deps.settings.getAll();
    return {
      timeZone: s.meetingTimezone,
      workingDays: s.meetingWorkingDays,
      workStart: s.meetingWorkStart,
      workEnd: s.meetingWorkEnd,
      durationMinutes: s.meetingDurationMinutes,
      bufferMinutes: s.meetingBufferMinutes,
      minimumNoticeHours: s.meetingMinimumNoticeHours,
      stepMinutes: s.meetingSlotStepMinutes,
      lookaheadDays: s.meetingLookaheadDays
    };
  }

  linkStatus(): MeetingLinkStatus {
    const s = this.deps.settings.getAll();
    const check = checkMeetLink(s.meetingLink);
    return { link: check.ok ? check.url : s.meetingLink, valid: check.ok, problem: check.ok ? null : check.problem, verifiedAt: s.meetingLinkVerifiedAt, reminderDue: check.ok && meetLinkReminderDue(s.meetingLinkVerifiedAt, this.now()) };
  }

  /** Why the calendar side cannot be used right now (null = ready). */
  private calendarProblem(): string | null {
    const st = this.deps.calendar.status();
    if (st.state !== 'CONNECTED') {
      const why: Record<string, string> = {
        NOT_CONFIGURED: 'Google Calendar is not set up (OAuth client ID missing).',
        DISCONNECTED: 'Google Calendar is not connected.',
        CONNECTING: 'Google Calendar sign-in is in progress.',
        RECONNECT_REQUIRED: 'The Google Calendar authorisation expired; reconnect it.',
        ACCOUNT_MISMATCH: `The connected Google account is not ${st.expectedAccount}.`
      };
      return why[st.state] ?? 'Google Calendar is not connected.';
    }
    if (st.missingScopes.length > 0) return 'Google Calendar permissions are incomplete; reconnect and grant all of them.';
    if (!st.calendarId) return 'No calendar is selected (Meeting Automation > Calendar).';
    const link = this.linkStatus();
    if (!link.valid) return `The reusable meeting link is not set: ${link.problem}`;
    // Google answers every meet.google.com code the same way to an automated request, so only a person opening it
    // proves it works. Nothing quotes the link to a contact until that was confirmed once for this exact link.
    if (!link.verifiedAt) return 'The meeting link has not been verified: open it once, then press "I opened it - mark link verified" (Meeting Automation).';
    return null;
  }

  private messageContext(meeting: MeetingRecord | null, prospect: ProspectRecord): MessageContext {
    const s = this.deps.settings.getAll();
    return { timeZone: meeting?.timezone ?? s.meetingTimezone, prospectTimeZone: meeting?.prospectTimezone ?? null, durationMinutes: meeting?.durationMinutes ?? s.meetingDurationMinutes, firstName: prospect.firstName || null };
  }

  // ===========================================================================
  // reply planning (called by InboundReplyService before ordinary drafting)

  async plan(ctx: PlanContext): Promise<PlanOutcome> {
    const { candidate, prospect } = ctx;
    if (prospect.doNotContact) return { handled: false };
    let meeting = this.deps.meetings.activeForProspect(prospect.id);
    if (meeting) {
      this.refreshMeeting(meeting);
      meeting = this.deps.meetings.get(meeting.id)!;
      this.captureEmail(meeting, candidate.inboundText);
      meeting = this.deps.meetings.get(meeting.id)!;
    }

    if (meeting && meeting.pendingReplyCandidateId === candidate.id && ['SLOT_SELECTED', 'BOOKING_FAILED', 'CANCEL_REQUESTED', 'BOOKING'].includes(meeting.status)) {
      // This inbound was already handled; it waits for the operator (book / cancel) - never re-processed.
      return { handled: true, message: null, parkReason: meeting.nextAction ?? 'A meeting action is waiting in Meetings.' };
    }
    if (meeting) {
      switch (meeting.status) {
        case 'PROPOSED':
        case 'RESCHEDULE_PROPOSED':
        case 'BOOKING_FAILED':
        case 'SLOT_SELECTED': {
          const offer = this.deps.meetings.latestSentOffer(meeting.id);
          if (offer && offer.slots.length > 0) return this.handleOfferReply(ctx, meeting, offer.slots, offer.id);
          if (meeting.status === 'SLOT_SELECTED' || meeting.status === 'BOOKING_FAILED') return { handled: false };
          break;
        }
        case 'BOOKED':
          return this.handleBookedReply(ctx, meeting);
        case 'BOOKING':
          return { handled: true, message: null, parkReason: 'A Google Calendar booking for this contact is being verified; answer after it completes (see Meetings).' };
        case 'CANCEL_REQUESTED':
          return { handled: false };
        case 'PROPOSAL_DRAFTED':
          // The contact wrote again before the proposal went out: that draft no longer answers the conversation.
          this.supersedeDrafted(meeting.id, 'The contact sent a newer message before the proposal was sent.');
          this.deps.meetings.update(meeting.id, { status: 'INTEREST_DETECTED', nextAction: 'Re-evaluating the newer reply.' }, { nowIso: this.iso() });
          meeting = this.deps.meetings.get(meeting.id)!;
          break;
        default:
          break;
      }
    }
    return this.maybePropose(ctx, meeting);
  }

  /** A clear opt-out: nothing more is proposed; a booked meeting waits for the operator to cancel it. */
  onOptOut(prospectId: number): void {
    const m = this.deps.meetings.activeForProspect(prospectId);
    if (!m) return;
    if (m.status === 'BOOKED' || m.status === 'RESCHEDULE_PROPOSED') {
      this.deps.meetings.update(m.id, { status: 'CANCEL_REQUESTED', cancelReason: 'The contact asked not to be contacted.', nextAction: 'Cancel the calendar event in Meetings (the contact opted out). Nothing is sent on LinkedIn.' }, { nowIso: this.iso() });
    } else {
      this.supersedeDrafted(m.id, 'The contact opted out.');
      this.deps.meetings.update(m.id, { status: 'DECLINED', nextAction: null, cancelReason: 'The contact asked not to be contacted.' }, { nowIso: this.iso() });
    }
    this.log('warning', 'MEETING_OPTED_OUT', m, 'the contact opted out; no further meeting messages');
  }

  private async maybePropose(ctx: PlanContext, meeting: MeetingRecord | null): Promise<PlanOutcome> {
    const s = this.deps.settings.getAll();
    const { candidate, prospect, classification } = ctx;
    const nowIso = this.iso();
    const meaningful = this.meaningfulReplies(prospect.id, candidate);
    const since = new Date(this.now().getTime() - DECLINE_COOLDOWN_DAYS * 86_400_000).toISOString();
    const decision = decideProposal({
      text: candidate.inboundText,
      intent: classification.intent,
      trigger: s.meetingProposalTrigger,
      meaningfulReplies: meaningful,
      doNotContact: prospect.doNotContact,
      recentlyDeclined: this.deps.meetings.declinedSince(prospect.id, since) && !ctx.operatorRequested,
      autoBlocked: Boolean(meeting?.autoBlocked) && !ctx.operatorRequested
    });
    if (!decision.propose) return { handled: false };
    if (!s.meetingAutoPropose && !ctx.operatorRequested) {
      this.ensureInterest(prospect, candidate, decision.reason, 'Automatic proposals are off: open the reply in Approvals and generate a suggestion to propose times.');
      return { handled: false };
    }
    const problem = this.calendarProblem();
    if (problem) {
      this.ensureInterest(prospect, candidate, decision.reason, `${problem} No times were offered; the reply is drafted without times.`);
      return { handled: false };
    }

    const { meeting: active } = this.deps.meetings.ensureActive({
      prospectId: prospect.id,
      conversationId: candidate.conversationId,
      timezone: s.meetingTimezone,
      durationMinutes: s.meetingDurationMinutes,
      source: ctx.operatorRequested ? 'operator' : 'auto',
      interestReason: decision.reason,
      nowIso
    });
    let slots: MeetingSlot[];
    try {
      slots = await this.findOffer(active.id, {});
    } catch (err) {
      const msg = describeCalendarError(err);
      this.deps.meetings.update(active.id, { failureReason: msg, nextAction: 'Google Calendar availability could not be read; times will be offered once it works.' }, { nowIso });
      this.log('warning', 'MEETING_AVAILABILITY_FAILED', active, `availability could not be read (${msg}); no times offered`);
      return { handled: false };
    }
    if (slots.length === 0) {
      this.deps.meetings.update(active.id, { nextAction: `No free ${s.meetingDurationMinutes}-minute slot in the next ${s.meetingLookaheadDays} days; propose manually.` }, { nowIso });
      this.log('warning', 'MEETING_NO_SLOTS', active, 'no free slot found in the look-ahead window');
      return { handled: false };
    }

    const mctx = this.messageContext(active, prospect);
    const opening = await this.aiOpening(prospect, candidate);
    const text = proposalMessage(opening.text, slots, mctx);
    const check = checkMeetingMessage(text, labels(slots, mctx));
    if (!check.ok) {
      this.log('warning', 'MEETING_MESSAGE_REJECTED', active, `proposal text failed its checks (${check.problems.join(', ')})`);
      return { handled: false };
    }
    const message = ctx.persistDraft(text, `Meeting proposal (${slots.length} real calendar slots). ${opening.reasoning}`, 'proposal');
    this.supersedeDrafted(active.id, 'Replaced by a newer proposal.');
    this.deps.meetings.addProposal({ meetingId: active.id, kind: 'proposal', slots, messageId: message.id, replyCandidateId: candidate.id, expiresAt: this.holdUntil(), nowIso });
    this.deps.meetings.update(active.id, { status: 'PROPOSAL_DRAFTED', interestReason: decision.reason, failureReason: null, clarificationCount: 0, nextAction: this.approvalNextAction('proposal') }, { nowIso });
    this.log('info', 'MEETING_PROPOSAL_DRAFTED', active, `proposal drafted with ${slots.map((x) => slotShortLabel(x, active.timezone)).join(' / ')} (${decision.reason})`);
    return { handled: true, message, parkReason: null };
  }

  private async handleOfferReply(ctx: PlanContext, meeting: MeetingRecord, offered: MeetingSlot[], offerId: number): Promise<PlanOutcome> {
    const s = this.deps.settings.getAll();
    const { candidate, prospect } = ctx;
    const nowIso = this.iso();
    const res = resolveSlotReply({ text: candidate.inboundText, slots: offered, now: this.now(), timeZone: meeting.timezone, workingDays: s.meetingWorkingDays, workStart: s.meetingWorkStart, workEnd: s.meetingWorkEnd });
    const mctx = this.messageContext(meeting, prospect);
    const wasBooked = meeting.calendarEventId !== null;

    switch (res.kind) {
      case 'NONE':
        return { handled: false };
      case 'DECLINE':
      case 'CANCEL': {
        this.deps.meetings.setProposalStatus(offerId, 'answered');
        if (wasBooked) {
          this.deps.meetings.update(meeting.id, { status: 'CANCEL_REQUESTED', cancelReason: res.reason, pendingReplyCandidateId: candidate.id, nextAction: 'The contact asked to cancel: confirm the cancellation in Meetings.' }, { nowIso });
          this.log('info', 'MEETING_CANCEL_REQUESTED', meeting, 'the contact asked to cancel');
          return { handled: true, message: null, parkReason: 'The contact asked to cancel the booked meeting. Cancel it in Meetings; the acknowledgement is drafted after the calendar event is removed.' };
        }
        this.deps.meetings.update(meeting.id, { status: 'DECLINED', nextAction: null }, { nowIso });
        this.log('info', 'MEETING_DECLINED', meeting, 'the contact declined the offered times');
        return { handled: false };
      }
      case 'AMBIGUOUS': {
        if (meeting.clarificationCount >= s.meetingMaxClarifications) {
          this.deps.meetings.update(meeting.id, { pendingReplyCandidateId: candidate.id, nextAction: 'The reply is still unclear after the allowed clarifications: answer it yourself (Approvals) or book the agreed time in Meetings.' }, { nowIso });
          return { handled: true, message: null, parkReason: 'The meeting time is still unclear after the allowed clarifying questions; an operator decides.' };
        }
        const text = clarificationMessage(res.candidates, mctx);
        const check = checkMeetingMessage(text, labels(res.candidates, mctx));
        if (!check.ok) return { handled: false };
        const kind: MeetingMessageKind = res.candidates.length === 1 ? 'single_confirm' : 'clarification';
        const message = ctx.persistDraft(text, `Clarifying which offered time the contact means (${res.reason})`, kind);
        this.deps.meetings.setProposalStatus(offerId, 'answered');
        this.supersedeDrafted(meeting.id, 'Replaced by a clarifying question.');
        this.deps.meetings.addProposal({ meetingId: meeting.id, kind, slots: res.candidates, messageId: message.id, replyCandidateId: candidate.id, expiresAt: this.holdUntil(), nowIso });
        this.deps.meetings.update(meeting.id, { clarificationCount: meeting.clarificationCount + 1, nextAction: this.approvalNextAction(kind) }, { nowIso });
        this.log('info', 'MEETING_CLARIFICATION_DRAFTED', meeting, `clarifying question drafted (${res.reason})`);
        return { handled: true, message, parkReason: null };
      }
      case 'ALTERNATIVE':
        return this.offerAlternative(ctx, meeting, offerId, res.constraint, res.outsideHours ? 'outside_hours' : res.nonWorkingDay ? 'non_working_day' : 'other');
      case 'SELECTED': {
        this.deps.meetings.setProposalStatus(offerId, 'answered');
        this.deps.meetings.update(
          meeting.id,
          { status: wasBooked ? 'RESCHEDULE_PROPOSED' : 'SLOT_SELECTED', selectedStart: res.slot.start, selectedEnd: res.slot.end, pendingReplyCandidateId: candidate.id, clarificationCount: 0, failureReason: null, nextAction: s.meetingAutoBook ? 'Booking automatically.' : 'Book the chosen time in Meetings.' },
          { nowIso }
        );
        this.log('info', 'MEETING_SLOT_SELECTED', meeting, `the contact chose ${slotShortLabel(res.slot, meeting.timezone)}`);
        const label = slotLabel(res.slot.start, meeting.timezone);
        if (!this.autoBookAllowed()) {
          return { handled: true, message: null, parkReason: `The contact chose ${label}. Book it in Meetings: the LinkedIn confirmation is drafted once Google Calendar confirms the booking.` };
        }
        const booked = await this.book(meeting.id, { trigger: 'auto', persist: ctx.persistDraft });
        if (booked.ok) {
          const updated = this.deps.meetings.get(meeting.id)!;
          const msg = updated.confirmationMessageId ? this.deps.messages.get(updated.confirmationMessageId) : null;
          return { handled: true, message: msg, parkReason: msg ? null : 'Booked; the confirmation could not be drafted - send it from Meetings.' };
        }
        if (booked.code === 'CONFLICT') {
          const fresh = this.deps.meetings.get(meeting.id)!;
          return this.offerAlternative(ctx, fresh, offerId, {}, 'unavailable', [res.slot]);
        }
        return { handled: true, message: null, parkReason: `The contact chose ${label}, but it could not be booked automatically (${booked.message}). Book it in Meetings.` };
      }
    }
  }

  private async offerAlternative(ctx: PlanContext, meeting: MeetingRecord, offerId: number, constraint: SlotConstraint, why: 'unavailable' | 'outside_hours' | 'non_working_day' | 'other', exclude: MeetingSlot[] = []): Promise<PlanOutcome> {
    const nowIso = this.iso();
    const { candidate, prospect } = ctx;
    const mctx = this.messageContext(meeting, prospect);
    if (this.calendarProblem()) return { handled: true, message: null, parkReason: `The contact asked for another time, but ${this.calendarProblem()}` };
    let slots: MeetingSlot[];
    let kind: MeetingMessageKind = 'alternative';
    let reason = why;
    try {
      const usable = why === 'outside_hours' || why === 'non_working_day' ? {} : constraint;
      slots = usable.exactStart ? await this.findOffer(meeting.id, usable, 1, exclude) : await this.findOffer(meeting.id, usable, undefined, exclude);
      if (usable.exactStart && slots.length === 1) kind = 'single_confirm';
      if (slots.length === 0 && (usable.exactStart || usable.dates || usable.weekday || usable.partOfDay)) {
        // The asked-for time/day is taken: offer the nearest alternatives (same day first, then any day).
        const { exactStart: _exact, partOfDay: _part, ...dayOnly } = usable;
        slots = await this.findOffer(meeting.id, dayOnly, undefined, exclude);
        if (slots.length === 0) slots = await this.findOffer(meeting.id, { excludeWeekdays: usable.excludeWeekdays }, undefined, exclude);
        if (why === 'other') reason = 'unavailable';
      }
    } catch (err) {
      return { handled: true, message: null, parkReason: `The contact asked for another time, but the calendar could not be read (${describeCalendarError(err)}).` };
    }
    if (slots.length === 0) {
      this.deps.meetings.update(meeting.id, { pendingReplyCandidateId: candidate.id, nextAction: 'No free alternative time found: answer in Approvals or book a time manually.' }, { nowIso });
      return { handled: true, message: null, parkReason: 'The contact asked for another time but no free slot was found in the look-ahead window.' };
    }
    const text = kind === 'single_confirm' ? singleConfirmMessage(slots[0], mctx) : alternativeMessage(slots, mctx, reason);
    const check = checkMeetingMessage(text, labels(slots, mctx));
    if (!check.ok) return { handled: false };
    const message = ctx.persistDraft(text, `New meeting options after the contact asked for a different time (${reason}).`, kind);
    this.deps.meetings.setProposalStatus(offerId, 'answered');
    this.supersedeDrafted(meeting.id, 'Replaced by new options.');
    this.deps.meetings.addProposal({ meetingId: meeting.id, kind, slots, messageId: message.id, replyCandidateId: candidate.id, expiresAt: this.holdUntil(), nowIso });
    const booked = meeting.calendarEventId !== null;
    this.deps.meetings.update(
      meeting.id,
      { status: booked ? 'RESCHEDULE_PROPOSED' : meeting.status === 'SLOT_SELECTED' || meeting.status === 'BOOKING_FAILED' ? 'PROPOSED' : meeting.status, selectedStart: booked ? meeting.selectedStart : null, selectedEnd: booked ? meeting.selectedEnd : null, nextAction: this.approvalNextAction(kind) },
      { nowIso }
    );
    this.log('info', 'MEETING_ALTERNATIVE_DRAFTED', meeting, `new options drafted: ${slots.map((x) => slotShortLabel(x, meeting.timezone)).join(' / ')}`);
    return { handled: true, message, parkReason: null };
  }

  private async handleBookedReply(ctx: PlanContext, meeting: MeetingRecord): Promise<PlanOutcome> {
    const s = this.deps.settings.getAll();
    const { candidate, prospect } = ctx;
    const nowIso = this.iso();
    const mctx = this.messageContext(meeting, prospect);
    // A newly shared email address for a meeting booked without one: invite them now.
    if (meeting.attendeeEmail && meeting.invitationStatus !== 'SENT' && meeting.attendeeEmailSource === 'prospect_message' && extractEmails(candidate.inboundText).includes(meeting.attendeeEmail)) {
      const invited = await this.inviteAttendee(meeting.id);
      if (invited.ok && meeting.selectedStart) {
        const text = inviteAckMessage(meeting.attendeeEmail, meeting.selectedStart, mctx);
        const message = ctx.persistDraft(text, 'Acknowledges the email address; the calendar invitation was sent by Google Calendar.', 'invite_ack');
        this.deps.meetings.addProposal({ meetingId: meeting.id, kind: 'invite_ack', slots: [], messageId: message.id, replyCandidateId: candidate.id, expiresAt: null, nowIso });
        return { handled: true, message, parkReason: null };
      }
      return { handled: false };
    }
    if (!meeting.selectedStart || !meeting.selectedEnd) return { handled: false };
    const res = resolveSlotReply({ text: candidate.inboundText, slots: [{ start: meeting.selectedStart, end: meeting.selectedEnd }], now: this.now(), timeZone: meeting.timezone, workingDays: s.meetingWorkingDays, workStart: s.meetingWorkStart, workEnd: s.meetingWorkEnd });
    if (res.kind === 'CANCEL' || res.kind === 'DECLINE') {
      this.deps.meetings.update(meeting.id, { status: 'CANCEL_REQUESTED', cancelReason: res.reason, pendingReplyCandidateId: candidate.id, nextAction: 'The contact asked to cancel: confirm the cancellation in Meetings.' }, { nowIso });
      this.log('info', 'MEETING_CANCEL_REQUESTED', meeting, 'the contact asked to cancel');
      return { handled: true, message: null, parkReason: 'The contact asked to cancel the booked meeting. Cancel it in Meetings; the acknowledgement is drafted after the calendar event is removed.' };
    }
    if (res.kind === 'ALTERNATIVE') {
      this.log('info', 'MEETING_RESCHEDULE_REQUESTED', meeting, 'the contact asked for a different time');
      return this.offerAlternative(ctx, meeting, this.ensureBookedOffer(meeting), res.constraint, res.outsideHours ? 'outside_hours' : res.nonWorkingDay ? 'non_working_day' : 'other', [{ start: meeting.selectedStart, end: meeting.selectedEnd }]);
    }
    // "See you then", a question about the agenda...: the ordinary reply flow answers it.
    return { handled: false };
  }

  /** Booked meetings have no open offer; a reschedule request answers a synthetic "the booked time" round. */
  private ensureBookedOffer(meeting: MeetingRecord): number {
    const latest = this.deps.meetings.latestSentOffer(meeting.id);
    if (latest) return latest.id;
    const p = this.deps.meetings.addProposal({ meetingId: meeting.id, kind: 'proposal', slots: meeting.selectedStart && meeting.selectedEnd ? [{ start: meeting.selectedStart, end: meeting.selectedEnd }] : [], messageId: null, replyCandidateId: null, expiresAt: null, nowIso: this.iso() });
    this.deps.meetings.setProposalStatus(p.id, 'answered');
    return p.id;
  }

  // ===========================================================================
  // availability

  /** Busy time for offering: calendar free/busy + the shared room + slots held by other open proposals. */
  private async busyFor(meetingId: number | null, fromIso: string, toIso: string, opts: { includeHeld: boolean; excludeOwnEvent?: { start: string; end: string } | null }): Promise<BusyInterval[]> {
    const calendarId = this.deps.calendar.status().calendarId;
    if (!calendarId) throw new CalendarError('NOT_CONNECTED', 'No calendar is selected.');
    let busy = await this.deps.calendar.freeBusy(calendarId, fromIso, toIso);
    if (opts.excludeOwnEvent) {
      const own = opts.excludeOwnEvent;
      busy = busy.filter((b) => !(Date.parse(b.start) === Date.parse(own.start) && Date.parse(b.end) === Date.parse(own.end)));
    }
    const room = this.deps.meetings.roomBookings(fromIso, toIso, meetingId).filter((m) => m.selectedStart && m.selectedEnd).map((m) => ({ start: m.selectedStart!, end: m.selectedEnd! }));
    const held = opts.includeHeld ? this.deps.meetings.heldSlots(this.iso(), meetingId) : [];
    return [...busy, ...room, ...held];
  }

  private async findOffer(meetingId: number, constraint: SlotConstraint, count?: number, exclude: MeetingSlot[] = []): Promise<MeetingSlot[]> {
    const s = this.deps.settings.getAll();
    const schedule = this.schedule();
    const from = this.now();
    const to = new Date(from.getTime() + (schedule.lookaheadDays + 1) * 86_400_000);
    const busy = await this.busyFor(meetingId, from.toISOString(), to.toISOString(), { includeHeld: true });
    busy.push(...exclude.map((x) => ({ start: x.start, end: x.end })));
    return findSlots({ now: from, schedule, busy, count: count ?? s.meetingSlotsToOffer, constraint });
  }

  /** Free slots for the operator's reschedule / manual booking picker. */
  async availability(meetingId: number | null, limit = 120): Promise<MeetingSlot[]> {
    const problem = this.calendarProblem();
    if (problem) throw new ValidationError(problem);
    const schedule = this.schedule();
    const from = this.now();
    const to = new Date(from.getTime() + (schedule.lookaheadDays + 1) * 86_400_000);
    const m = meetingId ? this.deps.meetings.get(meetingId) : null;
    const own = m?.calendarEventId && m.selectedStart && m.selectedEnd ? { start: m.selectedStart, end: m.selectedEnd } : null;
    const busy = await this.busyFor(meetingId, from.toISOString(), to.toISOString(), { includeHeld: true, excludeOwnEvent: own });
    return listFreeSlots({ now: from, schedule, busy, limit, noticeHours: BOOKING_MIN_LEAD_MINUTES / 60 });
  }

  // ===========================================================================
  // booking

  private autoBookAllowed(): boolean {
    const s = this.deps.settings.getAll();
    return s.meetingAutoBook && s.meetingAcceptanceConfirmed && !s.pauseAutomation && this.calendarProblem() === null;
  }

  private eventIdFor(meetingId: number, attempt: number): string {
    // base32hex alphabet only (a-v, 0-9), 5-1024 chars: "lp<salt>m<id>a<attempt>".
    return `lp${this.deps.meetings.installSalt()}m${meetingId}a${attempt}`;
  }

  /**
   * Book (create) or move (update) the meeting's calendar event for its
   * selected slot - or `opts.slot` chosen by the operator. Re-checks the
   * schedule rules and the calendar immediately before writing, records the
   * attempt with its event id before the request, and only marks the meeting
   * BOOKED once Google returned the event.
   */
  async book(meetingId: number, opts: { trigger: 'auto' | 'operator'; slot?: MeetingSlot; persist?: PersistMeetingDraft }): Promise<BookResult> {
    const s = this.deps.settings.getAll();
    const nowIso = this.iso();
    let m = this.requireMeeting(meetingId);
    const prospect = this.deps.prospects.get(m.prospectId);
    if (!prospect) throw new NotFoundError(`Prospect #${m.prospectId} was not found.`);
    if (prospect.doNotContact) return { ok: false, code: 'NOT_ALLOWED', message: 'The contact is marked do-not-contact; nothing is booked.' };
    if (opts.trigger === 'auto' && s.pauseAutomation) return { ok: false, code: 'NOT_ALLOWED', message: 'Automation is paused (emergency stop).' };
    const isMove = m.calendarEventId !== null;
    const allowed: MeetingStatus[] = isMove ? ['BOOKED', 'RESCHEDULE_PROPOSED', 'CANCEL_REQUESTED', 'BOOKING_FAILED'] : ['SLOT_SELECTED', 'BOOKING_FAILED', 'PROPOSED', 'INTEREST_DETECTED', 'PROPOSAL_DRAFTED'];
    if (!allowed.includes(m.status)) return { ok: false, code: 'NOT_ALLOWED', message: `The meeting is ${m.status}; it cannot be booked now.` };
    const slot = opts.slot ?? (m.selectedStart && m.selectedEnd ? { start: m.selectedStart, end: m.selectedEnd } : null);
    if (!slot) return { ok: false, code: 'INVALID_SLOT', message: 'No time has been chosen for this meeting.' };
    if (isMove && m.status === 'BOOKED' && m.selectedStart && Date.parse(slot.start) === Date.parse(m.selectedStart)) {
      return { ok: false, code: 'NOT_ALLOWED', message: 'The meeting is already booked for that time; nothing was changed.' };
    }
    if (opts.trigger === 'auto' && !opts.slot && !['SLOT_SELECTED', 'RESCHEDULE_PROPOSED', 'BOOKING_FAILED'].includes(m.status)) return { ok: false, code: 'NOT_ALLOWED', message: 'Automatic booking needs the contact to have chosen a slot.' };

    const schedule = this.schedule();
    const problems = slotScheduleProblems(slot, schedule);
    if (problems.length > 0) return { ok: false, code: 'INVALID_SLOT', message: problems.join(' ') };
    if (Date.parse(slot.start) < this.now().getTime() + BOOKING_MIN_LEAD_MINUTES * MINUTE) return { ok: false, code: 'INVALID_SLOT', message: 'That time is too close (or already past) to book; offer a new time.' };
    const problem = this.calendarProblem();
    if (problem) {
      this.deps.meetings.update(m.id, { failureReason: problem, nextAction: `${problem} Then book again.` }, { nowIso });
      return { ok: false, code: 'NOT_READY', message: problem };
    }
    const cal = this.deps.calendar.status();
    const calendarId = (isMove ? m.calendarId : null) ?? cal.calendarId!;
    const link = this.linkStatus().link!;

    // Recheck availability right before writing (the contact may have answered days later).
    const pad = schedule.bufferMinutes * MINUTE + MINUTE;
    try {
      const own = isMove && m.selectedStart && m.selectedEnd && m.status !== 'RESCHEDULE_PROPOSED' ? { start: m.selectedStart, end: m.selectedEnd } : isMove ? await this.ownEventTimes(m) : null;
      const busy = await this.busyFor(m.id, new Date(Date.parse(slot.start) - pad).toISOString(), new Date(Date.parse(slot.end) + pad).toISOString(), { includeHeld: false, excludeOwnEvent: own });
      if (!slotIsFree(slot, busy, schedule.bufferMinutes)) {
        this.deps.meetings.update(m.id, { failureReason: `${slotShortLabel(slot, m.timezone)} is no longer free.`, nextAction: 'That time was taken in the meantime: offer new times.' }, { nowIso });
        this.log('warning', 'MEETING_SLOT_CONFLICT', m, `${slotShortLabel(slot, m.timezone)} is no longer free; nothing was booked`);
        return { ok: false, code: 'CONFLICT', message: 'That time is no longer free in the calendar.' };
      }
    } catch (err) {
      const msg = describeCalendarError(err);
      this.deps.meetings.update(m.id, { failureReason: msg, nextAction: 'The calendar could not be checked; try booking again.' }, { nowIso });
      return { ok: false, code: 'FAILED', message: `The calendar could not be checked (${msg}); nothing was booked.` };
    }

    const existingEventId = isMove ? (m.calendarEventId as string) : null;
    const attempt = this.deps.meetings.beginAttempt({ meetingId: m.id, operation: isMove ? 'update' : 'create', eventId: (n) => existingEventId ?? this.eventIdFor(m.id, n), calendarId, start: slot.start, end: slot.end, nowIso });
    if (!attempt) return { ok: false, code: 'BUSY', message: 'Another calendar write for this meeting is in progress.' };
    const previousStatus = m.status;
    this.deps.meetings.update(m.id, { status: 'BOOKING', selectedStart: isMove ? m.selectedStart : slot.start, selectedEnd: isMove ? m.selectedEnd : slot.end, calendarId }, { nowIso });
    m = this.requireMeeting(m.id);

    const attendees = m.attendeeEmail ? [{ email: m.attendeeEmail, displayName: prospect.fullName || undefined }] : [];
    const sendUpdates = attendees.length > 0 ? 'all' : 'none';
    let event: CalendarEvent;
    try {
      event = isMove
        ? await this.deps.calendar.patchEvent(calendarId, attempt.eventId, { start: slot.start, end: slot.end, timeZone: m.timezone, attendees: attendees.length ? attendees : undefined }, sendUpdates)
        : await this.deps.calendar.insertEvent(calendarId, this.eventInput(m, prospect, attempt.eventId, slot, link, attendees), sendUpdates);
    } catch (err) {
      const verified = await this.resolveWriteError(err, calendarId, attempt.eventId, slot, isMove);
      if (verified.kind === 'created') {
        event = verified.event;
      } else if (verified.kind === 'unknown') {
        this.deps.meetings.finishAttempt(attempt.id, 'unknown', { code: verified.code, message: verified.message, nowIso: this.iso() });
        this.deps.meetings.update(m.id, { failureReason: verified.message, nextAction: 'The calendar answer was lost: use "Verify booking" (it checks Google by booking id; nothing is created twice).' }, { nowIso: this.iso() });
        this.log('warning', 'MEETING_BOOKING_UNKNOWN', m, `booking outcome unknown (${verified.code}); will be verified by id`);
        return { ok: false, code: 'UNKNOWN', message: 'Google Calendar did not confirm the booking; it will be verified by its id before anything is retried.' };
      } else {
        this.deps.meetings.finishAttempt(attempt.id, 'failed', { code: verified.code, message: verified.message, nowIso: this.iso() });
        this.deps.meetings.update(
          m.id,
          {
            status: isMove ? (previousStatus === 'RESCHEDULE_PROPOSED' ? 'RESCHEDULE_PROPOSED' : 'BOOKED') : 'BOOKING_FAILED',
            selectedStart: isMove ? m.selectedStart : slot.start,
            selectedEnd: isMove ? m.selectedEnd : slot.end,
            invitationStatus: attendees.length && !isMove ? 'FAILED' : m.invitationStatus,
            failureReason: verified.message,
            nextAction: verified.code === 'AUTH_EXPIRED' ? 'Reconnect Google Calendar, then retry the booking.' : 'Nothing was created in the calendar; retry the booking.'
          },
          { nowIso: this.iso() }
        );
        this.log('warning', 'MEETING_BOOKING_FAILED', m, `booking failed (${verified.code}): ${verified.message}; nothing was created`);
        return { ok: false, code: 'FAILED', message: `${verified.message} Nothing was created in the calendar.` };
      }
    }
    return this.completeBooking(m, prospect, attempt.id, event, slot, attendees.length > 0, isMove, opts.persist);
  }

  private async ownEventTimes(m: MeetingRecord): Promise<{ start: string; end: string } | null> {
    if (!m.calendarId || !m.calendarEventId) return null;
    const ev = await this.deps.calendar.getEvent(m.calendarId, m.calendarEventId);
    return ev?.start && ev.end ? { start: ev.start, end: ev.end } : null;
  }

  /** After a failed write: was the event created anyway (duplicate id / lost answer)? */
  private async resolveWriteError(err: unknown, calendarId: string, eventId: string, slot: MeetingSlot, isMove: boolean): Promise<{ kind: 'created'; event: CalendarEvent } | { kind: 'failed' | 'unknown'; code: string; message: string }> {
    const e = err instanceof CalendarError ? err : new CalendarError('NETWORK', err instanceof Error ? err.message : 'Unexpected calendar error.');
    if (e.code === 'DUPLICATE' || e.outcomeUnknown) {
      try {
        const existing = await this.deps.calendar.getEvent(calendarId, eventId);
        if (existing && existing.status !== 'cancelled' && existing.start && Date.parse(existing.start) === Date.parse(slot.start)) return { kind: 'created', event: existing };
        if (e.code === 'DUPLICATE') return { kind: 'failed', code: 'DUPLICATE_MISMATCH', message: 'A calendar event with this booking id exists with different details; check the calendar.' };
        if (!existing || isMove) return { kind: 'failed', code: e.code, message: `${e.message} (verified: not booked)` };
        return { kind: 'failed', code: e.code, message: e.message };
      } catch (verifyErr) {
        return { kind: 'unknown', code: e.code, message: `${e.message}; the result could not be verified (${describeCalendarError(verifyErr)}).` };
      }
    }
    return { kind: 'failed', code: e.code, message: e.message };
  }

  private completeBooking(m: MeetingRecord, prospect: ProspectRecord, attemptId: number, event: CalendarEvent, slot: MeetingSlot, withAttendee: boolean, isMove: boolean, persist?: PersistMeetingDraft): BookResult {
    const nowIso = this.iso();
    const s = this.deps.settings.getAll();
    this.deps.meetings.finishAttempt(attemptId, 'succeeded', { nowIso });
    const invitation: MeetingInvitationStatus = withAttendee ? 'SENT' : 'NOT_SENT_NO_EMAIL';
    this.deps.meetings.update(
      m.id,
      {
        status: 'BOOKED',
        selectedStart: slot.start,
        selectedEnd: slot.end,
        calendarEventId: event.id,
        calendarEventLink: event.htmlLink,
        invitationStatus: isMove && !withAttendee ? m.invitationStatus : invitation,
        meetingLink: this.linkStatus().link,
        bookedAt: m.bookedAt ?? nowIso,
        rescheduleCount: isMove ? m.rescheduleCount + 1 : m.rescheduleCount,
        failureReason: null,
        nextAction: null
      },
      { nowIso }
    );
    this.supersedeDrafted(m.id, 'The meeting was booked.');
    const booked = this.requireMeeting(m.id);
    this.log('info', isMove ? 'MEETING_RESCHEDULED' : 'MEETING_BOOKED', booked, `${isMove ? 'moved to' : 'booked for'} ${slotShortLabel(slot, booked.timezone)} (Google Calendar event confirmed; invitation ${withAttendee ? 'sent to the verified email' : 'not sent - no verified email'})`);

    const text = confirmationMessage({
      ...this.messageContext(booked, prospect),
      start: slot.start,
      meetingLink: booked.meetingLink!,
      agendaLine: agendaSentence(s.meetingAgenda),
      invitation: booked.invitationStatus,
      attendeeEmail: booked.attendeeEmail,
      rescheduled: isMove
    });
    const required = [slotLabel(slot.start, booked.timezone, booked.prospectTimezone), booked.meetingLink!];
    const message = checkMeetingMessage(text, required).ok ? this.attachConfirmation(booked, text, persist) : null;
    if (message) {
      this.deps.meetings.addProposal({ meetingId: booked.id, kind: 'confirmation', slots: [slot], messageId: message.id, replyCandidateId: booked.pendingReplyCandidateId, expiresAt: null, nowIso });
      this.deps.meetings.update(booked.id, { confirmationStatus: 'DRAFTED', confirmationMessageId: message.id, manualMessage: null, pendingReplyCandidateId: null, nextAction: this.approvalNextAction('confirmation') }, { nowIso });
    } else {
      this.deps.meetings.update(booked.id, { confirmationStatus: 'MANUAL', manualMessage: text, pendingReplyCandidateId: null, nextAction: 'No unanswered LinkedIn message to attach the confirmation to: send the prepared text on LinkedIn yourself.' }, { nowIso });
    }
    return { ok: true, meeting: this.requireMeeting(booked.id), message: isMove ? 'Meeting moved in Google Calendar.' : 'Meeting booked in Google Calendar.' };
  }

  private attachConfirmation(m: MeetingRecord, text: string, persist?: PersistMeetingDraft): MessageRecord | null {
    const reasoning = `Booking confirmation for meeting #${m.id} (Google Calendar event confirmed).`;
    if (persist) return persist(text, reasoning, 'confirmation');
    if (!m.pendingReplyCandidateId) return null;
    return this.deps.attachDraft(m.pendingReplyCandidateId, text, reasoning, 'confirmation');
  }

  private eventInput(m: MeetingRecord, prospect: ProspectRecord, eventId: string, slot: MeetingSlot, link: string, attendees: { email: string; displayName?: string }[]) {
    const s = this.deps.settings.getAll();
    const agenda = s.meetingAgenda
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => `- ${l.replace(/^[-*]\s*/, '')}`);
    const name = prospect.fullName || 'LinkedIn contact';
    const who = `${name}${prospect.companyName ? ` (${prospect.companyName})` : ''}`;
    return {
      id: eventId,
      summary: `Partnership Discussion – ${name}`,
      // No tokens, credentials or internal debugging data: only what the attendee and the operator need.
      description: [
        'Meeting arranged through LinkProspect Agent.',
        '',
        `Prospect: ${who}`,
        'Purpose: Partnership discussion',
        `Duration: ${m.durationMinutes} minutes`,
        `Timezone: ${m.timezone}`,
        `LinkedIn prospect: ${prospect.linkedinProfileUrl}`,
        `Reference: LinkProspect meeting #${m.id}, prospect #${prospect.id}${m.conversationId ? `, conversation #${m.conversationId}` : ''}`,
        '',
        'Agenda:',
        ...agenda,
        '',
        `Google Meet: ${link}`,
        '',
        attendees.length ? `Calendar invitation: sent to ${attendees[0].email}.` : 'Calendar invitation: not sent (no verified email for the contact); the meeting link was shared on LinkedIn.'
      ].join('\n'),
      location: link,
      start: slot.start,
      end: slot.end,
      timeZone: m.timezone,
      attendees,
      privateProperties: { linkprospectMeetingId: String(m.id), linkprospectProspectId: String(prospect.id), ...(m.conversationId ? { linkprospectConversationId: String(m.conversationId) } : {}), linkprospectSource: 'linkprospect-agent' },
      ...(s.meetingRemindersEnabled ? { reminderMinutes: s.meetingReminderOffsetsMinutes } : {})
    };
  }

  /** Re-check a booking whose outcome is unknown (lost answer, app stopped) by its event id. Never creates anything. */
  async verifyBooking(meetingId: number): Promise<MeetingActionResult> {
    const m = this.requireMeeting(meetingId);
    const attempt = this.deps.meetings.inFlightAttempt(m.id);
    if (!attempt) return { meeting: this.toItem(m), message: 'No booking is waiting for verification.' };
    const outcome = await this.verifyAttempt({ ...attempt, calendarId: this.deps.meetings.attemptCalendar(attempt.id) ?? m.calendarId ?? '' });
    return { meeting: this.toItem(this.requireMeeting(m.id)), message: outcome };
  }

  private async verifyAttempt(attempt: { id: number; meetingId: number; eventId: string; operation: string; start: string | null; end: string | null; calendarId: string }): Promise<string> {
    const nowIso = this.iso();
    const m = this.deps.meetings.get(attempt.meetingId);
    if (!m) return 'The meeting no longer exists.';
    const prospect = this.deps.prospects.get(m.prospectId);
    if (!prospect) return 'The prospect no longer exists.';
    let event: CalendarEvent | null;
    try {
      event = await this.deps.calendar.getEvent(attempt.calendarId, attempt.eventId);
    } catch (err) {
      this.deps.meetings.finishAttempt(attempt.id, 'unknown', { code: 'VERIFY_FAILED', message: describeCalendarError(err), nowIso });
      this.deps.meetings.update(m.id, { status: 'BOOKING', nextAction: 'Verify the booking once Google Calendar is reachable (nothing is created twice).' }, { nowIso });
      return `Google Calendar could not be reached to verify the booking (${describeCalendarError(err)}); it stays pending verification.`;
    }
    const slot = attempt.start && attempt.end ? { start: attempt.start, end: attempt.end } : null;
    const matches = event && event.status !== 'cancelled' && slot && event.start && Date.parse(event.start) === Date.parse(slot.start);
    if (attempt.operation === 'create' || attempt.operation === 'update') {
      if (matches && slot) {
        const withAttendee = event!.attendees.some((a) => a.email.toLowerCase() === (m.attendeeEmail ?? '').toLowerCase());
        this.completeBooking(m, prospect, attempt.id, event!, slot, withAttendee, attempt.operation === 'update');
        return 'Verified: the event exists in Google Calendar; the meeting is booked.';
      }
      this.deps.meetings.finishAttempt(attempt.id, 'failed', { code: 'NOT_CREATED', message: 'Verified by id: the event was not created.', nowIso });
      this.deps.meetings.update(m.id, { status: attempt.operation === 'update' ? 'BOOKED' : 'BOOKING_FAILED', failureReason: 'The booking did not complete (verified: nothing was created). Retry it.', nextAction: 'Retry the booking.' }, { nowIso });
      this.log('warning', 'MEETING_BOOKING_VERIFIED_ABSENT', m, 'verified by id that the interrupted booking created nothing');
      return 'Verified: nothing was created. You can retry the booking safely.';
    }
    this.deps.meetings.finishAttempt(attempt.id, event && event.status !== 'cancelled' ? 'failed' : 'succeeded', { nowIso });
    return 'Verified.';
  }

  /** After a restart: every write left in flight is verified by its event id; nothing is re-sent blindly. */
  async recoverAfterRestart(): Promise<number> {
    // Reminders that came due while the app was closed are prepared now (or skipped if the meeting has started).
    this.processReminders();
    let n = 0;
    for (const a of this.deps.meetings.allInFlightAttempts()) {
      n++;
      if (this.deps.calendar.status().state !== 'CONNECTED') {
        this.deps.meetings.finishAttempt(a.id, 'unknown', { code: 'APP_RESTARTED', message: 'The app stopped during a calendar write; verify it once Google Calendar is connected.', nowIso: this.iso() });
        const m = this.deps.meetings.get(a.meetingId);
        if (m) this.deps.meetings.update(m.id, { status: 'BOOKING', nextAction: 'The app stopped during booking: connect Google Calendar and use "Verify booking".' }, { nowIso: this.iso() });
        continue;
      }
      await this.verifyAttempt(a);
    }
    return n;
  }

  // ===========================================================================
  // attendee, cancellation, operator actions

  private captureEmail(m: MeetingRecord, inboundText: string): void {
    if (m.attendeeEmail) return;
    const emails = extractEmails(inboundText);
    if (emails.length !== 1) return; // several addresses: the operator picks one
    this.deps.meetings.update(m.id, { attendeeEmail: emails[0], attendeeEmailSource: 'prospect_message' }, { nowIso: this.iso() });
    this.log('info', 'MEETING_EMAIL_CAPTURED', m, 'the contact shared an email address in the conversation; it will receive the calendar invitation');
  }

  /** Add the verified attendee to an already booked event (Google sends the invitation). */
  private async inviteAttendee(meetingId: number): Promise<{ ok: boolean; message: string }> {
    const m = this.requireMeeting(meetingId);
    if (!m.attendeeEmail || !m.calendarId || !m.calendarEventId) return { ok: false, message: 'Nothing to invite.' };
    const prospect = this.deps.prospects.get(m.prospectId);
    const attempt = this.deps.meetings.beginAttempt({ meetingId: m.id, operation: 'attendee', eventId: () => m.calendarEventId!, calendarId: m.calendarId, start: m.selectedStart, end: m.selectedEnd, nowIso: this.iso() });
    if (!attempt) return { ok: false, message: 'Another calendar write is in progress.' };
    try {
      await this.deps.calendar.patchEvent(m.calendarId, m.calendarEventId, { attendees: [{ email: m.attendeeEmail, displayName: prospect?.fullName || undefined }] }, 'all');
      this.deps.meetings.finishAttempt(attempt.id, 'succeeded', { nowIso: this.iso() });
      this.deps.meetings.update(m.id, { invitationStatus: 'SENT' }, { nowIso: this.iso() });
      this.log('info', 'MEETING_INVITATION_SENT', m, 'calendar invitation sent to the verified email (Google Calendar confirmed the update)');
      return { ok: true, message: 'Invitation sent.' };
    } catch (err) {
      const msg = describeCalendarError(err);
      this.deps.meetings.finishAttempt(attempt.id, 'failed', { code: err instanceof CalendarError ? err.code : 'ERROR', message: msg, nowIso: this.iso() });
      this.deps.meetings.update(m.id, { invitationStatus: 'FAILED', failureReason: msg }, { nowIso: this.iso() });
      return { ok: false, message: msg };
    }
  }

  async setAttendee(meetingId: number, email: string | null): Promise<MeetingActionResult> {
    const m = this.requireMeeting(meetingId);
    const clean = email?.trim().toLowerCase() || null;
    if (clean && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) throw new ValidationError('That is not a valid email address.');
    this.deps.meetings.update(m.id, { attendeeEmail: clean, attendeeEmailSource: clean ? 'operator' : null, invitationStatus: clean ? m.invitationStatus : m.calendarEventId ? 'NOT_SENT_NO_EMAIL' : 'NONE' }, { nowIso: this.iso() });
    this.log('info', 'MEETING_EMAIL_SET', m, clean ? 'attendee email set by the operator (verified)' : 'attendee email removed');
    let message = clean ? 'Email saved; it will receive the invitation when the meeting is booked.' : 'Email removed.';
    if (clean && m.status === 'BOOKED') {
      const r = await this.inviteAttendee(m.id);
      message = r.ok ? 'Email saved and the calendar invitation was sent.' : `Email saved, but the invitation could not be sent: ${r.message}`;
    }
    return { meeting: this.toItem(this.requireMeeting(m.id)), message };
  }

  setProspectTimezone(meetingId: number, timeZone: string | null): MeetingActionResult {
    const m = this.requireMeeting(meetingId);
    if (timeZone && !isValidTimeZoneName(timeZone)) throw new ValidationError(`Unknown timezone "${timeZone}".`);
    this.deps.meetings.update(m.id, { prospectTimezone: timeZone }, { nowIso: this.iso() });
    return { meeting: this.toItem(this.requireMeeting(m.id)), message: timeZone ? 'Contact timezone saved; messages show their local time too.' : 'Contact timezone cleared.' };
  }

  async operatorBook(meetingId: number, slot: MeetingSlot | null): Promise<MeetingActionResult> {
    const m = this.requireMeeting(meetingId);
    if (this.deps.meetings.inFlightAttempt(m.id)) throw new ConflictError('A calendar write for this meeting is still being verified; use "Verify booking" first.');
    const result = await this.book(m.id, { trigger: 'operator', slot: slot ?? undefined });
    if (!result.ok) throw new ConflictError(result.message);
    return { meeting: this.toItem(result.meeting), message: result.message };
  }

  /** Operator cancellation: the calendar event is deleted (attendees notified by Google); the LinkedIn acknowledgement goes through approval. */
  async cancel(meetingId: number, reason: string | null): Promise<MeetingActionResult> {
    const m = this.requireMeeting(meetingId);
    if (['CANCELLED', 'DECLINED', 'COMPLETED'].includes(m.status)) throw new ConflictError(`The meeting is already ${m.status}.`);
    if (this.deps.meetings.inFlightAttempt(m.id)) throw new ConflictError('A calendar write for this meeting is still being verified; use "Verify booking" first.');
    const nowIso = this.iso();
    if (m.calendarEventId && m.calendarId) {
      const attempt = this.deps.meetings.beginAttempt({ meetingId: m.id, operation: 'cancel', eventId: () => m.calendarEventId!, calendarId: m.calendarId, start: m.selectedStart, end: m.selectedEnd, nowIso });
      if (!attempt) throw new ConflictError('Another calendar write for this meeting is in progress.');
      try {
        await this.deps.calendar.deleteEvent(m.calendarId, m.calendarEventId, m.invitationStatus === 'SENT' ? 'all' : 'none');
        this.deps.meetings.finishAttempt(attempt.id, 'succeeded', { nowIso: this.iso() });
      } catch (err) {
        const msg = describeCalendarError(err);
        this.deps.meetings.finishAttempt(attempt.id, 'failed', { code: err instanceof CalendarError ? err.code : 'ERROR', message: msg, nowIso: this.iso() });
        throw new ConflictError(`The calendar event could not be removed (${msg}); the meeting is unchanged.`);
      }
    }
    this.supersedeDrafted(m.id, 'The meeting was cancelled.');
    const prospect = this.deps.prospects.get(m.prospectId);
    let manual: string | null = null;
    let confirmation = m.confirmationStatus;
    if (prospect && !prospect.doNotContact) {
      const text = cancelAckMessage(m.calendarEventId ? m.selectedStart : null, this.messageContext(m, prospect));
      const attached = m.pendingReplyCandidateId ? this.deps.attachDraft(m.pendingReplyCandidateId, text, `Acknowledges the cancellation of meeting #${m.id}.`, 'cancel_ack') : null;
      if (attached) this.deps.meetings.addProposal({ meetingId: m.id, kind: 'cancel_ack', slots: [], messageId: attached.id, replyCandidateId: m.pendingReplyCandidateId, expiresAt: null, nowIso });
      else if (m.calendarEventId) {
        manual = text;
        confirmation = 'MANUAL';
      }
    }
    this.deps.meetings.update(m.id, { status: 'CANCELLED', cancelledAt: nowIso, cancelReason: reason ?? m.cancelReason ?? 'Cancelled by the operator.', manualMessage: manual, confirmationStatus: confirmation, pendingReplyCandidateId: null, nextAction: manual ? 'Let the contact know on LinkedIn (text prepared below).' : null }, { nowIso });
    this.log('info', 'MEETING_CANCELLED', m, `cancelled${m.calendarEventId ? ' and removed from Google Calendar' : ''}${reason ? ` (${reason})` : ''}`);
    return { meeting: this.toItem(this.requireMeeting(m.id)), message: m.calendarEventId ? 'Meeting cancelled and removed from Google Calendar.' : 'Meeting closed.' };
  }

  /** Stop all meeting automation for this contact (no calendar change). */
  close(meetingId: number): MeetingActionResult {
    const m = this.requireMeeting(meetingId);
    if (m.calendarEventId && ['BOOKED', 'RESCHEDULE_PROPOSED', 'CANCEL_REQUESTED'].includes(m.status)) throw new ConflictError('This meeting is booked: cancel it instead (that also removes the calendar event).');
    this.supersedeDrafted(m.id, 'Closed by the operator.');
    this.deps.meetings.update(m.id, { status: 'DECLINED', autoBlocked: true, nextAction: null, cancelReason: 'Closed by the operator.' }, { nowIso: this.iso() });
    this.log('info', 'MEETING_CLOSED', m, 'closed by the operator; no further automatic proposals');
    return { meeting: this.toItem(this.requireMeeting(m.id)), message: 'Meeting closed; no further automatic proposals for this contact.' };
  }

  markLinkVerified(): MeetingLinkStatus {
    const link = this.linkStatus();
    if (!link.valid) throw new ValidationError(link.problem ?? 'No valid meeting link is configured.');
    this.deps.settings.update({ meetingLinkVerifiedAt: this.iso() });
    this.deps.activity.info('meetings', 'MEETING_LINK_VERIFIED', 'The operator confirmed the reusable meeting link opens a working meeting room.');
    return this.linkStatus();
  }

  // ===========================================================================
  // calendar connection (operator)

  connectCalendar(): Promise<CalendarConnectionStatus> {
    if (!this.connectPromise) {
      this.connectPromise = this.deps.calendar.connect().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  async listCalendars(): Promise<CalendarSummary[]> {
    return this.deps.calendar.listCalendars();
  }

  async selectCalendar(calendarId: string): Promise<CalendarConnectionStatus> {
    const calendars = await this.deps.calendar.listCalendars();
    const chosen = calendars.find((c) => c.id === calendarId);
    if (!chosen) throw new ValidationError('That calendar is not one the connected account owns.');
    this.deps.settings.update({ googleCalendarId: chosen.id, googleCalendarName: chosen.name });
    this.deps.activity.info('meetings', 'GOOGLE_CALENDAR_SELECTED', `Meetings will be booked in the calendar "${chosen.name}".`);
    return this.deps.calendar.status();
  }

  // ===========================================================================
  // status refresh (scheduler cycle, list views)

  /** Bring meeting state in line with what happened to its messages and the clock. Database only. */
  refresh(): void {
    for (const p of this.deps.meetings.draftedProposals()) {
      const m = this.deps.meetings.get(p.meetingId);
      if (m) this.refreshMeeting(m);
    }
    const nowMs = this.now().getTime();
    for (const m of this.deps.meetings.listByStatus(['BOOKED'])) {
      if (m.selectedEnd && Date.parse(m.selectedEnd) < nowMs) {
        this.deps.meetings.update(m.id, { status: 'COMPLETED', completedAt: m.selectedEnd, nextAction: null }, { nowIso: this.iso(), fromStatuses: ['BOOKED'] });
        this.log('info', 'MEETING_COMPLETED', m, 'the meeting time has passed');
      }
    }
    this.processReminders();
  }

  // ===========================================================================
  // last check before a meeting message is sent

  /**
   * Why a drafted meeting message must not be sent any more, or null. Offered times must still be at least an hour
   * ahead and free on the live calendar; a confirmation must match a booking that still stands. An operator's edited
   * text is checked only for the times it still contains. Fails closed when the calendar cannot be read.
   */
  async messageProblem(replyCandidateId: number, text: string, edited: boolean): Promise<string | null> {
    for (const p of this.deps.meetings.draftedForCandidate(replyCandidateId)) {
      const m = this.deps.meetings.get(p.meetingId);
      if (!m) continue;
      const slots = p.slots.filter((x) => !edited || text.includes(slotLabel(x.start, m.timezone)) || text.includes(slotLabel(x.start, m.timezone, m.prospectTimezone)));
      if (slots.length === 0) continue;
      if (p.kind === 'confirmation') {
        if (m.status !== 'BOOKED' || m.selectedStart !== slots[0].start) return 'The booking this confirms no longer stands.';
        if (Date.parse(slots[0].start) <= this.now().getTime()) return 'The meeting this confirms has already started.';
        continue;
      }
      if (!['proposal', 'clarification', 'alternative', 'single_confirm'].includes(p.kind)) continue;
      const label = (x: MeetingSlot): string => slotShortLabel(x, m.timezone);
      const past = slots.find((x) => Date.parse(x.start) < this.now().getTime() + BOOKING_MIN_LEAD_MINUTES * 60_000);
      if (past) return `An offered time (${label(past)}) has passed or is too close.`;
      const problem = this.calendarProblem();
      if (problem) return `The offered times cannot be checked: ${problem}`;
      const schedule = this.schedule();
      const pad = schedule.bufferMinutes * 60_000;
      const starts = slots.map((x) => Date.parse(x.start));
      const ends = slots.map((x) => Date.parse(x.end));
      try {
        const own = m.calendarEventId && m.selectedStart && m.selectedEnd ? { start: m.selectedStart, end: m.selectedEnd } : null;
        const busy = await this.busyFor(m.id, new Date(Math.min(...starts) - pad).toISOString(), new Date(Math.max(...ends) + pad).toISOString(), { includeHeld: false, excludeOwnEvent: own });
        const taken = slots.find((x) => !slotIsFree(x, busy, schedule.bufferMinutes));
        if (taken) return `An offered time (${label(taken)}) is no longer free in the calendar.`;
      } catch (err) {
        return `The offered times cannot be checked (${describeCalendarError(err)}).`;
      }
    }
    return null;
  }

  // ===========================================================================
  // reminders (persistent, database only: nothing is sent from here)

  /**
   * Keeps reminder rows in line with the bookings and prepares the ones that came due. Database only and
   * idempotent (UNIQUE rows, compare-and-set status changes), so it is safe on every scheduler tick, at start-up and
   * on every page refresh, whether or not a campaign runs. A reminder is bound to the meeting start it was made
   * for: a moved meeting skips the old ones; a cancelled / declined / completed meeting skips all unsent ones; a
   * reminder is never prepared once the meeting has started. Delivery on LinkedIn is the operator's (the text is
   * shown as due, then "Mark sent"); Google Calendar's own reminders are set on the event at booking time.
   */
  processReminders(): { scheduled: number; due: number; skipped: number } {
    const s = this.deps.settings.getAll();
    const nowIso = this.iso();
    const nowMs = this.now().getTime();
    let scheduled = 0;
    let due = 0;
    let skipped = this.deps.meetings.skipRemindersOfInactiveMeetings(REMINDER_VALID_STATUSES, nowIso);
    if (s.meetingRemindersEnabled) {
      for (const m of this.deps.meetings.listByStatus(REMINDER_VALID_STATUSES)) {
        if (!m.selectedStart || !m.calendarEventId) continue;
        skipped += this.deps.meetings.skipReminders(m.id, 'The meeting was moved; a reminder for the new time replaces this one.', nowIso, m.selectedStart);
        const start = m.selectedStart;
        const future = s.meetingReminderOffsetsMinutes.filter((o) => Date.parse(start) - o * 60_000 > Date.parse(m.bookedAt ?? nowIso));
        const created = this.deps.meetings.ensureReminders(m.id, start, future, nowIso);
        if (created > 0) {
          scheduled += created;
          this.log('info', 'MEETING_REMINDERS_SCHEDULED', m, `${created} reminder(s) scheduled for ${slotShortLabel({ start, end: m.selectedEnd ?? start }, m.timezone)} (${future.map(offsetLabel).join(', ')} before)`);
        }
      }
    }
    for (const r of this.deps.meetings.pendingRemindersDue(nowIso)) {
      const m = this.deps.meetings.get(r.meetingId);
      const invalid =
        !m || !REMINDER_VALID_STATUSES.includes(m.status) || m.selectedStart !== r.meetingStart
          ? 'The booking is no longer valid for this time.'
          : Date.parse(r.meetingStart) <= nowMs
            ? 'The meeting had already started.'
            : !s.meetingRemindersEnabled
              ? 'Reminders are switched off.'
              : null;
      if (invalid || !m) {
        if (this.deps.meetings.setReminderStatus(r.id, 'SKIPPED', ['PENDING'], { reason: invalid }, nowIso)) skipped++;
        continue;
      }
      const text = this.reminderText(m, r.offsetMinutes);
      if (this.deps.meetings.setReminderStatus(r.id, 'DUE', ['PENDING'], { messageText: text, dueNoticedAt: nowIso, reason: null }, nowIso)) {
        due++;
        this.log('info', 'MEETING_REMINDER_DUE', m, `${offsetLabel(r.offsetMinutes)} reminder is due: send it on LinkedIn (Meetings > Reminders due), then mark it sent`);
      }
    }
    // A prepared reminder that was not sent before the meeting started is no longer useful.
    for (const r of this.deps.meetings.dueReminders()) {
      if (Date.parse(r.meetingStart) <= nowMs && this.deps.meetings.setReminderStatus(r.id, 'SKIPPED', ['DUE'], { reason: 'Not sent before the meeting started.' }, nowIso)) skipped++;
    }
    return { scheduled, due, skipped };
  }

  private reminderText(m: MeetingRecord, offsetMinutes: number): string {
    const prospect = this.deps.prospects.get(m.prospectId);
    const first = prospect?.firstName?.trim();
    const when = slotLabel(m.selectedStart as string, m.timezone, m.prospectTimezone);
    const link = m.meetingLink ?? this.linkStatus().link ?? '';
    const lead = offsetMinutes >= 1440 ? 'a quick reminder of our call' : 'a quick reminder that our call starts soon';
    return `Hi${first ? ` ${first}` : ''}, ${lead}: ${when} (${m.durationMinutes} minutes). Here is the meeting link: ${link}. Looking forward to speaking with you.`;
  }

  /** Operator: the reminder was sent on LinkedIn. */
  markReminderSent(reminderId: number): MeetingReminder {
    const r = this.deps.meetings.reminder(reminderId);
    if (!r) throw new NotFoundError(`Reminder #${reminderId} was not found.`);
    if (!this.deps.meetings.setReminderStatus(r.id, 'SENT', ['DUE'], { sentAt: this.iso(), reason: 'Sent by the operator on LinkedIn.' }, this.iso())) {
      throw new ValidationError(`This reminder is ${r.status}; only a due reminder can be marked sent.`);
    }
    const m = this.deps.meetings.get(r.meetingId);
    if (m) this.log('info', 'MEETING_REMINDER_SENT', m, `${offsetLabel(r.offsetMinutes)} reminder marked sent by the operator`);
    return this.deps.meetings.reminder(r.id) as MeetingReminder;
  }

  /** Operator: do not send this reminder. */
  skipReminder(reminderId: number): MeetingReminder {
    const r = this.deps.meetings.reminder(reminderId);
    if (!r) throw new NotFoundError(`Reminder #${reminderId} was not found.`);
    if (!this.deps.meetings.setReminderStatus(r.id, 'SKIPPED', ['PENDING', 'DUE'], { reason: 'Skipped by the operator.' }, this.iso())) {
      throw new ValidationError(`This reminder is already ${r.status}.`);
    }
    const m = this.deps.meetings.get(r.meetingId);
    if (m) this.log('info', 'MEETING_REMINDER_SKIPPED', m, `${offsetLabel(r.offsetMinutes)} reminder skipped by the operator`);
    return this.deps.meetings.reminder(r.id) as MeetingReminder;
  }

  dueReminders(): DueMeetingReminder[] {
    this.refresh();
    return this.deps.meetings.dueReminders();
  }

  private refreshMeeting(m: MeetingRecord): void {
    for (const p of this.deps.meetings.proposals(m.id).filter((x) => x.status === 'drafted')) {
      if (!p.messageId) continue;
      const msg = this.deps.messages.get(p.messageId);
      if (!msg) continue;
      if (msg.status === 'sent') {
        this.onDelivered(m, p.id, p.kind, msg.sentAt ?? this.iso(), false);
        continue;
      }
      if (msg.status !== 'superseded' && msg.status !== 'rejected') continue;
      // Withdrawn: did the operator send their own edited text for the same reply instead?
      const cand = p.replyCandidateId ? this.deps.candidates.get(p.replyCandidateId) : null;
      const sentInstead = cand?.status === 'SENT' && cand.draftMessageId && cand.draftMessageId !== p.messageId ? this.deps.messages.get(cand.draftMessageId) : null;
      const prospect = this.deps.prospects.get(m.prospectId);
      const required = prospect ? (OFFER_KINDS.includes(p.kind) ? labels(p.slots, this.messageContext(m, prospect)) : p.kind === 'confirmation' && m.meetingLink && m.selectedStart ? [m.meetingLink] : []) : [];
      if (sentInstead && sentInstead.status === 'sent' && required.length > 0 && required.every((r) => sentInstead.messageText.includes(r))) {
        this.deps.meetings.setProposalStatus(p.id, 'drafted', { messageId: sentInstead.id });
        this.onDelivered(m, p.id, p.kind, sentInstead.sentAt ?? this.iso(), true);
        continue;
      }
      this.deps.meetings.setProposalStatus(p.id, 'superseded');
      const rejected = cand?.status === 'SKIPPED' && /rejected by the operator/i.test(cand.statusReason ?? '');
      if (p.kind === 'proposal' && m.status === 'PROPOSAL_DRAFTED') {
        this.deps.meetings.update(m.id, { status: 'INTEREST_DETECTED', autoBlocked: rejected || m.autoBlocked, nextAction: rejected ? 'The proposal was rejected in Approvals; no automatic proposal will be made again for this contact.' : 'The proposal was not sent (the conversation moved on).' }, { nowIso: this.iso(), fromStatuses: ['PROPOSAL_DRAFTED'] });
        this.log('info', 'MEETING_PROPOSAL_WITHDRAWN', m, rejected ? 'proposal rejected by the operator' : 'proposal not sent (conversation moved on)');
      } else if (p.kind === 'confirmation' && m.confirmationStatus === 'DRAFTED') {
        this.deps.meetings.update(m.id, { confirmationStatus: 'WITHDRAWN', manualMessage: msg.messageText, nextAction: 'The LinkedIn confirmation was not sent: send the prepared text yourself.' }, { nowIso: this.iso() });
      }
    }
  }

  private onDelivered(m: MeetingRecord, proposalId: number, kind: MeetingMessageKind, sentAt: string, edited: boolean): void {
    this.deps.meetings.setProposalStatus(proposalId, 'sent', { sentAt });
    const nowIso = this.iso();
    if (kind === 'proposal' && m.status === 'PROPOSAL_DRAFTED') {
      this.deps.meetings.update(m.id, { status: 'PROPOSED', nextAction: 'Waiting for the contact to choose a time.' }, { nowIso, fromStatuses: ['PROPOSAL_DRAFTED'] });
      this.log('info', 'MEETING_PROPOSED', m, `proposal delivered on LinkedIn${edited ? ' (operator-edited text)' : ''}`);
    } else if (OFFER_KINDS.includes(kind)) {
      this.deps.meetings.update(m.id, { nextAction: 'Waiting for the contact to choose a time.' }, { nowIso });
    } else if (kind === 'confirmation') {
      this.deps.meetings.update(m.id, { confirmationStatus: edited ? 'SENT_EDITED' : 'SENT', nextAction: null }, { nowIso });
      this.log('info', 'MEETING_CONFIRMATION_SENT', m, `LinkedIn confirmation delivered${edited ? ' (operator-edited text)' : ''}`);
    }
  }

  /**
   * Scheduler hook (RUNNING campaign only): refresh state and - only after
   * supervised acceptance and with approval switched off for meeting
   * messages - record the approval of pending meeting drafts so the scheduler
   * sends them in its normal paced slot. Never sends anything itself.
   */
  async cycle(): Promise<number> {
    this.refresh();
    const s = this.deps.settings.getAll();
    if (s.meetingRequireApproval || !s.meetingAcceptanceConfirmed || s.pauseAutomation || !this.deps.autoApprove || !this.deps.pendingMeetingApprovals) return 0;
    let approved = 0;
    for (const a of this.deps.pendingMeetingApprovals()) {
      if (!a.draftMessageId) continue;
      const msg = this.deps.messages.get(a.draftMessageId);
      const kind = meetingKindOf(msg);
      if (!msg || !kind || !AUTO_APPROVABLE.includes(kind)) continue;
      const prospect = this.deps.prospects.get(msg.prospectId);
      if (!prospect || prospect.doNotContact) continue;
      try {
        await this.deps.autoApprove(a.approvalId);
        approved++;
      } catch {
        // Conflicts (moved-on conversation, expired) are recorded on the approval itself.
      }
    }
    return approved;
  }

  // ===========================================================================
  // reading

  overview(): MeetingOverview {
    this.refresh();
    const s = this.deps.settings.getAll();
    const notes: string[] = [];
    const problem = this.calendarProblem();
    if (problem) notes.push(problem);
    if (!s.meetingAutoPropose) notes.push('Automatic meeting proposals are off.');
    if (!s.autoReplyToInbound) notes.push('Automatic reply drafting is off: meeting replies are drafted when you generate a suggestion in Approvals (or by the scheduler for meeting matters only).');
    if (!s.meetingAutoBook) notes.push('Automatic booking is off: book chosen times from this page.');
    if (s.meetingRequireApproval) notes.push('Every meeting message waits for your approval in Approvals.');
    if (this.linkStatus().reminderDue) notes.push('Open the meeting link once and confirm it still works ("Mark link verified").');
    return { stats: this.stats(), calendar: this.deps.calendar.status(), link: this.linkStatus(), automationNotes: notes };
  }

  stats(): MeetingStats {
    const c = this.deps.meetings.countsByStatus();
    const n = (...statuses: MeetingStatus[]): number => statuses.reduce((sum, st) => sum + (c[st] ?? 0), 0);
    const tz = this.deps.settings.get('meetingTimezone');
    const today = localDateKey(this.now(), tz);
    const [y, mo, d] = today.split('-').map(Number);
    const dayStart = zonedTimeToUtc(y, mo, d, 0, 0, tz).toISOString();
    const dayEnd = new Date(Date.parse(dayStart) + 86_400_000).toISOString();
    return {
      proposed: n('PROPOSAL_DRAFTED'),
      awaitingConfirmation: n('PROPOSED', 'RESCHEDULE_PROPOSED'),
      awaitingBooking: n('SLOT_SELECTED', 'BOOKING'),
      booked: n('BOOKED', 'RESCHEDULE_PROPOSED', 'CANCEL_REQUESTED'),
      bookedToday: this.deps.meetings.countWhere('booked_at >= @a AND booked_at < @b AND status IN (\'BOOKED\',\'RESCHEDULE_PROPOSED\',\'CANCEL_REQUESTED\',\'COMPLETED\')', { a: dayStart, b: dayEnd }),
      upcoming: this.deps.meetings.countWhere("status IN ('BOOKED','RESCHEDULE_PROPOSED','CANCEL_REQUESTED') AND selected_start > @now", { now: this.iso() }),
      completed: n('COMPLETED'),
      cancelled: n('CANCELLED'),
      rescheduled: this.deps.meetings.countWhere('reschedule_count > 0'),
      failed: n('BOOKING_FAILED'),
      interestDetected: n('INTEREST_DETECTED'),
      remindersDue: this.deps.meetings.reminderCounts().DUE,
      remindersPending: this.deps.meetings.reminderCounts().PENDING
    };
  }

  list(query: MeetingListQuery = {}): { items: MeetingListItem[]; total: number } {
    this.refresh();
    const tz = this.deps.settings.get('meetingTimezone');
    const toUtc = (date: string, endOfDay: boolean): string => {
      const [y, m, d] = date.split('-').map(Number);
      const start = zonedTimeToUtc(y, m, d, 0, 0, tz).getTime();
      return new Date(endOfDay ? start + 86_400_000 : start).toISOString();
    };
    const page = this.deps.meetings.list({ ...query, from: query.from ? toUtc(query.from, false) : undefined, to: query.to ? toUtc(query.to, true) : undefined });
    return { items: page.items.map((m) => this.toItem(m)), total: page.total };
  }

  detail(id: number): MeetingDetail {
    const m = this.requireMeeting(id);
    this.refreshMeeting(m);
    const fresh = this.requireMeeting(id);
    return {
      ...this.toItem(fresh),
      proposals: this.deps.meetings.proposals(id),
      attempts: this.deps.meetings.attempts(id),
      conversation: this.deps.messages
        .listHistory(fresh.prospectId)
        .filter((x) => x.messageText.trim().length > 0)
        .map((x) => ({ direction: x.direction === 'inbound' ? ('inbound' as const) : ('outbound' as const), text: x.messageText, sentAt: x.sentAt })),
      activity: this.deps.meetings.activity(id),
      reminders: this.deps.meetings.remindersFor(id)
    };
  }

  recentActivity(limit = 50): { at: string; severity: string; action: string; summary: string }[] {
    return this.deps.meetings.recentActivity(limit);
  }

  private toItem(m: MeetingRecord): MeetingListItem {
    const p = this.deps.prospects.get(m.prospectId);
    const offer = this.deps.meetings.latestOffer(m.id);
    return { ...m, prospectName: p?.fullName ?? null, company: p?.companyName ?? null, linkedinProfileUrl: p?.linkedinProfileUrl ?? null, latestSlots: offer?.slots ?? [] };
  }

  /** Rows for CSV / Excel export (meeting times in the meeting timezone). */
  exportRows(query: MeetingListQuery = {}): Record<string, string | number>[] {
    const items = this.list({ ...query, limit: 5000, offset: 0 }).items;
    return items.map((m) => ({
      'Meeting ID': m.id,
      Prospect: m.prospectName ?? '',
      Company: m.company ?? '',
      'LinkedIn profile': m.linkedinProfileUrl ?? '',
      Status: m.status,
      'Proposed slots': m.latestSlots.map((x) => slotShortLabel(x, m.timezone)).join(' | '),
      'Confirmed time': m.selectedStart && ['BOOKED', 'COMPLETED', 'RESCHEDULE_PROPOSED', 'CANCEL_REQUESTED'].includes(m.status) ? slotShortLabel({ start: m.selectedStart, end: m.selectedEnd ?? m.selectedStart }, m.timezone) : '',
      Timezone: m.timezone,
      'Duration (min)': m.durationMinutes,
      'Meeting link': m.meetingLink ?? '',
      'Calendar event': m.calendarEventLink ?? '',
      'Invitation': m.invitationStatus,
      'Attendee email': m.attendeeEmail ?? '',
      'LinkedIn confirmation': m.confirmationStatus,
      Rescheduled: m.rescheduleCount,
      'Next action': m.nextAction ?? '',
      'Last activity (UTC)': m.lastActivityAt,
      'Created (UTC)': m.createdAt
    }));
  }

  // ===========================================================================
  // helpers

  private ensureInterest(prospect: ProspectRecord, candidate: ReplyCandidate, reason: string, nextAction: string): void {
    const s = this.deps.settings.getAll();
    const { meeting, created } = this.deps.meetings.ensureActive({ prospectId: prospect.id, conversationId: candidate.conversationId, timezone: s.meetingTimezone, durationMinutes: s.meetingDurationMinutes, source: 'auto', interestReason: reason, nowIso: this.iso() });
    if (meeting.status === 'INTEREST_DETECTED') this.deps.meetings.update(meeting.id, { nextAction, pendingReplyCandidateId: candidate.id }, { nowIso: this.iso() });
    if (created) this.log('info', 'MEETING_INTEREST_DETECTED', meeting, `meeting interest detected (${reason}); ${nextAction}`);
  }

  private meaningfulReplies(prospectId: number, candidate: ReplyCandidate): number {
    const inbound = this.deps.messages.listHistory(prospectId).filter((m) => m.direction === 'inbound');
    const counted = inbound.filter((m) => isMeaningfulReply(m.messageText, null)).length;
    const current = isMeaningfulReply(candidate.inboundText, candidate.intent);
    const includesCurrent = inbound.some((m) => m.messageText.trim() === candidate.inboundText.trim());
    return counted + (current && !includesCurrent ? 1 : 0) + (current && includesCurrent && !isMeaningfulReply(candidate.inboundText, null) ? 1 : 0);
  }

  private async aiOpening(prospect: ProspectRecord, candidate: ReplyCandidate): Promise<{ text: string; reasoning: string }> {
    const fallback = { text: defaultProposalOpening({ ...this.messageContext(null, prospect) }), reasoning: 'Standard opening (no AI text used).' };
    if (!this.deps.groq.isConfigured()) return fallback;
    const conversation = this.deps.messages
      .listHistory(prospect.id)
      .filter((m) => m.messageText.trim())
      .slice(-10)
      .map((m) => ({ direction: m.direction === 'inbound' ? ('inbound' as const) : ('outbound' as const), text: m.messageText, sentAt: m.sentAt }));
    const previousOutbound = conversation.filter((m) => m.direction === 'outbound').map((m) => m.text);
    const problems: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { data } = await this.deps.groq.generateStructured(OpeningSchema, buildMeetingOpeningPrompt({ prospect, persona: this.deps.persona.getPersona(), conversation, inboundText: candidate.inboundText, previousProblems: problems }), { system: MEETING_OPENING_SYSTEM, temperature: 0.4 });
        const text = data.message.trim();
        const v = validateReply({ reply: text, inboundText: candidate.inboundText, previousOutbound, intent: 'MEETING_INTEREST', maxChars: 320, minChars: 15 });
        if (!v.ok) {
          problems.push(...v.codes);
          continue;
        }
        if (openingMentionsSchedule(text) || /\?\s*$/.test(text)) {
          problems.push('It mentioned a day, time, link or contact detail, or asked a question; the app adds the time question itself.');
          continue;
        }
        return { text, reasoning: data.reasoningSummary };
      } catch {
        return fallback;
      }
    }
    return fallback;
  }

  private supersedeDrafted(meetingId: number, reason: string): void {
    for (const p of this.deps.meetings.proposals(meetingId).filter((x) => x.status === 'drafted')) {
      const msg = p.messageId ? this.deps.messages.get(p.messageId) : null;
      // A draft that is still only a draft is withdrawn; one already in the send path is left to finish.
      if (msg && (msg.status === 'draft' || msg.status === 'failed')) this.deps.messages.markSuperseded(msg.id);
      if (!msg || msg.status === 'draft' || msg.status === 'failed' || msg.status === 'superseded' || msg.status === 'rejected') this.deps.meetings.setProposalStatus(p.id, 'superseded');
    }
    void reason;
  }

  private holdUntil(): string {
    return new Date(this.now().getTime() + this.deps.settings.get('meetingProposalHoldHours') * 3_600_000).toISOString();
  }

  private approvalNextAction(kind: MeetingMessageKind): string {
    const what = kind === 'confirmation' ? 'confirmation' : kind === 'proposal' ? 'proposal' : 'reply';
    return this.deps.settings.get('meetingRequireApproval') ? `Approve the meeting ${what} in Approvals.` : `The meeting ${what} is sent in the next paced send slot.`;
  }

  private requireMeeting(id: number): MeetingRecord {
    const m = this.deps.meetings.get(id);
    if (!m) throw new NotFoundError(`Meeting #${id} was not found.`);
    return m;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private log(severity: 'info' | 'warning', action: string, m: MeetingRecord, what: string): void {
    const p = this.deps.prospects.get(m.prospectId);
    this.deps.activity[severity]('meetings', action, `Meeting #${m.id} (${p?.fullName || `prospect #${m.prospectId}`}): ${what}.`, {
      entityType: 'meeting',
      entityId: String(m.id),
      metadata: { meetingId: m.id, prospectId: m.prospectId }
    });
  }
}

/** The meeting message kind recorded on a reply draft, or null for an ordinary reply. */
export function meetingKindOf(msg: MessageRecord | null | undefined): MeetingMessageKind | null {
  const pv = (msg?.generation as { promptVersion?: string } | null | undefined)?.promptVersion;
  return pv && pv.startsWith(MEETING_PROMPT_PREFIX) ? (pv.slice(MEETING_PROMPT_PREFIX.length) as MeetingMessageKind) : null;
}

function describeCalendarError(err: unknown): string {
  if (err instanceof CalendarError) return err.message;
  return err instanceof Error ? err.message.slice(0, 200) : 'Unexpected calendar error.';
}

void OUTREACH_ACTIONS;
