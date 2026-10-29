/** Raised when an operation did not settle in time. The operation itself may still be running. */
export class OperationTimeoutError extends Error {
  constructor(
    readonly label: string,
    readonly timeoutMs: number
  ) {
    super(`${label} did not respond within ${Math.round(timeoutMs / 1000)} s.`);
    this.name = 'OperationTimeoutError';
  }
}

/**
 * Wait for `promise`, but give up after `timeoutMs`. A timeout is NOT proof
 * that the operation failed: it may still finish later, so callers must treat
 * the outcome as unknown and reconcile real state before trying again.
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, timers: { setTimeoutFn?: typeof setTimeout; clearTimeoutFn?: typeof clearTimeout } = {}): Promise<T> {
  const set = timers.setTimeoutFn ?? setTimeout;
  const clear = timers.clearTimeoutFn ?? clearTimeout;
  return new Promise<T>((resolve, reject) => {
    const timer = set(() => reject(new OperationTimeoutError(label, timeoutMs)), timeoutMs);
    promise.then(
      (v) => {
        clear(timer);
        resolve(v);
      },
      (err) => {
        clear(timer);
        reject(err);
      }
    );
  });
}
