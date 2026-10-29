import type { AppDatabase } from '../database';
import { SOCIAL_TASK_PREFIX, type SocialPlatform, type SocialResearchTask, type SocialSourceResult, type SocialTaskStatus } from '../../../shared/types/social';

interface TaskRow {
  id: number;
  platform: SocialPlatform;
  trigger: SocialResearchTask['trigger'];
  business_date: string;
  status: SocialTaskStatus;
  source_ids_json: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  job_id: number | null;
  results_json: string | null;
  property_leads: number;
  business_leads: number;
  error: string | null;
}

const parse = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

/** Facebook tasks written before migration 015 named the target "groupId". */
const toResult = (r: SocialSourceResult & { groupId?: string }): SocialSourceResult => ({ ...r, target: r.target ?? r.groupId ?? '' });

const toTask = (r: TaskRow): SocialResearchTask => ({
  id: r.id,
  platform: r.platform,
  code: `${SOCIAL_TASK_PREFIX[r.platform]}-${r.id}`,
  trigger: r.trigger,
  businessDate: r.business_date,
  status: r.status,
  sourceIds: parse<number[]>(r.source_ids_json, []),
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  jobId: r.job_id,
  results: parse<(SocialSourceResult & { groupId?: string })[]>(r.results_json, []).map(toResult),
  propertyLeads: r.property_leads,
  businessLeads: r.business_leads,
  error: r.error
});

export type SocialTaskEndStatus = Exclude<SocialTaskStatus, 'queued' | 'running' | 'superseded'>;

/** Supervised research tasks of ONE platform (every query is scoped to it). */
export class SocialResearchRepository {
  constructor(
    private readonly db: AppDatabase,
    readonly platform: SocialPlatform
  ) {}

  get(id: number): SocialResearchTask | null {
    const r = this.db.prepare('SELECT * FROM social_research_tasks WHERE id = ? AND platform = ?').get(id, this.platform) as TaskRow | undefined;
    return r ? toTask(r) : null;
  }

  /** Queue a task. A second scheduled task for the same platform and business date is refused by the database (returns null). */
  queue(trigger: SocialResearchTask['trigger'], businessDate: string, sourceIds: number[], createdAt: string): SocialResearchTask | null {
    const r = this.db
      .prepare(`INSERT OR IGNORE INTO social_research_tasks (platform, trigger, business_date, status, source_ids_json, created_at) VALUES (?, ?, ?, 'queued', ?, ?)`)
      .run(this.platform, trigger, businessDate, JSON.stringify(sourceIds), createdAt);
    return r.changes === 1 ? this.get(Number(r.lastInsertRowid)) : null;
  }

  hasScheduledFor(businessDate: string): boolean {
    return this.db.prepare(`SELECT 1 FROM social_research_tasks WHERE platform = ? AND trigger = 'scheduled' AND business_date = ?`).get(this.platform, businessDate) !== undefined;
  }

  /** Older queued tasks are superseded by a newer one (only the latest daily task waits for the operator). */
  supersedeQueuedBefore(id: number, at: string): number {
    return this.db.prepare(`UPDATE social_research_tasks SET status = 'superseded', finished_at = ?, error = 'Replaced by a newer research task.' WHERE platform = ? AND status = 'queued' AND id < ?`).run(at, this.platform, id).changes;
  }

  /** queued -> running. False when the task is not queued or another task of this platform is running (single-running index). */
  claim(id: number, startedAt: string): boolean {
    try {
      return this.db.prepare(`UPDATE social_research_tasks SET status = 'running', started_at = ? WHERE id = ? AND platform = ? AND status = 'queued'`).run(startedAt, id, this.platform).changes === 1;
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) return false;
      throw err;
    }
  }

  setJob(id: number, jobId: number): void {
    this.db.prepare('UPDATE social_research_tasks SET job_id = ? WHERE id = ? AND platform = ?').run(jobId, id, this.platform);
  }

  finish(id: number, fields: { status: SocialTaskEndStatus; finishedAt: string; results: SocialSourceResult[]; propertyLeads: number; businessLeads: number; error: string | null }): void {
    this.db
      .prepare(`UPDATE social_research_tasks SET status = ?, finished_at = ?, results_json = ?, property_leads = ?, business_leads = ?, error = ? WHERE id = ? AND platform = ? AND status = 'running'`)
      .run(fields.status, fields.finishedAt, JSON.stringify(fields.results), fields.propertyLeads, fields.businessLeads, fields.error, id, this.platform);
  }

  cancelQueued(id: number, at: string): boolean {
    return this.db.prepare(`UPDATE social_research_tasks SET status = 'cancelled', finished_at = ?, error = 'Cancelled by the operator before it ran.' WHERE id = ? AND platform = ? AND status = 'queued'`).run(at, id, this.platform).changes === 1;
  }

  running(): SocialResearchTask | null {
    const r = this.db.prepare(`SELECT * FROM social_research_tasks WHERE platform = ? AND status = 'running' LIMIT 1`).get(this.platform) as TaskRow | undefined;
    return r ? toTask(r) : null;
  }

  listQueued(): SocialResearchTask[] {
    return (this.db.prepare(`SELECT * FROM social_research_tasks WHERE platform = ? AND status = 'queued' ORDER BY id DESC`).all(this.platform) as TaskRow[]).map(toTask);
  }

  listRecent(limit: number): SocialResearchTask[] {
    return (this.db.prepare(`SELECT * FROM social_research_tasks WHERE platform = ? AND status NOT IN ('queued') ORDER BY id DESC LIMIT ?`).all(this.platform, limit) as TaskRow[]).map(toTask);
  }

  /** Startup: a task left running by a stopped app can never finish. */
  interruptRunning(at: string, note: string): number {
    return this.db.prepare(`UPDATE social_research_tasks SET status = 'interrupted', finished_at = ?, error = ? WHERE platform = ? AND status = 'running'`).run(at, note, this.platform).changes;
  }
}
