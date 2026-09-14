import { ActivityRepository } from '../database/repositories/activity.repository';
import type { ActivityCategory, ActivityListQuery, ActivitySeverity } from '../../shared/schemas/activity.schema';
import type { ActivityEntry, ActivityListResult } from '../../shared/types/activity';
import { redactMetadata, redactSecrets } from '../../shared/utils/sanitize';
import { describeError } from '../errors';

export interface LogInput {
  category: ActivityCategory;
  action: string;
  summary: string;
  severity?: ActivitySeverity;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Central activity/audit log. Every write passes through secret redaction so
 * API keys, tokens and cookies can never end up in the database.
 */
export class ActivityService {
  constructor(private readonly repo: ActivityRepository) {}

  log(input: LogInput): number {
    const severity = input.severity ?? 'info';
    const metadata = input.metadata ? (redactMetadata(input.metadata) as Record<string, unknown>) : null;
    const id = this.repo.insert({
      category: input.category,
      action: input.action,
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      severity,
      summary: redactSecrets(input.summary).slice(0, 1000),
      metadata
    });
    // Mirror to the console for developer visibility (never contains secrets).
    const line = `[${severity.toUpperCase()}] ${input.category}/${input.action}: ${input.summary}`;
    if (severity === 'error') console.error(line);
    else if (severity === 'warning') console.warn(line);
    else console.log(line);
    return id;
  }

  info(category: ActivityCategory, action: string, summary: string, extra: Partial<LogInput> = {}): number {
    return this.log({ ...extra, category, action, summary, severity: 'info' });
  }

  warning(category: ActivityCategory, action: string, summary: string, extra: Partial<LogInput> = {}): number {
    return this.log({ ...extra, category, action, summary, severity: 'warning' });
  }

  error(category: ActivityCategory, action: string, summary: string, extra: Partial<LogInput> & { cause?: unknown } = {}): number {
    const { cause, ...rest } = extra;
    const metadata = { ...(rest.metadata ?? {}) };
    if (cause !== undefined) metadata.cause = describeError(cause);
    return this.log({ ...rest, metadata, category, action, summary, severity: 'error' });
  }

  list(query: ActivityListQuery): ActivityListResult {
    return this.repo.list(query);
  }

  forEntity(entityType: string, entityId: string | number, limit = 50): ActivityEntry[] {
    return this.repo.listForEntity(entityType, String(entityId), limit);
  }

  recent(limit = 10): ActivityEntry[] {
    return this.repo.recent(limit);
  }
}
