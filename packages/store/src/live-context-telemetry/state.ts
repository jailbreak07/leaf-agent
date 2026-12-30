import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { assertRuntimeResource } from '../../../platform/src/test-guard.ts';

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

export const MAX_IN_MEMORY_ENTRIES = 512;
export const MAX_GENERATION_ENTRIES = MAX_IN_MEMORY_ENTRIES * 2;
export const MAX_AUTO_SWEEP_DIRS = 128;
export const FLUSH_CONCURRENCY = 16;
export const DEFAULT_LIVE_TELEMETRY_FLUSH_INTERVAL_MS = 250;
export const LIVE_TELEMETRY_IN_FLIGHT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const LIVE_TELEMETRY_SETTLED_MAX_AGE_MS = 10 * 60 * 1000;
export const LIVE_TELEMETRY_TMP_MAX_AGE_MS = 60 * 1000;
export const LIVE_TELEMETRY_AUTO_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
export const LIVE_TELEMETRY_SIDECAR_DIRNAME = 'live-context-telemetry';

const LIVE_TELEMETRY_DB_BUSY_TIMEOUT_MS = 250;

export interface ScopeGenerationState {
  readonly generation: number;
  readonly turnId?: string;
  readonly cleared: boolean;
}

export type PendingDiskOp =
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

export interface DbEpochReadResult {
  readonly available: boolean;
  readonly epoch?: string;
}

export const liveTelemetryByScope = new Map<string, LiveActorContextTelemetry>();
export const scopeGenerations = new Map<string, ScopeGenerationState>();
// A reset or a committed/settled turn retires its turn ID. A late provider
// callback for that ID must never recreate telemetry under the replacement
// workspace epoch after the in-memory entry has been evicted.
export const retiredTurnIdsByScope = new Map<string, Set<string>>();
export const pendingDiskOps = new Map<string, PendingDiskOp>();
export const lastAutoSweepByDir = new Map<string, number>();
export const activeAutoSweepDirs = new Set<string>();

let monotonicGeneration = 0;
let resetEpoch = 0;

export function getMonotonicGeneration(): number {
  return monotonicGeneration;
}

export function nextMonotonicGeneration(): number {
  monotonicGeneration += 1;
  return monotonicGeneration;
}

export function getResetEpoch(): number {
  return resetEpoch;
}

export function incrementResetEpoch(): number {
  resetEpoch += 1;
  return resetEpoch;
}

export function posInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

export function normStr(v: unknown): string | undefined {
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

// Store readers already have a handle. Path-only producers pin the epoch at
// the first sample of a turn, before the asynchronous flush can race a reset.
// The bounded timeout is important because telemetry is advisory and must not
// wait indefinitely behind history.reset's writer transaction.
export function readDbEpochResult(dbPath: string, db?: DatabaseSync): DbEpochReadResult {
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

export function makeScopeKey(actorId: string, normalizedDbPath: string): string {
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

export function resolveSidecarPath(actorId: string, normalizedDbPath: string): string | null {
  const dir = resolveLiveTelemetrySidecarDir(normalizedDbPath);
  if (!dir) return null;
  return path.join(dir, resolveLiveTelemetrySidecarFilename(actorId));
}

export function isDiskSidecarDisabled(env?: NodeJS.ProcessEnv): boolean {
  const raw = (env ?? process.env).LEAF_LIVE_TELEMETRY_DISK?.trim();
  return raw === '0' || raw === 'false';
}

export function isEntryExpired(entry: Pick<LiveActorContextTelemetry, 'updatedAt' | 'settled'>, nowMs: number): boolean {
  const maxAge = entry.settled ? LIVE_TELEMETRY_SETTLED_MAX_AGE_MS : LIVE_TELEMETRY_IN_FLIGHT_MAX_AGE_MS;
  return nowMs - entry.updatedAt > maxAge;
}

export function setMemoryEntry(key: string, entry: LiveActorContextTelemetry): void {
  if (liveTelemetryByScope.has(key)) {
    liveTelemetryByScope.delete(key);
  } else if (liveTelemetryByScope.size >= MAX_IN_MEMORY_ENTRIES) {
    const oldest = liveTelemetryByScope.keys().next().value;
    if (oldest !== undefined) liveTelemetryByScope.delete(oldest);
  }
  liveTelemetryByScope.set(key, entry);
}

export function setScopeGeneration(key: string, state: ScopeGenerationState): void {
  if (scopeGenerations.has(key)) {
    scopeGenerations.delete(key);
  } else if (scopeGenerations.size >= MAX_GENERATION_ENTRIES) {
    const oldest = scopeGenerations.keys().next().value;
    if (oldest !== undefined) scopeGenerations.delete(oldest);
  }
  scopeGenerations.set(key, state);
}

export function retireTurnId(key: string, turnId: string | undefined): void {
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

export function isRetiredTurnId(key: string, turnId: string | undefined): boolean {
  return Boolean(turnId && retiredTurnIdsByScope.get(key)?.has(turnId));
}

export function isStaleGeneration(key: string, generation: number, capturedEpoch: number): boolean {
  if (capturedEpoch !== resetEpoch) return true;
  const cur = scopeGenerations.get(key);
  return cur !== undefined && cur.generation !== generation;
}

export function parseSidecarPayload(raw: string): Omit<LiveActorContextTelemetry, 'dbPath'> | null {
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

export function evictExpiredMemoryEntries(sidecarDir: string | null, nowMs: number): void {
  for (const [key, entry] of liveTelemetryByScope) {
    if (!isEntryExpired(entry, nowMs)) continue;
    if (sidecarDir === null || resolveLiveTelemetrySidecarDir(entry.dbPath) === sidecarDir) {
      liveTelemetryByScope.delete(key);
    }
  }
}
