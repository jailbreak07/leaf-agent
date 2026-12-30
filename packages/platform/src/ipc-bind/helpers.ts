import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withFileLock } from '../file-lock.ts';
import {
  ensureShortPrivateSocketDir,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  POSIX_FALLBACK_TMP_DIR,
  type IpcRole,
} from '../ipc-endpoint.ts';
import {
  probeUnixSocket,
  type BindIpcServerOptions,
  type BoundIpcHandle,
} from './probes.ts';

export function listenOnPath(server: net.Server, listenAddr: string, posixUmask?: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    let prevUmask: number | undefined;
    if (posixUmask !== undefined && process.platform !== 'win32' && typeof process.umask === 'function') {
      try {
        prevUmask = process.umask(posixUmask);
      } catch {
        prevUmask = undefined;
      }
    }
    try {
      server.listen(listenAddr);
    } finally {
      if (prevUmask !== undefined) {
        try {
          process.umask(prevUmask);
        } catch {
          // Ignore in worker threads
        }
      }
    }
  });
}

function addPathAndAncestors(targetSet: Set<string>, rawPath: string): void {
  let cur = path.resolve(rawPath);
  for (;;) {
    if (targetSet.has(cur)) break;
    targetSet.add(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

const BUILT_IN_SHARED_DATA_ROOTS = ['/var/lib/leaf', '/var/lib/leaf-dev'] as const;

function isPathWithinRoot(candidate: string | undefined, root: string): boolean {
  if (!candidate) return false;
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function buildExcludedSharedDirs(
  env: NodeJS.ProcessEnv = process.env,
  targetPath?: string,
): Set<string> {
  const excluded = new Set<string>([
    '/',
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    '/var/tmp',
    '/private/var/tmp',
    '/var/lib',
    '/private/var/lib',
    '/var/lib/leaf',
    '/private/var/lib/leaf',
    '/var/lib/leaf-dev',
    '/private/var/lib/leaf-dev',
    '/run',
    '/var/run',
    '/dev',
    '/dev/shm',
    '/usr',
    '/etc',
    '/private/etc',
    '/srv',
    '/opt',
    '/home',
    '/Users',
  ]);
  for (const getter of [() => os.tmpdir(), () => os.homedir()]) {
    try {
      const resolved = path.resolve(getter());
      excluded.add(resolved);
      excluded.add(fs.realpathSync(resolved));
    } catch {
      // Ignore unresolvable home/tmp
    }
  }
  // Never tighten shared Leaf data roots (`LEAF_DATA_DIR`, `/var/lib/leaf`, `/var/lib/leaf-dev`)
  // or any ancestor needed to traverse into them to `0o700` (which would strip `0751`/`0750` traversal bits).
  const sharedDataRoots: string[] = [...BUILT_IN_SHARED_DATA_ROOTS];
  const envDataDir = env.LEAF_DATA_DIR?.trim();
  if (envDataDir) sharedDataRoots.push(envDataDir);
  // Keep the literal built-in roots and their ancestors in the exclusion set,
  // while avoiding metadata probes against production mounts for an isolated
  // target and isolated LEAF_DATA_DIR. Custom data roots still get their
  // realpath alias so shared-root traversal protection remains intact.
  const skipBuiltInRealpath = targetPath !== undefined &&
    !BUILT_IN_SHARED_DATA_ROOTS.some(root => isPathWithinRoot(targetPath, root)) &&
    !BUILT_IN_SHARED_DATA_ROOTS.some(root => isPathWithinRoot(envDataDir, root));
  for (const root of sharedDataRoots) {
    try {
      const resolved = path.resolve(root);
      addPathAndAncestors(excluded, resolved);
      const isBuiltInRoot = BUILT_IN_SHARED_DATA_ROOTS.some(builtIn => path.resolve(builtIn) === resolved);
      if (!isBuiltInRoot || !skipBuiltInRealpath) {
        addPathAndAncestors(excluded, fs.realpathSync(resolved));
      }
    } catch {
      // Directory may not exist yet; resolved path and its ancestors were already added above.
    }
  }
  return excluded;
}

export function isSharedTmpLeafSocketDir(resolvedDir: string): boolean {
  const base = path.basename(resolvedDir);
  if (!/^leaf-(?:\d+|user|[a-z0-9_-]+-\d+)$/.test(base)) return false;
  const parent = path.dirname(resolvedDir);
  const sharedParents = new Set<string>([POSIX_FALLBACK_TMP_DIR, '/private/tmp']);
  try {
    const tmp = path.resolve(os.tmpdir());
    sharedParents.add(tmp);
    sharedParents.add(fs.realpathSync(tmp));
  } catch {
    // Ignore unresolvable tmpdir
  }
  if (sharedParents.has(parent)) return true;
  try {
    return sharedParents.has(fs.realpathSync(parent));
  } catch {
    return false;
  }
}

export function tightenLocalSocketAncestors(
  leafDir: string,
  excluded: ReadonlySet<string> = buildExcludedSharedDirs(),
): void {
  if (process.platform === 'win32') return;
  let cur = path.resolve(leafDir);
  for (let depth = 0; depth < 4; depth += 1) {
    if (excluded.has(cur)) break;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) break;
    try {
      const real = fs.realpathSync(cur);
      if (excluded.has(real)) break;
    } catch {
      break;
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) break;
    if ((st.mode & 0o777) !== 0o700) {
      try {
        fs.chmodSync(cur, 0o700);
      } catch {
        // Best-effort on special filesystems
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

export function makeAddrInUseError(address: string): NodeJS.ErrnoException {
  const err = new Error(`IPC endpoint already in use by a live server: ${address}`) as NodeJS.ErrnoException;
  err.code = 'EADDRINUSE';
  return err;
}

export async function closeServerWithDrain(
  server: net.Server,
  activeSockets?: ReadonlySet<net.Socket>,
  drainTimeoutMs = 1_000,
): Promise<void> {
  const sockets = activeSockets ? [...activeSockets] : [];
  for (const sock of sockets) {
    if (!sock.destroyed) {
      try {
        sock.end();
      } catch {
        // Ignore
      }
    }
  }

  let forceTimer: ReturnType<typeof setTimeout> | null = null;
  if (sockets.length > 0) {
    forceTimer = setTimeout(() => {
      for (const sock of sockets) {
        if (!sock.destroyed) sock.destroy();
      }
    }, Math.min(200, drainTimeoutMs));
    forceTimer.unref?.();
  }

  await new Promise<void>((resolve) => {
    const hardTimer = setTimeout(() => {
      for (const sock of sockets) {
        if (!sock.destroyed) sock.destroy();
      }
      resolve();
    }, drainTimeoutMs);
    hardTimer.unref?.();

    server.close(() => {
      clearTimeout(hardTimer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve();
    });
  });
}

export function tryUnlinkQuiet(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    // Ignore
  }
}

/**
 * Binds `server` safely to either a POSIX Unix socket or a Windows Named Pipe.
 */

export { probeUnixSocket } from './probes.ts';
