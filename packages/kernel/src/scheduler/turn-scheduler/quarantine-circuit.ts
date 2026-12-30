import fs from 'node:fs';
import path from 'node:path';
import { type SchedulerContext, parsePositiveIntEnv, ZERO_STEP_RELEASE_WINDOW_MS, ZERO_STEP_RELEASE_BACKOFF_MS, LEASE_SLEEP_JUMP_DETECTION_THRESHOLD_MS, DEFAULT_DRAINING_TTL_MS, MAX_DRAINING_TTL_MS, DEFAULT_TURN_LEASE_TTL_MS, MAX_TURN_LEASE_TTL_MS, DEFAULT_SOON_WAKEUP_MS, inboxDueSql, soonInboxReadySql, areEngineKeysEquivalent, isTerminalActorStatus, NON_NOTIFIABLE_ACTOR_STATUS_SET, DEFAULT_WAITING_NODE_GRACE_MS, DEFAULT_PROVIDER_CB_HALF_OPEN_RETRY_MS, DEFAULT_PROVIDER_CB_PAUSE_MS, DEFAULT_PROVIDER_CB_THRESHOLD, DEFAULT_PROVIDER_CB_WINDOW_MS, DEFAULT_PROVIDER_CIRCUIT_KEY, EngineHealthStore, isLocalNonProviderFailureReason, isProviderCircuitBreakerReason, normalizeEngineId, normalizeProviderCircuitKey, resolveActorProviderCircuitKey, resolveProviderCircuitKey, ProviderCircuitBreaker, isValidExecutionIdentity, isValidTurnId, type LeafRuntimePolicy, type StatementSync, type KernelDb, type GroupCommitTx, type SpendLedgerMap, type EngineHaltInput, type EngineHaltResult, type EngineHealthRecord, type EngineResetResult, type FaultDomain, type ProviderCircuitProbeIdentity, type ProviderCircuitRecoveryNotification, type ProviderCircuitSnapshot, type ProviderCircuitState, type KernelPriorTurnRetry, type ClaimedInputRoute, type SetDrainingOptions, type SetDrainingResult, type ProviderCircuitRecoveredEvent, type ActorQuarantineEntry, type QuarantineActorResult, type QuarantinePreviewResult, type WakeupReason, type WakeupEvent, type ActiveTurn, type AcquireTurnOptions, type HeartbeatTurnOptions, type HeartbeatTurnResult, type ActiveTurnMetricsDetail, type TurnSchedulerOptions, type AcquireTurnResult, type ReleaseTurnResult, type DisconnectCleanupResult, type TurnSchedulerMetrics, type WakeupListener, type ZeroStepReleaseState } from './shared.ts';

const countsTowardsProviderCb = (opts: { reason: string; faultDomain?: FaultDomain; countTowardsGlobalCb?: boolean }): boolean =>
  !isLocalNonProviderFailureReason(opts.reason) &&
  ((opts.faultDomain === 'provider_outage' && opts.countTowardsGlobalCb !== false) ||
    (opts.faultDomain === undefined && opts.countTowardsGlobalCb === true && isProviderCircuitBreakerReason(opts.reason)));

export const quarantine_circuit = {
  refreshRuntimeSettingsCache(this: SchedulerContext, ): void {
    this.readRuntimeSettingsCached(true);
  },

  readRuntimeSettingsCached(this: SchedulerContext, forceProbe = false): Record<string, unknown> | null {
    if (this.customGetSettings) return this.customGetSettings();
    if (!forceProbe && this.db.raw.isTransaction && this.settingsCachePopulated) {
      return this.cachedSettingsDoc;
    }
    const envSettings = this.env.LEAF_SETTINGS_PATH?.trim();
    const envDataDir = this.env.LEAF_DATA_DIR?.trim();
    const candidatePath = envSettings
      ? path.resolve(envSettings)
      : this.db.dbPath && !this.db.dbPath.startsWith(':') && !this.db.dbPath.startsWith('file:')
        ? path.join(path.dirname(path.resolve(this.db.dbPath)), 'settings.json')
        : envDataDir
          ? path.join(path.resolve(envDataDir), 'settings.json')
          : null;
    if (!candidatePath) {
      this.settingsCachePopulated = true;
      return null;
    }
    try {
      const st = fs.statSync(candidatePath);
      const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
      if (this.cachedSettingsPath === candidatePath && this.cachedSettingsSig === sig) {
        this.settingsCachePopulated = true;
        return this.cachedSettingsDoc;
      }
      const parsed = JSON.parse(fs.readFileSync(candidatePath, 'utf8')) as unknown;
      this.cachedSettingsPath = candidatePath;
      this.cachedSettingsSig = sig;
      this.cachedSettingsDoc =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      this.settingsCachePopulated = true;
      return this.cachedSettingsDoc;
    } catch {
      this.cachedSettingsPath = candidatePath;
      this.cachedSettingsSig = '';
      this.cachedSettingsDoc = null;
      this.settingsCachePopulated = true;
      return null;
    }
  },

  readActorStatus(this: SchedulerContext, actorId: string) {
    return this.stmtActorStatus.get(actorId) as
      | { id: string; kind: string; status: string; model: string | null }
      | undefined;
  },

  resolveActorRowProviderKey(this: SchedulerContext, row: { id: string; kind: string; model: string | null }): string {
    const resolvedModel = this.resolveModel(row.model);
    const defaultModel = this.resolveModel(null);
    return resolveActorProviderCircuitKey(row, {
      resolvedModel,
      defaultModel,
      policy: this.customGetPolicy?.() ?? null,
      settings: this.readRuntimeSettingsCached(),
      env: this.env,
    });
  },

  getActiveProbeIdentity(this: SchedulerContext, actorId: string): ProviderCircuitProbeIdentity | undefined {
    const active = this.activeTurns.get(actorId);
    if (!active || !active.isCircuitProbe) return undefined;
    return { actorId, turnId: active.turnId, leaseEpoch: active.leaseEpoch };
  },

  resolveActorProviderKey(this: SchedulerContext, actorId: string, explicitProvider?: string | null): string {
    if (explicitProvider && explicitProvider.trim().length > 0) {
      return normalizeProviderCircuitKey(explicitProvider);
    }
    const row = this.readActorStatus(actorId);
    const defaultModel = this.resolveModel(null);
    if (!row) {
      return resolveProviderCircuitKey(null, defaultModel);
    }
    return this.resolveActorRowProviderKey(row);
  },

  readDbEpoch(this: SchedulerContext, ): string | null {
    try {
      const row = this.stmtDbEpoch.get() as { val?: unknown } | undefined;
      return typeof row?.val === 'string' && row.val.trim().length > 0 ? row.val : null;
    } catch {
      return null;
    }
  },

  shouldEvictQuarantineEntry(this: SchedulerContext, 
    entry: ActorQuarantineEntry,
    dbEpoch: string | null,
  ): boolean {
    // Reset/restore rotates db_epoch. Any entry created in the previous epoch is
    // an in-memory remnant and cannot describe the newly loaded workspace.
    // The durable actor status is intentionally not consulted here. A fatal
    // quarantine is scheduler state and may legitimately coexist with an idle
    // row, for example while awaiting the master recovery resume decision.
    return Boolean(dbEpoch && entry.dbEpoch && entry.dbEpoch !== dbEpoch);
  },

  clearZeroStepReleaseState(this: SchedulerContext, actorId: string): boolean {
    return this.zeroStepReleaseState.delete(actorId);
  },

  noteZeroStepRelease(this: SchedulerContext, 
    actorId: string,
    turnId: string,
    leaseEpoch: number,
    now: number,
    hasPendingInbox: boolean,
    failureReason?: string,
    outcome: 'released' | 'failed' | 'interrupted' = 'released',
  ): void {
    let row: { steps_completed?: number | bigint; had_progress?: number | bigint; failure_reason?: string | null } | undefined;
    try {
      row = this.stmtTurnAttemptProgress.get(actorId, turnId, leaseEpoch) as typeof row;
    } catch {
      // Minimal/legacy databases may not expose the durable progress row. The
      // normal release path remains authoritative in that case.
      row = undefined;
    }
    const explicitReason = `${failureReason ?? row?.failure_reason ?? ''}`.trim();
    const explicitAdmissionFailure = /(?:^|\b)(?:all_cooldown|runtime_at_capacity)(?:\b|:)/i.test(explicitReason);
    if (!hasPendingInbox && !explicitAdmissionFailure) {
      this.clearZeroStepReleaseState(actorId);
      return;
    }
    if (outcome === 'failed' && !explicitAdmissionFailure) {
      return;
    }
    if (!row && !explicitAdmissionFailure) return;
    const steps = Number(row?.steps_completed ?? 0);
    const hadProgress = Number(row?.had_progress ?? 0) !== 0;
    if (!explicitAdmissionFailure && (hadProgress || (Number.isFinite(steps) && steps > 0))) {
      this.clearZeroStepReleaseState(actorId);
      return;
    }

    const previous = this.zeroStepReleaseState.get(actorId);
    const count = explicitAdmissionFailure
      ? Math.max(2, previous && now - previous.lastAt < ZERO_STEP_RELEASE_WINDOW_MS ? previous.count + 1 : 2)
      : previous && now - previous.lastAt < ZERO_STEP_RELEASE_WINDOW_MS
      ? previous.count + 1
      : 1;
    const backoffIndex = Math.min(Math.max(0, count - 2), ZERO_STEP_RELEASE_BACKOFF_MS.length - 1);
    const until = count >= 2 ? now + ZERO_STEP_RELEASE_BACKOFF_MS[backoffIndex]! : now;
    this.zeroStepReleaseState.set(actorId, { count, lastAt: now, until });
  },

  getActiveZeroStepRelease(this: SchedulerContext, actorId: string, now: number): ZeroStepReleaseState | undefined {
    const state = this.zeroStepReleaseState.get(actorId);
    if (!state) return undefined;
    if (state.until > now) return state;
    // Keep the recent release streak after a backoff expires. A runner that
    // wakes exactly at the deadline and immediately releases again must reach
    // the next 2s/5s rung instead of silently restarting at 500ms. The next
    // release resets the streak itself once the 1s observation window elapses,
    // while fresh inbox/resume paths clear it explicitly.
    return undefined;
  },

  checkActorSchedulable(this: SchedulerContext, 
    actorId: string,
    now: number = Date.now(),
    expectedProbe?: ProviderCircuitProbeIdentity,
    providerKeyOverride?: string,
  ): Exclude<AcquireTurnResult, { ok: true } | { ok: false; reason: 'actor_busy' }> | null {
    const row = this.readActorStatus(actorId);
    if (!row) return { ok: false, reason: 'actor_not_found', actorId };
    const providerKey = providerKeyOverride?.trim()
      ? normalizeProviderCircuitKey(providerKeyOverride)
      : this.resolveActorRowProviderKey(row);
    const haltedEngine = this.engineHealth.findHaltedForEngine(providerKey);
    if (haltedEngine) {
      return {
        ok: false, reason: 'engine_halted_fatal', code: 'ENGINE_HALTED_FATAL', actorId,
        engine: haltedEngine.engine,
        haltReason: haltedEngine.reason ?? 'engine_halted_fatal',
        errorCode: haltedEngine.errorCode ?? 'ENGINE_HALTED_FATAL',
        trippedAt: haltedEngine.trippedAt ?? haltedEngine.updatedAt,
      };
    }
    if (row.status === 'held') return { ok: false, reason: 'actor_held', actorId };
    if (isTerminalActorStatus(row.status)) return { ok: false, reason: 'actor_terminal', actorId, status: row.status };

    let q = this.actorQuarantine.get(actorId);
    if (q && this.shouldEvictQuarantineEntry(q, this.readDbEpoch())) {
      this.actorQuarantine.delete(actorId);
      this.providerCircuits.clearAffectedActor(actorId);
      q = undefined;
    }

    const access = this.providerCircuits.checkAccess(providerKey, actorId, now, expectedProbe);
    if (!access.allowed) {
      return {
        ok: false,
        reason: 'provider_circuit_open',
        actorId,
        provider: access.provider,
        circuitState: access.state,
        retryAfterMs: access.retryAfterMs,
        failuresInWindow: access.failuresInWindow,
      };
    }

    const zeroStep = this.getActiveZeroStepRelease(actorId, now);
    if (zeroStep) {
      return {
        ok: false,
        reason: 'actor_quarantined',
        actorId,
        retryAfterMs: Math.max(1, zeroStep.until - now),
        quarantineReason: 'zero_step_release',
      };
    }

    // Provider recovery callbacks may clear this actor's quarantine while the
    // access check lazily transitions an open circuit to half-open. Re-read the
    // map so a stale local reference cannot keep the actor fenced.
    q = this.actorQuarantine.get(actorId);
    if (!q) return null;
    if (q.until > now) {
      return {
        ok: false, reason: 'actor_quarantined', actorId,
        retryAfterMs: Number.isFinite(q.until) ? q.until - now : this.providerCbPauseMs,
        quarantineReason: q.reason,
      };
    }
    this.actorQuarantine.delete(actorId);
    return null;
  },

  get adaptiveSoon(): boolean { return (this as SchedulerContext).soonOverrideMs === undefined; },

  getSoonWakeupMs(this: SchedulerContext, ): number { return this.soonOverrideMs ?? DEFAULT_SOON_WAKEUP_MS; },

  setSoonWakeupMs(this: SchedulerContext, ms: number): void { this.soonOverrideMs = Math.max(1, Math.floor(ms)); },

  isActorWakeupEligible(this: SchedulerContext, actorId: string, now: number = Date.now()): boolean { return this.checkActorSchedulable(actorId, now) === null; },

  /**
   * Pure read-only pre-commit preview of `quarantineActor` so `GroupCommitQueue`
   * Pass 1 rollbacks never mutate `actorQuarantine` or double-count per-provider failures.
   */
  previewQuarantine(this: SchedulerContext, opts: {
    actorId?: string;
    provider?: string;
    probe?: ProviderCircuitProbeIdentity;
    reason: string;
    fatal?: boolean;
    backoffMs?: number;
    countTowardsGlobalCb?: boolean;
    faultDomain?: FaultDomain;
    now?: number;
  }): QuarantinePreviewResult {
    const now = opts.now ?? Date.now();
    const fatal = Boolean(opts.fatal);
    const backoffMs = fatal ? 0 : Math.max(0, opts.backoffMs ?? 5_000);
    const quarantinedUntil = fatal ? null : now + backoffMs;
    const active = opts.actorId ? this.activeTurns.get(opts.actorId) : undefined;
    const explicitOrActiveProvider = opts.provider?.trim() ? opts.provider : active?.providerKey;
    const providerKey = explicitOrActiveProvider
      ? normalizeProviderCircuitKey(explicitOrActiveProvider)
      : opts.actorId
        ? this.resolveActorProviderKey(opts.actorId)
        : resolveProviderCircuitKey(null, this.resolveModel(null));
    const countsForProviderCb = countsTowardsProviderCb(opts);
    const activeProbe = opts.probe ?? (opts.actorId ? this.getActiveProbeIdentity(opts.actorId) : undefined);
    const cbPreview = this.providerCircuits.previewFailure(providerKey, countsForProviderCb, now, activeProbe);
    const retryAfterMs = cbPreview.providerCircuitOpen
      ? cbPreview.retryAfterMs
      : fatal
        ? 0
        : backoffMs;
    return {
      backoffMs,
      quarantinedUntil,
      provider: cbPreview.provider,
      circuitState: cbPreview.state,
      providerCircuitOpen: cbPreview.providerCircuitOpen,
      failuresInWindow: cbPreview.failuresInWindow,
      retryAfterMs,
    };
  },

  quarantineActor(this: SchedulerContext, 
    actorId: string,
    opts: {
      reason: string; fatal?: boolean; backoffMs?: number;
      countTowardsGlobalCb?: boolean; faultDomain?: FaultDomain; provider?: string;
      probe?: ProviderCircuitProbeIdentity; now?: number;
    },
  ): QuarantineActorResult {
    const now = opts.now ?? Date.now();
    const fatal = Boolean(opts.fatal);
    const backoffMs = fatal ? 0 : Math.max(0, opts.backoffMs ?? 5_000);
    const until = fatal ? Number.POSITIVE_INFINITY : now + backoffMs;
    const dbEpoch = this.readDbEpoch();
    const active = this.activeTurns.get(actorId);
    const providerKey = this.resolveActorProviderKey(
      actorId,
      opts.provider?.trim() ? opts.provider : active?.providerKey,
    );
    const countsForProviderCb = countsTowardsProviderCb(opts);

    // Never let a short normal cooldown overwrite an existing fatal=true permanent quarantine
    // or shorten an already-longer active cooldown.
    const existing = this.actorQuarantine.get(actorId);
    let effectiveFatal = fatal;
    let effectiveReason = opts.reason;
    let effectiveUntil = until;
    if (existing && existing.fatal && !fatal) {
      effectiveFatal = true;
      effectiveReason = existing.reason;
      effectiveUntil = existing.until;
    } else if (existing && !existing.fatal && !fatal && existing.until > until) {
      effectiveUntil = existing.until;
      effectiveReason = existing.reason;
      this.actorQuarantine.set(actorId, {
        ...existing,
        provider: existing.provider ?? providerKey,
      });
    } else {
      this.actorQuarantine.set(actorId, {
        actorId,
        reason: opts.reason,
        fatal,
        until,
        createdAt: now,
        ...(dbEpoch ? { dbEpoch } : {}),
        providerOutage: countsForProviderCb,
        provider: providerKey,
      });
    }

    let providerCircuitOpen: boolean;
    let circuitState: ProviderCircuitState;
    let failuresInWindow: number;
    let circuitRetryAfterMs = 0;
    const activeProbe = opts.probe ?? this.getActiveProbeIdentity(actorId);

    if (countsForProviderCb) {
      const actorResumeGen = this.actorLastResumed.get(actorId)?.gen ?? 0;
      const outcome = this.providerCircuits.recordFailure(
        providerKey,
        actorId,
        opts.reason,
        actorResumeGen,
        now,
        { probe: activeProbe },
      );
      providerCircuitOpen = outcome.providerCircuitOpen;
      circuitState = outcome.state;
      failuresInWindow = outcome.failuresInWindow;
      circuitRetryAfterMs = outcome.retryAfterMs;
    } else {
      // Non-provider failures (local infra, user_abort, client 400, tool error) NEVER trip or
      // re-open a provider circuit; release ONLY if this actor actively holds the fenced probe.
      if (activeProbe) {
        this.providerCircuits.releaseProbe(providerKey, activeProbe.actorId, activeProbe.turnId, activeProbe.leaseEpoch);
      }
      const snap = this.providerCircuits.getSnapshot(providerKey, now);
      providerCircuitOpen = snap.state === 'open' && snap.retryAfterMs > 0;
      circuitState = snap.state;
      failuresInWindow = snap.failuresInWindow;
      circuitRetryAfterMs = snap.retryAfterMs;
    }

    const retryAfterMs = providerCircuitOpen
      ? circuitRetryAfterMs
      : effectiveFatal
        ? 0
        : Math.max(0, effectiveUntil - now);
    return {
      actorId,
      reason: effectiveReason,
      fatal: effectiveFatal,
      until: effectiveUntil,
      provider: providerKey,
      circuitState,
      providerCircuitOpen,
      failuresInWindow,
      retryAfterMs,
    };
  },

  getResumeGeneration(this: SchedulerContext, ): number {
    return this.resumeGeneration;
  },

  getActorResumeRecord(this: SchedulerContext, actorId: string): { gen: number; ts: number } | undefined {
    return this.actorLastResumed.get(actorId);
  },

  recordActorResumed(this: SchedulerContext, actorId: string, now: number = Date.now()): { gen: number; ts: number } {
    // An explicit resume is an operator intent to retry. Clear only the local
    // zero-step admission guard and preserve provider/fatal quarantines.
    this.clearZeroStepReleaseState(actorId);
    this.resumeGeneration += 1;
    const rec = { gen: this.resumeGeneration, ts: now };
    this.actorLastResumed.delete(actorId);
    this.actorLastResumed.set(actorId, rec);
    while (this.actorLastResumed.size > this.maxActorLastResumed) {
      const oldest = this.actorLastResumed.keys().next().value;
      if (oldest === undefined) break;
      this.actorLastResumed.delete(oldest);
    }
    this.providerCircuits.clearAffectedActor(actorId);
    return rec;
  },

  clearWorkspaceEpochState(this: SchedulerContext, now: number = Date.now()): void {
    // resetAll emits recovery callbacks synchronously. Suppress those callbacks
    // because their capacity-recovery writes belong to the discarded epoch.
    this.suppressProviderCircuitRecovery = true;
    try {
      this.providerCircuits.resetAll(now);
    } finally {
      this.suppressProviderCircuitRecovery = false;
    }
    // Clear the maps again after resetAll because provider recovery may derive
    // temporary actor entries in future breaker implementations.
    this.actorQuarantine.clear();
    this.zeroStepReleaseState.clear();
    this.actorLastResumed.clear();
    this.eagerLeaseExpiryEpochByActor.clear();
    this.resumeGeneration += 1;
  },

  forgetActor(this: SchedulerContext, actorId: string): boolean {
    if (this.activeTurns.has(actorId) || this.recoveringTurns.has(actorId)) return false;
    const removedResumed = this.actorLastResumed.delete(actorId);
    const removedQuarantine = this.actorQuarantine.delete(actorId);
    const removedZeroStep = this.clearZeroStepReleaseState(actorId);
    const removedAffected = this.providerCircuits.clearAffectedActor(actorId);
    const removedLedger = this.ledger.deleteActor(actorId);
    return removedResumed || removedQuarantine || removedZeroStep || removedAffected || removedLedger;
  },

  getTrackedActorResumeCount(this: SchedulerContext, ): number {
    return this.actorLastResumed.size;
  },

  wasActorResumedSince(this: SchedulerContext, actorId: string, sinceGen: number): boolean {
    const rec = this.actorLastResumed.get(actorId);
    return Boolean(rec && rec.gen > sinceGen);
  },

  wasActorResumedSinceTs(this: SchedulerContext, actorId: string, sinceTs: number): boolean {
    const rec = this.actorLastResumed.get(actorId);
    return Boolean(rec && rec.ts >= sinceTs);
  },

  clearQuarantine(this: SchedulerContext, actorId: string): boolean {
    const clearedQuarantine = this.actorQuarantine.delete(actorId);
    const clearedAffected = this.providerCircuits.clearAffectedActor(actorId);
    return clearedQuarantine || clearedAffected;
  },

  isProviderCircuitAffectedActor(this: SchedulerContext, actorId: string): boolean {
    if (this.providerCircuits.isActorAffected(actorId)) return true;
    const q = this.actorQuarantine.get(actorId);
    return Boolean(q && (q.reason === 'awaiting_master_recovery_resume' || isProviderCircuitBreakerReason(q.reason)));
  },

  isProviderCircuitOpen(this: SchedulerContext, now: number = Date.now(), provider?: string): boolean {
    return this.providerCircuits.isOpen(now, provider);
  },

  getProviderCircuitStatus(this: SchedulerContext, provider: string = DEFAULT_PROVIDER_CIRCUIT_KEY, now: number = Date.now()): ProviderCircuitSnapshot {
    return this.providerCircuits.getSnapshot(provider, now);
  },

  listProviderCircuits(this: SchedulerContext, now: number = Date.now()): ProviderCircuitSnapshot[] {
    return this.providerCircuits.listSnapshots(now);
  },

  resetProviderCircuit(this: SchedulerContext, excludeActorId?: string, provider?: string): void {
    const now = Date.now();
    if (provider !== undefined) {
      this.providerCircuits.resetProvider(provider, now, excludeActorId);
      return;
    }
    if (excludeActorId !== undefined) {
      const targetProvider = this.resolveActorProviderKey(excludeActorId);
      this.providerCircuits.resetProvider(targetProvider, now, excludeActorId);
      return;
    }
    this.providerCircuits.resetAll(now);
  },

  recordProviderTurnOutcome(this: SchedulerContext, 
    actorId: string,
    outcome: 'completed' | 'released' | 'interrupted' | 'failed',
    now: number = Date.now(),
    opts?: { turnId?: string; leaseEpoch?: number; reason?: string; provider?: string },
  ): void {
    const providerKey = this.resolveActorProviderKey(
      actorId,
      opts?.provider?.trim() ? opts.provider : this.activeTurns.get(actorId)?.providerKey,
    );
    const probe: ProviderCircuitProbeIdentity | undefined =
      opts?.turnId !== undefined && opts?.leaseEpoch !== undefined
        ? { actorId, turnId: opts.turnId, leaseEpoch: opts.leaseEpoch }
        : undefined;

    if (outcome === 'completed') {
      if (probe) {
        this.providerCircuits.recordSuccess(providerKey, now, probe);
      }
      return;
    }
    if (outcome === 'released' || outcome === 'interrupted') {
      this.providerCircuits.releaseProbe(providerKey, actorId, opts?.turnId, opts?.leaseEpoch);
      return;
    }
    // outcome === 'failed'
    const reason = opts?.reason ?? '';
    const isProviderFailure =
      reason.length > 0 && !isLocalNonProviderFailureReason(reason) && isProviderCircuitBreakerReason(reason);
    if (isProviderFailure && probe) {
      const actorResumeGen = this.actorLastResumed.get(actorId)?.gen ?? 0;
      const res = this.providerCircuits.recordFailure(providerKey, actorId, reason, actorResumeGen, now, {
        probe,
        halfOpenProbeOnly: true,
      });
      if (res.tripped) return;
    }
    this.providerCircuits.releaseProbe(providerKey, actorId, opts?.turnId, opts?.leaseEpoch);
  },
};

export type QuarantineCircuitMethods = typeof quarantine_circuit;
