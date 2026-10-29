# Reply approvals and WhatsApp

Once a contact replies to you, the app **never** sends anything to them without your decision.

## Desktop approvals

When a reply is detected, the app opens an **approval** with an ID such as `LP-1042` on the **Approvals** page:

- the contact, their company and their latest message,
- the recent conversation,
- an AI **suggested reply** (when *Generate reply suggestions automatically* is on in Settings; sensitive, unclear or fact-dependent messages get no automatic suggestion — use *Generate suggestion* or write your own).

For each approval you can:

| Action | What happens |
|---|---|
| **Approve and send** | The suggestion is sent exactly as shown. |
| **Edit → Send my text** | Your own text is sent exactly as written (only blank lines around it are removed). Your text is the approval; no second confirmation. |
| **Reject** | Nothing will ever be sent for that message. |
| **New suggestion** | A new AI suggestion replaces the old one under a **new approval ID** (an old ID can never send the new text). |

Before anything is sent the app re-checks, on LinkedIn, that it is the right person and that the conversation has not moved on (for example they wrote again, or you answered by hand). If it has, nothing is sent and the approval is closed.

Approved replies are sent through the same safety path as every other message: within active hours, under the daily limit, after the minimum delay, and only while the campaign is running. If they cannot go out immediately they wait as **Approved, waiting to send** and are sent at the next slot. An approved reply that cannot be sent within the send window (default 24 h) expires instead of going out stale. Undecided approvals expire after 72 h by default.

States: `PENDING`, `APPROVED` / `EDITED` (waiting to send), `SENDING`, `SENT`, `FAILED` (nothing was delivered — *Retry send* is available), `UNCERTAIN` (check LinkedIn and resolve it on the Conversations page; never retried automatically), `REJECTED`, `EXPIRED`, `CANCELLED`.

## WhatsApp

### Current status in this build: not linked

**This build does not include a WhatsApp link.** The Settings page shows WhatsApp as `NOT_AVAILABLE`, and all approvals work on the desktop.

Why: WhatsApp offers **no supported way** to connect a personal or WhatsApp Business *app* account by QR code for automated use. The only QR-based options are unofficial libraries that imitate WhatsApp Web. They are not covered by WhatsApp's terms, can stop working at any time, and can get the phone number **banned**. The supported alternative (WhatsApp Business Platform / Cloud API) was explicitly excluded for this project. Adding an unofficial QR link is therefore **your decision**, and it should use a dedicated number you can afford to lose.

### What is already built (works as soon as a link is added)

- Notifications to the approver numbers for every new approval, with the contact, company, their message, the suggestion and the commands.
- Commands (case-insensitive):
  - `APPROVE LP-1042`
  - `REJECT LP-1042` (optionally `REJECT LP-1042: reason`)
  - `EDIT LP-1042: your complete replacement message` — this sends exactly your text, no second confirmation.
  - `HELP`
- Security: only numbers listed in **Settings > Approvals & WhatsApp > Authorized approver numbers** can decide anything; other senders are ignored without a reply. Each WhatsApp message is acted on at most once (replays are ignored), commands older than the configured age (default 24 h) are refused, and an approval ID only ever authorizes the exact text it was issued for.
- Every WhatsApp decision uses the same approval and LinkedIn safety path as the desktop. Notifications missed while disconnected are sent after reconnecting.
- An audit log (masked phone numbers only) is shown in Settings.

### Configuration (once a link is installed)

1. Settings > Approvals & WhatsApp: *Link / reconnect* and scan the QR code with WhatsApp > Linked devices.
2. Add the approver number(s) in international format, e.g. `+971501234567`.
3. Turn on *Use WhatsApp for approvals*.
