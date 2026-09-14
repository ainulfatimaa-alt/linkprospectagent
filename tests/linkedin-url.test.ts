import { describe, expect, it } from 'vitest';
import { isLinkedInProfileUrl, linkedInProfileSlug, normalizeLinkedInProfileUrl } from '../src/shared/utils/linkedin-url';
import { pageNameMatches, profileUrlMatches, messageTextMatches } from '../src/core/linkedin/linkedin-dom';

const ok = (input: string): string => {
  const r = normalizeLinkedInProfileUrl(input);
  if (!r.ok) throw new Error(`expected ok for ${input}: ${r.reason}`);
  return r.value.url;
};
const fail = (input: string): string => {
  const r = normalizeLinkedInProfileUrl(input);
  if (r.ok) throw new Error(`expected failure for ${input}`);
  return r.reason;
};

describe('LinkedIn profile URL normalisation', () => {
  it('canonicalises scheme, host, case, trailing slash and tracking suffixes', () => {
    const canonical = 'https://www.linkedin.com/in/jane-doe-123';
    expect(ok('https://www.linkedin.com/in/jane-doe-123')).toBe(canonical);
    expect(ok('http://linkedin.com/in/Jane-Doe-123/')).toBe(canonical);
    expect(ok('linkedin.com/in/jane-doe-123')).toBe(canonical);
    expect(ok('www.linkedin.com/in/jane-doe-123?utm_source=share&trk=public_profile')).toBe(canonical);
    expect(ok('https://ae.linkedin.com/in/jane-doe-123#experience')).toBe(canonical);
    expect(ok('https://www.linkedin.com/in/jane-doe-123/details/experience/')).toBe(canonical);
    expect(ok('  https://www.linkedin.com/in/JANE-DOE-123  ')).toBe(canonical);
  });

  it('keeps percent-encoded international slugs stable', () => {
    expect(ok('https://www.linkedin.com/in/%E5%BC%A0%E4%B8%89-abc')).toBe(ok('https://www.linkedin.com/in/张三-abc'));
  });

  it('rejects everything that is not a personal profile', () => {
    expect(fail('')).toBe('EMPTY');
    expect(fail('not a url at all')).toBe('NOT_A_URL');
    expect(fail('https://example.com/in/jane')).toBe('NOT_LINKEDIN');
    expect(fail('https://www.linkedin.com/company/acme')).toBe('NOT_A_PROFILE');
    expect(fail('https://www.linkedin.com/search/results/people/?keywords=jane')).toBe('NOT_A_PROFILE');
    expect(fail('https://www.linkedin.com/pub/jane/1/2/3')).toBe('NOT_A_PROFILE');
    expect(fail('https://www.linkedin.com/in/')).toBe('NOT_A_PROFILE');
    expect(fail('https://www.linkedin.com/in/a')).toBe('INVALID_SLUG');
    expect(fail('ftp://www.linkedin.com/in/jane')).toBe('NOT_A_URL');
    expect(fail('https://notlinkedin.com/in/jane')).toBe('NOT_LINKEDIN');
    expect(fail('https://linkedin.com.evil.com/in/jane')).toBe('NOT_LINKEDIN');
  });

  it('exposes helpers', () => {
    expect(isLinkedInProfileUrl('linkedin.com/in/jane-doe')).toBe(true);
    expect(isLinkedInProfileUrl('linkedin.com/company/x')).toBe(false);
    expect(linkedInProfileSlug('https://www.linkedin.com/in/Jane-Doe/')).toBe('jane-doe');
  });
});

describe('recipient / message verification helpers', () => {
  it('matches page names with suffixes, pronouns and middle names but never on first name alone', () => {
    expect(pageNameMatches('Jane Doe', 'Jane Doe', 'Jane')).toBe(true);
    expect(pageNameMatches('Jane Doe (She/Her) · 2nd', 'Jane Doe', 'Jane')).toBe(true);
    expect(pageNameMatches('Dr. Jane M. Doe, MBA', 'Jane Doe', 'Jane')).toBe(true);
    expect(pageNameMatches('Jane Doe', 'Jane Marie Doe', 'Jane')).toBe(true);
    expect(pageNameMatches('José Doe', 'Jose Doe', 'Jose')).toBe(true);
    expect(pageNameMatches('Jane Smith', 'Jane Doe', 'Jane')).toBe(false);
    expect(pageNameMatches('Jane', 'Jane Doe', 'Jane')).toBe(false);
    expect(pageNameMatches('', 'Jane Doe', 'Jane')).toBe(false);
    expect(pageNameMatches('John Doe', 'Jane Doe', 'Jane')).toBe(false);
  });

  it('checks the landed URL slug and exact message text', () => {
    expect(profileUrlMatches('https://www.linkedin.com/in/Jane-Doe-123/', 'jane-doe-123')).toBe(true);
    expect(profileUrlMatches('https://www.linkedin.com/in/someone-else/', 'jane-doe-123')).toBe(false);
    expect(profileUrlMatches('https://www.linkedin.com/feed/', 'jane-doe-123')).toBe(false);
    expect(messageTextMatches('Hi Jane,\n\nhow are you?', 'Hi Jane, how are you?')).toBe(true);
    expect(messageTextMatches('Hi Jane, how are you', 'Hi Jane, how are you?')).toBe(false);
  });
});
