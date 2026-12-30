import fs from 'node:fs';
import path from 'node:path';
import { openKernelDb, type KernelDb } from '../../../kernel/src/index.ts';
import { ImAdapterRegistry } from '../../src/adapters/interface.ts';
import { GatewayAuth } from '../../src/auth.ts';
import { loadGatewayConfig, type GatewayConfig } from '../../src/config.ts';
import type { KernelWriteBridge } from '../../src/kernel-bridge.ts';
import { GatewayRoStore, type GatewayRoStoreOptions } from '../../src/ro-store.ts';
import type { RouteContext } from '../../src/routes/context.ts';
import { createStubKernelBridge } from './bridge.ts';
import { makeTmpDir } from './tmp.ts';

export interface CreateTestRouteContextOptions {
  store: GatewayRoStore;
  dbPath: string;
  tracesDir?: string;
  config?: Partial<GatewayConfig>;
  env?: NodeJS.ProcessEnv;
  bridge?: KernelWriteBridge;
  bridgeOverrides?: Partial<KernelWriteBridge>;
  auth?: GatewayAuth;
  adapters?: ImAdapterRegistry;
  startedAt?: number;
  settingsOverlay?: Map<string, unknown>;
  settingsStore?: RouteContext['settingsStore'];
  activeSseCloseFns?: Set<() => void>;
  runCliOnboardingAction?: RouteContext['runCliOnboardingAction'];
  eventLoopDelay?: RouteContext['eventLoopDelay'];
  now?: RouteContext['now'];
}

/**
 * Constructs a contract-faithful `RouteContext` backed by a real `GatewayRoStore`,
 * `GatewayConfig`, `GatewayAuth`, `ImAdapterRegistry`, and `KernelRpcBridge`-derived
 * `KernelWriteBridge` (fail-fast on unexpected RPCs) without hollow `{}` casts.
 */
export function createTestRouteContext(opts: CreateTestRouteContextOptions): RouteContext {
  const dir = path.dirname(opts.dbPath);
  const tracesDir = opts.tracesDir ?? path.join(dir, 'traces');
  const configEnv: NodeJS.ProcessEnv = {
    HOME: dir,
    LEAF_DATA_DIR: dir,
    ...(opts.env ?? {}),
  };
  const config = loadGatewayConfig(
    {
      stateDbPath: opts.dbPath,
      tracesDir,
      socketPath: path.join(dir, 'kernel.sock'),
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      ...opts.config,
    },
    configEnv,
  );
  const bridge = opts.bridge ?? createStubKernelBridge(opts.bridgeOverrides);
  const auth = opts.auth ?? new GatewayAuth(config);
  const adapters =
    opts.adapters ??
    new ImAdapterRegistry({
      sink: (post) => bridge.postInbox(post),
      store: opts.store,
    });

  return {
    config,
    store: opts.store,
    bridge,
    auth,
    adapters,
    startedAt: opts.startedAt ?? Date.now(),
    settingsOverlay: opts.settingsOverlay ?? new Map<string, unknown>(),
    activeSseCloseFns: opts.activeSseCloseFns ?? new Set<() => void>(),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.settingsStore !== undefined ? { settingsStore: opts.settingsStore } : {}),
    ...(opts.runCliOnboardingAction !== undefined
      ? { runCliOnboardingAction: opts.runCliOnboardingAction }
      : {}),
    ...(opts.eventLoopDelay !== undefined ? { eventLoopDelay: opts.eventLoopDelay } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };
}

export interface CreateIsolatedRouteContextOptions
  extends Omit<CreateTestRouteContextOptions, 'store' | 'dbPath' | 'tracesDir'> {
  prefix?: string;
  dir?: string;
  buildId?: string;
  storeSettingsStore?: GatewayRoStoreOptions['settingsStore'];
  seed?: (db: KernelDb, paths: { dir: string; dbPath: string; tracesDir: string }) => void;
}

export interface IsolatedRouteContextHandle {
  dir: string;
  dbPath: string;
  tracesDir: string;
  db: KernelDb;
  store: GatewayRoStore;
  ctx: RouteContext;
  cleanup: () => void;
}

/**
 * Creates a self-contained temporary SQLite `KernelDb` + `GatewayRoStore` + `RouteContext`
 * for route-level tests that need full boundary contracts without booting an HTTP server.
 */
export function createIsolatedRouteContext(
  opts: CreateIsolatedRouteContextOptions = {},
): IsolatedRouteContextHandle {
  const ownsDir = !opts.dir;
  const dir = opts.dir ?? makeTmpDir(opts.prefix ?? 'leaf-gw-ctx-');
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });

  const db = openKernelDb(dbPath);
  if (opts.seed) {
    opts.seed(db, { dir, dbPath, tracesDir });
  }
  const store = new GatewayRoStore({
    dbPath,
    tracesDir,
    ...(opts.buildId !== undefined ? { buildId: opts.buildId } : {}),
    ...(opts.storeSettingsStore !== undefined ? { settingsStore: opts.storeSettingsStore } : {}),
  });
  const ctx = createTestRouteContext({
    ...opts,
    store,
    dbPath,
    tracesDir,
  });

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    for (const close of [...ctx.activeSseCloseFns]) close();
    try {
      store.close();
    } catch {
      // ignore double-close
    }
    try {
      db.close();
    } catch {
      // ignore double-close
    }
    if (ownsDir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  return { dir, dbPath, tracesDir, db, store, ctx, cleanup };
}
