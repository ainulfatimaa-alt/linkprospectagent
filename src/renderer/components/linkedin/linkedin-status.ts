import type { LinkedInAccountState, LinkedInSessionStatus } from '../../../shared/types/linkedin';

export type BadgeKind = 'info' | 'warning' | 'error' | 'success' | 'neutral';

export const STATE_LABEL: Record<LinkedInAccountState, string> = {
  DISCONNECTED: 'Disconnected',
  LOGIN_REQUIRED: 'Login required',
  CONNECTED: 'Connected',
  CHECKPOINT: 'Checkpoint',
  CAPTCHA: 'Captcha',
  VERIFICATION_REQUIRED: 'Verification required',
  TEMPORARILY_RESTRICTED: 'Temporarily restricted',
  SUSPICIOUS_ACTIVITY: 'Suspicious activity',
  UNKNOWN: 'Unknown'
};

export function stateBadgeKind(state: LinkedInAccountState): BadgeKind {
  switch (state) {
    case 'CONNECTED':
      return 'success';
    case 'LOGIN_REQUIRED':
      return 'info';
    case 'DISCONNECTED':
      return 'neutral';
    case 'TEMPORARILY_RESTRICTED':
    case 'SUSPICIOUS_ACTIVITY':
      return 'error';
    default:
      return 'warning';
  }
}

/** One-line summary used on the Dashboard indicator. */
export function summarizeStatus(status: LinkedInSessionStatus): { text: string; kind: BadgeKind } {
  if (status.sessionPaused && status.state !== 'CONNECTED') {
    return { text: `LinkedIn Paused - ${STATE_LABEL[status.state]}`, kind: stateBadgeKind(status.state) };
  }
  if (!status.browserOpen) return { text: 'LinkedIn Disconnected', kind: 'neutral' };
  if (status.state === 'CONNECTED') {
    return { text: status.automationPausedSetting ? 'LinkedIn Connected (automation paused)' : 'LinkedIn Connected', kind: 'success' };
  }
  if (status.state === 'LOGIN_REQUIRED') return { text: 'LinkedIn Login Required', kind: 'info' };
  return { text: `LinkedIn ${STATE_LABEL[status.state]}`, kind: stateBadgeKind(status.state) };
}
