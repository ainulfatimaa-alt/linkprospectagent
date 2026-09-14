import { IPC } from '../../shared/constants/ipc-channels';
import { ActivityListQuerySchema } from '../../shared/schemas/activity.schema';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

export function registerActivityIpc(ctx: AppContext): void {
  // `.default({})` lets the renderer omit the query entirely.
  handleIpc(ctx, IPC.activity.list, ActivityListQuerySchema.default({}), (query) => ctx.activity.list(query));
}
