import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/outreach-harness';
import { areasIn, citiesIn, groundCity } from '../src/core/discovery/uae-geo';
import { classifyOpeningByRules, classifyPropertyByRules, postSignals, uaeSignal } from '../src/core/discovery/text-signals';
import { businessNameKey, classifyPost, type NormalizedPost } from '../src/core/discovery/lead-classifier';
import * as sources from '../src/core/discovery/sources';
import { canonicalUrl, contentHash, normalizeImport, parseImportCsv } from '../src/core/discovery/sources';
import { FakeSocialProvider, ok, rdPost } from './helpers/fake-social';
import type { SecretCipher } from '../src/core/secrets/secret-store';
import { ConflictError } from '../src/core/errors';

/**
 * Social lead discovery on SYNTHETIC fixtures. No Reddit, Facebook,
 * Instagram or Groq endpoint is ever contacted: the social platforms are
 * scripted browser providers and Groq is a fake.
 */

const NOW = new Date('2026-10-26T08:00:00.000Z');
const daysAgoIso = (n: number): string => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const post = (body: string, extra: Partial<NormalizedPost> = {}): NormalizedPost => ({ platform: 'reddit', externalId: `t3_${Math.random().toString(36).slice(2)}`, url: 'https://www.reddit.com/r/dubai/comments/x/y/', author: 'u/someone', title: null, body, postedAt: NOW.toISOString(), ...extra });

/** Reversible stand-in for Windows DPAPI. */
const fakeCipher: SecretCipher = { isAvailable: () => true, encrypt: (p) => Buffer.from(`enc:${p}`).toString('base64'), decrypt: (c) => Buffer.from(c, 'base64').toString().replace(/^enc:/, '') };

// ---------------------------------------------------------------------------

describe('UAE grounding and text signals', () => {
  it('finds cities and areas only when the post names them', () => {
    expect(citiesIn('Looking for a 2BR in JLT, Dubai')).toEqual(['Dubai']);
    expect(areasIn('Looking for a 2BR in JLT, Dubai').map((a) => a.area)).toEqual(['JLT']);
    expect(groundCity('Dubai', 'Looking for a flat in JLT')).toBe('Dubai'); // implied by a named Dubai area
    expect(groundCity('Dubai', 'Looking for a flat near the beach')).toBeNull(); // never guessed
    expect(groundCity('Paris', 'Looking for a flat in Dubai')).toBeNull();
  });

  it('a generic word ("marina", "downtown") alone is not a UAE signal; a city or the country is', () => {
    expect(uaeSignal('Looking for an apartment near the marina in San Diego')).toBe(false);
    expect(uaeSignal('Looking for an apartment in Dubai Marina')).toBe(true);
    expect(uaeSignal('Best cafe in the UAE?')).toBe(true);
    expect(postSignals('Lovely weather in Dubai today').property).toBe(false);
  });

  it('rules: first-person demand vs listings vs brokers vs discussion', () => {
    expect(classifyPropertyByRules('Hi all, looking for a 2BR apartment to rent in JVC, budget AED 90k').category).toBe('PROPERTY_RENTER');
    expect(classifyPropertyByRules('We want to buy a villa in Arabian Ranches, cash buyer').category).toBe('PROPERTY_BUYER');
    expect(classifyPropertyByRules('I need an office space in Business Bay for 5 people').category).toBe('COMMERCIAL_PROPERTY_SEEKER');
    expect(classifyPropertyByRules('Spacious 1BR apartment for rent in Marina, available now. Call or WhatsApp 050...').category).toBe('PROPERTY_ADVERTISEMENT');
    expect(classifyPropertyByRules('Looking for tenants for my 2BR flat in JLT, 4 cheques').category).toBe('PROPERTY_ADVERTISEMENT');
    expect(classifyPropertyByRules('I am a real estate agent with listings in Downtown, DM me').category).toBe('AGENT_PROMOTION');
    expect(classifyPropertyByRules('Are apartment prices in Dubai going up this year?').category).toBe('GENERAL_DISCUSSION');
    expect(classifyPropertyByRules('Great brunch spots this weekend?').category).toBe('IRRELEVANT');
  });

  it('rules: openings need literal evidence; a business without it is established or unverified', () => {
    expect(classifyOpeningByRules('Grand opening of Bloom Cafe in Al Barsha this Friday!').status).toBe('NEWLY_OPENED');
    expect(classifyOpeningByRules('Our new restaurant is coming soon to JLT').status).toBe('COMING_SOON');
    expect(classifyOpeningByRules('Our second branch salon is now open in Jumeirah').status).toBe('NEW_BRANCH');
    expect(classifyOpeningByRules('Best salon in Dubai for balayage, book today').status).toBe('ESTABLISHED_BUSINESS');
    expect(classifyOpeningByRules('Stay tuned for our opening').status).toBe('POSSIBLE_OPENING_UNVERIFIED');
  });
});

describe('AI classification is grounded in the post (fake Groq)', () => {
  let h: Harness;
  beforeEach(() => {
    h = createHarness({ nowIso: NOW.toISOString() });
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('invented fields are dropped: city/budget/bedrooms not in the post never survive; evidence must be a quote', async () => {
    h.groq.queue.push({
      domain: 'REAL_ESTATE',
      property: { category: 'PROPERTY_RENTER', intent: 'RENT', propertyType: 'apartment', city: 'Abu Dhabi', area: 'Yas Island', budget: 'AED 120,000', bedrooms: '3', moveIn: 'January', evidenceQuote: 'I really need a home fast', relevance: 90, confidence: 0.9 },
      business: null
    });
    const c = await classifyPost(post('Hi all, looking for an apartment to rent in Dubai, ideally near the metro. Any tips?'), { groq: h.ctx.groq, now: NOW });
    expect(c.method).toBe('AI');
    const p = c.property!;
    expect(p.category).toBe('PROPERTY_RENTER');
    expect(p.city).toBe('Dubai'); // the post's city, not the invented one
    expect(p.area).toBeNull();
    expect(p.budget).toBeNull();
    expect(p.bedrooms).toBeNull();
    expect(p.moveIn).toBeNull();
    expect(p.evidence).toMatch(/looking for an apartment/); // the invented "quote" was replaced by a real one
    expect(p.verification).toBe('EVIDENCED');
  });

  it('a listing the model calls "demand" is overruled to an advertisement (false positive)', async () => {
    h.groq.queue.push({ domain: 'REAL_ESTATE', property: { category: 'PROPERTY_BUYER', intent: 'BUY', evidenceQuote: null, relevance: 80, confidence: 0.7 }, business: null });
    const c = await classifyPost(post('Brand new 2BR villa for sale in Dubai Hills, payment plan available. Call now!'), { groq: h.ctx.groq, now: NOW });
    expect(c.property!.category).toBe('PROPERTY_ADVERTISEMENT');
    expect(c.property!.score).toBe(0);
  });

  it('ambiguous demand without first-person language is kept only as NEEDS_REVIEW with a capped score', async () => {
    h.groq.queue.push({ domain: 'REAL_ESTATE', property: { category: 'PROPERTY_RENTER', intent: 'RENT', evidenceQuote: null, relevance: 95, confidence: 0.6 }, business: null });
    const c = await classifyPost(post('Rent for studios in Dubai seems crazy this year'), { groq: h.ctx.groq, now: NOW });
    expect(c.property!.verification).toBe('NEEDS_REVIEW');
    expect(c.property!.score).toBeLessThanOrEqual(50);
  });

  it('"newly opened" without opening evidence is downgraded; the business name must be in the post', async () => {
    h.groq.queue.push({ domain: 'BUSINESS_OPENING', property: null, business: { status: 'NEWLY_OPENED', businessName: 'Golden Spoon Bistro', category: 'restaurant', city: 'Dubai', evidenceQuote: null, relevance: 90, confidence: 0.9 } });
    const c = await classifyPost(post('Tried the new menu at Sakura Kitchen in JLT, Dubai. Amazing ramen.'), { groq: h.ctx.groq, now: NOW });
    expect(c.business!.status).toBe('POSSIBLE_OPENING_UNVERIFIED');
    expect(c.business!.businessName).not.toBe('Golden Spoon Bistro');
    expect(c.business!.score).toBeLessThanOrEqual(50);
  });

  it('an evidenced opening keeps its status, links only if literally present', async () => {
    h.groq.queue.push({ domain: 'BUSINESS_OPENING', property: null, business: { status: 'COMING_SOON', businessName: 'Bloom Cafe', category: 'cafe', city: 'Dubai', area: 'Al Barsha', openingDate: '15 November', website: 'https://bloomcafe.ae', socialProfile: 'https://instagram.com/made.up', evidenceQuote: 'Bloom Cafe opening soon in Al Barsha', relevance: 85, confidence: 0.9 } });
    const c = await classifyPost(post('Bloom Cafe opening soon in Al Barsha, Dubai on 15 November! Details at https://bloomcafe.ae'), { groq: h.ctx.groq, now: NOW });
    const b = c.business!;
    expect(b).toMatchObject({ status: 'COMING_SOON', businessName: 'Bloom Cafe', city: 'Dubai', area: 'Al Barsha', openingDate: '15 November', website: 'https://bloomcafe.ae', socialProfile: null, verification: 'EVIDENCED' });
    expect(b.score).toBeGreaterThanOrEqual(75);
  });

  it('posts without a UAE or lead signal never reach the model', async () => {
    const before = h.groq.calls.length;
    expect((await classifyPost(post('Looking for an apartment in Lisbon'), { groq: h.ctx.groq, now: NOW })).label).toBe('NOT_UAE');
    expect((await classifyPost(post('Sunset at Dubai Marina tonight'), { groq: h.ctx.groq, now: NOW })).label).toBe('NO_SIGNAL');
    expect(h.groq.calls.length).toBe(before);
  });

  it('without an AI key the rules classify (RULES_ONLY, capped score) - never a fabricated AI result', async () => {
    const noAi = createHarness({ groqKey: null, nowIso: NOW.toISOString() });
    try {
      const c = await classifyPost(post('Looking for a 2BR apartment to rent in JLT, Dubai, budget AED 95k, moving in December'), { groq: noAi.ctx.groq, now: NOW });
      expect(c.method).toBe('RULES');
      expect(c.property).toMatchObject({ category: 'PROPERTY_RENTER', city: 'Dubai', area: 'JLT', budget: 'AED 95k', bedrooms: '2 BR', verification: 'RULES_ONLY' });
      expect(c.property!.score).toBeLessThanOrEqual(70);
    } finally {
      await noAi.cleanup();
    }
  });

  it('business-name keys collapse spelling variants of the same business in the same city', () => {
    expect(businessNameKey('Café Bloom', 'Dubai')).toBe(businessNameKey('cafe bloom', 'Dubai'));
    expect(businessNameKey('Café Bloom', 'Dubai')).not.toBe(businessNameKey('Café Bloom', 'Sharjah'));
  });
});

// ---------------------------------------------------------------------------

describe('no social API is used (client requirement: browser sessions only)', () => {
  it('the discovery sources module has no Reddit / Meta API client and makes no HTTP request', () => {
    const names = Object.keys(sources);
    expect(names.some((n) => /reddit|meta|graph|fetch/i.test(n))).toBe(false);
    expect(names.sort()).toEqual(['canonicalUrl', 'contentHash', 'normalizeImport', 'parseImportCsv']);
  });
});

describe('manual / CSV import validation', () => {
  it('keeps valid items, reports invalid ones with the reason, canonicalizes URLs', () => {
    const r = normalizeImport([
      { platform: 'facebook', url: 'https://m.facebook.com/groups/x/posts/1?fbclid=abc&utm_source=y', text: 'Looking for a studio in Deira, Dubai for rent' },
      { platform: 'instagram', url: 'javascript:alert(1)', text: 'A long enough post body here' },
      { platform: 'manual', url: null, text: 'short' },
      { platform: 'reddit', url: null, text: 'Need office space in DIFC for 3 people', postedAt: 'not a date' }
    ]);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0].url).toBe('https://www.facebook.com/groups/x/posts/1');
    expect(r.invalid).toBe(3);
    expect(r.problems.join(' ')).toMatch(/http\(s\)/);
  });

  it('CSV: header-mapped, quoted multi-line text, unknown platform -> manual', () => {
    const { items } = parseImportCsv('text,url,platform,date\n"Looking for a 1BR in JVC, Dubai\nbudget 70k",https://www.reddit.com/r/dubai/comments/a/b/,reddit,2026-10-20\nGrand opening of Nori Sushi in JLT,,tiktok,\n');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ platform: 'reddit', postedAt: '2026-10-20' });
    expect(items[0].text).toContain('\nbudget 70k');
    expect(items[1].platform).toBe('manual');
    expect(parseImportCsv('foo,bar\n1,2').problems[0]).toMatch(/"text" column/);
  });

  it('content hash and canonical URL', () => {
    expect(contentHash('Looking for a 2BR!!  https://x.y/z')).toBe(contentHash('looking for a 2br'));
    expect(canonicalUrl('ftp://x')).toBeNull();
  });
});

// ---------------------------------------------------------------------------

describe('discovery end to end (scripted browser research, fake Groq, temporary database)', () => {
  let h: Harness;
  let reddit: FakeSocialProvider;
  beforeEach(() => {
    h = createHarness({ nowIso: NOW.toISOString(), extra: { secretCipher: fakeCipher } });
    reddit = h.ctx.redditProvider as FakeSocialProvider;
  });
  afterEach(async () => {
    await h.cleanup();
  });

  const renterPost = rdPost('Looking for a 2BR apartment to rent in JLT, Dubai', 'Budget AED 95k, moving in December. Family of four.', 'r1', daysAgoIso(1));
  const openingPost = rdPost('Bloom Cafe opening soon in Al Barsha, Dubai', 'Opening on 15 November, see https://bloomcafe.ae', 'r2', daysAgoIso(1));
  const listingPost = rdPost('2BR for rent in Marina Dubai', 'Available now, call or whatsapp 050 000 0000, no commission', 'r3', daysAgoIso(1));
  const noisePost = rdPost('Best beach in Dubai?', 'Weekend plans', 'r4', daysAgoIso(1));

  /** Keep only the first suggested subreddit enabled and script what the Reddit window shows for it. */
  function onlyFirstSubreddit(posts: typeof renterPost[]): void {
    const first = h.ctx.discovery.listSources().find((x) => x.kind === 'reddit_subreddit')!;
    for (const s of h.ctx.discovery.listSources()) if (s.kind !== 'manual_import' && s.id !== first.id) h.ctx.discovery.updateSource(s.id, { enabled: false });
    reddit.sources.set(FakeSocialProvider.key(first), ok(posts));
  }

  it('seeds suggested sources once; a supervised Reddit run reads them in the browser, classifies with AI, stores de-duplicated leads', async () => {
    expect(h.ctx.discovery.listSources().filter((x) => x.kind === 'reddit_subreddit').length).toBeGreaterThan(1);
    onlyFirstSubreddit([renterPost, openingPost, listingPost, noisePost]);
    h.groq.queue.push(
      { domain: 'REAL_ESTATE', property: { category: 'PROPERTY_RENTER', intent: 'RENT', propertyType: 'apartment', city: 'Dubai', area: 'JLT', budget: 'AED 95k', bedrooms: '2BR', moveIn: 'moving in December', evidenceQuote: 'Looking for a 2BR apartment to rent in JLT, Dubai', relevance: 85, confidence: 0.9 }, business: null },
      { domain: 'BUSINESS_OPENING', property: null, business: { status: 'COMING_SOON', businessName: 'Bloom Cafe', category: 'cafe', city: 'Dubai', area: 'Al Barsha', openingDate: '15 November', website: 'https://bloomcafe.ae', evidenceQuote: 'Bloom Cafe opening soon in Al Barsha', relevance: 85, confidence: 0.9 } },
      { domain: 'REAL_ESTATE', property: { category: 'PROPERTY_ADVERTISEMENT', intent: 'RENT', relevance: 10, confidence: 0.9 }, business: null }
    );
    reddit.signIn();
    await h.ctx.redditResearch.start();
    await h.ctx.redditResearch.waitForIdle();

    const job = h.ctx.discovery.listJobs({ limit: 1 })[0];
    expect(job).toMatchObject({ status: 'completed', retrieved: 3, newPosts: 3, propertyLeads: 1, businessLeads: 1 }); // the beach question is never stored
    expect(job.sourceResults[0]).toMatchObject({ platform: 'reddit', health: 'OK', retrieved: 3, qualified: 2 });
    const re = h.ctx.discovery.listPropertyLeads().items;
    expect(re).toHaveLength(1);
    expect(re[0]).toMatchObject({ platform: 'reddit', category: 'PROPERTY_RENTER', city: 'Dubai', area: 'JLT', budget: 'AED 95k', bedrooms: '2 BR', sourceUrl: 'https://www.reddit.com/r/dubai/comments/r1/x/', verification: 'EVIDENCED', highPriority: true });
    const nb = h.ctx.discovery.listBusinessLeads().items;
    expect(nb[0]).toMatchObject({ platform: 'reddit', businessName: 'Bloom Cafe', openingStatus: 'COMING_SOON', city: 'Dubai', website: 'https://bloomcafe.ae' });
    expect(h.groq.calls.length).toBe(3); // the noise post never reached the model

    // The same posts again: de-duplicated by Reddit's own post id, no new leads.
    await h.ctx.redditResearch.start();
    await h.ctx.redditResearch.waitForIdle();
    expect(h.ctx.discovery.listJobs({ limit: 1 })[0]).toMatchObject({ newPosts: 0, propertyLeads: 0, businessLeads: 0 });
    expect(h.ctx.discovery.listPropertyLeads().items).toHaveLength(1);
  });

  /** Import tests use the deterministic rules path (no AI key), so every result is reproducible. */
  async function rulesHarness(): Promise<Harness> {
    await h.cleanup();
    h = createHarness({ groqKey: null, nowIso: NOW.toISOString(), extra: { secretCipher: fakeCipher } });
    return h;
  }

  it('a cross-posted duplicate (same text, other id) is one lead with two mentions; the same business twice is one lead upgraded', async () => {
    await rulesHarness();
    const summary = await h.ctx.discovery.importPosts([
      { platform: 'facebook', url: 'https://www.facebook.com/groups/a/posts/1', text: 'Looking for a 1BR apartment to rent in JVC, Dubai, budget AED 70k' },
      { platform: 'instagram', url: 'https://www.instagram.com/p/zz/', text: 'looking for a 1BR apartment to rent in JVC Dubai budget AED 70k!!' },
      { platform: 'manual', url: null, text: 'Velvet Spa coming soon to JVC, Dubai' },
      { platform: 'manual', url: null, text: 'Velvet Spa is now open in JVC, Dubai! Book your first massage.' }
    ]);
    expect(summary).toMatchObject({ received: 4, imported: 3, duplicates: 1, invalid: 0 });
    const re = h.ctx.discovery.listPropertyLeads().items;
    expect(re).toHaveLength(1);
    expect(re[0].mentions).toBe(2);
    const nb = h.ctx.discovery.listBusinessLeads().items;
    expect(nb).toHaveLength(1);
    expect(nb[0]).toMatchObject({ businessName: 'Velvet Spa', openingStatus: 'NEWLY_OPENED', mentions: 2 });
  });

  it('API credentials saved before the browser switch are kept (encrypted) but never used; the daily job reads no platform', async () => {
    h.ctx.secrets.set('redditClientId', 'cid');
    h.ctx.secrets.set('redditClientSecret', 'csecret');
    reddit.signIn();
    const job = await h.ctx.discovery.runJob('manual');
    expect(job).toMatchObject({ status: 'completed', retrieved: 0, newPosts: 0 });
    expect(job.sourceResults).toEqual([]);
    expect(reddit.reads).toEqual([]); // nothing is collected without a supervised run
    expect(h.ctx.secrets.get('redditClientId')).toBe('cid'); // preserved, not deleted
    expect(h.ctx.discovery.overview(null).credentials).toEqual({ groq: true });
  });

  it('only one job at a time; a job left running by a crash is closed as interrupted on restart', async () => {
    h.ctx.discoveryRepo.startJob('manual', '2026-10-26', {}, NOW.toISOString());
    await expect(h.ctx.discovery.runJob('manual')).rejects.toBeInstanceOf(ConflictError);
    const ctx = h.restart();
    expect(ctx.discoveryRepo.runningJob()).toBeNull();
    expect(ctx.discovery.listJobs()[0].status).toBe('interrupted');
  });

  it('an AI outage leaves posts unclassified (partial run, never down-graded to rules); the daily job classifies them later', async () => {
    onlyFirstSubreddit([renterPost]);
    reddit.signIn();
    h.groq.queue.push({ status: 503, body: '{"error":{"message":"overloaded"}}' });
    await h.ctx.redditResearch.start();
    await h.ctx.redditResearch.waitForIdle();
    const task = h.ctx.redditResearch.overview().recent[0];
    expect(task.status).toBe('partial');
    expect(h.ctx.discovery.listJobs({ limit: 1 })[0].errors.join(' ')).toMatch(/Classification paused/);
    expect(h.ctx.discoveryRepo.countUnclassified()).toBe(1);
    expect(h.ctx.discovery.listPropertyLeads().items).toHaveLength(0);

    h.groq.queue.push({ domain: 'REAL_ESTATE', property: { category: 'PROPERTY_RENTER', intent: 'RENT', city: 'Dubai', area: 'JLT', evidenceQuote: 'Looking for a 2BR apartment to rent in JLT, Dubai', relevance: 85, confidence: 0.9 }, business: null });
    const daily = await h.ctx.discovery.runJob('manual');
    expect(daily).toMatchObject({ status: 'completed', classified: 1, propertyLeads: 1 });
    expect(h.ctx.discovery.listPropertyLeads().items[0]).toMatchObject({ platform: 'reddit', area: 'JLT' });
  });

  it('daily scheduler: disabled by default, runs once per business day at the configured time, survives restarts', async () => {
    expect(await h.ctx.discoveryScheduler.tick()).toBe('disabled');
    h.ctx.settings.update({ discoveryEnabled: true, discoveryDailyTime: '13:00' }); // 13:00 Dubai = 09:00Z
    expect(await h.ctx.discoveryScheduler.tick()).toBe('not_due');
    h.clock.set('2026-10-26T09:30:00.000Z');
    expect(await h.ctx.discoveryScheduler.tick()).toBe('ran');
    expect(await h.ctx.discoveryScheduler.tick()).toBe('already_ran');
    const ctx = h.restart();
    expect(await ctx.discoveryScheduler.tick()).toBe('already_ran');
    expect(ctx.discovery.listJobs().filter((j) => j.trigger === 'scheduled')).toHaveLength(1);
    expect(ctx.discoveryScheduler.nextRunAt()).toBe('2026-10-27T09:00:00.000Z');
  });

  it('lead status changes persist and filters work (date range, platform, city, category, high priority)', async () => {
    await rulesHarness();
    await h.ctx.discovery.importPosts([
      { platform: 'facebook', url: null, text: 'Looking for a villa to rent in Dubai Hills, Dubai, budget AED 250k' },
      { platform: 'manual', url: null, text: 'We need a 2BR apartment to rent in Al Nahda, Sharjah' }
    ]);
    const all = h.ctx.discovery.listPropertyLeads().items;
    expect(all).toHaveLength(2);
    expect(h.ctx.discovery.listPropertyLeads({ city: 'Sharjah' }).items).toHaveLength(1);
    expect(h.ctx.discovery.listPropertyLeads({ platforms: ['facebook'] }).items).toHaveLength(1);
    expect(h.ctx.discovery.listPropertyLeads({ from: '2026-10-27', to: '2026-10-27' }).items).toHaveLength(0);
    expect(h.ctx.discovery.listPropertyLeads({ from: '2026-10-26', to: '2026-10-26' }).items).toHaveLength(2);
    h.ctx.discovery.setPropertyLeadStatus(all[0].id, 'contacted');
    expect(h.ctx.discovery.listPropertyLeads({ statuses: ['contacted'] }).items.map((l) => l.id)).toEqual([all[0].id]);
  });
});
