import crypto from 'node:crypto';
import { withFileLock } from '../file-lock.ts';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  ensureShortPrivateSocketDir,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
} from '../ipc-endpoint.ts';
import { assertRuntimeResource } from '../test-guard.ts';
import { type BindIpcServerOptions, type BoundIpcHandle } from './probes.ts';
import {
  buildExcludedSharedDirs,
  closeServerWithDrain,
  listenOnPath,
  makeAddrInUseError,
  probeUnixSocket,
  tightenLocalSocketAncestors,
  tryUnlinkQuiet,
  isSharedTmpLeafSocketDir,
} from './helpers.ts';

export async function bindIpcServer(
  server: net.Server,
  opts: BindIpcServerOptions,
): Promise<BoundIpcHandle> {
  assertRuntimeResource(opts.address, 'socket', 'server');
  const isPipe = isWindowsNamedPipe(opts.address);
  if (isPipe) {
    const pipeAddr = normalizeWindowsNamedPipe(opts.address);
    await listenOnPath(server, pipeAddr);
    let closed = false;
    return {
      address: pipeAddr,
      isWindowsPipe: true,
      boundInode: null,
      async close(activeSockets?: ReadonlySet<net.Socket>): Promise<void> {
        if (closed) return;
        closed = true;
        await closeServerWithDrain(server, activeSockets, 1_000);
      },
    };
  }

  const canonicalPath = opts.address;
  const runtimeMode = opts.runtimeMode ?? 'server';
  const socketMode = opts.socketMode ?? (runtimeMode === 'local' ? 0o600 : 0o660);
  const probeTimeoutMs = Math.max(50, opts.probeTimeoutMs ?? 500);
  const dir = path.dirname(canonicalPath);
  const resolvedDir = path.resolve(dir);
  const excludedSharedRoots = buildExcludedSharedDirs(opts.env, resolvedDir);
  let resolvedDirReal = resolvedDir;
  try {
    resolvedDirReal = fs.realpathSync(resolvedDir);
  } catch {
    // Directory may not exist yet
  }
  const isExcludedSharedRoot =
    excludedSharedRoots.has(resolvedDir) || excludedSharedRoots.has(resolvedDirReal);
  const isSharedTmpFallback = isSharedTmpLeafSocketDir(resolvedDir);

  if (!isExcludedSharedRoot) {
    let existingDirStat: fs.Stats | null = null;
    try {
      existingDirStat = fs.lstatSync(resolvedDir);
    } catch {
      existingDirStat = null;
    }
    if (existingDirStat) {
      if (existingDirStat.isSymbolicLink()) {
        throw new Error(`Refusing to bind IPC socket inside symlink directory: ${resolvedDir}`);
      }
      if (!existingDirStat.isDirectory()) {
        throw new Error(`IPC socket parent path is not a directory: ${resolvedDir}`);
      }
    }
  }

  if (isSharedTmpFallback || (!isExcludedSharedRoot && runtimeMode === 'local')) {
    ensureShortPrivateSocketDir(resolvedDir, 0o700);
    if (runtimeMode === 'local') {
      tightenLocalSocketAncestors(resolvedDir, excludedSharedRoots);
    }
  } else {
    let dirExisted = false;
    try {
      dirExisted = fs.lstatSync(resolvedDir).isDirectory();
    } catch {
      dirExisted = false;
    }
    if (!dirExisted) {
      const dirMode = runtimeMode === 'local' ? 0o700 : 0o750;
      fs.mkdirSync(resolvedDir, { recursive: true, mode: dirMode });
    }
    if (!isExcludedSharedRoot) {
      const postStat = fs.lstatSync(resolvedDir);
      if (postStat.isSymbolicLink() || !postStat.isDirectory()) {
        throw new Error(`Refusing to bind IPC socket inside unsafe directory: ${resolvedDir}`);
      }
    }
    if (runtimeMode === 'local') {
      tightenLocalSocketAncestors(resolvedDir, excludedSharedRoots);
    }
  }

  // Bind to a private sibling path first (under tightened umask) so `server.close()` can NEVER unlink canonicalPath.
  const boundPath = path.join(dir, `.p${crypto.randomBytes(5).toString('hex')}`);
  await listenOnPath(server, boundPath, (~socketMode) & 0o777);

  let ownDev: bigint;
  let ownIno: bigint;
  let boundInode: number;
  try {
    fs.chmodSync(boundPath, socketMode);
    const ownStat = fs.lstatSync(boundPath, { bigint: true });
    ownDev = ownStat.dev;
    ownIno = ownStat.ino;

    const bindLockPath = path.join(dir, `.${path.basename(canonicalPath)}.bind.lock`);
    const existingLockStat = fs.lstatSync(bindLockPath, { throwIfNoEntry: false });
    if (existingLockStat && (existingLockStat.isSymbolicLink() || !existingLockStat.isFile())) {
      throw new Error(`Refusing to use unsafe IPC bind lock path: ${bindLockPath}`);
    }

    // Serialize publish & stale-socket probe/replace across in-process and cross-process contenders
    // so two servers racing on a dead Unix socket can never both pass probing and clobber each other.
    boundInode = await withFileLock(
      bindLockPath,
      async () => {
        let published = false;
        for (let attempt = 0; attempt < 3 && !published; attempt += 1) {
          try {
            fs.linkSync(boundPath, canonicalPath);
            tryUnlinkQuiet(boundPath);
            const verify = fs.lstatSync(canonicalPath, { bigint: true });
            if (verify.dev === ownDev && verify.ino === ownIno) {
              published = true;
              break;
            }
            throw makeAddrInUseError(canonicalPath);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== 'EEXIST') {
              throw err;
            }
          }

          const lstatBigIntOrMissing = (): fs.BigIntStats | null => {
            try {
              return fs.lstatSync(canonicalPath, { bigint: true });
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
              throw err;
            }
          };
          const probeStaleOrThrow = async (phaseLabel: string): Promise<'refused' | 'missing'> => {
            const outcome = await probeUnixSocket(canonicalPath, probeTimeoutMs);
            if (outcome === 'connected') throw makeAddrInUseError(canonicalPath);
            if (outcome === 'inconclusive') {
              throw new Error(`IPC ${phaseLabel} inconclusive for ${canonicalPath}; refusing unsafe overwrite`);
            }
            return outcome;
          };

          // Canonical exists: verify it is a socket, then run 2-phase ECONNREFUSED-only liveness check.
          const existingStat = lstatBigIntOrMissing();
          if (!existingStat) continue;
          if (!existingStat.isSocket()) {
            throw new Error(`Refusing to unlink non-socket path: ${canonicalPath}`);
          }

          if ((await probeStaleOrThrow('liveness probe')) === 'missing') continue;

          // Second liveness check after confirming inode did not change.
          const recheckStat = lstatBigIntOrMissing();
          if (!recheckStat || recheckStat.dev !== existingStat.dev || recheckStat.ino !== existingStat.ino) {
            continue;
          }

          if ((await probeStaleOrThrow('second liveness probe')) === 'missing') continue;

          // Final inode verification immediately before rename (guards against unlocked external replacement).
          const finalStat = lstatBigIntOrMissing();
          if (!finalStat || finalStat.dev !== existingStat.dev || finalStat.ino !== existingStat.ino) {
            continue;
          }

          // Single atomic rename syscall under exclusive bind lock: zero window where canonicalPath is absent.
          fs.renameSync(boundPath, canonicalPath);
          const afterStat = fs.lstatSync(canonicalPath, { bigint: true });
          if (afterStat.dev === ownDev && afterStat.ino === ownIno) {
            published = true;
            break;
          }
          throw makeAddrInUseError(canonicalPath);
        }

        if (!published) {
          throw makeAddrInUseError(canonicalPath);
        }
        return fs.statSync(canonicalPath).ino;
      },
      {
        mode: socketMode,
        pollMs: 10,
        orphanGraceMs: 500,
        staleMs: Math.max(5_000, probeTimeoutMs * 10),
        timeoutMs: Math.max(5_000, probeTimeoutMs * 6),
      },
    );
  } catch (err) {
    await closeServerWithDrain(server, undefined, 250).catch(() => {});
    tryUnlinkQuiet(boundPath);
    throw err;
  }

  let closed = false;
  return {
    address: canonicalPath,
    isWindowsPipe: false,
    boundInode,
    async close(activeSockets?: ReadonlySet<net.Socket>): Promise<void> {
      if (closed) return;
      closed = true;
      await closeServerWithDrain(server, activeSockets, 500);
      tryUnlinkQuiet(boundPath);
      // Only remove canonicalPath if it still points to our exact inode (never unlink a newer server!).
      try {
        const cur = fs.lstatSync(canonicalPath, { bigint: true });
        if (cur.dev === ownDev && cur.ino === ownIno) {
          fs.unlinkSync(canonicalPath);
        }
      } catch {
        // Already removed or replaced
      }
    },
  };
}
