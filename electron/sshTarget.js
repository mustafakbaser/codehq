const SAFE_SSH_USERNAME = /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/;
const SAFE_SSH_HOST = /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/;
const DEFAULT_SSH_HOST = 'ssh.cloudcli.ai';

function checkUsername(value) {
  const username = String(value || '');
  if (!SAFE_SSH_USERNAME.test(username)) {
    throw new Error('Cloud environment returned an invalid SSH username.');
  }
  return username;
}

function checkHost(value) {
  const host = String(value || '');
  if (!SAFE_SSH_HOST.test(host)) {
    throw new Error('Cloud environment returned an invalid SSH host.');
  }
  return host;
}

function splitDestination(credentials) {
  // The service sends `ssh user@host`, or only a username.
  const words = credentials.ssh_command ? String(credentials.ssh_command).split(/\s+/) : [];
  if (words.length < 2) return { username: credentials.username, host: DEFAULT_SSH_HOST };
  const at = words[1].lastIndexOf('@');
  return at >= 0
    ? { username: words[1].slice(0, at), host: words[1].slice(at + 1) }
    : { username: credentials.username, host: DEFAULT_SSH_HOST };
}

/**
 * Returns `user@host` from a credentials response. Both parts are limited to
 * plain names that cannot start with a dash, so the result is never an option
 * of ssh and needs no quoting in a shell, in AppleScript or in a URL.
 */
export function getSshTarget(credentials) {
  const { username, host } = splitDestination(credentials);
  return `${checkUsername(username)}@${checkHost(host)}`;
}

/** Like getSshTarget, with the username field the IDE remote expects. */
export function getIdeSshTarget(credentials) {
  return `${checkUsername(credentials.username)}@${checkHost(splitDestination(credentials).host)}`;
}

/** The folder of an environment's project, reduced to a plain name. */
export function getProjectFolder(environment) {
  return String(environment.name || environment.subdomain || 'workspace').replace(/[^a-zA-Z0-9-]/g, '');
}

/** The command that opens a shell in an environment's project folder. */
export function buildSshCommand(credentials, environment) {
  return `ssh -t -- '${getSshTarget(credentials)}' 'cd /workspace/${getProjectFolder(environment)} && exec $SHELL -l'`;
}
