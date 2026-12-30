/**
 * Line-delimited JSON-RPC 2.0 transport over stdio and/or `0600` Unix Domain Socket (or Windows
 * Named Pipe) for `DesktopSidecarHost`.
 *
 * Allows Tauri v2 shells (macOS/Windows/Linux) and headless Node 24 integration tests to drive
 * the 13 sidecar-backed `leaf_desktop_*` commands, receive `"leaf-desktop://event"` push frames, trigger `⌘W`
 * hide-on-close without stopping `@leaf/node`, and coordinate drain-safe update staging.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import type { Readable, Writable } from 'node:stream';
import {
  hydrateProcessEnvIfNeeded,
  type HydrateUserEnvironmentOptions,
} from '../../../../packages/node/src/index.ts';
import {
  applyGlobalFetchProxyFromEnv,
  bindIpcServer,
  createUtf8LineDecoder,
  isWindowsNamedPipe,
  mergeLoopbackNoProxy,
  normalizeGatewayConnectUrl,
  normalizeWindowsSeedPath,
  readEnvVar,
  readPathEnv,
  readProxyEnvConfig,
  resolveDesktopIpcEndpoint,
  syncProxyEnvToTarget,
  timingSafeEqualStr,
  validateWindowsNamedPipeAddress,
  writeAtomicPrivateFileSync,
  type ApplyGlobalFetchProxyOptions,
  type BoundIpcHandle,
  type DesktopIpcRole,
  type ResolvedDesktopIpcEndpoint,
} from '../../../../packages/platform/src/index.ts';
import {
  HostBridgeError,
  isHostBridgeError,
  type HostBridgeEvent,
} from '../../../../packages/platform/src/desktop-contracts/contracts.ts';
import {
  HOST_BRIDGE_COMMANDS,
  HOST_BRIDGE_EVENT_CHANNEL,
} from '../../../../packages/platform/src/desktop-contracts/invoke-bridge.ts';
import {
  DEFAULT_MAX_IPC_LINE_BYTES,
  DESKTOP_SOCKET_FILE_MODE,
  DesktopIpcClient,
  JSONRPC_HOST_BRIDGE_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JSONRPC_UNAUTHORIZED,
  JSONRPC_VERSION,
  SIDECAR_AUTH_TOKEN_ENV_VAR,
  SIDECAR_SHELL_METHODS,
  resolveSidecarAuthTokenPath,
  type DesktopIpcClientOptions,
  type JsonRpcErrorObject,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from '../ipc-client.ts';
import type { DesktopNodeWssSupervisor } from '../node-wss-supervisor.ts';
import { redactErrorMessage, redactOutboundPayload, sanitizeFreeText } from '../redact.ts';
import { bindLocalGatewaySession, isLocalGatewayUrl } from '../sidecar-extended.ts';
import { readSidecarAuthTokenFromStdin, DEFAULT_STDIN_AUTH_BOOTSTRAP_TIMEOUT_MS, MAX_STDIN_AUTH_BOOTSTRAP_LINE_BYTES, type ReadSidecarAuthTokenFromStdinOptions } from './auth.ts';
import * as protocol from './protocol.ts';
import {
  DesktopSidecarHost,
  type DesktopSidecarHostOptions,
} from '../sidecar-host.ts';
export {
  DEFAULT_MAX_IPC_LINE_BYTES,
  DESKTOP_SOCKET_FILE_MODE,
  DesktopIpcClient,
  JSONRPC_HOST_BRIDGE_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JSONRPC_UNAUTHORIZED,
  JSONRPC_VERSION,
  SIDECAR_AUTH_TOKEN_ENV_VAR,
  SIDECAR_SHELL_METHODS,
  normalizeWindowsSeedPath,
  resolveDesktopIpcEndpoint,
  resolveSidecarAuthTokenPath,
  validateWindowsNamedPipeAddress,
  type DesktopIpcClientOptions,
  type DesktopIpcRole,
  type JsonRpcErrorObject,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ResolvedDesktopIpcEndpoint,
};
const KNOWN_LEAF_DESKTOP_COMMANDS = new Set<string>([
  ...Object.values(HOST_BRIDGE_COMMANDS),
]);
export function resolveDefaultDesktopSidecarSocketPath(
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveDesktopIpcEndpoint({ homeDir, platform, role: 'sidecar' }).address;
}
export const DEFAULT_MAX_IPC_CONNECTIONS = 16;
export const DEFAULT_IPC_AUTH_HANDSHAKE_TIMEOUT_MS = 2_000;
export const SIDECAR_AUTH_STDIN_FLAG = '--auth-stdin';
export { readSidecarAuthTokenFromStdin, DEFAULT_STDIN_AUTH_BOOTSTRAP_TIMEOUT_MS, MAX_STDIN_AUTH_BOOTSTRAP_LINE_BYTES };
export type { ReadSidecarAuthTokenFromStdinOptions };
export interface DesktopIpcServerOptions {
  readonly supervisor?: Pick<DesktopNodeWssSupervisor, 'cliStatus'> &
    Partial<Pick<DesktopNodeWssSupervisor, 'handleSystemWake'>>;
  readonly host: DesktopSidecarHost;
  readonly socketPath?: string;
  readonly authToken?: string;
  readonly authTokenPath?: string;
  /**
   * Whether to persist the per-boot auth token to a `0o600` sidecar token file.
   * Defaults to `false` when `authToken` is explicitly injected (e.g. from Rust via anonymous
   * `stdin` first-line bootstrap, keeping the secret strictly in parent/child memory)
   * and `true` when `DesktopIpcServer` auto-generates its own per-boot token in standalone mode.
   */
  readonly writeAuthTokenFile?: boolean;
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly maxLineBytes?: number;
  readonly maxConnections?: number;
  readonly authHandshakeTimeoutMs?: number;
  readonly onRedaction?: (count: number, surface: string) => void;
}
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isValidRpcId = (id: unknown): id is string | number | null =>
  id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
export class DesktopIpcServer {
  readonly host: DesktopSidecarHost;
  readonly socketPath?: string;
  readonly authTokenPath?: string;
  private readonly _supervisor?: DesktopIpcServerOptions['supervisor'];
  private readonly _authToken: string | null;
  private readonly _writeAuthTokenFile: boolean;
  private readonly _stdin?: Readable;
  private readonly _stdout?: Writable;
  private readonly _maxLineBytes: number;
  private readonly _maxConnections: number;
  private readonly _authHandshakeTimeoutMs: number;
  private readonly _onRedaction: (count: number, surface: string) => void;
  private _boundHandle: BoundIpcHandle | null = null;
  private _tokenFileWritten = false;
  private readonly _allSockets = new Set<net.Socket>();
  private readonly _clients = new Set<net.Socket>();
  private readonly _unauthTimers = new Map<net.Socket, ReturnType<typeof setTimeout>>();
  private _unsubHost?: () => void;
  private _onStdinData?: (chunk: Buffer | string) => void;
  private _reportingRedaction = false;
  private _socketReady = false;
  private _started = false;
  private _gatewayGeneration = 0;
  private _closed = false;
  constructor(opts: DesktopIpcServerOptions) {
    this.host = opts.host;
    this._supervisor = opts.supervisor;
    this.socketPath = opts.socketPath;
    if (opts.authToken !== undefined) {
      const trimmedToken = opts.authToken.trim();
      if (!trimmedToken) {
        throw new Error('DesktopIpcServer authToken must be a non-empty string when provided');
      }
      this._authToken = trimmedToken;
      this._writeAuthTokenFile = Boolean(opts.socketPath && opts.writeAuthTokenFile === true);
    } else if (opts.socketPath) {
      this._authToken = crypto.randomBytes(32).toString('hex');
      this._writeAuthTokenFile = opts.writeAuthTokenFile ?? true;
    } else {
      this._authToken = null;
      this._writeAuthTokenFile = false;
    }
    this.authTokenPath =
      this.socketPath && this._writeAuthTokenFile
        ? opts.authTokenPath ?? resolveSidecarAuthTokenPath(this.socketPath)
        : undefined;
    this._stdin = opts.stdin;
    this._stdout = opts.stdout;
    this._maxLineBytes = Math.max(4096, opts.maxLineBytes ?? DEFAULT_MAX_IPC_LINE_BYTES);
    this._maxConnections = Math.max(1, Math.trunc(opts.maxConnections ?? DEFAULT_MAX_IPC_CONNECTIONS));
    this._authHandshakeTimeoutMs = Math.max(
      50,
      Math.trunc(opts.authHandshakeTimeoutMs ?? DEFAULT_IPC_AUTH_HANDSHAKE_TIMEOUT_MS),
    );
    this._onRedaction = opts.onRedaction ?? ((count, surface) => this.host.recordOutboundRedaction(count, surface));
  }
  get authToken(): string | null {
    return this._authToken;
  }
  async start(): Promise<void> {
    if (this._started) return;
    if (!this.socketPath && (!this._stdin || !this._stdout)) {
      throw new Error('DesktopIpcServer requires socketPath and/or stdin+stdout streams');
    }
    this._started = true;
    if (this.socketPath) {
      let bindAddress = this.socketPath;
      if (isWindowsNamedPipe(bindAddress)) {
        const pipeCheck = validateWindowsNamedPipeAddress(bindAddress);
        if (!pipeCheck.ok) {
          this._started = false;
          throw new Error(`Refusing unsafe Windows Named Pipe endpoint: ${pipeCheck.detail}`);
        }
        bindAddress = pipeCheck.address;
      }
      this._socketReady = false;
      const server = net.createServer((socket) => this._handleSocketClient(socket));
      server.maxConnections = this._maxConnections;
      try {
        // When binding a fresh Unix socket path, publish the 0600 auth token file BEFORE listen()
        // so polling clients never observe a listening socket before its .token file exists.
        // Skip pre-write if bindAddress already exists so a duplicate launcher cannot clobber a
        // live server's token file before bindIpcServer detects EADDRINUSE.
        if (
          this._writeAuthTokenFile &&
          this.authTokenPath &&
          this._authToken &&
          !isWindowsNamedPipe(bindAddress) &&
          !fs.existsSync(bindAddress)
        ) {
          writeAtomicPrivateFileSync(this.authTokenPath, `${this._authToken}\n`, {
            mode: DESKTOP_SOCKET_FILE_MODE,
            dirMode: 0o700,
            verifyParentStrict: true,
          });
          this._tokenFileWritten = true;
        }
        this._socketReady = true;
        this._boundHandle = await bindIpcServer(server, {
          address: bindAddress,
          runtimeMode: 'local',
          socketMode: DESKTOP_SOCKET_FILE_MODE,
        });
        if (this._closed) {
          this._socketReady = false;
          await this._boundHandle.close(this._allSockets);
          this._boundHandle = null;
          this._removeAuthTokenFile();
          return;
        }
        if (this._writeAuthTokenFile && this.authTokenPath && this._authToken && !this._tokenFileWritten) {
          writeAtomicPrivateFileSync(this.authTokenPath, `${this._authToken}\n`, {
            mode: DESKTOP_SOCKET_FILE_MODE,
            dirMode: 0o700,
            verifyParentStrict: true,
          });
          this._tokenFileWritten = true;
        }
      } catch (err) {
        this._socketReady = false;
        const handle = this._boundHandle;
        this._boundHandle = null;
        this._started = false;
        this._removeAuthTokenFile();
        if (handle) {
          await handle.close(this._allSockets).catch(() => {});
        }
        throw err;
      }
    }
    if (this._stdin && this._stdout) {
      const out = this._stdout;
      const decoder = createUtf8LineDecoder(
        (line) => void this._handleRawLine(line, (frame) => this._writeStreamLine(out, frame)),
        {
          maxLineBytes: this._maxLineBytes,
          onOversizedLine: (bytes) => this._writeStreamLine(out, this._oversizedError(bytes)),
        },
      );
      this._onStdinData = (chunk: Buffer | string) => decoder.push(chunk);
      this._stdin.on('data', this._onStdinData);
    }
    this._unsubHost = this.host.subscribe((event: HostBridgeEvent) => {
      if (event.type === 'runtime' && this._supervisor?.cliStatus) {
        event = { ...event, status: { ...event.status, ...this._cliInfo() } };
      }
      const { value: sanitizedEvent, redactions } = redactOutboundPayload(event);
      if (redactions > 0) this._reportRedaction(redactions, `event:${event.type}`);
      const notification: JsonRpcNotification = {
        jsonrpc: JSONRPC_VERSION,
        method: HOST_BRIDGE_EVENT_CHANNEL,
        params: sanitizedEvent,
      };
      if (this._stdout) this._writeStreamLine(this._stdout, notification);
      for (const client of this._clients) {
        this._writeSocketLine(client, notification);
      }
    });
  }
  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this._socketReady = false;
    this._unsubHost?.();
    this._unsubHost = undefined;
    if (this._stdin && this._onStdinData) {
      this._stdin.off('data', this._onStdinData);
      this._onStdinData = undefined;
    }
    if (this._boundHandle) {
      await this._boundHandle.close(this._allSockets);
      this._boundHandle = null;
    }
    this._removeAuthTokenFile();
    for (const timer of this._unauthTimers.values()) {
      clearTimeout(timer);
    }
    this._unauthTimers.clear();
    this._allSockets.clear();
    this._clients.clear();
  }
  private _clearUnauthTimer(socket: net.Socket): void {
    const timer = this._unauthTimers.get(socket);
    if (timer !== undefined) {
      clearTimeout(timer);
      this._unauthTimers.delete(socket);
    }
  }
  private _removeAuthTokenFile(): void {
    if (!this._tokenFileWritten || !this.authTokenPath) return;
    this._tokenFileWritten = false;
    try {
      fs.rmSync(this.authTokenPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
  private _handleSocketClient(socket: net.Socket): void {
    if (this._closed || !this._socketReady || this._allSockets.size >= this._maxConnections) {
      socket.destroy();
      return;
    }
    // Fail-closed: track raw socket for teardown, enforce a hard wall-clock handshake deadline,
    // and NEVER add to `_clients` broadcast list until per-boot auth token verification succeeds.
    this._allSockets.add(socket);
    const authTimer = setTimeout(() => {
      this._unauthTimers.delete(socket);
      if (!this._clients.has(socket) && !socket.destroyed) {
        socket.destroy();
      }
    }, this._authHandshakeTimeoutMs);
    authTimer.unref?.();
    this._unauthTimers.set(socket, authTimer);
    const decoder = createUtf8LineDecoder(
      (line) => void this._handleSocketRawLine(socket, line),
      {
        maxLineBytes: this._maxLineBytes,
        onOversizedLine: (bytes) => {
          this._writeSocketLine(socket, this._oversizedError(bytes));
          if (!this._clients.has(socket)) {
            this._endAndDestroySocket(socket);
          }
        },
      },
    );
    socket.on('data', (chunk: Buffer) => {
      if (socket.destroyed || this._closed) return;
      decoder.push(chunk);
    });
    const cleanup = () => {
      this._clearUnauthTimer(socket);
      this._allSockets.delete(socket);
      this._clients.delete(socket);
    };
    socket.once('close', cleanup);
    socket.once('error', cleanup);
  }
  private _endAndDestroySocket(socket: net.Socket): void {
    this._clearUnauthTimer(socket);
    if (socket.destroyed) return;
    const destroyTimer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 250);
    destroyTimer.unref?.();
    socket.end(() => {
      clearTimeout(destroyTimer);
      if (!socket.destroyed) socket.destroy();
    });
  }
  private _rejectUnauthorizedSocket(socket: net.Socket, reqId: string | number | null): void {
    this._clearUnauthTimer(socket);
    this._clients.delete(socket);
    this._writeSocketLine(socket, {
      jsonrpc: JSONRPC_VERSION,
      id: reqId,
      error: {
        code: JSONRPC_UNAUTHORIZED,
        message: 'Unauthorized sidecar IPC client',
        data: { code: 'fail_closed', message: 'Unauthorized sidecar IPC client' },
      },
    });
    this._endAndDestroySocket(socket);
  }
  private async _handleSocketRawLine(socket: net.Socket, rawLine: string): Promise<void> { return protocol.handleSocketRawLine(this, socket, rawLine); }
  private _oversizedError(bytes: number): JsonRpcResponse { return protocol.oversizedError(this, bytes); }
  private async _handleRawLine(rawLine: string, reply: (response: JsonRpcResponse) => void): Promise<void> { return protocol.handleRawLine(this, rawLine, reply); }
  private async _dispatchParsedRequest(method: string, params: Record<string, unknown> | undefined, hasId: boolean, reqId: string | number | null, reply: (response: JsonRpcResponse) => void): Promise<void> { return protocol.dispatchParsedRequest(this, method, params, hasId, reqId, reply); }
  private async _dispatchMethod(method: string, params?: Record<string, unknown>): Promise<unknown> { return protocol.dispatchMethod(this, method, params); }
  private _cliInfo() { const connectionLabel = this._supervisor?.cliStatus; return connectionLabel ? { connectionOwner: 'cli', connectionLabel } : {}; }
  private _toJsonRpcError(err: unknown, method: string): JsonRpcErrorObject { return protocol.toJsonRpcError(this, err, method); }
  private _reportRedaction(count: number, surface: string): void { return protocol.reportRedaction(this, count, surface); }
  private _writeSocketLine(socket: net.Socket, payload: JsonRpcResponse | JsonRpcNotification): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Peer disconnected concurrently
    }
  }
  private _writeStreamLine(stream: Writable, payload: JsonRpcResponse | JsonRpcNotification): void {
    if (stream.destroyed || !stream.writable) return;
    try {
      stream.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Stream closed concurrently
    }
  }
}
