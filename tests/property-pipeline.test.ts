import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/outreach-harness';
import { FakeSocialProvider, ok, rdPost } from './helpers/fake-social';
import { interpretResearchPrompt } from '../src/core/research/research-plan';
import { redditQueriesFor } from '../src/core/research/source-discovery';

/**
 * Zero property leads (AR-1, 2026-10-27): no property-demand post was ever
 * stored - Facebook was not examined, Instagram read only restaurant hashtags
 * and Reddit's property query was a handful of exact phrases that left out
 * villas-for-rent, offices and commercial space. These tests pin the search
 * coverage and walk property posts through the whole pipeline (collection ->
 * classification -> location / date filter -> lead) on scripted providers.
 */

const NOW = '2026-10-26T08:00:00.000Z';
const CLIENT_PROMPT =
  'Find UAE people actively looking to buy or rent apartments, villas, offices, or commercial property. Also find restaurants, cafés, spas, salons, clinics, gyms and retail businesses announcing new openings or branches. Focus on Dubai, Abu Dhabi and Sharjah. Use recent posts, show evidence and source links, and avoid advertisements from property agents.';

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

describe('property search coverage', () => {
  it("the client's prompt searches Reddit for every requested property type, buying and renting", () => {
    const plan = interpretResearchPrompt(CLIENT_PROMPT);
    const property = redditQueriesFor(plan).find((q) => q.label === 'property requests')!.query;
    for (const phrase of ['looking for apartment', 'looking for a flat', 'buying apartment', 'looking for villa', 'villa rent', 'looking for office', 'commercial property']) expect(property).toContain(`"${phrase}"`);
    // Openings keep their own query: property phrases do not crowd them out.
    expect(redditQueriesFor(plan).find((q) => q.label === 'new businesses')!.query).toMatch(/"new restaurant"/);
  });

  it('a property-only prompt still searches each requested type', () => {
    const plan = interpretResearchPrompt('people looking for offices or shops to rent in Sharjah');
    const property = redditQueriesFor(plan).find((q) => q.label === 'property requests')!.query;
    expect(property).toContain('"looking for office"');
    expect(property).toMatch(/"commercial property"|"shop space"/);
    expect(plan.locations).toEqual(['Sharjah']);
  });
});

describe('property posts through the pipeline', () => {
  it('seekers become leads with category, emirate, link, time and evidence; adverts, other countries and old posts do not', async () => {
    h = createHarness({ groqKey: null, nowIso: NOW });
    const rd = h.ctx.redditProvider as FakeSocialProvider;
    rd.signIn();
    await h.ctx.social.reddit.session.openLogin();
    const run = h.ctx.aiResearch.createRun(`${CLIENT_PROMPT} Only on reddit.`);
    expect(run.plan.platforms).toEqual(['reddit']);
    const posts = [
      rdPost('Looking for a 1BR apartment to rent in Dubai Marina', 'Budget AED 85k per year, moving in December. Any leads appreciated.', 'rent1', '2026-10-25T09:15:00.000Z'),
      rdPost('Looking to buy a villa in Abu Dhabi', 'We want to buy a 4 bedroom villa on Yas Island, budget around AED 4M. Recommendations?', 'buy1', '2026-10-24T18:30:00.000Z', 'abudhabi'),
      rdPost('Looking for office space in Sharjah', 'Small company looking for an office to rent in Sharjah, around 50 sqm.', 'office1', '2026-10-25T07:00:00.000Z', 'sharjah'),
      rdPost('2BR apartment for rent in JLT - call now', 'Spacious 2BR available for rent, AED 110k, 4 cheques. Contact our agent on WhatsApp. RERA licensed brokerage.', 'ad1', '2026-10-25T08:00:00.000Z'),
      rdPost('Looking for a flat to rent in London', 'Moving to London next month, looking for a 1 bed flat in Zone 2.', 'uk1', '2026-10-25T08:30:00.000Z'),
      rdPost('Looking for an apartment to rent in Dubai', 'Old request from last month.', 'old1', '2026-09-01T10:00:00.000Z')
    ];
    // Each community's search returns the posts posted there.
    for (const s of run.sources.filter((x) => x.selected)) rd.sources.set(FakeSocialProvider.key({ target: s.target, query: s.query }), ok(posts.filter((p) => p.url!.includes(`/r/${s.target}/`))));
    await h.ctx.aiResearch.start(run.id);
    await h.ctx.aiResearch.waitForIdle();
    const done = h.ctx.aiResearch.get(run.id);
    expect(done.status).toBe('completed');

    const leads = h.ctx.discovery.listPropertyLeads({}).items;
    const byUrl = new Map(leads.map((l) => [l.sourceUrl, l]));
    const renter = byUrl.get('https://www.reddit.com/r/dubai/comments/rent1/x/');
    const buyer = byUrl.get('https://www.reddit.com/r/abudhabi/comments/buy1/x/');
    const office = byUrl.get('https://www.reddit.com/r/sharjah/comments/office1/x/');
    expect(renter).toMatchObject({ category: 'PROPERTY_RENTER', intent: 'RENT', city: 'Dubai', postedAt: '2026-10-25T09:15:00.000Z', researchRunCode: done.code });
    expect(buyer).toMatchObject({ category: 'PROPERTY_BUYER', intent: 'BUY', city: 'Abu Dhabi', postedAt: '2026-10-24T18:30:00.000Z' });
    expect(office).toMatchObject({ category: 'COMMERCIAL_PROPERTY_SEEKER', city: 'Sharjah' });
    for (const l of [renter!, buyer!, office!]) {
      expect(l.evidence).toBeTruthy();
      expect(`${l.postText ?? ''}`.toLowerCase()).toContain(l.evidence!.toLowerCase().slice(0, 20)); // quoted from the post (title included)
      expect(l.verification).toBe('RULES_ONLY'); // no AI in this test: never shown as verified
    }
    // Not demand: the agent's advert, the London request and the post outside the 7-day window.
    for (const id of ['ad1', 'uk1', 'old1']) expect(leads.some((l) => l.sourceUrl?.includes(`/comments/${id}/`))).toBe(false);
    expect(leads).toHaveLength(3);

    // The diagnostics account for every post: examined -> in range -> relevant -> leads.
    const d = done.diagnostics.find((x) => x.platform === 'reddit')!;
    expect(d.propertyLeads).toBe(3);
    expect(d.relevantPosts).toBeGreaterThanOrEqual(3);
    expect(d.rejectedNotUae + d.rejectedCategory + d.rejectedNoSignal).toBeGreaterThanOrEqual(2);
  });
});
