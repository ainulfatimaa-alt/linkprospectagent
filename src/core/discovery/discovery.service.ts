import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { GroqService } from '../groq/groq.service';
import type { DiscoveryRepository, LeadQuery } from '../database/repositories/discovery.repository';
import type {
  BusinessLead,
  BusinessLeadStatus,
  DiscoveryJob,
  DiscoveryOverview,
  DiscoveryPlatform,
  DiscoverySource,
  DiscoverySourceKind,
  ImportSummary,
  LeadFilter,
  ManualImportItem,
  PropertyLead,
  PropertyLeadStatus
} from '../../shared/types/discovery';
import { OPENING_ACTIONABLE, PROPERTY_ACTIONABLE } from '../../shared/types/discovery';
import { toBusinessDate, zonedDateTime } from '../../shared/utils/time';
import { ConfigurationError, ConflictError, GroqError, NotFoundError, ValidationError, describeError } from '../errors';
import { businessNameKey, classifyPost, type Classification, type NormalizedPost } from './lead-classifier';
import { canonicalUrl, contentHash, normalizeImport } from './sources';
import { postLinkOrNull, propertyLeadKind } from '../../shared/utils/leads';
import { parseFacebookGroupInput } from '../facebook/facebook-page';
import { parseInstagramSourceInput } from '../instagram/instagram-page';
import { parseRedditSourceInput } from '../reddit/reddit-page';
import { businessLeadInScope, propertyLeadInScope, type ResearchScope } from '../social/research-scope';
import { researchSettingsOf } from '../../shared/schemas/social-research-settings';
import type { SocialPlatform } from '../../shared/types/social';

export interface DiscoveryReportWriter {
  /** Write the daily workbook for one business date into `folder`; returns the file path. */
  writeDailyReport(businessDate: string, folder: string): Promise<string>;
}

export interface DiscoveryServiceDeps {
  repo: DiscoveryRepository;
  settings: SettingsService;
  groq: GroqService;
  activity: ActivityService;
  now?: () => Date;
  /** Default folder for automatic daily reports (userData/reports in the app). */
  defaultReportFolder?: string | null;
  reports?: DiscoveryReportWriter | null;
}

const KIND_PLATFORM: Record<DiscoverySourceKind, DiscoveryPlatform> = {
  reddit_subreddit: 'reddit',
  reddit_search: 'reddit',
  facebook_group: 'facebook',
  instagram_hashtag: 'instagram',
  instagram_account: 'instagram',
  manual_import: 'manual'
};

/** Which browser-session platform researches a source kind (null: not a browser source). */
export function researchPlatformOf(kind: DiscoverySourceKind | null | undefined): SocialPlatform | null {
  if (!kind || kind === 'manual_import') return null;
  return KIND_PLATFORM[kind] as SocialPlatform;
}

/** Suggested starting sources (Reddit communities, researched in the operator's signed-in Reddit window). */
export const DEFAULT_SOURCES: { kind: DiscoverySourceKind; name: string; target: string; query: string | null }[] = [
  { kind: 'manual_import', name: 'Manual / CSV import', target: 'manual', query: null },
  { kind: 'reddit_subreddit', name: 'r/dubai - property requests', target: 'dubai', query: 'looking for apartment OR villa OR rent OR "1br" OR "2br" OR studio' },
  { kind: 'reddit_subreddit', name: 'r/UAE - property requests', target: 'UAE', query: 'looking for apartment OR villa OR rent OR buy' },
  { kind: 'reddit_subreddit', name: 'r/abudhabi - property requests', target: 'abudhabi', query: 'looking for apartment OR villa OR rent' },
  { kind: 'reddit_subreddit', name: 'r/dubai - new openings', target: 'dubai', query: '"now open" OR "opening soon" OR "new cafe" OR "new restaurant" OR "grand opening"' }
];

/**
 * Social lead discovery: sources, the shared post pipeline and leads.
 *
 * Posts arrive from supervised research runs in the operator's own signed-in
 * browser windows (Facebook groups, Instagram accounts / hashtags, Reddit
 * communities - see core/social) and from manual / CSV import. No social
 * API, token or developer account is used. Every post goes through the same
 * pipeline: normalize -> store once -> classify (AI with grounding, or rules
 * when no AI is set up) -> score -> de-duplicate leads -> persist. The daily
 * job (runJob) reads no platform: it classifies posts still waiting (e.g.
 * after an AI outage) and writes the daily Excel report. Nothing here is
 * ever simulated.
 */
export class DiscoveryService {
  private readonly now: () => Date;

  constructor(private readonly deps: DiscoveryServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Seed the suggested sources once (an empty sources table only). */
  ensureDefaultSources(): void {
    if (this.deps.repo.listSources().length > 0) return;
    for (const s of DEFAULT_SOURCES) this.deps.repo.addSource({ platform: KIND_PLATFORM[s.kind], ...s });
  }

  /** Startup: a job left running by a stopped app can never finish. */
  recoverAfterRestart(): void {
    const n = this.deps.repo.interruptRunning('The app stopped while this job was running; it was closed as interrupted.');
    if (n > 0) this.deps.activity.warning('intelligence', 'DISCOVERY_JOB_INTERRUPTED', `${n} discovery job(s) were interrupted by an app restart.`);
  }

  // --- sources -------------------------------------------------------------------

  listSources(): DiscoverySource[] {
    return this.deps.repo.listSources();
  }

  addSource(input: { kind: DiscoverySourceKind; name?: string; target: string; query?: string | null }): DiscoverySource {
    const query = input.query?.trim() || null;
    if (input.kind === 'manual_import') throw new ValidationError('The manual import source already exists.');
    if (input.kind === 'facebook_group') return this.addFacebookGroup(input.target, input.name);
    let target: string;
    let defaultName: string;
    if (input.kind === 'instagram_account' || input.kind === 'instagram_hashtag') {
      const parsed = parseInstagramSourceInput(input.target, input.kind);
      if (!parsed) throw new ValidationError(input.kind === 'instagram_account' ? 'Enter an Instagram username (e.g. bloomcafe_dubai) or the profile link.' : 'Enter a hashtag without #, e.g. dubaicafe, or the hashtag link.');
      target = parsed;
      defaultName = input.kind === 'instagram_account' ? `Instagram @${target}` : `Instagram #${target}`;
    } else {
      const parsed = input.target.trim() ? parseRedditSourceInput(input.target) : null;
      if (input.kind === 'reddit_subreddit' && !parsed) throw new ValidationError('Enter a subreddit name such as dubai (without r/), or its link.');
      if (input.kind === 'reddit_search' && !query) throw new ValidationError('A Reddit search needs keywords.');
      if (input.kind === 'reddit_search' && input.target.trim() && !parsed && input.target.trim().toLowerCase() !== 'all') throw new ValidationError('Leave the community empty to search all of Reddit, or enter a subreddit name such as dubai.');
      target = parsed ?? 'all';
      defaultName = input.kind === 'reddit_search' ? `Reddit search${target === 'all' ? '' : ` in r/${target}`}: ${query}` : `r/${target}${query ? ` - ${query}` : ''}`;
    }
    try {
      return this.deps.repo.addSource({ platform: KIND_PLATFORM[input.kind], kind: input.kind, name: input.name?.trim() || defaultName.slice(0, 200), target, query });
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) throw new ValidationError('This source already exists.');
      throw err;
    }
  }

  /** A Facebook group, read later in the operator's own browser session (never through an API). */
  private addFacebookGroup(link: string, name?: string): DiscoverySource {
    const groupId = parseFacebookGroupInput(link);
    if (!groupId) throw new ValidationError('Enter the group link, e.g. https://www.facebook.com/groups/dubairentals/ (or the group id).');
    try {
      return this.deps.repo.addSource({ platform: 'facebook', kind: 'facebook_group', name: name?.trim() || `Facebook group: ${groupId}`, target: groupId, query: null });
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) throw new ValidationError('This group is already in the list.');
      throw err;
    }
  }

  updateSource(id: number, fields: { name?: string; query?: string | null; enabled?: boolean }): DiscoverySource {
    const s = this.deps.repo.updateSource(id, fields);
    if (!s) throw new NotFoundError(`Source #${id} was not found.`);
    return s;
  }

  removeSource(id: number): void {
    const s = this.deps.repo.getSource(id);
    if (!s) throw new NotFoundError(`Source #${id} was not found.`);
    if (s.kind === 'manual_import') throw new ValidationError('The manual import source cannot be removed.');
    this.deps.repo.deleteSource(id);
  }

  credentials(): DiscoveryOverview['credentials'] {
    return { groq: this.deps.groq.isConfigured() };
  }

  overview(nextScheduledAt: string | null): DiscoveryOverview {
    const tz = this.deps.settings.get('businessTimezone');
    const todayStart = zonedDateTime(toBusinessDate(this.now(), tz), '00:00', tz).toISOString();
    const counts = this.deps.repo.countLeadsSince(todayStart, this.deps.settings.get('discoveryHighPriorityThreshold'));
    const jobs = this.deps.repo.listJobs({ limit: 1 });
    return {
      sources: this.deps.repo.listSources(),
      credentials: this.credentials(),
      lastJob: jobs[0] ?? null,
      runningJob: this.deps.repo.runningJob(),
      nextScheduledAt,
      counts: { propertyLeadsToday: counts.property, businessLeadsToday: counts.business, highPriorityToday: counts.highPriority, unclassifiedPosts: this.deps.repo.countUnclassified() }
    };
  }

  // --- leads ---------------------------------------------------------------------

  toLeadQuery(filter: LeadFilter = {}): LeadQuery {
    const tz = this.deps.settings.get('businessTimezone');
    const day = (d: string): string => zonedDateTime(d, '00:00', tz).toISOString();
    const nextDay = (d: string): string => {
      const [y, m, dd] = d.split('-').map(Number);
      const n = new Date(Date.UTC(y, m - 1, dd + 1));
      return day(n.toISOString().slice(0, 10));
    };
    return {
      fromIso: filter.from ? day(filter.from) : null,
      toIso: filter.to ? nextDay(filter.to) : null,
      platforms: filter.platforms,
      city: filter.city ?? null,
      category: filter.category ?? null,
      minScore: filter.highPriorityOnly ? this.deps.settings.get('discoveryHighPriorityThreshold') : undefined,
      statuses: filter.statuses,
      dateField: filter.dateField,
      verification: filter.verification,
      minConfidence: filter.minConfidence ?? null,
      ids: filter.ids,
      openingStatuses: filter.openingStatuses,
      limit: filter.limit,
      offset: filter.offset
    };
  }

  listPropertyLeads(filter: LeadFilter = {}): { items: PropertyLead[]; total: number } {
    const threshold = this.deps.settings.get('discoveryHighPriorityThreshold');
    if (!filter.propertyKind) return this.deps.repo.listPropertyLeads(this.toLeadQuery(filter), threshold);
    // The client-facing kind (apartment renter, villa buyer, ...) is derived from the stated type and intent, so it is filtered here.
    const all = this.deps.repo.listPropertyLeads(this.toLeadQuery({ ...filter, limit: 100_000, offset: 0 }), threshold).items.filter((l) => propertyLeadKind(l) === filter.propertyKind);
    const offset = filter.offset ?? 0;
    return { items: all.slice(offset, offset + (filter.limit ?? 500)), total: all.length };
  }

  listBusinessLeads(filter: LeadFilter = {}): { items: BusinessLead[]; total: number } {
    const result = this.deps.repo.listBusinessLeads(this.toLeadQuery(filter), this.deps.settings.get('discoveryHighPriorityThreshold'));
    // "High priority only" also excludes unverified openings (their score is capped but be explicit).
    return filter.highPriorityOnly ? { items: result.items.filter((b) => b.highPriority), total: result.items.filter((b) => b.highPriority).length } : result;
  }

  setPropertyLeadStatus(id: number, status: PropertyLeadStatus): void {
    if (!this.deps.repo.setPropertyLeadStatus(id, status)) throw new NotFoundError(`Lead RE-${id} was not found.`);
  }

  setBusinessLeadStatus(id: number, status: BusinessLeadStatus): void {
    if (!this.deps.repo.setBusinessLeadStatus(id, status)) throw new NotFoundError(`Lead NB-${id} was not found.`);
  }

  listJobs(opts: { fromIso?: string | null; toIso?: string | null; limit?: number } = {}): DiscoveryJob[] {
    return this.deps.repo.listJobs(opts);
  }

  // --- jobs ----------------------------------------------------------------------

  /**
   * The daily discovery job. It reads NO platform: social posts only come
   * from supervised research runs (the daily schedule queues those) and from
   * import. The job classifies posts still waiting for classification (e.g.
   * after an AI outage) and writes the day's Excel report when that is on.
   * Throws ConflictError when another job or research run is in progress.
   */
  async runJob(trigger: 'scheduled' | 'manual'): Promise<DiscoveryJob> {
    const s = this.deps.settings.getAll();
    const now = this.now();
    const businessDate = toBusinessDate(now, s.businessTimezone);
    const job = this.deps.repo.startJob(trigger, businessDate, { classifyPendingOnly: true }, now.toISOString());
    if (!job) throw new ConflictError('A discovery job or research run is already running.');
    this.deps.activity.info('intelligence', 'DISCOVERY_JOB_STARTED', `Discovery ${job.code} started (${trigger}): classifying waiting posts and writing the daily report.`, { metadata: { jobId: job.id, trigger } });

    const totals = { retrieved: 0, newPosts: 0, duplicates: 0, classified: 0, qualified: 0, propertyLeads: 0, businessLeads: 0, failures: 0 };
    const errors: string[] = [];
    try {
      const classified = await this.classifyPending(job.id, s.discoveryMaxClassificationsPerJob, () => undefined);
      totals.classified = classified.classified;
      totals.qualified = classified.qualified;
      totals.propertyLeads = classified.propertyLeads;
      totals.businessLeads = classified.businessLeads;
      if (classified.stoppedReason) errors.push(classified.stoppedReason);
      const report = await this.writeAutoReport(businessDate);
      if (report.error) errors.push(report.error);
      this.deps.repo.finishJob(job.id, { status: errors.length ? 'partial' : 'completed', finishedAt: this.now().toISOString(), ...totals, sourceResults: [], errors, reportPath: report.path });
    } catch (err) {
      errors.push(describeError(err).slice(0, 300));
      this.deps.repo.finishJob(job.id, { status: 'failed', finishedAt: this.now().toISOString(), ...totals, sourceResults: [], errors, reportPath: null });
    }
    const done = this.deps.repo.getJob(job.id)!;
    this.deps.activity[done.status === 'completed' ? 'info' : 'warning']('intelligence', 'DISCOVERY_JOB_FINISHED', `Discovery ${done.code} ${done.status}: ${done.classified} post(s) classified, ${done.propertyLeads} property lead(s), ${done.businessLeads} business lead(s).`, {
      metadata: { jobId: done.id, status: done.status, errors: done.errors.slice(0, 5) }
    });
    return done;
  }

  /** Write the day's Excel report when automatic reports are on (after the daily job and after each research run). */
  async writeAutoReport(businessDate: string): Promise<{ path: string | null; error: string | null }> {
    const s = this.deps.settings.getAll();
    const folder = s.discoveryReportFolder || this.deps.defaultReportFolder || null;
    if (!s.discoveryAutoReport || !this.deps.reports || !folder) return { path: null, error: null };
    try {
      return { path: await this.deps.reports.writeDailyReport(businessDate, folder), error: null };
    } catch (err) {
      return { path: null, error: `Report: ${describeError(err).slice(0, 200)}` };
    }
  }

  /** Import posts the operator collected (pasted or CSV). Classified immediately; same pipeline and de-duplication. */
  async importPosts(items: ManualImportItem[]): Promise<ImportSummary> {
    if (items.length === 0) throw new ValidationError('Nothing to import.');
    if (items.length > 2000) throw new ValidationError('Import at most 2,000 posts at a time.');
    const { posts, problems, invalid } = normalizeImport(items);
    const s = this.deps.settings.getAll();
    const now = this.now();
    const job = this.deps.repo.startJob('import', toBusinessDate(now, s.businessTimezone), { items: items.length }, now.toISOString());
    if (!job) throw new ConflictError('A discovery job is running; import again when it finishes.');
    const manual = this.deps.repo.listSources().find((x) => x.kind === 'manual_import') ?? null;
    let summary: ImportSummary = { received: items.length, imported: 0, duplicates: 0, invalid, problems, jobId: job.id, propertyLeads: 0, businessLeads: 0 };
    try {
      const stored = this.storePosts(posts, manual?.id ?? null, job.id);
      const classified = await this.classifyPending(job.id, Math.max(posts.length, 1), () => undefined);
      summary = { ...summary, imported: stored.newPosts, duplicates: stored.duplicates + stored.existing, propertyLeads: classified.propertyLeads, businessLeads: classified.businessLeads };
      if (classified.stoppedReason) summary.problems = [...summary.problems, classified.stoppedReason];
      this.deps.repo.finishJob(job.id, {
        status: classified.stoppedReason ? 'partial' : 'completed',
        finishedAt: this.now().toISOString(),
        retrieved: posts.length,
        newPosts: stored.newPosts,
        duplicates: stored.duplicates + stored.existing,
        classified: classified.classified,
        qualified: classified.qualified,
        propertyLeads: classified.propertyLeads,
        businessLeads: classified.businessLeads,
        failures: invalid,
        sourceResults: [{ sourceId: manual?.id ?? null, name: 'Manual / CSV import', platform: 'manual', health: 'OK', retrieved: posts.length, newPosts: stored.newPosts, duplicates: stored.duplicates + stored.existing, qualified: classified.qualified, error: null }],
        errors: summary.problems.slice(0, 20),
        reportPath: null
      });
    } catch (err) {
      this.deps.repo.finishJob(job.id, { status: 'failed', finishedAt: this.now().toISOString(), retrieved: posts.length, newPosts: 0, duplicates: 0, classified: 0, qualified: 0, propertyLeads: 0, businessLeads: 0, failures: invalid, sourceResults: [], errors: [describeError(err).slice(0, 300)], reportPath: null });
      throw err;
    }
    this.deps.activity.info('intelligence', 'DISCOVERY_IMPORT', `Imported ${summary.imported} post(s) (${summary.duplicates} duplicate, ${summary.invalid} invalid): ${summary.propertyLeads} property lead(s), ${summary.businessLeads} business lead(s).`, { metadata: { jobId: job.id } });
    return summary;
  }

  // --- internals -------------------------------------------------------------------

  /** Store posts read by a research run through the same de-duplication. */
  ingestPosts(posts: NormalizedPost[], sourceId: number | null, jobId: number): { newPosts: number; duplicates: number; existing: number } {
    return this.storePosts(posts, sourceId, jobId);
  }

  /** Classify stored posts for a job run by another collector (same grounding, scoring and lead de-duplication). */
  /**
   * Classify pending posts for a job. `override` (one-prompt research) applies the run's plan scope and relevance
   * threshold to the posts this job stored; posts from other jobs keep their platform's research settings.
   */
  classifyForJob(jobId: number, limit: number, onQualified: (sourceId: number | null, qualified: boolean) => void = () => undefined, override?: ClassificationOverride): ReturnType<DiscoveryService['classifyPending']> {
    return this.classifyPending(jobId, limit, onQualified, override);
  }

  /** A platform's research scope (that platform's research settings). */
  researchScope(platform: SocialPlatform): ResearchScope {
    const r = researchSettingsOf(this.deps.settings.getAll(), platform);
    return { keywords: r.keywords, locations: r.locations, categories: r.categories, lookbackDays: r.lookbackDays };
  }

  private storePosts(posts: NormalizedPost[], sourceId: number | null, jobId: number): { newPosts: number; duplicates: number; existing: number } {
    let newPosts = 0;
    let duplicates = 0;
    let existing = 0;
    const discoveredAt = this.now().toISOString();
    for (const p of posts) {
      const r = this.deps.repo.insertPost(p, { sourceId, jobId, hash: contentHash([p.title, p.body].filter(Boolean).join('\n')), canonicalUrl: canonicalUrl(p.url), discoveredAt });
      if (r.outcome === 'new') newPosts++;
      else if (r.outcome === 'duplicate') duplicates++;
      else existing++;
    }
    return { newPosts, duplicates, existing };
  }

  /**
   * Classify stored posts that have not been classified yet (oldest first,
   * bounded). An AI outage stops classification for this run; the posts stay
   * unclassified and are picked up by the next job - never down-graded.
   */
  private async classifyPending(jobId: number, limit: number, onQualified: (sourceId: number | null, qualified: boolean) => void, override?: ClassificationOverride): Promise<{ classified: number; qualified: number; propertyLeads: number; businessLeads: number; stoppedReason: string | null }> {
    const s = this.deps.settings.getAll();
    const out = { classified: 0, qualified: 0, propertyLeads: 0, businessLeads: 0, stoppedReason: null as string | null };
    for (const post of this.deps.repo.listUnclassified(limit)) {
      // Posts from a research run follow that platform's research settings; imported posts use the global threshold.
      const platform = researchPlatformOf(post.sourceKind);
      const research = platform ? researchSettingsOf(s, platform) : null;
      const own = override && post.jobId === jobId ? override : null;
      const scope = own ? own.scope : platform ? this.researchScope(platform) : null;
      const threshold = own ? own.threshold : research ? research.relevanceThreshold : s.discoveryRelevanceThreshold;
      let c: Classification;
      try {
        // Groups and accounts are chosen by the operator as UAE sources; the operator's research focus steers relevance only.
        c = await classifyPost(post, { groq: this.deps.groq, now: this.now(), assumeUae: post.sourceKind === 'facebook_group' || post.sourceKind === 'instagram_account', focus: own ? own.focus : research?.instructions || null });
      } catch (err) {
        if (err instanceof ConfigurationError || err instanceof GroqError) {
          out.stoppedReason = `Classification paused: ${err.userMessage}. ${this.deps.repo.countUnclassified()} post(s) wait for the next run.`;
          break;
        }
        throw err;
      }
      const at = this.now().toISOString();
      let qualified = false;
      if (c.property && PROPERTY_ACTIONABLE.includes(c.property.category) && c.property.score >= threshold && (!scope || propertyLeadInScope(c.property, scope))) {
        const r = this.deps.repo.upsertPropertyLead(
          {
            postId: post.id,
            jobId,
            platform: post.platform,
            sourceUrl: postLinkOrNull(post.platform, post.url),
            author: post.author,
            contentHash: post.contentHash,
            category: c.property.category,
            intent: c.property.intent,
            propertyType: c.property.propertyType,
            city: c.property.city,
            area: c.property.area,
            budget: c.property.budget,
            bedrooms: c.property.bedrooms,
            moveIn: c.property.moveIn,
            requirements: c.property.requirements,
            evidence: c.property.evidence,
            score: c.property.score,
            confidence: c.property.confidence,
            verification: c.property.verification,
            postedAt: post.postedAt,
            rawJson: JSON.stringify({ method: c.method })
          },
          at
        );
        if (r.created) out.propertyLeads++;
        qualified = true;
      }
      const b = c.business;
      if (b && b.businessName && (OPENING_ACTIONABLE.includes(b.status) || b.status === 'POSSIBLE_OPENING_UNVERIFIED') && b.score >= threshold && (!scope || businessLeadInScope(b, scope))) {
        const r = this.deps.repo.upsertBusinessLead(
          {
            postId: post.id,
            jobId,
            platform: post.platform,
            sourceUrl: postLinkOrNull(post.platform, post.url),
            nameKey: businessNameKey(b.businessName, b.city),
            businessName: b.businessName,
            category: b.category,
            status: b.status,
            openingDate: b.openingDate,
            city: b.city,
            area: b.area,
            website: b.website,
            socialProfile: b.socialProfile,
            evidence: b.evidence,
            score: b.score,
            confidence: b.confidence,
            verification: b.verification,
            postedAt: post.postedAt,
            rawJson: JSON.stringify({ method: c.method })
          },
          at
        );
        if (r.created) out.businessLeads++;
        qualified = true;
      }
      this.deps.repo.setClassification(post.id, c.label, JSON.stringify({ method: c.method, property: c.property, business: c.business }), at);
      out.classified++;
      if (qualified) out.qualified++;
      onQualified(post.sourceId, qualified);
    }
    return out;
  }
}

/** Plan scope and threshold for the posts of one research job (one-prompt AI research). */
export interface ClassificationOverride {
  scope: ResearchScope;
  threshold: number;
  focus: string | null;
}
