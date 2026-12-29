/**
 * JSON-RPC 2.0 protocol types, constants, and `DesktopIpcClient` for `@leaf/desktop`.
 * Re-exported publicly by `ipc-transport.ts`.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  WINDOWS_PIPE_PREFIX,
  createUtf8LineDecoder,
  isWindowsNamedPipe,
  isWindowsPathLike,
  normalizeWindowsNamedPipe,
  resolveDefaultLocalDataDir,
  validateWindowsNamedPipeAddress,
} from '../../../packages/platform/src/index.ts';
import {
  HostBridgeError,
  type HostBridgeErrorCode,
  type HostBridgeKind,
  type LeafDesktopHostBridge,
} from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import { createInvokeHostBridge } from '../../../packages/platform/src/desktop-contracts/invoke-bridge.ts';
import { sanitizeFreeText } from './redact.ts';

export const JSONRPC_VERSION = '2.0' as const;
export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_HOST_BRIDGE_ERROR = -32000;
export const JSONRPC_UNAUTHORIZED = -32001;
export const SIDECAR_AUTH_TOKEN_ENV_VAR = 'LEAF_DESKTOP_SIDECAR_AUTH_TOKEN';
export const DEFAULT_MAX_IPC_LINE_BYTES = 2 * 1024 * 1024;
export const DESKTOP_SOCKET_FILE_MODE = 0o600;

export const SIDECAR_SHELL_METHODS = {
  auth: 'sidecar.auth',
  ping: 'sidecar.ping',
  windowCloseRequested: 'sidecar.window_close_requested',
  windowShow: 'sidecar.window_show',
  setTrayAvailable: 'sidecar.set_tray_available',
  updateBeginDrain: 'sidecar.update_begin_drain',
  updateCancelDrain: 'sidecar.update_cancel_drain',
  updateStatus: 'sidecar.update_status',
  setGatewayUrl: 'sidecar.set_gateway_url',
  setPanicHotkey: 'sidecar.set_panic_hotkey',
  systemWake: 'sidecar.system_wake',
} as const;

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly authToken?: string;
}
export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: { readonly code: HostBridgeErrorCode | string; readonly message: string };
}
export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: JsonRpcErrorObject;
}
export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params: unknown;
}

export interface DesktopIpcClientOptions {
  readonly socketPath?: string;
  readonly authToken?: string;
  readonly authTokenPath?: string;
  readonly autoReadAuthTokenFile?: boolean;
  readonly readable?: Readable;
  readonly writable?: Writable;
  readonly requestTimeoutMs?: number;
  readonly maxLineBytes?: number;
  readonly enforceSocketMode0600?: boolean;
}

export function resolveSidecarAuthTokenPath(
  socketPath: string,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (isWindowsNamedPipe(socketPath)) {
    const normalized = normalizeWindowsNamedPipe(socketPath);
    const pipeName = normalized.slice(WINDOWS_PIPE_PREFIX.length);
    const dataDir = resolveDefaultLocalDataDir({
      platform: 'win32',
      env,
      ...(homeDir !== undefined ? { homeDir } : {}),
    });
    return isWindowsPathLike(dataDir) || process.platform === 'win32' || dataDir.includes('\\')
      ? path.win32.join(dataDir, 'run', `${pipeName}.token`)
      : path.posix.join(dataDir, 'run', `${pipeName}.token`);
  }
  return `${socketPath}.token`;
}

function readSidecarAuthTokenFile(tokenPath: string, enforceMode0600: boolean): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(tokenPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw new HostBridgeError('fail_closed', `Cannot stat sidecar auth token (${code ?? 'stat_error'})`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new HostBridgeError('fail_closed', 'Refusing symlink or non-file sidecar auth token');
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new HostBridgeError('fail_closed', 'Sidecar auth token UID does not match current user');
  }
  if (enforceMode0600 && process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new HostBridgeError(
      'fail_closed',
      `Sidecar auth token must be 0600 (got 0o${(st.mode & 0o777).toString(8)})`,
    );
  }
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  if (!token) {
    throw new HostBridgeError('fail_closed', 'Sidecar auth token file is empty');
  }
  return token;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function assertClientSocketSafe(socketPath: string, enforceMode0600: boolean): void {
  if (isWindowsNamedPipe(socketPath)) {
    const check = validateWindowsNamedPipeAddress(socketPath);
    if (!check.ok) {
      throw new HostBridgeError('fail_closed', check.detail);
    }
    return;
  }
  const st = fs.lstatSync(socketPath);
  if (st.isSymbolicLink() || !st.isSocket()) {
    throw new HostBridgeError('fail_closed', 'Refusing symlink or non-socket desktop IPC endpoint');
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new HostBridgeError('fail_closed', 'Desktop IPC socket UID does not match current user');
  }
  if (enforceMode0600 && process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new HostBridgeError(
      'fail_closed',
      `Desktop IPC socket must be 0600 (got 0o${(st.mode & 0o777).toString(8)})`,
    );
  }
}

export class DesktopIpcClient {
  readonly #socketPath?: string;
  readonly #authToken?: string;
  readonly #authTokenPath?: string;
  readonly #autoReadAuthTokenFile: boolean;
  #readable?: Readable;
  #writable?: Writable;
  #socket: net.Socket | null = null;
  #pendingSocket: net.Socket | null = null;
  #connectingPromise: Promise<void> | null = null;
  readonly #timeoutMs: number;
  readonly #maxLineBytes: number;
  readonly #enforceMode: boolean;

  #seq = 0;
  #connected = false;
  #closed = false;
  #closeEpoch = 0;
  #connectionGen = 0;
  #onData?: (chunk: Buffer | string) => void;
  readonly #channelListeners = new Map<string, Set<(payload: unknown) => void>>();
  readonly #pending = new Map<
    string,
    {
      connGen: number;
      resolve: (r: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(opts: DesktopIpcClientOptions) {
    this.#socketPath = opts.socketPath;
    this.#authToken = typeof opts.authToken === 'string' && opts.authToken.trim() ? opts.authToken.trim() : undefined;
    this.#authTokenPath = opts.authTokenPath;
    this.#autoReadAuthTokenFile = opts.autoReadAuthTokenFile ?? true;
    this.#readable = opts.readable;
    this.#writable = opts.writable;
    this.#timeoutMs = Math.max(200, opts.requestTimeoutMs ?? 10_000);
    this.#maxLineBytes = Math.max(4096, opts.maxLineBytes ?? DEFAULT_MAX_IPC_LINE_BYTES);
    this.#enforceMode = opts.enforceSocketMode0600 ?? true;
  }

  async connect(): Promise<void> {
    if (this.#closed) throw new HostBridgeError('unavailable', 'IPC client closed');
    if (this.#connected) return;
    if (this.#connectingPromise) return await this.#connectingPromise;

    const connectEpoch = this.#closeEpoch;
    const inflight = this.#dial(connectEpoch).finally(() => {
      if (this.#connectingPromise === inflight) this.#connectingPromise = null;
    });
    this.#connectingPromise = inflight;
    return await inflight;
  }

  async #dial(connectEpoch: number): Promise<void> {
    let sock: net.Socket | null = null;
    if (this.#socketPath) {
      assertClientSocketSafe(this.#socketPath, this.#enforceMode);
      const dialAddr = isWindowsNamedPipe(this.#socketPath)
        ? normalizeWindowsNamedPipe(this.#socketPath)
        : this.#socketPath;
      sock = await new Promise<net.Socket>((resolve, reject) => {
        let settled = false;
        const s = net.createConnection(dialAddr);
        this.#pendingSocket = s;
        const fail = (msg: string) => {
          if (settled) return;
          settled = true;
          if (this.#pendingSocket === s) this.#pendingSocket = null;
          s.destroy();
          reject(new HostBridgeError('unavailable', sanitizeFreeText(msg)));
        };
        const onError = (err: Error) => fail(err.message);
        const onClose = () => fail('IPC client closed');
        s.once('error', onError);
        s.once('close', onClose);
        s.once('connect', () => {
          if (settled) return;
          settled = true;
          s.off('error', onError);
          s.off('close', onClose);
          if (this.#pendingSocket === s) this.#pendingSocket = null;
          resolve(s);
        });
      });
      if (this.#closed || this.#closeEpoch !== connectEpoch || sock.destroyed || !sock.writable) {
        if (!sock.destroyed) sock.destroy();
        throw new HostBridgeError('unavailable', 'IPC client closed');
      }
      const prevSock = this.#socket;
      const prevGen = this.#connectionGen;
      if (prevSock && prevSock !== sock) {
        if (this.#onData) prevSock.off('data', this.#onData);
        this.#onData = undefined;
        this.#socket = null;
        this.#connected = false;
        this.#rejectPendingForConnection(prevGen, 'IPC socket replaced');
        if (!prevSock.destroyed) prevSock.destroy();
      }
    } else if (!this.#readable || !this.#writable) {
      throw new Error('DesktopIpcClient requires socketPath or readable+writable streams');
    }

    const connGen = ++this.#connectionGen;
    const decoder = createUtf8LineDecoder((line) => this.#handleIncomingLine(line, connGen), {
      maxLineBytes: this.#maxLineBytes,
    });

    let onData: (chunk: Buffer | string) => void;
    if (sock) {
      const boundSock = sock;
      this.#socket = boundSock;
      this.#readable = boundSock;
      this.#writable = boundSock;
      onData = (chunk: Buffer | string) => {
        if (this.#connectionGen !== connGen || this.#socket !== boundSock) return;
        decoder.push(chunk);
      };
      this.#onData = onData;
      boundSock.on('data', onData);

      const detachSocket = (reason: string) => {
        if (this.#socket === boundSock && this.#connectionGen === connGen) {
          if (this.#onData === onData) {
            boundSock.off('data', onData);
            this.#onData = undefined;
          }
          this.#socket = null;
          this.#connected = false;
        }
        this.#rejectPendingForConnection(connGen, reason);
      };
      boundSock.once('close', () => detachSocket('IPC socket closed'));
      boundSock.on('error', (err) => {
        detachSocket(err.message);
        if (!boundSock.destroyed) boundSock.destroy();
      });
    } else {
      if (this.#readable && this.#onData) {
        this.#readable.off('data', this.#onData);
      }
      onData = (chunk: Buffer | string) => {
        if (this.#connectionGen !== connGen) return;
        decoder.push(chunk);
      };
      this.#onData = onData;
      this.#readable!.on('data', onData);
    }

    if (this.#socketPath && sock) {
      const boundSock = sock;
      const cleanupFailedDialSocket = (reason: string) => {
        if (this.#socket === boundSock && this.#connectionGen === connGen) {
          if (this.#onData === onData) {
            boundSock.off('data', onData);
            this.#onData = undefined;
          }
          this.#socket = null;
          this.#connected = false;
        }
        this.#rejectPendingForConnection(connGen, reason);
        if (!boundSock.destroyed) boundSock.destroy();
      };

      let effectiveToken = this.#authToken;
      if (!effectiveToken && this.#autoReadAuthTokenFile) {
        const tokenPath = this.#authTokenPath ?? resolveSidecarAuthTokenPath(this.#socketPath);
        try {
          effectiveToken = readSidecarAuthTokenFile(tokenPath, this.#enforceMode);
          // Guard against a brief startup window when a server replaces a stale socket path
          // and writes the sidecar .token file immediately after bindIpcServer resolves.
          if (!effectiveToken) {
            const tokenDeadline = Date.now() + 150;
            while (
              !effectiveToken &&
              Date.now() < tokenDeadline &&
              !this.#closed &&
              this.#closeEpoch === connectEpoch &&
              this.#socket === boundSock &&
              this.#connectionGen === connGen
            ) {
              await new Promise((r) => setTimeout(r, 15));
              effectiveToken = readSidecarAuthTokenFile(tokenPath, this.#enforceMode);
            }
          }
        } catch (err) {
          cleanupFailedDialSocket(err instanceof Error ? err.message : 'IPC auth token read failed');
          throw err;
        }
      }
      if (
        this.#closed ||
        this.#closeEpoch !== connectEpoch ||
        this.#socket !== boundSock ||
        this.#connectionGen !== connGen ||
        boundSock.destroyed ||
        !boundSock.writable
      ) {
        cleanupFailedDialSocket('IPC client closed');
        throw new HostBridgeError('unavailable', 'IPC client closed');
      }
      if (effectiveToken) {
        try {
          await this.#authenticateSocket(boundSock, effectiveToken, connectEpoch, connGen);
        } catch (err) {
          cleanupFailedDialSocket(err instanceof Error ? err.message : 'IPC auth failed');
          throw err;
        }
      }
    }

    if (
      this.#closed ||
      this.#closeEpoch !== connectEpoch ||
      this.#connectionGen !== connGen ||
      (sock && (this.#socket !== sock || sock.destroyed || !sock.writable))
    ) {
      if (sock) {
        if (this.#socket === sock && this.#connectionGen === connGen) {
          if (this.#onData === onData) {
            sock.off('data', onData);
            this.#onData = undefined;
          }
          this.#socket = null;
          this.#connected = false;
        }
        this.#rejectPendingForConnection(connGen, 'IPC client closed');
        if (!sock.destroyed) sock.destroy();
      }
      throw new HostBridgeError('unavailable', 'IPC client closed');
    }

    this.#connected = true;
  }

  async #authenticateSocket(
    sock: net.Socket,
    authToken: string,
    connectEpoch: number,
    connGen: number,
  ): Promise<void> {
    if (
      this.#closed ||
      this.#closeEpoch !== connectEpoch ||
      this.#socket !== sock ||
      this.#connectionGen !== connGen ||
      sock.destroyed ||
      !sock.writable
    ) {
      throw new HostBridgeError('fail_closed', '桌面宿主连接不可用');
    }
    const id = `rpc-auth-${++this.#seq}`;
    const frame: JsonRpcRequest = {
      jsonrpc: JSONRPC_VERSION,
      id,
      method: SIDECAR_SHELL_METHODS.auth,
      params: { token: authToken },
    };
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new HostBridgeError('fail_closed', 'IPC 鉴权超时'));
      }, this.#timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { connGen, timer, resolve, reject });
      try {
        sock.write(`${JSON.stringify(frame)}\n`, (err) => {
          if (!err) return;
          const existing = this.#pending.get(id);
          if (existing && existing.connGen === connGen) {
            clearTimeout(existing.timer);
            this.#pending.delete(id);
            existing.reject(new HostBridgeError('fail_closed', sanitizeFreeText(err.message)));
          }
        });
      } catch (err: unknown) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new HostBridgeError('fail_closed', sanitizeFreeText(err instanceof Error ? err.message : String(err))));
      }
    });
    if (this.#closed || this.#closeEpoch !== connectEpoch || this.#connectionGen !== connGen) {
      throw new HostBridgeError('unavailable', 'IPC client closed');
    }
    if (!isObj(result) || result.authenticated !== true) {
      throw new HostBridgeError('fail_closed', 'Sidecar IPC 鉴权未通过');
    }
  }

  async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.#connected) await this.connect();
    const out = this.#writable;
    const sock = this.#socket;
    const connGen = this.#connectionGen;
    if (
      this.#closed ||
      !this.#connected ||
      !out ||
      out.destroyed ||
      !out.writable ||
      (this.#socketPath && (!sock || sock !== out || sock.destroyed || !sock.writable))
    ) {
      throw new HostBridgeError('unavailable', '桌面宿主连接不可用');
    }

    const id = `rpc-${++this.#seq}`;
    const frame: JsonRpcRequest = {
      jsonrpc: JSONRPC_VERSION,
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new HostBridgeError('unavailable', `IPC 请求超时（${method}）`));
      }, this.#timeoutMs);
      timer.unref?.();

      this.#pending.set(id, {
        connGen,
        timer,
        resolve: (val) => resolve(val as T),
        reject,
      });

      const handleWriteError = (err: unknown) => {
        const message = sanitizeFreeText(err instanceof Error ? err.message : String(err));
        const existing = this.#pending.get(id);
        if (existing && existing.connGen === connGen) {
          clearTimeout(existing.timer);
          this.#pending.delete(id);
          existing.reject(new HostBridgeError('unavailable', message));
        }
        if (sock && this.#socket === sock && this.#connectionGen === connGen) {
          if (this.#onData) sock.off('data', this.#onData);
          this.#onData = undefined;
          this.#socket = null;
          this.#connected = false;
        }
        this.#rejectPendingForConnection(connGen, message);
        if (sock && !sock.destroyed) sock.destroy();
      };

      try {
        out.write(`${JSON.stringify(frame)}\n`, (err) => {
          if (err) handleWriteError(err);
        });
      } catch (err: unknown) {
        handleWriteError(err);
      }
    });
  }

  /** Adapter matching `InvokeFn` in `@leaf/desktop/contracts` `createInvokeHostBridge`. */
  invoke = async (command: string, args?: Record<string, unknown>): Promise<unknown> => await this.call(command, args);

  /** Adapter matching `ListenFn` in `@leaf/desktop/contracts` `createInvokeHostBridge`. */
  listen = (channel: string, handler: (payload: unknown) => void): (() => void) => {
    let set = this.#channelListeners.get(channel);
    if (!set) {
      set = new Set();
      this.#channelListeners.set(channel, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  };

  /** Creates a full shape-validated `LeafDesktopHostBridge` backed by this JSON-RPC 2.0 client. */
  createHostBridge(
    kind: Exclude<HostBridgeKind, 'mock'> = 'tauri',
    onError?: (error: HostBridgeError) => void,
  ): LeafDesktopHostBridge {
    return createInvokeHostBridge({ kind, invoke: this.invoke, listen: this.listen, onError });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#closeEpoch += 1;
    this.#connectionGen += 1;
    this.#connected = false;
    this.#connectingPromise = null;
    const pendingSock = this.#pendingSocket;
    this.#pendingSocket = null;
    if (pendingSock && !pendingSock.destroyed) pendingSock.destroy();
    if (this.#readable && this.#onData) {
      this.#readable.off('data', this.#onData);
      this.#onData = undefined;
    }
    this.#rejectAllPending('IPC client closed');
    const sock = this.#socket;
    this.#socket = null;
    if (sock && !sock.destroyed) {
      await new Promise<void>((resolve) => {
        sock.end(() => {
          sock.destroy();
          resolve();
        });
      });
    }
  }

  #handleIncomingLine(rawLine: string, connGen: number): void {
    if (this.#connectionGen !== connGen) return;
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isObj(msg) || msg.jsonrpc !== JSONRPC_VERSION) return;

    if (typeof msg.id === 'string' && this.#pending.has(msg.id)) {
      const pending = this.#pending.get(msg.id)!;
      if (pending.connGen !== connGen) return;
      this.#pending.delete(msg.id);
      clearTimeout(pending.timer);

      if (isObj(msg.error)) {
        const data = isObj(msg.error.data) ? msg.error.data : undefined;
        const code = (typeof data?.code === 'string' ? data.code : 'unavailable') as HostBridgeErrorCode;
        const message =
          typeof data?.message === 'string'
            ? data.message
            : typeof msg.error.message === 'string'
              ? msg.error.message
              : '宿主请求失败';
        pending.reject(new HostBridgeError(code, message));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === 'string') {
      const listeners = this.#channelListeners.get(msg.method);
      if (!listeners) return;
      for (const listener of [...listeners]) {
        try {
          listener(msg.params);
        } catch {
          // Isolate listener errors
        }
      }
    }
  }

  #rejectPendingForConnection(connGen: number, reason: string): void {
    for (const [id, entry] of this.#pending) {
      if (entry.connGen !== connGen) continue;
      clearTimeout(entry.timer);
      this.#pending.delete(id);
      entry.reject(new HostBridgeError('unavailable', sanitizeFreeText(reason)));
    }
  }

  #rejectAllPending(reason: string): void {
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      this.#pending.delete(id);
      entry.reject(new HostBridgeError('unavailable', sanitizeFreeText(reason)));
    }
  }
}
