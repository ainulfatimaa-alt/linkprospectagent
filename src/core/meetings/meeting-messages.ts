import type { MeetingInvitationStatus, MeetingSlot } from '../../shared/types/meetings';
import { slotLabel } from './meeting-time';

/**
 * The LinkedIn wording of every meeting message. Times, dates, the timezone
 * and the meeting link are always produced HERE from stored data, never by the
 * model, so a message can never offer a time that was not checked against the
 * calendar or a link other than the configured one.
 */

export interface MessageContext {
  timeZone: string;
  prospectTimeZone: string | null;
  durationMinutes: number;
  firstName: string | null;
}

const MAX_MEETING_MESSAGE = 1200;

function joinOr(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

export function labels(slots: MeetingSlot[], ctx: MessageContext): string[] {
  return slots.map((s) => slotLabel(s.start, ctx.timeZone, ctx.prospectTimeZone));
}

/** The time question appended to a proposal. */
export function slotQuestion(slots: MeetingSlot[], ctx: MessageContext): string {
  return `Would ${joinOr(labels(slots, ctx))} work for a quick ${ctx.durationMinutes}-minute call?`;
}

/** Fallback proposal body when no AI text is available (or it was rejected). */
export function defaultProposalOpening(ctx: MessageContext): string {
  return `Thanks for getting back to me${ctx.firstName ? `, ${ctx.firstName}` : ''}! I'd be happy to walk you through how we work and explore a possible partnership.`;
}

export function proposalMessage(opening: string, slots: MeetingSlot[], ctx: MessageContext): string {
  return `${opening.trim()}\n\n${slotQuestion(slots, ctx)}`;
}

export function clarificationMessage(candidates: MeetingSlot[], ctx: MessageContext): string {
  if (candidates.length === 1) return `Happy to - just to confirm before I book it: ${labels(candidates, ctx)[0]}, for ${ctx.durationMinutes} minutes?`;
  return `Happy to set that up! Just so I book the right time, which suits you best: ${joinOr(labels(candidates, ctx))}?`;
}

/** One requested time is free: confirm it explicitly before booking. */
export function singleConfirmMessage(slot: MeetingSlot, ctx: MessageContext): string {
  return `${labels([slot], ctx)[0]} works on my side. Shall I book it for ${ctx.durationMinutes} minutes?`;
}

export function alternativeMessage(slots: MeetingSlot[], ctx: MessageContext, why: 'unavailable' | 'outside_hours' | 'non_working_day' | 'other'): string {
  const lead =
    why === 'non_working_day'
      ? 'I schedule calls Monday to Friday only.'
      : why === 'outside_hours'
        ? 'I schedule calls between 9:00 AM and 5:00 PM UAE time.'
        : why === 'unavailable'
          ? "Unfortunately that time isn't available on my side."
          : 'No problem at all.';
  return `${lead} ${slotQuestion(slots, ctx)}`;
}

export function noSlotsMessage(): string {
  return "Thanks! My calendar is fully booked for the next few days - I'll come back to you shortly with some times that work.";
}

export interface ConfirmationInput extends MessageContext {
  start: string;
  meetingLink: string;
  agendaLine: string;
  invitation: MeetingInvitationStatus;
  attendeeEmail: string | null;
  rescheduled?: boolean;
}

export function confirmationMessage(input: ConfirmationInput): string {
  const when = slotLabel(input.start, input.timeZone, input.prospectTimeZone);
  const invite =
    input.invitation === 'SENT' && input.attendeeEmail
      ? `I've also sent a calendar invitation to ${input.attendeeEmail}.`
      : 'If you share your email address, I can send you a calendar invitation as well.';
  return [
    `Perfect! Our meeting is ${input.rescheduled ? 'now moved to' : 'confirmed for'} ${when} (${input.durationMinutes} minutes).`,
    '',
    input.agendaLine,
    '',
    `Here's our meeting link: ${input.meetingLink}`,
    '',
    `${invite} Looking forward to speaking with you!`
  ].join('\n');
}

export function cancelAckMessage(start: string | null, ctx: MessageContext): string {
  return start
    ? `No problem - I've cancelled our call on ${slotLabel(start, ctx.timeZone, ctx.prospectTimeZone)}. Feel free to reach out whenever a better time comes up.`
    : 'No problem at all - feel free to reach out whenever the timing is better.';
}

export function inviteAckMessage(email: string, start: string, ctx: MessageContext): string {
  return `Thanks! I've sent the calendar invitation for ${slotLabel(start, ctx.timeZone, ctx.prospectTimeZone)} to ${email}.`;
}

/** The agenda as one short sentence for LinkedIn ("We'll cover: a; b; c."). */
export function agendaSentence(agenda: string): string {
  const items = agenda
    .split(/\r?\n/)
    .map((l) => l.replace(/^[-*\d.)\s]+/, '').trim())
    .filter(Boolean)
    .slice(0, 4);
  if (items.length === 0) return "We'll discuss how we can help your business reach relevant decision-makers and explore possible partnership opportunities.";
  return `We'll cover: ${items.map((i) => i.charAt(0).toLowerCase() + i.slice(1)).join('; ')}.`;
}

/**
 * Final gate for a meeting message: every required snippet (each slot label,
 * the link) must be present verbatim, nothing may look like a placeholder,
 * and the length must fit LinkedIn comfortably.
 */
export function checkMeetingMessage(text: string, required: string[]): { ok: true } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (!text.trim()) problems.push('empty');
  if (text.length > MAX_MEETING_MESSAGE) problems.push(`longer than ${MAX_MEETING_MESSAGE} characters`);
  if (/\{\{|\}\}|\[(name|link|date|time|insert)[^\]]*\]|<name>|TBD/i.test(text)) problems.push('contains a placeholder');
  for (const r of required) if (!text.includes(r)) problems.push(`missing "${r}"`);
  return problems.length ? { ok: false, problems } : { ok: true };
}

/**
 * The AI-written opening of a proposal must not mention any time, date, day,
 * link or contact detail: those come from the app only.
 */
export function openingMentionsSchedule(text: string): boolean {
  return /\b(\d{1,2}(:\d{2})?\s?(am|pm)|\d{1,2}:\d{2}|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|next week|this week|january|february|march|april|june|july|august|september|october|november|december)\b|https?:\/\/|www\.|@\w|\+?\d[\d\s-]{7,}/i.test(text);
}
