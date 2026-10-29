import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { SOCIAL_PLATFORMS } from '../../shared/types/social';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

/**
 * Facebook / Instagram / Reddit research IPC. The renderer can never pass a
 * URL, selector or script: the only inputs are a platform name and task ids.
 * Sources go through the discovery source validation; all browser behaviour
 * is fixed inside the platform providers.
 */
export function registerSocialIpc(ctx: AppContext): void {
  const platform = z.enum(SOCIAL_PLATFORMS);
  const onPlatform = z.object({ platform }).strict();
  const withTask = z.object({ platform, taskId: z.number().int().positive() }).strict();
  const maybeTask = z.object({ platform, taskId: z.number().int().positive().optional() }).strict();
  handleIpc(ctx, IPC.social.connections, z.undefined(), () => ctx.socialConnections());
  handleIpc(ctx, IPC.social.overview, onPlatform, ({ platform: p }) => ctx.social[p].research.overview());
  handleIpc(ctx, IPC.social.openLogin, onPlatform, ({ platform: p }) => ctx.social[p].session.openLogin());
  handleIpc(ctx, IPC.social.checkConnection, onPlatform, ({ platform: p }) => ctx.social[p].session.checkConnection());
  handleIpc(ctx, IPC.social.closeBrowser, onPlatform, ({ platform: p }) => ctx.social[p].research.closeBrowser());
  handleIpc(ctx, IPC.social.disconnect, onPlatform, ({ platform: p }) => ctx.social[p].research.disconnect());
  handleIpc(ctx, IPC.social.startResearch, maybeTask, ({ platform: p, taskId }) => ctx.social[p].research.start(taskId));
  handleIpc(ctx, IPC.social.stopResearch, onPlatform, ({ platform: p }) => ctx.social[p].research.stop());
  handleIpc(ctx, IPC.social.cancelTask, withTask, ({ platform: p, taskId }) => ctx.social[p].research.cancel(taskId));
}
