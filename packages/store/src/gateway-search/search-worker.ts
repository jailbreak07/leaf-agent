import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  isWindowsPathLike,
  resolveLeafRuntimeRoot,
  stripWindowsLongPathPrefix,
} from '../../../platform/src/paths.ts';
import { getDbSchemaVersion, withPinnedDbSchema } from '../db.ts';
import type { ActorVisibilityScope } from '../queries.ts';
import { ReadOnlyStoreContext } from '../watermarks/context.ts';
import { queryDbSearchScopes } from './scope-executors.ts';
import { prepareSearchStatements } from './sql-and-statements.ts';
import type {
  DbScopeSearchOutput,
  PreparedSearchStatements,
  SearchQueryOptions,
} from './types.ts';

const SEARCH_WORKER_KIND = 'gateway-search-db';
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

interface SearchWorkerInitData {
  readonly kind: typeof SEARCH_WORKER_KIND;
  readonly dbPath: string;
  readonly tracesDir: string;
}

export interface SearchWorkerQueryPayload {
  readonly trimmed: string;
  readonly scopes: readonly string[];
  readonly candidateLimit: number;
  readonly opts: SearchQueryOptions;
  readonly preResolvedActorScope: ActorVisibilityScope | null;
  readonly rawFixedQuery?: string;
  readonly deferFixedDeliverableDiskCheck: boolean;
}

type WorkerOutboundMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'init-error'; readonly message: string }
  | { readonly type: 'result'; readonly id: number; readonly output: DbScopeSearchOutput }
  | { readonly type: 'error'; readonly id: number; readonly message: string };

type WorkerInboundMessage =
  | { readonly type: 'query'; readonly id: number; readonly payload: SearchWorkerQueryPayload }
  | { readonly type: 'close' };

function isSearchWorkerData(data: unknown): data is SearchWorkerInitData {
  if (!data || typeof data !== 'object') return false;
  const rec = data as Record<string, unknown>;
  return (
    rec.kind === SEARCH_WORKER_KIND &&
    typeof rec.dbPath === 'string' &&
    typeof rec.tracesDir === 'string'
  );
}

function toWorkerFileUrl(filePath: string, platform: NodeJS.Platform): URL {
  if (platform === 'win32' && process.platform !== 'win32' && isWindowsPathLike(filePath)) {
    const cleaned = stripWindowsLongPathPrefix(filePath);
    const slash = cleaned.replace(/\\/g, '/');
    const encoded = slash
      .split('/')
      .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join('/');
    if (slash.startsWith('//')) {
      const parts = slash.slice(2).split('/');
      const host = parts.shift() ?? '';
      return new URL(`file://${host}/${parts.map((seg) => encodeURIComponent(seg)).join('/')}`);
    }
    return new URL(`file:///${encoded}`);
  }
  return pathToFileURL(filePath);
}

export interface ResolveSearchWorkerUrlOptions {
  readonly existsSync?: (p: string) => boolean;
  readonly runtimeRoot?: string;
  readonly platform?: NodeJS.Platform;
}

export function resolveSearchWorkerUrl(
  metaUrl: string = import.meta.url,
  opts: ResolveSearchWorkerUrlOptions = {},
): URL {
  const platform = opts.platform ?? process.platform;
  const exists = opts.existsSync ?? fs.existsSync;
  const parsedMeta = new URL(metaUrl);
  const ext = parsedMeta.pathname.toLowerCase().endsWith('.ts') ? '.ts' : '.js';
  const sibling = new URL(`./search-worker${ext}`, parsedMeta);
  try {
    const siblingPath =
      platform === 'win32' && process.platform !== 'win32' && /^\/[A-Za-z]:\//.test(sibling.pathname)
        ? decodeURIComponent(sibling.pathname.slice(1)).replace(/\//g, '\\')
        : fileURLToPath(sibling);
    if (exists(siblingPath)) return sibling;
    const runtimeRoot = opts.runtimeRoot ?? resolveLeafRuntimeRoot(metaUrl, '../../../..');
    const codeSubdir = ext === '.ts' ? 'src' : 'dist';
    const useWin32 = platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(runtimeRoot));
    const fallback = useWin32
      ? path.win32.join(runtimeRoot, 'packages', 'store', codeSubdir, 'gateway-search', `search-worker${ext}`)
      : path.join(runtimeRoot, 'packages', 'store', codeSubdir, 'gateway-search', `search-worker${ext}`);
    if (exists(fallback)) return toWorkerFileUrl(fallback, platform);
  } catch {
    // Keep the sibling URL for synthetic URLs used by tests.
  }
  return sibling;
}

function workerExecArgv(): string[] {
  return process.execArgv.filter(
    (arg) => arg === '--experimental-strip-types' || arg === '--no-experimental-strip-types',
  );
}

/**
 * Extracts only the structured-cloneable subset of `SearchQueryOptions` consumed by
 * `queryDbSearchScopes`, stripping functions, `AbortSignal`, and retriever hooks.
 */
export function pickWorkerSearchOptions(opts: SearchQueryOptions): SearchQueryOptions {
  let cleanEnv: NodeJS.ProcessEnv | undefined;
  if (opts.fixed && opts.env) {
    cleanEnv = {};
    for (const [k, v] of Object.entries(opts.env)) {
      if (typeof v === 'string') cleanEnv[k] = v;
    }
  }
  return {
    ...(opts.consoleFeed ? { consoleFeed: true } : {}),
    ...(opts.word ? { word: true } : {}),
    ...(opts.fixed ? { fixed: true } : {}),
    ...(opts.ignoreCase ? { ignoreCase: true } : {}),
    ...(opts.actorId !== undefined ? { actorId: opts.actorId } : {}),
    ...(opts.excludeSelfTurnId !== undefined ? { excludeSelfTurnId: opts.excludeSelfTurnId } : {}),
    ...(opts.asOfTs !== undefined ? { asOfTs: opts.asOfTs } : {}),
    ...(opts.includeInvalidated ? { includeInvalidated: true } : {}),
    ...(opts.excludeCancelledIssues ? { excludeCancelledIssues: true } : {}),
    ...(opts.extraRoots ? { extraRoots: [...opts.extraRoots] } : {}),
    ...(cleanEnv ? { env: cleanEnv } : {}),
  };
}

interface PendingJob {
  resolve: (value: DbScopeSearchOutput | null) => void;
  cleanupAbort?: () => void;
}

interface ActiveWorkerState {
  readonly worker: Worker;
  readonly ready: Promise<boolean>;
  readonly jobs: Map<number, PendingJob>;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Lightweight per-store `worker_threads` client for offloading synchronous SQLite
 * FTS5 search scopes off the Gateway event loop. Lazily spawned, `.unref()`'d so it
 * never pins process exit, auto-reaped on idle, and deterministically terminated on
 * `close()` so tests and servers never leak open handles.
 */
export class SearchDbWorkerClient {
  private readonly dbPath: string;
  private readonly tracesDir: string;
  private readonly idleTimeoutMs: number;
  private state: ActiveWorkerState | null = null;
  private nextJobId = 1;
  private closed = false;
  private permanentlyDisabled = false;

  constructor(opts: { dbPath: string; tracesDir: string; idleTimeoutMs?: number }) {
    this.dbPath = opts.dbPath;
    this.tracesDir = opts.tracesDir;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  }

  private scheduleIdleShutdown(state: ActiveWorkerState): void {
    if (state.jobs.size > 0 || state.idleTimer !== null) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (this.state === state && state.jobs.size === 0) {
        this.teardownState(state);
      }
    }, this.idleTimeoutMs);
    state.idleTimer.unref?.();
  }

  private clearIdleShutdown(state: ActiveWorkerState): void {
    if (state.idleTimer !== null) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  private settleAllPending(state: ActiveWorkerState): void {
    for (const job of state.jobs.values()) {
      job.cleanupAbort?.();
      job.resolve(null);
    }
    state.jobs.clear();
  }

  private teardownState(state: ActiveWorkerState): void {
    this.clearIdleShutdown(state);
    if (this.state === state) this.state = null;
    this.settleAllPending(state);
    try {
      const msg: WorkerInboundMessage = { type: 'close' };
      state.worker.postMessage(msg);
    } catch {
      // Worker may already be exiting.
    }
    void state.worker.terminate().catch(() => {});
  }

  private ensureWorker(): ActiveWorkerState | null {
    if (this.closed || this.permanentlyDisabled) return null;
    if (this.state) return this.state;

    let worker: Worker;
    try {
      const workerUrl = resolveSearchWorkerUrl();
      const workerFile = fileURLToPath(workerUrl);
      if (!fs.existsSync(workerFile)) {
        this.permanentlyDisabled = true;
        return null;
      }
      worker = new Worker(workerUrl, {
        execArgv: workerExecArgv(),
        workerData: {
          kind: SEARCH_WORKER_KIND,
          dbPath: this.dbPath,
          tracesDir: this.tracesDir,
        } satisfies SearchWorkerInitData,
      });
    } catch {
      this.permanentlyDisabled = true;
      return null;
    }

    worker.unref();
    let resolveReady!: (ok: boolean) => void;
    const ready = new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
    const state: ActiveWorkerState = {
      worker,
      ready,
      jobs: new Map(),
      idleTimer: null,
    };
    this.state = state;

    let readySettled = false;
    const settleReady = (ok: boolean) => {
      if (readySettled) return;
      readySettled = true;
      resolveReady(ok);
    };

    const failState = (disable: boolean) => {
      if (disable) this.permanentlyDisabled = true;
      settleReady(false);
      this.clearIdleShutdown(state);
      if (this.state === state) this.state = null;
      this.settleAllPending(state);
    };

    worker.on('message', (message: WorkerOutboundMessage) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'ready') {
        settleReady(true);
        this.scheduleIdleShutdown(state);
        return;
      }
      if (message.type === 'init-error') {
        failState(false);
        void worker.terminate().catch(() => {});
        return;
      }
      const job = state.jobs.get(message.id);
      if (!job) return;
      state.jobs.delete(message.id);
      job.cleanupAbort?.();
      if (message.type === 'result') {
        job.resolve(message.output);
      } else {
        job.resolve(null);
      }
      this.scheduleIdleShutdown(state);
    });

    worker.once('error', () => failState(false));
    worker.once('exit', () => failState(false));
    return state;
  }

  /**
   * Executes `queryDbSearchScopes` off the main thread. Returns `null` when aborted,
   * closed, or unavailable so the caller can return empty (if aborted/closed) or fall
   * back to synchronous in-process execution.
   */
  async run(
    payload: SearchWorkerQueryPayload,
    signal?: AbortSignal,
  ): Promise<DbScopeSearchOutput | null> {
    if (this.closed || this.permanentlyDisabled || signal?.aborted) return null;
    const state = this.ensureWorker();
    if (!state) return null;

    const ok = await state.ready;
    if (!ok || this.closed || this.state !== state || signal?.aborted) return null;

    this.clearIdleShutdown(state);
    const id = this.nextJobId++;

    return new Promise<DbScopeSearchOutput | null>((resolve) => {
      let settled = false;
      const done = (value: DbScopeSearchOutput | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const onAbort = () => {
        state.jobs.delete(id);
        done(null);
        this.scheduleIdleShutdown(state);
      };
      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      state.jobs.set(id, { resolve: done, cleanupAbort });
      try {
        const msg: WorkerInboundMessage = { type: 'query', id, payload };
        state.worker.postMessage(msg);
      } catch {
        state.jobs.delete(id);
        cleanupAbort?.();
        done(null);
        this.scheduleIdleShutdown(state);
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.state) {
      this.teardownState(this.state);
    }
  }
}

if (!isMainThread && parentPort && isSearchWorkerData(workerData)) {
  const port = parentPort;
  let ctx: ReadOnlyStoreContext | null = null;
  let stmts: PreparedSearchStatements | null = null;
  let lastSchemaVersion: number | null = null;

  try {
    ctx = new ReadOnlyStoreContext({
      dbPath: workerData.dbPath,
      tracesDir: workerData.tracesDir,
    });
    stmts = prepareSearchStatements(ctx.db);
    lastSchemaVersion = getDbSchemaVersion(ctx.db);
  } catch (error) {
    port.postMessage({
      type: 'init-error',
      message: error instanceof Error ? error.message : String(error),
    } satisfies WorkerOutboundMessage);
    port.close();
  }

  if (ctx && stmts) {
    const activeCtx = ctx;
    let activeStmts = stmts;

    port.on('message', (message: WorkerInboundMessage) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'close') {
        try {
          activeCtx.close();
        } catch {
          // Best-effort cleanup
        }
        port.close();
        return;
      }
      if (message.type !== 'query') return;
      try {
        const output = withPinnedDbSchema(activeCtx.db, () => {
          const sv = getDbSchemaVersion(activeCtx.db);
          if (sv !== lastSchemaVersion) {
            activeStmts = prepareSearchStatements(activeCtx.db);
            lastSchemaVersion = sv;
          }
          const p = message.payload;
          return queryDbSearchScopes(
            activeCtx,
            activeStmts,
            p.trimmed,
            new Set(p.scopes),
            p.candidateLimit,
            p.opts,
            p.preResolvedActorScope,
            p.rawFixedQuery,
            p.deferFixedDeliverableDiskCheck,
          );
        });
        port.postMessage({
          type: 'result',
          id: message.id,
          output,
        } satisfies WorkerOutboundMessage);
      } catch (error) {
        port.postMessage({
          type: 'error',
          id: message.id,
          message: error instanceof Error ? error.message : String(error),
        } satisfies WorkerOutboundMessage);
      }
    });

    port.postMessage({ type: 'ready' } satisfies WorkerOutboundMessage);
  }
}
