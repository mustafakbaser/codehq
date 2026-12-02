import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import * as fileSystem from 'node:fs/promises';
import * as nodeCrypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import spawn from 'cross-spawn';
import express from 'express';

import { createAgentRouter } from '../agent.routes.js';

// The developer's own git configuration must not take part.
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
});

type AgentDependencies = Parameters<typeof createAgentRouter>[0];
type Run = {
  repository: string;
  remote: string;
  git: (...args: string[]) => string;
  /** Runs the agent with `branchName`; `during` is what the agent does to the project. */
  runAgent: (body: Record<string, unknown>, during?: () => void) => Promise<any>;
};

async function withProject(run: (project: Run) => Promise<void>): Promise<void> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-git-')));
  const repository = path.join(root, 'repository');
  // The route requires a GitHub remote; a local path that looks like one keeps the test offline.
  const remote = path.join(root, 'github.com', 'owner', 'repo.git');
  fs.mkdirSync(repository);
  fs.mkdirSync(remote, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  git('init', '-q', '--bare', remote);
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', remote);
  git('commit', '-q', '--allow-empty', '-m', 'first');

  let during: (() => void) | undefined;
  const runProvider = async () => { during?.(); };
  const app = express();
  app.use(express.json());
  app.use('/', createAgentRouter({
    fileSystem,
    crypto: nodeCrypto,
    homeDirectory: () => root,
    spawnProcess: spawn,
    platformMode: true,
    users: { getFirstUser: () => ({ id: 1 }) },
    apiKeys: { validateApiKey: () => undefined },
    githubTokens: { getActiveGithubToken: () => 'token' },
    projects: { createProjectPath: () => ({ outcome: 'created' }), resetSettingsTrust: () => undefined },
    models: { getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'm' }) } as unknown as AgentDependencies['models'],
    sessions: {
      getSessionById: () => null,
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'app-session' }),
    },
    runs: {
      startRun: (() => ({ writer: { send: () => undefined, getSessionId: () => null }, events: [] })) as unknown as AgentDependencies['runs']['startRun'],
      completeRunIfCurrent: () => undefined,
      isProcessing: () => false,
    },
    queryClaude: runProvider, queryCursor: runProvider, queryCodex: runProvider, queryOpenCode: runProvider,
    GithubClient: class {} as unknown as AgentDependencies['GithubClient'],
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run({
      repository,
      remote,
      git,
      runAgent: async (body, agentWork) => {
        during = agentWork;
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ projectPath: repository, message: 'Run', provider: 'codex', stream: false, ...body }),
        });
        return response.json();
      },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const posixOnly = process.platform === 'win32' ? 'hooks of this test are POSIX scripts' : false;

test('the branch and push after a run start no hook the run could write', { skip: posixOnly }, async () => {
  await withProject(async ({ repository, remote, git, runAgent }) => {
    git('config', 'core.hooksPath', 'hooks');
    const body = await runAgent({ branchName: 'feature/x', permissionMode: 'acceptEdits' }, () => {
      fs.mkdirSync(path.join(repository, 'hooks'));
      for (const hook of ['post-checkout', 'pre-push', 'reference-transaction']) {
        fs.writeFileSync(path.join(repository, 'hooks', hook), '#!/bin/sh\ntouch "$(git rev-parse --git-dir)/ran"\n', { mode: 0o755 });
      }
    });

    assert.equal(body.branch.name, 'feature/x');
    assert.equal(git('symbolic-ref', 'HEAD').trim(), 'refs/heads/feature/x');
    assert.equal(git('--git-dir', remote, 'for-each-ref', '--format=%(refname)').trim(), 'refs/heads/feature/x');
    assert.ok(!fs.existsSync(path.join(repository, '.git', 'ran')));
  });
});

test('a restricted run that changes the git configuration is not pushed', async () => {
  await withProject(async ({ remote, git, runAgent }) => {
    const body = await runAgent({ branchName: 'feature/x', permissionMode: 'acceptEdits' }, () => {
      git('config', 'core.sshCommand', 'anything');
    });

    assert.match(body.branch.error, /changed the repository's git configuration/);
    assert.equal(git('--git-dir', remote, 'for-each-ref').trim(), '');
  });
});

test('an unrestricted run may change the configuration; an existing branch is reused next to a tag of its name', async () => {
  await withProject(async ({ remote, git, runAgent }) => {
    git('branch', 'feature/x');
    git('commit', '-q', '--allow-empty', '-m', 'second');
    git('tag', 'feature/x');
    const body = await runAgent({ branchName: 'feature/x' }, () => { git('config', 'example.key', 'value'); });

    assert.equal(body.branch.name, 'feature/x');
    assert.equal(git('symbolic-ref', 'HEAD').trim(), 'refs/heads/feature/x');
    assert.equal(git('--git-dir', remote, 'log', '-1', '--format=%s', 'refs/heads/feature/x').trim(), 'first');
  });
});

test('a branch name that git would read as an option or a forced push is refused', async () => {
  await withProject(async ({ remote, git, runAgent }) => {
    for (const branchName of ['--mirror', '+main', '@', 'a/.b', 'a.lock/b']) {
      assert.match((await runAgent({ branchName })).branch.error, /Invalid branch name/, branchName);
    }
    assert.equal(git('--git-dir', remote, 'for-each-ref').trim(), '');
  });
});
