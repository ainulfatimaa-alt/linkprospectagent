import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { looksLikeEverydayBrowserProfile } from '../linkedin/browser-paths';

/** True when one folder is the other or contains it (case-insensitive, as on Windows). */
function overlaps(a: string, b: string): boolean {
  const ra = resolve(a).toLowerCase();
  const rb = resolve(b).toLowerCase();
  if (ra === rb) return true;
  const ab = relative(ra, rb);
  const ba = relative(rb, ra);
  return (!ab.startsWith('..') && !ab.includes(':')) || (!ba.startsWith('..') && !ba.includes(':'));
}

/**
 * Every platform (LinkedIn, Facebook, Instagram, Reddit) must have its own
 * browser profile folder: cookies are never shared between platforms. Throws
 * when two folders are the same or one is inside another, or when a folder
 * looks like an everyday Chrome/Edge profile.
 */
export function assertIsolatedProfiles(profiles: Record<string, string>): void {
  const entries = Object.entries(profiles);
  for (const [name, dir] of entries) {
    if (looksLikeEverydayBrowserProfile(dir)) throw new Error(`The ${name} browser profile must not be an everyday Chrome/Edge profile.`);
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      if (overlaps(entries[i][1], entries[j][1])) throw new Error(`The ${entries[i][0]} and ${entries[j][0]} browser profiles must be separate folders (cookies are never shared between platforms).`);
    }
  }
}

/**
 * Remove one dedicated research profile folder (its saved sign-in goes with
 * it). Refuses everyday browser profiles and any folder that overlaps
 * another platform's profile.
 */
export async function removeDedicatedProfile(dir: string, otherProfiles: string[]): Promise<void> {
  if (looksLikeEverydayBrowserProfile(dir)) throw new Error('Refusing to remove an everyday Chrome/Edge profile.');
  for (const other of otherProfiles) if (overlaps(dir, other)) throw new Error('Refusing to remove a folder shared with another platform profile.');
  if (!existsSync(dir)) return;
  // The browser may hold its files for a moment after closing.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
