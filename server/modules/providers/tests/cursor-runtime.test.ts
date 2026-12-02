import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { cursorRuntime } from '@/modules/providers/list/cursor/cursor-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * Runs the Cursor runtime against a fake `cursor-agent` that records its
 * arguments. Without `--trust` or `-f` it can refuse the folder the way the
 * real CLI does, on stderr or stdout.
 */

type FakeCli = { refuse?: 'stderr' | 'stdout' };

const REFUSAL = 'Workspace Trust Required. Pass --trust, --yolo, or -f if you trust this directory';

const context: ProviderRuntimeContext = {
  resolveProviderSessionId: () => null,
  resolveResumeModel: async () => undefined,
  getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
  normalizeMessage: () => [],
  isProviderInstalled: async () => true,
  isProjectSettingsTrusted: async () => false,
};

async function runCursor(options: AnyRecord, { refuse }: FakeCli = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-runtime-'));
  const logPath = path.join(directory, 'calls.log');
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const previousPath = process.env[pathKey];

  await writeFile(path.join(directory, 'cursor-agent.cjs'), `
    const args = process.argv.slice(2);
    require('node:fs').appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
    if (${JSON.stringify(refuse ?? null)} && !args.includes('--trust') && !args.includes('-f')) {
      process[${JSON.stringify(refuse ?? 'stderr')}].write(${JSON.stringify(`${REFUSAL}\n`)});
      process.exitCode = 1;
    } else {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success' }) + '\\n');
    }
  `, 'utf8');
  if (process.platform === 'win32') {
    await writeFile(path.join(directory, 'cursor-agent.cmd'), '@echo off\r\nnode "%~dp0cursor-agent.cjs" %*\r\n', 'utf8');
  } else {
    const commandPath = path.join(directory, 'cursor-agent');
    await writeFile(commandPath, '#!/bin/sh\nexec node "$(dirname "$0")/cursor-agent.cjs" "$@"\n', 'utf8');
    await chmod(commandPath, 0o755);
  }
  process.env[pathKey] = `${directory}${path.delimiter}${previousPath ?? ''}`;

  const sent: NormalizedMessage[] = [];
  try {
    const outcome = await cursorRuntime.run(
      'hello',
      { sessionId: 'app-cursor', cwd: directory, ...options },
      { send: (message) => { sent.push(message as NormalizedMessage); }, userId: null },
      context,
    ).then(() => 'resolved', () => 'rejected');
    const calls = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
    const errors = sent.filter((message) => message.kind === 'error').map((message) => String(message.content));
    return { outcome, calls, errors, completes: sent.filter((message) => message.kind === 'complete').length };
  } finally {
    process.env[pathKey] = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
}

for (const refuse of ['stderr', 'stdout'] as const) {
  test(`a trust refusal on ${refuse} is reported, not answered, when permissions were not skipped`, async () => {
    for (const permissionMode of ['default', 'acceptEdits', 'plan']) {
      const { outcome, calls, errors, completes } = await runCursor({ permissionMode }, { refuse });
      assert.equal(outcome, 'rejected');
      assert.equal(calls.length, 1, 'no second start');
      assert.equal(calls[0].includes('--trust'), false);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /Shell tab.*cursor-agent/);
      assert.equal(completes, 1);
    }
  });
}

test('a run started with permissions bypassed may trust the folder', async () => {
  const { outcome, calls, errors } = await runCursor({ permissionMode: 'bypassPermissions' }, { refuse: 'stderr' });
  assert.equal(outcome, 'resolved');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].includes('--trust'), true);
  assert.deepEqual(errors, []);
});

test('skip permissions adds -f, and plan or a text-only run never does', async () => {
  const toolsSettings = { skipPermissions: true, disallowedCommands: [] };
  const flagsOf = async (options: AnyRecord, cli: FakeCli = {}) => (await runCursor(options, cli)).calls.flat();

  assert.ok((await flagsOf({ permissionMode: 'default', toolsSettings })).includes('-f'));
  assert.ok((await flagsOf({ skipPermissions: true })).includes('-f'));
  for (const options of [
    { permissionMode: 'plan', toolsSettings, skipPermissions: true },
    { textOnly: true, skipPermissions: true, permissionMode: 'bypassPermissions' },
  ]) {
    const flags = await flagsOf(options, { refuse: 'stderr' });
    assert.equal(flags.includes('-f'), false);
    assert.equal(flags.includes('--trust'), false);
  }
});

test('blocked shell commands win over skip permissions, and the run says so', async () => {
  const toolsSettings = { skipPermissions: true, disallowedCommands: ['Shell(rm)'] };
  const { outcome, calls, errors } = await runCursor({ permissionMode: 'default', toolsSettings, skipPermissions: true });
  assert.equal(outcome, 'resolved');
  assert.equal(calls.flat().includes('-f'), false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /blocked shell commands/);
});
