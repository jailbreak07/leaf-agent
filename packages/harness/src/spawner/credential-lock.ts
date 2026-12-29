// Cross-process credential refresh lock & SHA-256 seed credential synchronization.
// Backed by Layer-0 `packages/platform/src/file-lock.ts` and `fs-retry.ts`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGY_LOGIN_FILES } from './agy-home-policy.ts';
import { isContainedRelativePath, renameWithRetrySync, withFileLock } from '../../../platform/src/index.ts';
import { errorMessage, extractFsErrnoCode } from './credential-errors.ts';

export const DEFAULT_CLI_CREDENTIAL_SYNC_PATHS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  codex: Object.freeze(['.codex/auth.json']),
  claude: Object.freeze(['.claude/.credentials.json']),
  gemini: Object.freeze(['.gemini/google_accounts.json']),
  agy: Object.freeze(AGY_LOGIN_FILES.map((name) => `.gemini/antigravity-cli/${name}`)),
  opencode: Object.freeze(['.config/opencode/auth.json', '.local/share/opencode/auth.json']),
  devin: Object.freeze(['.local/share/devin/credentials.toml']),
  kimi: Object.freeze([
    '.kimi-code/credentials/kimi-code.json',
    '.kimi/credentials/kimi-code.json',
  ]),
  pi: Object.freeze(['.pi/agent/auth.json']),
});

export function getDefaultCredentialSyncPathsForCli(rawCli?: string | null): readonly string[] {
  const normalized = rawCli?.trim().toLowerCase() ?? '';
  if (!normalized) return [];
  const stripped = normalized
    .replace(/^(?:delegate|pool):/i, '')
    .replace(/^(?:cli|oar)-/i, '')
    .replace(/-cli$/i, '')
    .trim();
  const canonical = stripped === 'kimi-code' || stripped === 'kimi-oneshot' ? 'kimi' : stripped;
  return DEFAULT_CLI_CREDENTIAL_SYNC_PATHS[canonical] ?? [];
}

export type SeedCredentialPreflightCode =
  | 'seed_home_unreadable'
  | 'seed_home_missing'
  | 'seed_credential_unreadable'
  | 'seed_credential_missing'
  | 'seed_credential_invalid_path';

export interface SeedCredentialDiagnostic {
  readonly relPath: string;
  readonly status: 'ok' | 'missing' | 'unreadable' | 'not_regular_file' | 'invalid_path';
  readonly errnoCode?: string;
  readonly message?: string;
}

export interface SeedCredentialPreflightResult {
  readonly ok: boolean;
  readonly code?: SeedCredentialPreflightCode;
  readonly seedHomeDir: string;
  readonly agentType?: string;
  readonly checkedPaths: readonly string[];
  readonly presentPaths: readonly string[];
  readonly missingPaths: readonly string[];
  readonly unreadablePaths: readonly string[];
  readonly errorCodes: readonly string[];
  readonly diagnostics: readonly SeedCredentialDiagnostic[];
  readonly summary: string;
}

export class SeedCredentialPreflightError extends Error {
  readonly code: SeedCredentialPreflightCode;
  readonly preflight: SeedCredentialPreflightResult;

  constructor(preflight: SeedCredentialPreflightResult) {
    super(preflight.summary);
    this.name = 'SeedCredentialPreflightError';
    this.code = preflight.code ?? 'seed_credential_unreadable';
    this.preflight = preflight;
  }
}

export function isSeedCredentialPreflightError(err: unknown): err is SeedCredentialPreflightError {
  return err instanceof SeedCredentialPreflightError;
}

export interface PreflightSeedCredentialsFsOps {
  readonly realpathSync: typeof fs.realpathSync;
  readonly lstatSync: typeof fs.lstatSync;
  readonly statSync: typeof fs.statSync;
  readonly accessSync: typeof fs.accessSync;
}

const DEFAULT_PREFLIGHT_FS_OPS: PreflightSeedCredentialsFsOps = {
  realpathSync: fs.realpathSync,
  lstatSync: fs.lstatSync,
  statSync: fs.statSync,
  accessSync: fs.accessSync,
};

export interface PreflightSeedCredentialsOptions {
  readonly seedHomeDir: string;
  readonly agentType?: string;
  readonly credentialSyncPaths?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  /** Require at least one configured/default credential file to be present (default: true when paths are resolved). */
  readonly requireAtLeastOnePresent?: boolean;
  readonly fsOps?: PreflightSeedCredentialsFsOps;
}

export interface SyncSlotCredentialsOptions {
  credentialSyncPaths?: readonly string[];
  agentType?: string;
  requirePresent?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface SyncSlotCredentialsResult {
  updatedFiles: string[];
  combinedHash: string | null;
  presentFiles?: string[];
  missingFiles?: string[];
  unreadableFiles?: Array<{ relPath: string; errnoCode: string; message: string }>;
  diagnostics?: SeedCredentialDiagnostic[];
}

function isStrictlyInside(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && rel !== '.' && isContainedRelativePath(rel);
}

export function validateRelativeCredentialPath(rawRel: string): string {
  const trimmed = rawRel.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": path must be a non-empty relative path`);
  }
  if (path.isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": absolute paths are forbidden`);
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": parent directory traversal ("..") is forbidden`);
  }
  const normalized = path.posix.normalize(trimmed.replaceAll('\\', '/'));
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": path resolves outside root directory`);
  }
  return path.join(...normalized.split('/'));
}

export function assertNoSymlinkEscape(rootDir: string, targetPath: string, rawRel: string, label: string): void {
  if (!isStrictlyInside(rootDir, targetPath)) {
    throw new Error(`Invalid credentialSyncPath "${rawRel}": escapes ${label}`);
  }
  const relParts = path.relative(rootDir, targetPath).split(path.sep).filter(Boolean);
  let current = rootDir;
  for (const part of relParts) {
    current = path.join(current, part);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (extractFsErrnoCode(err) === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      let resolved: string;
      try {
        resolved = fs.realpathSync(current);
      } catch {
        throw new Error(`Invalid credentialSyncPath "${rawRel}": symlink escapes ${label}`);
      }
      if (!isStrictlyInside(rootDir, resolved)) {
        throw new Error(`Invalid credentialSyncPath "${rawRel}": symlink escapes ${label}`);
      }
    }
  }
}

export function resolveCredentialSyncPaths(
  explicit?: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  rawCli?: string | null,
): string[] {
  if (explicit !== undefined) {
    return explicit.map((p) => p.trim()).filter(Boolean);
  }
  const raw = env.LEAF_CREDENTIAL_SYNC_PATHS?.trim();
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const cliDefaults = getDefaultCredentialSyncPathsForCli(rawCli);
  return cliDefaults.length > 0 ? [...cliDefaults] : [];
}

/**
 * Pre-launch host-side preflight for a slot's `seedHomeDir` and required/default credential files.
 * Distinguishes host permission/filesystem configuration faults (`EACCES`/`EPERM`/`EIO` or missing
 * seed credential files) from upstream account auth expiry so runners never silently launch an
 * empty HOME or trigger false 4-hour `auth_required` account quarantines.
 */
function makeSeedPreflightResult(
  opts: Partial<SeedCredentialPreflightResult> & Pick<SeedCredentialPreflightResult, 'ok' | 'seedHomeDir' | 'checkedPaths' | 'summary'>,
): SeedCredentialPreflightResult {
  return {
    ok: opts.ok,
    ...(opts.code ? { code: opts.code } : {}),
    seedHomeDir: opts.seedHomeDir,
    ...(opts.agentType ? { agentType: opts.agentType } : {}),
    checkedPaths: opts.checkedPaths,
    presentPaths: opts.presentPaths ?? [],
    missingPaths: opts.missingPaths ?? [],
    unreadablePaths: opts.unreadablePaths ?? [],
    errorCodes: opts.errorCodes ?? [],
    diagnostics: opts.diagnostics ?? [],
    summary: opts.summary,
  };
}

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

export function resolveSlotCredentialLockPath(dbPath: string, slotId: string): string {
  const safeSlot = slotId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(path.dirname(path.resolve(dbPath)), 'locks', `slot-cred-${safeSlot}.lock`);
}

export function resolveSlotCredentialLockBase(opts: {
  readonly dbPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly seedHomeDir?: string;
}): string {
  const dbPath = opts.dbPath?.trim();
  if (dbPath) return path.resolve(dbPath);
  const envDb = opts.env?.LEAF_STATE_DB?.trim();
  if (envDb) return path.resolve(envDb);
  const envDataDir = opts.env?.LEAF_DATA_DIR?.trim();
  if (envDataDir) return path.join(path.resolve(envDataDir), 'state.db');
  const seedKey = opts.seedHomeDir
    ? crypto.createHash('sha256').update(path.resolve(opts.seedHomeDir)).digest('hex').slice(0, 12)
    : 'default';
  return path.join(os.tmpdir(), 'leaf-slot-cred-locks', seedKey, 'anchor.db');
}

const inProcessSlotQueues = new Map<string, Promise<void>>();

async function acquireInProcessSlotMutex(
  key: string,
  timeoutMs: number,
): Promise<() => void> {
  const prev = inProcessSlotQueues.get(key) ?? Promise.resolve();
  let releaseOwn!: () => void;
  const own = new Promise<void>((resolve) => {
    releaseOwn = resolve;
  });
  const tail = prev.then(() => own, () => own);
  inProcessSlotQueues.set(key, tail);
  void tail.finally(() => {
    if (inProcessSlotQueues.get(key) === tail) {
      inProcessSlotQueues.delete(key);
    }
  });

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseOwn();
  };

  if (timeoutMs <= 0) {
    release();
    throw new Error(`Timed out acquiring in-process slot credential lock: ${key}`);
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      prev,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for in-process slot credential lock: ${key}`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    release();
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  return release;
}

/**
 * Serializes both in-process (FIFO async mutex) and cross-process (advisory file lock)
 * credential sync / refresh / writeback operations for a given slot.
 */
export async function withSlotCredentialLock<T>(
  dbPath: string,
  slotId: string,
  fn: () => Promise<T> | T,
  timeoutMs = 15_000,
): Promise<T> {
  const lockPath = path.resolve(resolveSlotCredentialLockPath(dbPath, slotId));
  const startedAt = Date.now();
  const releaseInProcess = await acquireInProcessSlotMutex(lockPath, timeoutMs);
  try {
    const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
    return await withFileLock(lockPath, fn, { timeoutMs: remainingMs });
  } finally {
    releaseInProcess();
  }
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

export * from './credential-writeback.ts';
