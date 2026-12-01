import type { AppDatabase } from '../database';
import type {
  MeetingBookingAttempt,
  MeetingConfirmationStatus,
  MeetingInvitationStatus,
  MeetingListQuery,
  MeetingMessageKind,
  MeetingProposalRecord,
  MeetingRecord,
  MeetingSlot,
  MeetingStatus
} from '../../../shared/types/meetings';
import { ACTIVE_MEETING_STATUSES } from '../../../shared/types/meetings';
import type { DueMeetingReminder, MeetingReminder } from '../../../shared/types/meetings';

interface ReminderRow {
  id: number;
  meeting_id: number;
  offset_minutes: number;
  meeting_start: string;
  due_at: string;
  status: MeetingReminder['status'];
  message_text: string | null;
  reason: string | null;
  due_noticed_at: string | null;
  sent_at: string | null;
}

function toReminder(r: ReminderRow): MeetingReminder {
  return { id: r.id, meetingId: r.meeting_id, offsetMinutes: r.offset_minutes, meetingStart: r.meeting_start, dueAt: r.due_at, status: r.status, messageText: r.message_text, reason: r.reason, dueNoticedAt: r.due_noticed_at, sentAt: r.sent_at };
}

interface MeetingRow {
  id: number;
  prospect_id: number;
  conversation_id: number | null;
  status: MeetingStatus;
  source: 'auto' | 'operator';
  interest_reason: string | null;
  selected_start: string | null;
  selected_end: string | null;
  timezone: string;
  duration_minutes: number;
  prospect_timezone: string | null;
  attendee_email: string | null;
  attendee_email_source: 'operator' | 'prospect_message' | null;
  calendar_id: string | null;
  calendar_event_id: string | null;
  calendar_event_link: string | null;
  invitation_status: MeetingInvitationStatus;
  meeting_link: string | null;
  confirmation_status: MeetingConfirmationStatus;
  confirmation_message_id: number | null;
  manual_message: string | null;
  pending_reply_candidate_id: number | null;
  clarification_count: number;
  reschedule_count: number;
  auto_blocked: number;
  next_action: string | null;
  failure_reason: string | null;
  cancel_reason: string | null;
  last_activity_at: string;
  created_at: string;
  updated_at: string;
  booked_at: string | null;
  cancelled_at: string | null;
  completed_at: string | null;
}

interface ProposalRow {
  id: number;
  meeting_id: number;
  round: number;
  kind: MeetingMessageKind;
  slots_json: string;
  message_id: number | null;
  reply_candidate_id: number | null;
  status: MeetingProposalRecord['status'];
  expires_at: string | null;
  created_at: string;
  sent_at: string | null;
}

interface AttemptRow {
  id: number;
  meeting_id: number;
  attempt: number;
  operation: MeetingBookingAttempt['operation'];
  event_id: string;
  calendar_id: string;
  start_at: string | null;
  end_at: string | null;
  status: MeetingBookingAttempt['status'];
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  finished_at: string | null;
}

function toMeeting(r: MeetingRow): MeetingRecord {
  return {
    id: r.id,
    prospectId: r.prospect_id,
    conversationId: r.conversation_id,
    status: r.status,
    source: r.source,
    interestReason: r.interest_reason,
    selectedStart: r.selected_start,
    selectedEnd: r.selected_end,
    timezone: r.timezone,
    durationMinutes: r.duration_minutes,
    prospectTimezone: r.prospect_timezone,
    attendeeEmail: r.attendee_email,
    attendeeEmailSource: r.attendee_email_source,
    calendarId: r.calendar_id,
    calendarEventId: r.calendar_event_id,
    calendarEventLink: r.calendar_event_link,
    invitationStatus: r.invitation_status,
    meetingLink: r.meeting_link,
    confirmationStatus: r.confirmation_status,
    confirmationMessageId: r.confirmation_message_id,
    manualMessage: r.manual_message,
    pendingReplyCandidateId: r.pending_reply_candidate_id,
    clarificationCount: r.clarification_count,
    rescheduleCount: r.reschedule_count,
    autoBlocked: r.auto_blocked === 1,
    nextAction: r.next_action,
    failureReason: r.failure_reason,
    cancelReason: r.cancel_reason,
    lastActivityAt: r.last_activity_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    bookedAt: r.booked_at,
    cancelledAt: r.cancelled_at,
    completedAt: r.completed_at
  };
}

function toProposal(r: ProposalRow): MeetingProposalRecord {
  let slots: MeetingSlot[] = [];
  try {
    slots = JSON.parse(r.slots_json) as MeetingSlot[];
  } catch {
    slots = [];
  }
  return { id: r.id, meetingId: r.meeting_id, round: r.round, kind: r.kind, slots, messageId: r.message_id, replyCandidateId: r.reply_candidate_id, status: r.status, expiresAt: r.expires_at, createdAt: r.created_at, sentAt: r.sent_at };
}

function toAttempt(r: AttemptRow): MeetingBookingAttempt {
  return { id: r.id, meetingId: r.meeting_id, attempt: r.attempt, operation: r.operation, eventId: r.event_id, start: r.start_at, end: r.end_at, status: r.status, errorCode: r.error_code, errorMessage: r.error_message, createdAt: r.created_at, finishedAt: r.finished_at };
}

/** Columns a meeting update may set (camelCase -> column). */
const COLUMNS: Partial<Record<keyof MeetingRecord, string>> = {
  status: 'status',
  conversationId: 'conversation_id',
  interestReason: 'interest_reason',
  selectedStart: 'selected_start',
  selectedEnd: 'selected_end',
  prospectTimezone: 'prospect_timezone',
  attendeeEmail: 'attendee_email',
  attendeeEmailSource: 'attendee_email_source',
  calendarId: 'calendar_id',
  calendarEventId: 'calendar_event_id',
  calendarEventLink: 'calendar_event_link',
  invitationStatus: 'invitation_status',
  meetingLink: 'meeting_link',
  confirmationStatus: 'confirmation_status',
  confirmationMessageId: 'confirmation_message_id',
  manualMessage: 'manual_message',
  pendingReplyCandidateId: 'pending_reply_candidate_id',
  clarificationCount: 'clarification_count',
  rescheduleCount: 'reschedule_count',
  autoBlocked: 'auto_blocked',
  nextAction: 'next_action',
  failureReason: 'failure_reason',
  cancelReason: 'cancel_reason',
  durationMinutes: 'duration_minutes',
  bookedAt: 'booked_at',
  cancelledAt: 'cancelled_at',
  completedAt: 'completed_at'
};

export type MeetingPatch = Partial<Omit<MeetingRecord, 'id' | 'prospectId' | 'createdAt' | 'updatedAt' | 'lastActivityAt' | 'timezone' | 'source'>>;

export class MeetingRepository {
  constructor(private readonly db: AppDatabase) {}

  installSalt(): string {
    const row = this.db.prepare('SELECT salt FROM meeting_install WHERE id = 1').get() as { salt: string } | undefined;
    if (row) return row.salt;
    this.db.prepare(`INSERT OR IGNORE INTO meeting_install (id, salt) VALUES (1, lower(hex(randomblob(6))))`).run();
    return this.installSalt();
  }

  get(id: number): MeetingRecord | null {
    const r = this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(id) as MeetingRow | undefined;
    return r ? toMeeting(r) : null;
  }

  activeForProspect(prospectId: number): MeetingRecord | null {
    const r = this.db.prepare(`SELECT * FROM meetings WHERE prospect_id = ? AND status NOT IN ('CANCELLED','DECLINED','COMPLETED') ORDER BY id DESC LIMIT 1`).get(prospectId) as MeetingRow | undefined;
    return r ? toMeeting(r) : null;
  }

  latestForProspect(prospectId: number): MeetingRecord | null {
    const r = this.db.prepare('SELECT * FROM meetings WHERE prospect_id = ? ORDER BY id DESC LIMIT 1').get(prospectId) as MeetingRow | undefined;
    return r ? toMeeting(r) : null;
  }

  /**
   * The prospect's active meeting, created if there is none. The partial
   * UNIQUE index makes this race-free: a concurrent insert loses and the
   * existing row is returned.
   */
  ensureActive(input: { prospectId: number; conversationId: number | null; timezone: string; durationMinutes: number; source: 'auto' | 'operator'; interestReason: string; nowIso: string }): { meeting: MeetingRecord; created: boolean } {
    const existing = this.activeForProspect(input.prospectId);
    if (existing) return { meeting: existing, created: false };
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO meetings (prospect_id, conversation_id, status, source, interest_reason, timezone, duration_minutes, last_activity_at, created_at, updated_at)
         VALUES (@prospectId, @conversationId, 'INTEREST_DETECTED', @source, @interestReason, @timezone, @durationMinutes, @nowIso, @nowIso, @nowIso)`
      )
      .run(input);
    const meeting = this.activeForProspect(input.prospectId);
    if (!meeting) throw new Error('Meeting row missing after insert');
    return { meeting, created: res.changes > 0 };
  }

  /** Apply a patch; with `fromStatuses` only when the meeting is still in one of them (compare-and-set). */
  update(id: number, patch: MeetingPatch, opts: { fromStatuses?: MeetingStatus[]; nowIso: string }): boolean {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id, nowIso: opts.nowIso };
    for (const [key, value] of Object.entries(patch) as [keyof MeetingRecord, unknown][]) {
      const col = COLUMNS[key];
      if (!col) continue;
      sets.push(`${col} = @${key}`);
      params[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    }
    sets.push('updated_at = @nowIso', 'last_activity_at = @nowIso');
    let where = 'id = @id';
    if (opts.fromStatuses && opts.fromStatuses.length > 0) {
      where += ` AND status IN (${opts.fromStatuses.map((_, i) => `@from${i}`).join(',')})`;
      opts.fromStatuses.forEach((s, i) => (params[`from${i}`] = s));
    }
    return this.db.prepare(`UPDATE meetings SET ${sets.join(', ')} WHERE ${where}`).run(params).changes > 0;
  }

  /** `from` / `to` are UTC ISO instants here (the service converts the operator's local dates). */
  list(query: MeetingListQuery = {}): { items: MeetingRecord[]; total: number } {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (query.statuses && query.statuses.length > 0) {
      where.push(`m.status IN (${query.statuses.map((_, i) => `@s${i}`).join(',')})`);
      query.statuses.forEach((s, i) => (params[`s${i}`] = s));
    }
    if (query.search && query.search.trim()) {
      where.push(`(p.full_name LIKE @q OR p.company LIKE @q OR p.linkedin_url LIKE @q OR m.attendee_email LIKE @q)`);
      params.q = `%${query.search.trim().replace(/[%_]/g, '')}%`;
    }
    // Dates compare on the meeting time (or the creation time) as UTC ISO strings; the service converts local dates.
    if (query.from) {
      where.push(`COALESCE(m.selected_start, m.created_at) >= @from`);
      params.from = query.from;
    }
    if (query.to) {
      where.push(`COALESCE(m.selected_start, m.created_at) < @to`);
      params.to = query.to;
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM meetings m JOIN linkedin_prospects p ON p.id = m.prospect_id ${clause}`).get(params) as { c: number }).c;
    const rows = this.db
      .prepare(`SELECT m.* FROM meetings m JOIN linkedin_prospects p ON p.id = m.prospect_id ${clause} ORDER BY m.last_activity_at DESC, m.id DESC LIMIT @limit OFFSET @offset`)
      .all({ ...params, limit: query.limit ?? 200, offset: query.offset ?? 0 }) as MeetingRow[];
    return { items: rows.map(toMeeting), total };
  }

  listByStatus(statuses: MeetingStatus[]): MeetingRecord[] {
    if (statuses.length === 0) return [];
    const rows = this.db.prepare(`SELECT * FROM meetings WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY id`).all(...statuses) as MeetingRow[];
    return rows.map(toMeeting);
  }

  /** Booked (or being moved) meetings overlapping [fromIso, toIso): the shared meeting room's occupied times. */
  roomBookings(fromIso: string, toIso: string, excludeMeetingId: number | null): MeetingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM meetings WHERE status IN ('BOOKING','BOOKED','RESCHEDULE_PROPOSED','CANCEL_REQUESTED')
           AND selected_start IS NOT NULL AND selected_start < @toIso AND selected_end > @fromIso AND id <> @exclude`
      )
      .all({ fromIso, toIso, exclude: excludeMeetingId ?? -1 }) as MeetingRow[];
    return rows.map(toMeeting);
  }

  countsByStatus(): Record<string, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS c FROM meetings GROUP BY status').all() as { status: string; c: number }[];
    return Object.fromEntries(rows.map((r) => [r.status, r.c]));
  }

  countWhere(sql: string, params: Record<string, unknown> = {}): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM meetings WHERE ${sql}`).get(params) as { c: number }).c;
  }

  /** A DECLINED / auto-blocked meeting for the prospect since the given time. */
  declinedSince(prospectId: number, sinceIso: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM meetings WHERE prospect_id = ? AND (status = 'DECLINED' OR auto_blocked = 1) AND updated_at >= ? LIMIT 1`).get(prospectId, sinceIso));
  }

  // ---- proposals --------------------------------------------------------------

  addProposal(input: { meetingId: number; kind: MeetingMessageKind; slots: MeetingSlot[]; messageId: number | null; replyCandidateId: number | null; expiresAt: string | null; nowIso: string }): MeetingProposalRecord {
    const round = ((this.db.prepare('SELECT MAX(round) AS r FROM meeting_proposals WHERE meeting_id = ?').get(input.meetingId) as { r: number | null }).r ?? 0) + 1;
    const res = this.db
      .prepare(
        `INSERT INTO meeting_proposals (meeting_id, round, kind, slots_json, message_id, reply_candidate_id, status, expires_at, created_at)
         VALUES (@meetingId, @round, @kind, @slots, @messageId, @replyCandidateId, 'drafted', @expiresAt, @nowIso)`
      )
      .run({ ...input, round, slots: JSON.stringify(input.slots) });
    return this.proposal(Number(res.lastInsertRowid))!;
  }

  proposal(id: number): MeetingProposalRecord | null {
    const r = this.db.prepare('SELECT * FROM meeting_proposals WHERE id = ?').get(id) as ProposalRow | undefined;
    return r ? toProposal(r) : null;
  }

  proposals(meetingId: number): MeetingProposalRecord[] {
    return (this.db.prepare('SELECT * FROM meeting_proposals WHERE meeting_id = ? ORDER BY id').all(meetingId) as ProposalRow[]).map(toProposal);
  }

  /** Proposal messages still waiting to be sent (drafted). */
  draftedProposals(): MeetingProposalRecord[] {
    return (this.db.prepare(`SELECT * FROM meeting_proposals WHERE status = 'drafted' ORDER BY id`).all() as ProposalRow[]).map(toProposal);
  }

  /** The latest proposal round the contact has actually received (sent), with offered times. */
  latestSentOffer(meetingId: number): MeetingProposalRecord | null {
    const r = this.db
      .prepare(`SELECT * FROM meeting_proposals WHERE meeting_id = ? AND status IN ('sent','answered') AND kind IN ('proposal','clarification','alternative','single_confirm') ORDER BY id DESC LIMIT 1`)
      .get(meetingId) as ProposalRow | undefined;
    return r ? toProposal(r) : null;
  }

  latestOffer(meetingId: number): MeetingProposalRecord | null {
    const r = this.db
      .prepare(`SELECT * FROM meeting_proposals WHERE meeting_id = ? AND kind IN ('proposal','clarification','alternative','single_confirm') AND status <> 'superseded' ORDER BY id DESC LIMIT 1`)
      .get(meetingId) as ProposalRow | undefined;
    return r ? toProposal(r) : null;
  }

  draftedForCandidate(replyCandidateId: number): MeetingProposalRecord[] {
    return (this.db.prepare(`SELECT * FROM meeting_proposals WHERE reply_candidate_id = ? AND status = 'drafted'`).all(replyCandidateId) as ProposalRow[]).map(toProposal);
  }

  setProposalStatus(id: number, status: MeetingProposalRecord['status'], opts: { sentAt?: string | null; messageId?: number | null } = {}): void {
    this.db
      .prepare(`UPDATE meeting_proposals SET status = @status, sent_at = COALESCE(@sentAt, sent_at), message_id = COALESCE(@messageId, message_id) WHERE id = @id`)
      .run({ id, status, sentAt: opts.sentAt ?? null, messageId: opts.messageId ?? null });
  }

  /** Slots offered to OTHER prospects that are still held (drafted or sent, not expired, meeting still open). */
  heldSlots(nowIso: string, excludeMeetingId: number | null): MeetingSlot[] {
    const rows = this.db
      .prepare(
        `SELECT p.slots_json FROM meeting_proposals p JOIN meetings m ON m.id = p.meeting_id
          WHERE p.status IN ('drafted','sent') AND p.kind IN ('proposal','clarification','alternative','single_confirm')
            AND (p.expires_at IS NULL OR p.expires_at > @nowIso) AND m.id <> @exclude
            AND m.status IN ('PROPOSAL_DRAFTED','PROPOSED','SLOT_SELECTED','RESCHEDULE_PROPOSED','BOOKING_FAILED')`
      )
      .all({ nowIso, exclude: excludeMeetingId ?? -1 }) as { slots_json: string }[];
    const out: MeetingSlot[] = [];
    for (const r of rows) {
      try {
        out.push(...(JSON.parse(r.slots_json) as MeetingSlot[]));
      } catch {
        // ignore a malformed row
      }
    }
    return out;
  }

  // ---- booking attempts -------------------------------------------------------

  attempts(meetingId: number): MeetingBookingAttempt[] {
    return (this.db.prepare('SELECT * FROM meeting_booking_attempts WHERE meeting_id = ? ORDER BY attempt').all(meetingId) as AttemptRow[]).map(toAttempt);
  }

  inFlightAttempt(meetingId: number): MeetingBookingAttempt | null {
    const r = this.db.prepare(`SELECT * FROM meeting_booking_attempts WHERE meeting_id = ? AND status IN ('in_progress','unknown') LIMIT 1`).get(meetingId) as AttemptRow | undefined;
    return r ? toAttempt(r) : null;
  }

  allInFlightAttempts(): (MeetingBookingAttempt & { calendarId: string })[] {
    return (this.db.prepare(`SELECT * FROM meeting_booking_attempts WHERE status IN ('in_progress','unknown') ORDER BY id`).all() as AttemptRow[]).map((r) => ({ ...toAttempt(r), calendarId: r.calendar_id }));
  }

  attemptCalendar(attemptId: number): string | null {
    return (this.db.prepare('SELECT calendar_id FROM meeting_booking_attempts WHERE id = ?').get(attemptId) as { calendar_id: string } | undefined)?.calendar_id ?? null;
  }

  /**
   * Record a calendar write BEFORE it is sent. Fails (returns null) when
   * another write for the meeting is already in flight: the partial UNIQUE
   * index is the lock.
   */
  beginAttempt(input: { meetingId: number; operation: MeetingBookingAttempt['operation']; eventId: (attempt: number) => string; calendarId: string; start: string | null; end: string | null; nowIso: string }): MeetingBookingAttempt | null {
    const attempt = ((this.db.prepare('SELECT MAX(attempt) AS a FROM meeting_booking_attempts WHERE meeting_id = ?').get(input.meetingId) as { a: number | null }).a ?? 0) + 1;
    try {
      const res = this.db
        .prepare(
          `INSERT INTO meeting_booking_attempts (meeting_id, attempt, operation, event_id, calendar_id, start_at, end_at, status, created_at)
           VALUES (@meetingId, @attempt, @operation, @eventId, @calendarId, @start, @end, 'in_progress', @nowIso)`
        )
        .run({ meetingId: input.meetingId, attempt, operation: input.operation, eventId: input.eventId(attempt), calendarId: input.calendarId, start: input.start, end: input.end, nowIso: input.nowIso });
      const r = this.db.prepare('SELECT * FROM meeting_booking_attempts WHERE id = ?').get(Number(res.lastInsertRowid)) as AttemptRow;
      return toAttempt(r);
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) return null;
      throw err;
    }
  }

  finishAttempt(id: number, status: MeetingBookingAttempt['status'], opts: { code?: string | null; message?: string | null; nowIso: string }): void {
    this.db
      .prepare(`UPDATE meeting_booking_attempts SET status = @status, error_code = @code, error_message = @message, finished_at = CASE WHEN @status IN ('in_progress','unknown') THEN NULL ELSE @nowIso END WHERE id = @id`)
      .run({ id, status, code: opts.code ?? null, message: opts.message ?? null, nowIso: opts.nowIso });
  }

  /** The event id of the latest successful create for the meeting (re-used by update / cancel). */
  latestEventId(meetingId: number): string | null {
    return (this.db.prepare(`SELECT event_id FROM meeting_booking_attempts WHERE meeting_id = ? AND operation = 'create' AND status = 'succeeded' ORDER BY attempt DESC LIMIT 1`).get(meetingId) as { event_id: string } | undefined)?.event_id ?? null;
  }

  activeStatuses(): MeetingStatus[] {
    return ACTIVE_MEETING_STATUSES;
  }

  /** The meeting's own audit trail (activity rows logged with entity_type 'meeting'). */
  activity(meetingId: number, limit = 60): { at: string; severity: string; summary: string }[] {
    return (this.db
      .prepare(`SELECT created_at AS at, severity, summary FROM activity_log WHERE entity_type = 'meeting' AND entity_id = ? ORDER BY id DESC LIMIT ?`)
      .all(String(meetingId), limit) as { at: string; severity: string; summary: string }[]);
  }

  // ---------------------------------------------------------------------------
  // reminders (migration 019)

  /** Create the reminder rows for one meeting start; existing rows are kept (UNIQUE: idempotent). */
  ensureReminders(meetingId: number, meetingStart: string, offsets: number[], nowIso: string): number {
    const ins = this.db.prepare(
      `INSERT OR IGNORE INTO meeting_reminders (meeting_id, offset_minutes, meeting_start, due_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'PENDING', ?, ?)`
    );
    let created = 0;
    for (const offset of [...new Set(offsets)]) {
      const due = new Date(Date.parse(meetingStart) - offset * 60_000).toISOString();
      created += ins.run(meetingId, offset, meetingStart, due, nowIso, nowIso).changes;
    }
    return created;
  }

  /** Skip every unsent reminder of a meeting (optionally only those for another start). */
  skipReminders(meetingId: number, reason: string, nowIso: string, exceptStart: string | null = null): number {
    return this.db
      .prepare(`UPDATE meeting_reminders SET status = 'SKIPPED', reason = ?, updated_at = ? WHERE meeting_id = ? AND status IN ('PENDING','DUE') AND (? IS NULL OR meeting_start <> ?)`)
      .run(reason, nowIso, meetingId, exceptStart, exceptStart).changes;
  }

  /** Skip unsent reminders of meetings whose booking no longer stands (cancelled, declined, completed, ...). */
  skipRemindersOfInactiveMeetings(validStatuses: readonly string[], nowIso: string): number {
    const list = validStatuses.map(() => '?').join(',');
    return this.db
      .prepare(`UPDATE meeting_reminders SET status = 'SKIPPED', reason = 'The meeting is no longer booked.', updated_at = ? WHERE status IN ('PENDING','DUE') AND meeting_id IN (SELECT id FROM meetings WHERE status NOT IN (${list}))`)
      .run(nowIso, ...validStatuses).changes;
  }

  remindersFor(meetingId: number): MeetingReminder[] {
    return (this.db.prepare(`SELECT * FROM meeting_reminders WHERE meeting_id = ? ORDER BY meeting_start DESC, offset_minutes DESC`).all(meetingId) as ReminderRow[]).map(toReminder);
  }

  reminder(id: number): MeetingReminder | null {
    const r = this.db.prepare(`SELECT * FROM meeting_reminders WHERE id = ?`).get(id) as ReminderRow | undefined;
    return r ? toReminder(r) : null;
  }

  /** PENDING reminders whose time has come. */
  pendingRemindersDue(nowIso: string): MeetingReminder[] {
    return (this.db.prepare(`SELECT * FROM meeting_reminders WHERE status = 'PENDING' AND due_at <= ? ORDER BY due_at`).all(nowIso) as ReminderRow[]).map(toReminder);
  }

  /** DUE reminders (prepared, waiting for the operator), with the prospect. */
  dueReminders(): DueMeetingReminder[] {
    return (this.db
      .prepare(
        `SELECT r.*, p.full_name AS prospect_name, p.linkedin_url AS profile_url FROM meeting_reminders r JOIN meetings m ON m.id = r.meeting_id JOIN linkedin_prospects p ON p.id = m.prospect_id WHERE r.status = 'DUE' ORDER BY r.due_at`
      )
      .all() as (ReminderRow & { prospect_name: string | null; profile_url: string })[]).map((r) => ({ ...toReminder(r), prospectName: r.prospect_name || r.profile_url, profileUrl: r.profile_url }));
  }

  /** Compare-and-set status change; returns false when the row was not in one of `from`. */
  setReminderStatus(id: number, status: MeetingReminder['status'], from: MeetingReminder['status'][], patch: { messageText?: string | null; reason?: string | null; dueNoticedAt?: string | null; sentAt?: string | null }, nowIso: string): boolean {
    const r = this.reminder(id);
    if (!r || !from.includes(r.status)) return false;
    return (
      this.db
        .prepare(
          `UPDATE meeting_reminders SET status = ?, message_text = COALESCE(?, message_text), reason = ?, due_noticed_at = COALESCE(?, due_noticed_at), sent_at = COALESCE(?, sent_at), updated_at = ? WHERE id = ? AND status = ?`
        )
        .run(status, patch.messageText ?? null, patch.reason ?? null, patch.dueNoticedAt ?? null, patch.sentAt ?? null, nowIso, id, r.status).changes === 1
    );
  }

  reminderCounts(): Record<MeetingReminder['status'], number> {
    const out: Record<MeetingReminder['status'], number> = { PENDING: 0, DUE: 0, SENT: 0, SKIPPED: 0 };
    for (const r of this.db.prepare(`SELECT status, COUNT(*) AS c FROM meeting_reminders GROUP BY status`).all() as { status: MeetingReminder['status']; c: number }[]) out[r.status] = r.c;
    return out;
  }

  /** Recent meeting-automation activity across all meetings (Settings > Meeting Automation log). */
  recentActivity(limit = 50): { at: string; severity: string; action: string; summary: string }[] {
    return this.db
      .prepare(`SELECT created_at AS at, severity, action, summary FROM activity_log WHERE category = 'meetings' ORDER BY id DESC LIMIT ?`)
      .all(limit) as { at: string; severity: string; action: string; summary: string }[];
  }
}
