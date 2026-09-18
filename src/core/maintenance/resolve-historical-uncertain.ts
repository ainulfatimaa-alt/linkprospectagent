import type { ActivityService } from '../activity/activity.service';
import type { CampaignService } from '../campaigns/campaign.service';
import type { SettingsService } from '../settings/settings.service';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { FollowUpRepository } from '../database/repositories/followup.repository';
import type { OutboundSendService } from '../outreach/first-message-send.service';
import type { MessageRecord } from '../../shared/types/outreach';
import type { FollowUpCandidate } from '../../shared/types/connections';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';

export interface HistoricalResolutionDeps {
  /** Used only to wrap the repair in one transaction. */
  db: { transaction<T>(fn: () => T): () => T };
  messages: MessageRepository;
  followUps: FollowUpRepository;
  campaigns: CampaignService;
  settings: SettingsService;
  /** The normal operator-resolution path; this module adds no send bookkeeping of its own. */
  sending: OutboundSendService;
  activity: ActivityService;
}

export interface HistoricalResolutionRequest {
  messageId: number;
  /** Everything the operator verified up front. A single mismatch aborts the repair. */
  expect: {
    prospectId: number;
    candidateId: number;
    sendStatus: string;
    errorCode: string;
    candidateStatus: string;
  };
  /** The moment the historical attempt clicked Send (from the stored trace / activity log). */
  submittedAt: string;
  /** Free-text note recorded in the audit trail: how delivery was verified. */
  verifiedBy: string;
  /** false = report what would happen and change nothing. */
  apply: boolean;
}

export interface HistoricalResolutionReport {
  applied: boolean;
  problems: string[];
  before: { message: MessageRecord | null; candidate: FollowUpCandidate | null } | null;
  after: { message: MessageRecord | null; candidate: FollowUpCandidate | null } | null;
}

/**
 * One-off, reviewed repair of a historical FALSE clean failure.
 *
 * Live incident: message 624 (a stage-4 follow-up) was recorded FAILED /
 * SEND_CONTROL_UNAVAILABLE because its Playwright click timed out - but the
 * call log had reached "performing click action", so the click may have been
 * delivered, and the operator has since seen the message in the LinkedIn
 * conversation. The row therefore understates reality: a delivered message is
 * sitting in the database as a failure, which also leaves it eligible to be
 * drafted and sent a second time.
 *
 * This does NOT invent its own bookkeeping. It puts the row into the
 * ambiguous/uncertain state the app already has (the state the stabilised send
 * path would produce today for exactly this event) and then calls the normal
 * operator-resolution API, `OutboundSendService.resolveUncertain(id, 'sent')`,
 * which owns every consequence: business date from the submission time,
 * confirmed counter, conversation stage, prospect status, follow-up candidate
 * SENT, connection state, campaign assignment and the audit entry.
 *
 * Safety properties:
 *  - every fact the operator verified is re-checked first; ONE mismatch aborts
 *    and nothing is written (so a second run is a no-op: the row is no longer
 *    `failed`, and it can never be counted twice);
 *  - it refuses to run while a campaign is RUNNING or the scheduler is enabled;
 *  - it refuses if any other row already occupies the send path with the same
 *    fingerprint, which is what a duplicate send would look like;
 *  - the frozen body, fingerprint, version and candidate linkage are never
 *    rewritten;
 *  - it never touches a LinkedIn provider: no browser, no send, no network.
 */
export function resolveHistoricalUncertainSend(deps: HistoricalResolutionDeps, request: HistoricalResolutionRequest): HistoricalResolutionReport {
  const { messageId, expect } = request;
  const message = deps.messages.get(messageId);
  const candidate = deps.followUps.get(expect.candidateId);
  const before = { message, candidate };
  const problems: string[] = [];

  if (!message) problems.push(`message #${messageId} does not exist`);
  if (message) {
    if (message.status !== expect.sendStatus) problems.push(`message #${messageId} send_status is "${message.status}", expected "${expect.sendStatus}"`);
    if (message.errorCode !== expect.errorCode) problems.push(`message #${messageId} error_code is "${message.errorCode ?? 'null'}", expected "${expect.errorCode}"`);
    if (message.submittedAt !== null) problems.push(`message #${messageId} already has submitted_at (${message.submittedAt})`);
    if (message.sentAt !== null) problems.push(`message #${messageId} already has sent_at (${message.sentAt})`);
    if (message.confirmedAt !== null) problems.push(`message #${messageId} already has confirmed_at (${message.confirmedAt})`);
    if (message.sentBusinessDate !== null) problems.push(`message #${messageId} already has sent_business_date (${message.sentBusinessDate})`);
    if (message.prospectId !== expect.prospectId) problems.push(`message #${messageId} belongs to prospect #${message.prospectId}, expected #${expect.prospectId}`);
    if (message.candidateId !== expect.candidateId) problems.push(`message #${messageId} belongs to candidate #${message.candidateId ?? 'null'}, expected #${expect.candidateId}`);
    // A row already in the send path with the same frozen text is exactly what an accidental double send looks like.
    const twin = message.sendFingerprint ? deps.messages.findSentWithFingerprint(message.sendFingerprint, message.id) : null;
    if (twin) problems.push(`another message (#${twin.id}, ${twin.status}) already occupies the send path with the same fingerprint`);
  }
  if (!candidate) problems.push(`follow-up candidate #${expect.candidateId} does not exist`);
  if (candidate && candidate.status !== expect.candidateStatus) problems.push(`candidate #${candidate.id} status is "${candidate.status}", expected "${expect.candidateStatus}"`);
  if (candidate && message && candidate.prospectId !== message.prospectId) problems.push(`candidate #${candidate.id} belongs to prospect #${candidate.prospectId}, message to #${message.prospectId}`);

  // The repair is a quiet-state operation: nothing may be sending while it runs.
  const running = deps.campaigns.getRunning();
  if (running) problems.push(`campaign #${running.id} "${running.name}" is RUNNING; pause it before repairing history`);
  if (deps.settings.get('schedulerEnabled')) problems.push('schedulerEnabled is true; disable it before repairing history');

  if (problems.length > 0 || !request.apply || !message) {
    return { applied: false, problems, before, after: null };
  }

  const summary = `Historical send verified as delivered by the operator (${request.verifiedBy}); the app had recorded it as ${expect.errorCode}. Repaired to a confirmed send.`;
  deps.db.transaction(() => {
    // Step 1: the state this event should have had - possibly delivered, submitted at the historical moment.
    deps.messages.markUncertain(messageId, 'EVIDENCE_AMBIGUOUS', summary, request.submittedAt);
    // Step 2: the ordinary operator resolution does all the real bookkeeping exactly once.
    deps.sending.resolveUncertain(messageId, 'sent');
  })();

  deps.activity.warning('database', OUTREACH_ACTIONS.HISTORICAL_SEND_REPAIRED, `Maintenance: message #${messageId} (prospect #${expect.prospectId}, follow-up candidate #${expect.candidateId}) was recorded ${expect.sendStatus}/${expect.errorCode} but the operator verified it WAS delivered; it now counts as one confirmed send. ${request.verifiedBy}`, {
    entityType: 'prospect',
    entityId: String(expect.prospectId),
    metadata: {
      messageId,
      prospectId: expect.prospectId,
      candidateId: expect.candidateId,
      previousStatus: expect.sendStatus,
      previousErrorCode: expect.errorCode,
      submittedAt: request.submittedAt,
      verifiedBy: request.verifiedBy
    }
  });

  return {
    applied: true,
    problems,
    before,
    after: { message: deps.messages.get(messageId), candidate: deps.followUps.get(expect.candidateId) }
  };
}
