import type { ChatMessage, ClaudePermissionSuggestion, PermissionGrantResult } from '@/shared/types';
import { getClaudeSettings, saveClaudePermissions } from '@/modules/chat/utils/chatStorage';

// A saved rule covers one simple command, so a command line with any of these
// has no rule that would cover it. Must stay in step with the allow matcher in
// the server's Claude runtime (`isAllowedByEntry`).
// eslint-disable-next-line no-control-regex
const COMPOUND_SHELL_SYNTAX = /[;&|<>`$()\\\u0000-\u0008\u000a-\u001f\u007f]/;

// Words that make up a rule's prefix must mean the same to the shell and to the
// rule: no quoting, no patterns and no separators of the rule list itself.
const PLAIN_WORD = /^[^\s"'*?[\]{},=]+$/;

// Tools that run a shell command but have no prefix rules here: their bare name
// would allow every command.
const OTHER_SHELL_TOOLS = new Set(['PowerShell', 'Monitor']);

/**
 * The allow rule "Allow & remember" saves for a tool call, or null when no rule
 * would cover just this kind of call.
 *
 * A Bash rule is the command's first word (two for git), and only for a single
 * simple command: remembering `cd src && make` as `cd` would promise something
 * about `make` that nobody approved. An unreadable command gets no rule either,
 * since the bare tool name would allow every command.
 */
export function buildClaudeToolPermissionEntry(toolName?: string, toolInput?: unknown) {
  if (!toolName) return null;
  if (OTHER_SHELL_TOOLS.has(toolName)) return null;
  if (toolName !== 'Bash') return toolName;

  let parsed: unknown = toolInput;
  if (typeof toolInput === 'string') {
    try {
      parsed = JSON.parse(toolInput) as unknown;
    } catch {
      return null;
    }
  }

  const command = parsed && typeof parsed === 'object' && 'command' in parsed && typeof parsed.command === 'string'
    ? parsed.command.trim()
    : '';
  if (!command || COMPOUND_SHELL_SYNTAX.test(command)) return null;

  const [program, subcommand] = command.split(/[ \t]+/);
  if (!PLAIN_WORD.test(program)) return null;

  if (program === 'git' && subcommand) {
    // `git -c key=value` runs whatever the value names, so it is not a subcommand.
    return PLAIN_WORD.test(subcommand) && !subcommand.startsWith('-') ? `Bash(git ${subcommand}:*)` : null;
  }
  return `Bash(${program}:*)`;
}

export function formatToolInputForDisplay(input: unknown) {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

export function getClaudePermissionSuggestion(
  message: ChatMessage | null | undefined,
  provider: string,
): ClaudePermissionSuggestion | null {
  if (provider !== 'claude') return null;
  if (!message?.toolResult?.isError) return null;

  const toolName = message?.toolName;
  const entry = buildClaudeToolPermissionEntry(toolName, message.toolInput);
  if (!entry) return null;

  const settings = getClaudeSettings();
  const isAllowed = settings.allowedTools.includes(entry);
  return { toolName: toolName || 'UnknownTool', entry, isAllowed };
}

export function grantClaudeToolPermission(entry: string | null): PermissionGrantResult {
  if (!entry) return { success: false };

  const settings = getClaudeSettings();
  const alreadyAllowed = settings.allowedTools.includes(entry);
  const nextAllowed = alreadyAllowed ? settings.allowedTools : [...settings.allowedTools, entry];
  const nextDisallowed = settings.disallowedTools.filter((tool) => tool !== entry);
  const updatedSettings = {
    ...settings,
    allowedTools: nextAllowed,
    disallowedTools: nextDisallowed,
  };

  saveClaudePermissions({
    allowedTools: nextAllowed,
    disallowedTools: nextDisallowed,
    skipPermissions: settings.skipPermissions,
  });
  return { success: true, alreadyAllowed, updatedSettings };
}
