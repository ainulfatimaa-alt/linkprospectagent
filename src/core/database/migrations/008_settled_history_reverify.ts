import type { Migration } from '../migrator';

/**
 * Fixes a proven live safety gap: connection history was classified from a
 * single read of the LinkedIn thread, taken right after the composer was
 * found. LinkedIn attaches an existing thread to the composer
 * asynchronously, so that first read can come back empty for a contact who
 * was, in fact, already messaged - and the connection was then classified
 * NEVER_CONTACTED. The send-time EXISTING_CONVERSATION guard caught the
 * cases seen live (1, 2 and ~20-message threads) before anything was sent,
 * but the classification itself stayed wrong and, on its own, would make
 * the prospect look Stage-0 eligible again.
 *
 * `history_verified_settled` records whether a connection's current
 * classification came from the settled reader (thread-settle.ts, used by
 * both classification and FIRST_MESSAGE send-time verification from here
 * on) rather than the old single-read one. Existing rows did not use it, so
 * they default to 0 (unverified). Only NEVER_CONTACTED is unsafe from the
 * old reader - every other state was reached because messages WERE found,
 * which was always decisive - so those are backfilled as already verified;
 * this migration does not re-contact LinkedIn or change any of them.
 *
 * Prospects behind an unverified NEVER_CONTACTED connection are parked
 * requiresReview (the same NEEDS_REVIEW gate the send-time parking fix
 * uses) so they cannot become sendable Stage-0 outreach merely because the
 * old classification exists. A future history batch that re-classifies the
 * connection through the settled reader sets history_verified_settled = 1
 * and, for a genuine NEVER_CONTACTED result, clears requiresReview again
 * (see ConnectionSyncService.persistClassification) - the same path an
 * operator's "Mark eligible" already uses. This migration never sends
 * anything and never re-syncs LinkedIn itself.
 */
export const migration008: Migration = {
  version: 8,
  name: 'settled_history_reverify',
  up: (db) => {
    db.exec(`
      ALTER TABLE linkedin_connections ADD COLUMN history_verified_settled INTEGER NOT NULL DEFAULT 0;

      UPDATE linkedin_connections
        SET history_verified_settled = 1
        WHERE conversation_state <> 'NEVER_CONTACTED';

      UPDATE linkedin_prospects
        SET requires_review = 1,
            review_reason = 'Classified NEVER_CONTACTED by the pre-fix history reader (async thread-attachment race); re-verify with the settled reader before first-message outreach.'
        WHERE requires_review = 0
          AND do_not_contact = 0
          AND id IN (
            SELECT prospect_id FROM linkedin_connections
            WHERE conversation_state = 'NEVER_CONTACTED' AND history_verified_settled = 0 AND prospect_id IS NOT NULL
          );
    `);
  }
};
