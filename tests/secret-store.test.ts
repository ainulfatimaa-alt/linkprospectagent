import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/outreach-harness';
import type { SecretCipher } from '../src/core/secrets/secret-store';

/** A reversible stand-in for Windows DPAPI that is NOT a no-op (ciphertext differs from plaintext). */
const fakeCipher: SecretCipher = { isAvailable: () => true, encrypt: (p) => Buffer.from(`enc:${[...p].reverse().join('')}`).toString('base64'), decrypt: (c) => [...Buffer.from(c, 'base64').toString().replace(/^enc:/, '')].reverse().join('') };

let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  h = null;
});

describe('encrypted credential storage', () => {
  it('stores only ciphertext; reads back the value; status shows a masked hint only', () => {
    h = createHarness({ groqKey: null, extra: { secretCipher: fakeCipher } });
    h.ctx.secrets.set('redditClientSecret', 'super-secret-value-123');
    const row = h.ctx.db.prepare('SELECT ciphertext, hint FROM secrets WHERE name = ?').get('redditClientSecret') as { ciphertext: string; hint: string };
    expect(row.ciphertext).not.toContain('super-secret');
    expect(row.hint).toBe('supe...-123');
    expect(h.ctx.secrets.get('redditClientSecret')).toBe('super-secret-value-123');
    const status = h.ctx.secrets.status();
    expect(status.redditClientSecret).toMatchObject({ configured: true, hint: 'supe...-123', unreadable: false });
    expect(JSON.stringify(status)).not.toContain('super-secret-value');
    h.ctx.secrets.clear('redditClientSecret');
    expect(h.ctx.secrets.get('redditClientSecret')).toBeNull();
  });

  it('without OS encryption nothing is stored (never plaintext)', () => {
    h = createHarness({ groqKey: null });
    expect(h.ctx.secrets.available).toBe(false);
    expect(() => h!.ctx.secrets.set('metaAccessToken', 'token-value')).toThrow(/NOT saved/);
    expect((h.ctx.db.prepare('SELECT COUNT(*) AS c FROM secrets').get() as { c: number }).c).toBe(0);
  });

  it('a stored Groq key takes precedence over .env; the .env key keeps working when none is stored', () => {
    h = createHarness({ groqKey: 'gsk_from_env_1234567890', extra: { secretCipher: fakeCipher } });
    expect(h.ctx.groq.getStatus().keyHint).toBe('gsk_...7890');
    h.ctx.secrets.set('groqApiKey', 'gsk_saved_in_app_ABCDEFGH');
    expect(h.ctx.groq.getStatus().keyHint).toBe('gsk_...EFGH');
    h.ctx.secrets.clear('groqApiKey');
    expect(h.ctx.groq.getStatus().keyHint).toBe('gsk_...7890');
  });

  it('a value encrypted under another Windows user is reported unreadable, not crashed on', () => {
    const other = createHarness({ groqKey: null, extra: { secretCipher: { ...fakeCipher, decrypt: () => { throw new Error('DPAPI: wrong user'); } } } });
    try {
      other.ctx.db.prepare(`INSERT INTO secrets (name, ciphertext, hint) VALUES ('metaAccessToken', 'x', 'EAAB...xyz')`).run();
      expect(other.ctx.secrets.get('metaAccessToken')).toBeNull();
      expect(other.ctx.secrets.status().metaAccessToken).toMatchObject({ configured: true, unreadable: true });
    } finally {
      void other.cleanup();
    }
  });
});
