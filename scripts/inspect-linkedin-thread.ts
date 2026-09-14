/**
 * READ-ONLY diagnostic for the 2026 profile + messaging overlay markup.
 * Opens one profile in the dedicated profile, verifies the name (h2/title),
 * locates the exact-text "Message" control, opens the conversation overlay
 * and prints its structure. Never types, never sends.
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/inspect-linkedin-thread.ts https://www.linkedin.com/in/<slug>
 */
import { chromium } from 'playwright-core';
import { resolve } from 'node:path';

const target = process.argv[2];
if (!target) {
  console.error('usage: inspect-linkedin-thread.ts <profile url>');
  process.exit(2);
}
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');

// Plain JS in strings (no TS syntax, no template-literal escapes needed for regexes: use RegExp constructors).
const PROFILE_PROBE = `(() => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const ws = new RegExp('[\\\\s\\\\u00a0]+', 'g');
  const t = (el) => (el && el.innerText || '').replace(ws, ' ').trim();
  const main = document.querySelector('main');
  const h2s = main ? Array.from(main.querySelectorAll('h2')).filter(vis).slice(0, 3).map((h) => ({ text: t(h), y: Math.round(h.getBoundingClientRect().top) })) : [];
  const exact = (el) => t(el) === 'Message' || t(el).toLowerCase() === 'message';
  const msg = main ? Array.from(main.querySelectorAll('a, button')).filter((el) => vis(el) && exact(el)).map((el) => ({ tag: el.tagName, href: el.getAttribute('href'), aria: el.getAttribute('aria-label'), role: el.getAttribute('role'), y: Math.round(el.getBoundingClientRect().top), h2Above: (() => { const h = main.querySelector('h2'); return h ? Math.round(el.getBoundingClientRect().top - h.getBoundingClientRect().top) : null; })() })) : [];
  return { url: location.href, title: document.title, h2s, messageControls: msg, h1InMain: main ? main.querySelectorAll('h1').length : -1 };
})()`;

const THREAD_PROBE = `(() => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const ws = new RegExp('[\\\\s\\\\u00a0]+', 'g');
  const t = (el) => (el && el.innerText || '').replace(ws, ' ').trim();
  const path = (el, n) => { const p = []; let a = el; for (let i = 0; i < n && a; i++) { p.push(a.tagName + (a.id ? '#' + a.id : '') + (a.getAttribute('role') ? '[' + a.getAttribute('role') + ']' : '') + (a.getAttribute('aria-label') ? '{' + a.getAttribute('aria-label').slice(0, 25) + '}' : '')); a = a.parentElement; } return p.join(' < '); };
  const editable = Array.from(document.querySelectorAll('[contenteditable="true"], textarea')).filter(vis).map((e) => ({ tag: e.tagName, role: e.getAttribute('role'), aria: e.getAttribute('aria-label'), placeholder: e.getAttribute('placeholder') || e.getAttribute('data-placeholder') || e.getAttribute('aria-placeholder'), path: path(e, 10) }));
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], aside, [role="complementary"]')).filter(vis).map((d) => ({ tag: d.tagName, role: d.getAttribute('role'), aria: d.getAttribute('aria-label'), text: t(d).slice(0, 160) }));
  // Anything that looks like a conversation container: an ancestor of the composer with a heading naming someone.
  const comp = editable.length ? document.querySelectorAll('[contenteditable="true"], textarea') : [];
  let container = null;
  if (comp.length) { let a = Array.from(comp).find(vis) || comp[0]; for (let i = 0; i < 14 && a; i++) { if (a.querySelector('h1, h2, h3, [role="heading"]') && t(a).length > 40) { container = a; break; } a = a.parentElement; } }
  const containerInfo = container ? { tag: container.tagName, role: container.getAttribute('role'), aria: container.getAttribute('aria-label'), id: container.id, path: path(container, 4), headings: Array.from(container.querySelectorAll('h1, h2, h3, [role="heading"]')).filter(vis).slice(0, 5).map((h) => ({ tag: h.tagName, text: t(h).slice(0, 60), aria: h.getAttribute('aria-label') })), lists: Array.from(container.querySelectorAll('ul, ol, [role="list"], [role="log"], [role="feed"]')).slice(0, 5).map((l) => ({ tag: l.tagName, role: l.getAttribute('role'), aria: l.getAttribute('aria-label'), children: l.children.length })), times: Array.from(container.querySelectorAll('time')).slice(0, 8).map((x) => ({ text: t(x), datetime: x.getAttribute('datetime'), path: path(x, 4) })), links: Array.from(container.querySelectorAll('a[href*="/in/"], a[href*="/messaging/"]')).slice(0, 6).map((a) => ({ href: a.getAttribute('href'), text: t(a).slice(0, 40), aria: a.getAttribute('aria-label') })), buttons: Array.from(container.querySelectorAll('button')).filter(vis).slice(0, 12).map((b) => ({ text: t(b).slice(0, 25), aria: b.getAttribute('aria-label'), type: b.getAttribute('type') })), textSample: t(container).slice(0, 600) } : null;
  // Message-like blocks: elements inside the container with a p that has text and a sibling/ancestor with a name or time.
  const events = [];
  if (container) {
    const ps = Array.from(container.querySelectorAll('p')).filter((p) => vis(p) && t(p).length > 0).slice(0, 12);
    for (const p of ps) events.push({ text: t(p).slice(0, 70), path: path(p, 6), prevSiblingText: p.previousElementSibling ? t(p.previousElementSibling).slice(0, 40) : null, parentAria: p.parentElement && p.parentElement.getAttribute('aria-label') });
  }
  const anyMsgClass = document.querySelectorAll('[class*="msg-"]').length;
  return { url: location.href, editable, dialogs, container: containerInfo, events, anyMsgClass, bodyTail: t(document.body).slice(-300) };
})()`;

async function main(): Promise<void> {
  const ctx = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: false, viewport: null, chromiumSandbox: true, args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,900'] });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(target, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('load').catch(() => undefined);
  await page.waitForTimeout(5000);
  const profile = await page.evaluate(PROFILE_PROBE);
  console.log('PROFILE', JSON.stringify(profile, null, 1));
  const control = page.locator('main a, main button').filter({ hasText: /^\s*Message\s*$/ }).filter({ visible: true }).first();
  const n = await control.count();
  console.log('exact-text Message controls via Playwright:', n);
  if (n === 0) {
    await ctx.close();
    return;
  }
  await control.click({ timeout: 10_000 });
  await page.waitForTimeout(9000);
  console.log('URL after click:', page.url());
  console.log('FRAMES:', JSON.stringify(page.frames().map((f) => ({ url: f.url().slice(0, 120), name: f.name() })), null, 1));
  const CLOSE_PROBE = `(() => { const vis = (el) => { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }; return Array.from(document.querySelectorAll('button, a')).filter((b) => vis(b)).map((b) => ({ tag: b.tagName, aria: b.getAttribute('aria-label'), text: (b.innerText || '').trim().slice(0, 30), cls: (b.getAttribute('class') || '').split(' ').filter((c) => /close|dismiss|minimi|overlay|bubble/i.test(c)).join(' ') })).filter((b) => /close|dismiss|minimi/i.test((b.aria || '') + ' ' + b.text + ' ' + b.cls)); })()`;
  for (const frame of page.frames()) {
    if (!/linkedin\.com\/preload/.test(frame.url())) continue;
    console.log('OVERLAY CLOSE CONTROLS:', JSON.stringify(await frame.evaluate(CLOSE_PROBE), null, 1));
    const BUBBLES = `(() => { const vis = (el) => { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }; const ws = new RegExp('[\\s]+', 'g'); const t = (el) => (el.innerText || '').replace(ws, ' ').trim(); const buttons = Array.from(document.querySelectorAll('button')).filter(vis).map((b) => ({ aria: b.getAttribute('aria-label'), text: t(b).slice(0, 30), type: b.getAttribute('type'), cls: (b.getAttribute('class') || '').split(' ').filter((c) => /msg-|overlay|header|control/.test(c)).slice(0, 3).join(' '), y: Math.round(b.getBoundingClientRect().top), x: Math.round(b.getBoundingClientRect().left) })); const editable = Array.from(document.querySelectorAll('[contenteditable="true"]')).map((e) => ({ aria: e.getAttribute('aria-label'), visible: vis(e) })); const headers = Array.from(document.querySelectorAll('h2, h3')).filter(vis).map((h) => ({ text: t(h).slice(0, 40), y: Math.round(h.getBoundingClientRect().top) })); return { buttons, editable, headers, frameSize: { w: innerWidth, h: innerHeight } }; })()`;
    console.log('OVERLAY BUBBLES:', JSON.stringify(await frame.evaluate(BUBBLES), null, 1));
    const thread = (await frame.evaluate(THREAD_PROBE)) as { editable: unknown[]; container: unknown; anyMsgClass: number };
    console.log('composer present:', thread.editable.length > 0);
  }
  await ctx.close();
}
main().catch((err) => {
  console.error('inspection failed:', err);
  process.exit(1);
});
