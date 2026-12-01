import { app, BrowserWindow, dialog, safeStorage, shell } from 'electron';
import { join, resolve } from 'node:path';
import { AppContext } from '../core/app-context';
import { AppError, describeError } from '../core/errors';
import { resolveDatabasePath } from '../core/database/paths';
import { resolveFacebookProfileDir, resolveInstagramProfileDir, resolveLinkedInProfileDir, resolveRedditProfileDir } from '../core/linkedin/browser-paths';
import { APP_DISPLAY_NAME } from '../shared/constants/app';
import { loadEnv } from './env';
import { registerAllIpc } from './ipc/register';
import { abortStartup, runStartup } from './startup-failure';
import type { SecretCipher } from '../core/secrets/secret-store';

/** Windows DPAPI via Electron: ciphertext only the same Windows user on this machine can decrypt. */
const safeStorageCipher: SecretCipher = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
  decrypt: (cipherText) => safeStorage.decryptString(Buffer.from(cipherText, 'base64'))
};

let context: AppContext | null = null;
let mainWindow: BrowserWindow | null = null;

// Only one instance of the desktop app should run (single SQLite writer, single scheduler later).
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) {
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

  const facebookProfileDir = resolveFacebookProfileDir({
    override: env.facebookProfileDirOverride,
    userDataDir: app.getPath('userData'),
    isPackaged: app.isPackaged,
    projectRoot: root
  });

  const instagramProfileDir = resolveInstagramProfileDir({
    override: env.instagramProfileDirOverride,
    userDataDir: app.getPath('userData'),
    isPackaged: app.isPackaged,
    projectRoot: root
  });

  const redditProfileDir = resolveRedditProfileDir({
    override: env.redditProfileDirOverride,
    userDataDir: app.getPath('userData'),
    isPackaged: app.isPackaged,
    projectRoot: root
  });

  const ctx = AppContext.create({
    databasePath,
    linkedinProfileDir,
    facebookProfileDir,
    instagramProfileDir,
    redditProfileDir,
    env: { groqApiKey: env.groqApiKey, groqModel: env.groqModel },
    appVersion: app.getVersion(),
    secretCipher: safeStorageCipher,
    reportFolder: join(app.getPath('userData'), 'reports'),
    // Google sign-in happens on Google's own page in the system browser; only an https consent URL is ever opened.
    openExternal: async (url) => {
      if (!/^https:\/\/accounts\.google\.com\//.test(url)) throw new Error('Refusing to open an unexpected sign-in URL.');
      await shell.openExternal(url);
    }
  });
  // Calendar writes interrupted by the last shutdown are verified by their event id (never repeated blindly).
  void ctx.meetings.recoverAfterRestart().catch((err) => ctx.activity.warning('meetings', 'MEETING_RECOVERY_FAILED', `Booking recovery after restart failed: ${describeError(err)}`));
  ctx.activity.info('system', 'app_started', `${APP_DISPLAY_NAME} started.`, {
    metadata: {
      version: app.getVersion(),
      packaged: app.isPackaged,
      databasePath,
      linkedinProfileDir,
      facebookProfileDir,
      instagramProfileDir,
      redditProfileDir,
      groqConfigured: ctx.groq.isConfigured(),
      secureStorage: ctx.secrets.available
    }
  });
  if (!ctx.groq.isConfigured()) {
    ctx.activity.warning('groq', 'not_configured', 'No Groq API key is set (Settings > AI, or GROQ_API_KEY in .env). AI features are disabled until it is configured.');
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

/** Never dialog.showErrorBox here: see abortStartup. */
function failStartup(err: unknown): Promise<void> {
  return abortStartup('Startup failed', err instanceof AppError ? err.userMessage : describeError(err), {
    log: (line) => console.error(line),
    showMessage: (title, message) => dialog.showMessageBox({ type: 'error', title: APP_DISPLAY_NAME, message: title, detail: message, buttons: ['Close'], noLink: true }),
    exit: (code) => app.exit(code)
  });
}

function start(ctx: AppContext): void {
  context = ctx;
  registerAllIpc(ctx);
  mainWindow = createWindow();
  // The scheduler loop always runs while the app is open, but it only acts for a RUNNING campaign
  // (campaign lifecycle is the authoritative switch). The startup safety hold has already set every
  // RUNNING campaign to PAUSED and switched the emergency stop ON.
  ctx.scheduler.start();
  // Daily social discovery: separate from LinkedIn outreach, off until enabled in Settings.
  ctx.discoveryScheduler.start();
  const restored = ctx.campaigns.restoreAfterRestart();
  if (restored) {
    void ctx.linkedinSession.checkConnection().catch((err) => {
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
}

void app.whenReady().then(async () => {
  // A second copy must never open the database or start a second scheduler.
  if (!isPrimaryInstance) return;
  await runStartup(bootstrap, start, failStartup);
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
