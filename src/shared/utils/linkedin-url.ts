/**
 * LinkedIn profile URL validation + normalisation. Pure, shared by main and
 * renderer so the UI can pre-validate exactly the way the service does.
 *
 * Only personal profile URLs (linkedin.com/in/<slug>) are accepted. Company
 * pages, search results, legacy /pub/ URLs and anything off linkedin.com are
 * rejected. The canonical form is `https://www.linkedin.com/in/<slug>` with
 * the slug lower-cased and every query string / fragment / tracking suffix
 * removed, so two spellings of the same profile always dedupe to one row.
 */

export interface NormalizedLinkedInUrl {
  url: string;
  slug: string;
}

export type LinkedInUrlFailure =
  | 'EMPTY'
  | 'NOT_A_URL'
  | 'NOT_LINKEDIN'
  | 'NOT_A_PROFILE'
  | 'INVALID_SLUG';

export type LinkedInUrlResult = { ok: true; value: NormalizedLinkedInUrl } | { ok: false; reason: LinkedInUrlFailure; message: string };

const SLUG_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}\-_.%]{1,98}[\p{L}\p{N}]$|^[\p{L}\p{N}]{2,3}$/u;

const FAILURE_MESSAGE: Record<LinkedInUrlFailure, string> = {
  EMPTY: 'LinkedIn profile URL is required.',
  NOT_A_URL: 'That does not look like a URL.',
  NOT_LINKEDIN: 'Only linkedin.com URLs are accepted.',
  NOT_A_PROFILE: 'Only personal profile URLs (linkedin.com/in/...) are accepted.',
  INVALID_SLUG: 'The profile identifier in the URL is invalid.'
};

export function normalizeLinkedInProfileUrl(input: string | null | undefined): LinkedInUrlResult {
  const raw = (input ?? '').trim();
  if (!raw) return fail('EMPTY');

  // Accept "linkedin.com/in/x" and "www.linkedin.com/in/x" without a scheme.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/+/, '')}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return fail('NOT_A_URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fail('NOT_A_URL');

  const host = parsed.hostname.toLowerCase();
  if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return fail('NOT_LINKEDIN');

  // Path: /in/<slug>[/...]; tolerate a locale prefix such as /ae/in/ used by some regional links.
  const segments = parsed.pathname.split('/').filter(Boolean);
  const inIndex = segments.findIndex((s) => s.toLowerCase() === 'in');
  if (inIndex === -1 || inIndex > 1 || segments.length < inIndex + 2) return fail('NOT_A_PROFILE');
  if (inIndex === 1 && !/^[a-z]{2}$/i.test(segments[0])) return fail('NOT_A_PROFILE');

  let slug = segments[inIndex + 1];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    // keep the raw slug if it is not valid percent-encoding
  }
  slug = slug.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug)) return fail('INVALID_SLUG');

  return { ok: true, value: { url: `https://www.linkedin.com/in/${encodeURIComponent(slug)}`, slug } };
}

export function isLinkedInProfileUrl(input: string | null | undefined): boolean {
  return normalizeLinkedInProfileUrl(input).ok;
}

/** Slug of an already-normalised or raw profile URL, or null when it is not a profile URL. */
export function linkedInProfileSlug(input: string | null | undefined): string | null {
  const r = normalizeLinkedInProfileUrl(input);
  return r.ok ? r.value.slug : null;
}

function fail(reason: LinkedInUrlFailure): LinkedInUrlResult {
  return { ok: false, reason, message: FAILURE_MESSAGE[reason] };
}
