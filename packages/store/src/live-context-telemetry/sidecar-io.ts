import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LIVE_TELEMETRY_FLUSH_INTERVAL_MS,
  FLUSH_CONCURRENCY,
  LIVE_TELEMETRY_AUTO_SWEEP_INTERVAL_MS,
  LIVE_TELEMETRY_TMP_MAX_AGE_MS,
  MAX_AUTO_SWEEP_DIRS,
  activeAutoSweepDirs,
  evictExpiredMemoryEntries,
  getResetEpoch,
  isDiskSidecarDisabled,
  isEntryExpired,
  isStaleGeneration,
  lastAutoSweepByDir,
  parseSidecarPayload,
  pendingDiskOps,
  posInt,
  resolveLiveTelemetrySidecarDir,
  resolveSidecarPath,
  type LiveActorContextTelemetry,
  type PendingDiskOp,
  type SweepLiveContextTelemetryOptions,
  type SweepLiveContextTelemetryResult,
} from './state.ts';

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let activeFlushPromise: Promise<void> | null = null;

export function clearPendingFlushTimer(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

export function readSidecarBestEffort(
  actorId: string,
  normalizedDbPath: string,
  env?: NodeJS.ProcessEnv,
): LiveActorContextTelemetry | null {
  if (isDiskSidecarDisabled(env)) return null;
  const sidecarPath = resolveSidecarPath(actorId, normalizedDbPath);
  if (!sidecarPath) return null;
  try {
    const raw = fs.readFileSync(sidecarPath, 'utf8');
    const parsed = parseSidecarPayload(raw);
    if (!parsed || parsed.actorId !== actorId) return null;
    return {
      ...parsed,
      dbPath: normalizedDbPath,
    };
  } catch {
    return null;
  }
}

async function writeSidecarAsync(
  key: string,
  entry: LiveActorContextTelemetry,
  generation: number,
  capturedEpoch: number,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  if (isDiskSidecarDisabled(env) || isStaleGeneration(key, generation, capturedEpoch)) return;
  const sidecarPath = resolveSidecarPath(entry.actorId, entry.dbPath);
  if (!sidecarPath) return;
  const dbParentDir = path.dirname(entry.dbPath);
  let tmpPath: string | null = null;
  try {
    const parentStat = await fs.promises.stat(dbParentDir).catch(() => null);
    if (!parentStat?.isDirectory() || isStaleGeneration(key, generation, capturedEpoch)) return;
    await fs.promises.mkdir(path.dirname(sidecarPath), { recursive: true, mode: 0o700 });
    if (isStaleGeneration(key, generation, capturedEpoch)) return;
    tmpPath = `${sidecarPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(entry), { mode: 0o600 });
    if (isStaleGeneration(key, generation, capturedEpoch)) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      tmpPath = null;
      return;
    }
    await fs.promises.rename(tmpPath, sidecarPath);
    tmpPath = null;
  } catch {
    if (tmpPath) {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
  }
}

async function unlinkSidecarAsync(
  key: string,
  op: Extract<PendingDiskOp, { kind: 'unlink' }>,
  capturedEpoch: number,
): Promise<void> {
  if (isDiskSidecarDisabled(op.env) || isStaleGeneration(key, op.generation, capturedEpoch)) return;
  const sidecarPath = resolveSidecarPath(op.actorId, op.dbPath);
  if (!sidecarPath) return;
  try {
    if (op.staleEntry || op.turnId) {
      const raw = await fs.promises.readFile(sidecarPath, 'utf8').catch(() => null);
      if (raw === null) return;
      // Another process can replace this path between observation and flush.
      const current = parseSidecarPayload(raw);
      if (op.turnId && current?.turnId && current.turnId !== op.turnId) return;
      if (
        op.staleEntry &&
        (current?.dbEpoch !== op.staleEntry.dbEpoch ||
          current?.turnId !== op.staleEntry.turnId ||
          current?.updatedAt !== op.staleEntry.updatedAt)
      ) {
        return;
      }
    }
    if (isStaleGeneration(key, op.generation, capturedEpoch)) return;
    await fs.promises.unlink(sidecarPath);
  } catch {
    // ENOENT or permission error — best-effort cleanup
  }
}

function startFlushLoop(): Promise<void> {
  if (activeFlushPromise) return activeFlushPromise;
  const capturedEpoch = getResetEpoch();
  const run = (async () => {
    while (pendingDiskOps.size > 0 && capturedEpoch === getResetEpoch()) {
      const batch = [...pendingDiskOps.entries()];
      pendingDiskOps.clear();
      for (let i = 0; i < batch.length; i += FLUSH_CONCURRENCY) {
        if (capturedEpoch !== getResetEpoch()) break;
        const slice = batch.slice(i, i + FLUSH_CONCURRENCY);
        await Promise.all(
          slice.map(([key, op]) =>
            op.kind === 'write'
              ? writeSidecarAsync(key, op.entry, op.generation, capturedEpoch, op.env)
              : unlinkSidecarAsync(key, op, capturedEpoch),
          ),
        );
      }
    }
  })().finally(() => {
    if (activeFlushPromise === run) {
      activeFlushPromise = null;
    }
    if (pendingDiskOps.size > 0 && capturedEpoch === getResetEpoch()) {
      scheduleDiskFlush();
    }
  });
  activeFlushPromise = run;
  return run;
}

export function scheduleDiskFlush(): void {
  if (flushTimer !== null || activeFlushPromise !== null || pendingDiskOps.size === 0) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (pendingDiskOps.size > 0) {
      void startFlushLoop();
    }
  }, DEFAULT_LIVE_TELEMETRY_FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

/**
 * Immediately drains any coalesced pending live context telemetry sidecar writes/unlinks to disk.
 */
export async function flushLiveActorContextTelemetry(): Promise<void> {
  clearPendingFlushTimer();
  while (activeFlushPromise !== null || pendingDiskOps.size > 0) {
    await (activeFlushPromise ?? startFlushLoop());
  }
}

/**
 * Directory-level synchronous sweep for expired `live-context-telemetry` sidecars,
 * corrupt `.json` files, and stale crash leftover `.json.tmp.*` files.
 */
export function sweepLiveActorContextTelemetrySidecars(
  dbPathOrDir?: string | null,
  opts?: SweepLiveContextTelemetryOptions,
): SweepLiveContextTelemetryResult {
  const nowMs = posInt(opts?.nowMs) ?? Date.now();
  const tmpMaxAgeMs = posInt(opts?.tmpMaxAgeMs) ?? LIVE_TELEMETRY_TMP_MAX_AGE_MS;
  const dryRun = opts?.dryRun === true;
  const sidecarDir = resolveLiveTelemetrySidecarDir(dbPathOrDir);
  if (!dryRun) {
    evictExpiredMemoryEntries(sidecarDir, nowMs);
  }
  if (!sidecarDir || isDiskSidecarDisabled(opts?.env)) {
    return { scanned: 0, removedExpired: 0, removedTmp: 0, removedCorrupt: 0, kept: 0, dryRun };
  }

  let names: string[];
  try {
    names = fs.readdirSync(sidecarDir);
  } catch {
    return { scanned: 0, removedExpired: 0, removedTmp: 0, removedCorrupt: 0, kept: 0, dryRun };
  }

  let scanned = 0;
  let removedExpired = 0;
  let removedTmp = 0;
  let removedCorrupt = 0;
  let kept = 0;

  for (const name of names) {
    const isTmp = name.includes('.json.tmp.');
    const isJson = !isTmp && name.endsWith('.json');
    if (!isTmp && !isJson) continue;

    const fullPath = path.join(sidecarDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    scanned += 1;

    if (isTmp) {
      if (nowMs - stat.mtimeMs >= tmpMaxAgeMs) {
        removedTmp += 1;
        if (!dryRun) {
          try {
            fs.unlinkSync(fullPath);
          } catch {
            // best-effort
          }
        }
      } else {
        kept += 1;
      }
      continue;
    }

    let raw: string;
    try {
      raw = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseSidecarPayload(raw);
    if (!parsed) {
      removedCorrupt += 1;
      if (!dryRun) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // best-effort
        }
      }
      continue;
    }
    if (isEntryExpired(parsed, nowMs)) {
      removedExpired += 1;
      if (!dryRun) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // best-effort
        }
      }
    } else {
      kept += 1;
    }
  }

  return { scanned, removedExpired, removedTmp, removedCorrupt, kept, dryRun };
}

/**
 * Directory-level asynchronous sweep for expired `live-context-telemetry` sidecars,
 * corrupt `.json` files, and stale crash leftover `.json.tmp.*` files.
 */
export async function sweepLiveActorContextTelemetrySidecarsAsync(
  dbPathOrDir?: string | null,
  opts?: SweepLiveContextTelemetryOptions,
): Promise<SweepLiveContextTelemetryResult> {
  const nowMs = posInt(opts?.nowMs) ?? Date.now();
  const tmpMaxAgeMs = posInt(opts?.tmpMaxAgeMs) ?? LIVE_TELEMETRY_TMP_MAX_AGE_MS;
  const dryRun = opts?.dryRun === true;
  const sidecarDir = resolveLiveTelemetrySidecarDir(dbPathOrDir);
  if (!dryRun) {
    evictExpiredMemoryEntries(sidecarDir, nowMs);
  }
  if (!sidecarDir || isDiskSidecarDisabled(opts?.env)) {
    return { scanned: 0, removedExpired: 0, removedTmp: 0, removedCorrupt: 0, kept: 0, dryRun };
  }

  let names: string[];
  try {
    names = await fs.promises.readdir(sidecarDir);
  } catch {
    return { scanned: 0, removedExpired: 0, removedTmp: 0, removedCorrupt: 0, kept: 0, dryRun };
  }

  let scanned = 0;
  let removedExpired = 0;
  let removedTmp = 0;
  let removedCorrupt = 0;
  let kept = 0;

  for (const name of names) {
    const isTmp = name.includes('.json.tmp.');
    const isJson = !isTmp && name.endsWith('.json');
    if (!isTmp && !isJson) continue;

    const fullPath = path.join(sidecarDir, name);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(fullPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    scanned += 1;

    if (isTmp) {
      if (nowMs - stat.mtimeMs >= tmpMaxAgeMs) {
        removedTmp += 1;
        if (!dryRun) {
          await fs.promises.unlink(fullPath).catch(() => {});
        }
      } else {
        kept += 1;
      }
      continue;
    }

    let raw: string;
    try {
      raw = await fs.promises.readFile(fullPath, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseSidecarPayload(raw);
    if (!parsed) {
      removedCorrupt += 1;
      if (!dryRun) {
        await fs.promises.unlink(fullPath).catch(() => {});
      }
      continue;
    }
    if (isEntryExpired(parsed, nowMs)) {
      removedExpired += 1;
      if (!dryRun) {
        await fs.promises.unlink(fullPath).catch(() => {});
      }
    } else {
      kept += 1;
    }
  }

  return { scanned, removedExpired, removedTmp, removedCorrupt, kept, dryRun };
}

export function scheduleControlledSidecarSweep(
  normalizedDbPath: string,
  nowMs: number,
  env?: NodeJS.ProcessEnv,
): void {
  if (!normalizedDbPath || isDiskSidecarDisabled(env)) return;
  const sidecarDir = resolveLiveTelemetrySidecarDir(normalizedDbPath);
  if (!sidecarDir || activeAutoSweepDirs.has(sidecarDir)) return;
  const lastAt = lastAutoSweepByDir.get(sidecarDir);
  if (lastAt !== undefined && nowMs >= lastAt && nowMs - lastAt < LIVE_TELEMETRY_AUTO_SWEEP_INTERVAL_MS) {
    return;
  }
  if (lastAutoSweepByDir.size >= MAX_AUTO_SWEEP_DIRS) {
    const oldest = lastAutoSweepByDir.keys().next().value;
    if (oldest !== undefined) lastAutoSweepByDir.delete(oldest);
  }
  lastAutoSweepByDir.set(sidecarDir, nowMs);
  activeAutoSweepDirs.add(sidecarDir);
  const capturedEpoch = getResetEpoch();
  queueMicrotask(() => {
    if (capturedEpoch !== getResetEpoch()) {
      activeAutoSweepDirs.delete(sidecarDir);
      return;
    }
    void sweepLiveActorContextTelemetrySidecarsAsync(normalizedDbPath, { nowMs, env })
      .catch(() => {})
      .finally(() => {
        activeAutoSweepDirs.delete(sidecarDir);
      });
  });
}

/**
 * Lists `.json` sidecar basenames present on disk in O(1) syscall so batched readers
 * (`queryActorObservationsBatch`) avoid N `readFileSync` calls for inactive actors.
 */
export function listLiveActorContextTelemetrySidecarFiles(
  dbPath?: string | null,
  env?: NodeJS.ProcessEnv,
): Set<string> | null {
  if (isDiskSidecarDisabled(env)) return null;
  const sidecarDir = resolveLiveTelemetrySidecarDir(dbPath);
  if (!sidecarDir) return null;
  try {
    const names = fs.readdirSync(sidecarDir);
    const set = new Set<string>();
    for (const name of names) {
      if (name.endsWith('.json') && !name.includes('.json.tmp.')) {
        set.add(name);
      }
    }
    return set;
  } catch {
    return null;
  }
}
