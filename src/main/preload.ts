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
  }
};

contextBridge.exposeInMainWorld('linkprospect', api);
