import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { GatewayNodeWssBridge, NodeCasPolicy } from '../../../node/src/index.ts';
import type { EventLoopDelayTracker, KeyedLatencyTracker } from '../../../platform/src/index.ts';
import type { ImAdapterRegistry } from '../adapters/interface.ts';
import {
  GatewayAuth,
  getRequestConsoleOrigin,
  isSecureRequest,
  trustsForwardedOrigin,
  sendError,
  type AuthLevel,
  type SessionState,
} from '../auth.ts';
import { isLoopbackAddress, type GatewayConfig, type TrustProxySetting } from '../config.ts';
import type { KernelWriteBridge } from '../kernel-bridge.ts';
import type { OutboundDispatcher } from '../outbound-dispatcher.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import type { RuntimeSettingsStore } from '../settings-store.ts';
import type { GatewayChannelController } from './channels.ts';
import type { GatewayCliModelsProber } from './onboarding-cli-models.ts';
import type { GatewayCliOnboardingActionRunner } from './onboarding-cli-actions.ts';
import type { GatewayLocalToolsScanner } from './onboarding-local-tools.ts';
import type { TurnControl } from '../turn-runtime.ts';

export type GatewaySlotReauthenticatedHook = (event: {
  readonly nodeId: string;
  readonly slotId: string;
  readonly cli: string;
  readonly reauthEpoch: number;
}) => Promise<{ readonly recycledCount?: number } | void> | { readonly recycledCount?: number } | void;

export type GatewayUpdateDrainHook = (event: {
  readonly draining: boolean;
  readonly reason?: string;
}) =>
  | Promise<{ readonly draining: boolean; readonly activeTurnCount?: number } | void>
  | { readonly draining: boolean; readonly activeTurnCount?: number }
  | void;

export interface RouteContext {
  config: GatewayConfig;
  env?: NodeJS.ProcessEnv;
  store: GatewayRoStore;
  bridge: KernelWriteBridge;
  nodeBridge?: GatewayNodeWssBridge;
  /** @deprecated Keep this alias for integrations while routes use the structural contract. */
  nodeTurnDispatcher?: TurnControl;
  nodeTurnRuntime?: TurnControl;
  nodeCas?: NodeCasPolicy;
  nodeCasMaxBytes?: number;
  auth: GatewayAuth;
  adapters: ImAdapterRegistry;
  outbound?: OutboundDispatcher;
  channels?: GatewayChannelController;
  startedAt: number;
  settingsOverlay: Map<string, unknown>;
  settingsStore?: RuntimeSettingsStore;
  fetchImpl?: typeof fetch;
  cliEnvironmentReady?: Promise<void>;
  probeCliModels?: GatewayCliModelsProber;
  runCliOnboardingAction?: GatewayCliOnboardingActionRunner;
  onSlotReauthenticated?: GatewaySlotReauthenticatedHook;
  onUpdateDrainChange?: GatewayUpdateDrainHook;
  scanLocalOnboardingTools?: GatewayLocalToolsScanner;
  activeSseCloseFns: Set<() => void>;
  slowRequestThresholdMs?: number;
  slowLog?: (entry: Record<string, unknown>) => void;
  latencyTracker?: KeyedLatencyTracker;
  eventLoopDelay?: EventLoopDelayTracker;
  now?: () => number;
  deliverableCapTtlMs?: number;
}

/** Resolve the new runtime slot while retaining the legacy dispatcher alias. */
export function getTurnControl(
  ctx: Pick<RouteContext, 'nodeTurnRuntime' | 'nodeTurnDispatcher'>,
): TurnControl | undefined {
  return ctx.nodeTurnRuntime ?? ctx.nodeTurnDispatcher;
}

export interface RouteRequest {
  ctx: RouteContext;
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  url: URL;
  pathname: string;
  timings?: Record<string, number>;
}

export interface EphemeralUiState {
  settingsChangedAt: Map<string, number>;
  updateDraining: boolean;
}

const ephemeralUiStateByStore = new WeakMap<GatewayRoStore, EphemeralUiState>();
const runtimeSettingsSyncTails = new WeakMap<object, Promise<void>>();
const heldRuntimeSettingsSyncKeys = new AsyncLocalStorage<ReadonlySet<object>>();
const settingsWriteTails = new WeakMap<object, Promise<void>>();
const heldSettingsWriteKeys = new AsyncLocalStorage<ReadonlySet<object>>();

async function runKeyedAsyncQueue<T>(
  tails: WeakMap<object, Promise<void>>,
  heldStorage: AsyncLocalStorage<ReadonlySet<object>>,
  key: object,
  fn: () => Promise<T> | T,
): Promise<T> {
  const held = heldStorage.getStore();
  if (held?.has(key)) {
    return await fn();
  }
  const prev = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  tails.set(key, tail);
  await prev;
  const nextHeld = new Set(held);
  nextHeld.add(key);
  try {
    return await heldStorage.run(nextHeld, () => fn());
  } finally {
    release();
    if (tails.get(key) === tail) {
      tails.delete(key);
    }
  }
}

/**
 * Outer async queue serializing runtime / model / workspace / provider-key / onboarding mutations
 * (including Kernel actor sync and full compensation rollback) so concurrent runtime saves cannot
 * interleave or cross-rollback, without blocking pure UI preference saves (`theme`, `uiPrefs`)
 * behind slow/hung Kernel actor IPC.
 */
export async function withRuntimeSettingsSyncQueue<T>(
  ctx: Pick<RouteContext, 'settingsStore' | 'settingsOverlay'> & { readonly store?: object },
  fn: () => Promise<T> | T,
): Promise<T> {
  const key: object = ctx.settingsStore ?? ctx.store ?? ctx.settingsOverlay;
  return await runKeyedAsyncQueue(runtimeSettingsSyncTails, heldRuntimeSettingsSyncKeys, key, fn);
}

/**
 * Inner queue serializing local settings store / overlay / policy / provider-keys persistence
 * (always acquired inside `withRuntimeSettingsSyncQueue` when both are used).
 */
export async function withSettingsWriteQueue<T>(
  ctx: Pick<RouteContext, 'settingsStore' | 'settingsOverlay'> & { readonly store?: object },
  fn: () => Promise<T> | T,
): Promise<T> {
  const key: object = ctx.settingsStore ?? ctx.store ?? ctx.settingsOverlay;
  return await runKeyedAsyncQueue(settingsWriteTails, heldSettingsWriteKeys, key, fn);
}

export function getEphemeralUiState(store: GatewayRoStore): EphemeralUiState {
  let state = ephemeralUiStateByStore.get(store);
  if (!state) {
    state = {
      settingsChangedAt: new Map(),
      updateDraining: false,
    };
    ephemeralUiStateByStore.set(store, state);
  }
  return state;
}

const overlayReloadEpochs = new WeakMap<Map<string, unknown>, number>();

/**
 * Clears stale in-memory `settingsOverlay` entries whenever `settingsStore` observed
 * an external disk change (e.g. online `leaf setup`), so disk reloads are never shadowed.
 */
export function reconcileSettingsOverlay(
  ctx: Pick<RouteContext, 'settingsStore' | 'settingsOverlay'> & { readonly store?: GatewayRoStore },
): void {
  if (!ctx.settingsStore) return;
  const currentEpoch = ctx.settingsStore.reloadEpoch;
  const lastSeen = overlayReloadEpochs.get(ctx.settingsOverlay) ?? 0;
  if (lastSeen !== currentEpoch) {
    ctx.settingsOverlay.clear();
    if (ctx.store) {
      getEphemeralUiState(ctx.store).settingsChangedAt.clear();
    }
  }
  overlayReloadEpochs.set(ctx.settingsOverlay, currentEpoch);
}

/**
 * Reads disk settings + in-memory overlay in one consistent merge order, automatically
 * reconciling stale overlay keys after an external `settings.json` update.
 */
export function readEffectiveSettings(
  ctx: Pick<RouteContext, 'settingsStore' | 'settingsOverlay'> & { readonly store?: GatewayRoStore },
): Record<string, unknown> {
  if (!ctx.settingsStore) {
    return Object.fromEntries(ctx.settingsOverlay.entries());
  }
  const disk = ctx.settingsStore.readAll();
  reconcileSettingsOverlay(ctx);
  return {
    ...disk,
    ...Object.fromEntries(ctx.settingsOverlay.entries()),
  };
}

export function readEffectiveSettingsStrict(
  ctx: Pick<RouteContext, 'settingsStore' | 'settingsOverlay'> & { readonly store?: GatewayRoStore },
  opts?: { bypassCache?: boolean },
): Record<string, unknown> {
  if (!ctx.settingsStore) {
    return Object.fromEntries(ctx.settingsOverlay.entries());
  }
  const disk = ctx.settingsStore.readAllStrict(opts);
  reconcileSettingsOverlay(ctx);
  return {
    ...disk,
    ...Object.fromEntries(ctx.settingsOverlay.entries()),
  };
}

export function makeHttpError(status: number, code: string, message: string): Error & { status: number; code: string } {
  const err = new Error(message) as Error & { status: number; code: string };
  err.status = status;
  err.code = code;
  return err;
}

export function sendCaughtRouteError(
  res: ServerResponse,
  err: unknown,
  fallbackCode: string,
  opts?: { defaultStatus?: number; formatMessage?: (err: unknown) => string },
): true {
  const status =
    err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : (opts?.defaultStatus ?? 500);
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : fallbackCode;
  const message = opts?.formatMessage
    ? opts.formatMessage(err)
    : (err instanceof Error ? err.message : String(err));
  sendError(res, status, code, message);
  return true;
}

export function readRawBuffer(
  req: IncomingMessage,
  maxBytes: number,
  opts?: { idleTimeoutMs?: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const contentLength = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.pause();
      reject(makeHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large'));
      return;
    }

    const idleTimeoutMs =
      typeof opts?.idleTimeoutMs === 'number' && Number.isFinite(opts.idleTimeoutMs) && opts.idleTimeoutMs > 0
        ? Math.floor(opts.idleTimeoutMs)
        : 15_000;

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      total = 0;
      cleanup();
      reject(err);
    };

    const armIdleTimer = (): void => {
      if (settled) return;
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        req.pause();
        fail(makeHttpError(408, 'REQUEST_TIMEOUT', 'Request body stream timed out'));
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(makeHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large'));
        return;
      }
      chunks.push(chunk);
      armIdleTimer();
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      const out = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
      chunks.length = 0;
      resolve(out);
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const onAborted = (): void => {
      fail(makeHttpError(400, 'CLIENT_ABORTED', 'Client aborted request body stream'));
    };

    const onClose = (): void => {
      if (!settled && !req.complete) {
        fail(makeHttpError(400, 'CLIENT_ABORTED', 'Client connection closed before request body completed'));
      }
    };

    armIdleTimer();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const buf = await readRawBuffer(req, maxBytes);
  return buf.length === 0 ? '' : buf.toString('utf8');
}

// Record the grant on the request itself, without rewriting Origin or trusting a client header.
const devCorsRequests = new WeakSet<IncomingMessage>();

export function allowDevCorsRequest(req: IncomingMessage): void {
  devCorsRequests.add(req);
}

export function isDevCorsRequest(req: IncomingMessage): boolean {
  return devCorsRequests.has(req);
}

const DELIVERABLE_CAP_ASSET_PATH_RE = /^\/api\/deliverables\/[^/]+\/\d+\/page\/([^/]+)\/.+$/;
const DELIVERABLE_PAGE_PATH_RE = /^\/api\/deliverables\/[^/]+\/\d+\/page$/;

/**
 * In local no-auth mode (`requireAuth: false`), rejects cross-site subresource reads
 * (`Sec-Fetch-Site: cross-site`) and unauthorized opaque-origin (`Origin: null`) reads
 * on `/api/*` endpoints so external pages or sandboxed deliverables cannot exfiltrate
 * local workspace files via `<script>`, `<link>`, `<img>`, `<video>`, or `fetch()`.
 * Preserves Console SPA, Tauri desktop WebView, configured dev-CORS loopback origins,
 * top-level standalone HTML deliverable navigation, and capability-scoped `/page/<cap>/*` assets.
 */
export function checkLocalNoAuthReadIsolation(
  ctx: Pick<RouteContext, 'config'>,
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  if (ctx.config.requireAuth) return { ok: true };
  if (method !== 'GET' && method !== 'HEAD') return { ok: true };
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return { ok: true };
  if (devCorsRequests.has(req)) return { ok: true };

  // Capability-scoped deliverable assets enforce HMAC capability + foreign-HTTP-Origin checks
  // in handleDeliverables and must remain reachable from sandboxed opaque-origin iframes.
  const capAssetMatch = DELIVERABLE_CAP_ASSET_PATH_RE.exec(pathname);
  if (capAssetMatch && capAssetMatch[1] !== 'reply' && capAssetMatch[1] !== 'state') {
    return { ok: true };
  }

  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim().toLowerCase() : '';
  if (rawOrigin === 'null') {
    return {
      ok: false,
      status: 403,
      code: 'CROSS_SITE_READ_DENIED',
      error: 'Sandboxed opaque-origin read request is not allowed in local no-auth mode',
    };
  }

  const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string'
    ? req.headers['sec-fetch-site'].trim().toLowerCase()
    : '';
  if (secFetchSite === 'cross-site') {
    const secFetchMode = typeof req.headers['sec-fetch-mode'] === 'string'
      ? req.headers['sec-fetch-mode'].trim().toLowerCase()
      : '';
    const secFetchDest = typeof req.headers['sec-fetch-dest'] === 'string'
      ? req.headers['sec-fetch-dest'].trim().toLowerCase()
      : '';
    const isTopLevelDocNav = secFetchMode === 'navigate' && secFetchDest === 'document';
    if (isTopLevelDocNav && DELIVERABLE_PAGE_PATH_RE.test(pathname) && url.searchParams.get('frame') !== '1') {
      return { ok: true };
    }
    return {
      ok: false,
      status: 403,
      code: 'CROSS_SITE_READ_DENIED',
      error: 'Cross-site read request is not allowed in local no-auth mode',
    };
  }

  return { ok: true };
}

export function assertOriginCsrfHeaders(
  req: IncomingMessage,
  opts?: { trustProxy?: TrustProxySetting; consoleBaseUrl?: string | null },
): void {
  if (devCorsRequests.has(req)) return;
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim() !== '') {
    const trimmed = originHeader.trim();
    if (trimmed.toLowerCase() === 'null') throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-origin or sandboxed Origin is not allowed');
    const forwardedHost =
      trustsForwardedOrigin(req, opts?.trustProxy) && typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0]?.trim() ?? ''
        : '';
    const hostHeader = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
    if (!hostHeader) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Missing Host header for Origin verification');
    let originUrl: URL;
    try { originUrl = new URL(trimmed); } catch { throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Invalid Origin header'); }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-origin request is not allowed');
    const configuredOrigin = normalizeConfiguredOrigin(opts?.consoleBaseUrl) ?? getRequestConsoleOrigin(req);
    // A configured public console origin remains valid when a trusted reverse
    // proxy rewrites Host to its loopback upstream authority. Compare parsed
    // origins so paths, credentials, and malformed values cannot broaden it.
    const configuredOriginMatchesLoopback =
      Boolean(configuredOrigin && originUrl.origin === configuredOrigin && isLoopbackAuthority(hostHeader));
    if (!configuredOriginMatchesLoopback) {
      const expectedProto = isSecureRequest(req, opts?.trustProxy) ? 'https:' : 'http:';
      if (/[\s/?#@\\]/.test(hostHeader)) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Invalid Host header for Origin verification');
      let hostUrl: URL;
      try { hostUrl = new URL(`${expectedProto}//${hostHeader}`); } catch { throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Invalid Host header for Origin verification'); }
      if (!hostUrl.host || hostUrl.username || hostUrl.password || hostUrl.pathname !== '/' || hostUrl.search || hostUrl.hash) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Invalid Host header for Origin verification');
      if (originUrl.protocol !== expectedProto) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-scheme Origin request is not allowed');
      if (originUrl.host.toLowerCase() !== hostUrl.host.toLowerCase()) throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-origin request is not allowed');
    }
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && secFetchSite.trim().toLowerCase() === 'cross-site') {
    throw makeHttpError(403, 'CSRF_ORIGIN_DENIED', 'Cross-site request is not allowed');
  }
}

function normalizeConfiguredOrigin(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isLoopbackAuthority(raw: string): boolean {
  if (!raw || /[\s/?#@\\]/.test(raw)) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    return Boolean(parsed.host) && !parsed.username && !parsed.password && parsed.pathname === '/' &&
      !parsed.search && !parsed.hash && isLoopbackAddress(parsed.hostname);
  } catch {
    return false;
  }
}

function assertJsonCsrfHeaders(req: IncomingMessage): void {
  assertOriginCsrfHeaders(req);
  const contentTypeHeader = req.headers['content-type'];
  if (typeof contentTypeHeader === 'string' && contentTypeHeader.trim() !== '') {
    const mediaType = contentTypeHeader.split(';')[0]?.trim().toLowerCase() ?? '';
    if (mediaType && mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
      throw makeHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected Content-Type: application/json');
    }
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  assertJsonCsrfHeaders(req);
  const buf = await readRawBuffer(req, maxBytes);
  const raw = buf.length === 0 ? '' : buf.toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw makeHttpError(400, 'INVALID_JSON', 'Invalid JSON body'); }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  throw makeHttpError(400, 'INVALID_JSON', 'JSON body must be an object');
}

export function parseOptionalInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function sanitizeContentDispositionFilename(
  raw: string | null | undefined,
  fallback = 'download',
): string {
  const cleaned = path.basename((raw ?? '').trim()).replace(/["\\\r\n/\0\x00-\x1f\x7f]/g, '_').trim();
  return cleaned || fallback;
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function buildContentDisposition(
  disposition: 'inline' | 'attachment',
  rawName: string | null | undefined,
  fallback = 'download',
): string {
  const safeName = sanitizeContentDispositionFilename(rawName, fallback);
  const asciiName = safeName.replace(/[^\x20-\x7e]|["\\;]/g, '_').trim() || fallback;
  return asciiName !== safeName
    ? `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeRfc5987(safeName)}`
    : `${disposition}; filename="${asciiName}"`;
}

const ALLOWED_LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function parseValidatedHostUrl(hostHeader: unknown): URL | null {
  if (typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/?#@\\\x00-\x1f\x7f]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  if (!parsed.host || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  return parsed;
}

export type ParsedGatewayRequestUrl =
  | { ok: true; url: URL; pathname: string }
  | { ok: false; status: 400; code: 'BAD_REQUEST'; error: string };

/**
 * Safely validates the `Host` header (when present) and parses `req.url` without throwing
 * `ERR_INVALID_URL` on malformed `Host` headers (e.g. `Host: bad:port`) or invalid request URLs.
 */
export function parseGatewayRequestUrl(
  req: Pick<IncomingMessage, 'url' | 'headers'>,
): ParsedGatewayRequestUrl {
  const rawHost = req.headers.host;
  let baseOrigin = 'http://localhost';
  if (rawHost !== undefined) {
    const hostUrl = parseValidatedHostUrl(rawHost);
    if (!hostUrl) {
      return {
        ok: false,
        status: 400,
        code: 'BAD_REQUEST',
        error: 'Invalid Host header',
      };
    }
    baseOrigin = hostUrl.origin;
  }

  const suppliedUrl = req.url ?? '/';
  const rawUrl = /^\/{2,}(?=api(?:\/|\?|$))/i.test(suppliedUrl)
    ? `/${suppliedUrl.replace(/^\/+/, '')}`
    : suppliedUrl;
  let url: URL;
  try {
    url = new URL(rawUrl, baseOrigin);
  } catch {
    return {
      ok: false,
      status: 400,
      code: 'BAD_REQUEST',
      error: 'Invalid request URL',
    };
  }
  const pathname = url.pathname.replace(/\/{2,}/g, '/');
  return { ok: true, url, pathname };
}

/**
 * Validates that an HTTP `Host` header strictly names a loopback host (`127.0.0.1`, `localhost`,
 * or `[::1]`, with optional port) to block DNS rebinding attacks in local no-auth mode.
 */
export function isAllowedLoopbackHostHeader(hostHeader: unknown): boolean {
  const parsed = parseValidatedHostUrl(hostHeader);
  return parsed !== null && ALLOWED_LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
}

/**
 * Enforces strict loopback `Host` header validation whenever Gateway runs in local no-auth mode
 * on a loopback bind address, blocking DNS rebinding attacks (`Host: evil.com:<port>`).
 */
export function checkLoopbackHostInLocalNoAuthMode(
  ctx: Pick<RouteContext, 'config'>,
  req: IncomingMessage,
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  if (ctx.config.requireAuth || !isLoopbackAddress(ctx.config.host)) {
    return { ok: true };
  }
  const rawHost = req.headers.host;
  // Synthetic unit-test mocks without a socket and without a Host header are allowed;
  // all real socket connections or any request carrying a Host header MUST pass strict loopback validation.
  const hasRealSocket = Boolean((req.socket as { remoteAddress?: string } | undefined)?.remoteAddress);
  if (rawHost === undefined && !hasRealSocket) {
    return { ok: true };
  }
  if (!isAllowedLoopbackHostHeader(rawHost)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_HOST',
      error: 'Non-loopback Host header is not allowed in local no-auth mode',
    };
  }
  return { ok: true };
}

export function admitAuth(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  level: AuthLevel,
): SessionState | null {
  const hostVerdict = checkLoopbackHostInLocalNoAuthMode(ctx, req);
  if (!hostVerdict.ok) {
    sendError(res, hostVerdict.status, hostVerdict.code, hostVerdict.error);
    return null;
  }
  const verdict = ctx.auth.admit(req, level, ctx.env);
  if (!verdict.ok) {
    if (verdict.status === 429 && verdict.retryAfterSec !== undefined) {
      res.setHeader('Retry-After', String(verdict.retryAfterSec));
      sendError(res, verdict.status, verdict.code, verdict.error, { retryAfterSec: verdict.retryAfterSec });
    } else {
      sendError(res, verdict.status, verdict.code, verdict.error);
    }
    return null;
  }
  return verdict.session;
}

export function admitRoute(
  { ctx, req, res, method, pathname }: RouteRequest,
  methods: readonly string[],
  level: AuthLevel,
  options?: { sendAllow: boolean },
): SessionState | null {
  if (!methods.includes(method)) {
    if (options?.sendAllow) res.setHeader('Allow', methods.join(', '));
    sendError(res, 405, 'METHOD_NOT_ALLOWED', `Method ${method} not allowed on ${pathname}`);
    return null;
  }
  return admitAuth(ctx, req, res, level);
}

export function checkAuth(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  level: AuthLevel,
): boolean {
  return admitAuth(ctx, req, res, level) !== null;
}

export function handleKernelError(res: ServerResponse, err: unknown): void {
  const e = err as Error & { code?: string; status?: number };
  if (e?.status && e?.code) {
    if (e.status === 413 && !res.headersSent) {
      res.setHeader('Connection', 'close');
    }
    sendError(res, e.status, e.code, e.message);
    return;
  }
  if (e?.code === 'BAD_REQUEST' || e?.code === 'INVALID_ARGUMENT' || e?.code === 'INVALID_PARAMS') {
    sendError(res, 400, e.code, e.message);
    return;
  }
  if (e?.code === 'PERMISSION_DENIED' || e?.code === 'FORBIDDEN') {
    sendError(res, 403, e.code, e.message);
    return;
  }
  if (e?.code === 'NOT_FOUND') {
    sendError(res, 404, 'NOT_FOUND', e.message);
    return;
  }
  if (e?.code === 'CONFLICT' || e?.code === 'DB_EPOCH_MISMATCH') {
    sendError(res, 409, e.code, e.message);
    return;
  }
  if (e?.code === 'BUDGET_EXCEEDED') {
    sendError(res, 402, 'BUDGET_EXCEEDED', e.message);
    return;
  }
  sendError(
    res,
    502,
    e?.code ?? 'KERNEL_ERROR',
    e instanceof Error ? e.message : 'Kernel write failed',
  );
}

/** Public webhook failures must never expose kernel transport details such as a UDS path. */
export function handleWebhookError(res: ServerResponse, err?: unknown): void {
  const e = err as Error & { code?: string; status?: number };
  // Preserve intentionally safe HTTP parsing errors such as body-size limits.
  if (e?.status && e?.code && e.status >= 400 && e.status < 500) {
    sendError(res, e.status, e.code, e.message);
    return;
  }
  sendError(res, 502, 'WEBHOOK_UNAVAILABLE', 'Webhook delivery is temporarily unavailable');
}
