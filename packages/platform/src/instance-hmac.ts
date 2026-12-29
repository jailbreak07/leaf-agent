import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readEnvVar } from './env-discovery.ts';
import { withFileLockSync } from './file-lock.ts';
import {
  PrivateFileError,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from './fs-atomic-private.ts';
import { getErrnoCode } from './fs-retry.ts';

const MAX_HMAC_SECRET_FILE_BYTES = 16_384;
export const INSTANCE_ROOT_TOKEN_SECRET_FILENAME = 'root-token.secret';

const PRIVATE_FILE_ERROR_SUFFIX: Record<string, string> = {
  SYMLINK: 'symlink_forbidden',
  NON_REGULAR: 'not_regular',
  HARDLINK: 'hardlink_forbidden',
  INSECURE_MODE: 'insecure_permissions',
  TOO_LARGE: 'too_large',
  EMPTY: 'empty',
  CONCURRENT_SWAP: 'concurrent_swap',
};

export function resolveInstanceRootTokenSecretPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'run', INSTANCE_ROOT_TOKEN_SECRET_FILENAME);
}

function readExistingHmacSecretSync(
  filePath: string,
  platform: NodeJS.Platform,
): { secret: string; created: false } | undefined {
  try {
    const content = readRegularFileStrictSync(filePath, {
      maxBytes: MAX_HMAC_SECRET_FILE_BYTES,
      minBytes: 1,
      forbiddenModeMask: 0o077,
      forbidHardlinks: true,
      platform,
    }).trim();
    if (!content) {
      throw new PrivateFileError('EMPTY', filePath, `HMAC secret file is empty: ${filePath}`);
    }
    return { secret: content, created: false };
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && err.code === 'ENOENT') return undefined;
    throw err;
  }
}

// The lock helper would otherwise create a missing parent with default permissions.
function prepareHmacSecretDirSync(dir: string): void {
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      stat = fs.lstatSync(dir);
    }
  } catch (err: unknown) {
    throw new PrivateFileError('IO_ERROR', dir, `Failed to prepare HMAC secret directory: ${dir}`, {
      errnoCode: getErrnoCode(err),
      cause: err,
    });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new PrivateFileError('PARENT_INVALID', dir, `Parent directory must be a non-symlink directory: ${dir}`);
  }
}

/**
 * Strictly reads an existing 0600 regular HMAC secret file or atomically generates and persists
 * a new 256-bit random hex secret at `filePath` (mode `0600`, parent dir `0700`) when missing.
 * Fail-closed on symlinks, hardlinks, insecure permissions, empty files, or non-regular files.
 */
export function ensureStrictHmacSecretFileSync(
  filePath: string,
  opts: { platform?: NodeJS.Platform } = {},
): { secret: string; created: boolean } {
  const platform = opts.platform ?? process.platform;
  const existing = readExistingHmacSecretSync(filePath, platform);
  if (existing) return existing;

  prepareHmacSecretDirSync(path.dirname(filePath));
  return withFileLockSync(`${filePath}.lock`, () => {
    // Atomic rename can replace another initializer's secret. Recheck while holding the lock.
    const current = readExistingHmacSecretSync(filePath, platform);
    if (current) return current;

    const secret = crypto.randomBytes(32).toString('hex');
    writeAtomicPrivateFileSync(filePath, `${secret}\n`, {
      mode: 0o600,
      ensureDir: false,
      verifyParentStrict: true,
      platform,
    });
    return { secret, created: true };
  }, { mode: 0o600 });
}

export type InstanceRootTokenSecretResult =
  | { readonly status: 'ok'; readonly secret: string; readonly filePath: string }
  | { readonly status: 'missing'; readonly filePath: string }
  | {
      readonly status: 'permission_denied';
      readonly filePath: string;
      readonly errnoCode: 'EACCES' | 'EPERM';
    }
  | {
      readonly status: 'invalid';
      readonly filePath: string;
      readonly reason: string;
    };

/**
 * Strictly reads the auto-provisioned instance root token secret under `<dataDir>/run/root-token.secret`.
 * Returns `null` when absent or invalid (fail-closed on symlinks, hardlinks, or insecure permissions),
 * or a structured `InstanceRootTokenSecretResult` when `opts.detailed === true` so CLI diagnostics can
 * distinguish cold-start `ENOENT` from cross-UID `EACCES`/`EPERM` and tampered/insecure files.
 */
export function readInstanceRootTokenSecret(
  dataDir: string,
  opts: { platform?: NodeJS.Platform; detailed: true },
): InstanceRootTokenSecretResult;
export function readInstanceRootTokenSecret(
  dataDir: string,
  opts?: { platform?: NodeJS.Platform; detailed?: false },
): string | null;
export function readInstanceRootTokenSecret(
  dataDir: string,
  opts: { platform?: NodeJS.Platform; detailed?: boolean } = {},
): string | null | InstanceRootTokenSecretResult {
  const filePath = resolveInstanceRootTokenSecretPath(dataDir);
  try {
    const content = readRegularFileStrictSync(filePath, {
      maxBytes: MAX_HMAC_SECRET_FILE_BYTES,
      minBytes: 1,
      forbiddenModeMask: 0o077,
      forbidHardlinks: true,
      platform: opts.platform,
    }).trim();
    if (!content) {
      return opts.detailed ? { status: 'invalid', filePath, reason: 'empty' } : null;
    }
    return opts.detailed ? { status: 'ok', secret: content, filePath } : content;
  } catch (err: unknown) {
    if (!opts.detailed) return null;
    if (err instanceof PrivateFileError) {
      if (err.code === 'ENOENT' || err.errnoCode === 'ENOENT' || err.errnoCode === 'ENOTDIR') {
        return { status: 'missing', filePath };
      }
      if (err.errnoCode === 'EACCES' || err.errnoCode === 'EPERM') {
        return { status: 'permission_denied', filePath, errnoCode: err.errnoCode };
      }
      const reason = PRIVATE_FILE_ERROR_SUFFIX[err.code] ?? err.code.toLowerCase();
      return { status: 'invalid', filePath, reason };
    }
    const errnoCode = (err as NodeJS.ErrnoException | null)?.code;
    if (errnoCode === 'ENOENT' || errnoCode === 'ENOTDIR') {
      return { status: 'missing', filePath };
    }
    if (errnoCode === 'EACCES' || errnoCode === 'EPERM') {
      return { status: 'permission_denied', filePath, errnoCode };
    }
    return { status: 'invalid', filePath, reason: 'unreadable' };
  }
}

export interface ProvisionedInstanceHmacSecrets {
  LEAF_ROOT_TOKEN_SECRET?: string;
}

/**
 * Auto-provisions the persistent instance-scoped root token HMAC secret under `<dataDir>/run/` (mode `0600`)
 * when not already supplied via environment variables. Strictly honors explicit external env config.
 */
export function provisionInstanceHmacSecrets(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  opts: { platform?: NodeJS.Platform } = {},
): ProvisionedInstanceHmacSecrets {
  const platform = opts.platform ?? process.platform;
  const provisioned: ProvisionedInstanceHmacSecrets = {};

  const existingRootSecret = readEnvVar(env, 'LEAF_ROOT_TOKEN_SECRET', platform)?.trim();
  if (!existingRootSecret) {
    const rootPath = resolveInstanceRootTokenSecretPath(dataDir);
    const { secret } = ensureStrictHmacSecretFileSync(rootPath, { platform });
    provisioned.LEAF_ROOT_TOKEN_SECRET = secret;
  }

  return provisioned;
}
