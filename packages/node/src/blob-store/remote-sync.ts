// Remote CAS pull, retry/timeout, streaming hydration, missing-digest probing, and upload orchestration.

import crypto from 'node:crypto';
import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_CAS_PUSH_CONCURRENCY,
  assertSha256,
  dedupeValidSha256s,
  getAbortReason,
  isRetryableCasPullError,
  normalizeNonNegativeInt,
  normalizePositiveInt,
  runConcurrentBatch,
  sleepWithAbort,
  throwIfAborted,
  type BlobCodec,
  type BlobMetadata,
  type GetBlobResult,
  type HydrateBlobResult,
  type PutBlobOptions,
  type PutBlobResult,
  type RemoteBlobSyncAdapter,
  type RemotePullManyOptions,
  type RemotePullOptions,
  type RemotePullResult,
  type RemotePullToFileOptions,
  type RemotePullToFileResult,
  type RemotePushOptions,
  type RemoteSyncManyOptions,
  type RemoteSyncOptions,
  type StatBlobResult,
} from './contract.ts';
import {
  OPEN_READ_FLAGS,
  assertNotSymlinkIfExistsAsync,
  checkSize,
  decodeBlobAsync,
} from './storage-io.ts';

export interface LocalCasRemoteSyncContext {
  readonly defaultCodec: BlobCodec;
  readonly maxDecompressBytes: number;
  readonly remoteSync?: RemoteBlobSyncAdapter;
  readonly pullTimeoutMs?: number;
  readonly pullMaxRetriesExplicit?: number;
  readonly pullMaxRetries: number;
  readonly pullRetryBaseDelayMs: number;
  readonly pullRetryMaxDelayMs: number;
  readonly pullConcurrency: number;
  readonly inFlightTmpPaths: Set<string>;
  resolveBlobPath(sha256: string, codec?: BlobCodec): string;
  rememberVerified(file: string, stat: fs.BigIntStats): void;
  putLocalAsync(content: string | Buffer, opts?: PutBlobOptions): Promise<PutBlobResult>;
  getLocalAsync(sha256: string): Promise<GetBlobResult | null>;
  stat(sha256: string): Promise<StatBlobResult | null>;
  get(sha256: string, opts?: RemotePullOptions): Promise<GetBlobResult | null>;
  hydrate(sha256: string, opts?: RemotePullOptions): Promise<HydrateBlobResult | null>;
  probeMissingRemote(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<string[]>;
  syncToRemote(sha256: string, contentType?: string, opts?: RemoteSyncOptions): Promise<boolean>;
}

function withDefaultPullOpts<T extends RemotePullOptions>(ctx: LocalCasRemoteSyncContext, opts?: T): T {
  return {
    ...(opts ?? ({} as T)),
    ...(opts?.timeoutMs === undefined && ctx.pullTimeoutMs !== undefined ? { timeoutMs: ctx.pullTimeoutMs } : {}),
    ...(opts?.maxRetries === undefined && ctx.pullMaxRetriesExplicit !== undefined ? { maxRetries: ctx.pullMaxRetriesExplicit } : {}),
  };
}

async function runRemotePullWithRetry<T>(
  ctx: LocalCasRemoteSyncContext,
  opts: RemotePullOptions | undefined,
  execAttempt: (attemptOpts: RemotePullOptions | undefined) => Promise<T>,
  onAttemptError?: () => Promise<void>,
): Promise<T> {
  const maxRetries = normalizeNonNegativeInt(opts?.maxRetries, ctx.pullMaxRetries);
  const timeoutMs = opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
    ? Math.max(10, Math.trunc(opts.timeoutMs))
    : ctx.pullTimeoutMs;
  const callerSignal = opts?.signal;
  for (let attempt = 0; ; attempt++) {
    throwIfAborted(callerSignal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onCallerAbort: (() => void) | undefined;
    let timedOut = false;
    try {
      if (timeoutMs === undefined) return await execAttempt(opts);
      const attemptController = new AbortController();
      onCallerAbort = () => attemptController.abort(getAbortReason(callerSignal));
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      return await new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const timeoutErr = new Error(`Remote CAS pull timed out after ${timeoutMs}ms`);
          attemptController.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
        timer.unref?.();
        execAttempt({ ...opts, timeoutMs, signal: attemptController.signal }).then(resolve, reject);
      });
    } catch (err) {
      if (onAttemptError) await onAttemptError();
      if (attempt >= maxRetries || (!timedOut && !isRetryableCasPullError(err, callerSignal))) {
        throw err;
      }
      const delayMs = Math.min(ctx.pullRetryMaxDelayMs, ctx.pullRetryBaseDelayMs * 2 ** attempt);
      await sleepWithAbort(delayMs, callerSignal);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onCallerAbort) callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }
}

function pullRemoteBlob(
  ctx: LocalCasRemoteSyncContext,
  remoteSync: RemoteBlobSyncAdapter,
  sha256: string,
  opts?: RemotePullOptions,
): Promise<RemotePullResult | null> {
  return remoteSync.handlesPullRetry
    ? remoteSync.pull(sha256, withDefaultPullOpts(ctx, opts))
    : runRemotePullWithRetry(ctx, opts, (attemptOpts) => remoteSync.pull(sha256, attemptOpts));
}

async function persistRemoteBlobAsync(
  ctx: LocalCasRemoteSyncContext,
  sha256: string,
  remote: RemotePullResult,
): Promise<GetBlobResult & { storedBytes: number }> {
  const rawBuf = await decodeBlobAsync(remote.data, remote.codec ?? 'raw', sha256, ctx.maxDecompressBytes);
  const written = await ctx.putLocalAsync(rawBuf, { codec: ctx.defaultCodec });
  return {
    sha256,
    data: rawBuf,
    localPath: written.localPath,
    codec: written.codec,
    storedBytes: written.storedBytes,
    source: 'remote',
    ...(remote.contentType !== undefined ? { contentType: remote.contentType } : {}),
  };
}

export async function getBlobWithRemote(
  ctx: LocalCasRemoteSyncContext,
  sha256: string,
  opts?: RemotePullOptions,
): Promise<GetBlobResult | null> {
  const valid = assertSha256(sha256);
  const local = await ctx.getLocalAsync(valid);
  if (local !== null) return local;
  const remoteSync = ctx.remoteSync;
  if (!remoteSync) return null;
  throwIfAborted(opts?.signal);
  const remote = await pullRemoteBlob(ctx, remoteSync, valid, opts);
  if (!remote) return null;
  const { storedBytes: _storedBytes, ...result } = await persistRemoteBlobAsync(ctx, valid, remote);
  return result;
}

export async function getManyBlobsWithRemote(
  ctx: LocalCasRemoteSyncContext,
  sha256s: Iterable<string>,
  opts?: RemotePullManyOptions,
): Promise<Map<string, GetBlobResult | null>> {
  const unique = dedupeValidSha256s(sha256s);
  const results = new Map<string, GetBlobResult | null>();
  if (unique.length === 0) return results;
  throwIfAborted(opts?.signal);

  const missing: string[] = [];
  for (const sha of unique) {
    const local = await ctx.getLocalAsync(sha);
    if (local !== null) results.set(sha, local);
    else missing.push(sha);
  }
  if (missing.length === 0) return results;

  const remoteSync = ctx.remoteSync;
  if (!remoteSync) {
    for (const sha of missing) results.set(sha, null);
    return results;
  }

  const concurrency = Math.min(missing.length, normalizePositiveInt(opts?.concurrency, ctx.pullConcurrency));
  if (typeof remoteSync.pullMany === 'function') {
    const pulled = await remoteSync.pullMany(missing, { ...withDefaultPullOpts(ctx, opts), concurrency });
    for (const sha of missing) {
      const remote = pulled.get(sha) ?? null;
      pulled.delete(sha);
      if (!remote) {
        results.set(sha, null);
      } else {
        const { storedBytes: _storedBytes, ...entry } = await persistRemoteBlobAsync(ctx, sha, remote);
        results.set(sha, entry);
      }
    }
    return results;
  }

  await runConcurrentBatch(missing, concurrency, opts?.signal, async (sha, signal) => {
    results.set(sha, await ctx.get(sha, { ...opts, signal }));
  });
  return results;
}

export async function hydrateBlob(
  ctx: LocalCasRemoteSyncContext,
  sha256: string,
  opts?: RemotePullOptions,
): Promise<HydrateBlobResult | null> {
  const valid = assertSha256(sha256);
  const localStat = await ctx.stat(valid);
  if (localStat !== null) {
    return { ...localStat, source: 'local' };
  }
  const remoteSync = ctx.remoteSync;
  if (!remoteSync) return null;
  throwIfAborted(opts?.signal);

  if (typeof remoteSync.pullToFile === 'function') {
    const codec: BlobCodec = ctx.defaultCodec;
    const blobPath = ctx.resolveBlobPath(valid, codec);
    const dir = path.dirname(blobPath);
    await fsp.mkdir(dir, { recursive: true });
    await assertNotSymlinkIfExistsAsync(dir);
    await assertNotSymlinkIfExistsAsync(blobPath);
    const tmpPath = `${blobPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    const pullOpts: RemotePullToFileOptions = {
      ...withDefaultPullOpts(ctx, opts),
      compress: codec === 'zstd',
      maxBytes: ctx.maxDecompressBytes,
    };
    let pulled: RemotePullToFileResult | null = null;
    let fh: fsp.FileHandle | null = null;
    let published = false;
    ctx.inFlightTmpPaths.add(tmpPath);
    try {
      pulled = remoteSync.handlesPullRetry
        ? await remoteSync.pullToFile(valid, tmpPath, pullOpts)
        : await runRemotePullWithRetry(
            ctx,
            pullOpts,
            (attemptOpts) => remoteSync.pullToFile!(valid, tmpPath, { ...pullOpts, ...attemptOpts }),
            () => fsp.unlink(tmpPath).catch(() => {}),
          );
      if (!pulled) return null;
      checkSize(pulled.bytes, ctx.maxDecompressBytes);

      fh = await fsp.open(tmpPath, OPEN_READ_FLAGS);
      const now = new Date();
      await fh.utimes(now, now).catch(() => {});
      if (process.platform !== 'win32') {
        await fh.chmod(0o600);
      }
      await assertNotSymlinkIfExistsAsync(dir);
      await assertNotSymlinkIfExistsAsync(blobPath);
      await fsp.rename(tmpPath, blobPath);
      published = true;
      const st = await fh.stat({ bigint: true });
      ctx.rememberVerified(blobPath, st);
      return {
        sha256: valid,
        localPath: blobPath,
        codec,
        storedBytes: Number(st.size),
        rawBytes: pulled.bytes,
        source: 'remote',
        ...(pulled.contentType !== undefined ? { contentType: pulled.contentType } : {}),
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (pulled && (code === 'EEXIST' || code === 'EPERM')) {
        const existing = await ctx.stat(valid);
        if (existing) {
          return {
            ...existing,
            rawBytes: pulled.bytes,
            source: 'remote',
            ...(pulled.contentType !== undefined ? { contentType: pulled.contentType } : {}),
          };
        }
      }
      throw err;
    } finally {
      if (fh !== null) await fh.close().catch(() => {});
      if (!published) await fsp.unlink(tmpPath).catch(() => {});
      ctx.inFlightTmpPaths.delete(tmpPath);
    }
  }

  const remote = await pullRemoteBlob(ctx, remoteSync, valid, opts);
  if (!remote) return null;
  const persisted = await persistRemoteBlobAsync(ctx, valid, remote);
  return {
    sha256: valid,
    localPath: persisted.localPath,
    codec: persisted.codec,
    storedBytes: persisted.storedBytes,
    rawBytes: persisted.data.byteLength,
    source: 'remote',
    ...(remote.contentType !== undefined ? { contentType: remote.contentType } : {}),
  };
}

export async function hydrateManyBlobs(
  ctx: LocalCasRemoteSyncContext,
  sha256s: Iterable<string>,
  opts?: RemotePullManyOptions,
): Promise<Map<string, HydrateBlobResult | null>> {
  const unique = dedupeValidSha256s(sha256s);
  const results = new Map<string, HydrateBlobResult | null>();
  if (unique.length === 0) return results;
  throwIfAborted(opts?.signal);

  const missing: string[] = [];
  for (const sha of unique) {
    const localStat = await ctx.stat(sha);
    if (localStat !== null) results.set(sha, { ...localStat, source: 'local' });
    else missing.push(sha);
  }
  if (missing.length === 0) return results;

  const remoteSync = ctx.remoteSync;
  if (!remoteSync) {
    for (const sha of missing) results.set(sha, null);
    return results;
  }

  const concurrency = Math.min(missing.length, normalizePositiveInt(opts?.concurrency, ctx.pullConcurrency));
  await runConcurrentBatch(missing, concurrency, opts?.signal, async (sha, signal) => {
    results.set(sha, await ctx.hydrate(sha, { ...opts, signal }));
  });
  return results;
}

export async function probeMissingRemoteBlobs(
  ctx: LocalCasRemoteSyncContext,
  sha256s: Iterable<string>,
  opts?: RemotePullManyOptions,
): Promise<string[]> {
  const unique = dedupeValidSha256s(sha256s);
  if (unique.length === 0) return [];
  throwIfAborted(opts?.signal);
  const remoteSync = ctx.remoteSync;
  if (!remoteSync) return unique;
  if (typeof remoteSync.probeMissing === 'function') {
    return await remoteSync.probeMissing(unique, opts);
  }
  if (typeof remoteSync.head !== 'function') {
    return unique;
  }
  const concurrency = Math.min(unique.length, normalizePositiveInt(opts?.concurrency, DEFAULT_CAS_PUSH_CONCURRENCY));
  const missingSet = new Set<string>();
  await runConcurrentBatch(unique, concurrency, opts?.signal, async (sha, signal) => {
    try {
      const exists = await remoteSync.head!(sha, {
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts?.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
        signal,
      });
      if (!exists) missingSet.add(sha);
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 405 || status === 501) {
        missingSet.add(sha);
        return;
      }
      throw err;
    }
  });
  return unique.filter((sha) => missingSet.has(sha));
}

export async function syncBlobToRemote(
  ctx: LocalCasRemoteSyncContext,
  sha256: string,
  contentType?: string,
  opts?: RemoteSyncOptions,
): Promise<boolean> {
  const valid = assertSha256(sha256);
  const remoteSync = ctx.remoteSync;
  if (!remoteSync) return false;
  throwIfAborted(opts?.signal);
  const localStat = await ctx.stat(valid);
  if (!localStat) throw new Error(`Cannot sync missing local blob ${valid}`);
  throwIfAborted(opts?.signal);
  if (!opts?.skipHead && typeof remoteSync.head === 'function') {
    try {
      const exists = await remoteSync.head(valid, {
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
      if (exists) return true;
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status !== 405 && status !== 501) throw err;
    }
  }
  throwIfAborted(opts?.signal);
  const local = await ctx.getLocalAsync(valid);
  if (!local) throw new Error(`Cannot sync missing local blob ${valid}`);
  throwIfAborted(opts?.signal);
  const meta: BlobMetadata = {
    sha256: valid,
    codec: 'raw',
    rawBytes: local.data.byteLength,
    storedBytes: local.data.byteLength,
    createdAt: Date.now(),
    ...(contentType !== undefined ? { contentType } : {}),
  };
  const pushOpts: RemotePushOptions | undefined =
    opts?.signal !== undefined || opts?.timeoutMs !== undefined
      ? {
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        }
      : undefined;
  if (pushOpts !== undefined) {
    await remoteSync.push(valid, local.data, meta, pushOpts);
  } else {
    await remoteSync.push(valid, local.data, meta);
  }
  return true;
}

export async function syncManyBlobsToRemote(
  ctx: LocalCasRemoteSyncContext,
  sha256s: Iterable<string>,
  opts?: RemoteSyncManyOptions,
): Promise<boolean> {
  if (!ctx.remoteSync) return false;
  const unique = dedupeValidSha256s(sha256s);
  if (unique.length === 0) return true;
  const callerSignal = opts?.signal;
  throwIfAborted(callerSignal);
  for (const sha of unique) {
    throwIfAborted(callerSignal);
    if (!(await ctx.stat(sha))) throw new Error(`Cannot sync missing local blob ${sha}`);
  }
  let missing: string[];
  let skipHead = true;
  try {
    missing = await ctx.probeMissingRemote(unique, {
      ...(callerSignal ? { signal: callerSignal } : {}),
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts?.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
    });
  } catch (probeErr) {
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? probeErr;
    }
    // If batch/HEAD probing is blocked by an intermediate proxy or transient error,
    // fall back to direct PUTs so a probe-only failure never drops completed turn artifacts.
    const status = (probeErr as { status?: number } | null)?.status;
    missing = unique;
    skipHead = status === 401 || status === 403 || status === 405 || status === 501;
  }
  if (missing.length === 0) return true;
  throwIfAborted(callerSignal);

  const concurrency = Math.min(missing.length, normalizePositiveInt(opts?.concurrency, DEFAULT_CAS_PUSH_CONCURRENCY));
  await runConcurrentBatch(
    missing,
    concurrency,
    callerSignal,
    async (sha, signal) => {
      await ctx.syncToRemote(sha, opts?.contentType, {
        skipHead,
        signal,
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      });
    },
    (firstError, firstSha) => {
      if (
        !callerSignal?.aborted &&
        firstError instanceof Error &&
        Object.isExtensible(firstError) &&
        firstSha &&
        !(firstError as { sha256?: string }).sha256
      ) {
        Object.assign(firstError, { sha256: firstSha });
      }
    },
  );
  return true;
}
