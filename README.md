# LinkProspect Agent

A lightweight Windows desktop application (Electron + React + TypeScript + SQLite) that will
act as a local outreach and lead-intelligence assistant:

- LinkedIn messaging to existing connections (first messages, no-reply follow-ups, up to 100/day)
- Reply approvals on the desktop (WhatsApp command channel built; no WhatsApp link shipped)
- UAE new-business and property-demand lead discovery (supervised Facebook, Instagram and Reddit research in the operator's own signed-in browser windows - no social APIs - and manual import)
- Excel lead reports

Everything runs locally on the user's PC. There is no SaaS backend, no n8n, no Rocket.Chat.

**Client documentation and current status: [docs/](docs/README.md)**
([development status](docs/DEVELOPMENT-STATUS.md)). The phase notes below are the historical
development log; LinkedIn posting / content calendar was removed from scope.

## Phase status

- **Phase 1 - foundation**: complete (below).
- **Phase 2 - LinkedIn browser/session foundation**: complete (see "Phase 2" section).
- **Phase 3 - guarded first-message outreach**: complete (see "Phase 3" section). Live send not yet
  exercised against a real LinkedIn account (client credentials pending).
- **Phase 3.5 - existing connections, conversation routing, follow-ups, global daily cap**: complete
  (see "Phase 3.5" section). Sync and follow-up send not yet exercised live.
- **Release candidate**: reply approvals, WhatsApp command channel (no provider), social lead
  discovery, Excel reports, encrypted credentials, Windows installer. See
  [docs/DEVELOPMENT-STATUS.md](docs/DEVELOPMENT-STATUS.md).

## Phase 1 scope

Phase 1 is the **foundation only**:

| Area | Status |
| --- | --- |
| Electron skeleton with secure IPC (contextIsolation, no nodeIntegration, sandboxed renderer) | Done |
| React renderer with dark dashboard UI and full sidebar navigation | Done |
| SQLite database + forward-only migrations | Done |
| Typed `SettingsService` (all Phase 1 settings incl. LinkedIn daily ramp) | Done |
| `PersonaService` + Persona editor screen | Done |
| Central `GroqService` (`generateText`, `generateStructured`, connection test) | Done |
| `ActivityService` + Activity page (newest first, filterable) | Done |
| Dashboard with live counts (zero for unimplemented modules) | Done |
| Daily ramp / pacing calculator (`src/core/linkedin/ramp.ts`) + persisted daily counter | Done (calculation only) |
| Provider/service **interfaces** for later phases | Done (interfaces only) |
| WhatsApp, UAE scraping, approvals workflow, scheduler, message sending | **Not implemented** (placeholder screens) |

## Phase 2 - LinkedIn browser / session foundation

Phase 2 adds the browser session layer and nothing else: no messages are sent, no replies
are read, no prospects are scraped, no connection requests are made.

| Piece | Where |
| --- | --- |
| Playwright (`playwright-core`, installed Chrome/Edge channel, no bundled browser) | `package.json` |
| `LinkedInBrowserProvider` - the only file that touches Playwright | `src/core/linkedin/LinkedInBrowserProvider.ts` |
| Dedicated persistent profile path resolver | `src/core/linkedin/browser-paths.ts` |
| Pure account-state classifier (URL + DOM signals, fixture-testable) | `src/core/linkedin/account-state.ts` |
| Pure pause policy | `src/core/linkedin/pause-policy.ts` |
| `LinkedInSessionService` - login flow, watcher, pause, status, logging | `src/core/linkedin/linkedin-session.service.ts` |
| IPC: `linkedin:getStatus / checkConnection / openLogin / closeBrowser` (no inputs) | `src/main/ipc/linkedin.ipc.ts` |
| Settings > LinkedIn Automation status panel + browser settings | `src/renderer/components/linkedin/LinkedInStatusPanel.tsx` |
| Dashboard connection indicator | `src/renderer/components/linkedin/LinkedInIndicator.tsx` |

### Login flow

1. Settings > LinkedIn Automation > **Open LinkedIn Login** launches Google Chrome (or Edge)
   with `chromium.launchPersistentContext()` on the dedicated profile directory, headed.
2. LinkedIn opens. You type your username/password and complete any 2FA yourself. LinkProspect
   never sees, stores or logs credentials, cookies or tokens.
3. The app polls the page every 3 s (for `linkedinLoginWatchMinutes`) and flips to
   **CONNECTED** when the authenticated navigation appears.
4. Later launches reuse the same profile, so you stay signed in.

### Dedicated browser profile

- Development: `data/browser/linkedin-profile/` (git-ignored)
- Packaged: `%APPDATA%\linkprospect-agent\browser\linkedin-profile\`
- Override: `LINKPROSPECT_BROWSER_PROFILE_DIR`
- The provider refuses to start on an everyday Chrome/Edge `User Data` folder.
- Nothing exports cookies or storage; the profile is never deleted by the app.

### Account states

`DISCONNECTED`, `LOGIN_REQUIRED`, `CONNECTED`, `CHECKPOINT`, `CAPTCHA`, `VERIFICATION_REQUIRED`,
`TEMPORARILY_RESTRICTED`, `SUSPICIOUS_ACTIVITY`, `UNKNOWN` - each with
`{ state, isAuthenticated, currentUrl (no query string), reason, detectedAt }`.

Detection uses several signals together: URL (login / checkpoint / challenge / member paths),
visible sign-in inputs, the authenticated global navigation, captcha iframes, one-time-code
inputs, and heading/alert text. Body text is only considered off member pages so feed posts
cannot trigger false pauses. Challenge signals always beat "looks logged in" signals.

### Authenticated-state detection (updated 2026-09-14 against the live account)
LinkedIn's current shell has hashed class names and no landmark roles, so CONNECTED is derived from
**multiple visible member controls** inside a visible `header`/`nav`, matched by stable href patterns
and accessible names: Messaging (`/messaging`), Notifications (`/notifications`), My Network
(`/mynetwork`) and the "Me" account menu (a control wrapping the profile photo). Two of those are
required (the legacy `#global-nav` shell also counts); `/jobs` and Home are supportive only because
logged-out pages link to them; the URL alone is never enough. Captcha markup counts only when it is
visibly rendered - hidden/dormant challenge markup on a normal page is ignored, while a visible widget
or a `/checkpoint/challenge*` URL still classifies CAPTCHA. `scripts/inspect-linkedin-feed.ts` is a
read-only probe that prints the signals the current markup exposes (run it while the app is closed).
The dedicated browser launches with `chromiumSandbox: true` (Playwright otherwise adds `--no-sandbox`).

### Pause behaviour

- Any challenge state pauses the runtime session; nothing may run until a user-initiated
  check sees CONNECTED again. Timers never un-pause anything.
- Restrictions / suspicious-activity warnings always persist `pauseAutomation = true`.
- Captcha / 2FA / checkpoint **during the interactive login** are expected steps: the app keeps
  waiting for you to finish in the browser and does not flip the persisted setting. The same
  states found by a **Check Connection** outside the login flow do persist the pause.
- `pauseAutomation` is never cleared automatically - untick it in Settings once resolved.
- The app never solves captchas, never bypasses 2FA, never retries around a challenge.

### Activity events

`LINKEDIN_BROWSER_OPENED`, `LINKEDIN_LOGIN_REQUIRED`, `LINKEDIN_CONNECTED`, `LINKEDIN_BROWSER_CLOSED`,
`LINKEDIN_CHECKPOINT_DETECTED`, `LINKEDIN_CAPTCHA_DETECTED`, `LINKEDIN_VERIFICATION_REQUIRED`,
`LINKEDIN_RESTRICTION_DETECTED`, `LINKEDIN_UNKNOWN_STATE`, `LINKEDIN_AUTOMATION_PAUSED`,
`LINKEDIN_SESSION_RESUMED`, `LINKEDIN_LOGIN_TIMEOUT`, `LINKEDIN_BROWSER_ERROR`.
Metadata holds only the state, a sanitised path and the detection reason.

## Phase 3 - guarded first-message outreach

Prospects -> Groq draft -> validation -> versioned draft -> guarded send -> CONFIRMED / FAILED /
UNCERTAIN / BLOCKED. Reply handling and WhatsApp are still out of scope.

### Prospects
- `linkedin_prospects` holds one row per **normalised** profile URL
  (`https://www.linkedin.com/in/<slug>`, lower-cased, query/fragment/tracking removed). Only
  `linkedin.com/in/...` URLs are accepted; company/search/legacy URLs are rejected.
- Manual creation (Conversations -> Add prospect) and CSV import (Conversations -> Import CSV).
  The CSV is read in the renderer with the File API and sent as text; the main process never
  opens user files. Recognised columns: `linkedinProfileUrl` (required), `firstName`, `lastName`,
  `fullName`, `companyName`, `jobTitle`, `industry`, `location`, `notes` (many aliases). Invalid
  rows and duplicates are counted and reported per line; one bad row never aborts the import.
- No scraping, no search-result harvesting, no connection requests.

### Drafting (`FirstMessageService`)
prospect + persona + settings -> `GroqService.generateStructured` -> Zod (`FirstMessageDraftSchema`:
`message`, `openerStyle`, `approach` DIRECT|INDIRECT, `reasoningSummary`) -> deterministic rule
validation (`first-message.validation.ts`: length/paragraph limits, no emoji unless allowed, no
links/emails/phones, no placeholders, no invented familiarity or mutual connections, no spam
phrasing, prohibited wording, greeting must match the prospect's first name) -> persisted as a new
`linkedin_messages` row with `version = n+1`; the previous draft becomes `superseded`. One automatic
regeneration with the problems fed back; then a typed `DRAFT_REJECTED` error. `reasoningSummary`
is a short user-facing rationale - no hidden chain-of-thought is requested or stored. Settings:
`firstMessageMinChars`, `firstMessageMaxChars`, `firstMessageMaxParagraphs`,
`firstMessageAllowEmoji`, `autoDraftFirstMessages`.

### Sending (`FirstMessageSendService` - the ONLY send path)
Manual **Send now** and the scheduler call the same `sendFirstMessage()`; there is no force-send.
Sequence: single-send lock -> live LinkedIn re-check -> pre-send policy -> row `sending` ->
`LinkedInBrowserProvider.sendMessage()` -> typed outcome persisted -> unlock.

Pre-send checks (`pre-send-policy.ts`, pure): automation not paused (setting + runtime session
pause), browser open, state `CONNECTED` (checkpoint / captcha / verification / restriction /
suspicious activity / unknown all block with a specific reason), inside active hours, daily
confirmed-send limit not reached (ramp 50/60/70/80/90/100, hard ceiling 100), minimum delay since
the last **attempt** (confirmed or uncertain) elapsed, prospect at stage 0 and `new`/`queued`, no
confirmed first message, no UNCERTAIN awaiting review, a sendable draft (`draft`/`failed`) with a
fingerprint, no other row in the send path with the same fingerprint, no send in progress.
Recipient verification happens in the browser right before submission.

`LinkedInBrowserProvider.sendMessage()` (semantic locators in `linkedin-dom.ts`, no coordinates,
no index clicking): navigate to the canonical profile -> verify the top-card name and URL slug ->
one click on the profile's "Message" control -> verify the conversation header names the
prospect and the thread is empty -> type the exact text and read it back -> re-verify state and
header -> click Send **once** -> wait up to 25 s for the exact message to appear as a thread event.
Evidence found = `CONFIRMED`; explicit LinkedIn failure UI = `FAILED`; anything else after the
click = `UNCERTAIN`; any doubt before the click = `FAILED`/`BLOCKED` (nothing typed or sent).

Outcomes: `CONFIRMED` -> `sent`, `sent_at`/`confirmed_at`, business-date counter +1, conversation
stage 0 -> 1, message immutable. `FAILED` -> `failed`, not counted, operator may regenerate or
re-send. `UNCERTAIN` -> `uncertain`, not counted as confirmed, counted as uncertain, **never
retried automatically**; the operator checks LinkedIn and resolves it ("It was delivered" ->
confirmed & counted, "It was NOT delivered" -> failed). `BLOCKED` -> stays `draft` with the reason.
A row left in `sending` by a crash is recovered as `UNCERTAIN` at the next start.

Send fingerprint = SHA-256 of prospect id + canonical URL + stage + whitespace-normalised message,
stored on the draft row at creation (stable across retries and restarts). A partial unique index
refuses a second `sending`/`sent`/`uncertain` row with the same fingerprint.

### Scheduler (`OutreachSchedulerService`)
Runs only while the app is open (`schedulerEnabled`, `schedulerPollSeconds`, default 60 s).
Each cycle: drafts at most 2 missing messages (if `autoDraftFirstMessages` and Groq is configured),
then - only if `autoSendFirstMessage` is on, the session is CONNECTED and unpaused, inside active
hours, under the daily limit and past `nextEligibleSendAt` (pacing spreads the remaining allowance
over the remaining window, never faster than the minimum delay, never catching up) - hands **one**
prospect to the guarded send path. It never opens the browser or logs in. After an UNCERTAIN
outcome or two consecutive FAILED sends it halts auto-sending until the operator clears the halt.

### UI - LinkedIn Conversations
Prospect table (name, company, title, profile, stage, draft, send status, last action, created),
Add prospect, Import CSV, ramp/scheduler/LinkedIn status bar, and a detail panel with editable
notes, the generated message (read-only once sent), opener style, approach, rationale, model
metadata, fingerprint, timestamps, block/error reasons, draft history, related activity, and
Generate / Regenerate / Send now / resolve-uncertain actions.

### Activity events
`PROSPECT_CREATED`, `PROSPECT_UPDATED`, `PROSPECT_IMPORTED`, `FIRST_MESSAGE_DRAFTED`,
`FIRST_MESSAGE_REGENERATED`, `FIRST_MESSAGE_DRAFT_REJECTED`, `FIRST_MESSAGE_SEND_BLOCKED`,
`FIRST_MESSAGE_SEND_STARTED`, `FIRST_MESSAGE_SENT`, `FIRST_MESSAGE_FAILED`,
`FIRST_MESSAGE_UNCERTAIN`, `FIRST_MESSAGE_UNCERTAIN_RESOLVED`, `DAILY_LIMIT_REACHED`,
`LINKEDIN_SEND_PAUSED`, `SCHEDULER_STARTED/STOPPED/HALTED/RESUMED`.

### Database (migration `002_phase3_outreach`)
`linkedin_prospects` + `first_name`, `last_name`, `job_title`, `conversation_stage`, `last_action`,
`last_action_at`. `linkedin_messages` rebuilt with `prospect_id`, `stage`, `opener_style`,
`approach`, `reasoning_summary`, `generation_json`, `version`, `submitted_at`, `confirmed_at`,
`error_code` and the statuses `draft | superseded | sending | sent | failed | uncertain`.
`linkedin_daily_counters` + `last_send_attempt_at`.

## Phase 3.5 - existing connections, conversation routing, follow-ups

Adapts the pipeline to a client with ~4,000 existing 1st-degree connections, some never contacted,
some with history. No connection requests are sent; nothing is scraped in bulk.

### Existing-connection sync (`ConnectionSyncService`, read-only)
- **Phase "connections"**: one batch of the "My connections" list per tick (`connectionSyncBatchSize`,
  default 25; `connectionSyncBatchDelaySeconds`, default 30). The cursor (offset + last slug) is
  persisted in `linkedin_sync_state` after every batch; rows are deduped by canonical URL and linked
  to an existing prospect with the same URL - never duplicated.
- **Phase "conversations"**: a few connections per tick (`conversationSyncBatchSize`, default 8); each
  thread is opened the same way a send would be (profile -> verified name -> Message -> verified
  header), read, and closed. History is stored as ordinary `linkedin_messages` rows (`imported = 1`,
  deduped by fingerprint) so stage, counters and the UI thread read from one place.
- Holds the shared browser lock (a send can never interleave with a batch), never opens the browser
  or logs in, pauses itself on any non-CONNECTED state / `pauseAutomation` / challenge observed
  mid-batch, and a sync that was running when the app stopped comes back **paused** - the operator
  resumes it from the saved position.

### Conversation classification (`conversation-classifier.ts`, pure)
Precedence: manual DNC > opt-out text from the contact ("not interested", "stop", "do not contact",
"unsubscribe", "no thanks", ...) > empty thread (`NEVER_CONTACTED`) > unattributable messages or
unreadable thread (`UNCLEAR`) > a reply inside `activeConversationWindowHours` (default 72h,
`ACTIVE_CONVERSATION`) > last message inbound (`INBOUND_REPLY`) > last message ours
(`OUTBOUND_NO_REPLY`, stage = outbound count). Unknown timestamps are flagged, never guessed.
Routing: NEVER_CONTACTED -> Phase 3 first-message flow; OUTBOUND_NO_REPLY -> follow-up candidate;
INBOUND_REPLY / ACTIVE_CONVERSATION -> Phase 4 (never cold-messaged); OPTED_OUT -> do-not-contact
on the connection and the prospect; UNCLEAR -> `requires_review` (blocks every automatic action
until the operator marks it eligible).

### Follow-ups (`FollowUpService`, `followup-policy.ts`)
Candidates (`linkedin_followup_candidates`, one live candidate per prospect + stage) are created only
from OUTBOUND_NO_REPLY. Policy: never DNC / UNCLEAR / active / unanswered inbound; `followUpEnabled`;
`followUpMaximumAttempts` (default 2); `followUpMinimumHoursAfterOutbound` (default 72); UNCERTAIN
never retried; **the scheduler is refused as a trigger - follow-ups are sent only by an explicit
operator action** (`followUpRequireApproval` defaults to true and Phase 3.5 does not implement
automatic follow-up sending even when it is off). Drafting: Groq structured JSON
(`message`, `followupStyle` gentle|value-add|direct|close, `reasoningSummary`) from persona +
prospect facts + the recorded thread + last outbound, validated with the first-message rules plus
follow-up rules (no "just following up again", no repetition of the previous message, no statements
attributed to a silent contact), versioned like first messages.

### One guarded send path, explicit mode
`OutboundSendService` (formerly `FirstMessageSendService`) runs both `sendFirstMessage` and
`sendFollowUp` through the same sequence with an explicit `mode`: `FIRST_MESSAGE` still refuses a
thread with messages (`EXISTING_CONVERSATION`); `FOLLOW_UP` requires a non-empty thread
(`NO_EXISTING_CONVERSATION`) that contains the previous outbound text (`CONVERSATION_MISMATCH`), plus
no unanswered inbound. The mode is passed to `LinkedInBrowserProvider.sendMessage(..., { mode })` and
never inferred from the DOM. Both modes share recipient verification, single submit, exact-evidence
confirmation and the CONFIRMED / FAILED / UNCERTAIN / BLOCKED outcomes.

### Global daily cap
`messagesSentToday` = **all** confirmed outbound messages on the business day (first messages +
follow-ups + future replies; `DashboardRepository.outboundSentOn`). The ramp 50/60/70/80/90/100 and
the hard ceiling of 100 apply to that total; `firstMessagesSentToday` / `followUpsSentToday` are
exposed for display only. Stage = number of confirmed outbound messages (0 -> 1 -> 2 ...); never
advanced by FAILED / UNCERTAIN / BLOCKED; historical rows are never rewritten.

### UI
LinkedIn -> **Existing Connections**: sync panel (Sync / Resume / Pause / Run one batch, totals per
state), connections table with filters, detail panel (classification reason, routing, conversation
summary, Mark do not contact / Clear, Mark eligible), and the follow-up candidates panel (Generate /
Regenerate draft, Skip, Send follow-up now). Conversations -> prospect detail now shows the full
conversation history and DNC / review flags. No force-send exists.

### Activity events
`CONNECTION_SYNC_STARTED/PROGRESS/PAUSED/COMPLETED`, `CONNECTION_DISCOVERED`,
`CONVERSATION_CLASSIFIED`, `FOLLOWUP_CANDIDATE_CREATED`, `FOLLOWUP_DRAFTED`,
`FOLLOWUP_DRAFT_REJECTED`, `FOLLOWUP_SKIPPED`, `FOLLOWUP_BLOCKED`, `FOLLOWUP_SEND_STARTED`,
`FOLLOWUP_SENT/FAILED/UNCERTAIN`, `DO_NOT_CONTACT_SET/CLEARED`.

### Database (migration `003_existing_connections`)
`linkedin_connections`, `linkedin_sync_state` (single row), `linkedin_followup_candidates`;
`linkedin_prospects` + `do_not_contact(_reason)`, `requires_review`, `review_reason`,
`connection_id`; `linkedin_messages` + `followup_style`, `candidate_id`, `imported`,
`history_fingerprint`.

## Prerequisites

- Windows 10/11 (x64)
- Node.js 22 or 24
- pnpm 10+ (`npm i -g pnpm`)
- Internet access on first install (downloads the Electron binary and the prebuilt
  `better-sqlite3` native module; no Visual Studio build tools are required)
- Google Chrome or Microsoft Edge installed (used for the dedicated LinkedIn browser profile;
  no browser is downloaded)
- A Groq API key (optional for running the app; required for the AI features)

## Installation

```bash
pnpm install
```

`pnpm install` runs `electron-builder install-app-deps`, which rebuilds `better-sqlite3`
for Electron's Node ABI. If you ever see "was compiled against a different Node.js version",
run `pnpm rebuild:native`.

## Environment variables

Copy `.env.example` to `.env` and fill in:

```
GROQ_API_KEY=gsk_...
GROQ_MODEL=openai/gpt-oss-120b
# LINKPROSPECT_DB_PATH=   (optional: override the SQLite location)
```

`.env` is git-ignored and is read **only by the Electron main process**. The renderer never
receives the key; Settings shows only a masked hint such as `gsk_...ab12`.

## Running in development

```bash
pnpm dev
```

Starts the Vite dev server for the renderer and launches Electron with hot reload.

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm dev` | Run the app in development mode |
| `pnpm build` | Typecheck, then build main/preload/renderer into `out/` |
| `pnpm typecheck` | `tsc --noEmit` for the Node (main/core/shared) and web (renderer) projects |
| `pnpm test` | Run the Vitest suite (executed with Electron's Node so native modules match) |
| `pnpm lint` | ESLint over `src/`, `tests/`, `scripts/` |
| `pnpm db:migrate` | Apply pending migrations to the dev database without launching the UI |
| `pnpm rebuild:native` | Rebuild native modules for the installed Electron version |
| `pnpm package` | Build an unpacked Windows app into `release/` |
| `pnpm dist` | Build a Windows NSIS installer into `release/` |

Note on tooling: tests and the migration CLI run through `scripts/electron-node.cjs`
(`ELECTRON_RUN_AS_NODE=1`) so that the single native `better-sqlite3` build works for the app,
the tests and the scripts alike.

## Database location

- Development: `data/linkprospect.sqlite` (git-ignored)
- Packaged app: `%APPDATA%\linkprospect-agent\linkprospect.sqlite` (Electron `userData`),
  because the install directory under Program Files is not guaranteed to be writable
- Override anywhere with `LINKPROSPECT_DB_PATH`

Path resolution lives in `src/core/database/paths.ts`. Migrations run automatically on
startup and are recorded in `schema_migrations`.

### Tables (migration `001_initial_schema`)

Core (used in Phase 1): `settings`, `persona`, `activity_log`

Reserved for later phases (schema only): `linkedin_prospects`, `linkedin_conversations`,
`linkedin_messages`, `linkedin_daily_counters`, `approval_requests`, `linkedin_posts`,
`content_calendar`, `uae_companies`, `property_leads`, `whatsapp_commands`

## Project structure

```
src/
  main/                    Electron main process
    main.ts                app lifecycle, window, fatal-error handling
    preload.ts             contextBridge: the ONLY renderer <-> main surface
    env.ts                 .env loading (secrets stay in main)
    ipc/                   one file per domain; every handler validates input with Zod
  renderer/                React UI (no Node access)
    App.tsx                routes
    api/client.ts          typed wrapper over window.linkprospect
    components/            layout / cards / forms / tables / feedback
    pages/                 Dashboard, linkedin/*, intelligence/*, Approvals, Persona, Activity, Settings
  core/                    domain logic (framework-free, testable)
    app-context.ts         composition root
    database/              database.ts, paths.ts, migrator.ts, migrations/, repositories/
    settings/              SettingsService
    persona/               PersonaService
    activity/              ActivityService
    dashboard/             DashboardService
    groq/                  GroqService, schemas, types, prompts/
    linkedin/              ramp.ts, daily-counter.service.ts, account-state.ts, pause-policy.ts,
                           browser-paths.ts, LinkedInBrowserProvider.ts, linkedin-session.service.ts
    providers/             interfaces: LinkedInProvider, WhatsAppProvider, IntelligenceSource,
                           ApprovalService, SchedulerService, ConversationService
    errors.ts              AppError hierarchy with user-safe messages
  shared/                  types, Zod schemas, constants, utils shared by main + renderer
scripts/                   migrate.ts, electron-node.cjs
tests/                     Vitest unit tests (ramp math, services, migrations)
data/ exports/ logs/       local runtime folders (git-ignored contents)
```

## Security notes

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`
- The preload exposes a fixed, typed API (`window.linkprospect`) - never `ipcRenderer`,
  `require`, `fs`, `shell` or `process`
- Every IPC channel is whitelisted in `src/shared/constants/ipc-channels.ts`; every input is
  validated in the main process with Zod before reaching a service
- IPC never throws across the bridge; results are `{ ok, data | error }` with sanitised messages
- The Groq API key is read from `.env` in the main process only, sent only in the
  `Authorization` header, and never logged or returned
- Activity-log writes pass through secret redaction (`src/shared/utils/sanitize.ts`)
- The AI layer only returns validated data. It cannot trigger browser actions or system calls
- The window blocks navigation away from the app and denies `window.open`
- Content-Security-Policy restricts scripts to the app bundle

## LinkedIn daily ramp and pacing (data model only in Phase 1)

Settings: `maxFirstMessagesPerDay` (hard ceiling, 100), `messageRampEnabled`,
`messageRampStartLimit` (50), `messageRampDailyIncrement` (10), `messageRampMaximum` (100),
`messageRampStartDate` (persisted on first evaluation so restarts never reset to Day 1),
`activeHoursStart/End`, `minimumDelayBetweenMessages`, `pauseAutomation`, `businessTimezone`
(default `Asia/Dubai`).

`dailyLimitForRampDay()` yields 50, 60, 70, 80, 90, 100, 100... `computePacing()` spreads the
remaining allowance evenly across the remaining active window, never below the minimum
delay, and never accelerates to "catch up". The limit is a maximum, not a target.

Per-day counters (`linkedin_daily_counters`) are keyed by business date so restarts do not
reset them. Only confirmed sends will count; uncertain sends are tracked separately for
manual review. The `LinkedInProvider` interface reports account states such as
`captcha`, `checkpoint`, `rate_limited`, `restricted`; the Phase 2 scheduler must stop and set
`pauseAutomation = true` on any of them.

## Deliberately NOT implemented yet

- No reply detection, reply drafting, connection requests, profile scraping or prospect
  extraction (the provider methods for these throw `PhaseNotAvailableError`)
- No cookie export / storage-state dumps of any kind
- No WhatsApp sending, Meta credentials or webhooks
- No Facebook / Instagram / Google / LinkedIn scanning for UAE intelligence
- No approval workflow, no post publishing

## Next phase

**Phase 4: reply detection + reply drafting + approvals**

1. `LinkedInBrowserProvider.getNewReplies()` / `getConversation()` (read-only inbox polling on
   `linkedinReplyPollMinutes`) feeding `linkedin_conversations.unread_reply`; the Phase 3.5
   INBOUND_REPLY / ACTIVE_CONVERSATION routing already lands contacts here
2. Reply drafting with the persona (`followupStyle`) and the approvals queue gated by
   `approvalTriggerStage`
3. Desktop approvals UI, then the WhatsApp approval channel
