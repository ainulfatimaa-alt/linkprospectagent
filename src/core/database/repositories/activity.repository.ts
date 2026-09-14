import type { AppDatabase } from '../database';
import type { ActivityEntry, ActivityListResult } from '../../../shared/types/activity';
import type { ActivityCategory, ActivityListQuery, ActivitySeverity } from '../../../shared/schemas/activity.schema';

interface ActivityRow {
  id: number;
  category: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  severity: string;
  summary: string;
  metadata_json: string | null;
  created_at: string;
}

export interface NewActivityEntry {
  category: ActivityCategory;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  severity: ActivitySeverity;
  summary: string;
  /** Already-redacted metadata; serialised to JSON here. */
  metadata?: Record<string, unknown> | null;
}

function rowToEntry(row: ActivityRow): ActivityEntry {
  let metadata: Record<string, unknown> | null = null;
  if (row.metadata_json) {
    try {
      const parsed: unknown = JSON.parse(row.metadata_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>;
      }
    } catch {
      metadata = null;
    }
  }
  return {
    id: row.id,
    category: row.category as ActivityCategory,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    severity: row.severity as ActivitySeverity,
    summary: row.summary,
    metadata,
    createdAt: row.created_at
  };
}

export class ActivityRepository {
  constructor(private readonly db: AppDatabase) {}

  insert(entry: NewActivityEntry): number {
    const result = this.db
      .prepare(
        `INSERT INTO activity_log (category, action, entity_type, entity_id, severity, summary, metadata_json)
         VALUES (@category, @action, @entity_type, @entity_id, @severity, @summary, @metadata_json)`
      )
      .run({
        category: entry.category,
        action: entry.action,
        entity_type: entry.entityType ?? null,
        entity_id: entry.entityId ?? null,
        severity: entry.severity,
        summary: entry.summary,
        metadata_json: entry.metadata ? JSON.stringify(entry.metadata) : null
      });
    return Number(result.lastInsertRowid);
  }

  list(query: ActivityListQuery): ActivityListResult {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (query.category) {
      where.push('category = @category');
      params.category = query.category;
    }
    if (query.severity) {
      where.push('severity = @severity');
      params.severity = query.severity;
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = (
      this.db.prepare(`SELECT COUNT(*) AS c FROM activity_log ${whereSql}`).get(params) as { c: number }
    ).c;

    const rows = this.db
      .prepare(`SELECT * FROM activity_log ${whereSql} ORDER BY id DESC LIMIT @limit OFFSET @offset`)
      .all({ ...params, limit: query.limit, offset: query.offset }) as ActivityRow[];

    return { items: rows.map(rowToEntry), total };
  }

  listForEntity(entityType: string, entityId: string, limit: number): ActivityEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM activity_log WHERE entity_type = ? AND entity_id = ? ORDER BY id DESC LIMIT ?')
      .all(entityType, entityId, limit) as ActivityRow[];
    return rows.map(rowToEntry);
  }

  recent(limit: number): ActivityEntry[] {
    const rows = this.db.prepare('SELECT * FROM activity_log ORDER BY id DESC LIMIT ?').all(limit) as ActivityRow[];
    return rows.map(rowToEntry);
  }
}
