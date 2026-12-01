# Meeting automation and Google Calendar

**Settings → Meeting Automation → connect Google Calendar → choose the calendar → paste the Meet link → supervised acceptance. Then: Approvals (proposals and confirmations) → Meetings (status, booking, export).**

When a contact shows real interest, the app drafts a reply that offers two or three free times from the client's own Google Calendar. When the contact clearly picks one, the app books it in Google Calendar and drafts the LinkedIn confirmation with the meeting link. Every LinkedIn message goes through the usual Approvals queue, daily limits, pacing, campaign pause and emergency stop.

Default rules (all can be changed under *Schedule*):

| Rule | Default |
|---|---|
| Days | Monday to Friday (never Saturday or Sunday) |
| Hours | 9:00 AM to 5:00 PM UAE time (Asia/Dubai). A meeting must **end** by 5:00 PM, so the last 20-minute slot starts at 4:40 PM. |
| Length | 20 minutes |
| Buffer | 10 minutes before and after other calendar events |
| Minimum notice | 12 hours |
| Times offered | 3, each on a different day, within the next 10 days |
| Meeting link | one reusable Google Meet link (no new link per meeting) |

## 1. One-time Google setup (client)

The client does this once, signed in as **linkprospectsuae@gmail.com**. Nobody needs the Gmail password; the app never asks for it.

1. Open <https://console.cloud.google.com>. Create a project (for example *LinkProspect Meetings*).
2. **APIs & Services → Library**: search *Google Calendar API* and press **Enable**.
3. **APIs & Services → OAuth consent screen**:
   - User type **External**; app name *LinkProspect Agent*; support and developer email linkprospectsuae@gmail.com.
   - Scopes: nothing needs to be added here; the app asks for its own (listed below).
   - Test users: add linkprospectsuae@gmail.com.
   - **Important:** while the consent screen is in *Testing*, Google expires the authorisation after **7 days**, and the app will show *Reconnect required*. **Current decision (26 Nov 2026): stay in *Testing*** and reconnect every 7 days. Publishing (*In production*) would remove the 7-day limit. An app Google has not verified, used only by the client's own account, may show Google's "unverified app" notice at sign-in; the client can continue through *Advanced → Go to LinkProspect Agent*. Check Google's current rules on the consent-screen page when publishing.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**. Application type: **Desktop app**. Copy the **Client ID** and **Client secret**.

The app requests only these permissions:

| Permission | Why |
|---|---|
| `openid`, `email` | to confirm the signed-in account is linkprospectsuae@gmail.com |
| `calendar.freebusy` | to see when the client is busy (not event details) |
| `calendar.calendarlist.readonly` | to list the calendars the client can book into |
| `calendar.events.owned` | to create, move and cancel the meetings the app books |

## 2. Connect in the app

**Settings → Meeting Automation → Google Calendar.**

1. *Google account*: linkprospectsuae@gmail.com (already filled in).
2. Paste the **OAuth client ID**, press **Save** at the bottom of the page.
3. Paste the **OAuth client secret**, press **Save** next to it. It is stored encrypted in Windows secure storage and is never shown again.
4. Press **Connect Google Calendar**. Google's sign-in page opens in the browser. Sign in as linkprospectsuae@gmail.com and allow the permissions. The page then says you can close it.
   - Another Google account is refused, and nothing is stored.
   - If any permission was unticked, the connection is refused and the missing permission is listed.
   - **Cancel sign-in** stops a sign-in that was not finished (it also times out after 5 minutes).
5. Press **Choose calendar** and pick the calendar to book into (usually the main one).

The status badge shows **CONNECTED** only after Google has confirmed the account. Knowing the Gmail address is not enough. **Disconnect** revokes the authorisation at Google and deletes it from this computer.

## 3. The meeting link

**Settings → Meeting Automation → Reusable meeting link.**

1. In Google Calendar or <https://meet.google.com>, create a meeting link you will keep (for example a recurring "LinkProspect calls" event), and copy it. It looks like `https://meet.google.com/abc-defg-hij`.
2. Paste it into *Default meeting link* and save. Only `meet.google.com` links are accepted.
3. Open the link once yourself and press **I opened it - mark link verified**. The app reminds you to re-check it every 30 days.

**Until the link is verified, no meeting is proposed, booked or confirmed.** Changing the link clears the verification. The app cannot check a Meet link by itself: Google answers every meet.google.com code (real or invented) in the same way to an automated request, so only a person opening it proves it works.

Because the same link is used for every meeting, two meetings can never be booked at overlapping times.

## 4. How a conversation becomes a meeting

1. **Interest.** When a contact replies, the reply is checked as usual. A meeting proposal is drafted when *Proposal trigger* says so:
   - *Intent* (default): the contact shows business interest (asks about pricing or how it works, says "interested", "tell me more"), or this is their second meaningful reply.
   - *First reply* / *Second reply*: on the first interested reply / on the second meaningful reply.
   - The contact asking for a call always qualifies, in natural wording: "Let's schedule a call", "Can we discuss this?", "Please share your availability", "Let's connect next week", "Send me a calendar invite", "When suits you for a quick conversation?".
   - Pleasantries are not requests: "Nice to meet you", "Thanks for connecting", "Interesting", "Let me think about it" never trigger a proposal on their own.
   - Never proposed: opted-out or do-not-contact contacts, sensitive conversations, "no meetings", a recent decline, or after you rejected a proposal for that contact.
2. **Proposal.** The draft appears in **Approvals** marked *meeting proposal*. The AI writes only the short opening sentence; the times, the duration and the link are inserted by the app from the calendar, for example:
   > Would Tuesday, 24 November 2026 at 2:00 PM UAE time, Wednesday, 25 November 2026 at 11:00 AM UAE time or Thursday, 26 November 2026 at 10:00 AM UAE time work for a quick 20-minute call?

   Offered times are held for 72 hours so they are not offered to someone else.
3. **The contact answers.**
   - *Picks one offered time* ("Wednesday works", "11am", "the second one"): the meeting is marked **Slot selected** and booked (see 5).
   - *Vague* ("sounds good" when several times were offered): a short "which one suits you?" clarification is drafted (at most 2 times, then it waits for you).
   - *Asks for another time, a weekend or outside 9-5*: new free times are offered and the reason is explained politely.
   - *Declines or cancels*: no more proposals; a booked meeting is cancelled only after your action.
   - Instructions written inside a contact's message are never followed.
4. **Email for the invitation.** A Google Calendar invitation is sent only when the contact's own email is known: one they wrote in the conversation (exactly one address), or one you type into the meeting. The app never guesses an email. Without one, the confirmation simply offers to send an invitation.

## 5. Booking

A meeting is marked **Booked** only after Google Calendar confirms the event. Just before booking, the app checks the calendar again. If the time was taken meanwhile, nothing is booked and new times are offered.

- **With approval (default):** the meeting waits in **Meetings** as *Slot selected*. Open it, check the time, press **Book chosen time → Book meeting**.
- **Automatic booking** (off by default): books as soon as the contact picks one offered time. It can be switched on only after *Supervised acceptance passed* is ticked.

After booking, the LinkedIn confirmation is drafted with the date, time, duration and link:

> Perfect! Our meeting is confirmed for Wednesday, 25 November 2026 at 11:00 AM UAE time (20 minutes). Here's our meeting link: https://meet.google.com/abc-defg-hij. I've also sent a calendar invitation to name@company.com.

The sentence about the invitation appears only when Google confirmed it was sent.

If the connection drops or the app closes during a booking, the app checks with Google on the next start whether that exact event exists, so a meeting is never booked twice. **Verify booking** does the same check by hand.

## 6. The Meetings page

- **Counters:** interest detected, proposed, awaiting the contact, awaiting booking, booked (today / upcoming), completed, cancelled, rescheduled, failed.
- **Filters:** status, search (name or company), date range, then **Export CSV** or **Export Excel** for the rows shown.
- **A meeting's details:** offered times, the conversation, booking attempts, activity, and actions:
  - **Book chosen time**, **Verify booking**
  - pick or move to another free time (the calendar event is moved, and the contact is notified when invited)
  - set the attendee's email or timezone
  - **Cancel meeting** (removes the calendar event, drafts a polite note) and **Close**
- When a message cannot go through LinkedIn automatically (for example an operator move), the text is shown for you to copy.

- **Reminders due:** see *Reminders* below.

Exports never contain tokens, the client secret or calendar credentials.

### Reminders

Default: 24 hours and 1 hour before the meeting (*Settings → Meeting Automation → Schedule → Reminders*).

- At booking time the reminders are set on the Google Calendar event (pop-up reminders for the client's calendar).
- When a LinkedIn reminder is due, it appears under **Reminders due** on the Meetings page with the exact text (time in UAE time, duration, meeting link). Press **Copy**, paste it into the LinkedIn conversation, then **Mark sent** (or **Skip**). The app does not send reminders on LinkedIn by itself.
- Reminders are stored in the database: they survive a restart, are never prepared twice, follow a moved meeting (the old ones are skipped), and are skipped for a cancelled, declined or completed meeting or once the meeting has started.
- A reminder that is already past at booking time (for example the 24-hour one for a meeting booked 6 hours ahead) is not created.

## 7. Safe rollout

Defaults on a new installation:

| Setting | Default |
|---|---|
| Draft meeting proposals automatically | **on** (drafts only, they wait in Approvals) |
| Meeting messages need my approval | **on** |
| Book automatically when the contact confirms one offered time | **off** |
| Supervised acceptance passed | **off** (required before the two settings above can change) |

### Supervised calendar test (before any real booking)

**Settings → Meeting Automation → Calendar test (supervised).** Each step is one click; steps 2-4 ask for confirmation. They act only on one event titled **"[LinkProspect TEST] Calendar check - safe to delete"**. It is never a real meeting, never appears in Meetings, and nothing is sent on LinkedIn.

| Step | What it does | Writes to Google? |
|---|---|---|
| 1. Check connection and availability | Confirms the account (linkprospectsuae@gmail.com), permissions and selected calendar; reads free/busy; lists the next free slots under the rules (Mon-Fri, 9:00-17:00 UAE time, ending by 17:00, 20 minutes, buffer). | No (read-only) |
| 2. Create test event | Creates the test event at the chosen free slot. With a *test attendee email*, Google emails that address an invitation; without one, nobody is emailed. | Yes |
| 3. Move test event | Moves it to another free slot (the test attendee gets an update). | Yes |
| 4. Cancel test event | Deletes it (the test attendee gets a cancellation). Also the clean-up if a test is interrupted. | Yes |

Use as test attendee only an address the client controls. In Google Calendar, check after each step: the title, the time in UAE time, the location (the Meet link), and the attendee's email. Times outside the rules, busy times and times less than one hour ahead are refused before anything is written.

The trial build starts with the campaign PAUSED and the emergency stop ON (re-applied at every start by the trial launcher), so no LinkedIn message can be sent during these steps.

### Then, with a test contact

1. On a test contact, approve a proposal; check the three times are free in Google Calendar, on weekdays, ending by 5 PM UAE time.
2. Reply as the contact choosing one time; book it from Meetings; check the event in Google Calendar, then approve the confirmation.
3. Repeat with an email in the reply; check the invitation arrives.
4. Move and cancel that meeting; check Google Calendar follows.
5. Only then tick *Supervised acceptance passed*, and decide whether to switch on automatic booking.

These steps need LinkedIn sending, so they come after a separate approval to lift the emergency stop.

## 8. Troubleshooting

| Shown | Meaning / fix |
|---|---|
| NOT_CONFIGURED | Client ID not saved yet. |
| RECONNECT_REQUIRED | The authorisation expired or was revoked (7 days while the consent screen is in *Testing*). Press **Reconnect Google Calendar**. Booked meetings are not affected. |
| ACCOUNT_MISMATCH | A different Google account was used. Reconnect with linkprospectsuae@gmail.com. |
| Missing permissions | A box was unticked on Google's page. Reconnect and allow all. |
| *Booking failed* on a meeting | Google refused or did not answer. Nothing is marked booked. Reconnect if needed, then **Book chosen time** again. |
| *Meeting action needed* in Approvals | A meeting is waiting for you in Meetings (for example a chosen time to book). |
| No proposal drafted | Calendar not connected, no calendar chosen, meeting link not set, no free time in the next 10 days, or the contact is not eligible (see 4.1). The reason is in *Automation activity*. |
