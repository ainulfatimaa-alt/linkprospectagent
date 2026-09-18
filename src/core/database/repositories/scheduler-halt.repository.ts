import type { AppDatabase } from '../database';

export interface SchedulerHaltRow {
  halted: number;
  halt_reason: string | null;
  halted_at: string | null;
  cleared_at: string | null;
  updated_at: string;
}

/** The halt as the scheduler works with it. */
export interface SchedulerHaltState {
  halted: boolean;
  reason: string | null;
  haltedAt: string | null;
  clearedAt: string | null;
}

/**
 * Single-row store for the scheduler's auto-send halt. It exists so the brake
 * survives a restart or a crash: an UNCERTAIN send or two consecutive failed
 * sends must keep auto-sending stopped until an operator has reviewed what
 * happened, and before this the reason lived only in process memory (live
 * incident 2026-09-18).
 *
 * Writes are immediate and tiny - the halt is set at the moment it is decided,
 * never at shutdown - so nothing is lost if the process dies. Independent of
 * the campaign lifecycle and of `schedulerEnabled`.
 */
export class SchedulerHaltRepository {
  constructor(private readonly db: AppDatabase) {}

  get(): SchedulerHaltState {
    const row = this.db.prepare('SELECT halted, halt_reason, halted_at, cleared_at, updated_at FROM scheduler_halt_state WHERE id = 1').get() as SchedulerHaltRow | undefined;
    if (!row) {
      this.db.prepare('INSERT OR IGNORE INTO scheduler_halt_state (id, halted) VALUES (1, 0)').run();
      return { halted: false, reason: null, haltedAt: null, clearedAt: null };
    }
    return {
      halted: row.halted === 1,
      reason: row.halted === 1 ? row.halt_reason : null,
      haltedAt: row.halted === 1 ? row.halted_at : null,
      clearedAt: row.cleared_at
    };
  }

  /** Persist a halt. The FIRST reason wins: a later failure must not overwrite the one the operator is being asked to review. */
  setHalt(reason: string, haltedAt: string): SchedulerHaltState {
    this.db
      .prepare(
        `UPDATE scheduler_halt_state
         SET halted = 1,
             halt_reason = CASE WHEN halted = 1 THEN halt_reason ELSE @reason END,
             halted_at = CASE WHEN halted = 1 THEN halted_at ELSE @haltedAt END,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = 1`
      )
      .run({ reason, haltedAt });
    return this.get();
  }

  /** Explicit operator acknowledgement. Only this clears a persisted halt; it changes nothing else in the app. */
  clear(clearedAt: string): SchedulerHaltState {
    this.db
      .prepare(
        `UPDATE scheduler_halt_state
         SET halted = 0, halt_reason = NULL, halted_at = NULL, cleared_at = @clearedAt,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = 1`
      )
      .run({ clearedAt });
    return this.get();
  }
}
