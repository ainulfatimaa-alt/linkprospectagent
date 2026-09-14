import type { AppSettings, AppSettingsUpdate } from '../schemas/settings.schema';
import type { PersonaRecord, PersonaUpdate } from '../schemas/persona.schema';
import type { ActivityListQuery } from '../schemas/activity.schema';
import type { GroqStatus, GroqTestResult } from '../schemas/groq.schema';
import type { ActivityListResult } from './activity';
import type { DashboardSummary } from './dashboard';
import type { DailyRampStatus } from './ramp';
import type { AppInfo, IpcResult } from './ipc';
import type { LinkedInSessionStatus } from './linkedin';

/**
 * The complete, explicit surface exposed to the renderer via contextBridge as
 * `window.linkprospect`. Nothing else from Node/Electron is reachable.
 */
export interface LinkProspectApi {
  app: {
    getInfo(): Promise<IpcResult<AppInfo>>;
  };
  dashboard: {
    getSummary(): Promise<IpcResult<DashboardSummary>>;
  };
  persona: {
    get(): Promise<IpcResult<PersonaRecord>>;
    update(update: PersonaUpdate): Promise<IpcResult<PersonaRecord>>;
    reset(): Promise<IpcResult<PersonaRecord>>;
  };
  settings: {
    getAll(): Promise<IpcResult<AppSettings>>;
    update(update: AppSettingsUpdate): Promise<IpcResult<AppSettings>>;
    reset(): Promise<IpcResult<AppSettings>>;
    getRampStatus(): Promise<IpcResult<DailyRampStatus>>;
  };
  activity: {
    list(query?: Partial<ActivityListQuery>): Promise<IpcResult<ActivityListResult>>;
  };
  groq: {
    testConnection(): Promise<IpcResult<GroqTestResult>>;
    getStatus(): Promise<IpcResult<GroqStatus>>;
  };
  /**
   * LinkedIn session controls. Deliberately narrow: no URL, no script, no
   * selector ever crosses this boundary. The renderer can only ask the main
   * process to open the login page, re-check, close, or read status.
   */
  linkedin: {
    getStatus(): Promise<IpcResult<LinkedInSessionStatus>>;
    checkConnection(): Promise<IpcResult<LinkedInSessionStatus>>;
    openLogin(): Promise<IpcResult<LinkedInSessionStatus>>;
    closeBrowser(): Promise<IpcResult<LinkedInSessionStatus>>;
  };
}
