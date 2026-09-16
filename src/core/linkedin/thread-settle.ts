import type { LinkedInAccountStateResult } from '../../shared/types/linkedin';
import type { LinkedInThreadMessage } from '../providers';

/**
 * One raw read of a conversation thread, taken from wherever the caller's
 * `readOnce` looked (the real provider re-inspects the live DOM; a fake
 * inspects canned data). The settler below never looks at a browser itself -
 * it only decides, from a sequence of these, whether an empty result can be
 * trusted.
 */
export type ThreadReadOutcome =
  /** The account state stopped being CONNECTED (challenge, login, etc.) while settling. */
  | { kind: 'blocked'; state: LinkedInAccountStateResult }
  /** The open thread/composer could not be tied to the intended member on this read. */
  | { kind: 'recipient_mismatch'; message: string }
  /** At least one message was read. Decisive: history is not empty, no further reads are needed. */
  | { kind: 'messages'; messages: LinkedInThreadMessage[]; shownName: string | null; isNew: boolean; threadUrl: string | null }
  /** Nothing was read this time. On its own this proves nothing - see settleThreadHistory. */
  | { kind: 'empty'; shownName: string | null; isNew: boolean; threadUrl: string | null };

export interface ThreadSettleOptions {
  /** Hard cap on total time spent polling for a stable empty result. */
  maxWaitMs: number;
  /** Delay between reads while polling. */
  pollIntervalMs: number;
  /** Consecutive empty reads, with unchanged thread identity, required before "empty" is trusted. */
  minStableEmptyReads: number;
}

/**
 * Conservative default: two empty reads 1.5s apart is enough for LinkedIn's
 * async thread attachment to have caught up in practice (see the live
 * defect this exists to fix - 1/2/20-message threads appearing seconds
 * after an initial empty read); the 10s cap keeps a still-unresolved thread
 * from stalling the scheduler or a send indefinitely - it is reported
 * UNCLEAR instead.
 */
export const DEFAULT_THREAD_SETTLE_OPTIONS: ThreadSettleOptions = {
  maxWaitMs: 10_000,
  pollIntervalMs: 1_500,
  minStableEmptyReads: 2
};

export interface SettledThreadHistory {
  /**
   * True only when the result below can be trusted: either messages were
   * found (always decisive), or emptiness was confirmed by
   * `minStableEmptyReads` consecutive reads against a stable thread
   * identity. False means the caller MUST NOT treat this as proof of an
   * empty thread - and must not send a FIRST_MESSAGE.
   */
  settled: boolean;
  messages: LinkedInThreadMessage[];
  shownName: string | null;
  threadUrl: string | null;
  /** Set when a non-CONNECTED account state was observed while settling; existing safety-stop handling applies. */
  blockedState: LinkedInAccountStateResult | null;
  /** Set when the thread/composer could not be verified as the intended member on some read. */
  recipientMismatch: string | null;
  pollsUsed: number;
}

/**
 * The ONE settled-history algorithm shared by conversation classification
 * (ConnectionSyncService) and FIRST_MESSAGE send-time verification
 * (LinkedInBrowserProvider). An initial empty read is never trusted by
 * itself: LinkedIn attaches an existing thread to a freshly opened composer
 * asynchronously, so a same-tick read can miss it. `readOnce` is called
 * repeatedly (bounded) until either messages are seen (decisive) or the
 * empty result is stable across consecutive reads with the same thread
 * identity (isNew / shownName). If the identity changes mid-settle (e.g. a
 * "New message" compose resolves into an existing thread), the stability
 * count resets so the next read is judged against the newly resolved
 * thread, never against the stale one.
 */
export async function settleThreadHistory(readOnce: () => Promise<ThreadReadOutcome>, wait: (ms: number) => Promise<void>, opts: ThreadSettleOptions = DEFAULT_THREAD_SETTLE_OPTIONS): Promise<SettledThreadHistory> {
  const deadline = Date.now() + opts.maxWaitMs;
  let polls = 0;
  let prevIsNew: boolean | null = null;
  let prevShownName: string | null = null;
  let stableEmptyReads = 0;

  for (;;) {
    const outcome = await readOnce();
    polls++;

    if (outcome.kind === 'blocked') {
      return { settled: false, messages: [], shownName: null, threadUrl: null, blockedState: outcome.state, recipientMismatch: null, pollsUsed: polls };
    }
    if (outcome.kind === 'recipient_mismatch') {
      return { settled: false, messages: [], shownName: null, threadUrl: null, blockedState: null, recipientMismatch: outcome.message, pollsUsed: polls };
    }
    if (outcome.kind === 'messages') {
      return { settled: true, messages: outcome.messages, shownName: outcome.shownName, threadUrl: outcome.threadUrl, blockedState: null, recipientMismatch: null, pollsUsed: polls };
    }

    // Empty read: trust it only once the thread identity has stopped moving and repeated.
    const identityChanged = prevIsNew !== null && (prevIsNew !== outcome.isNew || (prevShownName !== null && outcome.shownName !== null && prevShownName !== outcome.shownName));
    prevIsNew = outcome.isNew;
    prevShownName = outcome.shownName;
    stableEmptyReads = identityChanged ? 1 : stableEmptyReads + 1;

    if (stableEmptyReads >= opts.minStableEmptyReads) {
      return { settled: true, messages: [], shownName: outcome.shownName, threadUrl: outcome.threadUrl, blockedState: null, recipientMismatch: null, pollsUsed: polls };
    }
    if (Date.now() >= deadline) {
      return { settled: false, messages: [], shownName: outcome.shownName, threadUrl: outcome.threadUrl, blockedState: null, recipientMismatch: null, pollsUsed: polls };
    }
    await wait(opts.pollIntervalMs);
  }
}
