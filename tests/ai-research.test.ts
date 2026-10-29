import { afterEach, describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { createHarness, type Harness } from './helpers/outreach-harness';
import { FakeSocialProvider, ok, rdPost } from './helpers/fake-social';
import type { SourceDiscoveryRead } from '../src/core/providers';
import type { ResearchSourceCandidate } from '../src/shared/types/research';
import { ConflictError, ValidationError } from '../src/core/errors';
import { normalizeFacebookGroupResults, scoreSource, suggestedSources } from '../src/core/research/source-discovery';
import { interpretResearchPrompt } from '../src/core/research/research-plan';
import { researchRunOf } from '../src/core/reports/excel-report.service';

/**
 * One-prompt AI research end to end inside the app, on scripted providers:
 * no browser is launched and no platform is contacted. Each test has its own
 * temporary database.
 */

const NOW = '2026-10-26T08:00:00.000Z'; // 12:00 Dubai
const CLIENT_PROMPT =
  'Find UAE people actively looking to buy or rent apartments, villas, offices, or commercial property. Also find restaurants, cafés, spas, salons, clinics, gyms and retail businesses announcing new openings or branches. Focus on Dubai, Abu Dhabi and Sharjah. Use recent posts, show evidence and source links, and avoid advertisements from property agents.';

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

function setup(): { ig: FakeSocialProvider; rd: FakeSocialProvider } {
  h = createHarness({ groqKey: null, nowIso: NOW });
  return { ig: h.ctx.instagramProvider as FakeSocialProvider, rd: h.ctx.redditProvider as FakeSocialProvider };
}

async function signIn(p: FakeSocialProvider, platform: 'instagram' | 'reddit'): Promise<void> {
  p.signIn();
  await h.ctx.social[platform].session.openLogin();
}

const candidate = (over: Partial<ResearchSourceCandidate>): ResearchSourceCandidate => ({
  platform: 'reddit',
  kind: 'reddit_search',
  target: 'DubaiRentals',
  query: '"apartment rent"',
  name: 'r/DubaiRentals · search',
  url: 'https://old.reddit.com/r/DubaiRentals/search/?q=x',
  description: 'Apartments and rooms for rent in Dubai',
  access: 'PUBLIC',
  audience: '9k subscribers',
  relevance: 90,
  reason: 'mentions apartment rent; names Dubai',
  origin: 'discovered',
  ...over
});

describe('prompt -> plan -> suggested sources (no manual URLs needed)', () => {
  it("the client's prompt prepares a run with suggested Reddit and Instagram sources, pre-selected within the per-platform limit; Facebook needs a group search", () => {
    setup();
    const run = h.ctx.aiResearch.createRun(CLIENT_PROMPT);
    expect(run.status).toBe('draft');
    expect(run.code).toMatch(/^AR-\d+$/);
    expect(run.plan.locations).toEqual(['Dubai', 'Abu Dhabi', 'Sharjah']);
    const reddit = run.sources.filter((s) => s.platform === 'reddit');
    expect(reddit.map((s) => s.target)).toEqual(expect.arrayContaining(['dubai', 'abudhabi', 'sharjah', 'UAE']));
    expect(reddit.every((s) => s.kind === 'reddit_search' && s.query.includes(' OR ') && s.origin === 'suggested' && s.access === 'UNKNOWN')).toBe(true);
    expect(run.sources.some((s) => s.platform === 'instagram' && s.kind === 'instagram_hashtag')).toBe(true);
    expect(run.sources.filter((s) => s.platform === 'facebook')).toHaveLength(0);
    for (const p of ['reddit', 'instagram'] as const) expect(run.sources.filter((s) => s.platform === p && s.selected).length).toBeLessThanOrEqual(run.plan.maxSourcesPerPlatform);
  });

  it('an empty prompt is refused with a clear message; an edited plan is kept and clamped', () => {
    setup();
    expect(() => h.ctx.aiResearch.createRun('   ')).toThrow(ValidationError);
    const run = h.ctx.aiResearch.createRun('apartments for rent in Dubai');
    const edited = h.ctx.aiResearch.updatePlan(run.id, { ...run.plan, lookbackDays: 3, platforms: ['reddit'] });
    expect(edited.plan.lookbackDays).toBe(3);
    expect(edited.plan.platforms).toEqual(['reddit']);
    expect(() => h.ctx.aiResearch.updatePlan(run.id, { ...run.plan, categories: [] })).toThrow(/at least one kind of lead/);
  });
});

describe('source discovery', () => {
  it('without a signed-in window only the suggestions exist (reported, never faked); signed in, found sources are added and scored', async () => {
    const { rd } = setup();
    const run = h.ctx.aiResearch.createRun('people looking to rent an apartment in Dubai, only on reddit');
    expect(await h.ctx.aiResearch.discoverSources(run.id, 'reddit')).toMatchObject({ outcome: 'suggested_only', added: 0 });
    await signIn(rd, 'reddit');
    const discovered: SourceDiscoveryRead = {
      outcome: 'OK',
      state: { state: 'CONNECTED', isAuthenticated: true, reason: 'fake', currentUrl: null, detectedAt: NOW },
      candidates: [candidate({}), candidate({ target: 'dubainsfw', access: 'NOT_ACCESSIBLE', relevance: 0, reason: 'adult-content community - never opened' })],
      detail: null
    };
    (rd as unknown as { discoverSources: () => Promise<SourceDiscoveryRead> }).discoverSources = async () => discovered;
    const r = await h.ctx.aiResearch.discoverSources(run.id, 'reddit');
    expect(r).toMatchObject({ outcome: 'discovered', added: 2 });
    const detail = h.ctx.aiResearch.get(run.id);
    const found = detail.sources.find((s) => s.target === 'DubaiRentals')!;
    const adult = detail.sources.find((s) => s.target === 'dubainsfw')!;
    expect(adult.selected).toBe(false);
    expect(() => h.ctx.aiResearch.setSourceSelected(adult.id, true)).toThrow(/cannot be read/);
    expect(h.ctx.aiResearch.setSourceSelected(found.id, true).sources.find((s) => s.id === found.id)!.selected).toBe(true);
    // Running discovery again does not duplicate sources or undo the operator's choices.
    expect((await h.ctx.aiResearch.discoverSources(run.id, 'reddit')).added).toBe(0);
    await expect(h.ctx.aiResearch.discoverSources(run.id, 'instagram')).rejects.toThrow(/not part of this research plan/);
  });

  it('Facebook group search results: private groups are visible but never pre-selectable; members and public groups are readable', () => {
    const plan = interpretResearchPrompt('Dubai apartments for rent');
    const groups = normalizeFacebookGroupResults(
      [
        { href: 'https://www.facebook.com/groups/dubaiflats/', name: 'Dubai Flats for Rent', lines: ['Public · 120K members · 30 posts a day', 'People looking for flats and rooms to rent in Dubai'] },
        { href: 'https://www.facebook.com/groups/123456789/?ref=search', name: 'UAE Property Seekers', lines: ['Private · 8.4K members', 'Join'] },
        { href: 'https://www.facebook.com/groups/9988/', name: 'Abu Dhabi Rentals', lines: ['Private · 3K members', 'Joined'] },
        { href: 'https://www.facebook.com/groups/feed/', name: 'Your feed', lines: [] }
      ],
      plan
    );
    expect(groups.map((g) => [g.target, g.access])).toEqual([
      ['dubaiflats', 'PUBLIC'],
      ['123456789', 'PRIVATE'],
      ['9988', 'MEMBER']
    ]);
    expect(groups[0]).toMatchObject({ audience: '120K members', url: 'https://www.facebook.com/groups/dubaiflats/' });
    expect(groups[0].relevance).toBeGreaterThan(groups[1].relevance - 1);
    expect(groups[1].reason).toMatch(/never joins/);
    expect(scoreSource(plan, 'Dubai agents only listings', null).reason).toMatch(/agents-only/);
  });

  it('suggested Instagram hashtags are never assumed to contain leads', () => {
    const plan = interpretResearchPrompt('new cafes opening in Dubai');
    const tags = suggestedSources(plan).filter((s) => s.platform === 'instagram');
    expect(tags.length).toBeGreaterThan(0);
    expect(tags.every((t) => t.access === 'UNKNOWN' && /each post is still checked/.test(t.reason))).toBe(true);
  });
});

describe('runs: honest statuses across platforms', () => {
  it('a platform that is not signed in, or has no selected source, is NOT examined and the run is PARTIAL, never COMPLETED', async () => {
    const { rd, ig } = setup();
    const run = h.ctx.aiResearch.createRun(CLIENT_PROMPT);
    await signIn(rd, 'reddit'); // Instagram stays signed out, Facebook has no group
    for (const s of run.sources.filter((x) => x.platform === 'reddit' && x.selected)) rd.sources.set(FakeSocialProvider.key({ target: s.target, query: s.query }), ok([rdPost('Looking for a 2BR apartment to rent in JVC, Dubai', 'Budget AED 90k, moving in December.', `p${s.id}`)]));
    // Facebook without a group is never skipped silently: the operator has to start without it explicitly.
    await expect(h.ctx.aiResearch.start(run.id)).rejects.toThrow(/Facebook is in the plan but not signed in/);
    await h.ctx.aiResearch.start(run.id, { skipPlatforms: ['facebook'] });
    await expect(h.ctx.aiResearch.start(run.id)).rejects.toBeInstanceOf(ConflictError);
    await h.ctx.aiResearch.waitForIdle();
    const done = h.ctx.aiResearch.get(run.id);
    const by = Object.fromEntries(done.platformResults.map((r) => [r.platform, r]));
    expect(by.reddit.outcome).toBe('completed');
    expect(by.instagram.outcome).toBe('not_connected');
    expect(by.instagram.detail).toMatch(/not examined/);
    expect(by.facebook.outcome).toBe('no_sources');
    expect(done.status).toBe('partial');
    expect(ig.reads).toHaveLength(0);
    // Diagnostics explain the run from stored records: examined -> relevant -> verified / unverified.
    const diag = Object.fromEntries(done.diagnostics.map((d) => [d.platform, d]));
    expect(diag.reddit).toMatchObject({ sourcesSelected: by.reddit.sourcesSelected, sourcesExamined: by.reddit.sourcesSelected, sourcesSkipped: 0, verifiedLeads: 0 });
    expect(diag.reddit.postsEncountered).toBeGreaterThanOrEqual(diag.reddit.postsParsed);
    expect(diag.reddit.propertyLeads).toBeGreaterThanOrEqual(1);
    expect(diag.reddit.relevantPosts).toBeGreaterThanOrEqual(diag.reddit.propertyLeads);
    expect(diag.reddit.unverifiedLeads).toBe(diag.reddit.propertyLeads + diag.reddit.businessLeads); // rules-only leads are never "verified"
    expect(diag.reddit.sources.length).toBe(by.reddit.sourcesSelected);
    expect(diag.instagram).toMatchObject({ sourcesExamined: 0, postsEncountered: 0 });
    expect(diag.instagram.restrictions.join(' ')).toMatch(/not examined/);
    expect(diag.facebook.restrictions.join(' ')).toMatch(/started without Facebook/);
    // The run's sources were read through disabled discovery sources: the platform's own daily list is not changed.
    expect(h.ctx.discovery.listSources().filter((s) => done.sources.some((x) => x.discoverySourceId === s.id)).every((s) => !s.enabled)).toBe(true);
    // Jobs carry the run code (Excel "Research run ID").
    const job = h.ctx.discovery.listJobs({ limit: 10 }).find((j) => j.params.researchRunCode === done.code)!;
    expect(researchRunOf(job)).toBe(done.code);
  });

  it('every selected source read on every platform in the plan -> COMPLETED; a security check -> RESTRICTED', async () => {
    const { rd } = setup();
    await signIn(rd, 'reddit');
    const run = h.ctx.aiResearch.createRun('people looking to rent an apartment in Dubai, only on reddit');
    for (const s of run.sources.filter((x) => x.selected)) rd.sources.set(FakeSocialProvider.key({ target: s.target, query: s.query }), ok([]));
    await h.ctx.aiResearch.start(run.id);
    await h.ctx.aiResearch.waitForIdle();
    expect(h.ctx.aiResearch.get(run.id).status).toBe('completed');

    const second = h.ctx.aiResearch.createRun('people looking to rent an apartment in Dubai, only on reddit');
    for (const s of second.sources.filter((x) => x.selected)) rd.sources.set(FakeSocialProvider.key({ target: s.target, query: s.query }), { outcome: 'BLOCKED', posts: [], seen: 0, detail: 'Reddit is showing a security check' });
    await h.ctx.aiResearch.start(second.id);
    await h.ctx.aiResearch.waitForIdle();
    const r = h.ctx.aiResearch.get(second.id);
    expect(r.status).toBe('restricted');
    expect(r.platformResults.find((p) => p.platform === 'reddit')!.outcome).toBe('restricted');
  });

  it('nothing selected cannot start; a prepared run can be cancelled; a run cannot survive a restart', async () => {
    setup();
    const run = h.ctx.aiResearch.createRun('people looking to rent an apartment in Dubai, only on reddit');
    for (const s of run.sources) h.ctx.aiResearch.setSourceSelected(s.id, false);
    await expect(h.ctx.aiResearch.start(run.id)).rejects.toThrow(/Select at least one source/);
    expect(h.ctx.aiResearch.cancel(run.id).status).toBe('cancelled');
    h.ctx.researchRepo.createRun({ prompt: 'x', plan: run.plan, status: 'draft', trigger: 'manual', savedSearchId: null, businessDate: '2026-10-26', at: NOW });
    const stuck = h.ctx.researchRepo.listRuns(1)[0];
    h.ctx.researchRepo.claimRun(stuck.id, NOW);
    const ctx = h.restart();
    expect(ctx.researchRepo.getRun(stuck.id)!.status).toBe('interrupted');
  });
});

describe('daily research (prepared, never run unattended)', () => {
  it('a saved daily research prepares one run per business day with yesterday\'s selected sources, waiting for review', async () => {
    setup();
    const run = h.ctx.aiResearch.createRun('people looking to rent an apartment in Dubai, only on reddit');
    const saved = h.ctx.aiResearch.saveDaily(run.id, { name: 'Dubai renters' });
    expect(saved).toMatchObject({ daily: true, enabled: true, name: 'Dubai renters' });
    const first = h.ctx.aiResearch.queueDaily('2026-10-27');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ status: 'awaiting_review', trigger: 'daily', savedSearchId: saved.id });
    expect(h.ctx.aiResearch.queueDaily('2026-10-27')).toHaveLength(0); // idempotent per day
    const prepared = h.ctx.aiResearch.get(first[0].id);
    expect(prepared.sources.filter((s) => s.selected).map((s) => s.target).sort()).toEqual(run.sources.filter((s) => s.selected).map((s) => s.target).sort());
    expect((h.ctx.redditProvider as FakeSocialProvider).reads).toHaveLength(0);
    h.ctx.aiResearch.setSavedEnabled(saved.id, false);
    expect(h.ctx.aiResearch.queueDaily('2026-10-28')).toHaveLength(0);
  });

  it('the daily scheduler prepares saved research even with automatic discovery off', async () => {
    setup();
    const run = h.ctx.aiResearch.createRun('people looking to rent an apartment in Dubai, only on reddit');
    h.ctx.aiResearch.saveDaily(run.id);
    expect(h.ctx.settings.get('discoveryEnabled')).toBe(false);
    expect(await h.ctx.discoveryScheduler.tick()).toBe('disabled');
    expect(h.ctx.aiResearch.overview().runs.filter((r) => r.status === 'awaiting_review')).toHaveLength(1);
  });

  it('each saved research is prepared at its own time; platforms and date window are kept; a bad time is refused', async () => {
    setup(); // 12:00 Dubai
    const run = h.ctx.aiResearch.createRun(CLIENT_PROMPT);
    const evening = h.ctx.aiResearch.saveDaily(run.id, { name: 'Evening', dailyTime: '18:30', platforms: ['reddit', 'instagram'], lookbackDays: 1 });
    expect(evening).toMatchObject({ dailyTime: '18:30', exportFolder: null });
    expect(evening.plan.platforms).toEqual(['instagram', 'reddit']);
    expect(evening.plan.lookbackDays).toBe(1);
    expect(() => h.ctx.aiResearch.saveDaily(run.id, { platforms: [] })).toThrow(/at least one platform/);
    await h.ctx.discoveryScheduler.tick();
    expect(h.ctx.aiResearch.overview().runs.filter((r) => r.trigger === 'daily')).toHaveLength(0); // not due yet
    h.clock.set('2026-10-26T14:31:00.000Z'); // 18:31 Dubai
    await h.ctx.discoveryScheduler.tick();
    const daily = h.ctx.aiResearch.overview().runs.filter((r) => r.trigger === 'daily');
    expect(daily).toHaveLength(1);
    expect(daily[0].status).toBe('awaiting_review'); // prepared only - nothing was read
    expect(h.ctx.aiResearch.updateSaved(evening.id, { dailyTime: null, exportFolder: '  ' })).toMatchObject({ dailyTime: null, exportFolder: null });
  });

  it('a completed daily run saves the day\'s workbook into the chosen folder (never overwriting); a manual run does not', async () => {
    const { rd } = setup();
    const { mkdtempSync, readdirSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'lp-daily-'));
    try {
      await signIn(rd, 'reddit');
      const run = h.ctx.aiResearch.createRun('people looking to rent an apartment in Dubai, only on reddit');
      for (const s of run.sources) rd.sources.set(FakeSocialProvider.key({ target: s.target, query: s.query }), ok([rdPost('Looking for a 2BR apartment to rent in JVC, Dubai', 'Budget AED 90k.', `d${s.id}`)]));
      await h.ctx.aiResearch.start(run.id);
      await h.ctx.aiResearch.waitForIdle();
      expect(readdirSync(dir)).toHaveLength(0); // manual run: no automatic file
      const saved = h.ctx.aiResearch.saveDaily(run.id, { exportFolder: dir });
      const [prepared] = h.ctx.aiResearch.queueDaily('2026-10-26');
      expect(prepared.savedSearchId).toBe(saved.id);
      await h.ctx.aiResearch.start(prepared.id);
      await h.ctx.aiResearch.waitForIdle();
      expect(h.ctx.aiResearch.get(prepared.id).status).toBe('completed');
      expect(readdirSync(dir)).toEqual(['LinkProspect-Leads-2026-10-26.xlsx']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Excel: new columns', () => {
  it('the workbook keeps five sheets and adds research run, confidence and announcement date columns', async () => {
    setup();
    const { buffer } = await h.ctx.reports.build({ from: '2026-10-26', to: '2026-10-26' });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Real Estate Leads', 'New Business Openings', 'High Priority Leads', 'Source Summary', 'Search History']);
    const header = (name: string): string[] => (wb.getWorksheet(name)!.getRow(1).values as unknown[]).slice(1).map(String);
    expect(header('Real Estate Leads')).toEqual(expect.arrayContaining(['Date discovered', 'Publication date', 'Publication time', 'Original post link', 'Evidence', 'Category', 'Emirate', 'Confidence', 'Research run ID']));
    expect(header('New Business Openings')).toEqual(expect.arrayContaining(['Publication date', 'Opening status', 'Confidence', 'Research run ID']));
    expect(header('Search History')).toContain('Research run ID');
  });
});
