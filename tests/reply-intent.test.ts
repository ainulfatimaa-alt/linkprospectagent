import { describe, expect, it } from 'vitest';
import { classifyInbound, mayAutoSend } from '../src/core/replies/reply-intent';
import { validateReply } from '../src/core/replies/reply-validation';
import { checkReplyThread, inboundFingerprint, unansweredInbound } from '../src/core/linkedin/reply-thread-check';
import type { LinkedInThreadMessage } from '../src/core/providers';

const out = (text: string, sentAt = '2026-09-14T08:00:00.000Z'): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt });
const inb = (text: string, sentAt = '2026-09-14T09:00:00.000Z'): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt });

const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
const INBOUND = 'Thanks for reaching out - what exactly do you do?';

/**
 * Routing is decided by rule, never by the model: whether a message is an
 * opt-out, a legal/payment matter or a question we cannot answer decides
 * whether a reply may be automatic at all.
 */
describe('classifyInbound (what may be answered automatically)', () => {
  it('14. a clear do-not-contact request is an OPT_OUT and is never answered with a sales reply', () => {
    for (const text of [
      'Please do not contact me again',
      'stop messaging me',
      'Remove me from your list',
      'unsubscribe',
      'STOP',
      'take me off your list',
      'Not interested, please stop contacting me',
      'no more messages please'
    ]) {
      const c = classifyInbound(text);
      expect(c.intent, text).toBe('OPT_OUT');
      expect(mayAutoSend(c), text).toBe(false); // handled, never answered
    }
  });

  it('15. an ambiguous refusal goes to review, not to an automatic reply', () => {
    for (const text of ['Not interested', 'no thanks', 'not right now', 'maybe later', "we're all good thanks"]) {
      const c = classifyInbound(text);
      expect(c.intent, text).toBe('OPT_OUT_AMBIGUOUS');
      expect(c.mode, text).toBe('REQUIRE_APPROVAL');
      expect(mayAutoSend(c), text).toBe(false);
    }
  });

  it('16. a question needing facts we do not hold goes to review', () => {
    for (const text of [
      'How much does it cost?',
      'What is your pricing?',
      'Can you guarantee results?',
      'Which clients have you worked with?',
      'What conversion rate do you get?',
      'Are you free Tuesday at 3?'
    ]) {
      const c = classifyInbound(text);
      expect(c.intent, text).toBe('NEEDS_UNSUPPORTED_FACT');
      expect(mayAutoSend(c), text).toBe(false);
    }
  });

  it('pricing becomes answerable only when the configured context actually covers it', () => {
    expect(classifyInbound('what does it cost?').intent).toBe('NEEDS_UNSUPPORTED_FACT');
    expect(classifyInbound('what does it cost?', { supportsPricing: true }).mode).toBe('AUTO_REPLY');
  });

  it('contracts, payments, credentials and safety issues are never automatic', () => {
    for (const text of [
      'Send me the contract to sign',
      'Please share your bank details for the invoice',
      'What is the verification code?',
      'I will report you to the police',
      'Can you help with my visa?'
    ]) {
      const c = classifyInbound(text);
      expect(c.intent, text).toBe('SENSITIVE');
      expect(c.mode, text).toBe('REQUIRE_APPROVAL');
    }
  });

  it('2. ordinary conversational messages are eligible for an automatic reply', () => {
    expect(classifyInbound('Hi Zack, good to connect').intent).toBe('GREETING');
    expect(classifyInbound('Tell me more').intent).toBe('INTEREST');
    expect(classifyInbound('Sounds interesting, send me more details').intent).toBe('INTEREST');
    expect(classifyInbound('Happy to jump on a call next week').intent).toBe('MEETING_INTEREST');
    expect(classifyInbound('What exactly do you do?').intent).toBe('QUESTION');
    for (const text of ['Hi Zack, good to connect', 'Tell me more', 'What exactly do you do?']) {
      expect(mayAutoSend(classifyInbound(text)), text).toBe(true);
    }
  });

  it('anything unrecognised or too short stays AMBIGUOUS and goes to review', () => {
    for (const text of ['', '.', 'ok?!?! 🤷', 'asdkjhasd']) {
      expect(mayAutoSend(classifyInbound(text)), text).toBe(false);
    }
    expect(classifyInbound('asdkjhasd').intent).toBe('AMBIGUOUS');
  });
});

describe('validateReply (the gate between the model and LinkedIn)', () => {
  const base = { inboundText: INBOUND, previousOutbound: [PRIOR], intent: 'QUESTION' as const };

  it('17. accepts a concise, factual reply', () => {
    const r = validateReply({ ...base, reply: 'We help UAE teams keep outbound consistent - mostly lead generation and telesales support. What would be most useful for you?' });
    expect(r.ok).toBe(true);
  });

  it('17b. refuses invented facts: prices, percentages, guarantees, named clients, volumes', () => {
    for (const reply of [
      'It costs AED 5000 per month.',
      'We lift reply rates by 40% typically.',
      'I can guarantee results within a month.',
      'We have worked with Emirates NBD and Careem.',
      'We book 10 leads per week for every client.',
      'We are the number one agency in Dubai with an award-winning team.',
      'Our case study shows a 3x ROI.'
    ]) {
      const r = validateReply({ ...base, reply });
      expect(r.ok, reply).toBe(false);
      if (!r.ok) expect(r.codes.some((c) => c === 'INVENTED_FACT' || c === 'UNSUPPORTED_CLAIM'), reply).toBe(true);
    }
  });

  it('17c. refuses model scaffolding, placeholders and metadata leakage', () => {
    for (const reply of [
      'As an AI language model I can help with that.',
      'assistant: here is the reply',
      '```json\n{"message":"hi"}\n```',
      'Hi [First Name], happy to help.',
      'Step 1: greet. Step 2: pitch.'
    ]) {
      expect(validateReply({ ...base, reply }).ok, reply).toBe(false);
    }
  });

  it('17d. refuses a repeat of a message already sent, and a cold first-message opener', () => {
    expect(validateReply({ ...base, reply: PRIOR }).ok).toBe(false);
    expect(validateReply({ ...base, reply: 'Hi Jane, I came across your profile and wanted to connect about outbound.' }).ok).toBe(false);
  });

  it('17e. refuses an empty or over-long reply', () => {
    expect(validateReply({ ...base, reply: '   ' }).ok).toBe(false);
    expect(validateReply({ ...base, reply: 'x'.repeat(5000) }).ok).toBe(false);
  });

  it('17f. never generates anything for an opt-out', () => {
    const r = validateReply({ ...base, intent: 'OPT_OUT', reply: 'Sorry to hear that - can I ask what changed?' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.codes).toContain('OPT_OUT_VIOLATION');
  });

  it('refuses repeating a call-to-action the previous message already made, unless the contact raised it', () => {
    const pushy = validateReply({ inboundText: 'Thanks for the note', previousOutbound: ['Would you be open to a quick call next week?'], intent: 'GREETING', reply: 'Happy to hear it - shall we book a quick call?' });
    expect(pushy.ok).toBe(false);
    const asked = validateReply({ inboundText: 'Can we book a quick call?', previousOutbound: ['Would you be open to a quick call next week?'], intent: 'MEETING_INTEREST', reply: 'Yes - happy to set up a call. What time suits you?' });
    expect(asked.ok).toBe(true);
  });
});

/**
 * The send-time rule. A reply answers one inbound message, so that message must
 * still be the last one in the live thread - this is what makes a conversation
 * the operator answered by hand come back as "already answered".
 */
describe('checkReplyThread (send-time verification)', () => {
  it('2. passes only while the intended inbound is still the last message', () => {
    expect(checkReplyThread([out(PRIOR), inb(INBOUND)], INBOUND)).toEqual({ ok: true });
  });

  it('4 + 28. a newer outbound (the operator replied on LinkedIn) means it is already answered', () => {
    const r = checkReplyThread([out(PRIOR), inb(INBOUND), out('Sure - we do lead generation.', '2026-09-14T10:00:00.000Z')], INBOUND);
    expect(r).toMatchObject({ ok: false, code: 'INBOUND_ALREADY_ANSWERED' });
  });

  it('9. a newer inbound supersedes the drafted reply', () => {
    const r = checkReplyThread([out(PRIOR), inb(INBOUND), inb('Actually never mind, wrong person', '2026-09-14T10:00:00.000Z')], INBOUND);
    expect(r).toMatchObject({ ok: false, code: 'INBOUND_SUPERSEDED' });
  });

  it('11 + 12. an empty thread, a thread without that inbound, or an unattributable last message all block', () => {
    expect(checkReplyThread([], INBOUND)).toMatchObject({ ok: false, code: 'NO_EXISTING_CONVERSATION' });
    expect(checkReplyThread([out(PRIOR), inb('something else entirely')], INBOUND)).toMatchObject({ ok: false, code: 'CONVERSATION_MISMATCH' });
    expect(checkReplyThread([out(PRIOR), inb(INBOUND), { direction: null, text: '???', sentAt: null }], INBOUND)).toMatchObject({ ok: false, code: 'CONVERSATION_MISMATCH' });
    expect(checkReplyThread([out(PRIOR), inb(INBOUND)], null)).toMatchObject({ ok: false, code: 'CONVERSATION_MISMATCH' });
  });

  it('5. the inbound fingerprint is durable and canonical: the same message always maps to the same identity', () => {
    expect(inboundFingerprint(7, INBOUND)).toBe(inboundFingerprint(7, `  ${INBOUND}  `));
    expect(inboundFingerprint(7, INBOUND)).toBe(inboundFingerprint(7, INBOUND.replace(/ /g, ' ')));
    expect(inboundFingerprint(7, INBOUND)).not.toBe(inboundFingerprint(8, INBOUND));
    expect(inboundFingerprint(7, INBOUND)).not.toBe(inboundFingerprint(7, 'a different message'));
  });

  it('unansweredInbound finds the trailing inbound only', () => {
    expect(unansweredInbound([out(PRIOR), inb(INBOUND)])?.text).toBe(INBOUND);
    expect(unansweredInbound([out(PRIOR), inb(INBOUND), out('answered')])).toBeNull();
    expect(unansweredInbound([])).toBeNull();
  });
});
