import type { AppDatabase } from '../database/database';
import { ConfigurationError, ValidationError } from '../errors';
import { maskKey } from '../../shared/utils/sanitize';

/** Names of the credentials the app keeps. Nothing else can be stored. */
export const SECRET_NAMES = ['groqApiKey', 'redditClientId', 'redditClientSecret', 'metaAccessToken', 'googleClientSecret', 'googleRefreshToken'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];
/**
 * Credentials the renderer may see the masked status of. The Google client
 * secret and refresh token are managed only by the meeting automation in the
 * main process: not even a masked hint of them leaves it.
 */
export const PUBLIC_SECRET_NAMES = ['groqApiKey', 'redditClientId', 'redditClientSecret', 'metaAccessToken'] as const;
export type PublicSecretName = (typeof PUBLIC_SECRET_NAMES)[number];

/**
 * Operating-system protected encryption. In the app this is Electron's
 * safeStorage (DPAPI on Windows: only the same Windows user on the same
 * machine can decrypt). Tests inject a fake.
 */
export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(cipherText: string): string;
}

/** Used where no OS encryption exists (CLI scripts): storing is refused instead of falling back to plaintext. */
export const UNAVAILABLE_CIPHER: SecretCipher = {
  isAvailable: () => false,
  encrypt: () => {
    throw new ConfigurationError('Secure storage is not available on this system.');
  },
  decrypt: () => {
    throw new ConfigurationError('Secure storage is not available on this system.');
  }
};

export interface SecretStatus {
  configured: boolean;
  /** Masked (e.g. gsk_••••a1b2); never the value. */
  hint: string | null;
  updatedAt: string | null;
  /** Stored but cannot be decrypted (database moved to another Windows user / machine). */
  unreadable: boolean;
}

/**
 * Encrypted credentials in the `secrets` table. Values are only ever handled
 * in the main process; the renderer can set or clear a secret and read its
 * masked status, never read a value back.
 */
export class SecretStore {
  private readonly cache = new Map<SecretName, string | null>();

  constructor(
    private readonly db: AppDatabase,
    private readonly cipher: SecretCipher
  ) {}

  get available(): boolean {
    return this.cipher.isAvailable();
  }

  set(name: SecretName, value: string): void {
    if (!SECRET_NAMES.includes(name)) throw new ValidationError(`Unknown secret "${name}".`);
    const v = value.trim();
    if (!v) throw new ValidationError('The value is empty.');
    if (v.length > 4096) throw new ValidationError('The value is too long.');
    if (!this.cipher.isAvailable()) throw new ConfigurationError('Windows secure storage is not available, so the credential was NOT saved (it is never stored in plain text).');
    const cipherText = this.cipher.encrypt(v);
    this.db
      .prepare(`INSERT INTO secrets (name, ciphertext, hint, updated_at) VALUES (@name, @cipherText, @hint, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT(name) DO UPDATE SET ciphertext = excluded.ciphertext, hint = excluded.hint, updated_at = excluded.updated_at`)
      .run({ name, cipherText, hint: maskKey(v) });
    this.cache.set(name, v);
  }

  clear(name: SecretName): void {
    this.db.prepare('DELETE FROM secrets WHERE name = ?').run(name);
    this.cache.set(name, null);
  }

  /** The decrypted value, or null when unset / undecryptable. */
  get(name: SecretName): string | null {
    if (this.cache.has(name)) return this.cache.get(name) ?? null;
    const row = this.db.prepare('SELECT ciphertext FROM secrets WHERE name = ?').get(name) as { ciphertext: string } | undefined;
    let value: string | null = null;
    if (row && this.cipher.isAvailable()) {
      try {
        value = this.cipher.decrypt(row.ciphertext);
      } catch {
        value = null;
      }
    }
    this.cache.set(name, value);
    return value;
  }

  status(): Record<PublicSecretName, SecretStatus> {
    const rows = this.db.prepare('SELECT name, hint, updated_at FROM secrets').all() as { name: SecretName; hint: string | null; updated_at: string }[];
    const out = {} as Record<PublicSecretName, SecretStatus>;
    for (const name of PUBLIC_SECRET_NAMES) {
      const row = rows.find((r) => r.name === name);
      out[name] = { configured: Boolean(row), hint: row?.hint ?? null, updatedAt: row?.updated_at ?? null, unreadable: Boolean(row) && this.get(name) === null };
    }
    return out;
  }
}
