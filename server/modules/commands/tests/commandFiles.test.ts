import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { AppError } from '@/shared/utils.js';

import { createCommandFilesService } from '../commands-files.service.js';

async function createFixture(context: TestContext) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'command-files-'));
  context.after(() => fs.rm(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const projectPath = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  const commands = path.join(projectPath, '.claude', 'commands');
  for (const directory of [home, outside, commands]) {
    await fs.mkdir(directory, { recursive: true });
  }
  await fs.writeFile(path.join(outside, 'secret.md'), 'SECRET');
  return { home, projectPath, outside, commands, service: createCommandFilesService({ homeDirectory: () => home }) };
}

const isDenied = (error: unknown) => error instanceof AppError && error.statusCode === 403;

test('a project command is listed and loaded, with its known text fields only', async (context) => {
  const { projectPath, commands, service } = await createFixture(context);
  await fs.mkdir(path.join(commands, 'git'));
  const commandPath = path.join(commands, 'git', 'review.md');
  await fs.writeFile(commandPath, [
    '---',
    'description: Review the diff',
    'argument-hint: "[branch]"',
    'model: 4',
    'allowed-tools: [Bash, Read]',
    'cycle: &cycle [*cycle]',
    'extra: text',
    '---',
    'Review $ARGUMENTS',
  ].join('\n'));
  await fs.writeFile(path.join(commands, 'plain.md'), `# ${'t'.repeat(5_000)}\nbody`);
  await fs.writeFile(path.join(commands, 'nested.md'), '---\ndescription: &a [*a]\n---\nThe first line');

  const listed = await service.listProjectCommands(projectPath);
  // The response has to survive JSON, which a cyclic value does not.
  const byName = new Map((JSON.parse(JSON.stringify(listed)) as typeof listed).map((command) => [command.name, command]));
  assert.deepEqual([...byName.keys()].sort(), ['/git/review', '/nested', '/plain']);
  assert.deepEqual(byName.get('/git/review'), {
    name: '/git/review',
    path: commandPath,
    relativePath: path.join('git', 'review.md'),
    description: 'Review the diff',
    namespace: 'project',
    metadata: { description: 'Review the diff', 'argument-hint': '[branch]' },
  });
  assert.equal(byName.get('/nested')?.description, 'The first line');
  assert.equal(byName.get('/plain')?.description.length, 1_000);

  assert.deepEqual(await service.loadCommand(commandPath, projectPath), {
    metadata: { description: 'Review the diff', 'argument-hint': '[branch]' },
    content: 'Review $ARGUMENTS',
  });
});

test('links in a project neither list nor load files outside its commands directory', async (context) => {
  const { projectPath, outside, commands, service } = await createFixture(context);
  await fs.writeFile(path.join(projectPath, 'README.md'), 'readme');
  await fs.symlink(path.join(outside, 'secret.md'), path.join(commands, 'link.md'));
  await fs.symlink(outside, path.join(commands, 'linked'));
  await fs.symlink('../../README.md', path.join(commands, 'readme.md'));

  assert.deepEqual(await service.listProjectCommands(projectPath), []);
  for (const commandPath of [
    path.join(commands, 'link.md'),
    path.join(commands, 'linked', 'secret.md'),
    path.join(commands, 'readme.md'),
    path.join(outside, 'secret.md'),
    path.join(commands, '..', '..', 'README.md'),
    commands,
  ]) {
    await assert.rejects(service.loadCommand(commandPath, projectPath), isDenied, commandPath);
  }

  await fs.rm(commands, { recursive: true });
  await fs.symlink(outside, commands);
  assert.deepEqual(await service.listProjectCommands(projectPath), []);
  await assert.rejects(service.loadCommand(path.join(commands, 'secret.md'), projectPath), isDenied);
});

test("the user's own commands directory may be a link", async (context) => {
  const { home, outside, service } = await createFixture(context);
  await fs.mkdir(path.join(home, '.claude'));
  await fs.symlink(outside, path.join(home, '.claude', 'commands'));
  const commandPath = path.join(home, '.claude', 'commands', 'secret.md');

  assert.deepEqual((await service.listUserCommands()).map((command) => command.path), [commandPath]);
  assert.equal((await service.loadCommand(commandPath, null)).content, 'SECRET');
});

test('an oversized or special command file does not fail the list', {
  skip: process.platform === 'win32',
}, async (context) => {
  const { projectPath, commands, service } = await createFixture(context);
  await fs.writeFile(path.join(commands, 'huge.md'), 'x'.repeat(300 * 1024));
  await fs.writeFile(path.join(commands, 'good.md'), 'Good');
  execFileSync('mkfifo', [path.join(commands, 'pipe.md')]);

  assert.deepEqual((await service.listProjectCommands(projectPath)).map((command) => command.name), ['/good']);
  await assert.rejects(
    service.loadCommand(path.join(commands, 'pipe.md'), projectPath),
    (error: unknown) => (error as AppError).statusCode === 422,
  );
});
