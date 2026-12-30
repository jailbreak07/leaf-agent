import path from 'node:path';
import { RuntimeCapacity } from '../runtime-capacity.ts';
import { validateRuntimeIsolation } from '../local-runtime-env.ts';
import { getErrnoCode } from '../runner-primitives.ts';
import {
  AUTH_PROBATION_WINDOW_MS,
  DEFAULT_ALL_AUTH_REPROBE_INTERVAL_MS,
  DEFAULT_AUTH_PROBATION_COOLDOWN_MS,
  DEFAULT_RUNTIME_MAX_CONCURRENCY,
  StickyWeightedRendezvousPolicy,
  type CredentialObservation,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeRegistryChangeKind,
  type RuntimeRegistryOptions,
  type RuntimeRegistryStateChangeEvent,
  type RuntimeSelectorPolicy,
} from '../runtime-registry-policies.ts';
import type { MutableRuntimeState } from '../runtime-registry-store.ts';
import { probeSeedCredentialObservation, hasSeedCredentialUpdated } from './credentials.ts';
import { RuntimePersistence } from './persistence.ts';

/** Local slot state shared by observation, admission and settlement for one registry. */
export class RuntimePool {
  readonly profiles: readonly RuntimeProfile[];
  readonly profileById = new Map<string, RuntimeProfile>();
  readonly states = new Map<string, MutableRuntimeState>();
  policy: RuntimeSelectorPolicy;
  readonly dataDir?: string;
  readonly capacity?: RuntimeCapacity;
  readonly env?: NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly onAlert?: (alert: RuntimeRegistryAlert) => void;
  readonly stateChangeListeners = new Set<(event: RuntimeRegistryStateChangeEvent) => void>();
  readonly persistence = new RuntimePersistence(this);
  /** Monotonic local marker for equal-ms acquisitions used by fresh-slot rotation. */
  private lastAcquireMarkerMs = 0;
  readonly authQuarantineSeedObservations = new Map<string, CredentialObservation>();
  readonly lastCredentialObservations = new Map<string, CredentialObservation>();
  readonly authPoolExhaustedAlertedByAgent = new Set<string>();
  readonly lastAllAuthReprobeAtByAgent = new Map<string, number>();
  readonly allAuthReprobeIntervalMs: number;
  readonly authProbations = new Map<
    string,
    { strikes: number; firstAtMs: number; lastAtMs: number; probationUntilMs: number; actorIds: Set<string> }
  >();
  healthGeneration = 0;
  deferredNotificationQueue: Array<() => void> | null = null;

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
      this.capacity = new RuntimeCapacity(this.persistence.getLocksDirPath()!, this.profiles);
      this.persistence.loadPersistedState();
      this.persistence.loadImmutableHaltSentinels();
    }
    for (const state of this.states.values()) {
      if (state.lastUsedAt !== null && state.lastUsedAt > this.lastAcquireMarkerMs) {
        this.lastAcquireMarkerMs = state.lastUsedAt;
      }
    }
  }

  emitStateChange(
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

  emitAlert(alert: RuntimeRegistryAlert): void {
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

  syncAuthProbationCacheFromState(id: string, st: MutableRuntimeState, nowMs: number): void {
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
          this.persistence.enqueuePersistOps([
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

  refreshProfiles(agentType?: string, nowMs: number = this.now(), skipRuntimeId?: string): void {
    if (this.dataDir) {
      this.persistence.syncCommittedStateFromDisk(nowMs);
      this.persistence.loadImmutableHaltSentinels();
    }
    const filter = agentType ? agentType.trim().toLowerCase() : null;
    for (const profile of this.profiles) {
      if (filter && profile.agentType !== filter) continue;
      if (skipRuntimeId !== undefined && profile.id === skipRuntimeId) continue;
      this.advanceProfileState(profile, nowMs);
    }
  }

  emitCapacityError(err: unknown, ts: number): void {
    this.emitAlert({
      level: 'critical', code: 'runtime_capacity_error', ts,
      message: `Failed to update shared runtime capacity (${getErrnoCode(err) ?? 'lock or storage error'})`,
    });
  }

  nextAcquireMarker(nowMs: number): number {
    const wallClockMs = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    this.lastAcquireMarkerMs = Math.max(wallClockMs, this.lastAcquireMarkerMs + 1);
    return this.lastAcquireMarkerMs;
  }

  clearAuthProbationFields(st: MutableRuntimeState, runtimeId: string): void {
    st.authProbationAt = null;
    st.authProbationUntil = null;
    st.authProbationReason = null;
    st.authProbationStrikes = 0;
    st.authProbationId = null;
    st.authProbationRev = null;
    this.authProbations.delete(runtimeId);
  }

  clearAuthQuarantineFields(st: MutableRuntimeState, runtimeId: string, clearLastAlert: boolean): void {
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
