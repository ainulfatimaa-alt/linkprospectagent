import type { AppDatabase } from '../database';
import type {
  ConnectionListResult,
  ConnectionNextAction,
  ConnectionRecord,
  ConnectionStats,
  ConversationState
} from '../../../shared/types/connections';
import { HISTORY_UNSETTLED_REASON, REPLY_RECONCILE_AFTER_HOURS } from '../../../shared/constants/app';

interface ConnectionRow {
  id: number;
  linkedin_url: string;
  full_name: string;
  first_name: string;
  last_name: string;
  headline: string;
  company: string;
  connection_status: string;
  prospect_id: number | null;
  conversation_discovered: number;
  conversation_state: string;
  classification_reason: string | null;
  message_count: number;
  last_message_at: string | null;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  next_action: string;
  do_not_contact: number;
  do_not_contact_reason: string | null;
  connected_on: string | null;
  last_synced_at: string | null;
  history_synced_at: string | null;
  history_verified_settled: number;
  empty_evidence_verified?: number;
  created_at: string;
  updated_at: string;
}

function rowToRecord(row: ConnectionRow): ConnectionRecord {
  return {
    id: row.id,
    linkedinProfileUrl: row.linkedin_url,
    fullName: row.full_name,
    firstName: row.first_name,
    lastName: row.last_name,
    headline: row.headline,
    companyName: row.company,
    connectionStatus: 'connected',
    prospectId: row.prospect_id,
    conversationDiscovered: row.conversation_discovered === 1,
    conversationState: row.conversation_state as ConversationState,
    classificationReason: row.classification_reason,
    messageCount: row.message_count,
    lastMessageAt: row.last_message_at,
    lastInboundAt: row.last_inbound_at,
    lastOutboundAt: row.last_outbound_at,
    nextAction: row.next_action as ConnectionNextAction,
    doNotContact: row.do_not_contact === 1,
    doNotContactReason: row.do_not_contact_reason,
    connectedOn: row.connected_on,
    lastSyncedAt: row.last_synced_at,
    historySyncedAt: row.history_synced_at,
    historyVerifiedSettled: row.history_verified_settled === 1,
    emptyEvidenceVerified: row.empty_evidence_verified === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

const TOUCH = `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

/** Selection shared by listStaleOutboundConversations / countStaleOutboundConversations (alias `c`, param @olderThan). */
const STALE_OUTBOUND_WHERE = `c.conversation_state = 'OUTBOUND_NO_REPLY' AND c.conversation_discovered = 1 AND c.do_not_contact = 0
           AND c.prospect_id IS NOT NULL AND c.linkedin_url <> ''
           AND (c.history_synced_at IS NULL OR c.history_synced_at < @olderThan)`;

export interface ConnectionUpsert {
  linkedinProfileUrl: string;
  fullName: string;
  firstName: string;
  lastName: string;
  headline: string;
  companyName: string;
  connectedOn?: string | null;
  syncedAt: string;
}

export interface ConnectionClassification {
  prospectId: number | null;
  state: ConversationState;
  reason: string;
  messageCount: number;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  nextAction: ConnectionNextAction;
  historySyncedAt: string;
  /** NEVER_CONTACTED backed by a POSITIVELY verified empty thread (compose evidence). Anything else stores 0. */
  emptyEvidenceVerified?: boolean;
}

export interface ConnectionListQuery {
  limit: number;
  offset: number;
  state?: ConversationState;
  nextAction?: ConnectionNextAction;
  search?: string;
}

export class ConnectionRepository {
  constructor(private readonly db: AppDatabase) {}

  get(id: number): ConnectionRecord | null {
    const row = this.db.prepare('SELECT * FROM linkedin_connections WHERE id = ?').get(id) as ConnectionRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  getByUrl(url: string): ConnectionRecord | null {
    const row = this.db.prepare('SELECT * FROM linkedin_connections WHERE linkedin_url = ?').get(url) as ConnectionRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  getByProspect(prospectId: number): ConnectionRecord | null {
    const row = this.db.prepare('SELECT * FROM linkedin_connections WHERE prospect_id = ? LIMIT 1').get(prospectId) as ConnectionRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** Insert or refresh a discovered connection. Returns the record and whether it was new. */
  upsert(input: ConnectionUpsert): { record: ConnectionRecord; created: boolean } {
    const existing = this.getByUrl(input.linkedinProfileUrl);
    const params = {
      url: input.linkedinProfileUrl,
      full_name: input.fullName,
      first_name: input.firstName,
      last_name: input.lastName,
      headline: input.headline,
      company: input.companyName,
      connected_on: input.connectedOn ?? null,
      synced_at: input.syncedAt
    };
    if (existing) {
      this.db
        .prepare(
          `UPDATE linkedin_connections
           SET full_name = CASE WHEN @full_name <> '' THEN @full_name ELSE full_name END,
               first_name = CASE WHEN @first_name <> '' THEN @first_name ELSE first_name END,
               last_name = CASE WHEN @last_name <> '' THEN @last_name ELSE last_name END,
               headline = CASE WHEN @headline <> '' THEN @headline ELSE headline END,
               company = CASE WHEN @company <> '' THEN @company ELSE company END,
               connected_on = COALESCE(@connected_on, connected_on),
               last_synced_at = @synced_at, ${TOUCH}
           WHERE id = @id`
        )
        .run({ ...params, id: existing.id });
      const record = this.get(existing.id);
      if (!record) throw new Error('Connection row missing after update');
      return { record, created: false };
    }
    const result = this.db
      .prepare(
        `INSERT INTO linkedin_connections (linkedin_url, full_name, first_name, last_name, headline, company, connected_on, last_synced_at)
         VALUES (@url, @full_name, @first_name, @last_name, @headline, @company, @connected_on, @synced_at)`
      )
      .run(params);
    const record = this.get(Number(result.lastInsertRowid));
    if (!record) throw new Error('Connection row missing after insert');
    return { record, created: true };
  }

  linkProspect(id: number, prospectId: number): void {
    this.db.prepare(`UPDATE linkedin_connections SET prospect_id = @prospectId, ${TOUCH} WHERE id = @id`).run({ id, prospectId });
  }

  /**
   * Every call site (persistClassification) reads through the settled
   * history reader (thread-settle.ts), so every classification written here
   * is trustworthy going forward - history_verified_settled is always set.
   * Pre-fix rows only get it via the migration 008 backfill or a fresh
   * re-classification through this method.
   */
  applyClassification(id: number, c: ConnectionClassification): void {
    this.db
      .prepare(
        `UPDATE linkedin_connections
         SET prospect_id = COALESCE(@prospect_id, prospect_id), conversation_discovered = 1, conversation_state = @state,
             classification_reason = @reason, message_count = @message_count, last_message_at = @last_message_at,
             last_inbound_at = @last_inbound_at, last_outbound_at = @last_outbound_at, next_action = @next_action,
             history_synced_at = @history_synced_at, history_verified_settled = 1,
             empty_evidence_verified = @empty_evidence_verified, ${TOUCH}
         WHERE id = @id`
      )
      .run({
        id,
        prospect_id: c.prospectId,
        state: c.state,
        reason: c.reason,
        message_count: c.messageCount,
        last_message_at: c.lastMessageAt,
        last_inbound_at: c.lastInboundAt,
        last_outbound_at: c.lastOutboundAt,
        next_action: c.nextAction,
        history_synced_at: c.historySyncedAt,
        empty_evidence_verified: c.state === 'NEVER_CONTACTED' && c.emptyEvidenceVerified ? 1 : 0
      });
  }

  setDoNotContact(id: number, on: boolean, reason: string | null): void {
    this.db
      .prepare(
        `UPDATE linkedin_connections
         SET do_not_contact = @on, do_not_contact_reason = @reason,
             conversation_state = CASE WHEN @on = 1 THEN 'OPTED_OUT' ELSE conversation_state END,
             next_action = CASE WHEN @on = 1 THEN 'do_not_contact' ELSE next_action END, ${TOUCH}
         WHERE id = @id`
      )
      .run({ id, on: on ? 1 : 0, reason });
  }

  setStateAndAction(id: number, state: ConversationState, nextAction: ConnectionNextAction, reason: string): void {
    this.db
      .prepare(`UPDATE linkedin_connections SET conversation_state = @state, next_action = @nextAction, classification_reason = @reason, ${TOUCH} WHERE id = @id`)
      .run({ id, state, nextAction, reason });
  }

  /** Connections whose conversation has not been inspected yet, oldest discovery first (stable order for resuming). */
  listPendingHistory(limit: number): ConnectionRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM linkedin_connections WHERE conversation_discovered = 0 AND do_not_contact = 0 AND prior_contact_source IS NULL ORDER BY id ASC LIMIT ?`)
      .all(limit) as ConnectionRow[];
    return rows.map(rowToRecord);
  }

  countPendingHistory(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_connections WHERE conversation_discovered = 0 AND do_not_contact = 0 AND prior_contact_source IS NULL`).get() as { c: number }).c;
  }

  /** Unchecked connections an imported earlier database shows as already contacted: never opened, never messaged. */
  countPriorContacts(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_connections WHERE conversation_discovered = 0 AND prior_contact_source IS NOT NULL`).get() as { c: number }).c;
  }

  /** Conversation checks the campaign top-up made on `day` (business-timezone date, YYYY-MM-DD). */
  readsOn(day: string): number {
    const row = this.db.prepare(`SELECT reads FROM linkedin_read_budget WHERE day = ?`).get(day) as { reads: number } | undefined;
    return row?.reads ?? 0;
  }

  addReads(day: string, n: number, nowIso: string): number {
    this.db
      .prepare(`INSERT INTO linkedin_read_budget (day, reads, updated_at) VALUES (@day, @n, @now) ON CONFLICT(day) DO UPDATE SET reads = reads + @n, updated_at = @now`)
      .run({ day, n, now: nowIso });
    return this.readsOn(day);
  }

  /**
   * Connections the explicit re-verification batch may re-read through the
   * settled history reader, and nothing else:
   *  1. still classified NEVER_CONTACTED by the pre-fix single-read reader
   *     (migration 008 backfill: history_verified_settled = 0), then
   *  2. UNCLEAR solely because an empty read never settled
   *     (classification_reason = HISTORY_UNSETTLED_REASON): the thread was
   *     readable and the recipient verified, only emptiness was unconfirmed.
   * Never do-not-contact rows, never any state reached because messages were
   * found (OUTBOUND_NO_REPLY, INBOUND_REPLY, ACTIVE_CONVERSATION, OPTED_OUT),
   * never UNCLEAR for a recipient/profile problem. Already discovered, so
   * listPendingHistory never returns them. Oldest first within each group.
   */
  listReverifyCandidates(limit: number): ConnectionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM linkedin_connections
         WHERE do_not_contact = 0 AND (
           (conversation_state = 'NEVER_CONTACTED' AND (history_verified_settled = 0 OR empty_evidence_verified = 0))
           OR (conversation_state = 'UNCLEAR' AND classification_reason = @unsettled)
         )
         ORDER BY CASE WHEN conversation_state = 'NEVER_CONTACTED' THEN 0 ELSE 1 END, id ASC
         LIMIT @limit`
      )
      .all({ limit, unsettled: HISTORY_UNSETTLED_REASON }) as ConnectionRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Replied conversations (INBOUND_REPLY / ACTIVE_CONVERSATION) whose last
   * history read is older than `olderThanIso`: the operator may have replied
   * on LinkedIn since. Re-reading them (read-only) lets the normal
   * classification path record the newer outbound message. Oldest read first.
   */
  listStaleReplyConversations(limit: number, olderThanIso: string): ConnectionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM linkedin_connections
         WHERE conversation_state IN ('INBOUND_REPLY', 'ACTIVE_CONVERSATION') AND do_not_contact = 0
           AND (history_synced_at IS NULL OR history_synced_at < @olderThan)
         ORDER BY COALESCE(history_synced_at, '') ASC, id ASC LIMIT @limit`
      )
      .all({ limit, olderThan: olderThanIso }) as ConnectionRow[];
    return rows.map(rowToRecord);
  }

  countStaleReplyConversations(olderThanIso: string): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM linkedin_connections
           WHERE conversation_state IN ('INBOUND_REPLY', 'ACTIVE_CONVERSATION') AND do_not_contact = 0
             AND (history_synced_at IS NULL OR history_synced_at < ?)`
        )
        .get(olderThanIso) as { c: number }
    ).c;
  }

  /**
   * Already-discovered OUTBOUND_NO_REPLY conversations whose last history read
   * is older than `olderThanIso`: the contact may have replied since. Only
   * rows whose thread can be opened (a profile URL and a linked prospect), never
   * do-not-contact rows. The read-only stale-outbound refresh re-reads them.
   * Rows with unfinished generic follow-up work come first (those are the ones
   * a resumed campaign would message), then oldest read first.
   */
  listStaleOutboundConversations(limit: number, olderThanIso: string): ConnectionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM linkedin_connections c
         WHERE ${STALE_OUTBOUND_WHERE}
         ORDER BY CASE WHEN EXISTS (
                    SELECT 1 FROM linkedin_followup_candidates f
                    WHERE f.prospect_id = c.prospect_id AND f.status IN ('CANDIDATE','NOT_YET_ELIGIBLE','DRAFTED','REQUIRES_REVIEW','FAILED')
                  ) THEN 0 ELSE 1 END,
                  COALESCE(c.history_synced_at, '') ASC, c.id ASC
         LIMIT @limit`
      )
      .all({ limit, olderThan: olderThanIso }) as ConnectionRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Targeted variant for a controlled refresh of named conversations: only the
   * requested ids, and only those that pass exactly the same stale-outbound
   * selection rules (STALE_OUTBOUND_WHERE). Never fills up with other rows.
   */
  listStaleOutboundByIds(ids: readonly number[], olderThanIso: string): ConnectionRecord[] {
    const rows = this.db
      .prepare(`SELECT c.* FROM linkedin_connections c WHERE c.id IN (SELECT value FROM json_each(@ids)) AND ${STALE_OUTBOUND_WHERE} ORDER BY c.id ASC`)
      .all({ ids: JSON.stringify(ids), olderThan: olderThanIso }) as ConnectionRow[];
    return rows.map(rowToRecord);
  }

  countStaleOutboundConversations(olderThanIso: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_connections c WHERE ${STALE_OUTBOUND_WHERE}`).get({ olderThan: olderThanIso }) as { c: number }).c;
  }

  countReverifyCandidates(): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS c FROM linkedin_connections
           WHERE do_not_contact = 0 AND (
             (conversation_state = 'NEVER_CONTACTED' AND (history_verified_settled = 0 OR empty_evidence_verified = 0))
             OR (conversation_state = 'UNCLEAR' AND classification_reason = @unsettled)
           )`
        )
        .get({ unsettled: HISTORY_UNSETTLED_REASON }) as { c: number }
    ).c;
  }

  list(query: ConnectionListQuery): ConnectionListResult {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (query.state) {
      where.push('conversation_state = @state');
      params.state = query.state;
    }
    if (query.nextAction) {
      where.push('next_action = @nextAction');
      params.nextAction = query.nextAction;
    }
    if (query.search) {
      where.push('(full_name LIKE @search OR company LIKE @search OR headline LIKE @search OR linkedin_url LIKE @search)');
      params.search = `%${query.search.replace(/[%_]/g, '')}%`;
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_connections ${whereSql}`).get(params) as { c: number }).c;
    const rows = this.db
      .prepare(`SELECT * FROM linkedin_connections ${whereSql} ORDER BY id ASC LIMIT @limit OFFSET @offset`)
      .all({ ...params, limit: query.limit, offset: query.offset }) as ConnectionRow[];
    return { items: rows.map(rowToRecord), total };
  }

  stats(now: Date = new Date()): ConnectionStats {
    const reconcileOlderThan = new Date(now.getTime() - REPLY_RECONCILE_AFTER_HOURS * 3_600_000).toISOString();
    const count = (sql: string): number => (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_connections ${sql}`).get() as { c: number }).c;
    return {
      total: count(''),
      pendingHistory: count(`WHERE conversation_discovered = 0 AND prior_contact_source IS NULL`),
      neverContacted: count(`WHERE conversation_state = 'NEVER_CONTACTED'`),
      outboundNoReply: count(`WHERE conversation_state = 'OUTBOUND_NO_REPLY'`),
      inboundReply: count(`WHERE conversation_state = 'INBOUND_REPLY'`),
      activeConversation: count(`WHERE conversation_state = 'ACTIVE_CONVERSATION'`),
      optedOut: count(`WHERE conversation_state = 'OPTED_OUT'`),
      unclear: count(`WHERE conversation_state = 'UNCLEAR'`),
      doNotContact: count(`WHERE do_not_contact = 1`),
      unverifiedNeverContacted: count(`WHERE conversation_state = 'NEVER_CONTACTED' AND (history_verified_settled = 0 OR empty_evidence_verified = 0)`),
      historyUnsettled: (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_connections WHERE conversation_state = 'UNCLEAR' AND classification_reason = ? AND do_not_contact = 0`).get(HISTORY_UNSETTLED_REASON) as { c: number }).c,
      replyReconcilePending: this.countStaleReplyConversations(reconcileOlderThan)
    };
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM linkedin_connections').get() as { c: number }).c;
  }
}
