import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/outreach-harness';
import { FakeSocialProvider, ok, rdPost } from './helpers/fake-social';
import { article, type FakeFacebookProvider } from './helpers/fake-facebook';
import type { SourceDiscoveryRead } from '../src/core/providers';
import type { ResearchPlan, ResearchSourceCandidate } from '../src/shared/types/research';
import { ConflictError, ValidationError } from '../src/core/errors';

/**
 * Facebook in a one-prompt research plan is never skipped silently: without a
 * selected group the app runs Facebook's own group search (signed in only),
 * lists the groups for review, and starts only once a group is selected or the
 * operator explicitly starts without Facebook. Scripted providers only: no
 * browser is launched and no platform is contacted.
 */

const NOW = '2026-10-26T08:00:00.000Z';
const PROMPT = 'People looking to rent an apartment in Dubai, on Facebook and Reddit';

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

const STATE = { state: 'CONNECTED' as const, isAuthenticated: true, reason: 'fake', currentUrl: null, detectedAt: NOW };

const group = (target: string, over: Partial<ResearchSourceCandidate> = {}): ResearchSourceCandidate => ({
  platform: 'facebook',
  kind: 'facebook_group',
  target,
  query: '',
  name: `Dubai Flats for Rent ${target}`,
  url: `https://www.facebook.com/groups/${target}/`,
  description: 'People looking for flats to rent in Dubai',
  access: 'PUBLIC',
  audience: '12K members',
  relevance: 90,
  reason: 'mentions apartment rent; names Dubai',
  origin: 'discovered',
  ...over
});

function setup(): { fb: FakeFacebookProvider; rd: FakeSocialProvider; searches: ResearchPlan[]; script: (r: Omit<SourceDiscoveryRead, 'state'> | (() => Promise<SourceDiscoveryRead>)) => void } {
  h = createHarness({ groqKey: null, nowIso: NOW });
  const fb = h.ctx.facebookProvider as unknown as FakeFacebookProvider;
  const searches: ResearchPlan[] = [];
  let next: () => Promise<SourceDiscoveryRead> = async () => ({ outcome: 'OK', state: STATE, candidates: [], detail: null });
  (fb as unknown as { discoverSources: (plan: ResearchPlan) => Promise<SourceDiscoveryRead> }).discoverSources = (plan) => {
    searches.push(plan);
    return next();
  };
  const script = (r: Omit<SourceDiscoveryRead, 'state'> | (() => Promise<SourceDiscoveryRead>)): void => {
    next = typeof r === 'function' ? r : async () => ({ ...r, state: STATE });
  };
  return { fb, rd: h.ctx.redditProvider as FakeSocialProvider, searches, script };
}

async function signInFacebook(fb: FakeFacebookProvider): Promise<void> {
  fb.signIn();
  await h.ctx.social.facebook.session.openLogin();
}

async function signInReddit(rd: FakeSocialProvider): Promise<void> {
  rd.signIn();
  await h.ctx.social.reddit.session.openLogin();
}

function scriptReddit(rd: FakeSocialProvider, runId: number): void {
  for (const s of h.ctx.aiResearch.get(runId).sources.filter((x) => x.platform === 'reddit')) {
    rd.sources.set(FakeSocialProvider.key({ target: s.target, query: s.query }), ok([rdPost('Looking for a 1BR apartment to rent in Dubai Marina', 'Budget AED 80k.', `r${s.id}`)]));
  }
}

describe('Facebook group discovery starts automatically', () => {
  it('signed in, no group: preparing the run searches Facebook once, lists the groups for review, and Start reads only the selected ones', async () => {
    const { fb, rd, searches, script } = setup();
    await signInFacebook(fb);
    await signInReddit(rd);
    script({ outcome: 'OK', candidates: [group('dubaiflats'), group('123456789', { access: 'PRIVATE', name: 'UAE Seekers', reason: 'private group - LinkProspect never joins groups' })], detail: null });

    const run = h.ctx.aiResearch.createRun(PROMPT);
    expect(run.plan.platforms).toEqual(expect.arrayContaining(['facebook', 'reddit']));
    expect(run.facebookGate.state).toBe('searching');
    // Starting while the group search runs is refused, never started without Facebook.
    await expect(h.ctx.aiResearch.start(run.id)).rejects.toBeInstanceOf(ConflictError);
    await h.ctx.aiResearch.waitForIdle();
    expect(searches).toHaveLength(1);

    const found = h.ctx.aiResearch.get(run.id);
    const fbSources = found.sources.filter((s) => s.platform === 'facebook');
    expect(fbSources.map((s) => [s.target, s.access, s.selected])).toEqual([
      ['dubaiflats', 'PUBLIC', true],
      ['123456789', 'PRIVATE', false]
    ]);
    expect(found.facebookGate).toMatchObject({ state: 'ready', groups: 2, readable: 1, selected: 1 });
    expect(found.status).toBe('draft'); // nothing was read: the groups wait for review
    expect(fb.reads).toHaveLength(0);

    // The operator reviews: unticking every group asks for a choice instead of skipping Facebook.
    const only = fbSources.find((s) => s.target === 'dubaiflats')!;
    expect(h.ctx.aiResearch.setSourceSelected(only.id, false).facebookGate.state).toBe('needs_selection');
    await expect(h.ctx.aiResearch.start(run.id)).rejects.toThrow(/none is selected/);
    h.ctx.aiResearch.setSourceSelected(only.id, true);

    fb.groups.set('dubaiflats', { outcome: 'OK', articles: [article('Looking for a 2BR apartment to rent in JLT Dubai, budget 100k', 'p1', '2h', 'dubaiflats')], detail: null });
    scriptReddit(rd, run.id);
    expect((await h.ctx.aiResearch.start(run.id)).status).toBe('running');
    await h.ctx.aiResearch.waitForIdle();
    const done = h.ctx.aiResearch.get(run.id);
    expect(fb.reads).toEqual(['dubaiflats']); // the private group is never opened
    expect(done.platformResults.find((r) => r.platform === 'facebook')!.outcome).toBe('completed');
    expect(searches).toHaveLength(1); // not searched again at Start
  });

  it('a run prepared while Facebook was signed out searches when Start is pressed after signing in, and does not start yet', async () => {
    const { fb, rd, searches, script } = setup();
    await signInReddit(rd);
    const run = h.ctx.aiResearch.createRun(PROMPT);
    expect(run.facebookGate.state).toBe('not_connected');
    expect(searches).toHaveLength(0);

    await signInFacebook(fb);
    expect(h.ctx.aiResearch.get(run.id).facebookGate.state).toBe('not_searched');
    script({ outcome: 'OK', candidates: [group('dxbrentals')], detail: null });
    const r = await h.ctx.aiResearch.start(run.id);
    expect(r.status).toBe('draft');
    expect(r.facebookGate.state).toBe('searching');
    await h.ctx.aiResearch.waitForIdle();
    expect(searches).toHaveLength(1);
    expect(h.ctx.aiResearch.get(run.id).facebookGate.state).toBe('ready');
    expect(fb.reads).toHaveLength(0);
    expect((h.ctx.redditProvider as FakeSocialProvider).reads).toHaveLength(0);
  });

  it('not signed in: Start refuses with the reason; only an explicit "start without Facebook" runs, and the result says why Facebook was not examined', async () => {
    const { rd, searches } = setup();
    await signInReddit(rd);
    const run = h.ctx.aiResearch.createRun(PROMPT);
    scriptReddit(rd, run.id);
    await expect(h.ctx.aiResearch.start(run.id)).rejects.toThrow(/Facebook is in the plan but not signed in/);
    await expect(h.ctx.aiResearch.start(run.id)).rejects.toBeInstanceOf(ValidationError);
    expect(searches).toHaveLength(0);

    expect((await h.ctx.aiResearch.start(run.id, { skipPlatforms: ['facebook'] })).status).toBe('running');
    await h.ctx.aiResearch.waitForIdle();
    const done = h.ctx.aiResearch.get(run.id);
    const fbResult = done.platformResults.find((r) => r.platform === 'facebook')!;
    expect(fbResult.outcome).toBe('no_sources');
    expect(fbResult.detail).toMatch(/You started without Facebook/);
    expect(done.status).toBe('partial'); // never COMPLETED with Facebook unread
    expect(h.ctx.activity.list({ limit: 50, offset: 0 }).items.some((a) => a.action === 'AI_RESEARCH_STARTED' && /without Facebook \(your choice\)/.test(a.summary))).toBe(true);
  });

  it('no readable group found, or Facebook stops the search: a clear explanation, nothing is bypassed', async () => {
    const { fb, rd, script } = setup();
    await signInFacebook(fb);
    await signInReddit(rd);
    script({ outcome: 'OK', candidates: [group('555', { access: 'PRIVATE' })], detail: null });
    const none = h.ctx.aiResearch.createRun(PROMPT);
    await h.ctx.aiResearch.waitForIdle();
    const gate = h.ctx.aiResearch.get(none.id).facebookGate;
    expect(gate.state).toBe('none_found');
    expect(gate.message).toMatch(/found no readable group/);
    expect(gate.message).toMatch(/never joins groups/);
    await expect(h.ctx.aiResearch.start(none.id)).rejects.toThrow(/found no readable group/);

    script({ outcome: 'BLOCKED', candidates: [], detail: 'Facebook is showing a security check' });
    const blocked = h.ctx.aiResearch.createRun(PROMPT);
    await h.ctx.aiResearch.waitForIdle();
    const g2 = h.ctx.aiResearch.get(blocked.id).facebookGate;
    expect(g2.state).toBe('restricted');
    expect(g2.message).toMatch(/security check/);
    expect(g2.message).toMatch(/never bypasses/);
    expect(fb.reads).toHaveLength(0);
  });

  it("groups already on the operator's Facebook list are used (no search) and never duplicated by a later search", async () => {
    const { fb, rd, searches, script } = setup();
    await signInFacebook(fb);
    await signInReddit(rd);
    h.ctx.discoveryRepo.addSource({ platform: 'facebook', kind: 'facebook_group', name: 'Dubai Flats for Rent', target: 'dubaiflats', query: null });
    const run = h.ctx.aiResearch.createRun(PROMPT);
    expect(run.facebookGate.state).toBe('ready');
    expect(searches).toHaveLength(0);
    expect(run.sources.filter((s) => s.platform === 'facebook').map((s) => [s.target, s.selected])).toEqual([['dubaiflats', true]]);

    script({ outcome: 'OK', candidates: [group('dubaiflats'), group('dxbrooms')], detail: null });
    expect(await h.ctx.aiResearch.discoverSources(run.id, 'facebook')).toMatchObject({ outcome: 'discovered', added: 1 });
    expect(h.ctx.aiResearch.get(run.id).sources.filter((s) => s.platform === 'facebook' && s.target === 'dubaiflats')).toHaveLength(1);
    // The run reads through the existing discovery source, not a copy.
    fb.groups.set('dubaiflats', { outcome: 'OK', articles: [], detail: null });
    fb.groups.set('dxbrooms', { outcome: 'OK', articles: [], detail: null });
    scriptReddit(rd, run.id);
    await h.ctx.aiResearch.start(run.id);
    await h.ctx.aiResearch.waitForIdle();
    expect(h.ctx.discoveryRepo.listSources().filter((s) => s.platform === 'facebook' && s.target === 'dubaiflats')).toHaveLength(1);
  });

  it('daily research never searches Facebook by itself: the prepared run waits, and searching happens only when the operator presses Start', async () => {
    const { fb, rd, searches } = setup();
    await signInReddit(rd);
    const run = h.ctx.aiResearch.createRun(PROMPT);
    h.ctx.aiResearch.saveDaily(run.id);
    await signInFacebook(fb);
    const [prepared] = h.ctx.aiResearch.queueDaily('2026-10-27');
    expect(prepared.status).toBe('awaiting_review');
    expect(h.ctx.aiResearch.get(prepared.id).facebookGate.state).toBe('not_searched');
    expect(searches).toHaveLength(0);
  });
});
