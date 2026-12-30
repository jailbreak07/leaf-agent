// Content-Addressed (`sha256`) Local-First BlobStore aligned with `@leaf/kernel` CAS.
// Layout: `<root>/<aa>/<sha256>.zst` (zstd) or `<root>/<aa>/<sha256>` (raw) — zero sidecars.

export {
  BlobIntegrityError,
  DEFAULT_CAS_BLOB_MAX_BYTES,
  DEFAULT_CAS_BLOB_MIN_AGE_MS,
  DEFAULT_CAS_BLOB_TTL_MS,
  DEFAULT_CAS_PULL_CONCURRENCY,
  DEFAULT_CAS_PULL_MAX_RETRIES,
  DEFAULT_CAS_PULL_RETRY_BASE_DELAY_MS,
  DEFAULT_CAS_PULL_RETRY_MAX_DELAY_MS,
  DEFAULT_CAS_PUSH_CONCURRENCY,
  DEFAULT_CAS_STALE_TMP_GRACE_MS,
  DEFAULT_MAX_DECOMPRESS_BYTES,
  isRetryableCasPullError,
  sleepWithAbort,
  type BlobCodec,
  type BlobMetadata,
  type BlobStore,
  type GetBlobResult,
  type HydrateBlobResult,
  type LocalCasBlobStoreOptions,
  type LocalCasGcOptions,
  type LocalCasGcStats,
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
} from './blob-store/contract.ts';

export {
  computeSha256,
  computeSha256Async,
  writeAllToHandleAsync,
} from './blob-store/storage-io.ts';

export { LocalCasBlobStore } from './blob-store/local-store.ts';
