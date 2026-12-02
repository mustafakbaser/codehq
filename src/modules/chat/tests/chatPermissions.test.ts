import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildClaudeToolPermissionEntry } from '@/modules/chat/utils/chatPermissions';

test('buildClaudeToolPermissionEntry derives a scoped git command from JSON input', () => {
  assert.equal(
    buildClaudeToolPermissionEntry('Bash', JSON.stringify({ command: 'git status' })),
    'Bash(git status:*)',
  );
});

test('buildClaudeToolPermissionEntry saves no rule for a command it cannot read', () => {
  // The bare tool name would allow every later command.
  assert.equal(buildClaudeToolPermissionEntry('Bash', '{"command":'), null);
  assert.equal(buildClaudeToolPermissionEntry('Bash', JSON.stringify({ command: false })), null);
  assert.equal(buildClaudeToolPermissionEntry('PowerShell', { command: 'Get-ChildItem' }), null);
});

test('buildClaudeToolPermissionEntry accepts an already parsed tool input', () => {
  assert.equal(buildClaudeToolPermissionEntry('Bash', { command: 'npm test' }), 'Bash(npm:*)');
  assert.equal(buildClaudeToolPermissionEntry('Bash', { command: 'git commit -m "fix it"' }), 'Bash(git commit:*)');
  assert.equal(buildClaudeToolPermissionEntry('Read', { file_path: '/a' }), 'Read');
});

test('buildClaudeToolPermissionEntry saves no rule for anything but one plain command', () => {
  for (const command of [
    'cd src && ls',
    'ls; rm x',
    'ls | sh',
    'ls > out',
    'ls $(sh x)',
    'ls `sh x`',
    'ls\nrm x',
    'l\\s x',
    '"my tool" x',
    'PATH=. ls',
    'git -c alias.x=y x',
    'ls &',
  ]) {
    assert.equal(buildClaudeToolPermissionEntry('Bash', { command }), null, command);
  }
});
