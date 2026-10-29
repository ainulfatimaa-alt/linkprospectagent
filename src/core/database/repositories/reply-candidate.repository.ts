import type { AppDatabase } from '../database';
import type { ReplyCandidate, ReplyCandidateStatus, ReplyDecisionMode, ReplyIntent } from '../../../shared/types/replies';

interface Row {
  id: number;
  prospect_id: number;
  conversation_id: number | null;
  connection_id: number | null;
  inbound_fingerprint: string;
  inbound_text: string;
  inbound_at: string | null;
  status: ReplyCandidateStatus;
  intent: string | null;
  decision_mode: string | null;
  draft_message_id: number | null;
  attempts: number;
  draft_attempts: number;
  status_reason: string | null;
  created_at: string;
  updated_at: string;
}

const TOUCH = `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

function toCandidate(row: Row): ReplyCandidate {
  return {
    id: row.id,
    prospectId: row.prospect_id,
    conversationId: row.conversation_id,
    connectionId: row.connection_id,
    inboundFingerprint: row.inbound_fingerprint,
    inboundText: row.inbound_text,
    inboundAt: row.inbound_at,
    status: row.status,
    intent: (row.intent as ReplyIntent | null) ?? null,
    decisionMode: (row.decision_mode as ReplyDecisionMode | null) ?? null,
    draftMessageId: row.draft_message_id,
    attempts: row.attempts,
    draftAttempts: row.draft_attempts,
    statusReason: row.status_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/**
 * Durable inbound -> reply linkage. The UNIQUE (prospect_id,
 * inbound_fingerprint) index means `ensure` is idempotent: the same inbound
 * message always resolves to the same row, however often a thread is re-read,
 * so an inbound can never collect a second automatic reply and a restart
 * cannot duplicate one.
 */
export class ReplyCandidateRepository {
  constructor(private readonly db: AppDatabase) {}

  /** Create the row for this inbound if it does not exist yet; never resurrects a terminal row. */
  ensure(input: { prospectId: number; conversationId: number | null; connectionId: number | null; inboundFingerprint: string; inboundText: string; inboundAt: string | null }): ReplyCandidate {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO linkedin_reply_candidates (prospect_id, conversation_id, connection_id, inbound_fingerprint, inbound_text, inbound_at)
         VALUES (@prospectId, @conversationId, @connectionId, @inboundFingerprint, @inboundText, @inboundAt)`
      )
      .run(input);
    return this.byFingerprint(input.prospectId, input.inboundFingerprint)!;
  }

  get(id: number): ReplyCandidate | null {
    const row = this.db.prepare('SELECT * FROM linkedin_reply_candidates WHERE id = ?').get(id) as Row | undefined;
    return row ? toCandidate(row) : null;
  }

  byFingerprint(prospectId: number, inboundFingerprint: string): ReplyCandidate | null {
    const row = this.db.prepare('SELECT * FROM linkedin_reply_candidates WHERE prospect_id = ? AND inbound_fingerprint = ?').get(prospectId, inboundFingerprint) as Row | undefined;
    return row ? toCandidate(row) : null;
  }

  /** The candidate whose draft is the given outbound message (REPLY sends), if any. */
  byDraftMessage(messageId: number): ReplyCandidate | null {
    const row = this.db.prepare('SELECT * FROM linkedin_reply_candidates WHERE draft_message_id = ? ORDER BY id DESC LIMIT 1').get(messageId) as Row | undefined;
    return row ? toCandidate(row) : null;
  }

  /** The live (not yet terminal) row for a prospect, if any. */
  liveForProspect(prospectId: number): ReplyCandidate | null {
    const row = this.db
      .prepare(`SELECT * FROM linkedin_reply_candidates WHERE prospect_id = ? AND status IN ('CANDIDATE','DRAFTED') ORDER BY id DESC LIMIT 1`)
      .get(prospectId) as Row | undefined;
    return row ? toCandidate(row) : null;
  }

  list(opts: { status?: ReplyCandidateStatus; limit?: number; offset?: number } = {}): { items: ReplyCandidate[]; total: number } {
    const where = opts.status ? 'WHERE status = @status' : '';
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM linkedin_reply_candidates ${where}`).get(opts.status ? { status: opts.status } : {}) as { n: number }).n;
    const rows = this.db
      .prepare(`SELECT * FROM linkedin_reply_candidates ${where} ORDER BY COALESCE(inbound_at, created_at) ASC, id ASC LIMIT @limit OFFSET @offset`)
      .all({ ...(opts.status ? { status: opts.status } : {}), limit: opts.limit ?? 100, offset: opts.offset ?? 0 }) as Row[];
    return { items: rows.map(toCandidate), total };
  }

  /** Oldest inbound first: the person who has waited longest is answered first. */
  listByStatus(status: ReplyCandidateStatus, limit: number): ReplyCandidate[] {
    return (
      this.db
        .prepare(`SELECT * FROM linkedin_reply_candidates WHERE status = ? ORDER BY COALESCE(inbound_at, created_at) ASC, id ASC LIMIT ?`)
        .all(status, limit) as Row[]
    ).map(toCandidate);
  }

  countByStatus(status: ReplyCandidateStatus): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM linkedin_reply_candidates WHERE status = ?').get(status) as { n: number }).n;
  }

  setStatus(id: number, status: ReplyCandidateStatus, reason: string | null): void {
    this.db.prepare(`UPDATE linkedin_reply_candidates SET status = @status, status_reason = @reason, ${TOUCH} WHERE id = @id`).run({ id, status, reason });
  }

  setClassification(id: number, intent: ReplyIntent, mode: ReplyDecisionMode): void {
    this.db.prepare(`UPDATE linkedin_reply_candidates SET intent = @intent, decision_mode = @mode, ${TOUCH} WHERE id = @id`).run({ id, intent, mode });
  }

  attachDraft(id: number, messageId: number): void {
    this.db
      .prepare(`UPDATE linkedin_reply_candidates SET draft_message_id = @messageId, status = 'DRAFTED', status_reason = NULL, draft_attempts = draft_attempts + 1, ${TOUCH} WHERE id = @id`)
      .run({ id, messageId });
  }

  recordDraftAttempt(id: number): void {
    this.db.prepare(`UPDATE linkedin_reply_candidates SET draft_attempts = draft_attempts + 1, ${TOUCH} WHERE id = @id`).run({ id });
  }

  incrementAttempts(id: number): void {
    this.db.prepare(`UPDATE linkedin_reply_candidates SET attempts = attempts + 1, ${TOUCH} WHERE id = @id`).run({ id });
  }

  /** True when this inbound already has a terminal outcome (sent, skipped, opted out, parked...). */
  isHandled(prospectId: number, inboundFingerprint: string): boolean {
    const row = this.byFingerprint(prospectId, inboundFingerprint);
    return row !== null && row.status !== 'CANDIDATE' && row.status !== 'DRAFTED';
  }

  stats(): { waiting: number; drafted: number; autoReplied: number; needsReview: number; optedOut: number } {
    const n = (status: ReplyCandidateStatus): number => this.countByStatus(status);
    return { waiting: n('CANDIDATE'), drafted: n('DRAFTED'), autoReplied: n('SENT'), needsReview: n('REQUIRES_REVIEW'), optedOut: n('OPTED_OUT') };
  }
}
