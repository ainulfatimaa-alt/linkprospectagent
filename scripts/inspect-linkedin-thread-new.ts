/**
 * READ-ONLY diagnostic for the navigation branch of the profile "Message"
 * control: load the control's href as a top-level navigation (what a native
 * anchor click does), watch for the client-side redirect to
 * /messaging/thread/new/?recipient=..., and report the account-state
 * signals + classification and the header/composer DOM on every URL the
 * page passes through. Never types, never clicks Send.
 *   esbuild-bundle, then: node scripts/electron-node.cjs scripts/.bundle/thread-new.cjs <profile url>
 */
import { resolve } from 'node:path';
import type { Page } from 'playwright-core';
import { LinkedInBrowserProvider } from '../src/core/linkedin/LinkedInBrowserProvider';
import { classifyAccountState, type PageSignals } from '../src/core/linkedin/account-state';

const [, , profileUrl] = process.argv;
if (!profileUrl) {
  console.error('usage: <profile url>');
  process.exit(2);
}
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');
const scrub = (s: string): string => s.replace(/ACoAA[\w-]+/g, 'ACoAA…');

const PROBE = `(() => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false; if (el.getClientRects().length === 0) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const roots = Array.from(document.querySelectorAll('header, nav, #global-nav, [role="banner"], [role="navigation"]'));
  const navSummary = roots.map((el) => ({ tag: el.tagName.toLowerCase(), id: el.id || null, visible: vis(el), links: Array.from(el.querySelectorAll('a[href]')).filter(vis).map((a) => (a.getAttribute('href') || '').replace(/^https:\\/\\/www\\.linkedin\\.com/, '').slice(0, 40)).slice(0, 10), imgButtons: Array.from(el.querySelectorAll('button, a')).filter((b) => vis(b) && b.querySelector('img')).map((b) => ((b.getAttribute('aria-label') || b.innerText || '').replace(/\\s+/g, ' ').trim()).slice(0, 30)).slice(0, 4) }));
  const anyLinks = Array.from(document.querySelectorAll('a[href]')).filter(vis).map((a) => (a.getAttribute('href') || '').replace(/^https:\\/\\/www\\.linkedin\\.com/, '')).filter((h) => /\\/(feed|messaging|notifications|mynetwork|jobs|in)\\b/.test(h)).slice(0, 12);
  const composers = Array.from(document.querySelectorAll('[role="textbox"][contenteditable="true"], .msg-form__contenteditable')).filter(vis).map((c) => ({ text: (c.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120), inForm: !!c.closest('form') }));
  const sendButtons = Array.from(document.querySelectorAll('button')).filter((b) => vis(b) && /^send$/i.test((b.innerText || '').trim())).map((b) => ({ disabled: b.disabled }));
  const pills = Array.from(document.querySelectorAll('button[aria-label^="Remove "]')).map((b) => b.getAttribute('aria-label'));
  const bubbles = document.querySelectorAll('li.msg-s-message-list__event, .msg-s-event-listitem__body').length;
  return { url: location.href, title: document.title, readyState: document.readyState, navSummary, anyLinks, composers, sendButtons, pills, bubbles, iframes: Array.from(document.querySelectorAll('iframe')).map((f) => (f.getAttribute('src') || '').slice(0, 50)), bodyStart: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 220) };
})()`;

async function sample(priv: { collectSignals: (p: Page) => Promise<PageSignals> }, page: Page, label: string): Promise<void> {
  let cls = 'n/a';
  let sig: PageSignals | null = null;
  try {
    sig = await priv.collectSignals(page);
    const c = classifyAccountState(sig);
    cls = `${c.state} (${c.reason})`;
  } catch (err) {
    cls = `collectSignals threw: ${String(err).slice(0, 100)}`;
  }
  let probe: Record<string, unknown> = {};
  try {
    probe = (await page.evaluate(PROBE)) as Record<string, unknown>;
  } catch (err) {
    probe = { error: String(err).slice(0, 120) };
  }
  console.log(`[${label}] url=${scrub(page.url())} closed=${page.isClosed()}`);
  console.log('   state:', cls, '| signals:', JSON.stringify(sig?.authenticatedSignals ?? null), 'nav:', sig?.hasAuthenticatedNav, 'captcha:', sig?.hasCaptchaWidget, 'login:', sig?.hasLoginForm, 'verify:', sig?.hasVerificationCodeInput);
  console.log('   dom:', scrub(JSON.stringify(probe)).slice(0, 1400));
}

async function main(): Promise<void> {
  const provider = new LinkedInBrowserProvider({ profileDir, getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 45_000 }), onBrowserClosed: (r) => console.log('browser closed:', r) });
  const priv = provider as unknown as { ensurePage: () => Promise<Page>; collectSignals: (p: Page) => Promise<PageSignals>; navigate: (p: Page, url: string) => Promise<void> };
  await provider.initialize();
  const feed = await provider.getAccountState({ navigate: true });
  console.log('FEED:', feed.state);
  const page = await priv.ensurePage();
  await priv.navigate(page, profileUrl);
  await page.waitForTimeout(3000);
  const href = (await page.evaluate(`(() => { const a = Array.from(document.querySelectorAll('main a')).find((x) => (x.innerText || '').trim() === 'Message' && /messaging/.test(x.getAttribute('href') || '')); return a ? a.getAttribute('href') : null; })()`)) as string | null;
  if (!href) {
    console.log('NO MESSAGE HREF');
    await provider.close();
    process.exit(1);
  }
  const recipient = new URL(href, 'https://www.linkedin.com').searchParams.get('recipient');
  console.log('HREF:', scrub(href), '| recipient param present:', !!recipient);

  // Branch A: native anchor navigation = top-level goto of the href; watch the URL for 20 s.
  const t0 = Date.now();
  await page.goto(new URL(href, 'https://www.linkedin.com').toString(), { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch((e) => console.log('goto:', String(e).slice(0, 100)));
  let last = '';
  for (let i = 0; i < 20; i++) {
    const u = page.url();
    if (u !== last) {
      console.log(`+${Date.now() - t0} ms URL CHANGED -> ${scrub(u)}`);
      last = u;
      await sample(priv, page, `A t=${Date.now() - t0}ms`);
    }
    await page.waitForTimeout(1000);
  }
  await sample(priv, page, `A final t=${Date.now() - t0}ms`);

  // Branch A2: focus the (empty) composer the way typing would start - a single click, no text - and watch
  // whether the messaging app navigates / re-renders (URL change, header disappearing, composer replaced).
  const composerLoc = page.locator('form [role="textbox"][contenteditable="true"], .msg-form__contenteditable').filter({ visible: true }).first();
  const handleBefore = await composerLoc.elementHandle().catch(() => null);
  console.log('composer present before focus:', !!handleBefore);
  const tf = Date.now();
  await composerLoc.click({ timeout: 5_000 }).catch((e) => console.log('focus click failed:', String(e).slice(0, 80)));
  let lastUrl = page.url();
  for (let i = 0; i < 15; i++) {
    await page.waitForTimeout(1000);
    const u = page.url();
    const sameHandle = handleBefore ? await handleBefore.evaluate((el) => el.isConnected).catch(() => false) : null;
    if (u !== lastUrl || i % 3 === 0) {
      console.log(`+${Date.now() - tf} ms after focus: url ${u !== lastUrl ? 'CHANGED -> ' : '='} ${scrub(u)} | original composer still in DOM: ${sameHandle}`);
      await sample(priv, page, `A2 t=${Date.now() - tf}ms`);
      lastUrl = u;
    }
  }

  // Branch B: the route the operator observed, loaded directly.
  if (recipient) {
    const t1 = Date.now();
    await page.goto(`https://www.linkedin.com/messaging/thread/new/?recipient=${encodeURIComponent(recipient)}`, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch((e) => console.log('goto:', String(e).slice(0, 100)));
    for (const wait of [0, 2000, 3000, 5000]) {
      if (wait) await page.waitForTimeout(wait);
      await sample(priv, page, `B t=${Date.now() - t1}ms`);
    }
  }
  await priv.navigate(page, 'https://www.linkedin.com/feed/');
  console.log('AFTER:', (await provider.getAccountState({ navigate: false })).state);
  await provider.close();
}
main().catch((err) => {
  console.error('diagnostic failed:', err);
  process.exit(1);
});
