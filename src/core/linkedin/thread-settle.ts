import type { LinkedInAccountStateResult } from '../../shared/types/linkedin';
import type { LinkedInThreadMessage } from '../providers';

/**
 * One raw read of a conversation thread, taken from wherever the caller's
 * `readOnce` looked (the real provider re-inspects the live DOM; a fake
 * inspects canned data). The settler below never looks at a browser itself -
 * it only decides, from a sequence of these, what the reads prove.
 */
export type ThreadReadOutcome =
  /** The account state stopped being CONNECTED (challenge, login, etc.) while settling. */
  | { kind: 'blocked'; state: LinkedInAccountStateResult }
  /** The open thread/composer could not be tied to the intended member on this read. */
  | { kind: 'recipient_mismatch'; message: string }
  /** At least one message was read. Decisive: history is not empty, no further reads are needed. */
  | { kind: 'messages'; messages: LinkedInThreadMessage[]; shownName: string | null; isNew: boolean; threadUrl: string | null }
  /** Nothing was read this time. On its own - or repeated - this proves nothing; see settleThreadHistory. */
  | { kind: 'empty'; shownName: string | null; isNew: boolean; threadUrl: string | null };

/**
 * What a settled read proves about the thread. Only EXISTING_CONVERSATION and
 * EMPTY_VERIFIED are trustworthy facts:
 *  - EXISTING_CONVERSATION: at least one message was read - or a positive
 *    verifier reported an existing conversation although none rendered
 *    (then `messages` is empty and `settled` is false: the conversation is
 *    known to exist but its history was NOT read).
 *  - EMPTY_VERIFIED: nothing was read for the whole window AND a positive
 *    verifier confirmed that no conversation exists. The ONLY outcome that
 *    may authorize a FIRST_MESSAGE or a NEVER_CONTACTED classification.
 *  - EMPTY_OBSERVED: nothing was read, consistently, for the whole window, but
 *    there is no positive evidence that the thread is really empty (LinkedIn
 *    attaches existing threads asynchronously, sometimes 10 s late). Absence
 *    of messages is not proof of absence - fail closed, review required.
 *  - UNKNOWN: the reads did not stabilise, the account state changed, or the
 *    recipient could not be verified.
 */
export type ThreadHistoryOutcome = 'EXISTING_CONVERSATION' | 'EMPTY_VERIFIED' | 'EMPTY_OBSERVED' | 'UNKNOWN';

/**
 * What a positive verifier concluded about an empty-looking thread. `existing`
 * means it has positive evidence that a conversation DOES exist (e.g. LinkedIn
 * reported one for this recipient) although nothing rendered - that overrides
 * the empty page. `evidence` / `reason` are recorded for audit.
 */
export type EmptyVerification = { verified: true; evidence: string } | { verified: false; existing?: false; reason: string } | { verified: false; existing: true; reason: string };

export interface ThreadSettleOptions {
  /**
   * Total time spent observing an empty thread. An empty thread is ALWAYS
   * watched for the whole window (late-attaching messages were seen live up to
   * ~10 s after the composer appeared); time spent is never itself proof of
   * emptiness - it only gives late messages the chance to appear.
   */
  maxWaitMs: number;
  /** Delay between reads while polling. */
  pollIntervalMs: number;
  /** Consecutive empty reads with unchanged thread identity required at the end of the window for EMPTY_OBSERVED (else UNKNOWN). */
  minStableEmptyReads: number;
}

export const DEFAULT_THREAD_SETTLE_OPTIONS: ThreadSettleOptions = {
  maxWaitMs: 12_000,
  pollIntervalMs: 1_500,
  minStableEmptyReads: 2
};

export interface SettledThreadHistory {
  outcome: ThreadHistoryOutcome;
  /**
   * True only when the result is a trustworthy history: messages were read
   * (EXISTING_CONVERSATION) or the thread is EMPTY_VERIFIED. False means the
   * caller MUST NOT treat the result as proof of an empty thread - and must
   * not send a FIRST_MESSAGE.
   */
  settled: boolean;
  messages: LinkedInThreadMessage[];
  shownName: string | null;
  threadUrl: string | null;
  /** Set when a non-CONNECTED account state was observed while settling; existing safety-stop handling applies. */
  blockedState: LinkedInAccountStateResult | null;
  /** Set when the thread/composer could not be verified as the intended member on some read. */
  recipientMismatch: string | null;
  /** EMPTY_VERIFIED: the verifier's evidence. EMPTY_OBSERVED: why it is not verified. */
  emptyEvidence: string | null;
  pollsUsed: number;
}

export const NO_EMPTY_VERIFIER_REASON = 'No positive empty-thread signal is available; an observed empty thread is not proof that no conversation exists.';

/**
 * The ONE settled-history algorithm shared by conversation classification
 * (ConnectionSyncService) and send-time verification (LinkedInBrowserProvider).
 *
 * Messages seen on any read are decisive (EXISTING_CONVERSATION). Empty reads
 * never end the observation early: the thread is watched for the whole window
 * so a late-attaching thread is caught. Live 2026-09-23 (connection 42): two
 * identical empty reads 1.6 s apart under "New message" were accepted as an
 * empty thread that in fact held a message - the old rule (two stable empty
 * reads = empty) is gone. At the end of the window a stable empty observation
 * is only EMPTY_OBSERVED; it becomes EMPTY_VERIFIED solely when `verifyEmpty`
 * supplies positive evidence AND one more read still shows nothing. Thread
 * identity (isNew / shownName / threadUrl) is used only to RESET stability when
 * it moves - never as evidence that the thread is empty.
 */
export async function settleThreadHistory(
  readOnce: () => Promise<ThreadReadOutcome>,
  wait: (ms: number) => Promise<void>,
  opts: ThreadSettleOptions = DEFAULT_THREAD_SETTLE_OPTIONS,
  verifyEmpty?: () => Promise<EmptyVerification>
): Promise<SettledThreadHistory> {
  const deadline = Date.now() + opts.maxWaitMs;
  let polls = 0;
  let prev: { isNew: boolean; shownName: string | null; threadUrl: string | null } | null = null;
  let stableEmptyReads = 0;
  let last: { shownName: string | null; threadUrl: string | null } = { shownName: null, threadUrl: null };
  const base = { messages: [] as LinkedInThreadMessage[], blockedState: null, recipientMismatch: null, emptyEvidence: null };

  // Returns a final result for a decisive read, or null for an empty one.
  const decisive = (outcome: ThreadReadOutcome): SettledThreadHistory | null => {
    if (outcome.kind === 'blocked') return { ...base, outcome: 'UNKNOWN', settled: false, shownName: null, threadUrl: null, blockedState: outcome.state, pollsUsed: polls };
    if (outcome.kind === 'recipient_mismatch') return { ...base, outcome: 'UNKNOWN', settled: false, shownName: null, threadUrl: null, recipientMismatch: outcome.message, pollsUsed: polls };
    if (outcome.kind === 'messages') return { ...base, outcome: 'EXISTING_CONVERSATION', settled: true, messages: outcome.messages, shownName: outcome.shownName, threadUrl: outcome.threadUrl, pollsUsed: polls };
    return null;
  };

  for (;;) {
    const outcome = await readOnce();
    polls++;
    const done = decisive(outcome);
    if (done) return done;
    if (outcome.kind !== 'empty') continue; // unreachable; keeps the type narrow

    const identityChanged =
      prev !== null &&
      (prev.isNew !== outcome.isNew ||
        (prev.shownName !== null && outcome.shownName !== null && prev.shownName !== outcome.shownName) ||
        prev.threadUrl !== outcome.threadUrl);
    prev = { isNew: outcome.isNew, shownName: outcome.shownName, threadUrl: outcome.threadUrl };
    stableEmptyReads = identityChanged ? 1 : stableEmptyReads + 1;
    last = { shownName: outcome.shownName, threadUrl: outcome.threadUrl };

    if (Date.now() >= deadline) break;
    await wait(opts.pollIntervalMs);
  }

  const observed = { ...base, shownName: last.shownName, threadUrl: last.threadUrl, pollsUsed: polls };
  if (stableEmptyReads < opts.minStableEmptyReads) return { ...observed, outcome: 'UNKNOWN', settled: false };
  if (!verifyEmpty) return { ...observed, outcome: 'EMPTY_OBSERVED', settled: false, emptyEvidence: NO_EMPTY_VERIFIER_REASON };

  const verification = await verifyEmpty();
  // Positive evidence of an existing conversation overrides the empty page: never "empty", never "never contacted".
  if (!verification.verified && verification.existing) return { ...observed, outcome: 'EXISTING_CONVERSATION', settled: false, emptyEvidence: verification.reason };
  if (!verification.verified) return { ...observed, outcome: 'EMPTY_OBSERVED', settled: false, emptyEvidence: verification.reason };
  // The verifier's evidence must still agree with the thread itself: one more read after it.
  const confirm = await readOnce();
  polls++;
  const done = decisive(confirm);
  if (done) return done;
  if (confirm.kind === 'empty' && (confirm.isNew !== prev?.isNew || confirm.threadUrl !== prev?.threadUrl)) {
    return { ...observed, outcome: 'UNKNOWN', settled: false, pollsUsed: polls };
  }
  return { ...observed, outcome: 'EMPTY_VERIFIED', settled: true, emptyEvidence: verification.evidence, pollsUsed: polls };
}
