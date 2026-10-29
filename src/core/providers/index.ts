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
import type { ThreadHistoryOutcome } from '../linkedin/thread-settle';
import type { FacebookGroupOutcome, FacebookStateResult } from '../../shared/types/facebook';
import type { RawFacebookArticle } from '../facebook/facebook-page';
import type { SocialStateResult, SourceReadOutcome } from '../../shared/types/social';
import type { ResearchPlan, ResearchSourceCandidate } from '../../shared/types/research';
import type { DiscoverySource } from '../../shared/types/discovery';
import type { NormalizedPost } from '../discovery/lead-classifier';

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
 * Result of reading the thread with one connection. `emptiness` is what the
 * settled read proves (see thread-settle.ts): only EXISTING_CONVERSATION and
 * EMPTY_VERIFIED are trustworthy. An EMPTY_OBSERVED or UNKNOWN read MUST NOT
 * be treated as proof of "never contacted" - callers classify it UNCLEAR
 * (review), never NEVER_CONTACTED. `settled` is true exactly for the two
 * trustworthy outcomes; `found` is true when messages were read. Never throws.
 */
export type LinkedInConversationHistory = (
  | { ok: true; found: boolean; settled: boolean; emptiness: ThreadHistoryOutcome; /** Settle polls the read took (audit: 1 = decisive first read; an empty thread is watched for the whole settle window). */ pollsUsed: number; threadUrl: string | null; participantName: string | null; messages: LinkedInThreadMessage[]; displayTimeZone: string | null; accountState: LinkedInAccountState }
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

/**
 * NOT_AVAILABLE: no linked-device provider is installed in this build (see
 * docs: WhatsApp's terms do not offer a supported QR-linked automation API,
 * so adding one is a deliberate client decision). The other states describe a
 * provider that is present.
 */
export type WhatsAppConnectionState = 'NOT_AVAILABLE' | 'DISCONNECTED' | 'QR_REQUIRED' | 'CONNECTING' | 'CONNECTED' | 'ERROR';

export interface WhatsAppConnectionStatus {
  state: WhatsAppConnectionState;
  /** Human explanation; never contains session material. */
  detail: string;
  /** A QR code image (data: URL) to scan with the phone while state is QR_REQUIRED. Display only, never stored. */
  qrDataUrl: string | null;
  /** Masked number of the linked account, when connected. */
  account: string | null;
  updatedAt: string;
}

export interface WhatsAppProvider {
  readonly name: string;
  status(): WhatsAppConnectionStatus;
  /** Start linking / reconnect from a saved session. Never throws; progress is reported through onStatus. */
  connect(): Promise<WhatsAppConnectionStatus>;
  /** Close the session (the saved session may be kept for reconnection unless `forget`). */
  disconnect(forget?: boolean): Promise<WhatsAppConnectionStatus>;
  onStatus(listener: (status: WhatsAppConnectionStatus) => void): void;
  send(message: WhatsAppOutboundMessage): Promise<{ status: 'sent' | 'failed'; externalMessageId?: string | null; error?: string }>;
  onCommand(handler: (command: WhatsAppInboundCommand) => Promise<void>): void;
}

// ---------------------------------------------------------------------------
// Social research in the operator's own signed-in browser sessions
// ---------------------------------------------------------------------------

/**
 * The session part of every social research browser: a dedicated, visible
 * profile the operator signs in to by hand. Nothing here can post, message,
 * follow, join or react.
 */
export interface SocialSessionProvider {
  readonly name: string;
  isBrowserOpen(): boolean;
  /** Open (or focus) the window on the platform's normal sign-in page (or home, when already signed in). */
  openLogin(): Promise<SocialStateResult>;
  getAccountState(options?: { navigate?: boolean }): Promise<SocialStateResult>;
  close(): Promise<void>;
}

export interface SocialReadOptions {
  /** Stop after this many posts have been looked at. */
  maxPosts: number;
  /** Fixed pause after each page load or scroll (plain pacing, no randomization). */
  pauseMs: number;
  /** Posts older than this are not opened when the listing already shows their date. */
  sinceIso: string;
  now: Date;
  timeZone: string;
  /** Checked between steps; true ends the read with outcome STOPPED. */
  shouldStop: () => boolean;
  onProgress?: (postsSeen: number) => void;
}

export interface SocialReadResult {
  outcome: SourceReadOutcome;
  state: SocialStateResult;
  /** Normalized posts that were read (scope filtering happens in the research service). */
  posts: NormalizedPost[];
  /** Posts looked at, including ones too short to keep. */
  seen: number;
  detail: string | null;
}

/** A read-only research browser for one platform (Instagram, Reddit). */
export interface SocialResearchProvider extends SocialSessionProvider {
  /** Read one configured source (an account, hashtag, subreddit or search) as the signed-in operator sees it. */
  readSource(source: Pick<DiscoverySource, 'kind' | 'target' | 'query'>, options: SocialReadOptions): Promise<SocialReadResult>;
  /** Find sources for a research plan on the platform's own search pages (read-only). Optional: not every provider can. */
  discoverSources?(plan: ResearchPlan, options: SourceDiscoveryOptions): Promise<SourceDiscoveryRead>;
}

export interface SourceDiscoveryOptions {
  /** Fixed pause between search pages. */
  pauseMs: number;
  shouldStop: () => boolean;
}

/** What a platform's own search pages showed. Candidates are places to look, never proof of leads. */
export interface SourceDiscoveryRead {
  outcome: SourceReadOutcome;
  state: SocialStateResult;
  candidates: ResearchSourceCandidate[];
  detail: string | null;
}

/** Source discovery for one platform (wired from its browser provider). */
export interface SourceDiscoveryProvider {
  discoverSources(plan: ResearchPlan, options: SourceDiscoveryOptions): Promise<SourceDiscoveryRead>;
}

// ---------------------------------------------------------------------------
// Facebook group research (operator's own signed-in browser session)
// ---------------------------------------------------------------------------

export interface FacebookGroupReadOptions {
  /** Stop after this many top-level posts have been seen. */
  maxPosts: number;
  /** Upper bound on feed scrolls (each followed by a fixed pause). */
  maxScrolls: number;
  /** Fixed pause after each scroll so the feed can load (plain pacing, no randomization). */
  scrollPauseMs: number;
  /** Checked between steps; true ends the read with outcome STOPPED. */
  shouldStop: () => boolean;
  onProgress?: (postsSeen: number) => void;
}

export interface FacebookGroupReadResult {
  outcome: FacebookGroupOutcome;
  state: FacebookStateResult;
  articles: RawFacebookArticle[];
  detail: string | null;
}

/**
 * Read-only Facebook access through a dedicated, visible, signed-in browser
 * profile. There is deliberately no method that posts, comments, reacts,
 * messages, joins a group or sends a friend request.
 */
export interface FacebookProvider extends SocialSessionProvider {
  /** Open one group's feed and read the posts it shows, scrolling a bounded number of times. */
  readGroupPosts(groupId: string, options: FacebookGroupReadOptions): Promise<FacebookGroupReadResult>;
  /** Search Facebook's own group search for the plan's terms (read-only: never joins). Optional. */
  discoverSources?(plan: ResearchPlan, options: SourceDiscoveryOptions): Promise<SourceDiscoveryRead>;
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
