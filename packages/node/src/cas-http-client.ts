// HTTP RemoteBlobSyncAdapter for Gateway `/api/node/cas/:sha256` authenticated via LeafSig (or Bearer token).

export {
  CasHttpError,
  CasTransportReconnectError,
  formatCasUploadFailureReason,
  formatRemoteCasUploadError,
  isLocalDiskFullError,
  isRetryableCasHttpPullError,
  isRetryableCasPushError,
} from './cas-http-client/errors.ts';

export {
  DEFAULT_CAS_HTTP_MAX_BLOB_BYTES,
  DEFAULT_CAS_HTTP_MAX_PUSH_INFLIGHT_BYTES,
  DEFAULT_CAS_HTTP_MAX_RETRIES,
  DEFAULT_CAS_HTTP_PULL_CONCURRENCY,
  DEFAULT_CAS_HTTP_PUSH_CONCURRENCY,
  DEFAULT_CAS_HTTP_RETRY_BASE_DELAY_MS,
  DEFAULT_CAS_HTTP_RETRY_MAX_DELAY_MS,
  DEFAULT_CAS_HTTP_TIMEOUT_MS,
  deriveCasBaseUrlFromWsUrl,
  notifyCasHttpTransportReconnected,
  type CasHttpClientOptions,
} from './cas-http-client/transport.ts';

export { CasHttpBlobSyncAdapter } from './cas-http-client/adapter.ts';
