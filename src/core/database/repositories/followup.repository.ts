import type { AppDatabase } from '../database';
import type { FollowUpCandidate, FollowUpListResult, FollowUpStatus, FollowUpType } from '../../../shared/types/connections';

interface CandidateRow {
  id: number;
  prospect_id: number;
  connection_id: number | null;
  conversation_id: number | null;
  stage: number;
  prior_message_summary: string;
  last_outbound_text: string | null;
  last_outbound_at: string | null;
  last_inbound_text: string | null;
  last_inbound_at: string | null;
  followup_type: string;
  status: string;
  eligible_at: string | null;
  draft_message_id: number | null;
  attempts: number;
  status_reason: string | null;
  created_at: string;
  updated_at: string;
}

function rowToRecord(row: CandidateRow): FollowUpCandidate {
  return {
    id: row.id,
    prospectId: row.prospect_id,
    connectionId: row.connection_id,
    conversationId: row.conversation_id,
    stage: row.stage,
    priorMessageSummary: row.prior_message_summary,
    lastOutboundText: row.last_outbound_text,
    lastOutboundAt: row.last_outbound_at,
    lastInboundText: row.last_inbound_text,
    lastInboundAt: row.last_inbound_at,
    followupType: row.followup_type as FollowUpType,
    status: row.status as FollowUpStatus,
    eligibleAt: row.eligible_at,
    draftMessageId: row.draft_message_id,
    attempts: row.attempts,
    statusReason: row.status_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export interface NewCandidate {
  prospectId: number;
  connectionId: number | null;
  conversationId: number | null;
  stage: number;
  priorMessageSummary: string;
  lastOutboundText: string | null;
  lastOutboundAt: string | null;
  lastInboundText: string | null;
  lastInboundAt: string | null;
  followupType: FollowUpType;
  status: FollowUpStatus;
  eligibleAt: string | null;
  statusReason: string | null;
}

const LIVE = `('CANDIDATE','NOT_YET_ELIGIBLE','DRAFTED','REQUIRES_REVIEW')`;
const TOUCH = `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

export class FollowUpRepository {
  constructor(private readonly db: AppDatabase) {}

  get(id: number): FollowUpCandidate | null {
    const row = this.db.prepare('SELECT * FROM linkedin_followup_candidates WHERE id = ?').get(id) as CandidateRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** The unfinished candidate for a prospect, if any (unique per prospect + stage). */
  liveForProspect(prospectId: number): FollowUpCandidate | null {
    const row = this.db
      .prepare(`SELECT * FROM linkedin_followup_candidates WHERE prospect_id = ? AND status IN ${LIVE} ORDER BY stage DESC, id DESC LIMIT 1`)
      .get(prospectId) as CandidateRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** Every candidate row of a prospect, oldest first. */
  listForProspect(prospectId: number): FollowUpCandidate[] {
    const rows = this.db.prepare(`SELECT * FROM linkedin_followup_candidates WHERE prospect_id = ? ORDER BY id ASC`).all(prospectId) as CandidateRow[];
    return rows.map(rowToRecord);
  }

  /** The newest candidate row of any status for this prospect + conversation stage. */
  latestForProspectStage(prospectId: number, stage: number): FollowUpCandidate | null {
    const row = this.db.prepare(`SELECT * FROM linkedin_followup_candidates WHERE prospect_id = ? AND stage = ? ORDER BY id DESC LIMIT 1`).get(prospectId, stage) as CandidateRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** Follow-ups already confirmed for this prospect (counts toward followUpMaximumAttempts). */
  sentCount(prospectId: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_followup_candidates WHERE prospect_id = ? AND status = 'SENT'`).get(prospectId) as { c: number }).c;
  }

  hasUncertain(prospectId: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 AS x FROM linkedin_followup_candidates WHERE prospect_id = ? AND status = 'UNCERTAIN' LIMIT 1`).get(prospectId));
  }

  insert(c: NewCandidate): FollowUpCandidate {
    const result = this.db
      .prepare(
        `INSERT INTO linkedin_followup_candidates
           (prospect_id, connection_id, conversation_id, stage, prior_message_summary, last_outbound_text, last_outbound_at,
            last_inbound_text, last_inbound_at, followup_type, status, eligible_at, status_reason)
         VALUES
           (@prospectId, @connectionId, @conversationId, @stage, @priorMessageSummary, @lastOutboundText, @lastOutboundAt,
            @lastInboundText, @lastInboundAt, @followupType, @status, @eligibleAt, @statusReason)`
      )
      .run(c);
    const created = this.get(Number(result.lastInsertRowid));
    if (!created) throw new Error('Follow-up candidate row missing after insert');
    return created;
  }

  setStatus(id: number, status: FollowUpStatus, reason: string | null): void {
    this.db.prepare(`UPDATE linkedin_followup_candidates SET status = @status, status_reason = @reason, ${TOUCH} WHERE id = @id`).run({ id, status, reason });
  }

  setEligibleAt(id: number, eligibleAt: string | null): void {
    this.db.prepare(`UPDATE linkedin_followup_candidates SET eligible_at = @eligibleAt, ${TOUCH} WHERE id = @id`).run({ id, eligibleAt });
  }

  setDraft(id: number, draftMessageId: number): void {
    this.db
      .prepare(`UPDATE linkedin_followup_candidates SET draft_message_id = @draftMessageId, status = 'DRAFTED', status_reason = NULL, ${TOUCH} WHERE id = @id`)
      .run({ id, draftMessageId });
  }

  incrementAttempts(id: number): void {
    this.db.prepare(`UPDATE linkedin_followup_candidates SET attempts = attempts + 1, ${TOUCH} WHERE id = @id`).run({ id });
  }

  list(query: { limit: number; offset: number; status?: FollowUpStatus }): FollowUpListResult {
    const where = query.status ? 'WHERE c.status = @status' : '';
    const params: Record<string, unknown> = { status: query.status ?? null, limit: query.limit, offset: query.offset };
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_followup_candidates c ${where}`).get(params) as { c: number }).c;
    const rows = this.db
      .prepare(
        `SELECT c.*, p.full_name AS prospect_name, p.linkedin_url AS prospect_url
         FROM linkedin_followup_candidates c JOIN linkedin_prospects p ON p.id = c.prospect_id
         ${where} ORDER BY c.updated_at DESC, c.id DESC LIMIT @limit OFFSET @offset`
      )
      .all(params) as (CandidateRow & { prospect_name: string; prospect_url: string })[];
    return { items: rows.map((r) => ({ ...rowToRecord(r), prospectName: r.prospect_name, linkedinProfileUrl: r.prospect_url })), total };
  }
}
