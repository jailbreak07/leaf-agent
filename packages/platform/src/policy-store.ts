// Hot-reloadable non-secret runtime policy store (Tier 0, schemaVersion: 1).
// Fail-safe reader (250ms stat-cached mtimeMs+ino, ENOENT fallback, LKG retention on corrupt JSON)
// and sole-writer atomic updater (closed schema + secret-guard + CAS expectedRevision + fsync + 0o644 rename).

import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from './file-lock.ts';
import {
  PrivateFileError,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from './fs-atomic-private.ts';
import { resolveDefaultLocalDataDir } from './paths.ts';
import {
  POLICY_SCHEMA_VERSION,
  PolicyError,
  applyPolicyPatch,
  diffPolicies,
  validatePolicyDocument,
  type LeafRuntimePolicy,
  type PolicyDiffResult,
  type PolicyFieldDiff,
  type PolicyPatch,
} from './policy-schema.ts';
import { isPlainObject } from './policy-schema-validation.ts';
import { redactSecrets } from './secret-guard.ts';

export {
  ALLOWED_POLICY_ROLES,
  COMPACT_AT_TOKENS_MAX,
  COMPACT_AT_TOKENS_MIN,
  DEFAULT_NODE_DISPATCH_CANARY_ACTOR_KINDS,
  DEFAULT_NODE_DISPATCH_FALLBACK_DELAY_MS,
  DEFAULT_NODE_DISPATCH_MODE,
  NODE_DISPATCH_FALLBACK_DELAY_MAX_MS,
  NODE_DISPATCH_FALLBACK_DELAY_MIN_MS,
  POLICY_SCHEMA_VERSION,
  PolicyError,
  RUNNER_MAX_CONCURRENCY_MAX,
  RUNNER_MAX_CONCURRENCY_MIN,
  VALID_POLICY_EFFORTS,
  VALID_POLICY_SANDBOX_MODES,
  applyPolicyPatch,
  buildPolicyPatchFromPath,
  clampSandboxModeWithRolePolicy,
  diffPolicies,
  normalizePolicyEffort,
  normalizePolicyRoleName,
  normalizePolicySandboxMode,
  parsePolicyDotPath,
  resolveActorPolicyRoles,
  resolveActorRoleModelPolicy,
  resolveModelFromPolicyAndEnv,
  resolveNodeDispatchPolicy,
  resolvePolicyValue,
  resolveRoleModelPolicy,
  validatePolicyDocument,
  type LeafRuntimePolicy,
  type LeafRuntimePolicyFields,
  type NodeDispatchCanaryActorKind,
  type NodeDispatchMode,
  type NodeDispatchPolicy,
  type PolicyDiffResult,
  type PolicyEffortLevel,
  type PolicyFieldDiff,
  type PolicyPatch,
  type PolicyPrecedenceSources,
  type PolicyRoleName,
  type PolicySandboxMode,
  type PolicyValueSource,
  type ResolvedActorRoleModelPolicy,
  type ResolvedNodeDispatchPolicy,
  type RoleModelPolicy,
  type RoleModelsPolicy,
  type RuntimePolicySelector,
  type RuntimeRoutingPolicy,
} from './policy-schema.ts';

export const DEFAULT_POLICY_STAT_CACHE_MS = 250;
export const POLICY_FILE_MODE = 0o640;
export const MAX_POLICY_FILE_BYTES = 1_048_576;
const POLICY_LOCK_STALE_MS = 30_000;
const POLICY_LOCK_MAX_WAIT_MS = 1_000;
const POLICY_LOCK_RETRY_MS = 10;

export interface PolicySnapshot {
  readonly exists: boolean;
  readonly path: string;
  readonly revision: number;
  readonly updatedAtMs: number;
  readonly updatedBy: string | null;
  readonly policy: LeafRuntimePolicy;
  readonly stale: boolean;
  readonly lastError: string | null;
}

export interface PolicyUpdateResult extends PolicySnapshot {
  readonly changes: PolicyFieldDiff[];
}

export interface PolicyUpdateOptions {
  readonly expectedRevision?: number;
  readonly actorId: string;
  readonly mode?: 'merge' | 'replace';
  readonly unsetPaths?: readonly string[];
}

export interface ResolvePolicyFilePathOptions {
  readonly policyFilePath?: string;
  /** Backwards-compatible alias for `policyFilePath`. */
  readonly policyPath?: string;
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export interface PolicyStoreOptions extends ResolvePolicyFilePathOptions {
  readonly statCacheTtlMs?: number;
  readonly fileMode?: number;
  readonly now?: () => number;
  readonly warnStream?: { write: (chunk: string) => unknown };
}

function readBoundedRegularFileSync(filePath: string, expectedStat: fs.Stats): string {
  try {
    return readRegularFileStrictSync(filePath, {
      maxBytes: MAX_POLICY_FILE_BYTES,
      forbidHardlinks: false,
      expectedStat,
    });
  } catch (err) {
    if (err instanceof PrivateFileError) {
      if (err.code === 'TOO_LARGE') {
        throw new PolicyError('POLICY_TOO_LARGE', err.message);
      }
      if (err.code === 'SYMLINK' || err.code === 'NON_REGULAR' || err.code === 'CONCURRENT_SWAP') {
        throw new PolicyError('POLICY_UNSAFE_PATH', err.message);
      }
      if (err.code === 'IO_ERROR' && err.cause) {
        throw err.cause;
      }
    }
    throw err;
  }
}

function isFileBackedDbPath(raw: string | undefined): raw is string {
  const trimmed = raw?.trim();
  return Boolean(trimmed && trimmed !== ':memory:' && !trimmed.startsWith('file:'));
}

/**
 * Canonical policy file path resolver shared by all 4 daemons (kernel, gateway, runner, execd):
 * `policyFilePath` -> `env.LEAF_POLICY_FILE` -> `(dataDir || env.LEAF_DATA_DIR)/policy.json`
 * -> `dirname(dbPath || env.LEAF_STATE_DB)/policy.json` -> `~/.leaf/policy.json`.
 */
export function resolvePolicyFilePath(opts: ResolvePolicyFilePathOptions = {}): string {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const explicitPolicyPath = opts.policyFilePath?.trim() || opts.policyPath?.trim();
  if (explicitPolicyPath) return path.resolve(cwd, explicitPolicyPath);
  const envPolicyFile = env.LEAF_POLICY_FILE?.trim();
  if (envPolicyFile) return path.resolve(cwd, envPolicyFile);
  const resolvedDataDir = opts.dataDir?.trim() || env.LEAF_DATA_DIR?.trim();
  if (resolvedDataDir) return path.join(path.resolve(cwd, resolvedDataDir), 'policy.json');
  const resolvedDbPath = isFileBackedDbPath(opts.dbPath)
    ? opts.dbPath.trim()
    : isFileBackedDbPath(env.LEAF_STATE_DB)
      ? env.LEAF_STATE_DB.trim()
      : undefined;
  if (resolvedDbPath) {
    return path.join(path.dirname(path.resolve(cwd, resolvedDbPath)), 'policy.json');
  }
  const homeDir = env.HOME?.trim() || env.USERPROFILE?.trim() || undefined;
  return path.join(resolveDefaultLocalDataDir({ env, ...(homeDir ? { homeDir } : {}) }), 'policy.json');
}

export class PolicyStore {
  readonly policyPath: string;
  readonly statCacheTtlMs: number;
  readonly fileMode: number;
  private readonly now: () => number;
  private readonly warnStream: { write: (chunk: string) => unknown };

  private hasChecked = false;
  private lastStatCheckAtMs = 0;
  private lastMtimeMs: number | null = null;
  private lastIno: number | null = null;
  private lastSize: number | null = null;
  private lastCtimeMs: number | null = null;
  private lastMode: number | null = null;
  private lastStatErrorKey: string | null = null;
  private cachedSnapshot: PolicySnapshot;

  constructor(opts: PolicyStoreOptions = {}) {
    this.policyPath = resolvePolicyFilePath({
      policyFilePath: opts.policyFilePath,
      policyPath: opts.policyPath,
      dataDir: opts.dataDir,
      dbPath: opts.dbPath,
      env: opts.env,
      cwd: opts.cwd,
    });
    this.statCacheTtlMs =
      opts.statCacheTtlMs !== undefined && Number.isFinite(opts.statCacheTtlMs) && opts.statCacheTtlMs >= 0
        ? Math.floor(opts.statCacheTtlMs)
        : DEFAULT_POLICY_STAT_CACHE_MS;
    this.fileMode =
      opts.fileMode !== undefined && Number.isInteger(opts.fileMode) && opts.fileMode >= 0
        ? opts.fileMode & 0o777
        : POLICY_FILE_MODE;
    this.now = opts.now ?? Date.now;
    this.warnStream = opts.warnStream ?? process.stderr;
    this.cachedSnapshot = this.makeEmptySnapshot();
  }

  private makeEmptySnapshot(): PolicySnapshot {
    return {
      exists: false,
      path: this.policyPath,
      revision: 0,
      updatedAtMs: 0,
      updatedBy: null,
      policy: { schemaVersion: POLICY_SCHEMA_VERSION },
      stale: false,
      lastError: null,
    };
  }

  private emitWarning(code: string, message: string): void {
    try {
      this.warnStream.write(
        `${JSON.stringify({
          event: 'policy.reload_warning',
          ts: this.now(),
          code,
          path: this.policyPath,
          message: redactSecrets(message),
        })}\n`,
      );
    } catch {
      // Never crash on warning stream write errors
    }
  }

  private clearStatFingerprint(): void {
    this.lastMtimeMs = null;
    this.lastIno = null;
    this.lastSize = null;
    this.lastCtimeMs = null;
    this.lastMode = null;
  }

  private setStatFingerprint(stat: fs.Stats): void {
    this.lastMtimeMs = stat.mtimeMs;
    this.lastIno = stat.ino;
    this.lastSize = stat.size;
    this.lastCtimeMs = stat.ctimeMs;
    this.lastMode = stat.mode;
  }

  private recordStatFailure(code: string, msg: string, dedupKey?: string): PolicySnapshot {
    this.clearStatFingerprint();
    const key = dedupKey ?? `${code}:${msg}`;
    if (key !== this.lastStatErrorKey) {
      this.lastStatErrorKey = key;
      this.emitWarning(code, msg);
    }
    this.cachedSnapshot = { ...this.cachedSnapshot, stale: true, lastError: redactSecrets(msg) };
    return this.cachedSnapshot;
  }

  getSnapshot(opts: { force?: boolean } = {}): PolicySnapshot {
    const nowMs = this.now();
    if (!opts.force && this.hasChecked && nowMs - this.lastStatCheckAtMs < this.statCacheTtlMs) {
      return this.cachedSnapshot;
    }
    this.hasChecked = true;
    this.lastStatCheckAtMs = nowMs;

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(this.policyPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        this.clearStatFingerprint();
        this.lastStatErrorKey = null;
        this.cachedSnapshot = this.makeEmptySnapshot();
        return this.cachedSnapshot;
      }
      const msg = err instanceof Error ? err.message : String(err);
      return this.recordStatFailure(code ?? 'STAT_ERROR', `Failed to stat policy file: ${msg}`);
    }

    if (lstat.isSymbolicLink()) {
      return this.recordStatFailure(
        'POLICY_UNSAFE_PATH',
        `Refusing to read symbolic link policy file: ${this.policyPath}`,
        `SYMLINK:${lstat.ino}:${lstat.mtimeMs}`,
      );
    }
    if (!lstat.isFile()) {
      return this.recordStatFailure(
        'POLICY_UNSAFE_PATH',
        `Refusing to read non-regular policy file: ${this.policyPath}`,
        `NON_FILE:${lstat.ino}:${lstat.mtimeMs}`,
      );
    }
    if (lstat.size > MAX_POLICY_FILE_BYTES) {
      return this.recordStatFailure(
        'POLICY_TOO_LARGE',
        `Policy file exceeds ${MAX_POLICY_FILE_BYTES} bytes (${lstat.size}B)`,
        `TOO_LARGE:${lstat.ino}:${lstat.mtimeMs}:${lstat.size}`,
      );
    }

    if (
      !opts.force &&
      this.lastMtimeMs === lstat.mtimeMs &&
      this.lastIno === lstat.ino &&
      this.lastSize === lstat.size &&
      this.lastCtimeMs === lstat.ctimeMs &&
      this.lastMode === lstat.mode
    ) {
      return this.cachedSnapshot;
    }

    try {
      const rawText = readBoundedRegularFileSync(this.policyPath, lstat);
      const raw: unknown = JSON.parse(rawText);
      // Discard retired fields only on file reads. New writes use the closed schema.
      if (isPlainObject(raw)) {
        delete raw.dreamEveryCompacts;
        if (isPlainObject(raw.roleModels)) {
          delete raw.roleModels.dream;
          delete raw.roleModels.project;
        }
        if (
          isPlainObject(raw.runtimePolicy) &&
          isPlainObject(raw.runtimePolicy.nodeDispatch) &&
          Array.isArray(raw.runtimePolicy.nodeDispatch.canaryActorKinds)
        ) {
          raw.runtimePolicy.nodeDispatch.canaryActorKinds =
            raw.runtimePolicy.nodeDispatch.canaryActorKinds.filter((k) => k !== 'project');
        }
      }
      const validated = validatePolicyDocument(raw);
      this.setStatFingerprint(lstat);
      this.lastStatErrorKey = null;
      this.cachedSnapshot = {
        exists: true,
        path: this.policyPath,
        revision: validated.revision ?? 0,
        updatedAtMs: validated.updatedAtMs ?? Math.floor(lstat.mtimeMs),
        updatedBy: validated.updatedBy ?? null,
        policy: validated,
        stale: false,
        lastError: null,
      };
      return this.cachedSnapshot;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = err instanceof PolicyError ? err.code : ((err as NodeJS.ErrnoException).code ?? 'POLICY_PARSE_ERROR');
      const isDeterministicContentError =
        err instanceof SyntaxError ||
        (err instanceof PolicyError &&
          (err.code === 'POLICY_SCHEMA_ERROR' || err.code === 'POLICY_SECRET_REJECTED'));
      if (isDeterministicContentError) {
        this.setStatFingerprint(lstat);
        this.lastStatErrorKey = null;
        this.emitWarning(code, `Retaining last-known-good policy due to invalid file: ${msg}`);
        this.cachedSnapshot = { ...this.cachedSnapshot, stale: true, lastError: redactSecrets(msg) };
        return this.cachedSnapshot;
      }
      return this.recordStatFailure(
        code,
        `Retaining last-known-good policy due to transient read error: ${msg}`,
        `READ:${code}:${lstat.ino}:${lstat.ctimeMs}:${lstat.mode}`,
      );
    }
  }

  diff(
    patch: PolicyPatch | Record<string, unknown>,
    opts: { mode?: 'merge' | 'replace'; unsetPaths?: readonly string[] } = {},
  ): PolicyDiffResult {
    const snap = this.getSnapshot({ force: true });
    const next = applyPolicyPatch(snap.policy, patch, opts);
    return { revision: snap.revision, changes: diffPolicies(snap.policy, next), current: snap.policy, next };
  }

  update(patch: PolicyPatch | Record<string, unknown>, opts: PolicyUpdateOptions): PolicyUpdateResult {
    const actorId = typeof opts.actorId === 'string' ? opts.actorId.trim() : '';
    if (!actorId) throw new PolicyError('INVALID_PARAMS', 'Policy update requires a non-empty actorId');
    if (opts.expectedRevision !== undefined && (!Number.isSafeInteger(opts.expectedRevision) || opts.expectedRevision < 0)) {
      throw new PolicyError('INVALID_PARAMS', 'expectedRevision must be a non-negative integer');
    }

    const dir = path.dirname(this.policyPath);
    fs.mkdirSync(dir, { recursive: true });
    const lockPath = path.join(dir, `.${path.basename(this.policyPath)}.lock`);
    return withFileLockSync(
      lockPath,
      () => {
        try {
          const targetStat = fs.lstatSync(this.policyPath);
          if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
            throw new PolicyError(
              'POLICY_UNSAFE_PATH',
              `Refusing to overwrite non-regular or symlink policy path: ${this.policyPath}`,
            );
          }
        } catch (err) {
          if (err instanceof PolicyError) throw err;
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') {
            throw new PolicyError('POLICY_UNSAFE_PATH', `Cannot inspect policy path (${code ?? 'EIO'}): ${this.policyPath}`);
          }
        }

        const current = this.getSnapshot({ force: true });
        if (current.stale && opts.mode !== 'replace') {
          throw new PolicyError(
            'POLICY_CORRUPT_ON_DISK',
            `Refusing to merge-update corrupt policy file on disk (${current.lastError ?? 'invalid file'}); repair it or use replace mode`,
          );
        }
        if (opts.expectedRevision !== undefined && current.revision !== opts.expectedRevision) {
          throw new PolicyError(
            'REVISION_CONFLICT',
            `Policy revision conflict: expected ${opts.expectedRevision}, actual ${current.revision}`,
            { expectedRevision: opts.expectedRevision, actualRevision: current.revision },
          );
        }

        const validatedFields = applyPolicyPatch(current.policy, patch, {
          mode: opts.mode,
          unsetPaths: opts.unsetPaths,
        });
        const nextRevision = current.revision + 1;
        const updatedAtMs = this.now();
        const docToWrite = validatePolicyDocument({
          ...validatedFields,
          schemaVersion: POLICY_SCHEMA_VERSION,
          revision: nextRevision,
          updatedAtMs,
          updatedBy: actorId,
        });
        const changes = diffPolicies(current.policy, docToWrite);

        const serialized = `${JSON.stringify(docToWrite, null, 2)}\n`;
        try {
          writeAtomicPrivateFileSync(this.policyPath, serialized, {
            mode: this.fileMode,
            ensureDir: false,
            fsyncParentDir: true,
          });
        } catch (err) {
          if (err instanceof PrivateFileError) {
            if (err.code === 'SYMLINK' || err.code === 'NON_REGULAR') {
              throw new PolicyError(
                'POLICY_UNSAFE_PATH',
                `Refusing to overwrite non-regular or symlink policy path: ${this.policyPath}`,
              );
            }
            if (err.code === 'IO_ERROR' && err.cause) {
              throw err.cause;
            }
          }
          throw err;
        }

        let stat: fs.Stats | null = null;
        try { stat = fs.lstatSync(this.policyPath); } catch { stat = null; }
        this.hasChecked = true;
        this.lastStatCheckAtMs = this.now();
        if (stat) {
          this.setStatFingerprint(stat);
        } else {
          this.clearStatFingerprint();
        }
        this.lastStatErrorKey = null;
        this.cachedSnapshot = {
          exists: true,
          path: this.policyPath,
          revision: nextRevision,
          updatedAtMs,
          updatedBy: actorId,
          policy: docToWrite,
          stale: false,
          lastError: null,
        };
        return { ...this.cachedSnapshot, changes };
      },
      {
        timeoutMs: POLICY_LOCK_MAX_WAIT_MS,
        staleMs: POLICY_LOCK_STALE_MS,
        pollMs: POLICY_LOCK_RETRY_MS,
        mode: 0o600,
        onTimeout: (lp) => new PolicyError('POLICY_LOCK_TIMEOUT', `Timed out waiting for policy lock: ${lp}`),
      },
    );
  }
}
