import { createHash } from 'node:crypto';
import type { AppDatabase } from '../database';
import { postLinkOrNull } from '../../../shared/utils/leads';
import type {
  BusinessLead,
  BusinessLeadStatus,
  DiscoveryJob,
  DiscoveryPlatform,
  DiscoverySource,
  DiscoverySourceKind,
  LeadVerification,
  OpeningStatus,
  PropertyCategory,
  PropertyLead,
  PropertyLeadStatus,
  SourceHealth,
  SourceRunResult
} from '../../../shared/types/discovery';
import type { NormalizedPost } from '../../discovery/lead-classifier';

const TOUCH = `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

interface SourceRow {
  id: number;
  platform: DiscoveryPlatform;
  kind: DiscoverySourceKind;
  name: string;
  target: string;
  query: string | null;
  enabled: number;
  health: SourceHealth;
  health_detail: string | null;
  last_checked_at: string | null;
  last_success_at: string | null;
  created_at: string;
}

const toSource = (r: SourceRow): DiscoverySource => ({
  id: r.id,
  platform: r.platform,
  kind: r.kind,
  name: r.name,
  target: r.target,
  query: r.query,
  enabled: r.enabled === 1,
  health: r.health,
  healthDetail: r.health_detail,
  lastCheckedAt: r.last_checked_at,
  lastSuccessAt: r.last_success_at,
  createdAt: r.created_at
});

interface JobRow {
  id: number;
  trigger: DiscoveryJob['trigger'];
  business_date: string;
  status: DiscoveryJob['status'];
  params_json: string;
  started_at: string;
  finished_at: string | null;
  retrieved: number;
  new_posts: number;
  duplicates: number;
  classified: number;
  qualified: number;
  property_leads: number;
  business_leads: number;
  failures: number;
  source_results_json: string | null;
  errors_json: string | null;
  report_path: string | null;
}

const parse = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

const toJob = (r: JobRow): DiscoveryJob => ({
  id: r.id,
  code: `JOB-${r.id}`,
  trigger: r.trigger,
  businessDate: r.business_date,
  status: r.status,
  params: parse<Record<string, unknown>>(r.params_json, {}),
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  retrieved: r.retrieved,
  newPosts: r.new_posts,
  duplicates: r.duplicates,
  classified: r.classified,
  qualified: r.qualified,
  propertyLeads: r.property_leads,
  businessLeads: r.business_leads,
  failures: r.failures,
  sourceResults: parse<SourceRunResult[]>(r.source_results_json, []),
  errors: parse<string[]>(r.errors_json, []),
  reportPath: r.report_path
});

export interface StoredPost {
  id: number;
  platform: DiscoveryPlatform;
  sourceId: number | null;
  /** The discovery job that stored it (set on posts read by a research run). */
  jobId?: number | null;
  externalId: string;
  url: string | null;
  author: string | null;
  title: string | null;
  body: string;
  postedAt: string | null;
  discoveredAt: string;
  classifiedAt: string | null;
}

/** A lead's research run: the AI research code (AR-n) stored on its job, else the job code (JOB-n). */
const RUN_CODE_SQL = `CASE WHEN dj.id IS NULL THEN NULL ELSE COALESCE(json_extract(dj.params_json, '$.researchRunCode'), 'JOB-' || dj.id) END`;

export interface LeadQuery {
  fromIso?: string | null;
  toIso?: string | null;
  platforms?: DiscoveryPlatform[];
  city?: string | null;
  category?: string | null;
  minScore?: number;
  statuses?: string[];
  /** Date column the from/to bounds apply to (default: discovery). */
  dateField?: 'discovered' | 'published';
  verification?: string[];
  minConfidence?: number | null;
  ids?: number[];
  openingStatuses?: string[];
  limit?: number;
  offset?: number;
}

export interface PropertyLeadInput {
  postId: number;
  jobId: number | null;
  platform: DiscoveryPlatform;
  sourceUrl: string | null;
  author: string | null;
  contentHash: string;
  category: PropertyCategory;
  intent: 'BUY' | 'RENT' | null;
  propertyType: string | null;
  city: string | null;
  area: string | null;
  budget: string | null;
  bedrooms: string | null;
  moveIn: string | null;
  requirements: string | null;
  evidence: string | null;
  score: number;
  confidence: number;
  verification: LeadVerification;
  postedAt: string | null;
  rawJson: string;
}

export interface BusinessLeadInput {
  postId: number;
  jobId: number | null;
  platform: DiscoveryPlatform;
  sourceUrl: string | null;
  nameKey: string;
  businessName: string;
  category: string | null;
  status: OpeningStatus;
  openingDate: string | null;
  city: string | null;
  area: string | null;
  website: string | null;
  socialProfile: string | null;
  evidence: string | null;
  score: number;
  confidence: number;
  verification: LeadVerification;
  postedAt: string | null;
  rawJson: string;
}

const OPENING_RANK: Record<string, number> = { POSSIBLE_OPENING_UNVERIFIED: 0, COMING_SOON: 1, NEW_BRANCH: 2, NEWLY_OPENED: 3 };

/** Persistence for social discovery: sources, jobs, posts, property leads and business-opening leads. */
export class DiscoveryRepository {
  constructor(private readonly db: AppDatabase) {}

  // --- sources -----------------------------------------------------------------

  listSources(): DiscoverySource[] {
    return (this.db.prepare('SELECT * FROM discovery_sources ORDER BY platform, name').all() as SourceRow[]).map(toSource);
  }

  getSource(id: number): DiscoverySource | null {
    const r = this.db.prepare('SELECT * FROM discovery_sources WHERE id = ?').get(id) as SourceRow | undefined;
    return r ? toSource(r) : null;
  }

  addSource(input: { platform: DiscoveryPlatform; kind: DiscoverySourceKind; name: string; target: string; query: string | null }): DiscoverySource {
    const r = this.db.prepare('INSERT INTO discovery_sources (platform, kind, name, target, query) VALUES (@platform, @kind, @name, @target, @query)').run(input);
    return this.getSource(Number(r.lastInsertRowid))!;
  }

  updateSource(id: number, fields: { name?: string; query?: string | null; enabled?: boolean }): DiscoverySource | null {
    const cur = this.getSource(id);
    if (!cur) return null;
    this.db
      .prepare(`UPDATE discovery_sources SET name = @name, query = @query, enabled = @enabled, ${TOUCH} WHERE id = @id`)
      .run({ id, name: fields.name ?? cur.name, query: fields.query === undefined ? cur.query : fields.query, enabled: (fields.enabled ?? cur.enabled) ? 1 : 0 });
    return this.getSource(id);
  }

  deleteSource(id: number): void {
    this.db.prepare('DELETE FROM discovery_sources WHERE id = ?').run(id);
  }

  setSourceHealth(id: number, health: SourceHealth, detail: string | null, success: boolean): void {
    this.db
      .prepare(`UPDATE discovery_sources SET health = @health, health_detail = @detail, last_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                last_success_at = CASE WHEN @success = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE last_success_at END, ${TOUCH} WHERE id = @id`)
      .run({ id, health, detail, success: success ? 1 : 0 });
  }

  // --- jobs --------------------------------------------------------------------

  /** Start a job. Returns null when another job is running (the partial unique index enforces it). */
  startJob(trigger: DiscoveryJob['trigger'], businessDate: string, params: Record<string, unknown>, startedAt: string): DiscoveryJob | null {
    try {
      const r = this.db
        .prepare(`INSERT INTO discovery_jobs (trigger, business_date, status, params_json, started_at) VALUES (?, ?, 'running', ?, ?)`)
        .run(trigger, businessDate, JSON.stringify(params), startedAt);
      return this.getJob(Number(r.lastInsertRowid));
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) return null;
      throw err;
    }
  }

  finishJob(id: number, fields: Omit<DiscoveryJob, 'id' | 'code' | 'trigger' | 'businessDate' | 'params' | 'startedAt'>): void {
    this.db
      .prepare(
        `UPDATE discovery_jobs SET status = @status, finished_at = @finishedAt, retrieved = @retrieved, new_posts = @newPosts, duplicates = @duplicates,
           classified = @classified, qualified = @qualified, property_leads = @propertyLeads, business_leads = @businessLeads, failures = @failures,
           source_results_json = @sourceResults, errors_json = @errors, report_path = @reportPath WHERE id = @id`
      )
      .run({ id, ...fields, sourceResults: JSON.stringify(fields.sourceResults), errors: JSON.stringify(fields.errors) });
  }

  setJobReport(id: number, path: string): void {
    this.db.prepare('UPDATE discovery_jobs SET report_path = ? WHERE id = ?').run(path, id);
  }

  getJob(id: number): DiscoveryJob | null {
    const r = this.db.prepare('SELECT * FROM discovery_jobs WHERE id = ?').get(id) as JobRow | undefined;
    return r ? toJob(r) : null;
  }

  runningJob(): DiscoveryJob | null {
    const r = this.db.prepare(`SELECT * FROM discovery_jobs WHERE status = 'running' LIMIT 1`).get() as JobRow | undefined;
    return r ? toJob(r) : null;
  }

  listJobs(opts: { fromIso?: string | null; toIso?: string | null; limit?: number } = {}): DiscoveryJob[] {
    return (
      this.db
        .prepare(`SELECT * FROM discovery_jobs WHERE (@from IS NULL OR started_at >= @from) AND (@to IS NULL OR started_at < @to) ORDER BY id DESC LIMIT @limit`)
        .all({ from: opts.fromIso ?? null, to: opts.toIso ?? null, limit: opts.limit ?? 200 }) as JobRow[]
    ).map(toJob);
  }

  hasJobFor(businessDate: string, trigger: DiscoveryJob['trigger']): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM discovery_jobs WHERE business_date = ? AND trigger = ? AND status <> 'interrupted' LIMIT 1`).get(businessDate, trigger));
  }

  /** A job left 'running' by a stopped process can never finish: close it so new jobs may start. */
  interruptRunning(note: string): number {
    return this.db.prepare(`UPDATE discovery_jobs SET status = 'interrupted', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), errors_json = json_array(@note) WHERE status = 'running'`).run({ note }).changes;
  }

  // --- posts -------------------------------------------------------------------

  /**
   * Store a post once. Returns 'existing' when this exact post (platform + id)
   * is already stored, 'duplicate' when the same text arrived under another id
   * (cross-post / re-share - stored, linked, never classified twice) and 'new'.
   */
  insertPost(post: NormalizedPost, extra: { sourceId: number | null; jobId: number | null; hash: string; canonicalUrl: string | null; discoveredAt: string }): { id: number; outcome: 'new' | 'duplicate' | 'existing' } {
    const existing = this.db.prepare('SELECT id FROM social_posts WHERE platform = ? AND external_id = ?').get(post.platform, post.externalId) as { id: number } | undefined;
    if (existing) return { id: existing.id, outcome: 'existing' };
    const twin = this.db.prepare('SELECT id FROM social_posts WHERE content_hash = ? AND duplicate_of IS NULL ORDER BY id LIMIT 1').get(extra.hash) as { id: number } | undefined;
    const r = this.db
      .prepare(
        `INSERT INTO social_posts (platform, source_id, job_id, external_id, canonical_url, author, title, body, posted_at, discovered_at, content_hash, duplicate_of, classification, classified_at)
         VALUES (@platform, @sourceId, @jobId, @externalId, @url, @author, @title, @body, @postedAt, @discoveredAt, @hash, @duplicateOf, @classification, @classifiedAt)`
      )
      .run({
        platform: post.platform,
        sourceId: extra.sourceId,
        jobId: extra.jobId,
        externalId: post.externalId,
        url: extra.canonicalUrl,
        author: post.author,
        title: post.title,
        body: post.body,
        postedAt: post.postedAt,
        discoveredAt: extra.discoveredAt,
        hash: extra.hash,
        duplicateOf: twin?.id ?? null,
        classification: twin ? 'DUPLICATE' : null,
        classifiedAt: twin ? extra.discoveredAt : null
      });
    const id = Number(r.lastInsertRowid);
    if (twin) {
      // The same requirement / announcement seen again is one more mention of the existing lead, not a new lead.
      this.db.prepare('UPDATE property_leads SET mentions = mentions + 1, updated_at = @at WHERE post_id = @twin').run({ twin: twin.id, at: extra.discoveredAt });
      this.db.prepare('UPDATE uae_companies SET mentions = mentions + 1, updated_at = @at WHERE post_id = @twin').run({ twin: twin.id, at: extra.discoveredAt });
      return { id, outcome: 'duplicate' };
    }
    return { id, outcome: 'new' };
  }

  listUnclassified(limit: number): (StoredPost & { sourceKind: DiscoverySourceKind | null; contentHash: string })[] {
    return (
      this.db
        .prepare(
          `SELECT p.*, s.kind AS source_kind FROM social_posts p LEFT JOIN discovery_sources s ON s.id = p.source_id
           WHERE p.classified_at IS NULL AND p.duplicate_of IS NULL ORDER BY p.id ASC LIMIT ?`
        )
        .all(limit) as (Record<string, unknown> & { source_kind: DiscoverySourceKind | null })[]
    ).map((r) => ({
      id: r.id as number,
      platform: r.platform as DiscoveryPlatform,
      sourceId: (r.source_id as number | null) ?? null,
      jobId: (r.job_id as number | null) ?? null,
      externalId: r.external_id as string,
      url: (r.canonical_url as string | null) ?? null,
      author: (r.author as string | null) ?? null,
      title: (r.title as string | null) ?? null,
      body: r.body as string,
      postedAt: (r.posted_at as string | null) ?? null,
      discoveredAt: r.discovered_at as string,
      classifiedAt: null,
      sourceKind: r.source_kind,
      contentHash: r.content_hash as string
    }));
  }

  countUnclassified(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM social_posts WHERE classified_at IS NULL AND duplicate_of IS NULL').get() as { c: number }).c;
  }

  setClassification(postId: number, label: string, json: string, at: string): void {
    this.db.prepare('UPDATE social_posts SET classification = ?, classification_json = ?, classified_at = ? WHERE id = ?').run(label, json, at, postId);
  }

  // --- leads -------------------------------------------------------------------

  /** Insert a property lead; the same post (or the same text) never creates a second one. */
  upsertPropertyLead(input: PropertyLeadInput, discoveredAt: string): { id: number; created: boolean } {
    const fingerprint = createHash('sha256').update(`property|${input.contentHash}`).digest('hex');
    const existing = this.db.prepare('SELECT id FROM property_leads WHERE source_fingerprint = ?').get(fingerprint) as { id: number } | undefined;
    if (existing) {
      this.db.prepare('UPDATE property_leads SET mentions = mentions + 1, updated_at = ? WHERE id = ?').run(discoveredAt, existing.id);
      return { id: existing.id, created: false };
    }
    const r = this.db
      .prepare(
        `INSERT INTO property_leads (lead_type, contact_handle, platform, source_url, source_fingerprint, requirement_summary, location, budget, property_type, intent_score, status, raw_json, discovered_at,
           post_id, job_id, intent_category, intent, city, area, bedrooms, move_in, posted_at, evidence, confidence, verification_status, mentions, updated_at)
         VALUES (@leadType, @author, @platform, @sourceUrl, @fingerprint, @requirements, @location, @budget, @propertyType, @score, 'new', @rawJson, @discoveredAt,
           @postId, @jobId, @category, @intent, @city, @area, @bedrooms, @moveIn, @postedAt, @evidence, @confidence, @verification, @mentions, @discoveredAt)`
      )
      .run({ ...input, leadType: 'demand', location: [input.area, input.city].filter(Boolean).join(', ') || null, fingerprint, discoveredAt, mentions: 1 + this.duplicatesOf(input.postId) });
    return { id: Number(r.lastInsertRowid), created: true };
  }

  /**
   * Insert a business-opening lead, de-duplicated on the normalized business
   * name + city: a second announcement of the same business adds a mention
   * and may upgrade the status (coming soon -> newly opened), never a new row.
   */
  upsertBusinessLead(input: BusinessLeadInput, discoveredAt: string): { id: number; created: boolean } {
    const fingerprint = createHash('sha256').update(`business|${input.nameKey}`).digest('hex');
    const existing = this.db.prepare('SELECT id, opening_status FROM uae_companies WHERE source_fingerprint = ?').get(fingerprint) as { id: number; opening_status: string | null } | undefined;
    if (existing) {
      const upgrade = (OPENING_RANK[input.status] ?? -1) > (OPENING_RANK[existing.opening_status ?? ''] ?? -1);
      this.db
        .prepare(
          `UPDATE uae_companies SET mentions = mentions + 1, updated_at = @at,
             opening_status = CASE WHEN @upgrade = 1 THEN @status ELSE opening_status END,
             evidence = CASE WHEN @upgrade = 1 THEN @evidence ELSE evidence END,
             source_url = CASE WHEN @upgrade = 1 THEN @sourceUrl ELSE source_url END,
             relevance_score = MAX(COALESCE(relevance_score, 0), @score),
             opening_date = COALESCE(opening_date, @openingDate), website = COALESCE(website, @website), social_profile = COALESCE(social_profile, @socialProfile)
           WHERE id = @id`
        )
        .run({ id: existing.id, at: discoveredAt, upgrade: upgrade ? 1 : 0, status: input.status, evidence: input.evidence, sourceUrl: input.sourceUrl, score: input.score, openingDate: input.openingDate, website: input.website, socialProfile: input.socialProfile });
      return { id: existing.id, created: false };
    }
    const r = this.db
      .prepare(
        `INSERT INTO uae_companies (company_name, emirate, activity, website, source, source_url, source_fingerprint, discovered_at, status, raw_json,
           post_id, job_id, platform, business_category, city, area, opening_status, opening_date, social_profile, evidence, confidence, relevance_score, verification_status, posted_at, name_key, mentions, updated_at)
         VALUES (@businessName, @city, @category, @website, @platform, @sourceUrl, @fingerprint, @discoveredAt, 'new', @rawJson,
           @postId, @jobId, @platform, @category, @city, @area, @status, @openingDate, @socialProfile, @evidence, @confidence, @score, @verification, @postedAt, @nameKey, @mentions, @discoveredAt)`
      )
      .run({ ...input, fingerprint, discoveredAt, mentions: 1 + this.duplicatesOf(input.postId) });
    return { id: Number(r.lastInsertRowid), created: true };
  }

  /** Copies of this post (same text, other id) already stored before its lead was created. */
  private duplicatesOf(postId: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM social_posts WHERE duplicate_of = ?').get(postId) as { c: number }).c;
  }

  private where(q: LeadQuery, table: 'p' | 'c'): { sql: string; params: Record<string, unknown> } {
    const w: string[] = [`${table}.post_id IS NOT NULL`];
    const params: Record<string, unknown> = {};
    // Publication-date filters use the post's own date; a post without a known date never matches one.
    const dateCol = q.dateField === 'published' ? `${table}.posted_at` : `${table}.discovered_at`;
    if (q.fromIso) {
      w.push(`${dateCol} >= @from`);
      params.from = q.fromIso;
    }
    if (q.toIso) {
      w.push(`${dateCol} < @to`);
      params.to = q.toIso;
    }
    if (q.verification?.length) {
      w.push(`COALESCE(${table}.verification_status, 'NEEDS_REVIEW') IN (${q.verification.map((_, i) => `@vf${i}`).join(',')})`);
      q.verification.forEach((v, i) => (params[`vf${i}`] = v));
    }
    if (q.minConfidence !== undefined && q.minConfidence !== null) {
      w.push(`${table}.confidence >= @minConfidence`);
      params.minConfidence = q.minConfidence;
    }
    if (q.ids?.length) {
      w.push(`${table}.id IN (${q.ids.map((_, i) => `@id${i}`).join(',')})`);
      q.ids.forEach((v, i) => (params[`id${i}`] = v));
    }
    if (table === 'c' && q.openingStatuses?.length) {
      w.push(`c.opening_status IN (${q.openingStatuses.map((_, i) => `@os${i}`).join(',')})`);
      q.openingStatuses.forEach((v, i) => (params[`os${i}`] = v));
    }
    if (q.platforms?.length) {
      w.push(`${table}.platform IN (${q.platforms.map((_, i) => `@pf${i}`).join(',')})`);
      q.platforms.forEach((p, i) => (params[`pf${i}`] = p));
    }
    if (q.city) {
      w.push(`${table}.city = @city`);
      params.city = q.city;
    }
    if (q.category) {
      w.push(table === 'p' ? 'p.intent_category = @category' : '(c.business_category = @category OR c.opening_status = @category)');
      params.category = q.category;
    }
    if (q.minScore !== undefined) {
      w.push(table === 'p' ? 'p.intent_score >= @minScore' : 'c.relevance_score >= @minScore');
      params.minScore = q.minScore;
    }
    if (q.statuses?.length) {
      w.push(`${table}.status IN (${q.statuses.map((_, i) => `@st${i}`).join(',')})`);
      q.statuses.forEach((s, i) => (params[`st${i}`] = s));
    }
    return { sql: w.join(' AND '), params };
  }

  listPropertyLeads(q: LeadQuery, highPriorityThreshold: number): { items: PropertyLead[]; total: number } {
    const { sql, params } = this.where(q, 'p');
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM property_leads p WHERE ${sql}`).get(params) as { c: number }).c;
    const rows = this.db
      .prepare(
        `SELECT p.*, sp.author AS post_author, substr(CASE WHEN sp.title IS NOT NULL AND sp.title <> '' THEN sp.title || char(10) || sp.body ELSE sp.body END, 1, 2000) AS post_text, ${RUN_CODE_SQL} AS run_code
         FROM property_leads p LEFT JOIN social_posts sp ON sp.id = p.post_id LEFT JOIN discovery_jobs dj ON dj.id = p.job_id
         WHERE ${sql} ORDER BY p.intent_score DESC, p.discovered_at DESC LIMIT @limit OFFSET @offset`
      )
      .all({ ...params, limit: q.limit ?? 500, offset: q.offset ?? 0 }) as Record<string, unknown>[];
    return {
      total,
      items: rows.map((r) => ({
        id: r.id as number,
        code: `RE-${r.id}`,
        category: (r.intent_category as PropertyCategory) ?? 'GENERAL_DISCUSSION',
        intent: (r.intent as 'BUY' | 'RENT' | null) ?? null,
        propertyType: (r.property_type as string | null) ?? null,
        city: (r.city as string | null) ?? null,
        area: (r.area as string | null) ?? null,
        budget: (r.budget as string | null) ?? null,
        bedrooms: (r.bedrooms as string | null) ?? null,
        moveIn: (r.move_in as string | null) ?? null,
        requirements: (r.requirement_summary as string | null) ?? null,
        platform: r.platform as DiscoveryPlatform,
        sourceUrl: postLinkOrNull(r.platform as DiscoveryPlatform, r.source_url as string | null),
        author: (r.post_author as string | null) ?? (r.contact_handle as string | null) ?? null,
        postedAt: (r.posted_at as string | null) ?? null,
        discoveredAt: r.discovered_at as string,
        evidence: (r.evidence as string | null) ?? null,
        score: (r.intent_score as number | null) ?? 0,
        confidence: (r.confidence as number | null) ?? null,
        verification: ((r.verification_status as LeadVerification | null) ?? 'NEEDS_REVIEW') as LeadVerification,
        status: r.status as PropertyLeadStatus,
        mentions: (r.mentions as number | null) ?? 1,
        highPriority: ((r.intent_score as number | null) ?? 0) >= highPriorityThreshold,
        jobId: (r.job_id as number | null) ?? null,
        researchRunCode: (r.run_code as string | null) ?? null,
        postText: (r.post_text as string | null) ?? null
      }))
    };
  }

  listBusinessLeads(q: LeadQuery, highPriorityThreshold: number): { items: BusinessLead[]; total: number } {
    const { sql, params } = this.where(q, 'c');
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM uae_companies c WHERE ${sql}`).get(params) as { c: number }).c;
    const rows = this.db
      .prepare(
        `SELECT c.*, sp.author AS post_author, substr(CASE WHEN sp.title IS NOT NULL AND sp.title <> '' THEN sp.title || char(10) || sp.body ELSE sp.body END, 1, 2000) AS post_text, ${RUN_CODE_SQL} AS run_code
         FROM uae_companies c LEFT JOIN social_posts sp ON sp.id = c.post_id LEFT JOIN discovery_jobs dj ON dj.id = c.job_id
         WHERE ${sql} ORDER BY c.relevance_score DESC, c.discovered_at DESC LIMIT @limit OFFSET @offset`
      )
      .all({ ...params, limit: q.limit ?? 500, offset: q.offset ?? 0 }) as Record<string, unknown>[];
    return {
      total,
      items: rows.map((r) => {
        const status = (r.opening_status as OpeningStatus | null) ?? 'POSSIBLE_OPENING_UNVERIFIED';
        const score = (r.relevance_score as number | null) ?? 0;
        return {
          id: r.id as number,
          code: `NB-${r.id}`,
          businessName: r.company_name as string,
          category: (r.business_category as string | null) ?? null,
          openingStatus: status,
          openingDate: (r.opening_date as string | null) ?? null,
          city: (r.city as string | null) ?? null,
          area: (r.area as string | null) ?? null,
          website: (r.website as string | null) ?? null,
          socialProfile: (r.social_profile as string | null) ?? null,
          platform: ((r.platform as DiscoveryPlatform | null) ?? 'manual') as DiscoveryPlatform,
          sourceUrl: postLinkOrNull(((r.platform as DiscoveryPlatform | null) ?? 'manual') as DiscoveryPlatform, r.source_url as string | null),
          postedAt: (r.posted_at as string | null) ?? null,
          discoveredAt: r.discovered_at as string,
          evidence: (r.evidence as string | null) ?? null,
          score,
          confidence: (r.confidence as number | null) ?? null,
          verification: ((r.verification_status as LeadVerification | null) ?? 'NEEDS_REVIEW') as LeadVerification,
          status: r.status as BusinessLeadStatus,
          mentions: (r.mentions as number | null) ?? 1,
          highPriority: score >= highPriorityThreshold && status !== 'POSSIBLE_OPENING_UNVERIFIED',
          jobId: (r.job_id as number | null) ?? null,
          author: (r.post_author as string | null) ?? null,
          researchRunCode: (r.run_code as string | null) ?? null,
          postText: (r.post_text as string | null) ?? null
        };
      })
    };
  }

  setPropertyLeadStatus(id: number, status: PropertyLeadStatus): boolean {
    return this.db.prepare(`UPDATE property_leads SET status = ?, ${TOUCH} WHERE id = ?`).run(status, id).changes === 1;
  }

  setBusinessLeadStatus(id: number, status: BusinessLeadStatus): boolean {
    return this.db.prepare(`UPDATE uae_companies SET status = ?, ${TOUCH} WHERE id = ?`).run(status, id).changes === 1;
  }

  /** Stored outcome of one job: posts per classification label and leads saved (verified or not). */
  jobFunnel(jobId: number): { labels: Record<string, number>; unclassified: number; duplicates: number; propertyLeads: number; businessLeads: number; verified: number } {
    const labels: Record<string, number> = {};
    for (const r of this.db.prepare('SELECT classification AS label, COUNT(*) AS c FROM social_posts WHERE job_id = ? AND duplicate_of IS NULL AND classification IS NOT NULL GROUP BY classification').all(jobId) as { label: string; c: number }[]) labels[r.label] = r.c;
    const one = (sql: string): number => (this.db.prepare(sql).get(jobId) as { c: number }).c;
    const p = this.db.prepare("SELECT COUNT(*) AS c, SUM(COALESCE(verification_status, 'NEEDS_REVIEW') = 'EVIDENCED') AS v FROM property_leads WHERE job_id = ? AND post_id IS NOT NULL").get(jobId) as { c: number; v: number | null };
    const b = this.db.prepare("SELECT COUNT(*) AS c, SUM(COALESCE(verification_status, 'NEEDS_REVIEW') = 'EVIDENCED') AS v FROM uae_companies WHERE job_id = ? AND post_id IS NOT NULL").get(jobId) as { c: number; v: number | null };
    return {
      labels,
      unclassified: one('SELECT COUNT(*) AS c FROM social_posts WHERE job_id = ? AND duplicate_of IS NULL AND classification IS NULL'),
      duplicates: one('SELECT COUNT(*) AS c FROM social_posts WHERE job_id = ? AND duplicate_of IS NOT NULL'),
      propertyLeads: p.c,
      businessLeads: b.c,
      verified: (p.v ?? 0) + (b.v ?? 0)
    };
  }

  countLeadsSince(fromIso: string, highPriorityThreshold: number): { property: number; business: number; highPriority: number } {
    const p = this.db.prepare('SELECT COUNT(*) AS c, SUM(intent_score >= ?) AS hp FROM property_leads WHERE post_id IS NOT NULL AND discovered_at >= ?').get(highPriorityThreshold, fromIso) as { c: number; hp: number | null };
    const b = this.db
      .prepare(`SELECT COUNT(*) AS c, SUM(relevance_score >= ? AND opening_status <> 'POSSIBLE_OPENING_UNVERIFIED') AS hp FROM uae_companies WHERE post_id IS NOT NULL AND discovered_at >= ?`)
      .get(highPriorityThreshold, fromIso) as { c: number; hp: number | null };
    return { property: p.c, business: b.c, highPriority: (p.hp ?? 0) + (b.hp ?? 0) };
  }
}
