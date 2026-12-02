import path from 'node:path';

import type spawn from 'cross-spawn';

import { AppError, isPathInside, type resolveExecutable } from '@/shared/utils.js';

type TaskmasterCliDependencies = {
  resolveExecutable: typeof resolveExecutable;
  // cross-spawn: the installed CLI is a .cmd shim on Windows.
  spawnProcess: typeof spawn;
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  getHomeDirectory(): string;
  /** Every registered project; the installation check is not made for one of them. */
  listProjectPaths(): string[];
};

type TaskmasterCliResult = {
  code: number | null;
  error: Error | null;
  stdout: string;
  stderr: string;
};

const INSTALL_COMMAND = 'npm install -g task-master-ai';

/** Both are programs of the `task-master-ai` package; the first is its CLI. */
const CLI_COMMANDS = ['task-master', 'task-master-ai'];

/**
 * Creates the TaskMaster CLI workflows for the TaskMaster composition root. The
 * routes use them to run the CLI the user installed, for a project whose files
 * come from someone else.
 */
export function createTaskmasterCliService(dependencies: TaskmasterCliDependencies) {
  const isWindows = dependencies.platform === 'win32';

  /**
   * The environment the CLI is looked up and started with. `npm run` puts every
   * ancestor's `node_modules/.bin` on PATH, and a relative entry depends on the
   * working directory, which is the project. Neither may supply the CLI or the
   * `node` its script line asks for.
   */
  function buildEnvironment(excludedDirectories: string[]): NodeJS.ProcessEnv {
    const environment = { ...dependencies.environment };
    const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    environment[pathKey] = (environment[pathKey] ?? '')
      .split(path.delimiter)
      .filter((directory) => path.isAbsolute(directory)
        && !/[\\/]node_modules[\\/]\.bin[\\/]*$/.test(directory)
        && !excludedDirectories.some((excluded) => isPathInside(excluded, directory)))
      .join(path.delimiter);
    if (isWindows) {
      // cmd.exe, which runs the shim, otherwise tries the project directory first.
      environment.NoDefaultCurrentDirectoryInExePath = '1';
    }
    return environment;
  }

  /**
   * Finds the CLI outside the given projects. A project that contains the home
   * directory is the user's own tree, not a checkout, and their CLI is usually
   * installed inside it.
   */
  function findCli(commands: string[], projectPaths: string[], runDirectory?: string) {
    const excludedDirectories = projectPaths
      .filter((projectPath) => !isPathInside(projectPath, dependencies.getHomeDirectory()));
    const environment = buildEnvironment(excludedDirectories);
    const excludeDirectory = excludedDirectories.find((excluded) => excluded === runDirectory);
    for (const command of commands) {
      const executable = dependencies.resolveExecutable(command, {
        env: environment,
        // Run in one project, the CLI may not be a link into that project either.
        excludeDirectory,
      });
      if (executable) {
        return { executable, environment };
      }
    }
    return null;
  }

  function runProcess(
    executable: string,
    args: string[],
    options: { cwd?: string; env: NodeJS.ProcessEnv; input?: string },
  ): Promise<TaskmasterCliResult> {
    return new Promise((resolve) => {
      const child = dependencies.spawnProcess(executable, args, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (data) => { stdout += String(data); });
      child.stderr?.on('data', (data) => { stderr += String(data); });
      // Only the first call settles the promise.
      child.once('error', (error) => resolve({ code: null, error, stdout, stderr }));
      child.once('close', (code) => resolve({ code, error: null, stdout, stderr }));
      // A process that never started, or ended early, closes its input.
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(options.input ?? '');
    });
  }

  return {
    /** Reports the installed CLI and the terminal command that initializes a project with it. */
    async getInstallationStatus() {
      const cli = findCli(CLI_COMMANDS.slice(0, 1), dependencies.listProjectPaths());
      if (!cli) {
        return {
          isInstalled: false,
          installPath: null,
          version: null,
          initCommand: null,
          reason: 'TaskMaster CLI not found in PATH',
        };
      }

      const result = await runProcess(cli.executable, ['--version'], { env: cli.environment });
      // The terminal runs in the project, so it is given the installed program
      // by path: bash on Unix, PowerShell on Windows.
      const initCommand = isWindows
        ? `& '${cli.executable.replace(/'/g, "''")}' init`
        : `'${cli.executable.replace(/'/g, `'\\''`)}' init`;
      return {
        isInstalled: true,
        installPath: cli.executable,
        version: result.code === 0 ? result.stdout.trim() : 'unknown',
        initCommand,
        reason: null,
      };
    },

    /** Runs the installed CLI in a project. Throws when there is none. */
    run(projectPath: string, args: string[], input?: string): Promise<TaskmasterCliResult> {
      const cli = findCli(CLI_COMMANDS, [projectPath], projectPath);
      if (!cli) {
        throw new AppError(`TaskMaster CLI is not installed. Install it with: ${INSTALL_COMMAND}`, {
          code: 'TASKMASTER_NOT_INSTALLED',
          statusCode: 503,
        });
      }
      return runProcess(cli.executable, args, { cwd: projectPath, env: cli.environment, input });
    },
  };
}
