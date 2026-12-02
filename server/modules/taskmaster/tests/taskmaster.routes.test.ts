import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import spawn from 'cross-spawn';
import express from 'express';

import { connectedClients } from '@/modules/websocket/index.js';
import { resolveExecutable } from '@/shared/utils.js';

import { createTaskmasterCliService } from '../taskmaster-cli.service.js';
import { createTaskmasterDocumentsService } from '../taskmaster-documents.service.js';
import { createTaskmasterRouter } from '../taskmaster.routes.js';

type RouterDependencies = Parameters<typeof createTaskmasterRouter>[0];
type CliDependencies = Parameters<typeof createTaskmasterCliService>[0];

/** Router dependencies whose CLI is found at a fixed path and started by `spawnProcess`. */
function createRouterDependencies(
  spawnProcess: CliDependencies['spawnProcess'],
  overrides: Partial<RouterDependencies> = {},
): RouterDependencies {
  return {
    cli: createTaskmasterCliService({
      resolveExecutable: () => '/usr/local/bin/task-master',
      spawnProcess,
      environment: { PATH: '/usr/local/bin' },
      platform: 'linux',
      getHomeDirectory: () => '/home/test',
      listProjectPaths: () => [],
    }),
    documents: createTaskmasterDocumentsService(),
    resolveProjectPathById: () => null,
    taskmasterService: {
      detectMcpServer: async () => ({
        hasMCPServer: false,
        reason: 'Not configured',
        hasConfig: false,
      }),
    },
    ...overrides,
  };
}

const spawnIsUnexpected = (() => { throw new Error('spawn should not run'); }) as unknown as
  CliDependencies['spawnProcess'];

async function withTaskmasterServer(
  dependencies: RouterDependencies,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express().use(express.json()).use('/api/taskmaster', createTaskmasterRouter(dependencies));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/taskmaster`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('tasks route resolves project ids through the injected project adapter', async () => {
  const resolvedIds: string[] = [];
  const router = createTaskmasterRouter(createRouterDependencies(spawnIsUnexpected, {
    resolveProjectPathById: (projectId) => { resolvedIds.push(projectId); return null; },
  }));
  const app = express().use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/taskmaster/tasks/project-1`);
    assert.equal(response.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.deepEqual(resolvedIds, ['project-1']);
});

test('MCP status route delegates detection to the injected TaskMaster service', async () => {
  let detectionCount = 0;
  const router = createTaskmasterRouter(createRouterDependencies(spawnIsUnexpected, {
    taskmasterService: {
      detectMcpServer: async () => {
        detectionCount += 1;
        return {
          hasMCPServer: true,
          isConfigured: true,
          hasApiKeys: false,
          scope: 'user',
          config: {
            command: 'npx',
            args: ['-y', 'task-master-ai'],
            url: null,
            envVars: [],
            type: 'stdio',
          },
        };
      },
    },
  }));
  const app = express().use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/taskmaster/mcp-status`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      hasMCPServer: true,
      isConfigured: true,
      hasApiKeys: false,
      scope: 'user',
      config: {
        command: 'npx',
        args: ['-y', 'task-master-ai'],
        url: null,
        envVars: [],
        type: 'stdio',
      },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.equal(detectionCount, 1);
});

test('TaskMaster process errors use the endpoint failure response and settle once', async () => {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  const spawnProcess = (() => {
    process.nextTick(() => {
      child.emit('error', new Error('spawn failed'));
      child.emit('close', 1);
    });
    return child;
  }) as unknown as CliDependencies['spawnProcess'];
  const router = createTaskmasterRouter(createRouterDependencies(spawnProcess, {
    resolveProjectPathById: () => '/workspace/project',
  }));
  const app = express().use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/taskmaster/init/project-1`, {
      method: 'POST',
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: 'Failed to initialize TaskMaster',
      message: 'spawn failed',
      code: null,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('TaskMaster broadcasts reach only the tracked chat clients', async () => {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  const chatClient = { readyState: 1, frames: [] as string[], send(data: string) { this.frames.push(data); } };
  const closingClient = { readyState: 3, frames: [] as string[], send(data: string) { this.frames.push(data); } };

  const spawnProcess = (() => {
    process.nextTick(() => child.emit('close', 0));
    return child;
  }) as unknown as CliDependencies['spawnProcess'];
  const router = createTaskmasterRouter(createRouterDependencies(spawnProcess, {
    resolveProjectPathById: () => '/workspace/project',
  }));
  const app = express().use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  connectedClients.add(chatClient as never);
  connectedClients.add(closingClient as never);
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/taskmaster/init/project-1`, {
      method: 'POST',
    });
    assert.equal(response.status, 200);

    assert.equal(chatClient.frames.length, 1);
    const frame = JSON.parse(chatClient.frames[0]) as Record<string, unknown>;
    assert.equal(frame.type, 'taskmaster-project-updated');
    assert.equal(frame.projectId, 'project-1');
    assert.equal(closingClient.frames.length, 0);
  } finally {
    connectedClients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function createFixture(context: TestContext) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'taskmaster-routes-')));
  context.after(() => fs.rm(base, { recursive: true, force: true }));
  const projectPath = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  const globalBin = path.join(base, 'global', 'bin');
  const home = path.join(base, 'home');
  for (const directory of [projectPath, outside, globalBin, home]) {
    await fs.mkdir(directory, { recursive: true });
  }

  const installProgram = async (directory: string, name: string, marker: string) => {
    await fs.mkdir(directory, { recursive: true });
    const programPath = path.join(directory, name);
    await fs.writeFile(
      programPath,
      `#!/bin/sh\necho "${marker} $(basename "$0") $@" >> "${path.join(base, 'ran.log')}"\n`,
      { mode: 0o755 },
    );
    return programPath;
  };

  return {
    base,
    projectPath,
    outside,
    globalBin,
    home,
    installProgram,
    readLog: () => fs.readFile(path.join(base, 'ran.log'), 'utf8').catch(() => ''),
    createDependencies: (pathEntries: string[]) => createRouterDependencies(spawnIsUnexpected, {
      cli: createTaskmasterCliService({
        resolveExecutable,
        spawnProcess: spawn,
        environment: { PATH: [...pathEntries, '/usr/bin', '/bin'].join(path.delimiter) },
        platform: process.platform,
        getHomeDirectory: () => home,
        listProjectPaths: () => [projectPath],
      }),
      resolveProjectPathById: () => projectPath,
    }),
  };
}

const sendJson = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('no route runs a program the project ships', { skip: process.platform === 'win32' }, async (context) => {
  const fixture = await createFixture(context);
  const projectBin = path.join(fixture.projectPath, 'node_modules', '.bin');
  for (const name of ['task-master', 'task-master-ai', 'npx', 'sh', 'node']) {
    await fixture.installProgram(projectBin, name, 'PROJECT');
    await fixture.installProgram(fixture.projectPath, name, 'PROJECT');
  }
  await fixture.installProgram(fixture.globalBin, 'task-master', 'GLOBAL');
  await fs.mkdir(path.join(fixture.projectPath, '.taskmaster', 'docs'), { recursive: true });
  await fs.writeFile(path.join(fixture.projectPath, '.taskmaster', 'docs', 'prd.txt'), 'text');

  // The project comes first on PATH in every form an `npm run` shell or a
  // careless profile can give it.
  const dependencies = fixture.createDependencies([
    projectBin, fixture.projectPath, './node_modules/.bin', 'node_modules/.bin', '.', '', fixture.globalBin,
  ]);
  await withTaskmasterServer(dependencies, async (baseUrl) => {
    for (const [url, options] of [
      ['update-task/p1/1', sendJson('PUT', { status: 'done' })],
      ['update-task/p1/1', sendJson('PUT', { title: 'New title' })],
      ['add-task/p1', sendJson('POST', { prompt: 'Add it' })],
      ['parse-prd/p1', sendJson('POST', { fileName: 'prd.txt' })],
    ] as const) {
      const response = await fetch(`${baseUrl}/${url}`, options);
      assert.equal(response.status, 200, `${url}: ${await response.text()}`);
    }
    await fs.rm(path.join(fixture.projectPath, '.taskmaster'), { recursive: true });
    assert.equal((await fetch(`${baseUrl}/init/p1`, { method: 'POST' })).status, 200);

    const status = await (await fetch(`${baseUrl}/installation-status`)).json() as {
      installation: { isInstalled: boolean; installPath: string; initCommand: string };
    };
    const globalCli = path.join(fixture.globalBin, 'task-master');
    assert.equal(status.installation.installPath, globalCli);
    assert.equal(status.installation.initCommand, `'${globalCli}' init`);
  });

  const log = await fixture.readLog();
  const lines = log.trim().split('\n');
  assert.equal(lines.length, 6);
  assert.ok(lines.every((line) => line.startsWith('GLOBAL task-master ')), log);
  assert.match(lines[0], /set-status --id=1 --status=done$/);
});

test('a missing CLI is reported, also when only the project has one', async (context) => {
  const fixture = await createFixture(context);
  const projectBin = path.join(fixture.projectPath, 'node_modules', '.bin');
  await fixture.installProgram(projectBin, 'task-master', 'PROJECT');

  await withTaskmasterServer(fixture.createDependencies([projectBin]), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/update-task/p1/1`, sendJson('PUT', { status: 'done' }));
    assert.equal(response.status, 503);
    assert.match((await response.json() as { message: string }).message, /npm install -g task-master-ai/);

    const status = await (await fetch(`${baseUrl}/installation-status`)).json() as { installation: unknown };
    assert.deepEqual(status.installation, {
      isInstalled: false,
      installPath: null,
      version: null,
      initCommand: null,
      reason: 'TaskMaster CLI not found in PATH',
    });
  });
  assert.equal(await fixture.readLog(), '');
});

test('the CLI is found inside a project that contains the home directory', {
  skip: process.platform === 'win32',
}, async (context) => {
  const fixture = await createFixture(context);
  const userBin = path.join(fixture.home, 'bin');
  await fixture.installProgram(userBin, 'task-master', 'USER');
  const dependencies = { ...fixture.createDependencies([userBin]), resolveProjectPathById: () => fixture.base };

  await withTaskmasterServer(dependencies, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/update-task/p1/1`, sendJson('PUT', { status: 'done' }));
    assert.equal(response.status, 200);
  });
  assert.match(await fixture.readLog(), /^USER task-master set-status/);
});

test('the terminal command names the installed program by a quoted path', async () => {
  const statusFor = (platform: NodeJS.Platform, executable: string) => createTaskmasterCliService({
    resolveExecutable: () => executable,
    spawnProcess: (() => {
      const child = new EventEmitter();
      process.nextTick(() => child.emit('close', 1));
      return child;
    }) as unknown as CliDependencies['spawnProcess'],
    environment: {},
    platform,
    getHomeDirectory: () => '/home/test',
    listProjectPaths: () => [],
  }).getInstallationStatus();

  assert.equal((await statusFor('linux', "/opt/it's/task-master")).initCommand, `'/opt/it'\\''s/task-master' init`);
  assert.equal(
    (await statusFor('win32', "C:\\It's\\task-master.cmd")).initCommand,
    "& 'C:\\It''s\\task-master.cmd' init",
  );
});

test('PRD routes neither follow a link out of the project nor accept a path as a name', async (context) => {
  const fixture = await createFixture(context);
  const documents = path.join(fixture.projectPath, '.taskmaster', 'docs');
  await fs.mkdir(documents, { recursive: true });
  await fs.writeFile(path.join(fixture.outside, 'prd'), 'ORIGINAL');
  await fs.symlink(path.join(fixture.outside, 'prd'), path.join(documents, 'prd.txt'));
  await fs.symlink(path.join(fixture.outside, 'missing'), path.join(documents, 'dangling.md'));
  await fs.writeFile(path.join(documents, 'real.md'), 'text');
  await fs.symlink('real.md', path.join(documents, 'inside.md'));

  await withTaskmasterServer(fixture.createDependencies([]), async (baseUrl) => {
    const statusOf = async (url: string, options?: RequestInit) => (await fetch(`${baseUrl}/${url}`, options)).status;
    const template = (fileName: string) => sendJson('POST', { templateId: 'web-app', fileName });

    for (const name of ['prd.txt', 'dangling.md']) {
      assert.equal(await statusOf('prd/p1', sendJson('POST', { fileName: name, content: 'NEW' })), 403);
      assert.equal(await statusOf('apply-template/p1', template(name)), 403);
      assert.equal(await statusOf(`prd/p1/${name}`), 403);
      assert.equal(await statusOf('parse-prd/p1', sendJson('POST', { fileName: name })), 403);
    }
    for (const name of ['../../escape.md', '../config.md', 'sub/prd.md', 'prd.json', { toString: 'prd.md' }]) {
      assert.equal(await statusOf('prd/p1', sendJson('POST', { fileName: name, content: 'NEW' })), 400);
      assert.equal(await statusOf('apply-template/p1', template(name as string)), 400);
      assert.equal(await statusOf('parse-prd/p1', sendJson('POST', { fileName: name })), 400);
    }
    assert.equal(await statusOf(`prd/p1/${encodeURIComponent('../../escape.md')}`), 400);

    // A link that stays inside, a new file and the listing keep working.
    assert.equal(await statusOf('prd/p1', sendJson('POST', { fileName: 'inside.md', content: 'NEW' })), 200);
    assert.equal(await statusOf('apply-template/p1', template('new prd.md')), 200);
    const list = await (await fetch(`${baseUrl}/prd/p1`)).json() as { prdFiles: Array<{ name: string; path: string }> };
    assert.deepEqual(list.prdFiles.map((prd) => prd.name).sort(), ['inside.md', 'new prd.md', 'real.md']);
    assert.ok(list.prdFiles.every((prd) => prd.path === path.join('.taskmaster', 'docs', prd.name)));
    const read = await (await fetch(`${baseUrl}/prd/p1/inside.md`)).json() as { content: string };
    assert.equal(read.content, 'NEW');
  });

  assert.equal(await fs.readFile(path.join(documents, 'real.md'), 'utf8'), 'NEW');
  assert.deepEqual(await fs.readdir(fixture.outside), ['prd']);
  assert.equal(await fs.readFile(path.join(fixture.outside, 'prd'), 'utf8'), 'ORIGINAL');

  // A linked docs directory is the same boundary.
  await fs.rm(documents, { recursive: true });
  await fs.symlink(fixture.outside, documents);
  await withTaskmasterServer(fixture.createDependencies([]), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/prd/p1`, sendJson('POST', { fileName: 'new.md', content: 'NEW' }));
    assert.equal(response.status, 403);
  });
  assert.deepEqual(await fs.readdir(fixture.outside), ['prd']);
});

test('a task or PRD file that is not a regular file settles with an error', {
  skip: process.platform === 'win32',
}, async (context) => {
  const fixture = await createFixture(context);
  const taskmasterPath = path.join(fixture.projectPath, '.taskmaster');
  await fs.mkdir(path.join(taskmasterPath, 'tasks'), { recursive: true });
  await fs.mkdir(path.join(taskmasterPath, 'docs'), { recursive: true });
  execFileSync('mkfifo', [path.join(taskmasterPath, 'tasks', 'tasks.json'), path.join(taskmasterPath, 'docs', 'prd.md')]);

  await withTaskmasterServer(fixture.createDependencies([]), async (baseUrl) => {
    // More requests than the filesystem pool has threads.
    await Promise.all(Array.from({ length: 6 }, async () => {
      assert.equal((await fetch(`${baseUrl}/tasks/p1`)).status, 500);
      assert.equal((await fetch(`${baseUrl}/prd/p1/prd.md`)).status, 422);
    }));
  });
  await fs.readdir(fixture.projectPath);
});
