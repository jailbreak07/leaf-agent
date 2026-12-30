import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveProjectedRealpath, rmWithRetry } from '../../../../platform/src/index.ts';
import {
  captureSlotCredentialTurn,
  resolveCredentialSyncPaths,
  validateRelativeCredentialPath,
  withSlotCredentialLock,
} from '../credential-lock.ts';
import {
  CredentialWritebackError,
  credentialWritebackResultFromError,
  createCredentialWritebackFailure,
  hasFatalWritebackErrors,
  type CredentialWritebackFailure,
  type WritebackSlotCredentialsResult,
} from '../credential-writeback.ts';
import type { HomeIsolationOptions } from '../../contracts/driver.ts';
import { applyAgyHomeEnv, ensureAgyIsolatedHomeConfig, hasIsolatedGeminiDirSync } from '../agy-home-policy.ts';
import {
  acquirePersistentHomeLease,
  ensureOwnedPrivateDir,
  isStrictlyInsideRoot,
  releasePersistentHomeLease,
  resolvePersistentDelegateHomeRoot,
  sanitizePersistentHomeSegment,
  withPersistentHomeLock,
} from '../persistent-home-gc.ts';
import { syncLocalAgyLogin } from './agy-login.ts';
import {
  buildIsolatedHomeEnv,
  purgeDisposableHomeCaches,
  quarantineFailedWritebackHome,
  resolveEphemeralHomeRoot,
  sanitizeHomeSegment,
  writePersistentHomeGeneration,
} from './directories.ts';
import { ensureIsolatedHomeGitConfig } from './git-config.ts';
import {
  captureAttachedHomeProcess,
  mergeCleanupProcessTarget,
  teardownAttachedProcess,
  type AttachedHomeProcessState,
  type HomeCleanupProcessTarget,
} from './process-cleanup.ts';
import { copyFileAtomically, seedHomeDirectory, type DeferredSeedFile, type SeedHomeFsOps } from './seed-directory.ts';

export interface HomeSeedOptions extends HomeIsolationOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly maxDepth?: number;
  readonly ephemeralPrefix?: string;
  readonly seedFsOps?: SeedHomeFsOps;
}

export interface SeededHomeHandle {
  readonly mode: 'inherit' | 'persistent' | 'ephemeral';
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly seededFiles: number;
  readonly agyProfileDir?: string;
  /** Last structured credential writeback result, when this HOME was slot-backed. */
  readonly credentialWritebackResult?: WritebackSlotCredentialsResult;
  /** Actionable writeback failure. The ephemeral HOME is retained or quarantined when present. */
  readonly credentialWritebackFailure?: CredentialWritebackFailure;
  /** Location retained after a failed ephemeral writeback, if atomic quarantine succeeded. */
  readonly quarantinedHomeDir?: string;
  /** Mark an externally managed writeback failure before calling cleanup(). */
  readonly retainCredentialWritebackFailure?: (
    result: WritebackSlotCredentialsResult,
    attempts?: number,
  ) => void;
  attachProcess(target: HomeCleanupProcessTarget): void;
  cleanup(target?: HomeCleanupProcessTarget): Promise<void>;
}

export async function prepareSeededHome(options: HomeSeedOptions): Promise<SeededHomeHandle> {
  const baseEnv = options.baseEnv ?? process.env;
  let attachedProcess: AttachedHomeProcessState | null = null;
  let cleaned = false;
  let credentialWritebackResult: WritebackSlotCredentialsResult | undefined;
  let credentialWritebackFailure: CredentialWritebackFailure | undefined;
  let pendingCredentialWritebackFailure: {
    result: WritebackSlotCredentialsResult;
    attempts: number;
  } | undefined;
  let quarantinedHomeDir: string | undefined;

  const retainCredentialWritebackFailure = (
    result: WritebackSlotCredentialsResult,
    attempts = 1,
  ): void => {
    if (!hasFatalWritebackErrors(result)) return;
    credentialWritebackResult = result;
    pendingCredentialWritebackFailure = {
      result,
      attempts: Number.isInteger(attempts) && attempts > 0 ? attempts : 1,
    };
  };

  const preservePendingWritebackFailure = async (
    mode: SeededHomeHandle['mode'],
    homeDir: string,
  ): Promise<CredentialWritebackError> => {
    const pending = pendingCredentialWritebackFailure;
    if (!pending) {
      throw new Error('No pending credential writeback failure');
    }
    const preliminary = createCredentialWritebackFailure(pending.result, pending.attempts);
    let quarantined: string | null = null;
    if (mode === 'ephemeral') {
      const rootDir = options.ephemeralRootDir
        ? path.resolve(options.ephemeralRootDir)
        : resolveEphemeralHomeRoot(baseEnv);
      quarantined = await quarantineFailedWritebackHome(homeDir, rootDir, preliminary);
      if (quarantined) quarantinedHomeDir = quarantined;
    }
    const failure = createCredentialWritebackFailure(pending.result, pending.attempts, {
      ...(quarantined ? { quarantinedHomeDir: quarantined } : { preservedHomeDir: homeDir }),
    });
    credentialWritebackFailure = failure;
    pendingCredentialWritebackFailure = undefined;
    try {
      await options.ephemeralCredentials?.onWritebackFailure?.(failure);
    } catch {
      // A diagnostic hook must never make us delete the preserved credential copy.
    }
    return new CredentialWritebackError(pending.result, pending.attempts, {
      ...(quarantined ? { quarantinedHomeDir: quarantined } : { preservedHomeDir: homeDir }),
    });
  };

  const createHandle = (
    mode: SeededHomeHandle['mode'],
    homeDir: string,
    env: NodeJS.ProcessEnv,
    seededFiles: number,
    onCleanup?: () => Promise<void>,
  ): SeededHomeHandle => {
    const handle: SeededHomeHandle = {
      mode,
      homeDir,
      env,
      seededFiles,
      ...(options.agyLoginDir && options.agyHostEnv ? { agyProfileDir: env.GEMINI_HOME } : {}),
      get credentialWritebackResult() {
        return credentialWritebackResult;
      },
      get credentialWritebackFailure() {
        return credentialWritebackFailure;
      },
      get quarantinedHomeDir() {
        return quarantinedHomeDir;
      },
      retainCredentialWritebackFailure,
      attachProcess(target) {
        attachedProcess = captureAttachedHomeProcess(target);
      },
      async cleanup(target) {
        if (cleaned) return;
        cleaned = true;
        teardownAttachedProcess(mergeCleanupProcessTarget(target, attachedProcess));

        if (pendingCredentialWritebackFailure) {
          const failure = await preservePendingWritebackFailure(mode, homeDir);
          if (mode === 'ephemeral') throw failure;
          await onCleanup?.();
          throw failure;
        }

        await onCleanup?.();
      },
    };
    return handle;
  };

  if (options.mode === 'inherit') {
    if (options.agyLoginDir) throw new Error('Local agy requires an isolated HOME');
    const homeDir = baseEnv.HOME || (process.platform === 'win32' ? baseEnv.USERPROFILE : undefined) || os.homedir();
    const env: NodeJS.ProcessEnv = { ...baseEnv, ...(options.extraEnv ?? {}) };
    return createHandle('inherit', homeDir, env, 0);
  }

  if (options.agyLoginDir) {
    // Check before creating a directory or taking a lock, including when a parent is a symlink.
    const root = options.mode === 'persistent' ? options.persistentRootDir : options.ephemeralRootDir;
    if (!root || options.seedHomeDir) throw new Error('Invalid local agy HOME options');
    const src = resolveProjectedRealpath(path.resolve(options.agyLoginDir));
    const dst = resolveProjectedRealpath(path.resolve(root));
    if (!src.ok || !dst.ok || !path.relative(src.projected, dst.projected)
        || isStrictlyInsideRoot(dst.projected, src.projected) || isStrictlyInsideRoot(src.projected, dst.projected)) {
      throw new Error('Refusing overlapping host and isolated agy profiles');
    }
  }

  let homeDir: string;
  let leaseFilePath: string | null = null;
  let persistentSharedStaticRoot: string | undefined;
  if (options.mode === 'persistent') {
    const root = options.persistentRootDir
      ? path.resolve(options.persistentRootDir)
      : resolvePersistentDelegateHomeRoot(baseEnv);
    persistentSharedStaticRoot = root;
    const slotSeg = sanitizePersistentHomeSegment(options.slotId, 'default');
    const actorSeg = sanitizePersistentHomeSegment(options.actorId, 'actor');
    const prepared = await withPersistentHomeLock(root, slotSeg, actorSeg, async realRoot => {
      const slotDir = path.join(realRoot, slotSeg);
      const realSlotDir = await ensureOwnedPrivateDir(slotDir);
      if (!isStrictlyInsideRoot(realSlotDir, realRoot)) {
        throw new Error(`Refusing persistent home slot escaping root: ${slotDir}`);
      }
      const candidateHome = path.join(realSlotDir, actorSeg);
      const realHome = await ensureOwnedPrivateDir(candidateHome);
      if (!isStrictlyInsideRoot(realHome, realSlotDir)) {
        throw new Error(`Refusing persistent home escaping slot root: ${candidateHome}`);
      }
      const lease = options.trackActiveLease
        ? await acquirePersistentHomeLease(realRoot, slotSeg, actorSeg)
        : null;
      const now = new Date();
      await fsp.utimes(realHome, now, now).catch(() => {});
      return { realHome, lease };
    });
    homeDir = prepared.realHome;
    leaseFilePath = prepared.lease;
    await writePersistentHomeGeneration(homeDir, leaseFilePath);
  } else {
    const root = options.ephemeralRootDir
      ? path.resolve(options.ephemeralRootDir)
      : resolveEphemeralHomeRoot(baseEnv);
    const resolvedSysTmp = path.resolve(os.tmpdir());
    const realSysTmp = (() => {
      try {
        return fs.realpathSync(resolvedSysTmp);
      } catch {
        return resolvedSysTmp;
      }
    })();
    const isSharedSysTmp = root === resolvedSysTmp || root === realSysTmp;
    const effectiveRoot = isSharedSysTmp
      ? await (async () => {
          await fsp.mkdir(root, { recursive: true });
          const st = await fsp.stat(root);
          if (!st.isDirectory()) {
            throw new Error(`Refusing non-directory ephemeral home root: ${root}`);
          }
          return await fsp.realpath(root);
        })()
      : await ensureOwnedPrivateDir(root);
    const prefix = sanitizeHomeSegment(options.ephemeralPrefix, options.agyLoginDir ? `leaf-oneshot-p${process.pid}-` : 'leaf-harness-home-');
    const createdHomeDir = await fsp.mkdtemp(
      path.join(effectiveRoot, prefix.endsWith('-') ? prefix : `${prefix}-`),
    );
    const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
    try {
      const st = await fsp.lstat(createdHomeDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing non-directory or symlink ephemeral home path: ${createdHomeDir}`);
      }
      if (myUid !== null && st.uid !== myUid) {
        throw new Error(
          `Refusing ephemeral home directory owned by another UID (${st.uid} !== ${myUid}): ${createdHomeDir}`,
        );
      }
      try {
        await fsp.chmod(createdHomeDir, 0o700);
      } catch {
        // Ignore on platforms without POSIX chmod.
      }
      const realCreatedHome = await fsp.realpath(createdHomeDir);
      if (!isStrictlyInsideRoot(realCreatedHome, effectiveRoot)) {
        throw new Error(`Refusing ephemeral home escaping root: ${createdHomeDir}`);
      }
      homeDir = realCreatedHome;
    } catch (err) {
      await rmWithRetry(createdHomeDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  let seededFiles = 0;
  let writeback: ReturnType<typeof captureSlotCredentialTurn> | undefined;
  const slot = options.mode === 'ephemeral' ? options.ephemeralCredentials : undefined;
  try {
    const seedHomeDir = options.seedHomeDir;
    if (seedHomeDir) {
      if (slot) {
        // Phase 1 (unlocked): recursively copy non-credential files in parallel across workers
        // while deferring credential files so we never hold `withSlotCredentialLock` across slow
        // directory walks or risk lock contention/timeouts under 36-worker concurrency.
        const deferredCredentials: DeferredSeedFile[] = [];
        const deferRelPaths = new Set<string>();
        for (const rawRel of resolveCredentialSyncPaths(
          slot.credentialSyncPaths,
          baseEnv,
        )) {
          try {
            deferRelPaths.add(validateRelativeCredentialPath(rawRel).replaceAll('\\', '/'));
          } catch {
            // Invalid paths will still be rejected inside captureSlotCredentialTurn.
          }
        }
        seededFiles = await seedHomeDirectory(seedHomeDir, homeDir, {
          maxDepth: options.maxDepth,
          skipDirs: options.seedSkipDirs,
          skipFilePatterns: options.seedSkipFilePatterns,
          refreshCredentials: options.refreshSeedCredentials,
          refreshFilePatterns: options.refreshSeedFilePatterns,
          fsOps: options.seedFsOps,
          deferCredentialsInto: deferredCredentials,
          deferRelPaths,
          sharedStaticRoot: persistentSharedStaticRoot,
        });
        // Phase 2 (locked): atomically copy only deferred credential files and capture the
        // credential writeback baseline under `withSlotCredentialLock`.
        const resolvedSeed = path.resolve(seedHomeDir);
        const lstatFn = options.seedFsOps?.lstat ?? fsp.lstat;
        const readFileFn = options.seedFsOps?.readFile ?? fsp.readFile;
        await withSlotCredentialLock(slot.dbPath, slot.slotId, async () => {
          const copiedRelPaths = new Set<string>();
          for (const cred of deferredCredentials) {
            copiedRelPaths.add(cred.relPosix);
            const didCopy = await copyFileAtomically(
              resolvedSeed,
              cred.src,
              cred.dst,
              cred.relPosix,
              cred.allowRefresh,
              true,
              lstatFn,
              readFileFn,
            );
            if (didCopy) seededFiles += 1;
          }
          // Catch any configured credential file written into seedHomeDir between Phase 1 and Phase 2.
          for (const relPosix of deferRelPaths) {
            if (copiedRelPaths.has(relPosix)) continue;
            const src = path.join(resolvedSeed, ...relPosix.split('/'));
            const dst = path.join(homeDir, ...relPosix.split('/'));
            const st = await lstatFn(src).catch(() => null);
            if (!st || st.isSymbolicLink() || !st.isFile()) continue;
            await fsp.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
            const didCopy = await copyFileAtomically(
              resolvedSeed,
              src,
              dst,
              relPosix,
              Boolean(options.refreshSeedCredentials),
              true,
              lstatFn,
              readFileFn,
            );
            if (didCopy) seededFiles += 1;
          }
          writeback = captureSlotCredentialTurn({ ...slot, seedHomeDir, actorHomeDir: homeDir });
        });
      } else {
        seededFiles = await seedHomeDirectory(seedHomeDir, homeDir, {
          maxDepth: options.maxDepth,
          skipDirs: options.seedSkipDirs,
          skipFilePatterns: options.seedSkipFilePatterns,
          refreshCredentials: options.refreshSeedCredentials,
          refreshFilePatterns: options.refreshSeedFilePatterns,
          fsOps: options.seedFsOps,
          sharedStaticRoot: persistentSharedStaticRoot,
        });
      }
    }
    if (options.agyLoginDir) {
      const result = await ensureAgyIsolatedHomeConfig(homeDir, { baseEnv, bestEffort: false });
      if (!result.applied) throw new Error(`Failed to isolate agy HOME: ${result.skippedReason}`);
      seededFiles = await syncLocalAgyLogin(options.agyLoginDir, homeDir);
    } else if (
      options.applyAgyIsolationConfig === true ||
      (options.applyAgyIsolationConfig !== false && hasIsolatedGeminiDirSync(homeDir))
    ) {
      await ensureAgyIsolatedHomeConfig(homeDir, { baseEnv, bestEffort: true });
    }
    const inheritAgyHostForGitConfig = Boolean(options.agyLoginDir && options.agyHostEnv);
    if (!inheritAgyHostForGitConfig) {
      await ensureIsolatedHomeGitConfig(homeDir, { baseEnv, bestEffort: true });
    }
  } catch (err) {
    if (options.mode === 'ephemeral') {
      await rmWithRetry(homeDir, { recursive: true, force: true }).catch(() => {});
    } else if (leaseFilePath) {
      await releasePersistentHomeLease(leaseFilePath);
    }
    throw err;
  }

  const inheritAgyHost = Boolean(options.agyLoginDir && options.agyHostEnv);
  const env = inheritAgyHost
    ? { ...baseEnv, ...(options.extraEnv ?? {}) }
    : buildIsolatedHomeEnv(baseEnv, homeDir, options.extraEnv);
  if (options.agyLoginDir || options.applyAgyIsolationConfig === true) {
    applyAgyHomeEnv(env, homeDir, options.agyLoginDir ? options.agyHostEnv : undefined);
  }

  return createHandle(options.mode, homeDir, env, seededFiles, async () => {
    if (options.mode === 'ephemeral') {
      let preserveHome = false;
      try {
        const results: WritebackSlotCredentialsResult[] = [];
        if (writeback) {
          const publish = writeback;
          writeback = undefined;
          const first = await publish().catch(credentialWritebackResultFromError);
          results.push(first);
          // A transient ENOSPC/rename race can clear before cleanup finishes. Retry once while
          // the actor HOME still exists. The final failure is retained with both attempt count
          // and the exact structured errors.
          if (hasFatalWritebackErrors(first)) {
            results.push(await publish().catch(credentialWritebackResultFromError));
          }
        }
        if (results.length > 0) {
          const last = results[results.length - 1]!;
          const writtenFiles = [...new Set(results.flatMap((result) => result.writtenFiles))];
          const result: WritebackSlotCredentialsResult = {
            writtenFiles,
            skippedFiles: last.skippedFiles,
            errors: last.errors,
          };
          credentialWritebackResult = result;
          if (hasFatalWritebackErrors(result)) {
            preserveHome = true;
            retainCredentialWritebackFailure(result, results.length);
            const failure = await preservePendingWritebackFailure(options.mode, homeDir);
            throw failure;
          }
          if (writtenFiles.length) await slot?.onWriteback?.(result);
        }
      } finally {
        if (!preserveHome) await rmWithRetry(homeDir, { recursive: true, force: true });
      }
    } else {
      // Keep resumable session databases and conversation logs while reclaiming disposable
      // package/model caches before releasing the lease. The lease fences concurrent GC.
      await purgeDisposableHomeCaches(homeDir).catch(() => {});
      if (leaseFilePath) {
        await releasePersistentHomeLease(leaseFilePath);
      }
      const now = new Date();
      await fsp.utimes(homeDir, now, now).catch(() => {});
    }
  });
}
