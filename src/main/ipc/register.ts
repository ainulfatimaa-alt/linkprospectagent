import type { AppContext } from '../../core/app-context';
import { registerAppIpc } from './app.ipc';
import { registerDashboardIpc } from './dashboard.ipc';
import { registerPersonaIpc } from './persona.ipc';
import { registerSettingsIpc } from './settings.ipc';
import { registerActivityIpc } from './activity.ipc';
import { registerGroqIpc } from './groq.ipc';
import { registerLinkedInIpc } from './linkedin.ipc';
import { registerProspectsIpc } from './prospects.ipc';
import { registerOutreachIpc, registerSchedulerIpc } from './outreach.ipc';
import { registerConnectionsIpc } from './connections.ipc';
import { registerCampaignsIpc } from './campaigns.ipc';

/** Registers every IPC handler. This is the complete list of what the renderer can call. */
export function registerAllIpc(ctx: AppContext): void {
  registerAppIpc(ctx);
  registerDashboardIpc(ctx);
  registerPersonaIpc(ctx);
  registerSettingsIpc(ctx);
  registerActivityIpc(ctx);
  registerGroqIpc(ctx);
  registerLinkedInIpc(ctx);
  registerProspectsIpc(ctx);
  registerOutreachIpc(ctx);
  registerSchedulerIpc(ctx);
  registerConnectionsIpc(ctx);
  registerCampaignsIpc(ctx);
}
