import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createGitRunner } from '../git-process.service.js';

type FakeChild = EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean };

function fakeGit(drive: (child: FakeChild) => void) {
  const spawned: { command: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  let kills = 0;
  const runGit = createGitRunner((command, args, options) => {
    spawned.push({ command, args, env: options.env });
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => { kills += 1; return true; },
    });
    process.nextTick(() => drive(child));
    return child as unknown as ChildProcess;
  });
  return { runGit, spawned, killCount: () => kills };
}

test('output past the limit stops git and rejects when the caller parses it', async () => {
  const { runGit, killCount } = fakeGit((child) => child.stdout.write(Buffer.alloc(2048, 'a')));

  await assert.rejects(
    runGit(['rev-list', 'HEAD'], { maxOutputBytes: 1024 }),
    (error: unknown) => (error as { code?: string }).code === 'GIT_OUTPUT_TOO_LARGE',
  );
  assert.equal(killCount(), 1);
});

test('output past the limit is cut and marked when the caller only shows it', async () => {
  const { runGit, killCount } = fakeGit((child) => child.stdout.write(Buffer.alloc(2048, 'a')));

  const result = await runGit(['show', 'HEAD'], { maxOutputBytes: 1024, allowTruncated: true });

  assert.equal(result.truncated, true);
  assert.equal(result.stdout.length, 1024);
  assert.equal(killCount(), 1);
});

test('error output is bounded too, and is never returned as a cut result', async () => {
  const { runGit, killCount } = fakeGit((child) => child.stderr.write(Buffer.alloc(2048, 'a')));

  await assert.rejects(runGit(['show', 'HEAD'], { maxOutputBytes: 1024, allowTruncated: true }));
  assert.equal(killCount(), 1);
});

test('a command that does not finish is stopped', async () => {
  const { runGit, killCount } = fakeGit(() => undefined);

  await assert.rejects(
    runGit(['rev-parse', 'HEAD'], { timeoutMs: 10 }),
    (error: unknown) => (error as { code?: string }).code === 'GIT_TIMEOUT',
  );
  assert.equal(killCount(), 1);
});

test('a character split over two chunks is decoded once', async () => {
  const bytes = Buffer.from('ş');
  const { runGit } = fakeGit((child) => {
    child.stdout.write(bytes.subarray(0, 1));
    child.stdout.write(bytes.subarray(1));
    child.stdout.on('end', () => child.emit('close', 0));
    child.stdout.end();
  });

  assert.equal((await runGit(['rev-parse', 'HEAD'])).stdout, 'ş');
});

test('git is started by absolute path, with hooks only for commands a user asked for', async () => {
  const { runGit, spawned } = fakeGit((child) => child.emit('close', 0));

  await runGit(['rev-parse', 'HEAD'], { mode: 'read' });
  await runGit(['commit', '-m', 'message'], { mode: 'user' });
  await runGit(['push', 'origin'], { mode: 'unattended' });

  assert.ok(spawned.every(({ command }) => path.isAbsolute(command)));
  const hasHooks = ({ args }: { args: string[] }) => !args.some((arg) => arg.startsWith('core.hooksPath='));
  assert.deepEqual(spawned.map(hasHooks), [false, true, false]);
  assert.ok(spawned.every(({ args }) => args.includes('--literal-pathspecs') && args.includes('core.fsmonitor=false')));
});

test('git answers in English whatever the system language is', async () => {
  const { runGit, spawned } = fakeGit((child) => child.emit('close', 0));

  await runGit(['rev-parse', 'HEAD'], { env: { LANG: 'tr_TR.UTF-8', LC_ALL: 'tr_TR.UTF-8', LANGUAGE: 'tr' } });

  assert.equal(spawned[0].env?.LC_ALL, 'C.UTF-8');
  assert.equal(spawned[0].env?.LANGUAGE, 'C');
});
