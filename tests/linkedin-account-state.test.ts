import { describe, expect, it } from 'vitest';
import { classifyAccountState, classifyUrl, isLinkedInHost, sanitizeUrl, type PageSignals } from '../src/core/linkedin/account-state';

const base: PageSignals = {
  url: 'https://www.linkedin.com/feed/',
  hasLoginForm: false,
  hasAuthenticatedNav: false,
  hasCaptchaWidget: false,
  hasVerificationCodeInput: false,
  alertText: '',
  visibleText: '',
  title: ''
};

const NOW = new Date('2026-09-14T08:00:00Z');

describe('classifyUrl', () => {
  it('recognises login URLs', () => {
    for (const u of [
      'https://www.linkedin.com/login',
      'https://www.linkedin.com/uas/login?session_redirect=%2Ffeed',
      'https://www.linkedin.com/checkpoint/lg/login-submit',
      'https://www.linkedin.com/authwall?trk=x',
      'https://www.linkedin.com/checkpoint/rm/sign-in-another-account'
    ]) {
      expect(classifyUrl(u), u).toBe('login');
    }
  });

  it('recognises challenge and checkpoint URLs', () => {
    expect(classifyUrl('https://www.linkedin.com/checkpoint/challenge/verify')).toBe('challenge');
    expect(classifyUrl('https://www.linkedin.com/checkpoint/challengesv2/abc')).toBe('challenge');
    expect(classifyUrl('https://www.linkedin.com/checkpoint/lg/other')).toBe('checkpoint');
  });

  it('recognises member areas', () => {
    expect(classifyUrl('https://www.linkedin.com/feed/')).toBe('authenticated-area');
    expect(classifyUrl('https://www.linkedin.com/messaging/thread/2-abc/')).toBe('authenticated-area');
    expect(classifyUrl('https://www.linkedin.com/in/someone/')).toBe('authenticated-area');
    expect(classifyUrl('https://www.linkedin.com/')).toBe('other');
  });
});

describe('sanitizeUrl / isLinkedInHost', () => {
  it('drops query strings and fragments', () => {
    expect(sanitizeUrl('https://www.linkedin.com/checkpoint/challenge/x?token=SECRET#frag')).toBe(
      'https://www.linkedin.com/checkpoint/challenge/x'
    );
    expect(sanitizeUrl('not a url')).toBeNull();
    expect(sanitizeUrl(null)).toBeNull();
  });

  it('only accepts linkedin.com hosts', () => {
    expect(isLinkedInHost('https://www.linkedin.com/feed/')).toBe(true);
    expect(isLinkedInHost('https://linkedin.com/')).toBe(true);
    expect(isLinkedInHost('https://evil-linkedin.com/')).toBe(false);
    expect(isLinkedInHost('https://linkedin.com.evil.net/')).toBe(false);
  });
});

describe('classifyAccountState', () => {
  it('CONNECTED when the authenticated navigation is on a member page', () => {
    const r = classifyAccountState({ ...base, hasAuthenticatedNav: true }, NOW);
    expect(r.state).toBe('CONNECTED');
    expect(r.isAuthenticated).toBe(true);
    expect(r.currentUrl).toBe('https://www.linkedin.com/feed/');
    expect(r.detectedAt).toBe(NOW.toISOString());
  });

  it('UNKNOWN on a member URL without the nav (still loading)', () => {
    expect(classifyAccountState(base, NOW).state).toBe('UNKNOWN');
  });

  it('LOGIN_REQUIRED when a login form is visible, even on the home page', () => {
    const r = classifyAccountState({ ...base, url: 'https://www.linkedin.com/', hasLoginForm: true, visibleText: 'welcome to your professional community' }, NOW);
    expect(r.state).toBe('LOGIN_REQUIRED');
    expect(r.isAuthenticated).toBe(false);
  });

  it('LOGIN_REQUIRED on a login URL and on sign-in prompt text without nav', () => {
    expect(classifyAccountState({ ...base, url: 'https://www.linkedin.com/login' }, NOW).state).toBe('LOGIN_REQUIRED');
    expect(classifyAccountState({ ...base, url: 'https://www.linkedin.com/', visibleText: 'sign in to linkedin. forgot password?' }, NOW).state).toBe('LOGIN_REQUIRED');
  });

  it('CHECKPOINT for challenge URLs without a more specific signal', () => {
    const r = classifyAccountState({ ...base, url: 'https://www.linkedin.com/checkpoint/challenge/AgF1', visibleText: "let's do a quick security verification" }, NOW);
    expect(r.state).toBe('CHECKPOINT');
  });

  it('CAPTCHA when a captcha widget is present or captcha text is on a challenge page', () => {
    expect(classifyAccountState({ ...base, url: 'https://www.linkedin.com/checkpoint/challenge/x', hasCaptchaWidget: true }, NOW).state).toBe('CAPTCHA');
    expect(
      classifyAccountState({ ...base, url: 'https://www.linkedin.com/checkpoint/challenge/x', visibleText: "let's do a quick security check. verify you're human" }, NOW).state
    ).toBe('CAPTCHA');
  });

  it('VERIFICATION_REQUIRED for 2FA / email-code pages', () => {
    expect(classifyAccountState({ ...base, url: 'https://www.linkedin.com/checkpoint/challenge/x', hasVerificationCodeInput: true }, NOW).state).toBe('VERIFICATION_REQUIRED');
    expect(
      classifyAccountState({ ...base, url: 'https://www.linkedin.com/checkpoint/challenge/x', visibleText: 'enter the code we sent to your email' }, NOW).state
    ).toBe('VERIFICATION_REQUIRED');
    expect(classifyAccountState({ ...base, url: 'https://www.linkedin.com/checkpoint/lg/login-submit', visibleText: 'two-step verification' }, NOW).state).toBe(
      'VERIFICATION_REQUIRED'
    );
  });

  it('TEMPORARILY_RESTRICTED beats everything else when shown as a heading/alert, even with the nav present', () => {
    const r = classifyAccountState(
      { ...base, hasAuthenticatedNav: true, alertText: 'your account has been temporarily restricted. contact support' },
      NOW
    );
    expect(r.state).toBe('TEMPORARILY_RESTRICTED');
    expect(r.isAuthenticated).toBe(false);
  });

  it('does NOT pause on feed posts that merely mention restrictions or verification (body text on member pages is ignored)', () => {
    const r = classifyAccountState(
      {
        ...base,
        hasAuthenticatedNav: true,
        visibleText: 'my friend said her account has been temporarily restricted after unusual activity; also enable two-factor!'
      },
      NOW
    );
    expect(r.state).toBe('CONNECTED');
  });

  it('LOGIN_REQUIRED from the login page title alone', () => {
    const r = classifyAccountState({ ...base, url: 'https://www.linkedin.com/', title: 'linkedin login, sign in | linkedin' }, NOW);
    expect(r.state).toBe('LOGIN_REQUIRED');
  });

  it('SUSPICIOUS_ACTIVITY on unusual-activity warnings', () => {
    const r = classifyAccountState({ ...base, url: 'https://www.linkedin.com/checkpoint/challenge/x', visibleText: 'we noticed some unusual activity on your account' }, NOW);
    expect(r.state).toBe('SUSPICIOUS_ACTIVITY');
  });

  it('challenge signals win over authenticated navigation', () => {
    const r = classifyAccountState({ ...base, hasAuthenticatedNav: true, hasCaptchaWidget: true }, NOW);
    expect(r.state).toBe('CAPTCHA');
  });

  it('UNKNOWN off LinkedIn', () => {
    expect(classifyAccountState({ ...base, url: 'https://example.com/', hasAuthenticatedNav: true }, NOW).state).toBe('UNKNOWN');
  });

  it('never leaks query strings into currentUrl', () => {
    const r = classifyAccountState({ ...base, url: 'https://www.linkedin.com/feed/?trk=abc&session=SECRET', hasAuthenticatedNav: true }, NOW);
    expect(r.currentUrl).toBe('https://www.linkedin.com/feed/');
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });
});
