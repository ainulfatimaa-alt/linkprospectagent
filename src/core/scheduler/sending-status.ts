import type { CampaignSendingStatus, SendingWaitCode } from '../../shared/types/campaigns';

export interface SendingStatusInput {
  now: Date;
  campaignStatus: string;
  halted: string | null;
  automationPaused: boolean;
  linkedin: { state: string; browserOpen: boolean; sessionPaused: boolean; reason: string; unresponsiveSince: string | null; lastError: string | null };
  scheduler: { running: boolean; pollSeconds: number; lastCycleAt: string | null; lastCycleSummary: string | null; cycleInProgressSince: string | null; cycleStalled: boolean; sendInProgress: boolean };
  withinActiveHours: boolean;
  remainingToday: number;
  sentToday: number;
  dailyLimit: number;
  nextEligibleSendAt: string | null;
  pacingIntervalSeconds: number | null;
  eligibleRecipients: number;
  coolingDownRecipients: number;
  blockedRecipients: number;
  approvedRepliesWaiting: number;
  approvedRepliesSentToday: number;
  lastSuccessfulSendAt: string | null;
  lastAttempt: CampaignSendingStatus['lastAttempt'];
}

const hhmm = (iso: string): string => iso.slice(11, 16) + ' UTC';

/**
 * Why the campaign is (or is not) sending right now, in the order the
 * scheduler actually checks things. RUNNING alone never means "sending": the
 * first gate that stops a send is the reason shown, and the next send time is
 * a real instant only when pacing is the reason (never a clock that ticks
 * along with "now").
 */
export function describeSendingStatus(i: SendingStatusInput, fmt: (iso: string) => string = hhmm): CampaignSendingStatus {
  const base = {
    eligibleRecipients: i.eligibleRecipients,
    coolingDownRecipients: i.coolingDownRecipients,
    blockedRecipients: i.blockedRecipients,
    approvedRepliesWaiting: i.approvedRepliesWaiting,
    approvedRepliesSentToday: i.approvedRepliesSentToday,
    lastSuccessfulSendAt: i.lastSuccessfulSendAt,
    lastSchedulerCycleAt: i.scheduler.lastCycleAt,
    lastSchedulerSummary: i.scheduler.lastCycleSummary,
    lastAttempt: i.lastAttempt,
    latestActionableError: actionableError(i)
  };
  const wait = (code: SendingWaitCode, reason: string, nextEligibleSendAt: string | null = null): CampaignSendingStatus => ({ ...base, canSendNow: false, waitingCode: code, waitingReason: reason, nextEligibleSendAt });

  if (i.campaignStatus !== 'RUNNING') return wait('NOT_RUNNING', `The campaign is ${i.campaignStatus.replace('_', ' ').toLowerCase()}. Nothing is sent.`);
  if (i.halted) return wait('HALTED', `Automatic sending is halted: ${i.halted}`);
  if (i.automationPaused) return wait('AUTOMATION_PAUSED', 'Automation is paused in Settings.');
  if (i.linkedin.unresponsiveSince) return wait('LINKEDIN_UNRESPONSIVE', `The LinkedIn browser stopped responding (${fmt(i.linkedin.unresponsiveSince)}). Sending waits until "Check connection" succeeds.`);
  if (i.linkedin.sessionPaused || i.linkedin.state !== 'CONNECTED' || !i.linkedin.browserOpen) {
    return wait('LINKEDIN_NOT_READY', `LinkedIn is ${i.linkedin.browserOpen ? i.linkedin.state : 'not open'}${i.linkedin.reason ? ` (${i.linkedin.reason.replace(/\.$/, '')})` : ''}. Sending waits for a successful connection check.`);
  }
  if (!i.scheduler.running) return wait('SCHEDULER_STOPPED', 'The scheduler is not running. Restart the app.');
  if (i.scheduler.cycleStalled && i.scheduler.cycleInProgressSince) return wait('SCHEDULER_STALLED', `The scheduler has been waiting on the LinkedIn browser or the AI since ${fmt(i.scheduler.cycleInProgressSince)}. It recovers on its own; if this persists, check the LinkedIn window.`);
  if (i.scheduler.sendInProgress) return wait('SENDING_NOW', 'A message is being sent right now.');
  if (!i.withinActiveHours) return wait('OUTSIDE_HOURS', `Outside active hours.${i.nextEligibleSendAt ? ` The window opens at ${fmt(i.nextEligibleSendAt)}.` : ''}`, i.nextEligibleSendAt);
  if (i.remainingToday <= 0) return wait('DAILY_LIMIT', `Daily limit reached (${i.sentToday}/${i.dailyLimit}). Sending continues tomorrow.`);
  if (i.eligibleRecipients + i.approvedRepliesWaiting === 0) {
    const parts = [i.coolingDownRecipients > 0 ? `${i.coolingDownRecipients} recipient(s) wait out a short cooldown after a LinkedIn page problem` : null, i.blockedRecipients > 0 ? `${i.blockedRecipients} need your review` : null].filter(Boolean);
    return wait('NOTHING_TO_SEND', `No message is ready to send${parts.length ? `: ${parts.join('; ')}` : ' (no due follow-ups or approved replies)'}.`);
  }
  const due = i.nextEligibleSendAt ? Date.parse(i.nextEligibleSendAt) : NaN;
  if (Number.isFinite(due) && due > i.now.getTime()) {
    return wait('PACING', `Pacing: the next send is allowed at ${fmt(i.nextEligibleSendAt!)}${i.pacingIntervalSeconds ? ` (${Math.round(i.pacingIntervalSeconds / 60)} min after the last attempt)` : ''}.`, i.nextEligibleSendAt);
  }
  const lastCycle = i.scheduler.lastCycleAt ? Date.parse(i.scheduler.lastCycleAt) : NaN;
  const late = !Number.isFinite(lastCycle) || i.now.getTime() - lastCycle > 3 * i.scheduler.pollSeconds * 1000;
  return {
    ...base,
    canSendNow: true,
    waitingCode: 'ELIGIBLE_NOW',
    waitingReason: late ? 'A send is allowed now, but the scheduler has not checked recently; it should pick it up within a minute.' : `A send is allowed now; the scheduler checks every ${i.scheduler.pollSeconds} s.`,
    nextEligibleSendAt: null
  };
}

function actionableError(i: SendingStatusInput): string | null {
  if (i.lastAttempt && (i.lastAttempt.outcome === 'BLOCKED' || i.lastAttempt.outcome === 'FAILED' || i.lastAttempt.outcome === 'UNCERTAIN')) {
    return `${i.lastAttempt.outcome} (${i.lastAttempt.code}): ${i.lastAttempt.message}`;
  }
  return i.linkedin.lastError;
}
