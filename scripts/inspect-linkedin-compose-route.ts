/**
 * READ-ONLY diagnostic: reproduce the account-state classification on the
 * full-page "new message" route (/messaging/thread/new/?recipient=...) that
 * the profile "Message" control navigates to when the overlay is not used.
 * Opens the profile, reads the Message control's href, navigates to it,
 * then reports the collected signals + classification, header/nav facts,
 * composer text (if LinkedIn restored a draft) and Send-button presence.
 * Never types, never clicks Send.
 *   esbuild-bundle then: node scripts/electron-node.cjs scripts/.bundle/inspect-linkedin-compose-route.cjs <profile url> "<Full Name>"
 */
import { resolve } from 'node:path';
import { LinkedInBrowserProvider } from '../src/core/linkedin/LinkedInBrowserProvider';
import { classifyAccountState } from '../src/core/linkedin/account-state';

const [, , profileUrl, fullName] = process.argv;
if (!profileUrl || !fullName) {
  console.error('usage: <profile url> "<Full Name>"');
  process.exit(2);
}
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');

const NAV_PROBE = `(() => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false; if (el.getClientRects().length === 0) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
  const roots = Array.from(document.querySelectorAll('header, nav, #global-nav, [role="banner"], [role="navigation"]'));
  const describe = (el) => ({ tag: el.tagName.toLowerCase(), id: el.id || null, role: el.getAttribute('role'), visible: vis(el), links: Array.from(el.querySelectorAll('a[href]')).filter(vis).map((a) => (a.getAttribute('href') || '').slice(0, 60)).slice(0, 12), imgButtons: Array.from(el.querySelectorAll('button, a')).filter((b) => vis(b) && b.querySelector('img')).map((b) => ((b.getAttribute('aria-label') || b.innerText || '').replace(/\\s+/g, ' ').trim()).slice(0, 40)).slice(0, 6) });
  const composers = Array.from(document.querySelectorAll('[role="textbox"][contenteditable="true"], .msg-form__contenteditable')).filter(vis).map((c) => ({ text: (c.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300), inForm: !!c.closest('form') }));
  const sendButtons = Array.from(document.querySelectorAll('button')).filter((b) => vis(b) && /^send$/i.test((b.innerText || '').trim())).map((b) => ({ disabled: b.disabled, type: b.type }));
  const bubbles = document.querySelectorAll('li.msg-s-message-list__event, .msg-s-event-listitem__body').length;
  const pills = Array.from(document.querySelectorAll('button[aria-label^="Remove "]')).map((b) => b.getAttribute('aria-label'));
  const headings = Array.from(document.querySelectorAll('h1,h2,h3')).filter(vis).map((h) => (h.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 50)).slice(0, 10);
  const frames = Array.from(document.querySelectorAll('iframe')).map((f) => (f.getAttribute('src') || '').slice(0, 80));
  return { url: location.href, title: document.title, navRoots: roots.map(describe), composers, sendButtons, bubbles, pills, headings, frames, bodyStart: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300) };
})()`;

async function main(): Promise<void> {
  const provider = new LinkedInBrowserProvider({ profileDir, getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 45_000 }), onBrowserClosed: (r) => console.log('browser closed:', r) });
  const priv = provider as unknown as {
    ensurePage: () => Promise<import('playwright-core').Page>;
    collectSignals: (p: import('playwright-core').Page) => Promise<Record<string, unknown>>;
    navigate: (p: import('playwright-core').Page, url: string) => Promise<void>;
    inspectSettled: (p: import('playwright-core').Page) => Promise<unknown>;
  };
  await provider.initialize();
  const feed = await provider.getAccountState({ navigate: true });
  console.log('FEED:', feed.state, '|', feed.reason);
  if (feed.state !== 'CONNECTED') {
    await provider.close();
    process.exit(1);
  }
  const page = await priv.ensurePage();
  await priv.navigate(page, profileUrl);
  await page.waitForTimeout(4000);
  const profileState = await priv.inspectSettled(page);
  console.log('PROFILE:', JSON.stringify(profileState));
  const href = await page.evaluate(`(() => { const a = Array.from(document.querySelectorAll('main a')).find((x) => (x.innerText || '').trim() === 'Message' && /messaging/.test(x.getAttribute('href') || '')); return a ? a.getAttribute('href') : null; })()`);
  console.log('MESSAGE CONTROL HREF:', href ? String(href).replace(/ACoAA[\w-]+/g, 'ACoAA…') : null);
  if (!href) {
    await provider.close();
    process.exit(1);
  }
  const composeUrl = new URL(String(href), 'https://www.linkedin.com').toString();
  await priv.navigate(page, composeUrl);
  // The gating inspection the send path now uses, run at the same moment the failed send inspected (right after load).
  const gate = (await (priv as unknown as { safeInspectSettled: (p: import('playwright-core').Page) => Promise<{ state: string; reason: string }> }).safeInspectSettled(page));
  console.log('GATE (safeInspectSettled at t=0):', JSON.stringify(gate));
  const samples: unknown[] = [];
  for (const t of [0, 3000, 6000, 10000]) {
    if (t) await page.waitForTimeout(t === 3000 ? 3000 : 3000 + (t - 6000 > 0 ? 1000 : 0));
    const sig = await priv.collectSignals(page);
    const cls = classifyAccountState(sig as never);
    samples.push({ afterMs: t, url: String(sig.url).replace(/ACoAA[\w-]+/g, 'ACoAA…'), state: cls.state, reason: cls.reason, authenticatedSignals: sig.authenticatedSignals, hasAuthenticatedNav: sig.hasAuthenticatedNav, hasCaptchaWidget: sig.hasCaptchaWidget, hasVerificationCodeInput: sig.hasVerificationCodeInput, hasLoginForm: sig.hasLoginForm, title: sig.title });
  }
  console.log('COMPOSE ROUTE SAMPLES:', JSON.stringify(samples, null, 1));
  const probe = (await page.evaluate(NAV_PROBE)) as Record<string, unknown>;
  probe.url = String(probe.url).replace(/ACoAA[\w-]+/g, 'ACoAA…');
  console.log('COMPOSE ROUTE DOM:', JSON.stringify(probe, null, 1));
  // Frames: the messaging app may live in an iframe on this route too.
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    try {
      const fp = (await f.evaluate(NAV_PROBE)) as Record<string, unknown>;
      console.log('FRAME', f.url().slice(0, 80), JSON.stringify({ composers: fp.composers, sendButtons: fp.sendButtons, bubbles: fp.bubbles, pills: fp.pills, navRoots: (fp.navRoots as unknown[]).length }, null, 1));
    } catch (err) {
      console.log('FRAME', f.url().slice(0, 80), 'probe failed:', String(err).slice(0, 100));
    }
  }
  // Back to the feed so the profile is left in a neutral place; nothing was typed or sent.
  await priv.navigate(page, 'https://www.linkedin.com/feed/');
  console.log('AFTER:', (await provider.getAccountState({ navigate: false })).state);
  await provider.close();
}
main().catch((err) => {
  console.error('diagnostic failed:', err);
  process.exit(1);
});
