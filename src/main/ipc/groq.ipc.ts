import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

/** Renderer can only trigger a harmless test and read a masked status. The key never leaves main. */
export function registerGroqIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.groq.testConnection, z.undefined(), () => ctx.groq.testConnection());
  handleIpc(ctx, IPC.groq.getStatus, z.undefined(), () => ctx.groq.getStatus());
}
