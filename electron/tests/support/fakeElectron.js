// Runs the desktop app's own main process code against stand-ins for Electron's
// windows, views, dialogs and sessions. Import it before any app module.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const home = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-app-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const electronDirectory = path.resolve(import.meta.dirname, '..', '..');
export const launcherUrl = pathToFileURL(path.join(electronDirectory, 'launcher', 'index.html')).href;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the app did, and how the stand-ins answer it. */
export const record = {
  handlers: {},
  loaded: [],
  openedExternal: [],
  dialogs: [],
  notifications: [],
  sessions: new Map(),
  views: [],
  windows: [],
  clipboard: '',
  /** Called with a dialog's options; returns the pressed button or a promise of it. */
  answerDialog: () => 0,
  encryptionAvailable: true,
  /** Called while a page is loading. */
  beforeLoad: null,
};

class WebContents extends EventEmitter {
  constructor(session) {
    super();
    this.session = session;
    this.url = '';
    this.destroyed = false;
    this.id = Math.floor(Math.random() * 1e9);
    this.sent = [];
    this.localStorage = {};
  }

  get mainFrame() {
    return { url: this.url, parent: null };
  }

  setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; }
  getURL() { return this.url; }
  getTitle() { return ''; }
  send(channel, payload) { this.sent.push({ channel, payload }); }
  focus() {}
  stop() {}
  reloadIgnoringCache() { record.loaded.push(`reload ${this.url}`); }
  async executeJavaScript() { return null; }

  async loadURL(url) {
    if (this.destroyed) throw new Error('destroyed');
    this.url = url;
    if (!url.startsWith('http')) return;
    record.loaded.push(url);
    await record.beforeLoad?.(url);
  }
}

class BrowserView {
  constructor({ webPreferences } = {}) {
    this.webPreferences = webPreferences;
    this.webContents = new WebContents();
    record.views.push(this);
  }

  setBounds() {}
}

class BrowserWindow extends EventEmitter {
  constructor({ webPreferences } = {}) {
    super();
    this.webPreferences = webPreferences;
    this.webContents = new WebContents();
    this.contentView = new EventEmitter();
    this.attached = [];
    record.windows.push(this);
  }

  static getAllWindows() { return record.windows; }
  isDestroyed() { return false; }
  getBrowserViews() { return this.attached; }
  addBrowserView(view) { this.attached.push(view); }
  removeBrowserView(view) { this.attached = this.attached.filter((item) => item !== view); }
  getContentSize() { return [1000, 800]; }
  getBounds() { return { x: 0, y: 0, width: 1000, height: 800 }; }
  async loadFile() { this.webContents.url = launcherUrl; }
  setBounds() {}
  setTitle() {}
  show() {}
  focus() {}
  close() {}
  isMinimized() { return false; }
  isVisible() { return true; }
}

class Notification extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    record.notifications.push(this);
  }

  static isSupported() { return true; }
  show() {}
}

function createSession() {
  return {
    jar: [],
    cleared: 0,
    cookies: {
      get: async function get() { return this.owner.jar.slice(); },
      remove: async function remove(url, name) {
        const { hostname } = new URL(url);
        this.owner.jar = this.owner.jar.filter((cookie) => cookie.name !== name || cookie.domain.replace(/^\./, '') !== hostname);
      },
    },
    async clearStorageData() { this.cleared += 1; this.jar = []; },
    async clearCache() {},
    async clearAuthCache() {},
    setPermissionRequestHandler(handler) { this.requestHandler = handler; },
    setPermissionCheckHandler(handler) { this.checkHandler = handler; },
  };
}

function getSession(name) {
  if (!record.sessions.has(name)) {
    const created = createSession();
    created.cookies.owner = created;
    record.sessions.set(name, created);
  }
  return record.sessions.get(name);
}

const anything = new Proxy(function anything() {}, {
  get: (_target, key) => (key === 'then' ? undefined : anything),
  apply: () => anything,
  construct: () => anything,
});

const app = Object.assign(new EventEmitter(), {
  isPackaged: false,
  getAppPath: () => path.resolve(electronDirectory, '..'),
  getPath: () => path.join(home, 'userData'),
  getVersion: () => '0.0.0',
  setName() {},
  isReady: () => true,
  whenReady: async () => {},
  setAboutPanelOptions() {},
  requestSingleInstanceLock: () => true,
  setAsDefaultProtocolClient() {},
  setAppUserModelId() {},
  quit() {},
});

globalThis.__fakeElectron = {
  app,
  BrowserView,
  BrowserWindow,
  Notification,
  Menu: anything,
  Tray: anything,
  nativeImage: anything,
  nativeTheme: { shouldUseDarkColors: true },
  webContents: { getAllWebContents: () => [] },
  clipboard: {
    writeText: (text) => { record.clipboard = text; },
    readText: () => record.clipboard,
    clear: () => { record.clipboard = ''; },
  },
  dialog: {
    showMessageBox: async (_window, options) => {
      record.dialogs.push(options);
      return { response: await record.answerDialog(options) };
    },
    showMessageBoxSync: () => 0,
  },
  ipcMain: { handle: (channel, handler) => { record.handlers[channel.replace('cloudcli-desktop:', '')] = handler; } },
  session: {
    get defaultSession() { return getSession('default'); },
    fromPartition: (name) => getSession(name),
  },
  shell: { openExternal: async (url) => { record.openedExternal.push(url); } },
  safeStorage: {
    isEncryptionAvailable: () => record.encryptionAvailable,
    encryptString: (text) => Buffer.from(`sealed:${text}`),
    decryptString: (buffer) => String(buffer).replace('sealed:', ''),
  },
};

const source = Object.keys(globalThis.__fakeElectron)
  .map((name) => `export const ${name} = globalThis.__fakeElectron.${name};`)
  .join('\n');
const fakeUrl = `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron'
    ? { url: fakeUrl, shortCircuit: true }
    : next(specifier, context)),
});

export async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t?.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

export const sendJson = (response, body, status = 200) => {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

/** Starts the app once per process, with `controlPlane` answering its API calls. */
export async function startApp(controlPlane) {
  const { server, url } = await listen(null, controlPlane);
  server.unref();
  process.env.CLOUDCLI_CONTROL_PLANE_URL = url;
  await import('../../main.js');
  for (let i = 0; i < 200 && !record.windows[0]?.webContents.url; i += 1) await sleep(10);
  await sleep(20);
  return { app, controlPlaneUrl: url, window: record.windows[0] };
}

/** Calls a channel as the launcher document, or as `sender` (a webContents). */
export function invoke(channel, args = [], sender = record.windows[0].webContents, senderFrame = sender.mainFrame) {
  return record.handlers[channel]({ sender, senderFrame }, ...args);
}

export function openLink(url) {
  app.emit('open-url', { preventDefault() {} }, url);
}
