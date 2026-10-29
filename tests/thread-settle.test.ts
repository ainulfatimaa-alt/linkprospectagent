import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NO_EMPTY_VERIFIER_REASON, settleThreadHistory, type EmptyVerification, type ThreadReadOutcome, type ThreadSettleOptions } from '../src/core/linkedin/thread-settle';
import type { LinkedInAccountStateResult } from '../src/shared/types/linkedin';

const OPTS: ThreadSettleOptions = { maxWaitMs: 10_000, pollIntervalMs: 100, minStableEmptyReads: 2 };
const empty = (isNew = true, shownName: string | null = 'Jane Doe', threadUrl: string | null = null): ThreadReadOutcome => ({ kind: 'empty', isNew, shownName, threadUrl });
const withMessages = (n = 1): ThreadReadOutcome => ({
  kind: 'messages',
  shownName: 'Jane Doe',
  isNew: false,
  threadUrl: 'https://www.linkedin.com/messaging/thread/abc/',
  messages: Array.from({ length: n }, (_, i) => ({ direction: 'inbound' as const, text: `msg ${i}`, sentAt: null }))
});

// Simulated wall clock: the settle deadline is Date.now()-based; waiting advances the clock without sleeping.
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-23T12:15:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});
const simWait = async (ms: number): Promise<void> => {
  vi.setSystemTime(Date.now() + ms);
};
/** Scripted reads; the last one repeats once the script runs out. */
const scripted = (reads: ThreadReadOutcome[]): (() => Promise<ThreadReadOutcome>) => {
  let i = 0;
  return async () => reads[Math.min(i++, reads.length - 1)];
};

describe('settleThreadHistory (the one shared settled-history algorithm)', () => {
  it('1. first read empty -> messages appear on the next read -> EXISTING_CONVERSATION (never NEVER_CONTACTED)', async () => {
    const result = await settleThreadHistory(scripted([empty(), withMessages(2)]), simWait, OPTS);
    expect(result.outcome).toBe('EXISTING_CONVERSATION');
    expect(result.settled).toBe(true);
    expect(result.messages).toHaveLength(2);
    expect(result.pollsUsed).toBe(2);
  });

  it('2. two stable empty reads are NOT proof of an empty thread: the whole window is observed and the result is only EMPTY_OBSERVED', async () => {
    const started = Date.now();
    const result = await settleThreadHistory(scripted([empty(true, 'Jane Doe')]), simWait, OPTS);
    expect(result.outcome).toBe('EMPTY_OBSERVED');
    expect(result.settled).toBe(false); // never a trustworthy empty
    expect(result.messages).toEqual([]);
    expect(result.emptyEvidence).toBe(NO_EMPTY_VERIFIER_REASON);
    expect(Date.now() - started).toBeGreaterThanOrEqual(OPTS.maxWaitMs); // did not stop after two reads
    expect(result.pollsUsed).toBeGreaterThan(2);
  });

  it('3. a "New message" compose (isNew=true) that resolves into an existing thread (isNew=false, messages) is inspected, not trusted empty', async () => {
    const result = await settleThreadHistory(scripted([empty(true, null), empty(false, 'Jane Doe'), withMessages(20)]), simWait, OPTS);
    expect(result.outcome).toBe('EXISTING_CONVERSATION');
    expect(result.messages).toHaveLength(20);
  });

  it('4. the "New message" heading is never evidence of emptiness: an all-isNew empty window is still only EMPTY_OBSERVED', async () => {
    const result = await settleThreadHistory(scripted([empty(true, 'Jane Doe')]), simWait, OPTS);
    expect(result.outcome).toBe('EMPTY_OBSERVED');
  });

  it('5. thread identity keeps changing through the bounded window -> UNKNOWN, never treated as empty', async () => {
    let toggle = true;
    const readOnce = async (): Promise<ThreadReadOutcome> => {
      toggle = !toggle;
      return empty(toggle, toggle ? 'A' : 'B');
    };
    const result = await settleThreadHistory(readOnce, simWait, OPTS);
    expect(result.outcome).toBe('UNKNOWN');
    expect(result.settled).toBe(false);
    expect(result.blockedState).toBeNull();
    expect(result.recipientMismatch).toBeNull();
  });

  it('5b. a thread anchor appearing mid-window (threadUrl changes) resets stability like any other identity change', async () => {
    const reads = [empty(true, 'Jane Doe', null), ...Array.from({ length: 200 }, () => empty(true, 'Jane Doe', 'https://www.linkedin.com/messaging/thread/2-x/'))];
    const result = await settleThreadHistory(scripted(reads), simWait, OPTS);
    expect(result.outcome).toBe('EMPTY_OBSERVED');
    expect(result.threadUrl).toBe('https://www.linkedin.com/messaging/thread/2-x/');
  });

  it('6. an inbound-only existing conversation is decisive on the first read (no polling needed)', async () => {
    const result = await settleThreadHistory(scripted([withMessages(1)]), simWait, OPTS);
    expect(result.outcome).toBe('EXISTING_CONVERSATION');
    expect(result.pollsUsed).toBe(1);
    expect(result.messages).toHaveLength(1);
  });

  it('7. an outbound-only existing conversation (no reply) is equally decisive on the first read', async () => {
    const outboundOnly: ThreadReadOutcome = { kind: 'messages', shownName: 'Jane Doe', isNew: false, threadUrl: null, messages: [{ direction: 'outbound', text: 'hi', sentAt: null }] };
    const result = await settleThreadHistory(scripted([outboundOnly]), simWait, OPTS);
    expect(result.outcome).toBe('EXISTING_CONVERSATION');
    expect(result.messages).toHaveLength(1);
  });

  it('8. a recipient mismatch discovered mid-settle stops immediately as UNKNOWN (not empty, not retried)', async () => {
    const result = await settleThreadHistory(scripted([empty(), { kind: 'recipient_mismatch', message: 'The open conversation is with someone else.' }]), simWait, OPTS);
    expect(result.outcome).toBe('UNKNOWN');
    expect(result.settled).toBe(false);
    expect(result.recipientMismatch).toMatch(/someone else/);
    expect(result.messages).toEqual([]);
  });

  it('9. a challenge/checkpoint observed mid-settle stops immediately with the account state surfaced', async () => {
    const state: LinkedInAccountStateResult = { state: 'CHECKPOINT', isAuthenticated: false, currentUrl: null, reason: 'checkpoint', detectedAt: new Date().toISOString() };
    const result = await settleThreadHistory(scripted([empty(), { kind: 'blocked', state }]), simWait, OPTS);
    expect(result.outcome).toBe('UNKNOWN');
    expect(result.blockedState?.state).toBe('CHECKPOINT');
  });

  it('the deadline is respected even when reads never stabilise at all (no infinite loop)', async () => {
    let n = 0;
    const started = Date.now();
    const result = await settleThreadHistory(async () => empty(true, `contact-${n++}`), simWait, OPTS);
    expect(result.outcome).toBe('UNKNOWN');
    expect(Date.now() - started).toBeLessThan(OPTS.maxWaitMs + 2 * OPTS.pollIntervalMs);
  });
});

describe('positive empty verification (the only route to EMPTY_VERIFIED)', () => {
  const positive = async (): Promise<EmptyVerification> => ({ verified: true, evidence: 'test: positive no-conversation signal' });

  it('a stable empty window + positive evidence + a confirming empty read -> EMPTY_VERIFIED (settled)', async () => {
    const result = await settleThreadHistory(scripted([empty()]), simWait, OPTS, positive);
    expect(result.outcome).toBe('EMPTY_VERIFIED');
    expect(result.settled).toBe(true);
    expect(result.emptyEvidence).toMatch(/positive no-conversation signal/);
  });

  it('a verifier that declines leaves the thread EMPTY_OBSERVED with its reason', async () => {
    const result = await settleThreadHistory(scripted([empty()]), simWait, OPTS, async () => ({ verified: false, reason: 'no list container' }));
    expect(result.outcome).toBe('EMPTY_OBSERVED');
    expect(result.emptyEvidence).toBe('no list container');
  });

  it('messages appearing on the confirming read after positive evidence win: EXISTING_CONVERSATION', async () => {
    let verified = false;
    const readOnce = async (): Promise<ThreadReadOutcome> => (verified ? withMessages(1) : empty());
    const result = await settleThreadHistory(readOnce, simWait, OPTS, async () => {
      verified = true;
      return { verified: true, evidence: 'x' };
    });
    expect(result.outcome).toBe('EXISTING_CONVERSATION');
  });

  it('the verifier is never consulted for an unstable window (UNKNOWN stays UNKNOWN)', async () => {
    const verify = vi.fn(positive);
    let n = 0;
    const result = await settleThreadHistory(async () => empty(true, `contact-${n++}`), simWait, OPTS, verify);
    expect(result.outcome).toBe('UNKNOWN');
    expect(verify).not.toHaveBeenCalled();
  });
});
