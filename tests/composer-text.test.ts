import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalMessageText, composeUrlFromControl, composerReadbackDiff, decideComposerPrefill, isUsableComposerFrame, messageTextMatches } from '../src/core/linkedin/linkedin-dom';
import { connect, createHarness, prospectWithDraft, type Harness } from './helpers/outreach-harness';

// Synthetic draft with the same shape as a real stage-0 message (greeting, curly apostrophes, question); no client content.
const DRAFT = 'Hi Alex, we’re connected here but haven’t had a chance to say hello. I see you’re an architect. How are things going for you?';

describe('canonicalMessageText / messageTextMatches - representation differences only', () => {
  it('ignores NFC form, zero-width / BOM characters, NBSP variants, line-break and whitespace runs, and apostrophe / quote spelling', () => {
    const variants = [
      DRAFT,
      `  ${DRAFT}  \n`,
      DRAFT.replace(/ /g, ' '), // NBSP (what innerText of some editors returns)
      DRAFT.replace(/ /g, '  '), // doubled spaces
      DRAFT.replace('. ', '.\n'), // editor line break between sentences
      DRAFT.replace('. ', '.\r\n'),
      String.fromCharCode(0xfeff) + DRAFT + String.fromCharCode(0x200b), // BOM + zero-width space
      DRAFT.replace(/’/g, "'"), // straight apostrophes
      DRAFT.replace(/’/g, 'ʼ'),
      DRAFT.normalize('NFD')
    ];
    for (const v of variants) expect(messageTextMatches(v, DRAFT), JSON.stringify(v.slice(0, 20))).toBe(true);
    expect(canonicalMessageText(DRAFT.replace(/’/g, "'"))).toBe(canonicalMessageText(DRAFT));
  });

  it('never equates different content: partial, extra, duplicate, wrong name, changed word, changed punctuation', () => {
    const different = [
      DRAFT.slice(0, DRAFT.length - 10), // truncated
      `${DRAFT} Best, Sam`, // extra
      `${DRAFT}\n${DRAFT}`, // duplicate copy
      `${DRAFT} ${DRAFT}`,
      DRAFT.replace('Alex', 'Jordan'), // wrong recipient name
      DRAFT.replace('architect', 'engineer'), // changed word
      DRAFT.replace('?', '.'), // changed punctuation
      DRAFT.replace(', ', ' '), // dropped comma
      '',
      'Hi Alex'
    ];
    for (const v of different) expect(messageTextMatches(v, DRAFT), JSON.stringify(v.slice(0, 20))).toBe(false);
  });
});

describe('composerReadbackDiff - redacted diagnostics of what the composer held', () => {
  it('reports the exact category and positions without exposing text', () => {
    expect(composerReadbackDiff(DRAFT, DRAFT)).toMatchObject({ matches: true, category: 'match', firstDiffIndex: -1, expectedAround: null, actualAround: null });
    // The live third attempt: nothing was ever typed (the pointer click was intercepted) -> the composer read back as "\n".
    const empty = composerReadbackDiff('\n', DRAFT);
    expect(empty).toMatchObject({ matches: false, category: 'empty', actualLength: 1, canonicalActualLength: 0, canonicalExpectedLength: DRAFT.length, firstDiffIndex: 0, actualAround: '' });
    expect(empty.expectedAround).toMatch(/^U\+0048 U\+0069 U\+0020/); // "Hi " - only code points, never words
    expect(composerReadbackDiff(DRAFT.slice(0, 40), DRAFT)).toMatchObject({ category: 'truncated', firstDiffIndex: 40 });
    expect(composerReadbackDiff(`${DRAFT} extra`, DRAFT)).toMatchObject({ category: 'extra', firstDiffIndex: DRAFT.length });
    expect(composerReadbackDiff(`${DRAFT}\n${DRAFT}`, DRAFT)).toMatchObject({ category: 'duplicate' });
    const changed = composerReadbackDiff(DRAFT.replace('architect', 'engineer'), DRAFT);
    expect(changed.category).toBe('different');
    expect(changed.firstDiffIndex).toBe(DRAFT.indexOf('architect'));
    expect(changed.actualAround).toMatch(/U\+0065 U\+006E/); // "en..." as code points
    const json = JSON.stringify(composerReadbackDiff(DRAFT.replace('architect', 'engineer'), DRAFT));
    expect(json).not.toMatch(/architect|engineer|Alex|connected/);
  });

  it('decideComposerPrefill uses the same canonical comparison', () => {
    expect(decideComposerPrefill(DRAFT.replace(/ /g, ' ').replace(/’/g, "'"), DRAFT)).toBe('prepared');
    expect(decideComposerPrefill(`${DRAFT}\n${DRAFT}`, DRAFT)).toBe('mismatch');
    expect(decideComposerPrefill('\n', DRAFT)).toBe('empty');
  });
});

describe('opening the composer deterministically', () => {
  it('composeUrlFromControl: the 2026 anchor href becomes a top-level compose navigation; other hrefs / hosts / buttons are clicked instead', () => {
    const profile = 'https://www.linkedin.com/in/alex-morgan-test-123/';
    expect(composeUrlFromControl('/messaging/compose/?profileUrn=urn%3Ali%3Afsd_profile%3AACoAA_TEST&recipient=ACoAA_TEST&screenContext=NON_SELF_PROFILE_VIEW&interop=msgOverlay', profile)).toBe(
      'https://www.linkedin.com/messaging/compose/?profileUrn=urn%3Ali%3Afsd_profile%3AACoAA_TEST&recipient=ACoAA_TEST&screenContext=NON_SELF_PROFILE_VIEW&interop=msgOverlay'
    );
    expect(composeUrlFromControl('https://www.linkedin.com/messaging/thread/new/?recipient=ACoAA_TEST', profile)).toBe('https://www.linkedin.com/messaging/thread/new/?recipient=ACoAA_TEST');
    expect(composeUrlFromControl(null, profile)).toBeNull(); // legacy <button>: click
    expect(composeUrlFromControl('', profile)).toBeNull();
    expect(composeUrlFromControl('/premium/upsell', profile)).toBeNull();
    expect(composeUrlFromControl('https://evil.example.com/messaging/compose/', profile)).toBeNull();
    expect(composeUrlFromControl('javascript:void(0)', profile)).toBeNull();
  });

  it('isUsableComposerFrame: the hidden /preload/ backing frame (opacity 0, z-index -1) is never a composer scope; a visible overlay frame is', () => {
    const preload = { display: 'block', visibility: 'visible', opacity: '0', zIndex: '-1', width: 1184, height: 693 }; // exactly what the live top document reported
    expect(isUsableComposerFrame(preload)).toBe(false);
    expect(isUsableComposerFrame({ ...preload, opacity: '1' })).toBe(false); // still stacked beneath the page
    expect(isUsableComposerFrame({ ...preload, zIndex: 'auto' })).toBe(false); // still transparent
    expect(isUsableComposerFrame({ display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto', width: 400, height: 500 })).toBe(true);
    expect(isUsableComposerFrame({ display: 'block', visibility: 'visible', opacity: '1', zIndex: '10', width: 400, height: 500 })).toBe(true);
    expect(isUsableComposerFrame({ display: 'none', visibility: 'visible', opacity: '1', zIndex: 'auto', width: 400, height: 500 })).toBe(false);
    expect(isUsableComposerFrame({ display: 'block', visibility: 'hidden', opacity: '1', zIndex: 'auto', width: 400, height: 500 })).toBe(false);
    expect(isUsableComposerFrame({ display: 'block', visibility: 'visible', opacity: '1', zIndex: 'auto', width: 0, height: 0 })).toBe(false);
  });
});

describe('send path: a typing failure stays a clean FAILED without submission; protections intact', () => {
  let h: Harness;
  beforeEach(async () => {
    h = createHarness();
    await connect(h);
  });
  afterEach(async () => {
    await h.cleanup();
  });

  it('COMPOSER_TEXT_MISMATCH: draft becomes failed (re-sendable by the operator), nothing submitted/counted, no automatic retry, trace kept', async () => {
    const id = await prospectWithDraft(h);
    const trace = [{ step: '6:typed', at: '2026-09-15T08:41:40.000Z', elapsedMs: 26_000, url: 'https://www.linkedin.com/in/alex-morgan-test-123/', pageIndex: 0, pageCount: 1, pageClosed: false, detail: { method: 'fill', error: 'locator.focus: Timeout 5000ms exceeded' } }];
    h.provider.sendScript = () => ({ outcome: 'FAILED', code: 'COMPOSER_TEXT_MISMATCH', accountState: 'CONNECTED', message: 'The composer did not contain the exact message: typing was not possible (locator.focus: Timeout 5000ms exceeded); nothing was sent.', trace });
    const r = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(r.outcome).toBe('FAILED');
    expect(r.code).toBe('COMPOSER_TEXT_MISMATCH');
    const m = h.ctx.messageRepo.currentFirstMessage(id)!;
    expect(m.status).toBe('failed');
    expect(m.submittedAt).toBeNull();
    expect(m.sentAt).toBeNull();
    expect(m.confirmedAt).toBeNull();
    expect(h.provider.sendCalls).toHaveLength(1);
    const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
    expect(ramp.messagesSentToday).toBe(0);
    expect(ramp.messagesUncertainToday).toBe(0);
    expect(h.ctx.prospects.get(id).conversationStage).toBe(0);
    const failed = h.ctx.activity.forEntity('prospect', id).find((a) => a.action === 'FIRST_MESSAGE_FAILED')!;
    expect(failed.metadata).toMatchObject({ code: 'COMPOSER_TEXT_MISMATCH', trace });
    // Operator re-send goes through the full guarded path again (one more provider call), fingerprint unchanged.
    h.clock.advance(600_000);
    h.provider.sendScript = () => h.provider.confirmed();
    const again = await h.ctx.sending.sendFirstMessage(id, 'manual');
    expect(again.outcome).toBe('CONFIRMED');
    expect(h.provider.sendCalls).toHaveLength(2);
    expect(h.provider.sendCalls[1].fingerprint).toBe(m.sendFingerprint);
    // ... and after CONFIRMED nothing can send it again.
    h.clock.advance(600_000);
    expect((await h.ctx.sending.sendFirstMessage(id, 'manual')).outcome).toBe('BLOCKED');
    expect(h.provider.sendCalls).toHaveLength(2);
  });
});
