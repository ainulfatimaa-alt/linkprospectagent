import { contextBridge, ipcRenderer } from 'electron';
import { IPC } from '../shared/constants/ipc-channels';
import type { LinkProspectApi } from '../shared/types/api';

/**
 * The ONLY bridge between renderer and main. Each function maps to exactly
 * one whitelisted channel. `ipcRenderer` itself is never exposed, so the
 * renderer cannot invoke arbitrary channels, access Node, the filesystem,
 * shell or process.
 */
const api: LinkProspectApi = {
  app: {
    getInfo: () => ipcRenderer.invoke(IPC.app.getInfo)
  },
  dashboard: {
    getSummary: () => ipcRenderer.invoke(IPC.dashboard.getSummary)
  },
  persona: {
    get: () => ipcRenderer.invoke(IPC.persona.get),
    update: (update) => ipcRenderer.invoke(IPC.persona.update, update),
    reset: () => ipcRenderer.invoke(IPC.persona.reset)
  },
  settings: {
    getAll: () => ipcRenderer.invoke(IPC.settings.getAll),
    update: (update) => ipcRenderer.invoke(IPC.settings.update, update),
    reset: () => ipcRenderer.invoke(IPC.settings.reset),
    getRampStatus: () => ipcRenderer.invoke(IPC.settings.getRampStatus)
  },
  activity: {
    list: (query) => ipcRenderer.invoke(IPC.activity.list, query)
  },
  groq: {
    testConnection: () => ipcRenderer.invoke(IPC.groq.testConnection),
    getStatus: () => ipcRenderer.invoke(IPC.groq.getStatus)
  },
  linkedin: {
    getStatus: () => ipcRenderer.invoke(IPC.linkedin.getStatus),
    checkConnection: () => ipcRenderer.invoke(IPC.linkedin.checkConnection),
    openLogin: () => ipcRenderer.invoke(IPC.linkedin.openLogin),
    closeBrowser: () => ipcRenderer.invoke(IPC.linkedin.closeBrowser)
  },
  prospects: {
    list: (query) => ipcRenderer.invoke(IPC.prospects.list, query),
    get: (prospectId) => ipcRenderer.invoke(IPC.prospects.get, { prospectId }),
    create: (input) => ipcRenderer.invoke(IPC.prospects.create, input),
    update: (prospectId, update) => ipcRenderer.invoke(IPC.prospects.update, { prospectId, update }),
    importCsv: (input) => ipcRenderer.invoke(IPC.prospects.importCsv, input)
  },
  outreach: {
    getDetail: (prospectId) => ipcRenderer.invoke(IPC.outreach.getDetail, { prospectId }),
    draft: (prospectId) => ipcRenderer.invoke(IPC.outreach.draft, { prospectId }),
    regenerate: (prospectId) => ipcRenderer.invoke(IPC.outreach.regenerate, { prospectId }),
    sendNow: (prospectId) => ipcRenderer.invoke(IPC.outreach.sendNow, { prospectId }),
    resolveUncertain: (input) => ipcRenderer.invoke(IPC.outreach.resolveUncertain, input),
    rejectDraft: (input) => ipcRenderer.invoke(IPC.outreach.rejectDraft, input)
  },
  scheduler: {
    getStatus: () => ipcRenderer.invoke(IPC.scheduler.getStatus),
    start: () => ipcRenderer.invoke(IPC.scheduler.start),
    stop: () => ipcRenderer.invoke(IPC.scheduler.stop),
    runNow: () => ipcRenderer.invoke(IPC.scheduler.runNow),
    clearHalt: () => ipcRenderer.invoke(IPC.scheduler.clearHalt)
  },
  campaigns: {
    list: () => ipcRenderer.invoke(IPC.campaigns.list),
    get: (campaignId) => ipcRenderer.invoke(IPC.campaigns.get, { campaignId }),
    create: (input) => ipcRenderer.invoke(IPC.campaigns.create, input),
    update: (campaignId, update) => ipcRenderer.invoke(IPC.campaigns.update, { campaignId, update }),
    previewAudience: () => ipcRenderer.invoke(IPC.campaigns.previewAudience),
    refreshAudience: (campaignId) => ipcRenderer.invoke(IPC.campaigns.refreshAudience, { campaignId }),
    start: (campaignId) => ipcRenderer.invoke(IPC.campaigns.start, { campaignId }),
    pause: (campaignId) => ipcRenderer.invoke(IPC.campaigns.pause, { campaignId }),
    resume: (campaignId) => ipcRenderer.invoke(IPC.campaigns.resume, { campaignId }),
    stop: (campaignId) => ipcRenderer.invoke(IPC.campaigns.stop, { campaignId }),
    getMetrics: (campaignId) => ipcRenderer.invoke(IPC.campaigns.getMetrics, { campaignId }),
    listProspects: (query) => ipcRenderer.invoke(IPC.campaigns.listProspects, query)
  },
  connections: {
    getSyncStatus: () => ipcRenderer.invoke(IPC.connections.getSyncStatus),
    startSync: () => ipcRenderer.invoke(IPC.connections.startSync),
    resumeSync: () => ipcRenderer.invoke(IPC.connections.resumeSync),
    pauseSync: () => ipcRenderer.invoke(IPC.connections.pauseSync),
    runBatchNow: () => ipcRenderer.invoke(IPC.connections.runBatchNow),
    runDiscoveryBatch: (batchSize) => ipcRenderer.invoke(IPC.connections.runDiscoveryBatch, batchSize === undefined ? undefined : { batchSize }),
    runHistoryBatch: (batchSize) => ipcRenderer.invoke(IPC.connections.runHistoryBatch, batchSize === undefined ? undefined : { batchSize }),
    runReverifyBatch: (batchSize) => ipcRenderer.invoke(IPC.connections.runReverifyBatch, batchSize === undefined ? undefined : { batchSize }),
    runReconcileBatch: (batchSize) => ipcRenderer.invoke(IPC.connections.runReconcileBatch, batchSize === undefined ? undefined : { batchSize }),
    runStaleOutboundRefresh: (request) => ipcRenderer.invoke(IPC.connections.runStaleOutboundRefresh, request),
    getStats: () => ipcRenderer.invoke(IPC.connections.getStats),
    list: (query) => ipcRenderer.invoke(IPC.connections.list, query),
    setDoNotContact: (connectionId, on, reason) => ipcRenderer.invoke(IPC.connections.setDoNotContact, { connectionId, on, reason }),
    markEligible: (connectionId) => ipcRenderer.invoke(IPC.connections.markEligible, { connectionId }),
    getConversationSummary: (connectionId) => ipcRenderer.invoke(IPC.connections.getConversationSummary, { connectionId })
  },
  followups: {
    list: (query) => ipcRenderer.invoke(IPC.followups.list, query),
    getDetail: (candidateId) => ipcRenderer.invoke(IPC.followups.getDetail, { candidateId }),
    draft: (candidateId) => ipcRenderer.invoke(IPC.followups.draft, { candidateId }),
    skip: (candidateId, reason) => ipcRenderer.invoke(IPC.followups.skip, { candidateId, reason }),
    sendNow: (candidateId) => ipcRenderer.invoke(IPC.followups.sendNow, { candidateId })
  }
};

contextBridge.exposeInMainWorld('linkprospect', api);
