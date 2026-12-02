import type { ChildProcess, SpawnOptions } from 'node:child_process';

import type { GitCommandResult } from '@/shared/types.js';
import { AppError, GIT_NO_HOOKS_ARGS, GIT_READ_ONLY_ARGS, resolveExecutable } from '@/shared/utils.js';

/**
 * Who asked for the command, which decides what the repository may run:
 * - `read`: inspection. Nothing the repository configures is started.
 * - `user`: a person asked for this commit, merge, checkout or push, so the
 *   repository's hooks and filters run as they would in a terminal.
 * - `unattended`: the server acts on its own after an agent run. No hooks.
 */
type GitRunMode = 'read' | 'user' | 'unattended';

type GitRunOptions = {
  cwd?: string;
  mode?: GitRunMode;
  env?: NodeJS.ProcessEnv;
  /** Resolve with the first `maxOutputBytes` instead of failing. Only for output that is shown, never for output that is parsed. */
  allowTruncated?: boolean;
  maxOutputBytes?: number;
  timeoutMs?: number;
  /** Do not run clean/smudge filters from the repository's own configuration. `read` always behaves this way. */
  ignoreRepositoryFilters?: boolean;
};

type GitRunResult = GitCommandResult & { truncated: boolean };

type GitRunner = (args: string[], options?: GitRunOptions) => Promise<GitRunResult>;

type SpawnProcess = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

// A file list of a large checkout is a few MiB.
const GIT_OUTPUT_BYTE_LIMIT = 32 * 1024 * 1024;
const READ_TIMEOUT_MS = 2 * 60 * 1000;
// Hooks (a test suite before a push) and transfers of large repositories are slow.
const WRITE_TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 5_000;

const USER_ARGS: readonly string[] = ['--literal-pathspecs', '-c', 'core.fsmonitor=false'];

// Filters that only look at their own input and are found on PATH. Without them
// every file of a Git LFS or git-crypt checkout would be shown as modified.
const KNOWN_FILTER_COMMAND = /^(git-lfs (clean|smudge)( --skip)? -- %f|git-lfs filter-process( --skip)?|"?git-crypt"? (clean|smudge)( --key-name=[\w-]+)?)$/;

let resolvedGit: { searchPath: string | undefined; executable: string } | null = null;

/**
 * Absolute path of git, used by the Git, Worktrees, Agent and Plugins modules
 * for every git child: a bare name with a project as working directory would
 * let Windows start a `git.exe` the project ships. POSIX never searches the
 * working directory, so the bare name stays as the fallback there and the spawn
 * reports a missing git as before.
 */
export function resolveGitExecutable(): string {
  const searchPath = process.env.PATH ?? process.env.Path;
  if (resolvedGit && resolvedGit.searchPath === searchPath) {
    return resolvedGit.executable;
  }
  const executable = resolveExecutable('git');
  if (!executable) {
    if (process.platform === 'win32') {
      throw Object.assign(new Error('git was not found on PATH'), { code: 'ENOENT' });
    }
    return 'git';
  }
  resolvedGit = { searchPath, executable };
  return executable;
}

function globalArgs(mode: GitRunMode): readonly string[] {
  if (mode === 'read') return GIT_READ_ONLY_ARGS;
  return mode === 'unattended' ? GIT_NO_HOOKS_ARGS : USER_ARGS;
}

/** Options that keep one read command from starting configured programs. */
function hardenReadArgs(args: string[]): string[] {
  const [subcommand, ...rest] = args;
  const hardened = [subcommand];
  if (subcommand === 'diff' || subcommand === 'show' || subcommand === 'log') {
    hardened.push('--no-ext-diff', '--no-textconv');
  }
  if (subcommand === 'status' || subcommand === 'diff') {
    // Looking for edits inside a submodule runs git with the submodule's own configuration.
    hardened.push('--ignore-submodules=dirty');
  }
  return [...hardened, ...rest];
}

/** Keys of `git config -z` output (`<scope>\0` first with --show-scope) that belong to the repository itself. */
function parseRepositoryFilterConfig(output: string, hasScope: boolean): Map<string, string> {
  const tokens = output.split('\0').filter((token) => token !== '');
  const entries = new Map<string, string>();
  for (let index = 0; index < tokens.length; index += hasScope ? 2 : 1) {
    const scope = hasScope ? tokens[index] : 'local';
    const entry = tokens[hasScope ? index + 1 : index] ?? '';
    if (scope !== 'local' && scope !== 'worktree') {
      continue;
    }
    const separator = entry.indexOf('\n');
    entries.set(
      separator < 0 ? entry : entry.slice(0, separator),
      separator < 0 ? '' : entry.slice(separator + 1),
    );
  }
  return entries;
}

/** Keys that replace the repository's own filter programs with nothing. */
function filterOverrides(entries: Map<string, string>): [string, string][] {
  const keys = [...entries.keys()];
  // `git lfs clean` runs the programs these keys name, also for a filter from the user's own configuration.
  const hasLfsExtension = keys.some((key) => key.toLowerCase().startsWith('lfs.extension.'));
  const filters = new Set<string>(hasLfsExtension ? ['filter.lfs'] : []);
  for (const [key, command] of entries) {
    const filter = /^(filter\..*)\.(clean|smudge|process)$/s.exec(key)?.[1];
    if (filter && !KNOWN_FILTER_COMMAND.test(command)) {
      filters.add(filter);
    }
  }
  return [...filters].flatMap((filter): [string, string][] => [
    [`${filter}.clean`, ''],
    [`${filter}.smudge`, ''],
    [`${filter}.process`, ''],
    // A required filter without a program would make the command fail.
    [`${filter}.required`, 'false'],
  ]);
}

/** Adds configuration for one child. Unlike `-c`, a key may contain `=`, which a filter name can. */
function withConfigOverrides(env: NodeJS.ProcessEnv, overrides: [string, string][]): NodeJS.ProcessEnv {
  const result = { ...env };
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  overrides.forEach(([key, value], index) => {
    result[`GIT_CONFIG_KEY_${existing + index}`] = key;
    result[`GIT_CONFIG_VALUE_${existing + index}`] = value;
  });
  result.GIT_CONFIG_COUNT = String(existing + overrides.length);
  return result;
}

/**
 * Creates the git runner of the Git, Worktrees and Agent modules around a spawn
 * function. Output is bounded while it is read: at the limit, or after the
 * timeout, the child is stopped. A non-zero exit rejects with an error that
 * carries `code`, `stdout` and `stderr`.
 */
export function createGitRunner(spawnProcess: SpawnProcess): GitRunner {
  function start(args: string[], options: GitRunOptions, env: NodeJS.ProcessEnv): Promise<GitRunResult> {
    const mode = options.mode ?? 'read';
    const maxOutputBytes = options.maxOutputBytes ?? GIT_OUTPUT_BYTE_LIMIT;
    const timeoutMs = options.timeoutMs ?? (mode === 'read' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS);
    const commandArgs = [...globalArgs(mode), ...(mode === 'read' ? hardenReadArgs(args) : args)];

    return new Promise((resolve, reject) => {
      const child = spawnProcess(resolveGitExecutable(), commandArgs, {
        cwd: options.cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      const bytes = { stdout: 0, stderr: 0 };
      let settled = false;

      const text = (name: 'stdout' | 'stderr') => Buffer.concat(chunks[name]).toString();
      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        finish();
      };
      const fail = (error: Error, code: unknown) => reject(Object.assign(error, {
        code, stdout: text('stdout'), stderr: text('stderr'),
      }));
      // The answer does not wait for `close`: a hook's own children can hold the pipes open.
      const stop = () => {
        child.kill();
        const forceKill = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
        forceKill.unref();
        child.once('exit', () => clearTimeout(forceKill));
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      const timer = setTimeout(() => settle(() => {
        stop();
        fail(new AppError(`git ${args[0]} took too long and was stopped`, {
          code: 'GIT_TIMEOUT', statusCode: 504,
        }), 'GIT_TIMEOUT');
      }), timeoutMs);

      const collect = (name: 'stdout' | 'stderr') => (data: Buffer | string) => {
        if (settled) return;
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const remaining = maxOutputBytes - bytes[name];
        if (chunk.length <= remaining) {
          bytes[name] += chunk.length;
          chunks[name].push(chunk);
          return;
        }
        chunks[name].push(chunk.subarray(0, remaining));
        settle(() => {
          stop();
          if (options.allowTruncated && name === 'stdout') {
            resolve({ stdout: text('stdout'), stderr: text('stderr'), truncated: true });
            return;
          }
          fail(new AppError(`git ${args[0]} produced too much output`, {
            code: 'GIT_OUTPUT_TOO_LARGE', statusCode: 413,
          }), 'GIT_OUTPUT_TOO_LARGE');
        });
      };
      child.stdout?.on('data', collect('stdout'));
      child.stderr?.on('data', collect('stderr'));

      child.on('error', (error) => settle(() => reject(error)));
      child.on('close', (code) => settle(() => {
        if (code === 0) {
          resolve({ stdout: text('stdout'), stderr: text('stderr'), truncated: false });
          return;
        }
        fail(new Error(`Command failed: git ${args.join(' ')}`), code);
      }));
    });
  }

  async function readFilterConfig(cwd: string | undefined, env: NodeJS.ProcessEnv): Promise<Map<string, string>> {
    const pattern = '^(filter\\..*\\.(clean|smudge|process)|lfs\\..*)$';
    const read = async (scopeArgs: string[], hasScope: boolean) => {
      const { stdout } = await start(['config', ...scopeArgs, '-z', '--get-regexp', pattern], { cwd }, env);
      return parseRepositoryFilterConfig(stdout, hasScope);
    };
    try {
      return await read(['--show-scope'], true);
    } catch (error) {
      const { code } = error as { code?: unknown };
      if (code === 1) return new Map(); // No such key.
      if (code !== 129) throw error;
    }
    // git older than 2.26 does not know --show-scope.
    try {
      return await read(['--local', '--includes'], false);
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return new Map();
      throw error;
    }
  }

  return async (args, options = {}) => {
    const mode = options.mode ?? 'read';
    // Callers read git's messages, which it otherwise translates. The encoding
    // stays UTF-8 for hooks and editors.
    let env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), LC_ALL: 'C.UTF-8', LANGUAGE: 'C' };
    if (mode === 'read' && args[0] === 'status') {
      // A partial clone must not contact its remote, with that remote's programs, because a panel was opened.
      env = { ...env, GIT_NO_LAZY_FETCH: '1' };
    }
    if (options.ignoreRepositoryFilters || (mode === 'read' && (args[0] === 'status' || args[0] === 'diff'))) {
      const overrides = filterOverrides(await readFilterConfig(options.cwd, env));
      if (overrides.length > 0) {
        env = withConfigOverrides(env, overrides);
      }
    }
    return start(args, options, env);
  };
}
