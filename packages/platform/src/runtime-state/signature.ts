// Runtime-state path resolution, SQLite handle `<dataDir>` inference, halt-sentinel listing,
// and short-TTL stat-only file signature caching.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const RUNTIME_STATE_FILE_NAME = 'runtime-state.json';
export const RUNTIME_LOCKS_DIR_NAME = 'locks';
export const RUNTIME_HALT_SENTINEL_PREFIX = 'runtime-halted-';

export const DEFAULT_RUNTIME_STATE_SIG_TTL_MS = 300;
const MAX_RUNTIME_STATE_SIG_CACHE_ENTRIES = 64;

interface SqlitePragmaDbLike {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}

interface RuntimeStateSigCacheEntry {
  readonly at: number;
  readonly stateSig: string;
  readonly sentinelsNamesKey: string;
  readonly sig: string;
}

const dataDirByDbCache = new WeakMap<object, string | null>();
const runtimeStateSigCache = new Map<string, RuntimeStateSigCacheEntry>();

/**
 * Infers the `<dataDir>` for an on-disk SQLite handle via `PRAGMA database_list` (cached per
 * `DatabaseSync` instance). Returns `null` for `:memory:` or non-file handles so isolated
 * in-memory unit tests never read ambient host state.
 */
export function resolveDataDirFromSqliteDb(db: SqlitePragmaDbLike): string | null {
  if (db && typeof db === 'object' && dataDirByDbCache.has(db)) {
    return dataDirByDbCache.get(db) ?? null;
  }
  let resolved: string | null = null;
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
    const main = rows.find((r) => r?.name === 'main');
    const rawFile = typeof main?.file === 'string' ? main.file.trim() : '';
    if (rawFile && rawFile !== ':memory:' && !rawFile.startsWith('file::memory:')) {
      if (rawFile.startsWith('file:')) {
        try {
          const parsedUrl = new URL(rawFile.split('?')[0]!);
          if (parsedUrl.pathname) {
            resolved = path.dirname(path.resolve(decodeURIComponent(parsedUrl.pathname)));
          }
        } catch {
          resolved = null;
        }
      } else {
        resolved = path.dirname(path.resolve(rawFile));
      }
    }
  } catch {
    resolved = null;
  }
  if (db && typeof db === 'object') {
    dataDirByDbCache.set(db, resolved);
  }
  return resolved;
}

export function resolveStateAndLocksPaths(opts: {
  dataDir?: string | null;
  runtimeStatePath?: string | null;
}): { statePath: string; locksDir: string } | null {
  const explicitState = typeof opts.runtimeStatePath === 'string' ? opts.runtimeStatePath.trim() : '';
  if (explicitState) {
    const resolvedState = path.resolve(explicitState);
    const dir = typeof opts.dataDir === 'string' && opts.dataDir.trim()
      ? path.resolve(opts.dataDir.trim())
      : path.dirname(resolvedState);
    return { statePath: resolvedState, locksDir: path.join(dir, RUNTIME_LOCKS_DIR_NAME) };
  }
  const dir = typeof opts.dataDir === 'string' ? opts.dataDir.trim() : '';
  if (!dir) return null;
  const resolvedDir = path.resolve(dir);
  return {
    statePath: path.join(resolvedDir, RUNTIME_STATE_FILE_NAME),
    locksDir: path.join(resolvedDir, RUNTIME_LOCKS_DIR_NAME),
  };
}

export function listHaltSentinelNames(locksDir: string): string[] {
  try {
    return fs
      .readdirSync(locksDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.startsWith(RUNTIME_HALT_SENTINEL_PREFIX) && d.name.endsWith('.json'))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

export async function listHaltSentinelNamesAsync(locksDir: string): Promise<string[]> {
  try {
    const entries = await fsp.readdir(locksDir, { withFileTypes: true });
    return entries
      .filter((d) => d.isFile() && d.name.startsWith(RUNTIME_HALT_SENTINEL_PREFIX) && d.name.endsWith('.json'))
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * Actively invalidates the in-process `getRuntimeStateFileSignature` short-TTL cache
 * (for a specific `<dataDir>` / `runtimeStatePath`, or globally when omitted).
 */
export function invalidateRuntimeStateFileSignatureCache(opts?: {
  dataDir?: string | null;
  runtimeStatePath?: string | null;
}): void {
  if (!opts) {
    runtimeStateSigCache.clear();
    return;
  }
  const paths = resolveStateAndLocksPaths(opts);
  if (!paths) {
    runtimeStateSigCache.clear();
    return;
  }
  runtimeStateSigCache.delete(`${paths.statePath}|${paths.locksDir}`);
}

export function invalidateSigCacheIfChanged(
  paths: { statePath: string; locksDir: string },
  stateFileSig: string | null,
  sentinelNames: readonly string[],
): void {
  const sigCacheKey = `${paths.statePath}|${paths.locksDir}`;
  const cachedSig = runtimeStateSigCache.get(sigCacheKey);
  if (
    cachedSig &&
    (cachedSig.stateSig !== (stateFileSig ?? '0') ||
      cachedSig.sentinelsNamesKey !== [...sentinelNames].sort().join(','))
  ) {
    runtimeStateSigCache.delete(sigCacheKey);
  }
}

/**
 * Cheap stat-only signature covering `runtime-state.json` and `locks/runtime-halted-*.json`
 * sentinel files ONLY (immune to ephemeral lockfile churn like `runtime-state.lock` or
 * `slot-cred-*.lock` that mutate `locks/` directory mtime).
 *
 * Uses a bounded in-process short-TTL cache (default 300ms) so hot `ResponseCache` hits on
 * `/api/bootstrap` and `/api/sync` avoid per-request `readdirSync`/`statSync` syscalls, while
 * actively invalidating on runtime-state writes.
 */
export function getRuntimeStateFileSignature(opts: {
  dataDir?: string | null;
  runtimeStatePath?: string | null;
  nowMs?: number;
  ttlMs?: number;
  invalidate?: boolean;
}): string {
  if (opts.invalidate) {
    invalidateRuntimeStateFileSignatureCache(opts);
    if (!opts.dataDir && !opts.runtimeStatePath) return 'none';
  }
  const paths = resolveStateAndLocksPaths(opts);
  if (!paths) return 'none';
  const cacheKey = `${paths.statePath}|${paths.locksDir}`;
  const nowMs = opts.nowMs ?? Date.now();
  const ttlMs = opts.ttlMs ?? DEFAULT_RUNTIME_STATE_SIG_TTL_MS;
  if (!opts.invalidate && ttlMs > 0) {
    const cached = runtimeStateSigCache.get(cacheKey);
    if (cached && nowMs >= cached.at && nowMs - cached.at < ttlMs) {
      return cached.sig;
    }
  }
  let stateSig = '0';
  try {
    const st = fs.statSync(paths.statePath, { bigint: true });
    if (st.isFile()) stateSig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    // missing or unreadable
  }
  let sentinelsSig = '0';
  const sentinelNames = listHaltSentinelNames(paths.locksDir);
  const sentinelParts: string[] = [];
  for (const name of sentinelNames) {
    try {
      const st = fs.statSync(path.join(paths.locksDir, name), { bigint: true });
      if (st.isFile()) {
        sentinelParts.push(`${name}:${st.ino}:${st.size}:${st.mtimeNs}`);
      }
    } catch {
      // sentinel removed concurrently
    }
  }
  if (sentinelParts.length > 0) {
    sentinelParts.sort();
    sentinelsSig = sentinelParts.join(',');
  }
  const sig = stateSig === '0' && sentinelsSig === '0' ? 'none' : `${stateSig}|${sentinelsSig}`;
  const sentinelsNamesKey = [...sentinelNames].sort().join(',');
  runtimeStateSigCache.delete(cacheKey);
  if (runtimeStateSigCache.size >= MAX_RUNTIME_STATE_SIG_CACHE_ENTRIES) {
    const oldest = runtimeStateSigCache.keys().next().value;
    if (oldest !== undefined) runtimeStateSigCache.delete(oldest);
  }
  runtimeStateSigCache.set(cacheKey, { at: nowMs, stateSig, sentinelsNamesKey, sig });
  return sig;
}
