import { lstat, readlink } from 'node:fs/promises';

import { AppError, readRegularFile, resolveContainedPath } from '@/shared/utils.js';

import type { createGitRunner } from './git-process.service.js';

type GitRunner = ReturnType<typeof createGitRunner>;

const DIFF_FILE_BYTE_LIMIT = 8 * 1024 * 1024;
const EDITOR_FILE_BYTE_LIMIT = 32 * 1024 * 1024;

/**
 * Used by the Git routes for discard and delete: the porcelain status of exactly
 * this path, or null. A path that only contains changes (a directory with one
 * untracked file) has no status of its own, so it can never be deleted whole.
 */
export async function readExactFileStatus(
  runGit: GitRunner,
  repositoryRootPath: string,
  filePath: string,
): Promise<string | null> {
  const { stdout } = await runGit(
    ['status', '--porcelain=v1', '-z', '--', filePath],
    { cwd: repositoryRootPath },
  );
  const entries = stdout.split('\0').filter(Boolean);
  if (entries.length !== 1) {
    return null;
  }
  const status = entries[0].slice(0, 2);
  const reportedPath = entries[0].slice(3);
  const withoutSlash = (value: string) => value.replace(/\/$/, '');
  return withoutSlash(reportedPath) === withoutSlash(filePath) ? status : null;
}

/**
 * Used by the Git routes to show an untracked file as additions. A link is shown
 * as its target, as git would store it, and is not followed.
 */
export async function readUntrackedFileForDiff(repositoryRootPath: string, filePath: string): Promise<string> {
  const absolutePath = await resolveContainedPath(repositoryRootPath, filePath, { leaf: 'entry' });
  if ((await lstat(absolutePath)).isSymbolicLink()) {
    return readlink(absolutePath);
  }
  return (await readRegularFile(absolutePath, DIFF_FILE_BYTE_LIMIT)).toString('utf-8');
}

/**
 * Used by the Git routes for the diff editor, which saves what it was given: the
 * whole file or an error, never a part.
 */
export async function readFileForEditor(repositoryRootPath: string, filePath: string): Promise<string> {
  const absolutePath = await resolveContainedPath(repositoryRootPath, filePath);
  return (await readRegularFile(absolutePath, EDITOR_FILE_BYTE_LIMIT)).toString('utf-8');
}

/**
 * Used by the commit message service: the start of an untracked file, or null
 * for anything that is not a regular file inside the repository.
 */
export async function readUntrackedFileExcerpt(
  repositoryRootPath: string,
  filePath: string,
  maxCharacters: number,
): Promise<string | null> {
  try {
    const absolutePath = await resolveContainedPath(repositoryRootPath, filePath, { leaf: 'entry' });
    if (!(await lstat(absolutePath)).isFile()) {
      return null;
    }
    return (await readRegularFile(absolutePath, DIFF_FILE_BYTE_LIMIT)).toString('utf-8').slice(0, maxCharacters);
  } catch (error) {
    if (error instanceof AppError) {
      return null;
    }
    throw error;
  }
}
