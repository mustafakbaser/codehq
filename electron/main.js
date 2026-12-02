import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CloudController, isAccountChangedError } from './cloud.js';
import { CloudConnectRequests } from './cloudConnect.js';
import { DesktopWindowManager } from './desktopWindow.js';
import { DesktopNotificationsController } from './desktopNotifications.js';
import { LocalServerController } from './localServer.js';
import { buildSshCommand, getIdeSshTarget, getProjectFolder } from './sshTarget.js';
import { TabsController } from './tabs.js';
import {
  getAllowedExternalUrl,
  getHttpOrigin,
  isCookieOfHost,
  isLauncherFrame,
  isLoopbackHostname,
  isPageFrame,
} from './urlPolicy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const APP_NAME = 'CloudCLI';
const APP_USER_MODEL_ID = 'ai.cloudcli.desktop';
const CALLBACK_PROTOCOL = 'cloudcli';
const CALLBACK_URL = `${CALLBACK_PROTOCOL}://auth/callback`;
const CLOUDCLI_CONTROL_PLANE_URL = process.env.CLOUDCLI_CONTROL_PLANE_URL || 'https://cloudcli.ai';
const REMOTE_START_TIMEOUT_MS = 30000;
// Environments get a browser session of their own, so logging out can empty it
// without signing the user out of the local server.
const REMOTE_SESSION_PARTITION = 'persist:cloudcli-environments';

const tabs = new TabsController();
const connectRequests = new CloudConnectRequests({ callbackUrl: CALLBACK_URL });

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

let activeTarget = { kind: 'launcher', name: APP_NAME, url: null };
let desktopWindow = null;
let localServer = null;
let cloud = null;
let desktopNotifications = null;
let isQuitting = false;
let isRefreshingCloud = false;
let isConfirmingConnect = false;
let notificationConsent = null;
let copiedPassword = null;

function getAppRoot() {
  return app.isPackaged ? app.getAppPath() : path.resolve(__dirname, '..');
}

function getLauncherPath() {
  return path.join(__dirname, 'launcher', 'index.html');
}

function getPreloadPath() {
  return path.join(__dirname, 'preload.cjs');
}

function getWindowIconPath() {
  if (process.platform === 'darwin') {
    return path.join(getAppRoot(), 'electron', 'assets', 'logo-macos.png');
  }
  return path.join(getAppRoot(), 'public', 'logo-512.png');
}

function getStorePath() {
  return path.join(app.getPath('userData'), 'cloud-account.json');
}

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'desktop-settings.json');
}

function getDesktopNotificationsSettingsPath() {
  return path.join(app.getPath('userData'), 'desktop-notifications-settings.json');
}

function getRunningEnvironmentUrls() {
  return cloud.getEnvironments()
    .filter((environment) => environment.status === 'running')
    .map((environment) => cloud.getEnvironmentUrl(environment))
    .filter(Boolean);
}

function getDisplayTargetName() {
  return activeTarget?.name || APP_NAME;
}

function getCloudState() {
  return {
    account: cloud.getAccount(),
    environments: cloud.getEnvironments(),
    controlPlaneUrl: CLOUDCLI_CONTROL_PLANE_URL,
  };
}

function getLocalState() {
  return {
    desktopSettings: localServer.getSettings(),
    localServerRunning: Boolean(localServer.getLocalServerUrl()),
    localWebUrl: localServer.getLocalServerUrl(),
    shareableWebUrl: localServer.getShareableWebUrl(),
  };
}

function serializeEnvironment(environment) {
  return {
    id: environment.id,
    name: environment.name,
    subdomain: environment.subdomain,
    access_url: cloud.getEnvironmentUrl(environment),
    status: environment.status,
    created_at: environment.created_at,
    github_url: environment.github_url || null,
    region: environment.region || null,
    agent: environment.agent || null,
  };
}

function getDesktopState() {
  const cloudAccount = cloud.getAccount();
  const localState = getLocalState();
  const authState = cloud.getAuthState();
  return {
    account: {
      connected: authState === 'connected',
      email: cloudAccount?.email || null,
      authState,
      requiresReconnect: authState === 'expired',
    },
    activeTarget,
    desktopSettings: localState.desktopSettings,
    localWebUrl: localState.localWebUrl,
    shareableWebUrl: localState.shareableWebUrl,
    localServerRunning: localState.localServerRunning,
    localStartupLogs: localServer.getStartupLogs(),
    cloudLoading: isRefreshingCloud,
    tabs: tabs.getSerializableTabs(),
    activeTabId: tabs.activeTabId,
    environments: cloud.getEnvironments().map(serializeEnvironment),
    desktopNotifications: desktopNotifications?.getState() || { enabled: false, supported: false, connectedCount: 0, targetCount: 0 },
  };
}

/** Opens an address this app chose. */
async function openExternalUrl(url) {
  const allowedUrl = getAllowedExternalUrl(url);
  if (!allowedUrl) {
    throw new Error('This type of address cannot be opened.');
  }
  await shell.openExternal(allowedUrl);
}

/**
 * Opens an address a page asked for. Anything but a web or mail link is dropped
 * without a dialog, so a page cannot use this to interrupt the user.
 */
function openPageUrl(url) {
  void openExternalUrl(url).catch((error) => {
    console.warn('[Links] Did not open a link from a page:', error?.message || error);
  });
}

async function showError(title, error) {
  // Work for an account that is no longer connected ends quietly.
  if (isAccountChangedError(error)) return;
  const message = error instanceof Error ? error.message : String(error);
  console.error(`${title}: ${message}`);
  await dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
    type: 'error',
    title,
    message: title,
    detail: message,
  });
}

function isExpectedNavigationAbort(error) {
  const message = error instanceof Error ? error.message : String(error);
  return error?.code === 'ERR_ABORTED' || message.includes('ERR_ABORTED') || message.includes('(-3)');
}

function syncDesktopState() {
  if (!desktopWindow) return;
  desktopWindow.buildAppMenu();
  desktopWindow.emitDesktopState();
  if (!isQuitting && activeTarget?.kind === 'local' && !localServer?.getLocalServerUrl()) {
    void desktopWindow.showLocalStartupTarget(localServer.getPendingTarget(), localServer.getStartupLogs())
      .catch((error) => {
        if (isExpectedNavigationAbort(error)) return;
        void showError('Could not update local startup log', error);
      });
  }
}

/**
 * A page of a server that is gone keeps sending its token to that address, where
 * anybody may listen now. The active tab is replaced by the startup view.
 */
function handleLocalServerLost() {
  if (!isQuitting && activeTarget?.kind !== 'local') {
    desktopWindow?.destroyTabView('local');
  }
}

function getRemoteSession() {
  return session.fromPartition(REMOTE_SESSION_PARTITION);
}

function setActiveTarget(target) {
  activeTarget = target;
}

function getEnvironmentTarget(environment) {
  return {
    kind: 'remote',
    id: environment.id,
    name: environment.name || environment.subdomain,
    url: cloud.getEnvironmentUrl(environment),
  };
}

async function getEnvironmentLaunchOptions(environment) {
  const launch = await cloud.getEnvironmentLaunch(environment);
  return { loadUrl: launch.url, launchOrigins: launch.origins };
}

async function hasCloudWebSession() {
  const { hostname } = new URL(CLOUDCLI_CONTROL_PLANE_URL);
  const cookies = await getRemoteSession().cookies.get({});
  return cookies.some((cookie) => isCookieOfHost(cookie.domain, hostname)
    && /-auth-token(?:\.\d+)?$/.test(cookie.name)
    && Boolean(cookie.value));
}

/** Cookies from before environments had a session of their own. */
async function removeSharedCloudCookies() {
  const { hostname } = new URL(CLOUDCLI_CONTROL_PLANE_URL);
  if (isLoopbackHostname(hostname)) return;
  const { cookies } = session.defaultSession;
  for (const cookie of await cookies.get({})) {
    if (!isCookieOfHost(cookie.domain, hostname)) continue;
    await cookies.remove(`https://${cookie.domain.replace(/^\./, '')}${cookie.path || '/'}`, cookie.name);
  }
}

function isCloudAuthRedirect(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const controlPlane = new URL(CLOUDCLI_CONTROL_PLANE_URL);
    return parsed.origin === controlPlane.origin
      && (parsed.pathname === '/login' || parsed.pathname.startsWith('/auth/'));
  } catch {
    return false;
  }
}

function getDiagnosticsText() {
  const cloudAccount = cloud.getAccount();
  const localState = getLocalState();
  return JSON.stringify({
    app: APP_NAME,
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    appPath: getAppRoot(),
    userDataPath: app.getPath('userData'),
    activeTarget,
    localServerUrl: localState.localWebUrl,
    localServerPort: localServer.localServerPort,
    localWebUrl: localState.localWebUrl,
    shareableWebUrl: localState.shareableWebUrl,
    desktopSettings: localState.desktopSettings,
    cloudConnected: Boolean(cloudAccount?.apiKey),
    cloudEmail: cloudAccount?.email || null,
    cloudEnvironmentCount: cloud.getEnvironments().length,
    cloudRunningEnvironmentCount: getRunningEnvironmentUrls().length,
    cloudAuthState: cloud.getAuthState(),
    cloudAccountPath: getStorePath(),
    controlPlaneUrl: CLOUDCLI_CONTROL_PLANE_URL,
  }, null, 2);
}

async function copyDiagnostics() {
  clipboard.writeText(getDiagnosticsText());
  await dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
    type: 'info',
    title: 'Diagnostics copied',
    message: 'CloudCLI desktop diagnostics were copied to the clipboard.',
  });
}

async function refreshCloudEnvironments({ showErrors = false } = {}) {
  isRefreshingCloud = true;
  syncDesktopState();
  try {
    return await cloud.refreshCloudEnvironments();
  } catch (error) {
    if (isAccountChangedError(error)) return cloud.getEnvironments();
    const authState = cloud.getAuthState();
    if (authState === 'expired') {
      const expiredError = new Error('Your CloudCLI session expired. Reconnect your account.');
      if (showErrors) {
        await showError('CloudCLI login required', expiredError);
        return [];
      }
      throw expiredError;
    }
    if (showErrors) {
      await showError('Could not load CloudCLI environments', error);
      return [];
    }
    throw error;
  } finally {
    isRefreshingCloud = false;
    void desktopNotifications?.sync().catch((error) => console.error('[DesktopNotifications] sync failed:', error?.message || error));
    syncDesktopState();
  }
}

async function connectCloudAccount() {
  const connectUrl = cloud.buildConnectUrl(connectRequests.begin());
  try {
    await openExternalUrl(connectUrl);
  } catch (error) {
    connectRequests.cancel();
    throw error;
  }
}

/** Asks about a callback that cannot be matched to the request. True only for an explicit yes. */
async function confirmUnmatchedAccount(account) {
  if (isConfirmingConnect) return false;
  isConfirmingConnect = true;
  try {
    const { response } = await dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
      type: 'warning',
      buttons: ['Cancel', 'Connect'],
      defaultId: 0,
      cancelId: 0,
      title: 'Connect this account?',
      message: `Connect CloudCLI to ${account.email || 'an account without a name'}?`,
      detail: 'The link that opened the app does not carry the code this app sent, so any web page could have opened it. '
        + 'The account name above comes from the link. Continue only if you just signed in to this account in your browser.',
    });
    return response === 1;
  } finally {
    isConfirmingConnect = false;
  }
}

async function handleDeepLink(url) {
  const callback = connectRequests.evaluate(url);
  if (callback.outcome === 'ignored') return;

  try {
    if (callback.outcome === 'refused') throw new Error(callback.reason);
    if (callback.outcome === 'unconfirmed') {
      if (!await confirmUnmatchedAccount(callback.account)) return;
      if (!connectRequests.confirm(callback.request)) {
        throw new Error('The connection was already completed or has expired.');
      }
    }

    // Nothing that belongs to the previous account may meet the new key. The
    // device id stays, because the connect page was opened with it.
    const deviceId = cloud.getAccount()?.deviceId;
    await cloud.clearCloudAccount();
    await tearDownCloudAccount();
    await cloud.saveCloudAccount({ deviceId, ...callback.account });
  } catch (error) {
    await showError('CloudCLI account connection failed', error);
    return;
  }

  await refreshCloudEnvironments({ showErrors: true });

  dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
    type: 'info',
    title: 'CloudCLI account connected',
    message: cloud.getAccount()?.email ? `Connected as ${cloud.getAccount().email}.` : 'CloudCLI account connected.',
  }).catch(() => {});
}

async function copyLocalWebUrl() {
  await localServer.ensureLocalServer();
  const shareableUrl = localServer.getShareableWebUrl();
  const localUrl = localServer.getLocalServerUrl();

  if (!shareableUrl) {
    throw new Error('Local CloudCLI URL is not available yet.');
  }

  clipboard.writeText(shareableUrl);
  const isLanUrl = shareableUrl !== localUrl;
  await dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
    type: 'info',
    title: 'Web URL copied',
    message: isLanUrl ? 'LAN web URL copied.' : 'Local web URL copied.',
    detail: isLanUrl
      ? `${shareableUrl}\n\nUse this URL from another device on the same network.`
      : `${shareableUrl}\n\nThis URL works on this computer. Enable LAN access before starting Local CloudCLI to copy a phone-accessible URL.`,
  });

  return getDesktopState();
}

async function openLocalWebUi() {
  await openExternalUrl(await localServer.getVerifiedShareableWebUrl());
  return getDesktopState();
}

async function updateDesktopSetting(key, value) {
  const result = await localServer.updateDesktopSetting(key, value);
  syncDesktopState();

  if (result.requiresRestartNotice) {
    await dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
      type: 'info',
      title: 'Restart local server to apply',
      message: 'LAN access changes apply the next time the local server starts.',
      detail: 'Quit CloudCLI and stop the local server, then open Local CloudCLI again.',
    });
  }

  return getDesktopState();
}

async function showEnvironmentPicker() {
  let environments = cloud.getEnvironments();
  let refreshError = null;

  if (cloud.getAccount()?.apiKey) {
    try {
      environments = await refreshCloudEnvironments({ showErrors: false });
    } catch (error) {
      refreshError = error;
      console.warn('[Cloud] Could not refresh environments before showing picker:', error?.message || error);
    }
  }

  const choices = ['Local CloudCLI', ...environments.map((environment) => {
    const status = environment.status === 'running' ? '' : ` (${environment.status})`;
    return `${environment.name || environment.subdomain}${status}`;
  })];

  const response = await dialog.showMessageBox(desktopWindow?.getMainWindow(), {
    type: 'question',
    buttons: [...choices, 'Cancel'],
    defaultId: 0,
    cancelId: choices.length,
    title: 'Switch CloudCLI Environment',
    message: 'Choose where this desktop window should connect.',
    detail: refreshError ? `Cloud environments could not be refreshed. Showing cached environments.\n\n${refreshError.message || refreshError}` : undefined,
  });

  if (response.response === choices.length) return getDesktopState();
  if (response.response === 0) return openLocalInDesktop();
  return openEnvironmentInDesktop(environments[response.response - 1]);
}

async function startEnvironment(environment) {
  await cloud.startEnvironmentAndWait(environment, REMOTE_START_TIMEOUT_MS);
  await refreshCloudEnvironments({ showErrors: true });
  return getDesktopState();
}

async function stopEnvironment(environment) {
  await cloud.stopEnvironment(environment);
  await refreshCloudEnvironments({ showErrors: true });
  return getDesktopState();
}

async function openEnvironmentInBrowser(environment) {
  await openExternalUrl((await cloud.getEnvironmentLaunch(environment)).url);
  return getDesktopState();
}

async function getEnvironmentCredentials(environment) {
  const credentials = await cloud.getEnvironmentCredentials(environment);
  if (credentials.password) {
    clipboard.writeText(credentials.password);
    copiedPassword = credentials.password;
  }
  return credentials;
}

/** Takes an environment password back off the clipboard, unless something else was copied since. */
function clearCopiedPassword() {
  if (copiedPassword && clipboard.readText() === copiedPassword) {
    clipboard.clear();
  }
  copiedPassword = null;
}

async function openEnvironmentInIde(environment, ide) {
  const credentials = await getEnvironmentCredentials(environment);
  const scheme = ide === 'cursor' ? 'cursor' : 'vscode';
  const remoteUri = `${scheme}://vscode-remote/ssh-remote+${getIdeSshTarget(credentials)}/workspace/${getProjectFolder(environment)}?windowId=_blank`;
  await shell.openExternal(remoteUri);
  return getDesktopState();
}

async function openEnvironmentInSsh(environment) {
  const credentials = await getEnvironmentCredentials(environment);
  const sshCommand = buildSshCommand(credentials, environment);

  if (process.platform === 'darwin') {
    const escaped = sshCommand.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    spawn('/usr/bin/osascript', ['-e', `tell application "Terminal" to do script "${escaped}"`], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } else {
    clipboard.writeText(sshCommand);
    await dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
      type: 'info',
      title: 'SSH command copied',
      message: 'The SSH command was copied to the clipboard.',
      detail: sshCommand,
    });
  }

  return getDesktopState();
}

async function copyEnvironmentMobileUrl(environment) {
  const url = cloud.getEnvironmentUrl(environment);
  clipboard.writeText(url);
  await dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
    type: 'info',
    title: 'Environment URL copied',
    message: 'Use this URL from your mobile browser.',
    detail: url,
  });
  return getDesktopState();
}

async function openCloudDashboard() {
  await openExternalUrl(CLOUDCLI_CONTROL_PLANE_URL);
  return getDesktopState();
}

function getActiveRemoteEnvironment() {
  if (activeTarget?.kind !== 'remote') return null;
  return cloud.findEnvironment(activeTarget.id);
}

async function runActiveEnvironmentAction(action) {
  const environment = getActiveRemoteEnvironment();
  if (!environment) {
    throw new Error('Open a cloud environment first.');
  }

  switch (action) {
    case 'web':
      return openEnvironmentInBrowser(environment);
    case 'vscode':
      return openEnvironmentInIde(environment, 'vscode');
    case 'cursor':
      return openEnvironmentInIde(environment, 'cursor');
    case 'ssh':
      return openEnvironmentInSsh(environment);
    case 'mobile':
      return copyEnvironmentMobileUrl(environment);
    default:
      throw new Error(`Unknown environment action: ${action}`);
  }
}

async function openLocalInDesktop() {
  const pendingTarget = localServer.getPendingTarget();
  tabs.upsertTarget(pendingTarget);
  setActiveTarget(pendingTarget);
  if (!localServer.getLocalServerUrl()) {
    await desktopWindow.showLocalStartupTarget(pendingTarget, localServer.getStartupLogs());
  }
  desktopWindow.emitDesktopState();

  const target = await localServer.getResolvedTarget();
  // Starting takes a while, and another tab may have been opened since.
  if (activeTarget?.kind === 'local') await desktopWindow.showTarget(target);
  return getDesktopState();
}

async function openEnvironmentInDesktop(environment) {
  if (!cloud.findEnvironment(environment.id)) {
    throw new Error('Environment not found. Refresh and try again.');
  }
  // Every step below waits for something. If the account changes meanwhile, the
  // environment belongs to somebody else and must not be shown.
  const account = cloud.getAccount();
  const tabId = tabs.getTabIdForTarget(getEnvironmentTarget(environment));
  try {
    await openAccountEnvironment(environment, () => cloud.getAccount() === account);
  } catch (error) {
    if (cloud.getAccount() === account) throw error;
  }
  if (cloud.getAccount() !== account && !tabs.getTab(tabId)) {
    desktopWindow.destroyTabView(tabId);
  }
  return getDesktopState();
}

async function openAccountEnvironment(environment, isCurrent) {
  const pendingTarget = getEnvironmentTarget(environment);
  const tabId = tabs.getTabIdForTarget(pendingTarget);
  const hadTab = Boolean(tabs.getTab(tabId));
  const previousTabId = tabs.activeTabId;

  if (!hadTab) {
    tabs.upsertTarget(pendingTarget);
    await desktopWindow.showTabPlaceholder(
      pendingTarget,
      `${environment.status === 'running' ? 'Opening' : 'Starting'} ${pendingTarget.name}...`,
    );
    if (!isCurrent()) return;
    desktopWindow.emitDesktopState();
  }

  let nextEnvironment = environment;

  if (environment.status !== 'running') {
    const response = await dialog.showMessageBox(desktopWindow?.getMainWindow(), {
      type: 'question',
      buttons: ['Start Environment', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
      title: 'Start environment?',
      message: `${pendingTarget.name} is ${environment.status}.`,
      detail: 'CloudCLI can start it before opening the remote app.',
    });
    if (!isCurrent()) return;

    if (response.response !== 0) {
      if (!hadTab) {
        tabs.remove(tabId);
        desktopWindow.destroyTabView(tabId);
        if (previousTabId && previousTabId !== tabId) {
          await desktopWindow.switchDesktopTab(previousTabId);
        } else {
          await desktopWindow.showLauncher();
        }
      }
      return;
    }

    if (hadTab) {
      await desktopWindow.showTabPlaceholder(pendingTarget, `Starting ${pendingTarget.name}...`);
      if (!isCurrent()) return;
      tabs.upsertTarget(pendingTarget);
      desktopWindow.emitDesktopState();
    }

    nextEnvironment = await cloud.startEnvironmentAndWait(environment, REMOTE_START_TIMEOUT_MS);
    if (!isCurrent()) return;
  }

  const target = getEnvironmentTarget(nextEnvironment);
  const launchOptions = await hasCloudWebSession() ? {} : await getEnvironmentLaunchOptions(nextEnvironment);
  if (!isCurrent()) return;

  const finalUrl = await desktopWindow.showTarget(target, launchOptions);
  if (!isCurrent()) return;
  if (!launchOptions.loadUrl && isCloudAuthRedirect(finalUrl)) {
    const bootstrapOptions = await getEnvironmentLaunchOptions(nextEnvironment);
    if (!isCurrent()) return;
    await desktopWindow.showTarget(target, { ...bootstrapOptions, forceLoad: true });
  }
}

function findEnvironmentByUrl(environmentUrl) {
  const targetOrigin = (() => {
    try {
      return new URL(environmentUrl).origin;
    } catch {
      return null;
    }
  })();
  if (!targetOrigin) return null;

  return cloud.getEnvironments().find((environment) => {
    try {
      return new URL(cloud.getEnvironmentUrl(environment)).origin === targetOrigin;
    } catch {
      return false;
    }
  }) || null;
}

async function openNotificationTarget({ environmentUrl, sessionId = null }) {
  const window = desktopWindow?.getMainWindow();
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  // A notification can outlive the account it was shown for.
  const environment = findEnvironmentByUrl(environmentUrl);
  if (!environment) return getDesktopState();
  const account = cloud.getAccount();
  await openEnvironmentInDesktop(environment);
  if (cloud.getAccount() !== account || activeTarget?.id !== environment.id) return getDesktopState();

  const targetUrl = new URL(sessionId ? `/session/${encodeURIComponent(sessionId)}` : '/', environmentUrl).toString();
  await desktopWindow.navigateActiveView(targetUrl);
  return getDesktopState();
}

async function getEnvironmentAuthToken(environmentUrl) {
  return (await desktopWindow?.readAuthTokenForTarget(environmentUrl)) || null;
}

/**
 * Ends everything that was opened for the cloud account: notification sockets,
 * environment tabs, their browser session and a copied password.
 */
async function tearDownCloudAccount() {
  desktopNotifications?.stop();
  clearCopiedPassword();
  desktopWindow?.resetPermissions();
  for (const tab of tabs.removeByKind('remote')) {
    desktopWindow?.destroyTabView(tab.id);
  }
  if (activeTarget?.kind === 'remote') {
    await desktopWindow?.showLauncher();
  } else {
    syncDesktopState();
  }
  await clearRemoteWebSession();
}

async function clearRemoteWebSession() {
  const remoteSession = getRemoteSession();
  await remoteSession.clearStorageData();
  await remoteSession.clearCache();
  await remoteSession.clearAuthCache();
}

async function clearCloudAccount() {
  connectRequests.cancel();
  await cloud.clearCloudAccount();
  await tearDownCloudAccount();
  return getDesktopState();
}

function warnAboutInsecureStorage() {
  void dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
    type: 'warning',
    title: 'Account key is not encrypted',
    message: 'This system offers no secure storage for the account key.',
    detail: `It was saved unencrypted in ${getStorePath()}, readable by your user only. Log out to remove it.`,
  }).catch(() => {});
}

function getRemoteEnvironmentMenuItems() {
  const cloudAccount = cloud.getAccount();
  const environments = cloud.getEnvironments();

  if (!cloudAccount?.apiKey) {
    return [{ label: 'Connect CloudCLI Account...', click: () => void connectCloudAccount()
      .catch((error) => showError('Could not connect CloudCLI account', error)) }];
  }

  if (!environments.length) {
    return [{ label: 'No environments found', enabled: false }];
  }

  return environments.map((environment) => ({
    label: `${environment.name || environment.subdomain}${environment.status === 'running' ? '' : ` (${environment.status})`}`,
    click: () => void openEnvironmentInDesktop(environment)
      .catch((error) => showError('Could not open environment', error)),
  }));
}

function registerProtocolHandler() {
  const appEntry = path.join(getAppRoot(), 'electron', 'main.js');
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(CALLBACK_PROTOCOL, process.execPath, [appEntry]);
  } else {
    app.setAsDefaultProtocolClient(CALLBACK_PROTOCOL);
  }
}

function isLauncherSender(event) {
  return Boolean(desktopWindow?.isLauncherContents(event.sender))
    && isLauncherFrame(event.senderFrame, getLauncherPath());
}

function isTargetPageSender(event) {
  const target = desktopWindow?.getTabTarget(event.sender);
  return Boolean(target) && isPageFrame(event.senderFrame, [target.origin]);
}

/** A channel for the launcher document, which controls the whole app. */
function handleLauncher(channel, handler) {
  ipcMain.handle(`cloudcli-desktop:${channel}`, async (event, ...args) => {
    if (!isLauncherSender(event)) throw new Error('This page cannot use this function.');
    return handler(...args);
  });
}

/** A channel that a page shown in a tab may use as well. */
function handlePage(channel, handler) {
  ipcMain.handle(`cloudcli-desktop:${channel}`, async (event, ...args) => {
    const fromPage = isTargetPageSender(event);
    if (!fromPage && !isLauncherSender(event)) throw new Error('This page cannot use this function.');
    return handler({ fromPage }, ...args);
  });
}

function getNotificationState() {
  return { desktopNotifications: desktopNotifications.getPageState() };
}

/** A page can ask for notifications; the user turns them on. */
async function confirmNotifications() {
  notificationConsent ??= dialog.showMessageBox(desktopWindow?.getMainWindow() || undefined, {
    type: 'question',
    buttons: ['Turn On', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: 'Desktop notifications',
    message: 'Show notifications from your running cloud environments on this computer?',
  }).finally(() => {
    notificationConsent = null;
  });
  return (await notificationConsent).response === 0;
}

async function updateDesktopNotifications({ fromPage }, settings) {
  const enabled = settings?.enabled === true;
  const needsConsent = fromPage && enabled && !desktopNotifications.getPageState().enabled;
  if (!needsConsent || await confirmNotifications()) {
    await desktopNotifications.saveSettings({ enabled });
  }
  return getNotificationState();
}

function registerIpcHandlers() {
  handleLauncher('connect-cloud', async () => {
    await connectCloudAccount();
    return getDesktopState();
  });
  handleLauncher('copy-diagnostics', async () => {
    await copyDiagnostics();
    return getDesktopState();
  });

  handleLauncher('copy-local-web-url', () => copyLocalWebUrl());
  handleLauncher('get-state', () => getDesktopState());
  handleLauncher('open-cloud-dashboard', () => openCloudDashboard());
  handleLauncher('run-active-environment-action', (action) => runActiveEnvironmentAction(action));
  handleLauncher('open-environment', (environmentId) => {
    const environment = cloud.findEnvironment(environmentId);
    if (!environment) {
      throw new Error('Environment not found. Refresh and try again.');
    }
    return openEnvironmentInDesktop(environment);
  });
  handleLauncher('open-local', () => openLocalInDesktop());
  handleLauncher('open-local-web-ui', () => openLocalWebUi());
  handleLauncher('refresh-environments', async () => {
    await refreshCloudEnvironments({ showErrors: true });
    return getDesktopState();
  });
  handleLauncher('disconnect-cloud', () => clearCloudAccount());
  handleLauncher('reload-active-tab', () => desktopWindow.reloadActiveTab());
  handleLauncher('show-environment-picker', () => showEnvironmentPicker());
  handleLauncher('show-launcher', async () => {
    await desktopWindow.showLauncher();
    return getDesktopState();
  });
  handleLauncher('show-desktop-settings', () => desktopWindow.showDesktopSettings());
  handleLauncher('show-local-settings', () => desktopWindow.showLocalSettings());
  handleLauncher('close-settings-window', () => {
    desktopWindow.closeSettingsWindow();
    return getDesktopState();
  });
  handleLauncher('show-active-environment-actions-menu', () => desktopWindow.showActiveEnvironmentActionsMenu());
  handleLauncher('show-environment-actions-menu', (environmentId) => desktopWindow.showEnvironmentActionsMenu(environmentId));
  handleLauncher('switch-tab', (tabId) => desktopWindow.switchDesktopTab(tabId));
  handleLauncher('close-tab', (tabId) => desktopWindow.closeDesktopTab(tabId));
  handleLauncher('update-setting', (key, value) => updateDesktopSetting(key, value));

  handlePage('get-notification-state', () => getNotificationState());
  handlePage('update-desktop-notifications', updateDesktopNotifications);
}

function registerAppEvents() {
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (app.isReady()) void handleDeepLink(url);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      if (desktopWindow) {
        void desktopWindow.createWindow();
      } else {
        void createDesktopWindow();
      }
      return;
    }

    const window = desktopWindow?.getMainWindow();
    if (window) {
      window.show();
      window.focus();
    }
  });

  app.on('before-quit', () => {
    desktopNotifications?.stop();
    clearCopiedPassword();
  });

  app.on('before-quit', (event) => {
    if (isQuitting || !localServer?.hasOwnedServer()) return;
    if (localServer.getSettings().keepLocalServerRunning) {
      localServer.detachOwnedServer();
      return;
    }

    event.preventDefault();
    isQuitting = true;
    void localServer.shutdownOwnedServer().finally(() => app.quit());
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

async function createDesktopWindow() {
  desktopWindow = new DesktopWindowManager({
    appName: APP_NAME,
    getWindowIconPath,
    getLauncherPath,
    getPreloadPath,
    getSessions: () => [session.defaultSession, getRemoteSession()],
    getSessionPartition: (kind) => (kind === 'remote' ? REMOTE_SESSION_PARTITION : undefined),
    // An environment without a web session sends the user to the control plane.
    getNavigationOrigins: (kind) => (kind === 'remote' ? [getHttpOrigin(CLOUDCLI_CONTROL_PLANE_URL)] : []),
    openPageUrl,
    getDesktopState,
    getDisplayTargetName,
    getRemoteEnvironmentMenuItems,
    getCloudState,
    getLocalState,
    tabs,
    actions: {
      copyDiagnostics,
      copyText: (text) => clipboard.writeText(text),
      clearCloudAccount,
      connectCloudAccount,
      getActiveTarget: () => activeTarget,
      getEnvironmentUrl: (environment) => cloud.getEnvironmentUrl(environment),
      getLocalTarget: () => localServer.getResolvedTarget(),
      openEnvironmentInBrowser,
      openEnvironmentInDesktop,
      openEnvironmentInIde,
      openEnvironmentInSsh,
      openLocalInDesktop,
      openLocalWebUi,
      openCloudDashboard,
      refreshCloudEnvironments: () => refreshCloudEnvironments({ showErrors: true }),
      setActiveTarget,
      showEnvironmentPicker,
      showError,
      startEnvironment,
      stopEnvironment,
      updateDesktopSetting,
      copyLocalWebUrl,
      openNotificationTarget,
    },
  });

  desktopWindow.createTray();
  desktopWindow.configurePermissions();
  await desktopWindow.createWindow();
}

function registerSingleInstance() {
  const gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
    return false;
  }

  app.on('second-instance', (_event, argv) => {
    const deepLink = argv.find((arg) => arg.startsWith(`${CALLBACK_PROTOCOL}://`));
    if (deepLink) {
      void handleDeepLink(deepLink);
    }

    const window = desktopWindow?.getMainWindow();
    if (window) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  });

  return true;
}

async function bootstrap() {
  app.name = APP_NAME;
  app.setName(APP_NAME);
  process.title = APP_NAME;

  await app.whenReady();
  app.setName(APP_NAME);
  app.setAboutPanelOptions({
    applicationName: APP_NAME,
    applicationVersion: app.getVersion(),
    copyright: 'CloudCLI',
  });

  localServer = new LocalServerController({
    appRoot: getAppRoot(),
    settingsPath: getSettingsPath(),
    isPackaged: app.isPackaged,
    appVersion: app.getVersion(),
    onChange: syncDesktopState,
    onServerLost: handleLocalServerLost,
  });
  cloud = new CloudController({
    storePath: getStorePath(),
    controlPlaneUrl: CLOUDCLI_CONTROL_PLANE_URL,
    onChange: syncDesktopState,
    onAccountInvalidated: () => tearDownCloudAccount().catch((error) => {
      console.error('[Cloud] Could not clear the previous session:', error?.message || error);
    }),
    onInsecureStorage: warnAboutInsecureStorage,
  });
  desktopNotifications = new DesktopNotificationsController({
    settingsPath: getDesktopNotificationsSettingsPath(),
    appVersion: app.getVersion(),
    appName: APP_NAME,
    getDeviceId: () => cloud.getAccount()?.deviceId || '',
    getAccountEmail: () => cloud.getAccount()?.email || null,
    getRunningEnvironmentUrls,
    getAuthToken: getEnvironmentAuthToken,
    getIconPath: getWindowIconPath,
    openNotificationTarget,
    onChange: () => {
      syncDesktopState();
      desktopWindow?.emitNotificationState(desktopNotifications.getPageState());
    },
  });

  await localServer.loadDesktopSettings();
  await cloud.loadCloudAccount();
  await removeSharedCloudCookies().catch((error) => {
    console.warn('[Cloud] Could not remove old cookies:', error?.message || error);
  });
  // Also covers a logout that was interrupted.
  if (cloud.getAuthState() !== 'connected') await clearRemoteWebSession();
  await desktopNotifications.loadSettings();

  registerProtocolHandler();
  registerIpcHandlers();
  registerAppEvents();
  await createDesktopWindow();
  void refreshCloudEnvironments({ showErrors: false });
}

if (registerSingleInstance()) {
  bootstrap().catch(async (error) => {
    await showError('CloudCLI failed to start', error);
    app.quit();
  });
}
