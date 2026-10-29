import { describe, expect, it } from 'vitest';
import { categoriesFromPrompt, interpretResearchPrompt, locationsFromPrompt, lookbackFromPrompt, normalizePlan, platformsFromPrompt, PromptInterpretationError, quotedPhrases } from '../src/core/research/research-plan';
import { BUSINESS_CATEGORIES, PROPERTY_CATEGORIES } from '../src/shared/types/research';

const CLIENT_EXAMPLE =
  'Find UAE people actively looking to buy or rent apartments, villas, offices, or commercial property. Also find restaurants, cafés, spas, salons, clinics, gyms and retail businesses announcing new openings or branches. Focus on Dubai, Abu Dhabi and Sharjah. Use recent posts, show evidence and source links, and avoid advertisements from property agents.';

describe('natural-language research prompt -> plan', () => {
  it("the client's example becomes a plan with every property and business category and the three emirates", () => {
    const plan = interpretResearchPrompt(CLIENT_EXAMPLE);
    expect(plan.categories).toEqual(expect.arrayContaining([...PROPERTY_CATEGORIES, ...BUSINESS_CATEGORIES]));
    expect(plan.locations).toEqual(['Dubai', 'Abu Dhabi', 'Sharjah']);
    expect(plan.platforms).toEqual(['facebook', 'instagram', 'reddit']);
    // "recent" names no number: the documented 7-day default is used AND explained.
    expect(plan.lookbackDays).toBe(7);
    expect(plan.notes.join(' ')).toMatch(/last 7 days/);
    expect(plan.notes.join(' ')).toMatch(/listing adverts are never counted/);
    // Search terms cover every location AND both lead kinds early (round-robin), and are capped.
    const firstSix = plan.searchTerms.facebookGroups.slice(0, 6).join(' | ');
    for (const loc of ['Dubai', 'Abu Dhabi', 'Sharjah']) expect(firstSix).toContain(loc);
    expect(firstSix).toMatch(/rent|buyers|villa/);
    expect(firstSix).toMatch(/restaurant|cafe|spa/);
    expect(plan.searchTerms.facebookGroups.length).toBeLessThanOrEqual(16);
    // Reddit phrases search both property requests and openings (AR-1 searched property only).
    expect(plan.searchTerms.redditSearches).toEqual(expect.arrayContaining(['looking for apartment', 'new restaurant']));
    // Instagram hashtags are not all restaurant tags (AR-1 suggested six restaurant tags).
    const firstTags = plan.searchTerms.instagramHashtags.slice(0, 6);
    expect(firstTags.filter((t) => /restaurant/.test(t)).length).toBeLessThanOrEqual(2);
    expect(plan.searchTerms.redditCommunities).toEqual(expect.arrayContaining(['dubai', 'abudhabi', 'sharjah', 'UAE']));
    expect(plan.searchTerms.instagramHashtags.length).toBeGreaterThan(0);
  });

  it('does not invent restrictions the prompt did not ask for', () => {
    const plan = interpretResearchPrompt('Find people looking to rent an apartment');
    expect(plan.categories).toEqual(['apartment_rent']);
    expect(plan.locations).toEqual([]); // no emirate named -> whole UAE, explained
    expect(plan.notes.join(' ')).toMatch(/anywhere in the UAE/);
    expect(plan.requiredPhrases).toEqual([]);
    expect(plan.platforms).toHaveLength(3);
  });

  it('a prompt naming no lead type gets both goals and says so', () => {
    const plan = interpretResearchPrompt('Dubai leads please');
    expect(plan.categories).toEqual(expect.arrayContaining([...PROPERTY_CATEGORIES, ...BUSINESS_CATEGORIES]));
    expect(plan.notes[0]).toMatch(/No specific kind of lead/);
  });

  it('rent vs buy, villas, offices and commercial space are told apart', () => {
    expect(categoriesFromPrompt('people who want to buy a flat')).toEqual(['apartment_buy']);
    expect(categoriesFromPrompt('tenants looking to rent an apartment')).toEqual(['apartment_rent']);
    expect(categoriesFromPrompt('apartments')).toEqual(['apartment_rent', 'apartment_buy']);
    expect(categoriesFromPrompt('villa or townhouse')).toEqual(['villa']);
    expect(categoriesFromPrompt('office space and warehouses')).toEqual(['office', 'commercial']);
    expect(categoriesFromPrompt('real estate demand')).toEqual(PROPERTY_CATEGORIES);
  });

  it('business categories: named kinds, or all of them for "new businesses"', () => {
    expect(categoriesFromPrompt('new cafes and gyms')).toEqual(['cafe', 'gym']);
    expect(categoriesFromPrompt('new businesses opening')).toEqual(BUSINESS_CATEGORIES);
    expect(categoriesFromPrompt('a new branch of a clinic')).toEqual(['clinic', 'new_branch']);
  });

  it('date range words map to a lookback; none -> null (default applied by the plan)', () => {
    expect(lookbackFromPrompt('posts from today')).toBe(1);
    expect(lookbackFromPrompt('in the last 3 days')).toBe(3);
    expect(lookbackFromPrompt('past 2 weeks')).toBe(14);
    expect(lookbackFromPrompt('this month')).toBe(30);
    expect(lookbackFromPrompt('recent posts')).toBeNull();
  });

  it('locations are canonical UAE names found in the text, cities first', () => {
    expect(locationsFromPrompt('Focus on Dubai Marina and sharjah')).toEqual(['Dubai', 'Sharjah', 'Dubai Marina']);
    expect(locationsFromPrompt('anywhere')).toEqual([]);
  });

  it('platforms are only restricted by an explicit "only"', () => {
    expect(platformsFromPrompt('find leads on reddit')).toEqual(['facebook', 'instagram', 'reddit']);
    expect(platformsFromPrompt('only on Reddit and Instagram')).toEqual(['instagram', 'reddit']);
  });

  it('quoted phrases become required phrases and are explained', () => {
    expect(quotedPhrases('posts mentioning "studio apartment" or “JVC”')).toEqual(['studio apartment', 'jvc']);
    const plan = interpretResearchPrompt('apartments "near metro"');
    expect(plan.requiredPhrases).toEqual(['near metro']);
    expect(plan.notes.join(' ')).toMatch(/"near metro"/);
  });

  it('empty and oversized prompts are refused', () => {
    expect(() => interpretResearchPrompt('   ')).toThrow(PromptInterpretationError);
    expect(() => interpretResearchPrompt('x'.repeat(4001))).toThrow(/too long/);
  });

  it('operator-edited plans are clamped and cleaned (the renderer is not trusted)', () => {
    const plan = interpretResearchPrompt(CLIENT_EXAMPLE);
    const edited = normalizePlan({
      ...plan,
      lookbackDays: 999,
      minRelevance: -5,
      maxPostsPerSource: 0,
      categories: ['villa', 'nonsense' as never],
      platforms: ['reddit', 'myspace' as never],
      searchTerms: { ...plan.searchTerms, instagramHashtags: ['#dubai cafe!'], redditCommunities: ['/r/dubai', 'r/abu-dhabi'] }
    });
    expect(edited.lookbackDays).toBe(90);
    expect(edited.minRelevance).toBe(0);
    expect(edited.maxPostsPerSource).toBe(1);
    expect(edited.categories).toEqual(['villa']);
    expect(edited.platforms).toEqual(['reddit']);
    expect(edited.searchTerms.instagramHashtags).toEqual(['dubaicafe']);
    expect(edited.searchTerms.redditCommunities).toEqual(['dubai', 'abudhabi']);
  });
});
