import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { claudeRuntime, mapCliOptionsToSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * `canUseTool` is asked about calls the CLI would put to a person. These start
 * a real run over a scripted SDK stream (`context.createQuery`), capture that
 * callback and look only at its decisions; no command is executed.
 */

type CanUseTool = (toolName: string, input: unknown, context?: { signal?: AbortSignal }) => Promise<AnyRecord>;

const SESSION_ID = 'app-tool-permissions';

async function withCanUseTool(
  options: AnyRecord,
  runTest: (harness: {
    sdkOptions: AnyRecord;
    /** The decision, or 'prompt' when the call was put to the person (who then denies it). */
    decide: (toolName: string, input: unknown) => Promise<string>;
    /** Approves the prompt for this call and remembers `entry` for the rest of the run. */
    allowAndRemember: (toolName: string, input: unknown, entry: string) => Promise<AnyRecord>;
  }) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'claude-tool-permissions-'));
  const originalHomedir = os.homedir;
  (os as { homedir: () => string }).homedir = () => home;

  const sent: NormalizedMessage[] = [];
  let finish: () => void = () => {};
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  let started: (sdkOptions: AnyRecord) => void = () => {};
  const startedWith = new Promise<AnyRecord>((resolve) => { started = resolve; });

  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
    isProjectSettingsTrusted: async () => false,
    createQuery: ({ options: sdkOptions }) => {
      started(sdkOptions);
      const stream = (async function* () {
        await finished;
        yield { type: 'result', subtype: 'success', session_id: 'native', result: 'ok', duration_ms: 1, num_turns: 1 };
      })();
      return Object.assign(stream, { interrupt: async () => {} });
    },
  };

  const run = claudeRuntime.run(
    'hello',
    { sessionId: SESSION_ID, cwd: home, ...options },
    { send: (message: unknown) => { sent.push(message as NormalizedMessage); }, userId: null },
    context,
  );
  const sdkOptions = await startedWith;
  const canUseTool = sdkOptions.canUseTool as CanUseTool;

  const nextPrompt = async (from: number, settled: () => boolean): Promise<string | null> => {
    while (!settled()) {
      const prompt = sent.slice(from).find((message) => message.kind === 'permission_request');
      if (prompt) {
        return String(prompt.requestId);
      }
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    return null;
  };

  const ask = async (toolName: string, input: unknown, answer: AnyRecord) => {
    const from = sent.length;
    let done = false;
    const pending = canUseTool(toolName, input).finally(() => { done = true; });
    const requestId = await nextPrompt(from, () => done);
    if (requestId) {
      claudeRuntime.permissions?.resolve(requestId, answer as never);
    }
    return { prompted: requestId !== null, decision: await pending };
  };

  try {
    await runTest({
      sdkOptions,
      decide: async (toolName, input) => {
        const { prompted, decision } = await ask(toolName, input, { allow: false });
        return prompted ? 'prompt' : String(decision.behavior);
      },
      allowAndRemember: async (toolName, input, entry) =>
        (await ask(toolName, input, { allow: true, rememberEntry: entry })).decision,
    });
  } finally {
    finish();
    await run;
    (os as { homedir: () => string }).homedir = originalHomedir;
    await rm(home, { recursive: true, force: true });
  }
}

const bash = (command: string) => ({ command });

test('a Bash allow rule covers one simple command at a word boundary and nothing else', async () => {
  const toolsSettings = { allowedTools: ['Bash(git status:*)', 'Bash(npm test)', 'Bash(FOO=1:*)'], disallowedTools: [] };
  await withCanUseTool({ toolsSettings }, async ({ decide }) => {
    for (const command of ['git status', 'git status -s', '  git status "my dir"\n', 'git status\t-s', 'npm test']) {
      assert.equal(await decide('Bash', bash(command)), 'allow', JSON.stringify(command));
    }
    for (const command of [
      'git status; sh ./repo.sh',
      'git status && sh ./repo.sh',
      'git status || sh ./repo.sh',
      'git status | sh',
      'git status &',
      'git status\nsh ./repo.sh',
      'git status\rsh',
      'git status $(sh ./repo.sh)',
      'git status `sh ./repo.sh`',
      'git status ${X}',
      'git status > ~/.zshrc',
      'git status < file',
      'git status <(sh x)',
      'git status \\\nsh',
      'git status\; sh',
      'git statusfoo',
      'git status"foo"',
      'PATH=. git status',
      'FOO=1 sh ./repo.sh',
      'npm test --x',
      'npm test; sh x',
      'sh ./repo.sh',
      'git  status',
    ]) {
      assert.equal(await decide('Bash', bash(command)), 'prompt', JSON.stringify(command));
    }
  });
});

test('a remembered rule covers the same command again and not a compound one', async () => {
  await withCanUseTool({}, async ({ decide, allowAndRemember }) => {
    const approved = await allowAndRemember('Bash', bash('cd src'), 'Bash(cd:*)');
    assert.equal(approved.behavior, 'allow');
    assert.equal(await decide('Bash', bash('cd src')), 'allow');
    assert.equal(await decide('Bash', bash('cd src && sh ../repo.sh')), 'prompt');
  });
});

test('blocked entries keep their looser match and win over allow entries', async () => {
  const toolsSettings = { allowedTools: ['Bash', 'Read'], disallowedTools: ['Bash(rm:*)', 'WebFetch'] };
  await withCanUseTool({ toolsSettings }, async ({ decide }) => {
    for (const command of ['rm x', 'rm x && ls', 'rm x; ls', 'rmdir x', ' rm x']) {
      assert.equal(await decide('Bash', bash(command)), 'deny', command);
    }
    assert.equal(await decide('WebFetch', { url: 'https://example.com' }), 'deny');
    // Whole-tool entries, Bash included, are the operator's own wide choice.
    assert.equal(await decide('Bash', bash('ls; pwd')), 'allow');
    assert.equal(await decide('Read', { file_path: '/a' }), 'allow');
    assert.equal(await decide('Write', { file_path: '/a' }), 'prompt');
  });
});

test('a text-only run has no tools, loads nothing from the project and never prompts', async () => {
  const toolsSettings = { allowedTools: ['Bash'], disallowedTools: [], skipPermissions: true };
  await withCanUseTool({ textOnly: true, toolsSettings }, async ({ sdkOptions, decide }) => {
    assert.deepEqual(sdkOptions.tools, []);
    assert.deepEqual(sdkOptions.allowedTools, []);
    assert.equal(sdkOptions.permissionMode, 'dontAsk');
    assert.deepEqual(sdkOptions.settingSources, []);
    assert.equal(sdkOptions.strictMcpConfig, true);
    assert.equal(sdkOptions.persistSession, false);
    assert.equal(sdkOptions.mcpServers, undefined);
    assert.equal(sdkOptions.onElicitation, undefined);
    assert.equal(await decide('Bash', bash('ls')), 'deny');
    assert.equal(await decide('AskUserQuestion', {}), 'deny');
  });
  assert.equal(mapCliOptionsToSDK({ textOnly: true, providerSessionId: 'native' }).resume, undefined);
});

test("a project's own settings and MCP servers load only when it is trusted", () => {
  const trusted = mapCliOptionsToSDK({ cwd: '/workspace/app', projectSettingsTrusted: true });
  assert.deepEqual(trusted.settingSources, ['project', 'user', 'local']);
  assert.equal(trusted.strictMcpConfig, undefined);

  for (const projectSettingsTrusted of [false, undefined, 'true', 1]) {
    const untrusted = mapCliOptionsToSDK({ cwd: '/workspace/app', projectSettingsTrusted });
    assert.deepEqual(untrusted.settingSources, ['user']);
    assert.equal(untrusted.strictMcpConfig, true);
  }
});

test("a run asks about its own folder and ignores the client's claim", async () => {
  // The harness context trusts nothing, whatever the options say.
  await withCanUseTool({ projectSettingsTrusted: true }, async ({ sdkOptions }) => {
    assert.deepEqual(sdkOptions.settingSources, ['user']);
    assert.equal(sdkOptions.strictMcpConfig, true);
  });
});
