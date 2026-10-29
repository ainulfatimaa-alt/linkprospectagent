import type { SuggestionFailureCode } from '../../shared/types/approvals';
import { ConfigurationError, GroqError, describeError } from '../errors';

/**
 * The category of a failed reply-generation call, from the error the Groq
 * client raised. Never includes a credential: GroqError messages are built
 * from status codes and the provider's error text, not from request headers.
 */
export function suggestionFailureOf(err: unknown): { code: SuggestionFailureCode; detail: string } {
  const detail = describeError(err).replace(/^\w*Error:\s*/, '').slice(0, 300);
  if (err instanceof ConfigurationError) return { code: 'AI_NOT_CONFIGURED', detail };
  if (err instanceof GroqError) {
    const status = err.status;
    const text = err.userMessage.toLowerCase();
    if (status === 401 || status === 403) return { code: 'AI_AUTH_FAILED', detail };
    if (status === 429) return { code: 'AI_RATE_LIMITED', detail };
    if (/returned no content|at least 1 character|empty/.test(text)) return { code: 'AI_EMPTY_RESPONSE', detail };
    if (/expected format|not valid json|malformed|unreadable|unexpected response/.test(text)) return { code: 'AI_BAD_FORMAT', detail };
    if ((status !== null && status >= 500) || /timed out|could not reach/.test(text)) return { code: 'AI_UNAVAILABLE', detail };
    return { code: 'AI_ERROR', detail };
  }
  return { code: 'AI_ERROR', detail };
}

/** Failures worth another model call in the same request (the model's output was unusable, not the service). */
export function isRetryableGeneration(code: SuggestionFailureCode): boolean {
  return code === 'AI_EMPTY_RESPONSE' || code === 'AI_BAD_FORMAT' || code === 'VALIDATION_REJECTED';
}
