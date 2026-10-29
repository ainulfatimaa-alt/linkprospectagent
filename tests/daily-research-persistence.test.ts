import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/outreach-harness';
import type { FakeSocialProvider } from './helpers/fake-social';
import type { AppContext } from '../src/core/app-context';

/**
 * Daily research across an app restart (migration 017 + the daily scheduler):
 * the saved prompt, time and Excel folder survive, a day's run is prepared
 * once (never twice, even after a restart), nothing is read until the
 * operator presses Start, and a run that could not read anything says what to
 * do. Scripted providers and a temporary database only.
 */

const NOW = '2026-10-26T08:00:00.000Z'; // 12:00 Dubai
const PROMPT = 'people looking to rent an apartment in Dubai, only on reddit';

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

describe('daily research survives a restart', () => {
  it('saved prompt, time and folder persist; the day is prepared once, before and after a restart; nothing is read', async () => {
    h = createHarness({ groqKey: null, nowIso: NOW });
    const run = h.ctx.aiResearch.createRun(PROMPT);
    const saved = h.ctx.aiResearch.saveDaily(run.id, { name: 'Dubai renters', dailyTime: '12:30', exportFolder: 'C:\\Reports\\Daily' });

    let ctx: AppContext = h.restart();
    const [after] = ctx.aiResearch.overview().saved;
    expect(after).toMatchObject({ id: saved.id, name: 'Dubai renters', prompt: PROMPT, daily: true, enabled: true, dailyTime: '12:30', exportFolder: 'C:\\Reports\\Daily' });
    expect(after.plan).toEqual(saved.plan);

    // 12:00 Dubai: not due yet. 12:31: prepared once.
    await ctx.discoveryScheduler.tick();
    expect(ctx.aiResearch.overview().runs.filter((r) => r.trigger === 'daily')).toHaveLength(0);
    h.clock.set('2026-10-26T08:31:00.000Z');
    await ctx.discoveryScheduler.tick();
    await ctx.discoveryScheduler.tick();
    const prepared = ctx.aiResearch.overview().runs.filter((r) => r.trigger === 'daily');
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).toMatchObject({ status: 'awaiting_review', businessDate: '2026-10-26', savedSearchId: saved.id });

    // Restart the same day: the prepared run is still waiting, and no second run is prepared.
    ctx = h.restart();
    await ctx.discoveryScheduler.tick();
    const again = ctx.aiResearch.overview().runs.filter((r) => r.trigger === 'daily');
    expect(again.map((r) => [r.id, r.status])).toEqual([[prepared[0].id, 'awaiting_review']]);
    expect(ctx.aiResearch.queueDaily('2026-10-26')).toHaveLength(0);
    expect(ctx.aiResearch.overview().saved[0].lastQueuedDate).toBe('2026-10-26');
    // The database refuses a duplicate daily run outright.
    expect(ctx.researchRepo.createRun({ prompt: PROMPT, plan: saved.plan, status: 'awaiting_review', trigger: 'daily', savedSearchId: saved.id, businessDate: '2026-10-26', at: NOW })).toBeNull();
    expect((ctx.redditProvider as FakeSocialProvider).reads).toHaveLength(0);
  });

  it('a prepared run that cannot read anything ends FAILED with an actionable reason, not a silent success', async () => {
    h = createHarness({ groqKey: null, nowIso: NOW });
    const run = h.ctx.aiResearch.createRun(PROMPT);
    h.ctx.aiResearch.saveDaily(run.id);
    const [prepared] = h.ctx.aiResearch.queueDaily('2026-10-26');
    const detail = h.ctx.aiResearch.get(prepared.id);
    expect(detail.status).toBe('awaiting_review');
    await h.ctx.aiResearch.start(prepared.id); // Reddit is not signed in
    await h.ctx.aiResearch.waitForIdle();
    const done = h.ctx.aiResearch.get(prepared.id);
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/Reddit is not signed in .*Connect it and run the research again/);
  });
});
