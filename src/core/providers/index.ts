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

import type { SendBlockReason, SendFailureCode, SendMode, SendUncertainCode } from '../../shared/types/outreach';

/** What the provider must verify before it types anything. */
export interface LinkedInSendTarget {
  /** Canonical https://www.linkedin.com/in/<slug>. */
  profileUrl: string;
  /** Names used to verify the page shows the intended person. */
  expectedFullName: string;
  expectedFirstName: string;
}

/**
 * Explicit send mode - never inferred from the DOM.
 * FIRST_MESSAGE refuses a thread that already has messages; FOLLOW_UP
 * requires one and, when `expectedLastOutboundText` is given, refuses a
 * thread that does not contain that exact prior message.
 */
export interface LinkedInSendOptions {
  mode: SendMode;
  expectedLastOutboundText?: string | null;
  /** REPLY only: the inbound message being answered. The settled thread must still END with it. */
  expectedLastInboundText?: string | null;
}

/**
 * Typed outcome of a browser send. The provider NEVER throws from
 * sendMessage: every failure mode maps to one of these.
 *
 * - CONFIRMED: the exact outbound message was observed in the intended
 *   conversation after submission.
 * - FAILED: a clear, known failure BEFORE submission (or LinkedIn explicitly
 *   reported the message was not sent and it is absent from the thread).
 * - UNCERTAIN: the send control was activated but confirmation could not be
 *   established. Never retried automatically.
 * - BLOCKED: a safety stop before submission (state changed, recipient
 *   mismatch, existing/missing conversation). Nothing was typed or sent.
 */
/**
 * One step of the browser send path, recorded for the activity log so a
 * blocked / failed / uncertain attempt can be reconstructed afterwards.
 * Never contains cookies, tokens, storage or message bodies - only the
 * step, timing, page identity, URL path (query stripped, member ids
 * masked) and the non-sensitive state signals.
 */
export interface LinkedInSendTraceEntry {
  step: string;
  at: string;
  elapsedMs: number;
  url: string | null;
  pageIndex: number;
  pageCount: number;
  pageClosed: boolean;
  frames?: string[];
  detail?: Record<string, unknown>;
}

interface SendResultTrace {
  trace?: LinkedInSendTraceEntry[];
}

export type LinkedInSendResult =
  | ({ outcome: 'CONFIRMED'; code: 'CONFIRMED'; accountState: LinkedInAccountState; threadUrl: string | null; submittedAt: string; confirmedAt: string; message: string } & SendResultTrace)
  | ({ outcome: 'FAILED'; code: SendFailureCode; accountState: LinkedInAccountState; message: string } & SendResultTrace)
  | ({ outcome: 'UNCERTAIN'; code: SendUncertainCode; accountState: LinkedInAccountState; submittedAt: string; message: string } & SendResultTrace)
  | ({ outcome: 'BLOCKED'; code: SendBlockReason; accountState: LinkedInAccountState; message: string; /** FOLLOW_UP blocks decided from the settled live thread carry it, so the caller can re-classify without another browser read. */ observedThread?: LinkedInThreadMessage[]; threadUrl?: string | null } & SendResultTrace);

/** One existing 1st-degree connection as listed by LinkedIn. */
export interface LinkedInConnectionRecord {
  /** Canonical profile URL. */
  profileUrl: string;
  fullName: string;
  headline: string | null;
  /** YYYY-MM-DD from "Connected on ...", when LinkedIn shows it and it parses; metadata only. */
  connectedOn?: string | null;
}

export interface LinkedInConnectionsCursor {
  /** Number of connection cards already consumed. */
  offset: number;
  /** Slug of the last consumed card, used to detect list drift. */
  lastSlug: string | null;
}

/** A page of existing connections. `nextCursor` null = end of list reached. Never throws. */
export type LinkedInConnectionsPage =
  | { ok: true; items: LinkedInConnectionRecord[]; nextCursor: LinkedInConnectionsCursor | null; accountState: LinkedInAccountState }
  | { ok: false; code: SendBlockReason | SendFailureCode; accountState: LinkedInAccountState; message: string };

/**
 * Where a thread message's `sentAt` came from. LinkedIn shows wall-clock text
 * in the browser's timezone; the raw text, that timezone and the derived UTC
 * instant are kept apart so a timing question can always be traced back.
 */
export interface LinkedInThreadTiming {
  rawDateText: string | null;
  rawTimeText: string | null;
  rawDatetime: string | null;
  /** IANA timezone the browser rendered the thread in; null when unknown (then sentAt is null too unless a datetime attribute existed). */
  displayTimeZone: string | null;
  source: 'datetime' | 'display' | 'none';
}

/** One message as read from a LinkedIn thread. `sentAt` is always a UTC instant (ISO) or null = timing uncertain. */
export interface LinkedInThreadMessage {
  direction: 'inbound' | 'outbound' | null;
  text: string;
  sentAt: string | null;
  timing?: LinkedInThreadTiming;
}

/**
 * Result of reading the thread with one connection. `found=false` with
 * ok=true means an empty/no thread. `settled=false` means an empty result
 * could NOT be confirmed stable within the bounded settle window (see
 * settleThreadHistory) and MUST NOT be treated as proof of "never
 * contacted" - callers should classify it UNCLEAR, never NEVER_CONTACTED.
 * `settled` is always true when `found` is true (finding messages is
 * decisive on its own). Never throws.
 */
export type LinkedInConversationHistory = (
  | { ok: true; found: boolean; settled: boolean; /** Settle polls the read took (audit: 1 = decisive/first read, 2+ = stable-empty confirmation, deadline hit when settled=false). */ pollsUsed: number; threadUrl: string | null; participantName: string | null; messages: LinkedInThreadMessage[]; displayTimeZone: string | null; accountState: LinkedInAccountState }
  | { ok: false; code: SendBlockReason | SendFailureCode; accountState: LinkedInAccountState; message: string }
) & {
  /** Diagnostic step trace of the read (same bounded, secret-free format as a send trace). Optional: fakes may omit it. */
  trace?: LinkedInSendTraceEntry[];
};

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
 * profile); Phase 3 adds the guarded first-message send. Replies and posting
 * arrive in later phases and MUST throw PhaseNotAvailableError until then -
 * never fake a result.
 *
 * Every action calls `getAccountState()` first and stops on any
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

  // --- Guarded send (Phase 3 first message, Phase 3.5 follow-up). Never throws; see LinkedInSendResult. ---
  sendMessage(target: LinkedInSendTarget, body: string, fingerprint: string, options: LinkedInSendOptions): Promise<LinkedInSendResult>;

  // --- Existing connections (Phase 3.5). Read-only, batched, never throws. ---
  getExistingConnections(cursor: LinkedInConnectionsCursor | null, batchSize: number): Promise<LinkedInConnectionsPage>;
  getConversationHistory(target: LinkedInSendTarget): Promise<LinkedInConversationHistory>;

  // --- Later phases (must throw PhaseNotAvailableError until implemented) ---
  getNewReplies(since: string | null): Promise<LinkedInInboundMessage[]>;
  getConversation(threadId: string): Promise<LinkedInConversation>;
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

/** Reply drafting arrives with reply handling in a later phase. */
export interface ReplyDraftingService {
  draftReply(conversationId: number): Promise<string>;
}
