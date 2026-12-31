import type fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export type TraceCodec = 'raw' | 'zstd';

export interface ReadTraceBlobOptions {
  maxDiskBytes?: number;
  maxDecompressedBytes?: number;
}

export interface OversizedTraceBlobInfo {
  diskBytes: number;
  uncompressedBytes?: number;
}

export interface TraceIndexRow {
  id: string;
  sha256: string;
  bytes: number;
  compressed_bytes: number;
  codec: string;
  created_at: number;
  expires_at: number | null;
  pinned: number;
}

export type ReadTraceResult =
  | {
      hit: true;
      id: string;
      content: string;
      sha256: string;
      bytes: number;
    }
  | {
      hit: false;
      id: string;
      content: '[output expired]';
      reason: 'missing_index' | 'expired' | 'missing_blob';
    };

export interface ReadBodyResult {
  text: string;
  corrupt: boolean;
  expired: boolean;
  fromCache: boolean;
  bytes: number;
}

export type DbHandleLike = DatabaseSync | { readonly raw: DatabaseSync };

export interface NormalizedReadBlobLimits {
  maxDiskBytes: number;
  maxDecompressedBytes: number;
}

export interface StrictTraceReaderDeps {
  readonly openTraceReadFlags: number;
  readonly casCodec: 'zstd';
  readonly maxDiskBytesDefault: number;
  readonly maxDecompressedBytesDefault: number;
  makeTraceError(code: string, message: string): NodeJS.ErrnoException;
  assertValidTracesDir(tracesDir: string): string;
  assertValidTraceSha256(sha256: string): string;
  assertValidTraceCodec(codec: string): TraceCodec;
  traceFilePath(tracesDir: string, sha256: string, codec?: string): string;
  assertWithinRoots(targetPath: string, roots: readonly string[], message: string): void;
  normalizeReadBlobLimits(opts?: ReadTraceBlobOptions): NormalizedReadBlobLimits;
  validatePrefixDirStat(prefixPreStat: fs.Stats, prefix: string): void;
  validateBlobPreStat(preStat: fs.Stats, validSha: string, maxDiskBytes: number): void;
  validateOpenedFdStat(
    fdStat: fs.Stats,
    preStat: fs.Stats,
    validSha: string,
    maxDiskBytes: number,
  ): void;
  validatePostOpenInodes(
    prefixPreStat: fs.Stats,
    prefixPostStat: fs.Stats,
    fdStat: fs.Stats,
    filePostStat: fs.Stats,
    validSha: string,
  ): void;
  validateFdRealPath(
    fdReal: string | null,
    realFilePath: string,
    realPrefixDir: string,
    realTracesDir: string,
    validSha: string,
  ): void;
  concatReadChunks(chunks: Buffer[], total: number): Buffer;
  assertRawOutputSize(buf: Buffer, maxDecompressedBytes: number, validSha: string): void;
  parseResolvedMetaSteps(buf: Buffer): unknown[] | undefined;
}
