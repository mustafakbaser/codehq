import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  AppError,
  isPathInside,
  readRegularFile,
  resolveContainedPath,
  resolveExecutable,
  writeFileNoFollow,
  writeSecretFile,
} from '@/shared/utils.js';

const isWindows = process.platform === 'win32';

async function withDirectories(run: (root: string, outside: string) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'contained-fs-')));
  const root = path.join(base, 'project');
  const outside = path.join(base, 'project-other');
  await mkdir(root);
  await mkdir(outside);
  try {
    await run(root, outside);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const isOutside = (error: unknown) => error instanceof AppError
  && error.code === 'PATH_OUTSIDE_ROOT'
  && error.statusCode === 403;

test('isPathInside compares whole segments', () => {
  assert.equal(isPathInside('/work/app', '/work/app'), true);
  assert.equal(isPathInside('/work/app', '/work/app/..data/x'), true);
  assert.equal(isPathInside('/work/app', '/work/app-old/x'), false);
  assert.equal(isPathInside('/work/app', '/work'), false);
});

test('resolveContainedPath resolves existing and new paths under the root', async () => {
  await withDirectories(async (root) => {
    await writeFile(path.join(root, 'AGENTS.md'), 'x');
    await symlink('AGENTS.md', path.join(root, 'CLAUDE.md'));

    assert.equal(await resolveContainedPath(root, 'AGENTS.md'), path.join(root, 'AGENTS.md'));
    assert.equal(await resolveContainedPath(root, 'a/b/new.txt'), path.join(root, 'a', 'b', 'new.txt'));
    // A link that stays in the project remains editable.
    assert.equal(await resolveContainedPath(root, 'CLAUDE.md'), path.join(root, 'AGENTS.md'));
    assert.equal(
      await resolveContainedPath(root, 'CLAUDE.md', { leaf: 'entry' }),
      path.join(root, 'CLAUDE.md'),
    );
  });
});

test('resolveContainedPath refuses every way out of the root', async () => {
  await withDirectories(async (root, outside) => {
    await writeFile(path.join(outside, 'secret'), 's');
    await symlink(path.join(outside, 'secret'), path.join(root, 'file-link'));
    await symlink(path.join(outside, 'missing'), path.join(root, 'dangling'));
    await symlink(outside, path.join(root, 'dir-link'));
    await symlink('loop', path.join(root, 'loop'));

    for (const target of [
      '../project-other/secret',
      path.join(outside, 'secret'),
      'file-link',
      'dangling',
      'dangling/child',
      'dir-link/secret',
      'dir-link/new/file',
      'loop',
    ]) {
      await assert.rejects(resolveContainedPath(root, target), isOutside, target);
    }
    await assert.rejects(resolveContainedPath(root, 'dir-link/secret', { leaf: 'entry' }), isOutside);
    assert.equal(
      await resolveContainedPath(root, 'dangling', { leaf: 'entry' }),
      path.join(root, 'dangling'),
    );
  });
});

test('readRegularFile bounds the size and refuses special files', async () => {
  await withDirectories(async (root) => {
    const file = path.join(root, 'f');
    await writeFile(file, 'hello');
    assert.equal((await readRegularFile(file, 5)).toString(), 'hello');
    await assert.rejects(readRegularFile(file, 4), { code: 'FILE_TOO_LARGE' });
    await assert.rejects(readRegularFile(root, 100), (error: { code?: string }) =>
      error.code === 'NOT_REGULAR_FILE' || error.code === 'EISDIR');

    if (!isWindows) {
      execFileSync('mkfifo', [path.join(root, 'pipe')]);
      await symlink('/dev/zero', path.join(root, 'zero'));
      await assert.rejects(readRegularFile(path.join(root, 'pipe'), 100), { code: 'NOT_REGULAR_FILE' });
      await assert.rejects(readRegularFile(path.join(root, 'zero'), 100), { code: 'NOT_REGULAR_FILE' });
    }
  });
});

test('writeFileNoFollow does not write through a link', { skip: isWindows }, async () => {
  await withDirectories(async (root, outside) => {
    await writeFile(path.join(outside, 'target'), 'unchanged');
    await symlink(path.join(outside, 'target'), path.join(root, 'link'));
    await assert.rejects(writeFileNoFollow(path.join(root, 'link'), 'x'));
    assert.equal(await readFile(path.join(outside, 'target'), 'utf8'), 'unchanged');

    await writeFileNoFollow(path.join(root, 'plain'), 'one');
    await writeFileNoFollow(path.join(root, 'plain'), '2');
    assert.equal(await readFile(path.join(root, 'plain'), 'utf8'), '2');
    await assert.rejects(writeFileNoFollow(path.join(root, 'plain'), 'x', { exclusive: true }), { code: 'EEXIST' });
  });
});

test('writeSecretFile creates private files and tightens existing ones', { skip: isWindows }, async () => {
  await withDirectories(async (root) => {
    const previousUmask = process.umask(0o022);
    try {
      const nested = path.join(root, 'conf', 'mcp.json');
      await writeSecretFile(nested, 'a');
      assert.equal((await stat(nested)).mode & 0o777, 0o600);
      assert.equal((await stat(path.dirname(nested))).mode & 0o777, 0o700);

      const existing = path.join(root, 'existing.json');
      fs.writeFileSync(existing, 'old', { mode: 0o644 });
      await symlink(existing, path.join(root, 'linked.json'));
      await writeSecretFile(path.join(root, 'linked.json'), 'new');
      assert.equal((await stat(existing)).mode & 0o777, 0o600);
      assert.equal(await readFile(existing, 'utf8'), 'new');
      assert.ok(fs.lstatSync(path.join(root, 'linked.json')).isSymbolicLink());
      assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
    } finally {
      process.umask(previousUmask);
    }
  });
});

test('resolveExecutable ignores relative entries and the excluded project', { skip: isWindows }, async () => {
  await withDirectories(async (root, outside) => {
    const planted = path.join(root, 'node_modules', '.bin');
    await mkdir(planted, { recursive: true });
    await writeFile(path.join(planted, 'tool'), '', { mode: 0o755 });
    await writeFile(path.join(outside, 'tool'), '', { mode: 0o755 });
    await writeFile(path.join(outside, 'data'), '', { mode: 0o644 });
    const env = { PATH: ['.', planted, outside].join(path.delimiter) };

    assert.equal(resolveExecutable('tool', { env, excludeDirectory: root }), path.join(outside, 'tool'));
    assert.equal(resolveExecutable('tool', { env }), path.join(planted, 'tool'));
    assert.equal(resolveExecutable('data', { env }), null);
    assert.equal(resolveExecutable('missing', { env }), null);
  });
});
