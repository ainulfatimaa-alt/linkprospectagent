/** Renderer-facing WhatsApp types (mirrors core/providers WhatsAppConnectionStatus without importing core). */
export type WhatsAppConnectionState = 'NOT_AVAILABLE' | 'DISCONNECTED' | 'QR_REQUIRED' | 'CONNECTING' | 'CONNECTED' | 'ERROR';

export interface WhatsAppStatusView {
  state: WhatsAppConnectionState;
  detail: string;
  qrDataUrl: string | null;
  account: string | null;
  updatedAt: string;
  enabled: boolean;
  /** Number of configured approver numbers. */
  approvers: number;
}

export interface WhatsAppLogEntry {
  id: number;
  direction: 'inbound' | 'outbound';
  externalMessageId: string | null;
  sender: string | null;
  command: string | null;
  approvalCode: string | null;
  approvalRequestId: number | null;
  status: 'received' | 'processed' | 'sent' | 'failed' | 'ignored';
  outcome: string | null;
  errorSummary: string | null;
  createdAt: string;
  processedAt: string | null;
}
