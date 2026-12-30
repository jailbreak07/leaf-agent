// Live in-flight actor context telemetry shared across @leaf/runner, @leaf/store,
// @leaf/kernel, and @leaf/gateway, eliminating stale `0/400k` or
// prior-turn readings when a worker posts or is observed before `boundary.commit` lands.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { assertRuntimeResource } from '../../platform/src/test-guard.ts';

export interface LiveActorContextTelemetry {
  readonly actorId: string;
  readonly dbPath: string;
  readonly dbEpoch?: string;
  readonly contextTokens: number;
  readonly contextWindowTokens?: number;
  readonly compactBoundary: string;
  readonly turnId?: string;
  readonly updatedAt: number;
  /** True once the turn exited without committing (bounded grace window) or was marked settled. */
  readonly settled: boolean;
}

export interface RecordLiveActorContextTelemetryInput {
  readonly actorId: string;
  readonly dbPath?: string | null;
  readonly contextTokens: number;
  readonly contextWindowTokens?: number;
  readonly compactBoundary?: string | null;
  readonly turnId?: string | null;
  /** Epoch frozen by the turn owner before provider execution began. */
  readonly dbEpoch?: string | null;
  readonly settled?: boolean;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SweepLiveContextTelemetryOptions {
  readonly nowMs?: number;
  readonly tmpMaxAgeMs?: number;
  readonly dryRun?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SweepLiveContextTelemetryResult {
  readonly scanned: number;
  readonly removedExpired: number;
  readonly removedTmp: number;
  readonly removedCorrupt: number;
  readonly kept: number;
  readonly dryRun: boolean;
}

const MAX_IN_MEMORY_ENTRIES = 512;
const MAX_GENERATION_ENTRIES = MAX_IN_MEMORY_ENTRIES * 2;
const MAX_AUTO_SWEEP_DIRS = 128;
const FLUSH_CONCURRENCY = 16;
export const DEFAULT_LIVE_TELEMETRY_FLUSH_INTERVAL_MS = 250;
export const LIVE_TELEMETRY_IN_FLIGHT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const LIVE_TELEMETRY_SETTLED_MAX_AGE_MS = 10 * 60 * 1000;
export const LIVE_TELEMETRY_TMP_MAX_AGE_MS = 60 * 1000;
export const LIVE_TELEMETRY_AUTO_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
export const LIVE_TELEMETRY_SIDECAR_DIRNAME = 'live-context-telemetry';

interface ScopeGenerationState {
  readonly generation: number;
  readonly turnId?: string;
  readonly cleared: boolean;
}

type PendingDiskOp =
  | {
      readonly kind: 'write';
      readonly entry: LiveActorContextTelemetry;
      readonly generation: number;
      readonly env?: NodeJS.ProcessEnv;
    }
  | {
      readonly kind: 'unlink';
      readonly actorId: string;
      readonly dbPath: string;
      readonly turnId?: string;
      readonly staleEntry?: LiveActorContextTelemetry;
      readonly generation: number;
      readonly env?: NodeJS.ProcessEnv;
    };

const liveTelemetryByScope = new Map<string, LiveActorContextTelemetry>();
const scopeGenerations = new Map<string, ScopeGenerationState>();
// A reset or a committed/settled turn retires its turn ID. A late provider
// callback for that ID must never recreate telemetry under the replacement
// workspace epoch after the in-memory entry has been evicted.
const retiredTurnIdsByScope = new Map<string, Set<string>>();
const pendingDiskOps = new Map<string, PendingDiskOp>();
const lastAutoSweepByDir = new Map<string, number>();
const activeAutoSweepDirs = new Set<string>();
let monotonicGeneration = 0;
let resetEpoch = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let activeFlushPromise: Promise<void> | null = null;

function posInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

function normStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

export function normalizeLiveTelemetryDbPath(rawDbPath?: string | null): string {
  const trimmed = normStr(rawDbPath);
  if (!trimmed || trimmed === ':memory:' || trimmed.startsWith('file:')) return '';
  const resolved = path.resolve(trimmed);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let cur = resolved;
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // Keep walking upward to the deepest existing ancestor.
      }
    }
  }
}

const LIVE_TELEMETRY_DB_BUSY_TIMEOUT_MS = 250;

interface DbEpochReadResult {
  readonly available: boolean;
  readonly epoch?: string;
}

// Store readers already have a handle. Path-only producers pin the epoch at
// the first sample of a turn, before the asynchronous flush can race a reset.
// The bounded timeout is important because telemetry is advisory and must not
// wait indefinitely behind history.reset's writer transaction.
function readDbEpochResult(dbPath: string, db?: DatabaseSync): DbEpochReadResult {
  if (!db && !dbPath) return { available: true };
  let owned: DatabaseSync | undefined;
  try {
    if (!db) {
      assertRuntimeResource(dbPath, 'db', 'client');
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      owned = new DatabaseSync(dbPath, {
        readOnly: true,
        timeout: LIVE_TELEMETRY_DB_BUSY_TIMEOUT_MS,
      });
      db = owned;
    }
    const row = db.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch' LIMIT 1").get() as
      | { val?: unknown }
      | undefined;
    const epoch = normStr(row?.val);
    return epoch ? { available: true, epoch } : { available: true };
  } catch (err) {
    // Pre-epoch fixture/legacy workspaces may not have kernel_meta at all. They
    // have no generation to fence, so retain the historical unscoped behavior.
    // A present-but-busy database still fails closed below.
    const message = err instanceof Error ? err.message : String(err);
    if (/no such table:\s*kernel_meta|no such column:/i.test(message)) {
      return { available: true };
    }
    // A busy or unavailable epoch read must fail closed. Callers may retry on a
    // later observation, but they must not admit a sidecar from an unknown epoch.
    return { available: false };
  } finally {
    try {
      owned?.close();
    } catch {
      // best effort close after an advisory read
    }
  }
}

function makeScopeKey(actorId: string, normalizedDbPath: string): string {
  return `${normalizedDbPath}::${actorId}`;
}

export function resolveLiveTelemetrySidecarFilename(actorId: string): string {
  const hash = crypto.createHash('sha256').update(actorId).digest('hex').slice(0, 24);
  return `${hash}.json`;
}

export function resolveLiveTelemetrySidecarDir(dbPathOrDir?: string | null): string | null {
  const normalized = normalizeLiveTelemetryDbPath(dbPathOrDir);
  if (!normalized) return null;
  if (path.basename(normalized) === LIVE_TELEMETRY_SIDECAR_DIRNAME) {
    return normalized;
  }
  const parentDir = path.dirname(normalized);
  if (!parentDir) return null;
  return path.join(parentDir, LIVE_TELEMETRY_SIDECAR_DIRNAME);
}

function resolveSidecarPath(actorId: string, normalizedDbPath: string): string | null {
  const dir = resolveLiveTelemetrySidecarDir(normalizedDbPath);
  if (!dir) return null;
  return path.join(dir, resolveLiveTelemetrySidecarFilename(actorId));
}

function isDiskSidecarDisabled(env?: NodeJS.ProcessEnv): boolean {
  const raw = (env ?? process.env).LEAF_LIVE_TELEMETRY_DISK?.trim();
  return raw === '0' || raw === 'false';
}

function isEntryExpired(entry: Pick<LiveActorContextTelemetry, 'updatedAt' | 'settled'>, nowMs: number): boolean {
  const maxAge = entry.settled ? LIVE_TELEMETRY_SETTLED_MAX_AGE_MS : LIVE_TELEMETRY_IN_FLIGHT_MAX_AGE_MS;
  return nowMs - entry.updatedAt > maxAge;
}

function setMemoryEntry(key: string, entry: LiveActorContextTelemetry): void {
  if (liveTelemetryByScope.has(key)) {
    liveTelemetryByScope.delete(key);
  } else if (liveTelemetryByScope.size >= MAX_IN_MEMORY_ENTRIES) {
    const oldest = liveTelemetryByScope.keys().next().value;
    if (oldest !== undefined) liveTelemetryByScope.delete(oldest);
  }
  liveTelemetryByScope.set(key, entry);
}

function setScopeGeneration(key: string, state: ScopeGenerationState): void {
  if (scopeGenerations.has(key)) {
    scopeGenerations.delete(key);
  } else if (scopeGenerations.size >= MAX_GENERATION_ENTRIES) {
    const oldest = scopeGenerations.keys().next().value;
    if (oldest !== undefined) scopeGenerations.delete(oldest);
  }
  scopeGenerations.set(key, state);
}

function retireTurnId(key: string, turnId: string | undefined): void {
  if (!turnId) return;
  let ids = retiredTurnIdsByScope.get(key);
  if (!ids) {
    ids = new Set<string>();
    retiredTurnIdsByScope.set(key, ids);
  }
  ids.add(turnId);
  // Keep this bounded along with the other in-memory guards.
  if (ids.size > MAX_GENERATION_ENTRIES) {
    const first = ids.values().next().value;
    if (typeof first === 'string') ids.delete(first);
  }
}

function isRetiredTurnId(key: string, turnId: string | undefined): boolean {
  return Boolean(turnId && retiredTurnIdsByScope.get(key)?.has(turnId));
}

function isStaleGeneration(key: string, generation: number, capturedEpoch: number): boolean {
  if (capturedEpoch !== resetEpoch) return true;
  const cur = scopeGenerations.get(key);
  return cur !== undefined && cur.generation !== generation;
}

function parseSidecarPayload(raw: string): Omit<LiveActorContextTelemetry, 'dbPath'> | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const actorId = normStr(parsed.actorId);
    const dbEpoch = normStr(parsed.dbEpoch);
    const contextTokens = posInt(parsed.contextTokens);
    const updatedAt = posInt(parsed.updatedAt);
    if (!actorId || contextTokens === undefined || updatedAt === undefined) return null;
    const contextWindowTokens = posInt(parsed.contextWindowTokens);
    const compactBoundary = normStr(parsed.compactBoundary) ?? 'genesis';
    const turnId = normStr(parsed.turnId);
    const settled = parsed.settled === true;
    return {
      actorId,
      ...(dbEpoch ? { dbEpoch } : {}),
      contextTokens,
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      compactBoundary,
      ...(turnId !== undefined ? { turnId } : {}),
      updatedAt,
      settled,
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
      if (op.staleEntry && (current?.dbEpoch !== op.staleEntry.dbEpoch ||
          current?.turnId !== op.staleEntry.turnId || current?.updatedAt !== op.staleEntry.updatedAt)) return;
    }
    if (isStaleGeneration(key, op.generation, capturedEpoch)) return;
    await fs.promises.unlink(sidecarPath);
  } catch {
    // ENOENT or permission error — best-effort cleanup
  }
}

function startFlushLoop(): Promise<void> {
  if (activeFlushPromise) return activeFlushPromise;
  const capturedEpoch = resetEpoch;
  const run = (async () => {
    while (pendingDiskOps.size > 0 && capturedEpoch === resetEpoch) {
      const batch = [...pendingDiskOps.entries()];
      pendingDiskOps.clear();
      for (let i = 0; i < batch.length; i += FLUSH_CONCURRENCY) {
        if (capturedEpoch !== resetEpoch) break;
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
    if (pendingDiskOps.size > 0 && capturedEpoch === resetEpoch) {
      scheduleDiskFlush();
    }
  });
  activeFlushPromise = run;
  return run;
}

function scheduleDiskFlush(): void {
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
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  while (activeFlushPromise !== null || pendingDiskOps.size > 0) {
    await (activeFlushPromise ?? startFlushLoop());
  }
}

function evictExpiredMemoryEntries(sidecarDir: string | null, nowMs: number): void {
  for (const [key, entry] of liveTelemetryByScope) {
    if (!isEntryExpired(entry, nowMs)) continue;
    if (sidecarDir === null || resolveLiveTelemetrySidecarDir(entry.dbPath) === sidecarDir) {
      liveTelemetryByScope.delete(key);
    }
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

function scheduleControlledSidecarSweep(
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
  const capturedEpoch = resetEpoch;
  queueMicrotask(() => {
    if (capturedEpoch !== resetEpoch) {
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

/** Returns true if an in-process live telemetry record exists for `(actorId, dbPath)`. */
export function hasLiveActorContextTelemetryInMemory(
  actorId: string,
  dbPath?: string | null,
): boolean {
  const cleanActorId = normStr(actorId);
  if (!cleanActorId) return false;
  const normalizedDbPath = normalizeLiveTelemetryDbPath(dbPath);
  return liveTelemetryByScope.has(makeScopeKey(cleanActorId, normalizedDbPath));
}

/**
 * Lightweight freshness token for Gateway response caching: changes whenever in-process
 * live telemetry mutates or the on-disk `live-context-telemetry/` directory updates.
 */
export function getLiveActorContextTelemetryFreshnessToken(
  dbPath?: string | null,
  env?: NodeJS.ProcessEnv,
): string {
  if (isDiskSidecarDisabled(env)) return `g${monotonicGeneration}:disabled`;
  const sidecarDir = resolveLiveTelemetrySidecarDir(dbPath);
  if (!sidecarDir) return `g${monotonicGeneration}:mem`;
  try {
    const st = fs.statSync(sidecarDir, { bigint: true });
    return `g${monotonicGeneration}:${st.mtimeNs.toString()}:${st.ctimeNs.toString()}`;
  } catch {
    return `g${monotonicGeneration}:none`;
  }
}

function readSidecarBestEffort(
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

/**
 * Records the latest live context token usage observed mid-turn for an actor.
 * Updates the bounded in-process map immediately and coalesces cross-process sidecar
 * disk flushes asynchronously every 250ms (`fs.promises.writeFile` + `rename`).
 */
export function recordLiveActorContextTelemetry(
  input: RecordLiveActorContextTelemetryInput,
): LiveActorContextTelemetry | null {
  const actorId = normStr(input.actorId);
  const contextTokens = posInt(input.contextTokens);
  if (!actorId || contextTokens === undefined) return null;
  const dbPath = normalizeLiveTelemetryDbPath(input.dbPath);
  const key = makeScopeKey(actorId, dbPath);
  const prev = liveTelemetryByScope.get(key);
  const compactBoundary = normStr(input.compactBoundary) ?? 'genesis';
  const turnId = normStr(input.turnId);
  if (isRetiredTurnId(key, turnId)) return null;

  const explicitDbEpoch = normStr(input.dbEpoch);
  let dbEpoch = explicitDbEpoch;
  if (!dbEpoch && turnId && prev?.turnId === turnId && !prev.settled) {
    dbEpoch = prev.dbEpoch;
  }
  if (dbPath) {
    const epochRead = readDbEpochResult(dbPath);
    // A writer-supplied epoch is still checked against the current workspace
    // when possible. This rejects a first late callback from a pre-reset turn,
    // while the retired-turn guard handles callbacks after in-memory eviction.
    if (!epochRead.available) return null;
    if (epochRead.epoch && dbEpoch && epochRead.epoch !== dbEpoch) {
      retireTurnId(key, turnId);
      if (prev?.turnId === turnId) liveTelemetryByScope.delete(key);
      return null;
    }
    // A tagged sample cannot be trusted in a database that has no readable
    // current epoch. Fail closed instead of treating it as an unscoped sample.
    if (!epochRead.epoch && dbEpoch) {
      retireTurnId(key, turnId);
      return null;
    }
    if (!dbEpoch) dbEpoch = epochRead.epoch;
  }
  const contextWindowTokens =
    posInt(input.contextWindowTokens) ??
    (prev && prev.dbEpoch === dbEpoch && prev.compactBoundary === compactBoundary && (!turnId || !prev.turnId || prev.turnId === turnId)
      ? prev.contextWindowTokens
      : undefined);
  const settled = input.settled === true;
  const updatedAt = posInt(input.nowMs) ?? Date.now();
  const next: LiveActorContextTelemetry = {
    actorId,
    dbPath,
    ...(dbEpoch ? { dbEpoch } : {}),
    contextTokens,
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    compactBoundary,
    ...(turnId !== undefined ? { turnId } : {}),
    updatedAt,
    settled,
  };
  const unchangedPayload = Boolean(
    prev &&
      prev.dbEpoch === next.dbEpoch &&
      prev.contextTokens === next.contextTokens &&
      prev.contextWindowTokens === next.contextWindowTokens &&
      prev.compactBoundary === next.compactBoundary &&
      prev.turnId === next.turnId &&
      prev.settled === next.settled,
  );
  setMemoryEntry(key, next);
  const gen = ++monotonicGeneration;
  // Repeated samples must not invalidate the generation of a queued write.
  if (unchangedPayload) return next;
  setScopeGeneration(key, {
    generation: gen,
    ...(turnId !== undefined ? { turnId } : {}),
    cleared: false,
  });
  if (dbPath && !isDiskSidecarDisabled(input.env)) {
    pendingDiskOps.set(key, { kind: 'write', entry: next, generation: gen, env: input.env });
    scheduleDiskFlush();
  }
  return next;
}

/**
 * Reads the freshest live context telemetry for an actor, consulting both in-process
 * state and (when `dbPath` is on disk) the cross-process sidecar.
 * Triggers a rate-limited async directory sweep at most once per 5 minutes per directory.
 */
export function readLiveActorContextTelemetry(
  actorId: string,
  dbPath?: string | null,
  opts?: {
    readonly db?: DatabaseSync;
    readonly nowMs?: number;
    readonly readDisk?: boolean;
    readonly skipAutoSweep?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  },
): LiveActorContextTelemetry | null {
  const cleanActorId = normStr(actorId);
  if (!cleanActorId) return null;
  const normalizedDbPath = normalizeLiveTelemetryDbPath(dbPath);
  const key = makeScopeKey(cleanActorId, normalizedDbPath);
  const nowMs = posInt(opts?.nowMs) ?? Date.now();
  // Query once and only if there is a candidate. A compact boundary such as
  // "genesis" can be reused by a new workspace at exactly the same path.
  let epochRead: DbEpochReadResult | undefined;
  const getEpochRead = (): DbEpochReadResult => {
    if (epochRead === undefined) epochRead = readDbEpochResult(normalizedDbPath, opts?.db);
    return epochRead;
  };
  const isStale = (entry: LiveActorContextTelemetry) => {
    if (isEntryExpired(entry, nowMs)) return true;
    if (!normalizedDbPath) return false;
    const current = getEpochRead();
    if (!current.available) return true;
    // An unscoped legacy sidecar is unsafe once the workspace has an epoch.
    return current.epoch ? entry.dbEpoch !== current.epoch : Boolean(entry.dbEpoch);
  };

  const retireIfStale = (entry: LiveActorContextTelemetry | null): void => {
    if (entry?.turnId && isStale(entry)) retireTurnId(key, entry.turnId);
  };

  const pendingOp = pendingDiskOps.get(key);
  let mem = liveTelemetryByScope.get(key) ?? (pendingOp?.kind === 'write' ? pendingOp.entry : null);
  if (mem && isStale(mem)) {
    retireIfStale(mem);
    liveTelemetryByScope.delete(key);
    if (pendingOp?.kind === 'write') pendingDiskOps.delete(key);
    setScopeGeneration(key, { generation: ++monotonicGeneration, cleared: true });
    mem = null;
  }

  let disk: LiveActorContextTelemetry | null = null;
  if (normalizedDbPath && opts?.readDisk !== false && !isDiskSidecarDisabled(opts?.env)) {
    if (opts?.skipAutoSweep !== true) {
      scheduleControlledSidecarSweep(normalizedDbPath, nowMs, opts?.env);
    }
    if (pendingOp?.kind !== 'unlink' && !(pendingOp?.kind === 'write' && mem !== null)) {
      const candidate = readSidecarBestEffort(cleanActorId, normalizedDbPath, opts?.env);
      if (candidate) {
        if (isStale(candidate)) {
          retireIfStale(candidate);
          // A fresh local write may already be in flight. Conditional cleanup
          // of the old file must not supersede that writer's generation.
          if (getEpochRead().available) {
            pendingDiskOps.set(key, {
              kind: 'unlink',
              actorId: cleanActorId,
              dbPath: normalizedDbPath,
              staleEntry: candidate,
              generation: scopeGenerations.get(key)?.generation ?? ++monotonicGeneration,
              env: opts?.env,
            });
            scheduleDiskFlush();
          }
        } else {
          disk = candidate;
        }
      }
    }
  }

  if (mem && disk) {
    const picked = disk.updatedAt > mem.updatedAt ? disk : mem;
    if (picked === disk) setMemoryEntry(key, disk);
    return picked;
  }
  if (disk) {
    setMemoryEntry(key, disk);
    return disk;
  }
  return mem;
}

/**
 * Marks an active turn's live telemetry as settled (e.g. when a turn exits without
 * committing `messages_meta` because the worker was closed/interrupted). Preserves
 * `updatedAt` so newer committed rows always win while keeping a bounded grace window.
 */
export function markLiveActorContextTelemetrySettled(opts: {
  readonly actorId: string;
  readonly dbPath?: string | null;
  readonly turnId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const actorId = normStr(opts.actorId);
  if (!actorId) return;
  const dbPath = normalizeLiveTelemetryDbPath(opts.dbPath);
  const key = makeScopeKey(actorId, dbPath);
  const turnId = normStr(opts.turnId);
  const pendingOp = pendingDiskOps.get(key);
  const existing =
    liveTelemetryByScope.get(key) ??
    (pendingOp?.kind === 'unlink' ? null : readSidecarBestEffort(actorId, dbPath, opts.env));
  if (!existing) return;
  if (turnId && existing.turnId && existing.turnId !== turnId) return;
  if (existing.settled) return;
  const currentEpoch = readDbEpochResult(dbPath);
  if (!currentEpoch.available) return;
  if (existing.dbEpoch !== currentEpoch.epoch) return;
  const settledEntry: LiveActorContextTelemetry = { ...existing, settled: true };
  retireTurnId(key, settledEntry.turnId);
  setMemoryEntry(key, settledEntry);
  const gen = ++monotonicGeneration;
  setScopeGeneration(key, {
    generation: gen,
    ...(settledEntry.turnId !== undefined ? { turnId: settledEntry.turnId } : {}),
    cleared: false,
  });
  if (dbPath && !isDiskSidecarDisabled(opts.env)) {
    pendingDiskOps.set(key, { kind: 'write', entry: settledEntry, generation: gen, env: opts.env });
    scheduleDiskFlush();
  }
}

/**
 * Clears live telemetry for an actor once `messages_meta` has durably committed or
 * after compaction invalidates the turn's context epoch. Uses monotonic in-memory
 * generations instead of synchronous `readFileSync` to guard against clobbering a newer turn.
 */
export function clearLiveActorContextTelemetry(opts: {
  readonly actorId: string;
  readonly dbPath?: string | null;
  readonly turnId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const actorId = normStr(opts.actorId);
  if (!actorId) return;
  const dbPath = normalizeLiveTelemetryDbPath(opts.dbPath);
  const key = makeScopeKey(actorId, dbPath);
  const turnId = normStr(opts.turnId);
  const existing = liveTelemetryByScope.get(key);
  const genState = scopeGenerations.get(key);
  if (existing && turnId && existing.turnId && existing.turnId !== turnId) {
    return;
  }
  if (!existing && genState && !genState.cleared && turnId && genState.turnId && genState.turnId !== turnId) {
    return;
  }
  retireTurnId(key, turnId ?? existing?.turnId);
  liveTelemetryByScope.delete(key);
  const gen = ++monotonicGeneration;
  setScopeGeneration(key, {
    generation: gen,
    ...(turnId !== undefined ? { turnId } : {}),
    cleared: true,
  });
  if (dbPath && !isDiskSidecarDisabled(opts.env)) {
    pendingDiskOps.set(key, {
      kind: 'unlink',
      actorId,
      dbPath,
      ...(turnId !== undefined ? { turnId } : {}),
      generation: gen,
      env: opts.env,
    });
    scheduleDiskFlush();
  }
}

/** Clears the in-process live telemetry map and cancels pending async flushes (test isolation helper). */
export function resetLiveActorContextTelemetryMemoryForTests(): void {
  resetEpoch += 1;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  pendingDiskOps.clear();
  scopeGenerations.clear();
  retiredTurnIdsByScope.clear();
  liveTelemetryByScope.clear();
  lastAutoSweepByDir.clear();
  activeAutoSweepDirs.clear();
}
