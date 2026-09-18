/**
 * CLI for the one-off reviewed repair of a historical FALSE clean failure
 * (`src/core/maintenance/resolve-historical-uncertain.ts`).
 *
 * Live case it was written for: message 624, a stage-4 follow-up recorded
 * FAILED / SEND_CONTROL_UNAVAILABLE although its Playwright log had reached
 * "performing click action" - the operator has since seen the message in the
 * LinkedIn conversation, so the delivery was real and must be accounted for
 * exactly once instead of staying eligible to be sent again.
 *
 * Dry run (default - reads, changes nothing):
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/resolve-historical-uncertain.ts \
 *     --message-id 624 --prospect-id 20 --candidate-id 1 \
 *     --submitted-at 2026-09-17T20:14:29.000Z --verified-by "Operator saw it in LinkedIn 2026-09-18"
 *
 * Apply: add --apply. Back up the database first (the app must be closed).
 *
 * This process NEVER opens LinkedIn: the LinkedIn provider is replaced by a
 * stub whose every method throws, so a send is not merely unintended here, it
 * is impossible. Message bodies are never printed.
 */
import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { AppContext } from '../src/core/app-context';
import { resolveDatabasePath } from '../src/core/database/paths';
import { resolveHistoricalUncertainSend } from '../src/core/maintenance/resolve-historical-uncertain';
import type { LinkedInProvider } from '../src/core/providers';

loadDotenv({ path: resolve(process.cwd(), '.env') });

const arg = (name: string): string | null => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
};
const num = (name: string): number | null => {
  const raw = arg(name);
  const n = raw === null ? NaN : Number(raw);
  return Number.isInteger(n) ? n : null;
};

const messageId = num('message-id');
const prospectId = num('prospect-id');
const candidateId = num('candidate-id');
const submittedAt = arg('submitted-at');
const verifiedBy = arg('verified-by');
const apply = process.argv.includes('--apply');

if (messageId === null || prospectId === null || candidateId === null || !submittedAt || !verifiedBy) {
  console.error('usage: resolve-historical-uncertain.ts --message-id <n> --prospect-id <n> --candidate-id <n> --submitted-at <iso> --verified-by "<note>" [--apply]');
  process.exit(2);
}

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

/** Whitelisted fields only: a message body must never reach a log or a terminal. */
const showMessage = (m: ReturnType<typeof ctx.messageRepo.get>): unknown =>
  m === null
    ? null
    : {
        id: m.id,
        prospectId: m.prospectId,
        candidateId: m.candidateId,
        stage: m.stage,
        messageType: m.messageType,
        status: m.status,
        errorCode: m.errorCode,
        submittedAt: m.submittedAt,
        sentAt: m.sentAt,
        confirmedAt: m.confirmedAt,
        sentBusinessDate: m.sentBusinessDate,
        version: m.version,
        fingerprintPrefix: m.sendFingerprint ? `${m.sendFingerprint.slice(0, 8)}...` : null,
        bodyChars: m.messageText.length
      };

try {
  console.log(`Database: ${databasePath}`);
  console.log(`Mode: ${apply ? 'APPLY (writes)' : 'DRY RUN (no writes)'}`);
  const report = resolveHistoricalUncertainSend(
    {
      db: ctx.db,
      messages: ctx.messageRepo,
      followUps: ctx.followUpRepo,
      campaigns: ctx.campaigns,
      settings: ctx.settings,
      sending: ctx.sending,
      activity: ctx.activity
    },
    {
      messageId,
      expect: { prospectId, candidateId, sendStatus: 'failed', errorCode: 'SEND_CONTROL_UNAVAILABLE', candidateStatus: 'FAILED' },
      submittedAt,
      verifiedBy,
      apply
    }
  );

  console.log('before:', JSON.stringify(showMessage(report.before?.message ?? null)));
  console.log('before candidate:', JSON.stringify(report.before?.candidate ? { id: report.before.candidate.id, status: report.before.candidate.status, attempts: report.before.candidate.attempts } : null));
  if (report.problems.length > 0) {
    console.error('ABORTED - preconditions not met:');
    for (const p of report.problems) console.error(`  - ${p}`);
    process.exitCode = 1;
  } else if (!report.applied) {
    console.log('Preconditions OK. Nothing was written (dry run). Re-run with --apply to repair.');
  } else {
    console.log('after:', JSON.stringify(showMessage(report.after?.message ?? null)));
    console.log('after candidate:', JSON.stringify(report.after?.candidate ? { id: report.after.candidate.id, status: report.after.candidate.status, attempts: report.after.candidate.attempts } : null));
    console.log('Repair applied: the historical send now counts exactly once.');
  }
} finally {
  ctx.close();
}
