export {
  CAS_CODEC,
  EXPIRED_TOOL_PLACEHOLDER,
  getTraceBlobPath,
  readTrace,
  readTraceText,
  type ReadTraceResult,
  type TraceIndexRow,
} from '../../../store/src/index.ts';
export { SWEEP_EXPIRED_TRACE_INDEX_SQL } from './cas-gc-index.ts';
export { DEFAULT_UNREFERENCED_TRACE_INDEX_RETENTION_MS } from './schema.ts';
export {
  putTrace,
  writeTraceBlobAtomic,
  writeTraceBlobAtomicAsync,
  zstdCompressBoundedAsync,
  type PutTraceOptions,
  type PutTraceResult,
  type WrittenTraceBlob,
} from './cas/trace-writer.ts';
export {
  DEFAULT_CAS_GC_INDEX_BATCH_LIMIT,
  DEFAULT_CAS_MAX_BYTES,
  DEFAULT_CAS_TARGET_WATERMARK_RATIO,
  DEFAULT_UNREFERENCED_BLOB_GRACE_MS,
  runCasGcAsync,
  type CasGcOptions,
  type CasGcStats,
} from './cas/gc.ts';
