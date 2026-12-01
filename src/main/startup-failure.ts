export interface StartupFailureDeps {
  log: (message: string) => void;
  /** Must NOT block the main thread (see abortStartup). */
  showMessage: (title: string, message: string) => Promise<unknown>;
  exit: (code: number) => void;
  /** The process ends after this long even if nobody closes the message. */
  timeoutMs?: number;
}

export const STARTUP_FAILURE_EXIT_CODE = 1;
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Reports a failed startup and ends the process with exit code 1, exactly
 * once: when the message is closed, when it cannot be shown, or after the
 * timeout.
 *
 * The message must be asynchronous. dialog.showErrorBox runs a nested native
 * message loop on the main thread, and during startup Windows ended the
 * process from inside that loop (CoreMessaging.dll, 0xC0000602) before
 * app.exit(1) was reached.
 */
export async function abortStartup(title: string, message: string, deps: StartupFailureDeps): Promise<void> {
  try {
    deps.log(`[FATAL] ${title}: ${message}`);
  } catch {
    // A log that cannot be written must not prevent the exit.
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<void>((r) => {
      timer = setTimeout(r, deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    });
    await Promise.race([deps.showMessage(title, message), timeout]);
  } catch {
    // The message could not be shown: exit anyway.
  } finally {
    clearTimeout(timer);
    deps.exit(STARTUP_FAILURE_EXIT_CODE);
  }
}

/** Runs `start` only with a fully created context. When `bootstrap` throws, `fail` runs instead and nothing else starts. */
export async function runStartup<T>(bootstrap: () => T, start: (context: T) => void, fail: (err: unknown) => Promise<void>): Promise<boolean> {
  let context: T;
  try {
    context = bootstrap();
  } catch (err) {
    await fail(err);
    return false;
  }
  start(context);
  return true;
}
