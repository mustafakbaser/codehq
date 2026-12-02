// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution (same choice as routes/git.js).
import spawn from 'cross-spawn';

import { createGitRunner } from '@/modules/git/index.js';
import type { GitCommandResult, GitCommandRunner, WorktreePorcelainEntry } from '@/shared/types.js';
import { AppError, normalizeProjectPath } from '@/shared/utils.js';

const runGit = createGitRunner(spawn);

/** Commands that only inspect; they run for a panel that is merely open. */
function isInspection(args: string[]): boolean {
  const [subcommand, action] = args;
  return subcommand === 'status' || subcommand === 'diff' || subcommand === 'log'
    || subcommand === 'rev-list' || subcommand === 'rev-parse'
    || (subcommand === 'worktree' && action === 'list')
    || (subcommand === 'branch' && action === '--list');
}

/**
 * Default `GitCommandRunner`: runs `git <args>` in `cwd` and captures output.
 * Rejects with an `AppError` carrying git's stderr when the command fails, so
 * callers (and ultimately the API client) see the real git diagnostic.
 */
export async function runGitCommand(args: string[], cwd: string): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await runGit(args, { cwd, mode: isInspection(args) ? 'read' : 'user' });
    return { stdout, stderr };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    const failure = error as Error & { code?: unknown; stdout?: string; stderr?: string };
    // A command that ran and failed has an exit code (null after a signal) and its output.
    if (failure.stderr === undefined) {
      throw new AppError(`Failed to run git: ${failure.message}`, {
        code: 'GIT_SPAWN_FAILED',
        statusCode: 500,
      });
    }
    throw new AppError(`git ${args.join(' ')} failed`, {
      code: 'GIT_COMMAND_FAILED',
      statusCode: 500,
      details: (failure.stderr || failure.stdout || '').trim(),
    });
  }
}

/**
 * Defense-in-depth branch-name validation (mirrors routes/git.js), tightened to
 * also reject the leading-dash / lone-dot forms git itself refuses.
 */
export function validateWorktreeBranchName(branch: string): string {
  const trimmed = branch.trim();
  const components = trimmed.split('/');
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed === 'HEAD' ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    components.some((component) =>
      component.startsWith('.') || component.toLowerCase().endsWith('.lock')) ||
    !/^[a-zA-Z0-9._/-]+$/.test(trimmed)
  ) {
    throw new AppError('Invalid branch name', {
      code: 'INVALID_BRANCH_NAME',
      statusCode: 400,
    });
  }
  return trimmed;
}

/**
 * Parses `git worktree list --porcelain` output, with or without `-z`. Entries
 * are separated by an empty line; the first entry is always the main worktree.
 * With `-z` a line ends with NUL, so a path that contains a newline stays one
 * path. Paths come back with forward slashes even on Windows, so they are
 * normalized here for stable comparisons against DB-stored project paths.
 */
export function parseWorktreeListPorcelain(output: string): WorktreePorcelainEntry[] {
  const entries: WorktreePorcelainEntry[] = [];
  let current: WorktreePorcelainEntry | null = null;

  const flush = () => {
    if (current) {
      entries.push(current);
      current = null;
    }
  };

  const isNulTerminated = output.includes('\0');
  for (const rawLine of output.split(isNulTerminated ? '\0' : '\n')) {
    const line = isNulTerminated ? rawLine : rawLine.trimEnd();
    if (!line) {
      flush();
      continue;
    }

    if (line.startsWith('worktree ')) {
      flush();
      current = {
        path: normalizeProjectPath(line.slice('worktree '.length)),
        headSha: null,
        branch: null,
        isDetached: false,
        isLocked: false,
        isPrunable: false,
      };
      continue;
    }

    if (!current) {
      continue;
    }

    if (line.startsWith('HEAD ')) {
      current.headSha = line.slice('HEAD '.length).trim() || null;
    } else if (line.startsWith('branch ')) {
      // Porcelain reports the full ref, e.g. "branch refs/heads/feature/x".
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim() || null;
    } else if (line === 'detached') {
      current.isDetached = true;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.isLocked = true;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.isPrunable = true;
    }
  }

  flush();
  return entries;
}

/**
 * Lists the repository's worktrees (main worktree first) for the repo that
 * contains `projectPath`. Throws a 400 `AppError` when the directory is not
 * inside a git repository.
 */
export async function listWorktreePorcelainEntries(
  projectPath: string,
  runGit: GitCommandRunner,
): Promise<WorktreePorcelainEntry[]> {
  const notARepository = (error: unknown) => new AppError('Not a git repository', {
    code: 'NOT_A_GIT_REPOSITORY',
    statusCode: 400,
    details: error instanceof AppError ? error.details : String(error),
  });

  let output: string;
  try {
    ({ stdout: output } = await runGit(['worktree', 'list', '--porcelain', '-z'], projectPath));
  } catch (error) {
    // git older than 2.36 answers an unknown `-z` with its usage text.
    if (!(error instanceof AppError) || !/usage: git worktree/.test(String(error.details))) {
      throw notARepository(error);
    }
    try {
      ({ stdout: output } = await runGit(['worktree', 'list', '--porcelain'], projectPath));
    } catch (fallbackError) {
      throw notARepository(fallbackError);
    }
  }

  const entries = parseWorktreeListPorcelain(output);
  if (entries.length === 0) {
    throw new AppError('No worktrees found for repository', {
      code: 'WORKTREE_LIST_EMPTY',
      statusCode: 500,
    });
  }

  return entries;
}

/**
 * Finds the worktree entry matching `worktreePath` (normalized comparison).
 * Throws a 404 `AppError` when the path is not a registered worktree of the
 * repository — this is the guard that stops arbitrary paths reaching git.
 */
export function findWorktreeEntryByPath(
  entries: WorktreePorcelainEntry[],
  worktreePath: string,
): WorktreePorcelainEntry {
  const normalized = normalizeProjectPath(worktreePath);
  const comparable = (value: string) =>
    process.platform === 'win32' ? value.toLowerCase() : value;

  const match = entries.find((entry) => comparable(entry.path) === comparable(normalized));
  if (!match) {
    throw new AppError('Path is not a worktree of this repository', {
      code: 'WORKTREE_NOT_FOUND',
      statusCode: 404,
    });
  }

  return match;
}

/**
 * Counts dirty paths (`git status --porcelain`) inside one worktree. Status
 * failures propagate so callers never mistake an unreadable worktree for clean.
 */
export async function countChangedFiles(
  worktreePath: string,
  runGit: GitCommandRunner,
): Promise<number> {
  const { stdout } = await runGit(['status', '--porcelain'], worktreePath);
  return stdout.split('\n').filter((line) => line.trim().length > 0).length;
}

/**
 * Whether `branch` is a local branch. Used by the create workflow, which must
 * name local branches by their full ref.
 */
export async function localBranchExists(
  repositoryRoot: string,
  branch: string,
  runGit: GitCommandRunner,
): Promise<boolean> {
  const { stdout } = await runGit(['branch', '--list', '--format=%(refname)', branch], repositoryRoot);
  return stdout.split('\n').some((line) => line.trim() === `refs/heads/${branch}`);
}
