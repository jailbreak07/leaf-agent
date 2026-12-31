// Host-side sandbox policy, worker env hygiene, worktree path resolution,
// root token minting, tool runtime env assembly, engine halt alerting,
// and local runtime pool discovery/loading helpers for `host-turn-env.ts`.

import crypto from 'node:crypto';
import fs, { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAttachmentEnv } from './inbox-attachments.ts';
import {
  isAlwaysStrippedHostSecretKey,
  isAlwaysStrippedNestedEnvKey,
  type HarnessSandboxMode,
} from '../../harness/src/index.ts';
import { mintRootToken } from '../../kernel/src/protocol/root-policy.ts';
import {
  allowsLocalAmbientCliEnv,
  applyHeadlessPagerEnvInPlace,
  inspectConfiguredApiProviders,
  isExplicitStrictSandboxRequested,
  isLocalCliProviderEnvKey,
  parseApiTargetSpec,
  readEnvVar,
  readPathEnv,
  selectDelegateTarget,
  tempWorktreeDirName,
  type RuntimeRoutingPolicy,
} from '../../platform/src/index.ts';
import { isAuthorizedForRootToken } from './harness-child-env.ts';
import type { EngineHaltAlertEvent } from './harness-turn-helpers.ts';
import {
  parseAllLocalRuntimes,
  quarantineCollidingRuntimes,
  type ParsedLocalRuntime,
  type RuntimeIsolationQuarantine,
  type RuntimeIsolationWarning,
} from './local-runtime-env.ts';

export interface LocalExecutionSandboxPolicy {
  readonly executionMode: 'local' | 'desktop' | 'server';
  readonly useKernelSandbox: boolean;
  readonly sandboxDriverMode: 'local' | 'strict';
  readonly harnessSandboxMode: HarnessSandboxMode;
  readonly reason: 'local_default_full_access' | 'explicit_sandbox_mode' | 'server_strict_isolation';
}

export function resolveLocalExecutionSandboxPolicy(opts: {
  mode?: string;
  env?: NodeJS.ProcessEnv;
  requestedSandboxMode?: HarnessSandboxMode;
  strictIsolationPolicy?: boolean;
} = {}): LocalExecutionSandboxPolicy {
  const env = opts.env ?? process.env;
  const rawMode = (opts.mode ?? env.LEAF_MODE ?? 'local').trim().toLowerCase();
  const executionMode: LocalExecutionSandboxPolicy['executionMode'] =
    rawMode === 'server' ? 'server' : rawMode === 'desktop' ? 'desktop' : 'local';
  const strictEnvFlag = isExplicitStrictSandboxRequested(env);
  const useKernelSandbox = opts.strictIsolationPolicy === true || strictEnvFlag;
  const sandboxDriverMode: 'local' | 'strict' = useKernelSandbox ? 'strict' : 'local';
  if (opts.requestedSandboxMode) {
    if (useKernelSandbox && opts.requestedSandboxMode === 'full_access') {
      return { executionMode, useKernelSandbox, sandboxDriverMode, harnessSandboxMode: 'workspace_write', reason: 'server_strict_isolation' };
    }
    return { executionMode, useKernelSandbox, sandboxDriverMode, harnessSandboxMode: opts.requestedSandboxMode, reason: 'explicit_sandbox_mode' };
  }
  if (useKernelSandbox) {
    return { executionMode, useKernelSandbox, sandboxDriverMode, harnessSandboxMode: 'workspace_write', reason: 'server_strict_isolation' };
  }
  return { executionMode, useKernelSandbox: false, sandboxDriverMode: 'local', harnessSandboxMode: 'full_access', reason: 'local_default_full_access' };
}

const LEAF_INTERNAL_MGMT_ENV_EXACT = new Set([
  'LEAF_ADMIN_TOKEN', 'LEAF_GATEWAY_TOKEN',
  'LEAF_EXECD_AUTH_TOKEN', 'LEAF_KERNEL_AUTH_TOKEN', 'LEAF_AUTH_PASSPHRASE', 'LEAF_FEISHU_APP_SECRET',
  'LEAF_OPENAI_KEYS', 'LEAF_ANTHROPIC_KEYS', 'LEAF_GEMINI_KEYS', 'LEAF_CUSTOM_KEYS',
  'LEAF_PROVIDER_KEYS_FILE', 'LEAF_ROOT_TOKEN_SECRET', 'LEAF_ROOT_TOKEN', 'LEAF_SESSION_SECRET',
  'LEAF_AUTH_TOKEN', 'LEAF_EDITOR_TOKEN', 'LEAF_CUSTOM_GATEWAY_API_KEY',
  'LEAF_SLOT_POOLS_FILE', 'LEAF_RUNTIME_SHIFT_SCHEDULE_FILE', 'LEAF_RUNTIME_SHIFT_SCHEDULE_JSON',
  'LEAF_RUNTIME_POLICY_MODULE', 'LEAF_CONTAINER_ISOLATED',
]);
const LEAF_INTERNAL_MGMT_ENV_RE =
  /^(?:LEAF_[A-Z0-9_]*(?:TOKEN|SECRET|PASSPHRASE|CREDENTIAL|CREDENTIALS|API_KEY)|LEAF_(?:GATEWAY|ADMIN|MGMT|MANAGEMENT|INTERNAL|BRIDGE|NODE|RUNNER|CONTROL|DAEMON)_[A-Z0-9_]*(?:KEY|AUTH|TOKEN|SECRET)|LEAF_DELEGATE_[A-Z0-9_]+_(?:ACCOUNTS_JSON|UPSTREAM_PROXY_URL|SEED_HOME))$/i;
const GENERIC_SENSITIVE_TOKEN_RE = /(?:^|_)(?:SECRET|TOKEN|PASSPHRASE)$/i;

export function isLeafInternalManagementEnvKey(
  key: string,
  opts: { readonly preserveAmbientProviderKeys?: boolean } = {},
): boolean {
  const upper = key.toUpperCase();
  if (
    LEAF_INTERNAL_MGMT_ENV_EXACT.has(upper) ||
    LEAF_INTERNAL_MGMT_ENV_RE.test(upper) ||
    isAlwaysStrippedHostSecretKey(upper) ||
    isAlwaysStrippedNestedEnvKey(upper)
  ) {
    return true;
  }
  if (opts.preserveAmbientProviderKeys && isLocalCliProviderEnvKey(upper)) {
    return false;
  }
  return GENERIC_SENSITIVE_TOKEN_RE.test(upper);
}

const WORKER_TMP_DIR_RE = /\/leaf-workers(?:-[^/]+)?(?:\/|$)/i;

function workerTmpSegment(actorId: string): string {
  const trimmed = actorId.trim() || 'worker';
  const safeBase = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const hash = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
  return safeBase === trimmed && trimmed.length <= 48 ? `worker-${safeBase}` : `worker-${safeBase}-${hash}`;
}

/** Remove only the actor directory created by resolveWorkerTmpDir. */
export function removeWorkerTmpDir(actorId: string, opts: { baseTmpDir?: string; env?: NodeJS.ProcessEnv } = {}): boolean {
  const candidate = resolveWorkerTmpDir(actorId, { baseTmpDir: opts.baseTmpDir, env: opts.env, ensureDir: false });
  const parent = path.dirname(candidate);
  if (path.basename(candidate) !== workerTmpSegment(actorId)) return false;
  const explicitRoot = opts.baseTmpDir?.trim() || opts.env?.LEAF_WORKER_TMP_ROOT?.trim();
  if (explicitRoot ? path.resolve(explicitRoot) !== parent : !/^leaf-workers(?:-\d+)?$/.test(path.basename(parent))) return false;
  try {
    const parentStat = fs.lstatSync(parent);
    const candidateStat = fs.lstatSync(candidate);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || !candidateStat.isDirectory() || candidateStat.isSymbolicLink()) return false;
    fs.rmSync(candidate, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    return true;
  } catch {
    return false;
  }
}

function isWritableOrCreatableTmpBase(dirPath: string): boolean {
  let cur = path.resolve(dirPath);
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      const st = fs.statSync(cur);
      if (!st.isDirectory()) return false;
      if (process.platform !== 'win32' && typeof process.getuid === 'function') {
        const uid = process.getuid();
        if (st.uid === uid && (st.mode & 0o700) !== 0o700) return false;
      }
      fs.accessSync(cur, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return false;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  }
  return false;
}

export function resolveWorkerTmpDir(
  actorId: string,
  opts: { baseTmpDir?: string; env?: NodeJS.ProcessEnv; ensureDir?: boolean } = {},
): string {
  const env = opts.env ?? process.env;
  const trimmed = actorId.trim() || 'worker';
  const safeBase = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const hash = crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
  const seg = safeBase === trimmed && trimmed.length <= 48 ? `worker-${safeBase}` : `worker-${safeBase}-${hash}`;
  const workersDirName = typeof process.getuid === 'function' ? `leaf-workers-${process.getuid()}` : 'leaf-workers';
  const explicitBase = opts.baseTmpDir?.trim() || env.LEAF_WORKER_TMP_ROOT?.trim();
  const envTmp = env.TMPDIR?.trim();
  const osTmp = os.tmpdir();
  let root: string;
  if (explicitBase) {
    root = path.resolve(explicitBase);
  } else if (
    envTmp &&
    !WORKER_TMP_DIR_RE.test(envTmp.replaceAll('\\', '/')) &&
    isWritableOrCreatableTmpBase(envTmp)
  ) {
    root = path.join(path.resolve(envTmp), workersDirName);
  } else if (
    osTmp &&
    !WORKER_TMP_DIR_RE.test(osTmp.replaceAll('\\', '/')) &&
    isWritableOrCreatableTmpBase(osTmp)
  ) {
    root = path.join(path.resolve(osTmp), workersDirName);
  } else {
    root = path.join(process.platform !== 'win32' ? '/tmp' : osTmp, workersDirName);
  }
  const workerTmpDir = path.join(root, seg);
  if (opts.ensureDir !== false) {
    try { fs.mkdirSync(workerTmpDir, { recursive: true, mode: 0o700 }); } catch {}
  }
  return workerTmpDir;
}

const LEAF_API_PROVIDER_SUMMARY_ENV = 'LEAF_API_PROVIDER_SUMMARY';

function readJsonObjectBestEffort(filePath: string | undefined): Record<string, unknown> {
  if (!filePath) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function isFileBackedDbPath(raw: string | undefined): raw is string {
  const trimmed = raw?.trim();
  return Boolean(trimmed && trimmed !== ':memory:' && !trimmed.startsWith('file:'));
}

/**
 * Produces a strictly non-secret JSON summary of host-configured API providers
 * (`defaultProvider`, provider kinds, non-secret default models, and boolean
 * `customBaseUrl`) so credential-stripped / sandboxed `ctx delegate api` matches
 * the `<world>` capability menu without exposing API keys, tokens, or base URLs.
 */
export function buildConfiguredApiProviderSummary(
  hostEnv: NodeJS.ProcessEnv,
  dbPath?: string,
): string | undefined {
  const resolvedDbPath = isFileBackedDbPath(dbPath)
    ? dbPath.trim()
    : isFileBackedDbPath(hostEnv.LEAF_STATE_DB)
      ? hostEnv.LEAF_STATE_DB.trim()
      : undefined;
  const dataDir =
    hostEnv.LEAF_DATA_DIR?.trim() ||
    (resolvedDbPath ? path.dirname(path.resolve(resolvedDbPath)) : undefined);
  const keysPath =
    hostEnv.LEAF_PROVIDER_KEYS_FILE?.trim() ||
    (dataDir ? path.join(path.resolve(dataDir), 'provider-keys.json') : undefined);
  const settingsPath =
    hostEnv.LEAF_SETTINGS_PATH?.trim() ||
    (dataDir ? path.join(path.resolve(dataDir), 'settings.json') : undefined);

  const keyDoc = readJsonObjectBestEffort(keysPath);
  const api = inspectConfiguredApiProviders(keyDoc, hostEnv);
  if (api.configured.size === 0) return undefined;

  const settings = readJsonObjectBestEffort(settingsPath);
  const providers: Record<string, { model?: string; customBaseUrl?: true }> = {};
  for (const [kind, entry] of api.configured.entries()) {
    providers[kind] = {
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.baseUrl || entry.hasCustomBaseUrl ? { customBaseUrl: true } : {}),
    };
  }

  let defaultProvider = api.defaultProvider;
  const rawSettingsProvider =
    (typeof settings.activeProviderKind === 'string' && settings.activeProviderKind.trim()) ||
    (typeof settings.providerKind === 'string' && settings.providerKind.trim()) ||
    '';
  const settingsProvider = rawSettingsProvider ? parseApiTargetSpec(rawSettingsProvider)?.provider : undefined;
  if (settingsProvider && api.configured.has(settingsProvider)) {
    defaultProvider = settingsProvider;
    if (typeof settings.providerBaseUrl === 'string' && settings.providerBaseUrl.trim()) {
      providers[settingsProvider] = { ...providers[settingsProvider], customBaseUrl: true };
    }
  }

  if (Object.keys(settings).length > 0) {
    try {
      const resolved = selectDelegateTarget({
        requestedCli: 'api',
        runtimePolicy: { schemaVersion: 1 },
        settings,
        getApiInfo: () => api,
        getActorModel: () => null,
        detectCli: () => null,
      });
      const spec = parseApiTargetSpec(resolved.actorModel);
      if (spec?.provider && api.configured.has(spec.provider)) {
        if (!defaultProvider) defaultProvider = spec.provider;
        const hasSettingsModel = Boolean(
          (typeof settings.worker === 'string' && settings.worker.trim()) ||
            (typeof settings['model.project'] === 'string' && settings['model.project'].trim()) ||
            (typeof settings['model.root'] === 'string' && settings['model.root'].trim()) ||
            (typeof settings.defaultModel === 'string' && settings.defaultModel.trim()),
        );
        if (spec.model && hasSettingsModel) {
          providers[spec.provider] = { ...providers[spec.provider], model: spec.model };
        }
      }
    } catch {
      // Best-effort alignment with settings.json; provider availability summary remains valid.
    }
  }

  return JSON.stringify({
    ...(defaultProvider ? { defaultProvider } : {}),
    providers,
  });
}

export function applyWorkerEnvHygiene(
  sourceEnv: NodeJS.ProcessEnv,
  opts: {
    actorId: string;
    baseTmpDir?: string;
    allowMintedRootToken?: boolean;
    preserveAmbientProviderKeys?: boolean;
    ensureTmpDir?: boolean;
    omitTmpDir?: boolean;
  },
): Record<string, string> {
  const preserveAmbientProviderKeys =
    opts.preserveAmbientProviderKeys === true && allowsLocalAmbientCliEnv(sourceEnv);
  const out: Record<string, string> = {};
  const apiSummary =
    sourceEnv[LEAF_API_PROVIDER_SUMMARY_ENV]?.trim() ||
    buildConfiguredApiProviderSummary(sourceEnv, sourceEnv.LEAF_STATE_DB);
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper === 'LEAF_ROOT_TOKEN' && opts.allowMintedRootToken === true) {
      out[k] = v;
      continue;
    }
    if (opts.omitTmpDir === true && (upper === 'TMPDIR' || upper === 'TEMP' || upper === 'TMP')) {
      continue;
    }
    if (isLeafInternalManagementEnvKey(k, { preserveAmbientProviderKeys })) continue;
    out[k] = v;
  }
  if (apiSummary) {
    out[LEAF_API_PROVIDER_SUMMARY_ENV] = apiSummary;
  }
  if (opts.omitTmpDir !== true) {
    const workerTmpDir = resolveWorkerTmpDir(opts.actorId, {
      baseTmpDir: opts.baseTmpDir,
      env: sourceEnv,
      ensureDir: opts.ensureTmpDir,
    });
    out.TMPDIR = workerTmpDir;
    out.TEMP = workerTmpDir;
    out.TMP = workerTmpDir;
  }
  applyHeadlessPagerEnvInPlace(out);
  return out;
}

export function emitJsonLine(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function buildRuntimePolicyEnvOverlay(
  baseEnv: NodeJS.ProcessEnv,
  runtimePolicy: RuntimeRoutingPolicy | undefined,
): NodeJS.ProcessEnv {
  if (!runtimePolicy) return baseEnv;
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  if (runtimePolicy.selector) {
    merged.LEAF_RUNTIME_POLICY = runtimePolicy.selector;
    delete merged.LEAF_RUNTIME_POLICY_MODULE;
  }
  if (runtimePolicy.scheduleConfigPath) {
    merged.LEAF_RUNTIME_SHIFT_SCHEDULE_FILE = runtimePolicy.scheduleConfigPath;
  }
  return merged;
}

export function runtimeSelectorPolicyKey(rp: RuntimeRoutingPolicy | undefined): string {
  if (!rp) return 'null';
  const { maxAccountsPerProxy: _m, nodeDispatch: _nd, ...rest } = rp;
  return Object.keys(rest).length > 0 ? JSON.stringify(rest) : 'null';
}

export function resolveReadOnlyReleasePaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots: string[] = [];
  const pushSplit = (raw: string | undefined): void => {
    if (!raw) return;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) roots.push(path.resolve(trimmed).replaceAll('\\', '/'));
    }
  };
  pushSplit(env.LEAF_RELEASES_DIR);
  pushSplit(env.LEAF_CURRENT_DIR);
  pushSplit(env.LEAF_FORBIDDEN_WORKTREE_ROOTS);
  return [...new Set(roots)];
}

export function isReadOnlyReleasePath(
  candidatePath: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const forbidden = resolveReadOnlyReleasePaths(env);
  if (forbidden.length === 0) return false;
  const check = (p: string): boolean => {
    const normalized = path.resolve(p).replaceAll('\\', '/');
    return forbidden.some((root) => normalized === root || normalized.startsWith(`${root}/`));
  };
  if (check(candidatePath)) return true;
  try {
    return check(realpathSync(candidatePath));
  } catch {
    return false;
  }
}

export function resolveActorWorktreeRoot(
  actorWorkDir: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const actorCandidate = actorWorkDir?.trim();
  if (actorCandidate && !isReadOnlyReleasePath(actorCandidate, env)) {
    return path.resolve(actorCandidate);
  }

  const envRoot = env.LEAF_WORKTREE_ROOT?.trim();
  if (envRoot && !isReadOnlyReleasePath(envRoot, env)) {
    return path.resolve(envRoot);
  }

  const resolvedCwd = path.resolve(cwd);
  if (!isReadOnlyReleasePath(resolvedCwd, env)) {
    try {
      fs.accessSync(resolvedCwd, fs.constants.W_OK);
      return resolvedCwd;
    } catch {
      // Fall through to safe writable default when cwd is not writable
    }
  }

  const dataDir = env.LEAF_DATA_DIR?.trim();
  if (dataDir && !isReadOnlyReleasePath(dataDir, env)) {
    return path.resolve(dataDir, 'worktrees');
  }

  return path.join(os.tmpdir(), tempWorktreeDirName());
}

export interface ToolRuntimeEnvOptions {
  dbPath: string; tracesDir: string; socketPath: string; actorId: string;
  actorKind?: string | null; parentId?: string | null; projectId?: string | null;
  worktreeRoot: string; deliverablesDir?: string | null; mode?: string; runnerId?: string;
  env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform;
}

export function buildToolRuntimeEnv(opts: ToolRuntimeEnvOptions): NodeJS.ProcessEnv {
  const baseEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const workerTmpDir = resolveWorkerTmpDir(opts.actorId, { env: baseEnv });
  const resolvedPath = readPathEnv(baseEnv, platform);
  const resolvedHome = readEnvVar(baseEnv, 'HOME', platform);
  const execdSock = readEnvVar(baseEnv, 'LEAF_EXECD_SOCK', platform)?.trim();
  const runtimeEnv: NodeJS.ProcessEnv = {
    ...(resolvedPath ? { PATH: resolvedPath } : {}),
    ...(resolvedHome ? { HOME: resolvedHome } : {}),
    TMPDIR: workerTmpDir, TEMP: workerTmpDir, TMP: workerTmpDir,
    ...resolveAttachmentEnv(opts.dbPath, baseEnv),
    LEAF_KERNEL_SOCK: opts.socketPath, LEAF_STATE_DB: opts.dbPath, LEAF_TRACES_DIR: opts.tracesDir,
    LEAF_ACTOR_ID: opts.actorId, LEAF_WORKTREE_ROOT: opts.worktreeRoot,
    ...(opts.deliverablesDir ? { LEAF_DELIVERABLES_DIR: opts.deliverablesDir } : {}),
    ...(opts.parentId ? { LEAF_PARENT_ID: opts.parentId } : {}),
    ...(opts.projectId ? { LEAF_PROJECT_ID: opts.projectId } : {}),
    ...(opts.mode ? { LEAF_MODE: opts.mode } : {}),
    ...(opts.runnerId ? { LEAF_RUNNER_ID: opts.runnerId } : {}),
    ...(execdSock ? { LEAF_EXECD_SOCK: execdSock } : {}),
  };

  const rootTokenSecret = readEnvVar(baseEnv, 'LEAF_ROOT_TOKEN_SECRET', platform)?.trim() || '';
  const canMintRootToken =
    rootTokenSecret.length > 0 && isAuthorizedForRootToken(opts.actorId, opts.actorKind, baseEnv);

  if (canMintRootToken) {
    runtimeEnv.LEAF_ROOT_TOKEN = mintRootToken(opts.actorId, rootTokenSecret, { actorKind: opts.actorKind! });
    if (baseEnv.LEAF_GATEWAY_PORT) runtimeEnv.LEAF_GATEWAY_PORT = baseEnv.LEAF_GATEWAY_PORT;
    if (baseEnv.LEAF_DATA_DIR) runtimeEnv.LEAF_DATA_DIR = baseEnv.LEAF_DATA_DIR;
  }
  const apiSummary =
    readEnvVar(baseEnv, LEAF_API_PROVIDER_SUMMARY_ENV, platform)?.trim() ||
    buildConfiguredApiProviderSummary(baseEnv, opts.dbPath);
  if (apiSummary) {
    runtimeEnv[LEAF_API_PROVIDER_SUMMARY_ENV] = apiSummary;
  }
  applyHeadlessPagerEnvInPlace(runtimeEnv);
  return runtimeEnv;
}

export function createEngineHaltAlertHandler(
  runnerId: string,
  emit: (obj: Record<string, unknown>) => void = emitJsonLine,
  emitUrgent: (line: string) => void = (line) => process.stderr.write(line),
): (alert: EngineHaltAlertEvent) => void {
  return (alert) => {
    const record: Record<string, unknown> = {
      event: alert.event, severity: 'critical', urgent: true, ts: Date.now(), runnerId,
      engine: alert.engine, actorId: alert.actorId, parentId: alert.parentId,
      reason: alert.reason, errorCode: alert.errorCode, trippedAt: alert.trippedAt,
      siblingActorIds: alert.siblingActorIds,
    };
    emit(record);
    emitUrgent(`${JSON.stringify(record)}\n`);
  };
}

const DELEGATE_ENV_POOL_RE = /^LEAF_DELEGATE_([A-Z0-9_]+)_(?:ACCOUNTS_JSON|SEED_HOME|UPSTREAM_PROXY_URL)$/;

/** Discovers all configured runtime engine pool keys from `LEAF_SLOT_POOLS_FILE` and `LEAF_DELEGATE_<CLI>_*` env vars. */
export function discoverConfiguredRuntimeAgentTypes(env: NodeJS.ProcessEnv = process.env): string[] {
  const found = new Set<string>();
  const poolsFileRaw = env.LEAF_SLOT_POOLS_FILE?.trim();
  if (poolsFileRaw) {
    const resolvedFile = path.resolve(poolsFileRaw);
    try {
      const parsed = JSON.parse(fs.readFileSync(resolvedFile, 'utf8')) as unknown;
      const poolsObj =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).pools &&
        typeof (parsed as Record<string, unknown>).pools === 'object' &&
        !Array.isArray((parsed as Record<string, unknown>).pools)
          ? ((parsed as Record<string, unknown>).pools as Record<string, unknown>)
          : null;
      if (poolsObj) {
        for (const k of Object.keys(poolsObj)) {
          const norm = k.trim().toLowerCase();
          if (norm) found.add(norm);
        }
      } else {
        found.add('agy');
      }
    } catch {
      // Preserve fail-closed error path when parseAllLocalRuntimes reads the malformed/missing file.
      found.add('agy');
    }
  }
  for (const [key, val] of Object.entries(env)) {
    if (typeof val !== 'string' || !val.trim()) continue;
    const m = DELEGATE_ENV_POOL_RE.exec(key);
    if (m?.[1]) found.add(m[1].toLowerCase());
  }
  const ordered = [...found];
  ordered.sort((a, b) => (a === 'agy' ? -1 : b === 'agy' ? 1 : a.localeCompare(b)));
  return ordered;
}

export interface LoadedLocalRuntimesResult {
  readonly agentTypes: readonly string[];
  readonly accepted: readonly ParsedLocalRuntime[];
  readonly quarantined: readonly RuntimeIsolationQuarantine[];
  readonly warnings: readonly RuntimeIsolationWarning[];
}

/** Loads and isolation-filters local runtimes across every configured engine pool (agy, codex, claude, etc.). */
export function loadConfiguredLocalRuntimes(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { readonly strictIsolation?: boolean; readonly maxAccountsPerProxy?: number },
): LoadedLocalRuntimesResult {
  const agentTypes = discoverConfiguredRuntimeAgentTypes(env);
  const accepted: ParsedLocalRuntime[] = [];
  const quarantined: RuntimeIsolationQuarantine[] = [];
  const warnings: RuntimeIsolationWarning[] = [];
  for (const agentType of agentTypes) {
    const rawParsed = parseAllLocalRuntimes(agentType, env, {
      validateIsolation: opts?.strictIsolation === true,
      maxAccountsPerProxy: opts?.maxAccountsPerProxy,
    });
    if (rawParsed.length === 0) continue;
    const filtered = quarantineCollidingRuntimes(agentType, rawParsed, {
      maxAccountsPerProxy: opts?.maxAccountsPerProxy,
      env,
    });
    accepted.push(...filtered.accepted);
    quarantined.push(...filtered.quarantined);
    warnings.push(...filtered.warnings);
  }
  return { agentTypes, accepted, quarantined, warnings };
}
