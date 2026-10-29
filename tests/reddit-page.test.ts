import { describe, expect, it } from 'vitest';
import {
  classifyRedditListingPage,
  classifyRedditState,
  normalizeRedditPost,
  parseRedditSourceInput,
  redditListingUrl,
  redditPermalinkPath,
  redditReadUrl,
  redditTimeWindow,
  type RawRedditListItem,
  type RawRedditPost,
  type RedditPageSignals
} from '../src/core/reddit/reddit-page';

/** Pure Reddit page logic (no browser): state detection, inputs, listing URLs, normalization. */

const NOW = new Date('2026-10-26T08:00:00.000Z');
const signals = (over: Partial<RedditPageSignals> = {}): RedditPageSignals => ({ url: 'https://www.reddit.com/', title: 'Reddit', hasLoginForm: false, hasCaptcha: false, hasContent: true, hasSessionCookie: true, textSample: '', ...over });

describe('Reddit account state (fails closed)', () => {
  it('CONNECTED needs the session cookie and no login form', () => {
    expect(classifyRedditState(signals(), NOW).state).toBe('CONNECTED');
    expect(classifyRedditState(signals({ url: 'https://old.reddit.com/r/dubai/new/' }), NOW).state).toBe('CONNECTED');
    expect(classifyRedditState(signals({ hasSessionCookie: false }), NOW).state).toBe('UNKNOWN');
    expect(classifyRedditState(signals({ hasLoginForm: true }), NOW).state).toBe('LOGIN_REQUIRED');
    expect(classifyRedditState(signals({ url: 'https://www.reddit.com/login/', hasSessionCookie: false }), NOW).state).toBe('LOGIN_REQUIRED');
  });

  it('blocks, suspensions, rate limits and challenges are restrictions, never signed in', () => {
    expect(classifyRedditState(signals({ textSample: 'whoa there, pardner! your request has been blocked' }), NOW).state).toBe('RESTRICTED');
    expect(classifyRedditState(signals({ textSample: 'your account has been suspended' }), NOW).state).toBe('RESTRICTED');
    expect(classifyRedditState(signals({ textSample: 'too many requests' }), NOW)).toMatchObject({ state: 'RESTRICTED', isAuthenticated: false });
    expect(classifyRedditState(signals({ hasCaptcha: true }), NOW).state).toBe('CAPTCHA');
    expect(classifyRedditState(signals({ hasContent: false, textSample: 'enter the 6-digit code from your authenticator app' }), NOW).state).toBe('TWO_FACTOR');
    expect(classifyRedditState(signals({ url: 'https://reddit.com.evil.example/' }), NOW).state).toBe('UNKNOWN');
  });
});

describe('Reddit sources and listing URLs', () => {
  it('subreddit input: name, r/name, or a community link', () => {
    expect(parseRedditSourceInput('dubai')).toBe('dubai');
    expect(parseRedditSourceInput('r/UAE')).toBe('UAE');
    expect(parseRedditSourceInput('/r/abudhabi/')).toBe('abudhabi');
    expect(parseRedditSourceInput('https://www.reddit.com/r/dubai/comments/abc123/x/')).toBe('dubai');
    expect(parseRedditSourceInput('https://old.reddit.com/r/DubaiPetrolHeads/')).toBe('DubaiPetrolHeads');
    expect(parseRedditSourceInput('all')).toBeNull();
    expect(parseRedditSourceInput('bad name!')).toBeNull();
    expect(parseRedditSourceInput('https://example.com/r/dubai')).toBeNull();
  });

  it('newest-first listings on the read interface, with the search window covering the lookback', () => {
    expect(redditTimeWindow(1)).toBe('day');
    expect(redditTimeWindow(7)).toBe('week');
    expect(redditTimeWindow(14)).toBe('month');
    expect(redditTimeWindow(60)).toBe('year');
    expect(redditListingUrl({ kind: 'reddit_subreddit', target: 'dubai', query: null }, 7)).toBe('https://old.reddit.com/r/dubai/new/');
    expect(redditListingUrl({ kind: 'reddit_subreddit', target: 'dubai', query: 'looking for 2br' }, 7)).toBe('https://old.reddit.com/r/dubai/search/?q=looking%20for%202br&restrict_sr=on&sort=new&t=week');
    expect(redditListingUrl({ kind: 'reddit_search', target: 'all', query: '"now open" dubai' }, 3)).toBe('https://old.reddit.com/search/?q=%22now%20open%22%20dubai&sort=new&t=week');
    expect(() => redditListingUrl({ kind: 'reddit_search', target: 'all', query: null }, 7)).toThrow();
  });

  it('permalinks: only Reddit comment pages are opened', () => {
    expect(redditPermalinkPath('/r/dubai/comments/abc123/looking_for_a_2br/')).toBe('/r/dubai/comments/abc123/looking_for_a_2br/');
    expect(redditPermalinkPath('https://old.reddit.com/r/dubai/comments/abc123/x/?ref=search')).toBe('/r/dubai/comments/abc123/x/');
    expect(redditReadUrl('/r/dubai/comments/abc123/x')).toBe('https://old.reddit.com/r/dubai/comments/abc123/x/');
    expect(redditPermalinkPath('https://evil.example/r/dubai/comments/abc123/x/')).toBeNull();
    expect(redditPermalinkPath('/user/someone/')).toBeNull();
  });

  it('listing pages: posts are readable; private, banned, quarantined, adult-gated and missing communities are not', () => {
    const page = (textSample: string, over: { items?: number; hasListing?: boolean; url?: string } = {}) => ({ url: over.url ?? 'https://old.reddit.com/r/x/new/', textSample, hasListing: over.hasListing ?? false, items: over.items ?? 0 });
    expect(classifyRedditListingPage(page('', { items: 5, hasListing: true }), false).outcome).toBe('OK');
    expect(classifyRedditListingPage(page('this community is private'), false)).toMatchObject({ outcome: 'NOT_ACCESSIBLE', detail: expect.stringMatching(/never requests access/) });
    expect(classifyRedditListingPage(page('r/x has been banned from reddit'), false).outcome).toBe('NOT_ACCESSIBLE');
    expect(classifyRedditListingPage(page('this community is quarantined'), false)).toMatchObject({ outcome: 'NOT_ACCESSIBLE', detail: expect.stringMatching(/never opts in/) });
    expect(classifyRedditListingPage(page('you must be at least eighteen years old to view this community'), false)).toMatchObject({ outcome: 'NOT_ACCESSIBLE', detail: expect.stringMatching(/never confirms/) });
    expect(classifyRedditListingPage(page('', { url: 'https://old.reddit.com/subreddits/search?q=nosuchsub' }), false).outcome).toBe('NOT_ACCESSIBLE');
    expect(classifyRedditListingPage(page("there doesn't seem to be anything here"), true)).toMatchObject({ outcome: 'OK', detail: 'No matching posts.' });
    expect(classifyRedditListingPage(page('something unexpected'), false).outcome).toBe('LAYOUT_UNRECOGNIZED');
  });
});

describe('Reddit post normalization', () => {
  const item: RawRedditListItem = { fullname: 't3_abc123', permalink: '/r/dubai/comments/abc123/x/', title: 'Looking for a 2BR in JLT', author: 'someone', createdIso: '2026-10-25T09:00:00.000Z', stickied: false, promoted: false };
  const raw = (over: Partial<RawRedditPost> = {}): RawRedditPost => ({ isPostPage: true, fullname: 't3_abc123', title: 'Looking for a 2BR in JLT', body: 'Budget AED 95k, moving in December.', author: 'someone', createdIso: '2026-10-25T09:00:00.000Z', ...over });

  it("Reddit's own post id (same as the former API source), canonical www link, title and text", () => {
    expect(normalizeRedditPost(raw(), item)).toEqual({ platform: 'reddit', externalId: 't3_abc123', url: 'https://www.reddit.com/r/dubai/comments/abc123/x/', author: 'u/someone', title: 'Looking for a 2BR in JLT', body: 'Budget AED 95k, moving in December.', postedAt: '2026-10-25T09:00:00.000Z' });
  });

  it('a link post keeps its title; unidentifiable or too-short posts are dropped; deleted authors are not named', () => {
    expect(normalizeRedditPost(raw({ body: '' }), item)).toMatchObject({ title: 'Looking for a 2BR in JLT', body: '' });
    expect(normalizeRedditPost(raw({ fullname: null }), { ...item, fullname: null })).toBeNull();
    expect(normalizeRedditPost(raw(), { ...item, permalink: 'https://evil.example/x' })).toBeNull();
    expect(normalizeRedditPost(raw({ title: 'hi', body: '' }), { ...item, title: 'hi' })).toBeNull();
    expect(normalizeRedditPost(raw({ author: '[deleted]' }), { ...item, author: '[deleted]' })!.author).toBeNull();
  });
});
