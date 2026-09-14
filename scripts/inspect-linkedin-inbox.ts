/**
 * READ-ONLY diagnostic: opens the messaging inbox in the dedicated profile,
 * lists the first conversations, opens ONE 1:1 thread (never a group / InMail)
 * and prints the thread exactly as LinkedIn renders it: participant link,
 * message events (sender, time, datetime attr, body), date headings. Never
 * types, never sends.
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/inspect-linkedin-inbox.ts [index]
 */
import { chromium } from 'playwright-core';
import { resolve } from 'node:path';

const pick = Number(process.argv[2] ?? '0');
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');

const LIST_PROBE = `(() => {
  const ws = new RegExp('[\\\\s]+', 'g');
  const t = (el) => (el && el.innerText || '').replace(ws, ' ').trim();
  const items = Array.from(document.querySelectorAll('li.msg-conversation-listitem, .msg-conversations-container__conversations-list > li, li[class*="msg-conversation"]'));
  return items.slice(0, 15).map((li, i) => ({ i, name: t(li.querySelector('h3, .msg-conversation-listitem__participant-names, [class*="participant-names"]')).slice(0, 40), snippet: t(li.querySelector('p, [class*="message-snippet"]')).slice(0, 60), time: t(li.querySelector('time')).slice(0, 20), group: /group|and \\d+ others/i.test(t(li)), cls: (li.getAttribute('class') || '').slice(0, 50) }));
})()`;

const THREAD_PROBE = `(() => {
  const ws = new RegExp('[\\\\s]+', 'g');
  const t = (el) => (el && el.innerText || '').replace(ws, ' ').trim();
  const vis = (el) => { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const header = document.querySelector('.msg-thread, .msg-convo-wrapper, main');
  const participantLinks = Array.from(document.querySelectorAll('a[href*="/in/"]')).filter(vis).map((a) => ({ href: a.getAttribute('href'), text: t(a).slice(0, 40), cls: (a.getAttribute('class') || '').split(' ').filter((c) => /msg-/.test(c)).slice(0, 3).join(' ') })).slice(0, 8);
  const headings = Array.from(document.querySelectorAll('h2, h3')).filter(vis).map((h) => ({ tag: h.tagName, text: t(h).slice(0, 50), cls: (h.getAttribute('class') || '').split(' ').filter((c) => /msg-/.test(c)).slice(0, 2).join(' ') })).slice(0, 10);
  const list = document.querySelector('ul.msg-s-message-list-content, .msg-s-message-list, [class*="msg-s-message-list"]');
  const events = Array.from(document.querySelectorAll('li.msg-s-message-list__event, .msg-s-message-list__event')).map((ev, i) => ({
    i,
    cls: (ev.getAttribute('class') || '').split(' ').filter((c) => /msg-/.test(c)).slice(0, 3).join(' '),
    dateHeading: t(ev.querySelector('time.msg-s-message-list__time-heading, .msg-s-message-list__time-heading')),
    senderName: t(ev.querySelector('.msg-s-message-group__name')),
    senderLink: (ev.querySelector('a.msg-s-message-group__profile-link, .msg-s-message-group__meta a[href*="/in/"], a[href*="/in/"]') || {}).getAttribute ? (ev.querySelector('a.msg-s-message-group__profile-link, .msg-s-message-group__meta a[href*="/in/"], a[href*="/in/"]').getAttribute('href')) : null,
    timeText: t(ev.querySelector('time.msg-s-message-group__timestamp, .msg-s-message-group__timestamp')),
    timeDatetime: (ev.querySelector('time') || { getAttribute: () => null }).getAttribute('datetime'),
    body: t(ev.querySelector('.msg-s-event-listitem__body, p.msg-s-event-listitem__body, .msg-s-event__content p, p')).slice(0, 90),
    isSystem: /msg-s-event-listitem--system|msg-s-message-list__event--system/.test(ev.getAttribute('class') || '')
  }));
  const timeHeadings = Array.from(document.querySelectorAll('time')).map((x) => ({ text: t(x).slice(0, 30), datetime: x.getAttribute('datetime'), cls: (x.getAttribute('class') || '').slice(0, 50) })).slice(0, 20);
  return { url: location.href, participantLinks, headings, listCls: list ? (list.getAttribute('class') || '').slice(0, 80) : null, eventCount: events.length, events, timeHeadings, visibleThreadText: header ? t(header).slice(0, 900) : null };
})()`;

async function main(): Promise<void> {
  const ctx = await chromium.launchPersistentContext(profileDir, { channel: 'chrome', headless: false, viewport: null, chromiumSandbox: true, args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,900'] });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto('https://www.linkedin.com/messaging/', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('load').catch(() => undefined);
  await page.waitForTimeout(6000);
  const list = (await page.evaluate(LIST_PROBE)) as { i: number; name: string; group: boolean }[];
  console.log('CONVERSATIONS', JSON.stringify(list, null, 1));
  const items = page.locator('li.msg-conversation-listitem, .msg-conversations-container__conversations-list > li, li[class*="msg-conversation"]');
  const n = await items.count();
  console.log('list items:', n, '| opening index', pick);
  if (n > pick) {
    await items.nth(pick).click({ timeout: 10_000 });
    await page.waitForTimeout(5000);
  }
  console.log('THREAD', JSON.stringify(await page.evaluate(THREAD_PROBE), null, 1));
  await ctx.close();
}
main().catch((err) => {
  console.error('inspection failed:', err);
  process.exit(1);
});
