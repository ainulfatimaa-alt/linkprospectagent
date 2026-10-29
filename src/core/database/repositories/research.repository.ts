import type { AppDatabase } from '../database';
import type { PlatformRunResult, ResearchPlan, ResearchRun, ResearchRunSource, ResearchRunStatus, ResearchSourceCandidate, SavedResearch } from '../../../shared/types/research';

interface RunRow {
  id: number;
  prompt: string;
  plan_json: string;
  status: ResearchRunStatus;
  trigger: ResearchRun['trigger'];
  saved_search_id: number | null;
  business_date: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  platform_results_json: string;
  property_leads: number;
  business_leads: number;
  error: string | null;
}

interface SourceRow {
  id: number;
  run_id: number;
  platform: ResearchRunSource['platform'];
  kind: ResearchRunSource['kind'];
  target: string;
  query: string;
  name: string;
  url: string;
  description: string | null;
  access: ResearchRunSource['access'];
  audience: string | null;
  relevance: number;
  reason: string;
  origin: ResearchRunSource['origin'];
  selected: number;
  discovery_source_id: number | null;
  created_at: string;
}

interface SavedRow {
  id: number;
  name: string;
  prompt: string;
  plan_json: string;
  daily: number;
  enabled: number;
  created_at: string;
  updated_at: string;
  last_queued_date: string | null;
  daily_time: string | null;
  export_folder: string | null;
}

const parse = <T>(s: string | null, fallback: T): T => {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

export const researchRunCode = (id: number): string => `AR-${id}`;

const toRun = (r: RunRow): ResearchRun => ({
  id: r.id,
  code: researchRunCode(r.id),
  prompt: r.prompt,
  plan: parse<ResearchPlan>(r.plan_json, null as unknown as ResearchPlan),
  status: r.status,
  trigger: r.trigger,
  savedSearchId: r.saved_search_id,
  businessDate: r.business_date,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  platformResults: parse<PlatformRunResult[]>(r.platform_results_json, []),
  propertyLeads: r.property_leads,
  businessLeads: r.business_leads,
  error: r.error
});

const toSource = (r: SourceRow): ResearchRunSource => ({
  id: r.id,
  runId: r.run_id,
  platform: r.platform,
  kind: r.kind,
  target: r.target,
  query: r.query,
  name: r.name,
  url: r.url,
  description: r.description,
  access: r.access,
  audience: r.audience,
  relevance: r.relevance,
  reason: r.reason,
  origin: r.origin,
  selected: r.selected === 1,
  discoverySourceId: r.discovery_source_id,
  createdAt: r.created_at
});

const toSaved = (r: SavedRow): SavedResearch => ({
  id: r.id,
  name: r.name,
  prompt: r.prompt,
  plan: parse<ResearchPlan>(r.plan_json, null as unknown as ResearchPlan),
  daily: r.daily === 1,
  enabled: r.enabled === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastQueuedDate: r.last_queued_date,
  dailyTime: r.daily_time ?? null,
  exportFolder: r.export_folder ?? null
});

/** One-prompt research runs, their sources, and saved daily research (migration 016). */
export class ResearchRepository {
  constructor(private readonly db: AppDatabase) {}

  // ---- runs -------------------------------------------------------------------

  createRun(input: { prompt: string; plan: ResearchPlan; status: Extract<ResearchRunStatus, 'draft' | 'awaiting_review'>; trigger: ResearchRun['trigger']; savedSearchId: number | null; businessDate: string; at: string }): ResearchRun | null {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO research_runs (prompt, plan_json, status, trigger, saved_search_id, business_date, created_at, updated_at)
         VALUES (@prompt, @plan, @status, @trigger, @savedSearchId, @businessDate, @at, @at)`
      )
      .run({ prompt: input.prompt, plan: JSON.stringify(input.plan), status: input.status, trigger: input.trigger, savedSearchId: input.savedSearchId, businessDate: input.businessDate, at: input.at });
    return r.changes === 1 ? this.getRun(Number(r.lastInsertRowid)) : null;
  }

  getRun(id: number): ResearchRun | null {
    const row = this.db.prepare('SELECT * FROM research_runs WHERE id = ?').get(id) as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  listRuns(limit = 30): ResearchRun[] {
    return (this.db.prepare('SELECT * FROM research_runs ORDER BY id DESC LIMIT ?').all(limit) as RunRow[]).map(toRun);
  }

  runningRun(): ResearchRun | null {
    const row = this.db.prepare(`SELECT * FROM research_runs WHERE status = 'running' LIMIT 1`).get() as RunRow | undefined;
    return row ? toRun(row) : null;
  }

  hasDailyRun(savedSearchId: number, businessDate: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM research_runs WHERE trigger = 'daily' AND saved_search_id = ? AND business_date = ?`).get(savedSearchId, businessDate));
  }

  /** Plan edits are only possible before the run starts. */
  updatePlan(id: number, plan: ResearchPlan, at: string): boolean {
    return this.db.prepare(`UPDATE research_runs SET plan_json = ?, updated_at = ? WHERE id = ? AND status IN ('draft','awaiting_review')`).run(JSON.stringify(plan), at, id).changes === 1;
  }

  /** The start claim: only a draft / awaiting run can become running (and only one run at a time, by index). */
  claimRun(id: number, at: string): boolean {
    try {
      return this.db.prepare(`UPDATE research_runs SET status = 'running', started_at = @at, updated_at = @at, error = NULL WHERE id = @id AND status IN ('draft','awaiting_review')`).run({ id, at }).changes === 1;
    } catch {
      return false; // another run is already running (idx_research_runs_single_running)
    }
  }

  setPlatformResults(id: number, results: PlatformRunResult[], at: string): void {
    this.db.prepare('UPDATE research_runs SET platform_results_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(results), at, id);
  }

  finishRun(id: number, fields: { status: Exclude<ResearchRunStatus, 'draft' | 'awaiting_review' | 'running'>; at: string; results: PlatformRunResult[]; propertyLeads: number; businessLeads: number; error: string | null }): void {
    this.db
      .prepare(
        `UPDATE research_runs SET status = @status, finished_at = @at, updated_at = @at, platform_results_json = @results,
           property_leads = @propertyLeads, business_leads = @businessLeads, error = @error WHERE id = @id`
      )
      .run({ id, status: fields.status, at: fields.at, results: JSON.stringify(fields.results), propertyLeads: fields.propertyLeads, businessLeads: fields.businessLeads, error: fields.error });
  }

  cancelRun(id: number, at: string): boolean {
    return this.db.prepare(`UPDATE research_runs SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ? AND status IN ('draft','awaiting_review')`).run(at, at, id).changes === 1;
  }

  /** Startup: a run cannot survive an app restart. */
  interruptRunning(at: string, note: string): number {
    return this.db.prepare(`UPDATE research_runs SET status = 'interrupted', finished_at = ?, updated_at = ?, error = ? WHERE status = 'running'`).run(at, at, note).changes;
  }

  // ---- sources ----------------------------------------------------------------

  /** Add candidates to a run; an already-listed source keeps its row (and the operator's selection). Returns how many were new. */
  addSources(runId: number, candidates: (ResearchSourceCandidate & { selected: boolean })[], at: string): number {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO research_run_sources (run_id, platform, kind, target, query, name, url, description, access, audience, relevance, reason, origin, selected, created_at)
       VALUES (@runId, @platform, @kind, @target, @query, @name, @url, @description, @access, @audience, @relevance, @reason, @origin, @selected, @at)`
    );
    let added = 0;
    this.db.transaction(() => {
      for (const c of candidates) {
        added += insert.run({ runId, platform: c.platform, kind: c.kind, target: c.target, query: c.query, name: c.name, url: c.url, description: c.description, access: c.access, audience: c.audience, relevance: c.relevance, reason: c.reason, origin: c.origin, selected: c.selected ? 1 : 0, at }).changes;
      }
    })();
    return added;
  }

  listSources(runId: number): ResearchRunSource[] {
    return (this.db.prepare('SELECT * FROM research_run_sources WHERE run_id = ? ORDER BY platform, selected DESC, relevance DESC, id').all(runId) as SourceRow[]).map(toSource);
  }

  getSource(id: number): ResearchRunSource | null {
    const row = this.db.prepare('SELECT * FROM research_run_sources WHERE id = ?').get(id) as SourceRow | undefined;
    return row ? toSource(row) : null;
  }

  setSelected(id: number, selected: boolean): boolean {
    return this.db.prepare('UPDATE research_run_sources SET selected = ? WHERE id = ?').run(selected ? 1 : 0, id).changes === 1;
  }

  linkDiscoverySource(id: number, discoverySourceId: number): void {
    this.db.prepare('UPDATE research_run_sources SET discovery_source_id = ? WHERE id = ?').run(discoverySourceId, id);
  }

  // ---- saved searches ---------------------------------------------------------

  createSaved(input: { name: string; prompt: string; plan: ResearchPlan; daily: boolean; at: string; dailyTime?: string | null; exportFolder?: string | null }): SavedResearch {
    const r = this.db
      .prepare(
        `INSERT INTO research_saved_searches (name, prompt, plan_json, daily, enabled, created_at, updated_at, daily_time, export_folder)
         VALUES (@name, @prompt, @plan, @daily, 1, @at, @at, @dailyTime, @exportFolder)`
      )
      .run({ name: input.name, prompt: input.prompt, plan: JSON.stringify(input.plan), daily: input.daily ? 1 : 0, at: input.at, dailyTime: input.dailyTime ?? null, exportFolder: input.exportFolder ?? null });
    return this.getSaved(Number(r.lastInsertRowid))!;
  }

  getSaved(id: number): SavedResearch | null {
    const row = this.db.prepare('SELECT * FROM research_saved_searches WHERE id = ?').get(id) as SavedRow | undefined;
    return row ? toSaved(row) : null;
  }

  listSaved(): SavedResearch[] {
    return (this.db.prepare('SELECT * FROM research_saved_searches ORDER BY id').all() as SavedRow[]).map(toSaved);
  }

  updateSaved(id: number, fields: { enabled?: boolean; daily?: boolean; plan?: ResearchPlan; name?: string; dailyTime?: string | null; exportFolder?: string | null }, at: string): SavedResearch | null {
    const cur = this.getSaved(id);
    if (!cur) return null;
    this.db
      .prepare('UPDATE research_saved_searches SET enabled = @enabled, daily = @daily, plan_json = @plan, name = @name, daily_time = @dailyTime, export_folder = @exportFolder, updated_at = @at WHERE id = @id')
      .run({
        id,
        enabled: (fields.enabled ?? cur.enabled) ? 1 : 0,
        daily: (fields.daily ?? cur.daily) ? 1 : 0,
        plan: JSON.stringify(fields.plan ?? cur.plan),
        name: fields.name ?? cur.name,
        dailyTime: fields.dailyTime !== undefined ? fields.dailyTime : cur.dailyTime,
        exportFolder: fields.exportFolder !== undefined ? fields.exportFolder : cur.exportFolder,
        at
      });
    return this.getSaved(id);
  }

  markQueued(id: number, businessDate: string): void {
    this.db.prepare('UPDATE research_saved_searches SET last_queued_date = ? WHERE id = ?').run(businessDate, id);
  }

  deleteSaved(id: number): void {
    this.db.prepare('DELETE FROM research_saved_searches WHERE id = ?').run(id);
  }

  /** The newest run of a saved research (its selected sources seed the next day's run). */
  latestRunFor(savedSearchId: number): ResearchRun | null {
    const row = this.db.prepare('SELECT * FROM research_runs WHERE saved_search_id = ? ORDER BY id DESC LIMIT 1').get(savedSearchId) as RunRow | undefined;
    return row ? toRun(row) : null;
  }
}
