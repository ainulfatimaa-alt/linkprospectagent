/**
 * Removes anything that looks like a secret from strings before they are
 * logged or shown to the user. Applied to every error message that crosses
 * from services into the activity log or IPC responses.
 */
const SECRET_PATTERNS: RegExp[] = [
  /gsk_[A-Za-z0-9_-]{10,}/g, // Groq keys
  /sk-[A-Za-z0-9_-]{10,}/g,
  /ya29\.[A-Za-z0-9._-]{10,}/g, // Google OAuth access tokens
  /1\/\/[A-Za-z0-9._-]{20,}/g, // Google OAuth refresh tokens
  /GOCSPX-[A-Za-z0-9_-]{10,}/g, // Google OAuth client secrets
  /\b4\/[0-9A-Za-z_-]{20,}/g, // Google OAuth authorisation codes
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
  /(api[_-]?key|token|secret|password|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;]+/gi
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match: string, ...groups: unknown[]) => {
      // Preserve "key=" style prefix when the pattern captured one.
      if (typeof groups[0] === 'string' && typeof groups[1] === 'string') {
        return `${groups[0]}${groups[1]}[REDACTED]`;
      }
      return match.startsWith('Bearer') ? 'Bearer [REDACTED]' : '[REDACTED]';
    });
  }
  return out;
}

const SECRET_KEY_HINT = /(key|token|secret|password|authorization|cookie|session)/i;

/** Deep-clone a metadata object, replacing suspicious keys with a marker. */
export function redactMetadata(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map((v) => redactMetadata(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_HINT.test(k) ? '[REDACTED]' : redactMetadata(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Masked hint for display, e.g. "gsk_...ab12". Never returns the full key. */
export function maskKey(key: string | undefined | null): string | null {
  if (!key) return null;
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}
