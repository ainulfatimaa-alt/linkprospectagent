/**
 * Positive, recipient-bound evidence about whether a LinkedIn conversation
 * already exists - read from the responses LinkedIn's own web app receives
 * when the compose route for one member is opened (live investigation
 * 2026-10-26: 8/8 known-history connections vs 4/4 candidates).
 *
 *  - The compose option for the recipient (`fsd_composeOption`): its request
 *    names the recipient, its response lists them in `recipientUrns` and
 *    carries `existingConversationUrn` exactly when a conversation exists.
 *  - The recipient lookup (`messengerConversations` whose request names the
 *    recipient): `elements: []` when no conversation exists.
 *  - Conversation / message payloads that name the recipient: contradiction
 *    evidence (an existing thread).
 *
 * Nothing here issues a request or alters a response: the recorder only
 * listens to responses the authorized session already receives, and each body
 * is reduced to booleans and counts inside one function call and then
 * dropped. No message text, name, URN or body is ever retained.
 */

export type ComposeEvidenceVerdict = 'NEW' | 'EXISTING' | 'UNKNOWN';

export type ComposeResponseKind =
  /** The compose option for the member being messaged. */
  | 'COMPOSE_OPTION'
  /** A conversation lookup whose request names the recipient. */
  | 'RECIPIENT_LOOKUP'
  /** Any other conversation payload (inbox list, fetch by conversation id). */
  | 'CONVERSATIONS'
  /** Message payloads of a conversation. */
  | 'MESSAGES';

/** One observed response, reduced. Holds no text, names, ids or bodies - only facts about them. */
export interface ObservedComposeResponse {
  kind: ComposeResponseKind;
  status: number;
  /** Served by a service worker (cached) rather than the network. */
  fromCache: boolean;
  /** The request URL names the intended recipient. */
  requestNamesRecipient: boolean;
  /** The response body names the intended recipient. */
  bodyNamesRecipient: boolean;
  /** The body had the structure expected for its kind. */
  formatRecognized: boolean;
  /** COMPOSE_OPTION: `recipientUrns` is exactly the intended recipient. */
  recipientsMatch: boolean | null;
  /** COMPOSE_OPTION: an `existingConversationUrn` is present anywhere in the payload. */
  existingConversation: boolean | null;
  /** Lookup / conversations / messages: number of elements (null when the format was not recognized). */
  elementCount: number | null;
}

export interface ComposeEvidenceResult {
  verdict: ComposeEvidenceVerdict;
  reason: string;
}

/** A recipient id is the member token from the compose URL's `recipient` parameter; anything this short cannot be bound safely. */
const MIN_RECIPIENT_ID_LENGTH = 10;

/** Is this a messaging response the evidence cares about? Everything else (presence, premium, lego, ...) is ignored. */
export function composeResponseKind(url: string, recipientId: string): ComposeResponseKind | null {
  if (!/^https:\/\/www\.linkedin\.com\/voyager\/api\//.test(url)) return null;
  const decoded = safeDecode(url);
  if (/fsd_composeOption/.test(decoded)) return 'COMPOSE_OPTION';
  if (/[?&]queryId=messengerConversations\b/.test(decoded)) return recipientId && decoded.includes(recipientId) ? 'RECIPIENT_LOOKUP' : 'CONVERSATIONS';
  if (/[?&]queryId=messengerMessages\b/.test(decoded)) return 'MESSAGES';
  return null;
}

/**
 * Reduce one raw response to facts. `body` is only read here and is not
 * referenced by the result. Returns null for responses that are not evidence.
 */
export function reduceComposeResponse(raw: { url: string; status: number; fromServiceWorker: boolean; body: string | null }, recipientId: string): ObservedComposeResponse | null {
  const kind = composeResponseKind(raw.url, recipientId);
  if (!kind) return null;
  const bound = recipientId.length >= MIN_RECIPIENT_ID_LENGTH;
  const reduced: ObservedComposeResponse = {
    kind,
    status: raw.status,
    fromCache: raw.fromServiceWorker,
    requestNamesRecipient: bound && safeDecode(raw.url).includes(recipientId),
    bodyNamesRecipient: bound && raw.body !== null && raw.body.includes(recipientId),
    formatRecognized: false,
    recipientsMatch: null,
    existingConversation: null,
    elementCount: null
  };
  let json: unknown = null;
  try {
    json = raw.body === null ? null : JSON.parse(raw.body);
  } catch {
    json = null;
  }
  const data = isObject(json) ? json.data : null;
  if (!isObject(data)) return reduced;

  if (kind === 'COMPOSE_OPTION') {
    const details = findObjectsWithKey(data, 'recipientUrns', 3);
    reduced.existingConversation = hasNonEmptyStringKey(json, 'existingConversationUrn', 6);
    if (details.length === 1 && Array.isArray(details[0].recipientUrns) && typeof data.composeOptionType === 'string') {
      const urns = details[0].recipientUrns.filter((u): u is string => typeof u === 'string');
      reduced.formatRecognized = urns.length === details[0].recipientUrns.length;
      reduced.recipientsMatch = bound && urns.length === 1 && urnMember(urns[0]) === recipientId;
    }
    return reduced;
  }

  const collections = elementCollections(data);
  if (collections.length === 1) {
    reduced.formatRecognized = true;
    reduced.elementCount = collections[0];
  }
  return reduced;
}

/**
 * Decide, from everything observed for ONE compose of ONE recipient, whether
 * a conversation exists. Precedence:
 *  1. any recipient-bound sign of an existing conversation -> EXISTING
 *     (it overrides every "new" signal and an empty page);
 *  2. anything missing, failed, cached, unrecognized or bound to another
 *     member -> UNKNOWN;
 *  3. only a recognized, recipient-bound compose option WITHOUT an existing
 *     conversation AND a recognized, recipient-bound lookup with ZERO
 *     conversations -> NEW.
 * The page itself (no rendered messages for the whole window) is checked by
 * the caller (thread-settle.ts) - this never decides NEW from the page.
 */
export function evaluateComposeEvidence(observed: readonly ObservedComposeResponse[], recipientId: string): ComposeEvidenceResult {
  const unknown = (reason: string): ComposeEvidenceResult => ({ verdict: 'UNKNOWN', reason });
  const existing = (reason: string): ComposeEvidenceResult => ({ verdict: 'EXISTING', reason });

  // 1. Existing-conversation evidence wins over everything else, whatever else was seen.
  for (const r of observed) {
    if (r.kind === 'COMPOSE_OPTION' && r.existingConversation && (r.requestNamesRecipient || r.recipientsMatch)) return existing('LinkedIn reported an existing conversation with this member (compose option).');
    if (r.kind === 'RECIPIENT_LOOKUP' && r.status === 200 && (r.elementCount === null ? r.bodyNamesRecipient : r.elementCount > 0)) return existing('LinkedIn returned an existing conversation for this member (recipient lookup).');
    if ((r.kind === 'CONVERSATIONS' || r.kind === 'MESSAGES') && r.bodyNamesRecipient && r.elementCount !== 0) return existing(`LinkedIn ${r.kind === 'MESSAGES' ? 'loaded messages' : 'listed a conversation'} involving this member.`);
  }

  // 2. Anything that is not clean, positive, recipient-bound evidence.
  if (recipientId.length < MIN_RECIPIENT_ID_LENGTH) return unknown('The compose route did not name a recipient that evidence could be bound to.');
  for (const r of observed) {
    if (r.status !== 200) return unknown(`A messaging response failed (HTTP ${r.status}).`);
    if ((r.kind === 'COMPOSE_OPTION' || r.kind === 'RECIPIENT_LOOKUP') && r.fromCache) return unknown('A messaging response was served from a cache, not by LinkedIn for this compose.');
    if (!r.formatRecognized && (r.kind === 'COMPOSE_OPTION' || r.kind === 'RECIPIENT_LOOKUP')) return unknown(`The ${r.kind === 'COMPOSE_OPTION' ? 'compose option' : 'recipient lookup'} response had an unrecognized format.`);
    if (r.kind === 'COMPOSE_OPTION' && (!r.requestNamesRecipient || !r.recipientsMatch)) return unknown('The compose option was not for exactly the intended member.');
  }
  const compose = observed.filter((r) => r.kind === 'COMPOSE_OPTION');
  const lookups = observed.filter((r) => r.kind === 'RECIPIENT_LOOKUP');
  if (compose.length === 0) return unknown('No compose option response was observed for this member.');
  if (lookups.length === 0) return unknown('No recipient lookup response was observed for this member.');

  // 3. Every required piece agrees: no existing conversation.
  if (compose.every((r) => r.existingConversation === false) && lookups.every((r) => r.elementCount === 0)) {
    return { verdict: 'NEW', reason: `LinkedIn reported no existing conversation with this member (compose option without a conversation; recipient lookup returned 0 conversations; ${compose.length + lookups.length} response(s)).` };
  }
  return unknown('The compose evidence was incomplete.');
}

// ---------------------------------------------------------------------------
// Recorder: passive listener over one compose, bound to one recipient.

/** The slice of a Playwright Response the recorder reads. */
export interface ObservableResponse {
  url(): string;
  status(): number;
  fromServiceWorker(): boolean;
  text(): Promise<string>;
}

/** The slice of a Playwright Page the recorder listens on. */
export interface ResponseSource {
  on(event: 'response', listener: (response: ObservableResponse) => void): unknown;
  off(event: 'response', listener: (response: ObservableResponse) => void): unknown;
}

/**
 * Attached BEFORE the compose route is opened (the compose option arrives
 * before the composer renders) and detached after the read. Responses are
 * only observed - never requested, intercepted or modified.
 */
export class ComposeEvidenceRecorder {
  private readonly observed: ObservedComposeResponse[] = [];
  private readonly pending = new Set<Promise<void>>();
  private attached = true;
  private readonly listener = (response: ObservableResponse): void => {
    if (!this.attached || !composeResponseKind(response.url(), this.recipientId)) return;
    const capture = this.capture(response).finally(() => this.pending.delete(capture));
    this.pending.add(capture);
  };

  constructor(
    private readonly source: ResponseSource,
    readonly recipientId: string
  ) {
    source.on('response', this.listener);
  }

  get isAttached(): boolean {
    return this.attached;
  }

  /** Wait (bounded) for responses already being read, then decide. */
  async evaluate(flushTimeoutMs = 2_000): Promise<ComposeEvidenceResult> {
    if (this.pending.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled([...this.pending]), new Promise((r) => (timer = setTimeout(r, flushTimeoutMs)))]);
      clearTimeout(timer);
    }
    if (this.pending.size > 0) return { verdict: 'UNKNOWN', reason: 'Messaging responses were still being read when the decision was due.' };
    return evaluateComposeEvidence(this.observed, this.recipientId);
  }

  /** Reduced observations (for tests and audit counts); contains no text. */
  snapshot(): readonly ObservedComposeResponse[] {
    return [...this.observed];
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.source.off('response', this.listener);
  }

  private async capture(response: ObservableResponse): Promise<void> {
    let body: string | null;
    try {
      body = await response.text();
    } catch {
      body = null;
    }
    const reduced = reduceComposeResponse({ url: response.url(), status: response.status(), fromServiceWorker: safeBool(() => response.fromServiceWorker()), body }, this.recipientId);
    if (reduced && this.attached) this.observed.push(reduced);
  }
}

/** The recipient token of a compose URL (`?recipient=...`), or null. */
export function composeRecipientId(composeUrl: string | null): string | null {
  if (!composeUrl) return null;
  try {
    const id = new URL(composeUrl, 'https://www.linkedin.com').searchParams.get('recipient')?.trim() ?? '';
    return id.length >= MIN_RECIPIENT_ID_LENGTH ? id : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function safeDecode(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

function safeBool(fn: () => boolean): boolean {
  try {
    return fn();
  } catch {
    return false;
  }
}

/** `urn:li:fsd_profile:ACoAA...` -> `ACoAA...` */
function urnMember(urn: string): string {
  return urn.slice(urn.lastIndexOf(':') + 1);
}

/** Objects (within `depth` levels) that own `key`. */
function findObjectsWithKey(root: Record<string, unknown>, key: string, depth: number): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const walk = (v: unknown, d: number): void => {
    if (d < 0 || !isObject(v)) return;
    if (key in v) found.push(v);
    for (const child of Object.values(v)) walk(child, d - 1);
  };
  walk(root, depth);
  return found;
}

/** True when a non-empty string `key` exists anywhere within `depth` levels (arrays included). */
function hasNonEmptyStringKey(root: unknown, key: string, depth: number): boolean {
  if (depth < 0) return false;
  if (Array.isArray(root)) return root.some((x) => hasNonEmptyStringKey(x, key, depth - 1));
  if (!isObject(root)) return false;
  const v = root[key];
  if (typeof v === 'string' && v.trim().length > 0) return true;
  return Object.values(root).some((child) => hasNonEmptyStringKey(child, key, depth - 1));
}

/**
 * Element counts of the GraphQL collections directly under `data`:
 * `{ <query>: { elements: [...] } }` or `{ <query>: [...] }`.
 */
function elementCollections(data: Record<string, unknown>): number[] {
  const counts: number[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith('_') || key.startsWith('$')) continue;
    if (Array.isArray(value)) counts.push(value.length);
    else if (isObject(value) && Array.isArray(value.elements)) counts.push(value.elements.length);
  }
  return counts;
}
