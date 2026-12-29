import {
  AMBIENT_PROVIDER_API_KEYS,
  CLAUDE_PARENT_SESSION_MARKER_KEYS,
  LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS,
  isSensitiveLocalCommandEnvKey,
} from '../../../platform/src/index.ts';

// Strict allowlist of OS, proxy, GUI, locale, runtime-path, and CLI-config
// variables permitted to pass into third-party CLI probe subprocesses. Provider
// credentials and cloud settings below are opt-in for local scans only.
const CLI_PROBE_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'FORCE_COLOR',
  'CI',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
  'BROWSER',
  'SSH_CONNECTION',
  'SSH_TTY',
  'SSH_CLIENT',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'USERNAME',
  'COMPUTERNAME',
  'PSMODULEPATH',
  'NVM_DIR',
  'NVM_SYMLINK',
  'FNM_DIR',
  'FNM_MULTISHELL_PATH',
  'VOLTA_HOME',
  'PNPM_HOME',
  'BUN_INSTALL',
  'MISE_DATA_DIR',
  'ASDF_DIR',
  'ASDF_DATA_DIR',
  'CONDA_PREFIX',
  'ZDOTDIR',
  'HOMEBREW_PREFIX',
  'CODEX_INSTALL_DIR',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_HOME',
  'GEMINI_CLI_HOME',
  'OPENCODE_CONFIG_DIR',
  'KIMI_INSTALL_DIR',
  'KIMI_CODE_HOME',
  'OAR_PI_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'AGY_HOME',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'OAR_CLAUDE_BIN',
  'OAR_CODEX_BIN',
  'OAR_ANTIGRAVITY_BIN',
  'OAR_OPENCODE_BIN',
  'OAR_DEVIN_BIN',
  'OAR_KIMI_BIN',
  'OAR_PI_BIN',
]);

const CLI_PROBE_SENSITIVE_ENV_GUARD_RE =
  /(?:^|_)(?:SECRET|TOKEN|API_KEY|KEYS?|PASSWORD|PASSPHRASE|CREDENTIAL|COOKIE)(?:_|$)/i;

/**
 * Sanitizes an environment snapshot for third-party CLI probing using a strict
 * allowlist plus defense-in-depth scrubbing of all `LEAF_*` control-plane
 * keys, provider API keys, secret-like keys, and nested parent-agent session markers.
 */
export function sanitizeCliProbeEnv(
  rawEnv: NodeJS.ProcessEnv,
  opts: { preserveAmbientProviderKeys?: boolean } = {},
): NodeJS.ProcessEnv {
  return sanitizeCliProbeEnvWithOptions(rawEnv, opts);
}

/**
 * Builds the environment for an official CLI auth probe. Ambient provider keys are
 * retained only for an explicitly local/desktop user scan. Hosted and strict scans
 * keep the historical credential boundary and strip them.
 */
export function sanitizeCliProbeEnvWithOptions(
  rawEnv: NodeJS.ProcessEnv,
  opts: { preserveAmbientProviderKeys?: boolean } = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v !== 'string') continue;
    const upper = k.trim().toUpperCase();
    if (!upper) continue;
    const isAmbientProviderKey = AMBIENT_PROVIDER_API_KEYS.has(upper);
    const isLocalCliProviderConfig = LOCAL_CLI_PROVIDER_CONFIG_ENV_KEYS.has(upper);
    const preserveLocalProviderEnv = Boolean(
      opts.preserveAmbientProviderKeys && (isAmbientProviderKey || isLocalCliProviderConfig),
    );
    if (
      upper.startsWith('LEAF_') ||
      CLAUDE_PARENT_SESSION_MARKER_KEYS.has(upper) ||
      (upper.startsWith('CLAUDE_CODE_') && !isLocalCliProviderConfig && !isAmbientProviderKey) ||
      (isSensitiveLocalCommandEnvKey(upper) && !preserveLocalProviderEnv) ||
      (CLI_PROBE_SENSITIVE_ENV_GUARD_RE.test(upper) &&
        !preserveLocalProviderEnv)
    ) {
      continue;
    }
    if (!CLI_PROBE_ENV_ALLOWLIST.has(upper) && !preserveLocalProviderEnv) continue;
    out[k] = v;
  }
  return out;
}
