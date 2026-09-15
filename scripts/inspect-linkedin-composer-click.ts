/**
 * READ-ONLY diagnostic: run the production open path (profile -> verified
 * Message control -> composer -> recipient check) and then check whether a
 * POINTER click on the composer would be intercepted (Playwright `trial`
 * click = actionability checks only; nothing is clicked or typed). Reports
 * which element sits over the composer. Tidies the overlay afterwards.
 *   esbuild-bundle, then: node scripts/electron-node.cjs scripts/.bundle/composer-click.cjs <profile url> "<Full Name>"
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
type Opened = { ok: true; page: Page; scope: Page | Frame; composer: Locator; container: Locator | null; headerName: string | null; isNewConversation: boolean } | { ok: false; result: unknown };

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
  const { page, scope, composer, container } = opened;
  console.log('opened:', JSON.stringify({ topUrl: page.url().replace(/ACoAA[\w-]+/g, 'ACoAA…').split('?')[0], composerScope: scope === page ? 'page' : 'frame:' + (scope as Frame).url().split('?')[0], isNew: opened.isNewConversation, header: opened.headerName }));
  const text = (await composer.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  console.log('composer text length before anything:', text.length);
  for (let i = 0; i < 3; i++) {
    const trial = await composer.click({ timeout: 2_000, trial: true }).then(() => 'actionable').catch((e) => 'NOT actionable: ' + String(e).split('\n').filter((l) => /intercepts|Timeout/.test(l)).join(' | ').slice(0, 220));
    const over = await composer.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const pts = [[r.left + r.width / 2, r.top + 10], [r.left + 20, r.top + r.height / 2], [r.left + r.width / 2, r.top + r.height / 2]];
      return pts.map(([x, y]) => { const hit = document.elementFromPoint(x, y); return hit ? `${hit.tagName.toLowerCase()}.${(hit.getAttribute('class') || '').split(' ').filter(Boolean).slice(0, 2).join('.')}${el.contains(hit) ? ' (inside composer)' : ''}` : 'none'; });
    }).catch((e) => String(e).slice(0, 80));
    const typeahead = await scope.locator('.msg-connections-typeahead-container, .msg-connections-typeahead__entity-description').filter({ visible: true }).count().catch(() => -1);
    console.log(`probe ${i + 1}: pointer click ${trial} | elements over composer: ${JSON.stringify(over)} | visible typeahead nodes: ${typeahead}`);
    await page.waitForTimeout(2000);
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
