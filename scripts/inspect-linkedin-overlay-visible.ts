/**
 * READ-ONLY diagnostic: after the production open path, list what the TOP
 * document renders where the (hidden) iframe composer / Send / pill map to,
 * and every text-entry candidate in the top document (textarea, role=textbox,
 * contenteditable, aria-label / placeholder mentioning "message"), with
 * visibility, box and stacking context. No clicks, no text.
 *   esbuild-bundle, then: node scripts/electron-node.cjs scripts/.bundle/overlay-visible.cjs <profile url> "<Full Name>"
 */
import { resolve } from 'node:path';
import type { Frame, Locator, Page } from 'playwright-core';
import { LinkedInBrowserProvider } from '../src/core/linkedin/LinkedInBrowserProvider';

const [, , profileUrl, fullName] = process.argv;
if (!profileUrl || !fullName) {
  console.error('usage: <profile url> "<Full Name>"');
  process.exit(2);
}
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');
type Opened = { ok: true; page: Page; scope: Page | Frame; composer: Locator; container: Locator | null } | { ok: false; result: unknown };

const TOP_PROBE = `(() => {
  const vis = (el) => { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const desc = (el) => ({ tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), ce: el.getAttribute('contenteditable'), aria: (el.getAttribute('aria-label') || '').slice(0, 40), ph: (el.getAttribute('placeholder') || '').slice(0, 40), cls: (el.getAttribute('class') || '').split(' ').filter(Boolean).slice(0, 3).join('.'), visible: vis(el), box: (() => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); })(), textLen: ((el.innerText || el.value || '')).trim().length, inIframe: false });
  const cands = Array.from(document.querySelectorAll('textarea, [role="textbox"], [contenteditable="true"], [contenteditable=""], [aria-label*="message" i], [placeholder*="message" i], input[type="text"]')).filter(vis).map(desc);
  const iframe = Array.from(document.querySelectorAll('iframe')).find((f) => /\\/preload\\//.test(f.getAttribute('src') || ''));
  const ifr = iframe ? { box: (() => { const r = iframe.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round); })(), zIndex: getComputedStyle(iframe).zIndex, opacity: getComputedStyle(iframe).opacity, parentZ: iframe.parentElement ? getComputedStyle(iframe.parentElement).zIndex : null, parentOpacity: iframe.parentElement ? getComputedStyle(iframe.parentElement).opacity : null } : null;
  const sendLike = Array.from(document.querySelectorAll('button')).filter((b) => vis(b) && /^send$/i.test((b.innerText || '').trim())).map(desc);
  const pills = Array.from(document.querySelectorAll('button[aria-label^="Remove "], [aria-label^="Remove "]')).filter(vis).map(desc);
  const messageWords = Array.from(document.querySelectorAll('*')).filter((el) => el.children.length === 0 && vis(el) && /write a message|new message/i.test(el.textContent || '')).slice(0, 6).map(desc);
  return { candidates: cands.slice(0, 12), iframe: ifr, sendLike, pills, messageWords };
})()`;

async function main(): Promise<void> {
  const provider = new LinkedInBrowserProvider({ profileDir, getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 45_000 }), onBrowserClosed: (r) => console.log('browser closed:', r) });
  const priv = provider as unknown as {
    openVerifiedConversation: (t: { profileUrl: string; expectedFullName: string; expectedFirstName: string }) => Promise<Opened>;
    closeConversationOverlay: (scope: Page | Frame, container: Locator | null, page?: Page) => Promise<void>;
    navigate: (p: Page, url: string) => Promise<void>;
  };
  await provider.initialize();
  console.log('FEED:', (await provider.getAccountState({ navigate: true })).state);
  const opened = await priv.openVerifiedConversation({ profileUrl, expectedFullName: fullName, expectedFirstName: fullName.split(/\s+/)[0] });
  if (!opened.ok) {
    console.log('OPEN FAILED', JSON.stringify(opened.result));
    await provider.close();
    return;
  }
  const { page, scope, container } = opened;
  console.log('branch:', scope === page ? 'navigation (composer on top page)' : 'overlay (composer in hidden frame)', '| top url:', page.url().split('?')[0]);
  for (const wait of [0, 3000, 6000]) {
    if (wait) await page.waitForTimeout(wait);
    console.log(`TOP DOCUMENT +${wait}ms:`, JSON.stringify(await page.evaluate(TOP_PROBE), null, 1).replace(/ACoAA[\w-]+/g, 'ACoAA…'));
  }
  await priv.closeConversationOverlay(scope, container, page);
  await priv.navigate(page, 'https://www.linkedin.com/feed/');
  console.log('AFTER:', (await provider.getAccountState({ navigate: false })).state);
  await provider.close();
}
main().catch((err) => {
  console.error('diagnostic failed:', err);
  process.exit(1);
});
