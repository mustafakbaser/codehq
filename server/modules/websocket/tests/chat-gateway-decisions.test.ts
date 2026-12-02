import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { handleChatConnection, runDetachedChatTurn } from '@/modules/websocket/services/chat-websocket.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';
import type { AnyRecord } from '@/shared/types.js';

const SESSION_ID = 'gateway-decisions';

/** A running session on a temp database. */
async function withRunningSession(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-gateway-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId: 1,
    });
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('only a literal true approves a tool', async () => {
  await withRunningSession(async () => {
    const decisions: unknown[] = [];
    const socket = Object.assign(new EventEmitter(), { readyState: 1, send: () => undefined });
    handleChatConnection(socket as never, { user: { id: 1 } } as never, {
      runtime: {
        resolveToolApproval: (_requestId: string, decision: AnyRecord) => decisions.push(decision.allow),
      } as never,
    });

    for (const allow of [true, false, 'false', 'true', 1, {}, undefined]) {
      socket.emit('message', JSON.stringify({ type: 'chat.permission-response', requestId: 'request', allow }));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.deepEqual(decisions, [true, false, false, false, false, false, false]);
  });
});

for (const aborted of [false, true]) {
  test(`a detached turn ${aborted ? 'starts after' : 'does not start beside'} a run that ${aborted ? 'was' : 'could not be'} stopped`, async () => {
    await withRunningSession(async () => {
      let spawned = 0;
      const result = await runDetachedChatTurn(
        { sessionId: SESSION_ID, userId: 1, content: 'hello', interruptActiveRun: true },
        {
          runtime: {
            hasRuntime: () => true,
            abort: async () => aborted,
            spawn: async () => { spawned += 1; },
            run: async () => { spawned += 1; },
          } as never,
        },
      );

      assert.equal(result.started, aborted);
      assert.equal(spawned, aborted ? 1 : 0);
      if (!aborted) {
        assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true, 'the first run is still the session\'s run');
      }
    });
  });
}
