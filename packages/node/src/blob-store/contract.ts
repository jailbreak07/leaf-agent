// Shared types, constants, errors, and abort/concurrency primitives for the local-first CAS BlobStore.

import { DEFAULT_CAS_STALE_TMP_GRACE_MS } from '../../../platform/src/index.ts';

export type BlobCodec = 'raw' | 'zstd';

export const DEFAULT_MAX_DECOMPRESS_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CAS_BLOB_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_CAS_BLOB_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_CAS_BLOB_MIN_AGE_MS = 30 * 60 * 1000;
export { DEFAULT_CAS_STALE_TMP_GRACE_MS };
export const DEFAULT_CAS_PULL_MAX_RETRIES = 5;
export const DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS = 16_000;
export const DEFAULT_CAS_PULL_CONCURRENCY = 6;
export const DEFAULT_CAS_PUSH_CONCURRENCY = 6;

export const SHA256_RE = /^[0-9a-f]{64}$/;

export interface LocalCasGcOptions {
  now?: number;
  /** Max blob age (ms) before TTL eviction (default 24h; <= 0 disables TTL eviction). */
  ttlMs?: number;
  /** Soft cap on total retained CAS blob bytes (default 2 GiB; <= 0 disables capacity eviction). */
  maxTotalBytes?: number;
  /** In-flight grace window (ms): blobs newer than this are never evicted (default 30 min). */
  minAgeMs?: number;
  /** Grace window (ms) before sweeping stale `.tmp.*` partial files (default 10 min). */
  staleTmpGraceMs?: number;
  /** Optional additional SHA-256 digests pinned by caller (never evicted). */
  protectedSha256?: ReadonlySet<string>;
  dryRun?: boolean;
}

export interface LocalCasGcStats {
  sweptBlobFiles: number;
  sweptExpiredFiles: number;
  sweptCapacityFiles: number;
  sweptTmpFiles: number;
  freedBytes: number;
  keptBlobFiles: number;
  keptBytes: number;
  protectedBlobFiles: number;
  dryRun: boolean;
}

export interface BlobMetadata {
  sha256: string;
  codec: BlobCodec;
  rawBytes: number;
  storedBytes: number;
  contentType?: string;
  createdAt: number;
}

export interface PutBlobOptions {
  codec?: BlobCodec;
  contentType?: string;
  syncDeliverable?: boolean;
  backgroundSync?: boolean;
  now?: number;
}

export interface PutBlobResult {
  sha256: string;
  localPath: string;
  codec: BlobCodec;
  rawBytes: number;
  storedBytes: number;
  deduplicated: boolean;
  remoteSynced: boolean;
}

export interface GetBlobResult {
  sha256: string;
  data: Buffer;
  localPath: string;
  codec: BlobCodec;
  source: 'local' | 'remote';
  contentType?: string;
}

export interface StatBlobResult {
  sha256: string;
  localPath: string;
  codec: BlobCodec;
  storedBytes: number;
  rawBytes: number | null;
}

export interface HydrateBlobResult extends StatBlobResult {
  source: 'local' | 'remote';
  contentType?: string;
}

export interface RemotePullResult {
  data: Buffer;
  codec?: BlobCodec;
  contentType?: string;
}

export interface RemotePullToFileResult {
  bytes: number;
  codec: BlobCodec;
  contentType?: string;
}

export interface RemotePullOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface RemotePullToFileOptions extends RemotePullOptions {
  compress?: boolean;
  maxBytes?: number;
}

export interface RemotePullManyOptions extends RemotePullOptions {
  concurrency?: number;
}

export interface RemotePushOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RemoteSyncOptions extends RemotePushOptions {
  skipHead?: boolean;
}

export interface RemoteSyncManyOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  concurrency?: number;
  contentType?: string;
}

export interface RemoteBlobSyncAdapter {
  readonly handlesPullRetry?: boolean;
  head?(sha256: string, opts?: RemotePullOptions): Promise<boolean>;
  probeMissing?(sha256s: readonly string[], opts?: RemotePullManyOptions): Promise<string[]>;
  push(sha256: string, data: Buffer, meta: BlobMetadata, opts?: RemotePushOptions): Promise<void>;
  pull(sha256: string, opts?: RemotePullOptions): Promise<RemotePullResult | null>;
  pullMany?(sha256s: readonly string[], opts?: RemotePullManyOptions): Promise<Map<string, RemotePullResult | null>>;
  pullToFile?(sha256: string, destPath: string, opts?: RemotePullToFileOptions): Promise<RemotePullToFileResult | null>;
}

export interface BlobStore {
  readTrace(traceId: string): string | null;
  writeTraceAtomic(traceId: string, content: string): string;
  put(content: string | Buffer, opts?: PutBlobOptions): Promise<PutBlobResult>;
  putSync(content: string | Buffer, opts?: PutBlobOptions): PutBlobResult;
  get(sha256: string, opts?: RemotePullOptions): Promise<GetBlobResult | null>;
  getSync(sha256: string): GetBlobResult | null;
  getMany?(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, GetBlobResult | null>>;
  pullMany?(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, GetBlobResult | null>>;
  hydrate?(sha256: string, opts?: RemotePullOptions): Promise<HydrateBlobResult | null>;
  hydrateMany?(sha256s: Iterable<string>, opts?: RemotePullManyOptions): Promise<Map<string, HydrateBlobResult | null>>;
  stat?(sha256: string): Promise<StatBlobResult | null>;
  statSync?(sha256: string): StatBlobResult | null;
  getText(sha256: string): Promise<string | null>;
  has(sha256: string): boolean;
  getLocalPath(sha256: string): string | null;
  syncToRemote(sha256: string, contentType?: string, opts?: RemoteSyncOptions): Promise<boolean>;
  syncManyToRemote?(sha256s: Iterable<string>, opts?: RemoteSyncManyOptions): Promise<boolean>;
}

export interface LocalCasBlobStoreOptions {
  rootDir: string;
  defaultCodec?: BlobCodec;
  maxDecompressBytes?: number;
  remoteSync?: RemoteBlobSyncAdapter;
  onBackgroundSyncError?: (sha256: string, error: unknown) => void;
  pullTimeoutMs?: number;
  pullMaxRetries?: number;
  pullRetryBaseDelayMs?: number;
  pullRetryMaxDelayMs?: number;
  pullConcurrency?: number;
}

export class BlobIntegrityError extends Error {
  readonly expectedSha256: string;
  readonly actualSha256: string;

  constructor(expected: string, actual: string) {
    super(`Blob integrity mismatch: expected ${expected}, got ${actual}`);
    this.name = 'BlobIntegrityError';
    this.expectedSha256 = expected;
    this.actualSha256 = actual;
  }
}

export function isRetryableCasPullError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false;
  if (err instanceof BlobIntegrityError) return false;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || code === 'Z_BUF_ERROR' || (typeof code === 'string' && code.startsWith('ZSTD_'))) {
      return false;
    }
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') {
      return status >= 500 || status === 408 || status === 429;
    }
  }
  return true;
}

export const getAbortReason = (signal?: AbortSignal): unknown =>
  signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');

export const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw getAbortReason(signal);
};

export function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(getAbortReason(signal));
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(getAbortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const assertSha256 = (sha256: string): string => {
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) throw new Error('Invalid sha256 digest');
  return sha256;
};

export function dedupeValidSha256s(sha256s: Iterable<string>): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of sha256s) {
    const valid = assertSha256(raw);
    if (!seen.has(valid)) {
      seen.add(valid);
      unique.push(valid);
    }
  }
  return unique;
}

export function isCorruptBlobError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return err instanceof BlobIntegrityError || Boolean(code?.startsWith('ZSTD_')) || code === 'Z_BUF_ERROR' || code === 'ERR_BUFFER_TOO_LARGE';
}

export async function runConcurrentBatch<T>(
  items: readonly T[],
  concurrency: number,
  callerSignal: AbortSignal | undefined,
  runItem: (item: T, batchSignal: AbortSignal) => Promise<void>,
  onFirstError?: (err: unknown, item: T) => void,
): Promise<void> {
  const batchController = new AbortController();
  const onCallerAbort = () => batchController.abort(getAbortReason(callerSignal));
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  let cursor = 0;
  let firstError: unknown;
  let firstItem: T | undefined;
  let hasError = false;
  const worker = async (): Promise<void> => {
    while (!hasError && !batchController.signal.aborted) {
      const idx = cursor++;
      if (idx >= items.length) return;
      const item = items[idx]!;
      try {
        await runItem(item, batchController.signal);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
          firstItem = item;
          batchController.abort(err);
        }
        return;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (hasError) {
      onFirstError?.(firstError, firstItem!);
      throw firstError;
    }
    throwIfAborted(callerSignal);
  } finally {
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

export function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

export function normalizePositiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.trunc(value));
}
