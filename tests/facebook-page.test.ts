import { describe, expect, it } from 'vitest';
import {
  classifyFacebookState,
  classifyGroupPage,
  cleanPostText,
  groupFeedUrl,
  isFacebookHost,
  normalizeFacebookArticle,
  parseFacebookGroupInput,
  parseFacebookTime,
  postIdFromLinks,
  type FacebookPageSignals
} from '../src/core/facebook/facebook-page';
import { businessCategoriesOf, businessLeadInScope, locationMatches, matchesKeywords, postInScope, propertyCategoriesOf, propertyLeadInScope, type ResearchScope } from '../src/core/social/research-scope';
import { buildLeadPrompt, type BusinessFinding, type NormalizedPost, type PropertyFinding } from '../src/core/discovery/lead-classifier';
import { article } from './helpers/fake-facebook';

/** Pure Facebook logic on synthetic inputs. Nothing here opens a browser or contacts Facebook. */

const NOW = new Date('2026-10-26T08:00:00.000Z'); // 12:00 in Dubai
const TZ = 'Asia/Dubai';

const signals = (over: Partial<FacebookPageSignals> = {}): FacebookPageSignals => ({
  url: 'https://www.facebook.com/',
  title: 'Facebook',
  hasLoginForm: false,
  hasCaptcha: false,
  hasFeed: true,
  hasSessionCookie: true,
  textSample: '',
  ...over
});

describe('Facebook account state (fail closed)', () => {
  it('CONNECTED needs the session cookie and no login form', () => {
    expect(classifyFacebookState(signals(), NOW).state).toBe('CONNECTED');
    expect(classifyFacebookState(signals({ hasSessionCookie: false }), NOW).state).toBe('UNKNOWN');
    expect(classifyFacebookState(signals({ hasLoginForm: true }), NOW).state).toBe('LOGIN_REQUIRED');
    expect(classifyFacebookState(signals({ url: 'https://www.facebook.com/login/?next=x', hasSessionCookie: false, hasFeed: false }), NOW).state).toBe('LOGIN_REQUIRED');
  });

  it('challenges win over a session cookie and are never treated as signed in', () => {
    expect(classifyFacebookState(signals({ url: 'https://www.facebook.com/checkpoint/123/' }), NOW).state).toBe('CHECKPOINT');
    expect(classifyFacebookState(signals({ url: 'https://www.facebook.com/checkpoint/1/', textSample: "You're temporarily blocked" }), NOW).state).toBe('RESTRICTED');
    expect(classifyFacebookState(signals({ hasCaptcha: true }), NOW).state).toBe('CAPTCHA');
    expect(classifyFacebookState(signals({ url: 'https://www.facebook.com/two_step_verification/two_factor/' }), NOW).state).toBe('TWO_FACTOR');
    expect(classifyFacebookState(signals({ hasFeed: false, textSample: 'Enter the code from your authentication app' }), NOW).state).toBe('TWO_FACTOR');
    expect(classifyFacebookState(signals({ textSample: "you can't use this feature right now" }), NOW).state).toBe('RESTRICTED');
    for (const s of [signals({ url: 'https://www.facebook.com/checkpoint/1/' }), signals({ hasCaptcha: true }), signals({ url: 'https://www.facebook.com/two_step_verification/' }), signals({ textSample: "you're temporarily blocked" })]) {
      expect(classifyFacebookState(s, NOW).isAuthenticated).toBe(false);
    }
  });

  it('challenge words inside a group post do not trip the 2FA/CAPTCHA detection while a feed is shown', () => {
    expect(classifyFacebookState(signals({ textSample: 'enter the code at checkout for 10% off! security check done' }), NOW).state).toBe('CONNECTED');
  });

  it('a non-Facebook page is UNKNOWN; query strings never reach the stored URL', () => {
    expect(classifyFacebookState(signals({ url: 'https://evil.example/facebook.com' }), NOW).state).toBe('UNKNOWN');
    expect(classifyFacebookState(signals({ url: 'https://www.facebook.com/groups/x/?token=secret' }), NOW).currentUrl).toBe('https://www.facebook.com/groups/x/');
    expect(isFacebookHost('http://www.facebook.com/')).toBe(false);
    expect(isFacebookHost('https://m.facebook.com/')).toBe(true);
  });
});

describe('Facebook group links', () => {
  it('accepts group links and ids; refuses pages, other hosts and non-group paths', () => {
    expect(parseFacebookGroupInput('https://www.facebook.com/groups/dubairentals/?ref=share')).toBe('dubairentals');
    expect(parseFacebookGroupInput('m.facebook.com/groups/123456789012345')).toBe('123456789012345');
    expect(parseFacebookGroupInput('https://web.facebook.com/groups/abu.dhabi.homes/posts/1/')).toBe('abu.dhabi.homes');
    expect(parseFacebookGroupInput('dubairentals')).toBe('dubairentals');
    expect(parseFacebookGroupInput('https://www.facebook.com/dubairentals')).toBeNull();
    expect(parseFacebookGroupInput('https://evil.example/groups/x')).toBeNull();
    expect(parseFacebookGroupInput('https://www.facebook.com/groups/feed/')).toBeNull();
    expect(parseFacebookGroupInput('javascript:alert(1)')).toBeNull();
    expect(parseFacebookGroupInput('   ')).toBeNull();
  });

  it('the feed URL is always built from a validated id (newest posts first)', () => {
    expect(groupFeedUrl('dubairentals')).toBe('https://www.facebook.com/groups/dubairentals/?sorting_setting=CHRONOLOGICAL');
    expect(() => groupFeedUrl('../../settings')).toThrow();
  });

  it('a group page is readable only when a feed is rendered', () => {
    expect(classifyGroupPage({ hasFeed: true, textSample: '' }).outcome).toBe('OK');
    expect(classifyGroupPage({ hasFeed: false, textSample: 'Private group · Join group · Only members can see who is in the group' }).outcome).toBe('NOT_ACCESSIBLE');
    expect(classifyGroupPage({ hasFeed: false, textSample: "This content isn't available right now" }).outcome).toBe('NOT_ACCESSIBLE');
    expect(classifyGroupPage({ hasFeed: false, textSample: 'something new and unexpected' }).outcome).toBe('LAYOUT_UNRECOGNIZED');
  });
});

describe('post time labels (business timezone; unknown stays unknown)', () => {
  it('relative and absolute labels', () => {
    expect(parseFacebookTime('Just now', NOW, TZ)).toBe(NOW.toISOString());
    expect(parseFacebookTime('2h', NOW, TZ)).toBe('2026-10-26T06:00:00.000Z');
    expect(parseFacebookTime('45 mins', NOW, TZ)).toBe('2026-10-26T07:15:00.000Z');
    expect(parseFacebookTime('3d', NOW, TZ)).toBe('2026-10-23T08:00:00.000Z');
    expect(parseFacebookTime('1w', NOW, TZ)).toBe('2026-10-19T08:00:00.000Z');
    expect(parseFacebookTime('Yesterday at 9:15 PM', NOW, TZ)).toBe('2026-10-25T17:15:00.000Z');
    expect(parseFacebookTime('October 24 at 3:15 PM', NOW, TZ)).toBe('2026-10-24T11:15:00.000Z');
    expect(parseFacebookTime('24 October 2025', NOW, TZ)).toBe('2025-10-24T08:00:00.000Z');
    expect(parseFacebookTime('December 30', NOW, TZ)).toBe('2025-12-30T08:00:00.000Z'); // no year + future => last year
  });

  it('anything unrecognized is null, never guessed', () => {
    for (const s of [null, '', 'Sponsored', 'Sunday 12', 'Smarch 4', '3 parsecs']) expect(parseFacebookTime(s, NOW, TZ)).toBeNull();
  });
});

describe('post normalization', () => {
  it('post ids come only from Facebook permalinks on facebook.com', () => {
    expect(postIdFromLinks(['/groups/dubairentals/posts/1234567890123/?__cft__[0]=x'])).toBe('1234567890123');
    expect(postIdFromLinks(['https://www.facebook.com/groups/x/permalink/987654321/'])).toBe('987654321');
    expect(postIdFromLinks(['https://www.facebook.com/permalink.php?story_fbid=pfbid02abcDEF1234567890xyz&id=1'])).toBe('pfbid02abcDEF1234567890xyz');
    expect(postIdFromLinks(['https://evil.example/groups/x/posts/123456/'])).toBeNull();
    expect(postIdFromLinks(['/groups/x/posts/not-an-id/'])).toBeNull();
  });

  it('removes "See more" controls and non-breaking spaces', () => {
    expect(cleanPostText('Looking for a 2BR\u00a0in JVC\nSee more')).toBe('Looking for a 2BR in JVC');
    expect(cleanPostText('Need a studio in Deira… See more')).toBe('Need a studio in Deira');
  });

  it('an article becomes a stored post with a canonical URL, a stable id and a parsed date', () => {
    const p = normalizeFacebookArticle(article('Looking for a 2BR apartment to rent in JVC, budget AED 90k', '1234567890123', '2h'), 'dubairentals', { now: NOW, timeZone: TZ })!;
    expect(p).toMatchObject({ platform: 'facebook', externalId: 'fbg:dubairentals:1234567890123', url: 'https://www.facebook.com/groups/dubairentals/posts/1234567890123/', postedAt: '2026-10-26T06:00:00.000Z' });
    const a = normalizeFacebookArticle(article('Same text without a permalink, looking for a villa'), 'g1', { now: NOW, timeZone: TZ })!;
    const b = normalizeFacebookArticle(article('same text   without a permalink, LOOKING for a villa'), 'g1', { now: NOW, timeZone: TZ })!;
    expect(a.externalId).toMatch(/^fbg:g1:h:[0-9a-f]{32}$/);
    expect(a.externalId).toBe(b.externalId);
    expect(a.url).toBeNull();
    expect(normalizeFacebookArticle(article('Thanks!'), 'g1', { now: NOW, timeZone: TZ })).toBeNull();
  });
});

describe('research scope', () => {
  const scope = (over: Partial<ResearchScope> = {}): ResearchScope => ({ keywords: [], locations: [], categories: [], lookbackDays: 7, ...over });
  const post = (body: string, postedAt: string | null = NOW.toISOString()): NormalizedPost => ({ platform: 'facebook', externalId: 'x', url: null, author: null, title: null, body, postedAt });

  it('stores only recent, keyword-matching posts with a property or business signal', () => {
    expect(postInScope(post('Looking for a 1BR apartment to rent in Dubai'), scope(), NOW).inScope).toBe(true);
    expect(postInScope(post('Looking for a 1BR apartment to rent', '2026-10-01T00:00:00.000Z'), scope(), NOW).reason).toBe('TOO_OLD');
    expect(postInScope(post('Looking for a 1BR apartment to rent', null), scope(), NOW).inScope).toBe(true); // date not shown: kept
    expect(postInScope(post('Looking for a 1BR apartment to rent'), scope({ keywords: ['villa'] }), NOW).reason).toBe('NO_KEYWORD');
    expect(postInScope(post('Happy birthday to our admin!'), scope(), NOW).reason).toBe('NO_SIGNAL');
    expect(matchesKeywords('Now OPEN in JLT', ['now open'])).toBe(true);
  });

  it('maps leads to the operator categories', () => {
    expect(propertyCategoriesOf({ category: 'PROPERTY_RENTER', intent: 'RENT', propertyType: 'apartment' })).toEqual(['apartment_rent']);
    expect(propertyCategoriesOf({ category: 'PROPERTY_BUYER', intent: 'BUY', propertyType: 'villa' })).toEqual(['villa']);
    expect(propertyCategoriesOf({ category: 'COMMERCIAL_PROPERTY_SEEKER', intent: 'RENT', propertyType: 'office' })).toEqual(['office']);
    expect(propertyCategoriesOf({ category: 'COMMERCIAL_PROPERTY_SEEKER', intent: 'RENT', propertyType: 'warehouse' })).toEqual(['commercial', 'office']);
    expect(businessCategoriesOf({ category: 'cafe', status: 'NEWLY_OPENED' })).toEqual(['cafe']);
    expect(businessCategoriesOf({ category: 'salon', status: 'NEW_BRANCH' })).toEqual(['salon', 'new_branch']);
  });

  it('locations filter stated locations only; leads without a location are kept', () => {
    expect(locationMatches('Dubai', 'JVC', ['dubai'])).toBe(true);
    expect(locationMatches('Abu Dhabi', null, ['Dubai'])).toBe(false);
    expect(locationMatches(null, null, ['Dubai'])).toBe(true);
    const p = { category: 'PROPERTY_RENTER', intent: 'RENT', propertyType: 'apartment', city: 'Abu Dhabi', area: null } as PropertyFinding;
    expect(propertyLeadInScope(p, scope({ categories: ['apartment_rent'], locations: ['Abu Dhabi'] }))).toBe(true);
    expect(propertyLeadInScope(p, scope({ categories: ['villa'] }))).toBe(false);
    expect(propertyLeadInScope(p, scope({ locations: ['Sharjah'] }))).toBe(false);
    const b = { category: 'gym', status: 'NEWLY_OPENED', city: 'Dubai', area: null } as BusinessFinding;
    expect(businessLeadInScope(b, scope({ categories: ['gym'] }))).toBe(true);
    expect(businessLeadInScope(b, scope({ categories: ['spa', 'cafe'] }))).toBe(false);
  });

  it("the operator's instructions reach the AI as relevance context only", () => {
    const p = post('Looking for a villa in Dubai Hills');
    const withFocus = buildLeadPrompt(p, 'Families renting villas in Dubai');
    expect(withFocus).toContain('OPERATOR RESEARCH FOCUS (use only to judge relevance; never copy facts from it)');
    expect(withFocus).toContain('Families renting villas in Dubai');
    expect(withFocus.indexOf('Families renting')).toBeLessThan(withFocus.indexOf('Looking for a villa'));
    expect(buildLeadPrompt(p)).not.toContain('OPERATOR RESEARCH FOCUS');
  });
});
