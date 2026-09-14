/**
 * Single-send mutex. Exactly one LinkedIn message may be inside the browser
 * send path at any moment, regardless of whether the scheduler or a manual
 * "Send Now" asked for it. Callers that cannot acquire the lock are told so
 * immediately (a typed BLOCKED result) rather than queued, so a user never
 * stacks up hidden sends by clicking twice.
 */
export class SendLock {
  private holder: string | null = null;
  private acquiredAt: number | null = null;

  get isLocked(): boolean {
    return this.holder !== null;
  }

  get currentHolder(): string | null {
    return this.holder;
  }

  /** Try to take the lock. Returns a release function, or null if it is held. */
  tryAcquire(holder: string): (() => void) | null {
    if (this.holder !== null) return null;
    this.holder = holder;
    this.acquiredAt = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holder = null;
      this.acquiredAt = null;
    };
  }

  heldForMs(now = Date.now()): number {
    return this.acquiredAt === null ? 0 : now - this.acquiredAt;
  }
}
