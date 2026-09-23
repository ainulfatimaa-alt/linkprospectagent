import { z } from 'zod';
import { IPC } from '../../shared/constants/ipc-channels';
import {
  CandidateIdSchema,
  ConnectionIdSchema,
  ConnectionListQuerySchema,
  DoNotContactSchema,
  SyncBatchRequestSchema,
  StaleOutboundRefreshRequestSchema,
  FollowUpListQuerySchema,
  FollowUpSkipSchema
} from '../../shared/schemas/outreach.schema';
import type { AppContext } from '../../core/app-context';
import { handleIpc } from './ipc-handler';

/**
 * Phase 3.5 - existing connections + follow-ups. The renderer can start,
 * pause or step the read-only sync, flag connections, and ask for drafts.
 * `followups.sendNow` is the ONLY way a follow-up reaches the browser and it
 * runs the full guarded send path (OutboundSendService, mode FOLLOW_UP).
 */
export function registerConnectionsIpc(ctx: AppContext): void {
  handleIpc(ctx, IPC.connections.getSyncStatus, z.undefined(), () => ctx.connectionSync.getStatus());
  handleIpc(ctx, IPC.connections.startSync, z.undefined(), () => ctx.connectionSync.start());
  handleIpc(ctx, IPC.connections.resumeSync, z.undefined(), () => ctx.connectionSync.resume());
  handleIpc(ctx, IPC.connections.pauseSync, z.undefined(), () => ctx.connectionSync.pause());
  handleIpc(ctx, IPC.connections.runBatchNow, z.undefined(), () => ctx.connectionSync.runBatch());
  handleIpc(ctx, IPC.connections.runDiscoveryBatch, SyncBatchRequestSchema.optional(), (q) => ctx.connectionSync.runDiscoveryBatch(q?.batchSize));
  handleIpc(ctx, IPC.connections.runHistoryBatch, SyncBatchRequestSchema.optional(), (q) => ctx.connectionSync.runHistoryBatch(q?.batchSize));
  handleIpc(ctx, IPC.connections.runReverifyBatch, SyncBatchRequestSchema.optional(), (q) => ctx.connectionSync.runReverifyBatch(q?.batchSize));
  handleIpc(ctx, IPC.connections.runReconcileBatch, SyncBatchRequestSchema.optional(), (q) => ctx.connectionSync.runReconcileBatch(q?.batchSize));
  // Read-only: re-reads stale OUTBOUND_NO_REPLY threads while the campaign stays PAUSED. Never sends, drafts or resumes.
  handleIpc(ctx, IPC.connections.runStaleOutboundRefresh, StaleOutboundRefreshRequestSchema.optional(), (q) => ctx.staleOutboundRefresh.run({ batchSize: q?.batchSize, olderThanHours: q?.olderThanHours, connectionIds: q?.connectionIds }));
  handleIpc(ctx, IPC.connections.getStats, z.undefined(), () => ctx.connectionRepo.stats());
  handleIpc(ctx, IPC.connections.list, ConnectionListQuerySchema.partial().optional(), (q) => ctx.connectionRepo.list(ConnectionListQuerySchema.parse(q ?? {})));
  handleIpc(ctx, IPC.connections.setDoNotContact, DoNotContactSchema, ({ connectionId, on, reason }) => ctx.connectionSync.setDoNotContact(connectionId, on, reason));
  handleIpc(ctx, IPC.connections.markEligible, ConnectionIdSchema, ({ connectionId }) => ctx.connectionSync.markEligible(connectionId));
  handleIpc(ctx, IPC.connections.getConversationSummary, ConnectionIdSchema, ({ connectionId }) => ctx.connectionSync.conversationSummary(connectionId));

  handleIpc(ctx, IPC.followups.list, FollowUpListQuerySchema.partial().optional(), (q) => ctx.followUps.list(FollowUpListQuerySchema.parse(q ?? {})));
  handleIpc(ctx, IPC.followups.getDetail, CandidateIdSchema, ({ candidateId }) => ctx.followUps.detail(candidateId));
  handleIpc(ctx, IPC.followups.draft, CandidateIdSchema, ({ candidateId }) => ctx.followUps.draft(candidateId));
  handleIpc(ctx, IPC.followups.skip, FollowUpSkipSchema, ({ candidateId, reason }) => ctx.followUps.skip(candidateId, reason));
  handleIpc(ctx, IPC.followups.sendNow, CandidateIdSchema, ({ candidateId }) => ctx.sending.sendFollowUp(candidateId, 'manual'));
}
