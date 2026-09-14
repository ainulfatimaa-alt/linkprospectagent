import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

export function registerDashboardIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.dashboard.getSummary, z.undefined(), () => ctx.dashboard.getSummary());
}
