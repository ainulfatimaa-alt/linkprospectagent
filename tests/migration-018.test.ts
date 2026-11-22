import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/outreach-harness';
import { runMigrations } from '../src/core/database/migrator';
import { migrations } from '../src/core/database/migrations';

/** Migration 018 (meetings): additive, idempotent, and the database itself enforces the duplicate guards. */
let h: Harness;
afterEach(async () => {
  await h.cleanup();
});

function prospectId(): number {
  return h.ctx.prospectRepo.insert({ linkedinProfileUrl: 'https://www.linkedin.com/in/m-018', firstName: 'M', lastName: 'X', fullName: 'M X', companyName: '', jobTitle: '', industry: '', location: '', notes: '', source: 'manual' }).id;
}

describe('migration 018_meetings', () => {
  it('creates the meeting tables; re-running applies nothing', () => {
    h = createHarness();
    const tables = (h.ctx.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    for (const t of ['meetings', 'meeting_proposals', 'meeting_booking_attempts', 'google_calendar_connection', 'meeting_install']) expect(tables).toContain(t);
    expect(runMigrations(h.ctx.db, migrations).applied).toHaveLength(0);
    expect(h.ctx.meetingRepo.installSalt()).toMatch(/^[0-9a-f]{12}$/);
    expect(h.ctx.db.pragma('foreign_key_check')).toEqual([]);
    expect(h.ctx.db.pragma('integrity_check', { simple: true })).toBe('ok');
  });

  it('at most ONE active meeting per prospect (a second active insert fails at the database)', () => {
    h = createHarness();
    const pid = prospectId();
    const now = new Date().toISOString();
    const insert = h.ctx.db.prepare(`INSERT INTO meetings (prospect_id, status, timezone, duration_minutes, last_activity_at, created_at, updated_at) VALUES (?, ?, 'Asia/Dubai', 20, ?, ?, ?)`);
    insert.run(pid, 'PROPOSED', now, now, now);
    expect(() => insert.run(pid, 'BOOKED', now, now, now)).toThrow(/UNIQUE/);
    // Closed meetings do not count: history is kept and a new meeting can follow.
    h.ctx.db.prepare(`UPDATE meetings SET status = 'CANCELLED' WHERE prospect_id = ?`).run(pid);
    expect(() => insert.run(pid, 'PROPOSED', now, now, now)).not.toThrow();
    expect(h.ctx.meetingRepo.ensureActive({ prospectId: pid, conversationId: null, timezone: 'Asia/Dubai', durationMinutes: 20, source: 'auto', interestReason: 'x', nowIso: now }).created).toBe(false);
  });

  it('one calendar write in flight per meeting', () => {
    h = createHarness();
    const pid = prospectId();
    const { meeting } = h.ctx.meetingRepo.ensureActive({ prospectId: pid, conversationId: null, timezone: 'Asia/Dubai', durationMinutes: 20, source: 'auto', interestReason: 'x', nowIso: new Date().toISOString() });
    const begin = () => h.ctx.meetingRepo.beginAttempt({ meetingId: meeting.id, operation: 'create', eventId: (n) => `lpm${meeting.id}a${n}`, calendarId: 'primary', start: null, end: null, nowIso: new Date().toISOString() });
    const first = begin();
    expect(first?.attempt).toBe(1);
    expect(begin()).toBeNull();
    h.ctx.meetingRepo.finishAttempt(first!.id, 'failed', { nowIso: new Date().toISOString() });
    expect(begin()?.attempt).toBe(2);
  });
});
