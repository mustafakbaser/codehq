import * as fsPromises from 'node:fs/promises';
import os from 'node:os';

import spawn from 'cross-spawn';

import { projectsDb } from '@/modules/database/index.js';
import { resolveExecutable } from '@/shared/utils.js';

import { createTaskmasterCliService } from './taskmaster-cli.service.js';
import { createTaskmasterDocumentsService } from './taskmaster-documents.service.js';
import { createTaskmasterRouter } from './taskmaster.routes.js';
import { createTaskmasterService } from './taskmaster.service.js';

const taskmasterService = createTaskmasterService({
  readTextFile: (filePath) => fsPromises.readFile(filePath, 'utf8'),
  getHomeDirectory: os.homedir,
});

/** Used by the server entrypoint to mount authenticated TaskMaster endpoints. */
export const taskmasterRoutes = createTaskmasterRouter({
  cli: createTaskmasterCliService({
    resolveExecutable,
    spawnProcess: spawn,
    environment: process.env,
    platform: process.platform,
    getHomeDirectory: os.homedir,
    listProjectPaths: () => projectsDb.getProjectPaths().map((project) => project.project_path),
  }),
  documents: createTaskmasterDocumentsService(),
  resolveProjectPathById: (projectId) => projectsDb.getProjectPathById(projectId),
  taskmasterService,
});
