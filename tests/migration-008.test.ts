import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/core/database/migrator';
import { migrations } from '../src/core/database/migrations';

/**
 * Migration 008 fixes a proven live safety gap: pre-fix NEVER_CONTACTED
 * connections were classified from a single, possibly-racy history read
 * (thread-settle.ts did not exist yet). It backfills history_verified_settled
 * (0 = unverified, only possible for NEVER_CONTACTED) and parks the linked
 * prospect requiresReview so an old NEVER_CONTACTED classification cannot,
 * by itself, make the prospect Stage-0 eligible again.
 */
describe('migration 008 - settled history re-verification', () => {
  function seededAtVersion7(): Database.Database {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db, migrations.filter((m) => m.version <= 7));
    db.exec(`
      INSERT INTO linkedin_prospects (id, linkedin_url, full_name) VALUES
        (1, 'https://www.linkedin.com/in/never-contacted', 'Never Contacted'),
        (2, 'https://www.linkedin.com/in/outbound-no-reply', 'Outbound No Reply'),
        (3, 'https://www.linkedin.com/in/already-flagged', 'Already Flagged'),
        (4, 'https://www.linkedin.com/in/dnc-never', 'DNC Never');

      UPDATE linkedin_prospects SET requires_review = 1, review_reason = 'Pre-existing unrelated review reason.' WHERE id = 3;
      UPDATE linkedin_prospects SET do_not_contact = 1 WHERE id = 4;

      INSERT INTO linkedin_connections (id, linkedin_url, full_name, prospect_id, conversation_discovered, conversation_state)
      VALUES
        (1, 'https://www.linkedin.com/in/never-contacted', 'Never Contacted', 1, 1, 'NEVER_CONTACTED'),
        (2, 'https://www.linkedin.com/in/outbound-no-reply', 'Outbound No Reply', 2, 1, 'OUTBOUND_NO_REPLY'),
        (3, 'https://www.linkedin.com/in/already-flagged', 'Already Flagged', 3, 1, 'NEVER_CONTACTED'),
        (4, 'https://www.linkedin.com/in/dnc-never', 'DNC Never', 4, 1, 'NEVER_CONTACTED');
    `);
    return db;
  }

  it('backfills history_verified_settled=0 only for NEVER_CONTACTED rows (every other state was reached because messages WERE found)', () => {
    const db = seededAtVersion7();
    const result = runMigrations(db, migrations.filter((m) => m.version <= 8));
    expect(result.applied.map((m) => m.version)).toEqual([8]);
    const rows = db.prepare('SELECT id, conversation_state, history_verified_settled FROM linkedin_connections ORDER BY id').all();
    expect(rows).toEqual([
      { id: 1, conversation_state: 'NEVER_CONTACTED', history_verified_settled: 0 },
      { id: 2, conversation_state: 'OUTBOUND_NO_REPLY', history_verified_settled: 1 },
      { id: 3, conversation_state: 'NEVER_CONTACTED', history_verified_settled: 0 },
      { id: 4, conversation_state: 'NEVER_CONTACTED', history_verified_settled: 0 }
    ]);
    db.close();
  });

  it('parks the prospect behind an unverified NEVER_CONTACTED connection (requiresReview), and never touches a prospect whose connection found messages', () => {
    const db = seededAtVersion7();
    runMigrations(db, migrations);
    const p = (id: number) => db.prepare('SELECT requires_review, review_reason FROM linkedin_prospects WHERE id = ?').get(id) as { requires_review: number; review_reason: string | null };

    expect(p(1)).toMatchObject({ requires_review: 1 });
    expect(p(1).review_reason).toMatch(/pre-fix history reader/);

    expect(p(2)).toEqual({ requires_review: 0, review_reason: null }); // OUTBOUND_NO_REPLY: messages were found, always decisive - untouched
    db.close();
  });

  it('never overwrites an existing review reason set for an unrelated cause', () => {
    const db = seededAtVersion7();
    runMigrations(db, migrations);
    const p3 = db.prepare('SELECT requires_review, review_reason FROM linkedin_prospects WHERE id = 3').get() as { requires_review: number; review_reason: string };
    expect(p3.requires_review).toBe(1);
    expect(p3.review_reason).toBe('Pre-existing unrelated review reason.'); // not clobbered by the migration
    db.close();
  });

  it('does not flag a do-not-contact prospect for review (it is already excluded from every automatic path)', () => {
    const db = seededAtVersion7();
    runMigrations(db, migrations);
    const p4 = db.prepare('SELECT requires_review, do_not_contact FROM linkedin_prospects WHERE id = 4').get() as { requires_review: number; do_not_contact: number };
    expect(p4.do_not_contact).toBe(1);
    expect(p4.requires_review).toBe(0);
    db.close();
  });

  it('is idempotent: running the migrations again applies nothing and does not re-touch already-reviewed rows', () => {
    const db = seededAtVersion7();
    runMigrations(db, migrations);
    expect(runMigrations(db, migrations).applied).toEqual([]);
    db.close();
  });

  it('never re-syncs LinkedIn or changes SENT/CONFIRMED message history - purely a local schema/gate migration', () => {
    const db = seededAtVersion7();
    db.exec(`
      INSERT INTO linkedin_messages (id, prospect_id, direction, message_type, body, send_status, send_fingerprint)
      VALUES (1, 2, 'outbound', 'first_message', 'Hi there', 'sent', 'fp-1');
    `);
    runMigrations(db, migrations);
    const msg = db.prepare('SELECT send_status FROM linkedin_messages WHERE id = 1').get() as { send_status: string };
    expect(msg.send_status).toBe('sent'); // untouched
    db.close();
  });
});
