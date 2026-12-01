/**
 * Every IPC channel the renderer may invoke. The preload script exposes ONLY
 * typed wrappers around these channels; it never exposes ipcRenderer itself.
 */
export const IPC = {
  app: {
    getInfo: 'app:getInfo'
  },
  dashboard: {
    getSummary: 'dashboard:getSummary'
  },
  persona: {
    get: 'persona:get',
    update: 'persona:update',
    reset: 'persona:reset'
  },
  settings: {
    getAll: 'settings:getAll',
    update: 'settings:update',
    reset: 'settings:reset',
    releaseEmergencyStop: 'settings:releaseEmergencyStop',
    getRampStatus: 'settings:getRampStatus'
  },
  activity: {
    list: 'activity:list'
  },
  groq: {
    testConnection: 'groq:testConnection',
    getStatus: 'groq:getStatus'
  },
  linkedin: {
    getStatus: 'linkedin:getStatus',
    checkConnection: 'linkedin:checkConnection',
    openLogin: 'linkedin:openLogin',
    closeBrowser: 'linkedin:closeBrowser'
  },
  prospects: {
    list: 'prospects:list',
    get: 'prospects:get',
    create: 'prospects:create',
    update: 'prospects:update',
    importCsv: 'prospects:importCsv'
  },
  outreach: {
    getDetail: 'outreach:getDetail',
    draft: 'outreach:draft',
    regenerate: 'outreach:regenerate',
    sendNow: 'outreach:sendNow',
    resolveUncertain: 'outreach:resolveUncertain',
    rejectDraft: 'outreach:rejectDraft'
  },
  scheduler: {
    getStatus: 'scheduler:getStatus',
    start: 'scheduler:start',
    stop: 'scheduler:stop',
    runNow: 'scheduler:runNow',
    clearHalt: 'scheduler:clearHalt'
  },
  campaigns: {
    list: 'campaigns:list',
    get: 'campaigns:get',
    create: 'campaigns:create',
    update: 'campaigns:update',
    previewAudience: 'campaigns:previewAudience',
    refreshAudience: 'campaigns:refreshAudience',
    start: 'campaigns:start',
    pause: 'campaigns:pause',
    resume: 'campaigns:resume',
    stop: 'campaigns:stop',
    getMetrics: 'campaigns:getMetrics',
    listProspects: 'campaigns:listProspects'
  },
  connections: {
    getSyncStatus: 'connections:getSyncStatus',
    startSync: 'connections:startSync',
    resumeSync: 'connections:resumeSync',
    pauseSync: 'connections:pauseSync',
    runBatchNow: 'connections:runBatchNow',
    runDiscoveryBatch: 'connections:runDiscoveryBatch',
    runHistoryBatch: 'connections:runHistoryBatch',
    runReverifyBatch: 'connections:runReverifyBatch',
    runReconcileBatch: 'connections:runReconcileBatch',
    runStaleOutboundRefresh: 'connections:runStaleOutboundRefresh',
    getStats: 'connections:getStats',
    list: 'connections:list',
    setDoNotContact: 'connections:setDoNotContact',
    markEligible: 'connections:markEligible',
    getConversationSummary: 'connections:getConversationSummary'
  },
  approvals: {
    list: 'approvals:list',
    get: 'approvals:get',
    stats: 'approvals:stats',
    approve: 'approvals:approve',
    edit: 'approvals:edit',
    reject: 'approvals:reject',
    send: 'approvals:send',
    retry: 'approvals:retry',
    generateSuggestion: 'approvals:generateSuggestion'
  },
  whatsapp: {
    getStatus: 'whatsapp:getStatus',
    connect: 'whatsapp:connect',
    disconnect: 'whatsapp:disconnect',
    log: 'whatsapp:log'
  },
  discovery: {
    overview: 'discovery:overview',
    addSource: 'discovery:addSource',
    updateSource: 'discovery:updateSource',
    removeSource: 'discovery:removeSource',
    runNow: 'discovery:runNow',
    listJobs: 'discovery:listJobs',
    importPosts: 'discovery:importPosts',
    importCsv: 'discovery:importCsv',
    propertyLeads: 'discovery:propertyLeads',
    businessLeads: 'discovery:businessLeads',
    setLeadStatus: 'discovery:setLeadStatus'
  },
  social: {
    connections: 'social:connections',
    overview: 'social:overview',
    openLogin: 'social:openLogin',
    checkConnection: 'social:checkConnection',
    closeBrowser: 'social:closeBrowser',
    disconnect: 'social:disconnect',
    startResearch: 'social:startResearch',
    stopResearch: 'social:stopResearch',
    cancelTask: 'social:cancelTask'
  },
  research: {
    overview: 'research:overview',
    previewPlan: 'research:previewPlan',
    createRun: 'research:createRun',
    get: 'research:get',
    updatePlan: 'research:updatePlan',
    discoverSources: 'research:discoverSources',
    setSourceSelected: 'research:setSourceSelected',
    start: 'research:start',
    stop: 'research:stop',
    cancel: 'research:cancel',
    saveDaily: 'research:saveDaily',
    setSavedEnabled: 'research:setSavedEnabled',
    updateSaved: 'research:updateSaved',
    chooseFolder: 'research:chooseFolder',
    deleteSaved: 'research:deleteSaved'
  },
  reports: {
    exportExcel: 'reports:exportExcel',
    reveal: 'reports:reveal'
  },
  secrets: {
    status: 'secrets:status',
    set: 'secrets:set',
    clear: 'secrets:clear'
  },
  backup: {
    create: 'backup:create'
  },
  followups: {
    list: 'followups:list',
    getDetail: 'followups:getDetail',
    draft: 'followups:draft',
    skip: 'followups:skip',
    sendNow: 'followups:sendNow'
  },
  meetings: {
    overview: 'meetings:overview',
    list: 'meetings:list',
    get: 'meetings:get',
    availability: 'meetings:availability',
    book: 'meetings:book',
    verifyBooking: 'meetings:verifyBooking',
    cancel: 'meetings:cancel',
    close: 'meetings:close',
    setAttendee: 'meetings:setAttendee',
    setProspectTimezone: 'meetings:setProspectTimezone',
    markLinkVerified: 'meetings:markLinkVerified',
    dueReminders: 'meetings:dueReminders',
    markReminderSent: 'meetings:markReminderSent',
    skipReminder: 'meetings:skipReminder',
    activity: 'meetings:activity',
    exportFile: 'meetings:exportFile',
    calendarStatus: 'meetings:calendarStatus',
    connectCalendar: 'meetings:connectCalendar',
    cancelConnect: 'meetings:cancelConnect',
    disconnectCalendar: 'meetings:disconnectCalendar',
    listCalendars: 'meetings:listCalendars',
    selectCalendar: 'meetings:selectCalendar',
    setClientSecret: 'meetings:setClientSecret',
    clearClientSecret: 'meetings:clearClientSecret',
    testCheck: 'meetings:testCheck',
    testCreate: 'meetings:testCreate',
    testReschedule: 'meetings:testReschedule',
    testCancel: 'meetings:testCancel'
  }
} as const;

type Leaf<T> = T extends string ? T : { [K in keyof T]: Leaf<T[K]> }[keyof T];
export type IpcChannel = Leaf<typeof IPC>;
