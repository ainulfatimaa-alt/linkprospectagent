# Operations

## Troubleshooting

| Symptom | What to do |
|---|---|
| Windows SmartScreen blocks the installer | The build is not code-signed yet. *More info → Run anyway* if you received it from your developer. |
| LinkedIn shows `LOGIN_REQUIRED` | Settings > LinkedIn automation > *Open LinkedIn Login*, sign in, wait for CONNECTED. |
| LinkedIn shows `CHECKPOINT`, `CAPTCHA`, `VERIFICATION_REQUIRED`, `TEMPORARILY_RESTRICTED` | The campaign was safety-stopped on purpose. Resolve it yourself in the LinkedIn window, press *Check connection*, then resume the campaign. Consider a lower daily limit. |
| Campaign is running but nothing is sent | Look at the Campaign page and Dashboard: **Scheduler halted**? outside active hours? daily limit reached? next send time (pacing)? no eligible prospects? LinkedIn not CONNECTED? |
| "Scheduler halted" | An uncertain or repeatedly failing send. Check that conversation on LinkedIn, resolve the uncertain message on the Conversations page, then *Clear halt*. |
| A first message is blocked with `CONVERSATION_EMPTY_UNVERIFIED` | LinkedIn did not positively confirm "no existing conversation" for that person. The prospect is marked *needs review*. Check the conversation on LinkedIn yourself. Many of these at once usually means LinkedIn changed its page: contact your developer. |
| `RECORDED_HISTORY_EXISTS` | The app already holds messages with that person; a "first" message is not appropriate. Review the prospect. |
| Approval stays *Approved, waiting to send* | Approved replies only go out while the campaign runs, within active hours, under the limit and after the minimum delay. *Send approved reply now* tries immediately. |
| Discovery source `NOT_CONFIGURED` | Credentials missing or rejected: Settings > Lead discovery. |
| Discovery source `RATE_LIMITED` | The platform's limit was reached; the next run continues. |
| A research run ends `RESTRICTED` (source `BLOCKED` or `RATE_LIMITED`) | The platform showed a security check, login code, restriction or rate limit. Complete or wait it out yourself in that platform's window, press *Check connection*, and start again later. Consider fewer posts per source and a longer pause. |
| A research run ends `DISCONNECTED` | The account was signed out (expired sign-in) or the window was closed. Press *Connect* and sign in again. |
| A source shows `NOT_ACCESSIBLE` | Private group / account / community this account cannot see, or a wrong link. Join or follow it yourself on the platform if appropriate; the app never does. |
| A source shows `ERROR` with "did not show a recognizable ..." | The platform changed its page layout. Nothing was read; contact your developer. |
| A platform shows `DISCONNECTED` in Settings although you signed in earlier | Its window is closed, so the sign-in cannot be checked. Press *Connect*: a saved sign-in is reused without typing your password. |
| "Classification paused" in a run | The AI service was unreachable; posts wait and are classified on the next run. |
| AI features say no key | Settings > AI: save the Groq key (or add `GROQ_API_KEY` to `.env` in the data folder). |
| Credentials show "unreadable here" | They were saved under another Windows user or computer. Save them again. |
| The app is slow / pages time out | Close other heavy applications; the app needs memory for its browser. It refuses actions instead of guessing when pages load too slowly. |

All events (including every block and its reason) are in **Activity**.

## Backup and restore

**Backup** — Settings > Security & backup > *Save a backup…* writes a consistent copy of the whole database to a file you choose, while the app runs. Recommended: daily, and always before updating the app or moving data. Credentials inside the backup remain encrypted for this Windows user.

**Restore**

1. Close LinkProspect Agent.
2. Rename the current `linkprospect.sqlite` in the data folder (see Settings > General > Database) to keep it, and move away its `-wal` / `-shm` files.
3. Copy the backup file into the data folder and name it `linkprospect.sqlite`.
4. Start the app. Check the campaign is **paused** before resuming anything, and review the Conversations and Approvals pages.

The LinkedIn browser profile is not part of the backup; after a restore on another computer, sign in to LinkedIn again.

## Known limitations

- **WhatsApp QR linking is not included** (see [03-approvals-and-whatsapp.md](03-approvals-and-whatsapp.md#whatsapp)). Approvals work on the desktop.
- **LinkedIn**: automation is not offered or endorsed by LinkedIn; accounts can be restricted. The app is conservative but cannot guarantee anything on LinkedIn's side. Automatic first messages depend on LinkedIn's page continuing to report conversation information in the format the app recognises; if it changes, first messages stop safely until updated.
- **Facebook, Instagram and Reddit** are researched only while you watch (supervised); the daily schedule queues a task but never runs it unattended, because the platforms' terms restrict automated collection. Using these accounts this way remains subject to each platform's terms; that decision is yours.
- Their page layouts are undocumented and change: when a page is not recognised, research stops (`LAYOUT_UNRECOGNIZED`) instead of guessing, and the app needs an update. Private groups, accounts and communities your account cannot see are never read.
- **Instagram** hashtag pages show popular posts rather than the newest, so hashtag research may find few recent posts; accounts are more reliable. Each Instagram and Reddit post is one page load, so large runs take time (posts x pause).
- **Reddit** research reads Reddit's own classic web interface (old.reddit.com). If Reddit retires it, only the first page of each listing is read until the app is updated.
- Discovery quality depends on the sources configured; lead extraction keeps only what posts state.
- The app works only while it is open (no background service).
- The installer is **not code-signed** (SmartScreen warning).
- Live acceptance against the client's real accounts has not been performed yet (see the acceptance checklist).
