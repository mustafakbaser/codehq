import type { ChildProcess, SpawnOptions } from 'node:child_process';

import { createGitRunner } from '@/modules/git/index.js';

type SpawnProcess = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

type AgentBranchInput = {
  projectPath: string;
  branch: string;
  /** The repository's own configuration before a restricted run, see `readRepositoryConfig`; null for a run that could change anything. */
  configBeforeRun: string | null;
};

// Keys that git writes for a new branch, that name no program, or that the
// commands below override (a package install may set core.hooksPath).
const IGNORED_CONFIG_KEY = /^(branch|user|color|advice)\.|^core\.(hookspath|fsmonitor)$/;

function errorOutput(error: unknown): string {
  const { stderr, message } = error as { stderr?: string; message?: string };
  return stderr || message || String(error);
}

/**
 * Git operations of the Agent routes. They run without a person asking for the
 * exact command, in a directory an agent has just worked in. After a restricted
 * run no repository hook is started: it would run outside the sandbox the agent
 * was given. An unrestricted run could start anything itself, so there hooks
 * keep working (Git LFS uploads its objects from one).
 */
export function createAgentGit(spawnProcess: SpawnProcess) {
  const runGit = createGitRunner(spawnProcess);

  async function readRepositoryConfig(projectPath: string): Promise<string> {
    const list = async (scopeArgs: string[], tokensPerEntry: 1 | 2) => {
      const { stdout } = await runGit(['config', ...scopeArgs, '-z', '--list'], { cwd: projectPath });
      const tokens = stdout.split('\0').filter(Boolean);
      const entries: string[] = [];
      for (let index = 0; index < tokens.length; index += tokensPerEntry) {
        const entry = tokens[index + tokensPerEntry - 1] ?? '';
        const isOwn = tokensPerEntry === 1 || tokens[index] === 'local' || tokens[index] === 'worktree';
        if (isOwn && !IGNORED_CONFIG_KEY.test(entry.split('\n', 1)[0])) {
          entries.push(entry);
        }
      }
      return entries.sort().join('\0');
    };
    try {
      return await list(['--show-scope'], 2);
    } catch (error) {
      // git older than 2.26 does not know --show-scope.
      if ((error as { code?: unknown }).code !== 129) throw error;
      return list(['--local', '--includes'], 1);
    }
  }

  return {
    /**
     * The repository's own configuration in a comparable form. Read before a
     * restricted run whose branch is pushed afterwards: besides hooks, a
     * configuration can name programs (ssh command, credential helper) and
     * remotes that the push would use.
     */
    readRepositoryConfig,

    async readRemoteUrl(projectPath: string): Promise<string> {
      try {
        const { stdout } = await runGit(['config', '--get', 'remote.origin.url'], { cwd: projectPath });
        return stdout.trim();
      } catch (error) {
        throw new Error(`Failed to get git remote: ${errorOutput(error)}`);
      }
    },

    async readCommitMessages(projectPath: string, limit: number): Promise<string[]> {
      try {
        const { stdout } = await runGit(['log', `-${limit}`, '--pretty=format:%s'], { cwd: projectPath });
        return stdout.trim().split('\n').filter((message) => message.length > 0);
      } catch (error) {
        throw new Error(`Failed to get commit messages: ${errorOutput(error)}`);
      }
    },

    async clone(cloneUrl: string, directory: string, env: NodeJS.ProcessEnv): Promise<void> {
      try {
        await runGit(['clone', '--depth', '1', '--', cloneUrl, directory], { mode: 'user', env });
      } catch (error) {
        throw new Error(`Git clone failed: ${errorOutput(error)}`);
      }
    },

    /** Creates the branch, or moves to it when it exists, and pushes it to origin. */
    async createAndPushBranch({ projectPath, branch, configBeforeRun }: AgentBranchInput): Promise<void> {
      const isRestricted = configBeforeRun !== null;
      if (isRestricted && await readRepositoryConfig(projectPath) !== configBeforeRun) {
        throw new Error('The run changed the repository\'s git configuration. Review it and push the branch yourself.');
      }
      const options = {
        cwd: projectPath,
        mode: isRestricted ? 'unattended' as const : 'user' as const,
        ignoreRepositoryFilters: isRestricted,
      };

      try {
        await runGit(['checkout', '-b', branch], options);
      } catch (error) {
        const output = errorOutput(error);
        if (!output.includes('already exists')) {
          throw new Error(`Failed to create branch: ${output}`);
        }
        try {
          await runGit(['switch', branch], options);
        } catch (switchError) {
          throw new Error(`Failed to checkout existing branch: ${errorOutput(switchError)}`);
        }
      }

      try {
        await runGit(['push', '-u', '--', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], options);
      } catch (error) {
        const output = errorOutput(error);
        // The branch exists on the remote with other commits: it is used as it is.
        if (!output.includes('already exists') && !output.includes('up-to-date')) {
          throw new Error(`Failed to push branch: ${output}`);
        }
      }
    },
  };
}
