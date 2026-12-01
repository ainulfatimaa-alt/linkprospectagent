# Development status (release candidate 0.1.0)

For the developer and the reviewer. Client-facing guides are in this folder's [README](README.md).

## Verified locally

- Automated tests (Vitest, under Electron's Node ABI): all pass. Run them with `node scripts/electron-node.cjs node_modules/vitest/vitest.mjs run --pool=forks`.
- Typecheck (`tsconfig.node.json`, `tsconfig.web.json`) and ESLint: clean.
- `pnpm build` succeeds; `electron-builder --win nsis` produces `release/LinkProspect-Agent-Setup-0.1.0.exe` (unsigned).
- Packaged app (`release/win-unpacked`) started against an **isolated** database and browser profile: every page renders, IPC works, invalid input is rejected, no console errors, clean shutdown.
- Migrations 011–015 applied to a **copy** of the production database: row counts unchanged, integrity check ok, foreign-key check clean, re-run applies nothing, campaign still PAUSED.
- Facebook, Instagram and Reddit providers run in a real headless Chrome against sealed local fixture pages (no network: dead proxy + every host name unresolvable), including sign-in detection, challenges, rate limits, private sources, Stop and session persistence across a browser restart.

## Not verified (needs live authorization or the client)

- Any LinkedIn sending with the new code (the campaign stays paused). The first-message evidence gate has unit and integration tests against a fake provider; it has **not** been run against live LinkedIn.
- Re-synchronizing the 42 connections previously marked never-contacted without proof.
- Facebook, Instagram and Reddit research against the live sites: only tested against local fixture pages in a real headless browser (all network blocked) and with scripted providers. The real markup (Facebook feed/post selectors; Instagram grid, post caption/time/location; old.reddit.com listings and posts) and the sign-in / challenge / rate-limit detection (session cookies `c_user`, `sessionid`, `reddit_session`) must be verified with the client's accounts during supervised acceptance.
- WhatsApp: no link is implemented (`UnavailableWhatsAppProvider`); the provider decision belongs to the client.
- Running the NSIS installer on a clean Windows machine; code signing.

## Database migrations added

| Version | Purpose |
|---|---|
| 011 | Reply approvals (columns on `approval_requests`), WhatsApp command audit columns, `linkedin_connections.empty_evidence_verified` |
| 012 | Social discovery: `discovery_sources`, `discovery_jobs`, `social_posts`, extra lead columns |
| 013 | `secrets` (credentials encrypted with Windows DPAPI via Electron `safeStorage`) |
| 014 | `facebook_research_tasks` (queued / supervised Facebook group research runs) |
| 016 | AI research: `research_runs`, `research_run_sources`, `research_saved_searches` (new tables) |
| 017 | `research_saved_searches.daily_time`, `.export_folder` (nullable columns: per-saved-research daily time and Excel folder) |
| 015 | `social_research_tasks`: research tasks for Facebook, Instagram and Reddit (platform column, `disconnected` / `restricted` end states); existing Facebook tasks are copied with the same ids, the 014 table is left unused |

All additive; no existing row is changed. The Reddit / Meta API clients were removed (client decision: browser sessions only); API credentials saved earlier stay encrypted and unused until removed in Settings. Migration 012 was edited before release (source kind `facebook_page` replaced by `facebook_group`, three extra source-health values); it has never been applied to the production database. They run automatically the first time the app opens a database.

## 2026-10-27 release candidate (RC3)

**Live findings (read-only, from a copy of the test database).**
- **Stall and Resume.** The hour without sends (10:32–11:31Z) and Resume stuck on *Working…* had one cause: a LinkedIn browser call that never returned. The session lock and Playwright's `page.evaluate` had no time bound, so the scheduler cycle and Resume's health check waited on each other forever.
- **Moving next-send time.** BLOCKED attempts never move the pacing clock, so the displayed next-send time collapsed to "now" and ticked along with the clock. The same recipient was also retried every cycle, because selection is by ascending id.
- **LP-1006** was delivered (2026-10-26 20:59Z). The UI showed only the decision.
- **LP-1005** was parked after two empty AI replies, but the reason was never recorded on the approval.
- **Reddit false CAPTCHA.** Any reCAPTCHA iframe counted as a challenge, including the invisible one that www.reddit.com embeds on ordinary pages.

**Changes.**
- Bounded LinkedIn and social browser operations: on a timeout the state becomes UNKNOWN and late results are ignored.
- A 15-minute scheduler watchdog: a stalled cycle no longer blocks the scheduler, and the send lock still prevents double sends.
- A 30-minute recipient cooldown after transient browser blocks.
- Idempotent, single-flight start/resume; the health check is refused while the browser is busy.
- The campaign *Sending status* shows the real reason a campaign is not sending, instead of just RUNNING.
- Approval decision and delivery are shown separately, with "queued" wording.
- One-prompt AI research (migration 016: `research_runs`, `research_run_sources`, `research_saved_searches`), with source discovery on each platform's own search page.
- Dashboard restructured.
- Excel: *Research run ID*, *Confidence* and *Announcement date* columns.

**Not changed on purpose.** BLOCKED and FAILED attempts still do not move the pacing clock: tests pin that design, and an operator can retry a clean failure at once.

**Unverified live.** Facebook group search, Instagram tag and keyword-search pages, and old.reddit community search markup. No live send, social collection or production-database change was made.

## RC4 (2026-10-27, evening)

**Findings from the first live AI research run (AR-1, read-only from a copy of the test database).**
- **Facebook was not examined.** No Facebook source was ever discovered or selected; the group search was only behind a small per-platform button.
- **Instagram suggestions were all restaurant hashtags.** Hashtags were interleaved by place and capped at 8, so restaurant tags filled every slot.
- **Reddit searched property only.** One OR query of the first 5 phrases was used, and the cap of 8 phrases was filled by property terms.
- **Two genuine openings were dropped.** "We're NOW OPEN… Join us at Khaza Grill" and "newly opened @fishermanshub_dubai" scored 0: the model gave no business name, and the text fallback only matched "X now open" / "welcome to X".
- **The two saved business leads.**
  - *Bebek Restaurant* is an ordinary promotion with no opening wording. It was kept as "possible opening".
  - *Kurinji Restaurant* is a "coming to Muwaileh… #ComingSoon" teaser; *Possible opening – unverified* is correct.
  - Both records were left unchanged.

**Changes.**
- **Search terms:** round-robin over categories and locations; property and business phrases interleaved; caps raised to 16.
- **Reddit:** one property query and one business query per community, plus "All of Reddit" searches.
- **Instagram:** opening hashtags across every business type; property tags listed but not pre-selected.
- **Find Facebook Groups:** a prominent call to action, a "Find sources on all connected platforms" button, and a not-examined warning before a run starts.
- **Classifier (grounded only):**
  - names after "join us at / visit", an @handle after "newly / just opened", and the posting account for a first-person "we're now open";
  - opening hashtags (#NowOpen, #ComingSoon) count as evidence;
  - "possible opening" requires an opening word.
- **Separate tabs:** Real Estate Leads and New Business Leads, each with publication/discovery date filters (today, yesterday, 7 / 30 days, custom), emirate, platform, category, confidence, verification, a details view, and export selected / filtered / today.
- **Original post link guard:** group, profile, hashtag and search URLs are never shown or exported as a post link (applied at storage and at read).
- **Excel:**
  - the mandatory columns come first, in order;
  - real date and time cells; publication timezone or Unknown;
  - client category and status labels; Research run ID from the job;
  - High Priority sheet with publication date and time;
  - Search History with the platform and the categories actually searched;
  - export by lead type, selected IDs or publication date.
- **Run diagnostics:** a per-platform funnel built from stored task results, post classifications and leads.
- **Daily research (migration 017):** a time, platforms, date window and Excel folder per saved research; the workbook is written after the operator completes the day's run.
- **Navigation and Dashboard:** the requested primary navigation; the dashboard adds the LinkedIn counters (first messages, follow-ups and approved replies today; eligible, blocked and cooling-down recipients; last scheduler check; latest problem) and a research prompt box.

**Unchanged.** LinkedIn sending rules, limits, pacing and approvals. No live send, collection, group join or production-database change was made.

## RC4 completion (2026-10-29)

**Zero property leads (AR-1, read-only from a copy of the testing database).** No property post was ever stored, so nothing was lost in classification, filtering or export. The leads were missing at source selection and collection:

- Facebook: not examined (no group selected).
- Instagram: only restaurant hashtags were read (8 posts: openings, promotions, one non-UAE).
- Reddit: the four searches saw 0 posts. The property query was one OR of five exact phrases. Under the RC4 plan, phrases were still taken category by category, and the caps (8 property phrases in the plan, 6 per query) dropped villa-rent, office and commercial phrases entirely.

AR-1 ran on the RC3 plan. The RC4 plan fixes Instagram and Facebook coverage; the Reddit gap is fixed below.

**Changes.**
- **Facebook groups found automatically.** When Facebook is in the plan and no group is selected:
  - preparing a run (signed in) starts Facebook's own group search;
  - *Start research now* starts the search first if it has not run yet, and returns the run not started;
  - the groups are listed for review, and the run starts only when a group is selected;
  - otherwise the reason is shown (*not signed in*, *no readable group found*, *stopped by Facebook*, *select groups*), and only an explicit *Start without Facebook* runs the other platforms (reported "not examined (your choice)", run Partial);
  - enabled groups already on the Facebook list are added pre-selected and not searched again; discovered duplicates are not added twice;
  - daily runs never search by themselves.
- **Reddit property query:** phrases are taken one per category in turn, and a query holds up to 8 phrases. Rent, buy, villa, office and commercial are each searched.
- **Prompt reading:** "shops to rent / to lease" counts as commercial-property demand (before, only "for rent").
- **Lead details:** the post text includes the post title, so an evidence sentence quoted from a Reddit title is visible in the details view.
- **Exports:** an export with no matching leads says the workbook has headers only.

**New tests:**
- `facebook-auto-discovery` (6 tests);
- `property-pipeline` (3): search coverage, and seekers through collection → classification → location/date filter → lead, with adverts, non-UAE and old posts rejected;
- `daily-research-persistence` (2): restart, duplicate prevention, actionable failure;
- one High Priority sheet test.

**Still unverified live:** everything listed under *Not verified* above, plus the automatic Facebook group search against the live Facebook page. The supervised steps are in the acceptance checklist, section N.


## RC3 + Meetings (2026-11-21, branch `feature/rc3-meetings`)

AI meeting proposals and Google Calendar booking. Operator guide: [09-meetings.md](09-meetings.md).

**Source base.** RC3 was never committed separately (it exists only as `release-rc3\win-unpacked\resources\app.asar`). This branch is built from `main` at 222a20a, which contains RC3 **and** RC4. The meetings build therefore also carries the RC4 changes and migration 017.

**Design (short).**
- Meeting messages are ordinary reply drafts (prompt version `meeting-<kind>`) on reply candidates. They go through Approvals and `OutboundSendService` like any reply: same daily limits, pacing, campaign pause, emergency stop, do-not-contact and opt-out checks.
- Times, duration and link are produced by the app only: free/busy + meetings already holding the room + held offers. Groq writes only the opening sentence and is rejected if it mentions a time or link. Slot choice from a reply is deterministic (`slot-resolver.ts`).
- Booking: a re-check of free/busy just before the write. A deterministic event id (`lp<install salt>m<meeting>a<attempt>`) is recorded in `meeting_booking_attempts` **before** the API call. A 409 or unanswered write is resolved by reading that id. BOOKED only after Google confirms. On start, `recoverAfterRestart()` verifies every in-flight attempt.
- Database guards: one active meeting per prospect, one in-flight calendar write per meeting (partial unique indexes).
- OAuth: installed-app loopback with PKCE and state, `login_hint`, the account checked against `meetingExpectedAccount`, scopes checked; mismatch revokes and stores nothing. Refresh token DPAPI-encrypted in `secrets` (not in `secrets.status()`), access token in memory only, redaction of Google token formats in logs.
- Rollout defaults: auto-propose on; auto-book off; approval required; both locked until `meetingAcceptanceConfirmed`.

**Tests.** Full suite: **73 files, 1029 tests, all passing** (956 before this feature + 73 new): `meetings-rules` (26), `meetings-flow` (33, fake LinkedIn + fake calendar), `google-calendar-oauth` (11, fake Google over a real loopback), `migration-018` (3). Typecheck and lint clean.

**Migration verified on an isolated copy** of `linkprospect-testing\linkprospect.sqlite` (schema 16):
- applied `17_daily_research_schedule` and `18_meetings` → schema 18;
- all 29 existing tables: same row counts and identical content (SHA-256 of every row before/after);
- integrity_check ok, foreign_key_check empty, a second run applies nothing;
- the original database files' SHA-256 were unchanged afterwards.

**Packaged smoke test** (`release-rc3-meetings\win-unpacked`, isolated DB copy, empty browser profiles, emergency stop on): starts, migrates, writes the 24 new default settings, restores the campaign PAUSED, logs no error, sends nothing, creates no meeting. The unchanged **RC3** executable was then started on the same upgraded copy: it starts normally (unknown newer migrations are ignored), so swapping executables is a valid rollback.

**Build output (new directory, RC3 untouched).**
- `release-rc3-meetings\win-unpacked\LinkProspect Agent.exe`
- `release-rc3-meetings\LinkProspect-Agent-Setup-rc3-meetings.exe` (unsigned). It has the same app id as RC3: running it on a machine replaces the installed LinkProspect Agent. Do not run it on the client machine before approval.

**Trial launcher.** `linkprospect-testing\start-test-rc3-meetings.cmd`:
- On the first run it copies the test database to `linkprospect-testing\rc3-meetings\`.
- `scripts\prepare-meetings-trial.ts` then pauses RUNNING campaigns **in the copy** and switches the emergency stop on. That script refuses the active test database.
- It backs up the copy before every start, and uses the same LinkedIn test profile as RC3, so RC3 must be closed first.
- `start-test-rc3.cmd` and `linkprospect.sqlite` are not touched.
- Note: the active test database has the campaign recorded as **RUNNING** (last written 2026-11-05).

**Backup before migrating a real database.** With the app closed, copy `linkprospect.sqlite`, `linkprospect.sqlite-wal` and `linkprospect.sqlite-shm` together to a dated folder. Both launchers already do this.

**Rollback.**
1. Close the app.
2. *Keep the data:* start the previous executable (`start-test-rc3.cmd`). Tables 018 adds are ignored by RC3, and nothing in existing tables was changed.
3. *Exact previous state:* restore the three files from the backup taken before the first meetings start.
4. In Google: **Disconnect** in the app (revokes the authorisation), or remove access at <https://myaccount.google.com/permissions>. Events already booked stay in the calendar.

**Not verified (needs authorisation and the client):**
- the live Google sign-in, consent screen and token refresh against Google;
- real free/busy, event creation, invitations, moving and cancelling;
- the Meet link opening;
- proposal and confirmation messages sent on LinkedIn;
- a visual check of the Meetings page and the Meeting Automation panel in the packaged app (compiled, typechecked and started; not inspected on screen);
- the 7-day refresh-token expiry while the consent screen is in *Testing*.

The supervised steps are in [09-meetings.md](09-meetings.md#7-safe-rollout).

**Known issues inherited from RC4** (unchanged by this branch, see the earlier diagnoses): a PROFILE_NOT_FOUND follow-up can be retried in a loop and starve replenishment; *Sync next batch* can move the phase from conversations back to connections; connection-sync browser reads have no time bound; the follow-up cap counts only app-sent follow-ups.

## RC3 + Meetings, phase 2 (2026-11-22): RC4 fixes and supervised calendar test

**Four inherited RC4 issues fixed** (regression tests: `tests/rc4-regressions.test.ts`, 13 tests):

1. **PROFILE_NOT_FOUND retry loop.**
   - *Cause:* a send that failed because LinkedIn says the profile does not exist ended as FAILED. FAILED is not a "live" follow-up status, so `ensureDueCandidates` created a new candidate on the next cycle, which was drafted (Groq call), sent, failed again and halted the scheduler (17 times for one contact).
   - *Fix:* PROFILE_NOT_FOUND is a permanent failure (`PERMANENT_FAILURE_CODES`). The send stays FAILED and still counts toward the two-failure halt. The follow-up/reply candidate becomes REQUIRES_REVIEW (live, so no new one is created) and the prospect is flagged for review. Nothing is re-drafted or re-sent automatically. Transient failures are unchanged.
2. **"Sync next batch" returned to the connections phase.**
   - *Cause:* `connectionsBatch` set `phase = next ? 'connections' : 'conversations'` even when the list had already been completed.
   - *Fix:* the phase only moves forward. Newly found connections after completion are simply pending history. The cursor still advances; checked history is never reset.
3. **No upper time bound on LinkedIn reads.**
   - *Cause:* a read that never returned kept the batch "in progress" and every sync button disabled.
   - *Fix:* `read-deadline.ts`: 2 minutes per conversation read, 3 minutes per connections page (sync and stale-outbound refresh). On a timeout the batch stops with a clear reason, nothing from the late read is written, and the connection stays unchecked.
   - The browser lock is held until the stuck read actually ends, so no send can start on a busy page; another batch explains that the read is still running.
4. **Follow-up cap ignored imported outbound history.**
   - *Cause:* `followUpMaximumAttempts` counted only the app's own SENT follow-up rows.
   - *Fix:* `priorFollowUpCount` = max(app-sent follow-ups, delivered outbound messages − 1, conversation stage − 1), used when creating candidates, when drafting (policy) and at send time.
   - Effect on the testing data: contacts already followed up several times by hand (stages 7-10) get no further automatic follow-up with the default cap of 2.

**Supervised Google Calendar test** (Settings → Meeting Automation → *Calendar test (supervised)*, `calendar-test.service.ts`, `tests/calendar-test.test.ts`, 7 tests):
- step 1 is read-only (account, permissions, calendars, free/busy, free slots under the rules);
- steps 2-4 (create / move / cancel) are one confirmed operator click each, on a single event titled "[LinkProspect TEST] Calendar check - safe to delete", id namespace `lp<salt>t…` (never a meeting id);
- an invitation is sent only to a test attendee typed by the operator (otherwise `sendUpdates=none`); the same schedule rules and free/busy check as real bookings;
- a lost answer is verified by id, one test event at a time, and its state survives a restart;
- no meeting row, approval or LinkedIn message is ever created.

**Trial launcher:** the safety preparation (running campaigns → PAUSED, emergency stop ON, in the copy only) now runs before **every** start, not only when the copy is created. `prepare-meetings-trial.ts` refuses the active test database by exact path and by folder.

**Also fixed:** the Google sign-in listener could leave a rejected promise unobserved (a redirect arriving while the browser was still being opened, or a time-out after opening failed). The sign-in was still refused correctly, but Node reported an unhandled rejection; it is now observed when created.

**Checks (2026-11-22):** typecheck and lint clean; full suite 75 files, 1049 tests passing (1029 before this phase + 13 RC4 regressions + 7 calendar test). The sign-in fix was re-verified on the OAuth and meeting-flow files (44 tests, no unhandled errors).

**Rebuild and packaged checks (2026-11-23), `release-rc3-meetings` from commit b5f7ace:**
- packaged app driven on an isolated database copy (empty browser profiles, emergency stop on): Meetings page, Meeting Automation and Calendar test panel render with no renderer errors; the read-only check reports NOT_CONFIGURED and *Create test event* stays disabled;
- against the pre-migration copy, 25 of 30 tables are identical in every original column. The other five are expected: schema_migrations, settings (24 defaults, emergency stop), activity_log, linkedin_campaigns (RUNNING to PAUSED by the trial preparation) and linkedin_daily_counters (one empty row for the day, 0 sent);
- trial launcher dry-run twice in a scratch folder with the app replaced by a harmless program: copy, backup and preparation work, the campaign is PAUSED and the emergency stop ON; the "already running" guard refuses to start. It now calls Windows' find.exe by full path and uses CRLF line endings;
- `release-rc3` (124 files) and the active test database files: SHA-256 unchanged.

Not verified live: Google sign-in, free/busy, event and invitation writes, LinkedIn sends.

**Full suite on the final code (2026-11-23):** 75 files, 1049 tests, 0 failed, no unhandled errors, run as 8 shards with 2 workers and JSON reports. Two unsharded runs (and the first try of shard 1) ended early with exit code 0 and no summary on this PC (about 0.4 GB RAM free; cause not proven): always check the totals, not the exit code.

## RC3 + Meetings, phase 3 (2026-11-25): lifecycle completion

**Trial state found before this phase** (read from a copy of `linkprospect-testing\rc3-meetings`, nothing changed):
- Google connected as linkprospectsuae@gmail.com with the 5 scopes, calendar "LinkProspectUae", Meet link xif-aiwc-nvk verified, read-only calendar check OK.
- 2026-11-24: emergency stop switched off by the operator (09:11), campaign resumed (09:36). The trial build sent 52 LinkedIn messages (51 follow-ups, 1 first message) until the campaign was paused (21:00). The emergency stop is still off.
- One real meeting proposal (Anurag Pandey, LP-1022) waits in Approvals; it offers 25, 26 and 27 Nov.

**Changes:**
- **Meeting-request detection** (`meeting-intent.ts`): a context-aware detector replaces keyword matching. Pleasantries are removed first ("nice to meet you", "thanks for connecting", "call it a day"), then a request is needed in context: request verb + meeting noun, modal + talking verb, availability ask or invite ask. Negations are handled. The general reply classifier's MEETING_INTEREST label alone no longer triggers a proposal.
  - *Before:* "Nice to meet you too!" proposed a meeting; "Can we discuss this?", "Let's connect next week" and "Ping me a time that works" did not.
- **Calendar event:** title "Partnership Discussion – [Name]"; description with prospect, purpose, duration, timezone, LinkedIn profile, internal references (meeting, prospect, conversation) and the Meet link. Private properties carry the meeting, prospect and conversation ids.
- **Meet link:** an unverified link blocks proposals, bookings and confirmations, and changing the link clears its verification. Evidence: meet.google.com answers real and invented codes identically (HTTP 302 to /unsupported) to an anonymous request, so no automated validity check is possible.
- **Reminders** (migration 019 `meeting_reminders`, additive):
  - Persistent rows per (meeting, offset, start), UNIQUE.
  - Prepared by a database-only pass on every scheduler tick (also with no running campaign or the emergency stop on), at start-up and on page refresh.
  - Moved meeting: old reminders SKIPPED, new ones created. Cancelled/declined/completed: SKIPPED. Never prepared after the start.
  - Google pop-up reminders are set on the event.
  - LinkedIn delivery is by the operator (copy, then Mark sent). **Not automatic:** the send path has no verified mode for an unprompted message to a contact who has replied.
- **Bug fixed (from phase 1):** the Meetings tab search queried non-existent columns (`linkedin_profile_url`, `company_name`) and failed with an error. Regression test added.

**Tests:** `tests/meeting-intent.test.ts` (31) and 8 new lifecycle tests in `meetings-flow.test.ts`: reminders once/restart/due/sent, move/cancel, started, unverified link, confirmation failure then retry with no second event, duplicate confirmation gives one event, auto-book conflict gives alternatives, search/date range. Migration 019 verified on a copy of the trial database (34 tables identical, integrity ok, re-run no-op).

**Not verified live:** Google event create/move/cancel and invitations against the real calendar (supervised test panel ready); LinkedIn proposal/confirmation delivery to a test contact; the OAuth consent-screen status (Cloud Console would not load in the browser here).

## Release candidate 0.2.0 (2026-11-25)

Campaign safety hardening, stale meeting-message guard, migration 020 (install state). Scope, evidence, install, recovery and open items: [10-release-0.2.0.md](10-release-0.2.0.md).
