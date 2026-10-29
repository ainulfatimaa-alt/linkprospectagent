import type { AppDatabase } from '../database';
import type { CampaignProspectRecord, CampaignProspectState, CampaignProspectStateCounts, CampaignRecord, CampaignStatus } from '../../../shared/types/campaigns';
import type { ProspectRecord } from '../../../shared/types/prospect';
import { rowToRecord as prospectRowToRecord, type ProspectRow } from './prospect.repository';
import { recordedHistoryCondition } from './message.repository';

interface CampaignRow {
  id: number;
  name: string;
  status: string;
  audience_type: string;
  business_timezone: string;
  active_hours_start: string;
  active_hours_end: string;
  ramp_enabled: number;
  ramp_start_limit: number;
  ramp_daily_increment: number;
  ramp_maximum: number;
  ramp_start_date: string | null;
  auto_send_first_message: number;
  require_approval_after_first_message: number;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  paused_at: string | null;
  completed_at: string | null;
  safety_stop_reason: string | null;
}

interface MemberRow {
  campaign_id: number;
  prospect_id: number;
  state: string;
  state_reason: string | null;
  added_at: string;
  updated_at: string;
}

const TOUCH = `updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const STATES: readonly CampaignProspectState[] = ['ELIGIBLE', 'QUEUED', 'ACTIVE', 'WAITING_FOR_REPLY', 'WAITING_FOR_APPROVAL', 'OPTED_OUT', 'NEEDS_REVIEW', 'COMPLETED', 'SKIPPED'];
/** Statuses in which a campaign occupies the (single) live slot. */
export const LIVE_CAMPAIGN_STATUSES: readonly CampaignStatus[] = ['RUNNING', 'PAUSED', 'SAFETY_STOPPED'];

function rowToCampaign(r: CampaignRow): CampaignRecord {
  return {
    id: r.id,
    name: r.name,
    status: r.status as CampaignStatus,
    audienceType: r.audience_type as CampaignRecord['audienceType'],
    businessTimezone: r.business_timezone,
    activeHoursStart: r.active_hours_start,
    activeHoursEnd: r.active_hours_end,
    rampEnabled: r.ramp_enabled === 1,
    rampStartLimit: r.ramp_start_limit,
    rampDailyIncrement: r.ramp_daily_increment,
    rampMaximum: r.ramp_maximum,
    rampStartDate: r.ramp_start_date,
    autoSendFirstMessage: r.auto_send_first_message === 1,
    requireApprovalAfterFirstMessage: r.require_approval_after_first_message === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    startedAt: r.started_at,
    pausedAt: r.paused_at,
    completedAt: r.completed_at,
    safetyStopReason: r.safety_stop_reason
  };
}

function rowToMember(r: MemberRow): CampaignProspectRecord {
  return { campaignId: r.campaign_id, prospectId: r.prospect_id, state: r.state as CampaignProspectState, stateReason: r.state_reason, addedAt: r.added_at, updatedAt: r.updated_at };
}

export interface NewCampaign {
  name: string;
  audienceType: CampaignRecord['audienceType'];
  businessTimezone: string;
  activeHoursStart: string;
  activeHoursEnd: string;
  rampEnabled: boolean;
  rampStartLimit: number;
  rampDailyIncrement: number;
  rampMaximum: number;
  rampStartDate: string | null;
  autoSendFirstMessage: boolean;
  requireApprovalAfterFirstMessage: boolean;
}

export type CampaignPatch = Partial<Pick<NewCampaign, 'name' | 'businessTimezone' | 'activeHoursStart' | 'activeHoursEnd' | 'rampEnabled' | 'rampStartLimit' | 'rampDailyIncrement' | 'rampMaximum' | 'rampStartDate' | 'autoSendFirstMessage' | 'requireApprovalAfterFirstMessage'>> & {
  status?: CampaignStatus;
  startedAt?: string | null;
  pausedAt?: string | null;
  completedAt?: string | null;
  safetyStopReason?: string | null;
};

const PATCH_COLUMNS: Record<keyof CampaignPatch, string> = {
  name: 'name',
  businessTimezone: 'business_timezone',
  activeHoursStart: 'active_hours_start',
  activeHoursEnd: 'active_hours_end',
  rampEnabled: 'ramp_enabled',
  rampStartLimit: 'ramp_start_limit',
  rampDailyIncrement: 'ramp_daily_increment',
  rampMaximum: 'ramp_maximum',
  rampStartDate: 'ramp_start_date',
  autoSendFirstMessage: 'auto_send_first_message',
  requireApprovalAfterFirstMessage: 'require_approval_after_first_message',
  status: 'status',
  startedAt: 'started_at',
  pausedAt: 'paused_at',
  completedAt: 'completed_at',
  safetyStopReason: 'safety_stop_reason'
};

export class CampaignRepository {
  constructor(private readonly db: AppDatabase) {}

  create(input: NewCampaign): CampaignRecord {
    const result = this.db
      .prepare(
        `INSERT INTO linkedin_campaigns
           (name, audience_type, business_timezone, active_hours_start, active_hours_end, ramp_enabled, ramp_start_limit, ramp_daily_increment,
            ramp_maximum, ramp_start_date, auto_send_first_message, require_approval_after_first_message)
         VALUES (@name, @audience_type, @business_timezone, @active_hours_start, @active_hours_end, @ramp_enabled, @ramp_start_limit, @ramp_daily_increment,
            @ramp_maximum, @ramp_start_date, @auto_send_first_message, @require_approval_after_first_message)`
      )
      .run({
        name: input.name,
        audience_type: input.audienceType,
        business_timezone: input.businessTimezone,
        active_hours_start: input.activeHoursStart,
        active_hours_end: input.activeHoursEnd,
        ramp_enabled: input.rampEnabled ? 1 : 0,
        ramp_start_limit: input.rampStartLimit,
        ramp_daily_increment: input.rampDailyIncrement,
        ramp_maximum: input.rampMaximum,
        ramp_start_date: input.rampStartDate,
        auto_send_first_message: input.autoSendFirstMessage ? 1 : 0,
        require_approval_after_first_message: input.requireApprovalAfterFirstMessage ? 1 : 0
      });
    return this.get(Number(result.lastInsertRowid)) as CampaignRecord;
  }

  get(id: number): CampaignRecord | null {
    const row = this.db.prepare('SELECT * FROM linkedin_campaigns WHERE id = ?').get(id) as CampaignRow | undefined;
    return row ? rowToCampaign(row) : null;
  }

  list(): CampaignRecord[] {
    return (this.db.prepare('SELECT * FROM linkedin_campaigns ORDER BY created_at DESC, id DESC').all() as CampaignRow[]).map(rowToCampaign);
  }

  /** The single campaign currently occupying the live slot (RUNNING / PAUSED / SAFETY_STOPPED), if any. */
  getLive(): CampaignRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM linkedin_campaigns WHERE status IN ('RUNNING','PAUSED','SAFETY_STOPPED') ORDER BY started_at DESC, id DESC LIMIT 1`)
      .get() as CampaignRow | undefined;
    return row ? rowToCampaign(row) : null;
  }

  getRunning(): CampaignRecord | null {
    const row = this.db.prepare(`SELECT * FROM linkedin_campaigns WHERE status = 'RUNNING' ORDER BY started_at DESC, id DESC LIMIT 1`).get() as CampaignRow | undefined;
    return row ? rowToCampaign(row) : null;
  }

  update(id: number, patch: CampaignPatch): CampaignRecord {
    const sets: string[] = [];
    const params: Record<string, unknown> = { id };
    for (const [key, value] of Object.entries(patch) as [keyof CampaignPatch, unknown][]) {
      if (value === undefined) continue;
      sets.push(`${PATCH_COLUMNS[key]} = @${key}`);
      params[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    }
    if (sets.length > 0) this.db.prepare(`UPDATE linkedin_campaigns SET ${sets.join(', ')}, ${TOUCH} WHERE id = @id`).run(params);
    return this.get(id) as CampaignRecord;
  }

  // ---- membership -----------------------------------------------------------

  addMembers(campaignId: number, prospectIds: number[]): number {
    const stmt = this.db.prepare(`INSERT OR IGNORE INTO linkedin_campaign_prospects (campaign_id, prospect_id, state) VALUES (?, ?, 'ELIGIBLE')`);
    let added = 0;
    const tx = this.db.transaction((ids: number[]) => {
      for (const pid of ids) added += stmt.run(campaignId, pid).changes;
    });
    tx(prospectIds);
    return added;
  }

  members(campaignId: number, opts: { state?: CampaignProspectState; limit?: number; offset?: number } = {}): CampaignProspectRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM linkedin_campaign_prospects WHERE campaign_id = @campaignId ${opts.state ? 'AND state = @state' : ''} ORDER BY added_at ASC, prospect_id ASC LIMIT @limit OFFSET @offset`)
      .all({ campaignId, ...(opts.state ? { state: opts.state } : {}), limit: opts.limit ?? 100_000, offset: opts.offset ?? 0 }) as MemberRow[];
    return rows.map(rowToMember);
  }

  member(campaignId: number, prospectId: number): CampaignProspectRecord | null {
    const row = this.db.prepare('SELECT * FROM linkedin_campaign_prospects WHERE campaign_id = ? AND prospect_id = ?').get(campaignId, prospectId) as MemberRow | undefined;
    return row ? rowToMember(row) : null;
  }

  /** Campaigns a prospect belongs to, live ones first. */
  campaignsForProspect(prospectId: number): CampaignRecord[] {
    const rows = this.db
      .prepare(
        `SELECT c.* FROM linkedin_campaigns c JOIN linkedin_campaign_prospects cp ON cp.campaign_id = c.id
         WHERE cp.prospect_id = ?
         ORDER BY CASE c.status WHEN 'RUNNING' THEN 0 WHEN 'PAUSED' THEN 1 WHEN 'SAFETY_STOPPED' THEN 2 ELSE 3 END, c.id DESC`
      )
      .all(prospectId) as CampaignRow[];
    return rows.map(rowToCampaign);
  }

  setMemberState(campaignId: number, prospectId: number, state: CampaignProspectState, reason: string | null): void {
    this.db
      .prepare(`UPDATE linkedin_campaign_prospects SET state = @state, state_reason = @reason, ${TOUCH} WHERE campaign_id = @campaignId AND prospect_id = @prospectId AND (state <> @state OR IFNULL(state_reason,'') <> IFNULL(@reason,''))`)
      .run({ campaignId, prospectId, state, reason });
  }

  memberCount(campaignId: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM linkedin_campaign_prospects WHERE campaign_id = ?').get(campaignId) as { c: number }).c;
  }

  stateCounts(campaignId: number): CampaignProspectStateCounts {
    const counts = Object.fromEntries(STATES.map((s) => [s, 0])) as CampaignProspectStateCounts;
    const rows = this.db.prepare('SELECT state, COUNT(*) AS c FROM linkedin_campaign_prospects WHERE campaign_id = ? GROUP BY state').all(campaignId) as { state: CampaignProspectState; c: number }[];
    for (const r of rows) counts[r.state] = r.c;
    return counts;
  }

  /** Member prospects (joined) for state derivation, oldest first. */
  memberProspects(campaignId: number): ProspectRecord[] {
    const rows = this.db
      .prepare(`SELECT p.* FROM linkedin_prospects p JOIN linkedin_campaign_prospects cp ON cp.prospect_id = p.id WHERE cp.campaign_id = ? ORDER BY cp.added_at ASC, p.id ASC`)
      .all(campaignId) as ProspectRow[];
    return rows.map(prospectRowToRecord);
  }

  /**
   * Stage-0 members whose current first-message draft is sendable. Same
   * rules as ProspectRepository.listSendable plus campaign membership in the
   * QUEUED state (derived by CampaignService.refreshMemberStates).
   */
  listSendable(campaignId: number, limit: number): ProspectRecord[] {
    const rows = this.db
      .prepare(
        `SELECT p.* FROM linkedin_prospects p
         JOIN linkedin_campaign_prospects cp ON cp.prospect_id = p.id AND cp.campaign_id = ? AND cp.state = 'QUEUED'
         JOIN linkedin_messages m
           ON m.prospect_id = p.id AND m.direction = 'outbound' AND m.message_type = 'first_message' AND m.send_status = 'draft'
         WHERE p.status IN ('new','queued') AND p.conversation_stage = 0 AND p.do_not_contact = 0 AND p.requires_review = 0
           AND NOT EXISTS (
             SELECT 1 FROM linkedin_messages x
             WHERE x.prospect_id = p.id AND x.direction = 'outbound' AND x.send_status IN ('sending','sent','uncertain')
           )
           AND NOT EXISTS (SELECT 1 FROM linkedin_messages h WHERE h.prospect_id = p.id AND ${recordedHistoryCondition('h')})
         ORDER BY m.created_at ASC, p.id ASC LIMIT ?`
      )
      .all(campaignId, limit) as ProspectRow[];
    return rows.map(prospectRowToRecord);
  }

  /**
   * ELIGIBLE members with no first-message row at all. A prospect whose draft
   * was rejected keeps its row, is NEEDS_REVIEW and is only re-drafted by a
   * deliberate operator action - never by this automatic path.
   */
  listNeedingDraft(campaignId: number, limit: number): ProspectRecord[] {
    const rows = this.db
      .prepare(
        `SELECT p.* FROM linkedin_prospects p
         JOIN linkedin_campaign_prospects cp ON cp.prospect_id = p.id AND cp.campaign_id = ? AND cp.state = 'ELIGIBLE'
         WHERE p.status = 'new' AND p.conversation_stage = 0 AND p.do_not_contact = 0 AND p.requires_review = 0
           AND NOT EXISTS (
             SELECT 1 FROM linkedin_messages m WHERE m.prospect_id = p.id AND m.direction = 'outbound' AND m.message_type = 'first_message'
           )
           AND NOT EXISTS (SELECT 1 FROM linkedin_messages h WHERE h.prospect_id = p.id AND ${recordedHistoryCondition('h')})
         ORDER BY cp.added_at ASC, p.id ASC LIMIT ?`
      )
      .all(campaignId, limit) as ProspectRow[];
    return rows.map(prospectRowToRecord);
  }

  confirmedSends(campaignId: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS c FROM linkedin_messages WHERE campaign_id = ? AND direction = 'outbound' AND send_status = 'sent'`).get(campaignId) as { c: number }).c;
  }

  assignMessage(messageId: number, campaignId: number): void {
    this.db.prepare(`UPDATE linkedin_messages SET campaign_id = ? WHERE id = ? AND campaign_id IS NULL`).run(campaignId, messageId);
  }
}
