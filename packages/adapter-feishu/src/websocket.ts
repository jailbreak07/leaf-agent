import { setTimeout as sleep } from 'node:timers/promises';
import {
  checkResolvedDnsForSsrf,
  createRequestAbortScope,
  feishuGuardedFetch,
  findBlockedPublicAddressReason,
  isOfficialFeishuHost,
  raceWithAbort,
  readJsonWithAbort,
  resolvePositiveTimeoutMs,
  validateFeishuWsEndpointUrl,
} from './http-timeout.ts';
import { DEFAULT_REQUEST_TIMEOUT_MS, type ResolvedFeishuConfig, type FeishuWebhookResult } from './types.ts';
import {
  ChatSerialQueue,
  FEISHU_RETIRED_CARD_TOAST,
  shouldFastAckWsMessage,
  type FeishuWsEventContext,
} from './webhook.ts';
import { logFeishuSecurityWarn } from './webhook-security.ts';
import { decodeFrame, encodeFrame, FeishuFragments, type FeishuFrame } from './ws-frame.ts';

interface ClientConfig {
  PingInterval?: number;
  ReconnectInterval?: number;
  ReconnectNonce?: number;
  ReconnectCount?: number;
}

interface EndpointResponse {
  code?: number;
  msg?: string;
  data?: { URL?: string; ClientConfig?: ClientConfig };
}

const FEISHU_WS_AUTH_ERROR_CODES = new Set([
  10001,
  10002,
  10003,
  10012,
  10013,
  10014,
  10029,
  99991663,
  99991668,
  99991672,
]);

class FeishuWsEndpointError extends Error {
  readonly isAuthError: boolean;
  readonly detail: string;
  readonly httpStatus?: number;
  readonly code?: number;

  constructor(
    message: string,
    opts: { readonly isAuthError: boolean; readonly detail: string; readonly httpStatus?: number; readonly code?: number },
  ) {
    super(message);
    this.name = 'FeishuWsEndpointError';
    this.isAuthError = opts.isAuthError;
    this.detail = opts.detail;
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
  }
}

function isFeishuWsAuthFailure(status: number, code: number | undefined, msg: string | undefined): boolean {
  if (code !== undefined && FEISHU_WS_AUTH_ERROR_CODES.has(code)) return true;
  if (status === 401 || status === 403) return true;
  if (status === 400) {
    if (code !== undefined && code !== 0) return true;
    if (typeof msg === 'string' && /secret|app_?id|credential|auth|token|invalid\s+app/i.test(msg)) return true;
  }
  return false;
}

type Handler = (
  event: Record<string, unknown>,
  wsCtx?: FeishuWsEventContext,
) => Promise<FeishuWebhookResult>;

// https://github.com/larksuite/oapi-sdk-go/blob/v3_main/ws/const.go
// The bootstrap path is on the API origin, outside /open-apis. Neither errors
// from fetch nor the signed socket URL are safe to forward to logs/health.
async function endpoint(config: ResolvedFeishuConfig, signal: AbortSignal) {
  const url = new URL('/callback/ws/endpoint', config.apiBase);
  if (url.protocol !== 'https:') throw new Error('Expected HTTPS');
  const scope = createRequestAbortScope({
    label: 'WebSocket endpoint', signal, timeoutMs: config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  });
  try {
    await using guarded = await raceWithAbort(
      feishuGuardedFetch(config, url.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', locale: 'zh' },
        body: JSON.stringify({ AppID: config.appId, AppSecret: config.appSecret }),
        signal: scope.signal,
      }),
      scope.signal,
      scope.createError,
    );
    const res = guarded.response;
    const { value } = await readJsonWithAbort(res, scope.signal, scope.createError);
    const response = value as EndpointResponse | null;
    if (!res.ok || response?.code !== 0 || !response.data?.URL) {
      const errCode = typeof response?.code === 'number' ? response.code : undefined;
      const errMsg = typeof response?.msg === 'string' ? response.msg : undefined;
      logFeishuSecurityWarn(config, 'feishu.ws.endpoint_failed', {
        status: res.status, code: errCode,
      });
      if (isFeishuWsAuthFailure(res.status, errCode, errMsg)) {
        const reasonTag = errCode !== undefined ? `code=${errCode}` : `HTTP ${res.status}`;
        throw new FeishuWsEndpointError(`Feishu WS auth failed (${reasonTag})`, {
          isAuthError: true,
          detail: `飞书长连接鉴权失败（${reasonTag}），请检查 App ID 与 App Secret 是否有效`,
          httpStatus: res.status,
          code: errCode,
        });
      }
      throw new Error('Endpoint failed');
    }
    const address = new URL(response.data.URL);
    const service = address.searchParams.get('service_id');
    const requireOfficialHost = config.fetchImpl === globalThis.fetch && isOfficialFeishuHost(url.hostname);
    const wsUrlCheck = validateFeishuWsEndpointUrl(address, { requireOfficialHost });
    if (!wsUrlCheck.ok || !service || !/^\d+$/.test(service) || Number(service) > 0x7fffffff) {
      if (!wsUrlCheck.ok) {
        logFeishuSecurityWarn(config, 'feishu.ws.endpoint_blocked', { reason: wsUrlCheck.reason });
      }
      throw new Error('Invalid WebSocket endpoint');
    }
    if (requireOfficialHost) {
      const { shouldProxyUrl } = await import('@leaf/platform/fetch-proxy');
      if (!shouldProxyUrl(`https://${address.host}`, process.env)) {
        const dnsCheck = await checkResolvedDnsForSsrf(
          address.hostname,
          Date.now() + Math.min(5_000, config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
          undefined,
          findBlockedPublicAddressReason,
        );
        if (dnsCheck.status === 'blocked') {
          logFeishuSecurityWarn(config, 'feishu.ws.endpoint_dns_blocked', { reason: dnsCheck.reason });
          throw new Error('Invalid WebSocket endpoint');
        }
      }
    }
    return { address, service: Number(service), settings: response.data.ClientConfig };
  } finally {
    scope.cleanup();
  }
}

export const MAX_WS_PING_INTERVAL_MS = 45_000;
const WS_STABLE_CONNECTION_RESET_MS = 30_000;
const MAX_WS_PENDING_FRAMES = 64;

function seconds(value: number | undefined, fallbackMs: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 3600
    ? value * 1000 : fallbackMs;
}

export async function runFeishuWebSocket(
  config: ResolvedFeishuConfig,
  signal: AbortSignal,
  onEvent: Handler,
  onStatus: (error: string | null) => void,
  sharedChatQueue?: ChatSerialQueue,
): Promise<void> {
  let failures = 0;
  let pingMs = MAX_WS_PING_INTERVAL_MS;
  let retryMs = 1_000;
  let jitterMs = 1_000;
  let retryLimit = -1;
  const pending = new Set<Promise<void>>();
  // Share queues across reconnects and with FeishuAdapter. Each queued message occupies
  // one of the 64 pending slots until dispatch finishes, while slow media frames fast-ACK
  // within Feishu's ~3s window so redelivery storms do not exhaust retry quota.
  const chatQueue = sharedChatQueue ?? new ChatSerialQueue();
  const pendingMessageIds = new Set<string>();
  const fastAckedMessageIds = new Set<string>();
  const fastAckDepthByChat = new Map<string, number>();

  async function dispatch(
    event: Record<string, unknown>,
    message: Record<string, unknown> | null | undefined,
    sendAck: (code: number) => void,
  ): Promise<boolean> {
    const chatId =
      typeof message?.chat_id === 'string' && message.chat_id.trim()
        ? message.chat_id.trim()
        : undefined;
    if (!chatId) return (await onEvent(event)).ok;
    const id =
      typeof message?.message_id === 'string' && message.message_id.trim()
        ? message.message_id.trim()
        : undefined;
    if (id && pendingMessageIds.has(id)) {
      // If we already fast-ACKed this message and are still downloading its media,
      // acknowledge any early Feishu re-push with 200 instead of burning retry quota with 500.
      return fastAckedMessageIds.has(id);
    }
    if (id) pendingMessageIds.add(id);
    const shouldFastAck =
      shouldFastAckWsMessage(message) || (fastAckDepthByChat.get(chatId) ?? 0) > 0;
    let markedFastAck = false;
    try {
      const res = await onEvent(event, {
        shouldFastAck,
        isFastAckInFlight: (mid) => fastAckedMessageIds.has(mid),
        canEnqueueChat: (cid) => chatQueue.canAccept(cid),
        onFastAck: () => {
          if (!markedFastAck) {
            markedFastAck = true;
            if (id) fastAckedMessageIds.add(id);
            fastAckDepthByChat.set(chatId, (fastAckDepthByChat.get(chatId) ?? 0) + 1);
          }
          sendAck(200);
        },
        runSerialized: <T>(cid: string, fn: () => Promise<T>) => chatQueue.run(cid, fn),
      });
      return !signal.aborted && res.ok;
    } finally {
      if (markedFastAck) {
        if (id) fastAckedMessageIds.delete(id);
        const nextDepth = (fastAckDepthByChat.get(chatId) ?? 1) - 1;
        if (nextDepth <= 0) fastAckDepthByChat.delete(chatId);
        else fastAckDepthByChat.set(chatId, nextDepth);
      }
      if (id) pendingMessageIds.delete(id);
    }
  }

  function configure(settings?: ClientConfig): void {
    if (!settings) return;
    pingMs = Math.min(seconds(settings.PingInterval, pingMs), MAX_WS_PING_INTERVAL_MS);
    retryMs = seconds(settings.ReconnectInterval, retryMs);
    jitterMs = settings.ReconnectNonce === 0 ? 0 : seconds(settings.ReconnectNonce, jitterMs);
    if (Number.isInteger(settings.ReconnectCount)) retryLimit = settings.ReconnectCount!;
  }

  function listen(address: URL, service: number): Promise<void> {
    return new Promise((resolve) => {
      const socket = new WebSocket(address.href);
      socket.binaryType = 'arraybuffer';
      const fragments = new FeishuFragments();
      let done = false;
      let awaitingPong = false;
      let openedAtMs = 0;
      let timer = setTimeout(finish, config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      function finish(): void {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        socket.close();
        resolve();
      }
      function send(frame: FeishuFrame): void {
        if (done || signal.aborted) return;
        try {
          socket.send(encodeFrame(frame));
        } catch {
          finish();
        }
      }
      function pongWaitTimeoutMs(): number {
        return Math.min(
          pingMs,
          resolvePositiveTimeoutMs(undefined, config.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
        );
      }
      function ping(): void {
        if (awaitingPong) return finish();
        awaitingPong = true;
        clearTimeout(timer);
        timer = setTimeout(ping, pongWaitTimeoutMs());
        send({ seqId: 0n, logId: 0n, service, method: 0, headers: [['type', 'ping']], payload: Buffer.alloc(0) });
      }
      async function receive(data: ArrayBuffer): Promise<void> {
        const frame = decodeFrame(Buffer.from(data));
        const headers = new Map(frame.headers);
        const type = headers.get('type');
        if (frame.method === 0) {
          if (type === 'pong') {
            if (openedAtMs > 0 && config.now() - openedAtMs >= WS_STABLE_CONNECTION_RESET_MS) {
              failures = 0;
            }
            awaitingPong = false;
            if (frame.payload.length) {
              try {
                const parsed = JSON.parse(frame.payload.toString());
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  configure(parsed as ClientConfig);
                }
              } catch {
                logFeishuSecurityWarn(config, 'feishu.ws.invalid_pong_payload', {});
              }
            }
            clearTimeout(timer);
            timer = setTimeout(ping, pingMs);
          } else if (type === 'ping') {
            send({ ...frame, headers: [['type', 'pong']], payload: Buffer.alloc(0) });
          }
          return;
        }
        if (frame.method !== 1 || (type !== 'event' && type !== 'card')) return;
        const started = config.now();
        if (type === 'card') {
          let cardPayload: Buffer | null = null;
          try {
            cardPayload = fragments.collect(headers, frame.payload, started);
          } catch {
            cardPayload = null;
          }
          if (!cardPayload) return;
          try {
            const parsedCard = JSON.parse(cardPayload.toString());
            if (parsedCard && typeof parsedCard === 'object' && !Array.isArray(parsedCard)) {
              void onEvent(
                { ...(parsedCard as Record<string, unknown>), header: { ...(parsedCard as { header?: Record<string, unknown> }).header, event_type: 'card.action.trigger' } },
              ).catch(() => {});
            }
          } catch {
            /* still return retired toast ACK so client UI never hangs */
          }
          frame.headers.push(['biz_rt', String(Math.max(0, config.now() - started))]);
          send({
            ...frame,
            payload: Buffer.from(
              JSON.stringify({
                code: 200,
                data: Buffer.from(
                  JSON.stringify({ toast: FEISHU_RETIRED_CARD_TOAST }),
                  'utf8',
                ).toString('base64'),
              }),
            ),
          });
          return;
        }
        let ackSent = false;
        const sendAck = (ackCode: number): void => {
          if (ackSent) return;
          ackSent = true;
          if (ackCode !== 200 && !signal.aborted) {
            logFeishuSecurityWarn(config, 'feishu.ws.event_failed', { code: ackCode });
          }
          frame.headers.push(['biz_rt', String(Math.max(0, config.now() - started))]);
          send({ ...frame, payload: Buffer.from(JSON.stringify({ code: ackCode })) });
        };
        if (pending.size >= MAX_WS_PENDING_FRAMES) {
          let alreadyFastAcked = false;
          try {
            const overflowPayload = fragments.collect(headers, frame.payload, started);
            if (!overflowPayload) return;
            const overflowEvent = JSON.parse(overflowPayload.toString()) as {
              event?: { message?: { message_id?: unknown } };
            };
            const overflowMsgId =
              typeof overflowEvent?.event?.message?.message_id === 'string'
                ? overflowEvent.event.message.message_id.trim()
                : '';
            if (overflowMsgId && fastAckedMessageIds.has(overflowMsgId)) {
              alreadyFastAcked = true;
            }
          } catch {
            /* fall through to 500 backpressure ACK */
          }
          if (!alreadyFastAcked && !signal.aborted) {
            logFeishuSecurityWarn(config, 'feishu.ws.pending_backpressure', { pending: pending.size });
          }
          sendAck(alreadyFastAcked ? 200 : 500);
          return;
        }
        let code = 500;
        try {
          const payload = fragments.collect(headers, frame.payload, started);
          if (!payload) return;
          const event = JSON.parse(payload.toString());
          const header = event?.header;
          const evtType = header?.event_type;
          if (
            (evtType === 'im.message.receive_v1' || evtType === 'im.message.recalled_v1') &&
            (header?.app_id === undefined || header.app_id === config.appId)
          ) {
            const message =
              event?.event?.message && typeof event.event.message === 'object'
                ? (event.event.message as Record<string, unknown>)
                : null;
            if (await dispatch(event, message, sendAck)) {
              code = 200;
              failures = 0;
            }
          } else {
            code = 200; // Unsubscribed event types do not need redelivery.
          }
        } catch {
          // Request redelivery (unless already fast-ACKed); never include event content or credentials in the ACK.
          if (ackSent && !signal.aborted) {
            logFeishuSecurityWarn(config, 'feishu.ws.background_event_failed', {});
          }
        }
        sendAck(code);
      }

      signal.addEventListener('abort', finish, { once: true });
      socket.onclose = socket.onerror = finish;
      socket.onopen = () => {
        if (done) return;
        openedAtMs = config.now();
        onStatus(null);
        ping();
      };
      socket.onmessage = ({ data }) => {
        if (done || signal.aborted || !(data instanceof ArrayBuffer)) return;
        const task = receive(data).catch(() => {
          logFeishuSecurityWarn(config, 'feishu.ws.invalid_frame', {});
        });
        pending.add(task);
        void task.finally(() => pending.delete(task));
      };
    });
  }

  while (!signal.aborted) {
    let authErrorDetail: string | null = null;
    try {
      const { address, service, settings } = await endpoint(config, signal);
      if (signal.aborted) break;
      configure(settings);
      await listen(address, service);
    } catch (err: unknown) {
      if (err instanceof FeishuWsEndpointError && err.isAuthError) {
        authErrorDetail = err.detail;
        logFeishuSecurityWarn(config, 'feishu.ws.auth_failed', {
          status: err.httpStatus,
          code: err.code,
        });
      }
      // Bootstrap and handshake failures use bounded backoff; auth errors keep their explicit detail.
    }
    if (signal.aborted) break;
    if (retryLimit >= 0 && failures >= retryLimit) {
      const cooldownMs = Math.max(50, config.inboundMaxBackoffMs);
      onStatus(authErrorDetail ?? '飞书长连接重试次数已用完，等待自愈重连');
      logFeishuSecurityWarn(config, 'feishu.ws.reconnect_exhausted_cooldown', {
        retryLimit,
        delayMs: cooldownMs,
      });
      await sleep(cooldownMs, undefined, { signal, ref: false }).catch(() => {});
      failures = 0;
      continue;
    }
    const delay = Math.min(
      retryMs * 2 ** Math.min(failures, 8) + Math.floor(Math.random() * jitterMs),
      Math.max(1_000, config.inboundMaxBackoffMs),
    );
    failures++;
    onStatus(authErrorDetail ?? '飞书长连接已断开，正在重试');
    logFeishuSecurityWarn(config, 'feishu.ws.reconnecting', { delayMs: delay });
    await sleep(delay, undefined, { signal, ref: false }).catch(() => {});
  }
  await Promise.allSettled(pending);
}
