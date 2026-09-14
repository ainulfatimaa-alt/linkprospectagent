/**
 * READ-ONLY diagnostic: opens one profile, clicks its own "Message" control
 * (retrying once if the overlay was not ready), waits for the compose window
 * inside the messaging-overlay iframe and prints every control of that
 * window (visible or not) so the correct close control can be chosen.
 * Never types, never sends.
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/inspect-linkedin-compose.ts https://www.linkedin.com/in/<slug>
 */
import { chromium, type Frame } from 'playwright-core';
import { resolve } from 'node:path';

const target = process.argv[2];
if (!target) {
  console.error('usage: inspect-linkedin-compose.ts <profile url>');
  process.exit(2);
}
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');

const WINDOW_PROBE = `(() => {
  const ws = new RegExp('[\\\\s]+', 'g');
  const t = (el) => (el && el.innerText || '').replace(ws, ' ').trim();
  const vis = (el) => { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const composer = document.querySelector('[contenteditable="true"][role="textbox"], form.msg-form [contenteditable="true"]');
  let win = composer;
  for (let i = 0; i < 14 && win; i++) { if (win.querySelector('h2, h3, [role="heading"]') && (win.getAttribute('class') || '').indexOf('msg-overlay-conversation-bubble') >= 0) break; win = win.parentElement; }
  if (!win) { win = composer; for (let i = 0; i < 10 && win; i++) { if (win.querySelector('h2, h3, [role="heading"]')) break; win = win.parentElement; } }
  const controls = win ? Array.from(win.querySelectorAll('button, a')).map((b) => ({ tag: b.tagName, aria: b.getAttribute('aria-label'), text: t(b).slice(0, 40), cls: (b.getAttribute('class') || '').split(' ').filter((c) => /msg-|overlay|control|close|dismiss/.test(c)).slice(0, 4).join(' '), visible: vis(b), y: Math.round(b.getBoundingClientRect().top) })) : [];
  return { composerFound: !!composer, composerVisible: composer ? vis(composer) : false, windowCls: win ? (win.getAttribute('class') || '').slice(0, 120) : null, windowHeading: win ? t(win.querySelector('h2, h3, [role="heading"]')) : null, controls, bubbles: Array.from(document.querySelectorAll('.msg-overlay-conversation-bubble, [class*="msg-overlay-conversation-bubble"]')).map((b) => ({ cls: (b.getAttribute('class') || '').slice(0, 100), visible: vis(b), heading: t(b.querySelector('h2, h3')) })) };
})()`;

async function main(): Promise<void> {
  const ctx = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: false, viewport: null, chromiumSandbox: true, args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,900'] });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(target, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('load').catch(() => undefined);
  await page.waitForTimeout(5000);
  const overlay = (): Frame | undefined => page.frames().find((f) => f.url().includes('/preload/'));
  console.log('overlay frame present before click:', Boolean(overlay()));
  const control = page.locator('main a, main button').filter({ hasText: /^\s*Message\s*$/ }).filter({ visible: true }).first();
  await control.click({ timeout: 10_000 });
  let found = false;
  for (let attempt = 1; attempt <= 2 && !found; attempt++) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !found) {
      const f = overlay();
      if (f) {
        const probe = (await f.evaluate(WINDOW_PROBE).catch(() => null)) as { composerVisible: boolean } | null;
        if (probe?.composerVisible) found = true;
      }
      if (!found) await page.waitForTimeout(1000);
    }
    console.log(`attempt ${attempt}: composer visible = ${found}`);
    if (!found && attempt === 1) {
      await control.click({ timeout: 10_000 }).catch(() => undefined);
    }
  }
  const f = overlay();
  if (f) {
    const w = (await f.evaluate(WINDOW_PROBE)) as { composerVisible: boolean; controls: { aria: string | null; text: string; visible: boolean }[] };
    console.log('composer visible:', w.composerVisible, '| pill:', w.controls.find((c) => /^Remove /.test(c.aria ?? ''))?.aria ?? 'none');
    if (process.argv[3] === '--cleanup') {
      // Cleanup experiment (read-only w.r.t. messages): remove the recipient pill so the empty draft is discarded, then collapse the overlay.
      const pill = f.locator('button[aria-label^="Remove "]').filter({ visible: true }).first();
      if ((await pill.count()) > 0) {
        await pill.click({ timeout: 5000 });
        await page.waitForTimeout(1500);
      }
      const after = (await f.evaluate(WINDOW_PROBE)) as { composerVisible: boolean; controls: { aria: string | null; text: string; visible: boolean }[] };
      console.log('after pill removal - composer visible:', after.composerVisible, '| pill:', after.controls.find((c) => /^Remove /.test(c.aria ?? ''))?.aria ?? 'none');
      const bubble = page.locator('button.msg-overlay-bubble-header__button, [class*="msg-overlay-bubble-header__button"]').filter({ visible: true }).first();
      console.log('main-page overlay bubble buttons:', await bubble.count());
      if ((await bubble.count()) > 0) {
        await bubble.click({ timeout: 5000 }).catch((e) => console.log('bubble click failed', String(e).slice(0, 80)));
        await page.waitForTimeout(1500);
        const collapsed = (await f.evaluate(WINDOW_PROBE).catch(() => null)) as { composerVisible: boolean } | null;
        console.log('after collapse - composer visible:', collapsed?.composerVisible);
      }
    }
  }
  await ctx.close();
}
main().catch((err) => {
  console.error('inspection failed:', err);
  process.exit(1);
});
