import type { LinkedInAccountState } from './linkedin';

/**
 * Campaigns are the client-facing unit of outreach. A campaign owns the
 * schedule (timezone, active hours, ramp) that governs its sends and is the
 * ONLY thing that turns scheduled outreach on: no RUNNING campaign, no
 * scheduled sends. Global safety (hard daily ceiling, LinkedIn state,
 * minimum delay, duplicate protection) always applies on top.
 */
export const CAMPAIGN_STATUSES = ['DRAFT', 'RUNNING', 'PAUSED', 'COMPLETED', 'STOPPED', 'SAFETY_STOPPED'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_AUDIENCE_TYPES = ['EXISTING_CONNECTIONS'] as const;
export type CampaignAudienceType = (typeof CAMPAIGN_AUDIENCE_TYPES)[number];

export const CAMPAIGN_PROSPECT_STATES = ['ELIGIBLE', 'QUEUED', 'ACTIVE', 'WAITING_FOR_REPLY', 'WAITING_FOR_APPROVAL', 'OPTED_OUT', 'NEEDS_REVIEW', 'COMPLETED', 'SKIPPED'] as const;
export type CampaignProspectState = (typeof CAMPAIGN_PROSPECT_STATES)[number];

export interface CampaignRecord {
  id: number;
  name: string;
  status: CampaignStatus;
  audienceType: CampaignAudienceType;
  businessTimezone: string;
  activeHoursStart: string;
  activeHoursEnd: string;
  rampEnabled: boolean;
  rampStartLimit: number;
  rampDailyIncrement: number;
  rampMaximum: number;
  /** YYYY-MM-DD in the campaign timezone; set when the campaign starts unless configured up front. */
  rampStartDate: string | null;
  autoSendFirstMessage: boolean;
  /** Locked ON in v1: anything after the first message needs an explicit operator send. */
  requireApprovalAfterFirstMessage: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  pausedAt: string | null;
  completedAt: string | null;
  safetyStopReason: string | null;
}

export interface CampaignProspectRecord {
  campaignId: number;
  prospectId: number;
  state: CampaignProspectState;
  stateReason: string | null;
  addedAt: string;
  updatedAt: string;
}

/** Counts per campaign-prospect state plus the classification the counts were derived from. */
export type CampaignProspectStateCounts = Record<CampaignProspectState, number>;

export interface CampaignMetrics {
  campaignId: number;
  status: CampaignStatus;
  linkedinState: LinkedInAccountState;
  linkedinSessionPaused: boolean;
  automationPaused: boolean;
  safetyStopReason: string | null;
  audienceCount: number;
  states: CampaignProspectStateCounts;
  /** Confirmed outbound today (global count, shared by every campaign and manual sends). */
  sentToday: number;
  dailyLimit: number;
  remainingToday: number;
  currentRampDay: number;
  rampStartDate: string | null;
  firstMessagesSentToday: number;
  followUpsSentToday: number;
  /** Members whose connection classification shows a reply (INBOUND_REPLY or ACTIVE_CONVERSATION). */
  replies: number;
  pendingApprovals: number;
  queued: number;
  /** QUEUED members split: first-message drafts (stage 0) vs. follow-up drafts (stage >= 1, auto-send campaigns only). */
  queuedFirstMessages: number;
  queuedFollowUps: number;
  /** Members whose follow-up draft waits for operator approval (approval-mode campaigns). */
  followUpsAwaitingApproval: number;
  /** requireApprovalAfterFirstMessage === false. */
  autoSendFollowUps: boolean;
  /** The `autoReplyToInbound` setting, as it actually is right now. */
  autoReplyToInbound: boolean;
  /**
   * Inbound replies, by what has really happened to them - never "replied"
   * until a reply was CONFIRMED in the thread.
   */
  inboundReplies: { waiting: number; drafted: number; autoReplied: number; needsReview: number; optedOut: number };
  optedOut: number;
  needsReview: number;
  lastSentAt: string | null;
  nextEligibleSendAt: string | null;
  withinActiveHours: boolean;
  activeHoursStart: string;
  activeHoursEnd: string;
  businessTimezone: string;
  /** Confirmed sends attributed to this campaign (all time). */
  campaignConfirmedSends: number;
}

export interface CampaignAudiencePreview {
  audienceType: CampaignAudienceType;
  /** Every discovered connection, classified or not. */
  totalAvailable: number;
  /** Connections whose conversation has been checked (these can join a campaign). */
  classified: number;
  pendingHistory: number;
  neverContacted: number;
  outboundNoReply: number;
  inboundReply: number;
  activeConversation: number;
  optedOut: number;
  needsReview: number;
  lastSyncedAt: string | null;
}

export interface CampaignListItem extends CampaignRecord {
  audienceCount: number;
  sentToday: number;
  dailyLimit: number;
  replies: number;
  pendingApprovals: number;
}

export interface CampaignCreateInput {
  name: string;
  audienceType?: CampaignAudienceType;
  businessTimezone?: string;
  activeHoursStart?: string;
  activeHoursEnd?: string;
  rampEnabled?: boolean;
  rampStartLimit?: number;
  rampDailyIncrement?: number;
  rampMaximum?: number;
  rampStartDate?: string | null;
  autoSendFirstMessage?: boolean;
  /** "Auto-send no-reply follow-ups": stored as requireApprovalAfterFirstMessage = !autoSendFollowUps. Default false (approval required). */
  autoSendFollowUps?: boolean;
}

export interface CampaignScheduleUpdate {
  businessTimezone?: string;
  activeHoursStart?: string;
  activeHoursEnd?: string;
  rampEnabled?: boolean;
  rampStartLimit?: number;
  rampDailyIncrement?: number;
  rampMaximum?: number;
  autoSendFirstMessage?: boolean;
  /** "Auto-send no-reply follow-ups" (explicit operator decision, audit logged). */
  autoSendFollowUps?: boolean;
  name?: string;
}

/** Result of a start/resume health check (also returned when the action is refused). */
export interface CampaignActionResult {
  ok: boolean;
  campaign: CampaignRecord;
  problems: string[];
}
