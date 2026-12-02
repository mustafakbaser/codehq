import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { runMigrations } from '@/modules/database/migrations.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'projects-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('projectsDb.createProjectPath returns created for fresh paths', async () => {
  await withIsolatedDatabase(() => {
    const created = projectsDb.createProjectPath('/workspace/new-project');

    assert.equal(created.outcome, 'created');
    assert.ok(created.project);
    assert.equal(created.project?.project_path, '/workspace/new-project');
    assert.equal(created.project?.isArchived, 0);
  });
});

test('projectsDb.createProjectPath returns reactivated_archived for archived duplicates', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/archived-project', 'Archived Project');
    assert.equal(initial.outcome, 'created');
    assert.ok(initial.project);

    projectsDb.updateProjectIsArchived('/workspace/archived-project', true);

    const reused = projectsDb.createProjectPath('/workspace/archived-project', 'Renamed Project');
    assert.equal(reused.outcome, 'reactivated_archived');
    assert.ok(reused.project);
    assert.equal(reused.project?.project_id, initial.project?.project_id);
    assert.equal(reused.project?.isArchived, 0);
  });
});

test('projectsDb.createProjectPath returns active_conflict for active duplicates', async () => {
  await withIsolatedDatabase(() => {
    const initial = projectsDb.createProjectPath('/workspace/active-project');
    assert.equal(initial.outcome, 'created');
    assert.ok(initial.project);

    const conflict = projectsDb.createProjectPath('/workspace/active-project');
    assert.equal(conflict.outcome, 'active_conflict');
    assert.ok(conflict.project);
    assert.equal(conflict.project?.project_id, initial.project?.project_id);
    assert.equal(conflict.project?.isArchived, 0);
  });
});

const trustOf = (projectPath: string) => projectsDb.getProjectPath(projectPath)?.settings_trust;

test('a project starts undecided and only an explicit decision trusts exactly its path', async () => {
  await withIsolatedDatabase(() => {
    const { project } = projectsDb.createProjectPath('/workspace/app');
    assert.ok(project);
    assert.equal(project.settings_trust, 'undecided');
    assert.equal(projectsDb.isProjectSettingsTrusted('/workspace/app'), false);

    projectsDb.updateSettingsTrustById(project.project_id, 'trusted');
    assert.equal(projectsDb.isProjectSettingsTrusted('/workspace/app'), true);
    for (const other of ['/workspace/app/vendor/clone', '/workspace', '/workspace/app2', '/workspace/unknown']) {
      assert.equal(projectsDb.isProjectSettingsTrusted(other), false, other);
    }

    projectsDb.updateSettingsTrustById(project.project_id, 'restricted');
    assert.equal(projectsDb.isProjectSettingsTrusted('/workspace/app'), false);
    assert.throws(() => projectsDb.updateSettingsTrustById(project.project_id, 'anything' as never), /CHECK/);
  });
});

test('trust survives archive and restore, and ends with deletion, re-adding or replaced content', async () => {
  await withIsolatedDatabase(() => {
    const { project } = projectsDb.createProjectPath('/workspace/app');
    assert.ok(project);
    projectsDb.updateSettingsTrustById(project.project_id, 'trusted');

    projectsDb.updateProjectIsArchivedById(project.project_id, true);
    projectsDb.updateProjectIsArchivedById(project.project_id, false);
    projectsDb.createProjectPath('/workspace/app');
    assert.equal(trustOf('/workspace/app'), 'trusted');

    projectsDb.updateProjectIsArchivedById(project.project_id, true);
    assert.equal(projectsDb.createProjectPath('/workspace/app').project?.settings_trust, 'undecided');

    projectsDb.updateSettingsTrustById(project.project_id, 'trusted');
    projectsDb.resetSettingsTrust('/workspace/app');
    assert.equal(trustOf('/workspace/app'), 'undecided');

    projectsDb.updateSettingsTrustById(project.project_id, 'trusted');
    projectsDb.deleteProjectById(project.project_id);
    projectsDb.createProjectPath('/workspace/app');
    assert.equal(trustOf('/workspace/app'), 'undecided');
  });
});

test('the trust migration keeps existing projects trusted once, and its rollback removes the column', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const { project } = projectsDb.createProjectPath('/workspace/existing');
    assert.ok(project);
    const rollback = await readFile(
      new URL('../migrations/project-settings-trust.rollback.sql', import.meta.url),
      'utf8',
    );

    db.exec(rollback);
    const columns = db.prepare('PRAGMA table_info(projects)').all() as { name: string }[];
    assert.equal(columns.some((column) => column.name === 'settings_trust'), false);
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM projects').get() as { count: number }).count,
      1,
    );

    runMigrations(db);
    assert.equal(trustOf('/workspace/existing'), 'trusted');

    // Later starts must not trust what was added or restricted since.
    projectsDb.createProjectPath('/workspace/new');
    projectsDb.updateSettingsTrustById(project.project_id, 'restricted');
    runMigrations(db);
    assert.equal(trustOf('/workspace/new'), 'undecided');
    assert.equal(trustOf('/workspace/existing'), 'restricted');
    assert.throws(() => db.exec("UPDATE projects SET settings_trust = 'other'"), /CHECK/);
  });
});
