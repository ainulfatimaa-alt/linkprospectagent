import type { SocialReadOptions, SocialReadResult, SocialResearchProvider } from '../../src/core/providers';
import type { DiscoverySource } from '../../src/shared/types/discovery';
import type { SocialAccountState, SocialPlatform, SocialStateResult } from '../../src/shared/types/social';
import type { NormalizedPost } from '../../src/core/discovery/lead-classifier';

type SourceScript = Omit<SocialReadResult, 'state'> | ((opts: SocialReadOptions) => Omit<SocialReadResult, 'state'> | Promise<Omit<SocialReadResult, 'state'>>);

/** A normalized Instagram post as the provider returns it. */
export function igPost(text: string, code: string, postedAt = '2026-10-25T10:00:00.000Z', author = '@bloomcafe'): NormalizedPost {
  return { platform: 'instagram', externalId: `igp:${code}`, url: `https://www.instagram.com/p/${code}/`, author, title: null, body: text, postedAt };
}

/** A normalized Reddit post as the provider returns it. */
export function rdPost(title: string, body: string, id: string, postedAt = '2026-10-25T10:00:00.000Z', sub = 'dubai'): NormalizedPost {
  return { platform: 'reddit', externalId: `t3_${id}`, url: `https://www.reddit.com/r/${sub}/comments/${id}/x/`, author: 'u/someone', title, body, postedAt };
}

/** Script result helper: every given post was read and kept. */
export function ok(posts: NormalizedPost[], detail: string | null = null): Omit<SocialReadResult, 'state'> {
  return { outcome: 'OK', posts, seen: posts.length, detail };
}

/**
 * Scripted Instagram / Reddit provider: no browser, no network. Tests sign
 * in, script each source's read result (keyed by target, or "target|query"),
 * and inspect which sources were read.
 */
export class FakeSocialProvider implements SocialResearchProvider {
  readonly name: string;
  open = false;
  state: SocialAccountState = 'LOGIN_REQUIRED';
  sources = new Map<string, SourceScript>();
  reads: string[] = [];
  closes = 0;

  constructor(readonly platform: SocialPlatform) {
    this.name = `Fake${platform}Provider`;
  }

  static key(source: Pick<DiscoverySource, 'target' | 'query'>): string {
    return source.query ? `${source.target}|${source.query}` : source.target;
  }

  private result(): SocialStateResult {
    return { state: this.open ? this.state : 'DISCONNECTED', isAuthenticated: this.open && this.state === 'CONNECTED', reason: `fake ${this.state}`, currentUrl: `https://www.${this.platform}.com/`, detectedAt: new Date().toISOString() };
  }

  /** The operator signed in by hand in the (fake) window. */
  signIn(): void {
    this.open = true;
    this.state = 'CONNECTED';
  }

  isBrowserOpen(): boolean {
    return this.open;
  }

  async openLogin(): Promise<SocialStateResult> {
    this.open = true;
    return this.result();
  }

  async getAccountState(): Promise<SocialStateResult> {
    return this.result();
  }

  async readSource(source: Pick<DiscoverySource, 'kind' | 'target' | 'query'>, opts: SocialReadOptions): Promise<SocialReadResult> {
    const key = FakeSocialProvider.key(source);
    this.reads.push(key);
    const script = this.sources.get(key);
    if (!script) return { outcome: 'NOT_ACCESSIBLE', state: this.result(), posts: [], seen: 0, detail: 'fake: not scripted' };
    const r = typeof script === 'function' ? await script(opts) : script;
    opts.onProgress?.(r.seen);
    return { ...r, posts: r.posts.slice(0, opts.maxPosts), state: this.result() };
  }

  async close(): Promise<void> {
    this.closes++;
    this.open = false;
  }
}
