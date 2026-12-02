import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import type { PendingPermissionRequest } from '@/shared/types';
import PermissionRequestsBanner from '@/modules/chat/composer/PermissionRequestsBanner';

type Decision = { ids: string | string[]; decision: Record<string, unknown> };

const renderBanner = (requests: PendingPermissionRequest[]) => {
  const decisions: Decision[] = [];
  const view = render(
    <PermissionRequestsBanner
      pendingPermissionRequests={requests}
      providerLabel="Claude"
      handlePermissionDecision={(ids, decision) => decisions.push({ ids, decision })}
      handleGrantToolPermission={() => ({ success: true })}
    />,
  );
  return { ...view, decisions };
};

const bash = (requestId: string, command: string, extra: Record<string, unknown> = {}): PendingPermissionRequest => ({
  requestId,
  toolName: 'Bash',
  input: { command, ...extra },
});

test('the whole command is on screen before it is approved', () => {
  const command = 'cat <<EOF\nline one\nline two\nEOF';
  const { container, getByRole } = renderBanner([bash('a', command, { run_in_background: true })]);

  const region = getByRole('region', { name: 'Tool input' });
  assert.equal(region.querySelector('pre')?.textContent, command);
  assert.match(region.textContent ?? '', /run_in_background/);
  assert.equal(container.querySelector('details') === null, true, 'nothing about the call is collapsed');
});

test('Allow & remember answers only identical calls, not others the rule would cover', () => {
  const { getAllByText, decisions } = renderBanner([
    bash('a', 'npm test'),
    bash('b', 'npm publish'),
    bash('c', 'npm test'),
  ]);

  fireEvent.click(getAllByText('Allow & remember')[0]);
  assert.deepEqual(decisions, [{ ids: ['a', 'c'], decision: { allow: true, rememberEntry: 'Bash(npm:*)' } }]);
});

test('a compound command can be allowed once but not remembered', () => {
  const { getByText, decisions } = renderBanner([bash('a', 'cd src && make')]);

  assert.equal((getByText('Allow & remember').closest('button') as HTMLButtonElement).disabled, true);
  assert.ok(getByText(/can only be allowed once/));
  fireEvent.click(getByText('Allow once'));
  assert.deepEqual(decisions, [{ ids: 'a', decision: { allow: true } }]);
});
