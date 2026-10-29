import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPTIONAL_ELEMENT_TIMEOUT_MS, readOptionalAttribute, readThreadUrl, type OptionalElementLocator } from '../src/core/linkedin/linkedin-dom';
import { DEFAULT_THREAD_SETTLE_OPTIONS, settleThreadHistory, type ThreadReadOutcome } from '../src/core/linkedin/thread-settle';
import { sanitizeUrl } from '../src/core/linkedin/account-state';
import type { LinkedInThreadMessage } from '../src/core/providers';
import type { LinkedInAccountStateResult } from '../src/shared/types/linkedin';

/** Playwright's context default in production (linkedinNavigationTimeoutSeconds = 45). */
const CONTEXT_DEFAULT_TIMEOUT_MS = 45_000;

/**
 * A Locator stand-in with Playwright's real semantics for the two calls under
 * test: `count()` inspects the current DOM and resolves at once; `getAttribute()`
 * auto-waits for the element to appear - up to `options.timeout`, or the
 * context default when none is given - and rejects on timeout.
 */
class FakeAnchor implements OptionalElementLocator {
  getAttributeCalls: Array<{ timeout: number | undefined }> = [];
  constructor(
    private present: boolean,
    private readonly href: string | null = 'https://www.linkedin.com/messaging/thread/2-abc/'
  ) {}
  setPresent(on: boolean): void {
    this.present = on;
  }
  async count(): Promise<number> {
    return this.present ? 1 : 0;
  }
  getAttribute(_name: string, options?: { timeout: number }): Promise<string | null> {
    this.getAttributeCalls.push({ timeout: options?.timeout });
    if (this.present) return Promise.resolve(this.href);
    const timeout = options?.timeout ?? CONTEXT_DEFAULT_TIMEOUT_MS;
    return new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout ${timeout}ms exceeded waiting for locator`)), timeout));
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const connected: LinkedInAccountStateResult = { state: 'CONNECTED', isAuthenticated: true, currentUrl: 'https://www.linkedin.com/in/jane-doe/', reason: 'test', detectedAt: '2026-09-17T08:00:00.000Z' };
const checkpoint: LinkedInAccountStateResult = { ...connected, state: 'CHECKPOINT', isAuthenticated: false, reason: 'checkpoint' };

/** What one poll costs in the live provider apart from the thread anchor (state inspection, header, events): a few hundred ms. */
const OTHER_POLL_WORK_MS = 400;

/**
 * Mirrors LinkedInBrowserProvider.settleThreadHistoryFor's readOnce, step for
 * step: account state -> recipient verification -> thread events -> optional
 * thread anchor. Only the anchor lookup is pluggable, because that is the one
 * call that inherited the context default timeout.
 */
function providerLikeReadOnce(script: {
  state?: () => LinkedInAccountStateResult;
  header: () => { ok: true; shownName: string | null; isNew: boolean } | { ok: false; message: string };
  events: () => LinkedInThreadMessage[];
  anchor: FakeAnchor;
  pageUrl?: string;
  readAnchor?: (anchor: FakeAnchor) => Promise<string | null>;
}): () => Promise<ThreadReadOutcome> {
  return async () => {
    await new Promise((r) => setTimeout(r, OTHER_POLL_WORK_MS));
    const state = (script.state ?? (() => connected))();
    if (state.state !== 'CONNECTED') return { kind: 'blocked', state };
    const header = script.header();
    if (!header.ok) return { kind: 'recipient_mismatch', message: header.message };
    const messages = script.events();
    const threadUrl = await (script.readAnchor ?? ((a) => readThreadUrl(script.pageUrl ?? 'https://www.linkedin.com/in/jane-doe/', a, sanitizeUrl)))(script.anchor);
    if (messages.length === 0) return { kind: 'empty', shownName: header.shownName, isNew: header.isNew, threadUrl };
    return { kind: 'messages', messages, shownName: header.shownName, isNew: header.isNew, threadUrl };
  };
}

/** The pre-fix lookup: an unbounded getAttribute on an anchor that may not exist. */
const unboundedLegacyRead = async (anchor: FakeAnchor): Promise<string | null> => anchor.getAttribute('href').catch(() => null);

const realWait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const compose = { ok: true as const, shownName: 'Jane Doe', isNew: true };
const existingThread = { ok: true as const, shownName: 'Jane Doe', isNew: false };
const msg = (text: string): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: '2026-09-01T08:00:00.000Z' });

describe('optional thread anchor: absence is a fast observable state, never a default-timeout wait', () => {
  it('1. a missing thread anchor on a "New message" composer returns promptly (no getAttribute wait at all)', async () => {
    const anchor = new FakeAnchor(false);
    const started = Date.now();
    const p = readThreadUrl('https://www.linkedin.com/in/jane-doe/', anchor, sanitizeUrl);
    await vi.advanceTimersByTimeAsync(0);
    await expect(p).resolves.toBeNull();
    expect(Date.now() - started).toBe(0);
    expect(anchor.getAttributeCalls).toEqual([]); // count() said absent; nothing waited for
  });

  it('the pre-fix lookup on the same absent anchor waited the whole 45s context default (root cause, reproduced)', async () => {
    const anchor = new FakeAnchor(false);
    let resolved: string | null | undefined;
    void unboundedLegacyRead(anchor).then((v) => (resolved = v));
    await vi.advanceTimersByTimeAsync(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs);
    expect(resolved).toBeUndefined(); // still waiting after the entire settle window
    await vi.advanceTimersByTimeAsync(CONTEXT_DEFAULT_TIMEOUT_MS - DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs);
    expect(resolved).toBeNull();
    expect(anchor.getAttributeCalls).toEqual([{ timeout: undefined }]);
  });

  it('a present anchor is read with an explicit bound far below the settle window, never the context default', async () => {
    const anchor = new FakeAnchor(true);
    const p = readThreadUrl('https://www.linkedin.com/in/jane-doe/', anchor, sanitizeUrl);
    await vi.advanceTimersByTimeAsync(0);
    await expect(p).resolves.toBe('https://www.linkedin.com/messaging/thread/2-abc/');
    expect(anchor.getAttributeCalls).toEqual([{ timeout: OPTIONAL_ELEMENT_TIMEOUT_MS }]);
    expect(OPTIONAL_ELEMENT_TIMEOUT_MS).toBeLessThan(DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs);
    expect(OPTIONAL_ELEMENT_TIMEOUT_MS * 2).toBeLessThan(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs);
  });

  it('an anchor that re-renders away between count() and the read gives up within the bound (re-render race), not 45s', async () => {
    const anchor = new FakeAnchor(true);
    const origCount = anchor.count.bind(anchor);
    anchor.count = async () => {
      const n = await origCount();
      anchor.setPresent(false); // vanished right after it was counted
      return n;
    };
    let resolved: string | null | undefined;
    void readOptionalAttribute(anchor, 'href').then((v) => (resolved = v));
    await vi.advanceTimersByTimeAsync(OPTIONAL_ELEMENT_TIMEOUT_MS);
    expect(resolved).toBeNull();
  });

  it('the full-page messaging app URL is used directly and the anchor is never consulted', async () => {
    const anchor = new FakeAnchor(false);
    const p = readThreadUrl('https://www.linkedin.com/messaging/thread/2-xyz/?foo=1', anchor, sanitizeUrl);
    await vi.advanceTimersByTimeAsync(0);
    await expect(p).resolves.toBe('https://www.linkedin.com/messaging/thread/2-xyz/');
    expect(anchor.getAttributeCalls).toEqual([]);
  });
});

describe('settled history reader with the bounded anchor lookup (provider-shaped readOnce, default settle options)', () => {
  it('2. a missing thread anchor does NOT itself mean settled zero history: one empty read is still just one read', async () => {
    const reads: number[] = [];
    let polls = 0;
    const p = settleThreadHistory(
      providerLikeReadOnce({ header: () => compose, events: () => (reads.push(++polls), []), anchor: new FakeAnchor(false) }),
      realWait,
      { ...DEFAULT_THREAD_SETTLE_OPTIONS, minStableEmptyReads: 2 }
    );
    await vi.advanceTimersByTimeAsync(OTHER_POLL_WORK_MS); // first poll done
    expect(reads).toEqual([1]);
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false); // not settled from a single empty read, anchor or no anchor
    await vi.advanceTimersByTimeAsync(DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs + OTHER_POLL_WORK_MS);
    expect(done).toBe(false); // nor from two: an empty thread is observed for the whole window
    await vi.advanceTimersByTimeAsync(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs + DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs + OTHER_POLL_WORK_MS);
    const result = await p;
    expect(result.outcome).toBe('EMPTY_OBSERVED');
    expect(result.pollsUsed).toBeGreaterThan(2);
  });

  it('3. stable empty reads for the same verified recipient / compose state are watched for the whole window and stay EMPTY_OBSERVED (never zero history)', async () => {
    const started = Date.now();
    const p = settleThreadHistory(providerLikeReadOnce({ header: () => compose, events: () => [], anchor: new FakeAnchor(false) }), realWait, DEFAULT_THREAD_SETTLE_OPTIONS);
    await vi.advanceTimersByTimeAsync(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs + DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs + OTHER_POLL_WORK_MS);
    const result = await p;
    expect(result.outcome).toBe('EMPTY_OBSERVED');
    expect(result.settled).toBe(false);
    expect(result.messages).toEqual([]);
    expect(result.threadUrl).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs);
  });

  it('4. a compose that resolves into an existing thread mid-settle resets stability: the resolved thread must confirm on its own', async () => {
    const anchor = new FakeAnchor(false);
    let poll = 0;
    const readOnce = providerLikeReadOnce({
      header: () => (poll < 1 ? compose : existingThread),
      events: () => (poll++, []),
      anchor
    });
    // poll 0: compose, empty. poll 1: identity flipped to an existing thread (anchor now present), empty -> stability resets to 1.
    // poll 2: same thread, empty -> now 2 stable reads on the RESOLVED identity.
    const origEvents = readOnce;
    const p = settleThreadHistory(
      async () => {
        if (poll === 1) anchor.setPresent(true);
        return origEvents();
      },
      realWait,
      DEFAULT_THREAD_SETTLE_OPTIONS
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs + DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs + OTHER_POLL_WORK_MS);
    const result = await p;
    expect(result.outcome).toBe('EMPTY_OBSERVED'); // an attached thread that shows nothing is still not proven empty
    expect(result.settled).toBe(false);
    expect(result.threadUrl).toBe('https://www.linkedin.com/messaging/thread/2-abc/');
  });

  it('5. messages appearing on a later read defeat zero-history classification (decisive at once)', async () => {
    let poll = 0;
    const p = settleThreadHistory(
      providerLikeReadOnce({ header: () => (poll === 0 ? compose : existingThread), events: () => (poll++ === 0 ? [] : [msg('Hi Jane'), msg('Following up')]), anchor: new FakeAnchor(false) }),
      realWait,
      DEFAULT_THREAD_SETTLE_OPTIONS
    );
    await vi.advanceTimersByTimeAsync(2 * OTHER_POLL_WORK_MS + DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs);
    const result = await p;
    expect(result.outcome).toBe('EXISTING_CONVERSATION');
    expect(result.settled).toBe(true);
    expect(result.messages).toHaveLength(2);
    expect(result.pollsUsed).toBe(2);
  });

  it('6. readOnce cannot consume the whole settlement window merely because the optional anchor is absent (before: 1 poll, UNKNOWN; after: many polls across the window)', async () => {
    // BEFORE the fix: the unbounded lookup made the first poll take 45s, past the 10s deadline -> settled=false after ONE read.
    const legacy = settleThreadHistory(
      providerLikeReadOnce({ header: () => compose, events: () => [], anchor: new FakeAnchor(false), readAnchor: unboundedLegacyRead }),
      realWait,
      DEFAULT_THREAD_SETTLE_OPTIONS
    );
    await vi.advanceTimersByTimeAsync(CONTEXT_DEFAULT_TIMEOUT_MS + OTHER_POLL_WORK_MS + 1);
    const before = await legacy;
    expect(before.outcome).toBe('UNKNOWN');
    expect(before.pollsUsed).toBe(1);

    // AFTER the fix: same thread, same settle options - every poll is cheap, so the window holds many reads.
    const fixed = settleThreadHistory(providerLikeReadOnce({ header: () => compose, events: () => [], anchor: new FakeAnchor(false) }), realWait, DEFAULT_THREAD_SETTLE_OPTIONS);
    await vi.advanceTimersByTimeAsync(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs + DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs + OTHER_POLL_WORK_MS);
    const after = await fixed;
    expect(after.outcome).toBe('EMPTY_OBSERVED');
    expect(after.pollsUsed).toBeGreaterThan(5);
  });

  it('8. a challenge / checkpoint observed on any poll stops immediately with the state surfaced, unchanged by the anchor fix', async () => {
    let poll = 0;
    const p = settleThreadHistory(
      providerLikeReadOnce({ state: () => (poll++ === 0 ? connected : checkpoint), header: () => compose, events: () => [], anchor: new FakeAnchor(false) }),
      realWait,
      DEFAULT_THREAD_SETTLE_OPTIONS
    );
    await vi.advanceTimersByTimeAsync(2 * OTHER_POLL_WORK_MS + DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs);
    const result = await p;
    expect(result.settled).toBe(false);
    expect(result.blockedState?.state).toBe('CHECKPOINT');
    expect(result.messages).toEqual([]);
  });

  it('9. a recipient mismatch remains blocked (not empty, not retried as unstable) - the anchor is not even consulted', async () => {
    const anchor = new FakeAnchor(false);
    const p = settleThreadHistory(providerLikeReadOnce({ header: () => ({ ok: false, message: 'The compose window is addressed to "Someone Else", not Jane Doe.' }), events: () => [], anchor }), realWait, DEFAULT_THREAD_SETTLE_OPTIONS);
    await vi.advanceTimersByTimeAsync(OTHER_POLL_WORK_MS);
    const result = await p;
    expect(result.settled).toBe(false);
    expect(result.recipientMismatch).toMatch(/Someone Else/);
    expect(result.pollsUsed).toBe(1);
    expect(anchor.getAttributeCalls).toEqual([]);
  });

  it('a thread that never stabilises still runs out the bounded window and reports unsettled (no unbounded polling)', async () => {
    let poll = 0;
    const p = settleThreadHistory(
      providerLikeReadOnce({ header: () => ({ ok: true, shownName: `Name ${poll}`, isNew: poll++ % 2 === 0 }), events: () => [], anchor: new FakeAnchor(false) }),
      realWait,
      DEFAULT_THREAD_SETTLE_OPTIONS
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_THREAD_SETTLE_OPTIONS.maxWaitMs + OTHER_POLL_WORK_MS + DEFAULT_THREAD_SETTLE_OPTIONS.pollIntervalMs);
    const result = await p;
    expect(result.settled).toBe(false);
    expect(result.pollsUsed).toBeGreaterThan(2);
  });
});
