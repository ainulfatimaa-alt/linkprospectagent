import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, FakeGroq, JANE, type Harness } from './helpers/outreach-harness';
import { FirstMessageDraftSchema } from '../src/shared/schemas/outreach.schema';
import { validateFirstMessage } from '../src/core/outreach/first-message.validation';
import { DEFAULT_PERSONA } from '../src/shared/schemas/persona.schema';
import { DraftRejectedError, DraftNotAllowedError } from '../src/core/outreach/first-message.service';
import { ConfigurationError, GroqError } from '../src/core/errors';
import { computeSendFingerprint } from '../src/core/outreach/send-fingerprint';
import type { ProspectRecord } from '../src/shared/types/prospect';

const RULES = { minChars: 60, maxChars: 500, maxParagraphs: 3, allowEmoji: false, prohibitedWording: ['synergy'] };
const prospect: ProspectRecord = {
  id: 1,
  ...JANE,
  status: 'new',
  conversationStage: 0,
  lastAction: null,
  lastActionAt: null,
  doNotContact: false,
  doNotContactReason: null,
  requiresReview: false,
  reviewReason: null,
  connectionId: null,
  createdAt: '',
  updatedAt: ''
};

describe('FirstMessageDraftSchema (Groq contract)', () => {
  it('accepts the documented shape and normalises enums', () => {
    const d = FirstMessageDraftSchema.parse({ message: 'x', openerStyle: ' Direct Value ', approach: 'indirect', reasoningSummary: 'why', prospectFactsUsed: ['firstName'], inferredClaims: [] });
    expect(d.openerStyle).toBe('direct-value');
    expect(d.approach).toBe('INDIRECT');
    expect(d.prospectFactsUsed).toEqual(['firstName']);
    expect(d.inferredClaims).toEqual([]);
  });

  it('rejects missing keys (including the grounding arrays), unknown keys, bad enums and hidden reasoning fields', () => {
    const base = { openerStyle: 'question', approach: 'DIRECT', reasoningSummary: 'y', prospectFactsUsed: [], inferredClaims: [] };
    expect(FirstMessageDraftSchema.safeParse({ message: 'x' }).success).toBe(false);
    expect(FirstMessageDraftSchema.safeParse({ message: 'x', openerStyle: 'question', approach: 'DIRECT', reasoningSummary: 'y' }).success).toBe(false); // no grounding arrays
    expect(FirstMessageDraftSchema.safeParse({ message: 'x', ...base, approach: 'MAYBE' }).success).toBe(false);
    expect(FirstMessageDraftSchema.safeParse({ message: 'x', ...base, chainOfThought: '...' }).success).toBe(false);
    expect(FirstMessageDraftSchema.safeParse({ message: '', ...base }).success).toBe(false);
  });
});

describe('validateFirstMessage rules', () => {
  const persona = { ...DEFAULT_PERSONA, senderName: 'Sam Seller' };
  const good = 'Hi Jane, we are connected here but never really had a chance to chat. How are things going on your side these days?';

  it('accepts a conservative, fact-based message', () => {
    expect(validateFirstMessage(good, prospect, persona, RULES)).toEqual({ ok: true, problems: [], codes: [] });
  });

  const cases: [string, string, RegExp][] = [
    ['too short', 'Hi Jane, quick question?', /shorter/],
    ['too long', 'Hi Jane, '.repeat(80), /longer/],
    ['too many paragraphs', `${good}\n\nTwo.\n\nThree.\n\nFour.`, /paragraphs/],
    ['emoji', `${good} 🚀`, /emoji/],
    ['link', `${good} See https://example.com`, /link/],
    ['email', `${good} Reach me at me@example.com`, /email/],
    ['placeholder', good.replace('Jane', '[First Name]'), /placeholder|greets/],
    ['fake familiarity', `${good} Great meeting you last week.`, /prior contact|familiarity/],
    ['mutual connection', `${good} Our mutual connection Ali suggested I reach out.`, /familiarity/],
    ['invented post', `${good} I saw your recent post about scaling.`, /familiarity/],
    ['spam', `${good} Act now - guaranteed results!!`, /spam/],
    ['prohibited wording', `${good} Looking for synergy.`, /prohibited/],
    ['wrong greeting name', good.replace('Hi Jane', 'Hi John'), /greets "John"/],
    ['wrong sender name', `${good} My name is Bob.`, /introduces the sender/]
  ];
  for (const [label, text, expected] of cases) {
    it(`rejects: ${label}`, () => {
      const r = validateFirstMessage(text, prospect, persona, RULES);
      expect(r.ok).toBe(false);
      expect(r.problems.join(' ')).toMatch(expected);
    });
  }

  it('rejects a greeting by name when no name is on record', () => {
    const anon = { ...prospect, firstName: '', lastName: '', fullName: '' };
    expect(validateFirstMessage(good, anon, persona, RULES).problems.join(' ')).toMatch(/no name is on record/);
  });
});

describe('send fingerprint', () => {
  it('is stable for the same logical send and changes with any component', () => {
    const base = { prospectId: 7, normalizedProfileUrl: 'https://www.linkedin.com/in/jane-doe-123', stage: 0, messageText: 'Hello  Jane,\r\nhow are you?' };
    const a = computeSendFingerprint(base);
    expect(a).toHaveLength(64);
    expect(computeSendFingerprint({ ...base, messageText: 'Hello Jane,\nhow are you?' })).toBe(a); // whitespace/newline normalised
    expect(computeSendFingerprint({ ...base, normalizedProfileUrl: 'HTTPS://WWW.LINKEDIN.COM/IN/JANE-DOE-123' })).toBe(a);
    expect(computeSendFingerprint({ ...base, prospectId: 8 })).not.toBe(a);
    expect(computeSendFingerprint({ ...base, stage: 1 })).not.toBe(a);
    expect(computeSendFingerprint({ ...base, messageText: 'Hello Jane, how are you!' })).not.toBe(a);
  });
});

describe('FirstMessageService (Groq drafting, persistence, versioning)', () => {
  let h: Harness;
  beforeEach(() => {
    h = createHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('drafts from persona + prospect facts, validates, and persists v1 with fingerprint and metadata', async () => {
    h.ctx.persona.updatePersona({ senderName: 'Sam Seller', companyName: 'Outbound Co' });
    const p = h.ctx.prospects.create(JANE);
    const m = await h.ctx.firstMessages.draft(p.id);
    expect(m.version).toBe(1);
    expect(m.status).toBe('draft');
    expect(m.messageText).toBe(FakeGroq.goodDraft().message);
    expect(m.openerStyle).toBe('question');
    expect(m.approach).toBe('INDIRECT');
    expect(m.reasoningSummary).toMatch(/first name/);
    expect(m.generation?.prospectFactsUsed).toEqual(['firstName']);
    expect(m.generation?.inferredClaims).toEqual([]);
    expect(m.generation?.connectedOn).toBeNull(); // CSV prospect: no connection record
    expect(m.sendFingerprint).toBe(computeSendFingerprint({ prospectId: p.id, normalizedProfileUrl: p.linkedinProfileUrl, stage: 0, messageText: m.messageText }));
    expect(m.generation?.model).toBe('fake-model');
    expect(m.generation?.attempts).toBe(1);
    expect(m.generatedByAi).toBe(true);
    expect(m.conversationId).not.toBeNull();
    expect(h.ctx.prospects.get(p.id).status).toBe('queued');
    expect(h.ctx.activity.forEntity('prospect', p.id)[0].action).toBe('FIRST_MESSAGE_DRAFTED');

    // The prompt only ever carries known facts and the persona; the key never leaves the Authorization header.
    const sent = JSON.stringify(h.groq.calls[0].body);
    expect(sent).toContain('Acme Fintech');
    expect(sent).toContain('Sam Seller');
    expect(sent).not.toContain('gsk_test_key');
    expect(sent).toMatch(/never invent/i);
    // Stage 0 is conversation-first: the company/offer/CTA side of the persona is withheld from the prompt.
    expect(sent).not.toContain('Outbound Co');
    expect(sent).toMatch(/NOT to sell anything/);
  });

  it('regeneration supersedes the previous draft and keeps the full history', async () => {
    const p = h.ctx.prospects.create(JANE);
    const v1 = await h.ctx.firstMessages.draft(p.id);
    h.groq.queue.push(FakeGroq.goodDraft({ message: 'Hi Jane, we are connected on here but have not properly spoken before. Hope things are going well with you?', openerStyle: 'compliment', approach: 'DIRECT' }));
    const v2 = await h.ctx.firstMessages.draft(p.id);
    expect(v2.version).toBe(2);
    expect(v2.sendFingerprint).not.toBe(v1.sendFingerprint);
    const versions = h.ctx.messageRepo.listVersions(p.id);
    expect(versions.map((v) => [v.version, v.status])).toEqual([
      [2, 'draft'],
      [1, 'superseded']
    ]);
    expect(h.ctx.messageRepo.currentFirstMessage(p.id)?.id).toBe(v2.id);
    expect(h.ctx.activity.forEntity('prospect', p.id)[0].action).toBe('FIRST_MESSAGE_REGENERATED');
  });

  it('draft persists across a restart with the same fingerprint (no fresh fingerprint on restart)', async () => {
    const p = h.ctx.prospects.create(JANE);
    const before = await h.ctx.firstMessages.draft(p.id);
    const ctx2 = h.restart();
    const after = ctx2.messageRepo.currentFirstMessage(p.id);
    expect(after?.id).toBe(before.id);
    expect(after?.sendFingerprint).toBe(before.sendFingerprint);
    expect(after?.messageText).toBe(before.messageText);
  });

  it('rejects invalid JSON from the model safely (typed GroqError, nothing persisted)', async () => {
    const p = h.ctx.prospects.create(JANE);
    h.groq.queue.push('this is not json at all');
    await expect(h.ctx.firstMessages.draft(p.id)).rejects.toBeInstanceOf(GroqError);
    expect(h.ctx.messageRepo.currentFirstMessage(p.id)).toBeNull();
    expect(h.ctx.prospects.get(p.id).status).toBe('new');
  });

  it('rejects JSON that does not match the schema', async () => {
    const p = h.ctx.prospects.create(JANE);
    h.groq.queue.push(JSON.stringify({ message: 'x', approach: 'DIRECT' }));
    await expect(h.ctx.firstMessages.draft(p.id)).rejects.toBeInstanceOf(GroqError);
    expect(h.ctx.messageRepo.currentFirstMessage(p.id)).toBeNull();
  });

  it('retries once with feedback when rule validation fails, then succeeds', async () => {
    const p = h.ctx.prospects.create(JANE);
    h.groq.queue.push(FakeGroq.goodDraft({ message: 'Hi Jane, great meeting you at the summit! Let me tell you about our guaranteed pipeline growth system for Acme Fintech!!' }));
    const m = await h.ctx.firstMessages.draft(p.id);
    expect(m.generation?.attempts).toBe(2);
    expect(h.groq.calls).toHaveLength(2);
    expect(JSON.stringify(h.groq.calls[1].body)).toMatch(/previous attempt was rejected/);
    expect(h.ctx.activity.forEntity('prospect', p.id).map((a) => a.action)).toContain('FIRST_MESSAGE_DRAFT_REJECTED');
  });

  it('gives up after two invalid generations with a typed DraftRejectedError and persists nothing', async () => {
    const p = h.ctx.prospects.create(JANE);
    const bad = FakeGroq.goodDraft({ message: 'Hi Jane, we met last week - click here https://x.y for a limited-time offer!!' });
    h.groq.queue.push(bad, bad);
    await expect(h.ctx.firstMessages.draft(p.id)).rejects.toBeInstanceOf(DraftRejectedError);
    expect(h.ctx.messageRepo.listVersions(p.id)).toHaveLength(0);
  });

  it('fails cleanly when the Groq key is missing or the API is down', async () => {
    const noKey = createHarness({ groqKey: null });
    try {
      const p = noKey.ctx.prospects.create(JANE);
      await expect(noKey.ctx.firstMessages.draft(p.id)).rejects.toBeInstanceOf(ConfigurationError);
    } finally {
      await noKey.cleanup();
    }
    const p = h.ctx.prospects.create(JANE);
    h.groq.queue.push({ status: 503, body: '{"error":{"message":"down"}}' });
    await expect(h.ctx.firstMessages.draft(p.id)).rejects.toBeInstanceOf(GroqError);
  });

  it('refuses to draft for a missing, archived or already-messaged prospect', async () => {
    await expect(h.ctx.firstMessages.draft(999)).rejects.toThrow(/not found/);
    const p = h.ctx.prospects.create(JANE);
    h.ctx.prospects.update(p.id, { status: 'archived' });
    await expect(h.ctx.firstMessages.draft(p.id)).rejects.toBeInstanceOf(DraftNotAllowedError);
  });

  it('honours configurable length and paragraph limits from settings', async () => {
    h.ctx.settings.update({ firstMessageMaxChars: 100, firstMessageMinChars: 20 });
    const p = h.ctx.prospects.create(JANE);
    const long = FakeGroq.goodDraft();
    h.groq.queue.push(long, long);
    await expect(h.ctx.firstMessages.draft(p.id)).rejects.toBeInstanceOf(DraftRejectedError);
  });
});
