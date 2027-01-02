import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { GatewayNodeWssBridge, NodeCasPolicy } from '../../../../node/src/index.ts';
import type { EventLoopDelayTracker, KeyedLatencyTracker } from '../../../../platform/src/index.ts';
import type { ImAdapterRegistry } from '../../adapters/interface.ts';
import {
  GatewayAuth,
  getRequestConsoleOrigin,
  isSecureRequest,
  trustsForwardedOrigin,
  sendError,
  type AuthLevel,
  type SessionState,
} from '../../auth.ts';
import { isLoopbackAddress, type GatewayConfig, type TrustProxySetting } from '../../config.ts';
import type { KernelWriteBridge } from '../../kernel-bridge.ts';
import type { OutboundDispatcher } from '../../outbound-dispatcher.ts';
import type { GatewayRoStore } from '../../ro-store.ts';
import type { RuntimeSettingsStore } from '../../settings-store.ts';
import type { GatewayChannelController } from '../channels.ts';
import type { GatewayCliModelsProber } from '../onboarding-cli-models.ts';
import type { GatewayCliOnboardingActionRunner } from '../onboarding-cli-actions.ts';
import type { GatewayLocalToolsScanner } from '../onboarding-local-tools.ts';
import type { TurnControl } from '../../turn-runtime.ts';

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
  authLog?: (entry: Record<string, unknown>) => void;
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

export * from './security.ts';
