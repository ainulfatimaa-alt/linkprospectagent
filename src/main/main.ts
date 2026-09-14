import { app, BrowserWindow, dialog, shell } from 'electron';
import { join, resolve } from 'node:path';
import { AppContext } from '../core/app-context';
import { AppError, describeError } from '../core/errors';
import { resolveDatabasePath } from '../core/database/paths';
import { resolveLinkedInProfileDir } from '../core/linkedin/browser-paths';
import { APP_DISPLAY_NAME } from '../shared/constants/app';
import { loadEnv } from './env';
import { registerAllIpc } from './ipc/register';

let context: AppContext | null = null;
let mainWindow: BrowserWindow | null = null;

// Only one instance of the desktop app should run (single SQLite writer, single scheduler later).
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

/** Project root in development (electron-vite outputs to <root>/out/main). */
function projectRoot(): string {
  return app.isPackaged ? app.getPath('userData') : resolve(__dirname, '..', '..');
}

function bootstrap(): AppContext {
  const root = projectRoot();
  const env = loadEnv([root, process.cwd(), app.getPath('userData')]);
  const databasePath = resolveDatabasePath({
    override: env.dbPathOverride,
    userDataDir: app.getPath('userData'),
    isPackaged: app.isPackaged,
    projectRoot: root
  });

  const linkedinProfileDir = resolveLinkedInProfileDir({
    override: env.browserProfileDirOverride,
    userDataDir: app.getPath('userData'),
    isPackaged: app.isPackaged,
    projectRoot: root
  });

  const ctx = AppContext.create({
    databasePath,
    linkedinProfileDir,
    env: { groqApiKey: env.groqApiKey, groqModel: env.groqModel }
  });
  ctx.activity.info('system', 'app_started', `${APP_DISPLAY_NAME} started.`, {
    metadata: {
      version: app.getVersion(),
      packaged: app.isPackaged,
      databasePath,
      linkedinProfileDir,
      groqConfigured: Boolean(env.groqApiKey)
    }
  });
  if (!env.groqApiKey) {
    ctx.activity.warning('groq', 'not_configured', 'GROQ_API_KEY is not set. AI features are disabled until it is configured.');
  }
  return ctx;
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    title: APP_DISPLAY_NAME,
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });

  win.once('ready-to-show', () => win.show());

  // The renderer must never navigate away from the app or open windows.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    const isDevServer = !app.isPackaged && process.env.ELECTRON_RENDERER_URL && url.startsWith(process.env.ELECTRON_RENDERER_URL);
    if (!isDevServer && !url.startsWith('file://')) event.preventDefault();
  });

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'));
  }
  return win;
}

function showFatal(title: string, err: unknown): void {
  const message = err instanceof AppError ? err.userMessage : describeError(err);
  console.error(`[FATAL] ${title}: ${message}`);
  dialog.showErrorBox(`${APP_DISPLAY_NAME} - ${title}`, message);
}

app.whenReady().then(() => {
  try {
    context = bootstrap();
  } catch (err) {
    showFatal('Startup failed', err);
    app.exit(1);
    return;
  }
  registerAllIpc(context);
  mainWindow = createWindow();
  // The scheduler loop always runs while the app is open, but it only acts for a RUNNING campaign
  // (campaign lifecycle is the authoritative switch). A campaign restored as RUNNING waits for the
  // LinkedIn health check below before any send can happen; PAUSED / SAFETY_STOPPED stay as they are.
  context.scheduler.start();
  const restored = context.campaigns.restoreAfterRestart();
  if (restored) {
    void context.linkedinSession.checkConnection().catch((err) => {
      console.error('[campaign] startup LinkedIn health check failed:', describeError(err));
    });
  }

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
  });
});

app.on('window-all-closed', () => {
  app.quit();
});

let quitting = false;
app.on('before-quit', (event) => {
  if (!context || quitting) return;
  // Close the LinkedIn browser context cleanly (profile is kept), then quit for real.
  event.preventDefault();
  quitting = true;
  const ctx = context;
  context = null;
  void (async () => {
    try {
      ctx.activity.info('system', 'app_stopped', `${APP_DISPLAY_NAME} stopped.`);
    } catch {
      // Database may already be unavailable; ignore.
    }
    try {
      await Promise.race([ctx.shutdown(), new Promise((r) => setTimeout(r, 5000))]);
    } catch {
      // ignore shutdown failures
    }
    app.quit();
  })();
});

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', describeError(err));
  try {
    context?.activity.error('system', 'uncaught_exception', describeError(err), { cause: err });
  } catch {
    // ignore
  }
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', describeError(reason));
  try {
    context?.activity.error('system', 'unhandled_rejection', describeError(reason), { cause: reason });
  } catch {
    // ignore
  }
});
