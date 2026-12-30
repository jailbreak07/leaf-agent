// SHA-256 seed-to-actor HOME credential synchronization with atomic temp-write + rename and mtime alignment.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameWithRetrySync } from '../../../../platform/src/index.ts';
import { errorMessage, extractFsErrnoCode } from '../credential-errors.ts';
import {
  SeedCredentialPreflightError,
  assertNoSymlinkEscape,
  isStrictlyInside,
  makeSeedPreflightResult,
  resolveCredentialSyncPaths,
  validateRelativeCredentialPath,
  type SeedCredentialDiagnostic,
  type SyncSlotCredentialsOptions,
  type SyncSlotCredentialsResult,
} from './paths.ts';

type ReadHashOutcome =
  | { readonly kind: 'ok'; readonly hash: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not_regular_file' }
  | { readonly kind: 'unreadable'; readonly errnoCode: string; readonly message: string };

function readCredentialFileHash(filePath: string): ReadHashOutcome {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { kind: 'not_regular_file' };
    const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    return { kind: 'ok', hash };
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
    return { kind: 'unreadable', errnoCode: code, message: errorMessage(err) };
  }
}

function sha256File(filePath: string): string | null {
  const res = readCredentialFileHash(filePath);
  return res.kind === 'ok' ? res.hash : null;
}

/**
 * Syncs caller-declared (or CLI built-in default) relative credential files from `seedHomeDir` into
 * an actor's persistent HOME whenever the seed file SHA-256 differs (atomic temp write + retry-safe rename).
 * Never silently swallows `EACCES`/`EPERM`/`EIO` permission errors on seed credentials: records structured
 * diagnostics and throws `SeedCredentialPreflightError`.
 * Defaults to a no-op when `credentialSyncPaths`, `LEAF_CREDENTIAL_SYNC_PATHS`, and `agentType` are all unset/empty.
 */
export function syncSlotCredentialsToActorHome(
  seedHomeDir: string,
  actorHomeDir: string,
  optsOrPaths?: readonly string[] | SyncSlotCredentialsOptions,
): SyncSlotCredentialsResult {
  const opts: SyncSlotCredentialsOptions = Array.isArray(optsOrPaths)
    ? { credentialSyncPaths: optsOrPaths }
    : (optsOrPaths as SyncSlotCredentialsOptions | undefined) ?? {};
  const rawPaths = resolveCredentialSyncPaths(opts.credentialSyncPaths, opts.env, opts.agentType);
  if (rawPaths.length === 0) {
    return {
      updatedFiles: [],
      combinedHash: null,
    };
  }

  const validatedPaths = rawPaths.map((raw) => ({ raw, rel: validateRelativeCredentialPath(raw) }));
  const resolvedSeed = path.resolve(seedHomeDir);
  const resolvedActor = path.resolve(actorHomeDir);
  let seedRoot = resolvedSeed;
  try {
    if (fs.existsSync(resolvedSeed)) {
      seedRoot = fs.realpathSync(resolvedSeed);
    } else if (opts.requirePresent) {
      throw new SeedCredentialPreflightError(makeSeedPreflightResult({
        ok: false,
        code: 'seed_home_missing',
        seedHomeDir: resolvedSeed,
        agentType: opts.agentType,
        checkedPaths: rawPaths,
        missingPaths: [...rawPaths],
        errorCodes: ['ENOENT'],
        diagnostics: [{ relPath: '.', status: 'missing', errnoCode: 'ENOENT' }],
        summary: `Host seedHomeDir missing (ENOENT): ${resolvedSeed}`,
      }));
    }
  } catch (err) {
    if (err instanceof SeedCredentialPreflightError) throw err;
    const code = extractFsErrnoCode(err);
    const msg = errorMessage(err);
    throw new SeedCredentialPreflightError(makeSeedPreflightResult({
      ok: false,
      code: 'seed_home_unreadable',
      seedHomeDir: resolvedSeed,
      agentType: opts.agentType,
      checkedPaths: rawPaths,
      unreadablePaths: [...rawPaths],
      errorCodes: [code],
      diagnostics: [{ relPath: '.', status: 'unreadable', errnoCode: code, message: msg }],
      summary: `Host seedHomeDir unreadable (${code}): ${resolvedSeed} (${msg})`,
    }));
  }
  const actorRoot = fs.existsSync(resolvedActor) ? fs.realpathSync(resolvedActor) : resolvedActor;

  const updatedFiles: string[] = [];
  const presentFiles: string[] = [];
  const missingFiles: string[] = [];
  const unreadableFiles: Array<{ relPath: string; errnoCode: string; message: string }> = [];
  const diagnostics: SeedCredentialDiagnostic[] = [];
  const combined = crypto.createHash('sha256');
  let foundAny = false;

  for (const { raw, rel } of validatedPaths) {
    const relPosix = rel.replaceAll('\\', '/');
    const src = path.resolve(seedRoot, rel);
    try {
      assertNoSymlinkEscape(seedRoot, src, raw, 'seedHomeDir');
    } catch (err) {
      const code = extractFsErrnoCode(err);
      if (code === 'EACCES' || code === 'EPERM' || code === 'EIO') {
        const msg = errorMessage(err);
        unreadableFiles.push({ relPath: relPosix, errnoCode: code, message: msg });
        diagnostics.push({ relPath: relPosix, status: 'unreadable', errnoCode: code, message: msg });
        continue;
      }
      throw err;
    }

    const srcOutcome = readCredentialFileHash(src);
    if (srcOutcome.kind === 'missing') {
      missingFiles.push(relPosix);
      diagnostics.push({ relPath: relPosix, status: 'missing', errnoCode: 'ENOENT' });
      continue;
    }
    if (srcOutcome.kind === 'not_regular_file') {
      missingFiles.push(relPosix);
      diagnostics.push({ relPath: relPosix, status: 'not_regular_file', errnoCode: 'EISDIR' });
      continue;
    }
    if (srcOutcome.kind === 'unreadable') {
      unreadableFiles.push({ relPath: relPosix, errnoCode: srcOutcome.errnoCode, message: srcOutcome.message });
      diagnostics.push({
        relPath: relPosix,
        status: 'unreadable',
        errnoCode: srcOutcome.errnoCode,
        message: srcOutcome.message,
      });
      continue;
    }

    const srcHash = srcOutcome.hash;
    if (!isStrictlyInside(seedRoot, fs.realpathSync(src))) {
      throw new Error(`Invalid credentialSyncPath "${raw}": symlink escapes seedHomeDir`);
    }

    foundAny = true;
    presentFiles.push(relPosix);
    diagnostics.push({ relPath: relPosix, status: 'ok' });
    combined.update(rel);
    combined.update(srcHash);

    const dst = path.resolve(actorRoot, rel);
    assertNoSymlinkEscape(actorRoot, dst, raw, 'actorHomeDir');

    const dstHash = sha256File(dst);
    if (dstHash === srcHash) {
      // Even when content hashes already match (e.g. after `prepareSeededHome` copied
      // the file without preserving mtime), align dst mtime to src so unmodified actor copies
      // never carry a newer wall-clock mtime that could defeat writeback freshness checks.
      try {
        const srcStat = fs.statSync(src);
        const dstStat = fs.statSync(dst);
        if (dstStat.mtimeMs !== srcStat.mtimeMs) {
          fs.utimesSync(dst, srcStat.atime, srcStat.mtime);
        }
      } catch {
        // Best-effort mtime alignment
      }
      continue;
    }

    fs.mkdirSync(path.dirname(dst), { recursive: true });
    assertNoSymlinkEscape(actorRoot, dst, raw, 'actorHomeDir');

    const tmp = `${dst}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.copyFileSync(src, tmp);
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // Best-effort permission tightening
    }
    renameWithRetrySync(tmp, dst);
    try {
      const srcStat = fs.statSync(src);
      fs.utimesSync(dst, srcStat.atime, srcStat.mtime);
    } catch {
      // Best-effort mtime preservation so unmodified actor copies match seed mtime
    }
    updatedFiles.push(rel);
  }

  if (unreadableFiles.length > 0) {
    const errorCodes = [...new Set(unreadableFiles.map((f) => f.errnoCode))].sort();
    throw new SeedCredentialPreflightError({
      ok: false,
      code: 'seed_credential_unreadable',
      seedHomeDir: resolvedSeed,
      ...(opts.agentType ? { agentType: opts.agentType } : {}),
      checkedPaths: rawPaths,
      presentPaths: presentFiles,
      missingPaths: missingFiles,
      unreadablePaths: unreadableFiles.map((f) => f.relPath),
      errorCodes,
      diagnostics,
      summary: `Host seed credential unreadable (${errorCodes.join(', ')}) in "${resolvedSeed}": ${unreadableFiles.map((f) => f.relPath).join(', ')}`,
    });
  }

  if (opts.requirePresent && !foundAny) {
    throw new SeedCredentialPreflightError({
      ok: false,
      code: 'seed_credential_missing',
      seedHomeDir: resolvedSeed,
      ...(opts.agentType ? { agentType: opts.agentType } : {}),
      checkedPaths: rawPaths,
      presentPaths: [],
      missingPaths: missingFiles,
      unreadablePaths: [],
      errorCodes: ['ENOENT'],
      diagnostics,
      summary: `Required seed credential file missing (ENOENT) in "${resolvedSeed}": expected one of [${rawPaths.join(', ')}]`,
    });
  }

  return {
    updatedFiles,
    combinedHash: foundAny ? combined.digest('hex').slice(0, 16) : null,
    presentFiles,
    missingFiles,
    unreadableFiles,
    diagnostics,
  };
}
