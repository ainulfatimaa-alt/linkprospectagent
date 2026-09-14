# LinkProspect Agent

A lightweight Windows desktop application (Electron + React + TypeScript + SQLite) that will
act as a local outreach and lead-intelligence assistant:

- LinkedIn conversation automation, first-message generation and reply drafting
- WhatsApp-based approvals
- LinkedIn posting and a content calendar
- UAE new-company intelligence
- UAE property-demand lead intelligence

Everything runs locally on the user's PC. There is no SaaS backend, no n8n, no Rocket.Chat.

## Phase status

- **Phase 1 - foundation**: complete (below).
- **Phase 2 - LinkedIn browser/session foundation**: complete (see "Phase 2" section).
- Phase 3+ (message sending, reply detection, WhatsApp approvals, intelligence): not started.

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
GROQ_MODEL=llama-3.3-70b-versatile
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

- No LinkedIn message sending, first-message automation, connection requests, reply detection,
  profile scraping or prospect extraction (the provider methods for these throw
  `PhaseNotAvailableError`)
- No cookie export / storage-state dumps of any kind
- No WhatsApp sending, Meta credentials or webhooks
- No Facebook / Instagram / Google / LinkedIn scanning for UAE intelligence
- No scheduler loop, no approval workflow, no post publishing
- No AI prompts beyond the connectivity test

## Next phase

**Phase 3: first-message drafting + guarded sending**

1. `ConversationService.draftFirstMessage()` using the persona + Groq (data only)
2. Prospect import (manual / CSV) into `linkedin_prospects` - no scraping
3. `SchedulerService` that runs the 9 pre-send checks against `LinkedInSessionService`,
   `DailyCounterService` and the ramp/pacing math before every send
4. `LinkedInBrowserProvider.sendMessage()` with send-fingerprint de-duplication and
   confirmed / uncertain / failed outcomes
5. Approvals queue (desktop) for `approvalTriggerStage`
