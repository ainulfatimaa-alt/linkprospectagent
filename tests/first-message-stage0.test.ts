import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, JANE, type Harness } from './helpers/outreach-harness';
import { validateFirstMessage, type FirstMessageRejectionCode } from '../src/core/outreach/first-message.validation';
import { buildFirstMessageGrounding, MIN_DAYS_FOR_DURATION_CLAIM } from '../src/core/outreach/first-message.grounding';
import { buildFirstMessagePrompt, FIRST_MESSAGE_SYSTEM } from '../src/core/groq/prompts/first-message';
import { DraftRejectedError, DraftNotAllowedError } from '../src/core/outreach/first-message.service';
import { DEFAULT_PERSONA } from '../src/shared/schemas/persona.schema';
import type { ProspectRecord } from '../src/shared/types/prospect';

const NOW = new Date('2026-09-15T08:00:00.000Z');
const RULES = { minChars: 60, maxChars: 500, maxParagraphs: 3, allowEmoji: false, prohibitedWording: [] };
const PERSONA = {
  ...DEFAULT_PERSONA,
  senderName: 'Sam Owner',
  companyName: 'LinkProspects',
  role: 'Advisor',
  targetCustomer: 'Founders and decision-makers',
  ctaRules: 'Prefer "Open to a quick call?"',
  rawPersonaText: 'Primary offer: telesales and lead-generation services. Capabilities: VOIP dialer, verified prospect data, dashboards.'
};

function prospectOf(overrides: Partial<ProspectRecord> = {}): ProspectRecord {
  return {
    id: 1,
    linkedinProfileUrl: 'https://www.linkedin.com/in/alex-morgan-test-123',
    firstName: 'Alex',
    lastName: 'Morgan',
    fullName: 'Alex Morgan',
    companyName: '',
    jobTitle: 'Architect | Regional Sales Lead',
    industry: '',
    location: '',
    notes: '',
    source: 'connection',
    status: 'new',
    conversationStage: 0,
    lastAction: null,
    lastActionAt: null,
    doNotContact: false,
    doNotContactReason: null,
    requiresReview: false,
    reviewReason: null,
    connectionId: 1,
    createdAt: '',
    updatedAt: '',
    ...overrides
  };
}

const OLD = '2026-03-01'; // 198 days before NOW
const RECENT = '2026-08-31'; // 15 days before NOW

function check(text: string, opts: { connectedOn?: string | null; prospect?: ProspectRecord; claims?: { prospectFactsUsed: string[]; inferredClaims: string[] } } = {}) {
  const prospect = opts.prospect ?? prospectOf();
  const grounding = buildFirstMessageGrounding(prospect, opts.connectedOn === undefined ? OLD : opts.connectedOn, NOW);
  return validateFirstMessage(text, prospect, PERSONA, RULES, { grounding, claims: opts.claims ?? { prospectFactsUsed: ['firstName'], inferredClaims: [] } });
}

describe('stage-0 grounding (verified connection date)', () => {
  it('allows duration wording only for connections older than the threshold; unknown/invalid/future dates never do', () => {
    expect(MIN_DAYS_FOR_DURATION_CLAIM).toBe(60);
    expect(buildFirstMessageGrounding(prospectOf(), OLD, NOW)).toMatchObject({ connectedOn: OLD, daysConnected: 198, durationClaimAllowed: true });
    expect(buildFirstMessageGrounding(prospectOf(), RECENT, NOW)).toMatchObject({ connectedOn: RECENT, daysConnected: 15, durationClaimAllowed: false });
    expect(buildFirstMessageGrounding(prospectOf(), null, NOW)).toMatchObject({ connectedOn: null, daysConnected: null, durationClaimAllowed: false });
    expect(buildFirstMessageGrounding(prospectOf(), 'yesterday', NOW)).toMatchObject({ connectedOn: null, durationClaimAllowed: false });
    expect(buildFirstMessageGrounding(prospectOf(), '2027-01-01', NOW)).toMatchObject({ connectedOn: null, durationClaimAllowed: false });
    const g = buildFirstMessageGrounding(prospectOf(), OLD, NOW);
    expect(g.facts).toEqual({ firstName: 'Alex', lastName: 'Morgan', fullName: 'Alex Morgan', jobTitle: 'Architect | Regional Sales Lead', connectedOn: OLD });
  });
});

describe('stage-0 validator - PASS', () => {
  const passes: [string, string, { connectedOn?: string | null; prospect?: ProspectRecord }][] = [
    ['known older connection, duration wording', 'Hi Alex, we\'ve been connected for a while but haven\'t really had a chance to chat. How are things going?', {}],
    ['missing connection date, neutral wording', 'Hi Alex, we\'ve been connected here but haven\'t properly spoken before. How have things been?', { connectedOn: null }],
    ['recent connection, neutral wording', 'Hi Alex, we are connected on here but never got around to saying hello. How are things going on your side?', { connectedOn: RECENT }],
    ['simple factual conversational opener', 'Hi Alex, we haven\'t spoken before even though we\'re connected here. Hope things are going well with you?', { connectedOn: null }],
    ['broad compliment backed by a verified job title', 'Hi Alex, we\'ve been connected for some time and I keep being impressed by your experience. How are things going on your side?', {}]
  ];
  for (const [label, text, opts] of passes) {
    it(`passes: ${label}`, () => {
      const r = check(text, opts);
      expect(r.problems).toEqual([]);
      expect(r.ok).toBe(true);
    });
  }
});

describe('stage-0 validator - REJECT', () => {
  const rejects: [string, string, FirstMessageRejectionCode, { connectedOn?: string | null; prospect?: ProspectRecord }][] = [
    ['hedged inferred pain point', 'Hi Alex, we\'ve been connected for a while. You likely balance design and revenue goals. How are things going?', 'INFERRED_CLAIM', {}],
    ['hedged inferred workload', 'Hi Alex, we\'ve been connected for a while. You probably deal with a lot of prospects. How are things going?', 'INFERRED_CLAIM', {}],
    ['"I imagine" guess', 'Hi Alex, we\'ve been connected for a while and I imagine you are flat out these days. How are things going?', 'INFERRED_CLAIM', {}],
    ['service pitch (lead generation)', 'Hi Alex, we\'ve been connected for a while. I help founders streamline lead generation and telesales. How are things going?', 'SERVICE_PITCH', {}],
    ['service pitch (telesales)', 'Hi Alex, we\'ve been connected for a while. We provide telesales services to companies in the region. How are things going?', 'SERVICE_PITCH', {}],
    ['company name', 'Hi Alex, we\'ve been connected for a while. I am with LinkProspects these days. How are things going on your side?', 'SERVICE_PITCH', {}],
    ['call CTA', 'Hi Alex, we\'ve been connected for a while but never spoke. Open to a quick call?', 'COMMERCIAL_CTA', {}],
    ['meeting CTA', 'Hi Alex, we\'ve been connected for a while but never spoke. Shall we book a short meeting next week?', 'COMMERCIAL_CTA', {}],
    ['generic benefit claim', 'Hi Alex, we\'ve been connected for a while. We can help you focus on growth. How are things going on your side?', 'UNSUPPORTED_BENEFIT_CLAIM', {}],
    ['duration claim with no connection date', 'Hi Alex, we\'ve been connected for a while but haven\'t really had a chance to chat. How are things going?', 'UNSUPPORTED_DURATION_CLAIM', { connectedOn: null }],
    ['duration claim on a recent connection', 'Hi Alex, we\'ve been connected for some time but never really spoke. How are things going?', 'UNSUPPORTED_DURATION_CLAIM', { connectedOn: RECENT }],
    ['invented achievement', 'Hi Alex, we\'ve been connected for a while and congrats on the recent expansion. How are things going?', 'UNSUPPORTED_ACHIEVEMENT', {}],
    ['compliment on results', 'Hi Alex, we\'ve been connected for a while and I am impressed by your results. How are things going?', 'UNSUPPORTED_ACHIEVEMENT', {}],
    ['role reference without a job title on record', 'Hi Alex, we\'ve been connected for a while. As an architect you must see a lot of projects. How are things going?', 'UNSUPPORTED_PERSONALIZATION', { prospect: prospectOf({ jobTitle: '' }) }],
    ['company reference without a company on record', 'Hi Alex, we\'ve been connected for a while. How are things going at Skyline Builders these days?', 'UNSUPPORTED_PERSONALIZATION', {}],
    ['location without a location on record', 'Hi Alex, we\'ve been connected for a while. How are things going for you in Dubai?', 'UNSUPPORTED_PERSONALIZATION', {}],
    ['compliment with no role/company/industry on record', 'Hi Alex, we are connected here and I keep being impressed by your experience. How are things going?', 'UNSUPPORTED_PERSONALIZATION', { connectedOn: null, prospect: prospectOf({ jobTitle: '' }) }]
  ];
  for (const [label, text, code, opts] of rejects) {
    it(`rejects: ${label} -> ${code}`, () => {
      const r = check(text, opts);
      expect(r.ok).toBe(false);
      expect(r.codes).toContain(code);
    });
  }

  it('rejects when the model itself reports an inferred claim, even if the text looks clean', () => {
    const r = check('Hi Alex, we\'ve been connected for a while but never really spoke. How are things going?', { claims: { prospectFactsUsed: ['firstName'], inferredClaims: ['Alex is busy'] } });
    expect(r.ok).toBe(false);
    expect(r.codes).toEqual(['MODEL_REPORTED_INFERENCE']);
  });

  it('rejects when the model cites a fact that is not in the supplied context', () => {
    const r = check('Hi Alex, we\'ve been connected for a while but never really spoke. How are things going?', { claims: { prospectFactsUsed: ['firstName', 'companyName'], inferredClaims: [] } });
    expect(r.ok).toBe(false);
    expect(r.codes).toEqual(['UNSUPPORTED_PERSONALIZATION']);
    expect(r.problems.join(' ')).toMatch(/companyName/);
    const unknownKey = check('Hi Alex, we\'ve been connected for a while but never really spoke. How are things going?', { claims: { prospectFactsUsed: ['favouriteColour'], inferredClaims: [] } });
    expect(unknownKey.ok).toBe(false);
  });

  it('the accidental service drafts from the strategy change are all rejected deterministically', () => {
    const munea = 'Hi Munea, as an architect and area sales manager you likely balance design and revenue goals. I help UAE founders streamline lead generation and telesales so you can focus on growth without added overhead. Open to a quick call?';
    const r = check(munea, { connectedOn: RECENT, prospect: prospectOf({ firstName: 'Munea', lastName: 'Alaineh', fullName: 'Munea Alaineh', jobTitle: 'Architect | Area Sales Manager' }) });
    expect(r.ok).toBe(false);
    expect(r.codes).toEqual(expect.arrayContaining(['INFERRED_CLAIM', 'SERVICE_PITCH', 'COMMERCIAL_CTA', 'UNSUPPORTED_BENEFIT_CLAIM']));
  });
});

describe('stage-0 prompt', () => {
  it('is conversation-first and withholds the company, offer, capabilities and CTA from the model', () => {
    const grounding = buildFirstMessageGrounding(prospectOf(), RECENT, NOW);
    const prompt = buildFirstMessagePrompt({ prospect: prospectOf(), persona: PERSONA, rules: RULES, grounding });
    expect(FIRST_MESSAGE_SYSTEM).toMatch(/NOT to sell anything/);
    expect(FIRST_MESSAGE_SYSTEM).toMatch(/Do not mention the sender's company, services, offer, capabilities/);
    expect(FIRST_MESSAGE_SYSTEM).toMatch(/prospectFactsUsed/);
    expect(FIRST_MESSAGE_SYSTEM).toMatch(/inferredClaims/);
    for (const forbidden of ['LinkProspects', 'telesales', 'lead-generation', 'VOIP', 'dashboards', 'quick call', 'Advisor', 'Founders and decision-makers']) expect(prompt).not.toContain(forbidden);
    expect(prompt).toContain('Sam Owner');
    expect(prompt).toContain('"connectedOn": "2026-08-31"');
    expect(prompt).toMatch(/NOT ALLOWED: the connection is recent/);
    const old = buildFirstMessagePrompt({ prospect: prospectOf(), persona: PERSONA, rules: RULES, grounding: buildFirstMessageGrounding(prospectOf(), OLD, NOW) });
    expect(old).toMatch(/ALLOWED: the connection is old enough/);
    const unknown = buildFirstMessagePrompt({ prospect: prospectOf(), persona: PERSONA, rules: RULES, grounding: buildFirstMessageGrounding(prospectOf(), null, NOW) });
    expect(unknown).toMatch(/connection date is unknown/);
  });
});

describe('stage-0 pipeline: rejection state machine, sendability, duplicates, counters', () => {
  let h: Harness;
  beforeEach(() => {
    h = createHarness({ nowIso: '2026-09-14T08:00:00.000Z' });
  });
  afterEach(async () => {
    await h.cleanup();
  });

  /** A prospect created from an existing connection with a verified connectedOn. */
  function connectedProspect(connectedOn: string | null) {
    const { record } = h.ctx.connectionRepo.upsert({ linkedinProfileUrl: JANE.linkedinProfileUrl, fullName: JANE.fullName, firstName: JANE.firstName, lastName: JANE.lastName, headline: JANE.jobTitle, companyName: JANE.companyName, connectedOn, syncedAt: '2026-09-14T00:00:00.000Z' });
    const p = h.ctx.prospects.create({ ...JANE, source: 'connection' });
    h.ctx.connectionRepo.linkProspect(record.id, p.id);
    return { prospect: h.ctx.prospects.get(p.id), connection: h.ctx.connectionRepo.get(record.id)! };
  }

  it('grounds the prompt with the verified connectedOn and persists the model-reported facts on the draft', async () => {
    const { prospect } = connectedProspect('2026-01-10');
    h.groq.queue.push(FakeGroq.goodDraft({ message: 'Hi Jane, we\'ve been connected for a while but never really had a chance to chat. How are things going on your side?', prospectFactsUsed: ['firstName', 'connectedOn'] }));
    const m = await h.ctx.firstMessages.draft(prospect.id);
    expect(m.status).toBe('draft');
    expect(m.generation).toMatchObject({ connectedOn: '2026-01-10', durationClaimAllowed: true, prospectFactsUsed: ['firstName', 'connectedOn'], inferredClaims: [] });
    const userPrompt = (h.groq.calls[0].body as { messages: { content: string }[] }).messages[1].content;
    expect(userPrompt).toContain('"connectedOn": "2026-01-10"');
    expect(userPrompt).toMatch(/ALLOWED: the connection is old enough/);
  });

  it('a pitch draft is rejected (FIRST_MESSAGE_DRAFT_REJECTED with codes), retried once with the problems fed back, then fails without ever becoming a row', async () => {
    const { prospect } = connectedProspect('2026-08-31');
    const pitch = FakeGroq.goodDraft({ message: 'Hi Jane, I help founders streamline lead generation. Open to a quick call?', prospectFactsUsed: ['firstName'] });
    h.groq.queue.push(pitch, pitch);
    const err = await h.ctx.firstMessages.draft(prospect.id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DraftRejectedError);
    expect((err as DraftRejectedError).codes).toEqual(expect.arrayContaining(['SERVICE_PITCH', 'COMMERCIAL_CTA']));
    expect(h.groq.calls).toHaveLength(2);
    expect(JSON.stringify(h.groq.calls[1].body)).toMatch(/previous attempt was rejected/);
    expect(h.ctx.messageRepo.currentFirstMessage(prospect.id)).toBeNull();
    const rejected = h.ctx.activity.forEntity('prospect', prospect.id).filter((a) => a.action === 'FIRST_MESSAGE_DRAFT_REJECTED');
    expect(rejected).toHaveLength(2);
    expect(rejected[0].metadata).toMatchObject({ codes: expect.arrayContaining(['SERVICE_PITCH']) });
    expect(h.ctx.prospects.get(prospect.id).status).toBe('new');
  });

  it('a duration claim is rejected for a recent connection and for an unknown date; the model cannot override it with inferredClaims=[]', async () => {
    const recent = connectedProspect('2026-08-31');
    const claim = FakeGroq.goodDraft({ message: 'Hi Jane, we\'ve been connected for a while but never really spoke. How are things going on your side?' });
    h.groq.queue.push(claim, claim);
    const err = await h.ctx.firstMessages.draft(recent.prospect.id).catch((e: unknown) => e);
    expect((err as DraftRejectedError).codes).toEqual(['UNSUPPORTED_DURATION_CLAIM']);
    const unknown = h.ctx.prospects.create({ ...JANE, linkedinProfileUrl: 'https://www.linkedin.com/in/bob-b', firstName: 'Bob', lastName: 'B', fullName: 'Bob B' });
    const bobClaim = FakeGroq.goodDraft({ message: 'Hi Bob, we\'ve been connected for some time but never really spoke. How are things going on your side?' });
    h.groq.queue.push(bobClaim, bobClaim);
    const err2 = await h.ctx.firstMessages.draft(unknown.id).catch((e: unknown) => e);
    expect((err2 as DraftRejectedError).codes).toEqual(['UNSUPPORTED_DURATION_CLAIM']);
  });

  it('non-empty inferredClaims from the model rejects the draft even when the text passes every regex', async () => {
    const { prospect } = connectedProspect('2026-01-10');
    const sneaky = FakeGroq.goodDraft({ inferredClaims: ['Jane is probably hiring'] });
    h.groq.queue.push(sneaky, sneaky);
    const err = await h.ctx.firstMessages.draft(prospect.id).catch((e: unknown) => e);
    expect((err as DraftRejectedError).codes).toEqual(['MODEL_REPORTED_INFERENCE']);
  });

  it('rejectCurrentDraft withdraws a stored draft through the state machine: kept for audit, never sendable, not superseded, prospect back to new', async () => {
    await connect(h);
    const { prospect } = connectedProspect('2026-01-10');
    const stored = await h.ctx.firstMessages.draft(prospect.id);
    expect(h.ctx.prospects.get(prospect.id).status).toBe('queued');

    const rejected = h.ctx.firstMessages.rejectCurrentDraft(prospect.id, 'OUTREACH_STRATEGY_CHANGED', 'Service-oriented draft withdrawn after the conversation-first strategy change.');
    expect(rejected.id).toBe(stored.id);
    expect(rejected.status).toBe('rejected');
    expect(rejected.errorCode).toBe('OUTREACH_STRATEGY_CHANGED');
    expect(rejected.messageText).toBe(stored.messageText); // body preserved for audit
    expect(h.ctx.prospects.get(prospect.id).status).toBe('new');
    const act = h.ctx.activity.forEntity('prospect', prospect.id)[0];
    expect(act.action).toBe('FIRST_MESSAGE_DRAFT_REJECTED');
    expect(act.metadata).toMatchObject({ messageId: stored.id, reasonCode: 'OUTREACH_STRATEGY_CHANGED', previousStatus: 'draft' });

    // Send Now is blocked before the browser is touched; nothing counted.
    const send = await h.ctx.sending.sendFirstMessage(prospect.id, 'manual');
    expect(send.outcome).toBe('BLOCKED');
    expect(send.code).toBe('DRAFT_NOT_SENDABLE');
    expect(h.provider.sendCalls).toHaveLength(0);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(0);

    // Cannot be rejected twice, cannot be marked failed/sent by re-sending; a fresh draft becomes v2 and the rejected row stays rejected.
    expect(() => h.ctx.firstMessages.rejectCurrentDraft(prospect.id, 'X', 'again')).toThrow(DraftNotAllowedError);
    h.groq.queue.push(FakeGroq.goodDraft({ message: 'Hi Jane, we have been connected for a while now but never really spoke. Hope all is going well on your side?', prospectFactsUsed: ['firstName', 'connectedOn'] }));
    const v2 = await h.ctx.firstMessages.draft(prospect.id);
    expect(v2.version).toBe(2);
    expect(h.ctx.messageRepo.listVersions(prospect.id).map((v) => [v.version, v.status])).toEqual([
      [2, 'draft'],
      [1, 'rejected']
    ]);
    expect(h.ctx.messageRepo.currentFirstMessage(prospect.id)!.id).toBe(v2.id);
  });

  it('a valid conversation-first draft still sends through the guarded path exactly once, counts once and is duplicate-protected', async () => {
    await connect(h);
    const { prospect } = connectedProspect('2026-01-10');
    await h.ctx.firstMessages.draft(prospect.id);
    const r = await h.ctx.sending.sendFirstMessage(prospect.id, 'manual');
    expect(r.outcome).toBe('CONFIRMED');
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.provider.sendCalls[0].body).toBe(FakeGroq.goodDraft().message);
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(1);
    expect(ramp.firstMessagesSentToday).toBe(1);
    expect(ramp.followUpsSentToday).toBe(0);
    expect(h.ctx.prospects.get(prospect.id).conversationStage).toBe(1);
    h.clock.advance(600_000);
    const again = await h.ctx.sending.sendFirstMessage(prospect.id, 'manual');
    expect(again.outcome).toBe('BLOCKED');
    expect(h.provider.sendCalls).toHaveLength(1);
    expect(h.ctx.dailyCounter.getStatus(h.clock.now).messagesSentToday).toBe(1);
  });
});
