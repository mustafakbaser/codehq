import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after, afterEach, before, beforeEach, mock } from 'node:test';

import express from 'express';

import { appConfigDb, closeConnection, initializeDatabase, projectsDb } from '@/modules/database/index.js';

type Service = typeof import('@/modules/browser-use/browser-use.service.js').browserUseService;

type FakePage = {
  currentUrl: string;
  /** Where the next navigation ends, when a redirect moves it. */
  redirectTo: string | null;
  uploads: unknown[];
};

// The service resolves its home and Playwright when it is first used, so both are in
// place before it is imported. No browser is started by these tests.
let service: Service;
let root = '';
let pages: FakePage[] = [];
let launches: Array<Record<string, unknown>> = [];
let closedBrowsers = 0;
let launchError: Error | null = null;
let launchGate: Promise<void> = Promise.resolve();
let previousDatabasePath: string | undefined;

function createPage() {
  const state: FakePage = { currentUrl: 'about:blank', redirectTo: null, uploads: [] };
  pages.push(state);
  return {
    url: () => state.currentUrl,
    frames: () => [{ url: () => state.currentUrl }],
    goto: async (url: string) => {
      state.currentUrl = url === 'about:blank' ? url : state.redirectTo ?? url;
    },
    screenshot: async () => Buffer.from('jpeg'),
    title: async () => 'Title',
    viewportSize: () => ({ width: 1440, height: 900 }),
    locator: () => ({
      first: () => ({ setInputFiles: async (files: unknown) => { state.uploads.push(files); } }),
      innerText: async () => 'text',
    }),
  };
}

function createContext() {
  const page = createPage();
  return { pages: () => [page], newPage: async () => page, close: async () => undefined };
}

const fakePlaywright = {
  chromium: {
    executablePath: () => process.execPath,
    launch: async (options: Record<string, unknown>) => {
      launches.push(options);
      await launchGate;
      if (launchError) throw launchError;
      return { newContext: async () => createContext(), close: async () => { closedBrowsers += 1; } };
    },
    launchPersistentContext: async (_profile: string, options: Record<string, unknown>) => {
      launches.push(options);
      return createContext();
    },
  },
};

before(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'browser-sessions-')));
  mock.method(os, 'homedir', () => root);
  const moduleLoader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
  const originalLoad = moduleLoader._load;
  mock.method(moduleLoader, '_load', function load(this: unknown, request: string, ...rest: unknown[]) {
    return request === 'playwright' ? fakePlaywright : originalLoad.call(this, request, ...rest);
  });
  // Nothing here may reach a resolver; a name has an address only when a test gives it one.
  mock.method(dns, 'lookup', async (hostname: string) => {
    if (hostname === 'rebind.example') return [{ address: '169.254.169.254', family: 4 }];
    if (hostname === 'unknown.example') throw new Error('ENOTFOUND');
    return [{ address: '93.184.216.34', family: 4 }];
  });
  previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
  ({ browserUseService: service } = await import('@/modules/browser-use/browser-use.service.js'));
});

after(async () => {
  closeConnection();
  mock.restoreAll();
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  pages = [];
  launches = [];
  closedBrowsers = 0;
  launchError = null;
  launchGate = Promise.resolve();
  await service.updateSettings({ enabled: true });
});

afterEach(async () => {
  for (const session of await service.listSessions()) {
    await service.deleteSession(session.id);
  }
  await service.updateSettings({ enabled: false });
});

const readRegisteredToken = async () => {
  const config = JSON.parse(await readFile(path.join(root, '.claude.json'), 'utf8'));
  return config.mcpServers['cloudcli-browser'].env.CLOUDCLI_BROWSER_USE_MCP_TOKEN as string;
};

test('disabling and enabling replace the token, and the old one is refused', { concurrency: false }, async () => {
  const { default: routes } = await import('@/modules/browser-use/browser-use-mcp.routes.js');
  const server = express().use(express.json(), routes).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const status = async (token: string) => (await fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/tools/browser_list_sessions`,
    { method: 'POST', headers: { authorization: `Bearer ${token}` } },
  )).status;
  try {
    const first = await readRegisteredToken();
    assert.equal(await status(first), 200);

    // Saving the settings again must not disconnect running agents.
    await service.updateSettings({ enabled: true });
    assert.equal(await readRegisteredToken(), first);

    await service.updateSettings({ enabled: false });
    assert.equal(await status(first), 401);
    assert.notEqual(service.getMcpToken(), first);

    await service.updateSettings({ enabled: true });
    const second = await readRegisteredToken();
    assert.notEqual(second, first);
    assert.equal(await status(first), 401);
    assert.equal(await status(second), 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the registered configs are readable by the owner only', { concurrency: false, skip: process.platform === 'win32' }, async () => {
  const previousUmask = process.umask(0o022);
  try {
    await service.updateSettings({ enabled: false });
    await service.updateSettings({ enabled: true });
    for (const relativePath of ['.claude.json', '.codex/config.toml', '.cursor/mcp.json', '.config/opencode/opencode.json']) {
      const info = await stat(path.join(root, relativePath));
      assert.equal(info.mode & 0o777, 0o600, relativePath);
    }
  } finally {
    process.umask(previousUmask);
  }
});

test('a token an earlier version wrote is replaced once at start', { concurrency: false }, async () => {
  const exposed = await readRegisteredToken();
  await service.replaceExposedMcpToken();
  assert.equal(await readRegisteredToken(), exposed);

  appConfigDb.set('browser_use_mcp_token_private', '');
  await chmod(path.join(root, '.claude.json'), 0o644);
  await service.replaceExposedMcpToken();
  const replaced = await readRegisteredToken();
  assert.notEqual(replaced, exposed);
  assert.equal(service.getMcpToken(), replaced);
  if (process.platform !== 'win32') {
    assert.equal((await stat(path.join(root, '.claude.json'))).mode & 0o777, 0o600);
  }
});

test('overlapping setting changes end in the last requested state', { concurrency: false }, async () => {
  await Promise.all([service.updateSettings({ enabled: false }), service.updateSettings({ enabled: true })]);
  assert.equal(await readRegisteredToken(), service.getMcpToken());
  await Promise.all([service.updateSettings({ enabled: true }), service.updateSettings({ enabled: false })]);
  await assert.rejects(readRegisteredToken());
});

test('Chromium runs sandboxed unless the operator opts out, and a failed start says how', { concurrency: false }, async () => {
  await service.createAgentSession();
  assert.equal(launches[0]?.chromiumSandbox, true);

  launchError = new Error('Running as root without --no-sandbox is not supported');
  await assert.rejects(service.createAgentSession(), /Running as root.*CLOUDCLI_BROWSER_NO_SANDBOX=1/s);
  launchError = null;

  process.env.CLOUDCLI_BROWSER_NO_SANDBOX = '1';
  try {
    await service.createAgentSession({ profileName: 'work' });
    assert.equal(launches.at(-1)?.chromiumSandbox, false);
  } finally {
    delete process.env.CLOUDCLI_BROWSER_NO_SANDBOX;
  }
});

test('link-local and metadata destinations are refused', { concurrency: false }, async () => {
  const session = await service.createAgentSession();
  for (const url of [
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/',
    'http://[::ffff:169.254.169.254]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    'http://[fe80::1]/',
    'http://[fd00:ec2::254]/',
    'http://100.100.100.200/',
    'http://metadata.google.internal./',
    'http://rebind.example/',
  ]) {
    await assert.rejects(service.agentNavigate(session.id, url), /link-local or cloud metadata/i, url);
    assert.equal(pages[0]?.currentUrl, 'about:blank', url);
  }

  // Development servers and names only a proxy can resolve keep working.
  for (const url of ['http://localhost:5173/', 'http://127.0.0.1:3000/', 'http://0.0.0.0:3000/', 'http://192.168.1.10/', 'http://unknown.example/']) {
    assert.equal((await service.agentNavigate(session.id, url)).url, url);
  }
});

test('a redirect to a refused destination is closed and its content is not returned', { concurrency: false }, async () => {
  const session = await service.createAgentSession();
  pages[0]!.redirectTo = 'http://169.254.169.254/latest/meta-data/';
  await assert.rejects(service.agentNavigate(session.id, 'https://example.com/'), /link-local or cloud metadata/i);
  assert.equal(pages[0]?.currentUrl, 'about:blank');

  // The same for a page that got there by itself between two tool calls.
  pages[0]!.currentUrl = 'http://169.254.169.254/latest/meta-data/';
  await assert.rejects(service.agentSnapshot(session.id), /link-local or cloud metadata/i);
  assert.equal(pages[0]?.currentUrl, 'about:blank');
});

test('uploads hand the browser contents, not paths', { concurrency: false }, async () => {
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, 'a.txt'), 'a');
  projectsDb.createProjectPath(project);

  const session = await service.createAgentSession();
  const result = await service.agentUploadFiles(session.id, { paths: [path.join(project, 'a.txt')] });
  assert.deepEqual(result.uploaded, ['a.txt']);
  assert.deepEqual(pages[0]?.uploads, [[{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }]]);

  await assert.rejects(
    service.agentUploadFiles(session.id, { paths: [path.join(root, 'auth.db')] }),
    /only files of a registered project/i,
  );
  assert.equal(pages[0]?.uploads.length, 1);
});

test('a profile name cannot leave the profile folder', { concurrency: false }, async () => {
  for (const profileName of ['..', '.', ' .. ']) {
    await assert.rejects(service.createAgentSession({ profileName }), /invalid browser profile/i);
  }
  assert.equal(launches.length, 0);
});

test('sessions that are still starting count against the limit', { concurrency: false }, async () => {
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.createAgentSession()));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 3);
  assert.equal(launches.length, 3);
});

test('a session that finishes starting after a disable is closed', { concurrency: false }, async () => {
  for (const enableAgain of [false, true]) {
    launches = [];
    closedBrowsers = 0;
    let release: () => void = () => undefined;
    launchGate = new Promise((resolve) => { release = resolve; });
    const starting = service.createAgentSession();
    while (launches.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await service.updateSettings({ enabled: false });
    if (enableAgain) await service.updateSettings({ enabled: true });
    release();
    await assert.rejects(starting, /disabled/i);
    assert.equal(closedBrowsers, 1);
    assert.deepEqual(await service.listSessions(), []);
    await service.updateSettings({ enabled: true });
  }
});
