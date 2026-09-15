/**
 * READ-ONLY diagnostic that follows the production send path up to (and not
 * including) typing: open profile -> verify heading -> find the "Message"
 * control the provider would use -> wait for the overlay -> click it ->
 * then, every second for 15 s, record the top-level URL, frames, the
 * account-state signals + classification of the TOP page, and where a
 * composer / recipient pill exists (top page vs frames). Never types, never
 * clicks Send. Prints no cookies, tokens or storage.
 *   esbuild-bundle, then: node scripts/electron-node.cjs scripts/.bundle/inspect-linkedin-message-click.cjs <profile url> "<Full Name>"
 */
import { resolve } from 'node:path';
import type { Frame, Locator, Page } from 'playwright-core';
import { LinkedInBrowserProvider } from '../src/core/linkedin/LinkedInBrowserProvider';
import { classifyAccountState, type PageSignals } from '../src/core/linkedin/account-state';
import { PROFILE_2026 } from '../src/core/linkedin/linkedin-dom';

const [, , profileUrl, fullName] = process.argv;
if (!profileUrl || !fullName) {
  console.error('usage: <profile url> "<Full Name>"');
  process.exit(2);
}
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');
const scrub = (s: string): string => s.replace(/ACoAA[\w-]+/g, 'ACoAA…');

const PROBE = `(() => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false; if (el.getClientRects().length === 0) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const roots = Array.from(document.querySelectorAll('header, nav, #global-nav, [role="banner"], [role="navigation"]'));
  const navSummary = roots.map((el) => ({ tag: el.tagName.toLowerCase(), id: el.id || null, visible: vis(el), links: Array.from(el.querySelectorAll('a[href]')).filter(vis).map((a) => (a.getAttribute('href') || '').replace(/^https:\\/\\/www\\.linkedin\\.com/, '').slice(0, 40)).slice(0, 10), imgButtons: Array.from(el.querySelectorAll('button, a')).filter((b) => vis(b) && b.querySelector('img')).length }));
  const composers = Array.from(document.querySelectorAll('[role="textbox"][contenteditable="true"], .msg-form__contenteditable')).filter(vis).map((c) => ({ text: (c.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120), inForm: !!c.closest('form'), cls: (c.getAttribute('class') || '').slice(0, 60) }));
  const sendButtons = Array.from(document.querySelectorAll('button')).filter((b) => vis(b) && /^send$/i.test((b.innerText || '').trim())).map((b) => ({ disabled: b.disabled }));
  const pills = Array.from(document.querySelectorAll('button[aria-label^="Remove "]')).map((b) => b.getAttribute('aria-label'));
  const anyProfileLinks = Array.from(document.querySelectorAll('a[href*="/in/"]')).filter(vis).length;
  const meImg = Array.from(document.querySelectorAll('img')).filter((i) => vis(i) && /photo|profile|me\\b/i.test(i.getAttribute('alt') || '')).length;
  return { url: location.href, title: document.title, readyState: document.readyState, navSummary, composers, sendButtons, pills, anyProfileLinks, meImg, bodyStart: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 200) };
})()`;

async function main(): Promise<void> {
  const provider = new LinkedInBrowserProvider({ profileDir, getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 45_000 }), onBrowserClosed: (r) => console.log('browser closed:', r) });
  const priv = provider as unknown as {
    ensurePage: () => Promise<Page>;
    collectSignals: (p: Page) => Promise<PageSignals>;
    navigate: (p: Page, url: string) => Promise<void>;
    inspectSettled: (p: Page) => Promise<{ state: string; reason: string }>;
    firstVisible: (scope: Page | Frame, selectors: readonly string[], timeoutMs: number) => Promise<Locator | null>;
    findMessageControl: (page: Page, heading: Locator | null, target: { profileUrl: string; expectedFullName: string; expectedFirstName: string }) => Promise<Locator | null>;
    waitForOverlayReady: (page: Page, timeoutMs: number) => Promise<void>;
    context: { pages(): Page[] } | null;
  };
  await provider.initialize();
  const feed = await provider.getAccountState({ navigate: true });
  console.log('FEED:', feed.state, '|', feed.reason);
  if (feed.state !== 'CONNECTED') {
    await provider.close();
    process.exit(1);
  }
  const page = await priv.ensurePage();
  const pagesBefore = priv.context?.pages().length ?? -1;
  await priv.navigate(page, profileUrl);
  const profile = await priv.inspectSettled(page);
  console.log('PROFILE:', profile.state, '|', profile.reason, '| pages in context:', pagesBefore);
  const target = { profileUrl, expectedFullName: fullName, expectedFirstName: fullName.split(/\s+/)[0] };
  const heading = await priv.firstVisible(page, PROFILE_2026.nameHeading, 20_000);
  console.log('HEADING:', heading ? (await heading.innerText()).replace(/\s+/g, ' ').trim() : null);
  const control = await priv.findMessageControl(page, heading, target);
  if (!control) {
    console.log('NO MESSAGE CONTROL');
    await provider.close();
    process.exit(1);
  }
  console.log('MESSAGE CONTROL:', scrub((await control.getAttribute('href')) ?? '(no href)'), '| tag:', await control.evaluate((el) => el.tagName));
  const overlayBefore = page.frames().filter((f) => f !== page.mainFrame()).map((f) => f.url().slice(0, 60));
  console.log('FRAMES BEFORE CLICK:', JSON.stringify(overlayBefore));
  const t0 = Date.now();
  await priv.waitForOverlayReady(page, 8_000);
  console.log('overlay wait took', Date.now() - t0, 'ms');
  const clickAt = Date.now();
  await control.click({ timeout: 10_000, noWaitAfter: true }).catch((err) => console.log('click error:', String(err).slice(0, 100)));
  console.log('CLICKED at +0 ms (not waiting for navigation)');
  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(1000);
    const pages = priv.context?.pages() ?? [];
    let sig: PageSignals | null = null;
    let cls: { state: string; reason: string } | null = null;
    try {
      sig = await priv.collectSignals(page);
      cls = classifyAccountState(sig);
    } catch (err) {
      console.log('  collectSignals threw:', String(err).slice(0, 120));
    }
    let probe: Record<string, unknown> | null = null;
    try {
      probe = (await page.evaluate(PROBE)) as Record<string, unknown>;
    } catch (err) {
      probe = { error: String(err).slice(0, 120) };
    }
    const frameInfo: unknown[] = [];
    for (const f of page.frames()) {
      if (f === page.mainFrame() || !/linkedin\.com/i.test(f.url())) continue;
      try {
        const fp = (await f.evaluate(PROBE)) as Record<string, unknown>;
        frameInfo.push({ url: scrub(f.url().slice(0, 70)), composers: fp.composers, pills: fp.pills, sendButtons: fp.sendButtons, nav: (fp.navSummary as unknown[]).length });
      } catch (err) {
        frameInfo.push({ url: scrub(f.url().slice(0, 70)), error: String(err).slice(0, 80) });
      }
    }
    console.log(`+${Date.now() - clickAt} ms | pages=${pages.length} closed=${page.isClosed()} | top url=${scrub(page.url())}`);
    console.log('   state:', cls ? `${cls.state} (${cls.reason})` : 'n/a', '| signals:', JSON.stringify(sig?.authenticatedSignals ?? null), 'nav:', sig?.hasAuthenticatedNav, 'captcha:', sig?.hasCaptchaWidget, 'login:', sig?.hasLoginForm, 'verify:', sig?.hasVerificationCodeInput);
    console.log('   top DOM:', JSON.stringify({ title: probe?.title, ready: probe?.readyState, nav: probe?.navSummary, composers: probe?.composers, pills: probe?.pills, send: probe?.sendButtons, profileLinks: probe?.anyProfileLinks, meImg: probe?.meImg, body: scrub(String(probe?.bodyStart ?? '')) }));
    if (frameInfo.length) console.log('   frames:', JSON.stringify(frameInfo));
  }
  await priv.navigate(page, 'https://www.linkedin.com/feed/');
  console.log('AFTER:', (await provider.getAccountState({ navigate: false })).state);
  await provider.close();
}
main().catch((err) => {
  console.error('diagnostic failed:', err);
  process.exit(1);
});
