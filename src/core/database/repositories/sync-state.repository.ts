import type { AppDatabase } from '../database';
import type { SyncPhase, SyncStatusValue } from '../../../shared/types/connections';

export interface SyncStateRow {
  status: SyncStatusValue;
  phase: SyncPhase;
  cursor_offset: number;
  cursor_last_slug: string | null;
  connections_discovered: number;
  conversations_inspected: number;
  batches_run: number;
  last_batch_at: string | null;
  last_error: string | null;
  paused_reason: string | null;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

/** Single-row, frequently persisted checkpoint so a restart resumes instead of starting over. */
export class SyncStateRepository {
  constructor(private readonly db: AppDatabase) {}

  get(): SyncStateRow {
    const row = this.db.prepare('SELECT * FROM linkedin_sync_state WHERE id = 1').get() as SyncStateRow | undefined;
    if (row) return row;
    this.db.prepare('INSERT OR IGNORE INTO linkedin_sync_state (id) VALUES (1)').run();
    return this.get();
  }

  update(patch: Partial<Omit<SyncStateRow, 'updated_at'>>): SyncStateRow {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (keys.length > 0) {
      const sets = keys.map((k) => `${k} = @${k}`).join(', ');
      this.db.prepare(`UPDATE linkedin_sync_state SET ${sets}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 1`).run(patch);
    }
    return this.get();
  }

  /** Operator-initiated "start over" of the cursor; discovered connections are kept (dedupe makes re-scanning safe). */
  reset(): SyncStateRow {
    return this.update({
      status: 'idle',
      phase: 'connections',
      cursor_offset: 0,
      cursor_last_slug: null,
      connections_discovered: 0,
      conversations_inspected: 0,
      batches_run: 0,
      last_batch_at: null,
      last_error: null,
      paused_reason: null,
      started_at: null,
      completed_at: null
    });
  }
}
