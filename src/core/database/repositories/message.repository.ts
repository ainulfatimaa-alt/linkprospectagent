import type { AppDatabase } from '../database';
import type {
  DraftGenerationMeta,
  MessageApproach,
  MessageDirection,
  MessageRecord,
  MessageSendStatus,
  MessageType
} from '../../../shared/types/outreach';

interface MessageRow {
  id: number;
  prospect_id: number | null;
  conversation_id: number | null;
  direction: string;
  message_type: string;
  stage: number;
  body: string;
  opener_style: string | null;
  approach: string | null;
  reasoning_summary: string | null;
  generation_json: string | null;
  version: number;
  send_fingerprint: string | null;
  send_status: string;
  sent_business_date: string | null;
  submitted_at: string | null;
  sent_at: string | null;
  confirmed_at: string | null;
  generated_by_ai: number;
  error_code: string | null;
  error_summary: string | null;
  created_at: string;
  updated_at: string;
}

function parseGeneration(json: string | null): DraftGenerationMeta | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as DraftGenerationMeta) : null;
  } catch {
    return null;
  }
}

function rowToRecord(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    prospectId: row.prospect_id ?? 0,
    conversationId: row.conversation_id,
    direction: row.direction as MessageDirection,
    messageType: row.message_type as MessageType,
    stage: row.stage,
    messageText: row.body,
    openerStyle: row.opener_style,
    approach: (row.approach as MessageApproach | null) ?? null,
    reasoningSummary: row.reasoning_summary,
    generation: parseGeneration(row.generation_json),
    version: row.version,
    sendFingerprint: row.send_fingerprint,
    status: row.send_status as MessageSendStatus,
    generatedByAi: row.generated_by_ai === 1,
    sentBusinessDate: row.sent_business_date,
    submittedAt: row.submitted_at,
    sentAt: row.sent_at,
    confirmedAt: row.confirmed_at,
    errorCode: row.error_code,
    errorMessage: row.error_summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export interface NewDraft {
  prospectId: number;
  conversationId: number | null;
  stage: number;
  messageText: string;
  openerStyle: string;
  approach: MessageApproach;
  reasoningSummary: string;
  generation: DraftGenerationMeta;
  sendFingerprint: string;
  generatedByAi: boolean;
}

const TOUCH = `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const FIRST_OUTBOUND = `direction = 'outbound' AND message_type = 'first_message'`;

/**
 * Outbound first-message rows. Every generation is a new row with an
 * incremented version; the previous "current" row is marked superseded so
 * the full draft history is preserved. Once a row has entered the send path
 * (sending / sent / uncertain) it is never rewritten - only its status,
 * timestamps and error fields change.
 */
export class MessageRepository {
  constructor(private readonly db: AppDatabase) {}

  get(id: number): MessageRecord | null {
    const row = this.db.prepare('SELECT * FROM linkedin_messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** The live first-message row for the prospect (anything not superseded), newest version first. */
  currentFirstMessage(prospectId: number): MessageRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM linkedin_messages
         WHERE prospect_id = ? AND ${FIRST_OUTBOUND} AND send_status <> 'superseded'
         ORDER BY version DESC, id DESC LIMIT 1`
      )
      .get(prospectId) as MessageRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  listVersions(prospectId: number): MessageRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM linkedin_messages WHERE prospect_id = ? AND ${FIRST_OUTBOUND} ORDER BY version DESC, id DESC`)
      .all(prospectId) as MessageRow[];
    return rows.map(rowToRecord);
  }

  /** Insert a new draft version, superseding any previous draft/failed row in one transaction. */
  insertDraft(draft: NewDraft): MessageRecord {
    const run = this.db.transaction((d: NewDraft): number => {
      // Only rows that never entered the send path can be superseded. Callers check sendability first.
      this.db
        .prepare(
          `UPDATE linkedin_messages SET send_status = 'superseded', ${TOUCH}
           WHERE prospect_id = @prospectId AND ${FIRST_OUTBOUND} AND send_status IN ('draft','failed')`
        )
        .run({ prospectId: d.prospectId });
      const versionRow = this.db
        .prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM linkedin_messages WHERE prospect_id = ? AND ${FIRST_OUTBOUND}`)
        .get(d.prospectId) as { v: number };
      const result = this.db
        .prepare(
          `INSERT INTO linkedin_messages
             (prospect_id, conversation_id, direction, message_type, stage, body, opener_style, approach, reasoning_summary,
              generation_json, version, send_fingerprint, send_status, generated_by_ai)
           VALUES
             (@prospect_id, @conversation_id, 'outbound', 'first_message', @stage, @body, @opener_style, @approach, @reasoning_summary,
              @generation_json, @version, @send_fingerprint, 'draft', @generated_by_ai)`
        )
        .run({
          prospect_id: d.prospectId,
          conversation_id: d.conversationId,
          stage: d.stage,
          body: d.messageText,
          opener_style: d.openerStyle,
          approach: d.approach,
          reasoning_summary: d.reasoningSummary,
          generation_json: JSON.stringify(d.generation),
          version: versionRow.v + 1,
          send_fingerprint: d.sendFingerprint,
          generated_by_ai: d.generatedByAi ? 1 : 0
        });
      return Number(result.lastInsertRowid);
    });
    const id = run(draft);
    const created = this.get(id);
    if (!created) throw new Error('Message row missing after insert');
    return created;
  }

  /** Transition draft/failed -> sending. Returns false if the row was not in a sendable state (lost a race). */
  markSending(id: number): boolean {
    const result = this.db
      .prepare(
        `UPDATE linkedin_messages
         SET send_status = 'sending', error_code = NULL, error_summary = NULL, submitted_at = NULL, ${TOUCH}
         WHERE id = @id AND send_status IN ('draft','failed')`
      )
      .run({ id });
    return result.changes === 1;
  }

  markSubmitted(id: number, submittedAt: string): void {
    this.db.prepare(`UPDATE linkedin_messages SET submitted_at = @submittedAt, ${TOUCH} WHERE id = @id`).run({ id, submittedAt });
  }

  markSent(id: number, input: { sentAt: string; confirmedAt: string; businessDate: string }): void {
    this.db
      .prepare(
        `UPDATE linkedin_messages
         SET send_status = 'sent', sent_at = @sentAt, confirmed_at = @confirmedAt, sent_business_date = @businessDate,
             submitted_at = COALESCE(submitted_at, @sentAt), error_code = NULL, error_summary = NULL, ${TOUCH}
         WHERE id = @id`
      )
      .run({ id, ...input });
  }

  markFailed(id: number, code: string, summary: string): void {
    this.db
      .prepare(`UPDATE linkedin_messages SET send_status = 'failed', error_code = @code, error_summary = @summary, ${TOUCH} WHERE id = @id`)
      .run({ id, code, summary });
  }

  markUncertain(id: number, code: string, summary: string, submittedAt: string): void {
    this.db
      .prepare(
        `UPDATE linkedin_messages
         SET send_status = 'uncertain', error_code = @code, error_summary = @summary,
             submitted_at = COALESCE(submitted_at, @submittedAt), sent_at = COALESCE(sent_at, @submittedAt), ${TOUCH}
         WHERE id = @id`
      )
      .run({ id, code, summary, submittedAt });
  }

  /** A pre-send block or a provider BLOCKED result: return to draft and remember why. */
  markBlocked(id: number, code: string, summary: string): void {
    this.db
      .prepare(
        `UPDATE linkedin_messages
         SET send_status = CASE WHEN send_status = 'sending' THEN 'draft' ELSE send_status END,
             error_code = @code, error_summary = @summary, ${TOUCH}
         WHERE id = @id`
      )
      .run({ id, code, summary });
  }

  /** Any row (other than `excludeId`) that already entered the send path with the same fingerprint. */
  findSentWithFingerprint(fingerprint: string, excludeId: number | null): MessageRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM linkedin_messages
         WHERE send_fingerprint = @fingerprint AND send_status IN ('sending','sent','uncertain')
           AND (@excludeId IS NULL OR id <> @excludeId)
         LIMIT 1`
      )
      .get({ fingerprint, excludeId }) as MessageRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  hasConfirmedFirstMessage(prospectId: number): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM linkedin_messages WHERE prospect_id = ? AND ${FIRST_OUTBOUND} AND send_status = 'sent' LIMIT 1`)
      .get(prospectId);
    return Boolean(row);
  }

  hasUncertainFirstMessage(prospectId: number): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM linkedin_messages WHERE prospect_id = ? AND ${FIRST_OUTBOUND} AND send_status = 'uncertain' LIMIT 1`)
      .get(prospectId);
    return Boolean(row);
  }

  hasSendingFirstMessage(prospectId: number): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS x FROM linkedin_messages WHERE prospect_id = ? AND ${FIRST_OUTBOUND} AND send_status = 'sending' LIMIT 1`)
      .get(prospectId);
    return Boolean(row);
  }

  /** Rows left in 'sending' by a crash are unknowable: mark them uncertain at startup. */
  listStuckSending(): MessageRecord[] {
    const rows = this.db.prepare(`SELECT * FROM linkedin_messages WHERE send_status = 'sending'`).all() as MessageRow[];
    return rows.map(rowToRecord);
  }
}
