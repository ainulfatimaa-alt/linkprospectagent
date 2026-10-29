# Installation and setup

## Requirements

- Windows 10 or 11, 64-bit, at least 8 GB RAM (LinkedIn automation runs a real browser; with less memory, pages load slowly and actions are refused rather than risked).
- **Google Chrome or Microsoft Edge** installed. The app drives its own separate browser profile; your everyday browser profile is never used.
- Internet access.
- Accounts and keys you provide yourself (see [Client requirements](#what-you-need-to-provide)).

## Installation

1. Run `LinkProspect-Agent-Setup-0.1.0.exe`.
2. Windows SmartScreen may warn **"Windows protected your PC"** because this build is **not code-signed** yet. Choose *More info* → *Run anyway* only if you received the file directly from your developer.
3. Choose the installation folder (per-user install; no administrator rights needed). Desktop and Start-menu shortcuts are created.
4. Uninstalling keeps your data (database, LinkedIn session, reports) in your user profile on purpose.

### Where your data lives

The installed app stores everything in its user-data folder, normally `%APPDATA%\LinkProspect Agent\`:

| What | Where |
|---|---|
| Database (connections, prospects, messages, campaigns, approvals, leads) | `linkprospect.sqlite` (exact path shown in **Settings > General > Database**) |
| Dedicated LinkedIn browser profile (your LinkedIn sign-in) | `browser\linkedin-profile\` |
| Automatic daily Excel reports | `reports\` |
| Optional `.env` file | `.env` |

The installer **does not contain any data**. A new installation starts with an empty database.

### Moving existing data to the installed app (optional)

If you already used a development copy of the app (for example the database with your synchronized connections and message history), move it like this:

1. Close LinkProspect Agent completely (both the development copy and the installed app).
2. **Back up first**: copy the existing `linkprospect.sqlite` together with its `-wal` and `-shm` files (if present) to a safe folder.
3. Start the installed app once, then close it, so that `%APPDATA%\LinkProspect Agent\` exists.
4. Copy the three files into `%APPDATA%\LinkProspect Agent\`, replacing the empty `linkprospect.sqlite` (and its `-wal` / `-shm`).
5. Start the app. On first start it **upgrades the database** (new tables for approvals, discovery and encrypted credentials). Nothing existing is changed or deleted; this is why step 2 matters.
6. Sign in to LinkedIn again from the app (do not copy the old browser profile; a fresh sign-in is cleaner and safer).
7. Re-enter the Groq key in Settings: credentials are encrypted for the Windows user and computer they were saved on and cannot be decrypted elsewhere. Sign in to Facebook, Instagram and Reddit again on their research pages (each sign-in lives in that computer's browser profile).

## First launch

1. Open **Settings > General** and check the business timezone (default `Asia/Dubai`).
2. **Settings > AI (Groq)**: paste your Groq API key and press *Save*, then *Test Groq connection*. The key is stored encrypted with Windows secure storage; the screen never shows it again. (A `GROQ_API_KEY` in `.env` in the data folder also works as a fallback.)
3. **Persona**: describe who you are, what you offer and what the AI must never claim. All AI text is grounded in this persona.
4. **LinkedIn**: see [02-linkedin.md](02-linkedin.md#connecting-linkedin).
5. Optional: sign in to Facebook, Instagram and Reddit on their research pages for lead discovery ([04-lead-discovery.md](04-lead-discovery.md)). No API keys or tokens are needed.

## What you need to provide

| Needed for | What | Where it goes |
|---|---|---|
| All AI features | Groq API key | Settings > AI |
| LinkedIn messaging | Your LinkedIn account, signed in once inside the app's browser | Settings > LinkedIn automation > Open LinkedIn Login |
| Facebook groups | Your own Facebook account, signed in once inside the app's Facebook window, and the links of the groups to research (groups you are a member of, or public groups). **No Meta token or developer account.** | Lead discovery > Facebook Groups |
| Instagram | Your own Instagram account, signed in once inside the app's Instagram window, and the accounts / hashtags to research. **No Meta token, professional account or developer account.** | Lead discovery > Instagram |
| Reddit | Your own Reddit account, signed in once inside the app's Reddit window, and the subreddits / searches to research. **No Reddit API app or credentials.** | Lead discovery > Reddit |
| WhatsApp approvals | A decision about the WhatsApp channel (see [03-approvals-and-whatsapp.md](03-approvals-and-whatsapp.md#whatsapp)) and the approver phone number(s) | Settings > Approvals & WhatsApp |

Never send passwords to anyone to set these up; every value is entered by you, in the app.
