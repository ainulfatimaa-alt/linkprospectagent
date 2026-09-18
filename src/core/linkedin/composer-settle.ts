import type { LinkedInAccountStateResult } from '../../shared/types/linkedin';
import { composerReadbackDiff, type ComposerReadbackDiff } from './linkedin-dom';

/**
 * One raw observation of the message composer, taken from wherever the
 * caller's `readOnce` looked (the real provider re-resolves the live DOM
 * with semantic locators on every read; a fake inspects canned data). The
 * settler below never touches a browser: it only decides, from a sequence
 * of observations, whether the composer LinkedIn currently shows has
 * stopped being replaced by hydration and may be typed into.
 */
export type ComposerReadOutcome =
  /** The account state stopped being CONNECTED (challenge, login, ...) while settling. */
  | { kind: 'blocked'; state: LinkedInAccountStateResult }
  /** The messaging surface could not be tied to the intended member on this read. */
  | { kind: 'recipient_mismatch'; message: string }
  /** No visible composer exists on this read (hydration in progress, overlay closed, ...). */
  | { kind: 'missing' }
  /**
   * A visible composer exists. `identity` is a token that changes whenever
   * LinkedIn replaces the node (see LinkedInBrowserProvider.composerIdentity);
   * `editable` reflects contenteditable/enabled state; `text` is its current
   * visible text.
   */
  | { kind: 'present'; identity: string; editable: boolean; text: string };

export interface ComposerSettleOptions {
  /** Hard cap on total time spent waiting for a stable composer. */
  maxWaitMs: number;
  /** Delay between reads. */
  pollIntervalMs: number;
  /** Consecutive reads with the same identity, visible and editable, required before typing is allowed. */
  minStableReads: number;
}

/**
 * Conservative default: LinkedIn's compose route renders a first composer,
 * then hydrates and may replace it (and the Send button) a few seconds later
 * - the live defect of 2026-09-17 (Send click hung on a pre-hydration
 * button; the next attempt typed into a composer that had just been
 * replaced). Two identical reads 1.2 s apart is enough for that replacement
 * to have happened; the 8 s cap keeps a page that never settles from
 * stalling the scheduler - it is reported as a transient block instead.
 */
export const DEFAULT_COMPOSER_SETTLE_OPTIONS: ComposerSettleOptions = {
  maxWaitMs: 8_000,
  pollIntervalMs: 1_200,
  minStableReads: 2
};

export interface SettledComposer {
  /** True only when `minStableReads` consecutive reads saw the same visible, editable composer. */
  settled: boolean;
  /** Identity of the composer that settled (the caller must re-resolve and compare before typing). */
  identity: string | null;
  /** Text seen in the settled composer on the last read. */
  text: string | null;
  blockedState: LinkedInAccountStateResult | null;
  recipientMismatch: string | null;
  pollsUsed: number;
  /** How many times the composer node changed during the settle window. */
  replacements: number;
}

/**
 * The one composer-settle algorithm. Nothing captured before hydration is
 * trusted: each read re-resolves the composer; stability counts only
 * consecutive reads with the SAME identity that are visible and editable.
 * A replacement (identity change) or a missing/non-editable read resets the
 * count and polling continues inside the bounded window. Challenge states
 * and recipient mismatches stop immediately so the existing safety handling
 * applies.
 */
export async function settleComposer(readOnce: () => Promise<ComposerReadOutcome>, wait: (ms: number) => Promise<void>, opts: ComposerSettleOptions = DEFAULT_COMPOSER_SETTLE_OPTIONS): Promise<SettledComposer> {
  const deadline = Date.now() + opts.maxWaitMs;
  let polls = 0;
  let stable = 0;
  let lastIdentity: string | null = null;
  let lastText: string | null = null;
  let replacements = 0;

  for (;;) {
    const outcome = await readOnce();
    polls++;

    if (outcome.kind === 'blocked') {
      return { settled: false, identity: null, text: null, blockedState: outcome.state, recipientMismatch: null, pollsUsed: polls, replacements };
    }
    if (outcome.kind === 'recipient_mismatch') {
      return { settled: false, identity: null, text: null, blockedState: null, recipientMismatch: outcome.message, pollsUsed: polls, replacements };
    }
    if (outcome.kind === 'missing' || !outcome.editable) {
      // Nothing usable right now: whatever was counted before no longer holds.
      if (outcome.kind === 'present' && lastIdentity !== null && outcome.identity !== lastIdentity) replacements++;
      stable = 0;
      lastIdentity = outcome.kind === 'present' ? outcome.identity : null;
      lastText = null;
    } else {
      if (lastIdentity !== null && outcome.identity !== lastIdentity) {
        replacements++;
        stable = 1; // this read counts for the NEW node only
      } else {
        stable++;
      }
      lastIdentity = outcome.identity;
      lastText = outcome.text;
      if (stable >= opts.minStableReads) {
        return { settled: true, identity: outcome.identity, text: outcome.text, blockedState: null, recipientMismatch: null, pollsUsed: polls, replacements };
      }
    }

    if (Date.now() >= deadline) {
      return { settled: false, identity: lastIdentity, text: lastText, blockedState: null, recipientMismatch: null, pollsUsed: polls, replacements };
    }
    await wait(opts.pollIntervalMs);
  }
}

/**
 * What the composer currently holds, relative to the exact draft:
 *  - `empty`:       nothing to preserve, the draft can be typed;
 *  - `prepared`:    exactly this draft is already there (an earlier attempt
 *                   typed it); it is NOT typed again;
 *  - `own_partial`: text that only our own interrupted fill/type can have
 *                   produced (a truncated prefix, the draft plus a tail, or
 *                   the draft twice) - our residue, safe for us to discard;
 *  - `foreign`:     text unrelated to this draft. Someone (or something) else
 *                   put it there; it is never touched and the send is parked.
 */
export type ComposerResidue = 'empty' | 'prepared' | 'own_partial' | 'foreign';

/**
 * Classify the composer's current text. The categories come from the shared,
 * canonicalising readback diff, so "truncated / extra / duplicate" - the three
 * shapes a half-finished `fill` or Shift+Enter type run leaves behind - are
 * recognised as OUR residue, while genuinely different text stays foreign.
 *
 * This is what stops a transient hydration failure from being punished on the
 * next cycle: our own leftover half-draft is cleared and retyped, whereas
 * COMPOSER_NOT_EMPTY (which parks the prospect for review) is reserved for
 * text we did not write.
 */
export function classifyComposerResidue(existing: string, expected: string): { residue: ComposerResidue; diff: ComposerReadbackDiff } {
  const diff = composerReadbackDiff(existing, expected);
  const residue: ComposerResidue =
    diff.category === 'match' ? 'prepared' : diff.category === 'empty' ? 'empty' : diff.category === 'different' ? 'foreign' : 'own_partial';
  return { residue, diff };
}

/**
 * The trace-safe projection of a readback diff: the mismatch category, how far
 * the two texts agreed and the code-point escapes of the few characters around
 * that point. Message text itself never leaves this function - `expectedAround`
 * / `actualAround` are at most seven characters rendered as `U+xxxx` escapes by
 * `composerReadbackDiff`, which is what makes the diagnostics readable in the
 * activity trace without putting a private message in the log.
 */
export function redactReadback(diff: ComposerReadbackDiff): Record<string, unknown> {
  return {
    category: diff.category,
    matches: diff.matches,
    firstDiffIndex: diff.firstDiffIndex,
    canonicalExpectedLength: diff.canonicalExpectedLength,
    canonicalActualLength: diff.canonicalActualLength,
    expectedAround: diff.expectedAround,
    actualAround: diff.actualAround
  };
}

/**
 * Decide, from Playwright's error text for a `click()` that threw, whether
 * the click can be PROVEN not to have been dispatched. Playwright's call log
 * reports its phases in order; a click that only ever "waited for element to
 * be visible, enabled and stable" (or never resolved the locator) never
 * reached the mouse. Anything that got to "performing click action" - or any
 * error whose log cannot be read - may have reached LinkedIn and must be
 * treated as possibly sent. Pure and unit-tested; never guesses towards
 * "not sent".
 */
export function clickProvablyNotDispatched(errorDetail: string): boolean {
  // Strip the ANSI colour codes Playwright embeds in its call log.
  // eslint-disable-next-line no-control-regex
  const text = errorDetail.replace(/\u001b\[[0-9;]*m/g, '');
  // Playwright only dispatches mouse events in the "performing click action" phase; once that line is present
  // (attempt 1 on 2026-09-17 ended exactly there) the click may have reached LinkedIn.
  if (/performing click action/i.test(text)) return false;
  // Everything before that phase - locator resolution, actionability waits, scroll, hit-target checks and
  // "retrying click action" - happens without any mouse event.
  if (/waiting for element to be visible, enabled and stable|waiting for locator|locator resolved to|element is not (visible|enabled|attached)|intercepts pointer events|retrying click action|scrolling into view|done scrolling/i.test(text)) return true;
  return false;
}
