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
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  hydrateProcessEnvIfNeeded,
  type HydrateUserEnvironmentOptions,
} from '../../../packages/node/src/index.ts';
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
} from '../../../packages/platform/src/index.ts';
import {
  HostBridgeError,
  isHostBridgeError,
  type HostBridgeEvent,
} from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import {
  HOST_BRIDGE_COMMANDS,
  HOST_BRIDGE_EVENT_CHANNEL,
} from '../../../packages/platform/src/desktop-contracts/invoke-bridge.ts';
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
} from './ipc-client.ts';
import type { DesktopNodeWssSupervisor } from './node-wss-supervisor.ts';
import { redactErrorMessage, redactOutboundPayload, sanitizeFreeText } from './redact.ts';
import { bindLocalGatewaySession, isLocalGatewayUrl } from './sidecar-extended.ts';
import {
  DesktopSidecarHost,
  type DesktopSidecarHostOptions,
} from './sidecar-host.ts';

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
export const DEFAULT_STDIN_AUTH_BOOTSTRAP_TIMEOUT_MS = 5_000;
export const MAX_STDIN_AUTH_BOOTSTRAP_LINE_BYTES = 1_024;

export interface ReadSidecarAuthTokenFromStdinOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  /**
   * When `true` (e.g. `LEAF_DESKTOP_EXIT_ON_STDIN_EOF=1`), resumes `stdin` after detaching
   * the bootstrap `'data'` listener so Node keeps `stdin` in flowing mode and immediately
   * observes `'end'` / `'close'` if the parent process exits or is `SIGKILL`ed.
   */
  readonly keepFlowingForEof?: boolean;
}

/**
 * Reads a single newline-delimited per-boot `sidecar.auth` token from an anonymous `stdin` pipe
 * without exposing the secret in `argv` or `envp` (`/proc/<pid>/environ`).
 */
export function readSidecarAuthTokenFromStdin(
  stdin: Readable,
  opts: ReadSidecarAuthTokenFromStdinOptions = {},
): Promise<string> {
  const timeoutMs = Math.max(50, Math.trunc(opts.timeoutMs ?? DEFAULT_STDIN_AUTH_BOOTSTRAP_TIMEOUT_MS));
  const maxBytes = Math.max(64, Math.trunc(opts.maxBytes ?? MAX_STDIN_AUTH_BOOTSTRAP_LINE_BYTES));
  const keepFlowingForEof = opts.keepFlowingForEof === true;

  return new Promise<string>((resolve, reject) => {
    if (stdin.destroyed || stdin.readableEnded) {
      reject(new Error('Sidecar auth stdin closed before bootstrap token frame'));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (keepFlowing: boolean): void => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('close', onClose);
      stdin.off('error', onError);
      // Node's Readable.removeListener('data') sets readableFlowing = false when the last
      // 'data' listener detaches; re-enable flowing mode when stdin carries parent-EOF liveness.
      if (keepFlowing && !stdin.destroyed && !stdin.readableEnded) {
        stdin.resume();
      }
    };

    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      cleanup(false);
      reject(new Error(message));
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx < 0) {
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          fail(`Sidecar auth stdin token frame exceeded ${maxBytes} bytes`);
          return;
        }
        chunks.push(buf);
        return;
      }

      const slice = buf.subarray(0, nlIdx);
      if (totalBytes + slice.length > maxBytes) {
        fail(`Sidecar auth stdin token frame exceeded ${maxBytes} bytes`);
        return;
      }
      chunks.push(slice);
      const rawLine = Buffer.concat(chunks, totalBytes + slice.length)
        .toString('utf8')
        .replace(/\r$/, '')
        .trim();
      if (!rawLine || /[\s\x00-\x1f\x7f]/.test(rawLine)) {
        fail('Sidecar auth stdin bootstrap token is empty or contains invalid characters');
        return;
      }
      settled = true;
      cleanup(keepFlowingForEof);
      resolve(rawLine);
    };

    const onEnd = (): void => fail('Sidecar auth stdin reached EOF before bootstrap token newline');
    const onClose = (): void => fail('Sidecar auth stdin closed before bootstrap token newline');
    const onError = (err: unknown): void =>
      fail(`Sidecar auth stdin read error: ${err instanceof Error ? err.message : String(err)}`);

    const timer = setTimeout(() => {
      fail(`Timed out after ${timeoutMs}ms waiting for sidecar auth token on stdin`);
    }, timeoutMs);
    timer.unref?.();

    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.once('close', onClose);
    stdin.once('error', onError);
    stdin.resume();
  });
}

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
  readonly #supervisor?: DesktopIpcServerOptions['supervisor'];
  readonly #authToken: string | null;
  readonly #writeAuthTokenFile: boolean;
  readonly #stdin?: Readable;
  readonly #stdout?: Writable;
  readonly #maxLineBytes: number;
  readonly #maxConnections: number;
  readonly #authHandshakeTimeoutMs: number;
  readonly #onRedaction: (count: number, surface: string) => void;

  #boundHandle: BoundIpcHandle | null = null;
  #tokenFileWritten = false;
  readonly #allSockets = new Set<net.Socket>();
  readonly #clients = new Set<net.Socket>();
  readonly #unauthTimers = new Map<net.Socket, ReturnType<typeof setTimeout>>();
  #unsubHost?: () => void;
  #onStdinData?: (chunk: Buffer | string) => void;
  #reportingRedaction = false;
  #socketReady = false;
  #started = false;
  #gatewayGeneration = 0;
  #closed = false;

  constructor(opts: DesktopIpcServerOptions) {
    this.host = opts.host;
    this.#supervisor = opts.supervisor;
    this.socketPath = opts.socketPath;
    if (opts.authToken !== undefined) {
      const trimmedToken = opts.authToken.trim();
      if (!trimmedToken) {
        throw new Error('DesktopIpcServer authToken must be a non-empty string when provided');
      }
      this.#authToken = trimmedToken;
      this.#writeAuthTokenFile = Boolean(opts.socketPath && opts.writeAuthTokenFile === true);
    } else if (opts.socketPath) {
      this.#authToken = crypto.randomBytes(32).toString('hex');
      this.#writeAuthTokenFile = opts.writeAuthTokenFile ?? true;
    } else {
      this.#authToken = null;
      this.#writeAuthTokenFile = false;
    }
    this.authTokenPath =
      this.socketPath && this.#writeAuthTokenFile
        ? opts.authTokenPath ?? resolveSidecarAuthTokenPath(this.socketPath)
        : undefined;
    this.#stdin = opts.stdin;
    this.#stdout = opts.stdout;
    this.#maxLineBytes = Math.max(4096, opts.maxLineBytes ?? DEFAULT_MAX_IPC_LINE_BYTES);
    this.#maxConnections = Math.max(1, Math.trunc(opts.maxConnections ?? DEFAULT_MAX_IPC_CONNECTIONS));
    this.#authHandshakeTimeoutMs = Math.max(
      50,
      Math.trunc(opts.authHandshakeTimeoutMs ?? DEFAULT_IPC_AUTH_HANDSHAKE_TIMEOUT_MS),
    );
    this.#onRedaction = opts.onRedaction ?? ((count, surface) => this.host.recordOutboundRedaction(count, surface));
  }

  get authToken(): string | null {
    return this.#authToken;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    if (!this.socketPath && (!this.#stdin || !this.#stdout)) {
      throw new Error('DesktopIpcServer requires socketPath and/or stdin+stdout streams');
    }
    this.#started = true;

    if (this.socketPath) {
      let bindAddress = this.socketPath;
      if (isWindowsNamedPipe(bindAddress)) {
        const pipeCheck = validateWindowsNamedPipeAddress(bindAddress);
        if (!pipeCheck.ok) {
          this.#started = false;
          throw new Error(`Refusing unsafe Windows Named Pipe endpoint: ${pipeCheck.detail}`);
        }
        bindAddress = pipeCheck.address;
      }
      this.#socketReady = false;
      const server = net.createServer((socket) => this.#handleSocketClient(socket));
      server.maxConnections = this.#maxConnections;
      try {
        // When binding a fresh Unix socket path, publish the 0600 auth token file BEFORE listen()
        // so polling clients never observe a listening socket before its .token file exists.
        // Skip pre-write if bindAddress already exists so a duplicate launcher cannot clobber a
        // live server's token file before bindIpcServer detects EADDRINUSE.
        if (
          this.#writeAuthTokenFile &&
          this.authTokenPath &&
          this.#authToken &&
          !isWindowsNamedPipe(bindAddress) &&
          !fs.existsSync(bindAddress)
        ) {
          writeAtomicPrivateFileSync(this.authTokenPath, `${this.#authToken}\n`, {
            mode: DESKTOP_SOCKET_FILE_MODE,
            dirMode: 0o700,
            verifyParentStrict: true,
          });
          this.#tokenFileWritten = true;
        }
        this.#socketReady = true;
        this.#boundHandle = await bindIpcServer(server, {
          address: bindAddress,
          runtimeMode: 'local',
          socketMode: DESKTOP_SOCKET_FILE_MODE,
        });
        if (this.#closed) {
          this.#socketReady = false;
          await this.#boundHandle.close(this.#allSockets);
          this.#boundHandle = null;
          this.#removeAuthTokenFile();
          return;
        }
        if (this.#writeAuthTokenFile && this.authTokenPath && this.#authToken && !this.#tokenFileWritten) {
          writeAtomicPrivateFileSync(this.authTokenPath, `${this.#authToken}\n`, {
            mode: DESKTOP_SOCKET_FILE_MODE,
            dirMode: 0o700,
            verifyParentStrict: true,
          });
          this.#tokenFileWritten = true;
        }
      } catch (err) {
        this.#socketReady = false;
        const handle = this.#boundHandle;
        this.#boundHandle = null;
        this.#started = false;
        this.#removeAuthTokenFile();
        if (handle) {
          await handle.close(this.#allSockets).catch(() => {});
        }
        throw err;
      }
    }

    if (this.#stdin && this.#stdout) {
      const out = this.#stdout;
      const decoder = createUtf8LineDecoder(
        (line) => void this.#handleRawLine(line, (frame) => this.#writeStreamLine(out, frame)),
        {
          maxLineBytes: this.#maxLineBytes,
          onOversizedLine: (bytes) => this.#writeStreamLine(out, this.#oversizedError(bytes)),
        },
      );
      this.#onStdinData = (chunk: Buffer | string) => decoder.push(chunk);
      this.#stdin.on('data', this.#onStdinData);
    }

    this.#unsubHost = this.host.subscribe((event: HostBridgeEvent) => {
      if (event.type === 'runtime' && this.#supervisor?.cliStatus) {
        event = { ...event, status: { ...event.status, ...this.#cliInfo() } };
      }
      const { value: sanitizedEvent, redactions } = redactOutboundPayload(event);
      if (redactions > 0) this.#reportRedaction(redactions, `event:${event.type}`);
      const notification: JsonRpcNotification = {
        jsonrpc: JSONRPC_VERSION,
        method: HOST_BRIDGE_EVENT_CHANNEL,
        params: sanitizedEvent,
      };
      if (this.#stdout) this.#writeStreamLine(this.#stdout, notification);
      for (const client of this.#clients) {
        this.#writeSocketLine(client, notification);
      }
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#socketReady = false;
    this.#unsubHost?.();
    this.#unsubHost = undefined;

    if (this.#stdin && this.#onStdinData) {
      this.#stdin.off('data', this.#onStdinData);
      this.#onStdinData = undefined;
    }

    if (this.#boundHandle) {
      await this.#boundHandle.close(this.#allSockets);
      this.#boundHandle = null;
    }
    this.#removeAuthTokenFile();
    for (const timer of this.#unauthTimers.values()) {
      clearTimeout(timer);
    }
    this.#unauthTimers.clear();
    this.#allSockets.clear();
    this.#clients.clear();
  }

  #clearUnauthTimer(socket: net.Socket): void {
    const timer = this.#unauthTimers.get(socket);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#unauthTimers.delete(socket);
    }
  }

  #removeAuthTokenFile(): void {
    if (!this.#tokenFileWritten || !this.authTokenPath) return;
    this.#tokenFileWritten = false;
    try {
      fs.rmSync(this.authTokenPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  }

  #handleSocketClient(socket: net.Socket): void {
    if (this.#closed || !this.#socketReady || this.#allSockets.size >= this.#maxConnections) {
      socket.destroy();
      return;
    }
    // Fail-closed: track raw socket for teardown, enforce a hard wall-clock handshake deadline,
    // and NEVER add to `#clients` broadcast list until per-boot auth token verification succeeds.
    this.#allSockets.add(socket);
    const authTimer = setTimeout(() => {
      this.#unauthTimers.delete(socket);
      if (!this.#clients.has(socket) && !socket.destroyed) {
        socket.destroy();
      }
    }, this.#authHandshakeTimeoutMs);
    authTimer.unref?.();
    this.#unauthTimers.set(socket, authTimer);

    const decoder = createUtf8LineDecoder(
      (line) => void this.#handleSocketRawLine(socket, line),
      {
        maxLineBytes: this.#maxLineBytes,
        onOversizedLine: (bytes) => {
          this.#writeSocketLine(socket, this.#oversizedError(bytes));
          if (!this.#clients.has(socket)) {
            this.#endAndDestroySocket(socket);
          }
        },
      },
    );

    socket.on('data', (chunk: Buffer) => {
      if (socket.destroyed || this.#closed) return;
      decoder.push(chunk);
    });
    const cleanup = () => {
      this.#clearUnauthTimer(socket);
      this.#allSockets.delete(socket);
      this.#clients.delete(socket);
    };
    socket.once('close', cleanup);
    socket.once('error', cleanup);
  }

  #endAndDestroySocket(socket: net.Socket): void {
    this.#clearUnauthTimer(socket);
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

  #rejectUnauthorizedSocket(socket: net.Socket, reqId: string | number | null): void {
    this.#clearUnauthTimer(socket);
    this.#clients.delete(socket);
    this.#writeSocketLine(socket, {
      jsonrpc: JSONRPC_VERSION,
      id: reqId,
      error: {
        code: JSONRPC_UNAUTHORIZED,
        message: 'Unauthorized sidecar IPC client',
        data: { code: 'fail_closed', message: 'Unauthorized sidecar IPC client' },
      },
    });
    this.#endAndDestroySocket(socket);
  }

  async #handleSocketRawLine(socket: net.Socket, rawLine: string): Promise<void> {
    if (socket.destroyed || this.#closed) return;
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.#writeSocketLine(socket, {
        jsonrpc: JSONRPC_VERSION,
        id: null,
        error: { code: JSONRPC_PARSE_ERROR, message: 'Malformed JSON-RPC 2.0 frame' },
      });
      if (!this.#clients.has(socket)) {
        this.#endAndDestroySocket(socket);
      }
      return;
    }

    if (!isObj(parsed) || parsed.jsonrpc !== JSONRPC_VERSION || typeof parsed.method !== 'string' || !parsed.method.trim()) {
      const id = isObj(parsed) && isValidRpcId(parsed.id) ? parsed.id : null;
      this.#writeSocketLine(socket, {
        jsonrpc: JSONRPC_VERSION,
        id,
        error: { code: JSONRPC_INVALID_REQUEST, message: 'Request must be a JSON-RPC 2.0 object with a non-empty method' },
      });
      if (!this.#clients.has(socket)) {
        this.#endAndDestroySocket(socket);
      }
      return;
    }

    const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
    const reqId: string | number | null = hasId && isValidRpcId(parsed.id) ? parsed.id : null;
    if (hasId && !isValidRpcId(parsed.id)) {
      this.#writeSocketLine(socket, {
        jsonrpc: JSONRPC_VERSION,
        id: null,
        error: { code: JSONRPC_INVALID_REQUEST, message: 'Invalid JSON-RPC id type' },
      });
      if (!this.#clients.has(socket)) {
        this.#endAndDestroySocket(socket);
      }
      return;
    }

    const expectedToken = this.#authToken;
    const method = parsed.method.trim();
    const isAuthMethod = method === SIDECAR_SHELL_METHODS.auth;

    if (!this.#clients.has(socket)) {
      const candidateToken = isAuthMethod
        ? isObj(parsed.params) && typeof parsed.params.token === 'string'
          ? parsed.params.token
          : typeof parsed.authToken === 'string'
            ? parsed.authToken
            : ''
        : typeof parsed.authToken === 'string'
          ? parsed.authToken
          : '';
      if (!expectedToken || !candidateToken || !timingSafeEqualStr(candidateToken, expectedToken)) {
        this.#rejectUnauthorizedSocket(socket, reqId);
        return;
      }
      if (socket.destroyed || this.#closed) return;
      this.#clearUnauthTimer(socket);
      this.#clients.add(socket);
      if (isAuthMethod) {
        if (hasId) {
          this.#writeSocketLine(socket, {
            jsonrpc: JSONRPC_VERSION,
            id: reqId,
            result: { ok: true, authenticated: true },
          });
        }
        return;
      }
    } else {
      if (isAuthMethod) {
        const candidateToken =
          isObj(parsed.params) && typeof parsed.params.token === 'string'
            ? parsed.params.token
            : typeof parsed.authToken === 'string'
              ? parsed.authToken
              : '';
        if (!expectedToken || !candidateToken || !timingSafeEqualStr(candidateToken, expectedToken)) {
          this.#rejectUnauthorizedSocket(socket, reqId);
          return;
        }
        if (hasId) {
          this.#writeSocketLine(socket, {
            jsonrpc: JSONRPC_VERSION,
            id: reqId,
            result: { ok: true, authenticated: true },
          });
        }
        return;
      }
      if (Object.hasOwn(parsed, 'authToken')) {
        const perFrameToken = typeof parsed.authToken === 'string' ? parsed.authToken : '';
        if (!expectedToken || !perFrameToken || !timingSafeEqualStr(perFrameToken, expectedToken)) {
          this.#rejectUnauthorizedSocket(socket, reqId);
          return;
        }
      }
    }

    if (parsed.params !== undefined && !isObj(parsed.params)) {
      if (hasId) {
        this.#writeSocketLine(socket, {
          jsonrpc: JSONRPC_VERSION,
          id: reqId,
          error: { code: JSONRPC_INVALID_PARAMS, message: 'JSON-RPC params must be an object when present' },
        });
      }
      return;
    }

    await this.#dispatchParsedRequest(method, parsed.params, hasId, reqId, (frame) => this.#writeSocketLine(socket, frame));
  }

  #oversizedError(bytes: number): JsonRpcResponse {
    return {
      jsonrpc: JSONRPC_VERSION,
      id: null,
      error: {
        code: JSONRPC_INVALID_REQUEST,
        message: `JSON-RPC frame exceeds max size (${bytes} > ${this.#maxLineBytes} bytes)`,
      },
    };
  }

  async #handleRawLine(rawLine: string, reply: (response: JsonRpcResponse) => void): Promise<void> {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      reply({ jsonrpc: JSONRPC_VERSION, id: null, error: { code: JSONRPC_PARSE_ERROR, message: 'Malformed JSON-RPC 2.0 frame' } });
      return;
    }

    if (!isObj(parsed) || parsed.jsonrpc !== JSONRPC_VERSION || typeof parsed.method !== 'string' || !parsed.method.trim()) {
      const id = isObj(parsed) && isValidRpcId(parsed.id) ? parsed.id : null;
      reply({
        jsonrpc: JSONRPC_VERSION,
        id,
        error: { code: JSONRPC_INVALID_REQUEST, message: 'Request must be a JSON-RPC 2.0 object with a non-empty method' },
      });
      return;
    }

    const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
    const reqId: string | number | null = hasId && isValidRpcId(parsed.id) ? parsed.id : null;
    if (hasId && !isValidRpcId(parsed.id)) {
      reply({ jsonrpc: JSONRPC_VERSION, id: null, error: { code: JSONRPC_INVALID_REQUEST, message: 'Invalid JSON-RPC id type' } });
      return;
    }

    if (parsed.params !== undefined && !isObj(parsed.params)) {
      if (hasId) {
        reply({
          jsonrpc: JSONRPC_VERSION,
          id: reqId,
          error: { code: JSONRPC_INVALID_PARAMS, message: 'JSON-RPC params must be an object when present' },
        });
      }
      return;
    }

    const method = parsed.method.trim();
    const params = parsed.params;

    await this.#dispatchParsedRequest(method, params, hasId, reqId, reply);
  }

  async #dispatchParsedRequest(
    method: string,
    params: Record<string, unknown> | undefined,
    hasId: boolean,
    reqId: string | number | null,
    reply: (response: JsonRpcResponse) => void,
  ): Promise<void> {
    try {
      const rawResult = await this.#dispatchMethod(method, params);
      if (!hasId) return; // JSON-RPC 2.0 notification expects no response
      let safeResult: unknown = null;
      if (rawResult !== undefined) {
        const redacted = redactOutboundPayload(rawResult);
        safeResult = redacted.value;
        if (redacted.redactions > 0) this.#reportRedaction(redacted.redactions, `result:${method}`);
      }
      reply({ jsonrpc: JSONRPC_VERSION, id: reqId, result: safeResult });
    } catch (err: unknown) {
      if (!hasId) return;
      reply({ jsonrpc: JSONRPC_VERSION, id: reqId, error: this.#toJsonRpcError(err, method) });
    }
  }

  #cliInfo() {
    const connectionLabel = this.#supervisor?.cliStatus;
    return connectionLabel ? { connectionOwner: 'cli', connectionLabel } : {};
  }

  async #dispatchMethod(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (KNOWN_LEAF_DESKTOP_COMMANDS.has(method)) {
      if (method === HOST_BRIDGE_COMMANDS.getNodeStatus) {
        return { ...await this.host.getNodeStatus(), ...this.#cliInfo() };
      }
      return await this.host.invoke(method, params);
    }

    const p = params ?? {};
    switch (method) {
      case SIDECAR_SHELL_METHODS.ping: {
        const status = await this.host.getNodeStatus();
        return {
          ok: true,
          pid: process.pid,
          nodeId: this.host.nodeId,
          online: status.online,
          ...this.#cliInfo(),
          paused: status.paused,
          windowVisible: this.host.lifecycle.windowVisible,
        };
      }
      case SIDECAR_SHELL_METHODS.windowCloseRequested:
        return this.host.handleWindowCloseRequested();
      case SIDECAR_SHELL_METHODS.windowShow:
        return { windowVisible: true, state: this.host.showWindow() };
      case SIDECAR_SHELL_METHODS.setTrayAvailable: {
        const available = typeof p.available === 'boolean' ? p.available : null;
        const state = this.host.setTrayAvailable(available);
        return {
          ok: true,
          trayAvailable: this.host.lifecycle.trayAvailable,
          closeEffect: state.closeEffect,
        };
      }
      case SIDECAR_SHELL_METHODS.updateBeginDrain: {
        this.host.beginUpdateDrain(
          p.externalInstaller === true ? { externalInstaller: true } : undefined,
        );
        await this.host.waitForUpdateDrainSync();
        return await this.host.getLiveUpdateStatus();
      }
      case SIDECAR_SHELL_METHODS.updateCancelDrain: {
        const status = this.host.cancelUpdateDrain();
        await this.host.waitForUpdateDrainSync();
        return status;
      }
      case SIDECAR_SHELL_METHODS.updateStatus:
        return await this.host.getLiveUpdateStatus();
      case SIDECAR_SHELL_METHODS.setGatewayUrl: {
        const rawUrl = typeof p.url === 'string' ? p.url.trim() : '';
        if (rawUrl && !/^https?:\/\//i.test(rawUrl)) {
          throw new HostBridgeError('fail_closed', 'Invalid gateway URL scheme');
        }
        const rawGen =
          typeof p.generation === 'number' && Number.isFinite(p.generation) && p.generation >= 0
            ? Math.trunc(p.generation)
            : undefined;
        if (rawGen !== undefined && rawGen < this.#gatewayGeneration) {
          return {
            ok: false,
            stale: true,
            gatewayUrl: this.host.getGatewayUrl(),
            generation: this.#gatewayGeneration,
          };
        }
        // Keep the passphrase check strict on the supplied origin. Only publish
        // the controller's connectable URL to downstream local clients.
        const base = rawUrl ? rawUrl.replace(/\/+$/, '') : null;
        const login = bindLocalGatewaySession(
          base, typeof p.localPassphrase === 'string' ? p.localPassphrase : undefined,
        );
        this.host.setGatewayUrl(base);
        const normalized = base && this.host.getGatewayUrl();
        if (rawGen !== undefined) {
          this.#gatewayGeneration = rawGen;
        }
        if (process.env.LEAF_ISOLATED_INSTANCE !== '1') {
          const existingEnvUrl = normalizeGatewayConnectUrl(process.env.LEAF_GATEWAY_URL?.trim() ?? '');
          if (normalized) {
            if (
              !existingEnvUrl ||
              (isLocalGatewayUrl(normalized) && isLocalGatewayUrl(existingEnvUrl))
            ) {
              process.env.LEAF_GATEWAY_URL = normalized;
            }
          } else if (existingEnvUrl && isLocalGatewayUrl(existingEnvUrl)) {
            delete process.env.LEAF_GATEWAY_URL;
          }
        }
        if (login) await login;
        if (normalized && isLocalGatewayUrl(normalized)) {
          await this.host.reconcilePausedWithLocalGateway();
          if (normalized === this.host.getGatewayUrl()) {
            await this.host.reconcileUpdateDrainWithLocalGateway();
          }
        }
        return {
          ok: true,
          gatewayUrl: this.host.getGatewayUrl(),
          ...(rawGen !== undefined ? { generation: rawGen } : {}),
        };
      }
      case SIDECAR_SHELL_METHODS.setPanicHotkey: {
        const label = typeof p.label === 'string' && p.label.trim() ? p.label.trim() : null;
        const registered = p.registered === true;
        const cfg = this.host.setRegisteredPanicHotkey(label, registered);
        return {
          ok: true,
          panicHotkey: cfg.desktopControl.panicHotkey,
          panicHotkeyRegistered: cfg.desktopControl.panicHotkeyRegistered ?? false,
          platform: cfg.desktopControl.platform,
        };
      }
      case SIDECAR_SHELL_METHODS.systemWake: {
        const sleepMs =
          typeof p.sleepMs === 'number' && Number.isFinite(p.sleepMs) && p.sleepMs >= 0
            ? Math.floor(p.sleepMs)
            : undefined;
        const outcome = this.#supervisor?.handleSystemWake?.(sleepMs) ?? { reconnecting: false };
        return { ok: true, ...outcome };
      }
      default: {
        const notFound = new Error(`Method not found: ${sanitizeFreeText(method)}`) as Error & {
          rpcCode?: number;
        };
        notFound.rpcCode = JSONRPC_METHOD_NOT_FOUND;
        throw notFound;
      }
    }
  }

  #toJsonRpcError(err: unknown, method: string): JsonRpcErrorObject {
    if (isHostBridgeError(err)) {
      const redacted = redactErrorMessage(err, '宿主拒绝了该请求');
      if (redacted.redacted) this.#reportRedaction(1, `error:${method}`);
      return {
        code: JSONRPC_HOST_BRIDGE_ERROR,
        message: redacted.text,
        data: { code: err.code, message: redacted.text },
      };
    }
    const rpcCode =
      isObj(err) && typeof (err as { rpcCode?: unknown }).rpcCode === 'number'
        ? ((err as { rpcCode: number }).rpcCode)
        : JSONRPC_HOST_BRIDGE_ERROR;
    const redacted = redactErrorMessage(err, '宿主内部错误');
    if (redacted.redacted) this.#reportRedaction(1, `error:${method}`);
    return {
      code: rpcCode,
      message: redacted.text,
      data: { code: 'unavailable', message: redacted.text },
    };
  }

  #reportRedaction(count: number, surface: string): void {
    if (count <= 0 || this.#reportingRedaction) return;
    this.#reportingRedaction = true;
    try {
      this.#onRedaction(count, surface);
    } finally {
      this.#reportingRedaction = false;
    }
  }

  #writeSocketLine(socket: net.Socket, payload: JsonRpcResponse | JsonRpcNotification): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Peer disconnected concurrently
    }
  }

  #writeStreamLine(stream: Writable, payload: JsonRpcResponse | JsonRpcNotification): void {
    if (stream.destroyed || !stream.writable) return;
    try {
      stream.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Stream closed concurrently
    }
  }
}

// Desktop login profiles commonly spend several seconds in nvm/conda/oh-my-zsh.
// Keep the native quick probe at 250ms, then give the asynchronous sidecar probe
// enough budget to capture the complete profile before falling back to recovery.
export const SIDECAR_ENV_HYDRATION_TIMEOUT_MS = 8_000;
export const SIDECAR_ENV_RECOVERY_RETRY_DELAY_MS = 1_000;

/**
 * Ensures the Node 24 binary directory chosen by `sidecar.rs` (`LEAF_NODE_BIN`) remains available in
 * `PATH` after login-shell / Windows Registry env hydration:
 * - For system-selected Node (`LEAF_NODE_SOURCE !== 'bundled'`), keeps it first in `PATH` so older
 *   Node paths in `.zshrc` or Registry cannot shadow the supervised Node 24 runtime.
 * - For Leaf's bundled Node 24 (`LEAF_NODE_SOURCE === 'bundled'` or `.../resources/runtime/node/...`),
 *   appends it at the end of `PATH` as a fallback so user nvm/fnm/Homebrew/volta/mise CLIs preserve
 *   their own `#!/usr/bin/env node` ABI pairing.
 */
export function preservePinnedNodeBinInPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const leafNodeBin = readEnvVar(env, 'LEAF_NODE_BIN', platform)?.trim();
  if (!leafNodeBin) return env;
  const isWin = platform === 'win32';
  const nodeBinDir = (isWin ? path.win32.dirname(leafNodeBin) : path.posix.dirname(leafNodeBin)).trim();
  if (!nodeBinDir || nodeBinDir === '.') return env;

  const nodeSource = readEnvVar(env, 'LEAF_NODE_SOURCE', platform)?.trim().toLowerCase();
  const normalizedBinForCheck = leafNodeBin.replace(/\\/g, '/').toLowerCase();
  const isBundledNode =
    nodeSource === 'bundled' ||
    normalizedBinForCheck.includes('/resources/runtime/node/');

  const sep = isWin ? ';' : ':';
  const normalizePathEntry = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/';

  const currentPathRaw = platform === 'win32' ? readPathEnv(env, platform) : (readEnvVar(env, 'PATH', platform) ?? '');
  const currentParts = currentPathRaw
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const ordered: string[] = [];
  const rawOrder = isBundledNode
    ? [...currentParts.filter((part) => normalizePathEntry(part) !== normalizePathEntry(nodeBinDir)), nodeBinDir]
    : [nodeBinDir, ...currentParts];
  for (const part of rawOrder) {
    const key = normalizePathEntry(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    ordered.push(part);
  }

  const nextPath = ordered.join(sep);
  const hasCaseVariantPath =
    isWin && Object.keys(env).some((k) => /^path$/i.test(k) && k !== 'PATH');
  if (nextPath === currentPathRaw && !hasCaseVariantPath) {
    return env;
  }

  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (isWin) {
    for (const k of Object.keys(nextEnv)) {
      if (/^path$/i.test(k) && k !== 'PATH') {
        delete nextEnv[k];
      }
    }
  }
  nextEnv.PATH = nextPath;
  return nextEnv;
}

export type SidecarEnvHydrationOptions = Omit<HydrateUserEnvironmentOptions, 'baseEnv'> & {
  recovery?: { signal: AbortSignal; apply: (env: NodeJS.ProcessEnv) => void };
};

export async function hydrateSidecarStartupEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: SidecarEnvHydrationOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const platform = opts.platform ?? process.platform;
  const { recovery, ...hydrateOpts } = opts;
  const hydratedEnv = await hydrateProcessEnvIfNeeded(baseEnv, {
    timeoutMs: SIDECAR_ENV_HYDRATION_TIMEOUT_MS,
    ...hydrateOpts,
    ...(recovery
      ? {
          recovery: {
            signal: recovery.signal,
            apply: (recoveredEnv: NodeJS.ProcessEnv) => {
              recovery.apply(preservePinnedNodeBinInPath(recoveredEnv, platform));
            },
          },
        }
      : {}),
  }).catch(() => baseEnv);
  return preservePinnedNodeBinInPath(hydratedEnv, platform);
}

/**
 * Builds a `hydrateProcessEnvIfNeeded` background `recovery` callback that writes delayed
 * login-shell self-healing results (`PATH`, proxy vars, CLI home dirs) back into `targetEnv`
 * without clobbering runtime-mutated keys, while emitting a redacted diagnostic log line.
 */
export function createSidecarEnvRecovery(opts: {
  targetEnv: NodeJS.ProcessEnv;
  baseSnapshot: NodeJS.ProcessEnv;
  signal: AbortSignal;
  platform?: NodeJS.Platform;
  isShuttingDown?: () => boolean;
  onLog?: (line: string) => void;
  onRecovered?: (updatedKeys: readonly string[]) => void;
}): { signal: AbortSignal; apply: (recoveredEnv: NodeJS.ProcessEnv) => void } {
  const platform = opts.platform ?? process.platform;
  const sep = platform === 'win32' ? ';' : ':';
  const log =
    opts.onLog ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  return {
    signal: opts.signal,
    apply: (recoveredEnv: NodeJS.ProcessEnv) => {
      if (opts.signal.aborted || opts.isShuttingDown?.()) return;
      const pinned = preservePinnedNodeBinInPath(recoveredEnv, platform);
      const beforeValues = new Map<string, string | undefined>();
      for (const key of Object.keys(pinned)) {
        beforeValues.set(key, opts.targetEnv[key]);
      }
      applyHydratedSidecarEnv(opts.targetEnv, opts.baseSnapshot, pinned, platform);
      const updatedKeys: string[] = [];
      for (const [key, prev] of beforeValues.entries()) {
        if (opts.targetEnv[key] !== prev) {
          updatedKeys.push(key);
        }
      }
      const pathEntries = (opts.targetEnv.PATH ?? '')
        .split(sep)
        .map((entry) => entry.trim())
        .filter(Boolean).length;
      const keysSummary = updatedKeys.length > 0 ? updatedKeys.sort().join(',') : 'none';
      log(
        `[leaf-desktop-sidecar] Background shell env recovery applied (${updatedKeys.length} keys: ${keysSummary}; pathEntries=${pathEntries})`,
      );
      opts.onRecovered?.(updatedKeys);
    },
  };
}

export interface ApplyHydratedSidecarEnvOptions {
  /** Advance the comparison baseline for successive snapshots from the inline runtime. */
  readonly trackSnapshots?: boolean;
  readonly updateGlobalFetchProxy?: boolean;
  readonly loadUndici?: ApplyGlobalFetchProxyOptions['loadUndici'];
}

/**
 * Merges background-hydrated login-shell variables into `targetEnv` in place without clobbering
 * keys mutated at runtime while hydration was in flight (e.g., `LEAF_GATEWAY_URL` bound by
 * `sidecar.set_gateway_url` before shell hydration settles).
 *
 * Also guarantees loopback hosts (`127.0.0.1,localhost,::1`) remain in `NO_PROXY` when any proxy
 * variable is active and hot-reloads Node 24's global `fetch` dispatcher when updating `process.env`.
 */
export function applyHydratedSidecarEnv(
  targetEnv: NodeJS.ProcessEnv,
  baseSnapshot: NodeJS.ProcessEnv,
  hydratedEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  opts: ApplyHydratedSidecarEnvOptions = {},
): void {
  if (hydratedEnv !== baseSnapshot && hydratedEnv !== targetEnv) {
    const acceptPath = !opts.trackSnapshots || targetEnv.PATH === baseSnapshot.PATH;
    if (platform === 'win32' && acceptPath && typeof hydratedEnv.PATH === 'string') {
      for (const k of Object.keys(targetEnv)) {
        if (/^path$/i.test(k) && k !== 'PATH') {
          delete targetEnv[k];
        }
      }
    }
    for (const [key, value] of Object.entries(hydratedEnv)) {
      if (typeof value !== 'string') continue;
      const isNoProxyKey =
        key === 'NO_PROXY' || key === 'no_proxy' || (platform === 'win32' && /^no_proxy$/i.test(key));
      if ((key === 'PATH' && acceptPath) || key === 'LEAF_ENV_HYDRATED' || targetEnv[key] === baseSnapshot[key]) {
        targetEnv[key] = value;
        if (opts.trackSnapshots) baseSnapshot[key] = value;
      } else if (isNoProxyKey && !baseSnapshot[key]?.trim() && value.trim()) {
        // Startup proxy initialization may have seeded loopback NO_PROXY before hydration settled;
        // merge hydrated NO_PROXY entries with loopback preservation.
        targetEnv[key] = mergeLoopbackNoProxy(`${targetEnv[key] ?? ''},${value}`);
      }
    }
  }

  const proxyConfig = readProxyEnvConfig(targetEnv, platform);
  if (proxyConfig.hasProxy) {
    syncProxyEnvToTarget(targetEnv, proxyConfig, platform);
  }
  const shouldUpdateGlobalProxy = opts.updateGlobalFetchProxy ?? targetEnv === process.env;
  if (shouldUpdateGlobalProxy) {
    void applyGlobalFetchProxyFromEnv(targetEnv, {
      platform,
      syncProcessEnv: true,
      targetEnv,
      ...(opts.loadUndici ? { loadUndici: opts.loadUndici } : {}),
    });
  }
}

/**
 * Shutdown drain budget constants aligned with `DesktopNodeWssSupervisor.close()`:
 * - Inner stop-accepting `'draining'` heartbeat wait: up to 1,000ms
 * - Inner in-flight turn & pending completion flush wait: up to 3,000ms
 * - Outer socket/host teardown safety margin: 1,000ms
 * Total hard-exit safety net: 5,000ms (strictly > 1,000ms + 3,000ms), while idle shutdown
 * with 0 in-flight turns clears the timer and exits immediately (<50ms).
 */
export const SIDECAR_SHUTDOWN_WSS_STOP_ACCEPTING_MAX_MS = 1_000;
export const SIDECAR_SHUTDOWN_WSS_FLUSH_GRACE_MS = 3_000;
export const SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS = 1_000;

export function resolveSidecarShutdownForceExitMs(opts?: {
  readonly stopAcceptingMs?: number;
  readonly inFlightFlushMs?: number;
  readonly safetyMarginMs?: number;
}): number {
  const stopAcceptingMs =
    opts?.stopAcceptingMs !== undefined && Number.isFinite(opts.stopAcceptingMs)
      ? Math.max(0, Math.floor(opts.stopAcceptingMs))
      : SIDECAR_SHUTDOWN_WSS_STOP_ACCEPTING_MAX_MS;
  const inFlightFlushMs =
    opts?.inFlightFlushMs !== undefined && Number.isFinite(opts.inFlightFlushMs)
      ? Math.max(0, Math.floor(opts.inFlightFlushMs))
      : SIDECAR_SHUTDOWN_WSS_FLUSH_GRACE_MS;
  const safetyMarginMs =
    opts?.safetyMarginMs !== undefined && Number.isFinite(opts.safetyMarginMs)
      ? Math.max(0, Math.floor(opts.safetyMarginMs))
      : SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS;
  return stopAcceptingMs + inFlightFlushMs + safetyMarginMs;
}

export const SIDECAR_SHUTDOWN_FORCE_EXIT_MS = resolveSidecarShutdownForceExitMs();

export interface SidecarShutdownTargets {
  readonly closeServer?: () => Promise<void>;
  readonly awaitWssSupervisorLoad?: () => Promise<void>;
  readonly closeWssSupervisor?: (reason: string, opts?: { readonly maxDrainBudgetMs?: number }) => Promise<void>;
  readonly closeHost?: () => Promise<void>;
  readonly forceExitMs?: number;
  readonly safetyMarginMs?: number;
  readonly now?: () => number;
  readonly onExit?: (code: number) => void;
}

export async function runSidecarShutdown(targets: SidecarShutdownTargets): Promise<{ forced: boolean }> {
  const now = targets.now ?? Date.now;
  const safetyMarginMs =
    targets.safetyMarginMs !== undefined && Number.isFinite(targets.safetyMarginMs)
      ? Math.max(0, Math.floor(targets.safetyMarginMs))
      : SIDECAR_SHUTDOWN_SAFETY_MARGIN_MS;
  const forceExitMs =
    targets.forceExitMs !== undefined && Number.isFinite(targets.forceExitMs)
      ? Math.max(0, Math.floor(targets.forceExitMs))
      : SIDECAR_SHUTDOWN_FORCE_EXIT_MS;
  const onExit = targets.onExit ?? ((code: number) => process.exit(code));
  const startedAt = now();
  let exited = false;
  let forced = false;
  const finish = (wasForced: boolean) => {
    if (exited) return;
    exited = true;
    forced = wasForced;
    onExit(0);
  };
  // Bound stdin-EOF / SIGTERM teardown with an unref'd hard-exit watchdog strictly greater than
  // `stopAcceptingMs + inFlightFlushMs + safetyMarginMs` so an active completion upload is never
  // killed mid-flush, while a hung teardown still cannot orphan a zombie Node sidecar.
  const forceExitTimer = setTimeout(() => {
    finish(true);
  }, forceExitMs);
  forceExitTimer.unref?.();
  try {
    await targets.closeServer?.().catch(() => {});
    await targets.awaitWssSupervisorLoad?.().catch(() => {});
    const remainingForWss = Math.max(0, forceExitMs - safetyMarginMs - (now() - startedAt));
    await targets.closeWssSupervisor?.('sidecar_shutdown', { maxDrainBudgetMs: remainingForWss }).catch(() => {});
    await targets.closeHost?.().catch(() => {});
  } finally {
    clearTimeout(forceExitTimer);
    finish(false);
  }
  return { forced };
}

const isMainModule = (() => {
  if (typeof process.argv[1] !== 'string') return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isMainModule) {
  // Capture and immediately strip the per-boot sidecar IPC auth token from process.env before
  // login-shell hydration or any child process spawn can observe it.
  const envAuthToken = process.env[SIDECAR_AUTH_TOKEN_ENV_VAR]?.trim() || undefined;
  delete process.env[SIDECAR_AUTH_TOKEN_ENV_VAR];

  const envPort = process.env.LEAF_SKIP_SHELL_ENV_HYDRATE === '1' ? parentPort : null;
  if (envPort) {
    // Normalize once, before recording the baseline used to detect live PATH edits.
    const { PATH } = preservePinnedNodeBinInPath(process.env);
    if (PATH !== undefined) {
      applyHydratedSidecarEnv(process.env, process.env, { PATH }, process.platform, { updateGlobalFetchProxy: false });
    }
  }
  // Snapshot pre-hydration process.env before startup proxy normalization seeds
  // loopback NO_PROXY, then immediately activate global fetch proxy routing for inherited proxy vars.
  const hydrationBaseEnv: NodeJS.ProcessEnv = { ...process.env };
  void applyGlobalFetchProxyFromEnv(process.env, { platform: process.platform });

  const args = process.argv.slice(2);
  const sockIdx = args.indexOf('--socket');
  const envSock = process.env.LEAF_DESKTOP_SIDECAR_SOCK?.trim() || undefined;
  const socketPath =
    sockIdx >= 0 && typeof args[sockIdx + 1] === 'string'
      ? args[sockIdx + 1]
      : args.includes('--stdio')
        ? undefined
        : envSock ?? resolveDefaultDesktopSidecarSocketPath();
  const useStdio = args.includes('--stdio') || !socketPath;
  const useStdinAuth = args.includes(SIDECAR_AUTH_STDIN_FLAG);
  const exitOnStdinEof = process.env.LEAF_DESKTOP_EXIT_ON_STDIN_EOF === '1';

  let wssSupervisor: DesktopNodeWssSupervisor | null = null;
  let wssSupervisorLoad: Promise<void> | null = null;
  let host: DesktopSidecarHost | null = null;
  let server: DesktopIpcServer | null = null;
  let shuttingDown = false;
  let envHydrationStarted = false;
  let envDeadline: NodeJS.Timeout | undefined;
  let resolveEnvReady!: () => void;
  const envReady = new Promise<void>((resolve) => {
    resolveEnvReady = () => {
      clearTimeout(envDeadline);
      resolve();
    };
  });
  let pendingDraining: { draining: boolean; reason?: string } | null = null;
  let pendingWssEnvHydrated = false;
  let backgroundBootTimer: ReturnType<typeof setTimeout> | null = null;
  const envRecoveryController = new AbortController();

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    envRecoveryController.abort();
    if (backgroundBootTimer) {
      clearTimeout(backgroundBootTimer);
      backgroundBootTimer = null;
    }
    resolveEnvReady();
    await runSidecarShutdown({
      closeServer: server ? () => server!.close() : undefined,
      awaitWssSupervisorLoad: wssSupervisorLoad ? () => wssSupervisorLoad! : undefined,
      closeWssSupervisor: (reason, opts) => wssSupervisor?.close(reason, opts) ?? Promise.resolve(),
      closeHost: host ? () => host!.close() : undefined,
    });
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
  if (!useStdinAuth && (useStdio || exitOnStdinEof)) {
    process.stdin.once('end', () => void shutdown());
    process.stdin.once('close', () => void shutdown());
    process.stdin.once('error', () => void shutdown());
    if (!useStdio) process.stdin.resume();
  }

  const wssEnabled = process.env.LEAF_DESKTOP_DISABLE_WSS !== '1';
  const notifyWssSupervisorEnvHydrated = (): void => {
    if (shuttingDown || !wssEnabled) return;
    if (wssSupervisor) {
      void wssSupervisor.notifyEnvHydrated();
    } else {
      pendingWssEnvHydrated = true;
    }
  };

  if (envPort) {
    // The parent owns the shell probe. Bound the first scan, not the subscription.
    envDeadline = setTimeout(resolveEnvReady, SIDECAR_ENV_HYDRATION_TIMEOUT_MS);
    envDeadline.unref();
    envPort.on('message', (message: unknown) => {
      if (shuttingDown || !message || typeof message !== 'object') return;
      const { type, env } = message as { type?: unknown; env?: unknown };
      if (type !== 'leaf.env.snapshot' || !env || typeof env !== 'object') return;
      const snapshot = Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value === 'string'));
      const pinned = preservePinnedNodeBinInPath(snapshot);
      // Advance only hydration-owned keys. A later recovery can replace a fallback
      // without reverting live sidecar mutations (gateway URL, session state, etc.).
      applyHydratedSidecarEnv(process.env, hydrationBaseEnv, pinned, process.platform, { trackSnapshots: true });
      resolveEnvReady();
      host?.notifyEnvHydrated();
      notifyWssSupervisorEnvHydrated();
    });
  }

  // Defer both login-shell hydration and WSS supervisor loading until after `sidecar.ready`
  // is emitted so socket bind and initial `sidecar.set_gateway_url` handoff never contend with
  // shell spawning or remote-WSS module load; wire background slow-shell recovery into WSS capability refresh.
  const startEnvHydration = (): void => {
    if (envPort || envHydrationStarted) return;
    envHydrationStarted = true;
    if (shuttingDown) {
      resolveEnvReady();
      return;
    }
    void hydrateSidecarStartupEnv(hydrationBaseEnv, {
      timeoutMs: SIDECAR_ENV_HYDRATION_TIMEOUT_MS,
      backgroundRetry: { delayMs: SIDECAR_ENV_RECOVERY_RETRY_DELAY_MS },
      recovery: createSidecarEnvRecovery({
        targetEnv: process.env,
        baseSnapshot: hydrationBaseEnv,
        signal: envRecoveryController.signal,
        platform: process.platform,
        isShuttingDown: () => shuttingDown,
        onRecovered: () => {
          host?.notifyEnvHydrated();
          notifyWssSupervisorEnvHydrated();
        },
      }),
    })
      .then(async (hydratedEnv) => {
        if (!shuttingDown) {
          applyHydratedSidecarEnv(process.env, hydrationBaseEnv, hydratedEnv, process.platform, {
            updateGlobalFetchProxy: false,
          });
          await applyGlobalFetchProxyFromEnv(process.env, { platform: process.platform });
        }
      })
      .catch(() => {})
      .finally(() => {
        resolveEnvReady();
      });
  };

  const lazyWssClient: NonNullable<DesktopSidecarHostOptions['wssClient']> | undefined = wssEnabled
    ? {
        updateCapabilities(payload) {
          wssSupervisor?.wssClient.updateCapabilities(payload);
        },
        async flushHeartbeat(opts) {
          return (await wssSupervisor?.wssClient.flushHeartbeat(opts)) ?? false;
        },
        setDraining(draining, reason) {
          if (wssSupervisor) {
            wssSupervisor.wssClient.setDraining?.(draining, reason);
          } else {
            pendingDraining = { draining, reason };
          }
        },
        abortActiveTurns(reason) {
          return wssSupervisor?.wssClient.abortActiveTurns?.(reason) ?? [];
        },
        getActiveTurnCount() {
          return wssSupervisor?.wssClient.getActiveTurnCount?.() ?? 0;
        },
        getPendingCompletionCount() {
          return wssSupervisor?.wssClient.getPendingCompletionCount?.() ?? 0;
        },
      }
    : undefined;

  const lazySupervisorFacade: DesktopIpcServerOptions['supervisor'] | undefined = wssEnabled
    ? {
        get cliStatus() {
          return wssSupervisor?.cliStatus;
        },
        handleSystemWake(sleepMs?: number) {
          return wssSupervisor?.handleSystemWake(sleepMs) ?? { reconnecting: false };
        },
      }
    : undefined;

  const startWssSupervisor = (): void => {
    if (!wssEnabled || shuttingDown || wssSupervisorLoad) return;
    wssSupervisorLoad = import('./node-wss-supervisor.ts')
      .then(({ createSidecarWssSupervisorFromEnv }) => {
        if (shuttingDown) return;
        const sup = createSidecarWssSupervisorFromEnv(args, process.env, { envReady });
        if (!sup) return;
        if (shuttingDown) {
          void sup.close('sidecar_shutdown').catch(() => {});
          return;
        }
        wssSupervisor = sup;
        if (host) sup.attachHost(host);
        if (pendingDraining) {
          sup.wssClient.setDraining?.(pendingDraining.draining, pendingDraining.reason);
          pendingDraining = null;
        }
        sup.start();
        if (pendingWssEnvHydrated) {
          pendingWssEnvHydrated = false;
          void sup.notifyEnvHydrated();
        }
      })
      .catch((err: unknown) => {
        process.stderr.write(
          `[leaf-desktop-sidecar] Failed to initialize WSS supervisor: ${sanitizeFreeText(err instanceof Error ? err.message : String(err))}\n`,
        );
      });
  };

  const failStartup = async (err: unknown): Promise<void> => {
    shuttingDown = true;
    envRecoveryController.abort();
    if (backgroundBootTimer) {
      clearTimeout(backgroundBootTimer);
      backgroundBootTimer = null;
    }
    resolveEnvReady();
    process.stderr.write(
      `[leaf-desktop-sidecar] Fatal startup error: ${sanitizeFreeText(err instanceof Error ? err.message : String(err))}\n`,
    );
    await wssSupervisorLoad?.catch(() => {});
    await wssSupervisor?.close('startup_failed').catch(() => {});
    await host?.close().catch(() => {});
    if (!useStdio && (exitOnStdinEof || useStdinAuth)) {
      process.stdin.pause();
    }
    // A live parentPort subscription keeps the failed Worker alive indefinitely.
    // Exit just this thread so desktop-runtime can supervise a fresh attempt.
    if (parentPort) process.exit(1);
    process.exitCode = 1;
  };

  void (async () => {
    let bootAuthToken = envAuthToken;
    if (useStdinAuth) {
      if (useStdio) {
        throw new Error(`${SIDECAR_AUTH_STDIN_FLAG} requires --socket mode and cannot be combined with --stdio`);
      }
      bootAuthToken = await readSidecarAuthTokenFromStdin(process.stdin, {
        keepFlowingForEof: exitOnStdinEof,
      });
      if (exitOnStdinEof) {
        if (process.stdin.destroyed || process.stdin.readableEnded) {
          void shutdown();
          return;
        }
        process.stdin.once('end', () => void shutdown());
        process.stdin.once('close', () => void shutdown());
        process.stdin.once('error', () => void shutdown());
      }
    }

    if (shuttingDown) return;

    host = new DesktopSidecarHost({
      online: false,
      envReady,
      ...(lazyWssClient ? { wssClient: lazyWssClient } : {}),
    });
    server = new DesktopIpcServer({
      supervisor: lazySupervisorFacade,
      host,
      socketPath,
      ...(bootAuthToken ? { authToken: bootAuthToken } : {}),
      onRedaction: host.onRedaction,
      ...(useStdio ? { stdin: process.stdin, stdout: process.stdout } : {}),
    });

    // A previous instance may still be closing its endpoint. Retry only in the
    // embedded Worker, reusing the bootstrap token and the normal ownership checks.
    for (let retryMs = 25; ; retryMs *= 2) {
      try {
        await server.start();
        break;
      } catch (err) {
        if (shuttingDown) return;
        if (!parentPort || (err as NodeJS.ErrnoException)?.code !== 'EADDRINUSE' || retryMs > 200) throw err;
        await delay(retryMs);
        if (shuttingDown) return;
      }
    }
    if (!shuttingDown && !useStdio && process.env.LEAF_DESKTOP_SIDECAR_READY_STDOUT === '1') {
      try {
        process.stdout.write(`${JSON.stringify({ event: 'sidecar.ready', socketPath })}\n`);
      } catch {
        // Ignore broken pipe if host exited before reading readiness signal.
      }
    }
    // Yield briefly (~20ms) so the host's immediate UDS connect + `sidecar.set_gateway_url`
    // handoff completes without contending with login-shell fork/exec or WSS supervisor load.
    backgroundBootTimer = setTimeout(() => {
      backgroundBootTimer = null;
      startEnvHydration();
      startWssSupervisor();
    }, 20);
    backgroundBootTimer.unref?.();
  })().catch((err: unknown) => {
    void failStartup(err);
  });
}
