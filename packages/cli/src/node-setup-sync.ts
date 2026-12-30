// Policy synchronization & CLI nextAction normalization between top-level `leaf setup`/`leaf doctor`
// and `leaf node setup`/`leaf node doctor`.
// Strictly never stores secrets, never mutates third-party configs, and keeps doctor strictly read-only.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NODE_SETUP_POLICY_FILENAME,
  RuntimeDriverRegistry,
  createDefaultRuntimeDriverRegistry,
  createEmptySetupPolicyState,
  isCliProbeAuthCacheFresh,
  loadNodeSetupPolicy,
  loadRemoteNodeIdentity,
  readCliProbeDiskCache,
  resolveHomeDir,
  resolveNodeSetupPolicyPath,
  resolvePlatformScanEnv,
  saveNodeSetupPolicy,
  scanCodingClisAsync,
  shortIdToCliCatalogId,
  validateRuntimeModelArg,
  type CodingCliDiscovery,
  type ConfiguredRuntimeBinding,
  type DiscoveryContext,
  type NodeSetupPolicyState,
  type RuntimeCandidate,
  type RuntimeDriver,
  type RuntimeEvidence,
  type SetupStorePathOptions,
  type TurnEvent,
  type TurnRequest,
} from '../../node/src/index.ts';
import {
  PolicyStore,
  canonicalCliToRuntimeMode,
  inferLoopbackLocalModelRuntime,
  isCanonicalCliFamily,
  isDefaultWorkerModel,
  PrivateFileError,
  parseCanonicalCliDriverName,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
  type CanonicalCliFamily,
} from '../../platform/src/index.ts';
import {
  doctorOrder,
  listCliDescriptors,
  localModels,
  type CliFamilyDescriptor,
  type LocalModelDescriptor,
  type LocalModelId,
} from '../../platform/src/provider-descriptors.ts';
import { nonEmptyString as nonEmpty } from './cli-output.ts';
import { stripExplicitDataDirEnv } from './config.ts';

const MAX_SETTINGS_BYTES = 262_144;
export type SyncableNodeRuntimeId = CanonicalCliFamily | LocalModelId;

const LOCAL_MODEL_BY_ID: ReadonlyMap<string, LocalModelDescriptor> = new Map(
  localModels.map((descriptor) => [descriptor.id, descriptor]),
);

export function isLocalModelId(value: string | null | undefined): value is LocalModelId {
  return typeof value === 'string' && LOCAL_MODEL_BY_ID.has(value);
}

export function localModelById(id: string | null | undefined): LocalModelDescriptor | undefined {
  return typeof id === 'string' ? LOCAL_MODEL_BY_ID.get(id) : undefined;
}

const CLI_LOGIN_HINTS: Readonly<Record<CliFamilyDescriptor['id'], string>> = {
  claude: 'claude auth login',
  codex: 'codex login',
  agy: 'agy acp --login',
  opencode: 'opencode auth login',
  devin: 'devin auth login',
  kimi: 'kimi login',
  pi: 'pi auth login',
};

export const SUPPORTED_CLI_META: ReadonlyArray<{
  readonly id: CodingCliDiscovery['id'];
  readonly name: string;
  readonly binaryName: string;
  readonly loginHint: string;
}> = Object.freeze(
  listCliDescriptors('doctor').map((descriptor) => ({
    id: descriptor.id,
    name: descriptor.label,
    binaryName: descriptor.binaryName,
    loginHint: CLI_LOGIN_HINTS[descriptor.id],
  })),
);

function formatRuntimeIdList(ids: readonly string[], style: 'comma' | 'or' | 'pipe'): string {
  if (style === 'comma') return ids.join(', ');
  if (style === 'pipe') return ids.join('|');
  if (ids.length <= 1) return ids[0] ?? '';
  if (ids.length === 2) return `${ids[0]} or ${ids[1]}`;
  return `${ids.slice(0, -1).join(', ')}, or ${ids[ids.length - 1]}`;
}

export function formatUnifiedNodeRuntimeIds(style: 'comma' | 'or' | 'pipe' = 'comma'): string {
  return formatRuntimeIdList(doctorOrder, style);
}

const UNIFIED_NODE_DOCTOR_RUNTIME_LIST_OR = formatUnifiedNodeRuntimeIds('or');
const NODE_DEFAULT_DRIVER_RUNTIME_LIST_OR = formatRuntimeIdList(
  [...listCliDescriptors('driver'), ...localModels].map((descriptor) => descriptor.id),
  'or',
);

export interface CanonicalScannedCliInfo {
  readonly id: CodingCliDiscovery['id'];
  readonly name: string;
  readonly binaryName: string;
  readonly found: boolean;
  readonly binaryPath: string | null;
  readonly hasCredentialFile: boolean;
  readonly authStatus: CodingCliDiscovery['authStatus'];
  readonly ideDetected?: boolean;
  readonly ideInstallPath?: string | null;
  readonly detectionNote?: string;
}

export function isCliProbeCrashNote(note: string | undefined): boolean {
  return typeof note === 'string' && /^CLI probe (?:crashed|failed)\b/.test(note.trim());
}

/**
 * Shared read-only canonical CLI discovery & auth probe used by BOTH `leaf doctor` and
 * `leaf node doctor` / `leaf node setup` so both commands always agree on the same host.
 */
export async function scanCanonicalCodingClis(opts: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly explicitDataDir?: string;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}): Promise<CanonicalScannedCliInfo[]> {
  const platform = opts.platform ?? process.platform;
  const rawEnv = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? resolveHomeDir({ env: rawEnv, platform });
  const env = opts.explicitDataDir
    ? { ...stripExplicitDataDirEnv(rawEnv, platform), LEAF_DATA_DIR: opts.explicitDataDir }
    : rawEnv;
  const scanned = await scanCodingClisAsync({
    env: resolvePlatformScanEnv(env, homeDir, platform),
    platform,
    homeDir,
    ...(opts.timeoutMs !== undefined ? { cliAuthProbeTimeoutMs: opts.timeoutMs } : {}),
  });
  const now = opts.now ?? Date.now;
  return SUPPORTED_CLI_META.map(({ id, name, binaryName }) => {
    const cli = scanned.find((c) => c.id === id);
    let authStatus = cli?.authStatus ?? 'unknown';
    // Only a fresh positive for this executable and home can resolve an inconclusive live probe.
    // Doctor is read-only, and a live sign-out always wins.
    if (authStatus === 'unknown' && cli?.found && cli.binaryPath) {
      const { entry } = readCliProbeDiskCache<{ authState?: string }>({
        cliId: shortIdToCliCatalogId(id),
        cwd: homeDir,
        binaryPath: cli.binaryPath,
        env,
        homeDir,
        platform,
        now,
      });
      if (entry?.data?.authState === 'authenticated' && isCliProbeAuthCacheFresh(entry, now())) {
        authStatus = 'authenticated';
      }
    }
    return {
      id,
      name,
      authStatus,
      binaryName: cli?.binaryName ?? binaryName,
      found: cli?.found ?? false,
      binaryPath: cli?.binaryPath ?? null,
      hasCredentialFile: authStatus === 'authenticated',
      ...(cli?.ideDetected ? { ideDetected: true, ideInstallPath: cli.ideInstallPath ?? null } : {}),
      ...(cli?.detectionNote && authStatus !== 'authenticated' ? { detectionNote: cli.detectionNote } : {}),
    };
  });
}

/**
 * Builds a unified `RuntimeDriverRegistry` for `leaf node doctor` and `leaf node setup` backed by
 * the exact same 7-CLI discovery, auth probing, and canonical login hints as `leaf doctor`, while
 * preserving Ollama/LM Studio discovery and `--verify-inference` execution support.
 */
export function createUnifiedNodeRuntimeDriverRegistry(opts: {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly explicitDataDir?: string;
  readonly timeoutMs?: number;
  readonly now?: () => number;
} = {}): RuntimeDriverRegistry {
  const defaultRegistry = createDefaultRuntimeDriverRegistry();
  let cachedScanPromise: Promise<CanonicalScannedCliInfo[]> | null = null;

  const getScannedClis = (ctx: DiscoveryContext): Promise<CanonicalScannedCliInfo[]> => {
    if (!cachedScanPromise) {
      cachedScanPromise = scanCanonicalCodingClis({
        env: opts.env ?? ctx.env,
        platform: opts.platform ?? ctx.platform,
        homeDir: opts.homeDir ?? ctx.homeDir,
        explicitDataDir: opts.explicitDataDir,
        timeoutMs: opts.timeoutMs ?? ctx.timeoutMs,
        now: opts.now ?? ctx.now,
      });
    }
    return cachedScanPromise;
  };

  const cliDrivers: RuntimeDriver[] = SUPPORTED_CLI_META.map((meta) => {
    const delegate = defaultRegistry.get(meta.id);
    return {
      id: meta.id,
      label: meta.name,
      kind: 'cli',
      ...(delegate?.sandboxModes ? { sandboxModes: delegate.sandboxModes } : {}),
      ...(delegate?.supportsCapabilityMount
        ? { supportsCapabilityMount: delegate.supportsCapabilityMount.bind(delegate) }
        : {}),
      async discover(ctx: DiscoveryContext): Promise<RuntimeCandidate[]> {
        const clis = await getScannedClis(ctx);
        const match = clis.find((c) => c.id === meta.id);
        if (!match?.found || !match.binaryPath) return [];
        return [
          {
            runtimeId: meta.id,
            label: meta.name,
            kind: 'cli',
            binaryPath: match.binaryPath,
          },
        ];
      },
      async inspect(candidate: RuntimeCandidate, ctx: DiscoveryContext): Promise<RuntimeEvidence> {
        const checkedAt = (opts.now ?? ctx.now ?? Date.now)();
        const clis = await getScannedClis(ctx);
        const match = clis.find((c) => c.id === meta.id);
        const binaryPath = match?.binaryPath ?? candidate.binaryPath;
        if (!match?.found || !binaryPath) {
          return {
            runtimeId: meta.id,
            label: meta.name,
            kind: 'cli',
            state: 'unavailable',
            checkedAt,
            inference: 'untested',
            reasonCode: 'NO_SUPPORTED_RUNTIME',
            nextAction: `Install ${meta.name} (\`${meta.id}\`) and run \`leaf node setup --apply\`.`,
          };
        }
        if (match.authStatus === 'unauthenticated') {
          return {
            runtimeId: meta.id,
            label: meta.name,
            kind: 'cli',
            binaryPath,
            state: 'needs_sign_in',
            checkedAt,
            inference: 'untested',
            reasonCode: 'AUTH_REQUIRED',
            nextAction: `Run \`${meta.loginHint}\` in your terminal to sign in.`,
          };
        }
        if (match.authStatus === 'unknown' && isCliProbeCrashNote(match.detectionNote)) {
          return {
            runtimeId: meta.id,
            label: meta.name,
            kind: 'cli',
            binaryPath,
            state: 'unavailable',
            checkedAt,
            inference: 'untested',
            reasonCode: 'CLI_UNAVAILABLE',
            nextAction: match.detectionNote!.trim(),
          };
        }
        return {
          runtimeId: meta.id,
          label: meta.name,
          kind: 'cli',
          binaryPath,
          state: 'unverified',
          ...(match.authStatus === 'authenticated' ? { authenticated: true } : {}),
          checkedAt,
          inference: 'untested',
          nextAction: `Run \`leaf node doctor --verify-inference\` or send your first message to verify ${meta.name}.`,
        };
      },
      async *execute(
        request: TurnRequest,
        signal: AbortSignal,
        rawContext?: Partial<DiscoveryContext>,
      ): AsyncIterable<TurnEvent> {
        if (delegate) {
          yield* delegate.execute(request, signal, rawContext);
          return;
        }
        yield {
          type: 'error',
          code: 'INFERENCE_NOT_SUPPORTED',
          message: `Direct --verify-inference probe is not implemented for ${meta.name} CLI in node doctor.`,
          timestamp: (opts.now ?? Date.now)(),
        };
      },
    };
  });

  const localModelDrivers = localModels
    .map((descriptor) => defaultRegistry.get(descriptor.id))
    .filter((d): d is RuntimeDriver => d !== undefined);

  return new RuntimeDriverRegistry([...cliDrivers, ...localModelDrivers]);
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Rewrites legacy `@leaf/node` `leaf setup ...` / `leaf doctor ...` command hints into
 * executable `leaf node ...` subcommands that actually succeed under `packages/cli`.
 * Idempotent: already-prefixed `leaf node setup` / `leaf node doctor` strings are untouched.
 */
export function rewriteNodeCliCommands(text: string): string {
  return text
    .replace(
      /(supported (?:local )?runtime \()[^)]+(\))/gi,
      (_match, open: string, close: string) => `${open}${UNIFIED_NODE_DOCTOR_RUNTIME_LIST_OR}${close}`,
    )
    .replace(
      `(${NODE_DEFAULT_DRIVER_RUNTIME_LIST_OR})`,
      `(${UNIFIED_NODE_DOCTOR_RUNTIME_LIST_OR})`,
    )
    .replace(/\bleaf setup(?=\s+--)/g, 'leaf node setup')
    .replace(/\bleaf setup\b(?!\s+--)/g, 'leaf node setup --apply')
    .replace(/\bleaf doctor\b/g, 'leaf node doctor');
}

function rewritePayloadValue(value: unknown, insideWarnings: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => rewritePayloadValue(item, insideWarnings));
  }
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'nextAction' && typeof v === 'string') {
      out[k] = rewriteNodeCliCommands(v);
    } else if (insideWarnings && k === 'message' && typeof v === 'string') {
      out[k] = rewriteNodeCliCommands(v);
    } else if (k === 'warnings' && Array.isArray(v)) {
      out[k] = v.map((item) => rewritePayloadValue(item, true));
    } else {
      out[k] = rewritePayloadValue(v, insideWarnings);
    }
  }
  return out;
}

export function rewriteNodeCliPayload<T>(payload: T): T {
  return rewritePayloadValue(payload, false) as T;
}

function normalizeNodeModel(rawModel: string | null | undefined): string | null {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return null;
  const checked = validateRuntimeModelArg(trimmed);
  return checked.ok ? (checked.value ?? null) : null;
}

export interface LeafSetupNodeRuntimeInput {
  readonly effectiveRuntime: string;
  readonly model?: string | null;
  readonly detectedLocalModelProvider?: LocalModelId;
  readonly detectedLocalModel?: string;
  readonly baseUrl?: string | null;
}

export function resolveNodeRuntimeFromLeafSetup(
  input: LeafSetupNodeRuntimeInput,
): { readonly runtimeId: SyncableNodeRuntimeId; readonly model: string | null } | null {
  const cli = input.effectiveRuntime.trim().toLowerCase();
  if (isCanonicalCliFamily(cli)) {
    return {
      runtimeId: cli,
      model: normalizeNodeModel(input.model),
    };
  }
  if (input.effectiveRuntime === 'api') {
    const localProvider =
      input.detectedLocalModelProvider ?? inferLoopbackLocalModelRuntime(input.baseUrl ?? undefined);
    if (isLocalModelId(localProvider)) {
      return {
        runtimeId: localProvider,
        model: normalizeNodeModel(input.model ?? input.detectedLocalModel),
      };
    }
  }
  return null;
}

function detectCloudModeSafe(opts: {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}): 'disabled' | 'paired' {
  try {
    const identity = loadRemoteNodeIdentity({
      dataDir: opts.dataDir,
      env: opts.env,
      ...(opts.platform ? { platform: opts.platform } : {}),
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    });
    return identity ? 'paired' : 'disabled';
  } catch {
    return 'disabled';
  }
}

export interface SyncNodeSetupPolicyInput {
  readonly dataDir: string;
  readonly explicitDataDir: boolean;
  readonly runtimeId: SyncableNodeRuntimeId;
  readonly model: string | null;
  readonly selectionOrigin: 'explicit_user' | 'confirmed_plan';
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly now: () => number;
}

/**
 * Syncs `node-setup-policy.json` alongside `settings.json` / `policy.json` when top-level `leaf setup`
 * selects a local CLI, Ollama or LM Studio.
 */
export function syncNodeSetupPolicyFromLeafSetup(
  input: SyncNodeSetupPolicyInput,
): { readonly configPath: string; readonly changed: boolean } {
  const storeOpts: SetupStorePathOptions = input.explicitDataDir
    ? {
        policyPath: path.join(input.dataDir, NODE_SETUP_POLICY_FILENAME),
        env: input.env,
        platform: input.platform,
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
      }
    : {
        env: input.env,
        platform: input.platform,
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
      };

  const ts = input.now();
  const normalizedModel = normalizeNodeModel(input.model);
  const existing = loadNodeSetupPolicy(storeOpts);
  const current = existing ?? createEmptySetupPolicyState(ts);
  const existingBinding = current.configuredRuntimes.find((r) => r.runtimeId === input.runtimeId);

  const unchanged =
    existing !== null &&
    existing.defaultRuntimeId === input.runtimeId &&
    existing.defaultModel === normalizedModel &&
    existingBinding !== undefined;
  if (unchanged) {
    return { configPath: resolveNodeSetupPolicyPath(storeOpts), changed: false };
  }

  const nextBinding: ConfiguredRuntimeBinding = {
    runtimeId: input.runtimeId,
    model: normalizedModel,
    configuredAt: existingBinding?.configuredAt ?? ts,
    lastVerifiedAt:
      existingBinding && existingBinding.model === normalizedModel ? existingBinding.lastVerifiedAt : null,
    lastInferenceState:
      existingBinding && existingBinding.model === normalizedModel ? existingBinding.lastInferenceState : 'untested',
  };

  const configuredRuntimes: ConfiguredRuntimeBinding[] = [];
  let replaced = false;
  for (const b of current.configuredRuntimes) {
    if (b.runtimeId === input.runtimeId) {
      configuredRuntimes.push(nextBinding);
      replaced = true;
    } else {
      configuredRuntimes.push(b);
    }
  }
  if (!replaced) configuredRuntimes.push(nextBinding);

  const nextPolicy: NodeSetupPolicyState = {
    schemaVersion: 1,
    policyRev: current.policyRev + 1,
    updatedAt: ts,
    defaultRuntimeId: input.runtimeId,
    defaultModel: normalizedModel,
    selectionOrigin: input.selectionOrigin,
    lastAppliedPlanId: existing?.lastAppliedPlanId ?? null,
    configuredRuntimes,
    enrichment: {
      mcpAutoEnabled: false,
      primaryBrowserAutoEnabled: false,
      desktopControlAutoEnabled: false,
    },
    cloud: {
      mode: detectCloudModeSafe({
        dataDir: input.dataDir,
        env: input.env,
        platform: input.platform,
        homeDir: input.homeDir,
      }),
    },
  };

  const saved = saveNodeSetupPolicy(nextPolicy, {
    ...storeOpts,
    expectedBasePolicyRev: current.policyRev,
  });
  return { configPath: saved.configPath, changed: true };
}

function readJsonFileStrictSafe(filePath: string, platform: NodeJS.Platform): Record<string, unknown> | null {
  try {
    const raw = readRegularFileStrictSync(filePath, {
      maxBytes: MAX_SETTINGS_BYTES,
      forbidHardlinks: false,
      platform,
    });
    const parsed = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractRawModelFromPolicyDefault(defaultModel: string | undefined, runtimeId: string): string | null {
  const raw = nonEmpty(defaultModel);
  if (!raw) return null;
  const slashIdx = raw.indexOf('/');
  if (slashIdx > 0) {
    const prefix = raw.slice(0, slashIdx).trim().toLowerCase();
    const rest = raw.slice(slashIdx + 1).trim();
    if (prefix === `${runtimeId}-cli` || prefix === runtimeId || prefix.startsWith('api:')) {
      if (rest.toLowerCase() === 'default') return null;
      return normalizeNodeModel(rest);
    }
    return null;
  }
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const prefix = raw.slice(0, colonIdx).trim().toLowerCase();
    const rest = raw.slice(colonIdx + 1).trim();
    if (prefix === `${runtimeId}-cli` || prefix === runtimeId) {
      if (rest.toLowerCase() === 'default') return null;
      return normalizeNodeModel(rest);
    }
    return null;
  }
  return normalizeNodeModel(raw);
}

/**
 * Strictly read-only fallback: when `node-setup-policy.json` is absent in `dir`, derives an in-memory
 * `NodeSetupPolicyState` from an existing top-level `leaf setup` `settings.json` (and optional `policy.json`).
 * Never writes anything to `dir`.
 */
export function readFallbackNodePolicyFromSettings(opts: {
  readonly dir: string;
  readonly dataDir?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly now?: () => number;
}): NodeSetupPolicyState | null {
  const settingsPath = path.join(opts.dir, 'settings.json');
  const settings = readJsonFileStrictSafe(settingsPath, opts.platform);
  if (!settings) return null;

  const rawRootRuntime = nonEmpty(settings.rootRuntime) ?? nonEmpty(settings['runtime.root']);
  if (!rawRootRuntime) return null;

  let runtimeId: SyncableNodeRuntimeId | null = null;
  const lower = rawRootRuntime.toLowerCase();
  if (lower === 'api') {
    runtimeId = inferLoopbackLocalModelRuntime(nonEmpty(settings.providerBaseUrl));
  } else {
    const cliFamily = parseCanonicalCliDriverName(rawRootRuntime);
    if (isCanonicalCliFamily(cliFamily)) {
      runtimeId = cliFamily;
    }
  }
  if (!runtimeId) return null;

  let model = normalizeNodeModel(nonEmpty(settings['model.root']));
  if (!model) {
    const policyObj = readJsonFileStrictSafe(path.join(opts.dir, 'policy.json'), opts.platform);
    model = extractRawModelFromPolicyDefault(nonEmpty(policyObj?.defaultModel), runtimeId);
  }

  const ts = (opts.now ?? Date.now)();
  return {
    schemaVersion: 1,
    policyRev: 1,
    updatedAt: ts,
    defaultRuntimeId: runtimeId,
    defaultModel: model,
    selectionOrigin: 'explicit_user',
    lastAppliedPlanId: null,
    configuredRuntimes: [
      {
        runtimeId,
        model,
        configuredAt: ts,
        lastVerifiedAt: null,
        lastInferenceState: 'untested',
      },
    ],
    enrichment: {
      mcpAutoEnabled: false,
      primaryBrowserAutoEnabled: false,
      desktopControlAutoEnabled: false,
    },
    cloud: {
      mode: detectCloudModeSafe({
        dataDir: opts.dataDir ?? opts.dir,
        env: opts.env,
        platform: opts.platform,
        homeDir: opts.homeDir,
      }),
    },
  };
}

/**
 * Runs an async callback with a temporary read-only `policyPath` file containing `policy`,
 * always deleting the temp directory afterwards. Keeps `leaf node doctor` 0-write on user directories.
 */
export async function withTempNodeSetupPolicyFile<T>(
  policy: NodeSetupPolicyState,
  platform: NodeJS.Platform,
  fn: (policyPath: string) => Promise<T>,
): Promise<T> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-doc-'));
  const tempPolicyPath = path.join(tempDir, NODE_SETUP_POLICY_FILENAME);
  try {
    writeAtomicPrivateFileSync(tempPolicyPath, `${JSON.stringify(policy, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
      ensureDir: true,
      verifyParentStrict: true,
      platform,
    });
    return await fn(tempPolicyPath);
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
}

export function formatCliPolicyModel(runtimeMode: string, model?: string | null): string {
  const m = nonEmpty(model);
  if (!m) return `${runtimeMode}/default`;
  return m.toLowerCase().startsWith(`${runtimeMode}/`) ? m : `${runtimeMode}/${m}`;
}

/**
 * Syncs top-level `settings.json` and `policy.json` in `targetDir` when `leaf node setup --apply`
 * selects a local CLI so `leaf doctor` and `leaf up` stay unified.
 */
export function syncLeafSettingsFromNodePolicy(opts: {
  readonly targetDir: string;
  readonly policy: NodeSetupPolicyState;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): void {
  const runtimeId = opts.policy.defaultRuntimeId?.trim().toLowerCase();
  if (!isCanonicalCliFamily(runtimeId)) return;

  const runtimeMode = canonicalCliToRuntimeMode(runtimeId);
  const desktopImportId = shortIdToCliCatalogId(runtimeId);
  const settingsPath = path.join(opts.targetDir, 'settings.json');
  const policyPath = path.join(opts.targetDir, 'policy.json');
  const rawModel = nonEmpty(opts.policy.defaultModel);

  let prevSettings: Record<string, unknown> = {};
  try {
    const raw = readRegularFileStrictSync(settingsPath, {
      maxBytes: MAX_SETTINGS_BYTES,
      forbidHardlinks: false,
      platform: opts.platform,
    });
    const parsed = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return;
    prevSettings = parsed;
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && err.code === 'ENOENT') {
      prevSettings = {};
    } else {
      // Do not overwrite corrupt or symlinked settings.json
      return;
    }
  }

  const prevDesktopImports = isPlainRecord(prevSettings['desktop.imports'])
    ? prevSettings['desktop.imports']
    : {};
  const toStringList = (val: unknown): string[] =>
    Array.isArray(val) ? val.filter((item): item is string => typeof item === 'string') : [];

  const nextSettings: Record<string, unknown> = {
    ...prevSettings,
    onboardingCompleted: true,
    rootRuntime: runtimeMode,
    projectRuntime: runtimeMode,
    providerKind: 'local_cli',
    activeProviderKind: 'local_cli',
    'desktop.imports': {
      ...prevDesktopImports,
      codingCliIds: [...new Set([...toStringList(prevDesktopImports.codingCliIds), desktopImportId])],
      primaryCodingCliId: desktopImportId,
      mcpServerIds: toStringList(prevDesktopImports.mcpServerIds),
      modelRuntimeIds: toStringList(prevDesktopImports.modelRuntimeIds),
      gitRepoIds: toStringList(prevDesktopImports.gitRepoIds),
      browserProfileIds: toStringList(prevDesktopImports.browserProfileIds),
    },
  };
  delete nextSettings.providerBaseUrl;
  delete nextSettings.defaultModel;
  if (rawModel) {
    nextSettings['model.root'] = rawModel;
  } else {
    delete nextSettings['model.root'];
  }

  writeAtomicPrivateFileSync(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
    ensureDir: true,
    verifyParentStrict: true,
    platform: opts.platform,
  });

  const policyStore = new PolicyStore({
    policyFilePath: policyPath,
    env: opts.env,
    warnStream: { write: () => true },
  });
  const prevPolicy = policyStore.getSnapshot({ force: true }).policy;
  const defaultWorkerModel =
    rawModel && rawModel.toLowerCase() !== 'default'
      ? `${runtimeId}/${rawModel}`
      : runtimeId;
  policyStore.update(
    {
      defaultModel: formatCliPolicyModel(runtimeMode, rawModel ?? null),
      ...(isDefaultWorkerModel(prevPolicy.roleModels?.worker?.model, prevSettings, prevPolicy.defaultModel)
        ? { roleModels: { worker: { model: defaultWorkerModel } } }
        : {}),
    },
    { actorId: 'leaf-node-setup' },
  );
}
