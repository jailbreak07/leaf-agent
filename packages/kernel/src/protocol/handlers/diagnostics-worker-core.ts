import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { resolveLeafRuntimeRoot, type SystemdDriftReport } from '../../../../platform/src/index.ts';
import type { StepFrictionRecord } from './friction-digest.ts';
import {
  WORKER_EVAL_TIMEOUT_MS, WORKER_IDLE_SHUTDOWN_MS, DIAGNOSTICS_WORKER_KIND,
  type DiagnosticsWorkerRequest, type DiagnosticsWorkerResponse, type DiagnosticsWorkerEvalActor,
  type DiagnosticsWorkerSystemdOptions, type SystemDiagnosticsSelfAudit,
} from './system-diagnostics-worker.ts';
import { shutdownSystemDiagnosticsWorker } from './diagnostics-worker-api.ts';

export interface SelfAuditEvalOutput {
  readonly selfAudit: SystemDiagnosticsSelfAudit;
  readonly systemdDrift?: SystemdDriftReport;
  readonly hydratedCas?: ReadonlyArray<readonly [string, StepFrictionRecord]>;
}

export type DiagnosticsWorkerError = Error & { code: string; allowInProcessFallback: boolean };

interface QueueEntryBase {
  readonly id: number;
  readonly timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
}

export interface PendingEvalJob extends QueueEntryBase {
  readonly kind: 'eval';
  readonly req: Extract<DiagnosticsWorkerRequest, { type: 'eval' }>;
  readonly resolve: (value: SelfAuditEvalOutput) => void;
  readonly reject: (err: Error) => void;
}

export interface PendingCloseDbJob extends QueueEntryBase {
  readonly kind: 'close_db';
  readonly req: Extract<DiagnosticsWorkerRequest, { type: 'close_db' }>;
  readonly resolve: () => void;
}

type WorkerQueueEntry = PendingEvalJob | PendingCloseDbJob;

interface ActiveDiagnosticsWorker {
  readonly worker: Worker;
  activeJob: WorkerQueueEntry | null;
  online: boolean;
  detached: boolean;
}

export const dbInstanceIdByRaw = new WeakMap<object, number>();
export let nextDbInstanceId = 1;

/** Stable per-connection ID shared across `system.diagnostics` worker tasks. */
export function getDbInstanceId(rawDb: object): number {
  let id = dbInstanceIdByRaw.get(rawDb);
  if (id === undefined) {
    id = nextDbInstanceId++;
    dbInstanceIdByRaw.set(rawDb, id);
  }
  return id;
}

export function makeWorkerError(code: string, message: string, allowInProcessFallback: boolean): DiagnosticsWorkerError {
  return Object.assign(new Error(message), { code, allowInProcessFallback });
}

export let diagWorker: ActiveDiagnosticsWorker | null = null;
export let diagWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null;
// Host-side FIFO queue ensures at most 1 active head-of-line message is executing on `diagWorker`
// at a time, so a queued waiter timing out behind a healthy active job never terminates the worker.
export const pendingQueue: WorkerQueueEntry[] = [];
export const terminatingWorkers = new Set<Promise<void>>();
export let nextWorkerJobId = 1;
export let workerEvalTimeoutMsOverride: number | null = null;
export let workerUrlOverride: URL | null = null;

export function allocateWorkerJobId(): number {
  return nextWorkerJobId++;
}

export function getWorkerEvalTimeoutMs(): number {
  return workerEvalTimeoutMsOverride ?? WORKER_EVAL_TIMEOUT_MS;
}

export function terminateWorkerTracked(worker: Worker): Promise<void> {
  const p = worker.terminate().then(
    () => undefined,
    () => undefined,
  );
  terminatingWorkers.add(p);
  void p.finally(() => {
    terminatingWorkers.delete(p);
  });
  return p;
}

export async function awaitTerminatingWorkers(): Promise<void> {
  if (terminatingWorkers.size === 0) return;
  await Promise.allSettled([...terminatingWorkers]);
}

export function setDiagnosticsWorkerTestConfigForTest(
  cfg: { evalTimeoutMs?: number | null; workerUrl?: URL | null } | null,
): void {
  workerEvalTimeoutMsOverride = cfg?.evalTimeoutMs ?? null;
  workerUrlOverride = cfg?.workerUrl ?? null;
}

/**
 * Resolves the sibling `system-diagnostics-worker` module URL in both `.ts` source
 * execution (Node 24 strip-types) and compiled `packages/kernel/dist/*.js` execution.
 */
export function resolveDiagnosticsWorkerUrl(metaUrl: string = import.meta.url): URL {
  const ext = new URL(metaUrl).pathname.endsWith('.ts') ? '.ts' : '.js';
  const sibling = new URL(`./system-diagnostics-worker${ext}`, metaUrl);
  try {
    if (fs.existsSync(fileURLToPath(sibling))) return sibling;
    const runtimeRoot = resolveLeafRuntimeRoot(metaUrl, '../../../..');
    const codeSubdir = ext === '.ts' ? 'src' : 'dist';
    const fallbackPath = path.join(
      runtimeRoot,
      'packages',
      'kernel',
      codeSubdir,
      'protocol',
      'handlers',
      `system-diagnostics-worker${ext}`,
    );
    if (fs.existsSync(fallbackPath)) return pathToFileURL(fallbackPath);
  } catch {
    // Preserve sibling URL for synthetic/non-file test URLs
  }
  return sibling;
}

function buildWorkerExecArgv(): string[] {
  return process.execArgv.filter(
    (arg) => arg === '--experimental-strip-types' || arg === '--no-experimental-strip-types',
  );
}

export function isOnDiskSqlitePath(dbPath: string | undefined): dbPath is string {
  return Boolean(dbPath && dbPath !== ':memory:' && !dbPath.startsWith('file::memory:'));
}

function hasPendingJobs(instance: ActiveDiagnosticsWorker): boolean {
  return instance.activeJob !== null || pendingQueue.length > 0;
}

export function clearWorkerIdleTimer(): void {
  if (diagWorkerIdleTimer) {
    clearTimeout(diagWorkerIdleTimer);
    diagWorkerIdleTimer = null;
  }
}

function scheduleWorkerIdleShutdown(instance: ActiveDiagnosticsWorker): void {
  if (diagWorker !== instance || instance.detached || hasPendingJobs(instance)) return;
  clearWorkerIdleTimer();
  instance.worker.unref();
  diagWorkerIdleTimer = setTimeout(() => {
    diagWorkerIdleTimer = null;
    if (diagWorker === instance && !hasPendingJobs(instance)) void shutdownSystemDiagnosticsWorker();
  }, WORKER_IDLE_SHUTDOWN_MS);
  diagWorkerIdleTimer.unref();
}

function clearEntryTimer(entry: WorkerQueueEntry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
}

export function settleEntryAsFailed(
  entry: WorkerQueueEntry,
  err: Error,
  waitBeforeCloseResolve?: Promise<void>,
): void {
  if (entry.settled) return;
  entry.settled = true;
  clearEntryTimer(entry);
  if (entry.kind === 'close_db') {
    if (waitBeforeCloseResolve) {
      void waitBeforeCloseResolve.finally(() => entry.resolve());
    } else {
      entry.resolve();
    }
  } else {
    entry.reject(err);
  }
}

export function resolveLeadingCloseDbJobs(waitBeforeResolve?: Promise<void>): void {
  while (pendingQueue.length > 0 && pendingQueue[0]!.kind === 'close_db') {
    const closeEntry = pendingQueue.shift()! as PendingCloseDbJob;
    if (closeEntry.settled) continue;
    closeEntry.settled = true;
    clearEntryTimer(closeEntry);
    if (waitBeforeResolve) {
      void waitBeforeResolve.finally(() => closeEntry.resolve());
    } else {
      closeEntry.resolve();
    }
  }
}

export function failQueuedJobs(err: Error, waitBeforeCloseResolve?: Promise<void>): void {
  while (pendingQueue.length > 0) {
    const entry = pendingQueue.shift()!;
    settleEntryAsFailed(entry, err, waitBeforeCloseResolve);
  }
}

export function detachWorkerInstance(
  instance: ActiveDiagnosticsWorker,
  failErr?: Error,
  waitBeforeCloseResolve?: Promise<void>,
): void {
  if (diagWorker === instance) {
    diagWorker = null;
    clearWorkerIdleTimer();
  }
  instance.detached = true;
  if (failErr && instance.activeJob) {
    const active = instance.activeJob;
    instance.activeJob = null;
    settleEntryAsFailed(active, failErr, waitBeforeCloseResolve);
  }
}

function failWorkerCrash(instance: ActiveDiagnosticsWorker, err: Error, waitBeforeCloseResolve?: Promise<void>): void {
  const wasCurrent = diagWorker === instance && !instance.detached;
  detachWorkerInstance(instance, err, waitBeforeCloseResolve);
  if (wasCurrent) {
    failQueuedJobs(err, waitBeforeCloseResolve);
  }
}

function makeJobTimeoutError(timeoutMs: number): DiagnosticsWorkerError {
  return makeWorkerError('diagnostics_worker_timeout', `diagnostics_worker_timeout_${timeoutMs}ms`, false);
}

export function armQueueWaitTimer(entry: PendingEvalJob): void {
  clearEntryTimer(entry);
  entry.timer = setTimeout(() => {
    if (entry.settled) return;
    const idx = pendingQueue.indexOf(entry);
    if (idx === -1) return; // already promoted to active head-of-line job or removed
    pendingQueue.splice(idx, 1);
    entry.settled = true;
    entry.timer = null;
    // Queued waiter exceeded wait budget behind a healthy active job: reject ONLY this waiter
    // without terminating `diagWorker` or disrupting the in-flight head-of-line job.
    entry.reject(makeJobTimeoutError(entry.timeoutMs));
  }, entry.timeoutMs);
  entry.timer.unref();
}

export function pumpWorkerQueue(): void {
  while (true) {
    if (pendingQueue.length === 0) {
      if (diagWorker && !diagWorker.detached && diagWorker.activeJob === null) {
        scheduleWorkerIdleShutdown(diagWorker);
      }
      return;
    }
    if (diagWorker && !diagWorker.detached && diagWorker.activeJob !== null) {
      return;
    }
    if (!diagWorker || diagWorker.detached) {
      resolveLeadingCloseDbJobs();
      if (pendingQueue.length === 0) return;
    }
    const instance = getOrSpawnDiagnosticsWorker();
    if (!instance) {
      failQueuedJobs(makeWorkerError('diagnostics_worker_unavailable', 'diagnostics_worker_unavailable', true));
      return;
    }
    if (instance.activeJob !== null) return;

    const entry = pendingQueue.shift()!;
    if (entry.settled) continue;

    clearWorkerIdleTimer();
    instance.worker.ref();
    instance.activeJob = entry;

    if (entry.kind === 'eval') {
      // Replace any queue-wait timer with an active head-of-line execution timer now that the
      // request is actually executing on `diagWorker`. Only an active execution timeout terminates
      // and respawns the worker.
      clearEntryTimer(entry);
      entry.timer = setTimeout(() => {
        if (entry.settled || instance.activeJob !== entry) return;
        entry.settled = true;
        entry.timer = null;
        instance.activeJob = null;
        const err = makeJobTimeoutError(entry.timeoutMs);
        detachWorkerInstance(instance);
        const termPromise = terminateWorkerTracked(instance.worker);
        resolveLeadingCloseDbJobs(termPromise);
        entry.reject(err);
        pumpWorkerQueue();
      }, entry.timeoutMs);
      entry.timer.unref();
    }

    try {
      instance.worker.postMessage(entry.req);
      return;
    } catch (err) {
      clearEntryTimer(entry);
      entry.settled = true;
      instance.activeJob = null;
      if (entry.kind === 'close_db') {
        detachWorkerInstance(instance);
        const termPromise = terminateWorkerTracked(instance.worker);
        resolveLeadingCloseDbJobs(termPromise);
        void termPromise.finally(() => entry.resolve());
      } else {
        entry.reject(
          makeWorkerError(
            'diagnostics_worker_post_failed',
            err instanceof Error ? err.message : String(err),
            !instance.online,
          ),
        );
      }
    }
  }
}

export function getOrSpawnDiagnosticsWorker(): ActiveDiagnosticsWorker | null {
  if (diagWorker && !diagWorker.detached) return diagWorker;
  const workerUrl = workerUrlOverride ?? resolveDiagnosticsWorkerUrl();
  try {
    if (!fs.existsSync(fileURLToPath(workerUrl))) return null;
    const worker = new Worker(workerUrl, {
      workerData: { kind: DIAGNOSTICS_WORKER_KIND },
      execArgv: buildWorkerExecArgv(),
    });
    worker.unref();
    const instance: ActiveDiagnosticsWorker = {
      worker,
      activeJob: null,
      online: false,
      detached: false,
    };
    worker.on('online', () => { instance.online = true; });
    worker.on('message', (msg: DiagnosticsWorkerResponse) => {
      if (!msg || typeof msg !== 'object') return;
      const active = instance.activeJob;
      if (!active || active.id !== msg.id) return;

      if (msg.type === 'close_db_ack') {
        if (active.kind !== 'close_db') return;
        instance.activeJob = null;
        active.settled = true;
        clearEntryTimer(active);
        active.resolve();
        if (diagWorker === instance && !instance.detached) pumpWorkerQueue();
        return;
      }
      if (active.kind !== 'eval') return;
      instance.activeJob = null;
      active.settled = true;
      clearEntryTimer(active);
      if (msg.ok) {
        active.resolve({
          selfAudit: msg.selfAudit,
          ...(msg.systemdDrift ? { systemdDrift: msg.systemdDrift } : {}),
          ...(msg.hydratedCas ? { hydratedCas: msg.hydratedCas } : {}),
        });
      } else {
        active.reject(makeWorkerError('diagnostics_worker_eval_failed', msg.error || 'diagnostics_worker_eval_failed', false));
      }
      if (diagWorker === instance && !instance.detached) pumpWorkerQueue();
    });
    worker.on('messageerror', (err) => {
      const termPromise = terminateWorkerTracked(worker);
      failWorkerCrash(
        instance,
        makeWorkerError('diagnostics_worker_messageerror', `diagnostics_worker_messageerror:${err instanceof Error ? err.message : String(err)}`, false),
        termPromise,
      );
    });
    worker.on('error', (err) => {
      failWorkerCrash(
        instance,
        makeWorkerError('diagnostics_worker_error', `diagnostics_worker_error:${err instanceof Error ? err.message : String(err)}`, !instance.online),
      );
    });
    worker.on('exit', (code) => {
      failWorkerCrash(
        instance,
        makeWorkerError('diagnostics_worker_exited', `diagnostics_worker_exited:${code}`, !instance.online),
      );
    });
    diagWorker = instance;
    return instance;
  } catch {
    return null;
  }
}

/**
 * Releases the worker's cached read-only SQLite handle for `dbPath` (awaiting worker ack
 * or a short bounded timeout) so `-wal`/`-shm` files are unpinned on `KernelServer.close()`.
 */
