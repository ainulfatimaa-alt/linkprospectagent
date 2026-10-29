import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHarness, type Harness } from './helpers/outreach-harness';
import { FakeSocialProvider, igPost, ok, rdPost } from './helpers/fake-social';
import { SocialResearchRepository } from '../src/core/database/repositories/social-research.repository';
import { assertIsolatedProfiles, removeDedicatedProfile } from '../src/core/browser/profile-isolation';
import { ConfigurationError, ConflictError, ValidationError } from '../src/core/errors';
import { taskDisplayStatus } from '../src/shared/types/social';

/**
 * Supervised Instagram and Reddit research, end to end inside the app, on
 * scripted providers: no browser is launched and no platform is contacted.
 * Every test uses its own temporary database and profile folders.
 */

const NOW = '2026-10-26T08:00:00.000Z'; // 12:00 Dubai

const CAFE = 'Bloom Cafe is now open in Al Barsha, Dubai! Come try our specialty coffee.';
const SPA = 'Velvet Spa coming soon to JVC, Dubai. Opening on 1 November.';
const PROMO = 'Weekend brunch deal: 20% off all pancakes this Saturday only';
const RENTER_T = 'Looking for a 2BR apartment to rent in JVC, Dubai';
const RENTER_B = 'Budget AED 90k, moving in December. Family of four.';
const OFFICE_T = 'We need office space in Business Bay, Dubai for 6 people';

let h: Harness;

/** A read that waits until the test opens the gate (to hold a run in progress deterministically). */
function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

afterEach(async () => {
  await h?.cleanup();
});

function setup(opts: { groqKey?: string | null } = {}): { ig: FakeSocialProvider; rd: FakeSocialProvider } {
  h = createHarness({ groqKey: opts.groqKey ?? null, nowIso: NOW });
  return { ig: h.ctx.instagramProvider as FakeSocialProvider, rd: h.ctx.redditProvider as FakeSocialProvider };
}

/** The suggested Reddit sources are seeded on first start; most tests use their own sources only. */
function disableSeededReddit(): void {
  for (const s of h.ctx.discovery.listSources()) if (s.kind === 'reddit_subreddit' || s.kind === 'reddit_search') h.ctx.discovery.removeSource(s.id);
}

async function runToEnd(platform: 'instagram' | 'reddit', taskId?: number) {
  const research = h.ctx.social[platform].research;
  const started = await research.start(taskId);
  expect(started.status).toBe('running');
  await research.waitForIdle();
  return new SocialResearchRepository(h.ctx.db, platform).get(started.id)!;
}

describe('browser profiles: one isolated profile per platform', () => {
  it('Instagram and Reddit each get their own folder next to LinkedIn and Facebook, stable across restarts', () => {
    setup();
    const paths = ['linkedin', 'facebook', 'instagram', 'reddit'].map((p) => (p === 'linkedin' ? join(h.dir, 'browser', 'linkedin-profile') : h.ctx.social[p as 'facebook'].session.getStatus().profilePath));
    expect(paths.slice(1)).toEqual([join(h.dir, 'browser', 'facebook-profile'), join(h.dir, 'browser', 'instagram-profile'), join(h.dir, 'browser', 'reddit-profile')]);
    expect(new Set(paths).size).toBe(4);
    h.restart();
    expect(h.ctx.instagramSession.getStatus().profilePath).toBe(paths[2]);
  });

  it('the app refuses to start when two platforms would share a profile (cookies are never shared)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lp-iso-'));
    try {
      expect(() => assertIsolatedProfiles({ LinkedIn: join(dir, 'a'), Facebook: join(dir, 'b'), Instagram: join(dir, 'b'), Reddit: join(dir, 'c') })).toThrow(/Facebook and Instagram/);
      expect(() => assertIsolatedProfiles({ LinkedIn: join(dir, 'a'), Reddit: join(dir, 'a', 'nested') })).toThrow(/separate folders/);
      expect(() => assertIsolatedProfiles({ Instagram: 'C:/Users/x/AppData/Local/Google/Chrome/User Data' })).toThrow(/everyday/);
      expect(() => createHarness({ nowIso: NOW, extra: { instagramProfileDir: join(dir, 'same'), redditProfileDir: join(dir, 'same') } })).toThrow(/Instagram and Reddit/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('manual sign-in, login expiry and challenges', () => {
  it('Connect opens the window and watches until the operator signs in; research refuses to start before that', async () => {
    const { ig } = setup();
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: '@bloomcafe' });
    await expect(h.ctx.instagramResearch.start()).rejects.toBeInstanceOf(ConfigurationError); // window not open
    expect(await h.ctx.instagramSession.openLogin()).toMatchObject({ platform: 'instagram', state: 'LOGIN_REQUIRED', browserOpen: true, loginInProgress: true });
    await expect(h.ctx.instagramResearch.start()).rejects.toThrow(/not ready \(LOGIN_REQUIRED\)/);
    ig.signIn();
    await h.ctx.instagramSession.tick();
    expect(h.ctx.instagramSession.getStatus()).toMatchObject({ state: 'CONNECTED', isAuthenticated: true, loginInProgress: false, lastConnectedAt: NOW });
    expect(ig.reads).toEqual([]);
  });

  it('an expired sign-in or a challenge blocks starting; a closed window is DISCONNECTED, never CONNECTED', async () => {
    const { rd } = setup();
    disableSeededReddit();
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'dubai' });
    rd.signIn();
    rd.state = 'LOGIN_REQUIRED'; // the saved session expired
    await expect(h.ctx.redditResearch.start()).rejects.toThrow(/LOGIN_REQUIRED/);
    rd.state = 'CAPTCHA';
    await expect(h.ctx.redditResearch.start()).rejects.toThrow(/CAPTCHA/);
    rd.state = 'CONNECTED';
    await h.ctx.redditSession.checkConnection();
    expect(h.ctx.socialConnections().platforms.reddit.session.state).toBe('CONNECTED');
    await h.ctx.redditResearch.closeBrowser();
    const after = h.ctx.socialConnections().platforms.reddit.session;
    expect(after).toMatchObject({ state: 'DISCONNECTED', isAuthenticated: false, lastConnectedAt: NOW });
    expect(h.ctx.socialConnections().platforms.instagram.session.state).toBe('DISCONNECTED');
    expect(rd.reads).toEqual([]);
  });

  it('Disconnect removes only that platform\'s profile (saved sign-in), refuses while a run is in progress', async () => {
    const { ig } = setup();
    const profile = h.ctx.instagramSession.getStatus().profilePath;
    const linkedin = join(h.dir, 'browser', 'linkedin-profile');
    const facebook = h.ctx.facebookSession.getStatus().profilePath;
    for (const d of [profile, linkedin, facebook]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'Cookies'), 'x');
    }
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'bloomcafe' });
    const g = gate();
    ig.sources.set('bloomcafe', async () => {
      await g.wait;
      return ok([]);
    });
    ig.signIn();
    await h.ctx.instagramResearch.start();
    await expect(h.ctx.instagramResearch.disconnect()).rejects.toBeInstanceOf(ConflictError); // the run is reading
    expect(existsSync(profile)).toBe(true);
    g.open();
    await h.ctx.instagramResearch.waitForIdle();

    const status = await h.ctx.instagramResearch.disconnect();
    expect(status).toMatchObject({ state: 'DISCONNECTED', browserOpen: false, lastConnectedAt: null });
    expect(existsSync(profile)).toBe(false);
    expect(existsSync(join(linkedin, 'Cookies'))).toBe(true);
    expect(existsSync(join(facebook, 'Cookies'))).toBe(true);
    await expect(removeDedicatedProfile(linkedin, [join(linkedin, 'nested')])).rejects.toThrow(/shared with another platform/);
  });
});

describe('sources and research configuration', () => {
  it('Instagram accounts / hashtags and Reddit communities / searches are validated and named', () => {
    setup();
    disableSeededReddit();
    expect(h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'https://www.instagram.com/BloomCafe/' })).toMatchObject({ platform: 'instagram', target: 'bloomcafe', name: 'Instagram @bloomcafe' });
    expect(h.ctx.discovery.addSource({ kind: 'instagram_hashtag', target: '#NewInDubai' })).toMatchObject({ target: 'newindubai', name: 'Instagram #newindubai' });
    expect(() => h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'https://www.instagram.com/p/Cx1Ab2Cd3/' })).toThrow(ValidationError);
    expect(() => h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'bloomcafe' })).toThrow(/already exists/);
    expect(h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'https://www.reddit.com/r/dubai/', query: 'looking for' })).toMatchObject({ platform: 'reddit', target: 'dubai', query: 'looking for', name: 'r/dubai - looking for' });
    expect(h.ctx.discovery.addSource({ kind: 'reddit_search', target: '', query: '"now open" Dubai' })).toMatchObject({ target: 'all', name: 'Reddit search: "now open" Dubai' });
    expect(() => h.ctx.discovery.addSource({ kind: 'reddit_search', target: 'dubai', query: '' })).toThrow(/needs keywords/);
    expect(() => h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'not a sub!' })).toThrow(ValidationError);
    expect(h.ctx.instagramResearch.sources().map((s) => s.kind).sort()).toEqual(['instagram_account', 'instagram_hashtag']);
    expect(h.ctx.redditResearch.sources()).toHaveLength(2);
  });

  it("each platform's keywords, categories, locations and minimum score are applied to its own posts only", async () => {
    const { ig, rd } = setup();
    disableSeededReddit();
    h.ctx.discovery.addSource({ kind: 'instagram_hashtag', target: 'dubaifood' });
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'dubai' });
    ig.sources.set('dubaifood', ok([igPost(CAFE, 'Cafe11111'), igPost(SPA, 'Spa222222', '2026-10-25T10:00:00.000Z', '@velvetspa')]));
    rd.sources.set('dubai', ok([rdPost(RENTER_T, RENTER_B, 'r1'), rdPost(OFFICE_T, 'Fit-out ready preferred.', 'r2')]));
    h.ctx.settings.update({ instagramResearchCategories: ['spa'], redditResearchCategories: ['office'], redditResearchLocations: ['Business Bay'] });
    ig.signIn();
    rd.signIn();

    const igTask = await runToEnd('instagram');
    expect(igTask).toMatchObject({ status: 'completed', businessLeads: 1 }); // the spa only, not the café
    expect(h.ctx.discovery.listBusinessLeads({ platforms: ['instagram'] }).items.map((b) => b.businessName)).toEqual(['Velvet Spa']);

    const rdTask = await runToEnd('reddit');
    expect(rdTask).toMatchObject({ status: 'completed', propertyLeads: 1 }); // the office in Business Bay, not the JVC flat
    expect(h.ctx.discovery.listPropertyLeads({ platforms: ['reddit'] }).items[0]).toMatchObject({ category: 'COMMERCIAL_PROPERTY_SEEKER', area: 'Business Bay' });

    h.ctx.settings.update({ redditRelevanceThreshold: 100, redditResearchKeywords: ['office'] });
    rd.sources.set('dubai', ok([rdPost(OFFICE_T, 'Second request, Business Bay again.', 'r3'), rdPost(RENTER_T, RENTER_B, 'r4')]));
    const strict = await runToEnd('reddit');
    expect(strict.results[0]).toMatchObject({ postsSeen: 2, postsInScope: 1 }); // the flat has no "office": never stored
    expect(strict.propertyLeads).toBe(0); // below the Reddit minimum score
  });

  it("the operator's Instagram instructions reach the AI; facts still come from the post", async () => {
    const { ig } = setup({ groqKey: 'gsk_test_key_1234567890' });
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'velvetspa' });
    h.ctx.settings.update({ instagramResearchInstructions: 'New spas and salons opening in JVC' });
    ig.sources.set('velvetspa', ok([igPost(SPA, 'Spa222222', '2026-10-25T10:00:00.000Z', '@velvetspa')]));
    h.groq.queue.push({ domain: 'BUSINESS_OPENING', property: null, business: { status: 'COMING_SOON', businessName: 'Velvet Spa', category: 'spa', city: 'Dubai', area: 'Downtown', openingDate: '1 November', website: 'https://made-up.example', evidenceQuote: 'Velvet Spa coming soon to JVC', relevance: 88, confidence: 0.9 } });
    ig.signIn();
    const task = await runToEnd('instagram');
    expect(task.businessLeads).toBe(1);
    const prompt = JSON.stringify(h.groq.calls[0].body);
    expect(prompt).toContain('OPERATOR RESEARCH FOCUS');
    expect(prompt).toContain('New spas and salons opening in JVC');
    expect(h.ctx.discovery.listBusinessLeads({ platforms: ['instagram'] }).items[0]).toMatchObject({ businessName: 'Velvet Spa', area: 'JVC', website: null, verification: 'EVIDENCED', sourceUrl: 'https://www.instagram.com/p/Spa222222/' });
  });
});

describe('research runs: extraction, de-duplication, storage and Excel', () => {
  it('stores only in-scope posts, de-duplicates across sources and runs, and the Excel export includes Instagram and Reddit leads', async () => {
    const { ig, rd } = setup();
    disableSeededReddit();
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'bloomcafe' });
    h.ctx.discovery.addSource({ kind: 'instagram_hashtag', target: 'dubaicafe' });
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'dubai' });
    // The same post appears on the account and under the hashtag; a promo and an old post are never stored.
    ig.sources.set('bloomcafe', ok([igPost(CAFE, 'Cafe11111'), igPost(PROMO, 'Promo3333'), igPost('Looking for a studio to rent in Deira, Dubai', 'Old444444', '2026-09-01T10:00:00.000Z')]));
    ig.sources.set('dubaicafe', ok([igPost(CAFE, 'Cafe11111')]));
    rd.sources.set('dubai', ok([rdPost(RENTER_T, RENTER_B, 'r1')]));
    ig.signIn();
    rd.signIn();

    const igTask = await runToEnd('instagram');
    expect(igTask.status).toBe('completed');
    expect(Object.fromEntries(igTask.results.map((r) => [r.target, [r.outcome, r.postsSeen, r.postsInScope, r.newPosts, r.duplicates]]))).toEqual({
      dubaicafe: ['OK', 1, 1, 1, 0], // read first (sources run in name order: "#dubaicafe" before "@bloomcafe")
      bloomcafe: ['OK', 3, 1, 0, 1] // the same post again: stored once, counted as a duplicate
    });
    expect(igTask.code).toBe(`IG-${igTask.id}`);
    const rdTask = await runToEnd('reddit');
    expect(rdTask).toMatchObject({ status: 'completed', propertyLeads: 1, code: `RD-${rdTask.id}` });

    // Same posts again: stored once, no duplicate leads.
    const again = await runToEnd('instagram');
    expect(again.results.map((r) => r.newPosts)).toEqual([0, 0]);
    expect(h.ctx.discovery.listBusinessLeads({ platforms: ['instagram'] }).total).toBe(1);
    expect(h.ctx.discovery.listBusinessLeads({ platforms: ['instagram'] }).items[0]).toMatchObject({ businessName: 'Bloom Cafe', openingStatus: 'NEWLY_OPENED', sourceUrl: 'https://www.instagram.com/p/Cafe11111/' });

    const job = h.ctx.discovery.listJobs({ limit: 3 }).find((j) => j.params.platform === 'reddit')!;
    expect(job).toMatchObject({ status: 'completed', params: { platform: 'reddit', researchTaskId: rdTask.id, supervised: true } });
    expect(job.sourceResults[0]).toMatchObject({ platform: 'reddit', health: 'OK', qualified: 1 });

    const counts = await h.ctx.reports.writeFile(join(h.dir, 'social.xlsx'), {});
    expect(counts).toMatchObject({ realEstate: 1, businesses: 1 });
    const igOnly = await h.ctx.reports.writeFile(join(h.dir, 'ig.xlsx'), { platforms: ['instagram'] });
    expect(igOnly).toMatchObject({ realEstate: 0, businesses: 1 });
  });

  it('the daily report is written after a research run when automatic reports are on', async () => {
    const { rd } = setup();
    disableSeededReddit();
    const folder = join(h.dir, 'reports');
    h.ctx.settings.update({ discoveryAutoReport: true, discoveryReportFolder: folder });
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'dubai' });
    rd.sources.set('dubai', ok([rdPost(RENTER_T, RENTER_B, 'r1')]));
    rd.signIn();
    await runToEnd('reddit');
    const job = h.ctx.discovery.listJobs({ limit: 1 })[0];
    expect(job.reportPath).toMatch(/\.xlsx$/);
    expect(existsSync(job.reportPath!)).toBe(true);
  });
});

describe('restricted, disconnected or incomplete runs are never reported as completed', () => {
  it('a rate limit or security check stops the run as RESTRICTED; later sources are not read', async () => {
    const { ig } = setup();
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'a1' });
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'a2' });
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'a3' });
    ig.sources.set('a1', ok([igPost(CAFE, 'Cafe11111')]));
    ig.sources.set('a2', { outcome: 'RATE_LIMITED', posts: [], seen: 0, detail: 'Instagram is limiting activity from this account.' });
    ig.sources.set('a3', ok([igPost(SPA, 'Spa222222')]));
    ig.signIn();
    const task = await runToEnd('instagram');
    expect(ig.reads).toEqual(['a1', 'a2']);
    expect(task.status).toBe('restricted');
    expect(taskDisplayStatus(task.status)).toBe('RESTRICTED');
    expect(task.results.map((r) => r.outcome)).toEqual(['OK', 'RATE_LIMITED', 'NOT_RUN']);
    expect(task.error).toMatch(/limiting requests/);
    expect(task.businessLeads).toBe(1); // what was read before the limit is still processed
    expect(h.ctx.discovery.listSources().find((s) => s.target === 'a2')!.health).toBe('RATE_LIMITED');
    expect(h.ctx.discovery.listJobs({ limit: 1 })[0].status).toBe('partial');

    ig.sources.set('a1', { outcome: 'BLOCKED', posts: [], seen: 0, detail: 'Instagram is asking you to confirm it is you.' });
    const blocked = await runToEnd('instagram');
    expect(blocked).toMatchObject({ status: 'restricted', error: expect.stringMatching(/security check/) });
    expect(h.ctx.discovery.listJobs({ limit: 1 })[0].status).toBe('failed'); // nothing was read
  });

  it('a sign-out during the run is DISCONNECTED; private and unrecognized sources make it PARTIAL; nothing readable is FAILED', async () => {
    const { rd } = setup();
    disableSeededReddit();
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'private1' });
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'dubai' });
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'broken' });
    rd.sources.set('private1', { outcome: 'NOT_ACCESSIBLE', posts: [], seen: 0, detail: 'This is a private community.' });
    rd.sources.set('dubai', ok([rdPost(RENTER_T, RENTER_B, 'r1')]));
    rd.sources.set('broken', () => {
      throw new Error('Target page, context or browser has been closed');
    });
    rd.signIn();
    const partial = await runToEnd('reddit');
    expect(partial.status).toBe('partial');
    expect(Object.fromEntries(partial.results.map((r) => [r.target, r.outcome]))).toEqual({ private1: 'NOT_ACCESSIBLE', dubai: 'OK', broken: 'ERROR' });
    expect(partial.propertyLeads).toBe(1);

    // Sources are read in name order: r/broken, r/dubai, r/private1.
    rd.sources.set('broken', { outcome: 'LOGIN_REQUIRED', posts: [], seen: 0, detail: 'Sign in to Reddit in the Reddit window.' });
    const readsBefore = rd.reads.length;
    const disconnected = await runToEnd('reddit');
    expect(disconnected.status).toBe('disconnected');
    expect(taskDisplayStatus(disconnected.status)).toBe('DISCONNECTED');
    expect(disconnected.results.map((r) => [r.target, r.outcome])).toEqual([['broken', 'LOGIN_REQUIRED'], ['dubai', 'NOT_RUN'], ['private1', 'NOT_RUN']]);
    expect(rd.reads.slice(readsBefore)).toEqual(['broken']);

    for (const t of ['private1', 'dubai', 'broken']) rd.sources.set(t, { outcome: 'LAYOUT_UNRECOGNIZED', posts: [], seen: 0, detail: 'unrecognized' });
    expect((await runToEnd('reddit')).status).toBe('failed');
  });

  it('Stop ends the run after the current step; one run at a time across platforms', async () => {
    const { ig, rd } = setup();
    disableSeededReddit();
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'a1' });
    h.ctx.discovery.addSource({ kind: 'instagram_account', target: 'a2' });
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'dubai' });
    ig.sources.set('a1', (opts) => {
      h.ctx.instagramResearch.stop();
      expect(opts.shouldStop()).toBe(true);
      return { outcome: 'STOPPED', posts: [igPost(CAFE, 'Cafe11111')], seen: 1, detail: 'Stopped by the operator.' };
    });
    ig.signIn();
    rd.signIn();
    const stopped = await runToEnd('instagram');
    expect(ig.reads).toEqual(['a1']);
    expect(stopped.status).toBe('partial');
    expect(stopped.results.map((r) => r.outcome)).toEqual(['STOPPED', 'STOPPED']);

    const g = gate();
    ig.sources.set('a1', async () => {
      await g.wait;
      return ok([]);
    });
    ig.sources.set('a2', ok([]));
    const first = h.ctx.instagramResearch.start();
    await expect(h.ctx.instagramResearch.start()).rejects.toBeInstanceOf(ConflictError);
    await first;
    await expect(h.ctx.instagramResearch.start()).rejects.toBeInstanceOf(ConflictError);
    await expect(h.ctx.redditResearch.start()).rejects.toThrow(/Another research run/); // the Instagram run holds the discovery job
    g.open();
    await h.ctx.instagramResearch.waitForIdle();
    expect((await runToEnd('reddit')).status).toBe('failed'); // free again; r/dubai is not scripted (NOT_ACCESSIBLE), so nothing was read
  });
});

describe('daily schedule: queue only (AWAITING_USER_REVIEW), the operator starts', () => {
  it('the daily tick queues one task per platform with enabled sources and never reads any platform', async () => {
    const { ig, rd } = setup();
    disableSeededReddit();
    h.ctx.discovery.addSource({ kind: 'instagram_hashtag', target: 'dubaicafe' });
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'dubai' });
    ig.sources.set('dubaicafe', ok([igPost(CAFE, 'Cafe11111')]));
    ig.signIn();
    rd.signIn();
    h.ctx.settings.update({ discoveryEnabled: true, discoveryDailyTime: '07:00', redditDailyQueue: false });

    expect(await h.ctx.discoveryScheduler.tick()).toBe('ran');
    expect(await h.ctx.discoveryScheduler.tick()).toBe('already_ran');
    const queued = h.ctx.instagramResearch.overview().queued;
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ platform: 'instagram', trigger: 'scheduled', status: 'queued' });
    expect(taskDisplayStatus(queued[0].status)).toBe('AWAITING_USER_REVIEW');
    expect(h.ctx.redditResearch.overview().queued).toHaveLength(0); // Reddit's daily queue is off
    expect(h.ctx.facebookResearch.overview().queued).toHaveLength(0); // no Facebook groups
    expect(h.ctx.socialConnections().platforms.instagram.queued).toBe(1);
    expect([...ig.reads, ...rd.reads]).toEqual([]);

    const done = await runToEnd('instagram', queued[0].id);
    expect(done).toMatchObject({ trigger: 'scheduled', status: 'completed', businessLeads: 1 });
    expect(() => h.ctx.instagramResearch.cancel(done.id)).toThrow(ValidationError);
  });
});

describe('restart recovery', () => {
  it('a run cut short by an app restart is INTERRUPTED (with its discovery job); a new run can start', async () => {
    setup();
    disableSeededReddit();
    h.ctx.discovery.addSource({ kind: 'reddit_subreddit', target: 'dubai' });
    const repo = new SocialResearchRepository(h.ctx.db, 'reddit');
    const t = repo.queue('manual', '2026-10-26', [1], NOW)!;
    expect(repo.claim(t.id, NOW)).toBe(true);
    h.ctx.discoveryRepo.startJob('manual', '2026-10-26', { platform: 'reddit', researchTaskId: t.id }, NOW);

    h.restart();
    expect(new SocialResearchRepository(h.ctx.db, 'reddit').get(t.id)!.status).toBe('interrupted');
    expect(h.ctx.discovery.listJobs({ limit: 1 })[0].status).toBe('interrupted');
    const rd2 = h.ctx.redditProvider as FakeSocialProvider;
    rd2.sources.set('dubai', ok([]));
    rd2.signIn();
    expect((await runToEnd('reddit')).status).toBe('completed');
  });

  it('migration 015 keeps earlier Facebook tasks (same ids and FB- codes) and reads their old result format', () => {
    setup();
    h.ctx.db.prepare(`INSERT INTO facebook_research_tasks (id, trigger, business_date, status, created_at, results_json) VALUES (900, 'manual', '2026-10-20', 'completed', ?, ?)`).run(NOW, JSON.stringify([{ sourceId: 1, name: 'G', groupId: 'dubairentals', outcome: 'OK', postsSeen: 1, postsInScope: 1, newPosts: 1, duplicates: 0, detail: null }]));
    // Re-run the copy step the way migration 015 does on an existing database.
    h.ctx.db.exec(`INSERT OR IGNORE INTO social_research_tasks (id, platform, trigger, business_date, status, source_ids_json, created_at, started_at, finished_at, job_id, results_json, property_leads, business_leads, error)
      SELECT id, 'facebook', trigger, business_date, status, source_ids_json, created_at, started_at, finished_at, job_id, results_json, property_leads, business_leads, error FROM facebook_research_tasks`);
    const task = new SocialResearchRepository(h.ctx.db, 'facebook').get(900)!;
    expect(task).toMatchObject({ code: 'FB-900', platform: 'facebook', status: 'completed' });
    expect(task.results[0].target).toBe('dubairentals');
    expect(new SocialResearchRepository(h.ctx.db, 'instagram').get(900)).toBeNull(); // scoped per platform
  });
});
