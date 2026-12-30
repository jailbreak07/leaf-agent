import type { PolicyStore } from '../../../../platform/src/index.ts';
import {
  RUNNER_CAPACITY_META_KEY,
  type PersistedRunnerCapacity,
  type PersistedRunnerCapacityEntry,
} from '../../scheduler/capacity-snapshot.ts';
import { DEFAULT_LOCAL_NODE_ID, type NodeRegistry } from '../../scheduler/node-registry.ts';
import type { TurnScheduler } from '../../scheduler/turn-scheduler.ts';
import type { KernelDb } from '../../store/db.ts';
import type { GroupCommitQueue, GroupCommitTx } from '../../store/group-commit.ts';
import {
  DISCONNECT_RECOVERY_BASE_RETRY_MS,
  DISCONNECT_RECOVERY_MAX_RETRY_MS,
} from '../boundary-inflight-tracker.ts';
import type { KernelTransport } from '../transport.ts';
import type { KernelRequest } from '../types.ts';

export interface RunnerConnectionCoordinatorDeps {
  readonly db: KernelDb;
  readonly queue: GroupCommitQueue;
  readonly policyStore: PolicyStore;
  readonly scheduler: TurnScheduler;
  readonly nodeRegistry: NodeRegistry;
  readonly transport: KernelTransport;
  readonly isClosed: () => boolean;
  readonly flushSyncActionNotifications: () => void;
  readonly recordBackgroundError: (
    source: string,
    err: unknown,
    extra?: Record<string, unknown>,
  ) => void;
}

export class RunnerConnectionCoordinator {
  private readonly deps: RunnerConnectionCoordinatorDeps;
  private readonly runnerConnections = new Map<string, PersistedRunnerCapacityEntry>();
  // Tracks active local-node worktree leases owned by each UDS connection (`conn:...`) so
  // disconnecting/crashing local Runners release their leases immediately instead of waiting for TTL.
  private readonly localWorktreeLeasesByConn = new Map<string, Map<string, number>>();
  private readonly localWorktreeLeaseOwner = new Map<string, { connId: string; leaseEpoch: number }>();
  private readonly pendingDisconnectedRunnerConns = new Set<string>();
  private runnerDisconnectRetryTimer: NodeJS.Timeout | null = null;
  private runnerDisconnectCleanupInFlight = false;
  private runnerDisconnectRetryAttempt = 0;

  constructor(deps: RunnerConnectionCoordinatorDeps) {
    this.deps = deps;
  }

  reset(): void {
    this.clearRunnerDisconnectRetryTimer();
    this.runnerDisconnectRetryAttempt = 0;
    this.pendingDisconnectedRunnerConns.clear();
    this.runnerConnections.clear();
    this.localWorktreeLeasesByConn.clear();
    this.localWorktreeLeaseOwner.clear();
  }

  // Hello and disconnect can share a batch. Make their changes visible to later
  // operations, but undo them in reverse order before group-commit replays the batch.
  private pruneRunnerConnectionsInTx(connId: string, tx: GroupCommitTx, runnerId?: string): boolean {
    const before = this.runnerConnections.size;
    for (const [id, entry] of this.runnerConnections) {
      const stale =
        this.pendingDisconnectedRunnerConns.has(id) ||
        (id.startsWith('conn:') && !this.deps.transport.hasConnection(id));
      if (id === connId || entry.runnerId === runnerId || stale) {
        this.runnerConnections.delete(id);
        tx.onRollback?.(() => {
          this.runnerConnections.set(id, entry);
        });
      }
    }
    return this.runnerConnections.size !== before;
  }

  private persistRunnerCapacityInTx(now: number): PersistedRunnerCapacity {
    const runners = [...this.runnerConnections.values()].sort((a, b) => a.runnerId.localeCompare(b.runnerId));
    // `runnerMaxConcurrency` is a workspace-wide limit. Each leaf-runner
    // advertises the same policy value, so summing the registrations would
    // multiply the configured capacity by the number of runner processes.
    // Prefer the live policy value. When no workspace policy exists yet, keep
    // the legacy aggregate advertisement for compatibility with standalone
    // Kernel users that deliberately provision independent runner capacity.
    const policyLimit = this.deps.policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency;
    // TurnScheduler resolves the same workspace cap with settings.json as a
    // fallback. Use that value for runner.hello too, otherwise a settings-only
    // maxConcurrent would be replaced by the sum of every runner registration.
    const workspaceLimit = this.deps.scheduler.getWorkspaceMaxConcurrency();
    const registeredLimit = runners.reduce((sum, runner) => sum + runner.maxConcurrency, 0);
    const totalMaxConcurrency =
      typeof policyLimit === 'number' && Number.isFinite(policyLimit) && policyLimit > 0
        ? Math.floor(policyLimit)
        : workspaceLimit !== null
          ? workspaceLimit
          : registeredLimit;
    const payload: PersistedRunnerCapacity = {
      totalMaxConcurrency,
      runnerCount: runners.length,
      runners,
    };
    this.deps.db.raw
      .prepare(
        `INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
      )
      .run(RUNNER_CAPACITY_META_KEY, JSON.stringify(payload), now);
    return payload;
  }

  registerRunnerHello(
    connId: string,
    runnerId: string,
    maxConcurrency: number,
  ): Promise<{ ok: boolean; reason?: string; totalMaxConcurrency?: number; runnerCount?: number }> {
    this.deps.scheduler.refreshRuntimeSettingsCache();
    return this.deps.queue.enqueue((_db, tx) => {
      if (connId.startsWith('conn:') && !this.deps.transport.hasConnection(connId)) {
        return { ok: false, reason: 'connection_closed' };
      }
      const now = Date.now();
      if (this.pendingDisconnectedRunnerConns.delete(connId)) {
        tx.onRollback?.(() => {
          this.pendingDisconnectedRunnerConns.add(connId);
        });
      }
      this.pruneRunnerConnectionsInTx(connId, tx, runnerId);
      this.runnerConnections.set(connId, { runnerId, maxConcurrency, updatedAt: now });
      tx.onRollback?.(() => {
        this.runnerConnections.delete(connId);
      });
      const snap = this.persistRunnerCapacityInTx(now);
      return {
        ok: true,
        totalMaxConcurrency: snap.totalMaxConcurrency,
        runnerCount: snap.runnerCount,
      };
    });
  }

  private trackLocalWorktreeLease(connId: string, leaseId: string, leaseEpoch: number): void {
    const prev = this.localWorktreeLeaseOwner.get(leaseId);
    if (prev && prev.connId !== connId) {
      const prevLeases = this.localWorktreeLeasesByConn.get(prev.connId);
      if (prevLeases) {
        prevLeases.delete(leaseId);
        if (prevLeases.size === 0) this.localWorktreeLeasesByConn.delete(prev.connId);
      }
    }
    this.localWorktreeLeaseOwner.set(leaseId, { connId, leaseEpoch });
    let connLeases = this.localWorktreeLeasesByConn.get(connId);
    if (!connLeases) {
      connLeases = new Map<string, number>();
      this.localWorktreeLeasesByConn.set(connId, connLeases);
    }
    connLeases.set(leaseId, leaseEpoch);
  }

  private untrackLocalWorktreeLease(leaseId: string, leaseEpoch?: number, expectedConnId?: string): boolean {
    const prev = this.localWorktreeLeaseOwner.get(leaseId);
    if (!prev) return false;
    if (expectedConnId !== undefined && prev.connId !== expectedConnId) return false;
    if (leaseEpoch !== undefined && prev.leaseEpoch !== leaseEpoch) return false;
    this.localWorktreeLeaseOwner.delete(leaseId);
    const connLeases = this.localWorktreeLeasesByConn.get(prev.connId);
    if (connLeases) {
      connLeases.delete(leaseId);
      if (connLeases.size === 0) this.localWorktreeLeasesByConn.delete(prev.connId);
    }
    return true;
  }

  releaseLocalWorktreeLeasesInTx(
    leases: readonly { leaseId: string; leaseEpoch: number }[],
    now: number,
    tx?: GroupCommitTx,
  ): string[] {
    let anyReleased = false;
    const releasedActorIds = new Set<string>();
    for (const { leaseId, leaseEpoch } of leases) {
      const res = this.deps.nodeRegistry.releaseWorktreeLease({ leaseId, leaseEpoch }, now, tx);
      if (res.ok && res.released) {
        anyReleased = true;
        if (res.lease?.actorId) releasedActorIds.add(res.lease.actorId);
      }
    }
    if (anyReleased) {
      if (tx) {
        tx.onCommit(() => this.deps.flushSyncActionNotifications());
      } else {
        this.deps.flushSyncActionNotifications();
      }
    }
    return [...releasedActorIds];
  }

  private clearRunnerDisconnectRetryTimer(): void {
    if (this.runnerDisconnectRetryTimer) {
      clearTimeout(this.runnerDisconnectRetryTimer);
      this.runnerDisconnectRetryTimer = null;
    }
  }

  private hasPendingRunnerDisconnectCleanup(): boolean {
    if (this.pendingDisconnectedRunnerConns.size > 0) return true;
    for (const id of this.runnerConnections.keys()) {
      if (id.startsWith('conn:') && !this.deps.transport.hasConnection(id)) return true;
    }
    for (const id of this.localWorktreeLeasesByConn.keys()) {
      if (id.startsWith('conn:') && !this.deps.transport.hasConnection(id)) return true;
    }
    return false;
  }

  markConnForRunnerDisconnectCleanup(connId: string): boolean {
    if (
      !this.deps.isClosed() &&
      (this.runnerConnections.has(connId) || this.localWorktreeLeasesByConn.has(connId))
    ) {
      this.pendingDisconnectedRunnerConns.add(connId);
    }
    return this.hasPendingRunnerDisconnectCleanup();
  }

  reconcileDisconnectedRunnersInTx(now: number, tx: GroupCommitTx, targetConnId?: string): void {
    const disconnectedIds = new Set<string>(this.pendingDisconnectedRunnerConns);
    if (targetConnId && (!targetConnId.startsWith('conn:') || !this.deps.transport.hasConnection(targetConnId))) {
      disconnectedIds.add(targetConnId);
    }
    for (const id of [...this.pendingDisconnectedRunnerConns]) {
      this.pendingDisconnectedRunnerConns.delete(id);
      tx.onRollback?.(() => {
        this.pendingDisconnectedRunnerConns.add(id);
      });
    }

    let prunedCapacity = false;
    for (const [id, entry] of [...this.runnerConnections]) {
      const stale =
        disconnectedIds.has(id) || (id.startsWith('conn:') && !this.deps.transport.hasConnection(id));
      if (stale) {
        this.runnerConnections.delete(id);
        tx.onRollback?.(() => {
          this.runnerConnections.set(id, entry);
        });
        prunedCapacity = true;
      }
    }
    if (prunedCapacity) {
      this.persistRunnerCapacityInTx(now);
    }

    const leasesToRelease: Array<{ leaseId: string; leaseEpoch: number }> = [];
    for (const [id, leases] of [...this.localWorktreeLeasesByConn]) {
      const stale =
        disconnectedIds.has(id) || (id.startsWith('conn:') && !this.deps.transport.hasConnection(id));
      if (!stale) continue;
      for (const [leaseId, leaseEpoch] of [...leases]) {
        if (this.untrackLocalWorktreeLease(leaseId, leaseEpoch, id)) {
          tx.onRollback?.(() => {
            if (!this.localWorktreeLeaseOwner.has(leaseId)) {
              this.trackLocalWorktreeLease(id, leaseId, leaseEpoch);
            }
          });
        }
        leasesToRelease.push({ leaseId, leaseEpoch });
      }
    }

    const releasedActorIds =
      leasesToRelease.length > 0 ? this.releaseLocalWorktreeLeasesInTx(leasesToRelease, now, tx) : [];

    tx.onCommit(() => {
      if (!this.hasPendingRunnerDisconnectCleanup()) {
        this.runnerDisconnectRetryAttempt = 0;
        this.clearRunnerDisconnectRetryTimer();
      }
      for (const actorId of releasedActorIds) {
        try {
          this.deps.scheduler.notifyExternalWakeup(actorId, {
            reason: 'disconnect_recovery',
            now,
            requirePendingInbox: true,
          });
        } catch (err) {
          this.deps.recordBackgroundError('runner_disconnect_lease_wakeup_notify', err, {
            actorId,
          });
        }
      }
    });
  }

  trackWorktreeLeaseRpcResult(req: KernelRequest, res: unknown, connId: string): void {
    if (req.op === 'worktree_lease.acquire') {
      const acq = res as {
        ok?: boolean;
        lease?: { leaseId?: string; leaseEpoch?: number; nodeId?: string };
      } | null;
      if (
        !this.deps.isClosed() &&
        acq?.ok === true &&
        acq.lease &&
        typeof acq.lease.leaseId === 'string' &&
        typeof acq.lease.leaseEpoch === 'number' &&
        acq.lease.nodeId === DEFAULT_LOCAL_NODE_ID &&
        connId.startsWith('conn:')
      ) {
        this.trackLocalWorktreeLease(connId, acq.lease.leaseId, acq.lease.leaseEpoch);
        if (!this.deps.transport.hasConnection(connId)) {
          this.handleRunnerConnectionClosed(connId);
        }
      }
      return;
    }
    if (req.op === 'worktree_lease.release') {
      const rel = res as { ok?: boolean } | null;
      if (rel?.ok === true && typeof req.leaseId === 'string') {
        this.untrackLocalWorktreeLease(
          req.leaseId,
          typeof req.leaseEpoch === 'number' ? req.leaseEpoch : undefined,
        );
      }
      return;
    }
    if (req.op === 'worktree_lease.heartbeat') {
      const hb = res as { ok?: boolean; reason?: string } | null;
      if (
        hb?.ok === false &&
        (hb.reason === 'lease_not_found' || hb.reason === 'lease_not_active') &&
        typeof req.leaseId === 'string'
      ) {
        this.untrackLocalWorktreeLease(req.leaseId);
      }
    }
  }

  handleRunnerConnectionClosed(connId: string): void {
    if (this.deps.isClosed()) return;
    if (!this.markConnForRunnerDisconnectCleanup(connId)) return;
    this.scheduleRunnerDisconnectCleanup(connId, this.runnerDisconnectRetryAttempt);
  }

  maybeScheduleDisconnectCleanupForRequest(req: KernelRequest, connId: string): void {
    if (
      !this.deps.isClosed() &&
      (req.op === 'worktree_lease.acquire' || req.op === 'turn.acquire' || req.op === 'runner.hello') &&
      this.hasPendingRunnerDisconnectCleanup() &&
      !this.runnerDisconnectCleanupInFlight
    ) {
      this.scheduleRunnerDisconnectCleanup(connId, this.runnerDisconnectRetryAttempt);
    }
  }

  private scheduleRunnerDisconnectCleanup(connId: string, attempt: number): void {
    if (this.deps.isClosed() || !this.hasPendingRunnerDisconnectCleanup()) {
      this.clearRunnerDisconnectRetryTimer();
      return;
    }
    if (this.runnerDisconnectCleanupInFlight) {
      return;
    }
    this.clearRunnerDisconnectRetryTimer();
    this.runnerDisconnectCleanupInFlight = true;
    this.deps.scheduler.refreshRuntimeSettingsCache();
    void this.deps.queue
      .enqueue((_db, tx) => {
        if (this.deps.isClosed()) return;
        this.reconcileDisconnectedRunnersInTx(Date.now(), tx, connId);
      })
      .then(
        () => {
          this.runnerDisconnectCleanupInFlight = false;
          if (
            !this.deps.isClosed() &&
            this.hasPendingRunnerDisconnectCleanup() &&
            !this.runnerDisconnectRetryTimer
          ) {
            this.scheduleRunnerDisconnectCleanup(connId, 0);
          }
        },
        (err) => {
          this.runnerDisconnectCleanupInFlight = false;
          if (this.deps.isClosed()) return;
          const nextAttempt = attempt + 1;
          this.runnerDisconnectRetryAttempt = nextAttempt;
          this.deps.recordBackgroundError('runner_disconnect_cleanup', err, {
            connId,
            attempt: nextAttempt,
          });
          if (!this.hasPendingRunnerDisconnectCleanup()) return;
          const delayMs = Math.min(
            DISCONNECT_RECOVERY_MAX_RETRY_MS,
            DISCONNECT_RECOVERY_BASE_RETRY_MS * Math.pow(2, Math.min(attempt, 6)),
          );
          this.clearRunnerDisconnectRetryTimer();
          const timer = setTimeout(() => {
            this.runnerDisconnectRetryTimer = null;
            this.scheduleRunnerDisconnectCleanup(connId, nextAttempt);
          }, delayMs);
          timer.unref?.();
          this.runnerDisconnectRetryTimer = timer;
        },
      );
  }
}
