import type { AppDatabase } from '../database';
import type { ProspectListItem, ProspectListResult, ProspectRecord } from '../../../shared/types/prospect';
import type { MessageSendStatus } from '../../../shared/types/outreach';
import type { ProspectCreate, ProspectListQuery, ProspectSource, ProspectStatus, ProspectUpdate } from '../../../shared/schemas/prospect.schema';
import { recordedHistoryCondition } from './message.repository';

export interface ProspectRow {
  id: number;
  linkedin_url: string;
  full_name: string;
  first_name: string;
  last_name: string;
  headline: string | null;
  company: string | null;
  job_title: string;
  location: string | null;
  industry: string | null;
  source: string | null;
  status: string;
  notes: string | null;
  conversation_stage: number;
  last_action: string | null;
  last_action_at: string | null;
  do_not_contact: number;
  do_not_contact_reason: string | null;
  requires_review: number;
  review_reason: string | null;
  connection_id: number | null;
  created_at: string;
  updated_at: string;
}

export function rowToRecord(row: ProspectRow): ProspectRecord {
  return {
    id: row.id,
    linkedinProfileUrl: row.linkedin_url,
    firstName: row.first_name,
    lastName: row.last_name,
    fullName: row.full_name,
    companyName: row.company ?? '',
    jobTitle: row.job_title,
    industry: row.industry ?? '',
    location: row.location ?? '',
    notes: row.notes ?? '',
    source: (row.source ?? 'manual') as ProspectSource,
    status: row.status as ProspectStatus,
    conversationStage: row.conversation_stage,
    lastAction: row.last_action,
    lastActionAt: row.last_action_at,
    doNotContact: row.do_not_contact === 1,
    doNotContactReason: row.do_not_contact_reason,
    requiresReview: row.requires_review === 1,
    reviewReason: row.review_reason,
    connectionId: row.connection_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const TOUCH = `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

export class ProspectRepository {
  constructor(private readonly db: AppDatabase) {}

  get(id: number): ProspectRecord | null {
    const row = this.db.prepare('SELECT * FROM linkedin_prospects WHERE id = ?').get(id) as ProspectRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** Lookup by canonical profile URL (the dedupe key). */
  getByUrl(normalizedUrl: string): ProspectRecord | null {
    const row = this.db.prepare('SELECT * FROM linkedin_prospects WHERE linkedin_url = ?').get(normalizedUrl) as ProspectRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  insert(input: ProspectCreate): ProspectRecord {
    const result = this.db
      .prepare(
        `INSERT INTO linkedin_prospects
           (linkedin_url, full_name, first_name, last_name, company, job_title, location, industry, source, status, notes, conversation_stage)
         VALUES
           (@linkedin_url, @full_name, @first_name, @last_name, @company, @job_title, @location, @industry, @source, 'new', @notes, 0)`
      )
      .run({
        linkedin_url: input.linkedinProfileUrl,
        full_name: input.fullName,
        first_name: input.firstName,
        last_name: input.lastName,
        company: input.companyName,
        job_title: input.jobTitle,
        location: input.location,
        industry: input.industry,
        source: input.source,
        notes: input.notes
      });
    const created = this.get(Number(result.lastInsertRowid));
    if (!created) throw new Error('Prospect row missing after insert');
    return created;
  }

  update(id: number, update: ProspectUpdate): ProspectRecord | null {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    const map: Record<keyof ProspectUpdate, string> = {
      firstName: 'first_name',
      lastName: 'last_name',
      fullName: 'full_name',
      companyName: 'company',
      jobTitle: 'job_title',
      industry: 'industry',
      location: 'location',
      notes: 'notes',
      status: 'status'
    };
    for (const [key, column] of Object.entries(map) as [keyof ProspectUpdate, string][]) {
      const value = update[key];
      if (value !== undefined) {
        sets.push(`${column} = @${column}`);
        params[column] = value;
      }
    }
    if (sets.length > 0) {
      this.db.prepare(`UPDATE linkedin_prospects SET ${sets.join(', ')}, ${TOUCH} WHERE id = @id`).run(params);
    }
    return this.get(id);
  }

  setStatus(id: number, status: ProspectStatus): void {
    this.db.prepare(`UPDATE linkedin_prospects SET status = @status, ${TOUCH} WHERE id = @id`).run({ id, status });
  }

  setStage(id: number, stage: number): void {
    this.db.prepare(`UPDATE linkedin_prospects SET conversation_stage = @stage, ${TOUCH} WHERE id = @id`).run({ id, stage });
  }

  setDoNotContact(id: number, on: boolean, reason: string | null): void {
    this.db
      .prepare(`UPDATE linkedin_prospects SET do_not_contact = @on, do_not_contact_reason = @reason, ${TOUCH} WHERE id = @id`)
      .run({ id, on: on ? 1 : 0, reason });
  }

  setRequiresReview(id: number, on: boolean, reason: string | null): void {
    this.db
      .prepare(`UPDATE linkedin_prospects SET requires_review = @on, review_reason = @reason, ${TOUCH} WHERE id = @id`)
      .run({ id, on: on ? 1 : 0, reason });
  }

  linkConnection(id: number, connectionId: number): void {
    this.db.prepare(`UPDATE linkedin_prospects SET connection_id = @connectionId, ${TOUCH} WHERE id = @id`).run({ id, connectionId });
  }

  recordAction(id: number, action: string, at: string): void {
    this.db
      .prepare(`UPDATE linkedin_prospects SET last_action = @action, last_action_at = @at, ${TOUCH} WHERE id = @id`)
      .run({ id, action, at });
  }

  list(query: ProspectListQuery): ProspectListResult {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (query.status) {
      where.push('p.status = @status');
      params.status = query.status;
    }
    if (query.search) {
      where.push('(p.full_name LIKE @search OR p.company LIKE @search OR p.job_title LIKE @search OR p.linkedin_url LIKE @search)');
      params.search = `%${query.search.replace(/[%_]/g, '')}%`;
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_prospects p ${whereSql}`).get(params) as { c: number }).c;
    const rows = this.db
      .prepare(
        `SELECT p.*,
                m.id AS m_id, m.version AS m_version, m.send_status AS m_status, m.sent_at AS m_sent_at,
                m.confirmed_at AS m_confirmed_at, m.error_code AS m_error_code
         FROM linkedin_prospects p
         LEFT JOIN linkedin_messages m ON m.id = (
           SELECT x.id FROM linkedin_messages x
           WHERE x.prospect_id = p.id AND x.direction = 'outbound' AND x.message_type = 'first_message' AND x.send_status <> 'superseded'
           ORDER BY x.version DESC, x.id DESC LIMIT 1
         )
         ${whereSql}
         ORDER BY p.created_at DESC, p.id DESC LIMIT @limit OFFSET @offset`
      )
      .all({ ...params, limit: query.limit, offset: query.offset }) as (ProspectRow & {
      m_id: number | null;
      m_version: number | null;
      m_status: string | null;
      m_sent_at: string | null;
      m_confirmed_at: string | null;
      m_error_code: string | null;
    })[];
    const items: ProspectListItem[] = rows.map((row) => ({
      ...rowToRecord(row),
      message:
        row.m_id === null
          ? null
          : {
              id: row.m_id,
              version: row.m_version ?? 1,
              status: (row.m_status ?? 'draft') as MessageSendStatus,
              sentAt: row.m_sent_at,
              confirmedAt: row.m_confirmed_at,
              errorCode: row.m_error_code
            }
    }));
    return { items, total };
  }

  /**
   * Prospects the scheduler may consider for drafting: status 'new', no
   * outbound first-message row at all. Oldest first so the queue is fair.
   */
  listNeedingDraft(limit: number): ProspectRecord[] {
    const rows = this.db
      .prepare(
        `SELECT p.* FROM linkedin_prospects p
         WHERE p.status = 'new' AND p.conversation_stage = 0 AND p.do_not_contact = 0 AND p.requires_review = 0
           AND NOT EXISTS (
             SELECT 1 FROM linkedin_messages m
             WHERE m.prospect_id = p.id AND m.direction = 'outbound' AND m.message_type = 'first_message'
           )
           AND NOT EXISTS (SELECT 1 FROM linkedin_messages h WHERE h.prospect_id = p.id AND ${recordedHistoryCondition('h')})
         ORDER BY p.created_at ASC, p.id ASC LIMIT ?`
      )
      .all(limit) as ProspectRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Prospects whose current first message is a sendable draft and who have
   * never entered the send path (no sending / sent / uncertain row). Oldest
   * draft first. Used by the scheduler and by the "eligible today" counter.
   */
  listSendable(limit: number): ProspectRecord[] {
    const rows = this.db.prepare(`${SENDABLE_SQL} ORDER BY m.created_at ASC, p.id ASC LIMIT ?`).all(limit) as ProspectRow[];
    return rows.map(rowToRecord);
  }

  countSendable(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS c FROM (${SENDABLE_SQL})`).get() as { c: number };
    return row.c;
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM linkedin_prospects').get() as { c: number }).c;
  }

  listIdsBySource(source: ProspectSource): number[] {
    return (this.db.prepare('SELECT id FROM linkedin_prospects WHERE source = ? ORDER BY id ASC').all(source) as { id: number }[]).map((r) => r.id);
  }
}

const SENDABLE_SQL = `
  SELECT p.* FROM linkedin_prospects p
  JOIN linkedin_messages m
    ON m.prospect_id = p.id AND m.direction = 'outbound' AND m.message_type = 'first_message' AND m.send_status = 'draft'
  WHERE p.status IN ('new','queued') AND p.conversation_stage = 0 AND p.do_not_contact = 0 AND p.requires_review = 0
    AND NOT EXISTS (
      SELECT 1 FROM linkedin_messages x
      WHERE x.prospect_id = p.id AND x.direction = 'outbound'
        AND x.send_status IN ('sending','sent','uncertain')
    )
    AND NOT EXISTS (SELECT 1 FROM linkedin_messages h WHERE h.prospect_id = p.id AND ${recordedHistoryCondition('h')})`;
