import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { DiscoveryRepository } from '../database/repositories/discovery.repository';
import type { ResearchRepository } from '../database/repositories/research.repository';
import type { SocialResearchService } from '../social/social-research.service';
import type { SocialSessionService } from '../social/social-session.service';
import type { SourceDiscoveryProvider } from '../providers';
import type { DiscoverySource } from '../../shared/types/discovery';
import { zonedDateTime } from '../../shared/utils/time';
import {
  type FacebookGroupGate,
  type PlatformDiagnostics,
  type PlatformRunOutcome,
  type PlatformRunResult,
  type ResearchOverview,
  type ResearchPlan,
  type ResearchRun,
  type ResearchRunDetail,
  type ResearchRunSource,
  type ResearchRunStatus,
  type ResearchSourceCandidate,
  type SavedResearch,
  type SourceDiscoveryResult,
  type StartResearchOptions
} from '../../shared/types/research';
import { SOCIAL_PLATFORMS, SOCIAL_PLATFORM_LABEL, type SocialPlatform, type SocialTaskStatus } from '../../shared/types/social';
import { researchSettingsOf } from '../../shared/schemas/social-research-settings';
import { toBusinessDate } from '../../shared/utils/time';
import { ConflictError, NotFoundError, ValidationError, describeError } from '../errors';
import { interpretResearchPrompt, normalizePlan, PromptInterpretationError } from './research-plan';
import { candidateKey, preselect, scoreSource, suggestedSources } from './source-discovery';
import { groupUrl } from '../facebook/facebook-page';
import { researchRunCode } from '../database/repositories/research.repository';

export interface AiResearchPlatform {
  research: SocialResearchService;
  session: SocialSessionService;
  /** Source discovery on the platform's own search pages (in its signed-in, visible window). */
  discovery: SourceDiscoveryProvider;
}

export interface AiResearchDeps {
  repo: ResearchRepository;
  discoveryRepo: DiscoveryRepository;
  platforms: Record<SocialPlatform, AiResearchPlatform>;
  settings: SettingsService;
  activity: ActivityService;
  /** Saves the business day's lead workbook into a folder (the daily report writer); returns the file path. */
  writeDailyReport?: (businessDate: string, folder: string) => Promise<string>;
  now?: () => Date;
}

export interface SaveDailyOptions {
  name?: string;
  /** HH:MM, business time zone; null/undefined = the app-wide daily time. */
  dailyTime?: string | null;
  exportFolder?: string | null;
  platforms?: SocialPlatform[];
  lookbackDays?: number;
}

const TASK_OUTCOME: Partial<Record<SocialTaskStatus, PlatformRunOutcome>> = {
  completed: 'completed',
  partial: 'partial',
  restricted: 'restricted',
  disconnected: 'failed',
  failed: 'failed',
  cancelled: 'stopped',
  interrupted: 'failed'
};

/**
 * One-prompt AI lead research: prompt -> editable plan -> sources (suggested
 * from the plan, plus discovered on each platform's own search page in the
 * operator's signed-in window) -> the existing supervised research per
 * platform for the sources the operator keeps selected -> leads -> Excel.
 *
 * Honest by construction: a run is COMPLETED only when every platform the plan
 * covers actually read every selected source. A platform whose window is not
 * signed in, that has no selected source, or that hit a security check makes
 * the run PARTIAL / RESTRICTED, and the per-platform result says why. Daily
 * research only PREPARES a run (awaiting review); reading always happens in
 * the visible windows, started by the operator.
 */
export class AiResearchService {
  private readonly now: () => Date;
  private stopRequested = false;
  private currentPlatform: SocialPlatform | null = null;
  private inFlight: Promise<void> | null = null;
  private readonly discovering = new Set<SocialPlatform>();
  /** The last Facebook group search per run (in memory: after a restart, Start searches again). */
  private readonly facebookSearch = new Map<number, SourceDiscoveryResult | 'searching'>();
  /** Group searches started by the app itself (awaited by waitForIdle). */
  private readonly autoSearches = new Set<Promise<unknown>>();

  constructor(private readonly deps: AiResearchDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  // ---- plans ----------------------------------------------------------------

  /** Preview the plan for a prompt (nothing is stored). */
  previewPlan(prompt: string): ResearchPlan {
    try {
      return interpretResearchPrompt(prompt, { minRelevance: this.deps.settings.get('discoveryRelevanceThreshold') });
    } catch (err) {
      if (err instanceof PromptInterpretationError) throw new ValidationError(err.message);
      throw err;
    }
  }

  /** Create a run from a prompt (and optionally an operator-edited plan). Suggested sources are added and pre-selected. */
  createRun(prompt: string, plan?: ResearchPlan): ResearchRunDetail {
    const p = normalizePlan(plan ? { ...plan, prompt: prompt.trim() || plan.prompt } : this.previewPlan(prompt));
    if (p.categories.length === 0) throw new ValidationError('Choose at least one kind of lead.');
    if (p.platforms.length === 0) throw new ValidationError('Choose at least one platform.');
    const at = this.now().toISOString();
    const run = this.deps.repo.createRun({ prompt: p.prompt, plan: p, status: 'draft', trigger: 'manual', savedSearchId: null, businessDate: this.businessDate(), at });
    if (!run) throw new ConflictError('The research request could not be saved.');
    this.addCandidates(run.id, this.planCandidates(p), p.maxSourcesPerPlatform);
    this.deps.activity.info('intelligence', 'AI_RESEARCH_CREATED', `Research ${run.code} prepared: ${p.categories.length} lead type(s), ${p.locations.length > 0 ? p.locations.join(', ') : 'all UAE'}, last ${p.lookbackDays} day(s).`, { metadata: { runId: run.id } });
    // Facebook in the plan without a group: search Facebook's own group search now (signed in only), for review before anything is read.
    this.searchFacebookIfNeeded(run.id);
    return this.get(run.id);
  }

  /** Replace a run's plan before it starts; new suggestions are added, the operator's selections are kept. */
  updatePlan(runId: number, plan: ResearchPlan): ResearchRunDetail {
    const run = this.require(runId);
    const p = normalizePlan({ ...plan, prompt: run.prompt });
    if (p.categories.length === 0) throw new ValidationError('Choose at least one kind of lead.');
    if (p.platforms.length === 0) throw new ValidationError('Choose at least one platform.');
    if (!this.deps.repo.updatePlan(runId, p, this.now().toISOString())) throw new ConflictError(`${run.code} has already started; its plan can no longer be changed.`);
    this.addCandidates(runId, this.planCandidates(p), p.maxSourcesPerPlatform);
    // New Facebook search terms make an earlier "nothing found" stale.
    if (this.facebookSearch.get(runId) !== 'searching') this.facebookSearch.delete(runId);
    return this.get(runId);
  }

  // ---- sources --------------------------------------------------------------

  /**
   * Look for sources on one platform's own search page, in its signed-in,
   * visible window. Without a signed-in window only the plan's suggestions
   * exist (reported, never faked). A security check stops discovery.
   */
  async discoverSources(runId: number, platform: SocialPlatform): Promise<SourceDiscoveryResult> {
    if (platform !== 'facebook') return this.searchSources(runId, platform);
    const previous = this.facebookSearch.get(runId);
    if (previous === 'searching' || this.discovering.has('facebook')) throw new ConflictError('Facebook groups are already being searched.');
    this.facebookSearch.set(runId, 'searching');
    try {
      const r = await this.searchSources(runId, platform);
      this.facebookSearch.set(runId, r);
      return r;
    } catch (err) {
      if (previous) this.facebookSearch.set(runId, previous);
      else this.facebookSearch.delete(runId);
      throw err;
    }
  }

  private async searchSources(runId: number, platform: SocialPlatform): Promise<SourceDiscoveryResult> {
    const run = this.require(runId);
    if (run.status !== 'draft' && run.status !== 'awaiting_review') throw new ConflictError(`${run.code} has already started; sources can no longer be added.`);
    if (!run.plan.platforms.includes(platform)) throw new ValidationError(`${SOCIAL_PLATFORM_LABEL[platform]} is not part of this research plan.`);
    const p = this.deps.platforms[platform];
    if (this.discovering.has(platform)) throw new ConflictError(`${SOCIAL_PLATFORM_LABEL[platform]} sources are already being searched.`);
    if (p.research.isRunning() || this.inFlight) throw new ConflictError(`${SOCIAL_PLATFORM_LABEL[platform]} research is running; search for sources when it finishes.`);
    const status = p.session.getStatus();
    if (!status.browserOpen || status.state !== 'CONNECTED') {
      return { platform, outcome: 'suggested_only', added: 0, detail: `${SOCIAL_PLATFORM_LABEL[platform]} is not signed in (${status.state}). Connect it to search its own pages for sources; the suggested sources can still be used.` };
    }
    this.discovering.add(platform);
    try {
      const pauseMs = Math.max(2, researchSettingsOf(this.deps.settings.getAll(), platform).pauseSeconds) * 1000;
      const r = await p.discovery.discoverSources(run.plan, { pauseMs, shouldStop: () => false });
      p.session.recordObservedState(r.state);
      const added = this.addCandidates(runId, r.candidates, run.plan.maxSourcesPerPlatform);
      const outcome: SourceDiscoveryResult['outcome'] = r.outcome === 'OK' ? 'discovered' : r.outcome === 'BLOCKED' || r.outcome === 'RATE_LIMITED' ? 'restricted' : 'error';
      this.deps.activity[outcome === 'discovered' ? 'info' : 'warning']('intelligence', 'AI_RESEARCH_SOURCES_DISCOVERED', `${run.code}: ${SOCIAL_PLATFORM_LABEL[platform]} source search ${outcome}: ${r.candidates.length} found, ${added} new.${r.detail ? ` ${r.detail}` : ''}`, { metadata: { runId, platform, outcome: r.outcome } });
      return { platform, outcome, added, detail: r.detail };
    } catch (err) {
      const detail = describeError(err).slice(0, 300);
      this.deps.activity.warning('intelligence', 'AI_RESEARCH_SOURCES_DISCOVERED', `${run.code}: ${SOCIAL_PLATFORM_LABEL[platform]} source search failed: ${detail}`, { metadata: { runId, platform } });
      return { platform, outcome: 'error', added: 0, detail };
    } finally {
      this.discovering.delete(platform);
    }
  }

  setSourceSelected(sourceId: number, selected: boolean): ResearchRunDetail {
    const source = this.deps.repo.getSource(sourceId);
    if (!source) throw new NotFoundError(`Source #${sourceId} was not found.`);
    const run = this.require(source.runId);
    if (run.status !== 'draft' && run.status !== 'awaiting_review') throw new ConflictError(`${run.code} has already started.`);
    if (selected && (source.access === 'PRIVATE' || source.access === 'NOT_ACCESSIBLE')) {
      throw new ValidationError(`${source.name} cannot be read by this account (${source.access === 'PRIVATE' ? 'private group - LinkProspect never joins groups' : 'not accessible'}).`);
    }
    this.deps.repo.setSelected(sourceId, selected);
    return this.get(run.id);
  }

  // ---- runs -----------------------------------------------------------------

  get(runId: number): ResearchRunDetail {
    const run = this.require(runId);
    const sources = this.deps.repo.listSources(runId);
    return { ...run, sources, currentPlatform: run.status === 'running' ? this.currentPlatform : null, diagnostics: this.diagnostics(run, sources), facebookGate: this.facebookGate(run, sources) };
  }

  /** Can Facebook (when in the plan) be read, and if not, why - see FacebookGroupGate. */
  private facebookGate(run: ResearchRun, sources: ResearchRunSource[]): FacebookGroupGate {
    const fb = sources.filter((s) => s.platform === 'facebook');
    const counts = { groups: fb.length, readable: fb.filter((s) => s.access !== 'PRIVATE' && s.access !== 'NOT_ACCESSIBLE').length, selected: fb.filter((s) => s.selected).length };
    const gate = (state: FacebookGroupGate['state'], message: string | null): FacebookGroupGate => ({ state, message, ...counts });
    if (!run.plan.platforms.includes('facebook') || (run.status !== 'draft' && run.status !== 'awaiting_review')) return gate('not_required', null);
    if (counts.selected > 0) return gate('ready', `${counts.selected} Facebook group(s) selected.`);
    const terms = run.plan.searchTerms.facebookGroups.slice(0, 4).join(', ') || "the plan's Facebook group searches";
    const search = this.facebookSearch.get(run.id);
    if (search === 'searching') return gate('searching', `Searching Facebook's own group search for: ${terms}. The groups found are listed here for your review; nothing is read or joined.`);
    if (counts.readable > 0) return gate('needs_selection', `${counts.readable} readable Facebook group(s) are listed but none is selected. Tick the groups to read, then press Start research now.`);
    const unreadable = counts.groups > 0 ? ` ${counts.groups} private or inaccessible group(s) are listed; LinkProspect never joins groups.` : '';
    if (search?.outcome === 'restricted') return gate('restricted', `Facebook stopped the group search: ${search.detail ?? 'security check or rate limit'}. LinkProspect never bypasses security checks - resolve it in the Facebook window and search again, or start without Facebook.`);
    if (search?.outcome === 'error') return gate('error', `The Facebook group search did not complete: ${search.detail ?? 'unknown error'}. Search again, or start without Facebook.`);
    if (search?.outcome === 'discovered') return gate('none_found', `Facebook's group search found no readable group for: ${terms}.${unreadable} Change the Facebook group searches in the plan and search again, or start without Facebook.`);
    const session = this.deps.platforms.facebook.session.getStatus();
    if (!session.browserOpen || session.state !== 'CONNECTED') return gate('not_connected', `Facebook is in the plan but not signed in (${session.state}), so no group can be searched or read. Connect Facebook, or start without Facebook.`);
    return gate('not_searched', `No Facebook group is selected yet. Start research now first searches Facebook's own group search for: ${terms}, and lists the groups for your review.`);
  }

  /** Start Facebook's group search for a run when Facebook is signed in and no group exists yet; false when not needed or not possible now. */
  private searchFacebookIfNeeded(runId: number): boolean {
    if (this.facebookGate(this.require(runId), this.deps.repo.listSources(runId)).state !== 'not_searched') return false;
    if (this.inFlight || this.discovering.has('facebook') || this.deps.platforms.facebook.research.isRunning()) return false;
    this.deps.activity.info('intelligence', 'AI_RESEARCH_FACEBOOK_SEARCH', `${researchRunCode(runId)}: no Facebook group selected - searching Facebook's group search for groups to review.`, { metadata: { runId } });
    const work: Promise<unknown> = this.discoverSources(runId, 'facebook')
      .catch(() => undefined)
      .finally(() => this.autoSearches.delete(work));
    this.autoSearches.add(work);
    return true;
  }

  /** Per-platform funnel of a run, from the stored task results, posts and leads (never estimated). */
  private diagnostics(run: ResearchRun, sources: ResearchRunSource[]): PlatformDiagnostics[] {
    if (run.platformResults.length === 0) return [];
    return run.plan.platforms.map((platform) => {
      const result = run.platformResults.find((r) => r.platform === platform) ?? null;
      const task = result?.taskId ? this.deps.platforms[platform].research.task(result.taskId) : null;
      const reads = task?.results ?? [];
      const funnel = task?.jobId ? this.deps.discoveryRepo.jobFunnel(task.jobId) : null;
      const label = (names: string[]): number => names.reduce((n, l) => n + (funnel?.labels[l] ?? 0), 0);
      const relevant = label(['PROPERTY_BUYER', 'PROPERTY_RENTER', 'COMMERCIAL_PROPERTY_SEEKER', 'NEWLY_OPENED', 'COMING_SOON', 'NEW_BRANCH', 'POSSIBLE_OPENING_UNVERIFIED']);
      const leads = (funnel?.propertyLeads ?? 0) + (funnel?.businessLeads ?? 0);
      const classified = Object.values(funnel?.labels ?? {}).reduce((a, b) => a + b, 0);
      const restricted = new Set<string>(['BLOCKED', 'RATE_LIMITED', 'LOGIN_REQUIRED', 'NOT_ACCESSIBLE']);
      const examined = reads.filter((r) => r.outcome === 'OK').length;
      const platformSources = sources.filter((s) => s.platform === platform);
      const selected = result?.sourcesSelected ?? platformSources.filter((s) => s.selected).length;
      return {
        platform,
        sourcesSuggested: platformSources.length,
        sourcesSelected: selected,
        sourcesExamined: examined,
        sourcesSkipped: Math.max(0, selected - examined),
        postsEncountered: reads.reduce((n, r) => n + r.postsSeen, 0),
        postsInDateRange: reads.reduce((n, r) => n + r.postsInScope, 0),
        postsParsed: reads.reduce((n, r) => n + r.newPosts, 0),
        duplicates: reads.reduce((n, r) => n + r.duplicates, 0),
        postsClassified: classified,
        rejectedNotUae: label(['NOT_UAE']),
        rejectedNoSignal: label(['NO_SIGNAL']),
        rejectedCategory: label(['PROPERTY_ADVERTISEMENT', 'AGENT_PROMOTION', 'GENERAL_DISCUSSION', 'ESTABLISHED_BUSINESS', 'IRRELEVANT']),
        rejectedRelevanceOrScope: Math.max(0, relevant - leads),
        relevantPosts: relevant,
        propertyLeads: funnel?.propertyLeads ?? 0,
        businessLeads: funnel?.businessLeads ?? 0,
        verifiedLeads: funnel?.verified ?? 0,
        unverifiedLeads: Math.max(0, leads - (funnel?.verified ?? 0)),
        errors: [...reads.filter((r) => r.outcome !== 'OK' && !restricted.has(r.outcome) && r.outcome !== 'NOT_RUN').map((r) => `${r.name}: ${r.detail ?? r.outcome}`), ...(result && result.outcome === 'failed' && result.detail ? [result.detail] : [])],
        restrictions: [...reads.filter((r) => restricted.has(r.outcome)).map((r) => `${r.name}: ${r.detail ?? r.outcome}`), ...(result && (result.outcome === 'not_connected' || result.outcome === 'no_sources' || result.outcome === 'restricted') && result.detail ? [result.detail] : [])],
        sources: reads.map((r) => ({ name: r.name, outcome: r.outcome, postsEncountered: r.postsSeen, postsInDateRange: r.postsInScope, newPosts: r.newPosts, duplicates: r.duplicates, detail: r.detail }))
      };
    });
  }

  overview(): ResearchOverview {
    const running = this.deps.repo.runningRun();
    return { runs: this.deps.repo.listRuns(30), saved: this.deps.repo.listSaved(), active: running ? this.get(running.id) : null };
  }

  isRunning(): boolean {
    return this.inFlight !== null;
  }

  /** Start a prepared run. The platforms are researched one after another in their visible windows. */
  /**
   * Facebook in the plan never goes unread silently: without a selected group
   * Start first searches Facebook's group search and returns the run NOT
   * started (groups listed for review), or refuses with the reason. Only an
   * explicit skipPlatforms: ['facebook'] starts without it.
   */
  async start(runId: number, opts: StartResearchOptions = {}): Promise<ResearchRunDetail> {
    const run = this.require(runId);
    if (this.inFlight || this.deps.repo.runningRun()) throw new ConflictError('A research run is already in progress.');
    if (run.status !== 'draft' && run.status !== 'awaiting_review') throw new ConflictError(`${run.code} is ${run.status}; only a prepared run can be started.`);
    const skip = new Set((opts.skipPlatforms ?? []).filter((p) => run.plan.platforms.includes(p)));
    if (!skip.has('facebook')) {
      const gate = this.facebookGate(run, this.deps.repo.listSources(runId));
      if (gate.state === 'searching') throw new ConflictError('Facebook groups are still being searched. Review the groups found, then press Start again.');
      if (gate.state === 'not_searched') {
        if (!this.searchFacebookIfNeeded(runId)) throw new ConflictError('Facebook groups cannot be searched right now (Facebook research is busy). Try again in a moment.');
        return this.get(runId);
      }
      if (gate.state !== 'ready' && gate.state !== 'not_required') throw new ValidationError(gate.message ?? 'Select a Facebook group, or start without Facebook.');
    }
    const selected = this.deps.repo.listSources(runId).filter((s) => s.selected && run.plan.platforms.includes(s.platform) && !skip.has(s.platform));
    if (selected.length === 0) throw new ValidationError('Select at least one source to research.');
    if (!this.deps.repo.claimRun(runId, this.now().toISOString())) throw new ConflictError(`${run.code} could not be started (another run is in progress).`);
    this.stopRequested = false;
    const skipped = [...skip].map((p) => SOCIAL_PLATFORM_LABEL[p]);
    this.deps.activity.info('intelligence', 'AI_RESEARCH_STARTED', `Research ${run.code} started: ${selected.length} source(s) on ${[...new Set(selected.map((s) => SOCIAL_PLATFORM_LABEL[s.platform]))].join(', ')}.${skipped.length > 0 ? ` Started without ${skipped.join(' and ')} (your choice).` : ''}`, { metadata: { runId, skipped: [...skip] } });
    this.inFlight = this.execute(runId, skip).finally(() => {
      this.inFlight = null;
      this.currentPlatform = null;
    });
    return this.get(runId);
  }

  /** Stop the running research after the current step; platforms not reached yet are not read. */
  stop(): boolean {
    if (!this.inFlight) return false;
    this.stopRequested = true;
    if (this.currentPlatform) this.deps.platforms[this.currentPlatform].research.stop();
    return true;
  }

  cancel(runId: number): ResearchRunDetail {
    const run = this.require(runId);
    if (!this.deps.repo.cancelRun(runId, this.now().toISOString())) throw new ConflictError(`${run.code} is ${run.status}; only a prepared run can be cancelled.`);
    return this.get(runId);
  }

  /** Test / shutdown helper. */
  async waitForIdle(): Promise<void> {
    await Promise.all([...this.autoSearches]);
    await this.inFlight?.catch(() => undefined);
  }

  recoverAfterRestart(): void {
    const n = this.deps.repo.interruptRunning(this.now().toISOString(), 'The app stopped while this research was running.');
    if (n > 0) this.deps.activity.warning('intelligence', 'AI_RESEARCH_INTERRUPTED', `${n} research run(s) were interrupted by an app restart; start a new run when ready.`);
  }

  // ---- saved / daily ----------------------------------------------------------

  saveDaily(runId: number, opts: SaveDailyOptions = {}): SavedResearch {
    const run = this.require(runId);
    const plan = normalizePlan({ ...run.plan, platforms: opts.platforms ?? run.plan.platforms, lookbackDays: opts.lookbackDays ?? run.plan.lookbackDays });
    if (plan.platforms.length === 0) throw new ValidationError('Choose at least one platform for the daily research.');
    const saved = this.deps.repo.createSaved({
      name: (opts.name?.trim() || run.prompt.slice(0, 60)).slice(0, 120),
      prompt: run.prompt,
      plan,
      daily: true,
      at: this.now().toISOString(),
      dailyTime: opts.dailyTime ?? null,
      exportFolder: opts.exportFolder?.trim() || null
    });
    const when = saved.dailyTime ?? this.deps.settings.get('discoveryDailyTime');
    this.deps.activity.info('intelligence', 'AI_RESEARCH_SAVED', `Research "${saved.name}" saved as daily research (prepared each day at ${when}). Each day a run is prepared for you to review and start; the app must be open.`, { metadata: { savedId: saved.id, runId } });
    return saved;
  }

  updateSaved(savedId: number, fields: Pick<SaveDailyOptions, 'name' | 'dailyTime' | 'exportFolder'> & { enabled?: boolean }): SavedResearch {
    const s = this.deps.repo.updateSaved(savedId, { enabled: fields.enabled, name: fields.name?.trim() || undefined, dailyTime: fields.dailyTime, exportFolder: fields.exportFolder === undefined ? undefined : fields.exportFolder?.trim() || null }, this.now().toISOString());
    if (!s) throw new NotFoundError(`Saved research #${savedId} was not found.`);
    return s;
  }

  setSavedEnabled(savedId: number, enabled: boolean): SavedResearch {
    const s = this.deps.repo.updateSaved(savedId, { enabled }, this.now().toISOString());
    if (!s) throw new NotFoundError(`Saved research #${savedId} was not found.`);
    return s;
  }

  deleteSaved(savedId: number): void {
    if (!this.deps.repo.getSaved(savedId)) throw new NotFoundError(`Saved research #${savedId} was not found.`);
    this.deps.repo.deleteSaved(savedId);
  }

  /**
   * Daily scheduler hook: PREPARE (never run) today's run for every enabled
   * daily research. Yesterday's selected sources are carried over, so the
   * operator only reviews and presses Start. Idempotent per business date.
   */
  queueDaily(businessDate: string, opts: { onlyDue?: boolean } = {}): ResearchRun[] {
    const out: ResearchRun[] = [];
    const settings = this.deps.settings.getAll();
    for (const saved of this.deps.repo.listSaved()) {
      if (!saved.enabled || !saved.daily || this.deps.repo.hasDailyRun(saved.id, businessDate)) continue;
      // Each saved research is prepared at its own time (or the app-wide daily time).
      if (opts.onlyDue && this.now().getTime() < zonedDateTime(businessDate, saved.dailyTime ?? settings.discoveryDailyTime, settings.businessTimezone).getTime()) continue;
      const previous = this.deps.repo.latestRunFor(saved.id);
      const run = this.deps.repo.createRun({ prompt: saved.prompt, plan: saved.plan, status: 'awaiting_review', trigger: 'daily', savedSearchId: saved.id, businessDate, at: this.now().toISOString() });
      if (!run) continue;
      const carried = previous ? this.deps.repo.listSources(previous.id).filter((s) => s.selected) : [];
      if (carried.length > 0) this.deps.repo.addSources(run.id, carried.map((s) => ({ ...s, selected: true })), this.now().toISOString());
      this.addCandidates(run.id, this.planCandidates(saved.plan), saved.plan.maxSourcesPerPlatform);
      this.deps.repo.markQueued(saved.id, businessDate);
      this.deps.activity.info('intelligence', 'AI_RESEARCH_QUEUED', `Daily research ${run.code} ("${saved.name}") is prepared for ${businessDate} and waits for you to review and start it.`, { metadata: { runId: run.id, savedId: saved.id } });
      out.push(run);
    }
    return out;
  }

  // ---------------------------------------------------------------------------

  private async execute(runId: number, skip: ReadonlySet<SocialPlatform> = new Set()): Promise<void> {
    const run = this.require(runId);
    const plan = run.plan;
    const sources = this.deps.repo.listSources(runId).filter((s) => s.selected);
    const results: PlatformRunResult[] = SOCIAL_PLATFORMS.map((platform) => ({
      platform,
      outcome: plan.platforms.includes(platform) ? 'pending' : 'skipped',
      taskId: null,
      taskCode: null,
      taskStatus: null,
      sourcesSelected: sources.filter((s) => s.platform === platform).length,
      sourcesRead: 0,
      propertyLeads: 0,
      businessLeads: 0,
      detail: plan.platforms.includes(platform) ? null : 'Not part of this research plan.'
    }));
    const save = (): void => this.deps.repo.setPlatformResults(runId, results, this.now().toISOString());
    try {
      for (const r of results) {
        if (r.outcome === 'skipped') continue;
        if (this.stopRequested) {
          r.outcome = 'stopped';
          r.detail = 'Not read: the research was stopped.';
          continue;
        }
        if (skip.has(r.platform)) {
          r.outcome = 'no_sources';
          r.detail = `You started without ${SOCIAL_PLATFORM_LABEL[r.platform]}, so ${SOCIAL_PLATFORM_LABEL[r.platform]} was not examined.`;
          continue;
        }
        const mine = sources.filter((s) => s.platform === r.platform);
        if (mine.length === 0) {
          r.outcome = 'no_sources';
          r.detail = `No ${SOCIAL_PLATFORM_LABEL[r.platform]} source was selected, so ${SOCIAL_PLATFORM_LABEL[r.platform]} was not examined.`;
          continue;
        }
        const p = this.deps.platforms[r.platform];
        const session = p.session.getStatus();
        if (!session.browserOpen || session.state !== 'CONNECTED') {
          r.outcome = 'not_connected';
          r.detail = `${SOCIAL_PLATFORM_LABEL[r.platform]} is not signed in (${session.state}), so its ${mine.length} source(s) were not examined. Connect it and run the research again.`;
          continue;
        }
        this.currentPlatform = r.platform;
        r.outcome = 'running';
        save();
        const sourceIds = mine.map((s) => this.ensureDiscoverySource(s));
        try {
          const task = await p.research.start(undefined, {
            sourceIds,
            scope: { keywords: plan.requiredPhrases, locations: plan.locations, categories: plan.categories, lookbackDays: plan.lookbackDays },
            maxPosts: plan.maxPostsPerSource,
            minRelevance: plan.minRelevance,
            researchRunCode: researchRunCode(runId)
          });
          r.taskId = task.id;
          r.taskCode = task.code;
          await p.research.waitForIdle();
          const finished = p.research.task(task.id);
          r.taskStatus = finished?.status ?? null;
          r.outcome = (finished && TASK_OUTCOME[finished.status]) ?? 'failed';
          r.sourcesRead = finished?.results.filter((x) => x.outcome === 'OK').length ?? 0;
          r.propertyLeads = finished?.propertyLeads ?? 0;
          r.businessLeads = finished?.businessLeads ?? 0;
          r.detail = finished?.error ?? null;
        } catch (err) {
          r.outcome = 'failed';
          r.detail = describeError(err).replace(/^\w*Error:\s*/, '').slice(0, 300);
        }
        this.currentPlatform = null;
        save();
      }
      const status = this.overallStatus(results);
      const property = results.reduce((n, r) => n + r.propertyLeads, 0);
      const business = results.reduce((n, r) => n + r.businessLeads, 0);
      const firstProblem = results.find((r) => r.outcome !== 'completed' && r.outcome !== 'skipped')?.detail ?? null;
      this.deps.repo.finishRun(runId, { status, at: this.now().toISOString(), results, propertyLeads: property, businessLeads: business, error: status === 'completed' ? null : firstProblem });
      await this.exportDaily(run, status);
      this.deps.activity[status === 'completed' ? 'info' : 'warning']('intelligence', 'AI_RESEARCH_FINISHED', `Research ${run.code} ${status}: ${property} property lead(s), ${business} new-business lead(s). ${results.filter((r) => r.outcome !== 'skipped').map((r) => `${SOCIAL_PLATFORM_LABEL[r.platform]}: ${r.outcome.replace('_', ' ')}`).join('; ')}.`, { metadata: { runId, status } });
    } catch (err) {
      const message = describeError(err).slice(0, 300);
      this.deps.repo.finishRun(runId, { status: 'failed', at: this.now().toISOString(), results, propertyLeads: 0, businessLeads: 0, error: message });
      this.deps.activity.error('intelligence', 'AI_RESEARCH_FAILED', `Research ${run.code} failed: ${message}`, { cause: err, metadata: { runId } });
    }
  }

  /** COMPLETED only when every platform in the plan fully read its sources. */
  /** A daily run that read something saves the day's workbook into the saved research's folder (never overwriting a file). */
  private async exportDaily(run: ResearchRun, status: ResearchRunStatus): Promise<void> {
    if (run.trigger !== 'daily' || !run.savedSearchId || !this.deps.writeDailyReport) return;
    if (status !== 'completed' && status !== 'partial') return;
    const saved = this.deps.repo.getSaved(run.savedSearchId);
    if (!saved?.exportFolder) return;
    try {
      const path = await this.deps.writeDailyReport(run.businessDate, saved.exportFolder);
      this.deps.activity.info('intelligence', 'REPORT_EXPORTED', `Daily research ${run.code}: Excel workbook saved to ${path}.`, { metadata: { runId: run.id, path } });
    } catch (err) {
      this.deps.activity.warning('intelligence', 'REPORT_EXPORT_FAILED', `Daily research ${run.code}: the Excel workbook could not be saved to ${saved.exportFolder}: ${describeError(err)}`, { metadata: { runId: run.id } });
    }
  }

  private overallStatus(results: PlatformRunResult[]): Exclude<ResearchRunStatus, 'draft' | 'awaiting_review' | 'running'> {
    const covered = results.filter((r) => r.outcome !== 'skipped');
    const readSomething = covered.some((r) => r.sourcesRead > 0 || r.outcome === 'completed' || r.outcome === 'partial');
    if (covered.length > 0 && covered.every((r) => r.outcome === 'completed')) return 'completed';
    if (covered.some((r) => r.outcome === 'restricted')) return 'restricted';
    if (covered.every((r) => r.outcome === 'stopped') && !readSomething) return 'cancelled';
    return readSomething ? 'partial' : 'failed';
  }

  /** The discovery source a run source is read through; created (disabled, so per-platform daily lists are not changed) when missing. */
  private ensureDiscoverySource(s: { id: number; platform: SocialPlatform; kind: DiscoverySource['kind']; target: string; query: string; name: string; discoverySourceId: number | null }): number {
    if (s.discoverySourceId && this.deps.discoveryRepo.getSource(s.discoverySourceId)) return s.discoverySourceId;
    const query = s.query || null;
    const existing = this.deps.discoveryRepo.listSources().find((d) => d.kind === s.kind && d.target.toLowerCase() === s.target.toLowerCase() && (d.query ?? null) === query);
    const id = existing?.id ?? this.createDisabledSource(s, query);
    this.deps.repo.linkDiscoverySource(s.id, id);
    return id;
  }

  private createDisabledSource(s: { platform: SocialPlatform; kind: DiscoverySource['kind']; target: string; name: string }, query: string | null): number {
    const created = this.deps.discoveryRepo.addSource({ platform: s.platform, kind: s.kind, name: s.name.slice(0, 120), target: s.target, query });
    this.deps.discoveryRepo.updateSource(created.id, { enabled: false });
    return created.id;
  }

  /** The plan's suggested sources, plus the enabled groups already on the operator's Facebook list (never searched for again). */
  private planCandidates(plan: ResearchPlan): ResearchSourceCandidate[] {
    const out = suggestedSources(plan);
    if (!plan.platforms.includes('facebook')) return out;
    for (const g of this.deps.discoveryRepo.listSources()) {
      if (g.platform !== 'facebook' || g.kind !== 'facebook_group' || !g.enabled || g.health === 'NOT_ACCESSIBLE') continue;
      let url: string;
      try {
        url = groupUrl(g.target);
      } catch {
        continue;
      }
      const scored = scoreSource(plan, g.name, null);
      out.push({ platform: 'facebook', kind: 'facebook_group', target: g.target, query: '', name: g.name, url, description: null, access: 'UNKNOWN', audience: null, relevance: Math.max(scored.relevance, 60), reason: `already on your Facebook groups list; ${scored.reason}`, origin: 'suggested' });
    }
    return out;
  }

  private addCandidates(runId: number, candidates: ResearchSourceCandidate[], maxPerPlatform: number): number {
    if (candidates.length === 0) return 0;
    const already = this.deps.repo.listSources(runId);
    const selectedPerPlatform = new Map<string, number>();
    for (const s of already) if (s.selected) selectedPerPlatform.set(s.platform, (selectedPerPlatform.get(s.platform) ?? 0) + 1);
    const known = new Set(already.map(candidateKey));
    const fresh = candidates.filter((c) => !known.has(candidateKey(c)));
    const pick = preselect(fresh, maxPerPlatform);
    const rows = fresh.map((c) => {
      const count = selectedPerPlatform.get(c.platform) ?? 0;
      const selected = pick.has(candidateKey(c)) && count < maxPerPlatform;
      if (selected) selectedPerPlatform.set(c.platform, count + 1);
      return { ...c, selected };
    });
    return this.deps.repo.addSources(runId, rows, this.now().toISOString());
  }

  private require(runId: number): ResearchRun {
    const run = this.deps.repo.getRun(runId);
    if (!run) throw new NotFoundError(`Research run ${researchRunCode(runId)} was not found.`);
    return run;
  }

  private businessDate(): string {
    return toBusinessDate(this.now(), this.deps.settings.get('businessTimezone'));
  }
}
