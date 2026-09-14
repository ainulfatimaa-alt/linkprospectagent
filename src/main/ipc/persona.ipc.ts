import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { PersonaUpdateSchema } from '../../shared/schemas/persona.schema';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

export function registerPersonaIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.persona.get, z.undefined(), () => ctx.persona.getPersona());
  handleIpc(ctx, IPC.persona.update, PersonaUpdateSchema, (update) => ctx.persona.updatePersona(update));
  handleIpc(ctx, IPC.persona.reset, z.undefined(), () => ctx.persona.resetPersona());
}
