import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { fileTreeFileSystem } from '@/modules/file-tree/file-tree.filesystem.js';
import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import type {
  FileTreeDirectoryEntry,
  FileTreeFileSystem,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeStats,
} from '@/shared/types.js';
import { AppError, resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/utils.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));

/** A real directory, for the paths whose containment is resolved on disk. */
async function createTemporaryProject(context: TestContext): Promise<string> {
  const directory = await fsPromises.realpath(
    await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-')),
  );
  context.after(() => fsPromises.rm(directory, { recursive: true, force: true }));
  return directory;
}

function createDirectoryEntry(name: string, directory: boolean): FileTreeDirectoryEntry {
  return {
    name,
    isDirectory: () => directory,
  };
}

/**
 * Adapts a path-keyed listing to the streaming directory contract so tests keep
 * describing directories as plain arrays.
 */
function createDirectoryReader(
  listDirectory: (directoryPath: string) => FileTreeDirectoryEntry[],
): FileTreeFileSystem['openDirectory'] {
  return async function* openDirectory(directoryPath) {
    yield* listDirectory(directoryPath);
  };
}

function createStats(directory: boolean, mode: number): FileTreeStats {
  return {
    size: directory ? 0 : 24,
    mtime: new Date('2026-01-02T03:04:05.000Z'),
    mode,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  };
}

function createFakeFileSystem(
  overrides: Partial<FileTreeFileSystem> = {},
): FileTreeFileSystem {
  const unexpectedOperation = async (): Promise<never> => {
    throw new Error('Unexpected File Tree filesystem operation');
  };

  return {
    access: unexpectedOperation,
    stat: unexpectedOperation,
    lstat: unexpectedOperation,
    openDirectory: () => ({
      [Symbol.asyncIterator]: () => ({ next: unexpectedOperation }),
    }),
    realpath: unexpectedOperation,
    readTextFile: unexpectedOperation,
    writeTextFile: unexpectedOperation,
    makeDirectory: unexpectedOperation,
    rename: unexpectedOperation,
    removeDirectory: unexpectedOperation,
    unlink: unexpectedOperation,
    copyFile: unexpectedOperation,
    createReadStream: () => Readable.from([]),
    ...overrides,
  };
}

function createDependencies(
  fileSystem: FileTreeFileSystem,
  projectRoot: string,
): FileTreeServiceDependencies {
  return {
    fileSystem,
    projects: {
      getProjectPathById: async () => projectRoot,
    },
    workspace: {
      rootPath: projectRoot,
      validatePath: async (candidatePath) => ({ valid: true, resolvedPath: candidatePath }),
      resolveReadOnlyRootPath: async () => null,
    },
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
  };
}

test('listProjectFiles applies gitignore alongside hard directory exclusions', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const documentationDirectory = path.join(projectRoot, 'docs');
  const buildDocumentationDirectory = path.join(documentationDirectory, 'build');
  const gitDirectory = path.join(projectRoot, '.git');
  const nodeModulesDirectory = path.join(projectRoot, 'node_modules');
  const sourceDirectory = path.join(projectRoot, 'src');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async (filePath) => {
      assert.equal(filePath, path.join(projectRoot, '.gitignore'));
      return '*.log';
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('.git', true),
          createDirectoryEntry('node_modules', true),
          createDirectoryEntry('README.md', false),
          createDirectoryEntry('docs', true),
          createDirectoryEntry('src', true),
        ];
      }
      if (directoryPath === documentationDirectory) {
        return [createDirectoryEntry('build', true)];
      }
      if (directoryPath === buildDocumentationDirectory) {
        return [createDirectoryEntry('foo.md', false)];
      }
      if (directoryPath === sourceDirectory) {
        return [createDirectoryEntry('index.ts', false)];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(
      candidatePath === documentationDirectory
        || candidatePath === buildDocumentationDirectory
        || candidatePath === sourceDirectory
        || candidatePath === gitDirectory
        || candidatePath === nodeModulesDirectory,
      0o754,
    ),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['docs', 'src', 'README.md']);
  const documentationEntry = tree[0];
  assert.deepEqual(documentationEntry?.children?.map((entry) => entry.name), ['build']);
  assert.deepEqual(documentationEntry?.children?.[0]?.children?.map((entry) => entry.name), ['foo.md']);
  const sourceEntry = tree[1];
  assert.ok(sourceEntry);
  assert.equal(sourceEntry.type, 'directory');
  assert.equal(sourceEntry.permissions, '754');
  assert.equal(sourceEntry.permissionsRwx, 'rwxr-xr--');
  assert.deepEqual(sourceEntry.children?.map((entry) => entry.name), ['index.ts']);
  assert.equal(readDirectories.includes(gitDirectory), false);
  assert.equal(readDirectories.includes(nodeModulesDirectory), false);
});

test('listProjectFiles excludes gitignored entries only when requested', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const cacheDirectory = path.join(projectRoot, 'cache');
  const sourceDirectory = path.join(projectRoot, 'src');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async (filePath) => {
      assert.equal(filePath, path.join(projectRoot, '.gitignore'));
      return ['*.log', '!keep.log', 'cache/', 'src/generated.ts'].join('\n');
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('.gitignore', false),
          createDirectoryEntry('cache', true),
          createDirectoryEntry('ignored.log', false),
          createDirectoryEntry('keep.log', false),
          createDirectoryEntry('src', true),
        ];
      }
      if (directoryPath === cacheDirectory) {
        return [createDirectoryEntry('cached.txt', false)];
      }
      if (directoryPath === sourceDirectory) {
        return [
          createDirectoryEntry('generated.ts', false),
          createDirectoryEntry('index.ts', false),
        ];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(
      candidatePath === cacheDirectory || candidatePath === sourceDirectory,
      0o644,
    ),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['src', '.gitignore', 'keep.log']);
  assert.deepEqual(tree[0]?.children?.map((entry) => entry.name), ['index.ts']);
  assert.equal(readDirectories.includes(cacheDirectory), false);
});

test('listProjectFiles falls back to conventional directory names when no gitignore exists', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const documentationDirectory = path.join(projectRoot, 'docs');
  const buildDocumentationDirectory = path.join(documentationDirectory, 'build');
  const nodeModulesDirectory = path.join(projectRoot, 'node_modules');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('debug.log', false),
          createDirectoryEntry('docs', true),
          createDirectoryEntry('node_modules', true),
        ];
      }
      if (directoryPath === documentationDirectory) {
        return [
          createDirectoryEntry('build', true),
          createDirectoryEntry('guide.md', false),
        ];
      }
      if (directoryPath === buildDocumentationDirectory) {
        return [createDirectoryEntry('generated.md', false)];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(candidatePath === documentationDirectory, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['docs', 'debug.log']);
  assert.deepEqual(tree[0]?.children?.map((entry) => entry.name), ['guide.md']);
  assert.equal(readDirectories.includes(nodeModulesDirectory), false);
  assert.equal(readDirectories.includes(buildDocumentationDirectory), false);
});

test('listProjectFiles rejects a tree that exceeds the server entry limit', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    openDirectory: createDirectoryReader((directoryPath) => directoryPath === projectRoot
      ? Array.from({ length: 10_001 }, (_, index) => createDirectoryEntry(`file-${index}.txt`, false))
      : []),
    lstat: async () => createStats(false, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
});

test('listProjectFiles abandons a directory stream as soon as the entry limit is passed', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  let streamedEntries = 0;
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    // Endless on purpose: the walk has to stop consuming the stream itself
    // instead of waiting for the directory listing to be materialized.
    openDirectory: async function* (directoryPath) {
      if (directoryPath !== projectRoot) {
        return;
      }
      for (let index = 0; ; index += 1) {
        streamedEntries += 1;
        yield createDirectoryEntry(`file-${index}.txt`, false);
      }
    },
    lstat: async () => createStats(false, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
  // The budget plus the single entry that proves it was exceeded.
  assert.equal(streamedEntries, 10_001);
});

test('listProjectFiles shares the entry limit across nested directories', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const firstDirectory = path.join(projectRoot, 'first');
  const secondDirectory = path.join(projectRoot, 'second');
  const directoryPaths = new Set([firstDirectory, secondDirectory]);
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    openDirectory: createDirectoryReader((directoryPath) => {
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('first', true),
          createDirectoryEntry('second', true),
        ];
      }
      if (directoryPaths.has(directoryPath)) {
        return Array.from(
          { length: 5_000 },
          (_, index) => createDirectoryEntry(`${path.basename(directoryPath)}-${index}.txt`, false),
        );
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(directoryPaths.has(candidatePath), 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
});

test('readTextFile rejects traversal before invoking the filesystem adapter', async (context) => {
  const projectRoot = await createTemporaryProject(context);
  const readPaths: string[] = [];
  const fileSystem = createFakeFileSystem({
    readTextFile: async (filePath) => {
      readPaths.push(filePath);
      return 'should not be read';
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.readTextFile('project-1', '../secret.txt'),
    (error: unknown) => error instanceof AppError
      && error.code === 'PATH_OUTSIDE_PROJECT'
      && error.statusCode === 403,
  );
  assert.deepEqual(readPaths, []);
});

test('readTextFile reports a directory as a client error, not a 500', async (context) => {
  const projectRoot = await createTemporaryProject(context);
  const fileSystem = createFakeFileSystem({
    readTextFile: async () => {
      const error = new Error('EISDIR: illegal operation on a directory, read');
      (error as NodeJS.ErrnoException).code = 'EISDIR';
      throw error;
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.readTextFile('project-1', 'decisions'),
    (error: unknown) => error instanceof AppError
      && error.code === 'EISDIR'
      && error.statusCode === 400
      && error.message === 'Path is a directory, not a file',
  );
});

test('createEntry performs filesystem mutation only through the injected adapter', async (context) => {
  const projectRoot = await createTemporaryProject(context);
  const targetPath = path.join(projectRoot, 'notes.txt');
  const writtenFiles: Array<{ filePath: string; content: string }> = [];
  const fileSystem = createFakeFileSystem({
    access: async (candidatePath) => {
      if (candidatePath === targetPath) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
    },
    writeTextFile: async (filePath, content) => {
      writtenFiles.push({ filePath, content });
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const result = await service.createEntry({
    projectId: 'project-1',
    parentPath: projectRoot,
    type: 'file',
    name: 'notes.txt',
  });

  assert.equal(result.path, targetPath);
  assert.deepEqual(writtenFiles, [{ filePath: targetPath, content: '' }]);
});

/**
 * Builds the service against the real filesystem and the real workspace policy,
 * which is the only way to exercise the read-only roots: the whole guarantee
 * rests on `realpath` resolving symlinks before the comparison.
 */
function createRealFileSystemService(projectRoot: string, workspaceRoot = projectRoot): FileTreeServices {
  return createFileTreeService({
    fileSystem: fileTreeFileSystem,
    projects: { getProjectPathById: async () => projectRoot },
    workspace: {
      rootPath: workspaceRoot,
      validatePath: (candidatePath) => validateWorkspacePath(candidatePath),
      resolveReadOnlyRootPath: (candidatePath) => resolveReadOnlyRootPath(candidatePath),
    },
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
  });
}

test('the temp directory can be browsed and read, but never written to', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-tmp-'));
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-'));

  try {
    // The shape a task notification quotes: an agent's output file written to
    // the system temp directory, outside every project.
    await fsPromises.mkdir(path.join(temporaryDirectory, 'tasks'));
    const outputPath = path.join(temporaryDirectory, 'tasks', 'agent.output');
    await fsPromises.writeFile(outputPath, 'what the agent found', 'utf8');

    const service = createRealFileSystemService(projectRoot);

    const browsed = await service.browseWorkspace(temporaryDirectory);
    assert.deepEqual(browsed.suggestions.map((entry) => entry.name), ['tasks']);

    const opened = await service.readTextFile('project-1', outputPath);
    assert.equal(opened.content, 'what the agent found');

    const streamed = await service.openFile('project-1', outputPath);
    streamed.stream.destroy();

    // Read-only means read-only: nothing may be created or changed there.
    await assert.rejects(
      service.saveTextFile('project-1', outputPath, 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.createWorkspaceFolder(path.join(temporaryDirectory, 'new-folder')),
      (error: unknown) => (error as AppError).code === 'INVALID_WORKSPACE_PATH',
    );
    await assert.rejects(
      service.createEntry({
        projectId: 'project-1',
        parentPath: path.join(temporaryDirectory, 'tasks'),
        type: 'file',
        name: 'planted.txt',
      }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.renameEntry({ projectId: 'project-1', oldPath: outputPath, newName: 'renamed.output' }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    const uploadedTemporaryPath = path.join(projectRoot, 'upload.tmp');
    await fsPromises.writeFile(uploadedTemporaryPath, 'upload', 'utf8');
    await assert.rejects(
      service.storeUploadedFiles({
        projectId: 'project-1',
        targetPath: path.join(temporaryDirectory, 'tasks'),
        relativePaths: [],
        requestedFileCount: 1,
        files: [{ originalName: 'upload.txt', temporaryPath: uploadedTemporaryPath, size: 6, mimeType: 'text/plain' }],
      }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: outputPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.deepEqual(await fsPromises.readdir(path.join(temporaryDirectory, 'tasks')), ['agent.output']);
    assert.equal(await fsPromises.readFile(outputPath, 'utf8'), 'what the agent found');
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  }
});

test('reading through a symlink out of the temp directory is still refused', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-tmp-'));
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-'));
  // The link target has to sit under no read-only root. Beside this file is
  // deterministic; a directory under `$HOME` lands under `/tmp` whenever a
  // test run isolates its home there, and the Claude projects directory is a
  // read-only root too.
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));

  try {
    assert.equal(await resolveReadOnlyRootPath(outsideDirectory), null);
    await fsPromises.writeFile(path.join(outsideDirectory, 'secret.txt'), 'secret', 'utf8');
    await fsPromises.symlink(outsideDirectory, path.join(temporaryDirectory, 'escape'));

    const service = createRealFileSystemService(projectRoot);
    await assert.rejects(
      service.readTextFile('project-1', path.join(temporaryDirectory, 'escape', 'secret.txt')),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('a file in another folder of the workspace can be read, but never written to', async () => {
  // Both sit beside this file, outside every read-only root, for the reason
  // given in the symlink test above.
  const workspaceRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-workspace-'));
  const projectRoot = path.join(workspaceRoot, 'project');
  const siblingDirectory = path.join(workspaceRoot, '.runs', 'run-1');
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));

  try {
    await fsPromises.mkdir(projectRoot);
    await fsPromises.mkdir(siblingDirectory, { recursive: true });
    const reportPath = path.join(siblingDirectory, 'report.md');
    await fsPromises.writeFile(reportPath, 'what the run found', 'utf8');
    await fsPromises.writeFile(path.join(outsideDirectory, 'secret.txt'), 'secret', 'utf8');
    await fsPromises.symlink(outsideDirectory, path.join(workspaceRoot, 'escape'));

    const service = createRealFileSystemService(projectRoot, workspaceRoot);

    const opened = await service.readTextFile('project-1', reportPath);
    assert.equal(opened.content, 'what the run found');
    const streamed = await service.openFile('project-1', reportPath);
    streamed.stream.destroy();

    await assert.rejects(
      service.saveTextFile('project-1', reportPath, 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: reportPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.equal(await fsPromises.readFile(reportPath, 'utf8'), 'what the run found');

    // A link inside the workspace does not open what lies outside it.
    await assert.rejects(
      service.readTextFile('project-1', path.join(workspaceRoot, 'escape', 'secret.txt')),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
  } finally {
    await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

/**
 * A project with links that stay inside it and links that leave it. The outside
 * directory sits beside this file, under no read-only root.
 */
async function createLinkedProject(context: TestContext) {
  const base = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-links-'));
  context.after(() => fsPromises.rm(base, { recursive: true, force: true }));
  const projectRoot = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  await fsPromises.mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await fsPromises.mkdir(path.join(outside, 'directory'), { recursive: true });
  await fsPromises.writeFile(path.join(projectRoot, 'src', 'real.txt'), 'inside');
  await fsPromises.writeFile(path.join(outside, 'secret.txt'), 'ORIGINAL');
  await fsPromises.symlink(path.join(outside, 'secret.txt'), path.join(projectRoot, 'escape.txt'));
  await fsPromises.symlink(path.join(outside, 'new.txt'), path.join(projectRoot, 'dangling.txt'));
  await fsPromises.symlink(outside, path.join(projectRoot, 'escape'));
  await fsPromises.symlink(path.join('src', 'real.txt'), path.join(projectRoot, 'inside.txt'));
  await fsPromises.symlink('src', path.join(projectRoot, 'inside'));
  return { projectRoot, outside, service: createRealFileSystemService(projectRoot) };
}

const isOutsideProject = (error: unknown) => error instanceof AppError
  && error.code === 'PATH_OUTSIDE_PROJECT'
  && error.statusCode === 403;

test('no write follows a project link out of the project', async (context) => {
  const { projectRoot, outside, service } = await createLinkedProject(context);
  const upload = async (targetPath: string, relativePath: string) => {
    const temporaryPath = path.join(projectRoot, '..', 'upload.tmp');
    await fsPromises.writeFile(temporaryPath, 'UPLOADED');
    return service.storeUploadedFiles({
      projectId: 'project-1',
      targetPath,
      relativePaths: [relativePath],
      requestedFileCount: 1,
      files: [{ originalName: 'upload.txt', temporaryPath, size: 8, mimeType: 'text/plain' }],
    });
  };
  const create = (parentPath: string, name: string, type: 'file' | 'directory' = 'file') =>
    service.createEntry({ projectId: 'project-1', parentPath, type, name });

  for (const operation of [
    () => service.saveTextFile('project-1', 'escape.txt', 'CHANGED'),
    () => service.saveTextFile('project-1', path.join(projectRoot, 'escape.txt'), 'CHANGED'),
    () => service.saveTextFile('project-1', 'dangling.txt', 'CHANGED'),
    () => service.saveTextFile('project-1', 'escape/secret.txt', 'CHANGED'),
    () => create('', 'dangling.txt'),
    () => create('escape', 'created.txt'),
    () => create('escape', 'created', 'directory'),
    () => create('escape/deep/er', 'created.txt'),
    () => upload('', 'escape.txt'),
    () => upload('', 'dangling.txt'),
    () => upload('escape', 'uploaded.txt'),
    () => upload('', 'escape/nested/uploaded.txt'),
    () => service.renameEntry({ projectId: 'project-1', oldPath: 'escape/secret.txt', newName: 'renamed.txt' }),
    () => service.deleteEntry({ projectId: 'project-1', targetPath: 'escape/secret.txt' }),
    () => service.deleteEntry({ projectId: 'project-1', targetPath: 'escape/directory' }),
    () => service.deleteEntry({ projectId: 'project-1', targetPath: projectRoot }),
    () => service.deleteEntry({ projectId: 'project-1', targetPath: '.' }),
    () => service.readTextFile('project-1', 'escape.txt'),
    () => service.openFile('project-1', path.join(projectRoot, 'escape.txt')),
  ]) {
    await assert.rejects(operation, isOutsideProject, operation.toString());
  }

  assert.deepEqual((await fsPromises.readdir(outside)).sort(), ['directory', 'secret.txt']);
  assert.equal(await fsPromises.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'ORIGINAL');
});

test('links that stay inside the project keep working, and a link is renamed or deleted itself', async (context) => {
  const { projectRoot, outside, service } = await createLinkedProject(context);
  const realFile = path.join(projectRoot, 'src', 'real.txt');

  const saved = await service.saveTextFile('project-1', 'inside.txt', 'through a link');
  assert.equal(saved.path, path.join(projectRoot, 'inside.txt'));
  assert.equal(await fsPromises.readFile(realFile, 'utf8'), 'through a link');
  assert.ok((await fsPromises.lstat(path.join(projectRoot, 'inside.txt'))).isSymbolicLink());

  const created = await service.createEntry({
    projectId: 'project-1', parentPath: 'inside', type: 'file', name: 'created.txt',
  });
  assert.equal(created.path, path.join(projectRoot, 'inside', 'created.txt'));
  await fsPromises.access(path.join(projectRoot, 'src', 'created.txt'));

  const temporaryPath = path.join(projectRoot, '..', 'upload.tmp');
  await fsPromises.writeFile(temporaryPath, 'UPLOADED');
  const uploaded = await service.storeUploadedFiles({
    projectId: 'project-1',
    targetPath: 'inside',
    relativePaths: ['nested/uploaded.txt'],
    requestedFileCount: 1,
    files: [{ originalName: 'uploaded.txt', temporaryPath, size: 8, mimeType: 'text/plain' }],
  });
  assert.equal(uploaded.uploadedCount, 1);
  assert.equal(await fsPromises.readFile(path.join(projectRoot, 'src', 'nested', 'uploaded.txt'), 'utf8'), 'UPLOADED');

  await service.renameEntry({ projectId: 'project-1', oldPath: 'escape', newName: 'renamed-link' });
  assert.equal(await fsPromises.readlink(path.join(projectRoot, 'renamed-link')), outside);
  await service.deleteEntry({ projectId: 'project-1', targetPath: 'renamed-link' });
  await service.deleteEntry({ projectId: 'project-1', targetPath: 'dangling.txt' });
  await assert.rejects(fsPromises.lstat(path.join(projectRoot, 'renamed-link')));
  assert.equal(await fsPromises.readFile(path.join(outside, 'secret.txt'), 'utf8'), 'ORIGINAL');
});

test('a rename does not replace a dangling link at the new name', async (context) => {
  const { projectRoot, service } = await createLinkedProject(context);
  await fsPromises.writeFile(path.join(projectRoot, 'plain.txt'), 'plain');
  await assert.rejects(
    service.renameEntry({ projectId: 'project-1', oldPath: 'plain.txt', newName: 'dangling.txt' }),
    (error: unknown) => (error as AppError).statusCode === 409,
  );
});

test('a file that only looks regular is refused without holding a filesystem thread', {
  skip: process.platform === 'win32',
}, async (context) => {
  const projectRoot = await createTemporaryProject(context);
  execFileSync('mkfifo', [path.join(projectRoot, 'pipe')]);
  await fsPromises.symlink('pipe', path.join(projectRoot, 'notes.md'));
  await fsPromises.symlink('pipe', path.join(projectRoot, '.gitignore'));
  const service = createRealFileSystemService(projectRoot);
  const isNotRegular = (error: unknown) => error instanceof AppError && error.statusCode === 422;

  // More requests than the thread pool has threads.
  await Promise.all(Array.from({ length: 6 }, async () => {
    await assert.rejects(service.readTextFile('project-1', 'notes.md'), isNotRegular);
    await assert.rejects(service.openFile('project-1', 'notes.md'), isNotRegular);
  }));
  await assert.rejects(service.saveTextFile('project-1', 'notes.md', 'text'), isNotRegular);
  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });
  assert.deepEqual(tree.map((entry) => entry.name), ['.gitignore', 'notes.md', 'pipe']);

  const streamError = await new Promise((resolve) => {
    fileTreeFileSystem.createReadStream(path.join(projectRoot, 'pipe')).once('error', resolve).resume();
  });
  assert.equal((streamError as AppError).statusCode, 422);
});

test('a text file above the limit is refused and a directory is still named as one', async (context) => {
  const projectRoot = await createTemporaryProject(context);
  await fsPromises.mkdir(path.join(projectRoot, 'folder'));
  await fsPromises.writeFile(path.join(projectRoot, 'huge.log'), '');
  await fsPromises.truncate(path.join(projectRoot, 'huge.log'), 21 * 1024 * 1024);
  const service = createRealFileSystemService(projectRoot);

  await assert.rejects(
    service.readTextFile('project-1', 'huge.log'),
    (error: unknown) => (error as AppError).statusCode === 413,
  );
  for (const read of [service.readTextFile, service.openFile]) {
    await assert.rejects(
      read('project-1', 'folder'),
      (error: unknown) => (error as AppError).message === 'Path is a directory, not a file',
    );
  }
});

test('the content type follows the requested name, not the target of a link', async (context) => {
  const projectRoot = await createTemporaryProject(context);
  await fsPromises.writeFile(path.join(projectRoot, 'notes.html'), '<script></script>');
  await fsPromises.symlink('notes.html', path.join(projectRoot, 'song.mp3'));
  const service = createFileTreeService({
    ...createDependencies(fileTreeFileSystem, projectRoot),
    resolveMimeType: (filePath) => filePath.endsWith('.mp3') ? 'audio/mpeg' : 'text/html',
  });

  for (const requestedPath of ['song.mp3', path.join(projectRoot, 'song.mp3')]) {
    const file = await service.openFile('project-1', requestedPath);
    assert.equal(file.contentType, 'audio/mpeg');
    file.stream.destroy();
  }
});

for (const [label, pattern, fileNames] of [
  ['one name against many wildcards', `${'*a'.repeat(40)}b`, ['a'.repeat(200)]],
  ['many names against few wildcards', '*a*a*a*a*b', Array.from({ length: 300 }, (_, index) => `${'a'.repeat(200)}${index}`)],
] as const) {
  test(`a listing stays bounded and the server responsive: ${label}`, async (context) => {
    const projectRoot = await createTemporaryProject(context);
    await fsPromises.writeFile(path.join(projectRoot, '.gitignore'), `${pattern}\n`);
    await fsPromises.mkdir(path.join(projectRoot, 'node_modules'));
    await fsPromises.mkdir(path.join(projectRoot, 'dist'));
    for (const fileName of fileNames) {
      await fsPromises.writeFile(path.join(projectRoot, fileName), '');
    }
    const service = createRealFileSystemService(projectRoot);

    let listed = false;
    let longestPauseMs = 0;
    const listing = service.listProjectFiles('project-1', { respectGitignore: true })
      .finally(() => { listed = true; });
    const startedAt = performance.now();
    while (!listed) {
      const tickedAt = performance.now();
      await delay(20);
      longestPauseMs = Math.max(longestPauseMs, performance.now() - tickedAt);
    }
    const tree = await listing;

    assert.ok(performance.now() - startedAt < 8_000, 'the listing has to settle');
    assert.ok(longestPauseMs < 1_500, `the event loop was blocked for ${longestPauseMs} ms`);
    assert.equal(tree.some((entry) => entry.name === 'node_modules'), false);
    // The patterns match none of the names; what may be missing is `dist`, by
    // the exclusions the listing falls back to.
    assert.deepEqual(
      tree.filter((entry) => entry.type === 'file').map((entry) => entry.name).sort(),
      ['.gitignore', ...fileNames].sort(),
    );
  });
}

test('an oversized gitignore falls back to conventional directory names', async (context) => {
  const projectRoot = await createTemporaryProject(context);
  await fsPromises.writeFile(path.join(projectRoot, '.gitignore'), 'kept.txt\n'.repeat(100_000));
  await fsPromises.writeFile(path.join(projectRoot, 'kept.txt'), '');
  await fsPromises.mkdir(path.join(projectRoot, 'dist'));
  const tree = await createRealFileSystemService(projectRoot)
    .listProjectFiles('project-1', { respectGitignore: true });
  assert.deepEqual(tree.map((entry) => entry.name), ['.gitignore', 'kept.txt']);
});
