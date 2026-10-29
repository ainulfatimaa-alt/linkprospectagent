import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

/** WhatsApp approvals: status, link / unlink and the audit log. No message can be sent from the renderer. */
export function registerWhatsAppIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.whatsapp.getStatus, z.undefined(), () => ctx.whatsapp.status());
  handleIpc(ctx, IPC.whatsapp.connect, z.undefined(), async () => {
    await ctx.whatsapp.connect();
    return ctx.whatsapp.status();
  });
  handleIpc(ctx, IPC.whatsapp.disconnect, z.object({ forget: z.boolean().optional() }).strict().optional(), async (input) => {
    await ctx.whatsapp.disconnect(input?.forget ?? false);
    return ctx.whatsapp.status();
  });
  handleIpc(ctx, IPC.whatsapp.log, z.undefined(), () => ctx.whatsapp.recentLog(100));
}
