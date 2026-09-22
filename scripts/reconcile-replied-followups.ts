/**
 * CLI for the one-time reconciliation of generic no-reply follow-up candidates
 * belonging to contacts who have replied
 * (`src/core/maintenance/reconcile-replied-followups.ts`).
 *
 * Why: commit "Prevent follow-ups after prospect replies" stops the app from
 * drafting or sending a generic follow-up to anyone who has ever replied, but
 * leaves the rows that already existed in place. This closes them once, with
 * an audit entry each.
 *
 * Dry run (the default - reads, changes nothing, prints every affected row):
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/reconcile-replied-followups.ts
 *
 * Apply (writes; takes a timestamped backup of the database first):
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/reconcile-replied-followups.ts --apply
 *
 * Options:
 *   --backup-dir <path>  where the pre-apply backup goes
 *                        (default: C:\Users\dell\Desktop\linkprospect-backups)
 *   --limit <n>          candidates scanned per status (default 500)
 *
 * Close the app before applying. This process NEVER opens LinkedIn: the
 * provider is replaced by a stub whose every method throws, so a send is not
 * merely unintended here, it is impossible. Message bodies are never printed.
 */
import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { config as loadDotenv } from 'dotenv';
import { AppContext } from '../src/core/app-context';
import { resolveDatabasePath } from '../src/core/database/paths';
import { reconcileRepliedFollowUps } from '../src/core/maintenance/reconcile-replied-followups';
import type { LinkedInProvider } from '../src/core/providers';

loadDotenv({ path: resolve(process.cwd(), '.env') });

const arg = (name: string): string | null => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
};
const apply = process.argv.includes('--apply');
const limitRaw = arg('limit');
const limit = limitRaw && Number.isInteger(Number(limitRaw)) ? Number(limitRaw) : 500;
const backupDir = arg('backup-dir') ?? join(homedir(), 'Desktop', 'linkprospect-backups');

/** Any LinkedIn call from a maintenance run is a bug, not a fallback: fail loudly instead of touching the network. */
const forbiddenProvider = (): LinkedInProvider => {
  const deny = (method: string) => () => {
    throw new Error(`maintenance script must never use the LinkedIn provider (called ${method})`);
  };
  return new Proxy({ name: 'MaintenanceNoLinkedInProvider' } as unknown as LinkedInProvider, {
    get: (_target, prop: string) => (prop === 'name' ? 'MaintenanceNoLinkedInProvider' : prop === 'isBrowserOpen' ? () => false : deny(prop))
  });
};

const databasePath = resolveDatabasePath({
  override: process.env.LINKPROSPECT_DB_PATH ?? null,
  userDataDir: null,
  isPackaged: false,
  projectRoot: process.cwd()
});

const ctx = AppContext.create({
  databasePath,
  linkedinProfileDir: resolve(process.cwd(), 'data', 'browser', 'linkedin-profile'),
  env: { groqApiKey: null, groqModel: null },
  linkedinProviderFactory: forbiddenProvider
});

const stamp = (): string => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

async function main(): Promise<void> {
  console.log(`Database: ${databasePath}`);
  console.log(`Mode: ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`);

  // Plan first, in both modes: an apply that would change nothing must not create a backup either.
  const plan = reconcileRepliedFollowUps(
    { db: ctx.db, messages: ctx.messageRepo, followUps: ctx.followUpRepo, campaigns: ctx.campaigns, activity: ctx.activity },
    { apply: false, limit }
  );

  if (plan.problems.length > 0) {
    console.error('ABORTED - preconditions not met:');
    for (const p of plan.problems) console.error(`  - ${p}`);
    process.exitCode = 1;
    return;
  }

  console.log(`Scanned ${plan.scanned} generic (no_reply) candidate(s) in non-terminal statuses; ${plan.unaffected} have no inbound message and are left untouched.`);
  console.log(`Affected: ${plan.rows.length}`);
  for (const r of plan.rows) {
    console.log(
      `  cand #${r.candidateId} | prospect #${r.prospectId} ${r.prospectName} | stage ${r.stage} | ${r.currentStatus} -> ${r.proposedStatus} | draft ${r.draftMessageId === null ? '-' : `#${r.draftMessageId} (${r.draftStatus})${r.supersedeDraft ? ' -> superseded' : ' -> untouched'}`} | inbound ${r.inboundCount}`
    );
  }

  if (plan.rows.length === 0) {
    console.log('Nothing to reconcile.');
    return;
  }
  if (!apply) {
    console.log('Nothing was written (dry run). Re-run with --apply to close these candidates.');
    return;
  }

  // Apply path: a timestamped backup of the live database before the first write, verified before it is trusted.
  mkdirSync(backupDir, { recursive: true });
  const dest = join(backupDir, `${stamp()}-pre-replied-reconcile.sqlite`);
  await ctx.db.backup(dest);
  console.log(`Backup written: ${dest}`);

  const report = reconcileRepliedFollowUps(
    { db: ctx.db, messages: ctx.messageRepo, followUps: ctx.followUpRepo, campaigns: ctx.campaigns, activity: ctx.activity },
    { apply: true, limit }
  );
  if (!report.applied) {
    console.error('ABORTED before writing:');
    for (const p of report.problems) console.error(`  - ${p}`);
    process.exitCode = 1;
    return;
  }
  for (const r of report.rows) {
    const after = ctx.followUpRepo.get(r.candidateId);
    const draft = r.draftMessageId === null ? null : ctx.messageRepo.get(r.draftMessageId);
    console.log(`  cand #${r.candidateId}: ${after?.status ?? '?'} | draft ${draft ? `#${draft.id} ${draft.status}` : '-'}`);
  }
  console.log(`Reconciliation applied to ${report.rows.length} candidate(s). Run again to confirm it reports 0 (idempotent).`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(() => ctx.close());
