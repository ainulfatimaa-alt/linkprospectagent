import type { AppDatabase } from '../database';
import type {
  DraftGenerationMeta,
  MessageApproach,
  MessageDirection,
  MessageRecord,
  MessageSendStatus,
  MessageTiming,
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
  followup_style: string | null;
  candidate_id: number | null;
  imported: number;
  history_fingerprint: string | null;
  reasoning_summary: string | null;
  generation_json: string | null;
  version: number;
  send_fingerprint: string | null;
  send_status: string;
  sent_business_date: string | null;
  submitted_at: string | null;
  sent_at: string | null;
  timing_json: string | null;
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

function parseTiming(json: string | null): MessageTiming | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as MessageTiming) : null;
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
    followupStyle: row.followup_style,
    candidateId: row.candidate_id,
    imported: row.imported === 1,
    reasoningSummary: row.reasoning_summary,
    generation: parseGeneration(row.generation_json),
    version: row.version,
    sendFingerprint: row.send_fingerprint,
    status: row.send_status as MessageSendStatus,
    generatedByAi: row.generated_by_ai === 1,
    sentBusinessDate: row.sent_business_date,
    submittedAt: row.submitted_at,
    sentAt: row.sent_at,
    timing: parseTiming(row.timing_json),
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
 * SQL condition (on a linkedin_messages alias) for a row that proves earlier conversation history with the
 * prospect: any inbound message, any imported history row (with or without a timestamp), or any confirmed sent
 * outbound message. Drafts, rejected, superseded and cleanly failed rows are not history; rows still in the send
 * path ('sending' / 'uncertain') keep their own, more specific guards (SEND_IN_PROGRESS, UNCERTAIN_PENDING_REVIEW).
 */
export function recordedHistoryCondition(alias: string): string {
  return `(${alias}.direction = 'inbound' OR ${alias}.imported = 1 OR (${alias}.direction = 'outbound' AND ${alias}.send_status = 'sent'))`;
}
const FOLLOWUP_OUTBOUND = `direction = 'outbound' AND message_type = 'followup'`;

export interface NewFollowUpDraft {
  prospectId: number;
  conversationId: number | null;
  candidateId: number;
  /** Stage this message would reach when confirmed (prior confirmed outbound + 1). */
  stage: number;
  messageText: string;
  followupStyle: string;
  reasoningSummary: string;
  generation: DraftGenerationMeta;
  sendFingerprint: string;
}

/** A drafted automatic reply. Linkage to the inbound lives on the reply candidate (draft_message_id). */
export interface NewReplyDraft {
  prospectId: number;
  conversationId: number | null;
  /** Stage this message would reach when confirmed. */
  stage: number;
  messageText: string;
  reasoningSummary: string;
  generation: DraftGenerationMeta;
  sendFingerprint: string;
  /** False for text written by the operator (approval EDIT). Defaults to true. */
  generatedByAi?: boolean;
}

export interface ImportedHistoryMessage {
  prospectId: number;
  conversationId: number | null;
  direction: MessageDirection;
  messageType: MessageType;
  stage: number;
  text: string;
  sentAt: string | null;
  sentBusinessDate: string | null;
  /** Raw LinkedIn date/time text + display timezone behind `sentAt`, for traceability. */
  timing?: MessageTiming | null;
  historyFingerprint: string;
}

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

  // ---------------------------------------------------------------------------
  // Follow-ups (Phase 3.5)
  // ---------------------------------------------------------------------------

  /** Insert a new follow-up draft version for a candidate, superseding that candidate's previous draft/failed row. */
  insertFollowUpDraft(draft: NewFollowUpDraft): MessageRecord {
    const run = this.db.transaction((d: NewFollowUpDraft): number => {
      this.db
        .prepare(`UPDATE linkedin_messages SET send_status = 'superseded', ${TOUCH} WHERE candidate_id = @candidateId AND send_status IN ('draft','failed')`)
        .run({ candidateId: d.candidateId });
      const versionRow = this.db
        .prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM linkedin_messages WHERE candidate_id = ?`)
        .get(d.candidateId) as { v: number };
      const result = this.db
        .prepare(
          `INSERT INTO linkedin_messages
             (prospect_id, conversation_id, candidate_id, direction, message_type, stage, body, followup_style, reasoning_summary,
              generation_json, version, send_fingerprint, send_status, generated_by_ai)
           VALUES
             (@prospect_id, @conversation_id, @candidate_id, 'outbound', 'followup', @stage, @body, @followup_style, @reasoning_summary,
              @generation_json, @version, @send_fingerprint, 'draft', 1)`
        )
        .run({
          prospect_id: d.prospectId,
          conversation_id: d.conversationId,
          candidate_id: d.candidateId,
          stage: d.stage,
          body: d.messageText,
          followup_style: d.followupStyle,
          reasoning_summary: d.reasoningSummary,
          generation_json: JSON.stringify(d.generation),
          version: versionRow.v + 1,
          send_fingerprint: d.sendFingerprint
        });
      return Number(result.lastInsertRowid);
    });
    const id = run(draft);
    const created = this.get(id);
    if (!created) throw new Error('Message row missing after insert');
    return created;
  }

  /**
   * Insert a drafted automatic reply (message_type 'reply'). The caller
   * supersedes any previous draft for the same inbound first, so an inbound
   * never has two live reply drafts.
   */
  insertReplyDraft(draft: NewReplyDraft): MessageRecord {
    const result = this.db
      .prepare(
        `INSERT INTO linkedin_messages
           (prospect_id, conversation_id, direction, message_type, stage, body, reasoning_summary,
            generation_json, version, send_fingerprint, send_status, generated_by_ai)
         VALUES
           (@prospect_id, @conversation_id, 'outbound', 'reply', @stage, @body, @reasoning_summary,
            @generation_json, 1, @send_fingerprint, 'draft', @generated_by_ai)`
      )
      .run({
        prospect_id: draft.prospectId,
        conversation_id: draft.conversationId,
        stage: draft.stage,
        body: draft.messageText,
        reasoning_summary: draft.reasoningSummary,
        generation_json: JSON.stringify(draft.generation),
        send_fingerprint: draft.sendFingerprint,
        generated_by_ai: draft.generatedByAi === false ? 0 : 1
      });
    const created = this.get(Number(result.lastInsertRowid));
    if (!created) throw new Error('Message row missing after insert');
    return created;
  }

  /** The live (non-superseded) follow-up row for a candidate. */
  currentFollowUpDraft(candidateId: number): MessageRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM linkedin_messages WHERE candidate_id = ? AND ${FOLLOWUP_OUTBOUND} AND send_status <> 'superseded' ORDER BY version DESC, id DESC LIMIT 1`)
      .get(candidateId) as MessageRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  listFollowUpVersions(candidateId: number): MessageRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM linkedin_messages WHERE candidate_id = ? AND ${FOLLOWUP_OUTBOUND} ORDER BY version DESC, id DESC`)
      .all(candidateId) as MessageRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Store a message discovered on LinkedIn (sent or received outside the
   * app). Idempotent via the history fingerprint. Never overwrites an
   * existing row.
   */
  insertImportedHistory(m: ImportedHistoryMessage): MessageRecord | null {
    const existing = this.db.prepare('SELECT id FROM linkedin_messages WHERE history_fingerprint = ?').get(m.historyFingerprint) as { id: number } | undefined;
    if (existing) return null;
    const status = m.direction === 'inbound' ? 'received' : 'sent';
    const result = this.db
      .prepare(
        `INSERT INTO linkedin_messages
           (prospect_id, conversation_id, direction, message_type, stage, body, version, send_status, sent_business_date,
            sent_at, timing_json, confirmed_at, generated_by_ai, imported, history_fingerprint)
         VALUES
           (@prospect_id, @conversation_id, @direction, @message_type, @stage, @body, 1, @status, @sent_business_date,
            @sent_at, @timing_json, @confirmed_at, 0, 1, @history_fingerprint)`
      )
      .run({
        prospect_id: m.prospectId,
        conversation_id: m.conversationId,
        direction: m.direction,
        message_type: m.messageType,
        stage: m.stage,
        body: m.text,
        status,
        sent_business_date: m.sentBusinessDate,
        sent_at: m.sentAt,
        timing_json: m.timing ? JSON.stringify(m.timing) : null,
        confirmed_at: m.direction === 'outbound' ? m.sentAt : null,
        history_fingerprint: m.historyFingerprint
      });
    return this.get(Number(result.lastInsertRowid));
  }

  historyFingerprintExists(fingerprint: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 AS x FROM linkedin_messages WHERE history_fingerprint = ? LIMIT 1').get(fingerprint));
  }

  /**
   * Bodies of the outbound messages the APP itself put into this conversation
   * (not imported; confirmed or uncertain). A thread read shows those same
   * messages again, and their rows carry no history fingerprint, so the import
   * step uses this to avoid recording a second copy of each one.
   */
  appOutboundBodies(prospectId: number): string[] {
    const rows = this.db
      .prepare(`SELECT body FROM linkedin_messages WHERE prospect_id = ? AND direction = 'outbound' AND imported = 0 AND send_status IN ('sent','uncertain') ORDER BY id ASC`)
      .all(prospectId) as { body: string }[];
    return rows.map((r) => r.body);
  }

  /** Whole conversation (inbound + outbound, confirmed/received only), oldest first. */
  listHistory(prospectId: number): MessageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM linkedin_messages
         WHERE prospect_id = ? AND send_status IN ('sent','received','uncertain')
         ORDER BY COALESCE(sent_at, created_at) ASC, id ASC`
      )
      .all(prospectId) as MessageRow[];
    return rows.map(rowToRecord);
  }

  /** Confirmed outbound messages for the prospect (any type) - the basis of the conversation stage. */
  countConfirmedOutbound(prospectId: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_messages WHERE prospect_id = ? AND direction = 'outbound' AND send_status = 'sent'`).get(prospectId) as { c: number }).c;
  }

  /**
   * Time of the latest outbound message known to have been delivered: direction outbound, send_status 'sent'
   * (app-sent and confirmed, or imported from a LinkedIn thread), with a real sent_at. Draft / failed / uncertain /
   * rejected / superseded rows are never evidence of delivery, and a row without sent_at never contributes a time
   * (no created_at fallback - that would invent one). Null when nothing qualifies.
   */
  latestConfirmedOutboundSentAt(prospectId: number): string | null {
    const row = this.db
      .prepare(`SELECT MAX(sent_at) AS t FROM linkedin_messages WHERE prospect_id = ? AND direction = 'outbound' AND send_status = 'sent' AND sent_at IS NOT NULL`)
      .get(prospectId) as { t: string | null } | undefined;
    return row?.t ?? null;
  }

  lastConfirmedOutbound(prospectId: number): MessageRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM linkedin_messages WHERE prospect_id = ? AND direction = 'outbound' AND send_status = 'sent' ORDER BY COALESCE(sent_at, created_at) DESC, id DESC LIMIT 1`)
      .get(prospectId) as MessageRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  lastInbound(prospectId: number): MessageRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM linkedin_messages WHERE prospect_id = ? AND direction = 'inbound' ORDER BY COALESCE(sent_at, created_at) DESC, id DESC LIMIT 1`)
      .get(prospectId) as MessageRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /**
   * Genuine inbound messages recorded for this prospect: imported history and
   * app-observed rows alike, whatever their status, with or without a
   * timestamp (thread reads triggered from the send path import inbound rows
   * without one). This is the authoritative "has the contact ever replied?"
   * signal; connection/conversation `last_inbound_at` columns are NOT (they
   * stay null for untimed imports).
   */
  /** Messages proving earlier history with the prospect (see recordedHistoryCondition). A FIRST_MESSAGE requires zero. */
  countRecordedHistory(prospectId: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_messages h WHERE h.prospect_id = ? AND ${recordedHistoryCondition('h')}`).get(prospectId) as { c: number }).c;
  }

  countInbound(prospectId: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_messages WHERE prospect_id = ? AND direction = 'inbound'`).get(prospectId) as { c: number }).c;
  }

  /** Any outbound row (first message or follow-up) currently in the send path for this prospect. */
  hasOutboundInSendPath(prospectId: number): boolean {
    return Boolean(
      this.db.prepare(`SELECT 1 AS x FROM linkedin_messages WHERE prospect_id = ? AND direction = 'outbound' AND send_status IN ('sending','uncertain') LIMIT 1`).get(prospectId)
    );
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

  /**
   * Withdraw a draft that never entered the send path. The row is kept
   * (audit) with the reason in error_code/error_summary; a rejected row is
   * never sendable and is never superseded back into a draft.
   */
  rejectDraft(id: number, code: string, summary: string): boolean {
    const result = this.db
      .prepare(`UPDATE linkedin_messages SET send_status = 'rejected', error_code = @code, error_summary = @summary, ${TOUCH} WHERE id = @id AND send_status IN ('draft','failed')`)
      .run({ id, code, summary: summary.slice(0, 500) });
    return result.changes === 1;
  }

  /** A draft that must never be sent (the conversation moved on after it was generated). Only a draft/failed row can be superseded. */
  markSuperseded(id: number): void {
    this.db.prepare(`UPDATE linkedin_messages SET send_status = 'superseded', ${TOUCH} WHERE id = @id AND send_status IN ('draft','failed')`).run({ id });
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
