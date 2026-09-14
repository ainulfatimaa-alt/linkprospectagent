import type { IpcResult } from '../../shared/types/ipc';
import type { LinkProspectApi } from '../../shared/types/api';

/**
 * Thin typed access to the preload bridge. Throws `ApiError` on failure so
 * pages can use ordinary try/catch. Nothing here touches Node or Electron.
 */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: string[] = []
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function getApi(): LinkProspectApi {
  const api = window.linkprospect;
  if (!api) {
    throw new ApiError('BRIDGE_MISSING', 'The application bridge is unavailable. Restart the app.');
  }
  return api;
}

export async function unwrap<T>(promise: Promise<IpcResult<T>>): Promise<T> {
  const result = await promise;
  if (result.ok) return result.data;
  throw new ApiError(result.error.code, result.error.message, result.error.details ?? []);
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    return err.details.length ? `${err.message} ${err.details.join(' ')}` : err.message;
  }
  if (err instanceof Error) return err.message;
  return 'Something went wrong.';
}
