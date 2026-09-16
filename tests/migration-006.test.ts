import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/core/database/migrator';
import { migrations } from '../src/core/database/migrations';

/**
 * Migration 006 rebuilds linkedin_messages to allow send_status='rejected'.
 * It must keep every row and id, keep rows in other tables that reference a
 * message (a follow-up candidate's draft_message_id would otherwise be
 * nulled by ON DELETE SET NULL when the old table is dropped), and reject
 * unknown statuses as before.
 */
describe('migration 006 - linkedin_messages rebuild with the rejected status', () => {
  function seededAtVersion5(): Database.Database {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations.filter((m) => m.version <= 5));
    db.exec(`
      INSERT INTO linkedin_prospects (id, linkedin_url, full_name) VALUES (7, 'https://www.linkedin.com/in/alex-morgan-test-123', 'Alex Morgan');
      INSERT INTO linkedin_messages (id, prospect_id, direction, message_type, stage, body, version, send_fingerprint, send_status, generated_by_ai, timing_json)
        VALUES (41, 7, 'outbound', 'first_message', 0, 'Hi Alex, we are connected here but never spoke. How are things going?', 1, 'fp-41', 'draft', 1, NULL),
               (42, 7, 'inbound', 'reply', 0, 'All good thanks', 1, NULL, 'received', 0, '{"rawDateText":"SEP 5","rawTimeText":"9:20 PM","rawDatetime":null,"displayTimeZone":"Asia/Karachi","source":"display"}');
      INSERT INTO linkedin_followup_candidates (id, prospect_id, stage, status, draft_message_id) VALUES (3, 7, 1, 'DRAFTED', 41);
    `);
    return db;
  }

  it('keeps rows, ids, columns and the follow-up candidate reference; the new status is accepted and unknown ones still refused', () => {
    const db = seededAtVersion5();
    const result = runMigrations(db, migrations.filter((m) => m.version <= 7));
    expect(result.currentVersion).toBe(7);
    expect(result.applied.map((m) => m.version)).toEqual([6, 7]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    const rows = db.prepare('SELECT id, prospect_id, send_status, body, timing_json, send_fingerprint FROM linkedin_messages ORDER BY id').all() as Record<string, unknown>[];
    expect(rows).toEqual([
      { id: 41, prospect_id: 7, send_status: 'draft', body: 'Hi Alex, we are connected here but never spoke. How are things going?', timing_json: null, send_fingerprint: 'fp-41' },
      { id: 42, prospect_id: 7, send_status: 'received', body: 'All good thanks', timing_json: '{"rawDateText":"SEP 5","rawTimeText":"9:20 PM","rawDatetime":null,"displayTimeZone":"Asia/Karachi","source":"display"}', send_fingerprint: null }
    ]);
    expect((db.prepare('SELECT draft_message_id FROM linkedin_followup_candidates WHERE id = 3').get() as { draft_message_id: number }).draft_message_id).toBe(41);

    db.prepare(`UPDATE linkedin_messages SET send_status = 'rejected', error_code = 'OUTREACH_STRATEGY_CHANGED' WHERE id = 41`).run();
    expect((db.prepare('SELECT send_status FROM linkedin_messages WHERE id = 41').get() as { send_status: string }).send_status).toBe('rejected');
    expect(() => db.prepare(`UPDATE linkedin_messages SET send_status = 'bogus' WHERE id = 41`).run()).toThrow(/CHECK constraint failed/);

    // The partial unique indexes were recreated: two 'sent' rows may not share a fingerprint; a rejected row does not occupy one.
    db.prepare(`INSERT INTO linkedin_messages (prospect_id, direction, message_type, body, send_fingerprint, send_status) VALUES (7, 'outbound', 'first_message', 'x', 'fp-41', 'sent')`).run();
    expect(() => db.prepare(`INSERT INTO linkedin_messages (prospect_id, direction, message_type, body, send_fingerprint, send_status) VALUES (7, 'outbound', 'first_message', 'y', 'fp-41', 'sent')`).run()).toThrow(/UNIQUE constraint failed/);
    const indexes = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'linkedin_messages' AND name LIKE 'idx_%' ORDER BY name`).all() as { name: string }[]).map((i) => i.name);
    expect(indexes).toEqual(['idx_linkedin_messages_business_date', 'idx_linkedin_messages_campaign', 'idx_linkedin_messages_conversation', 'idx_linkedin_messages_fingerprint_sent', 'idx_linkedin_messages_history', 'idx_linkedin_messages_prospect', 'idx_linkedin_messages_status']);

    // Deleting the prospect still cascades to its messages (FK definitions survived the rebuild).
    db.prepare('DELETE FROM linkedin_prospects WHERE id = 7').run();
    expect((db.prepare('SELECT COUNT(*) AS c FROM linkedin_messages').get() as { c: number }).c).toBe(0);
    db.close();
  });

  it('is idempotent: running the migrations again applies nothing', () => {
    const db = seededAtVersion5();
    runMigrations(db, migrations);
    expect(runMigrations(db, migrations).applied).toEqual([]);
    db.close();
  });
});
