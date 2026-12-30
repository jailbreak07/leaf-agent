// Safe cross-platform IPC server binding & teardown:
// - POSIX: binds to private temp `.p<hex>`, applies socketMode BEFORE atomic `linkSync` / `renameSync`,
//   performs 2-phase `ECONNREFUSED`-only liveness check before replacing stale sockets, never unlinks live peers,
//   and in `--mode server` preserves existing systemd directory permissions (e.g. 0770 service-owner:service-group).
// - Windows: binds Named Pipe directly (kernel EADDRINUSE singleton guard) and provides bounded
//   connection draining on close so fast restarts never hit transient EADDRINUSE.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { withFileLock } from './file-lock.ts';
import {
  ensureShortPrivateSocketDir,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  POSIX_FALLBACK_TMP_DIR,
  resolveIpcEndpoint,
  type IpcRole,
} from './ipc-endpoint.ts';
import { assertRuntimeResource } from './test-guard.ts';

// Resolve at connection time: a directly bound peer can appear after client construction.
// Check the requested path before the resolver can lstat it, then guard the actual target.
export function resolveIpcClientAddress(
  explicit: string,
  role: IpcRole,
  options: { platform?: NodeJS.Platform; tmpDir?: string; cwd?: string } = {},
): string {
  assertRuntimeResource(explicit, 'socket', 'client');
  const { address } = resolveIpcEndpoint({ explicit, role, dataDir: options.cwd ?? process.cwd(), ...options });
  if (address !== explicit) assertRuntimeResource(address, 'socket', 'client');
  return address;
}

export interface BindIpcServerOptions {
  /** Final socket path or Windows Named Pipe address. */
  address: string;
  /** POSIX socket file mode (default 0o600 in local mode, 0o660 in server mode). */
  socketMode?: number;
  /** Runtime profile: `local` enforces strict 0o700 dir; `server` preserves existing dir modes (e.g. 0o770). */
  runtimeMode?: 'local' | 'server';
  /** Probe timeout in ms when checking an existing socket path (default 500ms). */
  probeTimeoutMs?: number;
  /** Optional environment override (e.g. `LEAF_DATA_DIR`) used to protect shared data roots from `0o700` tightening. */
  env?: NodeJS.ProcessEnv;
}

export interface BoundIpcHandle {
  readonly address: string;
  readonly isWindowsPipe: boolean;
  /** POSIX inode number recorded immediately after atomic publish; null on Windows Named Pipe. */
  readonly boundInode: number | null;
  /** Releases server + drains connections (1s bounded on Windows) and cleans up only if owned inode matches. */
  close(activeSockets?: ReadonlySet<net.Socket>): Promise<void>;
}

export type ProbeOutcome = 'connected' | 'refused' | 'missing' | 'inconclusive';
export type KernelProbeOutcome = ProbeOutcome | 'timeout' | 'unresponsive';

const KERNEL_PING_PROBE_ID = 'healthz-ping';
const KERNEL_PING_PROBE_FRAME = `{"id":"${KERNEL_PING_PROBE_ID}","op":"ping"}\n`;
const MAX_KERNEL_PROBE_BUFFER_BYTES = 64 * 1024;

export function probeUnixSocket(socketPath: string, timeoutMs = 500): Promise<ProbeOutcome> {
  return new Promise<ProbeOutcome>((resolve) => {
    assertRuntimeResource(socketPath, 'socket', 'client');
    let settled = false;
    const finish = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(outcome);
    };
    const sock = net.createConnection(socketPath);
    const timer = setTimeout(() => finish('inconclusive'), timeoutMs);
    timer.unref?.();
    sock.once('connect', () => finish('connected'));
    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') {
        finish('refused');
      } else if (err.code === 'ENOENT') {
        finish('missing');
      } else {
        finish('inconclusive');
      }
    });
  });
}

export interface ProbeKernelSocketOptions {
  timeoutMs?: number;
  authToken?: string | null;
  env?: NodeJS.ProcessEnv;
}

function resolveKernelProbeAuthToken(opts?: {
  authToken?: string | null;
  env?: NodeJS.ProcessEnv;
}): string | null {
  if (!opts) return null;
  const raw = opts.authToken !== undefined ? opts.authToken : opts.env?.LEAF_KERNEL_AUTH_TOKEN;
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

/**
 * Performs a bounded-timeout NDJSON `{ op: "ping" }` RPC round-trip against `socketPath`.
 * Unlike bare UDS `connect()` (which succeeds from the OS listen backlog even when `leaf-kernel`
 * is frozen under `SIGSTOP` or a wedged event loop), this verifies actual Kernel event-loop RPC liveness.
 */
export function probeKernelSocket(
  socketPath: string,
  timeoutMsOrOpts: number | ProbeKernelSocketOptions = 300,
): Promise<KernelProbeOutcome> {
  return new Promise<KernelProbeOutcome>((resolve) => {
    const opts: ProbeKernelSocketOptions =
      typeof timeoutMsOrOpts === 'number' ? { timeoutMs: timeoutMsOrOpts } : (timeoutMsOrOpts ?? {});
    const endpoint = resolveIpcClientAddress(socketPath, 'kernel', { tmpDir: opts.env?.TMPDIR });
    const timeoutMs = opts.timeoutMs ?? 300;
    const authToken = resolveKernelProbeAuthToken(opts);
    const pingFrame = authToken
      ? `${JSON.stringify({ id: KERNEL_PING_PROBE_ID, op: 'ping', authToken })}\n`
      : KERNEL_PING_PROBE_FRAME;
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(50, Math.trunc(timeoutMs)) : 300;
    let settled = false;
    let connected = false;
    let buf = '';
    const decoder = new StringDecoder('utf8');

    const sock = net.createConnection(endpoint);
    const finish = (outcome: KernelProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeAllListeners('data');
      sock.removeAllListeners('end');
      sock.removeAllListeners('close');
      sock.removeAllListeners('connect');
      sock.removeAllListeners('error');
      sock.on('error', () => {});
      if (!sock.destroyed) {
        sock.destroy();
      }
      resolve(outcome);
    };

    const inspectLines = (flushEof: boolean) => {
      if (flushEof) {
        buf += decoder.end();
      }
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            finish('unresponsive');
            return;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            finish('unresponsive');
            return;
          }
          const frame = parsed as Record<string, unknown>;
          if ('id' in frame) {
            if (frame.id === KERNEL_PING_PROBE_ID) {
              finish(frame.ok === true ? 'connected' : 'unresponsive');
              return;
            }
          }
        }
        nl = buf.indexOf('\n');
      }
      if (flushEof && !settled) {
        finish(connected ? 'unresponsive' : 'inconclusive');
      }
    };

    const timer = setTimeout(() => {
      finish('timeout');
    }, effectiveTimeoutMs);
    timer.unref?.();

    sock.once('connect', () => {
      if (settled) return;
      connected = true;
      sock.write(pingFrame, (err) => {
        if (err && !settled) {
          finish('unresponsive');
        }
      });
    });

    sock.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (Buffer.byteLength(buf, 'utf8') > MAX_KERNEL_PROBE_BUFFER_BYTES) {
        finish('unresponsive');
        return;
      }
      inspectLines(false);
    });

    sock.once('end', () => {
      if (settled) return;
      inspectLines(true);
    });

    sock.once('close', () => {
      if (settled) return;
      inspectLines(true);
    });

    sock.once('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      if (err.code === 'ECONNREFUSED') {
        finish('refused');
      } else if (err.code === 'ENOENT') {
        finish('missing');
      } else if (connected) {
        finish('unresponsive');
      } else {
        finish('inconclusive');
      }
    });
  });
}

export type SocketInodeMismatchReason = 'missing' | 'inode_mismatch' | 'stat_error';

export interface SocketInodeMismatchInfo {
  readonly socketPath: string;
  readonly reason: SocketInodeMismatchReason;
  readonly expectedInode: number;
  readonly observedInode: number | null;
  readonly error?: NodeJS.ErrnoException;
}

export interface SocketInodeWatchdogOptions {
  socketPath: string;
  expectedInode: number;
  intervalMs: number;
  onMismatch: (info: SocketInodeMismatchInfo) => void;
}

export interface SocketInodeWatchdogHandle {
  stop(): void;
}

/**
 * Periodically verifies that `socketPath` still resolves to `expectedInode`.
 * Fires `onMismatch` at most once and stops itself immediately on first mismatch or error.
 */
export function startSocketInodeWatchdog(
  opts: SocketInodeWatchdogOptions,
): SocketInodeWatchdogHandle {
  const intervalMs = Math.max(10, Math.trunc(opts.intervalMs));
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const trigger = (info: SocketInodeMismatchInfo) => {
    if (stopped) return;
    stop();
    opts.onMismatch(info);
  };

  const check = () => {
    if (stopped) return;
    try {
      const st = fs.statSync(opts.socketPath);
      if (st.ino !== opts.expectedInode) {
        trigger({
          socketPath: opts.socketPath,
          reason: 'inode_mismatch',
          expectedInode: opts.expectedInode,
          observedInode: st.ino,
        });
      }
    } catch (err) {
      const errnoErr = err as NodeJS.ErrnoException;
      const reason: SocketInodeMismatchReason =
        errnoErr?.code === 'ENOENT' ? 'missing' : 'stat_error';
      trigger({
        socketPath: opts.socketPath,
        reason,
        expectedInode: opts.expectedInode,
        observedInode: null,
        error: errnoErr,
      });
    }
  };

  timer = setInterval(check, intervalMs);
  timer.unref?.();

  return { stop };
}

export interface KernelSocketHealth {
  readonly ok: boolean;
  readonly outcome: KernelProbeOutcome;
  /** Whether top-level /healthz `ok` is true (requires a live responsive kernel RPC socket when configured). */
  readonly healthy: boolean;
}

export interface ProbeKernelSocketCachedOptions {
  timeoutMs?: number;
  ttlMs?: number;
  authToken?: string | null;
  env?: NodeJS.ProcessEnv;
}

interface CachedKernelSocketProbeEntry {
  result: KernelSocketHealth;
  expiresAt: number;
}

const kernelSocketProbeCache = new Map<string, CachedKernelSocketProbeEntry>();
const kernelSocketProbeInflight = new Map<string, Promise<KernelSocketHealth>>();

/**
 * Lightweight cached + in-flight-coalesced Kernel RPC `ping` probe for Gateway `/healthz`.
 * Reuses a 500ms TTL cache by default so concurrent `/healthz` probes never cause a connect storm
 * or pile up sockets when the Kernel process is frozen (`SIGSTOP`) or event-loop-wedged.
 */
export async function probeKernelSocketCached(
  socketPath: string | null | undefined,
  opts: ProbeKernelSocketCachedOptions = {},
): Promise<KernelSocketHealth> {
  const trimmed = typeof socketPath === 'string' ? socketPath.trim() : '';
  if (!trimmed) {
    return { ok: true, outcome: 'connected', healthy: true };
  }

  const now = Date.now();
  const ttlMs = Math.max(0, opts.ttlMs ?? 500);
  const authToken = resolveKernelProbeAuthToken(opts);
  const authCacheTag = authToken
    ? `1:${crypto.createHash('sha256').update(authToken, 'utf8').digest('hex').slice(0, 16)}`
    : '0';
  const endpoint = resolveIpcClientAddress(trimmed, 'kernel', { tmpDir: opts.env?.TMPDIR });
  const cacheKey = `${endpoint}\0${authCacheTag}`;
  const cached = ttlMs > 0 ? kernelSocketProbeCache.get(cacheKey) : undefined;
  if (cached && cached.expiresAt > now) {
    return cached.result;
  }

  const inflight = kernelSocketProbeInflight.get(cacheKey);
  if (inflight) return inflight;

  const timeoutMs = Math.max(50, opts.timeoutMs ?? 300);

  const promise = (async (): Promise<KernelSocketHealth> => {
    const outcome = await probeKernelSocket(endpoint, { timeoutMs, authToken });
    const ok = outcome === 'connected';
    const result: KernelSocketHealth = { ok, outcome, healthy: ok };
    if (ttlMs > 0) {
      if (kernelSocketProbeCache.size >= 64 && !kernelSocketProbeCache.has(cacheKey)) {
        const oldest = kernelSocketProbeCache.keys().next().value;
        if (oldest !== undefined) kernelSocketProbeCache.delete(oldest);
      }
      kernelSocketProbeCache.set(cacheKey, { result, expiresAt: Date.now() + ttlMs });
    } else {
      kernelSocketProbeCache.delete(cacheKey);
    }
    return result;
  })().finally(() => {
    kernelSocketProbeInflight.delete(cacheKey);
  });

  kernelSocketProbeInflight.set(cacheKey, promise);
  return promise;
}

function listenOnPath(server: net.Server, listenAddr: string, posixUmask?: number): Promise<void> {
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

function isSharedTmpLeafSocketDir(resolvedDir: string): boolean {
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

function tightenLocalSocketAncestors(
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

function makeAddrInUseError(address: string): NodeJS.ErrnoException {
  const err = new Error(`IPC endpoint already in use by a live server: ${address}`) as NodeJS.ErrnoException;
  err.code = 'EADDRINUSE';
  return err;
}

async function closeServerWithDrain(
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

function tryUnlinkQuiet(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    // Ignore
  }
}

/**
 * Binds `server` safely to either a POSIX Unix socket or a Windows Named Pipe.
 */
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
