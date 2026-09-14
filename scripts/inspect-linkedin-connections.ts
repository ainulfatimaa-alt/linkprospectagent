/**
 * READ-ONLY diagnostic: opens the dedicated LinkProspect profile on the
 * "My connections" page and prints the structure LinkedIn currently uses for
 * connection cards (never clicks, never scrolls more than once, never sends).
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/inspect-linkedin-connections.ts
 */
import { chromium } from 'playwright-core';
import { resolve } from 'node:path';

const URL_ = 'https://www.linkedin.com/mynetwork/invite-connect/connections/';
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');

const PROBE = `(() => {
  const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const txt = (el) => (el && el.innerText || '').split(/[ \t\n]+/).join(' ').trim();
  const profileLinks = Array.from(document.querySelectorAll('main a[href*="/in/"]')).filter(vis);
  // Group by nearest list item / card ancestor to understand the card structure.
  const cards = [];
  const seen = new Set();
  for (const a of profileLinks) {
    let card = a;
    for (let i = 0; i < 8 && card.parentElement; i++) { card = card.parentElement; if (card.tagName === 'LI' || card.getAttribute('role') === 'listitem' || (card.querySelectorAll('a[href*="/in/"]').length >= 1 && card.parentElement && card.parentElement.querySelectorAll(':scope > *').length > 3)) break; }
    if (seen.has(card)) continue; seen.add(card);
    cards.push({
      cardTag: card.tagName.toLowerCase(), cardRole: card.getAttribute('role') || undefined, cardCls: (card.getAttribute('class') || '').slice(0, 80) || undefined,
      cardDataAttrs: Array.from(card.attributes).filter((x) => x.name.startsWith('data-')).map((x) => x.name + '=' + x.value.slice(0, 40)),
      parentTag: card.parentElement && card.parentElement.tagName.toLowerCase(), parentRole: card.parentElement && card.parentElement.getAttribute('role'), siblings: card.parentElement ? card.parentElement.children.length : 0,
      links: Array.from(card.querySelectorAll('a[href*="/in/"]')).slice(0, 3).map((l) => ({ href: l.getAttribute('href'), aria: l.getAttribute('aria-label') || undefined, text: txt(l).slice(0, 50), hasImg: !!l.querySelector('img'), imgAlt: (l.querySelector('img') && l.querySelector('img').getAttribute('alt')) || undefined })),
      texts: Array.from(card.querySelectorAll('p, span, div')).map((e) => txt(e)).filter((t) => t && t.length < 120).slice(0, 6),
      buttons: Array.from(card.querySelectorAll('button')).map((b) => (b.getAttribute('aria-label') || txt(b)).slice(0, 40)).slice(0, 4)
    });
    if (cards.length >= 4) break;
  }
  const headings = Array.from(document.querySelectorAll('h1, h2')).map(txt).filter(Boolean).slice(0, 8);
  const lists = Array.from(document.querySelectorAll('main ul, main ol, main [role="list"]')).map((l) => ({ tag: l.tagName.toLowerCase(), role: l.getAttribute('role'), cls: (l.getAttribute('class') || '').slice(0, 60), items: l.children.length, profileLinks: l.querySelectorAll('a[href*="/in/"]').length })).filter((l) => l.profileLinks > 0).slice(0, 5);
  const showMore = Array.from(document.querySelectorAll('button')).filter((b) => /more|load/i.test(b.getAttribute('aria-label') || txt(b))).map((b) => (b.getAttribute('aria-label') || txt(b)).slice(0, 50)).slice(0, 5);
  return { url: location.href, title: document.title, headings, totalVisibleProfileLinks: profileLinks.length, lists, cards, showMore, legacy: { mnCards: document.querySelectorAll('li.mn-connection-card').length, finiteScroll: document.querySelectorAll('.scaffold-finite-scroll__load-button').length } };
})()`;

async function main(): Promise<void> {
  const ctx = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: false, viewport: null, chromiumSandbox: true, args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,900'] });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(URL_, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('load').catch(() => undefined);
  await page.waitForTimeout(5000);
  const first = await page.evaluate(PROBE);
  // One gentle scroll to see whether the list grows (read-only).
  await page.evaluate('window.scrollTo(0, document.body.scrollHeight)');
  await page.waitForTimeout(3000);
  const afterScroll = await page.evaluate('(() => ({ visibleProfileLinks: Array.from(document.querySelectorAll(\'main a[href*="/in/"]\')).length, url: location.href }))()');
  console.log(JSON.stringify({ first, afterScroll }, null, 2));
  await ctx.close();
}
main().catch((err) => { console.error('inspection failed:', err); process.exit(1); });
