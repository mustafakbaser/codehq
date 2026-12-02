import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createWorktree } from '@/modules/worktrees/services/worktree-create.service.js';
import { runGitCommand } from '@/modules/worktrees/services/worktree-git.service.js';
import { listWorktrees } from '@/modules/worktrees/services/worktree-list.service.js';
import { mergeWorktree } from '@/modules/worktrees/services/worktree-merge.service.js';
import { removeWorktree } from '@/modules/worktrees/services/worktree-remove.service.js';

// The developer's own git configuration must not take part.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
});

function createRepository(t: { after(run: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-repository-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repository = path.join(root, 'repository');
  fs.mkdirSync(repository);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(repository, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repository, 'a.txt'), 'one\n');
  git(repository, 'add', '.');
  git(repository, 'commit', '-q', '-m', 'first');
  return { root, repository, git };
}

for (const squash of [false, true]) {
  test(`merging a worktree (squash: ${squash}) takes its branch, not a tag of the same name`, async (t) => {
    const { repository, git } = createRepository(t);
    const { worktreePath } = await createWorktree(
      { projectPath: repository, branch: 'feature/x' },
      { runGit: runGitCommand, fileSystem: { pathExists: async () => false } },
    );
    fs.writeFileSync(path.join(worktreePath, 'feature.txt'), 'feature\n');
    git(worktreePath, 'add', '.');
    git(worktreePath, 'commit', '-q', '-m', 'feature');

    git(repository, 'checkout', '-q', '-b', 'other');
    fs.writeFileSync(path.join(repository, 'tagged.txt'), 'tagged\n');
    git(repository, 'add', '.');
    git(repository, 'commit', '-q', '-m', 'tagged');
    git(repository, 'tag', 'feature/x');
    git(repository, 'checkout', '-q', 'main');

    const listed = await listWorktrees(
      { projectPath: repository },
      { runGit: runGitCommand, getProjectByPath: () => null },
    );
    assert.deepEqual([listed.worktrees[1].ahead, listed.worktrees[1].behind], [1, 0]);

    const result = await mergeWorktree(
      { projectPath: repository, worktreePath, squash, removeAfterMerge: true },
      {
        runGit: runGitCommand,
        removeWorktree: (input) => removeWorktree(input, {
          runGit: runGitCommand,
          projects: { getProjectByPath: () => null, archiveProject: async () => undefined },
        }),
      },
    );

    assert.equal(result.cleanupError, null);
    assert.equal(result.removedWorktree?.branchDeleted, true);
    assert.ok(fs.existsSync(path.join(repository, 'feature.txt')));
    assert.ok(!fs.existsSync(path.join(repository, 'tagged.txt')));
  });
}

test('listing worktrees starts no program from the repository configuration', { skip: process.platform === 'win32' }, async (t) => {
  const { root, repository, git } = createRepository(t);
  const marker = path.join(root, 'ran');
  const program = path.join(root, 'program');
  fs.writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  git(repository, 'config', 'core.fsmonitor', program);
  git(repository, 'config', 'log.showSignature', 'true');
  git(repository, 'config', 'gpg.program', program);

  await listWorktrees({ projectPath: repository }, { runGit: runGitCommand, getProjectByPath: () => null });

  assert.ok(!fs.existsSync(marker));
});

test('a worktree path with a newline stays one entry', { skip: process.platform === 'win32' }, async (t) => {
  const { root, repository, git } = createRepository(t);
  git(repository, 'worktree', 'add', '-q', path.join(root, 'line\nworktree break'), '-b', 'odd');

  const listed = await listWorktrees(
    { projectPath: repository },
    { runGit: runGitCommand, getProjectByPath: () => null },
  );
  assert.deepEqual(listed.worktrees.map((worktree) => worktree.branch), ['main', 'odd']);
});
