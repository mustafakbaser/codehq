import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findProviderSkillMarkdownFiles, validateWorkspacePath, WORKSPACES_ROOT } from '@/shared/utils.js';

test('a new workspace below a link out of the workspace root is refused', async () => {
  const inside = await mkdtemp(path.join(await realpath(WORKSPACES_ROOT), '.workspace-path-test-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'workspace-path-outside-'));
  try {
    await symlink(outside, path.join(inside, 'link'));
    assert.equal((await validateWorkspacePath(path.join(inside, 'link', 'new', 'deeper'))).valid, false);
    assert.equal((await validateWorkspacePath(path.join(inside, 'new', 'deeper'))).valid, true);
  } finally {
    await rm(inside, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('recursive skill discovery visits each linked directory once', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'skill-loop-')));
  try {
    await mkdir(path.join(root, 'a'));
    await symlink('..', path.join(root, 'a', 'one'));
    await symlink('..', path.join(root, 'a', 'two'));
    await writeFile(path.join(root, 'a', 'SKILL.md'), '---\nname: x\n---\n');
    assert.deepEqual(await findProviderSkillMarkdownFiles(root, { recursive: true }), [path.join(root, 'a', 'SKILL.md')]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
