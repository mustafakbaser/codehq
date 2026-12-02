import { access, mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { AppError, readRegularFile, resolveContainedPath, writeFileNoFollow } from '@/shared/utils.js';

const MAXIMUM_TASKS_FILE_BYTES = 10 * 1024 * 1024;
const MAXIMUM_PRD_FILE_BYTES = 5 * 1024 * 1024;

const NEW_PRD_FILE_NAME = /^[\w\-. ]+\.(txt|md)$/;
// PRDs the user wrote outside the editor may be named more freely, but stay one
// path component.
const EXISTING_PRD_FILE_NAME = /^[^\\/:\x00-\x1f]+\.(txt|md)$/;

function getDocumentsPath(projectPath: string): string {
  return path.join(projectPath, '.taskmaster', 'docs');
}

function requirePrdFileName(fileName: unknown, pattern: RegExp): string {
  if (typeof fileName !== 'string' || !pattern.test(fileName)) {
    throw new AppError(
      'Filename must end with .txt or .md and contain only alphanumeric characters, spaces, dots, and dashes',
      { code: 'INVALID_PRD_FILE_NAME', statusCode: 400 },
    );
  }
  return fileName;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function resolveExistingPrd(projectPath: string, fileName: string): Promise<string> {
  const notFound = () => new AppError(`File "${fileName}" does not exist in .taskmaster/docs/`, {
    code: 'PRD_NOT_FOUND',
    statusCode: 404,
  });
  try {
    const realPath = await resolveContainedPath(projectPath, path.join(getDocumentsPath(projectPath), fileName));
    if (!(await stat(realPath)).isFile()) {
      throw new AppError('Not a regular file', { code: 'NOT_REGULAR_FILE', statusCode: 422 });
    }
    return realPath;
  } catch (error) {
    throw isMissing(error) ? notFound() : error;
  }
}

async function describePrd(projectPath: string, fileName: string, realPath: string) {
  const stats = await stat(realPath);
  return {
    fileName,
    filePath: path.relative(projectPath, path.join(getDocumentsPath(projectPath), fileName)),
    size: stats.size,
    created: stats.birthtime.toISOString(),
    modified: stats.mtime.toISOString(),
  };
}

/**
 * Creates the `.taskmaster` file workflows for the TaskMaster composition root.
 * The routes use them to read and write files that a repository may have
 * prepared: paths are proven to stay in the project after links are resolved,
 * and only regular files of bounded size are read.
 */
export function createTaskmasterDocumentsService() {
  return {
    async isInitialized(projectPath: string): Promise<boolean> {
      try {
        await access(path.join(projectPath, '.taskmaster'));
        return true;
      } catch {
        return false;
      }
    },

    /** Parsed `tasks.json`, or `null` when the project has none. */
    async readTasksData(projectPath: string) {
      const tasksFilePath = path.join(projectPath, '.taskmaster', 'tasks', 'tasks.json');
      try {
        await access(tasksFilePath);
      } catch {
        return null;
      }
      return { data: JSON.parse((await readRegularFile(tasksFilePath, MAXIMUM_TASKS_FILE_BYTES)).toString('utf8')) };
    },

    /** PRD files, newest first, or `null` when the project has no docs directory. */
    async listPrds(projectPath: string) {
      let documentsPath: string;
      let fileNames: string[];
      try {
        documentsPath = await resolveContainedPath(projectPath, getDocumentsPath(projectPath));
        fileNames = await readdir(documentsPath);
      } catch (error) {
        if (isMissing(error)) {
          return null;
        }
        throw error;
      }

      const prds: Array<{ name: string; path: string; size: number; modified: string; created: string }> = [];
      for (const fileName of fileNames.filter((name) => name.endsWith('.txt') || name.endsWith('.md'))) {
        try {
          const realPath = await resolveExistingPrd(projectPath, fileName);
          const { filePath, size, modified, created } = await describePrd(projectPath, fileName, realPath);
          prds.push({ name: fileName, path: filePath, size, modified, created });
        } catch {
          // An entry that cannot be opened as a PRD does not hide the others.
        }
      }
      return prds.sort((left, right) => Date.parse(right.modified) - Date.parse(left.modified));
    },

    async readPrd(projectPath: string, fileName: unknown) {
      const name = requirePrdFileName(fileName, EXISTING_PRD_FILE_NAME);
      const realPath = await resolveExistingPrd(projectPath, name);
      const content = (await readRegularFile(realPath, MAXIMUM_PRD_FILE_BYTES)).toString('utf8');
      return { ...await describePrd(projectPath, name, realPath), content };
    },

    async writePrd(projectPath: string, fileName: unknown, content: string) {
      const name = requirePrdFileName(fileName, NEW_PRD_FILE_NAME);
      const documentsPath = await resolveContainedPath(projectPath, getDocumentsPath(projectPath));
      const realPath = await resolveContainedPath(projectPath, path.join(getDocumentsPath(projectPath), name));
      await mkdir(documentsPath, { recursive: true });
      await writeFileNoFollow(realPath, content);
      return describePrd(projectPath, name, realPath);
    },

    /** Real path of an existing PRD, for the CLI. */
    resolvePrd(projectPath: string, fileName: unknown): Promise<string> {
      return resolveExistingPrd(projectPath, requirePrdFileName(fileName, EXISTING_PRD_FILE_NAME));
    },
  };
}
