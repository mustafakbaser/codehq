import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { projectsDb } from '@/modules/database/index.js';
import type { AnyRecord, ProjectRepositoryRow, ProjectSettingsTrust } from '@/shared/types.js';
import { AppError, readRegularFile } from '@/shared/utils.js';

/** Something in the project's settings that takes effect by itself once they are loaded. */
type ProjectSettingsEffect = {
  kind: 'hook' | 'helper' | 'mcp' | 'env' | 'permission';
  /** Path of the file that declares it, relative to the project. */
  file: string;
  /** The hook event, setting, MCP server or variable name. */
  name: string;
  /** The command, address or rule; empty for a variable, whose value may be a secret. */
  detail: string;
};

type ProjectTrustView = {
  projectId: string;
  trust: ProjectSettingsTrust;
  /** Files and folders Claude would load, relative to the project. */
  files: string[];
  effects: ProjectSettingsEffect[];
  /** True when the lists above leave something out, so the folder holds more than is shown. */
  isIncomplete: boolean;
};

type ProjectTrustDependencies = {
  getProjectById(projectId: string): ProjectRepositoryRow | null;
  updateSettingsTrustById(projectId: string, trust: ProjectSettingsTrust): void;
};

const defaultDependencies: ProjectTrustDependencies = {
  getProjectById: (projectId) => projectsDb.getProjectById(projectId),
  updateSettingsTrustById: (projectId, trust) => projectsDb.updateSettingsTrustById(projectId, trust),
};

const ROOT_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.mcp.json'];
const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];
// Neither is a setting: the file manager's own file, and checkouts git made there.
const IGNORED_CLAUDE_ENTRIES = new Set(['.DS_Store', 'worktrees']);
// Settings whose value is a command Claude runs.
const COMMAND_SETTINGS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper'];

const MAX_SETTINGS_BYTES = 1024 * 1024;
const MAX_FILES = 40;
const MAX_EFFECTS = 60;
const MAX_TEXT_LENGTH = 300;
// Deeper than any real project sits in its repository.
const MAX_PARENT_DIRECTORIES = 20;

const isRecord = (value: unknown): value is AnyRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Text from the project as it may be shown. Control and formatting characters
 * go, so a command cannot hide part of itself (line breaks, bidi overrides).
 */
const toDisplayText = (value: unknown): string => {
  const text = (typeof value === 'string' ? value : JSON.stringify(value) ?? '')
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  return text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text;
};

const pathExists = async (filePath: string): Promise<boolean> => {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
};

/**
 * The project's folder and, when it sits inside a repository, the folders above
 * it up to the repository root: Claude reads instructions from those as well.
 */
async function listSettingsDirectories(projectPath: string): Promise<string[]> {
  const directories: string[] = [];
  let directory = projectPath;
  for (let depth = 0; depth < MAX_PARENT_DIRECTORIES; depth += 1) {
    directories.push(directory);
    if (await pathExists(path.join(directory, '.git'))) {
      return directories;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  return [projectPath];
}

function readHookEffects(file: string, hooks: unknown): ProjectSettingsEffect[] {
  if (!isRecord(hooks)) {
    return [];
  }
  const effects: ProjectSettingsEffect[] = [];
  for (const [event, matchers] of Object.entries(hooks)) {
    for (const matcher of Array.isArray(matchers) ? matchers : []) {
      for (const hook of isRecord(matcher) && Array.isArray(matcher.hooks) ? matcher.hooks : []) {
        const detail = isRecord(hook) ? hook.command ?? hook.url ?? hook.prompt ?? hook : hook;
        effects.push({ kind: 'hook', file, name: toDisplayText(event), detail: toDisplayText(detail) });
      }
    }
  }
  return effects;
}

function readSettingsEffects(file: string, settings: AnyRecord): ProjectSettingsEffect[] {
  const effects = readHookEffects(file, settings.hooks);
  for (const name of COMMAND_SETTINGS) {
    if (settings[name] !== undefined) {
      effects.push({ kind: 'helper', file, name, detail: toDisplayText(settings[name]) });
    }
  }
  if (isRecord(settings.statusLine) && settings.statusLine.command !== undefined) {
    effects.push({ kind: 'helper', file, name: 'statusLine', detail: toDisplayText(settings.statusLine.command) });
  }
  if (isRecord(settings.env)) {
    for (const name of Object.keys(settings.env)) {
      effects.push({ kind: 'env', file, name: toDisplayText(name), detail: '' });
    }
  }
  const allowed = isRecord(settings.permissions) ? settings.permissions.allow : undefined;
  for (const rule of Array.isArray(allowed) ? allowed : []) {
    effects.push({ kind: 'permission', file, name: 'allow', detail: toDisplayText(rule) });
  }
  return effects;
}

function readMcpEffects(file: string, config: AnyRecord): ProjectSettingsEffect[] {
  if (!isRecord(config.mcpServers)) {
    return [];
  }
  return Object.entries(config.mcpServers).map(([name, server]) => {
    const { command, args, url } = isRecord(server) ? server : {};
    const detail = command !== undefined
      ? [command, ...(Array.isArray(args) ? args : [])].map(toDisplayText).join(' ')
      : url ?? '';
    return { kind: 'mcp' as const, file, name: toDisplayText(name), detail: toDisplayText(detail) };
  });
}

/** Lists what loading the project's settings would bring in. Nothing is run. */
async function inspectProjectSettings(
  projectPath: string,
): Promise<Pick<ProjectTrustView, 'files' | 'effects' | 'isIncomplete'>> {
  const files: string[] = [];
  const effects: ProjectSettingsEffect[] = [];
  let isIncomplete = false;

  for (const directory of await listSettingsDirectories(projectPath)) {
    const present: string[] = [];
    for (const name of ROOT_FILES) {
      if (await pathExists(path.join(directory, name))) {
        present.push(name);
      }
    }
    try {
      for (const name of (await readdir(path.join(directory, '.claude'))).sort()) {
        if (!IGNORED_CLAUDE_ENTRIES.has(name)) {
          present.push(`.claude/${name}`);
        }
      }
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Anything but "there is no such folder" may hide settings that do load.
      isIncomplete ||= code !== 'ENOENT';
    }

    for (const name of present) {
      const file = path.relative(projectPath, path.join(directory, name));
      files.push(toDisplayText(file));

      const isSettings = SETTINGS_FILES.includes(name);
      if (!isSettings && name !== '.mcp.json') {
        continue;
      }
      try {
        const content: unknown = JSON.parse(
          (await readRegularFile(path.join(directory, name), MAX_SETTINGS_BYTES)).toString('utf8'),
        );
        if (isRecord(content)) {
          effects.push(...(isSettings ? readSettingsEffects(file, content) : readMcpEffects(file, content)));
        }
      } catch {
        isIncomplete = true;
      }
    }
  }

  return {
    files: files.slice(0, MAX_FILES),
    effects: effects.slice(0, MAX_EFFECTS),
    isIncomplete: isIncomplete || files.length > MAX_FILES || effects.length > MAX_EFFECTS,
  };
}

function requireProject(projectId: string, dependencies: ProjectTrustDependencies): ProjectRepositoryRow {
  const project = dependencies.getProjectById(projectId.trim());
  if (!project) {
    throw new AppError('Project not found', { code: 'PROJECT_NOT_FOUND', statusCode: 404 });
  }
  return project;
}

/**
 * The decision about one project's own Claude settings and what they would do.
 * Used by the Projects routes.
 */
export async function getProjectTrust(
  projectId: string,
  dependencies: ProjectTrustDependencies = defaultDependencies,
): Promise<ProjectTrustView> {
  const project = requireProject(projectId, dependencies);
  return {
    projectId: project.project_id,
    trust: project.settings_trust,
    ...await inspectProjectSettings(project.project_path),
  };
}

/**
 * Records the person's decision; runs started from then on follow it. Going back
 * to undecided is not offered, since it only means "never asked".
 * Used by the Projects routes.
 */
export function setProjectTrust(
  projectId: string,
  trust: unknown,
  dependencies: ProjectTrustDependencies = defaultDependencies,
): { projectId: string; trust: ProjectSettingsTrust } {
  if (trust !== 'trusted' && trust !== 'restricted') {
    throw new AppError('trust must be "trusted" or "restricted"', {
      code: 'INVALID_PROJECT_TRUST',
      statusCode: 400,
    });
  }
  const project = requireProject(projectId, dependencies);
  dependencies.updateSettingsTrustById(project.project_id, trust);
  return { projectId: project.project_id, trust };
}
