import { describe, expect, it } from 'vitest';
import { runComposerSend, type ComposerSendOptions, type ComposerSnapshot, type ComposerSurface } from '../src/core/linkedin/outbound-composer';
import type { LinkedInAccountState, LinkedInAccountStateResult } from '../src/shared/types/linkedin';

const BODY = "Hi Jane - quick thought on your team's fit-out estimating in Dubai. Worth a look at how we price packages?";
const PARTIAL = BODY.slice(0, 34);
const FOREIGN = 'are you around for a call tomorrow?';
/** The ESC byte Playwright wraps its call log in; built here so no control character sits in this source file. */
const ESC = String.fromCharCode(27);

/** Verbatim shape of the Playwright log stored on live message 624: it reached the mouse-event phase. */
const MESSAGE_624_CLICK_ERROR = new Error(
  [
    'locator.click: Timeout 5000ms exceeded.',
    `Call log: ${ESC}[2m  - waiting for locator('div.msg-form__contenteditable[contenteditable="true"]').visible().first()`,
    '  - locator resolved to <button type="submit" class="msg-form__send-button">Send</button>',
    '  - attempting click action',
    '  - waiting for element to be visible, enabled and stable',
    '  - element is visible, enabled and stable',
    '  - scrolling into view if needed',
    '  - done scrolling',
    '  - performing click action'
  ].join('\n')
);
MESSAGE_624_CLICK_ERROR.name = 'TimeoutError';

/** A click that provably never reached the mouse: the log stops at the actionability wait. */
const UNDISPATCHED_CLICK_ERROR = new Error(["locator.click: Timeout 5000ms exceeded.", "Call log:  - waiting for locator('button')", '  - waiting for element to be visible, enabled and stable'].join('\n'));
UNDISPATCHED_CLICK_ERROR.name = 'TimeoutError';

const stateResult = (s: LinkedInAccountState): LinkedInAccountStateResult => ({
  state: s,
  isAuthenticated: s === 'CONNECTED',
  currentUrl: 'https://www.linkedin.com/messaging/thread/abc/',
  reason: `fake ${s}`,
  detectedAt: '2026-09-18T00:00:00.000Z'
});

type Read = { identity: string; editable?: boolean; text?: string } | null;

/**
 * A scripted messaging surface. `reads` is what successive `resolveComposer()`
 * calls see (the last entry repeats, like a DOM that has stopped changing);
 * composer text is keyed by node identity, so filling node "a" is visible to
 * later reads of "a" and invisible to a replacement "b" unless the script says
 * the text survived. Nothing here touches a browser.
 */
class FakeSurface implements ComposerSurface {
  reads: Read[] = [{ identity: 'a' }];
  nextRead: (() => Read) | null = null;
  account: LinkedInAccountStateResult = stateResult('CONNECTED');
  accountQueue: LinkedInAccountStateResult[] = [];
  recipient: () => true | string = () => true;
  thread: string[] = [];
  failureVisible = false;
  button: { visible: boolean; enabled: boolean } | null = { visible: true, enabled: true };
  clickError: Error | null = null;
  onClick: ((s: FakeSurface) => void) | null = null;
  fillBehaviour: 'exact' | 'partial' | 'nothing' | 'foreign' | 'throw' = 'exact';
  typeBehaviour: 'exact' | 'partial' | 'nothing' | 'throw' = 'exact';

  calls: string[] = [];
  traces: { step: string; detail?: Record<string, unknown> }[] = [];
  clicks = 0;
  fills = 0;
  types = 0;
  buttonResolves = 0;
  cleared: (string | null)[] = [];
  lastResolved: string | null = null;

  private idx = 0;
  private textByIdentity = new Map<string, string>();

  setText(identity: string, text: string): void {
    this.textByIdentity.set(identity, text);
  }
  textOf(identity: string): string {
    return this.textByIdentity.get(identity) ?? '';
  }
  /** Just the DOM-touching calls, in order - what the send sequence actually did. */
  seq(): string[] {
    return this.calls.filter((c) => c !== 'accountState' && c !== 'verifyRecipient' && c !== 'threadBodies' && c !== 'sendFailureVisible');
  }

  trace(step: string, detail?: Record<string, unknown>): void {
    this.traces.push({ step, detail });
  }
  async accountState(): Promise<LinkedInAccountStateResult> {
    this.calls.push('accountState');
    return this.accountQueue.length > 0 ? this.accountQueue.shift()! : this.account;
  }
  async resolveComposer(): Promise<ComposerSnapshot | null> {
    this.calls.push('resolveComposer');
    const read = this.nextRead ? this.nextRead() : this.idx < this.reads.length ? this.reads[this.idx] : this.reads[this.reads.length - 1];
    this.idx++;
    if (!read) {
      this.lastResolved = null;
      return null;
    }
    if (!this.textByIdentity.has(read.identity)) this.textByIdentity.set(read.identity, read.text ?? '');
    this.lastResolved = read.identity;
    return { identity: read.identity, editable: read.editable ?? true, text: this.textByIdentity.get(read.identity)! };
  }
  async verifyRecipient(): Promise<{ ok: true } | { ok: false; message: string }> {
    this.calls.push('verifyRecipient');
    const r = this.recipient();
    return r === true ? { ok: true } : { ok: false, message: r };
  }
  async fill(text: string): Promise<void> {
    this.calls.push('fill');
    this.fills++;
    this.write(this.fillBehaviour, text, 'locator.fill');
  }
  async typeFallback(text: string): Promise<void> {
    this.calls.push('typeFallback');
    this.types++;
    this.write(this.typeBehaviour, text, 'keyboard.type');
  }
  async clear(): Promise<void> {
    this.calls.push('clear');
    this.cleared.push(this.lastResolved);
    if (this.lastResolved) this.textByIdentity.set(this.lastResolved, '');
  }
  async resolveSendButton(): Promise<{ visible: boolean; enabled: boolean } | null> {
    this.calls.push('resolveSendButton');
    this.buttonResolves++;
    return this.button;
  }
  async clickSend(): Promise<void> {
    this.calls.push('clickSend');
    this.clicks++;
    this.onClick?.(this);
    if (this.clickError) throw this.clickError;
  }
  async threadBodies(): Promise<string[]> {
    this.calls.push('threadBodies');
    return this.thread;
  }
  async sendFailureVisible(): Promise<boolean> {
    this.calls.push('sendFailureVisible');
    return this.failureVisible;
  }

  private write(behaviour: 'exact' | 'partial' | 'nothing' | 'foreign' | 'throw', text: string, what: string): void {
    if (!this.lastResolved) throw new Error('composer not resolved');
    if (behaviour === 'throw') {
      const err = new Error(`${what}: Timeout 10000ms exceeded.`);
      err.name = 'TimeoutError';
      throw err;
    }
    if (behaviour === 'nothing') return;
    this.textByIdentity.set(this.lastResolved, behaviour === 'exact' ? text : behaviour === 'partial' ? PARTIAL : FOREIGN);
  }
}

/** A clock that always moves forward, so the bounded confirmation window really expires. */
const advancingClock = (stepMs = 10): (() => Date) => {
  let t = Date.parse('2026-09-18T00:00:00.000Z');
  return () => {
    t += stepMs;
    return new Date(t);
  };
};

const options = (over: Partial<ComposerSendOptions> = {}): ComposerSendOptions => ({
  settle: { maxWaitMs: 5_000, pollIntervalMs: 0, minStableReads: 2 },
  wait: async () => undefined,
  confirmationWaitMs: 60,
  confirmationPollMs: 0,
  now: advancingClock(),
  ...over
});

/** A surface whose Send click puts the exact message into the thread, like a working LinkedIn. */
const deliveringSurface = (): FakeSurface => {
  const s = new FakeSurface();
  s.onClick = (self) => {
    self.thread.push(BODY);
    self.setText('a', '');
  };
  return s;
};

/**
 * Steps 6-8 of an outbound send against a scripted composer. Live defect of
 * 2026-09-17: LinkedIn replaced the composer and the Send button after the
 * compose route hydrated. Message 624's click reached "performing click
 * action" and was recorded as a clean FAILED although it may have been
 * delivered; message 625 typed into a composer that had just been replaced.
 */
describe('runComposerSend - composer stabilisation before an outbound send', () => {
  it('6. the composer is re-resolved immediately before the fill (the settled read is never trusted to still be live)', async () => {
    const s = deliveringSurface();
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).toBe('CONFIRMED');
    // Two settle reads, then a THIRD read right before typing.
    expect(s.seq().slice(0, 4)).toEqual(['resolveComposer', 'resolveComposer', 'resolveComposer', 'fill']);
  });

  it('7. a composer replaced between settling and the fill is never typed into (transient block, nothing typed)', async () => {
    const s = new FakeSurface();
    s.reads = [{ identity: 'a' }, { identity: 'a' }, { identity: 'b' }];
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'COMPOSER_UNSTABLE' });
    expect(s.fills).toBe(0);
    expect(s.types).toBe(0);
    expect(s.clicks).toBe(0);
  });

  it('8. the exact text surviving into the replacement composer verifies, and the send proceeds', async () => {
    const s = deliveringSurface();
    // Filled into "a"; LinkedIn then swapped in "b" carrying the same exact text.
    s.reads = [{ identity: 'a' }, { identity: 'a' }, { identity: 'a' }, { identity: 'b', text: BODY }];
    s.onClick = (self) => self.thread.push(BODY);
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).toBe('CONFIRMED');
    expect(s.types).toBe(0); // never retyped into the replacement
    expect(s.clicks).toBe(1);
  });

  it('9. the text NOT surviving the replacement is a transient COMPOSER_UNSTABLE - never a send, never a retype', async () => {
    const s = new FakeSurface();
    s.reads = [{ identity: 'a' }, { identity: 'a' }, { identity: 'a' }, { identity: 'b' }];
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'COMPOSER_UNSTABLE' });
    expect(result.message).toMatch(/kept changing/i);
    expect(s.clicks).toBe(0);
    expect(s.types).toBe(0);
  });

  it('10. our own half-typed text in the replacement composer is cleared (recipient verified first), then reported transient', async () => {
    const s = new FakeSurface();
    s.reads = [{ identity: 'a' }, { identity: 'a' }, { identity: 'a' }, { identity: 'b', text: PARTIAL }];
    const recipientChecks: number[] = [];
    s.recipient = () => {
      recipientChecks.push(s.calls.length);
      return true;
    };
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'COMPOSER_UNSTABLE' });
    expect(s.cleared).toContain('b'); // the residue was removed from the composer that is actually on screen
    expect(s.textOf('b')).toBe('');
    // The clear happened after a recipient verification, never before one.
    expect(recipientChecks.length).toBeGreaterThanOrEqual(3);
    expect(s.calls.lastIndexOf('verifyRecipient')).toBeLessThan(s.calls.lastIndexOf('clear'));
    expect(s.clicks).toBe(0);
  });

  it('10b. a composer we cannot tie to the recipient is left untouched (never wiped blind), and stays transient', async () => {
    const s = new FakeSurface();
    s.reads = [{ identity: 'a' }, { identity: 'a' }, { identity: 'a' }, { identity: 'b', text: PARTIAL }];
    // Verifies while settling, then stops verifying from the moment anything has been typed.
    s.recipient = () => (s.calls.includes('fill') ? 'The header no longer shows Jane Doe' : true);
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'COMPOSER_UNSTABLE' }); // NOT a RECIPIENT_MISMATCH parking code
    expect(s.cleared).toHaveLength(0);
    expect(s.textOf('b')).toBe(PARTIAL);
  });

  it('10c. text that is not ours is never cleared, even on the transient path', async () => {
    const s = new FakeSurface();
    s.reads = [{ identity: 'a' }, { identity: 'a' }, { identity: 'a' }, { identity: 'b', text: FOREIGN }];
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'COMPOSER_UNSTABLE' });
    expect(s.cleared).toHaveLength(0);
    expect(s.textOf('b')).toBe(FOREIGN);
  });

  it('10d. residue left by an earlier interrupted attempt is cleared and retyped, NOT parked as COMPOSER_NOT_EMPTY', async () => {
    const s = deliveringSurface();
    s.reads = [{ identity: 'a', text: PARTIAL }]; // a stable composer still holding half of this draft
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).toBe('CONFIRMED');
    expect(s.cleared).toContain('a');
    expect(s.fills).toBe(1);
  });

  it('10e. foreign text still blocks as COMPOSER_NOT_EMPTY and is left exactly as found', async () => {
    const s = new FakeSurface();
    s.reads = [{ identity: 'a', text: FOREIGN }];
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'COMPOSER_NOT_EMPTY' });
    expect(s.fills).toBe(0);
    expect(s.cleared).toHaveLength(0);
    expect(s.textOf('a')).toBe(FOREIGN);
  });

  it('10f. the exact draft already prepared by an earlier attempt is neither cleared nor typed again', async () => {
    const s = deliveringSurface();
    s.reads = [{ identity: 'a', text: BODY }];
    s.onClick = (self) => self.thread.push(BODY);
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).toBe('CONFIRMED');
    expect(s.fills).toBe(0);
    expect(s.types).toBe(0);
    expect(s.cleared).toHaveLength(0);
  });

  it('11. a fill that lands wrong in the SAME node gets exactly one keyboard fallback, then an exact-text verdict', async () => {
    const s = deliveringSurface();
    s.fillBehaviour = 'partial';
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).toBe('CONFIRMED');
    expect(s.fills).toBe(1);
    expect(s.types).toBe(1); // one fallback, never a loop
  });

  it('11b. a fill that lands wrong and a fallback that also lands wrong is a clean FAILED with the composer cleared', async () => {
    const s = new FakeSurface();
    s.fillBehaviour = 'partial';
    s.typeBehaviour = 'partial';
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'FAILED', code: 'COMPOSER_TEXT_MISMATCH' });
    expect(s.clicks).toBe(0);
    expect(s.textOf('a')).toBe('');
  });

  it('12. the Send control is resolved fresh immediately before the single click', async () => {
    const s = deliveringSurface();
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).toBe('CONFIRMED');
    const seq = s.seq();
    expect(seq.slice(-3, -1)).toEqual(['resolveComposer', 'resolveSendButton']);
    expect(seq[seq.length - 1]).toBe('clickSend');
    expect(s.buttonResolves).toBe(1);
  });

  it('12b. a missing or disabled Send control is a clean FAILED with nothing clicked', async () => {
    for (const button of [null, { visible: true, enabled: false }, { visible: false, enabled: true }]) {
      const s = new FakeSurface();
      s.button = button;
      const result = await runComposerSend(s, BODY, options());
      expect(result).toMatchObject({ outcome: 'FAILED', code: 'SEND_CONTROL_UNAVAILABLE' });
      expect(s.clicks).toBe(0);
    }
  });

  it('13. a normal click with the exact message in the thread is CONFIRMED', async () => {
    const s = deliveringSurface();
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).toBe('CONFIRMED');
    if (result.outcome === 'CONFIRMED') {
      expect(result.submittedAt).toBeTruthy();
      expect(result.confirmedAt).toBeTruthy();
    }
    expect(s.clicks).toBe(1);
  });

  it('14. a click PROVABLY never dispatched stays a clean FAILED, and the draft is taken back out of the composer', async () => {
    const s = new FakeSurface();
    s.clickError = UNDISPATCHED_CLICK_ERROR;
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'FAILED', code: 'SEND_CONTROL_UNAVAILABLE' });
    expect(s.clicks).toBe(1);
    expect(s.textOf('a')).toBe(''); // cleared: this attempt provably sent nothing
    expect(s.traces.map((t) => t.step)).toContain('7:click-not-dispatched');
  });

  it('15 + 26. a click that reached "performing click action" (live message 624) is NEVER a clean FAILED - confirmation runs', async () => {
    const s = new FakeSurface();
    s.clickError = MESSAGE_624_CLICK_ERROR;
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).not.toBe('FAILED');
    expect(result.outcome).toBe('UNCERTAIN');
    expect(s.traces.map((t) => t.step)).toContain('7:click-timeout');
    expect(s.calls).toContain('threadBodies'); // the bounded confirmation really ran
    expect(s.clicks).toBe(1); // and the click was never repeated
  });

  it('16. ambiguous post-click + the exact message visible in the thread is CONFIRMED', async () => {
    const s = new FakeSurface();
    s.clickError = MESSAGE_624_CLICK_ERROR;
    s.onClick = (self) => {
      self.thread.push(BODY);
      self.setText('a', '');
    };
    const result = await runComposerSend(s, BODY, options());
    expect(result.outcome).toBe('CONFIRMED');
  });

  it('17. ambiguous post-click with inconclusive evidence is UNCERTAIN (never FAILED, never CONFIRMED)', async () => {
    const s = new FakeSurface();
    s.clickError = MESSAGE_624_CLICK_ERROR;
    const timedOut = await runComposerSend(s, BODY, options());
    expect(timedOut).toMatchObject({ outcome: 'UNCERTAIN', code: 'CONFIRMATION_TIMEOUT' });

    // Composer emptied but no message found: still uncertain, flagged as ambiguous evidence.
    const s2 = new FakeSurface();
    s2.clickError = MESSAGE_624_CLICK_ERROR;
    s2.onClick = (self) => self.setText('a', '');
    const ambiguous = await runComposerSend(s2, BODY, options());
    expect(ambiguous).toMatchObject({ outcome: 'UNCERTAIN', code: 'EVIDENCE_AMBIGUOUS' });
    if (ambiguous.outcome === 'UNCERTAIN') expect(ambiguous.submittedAt).toBeTruthy();
  });

  it('17b. LinkedIn\'s own "not sent" UI after the click is a FAILED send', async () => {
    const s = new FakeSurface();
    s.onClick = (self) => {
      self.failureVisible = true;
    };
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'FAILED', code: 'SEND_REJECTED' });
  });

  it('17c. a browser that closed around the click is UNCERTAIN, never FAILED', async () => {
    const s = new FakeSurface();
    s.clickError = new Error('Target page, context or browser has been closed');
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'UNCERTAIN', code: 'BROWSER_LOST_AFTER_SUBMIT' });
  });

  it('17d. a challenge appearing after the click is UNCERTAIN (submission may have happened)', async () => {
    const s = new FakeSurface();
    s.clickError = MESSAGE_624_CLICK_ERROR;
    s.onClick = (self) => {
      self.account = stateResult('CHECKPOINT');
    };
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'UNCERTAIN', code: 'STATE_CHANGED_AFTER_SUBMIT' });
  });

  it('19. a composer that never settles is a transient BLOCK before anything is typed or clicked', async () => {
    const s = new FakeSurface();
    let i = 0;
    s.nextRead = () => ({ identity: `node-${i++}` }); // hydration keeps replacing it
    const result = await runComposerSend(s, BODY, options({ settle: { maxWaitMs: 60, pollIntervalMs: 10, minStableReads: 2 }, wait: (ms) => new Promise((r) => setTimeout(r, ms)) }));
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'COMPOSER_UNSTABLE' });
    expect(s.fills).toBe(0);
    expect(s.clicks).toBe(0);
    expect(s.traces.map((t) => t.step)).toContain('6a:composer-unsettled');
  });

  it('23. a recipient that stops verifying before the click blocks the send outright (nothing clicked)', async () => {
    const s = new FakeSurface();
    // Verified while settling and during the fill, then the header changes before the pre-click re-check.
    s.recipient = () => (s.calls.includes('resolveSendButton') || s.fills > 0 ? 'The conversation header shows Bob B, not Jane Doe' : true);
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'RECIPIENT_MISMATCH' });
    expect(s.clicks).toBe(0);
    expect(s.buttonResolves).toBe(0); // blocked before the Send control was even resolved
  });

  it('23b. the exact message in a thread that cannot be verified as the recipient does NOT confirm - it is UNCERTAIN', async () => {
    const s = new FakeSurface();
    // Verifies through settling and the pre-click check; only AFTER the click can the conversation no longer be tied to Jane.
    s.recipient = () => (s.clicks > 0 ? 'The conversation header no longer shows Jane Doe' : true);
    s.onClick = (self) => self.thread.push(BODY);
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'UNCERTAIN', code: 'EVIDENCE_AMBIGUOUS' });
    expect(result.message).toMatch(/intended recipient/i);
  });

  it('24. only the exact (canonically equal) message confirms; a near miss in the thread does not', async () => {
    const nearMiss = new FakeSurface();
    nearMiss.onClick = (self) => self.thread.push(BODY.replace('Dubai', 'Riyadh'));
    expect((await runComposerSend(nearMiss, BODY, options())).outcome).toBe('UNCERTAIN');

    const canonical = new FakeSurface();
    canonical.onClick = (self) => self.thread.push(BODY.replace(/'/g, '’').replace(/ /g, ' '));
    expect((await runComposerSend(canonical, BODY, options())).outcome).toBe('CONFIRMED');
  });

  it('25. every path clicks Send at most once - no duplicate automatic resend', async () => {
    const scenarios: FakeSurface[] = [];
    const confirmed = deliveringSurface();
    scenarios.push(confirmed);
    const uncertain = new FakeSurface();
    uncertain.clickError = MESSAGE_624_CLICK_ERROR;
    scenarios.push(uncertain);
    const rejected = new FakeSurface();
    rejected.onClick = (self) => {
      self.failureVisible = true;
    };
    scenarios.push(rejected);
    const unstable = new FakeSurface();
    unstable.reads = [{ identity: 'a' }, { identity: 'a' }, { identity: 'a' }, { identity: 'b' }];
    scenarios.push(unstable);
    for (const s of scenarios) {
      await runComposerSend(s, BODY, options());
      expect(s.clicks).toBeLessThanOrEqual(1);
      expect(s.calls.filter((c) => c === 'clickSend')).toHaveLength(s.clicks);
    }
    expect(scenarios.map((s) => s.clicks)).toEqual([1, 1, 1, 0]);
  });

  it('a challenge while settling is reported with the existing safety codes, not as a composer problem', async () => {
    const s = new FakeSurface();
    s.accountQueue = [stateResult('CONNECTED'), stateResult('CONNECTED'), stateResult('CHECKPOINT')];
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'LINKEDIN_CHECKPOINT' });
    expect(s.fills).toBe(0);
    expect(s.clicks).toBe(0);
  });

  it('a state change in the last moment before the click blocks and takes the draft back out of the composer', async () => {
    const s = new FakeSurface();
    const original = s.accountState.bind(s);
    // CONNECTED while settling and filling; a CAPTCHA appears by the time step 7 re-checks, just before the click.
    s.accountState = async () => (s.fills > 0 ? stateResult('CAPTCHA') : original());
    const result = await runComposerSend(s, BODY, options());
    expect(result).toMatchObject({ outcome: 'BLOCKED', code: 'LINKEDIN_CAPTCHA' });
    expect(s.clicks).toBe(0);
    expect(s.textOf('a')).toBe(''); // the draft was taken back out of the composer
  });

  it('the trace records the redacted readback diagnostics and never the message text', async () => {
    const s = deliveringSurface();
    s.fillBehaviour = 'partial';
    await runComposerSend(s, BODY, options());
    const afterFill = s.traces.find((t) => t.step === '6b:after-fill');
    expect(afterFill?.detail).toMatchObject({ category: 'truncated' });
    expect(afterFill?.detail).toHaveProperty('firstDiffIndex');
    const serialised = JSON.stringify(s.traces);
    expect(serialised).not.toContain(BODY);
    expect(serialised).not.toContain('Jane');
    expect(serialised).not.toContain('Dubai');
    expect(serialised).not.toContain(PARTIAL.slice(0, 12));
  });
});

describe('emergency stop inside the browser send path', () => {
  it('ON before typing: nothing is typed or clicked', async () => {
    const s = new FakeSurface();
    const r = await runComposerSend(s, BODY, { ...options(), isEmergencyStopOn: () => true });
    expect(r).toMatchObject({ outcome: 'BLOCKED', code: 'AUTOMATION_PAUSED' });
    expect(s.fills + s.types + s.clicks).toBe(0);
  });

  it('switched ON (or unreadable) after typing, before the click: the composer is cleared and Send is never clicked', async () => {
    for (const second of [() => true, () => { throw new Error('database locked'); }]) {
      const s = new FakeSurface();
      let n = 0;
      const r = await runComposerSend(s, BODY, { ...options(), isEmergencyStopOn: () => (n++ === 0 ? false : second()) });
      expect(r).toMatchObject({ outcome: 'BLOCKED', code: 'AUTOMATION_PAUSED' });
      expect(s.fills).toBe(1);
      expect(s.clicks).toBe(0);
      expect(s.calls).toContain('clear');
    }
  });
});
