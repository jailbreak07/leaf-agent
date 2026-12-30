// Cross-process credential refresh lock & SHA-256 seed credential synchronization.
// Backed by Layer-0 `packages/platform/src/file-lock.ts` and `fs-retry.ts`.

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { withFileLock } from '../../../platform/src/index.ts';

export {
  DEFAULT_CLI_CREDENTIAL_SYNC_PATHS,
  SeedCredentialPreflightError,
  assertNoSymlinkEscape,
  getDefaultCredentialSyncPathsForCli,
  isSeedCredentialPreflightError,
  resolveCredentialSyncPaths,
  validateRelativeCredentialPath,
  type PreflightSeedCredentialsFsOps,
  type PreflightSeedCredentialsOptions,
  type SeedCredentialDiagnostic,
  type SeedCredentialPreflightCode,
  type SeedCredentialPreflightResult,
  type SyncSlotCredentialsOptions,
  type SyncSlotCredentialsResult,
} from './credential-lock/paths.ts';
export { preflightSeedCredentials } from './credential-lock/preflight.ts';
export { syncSlotCredentialsToActorHome } from './credential-lock/sync.ts';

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

export * from './credential-writeback.ts';
