import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createHarness, type Harness } from './helpers/outreach-harness';
import { FakeFacebookProvider, article } from './helpers/fake-facebook';
import { FacebookResearchRepository } from '../src/core/database/repositories/facebook-research.repository';
import { ConfigurationError, ConflictError, ValidationError } from '../src/core/errors';

/**
 * Supervised Facebook group research, end to end inside the app, on a
 * scripted provider: no browser is launched and Facebook is never contacted.
 * Every test uses its own temporary database.
 */

const NOW = '2026-10-26T08:00:00.000Z'; // 12:00 Dubai

const RENTER = 'Hi all, looking for a 2BR apartment to rent in JVC, Dubai. Budget AED 90k, moving in December.';
const ADVERT = 'Spacious 1BR apartment for rent in Dubai Marina, available now. Call or WhatsApp 050 000 0000';
const CHATTER = 'Happy birthday to our group admin! Thank you for everything this year';
const OLD_RENTER = 'Looking for a studio to rent in Deira, Dubai, budget AED 40k';
const CAFE = 'Bloom Cafe is now open in Al Barsha, Dubai! Come try our specialty coffee.';

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

function setup(opts: { groqKey?: string | null } = {}): { fb: FakeFacebookProvider } {
  h = createHarness({ groqKey: opts.groqKey ?? null, nowIso: NOW });
  return { fb: h.ctx.facebookProvider as FakeFacebookProvider };
}

function addGroup(link: string, name?: string): number {
  return h.ctx.discovery.addSource({ kind: 'facebook_group', target: link, name }).id;
}

async function runToEnd(taskId?: number) {
  const started = await h.ctx.facebookResearch.start(taskId);
  expect(started.status).toBe('running');
  await h.ctx.facebookResearch.waitForIdle();
  return new FacebookResearchRepository(h.ctx.db).get(started.id)!;
}

describe('Facebook sign-in (manual) and readiness', () => {
  it('Connect opens the login window and watches; research refuses to start until Facebook is signed in', async () => {
    const { fb } = setup();
    addGroup('https://www.facebook.com/groups/dubairentals/?ref=share');
    await expect(h.ctx.facebookResearch.start()).rejects.toBeInstanceOf(ConfigurationError); // window not open

    const opened = await h.ctx.facebookSession.openLogin();
    expect(opened).toMatchObject({ state: 'LOGIN_REQUIRED', browserOpen: true, loginInProgress: true });
    await expect(h.ctx.facebookResearch.start()).rejects.toThrow(/not ready \(LOGIN_REQUIRED\)/);

    fb.signIn(); // the operator signs in by hand
    await h.ctx.facebookSession.tick();
    expect(h.ctx.facebookSession.getStatus()).toMatchObject({ state: 'CONNECTED', isAuthenticated: true, loginInProgress: false });
    expect(fb.reads).toEqual([]); // nothing read before a run is started
  });

  it('a challenge on the account blocks starting a run', async () => {
    const { fb } = setup();
    addGroup('dubairentals');
    fb.signIn();
    fb.state = 'CHECKPOINT';
    await expect(h.ctx.facebookResearch.start()).rejects.toThrow(/CHECKPOINT/);
    expect(fb.reads).toEqual([]);
  });

  it('the Facebook profile is its own folder, separate from LinkedIn, and survives an app restart', () => {
    setup();
    const path = h.ctx.facebookSession.getStatus().profilePath;
    expect(path).toBe(join(h.dir, 'browser', 'facebook-profile'));
    h.restart();
    expect(h.ctx.facebookSession.getStatus().profilePath).toBe(path);
  });
});

describe('Facebook groups as sources', () => {
  it('validates group links, refuses duplicates, and API discovery runs never read them', async () => {
    const { fb } = setup();
    const id = addGroup('https://m.facebook.com/groups/dubairentals/', 'Dubai Rentals');
    expect(h.ctx.discovery.listSources().find((s) => s.id === id)).toMatchObject({ platform: 'facebook', kind: 'facebook_group', target: 'dubairentals', name: 'Dubai Rentals' });
    expect(() => addGroup('https://www.facebook.com/somepage')).toThrow(ValidationError);
    expect(() => addGroup('https://www.facebook.com/groups/dubairentals/')).toThrow(/already in the list/);
    fb.signIn();
    await h.ctx.discovery.runJob('manual'); // Reddit / Instagram job
    expect(fb.reads).toEqual([]);
  });
});

describe('a supervised research run', () => {
  it('stores only in-scope posts, classifies them, creates de-duplicated leads, and the Excel export includes them', async () => {
    const { fb } = setup();
    addGroup('dubairentals');
    addGroup('dubaifood');
    fb.groups.set('dubairentals', { outcome: 'OK', detail: null, articles: [article(RENTER, '1000000000001'), article(ADVERT, '1000000000002'), article(CHATTER, '1000000000003'), article(OLD_RENTER, '1000000000004', 'October 1')] });
    fb.groups.set('dubaifood', { outcome: 'OK', detail: null, articles: [article(CAFE, '2000000000001', '5h', 'dubaifood')] });
    fb.signIn();

    const task = await runToEnd();
    expect(task.status).toBe('completed');
    const byGroup = Object.fromEntries(task.results.map((r) => [r.target, [r.outcome, r.postsSeen, r.postsInScope]]));
    expect(byGroup).toEqual({
      dubairentals: ['OK', 4, 2], // birthday chatter and the 25-day-old post are never stored
      dubaifood: ['OK', 1, 1]
    });
    expect(task.propertyLeads).toBe(1);
    expect(task.businessLeads).toBe(1);

    const property = h.ctx.discovery.listPropertyLeads({ platforms: ['facebook'] }).items;
    expect(property).toHaveLength(1);
    expect(property[0]).toMatchObject({ category: 'PROPERTY_RENTER', area: 'JVC', city: 'Dubai', sourceUrl: 'https://www.facebook.com/groups/dubairentals/posts/1000000000001/', verification: 'RULES_ONLY' });
    const business = h.ctx.discovery.listBusinessLeads({ platforms: ['facebook'] }).items;
    expect(business).toHaveLength(1);
    expect(business[0]).toMatchObject({ businessName: 'Bloom Cafe', openingStatus: 'NEWLY_OPENED', area: 'Al Barsha' });

    const job = h.ctx.discovery.listJobs({ limit: 1 })[0];
    expect(job).toMatchObject({ id: task.jobId, trigger: 'manual', status: 'completed', retrieved: 3, newPosts: 3, propertyLeads: 1, businessLeads: 1 });
    expect(job.params).toMatchObject({ platform: 'facebook', researchTaskId: task.id, supervised: true });
    expect(h.ctx.discovery.listSources().filter((s) => s.kind === 'facebook_group').every((s) => s.health === 'OK' && s.lastSuccessAt)).toBe(true);

    // The same posts again: stored once, no duplicate leads.
    const again = await runToEnd();
    expect(again.status).toBe('completed');
    expect(Object.fromEntries(again.results.map((r) => [r.target, [r.newPosts, r.duplicates]]))).toEqual({ dubairentals: [0, 2], dubaifood: [0, 1] });
    expect(h.ctx.discovery.listPropertyLeads({ platforms: ['facebook'] }).total).toBe(1);
    expect(h.ctx.discovery.listBusinessLeads({ platforms: ['facebook'] }).total).toBe(1);

    const counts = await h.ctx.reports.writeFile(join(h.dir, 'fb.xlsx'), { platforms: ['facebook'] });
    expect(counts).toMatchObject({ realEstate: 1, businesses: 1 });
  });

  it('keywords, categories and locations from the research settings are applied', async () => {
    const { fb } = setup();
    addGroup('dubairentals');
    fb.groups.set('dubairentals', { outcome: 'OK', detail: null, articles: [article(RENTER, '1000000000001'), article(CAFE, '1000000000005')] });
    fb.signIn();
    h.ctx.settings.update({ facebookResearchCategories: ['villa', 'cafe'], facebookResearchLocations: ['Abu Dhabi', 'Al Barsha'] });
    const task = await runToEnd();
    expect(task.status).toBe('completed');
    expect(task.propertyLeads).toBe(0); // a JVC apartment: not a villa, not in the chosen locations
    expect(task.businessLeads).toBe(1); // a cafe in Al Barsha

    h.ctx.settings.update({ facebookResearchKeywords: ['villa'] });
    fb.groups.set('dubairentals', { outcome: 'OK', detail: null, articles: [article('Looking for an apartment to rent in Dubai Hills, Dubai', '1000000000009')] });
    const second = await runToEnd();
    expect(second.results[0]).toMatchObject({ postsSeen: 1, postsInScope: 0 }); // no keyword: never stored
  });

  it("the operator's instructions are given to the AI with each group post; facts still come from the post", async () => {
    const { fb } = setup({ groqKey: 'gsk_test_key_1234567890' });
    addGroup('dubairentals');
    h.ctx.settings.update({ facebookResearchInstructions: 'Families looking to rent in JVC' });
    fb.groups.set('dubairentals', { outcome: 'OK', detail: null, articles: [article(RENTER, '1000000000001')] });
    h.groq.queue.push({ domain: 'REAL_ESTATE', property: { category: 'PROPERTY_RENTER', intent: 'RENT', propertyType: 'apartment', city: 'Dubai', area: 'Marina', budget: 'AED 500k', evidenceQuote: 'looking for a 2BR apartment to rent in JVC', relevance: 85, confidence: 0.9 }, business: null });
    fb.signIn();
    const task = await runToEnd();
    expect(task.propertyLeads).toBe(1);
    const prompt = JSON.stringify(h.groq.calls[0].body);
    expect(prompt).toContain('OPERATOR RESEARCH FOCUS');
    expect(prompt).toContain('Families looking to rent in JVC');
    const lead = h.ctx.discovery.listPropertyLeads({ platforms: ['facebook'] }).items[0];
    expect(lead).toMatchObject({ verification: 'EVIDENCED', area: 'JVC', budget: 'AED 90k' }); // "Marina" and "AED 500k" are not in the post
  });
});

describe('restricted or incomplete runs are never reported as completed', () => {
  it('a security check stops the run: later groups are not read and the run is RESTRICTED (never completed)', async () => {
    const { fb } = setup();
    addGroup('g1');
    addGroup('g2');
    fb.groups.set('g1', { outcome: 'BLOCKED', detail: 'Facebook is asking for a security check.', articles: [] });
    fb.groups.set('g2', { outcome: 'OK', detail: null, articles: [article(RENTER, '1000000000001', '2h', 'g2')] });
    fb.signIn();
    const task = await runToEnd();
    expect(fb.reads).toEqual(['g1']);
    expect(task.status).toBe('restricted');
    expect(task.results.map((r) => r.outcome)).toEqual(['BLOCKED', 'NOT_RUN']);
    expect(task.error).toMatch(/security check/);
    expect(h.ctx.discovery.listSources().find((s) => s.target === 'g1')!.health).toBe('BLOCKED');
    expect(h.ctx.discovery.listJobs({ limit: 1 })[0].status).toBe('failed');
  });

  it('a private group or an unrecognized page makes the run PARTIAL; a browser error is contained', async () => {
    const { fb } = setup();
    addGroup('private1');
    addGroup('g2');
    addGroup('broken');
    fb.groups.set('private1', { outcome: 'NOT_ACCESSIBLE', detail: 'This is a private group and this account is not a member.', articles: [] });
    fb.groups.set('g2', { outcome: 'OK', detail: null, articles: [article(RENTER, '1000000000001', '2h', 'g2')] });
    fb.groups.set('broken', () => {
      throw new Error('Target page, context or browser has been closed');
    });
    fb.signIn();
    const task = await runToEnd();
    expect(task.status).toBe('partial');
    expect(Object.fromEntries(task.results.map((r) => [r.target, r.outcome]))).toEqual({ private1: 'NOT_ACCESSIBLE', g2: 'OK', broken: 'ERROR' });
    expect(h.ctx.discovery.listSources().find((s) => s.target === 'private1')!.health).toBe('NOT_ACCESSIBLE');
    expect(task.propertyLeads).toBe(1); // what was read is still processed
    expect(h.ctx.discovery.listJobs({ limit: 1 })[0].status).toBe('partial');
  });

  it('Stop ends the run after the current step; unread groups stay unread', async () => {
    const { fb } = setup();
    addGroup('g1');
    addGroup('g2');
    fb.groups.set('g1', (opts) => {
      h.ctx.facebookResearch.stop();
      expect(opts.shouldStop()).toBe(true);
      return { outcome: 'STOPPED', detail: 'Stopped by the operator.', articles: [article(RENTER, '1000000000001', '2h', 'g1')] };
    });
    fb.groups.set('g2', { outcome: 'OK', detail: null, articles: [] });
    fb.signIn();
    const task = await runToEnd();
    expect(fb.reads).toEqual(['g1']);
    expect(task.status).toBe('partial');
    expect(task.results.map((r) => r.outcome)).toEqual(['STOPPED', 'STOPPED']);
  });

  it('one run at a time, and never while another discovery job runs', async () => {
    const { fb } = setup();
    addGroup('g1');
    fb.groups.set('g1', { outcome: 'OK', detail: null, articles: [] });
    fb.signIn();
    const first = h.ctx.facebookResearch.start();
    await expect(h.ctx.facebookResearch.start()).rejects.toBeInstanceOf(ConflictError);
    await first;
    await h.ctx.facebookResearch.waitForIdle();

    h.ctx.discoveryRepo.startJob('manual', '2026-10-26', {}, NOW);
    await expect(h.ctx.facebookResearch.start()).rejects.toBeInstanceOf(ConflictError);
  });
});

describe('daily schedule: queue only, the operator starts', () => {
  it('the daily tick queues one task per day and never reads Facebook; the queued task runs when started', async () => {
    const { fb } = setup();
    addGroup('g1');
    fb.groups.set('g1', { outcome: 'OK', detail: null, articles: [article(RENTER, '1000000000001', '2h', 'g1')] });
    fb.signIn();
    h.ctx.settings.update({ discoveryEnabled: true, discoveryDailyTime: '07:00' });

    expect(await h.ctx.discoveryScheduler.tick()).toBe('ran');
    expect(await h.ctx.discoveryScheduler.tick()).toBe('already_ran');
    const queued = h.ctx.facebookResearch.overview().queued;
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ trigger: 'scheduled', status: 'queued', businessDate: '2026-10-26' });
    expect(fb.reads).toEqual([]); // queued, not run

    h.clock.set('2026-10-27T08:00:00.000Z');
    await h.ctx.discoveryScheduler.tick();
    const next = h.ctx.facebookResearch.overview();
    expect(next.queued.map((t) => t.businessDate)).toEqual(['2026-10-27']);
    expect(next.recent[0]).toMatchObject({ id: queued[0].id, status: 'superseded' });

    const done = await runToEnd(next.queued[0].id);
    expect(done).toMatchObject({ trigger: 'scheduled', status: 'completed', propertyLeads: 1 });
    expect(() => h.ctx.facebookResearch.cancel(done.id)).toThrow(ValidationError);
  });

  it('nothing is queued when daily Facebook research is off or no group is enabled', async () => {
    setup();
    h.ctx.settings.update({ discoveryEnabled: true, discoveryDailyTime: '07:00', facebookDailyQueue: false });
    addGroup('g1');
    await h.ctx.discoveryScheduler.tick();
    expect(h.ctx.facebookResearch.overview().queued).toHaveLength(0);

    h.ctx.settings.update({ facebookDailyQueue: true });
    const id = h.ctx.discovery.listSources().find((s) => s.target === 'g1')!.id;
    h.ctx.discovery.updateSource(id, { enabled: false });
    h.clock.set('2026-10-27T08:00:00.000Z');
    await h.ctx.discoveryScheduler.tick();
    expect(h.ctx.facebookResearch.overview().queued).toHaveLength(0);
  });
});

describe('restart recovery', () => {
  it('a run cut short by an app restart is INTERRUPTED (with its discovery job), and a new run can start', async () => {
    const { fb } = setup();
    addGroup('g1');
    const repo = new FacebookResearchRepository(h.ctx.db);
    const t = repo.queue('manual', '2026-10-26', [1], NOW)!;
    expect(repo.claim(t.id, NOW)).toBe(true);
    h.ctx.discoveryRepo.startJob('manual', '2026-10-26', { facebookTaskId: t.id }, NOW);

    h.restart();
    const after = new FacebookResearchRepository(h.ctx.db).get(t.id)!;
    expect(after.status).toBe('interrupted');
    expect(h.ctx.discovery.listJobs({ limit: 1 })[0].status).toBe('interrupted');

    const fb2 = h.ctx.facebookProvider as FakeFacebookProvider;
    expect(fb2).not.toBe(fb);
    fb2.groups.set('g1', { outcome: 'OK', detail: null, articles: [] });
    fb2.signIn();
    expect((await runToEnd()).status).toBe('completed');
  });
});
