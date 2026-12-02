import { access, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution.
import spawn from 'cross-spawn';

import { githubTokensDb, projectsDb } from '@/modules/database/index.js';
import { createProject } from '@/modules/projects/services/project-management.service.js';
import type { WorkspacePathValidationResult } from '@/shared/types.js';
import { AppError, validateWorkspacePath } from '@/shared/utils.js';

type CloneProjectInput = {
  workspacePath: string;
  githubUrl: string;
  githubTokenId?: number | null;
  newGithubToken?: string | null;
  userId: number | string;
};

type CloneCompletePayload = {
  project: Record<string, unknown>;
  message: string;
};

type CloneProjectEventHandlers = {
  onProgress: (message: string) => void;
  onComplete: (payload: CloneCompletePayload) => void;
};

type GitCloneProcess = {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: 'close', listener: (code: number | null) => void): void;
  on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): void;
  kill(): void;
};

type CloneProjectDependencies = {
  validatePath: (requestedPath: string) => Promise<WorkspacePathValidationResult>;
  ensureDirectory: (directoryPath: string) => Promise<void>;
  pathExists: (targetPath: string) => Promise<boolean>;
  /** Creates a directory of this run's own beside the final location. */
  createStagingDirectory: (parentPath: string) => Promise<string>;
  movePath: (sourcePath: string, targetPath: string) => Promise<void>;
  removePath: (targetPath: string) => Promise<void>;
  getGithubTokenById: (
    tokenId: number,
    userId: number,
  ) => Promise<{ github_token: string } | null>;
  spawnGitClone: (
    cloneUrl: string,
    clonePath: string,
    environment: NodeJS.ProcessEnv,
  ) => GitCloneProcess;
  registerProject: (projectPath: string, customName: string) => Promise<{ project: Record<string, unknown> }>;
  logError: (message: string, error: unknown) => void;
};

export type CloneProjectOperation = {
  waitForCompletion: Promise<void>;
  cancel: () => void;
};

async function defaultPathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }

    throw error;
  }
}

/**
 * Windows refuses to move a directory while a scanner still holds one of its new
 * files open; that passes within moments.
 */
async function defaultMovePath(sourcePath: string, targetPath: string): Promise<void> {
  for (let attemptsLeft = process.platform === 'win32' ? 10 : 0; ; attemptsLeft -= 1) {
    try {
      await rename(sourcePath, targetPath);
      return;
    } catch (error) {
      if (attemptsLeft <= 0 || (error as NodeJS.ErrnoException).code !== 'EPERM') {
        throw error;
      }
      await delay(200);
    }
  }
}

/**
 * The only origin the credential helper answers for. The token is a GitHub
 * token; a helper that answered every challenge would hand it to whatever
 * host the clone URL names — and over plain http, in the clear.
 */
const GITHUB_TOKEN_CREDENTIAL_SCOPE = 'credential.https://github.com.helper';

/**
 * The transports a clone may use. Git's own default also lets a URL name a local
 * repository or an external helper program.
 */
const ALLOWED_GIT_PROTOCOLS = 'https:http:ssh';

/**
 * Builds the environment the clone runs in. The token never goes into the
 * clone URL: git echoes that URL on stderr (which is the SSE progress stream),
 * it sits in the process argv (readable through /proc) and it is written to the
 * cloned repo's `.git/config` as the remote. Instead env-only config points git
 * at a credential helper that reads the token from its own environment, so no
 * channel git exposes carries it. The empty first helper entry clears any
 * helper configured on the machine so a credential stored there cannot shadow
 * the one the user selected; the helper itself is scoped to github.com over
 * https, so a clone from any other host gets no credential at all.
 */
function buildGitCloneEnvironment(githubToken: string | null): NodeJS.ProcessEnv {
  const environment = {
    ...process.env,
    GIT_ALLOW_PROTOCOL: ALLOWED_GIT_PROTOCOLS,
    GIT_TERMINAL_PROMPT: '0',
  };
  if (!githubToken) {
    return environment;
  }

  return {
    ...environment,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: GITHUB_TOKEN_CREDENTIAL_SCOPE,
    GIT_CONFIG_VALUE_1: '!f() { echo username=x-access-token; echo "password=$CLOUDCLI_GITHUB_TOKEN"; }; f',
    CLOUDCLI_GITHUB_TOKEN: githubToken,
  };
}

function resolveCloneFailureMessage(lastError: string): string {
  if (lastError.includes('Authentication failed') || lastError.includes('could not read Username')) {
    return 'Authentication failed. Please check your credentials.';
  }

  if (lastError.includes('Repository not found')) {
    return 'Repository not found. Please check the URL and ensure you have access.';
  }

  if (lastError.includes('already exists')) {
    return 'Directory already exists';
  }

  return lastError || 'Git clone failed';
}

function resolveErrorMessage(error: unknown): string {
  if (error instanceof AppError) {
    return error.message;
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }

  return 'Unexpected error';
}

const defaultDependencies: CloneProjectDependencies = {
  validatePath: validateWorkspacePath,
  ensureDirectory: async (directoryPath: string): Promise<void> => {
    await mkdir(directoryPath, { recursive: true });
  },
  pathExists: defaultPathExists,
  createStagingDirectory: (parentPath: string): Promise<string> =>
    mkdtemp(path.join(parentPath, '.codehq-clone-')),
  movePath: defaultMovePath,
  removePath: async (targetPath: string): Promise<void> => {
    await rm(targetPath, { recursive: true, force: true });
  },
  getGithubTokenById: async (
    tokenId: number,
    userId: number,
  ): Promise<{ github_token: string } | null> => {
    const tokenRow = githubTokensDb.getGithubTokenById(userId, tokenId) as
      | { github_token: string }
      | null;
    return tokenRow;
  },
  spawnGitClone: (
    cloneUrl: string,
    clonePath: string,
    environment: NodeJS.ProcessEnv,
  ): GitCloneProcess =>
    spawn('git', ['clone', '--progress', '--', cloneUrl, clonePath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: environment,
    }) as unknown as GitCloneProcess,
  registerProject: async (
    projectPath: string,
    customName: string,
  ): Promise<{ project: Record<string, unknown> }> => {
    // A path still registered from an earlier folder must not hand its trust
    // to what was just cloned there.
    projectsDb.resetSettingsTrust(projectPath);
    return createProject({
      projectPath,
      customName,
    }) as Promise<{ project: Record<string, unknown> }>;
  },
  logError: (message: string, error: unknown): void => {
    console.error(message, error);
  },
};

/**
 * Whether a clone URL embeds a credential: any password, or a username on an
 * http(s) URL. An SSH URL's `git@` is a login name, not a secret.
 */
function carriesCredentials(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // scp-like `git@github.com:org/repo.git` and bare paths are not URLs;
    // an scp-like user is an SSH login, which is not a credential.
    return false;
  }
  if (parsed.password) {
    return true;
  }
  return Boolean(parsed.username) && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
}

/** `[user@]host:path`. A one-letter host is a Windows drive, `host::` names a helper. */
const SCP_LIKE_URL = /^(?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]+:(?![:-]|\/\/)[^\s\x00-\x1f]+$/;

/** Whether git would reach the repository over https, http or ssh. */
function isSupportedCloneUrl(url: string): boolean {
  if (!/^(?:https?|ssh):\/\//i.test(url)) {
    return SCP_LIKE_URL.test(url);
  }
  try {
    const { hostname, username } = new URL(url);
    // ssh would read a host or login that starts with a dash as an option.
    return hostname !== '' && !hostname.startsWith('-') && !username.startsWith('-');
  } catch {
    // A URL the parser rejects (a bad port, a space in the host) is one curl
    // rejects too, but only after git has carried it, and any credential in
    // it, on its command line.
    return false;
  }
}

/** The directory name git would pick, or `null` when the URL yields none that is safe to create. */
function readRepositoryName(url: string): string | null {
  const name = url.replace(/\/+$/, '').replace(/\.git$/, '').split(/[/:]/).pop() ?? '';
  return /^\.*$/.test(name) || /[<>"\\|?*\x00-\x1f]/.test(name) ? null : name;
}

export async function startCloneProject(
  input: CloneProjectInput,
  handlers: CloneProjectEventHandlers,
  dependencyOverrides: Partial<CloneProjectDependencies> = {},
): Promise<CloneProjectOperation> {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const normalizedWorkspacePath = input.workspacePath.trim();
  const normalizedGithubUrl = input.githubUrl.trim();

  if (!normalizedWorkspacePath) {
    throw new AppError('workspacePath and githubUrl are required', {
      code: 'WORKSPACE_PATH_REQUIRED',
      statusCode: 400,
    });
  }

  if (!normalizedGithubUrl) {
    throw new AppError('workspacePath and githubUrl are required', {
      code: 'GITHUB_URL_REQUIRED',
      statusCode: 400,
    });
  }

  const invalidUrlError = () => new AppError('Invalid githubUrl', {
    code: 'INVALID_GITHUB_URL',
    statusCode: 400,
  });

  if (normalizedGithubUrl.startsWith('-') || !isSupportedCloneUrl(normalizedGithubUrl)) {
    throw invalidUrlError();
  }

  if (carriesCredentials(normalizedGithubUrl)) {
    // The token field is the only way in: a credential in the URL would ride
    // git's argv, its stderr and the clone's `.git/config`.
    throw new AppError('Put the token in the token field, not in the URL', {
      code: 'GITHUB_URL_CARRIES_CREDENTIALS',
      statusCode: 400,
    });
  }

  const repoName = readRepositoryName(normalizedGithubUrl);
  if (!repoName) {
    throw invalidUrlError();
  }

  const pathValidation = await dependencies.validatePath(normalizedWorkspacePath);
  if (!pathValidation.valid || !pathValidation.resolvedPath) {
    throw new AppError(pathValidation.error || 'Invalid workspace path', {
      code: 'INVALID_PROJECT_PATH',
      statusCode: 400,
    });
  }

  const absolutePath = pathValidation.resolvedPath;
  await dependencies.ensureDirectory(absolutePath);

  let githubToken: string | null = null;
  if (typeof input.githubTokenId === 'number') {
    const numericUserId =
      typeof input.userId === 'number' ? input.userId : Number.parseInt(String(input.userId), 10);
    if (Number.isNaN(numericUserId)) {
      throw new AppError('Authenticated user is required', {
        code: 'AUTHENTICATION_REQUIRED',
        statusCode: 401,
      });
    }

    const token = await dependencies.getGithubTokenById(input.githubTokenId, numericUserId);
    if (!token) {
      throw new AppError('GitHub token not found', {
        code: 'GITHUB_TOKEN_NOT_FOUND',
        statusCode: 404,
      });
    }

    githubToken = token.github_token;
  } else if (input.newGithubToken && input.newGithubToken.trim().length > 0) {
    githubToken = input.newGithubToken.trim();
  }

  const clonePath = path.join(absolutePath, repoName);
  const requireFreeTarget = async () => {
    if (await dependencies.pathExists(clonePath)) {
      throw new AppError(
        `Directory "${repoName}" already exists. Please choose a different location or remove the existing directory.`,
        {
          code: 'CLONE_TARGET_ALREADY_EXISTS',
          statusCode: 409,
        },
      );
    }
  };
  await requireFreeTarget();

  // The clone runs in a directory only this run knows and is moved into place
  // when it is complete, so cleaning up after a failure cannot touch a clone of
  // the same URL that finished meanwhile.
  const stagingDirectory = await dependencies.createStagingDirectory(absolutePath);
  const stagedClonePath = path.join(stagingDirectory, repoName);
  const removeStagingDirectory = async () => {
    try {
      await dependencies.removePath(stagingDirectory);
    } catch (cleanupError) {
      dependencies.logError('Failed to clean up the clone staging directory:', cleanupError);
    }
  };

  handlers.onProgress(`Cloning into '${repoName}'...`);
  let gitProcess: GitCloneProcess;
  try {
    gitProcess = dependencies.spawnGitClone(
      normalizedGithubUrl,
      stagedClonePath,
      buildGitCloneEnvironment(githubToken),
    );
  } catch (error) {
    await removeStagingDirectory();
    throw error;
  }
  let lastError = '';
  // Git names the directory it was given; the user knows the final one.
  const readMessage = (data: Buffer | string) =>
    data.toString().replaceAll(stagedClonePath, clonePath).trim();

  // `git clone --progress` writes every byte of its progress to stderr. Git
  // was handed a credential-free URL, so each chunk is forwarded as it arrives.
  gitProcess.stdout?.on('data', (data: Buffer | string) => {
    const message = readMessage(data);
    if (message) {
      handlers.onProgress(message);
    }
  });

  gitProcess.stderr?.on('data', (data: Buffer | string) => {
    const message = readMessage(data);
    if (message) {
      lastError = message;
      handlers.onProgress(message);
    }
  });

  const waitForCompletion = new Promise<void>((resolve, reject) => {
    gitProcess.on('close', async (code) => {
      if (code !== 0) {
        await removeStagingDirectory();
        reject(
          new AppError(resolveCloneFailureMessage(lastError), {
            code: 'GIT_CLONE_FAILED',
            statusCode: 500,
          }),
        );
        return;
      }

      try {
        await requireFreeTarget();
        await dependencies.movePath(stagedClonePath, clonePath);
      } catch (error) {
        await removeStagingDirectory();
        reject(error);
        return;
      }
      await removeStagingDirectory();

      try {
        const createdProject = await dependencies.registerProject(clonePath, repoName);
        handlers.onComplete({
          project: createdProject.project,
          message: 'Repository cloned successfully',
        });
        resolve();
      } catch (error) {
        reject(
          new AppError(`Clone succeeded but failed to add project: ${resolveErrorMessage(error)}`, {
            code: 'CLONE_PROJECT_REGISTRATION_FAILED',
            statusCode: 500,
          }),
        );
      }
    });

    gitProcess.on('error', async (error) => {
      await removeStagingDirectory();
      if (error.code === 'ENOENT') {
        reject(
          new AppError('Git is not installed or not in PATH', {
            code: 'GIT_NOT_FOUND',
            statusCode: 500,
          }),
        );
        return;
      }

      reject(
        new AppError(error.message, {
          code: 'GIT_EXECUTION_FAILED',
          statusCode: 500,
        }),
      );
    });
  });

  return {
    waitForCompletion,
    cancel: () => {
      gitProcess.kill();
    },
  };
}
