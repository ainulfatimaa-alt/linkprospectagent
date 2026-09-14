/**
 * Every IPC invocation resolves to an IpcResult so the renderer never has to
 * deal with thrown errors crossing the context bridge. Error messages are
 * sanitised in the main process before they reach the renderer.
 */
export interface IpcError {
  code: string;
  message: string;
  /** Optional field-level validation details (never secrets). */
  details?: string[];
}

export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: IpcError };

export interface AppInfo {
  name: string;
  version: string;
  phase: string;
  databasePath: string;
  isPackaged: boolean;
}
