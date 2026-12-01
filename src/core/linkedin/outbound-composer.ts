import type { LinkedInAccountStateResult } from '../../shared/types/linkedin';
import type { SendBlockReason, SendFailureCode, SendUncertainCode } from '../../shared/types/outreach';
import { LINKEDIN_CHALLENGE_STATES } from '../../shared/types/linkedin';
import { messageTextMatches } from './linkedin-dom';
import {
  classifyComposerResidue,
  clickProvablyNotDispatched,
  DEFAULT_COMPOSER_SETTLE_OPTIONS,
  redactReadback,
  settleComposer,
  type ComposerReadOutcome,
  type ComposerSettleOptions
} from './composer-settle';

/** What the current, freshly resolved composer looks like right now. */
export interface ComposerSnapshot {
  /** Changes whenever LinkedIn replaces the node (see LinkedInBrowserProvider.composerIdentity). */
  identity: string;
  editable: boolean;
  text: string;
}

/**
 * The live messaging surface as the send sequence needs it. Every call
 * re-resolves against the CURRENT DOM with semantic locators; nothing here
 * hands back a node to be held across LinkedIn's hydration. The real
 * implementation binds Playwright (LinkedInBrowserProvider); tests script it.
 */
export interface ComposerSurface {
  /** Account state right now (challenge detection on every poll). */
  accountState(): Promise<LinkedInAccountStateResult>;
  /** The visible composer right now, or null when none exists on this read. */
  resolveComposer(): Promise<ComposerSnapshot | null>;
  /** Recipient / thread identity check against the current surface. */
  verifyRecipient(): Promise<{ ok: true } | { ok: false; message: string }>;
  /** Fill the composer resolved by the most recent resolveComposer(). May throw (element replaced, not visible...). */
  fill(text: string): Promise<void>;
  /** Keyboard fallback into that same composer. May throw. */
  typeFallback(text: string): Promise<void>;
  /** Best-effort clear of the current composer (never sends). */
  clear(): Promise<void>;
  /** The Send control of the CURRENT surface: null when absent, else its state. */
  resolveSendButton(): Promise<{ visible: boolean; enabled: boolean } | null>;
  /** One click on the Send control resolved by the most recent resolveSendButton(). May throw (timeout, closed browser). */
  clickSend(): Promise<void>;
  /** Visible message bodies of the open thread right now. */
  threadBodies(): Promise<string[]>;
  /** LinkedIn's own "not sent" failure UI is visible. */
  sendFailureVisible(): Promise<boolean>;
  /** Optional trace hook. */
  trace?(step: string, detail?: Record<string, unknown>): void;
}

export interface ComposerSendOptions {
  settle?: ComposerSettleOptions;
  /** Total time to look for confirmation after the click. */
  confirmationWaitMs?: number;
  confirmationPollMs?: number;
  /** Injected for tests. */
  wait?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Emergency stop, consulted before typing and again immediately before the click. Throwing counts as ON. */
  isEmergencyStopOn?: () => boolean;
}

export type ComposerSendResult =
  | { outcome: 'BLOCKED'; code: SendBlockReason; message: string; accountState: LinkedInAccountStateResult }
  | { outcome: 'FAILED'; code: SendFailureCode; message: string; accountState: LinkedInAccountStateResult }
  | { outcome: 'UNCERTAIN'; code: SendUncertainCode; message: string; accountState: LinkedInAccountStateResult; submittedAt: string }
  | { outcome: 'CONFIRMED'; message: string; accountState: LinkedInAccountStateResult; submittedAt: string; confirmedAt: string };

const UNSTABLE_MESSAGE = 'The LinkedIn message composer kept changing while the page finished loading; nothing was typed or sent. It will be tried again on a later cycle.';

/**
 * Steps 6-8 of an outbound send, after the conversation and its settled
 * history have been verified:
 *
 *  6a. settle the composer (bounded; two consecutive reads of the SAME
 *      visible, editable node) - a composer captured before LinkedIn's
 *      hydration is never typed into;
 *  6b. re-resolve immediately before filling; fill the exact draft; re-resolve
 *      again and verify the exact text on whatever composer exists NOW. If
 *      LinkedIn replaced the node meanwhile, the text must have survived in
 *      the replacement; it is never typed a second time into an uncertain
 *      composer;
 *  7.  re-check account state and recipient, re-resolve the composer (text
 *      still exact) and the Send control fresh, then click exactly once;
 *  8.  a click that threw is a clean FAILED only when Playwright's log proves
 *      no mouse event was dispatched; otherwise the bounded confirmation read
 *      runs and the outcome is CONFIRMED (exact text in the thread), FAILED
 *      (LinkedIn's own failure UI) or - by default - UNCERTAIN.
 *
 * Pre-click instability is a transient BLOCK (COMPOSER_UNSTABLE), never a
 * FAILED send: no send action happened. Whenever such an attempt is abandoned
 * after the fill began, our own half-typed text is discarded from the composer
 * that is on screen (see discardOwnResidue) so the next cycle does not read it
 * as foreign text and park the prospect.
 */
export async function runComposerSend(surface: ComposerSurface, body: string, options: ComposerSendOptions = {}): Promise<ComposerSendResult> {
  const wait = options.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => new Date());
  const settleOpts = options.settle ?? DEFAULT_COMPOSER_SETTLE_OPTIONS;
  const trace = (step: string, detail?: Record<string, unknown>): void => surface.trace?.(step, detail);
  let stateNow = await surface.accountState();
  const blocked = (code: SendBlockReason, message: string): ComposerSendResult => ({ outcome: 'BLOCKED', code, message, accountState: stateNow });
  const failed = (code: SendFailureCode, message: string): ComposerSendResult => ({ outcome: 'FAILED', code, message, accountState: stateNow });
  const blockedForState = (state: LinkedInAccountStateResult, when: string): ComposerSendResult => ({ outcome: 'BLOCKED', code: blockCodeForState(state.state), message: `LinkedIn state was ${state.state} ${when}; nothing was sent. (${state.reason})`, accountState: state });
  /**
   * Give up this attempt once our own text may be sitting in a composer we no
   * longer trust: discard that residue (best effort, recipient re-verified)
   * and report the transient block. Nothing is sent and nothing is retyped.
   */
  const unstableAfterFill = async (step: string): Promise<ComposerSendResult> => {
    await discardOwnResidue(surface, body, trace, step);
    return blocked('COMPOSER_UNSTABLE', UNSTABLE_MESSAGE);
  };

  const stopped = (): boolean => {
    if (!options.isEmergencyStopOn) return false;
    try {
      return options.isEmergencyStopOn();
    } catch {
      return true;
    }
  };
  if (stopped()) return blocked('AUTOMATION_PAUSED', 'The emergency stop is ON; nothing was typed or sent.');

  // 6a. settle
  let poll = 0;
  const readOnce = async (): Promise<ComposerReadOutcome> => {
    const i = poll++;
    const state = await surface.accountState();
    if (state.state !== 'CONNECTED') return { kind: 'blocked', state };
    const snap = await surface.resolveComposer();
    if (!snap) {
      trace(`6a:composer:poll${i}`, { present: false });
      return { kind: 'missing' };
    }
    const recipient = await surface.verifyRecipient();
    if (!recipient.ok) return { kind: 'recipient_mismatch', message: recipient.message };
    trace(`6a:composer:poll${i}`, { present: true, identity: snap.identity, editable: snap.editable, chars: snap.text.length });
    return { kind: 'present', identity: snap.identity, editable: snap.editable, text: snap.text };
  };
  const settled = await settleComposer(readOnce, wait, settleOpts);
  if (settled.blockedState) return blockedForState(settled.blockedState, 'while waiting for the message composer to settle');
  if (settled.recipientMismatch) return blocked('RECIPIENT_MISMATCH', settled.recipientMismatch);
  if (!settled.settled || !settled.identity) {
    trace('6a:composer-unsettled', { pollsUsed: settled.pollsUsed, replacements: settled.replacements });
    return blocked('COMPOSER_UNSTABLE', UNSTABLE_MESSAGE);
  }
  let identity = settled.identity;

  // 6b. re-resolve immediately before filling
  let fresh = await surface.resolveComposer();
  if (!fresh || fresh.identity !== identity || !fresh.editable) {
    trace('6b:replaced-before-fill', { expected: identity, found: fresh?.identity ?? null });
    return blocked('COMPOSER_UNSTABLE', UNSTABLE_MESSAGE);
  }
  const prefill = classifyComposerResidue(fresh.text, body);
  trace('6b:composer-prefill', { residue: prefill.residue, ...redactReadback(prefill.diff) });
  if (prefill.residue === 'foreign') return blocked('COMPOSER_NOT_EMPTY', 'The composer already contains text that is not this draft; it was left untouched and nothing was sent.');
  if (prefill.residue === 'own_partial') {
    // Half of this draft, left by an interrupted attempt. It is ours, so it is discarded (recipient re-verified first)
    // rather than parked as COMPOSER_NOT_EMPTY - a hydration failure must not cost the prospect a review flag. If it
    // cannot be handed back clean, the attempt stays transient and nothing is typed.
    const discarded = await discardOwnResidue(surface, body, trace, '6b:residue-before-fill');
    if (discarded !== 'cleared') {
      trace('6b:residue-not-cleared', { discarded });
      return blocked('COMPOSER_UNSTABLE', UNSTABLE_MESSAGE);
    }
    const reread = await surface.resolveComposer();
    if (!reread || reread.identity !== identity || !reread.editable) {
      trace('6b:replaced-after-discard', { expected: identity, found: reread?.identity ?? null });
      return blocked('COMPOSER_UNSTABLE', UNSTABLE_MESSAGE);
    }
  }
  if (prefill.residue !== 'prepared') {
    let fillError: string | null = null;
    try {
      await surface.fill(body);
    } catch (err) {
      fillError = describe(err);
    }
    let after = await surface.resolveComposer();
    trace('6b:after-fill', {
      error: fillError,
      identity: after?.identity ?? null,
      replaced: after ? after.identity !== identity : null,
      ...(after ? redactReadback(classifyComposerResidue(after.text, body).diff) : {})
    });
    if (!after) return await unstableAfterFill('6b:residue-composer-gone');
    if (after.identity !== identity) {
      // LinkedIn replaced the composer during/after typing: the text either survived in the new node or it did not.
      // Never type again into a composer we did not settle.
      if (messageTextMatches(after.text, body)) identity = after.identity;
      else return await unstableAfterFill('6b:residue-replaced-mid-fill');
    } else if (!messageTextMatches(after.text, body)) {
      // Same node, text not as expected: one keyboard fallback into the SAME node, then verify again on the live DOM.
      if (after.text.trim().length > 0) await surface.clear().catch(() => undefined);
      const same = await surface.resolveComposer();
      if (!same || same.identity !== identity) return await unstableAfterFill('6b:residue-replaced-before-retype');
      let typeError: string | null = null;
      try {
        await surface.typeFallback(body);
      } catch (err) {
        typeError = describe(err);
      }
      after = await surface.resolveComposer();
      trace('6b:after-type', {
        error: typeError,
        identity: after?.identity ?? null,
        ...(after ? redactReadback(classifyComposerResidue(after.text, body).diff) : {})
      });
      if (!after || after.identity !== identity) return await unstableAfterFill('6b:residue-replaced-after-retype');
      if (!messageTextMatches(after.text, body)) {
        await surface.clear().catch(() => undefined);
        return failed('COMPOSER_TEXT_MISMATCH', `The composer did not contain the exact message${typeError ? ` (${typeError.slice(0, 120)})` : ''}; nothing was sent.`);
      }
    }
  }

  // 7. fresh state, recipient, composer and Send control right before the click
  stateNow = await surface.accountState();
  if (stateNow.state !== 'CONNECTED') {
    await surface.clear().catch(() => undefined);
    return blockedForState(stateNow, 'right before Send');
  }
  const recipient = await surface.verifyRecipient();
  if (!recipient.ok) {
    await surface.clear().catch(() => undefined);
    return blocked('RECIPIENT_MISMATCH', recipient.message);
  }
  fresh = await surface.resolveComposer();
  if (!fresh || fresh.identity !== identity) {
    trace('7:replaced-before-send', { expected: identity, found: fresh?.identity ?? null });
    return await unstableAfterFill('7:residue-replaced-before-send');
  }
  if (!messageTextMatches(fresh.text, body)) {
    trace('7:composer-mismatch', { chars: fresh.text.length });
    return failed('COMPOSER_TEXT_MISMATCH', 'The composer does not contain exactly one copy of the message; nothing was sent.');
  }
  const button = await surface.resolveSendButton();
  trace('7:send-button', { present: button !== null, visible: button?.visible ?? false, enabled: button?.enabled ?? false });
  if (!button || !button.visible || !button.enabled) {
    await surface.clear().catch(() => undefined);
    return failed('SEND_CONTROL_UNAVAILABLE', 'The Send control was not available or was disabled.');
  }

  if (stopped()) {
    trace('7:emergency-stop');
    await surface.clear().catch(() => undefined);
    return blocked('AUTOMATION_PAUSED', 'The emergency stop was switched on while the message was being prepared; nothing was sent.');
  }

  // 8. click exactly once
  const submittedAt = now().toISOString();
  trace('7:send-click');
  try {
    await surface.clickSend();
  } catch (err) {
    const detail = describe(err);
    if (/closed/i.test(detail)) return { outcome: 'UNCERTAIN', code: 'BROWSER_LOST_AFTER_SUBMIT', message: 'The browser closed while clicking Send.', accountState: { ...stateNow, state: 'DISCONNECTED', isAuthenticated: false }, submittedAt };
    if (clickProvablyNotDispatched(detail)) {
      trace('7:click-not-dispatched', { detail: detail.slice(0, 160) });
      await surface.clear().catch(() => undefined);
      return failed('SEND_CONTROL_UNAVAILABLE', `Send could not be clicked: ${detail.slice(0, 200)}`);
    }
    // The click may have reached LinkedIn: from here on nothing may be called a clean failure.
    trace('7:click-timeout', { detail: detail.slice(0, 160) });
  }
  return awaitConfirmation(surface, body, submittedAt, options.confirmationWaitMs ?? 25_000, options.confirmationPollMs ?? 500, wait, now);
}

/**
 * Hand a composer back empty when an attempt is abandoned, so the next cycle
 * sees a clean surface instead of our own half-typed draft (which would
 * otherwise read as COMPOSER_NOT_EMPTY and park the prospect for review over
 * what was only a hydration failure).
 *
 * Deliberately narrow: it clears only the composer that is on screen RIGHT NOW,
 * only when that composer's text is recognisably OUR residue, and only after
 * the recipient has been re-verified against that same surface. Foreign text,
 * an unverifiable recipient or a composer that has vanished are all left
 * exactly as found - the transient block is reported either way. Never sends.
 */
async function discardOwnResidue(
  surface: ComposerSurface,
  body: string,
  trace: (step: string, detail?: Record<string, unknown>) => void,
  step: string
): Promise<'nothing' | 'cleared' | 'left'> {
  const snap = await surface.resolveComposer();
  if (!snap) {
    trace(step, { outcome: 'nothing', reason: 'no composer on screen' });
    return 'nothing';
  }
  const { residue, diff } = classifyComposerResidue(snap.text, body);
  if (residue === 'empty') {
    trace(step, { outcome: 'nothing', reason: 'composer already empty' });
    return 'nothing';
  }
  if (residue === 'prepared') {
    // The exact draft survived: leaving it is better than clearing it - the next attempt recognises it as prepared.
    trace(step, { outcome: 'nothing', reason: 'exact draft present' });
    return 'nothing';
  }
  if (residue === 'foreign') {
    trace(step, { outcome: 'left', reason: 'text is not ours', ...redactReadback(diff) });
    return 'left';
  }
  const recipient = await surface.verifyRecipient();
  if (!recipient.ok) {
    // Never type into or wipe a surface we cannot tie to the intended member.
    trace(step, { outcome: 'left', reason: 'recipient not verified', ...redactReadback(diff) });
    return 'left';
  }
  await surface.clear().catch(() => undefined);
  const after = await surface.resolveComposer();
  const stillThere = after !== null && classifyComposerResidue(after.text, body).residue !== 'empty';
  trace(step, { outcome: stillThere ? 'left' : 'cleared', identity: after?.identity ?? null, ...redactReadback(diff) });
  return stillThere ? 'left' : 'cleared';
}

/** After the single Send click: CONFIRMED only on exact evidence; LinkedIn's failure UI -> FAILED; otherwise UNCERTAIN. */
async function awaitConfirmation(surface: ComposerSurface, body: string, submittedAt: string, waitMs: number, pollMs: number, wait: (ms: number) => Promise<void>, now: () => Date): Promise<ComposerSendResult> {
  const deadline = now().getTime() + waitMs;
  let composerEmptied = false;
  let matchedWithoutRecipient = false;
  try {
    for (;;) {
      const bodies = await surface.threadBodies();
      if (bodies.some((t) => messageTextMatches(t, body))) {
        // Exact text in the thread is the authoritative evidence, but only for a thread that is still provably the
        // intended member's: a conversation that switched under us can show the message without it being delivered
        // to this recipient. An unverifiable recipient keeps polling (the header may still be hydrating) and, if it
        // never verifies, downgrades to UNCERTAIN rather than claiming a delivery.
        const recipient = await surface.verifyRecipient();
        if (recipient.ok) {
          const state = await surface.accountState();
          return { outcome: 'CONFIRMED', message: 'The exact message is visible in the conversation.', accountState: state, submittedAt, confirmedAt: now().toISOString() };
        }
        matchedWithoutRecipient = true;
      }
      if (await surface.sendFailureVisible()) {
        const state = await surface.accountState();
        return { outcome: 'FAILED', code: 'SEND_REJECTED', message: 'LinkedIn reported the message was not sent.', accountState: state };
      }
      if (!composerEmptied) {
        const c = await surface.resolveComposer();
        composerEmptied = c !== null && c.text.trim().length === 0;
      }
      if (now().getTime() >= deadline) break;
      await wait(pollMs);
    }
  } catch (err) {
    if (/closed/i.test(describe(err))) {
      return { outcome: 'UNCERTAIN', code: 'BROWSER_LOST_AFTER_SUBMIT', message: 'The browser closed after Send was clicked; delivery could not be verified.', accountState: { state: 'DISCONNECTED', isAuthenticated: false, currentUrl: null, reason: 'browser closed', detectedAt: now().toISOString() }, submittedAt };
    }
  }
  const state = await surface.accountState();
  if (state.state !== 'CONNECTED') {
    return { outcome: 'UNCERTAIN', code: 'STATE_CHANGED_AFTER_SUBMIT', message: `LinkedIn switched to ${state.state} after Send was clicked; delivery could not be verified.`, accountState: state, submittedAt };
  }
  if (matchedWithoutRecipient) {
    return {
      outcome: 'UNCERTAIN',
      code: 'EVIDENCE_AMBIGUOUS',
      message: 'The message text appeared in the open conversation, but that conversation could not be verified as the intended recipient. Check LinkedIn manually.',
      accountState: state,
      submittedAt
    };
  }
  return {
    outcome: 'UNCERTAIN',
    code: composerEmptied ? 'EVIDENCE_AMBIGUOUS' : 'CONFIRMATION_TIMEOUT',
    message: composerEmptied
      ? 'The composer emptied after Send but the message could not be found in the thread within the confirmation window. Check LinkedIn manually.'
      : 'No evidence of the message appeared in the thread within the confirmation window after Send. Check LinkedIn manually.',
    accountState: state,
    submittedAt
  };
}

function blockCodeForState(state: LinkedInAccountStateResult['state']): SendBlockReason {
  const map: Partial<Record<LinkedInAccountStateResult['state'], SendBlockReason>> = {
    LOGIN_REQUIRED: 'LINKEDIN_LOGIN_REQUIRED',
    CHECKPOINT: 'LINKEDIN_CHECKPOINT',
    CAPTCHA: 'LINKEDIN_CAPTCHA',
    VERIFICATION_REQUIRED: 'LINKEDIN_VERIFICATION_REQUIRED',
    TEMPORARILY_RESTRICTED: 'LINKEDIN_RESTRICTED',
    SUSPICIOUS_ACTIVITY: 'LINKEDIN_SUSPICIOUS_ACTIVITY',
    DISCONNECTED: 'BROWSER_CLOSED'
  };
  return map[state] ?? 'LINKEDIN_STATE_UNKNOWN';
}

export function isChallenge(state: LinkedInAccountStateResult['state']): boolean {
  return LINKEDIN_CHALLENGE_STATES.includes(state);
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}
