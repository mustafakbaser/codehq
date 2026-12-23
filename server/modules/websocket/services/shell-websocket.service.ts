import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';
import { WebSocket, type RawData } from 'ws';

import { resolveCodexCommandLine } from '@/modules/providers/index.js';
import { parseIncomingJsonObject, stripAnsiSequences } from '@/shared/utils.js';

type ShellIncomingMessage = {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
  projectPath?: string;
  sessionId?: string;
  hasSession?: boolean;
  provider?: string;
  initialCommand?: string;
  isPlainShell?: boolean;
  forceRestart?: boolean;
  bypassPermissions?: boolean;
  colorScheme?: string;
};

type ShellColorScheme = 'light' | 'dark';

type UrlDetectionState = {
  /** End of the text scanned last, so a URL split between chunks is seen whole. */
  carry: string;
  announced: Set<string>;
};

type PtySessionEntry = {
  pty: IPty;
  ws: WebSocket | null;
  buffer: string[];
  timeoutId: NodeJS.Timeout | null;
  // When the pty last showed signs of life (ms since the epoch): its latest
  // output, or the moment its client detached if that came later. A detached
  // pty is only ended once it has been quiet for the whole timeout.
  lastActivityAt: number;
  projectPath: string;
  sessionId: string | null;
  /** What a restart replaces: this terminal in any permission mode. */
  restartKey: string;
  urlDetection: UrlDetectionState;
  // The app theme a Claude CLI in this pty was launched for; null for any other
  // program. A running CLI keeps its launch-time colours, so a reattaching
  // client needs this, not its own current theme, to know if they differ.
  claudeColorScheme: ShellColorScheme | null;
};

const ptySessionsMap = new Map<string, PtySessionEntry>();
// How long a detached pty may go without output before it is ended.
const PTY_SESSION_TIMEOUT = 30 * 60 * 1000;
// Bounds on URL detection. Programs print what they like, every chunk is
// scanned on the event loop all sessions share, and only sign-in URLs matter.
const URL_SCAN_CHUNK_LIMIT = 32_768;
const URL_SCAN_CARRY_LIMIT = 4_096;
const URL_MAX_LENGTH = 2_048;
const URL_MAX_CONTINUATION_LINES = 8;
const URLS_PER_CHUNK_LIMIT = 16;
const ANNOUNCED_URLS_LIMIT = 256;
const TRAILING_URL_PUNCTUATION_REGEX = /[)\]}>.,;:!?]+$/;
const URL_REGEX = /https?:\/\/[^\s<>"'`\\\x1b\x07]+/gi;
const URL_CONTINUATION_REGEX = /^[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/;

function createUrlDetectionState(): UrlDetectionState {
  return { carry: '', announced: new Set() };
}

function normalizeDetectedUrl(url: string): string | null {
  const cleanedUrl = url.trim().replace(TRAILING_URL_PUNCTUATION_REGEX, '');
  if (!cleanedUrl) {
    return null;
  }

  try {
    const parsedUrl = new URL(cleanedUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return null;
    }
    return parsedUrl.toString();
  } catch {
    return null;
  }
}

/** Finds the URLs nearest to the end of the text, where the newest output is. */
function extractUrlsFromText(value: string): string[] {
  const urls = new Set<string>();
  const lines = value.split(/\r?\n/);

  for (let lineIndex = lines.length - 1; lineIndex >= 0 && urls.size < URLS_PER_CHUNK_LIMIT; lineIndex -= 1) {
    const matches = lines[lineIndex].match(URL_REGEX);
    if (!matches) {
      continue;
    }

    // Terminal width can split a URL across lines, so valid URL characters on
    // immediately following lines are joined before the URL is validated.
    let combinedUrl = matches[0];
    const lastLine = Math.min(lines.length - 1, lineIndex + URL_MAX_CONTINUATION_LINES);
    for (let nextIndex = lineIndex + 1; nextIndex <= lastLine; nextIndex += 1) {
      const continuation = lines[nextIndex].trim();
      if (
        !continuation
        || combinedUrl.length + continuation.length > URL_MAX_LENGTH
        || !URL_CONTINUATION_REGEX.test(continuation)
      ) {
        break;
      }
      combinedUrl += continuation;
    }

    for (const url of [...matches.slice(-URLS_PER_CHUNK_LIMIT), combinedUrl]) {
      if (url.length <= URL_MAX_LENGTH && urls.size < URLS_PER_CHUNK_LIMIT) {
        urls.add(url);
      }
    }
  }

  return [...urls];
}

/**
 * Tells the client which app theme the Claude CLI in its pty was launched for,
 * so the Shell can suggest a restart once the app theme no longer matches it.
 * Clients that predate this frame ignore unknown frame types.
 */
function sendClaudeColorScheme(ws: WebSocket, colorScheme: ShellColorScheme | null): void {
  if (colorScheme && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'claude_theme', colorScheme }));
  }
}

function shouldAutoOpenUrlFromOutput(value: string): boolean {
  const normalizedOutput = value.toLowerCase();
  return (
    normalizedOutput.includes("browser didn't open") ||
    normalizedOutput.includes('open this url') ||
    normalizedOutput.includes('continue in your browser') ||
    normalizedOutput.includes('press enter to open') ||
    normalizedOutput.includes('open_url:')
  );
}

type ShellWebSocketDependencies = {
  resolveProviderSessionId: (
    sessionId: string,
    provider: string,
  ) => string | null | undefined;
  spawnPty?: typeof pty.spawn;
  /** Program and arguments that start Codex; tests replace the real resolver. */
  resolveCodexCommandLine?: () => string[] | null;
};

/**
 * Reads a string field from untyped payloads and falls back when absent.
 */
function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * Reads a boolean field from untyped payloads and falls back when absent.
 */
function readBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Reads a finite number field from untyped payloads and falls back when absent.
 */
function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Reads the app theme the Shell tab is painted in. Older clients send none and
 * anything unexpected is ignored, which keeps the launch exactly as before.
 */
function readColorScheme(value: unknown): ShellColorScheme | null {
  return value === 'light' || value === 'dark' ? value : null;
}

/**
 * Parses incoming websocket shell messages and keeps processing safe when
 * malformed payloads are received.
 */
function parseShellMessage(rawMessage: RawData): ShellIncomingMessage | null {
  const payload = parseIncomingJsonObject(rawMessage);
  if (!payload) {
    return null;
  }

  return payload as ShellIncomingMessage;
}

// The first character may not be a dash: a CLI would read the id, a separate
// word on its command line, as an option.
const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_.\-:]*$/;

function resolveResumeSessionId(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies
): string {
  const hasSession = readBoolean(message.hasSession);
  const sessionId = readString(message.sessionId);
  const provider = readString(message.provider, 'claude');

  if (!hasSession || !sessionId) {
    return '';
  }

  let resumeSessionId: string | null | undefined;
  try {
    resumeSessionId = dependencies.resolveProviderSessionId(sessionId, provider);
  } catch (error) {
    console.error('Failed to resolve provider session ID:', error);
    resumeSessionId = undefined;
  }

  const resolvedSessionId = resumeSessionId === undefined ? sessionId : resumeSessionId;
  if (!resolvedSessionId || !SAFE_SESSION_ID_PATTERN.test(resolvedSessionId)) {
    return '';
  }

  return resolvedSessionId;
}

/**
 * Names a terminal by everything that decides what runs in it, so that an init
 * never attaches to a terminal started with other settings. `restartKey` leaves
 * the permission mode out: switching it restarts the terminal in the other mode.
 */
function buildPtySessionKeys(launch: {
  projectPath: string;
  sessionId: string | null;
  hasSession: boolean;
  isPlainShell: boolean;
  provider: string;
  initialCommand: string;
  bypassPermissions: boolean;
}): { sessionKey: string; restartKey: string } {
  const program = launch.isPlainShell ? 'plain-shell' : launch.provider;
  const restartKey = JSON.stringify([
    launch.projectPath,
    launch.sessionId,
    launch.hasSession && !launch.isPlainShell,
    program,
    createHash('sha256').update(launch.initialCommand).digest('hex'),
  ]);
  // The flag only changes how Claude is launched.
  const bypassPermissions = program === 'claude' && launch.bypassPermissions;
  return { sessionKey: JSON.stringify([restartKey, bypassPermissions]), restartKey };
}

type ShellLaunch = {
  command: string;
  /**
   * Whether the command starts a Claude CLI that paints in the app's colour
   * scheme, so a later theme toggle can be applied by restarting it.
   */
  claudeFollowsAppTheme: boolean;
};

/**
 * Resolves provider command line for plain shell and agent-backed shell modes.
 */
function buildShellCommand(
  message: ShellIncomingMessage,
  dependencies: ShellWebSocketDependencies,
  projectPath: string
): ShellLaunch {
  const hasSession = readBoolean(message.hasSession);
  const initialCommand = readString(message.initialCommand);
  const provider = readString(message.provider, 'claude');
  const resumeSessionId = resolveResumeSessionId(message, dependencies);
  const isPlainShell =
    readBoolean(message.isPlainShell) ||
    (!!initialCommand && !hasSession) ||
    provider === 'plain-shell';

  const otherProgram = (command: string): ShellLaunch => ({ command, claudeFollowsAppTheme: false });

  if (isPlainShell) {
    return otherProgram(initialCommand);
  }

  if (provider === 'cursor') {
    if (resumeSessionId) {
      return otherProgram(`cursor-agent --resume="${resumeSessionId}"`);
    }
    return otherProgram('cursor-agent');
  }

  if (provider === 'codex') {
    // The install chats run, by path: `npm run` puts CloudCLI's own
    // node_modules/.bin first on the PATH this shell inherits, where a bare
    // `codex` is the bundled CLI even when the user's own is newer.
    const commandLine = (dependencies.resolveCodexCommandLine ?? resolveCodexCommandLine)();
    let codex = commandLine ? commandLine.map(quoteShellArgument).join(' ') : 'codex';
    if (os.platform() === 'win32' && commandLine) {
      // PowerShell runs a quoted program only through the call operator.
      codex = `& ${codex}`;
    }
    if (resumeSessionId) {
      if (os.platform() === 'win32') {
        return otherProgram(`${codex} resume "${resumeSessionId}"; if ($LASTEXITCODE -ne 0) { ${codex} }`);
      }
      return otherProgram(`${codex} resume "${resumeSessionId}" || ${codex}`);
    }
    return otherProgram(codex);
  }

  if (provider === 'opencode') {
    if (resumeSessionId) {
      return otherProgram(`opencode --session "${resumeSessionId}"`);
    }
    return otherProgram(initialCommand || 'opencode');
  }

  // Launching with the flag is what unlocks "bypass permissions" in the CLI's
  // shift+tab permission-mode cycle; it cannot be enabled from inside a
  // session started without it.
  const bypassFlag = readBoolean(message.bypassPermissions)
    ? ' --dangerously-skip-permissions'
    : '';
  const theme = buildClaudeThemeLaunch(readColorScheme(message.colorScheme), projectPath);
  const launchFlags = `${bypassFlag}${theme.flag}`;
  if (resumeSessionId) {
    const command = os.platform() === 'win32'
      ? `claude --resume "${resumeSessionId}"${launchFlags}; if ($LASTEXITCODE -ne 0) { claude${launchFlags} }`
      : `claude --resume "${resumeSessionId}"${launchFlags} || claude${launchFlags}`;
    return { command, claudeFollowsAppTheme: theme.followsAppTheme };
  }
  if (initialCommand) {
    // A caller's own command (e.g. `claude /login`) is launched as given.
    return otherProgram(initialCommand);
  }
  return { command: `claude${launchFlags}`, claudeFollowsAppTheme: theme.followsAppTheme };
}

// Claude Code's built-in theme ids (the `/theme` picker of CLI 2.1.280). A
// `custom:<slug>` theme is valid too; any other value is ignored by the CLI.
const CLAUDE_THEME_IDS = new Set([
  'auto',
  'dark',
  'light',
  'dark-daltonized',
  'light-daltonized',
  'dark-ansi',
  'light-ansi',
]);

// Dark themes and their light counterparts. A light theme, `auto` (it asks the
// terminal for its background, which xterm answers from the live theme) or a
// custom theme is the user's own choice and is left alone.
const LIGHT_CLAUDE_THEME_BY_DARK_THEME = new Map([
  ['dark', 'light'],
  ['dark-daltonized', 'light-daltonized'],
  ['dark-ansi', 'light-ansi'],
]);

// The CLI refuses settings files over 2 MiB, so a bigger one holds no theme it
// would use. The legacy global config (`~/.claude.json`) is not a settings file
// and can grow to several MB; its cap is only there so a huge file is never
// pulled into the server's memory.
const MAX_CLAUDE_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CLAUDE_GLOBAL_CONFIG_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Reads a config file only when it is a regular, non-empty file of sane size,
 * else returns null. The project can be a cloned repository whose
 * `.claude/settings.local.json` is a symlink to a FIFO or to a device such as
 * /dev/zero: reading one would stall the server's event loop or exhaust its
 * memory. `statSync` follows the symlink without opening the target. Empty
 * files are skipped too: they hold no theme, and kernel pseudo-files (procfs,
 * tracefs) report a size of 0 even when a read would block.
 */
function readRegularConfigFile(filePath: string, maxBytes = MAX_CLAUDE_SETTINGS_FILE_BYTES): string | null {
  try {
    const stats = fs.statSync(filePath);
    if (!stats.isFile() || stats.size === 0 || stats.size > maxBytes) {
      return null;
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Reads the `theme` key of one Claude config file. A missing, unreadable,
 * special (FIFO, device) or unparsable file, or a value the CLI would reject,
 * counts as unset.
 */
function readClaudeThemeFile(filePath: string, maxBytes: number): string | null {
  const text = readRegularConfigFile(filePath, maxBytes);
  if (text === null) {
    return null;
  }
  try {
    const config: unknown = JSON.parse(text);
    const theme = config && typeof config === 'object' ? (config as Record<string, unknown>).theme : undefined;
    if (typeof theme !== 'string') {
      return null;
    }
    return CLAUDE_THEME_IDS.has(theme) || theme.startsWith('custom:') ? theme : null;
  } catch {
    return null;
  }
}

/**
 * Finds the theme Claude Code would start with in `projectPath`, read-only and
 * in the CLI's own order: local, project and user settings, then the legacy
 * global config key, then its "dark" default. Managed settings are not read:
 * they outrank `--settings`, so no flag could change their theme anyway.
 */
function resolveClaudeTheme(projectPath: string): string {
  const configDirOverride = process.env.CLAUDE_CONFIG_DIR;
  const configHome = configDirOverride || path.join(os.homedir(), '.claude');
  const legacyGlobalConfigPath = path.join(configHome, '.config.json');
  const configFiles: Array<[string, number]> = [
    [path.join(projectPath, '.claude', 'settings.local.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [path.join(projectPath, '.claude', 'settings.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [path.join(configHome, 'settings.json'), MAX_CLAUDE_SETTINGS_FILE_BYTES],
    [
      fs.existsSync(legacyGlobalConfigPath)
        ? legacyGlobalConfigPath
        : path.join(configDirOverride || os.homedir(), '.claude.json'),
      MAX_CLAUDE_GLOBAL_CONFIG_FILE_BYTES,
    ],
  ];

  for (const [filePath, maxBytes] of configFiles) {
    const theme = readClaudeThemeFile(filePath, maxBytes);
    if (theme) {
      return theme;
    }
  }
  return 'dark';
}

let hasLoggedThemeSettingsFileError = false;

/**
 * Returns a settings file that holds only `{"theme": theme}`, writing it when
 * it is missing or differs. It lives in the app's own data folder
 * (`~/.cloudcli`, like the chat assets); the user's Claude config is never
 * written. The write goes through a temp file and a rename, so a CLI starting
 * at the same time never reads half a file. Returns null, and logs once, when
 * the file cannot be written (a read-only home, say): the launch then simply
 * goes ahead without a theme.
 */
function ensureClaudeThemeSettingsFile(theme: string): string | null {
  const contents = `${JSON.stringify({ theme })}\n`;
  let tempPath: string | null = null;
  try {
    const filePath = path.join(os.homedir(), '.cloudcli', `claude-shell-theme-${theme}.json`);
    // Anything but the expected regular file is replaced; the rename never
    // opens what it replaces.
    if (readRegularConfigFile(filePath) !== contents) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      tempPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, contents);
      fs.renameSync(tempPath, filePath);
    }
    return filePath;
  } catch (error) {
    if (tempPath) {
      // Asynchronous and unchecked: cleaning up must not throw into the launch.
      fs.rm(tempPath, { force: true }, () => undefined);
    }
    if (!hasLoggedThemeSettingsFileError) {
      hasLoggedThemeSettingsFileError = true;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[WARN] Shell: cannot write the Claude theme settings file, launching without it: ${message}`);
    }
    return null;
  }
}

/**
 * Quotes one argument for the shell that runs the launch command. bash takes
 * everything between single quotes literally, so a `'` closes the quote, adds
 * an escaped one and reopens it. PowerShell (win32) single quotes are literal
 * too, backslashes included; a quote is doubled, and PowerShell also treats
 * the typographic single quotes as quote characters.
 */
function quoteShellArgument(value: string): string {
  if (os.platform() === 'win32') {
    return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&')}'`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

type ClaudeThemeLaunch = {
  flag: string;
  /** Whether the CLI will paint in the app's colour scheme. */
  followsAppTheme: boolean;
};

/**
 * Claude Code paints its own colours in its own theme, dark by default, so in
 * a light Shell tab its prompt rows became dark bands. Only a light tab gets a
 * flag, and only when the user's theme is a dark one: it is swapped for the
 * matching light variant. `--settings` applies it to this launch only. It is
 * given a file path rather than inline JSON because PowerShell strips the
 * JSON's double quotes when it passes an argument to a native program.
 *
 * The CLI follows the app theme when it gets that flag, when a dark tab runs a
 * dark theme, and with `auto` (it asks the terminal, which xterm answers from
 * the live theme). A light or custom theme the user chose, or a flag that
 * could not be written, paints the same in either app theme, so restarting
 * after a toggle would change nothing.
 */
function buildClaudeThemeLaunch(colorScheme: ShellColorScheme | null, projectPath: string): ClaudeThemeLaunch {
  if (!colorScheme) {
    return { flag: '', followsAppTheme: false };
  }
  const userTheme = resolveClaudeTheme(projectPath);
  if (userTheme === 'auto') {
    return { flag: '', followsAppTheme: true };
  }
  const lightTheme = LIGHT_CLAUDE_THEME_BY_DARK_THEME.get(userTheme);
  if (!lightTheme) {
    return { flag: '', followsAppTheme: false };
  }
  if (colorScheme === 'dark') {
    return { flag: '', followsAppTheme: true };
  }
  const settingsPath = ensureClaudeThemeSettingsFile(lightTheme);
  return settingsPath
    ? { flag: ` --settings ${quoteShellArgument(settingsPath)}`, followsAppTheme: true }
    : { flag: '', followsAppTheme: false };
}

function readEnvValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const resolvedKey = Object.keys(env).find((envKey) => envKey.toLowerCase() === key.toLowerCase());
  return resolvedKey ? env[resolvedKey] : undefined;
}

function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

function prioritizeUserNpmGlobalBin(env: NodeJS.ProcessEnv): { key: string; value: string | undefined } {
  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey];
  if (!currentPath) {
    return { key: pathKey, value: currentPath };
  }

  const delimiter = path.delimiter;
  const pathEntries = currentPath.split(delimiter).filter(Boolean);
  const npmPrefix = readEnvValue(env, 'npm_config_prefix');
  const appData = readEnvValue(env, 'APPDATA');
  const candidates = [
    npmPrefix || '',
    npmPrefix ? path.join(npmPrefix, 'bin') : '',
    appData ? path.join(appData, 'npm') : '',
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm'),
    path.join(os.homedir(), '.npm-global', 'bin'),
  ].filter(Boolean);

  const normalizedPathEntries = pathEntries.map((entry) => os.platform() === 'win32' ? entry.toLowerCase() : entry);
  const preferredEntries = candidates.filter((candidate, index) => {
    const normalizedCandidate = os.platform() === 'win32' ? candidate.toLowerCase() : candidate;
    return (
      candidates.indexOf(candidate) === index &&
      normalizedPathEntries.includes(normalizedCandidate)
    );
  });

  if (preferredEntries.length === 0) {
    return { key: pathKey, value: currentPath };
  }

  const normalizedPreferredEntries = preferredEntries.map((entry) =>
    os.platform() === 'win32' ? entry.toLowerCase() : entry
  );

  const value = [
    ...preferredEntries,
    ...pathEntries.filter((entry) => {
      const normalizedEntry = os.platform() === 'win32' ? entry.toLowerCase() : entry;
      return !normalizedPreferredEntries.includes(normalizedEntry);
    }),
  ].join(delimiter);

  return { key: pathKey, value };
}

/**
 * Arms the timer that ends a detached pty once it has been quiet for
 * PTY_SESSION_TIMEOUT. Output does not touch the timer: it only moves
 * `lastActivityAt`, and the timer re-arms itself for the time still left when
 * it finds the pty was active in the meantime. That keeps the per-chunk cost of
 * a busy pty at a single timestamp write.
 */
function scheduleDetachedPtyCleanup(
  ptySessionKey: string,
  session: PtySessionEntry,
  delayMs: number
): void {
  session.timeoutId = setTimeout(() => {
    // A reconnect may win just as this timer becomes runnable. Re-check the
    // active socket so a queued cleanup can never kill a reattached PTY.
    if (ptySessionsMap.get(ptySessionKey) !== session || session.ws !== null) {
      return;
    }

    // Capped at the full timeout so a clock that jumped backwards cannot keep
    // the pty alive for longer than one extra timeout.
    const remainingMs = Math.min(
      PTY_SESSION_TIMEOUT - (Date.now() - session.lastActivityAt),
      PTY_SESSION_TIMEOUT
    );
    if (remainingMs > 0) {
      scheduleDetachedPtyCleanup(ptySessionKey, session, remainingMs);
      return;
    }

    console.log(
      `[INFO] Ending detached shell session after ${PTY_SESSION_TIMEOUT / 60000} minutes without a client or output: project=${session.projectPath} session=${session.sessionId ?? 'default'}`
    );
    session.pty.kill();
    ptySessionsMap.delete(ptySessionKey);
  }, delayMs);
}

/**
 * Used by this module's websocket gateway to connect the standalone Shell UI
 * to a retained PTY while keeping process lifecycle ownership on the server.
 */
export function handleShellConnection(
  ws: WebSocket,
  dependencies: ShellWebSocketDependencies
): void {
  console.log('[INFO] Shell websocket connected');

  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;

  ws.on('message', async (rawMessage) => {
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'init') {
        const projectPath = readString(data.projectPath, process.cwd());
        const sessionId = readString(data.sessionId) || null;
        const hasSession = readBoolean(data.hasSession);
        const provider = readString(data.provider, 'claude');
        const initialCommand = readString(data.initialCommand);
        const forceRestart = readBoolean(data.forceRestart);
        const colorScheme = readColorScheme(data.colorScheme);
        const isPlainShell =
          readBoolean(data.isPlainShell) ||
          (!!initialCommand && !hasSession) ||
          provider === 'plain-shell';

        const isLoginCommand =
          !!initialCommand &&
          (initialCommand.includes('setup-token') ||
            initialCommand.includes('cursor-agent login') ||
            initialCommand.includes('auth login'));

        const { sessionKey, restartKey } = buildPtySessionKeys({
          projectPath,
          sessionId,
          hasSession,
          isPlainShell,
          provider,
          initialCommand,
          bypassPermissions: readBoolean(data.bypassPermissions),
        });
        ptySessionKey = sessionKey;

        if (isLoginCommand || forceRestart) {
          for (const [key, oldSession] of ptySessionsMap) {
            if (oldSession.restartKey !== restartKey) {
              continue;
            }
            if (oldSession.timeoutId) {
              clearTimeout(oldSession.timeoutId);
            }
            // Removed first, so its exit is not reported to the new terminal.
            ptySessionsMap.delete(key);
            oldSession.pty.kill();
          }
        }

        const existingSession =
          isLoginCommand || forceRestart ? null : ptySessionsMap.get(ptySessionKey);
        if (existingSession) {
          shellProcess = existingSession.pty;
          if (existingSession.timeoutId) {
            clearTimeout(existingSession.timeoutId);
            existingSession.timeoutId = null;
          }

          ws.send(
            JSON.stringify({
              type: 'output',
              data: '\x1b[36m[Reconnected to existing session]\x1b[0m\r\n',
            })
          );

          if (existingSession.buffer.length > 0) {
            existingSession.buffer.forEach((bufferedData) => {
              ws.send(
                JSON.stringify({
                  type: 'output',
                  data: bufferedData,
                })
              );
            });
          }

          existingSession.ws = ws;
          existingSession.urlDetection = createUrlDetectionState();
          sendClaudeColorScheme(ws, existingSession.claudeColorScheme);
          return;
        }

        const resolvedProjectPath = path.resolve(projectPath);
        try {
          const stats = fs.statSync(resolvedProjectPath);
          if (!stats.isDirectory()) {
            throw new Error('Not a directory');
          }
        } catch {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
          return;
        }

        if (sessionId && !SAFE_SESSION_ID_PATTERN.test(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
          return;
        }

        const { command: shellCommand, claudeFollowsAppTheme } = buildShellCommand(
          data,
          dependencies,
          resolvedProjectPath,
        );
        const resumeSessionId = resolveResumeSessionId(data, dependencies);
        const claudeColorScheme = claudeFollowsAppTheme ? colorScheme : null;
        const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
        const shellArgs =
          os.platform() === 'win32' ? ['-Command', shellCommand] : ['-c', shellCommand];
        const termCols = readNumber(data.cols, 80);
        const termRows = readNumber(data.rows, 24);
        const prioritizedPath = prioritizeUserNpmGlobalBin(process.env);

        const launchedProcess = (dependencies.spawnPty ?? pty.spawn)(shell, shellArgs, {
          name: 'xterm-256color',
          cols: termCols,
          rows: termRows,
          cwd: resolvedProjectPath,
          env: {
            ...process.env,
            [prioritizedPath.key]: prioritizedPath.value,
            TERM: 'xterm-256color',
            COLORTERM: 'truecolor',
            FORCE_COLOR: '3',
            // rxvt's "foreground;background" palette indices (15 = white, 0 = black).
            // Programs that cannot query the terminal (vim, Claude Code's "auto"
            // theme before its OSC 11 reply arrives) read it to pick light or dark.
            ...(colorScheme ? { COLORFGBG: colorScheme === 'light' ? '0;15' : '15;0' } : {}),
          },
        });

        shellProcess = launchedProcess;

        ptySessionsMap.set(sessionKey, {
          pty: launchedProcess,
          ws,
          buffer: [],
          timeoutId: null,
          lastActivityAt: Date.now(),
          projectPath,
          sessionId,
          restartKey,
          urlDetection: createUrlDetectionState(),
          claudeColorScheme,
        });

        launchedProcess.onData((chunk) => {
          const session = ptySessionsMap.get(sessionKey);
          if (!session || session.pty !== launchedProcess) {
            return;
          }

          // Output counts as activity, so a detached pty that is still working
          // is not ended; see scheduleDetachedPtyCleanup.
          session.lastActivityAt = Date.now();

          if (session.buffer.length < 5000) {
            session.buffer.push(chunk);
          } else {
            session.buffer.shift();
            session.buffer.push(chunk);
          }

          if (session.ws && session.ws.readyState === WebSocket.OPEN) {
            let outputData = chunk;
            const cleanChunk = stripAnsiSequences(chunk);
            const { urlDetection } = session;
            const scannedText = urlDetection.carry + cleanChunk.slice(-URL_SCAN_CHUNK_LIMIT);
            urlDetection.carry = scannedText.slice(-URL_SCAN_CARRY_LIMIT);

            outputData = outputData.replace(
              /OPEN_URL:\s*(https?:\/\/[^\s\x1b\x07]+)/g,
              '[INFO] Opening in browser: $1'
            );

            const emitAuthUrl = (detectedUrl: string, autoOpen = false) => {
              const normalizedUrl = normalizeDetectedUrl(detectedUrl);
              if (!normalizedUrl) {
                return;
              }

              const { announced } = urlDetection;
              const isNewUrl = !announced.has(normalizedUrl);
              if (isNewUrl) {
                announced.add(normalizedUrl);
                if (announced.size > ANNOUNCED_URLS_LIMIT) {
                  const [oldestUrl] = announced;
                  announced.delete(oldestUrl);
                }
                session.ws?.send(
                  JSON.stringify({
                    type: 'auth_url',
                    url: normalizedUrl,
                    autoOpen,
                  })
                );
              }
            };

            const normalizedDetectedUrls = extractUrlsFromText(scannedText)
              .map((url) => normalizeDetectedUrl(url))
              .filter((url): url is string => Boolean(url));

            const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter(
              (url, _, urls) =>
                !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url))
            );

            dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

            if (
              shouldAutoOpenUrlFromOutput(cleanChunk) &&
              dedupedDetectedUrls.length > 0
            ) {
              const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                current.length > longest.length ? current : longest
              );
              emitAuthUrl(bestUrl, true);
            }

            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: outputData,
              })
            );
          }
        });

        launchedProcess.onExit((exitCode) => {
          if (shellProcess === launchedProcess) {
            shellProcess = null;
          }

          const session = ptySessionsMap.get(sessionKey);
          if (!session || session.pty !== launchedProcess) {
            return;
          }

          if (session.ws && session.ws.readyState === WebSocket.OPEN) {
            session.ws.send(
              JSON.stringify({
                type: 'output',
                data: `\r\n\x1b[33mProcess exited with code ${exitCode.exitCode}${
                  exitCode.signal != null ? ` (${exitCode.signal})` : ''
                }\x1b[0m\r\n`,
              })
            );
          }

          if (session.timeoutId) {
            clearTimeout(session.timeoutId);
          }

          ptySessionsMap.delete(sessionKey);
        });

        let welcomeMsg = `\x1b[36mStarting terminal in: ${projectPath}\x1b[0m\r\n`;
        if (!isPlainShell) {
          const providerName =
            provider === 'cursor'
              ? 'Cursor'
              : provider === 'codex'
                ? 'Codex'
                : provider === 'opencode'
                    ? 'OpenCode'
                  : 'Claude';
          welcomeMsg = hasSession && resumeSessionId
            ? `\x1b[36mResuming ${providerName} session ${resumeSessionId} in: ${projectPath}\x1b[0m\r\n`
            : `\x1b[36mStarting new ${providerName} session in: ${projectPath}\x1b[0m\r\n`;
        }

        ws.send(
          JSON.stringify({
            type: 'output',
            data: welcomeMsg,
          })
        );
        sendClaudeColorScheme(ws, claudeColorScheme);
        return;
      }

      if (data.type === 'input') {
        if (shellProcess) {
          shellProcess.write(readString(data.data));
        }
        return;
      }

      if (data.type === 'resize') {
        if (shellProcess) {
          shellProcess.resize(readNumber(data.cols, 80), readNumber(data.rows, 24));
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Shell WebSocket error:', message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: `\r\n\x1b[31mError: ${message}\x1b[0m\r\n`,
          })
        );
      }
    }
  });

  ws.on('close', () => {
    if (!ptySessionKey) {
      return;
    }

    const session = ptySessionsMap.get(ptySessionKey);
    if (!session) {
      return;
    }

    // Mobile networks can deliver an old socket's close after its replacement
    // has attached. Only the socket that currently owns the PTY may detach it.
    if (session.ws !== ws) {
      return;
    }

    session.ws = null;
    session.urlDetection = createUrlDetectionState();
    if (session.timeoutId) {
      clearTimeout(session.timeoutId);
    }

    // The quiet period starts at the detach: output from before it does not
    // shorten the time a client has to come back.
    session.lastActivityAt = Date.now();
    scheduleDetachedPtyCleanup(ptySessionKey, session, PTY_SESSION_TIMEOUT);
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}
