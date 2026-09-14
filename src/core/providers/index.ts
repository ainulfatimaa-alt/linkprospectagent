/**
 * Architectural boundaries reserved for later phases. These are INTERFACES
 * ONLY — Phase 1 ships no implementations, no browser automation and no
 * messaging. Keeping them here lets services be written against stable
 * contracts without coupling to a concrete provider.
 */

// ---------------------------------------------------------------------------
// LinkedIn
// ---------------------------------------------------------------------------

import type { LinkedInAccountState, LinkedInAccountStateResult } from '../../shared/types/linkedin';

export type { LinkedInAccountState, LinkedInAccountStateResult };

export interface LinkedInSendResult {
  /** 'sent' only when the provider positively confirmed delivery. */
  status: 'sent' | 'uncertain' | 'failed' | 'blocked';
  providerMessageId?: string | null;
  accountState: LinkedInAccountState;
  errorSummary?: string | null;
}

export interface LinkedInInboundMessage {
  threadId: string;
  senderProfileUrl: string;
  body: string;
  receivedAt: string;
}

export interface LinkedInConnection {
  profileUrl: string;
  fullName: string;
  connectedAt: string | null;
}

export interface LinkedInConversation {
  threadId: string;
  participantProfileUrl: string;
  messages: LinkedInInboundMessage[];
}

export interface LinkedInProfile {
  profileUrl: string;
  fullName: string;
  headline: string | null;
  company: string | null;
  location: string | null;
}

/**
 * Contract for any LinkedIn integration. Phase 2 implements the session
 * lifecycle (LinkedInBrowserProvider over a dedicated persistent Chrome
 * profile). Messaging, replies and posting arrive in later phases and MUST
 * throw PhaseNotAvailableError until then - never fake a result.
 *
 * Every future action must call `getAccountState()` first and stop on any
 * non-CONNECTED state. Providers never bypass challenges or restrictions.
 */
export interface LinkedInProvider {
  readonly name: string;

  // --- Session lifecycle (Phase 2) ---
  /** Launch (or reuse) the persistent browser context without navigating anywhere. */
  initialize(): Promise<void>;
  /** Open LinkedIn in the visible dedicated browser so the user can sign in manually. */
  openLogin(): Promise<LinkedInAccountStateResult>;
  /** Inspect the current page (navigating to the feed if needed) and classify the account state. */
  getAccountState(options?: { navigate?: boolean }): Promise<LinkedInAccountStateResult>;
  isLoggedIn(): Promise<boolean>;
  isBrowserOpen(): boolean;
  /** Close the browser context. Never deletes the persistent profile. */
  close(): Promise<void>;

  // --- Later phases (must throw PhaseNotAvailableError until implemented) ---
  getNewConnections(since: string | null): Promise<LinkedInConnection[]>;
  getNewReplies(since: string | null): Promise<LinkedInInboundMessage[]>;
  getConversation(threadId: string): Promise<LinkedInConversation>;
  sendMessage(threadOrProfileUrl: string, body: string, fingerprint: string): Promise<LinkedInSendResult>;
  createPost(body: string): Promise<{ draftId: string }>;
  publishPost(draftId: string): Promise<{ status: 'published' | 'uncertain' | 'failed'; postUrl?: string | null }>;
  getProfile(profileUrl: string): Promise<LinkedInProfile>;
}

// ---------------------------------------------------------------------------
// WhatsApp approvals
// ---------------------------------------------------------------------------

export interface WhatsAppOutboundMessage {
  to: string;
  body: string;
  approvalRequestId?: number | null;
}

export interface WhatsAppInboundCommand {
  externalMessageId: string;
  sender: string;
  text: string;
  receivedAt: string;
}

export interface WhatsAppProvider {
  readonly name: string;
  send(message: WhatsAppOutboundMessage): Promise<{ status: 'sent' | 'failed'; externalMessageId?: string | null }>;
  onCommand(handler: (command: WhatsAppInboundCommand) => Promise<void>): void;
}

// ---------------------------------------------------------------------------
// Intelligence sources (UAE companies / property demand)
// ---------------------------------------------------------------------------

export interface IntelligenceItem {
  sourceFingerprint: string;
  sourceUrl: string | null;
  discoveredAt: string;
  payload: Record<string, unknown>;
}

export interface IntelligenceSource<T extends IntelligenceItem = IntelligenceItem> {
  readonly name: string;
  readonly kind: 'uae_company' | 'property_lead';
  scan(since: string | null): Promise<T[]>;
}

// ---------------------------------------------------------------------------
// Application services reserved for later phases
// ---------------------------------------------------------------------------

export interface ApprovalDecision {
  requestId: number;
  decision: 'approved' | 'rejected' | 'edited';
  editedContent?: string | null;
  decidedBy: string;
  channel: 'desktop' | 'whatsapp';
}

export interface ApprovalService {
  requestApproval(input: { requestType: string; proposedContent: string; conversationId?: number | null }): Promise<number>;
  decide(decision: ApprovalDecision): Promise<void>;
}

export interface SchedulerService {
  start(): void;
  stop(): void;
  isRunning(): boolean;
}

export interface ConversationService {
  draftFirstMessage(prospectId: number): Promise<string>;
  draftReply(conversationId: number): Promise<string>;
}
