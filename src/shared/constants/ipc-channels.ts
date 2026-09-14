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
  connections: {
    getSyncStatus: 'connections:getSyncStatus',
    startSync: 'connections:startSync',
    resumeSync: 'connections:resumeSync',
    pauseSync: 'connections:pauseSync',
    runBatchNow: 'connections:runBatchNow',
    getStats: 'connections:getStats',
    list: 'connections:list',
    setDoNotContact: 'connections:setDoNotContact',
    markEligible: 'connections:markEligible',
    getConversationSummary: 'connections:getConversationSummary'
  },
  followups: {
    list: 'followups:list',
    getDetail: 'followups:getDetail',
    draft: 'followups:draft',
    skip: 'followups:skip',
    sendNow: 'followups:sendNow'
  }
} as const;

type Leaf<T> = T extends string ? T : { [K in keyof T]: Leaf<T[K]> }[keyof T];
export type IpcChannel = Leaf<typeof IPC>;
