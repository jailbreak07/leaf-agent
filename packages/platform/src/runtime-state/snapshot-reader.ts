// Passive, zero-write sync and async filesystem readers for Runner's persisted
// `<dataDir>/runtime-state.json` and `<dataDir>/locks/runtime-halted-*.json` sentinels.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  invalidateSigCacheIfChanged,
  listHaltSentinelNames,
  listHaltSentinelNamesAsync,
  resolveStateAndLocksPaths,
} from './signature.ts';
import {
  applyHaltSentinelEntry,
  applyParsedRuntimeStateText,
  createAccumulator,
  createEmptySnapshot,
  finalizeRuntimeStateSnapshot,
  type ReadOnlyRuntimeStateSnapshot,
} from './snapshot-parser.ts';

export const DEFAULT_MAX_RUNTIME_COOLDOWN_HORIZON_MS = 4 * 60 * 60_000;
export const DEFAULT_MAX_RUNTIME_AUTH_HORIZON_MS = 24 * 60 * 60_000;

export interface ReadRuntimeStateOptions {
  readonly dataDir?: string | null;
  readonly runtimeStatePath?: string | null;
  readonly nowMs?: number;
  readonly maxCooldownHorizonMs?: number;
  readonly maxAuthHorizonMs?: number;
}

/**
 * Passive, zero-write read of Runner's persisted `<dataDir>/runtime-state.json` and
 * `<dataDir>/locks/runtime-halted-*.json` sentinels. Never mutates disk or acquires locks.
 */
export function readRuntimeStateSnapshotSync(
  opts: ReadRuntimeStateOptions,
): ReadOnlyRuntimeStateSnapshot {
  const paths = resolveStateAndLocksPaths(opts);
  if (!paths) return createEmptySnapshot();

  const nowMs = opts.nowMs ?? Date.now();
  const maxCooldownUntil = Math.trunc(nowMs + (opts.maxCooldownHorizonMs ?? DEFAULT_MAX_RUNTIME_COOLDOWN_HORIZON_MS));
  const maxAuthUntil = Math.trunc(nowMs + (opts.maxAuthHorizonMs ?? DEFAULT_MAX_RUNTIME_AUTH_HORIZON_MS));

  let stateFileSig: string | null = null;
  const acc = createAccumulator();

  // 1. Read runtime-state.json (fail-safe on missing / non-file / corrupt JSON)
  try {
    const st = fs.statSync(paths.statePath, { bigint: true });
    if (st.isFile()) {
      stateFileSig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      const rawText = fs.readFileSync(paths.statePath, 'utf8');
      applyParsedRuntimeStateText(acc, rawText, maxCooldownUntil, maxAuthUntil);
    }
  } catch {
    // Missing, unreadable, or corrupt runtime-state.json -> fail-safe
  }

  // 2. Read immutable 403 fatal halt sentinels (`locks/runtime-halted-*.json`)
  const sentinelNames = listHaltSentinelNames(paths.locksDir);
  invalidateSigCacheIfChanged(paths, stateFileSig, sentinelNames);
  for (const sentinelName of sentinelNames) {
    let rawText: string | null = null;
    try {
      rawText = fs.readFileSync(path.join(paths.locksDir, sentinelName), 'utf8');
    } catch {
      rawText = null;
    }
    applyHaltSentinelEntry(acc, sentinelName, rawText, nowMs);
  }

  // 3. Group into deterministic pools sorted by pool name and runtime ID
  return finalizeRuntimeStateSnapshot(acc, stateFileSig);
}

/**
 * Async passive, zero-write read of Runner's persisted `<dataDir>/runtime-state.json` and
 * `<dataDir>/locks/runtime-halted-*.json` sentinels for non-blocking HTTP/RPC hot paths.
 */
export async function readRuntimeStateSnapshot(
  opts: ReadRuntimeStateOptions,
): Promise<ReadOnlyRuntimeStateSnapshot> {
  const paths = resolveStateAndLocksPaths(opts);
  if (!paths) return createEmptySnapshot();

  const nowMs = opts.nowMs ?? Date.now();
  const maxCooldownUntil = Math.trunc(nowMs + (opts.maxCooldownHorizonMs ?? DEFAULT_MAX_RUNTIME_COOLDOWN_HORIZON_MS));
  const maxAuthUntil = Math.trunc(nowMs + (opts.maxAuthHorizonMs ?? DEFAULT_MAX_RUNTIME_AUTH_HORIZON_MS));

  let stateFileSig: string | null = null;
  const acc = createAccumulator();

  // 1 & 2. Read runtime-state.json and list halt sentinels concurrently without blocking the event loop
  const [stateResult, sentinelNames] = await Promise.all([
    (async (): Promise<{ sig: string | null; rawText: string | null }> => {
      try {
        const st = await fsp.stat(paths.statePath, { bigint: true });
        if (!st.isFile()) return { sig: null, rawText: null };
        const sig = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
        const rawText = await fsp.readFile(paths.statePath, 'utf8');
        return { sig, rawText };
      } catch {
        return { sig: null, rawText: null };
      }
    })(),
    listHaltSentinelNamesAsync(paths.locksDir),
  ]);

  stateFileSig = stateResult.sig;
  if (stateResult.rawText !== null) {
    try {
      applyParsedRuntimeStateText(acc, stateResult.rawText, maxCooldownUntil, maxAuthUntil);
    } catch {
      // Missing, unreadable, or corrupt runtime-state.json -> fail-safe
    }
  }

  invalidateSigCacheIfChanged(paths, stateFileSig, sentinelNames);
  if (sentinelNames.length > 0) {
    const sentinelTexts = await Promise.all(
      sentinelNames.map(async (sentinelName) => {
        try {
          return await fsp.readFile(path.join(paths.locksDir, sentinelName), 'utf8');
        } catch {
          return null;
        }
      }),
    );
    for (let i = 0; i < sentinelNames.length; i += 1) {
      applyHaltSentinelEntry(acc, sentinelNames[i]!, sentinelTexts[i] ?? null, nowMs);
    }
  }

  // 3. Group into deterministic pools sorted by pool name and runtime ID
  return finalizeRuntimeStateSnapshot(acc, stateFileSig);
}
