import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { DraftRequestSchema, RejectDraftRequestSchema, SendNowRequestSchema, UncertainResolutionSchema } from '../../shared/schemas/outreach.schema';
import type { AppContext } from '../../core/app-context';
import type { ProspectDetail } from '../../shared/types/outreach';
import { handleIpc } from './ipc-handler';

function detail(ctx: AppContext, prospectId: number): ProspectDetail {
  const prospect = ctx.prospects.get(prospectId);
  const currentMessage = ctx.messageRepo.currentFirstMessage(prospectId);
  const versions = ctx.messageRepo.listVersions(prospectId);
  const canRegenerate = ctx.firstMessages.canDraft(prospectId).ok;
  const canSend = currentMessage !== null && (currentMessage.status === 'draft' || currentMessage.status === 'failed') && canRegenerate;
  return { prospect, currentMessage, versions, history: ctx.messageRepo.listHistory(prospectId), activity: ctx.activity.forEntity('prospect', prospectId, 50), canRegenerate, canSend };
}

/**
 * First-message outreach. `sendNow` calls the SAME guarded send path the
 * scheduler uses (FirstMessageSendService.sendFirstMessage) - every
 * pre-send check applies and there is no force/bypass channel.
 */
export function registerOutreachIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.outreach.getDetail, DraftRequestSchema, ({ prospectId }) => detail(ctx, prospectId));
  handleIpc(ctx, IPC.outreach.draft, DraftRequestSchema, ({ prospectId }) => ctx.firstMessages.draft(prospectId, { trigger: 'manual' }));
  handleIpc(ctx, IPC.outreach.regenerate, DraftRequestSchema, ({ prospectId }) => ctx.firstMessages.draft(prospectId, { trigger: 'manual' }));
  handleIpc(ctx, IPC.outreach.sendNow, SendNowRequestSchema, ({ prospectId }) => ctx.sending.sendFirstMessage(prospectId, 'manual'));
  handleIpc(ctx, IPC.outreach.resolveUncertain, UncertainResolutionSchema, ({ messageId, resolution }) => ctx.sending.resolveUncertain(messageId, resolution));
  handleIpc(ctx, IPC.outreach.rejectDraft, RejectDraftRequestSchema, ({ prospectId, reasonCode, note }) => ctx.firstMessages.rejectCurrentDraft(prospectId, reasonCode, note));
}

export function registerSchedulerIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.scheduler.getStatus, z.undefined(), () => ctx.scheduler.getStatus());
  handleIpc(ctx, IPC.scheduler.start, z.undefined(), () => {
    ctx.scheduler.start();
    return ctx.scheduler.getStatus();
  });
  handleIpc(ctx, IPC.scheduler.stop, z.undefined(), () => {
    ctx.scheduler.stop();
    return ctx.scheduler.getStatus();
  });
  handleIpc(ctx, IPC.scheduler.runNow, z.undefined(), async () => {
    await ctx.scheduler.runCycle();
    return ctx.scheduler.getStatus();
  });
  handleIpc(ctx, IPC.scheduler.clearHalt, z.undefined(), () => {
    ctx.scheduler.clearHalt();
    return ctx.scheduler.getStatus();
  });
}
