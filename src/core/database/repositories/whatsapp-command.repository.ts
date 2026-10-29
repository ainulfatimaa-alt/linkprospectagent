import type { AppDatabase } from '../database';

export type WhatsAppCommandStatus = 'received' | 'processed' | 'sent' | 'failed' | 'ignored';

export interface WhatsAppCommandRecord {
  id: number;
  direction: 'inbound' | 'outbound';
  externalMessageId: string | null;
  /** Masked number only (never the full phone number). */
  sender: string | null;
  command: string | null;
  approvalCode: string | null;
  approvalRequestId: number | null;
  status: WhatsAppCommandStatus;
  outcome: string | null;
  errorSummary: string | null;
  createdAt: string;
  processedAt: string | null;
}

interface Row {
  id: number;
  direction: 'inbound' | 'outbound';
  external_message_id: string | null;
  sender: string | null;
  command: string | null;
  approval_code: string | null;
  approval_request_id: number | null;
  status: WhatsAppCommandStatus;
  outcome: string | null;
  error_summary: string | null;
  created_at: string;
  processed_at: string | null;
}

const toRecord = (r: Row): WhatsAppCommandRecord => ({
  id: r.id,
  direction: r.direction,
  externalMessageId: r.external_message_id,
  sender: r.sender,
  command: r.command,
  approvalCode: r.approval_code,
  approvalRequestId: r.approval_request_id,
  status: r.status,
  outcome: r.outcome,
  errorSummary: r.error_summary,
  createdAt: r.created_at,
  processedAt: r.processed_at
});

/**
 * Audit log of WhatsApp traffic (`whatsapp_commands`). The UNIQUE
 * external_message_id is the replay guard: the same inbound WhatsApp message
 * can be recorded - and therefore acted on - only once, across restarts and
 * reconnects that re-deliver history.
 */
export class WhatsAppCommandRepository {
  constructor(private readonly db: AppDatabase) {}

  /** Returns null when this inbound message id was already recorded (a replay / duplicate delivery). */
  recordInbound(input: { externalMessageId: string; sender: string; command: string; payload: string | null }): WhatsAppCommandRecord | null {
    const result = this.db
      .prepare(`INSERT OR IGNORE INTO whatsapp_commands (direction, external_message_id, sender, command, payload, status) VALUES ('inbound', @externalMessageId, @sender, @command, @payload, 'received')`)
      .run(input);
    if (result.changes === 0) return null;
    return this.get(Number(result.lastInsertRowid));
  }

  recordOutbound(input: { externalMessageId: string | null; to: string; command: string; approvalRequestId: number | null; approvalCode: string | null; status: 'sent' | 'failed'; error: string | null }): void {
    this.db
      .prepare(
        `INSERT INTO whatsapp_commands (direction, external_message_id, sender, command, approval_request_id, approval_code, status, error_summary, processed_at)
         VALUES ('outbound', @externalMessageId, @to, @command, @approvalRequestId, @approvalCode, @status, @error, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
      )
      .run(input);
  }

  finish(id: number, fields: { status: WhatsAppCommandStatus; outcome: string; approvalCode?: string | null; approvalRequestId?: number | null; error?: string | null }): void {
    this.db
      .prepare(
        `UPDATE whatsapp_commands SET status = @status, outcome = @outcome, approval_code = @approvalCode, approval_request_id = @approvalRequestId,
           error_summary = @error, processed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @id`
      )
      .run({ id, status: fields.status, outcome: fields.outcome, approvalCode: fields.approvalCode ?? null, approvalRequestId: fields.approvalRequestId ?? null, error: fields.error ?? null });
  }

  get(id: number): WhatsAppCommandRecord | null {
    const row = this.db.prepare('SELECT * FROM whatsapp_commands WHERE id = ?').get(id) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  listRecent(limit = 100): WhatsAppCommandRecord[] {
    return (this.db.prepare('SELECT * FROM whatsapp_commands ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map(toRecord);
  }
}
