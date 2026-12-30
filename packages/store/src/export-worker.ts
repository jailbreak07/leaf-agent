import fs from 'node:fs';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { isWindowsPathLike, resolveLeafRuntimeRoot, stripWindowsLongPathPrefix } from '../../platform/src/paths.ts';
import { openReadOnlyDb } from './db.ts';
import { exportWorkspace, type ExportOptions } from './workspace-export.ts';
import { exportWorkspaceMarkdown, type MarkdownExportOptions } from './markdown-export.ts';

export type WorkspaceExportWorkerOptions = Omit<ExportOptions, 'onIncomplete'>;

type ExportWorkerMessage =
  | { type: 'ready'; id?: undefined }
  | { type: 'chunk'; id: number; bytes: Uint8Array }
  | { type: 'done'; id: number; incomplete?: boolean }
  | { type: 'error'; id: number; message: string; code?: string };

type ExportWorkerRequest = {
  mode: 'json' | 'markdown';
  dbPath: string;
  options: WorkspaceExportWorkerOptions | MarkdownExportOptions;
};

type ExportWorkerJob = {
  id: number;
  onMessage: (message: ExportWorkerMessage) => void;
  onError: (error: Error) => void;
};

let pooledWorker: {
  worker: Worker;
  ready: Promise<void>;
  jobs: Map<number, ExportWorkerJob>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  scheduleIdleTermination: () => void;
} | null = null;
let nextJobId = 1;

const WORKSPACE_EXPORT_WORKER_KIND = 'workspace-export';

function isWorkspaceExportWorkerData(
  data: unknown,
): data is { kind: typeof WORKSPACE_EXPORT_WORKER_KIND; mode: 'idle' } | ExportWorkerRequest {
  if (!data || typeof data !== 'object') return false;
  const rec = data as Record<string, unknown>;
  if (rec.kind === WORKSPACE_EXPORT_WORKER_KIND) return true;
  return (rec.mode === 'json' || rec.mode === 'markdown') && typeof rec.dbPath === 'string';
}

function getPooledWorker() {
  if (pooledWorker) return pooledWorker;
  const worker = new Worker(resolveExportWorkerUrl(), {
    execArgv: workerExecArgv(),
    workerData: { kind: WORKSPACE_EXPORT_WORKER_KIND, mode: 'idle' },
  });
  worker.unref();
  const jobs = new Map<number, ExportWorkerJob>();
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const scheduleIdleTermination = () => {
    if (pool.jobs.size !== 0 || pool.idleTimer !== null) return;
    pool.idleTimer = setTimeout(() => {
      pool.idleTimer = null;
      if (pooledWorker === pool && pool.jobs.size === 0) {
        pooledWorker = null;
        void worker.terminate();
      }
    }, 1_000);
    pool.idleTimer.unref?.();
  };
  const pool = {
    worker,
    ready,
    jobs,
    idleTimer: null as ReturnType<typeof setTimeout> | null,
    scheduleIdleTermination,
  };
  pooledWorker = pool;
  worker.on('message', (message: ExportWorkerMessage) => {
    if (message?.type === 'ready') {
      resolveReady();
      // A prewarmed worker has no active job to trigger the normal idle
      // scheduling path. Start the same bounded idle lifetime here so a
      // gateway that only imports this module does not keep Node alive.
      scheduleIdleTermination();
      return;
    }
    const job = typeof message?.id === 'number' ? jobs.get(message.id) : undefined;
    if (!job) return;
    job.onMessage(message);
    if (message.type === 'done' || message.type === 'error') jobs.delete(message.id);
    scheduleIdleTermination();
  });
  const failPool = (cause: unknown) => {
    const error = cause instanceof Error ? cause : new Error(String(cause));
    rejectReady(error);
    for (const job of jobs.values()) job.onError(error);
    jobs.clear();
    if (pool.idleTimer !== null) clearTimeout(pool.idleTimer);
    pool.idleTimer = null;
    if (pooledWorker === pool) pooledWorker = null;
  };
  worker.once('error', failPool);
  worker.once('exit', (code) => {
    if (code !== 0) failPool(new Error(`Workspace export worker exited with ${code}`));
    else if (pooledWorker === pool) pooledWorker = null;
  });
  return pool;
}

async function startPooledJob(
  mode: 'json' | 'markdown',
  dbPath: string,
  options: WorkspaceExportWorkerOptions | MarkdownExportOptions,
  onMessage: (message: ExportWorkerMessage) => void,
  onError: (error: Error) => void,
  signal?: AbortSignal,
): Promise<{ pool: NonNullable<typeof pooledWorker>; id: number }> {
  if (signal?.aborted) throw makeWorkerError('Workspace export aborted', 'EXPORT_ABORTED');
  const pool = getPooledWorker();
  await pool.ready;
  if (signal?.aborted) throw makeWorkerError('Workspace export aborted', 'EXPORT_ABORTED');
  if (pool.idleTimer !== null) {
    clearTimeout(pool.idleTimer);
    pool.idleTimer = null;
  }
  const id = nextJobId++;
  pool.jobs.set(id, { id, onMessage, onError });
  pool.worker.postMessage({ type: 'start', id, mode, dbPath, options });
  return { pool, id };
}

/** Start loading the worker module without pinning the host process. */
export function prewarmWorkspaceExportWorker(): Promise<void> {
  return getPooledWorker().ready.catch(() => {});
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

export interface ResolveExportWorkerUrlOptions {
  readonly existsSync?: (p: string) => boolean;
  readonly runtimeRoot?: string;
  readonly platform?: NodeJS.Platform;
}

export function resolveExportWorkerUrl(
  metaUrl: string = import.meta.url,
  opts: ResolveExportWorkerUrlOptions = {},
): URL {
  const platform = opts.platform ?? process.platform;
  const exists = opts.existsSync ?? fs.existsSync;
  const parsedMeta = new URL(metaUrl);
  const ext = parsedMeta.pathname.toLowerCase().endsWith('.ts') ? '.ts' : '.js';
  const sibling = new URL(`./export-worker${ext}`, parsedMeta);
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
      ? path.win32.join(runtimeRoot, 'packages', 'store', codeSubdir, `export-worker${ext}`)
      : path.join(runtimeRoot, 'packages', 'store', codeSubdir, `export-worker${ext}`);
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

function makeWorkerError(message: string, code?: string): Error {
  const error = new Error(message);
  if (code) Object.assign(error, { code });
  return error;
}

/**
 * Run one export in a dedicated worker and expose its bounded chunks as an async
 * iterator. The worker opens its own read-only SQLite handle, so no DatabaseSync
 * object crosses the thread boundary and the gateway event loop does no snapshot
 * extraction or rendering work.
 */
export async function* exportWorkspaceInWorker(
  dbPath: string,
  options: WorkspaceExportWorkerOptions = {},
  signal?: AbortSignal,
): AsyncGenerator<Buffer> {
  const chunks: Buffer[] = [];
  let finished = false;
  let failure: Error | null = null;
  let wake: (() => void) | null = null;
  let job: { pool: NonNullable<typeof pooledWorker>; id: number } | null = null;
  const wakeConsumer = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const abortWorker = () => {
    if (finished) return;
    if (job) {
      try { job.pool.worker.postMessage({ type: 'abort', id: job.id }); } catch { /* worker may already be gone */ }
    }
    failure ??= makeWorkerError('Workspace export aborted', 'EXPORT_ABORTED');
    wakeConsumer();
  };
  const onAbort = () => abortWorker();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    job = await startPooledJob('json', dbPath, options, (message) => {
      if (message?.type === 'chunk') {
        chunks.push(Buffer.from(message.bytes));
      } else if (message?.type === 'error') {
        failure = makeWorkerError(message.message, message.code);
        finished = true;
      } else if (message?.type === 'done') {
        finished = true;
      }
      wakeConsumer();
    }, (error) => {
      failure ??= error instanceof Error ? error : new Error(String(error));
      finished = true;
      wakeConsumer();
    }, signal);
    for (;;) {
      if (chunks.length > 0) {
        const chunk = chunks.shift()!;
        // Let the worker produce the next bounded chunk only after the
        // consumer has asked for it. This keeps a slow HTTP response from
        // accumulating the whole export in the Gateway heap.
        yield chunk;
        try { job?.pool.worker.postMessage({ type: 'ack', id: job.id }); } catch { /* worker may have exited */ }
        continue;
      }
      if (failure) throw failure;
      if (finished) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (job) {
      if (!finished) {
        try { job.pool.worker.postMessage({ type: 'abort', id: job.id }); } catch { /* worker may have exited */ }
      }
      job.pool.jobs.delete(job.id);
      job.pool.scheduleIdleTermination();
    }
  }
}

export function exportWorkspaceMarkdownInWorker(
  dbPath: string,
  options: MarkdownExportOptions = {},
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let job: { pool: NonNullable<typeof pooledWorker>; id: number } | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
      if (job) {
        job.pool.jobs.delete(job.id);
        job.pool.scheduleIdleTermination();
      }
    };
    const onAbort = () => {
      if (job) {
        try { job.pool.worker.postMessage({ type: 'abort', id: job.id }); } catch { /* best effort */ }
      }
      finish(() => reject(makeWorkerError('Workspace export aborted', 'EXPORT_ABORTED')));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    startPooledJob('markdown', dbPath, options, (message) => {
      if (message?.type === 'chunk') finish(() => resolve(Buffer.from(message.bytes).toString('utf8')));
      else if (message?.type === 'error') finish(() => reject(makeWorkerError(message.message, message.code)));
      else finish(() => reject(new Error('Workspace Markdown export worker returned no data')));
    }, (error) => finish(() => reject(error)), signal).then((started) => { job = started; }).catch((error) => finish(() => reject(error)));
  });
}

if (!isMainThread && parentPort && isWorkspaceExportWorkerData(workerData)) {
  const port = parentPort;
  if ((workerData as { mode?: string }).mode === 'idle') {
    const aborted = new Set<number>();
    const ackWaiters = new Map<number, () => void>();
    let queue = Promise.resolve();
    const waitForAck = (id: number): Promise<void> => {
      if (aborted.has(id)) return Promise.resolve();
      return new Promise(resolve => ackWaiters.set(id, resolve));
    };
    const releaseAckWaiter = (id: number): void => {
      ackWaiters.get(id)?.();
      ackWaiters.delete(id);
    };
    const run = async (id: number, request: ExportWorkerRequest) => {
      if (aborted.delete(id)) return;
      try {
        if (request.mode === 'markdown') {
          const db = openReadOnlyDb(request.dbPath);
          try {
            const markdown = exportWorkspaceMarkdown(db, request.options as MarkdownExportOptions);
            if (!aborted.has(id)) {
              const bytes = Uint8Array.from(Buffer.from(markdown, 'utf8'));
              port.postMessage({ type: 'chunk', id, bytes }, [bytes.buffer]);
            }
          } finally {
            db.close();
          }
        } else {
          for await (const chunk of exportWorkspace(request.dbPath, request.options as WorkspaceExportWorkerOptions)) {
            if (aborted.has(id)) break;
            const bytes = Uint8Array.from(chunk);
            port.postMessage({ type: 'chunk', id, bytes }, [bytes.buffer]);
            await waitForAck(id);
          }
        }
        if (!aborted.delete(id)) port.postMessage({ type: 'done', id });
      } catch (error) {
        if (!aborted.delete(id)) {
          port.postMessage({
            type: 'error',
            id,
            message: error instanceof Error ? error.message : String(error),
            code: error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
              ? (error as { code: string }).code
              : undefined,
          });
        }
      } finally {
        releaseAckWaiter(id);
      }
    };
    port.on('message', (message: { type?: string; id?: number; mode?: 'json' | 'markdown'; dbPath?: string; options?: unknown }) => {
      if (typeof message.id !== 'number') return;
      if (message.type === 'abort') {
        aborted.add(message.id);
        releaseAckWaiter(message.id);
        return;
      }
      if (message.type === 'ack') {
        releaseAckWaiter(message.id);
        return;
      }
      if (message.type !== 'start' || (message.mode !== 'json' && message.mode !== 'markdown') || typeof message.dbPath !== 'string') return;
      const request: ExportWorkerRequest = {
        mode: message.mode,
        dbPath: message.dbPath,
        options: (message.options ?? {}) as ExportWorkerRequest['options'],
      };
      queue = queue.then(() => run(message.id!, request), () => run(message.id!, request));
    });
    port.postMessage({ type: 'ready' });
  } else {
    const request = workerData as ExportWorkerRequest;
    const runOnce = async () => {
      try {
        if (request.mode === 'markdown') {
          const db = openReadOnlyDb(request.dbPath);
          try {
            const markdown = exportWorkspaceMarkdown(db, request.options as MarkdownExportOptions);
            const bytes = Uint8Array.from(Buffer.from(markdown, 'utf8'));
            port.postMessage({ type: 'chunk', id: 0, bytes }, [bytes.buffer]);
          } finally { db.close(); }
        } else {
          for await (const chunk of exportWorkspace(request.dbPath, request.options as WorkspaceExportWorkerOptions)) {
            const bytes = Uint8Array.from(chunk);
            port.postMessage({ type: 'chunk', id: 0, bytes }, [bytes.buffer]);
          }
        }
        port.postMessage({ type: 'done', id: 0 });
      } catch (error) {
        port.postMessage({ type: 'error', id: 0, message: error instanceof Error ? error.message : String(error) });
      } finally { port.close(); }
    };
    void runOnce();
  }
}
