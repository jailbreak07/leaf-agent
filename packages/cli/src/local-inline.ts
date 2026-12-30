// Zero-config single-process inline runtime for `--mode local` (`npx leaf-agent` / `leaf up`):
// - Runs KernelServer + GatewayServer (via InProcessKernelBridge) + 0..1 inline Runner loop in one Node 24 process.
// - Still binds the OS-appropriate IPC endpoint (POSIX UDS / Windows Named Pipe) so `ctx` CLI and
//   the inline Runner (reusing normal connection-bound turn lease & disconnect handling) connect identically.
// - Auto-bootstraps a default local `root` actor on a fresh DB and probes available local CLI harnesses.

import { channel } from 'node:diagnostics_channel';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { errorMessage } from './cli-output.ts';
import {
  startGateway,
  warmCliCatalogs as warmGatewayCliCatalogs,
  type GatewayCliModelsProber,
  type GatewayServer,
  type GatewaySlotReauthenticatedHook,
  type GatewayUpdateDrainHook,
} from '../../gateway/src/index.ts';
import {
  resolveDefaultRootWorkDir,
  startKernel,
  type KernelRequest,
  type RunningKernel,
} from '../../kernel/src/index.ts';
import {
  DEFAULT_CLI_AUTH_CACHE_TTL_MS,
  ensureWindowsPathextWithPs1,
  hydrateProcessEnvIfNeeded,
  resolveHomeDir,
  resolvePlatformScanEnv,
} from '../../node/src/index.ts';
import {
  applyGlobalFetchProxyFromEnv,
  isWindowsNamedPipe,
  provisionInstanceHmacSecrets,
  readProcessIdentity,
  readProxyEnvConfig,
  resolveDesktopRuntimeRoot,
  readEnvVar,
  resolveLeafRuntimeRoot,
  shouldRunnerOwnWorktreeGc,
  syncProxyEnvToTarget,
  redactSecrets,
  RotatingLog,
  type ApplyGlobalFetchProxyResult,
  type DiscoveredHarness,
} from '../../platform/src/index.ts';
import type { WorktreeGcCoordinatorHandle, WorktreeGcCoordinatorOptions } from '../../runner/src/index.ts';
import {
  DEFAULT_SOON_WAKEUP_MS,
  hasTableColumn,
  inboxDeliveryReadySql,
  soonInboxReadySql,
} from '../../store/src/index.ts';
import type { InlineProbeResult } from './local-inline-probe.ts';
import { buildKernelReadyInfo, buildLeafStackEnv, ensureLeafDataPermissions, resolveStackKernelAuthToken, type LeafUpConfig } from './config.ts';
import { InProcessKernelBridge } from './in-process-bridge.ts';
import {
  createStartupAbortedError,
  removeLocalInlineRuntimeState,
  withLocalRuntimeStartup,
  writeLocalInlineRuntimeState,
} from './local-runtime-state.ts';
import type { RunningRunnerLoop } from './runner-daemon.ts';
import type { ReadyInfo, RunningLeafStack, StackExitInfo } from './supervisor.ts';

type InlineWorktreeGcHandle = WorktreeGcCoordinatorHandle & { activate(): void };

// Mount the handle immediately, but only load the runner's GC coordinator when
// an inline runner activates periodic GC or when runOnce() is called explicitly.
function mountInlineWorktreeGc(
  options: WorktreeGcCoordinatorOptions,
  onError: (err: unknown) => void,
): InlineWorktreeGcHandle {
  let stopped = false;
  let coordinator: WorktreeGcCoordinatorHandle | undefined;
  let loading: Promise<void> | null = null;
  const ensureLoaded = (): Promise<void> => {
    if (stopped || coordinator) return Promise.resolve();
    if (!loading) {
      loading = import('../../runner/src/index.ts').then(({ startWorktreeGcCoordinator }) => {
        if (!stopped) coordinator = startWorktreeGcCoordinator(options);
      });
    }
    return loading;
  };
  return {
    activate() {
      if (stopped || coordinator || loading) return;
      void ensureLoaded().catch(onError);
    },
    async runOnce(override) {
      if (stopped) return { ran: false, skippedReason: 'stopped' };
      await ensureLoaded();
      return coordinator ? coordinator.runOnce(override) : { ran: false, skippedReason: 'stopped' };
    },
    async whenIdle() {
      if (loading) await loading;
      await coordinator?.whenIdle();
    },
    stop() {
      stopped = true;
      coordinator?.stop();
    },
  };
}

type InlineDesktopHoldReason = 'panic_stop' | 'node_paused';

function isDesktopExecutionGateReason(reason: string | undefined): boolean {
  return reason === 'panic_stop' || reason === 'node_paused' || reason === 'node_resumed'
    || reason === 'desktop_execution_gate';
}

function readInlineSettings(settingsPath: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, ''));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

function readInlineJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function inlineNonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function hasConfiguredProviderKeysFile(providerKeysPath: string, env: NodeJS.ProcessEnv): boolean {
  const doc = readInlineJsonObject(providerKeysPath);
  if (!doc) return false;
  const providersNode =
    doc.providers && typeof doc.providers === 'object' && !Array.isArray(doc.providers)
      ? (doc.providers as Record<string, unknown>)
      : doc;
  const inspectEntry = (entry: unknown): boolean => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const rec = entry as Record<string, unknown>;
    if (inlineNonEmpty(rec.apiKey)) return true;
    const keyEnv = inlineNonEmpty(rec.apiKeyEnv);
    if (keyEnv && inlineNonEmpty(env[keyEnv])) return true;
    if (Array.isArray(rec.keys)) {
      return rec.keys.some((item) => inspectEntry(item));
    }
    return false;
  };
  for (const value of Object.values(providersNode)) {
    if (inspectEntry(value)) return true;
  }
  return false;
}

function hasConfiguredExecutionBackend(opts: {
  settingsPath: string;
  dataDir: string;
  gatewayConfig: GatewayServer['config'];
  env: NodeJS.ProcessEnv;
  explicitMockMode: boolean;
  mode: LeafUpConfig['mode'];
}): boolean {
  if (opts.explicitMockMode) return true;
  const managed = inlineNonEmpty(opts.env.LEAF_MANAGED_RUNTIME)?.toLowerCase();
  if (managed === '1' || managed === 'true') return true;
  if (opts.gatewayConfig.availableModels.length > 0 || Boolean(opts.gatewayConfig.defaultModel?.trim())) {
    return true;
  }
  const settings = readInlineSettings(opts.settingsPath);
  if (settings?.onboardingCompleted === true) return true;
  const rootRuntime = (
    inlineNonEmpty(settings?.rootRuntime) ?? inlineNonEmpty(settings?.['runtime.root'])
  )?.toLowerCase();
  if (rootRuntime && rootRuntime !== 'api') return true;
  if (
    inlineNonEmpty(settings?.['model.root']) ||
    inlineNonEmpty(settings?.defaultModel) ||
    inlineNonEmpty(settings?.providerBaseUrl)
  ) {
    return true;
  }
  const policyPath = inlineNonEmpty(opts.env.LEAF_POLICY_PATH) ?? path.join(opts.dataDir, 'policy.json');
  const policy = readInlineJsonObject(policyPath);
  if (inlineNonEmpty(policy?.defaultModel)) return true;
  const providerKeysPath = opts.gatewayConfig.providerKeysPath ?? path.join(opts.dataDir, 'provider-keys.json');
  if (hasConfiguredProviderKeysFile(providerKeysPath, opts.env)) return true;
  const explicitEnvProvider = Boolean(
    opts.mode === 'server' ||
      inlineNonEmpty(opts.env.LEAF_ACTIVE_PROVIDER) ||
      inlineNonEmpty(opts.env.LEAF_DEFAULT_PROVIDER) ||
      inlineNonEmpty(opts.env.LEAF_PROVIDER),
  );
  if (
    explicitEnvProvider &&
    ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY']
      .some((key) => Boolean(inlineNonEmpty(opts.env[key])))
  ) {
    return true;
  }
  return false;
}

function readDesktopHoldReason(
  settingsPath: string,
  previous?: InlineDesktopHoldReason,
): InlineDesktopHoldReason | undefined {
  const settings = readInlineSettings(settingsPath);
  if (settings === null) return previous;
  if (settings['desktop.panicEngaged'] === true) return 'panic_stop';
  if (settings['desktop.paused'] === true) return 'node_paused';
  return undefined;
}

export function isAddrInUse(
  err: unknown,
  port?: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!err || typeof err !== 'object' || !('code' in err)) return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'EADDRINUSE') return true;
  // On Windows, Hyper-V / WinNAT excluded port ranges or non-exclusive binds fail with EACCES
  // on non-privileged ports (>= 1024); treat it as port-in-use so port probing advances.
  if (
    code === 'EACCES' &&
    platform === 'win32' &&
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1024
  ) {
    return true;
  }
  return false;
}

const PREFERRED_AUTO_PORT_START = 17820;
const PREFERRED_AUTO_PORT_END = 17829;

export async function startGatewayWithPortProbe(opts: {
  config: LeafUpConfig;
  bridge: InProcessKernelBridge;
  explicitPort: boolean;
  env: NodeJS.ProcessEnv;
  environmentReady: Promise<void>;
  probeCliModels?: GatewayCliModelsProber;
  onSlotReauthenticated?: GatewaySlotReauthenticatedHook;
  onUpdateDrainChange?: GatewayUpdateDrainHook;
  platform?: NodeJS.Platform;
  startGatewayImpl?: typeof startGateway;
}): Promise<GatewayServer> {
  const { config, bridge, explicitPort, env } = opts;
  const platform = opts.platform ?? process.platform;
  const startGatewayFn = opts.startGatewayImpl ?? startGateway;
  const basePort = config.gatewayPort;
  const autoFallbackAllowed = !explicitPort || env.LEAF_GATEWAY_PORT_AUTO === '1';

  const candidatePorts: number[] = [];
  if (!autoFallbackAllowed || basePort === 0) {
    candidatePorts.push(basePort);
  } else {
    candidatePorts.push(basePort);
    if (basePort >= PREFERRED_AUTO_PORT_START && basePort <= PREFERRED_AUTO_PORT_END) {
      for (let p = PREFERRED_AUTO_PORT_START; p <= PREFERRED_AUTO_PORT_END; p += 1) {
        if (!candidatePorts.includes(p)) candidatePorts.push(p);
      }
      candidatePorts.push(0);
    } else {
      for (let offset = 1; offset < 11; offset += 1) {
        if (basePort + offset <= 65535) {
          candidatePorts.push(basePort + offset);
        }
      }
      candidatePorts.push(0);
    }
  }

  let lastErr: unknown;
  for (let i = 0; i < candidatePorts.length; i += 1) {
    const port = candidatePorts[i]!;
    try {
      return await startGatewayFn({
        host: config.gatewayHost,
        port,
        stateDbPath: config.stateDbPath,
        tracesDir: config.tracesDir,
        socketPath: config.socketPath,
        buildId: config.buildId,
        bridge,
        env,
        cliEnvironmentReady: opts.environmentReady,
        warmCliCatalogs: { initialDelayMs: null, refreshIntervalMs: DEFAULT_CLI_AUTH_CACHE_TTL_MS },
        ...(opts.probeCliModels ? { probeCliModels: opts.probeCliModels } : {}),
        ...(opts.onSlotReauthenticated ? { onSlotReauthenticated: opts.onSlotReauthenticated } : {}),
        ...(opts.onUpdateDrainChange ? { onUpdateDrainChange: opts.onUpdateDrainChange } : {}),
      });
    } catch (err) {
      lastErr = err;
      if (!isAddrInUse(err, port, platform) || i + 1 >= candidatePorts.length) {
        throw err;
      }
    }
  }
  throw lastErr;
}

function resolveLocalInlineRuntimeBinDir(
  opts: { moduleUrl?: string; argv1?: string } = {},
): string | null {
  const candidates: string[] = [];
  const addCandidate = (dir: string | null | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  try {
    const metaUrl = opts.moduleUrl ?? import.meta.url;
    const modulePath = fileURLToPath(metaUrl);
    addCandidate(path.resolve(path.dirname(modulePath), '../bin'));
    const root = resolveLeafRuntimeRoot(metaUrl, '../../..');
    addCandidate(path.join(root, 'packages', 'cli', 'bin'));
    addCandidate(path.join(root, 'bin'));
  } catch {
    // Ignore non-file module URLs
  }
  const entryArg = opts.argv1 ?? process.argv[1];
  if (entryArg?.trim()) {
    const entryDir = path.dirname(path.resolve(entryArg.trim()));
    if (path.basename(entryDir) === 'bin') addCandidate(entryDir);
    addCandidate(path.resolve(entryDir, '../bin'));
  }

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'ctx')) ||
      fs.existsSync(path.join(dir, 'ctx.cmd')) ||
      fs.existsSync(path.join(dir, 'ctx.mjs'))
    ) {
      return dir;
    }
  }
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // skip nonexistent candidate
    }
  }
  return null;
}

export function buildEnrichedLocalInlinePath(
  baseEnv: NodeJS.ProcessEnv,
  opts: {
    runtimeBinDir?: string | null;
    nodeExecPath?: string;
    platform?: NodeJS.Platform;
    homeDir?: string;
    includeSystemDirs?: boolean;
  } = {},
): string {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const homeDir = resolveHomeDir({ env: baseEnv, platform, homeDir: opts.homeDir });
  const runtimeDirs: string[] = [];
  if (opts.runtimeBinDir?.trim()) runtimeDirs.push(opts.runtimeBinDir.trim());
  const nodeExec = (opts.nodeExecPath ?? process.execPath).trim();
  const nodeDir = nodeExec ? (isWin ? path.win32 : path.posix).dirname(nodeExec) : '';
  const nodeSource = readEnvVar(baseEnv, 'LEAF_NODE_SOURCE', platform)?.trim().toLowerCase();
  const normalizedExec = nodeExec.replace(/\\/g, '/').toLowerCase();
  const isBundledNode =
    nodeSource === 'bundled' || normalizedExec.includes('/resources/runtime/node/');
  if (nodeDir && nodeDir !== '.' && !isBundledNode) {
    runtimeDirs.push(nodeDir);
  }
  // Keep standard install locations even before onboarding creates them.
  const enrichedPath =
    resolvePlatformScanEnv(baseEnv, homeDir, platform, {
      runtimeDirs,
      includeSystemDirs: opts.includeSystemDirs,
    }).PATH ?? '';
  if (!nodeDir || nodeDir === '.' || !isBundledNode) {
    return enrichedPath;
  }
  // Append Leaf's bundled Node 24 at the end of PATH as a fallback so user
  // nvm/fnm/Homebrew/volta/mise CLIs keep their own `#!/usr/bin/env node` ABI pairing.
  const sep = isWin ? ';' : ':';
  const normalizeEntry = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/';
  const bundledKey = normalizeEntry(nodeDir);
  const parts = enrichedPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter((entry) => entry && normalizeEntry(entry) !== bundledKey);
  parts.push(nodeDir);
  return parts.join(sep);
}

const SKIPPED_BUNDLED_SKILL_META = new Set(['.DS_Store', 'Thumbs.db']);

function normalizePathForMatch(rawPath: string, platform: NodeJS.Platform): string {
  const isWin = platform === 'win32';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const real = (() => {
    try {
      return fs.realpathSync(trimmed);
    } catch {
      return isWin ? path.win32.resolve(trimmed) : path.resolve(trimmed);
    }
  })();
  return isWin
    ? real.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase()
    : real.replace(/\/+$/, '') || '/';
}

export function syncBundledSkillsToDataDir(
  srcSkillsDir: string,
  dstSkillsDir: string,
  buildIdentity: { buildId?: string; desktopBuildSha?: string } = {},
): string | null {
  try {
    if (!fs.existsSync(srcSkillsDir) || !fs.statSync(srcSkillsDir).isDirectory()) return null;
    fs.mkdirSync(dstSkillsDir, { recursive: true, mode: 0o755 });
    const stampPath = path.join(dstSkillsDir, '.leaf-skills-stamp');
    const sourceStat = fs.statSync(srcSkillsDir);
    const sourceEntries = fs.readdirSync(srcSkillsDir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && !SKIPPED_BUNDLED_SKILL_META.has(entry.name))
      .map((entry) => entry.name)
      .sort();
    const skillStats: Array<{ path: string; mtimeMs: number; size: number }> = [];
    const collectSkillStats = (dir: string, relative = ''): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || SKIPPED_BUNDLED_SKILL_META.has(entry.name)) continue;
        const sourcePath = path.join(dir, entry.name);
        const childRelative = relative ? path.join(relative, entry.name) : entry.name;
        if (entry.isDirectory()) collectSkillStats(sourcePath, childRelative);
        else if (entry.isFile() && entry.name === 'SKILL.md') {
          try {
            const stat = fs.statSync(sourcePath);
            skillStats.push({ path: childRelative, mtimeMs: stat.mtimeMs, size: stat.size });
          } catch { /* file disappeared during a best-effort stamp scan */ }
        }
      }
    };
    collectSkillStats(srcSkillsDir);
    skillStats.sort((a, b) => a.path.localeCompare(b.path));
    const stamp = JSON.stringify({
      source: normalizePathForMatch(srcSkillsDir, process.platform),
      mtimeMs: sourceStat.mtimeMs,
      size: sourceStat.size,
      entries: sourceEntries,
      buildId: buildIdentity.buildId ?? '',
      desktopBuildSha: buildIdentity.desktopBuildSha ?? '',
      skillStats,
    });
    // Packaged skills are immutable between desktop builds.  Persisting the source identity lets
    // warm boots avoid recursively reading every skill and comparing every destination buffer.
    try {
      const currentEntries = fs.readdirSync(dstSkillsDir, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith('.') && !SKIPPED_BUNDLED_SKILL_META.has(entry.name))
        .map((entry) => entry.name)
        .sort();
      const previous = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { entries?: unknown };
      if (
        fs.readFileSync(stampPath, 'utf8') === stamp &&
        JSON.stringify(previous.entries) === JSON.stringify(currentEntries)
      ) {
        return dstSkillsDir;
      }
    } catch { /* first boot or an interrupted sync */ }
    let syncedSkillCount = 0;
    const syncTree = (fromDir: string, toDir: string, depth: number, topSkillName: string): void => {
      fs.mkdirSync(toDir, { recursive: true, mode: 0o755 });
      const keep = new Set<string>();
      for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
        const name = entry.name;
        if (
          entry.isSymbolicLink() ||
          SKIPPED_BUNDLED_SKILL_META.has(name) ||
          name.startsWith('._') ||
          name.startsWith('.leaf-skill-sync-')
        ) {
          continue;
        }
        if (depth === 0 && name.startsWith('.')) continue;
        if (depth === 1 && topSkillName === 'discovery' && name === 'examples.md') continue;
        const srcPath = path.join(fromDir, name);
        const dstPath = path.join(toDir, name);
        if (entry.isDirectory()) {
          keep.add(name);
          syncTree(srcPath, dstPath, depth + 1, depth === 0 ? name : topSkillName);
        } else if (entry.isFile()) {
          keep.add(name);
          const srcBuf = fs.readFileSync(srcPath);
          let unchanged = false;
          try {
            const dstStat = fs.lstatSync(dstPath);
            if (dstStat.isFile() && !dstStat.isSymbolicLink() && dstStat.size === srcBuf.length) {
              unchanged = Buffer.compare(fs.readFileSync(dstPath), srcBuf) === 0;
            }
          } catch { /* missing */ }
          if (!unchanged) {
            try { fs.chmodSync(dstPath, 0o644); } catch { /* ignore */ }
            const tmpPath = path.join(toDir, `.leaf-skill-sync-${process.pid}-${name}.tmp`);
            try {
              fs.writeFileSync(tmpPath, srcBuf, { mode: 0o644 });
              fs.renameSync(tmpPath, dstPath);
            } catch {
              try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
              fs.writeFileSync(dstPath, srcBuf, { mode: 0o644 });
            }
          }
          if (depth === 1 && name === 'SKILL.md' && srcBuf.length > 0) syncedSkillCount += 1;
        }
      }
      for (const existing of fs.readdirSync(toDir, { withFileTypes: true })) {
        if (!keep.has(existing.name)) {
          const stalePath = path.join(toDir, existing.name);
          try { fs.chmodSync(stalePath, 0o755); } catch { /* ignore */ }
          fs.rmSync(stalePath, { recursive: true, force: true });
        }
      }
    };
    syncTree(srcSkillsDir, dstSkillsDir, 0, '');
    if (syncedSkillCount > 0) {
      try {
        fs.writeFileSync(stampPath, stamp, { mode: 0o600 });
      } catch { /* best effort */ }
    }
    return syncedSkillCount > 0 ? dstSkillsDir : null;
  } catch {
    return null;
  }
}

function resolveDesktopBundledSourceSkillsDir(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  desktopRuntimeRoot?: string | null,
): string | null {
  const pathApi = platform === 'win32' ? path.win32 : path;
  const root = desktopRuntimeRoot !== undefined ? desktopRuntimeRoot : resolveDesktopRuntimeRoot();
  if (root) return pathApi.join(root, 'skills');
  const buildSha = readEnvVar(baseEnv, 'LEAF_DESKTOP_BUILD_SHA', platform)?.trim();
  const consoleDist = readEnvVar(baseEnv, 'LEAF_CONSOLE_DIST_DIR', platform)?.trim();
  if (buildSha && consoleDist) {
    return pathApi.resolve(consoleDist, '../../..', 'skills');
  }
  return null;
}

export function materializeDesktopBundledSkillsDir(
  dataDir: string,
  baseEnv: NodeJS.ProcessEnv,
  opts: { desktopRuntimeRoot?: string | null; platform?: NodeJS.Platform } = {},
): { materializedSkillsDir: string | null; bundledSourceSkillsDir: string | null } {
  const platform = opts.platform ?? process.platform;
  const bundledSourceSkillsDir = resolveDesktopBundledSourceSkillsDir(baseEnv, platform, opts.desktopRuntimeRoot);
  if (!bundledSourceSkillsDir) return { materializedSkillsDir: null, bundledSourceSkillsDir: null };
  const rawSkills = readEnvVar(baseEnv, 'LEAF_SKILLS_DIR', platform)?.trim();
  if (
    rawSkills &&
    normalizePathForMatch(rawSkills, platform) !== normalizePathForMatch(bundledSourceSkillsDir, platform)
  ) {
    return { materializedSkillsDir: null, bundledSourceSkillsDir };
  }
  const dst = (platform === 'win32' ? path.win32 : path).join(dataDir, 'bundled-skills');
  return {
    materializedSkillsDir: syncBundledSkillsToDataDir(bundledSourceSkillsDir, dst, {
      buildId: readEnvVar(baseEnv, 'LEAF_BUILD_ID', platform),
      desktopBuildSha: readEnvVar(baseEnv, 'LEAF_DESKTOP_BUILD_SHA', platform),
    }),
    bundledSourceSkillsDir,
  };
}

export function buildLocalInlineEnv(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  opts: {
    runtimeBinDir?: string | null;
    nodeExecPath?: string;
    platform?: NodeJS.Platform;
    materializedSkillsDir?: string | null;
    bundledSourceSkillsDir?: string | null;
  } = {},
): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const runtimeBinDir =
    opts.runtimeBinDir !== undefined ? opts.runtimeBinDir : resolveLocalInlineRuntimeBinDir();
  const nodeExecPath = opts.nodeExecPath ?? process.execPath;
  const stackEnv = buildLeafStackEnv(config, baseEnv, { platform });
  // The packaged CLI can also be launched directly with --data-dir. Put
  // its own ctx ahead of older installations, including after shell hydration.
  const bundle = config.explicitDataDir ? resolveDesktopRuntimeRoot() : null;
  const isolated = stackEnv.LEAF_ISOLATED_INSTANCE === '1' || Boolean(bundle);
  const ctxDir = bundle ? path.join(bundle, 'bin') : runtimeBinDir;
  const pathEnv = { ...baseEnv };
  if (isolated && ctxDir) {
    pathEnv.PATH = [ctxDir, readEnvVar(baseEnv, 'PATH', platform)].filter(Boolean).join(isWin ? ';' : ':');
  }
  const rawSkills = readEnvVar(baseEnv, 'LEAF_SKILLS_DIR', platform)?.trim();
  const useMaterializedSkills =
    Boolean(opts.materializedSkillsDir) &&
    (!rawSkills ||
      (Boolean(opts.bundledSourceSkillsDir) &&
        normalizePathForMatch(rawSkills, platform) ===
          normalizePathForMatch(opts.bundledSourceSkillsDir!, platform)));
  const cleanedStackEnv: NodeJS.ProcessEnv = isWin
    ? Object.fromEntries(
        Object.entries(stackEnv).filter(
          ([k]) =>
            !/^(path|pathext|leaf_node_bin|leaf_runner_auto_dispatch)$/i.test(k) &&
            (!useMaterializedSkills || !/^leaf_skills_dir$/i.test(k)),
        ),
      )
    : stackEnv;
  const builtEnv: NodeJS.ProcessEnv = {
    ...cleanedStackEnv,
    LEAF_PROCESS_MODEL: config.processModel,
    ...(useMaterializedSkills ? { LEAF_SKILLS_DIR: opts.materializedSkillsDir! } : {}),
    ...(isolated
      ? { LEAF_ISOLATED_INSTANCE: '1', LEAF_WORKSPACE_DIR: path.join(config.dataDir, 'workspace') }
      : {}),
    // Versioned install directories (nvm, desktop bundles) can appear after startup.
    get PATH() {
      return buildEnrichedLocalInlinePath(pathEnv, { runtimeBinDir, nodeExecPath, platform });
    },
    ...(isWin
      ? { PATHEXT: ensureWindowsPathextWithPs1(readEnvVar(baseEnv, 'PATHEXT', 'win32')) }
      : {}),
    LEAF_NODE_BIN: readEnvVar(baseEnv, 'LEAF_NODE_BIN', platform)?.trim() || nodeExecPath,
    LEAF_RUNNER_AUTO_DISPATCH:
      readEnvVar(baseEnv, 'LEAF_RUNNER_AUTO_DISPATCH', platform) ?? '1',
  };
  const proxyConfig = readProxyEnvConfig(builtEnv, platform);
  if (proxyConfig.hasProxy) {
    syncProxyEnvToTarget(builtEnv, proxyConfig, platform);
  }
  return builtEnv;
}

export interface LocalInlineReadyInfo extends ReadyInfo {
  readonly processModel: 'inline';
  readonly bootMs: number;
  readonly configured: boolean;
  readonly runnerPending: boolean;
  readonly discoveryStatus: 'pending' | 'complete' | 'failed';
  readonly harnesses: readonly DiscoveredHarness[];
  readonly consoleDistAvailable: boolean;
  readonly worktreeGcMounted: boolean;
  readonly warnings: readonly string[];
}

export { resolveDefaultRootWorkDir };

function probeCapabilities(env: NodeJS.ProcessEnv, checkPi: boolean, signal: AbortSignal): Promise<InlineProbeResult> {
  return new Promise((resolve, reject) => {
    const extension = new URL(import.meta.url).pathname.endsWith('.ts') ? '.ts' : '.js';
    const siblingUrl = new URL(`./local-inline-probe${extension}`, import.meta.url);
    let workerUrl = siblingUrl;
    if (!fs.existsSync(fileURLToPath(siblingUrl))) {
      const runtimeRoot = resolveLeafRuntimeRoot(import.meta.url, '../../..', env);
      const codeSubdir = extension === '.ts' ? 'src' : 'dist';
      const fallbackPath = path.join(runtimeRoot, 'packages', 'cli', codeSubdir, `local-inline-probe${extension}`);
      if (fs.existsSync(fallbackPath)) workerUrl = pathToFileURL(fallbackPath);
    }
    const worker = new Worker(workerUrl, {
      workerData: { env: { PATH: env.PATH, PATHEXT: env.PATHEXT, LEAF_PI_AI_PATH: env.LEAF_PI_AI_PATH }, checkPi },
      execArgv: [],
    });
    const stop = () => { void worker.terminate(); };
    signal.addEventListener('abort', stop, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', stop);
      reject(new Error('CLI probe exited without reporting capabilities'));
    });
  });
}

export const DEFAULT_INLINE_DISCOVERY_DELAY_MS = 400;

async function waitAbortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (!(ms > 0)) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    return !signal.aborted;
  }
  try {
    await delay(ms, undefined, { ref: false, signal });
    return !signal.aborted;
  } catch {
    return false;
  }
}

// Reuse onboarding's sanitized, token-free probe and single-flight cache after leaf.ready.
async function warmCliCatalogs(
  harnesses: readonly DiscoveredHarness[],
  settingsPath: string,
  env: NodeJS.ProcessEnv,
  probeCliModels?: GatewayCliModelsProber,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || env.LEAF_SKIP_CLI_AUTH_PROBE?.trim() === '1') return;
  const settings = readInlineSettings(settingsPath);
  if (!settings) return;
  await warmGatewayCliCatalogs({ harnesses, settings, env, probeCliModels, signal });
}

export type InlineStartupHooks = {
  probeCliModels?: GatewayCliModelsProber;
  bootStartMs?: number;
  hydrate?: typeof hydrateProcessEnvIfNeeded;
  probe?: typeof probeCapabilities;
  applyFetchProxy?: typeof applyGlobalFetchProxyFromEnv;
  discoveryDelayMs?: number;
  signal?: AbortSignal;
};
type InlineStack = RunningLeafStack & { ready: LocalInlineReadyInfo; discoveryDone: Promise<void> };

export async function startLocalInlineStack(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  explicitPort: boolean,
  hooks: InlineStartupHooks = {},
): Promise<InlineStack> {
  const startup = Promise.withResolvers<void>();
  const start = (shutdownToken?: string) => bootStack(config, baseEnv, explicitPort, hooks, startup.promise, shutdownToken);
  const stack = await withLocalRuntimeStartup(
    config.dataDir,
    baseEnv,
    start,
    hooks.signal ? { signal: hooks.signal } : undefined,
  );
  // Wait for asynchronous lock cleanup too, so the caller can publish leaf.ready first.
  setImmediate(startup.resolve);
  return stack;
}

async function bootStack(
  config: LeafUpConfig,
  baseEnv: NodeJS.ProcessEnv,
  explicitPort: boolean,
  hooks: InlineStartupHooks,
  startup: Promise<void>,
  shutdownToken?: string,
): Promise<InlineStack> {
  if (hooks.signal?.aborted) throw createStartupAbortedError(hooks.signal.reason);
  const bootStartMs = hooks.bootStartMs ?? performance.now();
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(config.stateDbPath), { recursive: true });
  ensureLeafDataPermissions(config);
  fs.mkdirSync(config.tracesDir, { recursive: true });
  if (!isWindowsNamedPipe(config.socketPath)) {
    fs.mkdirSync(path.dirname(config.socketPath), { recursive: true });
  }

  const warnings: string[] = [];
  const inlineLog = config.dataDir
    ? new RotatingLog(path.join(config.dataDir, 'logs', 'inline.log'), { maxBytes: 5 * 1024 * 1024, backups: 3 })
    : null;
  const writeInlineLog = (event: string, message: string): void => {
    inlineLog?.append(`${JSON.stringify({ ts: new Date().toISOString(), event, message: redactSecrets(message) })}\n`);
  };
  writeInlineLog('lifecycle', 'inline runtime starting');
  let readyPublished = false;
  const warn = (message: string) => {
    warnings.push(message);
    writeInlineLog('warning', message);
    if (readyPublished) process.stderr.write(`leaf up warning: ${message}\n`);
  };
  // Kernel and Gateway retain this object. Rebuild PATH from the original environment
  // after hydration so shell directories still outrank runtime fallbacks.
  const hydrateBaseEnv = baseEnv === process.env ? { ...baseEnv } : baseEnv;
  const { materializedSkillsDir, bundledSourceSkillsDir } = materializeDesktopBundledSkillsDir(
    config.dataDir,
    baseEnv,
  );
  const inlineEnv = buildLocalInlineEnv(config, baseEnv, {
    materializedSkillsDir,
    bundledSourceSkillsDir,
  });
  const provisionedSecrets = provisionInstanceHmacSecrets(config.dataDir, inlineEnv);
  const kernelAuthToken = resolveStackKernelAuthToken(config, inlineEnv);
  Object.assign(inlineEnv, provisionedSecrets);
  if (kernelAuthToken) {
    inlineEnv.LEAF_KERNEL_AUTH_TOKEN = kernelAuthToken;
  }
  let boundGatewayPort: number | null = null;
  const applyFetchProxy = hooks.applyFetchProxy ?? applyGlobalFetchProxyFromEnv;
  await applyFetchProxy(inlineEnv, { syncProcessEnv: baseEnv === process.env });
  const hydrate = hooks.hydrate ?? (baseEnv === process.env ? hydrateProcessEnvIfNeeded : undefined);
  // Loading the login-shell provider can synchronously evaluate its dependency tree.
  // Keep the same barrier for the runner, onboarding and discovery, but open it after startup.
  let stopping = false;
  const discovery = new AbortController();
  // Only signal readiness. The desktop launcher owns filtering and forwarding process.env.
  const notifyEnvReady = () => {
    if (!stopping && baseEnv === process.env) channel('leaf.inline.env.ready').publish(null);
  };
  const applyHydration = (hydrated: NodeJS.ProcessEnv): Promise<ApplyGlobalFetchProxyResult> | void => {
    if (stopping) return;
    // The desktop runtime owns a V8 Worker for IPC. Keep the main process environment as the
    // single source of truth so the host can forward one hydrated snapshot to that Worker rather
    // than letting each isolate spawn its own login shell/PowerShell probe.
    if (baseEnv === process.env) {
      Object.assign(process.env, hydrated);
    }
    const next = buildLocalInlineEnv(config, hydrated, {
      materializedSkillsDir,
      bundledSourceSkillsDir,
    });
    // Preserve the live PATH accessor while retaining the shared env object's identity.
    Object.defineProperties(inlineEnv, Object.getOwnPropertyDescriptors(next));
    // Preserve startup-provisioned HMAC secrets, kernel IPC token, and actual bound Gateway port across hydration.
    Object.assign(inlineEnv, provisionedSecrets);
    if (kernelAuthToken) {
      inlineEnv.LEAF_KERNEL_AUTH_TOKEN = kernelAuthToken;
    }
    if (boundGatewayPort !== null) {
      inlineEnv.LEAF_GATEWAY_PORT = String(boundGatewayPort);
    }
    return applyFetchProxy(inlineEnv, { syncProcessEnv: baseEnv === process.env });
  };
  const environmentReady = startup.then(async () => {
    if (!hydrate || stopping) return;
    try {
      const hydrated = await hydrate(hydrateBaseEnv, {
        timeoutMs: 8_000,
        recovery: {
          signal: discovery.signal,
          apply: (recovered) => {
            void applyHydration(recovered);
            notifyEnvReady();
          },
        },
      });
      if (hydrated !== hydrateBaseEnv && hydrated !== baseEnv) {
        await applyHydration(hydrated);
      }
    } catch {
      warn('Login shell environment unavailable. Using inherited environment.');
    } finally {
      // Even a degraded first attempt can supply fallback paths before background recovery.
      notifyEnvReady();
    }
  });
  const explicitMockMode =
    baseEnv.LEAF_MODEL_PROVIDER?.trim().toLowerCase() === 'mock' ||
    baseEnv.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() === 'mock';

  let kernel: RunningKernel | null = null;
  let bridge: InProcessKernelBridge | null = null;
  let runner: RunningRunnerLoop | null = null;
  let runnerStarting: Promise<void> | undefined;
  let gateway: GatewayServer | null = null;
  let settingsWatcher: fs.FSWatcher | null = null;
  let worktreeGcCoordinator: InlineWorktreeGcHandle | null = null;
  let runtimeStateWritten = false;
  let stopPromise: Promise<void> | null = null;
  let exitSettled = false;
  let resolveExited!: (info: StackExitInfo) => void;
  const exited = new Promise<StackExitInfo>((resolve) => {
    resolveExited = resolve;
  });
  const settleExited = (info: StackExitInfo): void => {
    if (exitSettled) return;
    exitSettled = true;
    resolveExited(info);
  };

  const stopAll = (signal = 'SIGTERM', exitInfo?: StackExitInfo): Promise<void> => {
    if (stopPromise) {
      if (runner) {
        void runner.stop(signal).catch(() => {});
      } else if (runnerStarting) {
        void runnerStarting.then(() => runner?.stop(signal)).catch(() => {});
      }
      return stopPromise;
    }
    stopping = true;
    settingsWatcher?.close();
    settingsWatcher = null;
    discovery.abort();
    stopPromise = (async () => {
      writeInlineLog('lifecycle', `inline runtime stopping (${signal})`);
      if (worktreeGcCoordinator) {
        worktreeGcCoordinator.stop();
        const gcWaitMs = Math.min(1_500, Math.max(100, Math.floor(config.shutdownTimeoutMs * 0.15)));
        let gcTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          worktreeGcCoordinator.whenIdle().catch(() => {}),
          new Promise<void>((resolve) => {
            gcTimer = setTimeout(resolve, gcWaitMs);
            gcTimer.unref?.();
          }),
        ]).finally(() => {
          if (gcTimer !== undefined) clearTimeout(gcTimer);
        });
        worktreeGcCoordinator = null;
      }

      // Match multi-process supervisor shutdown order: drain Runner turns first while Gateway
      // (/ws/node & Console SSE) remains open, then close Gateway/Bridge, and finally Kernel (WAL checkpoint).
      await runnerStarting?.catch(() => {});
      if (runner) {
        await runner.stop(signal).catch(() => {});
        runner = null;
      }
      if (gateway) {
        await gateway.close().catch(() => {});
        gateway = null;
      }
      if (bridge) {
        await bridge.close().catch(() => {});
        bridge = null;
      }
      if (kernel) {
        await kernel.stop().catch(() => {});
        kernel = null;
      }
      // A timed-out stop must still be able to find this process and its socket.
      if (runtimeStateWritten) {
        removeLocalInlineRuntimeState(config.dataDir, process.pid);
        runtimeStateWritten = false;
      }

      settleExited(exitInfo ?? { reason: signal, unexpected: false });
    })();
    return stopPromise;
  };

  const bootSignal = hooks.signal;
  const onBootAbort = () => {
    const abortSig =
      typeof bootSignal?.reason === 'string' && bootSignal.reason.trim()
        ? bootSignal.reason.trim()
        : 'SIGTERM';
    void stopAll(abortSig).catch(() => {});
  };
  bootSignal?.addEventListener('abort', onBootAbort, { once: true });

  try {
    if (bootSignal?.aborted) throw createStartupAbortedError(bootSignal.reason);
    const foregroundDir = path.join(config.dataDir, 'run', 'foreground');
    if (process.platform !== 'win32' && fs.existsSync(foregroundDir) && fs.readdirSync(foregroundDir).length > 0) {
      const { reapForegroundGroups } = await import('../../execd/src/index.ts');
      await reapForegroundGroups(foregroundDir, { log: (entry) => warn(JSON.stringify(entry)) });
    }
    if (bootSignal?.aborted) throw createStartupAbortedError(bootSignal.reason);
    // 1. Start in-process Kernel with unified idempotent `root` actor bootstrap & workspace reconciliation
    const settingsPath = inlineEnv.LEAF_SETTINGS_PATH ?? path.join(config.dataDir, 'settings.json');
    // Latch persisted desktop holds before Kernel, Runner or Gateway can start.
    // The shared env object is also read by the co-located /ws/node dispatcher.
    const initialDesktopHoldReason = readDesktopHoldReason(settingsPath);
    if (initialDesktopHoldReason) inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD = '1';
    else delete inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
    kernel = await startKernel(
      {
        stateDbPath: config.stateDbPath,
        tracesDir: config.tracesDir,
        socketPath: config.socketPath,
        socketMode: 0o600,
        toolRetentionDays: config.toolRetentionDays,
        bootstrapRootActor: true,
        bootstrapDataDir: config.dataDir,
        bootstrapSettingsPath: settingsPath,
      },
      inlineEnv,
    );
    if (bootSignal?.aborted) throw createStartupAbortedError(bootSignal.reason);

    // Runner snapshots the environment when constructing its turn executor.
    const runnerInfos: Array<{ id: string; pid: number }> = [];
    let updateDraining = false;
    let desktopHoldReason: InlineDesktopHoldReason | undefined = initialDesktopHoldReason;
    let desktopGateSyncChain: Promise<void> = Promise.resolve();
    const queueDesktopGateSync = (hold: InlineDesktopHoldReason | undefined): Promise<void> => {
      const next = desktopGateSyncChain.then(async () => {
        const activeKernel = kernel;
        if (!activeKernel || stopping) return;
        await activeKernel.server.handleRequest(
          {
            id: 'inproc:local-inline',
            op: 'execution.gate',
            draining: hold !== undefined,
            reason: hold ?? 'desktop_execution_gate',
          } as KernelRequest,
          'inproc:local-inline',
        );
      });
      desktopGateSyncChain = next.catch(() => {});
      return next;
    };
    // Synchronize the durable Kernel latch before the inline Runner is allowed
    // to claim work. A clear desktop hold preserves an unrelated update drain.
    await queueDesktopGateSync(desktopHoldReason);
    const activeKernelForDispatch = kernel;
    const hasDeliveredAtCol = hasTableColumn(activeKernelForDispatch.db.raw, 'inbox', 'delivered_at');
    const stmtNormalInlineCandidates = activeKernelForDispatch.db.raw.prepare(
      `SELECT i.target_actor_id
       FROM inbox i
       INNER JOIN actors a ON a.id = i.target_actor_id
       WHERE i.drained_at IS NULL
         AND i.target_actor_id != 'user'
         AND i.deliver_at <= ?
         AND ${inboxDeliveryReadySql('i', hasDeliveredAtCol)}
         AND i.read_urgency != 'next'
         AND ${soonInboxReadySql('i')}
         AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')
       GROUP BY i.target_actor_id
       ORDER BY (lower(trim(a.kind)) = 'root') DESC, MIN(i.seq) ASC`,
    );
    // During software update drain (orthogonal to panic_stop / node_paused holds),
    // block brand-new external/user/timer/autopilot work while still allowing in-flight
    // worker/command turns and worker/command/bg_task/wait -> coordinator handoffs to settle.
    const updateDrainHandoffPredicateSql = `
      i.sender_id != 'user'
      AND lower(trim(i.kind)) NOT IN ('timer', 'autopilot_once', 'idle_sweep', 'discovery_hint')
      AND (
        lower(trim(a.kind)) = 'worker'
        OR (
          lower(trim(a.kind)) = 'root'
          AND (
            EXISTS (
              SELECT 1 FROM actors s
              WHERE s.id = i.sender_id
                AND s.id != a.id
                AND lower(trim(s.kind)) = 'worker'
            )
            OR lower(trim(i.kind)) LIKE 'bg_task.%'
            OR lower(trim(i.kind)) LIKE 'wait.%'
            OR lower(trim(i.kind)) IN ('worker_exit', 'worker_done')
          )
        )
      )
    `;
    const stmtUpdateDrainHandoffCandidates = activeKernelForDispatch.db.raw.prepare(
      `SELECT i.target_actor_id
       FROM inbox i
       INNER JOIN actors a ON a.id = i.target_actor_id
       WHERE i.drained_at IS NULL
         AND i.target_actor_id != 'user'
         AND i.deliver_at <= ?
         AND ${inboxDeliveryReadySql('i', hasDeliveredAtCol)}
         AND i.read_urgency != 'next'
         AND ${soonInboxReadySql('i')}
         AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')
         AND (${updateDrainHandoffPredicateSql})
       GROUP BY i.target_actor_id
       ORDER BY (lower(trim(a.kind)) = 'root') DESC, MIN(i.seq) ASC`,
    );
    const stmtUpdateDrainEligibleInboxSeqs = activeKernelForDispatch.db.raw.prepare(
      `SELECT i.seq,
              (i.read_urgency != 'next' AND ${soonInboxReadySql('i')}) AS is_waking
       FROM inbox i
       INNER JOIN actors a ON a.id = i.target_actor_id
       WHERE i.target_actor_id = ?
         AND i.drained_at IS NULL
         AND i.deliver_at <= ?
         AND ${inboxDeliveryReadySql('i', hasDeliveredAtCol)}
         AND (${updateDrainHandoffPredicateSql})
       ORDER BY is_waking DESC, i.seq ASC
       LIMIT 256`,
    );
    const stmtBusyActors = activeKernelForDispatch.db.raw.prepare(
      `SELECT id FROM actors WHERE status IN ('running', 'waiting')`,
    );
    const inlineSoonWakeupMs = Math.max(
      1,
      Number.parseInt(inlineEnv.LEAF_SOON_WAKEUP_MS || String(DEFAULT_SOON_WAKEUP_MS), 10) || DEFAULT_SOON_WAKEUP_MS,
    );
    const findInlineCandidateActors = function* (
      now: number,
      excluded: ReadonlySet<string>,
      soonWakeupMs: number,
    ): IterableIterator<string> {
      if (stopping || !kernel || desktopHoldReason) return;
      const soonCutoff = now - Math.max(0, Math.floor(soonWakeupMs));
      const stmt = updateDraining ? stmtUpdateDrainHandoffCandidates : stmtNormalInlineCandidates;
      let rows: Array<{ target_actor_id: string }>;
      try {
        rows = stmt.all(now, soonCutoff) as Array<{ target_actor_id: string }>;
      } catch {
        return;
      }
      for (const row of rows) {
        if (stopping || !kernel || desktopHoldReason) return;
        const id = row.target_actor_id;
        if (!excluded.has(id)) {
          yield id;
        }
      }
    };
    const resolveInlineAcquireInboxSeqs = (actorId: string, now: number): number[] | undefined => {
      if (stopping || !kernel || desktopHoldReason) return [];
      if (!updateDraining) return undefined;
      const soonCutoff = now - inlineSoonWakeupMs;
      try {
        const rows = stmtUpdateDrainEligibleInboxSeqs.all(soonCutoff, actorId, now) as Array<{
          seq: number;
          is_waking: number;
        }>;
        if (rows.length === 0 || !rows.some((r) => Number(r.is_waking) === 1)) {
          return [];
        }
        return rows.map((r) => Number(r.seq)).sort((a, b) => a - b);
      } catch {
        return [];
      }
    };
    const countActiveUpdateDrainWork = (now = Date.now()): number => {
      const snap = runner?.getSnapshot();
      const inFlightIds = new Set<string>(snap?.inFlightActors ?? []);
      const inFlightCount = snap?.inFlightCount ?? 0;
      if (stopping || !kernel) return inFlightCount;
      try {
        const soonCutoff = now - inlineSoonWakeupMs;
        for (const row of stmtBusyActors.all() as Array<{ id: string }>) {
          if (row.id) inFlightIds.add(row.id);
        }
        for (const row of stmtUpdateDrainHandoffCandidates.all(now, soonCutoff) as Array<{ target_actor_id: string }>) {
          if (row.target_actor_id) inFlightIds.add(row.target_actor_id);
        }
      } catch {
        // Fall back to runner in-flight snapshot during shutdown.
      }
      return Math.max(inFlightCount, inFlightIds.size);
    };
    const wakeQueuedInlineCandidates = (): void => {
      if (stopping || !kernel || desktopHoldReason || updateDraining) return;
      const now = Date.now();
      try {
        const rows = stmtNormalInlineCandidates.all(now, now - inlineSoonWakeupMs) as Array<{
          target_actor_id: string;
        }>;
        for (const row of rows) {
          kernel.server.scheduler.notifyExternalWakeup(row.target_actor_id, {
            reason: 'actor_resumed',
            now,
            requirePendingInbox: true,
          });
        }
      } catch {
        // Best-effort immediate wakeup after update_drain cancellation.
      }
    };
    const computeEffectiveDispatchPause = (): { paused: boolean; reason?: string } => {
      // Desktop execution holds (panic_stop / node_paused) hard-pause the runner.
      // Software update_drain gates new external/timer work in `findInlineCandidateActors`
      // without pausing internal worker -> root settlement handoffs.
      if (desktopHoldReason) return { paused: true, reason: desktopHoldReason };
      return { paused: false };
    };
    const syncRunnerDispatchPause = (): void => {
      if (!runner) return;
      const effective = computeEffectiveDispatchPause();
      runner.setDispatchPaused(effective.paused, effective.reason);
    };
    try {
      const settingsDir = path.dirname(settingsPath);
      const settingsBase = path.basename(settingsPath);
      fs.mkdirSync(settingsDir, { recursive: true });
      const watcher = fs.watch(settingsDir, { persistent: false }, (_eventType, filename) => {
        if (stopping) return;
        if (filename && String(filename) !== settingsBase) return;
        const nextHold = readDesktopHoldReason(settingsPath, desktopHoldReason);
        if (nextHold !== desktopHoldReason) {
          desktopHoldReason = nextHold;
          if (desktopHoldReason || updateDraining) inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD = '1';
          else delete inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
          syncRunnerDispatchPause();
          void queueDesktopGateSync(nextHold).catch(() => {
            // The next settings write or Gateway hook retries the serialized sync.
          });
        }
      });
      watcher.on('error', () => {
        // Best-effort live watcher; Gateway hook also updates pause state synchronously.
      });
      watcher.unref?.();
      settingsWatcher = watcher;
    } catch {
      // Ignore if fs.watch is unavailable on the host filesystem.
    }
    const shutdownReserveMs = Math.min(
      config.shutdownTimeoutMs,
      Math.max(1_000, Math.floor(config.shutdownTimeoutMs * 0.1)),
    );
    const runnerShutdownBudgetMs = Math.max(100, config.shutdownTimeoutMs - shutdownReserveMs);
    // OAR's child envelope needs a 1.5s SIGTERM grace window. Keep the inline
    // abort phase at least that long so the runner does not force-kill its
    // supervisor before the envelope can reap the external CLI group.
    const defaultInlineAbortMs = Math.min(
      Math.max(1_500, Math.floor(runnerShutdownBudgetMs * 0.35)),
      Math.max(0, runnerShutdownBudgetMs - 100),
    );
    const defaultInlineDrainMs = Math.max(100, runnerShutdownBudgetMs - defaultInlineAbortMs);
    const hasExplicitDrainMs = Boolean(readEnvVar(inlineEnv, 'LEAF_RUNNER_DRAIN_MS')?.trim());
    const hasExplicitAbortMs = Boolean(readEnvVar(inlineEnv, 'LEAF_RUNNER_ABORT_GRACE_MS')?.trim());
    const launchRunner = async () => {
      const [{ startRunnerLoop }, { runTurnLoop }] = await Promise.all([
        import('./runner-daemon.ts'),
        import('../../runner/src/index.ts'),
      ]);
      if (stopping) return;
      desktopHoldReason = readDesktopHoldReason(settingsPath, desktopHoldReason);
      const initialPause = computeEffectiveDispatchPause();
      runner = await startRunnerLoop({
        dbPath: config.stateDbPath,
        tracesDir: config.tracesDir,
        socketPath: config.socketPath,
        runnerId: 'runner-inline-1',
        mode: config.mode,
        pollMs: config.runnerPollMs,
        ...(!hasExplicitDrainMs ? { drainGraceMs: defaultInlineDrainMs } : {}),
        ...(!hasExplicitAbortMs ? { abortGraceMs: defaultInlineAbortMs } : {}),
        ...(config.explicitRunnerMaxConcurrency !== undefined
          ? { maxConcurrency: config.explicitRunnerMaxConcurrency }
          : {}),
        autoDispatch: inlineEnv.LEAF_RUNNER_AUTO_DISPATCH === '1',
        initialDispatchPaused: initialPause.paused,
        findCandidateActors: findInlineCandidateActors,
        runTurn: (turnCfg) =>
          runTurnLoop({
            ...turnCfg,
            resolveAcquireInboxSeqs: turnCfg.resolveAcquireInboxSeqs ?? resolveInlineAcquireInboxSeqs,
          }),
        rejectUnconfiguredMockFallback: !explicitMockMode,
        worktreeGcIntervalMs: 0,
        env: inlineEnv,
        emitLogs: false,
        onEvent: (ev) => {
          const eventName = typeof ev.event === 'string' ? ev.event : '';
          const status = typeof ev.status === 'string' ? ev.status : '';
          const reason = typeof ev.reason === 'string' ? ev.reason : typeof ev.error === 'string' ? ev.error : '';
          if (
            eventName === 'runner.turn_error' ||
            (eventName === 'runner.turn' &&
              (status === 'failed' || reason === 'pi_ai_not_installed' || ev.circuitBroken === true))
          ) {
            const actorLabel = typeof ev.actorId === 'string' ? ev.actorId : 'root';
            const detail = typeof ev.failureDetail === 'string' ? ` — ${ev.failureDetail}` : '';
            const cleanReason = redactSecrets((reason || status || 'turn failed') + detail);
            process.stderr.write(`[leaf runner] actor=${actorLabel} ${status || 'error'}: ${cleanReason}\n`);
          }
        },
      });
      const activeRunner = runner;
      desktopHoldReason = readDesktopHoldReason(settingsPath, desktopHoldReason);
      const latestPause = computeEffectiveDispatchPause();
      if (latestPause.paused !== initialPause.paused || latestPause.reason !== initialPause.reason) {
        activeRunner.setDispatchPaused(latestPause.paused, latestPause.reason);
      } else if (latestPause.paused) {
        activeRunner.setDispatchPaused(true, latestPause.reason);
      }
      void activeRunner.done.then(
        () => {
          if (stopping) return;
          process.stderr.write(`[leaf runner] inline runner ${activeRunner.runnerId} exited unexpectedly\n`);
          const info: StackExitInfo = {
            reason: `CHILD_EXIT:${activeRunner.runnerId}`,
            unexpected: true,
            child: activeRunner.runnerId,
            role: 'runner',
          };
          void stopAll(info.reason, info).catch(() => {
            settleExited(info);
          });
        },
        (err) => {
          const cleanErr = redactSecrets(errorMessage(err));
          process.stderr.write(`[leaf runner] inline runner ${activeRunner.runnerId} failed: ${cleanErr}\n`);
          if (stopping) return;
          const info: StackExitInfo = {
            reason: `CHILD_EXIT:${activeRunner.runnerId}`,
            unexpected: true,
            child: activeRunner.runnerId,
            role: 'runner',
            error: cleanErr,
          };
          void stopAll(info.reason, info).catch(() => {
            settleExited(info);
          });
        },
      );
      runnerInfos.push({ id: runner.runnerId, pid: process.pid });
      worktreeGcCoordinator?.activate();
    };
    if (config.runnerCount > 0 && !hydrate) {
      await launchRunner();
    }

    // 3. Start in-process Gateway via InProcessKernelBridge (zero-hop writes + local live & sync_actions push)
    bridge = new InProcessKernelBridge(kernel.server, 'inproc:gateway', inlineEnv);
    gateway = await startGatewayWithPortProbe({
      config,
      bridge,
      explicitPort,
      environmentReady,
      env: inlineEnv,
      ...(hooks.probeCliModels ? { probeCliModels: hooks.probeCliModels } : {}),
      onSlotReauthenticated: async ({ slotId, cli }) => {
        let recycledCount = 0;
        const errors: string[] = [];
        if (runnerStarting && !runner) {
          await runnerStarting.catch(() => {});
        }
        if (runner) {
          try {
            recycledCount += await runner.recycleRuntimeSlot(slotId, cli);
          } catch (err: unknown) {
            errors.push(`runner: ${errorMessage(err)}`);
          }
        }
        const execdSock = inlineEnv.LEAF_EXECD_SOCK?.trim();
        if (execdSock) {
          let execd: { close: () => Promise<void> } | null = null;
          try {
            const { createExecdClient } = await import('../../execd/src/index.ts');
            const client = createExecdClient({
              socketPath: execdSock,
              authToken: inlineEnv.LEAF_EXECD_AUTH_TOKEN,
              env: inlineEnv,
            });
            execd = client;
            const res = await client.evictRuntime(slotId, cli);
            recycledCount += res.evictedImmediate;
          } catch (err: unknown) {
            errors.push(`execd: ${errorMessage(err)}`);
          } finally {
            await execd?.close().catch(() => {});
          }
        }
        if (errors.length > 0) {
          throw new Error(errors.join('; '));
        }
        return { recycledCount };
      },
      onUpdateDrainChange: ({ draining, reason }) => {
        const wasUpdateDraining = updateDraining;
        if (isDesktopExecutionGateReason(reason)) {
          if (draining) {
            desktopHoldReason =
              reason === 'panic_stop'
                ? 'panic_stop'
                : (readDesktopHoldReason(settingsPath, desktopHoldReason) ?? 'node_paused');
          } else {
            desktopHoldReason = readDesktopHoldReason(settingsPath);
          }
        } else {
          updateDraining = draining;
          desktopHoldReason = readDesktopHoldReason(settingsPath, desktopHoldReason);
        }
        // The inline runner intentionally keeps software update draining local
        // so worker -> root settlement handoffs can finish. The Gateway node
        // dispatcher must nevertheless observe both this hold and a desktop
        // pause synchronously, so publish one process-local dispatch latch via
        // the shared environment object it was started with.
        if (desktopHoldReason || updateDraining) inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD = '1';
        else delete inlineEnv.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
        syncRunnerDispatchPause();
        if (wasUpdateDraining && !updateDraining && !desktopHoldReason) {
          wakeQueuedInlineCandidates();
        }
        return {
          draining: updateDraining,
          activeTurnCount: updateDraining
            ? countActiveUpdateDrainWork()
            : (runner ? runner.getSnapshot().inFlightCount : 0),
        };
      },
    });
    const addr = gateway.address();
    boundGatewayPort = addr.port;
    inlineEnv.LEAF_GATEWAY_PORT = String(addr.port);

    // 4. Mount lightweight local inline Worktree GC coordinator (protects active & unmerged worktrees)
    if (shouldRunnerOwnWorktreeGc('runner-inline-1', inlineEnv)) {
      const activeKernel = kernel;
      let localPruner: ReturnType<(typeof import('./local-worktree-gc.ts'))['createLocalWorktreePruner']> | null = null;
      worktreeGcCoordinator = mountInlineWorktreeGc({
        client: {
          request: <T>(req: Record<string, unknown>): Promise<T> =>
            activeKernel.server.handleRequest(
              { ...req, id: 'inproc:worktree-gc' } as KernelRequest,
              'inproc:worktree-gc',
            ) as Promise<T>,
        },
        store: { db: activeKernel.db.raw },
        execdClient: {
          async pruneWorktrees(params) {
            await environmentReady;
            if (stopping) throw new Error('Inline stack stopping');
            if (!localPruner) {
              const { createLocalWorktreePruner } = await import('./local-worktree-gc.ts');
              if (stopping) throw new Error('Inline stack stopping');
              localPruner = createLocalWorktreePruner({
                dataDir: config.dataDir,
                stateDbPath: config.stateDbPath,
                settingsPath,
                env: inlineEnv,
              });
            }
            return localPruner.pruneWorktrees(params);
          },
        },
        dbPath: config.stateDbPath,
        runnerId: 'runner-inline-1',
        env: inlineEnv,
      }, (err) => {
        if (stopping) return;
        const error = redactSecrets(errorMessage(err));
        process.stderr.write(`[leaf] worktree GC failed to start: ${error}\n`);
        void stopAll('GC_START_FAILURE', { reason: 'GC_START_FAILURE', unexpected: true, error });
      });
      if (runner) worktreeGcCoordinator.activate();
    }

    const worktreeGcMounted = worktreeGcCoordinator !== null;
    writeLocalInlineRuntimeState(config.dataDir, {
      pid: process.pid,
      ownerStartTime: readProcessIdentity(process.pid)?.startTime,
      shutdownToken,
      mode: config.mode,
      processModel: 'inline',
      gatewayUrl: addr.url,
      host: addr.host,
      port: addr.port,
      dataDir: config.dataDir,
      stateDbPath: config.stateDbPath,
      socketPath: config.socketPath,
      startedAt: Date.now(),
      worktreeGcMounted,
    });
    runtimeStateWritten = true;

    if (config.runnerCount > 0 && !runner) {
      // Give the console a few frames before evaluating the runner graph. Do not gate Runner
      // startup on the slow login-shell probe. Hydration updates the shared inlineEnv in place
      // when it completes, so a slow PowerShell/zsh profile cannot strand the first turn behind
      // the eight-second environment deadline.
      const firstPaint = startup.then(() => waitAbortableDelay(75, discovery.signal));
      void firstPaint.then((ok) => {
        if (!ok || stopping) return;
        runnerStarting = launchRunner();
        void runnerStarting.catch((err) => {
          if (stopping) return;
          const error = redactSecrets(errorMessage(err));
          process.stderr.write(`[leaf runner] inline runner failed to start: ${error}\n`);
          void stopAll('RUNNER_START_FAILURE', {
            reason: 'RUNNER_START_FAILURE', unexpected: true, role: 'runner', child: 'runner-inline-1', error,
          });
        });
      });
    }

    let discoveryStatus: LocalInlineReadyInfo['discoveryStatus'] = 'pending';
    const harnesses: DiscoveredHarness[] = [];
    const consoleDistAvailable = Boolean(
      gateway.config.consoleDistDir &&
        fs.existsSync(path.join(gateway.config.consoleDistDir, 'index.html')),
    );
    if (!consoleDistAvailable) {
      warnings.push(
        'Web Console UI (apps/console/dist) is not built yet — run `npm run build:console` and restart `leaf up`.',
      );
    }
    const gatewayConfig = gateway.config;
    const checkExecutionBackendConfigured = (): boolean =>
      hasConfiguredExecutionBackend({
        settingsPath,
        dataDir: config.dataDir,
        gatewayConfig,
        env: inlineEnv,
        explicitMockMode,
        mode: config.mode,
      });
    const noBackendWarning =
      `No execution backend configured. Run "leaf setup" or open ${addr.url} to connect a local CLI or API key.`;
    let executionBackendConfigured = checkExecutionBackendConfigured();
    if (!executionBackendConfigured) {
      warnings.push(noBackendWarning);
    }
    const discoveryDelayMs = hooks.discoveryDelayMs ?? DEFAULT_INLINE_DISCOVERY_DELAY_MS;
    // Stagger background CLI probe worker & catalog warming past the initial ready window
    // so first-screen HTTP Brotli compression never contends for the libuv threadpool.
    const discoveryDone = environmentReady.then(async () => {
      if (!(await waitAbortableDelay(discoveryDelayMs, discovery.signal)) || stopping) return;
      try {
        const checkPi = !explicitMockMode && readInlineSettings(settingsPath)?.rootRuntime === 'api';
        const result = await (hooks.probe ?? probeCapabilities)(inlineEnv, checkPi, discovery.signal);
        if (stopping || discovery.signal.aborted) return;
        harnesses.push(...result.harnesses);
        discoveryStatus = 'complete';
        executionBackendConfigured = checkExecutionBackendConfigured();
        if (!executionBackendConfigured && !warnings.includes(noBackendWarning)) {
          warn(noBackendWarning);
        }
        if (process.stdout.isTTY && !process.argv.includes('--json')) {
          process.stderr.write(`  Harnesses: ${formatHarnesses(harnesses)}\n`);
        }
        if (!explicitMockMode) {
          await warmCliCatalogs(result.harnesses, settingsPath, inlineEnv, hooks.probeCliModels, discovery.signal);
        }
        if (stopping || discovery.signal.aborted) return;
        if (result.missingPi) {
          warn('Configured rootRuntime is "api" but optional package `@earendil-works/pi-ai` is not installed — run `npm install @earendil-works/pi-ai` (or set LEAF_PI_AI_PATH).');
        }
      } catch {
        if (stopping || discovery.signal.aborted) return;
        discoveryStatus = 'failed';
        warn('Local CLI discovery failed. Run `leaf doctor` to retry.');
      }
    });

    const ready: LocalInlineReadyInfo = {
      event: 'leaf.ready',
      ts: Date.now(),
      mode: config.mode,
      processModel: 'inline',
      bootMs: Math.round(performance.now() - bootStartMs),
      get configured() { return executionBackendConfigured; },
      get runnerPending() { return config.runnerCount > 0 && runnerInfos.length === 0; },
      get discoveryStatus() { return discoveryStatus; },
      harnesses,
      consoleDistAvailable,
      worktreeGcMounted,
      warnings,
      gateway: {
        url: addr.url,
        pid: process.pid,
      },
      kernel: buildKernelReadyInfo(config, process.pid, kernelAuthToken),
      runners: runnerInfos,
      config: {
        sandboxMode: config.sandboxMode,
        admissionMode: config.admissionMode,
        toolRetentionDays: config.toolRetentionDays,
      },
    };

    if (bootSignal?.aborted) throw createStartupAbortedError(bootSignal.reason);
    readyPublished = true;
    bootSignal?.removeEventListener('abort', onBootAbort);
    return {
      config,
      ready,
      discoveryDone,
      worktreeGcCoordinator,
      exited,
      stop: (signal?: string) => stopAll(signal),
    };
  } catch (err) {
    bootSignal?.removeEventListener('abort', onBootAbort);
    await stopAll('BOOT_FAILURE').catch(() => {});
    throw bootSignal?.aborted ? createStartupAbortedError(bootSignal.reason) : err;
  }
}

function formatHarnesses(harnesses: readonly DiscoveredHarness[]): string {
  return harnesses
    .map((h) => (h.found ? `${h.name} (${h.path})` : `${h.name} (not found)`))
    .join(', ');
}

export function formatLocalReadyBanner(ready: LocalInlineReadyInfo): string {
  const lines = [
    `Leaf Agent (${ready.mode} mode) ready in ${ready.bootMs}ms`,
    `  Console:   ${ready.gateway.url}`,
    `  Data dir:  ${path.dirname(ready.kernel.stateDbPath)}`,
    `  Harnesses: ${formatHarnesses(ready.harnesses) || ready.discoveryStatus}`,
  ];
  for (const warning of ready.warnings) {
    lines.push(`  [WARN] ${warning}`);
  }
  lines.push('Press Ctrl+C to stop.', '');
  return lines.join('\n');
}
