import type { ActivityService } from '../activity/activity.service';
import type { SettingsService } from '../settings/settings.service';
import type { ApprovalService } from '../approvals/approval.service';
import type { WhatsAppCommandRepository, WhatsAppCommandRecord } from '../database/repositories/whatsapp-command.repository';
import type { WhatsAppConnectionStatus, WhatsAppInboundCommand, WhatsAppProvider } from '../providers';
import type { ApprovalListItem } from '../../shared/types/approvals';
import { AppError, describeError } from '../errors';
import { COMMAND_HELP, formatApprovalNotification, maskPhone, normalizePhone, parseApprovalCommand } from './whatsapp-commands';

export type WhatsAppCommandOutcome =
  | 'DUPLICATE'
  | 'UNAUTHORIZED'
  | 'DISABLED'
  | 'STALE_COMMAND'
  | 'INVALID'
  | 'HELP'
  | 'UNKNOWN_APPROVAL'
  | 'APPROVED'
  | 'EDITED'
  | 'REJECTED'
  | 'REFUSED';

export interface WhatsAppServiceDeps {
  provider: WhatsAppProvider;
  approvals: ApprovalService;
  commands: WhatsAppCommandRepository;
  settings: SettingsService;
  activity: ActivityService;
  now?: () => Date;
}

/**
 * WhatsApp as a remote control for reply approvals. It never talks to
 * LinkedIn: every decision is ApprovalService.approve / edit / reject, i.e.
 * the same version-bound, idempotent, guarded path the desktop uses.
 *
 * Security: only numbers listed in Settings may decide anything; unknown
 * senders get no reply at all. Each inbound WhatsApp message is acted on at
 * most once (unique message id), commands older than the configured age are
 * refused (a reconnect can re-deliver history), and an approval ID only ever
 * authorizes the exact text it was issued for.
 */
export class WhatsAppService {
  private readonly now: () => Date;
  private started = false;

  constructor(private readonly deps: WhatsAppServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.deps.provider.onCommand((command) => this.handleInbound(command).then(() => undefined));
    this.deps.approvals.onCreated((approval) => void this.notify(approval));
    this.deps.provider.onStatus((status) => {
      if (status.state === 'CONNECTED') void this.flushPending();
    });
  }

  status(): WhatsAppConnectionStatus & { enabled: boolean; approvers: number } {
    const s = this.deps.settings.getAll();
    return { ...this.deps.provider.status(), enabled: s.whatsappEnabled, approvers: s.whatsappApproverNumbers.length };
  }

  connect(): Promise<WhatsAppConnectionStatus> {
    return this.deps.provider.connect();
  }

  disconnect(forget = false): Promise<WhatsAppConnectionStatus> {
    return this.deps.provider.disconnect(forget);
  }

  recentLog(limit = 100): WhatsAppCommandRecord[] {
    return this.deps.commands.listRecent(limit);
  }

  private approvers(): string[] {
    return this.deps.settings
      .get('whatsappApproverNumbers')
      .map((n) => normalizePhone(n))
      .filter((n): n is string => n !== null);
  }

  /** Send one approval to every configured approver. Returns true when at least one delivery succeeded. */
  async notify(approval: ApprovalListItem): Promise<boolean> {
    if (!this.deps.settings.get('whatsappEnabled') || this.deps.provider.status().state !== 'CONNECTED') return false;
    const body = formatApprovalNotification(approval);
    let delivered = false;
    for (const to of this.approvers()) {
      try {
        const result = await this.deps.provider.send({ to, body, approvalRequestId: approval.id });
        this.deps.commands.recordOutbound({ externalMessageId: result.externalMessageId ?? null, to: maskPhone(to), command: 'NOTIFY', approvalRequestId: approval.id, approvalCode: approval.code, status: result.status, error: result.error ?? null });
        if (result.status === 'sent') delivered = true;
      } catch (err) {
        this.deps.commands.recordOutbound({ externalMessageId: null, to: maskPhone(to), command: 'NOTIFY', approvalRequestId: approval.id, approvalCode: approval.code, status: 'failed', error: describeError(err).slice(0, 200) });
      }
    }
    if (delivered) this.deps.approvals.markNotified(approval.id);
    return delivered;
  }

  /** On (re)connect: notify every pending approval that has not reached WhatsApp yet. */
  async flushPending(): Promise<number> {
    let sent = 0;
    for (const a of this.deps.approvals.unnotifiedPending()) if (await this.notify(a)) sent++;
    return sent;
  }

  /** Handle one inbound WhatsApp message. Always resolves; the outcome is logged and (for approvers) answered. */
  async handleInbound(cmd: WhatsAppInboundCommand): Promise<WhatsAppCommandOutcome> {
    const sender = normalizePhone(cmd.sender);
    const masked = maskPhone(cmd.sender);
    const parsed = parseApprovalCommand(cmd.text);
    const commandName = parsed.kind;
    // Replay guard first: the same WhatsApp message id is recorded (and acted on) exactly once.
    const row = this.deps.commands.recordInbound({ externalMessageId: cmd.externalMessageId, sender: masked, command: commandName, payload: parsed.kind === 'EDIT' ? parsed.text : null });
    if (!row) return 'DUPLICATE';

    const finish = (status: 'processed' | 'ignored' | 'failed', outcome: WhatsAppCommandOutcome, extra: { code?: string | null; approvalId?: number | null; error?: string | null } = {}): WhatsAppCommandOutcome => {
      this.deps.commands.finish(row.id, { status, outcome, approvalCode: extra.code ?? null, approvalRequestId: extra.approvalId ?? null, error: extra.error ?? null });
      return outcome;
    };

    if (!sender || !this.approvers().includes(sender)) {
      this.deps.activity.warning('whatsapp', 'WHATSAPP_UNAUTHORIZED', `Ignored a WhatsApp message from an unauthorized number (${masked}).`, { metadata: { sender: masked } });
      return finish('ignored', 'UNAUTHORIZED'); // no reply: unknown senders learn nothing
    }
    if (!this.deps.settings.get('whatsappEnabled')) return finish('ignored', 'DISABLED');
    const ageMinutes = (this.now().getTime() - Date.parse(cmd.receivedAt)) / 60_000;
    if (!Number.isFinite(ageMinutes) || ageMinutes > this.deps.settings.get('whatsappCommandMaxAgeMinutes')) {
      await this.reply(sender, `That command is too old to act on (sent ${cmd.receivedAt}). Nothing was changed; send it again if you still want it.`);
      return finish('ignored', 'STALE_COMMAND');
    }
    if (parsed.kind === 'HELP') {
      await this.reply(sender, COMMAND_HELP);
      return finish('processed', 'HELP');
    }
    if (parsed.kind === 'INVALID') {
      await this.reply(sender, `${parsed.reason}\n\n${COMMAND_HELP}`);
      return finish('processed', 'INVALID');
    }

    const approval = this.deps.approvals.getByCode(parsed.code);
    if (!approval) {
      await this.reply(sender, `${parsed.code} was not found. Nothing was sent.`);
      return finish('processed', 'UNKNOWN_APPROVAL', { code: parsed.code });
    }
    const actor = { by: masked, channel: 'whatsapp' as const };
    try {
      if (parsed.kind === 'REJECT') {
        const r = this.deps.approvals.reject(approval.id, actor, parsed.reason);
        await this.reply(sender, r.message);
        return finish('processed', 'REJECTED', { code: approval.code, approvalId: approval.id });
      }
      const r = parsed.kind === 'APPROVE' ? await this.deps.approvals.approve(approval.id, actor) : await this.deps.approvals.edit(approval.id, parsed.text, actor);
      await this.reply(sender, r.message);
      this.deps.activity.info('whatsapp', 'WHATSAPP_COMMAND', `${parsed.kind} ${approval.code} by ${masked}: ${r.outcome}.`, { metadata: { code: approval.code, outcome: r.outcome, sender: masked } });
      return finish('processed', parsed.kind === 'APPROVE' ? 'APPROVED' : 'EDITED', { code: approval.code, approvalId: approval.id });
    } catch (err) {
      const message = err instanceof AppError ? err.userMessage : 'The command could not be completed; nothing was sent.';
      await this.reply(sender, message);
      return finish('processed', 'REFUSED', { code: approval.code, approvalId: approval.id, error: message.slice(0, 300) });
    }
  }

  private async reply(to: string, body: string): Promise<void> {
    try {
      const result = await this.deps.provider.send({ to, body });
      this.deps.commands.recordOutbound({ externalMessageId: result.externalMessageId ?? null, to: maskPhone(to), command: 'REPLY', approvalRequestId: null, approvalCode: null, status: result.status, error: result.error ?? null });
    } catch (err) {
      this.deps.commands.recordOutbound({ externalMessageId: null, to: maskPhone(to), command: 'REPLY', approvalRequestId: null, approvalCode: null, status: 'failed', error: describeError(err).slice(0, 200) });
    }
  }
}
