/**
 * READ-ONLY diagnostic: opens the dedicated LinkProspect LinkedIn profile on
 * /feed/ and prints which authenticated-navigation / challenge signals the
 * current LinkedIn markup exposes. Never types, clicks or navigates beyond
 * the feed. Run with:
 *   node scripts/electron-node.cjs node_modules/tsx/dist/cli.mjs scripts/inspect-linkedin-feed.ts
 */
import { chromium } from 'playwright-core';
import { resolve } from 'node:path';

const LINKEDIN_FEED = 'https://www.linkedin.com/feed/';
const profileDir = process.env.LINKPROSPECT_BROWSER_PROFILE_DIR ?? resolve(process.cwd(), 'data', 'browser', 'linkedin-profile');

// Plain JavaScript (no TS syntax): evaluated as a string so the TS toolchain cannot inject helpers.
const PROBE = `(() => {
  const vis = (el) => {
    if (!el) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const describe = (el) => ({
    tag: el.tagName.toLowerCase(),
    id: el.id || undefined,
    cls: (el.getAttribute('class') || '').slice(0, 120) || undefined,
    href: el.getAttribute('href') || undefined,
    aria: el.getAttribute('aria-label') || undefined,
    role: el.getAttribute('role') || undefined,
    text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60) || undefined,
    visible: vis(el)
  });
  const q = (sel) => Array.from(document.querySelectorAll(sel)).slice(0, 8).map(describe);
  const navItems = Array.from(document.querySelectorAll('header nav a, header nav button')).slice(0, 30).map((el) => ({
    tag: el.tagName.toLowerCase(),
    href: el.getAttribute('href') || undefined,
    aria: el.getAttribute('aria-label') || undefined,
    text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40) || undefined,
    role: el.getAttribute('role') || undefined,
    type: el.getAttribute('type') || undefined,
    popup: el.getAttribute('aria-haspopup') || el.getAttribute('aria-expanded') || undefined,
    hasImg: !!el.querySelector('img'),
    imgAlt: (el.querySelector('img') && el.querySelector('img').getAttribute('alt')) || undefined,
    visible: vis(el)
  }));
  const headerVisible = Array.from(document.querySelectorAll('header')).filter(vis).map((h) => ({ text: (h.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 100), navs: h.querySelectorAll('nav').length, rect: h.getBoundingClientRect().toJSON() }));
  const skipLinks = Array.from(document.querySelectorAll('a[href^="#"]')).slice(0, 8).map((a) => ({ href: a.getAttribute('href'), text: (a.innerText || '').trim().slice(0, 40) }));
  const meta = { lang: document.documentElement.lang, dataAttrs: Array.from(document.body.attributes).map((a) => a.name).slice(0, 10) };
  return {
    navItems,
    headerVisible,
    skipLinks,
    meta,
    url: location.href,
    title: document.title,
    landmarks: {
      header: q('header'),
      nav: q('nav'),
      banner: q('[role="banner"]'),
      navigation: q('[role="navigation"]'),
      globalNav: q('#global-nav, .global-nav, header.global-nav, nav.global-nav')
    },
    links: {
      feed: q('a[href*="/feed/"], a[href="/feed"]'),
      mynetwork: q('a[href*="/mynetwork/"]'),
      jobs: q('a[href*="/jobs/"]'),
      messaging: q('a[href*="/messaging/"]'),
      notifications: q('a[href*="/notifications/"]'),
      me: q('button[aria-label*="Me" i], [aria-label*="account" i], img[alt*="Photo of" i], .global-nav__me, .global-nav__me-photo, [data-view-name*="profile" i]')
    },
    captchaSelectors: {
      captchaInternal: q('#captcha-internal'),
      iframesCaptcha: q('iframe[src*="captcha"], iframe[title*="captcha" i], iframe[src*="recaptcha"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"]'),
      gRecaptcha: q('.g-recaptcha'),
      anyChallenge: q('[id*="captcha" i], [class*="captcha" i], [data-captcha], [id*="challenge" i]')
    },
    verificationInputs: q('input[name="pin"], input[autocomplete="one-time-code"], input[name*="verification" i]'),
    loginForm: q('input#username, input[name="session_key"], form.login__form'),
    headings: Array.from(document.querySelectorAll('h1, h2, [role="alert"]')).slice(0, 12).map((h) => (h.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80)),
    bodySample: (document.body && document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 300)
  };
})()`;

async function main(): Promise<void> {
  const ctx = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: false,
    viewport: null,
    chromiumSandbox: true,
    args: ['--no-first-run', '--no-default-browser-check', '--window-size=1200,900']
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(LINKEDIN_FEED, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('load').catch(() => undefined);
  await page.waitForTimeout(4000);
  const report = await page.evaluate(PROBE);
  console.log(JSON.stringify(report, null, 2));
  await ctx.close();
}

main().catch((err) => {
  console.error('inspection failed:', err);
  process.exit(1);
});
