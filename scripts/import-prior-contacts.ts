/**
 * Marks connections that an EARLIER LinkProspect database shows as already contacted, so the
 * just-in-time campaign top-up never opens their conversations or messages them as "new".
 *
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/import-prior-contacts.ts <target.sqlite> <earlier.sqlite> [--apply]
 *
 * - Dry run by default: prints how many unchecked connections would be marked. --apply writes.
 * - The earlier database is never opened in place: its files are copied to a temporary folder and the
 *   copy is read read-only. Nothing in the earlier database changes.
 * - The target gets only linkedin_connections.prior_contact_source set (on rows not yet checked) and one
 *   activity entry; migrations up to the app's current schema are applied first, exactly as the app would.
 *   Nothing is deleted; no campaign, setting or emergency-stop value is touched.
 * - Refuses while LinkProspect Agent is running, and refuses a target inside linkprospect-testing.
 *
 * "Contacted" in the earlier database: a connection classified as anything but UNKNOWN / NEVER_CONTACTED, or with
 * messages, an outbound time or do-not-contact; or a prospect with any inbound message, any outbound message that
 * was sent, submitted, confirmed or imported from history, or do-not-contact.
 */
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { runMigrations } from '../src/core/database/migrator';
import { migrations } from '../src/core/database/migrations';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const [targetArg, sourceArg] = args.filter((a) => !a.startsWith('--'));
const target = targetArg ? resolve(targetArg) : '';
const source = sourceArg ? resolve(sourceArg) : '';
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(2);
};
if (!target || !source || !existsSync(target) || !existsSync(source)) fail('Usage: import-prior-contacts.ts <target.sqlite> <earlier.sqlite> [--apply]');
if (target.toLowerCase() === source.toLowerCase()) fail('Target and earlier database are the same file.');
if (target.toLowerCase().includes(`${sep}linkprospect-testing${sep}`)) fail(`Refusing: ${target} is inside linkprospect-testing (protected).`);
// A target inside the temp folder is a throw-away copy (used to rehearse the import); the app never opens those.
const targetIsTempCopy = target.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase() + sep);
if (process.platform === 'win32' && !targetIsTempCopy) {
  const list = execFileSync('tasklist', ['/FI', 'IMAGENAME eq LinkProspect Agent.exe'], { encoding: 'utf8' });
  if (/LinkProspect Agent\.exe/i.test(list)) fail('LinkProspect Agent is running. Close it first.');
}

/** Profile key: the /in/<slug> part, lower-cased and decoded; null for anything else. */
function profileKey(url: string | null | undefined): string | null {
  const m = String(url ?? '').toLowerCase().match(/linkedin\.com\/in\/([^/?#]+)/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'lp-prior-'));
let contacted: Set<string>;
let sourceLabel: string;
try {
  for (const suffix of ['', '-wal', '-shm']) if (existsSync(source + suffix)) copyFileSync(source + suffix, join(tmp, `earlier.sqlite${suffix}`));
  const old = new Database(join(tmp, 'earlier.sqlite'), { readonly: true, fileMustExist: true });
  contacted = new Set<string>();
  const add = (rows: { u: string | null }[]): void => {
    for (const r of rows) {
      const k = profileKey(r.u);
      if (k) contacted.add(k);
    }
  };
  add(old.prepare(`SELECT linkedin_url u FROM linkedin_connections WHERE conversation_state NOT IN ('UNKNOWN', 'NEVER_CONTACTED') OR message_count > 0 OR last_outbound_at IS NOT NULL OR do_not_contact = 1`).all() as { u: string }[]);
  add(
    old
      .prepare(
        `SELECT DISTINCT p.linkedin_url u FROM linkedin_prospects p
         WHERE p.do_not_contact = 1 OR EXISTS (
           SELECT 1 FROM linkedin_messages m WHERE m.prospect_id = p.id AND (
             m.direction = 'inbound' OR m.imported = 1 OR m.sent_at IS NOT NULL OR m.submitted_at IS NOT NULL OR m.confirmed_at IS NOT NULL
             OR m.send_status IN ('SENT', 'CONFIRMED', 'UNCERTAIN')))`
      )
      .all() as { u: string }[]
  );
  old.close();
  sourceLabel = `earlier-db:${source.split(sep).slice(-2).join('/')}`.slice(0, 120);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// A dry run opens the target read-only and writes nothing (not even migrations).
const db = new Database(target, { fileMustExist: true, readonly: !apply });
const migrated = apply ? runMigrations(db, migrations) : { applied: [] as { version: number }[], currentVersion: 0 };
const hasColumn = (db.prepare(`PRAGMA table_info(linkedin_connections)`).all() as { name: string }[]).some((c) => c.name === 'prior_contact_source');
const unchecked = db.prepare(`SELECT id, linkedin_url FROM linkedin_connections WHERE conversation_discovered = 0${hasColumn ? ' AND prior_contact_source IS NULL' : ''}`).all() as { id: number; linkedin_url: string }[];
const toMark = unchecked.filter((r) => {
  const k = profileKey(r.linkedin_url);
  return k !== null && contacted.has(k);
});
console.log(`Earlier database: ${contacted.size} contacted profile(s). Target: ${unchecked.length} unchecked connection(s); ${toMark.length} would be marked as contacted earlier; ${unchecked.length - toMark.length} stay to be checked.`);
if (migrated.applied.length) console.log(`Migrations applied to the target: ${migrated.applied.map((m) => m.version).join(', ')} (now schema ${migrated.currentVersion}).`);
if (!apply) {
  console.log('Dry run: nothing written. Add --apply to write.');
  db.close();
  process.exit(0);
}
const now = new Date().toISOString();
const marked = db.transaction(() => {
  const upd = db.prepare(`UPDATE linkedin_connections SET prior_contact_source = ?, updated_at = ? WHERE id = ? AND conversation_discovered = 0 AND prior_contact_source IS NULL`);
  let n = 0;
  for (const r of toMark) n += upd.run(sourceLabel, now, r.id).changes;
  db.prepare(`INSERT INTO activity_log (category, action, severity, summary, metadata_json, created_at) VALUES ('linkedin', 'PRIOR_CONTACTS_IMPORTED', 'info', ?, ?, ?)`).run(
    `${n} unchecked connection(s) marked as contacted earlier (from ${sourceLabel}); their conversations will not be opened by the campaign top-up. Nothing was sent or deleted.`,
    JSON.stringify({ marked: n, source: sourceLabel, earlierContacted: contacted.size }),
    now
  );
  return n;
})();
db.close();
console.log(`Marked ${marked} connection(s).`);
