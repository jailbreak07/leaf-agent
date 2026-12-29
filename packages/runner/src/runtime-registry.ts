// Execution-side OSS multi-runtime registry, selector SPI, reactive 429/403 state machine,
// immutable fatal-halt sentinels, and protocol-clean aggregate capability projection.
// Control Plane (@leaf/kernel) remains 100% blind to multi-runtime internals.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isContainedRelativePath } from '../../platform/src/index.ts';
import { RuntimeCapacity, type RuntimeReservation } from './runtime-capacity.ts';
import { resolveCredentialSyncPaths } from './credential-lock.ts';
import { validateRuntimeIsolation } from './local-runtime-env.ts';
import { errorMessage, extractFsErrnoCode, getErrnoCode } from './runner-primitives.ts';
import { loadRuntimeSelectorPolicyImpl, type LoadRuntimeSelectorPolicyOptions } from './runtime-policy-loader.ts';
import {
  AUTH_PROBATION_WINDOW_MS,
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  COOLDOWN_LADDER_MS,
  DEFAULT_ALL_AUTH_REPROBE_INTERVAL_MS,
  DEFAULT_AUTH_ALERT_DEDUP_MS,
  DEFAULT_AUTH_PROBATION_COOLDOWN_MS,
  DEFAULT_AUTH_QUARANTINE_MS,
  DEFAULT_RUNTIME_MAX_CONCURRENCY,
  DefaultFirstEnabledPolicy,
  HALF_OPEN_PROBE_MAX_CONCURRENCY,
  MAX_AUTH_QUARANTINE_MS,
  MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
  MIN_RUNTIME_VENDOR_RETRY_AFTER_MS,
  ROOT_RESERVED_OVERFLOW_SLOTS,
  StickyWeightedRendezvousPolicy,
  effectiveRuntimeMaxConcurrency,
  getBaseSlotMaxConcurrency,
  getEffectiveSlotMaxConcurrency,
  isHalfOpenProbeSnapshot,
  normalizeModelFamily,
  projectAggregateCapabilities,
  projectSnapshotForActor,
  projectSnapshotForModelFamily,
  type CredentialObservation,
  type ModelFamilyCooldownState,
  type ModelFamilyUnavailableState,
  type RecordModelUnavailableResult,
  type RecordAccountFatal403Result,
  type RecordAuthExpiredResult,
  type RecordAuthProbationResult,
  type RecordRateLimit429Result,
  type RedactedRuntimeTelemetry,
  type RuntimeAcquireResult,
  type RuntimeCapability,
  type RuntimeLeaseOutcome,
  type RuntimeLeaseSettlement,
  type RuntimeOperationalState,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeRegistryChangeKind,
  type RuntimeRegistryOptions,
  type RuntimeRegistryStateChangeEvent,
  type RuntimeSelectionContext,
  type RuntimeSelectionOutcome,
  type RuntimeSelectorPolicy,
  type RuntimeSnapshot,
} from './runtime-registry-policies.ts';
import {
  HALT_SENTINEL_PREFIX,
  LOCKS_DIR_NAME,
  STATE_FILE_NAME,
  STATE_LOCK_NAME,
  applyMutationOpsToPersistedState,
  createRuntimeFaultId,
  getStateFileSignature,
  loadPersistedRuntimeStates,
  persistRuntimeStateWithLock,
  readPersistedRuntimeStateSync,
  sanitizeFileSegment,
  syncImmutableHaltSentinels,
  writeFileAtomic,
  type MutableFamilyCooldownState,
  type MutableModelUnavailableState,
  type MutableRuntimeState,
  type PersistedRuntimeStateEntry,
  type RuntimeStateMutationOp,
} from './runtime-registry-store.ts';

export {
  AUTH_PROBATION_WINDOW_MS,
  CO_DUTY_FAILOVER_RETRY_AFTER_MS,
  COOLDOWN_LADDER_MS,
  DEFAULT_ALL_AUTH_REPROBE_INTERVAL_MS,
  DEFAULT_AUTH_ALERT_DEDUP_MS,
  DEFAULT_AUTH_PROBATION_COOLDOWN_MS,
  DEFAULT_AUTH_QUARANTINE_MS,
  DEFAULT_RUNTIME_MAX_CONCURRENCY,
  DefaultFirstEnabledPolicy,
  HALF_OPEN_PROBE_MAX_CONCURRENCY,
  MAX_AUTH_QUARANTINE_MS,
  MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
  MIN_RUNTIME_VENDOR_RETRY_AFTER_MS,
  ROOT_RESERVED_OVERFLOW_SLOTS,
  StickyWeightedRendezvousPolicy,
  classifyUnavailableSnapshots,
  effectiveRuntimeMaxConcurrency,
  getBaseSlotMaxConcurrency,
  getEffectiveSlotMaxConcurrency,
  isHalfOpenProbeSnapshot,
  isRootInteractiveActor,
  normalizeModelFamily,
  profilesFromParsedLocalRuntimes,
  projectSnapshotForModelFamily,
  resolveRuntimeModelFamily,
  selectWeightedBoundedLoadHrw,
  selectLeastLoadedRuntime,
  uniform01Sha256,
  type ActorRoleClass,
  type CredentialObservation,
  type CredentialObservationKind,
  type KnownModelFamily,
  type ModelFamilyCooldownState,
  type ModelFamilyUnavailableState,
  type RecordModelUnavailableResult,
  type RecordAccountFatal403Result,
  type RecordAuthExpiredResult,
  type RecordAuthProbationResult,
  type RecordRateLimit429Result,
  type RedactedRuntimeEntryTelemetry,
  type RedactedRuntimeTelemetry,
  type RuntimeAcquireResult,
  type RuntimeCapability,
  type RuntimeHealth,
  type RuntimeLease,
  type RuntimeLeaseOutcome,
  type RuntimeLeaseSettlement,
  type RuntimeOperationalState,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeRegistryChangeKind,
  type RuntimeRegistryOptions,
  type RuntimeRegistryStateChangeEvent,
  type RuntimeSelectionContext,
  type RuntimeSelectionOutcome,
  type RuntimeSelectionReason,
  type RuntimeSelectorPolicy,
  type RuntimeSnapshot,
} from './runtime-registry-policies.ts';

export interface CredentialProbeFsOps {
  readonly realpathSync: typeof fs.realpathSync;
  readonly lstatSync: typeof fs.lstatSync;
  readonly statSync: typeof fs.statSync;
  readonly accessSync: typeof fs.accessSync;
  readonly readFileSync?: typeof fs.readFileSync;
}

const DEFAULT_CREDENTIAL_PROBE_FS: CredentialProbeFsOps = {
  realpathSync: fs.realpathSync,
  lstatSync: fs.lstatSync,
  statSync: fs.statSync,
  accessSync: fs.accessSync,
  readFileSync: fs.readFileSync,
};

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && rel !== '.' && isContainedRelativePath(rel);
}

function normalizeSafeRelativeCredentialPath(rawRel: string): string | null {
  const trimmed = rawRel.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..')) return null;
  const normalized = path.posix.normalize(trimmed.replaceAll('\\', '/'));
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  return normalized;
}

function buildCredentialObservationSignature(entries: readonly string[]): string {
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex');
}

/**
 * Passive local filesystem observation for explicitly configured `credentialSyncPaths`
 * inside a runtime's `seedHomeDir` (from `profile.credentialSyncPaths` or `LEAF_CREDENTIAL_SYNC_PATHS`).
 * - Returns `{ kind: 'unconfigured' }` when no valid explicit `credentialSyncPaths` are configured.
 * - Rejects absolute paths, `..` traversal, and symlink escapes outside `seedHomeDir`.
 * - Explicitly distinguishes `{ kind: 'absent' }` (`ENOENT`) from `{ kind: 'unreadable' }` (`EACCES`/`EIO`/etc.).
 * - Tracks per-file mtimes and a deterministic non-sensitive signature so updates to ANY file in a
 *   multi-file seed dir are detected even when another file has a strictly newer mtime.
 * - Zero background polling, zero network calls, zero CLI execution.
 */
export function probeSeedCredentialObservation(
  profile: RuntimeProfile,
  env?: NodeJS.ProcessEnv,
  fsOps: CredentialProbeFsOps = DEFAULT_CREDENTIAL_PROBE_FS,
): CredentialObservation {
  const seedDir = profile.seedHomeDir?.trim();
  if (!seedDir) return { kind: 'unconfigured' };
  const rawPaths = resolveCredentialSyncPaths(profile.credentialSyncPaths, env, profile.agentType);
  if (rawPaths.length === 0) return { kind: 'unconfigured' };

  const uniqueRelPaths = [
    ...new Set(
      rawPaths
        .map(normalizeSafeRelativeCredentialPath)
        .filter((p): p is string => p !== null),
    ),
  ].sort();
  if (uniqueRelPaths.length === 0) return { kind: 'unconfigured' };

  const resolvedSeed = path.resolve(seedDir);
  let seedRoot = resolvedSeed;
  try {
    seedRoot = fsOps.realpathSync(resolvedSeed);
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT') {
      return { kind: 'absent', configuredCount: uniqueRelPaths.length };
    }
    const sigEntries = uniqueRelPaths.map((rel) => `${rel}:unreadable:${code}`);
    return {
      kind: 'unreadable',
      configuredCount: uniqueRelPaths.length,
      unreadablePaths: uniqueRelPaths,
      errorCodes: [code],
      signature: buildCredentialObservationSignature(sigEntries),
    };
  }

  let validPaths = 0;
  let maxMtimeMs = Number.NEGATIVE_INFINITY;
  const fileMtimesMs: Record<string, number> = {};
  const fileHashes: Record<string, string> = {};
  const unreadablePaths: string[] = [];
  const errorCodeSet = new Set<string>();
  const sigEntries: string[] = [];

  for (const relPosix of uniqueRelPaths) {
    const target = path.resolve(seedRoot, ...relPosix.split('/'));
    if (!isStrictlyInsideDir(seedRoot, target)) continue;

    const relParts = path.relative(seedRoot, target).split(path.sep).filter(Boolean);
    let current = seedRoot;
    let invalid = false;
    let absent = false;
    let unreadableCode: string | null = null;

    for (const part of relParts) {
      current = path.join(current, part);
      let lst: fs.Stats;
      try {
        lst = fsOps.lstatSync(current);
      } catch (err) {
        const code = extractFsErrnoCode(err);
        if (code === 'ENOENT') {
          absent = true;
        } else {
          unreadableCode = code;
        }
        break;
      }
      if (lst.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = fsOps.realpathSync(current);
        } catch (err) {
          const code = extractFsErrnoCode(err);
          if (code === 'EACCES' || code === 'EPERM' || code === 'EIO') {
            unreadableCode = code;
          } else {
            invalid = true;
          }
          break;
        }
        if (!isStrictlyInsideDir(seedRoot, resolved)) {
          invalid = true;
          break;
        }
      }
    }

    if (invalid) continue;
    validPaths += 1;

    if (unreadableCode !== null) {
      unreadablePaths.push(relPosix);
      errorCodeSet.add(unreadableCode);
      sigEntries.push(`${relPosix}:unreadable:${unreadableCode}`);
      continue;
    }
    if (absent) {
      sigEntries.push(`${relPosix}:absent`);
      continue;
    }

    try {
      const st = fsOps.statSync(target);
      fsOps.accessSync(target, fs.constants.R_OK);
      if (!Number.isFinite(st.mtimeMs)) {
        unreadablePaths.push(relPosix);
        errorCodeSet.add('INVALID_MTIME');
        sigEntries.push(`${relPosix}:unreadable:INVALID_MTIME`);
        continue;
      }
      let fileHash: string | undefined;
      if (typeof fsOps.readFileSync === 'function' && st.isFile()) {
        const content = fsOps.readFileSync(target);
        fileHash = crypto.createHash('sha256').update(content).digest('hex');
        fileHashes[relPosix] = fileHash;
      }
      fileMtimesMs[relPosix] = st.mtimeMs;
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      sigEntries.push(fileHash ? `${relPosix}:present:${st.mtimeMs}:${fileHash}` : `${relPosix}:present:${st.mtimeMs}`);
    } catch (err) {
      const code = extractFsErrnoCode(err);
      if (code === 'ENOENT') {
        sigEntries.push(`${relPosix}:absent`);
      } else {
        unreadablePaths.push(relPosix);
        errorCodeSet.add(code);
        sigEntries.push(`${relPosix}:unreadable:${code}`);
      }
    }
  }

  if (validPaths === 0) return { kind: 'unconfigured' };

  const signature = buildCredentialObservationSignature(sigEntries);
  const presentKeys = Object.keys(fileMtimesMs);
  const hasFileHashes = Object.keys(fileHashes).length > 0;

  if (unreadablePaths.length > 0) {
    return {
      kind: 'unreadable',
      configuredCount: validPaths,
      unreadablePaths,
      errorCodes: [...errorCodeSet].sort(),
      ...(presentKeys.length > 0 ? { fileMtimesMs } : {}),
      ...(hasFileHashes ? { fileHashes } : {}),
      signature,
    };
  }
  if (presentKeys.length === 0) {
    return { kind: 'absent', configuredCount: validPaths };
  }
  return {
    kind: 'present',
    configuredCount: validPaths,
    fileMtimesMs,
    ...(hasFileHashes ? { fileHashes } : {}),
    signature,
    maxMtimeMs,
  };
}

function buildCombinedSeedHash(obs: CredentialObservation): string | null {
  if (obs.kind !== 'present' || !obs.fileHashes) return null;
  const keys = Object.keys(obs.fileHashes).sort();
  if (keys.length === 0) return null;
  const h = crypto.createHash('sha256');
  for (const k of keys) {
    h.update(k);
    h.update('\0');
    h.update(obs.fileHashes[k]!);
    h.update('\n');
  }
  return h.digest('hex');
}

function hasSeedCredentialUpdated(
  baselineObs: CredentialObservation | undefined,
  baselineMtimeMs: number | null,
  quarantinedAt: number | null,
  currentObs: CredentialObservation,
  baselineSeedHash?: string | null,
): boolean {
  if (currentObs.kind !== 'present') return false;
  if (baselineObs) {
    switch (baselineObs.kind) {
      case 'present': {
        for (const [relPath, curMtime] of Object.entries(currentObs.fileMtimesMs)) {
          const prevMtime = baselineObs.fileMtimesMs[relPath];
          const prevHash = baselineObs.fileHashes?.[relPath];
          const curHash = currentObs.fileHashes?.[relPath];
          if (prevMtime !== undefined) {
            if (curMtime > prevMtime) return true;
            if (prevHash !== undefined && curHash !== undefined && curHash !== prevHash) return true;
          } else if (curMtime > 0) {
            return true;
          }
        }
        return false;
      }
      case 'absent':
        return currentObs.maxMtimeMs > 0;
      case 'unreadable': {
        const floorMs = quarantinedAt ?? 0;
        for (const [relPath, curMtime] of Object.entries(currentObs.fileMtimesMs)) {
          const prevMtime = baselineObs.fileMtimesMs?.[relPath];
          const prevHash = baselineObs.fileHashes?.[relPath];
          const curHash = currentObs.fileHashes?.[relPath];
          if (prevMtime !== undefined) {
            if (curMtime > prevMtime) return true;
            if (prevHash !== undefined && curHash !== undefined && curHash !== prevHash) return true;
          } else if (curMtime > floorMs || curMtime > 0) {
            return true;
          }
        }
        return false;
      }
      case 'unconfigured':
        return currentObs.maxMtimeMs > (quarantinedAt ?? 0);
    }
  }
  const currentCombinedHash = buildCombinedSeedHash(currentObs);
  if (baselineSeedHash && currentCombinedHash && currentCombinedHash !== baselineSeedHash) {
    return true;
  }
  if (baselineMtimeMs !== null) {
    return currentObs.maxMtimeMs > baselineMtimeMs;
  }
  return currentObs.maxMtimeMs > (quarantinedAt ?? 0);
}

export class RuntimeRegistry {
  private readonly profiles: readonly RuntimeProfile[];
  private readonly profileById = new Map<string, RuntimeProfile>();
  private readonly states = new Map<string, MutableRuntimeState>();
  private policy: RuntimeSelectorPolicy;
  private readonly fallbackPolicy = new DefaultFirstEnabledPolicy();
  private readonly dataDir?: string;
  private readonly capacity?: RuntimeCapacity;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly onAlert?: (alert: RuntimeRegistryAlert) => void;
  private readonly stateChangeListeners = new Set<(event: RuntimeRegistryStateChangeEvent) => void>();
  private lastLocksDirMtimeMs = -1;
  private lastStateFileSig: string | null = null;
  private lastCommittedStateRev = 0;
  private persistInFlight = false;
  private pendingPersist = false;
  private inFlightBatchOps: RuntimeStateMutationOp[] = [];
  private pendingOps: RuntimeStateMutationOp[] = [];
  private persistChain: Promise<void> = Promise.resolve();
  private persistErrorCount = 0;
  private lastPersistErrorAt: number | null = null;
  private lastPersistErrorCode: string | null = null;
  /** Monotonic local marker for equal-ms acquisitions used by fresh-slot rotation. */
  private lastAcquireMarkerMs = 0;
  private readonly authQuarantineSeedObservations = new Map<string, CredentialObservation>();
  private readonly lastCredentialObservations = new Map<string, CredentialObservation>();
  private readonly authPoolExhaustedAlertedByAgent = new Set<string>();
  private readonly lastAllAuthReprobeAtByAgent = new Map<string, number>();
  private readonly allAuthReprobeIntervalMs: number;
  private readonly authProbations = new Map<
    string,
    { strikes: number; firstAtMs: number; lastAtMs: number; probationUntilMs: number; actorIds: Set<string> }
  >();
  private healthGeneration = 0;
  private deferredNotificationQueue: Array<() => void> | null = null;

  constructor(opts: RuntimeRegistryOptions) {
    this.env = opts.env;
    this.now = opts.now ?? Date.now;
    this.onAlert = opts.onAlert;
    if (opts.onStateChange) this.stateChangeListeners.add(opts.onStateChange);
    this.dataDir = opts.dataDir ? path.resolve(opts.dataDir) : undefined;
    this.policy = opts.policy ?? new StickyWeightedRendezvousPolicy();
    this.allAuthReprobeIntervalMs =
      typeof opts.allAuthReprobeIntervalMs === 'number' &&
      Number.isFinite(opts.allAuthReprobeIntervalMs) &&
      opts.allAuthReprobeIntervalMs >= 0
        ? Math.floor(opts.allAuthReprobeIntervalMs)
        : DEFAULT_ALL_AUTH_REPROBE_INTERVAL_MS;

    const byAgent = new Map<string, RuntimeProfile[]>();
    const normalized: RuntimeProfile[] = [];
    for (const raw of opts.profiles) {
      const profile: RuntimeProfile = {
        ...raw,
        agentType: raw.agentType.trim().toLowerCase() || 'custom',
        maxConcurrency: Math.max(1, Math.floor(raw.maxConcurrency || DEFAULT_RUNTIME_MAX_CONCURRENCY)),
        weight: Number.isFinite(raw.weight) && raw.weight > 0 ? raw.weight : 1,
      };
      if (this.profileById.has(profile.id)) throw new Error(`Duplicate runtime id "${profile.id}" in RuntimeRegistry`);
      this.profileById.set(profile.id, profile);
      normalized.push(profile);
      const list = byAgent.get(profile.agentType) ?? [];
      list.push(profile);
      byAgent.set(profile.agentType, list);
      this.states.set(profile.id, {
        inFlight: 0, cooldownUntil: null, consecutive429s: 0,
        lastUsedAt: null, last429At: null, haltedAt: null, haltReason: null, haltErrorCode: null,
        authQuarantinedAt: null, authQuarantinedUntil: null, authQuarantineReason: null,
        authQuarantineErrorCode: null, authQuarantineSeedMtimeMs: null, authQuarantineSeedHash: null, lastAuthAlertAt: null,
        authProbationAt: null, authProbationUntil: null, authProbationReason: null, authProbationStrikes: 0,
        last429Gen: 0, authQuarantineGen: 0, authProbationGen: 0,
        globalFailureId: null, globalFailureRev: null, authId: null, authRev: null,
        authProbationId: null, authProbationRev: null,
        rootInFlightCount: 0,
      });
    }

    if (opts.validateIsolation !== false) {
      for (const [agentType, group] of byAgent.entries()) {
        validateRuntimeIsolation(agentType, group, { maxAccountsPerProxy: opts.maxAccountsPerProxy });
      }
    }

    this.profiles = normalized;
    if (this.dataDir) {
      this.capacity = new RuntimeCapacity(this.getLocksDirPath()!, this.profiles);
      this.loadPersistedState();
      this.loadImmutableHaltSentinels();
    }
    for (const state of this.states.values()) {
      if (state.lastUsedAt !== null && state.lastUsedAt > this.lastAcquireMarkerMs) {
        this.lastAcquireMarkerMs = state.lastUsedAt;
      }
    }
  }

  get policyName(): string { return this.policy.name; }
  nowMs(): number { return this.now(); }
  getHealthGeneration(): number { return this.healthGeneration; }
  getPersistErrorCount(): number { return this.persistErrorCount; }
  getLastCredentialObservation(runtimeId: string): CredentialObservation | null {
    return this.lastCredentialObservations.get(runtimeId) ?? null;
  }
  onStateChange(listener: (event: RuntimeRegistryStateChangeEvent) => void): () => void {
    this.stateChangeListeners.add(listener);
    return () => { this.stateChangeListeners.delete(listener); };
  }
  private emitStateChange(
    kind: RuntimeRegistryChangeKind,
    runtimeId?: string,
    agentType?: string,
    ts = this.now(),
    modelFamily?: string,
  ): void {
    if (this.stateChangeListeners.size === 0) return;
    const ev: RuntimeRegistryStateChangeEvent = {
      kind,
      ...(runtimeId ? { runtimeId } : {}),
      ...(agentType ? { agentType } : {}),
      ...(modelFamily ? { modelFamily } : {}),
      ts,
    };
    const dispatch = () => {
      for (const fn of this.stateChangeListeners) { try { fn(ev); } catch { /* isolate listener failures */ } }
    };
    if (this.deferredNotificationQueue !== null) {
      this.deferredNotificationQueue.push(dispatch);
    } else {
      dispatch();
    }
  }
  setPolicy(next: RuntimeSelectorPolicy): void {
    if (!next || typeof next.select !== 'function' || typeof next.name !== 'string') {
      throw new Error('RuntimeRegistry.setPolicy requires a valid RuntimeSelectorPolicy');
    }
    this.policy = next;
    this.emitStateChange('policy_changed');
  }

  hasRuntimesFor(agentType: string): boolean {
    const key = agentType.trim().toLowerCase();
    return this.profiles.some((p) => p.agentType === key && p.enabled);
  }

  listProfiles(agentType?: string): RuntimeProfile[] {
    if (!agentType) return [...this.profiles];
    const key = agentType.trim().toLowerCase();
    return this.profiles.filter((p) => p.agentType === key);
  }

  private emitAlert(alert: RuntimeRegistryAlert): void {
    if (!this.onAlert) return;
    const dispatch = () => {
      try { this.onAlert!(alert); } catch { /* isolate observer failures */ }
    };
    if (this.deferredNotificationQueue !== null) {
      this.deferredNotificationQueue.push(dispatch);
    } else {
      dispatch();
    }
  }

  private getStateFilePath(): string | null { return this.dataDir ? path.join(this.dataDir, STATE_FILE_NAME) : null; }
  private getLocksDirPath(): string | null { return this.dataDir ? path.join(this.dataDir, LOCKS_DIR_NAME) : null; }
  private getStateLockPath(): string | null {
    const locksDir = this.getLocksDirPath();
    return locksDir ? path.join(locksDir, STATE_LOCK_NAME) : null;
  }

  /** Leases owned by this registry only. Selection and node capabilities include peers. */
  getTotalInFlight(): number {
    let total = 0;
    for (const st of this.states.values()) {
      total += st.inFlight;
    }
    return total;
  }

  async flushPersistedState(): Promise<void> {
    const hadQueuedAtStart = this.pendingOps.length > 0;
    let retryAttempted = false;
    while (true) {
      const chain = this.persistChain;
      await chain;
      // A failed pass deliberately stops instead of spinning on a permanent
      // filesystem error, but it leaves the exact mutation batch queued. An
      // explicit flush is the retry boundary once the transient fault clears.
      if (!this.persistInFlight && this.pendingOps.length > 0 && hadQueuedAtStart && !retryAttempted) {
        retryAttempted = true;
        this.pendingPersist = true;
        this.startPersistPass();
        continue;
      }
      if (!this.persistInFlight && !this.pendingPersist && this.persistChain === chain) {
        return;
      }
    }
  }

  private syncAuthProbationCacheFromState(id: string, st: MutableRuntimeState, nowMs: number): void {
    const probUntil = st.authProbationUntil ?? null;
    const probAt = st.authProbationAt ?? null;
    if (probUntil !== null) {
      const lastAtMs = probAt ?? Math.max(0, probUntil - DEFAULT_AUTH_PROBATION_COOLDOWN_MS);
      if (nowMs - lastAtMs <= AUTH_PROBATION_WINDOW_MS) {
        const existing = this.authProbations.get(id);
        this.authProbations.set(id, {
          strikes: Math.max(1, st.authProbationStrikes ?? 1, existing?.strikes ?? 0),
          firstAtMs: existing ? Math.min(existing.firstAtMs, lastAtMs) : lastAtMs,
          lastAtMs: existing ? Math.max(existing.lastAtMs, lastAtMs) : lastAtMs,
          probationUntilMs: probUntil,
          actorIds: existing?.actorIds ?? new Set<string>(),
        });
        return;
      }
    }
    this.authProbations.delete(id);
  }

  private loadPersistedState(): void {
    const statePath = this.getStateFilePath();
    if (!statePath) return;
    const nowMs = this.now();
    const { wasCorrupt, fileSig } = loadPersistedRuntimeStates({
      statePath,
      states: this.states,
      nowMs,
      maxVendorRetryAfterMs: MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
      maxAuthQuarantineMs: MAX_AUTH_QUARANTINE_MS,
      onCorrupt: (corruptBasename, errMsg) => {
        this.emitAlert({
          level: 'critical',
          code: 'runtime_state_corrupt',
          message: `Corrupt runtime-state.json renamed to ${corruptBasename} and re-initialized cleanly (${errMsg})`,
          ts: this.now(),
        });
      },
    });
    for (const [id, st] of this.states.entries()) {
      this.syncAuthProbationCacheFromState(id, st, nowMs);
    }
    this.lastStateFileSig = fileSig;
    if (wasCorrupt) {
      this.enqueuePersistOps([{ kind: 'reinit_corrupt', profileIds: this.profiles.map((p) => p.id) }]);
    }
  }

  private clonePersistedRuntimes(
    src: Readonly<Record<string, PersistedRuntimeStateEntry>>,
  ): Record<string, PersistedRuntimeStateEntry> {
    const out: Record<string, PersistedRuntimeStateEntry> = {};
    for (const [id, entry] of Object.entries(src)) {
      let clonedFam: Record<string, { cooldownUntil: number; consecutive429s: number; last429AtMs?: number; failureId?: string; failureRev?: number }> | undefined;
      if (entry.cooldownByFamily) {
        clonedFam = {};
        for (const [fam, fEntry] of Object.entries(entry.cooldownByFamily)) {
          clonedFam[fam] = { ...fEntry };
        }
      }
      let clonedModelFam: PersistedRuntimeStateEntry['modelUnavailableByFamily'];
      if (entry.modelUnavailableByFamily) {
        clonedModelFam = {};
        for (const [fam, fEntry] of Object.entries(entry.modelUnavailableByFamily)) {
          clonedModelFam[fam] = { ...fEntry };
        }
      }
      out[id] = {
        ...entry,
        ...(clonedFam ? { cooldownByFamily: clonedFam } : {}),
        ...(clonedModelFam ? { modelUnavailableByFamily: clonedModelFam } : {}),
      };
    }
    return out;
  }

  /**
   * Reconciles a committed disk snapshot (`runtimes`) into local in-memory `this.states`,
   * replaying any local unflushed ops (`inFlightBatchOps` + `pendingOps`) on top while
   * preserving `inFlight`, halt sentinels, monotonic `healthGeneration`, and `lastUsedAt`.
   */
  private reconcileCommittedRuntimeStates(
    committedRuntimes: Readonly<Record<string, PersistedRuntimeStateEntry>>,
    committedRev: number,
    nowMs: number,
  ): void {
    if (committedRev > this.lastCommittedStateRev) {
      this.lastCommittedStateRev = committedRev;
    }
    const localUnflushed =
      this.inFlightBatchOps.length > 0 || this.pendingOps.length > 0
        ? [...this.inFlightBatchOps, ...this.pendingOps]
        : null;
    const effectiveRuntimes = localUnflushed
      ? applyMutationOpsToPersistedState({
          runtimes: this.clonePersistedRuntimes(committedRuntimes),
          stateRevision: Math.max(this.lastCommittedStateRev, committedRev),
          ops: localUnflushed,
          nowMs,
          maxVendorRetryAfterMs: MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
          maxAuthQuarantineMs: MAX_AUTH_QUARANTINE_MS,
        }).runtimes
      : committedRuntimes;

    const maxNullable = (a: number | null | undefined, b: number | null | undefined): number | null =>
      a == null ? (b ?? null) : b == null ? a : Math.max(a, b);

    for (const [id, st] of this.states.entries()) {
      const committed = committedRuntimes[id];
      const eff = effectiveRuntimes[id];
      const nextGlobalUntil = eff?.cooldownUntil ?? null;
      const nextGlobalConsec = eff?.consecutive429s ?? 0;
      const nextGlobalLast = eff?.last429At ?? null;
      const nextGlobalId = eff?.globalFailureId ?? null;
      const nextGlobalRev = eff?.globalFailureRev ?? null;
      const hasEffGlobal = nextGlobalUntil !== null || nextGlobalConsec > 0;
      const isNewGlobalFault =
        hasEffGlobal &&
        ((nextGlobalId !== null && nextGlobalId !== (st.globalFailureId ?? null)) ||
          (nextGlobalId === null &&
            (st.globalFailureId ?? null) === null &&
            ((nextGlobalLast ?? -1) > (st.last429At ?? -1) ||
              nextGlobalConsec > st.consecutive429s ||
              (nextGlobalUntil !== null && nextGlobalUntil > nowMs && nextGlobalUntil > (st.cooldownUntil ?? 0)))));
      if (isNewGlobalFault) {
        this.healthGeneration += 1;
        st.last429Gen = this.healthGeneration;
      }
      st.cooldownUntil = nextGlobalUntil;
      st.consecutive429s = nextGlobalConsec;
      st.last429At = nextGlobalLast;
      st.globalFailureId = nextGlobalId;
      st.globalFailureRev = nextGlobalRev;
      st.committedGlobalFailureId = committed?.globalFailureId ?? null;
      st.committedGlobalFailureRev = committed?.globalFailureRev ?? null;
      st.committedGlobalLast429At = committed?.last429At ?? null;
      st.lastUsedAt = maxNullable(st.lastUsedAt, eff?.lastUsedAt);

      const prevFamMap = st.cooldownByFamily;
      if (eff?.cooldownByFamily && Object.keys(eff.cooldownByFamily).length > 0) {
        const nextFamMap: Record<string, MutableFamilyCooldownState> = {};
        for (const [fam, famEff] of Object.entries(eff.cooldownByFamily)) {
          const committedFam = committed?.cooldownByFamily?.[fam];
          const prevFam = prevFamMap?.[fam];
          const nextFamId = famEff.failureId ?? null;
          const prevFamId = prevFam?.failureId ?? null;
          const nextFamLast = famEff.last429AtMs ?? null;
          const isNewFamFault =
            (nextFamId !== null && nextFamId !== prevFamId) ||
            (nextFamId === null &&
              prevFamId === null &&
              (!prevFam ||
                (nextFamLast ?? -1) > (prevFam.last429AtMs ?? -1) ||
                famEff.consecutive429s > prevFam.consecutive429s ||
                (famEff.cooldownUntil > nowMs && famEff.cooldownUntil > (prevFam.cooldownUntil ?? 0))));
          let famGen = prevFam?.last429Gen ?? 0;
          if (isNewFamFault) {
            this.healthGeneration += 1;
            famGen = this.healthGeneration;
          }
          nextFamMap[fam] = {
            cooldownUntil: famEff.cooldownUntil > 0 ? famEff.cooldownUntil : null,
            consecutive429s: famEff.consecutive429s,
            last429AtMs: nextFamLast,
            last429Gen: famGen,
            failureId: nextFamId,
            failureRev: famEff.failureRev ?? null,
            committedFailureId: committedFam?.failureId ?? null,
            committedFailureRev: committedFam?.failureRev ?? null,
            committedLast429AtMs: committedFam?.last429AtMs ?? null,
          };
        }
        st.cooldownByFamily = nextFamMap;
      } else {
        delete st.cooldownByFamily;
      }

      const prevModelUnavailableMap = st.modelUnavailableByFamily;
      if (eff?.modelUnavailableByFamily && Object.keys(eff.modelUnavailableByFamily).length > 0) {
        const nextModelUnavailableMap: Record<string, MutableModelUnavailableState> = {};
        for (const [fam, famEff] of Object.entries(eff.modelUnavailableByFamily)) {
          const committedFam = committed?.modelUnavailableByFamily?.[fam];
          const prevFam = prevModelUnavailableMap?.[fam];
          const nextFamId = famEff.failureId ?? null;
          const prevFamId = prevFam?.failureId ?? null;
          const nextUnavailableAt = famEff.unavailableAtMs;
          const isNewModelFault =
            (nextFamId !== null && nextFamId !== prevFamId) ||
            (nextFamId === null && prevFamId === null && (!prevFam || nextUnavailableAt > prevFam.unavailableAtMs));
          let modelGen = prevFam?.lastUnavailableGen ?? 0;
          if (isNewModelFault) {
            this.healthGeneration += 1;
            modelGen = this.healthGeneration;
          }
          nextModelUnavailableMap[fam] = {
            unavailableAtMs: nextUnavailableAt,
            model: famEff.model ?? null,
            errorCode: famEff.errorCode ?? null,
            reason: famEff.reason ?? null,
            lastUnavailableGen: modelGen,
            failureId: nextFamId,
            failureRev: famEff.failureRev ?? null,
            committedFailureId: committedFam?.failureId ?? null,
            committedFailureRev: committedFam?.failureRev ?? null,
            committedUnavailableAtMs: committedFam?.unavailableAtMs ?? null,
          };
        }
        st.modelUnavailableByFamily = nextModelUnavailableMap;
      } else {
        delete st.modelUnavailableByFamily;
      }

      const nextAuthAt = eff?.authQuarantinedAt ?? null;
      const nextAuthUntil = eff?.authQuarantinedUntil ?? null;
      const nextAuthId = eff?.authId ?? null;
      const nextAuthRev = eff?.authRev ?? null;
      const hasEffAuth = nextAuthAt !== null || nextAuthUntil !== null;
      const isNewAuthFault =
        hasEffAuth &&
        ((nextAuthId !== null && nextAuthId !== (st.authId ?? null)) ||
          (nextAuthId === null &&
            (st.authId ?? null) === null &&
            ((nextAuthAt ?? -1) > (st.authQuarantinedAt ?? -1) ||
              (nextAuthUntil !== null && nextAuthUntil > nowMs && nextAuthUntil > (st.authQuarantinedUntil ?? 0)))));
      if (isNewAuthFault) {
        this.healthGeneration += 1;
        st.authQuarantineGen = this.healthGeneration;
        this.authQuarantineSeedObservations.delete(id);
      } else if (!hasEffAuth && (st.authQuarantinedAt !== null || st.authQuarantinedUntil !== null)) {
        this.authQuarantineSeedObservations.delete(id);
        const agentType = this.profileById.get(id)?.agentType;
        if (agentType) this.authPoolExhaustedAlertedByAgent.delete(agentType);
        if (eff?.lastAuthAlertAt == null) st.lastAuthAlertAt = null;
      }
      st.authQuarantinedAt = nextAuthAt;
      st.authQuarantinedUntil = nextAuthUntil;
      st.authQuarantineReason = eff?.authQuarantineReason ?? null;
      st.authQuarantineErrorCode = eff?.authQuarantineErrorCode ?? null;
      st.authQuarantineSeedMtimeMs = eff?.authQuarantineSeedMtimeMs ?? null;
      st.authQuarantineSeedHash = eff?.authQuarantineSeedHash ?? null;
      st.authId = nextAuthId;
      st.authRev = nextAuthRev;
      st.committedAuthId = committed?.authId ?? null;
      st.committedAuthRev = committed?.authRev ?? null;
      st.committedAuthAt = committed?.authQuarantinedAt ?? null;
      st.lastAuthAlertAt = maxNullable(st.lastAuthAlertAt, eff?.lastAuthAlertAt);

      const nextProbAt = eff?.authProbationAt ?? null;
      const nextProbUntil = eff?.authProbationUntil ?? null;
      const nextProbId = eff?.authProbationId ?? null;
      const nextProbRev = eff?.authProbationRev ?? null;
      const hasEffProbation = nextProbAt !== null || nextProbUntil !== null;
      const isNewProbationFault =
        hasEffProbation &&
        ((nextProbId !== null && nextProbId !== (st.authProbationId ?? null)) ||
          (nextProbId === null &&
            (st.authProbationId ?? null) === null &&
            ((nextProbAt ?? -1) > (st.authProbationAt ?? -1) ||
              (nextProbUntil !== null && nextProbUntil > nowMs && nextProbUntil > (st.authProbationUntil ?? 0)))));
      if (isNewProbationFault) {
        this.healthGeneration += 1;
        st.authProbationGen = this.healthGeneration;
      }
      st.authProbationAt = nextProbAt;
      st.authProbationUntil = nextProbUntil;
      st.authProbationReason = eff?.authProbationReason ?? null;
      st.authProbationStrikes = eff?.authProbationStrikes ?? 0;
      st.authProbationId = nextProbId;
      st.authProbationRev = nextProbRev;
      st.committedAuthProbationId = committed?.authProbationId ?? null;
      st.committedAuthProbationRev = committed?.authProbationRev ?? null;
      st.committedAuthProbationAt = committed?.authProbationAt ?? null;
      // Gateway and Kernel may advance the re-auth epoch while this Runner stays
      // online. Keep the local copy in lockstep with the committed snapshot so
      // lifecycle code does not have to perform a second disk read on every turn.
      st.reauthEpoch = eff?.reauthEpoch ?? null;

      // A fatal halt is represented by both the persisted fields and the
      // immutable sentinel. The sentinel synchronizer below handles the latter.
      // Once Gateway/engine.reset has removed both, the committed state is the
      // authoritative clear and must be allowed to unpoison this process.
      st.haltedAt = eff?.haltedAt ?? null;
      st.haltReason = eff?.haltReason ?? null;
      st.haltErrorCode = eff?.haltErrorCode ?? null;
      st.committedHaltedAt = committed?.haltedAt ?? null;
      st.committedHaltReason = committed?.haltReason ?? null;
      st.committedHaltErrorCode = committed?.haltErrorCode ?? null;
      this.syncAuthProbationCacheFromState(id, st, nowMs);
    }
  }

  /**
   * Stat-guarded cross-process reconciliation of committed `runtime-state.json` before
   * mutable admission (`acquire`, `refreshState`, `getSnapshots`, `probeFailoverAvailability`).
   * Safely ignores `ENOENT`/non-files/transient parse errors; never called by pure `observeSnapshots`.
   */
  private syncCommittedStateFromDisk(nowMs: number): void {
    const statePath = this.getStateFilePath();
    if (!statePath) return;
    const sig = getStateFileSignature(statePath);
    if (!sig || sig === this.lastStateFileSig) return;
    const res = readPersistedRuntimeStateSync({
      statePath,
      nowMs,
      maxVendorRetryAfterMs: MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
      maxAuthQuarantineMs: MAX_AUTH_QUARANTINE_MS,
    });
    if (!res.ok) return;
    this.reconcileCommittedRuntimeStates(res.runtimes, res.stateRevision, nowMs);
    this.lastStateFileSig = res.fileSig;
  }

  private loadImmutableHaltSentinels(): void {
    const locksDir = this.getLocksDirPath();
    if (!locksDir) return;
    this.lastLocksDirMtimeMs = syncImmutableHaltSentinels({
      locksDir,
      profileIds: this.profiles.map((p) => p.id),
      states: this.states,
      nowMs: this.now(),
      lastLocksDirMtimeMs: this.lastLocksDirMtimeMs,
    });
  }

  /**
   * Drops uncommitted `record_*` ops that were already superseded by a later local `clear_*`
   * for the same runtime (and model family), so a failed/requeued expired fault is never
   * replayed to disk only to overwrite a peer's newer fault ID or defeat compare-and-clear.
   */
  private coalescePendingOps(ops: readonly RuntimeStateMutationOp[]): RuntimeStateMutationOp[] {
    if (ops.length <= 1) return [...ops];
    const clearedFamilies = new Set<string>();
    const clearedModelFamilies = new Set<string>();
    const clearedGlobals = new Set<string>();
    const clearedAuths = new Set<string>();
    const clearedProbations = new Set<string>();
    const keptReversed: RuntimeStateMutationOp[] = [];
    for (let i = ops.length - 1; i >= 0; i -= 1) {
      const op = ops[i]!;
      switch (op.kind) {
        case 'clear_family_429':
          clearedFamilies.add(`${op.runtimeId}\0${op.family}`);
          keptReversed.push(op);
          break;
        case 'record_family_429':
          if (!clearedFamilies.has(`${op.runtimeId}\0${op.family}`)) {
            keptReversed.push(op);
          }
          break;
        case 'clear_model_unavailable':
          clearedModelFamilies.add(`${op.runtimeId}\0${op.family}`);
          keptReversed.push(op);
          break;
        case 'record_model_unavailable':
          if (!clearedModelFamilies.has(`${op.runtimeId}\0${op.family}`)) {
            keptReversed.push(op);
          }
          break;
        case 'clear_global_429':
          clearedGlobals.add(op.runtimeId);
          keptReversed.push(op);
          break;
        case 'record_global_429':
          if (!clearedGlobals.has(op.runtimeId)) {
            keptReversed.push(op);
          }
          break;
        case 'clear_auth_quarantine':
          clearedAuths.add(op.runtimeId);
          clearedProbations.add(op.runtimeId);
          keptReversed.push(op);
          break;
        case 'record_auth_expired':
          if (!clearedAuths.has(op.runtimeId)) {
            clearedProbations.add(op.runtimeId);
            keptReversed.push(op);
          }
          break;
        case 'clear_auth_probation':
          clearedProbations.add(op.runtimeId);
          keptReversed.push(op);
          break;
        case 'record_auth_probation':
          if (!clearedProbations.has(op.runtimeId)) {
            keptReversed.push(op);
          }
          break;
        default:
          keptReversed.push(op);
          break;
      }
    }
    keptReversed.reverse();
    return keptReversed;
  }

  private getEnabledPoolsMap(): Record<string, string[]> | undefined {
    if (this.profiles.length === 0) return undefined;
    const pools: Record<string, string[]> = {};
    for (const p of this.profiles) {
      const key = p.agentType.trim().toLowerCase();
      if (!key) continue;
      if (!pools[key]) pools[key] = [];
      if (p.enabled) pools[key]!.push(p.id);
    }
    return pools;
  }

  private enqueuePersistOps(ops: readonly RuntimeStateMutationOp[]): void {
    if (ops.length === 0) return;
    if (!this.getStateFilePath() || !this.getStateLockPath() || !this.dataDir) return;
    this.pendingOps = this.coalescePendingOps([...this.pendingOps, ...ops]);
    if (this.persistInFlight) {
      this.pendingPersist = true;
      return;
    }
    this.startPersistPass();
  }

  private startPersistPass(): void {
    const statePath = this.getStateFilePath();
    const lockPath = this.getStateLockPath();
    if (!statePath || !lockPath || !this.dataDir || this.pendingOps.length === 0) return;
    const runPass = (): Promise<void> => {
      const batchOps = this.coalescePendingOps(this.pendingOps.splice(0, this.pendingOps.length));
      this.inFlightBatchOps = batchOps;
      this.pendingPersist = false;
      this.persistInFlight = true;
      return persistRuntimeStateWithLock({
        dataDir: this.dataDir!,
        lockPath,
        statePath,
        ops: batchOps,
        pools: this.getEnabledPoolsMap(),
        now: this.now,
        maxVendorRetryAfterMs: MAX_RUNTIME_VENDOR_RETRY_AFTER_MS,
        maxAuthQuarantineMs: MAX_AUTH_QUARANTINE_MS,
      })
        .then((committed) => {
          this.inFlightBatchOps = [];
          if (committed) {
            this.reconcileCommittedRuntimeStates(committed.runtimes, committed.stateRevision, this.now());
            this.lastStateFileSig = committed.fileSig;
          }
        })
        .catch((err) => {
          this.inFlightBatchOps = [];
          // Preserve exact op ordering on transient write failure without spinning in a hot loop,
          // dropping any uncommitted record_* ops already superseded by a queued clear_*.
          this.pendingOps = this.coalescePendingOps([...batchOps, ...this.pendingOps]);
          this.persistErrorCount += 1;
          const ts = this.now();
          this.lastPersistErrorAt = ts;
          const errCode = getErrnoCode(err) ?? null;
          this.lastPersistErrorCode = errCode;
          const errMsg = errorMessage(err);
          const alert: RuntimeRegistryAlert = {
            level: 'critical',
            code: 'runtime_state_persist_failed',
            ts,
            message: `Failed to persist runtime state (errorCount=${this.persistErrorCount}${errCode ? `, errno=${errCode}` : ''}): ${errMsg}`,
          };
          if (this.onAlert) {
            this.emitAlert(alert);
          } else {
            try {
              console.error(JSON.stringify({ event: 'runtime.alert', ...alert }));
            } catch {
              // ignore logging failures
            }
          }
        })
        .finally(() => {
          if (this.pendingPersist && this.pendingOps.length > 0) {
            this.persistChain = runPass();
          } else {
            this.persistInFlight = false;
          }
        });
    };
    this.persistChain = runPass();
  }

  private resolveEffectiveProfile(profile: RuntimeProfile): RuntimeProfile {
    if (!this.policy.resolveProfileOverrides) return profile;
    try {
      const overrides = this.policy.resolveProfileOverrides(profile);
      if (!overrides) return profile;
      const nextMax =
        typeof overrides.maxConcurrency === 'number' &&
        Number.isFinite(overrides.maxConcurrency) &&
        overrides.maxConcurrency >= 1
          ? Math.floor(overrides.maxConcurrency)
          : profile.maxConcurrency;
      const nextWeight =
        typeof overrides.weight === 'number' &&
        Number.isFinite(overrides.weight) &&
        overrides.weight > 0
          ? overrides.weight
          : profile.weight;
      if (nextMax === profile.maxConcurrency && nextWeight === profile.weight) return profile;
      return { ...profile, maxConcurrency: nextMax, weight: nextWeight };
    } catch {
      return profile;
    }
  }

  private projectSnapshot(profile: RuntimeProfile, nowMs: number, modelFamily?: string): RuntimeSnapshot {
    const effectiveProfile = this.resolveEffectiveProfile(profile);
    const st = this.states.get(profile.id)!;
    const authActive = st.authQuarantinedUntil !== null && st.authQuarantinedUntil > nowMs;
    const globalCooldownActive = st.cooldownUntil !== null && st.cooldownUntil > nowMs;
    const probationUntil = st.authProbationUntil ?? null;
    const probationActive = probationUntil !== null && probationUntil > nowMs;
    const effectiveCooldownUntil =
      globalCooldownActive && probationActive
        ? Math.max(st.cooldownUntil!, probationUntil)
        : globalCooldownActive
          ? st.cooldownUntil
          : probationActive
            ? probationUntil
            : null;
    const effectiveCooldownActive = effectiveCooldownUntil !== null && effectiveCooldownUntil > nowMs;
    let activeCooldownByFamily: Record<string, ModelFamilyCooldownState> | undefined;
    let modelUnavailableByFamily: Record<string, ModelFamilyUnavailableState> | undefined;
    let consecutive429sByFamily: Record<string, number> | undefined;
    let last429AtByFamily: Record<string, number> | undefined;
    if (st.cooldownByFamily) {
      for (const [fam, famSt] of Object.entries(st.cooldownByFamily)) {
        if (famSt.cooldownUntil !== null && famSt.cooldownUntil > nowMs) {
          if (!activeCooldownByFamily) activeCooldownByFamily = {};
          activeCooldownByFamily[fam] = {
            cooldownUntil: famSt.cooldownUntil,
            consecutive429s: famSt.consecutive429s,
            ...(famSt.last429AtMs !== null ? { last429AtMs: famSt.last429AtMs } : {}),
          };
        }
        if (famSt.consecutive429s > 0) {
          if (!consecutive429sByFamily) consecutive429sByFamily = {};
          consecutive429sByFamily[fam] = famSt.consecutive429s;
        }
        if (famSt.last429AtMs !== null) {
          if (!last429AtByFamily) last429AtByFamily = {};
          last429AtByFamily[fam] = famSt.last429AtMs;
        }
      }
    }
    if (st.modelUnavailableByFamily) {
      for (const [fam, famSt] of Object.entries(st.modelUnavailableByFamily)) {
        if (!modelUnavailableByFamily) modelUnavailableByFamily = {};
        modelUnavailableByFamily[fam] = {
          unavailableAtMs: famSt.unavailableAtMs,
          ...(famSt.model ? { model: famSt.model } : {}),
          ...(famSt.errorCode ? { errorCode: famSt.errorCode } : {}),
          ...(famSt.reason ? { reason: famSt.reason } : {}),
        };
      }
    }
    const baseState: RuntimeOperationalState = !effectiveProfile.enabled ? 'disabled'
      : st.haltedAt !== null ? 'halted_fatal'
      : authActive ? 'auth_required'
      : effectiveCooldownActive ? 'cooldown'
      : 'active';
    const baseEffectiveCap =
      baseState === 'active' && effectiveCooldownUntil === null && st.consecutive429s > 0
        ? Math.min(effectiveProfile.maxConcurrency, HALF_OPEN_PROBE_MAX_CONCURRENCY)
        : effectiveProfile.maxConcurrency;
    const baseSnapshot: RuntimeSnapshot = {
      profile: effectiveProfile,
      state: baseState,
      inFlight: st.inFlight,
      ...(st.rootInFlightCount && st.rootInFlightCount > 0 ? { rootInFlightCount: st.rootInFlightCount } : {}),
      available: baseState === 'active' ? Math.max(0, baseEffectiveCap - st.inFlight) : 0,
      cooldownUntil: effectiveCooldownUntil,
      consecutive429s: st.consecutive429s,
      lastUsedAt: st.lastUsedAt,
      last429At: st.last429At,
      haltedAt: st.haltedAt,
      haltReason: st.haltReason,
      haltErrorCode: st.haltErrorCode,
      authQuarantinedAt: authActive ? st.authQuarantinedAt : null,
      authQuarantinedUntil: authActive ? st.authQuarantinedUntil : null,
      authQuarantineReason: authActive ? st.authQuarantineReason : null,
      authQuarantineErrorCode: authActive ? st.authQuarantineErrorCode : null,
      ...(probationActive
        ? {
            authProbationUntil: probationUntil,
            authProbationReason: st.authProbationReason ?? null,
          }
        : {}),
      ...(activeCooldownByFamily ? { cooldownByFamily: activeCooldownByFamily } : {}),
      ...(modelUnavailableByFamily ? { modelUnavailableByFamily } : {}),
      ...(consecutive429sByFamily ? { consecutive429sByFamily } : {}),
      ...(last429AtByFamily ? { last429AtByFamily } : {}),
    };
    const normFam = normalizeModelFamily(modelFamily);
    if (!normFam) return baseSnapshot;
    return projectSnapshotForModelFamily(baseSnapshot, normFam, nowMs);
  }

  private advanceProfileState(profile: RuntimeProfile, nowMs: number): void {
    const st = this.states.get(profile.id)!;
    if (st.cooldownUntil !== null && st.cooldownUntil <= nowMs) st.cooldownUntil = null;
    if (st.cooldownByFamily) {
      for (const famSt of Object.values(st.cooldownByFamily)) {
        if (famSt.cooldownUntil !== null && famSt.cooldownUntil <= nowMs) {
          famSt.cooldownUntil = null;
        }
      }
    }
    if (st.authQuarantinedUntil !== null) {
      const expired = st.authQuarantinedUntil <= nowMs;
      let seedUpdated = false;
      if (!expired) {
        const prevObs = this.lastCredentialObservations.get(profile.id);
        const currentObs = probeSeedCredentialObservation(profile, this.env);
        this.lastCredentialObservations.set(profile.id, currentObs);
        if (currentObs.kind === 'unreadable' && prevObs?.kind !== 'unreadable') {
          this.emitAlert({
            level: 'warn',
            code: 'runtime_credential_unreadable',
            runtimeId: profile.id,
            ts: nowMs,
            message: `Seed credential probe for runtime "${profile.id}" is unreadable (${currentObs.errorCodes.join(', ') || 'FS_ERROR'}); keeping auth_required quarantine intact`,
          });
        }
        const baselineObs = this.authQuarantineSeedObservations.get(profile.id);
        seedUpdated = hasSeedCredentialUpdated(
          baselineObs,
          st.authQuarantineSeedMtimeMs,
          st.authQuarantinedAt,
          currentObs,
          st.authQuarantineSeedHash,
        );
        if (!seedUpdated && baselineObs === undefined && st.authQuarantineSeedMtimeMs !== null && currentObs.kind === 'present') {
          this.authQuarantineSeedObservations.set(profile.id, currentObs);
        }
      }
      if (expired || seedUpdated) {
        const prevAuthId = st.committedAuthId ?? null;
        const prevAuthRev = st.committedAuthRev ?? null;
        const prevAuthAt = st.committedAuthAt ?? null;
        this.clearAuthQuarantineFields(st, profile.id, false);
        this.clearAuthProbationFields(st, profile.id);
        if (seedUpdated) {
          st.lastAuthAlertAt = null;
          this.authPoolExhaustedAlertedByAgent.delete(profile.agentType);
          this.lastAllAuthReprobeAtByAgent.delete(profile.agentType);
          this.enqueuePersistOps([
            {
              kind: 'clear_auth_quarantine',
              runtimeId: profile.id,
              clearedAtMs: nowMs,
              expectedAuthId: prevAuthId,
              expectedAuthRev: prevAuthRev,
              expectedAuthAt: prevAuthAt,
              force: true,
            },
          ]);
          this.emitStateChange('auth_quarantine_cleared', profile.id, profile.agentType, nowMs);
        }
      }
    }
  }

  /**
   * Pure, side-effect-free local snapshot projection. Node pre-acquire accounting
   * must subtract only this registry's own leases from pending node assignments.
   * Guarantees ZERO state mutations, ZERO filesystem probes, ZERO persistState() calls,
   * and ZERO emitted state-change events or alerts.
   */
  observeSnapshots(agentType?: string, nowMs: number = this.now(), modelFamily?: string): RuntimeSnapshot[] {
    const filter = agentType ? agentType.trim().toLowerCase() : null;
    return this.profiles
      .filter((p) => !filter || p.agentType === filter)
      .map((p) => this.projectSnapshot(p, nowMs, modelFamily));
  }

  private refreshProfiles(agentType?: string, nowMs: number = this.now(), skipRuntimeId?: string): void {
    if (this.dataDir) {
      this.syncCommittedStateFromDisk(nowMs);
      this.loadImmutableHaltSentinels();
    }
    const filter = agentType ? agentType.trim().toLowerCase() : null;
    for (const profile of this.profiles) {
      if (filter && profile.agentType !== filter) continue;
      if (skipRuntimeId !== undefined && profile.id === skipRuntimeId) continue;
      this.advanceProfileState(profile, nowMs);
    }
  }

  /**
   * Explicit lifecycle state advancement: syncs cross-process halt sentinels, expires elapsed
   * cooldown/auth-quarantine timers, and probes configured seed credentials for quarantined slots.
   */
  refreshState(agentType?: string, nowMs: number = this.now()): void {
    this.refreshProfiles(agentType, nowMs);
  }

  getSnapshots(agentType?: string, nowMs: number = this.now(), modelFamily?: string): RuntimeSnapshot[] {
    this.refreshState(agentType, nowMs);
    return this.hostSnapshots(agentType, nowMs, modelFamily).snapshots;
  }

  async getSnapshotsAsync(agentType?: string, nowMs: number = this.now(), modelFamily?: string): Promise<RuntimeSnapshot[]> {
    this.refreshState(agentType, nowMs);
    const local = this.observeSnapshots(agentType, nowMs, modelFamily);
    if (!this.capacity) return local;
    return this.capacity.projectAsync(local).catch(() => local.map(s => ({ ...s, available: 0 })));
  }

  private hostSnapshots(agentType: string | undefined, nowMs: number, modelFamily?: string) {
    const local = this.observeSnapshots(agentType, nowMs, modelFamily);
    try {
      return { snapshots: this.capacity?.project(local) ?? local, verified: true };
    } catch {
      // Don't invent peer counts or suppress the next admission (which reports
      // the storage error). Keep the node from advertising unverified slots.
      return { snapshots: local.map((s) => ({ ...s, available: 0 })), verified: false };
    }
  }

  /** Poll-time hint only. Never defer on health, schedule or model-family state
   * here: those require the full per-turn selection context. */
  getSaturatedAgentTypes(): Set<string> {
    const nowMs = this.now();
    const host = this.hostSnapshots(undefined, nowMs);
    // A failed shared-capacity read is deliberately not advertised as saturated here.
    // The admission path still fails closed, while polling must retain its existing
    // retry behavior instead of permanently filtering every actor.
    if (!host.verified) return new Set<string>();
    const dispatchable = new Set<string>();
    const busy = new Set<string>();
    const seen = new Set<string>();
    for (const snap of host.snapshots.map((s) => projectSnapshotForActor(s, { actorKind: 'worker' }))) {
      const { profile, available, state, inFlight } = snap;
      if (!profile.enabled) continue;
      seen.add(profile.agentType);
      if (available > 0) dispatchable.add(profile.agentType);
      // A zero-in-flight pool with every slot quarantined, cooling down, or
      // fatally halted must reach acquire() so it can preserve its specific
      // settlement path. Only a genuinely busy non-halted slot is a capacity
      // saturation hint for pre-dispatch filtering.
      if (state !== 'halted_fatal' && inFlight > 0) busy.add(profile.agentType);
    }
    return new Set([...seen].filter((type) => !dispatchable.has(type) && busy.has(type)));
  }

  /** True only for genuine capacity saturation, where a non-halted slot is busy. */
  isSaturatedAtCapacity(agentType: string, modelFamily?: string): boolean {
    if (!this.hasRuntimesFor(agentType)) return false;
    const snapshots = this.getSnapshots(agentType, this.now(), modelFamily)
      .map((snapshot) => projectSnapshotForActor(snapshot, { actorKind: 'worker' }));
    return !snapshots.some((snapshot) => snapshot.available > 0) && snapshots.some(
      (snapshot) => snapshot.profile.enabled && snapshot.state !== 'halted_fatal' && snapshot.inFlight > 0,
    );
  }

  /** Earliest known cooldown/quarantine expiry, used to bound runner sleep. */
  getEarliestCooldownUntil(agentType?: string): number | null {
    const nowMs = this.now();
    const snapshots = this.getSnapshots(agentType, nowMs);
    let earliest: number | null = null;
    for (const snapshot of snapshots) {
      for (const until of [snapshot.cooldownUntil, snapshot.authQuarantinedUntil ?? null]) {
        if (until !== null && until > nowMs && (earliest === null || until < earliest)) earliest = until;
      }
    }
    return earliest;
  }

  private safeSelect(snapshots: readonly RuntimeSnapshot[], ctx: RuntimeSelectionContext): RuntimeSelectionOutcome {
    try {
      const outcome = this.policy.select(snapshots, ctx);
      if (outcome.ok) {
        const rawSnap = snapshots.find((s) => s.profile.id === outcome.runtime.id);
        const snap =
          rawSnap && ctx.modelFamily ? projectSnapshotForModelFamily(rawSnap, ctx.modelFamily, ctx.nowMs) : rawSnap;
        const resolvedMax = Math.max(1, outcome.runtime.maxConcurrency || snap?.profile.maxConcurrency || 1);
        const cap = snap ? getEffectiveSlotMaxConcurrency(snap, ctx, resolvedMax) : 0;
        if (!snap || !snap.profile.enabled || snap.state !== 'active' || snap.inFlight >= cap) {
          throw new Error(`Policy "${this.policy.name}" selected non-active or at-capacity runtime "${outcome.runtime.id}"`);
        }
      }
      return outcome;
    } catch (err) {
      this.emitAlert({
        level: 'critical',
        code: 'policy_runtime_error',
        message: `Runtime policy "${this.policy.name}" failed (${errorMessage(err)}); falling back to DefaultFirstEnabledPolicy`,
        ts: ctx.nowMs,
      });
      const fallback = this.fallbackPolicy.select(snapshots, ctx);
      return fallback.ok ? { ...fallback, reason: 'fallback_default' } : fallback;
    }
  }

  /**
   * Bounded passive credential re-check invoked when `acquire()` hits `all_auth_required`.
   * Re-probes quarantined slots' seed credential files (honoring built-in CLI defaults and SHA-256/mtime
   * change detection) and immediately calls `clearAuthQuarantine()` for any slot whose credentials updated.
   */
  private reprobeAllAuthRequiredSlots(agentType: string, nowMs: number): boolean {
    const normAgent = agentType.trim().toLowerCase();
    const lastReprobeAt = this.lastAllAuthReprobeAtByAgent.get(normAgent);
    if (
      lastReprobeAt !== undefined &&
      this.allAuthReprobeIntervalMs > 0 &&
      nowMs - lastReprobeAt < this.allAuthReprobeIntervalMs
    ) {
      return false;
    }
    this.lastAllAuthReprobeAtByAgent.set(normAgent, nowMs);
    let clearedAny = false;
    for (const profile of this.profiles) {
      if (profile.agentType !== normAgent || !profile.enabled) continue;
      const st = this.states.get(profile.id);
      if (!st || st.haltedAt !== null) continue;
      if (st.authQuarantinedUntil === null || st.authQuarantinedUntil <= nowMs) continue;
      const currentObs = probeSeedCredentialObservation(profile, this.env);
      this.lastCredentialObservations.set(profile.id, currentObs);
      const baselineObs = this.authQuarantineSeedObservations.get(profile.id);
      const updated = hasSeedCredentialUpdated(
        baselineObs,
        st.authQuarantineSeedMtimeMs,
        st.authQuarantinedAt,
        currentObs,
        st.authQuarantineSeedHash,
      );
      if (updated && this.clearAuthQuarantine(profile.id, nowMs)) {
        clearedAny = true;
      }
    }
    return clearedAny;
  }

  private hostSelector(ctx: RuntimeSelectionContext) {
    const type = ctx.agentType.trim().toLowerCase();
    return (host: RuntimeSnapshot[]): RuntimeSelectionOutcome => {
      const snapshots = host.filter((s) => s.profile.agentType === type);
      if (!snapshots.length) return { ok: false, reason: 'no_runtimes_configured' };
      const roleSnapshots = snapshots.map((snapshot) => projectSnapshotForActor(snapshot, ctx));
      const rawTotal = host.reduce((n, s) => n + s.inFlight, 0);
      const rawRoot = host.reduce((n, s) => n + Math.max(0, s.rootInFlightCount ?? 0), 0);
      const observedRawHost = ctx.hostInFlight === undefined
        ? rawTotal
        : this.capacity
          ? Math.max(rawTotal, ctx.hostInFlight)
          : ctx.hostInFlight;
      if (ctx.actorKind === 'root' && rawRoot >= ROOT_RESERVED_OVERFLOW_SLOTS) {
        return { ok: false, reason: 'all_at_capacity' };
      }
      const projectedHostInFlight = ctx.actorKind === 'root'
        ? observedRawHost
        : Math.max(0, observedRawHost - rawRoot);
      return this.safeSelect(roleSnapshots, {
        ...ctx,
        hostInFlight: projectedHostInFlight,
      });
    };
  }

  private reserve(ctx: RuntimeSelectionContext): RuntimeReservation {
    const local = this.observeSnapshots(undefined, ctx.nowMs, ctx.modelFamily);
    const select = this.hostSelector(ctx);
    if (!this.capacity) return { outcome: select(local) };
    try {
      return this.capacity.reserve(local, select, ctx.actorKind);
    } catch (err) {
      // Contention or storage failure must never fall back to a private quota.
      this.emitCapacityError(err, ctx.nowMs);
      return { outcome: { ok: false, reason: 'all_at_capacity' } };
    }
  }

  private emitCapacityError(err: unknown, ts: number): void {
    this.emitAlert({
      level: 'critical', code: 'runtime_capacity_error', ts,
      message: `Failed to update shared runtime capacity (${getErrnoCode(err) ?? 'lock or storage error'})`,
    });
  }

  private nextAcquireMarker(nowMs: number): number {
    const wallClockMs = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    this.lastAcquireMarkerMs = Math.max(wallClockMs, this.lastAcquireMarkerMs + 1);
    return this.lastAcquireMarkerMs;
  }

  acquire(ctx: RuntimeSelectionContext): RuntimeAcquireResult {
    const leaseModelFamily = normalizeModelFamily(ctx.modelFamily);
    this.refreshState(ctx.agentType, ctx.nowMs);
    const effectiveCtx = { ...ctx, modelFamily: leaseModelFamily };
    let reservation = this.reserve(effectiveCtx);
    if (!reservation.outcome.ok && reservation.outcome.reason === 'all_auth_required' &&
        this.reprobeAllAuthRequiredSlots(ctx.agentType, ctx.nowMs)) {
      reservation = this.reserve(effectiveCtx);
    }
    return this.finishAcquire(effectiveCtx, reservation);
  }

  async acquireAsync(ctx: RuntimeSelectionContext): Promise<RuntimeAcquireResult> {
    const capacity = this.capacity;
    if (!capacity) return this.acquire(ctx);
    const effective = { ...ctx, modelFamily: normalizeModelFamily(ctx.modelFamily) };
    // Refresh after waiting for peer admissions so a concurrent cooldown or
    // credential change cannot be hidden by a snapshot taken before the wait.
    const reserve = () => capacity.reserveAsync(() => {
      this.refreshState(effective.agentType, effective.nowMs);
      return this.observeSnapshots(undefined, effective.nowMs, effective.modelFamily);
    }, this.hostSelector(effective), effective.actorKind);
    let reservation: RuntimeReservation;
    try {
      reservation = await reserve();
      if (!reservation.outcome.ok && reservation.outcome.reason === 'all_auth_required' &&
          this.reprobeAllAuthRequiredSlots(ctx.agentType, ctx.nowMs)) {
        reservation = await reserve();
      }
    } catch (err) {
      this.emitCapacityError(err, ctx.nowMs);
      return { ok: false, reason: 'all_at_capacity' };
    }
    return this.finishAcquire(effective, reservation);
  }

  private finishAcquire(ctx: RuntimeSelectionContext, reservation: RuntimeReservation): RuntimeAcquireResult {
    const leaseModelFamily = ctx.modelFamily;
    const { outcome, release } = reservation;
    if (outcome.alert) this.emitAlert(outcome.alert);
    if (!outcome.ok) {
      return {
        ok: false,
        reason: outcome.reason,
        ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
        ...(outcome.minCooldownRemainingMs !== undefined ? { minCooldownRemainingMs: outcome.minCooldownRemainingMs } : {}),
      };
    }

    const st = this.states.get(outcome.runtime.id)!;
    const healthGeneration = this.healthGeneration;
    // Fence cross-process clears strictly against the COMMITTED disk fault observed at acquisition,
    // never against an uncommitted local fault ID that might be replayed later.
    const observedGlobalFailureId = st.committedGlobalFailureId ?? null;
    const observedGlobalFailureRev = st.committedGlobalFailureRev ?? null;
    const observedGlobalLast429At = st.committedGlobalLast429At ?? null;
    const observedAuthId = st.committedAuthId ?? null;
    const observedAuthRev = st.committedAuthRev ?? null;
    const observedAuthAt = st.committedAuthAt ?? null;
    const observedAuthProbationId = st.committedAuthProbationId ?? null;
    const observedAuthProbationRev = st.committedAuthProbationRev ?? null;
    const observedAuthProbationAt = st.committedAuthProbationAt ?? null;
    const observedFamSt = leaseModelFamily ? st.cooldownByFamily?.[leaseModelFamily] : undefined;
    const observedFamilyFailureId = observedFamSt?.committedFailureId ?? null;
    const observedFamilyFailureRev = observedFamSt?.committedFailureRev ?? null;
    const observedFamilyLast429AtMs = observedFamSt?.committedLast429AtMs ?? null;
    const observedModelUnavailableSt = leaseModelFamily ? st.modelUnavailableByFamily?.[leaseModelFamily] : undefined;
    const observedModelUnavailableFailureId = observedModelUnavailableSt?.committedFailureId ?? null;
    const observedModelUnavailableFailureRev = observedModelUnavailableSt?.committedFailureRev ?? null;
    const observedModelUnavailableAt = observedModelUnavailableSt?.committedUnavailableAtMs ?? null;
    st.inFlight += 1;
    if (ctx.actorKind === 'root') st.rootInFlightCount = (st.rootInFlightCount ?? 0) + 1;
    const acquireMarker = this.nextAcquireMarker(ctx.nowMs);
    st.lastUsedAt = acquireMarker;
    this.emitStateChange('acquired', outcome.runtime.id, outcome.runtime.agentType, ctx.nowMs);

    let settledResult: RuntimeLeaseSettlement | null = null;
    let settling = false;
    const settle = (leaseOutcome: RuntimeLeaseOutcome): RuntimeLeaseSettlement => {
      if (settledResult !== null) {
        return { ...settledResult, alreadySettled: true };
      }
      if (settling) {
        return {
          kind: 'neutral',
          runtimeId: outcome.runtime.id,
          alreadySettled: true,
          healthGeneration: this.healthGeneration,
        };
      }
      settling = true;
      const runtimeId = outcome.runtime.id;
      const nowMs = leaseOutcome.nowMs ?? this.now();
      const isOutermostDefer = this.deferredNotificationQueue === null;
      const localQueue: Array<() => void> = [];
      if (isOutermostDefer) this.deferredNotificationQueue = localQueue;
      let result: RuntimeLeaseSettlement;
      try {
        switch (leaseOutcome.kind) {
          case 'success': {
            const effectiveFamily =
              leaseOutcome.modelFamily !== undefined
                ? normalizeModelFamily(leaseOutcome.modelFamily)
                : leaseModelFamily;
            const matchesObservedFam = effectiveFamily !== undefined && effectiveFamily === leaseModelFamily;
            const { cleared429, clearedAuth, clearedModelUnavailable } = this.applySuccessTransition(
              runtimeId,
              nowMs,
              healthGeneration,
              ctx.nowMs,
              effectiveFamily,
              {
                globalFailureId: observedGlobalFailureId,
                globalFailureRev: observedGlobalFailureRev,
                globalLast429At: observedGlobalLast429At,
                authId: observedAuthId,
                authRev: observedAuthRev,
                authAt: observedAuthAt,
                authProbationId: observedAuthProbationId,
                authProbationRev: observedAuthProbationRev,
                authProbationAt: observedAuthProbationAt,
                ...(matchesObservedFam
                  ? {
                      familyFailureId: observedFamilyFailureId,
                      familyFailureRev: observedFamilyFailureRev,
                      familyLast429AtMs: observedFamilyLast429AtMs,
                    }
                  : {}),
                ...(matchesObservedFam
                  ? {
                      modelUnavailableFailureId: observedModelUnavailableFailureId,
                      modelUnavailableFailureRev: observedModelUnavailableFailureRev,
                      modelUnavailableAt: observedModelUnavailableAt,
                    }
                  : {}),
              },
            );
            result = {
              kind: 'success',
              runtimeId,
              alreadySettled: false,
              clearedCooldown: cleared429,
              clearedAuthQuarantine: clearedAuth,
              clearedModelUnavailable,
              healthGeneration: this.healthGeneration,
            };
            break;
          }
          case 'rate_limit_429': {
            const effectiveFamily =
              leaseOutcome.modelFamily !== undefined
                ? normalizeModelFamily(leaseOutcome.modelFamily)
                : leaseModelFamily;
            const rl = this.recordRateLimit429(runtimeId, {
              retryAfterMs: leaseOutcome.retryAfterMs,
              reason: leaseOutcome.reason,
              nowMs,
              acquiredAtMs: ctx.nowMs,
              ...(effectiveFamily ? { modelFamily: effectiveFamily } : {}),
              probeContext: {
                releasingLease: true,
                actorId: ctx.actorId,
                ...(ctx.actorKind !== undefined ? { actorKind: ctx.actorKind } : {}),
                ...(ctx.actorRole !== undefined ? { actorRole: ctx.actorRole } : {}),
                ...(ctx.hostMaxConcurrency !== undefined ? { hostMaxConcurrency: ctx.hostMaxConcurrency } : {}),
                ...(ctx.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: ctx.activeBackgroundTasks } : {}),
                ...(ctx.workerLifecycleState !== undefined ? { workerLifecycleState: ctx.workerLifecycleState } : {}),
              },
            });
            result = {
              kind: 'rate_limit_429',
              runtimeId,
              alreadySettled: false,
              healthGeneration: this.healthGeneration,
              ...rl,
            };
            break;
          }
          case 'auth_required': {
            const authRes = this.recordAuthExpired(runtimeId, {
              reason: leaseOutcome.reason,
              errorCode: leaseOutcome.errorCode,
              quarantineMs: leaseOutcome.quarantineMs,
              alertDedupMs: leaseOutcome.alertDedupMs,
              nowMs,
              ...(leaseModelFamily ? { modelFamily: leaseModelFamily } : {}),
              probeContext: {
                releasingLease: true,
                actorId: ctx.actorId,
                ...(ctx.actorKind !== undefined ? { actorKind: ctx.actorKind } : {}),
                ...(ctx.actorRole !== undefined ? { actorRole: ctx.actorRole } : {}),
                ...(ctx.hostMaxConcurrency !== undefined ? { hostMaxConcurrency: ctx.hostMaxConcurrency } : {}),
                ...(ctx.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: ctx.activeBackgroundTasks } : {}),
                ...(ctx.workerLifecycleState !== undefined ? { workerLifecycleState: ctx.workerLifecycleState } : {}),
              },
            });
            result = {
              kind: 'auth_required',
              runtimeId,
              alreadySettled: false,
              healthGeneration: this.healthGeneration,
              ...authRes,
            };
            break;
          }
          case 'model_unavailable': {
            const effectiveFamily =
              leaseOutcome.modelFamily !== undefined
                ? normalizeModelFamily(leaseOutcome.modelFamily)
                : leaseModelFamily;
            const modelRes = this.recordModelUnavailable(runtimeId, {
              reason: leaseOutcome.reason,
              model: leaseOutcome.model,
              errorCode: leaseOutcome.errorCode,
              nowMs,
              ...(effectiveFamily ? { modelFamily: effectiveFamily } : {}),
              probeContext: {
                releasingLease: true,
                actorId: ctx.actorId,
                ...(ctx.actorKind !== undefined ? { actorKind: ctx.actorKind } : {}),
                ...(ctx.actorRole !== undefined ? { actorRole: ctx.actorRole } : {}),
                ...(ctx.hostMaxConcurrency !== undefined ? { hostMaxConcurrency: ctx.hostMaxConcurrency } : {}),
                ...(ctx.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: ctx.activeBackgroundTasks } : {}),
                ...(ctx.workerLifecycleState !== undefined ? { workerLifecycleState: ctx.workerLifecycleState } : {}),
              },
            });
            result = {
              kind: 'model_unavailable',
              runtimeId,
              alreadySettled: false,
              healthGeneration: this.healthGeneration,
              ...modelRes,
            };
            break;
          }
          case 'account_fatal_403': {
            const fatalRes = this.recordAccountFatal403(runtimeId, {
              reason: leaseOutcome.reason,
              errorCode: leaseOutcome.errorCode,
              nowMs,
            });
            result = {
              kind: 'account_fatal_403',
              runtimeId,
              alreadySettled: false,
              healthGeneration: this.healthGeneration,
              ...fatalRes,
            };
            break;
          }
          case 'neutral':
          default: {
            result = {
              kind: 'neutral',
              runtimeId,
              alreadySettled: false,
              healthGeneration: this.healthGeneration,
            };
            break;
          }
        }
        // Complete state transition & capacity decrement BEFORE publishing any synchronous listener
        // notifications so reentrant listener calls to lease.release()/settle() observe settledResult.
        settledResult = result;
        st.inFlight = Math.max(0, st.inFlight - 1);
        if (ctx.actorKind === 'root') st.rootInFlightCount = Math.max(0, (st.rootInFlightCount ?? 0) - 1);
        try { release?.(); } catch (err) { this.emitCapacityError(err, nowMs); }
        this.emitStateChange('released', runtimeId, outcome.runtime.agentType, nowMs);
      } finally {
        settling = false;
        if (isOutermostDefer) {
          this.deferredNotificationQueue = null;
          for (const fn of localQueue) fn();
        }
      }
      return result;
    };

    const lease = {
      runtime: outcome.runtime,
      reason: outcome.reason,
      switchedRuntime: outcome.switchedRuntime,
      suggestCompactHint: Boolean(outcome.suggestCompactHint),
      emergencyStandby: Boolean(outcome.emergencyStandby),
      acquiredAt: ctx.nowMs,
      ...(leaseModelFamily ? { modelFamily: leaseModelFamily } : {}),
      healthGeneration,
      get settled(): boolean {
        return settledResult !== null;
      },
      settle,
      release: () => {
        settle({ kind: 'neutral' });
      },
    };
    return { ok: true, lease };
  }

  private probeFailoverAvailability(
    agentType: string,
    failedRuntimeId: string,
    nowMs: number,
    fallbackRetryAfterMs: number,
    probeActorId: string,
    modelFamily?: string,
    liveProbeOpts?: {
      releasingLease?: boolean;
      actorId?: string;
      actorKind?: RuntimeSelectionContext['actorKind'];
      actorRole?: RuntimeSelectionContext['actorRole'];
      hostMaxConcurrency?: number;
      activeBackgroundTasks?: number;
      workerLifecycleState?: RuntimeSelectionContext['workerLifecycleState'];
    },
  ): {
    remainingHealthy: number;
    hasHealthyCoDuty: boolean;
    emergencyStandbyEligible: boolean;
    retryAfterMs: number;
    unavailableReason?:
      | 'no_runtimes_configured'
      | 'all_halted_fatal'
      | 'all_cooldown'
      | 'all_auth_required'
      | 'all_model_unavailable'
      | 'all_at_capacity';
  } {
    const normFam = normalizeModelFamily(modelFamily);
    // Skip re-advancing `failedRuntimeId` (caller just transitioned and probed it at `nowMs`),
    // avoiding a duplicate seed-credential filesystem probe during `recordAuthExpired`.
    this.refreshProfiles(agentType, nowMs, failedRuntimeId);
    const { snapshots: host } = this.hostSnapshots(undefined, nowMs, normFam);
    const snaps = host.filter((s) => s.profile.agentType === agentType.trim().toLowerCase());
    const remainingHealthy = snaps.filter((s) => s.profile.enabled && s.state === 'active').length;
    const probeSnapshots: RuntimeSnapshot[] = snaps.map((s) => ({
      ...s,
      inFlight: 0,
      available: s.state === 'active' ? getBaseSlotMaxConcurrency(s) : 0,
    }));
    const probe = this.safeSelect(probeSnapshots, {
      agentType,
      actorId: probeActorId,
      ...(normFam ? { modelFamily: normFam } : {}),
      priorRuntimeId: null,
      priorSessionId: null,
      priorLastTurnAtMs: null,
      priorCompacted: false,
      nowMs,
      hostInFlight: 0,
      probeOnly: true,
    });
    const hasHealthyCoDuty =
      (probe.ok && probe.runtime.id !== failedRuntimeId && !probe.emergencyStandby) ||
      (!probe.ok && probe.reason === 'all_at_capacity');
    const emergencyStandbyEligible = probe.ok && Boolean(probe.emergencyStandby);
    let retryAfterMs =
      hasHealthyCoDuty || emergencyStandbyEligible
        ? CO_DUTY_FAILOVER_RETRY_AFTER_MS
        : !probe.ok && probe.retryAfterMs !== undefined
          ? probe.retryAfterMs
          : fallbackRetryAfterMs;

    let unavailableReason:
      | 'no_runtimes_configured'
      | 'all_halted_fatal'
      | 'all_cooldown'
      | 'all_auth_required'
      | 'all_model_unavailable'
      | 'all_at_capacity'
      | undefined;
    if (!probe.ok) {
      unavailableReason = probe.reason;
    } else if (liveProbeOpts) {
      // Non-mutating selection against live load using the policy's real effective capacity
      // (including shift/standby/host caps), accounting for the lease currently being released.
      const releasing = liveProbeOpts.releasingLease === true;
      const liveSnapshots: RuntimeSnapshot[] = releasing
        ? snaps.map((s) => {
            if (s.profile.id !== failedRuntimeId) return s;
            const nextInFlight = Math.max(0, s.inFlight - 1);
            return {
              ...s,
              inFlight: nextInFlight,
              available: s.state === 'active' ? Math.max(0, getBaseSlotMaxConcurrency(s) - nextInFlight) : 0,
            };
          })
        : snaps;
      const liveHostInFlight = Math.max(0, host.reduce((n, s) => n + s.inFlight, 0) - (releasing ? 1 : 0));
      const liveSelection = this.safeSelect(liveSnapshots, {
        agentType,
        actorId: liveProbeOpts.actorId ?? probeActorId,
        ...(liveProbeOpts.actorKind !== undefined ? { actorKind: liveProbeOpts.actorKind } : {}),
        ...(liveProbeOpts.actorRole !== undefined ? { actorRole: liveProbeOpts.actorRole } : {}),
        ...(normFam ? { modelFamily: normFam } : {}),
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: true,
        nowMs,
        hostInFlight: liveHostInFlight,
        ...(liveProbeOpts.hostMaxConcurrency !== undefined ? { hostMaxConcurrency: liveProbeOpts.hostMaxConcurrency } : {}),
        ...(liveProbeOpts.activeBackgroundTasks !== undefined ? { activeBackgroundTasks: liveProbeOpts.activeBackgroundTasks } : {}),
        ...(liveProbeOpts.workerLifecycleState !== undefined ? { workerLifecycleState: liveProbeOpts.workerLifecycleState } : {}),
        probeOnly: true,
      });
      if (!liveSelection.ok) {
        unavailableReason = liveSelection.reason;
        if (liveSelection.reason === 'all_cooldown' && liveSelection.retryAfterMs !== undefined) {
          retryAfterMs = liveSelection.retryAfterMs;
        }
      }
    }
    return {
      remainingHealthy,
      hasHealthyCoDuty,
      emergencyStandbyEligible,
      retryAfterMs,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  }

  private applySuccessTransition(
    runtimeId: string,
    nowMs: number,
    healthGeneration?: number,
    acquiredAtMs?: number,
    modelFamily?: string,
    observed?: {
      globalFailureId?: string | null;
      globalFailureRev?: number | null;
      globalLast429At?: number | null;
      authId?: string | null;
      authRev?: number | null;
      authAt?: number | null;
      authProbationId?: string | null;
      authProbationRev?: number | null;
      authProbationAt?: number | null;
      familyFailureId?: string | null;
      familyFailureRev?: number | null;
      familyLast429AtMs?: number | null;
      modelUnavailableFailureId?: string | null;
      modelUnavailableFailureRev?: number | null;
      modelUnavailableAt?: number | null;
    },
  ): { cleared429: boolean; clearedAuth: boolean; clearedModelUnavailable: boolean } {
    const st = this.states.get(runtimeId);
    if (!st) return { cleared429: false, clearedAuth: false, clearedModelUnavailable: false };
    const normFam = normalizeModelFamily(modelFamily);
    st.lastUsedAt = st.lastUsedAt === null ? nowMs : Math.max(st.lastUsedAt, nowMs);
    const last429Gen = st.last429Gen ?? 0;
    const authQuarantineGen = st.authQuarantineGen ?? 0;
    // Monotonic healthGeneration is authoritative whenever provided (immune to same-ms / clock-skew races).
    // Legacy generation-less callers must strictly post-date (`>`) the failure timestamp so a same-ms
    // legacy recordSuccess cannot accidentally clear a newer failure.
    const canClearGlobal429 =
      st.last429At === null ||
      (healthGeneration !== undefined
        ? healthGeneration >= last429Gen
        : acquiredAtMs !== undefined
          ? acquiredAtMs > st.last429At
          : st.cooldownUntil === null || st.cooldownUntil <= nowMs);
    const canClearAuth =
      st.authQuarantinedAt === null ||
      (healthGeneration !== undefined
        ? healthGeneration >= authQuarantineGen
        : acquiredAtMs !== undefined
          ? acquiredAtMs > st.authQuarantinedAt
          : st.authQuarantinedUntil === null || st.authQuarantinedUntil <= nowMs);
    const clearedGlobal429 = canClearGlobal429 && (st.consecutive429s > 0 || st.cooldownUntil !== null);
    const clearedAuth = canClearAuth && (st.authQuarantinedUntil !== null || st.authQuarantinedAt !== null);
    let clearedModelUnavailable = false;

    const ops: RuntimeStateMutationOp[] = [];
    const ts = acquiredAtMs ?? nowMs;
    if (clearedGlobal429) {
      const expGlobalId =
        observed?.globalFailureId !== undefined ? observed.globalFailureId : (st.committedGlobalFailureId ?? null);
      const expGlobalRev =
        observed?.globalFailureRev !== undefined ? observed.globalFailureRev : (st.committedGlobalFailureRev ?? null);
      const expGlobalLast =
        observed?.globalLast429At !== undefined ? observed.globalLast429At : (st.committedGlobalLast429At ?? null);
      st.consecutive429s = 0;
      st.cooldownUntil = null;
      st.globalFailureId = null;
      st.globalFailureRev = null;
      ops.push({
        kind: 'clear_global_429',
        runtimeId,
        clearedAtMs: ts,
        expectedFailureId: expGlobalId,
        expectedFailureRev: expGlobalRev,
        expectedLast429AtMs: expGlobalLast,
        lastUsedAt: nowMs,
      });
    }

    let clearedFamily = false;
    if (normFam && st.cooldownByFamily) {
      const famSt = st.cooldownByFamily[normFam];
      if (famSt) {
        const famGen = famSt.last429Gen ?? 0;
        const canClearFam =
          famSt.last429AtMs === null ||
          (healthGeneration !== undefined
            ? healthGeneration >= famGen
            : acquiredAtMs !== undefined
              ? acquiredAtMs > famSt.last429AtMs
              : famSt.cooldownUntil === null || famSt.cooldownUntil <= nowMs);
        if (canClearFam && (famSt.consecutive429s > 0 || famSt.cooldownUntil !== null)) {
          const expFamId =
            observed?.familyFailureId !== undefined ? observed.familyFailureId : (famSt.committedFailureId ?? null);
          const expFamRev =
            observed?.familyFailureRev !== undefined ? observed.familyFailureRev : (famSt.committedFailureRev ?? null);
          const expFamLast =
            observed?.familyLast429AtMs !== undefined ? observed.familyLast429AtMs : (famSt.committedLast429AtMs ?? null);
          delete st.cooldownByFamily[normFam];
          if (Object.keys(st.cooldownByFamily).length === 0) {
            delete st.cooldownByFamily;
          }
          clearedFamily = true;
          ops.push({
            kind: 'clear_family_429',
            runtimeId,
            family: normFam,
            clearedAtMs: ts,
            expectedFailureId: expFamId,
            expectedFailureRev: expFamRev,
            expectedLast429AtMs: expFamLast,
            lastUsedAt: nowMs,
          });
        }
      }
    }

    const cleared429 = clearedGlobal429 || clearedFamily;
    if (normFam && st.modelUnavailableByFamily) {
      const modelSt = st.modelUnavailableByFamily[normFam];
      if (modelSt) {
        const modelGen = modelSt.lastUnavailableGen ?? 0;
        const canClearModel =
          healthGeneration !== undefined
            ? healthGeneration >= modelGen
            : acquiredAtMs !== undefined
              ? acquiredAtMs > modelSt.unavailableAtMs
              : false;
        if (canClearModel) {
          const expModelId =
            observed?.modelUnavailableFailureId !== undefined
              ? observed.modelUnavailableFailureId
              : (modelSt.committedFailureId ?? null);
          const expModelRev =
            observed?.modelUnavailableFailureRev !== undefined
              ? observed.modelUnavailableFailureRev
              : (modelSt.committedFailureRev ?? null);
          const expModelAt =
            observed?.modelUnavailableAt !== undefined
              ? observed.modelUnavailableAt
              : (modelSt.committedUnavailableAtMs ?? null);
          delete st.modelUnavailableByFamily[normFam];
          if (Object.keys(st.modelUnavailableByFamily).length === 0) delete st.modelUnavailableByFamily;
          clearedModelUnavailable = true;
          ops.push({
            kind: 'clear_model_unavailable',
            runtimeId,
            family: normFam,
            clearedAtMs: ts,
            expectedFailureId: expModelId,
            expectedFailureRev: expModelRev,
            expectedUnavailableAtMs: expModelAt,
            lastUsedAt: nowMs,
          });
        }
      }
    }
    const authProbationGen = st.authProbationGen ?? 0;
    const canClearProbation =
      (st.authProbationAt ?? null) === null ||
      (healthGeneration !== undefined
        ? healthGeneration >= authProbationGen
        : acquiredAtMs !== undefined
          ? acquiredAtMs > (st.authProbationAt ?? 0)
          : (st.authProbationUntil ?? null) === null || st.authProbationUntil! <= nowMs);
    if (canClearProbation) {
      this.authProbations.delete(runtimeId);
      if ((st.authProbationUntil ?? null) !== null || (st.authProbationAt ?? null) !== null) {
        const expProbId =
          observed?.authProbationId !== undefined ? observed.authProbationId : (st.committedAuthProbationId ?? null);
        const expProbRev =
          observed?.authProbationRev !== undefined ? observed.authProbationRev : (st.committedAuthProbationRev ?? null);
        const expProbAt =
          observed?.authProbationAt !== undefined ? observed.authProbationAt : (st.committedAuthProbationAt ?? null);
        this.clearAuthProbationFields(st, runtimeId);
        ops.push({
          kind: 'clear_auth_probation',
          runtimeId,
          clearedAtMs: ts,
          expectedProbationId: expProbId,
          expectedProbationRev: expProbRev,
          expectedProbationAt: expProbAt,
          lastUsedAt: nowMs,
        });
      }
    }
    const successAgentType = this.profileById.get(runtimeId)?.agentType;
    if (successAgentType) {
      this.authPoolExhaustedAlertedByAgent.delete(successAgentType);
      this.lastAllAuthReprobeAtByAgent.delete(successAgentType);
    }
    if (clearedAuth) {
      const expAuthId = observed?.authId !== undefined ? observed.authId : (st.committedAuthId ?? null);
      const expAuthRev = observed?.authRev !== undefined ? observed.authRev : (st.committedAuthRev ?? null);
      const expAuthAt = observed?.authAt !== undefined ? observed.authAt : (st.committedAuthAt ?? null);
      this.clearAuthQuarantineFields(st, runtimeId, true);
      ops.push({
        kind: 'clear_auth_quarantine',
        runtimeId,
        clearedAtMs: ts,
        expectedAuthId: expAuthId,
        expectedAuthRev: expAuthRev,
        expectedAuthAt: expAuthAt,
        lastUsedAt: nowMs,
      });
    }
    if (ops.length > 0) {
      this.enqueuePersistOps(ops);
      const agentType = this.profileById.get(runtimeId)?.agentType;
      if (cleared429) {
        this.emitStateChange('cooldown_cleared', runtimeId, agentType, nowMs, normFam);
      }
      if (clearedAuth) this.emitStateChange('auth_quarantine_cleared', runtimeId, agentType, nowMs);
      if (clearedModelUnavailable) this.emitStateChange('model_unavailable', runtimeId, agentType, nowMs, normFam);
    }
    return { cleared429, clearedAuth, clearedModelUnavailable };
  }

  recordSuccess(
    runtimeId: string,
    nowMs: number = this.now(),
    acquiredAtMs?: number,
    healthGeneration?: number,
    modelFamily?: string,
  ): void {
    this.applySuccessTransition(
      runtimeId,
      nowMs,
      healthGeneration,
      acquiredAtMs,
      modelFamily,
    );
  }

  /**
   * Records that a pooled slot rejected a known model family. The incompatibility
   * is scoped to that family, so the same account remains eligible for its other
   * supported families. There is no expiry because the account entitlement does
   * not change during a turn. A later successful lease for the same family clears
   * the entry through the compare-and-clear path in `applySuccessTransition`.
   */
  recordModelUnavailable(
    runtimeId: string,
    opts: {
      reason?: string;
      model?: string;
      errorCode?: string;
      modelFamily?: string;
      nowMs?: number;
      probeContext?: {
        releasingLease?: boolean;
        actorId?: string;
        actorKind?: RuntimeSelectionContext['actorKind'];
        actorRole?: RuntimeSelectionContext['actorRole'];
        hostMaxConcurrency?: number;
        activeBackgroundTasks?: number;
        workerLifecycleState?: RuntimeSelectionContext['workerLifecycleState'];
      };
    } = {},
  ): RecordModelUnavailableResult {
    const nowMs = opts.nowMs ?? this.now();
    if (this.dataDir) this.syncCommittedStateFromDisk(nowMs);
    const normFam = normalizeModelFamily(opts.modelFamily);
    const profile = this.profileById.get(runtimeId);
    const st = this.states.get(runtimeId);
    const fallbackRetryAfterMs = CO_DUTY_FAILOVER_RETRY_AFTER_MS;
    if (!profile || !st || !normFam) {
      return {
        ...(normFam ? { modelFamily: normFam } : {}),
        unavailableAtMs: nowMs,
        alreadyUnavailable: false,
        remainingHealthy: 0,
        hasHealthyCoDuty: false,
        emergencyStandbyEligible: false,
        retryAfterMs: fallbackRetryAfterMs,
      };
    }

    const existing = st.modelUnavailableByFamily?.[normFam];
    const alreadyUnavailable = Boolean(existing);
    if (!existing) {
      const failureId = createRuntimeFaultId();
      this.healthGeneration += 1;
      if (!st.modelUnavailableByFamily) st.modelUnavailableByFamily = {};
      st.modelUnavailableByFamily[normFam] = {
        unavailableAtMs: nowMs,
        model: opts.model?.trim() || null,
        errorCode: opts.errorCode?.trim() || null,
        reason: opts.reason?.trim() || null,
        lastUnavailableGen: this.healthGeneration,
        failureId,
        failureRev: null,
      };
      this.enqueuePersistOps([
        {
          kind: 'record_model_unavailable',
          runtimeId,
          family: normFam,
          unavailableAtMs: nowMs,
          failureId,
          ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
          ...(opts.errorCode?.trim() ? { errorCode: opts.errorCode.trim() } : {}),
          ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}),
          lastUsedAt: st.lastUsedAt,
        },
      ]);
      this.emitStateChange('model_unavailable', runtimeId, profile.agentType, nowMs, normFam);
    }

    const unavailableAtMs = st.modelUnavailableByFamily?.[normFam]?.unavailableAtMs ?? nowMs;
    const { remainingHealthy, hasHealthyCoDuty, emergencyStandbyEligible, retryAfterMs, unavailableReason } =
      this.probeFailoverAvailability(
        profile.agentType,
        runtimeId,
        nowMs,
        fallbackRetryAfterMs,
        '__probe_model_unavailable__',
        normFam,
        opts.probeContext ?? {},
      );
    return {
      modelFamily: normFam,
      unavailableAtMs,
      alreadyUnavailable,
      remainingHealthy,
      hasHealthyCoDuty,
      emergencyStandbyEligible,
      retryAfterMs,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  }

  /**
   * Quarantine a runtime whose CLI login/auth session expired or is missing (distinct from
   * HTTP 403 `account_fatal` ToS bans). Excludes the slot from BOTH normal shift selection and
   * emergency standby until manually re-logged-in (seed credential mtime update / explicit clear)
   * or quarantine TTL expiry. Emits at most one deduplicated low-noise warn alert per transition.
   */
  recordAuthExpired(
    runtimeId: string,
    opts: {
      reason?: string;
      errorCode?: string;
      quarantineMs?: number;
      alertDedupMs?: number;
      nowMs?: number;
      modelFamily?: string;
      probeContext?: {
        releasingLease?: boolean;
        actorId?: string;
        actorKind?: RuntimeSelectionContext['actorKind'];
        actorRole?: RuntimeSelectionContext['actorRole'];
        hostMaxConcurrency?: number;
        activeBackgroundTasks?: number;
        workerLifecycleState?: RuntimeSelectionContext['workerLifecycleState'];
      };
    } = {},
  ): RecordAuthExpiredResult {
    const nowMs = opts.nowMs ?? this.now();
    const profile = this.profileById.get(runtimeId);
    const st = this.states.get(runtimeId);
    const rawQMs = opts.quarantineMs ?? DEFAULT_AUTH_QUARANTINE_MS;
    const quarantineMs = Number.isFinite(rawQMs) && rawQMs > 0
      ? Math.max(1_000, Math.min(MAX_AUTH_QUARANTINE_MS, Math.round(rawQMs)))
      : DEFAULT_AUTH_QUARANTINE_MS;
    if (!profile || !st) {
      return {
        quarantineMs,
        quarantinedUntil: nowMs + quarantineMs,
        alreadyQuarantined: false,
        alertEmitted: false,
        remainingHealthy: 0,
        hasHealthyCoDuty: false,
        emergencyStandbyEligible: false,
        retryAfterMs: quarantineMs,
      };
    }

    const alreadyQuarantined = st.authQuarantinedUntil !== null && st.authQuarantinedUntil > nowMs;
    const errorCode = opts.errorCode?.trim() || 'AUTH_REQUIRED';
    const reason = opts.reason?.trim() || 'authentication required';
    const alertDedupMs =
      typeof opts.alertDedupMs === 'number' && Number.isFinite(opts.alertDedupMs) && opts.alertDedupMs >= 0
        ? opts.alertDedupMs
        : DEFAULT_AUTH_ALERT_DEDUP_MS;

    const authId = createRuntimeFaultId();
    this.healthGeneration += 1;
    st.authQuarantineGen = this.healthGeneration;
    st.authQuarantinedAt = nowMs;
    st.authQuarantinedUntil = Math.max(st.authQuarantinedUntil ?? 0, nowMs + quarantineMs);
    st.authQuarantineReason = reason;
    st.authQuarantineErrorCode = errorCode;
    st.authId = authId;
    st.authRev = null;
    this.clearAuthProbationFields(st, runtimeId);
    this.lastAllAuthReprobeAtByAgent.delete(profile.agentType);
    const credObs = probeSeedCredentialObservation(profile, this.env);
    const prevCredObs = this.lastCredentialObservations.get(runtimeId);
    this.lastCredentialObservations.set(runtimeId, credObs);
    this.authQuarantineSeedObservations.set(runtimeId, credObs);
    st.authQuarantineSeedMtimeMs =
      credObs.kind === 'present'
        ? credObs.maxMtimeMs
        : credObs.kind === 'absent'
          ? 0
          : null;
    st.authQuarantineSeedHash = buildCombinedSeedHash(credObs);
    if (credObs.kind === 'unreadable' && prevCredObs?.kind !== 'unreadable') {
      this.emitAlert({
        level: 'warn',
        code: 'runtime_credential_unreadable',
        runtimeId,
        ts: nowMs,
        message: `Seed credential probe for runtime "${runtimeId}" is unreadable (${credObs.errorCodes.join(', ') || 'FS_ERROR'}); keeping auth_required quarantine intact`,
      });
    }

    const withinAlertDedup = st.lastAuthAlertAt !== null && nowMs - st.lastAuthAlertAt < alertDedupMs;
    const alertEmitted = !alreadyQuarantined && !withinAlertDedup;
    if (alertEmitted) {
      st.lastAuthAlertAt = nowMs;
    }

    this.enqueuePersistOps([
      {
        kind: 'record_auth_expired',
        runtimeId,
        authQuarantinedAt: st.authQuarantinedAt,
        authQuarantinedUntil: st.authQuarantinedUntil,
        authQuarantineReason: st.authQuarantineReason,
        authQuarantineErrorCode: st.authQuarantineErrorCode,
        authQuarantineSeedMtimeMs: st.authQuarantineSeedMtimeMs,
        authQuarantineSeedHash: st.authQuarantineSeedHash ?? null,
        lastAuthAlertAt: st.lastAuthAlertAt,
        authId,
      },
    ]);

    const { remainingHealthy, hasHealthyCoDuty, emergencyStandbyEligible, retryAfterMs, unavailableReason } =
      this.probeFailoverAvailability(
        profile.agentType,
        runtimeId,
        nowMs,
        quarantineMs,
        '__probe_auth_failover__',
        opts.modelFamily,
        opts.probeContext ?? {},
      );

    const isPoolAuthExhausted =
      remainingHealthy === 0 &&
      unavailableReason !== 'all_cooldown' &&
      unavailableReason !== 'all_at_capacity' &&
      unavailableReason !== 'all_model_unavailable';
    const poolExhaustedAlertEmitted =
      isPoolAuthExhausted && !this.authPoolExhaustedAlertedByAgent.has(profile.agentType);
    if (poolExhaustedAlertEmitted) {
      this.authPoolExhaustedAlertedByAgent.add(profile.agentType);
    }

    this.emitStateChange('auth_required', runtimeId, profile.agentType, nowMs);

    if (alertEmitted) {
      this.emitAlert({
        level: 'warn',
        code: 'runtime_auth_required',
        runtimeId,
        ts: nowMs,
        message: `Runtime "${runtimeId}" quarantined (${errorCode}): ${reason}. Re-authenticate this slot (e.g. run '${profile.agentType}' to log in) to restore it. Remaining active runtimes: ${remainingHealthy}`,
      });
    }
    if (poolExhaustedAlertEmitted) {
      this.emitAlert({
        level: 'error',
        code: 'runtime_auth_pool_exhausted',
        runtimeId,
        ts: nowMs,
        message: `All runtime slots for "${profile.agentType}" are auth_required (last failed slot "${runtimeId}", ${errorCode}): ${reason}. Remaining active runtimes: 0`,
      });
    }

    return {
      quarantineMs,
      quarantinedUntil: st.authQuarantinedUntil,
      alreadyQuarantined,
      alertEmitted,
      poolExhaustedAlertEmitted,
      remainingHealthy,
      hasHealthyCoDuty,
      emergencyStandbyEligible,
      retryAfterMs,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  }

  /**
   * Short probation handler for ambiguous startup auth-timeout failures (e.g., `"authentication failed or timed out"`
   * without explicit HTTP 401 or server revocation signal).
   * - Strike 1 (or concurrent hits within the active probation window): places the slot into a short local
   *   cooldown (`DEFAULT_AUTH_PROBATION_COOLDOWN_MS`, 45s) so the turn fails over cleanly without triggering
   *   a 4-hour `auth_required` quarantine or external user alerts.
   * - Strike 2+ AFTER the probation cooldown has elapsed (within `AUTH_PROBATION_WINDOW_MS`): returns
   *   `promotedToAuthRequired: true` so the caller can escalate to full `auth_required` quarantine.
   */
  recordAuthProbation(
    runtimeId: string,
    opts: {
      reason?: string;
      errorCode?: string;
      probationMs?: number;
      nowMs?: number;
      actorId?: string;
      modelFamily?: string;
      probeContext?: {
        releasingLease?: boolean;
        actorId?: string;
        actorKind?: RuntimeSelectionContext['actorKind'];
        actorRole?: RuntimeSelectionContext['actorRole'];
        hostMaxConcurrency?: number;
        activeBackgroundTasks?: number;
        workerLifecycleState?: RuntimeSelectionContext['workerLifecycleState'];
      };
    } = {},
  ): RecordAuthProbationResult {
    const nowMs = opts.nowMs ?? this.now();
    this.syncCommittedStateFromDisk(nowMs);
    const profile = this.profileById.get(runtimeId);
    const st = this.states.get(runtimeId);
    const rawProbMs = opts.probationMs ?? DEFAULT_AUTH_PROBATION_COOLDOWN_MS;
    const probationMs =
      Number.isFinite(rawProbMs) && rawProbMs > 0
        ? Math.max(1_000, Math.min(5 * 60_000, Math.round(rawProbMs)))
        : DEFAULT_AUTH_PROBATION_COOLDOWN_MS;

    if (!profile || !st) {
      return {
        promotedToAuthRequired: false,
        probationMs,
        cooldownUntil: nowMs + probationMs,
        strikes: 1,
        remainingHealthy: 0,
        hasHealthyCoDuty: false,
        emergencyStandbyEligible: false,
        retryAfterMs: probationMs,
      };
    }

    const prev = this.authProbations.get(runtimeId);
    const freshPrev = prev && nowMs - prev.lastAtMs <= AUTH_PROBATION_WINDOW_MS ? prev : undefined;
    const isConfirmedRepeat = Boolean(freshPrev && nowMs >= freshPrev.probationUntilMs);
    if (isConfirmedRepeat && freshPrev) {
      const prevProbId = st.committedAuthProbationId ?? null;
      const prevProbRev = st.committedAuthProbationRev ?? null;
      const prevProbAt = st.committedAuthProbationAt ?? null;
      this.clearAuthProbationFields(st, runtimeId);
      this.enqueuePersistOps([
        {
          kind: 'clear_auth_probation',
          runtimeId,
          clearedAtMs: nowMs,
          expectedProbationId: prevProbId,
          expectedProbationRev: prevProbRev,
          expectedProbationAt: prevProbAt,
          force: true,
        },
      ]);
      return {
        promotedToAuthRequired: true,
        probationMs,
        cooldownUntil: nowMs + probationMs,
        strikes: freshPrev.strikes + 1,
        remainingHealthy: 0,
        hasHealthyCoDuty: false,
        emergencyStandbyEligible: false,
        retryAfterMs: probationMs,
      };
    }

    // Keep an already-active probation deadline fixed (non-sliding) so concurrent or repeated
    // failures within the probation window never push `probationUntilMs` forward indefinitely and
    // block promotion to `auth_required`. Persist `authProbationUntil`/`authProbationReason` via
    // `pendingOps` so `reconcileCommittedRuntimeStates` never wipes probation cooldown and peers +
    // Gateway observe the `probation` state.
    const probationUntil =
      freshPrev && freshPrev.probationUntilMs > nowMs
        ? freshPrev.probationUntilMs
        : nowMs + probationMs;
    const cooldownUntil = Math.max(st.cooldownUntil ?? 0, probationUntil);
    const probationReason = opts.reason?.trim() || st.authProbationReason || 'auth_probation';
    const probationId = createRuntimeFaultId();
    this.healthGeneration += 1;
    st.authProbationGen = this.healthGeneration;
    st.authProbationAt = nowMs;
    st.authProbationUntil = probationUntil;
    st.authProbationReason = probationReason;
    st.authProbationId = probationId;
    st.authProbationRev = null;
    const actorIds = freshPrev ? new Set(freshPrev.actorIds) : new Set<string>();
    if (opts.actorId) actorIds.add(opts.actorId);
    const strikes = freshPrev ? freshPrev.strikes + 1 : 1;
    st.authProbationStrikes = strikes;
    this.authProbations.set(runtimeId, {
      strikes,
      firstAtMs: freshPrev?.firstAtMs ?? nowMs,
      lastAtMs: nowMs,
      probationUntilMs: probationUntil,
      actorIds,
    });
    this.enqueuePersistOps([
      {
        kind: 'record_auth_probation',
        runtimeId,
        authProbationAt: nowMs,
        authProbationUntil: probationUntil,
        authProbationReason: probationReason,
        authProbationStrikes: strikes,
        authProbationId: probationId,
      },
    ]);

    const { remainingHealthy, hasHealthyCoDuty, emergencyStandbyEligible, retryAfterMs, unavailableReason } =
      this.probeFailoverAvailability(
        profile.agentType,
        runtimeId,
        nowMs,
        probationMs,
        '__probe_auth_probation__',
        opts.modelFamily,
        opts.probeContext ?? {},
      );

    return {
      promotedToAuthRequired: false,
      probationMs,
      cooldownUntil,
      strikes,
      remainingHealthy,
      hasHealthyCoDuty,
      emergencyStandbyEligible,
      retryAfterMs,
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  }

  /** Explicit operator recovery: clear auth-required quarantine for a re-authenticated runtime slot. */
  clearAuthQuarantine(runtimeId: string, nowMs: number = this.now()): boolean {
    const st = this.states.get(runtimeId);
    if (!st) return false;
    const wasQuarantined = st.authQuarantinedUntil !== null || st.authQuarantinedAt !== null;
    if (!wasQuarantined) return false;
    const prevAuthId = st.committedAuthId ?? null;
    const prevAuthRev = st.committedAuthRev ?? null;
    const prevAuthAt = st.committedAuthAt ?? null;
    this.clearAuthQuarantineFields(st, runtimeId, true);
    this.clearAuthProbationFields(st, runtimeId);
    const clearedAgentType = this.profileById.get(runtimeId)?.agentType;
    if (clearedAgentType) {
      this.authPoolExhaustedAlertedByAgent.delete(clearedAgentType);
      this.lastAllAuthReprobeAtByAgent.delete(clearedAgentType);
    }
    this.enqueuePersistOps([
      {
        kind: 'clear_auth_quarantine',
        runtimeId,
        clearedAtMs: nowMs,
        expectedAuthId: prevAuthId,
        expectedAuthRev: prevAuthRev,
        expectedAuthAt: prevAuthAt,
        force: true,
      },
    ]);
    this.emitStateChange('auth_quarantine_cleared', runtimeId, this.profileById.get(runtimeId)?.agentType, nowMs);
    return true;
  }

  recordRateLimit429(
    runtimeId: string,
    opts: {
      retryAfterMs?: number | null;
      reason?: string;
      nowMs?: number;
      acquiredAtMs?: number;
      modelFamily?: string;
      probeContext?: {
        releasingLease?: boolean;
        actorId?: string;
        actorKind?: RuntimeSelectionContext['actorKind'];
        actorRole?: RuntimeSelectionContext['actorRole'];
        hostMaxConcurrency?: number;
        activeBackgroundTasks?: number;
        workerLifecycleState?: RuntimeSelectionContext['workerLifecycleState'];
      };
    } = {},
  ): RecordRateLimit429Result {
    const nowMs = opts.nowMs ?? this.now();
    if (this.dataDir) {
      this.syncCommittedStateFromDisk(nowMs);
    }
    const normFam = normalizeModelFamily(opts.modelFamily);
    const profile = this.profileById.get(runtimeId);
    const st = this.states.get(runtimeId);
    if (!profile || !st) {
      return {
        cooldownMs: COOLDOWN_LADDER_MS[0], cooldownUntil: nowMs + COOLDOWN_LADDER_MS[0], consecutive429s: 1,
        hasHealthyCoDuty: false, emergencyStandbyEligible: false, retryAfterMs: COOLDOWN_LADDER_MS[0],
        ...(normFam ? { modelFamily: normFam } : {}),
      };
    }

    const vendorMs = typeof opts.retryAfterMs === 'number' && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0
      ? Math.max(MIN_RUNTIME_VENDOR_RETRY_AFTER_MS, Math.min(MAX_RUNTIME_VENDOR_RETRY_AFTER_MS, Math.round(opts.retryAfterMs)))
      : null;
    const acquiredAtMs =
      typeof opts.acquiredAtMs === 'number' && Number.isFinite(opts.acquiredAtMs)
        ? opts.acquiredAtMs
        : undefined;

    let cooldownMs: number;
    let cooldownUntil: number;
    let consecutive429s: number;

    if (normFam) {
      if (!st.cooldownByFamily) st.cooldownByFamily = {};
      const famSt = st.cooldownByFamily[normFam] ?? {
        cooldownUntil: null,
        consecutive429s: 0,
        last429AtMs: null,
        last429Gen: 0,
        failureId: null,
        failureRev: null,
      };
      const prevConsecutive = famSt.consecutive429s;
      const prevLast429At = famSt.last429AtMs;
      const prevCooldownUntil = famSt.cooldownUntil;
      const isSameBatch =
        acquiredAtMs !== undefined &&
        prevConsecutive > 0 &&
        prevLast429At !== null &&
        acquiredAtMs <= prevLast429At;

      if (isSameBatch) {
        consecutive429s = prevConsecutive;
        const ladderMs = COOLDOWN_LADDER_MS[Math.min(consecutive429s - 1, COOLDOWN_LADDER_MS.length - 1)]!;
        const candidateUntil = vendorMs !== null ? nowMs + vendorMs : 0;
        const nextUntil = Math.max(prevCooldownUntil ?? 0, candidateUntil);
        if (nextUntil > (prevCooldownUntil ?? 0)) {
          const failureId = createRuntimeFaultId();
          this.healthGeneration += 1;
          const nextLast429At = Math.max(prevLast429At, nowMs);
          famSt.last429Gen = this.healthGeneration;
          famSt.cooldownUntil = nextUntil;
          famSt.last429AtMs = nextLast429At;
          famSt.failureId = failureId;
          famSt.failureRev = null;
          st.cooldownByFamily[normFam] = famSt;
          cooldownUntil = nextUntil;
          cooldownMs = vendorMs ?? Math.max(1_000, cooldownUntil - nowMs);
          this.enqueuePersistOps([
            {
              kind: 'record_family_429',
              runtimeId,
              family: normFam,
              cooldownUntil,
              consecutive429s,
              last429AtMs: nextLast429At,
              failureId,
              lastUsedAt: st.lastUsedAt,
            },
          ]);
        } else {
          st.cooldownByFamily[normFam] = famSt;
          cooldownUntil = prevCooldownUntil !== null && prevCooldownUntil > nowMs ? prevCooldownUntil : nowMs;
          cooldownMs =
            prevCooldownUntil !== null && prevCooldownUntil > nowMs
              ? Math.max(1_000, prevCooldownUntil - nowMs)
              : ladderMs;
        }
      } else {
        const failureId = createRuntimeFaultId();
        this.healthGeneration += 1;
        famSt.consecutive429s = Math.min(COOLDOWN_LADDER_MS.length, famSt.consecutive429s + 1);
        cooldownMs = vendorMs ?? COOLDOWN_LADDER_MS[Math.min(famSt.consecutive429s - 1, COOLDOWN_LADDER_MS.length - 1)]!;
        famSt.last429Gen = this.healthGeneration;
        famSt.cooldownUntil = Math.max(famSt.cooldownUntil ?? 0, nowMs + cooldownMs);
        famSt.last429AtMs = nowMs;
        famSt.failureId = failureId;
        famSt.failureRev = null;
        st.cooldownByFamily[normFam] = famSt;
        cooldownUntil = famSt.cooldownUntil;
        consecutive429s = famSt.consecutive429s;
        this.enqueuePersistOps([
          {
            kind: 'record_family_429',
            runtimeId,
            family: normFam,
            cooldownUntil,
            consecutive429s,
            last429AtMs: nowMs,
            failureId,
            lastUsedAt: st.lastUsedAt,
          },
        ]);
      }
    } else {
      const prevConsecutive = st.consecutive429s;
      const prevLast429At = st.last429At;
      const prevCooldownUntil = st.cooldownUntil;
      const isSameBatch =
        acquiredAtMs !== undefined &&
        prevConsecutive > 0 &&
        prevLast429At !== null &&
        acquiredAtMs <= prevLast429At;

      if (isSameBatch) {
        consecutive429s = prevConsecutive;
        const ladderMs = COOLDOWN_LADDER_MS[Math.min(consecutive429s - 1, COOLDOWN_LADDER_MS.length - 1)]!;
        const candidateUntil = vendorMs !== null ? nowMs + vendorMs : 0;
        const nextUntil = Math.max(prevCooldownUntil ?? 0, candidateUntil);
        if (nextUntil > (prevCooldownUntil ?? 0)) {
          const failureId = createRuntimeFaultId();
          this.healthGeneration += 1;
          const nextLast429At = Math.max(prevLast429At, nowMs);
          st.last429Gen = this.healthGeneration;
          st.cooldownUntil = nextUntil;
          st.last429At = nextLast429At;
          st.globalFailureId = failureId;
          st.globalFailureRev = null;
          cooldownUntil = nextUntil;
          cooldownMs = vendorMs ?? Math.max(1_000, cooldownUntil - nowMs);
          this.enqueuePersistOps([
            {
              kind: 'record_global_429',
              runtimeId,
              cooldownUntil,
              consecutive429s,
              last429At: nextLast429At,
              failureId,
              lastUsedAt: st.lastUsedAt,
            },
          ]);
        } else {
          cooldownUntil = prevCooldownUntil !== null && prevCooldownUntil > nowMs ? prevCooldownUntil : nowMs;
          cooldownMs =
            prevCooldownUntil !== null && prevCooldownUntil > nowMs
              ? Math.max(1_000, prevCooldownUntil - nowMs)
              : ladderMs;
        }
      } else {
        const failureId = createRuntimeFaultId();
        this.healthGeneration += 1;
        st.consecutive429s = Math.min(COOLDOWN_LADDER_MS.length, st.consecutive429s + 1);
        cooldownMs = vendorMs ?? COOLDOWN_LADDER_MS[Math.min(st.consecutive429s - 1, COOLDOWN_LADDER_MS.length - 1)]!;
        st.last429Gen = this.healthGeneration;
        st.cooldownUntil = Math.max(st.cooldownUntil ?? 0, nowMs + cooldownMs);
        st.last429At = nowMs;
        st.globalFailureId = failureId;
        st.globalFailureRev = null;
        cooldownUntil = st.cooldownUntil;
        consecutive429s = st.consecutive429s;
        this.enqueuePersistOps([
          {
            kind: 'record_global_429',
            runtimeId,
            cooldownUntil,
            consecutive429s,
            last429At: nowMs,
            failureId,
            lastUsedAt: st.lastUsedAt,
          },
        ]);
      }
    }

    this.emitStateChange('rate_limit_429', runtimeId, profile.agentType, nowMs, normFam);

    const { hasHealthyCoDuty, emergencyStandbyEligible, retryAfterMs, unavailableReason } =
      this.probeFailoverAvailability(
        profile.agentType,
        runtimeId,
        nowMs,
        cooldownMs,
        '__probe_coduty__',
        normFam,
        opts.probeContext ?? {},
      );

    return {
      cooldownMs,
      cooldownUntil,
      consecutive429s,
      hasHealthyCoDuty,
      emergencyStandbyEligible,
      retryAfterMs,
      ...(normFam ? { modelFamily: normFam } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
    };
  }

  recordAccountFatal403(
    runtimeId: string,
    opts: { reason: string; errorCode?: string; nowMs?: number },
  ): RecordAccountFatal403Result {
    const nowMs = opts.nowMs ?? this.now();
    if (this.dataDir) this.loadImmutableHaltSentinels();
    const profile = this.profileById.get(runtimeId);
    const st = this.states.get(runtimeId);
    const errorCode = opts.errorCode ?? 'ACCOUNT_FATAL_403';

    let sentinelPath: string | null = null;
    const locksDir = this.getLocksDirPath();
    const expectedSentinel = locksDir ? path.join(locksDir, `${HALT_SENTINEL_PREFIX}${sanitizeFileSegment(runtimeId)}.json`) : null;
    const alreadyHalted = Boolean(st && st.haltedAt !== null);

    if (profile && st && !alreadyHalted) {
      this.healthGeneration += 1;
      st.haltedAt = nowMs;
      st.haltReason = opts.reason;
      st.haltErrorCode = errorCode;
      // Persist the fatal fields alongside the sentinel. Gateway and Kernel can
      // then clear both ledgers and an online Runner can reconcile immediately.
      this.enqueuePersistOps([
        {
          kind: 'record_halted_fatal',
          runtimeId,
          haltedAt: nowMs,
          haltReason: opts.reason,
          haltErrorCode: errorCode,
        },
      ]);
      sentinelPath = expectedSentinel;
      if (sentinelPath) {
        try {
          writeFileAtomic(sentinelPath, `${JSON.stringify({ runtimeId, agentType: profile.agentType, haltedAt: nowMs, reason: opts.reason, errorCode }, null, 2)}\n`);
        } catch (err) {
          sentinelPath = null;
          this.emitAlert({
            level: 'critical',
            code: 'runtime_halt_sentinel_write_failed',
            runtimeId,
            ts: nowMs,
            message: `Failed to write fatal halt sentinel for runtime "${runtimeId}": ${errorMessage(err)}`,
          });
        }
      }
      this.emitStateChange('account_fatal_403', runtimeId, profile.agentType, nowMs);
    } else if (alreadyHalted && expectedSentinel && fs.existsSync(expectedSentinel)) {
      sentinelPath = expectedSentinel;
    }

    const remainingNonHalted = this.observeSnapshots(profile?.agentType ?? 'agy', nowMs).filter(
      (s) => s.profile.enabled && s.state !== 'halted_fatal',
    ).length;
    if (!alreadyHalted) {
      this.emitAlert({
        level: 'critical', code: 'runtime_halted_fatal', runtimeId, ts: nowMs,
        message: `Runtime "${runtimeId}" halted_fatal (${errorCode}): ${opts.reason}. Remaining non-halted runtimes: ${remainingNonHalted}`,
      });
    }
    return { remainingNonHalted, shouldHaltEngine: remainingNonHalted === 0, sentinelPath };
  }

  /** Strictly `{ agentType, maxConcurrency, availableConcurrency, health }` — zero forbidden control-plane keys. */
  getAggregateCapabilities(nowMs: number = this.now()): RuntimeCapability[] {
    const { snapshots, verified } = this.hostSnapshots(undefined, nowMs);
    const caps = projectAggregateCapabilities(snapshots, this.policy, nowMs);
    return verified ? caps : caps.map((cap) => ({ ...cap, availableConcurrency: 0 }));
  }

  /** Redacted observability snapshot — NEVER exposes proxy URLs, passwords, or seed paths. */
  getRedactedTelemetry(nowMs: number = this.now()): RedactedRuntimeTelemetry {
    return {
      policy: this.policy.name,
      persistErrorCount: this.persistErrorCount,
      lastPersistErrorAt: this.lastPersistErrorAt,
      ...(this.lastPersistErrorCode !== null ? { lastPersistErrorCode: this.lastPersistErrorCode } : {}),
      runtimes: this.observeSnapshots(undefined, nowMs).map((s) => {
        const lastCredObs = this.lastCredentialObservations.get(s.profile.id);
        return {
          id: s.profile.id, agentType: s.profile.agentType, enabled: s.profile.enabled, state: s.state,
          inFlight: s.inFlight, maxConcurrency: s.profile.maxConcurrency, weight: s.profile.weight,
          hasProxy: Boolean(s.profile.upstreamProxyUrl), consecutive429s: s.consecutive429s,
          cooldownUntil: s.cooldownUntil, haltedAt: s.haltedAt,
          ...(s.authQuarantinedAt !== null && s.authQuarantinedAt !== undefined ? { authQuarantinedAt: s.authQuarantinedAt } : {}),
          ...(s.authQuarantinedUntil !== null && s.authQuarantinedUntil !== undefined ? { authQuarantinedUntil: s.authQuarantinedUntil } : {}),
          ...(s.authProbationUntil !== null && s.authProbationUntil !== undefined ? { authProbationUntil: s.authProbationUntil } : {}),
          ...(s.authProbationReason !== null && s.authProbationReason !== undefined ? { authProbationReason: s.authProbationReason } : {}),
          ...(lastCredObs ? { credentialObservationKind: lastCredObs.kind } : {}),
          ...(s.cooldownByFamily ? { cooldownByFamily: s.cooldownByFamily } : {}),
          ...(s.modelUnavailableByFamily ? { modelUnavailableByFamily: s.modelUnavailableByFamily } : {}),
        };
      }),
    };
  }

  private clearAuthProbationFields(st: MutableRuntimeState, runtimeId: string): void {
    st.authProbationAt = null;
    st.authProbationUntil = null;
    st.authProbationReason = null;
    st.authProbationStrikes = 0;
    st.authProbationId = null;
    st.authProbationRev = null;
    this.authProbations.delete(runtimeId);
  }

  private clearAuthQuarantineFields(st: MutableRuntimeState, runtimeId: string, clearLastAlert: boolean): void {
    st.authQuarantinedAt = null;
    st.authQuarantinedUntil = null;
    st.authQuarantineReason = null;
    st.authQuarantineErrorCode = null;
    st.authQuarantineSeedMtimeMs = null;
    st.authQuarantineSeedHash = null;
    if (clearLastAlert) st.lastAuthAlertAt = null;
    st.authId = null;
    st.authRev = null;
    this.authQuarantineSeedObservations.delete(runtimeId);
  }
}

export type { LoadRuntimeSelectorPolicyOptions };

/**
 * Pluggable policy loader: defaults to StickyWeightedRendezvousPolicy (`sticky-hrw`)
 * when unconfigured, with Redline 1 fail-safe fallback to DefaultFirstEnabledPolicy on errors.
 */
export async function loadRuntimeSelectorPolicy(
  env: NodeJS.ProcessEnv = process.env,
  opts?: LoadRuntimeSelectorPolicyOptions,
): Promise<RuntimeSelectorPolicy> {
  return loadRuntimeSelectorPolicyImpl(
    env,
    { createDefaultPolicy: () => new DefaultFirstEnabledPolicy(), createStickyHrwPolicy: () => new StickyWeightedRendezvousPolicy() },
    opts,
  );
}
