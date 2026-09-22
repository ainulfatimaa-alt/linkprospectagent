import type { ActivityService } from '../activity/activity.service';
import type { CampaignService } from '../campaigns/campaign.service';
import type { MessageRepository } from '../database/repositories/message.repository';
import type { FollowUpRepository } from '../database/repositories/followup.repository';
import type { FollowUpCandidate, FollowUpStatus } from '../../shared/types/connections';
import { OUTREACH_ACTIONS } from '../../shared/constants/app';

export interface RepliedReconciliationDeps {
  /** Used only to wrap the whole reconciliation in one transaction. */
  db: { transaction<T>(fn: () => T): () => T };
  messages: MessageRepository;
  followUps: FollowUpRepository;
  campaigns: CampaignService;
  activity: ActivityService;
}

/** Candidate statuses that still represent unfinished generic follow-up work. Terminal rows are never rewritten. */
export const RECONCILABLE_STATUSES: readonly FollowUpStatus[] = ['CANDIDATE', 'NOT_YET_ELIGIBLE', 'DRAFTED', 'REQUIRES_REVIEW', 'FAILED'];

export const RECONCILE_REASON_PREFIX = 'PROSPECT_HAS_REPLIED';

export interface RepliedReconciliationRow {
  candidateId: number;
  prospectId: number;
  prospectName: string;
  stage: number;
  currentStatus: FollowUpStatus;
  currentStatusReason: string | null;
  /** The candidate's current (non-superseded) follow-up draft, if it still has one. */
  draftMessageId: number | null;
  draftStatus: string | null;
  inboundCount: number;
  /** What the apply pass would do to the candidate row. */
  proposedStatus: FollowUpStatus;
  proposedReason: string;
  /** Whether that draft would be superseded (only draft/failed rows ever are). */
  supersedeDraft: boolean;
}

export interface RepliedReconciliationReport {
  applied: boolean;
  problems: string[];
  rows: RepliedReconciliationRow[];
  /** Candidates scanned (every non-terminal generic follow-up row). */
  scanned: number;
  /** Scanned rows whose prospect has no inbound message: deliberately untouched. */
  unaffected: number;
}

/**
 * One-time reconciliation of the rows the PROSPECT_HAS_REPLIED rule leaves
 * behind (commit "Prevent follow-ups after prospect replies").
 *
 * The code gate refuses to draft or send a generic no-reply follow-up for a
 * contact who has ever replied, but it deliberately does not rewrite rows that
 * already existed: they would otherwise linger in the queue and the UI looking
 * sendable. This closes them once, with an audit entry each, so the operator
 * can see exactly what was withdrawn and why.
 *
 * The affected set is derived from the invariant itself - a generic
 * (`no_reply`) candidate in a non-terminal status whose prospect has at least
 * one inbound message row - never from a hard-coded list of ids.
 *
 * Safety properties:
 *  - dry run by default: `apply: false` computes the full report and writes nothing;
 *  - refuses to run while a campaign is RUNNING (nothing may be sending; the
 *    campaign lifecycle is the only switch the scheduler actually obeys);
 *  - SENT / UNCERTAIN / SKIPPED / OPTED_OUT candidates are never touched, so a
 *    delivered follow-up can never be rewritten or double-counted;
 *  - only `draft` and `failed` follow-up messages are superseded (the repository
 *    statement itself refuses any other status), so a sent or uncertain message
 *    row cannot be altered;
 *  - reply candidates, inbound rows and first-message rows are out of scope;
 *  - prospects with zero inbound messages are never touched;
 *  - idempotent: an applied row becomes SKIPPED, which is terminal, so a second
 *    run finds nothing to do;
 *  - it never touches a LinkedIn provider: no browser, no send, no network.
 */
export function reconcileRepliedFollowUps(deps: RepliedReconciliationDeps, options: { apply: boolean; limit?: number }): RepliedReconciliationReport {
  const problems: string[] = [];
  // The campaign lifecycle is the only real switch for automatic sending (the legacy `schedulerEnabled` setting is
  // no longer consulted and defaults to true), so a RUNNING campaign is the one state that must block this.
  const running = deps.campaigns.getRunning();
  if (running) problems.push(`campaign #${running.id} "${running.name}" is RUNNING; pause it before reconciling`);

  const limit = options.limit ?? 500;
  const rows: RepliedReconciliationRow[] = [];
  let scanned = 0;
  let unaffected = 0;

  for (const status of RECONCILABLE_STATUSES) {
    for (const candidate of deps.followUps.list({ limit, offset: 0, status }).items) {
      // Generic no-reply workflow only: a manual candidate is the operator's own decision, not this rule's business.
      if (candidate.followupType !== 'no_reply') continue;
      scanned++;
      const inboundCount = deps.messages.countInbound(candidate.prospectId);
      if (inboundCount === 0) {
        unaffected++;
        continue;
      }
      const draft = deps.messages.currentFollowUpDraft(candidate.id);
      rows.push({
        candidateId: candidate.id,
        prospectId: candidate.prospectId,
        prospectName: candidate.prospectName ?? `#${candidate.prospectId}`,
        stage: candidate.stage,
        currentStatus: candidate.status,
        currentStatusReason: candidate.statusReason,
        draftMessageId: draft?.id ?? null,
        draftStatus: draft?.status ?? null,
        inboundCount,
        proposedStatus: 'SKIPPED',
        proposedReason: reasonFor(inboundCount),
        supersedeDraft: draft !== null && (draft.status === 'draft' || draft.status === 'failed')
      });
    }
  }
  rows.sort((a, b) => a.candidateId - b.candidateId);

  if (problems.length > 0 || !options.apply || rows.length === 0) {
    return { applied: false, problems, rows, scanned, unaffected };
  }

  deps.db.transaction(() => {
    for (const row of rows) {
      // markSuperseded only ever touches a draft/failed row; a sent or uncertain message is left exactly as it is.
      if (row.supersedeDraft && row.draftMessageId !== null) deps.messages.markSuperseded(row.draftMessageId);
      deps.followUps.setStatus(row.candidateId, row.proposedStatus, row.proposedReason);
    }
  })();

  for (const row of rows) {
    deps.activity.info('linkedin', OUTREACH_ACTIONS.FOLLOWUP_SKIPPED, `Follow-up candidate #${row.candidateId} for ${row.prospectName} (stage ${row.stage}) closed by the one-time reconciliation: ${row.proposedReason}`, {
      entityType: 'prospect',
      entityId: String(row.prospectId),
      metadata: {
        candidateId: row.candidateId,
        prospectId: row.prospectId,
        stage: row.stage,
        previousStatus: row.currentStatus,
        messageId: row.draftMessageId,
        supersededDraft: row.supersedeDraft,
        inboundCount: row.inboundCount,
        reason: RECONCILE_REASON_PREFIX,
        maintenance: 'reconcile-replied-followups'
      }
    });
  }

  return { applied: true, problems, rows, scanned, unaffected };
}

function reasonFor(inboundCount: number): string {
  return `${RECONCILE_REASON_PREFIX}: the contact has replied (${inboundCount} inbound message${inboundCount === 1 ? '' : 's'} on record); the automatic no-reply follow-up sequence does not apply. Closed by the one-time reconciliation; continue through the reply workflow.`;
}

/** Re-read the candidates a report touched (used by the CLI and tests to show the result). */
export function readCandidates(followUps: FollowUpRepository, ids: number[]): (FollowUpCandidate | null)[] {
  return ids.map((id) => followUps.get(id));
}
