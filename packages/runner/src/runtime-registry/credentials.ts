import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isContainedRelativePath } from '../../../platform/src/index.ts';
import { resolveCredentialSyncPaths } from '../credential-lock.ts';
import { extractFsErrnoCode } from '../runner-primitives.ts';
import type { CredentialObservation, RuntimeProfile } from '../runtime-registry-policies.ts';

export interface CredentialProbeFsOps {
  readonly realpathSync: typeof fs.realpathSync;
  readonly lstatSync: typeof fs.lstatSync;
  readonly statSync: typeof fs.statSync;
  readonly accessSync: typeof fs.accessSync;
  readonly readFileSync?: typeof fs.readFileSync;
}

const DEFAULT_CREDENTIAL_PROBE_FS: CredentialProbeFsOps = {
  realpathSync: fs.realpathSync,
  lstatSync: fs.lstatSync,
  statSync: fs.statSync,
  accessSync: fs.accessSync,
  readFileSync: fs.readFileSync,
};

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && rel !== '.' && isContainedRelativePath(rel);
}

function normalizeSafeRelativeCredentialPath(rawRel: string): string | null {
  const trimmed = rawRel.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..')) return null;
  const normalized = path.posix.normalize(trimmed.replaceAll('\\', '/'));
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  return normalized;
}

function buildCredentialObservationSignature(entries: readonly string[]): string {
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex');
}

/**
 * Passive local filesystem observation for explicitly configured `credentialSyncPaths`
 * inside a runtime's `seedHomeDir` (from `profile.credentialSyncPaths` or `LEAF_CREDENTIAL_SYNC_PATHS`).
 * - Returns `{ kind: 'unconfigured' }` when no valid explicit `credentialSyncPaths` are configured.
 * - Rejects absolute paths, `..` traversal, and symlink escapes outside `seedHomeDir`.
 * - Explicitly distinguishes `{ kind: 'absent' }` (`ENOENT`) from `{ kind: 'unreadable' }` (`EACCES`/`EIO`/etc.).
 * - Tracks per-file mtimes and a deterministic non-sensitive signature so updates to ANY file in a
 *   multi-file seed dir are detected even when another file has a strictly newer mtime.
 * - Zero background polling, zero network calls, zero CLI execution.
 */
export function probeSeedCredentialObservation(
  profile: RuntimeProfile,
  env?: NodeJS.ProcessEnv,
  fsOps: CredentialProbeFsOps = DEFAULT_CREDENTIAL_PROBE_FS,
): CredentialObservation {
  const seedDir = profile.seedHomeDir?.trim();
  if (!seedDir) return { kind: 'unconfigured' };
  const rawPaths = resolveCredentialSyncPaths(profile.credentialSyncPaths, env, profile.agentType);
  if (rawPaths.length === 0) return { kind: 'unconfigured' };

  const uniqueRelPaths = [
    ...new Set(
      rawPaths
        .map(normalizeSafeRelativeCredentialPath)
        .filter((p): p is string => p !== null),
    ),
  ].sort();
  if (uniqueRelPaths.length === 0) return { kind: 'unconfigured' };

  const resolvedSeed = path.resolve(seedDir);
  let seedRoot = resolvedSeed;
  try {
    seedRoot = fsOps.realpathSync(resolvedSeed);
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT') {
      return { kind: 'absent', configuredCount: uniqueRelPaths.length };
    }
    const sigEntries = uniqueRelPaths.map((rel) => `${rel}:unreadable:${code}`);
    return {
      kind: 'unreadable',
      configuredCount: uniqueRelPaths.length,
      unreadablePaths: uniqueRelPaths,
      errorCodes: [code],
      signature: buildCredentialObservationSignature(sigEntries),
    };
  }

  let validPaths = 0;
  let maxMtimeMs = Number.NEGATIVE_INFINITY;
  const fileMtimesMs: Record<string, number> = {};
  const fileHashes: Record<string, string> = {};
  const unreadablePaths: string[] = [];
  const errorCodeSet = new Set<string>();
  const sigEntries: string[] = [];

  for (const relPosix of uniqueRelPaths) {
    const target = path.resolve(seedRoot, ...relPosix.split('/'));
    if (!isStrictlyInsideDir(seedRoot, target)) continue;

    const relParts = path.relative(seedRoot, target).split(path.sep).filter(Boolean);
    let current = seedRoot;
    let invalid = false;
    let absent = false;
    let unreadableCode: string | null = null;

    for (const part of relParts) {
      current = path.join(current, part);
      let lst: fs.Stats;
      try {
        lst = fsOps.lstatSync(current);
      } catch (err) {
        const code = extractFsErrnoCode(err);
        if (code === 'ENOENT') {
          absent = true;
        } else {
          unreadableCode = code;
        }
        break;
      }
      if (lst.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = fsOps.realpathSync(current);
        } catch (err) {
          const code = extractFsErrnoCode(err);
          if (code === 'EACCES' || code === 'EPERM' || code === 'EIO') {
            unreadableCode = code;
          } else {
            invalid = true;
          }
          break;
        }
        if (!isStrictlyInsideDir(seedRoot, resolved)) {
          invalid = true;
          break;
        }
      }
    }

    if (invalid) continue;
    validPaths += 1;

    if (unreadableCode !== null) {
      unreadablePaths.push(relPosix);
      errorCodeSet.add(unreadableCode);
      sigEntries.push(`${relPosix}:unreadable:${unreadableCode}`);
      continue;
    }
    if (absent) {
      sigEntries.push(`${relPosix}:absent`);
      continue;
    }

    try {
      const st = fsOps.statSync(target);
      fsOps.accessSync(target, fs.constants.R_OK);
      if (!Number.isFinite(st.mtimeMs)) {
        unreadablePaths.push(relPosix);
        errorCodeSet.add('INVALID_MTIME');
        sigEntries.push(`${relPosix}:unreadable:INVALID_MTIME`);
        continue;
      }
      let fileHash: string | undefined;
      if (typeof fsOps.readFileSync === 'function' && st.isFile()) {
        const content = fsOps.readFileSync(target);
        fileHash = crypto.createHash('sha256').update(content).digest('hex');
        fileHashes[relPosix] = fileHash;
      }
      fileMtimesMs[relPosix] = st.mtimeMs;
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      sigEntries.push(fileHash ? `${relPosix}:present:${st.mtimeMs}:${fileHash}` : `${relPosix}:present:${st.mtimeMs}`);
    } catch (err) {
      const code = extractFsErrnoCode(err);
      if (code === 'ENOENT') {
        sigEntries.push(`${relPosix}:absent`);
      } else {
        unreadablePaths.push(relPosix);
        errorCodeSet.add(code);
        sigEntries.push(`${relPosix}:unreadable:${code}`);
      }
    }
  }

  if (validPaths === 0) return { kind: 'unconfigured' };

  const signature = buildCredentialObservationSignature(sigEntries);
  const presentKeys = Object.keys(fileMtimesMs);
  const hasFileHashes = Object.keys(fileHashes).length > 0;

  if (unreadablePaths.length > 0) {
    return {
      kind: 'unreadable',
      configuredCount: validPaths,
      unreadablePaths,
      errorCodes: [...errorCodeSet].sort(),
      ...(presentKeys.length > 0 ? { fileMtimesMs } : {}),
      ...(hasFileHashes ? { fileHashes } : {}),
      signature,
    };
  }
  if (presentKeys.length === 0) {
    return { kind: 'absent', configuredCount: validPaths };
  }
  return {
    kind: 'present',
    configuredCount: validPaths,
    fileMtimesMs,
    ...(hasFileHashes ? { fileHashes } : {}),
    signature,
    maxMtimeMs,
  };
}

export function buildCombinedSeedHash(obs: CredentialObservation): string | null {
  if (obs.kind !== 'present' || !obs.fileHashes) return null;
  const keys = Object.keys(obs.fileHashes).sort();
  if (keys.length === 0) return null;
  const h = crypto.createHash('sha256');
  for (const k of keys) {
    h.update(k);
    h.update('\0');
    h.update(obs.fileHashes[k]!);
    h.update('\n');
  }
  return h.digest('hex');
}

export function hasSeedCredentialUpdated(
  baselineObs: CredentialObservation | undefined,
  baselineMtimeMs: number | null,
  quarantinedAt: number | null,
  currentObs: CredentialObservation,
  baselineSeedHash?: string | null,
): boolean {
  if (currentObs.kind !== 'present') return false;
  if (baselineObs) {
    switch (baselineObs.kind) {
      case 'present': {
        for (const [relPath, curMtime] of Object.entries(currentObs.fileMtimesMs)) {
          const prevMtime = baselineObs.fileMtimesMs[relPath];
          const prevHash = baselineObs.fileHashes?.[relPath];
          const curHash = currentObs.fileHashes?.[relPath];
          if (prevMtime !== undefined) {
            if (curMtime > prevMtime) return true;
            if (prevHash !== undefined && curHash !== undefined && curHash !== prevHash) return true;
          } else if (curMtime > 0) {
            return true;
          }
        }
        return false;
      }
      case 'absent':
        return currentObs.maxMtimeMs > 0;
      case 'unreadable': {
        const floorMs = quarantinedAt ?? 0;
        for (const [relPath, curMtime] of Object.entries(currentObs.fileMtimesMs)) {
          const prevMtime = baselineObs.fileMtimesMs?.[relPath];
          const prevHash = baselineObs.fileHashes?.[relPath];
          const curHash = currentObs.fileHashes?.[relPath];
          if (prevMtime !== undefined) {
            if (curMtime > prevMtime) return true;
            if (prevHash !== undefined && curHash !== undefined && curHash !== prevHash) return true;
          } else if (curMtime > floorMs || curMtime > 0) {
            return true;
          }
        }
        return false;
      }
      case 'unconfigured':
        return currentObs.maxMtimeMs > (quarantinedAt ?? 0);
    }
  }
  const currentCombinedHash = buildCombinedSeedHash(currentObs);
  if (baselineSeedHash && currentCombinedHash && currentCombinedHash !== baselineSeedHash) {
    return true;
  }
  if (baselineMtimeMs !== null) {
    return currentObs.maxMtimeMs > baselineMtimeMs;
  }
  return currentObs.maxMtimeMs > (quarantinedAt ?? 0);
}
