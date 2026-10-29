import type { WhatsAppConnectionStatus, WhatsAppOutboundMessage, WhatsAppProvider } from '../providers';

export const WHATSAPP_NOT_AVAILABLE_DETAIL =
  'No WhatsApp linked-device provider is installed in this build. WhatsApp offers no supported API for linking a personal or Business app account by QR code for automation; ' +
  'the available libraries emulate WhatsApp Web unofficially, can get the number banned and are not covered by WhatsApp\'s terms. Adding one is a client decision. ' +
  'Until then every approval is handled in the desktop Approvals page.';

/**
 * The provider shipped by default: honest about not being connected. Every
 * send fails cleanly (the approval stays in the desktop queue, nothing is
 * lost) and no command can ever arrive through it.
 */
export class UnavailableWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'UnavailableWhatsAppProvider';
  private readonly at = new Date().toISOString();

  status(): WhatsAppConnectionStatus {
    return { state: 'NOT_AVAILABLE', detail: WHATSAPP_NOT_AVAILABLE_DETAIL, qrDataUrl: null, account: null, updatedAt: this.at };
  }

  async connect(): Promise<WhatsAppConnectionStatus> {
    return this.status();
  }

  async disconnect(): Promise<WhatsAppConnectionStatus> {
    return this.status();
  }

  onStatus(): void {
    // Never changes.
  }

  async send(_message: WhatsAppOutboundMessage): Promise<{ status: 'failed'; error: string }> {
    return { status: 'failed', error: 'WhatsApp is not available in this build.' };
  }

  onCommand(): void {
    // No inbound channel.
  }
}
