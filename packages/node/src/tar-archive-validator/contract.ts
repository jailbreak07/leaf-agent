// Shared types, guardrail errors, budget limits, and chunk codecs for tar archive validation.

export const DEFAULT_DESKTOP_BUILD_CHUNK_BYTES = 256 * 1024; // 256 KiB raw (~341 KiB base64)
export const MAX_UNCOMPRESSED_TAR_BYTES = 1024 * 1024 * 1024; // 1 GiB cap against gzip bombs
export const DEFAULT_MAX_TAR_ENTRIES = 65_536; // Entry count ceiling against zero-byte entry heap inflation
export const MAX_TAR_METADATA_HEADER_BYTES = 4 * 1024 * 1024; // 4 MiB cap on single PAX/GNU LongLink metadata header
export const TAR_BLOCK_SIZE = 512;
export const STREAM_CHUNK_BYTES = 64 * 1024;

export type DesktopBuildGuardrailErrorCode =
  | 'FORBIDDEN_TASKPOLICY_BACKGROUND'
  | 'PROTECTED_APP_PATH_CONFLICT'
  | 'INVALID_BUILD_ID'
  | 'INVALID_WORKSPACE_SHA256'
  | 'WORKSPACE_SHA256_MISMATCH'
  | 'UNSAFE_WORKSPACE_ARCHIVE'
  | 'EMPTY_BUILD_ARTIFACTS'
  | 'INVALID_BUILD_REQUEST';

export class DesktopBuildGuardrailError extends Error {
  readonly code: DesktopBuildGuardrailErrorCode;

  constructor(code: DesktopBuildGuardrailErrorCode, message: string) {
    super(message);
    this.name = 'DesktopBuildGuardrailError';
    this.code = code;
  }
}

export interface AssertSafeTarArchiveOptions {
  readonly maxUncompressedBytes?: number;
  readonly maxEntries?: number;
}

export interface AssertSafeTarArchiveAsyncOptions extends AssertSafeTarArchiveOptions {
  readonly signal?: AbortSignal;
}

export interface ValidatedTarArchiveInfo {
  readonly uncompressedBytes: number;
  readonly isGzip: boolean;
}

export type TarEntryKind = 'file' | 'dir' | 'symlink' | 'hardlink';

export interface ParsedTarEntry {
  readonly kind: TarEntryKind;
  readonly entryPath: string;
  readonly resolvedEntry: string;
  readonly linkTarget: string;
}

export interface ParsedPaxHeaders {
  path?: string;
  linkpath?: string;
  size?: number;
}

export function resolveMaxUncompressedBytesBudget(opts: AssertSafeTarArchiveOptions): number {
  if (opts.maxUncompressedBytes === undefined) return MAX_UNCOMPRESSED_TAR_BYTES;
  if (
    typeof opts.maxUncompressedBytes !== 'number' ||
    !Number.isFinite(opts.maxUncompressedBytes) ||
    opts.maxUncompressedBytes <= 0
  ) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Invalid maxUncompressedBytes budget (${String(opts.maxUncompressedBytes)})`,
    );
  }
  return Math.min(MAX_UNCOMPRESSED_TAR_BYTES, Math.floor(opts.maxUncompressedBytes));
}

export function resolveMaxEntriesBudget(opts: AssertSafeTarArchiveOptions): number {
  if (opts.maxEntries === undefined) return DEFAULT_MAX_TAR_ENTRIES;
  if (
    typeof opts.maxEntries !== 'number' ||
    !Number.isFinite(opts.maxEntries) ||
    opts.maxEntries < 1
  ) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Invalid maxEntries budget (${String(opts.maxEntries)})`,
    );
  }
  return Math.min(DEFAULT_MAX_TAR_ENTRIES, Math.floor(opts.maxEntries));
}

export function reassembleBase64Chunks(chunks: readonly string[]): Buffer {
  return Buffer.concat(chunks.map((c) => Buffer.from(c, 'base64')));
}
