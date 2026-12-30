import fs from 'node:fs';
import path from 'node:path';
import { joinPathForHost } from '../../../../node/src/index.ts';
import {
  isSensitiveLocalCommandEnvKey,
  readEnvVar,
  readPathEnv,
} from '../../../../platform/src/index.ts';
import type { CliOnboardingActionKind } from './types.ts';

// Strict allowlist of non-secret OS, proxy, GUI, locale, and package-manager variables
// permitted to pass from Gateway into in-app CLI install/login subprocesses.
const ONBOARDING_ACTION_COMMON_ENV_ALLOWLIST = new Set([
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
  'HOMEBREW_PREFIX',
  'CODEX_INSTALL_DIR',
  'KIMI_INSTALL_DIR',
  'KIMI_CODE_HOME',
  'OAR_PI_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'NPM_CONFIG_REGISTRY',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_PREFIX',
  'NPM_CONFIG_YES',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
]);

const ONBOARDING_ACTION_LOGIN_ENV_ALLOWLIST = new Set([
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_HOME',
  'GEMINI_CLI_HOME',
  'OPENCODE_CONFIG_DIR',
  'AGY_HOME',
]);

const ONBOARDING_SENSITIVE_ENV_GUARD_RE =
  /(?:^|_)(?:SECRET|TOKEN|API_KEY|KEYS?|PASSWORD|PASSPHRASE|CREDENTIAL|COOKIE)(?:_|$)/i;

export function sanitizeOnboardingActionEnv(
  rawEnv: NodeJS.ProcessEnv,
  opts: {
    readonly action?: CliOnboardingActionKind;
    readonly envUnset?: readonly string[];
    readonly envAdditions?: Readonly<Record<string, string>>;
  } = {},
): NodeJS.ProcessEnv {
  const unsetUpper = new Set((opts.envUnset ?? []).map((k) => k.trim().toUpperCase()).filter(Boolean));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v !== 'string') continue;
    const upper = k.trim().toUpperCase();
    if (!upper) continue;
    if (unsetUpper.has(upper)) continue;
    // Defense-in-depth: never forward any Leaf control-plane or secret-like key.
    if (
      upper.startsWith('LEAF_') ||
      isSensitiveLocalCommandEnvKey(upper) ||
      ONBOARDING_SENSITIVE_ENV_GUARD_RE.test(upper)
    ) {
      continue;
    }
    const allowed =
      ONBOARDING_ACTION_COMMON_ENV_ALLOWLIST.has(upper) ||
      (opts.action === 'login' && ONBOARDING_ACTION_LOGIN_ENV_ALLOWLIST.has(upper));
    if (!allowed) continue;
    out[k] = v;
  }

  // Remove inherited aliases first so explicit HTTP_PROXY and http_proxy both survive on POSIX.
  if (opts.envAdditions) {
    const additions = Object.entries(opts.envAdditions).filter(([, v]) => typeof v === 'string');
    const replaced = new Set(additions.map(([k]) => k.toUpperCase()));
    for (const key of Object.keys(out)) {
      if (replaced.has(key.toUpperCase())) delete out[key];
    }
    for (const [k, v] of additions) out[k] = v;
  }

  return out;
}

export function prependDirToPath(
  rawPath: string,
  dirToPrepend: string,
  platform: NodeJS.Platform,
): string {
  const trimmedDir = dirToPrepend.trim();
  if (!trimmedDir) return rawPath;
  const sep = platform === 'win32' ? ';' : ':';
  const normalizeEntry = (entry: string): string =>
    platform === 'win32'
      ? entry.replace(/[\\/]+$/, '').toLowerCase()
      : entry.replace(/\/+$/, '') || '/';
  const existing = rawPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const targetKey = normalizeEntry(trimmedDir);
  const filtered = existing.filter((entry) => normalizeEntry(entry) !== targetKey);
  return [trimmedDir, ...filtered].join(sep);
}

export function mergeActionPathValues(
  preferredPath: string | undefined,
  fallbackPath: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const first = preferredPath?.trim() ?? '';
  const second = fallbackPath?.trim() ?? '';
  if (!first) return second || undefined;
  if (!second) return first;
  const sep = platform === 'win32' ? ';' : ':';
  const normalizeEntry = (entry: string): string =>
    platform === 'win32'
      ? entry.replace(/[\\/]+$/, '').toLowerCase()
      : entry.replace(/\/+$/, '') || '/';
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const rawEntry of [...first.split(sep), ...second.split(sep)]) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const key = normalizeEntry(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged.join(sep);
}

export function withConfiguredNpmPrefixBinOnPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  opts: { readonly includeUserWindowsNpm?: boolean } = {},
): NodeJS.ProcessEnv {
  const extraBins: string[] = [];
  const configuredPrefix = readEnvVar(env, 'NPM_CONFIG_PREFIX', platform)?.trim() || '';
  if (configuredPrefix) {
    if (platform === 'win32') {
      extraBins.push(configuredPrefix);
    } else if (path.posix.isAbsolute(configuredPrefix)) {
      extraBins.push(path.posix.join(configuredPrefix, 'bin'));
    }
  }
  if (platform === 'win32' && opts.includeUserWindowsNpm) {
    const explicitAppData = readEnvVar(env, 'APPDATA', 'win32')?.trim() || '';
    const explicitUserProfile = readEnvVar(env, 'USERPROFILE', 'win32')?.trim() || '';
    const appData =
      explicitAppData ||
      (explicitUserProfile ? joinPathForHost(explicitUserProfile, 'AppData', 'Roaming') : '');
    if (appData) {
      extraBins.push(joinPathForHost(appData, 'npm'));
    }
  }
  if (extraBins.length === 0) return env;

  const sep = platform === 'win32' ? ';' : ':';
  const currentPath =
    platform === 'win32' ? readPathEnv(env, 'win32') : (readEnvVar(env, 'PATH', platform) ?? '');
  const normalizeEntry = (entry: string): string =>
    platform === 'win32'
      ? entry.replace(/[\\/]+$/, '').toLowerCase()
      : entry.replace(/\/+$/, '') || '/';
  const entries = currentPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const seen = new Set(entries.map(normalizeEntry));
  let added = false;
  for (const dir of extraBins) {
    const key = normalizeEntry(dir);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push(dir);
    added = true;
  }
  if (!added) return env;
  if (platform === 'win32') {
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    return { ...env, [pathKey]: entries.join(';') };
  }
  return { ...env, PATH: entries.join(':') };
}

export function ensureDirectoriesBestEffort(dirs: readonly string[]): void {
  for (const dir of dirs) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    try {
      fs.mkdirSync(trimmed, { recursive: true });
    } catch {
      // Best-effort pre-creation; subprocess will surface actionable errors if filesystem is unusable.
    }
  }
}
