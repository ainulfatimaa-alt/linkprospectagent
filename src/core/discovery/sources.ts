import { createHash } from 'node:crypto';
import type { DiscoveryPlatform, ManualImportItem } from '../../shared/types/discovery';
import { parseCsv } from '../prospects/csv';
import type { NormalizedPost } from './lead-classifier';

/**
 * Post helpers shared by every source, and manual / CSV import of posts the
 * operator collected themselves.
 *
 * Facebook, Instagram and Reddit are NOT read here: they are researched in
 * the operator's own signed-in browser windows (core/facebook,
 * core/instagram, core/reddit; supervised runs in core/social). No social
 * API, token or developer account is used anywhere.
 */

// ---------------------------------------------------------------------------
// shared helpers

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|igshid|igsh|gclid|mibextid|ref|ref_src|share_id|si)$/i;

/** Canonical form of a public post URL (http(s) only; tracking parameters and fragments removed). */
export function canonicalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    u.hash = '';
    u.hostname = u.hostname.toLowerCase().replace(/^m\./, 'www.');
    for (const key of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
    const s = u.toString();
    return s.endsWith('?') ? s.slice(0, -1) : s;
  } catch {
    return null;
  }
}

/** Same text => same hash, whatever the spacing, case, links or emoji around it (cross-posted duplicates). */
export function contentHash(text: string): string {
  const norm = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(norm).digest('hex');
}

// ---------------------------------------------------------------------------
// Manual / CSV import

const PLATFORMS: DiscoveryPlatform[] = ['reddit', 'facebook', 'instagram', 'manual'];

/** Validate operator-collected posts. Each kept item becomes a NormalizedPost; problems are reported per item. */
export function normalizeImport(items: ManualImportItem[]): { posts: NormalizedPost[]; problems: string[]; invalid: number } {
  const posts: NormalizedPost[] = [];
  const problems: string[] = [];
  items.forEach((item, i) => {
    const n = i + 1;
    const text = (item.text ?? '').trim();
    if (text.length < 10) {
      problems.push(`Item ${n}: the post text is missing or too short.`);
      return;
    }
    if (text.length > 20_000) {
      problems.push(`Item ${n}: the post text is longer than 20,000 characters.`);
      return;
    }
    const platform = PLATFORMS.includes(item.platform) ? item.platform : 'manual';
    const url = item.url ? canonicalUrl(item.url) : null;
    if (item.url && !url) {
      problems.push(`Item ${n}: "${String(item.url).slice(0, 80)}" is not an http(s) link.`);
      return;
    }
    let postedAt: string | null = null;
    if (item.postedAt) {
      const t = Date.parse(item.postedAt);
      if (Number.isNaN(t)) {
        problems.push(`Item ${n}: "${item.postedAt}" is not a date.`);
        return;
      }
      postedAt = new Date(t).toISOString();
    }
    posts.push({ platform, externalId: url ? `url:${url}` : `hash:${contentHash(text)}`, url, author: item.author?.trim() || null, title: null, body: text, postedAt });
  });
  return { posts, problems, invalid: items.length - posts.length };
}

/** CSV with a header row: text (required), url, platform, posted_at / date, author. */
export function parseImportCsv(csv: string): { items: ManualImportItem[]; problems: string[] } {
  const parsed = parseCsv(csv);
  const idx = (names: string[]): number => parsed.header.findIndex((h) => names.includes(h.trim().toLowerCase()));
  const textCol = idx(['text', 'post', 'content', 'message', 'caption', 'body']);
  if (textCol < 0) return { items: [], problems: ['The CSV needs a "text" column (also accepted: post, content, message, caption, body).'] };
  const urlCol = idx(['url', 'link', 'source_url', 'permalink']);
  const platformCol = idx(['platform', 'source']);
  const dateCol = idx(['posted_at', 'date', 'posted', 'timestamp', 'created_at']);
  const authorCol = idx(['author', 'user', 'username', 'handle']);
  const cell = (cells: string[], c: number): string | null => (c >= 0 && cells[c] !== undefined && cells[c].trim() !== '' ? cells[c].trim() : null);
  const items = parsed.rows.map(({ cells }) => {
    const platform = (cell(cells, platformCol) ?? 'manual').toLowerCase();
    return {
      platform: (PLATFORMS.includes(platform as DiscoveryPlatform) ? platform : 'manual') as DiscoveryPlatform,
      url: cell(cells, urlCol),
      text: cell(cells, textCol) ?? '',
      author: cell(cells, authorCol),
      postedAt: cell(cells, dateCol)
    };
  });
  return { items, problems: [] };
}
