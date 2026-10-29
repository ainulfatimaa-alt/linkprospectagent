# Lead discovery (UAE property demand and new business openings)

Lead discovery finds people in the UAE looking to buy or rent property, and new businesses opening, in:

- **Facebook groups**, **Instagram** accounts and hashtags, and **Reddit** communities, each researched in **your own signed-in browser window** while you watch;
- posts **you import yourself**.

No API, token, developer account or OAuth app is needed for any platform. The app never signs in for you, never joins, follows or subscribes to anything, never reads member lists and never posts, comments, likes, votes or messages. A source it cannot read is reported with the reason; results are never simulated.

Pages (menu **Lead discovery**): **Facebook Groups**, **Instagram**, **Reddit** (sign-in, sources, research settings, runs), **Sources & Runs** (all sources, connection status, imports, search history), **Property Leads**, **New Businesses**, **Excel Reports**.

## How the three platforms work (same on each page)

**Connect (once per platform)**

1. Open the platform's page and press **Connect Facebook / Connect Instagram / Connect Reddit**. A separate Chrome/Edge window opens on that platform's normal sign-in page.
2. Sign in yourself, including any login code. The page shows **CONNECTED** when done.
3. The sign-in is kept in the app's own browser profile for that platform (`%APPDATA%\LinkProspect Agent\browser\facebook-profile`, `instagram-profile`, `reddit-profile`). Each platform has its own profile, separate from LinkedIn, from each other and from your everyday browser; cookies are never shared. The browser encrypts them for your Windows user. LinkProspect never sees your password.

**Connection status** (Settings > Lead discovery, Dashboard, Sources & Runs): `CONNECTED` only when the window shows you signed in. A closed window shows `DISCONNECTED` (the app cannot check it without opening it; the saved sign-in is reused when you press Connect). `LOGIN_REQUIRED` means the sign-in expired. `CHECKPOINT`, `CAPTCHA`, `TWO_FACTOR` or `RESTRICTED` mean the platform wants something from you: resolve it yourself in the window.

**Buttons:** *Check connection* re-checks; *Close window* closes it and keeps the sign-in; **Disconnect** closes it and deletes the app's saved sign-in for that platform from this computer (your account itself is not changed; leads are kept).

**Research settings** (per platform)

| Setting | Effect |
|---|---|
| Research instructions | Your own words, e.g. "families looking to rent a villa in Dubai, new cafés in Abu Dhabi". The AI uses them to judge relevance only; every detail still has to appear in the post. |
| Keywords | A post must contain at least one to be saved (empty = any post with a property or business signal). |
| UAE locations | Leads naming another location are dropped; leads without a location are kept. On Instagram the post's location tag counts. |
| Categories | Apartment to rent / buy, villa, office, other commercial; new restaurants, cafés, spas, salons, clinics, gyms, retail, new branches. |
| Only posts from the last (days) | Posts with an older date are skipped. |
| Posts per source | How many posts are read (Facebook) or opened (Instagram, Reddit) per source and run. |
| Pause | A fixed pause after each page load or scroll so pages can load. Nothing is randomized or disguised. |
| Minimum lead score | Leads the AI scores below this are not stored. |
| Queue a research task every day | See *Daily schedule*. |

**Running research**

- Press **Start research now** (or **Start** on a queued task). The window reads each enabled source in turn; you can watch and **Stop** at any time.
- Only posts inside the date window, matching your keywords and mentioning property or a business are saved; personal posts and chatter are never saved. Saved posts go through AI classification, scoring and de-duplication. Leads appear on Property Leads / New Businesses and in the Excel export with the platform name and a link to the post.
- If the platform shows a **security check, login code, restriction or rate limit**, or signs you out, the run **stops immediately**. The app never solves, retries around or bypasses these.

**Run results**

| Status | Meaning |
|---|---|
| `AWAITING_USER_REVIEW` | Queued by the daily schedule; waits for you to start it. |
| `COMPLETED` | Every source was read and classified. |
| `PARTIAL` | Some sources could not be read (private, missing, unrecognized page) or you stopped the run; what was read is kept. |
| `FAILED` | Nothing could be read. |
| `RESTRICTED` | Stopped by a security check, restriction or rate limit. |
| `DISCONNECTED` | Stopped because the account was signed out or the window was closed. |

Each run lists every source's result. A run is never shown as completed when a source was not fully read.

**Why it is supervised:** Facebook's, Instagram's and Reddit's terms restrict automated collection. The app therefore never researches any of them unattended: the daily schedule only *queues* a task, and you start it. Use the feature only on sources, and in ways, you are allowed to.

## Facebook

- **Sources:** paste each group's link (e.g. `https://www.facebook.com/groups/dubairentals/`). Use groups you are a member of, or public groups. A private group you are not in is `NOT_ACCESSIBLE`; the app never joins it.
- **Reading:** each group's feed (newest first) is scrolled; "See more" is expanded; top-level posts are read, comments are not.

## Instagram

- **Sources:** *Account* (a username such as `bloomcafe_dubai`, or the profile link) or *Hashtag* (e.g. `dubaicafe`, or the hashtag link). Good accounts to watch: malls, food and lifestyle bloggers, developers, business-setup consultants.
- **Reading:** the account's or hashtag's post grid is scrolled, then each post is opened (one page per post, with the pause in between) to read its caption, date, author and location tag. Comments and stories are not read.
- Account grids are newest first: reading stops after three posts in a row older than the date window (pinned posts may be older). **Hashtag pages show popular posts, not the newest**, so a hashtag run may find few recent posts.
- Private accounts are `NOT_ACCESSIBLE`; the app never sends follow requests. Instagram's "try again later" limit stops the run as `RESTRICTED`.

## Reddit

- **Sources:** *Subreddit* (e.g. `dubai`, `r/UAE`, or the link), optionally with keywords to search inside it; or *Reddit search* (keywords across all of Reddit, or inside one community). Suggested sources are pre-created: r/dubai, r/UAE, r/abudhabi with property keywords, and r/dubai for openings.
- **Reading:** the newest posts (or newest search results) are listed on Reddit's own web interface (old.reddit.com, same sign-in), page by page until the date window is reached; each post is opened to read its title and text. Ads are skipped; comments are not read.
- Private, banned, quarantined and adult-only communities are `NOT_ACCESSIBLE`: the app never requests access, opts in or confirms an age gate. Reddit's "too many requests" or network block stops the run as `RESTRICTED`.

## UAE real-estate leads

Each post is classified (AI when a Groq key is set, otherwise conservative keyword rules) into:
`PROPERTY_BUYER`, `PROPERTY_RENTER`, `COMMERCIAL_PROPERTY_SEEKER` (kept as leads) or `PROPERTY_ADVERTISEMENT`, `AGENT_PROMOTION`, `GENERAL_DISCUSSION`, `IRRELEVANT` (not leads).

Extracted, **only when the post states it**: intent (buy/rent), property type, bedrooms, city, area, budget, move-in timing, plus a quote from the post as evidence and the source link. Anything the post does not say stays empty — the app does not guess a city or a budget. Listings and broker posts are not leads, even if they contain "looking for" (for example "looking for tenants").

Verification: `EVIDENCED` (the post contains first-person demand quoted as evidence), `NEEDS_REVIEW` (plausible, not evidenced — score capped at 50), `RULES_ONLY` (no AI — score capped at 70).

## New business openings

Categories: restaurants, cafes, bakeries, spas, salons, clinics, gyms, shops/retail and others. Statuses:
`COMING_SOON`, `NEWLY_OPENED`, `NEW_BRANCH` (actionable), `POSSIBLE_OPENING_UNVERIFIED`, `ESTABLISHED_BUSINESS`, `IRRELEVANT`.

A business is labelled *newly opened*, *coming soon* or *new branch* only when the post literally says so ("now open", "grand opening", "opening soon", "new branch"…); otherwise it is *possible opening (unverified)*. The business name, website and social profile are kept only when they appear in the post. The same business announced twice is **one** lead (seen *N* times), upgraded e.g. from coming soon to newly opened.

## Duplicates

The same post is stored once (by the platform's own post id), even when two sources show it (e.g. an Instagram account and a hashtag). The same text posted in several places is one lead with a mention count. Businesses are matched by normalized name and city.

## Import

Posts you see elsewhere (WhatsApp groups, other pages) can be added with **Import** on Sources & Runs: paste one post or upload a CSV (`text`, `url`, `platform`, `date`, `author`).

## Daily schedule

**Settings > Lead discovery**:

- *Queue research every day* (off by default) and the daily time (business timezone).
- Maximum AI classifications per run (cost control), minimum score for imported posts, high-priority score.
- *Save an Excel report after each research run and daily job*.

At the daily time, while the app is open, a research task is **queued** for each platform that has enabled sources and its *Queue a research task every day* switch on (on by default). It waits as `AWAITING_USER_REVIEW` on that platform's page and the Dashboard until you start it; only the latest queued task per platform is kept (older ones are *superseded*). At the same time, posts still waiting for classification (for example after an AI outage) are classified and the Excel report is written. The schedule runs once per day (a restart does not repeat it), only one run happens at a time, and it never uses the LinkedIn browser. Every run is recorded in the search history.
