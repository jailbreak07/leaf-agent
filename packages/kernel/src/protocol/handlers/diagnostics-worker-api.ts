import {
  diagWorker, pendingQueue,
  type DiagnosticsWorkerError, type SelfAuditEvalOutput,
  type PendingCloseDbJob, type PendingEvalJob,
  awaitTerminatingWorkers, clearWorkerIdleTimer, settleEntryAsFailed, resolveLeadingCloseDbJobs,
  failQueuedJobs, detachWorkerInstance, terminateWorkerTracked, pumpWorkerQueue,
  isOnDiskSqlitePath, makeWorkerError, getOrSpawnDiagnosticsWorker, armQueueWaitTimer,
  allocateWorkerJobId, getWorkerEvalTimeoutMs,
} from './diagnostics-worker-core.ts';
import type { MessagesMetaSyncHint } from './diagnostics-invariants-cache.ts';
import type {
  DiagnosticsWorkerEvalActor,
  DiagnosticsWorkerRequest,
  DiagnosticsWorkerSystemdOptions,
} from './system-diagnostics-worker.ts';

export async function closeSystemDiagnosticsWorkerDb(dbPath: string, timeoutMs = 2000): Promise<void> {
  if (!isOnDiskSqlitePath(dbPath)) return;
  const instance = diagWorker;
  if ((!instance || instance.detached) && pendingQueue.length === 0) {
    await awaitTerminatingWorkers();
    return;
  }
  const id = allocateWorkerJobId();
  await new Promise<void>((resolve) => {
    const entry: PendingCloseDbJob = {
      kind: 'close_db',
      id,
      timeoutMs,
      req: { type: 'close_db', id, dbPath },
      resolve,
      timer: null,
      settled: false,
    };
    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      entry.settled = true;
      entry.timer = null;
      const idx = pendingQueue.indexOf(entry);
      if (idx !== -1) pendingQueue.splice(idx, 1);

      const current = diagWorker;
      const err = makeWorkerError('diagnostics_worker_close_timeout', `diagnostics_worker_close_timeout_${timeoutMs}ms`, false);
      if (current && !current.detached) {
        if (current.activeJob === entry) current.activeJob = null;
        // Worker failed to ack close_db within timeout (e.g. wedged job): terminate to guarantee FD release.
        const termPromise = terminateWorkerTracked(current.worker);
        detachWorkerInstance(current, err, termPromise);
        // Reject any queued evaluations targeting the closing DB so they cannot reopen it after close.
        for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
          const queued = pendingQueue[i]!;
          if (queued.kind !== 'close_db' && queued.req.dbPath === dbPath) {
            pendingQueue.splice(i, 1);
            settleEntryAsFailed(queued, err, termPromise);
          }
        }
        resolveLeadingCloseDbJobs(termPromise);
        void termPromise.finally(() => resolve());
        pumpWorkerQueue();
      } else {
        void awaitTerminatingWorkers().finally(() => resolve());
      }
    }, timeoutMs);
    entry.timer.unref();
    pendingQueue.push(entry);
    pumpWorkerQueue();
  });
  await awaitTerminatingWorkers();
}

/**
 * Cleanly shuts down the reusable off-thread diagnostics worker (if spawned),
 * closing its read-only SQLite handles without hanging tests or `KernelServer.close()`.
 */
export async function shutdownSystemDiagnosticsWorker(): Promise<void> {
  const err = makeWorkerError('diagnostics_worker_shutdown', 'diagnostics_worker_shutdown', false);
  const instance = diagWorker;
  clearWorkerIdleTimer();
  if (instance) {
    detachWorkerInstance(instance, err);
    try {
      const req: DiagnosticsWorkerRequest = { type: 'shutdown' };
      instance.worker.postMessage(req);
    } catch { /* ignore if already exiting */ }
    const termPromise = terminateWorkerTracked(instance.worker);
    failQueuedJobs(err, termPromise);
    await termPromise;
  } else {
    failQueuedJobs(err);
  }
  await awaitTerminatingWorkers();
}

export function runInDiagnosticsWorker(params: {
  dbPath: string;
  dbInstanceId: number;
  dataDir?: string | null;
  tracesDir: string | null;
  actor: DiagnosticsWorkerEvalActor;
  now: number;
  syncHint: MessagesMetaSyncHint | null;
  systemdOpts: DiagnosticsWorkerSystemdOptions | null;
  quarantinedActorIds?: readonly string[];
}): Promise<SelfAuditEvalOutput> {
  const instance = getOrSpawnDiagnosticsWorker();
  if (!instance) {
    return Promise.reject(makeWorkerError('diagnostics_worker_unavailable', 'diagnostics_worker_unavailable', true));
  }
  const id = allocateWorkerJobId();
  const evalTimeoutMs = getWorkerEvalTimeoutMs();
  return new Promise<SelfAuditEvalOutput>((resolve, reject) => {
    const entry: PendingEvalJob = {
      kind: 'eval',
      id,
      timeoutMs: evalTimeoutMs,
      req: {
        type: 'eval',
        id,
        dbPath: params.dbPath,
        dbInstanceId: params.dbInstanceId,
        ...(params.dataDir !== undefined ? { dataDir: params.dataDir } : {}),
        tracesDir: params.tracesDir,
        actor: params.actor,
        now: params.now,
        syncHint: params.syncHint,
        systemdOpts: params.systemdOpts,
        ...(params.quarantinedActorIds && params.quarantinedActorIds.length > 0
          ? { quarantinedActorIds: [...params.quarantinedActorIds] }
          : {}),
      },
      resolve,
      reject,
      timer: null,
      settled: false,
    };
    pendingQueue.push(entry);
    pumpWorkerQueue();
    if (!entry.settled && pendingQueue.includes(entry)) {
      armQueueWaitTimer(entry);
    }
  });
}
