import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NODE_SETUP_POLICY_FILENAME,
  loadRemoteNodeIdentity,
  validateRuntimeModelArg,
  type NodeSetupPolicyState,
} from '../../../node/src/index.ts';
import {
  inferLoopbackLocalModelRuntime,
  isCanonicalCliFamily,
  parseCanonicalCliDriverName,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import {
  isLocalModelId,
  listCliDescriptors,
  localModels,
  type LocalModelId,
} from '../../../platform/src/provider-descriptors.ts';
import { nonEmptyString as nonEmpty } from '../cli-output.ts';
import {
  formatRuntimeIdList,
  formatUnifiedNodeRuntimeIds,
  type SyncableNodeRuntimeId,
} from './cli-discovery.ts';

export const MAX_SETTINGS_BYTES = 262_144;

const UNIFIED_NODE_DOCTOR_RUNTIME_LIST_OR = formatUnifiedNodeRuntimeIds('or');
const NODE_DEFAULT_DRIVER_RUNTIME_LIST_OR = formatRuntimeIdList(
  [...listCliDescriptors('driver'), ...localModels].map((descriptor) => descriptor.id),
  'or',
);

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function normalizeNodeModel(rawModel: string | null | undefined): string | null {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return null;
  const checked = validateRuntimeModelArg(trimmed);
  return checked.ok ? (checked.value ?? null) : null;
}

export function detectCloudModeSafe(opts: {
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
