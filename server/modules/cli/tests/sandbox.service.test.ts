import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createSandboxCommandService } from '../sandbox.service.js';

test('creates a sandbox through injected filesystem, subprocess, and clock adapters', async () => {
  const commands: string[][] = [];
  const detachedCommands: string[][] = [];
  const waits: number[] = [];
  const service = createSandboxCommandService({
    homeDirectory: '/home/user',
    fileSystem: {
      pathExists: (candidatePath) => candidatePath === '/home/user/project',
    },
    output: { log: () => undefined, error: () => undefined },
    runSandboxCommand: (argumentsList) => {
      commands.push(argumentsList);
      return argumentsList[0] === 'secret' ? 'anthropic' : '';
    },
    spawnDetachedSandbox: (argumentsList) => detachedCommands.push(argumentsList),
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });

  const exitCode = await service.execute(['~/project']);

  assert.equal(exitCode, 0);
  assert.deepEqual(detachedCommands, [[
    'run',
    '--template',
    'docker.io/cloudcliai/sandbox:claude-code',
    '--name',
    'project',
    'claude',
    '/home/user/project',
  ]]);
  assert.deepEqual(waits, [5_000]);
  assert.ok(commands.some((argumentsList) => argumentsList[0] === 'ports'));
});

test('does not spawn when the workspace does not exist', async () => {
  let detachedCalls = 0;
  const service = createSandboxCommandService({
    homeDirectory: '/home/user',
    fileSystem: {
      pathExists: () => false,
    },
    output: { log: () => undefined, error: () => undefined },
    runSandboxCommand: () => '',
    spawnDetachedSandbox: () => {
      detachedCalls += 1;
    },
    wait: async () => undefined,
  });

  const exitCode = await service.execute(['/missing']);

  assert.equal(exitCode, 1);
  assert.equal(detachedCalls, 0);
});

test('environment values reach the sandbox profile as literal values', async () => {
  const commands: string[][] = [];
  const service = createSandboxCommandService({
    homeDirectory: '/home/user',
    fileSystem: { pathExists: () => true },
    output: { log: () => undefined, error: () => undefined },
    runSandboxCommand: (argumentsList) => {
      commands.push(argumentsList);
      return argumentsList[0] === 'secret' ? 'anthropic' : '';
    },
    spawnDetachedSandbox: () => undefined,
    wait: async () => undefined,
  });
  const value = `it's; touch "/tmp/x" $(id) \\n`;

  await service.execute(['/project', '--env', `GREETING=${value}`, '--env', 'PLAIN=1']);

  const script = commands.find((command) => command.at(-1)?.includes('sandbox-persistent.sh'))?.at(-1);
  assert.ok(script);
  if (process.platform === 'win32') return;
  const directory = mkdtempSync(path.join(os.tmpdir(), 'sandbox-env-'));
  try {
    const profile = path.join(directory, 'profile.sh');
    execFileSync('bash', ['-c', script.replace('/etc/sandbox-persistent.sh', profile)]);
    const output = execFileSync('bash', ['-c', `. '${profile}'; printf '%s|%s' "$GREETING" "$PLAIN"`], { encoding: 'utf8' });
    assert.equal(output, `${value}|1`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
