import net from 'node:net';
import { HostBridgeError, isHostBridgeError } from '../../../../packages/platform/src/desktop-contracts/contracts.ts';
import { HOST_BRIDGE_COMMANDS, HOST_BRIDGE_EVENT_CHANNEL } from '../../../../packages/platform/src/desktop-contracts/invoke-bridge.ts';
import { JSONRPC_HOST_BRIDGE_ERROR, JSONRPC_INVALID_PARAMS, JSONRPC_INVALID_REQUEST, JSONRPC_METHOD_NOT_FOUND, JSONRPC_PARSE_ERROR, JSONRPC_UNAUTHORIZED, JSONRPC_VERSION, SIDECAR_SHELL_METHODS, type JsonRpcErrorObject, type JsonRpcNotification, type JsonRpcResponse } from '../ipc-client.ts';
import { redactErrorMessage, redactOutboundPayload, sanitizeFreeText } from '../redact.ts';
import { bindLocalGatewaySession, isLocalGatewayUrl } from '../sidecar-extended.ts';
import { normalizeGatewayConnectUrl, timingSafeEqualStr } from '../../../../packages/platform/src/index.ts';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isValidRpcId = (id: unknown): id is string | number | null => id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
const KNOWN_LEAF_DESKTOP_COMMANDS = new Set<string>(Object.values(HOST_BRIDGE_COMMANDS));
export async function handleSocketRawLine(host: any, socket: net.Socket, rawLine: string): Promise<void> {
    if (socket.destroyed || host._closed) return;
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      host._writeSocketLine(socket, {
        jsonrpc: JSONRPC_VERSION,
        id: null,
        error: { code: JSONRPC_PARSE_ERROR, message: 'Malformed JSON-RPC 2.0 frame' },
      });
      if (!host._clients.has(socket)) {
        host._endAndDestroySocket(socket);
      }
      return;
    }

    if (!isObj(parsed) || parsed.jsonrpc !== JSONRPC_VERSION || typeof parsed.method !== 'string' || !parsed.method.trim()) {
      const id = isObj(parsed) && isValidRpcId(parsed.id) ? parsed.id : null;
      host._writeSocketLine(socket, {
        jsonrpc: JSONRPC_VERSION,
        id,
        error: { code: JSONRPC_INVALID_REQUEST, message: 'Request must be a JSON-RPC 2.0 object with a non-empty method' },
      });
      if (!host._clients.has(socket)) {
        host._endAndDestroySocket(socket);
      }
      return;
    }

    const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
    const reqId: string | number | null = hasId && isValidRpcId(parsed.id) ? parsed.id : null;
    if (hasId && !isValidRpcId(parsed.id)) {
      host._writeSocketLine(socket, {
        jsonrpc: JSONRPC_VERSION,
        id: null,
        error: { code: JSONRPC_INVALID_REQUEST, message: 'Invalid JSON-RPC id type' },
      });
      if (!host._clients.has(socket)) {
        host._endAndDestroySocket(socket);
      }
      return;
    }

    const expectedToken = host._authToken;
    const method = parsed.method.trim();
    const isAuthMethod = method === SIDECAR_SHELL_METHODS.auth;

    if (!host._clients.has(socket)) {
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
        host._rejectUnauthorizedSocket(socket, reqId);
        return;
      }
      if (socket.destroyed || host._closed) return;
      host._clearUnauthTimer(socket);
      host._clients.add(socket);
      if (isAuthMethod) {
        if (hasId) {
          host._writeSocketLine(socket, {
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
          host._rejectUnauthorizedSocket(socket, reqId);
          return;
        }
        if (hasId) {
          host._writeSocketLine(socket, {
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
          host._rejectUnauthorizedSocket(socket, reqId);
          return;
        }
      }
    }

    if (parsed.params !== undefined && !isObj(parsed.params)) {
      if (hasId) {
        host._writeSocketLine(socket, {
          jsonrpc: JSONRPC_VERSION,
          id: reqId,
          error: { code: JSONRPC_INVALID_PARAMS, message: 'JSON-RPC params must be an object when present' },
        });
      }
      return;
    }

    await dispatchParsedRequest(host, method, parsed.params, hasId, reqId, (frame) => host._writeSocketLine(socket, frame));
  }

export function oversizedError(host: any, bytes: number): JsonRpcResponse {
    return {
      jsonrpc: JSONRPC_VERSION,
      id: null,
      error: {
        code: JSONRPC_INVALID_REQUEST,
        message: `JSON-RPC frame exceeds max size (${bytes} > ${host._maxLineBytes} bytes)`,
      },
    };
  }

export async function handleRawLine(host: any, rawLine: string, reply: (response: JsonRpcResponse) => void): Promise<void> {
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

    await dispatchParsedRequest(host, method, params, hasId, reqId, reply);
  }

export async function dispatchParsedRequest(
  host: any,
    method: string,
    params: Record<string, unknown> | undefined,
    hasId: boolean,
    reqId: string | number | null,
    reply: (response: JsonRpcResponse) => void,
  ): Promise<void> {
    try {
      const rawResult = await dispatchMethod(host, method, params);
      if (!hasId) return; // JSON-RPC 2.0 notification expects no response
      let safeResult: unknown = null;
      if (rawResult !== undefined) {
        const redacted = redactOutboundPayload(rawResult);
        safeResult = redacted.value;
        if (redacted.redactions > 0) reportRedaction(host, redacted.redactions, `result:${method}`);
      }
      reply({ jsonrpc: JSONRPC_VERSION, id: reqId, result: safeResult });
    } catch (err: unknown) {
      if (!hasId) return;
      reply({ jsonrpc: JSONRPC_VERSION, id: reqId, error: toJsonRpcError(host, err, method) });
    }
  }

export async function dispatchMethod(host: any, method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (KNOWN_LEAF_DESKTOP_COMMANDS.has(method)) {
      if (method === HOST_BRIDGE_COMMANDS.getNodeStatus) {
        return { ...await host.host.getNodeStatus(), ...host._cliInfo() };
      }
      return await host.host.invoke(method, params);
    }

    const p = params ?? {};
    switch (method) {
      case SIDECAR_SHELL_METHODS.ping: {
        const status = await host.host.getNodeStatus();
        return {
          ok: true,
          pid: process.pid,
          nodeId: host.host.nodeId,
          online: status.online,
          ...host._cliInfo(),
          paused: status.paused,
          windowVisible: host.host.lifecycle.windowVisible,
        };
      }
      case SIDECAR_SHELL_METHODS.windowCloseRequested:
        return host.host.handleWindowCloseRequested();
      case SIDECAR_SHELL_METHODS.windowShow:
        return { windowVisible: true, state: host.host.showWindow() };
      case SIDECAR_SHELL_METHODS.setTrayAvailable: {
        const available = typeof p.available === 'boolean' ? p.available : null;
        const state = host.host.setTrayAvailable(available);
        return {
          ok: true,
          trayAvailable: host.host.lifecycle.trayAvailable,
          closeEffect: state.closeEffect,
        };
      }
      case SIDECAR_SHELL_METHODS.updateBeginDrain: {
        host.host.beginUpdateDrain(
          p.externalInstaller === true ? { externalInstaller: true } : undefined,
        );
        await host.host.waitForUpdateDrainSync();
        return await host.host.getLiveUpdateStatus();
      }
      case SIDECAR_SHELL_METHODS.updateCancelDrain: {
        const status = host.host.cancelUpdateDrain();
        await host.host.waitForUpdateDrainSync();
        return status;
      }
      case SIDECAR_SHELL_METHODS.updateStatus:
        return await host.host.getLiveUpdateStatus();
      case SIDECAR_SHELL_METHODS.setGatewayUrl: {
        const rawUrl = typeof p.url === 'string' ? p.url.trim() : '';
        if (rawUrl && !/^https?:\/\//i.test(rawUrl)) {
          throw new HostBridgeError('fail_closed', 'Invalid gateway URL scheme');
        }
        const rawGen =
          typeof p.generation === 'number' && Number.isFinite(p.generation) && p.generation >= 0
            ? Math.trunc(p.generation)
            : undefined;
        if (rawGen !== undefined && rawGen < host._gatewayGeneration) {
          return {
            ok: false,
            stale: true,
            gatewayUrl: host.host.getGatewayUrl(),
            generation: host._gatewayGeneration,
          };
        }
        // Keep the passphrase check strict on the supplied origin. Only publish
        // the controller's connectable URL to downstream local clients.
        const base = rawUrl ? rawUrl.replace(/\/+$/, '') : null;
        const login = bindLocalGatewaySession(
          base, typeof p.localPassphrase === 'string' ? p.localPassphrase : undefined,
        );
        host.host.setGatewayUrl(base);
        const normalized = base && host.host.getGatewayUrl();
        if (rawGen !== undefined) {
          host._gatewayGeneration = rawGen;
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
          await host.host.reconcilePausedWithLocalGateway();
          if (normalized === host.host.getGatewayUrl()) {
            await host.host.reconcileUpdateDrainWithLocalGateway();
          }
        }
        return {
          ok: true,
          gatewayUrl: host.host.getGatewayUrl(),
          ...(rawGen !== undefined ? { generation: rawGen } : {}),
        };
      }
      case SIDECAR_SHELL_METHODS.setPanicHotkey: {
        const label = typeof p.label === 'string' && p.label.trim() ? p.label.trim() : null;
        const registered = p.registered === true;
        const cfg = host.host.setRegisteredPanicHotkey(label, registered);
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
        const outcome = host._supervisor?.handleSystemWake?.(sleepMs) ?? { reconnecting: false };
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

export function toJsonRpcError(host: any, err: unknown, method: string): JsonRpcErrorObject {
    if (isHostBridgeError(err)) {
      const redacted = redactErrorMessage(err, '宿主拒绝了该请求');
      if (redacted.redacted) reportRedaction(host, 1, `error:${method}`);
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
    if (redacted.redacted) reportRedaction(host, 1, `error:${method}`);
    return {
      code: rpcCode,
      message: redacted.text,
      data: { code: 'unavailable', message: redacted.text },
    };
  }

export function reportRedaction(host: any, count: number, surface: string): void {
    if (count <= 0 || host._reportingRedaction) return;
    host._reportingRedaction = true;
    try {
      host._onRedaction(count, surface);
    } finally {
      host._reportingRedaction = false;
    }
  }
