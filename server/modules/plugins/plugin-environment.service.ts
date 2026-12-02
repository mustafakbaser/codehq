// System variables any child needs on Windows to bootstrap (Node itself, and any
// Python or CLI a plugin shells out to). Without APPDATA a `pip install --user`
// tool cannot locate its site-packages and fails to import; SystemRoot, PATHEXT
// and TEMP are needed to resolve system DLLs, executable extensions and a temp
// directory. None of these carry secrets.
const WINDOWS_ESSENTIALS = [
  'SystemRoot', 'windir', 'SystemDrive',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'PATHEXT',
];

// How npm reaches its registry and runs its scripts.
const NPM_ESSENTIALS = [
  'NODE_ENV', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SHELL',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'proxy',
  'ComSpec', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'HOMEDRIVE', 'HOMEPATH',
];

/** npm settings that are credentials, e.g. `npm_config_//registry.example/:_authToken`. */
const NPM_CREDENTIAL = /_auth|password|token|otp/i;

function pick(environment: NodeJS.ProcessEnv, names: string[]): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of names) {
    const value = environment[name];
    if (value !== undefined) {
      picked[name] = value;
    }
  }
  return picked;
}

/** The variables of every plugin child: only non-secret essentials, never the host's full environment. */
function essentials(environment: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...pick(environment, ['PATH', 'HOME']),
    ...(process.platform === 'win32' ? pick(environment, WINDOWS_ESSENTIALS) : {}),
  };
}

/** Used by the plugin process service: the environment of a plugin server subprocess. */
export function buildPluginEnv(name: string): Record<string, string> {
  return {
    ...essentials(process.env),
    NODE_ENV: process.env.NODE_ENV || 'production',
    PLUGIN_NAME: name,
  };
}

/**
 * Used by the plugin registry for `npm install` and `npm run build`. npm's own
 * settings are kept; a build script is the plugin's code, so registry
 * credentials are passed to the install only.
 */
export function buildPluginNpmEnv(step: 'install' | 'build'): Record<string, string> {
  const npmSettings = Object.keys(process.env).filter((name) =>
    (/^npm_config_/i.test(name) && (step === 'install' || !NPM_CREDENTIAL.test(name)))
    || (name === 'NPM_TOKEN' && step === 'install'));
  return {
    ...essentials(process.env),
    ...pick(process.env, [...NPM_ESSENTIALS, ...npmSettings]),
  };
}
