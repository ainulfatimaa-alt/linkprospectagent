import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface DatabasePathOptions {
  /** Explicit override (e.g. LINKPROSPECT_DB_PATH). */
  override?: string | null;
  /** Electron's app.getPath('userData') when running inside Electron. */
  userDataDir?: string | null;
  /** True when running from a packaged build; the install dir is treated as read-only. */
  isPackaged: boolean;
  /** Project root used for the development location `data/linkprospect.sqlite`. */
  projectRoot: string;
}

export const DB_FILE_NAME = 'linkprospect.sqlite';

/**
 * Resolve where the SQLite file lives.
 *
 * - Explicit override always wins (useful for tests and CLI migrations).
 * - Packaged builds MUST use the userData directory because the install
 *   directory (Program Files) is not guaranteed to be writable.
 * - Development uses `<project>/data/linkprospect.sqlite`.
 */
export function resolveDatabasePath(options: DatabasePathOptions): string {
  if (options.override && options.override.trim().length > 0) {
    return resolve(options.override);
  }
  if (options.isPackaged) {
    if (!options.userDataDir) {
      throw new Error('Packaged app requires a userData directory for the database.');
    }
    return resolve(options.userDataDir, DB_FILE_NAME);
  }
  return resolve(options.projectRoot, 'data', DB_FILE_NAME);
}

export function ensureDirectoryFor(filePath: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}
