# Release candidate 0.2.0 (meetings + campaign safety)

Status: **not released**; acceptance gates are still open. Use only the build below. The earlier `release-v0.2.0` and `release-v0.2.0-hold` folders have the same version number and installer name but not the final fixes (`release-v0.2.0` lacks the every-start hold): do not use them.

| | |
|---|---|
| Built from | branch `feature/rc3-meetings`, HEAD `1e4b96b` plus uncommitted changes (2026-11-25) |
| App folder | `release-v0.2.0-hold2\win-unpacked` |
| Installer | `release-v0.2.0-hold2\LinkProspect-Agent-Setup-0.2.0.exe` (91,667,353 bytes, unsigned) |
| SHA-256 | `6bc0df735a347eda87cfc29c6a5af0fb7ed384025dd28a2e50636c001c4bdcb8` |
| Database schema | 20 |

## Scope

Meeting proposals, booking, rescheduling, cancellation and reminders (see [09-meetings.md](09-meetings.md)); four RC4 fixes; campaign safety hardening.

## Campaign safety

On 24 Nov 2026, in a trial, the emergency stop was switched off in Settings and the campaign was resumed; 52 real messages were sent. 0.2.0 changes:

- The emergency stop is **ON by default**. A missing or corrupt value, or an unreadable database, also means ON.
- It is read from the database for every check, and again immediately before the Send click. Switching it on while a message is being typed clears the composer and sends nothing.
- Saving or resetting settings can never release it. Release needs the exact phrase `RELEASE EMERGENCY STOP`, checked in the main process.
- Releasing it first sets any running campaign to **Paused**. Resuming is a separate action whose dialog shows the stop state.
- **Every application start** (normal restart, crash, same version, upgrade, first install) switches the stop ON and sets running campaigns to Paused, in one verified transaction on the bare database before any scheduler, worker, provider or send service is built (`src/core/safety/startup-hold.ts`). If it cannot be verified, the app does not start. Drafts and approvals are kept.
- A second copy of the app exits without opening the database.
- A meeting message cannot be approved or sent if an offered time has passed, is under an hour away, or is no longer free, or if the booking it confirms no longer stands.

**Limit:** builds older than 0.2.0 do not have these protections. Do not open a 0.2.0 database with an older build unless you have checked the stop and campaign status. The original test database is still stored as RUNNING with the stop off, so opening it in RC3 resumes sending.

## Install and upgrade

1. Close the app. Back up `linkprospect.sqlite` with its `-wal` and `-shm` files (default folder: `%APPDATA%\LinkProspect Agent`).
2. Run the installer. It has the same application id as earlier builds, so it replaces an installed LinkProspect Agent. Windows may warn that it is unsigned.
3. First start: check the bar reads *Emergency stop ON* and the campaign is *Paused*.
4. Migrations 017-020 only add tables and nullable columns. Migration 018 and later are ignored by older builds.

The supplied trial launcher still starts the older `release-rc3-meetings` build; it was not changed.

## Google setup

1. Google Cloud project with the Calendar API enabled, and an OAuth client of type **Desktop app**. The callback is a random `http://127.0.0.1` port, so no redirect URI is registered.
2. Permissions requested: `openid`, `email` (account check), `calendar.freebusy` (busy times), `calendar.calendarlist.readonly` (choose the calendar), `calendar.events.owned` (create, move, cancel). All five are used.
3. Audience: **the publishing status is unknown**. Check it signed in as the project owner, at Google Auth Platform > Audience.
   - *External + Testing:* authorisation ends 7 days after consent (about 1 Dec 2026 for the current one).
   - *External + In production:* no 7-day limit. If a scope is marked sensitive under **Data access**, Google shows an unverified-app warning and a lifetime cap of 100 new users until verification.
   - *Personal:* no verification, no 7-day limit, no warning, only for the owner's account. It is chosen when the app is created and an External app cannot be switched to it.
4. Settings > Meeting Automation: client ID, secret, connect, choose calendar, paste the Meet link, open it, *mark link verified*.

Sources: [OAuth 2.0](https://developers.google.com/identity/protocols/oauth2), [Manage App Audience](https://support.google.com/cloud/answer/15549945), [Calendar scopes](https://developers.google.com/workspace/calendar/api/auth).

## Supervised acceptance

Keep the stop ON for part 1; it needs no LinkedIn sending.

1. **Calendar** (Settings > Meeting Automation > Calendar test). Use an attendee address you control.
   - Step 1: result OK, right account and calendar, slots Mon-Fri 9:00-17:00 UAE time.
   - Step 2 Create: event in LinkProspectUae, 20 minutes, Meet link, invitation received. Record the event id shown.
   - Step 3 Move: same event id, old time free, new time busy, attendee kept.
   - Step 4 Cancel: event gone, time free, cancellation received. Re-run step 1: no event reappears.
   - The test event has its own title and description; the title and description of a real booking are checked in part 3.
2. **Meet link:** open it signed in, confirm it is the intended room.
3. **LinkedIn** (separate approval, test contact only): proposal, exact choice, booking, confirmation, reschedule, cancel.

## Reminders

24 hours and 1 hour before, stored in the database. The app **does not send** them: *Copy* only copies the text. Skipped when the meeting is moved, cancelled or has started. There is no failed state, because the app delivers nothing; one not marked sent by the start becomes *Skipped: not sent before the meeting started*.

## Recovery and rollback

1. Close the app; restore the three backed-up database files.
2. Reinstall or start the previous build. **Check the stop and campaign status first** (see Limit above).
3. Disconnect Google in the app, or at <https://myaccount.google.com/permissions>.

## Evidence (2026-11-25)

- Full suite, one process per file, 60-second test limit: 79 files, 1123/1123 passed (26 Nov). Typecheck and lint clean.
- Incident and startup-hold regression `campaign-safety.test.ts`: 18/18.
- Failed startup hold: the old blocking error box crashed in Windows CoreMessaging.dll (0xC0000602). It is now non-blocking; the process exits with code 1 when the message is closed or after 60 seconds. Verified in the packaged app.
- Facebook reading while a page redirects: `facebook-navigation-race.test.ts` 7/7 (the previous code fails 6 of 7); `facebook-browser` 7/7. Instagram and Reddit readers use the same pattern and were not changed.
- Backup and restore: file copy, byte comparison and restart verified on an isolated copy.
- Packaged app, isolated copies: RUNNING with the stop off became PAUSED with the stop ON on upgrade, same-version restart, and relaunch after a forced kill. A second instance exited without a second hold. With the hold deliberately blocked, the app refused to start. LP-1022 unchanged; no message or browser activity recorded. These runs had no LinkedIn sign-in and were late evening, so the no-send evidence comes mainly from the stored state and the automated tests.
- Installer unpacked, not installed: `app.asar` identical to the tested app; no keys, tokens, client ID, Meet link or test doubles inside.
- All calendar writes and LinkedIn deliveries are tested against simulations only. Real Google evidence is limited to sign-in, token refresh, account, calendar list and free/busy.

## Known limitations

- Unsigned installer. Reminders sent by hand. Meet link verified by a person.
- Meetings filters stack vertically.
