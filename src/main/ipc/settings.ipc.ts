import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { AppSettingsUpdateSchema } from '../../shared/schemas/settings.schema';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

export function registerSettingsIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.settings.getAll, z.undefined(), () => ctx.settings.getAll());
  handleIpc(ctx, IPC.settings.update, AppSettingsUpdateSchema, (update) => ctx.settings.update(update));
  handleIpc(ctx, IPC.settings.releaseEmergencyStop, z.object({ confirmation: z.string().max(60) }).strict(), ({ confirmation }) => ctx.releaseEmergencyStop(confirmation));
  handleIpc(ctx, IPC.settings.reset, z.undefined(), () => ctx.settings.resetToDefaults());
  handleIpc(ctx, IPC.settings.getRampStatus, z.undefined(), () => ctx.dailyCounter.getStatus());
}
