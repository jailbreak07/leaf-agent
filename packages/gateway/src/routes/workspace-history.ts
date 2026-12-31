import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { stageWorkspaceBackup } from '../../../kernel/src/store/workspace-backup.ts';
import { purgeStoreSyncHistoryCache, resetWorkspaceSync } from './sync-and-sse.ts';
import { getSyncEpoch } from './sync-vnext-compat.ts';
import { clearDeliverablePageState } from './deliverables-page.ts';
import { clearResponseCache } from './response-cache.ts';
import {
  exportWorkspaceInWorker,
  exportWorkspaceMarkdownInWorker,
  queryLiveDbEpoch,
  queryLiveHistoryCounts,
} from '../../../store/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import { admitAuth, assertOriginCsrfHeaders, getTurnControl, readJsonBody, type RouteRequest } from './context.ts';

const backupInProgress = new WeakSet<RouteRequest['ctx']['store']>();
const lateEpochWatchers = new WeakMap<RouteRequest['ctx']['store'], ReturnType<typeof setTimeout>>();

const DEFAULT_EXPORT_STREAM_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_IMPORT_STREAM_IDLE_TIMEOUT_MS = 30_000;
const LATE_EPOCH_WATCH_MAX_MS = 15 * 60_000;

class ImportStreamTimeoutError extends Error {
  readonly code = 'IMPORT_STREAM_TIMEOUT';
  constructor(idleTimeoutMs: number) {
    super(`Workspace import stream idle after ${idleTimeoutMs}ms`);
    this.name = 'ImportStreamTimeoutError';
  }
}

function resolveExportStreamIdleTimeoutMs(env?: NodeJS.ProcessEnv): number {
  const raw = env?.LEAF_EXPORT_STREAM_IDLE_TIMEOUT_MS ?? process.env.LEAF_EXPORT_STREAM_IDLE_TIMEOUT_MS;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_EXPORT_STREAM_IDLE_TIMEOUT_MS;
}

function resolveImportStreamIdleTimeoutMs(env?: NodeJS.ProcessEnv): number {
  const raw =
    env?.LEAF_IMPORT_STREAM_IDLE_TIMEOUT_MS ??
    process.env.LEAF_IMPORT_STREAM_IDLE_TIMEOUT_MS ??
    env?.LEAF_EXPORT_STREAM_IDLE_TIMEOUT_MS ??
    process.env.LEAF_EXPORT_STREAM_IDLE_TIMEOUT_MS;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return DEFAULT_IMPORT_STREAM_IDLE_TIMEOUT_MS;
}

function createIdleBoundedRequestIterable(
  req: IncomingMessage,
  idleTimeoutMs: number,
): AsyncIterable<Uint8Array> {
  const effectiveIdleTimeoutMs =
    Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
      ? Math.floor(idleTimeoutMs)
      : DEFAULT_IMPORT_STREAM_IDLE_TIMEOUT_MS;
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      const queue: Buffer[] = [];
      let ended = req.readableEnded;
      let failure: Error | null =
        req.errored ??
        (req.destroyed || req.aborted || req.readableAborted
          ? Object.assign(new Error('Client aborted workspace import stream'), { code: 'CLIENT_ABORTED' })
          : null);
      let waiter: {
        resolve: (result: IteratorResult<Uint8Array>) => void;
        reject: (err: Error) => void;
      } | null = null;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      let cleaned = false;

      const clearIdleTimer = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearIdleTimer();
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
        req.off('aborted', onAborted);
        req.off('close', onClose);
      };

      const fail = (err: Error) => {
        if (failure || ended) return;
        failure = err;
        queue.length = 0;
        cleanup();
        req.pause();
        if (waiter) {
          const w = waiter;
          waiter = null;
          w.reject(err);
        }
      };

      const armIdleTimer = () => {
        if (cleaned || ended || failure) return;
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          fail(new ImportStreamTimeoutError(effectiveIdleTimeoutMs));
        }, effectiveIdleTimeoutMs);
        idleTimer.unref?.();
      };

      const onData = (rawChunk: Buffer | string) => {
        if (cleaned || failure || ended) return;
        clearIdleTimer();
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (waiter) {
          const w = waiter;
          waiter = null;
          w.resolve({ value: chunk, done: false });
          return;
        }
        queue.push(chunk);
        if (queue.length >= 2) req.pause();
      };

      const onEnd = () => {
        ended = true;
        cleanup();
        if (waiter) {
          const w = waiter;
          waiter = null;
          w.resolve({ value: undefined, done: true });
        }
      };

      const onError = (err: Error) => fail(err);
      const onAborted = () =>
        fail(Object.assign(new Error('Client aborted workspace import stream'), { code: 'CLIENT_ABORTED' }));
      const onClose = () => {
        if (!ended && !req.complete) {
          fail(Object.assign(new Error('Client closed workspace import stream'), { code: 'CLIENT_ABORTED' }));
        }
      };

      if (!ended && !failure) {
        req.on('data', onData);
        req.on('end', onEnd);
        req.on('error', onError);
        req.on('aborted', onAborted);
        req.on('close', onClose);
      } else {
        cleaned = true;
      }

      return {
        next(): Promise<IteratorResult<Uint8Array>> {
          if (queue.length > 0) {
            const value = queue.shift()!;
            if (queue.length === 0 && !ended && !failure) req.resume();
            return Promise.resolve({ value, done: false });
          }
          if (failure) {
            return Promise.reject(failure);
          }
          if (ended) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
            waiter = { resolve, reject };
            req.resume();
            armIdleTimer();
          });
        },
        return(): Promise<IteratorResult<Uint8Array>> {
          ended = true;
          queue.length = 0;
          cleanup();
          req.pause();
          if (waiter) {
            const w = waiter;
            waiter = null;
            w.resolve({ value: undefined, done: true });
          }
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
}

function isAmbiguousHistoryRpcError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (
    typeof code === 'string' &&
    /^(?:ETIMEDOUT|ECONNRESET|EPIPE|ECONNABORTED|ERR_STREAM_PREMATURE_CLOSE)$/i.test(code)
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /timed out|socket closed|disconnected|socket hang up|connection closed|broken pipe|ECONNRESET|EPIPE/i.test(
    msg,
  );
}

function readLiveDbEpoch(store: RouteRequest['ctx']['store']): string | null {
  return queryLiveDbEpoch(store.db);
}

function resolveWorkspaceLedgerDir(ctx: RouteRequest['ctx']): string | null {
  const raw = ctx.config.stateDbPath?.trim();
  if (!raw || raw === ':memory:') return null;
  try {
    const dbPath = raw.startsWith('file:')
      ? fileURLToPath(raw.split('?', 1)[0]!)
      : path.resolve(raw);
    return path.join(path.dirname(dbPath), 'unconfirmed-spend-ledger');
  } catch {
    return null;
  }
}

/**
 * Reset/restore rotates the SQLite epoch but intentionally leaves process-level
 * runner sidecars untouched. Remove only records that belong to the discarded
 * generation. Current-epoch files are preserved for a runner that writes during
 * the epoch transition, and a later replay-side epoch fence handles any race.
 */
function clearStaleUnconfirmedSpendLedger(
  ctx: RouteRequest['ctx'],
  dbEpoch: string,
  resetStartedAt: number,
): void {
  const ledgerDir = resolveWorkspaceLedgerDir(ctx);
  if (!ledgerDir || !dbEpoch) return;
  const clearDir = (dirPath: string, quarantine: boolean): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.json') && !entry.name.startsWith('.tmp.')) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.name.startsWith('.tmp.')) {
        let staleTmp = false;
        try {
          const stat = fs.statSync(fullPath);
          staleTmp = stat.mtimeMs < resetStartedAt;
        } catch {
          continue;
        }
        // A concurrent writer may have started a new-epoch atomic write after
        // reset began. Keep that temporary file unless it already contains an
        // explicitly stale epoch marker.
        if (!staleTmp) {
          try {
            const parsedTmp = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as unknown;
            const tmpRecord = quarantine && parsedTmp && typeof parsedTmp === 'object' && !Array.isArray(parsedTmp)
              ? (parsedTmp as { entry?: unknown }).entry
              : parsedTmp;
            const tmpEpoch =
              tmpRecord && typeof tmpRecord === 'object' && !Array.isArray(tmpRecord) &&
              typeof (tmpRecord as { dbEpoch?: unknown }).dbEpoch === 'string'
                ? (tmpRecord as { dbEpoch: string }).dbEpoch.trim()
                : '';
            staleTmp = Boolean(tmpEpoch && tmpEpoch !== dbEpoch);
          } catch {
            // An incomplete new write remains protected by its mtime.
          }
        }
        if (staleTmp) {
          try { fs.unlinkSync(fullPath); } catch { /* best effort during reset */ }
        }
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as unknown;
      } catch {
        parsed = null;
      }
      const record = quarantine && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { entry?: unknown }).entry
        : parsed;
      const recordEpoch =
        record && typeof record === 'object' && !Array.isArray(record) && typeof (record as { dbEpoch?: unknown }).dbEpoch === 'string'
          ? (record as { dbEpoch: string }).dbEpoch.trim()
          : '';
      if (recordEpoch === dbEpoch) continue;
      try { fs.unlinkSync(fullPath); } catch { /* best effort during reset */ }
    }
  };
  clearDir(ledgerDir, false);
  clearDir(path.join(ledgerDir, 'quarantine'), true);
}

function readLiveHistoryCounts(store: RouteRequest['ctx']['store']): { issues: number; messages: number } {
  return queryLiveHistoryCounts(store.db);
}

function reconcileGatewayWorkspaceEpoch(ctx: RouteRequest['ctx']): string {
  const existing = lateEpochWatchers.get(ctx.store);
  if (existing) {
    clearTimeout(existing);
    lateEpochWatchers.delete(ctx.store);
  }
  const resetStartedAt = Date.now();
  const dbEpoch = resetWorkspaceSync(ctx.store);
  clearStaleUnconfirmedSpendLedger(ctx, dbEpoch, resetStartedAt);
  ctx.outbound?.onWorkspaceEpochChange(dbEpoch);
  ctx.adapters?.onWorkspaceEpochChange?.(dbEpoch);
  // Keep the legacy context slot working for embedders that have not adopted
  // nodeTurnRuntime yet.
  getTurnControl(ctx)?.onWorkspaceEpochChange?.(dbEpoch);
  if (typeof ctx.config?.settingsPath === 'string' && ctx.config.settingsPath) {
    clearDeliverablePageState(ctx.config.settingsPath);
  }
  return dbEpoch;
}

function armLateEpochReconcileWatcher(ctx: RouteRequest['ctx'], baselineEpoch: string | null): void {
  const prev = lateEpochWatchers.get(ctx.store);
  if (prev) {
    clearTimeout(prev);
    lateEpochWatchers.delete(ctx.store);
  }
  const startedAt = Date.now();
  let polls = 0;
  const poll = () => {
    lateEpochWatchers.delete(ctx.store);
    const liveEpoch = readLiveDbEpoch(ctx.store);
    if (!liveEpoch) return; // Store closed or uninitialized
    if (liveEpoch !== baselineEpoch) {
      reconcileGatewayWorkspaceEpoch(ctx);
      return;
    }
    if (Date.now() - startedAt >= LATE_EPOCH_WATCH_MAX_MS) return;
    polls += 1;
    const delayMs = polls <= 100 ? 50 : 500;
    const timer = setTimeout(poll, delayMs);
    timer.unref?.();
    lateEpochWatchers.set(ctx.store, timer);
  };
  const initialTimer = setTimeout(poll, 25);
  initialTimer.unref?.();
  lateEpochWatchers.set(ctx.store, initialTimer);
}

export async function handleWorkspaceHistory({ ctx, req, res, pathname, method, url }: RouteRequest) {
  if (method === 'HEAD' && pathname === '/api/workspace/export' && url.searchParams.get('format') === 'markdown') {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    res.writeHead(200, {
      'Content-Disposition': 'attachment; filename="leaf-conversation.md"',
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end();
    return true;
  }
  if (method === 'GET' && pathname === '/api/workspace/export' && url.searchParams.get('format') === 'markdown') {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.once('close', onClose);
    try {
      const issueId = url.searchParams.get('issue')?.trim() || undefined;
      const markdown = await exportWorkspaceMarkdownInWorker(ctx.config.stateDbPath, { issueId }, ac.signal);
      res.writeHead(200, {
        'Content-Disposition': 'attachment; filename="leaf-conversation.md"',
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(markdown),
      });
      res.end(markdown);
    } catch (err) {
      if (ac.signal.aborted && res.destroyed) return true;
      sendError(res, 404, 'EXPORT_NOT_FOUND', err instanceof Error ? err.message : 'Conversation export failed');
    } finally {
      res.off('close', onClose);
    }
    return true;
  }
  if (method === 'HEAD' && pathname === '/api/workspace/export') {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    if (backupInProgress.has(ctx.store)) {
      sendError(res, 429, 'EXPORT_BUSY', 'A workspace export is already running');
      return true;
    }
    res.writeHead(200, {
      'Content-Disposition': 'attachment; filename="leaf-workspace.json"',
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end();
    return true;
  }
  if (method === 'GET' && pathname === '/api/workspace/export') {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    if (backupInProgress.has(ctx.store)) {
      sendError(res, 429, 'EXPORT_BUSY', 'A workspace export is already running');
      return true;
    }
    backupInProgress.add(ctx.store);
    const idleTimeoutMs = resolveExportStreamIdleTimeoutMs(ctx.env);
    const ac = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetIdleTimer = () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        const timeoutErr = Object.assign(new Error(`Workspace export stream idle after ${idleTimeoutMs}ms`), {
          code: 'EXPORT_STREAM_TIMEOUT',
        });
        ac.abort(timeoutErr);
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };
    const onDrain = () => resetIdleTimer();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on('drain', onDrain);
    res.once('close', onClose);
    resetIdleTimer();
    try {
      res.setHeader('Content-Disposition', 'attachment; filename="leaf-workspace.json"');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      const includeAttachments = url.searchParams.get('attachments') === 'true';
      const rawExport = exportWorkspaceInWorker(ctx.config.stateDbPath, {
        env: ctx.env,
        includeAttachments,
        historicalWorkFileRoots: includeAttachments ? ctx.config.historicalWorkFileRoots : undefined,
        uploadsDir: ctx.config.uploadsDir,
        attachmentsDir: ctx.config.attachmentsDir,
        tracesDir: ctx.config.tracesDir,
      }, ac.signal);
      async function* watchedExport() {
        for await (const chunk of rawExport) {
          resetIdleTimer();
          yield chunk;
        }
      }
      await pipeline(watchedExport(), res, { signal: ac.signal });
    } catch (err) {
      if (ac.signal.aborted) {
        if (!res.headersSent && !res.destroyed) {
          sendError(res, 504, 'EXPORT_TIMEOUT', 'Workspace export stream timed out');
        } else if (!res.destroyed) {
          res.destroy();
        }
        return true;
      }
      throw err;
    } finally {
      res.off('drain', onDrain);
      res.off('close', onClose);
      if (idleTimer !== null) clearTimeout(idleTimer);
      backupInProgress.delete(ctx.store);
    }
    return true;
  }
  if (method === 'POST' && pathname === '/api/workspace/import') {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
    if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected a workspace JSON file');
      return true;
    }
    if (!ctx.bridge.restoreHistory) {
      sendError(res, 503, 'UNAVAILABLE', 'Workspace restore unavailable');
      return true;
    }
    if (backupInProgress.has(ctx.store)) {
      sendError(res, 429, 'EXPORT_BUSY', 'A workspace backup is already running');
      return true;
    }
    backupInProgress.add(ctx.store);
    const epochBefore = readLiveDbEpoch(ctx.store);
    let stagedFiles = 0;
    let stagedIncomplete = false;
    try {
      const importIdleTimeoutMs = resolveImportStreamIdleTimeoutMs(ctx.env);
      const { result, files, incomplete } = await stageWorkspaceBackup(
        ctx.config.stateDbPath,
        createIdleBoundedRequestIterable(req, importIdleTimeoutMs),
        (target, meta) => {
          stagedFiles = meta.files;
          stagedIncomplete = meta.incomplete;
          return ctx.bridge.restoreHistory!({
            ...target,
            uploadsDir: ctx.config.uploadsDir,
            attachmentsDir: ctx.config.attachmentsDir,
          });
        },
      );
      const dbEpoch = reconcileGatewayWorkspaceEpoch(ctx);
      sendJson(res, 200, { ok: true, ...result, dbEpoch, files, incomplete });
    } catch (err) {
      if (err instanceof ImportStreamTimeoutError) {
        if (!res.writableEnded && !res.destroyed && !res.headersSent) {
          res.setHeader('Connection', 'close');
          sendError(res, 408, 'REQUEST_TIMEOUT', err.message);
        } else if (!res.destroyed) {
          res.destroy();
        }
        return true;
      }
      const epochAfter = readLiveDbEpoch(ctx.store);
      if (isAmbiguousHistoryRpcError(err) && epochAfter && epochAfter !== epochBefore) {
        const dbEpoch = reconcileGatewayWorkspaceEpoch(ctx);
        const counts = readLiveHistoryCounts(ctx.store);
        sendJson(res, 200, {
          ok: true,
          ...counts,
          dbEpoch,
          files: stagedFiles,
          incomplete: stagedIncomplete,
        });
      } else {
        if (isAmbiguousHistoryRpcError(err)) {
          armLateEpochReconcileWatcher(ctx, epochBefore);
        }
        if (err instanceof Error && err.message.includes('RESTORE_CONFLICT')) {
          sendError(res, 409, 'RESTORE_CONFLICT', 'History or files already exist');
        } else {
          sendError(res, 400, 'RESTORE_FAILED', 'Invalid backup or unable to restore files');
        }
      }
    } finally { backupInProgress.delete(ctx.store); }
    return true;
  }
  if (method === 'POST' && pathname === '/api/workspace/reset') {
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
    const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 4096));
    if (
      url.searchParams.getAll('confirm').length !== 1 ||
      url.searchParams.get('confirm') !== 'true' ||
      body?.confirm !== true
    ) {
      sendError(res, 400, 'CONFIRM_REQUIRED', 'Workspace reset requires confirm=true');
      return true;
    }
    if (!ctx.bridge.resetHistory) {
      sendError(res, 503, 'UNAVAILABLE', 'Workspace reset unavailable');
      return true;
    }
    if (backupInProgress.has(ctx.store)) {
      sendError(res, 429, 'EXPORT_BUSY', 'A workspace backup is already running');
      return true;
    }
    backupInProgress.add(ctx.store);
    const epochBefore = readLiveDbEpoch(ctx.store);
    try {
      const result = await ctx.bridge.resetHistory({
        workspace: ctx.config.stateDbPath,
        confirm: true,
        uploadsDir: ctx.config.uploadsDir,
        attachmentsDir: ctx.config.attachmentsDir,
        tracesDir: ctx.config.tracesDir,
      });
      const dbEpoch = reconcileGatewayWorkspaceEpoch(ctx);
      sendJson(res, 200, { ok: true, ...result, dbEpoch });
    } catch (err) {
      const epochAfter = readLiveDbEpoch(ctx.store);
      if (isAmbiguousHistoryRpcError(err) && epochAfter && epochAfter !== epochBefore) {
        const dbEpoch = reconcileGatewayWorkspaceEpoch(ctx);
        sendJson(res, 200, { ok: true, issues: 0, messages: 0, dbEpoch });
      } else {
        if (isAmbiguousHistoryRpcError(err)) {
          armLateEpochReconcileWatcher(ctx, epochBefore);
        }
        const code = (err as { code?: string })?.code;
        const msg = err instanceof Error ? err.message : '';
        if (code === 'RESET_BUSY' || msg.includes('RESET_BUSY')) {
          sendError(res, 409, 'RESET_BUSY', 'Cannot reset workspace while tasks are running');
        } else {
          sendError(res, 500, 'RESET_FAILED', 'Unable to reset workspace');
        }
      }
    } finally { backupInProgress.delete(ctx.store); }
    return true;
  }
  if (method !== 'DELETE') return false;
  const match = /^\/api\/(issues|inbox|messages)\/([^/]+)$/.exec(pathname);
  if (!match) return false;
  if (!admitAuth(ctx, req, res, 'owner')) return true;
  assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
  const kind = match[1] === 'issues' ? 'issue' : match[1] === 'messages' ? 'message' : 'inbox';
  const epochs = [...url.searchParams.getAll('dbEpoch'), ...url.searchParams.getAll('db_epoch')];
  const [dbEpoch] = epochs;
  let key: string;
  try {
    key = decodeURIComponent(match[2]!);
  } catch {
    key = '';
  }
  if (!key || /[\x00-\x1f/]/.test(key) ||
      (kind === 'inbox' && (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key))))) {
    sendError(res, 400, 'INVALID_ARGUMENT', 'Invalid history identifier');
  } else if (url.searchParams.getAll('confirm').length !== 1 || url.searchParams.get('confirm') !== 'true') {
    sendError(res, 400, 'CONFIRM_REQUIRED', 'Permanent deletion requires confirm=true');
  } else if (epochs.length > 1 || (dbEpoch !== undefined && !dbEpoch.trim())) {
    sendError(res, 400, 'INVALID_ARGUMENT', 'Expected a single non-empty dbEpoch');
  } else if (dbEpoch === undefined && (req.headers.origin || req.headers['sec-fetch-site'] || req.headers.cookie)) {
    // A tab loaded before the upgrade has no way to identify its original workspace.
    sendError(res, 409, 'DB_EPOCH_REQUIRED', 'Reload the page before deleting history.');
  } else if (!ctx.bridge.deleteHistory) {
    sendError(res, 503, 'UNAVAILABLE', 'History deletion unavailable');
  } else if (!await ctx.bridge.deleteHistory({
    kind, key, confirm: true, workspace: ctx.config.stateDbPath,
    // Bind legacy non-browser requests at ingress in case a reset wins the write queue.
    dbEpoch: dbEpoch ?? getSyncEpoch(ctx.store).dbEpoch,
  })) {
    sendError(res, 404, 'NOT_FOUND', 'History record not found in this workspace');
  } else {
    clearResponseCache(ctx.store);
    purgeStoreSyncHistoryCache(ctx.store);
    sendJson(res, 200, { ok: true });
  }
  return true;
}
