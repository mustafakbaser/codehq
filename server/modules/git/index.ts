// createGitModule: used by the server entrypoint to assemble Git routes with provider runtimes.
export { createGitModule } from './git.module.js';
// createGitRunner: used by Worktrees and Agent to run git with bounded output and without repository-configured programs.
export { createGitRunner } from './git-process.service.js';
// resolveGitExecutable: used by Agent and Plugins for git children that need their own spawn options.
export { resolveGitExecutable } from './git-process.service.js';
