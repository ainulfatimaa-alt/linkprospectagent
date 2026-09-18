import { describe, expect, it } from 'vitest';
import {
  classifyComposerResidue,
  clickProvablyNotDispatched,
  DEFAULT_COMPOSER_SETTLE_OPTIONS,
  redactReadback,
  settleComposer,
  type ComposerReadOutcome,
  type ComposerSettleOptions
} from '../src/core/linkedin/composer-settle';
import { canonicalMessageText, composerReadbackDiff } from '../src/core/linkedin/linkedin-dom';
import type { LinkedInAccountState, LinkedInAccountStateResult } from '../src/shared/types/linkedin';

const OPTS: ComposerSettleOptions = { maxWaitMs: 10_000, pollIntervalMs: 0, minStableReads: 2 };
const noWait = async (): Promise<void> => undefined;
const realWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const state = (s: LinkedInAccountState): LinkedInAccountStateResult => ({
  state: s,
  isAuthenticated: s === 'CONNECTED',
  currentUrl: 'https://www.linkedin.com/messaging/',
  reason: `fake ${s}`,
  detectedAt: '2026-09-18T00:00:00.000Z'
});
const present = (identity: string, text = '', editable = true): ComposerReadOutcome => ({ kind: 'present', identity, editable, text });
const missing = (): ComposerReadOutcome => ({ kind: 'missing' });

const DRAFT = 'Hi Jane - I noticed your team is hiring estimators in Dubai. Worth a quick look at how we price fit-out packages?';
/** The ESC byte Playwright wraps its call log in; built here so no control character sits in this source file. */
const ESC = String.fromCharCode(27);

/**
 * Live defect this exists to fix (2026-09-17): LinkedIn hydrates the compose
 * route after the thread attaches and replaces the composer (and the Send
 * button). One attempt clicked a pre-hydration Send button (live message 624);
 * the next typed into a composer that had just been swapped out (message 625).
 */
describe('settleComposer (the one composer-settle algorithm)', () => {
  it('1. the same visible, editable composer on two consecutive reads settles', async () => {
    const reads = [present('a'), present('a')];
    const result = await settleComposer(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.identity).toBe('a');
    expect(result.pollsUsed).toBe(2);
    expect(result.replacements).toBe(0);
  });

  it('1b. one observation is never enough - the confirming read really happens', async () => {
    let reads = 0;
    const result = await settleComposer(
      async () => {
        reads++;
        return present('a');
      },
      noWait,
      OPTS
    );
    expect(result.settled).toBe(true);
    expect(reads).toBe(2);
  });

  it('2. a replacement between reads resets stability; the NEW node needs its own confirmation', async () => {
    const reads = [present('a'), present('b'), present('b')];
    const result = await settleComposer(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.identity).toBe('b'); // never the pre-hydration node
    expect(result.pollsUsed).toBe(3);
    expect(result.replacements).toBe(1);
  });

  it('2b. a missing or non-editable read resets stability too', async () => {
    const missingReset = [present('a'), missing(), present('a'), present('a')];
    expect((await settleComposer(async () => missingReset.shift()!, noWait, OPTS)).pollsUsed).toBe(4);
    const readOnly = [present('a'), present('a', '', false), present('a'), present('a')];
    const result = await settleComposer(async () => readOnly.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.pollsUsed).toBe(4);
  });

  it('3. a composer that never stops being replaced times out safely: settled=false, no state/recipient problem claimed', async () => {
    let i = 0;
    const result = await settleComposer(async () => present(`node-${i++}`), realWait, { maxWaitMs: 120, pollIntervalMs: 20, minStableReads: 2 });
    expect(result.settled).toBe(false);
    expect(result.blockedState).toBeNull();
    expect(result.recipientMismatch).toBeNull();
    expect(result.replacements).toBeGreaterThan(0);
  });

  it('3b. a composer that never appears also times out safely (nothing is invented)', async () => {
    const result = await settleComposer(async () => missing(), realWait, { maxWaitMs: 80, pollIntervalMs: 20, minStableReads: 2 });
    expect(result.settled).toBe(false);
    expect(result.identity).toBeNull();
    expect(result.text).toBeNull();
  });

  it('4. the recipient stops verifying while settling -> reported as a recipient mismatch, never settled', async () => {
    const reads: ComposerReadOutcome[] = [present('a'), { kind: 'recipient_mismatch', message: 'Header shows Bob B, expected Jane Doe' }];
    const result = await settleComposer(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(false);
    expect(result.recipientMismatch).toMatch(/Bob B/);
    expect(result.blockedState).toBeNull();
  });

  it('5. a challenge while settling -> the account state is handed back for the existing safety handling', async () => {
    const reads: ComposerReadOutcome[] = [present('a'), { kind: 'blocked', state: state('CHECKPOINT') }];
    const result = await settleComposer(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(false);
    expect(result.blockedState?.state).toBe('CHECKPOINT');
    expect(result.identity).toBeNull();
  });

  it('5b. the conservative defaults are the ones the live defect needs: two stable reads, bounded wait', () => {
    expect(DEFAULT_COMPOSER_SETTLE_OPTIONS.minStableReads).toBe(2);
    expect(DEFAULT_COMPOSER_SETTLE_OPTIONS.maxWaitMs).toBeGreaterThanOrEqual(5_000);
    expect(DEFAULT_COMPOSER_SETTLE_OPTIONS.pollIntervalMs).toBeGreaterThan(0);
  });
});

/**
 * The historical ambiguous attempt (live message 624) is why this function
 * exists: its Playwright log reached "performing click action", so the mouse
 * event may have been delivered and LinkedIn may have accepted the send. It
 * must never be classified as a clean, un-dispatched failure.
 */
describe('clickProvablyNotDispatched (a clean FAILED needs proof that no click happened)', () => {
  /** The shape of the call log stored on live message 624, ANSI codes included, as Playwright emits them. */
  const MESSAGE_624_LOG = [
    'Send could not be clicked: TimeoutError: locator.click: Timeout 5000ms exceeded.',
    `Call log: ${ESC}[2m  - waiting for locator('div.msg-form__contenteditable[contenteditable="true"]').visible().first()`,
    '  - locator resolved to <button type="submit" class="msg-form__send-button artdeco-button">Send</button>',
    '  - attempting click action',
    '  - waiting for element to be visible, enabled and stable',
    '  - element is visible, enabled and stable',
    '  - scrolling into view if needed',
    '  - done scrolling',
    '  - performing click action'
  ].join('\n');

  it('26. the message-624 log reached "performing click action" -> NOT provably un-dispatched (bounded confirmation required)', () => {
    expect(clickProvablyNotDispatched(MESSAGE_624_LOG)).toBe(false);
  });

  it('26b. "performing click action" wins even though the same log contains the actionability-wait phrases', () => {
    expect(MESSAGE_624_LOG).toContain('waiting for element to be visible, enabled and stable');
    expect(MESSAGE_624_LOG).toContain('done scrolling');
    expect(clickProvablyNotDispatched(MESSAGE_624_LOG)).toBe(false);
  });

  it('14. a click that never got past the actionability wait IS provably un-dispatched (a clean FAILED stays possible)', () => {
    expect(clickProvablyNotDispatched("TimeoutError: locator.click: Timeout 5000ms exceeded.\n  - waiting for locator('button')\n  - waiting for element to be visible, enabled and stable")).toBe(true);
    expect(clickProvablyNotDispatched('locator resolved to <button disabled>Send</button>\n  - element is not enabled')).toBe(true);
    expect(clickProvablyNotDispatched('  - <div class="overlay"> intercepts pointer events\n  - retrying click action')).toBe(true);
    expect(clickProvablyNotDispatched('  - scrolling into view if needed\n  - done scrolling')).toBe(true);
  });

  it('15. anything unrecognised is treated as possibly dispatched (it never guesses towards "not sent")', () => {
    expect(clickProvablyNotDispatched('Error: something nobody has seen before')).toBe(false);
    expect(clickProvablyNotDispatched('')).toBe(false);
    expect(clickProvablyNotDispatched('performing click action')).toBe(false);
  });

  it('15b. ANSI colour codes in the call log cannot hide the decisive phase', () => {
    expect(clickProvablyNotDispatched(`${ESC}[2m  - perform${ESC}[22ming click action`)).toBe(false);
    expect(clickProvablyNotDispatched(`${ESC}[2m  - waiting for element to be visible, enabled and stable${ESC}[22m`)).toBe(true);
  });
});

/**
 * Residue classification is what keeps a hydration failure transient: our own
 * half-typed draft is ours to discard, whereas text we did not write still
 * parks the prospect (COMPOSER_NOT_EMPTY) exactly as before.
 */
describe('classifyComposerResidue (whose text is in the composer?)', () => {
  it('empty and whitespace-only composers are empty', () => {
    expect(classifyComposerResidue('', DRAFT).residue).toBe('empty');
    expect(classifyComposerResidue('   \n   ', DRAFT).residue).toBe('empty');
  });

  it('the exact draft (including canonically equivalent spellings) is already prepared - never retyped', () => {
    expect(classifyComposerResidue(DRAFT, DRAFT).residue).toBe('prepared');
    expect(classifyComposerResidue(DRAFT.replace(/ /g, ' '), DRAFT).residue).toBe('prepared');
    expect(classifyComposerResidue(`  ${DRAFT}\n`, DRAFT).residue).toBe('prepared');
  });

  it('truncated, extra and duplicated copies of THIS draft are our own residue', () => {
    expect(classifyComposerResidue(DRAFT.slice(0, 30), DRAFT).residue).toBe('own_partial');
    expect(classifyComposerResidue(`${DRAFT} and one more thing`, DRAFT).residue).toBe('own_partial');
    expect(classifyComposerResidue(`${DRAFT}${DRAFT}`, DRAFT).residue).toBe('own_partial');
  });

  it('unrelated text is foreign and must not be touched', () => {
    expect(classifyComposerResidue('hey, are you around later?', DRAFT).residue).toBe('foreign');
    expect(classifyComposerResidue(DRAFT.replace('Dubai', 'Riyadh'), DRAFT).residue).toBe('foreign');
  });
});

describe('redactReadback (diagnostics without the message)', () => {
  it('reports the mismatch category and first difference, and never the message text', () => {
    const partial = DRAFT.slice(0, 40);
    const redacted = redactReadback(composerReadbackDiff(partial, DRAFT));
    expect(redacted.category).toBe('truncated');
    // The diff is canonical, so the two texts agree up to the end of the canonicalised partial (trailing space trimmed).
    expect(redacted.firstDiffIndex).toBe(canonicalMessageText(partial).length);
    expect(redacted.canonicalActualLength).toBe(canonicalMessageText(partial).length);
    expect(redacted.canonicalExpectedLength).toBe(DRAFT.length);
    const serialised = JSON.stringify(redacted);
    // The only content-derived fields are U+xxxx code-point escapes: no readable fragment of the draft survives.
    expect(serialised).not.toContain('Jane');
    expect(serialised).not.toContain('Dubai');
    expect(serialised).not.toContain(DRAFT.slice(0, 12));
    for (const around of [redacted.expectedAround, redacted.actualAround]) {
      if (around !== null && around !== undefined) expect(String(around)).toMatch(/^(U\+[0-9A-F]{4})( U\+[0-9A-F]{4})*$/);
    }
  });

  it('a matching readback carries no content window at all', () => {
    const redacted = redactReadback(composerReadbackDiff(DRAFT, DRAFT));
    expect(redacted).toMatchObject({ category: 'match', matches: true, firstDiffIndex: -1, expectedAround: null, actualAround: null });
  });
});
