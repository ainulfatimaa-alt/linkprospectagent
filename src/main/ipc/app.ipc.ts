import { app } from 'electron';
import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { APP_DISPLAY_NAME, APP_PHASE, APP_VERSION } from '../../shared/constants/app';
import type { AppContext } from '../../core/app-context';
import type { AppInfo } from '../../shared/types/ipc';
import { handleIpc } from './ipc-handler';

export function registerAppIpc(ctx: AppContext): void {
  handleIpc(
    ctx,
    IPC.app.getInfo,
    z.undefined(),
    (): AppInfo => ({
      name: APP_DISPLAY_NAME,
      version: APP_VERSION,
      phase: APP_PHASE,
      databasePath: ctx.databasePath,
      isPackaged: app.isPackaged
    })
  );
}
