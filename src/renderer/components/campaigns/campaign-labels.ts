import type { CampaignProspectState, CampaignStatus } from '../../../shared/types/campaigns';
import type { LinkedInAccountState } from '../../../shared/types/linkedin';

type BadgeKind = 'info' | 'warning' | 'error' | 'success' | 'neutral';

export const CAMPAIGN_STATUS_LABEL: Record<CampaignStatus, string> = {
  DRAFT: 'Draft',
  RUNNING: 'Running',
  PAUSED: 'Paused',
  COMPLETED: 'Completed',
  STOPPED: 'Stopped',
  SAFETY_STOPPED: 'Safety stopped'
};

export function campaignStatusKind(status: CampaignStatus): BadgeKind {
  switch (status) {
    case 'RUNNING':
      return 'success';
    case 'PAUSED':
      return 'warning';
    case 'SAFETY_STOPPED':
      return 'error';
    case 'COMPLETED':
      return 'info';
    default:
      return 'neutral';
  }
}

export const PROSPECT_STATE_LABEL: Record<CampaignProspectState, string> = {
  ELIGIBLE: 'Eligible',
  QUEUED: 'Queued',
  ACTIVE: 'Sending',
  WAITING_FOR_REPLY: 'Waiting for reply',
  WAITING_FOR_APPROVAL: 'Needs your reply / approval',
  OPTED_OUT: 'Opted out',
  NEEDS_REVIEW: 'Needs review',
  COMPLETED: 'Completed',
  SKIPPED: 'Skipped'
};

export function prospectStateKind(state: CampaignProspectState): BadgeKind {
  switch (state) {
    case 'QUEUED':
    case 'ACTIVE':
      return 'info';
    case 'WAITING_FOR_APPROVAL':
    case 'NEEDS_REVIEW':
      return 'warning';
    case 'OPTED_OUT':
      return 'error';
    case 'COMPLETED':
      return 'success';
    default:
      return 'neutral';
  }
}

export function linkedinKind(state: LinkedInAccountState): BadgeKind {
  if (state === 'CONNECTED') return 'success';
  if (state === 'DISCONNECTED' || state === 'UNKNOWN') return 'neutral';
  if (state === 'LOGIN_REQUIRED') return 'warning';
  return 'error';
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

/** Common IANA zones for the schedule editor; anything else can be typed. */
export const TIMEZONE_OPTIONS = ['Asia/Dubai', 'Asia/Riyadh', 'Asia/Qatar', 'Asia/Karachi', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'UTC'] as const;
