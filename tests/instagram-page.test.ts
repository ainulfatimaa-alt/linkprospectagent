import { describe, expect, it } from 'vitest';
import {
  classifyInstagramSourcePage,
  classifyInstagramState,
  cleanCaption,
  instagramAccountUrl,
  instagramHashtagUrl,
  normalizeInstagramPost,
  parseInstagramMetaDescription,
  parseInstagramSourceInput,
  shortcodeFromHref,
  type InstagramPageSignals,
  type RawInstagramPost
} from '../src/core/instagram/instagram-page';

/** Pure Instagram page logic (no browser): state detection, inputs, normalization. */

const NOW = new Date('2026-10-26T08:00:00.000Z');
const signals = (over: Partial<InstagramPageSignals> = {}): InstagramPageSignals => ({ url: 'https://www.instagram.com/', title: 'Instagram', hasLoginForm: false, hasCaptcha: false, hasMain: true, hasSessionCookie: true, textSample: '', ...over });

describe('Instagram account state (fails closed)', () => {
  it('CONNECTED needs the session cookie and no login form', () => {
    expect(classifyInstagramState(signals(), NOW).state).toBe('CONNECTED');
    expect(classifyInstagramState(signals({ hasSessionCookie: false }), NOW).state).toBe('UNKNOWN');
    expect(classifyInstagramState(signals({ hasLoginForm: true }), NOW).state).toBe('LOGIN_REQUIRED');
    expect(classifyInstagramState(signals({ url: 'https://www.instagram.com/accounts/login/', hasSessionCookie: false }), NOW).state).toBe('LOGIN_REQUIRED');
  });

  it('challenges win over a session cookie and are never treated as signed in', () => {
    expect(classifyInstagramState(signals({ url: 'https://www.instagram.com/challenge/?next=/' }), NOW).state).toBe('CHECKPOINT');
    expect(classifyInstagramState(signals({ url: 'https://www.instagram.com/accounts/login/two_factor?next=%2F' }), NOW).state).toBe('TWO_FACTOR');
    expect(classifyInstagramState(signals({ hasMain: false, textSample: 'enter the 6-digit code we sent to your phone' }), NOW).state).toBe('TWO_FACTOR');
    expect(classifyInstagramState(signals({ hasCaptcha: true }), NOW).state).toBe('CAPTCHA');
    expect(classifyInstagramState(signals({ url: 'https://www.instagram.com/accounts/suspended/' }), NOW).state).toBe('RESTRICTED');
    expect(classifyInstagramState(signals({ textSample: 'please wait a few minutes before you try again.' }), NOW)).toMatchObject({ state: 'RESTRICTED', isAuthenticated: false });
  });

  it('a page that is not Instagram is UNKNOWN; URLs are logged without query strings', () => {
    expect(classifyInstagramState(signals({ url: 'https://evil.example/instagram.com' }), NOW).state).toBe('UNKNOWN');
    expect(classifyInstagramState(signals({ url: 'https://www.instagram.com/challenge/?token=secret' }), NOW).currentUrl).toBe('https://www.instagram.com/challenge/');
  });
});

describe('Instagram sources', () => {
  it('accounts: username, @username or profile link; reserved paths are refused', () => {
    expect(parseInstagramSourceInput('@BloomCafe.Dubai', 'instagram_account')).toBe('bloomcafe.dubai');
    expect(parseInstagramSourceInput('https://www.instagram.com/bloomcafe_dxb/?igsh=abc', 'instagram_account')).toBe('bloomcafe_dxb');
    expect(parseInstagramSourceInput('instagram.com/bloomcafe_dxb', 'instagram_account')).toBe('bloomcafe_dxb');
    expect(parseInstagramSourceInput('https://www.instagram.com/p/Cx1Ab2Cd3/', 'instagram_account')).toBeNull();
    expect(parseInstagramSourceInput('https://www.instagram.com/explore/tags/dubaicafe/', 'instagram_account')).toBeNull();
    expect(parseInstagramSourceInput('https://facebook.com/bloomcafe', 'instagram_account')).toBeNull();
    expect(parseInstagramSourceInput('bad name!', 'instagram_account')).toBeNull();
  });

  it('hashtags: tag, #tag, tag link or search link (Arabic letters allowed)', () => {
    expect(parseInstagramSourceInput('#DubaiCafe', 'instagram_hashtag')).toBe('dubaicafe');
    expect(parseInstagramSourceInput('https://www.instagram.com/explore/tags/newindubai/', 'instagram_hashtag')).toBe('newindubai');
    expect(parseInstagramSourceInput('https://www.instagram.com/explore/search/keyword/?q=%23dubaispa', 'instagram_hashtag')).toBe('dubaispa');
    expect(parseInstagramSourceInput('دبي', 'instagram_hashtag')).toBe('دبي');
    expect(parseInstagramSourceInput('two words', 'instagram_hashtag')).toBeNull();
    expect(instagramAccountUrl('bloomcafe')).toBe('https://www.instagram.com/bloomcafe/');
    expect(instagramHashtagUrl('dubaicafe')).toBe('https://www.instagram.com/explore/tags/dubaicafe/');
  });

  it('post shortcodes come only from Instagram post links', () => {
    expect(shortcodeFromHref('/p/Cx1Ab2Cd3/')).toBe('Cx1Ab2Cd3');
    expect(shortcodeFromHref('/bloomcafe/p/Cx1Ab2Cd3/?img_index=1')).toBe('Cx1Ab2Cd3');
    expect(shortcodeFromHref('https://www.instagram.com/reel/Dy9Zz8Yy7/')).toBe('Dy9Zz8Yy7');
    expect(shortcodeFromHref('https://example.com/p/Cx1Ab2Cd3/')).toBeNull();
    expect(shortcodeFromHref('/explore/tags/dubai/')).toBeNull();
  });

  it('source pages: a grid is readable; private, missing and unrecognized pages are not', () => {
    expect(classifyInstagramSourcePage({ textSample: '', postLinks: 12 }).outcome).toBe('OK');
    expect(classifyInstagramSourcePage({ textSample: 'no posts yet', postLinks: 0 }).outcome).toBe('OK');
    expect(classifyInstagramSourcePage({ textSample: 'this account is private follow to see their photos', postLinks: 0 })).toMatchObject({ outcome: 'NOT_ACCESSIBLE', detail: expect.stringMatching(/never sends follow requests/) });
    expect(classifyInstagramSourcePage({ textSample: "sorry, this page isn't available.", postLinks: 0 }).outcome).toBe('NOT_ACCESSIBLE');
    expect(classifyInstagramSourcePage({ textSample: 'something else entirely', postLinks: 0 }).outcome).toBe('LAYOUT_UNRECOGNIZED');
  });
});

describe('Instagram post normalization', () => {
  const raw = (over: Partial<RawInstagramPost> = {}): RawInstagramPost => ({ url: 'https://www.instagram.com/p/Cx1Ab2Cd3/', isPostPage: true, caption: '', datetime: null, author: null, location: null, metaDescription: null, ...over });

  it('caption, exact time, author and location tag; the id is the shortcode', () => {
    const p = normalizeInstagramPost(raw({ caption: 'Bloom Cafe is NOW OPEN in Al Barsha!\n\nmore', datetime: '2026-10-25T09:30:00.000Z', author: 'bloomcafe', location: 'Al Barsha, Dubai' }), 'Cx1Ab2Cd3', { timeZone: 'Asia/Dubai' });
    expect(p).toEqual({ platform: 'instagram', externalId: 'igp:Cx1Ab2Cd3', url: 'https://www.instagram.com/p/Cx1Ab2Cd3/', author: '@bloomcafe', title: null, body: 'Bloom Cafe is NOW OPEN in Al Barsha!\nLocation: Al Barsha, Dubai', postedAt: '2026-10-25T09:30:00.000Z' });
  });

  it("falls back to Instagram's own description when the page markup is not recognized; never invents a date", () => {
    const meta = '128 likes, 4 comments - velvetspa on October 24, 2026: "Coming soon to JVC, Dubai: Velvet Spa. Opening 1 November."';
    expect(parseInstagramMetaDescription(meta)).toEqual({ author: 'velvetspa', date: { year: 2026, month: 10, day: 24 }, caption: 'Coming soon to JVC, Dubai: Velvet Spa. Opening 1 November.' });
    const p = normalizeInstagramPost(raw({ metaDescription: meta }), 'Dy9Zz8Yy7', { timeZone: 'Asia/Dubai' })!;
    expect(p).toMatchObject({ author: '@velvetspa', body: 'Coming soon to JVC, Dubai: Velvet Spa. Opening 1 November.', postedAt: '2026-10-24T08:00:00.000Z' });
    expect(normalizeInstagramPost(raw({ caption: 'Coming soon to JVC, Dubai: Velvet Spa' }), 'Dy9Zz8Yy7', { timeZone: 'Asia/Dubai' })!.postedAt).toBeNull();
  });

  it('posts too short to classify are dropped; "more" controls are removed', () => {
    expect(normalizeInstagramPost(raw({ caption: '🔥🔥' }), 'Cx1Ab2Cd3', { timeZone: 'Asia/Dubai' })).toBeNull();
    expect(cleanCaption('Line one here\n… more\nSee translation')).toBe('Line one here');
  });
});
