import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import mime from 'mime-types';

import { getDatabasePath, projectsDb } from '@/modules/database/index.js';
import { getGlobalImageAssetsDir } from '@/shared/image-attachments.js';
import { AppError, isPathInside, readRegularFile } from '@/shared/utils.js';

const MAX_UPLOAD_FILES = 10;
const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
// Playwright refuses more than 50 MB of in-memory files in one call.
const MAX_UPLOAD_TOTAL_BYTES = 50 * 1024 * 1024;
const MEGABYTE = 1024 * 1024;

type UploadFilePayload = {
  name: string;
  mimeType: string;
  buffer: Buffer;
};

async function realPathOrNull(filePath: string): Promise<string | null> {
  return realpath(filePath).catch(() => null);
}

async function listUploadRoots(): Promise<string[]> {
  const candidates = [
    getGlobalImageAssetsDir(),
    ...projectsDb.getProjectPaths().map((project) => project.project_path),
  ];
  const roots = await Promise.all(candidates.map(realPathOrNull));
  return roots.filter((root): root is string => root !== null);
}

async function isDatabaseFile(realFilePath: string): Promise<boolean> {
  const databasePath = getDatabasePath();
  const info = await stat(realFilePath);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const candidate = await stat(`${databasePath}${suffix}`).catch(() => null);
    // Identity, not the name: a hard link elsewhere is the same database.
    if (candidate && candidate.dev === info.dev && candidate.ino === info.ino) {
      return true;
    }
  }
  return false;
}

/** Resolves a requested path, refusing anything that is neither project content nor a chat attachment. */
async function resolveAllowedFile(rawPath: string, roots: string[]): Promise<string> {
  const refused = () => new Error(`Only files of a registered project or chat attachments can be uploaded: ${rawPath}`);

  const realFilePath = await realPathOrNull(rawPath);
  // One message for a missing file and for one outside the roots, so the tool does
  // not report which files exist elsewhere on the host.
  if (!realFilePath || !roots.some((root) => isPathInside(root, realFilePath))) {
    throw refused();
  }

  // A registered project may contain the server's own data folder (a home directory
  // does), which holds credentials next to the attachments.
  const dataDir = await realPathOrNull(path.join(os.homedir(), '.cloudcli'));
  const attachmentsDir = await realPathOrNull(getGlobalImageAssetsDir());
  const isAttachment = attachmentsDir !== null && isPathInside(attachmentsDir, realFilePath);
  if (dataDir && isPathInside(dataDir, realFilePath) && !isAttachment) {
    throw refused();
  }
  if (await isDatabaseFile(realFilePath)) {
    throw refused();
  }
  return realFilePath;
}

/**
 * Reads the files an agent wants to attach to a page's file input. Used by the Browser
 * service, which passes the contents on, so the browser never opens a path that could
 * have been replaced after the checks.
 */
export async function readUploadFiles(rawPaths: string[]): Promise<UploadFilePayload[]> {
  if (rawPaths.length === 0) {
    throw new Error('Provide at least one file path.');
  }
  if (rawPaths.length > MAX_UPLOAD_FILES) {
    throw new Error(`At most ${MAX_UPLOAD_FILES} files can be uploaded at once.`);
  }

  const roots = await listUploadRoots();
  const files: UploadFilePayload[] = [];
  let totalBytes = 0;
  for (const rawPath of rawPaths) {
    if (!path.isAbsolute(rawPath)) {
      throw new Error(`File path must be absolute: ${rawPath}`);
    }
    const realFilePath = await resolveAllowedFile(rawPath, roots);

    let buffer: Buffer;
    try {
      buffer = await readRegularFile(realFilePath, MAX_UPLOAD_FILE_BYTES);
    } catch (error) {
      if (error instanceof AppError && error.code === 'FILE_TOO_LARGE') {
        throw new Error(`File is larger than ${MAX_UPLOAD_FILE_BYTES / MEGABYTE} MB: ${rawPath}`);
      }
      throw new Error(`Not a readable regular file: ${rawPath}`);
    }
    // A folder of the path could have been swapped for a link while the file was read.
    if (await resolveAllowedFile(realFilePath, roots) !== realFilePath) {
      throw new Error(`File changed while it was read: ${rawPath}`);
    }

    totalBytes += buffer.length;
    if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
      throw new Error(`The files are larger than ${MAX_UPLOAD_TOTAL_BYTES / MEGABYTE} MB together.`);
    }
    files.push({
      name: path.basename(realFilePath),
      mimeType: mime.lookup(realFilePath) || 'application/octet-stream',
      buffer,
    });
  }
  return files;
}
