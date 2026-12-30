// Pre-launch host-side preflight for a slot's `seedHomeDir` and required/default credential files.
// Distinguishes host permission/filesystem configuration faults from upstream account auth expiry.

import fs from 'node:fs';
import path from 'node:path';
import { errorMessage, extractFsErrnoCode } from '../credential-errors.ts';
import {
  isStrictlyInside,
  makeSeedPreflightResult,
  resolveCredentialSyncPaths,
  validateRelativeCredentialPath,
  type PreflightSeedCredentialsFsOps,
  type PreflightSeedCredentialsOptions,
  type SeedCredentialDiagnostic,
  type SeedCredentialPreflightResult,
} from './paths.ts';

const DEFAULT_PREFLIGHT_FS_OPS: PreflightSeedCredentialsFsOps = {
  realpathSync: fs.realpathSync,
  lstatSync: fs.lstatSync,
  statSync: fs.statSync,
  accessSync: fs.accessSync,
};

/**
 * Pre-launch host-side preflight for a slot's `seedHomeDir` and required/default credential files.
 * Distinguishes host permission/filesystem configuration faults (`EACCES`/`EPERM`/`EIO` or missing
 * seed credential files) from upstream account auth expiry so runners never silently launch an
 * empty HOME or trigger false 4-hour `auth_required` account quarantines.
 */
export function preflightSeedCredentials(opts: PreflightSeedCredentialsOptions): SeedCredentialPreflightResult {
  const fsOps = opts.fsOps ?? DEFAULT_PREFLIGHT_FS_OPS;
  const resolvedSeed = path.resolve(opts.seedHomeDir);
  const rawPaths = resolveCredentialSyncPaths(opts.credentialSyncPaths, opts.env ?? process.env, opts.agentType);
  const requireAtLeastOnePresent = opts.requireAtLeastOnePresent ?? rawPaths.length > 0;

  let seedRoot = resolvedSeed;
  try {
    const seedStat = fsOps.statSync(resolvedSeed);
    if (!seedStat.isDirectory()) {
      const summary = `Seed home "${resolvedSeed}" is not a directory`;
      return makeSeedPreflightResult({
        ok: false,
        code: 'seed_home_missing',
        seedHomeDir: resolvedSeed,
        agentType: opts.agentType,
        checkedPaths: rawPaths,
        missingPaths: [...rawPaths],
        errorCodes: ['ENOTDIR'],
        diagnostics: [{ relPath: '.', status: 'not_regular_file', errnoCode: 'ENOTDIR', message: summary }],
        summary,
      });
    }
    fsOps.accessSync(resolvedSeed, fs.constants.R_OK | fs.constants.X_OK);
    seedRoot = fsOps.realpathSync(resolvedSeed);
  } catch (err) {
    const code = extractFsErrnoCode(err);
    const msg = errorMessage(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      if (!requireAtLeastOnePresent) {
        return makeSeedPreflightResult({
          ok: true,
          seedHomeDir: resolvedSeed,
          agentType: opts.agentType,
          checkedPaths: rawPaths,
          missingPaths: [...rawPaths],
          summary: `Seed home "${resolvedSeed}" not present (no required credential paths enforced)`,
        });
      }
      return makeSeedPreflightResult({
        ok: false,
        code: 'seed_home_missing',
        seedHomeDir: resolvedSeed,
        agentType: opts.agentType,
        checkedPaths: rawPaths,
        missingPaths: [...rawPaths],
        errorCodes: [code],
        diagnostics: [{ relPath: '.', status: 'missing', errnoCode: code, message: msg }],
        summary: `Host seedHomeDir missing (${code}): ${resolvedSeed}`,
      });
    }
    return makeSeedPreflightResult({
      ok: false,
      code: 'seed_home_unreadable',
      seedHomeDir: resolvedSeed,
      agentType: opts.agentType,
      checkedPaths: rawPaths,
      unreadablePaths: rawPaths.length > 0 ? [...rawPaths] : ['.'],
      errorCodes: [code],
      diagnostics: [{ relPath: '.', status: 'unreadable', errnoCode: code, message: msg }],
      summary: `Host seedHomeDir unreadable (${code}): ${resolvedSeed} (${msg})`,
    });
  }

  if (rawPaths.length === 0) {
    return makeSeedPreflightResult({
      ok: true,
      seedHomeDir: resolvedSeed,
      agentType: opts.agentType,
      checkedPaths: [],
      summary: `Seed home "${resolvedSeed}" readable (no credentialSyncPaths configured)`,
    });
  }

  const presentPaths: string[] = [];
  const missingPaths: string[] = [];
  const unreadablePaths: string[] = [];
  const errorCodeSet = new Set<string>();
  const diagnostics: SeedCredentialDiagnostic[] = [];
  let hasInvalidPath = false;

  for (const raw of rawPaths) {
    let rel: string;
    try {
      rel = validateRelativeCredentialPath(raw);
    } catch (err) {
      hasInvalidPath = true;
      errorCodeSet.add('INVALID_PATH');
      diagnostics.push({
        relPath: raw,
        status: 'invalid_path',
        errnoCode: 'INVALID_PATH',
        message: errorMessage(err),
      });
      continue;
    }

    const relPosix = rel.replaceAll('\\', '/');
    const target = path.resolve(seedRoot, rel);
    if (!isStrictlyInside(seedRoot, target)) {
      hasInvalidPath = true;
      errorCodeSet.add('INVALID_PATH');
      diagnostics.push({
        relPath: relPosix,
        status: 'invalid_path',
        errnoCode: 'INVALID_PATH',
        message: `Path "${raw}" escapes seedHomeDir`,
      });
      continue;
    }

    const relParts = path.relative(seedRoot, target).split(path.sep).filter(Boolean);
    let current = seedRoot;
    let missing = false;
    let unreadableErr: { code: string; message: string } | null = null;
    let invalidErr: string | null = null;

    for (const part of relParts) {
      current = path.join(current, part);
      let lst: fs.Stats;
      try {
        lst = fsOps.lstatSync(current);
      } catch (err) {
        const code = extractFsErrnoCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          missing = true;
        } else {
          unreadableErr = { code, message: errorMessage(err) };
        }
        break;
      }
      if (lst.isSymbolicLink()) {
        let resolvedTarget: string;
        try {
          resolvedTarget = fsOps.realpathSync(current);
        } catch (err) {
          const code = extractFsErrnoCode(err);
          if (code === 'ENOENT') {
            missing = true;
          } else if (code === 'EACCES' || code === 'EPERM' || code === 'EIO') {
            unreadableErr = { code, message: errorMessage(err) };
          } else {
            invalidErr = `Symlink "${raw}" cannot be resolved (${code})`;
          }
          break;
        }
        if (!isStrictlyInside(seedRoot, resolvedTarget)) {
          invalidErr = `Symlink "${raw}" escapes seedHomeDir`;
          break;
        }
      }
    }

    if (invalidErr) {
      hasInvalidPath = true;
      errorCodeSet.add('INVALID_PATH');
      diagnostics.push({ relPath: relPosix, status: 'invalid_path', errnoCode: 'INVALID_PATH', message: invalidErr });
      continue;
    }
    if (unreadableErr) {
      unreadablePaths.push(relPosix);
      errorCodeSet.add(unreadableErr.code);
      diagnostics.push({
        relPath: relPosix,
        status: 'unreadable',
        errnoCode: unreadableErr.code,
        message: unreadableErr.message,
      });
      continue;
    }
    if (missing) {
      missingPaths.push(relPosix);
      errorCodeSet.add('ENOENT');
      diagnostics.push({ relPath: relPosix, status: 'missing', errnoCode: 'ENOENT' });
      continue;
    }

    try {
      const st = fsOps.statSync(target);
      if (!st.isFile()) {
        missingPaths.push(relPosix);
        errorCodeSet.add('EISDIR');
        diagnostics.push({
          relPath: relPosix,
          status: 'not_regular_file',
          errnoCode: 'EISDIR',
          message: `Credential path "${relPosix}" is not a regular file`,
        });
        continue;
      }
      fsOps.accessSync(target, fs.constants.R_OK);
      presentPaths.push(relPosix);
      diagnostics.push({ relPath: relPosix, status: 'ok' });
    } catch (err) {
      const code = extractFsErrnoCode(err);
      if (code === 'ENOENT') {
        missingPaths.push(relPosix);
        errorCodeSet.add('ENOENT');
        diagnostics.push({ relPath: relPosix, status: 'missing', errnoCode: 'ENOENT' });
      } else {
        unreadablePaths.push(relPosix);
        errorCodeSet.add(code);
        diagnostics.push({
          relPath: relPosix,
          status: 'unreadable',
          errnoCode: code,
          message: errorMessage(err),
        });
      }
    }
  }

  const errorCodes = [...errorCodeSet].sort();
  if (unreadablePaths.length > 0) {
    const summary = `Host seed credential unreadable (${errorCodes.join(', ')}) in "${resolvedSeed}": ${unreadablePaths.join(', ')}`;
    return {
      ok: false,
      code: 'seed_credential_unreadable',
      seedHomeDir: resolvedSeed,
      ...(opts.agentType ? { agentType: opts.agentType } : {}),
      checkedPaths: rawPaths,
      presentPaths,
      missingPaths,
      unreadablePaths,
      errorCodes,
      diagnostics,
      summary,
    };
  }
  if (hasInvalidPath) {
    const firstInvalid = diagnostics.find((d) => d.status === 'invalid_path')?.message;
    const summary = firstInvalid
      ? `Invalid seed credentialSyncPath configuration for "${resolvedSeed}": ${firstInvalid}`
      : `Invalid seed credentialSyncPath configuration for "${resolvedSeed}"`;
    return {
      ok: false,
      code: 'seed_credential_invalid_path',
      seedHomeDir: resolvedSeed,
      ...(opts.agentType ? { agentType: opts.agentType } : {}),
      checkedPaths: rawPaths,
      presentPaths,
      missingPaths,
      unreadablePaths,
      errorCodes,
      diagnostics,
      summary,
    };
  }
  if (requireAtLeastOnePresent && presentPaths.length === 0) {
    const summary = `Required seed credential file missing (ENOENT) in "${resolvedSeed}": expected one of [${rawPaths.join(', ')}]`;
    return {
      ok: false,
      code: 'seed_credential_missing',
      seedHomeDir: resolvedSeed,
      ...(opts.agentType ? { agentType: opts.agentType } : {}),
      checkedPaths: rawPaths,
      presentPaths,
      missingPaths,
      unreadablePaths,
      errorCodes: errorCodes.length > 0 ? errorCodes : ['ENOENT'],
      diagnostics,
      summary,
    };
  }

  return {
    ok: true,
    seedHomeDir: resolvedSeed,
    ...(opts.agentType ? { agentType: opts.agentType } : {}),
    checkedPaths: rawPaths,
    presentPaths,
    missingPaths,
    unreadablePaths,
    errorCodes: [],
    diagnostics,
    summary: `Seed credentials preflight passed for "${resolvedSeed}" (${presentPaths.length}/${rawPaths.length} present)`,
  };
}
