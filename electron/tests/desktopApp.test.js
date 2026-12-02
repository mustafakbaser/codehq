import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { before, beforeEach } from 'node:test';

import { home, invoke, launcherUrl, listen, openLink, record, sendJson, sleep, startApp } from './support/fakeElectron.js';

const { WebSocketServer } = createRequire(import.meta.url)('ws');

const REMOTE = 'persist:cloudcli-environments';
const accounts = { 'key-a': [], 'key-b': [] };
const apiCalls = [];
const rejectedKeys = new Set();
let beforeAnswer = null;
let connectUrl = null;

function controlPlane(request, response) {
  const key = request.headers['x-api-key'];
  apiCalls.push(`${key} ${request.method} ${request.url}`);
  const answer = async () => {
    await beforeAnswer?.(request);
    if (rejectedKeys.has(key)) return sendJson(response, { error: 'expired' }, 401);
    if (request.url === '/api/v1/environments') return sendJson(response, { environments: accounts[key] || [] });
    const [, id, action] = /environments\/([^/]+)\/(\w+)$/.exec(request.url) || [];
    if (action === 'launch') {
      const environment = accounts[key].find((item) => item.id === id);
      return sendJson(response, { launch_url: `${environment.access_url}/launch?token=ONE-TIME` });
    }
    if (action === 'credentials') return sendJson(response, { username: 'dev', password: 'ENV-PASSWORD', ssh_command: 'ssh dev@ssh.example' });
    return sendJson(response, {});
  };
  void answer();
}

/** An environment that records what reaches it. */
async function makeEnvironment(t, id) {
  const seen = [];
  const sockets = new Set();
  const { server, url } = await listen(t, (request, response) => {
    seen.push({ path: request.url, headers: request.headers });
    sendJson(response, {});
  });
  new WebSocketServer({ server }).on('connection', (socket, request) => {
    sockets.add(socket);
    seen.push({ path: request.url, headers: request.headers });
  });
  t.after(() => sockets.forEach((socket) => socket.terminate()));
  return { seen, sockets, environment: { id, name: id, status: 'running', access_url: url } };
}

async function waitUntil(check) {
  for (let i = 0; i < 300; i += 1) {
    if (await check()) return;
    await sleep(10);
  }
  assert.fail(`timed out: ${check}`);
}

const getState = () => invoke('get-state');

async function beginConnect() {
  record.openedExternal.length = 0;
  await invoke('connect-cloud');
  connectUrl = new URL(record.openedExternal[0]);
  return connectUrl;
}

function callbackLink({ apiKey, email, state = new URL(connectUrl.searchParams.get('callback_url')).searchParams.get('state') }) {
  const link = new URL('cloudcli://auth/callback');
  if (state) link.searchParams.set('state', state);
  link.searchParams.set('api_key', apiKey);
  if (email) link.searchParams.set('email', email);
  return link.toString();
}

async function connectAs(apiKey, email) {
  await beginConnect();
  openLink(callbackLink({ apiKey, email }));
  await waitUntil(async () => (await getState()).account.email === email);
  await waitUntil(async () => !(await getState()).cloudLoading);
}

before(() => startApp(controlPlane));

beforeEach(async () => {
  beforeAnswer = null;
  rejectedKeys.clear();
  record.answerDialog = () => 0;
  await invoke('update-desktop-notifications', [{ enabled: false }]);
  await invoke('disconnect-cloud');
  accounts['key-a'] = [];
  accounts['key-b'] = [];
  apiCalls.length = 0;
  for (const list of [record.loaded, record.dialogs, record.notifications, record.openedExternal]) list.length = 0;
});

test('only the callback that carries the state of the open request changes the account', async () => {
  const url = await beginConnect();
  const state = url.searchParams.get('state');
  assert.match(state, /^[\w-]{43}$/);
  assert.equal(new URL(url.searchParams.get('callback_url')).searchParams.get('state'), state);
  assert.equal(record.clipboard.includes(state), false);

  openLink(callbackLink({ apiKey: 'key-b', email: 'attacker@example.test', state: 'wrong' }));
  await sleep(30);
  assert.equal((await getState()).account.connected, false);
  assert.match(record.dialogs.at(-1).detail, /does not answer/);

  // The refused link did not use up the request.
  openLink(callbackLink({ apiKey: 'key-a', email: 'a@example.test' }));
  await waitUntil(async () => (await getState()).account.connected);
  assert.equal((await getState()).account.email, 'a@example.test');

  openLink(callbackLink({ apiKey: 'key-b', email: 'attacker@example.test' }));
  await sleep(30);
  assert.equal((await getState()).account.email, 'a@example.test');
});

test('a callback without state needs an explicit yes to a dialog that names the account', async () => {
  openLink(callbackLink({ apiKey: 'key-b', email: 'attacker@example.test', state: '' }));
  await sleep(20);
  assert.match(record.dialogs.at(-1).detail, /No recent CloudCLI account connection/);

  await beginConnect();
  openLink(callbackLink({ apiKey: 'key-b', email: 'attacker@example.test', state: '' }));
  await sleep(30);
  const question = record.dialogs.at(-1);
  assert.match(question.message, /attacker@example\.test/);
  assert.equal(question.buttons[question.defaultId], 'Cancel');
  assert.equal(question.buttons[question.cancelId], 'Cancel');
  assert.equal((await getState()).account.connected, false);

  record.answerDialog = (options) => (options.title === 'Connect this account?' ? 1 : 0);
  openLink(callbackLink({ apiKey: 'key-a', email: 'a@example.test', state: '' }));
  await waitUntil(async () => (await getState()).account.email === 'a@example.test');

  // The request is used up, whoever asks next.
  openLink(callbackLink({ apiKey: 'key-b', email: 'attacker@example.test', state: '' }));
  await sleep(30);
  assert.equal((await getState()).account.email, 'a@example.test');
});

test('pages cannot deliver a callback or start programs through window.open', async (t) => {
  const { environment } = await makeEnvironment(t, 'env-a');
  accounts['key-a'] = [environment];
  await connectAs('key-a', 'a@example.test');
  await invoke('open-environment', ['env-a']);
  const { webContents } = record.views.at(-1);
  await beginConnect();
  record.openedExternal.length = 0;

  for (const url of [callbackLink({ apiKey: 'key-b', email: 'x@example.test' }), 'file:///etc/passwd', 'smb://host/share', 'vscode://file/x', 'javascript:1']) {
    assert.deepEqual(webContents.windowOpenHandler({ url }), { action: 'deny' });
  }
  await sleep(30);
  assert.deepEqual(record.openedExternal, []);
  assert.equal((await getState()).account.email, 'a@example.test');

  webContents.windowOpenHandler({ url: 'https://example.test/docs' });
  await sleep(10);
  assert.deepEqual(record.openedExternal, ['https://example.test/docs']);
});

test('switching accounts leaves nothing of the first one and sends it nothing', async (t) => {
  const a = await makeEnvironment(t, 'env-a');
  accounts['key-a'] = [a.environment];
  await connectAs('key-a', 'a@example.test');
  await invoke('update-desktop-notifications', [{ enabled: true }]);
  await waitUntil(() => a.sockets.size === 1);
  await invoke('open-environment', ['env-a']);
  const view = record.views.at(-1);
  record.sessions.get(REMOTE).jar.push({ domain: '127.0.0.1', name: 'x-auth-token', value: 'A' });
  record.sessions.get('default').jar.push({ domain: 'localhost', name: 'local', value: 'keep' });

  await sleep(50);
  a.seen.length = 0;
  // B's environment list never loads.
  beforeAnswer = async (request) => {
    if (request.headers['x-api-key'] === 'key-b') request.socket.destroy();
  };
  await beginConnect();
  openLink(callbackLink({ apiKey: 'key-b', email: 'b@example.test' }));
  await waitUntil(async () => (await getState()).account.email === 'b@example.test' && !(await getState()).cloudLoading);
  await sleep(1500);

  const state = await getState();
  assert.deepEqual(state.environments, []);
  assert.deepEqual(state.tabs.map((tab) => tab.id), ['home']);
  assert.equal(view.webContents.isDestroyed(), true);
  assert.equal(state.desktopNotifications.targetCount, 0);
  assert.deepEqual(a.seen, []);
  assert.deepEqual(record.sessions.get(REMOTE).jar, []);
  assert.deepEqual(record.sessions.get('default').jar, [{ domain: 'localhost', name: 'local', value: 'keep' }]);
  record.sessions.get('default').jar = [];
});

test('a refresh or launch in flight at a switch does not bring the first account back', async (t) => {
  const a = await makeEnvironment(t, 'env-a');
  accounts['key-a'] = [a.environment];
  await connectAs('key-a', 'a@example.test');

  let release;
  beforeAnswer = (request) => (request.headers['x-api-key'] === 'key-a'
    ? new Promise((resolve) => { release = resolve; })
    : undefined);
  const launch = invoke('open-environment', ['env-a']);
  await waitUntil(() => release);
  const releaseLaunch = release;
  release = null;
  const refresh = invoke('refresh-environments');
  await waitUntil(() => release);

  await connectAs('key-b', 'b@example.test');
  releaseLaunch();
  release();
  await Promise.all([launch, refresh]);
  await sleep(50);

  const state = await getState();
  assert.equal(state.account.email, 'b@example.test');
  assert.deepEqual(state.environments, []);
  assert.deepEqual(state.tabs.map((tab) => tab.id), ['home']);
  assert.deepEqual(record.loaded, []);
  assert.deepEqual(record.views.filter((view) => !view.webContents.isDestroyed() && view.webContents.url.includes(a.environment.access_url)), []);
});

test('a late rejection of an old key does not sign out the new account', async () => {
  await connectAs('key-a', 'a@example.test');
  let release;
  beforeAnswer = async (request) => {
    if (request.headers['x-api-key'] !== 'key-a') return;
    await new Promise((resolve) => { release = resolve; });
  };
  rejectedKeys.add('key-a');
  const refresh = invoke('refresh-environments');
  await waitUntil(() => release);
  await connectAs('key-b', 'b@example.test');
  release();
  await refresh;
  assert.equal((await getState()).account.connected, true);
});

test('environments get no account key, also across a redirect', async (t) => {
  const other = await makeEnvironment(t, 'other');
  const seen = [];
  const { server, url } = await listen(t, (request, response) => {
    seen.push(request.headers);
    response.writeHead(307, { location: `${other.environment.access_url}/stolen` }).end();
  });
  new WebSocketServer({ server }).on('connection', (_socket, request) => seen.push(request.headers));
  accounts['key-a'] = [{ id: 'env-a', name: 'env-a', status: 'running', access_url: url }];

  await connectAs('key-a', 'a@example.test');
  await invoke('update-desktop-notifications', [{ enabled: true }]);
  await waitUntil(() => seen.length >= 2);
  await sleep(50);

  for (const headers of seen) assert.equal(headers['x-api-key'], undefined);
  assert.deepEqual(other.seen, []);
});

test('a page sees the notification status only, and cannot use the launcher', async (t) => {
  const a = await makeEnvironment(t, 'env-a');
  const b = await makeEnvironment(t, 'env-b');
  accounts['key-a'] = [a.environment, b.environment];
  await connectAs('key-a', 'a@example.test');
  await invoke('open-environment', ['env-a']);
  const page = record.views.at(-1).webContents;
  page.url = `${a.environment.access_url}/`;

  const state = await invoke('get-notification-state', [], page);
  assert.deepEqual(Object.keys(state), ['desktopNotifications']);
  assert.deepEqual(
    Object.keys(state.desktopNotifications).sort(),
    ['connectedCount', 'enabled', 'lastError', 'supported', 'targetCount'],
  );
  assert.equal(JSON.stringify(state).includes(b.environment.access_url), false);

  for (const channel of Object.keys(record.handlers).filter((name) => !name.includes('notification'))) {
    await assert.rejects(invoke(channel, [], page), /cannot use this function/, channel);
  }
  // Neither can a frame inside it, a page it was navigated to, or a child frame of the launcher.
  await assert.rejects(invoke('get-notification-state', [], page, { url: page.url, parent: {} }));
  await assert.rejects(invoke('get-notification-state', [], page, { url: b.environment.access_url, parent: null }));
  await assert.rejects(invoke('get-state', [], page, { url: launcherUrl, parent: null }));
  await assert.rejects(invoke('get-state', [], record.windows[0].webContents, { url: launcherUrl, parent: {} }));

  // Turning notifications on is the user's decision.
  record.answerDialog = () => 1;
  assert.equal((await invoke('update-desktop-notifications', [{ enabled: true }], page)).desktopNotifications.enabled, false);
  record.answerDialog = () => 0;
  const updated = await invoke('update-desktop-notifications', [{ enabled: true }], page);
  assert.equal(updated.desktopNotifications.enabled, true);
  assert.deepEqual(Object.keys(updated), ['desktopNotifications']);
});

test('the one-time launch address is loaded but appears in no state', async (t) => {
  const a = await makeEnvironment(t, 'env-a');
  accounts['key-a'] = [a.environment];
  await connectAs('key-a', 'a@example.test');
  const states = [];
  record.beforeLoad = async (url) => {
    states.push(await getState());
    throw new Error(`ERR_FAILED (-2) loading '${url}'`);
  };
  await assert.rejects(invoke('open-environment', ['env-a']), (error) => !error.message.includes('ONE-TIME'));
  record.beforeLoad = null;

  assert.deepEqual(record.loaded, [`${a.environment.access_url}/launch?token=ONE-TIME`]);
  states.push(await getState());
  assert.equal(states.length, 2);
  assert.equal(JSON.stringify(states).includes('ONE-TIME'), false);
  await invoke('copy-diagnostics');
  assert.equal(record.clipboard.includes('ONE-TIME'), false);
});

test('a page stays on the origins it was opened for', async (t) => {
  const a = await makeEnvironment(t, 'env-a');
  accounts['key-a'] = [a.environment];
  await connectAs('key-a', 'a@example.test');
  await invoke('open-environment', ['env-a']);
  const view = record.views.at(-1);
  assert.equal(view.webPreferences.partition, REMOTE);
  assert.equal(view.webPreferences.sandbox, true);
  assert.equal(view.webPreferences.contextIsolation, true);
  assert.equal(view.webPreferences.nodeIntegration, false);

  const navigate = (event, url, contents = view.webContents) => {
    let prevented = false;
    contents.emit(event, { url, isMainFrame: true, preventDefault: () => { prevented = true; } });
    return !prevented;
  };
  record.openedExternal.length = 0;
  assert.equal(navigate('will-navigate', `${a.environment.access_url}/session/1`), true);
  assert.equal(navigate('will-redirect', `${process.env.CLOUDCLI_CONTROL_PLANE_URL}/login`), true);
  assert.equal(navigate('will-redirect', 'https://elsewhere.test/'), false);
  assert.equal(navigate('will-navigate', 'file:///etc/passwd'), false);
  assert.deepEqual(record.openedExternal, []);
  assert.equal(navigate('will-navigate', 'https://elsewhere.test/'), false);
  assert.deepEqual(record.openedExternal, ['https://elsewhere.test/']);
  assert.equal(navigate('will-navigate', a.environment.access_url, record.windows[0].webContents), false);
});

test('logging out ends notifications, web session and copied password', async (t) => {
  const a = await makeEnvironment(t, 'env-a');
  accounts['key-a'] = [a.environment];
  await connectAs('key-a', 'a@example.test');
  await invoke('update-desktop-notifications', [{ enabled: true }]);
  await waitUntil(() => a.sockets.size === 1);
  const [socket] = a.sockets;
  socket.send(JSON.stringify({ type: 'notification', payload: { title: 'done', data: { sessionId: 's1' } } }));
  await waitUntil(() => record.notifications.length === 1);
  await invoke('open-environment', ['env-a']);
  await invoke('run-active-environment-action', ['vscode']);
  assert.equal(record.clipboard, 'ENV-PASSWORD');
  record.sessions.get(REMOTE).jar.push({ domain: '127.0.0.1', name: 'x-auth-token', value: 'A' });

  await invoke('disconnect-cloud');
  socket.send(JSON.stringify({ type: 'notification', payload: { title: 'late' } }));
  record.loaded.length = 0;
  record.notifications[0].emit('click');
  await sleep(50);

  assert.equal(record.clipboard, '');
  assert.deepEqual(record.sessions.get(REMOTE).jar, []);
  assert.equal(record.notifications.length, 1);
  assert.deepEqual(record.loaded, []);

  // The next account signs in to its environment rather than reusing a cookie.
  const b = await makeEnvironment(t, 'env-b');
  accounts['key-b'] = [b.environment];
  await connectAs('key-b', 'b@example.test');
  await invoke('open-environment', ['env-b']);
  assert.ok(apiCalls.includes('key-b POST /api/v1/environments/env-b/launch'));
});

test('an expired key ends what was opened with it', async (t) => {
  const a = await makeEnvironment(t, 'env-a');
  accounts['key-a'] = [a.environment];
  await connectAs('key-a', 'a@example.test');
  await invoke('update-desktop-notifications', [{ enabled: true }]);
  await waitUntil(() => a.sockets.size === 1);
  await invoke('open-environment', ['env-a']);
  const view = record.views.at(-1);

  const socketClosed = new Promise((resolve) => [...a.sockets][0].once('close', resolve));
  // The control plane rejects the key on an action other than a refresh.
  rejectedKeys.add('key-a');
  await assert.rejects(invoke('run-active-environment-action', ['web']), /expired/);
  await socketClosed;
  const state = await getState();
  assert.equal(state.account.authState, 'expired');
  assert.equal(view.webContents.isDestroyed(), true);
  assert.deepEqual(state.tabs.map((tab) => tab.id), ['home']);
});

test('the account file is private and an unencrypted key is announced', async () => {
  const storePath = path.join(home, 'userData', 'cloud-account.json');
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, '{}', { mode: 0o644 });
  await connectAs('key-a', 'a@example.test');
  if (process.platform !== 'win32') assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(storePath, 'utf8').includes('key-a'), false);
  assert.equal(record.dialogs.some((item) => item.title === 'Account key is not encrypted'), false);

  record.encryptionAvailable = false;
  await connectAs('key-b', 'b@example.test');
  record.encryptionAvailable = true;
  assert.equal(record.dialogs.some((item) => item.title === 'Account key is not encrypted'), true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);
});
