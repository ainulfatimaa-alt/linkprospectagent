import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { z } from 'zod';
import type { IpcResult } from '../../shared/types/ipc';
import { AppError, describeError, toAppError } from '../../core/errors';
import type { ActivityService } from '../../core/activity/activity.service';

export interface HandlerDeps {
  activity: ActivityService;
}

/**
 * Register a validated IPC handler.
 *
 * - Input from the renderer is untrusted and validated against `schema`.
 * - Handlers never throw across the bridge: every outcome is an IpcResult
 *   whose error message is user-safe and secret-free.
 */
export function handleIpc<TInput, TOutput>(
  deps: HandlerDeps,
  channel: string,
  schema: z.ZodType<TInput, z.ZodTypeDef, unknown>,
  handler: (input: TInput, event: IpcMainInvokeEvent) => Promise<TOutput> | TOutput
): void {
  ipcMain.handle(channel, async (event, rawInput: unknown): Promise<IpcResult<TOutput>> => {
    const parsed = schema.safeParse(rawInput);
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`);
      deps.activity.warning('system', 'ipc_invalid_input', `Rejected invalid input on ${channel}.`, {
        metadata: { channel, details }
      });
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'The request contained invalid data.', details } };
    }
    try {
      const data = await handler(parsed.data, event);
      return { ok: true, data };
    } catch (err) {
      const appErr: AppError = toAppError(err);
      if (!(err instanceof AppError)) {
        deps.activity.error('system', 'ipc_unhandled_error', `Unexpected error on ${channel}: ${describeError(err)}`, {
          cause: err,
          metadata: { channel }
        });
      }
      return {
        ok: false,
        error: { code: appErr.code, message: appErr.userMessage, details: appErr.details.length ? appErr.details : undefined }
      };
    }
  });
}
