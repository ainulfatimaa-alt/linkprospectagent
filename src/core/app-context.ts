import { closeDatabase, openDatabase, type AppDatabase } from './database/database';
import { SettingsRepository } from './database/repositories/settings.repository';
import { PersonaRepository } from './database/repositories/persona.repository';
import { ActivityRepository } from './database/repositories/activity.repository';
import { DashboardRepository } from './database/repositories/dashboard.repository';
import { DailyCounterRepository } from './database/repositories/daily-counter.repository';
import { ActivityService } from './activity/activity.service';
import { SettingsService } from './settings/settings.service';
import { PersonaService } from './persona/persona.service';
import { DashboardService } from './dashboard/dashboard.service';
import { DailyCounterService } from './linkedin/daily-counter.service';
import { GroqService } from './groq/groq.service';
import type { GroqConfig } from './groq/groq.types';
import type { LinkedInProvider } from './providers';
import { LinkedInBrowserProvider } from './linkedin/LinkedInBrowserProvider';
import { LinkedInSessionService } from './linkedin/linkedin-session.service';

export interface AppContextOptions {
  databasePath: string;
  /** Dedicated LinkedIn browser profile directory (never the user's everyday browser profile). */
  linkedinProfileDir: string;
  /** Secrets are read from the environment in the main process only. */
  env: { groqApiKey: string | null; groqModel: string | null };
  /** Test seam: inject a fake LinkedIn provider instead of launching a real browser. */
  linkedinProviderFactory?: (opts: { onBrowserClosed: (reason: string) => void }) => LinkedInProvider;
}

/**
 * Composition root: wires repositories and services together over one
 * database connection. Used by the Electron main process and by CLI scripts.
 */
export class AppContext {
  readonly db: AppDatabase;
  readonly databasePath: string;
  readonly activity: ActivityService;
  readonly settings: SettingsService;
  readonly persona: PersonaService;
  readonly dashboard: DashboardService;
  readonly dailyCounter: DailyCounterService;
  readonly groq: GroqService;
  readonly linkedinProvider: LinkedInProvider;
  readonly linkedinSession: LinkedInSessionService;

  private constructor(opts: AppContextOptions, db: AppDatabase) {
    this.db = db;
    this.databasePath = opts.databasePath;
    this.activity = new ActivityService(new ActivityRepository(db));
    this.settings = new SettingsService(new SettingsRepository(db), this.activity);
    this.persona = new PersonaService(new PersonaRepository(db), this.activity);
    const dashboardRepo = new DashboardRepository(db);
    this.dashboard = new DashboardService(dashboardRepo, this.settings);
    this.dailyCounter = new DailyCounterService(this.settings, new DailyCounterRepository(db), dashboardRepo);
    this.groq = new GroqService(
      {
        getConfig: (): GroqConfig => ({
          apiKey: opts.env.groqApiKey,
          // Settings override the .env default so the model can be changed in the UI.
          model: this.settings.get('groqModel') || opts.env.groqModel || 'llama-3.3-70b-versatile',
          baseUrl: 'https://api.groq.com/openai/v1'
        })
      },
      this.activity
    );

    // LinkedIn session (Phase 2). The provider is the only Playwright user; the
    // service owns login flow, pause policy and status. No sending exists yet.
    let sessionRef: LinkedInSessionService | null = null;
    const onBrowserClosed = (reason: string): void => sessionRef?.handleBrowserClosedExternally(reason);
    this.linkedinProvider = opts.linkedinProviderFactory
      ? opts.linkedinProviderFactory({ onBrowserClosed })
      : new LinkedInBrowserProvider({
          profileDir: opts.linkedinProfileDir,
          getLaunchConfig: () => ({
            channel: this.settings.get('linkedinBrowserChannel'),
            navigationTimeoutMs: this.settings.get('linkedinNavigationTimeoutSeconds') * 1000
          }),
          onBrowserClosed
        });
    this.linkedinSession = new LinkedInSessionService(this.linkedinProvider, this.settings, this.activity, {
      profilePath: opts.linkedinProfileDir,
      loginPollMs: 3_000
    });
    sessionRef = this.linkedinSession;
  }

  static create(opts: AppContextOptions): AppContext {
    const opened = openDatabase(opts.databasePath);
    const ctx = new AppContext(opts, opened.db);
    if (opened.migrations.applied.length > 0) {
      ctx.activity.info(
        'database',
        'migrated',
        `Applied ${opened.migrations.applied.length} migration(s); schema version ${opened.migrations.currentVersion}.`,
        { metadata: { applied: opened.migrations.applied.map((m) => `${m.version}_${m.name}`) } }
      );
    }
    ctx.settings.ensureDefaults();
    // Seed the model setting from .env on first run only.
    if (opts.env.groqModel && !ctx.settings.get('groqModel')) {
      ctx.settings.update({ groqModel: opts.env.groqModel });
    }
    return ctx;
  }

  /** Close the browser (profile kept) and then the database. */
  async shutdown(): Promise<void> {
    await this.linkedinSession.shutdown();
    this.close();
  }

  close(): void {
    closeDatabase(this.db);
  }
}
