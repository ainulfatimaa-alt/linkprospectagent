import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decideEndOfList, parseConnectedOn, parseConnectionCards, type RawConnectionAnchor } from '../src/core/linkedin/linkedin-dom';
import { connect, createHarness, type Harness } from './helpers/outreach-harness';

/** Anchors shaped exactly like the 2026 "My connections" page (two anchors per card; synthetic people). */
const REAL: RawConnectionAnchor[] = [
  { href: 'https://www.linkedin.com/in/alex-morgan-test-123/', text: '', hasImg: true, imgAlt: "Alex Morgan’s profile picture", cardText: 'Alex Morgan\nA company that keeps growing its p\nConnected on September 10, 2026\nMessage' },
  { href: 'https://www.linkedin.com/in/alex-morgan-test-123/', text: 'Alex Morgan\n\nA company that keeps growing its p', hasImg: false, imgAlt: null, cardText: 'Alex Morgan\nA company that keeps growing its p\nConnected on September 10, 2026\nMessage' },
  { href: 'https://www.linkedin.com/in/jordan-lee-test-456/', text: '', hasImg: true, imgAlt: "Jordan Lee’s profile picture", cardText: 'Jordan Lee\nArchitect | Regional Sales Lead | Member\nConnected on August 29, 2026\nMessage' },
  { href: 'https://www.linkedin.com/in/jordan-lee-test-456/', text: 'Jordan Lee\n\nArchitect | Regional Sales Lead | Member', hasImg: false, imgAlt: null, cardText: 'Jordan Lee\nArchitect | Regional Sales Lead | Member\nConnected on August 29, 2026\nMessage' },
  { href: 'https://www.linkedin.com/in/casey-rivera-test-789/', text: '', hasImg: true, imgAlt: "Casey Rivera’s profile picture", cardText: 'Casey Rivera\nExport sales manager\nConnected on August 27, 2026\nMessage' },
  { href: 'https://www.linkedin.com/in/casey-rivera-test-789/', text: 'Casey Rivera\n\nExport sales manager', hasImg: false, imgAlt: null, cardText: 'Casey Rivera\nExport sales manager\nConnected on August 27, 2026\nMessage' }
];

describe('parseConnectionCards (2026 hashed-class markup, identity by href)', () => {
  it('collapses the photo anchor + text anchor of each card into one record with name, headline and connected-on date', () => {
    const cards = parseConnectionCards(REAL);
    expect(cards).toEqual([
      { profileUrl: 'https://www.linkedin.com/in/alex-morgan-test-123', slug: 'alex-morgan-test-123', fullName: 'Alex Morgan', headline: 'A company that keeps growing its p', connectedOn: '2026-09-10' },
      { profileUrl: 'https://www.linkedin.com/in/jordan-lee-test-456', slug: 'jordan-lee-test-456', fullName: 'Jordan Lee', headline: 'Architect | Regional Sales Lead | Member', connectedOn: '2026-08-29' },
      { profileUrl: 'https://www.linkedin.com/in/casey-rivera-test-789', slug: 'casey-rivera-test-789', fullName: 'Casey Rivera', headline: 'Export sales manager', connectedOn: '2026-08-27' }
    ]);
  });

  it('dedupes by canonical URL regardless of case, trailing slash or query and keeps first-seen order', () => {
    const cards = parseConnectionCards([
      { href: 'https://www.linkedin.com/in/Jane-Doe/?miniProfileUrn=x', text: 'Jane Doe\nCEO', hasImg: false, imgAlt: null, cardText: null },
      { href: 'https://ae.linkedin.com/in/jane-doe', text: 'Jane Doe\nCEO', hasImg: false, imgAlt: null, cardText: null },
      { href: 'https://www.linkedin.com/in/bob-b/', text: 'Bob B\nCTO', hasImg: false, imgAlt: null, cardText: null }
    ]);
    expect(cards.map((c) => c.profileUrl)).toEqual(['https://www.linkedin.com/in/jane-doe', 'https://www.linkedin.com/in/bob-b']);
  });

  it('falls back to the photo alt for the name when only a photo anchor exists, and prefers visible text when both exist', () => {
    expect(parseConnectionCards([{ href: 'https://www.linkedin.com/in/photo-only', text: '', hasImg: true, imgAlt: "Pat Photo's profile picture", cardText: null }])).toEqual([
      { profileUrl: 'https://www.linkedin.com/in/photo-only', slug: 'photo-only', fullName: 'Pat Photo', headline: null, connectedOn: null }
    ]);
    const both = parseConnectionCards([
      { href: 'https://www.linkedin.com/in/x-y', text: '', hasImg: true, imgAlt: "X Y's profile picture", cardText: null },
      { href: 'https://www.linkedin.com/in/x-y', text: 'X. Y. Fullname\nHead of Things', hasImg: false, imgAlt: null, cardText: null }
    ]);
    expect(both[0].fullName).toBe('X. Y. Fullname');
    expect(both[0].headline).toBe('Head of Things');
  });

  it('ignores noise lines (Message / Connected on / More actions) when picking name and headline', () => {
    const cards = parseConnectionCards([{ href: 'https://www.linkedin.com/in/noisy', text: 'Message\nNoisy Name\nConnected on August 1, 2026\nHeadline here\nMore actions for Noisy Name', hasImg: false, imgAlt: null, cardText: null }]);
    expect(cards[0].fullName).toBe('Noisy Name');
    expect(cards[0].headline).toBe('Headline here');
  });

  it('drops non-profile hrefs and anchors with no usable name; never throws on an unparseable date', () => {
    const cards = parseConnectionCards([
      { href: 'https://www.linkedin.com/company/acme', text: 'Acme', hasImg: false, imgAlt: null, cardText: null },
      { href: 'https://www.linkedin.com/in/no-name', text: '', hasImg: true, imgAlt: null, cardText: 'Connected on Sept 31, 2026' },
      { href: 'https://www.linkedin.com/in/odd-date', text: 'Odd Date\nRole', hasImg: false, imgAlt: null, cardText: 'Connected on last Tuesday' }
    ]);
    expect(cards).toEqual([{ profileUrl: 'https://www.linkedin.com/in/odd-date', slug: 'odd-date', fullName: 'Odd Date', headline: 'Role', connectedOn: null }]);
  });

  it('parseConnectedOn', () => {
    expect(parseConnectedOn('Connected on August 31, 2026')).toBe('2026-08-31');
    expect(parseConnectedOn('connected on Sep 3 2025')).toBe('2025-09-03');
    expect(parseConnectedOn('Connected on 31 August 2026')).toBeNull();
    expect(parseConnectedOn('Connected on Foo 12, 2026')).toBeNull();
    expect(parseConnectedOn(null)).toBeNull();
  });
});

describe('decideEndOfList - positive evidence only', () => {
  const base = { cardsRendered: 30, consumed: 30, stalled: true, endTextSeen: false, moreControlPresent: false };
  it('zero rendered cards is never the end', () => {
    expect(decideEndOfList({ ...base, cardsRendered: 0, consumed: 0 })).toBe(false);
  });
  it('unconsumed cards or a remaining "more" control mean the list continues', () => {
    expect(decideEndOfList({ ...base, consumed: 20 })).toBe(false);
    expect(decideEndOfList({ ...base, moreControlPresent: true })).toBe(false);
    expect(decideEndOfList({ ...base, stalled: false })).toBe(false);
  });
  it('end when everything rendered is consumed and the list stalled, or LinkedIn says so', () => {
    expect(decideEndOfList(base)).toBe(true);
    expect(decideEndOfList({ ...base, stalled: false, endTextSeen: true })).toBe(true);
  });
});

describe('connection sync - selector failure vs end of list', () => {
  let h: Harness;
  beforeEach(async () => {
    h = createHarness();
    await connect(h);
    h.provider.connectionsList = Array.from({ length: 12 }, (_, i) => ({ profileUrl: `https://www.linkedin.com/in/c-${i}`, fullName: `C ${i}`, headline: null, connectedOn: i % 2 ? '2026-09-01' : null }));
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('a LIST_UNRECOGNISED read failure pauses the sync, leaves the cursor and phase untouched, and stores nothing', async () => {
    h.ctx.settings.update({ connectionSyncBatchSize: 10 });
    h.ctx.connectionSync.start();
    await h.ctx.connectionSync.runBatch(); // first 10 OK
    expect(h.ctx.connectionSync.getStatus().cursor.offset).toBe(10);
    const original = h.provider.getExistingConnections.bind(h.provider);
    h.provider.getExistingConnections = async () => ({ ok: false, code: 'LIST_UNRECOGNISED', accountState: 'CONNECTED', message: 'No connection cards were recognised.' });
    const st = await h.ctx.connectionSync.runBatch();
    expect(st.status).toBe('paused');
    expect(st.phase).toBe('connections');
    expect(st.cursor.offset).toBe(10);
    expect(st.pausedReason).toMatch(/LIST_UNRECOGNISED/);
    expect(h.ctx.connectionRepo.count()).toBe(10);
    expect(h.ctx.linkedinSession.getStatus().sessionPaused).toBe(false); // not a security event
    // resume continues from the same offset once the read works again
    h.provider.getExistingConnections = original;
    h.ctx.connectionSync.resume();
    await h.ctx.connectionSync.runBatch();
    expect(h.provider.connectionsCalls.at(-1)).toEqual({ offset: 10, batchSize: 10 });
    expect(h.ctx.connectionSync.getStatus().phase).toBe('conversations'); // 12 total: positive end reached
    expect(h.ctx.connectionRepo.count()).toBe(12);
  });

  it('stores the connected-on date as metadata when present and null otherwise', async () => {
    h.ctx.settings.update({ connectionSyncBatchSize: 12 });
    h.ctx.connectionSync.start();
    await h.ctx.connectionSync.runBatch();
    expect(h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/c-1')?.connectedOn).toBe('2026-09-01');
    expect(h.ctx.connectionRepo.getByUrl('https://www.linkedin.com/in/c-0')?.connectedOn).toBeNull();
  });
});
