import type { AppDatabase } from '../database';

export interface DailyCounterRow {
  business_date: string;
  ramp_day: number;
  daily_limit: number;
  messages_eligible: number;
  messages_sent: number;
  messages_uncertain: number;
  last_message_sent_at: string | null;
  next_eligible_send_at: string | null;
  /** Last time a message entered the browser send path (confirmed OR uncertain); drives the minimum delay. */
  last_send_attempt_at: string | null;
  updated_at: string;
}

/**
 * Persists the per-business-day LinkedIn counter so an app restart never
 * resets progress. The send service increments `messages_sent` ONLY on a
 * CONFIRMED outcome; UNCERTAIN outcomes are tracked separately and still
 * count as an attempt for pacing purposes.
 */
export class DailyCounterRepository {
  constructor(private readonly db: AppDatabase) {}

  get(businessDate: string): DailyCounterRow | null {
    const row = this.db.prepare('SELECT * FROM linkedin_daily_counters WHERE business_date = ?').get(businessDate) as
      | DailyCounterRow
      | undefined;
    return row ?? null;
  }

  /** Ensure a row exists for the day (idempotent), updating the computed ramp day/limit. */
  ensure(businessDate: string, rampDay: number, dailyLimit: number): DailyCounterRow {
    this.db
      .prepare(
        `INSERT INTO linkedin_daily_counters (business_date, ramp_day, daily_limit)
         VALUES (@business_date, @ramp_day, @daily_limit)
         ON CONFLICT(business_date) DO UPDATE SET
           ramp_day = excluded.ramp_day,
           daily_limit = excluded.daily_limit,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
      )
      .run({ business_date: businessDate, ramp_day: rampDay, daily_limit: dailyLimit });
    const row = this.get(businessDate);
    if (!row) throw new Error('Daily counter row missing after ensure');
    return row;
  }

  /** CONFIRMED send: increments the confirmed counter and records the timestamps used for pacing. */
  recordConfirmedSend(businessDate: string, sentAt: string): void {
    this.db
      .prepare(
        `UPDATE linkedin_daily_counters
         SET messages_sent = messages_sent + 1,
             last_message_sent_at = @sentAt,
             last_send_attempt_at = @sentAt,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE business_date = @businessDate`
      )
      .run({ businessDate, sentAt });
  }

  /** UNCERTAIN send: never touches the confirmed counter, but the attempt still spaces the next send. */
  recordUncertainSend(businessDate: string, attemptedAt: string): void {
    this.db
      .prepare(
        `UPDATE linkedin_daily_counters
         SET messages_uncertain = messages_uncertain + 1,
             last_send_attempt_at = @attemptedAt,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE business_date = @businessDate`
      )
      .run({ businessDate, attemptedAt });
  }

  setEligible(businessDate: string, eligible: number): void {
    this.db
      .prepare(`UPDATE linkedin_daily_counters SET messages_eligible = @eligible WHERE business_date = @businessDate`)
      .run({ businessDate, eligible });
  }

  /** Earliest business date with a counter row; used to derive the ramp start if settings lack one. */
  earliestDate(): string | null {
    const row = this.db.prepare('SELECT MIN(business_date) AS d FROM linkedin_daily_counters').get() as {
      d: string | null;
    };
    return row.d;
  }
}
