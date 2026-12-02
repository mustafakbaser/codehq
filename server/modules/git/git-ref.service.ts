import { AppError } from '@/shared/utils.js';

import type { createGitRunner } from './git-process.service.js';

type GitRunner = ReturnType<typeof createGitRunner>;

type GitUpstream = {
  /** Full tracking ref, e.g. `refs/remotes/origin/main`. */
  trackingRef: string;
  /** Short form for display, e.g. `origin/main`. */
  shortName: string;
  remoteName: string;
  /** Full ref on the remote, e.g. `refs/heads/main`. */
  remoteRef: string;
};

/**
 * Used by the Git routes for every branch name that reaches git. Accepts the
 * names `git check-ref-format --branch` accepts, within the characters the
 * panel supports. A leading `-` would be read as an option and a leading `+` as
 * a forced refspec.
 */
export function validateBranchName(branch: unknown): string {
  const isValid = typeof branch === 'string'
    && /^[a-zA-Z0-9._/-]+$/.test(branch)
    && !branch.startsWith('-')
    && !branch.endsWith('.')
    && !branch.includes('..')
    && branch !== 'HEAD'
    && branch.split('/').every((component) =>
      component !== '' && !component.startsWith('.') && !component.endsWith('.lock'));
  if (!isValid) {
    throw new AppError('Invalid branch name', { code: 'INVALID_BRANCH_NAME', statusCode: 400 });
  }
  return branch;
}

/**
 * Used by the Git routes to name the checked-out branch. The full ref is read
 * and shortened here: git's own short form is `heads/<name>` when a tag has the
 * same name.
 */
export async function readCurrentBranch(runGit: GitRunner, cwd: string): Promise<string> {
  try {
    // symbolic-ref works even when the repository has no commits.
    const { stdout } = await runGit(['symbolic-ref', 'HEAD'], { cwd });
    const ref = stdout.trim();
    if (ref.startsWith('refs/heads/')) {
      return ref.slice('refs/heads/'.length);
    }
  } catch {
    // Detached HEAD.
  }

  const { stdout } = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
  return stdout.trim();
}

/**
 * Used by the Git routes to find what a branch pulls from and pushes to; null
 * when no upstream is configured or its tracking ref is gone.
 */
export async function readUpstream(runGit: GitRunner, cwd: string, branch: string): Promise<GitUpstream | null> {
  const format = '%(refname)%00%(upstream)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track)';
  const { stdout } = await runGit(['for-each-ref', `--format=${format}`, `refs/heads/${branch}`], { cwd });
  for (const line of stdout.split('\n')) {
    const [refName, trackingRef, shortName, remoteName, remoteRef, track] = line.split('\0');
    if (refName === `refs/heads/${branch}` && trackingRef && shortName && remoteName && remoteRef && track !== '[gone]') {
      return { trackingRef, shortName, remoteName, remoteRef };
    }
  }
  return null;
}
