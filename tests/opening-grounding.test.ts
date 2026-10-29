import { describe, expect, it } from 'vitest';
import { businessNameFromText, groundBusiness, type NormalizedPost } from '../src/core/discovery/lead-classifier';
import { classifyOpeningByRules, hasOpeningCue, openingEvidenceIn } from '../src/core/discovery/text-signals';

/**
 * Regressions from the first live AI research run (AR-1, 2026-10-27). The
 * post texts are the real Instagram captions. Two genuine openings were
 * dropped (no business name -> score 0) while a plain promotion was kept as
 * a "possible opening".
 */

const NOW = new Date('2026-10-27T14:00:00Z');
const ig = (body: string, author: string, postedAt = '2026-10-26T04:32:27.000Z'): NormalizedPost => ({ platform: 'instagram', externalId: `ig:${author}`, url: 'https://www.instagram.com/p/AbC123/', author, title: null, body, postedAt });

const KHAZA = "🎉 We’re NOW OPEN at Makani Khalidiya, Abu Dhabi!\nJoin us at Khaza Grill for delicious grills, a beautiful setting, and a warm welcome. Bring your family and friends—we can’t wait to welcome you! 💙\n📍 Makani Khalidiya, Abu Dhabi\n#KhazaGrill #MakaniKhalidiya #NowOpen #AbuDhabiFood #AbuDhabiRestaurants";
const FISHERMAN = "🐟A Taste of Mangalore in Dubai!\nWe recently visited the newly opened @fishermanshub_dubai ,\ncelebrating its 10th branch in the UAE!\nFrom the authentic and delicious flavours of Mangalore to the cool, refreshing, and beautifully designed ambience, this place offers much more than just great food!\n9 Fisherman’s Hub, Dubai\n#STalks #FishermansHubDubai #DubaiRestaurants";
const BEBEK = 'From the heart of Türkiye to the vibrant streets of Dubai 🇹🇷🇦🇪\nEvery dish tells a story, every serving brings a little warmth, and every visit is an experience to savour. ✨\nDiscover the flavours of Turkish and international cuisine at Bebek Restaurant, Jumeirah, Dubai.\nYour table is waiting. 🍽️\n📍 Jumeirah, Dubai\n#DubaiRestaurants #Jumeirah #TurkishCuisine';
const KURINJI = '✨ Something delicious is coming to Muwaileh, Sharjah! 🍽️❤️ Kurinji Restaurant is getting ready to surprise you. Stay tuned! 🎉\n#KurinjiRestaurant #ComingSoon #MuwailehSharjah #SharjahFoodies #UAE';

describe('business-name grounding', () => {
  it('finds the name after "join us at"', () => {
    expect(businessNameFromText(KHAZA)).toBe('Khaza Grill');
  });

  it('finds the account named right after "newly opened"', () => {
    expect(businessNameFromText(FISHERMAN)).toBe('@fishermanshub_dubai');
  });

  it('keeps the old patterns and rejects pronouns and places', () => {
    expect(businessNameFromText('Cafe Bloom is now open in JLT!')).toBe('Cafe Bloom');
    expect(businessNameFromText('Welcome to Saffron House, our new home.')).toBe('Saffron House');
    expect(businessNameFromText('we are now open, visit us at dubai mall')).toBeNull();
  });
});

describe('opening evidence', () => {
  it('counts opening hashtags as literal evidence', () => {
    expect(openingEvidenceIn('Great food #NowOpen #Dubai')?.status).toBe('NEWLY_OPENED');
    expect(openingEvidenceIn('Watch this space #ComingSoon')?.status).toBe('COMING_SOON');
  });

  it('a plain promotion has no opening cue at all', () => {
    expect(hasOpeningCue(BEBEK)).toBe(false);
    expect(hasOpeningCue(KURINJI)).toBe(true);
    expect(classifyOpeningByRules(BEBEK).status).toBe('ESTABLISHED_BUSINESS');
  });
});

describe('groundBusiness on the AR-1 posts', () => {
  const rawOpened = { status: 'NEWLY_OPENED' as const, businessName: null, category: 'restaurant', city: 'Abu Dhabi', area: null, openingDate: null, website: null, socialProfile: null, evidenceQuote: null, relevance: 80, confidence: 0.9 };

  it('Khaza Grill: model gave no name; the literal name is used and the lead scores', () => {
    const b = groundBusiness(KHAZA, rawOpened, ig(KHAZA, '@khaza_by_asyak'), { now: NOW }, 'AI');
    expect(b.status).toBe('NEWLY_OPENED');
    expect(b.businessName).toBe('Khaza Grill');
    expect(b.verification).toBe('EVIDENCED');
    expect(b.score).toBeGreaterThanOrEqual(50);
  });

  it('Fisherman’s Hub: the opened account is the business, not the reviewer who posted', () => {
    const b = groundBusiness(FISHERMAN, { ...rawOpened, city: 'Dubai' }, ig(FISHERMAN, '@globetrottermomina'), { now: NOW }, 'AI');
    expect(b.status).toBe('NEWLY_OPENED');
    expect(b.businessName).toBe('@fishermanshub_dubai');
    expect(b.score).toBeGreaterThan(0);
  });

  it('first-person opening without a literal name falls back to the posting account', () => {
    const text = "We're now open in Al Barsha, Dubai! Come say hi 🍰";
    const b = groundBusiness(text, { ...rawOpened, city: 'Dubai' }, ig(text, '@sugarloaf.dxb'), { now: NOW }, 'AI');
    expect(b.businessName).toBe('@sugarloaf.dxb');
  });

  it('a reviewer post without first-person opening never takes the author as the business', () => {
    const text = 'Tried a great grill in Dubai today, highly recommend! #DubaiFood';
    const b = groundBusiness(text, { ...rawOpened, status: 'POSSIBLE_OPENING_UNVERIFIED', city: 'Dubai' }, ig(text, '@foodie_reviewer'), { now: NOW }, 'AI');
    expect(b.businessName).toBeNull();
    expect(b.score).toBe(0);
  });

  it('Bebek: a model "possible opening" on a plain promotion becomes an established business (no lead)', () => {
    const b = groundBusiness(BEBEK, { ...rawOpened, status: 'POSSIBLE_OPENING_UNVERIFIED', businessName: 'Bebek Restaurant', city: 'Dubai', area: 'Jumeirah' }, ig(BEBEK, '@bebekrestaurant', '2026-10-22T18:23:52.000Z'), { now: NOW }, 'AI');
    expect(b.status).toBe('ESTABLISHED_BUSINESS');
    expect(b.score).toBe(0);
  });

  it('Kurinji: the teaser keeps a possible opening (never upgraded beyond what the model and text support)', () => {
    const b = groundBusiness(KURINJI, { ...rawOpened, status: 'POSSIBLE_OPENING_UNVERIFIED', businessName: 'Kurinji Restaurant', city: 'Sharjah', area: 'Muwaileh' }, ig(KURINJI, '@kurinjirestaurantuae'), { now: NOW }, 'AI');
    expect(b.status).toBe('POSSIBLE_OPENING_UNVERIFIED');
    expect(b.businessName).toBe('Kurinji Restaurant');
    expect(b.score).toBeLessThanOrEqual(50);
  });
});
