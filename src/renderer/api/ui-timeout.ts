/** The page stopped waiting. The operation may still be running in the app; reconcile the real state before retrying. */
export class UiTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`No answer after ${Math.round(timeoutMs / 1000)} s.`);
    this.name = 'UiTimeoutError';
  }
}

/**
 * Bound how long a page waits for one request, so a loading state always
 * ends. A timeout is never treated as a failure of the operation itself.
 */
export function withUiTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new UiTimeoutError(timeoutMs)), timeoutMs);
    promise.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        window.clearTimeout(timer);
        reject(err);
      }
    );
  });
}
