import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppContext } from '../src/core/app-context';
import { DEFAULT_SETTINGS } from '../src/shared/schemas/settings.schema';
import { ValidationError } from '../src/core/errors';
import { migrations } from '../src/core/database/migrations';

const EXPECTED_TABLES = [
  'settings',
  'persona',
  'activity_log',
  'linkedin_prospects',
  'linkedin_conversations',
  'linkedin_messages',
  'linkedin_daily_counters',
  'approval_requests',
  'linkedin_posts',
  'content_calendar',
  'uae_companies',
  'property_leads',
  'whatsapp_commands',
  'schema_migrations'
];

let dir: string;
let ctx: AppContext;

function create(): AppContext {
  return AppContext.create({
    databasePath: join(dir, 'test.sqlite'),
    linkedinProfileDir: join(dir, 'browser', 'linkedin-profile'),
    env: { groqApiKey: null, groqModel: null }
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'linkprospect-'));
  ctx = create();
});

afterEach(() => {
  ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('database + migrations', () => {
  it('creates every Phase 1 table', () => {
    const rows = ctx.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[];
    const names = rows.map((r) => r.name);
    for (const t of EXPECTED_TABLES) expect(names).toContain(t);
  });

  it('is idempotent across reopen', () => {
    ctx.close();
    ctx = create();
    const v = ctx.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number };
    // The whole registered set is applied, once - tracked from the list itself so adding a migration cannot
    // leave this assertion behind (it is the count of applied migrations that matters, not a literal).
    expect(v.v).toBe(Math.max(...migrations.map((m) => m.version)));
    const applied = ctx.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number };
    expect(applied.n).toBe(migrations.length);
  });
});

describe('SettingsService', () => {
  it('hydrates defaults', () => {
    expect(ctx.settings.getAll()).toEqual(DEFAULT_SETTINGS);
    expect(ctx.settings.get('maxFirstMessagesPerDay')).toBe(100);
    expect(ctx.settings.get('messageRampStartLimit')).toBe(50);
    expect(ctx.settings.get('businessTimezone')).toBe('Asia/Dubai');
  });

  it('persists updates across restart', () => {
    ctx.settings.update({ activeHoursStart: '08:30', pauseAutomation: true, linkedinReplyPollMinutes: 5 });
    ctx.close();
    ctx = create();
    const s = ctx.settings.getAll();
    expect(s.activeHoursStart).toBe('08:30');
    expect(s.pauseAutomation).toBe(true);
    expect(s.linkedinReplyPollMinutes).toBe(5);
  });

  it('rejects invalid values with readable details', () => {
    expect(() => ctx.settings.update({ activeHoursStart: '25:00' })).toThrow(ValidationError);
    expect(() => ctx.settings.update({ maxFirstMessagesPerDay: 150 })).toThrow(ValidationError);
    expect(() => ctx.settings.update({ unknownKey: 1 })).toThrow(ValidationError);
  });

  it('rejects cross-field conflicts with a specific reason in details', () => {
    const detailsOf = (fn: () => unknown): string => {
      try {
        fn();
      } catch (err) {
        if (err instanceof ValidationError) return err.details.join(' ');
        throw err;
      }
      throw new Error('expected a ValidationError');
    };
    expect(detailsOf(() => ctx.settings.update({ activeHoursStart: '18:00', activeHoursEnd: '18:00' }))).toMatch(/zero-length/);
    expect(() => ctx.settings.update({ activeHoursStart: '19:00', activeHoursEnd: '02:00' })).not.toThrow(); // overnight windows are valid
    expect(detailsOf(() => ctx.settings.update({ messageRampStartLimit: 90, messageRampMaximum: 80 }))).toMatch(/ramp/i);
    expect(detailsOf(() => ctx.settings.update({ businessTimezone: 'Mars/Olympus' }))).toMatch(/timezone/i);
  });

  it('records the ramp start date once and keeps it after restart', () => {
    const first = ctx.dailyCounter.getStatus(new Date('2026-09-14T06:00:00Z'));
    expect(first.rampStartDate).toBe('2026-09-14');
    expect(first.currentRampDay).toBe(1);
    expect(first.dailyMessageLimit).toBe(50);

    ctx.close();
    ctx = create();
    const later = ctx.dailyCounter.getStatus(new Date('2026-09-18T06:00:00Z'));
    expect(later.rampStartDate).toBe('2026-09-14');
    expect(later.currentRampDay).toBe(5);
    expect(later.dailyMessageLimit).toBe(90);

    const plateau = ctx.dailyCounter.getStatus(new Date('2026-10-01T06:00:00Z'));
    expect(plateau.dailyMessageLimit).toBe(100);
  });

  it('uses the business timezone for the business date', () => {
    // 22:30 UTC on the 14th is 02:30 on the 15th in Dubai (UTC+4).
    const status = ctx.dailyCounter.getStatus(new Date('2026-09-14T22:30:00Z'));
    expect(status.businessDate).toBe('2026-09-15');
    expect(status.withinActiveHours).toBe(false);
  });

  it('reset preserves the ramp start date', () => {
    ctx.dailyCounter.getStatus(new Date('2026-09-14T06:00:00Z'));
    ctx.settings.update({ pauseAutomation: true });
    const reset = ctx.settings.resetToDefaults();
    expect(reset.pauseAutomation).toBe(true); // a reset never releases the emergency stop
    expect(reset.messageRampStartDate).toBe('2026-09-14');
  });
});

describe('PersonaService', () => {
  it('creates a default persona and persists updates across restart', () => {
    const initial = ctx.persona.getPersona();
    expect(initial.tone).toBe('professional');

    ctx.persona.updatePersona({ senderName: 'Sarah', industries: ['Real estate', 'Fintech'], tone: 'friendly' });
    ctx.close();
    ctx = create();
    const p = ctx.persona.getPersona();
    expect(p.senderName).toBe('Sarah');
    expect(p.industries).toEqual(['Real estate', 'Fintech']);
    expect(p.tone).toBe('friendly');
  });

  it('rejects invalid persona data', () => {
    expect(() => ctx.persona.updatePersona({ tone: 'shouty' })).toThrow(ValidationError);
    expect(() => ctx.persona.updatePersona({ notAField: true })).toThrow(ValidationError);
  });
});

describe('ActivityService', () => {
  it('logs newest first and redacts secrets', () => {
    ctx.activity.info('system', 'first', 'first entry');
    ctx.activity.error('groq', 'second', 'failed with key gsk_abcdefghijklmnopqrstuvwxyz', {
      metadata: { apiKey: 'gsk_secret', model: 'llama' }
    });
    const { items } = ctx.activity.list({ limit: 2, offset: 0 });
    expect(items[0].action).toBe('second');
    expect(items[0].summary).not.toContain('gsk_abcdefghijklmnopqrstuvwxyz');
    expect(items[0].summary).toContain('[REDACTED]');
    expect(items[0].metadata?.apiKey).toBe('[REDACTED]');
    expect(items[0].metadata?.model).toBe('llama');
    expect(items[1].action).toBe('first');
  });

  it('filters by category and severity', () => {
    ctx.activity.warning('persona', 'x', 'warn');
    const { items, total } = ctx.activity.list({ limit: 10, offset: 0, category: 'persona', severity: 'warning' });
    expect(total).toBe(1);
    expect(items[0].summary).toBe('warn');
  });
});

describe('DashboardService', () => {
  it('returns zero counts for empty modules', () => {
    const s = ctx.dashboard.getSummary();
    expect(s.pendingApprovals).toBe(0);
    expect(s.messagesSentToday).toBe(0);
    expect(s.newPropertyLeads).toBe(0);
  });
});

describe('GroqService', () => {
  it('reports a clean error when the key is missing', async () => {
    const result = await ctx.groq.testConnection();
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/GROQ_API_KEY/);
    expect(ctx.groq.getStatus()).toEqual({ configured: false, model: DEFAULT_SETTINGS.groqModel, keyHint: null });
    expect(ctx.groq.getStatus().model).toBe('openai/gpt-oss-120b'); // fallback when neither setting nor GROQ_MODEL is set
  });

  it('an explicitly configured model is never overwritten by the fallback (setting > GROQ_MODEL > default)', () => {
    const withEnv = AppContext.create({
      databasePath: join(dir, 'm.sqlite'),
      linkedinProfileDir: join(dir, 'browser', 'linkedin-profile'),
      env: { groqApiKey: null, groqModel: 'qwen/qwen3.8-27b' }
    });
    expect(withEnv.groq.getStatus().model).toBe('qwen/qwen3.8-27b');
    withEnv.settings.update({ groqModel: 'openai/gpt-oss-20b' });
    expect(withEnv.groq.getStatus().model).toBe('openai/gpt-oss-20b');
    withEnv.close();
  });

  it('never exposes the key in status', () => {
    const withKey = AppContext.create({
      databasePath: join(dir, 'k.sqlite'),
      linkedinProfileDir: join(dir, 'browser', 'linkedin-profile'),
      env: { groqApiKey: 'gsk_1234567890abcdefghijklmnop', groqModel: 'test-model' }
    });
    const status = withKey.groq.getStatus();
    expect(status.configured).toBe(true);
    expect(status.keyHint).toBe('gsk_...mnop');
    expect(JSON.stringify(status)).not.toContain('1234567890');
    withKey.close();
  });
});
