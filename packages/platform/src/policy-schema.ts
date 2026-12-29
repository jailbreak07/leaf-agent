// Closed v1 runtime policy schema, patch/diff helpers, and model/precedence resolvers.
// Pure OSS: zero hardcoded private paths or host-specific identifiers.

import { findSecretViolation } from './secret-guard.ts';
import {
  ALLOWED_POLICY_FIELD_KEYS,
  ALLOWED_POLICY_ROLES,
  DEFAULT_NODE_DISPATCH_CANARY_ACTOR_KINDS,
  DEFAULT_NODE_DISPATCH_FALLBACK_DELAY_MS,
  DEFAULT_NODE_DISPATCH_MODE,
  FORBIDDEN_PATH_SEGMENTS,
  MAP_TOP_LEVEL_KEYS,
  METADATA_KEYS,
  NODE_DISPATCH_FALLBACK_DELAY_MAX_MS,
  NODE_DISPATCH_FALLBACK_DELAY_MIN_MS,
  POLICY_SCHEMA_VERSION,
  PolicyError,
  VALID_POLICY_EFFORTS,
  VALID_POLICY_SANDBOX_MODES,
  isPlainObject,
  validatePolicyDocument,
  type LeafRuntimePolicy,
  type NodeDispatchMode,
  type PolicyEffortLevel,
  type PolicyFieldDiff,
  type PolicyPatch,
  type PolicyPrecedenceSources,
  type PolicyRoleName,
  type PolicySandboxMode,
  type PolicyValueSource,
  type ResolvedNodeDispatchPolicy,
  type RoleModelPolicy,
} from './policy-schema-validation.ts';

export {
  ALLOWED_POLICY_ROLES,
  COMPACT_AT_TOKENS_MAX,
  COMPACT_AT_TOKENS_MIN,
  DEFAULT_NODE_DISPATCH_CANARY_ACTOR_KINDS,
  DEFAULT_NODE_DISPATCH_FALLBACK_DELAY_MS,
  DEFAULT_NODE_DISPATCH_MODE,
  DREAM_EVERY_COMPACTS_MAX,
  DREAM_EVERY_COMPACTS_MIN,
  NODE_DISPATCH_FALLBACK_DELAY_MAX_MS,
  NODE_DISPATCH_FALLBACK_DELAY_MIN_MS,
  POLICY_SCHEMA_VERSION,
  PolicyError,
  RUNNER_MAX_CONCURRENCY_MAX,
  RUNNER_MAX_CONCURRENCY_MIN,
  VALID_POLICY_EFFORTS,
  VALID_POLICY_SANDBOX_MODES,
  validatePolicyDocument,
  type LeafRuntimePolicy,
  type LeafRuntimePolicyFields,
  type NodeDispatchCanaryActorKind,
  type NodeDispatchMode,
  type NodeDispatchPolicy,
  type PolicyDiffResult,
  type PolicyEffortLevel,
  type PolicyFieldDiff,
  type PolicyPatch,
  type PolicyPrecedenceSources,
  type PolicyRoleName,
  type PolicySandboxMode,
  type PolicyValueSource,
  type ResolvedNodeDispatchPolicy,
  type RoleModelPolicy,
  type RoleModelsPolicy,
  type RuntimePolicySelector,
  type RuntimeRoutingPolicy,
} from './policy-schema-validation.ts';

/** Precedence helper: CLI flag > policy.json > settings.json > LEAF_* env > compiled default. */
export function resolvePolicyValue<T>(sources: PolicyPrecedenceSources<T>): { value: T; source: PolicyValueSource } {
  if (sources.cliFlag !== undefined) return { value: sources.cliFlag, source: 'cli' };
  if (sources.policy !== undefined) return { value: sources.policy, source: 'policy' };
  if (sources.settings !== undefined) return { value: sources.settings, source: 'settings' };
  if (sources.env !== undefined) return { value: sources.env, source: 'env' };
  return { value: sources.defaultValue, source: 'default' };
}

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

function stripMetadata(policy: LeafRuntimePolicy): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(policy)) {
    if (!METADATA_KEYS.has(k) && v !== undefined) out[k] = deepClone(v);
  }
  return out;
}

function hasNullLeaf(val: Record<string, unknown>): boolean {
  for (const v of Object.values(val)) {
    if (v === null) return true;
    if (isPlainObject(v) && hasNullLeaf(v)) return true;
  }
  return false;
}

function mergePatchObject(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(k)) throw new PolicyError('POLICY_SCHEMA_ERROR', `Forbidden property key "${k}"`);
    if (v === null || v === undefined) {
      delete out[k];
      continue;
    }
    if (isPlainObject(v)) {
      const baseChild = isPlainObject(out[k]) ? (out[k] as Record<string, unknown>) : {};
      const mergedChild = mergePatchObject(baseChild, v);
      if (Object.keys(mergedChild).length === 0 && hasNullLeaf(v)) {
        delete out[k];
      } else {
        out[k] = mergedChild;
      }
    } else {
      out[k] = deepClone(v);
    }
  }
  return out;
}

export function parsePolicyDotPath(dotPath: string): string[] {
  const trimmed = dotPath.trim();
  if (!trimmed) throw new PolicyError('POLICY_SCHEMA_ERROR', 'Policy path must be non-empty');
  const firstDot = trimmed.indexOf('.');
  if (firstDot !== -1) {
    const topKey = trimmed.slice(0, firstDot);
    if (MAP_TOP_LEVEL_KEYS.has(topKey)) {
      const mapKey = trimmed.slice(firstDot + 1);
      if (!mapKey || FORBIDDEN_PATH_SEGMENTS.has(mapKey)) {
        throw new PolicyError('POLICY_SCHEMA_ERROR', `Invalid policy path "${dotPath}"`);
      }
      return [topKey, mapKey];
    }
  }
  const segments = trimmed.split('.');
  for (const seg of segments) {
    if (!seg || FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `Invalid policy path "${dotPath}"`);
    }
  }
  if (!ALLOWED_POLICY_FIELD_KEYS.has(segments[0]!)) {
    throw new PolicyError('POLICY_SCHEMA_ERROR', `Unknown policy path "${dotPath}" (top-level key "${segments[0]}" is not allowed)`);
  }
  return segments;
}

function unsetDotPathInPlace(root: Record<string, unknown>, dotPath: string): void {
  const segments = parsePolicyDotPath(dotPath);
  const stack: Array<{ obj: Record<string, unknown>; key: string }> = [];
  let cursor: Record<string, unknown> = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const next = cursor[seg];
    if (next === undefined) return;
    if (!isPlainObject(next)) {
      throw new PolicyError(
        'POLICY_SCHEMA_ERROR',
        `Cannot traverse non-object property "${segments.slice(0, i + 1).join('.')}" while unsetting "${dotPath}"`,
      );
    }
    stack.push({ obj: cursor, key: seg });
    cursor = next;
  }
  delete cursor[segments[segments.length - 1]!];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const { obj, key } = stack[i]!;
    const child = obj[key];
    if (isPlainObject(child) && Object.keys(child).length === 0) delete obj[key];
  }
}

export function buildPolicyPatchFromPath(
  dotPath: string,
  value: unknown,
  opts: { unset?: boolean } = {},
): PolicyPatch {
  const segments = parsePolicyDotPath(dotPath);
  const root: Record<string, unknown> = {};
  let cursor = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const next: Record<string, unknown> = {};
    cursor[segments[i]!] = next;
    cursor = next;
  }
  cursor[segments[segments.length - 1]!] = opts.unset ? null : value;
  return root as PolicyPatch;
}

export function applyPolicyPatch(
  base: LeafRuntimePolicy,
  patch: PolicyPatch | Record<string, unknown>,
  opts: { mode?: 'merge' | 'replace'; unsetPaths?: readonly string[] } = {},
): LeafRuntimePolicy {
  if (!isPlainObject(patch)) throw new PolicyError('POLICY_SCHEMA_ERROR', 'Policy patch must be a plain object');
  for (const key of Object.keys(patch)) {
    if (key === 'schemaVersion') {
      if (patch.schemaVersion !== POLICY_SCHEMA_VERSION) {
        throw new PolicyError('POLICY_SCHEMA_ERROR', `schemaVersion must be ${POLICY_SCHEMA_VERSION}`);
      }
      continue;
    }
    if (!ALLOWED_POLICY_FIELD_KEYS.has(key)) {
      throw new PolicyError('POLICY_SCHEMA_ERROR', `Unknown property "${key}" is forbidden by closed policy schema`);
    }
  }
  const secretInPatch = findSecretViolation(patch);
  if (secretInPatch) throw new PolicyError('POLICY_SECRET_REJECTED', secretInPatch);

  const cleanPatch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k !== 'schemaVersion') cleanPatch[k] = v;
  }
  const merged = opts.mode === 'replace'
    ? mergePatchObject({}, cleanPatch)
    : mergePatchObject(stripMetadata(base), cleanPatch);
  if (opts.unsetPaths) {
    for (const p of opts.unsetPaths) unsetDotPathInPlace(merged, p);
  }
  return validatePolicyDocument({ schemaVersion: POLICY_SCHEMA_VERSION, ...merged });
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return keysA.length === keysB.length && keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

export function diffPolicies(current: LeafRuntimePolicy, next: LeafRuntimePolicy): PolicyFieldDiff[] {
  const changes: PolicyFieldDiff[] = [];
  const compare = (a: unknown, b: unknown, prefix: string): void => {
    if (deepEqual(a, b)) return;
    if (isPlainObject(a) && isPlainObject(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        compare(a[key], b[key], prefix ? `${prefix}.${key}` : key);
      }
      return;
    }
    if (isPlainObject(a) && b === undefined) {
      const keys = Object.keys(a).sort();
      if (keys.length === 0) { changes.push({ path: prefix, before: a, after: undefined }); return; }
      for (const key of keys) compare(a[key], undefined, prefix ? `${prefix}.${key}` : key);
      return;
    }
    if (a === undefined && isPlainObject(b)) {
      const keys = Object.keys(b).sort();
      if (keys.length === 0) { changes.push({ path: prefix, before: undefined, after: b }); return; }
      for (const key of keys) compare(undefined, b[key], prefix ? `${prefix}.${key}` : key);
      return;
    }
    changes.push({
      path: prefix,
      before: a === undefined ? undefined : deepClone(a),
      after: b === undefined ? undefined : deepClone(b),
    });
  };
  compare(stripMetadata(current), stripMetadata(next), '');
  return changes;
}

/** Resolves a model string using `policy.modelMap` / `policy.defaultModel` with env fallback. */
export function resolveModelFromPolicyAndEnv(
  rawModel: string | null | undefined,
  policy: LeafRuntimePolicy | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  fallbackDefault = '',
): string {
  const trimmed = rawModel?.trim() || '';
  if (trimmed.startsWith('delegate:')) return trimmed;

  const applyMap = (map: Record<string, unknown> | undefined): string | null => {
    if (!map) return null;
    if (trimmed && Object.prototype.hasOwnProperty.call(map, trimmed)) {
      const exact = map[trimmed];
      if (typeof exact === 'string' && exact.trim()) return exact.trim();
    }
    for (const [pat, target] of Object.entries(map)) {
      if (pat.endsWith('*') && pat !== '*' && typeof target === 'string' && target.trim() && trimmed.startsWith(pat.slice(0, -1))) {
        return target.trim();
      }
    }
    if (Object.prototype.hasOwnProperty.call(map, '*')) {
      const wild = map['*'];
      if (typeof wild === 'string' && wild.trim()) return wild.trim();
    }
    return null;
  };

  const fromPolicyMap = applyMap(policy?.modelMap);
  if (fromPolicyMap) return fromPolicyMap;

  if (trimmed === '' && policy?.defaultModel?.trim()) {
    return policy.defaultModel.trim();
  }

  if (policy?.modelMap === undefined) {
    const rawEnvMap = env.LEAF_MODEL_MAP_JSON?.trim();
    if (rawEnvMap) {
      try {
        const parsed = JSON.parse(rawEnvMap) as unknown;
        if (isPlainObject(parsed)) {
          const fromEnvMap = applyMap(parsed);
          if (fromEnvMap) return fromEnvMap;
        }
      } catch {
        // ignore malformed LEAF_MODEL_MAP_JSON
      }
    }
  }
  return trimmed || policy?.defaultModel?.trim() || env.LEAF_DEFAULT_MODEL?.trim() || fallbackDefault;
}

export interface ResolvedActorRoleModelPolicy extends RoleModelPolicy {
  readonly role: PolicyRoleName;
}

export function normalizePolicyRoleName(raw: unknown): PolicyRoleName | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  return ALLOWED_POLICY_ROLES.has(norm) ? (norm as PolicyRoleName) : undefined;
}

export function normalizePolicyEffort(raw: unknown): PolicyEffortLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  return VALID_POLICY_EFFORTS.has(norm) ? (norm as PolicyEffortLevel) : undefined;
}

export function normalizePolicySandboxMode(raw: unknown): PolicySandboxMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  return VALID_POLICY_SANDBOX_MODES.has(norm) ? (norm as PolicySandboxMode) : undefined;
}

/**
 * Enforces sandbox mode precedence while ensuring `read_only` from either role policy
 * or explicit caller is NEVER silently relaxed to a more permissive mode.
 */
export function clampSandboxModeWithRolePolicy(
  requestedSandboxMode: PolicySandboxMode | null | undefined,
  roleSandboxMode: PolicySandboxMode | null | undefined,
): PolicySandboxMode | undefined {
  const reqNorm = normalizePolicySandboxMode(requestedSandboxMode);
  const roleNorm = normalizePolicySandboxMode(roleSandboxMode);
  if (roleNorm === 'read_only' || reqNorm === 'read_only') {
    return 'read_only';
  }
  return reqNorm ?? roleNorm ?? undefined;
}

/** Looks up role-specific model/effort/sandboxMode defaults from `policy.roleModels`. */
export function resolveRoleModelPolicy(
  policy: LeafRuntimePolicy | null | undefined,
  role: PolicyRoleName | (string & {}) | null | undefined,
): RoleModelPolicy | undefined {
  const normalized = normalizePolicyRoleName(role);
  if (!normalized) return undefined;
  return policy?.roleModels?.[normalized];
}

/**
 * Resolves ordered candidate policy roles for an actor (most specific first):
 * - Explicit `role` (when valid) takes top priority, with safe structural fallbacks
 *   (`root|project -> coordinator`, `worker -> coder`, `dream -> tool`, `reviewer|ui -> worker`).
 * - Otherwise inferred from `actor.kind` / `dream-*` worker identity.
 */
export function resolveActorPolicyRoles(
  actor?: { readonly id?: string | null; readonly kind?: string | null } | null,
  explicitRole?: PolicyRoleName | (string & {}) | null,
): PolicyRoleName[] {
  const roles: PolicyRoleName[] = [];
  const push = (r: PolicyRoleName | undefined) => {
    if (r && !roles.includes(r)) roles.push(r);
  };

  const explicit = normalizePolicyRoleName(explicitRole);
  if (explicit) {
    push(explicit);
    if (explicit === 'root' || explicit === 'project') {
      push('coordinator');
    } else if (explicit === 'worker') {
      push('coder');
    } else if (explicit === 'dream') {
      push('tool');
    } else if (explicit === 'reviewer' || explicit === 'ui') {
      push('worker');
    }
    return roles;
  }

  const kind = typeof actor?.kind === 'string' ? actor.kind.trim().toLowerCase() : '';
  const actorId = typeof actor?.id === 'string' ? actor.id.trim().toLowerCase() : '';
  if (kind === 'root') {
    push('root');
    push('coordinator');
  } else if (kind === 'project') {
    push('project');
    push('coordinator');
  } else if (kind === 'worker') {
    if (actorId.startsWith('dream-')) {
      push('dream');
      push('tool');
    } else {
      push('worker');
      push('coder');
    }
  } else {
    push(normalizePolicyRoleName(kind));
  }
  return roles;
}

/**
 * Resolves the effective `roleModels` policy for an actor/role by querying
 * `resolveRoleModelPolicy(policy, candidate)` across `resolveActorPolicyRoles(...)`.
 */
export function resolveActorRoleModelPolicy(
  policy: LeafRuntimePolicy | null | undefined,
  actor?: { readonly id?: string | null; readonly kind?: string | null } | null,
  explicitRole?: PolicyRoleName | (string & {}) | null,
): ResolvedActorRoleModelPolicy | undefined {
  if (!policy?.roleModels) return undefined;
  const candidates = resolveActorPolicyRoles(actor, explicitRole);
  let matchedRole: PolicyRoleName | undefined;
  let model: string | undefined;
  let effort: PolicyEffortLevel | undefined;
  let sandboxMode: PolicySandboxMode | undefined;

  for (const candidate of candidates) {
    const entry = resolveRoleModelPolicy(policy, candidate);
    if (!entry) continue;
    if (!matchedRole) matchedRole = candidate;
    if (model === undefined && entry.model !== undefined) model = entry.model;
    if (effort === undefined && entry.effort !== undefined) effort = entry.effort;
    if (sandboxMode === undefined && entry.sandboxMode !== undefined) sandboxMode = entry.sandboxMode;
  }

  if (!matchedRole) return undefined;
  return {
    role: matchedRole,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
  };
}

/** Resolves effective node-dispatch rollout settings with safe defaults (mode='off', fallbackDelayMs=5000). */
export function resolveNodeDispatchPolicy(
  policy: LeafRuntimePolicy | null | undefined,
  opts: { env?: NodeJS.ProcessEnv; fallbackDelayMsOverride?: number } = {},
): ResolvedNodeDispatchPolicy {
  const nd = policy?.runtimePolicy?.nodeDispatch;
  const mode: NodeDispatchMode = nd?.mode ?? DEFAULT_NODE_DISPATCH_MODE;
  const env = opts.env ?? process.env;
  let envFallback: number | undefined;
  const rawEnv = env.LEAF_RUNNER_FALLBACK_DELAY_MS?.trim();
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (Number.isSafeInteger(parsed) && parsed >= NODE_DISPATCH_FALLBACK_DELAY_MIN_MS) {
      envFallback = Math.min(NODE_DISPATCH_FALLBACK_DELAY_MAX_MS, parsed);
    }
  }
  const rawOverride = opts.fallbackDelayMsOverride;
  const validOverride =
    typeof rawOverride === 'number' && Number.isFinite(rawOverride) && rawOverride >= NODE_DISPATCH_FALLBACK_DELAY_MIN_MS
      ? Math.min(NODE_DISPATCH_FALLBACK_DELAY_MAX_MS, Math.floor(rawOverride))
      : undefined;
  const fallbackDelayMs =
    validOverride ?? nd?.fallbackDelayMs ?? envFallback ?? DEFAULT_NODE_DISPATCH_FALLBACK_DELAY_MS;
  const canaryActorKinds =
    nd?.canaryActorKinds && nd.canaryActorKinds.length > 0
      ? nd.canaryActorKinds
      : DEFAULT_NODE_DISPATCH_CANARY_ACTOR_KINDS;
  return { mode, fallbackDelayMs, canaryActorKinds };
}
