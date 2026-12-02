import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import * as fileSystem from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import spawn from 'cross-spawn';
import express from 'express';

import { createGitRouter } from '@/modules/git/git.routes.js';

// The developer's own git configuration must not take part.
const isolatedGit = {
  GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
};
Object.assign(process.env, isolatedGit);

type Fixture = {
  root: string;
  repository: string;
  git: (...args: string[]) => string;
  write: (name: string, content: string) => void;
  get: (route: string, query?: Record<string, string>) => Promise<{ status: number; body: any }>;
  post: (route: string, body?: Record<string, unknown>) => Promise<{ status: number; body: any }>;
};

async function withRepository(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-routes-')));
  const repository = path.join(root, 'repository');
  fs.mkdirSync(repository);
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  git('init', '-q', '-b', 'main');
  const unexpectedProvider = async (): Promise<never> => { throw new Error('unexpected provider call'); };
  const app = express();
  app.use(express.json());
  app.use('/', createGitRouter({
    fileSystem,
    spawnProcess: spawn,
    resolveProjectPathById: () => repository,
    queryClaude: unexpectedProvider,
    queryCursor: unexpectedProvider,
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const answer = async (response: Response) => ({ status: response.status, body: await response.json() as any });
  try {
    await run({
      root,
      repository,
      git,
      write: (name, content) => {
        fs.mkdirSync(path.dirname(path.join(repository, name)), { recursive: true });
        fs.writeFileSync(path.join(repository, name), content);
      },
      get: async (route, query = {}) =>
        answer(await fetch(`${base}${route}?${new URLSearchParams({ project: 'p', ...query })}`)),
      post: async (route, body = {}) => answer(await fetch(`${base}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ project: 'p', ...body }),
      })),
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const posixOnly = process.platform === 'win32' ? 'file names and scripts of this test are POSIX' : false;

test('reading a repository starts none of the programs its configuration names', { skip: posixOnly }, async (t) => {
  t.mock.method(console, 'error', () => undefined);
  await withRepository(async ({ root, git, write, get }) => {
    write('a.txt', 'one\n');
    write('.gitattributes', '*.txt diff=custom filter=x=y\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');

    const program = (name: string) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, `#!/bin/sh\ntouch '${file}.ran'\n`, { mode: 0o755 });
      return file;
    };
    git('config', 'core.fsmonitor', program('fsmonitor'));
    git('config', 'diff.external', program('external'));
    git('config', 'diff.custom.textconv', program('textconv'));
    git('config', 'diff.custom.command', program('driver'));
    git('config', 'filter.x=y.clean', program('clean'));
    git('config', 'filter.x=y.required', 'true');
    git('config', 'log.showSignature', 'true');
    git('config', 'gpg.program', program('gpg'));
    write('a.txt', 'two\n');

    const status = await get('/status');
    assert.deepEqual(status.body.modified, ['a.txt']);
    const diff = await get('/diff', { file: 'a.txt' });
    assert.match(diff.body.diff, /\+two/);
    const fileWithDiff = await get('/file-with-diff', { file: 'a.txt' });
    assert.equal(fileWithDiff.body.oldContent, 'one\n');
    const commits = await get('/commits');
    assert.equal(commits.body.commits.length, 1);
    const commitDiff = await get('/commit-diff', { commit: commits.body.commits[0].hash });
    assert.match(commitDiff.body.diff, /\+one/);
    const compare = await get('/branch-diff', { base: 'main' });
    assert.deepEqual(compare.body.files, [{ path: 'a.txt', status: 'M' }]);

    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.ran')), []);
  });
});

test('a commit made in the panel still runs the repository\'s hooks', { skip: posixOnly }, async () => {
  await withRepository(async ({ repository, write, post }) => {
    write('a.txt', 'one\n');
    const hook = path.join(repository, '.git', 'hooks', 'post-commit');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\ntouch .git/hook-ran\n', { mode: 0o755 });

    assert.equal((await post('/initial-commit')).body.success, true);
    assert.ok(fs.existsSync(path.join(repository, '.git', 'hook-ran')));
  });
});

test('a file named like a pattern is discarded, staged and committed alone', { skip: posixOnly }, async () => {
  await withRepository(async ({ repository, git, write, post }) => {
    for (const name of ['*', 'a.txt', ':(top)b.txt']) write(name, 'old\n');
    git('--literal-pathspecs', 'add', '*', 'a.txt', ':(top)b.txt');
    git('commit', '-q', '-m', 'first');
    for (const name of ['*', 'a.txt']) write(name, 'new\n');

    assert.equal((await post('/discard', { file: '*' })).status, 200);
    assert.equal(fs.readFileSync(path.join(repository, '*'), 'utf8'), 'old\n');
    assert.equal(fs.readFileSync(path.join(repository, 'a.txt'), 'utf8'), 'new\n');

    write('*', 'new\n');
    write('untracked.txt', 'x\n');
    assert.equal((await post('/stage', { files: ['*'] })).status, 200);
    assert.equal(git('diff', '--cached', '--name-only').trim(), '*');
    assert.equal((await post('/unstage', { files: ['*'] })).status, 200);
    assert.equal(git('diff', '--cached', '--name-only').trim(), '');
    assert.equal((await post('/commit', { message: 'second', files: ['*'] })).status, 200);
    assert.equal(git('show', '--name-only', '--format=', 'HEAD').trim(), '*');
  });
});

test('discard and delete act on the named path only', { skip: posixOnly }, async () => {
  await withRepository(async ({ repository, git, write, post }) => {
    for (const name of ['README.md', 'docs/README.md', 'src/kept.ts', 'a/b.txt', 'a\\b.txt']) write(name, 'old\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    const read = (name: string) => fs.readFileSync(path.join(repository, name), 'utf8');

    write('docs/README.md', 'edited\n');
    assert.equal((await post('/discard', { file: 'README.md' })).status, 400);
    assert.equal(read('docs/README.md'), 'edited\n');

    write('a/b.txt', 'edited\n');
    write('a\\b.txt', 'edited\n');
    assert.equal((await post('/discard', { file: 'a\\b.txt' })).status, 200);
    assert.equal(read('a\\b.txt'), 'old\n');
    assert.equal(read('a/b.txt'), 'edited\n');

    write('src/new.ts', 'x\n');
    assert.equal((await post('/delete-untracked', { file: 'src' })).status, 400);
    assert.equal(read('src/kept.ts'), 'old\n');
    assert.equal((await post('/delete-untracked', { file: 'src/new.ts' })).status, 200);

    write('new-directory/x.ts', 'x\n');
    assert.equal((await post('/delete-untracked', { file: 'new-directory/' })).status, 200);
    assert.ok(!fs.existsSync(path.join(repository, 'new-directory')));
  });
});

test('checkout moves to a branch and never to a file, tag or commit of that name', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  await withRepository(async ({ repository, git, write, post }) => {
    write('a.txt', 'one\n');
    write('notes', 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    git('branch', 'feature');
    git('commit', '-q', '--allow-empty', '-m', 'second');
    git('tag', 'feature');
    git('update-ref', 'refs/remotes/origin/remote-only', 'HEAD');
    git('remote', 'add', 'origin', path.join(repository, '..', 'nowhere'));

    assert.equal((await post('/checkout', { branch: 'feature' })).status, 200);
    assert.equal(git('symbolic-ref', 'HEAD').trim(), 'refs/heads/feature');
    assert.equal(git('log', '-1', '--format=%s', 'HEAD').trim(), 'first');

    assert.equal((await post('/checkout', { branch: 'remote-only' })).status, 200);
    assert.equal(git('symbolic-ref', 'HEAD').trim(), 'refs/heads/remote-only');

    write('notes', 'edited\n');
    assert.equal((await post('/checkout', { branch: 'notes' })).status, 500);
    assert.equal(fs.readFileSync(path.join(repository, 'notes'), 'utf8'), 'edited\n');
    for (const branch of ['v-missing', git('rev-parse', 'HEAD').trim(), '-f', '--detach', '+main', 'a..b', 'x.lock']) {
      assert.equal((await post('/checkout', { branch })).status, 500, branch);
    }
    assert.equal(git('symbolic-ref', 'HEAD').trim(), 'refs/heads/remote-only');
    assert.equal((await post('/create-branch', { branch: '--orphan' })).status, 500);
  });
});

test('publish, push, fetch and pull use the branch, also next to a tag of the same name', async () => {
  await withRepository(async ({ root, git, write, get, post }) => {
    const remote = path.join(root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git('remote', 'add', 'origin', remote);
    write('a.txt', 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    git('tag', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'second');

    const status = await get('/status');
    assert.equal(status.body.branch, 'main');
    assert.equal((await post('/publish', { branch: 'main' })).body.success, true);
    assert.equal(git('--git-dir', remote, 'log', '-1', '--format=%s', 'refs/heads/main').trim(), 'second');

    git('commit', '-q', '--allow-empty', '-m', 'third');
    const remoteStatus = await get('/remote-status');
    assert.deepEqual(
      [remoteStatus.body.remoteBranch, remoteStatus.body.remoteName, remoteStatus.body.ahead, remoteStatus.body.behind],
      ['origin/main', 'origin', 1, 0],
    );
    assert.equal((await post('/push')).body.success, true);
    assert.equal(git('--git-dir', remote, 'log', '-1', '--format=%s', 'refs/heads/main').trim(), 'third');
    assert.equal(git('--git-dir', remote, 'tag').trim(), '');

    git('reset', '-q', '--hard', 'HEAD~1');
    assert.equal((await post('/fetch')).body.success, true);
    const pulled = await post('/pull');
    assert.deepEqual([pulled.body.success, pulled.body.remoteBranch], [true, 'main']);
    assert.equal(git('log', '-1', '--format=%s').trim(), 'third');
  });
});

test('an untracked link is shown as its target and not followed', { skip: posixOnly }, async () => {
  await withRepository(async ({ root, repository, git, write, get }) => {
    write('a.txt', 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'SECRET\n');
    fs.symlinkSync('../secret.txt', path.join(repository, 'link.txt'));

    const diff = await get('/diff', { file: 'link.txt' });
    assert.match(diff.body.diff, /\+\.\.\/secret\.txt/);
    assert.doesNotMatch(diff.body.diff, /SECRET/);
  });
});

test('a very large commit diff is cut while it is read', { timeout: 60_000 }, async () => {
  await withRepository(async ({ git, write, get }) => {
    write('big.txt', 'x'.repeat(99).concat('\n').repeat(120_000));
    git('add', '.');
    git('commit', '-q', '-m', 'big');

    const diff = await get('/commit-diff', { commit: 'HEAD' });
    assert.equal(diff.body.isTruncated, true);
    assert.match(diff.body.diff, /Diff truncated to keep the UI responsive/);
  });
});
