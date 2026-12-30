// Non-interactive pager & git-prompt environment hygiene for unattended headless CLI turns
// and daemon-spawned commands. Prevents PTY-backed tool calls (`git diff`, `git log`, `gh`,
// `man`, `systemctl`) from spawning `/usr/bin/pager`, `less`, `more`, or interactive wrappers
// and hanging indefinitely waiting for `q`.

export const HEADLESS_PAGER_ENV_KEYS = [
  'GIT_PAGER',
  'PAGER',
  'GH_PAGER',
  'MANPAGER',
  'SYSTEMD_PAGER',
] as const;

export type HeadlessPagerEnvKey = (typeof HEADLESS_PAGER_ENV_KEYS)[number];

export const HEADLESS_NON_INTERACTIVE_ENV_DEFAULTS: Readonly<
  Record<HeadlessPagerEnvKey | 'GIT_TERMINAL_PROMPT', string>
> = Object.freeze({
  GIT_PAGER: 'cat',
  PAGER: 'cat',
  GH_PAGER: 'cat',
  MANPAGER: 'cat',
  SYSTEMD_PAGER: 'cat',
  GIT_TERMINAL_PROMPT: '0',
});

const SAFE_NON_INTERACTIVE_PAGER_RE = /^(?:(?:\/(?:usr\/)?bin\/)?(?:cat|true)(?:\.exe)?|:)$/i;
const SAFE_WINDOWS_PAGER_PATH_RE =
  /^"?(?:[A-Za-z]:[\\/][^"<>|*?;&\x00-\x1f\x7f]+[\\/])(?:cat|true)\.exe"?$/i;

/**
 * Returns true only for explicitly non-interactive pager sinks (`cat`, `cat.exe`,
 * `/bin/cat`, `/usr/bin/cat`, `true`, `true.exe`, `:`, or an explicit Windows path
 * to `cat.exe`/`true.exe`). Interactive pagers (`less`, `more`, `/usr/bin/pager`,
 * `delta`, `bat`, `most`, `nvim`, etc.) and blank values return false so headless turns
 * replace them with `cat`.
 */
export function isNonInteractivePagerValue(raw: string | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (SAFE_NON_INTERACTIVE_PAGER_RE.test(trimmed)) return true;
  if (trimmed.startsWith('"') !== trimmed.endsWith('"')) return false;
  return SAFE_WINDOWS_PAGER_PATH_RE.test(trimmed);
}

/**
 * Enforces non-interactive pager and terminal-prompt defaults in place on a child process
 * environment object without stripping any developer toolchain or XDG variables:
 * - Forces `GIT_PAGER`, `PAGER`, `GH_PAGER`, `MANPAGER`, `SYSTEMD_PAGER` to `'cat'` unless
 *   already set to a known non-interactive sink (`cat`, `/bin/cat`, `/usr/bin/cat`, `true`, `:`).
 * - Defaults `GIT_TERMINAL_PROMPT` to `'0'` when unset or empty (case-insensitively).
 */
export function applyHeadlessPagerEnvInPlace<T extends NodeJS.ProcessEnv>(env: T): T {
  const keysByUpper = new Map<string, string[]>();
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    const bucket = keysByUpper.get(upper);
    if (bucket) bucket.push(key);
    else keysByUpper.set(upper, [key]);
  }

  for (const pagerKey of HEADLESS_PAGER_ENV_KEYS) {
    const existingKeys = keysByUpper.get(pagerKey) ?? [];
    const definedKeys = existingKeys.filter((k) => env[k] !== undefined);
    if (definedKeys.length === 1 && isNonInteractivePagerValue(env[definedKeys[0]!])) {
      for (const k of existingKeys) {
        if (k !== definedKeys[0]) delete env[k];
      }
      continue;
    }
    for (const k of existingKeys) {
      delete env[k];
    }
    (env as NodeJS.ProcessEnv)[pagerKey] = 'cat';
  }

  const promptKeys = keysByUpper.get('GIT_TERMINAL_PROMPT') ?? [];
  const hasNonEmptyPrompt = promptKeys.some((k) => {
    const val = env[k];
    return typeof val === 'string' && val.trim().length > 0;
  });
  if (!hasNonEmptyPrompt) {
    for (const k of promptKeys) {
      delete env[k];
    }
    (env as NodeJS.ProcessEnv).GIT_TERMINAL_PROMPT = '0';
  }

  return env;
}

/** Returns a shallow copy of `env` with headless non-interactive pager and git-prompt defaults applied. */
export function withHeadlessPagerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return applyHeadlessPagerEnvInPlace({ ...env });
}
