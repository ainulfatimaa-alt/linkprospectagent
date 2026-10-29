import type { FacebookGroupReadOptions, FacebookGroupReadResult, FacebookProvider } from '../../src/core/providers';
import type { FacebookAccountState, FacebookStateResult } from '../../src/shared/types/facebook';
import type { RawFacebookArticle } from '../../src/core/facebook/facebook-page';

type GroupScript = Omit<FacebookGroupReadResult, 'state'> | ((opts: FacebookGroupReadOptions) => Omit<FacebookGroupReadResult, 'state'>);

/** A feed article as the in-page extractor would return it. */
export function article(text: string, postId?: string, timeLabel: string | null = '2h', groupId = 'dubairentals'): RawFacebookArticle {
  return { text, permalinks: postId ? [`/groups/${groupId}/posts/${postId}/?__cft__[0]=x`] : [], author: 'Member Name', timeLabel };
}

/**
 * Scripted Facebook provider: no browser, no network. Tests sign in, script
 * each group's read result, and inspect which groups were read.
 */
export class FakeFacebookProvider implements FacebookProvider {
  readonly name = 'FakeFacebookProvider';
  open = false;
  state: FacebookAccountState = 'LOGIN_REQUIRED';
  groups = new Map<string, GroupScript>();
  reads: string[] = [];
  onBrowserClosed: ((reason: string) => void) | null = null;

  private result(): FacebookStateResult {
    return { state: this.open ? this.state : 'DISCONNECTED', isAuthenticated: this.open && this.state === 'CONNECTED', reason: `fake ${this.state}`, currentUrl: 'https://www.facebook.com/', detectedAt: new Date().toISOString() };
  }

  /** The operator signed in by hand in the (fake) window. */
  signIn(): void {
    this.open = true;
    this.state = 'CONNECTED';
  }

  isBrowserOpen(): boolean {
    return this.open;
  }

  async openLogin(): Promise<FacebookStateResult> {
    this.open = true;
    return this.result();
  }

  async getAccountState(): Promise<FacebookStateResult> {
    return this.result();
  }

  async readGroupPosts(groupId: string, opts: FacebookGroupReadOptions): Promise<FacebookGroupReadResult> {
    this.reads.push(groupId);
    const script = this.groups.get(groupId);
    if (!script) return { outcome: 'NOT_ACCESSIBLE', state: this.result(), articles: [], detail: 'fake: not scripted' };
    const r = typeof script === 'function' ? script(opts) : script;
    opts.onProgress?.(r.articles.length);
    return { ...r, articles: r.articles.slice(0, opts.maxPosts), state: this.result() };
  }

  async close(): Promise<void> {
    this.open = false;
  }
}
