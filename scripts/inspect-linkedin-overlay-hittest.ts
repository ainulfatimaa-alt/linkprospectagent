/**
 * READ-ONLY diagnostic: how the messaging overlay iframe maps to the top
 * document for pointer hit-testing. Reports the iframe's box / transform /
 * zoom, the frame-local boxes of composer, Send button and recipient pill,
 * and what the TOP document returns from elementFromPoint at those mapped
 * points (is it the iframe, or something covering it?). No clicks, no text.
 *   esbuild-bundle, then: node scripts/electron-node.cjs scripts/.bundle/hittest.cjs <profile url> "<Full Name>"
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
type Opened = { ok: true; page: Page; scope: Page | Frame; composer: Locator; container: Locator | null } | { ok: false; result: unknown };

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
  const { page, scope, container } = opened;
  if (scope === page) {
    console.log('composer is on the top page this time (navigation branch); nothing to map. url=', page.url().split('?')[0]);
  } else {
    const frame = scope as Frame;
    const local = await frame.evaluate(() => {
      const box = (el: Element | null): number[] | null => { if (!el) return null; const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map((n) => Math.round(n)); };
      const composer = document.querySelector('.msg-form__contenteditable[contenteditable="true"], form.msg-form [role="textbox"][contenteditable="true"]');
      const send = Array.from(document.querySelectorAll('button')).find((b) => /^send$/i.test((b.innerText || '').trim())) ?? null;
      const pill = document.querySelector('button[aria-label^="Remove "]');
      return { composer: box(composer), send: box(send), sendDisabled: send ? (send as HTMLButtonElement).disabled : null, pill: box(pill), frameViewport: [window.innerWidth, window.innerHeight], devicePixelRatio: window.devicePixelRatio };
    });
    console.log('frame-local boxes:', JSON.stringify(local));
    const top = await page.evaluate((local) => {
      const iframe = Array.from(document.querySelectorAll('iframe')).find((f) => /\/preload\//.test(f.getAttribute('src') || '')) as HTMLIFrameElement | undefined;
      if (!iframe) return { error: 'preload iframe not found in top document' };
      const r = iframe.getBoundingClientRect();
      const cs = getComputedStyle(iframe);
      const parentChain: string[] = [];
      let p: Element | null = iframe.parentElement;
      while (p && parentChain.length < 6) { const pcs = getComputedStyle(p); parentChain.push(`${p.tagName.toLowerCase()} transform=${pcs.transform} zoom=${(pcs as unknown as { zoom?: string }).zoom ?? '-'} position=${pcs.position}`); p = p.parentElement; }
      const probe = (b: number[] | null, label: string): unknown => {
        if (!b) return { label, box: null };
        const x = r.left + b[0] + b[2] / 2;
        const y = r.top + b[1] + Math.min(b[3] / 2, 12);
        const hit = document.elementFromPoint(x, y);
        const stack = (document as unknown as { elementsFromPoint: (x: number, y: number) => Element[] }).elementsFromPoint(x, y).slice(0, 4).map((e) => `${e.tagName.toLowerCase()}${e === iframe ? '#PRELOAD-IFRAME' : ''}.${(e.getAttribute('class') || '').split(' ').filter(Boolean).slice(0, 2).join('.')}`);
        return { label, mappedPoint: [Math.round(x), Math.round(y)], topHit: hit === iframe ? 'THE IFRAME (ok)' : hit ? `${hit.tagName.toLowerCase()}.${(hit.getAttribute('class') || '').split(' ').filter(Boolean).slice(0, 2).join('.')}` : 'none', stack };
      };
      return {
        iframeBox: [r.left, r.top, r.width, r.height].map((n) => Math.round(n)),
        iframeStyle: { transform: cs.transform, zoom: (cs as unknown as { zoom?: string }).zoom, position: cs.position, pointerEvents: cs.pointerEvents, visibility: cs.visibility, opacity: cs.opacity },
        parentChain,
        viewport: [window.innerWidth, window.innerHeight],
        composer: probe(local.composer, 'composer'),
        send: probe(local.send, 'send'),
        pill: probe(local.pill, 'pill')
      };
    }, local);
    console.log('top-document mapping:', JSON.stringify(top, null, 1));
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
