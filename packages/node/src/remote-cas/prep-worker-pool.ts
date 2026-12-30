import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { isWindowsPathLike, resolveLeafRuntimeRoot, stripWindowsLongPathPrefix } from '../../../platform/src/index.ts';
import type { WorkspaceStore } from './package.ts';
import {
  prepareSnapshot, type PrepCommand, type PrepReply, type PrepRequest, type PrepResult, type PrepStoreOptions,
} from './prepare.ts';

const IDLE_MS = 30_000;
const ABORT_GRACE_MS = 2_000;

const WORKER_ENV_KEYS = [
  'PATH', 'PATHEXT', 'COMSPEC', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'SystemRoot', 'WINDIR',
  'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CONFIG_HOME',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM',
  'LANG', 'LC_ALL',
] as const;

function readWorkerEnvValue(
  source: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (Object.hasOwn(source, key) && source[key] !== undefined) return source[key];
  if (platform !== 'win32') return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(source)) {
    if (k.toLowerCase() === lower && source[k] !== undefined) return source[k];
  }
  return undefined;
}

export function buildPrepWorkerEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of WORKER_ENV_KEYS) {
    const val = readWorkerEnvValue(source, key, platform);
    if (val !== undefined) env[key] = val;
  }
  return env;
}

function toPrepWorkerFileUrl(filePath: string, platform: NodeJS.Platform): URL {
  if (platform === 'win32' && process.platform !== 'win32' && isWindowsPathLike(filePath)) {
    const cleaned = stripWindowsLongPathPrefix(filePath);
    const slash = cleaned.replace(/\\/g, '/');
    if (slash.startsWith('//')) {
      const parts = slash.slice(2).split('/');
      const host = parts.shift() ?? '';
      return new URL(`file://${host}/${parts.map((seg) => encodeURIComponent(seg)).join('/')}`);
    }
    const encoded = slash
      .split('/')
      .map((seg, idx) => (idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join('/');
    return new URL(`file:///${encoded}`);
  }
  return pathToFileURL(filePath);
}

export function resolvePrepWorkerUrl(
  metaUrl: string = import.meta.url,
  opts: { runtimeRoot?: string; platform?: NodeJS.Platform } = {},
): URL {
  const platform = opts.platform ?? process.platform;
  const parsed = new URL(metaUrl);
  if (parsed.pathname.toLowerCase().endsWith('.ts')) return new URL('./prep-worker.ts', parsed);
  // esbuild can place this module in a shared chunk under cli/dist/_chunks.
  const root = opts.runtimeRoot ?? resolveLeafRuntimeRoot(metaUrl, '../../../..');
  const useWin32 = platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(root));
  const workerPath = useWin32
    ? path.win32.join(root, 'packages', 'node', 'dist', 'remote-cas', 'prep-worker.js')
    : path.join(root, 'packages', 'node', 'dist', 'remote-cas', 'prep-worker.js');
  return toPrepWorkerFileUrl(workerPath, platform);
}

interface Job {
  id: number;
  request: PrepRequest;
  resolve: (value: PrepResult) => void;
  reject: (error: Error) => void;
  signal: AbortSignal;
  abort: () => void;
}

interface Slot {
  worker: Worker;
  job?: Job;
  timer?: NodeJS.Timeout;
  retiring?: boolean;
  exited: Promise<void>;
}

/** One pool per dispatcher. A slot is occupied until the worker replies or
 * exits, even when the caller has already stopped waiting for its result. */
export class PrepWorkerPool {
  private readonly store: WorkspaceStore;
  private readonly options: PrepStoreOptions | null;
  private readonly limit: number;
  private readonly slots = new Set<Slot>();
  private readonly queue: Job[] = [];
  private nextId = 0;
  private closed = false;

  constructor(store: WorkspaceStore, concurrency: number) {
    this.store = store;
    this.options = store.cas.workspaceWorkerOptions?.() ?? null;
    this.limit = Math.max(1, Math.min(16, Math.floor(concurrency) || 1));
  }

  async run(request: PrepRequest, signal: AbortSignal): Promise<PrepResult> {
    signal.throwIfAborted();
    if (this.closed) throw new Error('remote_cas_prep_closed');
    if (!this.options) return prepareSnapshot(this.store, request, signal);
    if (this.queue.length >= this.limit) throw new Error('remote_cas_prep_queue_full');
    return new Promise<PrepResult>((resolve, reject) => {
      const job: Job = {
        id: ++this.nextId, request, resolve, reject, signal,
        abort: () => this.cancel(job),
      };
      signal.addEventListener('abort', job.abort, { once: true });
      this.queue.push(job);
      this.pump();
    });
  }

  private cancel(job: Job): void {
    job.signal.removeEventListener('abort', job.abort);
    job.reject(new Error('remote_cas_prep_cancelled'));
    const index = this.queue.indexOf(job);
    if (index !== -1) {
      this.queue.splice(index, 1);
      return;
    }
    for (const slot of this.slots) {
      if (slot.job !== job || slot.retiring || slot.timer) continue;
      // Give Git subprocesses and CAS temporary files a chance to unwind.
      slot.timer = setTimeout(() => this.retire(slot), ABORT_GRACE_MS);
      slot.worker.postMessage({ id: job.id, cancel: true } satisfies PrepCommand);
    }
  }

  private retire(slot: Slot): void {
    if (slot.retiring) return;
    slot.retiring = true;
    clearTimeout(slot.timer);
    void slot.worker.terminate();
  }

  private spawn(): Slot {
    const url = resolvePrepWorkerUrl();
    const worker = new Worker(url, {
      name: 'leaf-cas-prep',
      env: buildPrepWorkerEnv(),
      execArgv: url.pathname.toLowerCase().endsWith('.ts') ? ['--conditions=@leaf/source'] : [],
      workerData: this.options,
    });
    const slot: Slot = { worker, exited: new Promise<void>(resolve => worker.once('exit', () => resolve())) };
    this.slots.add(slot);
    let failure: Error | undefined;
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => {
      this.slots.delete(slot);
      clearTimeout(slot.timer);
      const job = slot.job;
      if (job) {
        job.signal.removeEventListener('abort', job.abort);
        job.reject(failure ?? new Error(`remote_cas_prep_worker_exit:${code}`));
      }
      this.pump();
    });
    worker.on('message', (reply: PrepReply) => {
      const job = slot.job;
      if (!job || job.id !== reply.id || slot.retiring) return;
      job.signal.removeEventListener('abort', job.abort);
      slot.job = undefined;
      clearTimeout(slot.timer);
      if (!job.signal.aborted && !this.closed) {
        if ('error' in reply) job.reject(new Error(reply.error));
        else job.resolve(reply.result);
      }
      if (this.closed) return this.retire(slot);
      worker.unref();
      slot.timer = setTimeout(() => this.retire(slot), IDLE_MS).unref();
      this.pump();
    });
    return slot;
  }

  private pump(): void {
    while (!this.closed && this.queue.length) {
      let slot = [...this.slots].find(s => !s.job && !s.retiring);
      if (!slot && this.slots.size >= this.limit) return;
      const job = this.queue.shift()!;
      try {
        slot ??= this.spawn();
        clearTimeout(slot.timer);
        slot.timer = undefined;
        slot.job = job;
        slot.worker.ref();
        slot.worker.postMessage({
          id: job.id, request: job.request, excluded: this.store.excluded,
        } satisfies PrepCommand);
      } catch (error) {
        job.signal.removeEventListener('abort', job.abort);
        job.reject(error instanceof Error ? error : new Error(String(error)));
        if (slot) this.retire(slot);
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const job of [...this.queue]) this.cancel(job);
    for (const slot of this.slots) {
      if (slot.job) this.cancel(slot.job);
      else this.retire(slot);
    }
    await Promise.all([...this.slots].map(slot => slot.exited));
  }
}
