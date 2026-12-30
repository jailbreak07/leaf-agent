import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { openReadOnlyDb } from '../../../../store/src/index.ts';
import { type StepFrictionRecord } from './friction-digest.ts';
import { isDbInTransaction } from './diagnostics-invariants-cache.ts';
import { evaluateSelfAuditOnDb, checkSystemdUnitDriftMemoized } from './diagnostics-evaluation.ts';
import {
  type DiagnosticsWorkerRequest,
  type DiagnosticsWorkerResponse,
  type SystemDiagnosticsSelfAudit,
} from './system-diagnostics-worker.ts';

const MAX_WORKER_OPEN_DBS = 4;
const WORKER_DB_IDLE_MS = 30_000;

interface CachedWorkerDb {
  readonly db: DatabaseSync;
  readonly dbInstanceId: number;
  readonly ino: number;
  readonly dev: number;
  lastUsedAt: number;
}
let diagnosticsWorkerThreadInstalled = false;

export function installDiagnosticsWorkerThreadIfActive(): boolean {
  if (
    diagnosticsWorkerThreadInstalled ||
    isMainThread ||
    !parentPort ||
    (workerData as { kind?: unknown } | undefined)?.kind !== 'system-diagnostics'
  ) {
    return false;
  }
  diagnosticsWorkerThreadInstalled = true;
  const port = parentPort;
  const openDbs = new Map<string, CachedWorkerDb>();

  const closeWorkerDb = (dbPath: string): void => {
    const entry = openDbs.get(dbPath);
    if (!entry) return;
    openDbs.delete(dbPath);
    try { entry.db.close(); } catch { /* ignore */ }
  };

  const closeAllWorkerDbs = (): void => {
    for (const key of [...openDbs.keys()]) closeWorkerDb(key);
  };

  const acquireWorkerDb = (dbPath: string, dbInstanceId: number): DatabaseSync => {
    const st = fs.statSync(dbPath);
    const existing = openDbs.get(dbPath);
    if (
      existing &&
      existing.dbInstanceId === dbInstanceId &&
      existing.ino === st.ino &&
      existing.dev === st.dev
    ) {
      existing.lastUsedAt = Date.now();
      openDbs.delete(dbPath);
      openDbs.set(dbPath, existing);
      return existing.db;
    }
    if (existing) closeWorkerDb(dbPath);
    while (openDbs.size >= MAX_WORKER_OPEN_DBS) {
      const oldestKey = openDbs.keys().next().value;
      if (oldestKey === undefined) break;
      closeWorkerDb(oldestKey);
    }
    const db = openReadOnlyDb(dbPath, { busyTimeoutMs: 5000, cacheSizeKb: 32768 });
    openDbs.set(dbPath, {
      db,
      dbInstanceId,
      ino: st.ino,
      dev: st.dev,
      lastUsedAt: Date.now(),
    });
    return db;
  };

  const idleTimer = setInterval(() => {
    const cutoff = Date.now() - WORKER_DB_IDLE_MS;
    for (const [key, entry] of openDbs.entries()) {
      if (entry.lastUsedAt < cutoff) closeWorkerDb(key);
    }
  }, WORKER_DB_IDLE_MS);
  idleTimer.unref();

  port.on('message', (msg: DiagnosticsWorkerRequest) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'close_db') {
      closeWorkerDb(msg.dbPath);
      if (typeof msg.id === 'number') {
        const ack: DiagnosticsWorkerResponse = { type: 'close_db_ack', id: msg.id };
        port.postMessage(ack);
      }
      return;
    }
    if (msg.type === 'shutdown') {
      clearInterval(idleTimer);
      closeAllWorkerDbs();
      port.close();
      return;
    }
    if (msg.type === 'eval') {
      try {
        const db = acquireWorkerDb(msg.dbPath, msg.dbInstanceId);
        const hydratedCas: Array<readonly [string, StepFrictionRecord]> = [];
        const startedSnapshotTx = !isDbInTransaction(db);
        if (startedSnapshotTx) db.exec('BEGIN DEFERRED');
        let selfAudit: SystemDiagnosticsSelfAudit;
        try {
          selfAudit = evaluateSelfAuditOnDb(
            db,
            msg.dbPath,
            msg.tracesDir,
            msg.actor,
            msg.now,
            msg.syncHint,
            (sha, rec) => {
              hydratedCas.push([sha, rec]);
            },
            { allowReadOnlySnapshotTx: true, quarantinedActorIds: msg.quarantinedActorIds, dataDir: msg.dataDir },
          );
        } finally {
          if (startedSnapshotTx && isDbInTransaction(db)) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          }
        }
        const systemdDrift = msg.systemdOpts
          ? checkSystemdUnitDriftMemoized({
              releaseDir: msg.systemdOpts.releaseDir,
              installedDir: msg.systemdOpts.installedDir,
              platform: msg.systemdOpts.platform,
              env: {},
            })
          : undefined;
        const response: DiagnosticsWorkerResponse = {
          type: 'eval_result',
          id: msg.id,
          ok: true,
          selfAudit,
          ...(systemdDrift ? { systemdDrift } : {}),
          ...(hydratedCas.length > 0 ? { hydratedCas } : {}),
        };
        port.postMessage(response);
      } catch (err) {
        closeWorkerDb(msg.dbPath);
        const response: DiagnosticsWorkerResponse = {
          type: 'eval_result',
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        port.postMessage(response);
      }
    }
  });
  return true;
}

// ---------------------------------------------------------------------------
// Main-thread reusable worker client pool (per-instance job isolation & cleanup)
// ---------------------------------------------------------------------------

