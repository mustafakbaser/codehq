import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { parseFrontMatter } from '@/shared/frontmatter.js';
import { AppError, isPathInside, readRegularFile, resolveContainedPath } from '@/shared/utils.js';

type CommandFilesDependencies = {
  homeDirectory(): string;
};

type CommandFile = {
  name: string;
  path: string;
  relativePath: string;
  description: string;
  namespace: string;
  metadata: Record<string, string>;
};

const MAX_COMMAND_FILE_BYTES = 256 * 1024;
const MAX_COMMANDS_PER_DIRECTORY = 1_000;
const MAX_METADATA_LENGTH = 1_000;

/** Frontmatter fields a command file may define; everything else stays in the file. */
const METADATA_FIELDS = ['description', 'argument-hint', 'allowed-tools', 'model', 'type'];

/**
 * Keeps the known fields that are strings. YAML aliases can make any other value
 * cyclic or expand it without bound when it is written as JSON.
 */
function pickMetadata(frontmatter: Record<string, unknown>): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const field of METADATA_FIELDS) {
    const value = frontmatter[field];
    if (typeof value === 'string') {
      metadata[field] = value.slice(0, MAX_METADATA_LENGTH);
    }
  }
  return metadata;
}

async function readCommandFile(filePath: string) {
  const content = (await readRegularFile(filePath, MAX_COMMAND_FILE_BYTES)).toString('utf8');
  const { data, content: commandContent } = parseFrontMatter(content);
  return { metadata: pickMetadata(data), content: commandContent };
}

async function scanDirectory(
  directory: string,
  baseDirectory: string,
  namespace: string,
  commands: CommandFile[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EACCES') {
      console.error(`Error scanning directory ${directory}:`, error);
    }
    return;
  }

  for (const entry of entries) {
    if (commands.length >= MAX_COMMANDS_PER_DIRECTORY) {
      return;
    }
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await scanDirectory(fullPath, baseDirectory, namespace, commands);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      try {
        const { metadata, content } = await readCommandFile(fullPath);
        const relativePath = path.relative(baseDirectory, fullPath);
        commands.push({
          name: `/${relativePath.replace(/\.md$/, '').replace(/\\/g, '/')}`,
          path: fullPath,
          relativePath,
          // The first line of the prompt stands in for a missing description.
          description: metadata.description
            || content.trim().split('\n')[0].replace(/^#+\s*/, '').trim().slice(0, MAX_METADATA_LENGTH),
          namespace,
          metadata,
        });
      } catch (error) {
        console.error(`Error parsing command file ${fullPath}:`, error instanceof Error ? error.message : error);
      }
    }
  }
}

/**
 * Creates the custom-command file workflows for the Commands composition root.
 * The routes use them to list and load the markdown commands of a project, whose
 * files come from its repository, and of the user.
 */
export function createCommandFilesService(dependencies: CommandFilesDependencies) {
  const getUserDirectory = () => path.join(dependencies.homeDirectory(), '.claude', 'commands');
  const getProjectDirectory = (projectPath: string) => path.join(projectPath, '.claude', 'commands');

  /** Real commands directory of a project, or `null` when it is missing or leaves the project. */
  async function resolveProjectDirectory(projectPath: string): Promise<string | null> {
    try {
      return await resolveContainedPath(projectPath, getProjectDirectory(projectPath));
    } catch {
      return null;
    }
  }

  return {
    async listProjectCommands(projectPath: string): Promise<CommandFile[]> {
      const commands: CommandFile[] = [];
      if (await resolveProjectDirectory(projectPath)) {
        const directory = getProjectDirectory(projectPath);
        await scanDirectory(directory, directory, 'project', commands);
      }
      return commands;
    },

    /** The user's own directory may be a link, for example into a dotfiles checkout. */
    async listUserCommands(): Promise<CommandFile[]> {
      const commands: CommandFile[] = [];
      await scanDirectory(getUserDirectory(), getUserDirectory(), 'user', commands);
      return commands;
    },

    /** Loads a command that really lies in the user's or the project's commands directory. */
    async loadCommand(commandPath: string, projectPath: string | null) {
      const denied = () => new AppError('Command must be in .claude/commands directory', {
        code: 'COMMAND_ACCESS_DENIED',
        statusCode: 403,
      });
      const requestedPath = path.resolve(commandPath);
      const isRequestedIn = (directory: string) =>
        requestedPath !== directory && isPathInside(directory, requestedPath);
      const isUserCommand = isRequestedIn(path.resolve(getUserDirectory()));
      const isProjectCommand = projectPath !== null && isRequestedIn(path.resolve(getProjectDirectory(projectPath)));
      if (!isUserCommand && !isProjectCommand) {
        throw denied();
      }

      const realPath = await realpath(requestedPath);
      const realDirectories = [
        isUserCommand ? await realpath(getUserDirectory()) : null,
        isProjectCommand ? await resolveProjectDirectory(projectPath) : null,
      ];
      if (!realDirectories.some((directory) => directory !== null && isPathInside(directory, realPath))) {
        throw denied();
      }
      return readCommandFile(realPath);
    },
  };
}
