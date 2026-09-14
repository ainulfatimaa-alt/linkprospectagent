/**
 * READ-ONLY live check of LinkedInBrowserProvider.getConversationHistory()
 * against the dedicated, already-authenticated profile. Resolves a profile
 * URL, runs the real provider path (identity verification -> Message ->
 * overlay -> thread read -> tidy-up) and prints the parsed thread plus the
 * classification. Never types, never sends.
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/live-history-check.ts <profile url> "<Full Name>"
 */
import { chromium } from 'playwright-core';
import { resolve } from 'node:path';
import { LinkedInBrowserProvider } from '../src/core/linkedin/LinkedInBrowserProvider';
import { classifyConversation } from '../src/core/connections/conversation-classifier';
import { normalizeLinkedInProfileUrl } from '../src/shared/utils/linkedin-url';

const [, , inputUrl, fullName] = process.argv;
if (!inputUrl || !fullName) {
  console.error('usage: live-history-check.ts <profile url> "<Full Name>"');
  process.exit(2);
}
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');

async function resolveVanityUrl(url: string): Promise<{ finalUrl: string; title: string }> {
  const ctx = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: false, viewport: null, chromiumSandbox: true, args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,900'] });
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('load').catch(() => undefined);
    await page.waitForTimeout(4000);
    return { finalUrl: page.url(), title: await page.title() };
  } finally {
    await ctx.close();
  }
}

async function main(): Promise<void> {
  let profileUrl = inputUrl;
  if (!normalizeLinkedInProfileUrl(inputUrl).ok || /\/in\/ACoAA/i.test(inputUrl)) {
    const r = await resolveVanityUrl(inputUrl);
    console.log('resolved:', r.finalUrl, '| title:', r.title);
    profileUrl = r.finalUrl;
  }
  const canonical = normalizeLinkedInProfileUrl(profileUrl);
  if (!canonical.ok) throw new Error(`not a profile URL: ${profileUrl}`);
  console.log('canonical profile URL:', canonical.value.url);

  const provider = new LinkedInBrowserProvider({
    profileDir,
    getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 45_000 }),
    onBrowserClosed: (reason) => console.log('browser closed:', reason)
  });
  await provider.initialize();
  const state = await provider.getAccountState({ navigate: true });
  console.log('account state:', state.state, '|', state.reason);
  if (state.state !== 'CONNECTED') {
    // Diagnostic: what did the collector see? (private access, read-only)
    const priv = provider as unknown as { ensurePage: () => Promise<import('playwright-core').Page>; collectSignals: (p: import('playwright-core').Page) => Promise<unknown> };
    const page = await priv.ensurePage();
    console.log('page url:', page.url(), '| title:', await page.title());
    const sig = (await priv.collectSignals(page)) as Record<string, unknown>;
    console.log('signals:', JSON.stringify({ ...sig, visibleText: String(sig.visibleText).slice(0, 300), alertText: String(sig.alertText).slice(0, 200) }, null, 1));
    await provider.close();
    process.exit(1);
  }
  const first = fullName.split(/\s+/)[0];
  if (process.argv[4] === '--debug') {
    // Diagnostic: open the verified conversation with the real code and dump what the overlay frame contains.
    type Opened = { ok: true; scope: { evaluate: (fn: string) => Promise<unknown>; url?: () => string }; container: unknown; headerName: string | null; isNewConversation: boolean; participantHrefs: string[] } | { ok: false; result: unknown };
    const priv = provider as unknown as { openVerifiedConversation: (t: { profileUrl: string; expectedFullName: string; expectedFirstName: string }) => Promise<Opened>; readThreadEvents: (scope: unknown, container: unknown) => Promise<unknown[]>; closeConversationOverlay: (scope: unknown, container: unknown, page?: unknown) => Promise<void> };
    const opened = await priv.openVerifiedConversation({ profileUrl: canonical.value.url, expectedFullName: fullName, expectedFirstName: first });
    if (!opened.ok) {
      console.log('OPEN FAILED', JSON.stringify(opened.result));
    } else {
      console.log('opened: header =', opened.headerName, '| isNew =', opened.isNewConversation, '| participantHrefs =', JSON.stringify(opened.participantHrefs), '| scope url =', opened.scope.url ? opened.scope.url() : 'page');
      const DUMP = `(() => { const ws = new RegExp('[\\s]+', 'g'); const t = (el) => (el && el.innerText || '').replace(ws, ' ').trim(); const vis = (el) => { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }; return { headings: Array.from(document.querySelectorAll('h1,h2,h3')).filter(vis).map((h) => t(h).slice(0, 40)), events: document.querySelectorAll('li.msg-s-message-list__event').length, eventsAll: document.querySelectorAll('.msg-s-message-list__event').length, bodies: Array.from(document.querySelectorAll('.msg-s-event-listitem__body')).map((b) => t(b).slice(0, 60)), lists: Array.from(document.querySelectorAll('[class*="msg-s-message-list"]')).map((l) => (l.getAttribute('class') || '').slice(0, 60)).slice(0, 5), pills: Array.from(document.querySelectorAll('button[aria-label^="Remove "]')).map((b) => b.getAttribute('aria-label')), threadLinks: Array.from(document.querySelectorAll('a.msg-thread__link-to-profile, .msg-overlay-bubble-header__title, .msg-entity-lockup__entity-title')).map((a) => t(a).slice(0, 40)), composerVisible: Array.from(document.querySelectorAll('[contenteditable="true"]')).some(vis), text: t(document.body).slice(0, 500) }; })()`;
      console.log('OVERLAY DOM', JSON.stringify(await opened.scope.evaluate(DUMP), null, 1));
      const raw = await priv.readThreadEvents(opened.scope, opened.container);
      console.log('RAW EVENTS (container-scoped)', JSON.stringify(raw, null, 1));
      const rawBody = await priv.readThreadEvents(opened.scope, null);
      console.log('RAW EVENTS (frame body)', JSON.stringify(rawBody, null, 1).slice(0, 3000));
      await priv.closeConversationOverlay(opened.scope, opened.container, await (provider as unknown as { ensurePage: () => Promise<unknown> }).ensurePage());
    }
    await provider.close();
    return;
  }
  const started = Date.now();
  const history = await provider.getConversationHistory({ profileUrl: canonical.value.url, expectedFullName: fullName, expectedFirstName: first });
  console.log(`history call took ${Math.round((Date.now() - started) / 1000)} s`);
  console.log('HISTORY', JSON.stringify(history, null, 1));
  if (history.ok) {
    const c = classifyConversation({ messages: history.messages, now: new Date(), activeWindowHours: 72, manualDoNotContact: false });
    console.log('CLASSIFICATION', JSON.stringify(c, null, 1));
  }
  const after = await provider.getAccountState({ navigate: false });
  console.log('account state after:', after.state);
  await provider.close();
}

main().catch((err) => {
  console.error('live check failed:', err);
  process.exit(1);
});
