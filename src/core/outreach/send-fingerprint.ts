import { createHash } from 'node:crypto';

export interface SendFingerprintInput {
  prospectId: number;
  /** Canonical https://www.linkedin.com/in/<slug> URL. */
  normalizedProfileUrl: string;
  stage: number;
  messageText: string;
}

/** Whitespace-insensitive, case-preserving canonical form of a message body. */
export function canonicalMessageText(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Stable fingerprint of one *logical* send: this prospect, this profile,
 * this stage, this exact message. It is stored on the draft row the moment
 * the draft is created, so a retry after a crash or restart reuses the same
 * value and the partial unique index refuses a second row in the send path.
 */
export function computeSendFingerprint(input: SendFingerprintInput): string {
  const payload = ['v1', 'first_message', `prospect:${input.prospectId}`, `url:${input.normalizedProfileUrl.toLowerCase()}`, `stage:${input.stage}`, `msg:${canonicalMessageText(input.messageText)}`].join('\n');
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}
