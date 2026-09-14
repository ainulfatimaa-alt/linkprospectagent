import type { ActivityCategory, ActivitySeverity } from '../schemas/activity.schema';

export interface ActivityEntry {
  id: number;
  category: ActivityCategory;
  action: string;
  entityType: string | null;
  entityId: string | null;
  severity: ActivitySeverity;
  summary: string;
  /** Parsed metadata (never contains secrets). */
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface ActivityListResult {
  items: ActivityEntry[];
  total: number;
}
