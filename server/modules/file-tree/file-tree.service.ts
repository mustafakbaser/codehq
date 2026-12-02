import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

import { createGitignoreMatcher } from '@/modules/file-tree/gitignore-matcher.js';
import type {
  FileTreeDirectoryEntry,
  FileTreeNode,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeUploadedFile,
} from '@/shared/types.js';
import {
  AppError,
  FORBIDDEN_WORKSPACE_PATHS,
  isPathInside,
  normalizeProjectPath,
  resolveContainedPath,
  resolvePathUnderRoots,
} from '@/shared/utils.js';

const HARD_EXCLUDED_DIRECTORY_NAMES = new Set([
  'node_modules', '.git', '.svn', '.hg',
]);

const IGNORED_DIRECTORY_NAMES = new Set([
  ...HARD_EXCLUDED_DIRECTORY_NAMES,
  'dist', 'build', '.next', '.nuxt', '.cache', '.parcel-cache',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'venv', '.venv',
  'target', 'vendor',
  '.gradle', '.idea', 'coverage', '.nyc_output',
]);

const COMMON_WORKSPACE_DIRECTORY_NAMES = [
  'Desktop',
  'Documents',
  'Projects',
  'Development',
  'Dev',
  'Code',
  'workspace',
];

// File Tree consumes this guard when recursively listing a project so a very
// broad workspace (for example, a user's home directory) cannot exhaust the
// server heap before the browser has a chance to switch to a narrower project.
const MAXIMUM_FILE_TREE_ENTRIES = 10_000;

// Real ignore files are a few KiB; a larger one is not worth evaluating.
const MAXIMUM_GITIGNORE_LENGTH = 512 * 1024;

// Each listing that applies a .gitignore runs its own matcher thread.
const MAXIMUM_CONCURRENT_GITIGNORE_MATCHERS = 4;

const GITIGNORE_MATCH_BATCH_SIZE = 256;

/**
 * Decides which entries of one directory are shown. `batchSize` is how many
 * entries are collected before they are decided together.
 */
type FileTreeEntryFilter = {
  batchSize: number;
  select(
    directoryPath: string,
    entries: FileTreeDirectoryEntry[],
  ): boolean[] | Promise<boolean[]>;
};

function includeEntryByHardExclusions(entry: FileTreeDirectoryEntry): boolean {
  return !entry.isDirectory() || !HARD_EXCLUDED_DIRECTORY_NAMES.has(entry.name);
}

function includeEntryByFallbackDirectoryNames(entry: FileTreeDirectoryEntry): boolean {
  return !entry.isDirectory() || !IGNORED_DIRECTORY_NAMES.has(entry.name);
}

const fallbackEntryFilter: FileTreeEntryFilter = {
  batchSize: 1,
  select: (_directoryPath, entries) => entries.map(includeEntryByFallbackDirectoryNames),
};

function createFileTreeError(message: string, statusCode: number, code: string): AppError {
  return new AppError(message, { statusCode, code });
}

function readErrorCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : null;
}

function readErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function permissionBitsToRwx(permissionBits: number): string {
  const read = permissionBits & 4 ? 'r' : '-';
  const write = permissionBits & 2 ? 'w' : '-';
  const execute = permissionBits & 1 ? 'x' : '-';
  return read + write + execute;
}

function validateFilename(name: string): void {
  if (!name.trim()) {
    throw createFileTreeError('Filename cannot be empty', 400, 'INVALID_FILENAME');
  }

  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) {
    throw createFileTreeError('Filename contains invalid characters', 400, 'INVALID_FILENAME');
  }

  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name)) {
    throw createFileTreeError('Filename is a reserved name', 400, 'INVALID_FILENAME');
  }

  if (/^\.+$/.test(name)) {
    throw createFileTreeError('Filename cannot be only dots', 400, 'INVALID_FILENAME');
  }
}

/**
 * A project path in the two forms an operation needs: `realPath` is what the
 * filesystem is asked to touch, `requestedPath` is the spelling under the
 * registered project root that the client's tree uses.
 */
type ProjectPath = {
  requestedPath: string;
  realPath: string;
};

function outsideProjectError(): AppError {
  return createFileTreeError('Path must be under project root', 403, 'PATH_OUTSIDE_PROJECT');
}

/**
 * Proves that a path stays inside the project after its links are resolved.
 * `leaf` is `'entry'` for rename and delete, which act on a link itself.
 */
async function resolvePathInsideProject(
  projectRoot: string,
  targetPath: string,
  options: { leaf?: 'follow' | 'entry'; allowRoot?: boolean } = {},
): Promise<ProjectPath> {
  const requestedPath = path.resolve(projectRoot, targetPath);
  try {
    const realPath = await resolveContainedPath(projectRoot, requestedPath, { leaf: options.leaf });
    if (!options.allowRoot && realPath === await resolveContainedPath(projectRoot, projectRoot)) {
      throw outsideProjectError();
    }
    return { requestedPath, realPath };
  } catch (error) {
    const errorCode = readErrorCode(error);
    if (errorCode === 'PATH_OUTSIDE_ROOT') {
      throw outsideProjectError();
    }
    if (errorCode === 'ENOENT' || errorCode === 'ENOTDIR') {
      throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
    }
    if (errorCode === 'EACCES' || errorCode === 'EPERM') {
      throw createFileTreeError('Permission denied', 403, errorCode);
    }
    throw error;
  }
}

function expandWorkspacePath(workspaceRoot: string, inputPath: string): string {
  if (inputPath === '~') {
    return workspaceRoot;
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(workspaceRoot, inputPath.slice(2));
  }
  return inputPath;
}

function createConcurrencyLimiter(maximumConcurrency: number) {
  let activeOperations = 0;
  const pendingOperations: Array<() => void> = [];

  async function acquire(): Promise<void> {
    if (activeOperations < maximumConcurrency) {
      activeOperations += 1;
      return;
    }

    await new Promise<void>((resolve) => {
      pendingOperations.push(resolve);
    });
  }

  function release(): void {
    const nextOperation = pendingOperations.shift();
    if (nextOperation) {
      nextOperation();
      return;
    }

    activeOperations = Math.max(0, activeOperations - 1);
  }

  return { acquire, release };
}

function mapFileSystemError(
  error: unknown,
  messages: Partial<Record<string, { message: string; statusCode: number }>>,
): never {
  const errorCode = readErrorCode(error);
  const mappedError = errorCode ? messages[errorCode] : undefined;
  if (mappedError) {
    throw createFileTreeError(mappedError.message, mappedError.statusCode, errorCode ?? 'FILE_TREE_ERROR');
  }

  throw error;
}

function createGitignoreEntryFilter(
  projectRoot: string,
  matcher: ReturnType<typeof createGitignoreMatcher>,
): FileTreeEntryFilter {
  return {
    batchSize: GITIGNORE_MATCH_BATCH_SIZE,
    async select(directoryPath, entries) {
      const relativeDirectory = path.relative(projectRoot, directoryPath).split(path.sep).join('/');
      const ignored = await matcher.ignores(entries.map((entry) => {
        const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
        return entry.isDirectory() ? `${relativePath}/` : relativePath;
      }));
      return ignored
        ? entries.map((entry, index) => includeEntryByHardExclusions(entry) && !ignored[index])
        : entries.map(includeEntryByFallbackDirectoryNames);
    },
  };
}

/**
 * Creates File Tree workflows for the module composition root and route tests.
 * Every filesystem, project, workspace, environment, and logging dependency is
 * required explicitly so this service has no machine-wide production defaults.
 */
export function createFileTreeService(dependencies: FileTreeServiceDependencies): FileTreeServices {
  const fileSystem = dependencies.fileSystem;
  const concurrencyLimit = Number.isFinite(dependencies.fileSystemConcurrency)
    && dependencies.fileSystemConcurrency > 0
    ? Math.floor(dependencies.fileSystemConcurrency)
    : 1;
  const { acquire, release } = createConcurrencyLimiter(concurrencyLimit);
  const gitignoreMatcherSlots = createConcurrencyLimiter(MAXIMUM_CONCURRENT_GITIGNORE_MATCHERS);

  async function resolveProjectRoot(projectId: string): Promise<string> {
    const projectRoot = await dependencies.projects.getProjectPathById(projectId);
    if (!projectRoot) {
      throw createFileTreeError('Project not found', 404, 'PROJECT_NOT_FOUND');
    }
    return projectRoot;
  }

  /**
   * Streams one directory and keeps only the entries the tree will show.
   *
   * Entries are filtered in the filter's batches and charged against the shared
   * budget one at a time, so a pathologically large directory stops the walk at
   * the cap instead of being read into memory in full first.
   */
  async function collectVisibleEntries(
    directoryPath: string,
    entryFilter: FileTreeEntryFilter,
    remainingEntries: { value: number },
  ): Promise<FileTreeDirectoryEntry[]> {
    const visibleEntries: FileTreeDirectoryEntry[] = [];
    let batch: FileTreeDirectoryEntry[] = [];

    const collectBatch = async () => {
      const included = await entryFilter.select(directoryPath, batch);
      for (const entry of batch.filter((_entry, index) => included[index])) {
        // Charged after visibility filtering so ignored entries never consume
        // the budget. Every recursive branch shares one counter, so the cap
        // applies to the whole tree rather than per directory.
        if (remainingEntries.value <= 0) {
          throw createFileTreeError(
            `Project file tree exceeds the ${MAXIMUM_FILE_TREE_ENTRIES.toLocaleString()} entry limit. Choose a narrower project directory or add ignore rules.`,
            413,
            'FILE_TREE_TOO_LARGE',
          );
        }
        remainingEntries.value -= 1;
        visibleEntries.push(entry);
      }
      batch = [];
    };

    await acquire();
    try {
      for await (const entry of fileSystem.openDirectory(directoryPath)) {
        batch.push(entry);
        if (batch.length >= entryFilter.batchSize) {
          await collectBatch();
        }
      }
      if (batch.length > 0) {
        await collectBatch();
      }
    } catch (error) {
      // The entry cap is a caller-visible outcome, not an unreadable directory.
      if (error instanceof AppError) {
        throw error;
      }
      const errorCode = readErrorCode(error);
      if (errorCode !== 'EACCES' && errorCode !== 'EPERM') {
        dependencies.logger.error(`Error reading directory "${directoryPath}"`, error);
      }
      return [];
    } finally {
      release();
    }

    return visibleEntries;
  }

  async function buildFileTree(
    directoryPath: string,
    maximumDepth: number,
    currentDepth = 0,
    entryFilter: FileTreeEntryFilter = fallbackEntryFilter,
    remainingEntries = { value: MAXIMUM_FILE_TREE_ENTRIES },
  ): Promise<FileTreeNode[]> {
    const visibleEntries = await collectVisibleEntries(directoryPath, entryFilter, remainingEntries);

    const items = await Promise.all(visibleEntries.map(async (entry): Promise<FileTreeNode> => {
      const itemPath = path.join(directoryPath, entry.name);
      const item: FileTreeNode = {
        name: entry.name,
        path: itemPath,
        type: entry.isDirectory() ? 'directory' : 'file',
        size: 0,
        modified: null,
        permissions: '000',
        permissionsRwx: '---------',
      };

      try {
        await acquire();
        try {
          const stats = await fileSystem.lstat(itemPath);
          const ownerPermissions = (stats.mode >> 6) & 7;
          const groupPermissions = (stats.mode >> 3) & 7;
          const otherPermissions = stats.mode & 7;

          item.size = stats.size;
          item.modified = stats.mtime.toISOString();
          item.permissions = `${ownerPermissions}${groupPermissions}${otherPermissions}`;
          item.permissionsRwx = permissionBitsToRwx(ownerPermissions)
            + permissionBitsToRwx(groupPermissions)
            + permissionBitsToRwx(otherPermissions);
          if (stats.isSymbolicLink()) {
            item.isSymlink = true;
          }
        } finally {
          release();
        }
      } catch {
        // Metadata failures should not hide an otherwise readable tree entry.
      }

      // Skip recursing into pseudo-filesystems and other system-critical
      // directories (e.g. /proc, /sys) — they're never valid project roots,
      // and /proc in particular can contain thousands of virtual entries
      // that make traversal from a broad root (e.g. "/") pathologically slow.
      const isForbiddenSystemDir = FORBIDDEN_WORKSPACE_PATHS.includes(normalizeProjectPath(itemPath));

      if (entry.isDirectory() && currentDepth < maximumDepth && !isForbiddenSystemDir) {
        item.children = await buildFileTree(
          itemPath,
          maximumDepth,
          currentDepth + 1,
          entryFilter,
          remainingEntries,
        );
      }

      return item;
    }));

    return items.sort((left, right) => {
      if (left.type !== right.type) {
        return left.type === 'directory' ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
  }

  /**
   * Resolves a directory the browser may list.
   *
   * The read-only roots (the system temp directory and the Claude projects
   * directory, see `READ_ONLY_ROOTS` in shared/utils) are browsable but never
   * writable, so they are checked before the workspace policy rejects them.
   * `createWorkspaceFolder` deliberately does not do this, which is what keeps
   * them read-only.
   */
  async function resolveBrowsablePath(targetPath: string): Promise<string> {
    const readOnlyPath = await dependencies.workspace.resolveReadOnlyRootPath(targetPath);
    if (readOnlyPath) {
      return readOnlyPath;
    }

    const validation = await dependencies.workspace.validatePath(targetPath);
    if (!validation.valid) {
      throw createFileTreeError(validation.error ?? 'Path is outside the workspace root', 403, 'INVALID_WORKSPACE_PATH');
    }

    return validation.resolvedPath || targetPath;
  }

  /**
   * Resolves a path the viewer is allowed to read.
   *
   * A file reference in a transcript is normally inside the project, but a
   * background command's log lives in the system temp directory and a
   * background agent's output file is a link from there into the Claude
   * projects directory, and the transcript quotes those paths verbatim. Those
   * resolve through the read-only root policy instead of the project root.
   *
   * The agent may also point at a file in another folder of the workspace, the
   * same tree `browseWorkspace` lists, so anything under the workspace root is
   * readable too. Symlinks are resolved before that comparison. A relative path
   * names something in the project, so it must be written without leaving it.
   * The writing endpoints keep using `resolvePathInsideProject` alone, so
   * nothing outside the project can be changed.
   */
  async function resolveReadablePath(projectRoot: string, targetPath: string): Promise<string> {
    const absolutePath = path.resolve(projectRoot, targetPath);
    if (!path.isAbsolute(targetPath) && !isPathInside(path.resolve(projectRoot), absolutePath)) {
      throw outsideProjectError();
    }

    const readOnlyPath = await dependencies.workspace.resolveReadOnlyRootPath(absolutePath);
    if (readOnlyPath) {
      return readOnlyPath;
    }

    const workspacePath = await resolvePathUnderRoots(absolutePath, [dependencies.workspace.rootPath]);
    if (workspacePath) {
      return workspacePath;
    }

    return (await resolvePathInsideProject(projectRoot, absolutePath)).realPath;
  }

  async function cleanupTemporaryFiles(files: FileTreeUploadedFile[]): Promise<void> {
    await Promise.all(files.map(async (file) => {
      try {
        await fileSystem.unlink(file.temporaryPath);
      } catch {
        // A successfully moved file no longer has a temporary source to clean.
      }
    }));
  }

  return {
    async browseWorkspace(inputPath) {
      const requestedPath = inputPath
        ? expandWorkspacePath(dependencies.workspace.rootPath, inputPath)
        : dependencies.workspace.rootPath;
      const targetPath = path.resolve(requestedPath);
      const resolvedPath = await resolveBrowsablePath(targetPath);

      try {
        await fileSystem.access(resolvedPath);
        const stats = await fileSystem.stat(resolvedPath);
        if (!stats.isDirectory()) {
          throw createFileTreeError('Path is not a directory', 400, 'NOT_A_DIRECTORY');
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw createFileTreeError('Directory not accessible', 404, 'DIRECTORY_NOT_ACCESSIBLE');
      }

      const fileTree = await buildFileTree(resolvedPath, 1);
      const directories = fileTree
        .filter((item) => item.type === 'directory')
        .map((item) => ({ path: item.path, name: item.name, type: 'directory' as const }))
        .sort((left, right) => {
          const leftHidden = left.name.startsWith('.');
          const rightHidden = right.name.startsWith('.');
          if (leftHidden && !rightHidden) return 1;
          if (!leftHidden && rightHidden) return -1;
          return left.name.localeCompare(right.name);
        });

      let resolvedWorkspaceRoot = dependencies.workspace.rootPath;
      try {
        resolvedWorkspaceRoot = await fileSystem.realpath(dependencies.workspace.rootPath);
      } catch {
        // The configured workspace root remains the comparison fallback.
      }

      const suggestions = resolvedPath === resolvedWorkspaceRoot
        ? [
            ...directories.filter((directory) => COMMON_WORKSPACE_DIRECTORY_NAMES.includes(directory.name)),
            ...directories.filter((directory) => !COMMON_WORKSPACE_DIRECTORY_NAMES.includes(directory.name)),
          ]
        : directories;

      return { path: resolvedPath, suggestions };
    },

    async createWorkspaceFolder(folderPath) {
      const expandedPath = expandWorkspacePath(dependencies.workspace.rootPath, folderPath);
      const resolvedInput = path.resolve(expandedPath);
      const validation = await dependencies.workspace.validatePath(resolvedInput);
      if (!validation.valid) {
        throw createFileTreeError(validation.error ?? 'Path is outside the workspace root', 403, 'INVALID_WORKSPACE_PATH');
      }

      const targetPath = validation.resolvedPath || resolvedInput;
      try {
        await fileSystem.access(path.dirname(targetPath));
      } catch {
        throw createFileTreeError('Parent directory does not exist', 404, 'PARENT_DIRECTORY_NOT_FOUND');
      }

      try {
        await fileSystem.access(targetPath);
        throw createFileTreeError('Folder already exists', 409, 'FOLDER_ALREADY_EXISTS');
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        await fileSystem.makeDirectory(targetPath, false);
      } catch (error) {
        mapFileSystemError(error, {
          EEXIST: { message: 'Folder already exists', statusCode: 409 },
        });
      }

      return { success: true, path: targetPath };
    },

    async readTextFile(projectId, filePath) {
      const projectRoot = await resolveProjectRoot(projectId);
      const resolvedPath = await resolveReadablePath(projectRoot, filePath);
      try {
        const content = await fileSystem.readTextFile(resolvedPath);
        return { content, path: resolvedPath };
      } catch (error) {
        if (readErrorCode(error) === 'NOT_REGULAR_FILE' && (await fileSystem.stat(resolvedPath)).isDirectory()) {
          throw createFileTreeError('Path is a directory, not a file', 400, 'EISDIR');
        }
        mapFileSystemError(error, {
          ENOENT: { message: 'File not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
          EISDIR: { message: 'Path is a directory, not a file', statusCode: 400 },
          ENXIO: { message: 'Not a regular file', statusCode: 422 },
        });
      }
    },

    async openFile(projectId, filePath) {
      const projectRoot = await resolveProjectRoot(projectId);
      const resolvedPath = await resolveReadablePath(projectRoot, filePath);
      let stats;
      try {
        await fileSystem.access(resolvedPath);
        stats = await fileSystem.stat(resolvedPath);
      } catch {
        throw createFileTreeError('File not found', 404, 'FILE_NOT_FOUND');
      }
      if (stats.isDirectory()) {
        throw createFileTreeError('Path is a directory, not a file', 400, 'EISDIR');
      }
      if ((stats.mode & fsConstants.S_IFMT) !== fsConstants.S_IFREG) {
        throw createFileTreeError('Not a regular file', 422, 'NOT_REGULAR_FILE');
      }

      return {
        // The name the client asked for decides the type. A link's target would
        // let `song.mp3` arrive as an HTML document.
        contentType: dependencies.resolveMimeType(filePath),
        stream: fileSystem.createReadStream(resolvedPath),
      };
    },

    async saveTextFile(projectId, filePath, content) {
      const projectRoot = await resolveProjectRoot(projectId);
      const { requestedPath, realPath } = await resolvePathInsideProject(projectRoot, filePath);
      try {
        await fileSystem.writeTextFile(realPath, content);
      } catch (error) {
        mapFileSystemError(error, {
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
          EISDIR: { message: 'Path is a directory, not a file', statusCode: 400 },
          ENXIO: { message: 'Not a regular file', statusCode: 422 },
          ELOOP: { message: 'Path must be under project root', statusCode: 403 },
        });
      }

      return { success: true, path: requestedPath, message: 'File saved successfully' };
    },

    async listProjectFiles(projectId, options) {
      const projectRoot = await resolveProjectRoot(projectId);
      try {
        await fileSystem.access(projectRoot);
      } catch {
        throw createFileTreeError(`Project path not found: ${projectRoot}`, 404, 'PROJECT_PATH_NOT_FOUND');
      }

      let gitignoreContent: string | null = null;
      if (options?.respectGitignore) {
        try {
          gitignoreContent = await fileSystem.readTextFile(path.join(projectRoot, '.gitignore'));
        } catch (error) {
          if (readErrorCode(error) !== 'ENOENT') {
            dependencies.logger.error(`Error reading .gitignore in "${projectRoot}"`, error);
          }
        }
      }
      if (gitignoreContent !== null && gitignoreContent.length > MAXIMUM_GITIGNORE_LENGTH) {
        dependencies.logger.error(`Ignoring oversized .gitignore in "${projectRoot}"`);
        gitignoreContent = null;
      }
      if (gitignoreContent === null) {
        return buildFileTree(projectRoot, 10);
      }

      await gitignoreMatcherSlots.acquire();
      const matcher = createGitignoreMatcher(gitignoreContent, (reason) => {
        dependencies.logger.error(`Cannot apply .gitignore in "${projectRoot}": ${reason}`);
      });
      try {
        return await buildFileTree(projectRoot, 10, 0, createGitignoreEntryFilter(projectRoot, matcher));
      } finally {
        matcher.close();
        gitignoreMatcherSlots.release();
      }
    },

    async createEntry(input) {
      validateFilename(input.name);
      const projectRoot = await resolveProjectRoot(input.projectId);
      const targetPath = input.parentPath
        ? path.join(input.parentPath, input.name)
        : input.name;
      const { requestedPath, realPath } = await resolvePathInsideProject(projectRoot, targetPath);

      try {
        await fileSystem.access(realPath);
        throw createFileTreeError(
          `${input.type === 'file' ? 'File' : 'Directory'} already exists`,
          409,
          'FILE_TREE_ENTRY_EXISTS',
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        if (input.type === 'directory') {
          await fileSystem.makeDirectory(realPath, false);
        } else {
          const parentDirectory = path.dirname(realPath);
          try {
            await fileSystem.access(parentDirectory);
          } catch {
            await fileSystem.makeDirectory(parentDirectory, true);
          }
          await fileSystem.writeTextFile(realPath, '');
        }
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'Parent directory not found', statusCode: 404 },
        });
      }

      return {
        success: true,
        path: requestedPath,
        name: input.name,
        type: input.type,
        message: `${input.type === 'file' ? 'File' : 'Directory'} created successfully`,
      };
    },

    async renameEntry(input) {
      validateFilename(input.newName);
      const projectRoot = await resolveProjectRoot(input.projectId);
      const oldEntry = await resolvePathInsideProject(projectRoot, input.oldPath, { leaf: 'entry' });

      try {
        await fileSystem.lstat(oldEntry.realPath);
      } catch {
        throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
      }

      // A validated name has no separators, so the new entry is in the same
      // resolved directory. `lstat` also sees a dangling link at that name.
      const realNewPath = path.join(path.dirname(oldEntry.realPath), input.newName);
      try {
        await fileSystem.lstat(realNewPath);
        throw createFileTreeError(
          'A file or directory with this name already exists',
          409,
          'FILE_TREE_ENTRY_EXISTS',
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        await fileSystem.rename(oldEntry.realPath, realNewPath);
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          EXDEV: { message: 'Cannot move across different filesystems', statusCode: 400 },
        });
      }

      return {
        success: true,
        oldPath: oldEntry.requestedPath,
        newPath: path.join(path.dirname(oldEntry.requestedPath), input.newName),
        newName: input.newName,
        message: 'Renamed successfully',
      };
    },

    async deleteEntry(input) {
      const projectRoot = await resolveProjectRoot(input.projectId);
      const { requestedPath, realPath } = await resolvePathInsideProject(
        projectRoot,
        input.targetPath,
        { leaf: 'entry' },
      );
      let stats;
      try {
        // A link is removed itself, whatever it points at.
        stats = await fileSystem.lstat(realPath);
      } catch {
        throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
      }

      try {
        if (stats.isDirectory()) {
          await fileSystem.removeDirectory(realPath);
        } else {
          await fileSystem.unlink(realPath);
        }
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          ENOTEMPTY: { message: 'Directory is not empty', statusCode: 400 },
        });
      }

      const entryType = stats.isDirectory() ? 'directory' as const : 'file' as const;
      return {
        success: true,
        path: requestedPath,
        type: entryType,
        message: 'Deleted successfully',
      };
    },

    async storeUploadedFiles(input) {
      if (input.files.length === 0) {
        throw createFileTreeError('No files provided', 400, 'UPLOAD_FILES_REQUIRED');
      }

      try {
        const projectRoot = await resolveProjectRoot(input.projectId);
        const targetDirectory = await resolvePathInsideProject(
          projectRoot,
          input.targetPath || '.',
          { allowRoot: true },
        );

        try {
          await fileSystem.access(targetDirectory.realPath);
        } catch {
          await fileSystem.makeDirectory(targetDirectory.realPath, true);
        }

        const uploadedFiles: Array<{ name: string; path: string; size: number; mimeType: string }> = [];
        let refusedFileCount = 0;
        for (let fileIndex = 0; fileIndex < input.files.length; fileIndex += 1) {
          const file = input.files[fileIndex];
          const fileName = input.relativePaths[fileIndex] || file.originalName;

          let destination: ProjectPath;
          try {
            destination = await resolvePathInsideProject(
              projectRoot,
              path.join(targetDirectory.requestedPath, fileName),
            );
          } catch (error) {
            if (error instanceof AppError && error.statusCode === 403) {
              refusedFileCount += 1;
              await cleanupTemporaryFiles([file]);
              continue;
            }
            throw error;
          }

          const parentDirectory = path.dirname(destination.realPath);
          try {
            await fileSystem.access(parentDirectory);
          } catch {
            await fileSystem.makeDirectory(parentDirectory, true);
          }

          await fileSystem.copyFile(file.temporaryPath, destination.realPath);
          await fileSystem.unlink(file.temporaryPath);
          uploadedFiles.push({
            name: fileName,
            path: destination.requestedPath,
            size: file.size,
            mimeType: file.mimeType,
          });
        }

        if (refusedFileCount === input.files.length) {
          throw outsideProjectError();
        }

        return {
          success: true,
          files: uploadedFiles,
          uploadedCount: uploadedFiles.length,
          requestedFileCount: input.requestedFileCount,
          targetPath: targetDirectory.requestedPath,
          message: `Uploaded ${uploadedFiles.length} ${uploadedFiles.length === 1 ? 'file' : 'files'} successfully`,
        };
      } catch (error) {
        await cleanupTemporaryFiles(input.files);
        if (readErrorCode(error) === 'EACCES') {
          throw createFileTreeError('Permission denied', 403, 'EACCES');
        }
        if (error instanceof AppError) throw error;
        dependencies.logger.error(`Error uploading files: ${readErrorMessage(error)}`, error);
        throw error;
      }
    },
  };
}
