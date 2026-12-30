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
import { withFileLock } from '../file-lock.ts';
import { resolveIpcClientAddress } from '../ipc-client-address.ts';
import {
  ensureShortPrivateSocketDir,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  POSIX_FALLBACK_TMP_DIR,
  resolveIpcEndpoint,
  type IpcRole,
} from '../ipc-endpoint.ts';
import { assertRuntimeResource } from '../test-guard.ts';

// Resolve at connection time: a directly bound peer can appear after client construction.
// Check the requested path before the resolver can lstat it, then guard the actual target.
export { resolveIpcClientAddress };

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

