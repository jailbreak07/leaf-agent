// Production bridge from @leaf/harness onto upstream `@botiverse/oar` (^0.153.0, Apache-2.0),
// wrapped zero-fork in @leaf/platform ProcessEnvelope, OS read-only sandboxing, and ACP NDJSON filter.
// Zero top-level static import of `@botiverse/oar` and zero top-level await (keeps ctx-bundle 0 KB heavier).

import { bundledPiCommand } from './bundled-pi.ts';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SYSTEM_PROTECTED_ROOTS,
  applyHeadlessPagerEnvInPlace,
  collectHostRuntimeDenyReadMasks,
  createExplicitDenyReadMatcher,
  isExplicitStrictSandboxRequested,
  isWindowsExecutableFile,
  lookPath,
  isolateWorkerInstanceEnv,
  parseSandboxDenyReadEnv,
  readEnvVar,
  prepareWindowsOarProbe,
  resolveWindowsDirectLaunch,
  resolveAdditionalWritableDirs,
  resolveCanonicalBinPath,
  resolveWorktreeFallbackOarEntry,
  safeRealpathStrict,
  stripWindowsLongPathPrefix,
  isAgyNoEffortModel,
  type WindowsExecutableFsOps,
} from '../../../platform/src/index.ts';
import {
  ModelConfirmationError, UnsupportedOptionError, hasMcpCredentials, isHarnessEffort,
  type HarnessCapabilities, type HarnessEffort, type HarnessOpenOptions, type RefusableOption,
} from '../contracts/driver.ts';
import { isEffortRefusalMessage } from '../contracts/failure.ts';
import type { HarnessSessionSpi } from '../contracts/session.ts';
import { agyModelHasPinnedEffort } from '../drivers/agy-stream-json.ts';
import { CLAUDE_RO_DISALLOWED, claudeReadOnlyArgs, clampClaudeReadOnlyTokens, isClaudeNoEffortModel } from '../drivers/cli-claude.ts';
import {
  clampCodexReadOnlyTokens,
  hasExplicitCodexWritableRootsArg,
  resolveCodexWritableRoots,
} from '../drivers/cli-codex.ts';
import {
  applyAgyHomeEnv,
  ensureAgyIsolatedHomeConfig,
  ensureProviderConfigDirBestEffort,
  prepareSeededHome,
  type SeededHomeHandle,
} from '../spawner/home-seeder.ts';
import { withCliRuntimeOnPath } from '../spawner/local-spawner.ts';
import {
  isAlwaysStrippedHostSecretKey, isAlwaysStrippedNestedEnvKey,
  prepareOarChildEnv, resolveDefaultFullAccessPolicy, stripProxiedSessionLease,
} from './env-hook.ts';
import {
  DEFAULT_LAUNCHER_SPEC_GRACE_MS, LAUNCHER_KILL_GRACE_MARGIN_MS, LEAF_OAR_ENVELOPE_SPEC_ENV,
  LEAF_OAR_LAUNCHER_PATH_ENV, LEAF_OAR_NODE_BIN_ENV, createLauncherControlDir, probeStandaloneBwrap,
  probeStandaloneSeatbelt, readLauncherMetaSync, terminateInFlightLauncherFromMeta,
  watchAndTerminateInFlightLauncher, type AcpSandboxFilterSpec, type BwrapReadOnlySpec,
  type StandaloneReadOnlySeatbeltOptions,
} from './envelope-launcher.ts';
import {
  DEFAULT_EXTERNAL_OAR_DISPOSE_TIMEOUT_MS,
  adaptExternalOarSession, createSecretScrubber,
  type AdaptExternalOarSessionOptions,
  type ExternalOarControlResult, type ExternalOarSession, type SecretScrubber,
} from './oar-record-adapter.ts';
import { createSandboxUnavailableError } from './sandbox-policy.ts';

export const EXTERNAL_OAR_DISPOSE_TEARDOWN_MARGIN_MS = 500;

/**
 * Worst-case wall-clock budget for `adaptExternalOarSession.dispose()` to finish:
 * `disposeTimeoutMs` + `onDisposeTimeout` launcher SIGTERM->SIGKILL grace + teardown margin.
 */
export function computeExternalOarDisposeBudgetMs(cancelGraceMs?: number): number {
  const hasCancelGrace =
    typeof cancelGraceMs === 'number' && Number.isFinite(cancelGraceMs) && cancelGraceMs > 0;
  const specGraceMs = hasCancelGrace ? cancelGraceMs : DEFAULT_LAUNCHER_SPEC_GRACE_MS;
  const launcherKillGraceMs = specGraceMs + LAUNCHER_KILL_GRACE_MARGIN_MS;
  const disposeTimeoutMs = hasCancelGrace
    ? Math.max(launcherKillGraceMs + 250, cancelGraceMs * 2)
    : DEFAULT_EXTERNAL_OAR_DISPOSE_TIMEOUT_MS;
  return disposeTimeoutMs + launcherKillGraceMs + EXTERNAL_OAR_DISPOSE_TEARDOWN_MARGIN_MS;
}

export {
  adaptExternalOarSession, createSecretScrubber, type AdaptExternalOarSessionOptions,
  type ExternalOarControlResult, type ExternalOarSession, type SecretScrubber,
};

export interface ExternalOarInstallation {
  readonly kind: string;
  readonly via?: 'executable' | 'bundled';
  readonly command?: string;
  readonly version?: string;
  readonly reason?: string;
}

export interface ExternalOarRuntime {
  readonly id: string;
  installation?(options?: {
    readonly env?: Readonly<Record<string, string | null>>;
    readonly timeoutMs?: number;
  }): Promise<ExternalOarInstallation>;
  session(
    installation: Record<string, unknown>,
    options: Record<string, unknown>,
  ): Promise<ExternalOarSession>;
}

export async function probeExternalOarInstallation(
  runtime: ExternalOarRuntime,
  runtimeId: string,
  env: NodeJS.ProcessEnv,
  overlay: Record<string, string | null>,
  platform: NodeJS.Platform = process.platform,
): Promise<ExternalOarInstallation> {
  await using shim = await prepareWindowsOarProbe(runtimeId, env, { platform });
  const installation = await runtime.installation!({
    env: shim ? { ...overlay, ...shim.installEnv } : overlay,
    timeoutMs: 10_000,
  });
  // The session has its own envelope launcher. Never retain a probe shim.
  return shim && installation.command === shim.command
    ? { ...installation, command: shim.binaryPath }
    : installation;
}

export interface ExternalOarModule {
  readonly defaultRuntimes?: {
    get(id: string): ExternalOarRuntime | undefined;
    list?(): readonly ExternalOarRuntime[];
  };
  readonly [key: string]: unknown;
}

export type ExternalOarLoader = () => Promise<ExternalOarModule | null>;

const OAR_SPECIFIER = '@botiverse/oar';
// Matches upstream @botiverse/oar/dist/runtimes/claude/effort.js (`CLAUDE_EFFORT_LEVELS`).
const VALID_CLAUDE_EFFORTS = new Set<HarnessEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
// Matches Codex Responses API / 0.179.0 scale (`'none'` omitted at bridge layer so models without `none` never crash open/turn).
const VALID_CODEX_EFFORTS = new Set<HarnessEffort>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
// ACP & other OAR runtimes (`antigravity`, `opencode`, `devin`, etc.): `'none'` is Leaf's off/unset choice and `'persistent'` is Codex-only.
const VALID_ACP_OAR_EFFORTS = new Set<HarnessEffort>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const SANDBOX_WRAPPER_BIN_RE = /(?:^|[\/\\])(?:bwrap|sandbox-exec)(?:\.exe)?$/i;
const CODEX_MULTI_AGENT_V2_MIN_VERSION: readonly [number, number, number] = [0, 179, 0];
const CODEX_CAPABILITY_PROBE_TIMEOUT_MS = 3_000;
const CODEX_CAPABILITY_PROBE_MAX_BYTES = 64 * 1024;
const MAX_CODEX_CAPABILITY_CACHE_ENTRIES = 64;
const CODEX_FEATURE_ROW_RE = /^\s*([a-z][a-z0-9_]*)\s+\S.*\s+(?:true|false)\s*$/gim;
const CODEX_UNKNOWN_FEATURES_CMD_RE = /(?:unrecognized subcommand|unknown (?:sub)?command|unexpected argument)\s+['"`]?features['"`]?/i;
const CODEX_VERSION_RE = /\bcodex(?:-cli)?\s+(\d+)\.(\d+)\.(\d+)\b/i;
const CODEX_ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const codexMultiAgentV2Cache = new Map<string, boolean>();

export function clearCodexCapabilityProbeCacheForTests(): void {
  codexMultiAgentV2Cache.clear();
}

function parseSemverTriple(raw: string | undefined): readonly [number, number, number] | null {
  if (!raw) return null;
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseCodexVersionTriple(raw: string): readonly [number, number, number] | null {
  const match = CODEX_VERSION_RE.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverTriple(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function parseCodexFeatureNames(stdout: string): Set<string> {
  const names = new Set<string>();
  CODEX_FEATURE_ROW_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODEX_FEATURE_ROW_RE.exec(stdout)) !== null) {
    if (match[1]) names.add(match[1].toLowerCase());
  }
  return names;
}

function buildCodexProbeEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = env ? { ...env } : { ...process.env };
  const codexHomeKey = Object.keys(out).find((k) => k.toUpperCase() === 'CODEX_HOME');
  if (codexHomeKey) {
    const val = out[codexHomeKey]?.trim();
    if (!val || !fs.existsSync(val)) {
      delete out[codexHomeKey];
    }
  }
  return out;
}

function runCodexProbeCommand(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<{ exitCode: number | null; stdout: string; stderr: string } | null> {
  return new Promise((resolve) => {
    let launchBin = bin;
    let launchArgs = [...args];
    let windowsVerbatimArguments = false;
    if (platform === 'win32') {
      try {
        const direct = resolveWindowsDirectLaunch(bin, args, { platform, env, allowPs1Fallback: true });
        launchBin = direct.bin;
        launchArgs = [...direct.args];
        windowsVerbatimArguments = Boolean(direct.windowsVerbatimArguments);
      } catch {
        resolve(null);
        return;
      }
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(launchBin, launchArgs, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch {
      resolve(null);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res: { exitCode: number | null; stdout: string; stderr: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(null);
    }, CODEX_CAPABILITY_PROBE_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < CODEX_CAPABILITY_PROBE_MAX_BYTES) {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < CODEX_CAPABILITY_PROBE_MAX_BYTES) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish({ exitCode: code, stdout, stderr }));
  });
}

/**
 * Probes whether the installed Codex CLI supports the `multi_agent_v2` feature flag,
 * caching the result per binary fingerprint so repeated turns incur zero subprocess overhead.
 */
export async function probeCodexMultiAgentV2Support(opts: {
  readonly bin?: string;
  readonly baseArgs?: readonly string[];
  readonly version?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  const bin = opts.bin?.trim() || undefined;
  const baseArgs = opts.baseArgs ?? [];
  const version = opts.version?.trim() || undefined;

  let fingerprint = '';
  if (bin) {
    try {
      const st = fs.statSync(bin);
      fingerprint = `${st.mtimeMs}:${st.size}`;
    } catch {
      fingerprint = 'missing';
    }
  }
  if (baseArgs.length > 0 && baseArgs[0]) {
    try {
      const stArg = fs.statSync(baseArgs[0]);
      fingerprint += `|${stArg.mtimeMs}:${stArg.size}`;
    } catch {
      // baseArgs[0] is not a local file path
    }
  }
  const cacheKey = `${platform}|${bin ?? ''}|${baseArgs.join('\0')}|${fingerprint}|${version ?? ''}`;
  const cached = codexMultiAgentV2Cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const store = (supported: boolean): boolean => {
    if (codexMultiAgentV2Cache.size >= MAX_CODEX_CAPABILITY_CACHE_ENTRIES) {
      const oldest = codexMultiAgentV2Cache.keys().next().value;
      if (oldest !== undefined) codexMultiAgentV2Cache.delete(oldest);
    }
    codexMultiAgentV2Cache.set(cacheKey, supported);
    return supported;
  };

  const isBareNode = Boolean(
    bin &&
      baseArgs.length === 0 &&
      (bin === process.execPath || /^node(?:\.exe)?$/i.test(path.basename(bin))),
  );

  if (bin && !isBareNode && !fingerprint.startsWith('missing')) {
    const probeEnv = buildCodexProbeEnv(opts.env);
    const featuresRes = await runCodexProbeCommand(bin, [...baseArgs, 'features', 'list'], probeEnv, platform);
    if (featuresRes) {
      const cleanOut = featuresRes.stdout.replace(CODEX_ANSI_ESCAPE_RE, '');
      const cleanErr = featuresRes.stderr.replace(CODEX_ANSI_ESCAPE_RE, '');
      const features = parseCodexFeatureNames(cleanOut);
      if (featuresRes.exitCode === 0 && features.size > 0) {
        return store(features.has('multi_agent_v2'));
      }
      if (featuresRes.exitCode !== 0 && CODEX_UNKNOWN_FEATURES_CMD_RE.test(cleanErr)) {
        return store(false);
      }
    }

    const versionFromKnown = parseSemverTriple(version);
    if (versionFromKnown) {
      return store(compareSemverTriple(versionFromKnown, CODEX_MULTI_AGENT_V2_MIN_VERSION) >= 0);
    }

    const versionRes = await runCodexProbeCommand(bin, [...baseArgs, '--version'], probeEnv, platform);
    if (versionRes) {
      const combined = `${versionRes.stdout}\n${versionRes.stderr}`.replace(CODEX_ANSI_ESCAPE_RE, '');
      const versionFromCli = parseCodexVersionTriple(combined);
      if (versionFromCli) {
        return store(compareSemverTriple(versionFromCli, CODEX_MULTI_AGENT_V2_MIN_VERSION) >= 0);
      }
    }
    return store(true);
  }

  const knownTriple = parseSemverTriple(version);
  if (knownTriple) {
    return store(compareSemverTriple(knownTriple, CODEX_MULTI_AGENT_V2_MIN_VERSION) >= 0);
  }
  return store(true);
}

export { isWindowsExecutableFile, type WindowsExecutableFsOps };

/**
 * Resolves an external OAR CLI binary across `PATH` with Windows parity:
 * - Supports `WindowsApps` App Execution Aliases via `isWindowsExecutableFile` (`lstatSync` fallback)
 * - Appends `.ps1` as a lowest-priority `PATHEXT` fallback on Windows when absent
 * - Rejects extensionless Unix shims on Windows
 */
export function resolveExternalOarBin(
  command: string,
  opts: {
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
    readonly fsOps?: WindowsExecutableFsOps;
  } = {},
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const plat = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  if (plat !== 'win32') {
    return lookPath(trimmed, { env, platform: plat });
  }

  const fsOps = opts.fsOps ?? fs;
  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const pathRaw = readEnvVar(env, 'PATH', 'win32') ?? '';
  const dirs = hasSeparator
    ? ['']
    : pathRaw
        .split(';')
        .map((d) => d.trim().replace(/^"|"$/g, ''))
        .filter(Boolean);
  const pathextRaw = readEnvVar(env, 'PATHEXT', 'win32') || '.COM;.EXE;.BAT;.CMD';
  const exts = pathextRaw
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));
  if (!exts.includes('.ps1')) {
    exts.push('.ps1');
  }
  const cmdExt = path.win32.extname(trimmed).toLowerCase();
  const candidatesExt = cmdExt ? [''] : exts;
  const hostJoin = process.platform === 'win32' ? path.win32.join : path.join;

  for (const dir of dirs) {
    const base = hasSeparator ? trimmed : hostJoin(dir, trimmed);
    for (const ext of candidatesExt) {
      const full = stripWindowsLongPathPrefix(`${base}${ext}`);
      if (!path.win32.extname(full)) continue;
      if (isWindowsExecutableFile(full, fsOps)) {
        return opts.fsOps ? full : resolveCanonicalBinPath(full);
      }
    }
  }
  return null;
}

const RUNTIME_MODEL_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  claude: ['claude-stream-json/', 'claude-oneshot/', 'claude-code/', 'claude-cli/', 'oar-claude/', 'claude-oar/', 'claude-persistent/', 'claude/'],
  codex: ['codex-exec-oneshot/', 'codex-exec/', 'codex-cli/', 'oar-codex/', 'codex-oar/', 'codex-app-server/', 'codex-persistent/', 'codex/'],
  antigravity: ['antigravity-acp/', 'antigravity/', 'agy-stream-json/', 'agy-cli/', 'agy-acp/', 'agy-oar/', 'oar-agy/', 'agy/'],
  opencode: ['opencode-acp/', 'opencode-oar/', 'oar-opencode/', 'opencode/'],
  devin: ['devin-acp/', 'devin-cli/', 'devin-oar/', 'oar-devin/', 'devin/'],
  kimi: ['kimi-acp/', 'kimi-cli/', 'kimi-oar/', 'oar-kimi/', 'kimi/'],
  pi: ['pi-rpc/', 'pi-cli/', 'pi-oar/', 'oar-pi/', 'pi/'],
};

const BARE_MODEL_ALIASES: Readonly<Record<string, ReadonlySet<string>>> = {
  claude: new Set(['claude', 'claude-code', 'claude-cli', 'oar-claude', 'claude-oar', 'claude-persistent', 'claude-stream-json', 'claude-oneshot']),
  codex: new Set(['codex', 'codex-cli', 'codex-exec', 'codex-exec-oneshot', 'oar-codex', 'codex-oar', 'codex-app-server', 'codex-persistent']),
  antigravity: new Set(['agy', 'agy-cli', 'agy-acp', 'agy-oar', 'oar-agy', 'antigravity', 'antigravity-acp', 'agy-stream-json']),
  opencode: new Set(['opencode', 'opencode-acp', 'opencode-oar', 'oar-opencode']),
  devin: new Set(['devin', 'devin-cli', 'devin-acp', 'devin-oar', 'oar-devin']),
  kimi: new Set(['kimi', 'kimi-cli', 'kimi-acp', 'kimi-oar', 'oar-kimi', 'kimi-oneshot']),
  pi: new Set(['pi', 'pi-cli', 'pi-rpc', 'pi-oar', 'oar-pi']),
};

let cachedModulePromise: Promise<ExternalOarModule | null> | null = null;

/** Lazily imports `@botiverse/oar` with ext4 linked-worktree resolution fallback; zero top-level await. */
export async function tryLoadExternalOar(loader?: ExternalOarLoader): Promise<ExternalOarModule | null> {
  if (loader) {
    try {
      return await loader();
    } catch {
      return null;
    }
  }
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      try {
        const mod = (await import(OAR_SPECIFIER)) as ExternalOarModule;
        if (mod && typeof mod === 'object') return mod;
      } catch {
        // Fall through to linked-worktree resolution
      }
      const fallbackPath = resolveWorktreeFallbackOarEntry(import.meta.url);
      if (!fallbackPath) return null;
      try {
        const mod = (await import(pathToFileURL(fallbackPath).href)) as ExternalOarModule;
        return mod && typeof mod === 'object' ? mod : null;
      } catch {
        return null;
      }
    })();
  }
  return cachedModulePromise;
}

const cachedStandalonePiRuntimes = new WeakMap<ExternalOarModule, ExternalOarRuntime>();

/** Resolves any `@botiverse/oar` Runtime by id via `defaultRuntimes` or `<id>Runtime` named export. */
export function resolveExternalOarRuntime(
  mod: ExternalOarModule,
  runtimeId: string,
): ExternalOarRuntime | null {
  if (runtimeId === 'pi' && typeof mod.createPiRuntime === 'function') {
    let cached = cachedStandalonePiRuntimes.get(mod);
    if (!cached) {
      const created = (mod.createPiRuntime as (opts: Record<string, unknown>) => unknown)({
        execution: 'subprocess',
        command: 'pi',
      });
      if (created && typeof created === 'object' && typeof (created as ExternalOarRuntime).session === 'function') {
        cached = created as ExternalOarRuntime;
        cachedStandalonePiRuntimes.set(mod, cached);
      }
    }
    if (cached) return cached;
  }
  const fromRegistry = mod.defaultRuntimes?.get(runtimeId);
  if (fromRegistry) return fromRegistry;
  const named = mod[`${runtimeId}Runtime`];
  if (named && typeof named === 'object' && typeof (named as ExternalOarRuntime).session === 'function') {
    return named as ExternalOarRuntime;
  }
  return null;
}

const SENTINEL_OAR_MODELS = new Set(['default', 'auto', 'none', 'mock']);

/** Strips Leaf driver prefixes and suppresses bare/default/foreign aliases before passing `model` to upstream OAR. */
export function normalizeOarModelName(
  runtimeId: string,
  rawModel: string | null | undefined,
): string | undefined {
  if (typeof rawModel !== 'string') return undefined;
  let cur = rawModel.trim();
  const bareSet = BARE_MODEL_ALIASES[runtimeId];
  const prefixes = RUNTIME_MODEL_PREFIXES[runtimeId] ?? [`oar-${runtimeId}/`, `${runtimeId}/`];
  while (cur) {
    const lower = cur.toLowerCase();
    if (SENTINEL_OAR_MODELS.has(lower) || lower.startsWith('mock/') || lower.startsWith('delegate:') || lower.startsWith('api:')) {
      return undefined;
    }
    if (bareSet?.has(lower) || lower === runtimeId || lower === `oar-${runtimeId}`) return undefined;
    let stripped = false;
    for (const prefix of prefixes) {
      if (lower.startsWith(prefix)) {
        cur = cur.slice(prefix.length).trim();
        stripped = true;
        break;
      }
    }
    if (stripped) continue;
    // Suppress prefixes explicitly belonging to a DIFFERENT runtime (e.g. `agy/...` when running `claude`).
    for (const [otherRuntime, otherPrefixes] of Object.entries(RUNTIME_MODEL_PREFIXES)) {
      if (otherRuntime === runtimeId) continue;
      if (otherPrefixes.some((prefix) => lower.startsWith(prefix))) return undefined;
      if (BARE_MODEL_ALIASES[otherRuntime]?.has(lower)) return undefined;
    }
    return cur;
  }
  return undefined;
}

export function normalizeOarEffort(
  runtimeId: string,
  effort: HarnessEffort | undefined,
  model?: string | null,
): string | undefined {
  if (!effort || !isHarnessEffort(effort)) return undefined;
  if (effort === 'none') return undefined;
  if (runtimeId === 'claude') {
    if (isClaudeNoEffortModel(model)) return undefined;
    return VALID_CLAUDE_EFFORTS.has(effort) ? effort : undefined;
  }
  if (runtimeId === 'codex') {
    return VALID_CODEX_EFFORTS.has(effort) ? effort : undefined;
  }
  if (runtimeId === 'antigravity') {
    const normalizedModel = normalizeOarModelName('antigravity', model);
    if (isAgyNoEffortModel(normalizedModel)) return undefined;
    if (agyModelHasPinnedEffort(normalizedModel)) return undefined;
    return VALID_ACP_OAR_EFFORTS.has(effort) ? effort : undefined;
  }
  return VALID_ACP_OAR_EFFORTS.has(effort) ? effort : undefined;
}

/**
 * Builds an upstream OAR `SessionOptions.env` overlay with explicit `null` tombstones
 * for every key present in `hostEnv` (`process.env`) but absent from `sanitizedEnv`.
 */
export function buildTombstoneEnvOverlay(
  sanitizedEnv: NodeJS.ProcessEnv,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | null> {
  const overlay: Record<string, string | null> = {};
  for (const key of Object.keys(hostEnv)) {
    if (!(key in sanitizedEnv) || sanitizedEnv[key] === undefined) {
      overlay[key] = null;
    }
  }
  for (const [key, value] of Object.entries(sanitizedEnv)) {
    if (value !== undefined) {
      overlay[key] = value;
    }
  }
  return overlay;
}

function createAbortError(): Error {
  return Object.assign(new Error('Session open aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

function replaceEnvInPlace(target: NodeJS.ProcessEnv, next: NodeJS.ProcessEnv): void {
  if (next === target) return;
  const snapshot = { ...next };
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, snapshot);
}

const ISOLATED_PROVIDER_CONFIG_DIRS: Readonly<Record<string, {
  readonly envVar: string;
  readonly altEnvVar?: string;
  readonly segments: readonly string[];
}>> = {
  claude: { envVar: 'CLAUDE_CONFIG_DIR', segments: ['.claude'] },
  codex: { envVar: 'CODEX_HOME', segments: ['.codex'] },
  kimi: { envVar: 'KIMI_CODE_HOME', segments: ['.kimi-code'] },
  pi: { envVar: 'PI_CODING_AGENT_DIR', altEnvVar: 'OAR_PI_AGENT_DIR', segments: ['.pi', 'agent'] },
  opencode: { envVar: 'OPENCODE_CONFIG_DIR', segments: ['.config', 'opencode'] },
};

function sanitizeSessionEnv(env: NodeJS.ProcessEnv, capabilities: HarnessCapabilities): void {
  if (capabilities.supportsPersistentSession) stripProxiedSessionLease(env);
  for (const key of Object.keys(env)) {
    if (isAlwaysStrippedHostSecretKey(key) || isAlwaysStrippedNestedEnvKey(key)) {
      delete env[key];
    }
  }
  applyHeadlessPagerEnvInPlace(env);
}

const RESUME_CWD_UNRESUMABLE_REASONS = new Set([
  'not_listed',
  'other_cwd',
  'cwd_unreported',
  'listing_unavailable',
]);

function mapUpstreamError(driverId: string, err: unknown, scrubber: SecretScrubber): Error {
  if (err instanceof ModelConfirmationError || err instanceof UnsupportedOptionError) return err;
  if (err instanceof Error) {
    const rec = err as Error & {
      code?: unknown;
      option?: unknown;
      requested?: unknown;
      reported?: unknown;
      reason?: unknown;
      sessionId?: unknown;
      failure?: unknown;
      status?: unknown;
      credential?: unknown;
    };
    const msg = scrubber.redactText(err.message);
    if (err.name === 'ModelConfirmationError') {
      return new ModelConfirmationError(driverId, msg, {
        requested: typeof rec.requested === 'string' ? rec.requested : '',
        reported: typeof rec.reported === 'string' ? rec.reported : null,
        cause: err,
      });
    }
    if (err.name === 'UnsupportedOptionError') {
      const rawOpt = typeof rec.option === 'string' ? rec.option : 'mcpServers';
      const resumeReason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
      // Upstream OAR ResumeCwdError extends UnsupportedOptionError on `cwd` when a stored
      // session is omitted from `session/list` (`not_listed`) or cannot confirm its cwd.
      // Surface it as an unresumable session error so Runner/execd invalidate the stale ID
      // and recover cleanly to a fresh session instead of wedging on deterministic config refusal.
      if (rawOpt === 'cwd' && RESUME_CWD_UNRESUMABLE_REASONS.has(resumeReason)) {
        const wrapped = new Error(msg, { cause: err }) as Error & {
          code: string;
          reason: string;
          sessionId?: string;
        };
        wrapped.name = 'SessionUnavailableError';
        wrapped.reason = resumeReason;
        wrapped.code = resumeReason === 'not_listed' ? 'session_not_found' : 'session_resume_unavailable';
        if (typeof rec.sessionId === 'string') {
          wrapped.sessionId = rec.sessionId;
        }
        return wrapped;
      }
      const mappedOpt = (
        rawOpt === 'launchArgs'
          ? 'nativePermissions'
          : rawOpt === 'effort' || rawOpt === 'effortFallback'
            ? 'reasoningEffort'
            : rawOpt
      ) as RefusableOption;
      return new UnsupportedOptionError(driverId, mappedOpt, msg, { cause: err });
    }
    if (err.name === 'RuntimeFailureError') {
      const failure =
        typeof rec.failure === 'string' && rec.failure.trim().length > 0 ? rec.failure.trim() : undefined;
      const wrapped = new Error(msg, { cause: err }) as Error & {
        code?: string;
        failure?: string;
        kind?: string;
        httpStatus?: number;
        credential?: string;
      };
      wrapped.name = 'RuntimeFailureError';
      if (failure) {
        wrapped.failure = failure;
        wrapped.kind = failure;
      }
      const rawCode = typeof rec.code === 'string' && rec.code.trim().length > 0 ? rec.code.trim() : failure;
      if (rawCode) wrapped.code = rawCode;
      if (typeof rec.status === 'number' && Number.isInteger(rec.status)) wrapped.httpStatus = rec.status;
      if (typeof rec.credential === 'string') wrapped.credential = rec.credential;
      return wrapped;
    }
    if (isEffortRefusalMessage(msg)) {
      return new UnsupportedOptionError(driverId, 'reasoningEffort', msg, { cause: err });
    }
    if (err.name === 'SessionUnavailableError') {
      const reason = typeof rec.reason === 'string'
        ? rec.reason
        : 'unavailable';
      const wrapped = new Error(msg, { cause: err }) as Error & {
        code: string;
        reason: string;
        sessionId?: string;
      };
      wrapped.name = 'SessionUnavailableError';
      wrapped.reason = reason;
      wrapped.code = reason === 'in_use' ? 'session_in_use' : 'session_unavailable';
      if (typeof rec.sessionId === 'string') {
        wrapped.sessionId = rec.sessionId;
      }
      return wrapped;
    }
    if (err.name === 'SessionNotFoundError') {
      const wrapped = new Error(msg, { cause: err }) as Error & {
        code: string;
        sessionId?: string;
      };
      wrapped.name = 'SessionNotFoundError';
      wrapped.code = 'session_not_found';
      if (typeof rec.sessionId === 'string') {
        wrapped.sessionId = rec.sessionId;
      }
      return wrapped;
    }
    // Preserve structured domain errors (SandboxUnavailableError, WriteScopeViolationError, AbortError, etc.)
    // with their original prototype and `.code` intact.
    if (
      (typeof rec.code === 'string' && rec.code.length > 0) ||
      err.name === 'SandboxUnavailableError' ||
      err.name === 'WriteScopeViolationError'
    ) {
      if (msg !== err.message) {
        try {
          err.message = msg;
        } catch {
          // Read-only message property — keep original error instance intact
        }
      }
      return err;
    }
    const wrapped = new Error(msg, { cause: err });
    wrapped.name = err.name;
    return wrapped;
  }
  return new Error(scrubber.redactText(String(err)));
}

// OAR adds --permission-prompts none for explicit modes. Claude applies allow
// rules first. Keep read-only workers able to inspect context and report back
// without pre-approving arbitrary shell commands or changing explicit plans.
const CLAUDE_REVIEW_COMMANDS = [
  'ctx show', 'ctx search', 'ctx issue list', 'ctx status', 'ctx inbox', 'ctx ps', 'ctx log', 'ctx post',
];
const CLAUDE_WORKSPACE_COMMANDS = ['ctx', 'git add', 'git commit', 'npm test', 'npm run'];

function buildClaudePermissionAndToolOptions(
  options: HarnessOpenOptions,
  effectiveSandboxMode: HarnessOpenOptions['sandboxMode'],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) {
  const isReadOnlyOrPlan = effectiveSandboxMode === 'read_only';
  let extra = [...(options.extraArgs ?? [])];
  const disallowed = new Set(options.disallowedTools);
  const directories = new Set(options.additionalDirectories);
  const explicitTools = extra.some((a) => /^--allowed(?:Tools|-tools)(?:=|$)/.test(a));
  const allowCommands = (commands: readonly string[]) => {
    if (explicitTools) return;
    const shells = platform === 'win32' ? ['Bash', 'PowerShell'] : ['Bash'];
    extra.push('--allowedTools', ...shells.flatMap((shell) =>
      commands.map((cmd) => `${shell}(${cmd} *)`)));
  };
  if (isReadOnlyOrPlan) {
    const clamped = clampClaudeReadOnlyTokens(extra, options.disallowedTools);
    extra = clamped.args;
    if (!clamped.hasPermMode) {
      if (options.interactionMode === 'plan' || options.permissionMode === 'supervised' || explicitTools) {
        extra.push('--permission-mode', 'plan');
      } else {
        extra.push('--permission-mode', 'dontAsk');
        allowCommands(CLAUDE_REVIEW_COMMANDS);
      }
    }
    for (const tool of CLAUDE_RO_DISALLOWED) disallowed.add(tool);
  } else {
    const hasExplicitPermFlag = extra.some((a) => {
      const flag = a.split('=', 1)[0];
      return flag === '--permission-mode' || flag === '--dangerously-skip-permissions';
    });
    if (!hasExplicitPermFlag) {
      if (options.permissionMode === 'supervised') {
        extra.push('--permission-mode', 'default');
      } else if (effectiveSandboxMode === 'workspace_write' || options.permissionMode === 'accept_edits') {
        extra.push('--permission-mode', 'acceptEdits');
        if (effectiveSandboxMode === 'workspace_write') allowCommands(CLAUDE_WORKSPACE_COMMANDS);
      }
    }
    if (effectiveSandboxMode === 'workspace_write') {
      for (const dir of resolveAdditionalWritableDirs({ additionalWritableDirs: options.additionalWritableDirs, env })) {
        directories.add(dir);
      }
    }
  }
  if (isReadOnlyOrPlan || (effectiveSandboxMode === 'workspace_write' && options.permissionMode !== 'supervised')) {
    extra.push(...claudeReadOnlyArgs(options.additionalReadOnlyDirs));
  }
  return { launchArgs: extra, disallowedTools: [...disallowed], additionalDirectories: [...directories] };
}

const ACP_RUNTIME_IDS = new Set([
  'opencode',
  'antigravity',
  'qoder',
  'codebuddy',
  'grok',
  'kimi',
  'devin',
  'minimax-code',
  'bub',
  'vibe',
]);

function collectAbsoluteExistingPaths(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const val of values) {
    if (!val || !path.isAbsolute(val)) continue;
    try {
      fs.lstatSync(val);
      out.push(val);
    } catch {
      // Not an existing path
    }
  }
  return out;
}

function collectIsolatedWritablePaths(
  preparedTmpDir: string | null,
  sanitizedEnv: NodeJS.ProcessEnv,
  seededHome: SeededHomeHandle | null,
): string[] {
  const hostHome = (() => {
    try {
      return fs.realpathSync(os.homedir());
    } catch {
      return path.resolve(os.homedir());
    }
  })();
  const writablePaths: string[] = [];
  const pushSafeWritableDir = (raw: string | null | undefined): void => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    try {
      const real = fs.realpathSync(path.resolve(trimmed));
      if (
        SYSTEM_PROTECTED_ROOTS.has(real) ||
        real === '/private/tmp' ||
        real === '/private/var' ||
        real === hostHome ||
        !fs.statSync(real).isDirectory()
      ) {
        return;
      }
      if (!writablePaths.includes(real)) writablePaths.push(real);
    } catch {
      // Ignore nonexistent dir
    }
  };
  pushSafeWritableDir(preparedTmpDir);
  if (sanitizedEnv.TMPDIR && sanitizedEnv.TMPDIR !== '/tmp' && sanitizedEnv.TMPDIR !== '/private/tmp') {
    pushSafeWritableDir(sanitizedEnv.TMPDIR);
  }
  const candidateHome = seededHome?.homeDir ?? sanitizedEnv.HOME?.trim();
  pushSafeWritableDir(candidateHome);
  return writablePaths;
}

function parseLoopbackProxyPort(env: NodeJS.ProcessEnv): number | undefined {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
        continue;
      }
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return port;
      }
    } catch {
      // Ignore malformed proxy URL
    }
  }
  return undefined;
}

export interface OpenExternalOarSessionParams {
  readonly runtimeId: string;
  readonly driverId: string;
  readonly capabilities: HarnessCapabilities;
  readonly options: HarnessOpenOptions;
  readonly bin?: string;
  readonly baseArgs?: readonly string[];
  readonly version?: string;
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly isolateTmpDir?: boolean;
  readonly cancelGraceMs?: number;
  readonly contextWindow?: number;
  readonly loader?: ExternalOarLoader;
  /** Test seam override for platform when validating standalone read_only sandbox fail-closed behavior. */
  readonly platformOverride?: NodeJS.Platform;
}

/**
 * Opens a session via upstream `@botiverse/oar` wrapped zero-fork in `ProcessEnvelope`,
 * tombstone `SessionOptions.env`, OS read-only sandboxing, and ACP reverse-RPC filtering.
 */
export async function openExternalOarSession(
  params: OpenExternalOarSessionParams,
): Promise<HarnessSessionSpi> {
  const { runtimeId, driverId, capabilities, options } = params;
  const effectivePlatform = params.platformOverride ?? process.platform;

  if (options.signal?.aborted) {
    throw createAbortError();
  }

  // Fail closed on antigravity MCP credentials BEFORE spawning any process or creating temp files.
  if (runtimeId === 'antigravity' && hasMcpCredentials(options.mcpServers)) {
    throw new UnsupportedOptionError(
      driverId,
      'mcpServerCredentials',
      'antigravity persists MCP servers in plaintext SQLite; refusing entries with env or headers',
    );
  }

  const mod = await tryLoadExternalOar(params.loader);
  if (!mod) {
    throw new Error(`[${driverId}] Failed to load upstream @botiverse/oar runtime package`);
  }
  if (options.bundledPi) {
    if (runtimeId !== 'pi' || !options.launchWrapper || !options.env?.OAR_PI_AGENT_DIR) {
      throw new Error('Bundled Pi requires an isolated execd launch');
    }
    params = { ...params, ...bundledPiCommand(options.bundledPi.socketPath) };
  }
  const runtime = options.bundledPi
    ? (mod.createPiRuntime as (opts: Record<string, unknown>) => unknown)({
        execution: 'subprocess', command: process.execPath,
        projectTrusted: false, allowProjectPackageInstall: false,
      }) as ExternalOarRuntime | undefined
    : resolveExternalOarRuntime(mod, runtimeId);
  if (!runtime) {
    throw new Error(`[${driverId}] Upstream @botiverse/oar does not expose runtime "${runtimeId}"`);
  }

  const scrubber = createSecretScrubber(options);
  const cleanups: Array<() => Promise<void>> = [];
  let cleanupsRan = false;
  let cleanupDeferred = false;
  const runCleanups = async (): Promise<void> => {
    if (cleanupsRan) return;
    cleanupsRan = true;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]!().catch(() => {});
    }
  };

  try {
    let seededHome: SeededHomeHandle | null = null;
    if (options.homeIsolation && options.homeIsolation.mode !== 'inherit') {
      seededHome = await prepareSeededHome({ ...options.homeIsolation, baseEnv: {} });
      cleanups.push(() => seededHome!.cleanup());
    }
    if (
      runtimeId === 'antigravity' && !options.agyProfileDir && !seededHome?.agyProfileDir &&
      options.homeIsolation?.mode !== 'inherit' &&
      options.homeIsolation?.applyAgyIsolationConfig !== false
    ) {
      const baseHome = (params.defaultEnv?.HOME ?? process.env.HOME)?.trim() || null;
      const explicitHome = options.env?.HOME?.trim() || null;
      const candidateHome =
        seededHome && seededHome.mode !== 'inherit'
          ? seededHome.homeDir
          : explicitHome && explicitHome !== baseHome
            ? explicitHome
            : null;
      if (candidateHome) {
        await ensureAgyIsolatedHomeConfig(candidateHome, {
          baseEnv: params.defaultEnv ?? process.env,
          bestEffort: true,
        });
      }
    }

    const extraEnv: Record<string, string> = {};
    const copyDefinedEnv = (src?: NodeJS.ProcessEnv): void => {
      if (!src) return;
      for (const [k, v] of Object.entries(src)) {
        if (v !== undefined) extraEnv[k] = v;
      }
    };
    copyDefinedEnv(options.env);
    if (seededHome) {
      copyDefinedEnv(seededHome.env);
      if (seededHome.mode !== 'inherit' && !options.env?.OAR_PI_AGENT_DIR?.trim()) {
        delete extraEnv.OAR_PI_AGENT_DIR;
      }
      const cfg = ISOLATED_PROVIDER_CONFIG_DIRS[runtimeId];
      if (cfg && !extraEnv[cfg.envVar] && (!cfg.altEnvVar || !extraEnv[cfg.altEnvVar])) {
        extraEnv[cfg.envVar] = path.join(seededHome.homeDir, ...cfg.segments);
      }
    }

    const isolatedStripKeys =
      seededHome && seededHome.mode !== 'inherit' && !options.env?.OAR_PI_AGENT_DIR?.trim()
        ? ['OAR_PI_AGENT_DIR']
        : undefined;
    const preparedEnv = await prepareOarChildEnv({
      driverId,
      cwd: options.cwd,
      baseEnv: params.defaultEnv ?? process.env,
      extraEnv,
      ...(isolatedStripKeys ? { stripKeys: isolatedStripKeys } : {}),
      isolateTmpDir: params.isolateTmpDir,
      envHook: options.envHook,
    });
    cleanups.push(() => preparedEnv.cleanup());

    const effectiveSandboxMode = resolveDefaultFullAccessPolicy(options).sandboxMode;
    const sanitizedEnv: NodeJS.ProcessEnv = { ...preparedEnv.env };

    const baseArgs = params.baseArgs ? [...params.baseArgs] : [];
    sanitizeSessionEnv(sanitizedEnv, capabilities);
    if (runtimeId === 'antigravity' && seededHome && options.homeIsolation?.applyAgyIsolationConfig) {
      applyAgyHomeEnv(sanitizedEnv, seededHome.homeDir, options.homeIsolation.agyHostEnv);
    } else if (runtimeId === 'antigravity' && options.agyProfileDir) {
      // Pre-seeded native sessions already have a leased profile. Pin ACP after env hooks too.
      for (const key of Object.keys(sanitizedEnv)) {
        if (key.toUpperCase() === 'GEMINI_HOME') delete sanitizedEnv[key];
      }
      sanitizedEnv.GEMINI_HOME = options.agyProfileDir;
    }
    if (runtimeId === 'codex') {
      const explicitCodexHome = readEnvVar(sanitizedEnv, 'CODEX_HOME', effectivePlatform)?.trim();
      const codexHomeBase =
        readEnvVar(sanitizedEnv, 'HOME', effectivePlatform)?.trim() ||
        (effectivePlatform === 'win32'
          ? readEnvVar(sanitizedEnv, 'USERPROFILE', 'win32')?.trim()
          : undefined);
      const codexHome = explicitCodexHome || (codexHomeBase ? path.join(codexHomeBase, '.codex') : '');
      if (codexHome) ensureProviderConfigDirBestEffort(codexHome);
    }
    const probeOverlay = buildTombstoneEnvOverlay(isolateWorkerInstanceEnv(sanitizedEnv));
    let installation: ExternalOarInstallation;
    let deferredBinLookup = false;
    if (params.bin) {
      const resolvedBin = resolveExternalOarBin(params.bin, {
        env: sanitizedEnv,
        platform: process.platform,
      });
      if (!resolvedBin) {
        const hasPathSeparator =
          params.bin.includes('/') || (process.platform === 'win32' && params.bin.includes('\\'));
        const hasExplicitPathEnv = readEnvVar(sanitizedEnv, 'PATH', process.platform) !== undefined;
        let existingRegularFileForWrapper = false;
        if (hasPathSeparator && options.launchWrapper) {
          if (process.platform === 'win32') {
            existingRegularFileForWrapper = isWindowsExecutableFile(params.bin);
          } else {
            try {
              existingRegularFileForWrapper = fs.statSync(params.bin).isFile();
            } catch {
              existingRegularFileForWrapper = false;
            }
          }
        }
        // When an outer launchWrapper (e.g. execd SandboxProcessSpawner with defaultEnv={}) supplies
        // the execution PATH, defer bare-command resolution until launchWrapper populates sanitizedEnv.
        // Also permit launchWrapper to wrap an existing non-executable script file (e.g. node <script.mjs>).
        if ((!hasPathSeparator && !hasExplicitPathEnv && options.launchWrapper) || existingRegularFileForWrapper) {
          deferredBinLookup = !hasPathSeparator;
        } else {
          throw new Error(`[${driverId}] Runtime "${runtimeId}" is unavailable (not_found)`);
        }
      }
      const inferredVersion =
        params.version ?? (runtimeId === 'opencode' && baseArgs.length > 0 ? '2.3.0' : undefined);
      installation = {
        kind: 'available',
        via: 'executable',
        command: resolvedBin ?? params.bin,
        ...(inferredVersion ? { version: inferredVersion } : {}),
      };
    } else if (runtime.installation) {
      installation = await probeExternalOarInstallation(runtime, runtimeId, sanitizedEnv, probeOverlay, effectivePlatform);
      if (installation.kind !== 'available') {
        throw new Error(
          `[${driverId}] Runtime "${runtimeId}" is unavailable (${installation.kind}${installation.reason ? `: ${installation.reason}` : ''})`,
        );
      }
    } else {
      throw new Error(`[${driverId}] Runtime "${runtimeId}" requires an executable bin or installation probe`);
    }

    const specGraceMs = params.cancelGraceMs ?? DEFAULT_LAUNCHER_SPEC_GRACE_MS;
    const launcherKillGraceMs = specGraceMs + LAUNCHER_KILL_GRACE_MARGIN_MS;
    let finalInstallation: Record<string, unknown> = { ...installation };
    let metaPath: string | null = null;
    let alreadySandboxed = false;
    let bwrapReadOnly: BwrapReadOnlySpec | undefined;
    let seatbeltSandboxExecBin: string | undefined;
    let seatbeltWritablePaths: string[] | undefined;
    let seatbeltOptions: StandaloneReadOnlySeatbeltOptions | undefined;

    const assertVerifiedOarSandbox = (): void => {
      const requiresVerifiedSandbox =
        effectiveSandboxMode === 'workspace_write' ||
        effectiveSandboxMode === 'read_only' ||
        options.requireNativeSandbox === true;
      const mustFailClosedSandbox =
        Boolean(capabilities.refusedOptions.nativeSandbox) || options.requireNativeSandbox === true;
      if (
        requiresVerifiedSandbox &&
        mustFailClosedSandbox &&
        !capabilities.supportsNativeSandbox &&
        !alreadySandboxed
      ) {
        throw new UnsupportedOptionError(
          driverId,
          'nativeSandbox',
          capabilities.refusedOptions.nativeSandbox ??
            `sandboxMode "${effectiveSandboxMode}" requires supportsNativeSandbox=true or a sandboxed launchWrapper`,
        );
      }
    };

    const isReadOnlyOrPlan = effectiveSandboxMode === 'read_only';
    const isSupervised = options.permissionMode === 'supervised';
    let resolvedCodexProbeBin: string | undefined =
      installation.via === 'executable' ? installation.command : undefined;

    if (installation.via === 'executable' && installation.command) {
      // Pair script CLIs (e.g. nvm/fnm claude/codex) with their sibling `node` on PATH to avoid
      // native-module ABI mismatches when an outer desktop sidecar prepends a different Node version.
      replaceEnvInPlace(
        sanitizedEnv,
        withCliRuntimeOnPath(installation.command, sanitizedEnv, { platform: effectivePlatform }),
      );

      let targetBin = installation.command;
      let prefixArgs: readonly string[] = baseArgs;
      let launchCwd = options.cwd;

      if (effectivePlatform === 'win32' && /\.ps1$/i.test(targetBin)) {
        const launch = resolveWindowsDirectLaunch(targetBin, prefixArgs, { platform: effectivePlatform, env: sanitizedEnv });
        targetBin = launch.bin;
        prefixArgs = launch.args;
      }

      if (options.launchWrapper) {
        const wrapped = await options.launchWrapper({
          targetBin,
          targetBaseArgs: prefixArgs,
          cwd: options.cwd,
          env: sanitizedEnv,
        });
        if (wrapped.cleanup) {
          const wCleanup = wrapped.cleanup;
          cleanups.push(async () => {
            await wCleanup();
          });
        }
        targetBin = wrapped.bin;
        prefixArgs = wrapped.prefixArgs;
        if (wrapped.cwd) launchCwd = wrapped.cwd;
        if (wrapped.env) replaceEnvInPlace(sanitizedEnv, wrapped.env);
        alreadySandboxed = wrapped.sandboxed === true;
        if (
          deferredBinLookup &&
          params.bin &&
          readEnvVar(sanitizedEnv, 'PATH', process.platform) !== undefined &&
          (targetBin === params.bin || prefixArgs.includes(params.bin))
        ) {
          const postWrapResolved = resolveExternalOarBin(params.bin, {
            env: sanitizedEnv,
            platform: process.platform,
          });
          if (!postWrapResolved) {
            throw new Error(`[${driverId}] Runtime "${runtimeId}" is unavailable (not_found)`);
          }
          if (targetBin === params.bin) {
            targetBin = postWrapResolved;
          }
          resolvedCodexProbeBin = postWrapResolved;
        }
      }

      if (SANDBOX_WRAPPER_BIN_RE.test(targetBin)) {
        alreadySandboxed = true;
      }

      const hostEnv = params.defaultEnv ?? process.env;
      const leafMode = (hostEnv.LEAF_MODE ?? sanitizedEnv.LEAF_MODE)?.trim().toLowerCase();
      const strict = isExplicitStrictSandboxRequested(hostEnv) || isExplicitStrictSandboxRequested(sanitizedEnv);
      const isLocalDesktopMode = (leafMode === 'local' || leafMode === 'desktop') && !strict;
      // An omitted mode defaults to local for inline execution. Seatbelt auth
      // and network exceptions below still require an explicit desktop mode.
      const localInline = (isLocalDesktopMode || (!leafMode && !strict)) && !options.launchWrapper &&
        !hostEnv.LEAF_SANDBOX_DENY_READ?.trim() && !sanitizedEnv.LEAF_SANDBOX_DENY_READ?.trim();
      const needsHostSandbox = effectiveSandboxMode === 'read_only' && !alreadySandboxed &&
        !(localInline && capabilities.supportsNativeSandbox);
      const probe = !needsHostSandbox ? undefined
        : effectivePlatform === 'linux' ? probeStandaloneBwrap(sanitizedEnv, effectivePlatform)
        : effectivePlatform === 'darwin' ? probeStandaloneSeatbelt(effectivePlatform)
        : { available: false as const, reason: `unsupported platform "${effectivePlatform}" without an explicit launchWrapper` };
      if (probe && !probe.available) {
        // Use CLI tool permissions only where we can actually constrain them. Never
        // label this as an OS sandbox or satisfy a requireNativeSandbox request.
        const canUseCli = localInline && !options.requireNativeSandbox && !capabilities.refusedOptions.nativeSandbox &&
          (runtimeId === 'claude' || runtimeId === 'antigravity' || runtimeId === 'opencode');
        if (!canUseCli) {
          throw createSandboxUnavailableError(`[${driverId}] Strict read_only OS sandbox unavailable: ${probe.reason}`);
        }
      }
      if (probe?.available) {
        const writablePaths = collectIsolatedWritablePaths(preparedEnv.tmpDir, sanitizedEnv, seededHome);
        const hostHomeDir = safeRealpathStrict(path.resolve(os.homedir())) ?? path.resolve(os.homedir());
        const realLaunchCwd = safeRealpathStrict(path.resolve(launchCwd)) ?? path.resolve(launchCwd);
        const hostDenyReadPaths = parseSandboxDenyReadEnv(hostEnv);
        const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
          hostDenyReadPaths,
          realLaunchCwd,
          hostHomeDir,
        );
        const resolveGrantedPath = (raw: string | undefined): string | null => {
          const trimmed = raw?.trim();
          return trimmed && !isExplicitlyDeniedRead(trimmed)
            ? (safeRealpathStrict(path.resolve(trimmed)) ?? path.resolve(trimmed))
            : null;
        };
        const grantedStateDbReal = resolveGrantedPath(sanitizedEnv.LEAF_STATE_DB);
        const grantedTracesDirReal = resolveGrantedPath(sanitizedEnv.LEAF_TRACES_DIR);
        const hostDenyReadMasks = collectHostRuntimeDenyReadMasks({
          hostEnv,
          childEnv: sanitizedEnv,
          hostHomeDir,
          realWorktreeRoot: realLaunchCwd,
          protectAncestorsOf: [realLaunchCwd, ...writablePaths],
          grantedStateDbReal,
          grantedTracesDirReal,
          skipDevShmHomes: effectivePlatform === 'linux',
        });
        const readOnlyPaths = [
          ...new Set([
            ...collectAbsoluteExistingPaths([targetBin, ...prefixArgs]),
            ...(options.additionalReadOnlyDirs ?? []).map((p) => p.trim()).filter(Boolean),
          ]),
        ];

        if ('bwrapBin' in probe) {
          bwrapReadOnly = {
            bwrapBin: probe.bwrapBin,
            cwd: launchCwd,
            writablePaths,
            readOnlyPaths,
            denyReadPaths: hostDenyReadPaths,
            hostDenyReadMasks,
            hostHomeDir,
          };
        } else {
          const loopbackProxyPort = parseLoopbackProxyPort(sanitizedEnv);
          const usesInheritedHostHome = !seededHome || seededHome.mode === 'inherit';
          const localAgy = runtimeId === 'antigravity' && Boolean(options.homeIsolation?.agyLoginDir);
          seatbeltSandboxExecBin = probe.sandboxExecBin;
          seatbeltWritablePaths = writablePaths;
          seatbeltOptions = {
            cwd: launchCwd,
            readOnlyPaths,
            targetBin,
            env: sanitizedEnv,
            hostEnv,
            homeDir: hostHomeDir,
            denyReadPaths: hostDenyReadPaths,
            hostDenyReadMasks,
            ...(loopbackProxyPort !== undefined
              ? {
                  allowNetwork: true,
                  allowedHosts: [`localhost:${loopbackProxyPort}`],
                  egressProxyPort: loopbackProxyPort,
                }
              : { allowNetwork: isLocalDesktopMode }),
            ...(isLocalDesktopMode && (usesInheritedHostHome || localAgy)
              ? {
                  allowLocalCliAuth: true,
                  // File-backed agy logins are already isolated. Keep only macOS Keychain access.
                  localCliRuntimeId: localAgy ? undefined : runtimeId,
                }
              : {}),
          };
        }
        alreadySandboxed = true;
      }

      assertVerifiedOarSandbox();

      let acpFilter: AcpSandboxFilterSpec | undefined;
      if (ACP_RUNTIME_IDS.has(runtimeId) && (alreadySandboxed || isReadOnlyOrPlan || isSupervised)) {
        acpFilter = {
          disableHostTerminal: true,
          cancelPermissions: isReadOnlyOrPlan || isSupervised,
          ...(runtimeId === 'antigravity' && isReadOnlyOrPlan && !alreadySandboxed
            ? { stripAgyPermissionBypass: true } : {}),
        };
      }

      const ctrl = await createLauncherControlDir({
        spec: {
          targetBin,
          prefixArgs,
          cwd: launchCwd,
          graceMs: specGraceMs,
          ...(bwrapReadOnly ? { bwrapReadOnly } : {}),
          ...(acpFilter ? { acpFilter } : {}),
        },
        ...(seatbeltSandboxExecBin
          ? { seatbeltSandboxExecBin, seatbeltWritablePaths, seatbeltOptions }
          : {}),
      });
      cleanups.push(() => ctrl.cleanup());
      metaPath = ctrl.metaPath;
      sanitizedEnv[LEAF_OAR_ENVELOPE_SPEC_ENV] = ctrl.specPath;
      sanitizedEnv[LEAF_OAR_NODE_BIN_ENV] = process.execPath;
      sanitizedEnv[LEAF_OAR_LAUNCHER_PATH_ENV] = ctrl.launcherPath;

      finalInstallation = {
        kind: 'available',
        via: 'executable',
        command: ctrl.shimPath,
        ...(installation.version ? { version: installation.version } : {}),
      };
    } else {
      assertVerifiedOarSandbox();
    }

    if (runtimeId === 'codex') {
      if (isReadOnlyOrPlan) {
        sanitizedEnv.OAR_CODEX_SANDBOX = 'read-only';
      } else if (options.sandboxMode === 'workspace_write') {
        sanitizedEnv.OAR_CODEX_SANDBOX = 'workspace-write';
      } else if (options.sandboxMode === 'full_access') {
        sanitizedEnv.OAR_CODEX_SANDBOX = 'danger-full-access';
      } else if (!sanitizedEnv.OAR_CODEX_SANDBOX?.trim()) {
        // Explicit safe baseline: NEVER fall back to OAR `nativePermissions: 'inherit'`,
        // which causes clean/new CODEX_HOME accounts (without hand-edited config.toml) to drop into
        // `readOnly` + `approvalPolicy="on-request"` (declined by OAR).
        sanitizedEnv.OAR_CODEX_SANDBOX = 'danger-full-access';
      }
    }

    // Execd's launch wrapper can supply both the proxy socket and the first turn's
    // lease. Reapply the session policy after that merge, before OAR inherits it.
    sanitizeSessionEnv(sanitizedEnv, capabilities);
    const envOverlay = buildTombstoneEnvOverlay(isolateWorkerInstanceEnv(sanitizedEnv));
    const normalizedModel = normalizeOarModelName(runtimeId, options.model);
    const normalizedEffort = normalizeOarEffort(runtimeId, options.effort, normalizedModel);
    const effortFallback =
      normalizedEffort !== undefined
        ? options.effortFallback ?? (runtimeId === 'claude' ? 'lower' : undefined)
        : undefined;
    const forkOption =
      options.fork === true
        ? {}
        : options.fork && typeof options.fork === 'object'
          ? options.fork
          : undefined;
    const mcpServers =
      options.mcpServers && options.mcpServers.length > 0
        ? options.mcpServers.map((s) =>
            s.transport === 'stdio'
              ? {
                  name: s.name,
                  command: s.command ?? '',
                  ...(s.args ? { args: [...s.args] } : {}),
                  ...(s.env ? { env: { ...s.env } } : {}),
                }
              : {
                  name: s.name,
                  type: 'http' as const,
                  url: s.url ?? '',
                  ...(s.headers ? { headers: { ...s.headers } } : {}),
                },
          )
        : undefined;

    let launchArgs: readonly string[] | undefined =
      options.extraArgs && options.extraArgs.length > 0 ? [...options.extraArgs] : undefined;
    let disallowedTools = options.disallowedTools;
    let additionalDirectories = options.additionalDirectories;
    if (runtimeId === 'claude') {
      const claudeOpts = buildClaudePermissionAndToolOptions(options, effectiveSandboxMode, sanitizedEnv, effectivePlatform);
      launchArgs = claudeOpts.launchArgs.length > 0 ? claudeOpts.launchArgs : undefined;
      disallowedTools = claudeOpts.disallowedTools;
      additionalDirectories = claudeOpts.additionalDirectories;
    } else if (runtimeId === 'codex') {
      const clampedCodexLaunchArgs = isReadOnlyOrPlan
        ? clampCodexReadOnlyTokens(launchArgs ?? [], { stripSandboxFlags: true }).args
        : (launchArgs ?? []);
      const requestsMultiAgentFlag =
        options.subagents !== undefined ||
        clampedCodexLaunchArgs.some(
          (tok) => tok === '--subagents' || tok === '--no-subagents' || tok.includes('multi_agent_v2'),
        );
      const supportsMultiAgentV2 = requestsMultiAgentFlag
        ? await probeCodexMultiAgentV2Support({
            bin: resolvedCodexProbeBin,
            baseArgs,
            version: installation.version,
            env: sanitizedEnv,
            platform: effectivePlatform,
          })
        : true;
      const normalizedArgs: string[] = [];
      let hasMultiAgentOverride = false;
      for (let i = 0; i < clampedCodexLaunchArgs.length; i += 1) {
        const tok = clampedCodexLaunchArgs[i]!;
        if (tok === '--subagents') {
          if (supportsMultiAgentV2) normalizedArgs.push('--enable', 'multi_agent_v2');
          hasMultiAgentOverride = true;
          continue;
        }
        if (tok === '--no-subagents') {
          if (supportsMultiAgentV2) normalizedArgs.push('--disable', 'multi_agent_v2');
          hasMultiAgentOverride = true;
          continue;
        }
        if (
          !supportsMultiAgentV2 &&
          (tok === '--enable' || tok === '--disable') &&
          clampedCodexLaunchArgs[i + 1] === 'multi_agent_v2'
        ) {
          hasMultiAgentOverride = true;
          i += 1;
          continue;
        }
        if (
          !supportsMultiAgentV2 &&
          (tok === '--enable=multi_agent_v2' || tok === '--disable=multi_agent_v2')
        ) {
          hasMultiAgentOverride = true;
          continue;
        }
        if (tok.includes('multi_agent_v2')) {
          hasMultiAgentOverride = true;
        }
        normalizedArgs.push(tok);
      }
      if (!hasMultiAgentOverride && supportsMultiAgentV2) {
        if (options.subagents === true) {
          normalizedArgs.push('--enable', 'multi_agent_v2');
        } else if (options.subagents === false) {
          normalizedArgs.push('--disable', 'multi_agent_v2');
        }
      }
      const effectiveCodexSandbox = sanitizedEnv.OAR_CODEX_SANDBOX?.trim().toLowerCase();
      const hasLeafCtxSock = Boolean(
        sanitizedEnv.LEAF_CTX_PROXY_SOCK?.trim() || sanitizedEnv.LEAF_KERNEL_SOCK?.trim(),
      );
      const hasWorkspaceNetOverride = normalizedArgs.some((a) =>
        a.includes('sandbox_workspace_write.network_access'),
      );
      if (
        effectiveCodexSandbox === 'workspace-write' &&
        hasLeafCtxSock &&
        !hasWorkspaceNetOverride &&
        sanitizedEnv.LEAF_CODEX_DISABLE_WORKSPACE_NETWORK?.trim() !== '1'
      ) {
        // Codex 0.179.0 workspace-write defaults to network_access=false, whose Linux
        // seccomp BPF rejects connect(AF_UNIX) with EPERM and breaks `ctx post` / `ctx issue say`.
        // Enable workspace_write.network_access when a Leaf ctx socket is wired (no hardcoded
        // host paths; read-only remains strictly fail-closed without network_access).
        normalizedArgs.push('-c', 'sandbox_workspace_write.network_access=true');
      }
      if (
        !isReadOnlyOrPlan &&
        effectiveCodexSandbox === 'workspace-write' &&
        !hasExplicitCodexWritableRootsArg(normalizedArgs)
      ) {
        // Allow linked git worktrees (`git add`/`git commit`) plus validated
        // additionalWritableDirs / issue-scoped LEAF_DELIVERABLES_DIR inside Codex's
        // workspace-write sandbox (read_only / plan strictly never widens writable_roots).
        const writableRoots = resolveCodexWritableRoots({
          cwd: options.cwd,
          additionalWritableDirs: options.additionalWritableDirs,
          env: sanitizedEnv,
        });
        if (writableRoots.length > 0) {
          normalizedArgs.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(writableRoots)}`);
        }
      }
      launchArgs = normalizedArgs.length > 0 ? normalizedArgs : undefined;
    } else if (runtimeId === 'devin') {
      const enforceInProcess = alreadySandboxed || isReadOnlyOrPlan || isSupervised;
      const raw = launchArgs ? [...launchArgs] : [];
      const sepIdx = raw.indexOf('--');
      const optTokens = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
      const tailTokens = sepIdx === -1 ? [] : raw.slice(sepIdx);

      if (enforceInProcess) {
        // Keep Devin local ACP strictly in-process inside Leaf's ProcessEnvelope/sandbox so per-turn
        // env, HOME/XDG isolation, read_only bwrap, and killTree teardown never bypass via a shared daemon.
        const filteredOpts: string[] = [];
        for (let i = 0; i < optTokens.length; i++) {
          const tok = optTokens[i]!;
          if (tok === '--process-model') {
            if (i + 1 < optTokens.length && !optTokens[i + 1]!.startsWith('-')) {
              i += 1;
            }
            continue;
          }
          if (tok.startsWith('--process-model=')) {
            continue;
          }
          filteredOpts.push(tok);
        }
        filteredOpts.push('--process-model', 'in-process');
        launchArgs = [...filteredOpts, ...tailTokens];
      } else {
        const hasProcessModelOrCloud = optTokens.some((a) => {
          const flag = a.split('=', 1)[0];
          return flag === '--process-model' || flag === '--cloud';
        });
        const next = hasProcessModelOrCloud
          ? raw
          : [...optTokens, '--process-model', 'in-process', ...tailTokens];
        launchArgs = next.length > 0 ? next : undefined;
      }
    }

    const sessionOptions: Record<string, unknown> = {
      cwd: options.cwd,
      ...(options.sessionId ? { resume: options.sessionId } : {}),
      ...(forkOption ? { fork: forkOption } : {}),
      ...(normalizedModel ? { model: normalizedModel } : {}),
      ...(normalizedEffort ? { effort: normalizedEffort } : {}),
      ...(effortFallback ? { effortFallback } : {}),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.appendSystemPrompt ? { appendSystemPrompt: options.appendSystemPrompt } : {}),
      ...(disallowedTools && disallowedTools.length > 0 ? { disallowedTools } : {}),
      ...(additionalDirectories?.length ? { additionalDirectories } : {}),
      ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(launchArgs && launchArgs.length > 0 ? { launchArgs } : {}),
      ...(options.endTurnProcessesOnAbort !== undefined || runtimeId === 'codex'
        ? { endTurnProcessesOnAbort: options.endTurnProcessesOnAbort ?? true }
        : {}),
      env: envOverlay,
    };

    // Re-check AbortSignal right before spawning the child via upstream OAR.
    if (options.signal?.aborted) {
      throw createAbortError();
    }

    const startPromise = Promise.resolve().then(() => runtime.session(finalInstallation, sessionOptions));
    let startSettled = false;
    void startPromise.then(() => { startSettled = true; }, () => { startSettled = true; });
    let oarSession: ExternalOarSession;
    if (options.signal) {
      const sig = options.signal;
      oarSession = await new Promise<ExternalOarSession>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          cleanupDeferred = true;
          const abortErr = createAbortError();
          const killTask = watchAndTerminateInFlightLauncher(metaPath, () => startSettled, launcherKillGraceMs);
          void startPromise
            .then(
              async (sess) => { try { await sess.dispose(); } catch { /* Best-effort late dispose */ } },
              () => { /* Swallow late rejection after abort so Node never emits unhandledRejection */ },
            )
            .finally(async () => {
              startSettled = true;
              await killTask.catch(() => {});
              await terminateInFlightLauncherFromMeta(metaPath, 150, launcherKillGraceMs).catch(() => {});
              await runCleanups();
            });
          reject(abortErr);
        };
        if (sig.aborted) {
          onAbort();
          return;
        }
        sig.addEventListener('abort', onAbort, { once: true });
        startPromise.then(
          (sess) => {
            sig.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            resolve(sess);
          },
          (err) => {
            sig.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            reject(err);
          },
        );
      });
    } else {
      oarSession = await startPromise;
    }

    const readMeta = metaPath ? () => readLauncherMetaSync(metaPath!) : undefined;

    return adaptExternalOarSession(driverId, capabilities, oarSession, {
      resumed: Boolean(options.sessionId && !options.fork),
      onDispose: runCleanups,
      onDisposeTimeout: () => terminateInFlightLauncherFromMeta(metaPath, 0, launcherKillGraceMs),
      scrubber,
      disposeTimeoutMs: params.cancelGraceMs
        ? Math.max(launcherKillGraceMs + 250, params.cancelGraceMs * 2)
        : undefined,
      readMeta,
      trackCodexProcesses: runtimeId === 'codex' && options.endTurnProcessesOnAbort !== false,
      onChildSpawn: options.onChildSpawn,
      ...(params.contextWindow !== undefined ? { fallbackContextWindow: params.contextWindow } : {}),
    });
  } catch (err) {
    if (!cleanupDeferred) {
      await runCleanups();
    }
    throw mapUpstreamError(driverId, err, scrubber);
  }
}
