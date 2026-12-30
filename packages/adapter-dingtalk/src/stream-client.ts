import { setTimeout as sleep } from 'node:timers/promises';
import type { DingTalkApiClient } from './api-client.ts';
import {
  DINGTALK_TOPIC_ROBOT,
  type DingTalkStreamFrame,
  type DingTalkStreamSubscription,
  type DingTalkWebSocketFactory,
  type DingTalkWebSocketLike,
  type ResolvedDingTalkConfig,
} from './types.ts';

const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 30_000;
const STABLE_CONNECTION_RESET_MS = 30_000;
const OPEN_TIMEOUT_MS = 15_000;
const WS_OPEN_STATE = 1;

export interface DingTalkStreamClientOptions {
  readonly config: ResolvedDingTalkConfig;
  readonly apiClient: DingTalkApiClient;
  readonly subscriptions?: readonly DingTalkStreamSubscription[];
  readonly onCallback: (frame: DingTalkStreamFrame) => Promise<void>;
  readonly onStatus: (status: { readonly connected: boolean; readonly error: string | null }) => void;
}

function defaultWebSocketFactory(url: string): DingTalkWebSocketLike {
  return new WebSocket(url) as unknown as DingTalkWebSocketLike;
}

function decodeWsMessageData(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return null;
}

function sendJsonSafe(socket: DingTalkWebSocketLike, payload: Record<string, unknown>): void {
  if (socket.readyState !== WS_OPEN_STATE) return;
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    // Socket closed mid-write; close event will trigger reconnect.
  }
}

export async function runDingTalkStreamLoop(
  opts: DingTalkStreamClientOptions,
  signal: AbortSignal,
): Promise<void> {
  const { config, apiClient, onCallback, onStatus } = opts;
  const subscriptions = opts.subscriptions ?? [
    { type: 'EVENT', topic: '*' },
    { type: 'CALLBACK', topic: DINGTALK_TOPIC_ROBOT },
  ];
  const wsFactory: DingTalkWebSocketFactory = config.webSocketFactory ?? defaultWebSocketFactory;

  let failures = 0;
  let callbackTail: Promise<void> = Promise.resolve();

  while (!signal.aborted) {
    let immediateReconnect = false;
    try {
      const endpoint = await apiClient.openStreamConnection(subscriptions, { signal });
      if (signal.aborted) break;

      const openedAtRef = { value: 0 };
      const sessionResult = await new Promise<{ readonly immediateReconnect: boolean }>((resolve, reject) => {
        let settled = false;
        let disconnectRequested = false;
        const socket = wsFactory(endpoint.wsUrl);

        const openTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            try {
              socket.close();
            } catch {
              // Ignore close errors on timeout.
            }
            reject(new Error('DingTalk Stream WebSocket open timed out'));
          }
        }, Math.min(config.requestTimeoutMs, OPEN_TIMEOUT_MS));
        openTimer.unref?.();

        const onAbort = () => {
          if (!settled) {
            settled = true;
            cleanup();
            try {
              socket.close(1000, 'shutdown');
            } catch {
              // Ignore close errors during shutdown.
            }
            resolve({ immediateReconnect: false });
          }
        };

        const onOpen = () => {
          clearTimeout(openTimer);
          openedAtRef.value = config.now();
          onStatus({ connected: true, error: null });
        };

        const onMessage = (event: { readonly data?: unknown }) => {
          const text = decodeWsMessageData(event?.data);
          if (!text) return;
          let frame: DingTalkStreamFrame;
          try {
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            frame = parsed as DingTalkStreamFrame;
          } catch {
            return;
          }
          const headers =
            frame.headers && typeof frame.headers === 'object' && !Array.isArray(frame.headers)
              ? frame.headers
              : {};
          const topic = typeof headers.topic === 'string' ? headers.topic : '';
          const messageId = typeof headers.messageId === 'string' ? headers.messageId : '';

          if (frame.type === 'SYSTEM') {
            if (topic === 'ping') {
              sendJsonSafe(socket, {
                code: 200,
                headers,
                message: 'OK',
                data: frame.data ?? '',
              });
              if (openedAtRef.value > 0 && config.now() - openedAtRef.value >= STABLE_CONNECTION_RESET_MS) {
                failures = 0;
              }
            } else if (topic === 'disconnect') {
              // Server-requested LB drain: reconnect immediately without backoff.
              disconnectRequested = true;
              try {
                socket.close(1000, 'server-disconnect');
              } catch {
                // Ignore close error.
              }
            } else if (topic === 'REGISTERED' || topic === 'CONNECTED' || topic === 'KEEPALIVE') {
              onStatus({ connected: true, error: null });
            }
            return;
          }

          if (frame.type === 'EVENT') {
            if (messageId) {
              sendJsonSafe(socket, {
                code: 200,
                headers: {
                  contentType: 'application/json',
                  messageId,
                },
                message: 'OK',
                data: JSON.stringify({ status: 'SUCCESS' }),
              });
            }
            return;
          }

          if (frame.type === 'CALLBACK') {
            const nextFrame: DingTalkStreamFrame = { ...frame, headers };
            const queued = callbackTail
              .then(async () => {
                if (signal.aborted) return;
                await onCallback(nextFrame);
                if (messageId && !signal.aborted) {
                  sendJsonSafe(socket, {
                    code: 200,
                    headers: {
                      contentType: 'application/json',
                      messageId,
                    },
                    message: 'OK',
                    data: JSON.stringify({ response: { success: true } }),
                  });
                }
              })
              .catch((err: unknown) => {
                config.log?.('warn', 'dingtalk.stream.callback_failed', {
                  topic,
                  error: err instanceof Error ? err.message : String(err),
                });
                if (messageId && !signal.aborted) {
                  sendJsonSafe(socket, {
                    code: 500,
                    headers: {
                      contentType: 'application/json',
                      messageId,
                    },
                    message: 'ERROR',
                    data: JSON.stringify({ response: { success: false } }),
                  });
                }
              });
            callbackTail = queued;
          }
        };

        const onError = () => {
          if (!settled && openedAtRef.value === 0) {
            settled = true;
            cleanup();
            reject(new Error('DingTalk Stream WebSocket connection error'));
          }
        };

        const onClose = () => {
          if (!settled) {
            settled = true;
            cleanup();
            if (openedAtRef.value > 0 && config.now() - openedAtRef.value >= STABLE_CONNECTION_RESET_MS) {
              failures = 0;
            }
            resolve({ immediateReconnect: disconnectRequested });
          }
        };

        const cleanup = () => {
          clearTimeout(openTimer);
          signal.removeEventListener('abort', onAbort);
          socket.removeEventListener('open', onOpen);
          socket.removeEventListener('message', onMessage);
          socket.removeEventListener('error', onError);
          socket.removeEventListener('close', onClose);
        };

        signal.addEventListener('abort', onAbort, { once: true });
        socket.addEventListener('open', onOpen);
        socket.addEventListener('message', onMessage);
        socket.addEventListener('error', onError);
        socket.addEventListener('close', onClose);
      });

      immediateReconnect = sessionResult.immediateReconnect;
      if (!signal.aborted && !immediateReconnect) {
        onStatus({ connected: false, error: 'DingTalk Stream connection closed; reconnecting' });
      }
    } catch (err: unknown) {
      if (signal.aborted) break;
      failures += 1;
      const msg = err instanceof Error ? err.message : String(err);
      onStatus({ connected: false, error: msg });
      config.log?.('warn', 'dingtalk.stream.reconnect_scheduled', {
        attempt: failures,
        error: msg,
      });
    }

    if (signal.aborted) break;
    if (immediateReconnect) continue;

    const exponent = Math.min(Math.max(failures - 1, 0), 5);
    const delayMs = Math.min(BASE_RECONNECT_MS * (2 ** exponent) + Math.floor(Math.random() * 500), MAX_RECONNECT_MS);
    try {
      await sleep(delayMs, undefined, { signal });
    } catch {
      break;
    }
  }

  onStatus({ connected: false, error: null });
}
