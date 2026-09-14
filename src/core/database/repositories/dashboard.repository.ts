import type { AppDatabase } from '../database';

/**
 * Read-only counting queries for the dashboard. All values are computed from
 * the real tables so future modules populate the dashboard automatically.
 */
export class DashboardRepository {
  constructor(private readonly db: AppDatabase) {}

  private count(sql: string, params: Record<string, unknown> = {}): number {
    const row = this.db.prepare(sql).get(params) as { c: number } | undefined;
    return row?.c ?? 0;
  }

  pendingApprovals(): number {
    return this.count(`SELECT COUNT(*) AS c FROM approval_requests WHERE status = 'pending'`);
  }

  newLinkedInReplies(): number {
    return this.count(`SELECT COUNT(*) AS c FROM linkedin_conversations WHERE unread_reply = 1`);
  }

  messagesSentOn(businessDate: string): number {
    return this.count(
      `SELECT COUNT(*) AS c FROM linkedin_messages
       WHERE direction = 'outbound' AND send_status = 'sent' AND sent_business_date = @businessDate`,
      { businessDate }
    );
  }

  /** ALL confirmed outbound LinkedIn messages (first messages + follow-ups + future replies) on the business day. This is the global daily cap basis. */
  outboundSentOn(businessDate: string): number {
    return this.count(
      `SELECT COUNT(*) AS c FROM linkedin_messages
       WHERE direction = 'outbound' AND send_status = 'sent' AND sent_business_date = @businessDate`,
      { businessDate }
    );
  }

  followUpsSentOn(businessDate: string): number {
    return this.count(
      `SELECT COUNT(*) AS c FROM linkedin_messages
       WHERE direction = 'outbound' AND send_status = 'sent'
         AND message_type = 'followup' AND sent_business_date = @businessDate`,
      { businessDate }
    );
  }

  firstMessagesSentOn(businessDate: string): number {
    return this.count(
      `SELECT COUNT(*) AS c FROM linkedin_messages
       WHERE direction = 'outbound' AND send_status = 'sent'
         AND message_type = 'first_message' AND sent_business_date = @businessDate`,
      { businessDate }
    );
  }

  uncertainSendsOn(businessDate: string): number {
    return this.count(
      `SELECT COUNT(*) AS c FROM linkedin_messages
       WHERE direction = 'outbound' AND send_status = 'uncertain'
         AND substr(COALESCE(sent_at, updated_at), 1, 10) = @businessDate`,
      { businessDate }
    );
  }

  postsDrafted(): number {
    return this.count(`SELECT COUNT(*) AS c FROM linkedin_posts WHERE status IN ('draft','pending_approval','approved','scheduled')`);
  }

  postsPublished(): number {
    return this.count(`SELECT COUNT(*) AS c FROM linkedin_posts WHERE status = 'published'`);
  }

  newUaeCompanies(): number {
    return this.count(`SELECT COUNT(*) AS c FROM uae_companies WHERE status = 'new'`);
  }

  newPropertyLeads(): number {
    return this.count(`SELECT COUNT(*) AS c FROM property_leads WHERE status = 'new'`);
  }
}
