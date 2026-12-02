import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { looksLikeLocalServer, proveLocalServer, readServerMarker } from './localServerIdentity.js';
import { ServerInstaller } from './serverInstaller.js';
import { parseUrl } from './urlPolicy.js';

const DEFAULT_PORT = 3001;
const HOST = '127.0.0.1';
const SERVER_START_TIMEOUT_MS = 30000;
// How long a known server may be too busy to answer before it counts as gone.
const SERVER_RECHECK_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 300;
const CONNECT_PROBE_TIMEOUT_MS = 500;
const MAX_STARTUP_LOG_LINES = 300;
const SERVER_MARKER_PATH = path.join(os.homedir(), '.cloudcli', 'local-server.json');
const LOCAL_SERVER_URL_ENV_KEYS = [
  'CLOUDCLI_DESKTOP_LOCAL_SERVER_URL',
  'CLOUDCLI_LOCAL_SERVER_URL',
  'ELECTRON_LOCAL_SERVER_URL',
];
const LOCAL_SERVER_PORT_ENV_KEYS = [
  'CLOUDCLI_DESKTOP_LOCAL_SERVER_PORT',
  'CLOUDCLI_SERVER_PORT',
  'SERVER_PORT',
  'PORT',
];

function canListen(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

function isPortAnswering(port, host) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const settle = (answer) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(CONNECT_PROBE_TIMEOUT_MS, () => settle(false));
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
  });
}

/**
 * A loopback address can be bound while another server listens on every
 * address, which would take that server's local connections away from it.
 */
async function isPortAvailable(port, host = HOST) {
  for (const address of [HOST, '::1']) {
    if (await isPortAnswering(port, address)) return false;
  }
  return canListen(port, host);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();

    server.once('error', reject);
    server.once('listening', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : DEFAULT_PORT;
      server.close(() => resolve(port));
    });
    server.listen(0, HOST);
  });
}

async function chooseServerPort(host) {
  if (await isPortAvailable(DEFAULT_PORT, host)) {
    return DEFAULT_PORT;
  }

  return getFreePort();
}

function getDesktopPath() {
  const currentPath = process.env.PATH || '';
  const commonPaths = process.platform === 'win32'
    ? []
    : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

  return [...commonPaths, currentPath].filter(Boolean).join(path.delimiter);
}

function getNodeRuntime(usePackagedElectronRuntime) {
  if (process.env.ELECTRON_NODE_PATH) {
    return { command: process.env.ELECTRON_NODE_PATH, env: {}, label: 'ELECTRON_NODE_PATH' };
  }

  if (usePackagedElectronRuntime && process.versions.electron) {
    return {
      command: process.execPath,
      env: { ELECTRON_RUN_AS_NODE: '1' },
      label: `Electron ${process.versions.electron} Node ${process.versions.node}`,
    };
  }

  if (process.env.npm_node_execpath) {
    return { command: process.env.npm_node_execpath, env: {}, label: 'npm_node_execpath' };
  }

  return { command: 'node', env: {}, label: 'PATH node' };
}

function addCandidateUrl(urls, rawUrl) {
  if (!rawUrl) return;
  const parsed = parseUrl(rawUrl);
  if (!parsed || parsed.protocol !== 'http:') return;

  // A name can lead to two different listeners, so each address is asked itself.
  const hostnames = parsed.hostname === 'localhost' ? [HOST, '[::1]'] : [parsed.hostname];
  for (const hostname of hostnames) {
    parsed.hostname = hostname;
    if (!urls.includes(parsed.origin)) urls.push(parsed.origin);
  }
}

function addCandidatePort(urls, rawPort) {
  const port = Number.parseInt(String(rawPort || ''), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  addCandidateUrl(urls, `http://${HOST}:${port}`);
}

function getPortFromUrl(baseUrl) {
  const parsed = parseUrl(baseUrl);
  if (!parsed) return null;
  return parsed.port ? Number.parseInt(parsed.port, 10) : 80;
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readServerBundleConfig(appRoot) {
  try {
    const raw = await fs.readFile(path.join(appRoot, 'electron', 'server-bundle-config.json'), 'utf8');
    const config = JSON.parse(raw);
    return {
      releaseTag: typeof config.releaseTag === 'string' && config.releaseTag.trim()
        ? config.releaseTag.trim()
        : '',
      // Digests recorded when this app was built, by platform and architecture.
      bundleDigests: config.bundles && typeof config.bundles === 'object' ? config.bundles : null,
    };
  } catch {
    return { releaseTag: '', bundleDigests: null };
  }
}

function getServerCwd(appRoot, serverEntry) {
  const normalizedEntry = path.resolve(serverEntry);
  const bundledEntry = path.resolve(appRoot, 'dist-server', 'server', 'index.js');
  if (normalizedEntry === bundledEntry) {
    return appRoot;
  }

  // Installed server entries are laid out as <root>/dist-server/server/index.js.
  return path.resolve(path.dirname(normalizedEntry), '..', '..');
}

function getExistingServerCandidateUrls(marker) {
  const urls = [];

  for (const key of LOCAL_SERVER_URL_ENV_KEYS) {
    addCandidateUrl(urls, process.env[key]);
  }

  addCandidateUrl(urls, marker?.url);
  addCandidatePort(urls, marker?.port);

  for (const key of LOCAL_SERVER_PORT_ENV_KEYS) {
    addCandidatePort(urls, process.env[key]);
  }

  addCandidatePort(urls, DEFAULT_PORT);
  return urls;
}

/** Repeats `check` until it returns something, or the time is up or `stop` says so. */
async function waitFor(check, timeoutMs, stop = () => false) {
  const startedAt = Date.now();

  for (;;) {
    const result = await check();
    if (result) return result;
    if (stop() || Date.now() - startedAt >= timeoutMs) return null;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

export class LocalServerController {
  constructor({
    appRoot,
    settingsPath,
    isPackaged = false,
    appVersion,
    markerPath = SERVER_MARKER_PATH,
    onChange,
    onServerLost,
  }) {
    this.appRoot = appRoot;
    this.settingsPath = settingsPath;
    this.isPackaged = isPackaged;
    this.appVersion = appVersion;
    this.markerPath = markerPath;
    this.onChange = onChange;
    this.onServerLost = onServerLost;
    this.localServerUrl = null;
    this.localServerPort = null;
    // The secret the current server was proven with. It stays valid for as long
    // as that process lives, also when another server replaces the marker.
    this.localServerSecret = null;
    this.ownedServerProcess = null;
    this.pendingResolution = null;
    this.startupLogs = [];
    this.desktopSettings = {
      keepLocalServerRunning: false,
      exposeLocalServerOnNetwork: false,
      themeMode: 'system',
    };
  }

  getSettings() {
    return this.desktopSettings;
  }

  getLocalServerUrl() {
    return this.localServerUrl;
  }

  appendStartupLog(line) {
    const text = String(line || '').trimEnd();
    if (!text) return;
    const timestamp = new Date().toLocaleTimeString();
    this.startupLogs.push(`[${timestamp}] ${text}`);
    if (this.startupLogs.length > MAX_STARTUP_LOG_LINES) {
      this.startupLogs.splice(0, this.startupLogs.length - MAX_STARTUP_LOG_LINES);
    }
    this.onChange?.();
  }

  getStartupLogs() {
    return [...this.startupLogs];
  }

  getPendingTarget() {
    return {
      kind: 'local',
      name: 'Local CloudCLI',
      // Nothing may be loaded before a server has proven itself.
      url: null,
    };
  }

  getLanAddress() {
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      for (const entry of entries || []) {
        if (entry.family === 'IPv4' && !entry.internal) {
          return entry.address;
        }
      }
    }
    return null;
  }

  getShareableWebUrl() {
    if (!this.localServerUrl || !this.localServerPort) return null;
    if (this.desktopSettings.exposeLocalServerOnNetwork) {
      const lanAddress = this.getLanAddress();
      if (lanAddress) {
        return `http://${lanAddress}:${this.localServerPort}`;
      }
    }
    return this.getLocalServerUrl();
  }

  /** The URL to open on this computer: the LAN address only if the same server answers there. */
  async getVerifiedShareableWebUrl() {
    const localUrl = await this.ensureLocalServer();
    const shareableUrl = this.getShareableWebUrl();
    if (!shareableUrl || shareableUrl === localUrl || !this.localServerSecret) return localUrl;
    return (await proveLocalServer(shareableUrl, this.localServerSecret)) || localUrl;
  }

  getServerBindHost() {
    return this.desktopSettings.exposeLocalServerOnNetwork ? '0.0.0.0' : HOST;
  }

  async loadDesktopSettings() {
    try {
      const raw = await fs.readFile(this.settingsPath, 'utf8');
      const stored = JSON.parse(raw);
      this.desktopSettings = {
        keepLocalServerRunning: Boolean(stored.keepLocalServerRunning),
        exposeLocalServerOnNetwork: Boolean(stored.exposeLocalServerOnNetwork),
        themeMode: stored.themeMode === 'light' || stored.themeMode === 'dark' ? stored.themeMode : 'system',
      };
    } catch {
      this.desktopSettings = {
        keepLocalServerRunning: false,
        exposeLocalServerOnNetwork: false,
        themeMode: 'system',
      };
    }
  }

  async saveDesktopSettings(nextSettings = this.desktopSettings) {
    this.desktopSettings = {
      keepLocalServerRunning: Boolean(nextSettings.keepLocalServerRunning),
      exposeLocalServerOnNetwork: Boolean(nextSettings.exposeLocalServerOnNetwork),
      themeMode: nextSettings.themeMode === 'light' || nextSettings.themeMode === 'dark' ? nextSettings.themeMode : 'system',
    };
    await fs.mkdir(path.dirname(this.settingsPath), { recursive: true });
    await fs.writeFile(this.settingsPath, JSON.stringify(this.desktopSettings, null, 2), 'utf8');
    this.onChange?.();
  }

  async updateDesktopSetting(key, value) {
    if (!Object.prototype.hasOwnProperty.call(this.desktopSettings, key)) {
      throw new Error(`Unknown desktop setting: ${key}`);
    }

    const wasExposeSetting = key === 'exposeLocalServerOnNetwork';
    const wasLocalRunning = Boolean(this.localServerUrl);
    const nextValue = key === 'themeMode' ? value : Boolean(value);
    await this.saveDesktopSettings({ ...this.desktopSettings, [key]: nextValue });

    return {
      desktopSettings: this.desktopSettings,
      requiresRestartNotice: wasExposeSetting && wasLocalRunning,
    };
  }

  /** Resolves the local server entry, installing the matching runtime if needed. */
  async resolveServerEntry() {
    if (process.env.ELECTRON_SERVER_ENTRY) {
      return process.env.ELECTRON_SERVER_ENTRY;
    }

    const bundledEntry = path.join(this.appRoot, 'dist-server', 'server', 'index.js');
    if (process.env.CLOUDCLI_USE_INSTALLED_SERVER !== '1' && await pathExists(bundledEntry)) {
      return bundledEntry;
    }

    if (!this.appVersion) {
      throw new Error('Cannot install local server: app version is unknown.');
    }
    const bundleConfig = await readServerBundleConfig(this.appRoot);
    const installer = new ServerInstaller({
      version: this.appVersion,
      bundleReleaseTag: bundleConfig.releaseTag,
      bundleDigests: bundleConfig.bundleDigests,
      onLog: (line) => this.appendStartupLog(line),
    });
    return installer.ensureInstalled();
  }

  startBundledServer(port, serverEntry) {
    const bindHost = this.getServerBindHost();
    const runtime = getNodeRuntime(this.isPackaged);
    const serverCwd = getServerCwd(this.appRoot, serverEntry);

    const command = `${runtime.command} ${serverEntry}`;
    this.appendStartupLog(`$ ${command}`);
    this.appendStartupLog(`runtime: ${runtime.label}`);
    this.appendStartupLog(`cwd: ${serverCwd}`);
    this.appendStartupLog(`HOST=${bindHost} SERVER_PORT=${port}`);

    const child = spawn(runtime.command, [serverEntry], {
      cwd: serverCwd,
      detached: true,
      env: {
        ...process.env,
        ...runtime.env,
        HOST: bindHost,
        SERVER_PORT: String(port),
        PATH: getDesktopPath(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.ownedServerProcess = child;

    child.once('error', (error) => {
      this.appendStartupLog(`failed to start process: ${error.message}`);
      this.handleOwnedServerGone(child);
    });

    child.stdout?.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        this.appendStartupLog(line);
      }
    });

    child.stderr?.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        this.appendStartupLog(`stderr: ${line}`);
      }
    });

    child.once('exit', (code, signal) => {
      this.appendStartupLog(`process exited with code ${code ?? 'null'} and signal ${signal ?? 'null'}`);
      if (this.ownedServerProcess === child) {
        console.error(`CloudCLI desktop server exited with code ${code ?? 'null'} and signal ${signal ?? 'null'}`);
      }
      this.handleOwnedServerGone(child);
    });
  }

  /** Another program can take the port as soon as the server is gone. */
  handleOwnedServerGone(child) {
    if (this.ownedServerProcess !== child) return;
    this.ownedServerProcess = null;
    this.forgetServer();
  }

  forgetServer() {
    const hadServer = Boolean(this.localServerUrl);
    this.localServerUrl = null;
    this.localServerPort = null;
    this.localServerSecret = null;
    if (hadServer) {
      this.onServerLost?.();
      this.onChange?.();
    }
  }

  rememberServer(url, secret) {
    this.localServerUrl = url;
    this.localServerPort = getPortFromUrl(url);
    this.localServerSecret = secret;
    return url;
  }

  async resolveLocalServerUrl() {
    const devUrl = process.env.ELECTRON_DEV_URL;
    const forceOwnServer = process.env.ELECTRON_FORCE_OWN_SERVER === '1';

    if (devUrl) {
      // The page comes from the development server the caller named.
      const backendUrl = `http://${HOST}:${DEFAULT_PORT}`;
      if (!await waitFor(() => looksLikeLocalServer(backendUrl), SERVER_START_TIMEOUT_MS)) {
        throw new Error(`Development backend did not become ready at ${backendUrl}`);
      }
      this.rememberServer(devUrl, null);
      this.localServerPort = DEFAULT_PORT;
      return devUrl;
    }

    if (!forceOwnServer) {
      const marker = await readServerMarker(this.markerPath);
      for (const candidateUrl of getExistingServerCandidateUrls(marker)) {
        const provenUrl = await proveLocalServer(candidateUrl, marker?.secret);
        if (provenUrl) {
          this.appendStartupLog(`Using existing Local CloudCLI at ${provenUrl}`);
          return this.rememberServer(provenUrl, marker.secret);
        }
        if (await looksLikeLocalServer(candidateUrl)) {
          this.appendStartupLog(`Not using the server at ${candidateUrl}: it could not prove that this user started it.`);
        }
      }
    }

    const serverEntry = await this.resolveServerEntry();

    const port = await chooseServerPort(this.getServerBindHost());
    const serverUrl = `http://${HOST}:${port}`;
    this.startBundledServer(port, serverEntry);

    // Another program can win the port between the check and the server's own
    // bind, so the wait asks for the same proof.
    let secret = null;
    const provenUrl = await waitFor(async () => {
      secret = (await readServerMarker(this.markerPath))?.secret ?? null;
      return proveLocalServer(serverUrl, secret);
    }, SERVER_START_TIMEOUT_MS, () => !this.ownedServerProcess);

    if (!provenUrl || !this.ownedServerProcess) {
      const recentLogs = this.getStartupLogs().slice(-20).join('\n');
      await this.shutdownOwnedServer();
      this.localServerPort = null;
      throw new Error([
        `Bundled backend did not become ready at ${serverUrl}.`,
        recentLogs ? `Recent startup output:\n${recentLogs}` : 'No startup output was captured.',
      ].join('\n\n'));
    }

    this.appendStartupLog(`Local CloudCLI ready at ${provenUrl}`);
    return this.rememberServer(provenUrl, secret);
  }

  /** Whether the server in use is still the one that was proven. */
  async isCurrentServerProven() {
    if (!this.localServerUrl) return false;
    if (process.env.ELECTRON_DEV_URL) return true;

    const { localServerUrl: url, localServerSecret: secret } = this;
    const provenUrl = await waitFor(
      () => proveLocalServer(url, secret),
      SERVER_RECHECK_TIMEOUT_MS,
      () => this.localServerUrl !== url,
    );
    return provenUrl === url && this.localServerUrl === url;
  }

  async ensureProvenServer() {
    if (await this.isCurrentServerProven()) return this.localServerUrl;
    if (this.localServerUrl && this.ownedServerProcess) {
      // It is still running and may hold work in progress, so it is not replaced.
      throw new Error('Local CloudCLI is not responding. Try again in a moment, or quit and reopen the app.');
    }
    this.forgetServer();
    return this.resolveLocalServerUrl();
  }

  /**
   * Returns the URL of a server that has just proven itself, starting one if
   * needed. Callers load or hand out the URL right away and do not keep it.
   */
  async ensureLocalServer() {
    this.pendingResolution ??= this.ensureProvenServer().finally(() => {
      this.pendingResolution = null;
    });
    return this.pendingResolution;
  }

  async getResolvedTarget() {
    return {
      kind: 'local',
      name: 'Local CloudCLI',
      url: await this.ensureLocalServer(),
    };
  }

  hasOwnedServer() {
    return Boolean(this.ownedServerProcess);
  }

  detachOwnedServer() {
    if (!this.ownedServerProcess) return;
    this.ownedServerProcess.unref();
    this.ownedServerProcess = null;
  }

  async shutdownOwnedServer() {
    if (!this.ownedServerProcess) return;

    const child = this.ownedServerProcess;
    this.ownedServerProcess = null;
    this.forgetServer();
    child.kill('SIGTERM');

    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 3000);
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
}
