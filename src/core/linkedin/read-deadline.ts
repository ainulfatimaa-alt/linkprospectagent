/**
 * Upper time bound for one read-only LinkedIn browser operation (a thread
 * history read, one page of the connections list).
 *
 * The provider's own steps have timeouts, but a whole read could still hang
 * (a page that never settles, a stuck browser). Before this bound a hung read
 * kept the sync batch "in progress" forever and every sync button disabled.
 *
 * On a timeout the caller gets `timedOut: true` and must stop its batch; the
 * late result is discarded (nothing is written from it). The operation itself
 * may still be using the browser, so `pending` is returned: the caller keeps
 * the shared browser lock until it settles, which means no send can start on
 * a page that is still busy.
 */
export const HISTORY_READ_TIMEOUT_MS = 120_000;
export const CONNECTIONS_PAGE_TIMEOUT_MS = 180_000;

export type DeadlineResult<T> = { timedOut: false; value: T } | { timedOut: true; pending: Promise<unknown> };

export async function withReadDeadline<T>(op: Promise<T>, ms: number): Promise<DeadlineResult<T>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    const winner = await Promise.race([op.then((value) => ({ value })), timeout]);
    if (winner === 'timeout') return { timedOut: true, pending: op.then(() => undefined, () => undefined) };
    return { timedOut: false, value: winner.value };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function describeTimeout(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} minute${ms === 60_000 ? '' : 's'}` : `${Math.round(ms / 1000)} seconds`;
}
