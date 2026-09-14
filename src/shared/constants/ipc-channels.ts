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
  }
} as const;

type Leaf<T> = T extends string ? T : { [K in keyof T]: Leaf<T[K]> }[keyof T];
export type IpcChannel = Leaf<typeof IPC>;
