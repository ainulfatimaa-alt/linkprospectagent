import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, createHarness, FakeGroq, type Harness } from './helpers/outreach-harness';
import type { LinkedInSendResult, LinkedInThreadMessage, WhatsAppConnectionStatus, WhatsAppInboundCommand, WhatsAppOutboundMessage, WhatsAppProvider } from '../src/core/providers';
import { formatApprovalNotification, maskPhone, normalizePhone, parseApprovalCommand } from '../src/core/whatsapp/whatsapp-commands';
import { UnavailableWhatsAppProvider } from '../src/core/whatsapp/unavailable-whatsapp.provider';

/**
 * WhatsApp approvals with a FAKE WhatsApp provider and the fake LinkedIn
 * provider. No real WhatsApp or LinkedIn traffic happens here.
 */

class FakeWhatsApp implements WhatsAppProvider {
  readonly name = 'FakeWhatsApp';
  state: WhatsAppConnectionStatus['state'] = 'CONNECTED';
  sent: WhatsAppOutboundMessage[] = [];
  failSends = false;
  private commandHandler: ((c: WhatsAppInboundCommand) => Promise<void>) | null = null;
  private statusListeners: ((s: WhatsAppConnectionStatus) => void)[] = [];
  private seq = 0;
  status(): WhatsAppConnectionStatus {
    return { state: this.state, detail: 'fake', qrDataUrl: this.state === 'QR_REQUIRED' ? 'data:image/png;base64,AAAA' : null, account: '+971*****000', updatedAt: new Date().toISOString() };
  }
  async connect(): Promise<WhatsAppConnectionStatus> {
    this.setState('CONNECTED');
    return this.status();
  }
  async disconnect(): Promise<WhatsAppConnectionStatus> {
    this.setState('DISCONNECTED');
    return this.status();
  }
  setState(state: WhatsAppConnectionStatus['state']): void {
    this.state = state;
    for (const l of this.statusListeners) l(this.status());
  }
  onStatus(listener: (s: WhatsAppConnectionStatus) => void): void {
    this.statusListeners.push(listener);
  }
  async send(message: WhatsAppOutboundMessage): Promise<{ status: 'sent' | 'failed'; externalMessageId?: string | null }> {
    if (this.failSends || this.state !== 'CONNECTED') return { status: 'failed' };
    this.sent.push(message);
    return { status: 'sent', externalMessageId: `out-${++this.seq}` };
  }
  onCommand(handler: (c: WhatsAppInboundCommand) => Promise<void>): void {
    this.commandHandler = handler;
  }
  /** What the phone would deliver. */
  async deliver(c: WhatsAppInboundCommand): Promise<void> {
    await this.commandHandler?.(c);
  }
}

const APPROVER = '+971501234567';
const STRANGER = '+447700900123';
const url = (slug: string): string => `https://www.linkedin.com/in/${slug}`;
const PRIOR = 'Hi Jane, we are connected here but never had a chance to chat. What are you focused on these days?';
const INBOUND = 'Thanks for reaching out - what exactly do you do?';

let h: Harness;
let wa: FakeWhatsApp;
let seq = 0;
beforeEach(async () => {
  wa = new FakeWhatsApp();
  h = createHarness({ whatsappProviderFactory: () => wa });
  await connect(h);
  h.ctx.settings.update({ whatsappEnabled: true, whatsappApproverNumbers: [APPROVER] });
});
afterEach(async () => {
  await h.cleanup();
});

const hoursAgo = (n: number): string => new Date(h.clock.now.getTime() - n * 3_600_000).toISOString();
const out = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'outbound', text, sentAt: hoursAgo(hours) });
const inb = (text: string, hours: number): LinkedInThreadMessage => ({ direction: 'inbound', text, sentAt: hoursAgo(hours) });
const replySends = () => h.provider.sendCalls.filter((c) => c.options.mode === 'REPLY');
const command = (text: string, from = APPROVER, opts: { id?: string; at?: string } = {}): WhatsAppInboundCommand => ({ externalMessageId: opts.id ?? `in-${++seq}`, sender: from, text, receivedAt: opts.at ?? h.clock.now.toISOString() });
const lastReply = () => wa.sent[wa.sent.length - 1]?.body ?? '';

/** A campaign with one contact waiting for a reply; the scheduler drafts the suggestion and the approval is opened. */
async function pendingApproval() {
  h.provider.enforceThreadRules = true;
  h.provider.connectionsList = [
    { profileUrl: url('seed-0'), fullName: 'Jane Seed', headline: null },
    { profileUrl: url('jane-reply'), fullName: 'Jane Reply', headline: 'Head of Growth at Sample Co' }
  ];
  h.provider.histories = { 'seed-0': [], 'jane-reply': [out(PRIOR, 100), inb(INBOUND, 2)] };
  await h.ctx.connectionSync.runDiscoveryBatch(10);
  await h.ctx.connectionSync.runHistoryBatch(10);
  const created = h.ctx.campaigns.create({ name: 'Replies', autoSendFirstMessage: false, autoSendFollowUps: false, activeHoursStart: '00:00', activeHoursEnd: '23:59' });
  const started = await h.ctx.campaigns.start(created.id);
  if (!started.ok) throw new Error(started.problems.join(' '));
  h.groq.queue.unshift(FakeGroq.goodDraft());
  await h.ctx.firstMessages.draft(h.ctx.prospectRepo.getByUrl(url('seed-0'))!.id, { trigger: 'manual' });
  h.ctx.settings.update({ autoReplyToInbound: true, minimumDelayBetweenMessages: 300 });
  const ramp = h.ctx.dailyCounter.getStatus(h.clock.now);
  h.ctx.counterRepo.ensure(ramp.businessDate, ramp.currentRampDay, ramp.dailyMessageLimit);
  h.ctx.counterRepo.recordConfirmedSend(ramp.businessDate, h.clock.now.toISOString());
  h.groq.queue.push(FakeGroq.goodReply());
  await h.ctx.scheduler.runCycle(); // drafts the reply and syncs approvals -> WhatsApp notification
  const pending = h.ctx.approvals.list({ states: ['PENDING'] }).items;
  expect(pending).toHaveLength(1);
  h.clock.advance(60 * 60_000); // pacing slot available
  return pending[0];
}

describe('command parsing and formatting (pure)', () => {
  it('parses APPROVE / REJECT / EDIT in the documented forms', () => {
    expect(parseApprovalCommand('APPROVE LP-1042')).toEqual({ kind: 'APPROVE', code: 'LP-1042' });
    expect(parseApprovalCommand('  approve lp1042 ')).toEqual({ kind: 'APPROVE', code: 'LP-1042' });
    expect(parseApprovalCommand('Approve LP 1042')).toEqual({ kind: 'APPROVE', code: 'LP-1042' });
    expect(parseApprovalCommand('REJECT LP-1042')).toEqual({ kind: 'REJECT', code: 'LP-1042', reason: null });
    expect(parseApprovalCommand('REJECT LP-1042: wrong person')).toEqual({ kind: 'REJECT', code: 'LP-1042', reason: 'wrong person' });
    expect(parseApprovalCommand('EDIT LP-1042: Thanks Jane!\nLet us talk Tuesday.')).toEqual({ kind: 'EDIT', code: 'LP-1042', text: 'Thanks Jane!\nLet us talk Tuesday.' });
    expect(parseApprovalCommand('EDIT LP-1042: Price: AED 500? Yes: that is right')).toEqual({ kind: 'EDIT', code: 'LP-1042', text: 'Price: AED 500? Yes: that is right' });
  });

  it('refuses malformed commands instead of guessing', () => {
    for (const t of ['', 'APPROVE', 'APPROVE 1042', 'APPROVE LP-1042 please', 'EDIT LP-1042', 'EDIT LP-1042:   ', 'SEND LP-1042', 'ok']) {
      expect(parseApprovalCommand(t).kind, t).toBe('INVALID');
    }
    expect(parseApprovalCommand('help').kind).toBe('HELP');
  });

  it('normalizes and masks phone numbers (logs never hold the full number)', () => {
    expect(normalizePhone('+971 50 123 4567')).toBe('+971501234567');
    expect(normalizePhone('00971501234567')).toBe('+971501234567');
    expect(normalizePhone('971501234567@s.whatsapp.net')).toBe('+971501234567');
    expect(normalizePhone('12345')).toBeNull();
    expect(maskPhone('+971501234567')).toBe('+971******567');
  });
});

describe('WhatsApp approval flow (fake WhatsApp, fake LinkedIn)', () => {
  it('a new approval is pushed to the approver with prospect, company, inbound, suggestion, ID and commands', async () => {
    const a = await pendingApproval();
    expect(wa.sent).toHaveLength(1);
    expect(wa.sent[0].to).toBe(APPROVER);
    const body = wa.sent[0].body;
    for (const part of [a.code, 'Jane Reply', INBOUND, a.proposedContent, `APPROVE ${a.code}`, `REJECT ${a.code}`, `EDIT ${a.code}:`]) expect(body).toContain(part);
    expect(h.ctx.approvals.detail(a.id).whatsappNotifiedAt).not.toBeNull();
    expect(formatApprovalNotification(h.ctx.approvals.detail(a.id))).toBe(body);
  });

  it('APPROVE sends the suggestion through the guarded LinkedIn path and confirms back', async () => {
    const a = await pendingApproval();
    await wa.deliver(command(`APPROVE ${a.code}`));
    expect(replySends()).toHaveLength(1);
    expect(replySends()[0].body).toBe(a.proposedContent);
    expect(h.ctx.approvals.detail(a.id)).toMatchObject({ state: 'SENT', channel: 'whatsapp', decidedBy: '+971******567' });
    expect(lastReply()).toMatch(/sent/);
  });

  it('EDIT sends exactly the replacement text, with no second confirmation', async () => {
    const a = await pendingApproval();
    await wa.deliver(command(`EDIT ${a.code}: Thanks Jane - quick answer: we run outbound for UAE teams. Free for a call Tuesday?`));
    expect(replySends()).toHaveLength(1);
    expect(replySends()[0].body).toBe('Thanks Jane - quick answer: we run outbound for UAE teams. Free for a call Tuesday?');
    expect(h.ctx.approvals.detail(a.id).state).toBe('SENT');
  });

  it('REJECT closes the approval; nothing is ever sent for it', async () => {
    const a = await pendingApproval();
    await wa.deliver(command(`REJECT ${a.code}`));
    expect(h.ctx.approvals.detail(a.id).state).toBe('REJECTED');
    await wa.deliver(command(`APPROVE ${a.code}`));
    expect(replySends()).toHaveLength(0);
    expect(lastReply()).toMatch(/REJECTED/);
  });

  it('an unauthorized sender is ignored silently and changes nothing', async () => {
    const a = await pendingApproval();
    const before = wa.sent.length;
    await wa.deliver(command(`APPROVE ${a.code}`, STRANGER));
    expect(replySends()).toHaveLength(0);
    expect(wa.sent).toHaveLength(before); // no reply to strangers
    expect(h.ctx.approvals.detail(a.id).state).toBe('PENDING');
    const log = h.ctx.whatsapp.recentLog().find((x) => x.direction === 'inbound');
    expect(log).toMatchObject({ outcome: 'UNAUTHORIZED', status: 'ignored', sender: '+447******123' });
    expect(JSON.stringify(h.ctx.whatsapp.recentLog())).not.toContain(STRANGER);
  });

  it('duplicate delivery of the same WhatsApp message is acted on once (replay protection)', async () => {
    const a = await pendingApproval();
    const c = command(`APPROVE ${a.code}`, APPROVER, { id: 'wamid.SAME' });
    await wa.deliver(c);
    await wa.deliver(c);
    await wa.deliver({ ...c });
    expect(replySends()).toHaveLength(1);
    expect(h.ctx.whatsapp.recentLog().filter((x) => x.direction === 'inbound')).toHaveLength(1);
  });

  it('a second APPROVE (new message id) for an already-sent approval is refused, not re-sent', async () => {
    const a = await pendingApproval();
    await wa.deliver(command(`APPROVE ${a.code}`));
    await wa.deliver(command(`APPROVE ${a.code}`));
    expect(replySends()).toHaveLength(1);
    expect(lastReply()).toMatch(/SENT/);
  });

  it('expired approvals and stale (old) commands are refused', async () => {
    const a = await pendingApproval();
    await wa.deliver(command(`APPROVE ${a.code}`, APPROVER, { at: hoursAgo(30) }));
    expect(replySends()).toHaveLength(0);
    expect(lastReply()).toMatch(/too old/);
    h.clock.advance(80 * 3_600_000);
    h.ctx.approvals.sync();
    await wa.deliver(command(`APPROVE ${a.code}`));
    expect(replySends()).toHaveLength(0);
    expect(h.ctx.approvals.detail(a.id).state).toBe('EXPIRED');
  });

  it('a stale conversation (contact wrote again) blocks the approved send at LinkedIn; reported back', async () => {
    const a = await pendingApproval();
    h.provider.histories['jane-reply'] = [out(PRIOR, 100), inb(INBOUND, 3), inb('Actually, never mind.', 0)];
    await wa.deliver(command(`APPROVE ${a.code}`));
    expect(h.ctx.approvals.detail(a.id).state).toBe('FAILED');
    expect(lastReply()).toMatch(/INBOUND_SUPERSEDED/);
  });

  it('an uncertain LinkedIn send is reported as UNCERTAIN and never retried', async () => {
    const a = await pendingApproval();
    h.provider.sendScript = (): LinkedInSendResult => ({ outcome: 'UNCERTAIN', code: 'EVIDENCE_AMBIGUOUS', accountState: 'CONNECTED', submittedAt: h.clock.now.toISOString(), message: 'fake' });
    await wa.deliver(command(`APPROVE ${a.code}`));
    expect(lastReply()).toMatch(/UNCERTAIN/);
    h.provider.sendScript = () => h.provider.confirmed();
    await wa.deliver(command(`APPROVE ${a.code}`));
    for (let i = 0; i < 2; i++) {
      h.clock.advance(60 * 60_000);
      await h.ctx.scheduler.runCycle();
    }
    expect(replySends()).toHaveLength(1);
  });

  it('unknown IDs and malformed commands get a helpful answer and change nothing', async () => {
    await pendingApproval();
    await wa.deliver(command('APPROVE LP-9999'));
    expect(lastReply()).toMatch(/not found/);
    await wa.deliver(command('please send it'));
    expect(lastReply()).toMatch(/APPROVE LP-1042/);
    expect(replySends()).toHaveLength(0);
  });

  it('while WhatsApp is disconnected nothing is lost: approvals stay pending and are pushed on reconnect', async () => {
    wa.state = 'DISCONNECTED';
    const a = await pendingApproval();
    expect(wa.sent).toHaveLength(0);
    expect(h.ctx.approvals.detail(a.id).whatsappNotifiedAt).toBeNull();
    wa.setState('CONNECTED');
    await new Promise((r) => setTimeout(r, 0));
    expect(wa.sent.map((m) => m.body).join('\n')).toContain(a.code);
    expect(h.ctx.approvals.detail(a.id).whatsappNotifiedAt).not.toBeNull();
  });

  it('after a restart, already-processed commands stay processed (no double send)', async () => {
    const a = await pendingApproval();
    const c = command(`APPROVE ${a.code}`, APPROVER, { id: 'wamid.RESTART' });
    await wa.deliver(c);
    expect(replySends()).toHaveLength(1);
    const ctx = h.restart(); // same fake WhatsApp re-wired; the fake LinkedIn provider is a fresh instance
    await wa.deliver(c);
    expect(h.provider.sendCalls).toHaveLength(0); // nothing reached LinkedIn after the restart
    expect(ctx.approvals.detail(a.id).state).toBe('SENT');
  });

  it('disabled channel: commands are ignored and nothing is sent', async () => {
    const a = await pendingApproval();
    h.ctx.settings.update({ whatsappEnabled: false });
    await wa.deliver(command(`APPROVE ${a.code}`));
    expect(replySends()).toHaveLength(0);
  });
});

describe('the shipped provider', () => {
  it('is honestly NOT_AVAILABLE: connect does nothing, sends fail cleanly, approvals stay on the desktop', async () => {
    const p = new UnavailableWhatsAppProvider();
    expect((await p.connect()).state).toBe('NOT_AVAILABLE');
    expect((await p.send({ to: APPROVER, body: 'x' })).status).toBe('failed');
    const plain = createHarness();
    try {
      expect(plain.ctx.whatsapp.status()).toMatchObject({ state: 'NOT_AVAILABLE', enabled: false });
    } finally {
      await plain.cleanup();
    }
  });
});
