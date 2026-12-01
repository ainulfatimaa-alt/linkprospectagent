import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { CampaignCreateSchema, CampaignIdSchema, CampaignProspectsQuerySchema, CampaignUpdateRequestSchema } from '../../shared/schemas/campaign.schema';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

/**
 * Campaigns. Creating never sends; `start` / `resume` run a live LinkedIn
 * health check and only flip the persisted status - the scheduler then
 * works for the RUNNING campaign through the same guarded send path as
 * Send Now. Nothing here touches the browser directly.
 */
/** Start / resume must carry the operator's explicit confirmation from the dialog that showed the emergency-stop state. */
const ActivationSchema = CampaignIdSchema.extend({ confirmed: z.literal(true) });

export function registerCampaignsIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.campaigns.list, z.undefined(), () => ctx.campaigns.list());
  handleIpc(ctx, IPC.campaigns.get, CampaignIdSchema, ({ campaignId }) => ctx.campaigns.get(campaignId));
  handleIpc(ctx, IPC.campaigns.create, CampaignCreateSchema, (input) => ctx.campaigns.create(input));
  handleIpc(ctx, IPC.campaigns.update, CampaignUpdateRequestSchema, ({ campaignId, update }) => ctx.campaigns.updateSchedule(campaignId, update));
  handleIpc(ctx, IPC.campaigns.previewAudience, z.undefined(), () => ctx.campaigns.previewAudience());
  handleIpc(ctx, IPC.campaigns.refreshAudience, CampaignIdSchema, ({ campaignId }) => ctx.campaigns.refreshAudience(campaignId));
  handleIpc(ctx, IPC.campaigns.start, ActivationSchema, ({ campaignId }) => ctx.campaigns.start(campaignId));
  handleIpc(ctx, IPC.campaigns.pause, CampaignIdSchema, ({ campaignId }) => ctx.campaigns.pause(campaignId));
  handleIpc(ctx, IPC.campaigns.resume, ActivationSchema, ({ campaignId }) => ctx.campaigns.resume(campaignId));
  handleIpc(ctx, IPC.campaigns.stop, CampaignIdSchema, ({ campaignId }) => ctx.campaigns.stop(campaignId));
  handleIpc(ctx, IPC.campaigns.getMetrics, CampaignIdSchema, ({ campaignId }) => ctx.campaigns.metrics(campaignId));
  handleIpc(ctx, IPC.campaigns.listProspects, CampaignProspectsQuerySchema, ({ campaignId, state, limit, offset }) => ctx.campaigns.members(campaignId, { state, limit, offset }));
}
