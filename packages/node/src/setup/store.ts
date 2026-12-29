// Atomic 0600 setup selection store (`node-setup-policy.json`) with optimistic concurrency (`policyRev`)
// and bounded 0600 pending-plan cache (`node-setup-plans.json`) for deterministic 2-step `setup --plan` -> `--apply <plan-id>`.
// Strictly NEVER writes third-party tool configs, NEVER persists secrets, and NEVER auto-enables
// MCP, primary browser, or desktop control during runtime setup.

import fs from 'node:fs';
import path from 'node:path';
import {
  PrivateFileError,
  findSecretViolation,
  readRegularFileStrictSync,
  redactSecrets,
  resolveDefaultLocalDataDir,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import {
  getEnvVar,
  isWindowsDriveOrUncPath,
  joinPathForHost,
  normalizeWindowsDriveLetter,
  resolveHomeDir,
  stripUtf8Bom,
} from '../scan/platform-paths.ts';
import type {
  ConfiguredRuntimeBinding,
  NodeSetupPolicyState,
  RuntimeInferenceState,
  SetupPlan,
} from './types.ts';

export const NODE_SETUP_POLICY_FILENAME = 'node-setup-policy.json' as const;
export const NODE_SETUP_PLANS_FILENAME = 'node-setup-plans.json' as const;
export const NODE_SETUP_POLICY_FILE_MODE = 0o600;
const MAX_NODE_SETUP_POLICY_BYTES = 262_144;
const MAX_PENDING_SETUP_PLANS = 16;

export type SetupStoreErrorCode =
  | 'SECRET_VIOLATION'
  | 'INVALID_POLICY'
  | 'POLICY_REV_CONFLICT';

export class SetupPolicyStoreError extends Error {
  readonly code: SetupStoreErrorCode;

  constructor(code: SetupStoreErrorCode, message: string) {
    super(message);
    this.name = 'SetupPolicyStoreError';
    this.code = code;
  }
}

export interface SetupStorePathOptions {
  readonly configDir?: string;
  readonly policyPath?: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export function resolveNodeSetupPolicyPath(opts: SetupStorePathOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;

  const explicitPath =
    opts.policyPath?.trim() ||
    getEnvVar(env, 'LEAF_NODE_SETUP_POLICY_PATH', platform)?.trim();
  if (explicitPath) {
    return isWindowsDriveOrUncPath(explicitPath)
      ? normalizeWindowsDriveLetter(path.win32.normalize(explicitPath))
      : path.resolve(explicitPath);
  }

  const configDir =
    opts.configDir?.trim() ||
    getEnvVar(env, 'LEAF_CONFIG_DIR', platform)?.trim();
  if (configDir) {
    const normalizedDir = isWindowsDriveOrUncPath(configDir)
      ? normalizeWindowsDriveLetter(path.win32.normalize(configDir))
      : path.resolve(configDir);
    return joinPathForHost(normalizedDir, NODE_SETUP_POLICY_FILENAME);
  }

  const dataDir = resolveDefaultLocalDataDir({
    platform,
    env,
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  });
  return joinPathForHost(dataDir, NODE_SETUP_POLICY_FILENAME);
}

function canFallbackToLegacySetupFile(
  opts: SetupStorePathOptions,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  if (opts.policyPath?.trim()) return false;
  if (getEnvVar(env, 'LEAF_NODE_SETUP_POLICY_PATH', platform)?.trim()) return false;
  if (opts.configDir?.trim()) return false;
  if (getEnvVar(env, 'LEAF_CONFIG_DIR', platform)?.trim()) return false;
  if (getEnvVar(env, 'LEAF_DATA_DIR', platform)?.trim()) return false;
  return true;
}

export function resolveNodeSetupPlansPath(opts: SetupStorePathOptions = {}): string {
  const policyPath = resolveNodeSetupPolicyPath(opts);
  const dir = isWindowsDriveOrUncPath(policyPath)
    ? path.win32.dirname(policyPath)
    : path.dirname(policyPath);
  return joinPathForHost(dir, NODE_SETUP_PLANS_FILENAME);
}

function assertParentDirNotSymlinkSync(targetFile: string, platform: NodeJS.Platform): void {
  if (platform === 'win32') return;
  const parent = path.dirname(targetFile);
  try {
    const st = fs.lstatSync(parent);
    if (st.isSymbolicLink()) {
      // macOS exposes these two OS-managed aliases at the filesystem root.
      // They are safe only when they resolve to the expected protected OS
      // directories. Every other symlink remains rejected fail-closed.
      const canonicalOsRoots: Readonly<Record<string, string>> = {
        '/tmp': '/private/tmp',
        '/var': '/private/var',
      };
      const expected = platform === 'darwin' ? canonicalOsRoots[parent] : undefined;
      if (expected) {
        try {
          const resolved = fs.realpathSync(parent);
          if (resolved === expected && fs.statSync(resolved).isDirectory()) return;
        } catch {
          // Fall through to the same rejection used for user-controlled links.
        }
      }
      throw new SetupPolicyStoreError(
        'INVALID_POLICY',
        `Refusing symlink or non-directory parent at ${parent}`,
      );
    }
    if (!st.isDirectory()) {
      throw new SetupPolicyStoreError(
        'INVALID_POLICY',
        `Refusing symlink or non-directory parent at ${parent}`,
      );
    }
  } catch (err: unknown) {
    if (err instanceof SetupPolicyStoreError) throw err;
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

export function createEmptySetupPolicyState(nowMs = Date.now()): NodeSetupPolicyState {
  return {
    schemaVersion: 1,
    policyRev: 0,
    updatedAt: nowMs,
    defaultRuntimeId: null,
    defaultModel: null,
    selectionOrigin: null,
    lastAppliedPlanId: null,
    configuredRuntimes: [],
    enrichment: {
      mcpAutoEnabled: false,
      primaryBrowserAutoEnabled: false,
      desktopControlAutoEnabled: false,
    },
    cloud: {
      mode: 'disabled',
    },
  };
}

function isInferenceState(v: unknown): v is RuntimeInferenceState {
  return v === 'untested' || v === 'succeeded' || v === 'failed';
}

function validatePolicyState(raw: unknown, sourceLabel: string): NodeSetupPolicyState {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid setup policy object in ${sourceLabel}`);
  }
  const hit = findSecretViolation(raw, 'nodeSetupPolicy');
  if (hit) {
    throw new SetupPolicyStoreError('SECRET_VIOLATION', hit);
  }

  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new SetupPolicyStoreError(
      'INVALID_POLICY',
      `Unsupported setup policy schemaVersion in ${sourceLabel}`,
    );
  }
  if (typeof obj.policyRev !== 'number' || !Number.isInteger(obj.policyRev) || obj.policyRev < 0) {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid policyRev in ${sourceLabel}`);
  }
  if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt)) {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid updatedAt in ${sourceLabel}`);
  }
  if (obj.defaultRuntimeId !== null && typeof obj.defaultRuntimeId !== 'string') {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid defaultRuntimeId in ${sourceLabel}`);
  }
  if (obj.defaultModel !== null && obj.defaultModel !== undefined && typeof obj.defaultModel !== 'string') {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid defaultModel in ${sourceLabel}`);
  }
  if (
    obj.selectionOrigin !== null &&
    obj.selectionOrigin !== undefined &&
    obj.selectionOrigin !== 'explicit_user' &&
    obj.selectionOrigin !== 'confirmed_plan'
  ) {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid selectionOrigin in ${sourceLabel}`);
  }
  if (!Array.isArray(obj.configuredRuntimes)) {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid configuredRuntimes in ${sourceLabel}`);
  }

  const seenIds = new Set<string>();
  const normalizedBindings: ConfiguredRuntimeBinding[] = [];
  for (const item of obj.configuredRuntimes) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid runtime binding in ${sourceLabel}`);
    }
    const b = item as Record<string, unknown>;
    if (typeof b.runtimeId !== 'string') {
      throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid runtimeId in ${sourceLabel}`);
    }
    const trimmedId = b.runtimeId.trim();
    if (!trimmedId) {
      throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid runtimeId in ${sourceLabel}`);
    }
    if (seenIds.has(trimmedId)) continue;
    seenIds.add(trimmedId);
    normalizedBindings.push({
      runtimeId: trimmedId,
      model: typeof b.model === 'string' && b.model.trim() ? b.model.trim() : null,
      configuredAt: typeof b.configuredAt === 'number' && Number.isFinite(b.configuredAt) ? b.configuredAt : obj.updatedAt,
      lastVerifiedAt:
        typeof b.lastVerifiedAt === 'number' && Number.isFinite(b.lastVerifiedAt) ? b.lastVerifiedAt : null,
      lastInferenceState: isInferenceState(b.lastInferenceState) ? b.lastInferenceState : 'untested',
    });
  }

  const cloudObj =
    typeof obj.cloud === 'object' && obj.cloud !== null && !Array.isArray(obj.cloud)
      ? (obj.cloud as Record<string, unknown>)
      : null;
  const cloudMode = cloudObj?.mode === 'paired' ? 'paired' : 'disabled';

  return {
    schemaVersion: 1,
    policyRev: obj.policyRev,
    updatedAt: obj.updatedAt,
    defaultRuntimeId: typeof obj.defaultRuntimeId === 'string' && obj.defaultRuntimeId.trim()
      ? obj.defaultRuntimeId.trim()
      : null,
    defaultModel: typeof obj.defaultModel === 'string' && obj.defaultModel.trim()
      ? obj.defaultModel.trim()
      : null,
    selectionOrigin:
      obj.selectionOrigin === 'explicit_user' || obj.selectionOrigin === 'confirmed_plan'
        ? obj.selectionOrigin
        : null,
    lastAppliedPlanId:
      typeof obj.lastAppliedPlanId === 'string' && obj.lastAppliedPlanId.trim()
        ? obj.lastAppliedPlanId.trim()
        : null,
    configuredRuntimes: normalizedBindings,
    enrichment: {
      mcpAutoEnabled: false,
      primaryBrowserAutoEnabled: false,
      desktopControlAutoEnabled: false,
    },
    cloud: {
      mode: cloudMode,
    },
  };
}

function readPrivateJsonStrict(target: string, platform: NodeJS.Platform): unknown | null {
  assertParentDirNotSymlinkSync(target, platform);
  let raw: string;
  try {
    raw = stripUtf8Bom(
      readRegularFileStrictSync(target, {
        maxBytes: MAX_NODE_SETUP_POLICY_BYTES,
        forbidHardlinks: false,
        platform,
      }),
    );
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      if (err.code === 'ENOENT') return null;
      if (
        err.code === 'SYMLINK' ||
        err.code === 'NON_REGULAR' ||
        err.code === 'CONCURRENT_SWAP' ||
        err.code === 'TOO_LARGE' ||
        err.code === 'PARENT_INVALID'
      ) {
        throw new SetupPolicyStoreError('INVALID_POLICY', err.message);
      }
      throw err.cause !== undefined ? err.cause : err;
    }
    throw err;
  }

  try {
    return JSON.parse(raw);
  } catch (err: unknown) {
    throw new SetupPolicyStoreError(
      'INVALID_POLICY',
      `Failed to parse ${target}: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
    );
  }
}

function writePrivateJsonAtomic(target: string, payload: unknown, platform: NodeJS.Platform): void {
  const hit = findSecretViolation(payload, 'nodeSetupStore');
  if (hit) {
    throw new SetupPolicyStoreError('SECRET_VIOLATION', hit);
  }
  try {
    writeAtomicPrivateFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: NODE_SETUP_POLICY_FILE_MODE,
      dirMode: 0o700,
      ensureDir: true,
      verifyParentStrict: true,
      platform,
    });
  } catch (err: unknown) {
    if (
      err instanceof PrivateFileError &&
      (err.code === 'SYMLINK' || err.code === 'NON_REGULAR' || err.code === 'PARENT_INVALID')
    ) {
      throw new SetupPolicyStoreError(
        'INVALID_POLICY',
        `Refusing symlink, non-regular file, or invalid parent at ${target}`,
      );
    }
    throw err instanceof PrivateFileError && err.cause !== undefined ? err.cause : err;
  }
}

export function loadNodeSetupPolicy(opts: SetupStorePathOptions = {}): NodeSetupPolicyState | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const target = resolveNodeSetupPolicyPath(opts);
  const parsed = readPrivateJsonStrict(target, platform);
  if (parsed !== null) {
    return validatePolicyState(parsed, target);
  }
  if (canFallbackToLegacySetupFile(opts, env, platform)) {
    const home = resolveHomeDir({ homeDir: opts.homeDir, env, platform });
    const legacyTarget = joinPathForHost(home, '.leaf', NODE_SETUP_POLICY_FILENAME);
    if (legacyTarget !== target) {
      const legacyParsed = readPrivateJsonStrict(legacyTarget, platform);
      if (legacyParsed !== null) {
        return validatePolicyState(legacyParsed, legacyTarget);
      }
    }
  }
  return null;
}

export interface SaveNodeSetupPolicyOptions extends SetupStorePathOptions {
  readonly expectedBasePolicyRev?: number;
}

export function saveNodeSetupPolicy(
  policy: NodeSetupPolicyState,
  opts: SaveNodeSetupPolicyOptions = {},
): { readonly configPath: string; readonly policy: NodeSetupPolicyState } {
  const plat = opts.platform ?? process.platform;
  const target = resolveNodeSetupPolicyPath(opts);
  const current = loadNodeSetupPolicy(opts);
  const currentRev = current?.policyRev ?? 0;

  if (opts.expectedBasePolicyRev !== undefined && currentRev !== opts.expectedBasePolicyRev) {
    throw new SetupPolicyStoreError(
      'POLICY_REV_CONFLICT',
      `Setup policy revision conflict at ${target}: expected basePolicyRev=${opts.expectedBasePolicyRev}, observed policyRev=${currentRev}`,
    );
  }

  const normalized = validatePolicyState(policy, target);
  writePrivateJsonAtomic(target, normalized, plat);
  return { configPath: target, policy: normalized };
}

const VALID_SELECTION_SOURCES = new Set([
  'explicit_user',
  'existing_default',
  'recommended_candidate',
  'none',
]);
const INVALID_CACHED_MODEL_RE = /[\x00-\x1f\x7f\s]/;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isValidCachedSetupPlan(raw: unknown): raw is SetupPlan {
  if (!isPlainRecord(raw)) return false;
  const p = raw;
  if (typeof p.planId !== 'string' || !p.planId.trim()) return false;
  if (typeof p.basePolicyRev !== 'number' || !Number.isInteger(p.basePolicyRev) || p.basePolicyRev < 0) return false;
  if (typeof p.createdAt !== 'number' || !Number.isFinite(p.createdAt)) return false;
  if (typeof p.selectionSource !== 'string' || !VALID_SELECTION_SOURCES.has(p.selectionSource)) return false;
  if (typeof p.requiresUserConfirmation !== 'boolean') return false;
  if (
    !Array.isArray(p.candidates) ||
    !Array.isArray(p.warnings) ||
    !Array.isArray(p.changes) ||
    !p.candidates.every(isPlainRecord) ||
    !p.warnings.every(isPlainRecord) ||
    !p.changes.every(isPlainRecord)
  ) {
    return false;
  }
  if (p.selectedRuntimeId !== undefined && (typeof p.selectedRuntimeId !== 'string' || !p.selectedRuntimeId.trim())) {
    return false;
  }
  if (p.selectedModel !== undefined) {
    if (
      typeof p.selectedModel !== 'string' ||
      p.selectedModel.length === 0 ||
      p.selectedModel.startsWith('-') ||
      INVALID_CACHED_MODEL_RE.test(p.selectedModel)
    ) {
      return false;
    }
  }
  return true;
}

function parsePendingPlanList(parsed: unknown, target: string): SetupPlan[] {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid pending plans cache in ${target}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1 || !Array.isArray(obj.plans)) {
    throw new SetupPolicyStoreError('INVALID_POLICY', `Invalid pending plans cache schema in ${target}`);
  }
  const hit = findSecretViolation(obj, 'nodeSetupPlans');
  if (hit) {
    throw new SetupPolicyStoreError('SECRET_VIOLATION', hit);
  }
  return obj.plans.filter(isValidCachedSetupPlan);
}

function readPendingPlanList(target: string, platform: NodeJS.Platform): SetupPlan[] {
  const parsed = readPrivateJsonStrict(target, platform);
  if (parsed === null) return [];
  return parsePendingPlanList(parsed, target);
}

export function savePendingSetupPlan(plan: SetupPlan, opts: SetupStorePathOptions = {}): string {
  const platform = opts.platform ?? process.platform;
  const target = resolveNodeSetupPlansPath(opts);
  let existing: SetupPlan[] = [];
  try {
    existing = readPendingPlanList(target, platform);
  } catch (err: unknown) {
    if (err instanceof SetupPolicyStoreError && err.code === 'SECRET_VIOLATION') throw err;
    // Refuse symlink/invalid parent errors instead of swallowing them
    if (err instanceof SetupPolicyStoreError && /symlink|non-directory|non-regular|parent/i.test(err.message)) {
      throw err;
    }
    existing = [];
  }

  const deduped = [
    ...existing.filter((p) => p.planId !== plan.planId),
    plan,
  ].slice(-MAX_PENDING_SETUP_PLANS);

  writePrivateJsonAtomic(
    target,
    { schemaVersion: 1, updatedAt: plan.createdAt, plans: deduped },
    platform,
  );
  return target;
}

export function loadPendingSetupPlan(planId: string, opts: SetupStorePathOptions = {}): SetupPlan | null {
  const trimmed = planId.trim();
  if (!trimmed) return null;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const target = resolveNodeSetupPlansPath(opts);
  const parsed = readPrivateJsonStrict(target, platform);
  if (parsed !== null) {
    const plans = parsePendingPlanList(parsed, target);
    return plans.find((p) => p.planId === trimmed) ?? null;
  }
  if (canFallbackToLegacySetupFile(opts, env, platform)) {
    const home = resolveHomeDir({ homeDir: opts.homeDir, env, platform });
    const legacyTarget = joinPathForHost(home, '.leaf', NODE_SETUP_PLANS_FILENAME);
    if (legacyTarget !== target) {
      const legacyParsed = readPrivateJsonStrict(legacyTarget, platform);
      if (legacyParsed !== null) {
        const legacyPlans = parsePendingPlanList(legacyParsed, legacyTarget);
        return legacyPlans.find((p) => p.planId === trimmed) ?? null;
      }
    }
  }
  return null;
}
