import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { DiscoveryRepository } from '../database/repositories/discovery.repository';
import type { SocialResearchRepository, SocialTaskEndStatus } from '../database/repositories/social-research.repository';
import type { DiscoveryService } from '../discovery/discovery.service';
import type { SocialReadOptions, SocialReadResult } from '../providers';
import type { SocialSessionService } from './social-session.service';
import type { DiscoveryJob, DiscoverySource, DiscoverySourceKind, SourceHealth, SourceRunResult } from '../../shared/types/discovery';
import {
  SOCIAL_PLATFORM_LABEL,
  SOCIAL_TASK_PREFIX,
  type SocialPlatform,
  type SocialResearchOverview,
  type SocialResearchProgress,
  type SocialResearchTask,
  type SocialSessionStatus,
  type SocialSourceResult,
  type SourceReadOutcome
} from '../../shared/types/social';
import { researchSettingsOf } from '../../shared/schemas/social-research-settings';
import { toBusinessDate } from '../../shared/utils/time';
import { ConfigurationError, ConflictError, NotFoundError, ValidationError, describeError } from '../errors';
import { postInScope, type ResearchScope } from './research-scope';

/**
 * A run started from one-prompt AI research: explicit sources (read even when
 * they are not enabled for this platform's own daily queue) and the plan's
 * scope and limits instead of the platform's research settings.
 */
export interface SocialRunOptions {
  sourceIds: number[];
  scope: ResearchScope;
  maxPosts: number;
  minRelevance: number;
  researchRunCode: string;
}

/** Reads one configured source in the platform's signed-in window and returns normalized posts. */
export type SocialSourceReader = (source: DiscoverySource, options: SocialReadOptions) => Promise<SocialReadResult>;

export interface SocialResearchDeps {
  platform: SocialPlatform;
  /** Source kinds this platform researches (e.g. instagram_account + instagram_hashtag). */
  sourceKinds: DiscoverySourceKind[];
  /** What the operator adds, for messages ("Facebook group", "Instagram account or hashtag", ...). */
  sourceNoun: string;
  /** Where the operator starts runs, for messages. */
  pageName: string;
  read: SocialSourceReader;
  repo: SocialResearchRepository;
  discoveryRepo: DiscoveryRepository;
  discovery: DiscoveryService;
  session: SocialSessionService;
  settings: SettingsService;
  activity: ActivityService;
  now?: () => Date;
}

const HEALTH: Record<SourceReadOutcome, SourceHealth | null> = {
  OK: 'OK',
  NOT_ACCESSIBLE: 'NOT_ACCESSIBLE',
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  BLOCKED: 'BLOCKED',
  RATE_LIMITED: 'RATE_LIMITED',
  LAYOUT_UNRECOGNIZED: 'ERROR',
  ERROR: 'ERROR',
  STOPPED: null,
  NOT_RUN: null
};

/**
 * Supervised research for one platform, in the operator's own signed-in
 * browser window.
 *
 * The platforms' terms do not allow unattended automated collection, so
 * nothing here runs on its own: the daily scheduler only QUEUES a task, and a
 * run starts when the operator presses Start, in the visible, signed-in
 * window, where the operator can watch and stop it at any time. A run reads
 * the configured sources one by one (content the account can already see),
 * keeps only in-scope posts, and feeds them through the normal discovery
 * pipeline (de-duplication, grounded AI classification, scoring, leads,
 * Excel). The run's end state is honest:
 *  - COMPLETED only when every source was fully read and classified,
 *  - RESTRICTED when a security check, restriction or rate limit stopped it,
 *  - DISCONNECTED when the account was signed out or the window closed,
 *  - PARTIAL / FAILED when sources could not be read,
 * and what was read before a stop is still processed.
 */
export class SocialResearchService {
  readonly platform: SocialPlatform;
  private progress: SocialResearchProgress | null = null;
  private stopRequested = false;
  /** True while start() is checking the session (a second Start click is refused, not queued behind it). */
  private starting = false;
  private inFlight: Promise<SocialResearchTask | null> | null = null;
  private readonly now: () => Date;
  private readonly label: string;
  private readonly action: string;

  constructor(private readonly deps: SocialResearchDeps) {
    this.platform = deps.platform;
    this.now = deps.now ?? (() => new Date());
    this.label = SOCIAL_PLATFORM_LABEL[deps.platform];
    this.action = deps.platform.toUpperCase();
  }

  sources(): DiscoverySource[] {
    return this.deps.discoveryRepo.listSources().filter((s) => this.deps.sourceKinds.includes(s.kind));
  }

  task(id: number): SocialResearchTask | null {
    return this.deps.repo.get(id);
  }

  /** @deprecated Facebook name for sources(). */
  groups(): DiscoverySource[] {
    return this.sources();
  }

  isRunning(): boolean {
    return this.starting || this.inFlight !== null;
  }

  overview(): SocialResearchOverview {
    return {
      platform: this.platform,
      session: this.deps.session.getStatus(),
      sources: this.sources(),
      queued: this.deps.repo.listQueued(),
      running: this.progress ? { ...this.progress, stopRequested: this.stopRequested } : null,
      recent: this.deps.repo.listRecent(20)
    };
  }

  /** Startup: a run cannot survive an app restart. */
  recoverAfterRestart(): void {
    const n = this.deps.repo.interruptRunning(this.now().toISOString(), 'The app stopped while this research task was running.');
    if (n > 0) this.deps.activity.warning('intelligence', `${this.action}_RESEARCH_INTERRUPTED`, `${n} ${this.label} research task(s) were interrupted by an app restart; start a new run when ready.`);
  }

  /**
   * Daily scheduler hook: queue (never run) today's research task when the
   * platform's daily queue is on and enabled sources exist. Idempotent per day.
   */
  queueScheduled(businessDate: string): SocialResearchTask | null {
    if (!researchSettingsOf(this.deps.settings.getAll(), this.platform).dailyQueue) return null;
    const sources = this.sources().filter((g) => g.enabled);
    if (sources.length === 0 || this.deps.repo.hasScheduledFor(businessDate)) return null;
    const at = this.now().toISOString();
    const task = this.deps.repo.queue('scheduled', businessDate, sources.map((g) => g.id), at);
    if (!task) return null;
    this.deps.repo.supersedeQueuedBefore(task.id, at);
    this.deps.activity.info('intelligence', `${this.action}_RESEARCH_QUEUED`, `${this.label} research ${task.code} is queued for ${sources.length} source(s). It runs only when you start it (${this.deps.pageName}).`, { metadata: { taskId: task.id } });
    return task;
  }

  cancel(taskId: number): SocialResearchTask {
    if (!this.deps.repo.cancelQueued(taskId, this.now().toISOString())) throw new ValidationError('Only a queued research task can be cancelled.');
    return this.deps.repo.get(taskId)!;
  }

  /** Ask the running research to stop after the current step. */
  stop(): SocialResearchProgress | null {
    if (!this.progress) return null;
    this.stopRequested = true;
    this.deps.activity.info('intelligence', `${this.action}_RESEARCH_STOP_REQUESTED`, `Stop requested for ${this.progress.taskCode}.`);
    return { ...this.progress, stopRequested: true };
  }

  /** Close the window (a running research run is asked to stop first). The sign-in is kept. */
  async closeBrowser(): Promise<SocialSessionStatus> {
    this.stop();
    return this.deps.session.closeBrowser();
  }

  /** Disconnect (remove the saved sign-in). Refused while a run is in progress: stop it first. */
  async disconnect(): Promise<SocialSessionStatus> {
    if (this.isRunning()) throw new ConflictError(`${this.label} research is running. Stop it before disconnecting.`);
    return this.deps.session.disconnect();
  }

  /** Test / shutdown helper: resolves when the current run has finished. */
  async waitForIdle(): Promise<void> {
    await this.inFlight?.catch(() => undefined);
  }

  /**
   * Start a supervised run (a queued task, or a new manual one). Verifies the
   * window is signed in first; the run then continues in the background and
   * is followed through overview().
   */
  async start(taskId?: number, options?: SocialRunOptions): Promise<SocialResearchTask> {
    if (this.starting || this.inFlight || this.deps.repo.running()) throw new ConflictError(`${this.label} research is already running.`);
    this.starting = true;
    try {
      return await this.startClaimed(taskId, options);
    } finally {
      this.starting = false;
    }
  }

  private async startClaimed(taskId?: number, options?: SocialRunOptions): Promise<SocialResearchTask> {
    const sources = options ? this.sources().filter((g) => options.sourceIds.includes(g.id)) : this.sources().filter((g) => g.enabled);
    if (sources.length === 0) throw new ValidationError(options ? `None of the selected ${this.deps.sourceNoun}s exist any more.` : `Add and enable at least one ${this.deps.sourceNoun} first.`);
    let existing: SocialResearchTask | null = null;
    if (taskId !== undefined) {
      existing = this.deps.repo.get(taskId);
      if (!existing) throw new NotFoundError(`Research task ${SOCIAL_TASK_PREFIX[this.platform]}-${taskId} was not found.`);
      if (existing.status !== 'queued') throw new ValidationError(`${existing.code} is ${existing.status}; only a queued task can be started.`);
    }

    const state = await this.deps.session.verifyForResearch();
    if (!state) throw new ConfigurationError(`The ${this.label} window is not open. Use "Connect ${this.label}" and sign in first.`);
    if (state.state !== 'CONNECTED') throw new ConfigurationError(`${this.label} is not ready (${state.state}): ${state.reason}`);
    if (this.deps.discoveryRepo.runningJob()) throw new ConflictError(`Another research run or discovery job is running; start ${this.label} research when it finishes.`);

    const now = this.now();
    const businessDate = toBusinessDate(now, this.deps.settings.get('businessTimezone'));
    const task = existing ?? this.deps.repo.queue('manual', businessDate, sources.map((g) => g.id), now.toISOString());
    if (!task || !this.deps.repo.claim(task.id, now.toISOString())) throw new ConflictError(`${this.label} research is already running.`);
    const job = this.deps.discoveryRepo.startJob('manual', businessDate, { platform: this.platform, researchTaskId: task.id, supervised: true, sources: sources.map((g) => (g.query ? `${g.target} · ${g.query}` : g.target)), ...(options ? { researchRunCode: options.researchRunCode, minRelevance: options.minRelevance, categories: options.scope.categories, locations: options.scope.locations } : {}) }, now.toISOString());
    if (!job) {
      this.deps.repo.finish(task.id, { status: 'failed', finishedAt: now.toISOString(), results: [], propertyLeads: 0, businessLeads: 0, error: 'A discovery job was already running.' });
      throw new ConflictError(`Another research run or discovery job is running; start ${this.label} research when it finishes.`);
    }
    this.deps.repo.setJob(task.id, job.id);
    this.stopRequested = false;
    this.progress = { platform: this.platform, taskId: task.id, taskCode: task.code, currentSource: null, sourcesDone: 0, sourcesTotal: sources.length, postsSeen: 0, stopRequested: false, phase: 'checking' };
    this.deps.activity.info('intelligence', `${this.action}_RESEARCH_STARTED`, `${this.label} research ${task.code} started for ${sources.length} source(s) in the visible ${this.label} window.`, { metadata: { taskId: task.id, jobId: job.id } });
    this.inFlight = this.run(task, job, sources, options).finally(() => {
      this.inFlight = null;
      this.progress = null;
      this.stopRequested = false;
    });
    return this.deps.repo.get(task.id)!;
  }

  // ---------------------------------------------------------------------------

  private async run(task: SocialResearchTask, job: DiscoveryJob, sources: DiscoverySource[], options?: SocialRunOptions): Promise<SocialResearchTask | null> {
    const s = this.deps.settings.getAll();
    const settings = researchSettingsOf(s, this.platform);
    const research = options ? { ...settings, maxPosts: options.maxPosts, lookbackDays: options.scope.lookbackDays, relevanceThreshold: options.minRelevance } : settings;
    const scope = options?.scope ?? this.deps.discovery.researchScope(this.platform);
    const results: SocialSourceResult[] = sources.map((g) => ({ sourceId: g.id, name: g.name, target: g.query ? `${g.target} · ${g.query}` : g.target, outcome: 'NOT_RUN', postsSeen: 0, postsInScope: 0, newPosts: 0, duplicates: 0, detail: null }));
    const qualifiedBySource = new Map<number, number>();
    const errors: string[] = [];
    const totals = { retrieved: 0, newPosts: 0, duplicates: 0, classified: 0, qualified: 0, propertyLeads: 0, businessLeads: 0 };
    let fatal: { status: 'restricted' | 'disconnected'; message: string } | null = null;
    try {
      for (let i = 0; i < sources.length; i++) {
        const g = sources[i];
        const r = results[i];
        if (this.stopRequested) {
          r.outcome = 'STOPPED';
          r.detail = 'Not read: stopped by the operator.';
          continue;
        }
        if (fatal) {
          r.detail = `Not read: ${fatal.message}`;
          continue;
        }
        this.progress = { ...this.progress!, currentSource: g.name, phase: 'reading' };
        const seenBefore = this.progress.postsSeen;
        const now = this.now();
        let read: SocialReadResult;
        try {
          read = await this.deps.read(g, {
            maxPosts: research.maxPosts,
            pauseMs: research.pauseSeconds * 1000,
            sinceIso: new Date(now.getTime() - research.lookbackDays * 86_400_000).toISOString(),
            now,
            timeZone: s.businessTimezone,
            shouldStop: () => this.stopRequested,
            onProgress: (n) => {
              if (this.progress) this.progress = { ...this.progress, postsSeen: seenBefore + n };
            }
          });
        } catch (err) {
          read = { outcome: 'ERROR', state: { state: 'UNKNOWN', isAuthenticated: false, reason: 'Browser error.', currentUrl: null, detectedAt: this.now().toISOString() }, posts: [], seen: 0, detail: describeError(err).slice(0, 200) };
        }
        this.deps.session.recordObservedState(read.state);

        const inScope = read.posts.filter((p) => postInScope(p, scope, this.now()).inScope);
        const stored = this.deps.discovery.ingestPosts(inScope, g.id, job.id);
        Object.assign(r, { outcome: read.outcome, postsSeen: read.seen, postsInScope: inScope.length, newPosts: stored.newPosts, duplicates: stored.duplicates + stored.existing, detail: read.detail });
        totals.retrieved += inScope.length;
        totals.newPosts += stored.newPosts;
        totals.duplicates += stored.duplicates + stored.existing;
        this.progress = { ...this.progress!, sourcesDone: i + 1, postsSeen: seenBefore + read.seen };

        const health = HEALTH[read.outcome];
        if (health) this.deps.discoveryRepo.setSourceHealth(g.id, health, read.detail, read.outcome === 'OK');
        if (read.outcome !== 'OK') errors.push(`${g.name}: ${read.outcome}${read.detail ? ` - ${read.detail}` : ''}`);
        if (read.outcome === 'BLOCKED' || read.outcome === 'RATE_LIMITED') {
          fatal = { status: 'restricted', message: read.outcome === 'RATE_LIMITED' ? `${this.label} is limiting requests from this account; research stopped.` : `${this.label} showed a security check or restriction; research stopped.` };
        } else if (read.outcome === 'LOGIN_REQUIRED') {
          fatal = { status: 'disconnected', message: `${this.label} is signed out or the window was closed; research stopped.` };
        }
        if (fatal) {
          this.deps.activity.warning('intelligence', `${this.action}_RESEARCH_BLOCKED`, `${task.code}: ${fatal.message} ${read.detail ?? ''}`.trim(), { metadata: { taskId: task.id, source: g.target, state: read.state.state } });
        }
      }

      this.progress = { ...this.progress!, currentSource: null, phase: 'classifying' };
      const c = await this.deps.discovery.classifyForJob(
        job.id,
        s.discoveryMaxClassificationsPerJob,
        (sourceId, qualified) => {
          if (sourceId && qualified) qualifiedBySource.set(sourceId, (qualifiedBySource.get(sourceId) ?? 0) + 1);
        },
        options ? { scope: options.scope, threshold: options.minRelevance, focus: research.instructions || null } : undefined
      );
      Object.assign(totals, { classified: c.classified, qualified: c.qualified, propertyLeads: c.propertyLeads, businessLeads: c.businessLeads });
      if (c.stoppedReason) errors.push(c.stoppedReason);

      this.progress = { ...this.progress!, phase: 'finishing' };
      const anyOk = results.some((r) => r.outcome === 'OK');
      const allOk = results.every((r) => r.outcome === 'OK');
      const somethingRead = anyOk || totals.retrieved > 0;
      const status: SocialTaskEndStatus = fatal
        ? fatal.status
        : this.stopRequested
          ? somethingRead
            ? 'partial'
            : 'cancelled'
          : allOk && !c.stoppedReason
            ? 'completed'
            : somethingRead
              ? 'partial'
              : 'failed';
      const jobStatus: DiscoveryJob['status'] = status === 'restricted' || status === 'disconnected' ? (somethingRead ? 'partial' : 'failed') : status;
      const report = await this.deps.discovery.writeAutoReport(job.businessDate);
      if (report.error) errors.push(report.error);
      const finishedAt = this.now().toISOString();
      this.deps.discoveryRepo.finishJob(job.id, {
        status: jobStatus,
        finishedAt,
        ...totals,
        failures: results.filter((r) => r.outcome !== 'OK' && r.outcome !== 'STOPPED').length,
        sourceResults: results.map((r): SourceRunResult => ({ sourceId: r.sourceId, name: r.name, platform: this.platform, health: HEALTH[r.outcome] ?? 'UNKNOWN', retrieved: r.postsInScope, newPosts: r.newPosts, duplicates: r.duplicates, qualified: qualifiedBySource.get(r.sourceId) ?? 0, error: r.outcome === 'OK' ? null : r.detail ?? r.outcome })),
        errors: errors.slice(0, 50),
        reportPath: report.path
      });
      this.deps.repo.finish(task.id, { status, finishedAt, results, propertyLeads: totals.propertyLeads, businessLeads: totals.businessLeads, error: fatal?.message ?? (status === 'completed' ? null : errors[0] ?? null) });
      this.deps.activity[status === 'completed' ? 'info' : 'warning']('intelligence', `${this.action}_RESEARCH_FINISHED`, `${this.label} research ${task.code} ${status}: ${results.filter((r) => r.outcome === 'OK').length}/${results.length} source(s) read, ${totals.retrieved} relevant post(s), ${totals.propertyLeads} property lead(s), ${totals.businessLeads} business lead(s).`, {
        metadata: { taskId: task.id, jobId: job.id, status, errors: errors.slice(0, 5) }
      });
    } catch (err) {
      const message = describeError(err).slice(0, 300);
      const finishedAt = this.now().toISOString();
      this.deps.discoveryRepo.finishJob(job.id, { status: 'failed', finishedAt, ...totals, failures: results.length, sourceResults: [], errors: [...errors, message].slice(0, 50), reportPath: null });
      this.deps.repo.finish(task.id, { status: 'failed', finishedAt, results, propertyLeads: totals.propertyLeads, businessLeads: totals.businessLeads, error: message });
      this.deps.activity.error('intelligence', `${this.action}_RESEARCH_FAILED`, `${this.label} research ${task.code} failed: ${message}`, { cause: err, metadata: { taskId: task.id } });
    }
    return this.deps.repo.get(task.id);
  }
}
