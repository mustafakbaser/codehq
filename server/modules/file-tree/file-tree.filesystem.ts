import fs, { constants as fsConstants, promises as fsPromises } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { FileTreeFileSystem } from '@/shared/types.js';
import { AppError, readRegularFile, writeFileNoFollow } from '@/shared/utils.js';

// Text is sent to the editor as one JSON string.
const MAXIMUM_TEXT_FILE_BYTES = 20 * 1024 * 1024;

function requireRegularFile(stats: fs.Stats): void {
  if (!stats.isFile()) {
    throw new AppError('Not a regular file', { code: 'NOT_REGULAR_FILE', statusCode: 422 });
  }
}

/** Streams a regular file. Opening without blocking keeps a FIFO from holding a filesystem thread. */
async function* streamRegularFile(filePath: string): AsyncGenerator<Buffer> {
  const handle = await fsPromises.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    requireRegularFile(await handle.stat());
    yield* handle.createReadStream();
  } finally {
    await handle.close();
  }
}

/** Copies an upload into place without following a link at the destination. */
async function copyFileNoFollow(sourcePath: string, destinationPath: string): Promise<void> {
  const handle = await fsPromises.open(
    destinationPath,
    fsConstants.O_WRONLY
      | fsConstants.O_CREAT
      | fsConstants.O_TRUNC
      | (fsConstants.O_NOFOLLOW ?? 0)
      | (fsConstants.O_NONBLOCK ?? 0),
    0o666,
  );
  try {
    requireRegularFile(await handle.stat());
    await pipeline(fs.createReadStream(sourcePath), handle.createWriteStream());
  } finally {
    await handle.close();
  }
}

/**
 * Production filesystem adapter, used by the File Tree composition root and by
 * the tests that need real links and special files.
 * Application services receive this complete capability explicitly and never
 * import Node's mutable filesystem APIs themselves.
 */
export const fileTreeFileSystem: FileTreeFileSystem = {
  access: (candidatePath) => fsPromises.access(candidatePath),
  stat: (candidatePath) => fsPromises.stat(candidatePath),
  lstat: (candidatePath) => fsPromises.lstat(candidatePath),
  // `opendir` streams entries in batches and the handle is closed by the
  // iterator protocol, including when the caller stops early at the entry cap.
  openDirectory: async function* (directoryPath) {
    yield* await fsPromises.opendir(directoryPath);
  },
  realpath: (candidatePath) => fsPromises.realpath(candidatePath),
  readTextFile: async (filePath) => (await readRegularFile(filePath, MAXIMUM_TEXT_FILE_BYTES)).toString('utf8'),
  writeTextFile: (filePath, content) => writeFileNoFollow(filePath, content),
  async makeDirectory(directoryPath, recursive) {
    await fsPromises.mkdir(directoryPath, { recursive });
  },
  rename: (oldPath, newPath) => fsPromises.rename(oldPath, newPath),
  async removeDirectory(directoryPath) {
    await fsPromises.rm(directoryPath, { recursive: true, force: true });
  },
  unlink: (filePath) => fsPromises.unlink(filePath),
  copyFile: copyFileNoFollow,
  createReadStream: (filePath) => Readable.from(streamRegularFile(filePath), { objectMode: false }),
};
