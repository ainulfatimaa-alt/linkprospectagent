import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decidePause, isChallengeState, isRestrictionState } from '../src/core/linkedin/pause-policy';
import { ensureWritableDirectory, looksLikeEverydayBrowserProfile, resolveLinkedInProfileDir } from '../src/core/linkedin/browser-paths';
import { LINKEDIN_ACCOUNT_STATES } from '../src/shared/types/linkedin';

describe('pause policy', () => {
  it('does not pause on healthy or neutral states', () => {
    for (const s of ['CONNECTED', 'LOGIN_REQUIRED', 'DISCONNECTED', 'UNKNOWN'] as const) {
      const d = decidePause(s, 'check');
      expect(d.pauseSession).toBe(false);
      expect(d.persistPauseSetting).toBe(false);
    }
  });

  it('always pauses and persists on restrictions, in any context', () => {
    for (const s of ['TEMPORARILY_RESTRICTED', 'SUSPICIOUS_ACTIVITY'] as const) {
      for (const ctx of ['login-flow', 'check'] as const) {
        const d = decidePause(s, ctx);
        expect(d.pauseSession).toBe(true);
        expect(d.persistPauseSetting).toBe(true);
        expect(d.keepWaitingForUser).toBe(false);
      }
    }
  });

  it('keeps waiting for the user during the interactive login flow on captcha/2FA/checkpoint', () => {
    for (const s of ['CAPTCHA', 'VERIFICATION_REQUIRED', 'CHECKPOINT'] as const) {
      const d = decidePause(s, 'login-flow');
      expect(d.pauseSession).toBe(true);
      expect(d.persistPauseSetting).toBe(false);
      expect(d.keepWaitingForUser).toBe(true);
      expect(d.reason).toMatch(/complete it in the linkedin browser/i);
    }
  });

  it('persists the pause when a challenge appears outside the login flow', () => {
    for (const s of ['CAPTCHA', 'VERIFICATION_REQUIRED', 'CHECKPOINT'] as const) {
      const d = decidePause(s, 'check');
      expect(d.pauseSession).toBe(true);
      expect(d.persistPauseSetting).toBe(true);
      expect(d.keepWaitingForUser).toBe(false);
    }
  });

  it('classifies every state as either challenge or not', () => {
    for (const s of LINKEDIN_ACCOUNT_STATES) {
      expect(typeof isChallengeState(s)).toBe('boolean');
      if (isRestrictionState(s)) expect(isChallengeState(s)).toBe(true);
    }
  });
});

describe('browser profile paths', () => {
  it('uses data/browser/linkedin-profile in development', () => {
    expect(resolveLinkedInProfileDir({ isPackaged: false, projectRoot: 'C:/proj' })).toBe(resolve('C:/proj', 'data', 'browser', 'linkedin-profile'));
  });

  it('uses userData when packaged and refuses without it', () => {
    expect(resolveLinkedInProfileDir({ isPackaged: true, userDataDir: 'C:/Users/x/AppData/Roaming/linkprospect-agent', projectRoot: 'C:/Program Files/LP' })).toBe(
      resolve('C:/Users/x/AppData/Roaming/linkprospect-agent', 'browser', 'linkedin-profile')
    );
    expect(() => resolveLinkedInProfileDir({ isPackaged: true, projectRoot: 'C:/Program Files/LP' })).toThrow(/userData/);
  });

  it('honours an explicit override', () => {
    expect(resolveLinkedInProfileDir({ override: 'D:/lp-profile', isPackaged: true, projectRoot: 'x' })).toBe(resolve('D:/lp-profile'));
  });

  it('never accepts an everyday Chrome/Edge profile', () => {
    expect(looksLikeEverydayBrowserProfile('C:\\Users\\dell\\AppData\\Local\\Google\\Chrome\\User Data')).toBe(true);
    expect(looksLikeEverydayBrowserProfile('C:\\Users\\dell\\AppData\\Local\\Google\\Chrome\\User Data\\Default')).toBe(true);
    expect(looksLikeEverydayBrowserProfile('C:\\Users\\dell\\AppData\\Local\\Microsoft\\Edge\\User Data')).toBe(true);
    expect(looksLikeEverydayBrowserProfile('C:\\proj\\data\\browser\\linkedin-profile')).toBe(false);
  });

  it('creates the directory recursively and verifies it is writable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lp-profile-'));
    const target = join(dir, 'a', 'b', 'linkedin-profile');
    ensureWritableDirectory(target);
    expect(existsSync(target)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});
