import type { AppDatabase } from '../database';
import {
  approvalCodeFor,
  type ApprovalChannel,
  type ApprovalDecisionStatus,
  type ApprovalDeliveryStatus,
  type ApprovalListQuery,
  type ApprovalRecord,
  type ApprovalState,
  type ApprovalStats,
  type SuggestionAttempt
} from '../../../shared/types/approvals';

interface Row {
  id: number;
  approval_code: string | null;
  status: ApprovalDecisionStatus;
  delivery_status: ApprovalDeliveryStatus | null;
  prospect_id: number | null;
  reply_candidate_id: number | null;
  conversation_id: number | null;
  draft_message_id: number | null;
  inbound_fingerprint: string | null;
  proposed_content: string;
  final_content: string | null;
  sent_message_id: number | null;
  channel: ApprovalChannel;
  decided_at: string | null;
  decided_by: string | null;
  decision_note: string | null;
  expires_at: string | null;
  delivery_code: string | null;
  delivery_message: string | null;
  delivered_at: string | null;
  last_attempt_at: string | null;
  whatsapp_notified_at: string | null;
  context_json: string | null;
  created_at: string;
  updated_at: string;
}

const TOUCH = `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

/** The single UI state of an approval: the delivery outcome once there is one, otherwise the decision. */
export function approvalState(status: ApprovalDecisionStatus, delivery: ApprovalDeliveryStatus | null): ApprovalState {
  if (delivery === 'sending') return 'SENDING';
  if (delivery === 'sent') return 'SENT';
  if (delivery === 'failed') return 'FAILED';
  if (delivery === 'uncertain') return 'UNCERTAIN';
  return status.toUpperCase() as ApprovalState;
}

/** SQL predicate for one UI state. */
function stateWhere(state: ApprovalState): string {
  switch (state) {
    case 'SENDING':
    case 'SENT':
    case 'FAILED':
    case 'UNCERTAIN':
      return `delivery_status = '${state.toLowerCase()}'`;
    default:
      return `delivery_status IS NULL AND status = '${state.toLowerCase()}'`;
  }
}

function suggestionAttemptOf(contextJson: string | null): SuggestionAttempt | null {
  if (!contextJson) return null;
  try {
    const ctx = JSON.parse(contextJson) as { suggestionAttempt?: SuggestionAttempt };
    return ctx.suggestionAttempt ?? null;
  } catch {
    return null;
  }
}

function toRecord(row: Row): ApprovalRecord {
  return {
    id: row.id,
    code: row.approval_code ?? approvalCodeFor(row.id),
    state: approvalState(row.status, row.delivery_status),
    status: row.status,
    deliveryStatus: row.delivery_status,
    prospectId: row.prospect_id,
    replyCandidateId: row.reply_candidate_id,
    conversationId: row.conversation_id,
    draftMessageId: row.draft_message_id,
    inboundFingerprint: row.inbound_fingerprint,
    proposedContent: row.proposed_content,
    finalContent: row.final_content,
    sentMessageId: row.sent_message_id,
    channel: row.channel,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    expiresAt: row.expires_at,
    deliveryCode: row.delivery_code,
    deliveryMessage: row.delivery_message,
    deliveredAt: row.delivered_at,
    lastAttemptAt: row.last_attempt_at,
    whatsappNotifiedAt: row.whatsapp_notified_at,
    suggestionAttempt: suggestionAttemptOf(row.context_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export interface NewReplyApproval {
  prospectId: number;
  replyCandidateId: number;
  conversationId: number | null;
  draftMessageId: number | null;
  inboundFingerprint: string;
  proposedContent: string;
  expiresAt: string;
}

/**
 * Persistence for reply approvals (`approval_requests`, migration 011).
 * Every transition is a conditional UPDATE on the expected current state, so
 * two actors (desktop + WhatsApp, or a double click) can never both decide or
 * both send the same approval: the second UPDATE changes nothing and the
 * caller learns it lost the race.
 */
export class ApprovalRepository {
  constructor(private readonly db: AppDatabase) {}

  create(input: NewReplyApproval): ApprovalRecord {
    return this.db.transaction(() => {
      const result = this.db
        .prepare(
          `INSERT INTO approval_requests
             (request_type, entity_type, entity_id, conversation_id, proposed_content, status, channel,
              prospect_id, reply_candidate_id, draft_message_id, inbound_fingerprint, expires_at)
           VALUES ('linkedin_reply', 'reply_candidate', @entityId, @conversationId, @proposedContent, 'pending', 'desktop',
              @prospectId, @replyCandidateId, @draftMessageId, @inboundFingerprint, @expiresAt)`
        )
        .run({ ...input, entityId: String(input.replyCandidateId) });
      const id = Number(result.lastInsertRowid);
      this.db.prepare('UPDATE approval_requests SET approval_code = ? WHERE id = ?').run(approvalCodeFor(id), id);
      return this.get(id)!;
    })();
  }

  /**
   * Remember a failed suggestion attempt on a still-pending approval (in the
   * existing context_json column; no schema change). Decided approvals are
   * never touched.
   */
  recordSuggestionAttempt(id: number, attempt: SuggestionAttempt): boolean {
    return (
      this.db
        .prepare(`UPDATE approval_requests SET context_json = json_set(COALESCE(context_json, '{}'), '$.suggestionAttempt', json(@attempt)), ${TOUCH} WHERE id = @id AND status = 'pending' AND delivery_status IS NULL`)
        .run({ id, attempt: JSON.stringify(attempt) }).changes === 1
    );
  }

  get(id: number): ApprovalRecord | null {
    const row = this.db.prepare(`SELECT * FROM approval_requests WHERE id = ? AND request_type = 'linkedin_reply'`).get(id) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  getByCode(code: string): ApprovalRecord | null {
    const row = this.db.prepare(`SELECT * FROM approval_requests WHERE approval_code = ? AND request_type = 'linkedin_reply'`).get(code.trim().toUpperCase()) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  forCandidate(candidateId: number): ApprovalRecord[] {
    return (this.db.prepare(`SELECT * FROM approval_requests WHERE reply_candidate_id = ? ORDER BY id ASC`).all(candidateId) as Row[]).map(toRecord);
  }

  list(query: ApprovalListQuery = {}): { items: ApprovalRecord[]; total: number } {
    const where = [`request_type = 'linkedin_reply'`];
    if (query.states && query.states.length) where.push(`(${query.states.map((s) => `(${stateWhere(s)})`).join(' OR ')})`);
    const sql = `FROM approval_requests WHERE ${where.join(' AND ')}`;
    const total = (this.db.prepare(`SELECT COUNT(*) AS c ${sql}`).get() as { c: number }).c;
    const rows = this.db
      .prepare(`SELECT * ${sql} ORDER BY CASE WHEN status = 'pending' AND delivery_status IS NULL THEN 0 ELSE 1 END, id DESC LIMIT ? OFFSET ?`)
      .all(query.limit ?? 100, query.offset ?? 0) as Row[];
    return { items: rows.map(toRecord), total };
  }

  listByState(state: ApprovalState, limit = 500): ApprovalRecord[] {
    return (this.db.prepare(`SELECT * FROM approval_requests WHERE request_type = 'linkedin_reply' AND ${stateWhere(state)} ORDER BY id ASC LIMIT ?`).all(limit) as Row[]).map(toRecord);
  }

  /**
   * Record a decision, only if the approval is still in `from` and not yet
   * attempted. Returns false when another decision or a send got there first.
   */
  decide(id: number, from: ApprovalDecisionStatus[], to: ApprovalDecisionStatus, fields: { decidedBy: string | null; channel: ApprovalChannel; note?: string | null; finalContent?: string | null; sentMessageId?: number | null; at: string }): boolean {
    const result = this.db
      .prepare(
        `UPDATE approval_requests
         SET status = @to, decided_at = @at, decided_by = @decidedBy, channel = @channel, decision_note = @note,
             final_content = COALESCE(@finalContent, final_content), sent_message_id = COALESCE(@sentMessageId, sent_message_id), ${TOUCH}
         WHERE id = @id AND delivery_status IS NULL AND status IN (${from.map((s) => `'${s}'`).join(',')})`
      )
      .run({ id, to, at: fields.at, decidedBy: fields.decidedBy, channel: fields.channel, note: fields.note ?? null, finalContent: fields.finalContent ?? null, sentMessageId: fields.sentMessageId ?? null });
    return result.changes === 1;
  }

  /** Close a pending (or approved-but-unsent) approval without a human decision (superseded, conversation moved on, expired). */
  close(id: number, to: 'cancelled' | 'expired', note: string): boolean {
    const result = this.db
      .prepare(`UPDATE approval_requests SET status = @to, decision_note = @note, ${TOUCH} WHERE id = @id AND delivery_status IS NULL AND status IN ('pending','approved','edited')`)
      .run({ id, to, note });
    return result.changes === 1;
  }

  /**
   * Claim an approved approval for ONE send attempt: delivery NULL -> 'sending'.
   * Only one caller can ever win this UPDATE; that is the idempotency guarantee.
   */
  claimForSending(id: number, at: string): boolean {
    const result = this.db
      .prepare(`UPDATE approval_requests SET delivery_status = 'sending', last_attempt_at = @at, ${TOUCH} WHERE id = @id AND delivery_status IS NULL AND status IN ('approved','edited')`)
      .run({ id, at });
    return result.changes === 1;
  }

  /** Give back a claim when nothing reached LinkedIn (transient block): the approval waits for the next send slot. */
  releaseClaim(id: number, code: string, message: string): void {
    this.db
      .prepare(`UPDATE approval_requests SET delivery_status = NULL, delivery_code = @code, delivery_message = @message, ${TOUCH} WHERE id = @id AND delivery_status = 'sending'`)
      .run({ id, code, message });
  }

  setDelivery(id: number, status: ApprovalDeliveryStatus, fields: { code: string | null; message: string | null; deliveredAt?: string | null }): void {
    this.db
      .prepare(
        `UPDATE approval_requests SET delivery_status = @status, delivery_code = @code, delivery_message = @message,
           delivered_at = COALESCE(@deliveredAt, delivered_at), ${TOUCH} WHERE id = @id`
      )
      .run({ id, status, code: fields.code, message: fields.message, deliveredAt: fields.deliveredAt ?? null });
  }

  /** Operator retry of a cleanly FAILED send (nothing reached LinkedIn): back to "waiting for a send slot". */
  resetFailed(id: number): boolean {
    return this.db.prepare(`UPDATE approval_requests SET delivery_status = NULL, ${TOUCH} WHERE id = ? AND delivery_status = 'failed' AND status IN ('approved','edited')`).run(id).changes === 1;
  }

  markNotified(id: number, at: string): void {
    this.db.prepare(`UPDATE approval_requests SET whatsapp_notified_at = ?, ${TOUCH} WHERE id = ?`).run(at, id);
  }

  listUnnotifiedPending(limit = 20): ApprovalRecord[] {
    return (
      this.db
        .prepare(`SELECT * FROM approval_requests WHERE request_type = 'linkedin_reply' AND status = 'pending' AND delivery_status IS NULL AND whatsapp_notified_at IS NULL ORDER BY id ASC LIMIT ?`)
        .all(limit) as Row[]
    ).map(toRecord);
  }

  stats(): Omit<ApprovalStats, 'sentToday'> {
    const count = (where: string): number => (this.db.prepare(`SELECT COUNT(*) AS c FROM approval_requests WHERE request_type = 'linkedin_reply' AND ${where}`).get() as { c: number }).c;
    return {
      pending: count(stateWhere('PENDING')),
      queued: count(`delivery_status IS NULL AND status IN ('approved','edited')`),
      failed: count(stateWhere('FAILED')),
      uncertain: count(stateWhere('UNCERTAIN'))
    };
  }

  /** Delivery instants of replies sent since `sinceIso` (the caller buckets them by business day). */
  deliveredSince(sinceIso: string): string[] {
    return (this.db.prepare(`SELECT delivered_at FROM approval_requests WHERE delivery_status = 'sent' AND delivered_at >= ?`).all(sinceIso) as { delivered_at: string }[]).map((r) => r.delivered_at);
  }
}
