import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { CsvImportSchema, ProspectCreateSchema, ProspectIdSchema, ProspectListQuerySchema, ProspectUpdateSchema } from '../../shared/schemas/prospect.schema';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

/** Prospect CRUD + CSV import. CSV arrives as text; the main process never reads user files. */
export function registerProspectsIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.prospects.list, ProspectListQuerySchema.partial().optional(), (query) => ctx.prospects.list(query ?? {}));
  handleIpc(ctx, IPC.prospects.get, ProspectIdSchema, ({ prospectId }) => ctx.prospects.get(prospectId));
  handleIpc(ctx, IPC.prospects.create, ProspectCreateSchema, (input) => ctx.prospects.create(input));
  handleIpc(
    ctx,
    IPC.prospects.update,
    z.object({ prospectId: z.number().int().positive(), update: ProspectUpdateSchema }).strict(),
    ({ prospectId, update }) => ctx.prospects.update(prospectId, update)
  );
  handleIpc(ctx, IPC.prospects.importCsv, CsvImportSchema, ({ csvText, fileName }) => ctx.prospects.importCsv(csvText, fileName));
}
