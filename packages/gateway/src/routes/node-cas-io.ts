// Async/streaming CAS I/O and bounded concurrency gate for Gateway `/api/node/cas/:sha256`.
// Eliminates synchronous 32 MiB disk/zstd/sha256 stalls on the Gateway event loop while preserving
// O_NOFOLLOW symlink defense, atomic 0600 temp-file writes, early 413 rejection, zstd bomb 413,
// and SHA-256 integrity verification before writing HTTP 200 headers.

export {
  CasConcurrencyGate,
  CasPayloadTooLargeError,
  CasRequestTimeoutError,
  DEFAULT_NODE_CAS_BODY_IDLE_TIMEOUT_MS,
  DEFAULT_NODE_CAS_MAX_CONCURRENCY,
  statCasBlobAsync,
  type AsyncCasStatResult,
  type CasBlobCodec,
  type StreamPutPrepared,
} from './node-cas-io/gate-and-fs.ts';

export { streamCasBlobGetAsync } from './node-cas-io/stream-get.ts';
export { streamCasBlobPutPrepareAsync } from './node-cas-io/stream-put.ts';
