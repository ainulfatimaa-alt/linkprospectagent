import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

/**
 * LinkedIn session IPC. Every handler takes NO input (z.undefined()) - the
 * renderer cannot pass URLs, selectors or scripts. All browser behaviour is
 * fixed inside LinkedInBrowserProvider.
 */
export function registerLinkedInIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.linkedin.getStatus, z.undefined(), () => ctx.linkedinSession.getStatus());
  handleIpc(ctx, IPC.linkedin.checkConnection, z.undefined(), () => ctx.linkedinSession.checkConnection());
  handleIpc(ctx, IPC.linkedin.openLogin, z.undefined(), () => ctx.linkedinSession.openLogin());
  handleIpc(ctx, IPC.linkedin.closeBrowser, z.undefined(), () => ctx.linkedinSession.closeBrowser());
}
