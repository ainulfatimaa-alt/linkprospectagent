/**
 * READ-ONLY-SAFE diagnostic of how LinkedIn's message composer accepts and
 * reflects text. Uses a recipient-less "new message" compose page so no
 * person is addressed; types a SYNTHETIC sentence (no client content),
 * reads it back through innerText / textContent / innerHTML (letters
 * redacted), reports lengths, first differing index and code points
 * around the difference, then clears the composer. Never clicks Send.
 *   esbuild-bundle, then: node scripts/electron-node.cjs scripts/.bundle/composer-io.cjs
 */
import { resolve } from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { LinkedInBrowserProvider } from '../src/core/linkedin/LinkedInBrowserProvider';
import { LINKEDIN_SELECTORS, messageTextMatches } from '../src/core/linkedin/linkedin-dom';

const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');
// Same shape as a real stage-0 draft (greeting, curly apostrophes U+2019, commas, question mark) but entirely synthetic.
const SYNTHETIC = 'Hi Alex, we’re connected here but haven’t had a chance to say hello. I see you’re an architect. How are things going for you?';

const cp = (s: string): string => [...s].map((ch) => 'U+' + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')).join(' ');
const redactHtml = (html: string): string => html.replace(/>([^<]*)</g, (_m, t: string) => '>' + t.replace(/[A-Za-z0-9]/g, 'x') + '<').slice(0, 600);
function diff(expected: string, actual: string): Record<string, unknown> {
  const norm = (t: string): string => t.replace(/\s+/g, ' ').trim();
  const e = norm(expected);
  const a = norm(actual);
  let i = 0;
  while (i < e.length && i < a.length && e[i] === a[i]) i++;
  return {
    expectedLength: expected.length,
    actualLength: actual.length,
    normalizedExpectedLength: e.length,
    normalizedActualLength: a.length,
    equalAfterWhitespaceNorm: e === a,
    firstDiffIndex: e === a ? -1 : i,
    expectedAround: e === a ? null : cp(e.slice(Math.max(0, i - 3), i + 4)),
    actualAround: e === a ? null : cp(a.slice(Math.max(0, i - 3), i + 4)),
    actualNonAscii: [...new Set([...actual].filter((ch) => ch.charCodeAt(0) > 127).map((ch) => 'U+' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')))]
  };
}

async function readAll(composer: Locator): Promise<Record<string, unknown>> {
  const innerText = await composer.innerText().catch((e) => `ERR ${String(e).slice(0, 60)}`);
  const textContent = (await composer.textContent().catch(() => null)) ?? '';
  const html = await composer.evaluate((el) => el.innerHTML).catch(() => '');
  const childTags = await composer.evaluate((el) => Array.from(el.childNodes).map((n) => (n.nodeType === 3 ? '#text' : (n as Element).tagName.toLowerCase()))).catch(() => []);
  return { innerText: diff(SYNTHETIC, innerText), textContent: diff(SYNTHETIC, textContent), matches: messageTextMatches(innerText, SYNTHETIC), childTags, html: redactHtml(html) };
}

async function main(): Promise<void> {
  const provider = new LinkedInBrowserProvider({ profileDir, getLaunchConfig: () => ({ channel: 'auto', navigationTimeoutMs: 45_000 }), onBrowserClosed: (r) => console.log('browser closed:', r) });
  const priv = provider as unknown as { ensurePage: () => Promise<Page>; navigate: (p: Page, url: string) => Promise<void> };
  await provider.initialize();
  console.log('FEED:', (await provider.getAccountState({ navigate: true })).state);
  const page = await priv.ensurePage();
  await priv.navigate(page, 'https://www.linkedin.com/messaging/compose/');
  let composer: Locator | null = null;
  const deadline = Date.now() + 20_000;
  while (!composer && Date.now() < deadline) {
    for (const sel of LINKEDIN_SELECTORS.composer) {
      const loc = page.locator(sel).filter({ visible: true }).first();
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
        composer = loc;
        console.log('composer selector:', sel);
        break;
      }
    }
    if (!composer) await page.waitForTimeout(500);
  }
  if (!composer) {
    console.log('NO COMPOSER');
    await provider.close();
    return;
  }
  console.log('recipient pills:', JSON.stringify(await page.locator('button[aria-label^="Remove "]').allTextContents()));
  console.log('BEFORE:', JSON.stringify(await readAll(composer)));

  // 0. what production does first: a pointer click on the composer (trial = actionability check only)
  const clickTrial = await composer.click({ timeout: 3_000, trial: true }).then(() => 'ok').catch((e) => 'not actionable: ' + String(e).split('\n').join(' ').slice(0, 260));
  console.log('composer pointer-click actionability:', clickTrial);
  const overlap = await composer.evaluate((el) => { const r = el.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 12)); return { composerBox: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], elementAtCenter: hit ? `${hit.tagName.toLowerCase()}.${(hit.getAttribute('class') || '').split(' ').slice(0, 2).join('.')}` : null, composerContainsHit: !!hit && el.contains(hit) }; });
  console.log('element at composer point:', JSON.stringify(overlap));

  // 1. fill() WITHOUT a pointer click (Playwright fill focuses programmatically)
  await composer.fill(SYNTHETIC, { timeout: 10_000 }).catch((e) => console.log('fill threw:', String(e).slice(0, 120)));
  await page.waitForTimeout(300);
  console.log('AFTER fill +300ms:', JSON.stringify(await readAll(composer)));
  await page.waitForTimeout(2000);
  console.log('AFTER fill +2300ms:', JSON.stringify(await readAll(composer)));
  const sendState = await page.locator('form.msg-form button[type="submit"], button.msg-form__send-button').first().evaluate((b) => ({ disabled: (b as HTMLButtonElement).disabled, text: (b as HTMLElement).innerText.trim() })).catch(() => null);
  console.log('send button after fill:', JSON.stringify(sendState));

  // 2. clear as production does (fill '' then keyboard)
  await composer.fill('', { timeout: 3_000 }).catch(() => undefined);
  console.log('AFTER clear:', JSON.stringify(await readAll(composer)));

  // 3. keyboard typing after a programmatic focus (no pointer)
  await composer.focus({ timeout: 5_000 }).catch((e) => console.log('focus threw:', String(e).slice(0, 100)));
  await page.keyboard.type(SYNTHETIC, { delay: 8 });
  await page.waitForTimeout(300);
  console.log('AFTER keyboard +300ms:', JSON.stringify(await readAll(composer)));
  await page.waitForTimeout(2000);
  console.log('AFTER keyboard +2300ms:', JSON.stringify(await readAll(composer)));

  // 4. clean up: empty composer, leave on the feed. Nothing was addressed or sent.
  await composer.fill('', { timeout: 3_000 }).catch(() => undefined);
  await page.keyboard.press('Control+A').catch(() => undefined);
  await page.keyboard.press('Delete').catch(() => undefined);
  console.log('AFTER cleanup:', JSON.stringify((await readAll(composer)).innerText));
  await priv.navigate(page, 'https://www.linkedin.com/feed/');
  console.log('AFTER:', (await provider.getAccountState({ navigate: false })).state);
  await provider.close();
}
main().catch((err) => {
  console.error('diagnostic failed:', err);
  process.exit(1);
});
