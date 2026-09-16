import { describe, expect, it } from 'vitest';
import { settleThreadHistory, type ThreadReadOutcome, type ThreadSettleOptions } from '../src/core/linkedin/thread-settle';
import type { LinkedInAccountStateResult } from '../src/shared/types/linkedin';

const OPTS: ThreadSettleOptions = { maxWaitMs: 10_000, pollIntervalMs: 100, minStableEmptyReads: 2 };
const noWait = async (): Promise<void> => undefined;
const empty = (isNew = true, shownName: string | null = 'Jane Doe', threadUrl: string | null = null): ThreadReadOutcome => ({ kind: 'empty', isNew, shownName, threadUrl });
const withMessages = (n = 1): ThreadReadOutcome => ({
  kind: 'messages',
  shownName: 'Jane Doe',
  isNew: false,
  threadUrl: 'https://www.linkedin.com/messaging/thread/abc/',
  messages: Array.from({ length: n }, (_, i) => ({ direction: 'inbound' as const, text: `msg ${i}`, sentAt: null }))
});

/** Live defect this exists to fix (2026-09-15): a first empty read raced LinkedIn's async thread attachment. */
describe('settleThreadHistory (the one shared settled-history algorithm)', () => {
  it('1. first read empty -> messages appear on the next read -> settled=true, NOT empty (never NEVER_CONTACTED)', async () => {
    const reads = [empty(), withMessages(2)];
    const result = await settleThreadHistory(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.messages).toHaveLength(2);
    expect(result.pollsUsed).toBe(2);
  });

  it('2. first read empty -> second stable empty read for the same verified recipient/thread -> settled empty (NEVER_CONTACTED permitted)', async () => {
    const reads = [empty(true, 'Jane Doe'), empty(true, 'Jane Doe')];
    const result = await settleThreadHistory(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.messages).toEqual([]);
  });

  it('3. a "New message" compose (isNew=true) that resolves into an existing thread (isNew=false, messages) is inspected, not trusted empty', async () => {
    const reads: ThreadReadOutcome[] = [empty(true, null), empty(false, 'Jane Doe'), withMessages(20)];
    // First read: empty compose. Second: identity changed (isNew flips) - resets stability, does not count toward "stable empty". Third: the resolved thread has messages.
    const result = await settleThreadHistory(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.messages).toHaveLength(20);
  });

  it('4. thread identity changes between empty reads -> stability resets; a same-identity empty read afterwards still needs its own confirmation', async () => {
    // isNew flips true -> false -> false: the first "false" read starts a fresh stability count (1), the second false read confirms it (2).
    const reads = [empty(true, 'Jane Doe'), empty(false, 'Jane Doe'), empty(false, 'Jane Doe')];
    const result = await settleThreadHistory(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.pollsUsed).toBe(3); // the identity change consumed a read without confirming anything
  });

  it('5. thread history stays unstable (identity keeps changing) through the bounded timeout -> settled=false (UNCLEAR), never treated as empty', async () => {
    const realWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    let toggle = true;
    const readOnce = async (): Promise<ThreadReadOutcome> => {
      toggle = !toggle;
      return empty(toggle, toggle ? 'A' : 'B');
    };
    // maxWaitMs=300, pollIntervalMs=50: identity flips every read, so stability never reaches 2 before the deadline.
    const result = await settleThreadHistory(readOnce, realWait, { maxWaitMs: 300, pollIntervalMs: 50, minStableEmptyReads: 2 });
    expect(result.settled).toBe(false);
    expect(result.blockedState).toBeNull();
    expect(result.recipientMismatch).toBeNull();
  });

  it('6. an inbound-only existing conversation is decisive on the first read (no polling needed)', async () => {
    const reads = [withMessages(1)];
    const result = await settleThreadHistory(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.pollsUsed).toBe(1);
    expect(result.messages).toHaveLength(1);
  });

  it('7. an outbound-only existing conversation (no reply) is equally decisive on the first read', async () => {
    const outboundOnly: ThreadReadOutcome = { kind: 'messages', shownName: 'Jane Doe', isNew: false, threadUrl: null, messages: [{ direction: 'outbound', text: 'hi', sentAt: null }] };
    const reads = [outboundOnly];
    const result = await settleThreadHistory(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(true);
    expect(result.messages).toHaveLength(1);
  });

  it('8. a recipient mismatch discovered mid-settle stops immediately (not treated as empty, not retried as unstable)', async () => {
    const reads: ThreadReadOutcome[] = [empty(), { kind: 'recipient_mismatch', message: 'The open conversation is with someone else.' }];
    const result = await settleThreadHistory(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(false);
    expect(result.recipientMismatch).toMatch(/someone else/);
    expect(result.messages).toEqual([]);
  });

  it('9. a challenge/checkpoint observed mid-settle stops immediately with the account state surfaced (existing safety-stop handling applies)', async () => {
    const state: LinkedInAccountStateResult = { state: 'CHECKPOINT', isAuthenticated: false, currentUrl: null, reason: 'checkpoint', detectedAt: new Date().toISOString() };
    const reads: ThreadReadOutcome[] = [empty(), { kind: 'blocked', state }];
    const result = await settleThreadHistory(async () => reads.shift()!, noWait, OPTS);
    expect(result.settled).toBe(false);
    expect(result.blockedState?.state).toBe('CHECKPOINT');
  });

  it('the deadline is respected even when reads never stabilise at all (no infinite loop)', async () => {
    const realWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    let n = 0;
    const readOnce = async (): Promise<ThreadReadOutcome> => empty(true, `contact-${n++}`);
    const startedAt = Date.now();
    const result = await settleThreadHistory(readOnce, realWait, { maxWaitMs: 300, pollIntervalMs: 50, minStableEmptyReads: 2 });
    expect(result.settled).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2_000); // bounded, never hangs
  });
});
