# LinkedIn messaging

LinkedIn automation is not offered by LinkedIn and is restricted by LinkedIn's User Agreement. LinkProspect Agent is deliberately conservative: it uses one real browser, one message at a time, a minimum interval between messages, a daily ceiling, and it stops on any security prompt. It never sends connection requests, never solves CAPTCHAs, never hides what it is. **You remain responsible for how your account is used.**

## Connecting LinkedIn

1. **Settings > LinkedIn automation > Open LinkedIn Login.** A separate Chrome/Edge window opens with the app's own profile.
2. Sign in normally (including any two-factor step). The app watches for up to 15 minutes and shows **CONNECTED** when it recognises a signed-in page.
3. The sign-in is remembered in the app's browser profile. If LinkedIn later shows a checkpoint, CAPTCHA or verification, the app **pauses automation** and the campaign is safety-stopped; resolve it in that browser window, then press *Check connection*.

## Existing connections

Only people you are **already connected with** are messaged.

1. **Existing Connections > Sync**: the app reads your *My Network > Connections* list in small batches (pausable, resumable from where it stopped) and then reads each conversation to classify it:
   - `NEVER_CONTACTED` — no conversation exists (proven, see below),
   - `OUTBOUND_NO_REPLY` — you wrote, they never answered,
   - `INBOUND_REPLY` / `ACTIVE_CONVERSATION` — they wrote,
   - `OPTED_OUT`, `UNCLEAR` (needs your review).
2. Re-reading a connection never overwrites history; imported messages are de-duplicated.
3. **Re-verify** reads again any connection marked never-contacted before the current verification method existed (older data), so it is not trusted blindly.

## Daily messaging

- **Hard ceiling: 100 outbound messages per day** — first messages, follow-ups and approved replies **together**. It can be lowered, never raised above 100.
- **Ramp-up** (optional, per campaign): e.g. 50 on day 1, +10 per day, up to 100.
- **Active hours** (per campaign, business timezone; overnight windows allowed) and a **minimum delay between messages** (default 300 s). 100 messages at 300 s need about 8 h 20 min of active hours.
- Counters are stored in the database: restarting the app never resets them.
- 100 is a maximum, not a quota: the app does not send more to "catch up", and it cannot create eligible recipients that do not exist. With few never-contacted connections, fewer messages go out.

## Campaign safety

- Scheduled sending happens **only while a campaign is Running** (Campaigns page) and only while the app is open.
- **Pause** stops everything immediately; the queue is kept. A campaign restored after a restart stays as it was (a paused campaign stays paused).
- **Scheduler halt**: after an *uncertain* send (the click may or may not have reached LinkedIn) or two failed sends in a row, automatic sending halts and stays halted across restarts. The Campaign page and the Dashboard show it. Check LinkedIn, resolve the uncertain message on the Conversations page, then *Clear halt*.
- **Uncertain** messages are never retried automatically.
- Every send re-checks, on LinkedIn itself, that the right person is open and that the conversation is in the expected state.

## Automatic first messages

A first message is sent only when **all** of these hold:

1. The campaign is running with *auto-send first messages* on, inside active hours, under the daily limit and after the minimum delay.
2. The app's database has **no** message recorded with that person — no inbound, no imported history, no earlier send.
3. On LinkedIn, at send time, **LinkedIn itself reports that no conversation exists** with that exact person. The app listens to the information LinkedIn's own page receives for that person (it sends no extra requests) and requires a positive "no existing conversation" answer plus an empty conversation for the whole check window.
4. Anything missing, late, unreadable or contradictory **blocks the message** and marks the prospect *needs review*. If LinkedIn changes its page in a way the app does not recognise, first messages stop (they never fall back to guessing).

Messages are written by the AI from your persona and the contact's public profile details, checked by deterministic rules (length, no invented facts, no hard sell), and regenerated at most twice.

## No-reply follow-ups

- Turn on *Auto-send no-reply follow-ups* on the campaign.
- A follow-up is considered only after the configured wait (default 72 h) since your last message, up to the configured maximum (default 2) per contact.
- **A contact who has ever replied never receives a generic follow-up again** — including old imported replies without a date, after a restart, after re-importing, and for manual *Send now* too.
- At send time the live conversation must still end with your previous message; if anything changed (they replied, you wrote by hand), the follow-up is withdrawn.

## Replies after a contact responds

They are **never sent automatically**. See [03-approvals-and-whatsapp.md](03-approvals-and-whatsapp.md).
