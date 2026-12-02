import assert from 'node:assert/strict';
import fs from 'node:fs';
import { link, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';
import { readUploadFiles } from '@/modules/browser-use/browser-use-uploads.service.js';
import { closeConnection, initializeDatabase, projectsDb } from '@/modules/database/index.js';

type UploadFixture = { home: string; project: string; outside: string; databasePath: string };

/** Runs one test with its own home, database and one registered project. */
async function withUploadFixture(runTest: (fixture: UploadFixture) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'browser-upload-')));
  const fixture = {
    home: path.join(root, 'home'),
    project: path.join(root, 'project'),
    outside: path.join(root, 'outside'),
    databasePath: path.join(root, 'home', '.cloudcli', 'auth.db'),
  };
  for (const directory of [path.join(fixture.home, '.cloudcli', 'assets'), fixture.project, fixture.outside]) {
    await mkdir(directory, { recursive: true });
  }
  const homedir = mock.method(os, 'homedir', () => fixture.home);
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = fixture.databasePath;
  try {
    await initializeDatabase();
    projectsDb.createProjectPath(fixture.project);
    await runTest(fixture);
  } finally {
    closeConnection();
    homedir.mock.restore();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
}

test('upload returns the contents of project files and chat attachments', { concurrency: false }, async () => {
  await withUploadFixture(async ({ home, project }) => {
    const projectFile = path.join(project, 'banner.png');
    const attachment = path.join(home, '.cloudcli', 'assets', 'note.txt');
    await writeFile(projectFile, 'image');
    await writeFile(attachment, 'note');

    assert.deepEqual(await readUploadFiles([projectFile, attachment]), [
      { name: 'banner.png', mimeType: 'image/png', buffer: Buffer.from('image') },
      { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('note') },
    ]);
  });
});

test('upload refuses files outside the registered projects and the attachment store', { concurrency: false, skip: process.platform === 'win32' }, async () => {
  await withUploadFixture(async ({ home, project, outside, databasePath }) => {
    const secret = path.join(outside, 'id_rsa');
    await writeFile(secret, 'secret');
    const linked = path.join(project, 'linked');
    await symlink(secret, linked);
    const linkedDir = path.join(project, 'linked-dir');
    await symlink(outside, linkedDir);
    const siblingDir = `${project}-other`;
    await mkdir(siblingDir);
    await writeFile(path.join(siblingDir, 'a.txt'), 'a');
    const serverFile = path.join(home, '.cloudcli', 'local-server.json');
    await writeFile(serverFile, '{}');

    for (const refused of [
      secret,
      linked,
      path.join(linkedDir, 'id_rsa'),
      path.join(project, '..', 'outside', 'id_rsa'),
      path.join(siblingDir, 'a.txt'),
      path.join(outside, 'missing.txt'),
      serverFile,
      databasePath,
    ]) {
      await assert.rejects(readUploadFiles([refused]), /only files of a registered project/i, refused);
    }
  });
});

test('upload refuses the server data even when a registered project contains it', { concurrency: false, skip: process.platform === 'win32' }, async () => {
  await withUploadFixture(async ({ home, project, databasePath }) => {
    projectsDb.createProjectPath(home);
    const serverFile = path.join(home, '.cloudcli', 'local-server.json');
    await writeFile(serverFile, '{}');
    const hardLink = path.join(project, 'data.bin');
    await link(databasePath, hardLink);
    const journal = `${databasePath}-journal`;
    await writeFile(journal, 'x');

    for (const refused of [serverFile, databasePath, journal, hardLink]) {
      await assert.rejects(readUploadFiles([refused]), /only files of a registered project/i, refused);
    }

    const attachment = path.join(home, '.cloudcli', 'assets', 'note.txt');
    await writeFile(attachment, 'note');
    assert.equal((await readUploadFiles([attachment])).length, 1);
  });
});

test('upload refuses a database kept inside a project', { concurrency: false }, async () => {
  await withUploadFixture(async ({ project }) => {
    const databasePath = path.join(project, 'data.db');
    await writeFile(databasePath, 'x');
    process.env.DATABASE_PATH = databasePath;
    await assert.rejects(readUploadFiles([databasePath]), /only files of a registered project/i);
  });
});

test('upload rejects bad lists, relative paths, folders and oversized files', { concurrency: false }, async () => {
  await withUploadFixture(async ({ project }) => {
    await assert.rejects(readUploadFiles([]), /at least one file/i);
    await assert.rejects(readUploadFiles(Array.from({ length: 11 }, () => path.join(project, 'a'))), /at most 10/i);
    await assert.rejects(readUploadFiles(['banner.png']), /must be absolute/i);
    await assert.rejects(readUploadFiles([project]), /not a readable regular file/i);

    const large = path.join(project, 'large.bin');
    await writeFile(large, '');
    await truncate(large, 25 * 1024 * 1024 + 1);
    await assert.rejects(readUploadFiles([large]), /larger than 25 MB/i);

    const parts = ['a', 'b', 'c'].map((name) => path.join(project, name));
    for (const part of parts) {
      await writeFile(part, '');
      await truncate(part, 20 * 1024 * 1024);
    }
    await assert.rejects(readUploadFiles(parts), /larger than 50 MB together/i);
  });
});

test('a disabled browser answers nothing about files', { concurrency: false }, async () => {
  await withUploadFixture(async ({ outside }) => {
    assert.ok(fs.existsSync(outside));
    await assert.rejects(
      browserUseService.agentUploadFiles('missing-session', { paths: ['relative.png'] }),
      /disabled/i,
    );
  });
});
