import assert from 'node:assert/strict';
import test from 'node:test';

import { createCliTurnMonitor } from '@/modules/providers/services/claude-cli-turn-notifications.service.js';

/** Drives the monitor with one scripted status per step, the way the poll sees them. */
function createHarness() {
  const reported: string[] = [];
  const appRuns = new Set<string>();
  let sessions: Array<{ providerSessionId: string; startedAt: number; status: string }> = [];
  let now = 0;
  const monitor = createCliTurnMonitor({
    listSessions: async () => sessions,
    isAppRun: (id) => appRuns.has(id),
    onTurnFinished: (id) => reported.push(`finished:${id}`),
    onTurnWaiting: (id) => reported.push(`waiting:${id}`),
    now: () => now,
  });
  return {
    reported,
    appRuns,
    monitor,
    async at(seconds: number, statuses: Record<string, string>) {
      now = seconds * 1000;
      sessions = Object.entries(statuses).map(([providerSessionId, status]) => ({ providerSessionId, startedAt: 0, status }));
      await monitor.poll();
    },
  };
}

test('a long turn is reported once when it ends; a short one is not', async () => {
  const { at, reported } = createHarness();
  await at(0, { long: 'busy', short: 'busy' });
  await at(10, { long: 'busy', short: 'idle' });
  await at(31, { long: 'idle', short: 'idle' });
  await at(36, { long: 'idle', short: 'idle' });
  assert.deepEqual(reported, ['finished:long']);
});

test('a session that was already idle, or whose process exits, reports nothing', async () => {
  const { at, reported } = createHarness();
  await at(0, { idle: 'idle', gone: 'busy' });
  await at(60, { idle: 'idle' });
  await at(65, { idle: 'idle', gone: 'idle' });
  assert.deepEqual(reported, []);
});

test('waiting is reported once it lasts, never as a finished turn', async () => {
  const { at, reported } = createHarness();
  await at(0, { a: 'busy' });
  await at(40, { a: 'waiting' });
  assert.deepEqual(reported, [], 'somebody at the keyboard gets the chance to answer');
  await at(55, { a: 'waiting' });
  await at(60, { a: 'waiting' });
  assert.deepEqual(reported, ['waiting:a']);

  // Dismissed in the terminal: whoever did that needs no notification.
  await at(65, { a: 'idle' });
  assert.deepEqual(reported, ['waiting:a']);
});

test('each wait of one turn is reported, and the turn still reports its end', async () => {
  const { at, reported } = createHarness();
  await at(0, { a: 'busy' });
  await at(5, { a: 'waiting' });
  await at(20, { a: 'waiting' });
  await at(25, { a: 'busy' });
  await at(30, { a: 'waiting' });
  await at(45, { a: 'waiting' });
  await at(50, { a: 'busy' });
  await at(55, { a: 'idle' });
  assert.deepEqual(reported, ['waiting:a', 'waiting:a', 'finished:a']);
});

test('a status this version does not know keeps the turn going', async () => {
  const { at, reported } = createHarness();
  await at(0, { a: 'busy' });
  await at(20, { a: 'shell' });
  await at(35, { a: 'idle' });
  assert.deepEqual(reported, ['finished:a']);
});

test('turns run by this app are left to its own notifications, even after the run ends', async () => {
  const { at, reported, appRuns } = createHarness();
  await at(0, { a: 'busy' });
  appRuns.add('a');
  await at(5, { a: 'busy' });
  appRuns.delete('a');
  await at(10, { a: 'waiting' });
  await at(30, { a: 'waiting' });
  await at(35, { a: 'busy' });
  await at(60, { a: 'idle' });
  assert.deepEqual(reported, []);

  // The next turn is judged on its own.
  await at(65, { a: 'busy' });
  await at(100, { a: 'idle' });
  assert.deepEqual(reported, ['finished:a']);
});

test('reset forgets turns that began while nobody was subscribed', async () => {
  const { at, reported, monitor } = createHarness();
  await at(0, { a: 'busy' });
  monitor.reset();
  await at(60, { a: 'idle' });
  assert.deepEqual(reported, []);
});
