# Client acceptance checklist

Work through this in order with a **low daily limit** (for example 5) for the first day. Tick each line only when you have seen it yourself.

## A. Installation

- [ ] Installer runs (SmartScreen warning acknowledged); app starts from the desktop shortcut.
- [ ] Settings > General shows the database in your user folder.
- [ ] Settings > Security & backup shows Windows secure storage available; a backup file can be saved.

## B. AI and persona

- [ ] Groq key saved; *Test Groq connection* succeeds.
- [ ] Persona reviewed and saved.

## C. LinkedIn (read-only first)

- [ ] LinkedIn login inside the app reaches CONNECTED.
- [ ] Existing connections sync runs a few batches; counts look plausible.
- [ ] A conversation you know you have with someone is classified as such (not never-contacted).
- [ ] A connection you have never messaged is classified never-contacted **only** if LinkedIn confirmed it (otherwise *needs review*).

## D. LinkedIn sending (controlled)

- [ ] Create a campaign with a daily limit of 1–3, your normal active hours, auto-send first messages on.
- [ ] Start it; one first message is sent to a never-contacted connection; it appears in LinkedIn exactly as drafted.
- [ ] The Dashboard and Campaign page show the send against the daily limit.
- [ ] Pause works immediately; resuming continues.
- [ ] Turn on auto-send no-reply follow-ups; a follow-up goes only to a contact who never replied, after the waiting time.

## E. Replies and approvals

- [ ] Have a test contact reply; an approval `LP-…` appears with their message.
- [ ] *Reject* sends nothing.
- [ ] *Approve and send* sends exactly the suggestion.
- [ ] *Edit → Send my text* sends exactly your text.
- [ ] A contact who replied never gets a generic follow-up afterwards.

## F. WhatsApp

- [ ] Decision taken on the WhatsApp channel (see documentation). Until then: desktop approvals accepted as the approval channel.

## G. Lead discovery

- [ ] Settings > Lead discovery shows FACEBOOK / INSTAGRAM / REDDIT with their real status (no API credentials asked for).
- [ ] Property leads have a source link and a quoted evidence; no invented city or budget.
- [ ] New business leads say *newly opened* only when the post says so.
- [ ] Facebook Groups: *Connect Facebook* opens the normal sign-in page; after signing in it shows CONNECTED, and still CONNECTED after restarting the app.
- [ ] Add one or two groups you are a member of; set instructions, keywords, locations and categories.
- [ ] *Start research now*: the Facebook window reads each group while you watch; *Stop* works; the run's per-group result matches what you saw.
- [ ] Facebook leads show the post link and a quoted evidence; nothing was posted, liked, joined or sent from your account.
- [ ] With daily discovery on, a Facebook task is queued (not run) at the daily time and appears on the Dashboard.
- [ ] Import of a pasted post produces the expected lead.
- [ ] Instagram: *Connect Instagram* opens the normal sign-in page; CONNECTED after signing in and after an app restart; one account and one hashtag read while you watch; leads link to the posts; nothing was liked, followed or sent.
- [ ] Reddit: *Connect Reddit* opens the normal sign-in page; CONNECTED after signing in and after an app restart; one subreddit read while you watch; leads link to the posts; nothing was voted, joined or sent.
- [ ] With daily discovery on, each platform with enabled sources gets a task marked AWAITING_USER_REVIEW (not run) at the daily time.
- [ ] *Disconnect* on one platform removes only that platform's sign-in (the others stay CONNECTED).
- [ ] Daily discovery enabled at the chosen time; it runs once the next day.

## H. Excel

- [ ] Export for *Today* and *Last 7 days*; the file opens in Excel with five sheets, clickable links and filters.
- [ ] The daily automatic report appears in the reports folder.

## I. Recovery

- [ ] Close and reopen the app: campaign state, counters and approvals are as before.
- [ ] A backup restored on a copy opens correctly.

## J. LinkedIn campaign status and Resume (release 2026-10-27)

Read-only first. Do these with the campaign PAUSED and nothing queued to send.

- [ ] Campaign page shows a **Sending status** panel: the reason it is not sending (for example *The campaign is paused*), ready / blocked / cooling-down recipients, approved replies queued and sent today, last scheduler check, last send attempt, latest problem.
- [ ] With LinkedIn closed, *Resume* answers within 2 minutes with a reason (for example *LinkedIn is DISCONNECTED*). The button never stays on *Working…*. The campaign stays PAUSED.
- [ ] Clicking *Resume* twice quickly: the second click is refused (*already in progress*). Only one *Campaign resumed* entry appears in Activity.
- [ ] Only with your explicit decision to send: resume, then watch **one** paced send. *Next eligible send* is a fixed time after a send (not one that keeps moving), or *Now*. The counters (sent today / first / follow-ups / approved replies) match LinkedIn. Then pause again.

## K. Approvals (release 2026-10-27)

- [ ] An approval without an AI suggestion says **why** (for example *Automatic drafting already ran 2 time(s)… (last: AI_EMPTY_RESPONSE)*) and offers *Generate suggestion* / *Retry suggestion*.
- [ ] After *Approve* or *Send my text* while pacing applies, the approval shows **Decision: Approved …** and *Reply approved and queued. Waiting for the next eligible sending slot (…)*. It is never shown as sent until LinkedIn shows it.
- [ ] A delivered reply shows *Delivered: the exact text is visible in the LinkedIn conversation*. Check the text in LinkedIn: exactly once, to the right person.

## L. AI Lead Research (release 2026-10-27)

One small supervised run per platform, signed in to the dedicated windows.

- [ ] *AI Lead Research*: paste the example request, then *Start research*. The plan shows the lead types, Dubai / Abu Dhabi / Sharjah, 7 days, and notes that explain each default.
- [ ] Suggested Reddit and Instagram sources appear without typing any link.
- [ ] Facebook: *Find sources on Facebook* lists groups from Facebook's own group search. Private groups show *Private – not readable* and cannot be ticked. No group was joined.
- [ ] Reddit: the Reddit window shows a normal page and the app shows CONNECTED (no false *CAPTCHA*). The Activity log has no repeated *REDDIT_CAPTCHA* lines.
- [ ] Untick all but 1–2 sources per platform, then *Start research now*. Each platform is read in its own window while you watch, and *Stop* works.
- [ ] A platform you did not sign in to is reported *Not signed in – not examined*, and the run is **Partial**, not Completed.
- [ ] For three leads, open the source link: the post exists, the date matches, the evidence sentence is in the post, and the category (rent / buy / opening) is right.
- [ ] *Export today's Excel*: five sheets. Lead rows carry *Research run ID* = the run code (AR-…), *Confidence* and the source link.
- [ ] *Save as daily research*. The next day (app open, after the daily time) the run shows *Awaiting your review* and has read nothing until you press Start.

## M. Lead tabs, diagnostics and daily setup (release RC4)

- [ ] The main menu shows Dashboard, AI Lead Research, Real Estate Leads, New Business Leads, Excel Reports, LinkedIn Campaigns, Conversations, Approvals and Settings. The per-platform pages are under *Advanced*.
- [ ] Dashboard: type a request in *AI Lead Research* and press *Start research*. The research page opens with the plan already prepared, and nothing has been read.
- [ ] Research page: Facebook in the plan with no group selected shows **Find Facebook Groups**. Press it (Facebook signed in): groups from Facebook's group search are listed, private ones cannot be ticked, and no group is joined.
- [ ] The suggested Instagram hashtags cover several business types and emirates, not only restaurants. Reddit has a property search and a new-business search per community.
- [ ] After a run, the results show *posts examined → in the date range → relevant → verified / unverified* per platform, and per-source rows.
- [ ] Real Estate Leads: the *Today / Yesterday / 7 days / 30 days / Custom* filters work *by post date* and *by date found*. A lead without a publication time says *Unknown*. *Open original post* opens the single post, not a group, profile or hashtag page.
- [ ] New Business Leads: opening statuses read *Confirmed new opening*, *Opening soon*, *New branch*, *Possible opening – unverified*. A plain promotion is not listed as an opening.
- [ ] *Export selected* (tick 2 rows), *Export filtered* and *Export today's leads* each save a workbook containing exactly those leads.
- [ ] Excel Reports: *Export Today's / Real Estate / New Business / All / Custom Date Range* work. The lead sheets start with the mandatory columns, and publication date/time cells are real Excel dates/times or *Unknown*.
- [ ] *Save as daily research* with a time two minutes from now and a folder. With the app open, the run is prepared at that time (*Awaiting your review*) and reads nothing until Start. After completing it, the workbook appears in the folder.

## N. Supervised RC4 acceptance

Install from `release-rc4\LinkProspect-Agent-Setup-0.1.0.exe`. Keep the LinkedIn campaign **PAUSED** for all of this section. Use small limits: 1–2 sources per platform, 10 posts per source. Watch each window while it works. Stop at once if a platform shows a security check: resolve it yourself, never in the app.

**Before you start**

- [ ] Settings > Security & backup: save a backup of the database first.
- [ ] Facebook, Instagram and Reddit each show CONNECTED after you sign in to their dedicated windows yourself.

**1. Facebook group discovery (automatic)**

- [ ] AI Lead Research: paste the example request and press *Start research*. The Facebook box shows *Searching…* and the Facebook window opens Facebook's own group search. Nothing is posted, liked or joined.
- [ ] When it finishes, the groups are listed with *Public*, *You are a member* or *Private – not readable*. Private groups cannot be ticked.
- [ ] *Start research now* is unavailable while the search runs.
- [ ] Untick every Facebook group: the box says *Select groups* and *Start research now* is unavailable. Tick 1–2 groups again.
- [ ] Sign out of Facebook in its window (or close it), prepare a new run: the box says *Not signed in* and offers *Connect Facebook* and *Start without Facebook*. Facebook is not skipped unless you press *Start without Facebook*. The result then says *You started without Facebook*, and the run is Partial.
- [ ] A group already on *Advanced › Facebook* appears in the next run pre-selected, and only once.

**2. Instagram research**

- [ ] Suggested hashtags cover several business types and the three emirates. Property hashtags are listed but not pre-selected.
- [ ] Keep 1–2 hashtags and run. The Instagram window opens each hashtag page while you watch; *Stop* works.
- [ ] Each Instagram lead opens the single post (`instagram.com/p/…`), never the hashtag or profile page.

**3. Reddit research**

- [ ] Each community has a *property requests* and a *new businesses* search. The property search names apartments, villas, offices and commercial property.
- [ ] Run with 1–2 Reddit sources. The window shows normal pages; the app does not report a false CAPTCHA.
- [ ] In the results, *Per source* shows posts seen / in range / new for each search. A search with no recent match says *No matching posts* or *No posts in the date window*.

**4. Property leads**

- [ ] For three Real Estate leads, open the post: it exists, the publication date matches, the evidence sentence is in the post, and the category (renter / buyer / office or commercial seeker) and emirate are right.
- [ ] No agent's listing advert is listed as a lead.
- [ ] If a run finds zero property leads, the diagnostics show where they stopped: no posts read, outside the date range, not UAE, advert, or below relevance. Note the numbers for the developer.

**5. Business-opening leads**

- [ ] Opening statuses read *Confirmed new opening*, *Opening soon*, *New branch* or *Possible opening – unverified*, each with a quoted sentence from the post.
- [ ] A plain promotion ("20% off this weekend") is not listed as an opening.

**6. Excel exports**

- [ ] Real Estate Leads: *Export selected* (2 rows), *Export filtered* and *Export today's leads* each contain exactly those leads. An export with nothing matching says *headers only*.
- [ ] Excel Reports: the five sheets open in Excel. Links are clickable and dates are real dates. The High Priority sheet lists only high-priority leads.

**7. Daily research**

- [ ] *Save as daily research* with a time 2 minutes ahead and a folder. Close and reopen the app: the saved research still shows that time and folder.
- [ ] At that time the run shows *Awaiting your review* and has read nothing. Only one run is prepared that day, even after another restart.
- [ ] Press Start, complete it: the workbook appears in the folder.

**8. LinkedIn campaign safety (read-only)**

- [ ] Throughout this section the campaign stayed PAUSED: *Sending status* shows *The campaign is paused*, and the sent-today counters did not change.
- [ ] Activity shows no LinkedIn send during the research runs.
- [ ] Any LinkedIn send test is a separate, explicit decision (section J), one paced send, then pause again.

