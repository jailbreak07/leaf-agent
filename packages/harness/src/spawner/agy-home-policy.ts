// Isolated Antigravity CLI (`agy`) HOME policy seeder.
// Writes Leaf-managed `.gemini/config/hooks.json` (host tool denials and a run_command preflight) and
// minimal `.gemini/config/AGENTS.md` (<=10 lines conflict override) ONLY inside isolated
// worker/actor HOMEs — never touching the host user's `~/.gemini` or following symlinks.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isExplicitStrictSandboxRequested, readEnvVar, renameWithRetry, resolveDefaultLocalDataDir, resolveLeafRuntimeRoot, rmWithRetry } from '../../../platform/src/index.ts';
import type { HomeIsolationOptions } from '../contracts/driver.ts';
import { isStrictlyInsideRoot } from './persistent-home-leases.ts';

export const AGY_LOGIN_FILES = Object.freeze([
  'antigravity-oauth-token',
  'antigravity-oauth-token-unified',
  'auth.json',
]);

const HOST_PATH_KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'];
const HOST_CLI_CONFIG_KEYS = [
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'KIMI_CODE_HOME',
  'PI_CODING_AGENT_DIR',
  'OAR_PI_AGENT_DIR',
  'OPENCODE_CONFIG_DIR',
];
const HOST_INHERITED_KEYS = [...HOST_PATH_KEYS, ...HOST_CLI_CONFIG_KEYS];

/** Keep local logins out of the slot seed/writeback path, even for proxy-only runtimes. */
export function localAgyHomeIsolation(opts: {
  env: NodeJS.ProcessEnv;
  actorId: string;
  dbPath?: string;
  runtimeId?: string;
  ephemeral?: boolean;
  sandboxed?: boolean;
  platform?: NodeJS.Platform;
}): HomeIsolationOptions {
  const { env, actorId, platform = process.platform } = opts;
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const home = (platform === 'win32' && readEnvVar(env, 'USERPROFILE', platform)?.trim())
    || readEnvVar(env, 'HOME', platform)?.trim() || os.homedir();
  const agyLoginDir = paths.resolve(readEnvVar(env, 'GEMINI_HOME', platform)?.trim() || paths.join(home, '.gemini'));
  const dbPath = opts.dbPath || env.LEAF_STATE_DB;
  const dataDir = dbPath && paths.isAbsolute(dbPath)
    ? paths.dirname(dbPath) : resolveDefaultLocalDataDir({ env, platform, homeDir: home });
  const profile = crypto.createHash('sha256').update(JSON.stringify([agyLoginDir, opts.runtimeId])).digest('hex').slice(0, 16);
  // Some drivers seed with an empty baseEnv. Carry only these daemon paths and host CLI
  // config dirs, never credentials or arbitrary variables, and keep Windows HOME distinct from USERPROFILE.
  const agyHostEnv: Record<string, string> = {};
  for (const key of HOST_INHERITED_KEYS) {
    const value = readEnvVar(env, key, platform);
    if (value !== undefined) agyHostEnv[key] = value;
  }
  if (platform === 'win32') agyHostEnv.USERPROFILE ||= home;
  else agyHostEnv.HOME ||= home;
  const mode = env.LEAF_MODE?.trim().toLowerCase() || 'local';
  const inheritHost = (mode === 'local' || mode === 'desktop') && !opts.sandboxed && !isExplicitStrictSandboxRequested(env);
  const shared = { actorId, agyLoginDir, ...(inheritHost ? { agyHostEnv } : {}), applyAgyIsolationConfig: true };
  if (opts.ephemeral || !actorId.trim()) {
    return { ...shared, mode: 'ephemeral', ephemeralRootDir: paths.join(dataDir, 'ephemeral-homes') };
  }
  return {
    ...shared, mode: 'persistent', slotId: `local-agy-${profile}`, trackActiveLease: true,
    persistentRootDir: paths.resolve(env.LEAF_AGY_HOMES_DIR?.trim() || paths.join(dataDir, 'agy-homes')),
  };
}

/** ACP passes GEMINI_HOME as --gemini-dir. Override it even when driver defaults include a host profile. */
export function applyAgyHomeEnv(env: NodeJS.ProcessEnv, home: string, host?: Readonly<NodeJS.ProcessEnv>): void {
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (/^(?:AGY_HOME|GEMINI_HOME|GEMINI_CLI_HOME)$/i.test(key)
        || (host ? HOST_PATH_KEYS.includes(upper) : /^(?:HOME|USERPROFILE)$/i.test(key))) delete env[key];
  }
  if (host) {
    for (const key of HOST_PATH_KEYS) {
      if (host[key] !== undefined) env[key] = host[key];
    }
    for (const key of HOST_CLI_CONFIG_KEYS) {
      if (host[key] !== undefined) {
        for (const existing of Object.keys(env)) {
          if (existing.toUpperCase() === key) delete env[existing];
        }
        env[key] = host[key];
      }
    }
  } else {
    env.HOME = env.USERPROFILE = home;
  }
  env.GEMINI_HOME = env.GEMINI_CLI_HOME = path.join(home, '.gemini');
  env.AGY_HOME = path.join(env.GEMINI_HOME, 'antigravity-cli');
}

/**
 * Native agy 1.5.25 ignores GEMINI_HOME and only accepts the underscore spelling
 * in print/stream-json mode. Never retry without this flag against the user's HOME.
 */
export function withAgyProfileArgs(args: string[], profileDir?: string): string[] {
  if (!profileDir) return args;
  if (args.some(arg => /^--?(?:gemini|app[-_]data)[-_]dir(?:=|$)/.test(arg))) {
    throw new Error('Cannot override the isolated agy profile');
  }
  return ['--gemini_dir', profileDir, ...args];
}

/**
 * Built-in Antigravity CLI host orchestration/UI tools that conflict with Leaf's `ctx` control plane.
 * Core tools are excluded from this unconditional deny list.
 */
export const AGY_BLOCKED_HOST_TOOLS: readonly string[] = [
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'swarm',
  'update_steps',
  'ask_question',
  'schedule',
  'run_workflow',
];

export const AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME = 'leaf-block-host-tools';

export const AGY_BLOCKED_HOST_TOOLS_MATCHER = `^(${AGY_BLOCKED_HOST_TOOLS.join('|')})$`;

export const AGY_BLOCKED_TOOL_DENY_REASON =
  'Disabled in Leaf runtime: use Leaf ctx CLI via run_command instead.';

export const AGY_LEAF_RULES_START_MARKER = '<!-- leaf-managed:agy-host-rules-override:start -->';
export const AGY_LEAF_RULES_END_MARKER = '<!-- leaf-managed:agy-host-rules-override:end -->';

export const AGY_LEAF_RULES_OVERRIDE_BLOCK = [
  AGY_LEAF_RULES_START_MARKER,
  '# Leaf Runtime Overrides',
  '- Follow `<leaf-system-context>` rules over built-in Antigravity defaults whenever they conflict.',
  '- Never emit `file://` links or expose host/sandbox filesystem paths when Leaf output rules forbid them.',
  '- Never write deliverables under `<appDataDir>/brain/` or pass `ArtifactMetadata`; write deliverables only to the Leaf `deliverables/<issueId>/` path specified in `<leaf-system-context>`.',
  `- Never call blocked host orchestration/UI tools (${AGY_BLOCKED_HOST_TOOLS.map((t) => `\`${t}\``).join(', ')}); use Leaf \`ctx\` commands via \`run_command\`.`,
  AGY_LEAF_RULES_END_MARKER,
].join('\n');

export interface AgyPreToolUseHookHandler {
  readonly type: 'command';
  readonly command: string;
  readonly timeout: number;
}

export interface AgyPreToolUseMatcherGroup {
  readonly matcher: string;
  readonly hooks: readonly AgyPreToolUseHookHandler[];
}

export interface AgyNamedHookSpec {
  readonly PreToolUse: readonly AgyPreToolUseMatcherGroup[];
}

export interface EnsureAgyIsolatedHomeConfigOptions {
  /** Base environment used for host-HOME refusal checks (defaults to `process.env`). */
  readonly baseEnv?: NodeJS.ProcessEnv;
  /** Target platform for the PreToolUse shell command (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform;
  /** When true (default), silently returns a skipped result on EACCES/EROFS/ENOENT instead of throwing. */
  readonly bestEffort?: boolean;
}

export type AgyIsolatedHomeConfigSkippedReason =
  | 'invalid_home_dir'
  | 'host_home_refused'
  | 'home_missing_or_symlink'
  | 'symlink_or_non_dir'
  | 'io_error';

export interface EnsureAgyIsolatedHomeConfigResult {
  readonly applied: boolean;
  readonly hooksWritten: boolean;
  readonly rulesWritten: boolean;
  readonly skippedReason?: AgyIsolatedHomeConfigSkippedReason;
}

/**
 * Builds the zero-dependency shell command for `PreToolUse` hard-deny.
 * Exits 0 and emits valid `{"decision":"deny","reason":"..."}` JSON on stdout.
 */
export function buildAgyDenyHookCommand(
  reason: string = AGY_BLOCKED_TOOL_DENY_REASON,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    // cmd /c echoes JSON verbatim only when free of cmd metacharacters, inner quotes
    // (`\"` is not treated as an escaped quote by cmd.exe), and `(` / `)` which break
    // surrounding `(...) || (echo ... & exit /b 0)` blocks.
    const winSafeReason = reason
      .replace(/"/g, "'")
      .replace(/\\/g, '/')
      .replace(/\(/g, '[')
      .replace(/\)/g, ']')
      .replace(/[&|<>^%!\r\n\0]/g, ' ');
    return `echo ${JSON.stringify({ decision: 'deny', reason: winSafeReason })}`;
  }
  const payload = JSON.stringify({ decision: 'deny', reason });
  const singleQuoted = payload.replace(/'/g, "'\\''");
  return `printf '%s\\n' '${singleQuoted}'`;
}

function buildCtxBodyHook(platform: NodeJS.Platform): AgyPreToolUseMatcherGroup {
  // Source and dist have a sibling entry point. Desktop loads this policy from a shared chunk.
  const sibling = path.join(import.meta.dirname, 'agy-ctx-body-hook' + path.extname(import.meta.filename));
  const script = fs.existsSync(sibling) ? sibling : path.join(
    resolveLeafRuntimeRoot(import.meta.url, '../../../..'),
    'packages', 'harness', 'dist', 'spawner', 'agy-ctx-body-hook.js',
  );
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  // Escape `%` outside double quotes via `"^%"` so cmd.exe does not expand `%VAR%` in paths.
  const quoteWin = (value: string) => `"${value.replace(/"/g, '').replace(/%/g, '"^%"')}"`;
  // A missing runtime or script must also return a valid denial, not a failing hook exit.
  const fallback = buildAgyDenyHookCommand('Leaf could not start the run_command ctx body check.', platform);
  // Group the quoted executable so cmd /c does not strip the outer path quotes.
  const nodeCommand = platform === 'win32'
    ? `(${quoteWin(process.execPath)} ${quoteWin(script)}) || (${fallback} & exit /b 0)`
    : `${quote(process.execPath)} ${quote(script)} || ${fallback}`;
  // Safe run_command calls are overwhelmingly ordinary shell commands. Avoid a
  // Node/V8 startup for those calls, while keeping the exact existing policy
  // script for every payload that can reference Leaf or synthesize it.
  const unsafePattern = 'ctx|/var/lib/leaf|/run/leaf|\\.config|LEAF_|\\$|`|\\\\u|\\\\x|base64';
  const command = platform === 'win32'
    ? nodeCommand
    : [
      `hook_script=${quote(script)};`,
      'body=$(cat);',
      // Keep this conservative. `$`, backticks, escaped Unicode/hex and base64
      // can all hide a protected path or a ctx invocation after shell expansion.
      `if ! command -v grep >/dev/null 2>&1 || ! test -f \"$hook_script\" || ! printf '%s' \"$body\" | grep -Eq 'CommandLine' || printf '%s' \"$body\" | grep -Eq '${unsafePattern}'; then`,
      `printf '%s' \"$body\" | ${quote(process.execPath)} \"$hook_script\" || ${fallback};`,
      'fi',
    ].join(' ');
  return { matcher: '^run_command$', hooks: [{ type: 'command', command, timeout: 5 }] };
}

/** Builds the Leaf-managed `PreToolUse` hook entry for `<home>/.gemini/config/hooks.json`. */
export function buildAgyBlockedToolsHookEntry(
  platform: NodeJS.Platform = process.platform,
): AgyNamedHookSpec {
  return {
    PreToolUse: [
      {
        matcher: AGY_BLOCKED_HOST_TOOLS_MATCHER,
        hooks: [
          {
            type: 'command',
            command: buildAgyDenyHookCommand(AGY_BLOCKED_TOOL_DENY_REASON, platform),
            timeout: 5,
          },
        ],
      },
      buildCtxBodyHook(platform),
    ],
  };
}

/** Merges the Leaf-managed hook entry into an existing `hooks.json` text without clobbering other hooks. */
export function mergeAgyHooksJsonContent(
  existingRaw: string | null,
  platform: NodeJS.Platform = process.platform,
): string {
  let root: Record<string, unknown> = {};
  const stripped = existingRaw ? existingRaw.replace(/^\uFEFF/, '') : '';
  if (stripped.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(stripped);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        root = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Malformed JSON in an isolated HOME would cause agy to fail-open on hooks; replace cleanly.
      root = {};
    }
  }
  root[AGY_LEAF_BLOCK_HOST_TOOLS_HOOK_NAME] = buildAgyBlockedToolsHookEntry(platform);
  return `${JSON.stringify(root, null, 2)}\n`;
}

/** Merges the Leaf-managed override block into an existing `AGENTS.md` without clobbering unrelated rules. */
export function mergeAgyAgentsRulesContent(existingRaw: string | null): string {
  if (!existingRaw || existingRaw.trim().length === 0) {
    return `${AGY_LEAF_RULES_OVERRIDE_BLOCK}\n`;
  }
  const startIdx = existingRaw.indexOf(AGY_LEAF_RULES_START_MARKER);
  const endIdx =
    startIdx !== -1
      ? existingRaw.indexOf(AGY_LEAF_RULES_END_MARKER, startIdx + AGY_LEAF_RULES_START_MARKER.length)
      : -1;
  if (startIdx !== -1 && endIdx !== -1) {
    const before = existingRaw.slice(0, startIdx);
    const after = existingRaw.slice(endIdx + AGY_LEAF_RULES_END_MARKER.length);
    const merged = `${before}${AGY_LEAF_RULES_OVERRIDE_BLOCK}${after}`;
    return merged.endsWith('\n') ? merged : `${merged}\n`;
  }
  const trimmedEnd = existingRaw.replace(/\s+$/, '');
  return `${trimmedEnd}\n\n${AGY_LEAF_RULES_OVERRIDE_BLOCK}\n`;
}

function normalizePathForCompare(p: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(p);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Returns true if `candidateDir` resolves to the host user's HOME directory.
 * Defense-in-depth guard ensuring Leaf never mutates `~/.gemini` on the host machine.
 */
export function isHostHomeDirectory(
  candidateDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = candidateDir.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  const candidateNorm = normalizePathForCompare(trimmed, platform);
  const hostCandidates = new Set<string>();
  try {
    const sysHome = os.homedir();
    if (sysHome) hostCandidates.add(normalizePathForCompare(sysHome, platform));
  } catch {
    // Ignore os.homedir() failures in minimal containers
  }
  try {
    const userHome = os.userInfo().homedir;
    if (userHome) hostCandidates.add(normalizePathForCompare(userHome, platform));
  } catch {
    // Ignore os.userInfo() failures in minimal/unmapped-UID containers
  }
  for (const raw of [process.env.HOME, baseEnv.HOME, process.env.USERPROFILE, baseEnv.USERPROFILE]) {
    if (typeof raw === 'string' && raw.trim()) {
      hostCandidates.add(normalizePathForCompare(raw.trim(), platform));
    }
  }
  return hostCandidates.has(candidateNorm);
}

/**
 * Returns true when an isolated HOME directory already contains a non-symlink `.gemini` directory
 * (indicating an Antigravity CLI home seeded from an `agy` slot).
 */
export function hasIsolatedGeminiDirSync(homeDir: string): boolean {
  try {
    const st = fs.lstatSync(path.join(homeDir, '.gemini'));
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function ensurePrivateSubdirInsideRoot(realRoot: string, targetDir: string): Promise<string | null> {
  try {
    const st = await fsp.lstat(targetDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return null;
    try {
      await fsp.mkdir(targetDir, { recursive: false, mode: 0o700 });
    } catch (mkdirErr) {
      if ((mkdirErr as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw mkdirErr;
      const raced = await fsp.lstat(targetDir);
      if (raced.isSymbolicLink() || !raced.isDirectory()) return null;
    }
  }
  const realTarget = await fsp.realpath(targetDir);
  if (!isStrictlyInsideRoot(realTarget, realRoot)) return null;
  return realTarget;
}

async function writeManagedFileAtomicallyIfChanged(
  filePath: string,
  computeNext: (existingRaw: string | null) => string,
): Promise<{ readonly written: boolean; readonly refusedSymlink: boolean }> {
  let existingRaw: string | null = null;
  try {
    const st = await fsp.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { written: false, refusedSymlink: true };
    }
    existingRaw = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const nextContent = computeNext(existingRaw);
  if (existingRaw !== null && existingRaw === nextContent) {
    return { written: false, refusedSymlink: false };
  }

  const tmp = `${filePath}.leaf-agy-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, nextContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      await fsp.chmod(tmp, 0o600);
    } catch {
      // Best-effort on platforms without POSIX chmod.
    }
    await renameWithRetry(tmp, filePath);
    return { written: true, refusedSymlink: false };
  } catch (err) {
    await rmWithRetry(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Seeds Leaf's isolated Antigravity CLI mitigation files into `<homeDir>/.gemini/config/`:
 * - `hooks.json`: deny the 9 conflicting host tools and preflight POSIX run_command input.
 * - `AGENTS.md`: minimal <=10-line system-rules override superseding `brain/` and `file://` defaults.
 *
 * Strictly refuses the host user's HOME directory, non-existent homes, and any symlink traversal.
 */
export async function ensureAgyIsolatedHomeConfig(
  homeDir: string,
  opts: EnsureAgyIsolatedHomeConfigOptions = {},
): Promise<EnsureAgyIsolatedHomeConfigResult> {
  const platform = opts.platform ?? process.platform;
  const bestEffort = opts.bestEffort ?? true;
  const trimmed = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return { applied: false, hooksWritten: false, rulesWritten: false, skippedReason: 'invalid_home_dir' };
  }
  if (isHostHomeDirectory(trimmed, opts.baseEnv ?? process.env, platform)) {
    return { applied: false, hooksWritten: false, rulesWritten: false, skippedReason: 'host_home_refused' };
  }

  let realHome: string;
  try {
    const st = await fsp.lstat(trimmed);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { applied: false, hooksWritten: false, rulesWritten: false, skippedReason: 'home_missing_or_symlink' };
    }
    realHome = await fsp.realpath(trimmed);
    if (isHostHomeDirectory(realHome, opts.baseEnv ?? process.env, platform)) {
      return { applied: false, hooksWritten: false, rulesWritten: false, skippedReason: 'host_home_refused' };
    }
  } catch {
    return { applied: false, hooksWritten: false, rulesWritten: false, skippedReason: 'home_missing_or_symlink' };
  }

  try {
    const geminiDir = await ensurePrivateSubdirInsideRoot(realHome, path.join(realHome, '.gemini'));
    if (!geminiDir) {
      return { applied: false, hooksWritten: false, rulesWritten: false, skippedReason: 'symlink_or_non_dir' };
    }
    const configDir = await ensurePrivateSubdirInsideRoot(realHome, path.join(geminiDir, 'config'));
    if (!configDir) {
      return { applied: false, hooksWritten: false, rulesWritten: false, skippedReason: 'symlink_or_non_dir' };
    }

    const hooksRes = await writeManagedFileAtomicallyIfChanged(
      path.join(configDir, 'hooks.json'),
      (existing) => mergeAgyHooksJsonContent(existing, platform),
    );
    const rulesRes = await writeManagedFileAtomicallyIfChanged(
      path.join(configDir, 'AGENTS.md'),
      (existing) => mergeAgyAgentsRulesContent(existing),
    );
    if (hooksRes.refusedSymlink || rulesRes.refusedSymlink) {
      return {
        applied: false,
        hooksWritten: hooksRes.written,
        rulesWritten: rulesRes.written,
        skippedReason: 'symlink_or_non_dir',
      };
    }
    return {
      applied: true,
      hooksWritten: hooksRes.written,
      rulesWritten: rulesRes.written,
    };
  } catch (err) {
    if (!bestEffort) throw err;
    return { applied: false, hooksWritten: false, rulesWritten: false, skippedReason: 'io_error' };
  }
}
