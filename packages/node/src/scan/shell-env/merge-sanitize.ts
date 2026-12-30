import {
  AMBIENT_PROVIDER_API_KEYS,
  CLAUDE_PARENT_SESSION_MARKER_KEYS,
  isSecretKeyName,
  isSensitiveLocalCommandEnvKey,
  readEnvVar,
  readPathEnv,
  stripAnsiEscapeSequences,
} from '../../../../platform/src/index.ts';
import { WSL_MOUNT_PATH_RE } from './types.ts';

export const CRITICAL_HYDRATED_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'CODEX_INSTALL_DIR',
  'AGY_HOME',
  'GEMINI_HOME',
  'SSH_AUTH_SOCK',
  'HOMEBREW_PREFIX',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'LANG',
  'LC_CTYPE',
  'LC_ALL',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NVM_SYMLINK',
  'PNPM_HOME',
  'PNPM_STORE_DIR',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_PREFIX',
  'YARN_CACHE_FOLDER',
  'COREPACK_HOME',
  'NODE_COMPILE_CACHE',
  'VOLTA_HOME',
  'BUN_INSTALL',
  'BUN_INSTALL_CACHE_DIR',
  'DENO_DIR',
  'FNM_DIR',
  'FNM_MULTISHELL_PATH',
  'MISE_DATA_DIR',
  'CONDA_PREFIX',
  'NVM_DIR',
  'ASDF_DIR',
  'ASDF_DATA_DIR',
  'SCOOP',
  'SCOOP_GLOBAL',
  'CARGO_HOME',
  'CARGO_TARGET_DIR',
  'RUSTUP_HOME',
  'GOPATH',
  'GOMODCACHE',
  'GOCACHE',
  'UV_CACHE_DIR',
  'UV_PYTHON_INSTALL_DIR',
  'PIP_CACHE_DIR',
  'VIRTUAL_ENV',
  'POETRY_CACHE_DIR',
  'PYENV_ROOT',
  'JAVA_HOME',
  'GRADLE_USER_HOME',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'KUBECONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_SSH_COMMAND',
  'GNUPGHOME',
  'LEAF_DATA_DIR',
  'LEAF_CONFIG_DIR',
  'LEAF_WORKTREE_BASE_DIR',
  'KIMI_INSTALL_DIR',
  'KIMI_CODE_HOME',
  'OPENCODE_CONFIG_DIR',
  'OAR_PI_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'GEMINI_CLI_HOME',
] as const;

const CRITICAL_HYDRATED_KEY_CANONICAL_BY_LOWER = (() => {
  const map = new Map<string, string>();
  for (const k of CRITICAL_HYDRATED_ENV_KEYS) {
    const lower = k.toLowerCase();
    // Preserve first occurrence (e.g. `HTTP_PROXY` ahead of `http_proxy`) for case-insensitive Windows merges.
    if (!map.has(lower)) map.set(lower, k);
  }
  return map;
})();

const VOLATILE_SHELL_ENV_EXACT = new Set([
  'PWD',
  'OLDPWD',
  'SHLVL',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
  'PROMPT',
  'PROMPT2',
  'RPROMPT',
  'RPS1',
  '_',
  'IFS',
  'RANDOM',
  'LINENO',
  'SECONDS',
  'EPOCHSECONDS',
  'EPOCHREALTIME',
  'HISTCMD',
  'HISTFILE',
  'HISTSIZE',
  'SAVEHIST',
  'TERM_SESSION_ID',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'SHELL_SESSION_ID',
  'APPLE_PUBSUB_SOCKET_RENDER',
  'SECURITYSESSIONID',
  'COMMAND_MODE',
  'XPC_FLAGS',
  'XPC_SERVICE_NAME',
  '__CF_USER_TEXT_ENCODING',
  '__CFBUNDLEIDENTIFIER',
  'LS_COLORS',
  'LSCOLORS',
  'GREP_OPTIONS',
  'LEAF_SHELL_PATH_PROBE',
  'LEAF_ENV_HYDRATED',
  'ELECTRON_RUN_AS_NODE',
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE',
  'TMUX',
  'STY',
  'WINDOW',
  'STARSHIP_SHELL',
  ...CLAUDE_PARENT_SESSION_MARKER_KEYS,
]);

const VOLATILE_SHELL_ENV_PREFIXES = [
  'ITERM_',
  'LEAF_ROOT_TOKEN',
  'TMUX_',
  'BASH_FUNC_',
  'ZSH_',
  'OMZ_',
  'POWERLEVEL9K_',
  'P9K_',
  'VSCODE_',
  'WT_',
  'KONSOLE_',
  'GHOSTTY_',
  'KITTY_',
  'WEZTERM_',
] as const;

function isBlockedHydratedEnvKey(key: string): boolean {
  if (!key || key.includes('\0') || key.includes('=') || /\s/.test(key)) return true;
  const upper = key.toUpperCase();
  if (upper === 'PATH') return true;
  if (VOLATILE_SHELL_ENV_EXACT.has(upper)) return true;
  if (VOLATILE_SHELL_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  if (isSensitiveLocalCommandEnvKey(key) || isSecretKeyName(key)) return true;
  return false;
}

export function isWslMountPathEntry(entry: string): boolean {
  return WSL_MOUNT_PATH_RE.test(entry.trim());
}

/**
 * Keeps `PATH` and all non-sensitive, non-volatile developer environment variables from a
 * captured environment while excluding host secrets (API keys / tokens / passwords) and
 * transient interactive shell state so secrets are never retained in memory cache.
 */
export function pickHydratedCacheableEnv(
  captured: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const isWin = platform === 'win32';
  const filtered: Record<string, string> = {};

  if (isWin) {
    const pathVal = readPathEnv(captured, 'win32');
    if (pathVal && !pathVal.includes('\0')) {
      filtered.PATH = pathVal;
    }
    const addedLower = new Set<string>(['path']);
    for (const [k, v] of Object.entries(captured)) {
      if (typeof v !== 'string' || !k || k.includes('\0') || v.includes('\0')) continue;
      if (isBlockedHydratedEnvKey(k)) continue;
      const lower = k.toLowerCase();
      if (addedLower.has(lower)) continue;
      const canonical = CRITICAL_HYDRATED_KEY_CANONICAL_BY_LOWER.get(lower) ?? k;
      filtered[canonical] = v;
      addedLower.add(lower);
    }
  } else {
    if (typeof captured.PATH === 'string' && !captured.PATH.includes('\0')) {
      filtered.PATH = captured.PATH;
    }
    for (const [k, v] of Object.entries(captured)) {
      if (typeof v !== 'string' || !k || k.includes('\0') || v.includes('\0')) continue;
      if (isBlockedHydratedEnvKey(k)) continue;
      filtered[k] = v;
    }
  }

  return filtered;
}

/**
 * Merges a captured user environment (login shell or Windows Registry/Profile) onto `baseEnv`.
 *
 * Priority rules:
 *   - `PATH`: Hydrated PATH entries FIRST, followed by inherited `baseEnv` PATH entries (deduplicated,
 *     with WSL `/mnt/[a-z]/` entries stripped from hydrated PATH).
 *   - Critical non-PATH variables (`CRITICAL_HYDRATED_ENV_KEYS`): populated from hydrated env ONLY when
 *     absent or empty in `baseEnv` (never clobbers explicit caller overrides).
 *   - macOS locale: defaults `LC_CTYPE` to `en_US.UTF-8` when both `LANG` and `LC_CTYPE` are unset.
 */
export function mergeHydratedEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  hydratedEnv: Readonly<Record<string, string | null | undefined>>,
  platform: NodeJS.Platform,
  opts: { readonly allowSecrets?: boolean } = {},
): { env: NodeJS.ProcessEnv; appliedKeys: string[] } {
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const normalizePathEntry = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/';

  const hydratedStrings: Record<string, string> = {};
  for (const [k, v] of Object.entries(hydratedEnv)) {
    if (typeof v === 'string' && !k.includes('\0') && !v.includes('\0')) {
      hydratedStrings[k] = v;
    }
  }

  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  const appliedKeys: string[] = [];

  // 1. Merge PATH: hydrated > inherited (deduplicated; strip WSL /mnt/<drive>/ from hydrated PATH)
  const hydratedPathRaw = readPathEnv(hydratedStrings, platform);
  const inheritedPathRaw = readPathEnv(baseEnv, platform);

  const hydratedParts = hydratedPathRaw
    .split(sep)
    .map((entry) => entry.trim())
    .filter((entry) => Boolean(entry) && !isWslMountPathEntry(entry));
  const inheritedParts = inheritedPathRaw
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (hydratedParts.length > 0) {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const part of [...hydratedParts, ...inheritedParts]) {
      const key = normalizePathEntry(part);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(part);
    }
    let removedAltPathKey = false;
    if (isWin) {
      for (const k of Object.keys(nextEnv)) {
        if (/^path$/i.test(k) && k !== 'PATH') {
          delete nextEnv[k];
          removedAltPathKey = true;
        }
      }
    }
    const mergedPath = merged.join(sep);
    if (mergedPath !== inheritedPathRaw || removedAltPathKey || !Object.hasOwn(nextEnv, 'PATH')) {
      nextEnv.PATH = mergedPath;
      if (mergedPath !== inheritedPathRaw) {
        appliedKeys.push('PATH');
      }
    }
  }

  // 2. Hydrate profile variables when absent or empty in baseEnv. Provider API keys are
  // accepted for the live process only, and never enter the cache snapshot.
  const appliedLower = new Set<string>();
  for (const [rawKey, rawVal] of Object.entries(hydratedStrings)) {
    // Shell profiles are the user's explicit source of API keys and other credentials.
    // Apply them to the live startup environment, while cache snapshots remain redacted.
    // Sensitive local-command control variables stay blocked in every mode.
    const isSecret = isSecretKeyName(rawKey);
    // Provider API keys are needed by the discovered CLIs. Leaf control-plane tokens,
    // passwords, and passphrases remain blocked even when they are secret-shaped names.
    const upperRawKey = rawKey.toUpperCase();
    const isProviderApiKey = /(?:^|_)API_KEY$/i.test(rawKey) || AMBIENT_PROVIDER_API_KEYS.has(upperRawKey);
    const isVolatile =
      VOLATILE_SHELL_ENV_EXACT.has(upperRawKey) ||
      VOLATILE_SHELL_ENV_PREFIXES.some((prefix) => upperRawKey.startsWith(prefix));
    const allowProfileSecret = opts.allowSecrets && isSecret && isProviderApiKey && !isVolatile;
    if (isSensitiveLocalCommandEnvKey(rawKey) && !allowProfileSecret) continue;
    if (isBlockedHydratedEnvKey(rawKey) && !allowProfileSecret) continue;
    const key = isWin
      ? (CRITICAL_HYDRATED_KEY_CANONICAL_BY_LOWER.get(rawKey.toLowerCase()) ?? rawKey)
      : rawKey;
    if (isWin) {
      const lower = key.toLowerCase();
      if (appliedLower.has(lower)) continue;
      appliedLower.add(lower);
    }
    const existing = readEnvVar(nextEnv, key, platform)?.trim();
    if (existing) continue;
    const candidate = rawVal.trim();
    if (!candidate) continue;
    nextEnv[key] = candidate;
    appliedKeys.push(key);
  }

  // 3. Ensure macOS GUI sessions have a valid UTF-8 locale when both LANG and LC_CTYPE are absent
  if (platform === 'darwin') {
    const lang = readEnvVar(nextEnv, 'LANG', 'darwin')?.trim();
    const lcCtype = readEnvVar(nextEnv, 'LC_CTYPE', 'darwin')?.trim();
    if (!lang && !lcCtype) {
      nextEnv.LC_CTYPE = 'en_US.UTF-8';
      appliedKeys.push('LC_CTYPE');
    }
  }

  return { env: nextEnv, appliedKeys };
}

/**
 * Extracts a framed JSON environment object delimited by `marker`, stripping ANSI escape
 * sequences first and scanning from the last framed slice backwards so earlier banner or
 * `DEBUG`-trap noise cannot tear or poison the capture.
 */
export function parseFramedEnvJson(output: string, marker: string): Record<string, string> | null {
  if (!marker) return null;
  const cleaned = stripAnsiEscapeSequences(output);
  const pieces = cleaned.split(marker);
  if (pieces.length < 3) return null;

  for (let i = pieces.length - 2; i >= 1; i -= 1) {
    const candidate = (pieces[i] ?? '').trim();
    if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const out: Record<string, string> = {};
      let valid = true;
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!k || k.includes('=') || k.includes('\0') || typeof v !== 'string' || v.includes('\0')) {
          valid = false;
          break;
        }
        out[k] = v;
      }
      if (valid) return out;
    } catch {
      // Try earlier framed candidate if this slice was non-JSON noise
    }
  }
  return null;
}

export function createMarkerHitCounter(marker: string): (chunk: Buffer) => number {
  const markerBuf = Buffer.from(marker, 'utf8');
  const keepLen = Math.max(0, markerBuf.length - 1);
  let overlap: Buffer = Buffer.alloc(0);
  let hits = 0;

  return (chunk: Buffer): number => {
    if (chunk.length === 0 || markerBuf.length === 0) return hits;
    const scan = overlap.length > 0 ? Buffer.concat([overlap, chunk]) : chunk;
    let pos = 0;
    while (pos <= scan.length - markerBuf.length) {
      const idx = scan.indexOf(markerBuf, pos);
      if (idx === -1) break;
      hits += 1;
      pos = idx + markerBuf.length;
    }
    const tailStart = Math.max(pos, scan.length - keepLen);
    overlap = tailStart < scan.length ? Buffer.from(scan.subarray(tailStart)) : Buffer.alloc(0);
    return hits;
  };
}

export function parseFramedRawValue(output: string, marker: string): string | null {
  if (!marker) return null;
  const cleaned = stripAnsiEscapeSequences(output);
  const pieces = cleaned.split(marker);
  if (pieces.length < 3) return null;
  const candidate = pieces[pieces.length - 2] ?? '';
  return candidate.includes('\0') ? null : candidate;
}
