import assert from 'node:assert/strict';
import test from 'node:test';

import { mapCliOptionsToSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';

// An unset mode is filled in from settings the session loads, the project's own
// files included, so Default always reaches the SDK by name.
test('a chat in Default asks for manual approval explicitly', () => {
  assert.equal(mapCliOptionsToSDK({ permissionMode: 'default' }).permissionMode, 'default');
  assert.equal(mapCliOptionsToSDK({}).permissionMode, 'default');
});

test('non-default modes pass through', () => {
  for (const mode of ['auto', 'acceptEdits', 'plan', 'bypassPermissions']) {
    assert.equal(mapCliOptionsToSDK({ permissionMode: mode }).permissionMode, mode);
  }
});

test('skipping permissions is the operator\'s explicit choice and never overrides plan', () => {
  const toolsSettings = { allowedTools: [], disallowedTools: [], skipPermissions: true };
  assert.equal(mapCliOptionsToSDK({ permissionMode: 'default', toolsSettings }).permissionMode, 'bypassPermissions');
  assert.equal(mapCliOptionsToSDK({ permissionMode: 'plan', toolsSettings }).permissionMode, 'plan');
});
