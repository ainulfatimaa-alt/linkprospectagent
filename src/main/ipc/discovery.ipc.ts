import { BrowserWindow, dialog, shell } from 'electron';
import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { AddSourceSchema, ImportCsvSchema, ImportItemsSchema, LeadFilterSchema, LeadStatusSchema, SecretNameSchema, SecretSetSchema, UpdateSourceSchema } from '../../shared/schemas/discovery.schema';
import type { AppContext } from '../../core/app-context';
import type { BusinessLeadStatus, LeadFilter, PropertyLeadStatus } from '../../shared/types/discovery';
import { parseImportCsv } from '../../core/discovery/sources';
import { ValidationError } from '../../core/errors';
import { handleIpc } from './ipc-handler';

/** Paths this session wrote; "show in folder" is limited to them (the renderer can never open an arbitrary path). */
const writtenFiles = new Set<string>();

function dateStamp(filter: LeadFilter): string {
  if (filter.from && filter.to) return filter.from === filter.to ? filter.from : `${filter.from}_to_${filter.to}`;
  return new Date().toISOString().slice(0, 10);
}

/** Social discovery, Excel export, credentials and backups. */
export function registerDiscoveryIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.discovery.overview, z.undefined(), () => ctx.discovery.overview(ctx.discoveryScheduler.nextRunAt()));
  handleIpc(ctx, IPC.discovery.addSource, AddSourceSchema, (input) => ctx.discovery.addSource(input));
  handleIpc(ctx, IPC.discovery.updateSource, UpdateSourceSchema, ({ sourceId, ...fields }) => ctx.discovery.updateSource(sourceId, fields));
  handleIpc(ctx, IPC.discovery.removeSource, z.object({ sourceId: z.number().int().positive() }).strict(), ({ sourceId }) => {
    ctx.discovery.removeSource(sourceId);
    return true;
  });
  handleIpc(ctx, IPC.discovery.runNow, z.undefined(), () => ctx.discovery.runJob('manual'));
  handleIpc(ctx, IPC.discovery.listJobs, z.object({ limit: z.number().int().min(1).max(500).optional() }).strict().optional(), (input) => ctx.discovery.listJobs({ limit: input?.limit ?? 50 }));
  handleIpc(ctx, IPC.discovery.importPosts, ImportItemsSchema, ({ items }) => ctx.discovery.importPosts(items));
  handleIpc(ctx, IPC.discovery.importCsv, ImportCsvSchema, async ({ csv }) => {
    const parsed = parseImportCsv(csv);
    if (parsed.problems.length) throw new ValidationError('The CSV cannot be imported.', parsed.problems);
    return ctx.discovery.importPosts(parsed.items);
  });
  handleIpc(ctx, IPC.discovery.propertyLeads, LeadFilterSchema, (filter) => ctx.discovery.listPropertyLeads(filter));
  handleIpc(ctx, IPC.discovery.businessLeads, LeadFilterSchema, (filter) => ctx.discovery.listBusinessLeads(filter));
  handleIpc(ctx, IPC.discovery.setLeadStatus, LeadStatusSchema, ({ kind, leadId, status }) => {
    if (kind === 'property') ctx.discovery.setPropertyLeadStatus(leadId, status as PropertyLeadStatus);
    else ctx.discovery.setBusinessLeadStatus(leadId, status as BusinessLeadStatus);
    return true;
  });

  // Excel export: the main process owns the save dialog and the file write.
  handleIpc(ctx, IPC.reports.exportExcel, LeadFilterSchema, async (filter, event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = { title: 'Save lead report', defaultPath: `LinkProspect-Leads-${dateStamp(filter)}.xlsx`, filters: [{ name: 'Excel workbook', extensions: ['xlsx'] }] };
    const choice = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (choice.canceled || !choice.filePath) return { saved: false, path: null, counts: null };
    const path = /\.xlsx$/i.test(choice.filePath) ? choice.filePath : `${choice.filePath}.xlsx`;
    const counts = await ctx.reports.writeFile(path, filter);
    writtenFiles.add(path);
    ctx.activity.info('intelligence', 'REPORT_EXPORTED', `Excel report saved (${counts.realEstate} real-estate, ${counts.businesses} business lead(s)).`, { metadata: { counts } });
    return { saved: true, path, counts };
  });
  handleIpc(ctx, IPC.reports.reveal, z.object({ path: z.string().min(1).max(1000) }).strict(), ({ path }) => {
    if (!writtenFiles.has(path)) throw new ValidationError('Only a file saved in this session can be shown.');
    shell.showItemInFolder(path);
    return true;
  });

  // Credentials: set / clear / masked status only. Values never travel back to the renderer.
  handleIpc(ctx, IPC.secrets.status, z.undefined(), () => ({ available: ctx.secrets.available, secrets: ctx.secrets.status() }));
  handleIpc(ctx, IPC.secrets.set, SecretSetSchema, ({ name, value }) => {
    ctx.secrets.set(name, value);
    ctx.activity.info('settings', 'SECRET_SAVED', `Credential "${name}" saved in Windows secure storage.`);
    return { available: ctx.secrets.available, secrets: ctx.secrets.status() };
  });
  handleIpc(ctx, IPC.secrets.clear, SecretNameSchema, ({ name }) => {
    ctx.secrets.clear(name);
    ctx.activity.info('settings', 'SECRET_CLEARED', `Credential "${name}" removed.`);
    return { available: ctx.secrets.available, secrets: ctx.secrets.status() };
  });

  // Consistent online backup of the database (SQLite backup API), to a file the operator chooses.
  handleIpc(ctx, IPC.backup.create, z.undefined(), async (_input, event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const options = { title: 'Save a backup of the LinkProspect database', defaultPath: `linkprospect-backup-${stamp}.sqlite`, filters: [{ name: 'SQLite database', extensions: ['sqlite'] }] };
    const choice = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (choice.canceled || !choice.filePath) return { saved: false, path: null };
    if (choice.filePath === ctx.databasePath) throw new ValidationError('Choose a different file than the live database.');
    await ctx.db.backup(choice.filePath);
    writtenFiles.add(choice.filePath);
    ctx.activity.info('database', 'BACKUP_CREATED', 'Database backup saved.', { metadata: { path: choice.filePath } });
    return { saved: true, path: choice.filePath };
  });
}
