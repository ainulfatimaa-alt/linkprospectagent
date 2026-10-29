import { redactSecrets } from '../shared/utils/sanitize';

/**
 * Base application error. `code` is stable and machine-readable; `userMessage`
 * is safe to show in the UI; `cause` is kept for logging only.
 */
export class AppError extends Error {
  readonly code: string;
  readonly userMessage: string;
  readonly details: string[];

  constructor(code: string, userMessage: string, options: { cause?: unknown; details?: string[] } = {}) {
    super(redactSecrets(userMessage), { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.userMessage = redactSecrets(userMessage);
    this.details = (options.details ?? []).map(redactSecrets);
  }
}

export class DatabaseError extends AppError {
  constructor(message: string, cause?: unknown) {
    super('DATABASE_ERROR', message, { cause });
    this.name = 'DatabaseError';
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details: string[] = []) {
    super('VALIDATION_ERROR', message, { details });
    this.name = 'ValidationError';
  }
}

export class ConfigurationError extends AppError {
  constructor(message: string) {
    super('CONFIGURATION_ERROR', message);
    this.name = 'ConfigurationError';
  }
}

export class GroqError extends AppError {
  readonly status: number | null;
  constructor(message: string, options: { status?: number | null; cause?: unknown } = {}) {
    super('GROQ_ERROR', message, { cause: options.cause });
    this.name = 'GroqError';
    this.status = options.status ?? null;
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super('NOT_FOUND', message);
    this.name = 'NotFoundError';
  }
}

/** The request is valid but the record is no longer in a state that allows it (already decided, expired, superseded). */
export class ConflictError extends AppError {
  constructor(message: string) {
    super('CONFLICT', message);
    this.name = 'ConflictError';
  }
}

/** Convert anything thrown into a redacted string for logs. */
export function describeError(err: unknown): string {
  if (err instanceof Error) return redactSecrets(`${err.name}: ${err.message}`);
  return redactSecrets(String(err));
}

/** Convert anything thrown into an AppError with a user-safe message. */
export function toAppError(err: unknown, fallbackMessage = 'An unexpected error occurred.'): AppError {
  if (err instanceof AppError) return err;
  return new AppError('INTERNAL_ERROR', fallbackMessage, { cause: err });
}

/** Thrown by provider methods that belong to a later phase. Never returns fake data. */
export class PhaseNotAvailableError extends AppError {
  constructor(feature: string, phase: string) {
    super('PHASE_NOT_AVAILABLE', `${feature} is not available yet (planned for ${phase}).`);
    this.name = 'PhaseNotAvailableError';
  }
}

export class BrowserError extends AppError {
  constructor(message: string, cause?: unknown) {
    super('BROWSER_ERROR', message, { cause });
    this.name = 'BrowserError';
  }
}
