import type { AppDatabase } from '../database';

export interface ConversationRow {
  id: number;
  prospect_id: number;
  linkedin_thread_id: string | null;
  stage: number;
  status: string;
  last_message_at: string | null;
  last_inbound_at: string | null;
  unread_reply: number;
  created_at: string;
  updated_at: string;
}

/**
 * One conversation row per prospect (the LinkedIn thread). Created lazily
 * when the first draft is written; reply handling (later phase) will add
 * inbound tracking on top of it.
 */
export class ConversationRepository {
  constructor(private readonly db: AppDatabase) {}

  getForProspect(prospectId: number): ConversationRow | null {
    const row = this.db
      .prepare('SELECT * FROM linkedin_conversations WHERE prospect_id = ? ORDER BY id ASC LIMIT 1')
      .get(prospectId) as ConversationRow | undefined;
    return row ?? null;
  }

  ensureForProspect(prospectId: number): ConversationRow {
    const existing = this.getForProspect(prospectId);
    if (existing) return existing;
    this.db.prepare(`INSERT INTO linkedin_conversations (prospect_id, stage, status) VALUES (?, 0, 'open')`).run(prospectId);
    const created = this.getForProspect(prospectId);
    if (!created) throw new Error('Conversation row missing after insert');
    return created;
  }

  /** Confirmed outbound message (first message or follow-up): stage = confirmed outbound count, awaiting reply. */
  markOutboundSent(id: number, stage: number, sentAt: string, threadId: string | null): void {
    this.db
      .prepare(
        `UPDATE linkedin_conversations
         SET stage = MAX(stage, @stage), status = 'awaiting_reply', last_message_at = @sentAt,
             linkedin_thread_id = COALESCE(@threadId, linkedin_thread_id),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = @id`
      )
      .run({ id, stage, sentAt, threadId });
  }

  /** Phase 3 alias. */
  markFirstMessageSent(id: number, sentAt: string, threadId: string | null): void {
    this.markOutboundSent(id, 1, sentAt, threadId);
  }

  /** Apply discovered history (imported from LinkedIn) to the conversation row. */
  applyHistory(id: number, input: { stage: number; lastMessageAt: string | null; lastInboundAt: string | null; unreadReply: boolean; status: 'open' | 'awaiting_reply' | 'awaiting_approval' | 'paused' | 'closed'; threadId: string | null }): void {
    this.db
      .prepare(
        `UPDATE linkedin_conversations
         SET stage = MAX(stage, @stage), status = @status, last_message_at = COALESCE(@lastMessageAt, last_message_at),
             last_inbound_at = COALESCE(@lastInboundAt, last_inbound_at), unread_reply = @unreadReply,
             linkedin_thread_id = COALESCE(@threadId, linkedin_thread_id),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = @id`
      )
      .run({ id, stage: input.stage, status: input.status, lastMessageAt: input.lastMessageAt, lastInboundAt: input.lastInboundAt, unreadReply: input.unreadReply ? 1 : 0, threadId: input.threadId });
  }
}
