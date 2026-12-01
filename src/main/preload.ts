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
    releaseEmergencyStop: (confirmation) => ipcRenderer.invoke(IPC.settings.releaseEmergencyStop, { confirmation }),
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
    start: (campaignId) => ipcRenderer.invoke(IPC.campaigns.start, { campaignId, confirmed: true }),
    pause: (campaignId) => ipcRenderer.invoke(IPC.campaigns.pause, { campaignId }),
    resume: (campaignId) => ipcRenderer.invoke(IPC.campaigns.resume, { campaignId, confirmed: true }),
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
  approvals: {
    list: (query) => ipcRenderer.invoke(IPC.approvals.list, query),
    get: (approvalId) => ipcRenderer.invoke(IPC.approvals.get, { approvalId }),
    stats: () => ipcRenderer.invoke(IPC.approvals.stats),
    approve: (approvalId) => ipcRenderer.invoke(IPC.approvals.approve, { approvalId }),
    edit: (approvalId, text) => ipcRenderer.invoke(IPC.approvals.edit, { approvalId, text }),
    reject: (approvalId, reason) => ipcRenderer.invoke(IPC.approvals.reject, { approvalId, reason }),
    send: (approvalId) => ipcRenderer.invoke(IPC.approvals.send, { approvalId }),
    retry: (approvalId) => ipcRenderer.invoke(IPC.approvals.retry, { approvalId }),
    generateSuggestion: (approvalId) => ipcRenderer.invoke(IPC.approvals.generateSuggestion, { approvalId })
  },
  whatsapp: {
    getStatus: () => ipcRenderer.invoke(IPC.whatsapp.getStatus),
    connect: () => ipcRenderer.invoke(IPC.whatsapp.connect),
    disconnect: (forget) => ipcRenderer.invoke(IPC.whatsapp.disconnect, forget === undefined ? undefined : { forget }),
    log: () => ipcRenderer.invoke(IPC.whatsapp.log)
  },
  research: {
    overview: () => ipcRenderer.invoke(IPC.research.overview),
    previewPlan: (prompt) => ipcRenderer.invoke(IPC.research.previewPlan, { prompt }),
    createRun: (input) => ipcRenderer.invoke(IPC.research.createRun, input),
    get: (runId) => ipcRenderer.invoke(IPC.research.get, runId),
    updatePlan: (input) => ipcRenderer.invoke(IPC.research.updatePlan, input),
    discoverSources: (input) => ipcRenderer.invoke(IPC.research.discoverSources, input),
    setSourceSelected: (input) => ipcRenderer.invoke(IPC.research.setSourceSelected, input),
    start: (input) => ipcRenderer.invoke(IPC.research.start, input),
    stop: () => ipcRenderer.invoke(IPC.research.stop),
    cancel: (runId) => ipcRenderer.invoke(IPC.research.cancel, runId),
    saveDaily: (input) => ipcRenderer.invoke(IPC.research.saveDaily, input),
    setSavedEnabled: (input) => ipcRenderer.invoke(IPC.research.setSavedEnabled, input),
    updateSaved: (input) => ipcRenderer.invoke(IPC.research.updateSaved, input),
    chooseFolder: () => ipcRenderer.invoke(IPC.research.chooseFolder),
    deleteSaved: (savedId) => ipcRenderer.invoke(IPC.research.deleteSaved, savedId)
  },
  social: {
    connections: () => ipcRenderer.invoke(IPC.social.connections),
    overview: (platform) => ipcRenderer.invoke(IPC.social.overview, { platform }),
    openLogin: (platform) => ipcRenderer.invoke(IPC.social.openLogin, { platform }),
    checkConnection: (platform) => ipcRenderer.invoke(IPC.social.checkConnection, { platform }),
    closeBrowser: (platform) => ipcRenderer.invoke(IPC.social.closeBrowser, { platform }),
    disconnect: (platform) => ipcRenderer.invoke(IPC.social.disconnect, { platform }),
    startResearch: (platform, taskId) => ipcRenderer.invoke(IPC.social.startResearch, taskId === undefined ? { platform } : { platform, taskId }),
    stopResearch: (platform) => ipcRenderer.invoke(IPC.social.stopResearch, { platform }),
    cancelTask: (platform, taskId) => ipcRenderer.invoke(IPC.social.cancelTask, { platform, taskId })
  },
  discovery: {
    overview: () => ipcRenderer.invoke(IPC.discovery.overview),
    addSource: (input) => ipcRenderer.invoke(IPC.discovery.addSource, input),
    updateSource: (sourceId, fields) => ipcRenderer.invoke(IPC.discovery.updateSource, { sourceId, ...fields }),
    removeSource: (sourceId) => ipcRenderer.invoke(IPC.discovery.removeSource, { sourceId }),
    runNow: () => ipcRenderer.invoke(IPC.discovery.runNow),
    listJobs: (limit) => ipcRenderer.invoke(IPC.discovery.listJobs, limit ? { limit } : undefined),
    importPosts: (items) => ipcRenderer.invoke(IPC.discovery.importPosts, { items }),
    importCsv: (csv) => ipcRenderer.invoke(IPC.discovery.importCsv, { csv }),
    propertyLeads: (filter) => ipcRenderer.invoke(IPC.discovery.propertyLeads, filter ?? {}),
    businessLeads: (filter) => ipcRenderer.invoke(IPC.discovery.businessLeads, filter ?? {}),
    setLeadStatus: (kind, leadId, status) => ipcRenderer.invoke(IPC.discovery.setLeadStatus, { kind, leadId, status })
  },
  reports: {
    exportExcel: (filter) => ipcRenderer.invoke(IPC.reports.exportExcel, filter ?? {}),
    reveal: (path) => ipcRenderer.invoke(IPC.reports.reveal, { path })
  },
  secrets: {
    status: () => ipcRenderer.invoke(IPC.secrets.status),
    set: (name, value) => ipcRenderer.invoke(IPC.secrets.set, { name, value }),
    clear: (name) => ipcRenderer.invoke(IPC.secrets.clear, { name })
  },
  backup: {
    create: () => ipcRenderer.invoke(IPC.backup.create)
  },
  followups: {
    list: (query) => ipcRenderer.invoke(IPC.followups.list, query),
    getDetail: (candidateId) => ipcRenderer.invoke(IPC.followups.getDetail, { candidateId }),
    draft: (candidateId) => ipcRenderer.invoke(IPC.followups.draft, { candidateId }),
    skip: (candidateId, reason) => ipcRenderer.invoke(IPC.followups.skip, { candidateId, reason }),
    sendNow: (candidateId) => ipcRenderer.invoke(IPC.followups.sendNow, { candidateId })
  },
  meetings: {
    overview: () => ipcRenderer.invoke(IPC.meetings.overview),
    list: (query) => ipcRenderer.invoke(IPC.meetings.list, query),
    get: (meetingId) => ipcRenderer.invoke(IPC.meetings.get, { meetingId }),
    availability: (meetingId) => ipcRenderer.invoke(IPC.meetings.availability, { meetingId: meetingId ?? null }),
    book: (meetingId, slot) => ipcRenderer.invoke(IPC.meetings.book, { meetingId, slot: slot ?? null }),
    verifyBooking: (meetingId) => ipcRenderer.invoke(IPC.meetings.verifyBooking, { meetingId }),
    cancel: (meetingId, reason) => ipcRenderer.invoke(IPC.meetings.cancel, { meetingId, reason: reason ?? null }),
    close: (meetingId) => ipcRenderer.invoke(IPC.meetings.close, { meetingId }),
    setAttendee: (meetingId, email) => ipcRenderer.invoke(IPC.meetings.setAttendee, { meetingId, email }),
    setProspectTimezone: (meetingId, timeZone) => ipcRenderer.invoke(IPC.meetings.setProspectTimezone, { meetingId, timeZone }),
    markLinkVerified: () => ipcRenderer.invoke(IPC.meetings.markLinkVerified),
    dueReminders: () => ipcRenderer.invoke(IPC.meetings.dueReminders),
    markReminderSent: (reminderId) => ipcRenderer.invoke(IPC.meetings.markReminderSent, { reminderId }),
    skipReminder: (reminderId) => ipcRenderer.invoke(IPC.meetings.skipReminder, { reminderId }),
    activity: () => ipcRenderer.invoke(IPC.meetings.activity),
    exportFile: (format, query) => ipcRenderer.invoke(IPC.meetings.exportFile, { format, query }),
    calendarStatus: () => ipcRenderer.invoke(IPC.meetings.calendarStatus),
    connectCalendar: () => ipcRenderer.invoke(IPC.meetings.connectCalendar),
    cancelConnect: () => ipcRenderer.invoke(IPC.meetings.cancelConnect),
    disconnectCalendar: () => ipcRenderer.invoke(IPC.meetings.disconnectCalendar),
    listCalendars: () => ipcRenderer.invoke(IPC.meetings.listCalendars),
    selectCalendar: (calendarId) => ipcRenderer.invoke(IPC.meetings.selectCalendar, { calendarId }),
    setClientSecret: (value) => ipcRenderer.invoke(IPC.meetings.setClientSecret, { value }),
    clearClientSecret: () => ipcRenderer.invoke(IPC.meetings.clearClientSecret),
    testCheck: () => ipcRenderer.invoke(IPC.meetings.testCheck),
    testCreate: (start, attendeeEmail) => ipcRenderer.invoke(IPC.meetings.testCreate, { start, attendeeEmail }),
    testReschedule: (start) => ipcRenderer.invoke(IPC.meetings.testReschedule, { start }),
    testCancel: () => ipcRenderer.invoke(IPC.meetings.testCancel)
  }
};

contextBridge.exposeInMainWorld('linkprospect', api);
