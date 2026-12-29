// Closed v1 runtime policy types, constants, and document validators.
// Pure OSS: zero hardcoded private paths or host-specific identifiers.

import os from 'node:os';
import path from 'node:path';
import { isWindowsPathLike } from './paths.ts';
import { findSecretViolation } from './secret-guard.ts';
import { isForbiddenUploadRootPath, isSensitiveFilePath } from './security-policy.ts';

export const POLICY_SCHEMA_VERSION = 1 as const;
export const COMPACT_AT_TOKENS_MIN = 4_000;
export const COMPACT_AT_TOKENS_MAX = 400_000;
export const DREAM_EVERY_COMPACTS_MIN = 0;
export const DREAM_EVERY_COMPACTS_MAX = 100;
export const RUNNER_MAX_CONCURRENCY_MIN = 1;
export const RUNNER_MAX_CONCURRENCY_MAX = 64;
export const NODE_DISPATCH_FALLBACK_DELAY_MIN_MS = 0;
export const NODE_DISPATCH_FALLBACK_DELAY_MAX_MS = 300_000;
export const DEFAULT_NODE_DISPATCH_MODE: NodeDispatchMode = 'off';
export const DEFAULT_NODE_DISPATCH_FALLBACK_DELAY_MS = 5_000;
export const DEFAULT_NODE_DISPATCH_CANARY_ACTOR_KINDS: readonly NodeDispatchCanaryActorKind[] = ['worker'];

export type RuntimePolicySelector = 'default' | 'sticky-hrw' | 'schedule-window';
export type NodeDispatchMode = 'off' | 'shadow' | 'canary' | 'active';
export type NodeDispatchCanaryActorKind = 'root' | 'project' | 'worker' | 'command';
export type PolicyRoleName =
  | 'coordinator'
  | 'coder'
  | 'reviewer'
  | 'ui'
  | 'dream'
  | 'tool'
  | 'root'
  | 'project'
  | 'worker';
export type PolicyEffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'persistent';
export type PolicySandboxMode = 'read_only' | 'workspace_write' | 'full_access';

export interface RoleModelPolicy {
  model?: string;
  effort?: PolicyEffortLevel;
  sandboxMode?: PolicySandboxMode;
}

export type RoleModelsPolicy = Partial<Record<PolicyRoleName, RoleModelPolicy>>;

export interface NodeDispatchPolicy {
  mode?: NodeDispatchMode;
  fallbackDelayMs?: number;
  canaryActorKinds?: NodeDispatchCanaryActorKind[];
}

export interface ResolvedNodeDispatchPolicy {
  readonly mode: NodeDispatchMode;
  readonly fallbackDelayMs: number;
  readonly canaryActorKinds: readonly NodeDispatchCanaryActorKind[];
}

export interface RuntimeRoutingPolicy {
  selector?: RuntimePolicySelector;
  scheduleConfigPath?: string;
  emergencyStandbyCap?: number;
  emergencyStandbyTtlMs?: number;
  idleCacheTtlMs?: Record<string, number>;
  nodeDispatch?: NodeDispatchPolicy;
  maxAccountsPerProxy?: number;
}

export interface LeafRuntimePolicyFields {
  defaultModel?: string;
  modelMap?: Record<string, string>;
  roleModels?: RoleModelsPolicy;
  compactAtTokens?: number;
  dreamEveryCompacts?: number;
  runnerMaxConcurrency?: number;
  workFileRoots?: string[];
  /** Former settings workspaces retained for file reads only. */
  historicalWorkFileRoots?: string[];
  workPathAliases?: Record<string, string>;
  runtimePolicy?: RuntimeRoutingPolicy;
  psiThresholds?: Record<string, number>;
}

export interface LeafRuntimePolicy extends LeafRuntimePolicyFields {
  schemaVersion: 1;
  revision?: number;
  updatedAtMs?: number;
  updatedBy?: string;
}

export type PolicyPatch = {
  [K in keyof LeafRuntimePolicyFields]?: LeafRuntimePolicyFields[K] | null;
} & {
  schemaVersion?: 1;
};

export interface PolicyFieldDiff {
  readonly path: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface PolicyDiffResult {
  readonly revision: number;
  readonly changes: PolicyFieldDiff[];
  readonly current: LeafRuntimePolicy;
  readonly next: LeafRuntimePolicy;
}

export type PolicyValueSource = 'cli' | 'policy' | 'settings' | 'env' | 'default';

export interface PolicyPrecedenceSources<T> {
  readonly cliFlag?: T | undefined;
  readonly policy?: T | undefined;
  readonly settings?: T | undefined;
  readonly env?: T | undefined;
  readonly defaultValue: T;
}

export class PolicyError extends Error {
  readonly code: string;
  readonly data?: unknown;

  constructor(code: string, message: string, data?: unknown) {
    super(message);
    this.name = 'PolicyError';
    this.code = code;
    this.data = data;
  }
}

const VALID_SELECTORS = new Set<string>(['default', 'sticky-hrw', 'schedule-window']);
const VALID_NODE_DISPATCH_MODES = new Set<string>(['off', 'shadow', 'canary', 'active']);
const VALID_NODE_DISPATCH_ACTOR_KINDS = new Set<string>(['root', 'project', 'worker', 'command']);
export const ALLOWED_POLICY_ROLES = new Set<string>([
  'coordinator',
  'coder',
  'reviewer',
  'ui',
  'dream',
  'tool',
  'root',
  'project',
  'worker',
]);
const ALLOWED_ROLE_MODEL_KEYS = new Set<string>(['model', 'effort', 'sandboxMode']);
export const VALID_POLICY_EFFORTS = new Set<string>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
export const VALID_POLICY_SANDBOX_MODES = new Set<string>(['read_only', 'workspace_write', 'full_access']);

export const ALLOWED_POLICY_FIELD_KEYS = new Set<string>([
  'defaultModel',
  'modelMap',
  'roleModels',
  'compactAtTokens',
  'dreamEveryCompacts',
  'runnerMaxConcurrency',
  'workFileRoots',
  'historicalWorkFileRoots',
  'workPathAliases',
  'runtimePolicy',
  'psiThresholds',
]);

const ALLOWED_TOP_LEVEL_KEYS = new Set<string>([
  'schemaVersion',
  'revision',
  'updatedAtMs',
  'updatedBy',
  ...ALLOWED_POLICY_FIELD_KEYS,
]);

const ALLOWED_RUNTIME_POLICY_KEYS = new Set<string>([
  'selector',
  'scheduleConfigPath',
  'emergencyStandbyCap',
  'emergencyStandbyTtlMs',
  'idleCacheTtlMs',
  'nodeDispatch',
  'maxAccountsPerProxy',
]);

const ALLOWED_NODE_DISPATCH_KEYS = new Set<string>(['mode', 'fallbackDelayMs', 'canaryActorKinds']);
const ALLOWED_PSI_THRESHOLD_KEYS = new Set<string>(['cpuSomeAvg10', 'memorySomeAvg10', 'memoryFullAvg10']);
const ALLOWED_IDLE_CACHE_TTL_KEYS = new Set<string>(['coordinator', 'persistent_worker', 'ephemeral']);
export const MAP_TOP_LEVEL_KEYS = new Set<string>(['modelMap', 'workPathAliases']);
export const METADATA_KEYS = new Set<string>(['schemaVersion', 'revision', 'updatedAtMs', 'updatedBy']);
export const FORBIDDEN_PATH_SEGMENTS = new Set<string>(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, prefix: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new PolicyError(
        'POLICY_SCHEMA_ERROR',
        `Unknown property "${prefix ? `${prefix}.${key}` : key}" is forbidden by closed policy schema`,
      );
    }
  }
}

function validateNonEmptyString(val: unknown, field: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} must be a non-empty string`);
  }
  return val.trim();
}

function validateIntInRange(val: unknown, field: string, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} must be an integer between ${min} and ${max}`);
  }
  return val;
}

function validateStringRecord(val: unknown, field: string): Record<string, string> {
  if (!isPlainObject(val)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} must be a plain object of string values`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(k) || k.trim().length === 0) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} contains invalid key "${k}"`);
    }
    out[k] = validateNonEmptyString(v, `${field}.${k}`);
  }
  return out;
}

function validateNumberRecord(val: unknown, field: string, min: number, max: number): Record<string, number> {
  if (!isPlainObject(val)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} must be a plain object of numbers`);
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(k) || k.trim().length === 0) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} contains invalid key "${k}"`);
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `${field}.${k} must be a finite number between ${min} and ${max}`);
    }
    out[k] = v;
  }
  return out;
}

function validateWorkRootPath(raw: unknown, field: string, opts: { allowTilde?: boolean } = {}): string {
  const trimmed = validateNonEmptyString(raw, field);
  if (trimmed.includes('\0')) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} must not contain NUL bytes`);
  }
  let expanded = trimmed;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    if (!opts.allowTilde) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} must be an absolute path`);
    }
    expanded = path.join(os.homedir(), trimmed.slice(2));
  }
  // Choose the path syntax before normalizing. POSIX treats backslashes as
  // filename characters and its normalizer collapses the leading UNC pair.
  const windows = process.platform === 'win32' || isWindowsPathLike(expanded);
  const paths = windows ? path.win32 : path.posix;
  if (!paths.isAbsolute(expanded)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} must be an absolute path`);
  }
  const normalized = paths.normalize(expanded);
  const norm = windows && !normalized.startsWith('\\\\') ? normalized.replace(/\\/g, '/') : normalized;
  if (isForbiddenUploadRootPath(norm)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} points to forbidden system/state root "${norm}"`);
  }
  const sensitive = isSensitiveFilePath(norm);
  if (sensitive.blocked) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `${field} points to sensitive path (${sensitive.reason ?? 'policy'})`);
  }
  return norm;
}

function validateWorkPathAliases(val: unknown): Record<string, string> {
  if (!isPlainObject(val)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', 'workPathAliases must be a plain object of string values');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(k) || k.trim().length === 0) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `workPathAliases contains invalid key "${k}"`);
    }
    out[k] = validateWorkRootPath(v, `workPathAliases.${k}`, { allowTilde: true });
  }
  return out;
}

function validateRuntimePolicy(val: unknown): RuntimeRoutingPolicy {
  if (!isPlainObject(val)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', 'runtimePolicy must be a plain object');
  }
  assertAllowedKeys(val, ALLOWED_RUNTIME_POLICY_KEYS, 'runtimePolicy');
  const out: RuntimeRoutingPolicy = {};
  if (val.selector !== undefined) {
    if (typeof val.selector !== 'string' || !VALID_SELECTORS.has(val.selector)) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', 'runtimePolicy.selector must be one of: default, sticky-hrw, schedule-window');
    }
    out.selector = val.selector as RuntimePolicySelector;
  }
  if (val.scheduleConfigPath !== undefined) {
    out.scheduleConfigPath = validateWorkRootPath(val.scheduleConfigPath, 'runtimePolicy.scheduleConfigPath');
  }
  if (val.emergencyStandbyCap !== undefined) {
    out.emergencyStandbyCap = validateIntInRange(val.emergencyStandbyCap, 'runtimePolicy.emergencyStandbyCap', 1, 64);
  }
  if (val.emergencyStandbyTtlMs !== undefined) {
    if (typeof val.emergencyStandbyTtlMs !== 'number' || !Number.isFinite(val.emergencyStandbyTtlMs) || val.emergencyStandbyTtlMs < 1_000 || val.emergencyStandbyTtlMs > 86_400_000) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', 'runtimePolicy.emergencyStandbyTtlMs must be a finite number between 1000 and 86400000');
    }
    out.emergencyStandbyTtlMs = Math.floor(val.emergencyStandbyTtlMs);
  }
  if (val.idleCacheTtlMs !== undefined) {
    if (!isPlainObject(val.idleCacheTtlMs)) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', 'runtimePolicy.idleCacheTtlMs must be a plain object of numbers');
    }
    assertAllowedKeys(val.idleCacheTtlMs, ALLOWED_IDLE_CACHE_TTL_KEYS, 'runtimePolicy.idleCacheTtlMs');
    out.idleCacheTtlMs = validateNumberRecord(val.idleCacheTtlMs, 'runtimePolicy.idleCacheTtlMs', 0, 86_400_000);
  }
  if (val.nodeDispatch !== undefined) {
    if (!isPlainObject(val.nodeDispatch)) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', 'runtimePolicy.nodeDispatch must be a plain object');
    }
    assertAllowedKeys(val.nodeDispatch, ALLOWED_NODE_DISPATCH_KEYS, 'runtimePolicy.nodeDispatch');
    const nd: NodeDispatchPolicy = {};
    if (val.nodeDispatch.mode !== undefined) {
      if (typeof val.nodeDispatch.mode !== 'string' || !VALID_NODE_DISPATCH_MODES.has(val.nodeDispatch.mode)) {
        throw new PolicyError('POLICY_SCHEMA_ERROR', 'runtimePolicy.nodeDispatch.mode must be one of: off, shadow, canary, active');
      }
      nd.mode = val.nodeDispatch.mode as NodeDispatchMode;
    }
    if (val.nodeDispatch.fallbackDelayMs !== undefined) {
      nd.fallbackDelayMs = validateIntInRange(
        val.nodeDispatch.fallbackDelayMs,
        'runtimePolicy.nodeDispatch.fallbackDelayMs',
        NODE_DISPATCH_FALLBACK_DELAY_MIN_MS,
        NODE_DISPATCH_FALLBACK_DELAY_MAX_MS,
      );
    }
    if (val.nodeDispatch.canaryActorKinds !== undefined) {
      if (!Array.isArray(val.nodeDispatch.canaryActorKinds) || val.nodeDispatch.canaryActorKinds.length === 0) {
        throw new PolicyError('POLICY_SCHEMA_ERROR', 'runtimePolicy.nodeDispatch.canaryActorKinds must be a non-empty array');
      }
      const seen = new Set<NodeDispatchCanaryActorKind>();
      const kinds: NodeDispatchCanaryActorKind[] = [];
      for (let i = 0; i < val.nodeDispatch.canaryActorKinds.length; i += 1) {
        const entry = val.nodeDispatch.canaryActorKinds[i];
        if (typeof entry !== 'string' || !VALID_NODE_DISPATCH_ACTOR_KINDS.has(entry)) {
          throw new PolicyError(
            'POLICY_SCHEMA_ERROR',
            `runtimePolicy.nodeDispatch.canaryActorKinds[${i}] must be one of: root, project, worker, command`,
          );
        }
        const kind = entry as NodeDispatchCanaryActorKind;
        if (!seen.has(kind)) {
          seen.add(kind);
          kinds.push(kind);
        }
      }
      nd.canaryActorKinds = kinds;
    }
    out.nodeDispatch = nd;
  }
  if (val.maxAccountsPerProxy !== undefined) {
    out.maxAccountsPerProxy = validateIntInRange(val.maxAccountsPerProxy, 'runtimePolicy.maxAccountsPerProxy', 1, 64);
  }
  return out;
}

function validateRoleModels(val: unknown): RoleModelsPolicy {
  if (!isPlainObject(val)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', 'roleModels must be a plain object');
  }
  assertAllowedKeys(val, ALLOWED_POLICY_ROLES, 'roleModels');
  const out: RoleModelsPolicy = {};
  for (const [role, rawEntry] of Object.entries(val)) {
    if (!isPlainObject(rawEntry)) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `roleModels.${role} must be a plain object`);
    }
    assertAllowedKeys(rawEntry, ALLOWED_ROLE_MODEL_KEYS, `roleModels.${role}`);
    const entry: RoleModelPolicy = {};
    if (rawEntry.model !== undefined) {
      entry.model = validateNonEmptyString(rawEntry.model, `roleModels.${role}.model`);
    }
    if (rawEntry.effort !== undefined) {
      if (typeof rawEntry.effort !== 'string' || !VALID_POLICY_EFFORTS.has(rawEntry.effort)) {
        throw new PolicyError(
          'POLICY_SCHEMA_ERROR',
          `roleModels.${role}.effort must be one of: none, minimal, low, medium, high, xhigh, max, persistent`,
        );
      }
      entry.effort = rawEntry.effort as PolicyEffortLevel;
    }
    if (rawEntry.sandboxMode !== undefined) {
      if (typeof rawEntry.sandboxMode !== 'string' || !VALID_POLICY_SANDBOX_MODES.has(rawEntry.sandboxMode)) {
        throw new PolicyError(
          'POLICY_SCHEMA_ERROR',
          `roleModels.${role}.sandboxMode must be one of: read_only, workspace_write, full_access`,
        );
      }
      entry.sandboxMode = rawEntry.sandboxMode as PolicySandboxMode;
    }
    out[role as PolicyRoleName] = entry;
  }
  return out;
}

/** Validates a full persisted `LeafRuntimePolicy` against the closed v1 schema and secret guard. */
export function validatePolicyDocument(raw: unknown): LeafRuntimePolicy {
  if (!isPlainObject(raw)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', 'Policy document must be a JSON object');
  }
  assertAllowedKeys(raw, ALLOWED_TOP_LEVEL_KEYS, '');
  if (raw.schemaVersion !== POLICY_SCHEMA_VERSION) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `schemaVersion must be ${POLICY_SCHEMA_VERSION}, got ${JSON.stringify(raw.schemaVersion)}`);
  }

  const out: LeafRuntimePolicy = { schemaVersion: POLICY_SCHEMA_VERSION };
  if (raw.revision !== undefined) {
    if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', 'revision must be a non-negative integer');
    }
    out.revision = raw.revision;
  }
  if (raw.updatedAtMs !== undefined) {
    if (typeof raw.updatedAtMs !== 'number' || !Number.isFinite(raw.updatedAtMs) || raw.updatedAtMs < 0) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', 'updatedAtMs must be a non-negative number');
    }
    out.updatedAtMs = raw.updatedAtMs;
  }
  if (raw.updatedBy !== undefined) out.updatedBy = validateNonEmptyString(raw.updatedBy, 'updatedBy');
  if (raw.defaultModel !== undefined) out.defaultModel = validateNonEmptyString(raw.defaultModel, 'defaultModel');
  if (raw.modelMap !== undefined) out.modelMap = validateStringRecord(raw.modelMap, 'modelMap');
  if (raw.roleModels !== undefined) out.roleModels = validateRoleModels(raw.roleModels);
  if (raw.compactAtTokens !== undefined) {
    out.compactAtTokens = validateIntInRange(raw.compactAtTokens, 'compactAtTokens', COMPACT_AT_TOKENS_MIN, COMPACT_AT_TOKENS_MAX);
  }
  if (raw.dreamEveryCompacts !== undefined) {
    // Legacy policy files may still carry this retired scheduler setting. Validate
    // its shape for corruption detection, then intentionally drop it from runtime
    // policy so it cannot re-enable Dream scheduling.
    validateIntInRange(raw.dreamEveryCompacts, 'dreamEveryCompacts', DREAM_EVERY_COMPACTS_MIN, DREAM_EVERY_COMPACTS_MAX);
  }
  if (raw.runnerMaxConcurrency !== undefined) {
    out.runnerMaxConcurrency = validateIntInRange(raw.runnerMaxConcurrency, 'runnerMaxConcurrency', RUNNER_MAX_CONCURRENCY_MIN, RUNNER_MAX_CONCURRENCY_MAX);
  }
  for (const key of ['workFileRoots', 'historicalWorkFileRoots'] as const) {
    const roots = raw[key];
    if (roots === undefined) continue;
    if (!Array.isArray(roots)) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `${key} must be an array of strings`);
    }
    out[key] = roots.map((entry, idx) => validateWorkRootPath(entry, `${key}[${idx}]`));
  }
  if (raw.workPathAliases !== undefined) out.workPathAliases = validateWorkPathAliases(raw.workPathAliases);
  if (raw.runtimePolicy !== undefined) out.runtimePolicy = validateRuntimePolicy(raw.runtimePolicy);
  if (raw.psiThresholds !== undefined) {
    if (!isPlainObject(raw.psiThresholds)) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', 'psiThresholds must be a plain object of numbers');
    }
    assertAllowedKeys(raw.psiThresholds, ALLOWED_PSI_THRESHOLD_KEYS, 'psiThresholds');
    out.psiThresholds = validateNumberRecord(raw.psiThresholds, 'psiThresholds', 0, 100);
  }

  const secretHit = findSecretViolation(out);
  if (secretHit) throw new PolicyError('POLICY_SECRET_REJECTED', secretHit);
  return out;
}
