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

