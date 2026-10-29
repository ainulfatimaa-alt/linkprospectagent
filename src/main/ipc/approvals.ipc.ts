import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import { ApprovalEditSchema, ApprovalIdSchema, ApprovalListQuerySchema, ApprovalRejectSchema } from '../../shared/schemas/approval.schema';
import type { ApprovalState } from '../../shared/types/approvals';
import type { AppContext } from '../../core/app-context';
import type { ApprovalActor } from '../../core/approvals/approval.service';
import { handleIpc } from './ipc-handler';

const DESKTOP: ApprovalActor = { by: 'desktop operator', channel: 'desktop' };

/**
 * Reply approvals. Every send goes through ApprovalService -> the one guarded
 * LinkedIn send path; the renderer can only decide, never send arbitrary text
 * to an arbitrary person.
 */
export function registerApprovalsIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.approvals.list, ApprovalListQuerySchema, (query) => {
    ctx.approvals.sync();
    // New approvals without a suggestion get one automatic attempt in the background (bounded; never sends).
    void ctx.approvals.autoSuggest().catch(() => undefined);
    return ctx.approvals.list({ ...query, states: query?.states as ApprovalState[] | undefined });
  });
  handleIpc(ctx, IPC.approvals.get, ApprovalIdSchema, ({ approvalId }) => ctx.approvals.detail(approvalId));
  handleIpc(ctx, IPC.approvals.stats, z.undefined(), () => ctx.approvals.stats());
  handleIpc(ctx, IPC.approvals.approve, ApprovalIdSchema, ({ approvalId }) => ctx.approvals.approve(approvalId, DESKTOP));
  handleIpc(ctx, IPC.approvals.edit, ApprovalEditSchema, ({ approvalId, text }) => ctx.approvals.edit(approvalId, text, DESKTOP));
  handleIpc(ctx, IPC.approvals.reject, ApprovalRejectSchema, ({ approvalId, reason }) => ctx.approvals.reject(approvalId, DESKTOP, reason ?? null));
  handleIpc(ctx, IPC.approvals.send, ApprovalIdSchema, ({ approvalId }) => ctx.approvals.dispatch(approvalId));
  handleIpc(ctx, IPC.approvals.retry, ApprovalIdSchema, ({ approvalId }) => ctx.approvals.retry(approvalId));
  handleIpc(ctx, IPC.approvals.generateSuggestion, ApprovalIdSchema, ({ approvalId }) => ctx.approvals.generateSuggestion(approvalId));
}
