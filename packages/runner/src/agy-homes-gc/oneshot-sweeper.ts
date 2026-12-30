// Sweeper for crash-orphaned runner-side ephemeral one-shot homes (`leaf-oneshot-*`).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  isOwnedProcessAlive,
  isStrictlyInsideRoot,
  resolveEphemeralHomeRoot,
} from '../../../harness/src/index.ts';
import { rmWithRetry } from '../../../platform/src/index.ts';
import { getDirNewestMtimeMs } from '../agy-homes-gc-artifacts.ts';
import { getErrnoCode } from '../runner-primitives.ts';

export const DEFAULT_ONESHOT_EPHEMERAL_MIN_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours
export const ONESHOT_EPHEMERAL_OWNER_FILE = '.leaf-oneshot-owner.json';

const ONESHOT_EPHEMERAL_PREFIX = 'leaf-oneshot-';
const ONESHOT_DIR_PID_RE = /^leaf-oneshot-p(\d+)-/;

export interface SweepStaleRunnerOneShotHomesOptions {
  readonly roots?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly minAgeMs?: number;
  readonly nowMs?: number;
  readonly dryRun?: boolean;
}

export interface SweepStaleRunnerOneShotHomesReport {
  readonly scanned: number;
  readonly removed: number;
  readonly skippedAlive: number;
  readonly skippedRecent: number;
  readonly errors: number;
  readonly reclaimedPaths: readonly string[];
}

/**
 * Reclaims crash-orphaned runner-side ephemeral one-shot homes (`leaf-oneshot-*` under
 * `/dev/shm/leaf-ephemeral-homes-<uid>` or `LEAF_EPHEMERAL_HOME_ROOT`) that are older than
 * `minAgeMs` (default 2h) AND whose owning runner PID is dead (checked via
 * `.leaf-oneshot-owner.json` metadata or `-p<pid>-` embedded in the directory name).
 */
export async function sweepStaleRunnerOneShotHomes(
  opts: SweepStaleRunnerOneShotHomesOptions = {},
): Promise<SweepStaleRunnerOneShotHomesReport> {
  const minAgeMs = Math.max(0, opts.minAgeMs ?? DEFAULT_ONESHOT_EPHEMERAL_MIN_AGE_MS);
  const nowMs = opts.nowMs ?? Date.now();
  const dryRun = Boolean(opts.dryRun);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const effectiveEnv = opts.env ?? process.env;
  const roots = [
    ...new Set(
      (
        opts.roots ?? [
          resolveEphemeralHomeRoot(effectiveEnv),
          resolveEphemeralHomeRoot(effectiveEnv, { avoidDevShm: true }),
        ]
      ).map((r) => path.resolve(r)),
    ),
  ];

  let scanned = 0;
  let removed = 0;
  let skippedAlive = 0;
  let skippedRecent = 0;
  let errors = 0;
  const reclaimedPaths: string[] = [];

  for (const root of roots) {
    let realRoot: string;
    let entries: fs.Dirent[];
    try {
      const rootStat = await fsp.lstat(root);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      if (myUid !== null && rootStat.uid !== myUid) continue;
      realRoot = await fsp.realpath(root);
      entries = await fsp.readdir(realRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.name.startsWith(ONESHOT_EPHEMERAL_PREFIX) || entry.isSymbolicLink() || !entry.isDirectory()) {
        continue;
      }
      const fullPath = path.join(realRoot, entry.name);
      let realPath: string;
      try {
        const st = await fsp.lstat(fullPath);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (myUid !== null && st.uid !== myUid) continue;
        realPath = await fsp.realpath(fullPath);
        if (!isStrictlyInsideRoot(realPath, realRoot, 1)) continue;
      } catch {
        continue;
      }

      scanned += 1;
      let ownerPid: number | null = null;
      let metadataFailedClosed = false;
      const ownerMetaPath = path.join(realPath, ONESHOT_EPHEMERAL_OWNER_FILE);
      try {
        const mst = await fsp.lstat(ownerMetaPath);
        if (mst.isSymbolicLink() || !mst.isFile() || (myUid !== null && mst.uid !== myUid)) {
          metadataFailedClosed = true;
        } else {
          const parsed = JSON.parse(await fsp.readFile(ownerMetaPath, 'utf8')) as { pid?: unknown };
          if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
            ownerPid = parsed.pid;
          } else {
            metadataFailedClosed = true;
          }
        }
      } catch (err) {
        const code = getErrnoCode(err);
        if (code !== 'ENOENT') {
          metadataFailedClosed = true;
        } else {
          const dirMatch = ONESHOT_DIR_PID_RE.exec(entry.name);
          if (dirMatch) {
            const parsedPid = Number.parseInt(dirMatch[1]!, 10);
            if (Number.isInteger(parsedPid) && parsedPid > 0) ownerPid = parsedPid;
          }
        }
      }

      if (metadataFailedClosed || (ownerPid !== null && isOwnedProcessAlive(ownerPid))) {
        skippedAlive += 1;
        continue;
      }

      const newestMtimeMs = getDirNewestMtimeMs(realPath);
      if (nowMs - newestMtimeMs < minAgeMs) {
        skippedRecent += 1;
        continue;
      }

      if (dryRun) {
        removed += 1;
        reclaimedPaths.push(realPath);
        continue;
      }

      try {
        await rmWithRetry(realPath, { recursive: true, force: true });
        removed += 1;
        reclaimedPaths.push(realPath);
      } catch {
        errors += 1;
      }
    }
  }

  return { scanned, removed, skippedAlive, skippedRecent, errors, reclaimedPaths };
}
