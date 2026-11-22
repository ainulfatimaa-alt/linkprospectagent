/**
 * The reusable Google Meet link the operator creates once
 * (meet.google.com > New meeting > Create a meeting for later) and pastes
 * into Settings. Only a plain meeting-room URL is accepted: no other host, no
 * credentials, no query string, no lookalike domain.
 */

const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

export type MeetLinkCheck = { ok: true; url: string } | { ok: false; problem: string };

export function checkMeetLink(input: string | null | undefined): MeetLinkCheck {
  const raw = (input ?? '').trim();
  if (!raw) return { ok: false, problem: 'No meeting link is configured.' };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { ok: false, problem: 'This is not a valid web address.' };
  }
  if (url.protocol !== 'https:') return { ok: false, problem: 'The link must start with https://.' };
  if (url.hostname.toLowerCase() !== 'meet.google.com') return { ok: false, problem: 'Only a meet.google.com link is accepted.' };
  if (url.username || url.password || url.port) return { ok: false, problem: 'The link must not contain a user name, password or port.' };
  const code = url.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!MEET_CODE.test(code)) return { ok: false, problem: 'Expected a meeting code like abc-defg-hij (meet.google.com/abc-defg-hij).' };
  return { ok: true, url: `https://meet.google.com/${code}` };
}

/** Days after which the operator is reminded to open the link once and confirm it still works. */
export const MEET_LINK_REVERIFY_DAYS = 30;

export function meetLinkReminderDue(verifiedAt: string | null, now: Date): boolean {
  if (!verifiedAt) return true;
  const t = Date.parse(verifiedAt);
  return Number.isNaN(t) || now.getTime() - t > MEET_LINK_REVERIFY_DAYS * 86_400_000;
}
