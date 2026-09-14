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
    resolveUncertain: (input) => ipcRenderer.invoke(IPC.outreach.resolveUncertain, input)
  },
  scheduler: {
    getStatus: () => ipcRenderer.invoke(IPC.scheduler.getStatus),
    start: () => ipcRenderer.invoke(IPC.scheduler.start),
    stop: () => ipcRenderer.invoke(IPC.scheduler.stop),
    runNow: () => ipcRenderer.invoke(IPC.scheduler.runNow),
    clearHalt: () => ipcRenderer.invoke(IPC.scheduler.clearHalt)
  }
};

contextBridge.exposeInMainWorld('linkprospect', api);
