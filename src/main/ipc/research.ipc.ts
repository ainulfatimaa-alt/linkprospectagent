import { BrowserWindow, dialog } from 'electron';
import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import {
  ResearchDiscoverSchema,
  ResearchPromptSchema,
  ResearchRunIdSchema,
  ResearchSaveDailySchema,
  ResearchSavedEnabledSchema,
  ResearchSourceSelectSchema,
  ResearchStartSchema,
  ResearchUpdatePlanSchema,
  ResearchUpdateSavedSchema
} from '../../shared/schemas/research.schema';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

/**
 * One-prompt AI research. The renderer sends a prompt, an edited plan, ids
 * and booleans - never a URL, selector or script. Source URLs are built in
 * the main process from validated targets; all browser behaviour stays inside
 * the platform providers (read-only, in the visible signed-in windows).
 */
export function registerResearchIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.research.overview, z.undefined(), () => ctx.aiResearch.overview());
  handleIpc(ctx, IPC.research.previewPlan, z.object({ prompt: z.string().trim().min(1).max(4000) }).strict(), ({ prompt }) => ctx.aiResearch.previewPlan(prompt));
  handleIpc(ctx, IPC.research.createRun, ResearchPromptSchema, ({ prompt, plan }) => ctx.aiResearch.createRun(prompt, plan));
  handleIpc(ctx, IPC.research.get, ResearchRunIdSchema, (runId) => ctx.aiResearch.get(runId));
  handleIpc(ctx, IPC.research.updatePlan, ResearchUpdatePlanSchema, ({ runId, plan }) => ctx.aiResearch.updatePlan(runId, plan));
  handleIpc(ctx, IPC.research.discoverSources, ResearchDiscoverSchema, ({ runId, platform }) => ctx.aiResearch.discoverSources(runId, platform));
  handleIpc(ctx, IPC.research.setSourceSelected, ResearchSourceSelectSchema, ({ sourceId, selected }) => ctx.aiResearch.setSourceSelected(sourceId, selected));
  handleIpc(ctx, IPC.research.start, ResearchStartSchema, ({ runId, skipPlatforms }) => ctx.aiResearch.start(runId, { skipPlatforms }));
  handleIpc(ctx, IPC.research.stop, z.undefined(), () => ctx.aiResearch.stop());
  handleIpc(ctx, IPC.research.cancel, ResearchRunIdSchema, (runId) => ctx.aiResearch.cancel(runId));
  handleIpc(ctx, IPC.research.saveDaily, ResearchSaveDailySchema, ({ runId, ...opts }) => ctx.aiResearch.saveDaily(runId, opts));
  handleIpc(ctx, IPC.research.updateSaved, ResearchUpdateSavedSchema, ({ savedId, ...fields }) => ctx.aiResearch.updateSaved(savedId, fields));
  // The folder is chosen in a main-process dialog; the renderer never browses the file system.
  handleIpc(ctx, IPC.research.chooseFolder, z.undefined(), async (_input, event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const options = { title: 'Folder for the daily Excel workbook', properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[] };
    const choice = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return choice.canceled || choice.filePaths.length === 0 ? null : choice.filePaths[0];
  });
  handleIpc(ctx, IPC.research.setSavedEnabled, ResearchSavedEnabledSchema, ({ savedId, enabled }) => ctx.aiResearch.setSavedEnabled(savedId, enabled));
  handleIpc(ctx, IPC.research.deleteSaved, z.number().int().positive(), (savedId) => {
    ctx.aiResearch.deleteSaved(savedId);
    return true;
  });
}
