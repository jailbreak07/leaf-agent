// Pure-Node POSIX USTAR (`ustar\0`) / PAX (`x`/`g`) / GNU LongLink (`L`/`K`) tar archive
// security validator & base64 chunk codecs for @leaf/node.
// Fail-closed against gzip bombs, tar-slip (`..`, absolute, drive, `~`, `\`, NUL), disallowed
// special-file typeflags, hardlink escapes, and 1-hop/2-hop/N-hop or Unicode/case-folded APFS
// symlink-chain escapes. Zero dependency on macOS `taskpolicy` or Cargo.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const DEFAULT_DESKTOP_BUILD_CHUNK_BYTES = 256 * 1024; // 256 KiB raw (~341 KiB base64)
export const MAX_UNCOMPRESSED_TAR_BYTES = 1024 * 1024 * 1024; // 1 GiB cap against gzip bombs
export const DEFAULT_MAX_TAR_ENTRIES = 65_536; // Entry count ceiling against zero-byte entry heap inflation

const TAR_UNSAFE_SEGMENT_RE = /(?:^|\/)\.\.(?:\/|$)/;
const TAR_BLOCK_SIZE = 512;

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

// Canonical APFS/NTFS-safe path key: normalizes NFC/NFD equivalents (e.g. `caf\u00e9` vs
// `cafe\u0301`) and folds case (including Unicode simple case-folding pairs such as `ς`/`σ`)
// so symlink collision and ancestor checks cannot be bypassed on normalization- or
// case-insensitive filesystems.
function normalizePathKey(p: string): string {
  // Lowercasing first is important for the multi-character Unicode fold of
  // U+1E9E/U+00DF.  Uppercase-then-lowercase leaves `ẞ` as `ß`, while this
  // sequence canonicalizes `ẞ`, `ß`, and `ss` to the same key (`ss`).
  return p.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
}

function isInsideDir(candidateAbs: string, rootAbs: string): boolean {
  const rootNorm = rootAbs.endsWith(path.sep) ? rootAbs.slice(0, -1) : rootAbs;
  return candidateAbs === rootNorm || candidateAbs.startsWith(`${rootNorm}${path.sep}`);
}

function assertSafeTarEntryPath(entryPath: string, resolvedStagingDir: string): string {
  if (!entryPath || entryPath.includes('\0')) {
    throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Refusing empty or NUL tar entry path');
  }
  // Backslashes have conflicting separator semantics across POSIX vs Windows and can
  // inflate validator directory depth on POSIX tar extraction. Fail closed outright.
  if (entryPath.includes('\\')) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Refusing unsafe tar entry path "${entryPath}" containing backslash`,
    );
  }
  if (
    entryPath.startsWith('/') ||
    entryPath.startsWith('~') ||
    /^[A-Za-z]:/.test(entryPath) ||
    TAR_UNSAFE_SEGMENT_RE.test(entryPath)
  ) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Refusing unsafe tar entry path "${entryPath}" (absolute, home-relative, or parent traversal)`,
    );
  }
  const resolvedEntry = path.resolve(resolvedStagingDir, entryPath);
  if (!isInsideDir(resolvedEntry, resolvedStagingDir)) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Refusing tar entry "${entryPath}" resolving outside stagingDir`,
    );
  }
  return resolvedEntry;
}

function isZeroTarBlock(block: Buffer): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readTarNullTerminatedUtf8(block: Buffer, start: number, maxLen: number): string {
  let end = start;
  const limit = start + maxLen;
  while (end < limit && block[end] !== 0) end += 1;
  return block.subarray(start, end).toString('utf8');
}

function verifyTarHeaderChecksum(block: Buffer): void {
  const rawChksum = readTarNullTerminatedUtf8(block, 148, 8).trim();
  if (!rawChksum || !/^[0-7]+$/.test(rawChksum)) {
    throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Malformed tar header checksum');
  }
  const expected = Number.parseInt(rawChksum, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i]!;
    unsignedSum += byte;
    signedSum += byte < 128 ? byte : byte - 256;
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Tar header checksum mismatch (expected ${expected}, unsigned=${unsignedSum})`,
    );
  }
}

function parseTarSize(block: Buffer): number {
  const firstByte = block[124]!;
  if ((firstByte & 0x80) !== 0) {
    // GNU base-256 big-endian size encoding
    if ((firstByte & 0x40) !== 0) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Negative GNU base-256 tar entry size');
    }
    let val = BigInt(firstByte & 0x3f);
    for (let i = 125; i < 136; i += 1) {
      val = (val << 8n) | BigInt(block[i]!);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Tar entry size exceeds safe bounds');
    }
    return Number(val);
  }
  const raw = readTarNullTerminatedUtf8(block, 124, 12).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', `Malformed tar entry octal size "${raw}"`);
  }
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', `Invalid tar entry size "${raw}"`);
  }
  return parsed;
}

interface ParsedPaxHeaders {
  path?: string;
  linkpath?: string;
  size?: number;
}

function parsePaxHeaderRecords(payload: Buffer): ParsedPaxHeaders {
  const out: ParsedPaxHeaders = {};
  let pos = 0;
  while (pos < payload.byteLength) {
    const spaceIdx = payload.indexOf(0x20, pos);
    if (spaceIdx <= pos) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Malformed PAX extended header (missing length delimiter)');
    }
    const lenText = payload.subarray(pos, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenText)) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', `Malformed PAX record length "${lenText}"`);
    }
    const recLen = Number.parseInt(lenText, 10);
    if (!Number.isSafeInteger(recLen) || recLen <= spaceIdx - pos + 1 || pos + recLen > payload.byteLength) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'PAX extended header record length out of bounds');
    }
    if (payload[pos + recLen - 1] !== 0x0a) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'PAX extended header record missing trailing newline');
    }
    const recordBody = payload.subarray(spaceIdx + 1, pos + recLen - 1).toString('utf8');
    const eqIdx = recordBody.indexOf('=');
    if (eqIdx <= 0) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'PAX extended header record missing "=" separator');
    }
    const key = recordBody.slice(0, eqIdx);
    const value = recordBody.slice(eqIdx + 1);
    // GNU sparse PAX records change the materialized pathname and/or the
    // apparent size used by GNU tar.  Leaf archives do not emit sparse files,
    // so accepting these records would make the validator and extractor
    // disagree on both path safety and byte accounting.  Reject every sparse
    // extension, including global headers, before any entry is considered.
    if (key.startsWith('GNU.sparse.')) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing unsupported GNU sparse PAX header "${key}"`,
      );
    }
    if (key === 'path') {
      out.path = value;
    } else if (key === 'linkpath') {
      out.linkpath = value;
    } else if (key === 'size') {
      if (!/^\d+$/.test(value)) {
        throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', `Malformed PAX size "${value}"`);
      }
      const parsedSize = Number(value);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) {
        throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', `PAX size out of safe bounds: "${value}"`);
      }
      out.size = parsedSize;
    }
    pos += recLen;
  }
  return out;
}

function decodeGnuLongLinkPayload(payload: Buffer): string {
  let end = payload.byteLength;
  while (end > 0 && payload[end - 1] === 0) end -= 1;
  return payload.subarray(0, end).toString('utf8');
}

function findAncestorInSet(
  resolvedPath: string,
  resolvedRootDir: string,
  pathKeySet: ReadonlySet<string>,
): string | null {
  const normRoot = normalizePathKey(resolvedRootDir);
  let cursor = path.dirname(resolvedPath);
  while (normalizePathKey(cursor) !== normRoot && isInsideDir(cursor, resolvedRootDir)) {
    if (pathKeySet.has(normalizePathKey(cursor))) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

export const MAX_TAR_METADATA_HEADER_BYTES = 4 * 1024 * 1024; // 4 MiB cap on single PAX/GNU LongLink metadata header
const STREAM_CHUNK_BYTES = 64 * 1024;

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

type TarEntryKind = 'file' | 'dir' | 'symlink' | 'hardlink';

interface ParsedTarEntry {
  readonly kind: TarEntryKind;
  readonly entryPath: string;
  readonly resolvedEntry: string;
  readonly linkTarget: string;
}

function resolveMaxUncompressedBytesBudget(opts: AssertSafeTarArchiveOptions): number {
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

function resolveMaxEntriesBudget(opts: AssertSafeTarArchiveOptions): number {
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

/**
 * Incremental 512-byte USTAR / PAX (`x`/`g`) / GNU-LongLink (`L`/`K`) tar stream state machine.
 * Buffers only 512-byte headers, bounded metadata records, and a capped entry table (`maxEntries`)
 * while counting & discarding regular file payload bytes in-flight and rejecting pre-existing
 * on-disk symlinks along traversed destination paths.
 */
class TarHeaderStreamValidator {
  private readonly resolvedStagingDir: string;
  private readonly maxUncompressedBytes: number;
  private readonly maxEntries: number;
  private readonly maxMetadataHeaders: number;
  private readonly isGzip: boolean;
  private readonly stagingDirExists: boolean;
  private readonly diskPathState = new Map<string, 'dir' | 'missing' | 'non_dir'>();
  private readonly headerBuf = Buffer.allocUnsafe(TAR_BLOCK_SIZE);
  private headerBytesFilled = 0;
  private uncompressedBytes = 0;
  private metadataHeaderCount = 0;

  private mode: 'header' | 'metadata' | 'skip_payload' | 'eof_zeros' = 'header';
  private metaTypeflag: 'x' | 'g' | 'L' | 'K' | null = null;
  private metaChunks: Buffer[] = [];
  private metaPayloadRemaining = 0;
  private metaPadRemaining = 0;
  private skipRemaining = 0;

  private readonly parsedEntries: ParsedTarEntry[] = [];
  private globalPax: ParsedPaxHeaders = {};
  private nextPax: ParsedPaxHeaders | null = null;
  private nextLongName: string | null = null;
  private nextLongLinkName: string | null = null;

  constructor(
    resolvedStagingDir: string,
    maxUncompressedBytes: number,
    maxEntries: number,
    isGzip: boolean,
  ) {
    this.resolvedStagingDir = resolvedStagingDir;
    this.maxUncompressedBytes = maxUncompressedBytes;
    this.maxEntries = maxEntries;
    this.maxMetadataHeaders = maxEntries * 4 + 16;
    this.isGzip = isGzip;
    this.stagingDirExists = this.probeStagingDirSync();
  }

  private probeStagingDirSync(): boolean {
    try {
      const st = fs.lstatSync(this.resolvedStagingDir);
      if (st.isSymbolicLink()) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          'Refusing tar extraction into symlink stagingDir',
        );
      }
      if (!st.isDirectory()) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          'Refusing tar extraction into non-directory stagingDir',
        );
      }
      return true;
    } catch (err) {
      if (err instanceof DesktopBuildGuardrailError) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Cannot verify destination stagingDir for pre-existing symlinks: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private assertNoExistingDiskSymlink(resolvedTarget: string, label: string): void {
    if (!this.stagingDirExists) return;
    const rel = path.relative(this.resolvedStagingDir, resolvedTarget);
    if (!rel || rel === '.') return;
    const parts = rel.split(path.sep).filter(Boolean);
    let cursor = this.resolvedStagingDir;
    for (const part of parts) {
      cursor = path.join(cursor, part);
      const cached = this.diskPathState.get(cursor);
      if (cached === 'dir') continue;
      if (cached === 'missing' || cached === 'non_dir') return;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cursor);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          this.diskPathState.set(cursor, 'missing');
          return;
        }
        if (code === 'ENOTDIR') {
          this.diskPathState.set(cursor, 'non_dir');
          return;
        }
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Cannot verify destination path "${label}" for pre-existing symlinks: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (st.isSymbolicLink()) {
        const relCursor = path.relative(this.resolvedStagingDir, cursor).split(path.sep).join('/');
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing tar entry "${label}" traversing or colliding with pre-existing symlink "${relCursor}" on disk`,
        );
      }
      if (st.isDirectory()) {
        this.diskPathState.set(cursor, 'dir');
      } else {
        this.diskPathState.set(cursor, 'non_dir');
        return;
      }
    }
  }

  push(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    this.uncompressedBytes += chunk.byteLength;
    if (this.uncompressedBytes > this.maxUncompressedBytes) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        this.isGzip
          ? `Failed to decompress workspace tarball (exceeds ${this.maxUncompressedBytes}-byte limit)`
          : `Workspace tar archive exceeds maximum allowed uncompressed size (${this.uncompressedBytes} > ${this.maxUncompressedBytes} bytes)`,
      );
    }

    let pos = 0;
    while (pos < chunk.byteLength) {
      if (this.mode === 'eof_zeros') {
        for (let i = pos; i < chunk.byteLength; i += 1) {
          if (chunk[i] !== 0) {
            throw new DesktopBuildGuardrailError(
              'UNSAFE_WORKSPACE_ARCHIVE',
              'Unexpected non-zero trailing data after tar EOF',
            );
          }
        }
        return;
      }

      if (this.mode === 'skip_payload') {
        const advance = Math.min(this.skipRemaining, chunk.byteLength - pos);
        pos += advance;
        this.skipRemaining -= advance;
        if (this.skipRemaining === 0) {
          this.mode = 'header';
        }
        continue;
      }

      if (this.mode === 'metadata') {
        if (this.metaPayloadRemaining > 0) {
          const take = Math.min(this.metaPayloadRemaining, chunk.byteLength - pos);
          this.metaChunks.push(Buffer.from(chunk.subarray(pos, pos + take)));
          pos += take;
          this.metaPayloadRemaining -= take;
        }
        if (this.metaPayloadRemaining === 0 && this.metaPadRemaining > 0 && pos < chunk.byteLength) {
          const pad = Math.min(this.metaPadRemaining, chunk.byteLength - pos);
          pos += pad;
          this.metaPadRemaining -= pad;
        }
        if (this.metaPayloadRemaining === 0 && this.metaPadRemaining === 0) {
          const payload =
            this.metaChunks.length === 0
              ? Buffer.alloc(0)
              : this.metaChunks.length === 1
                ? this.metaChunks[0]!
                : Buffer.concat(this.metaChunks);
          this.metaChunks = [];
          const tf = this.metaTypeflag!;
          this.metaTypeflag = null;
          this.mode = 'header';
          this.applyMetadataPayload(tf, payload);
        }
        continue;
      }

      // mode === 'header'
      const need = TAR_BLOCK_SIZE - this.headerBytesFilled;
      const copyLen = Math.min(need, chunk.byteLength - pos);
      chunk.copy(this.headerBuf, this.headerBytesFilled, pos, pos + copyLen);
      this.headerBytesFilled += copyLen;
      pos += copyLen;
      if (this.headerBytesFilled === TAR_BLOCK_SIZE) {
        this.headerBytesFilled = 0;
        this.onHeaderBlock(this.headerBuf);
      }
    }
  }

  private applyMetadataPayload(typeflag: 'x' | 'g' | 'L' | 'K', payload: Buffer): void {
    if (typeflag === 'x' || typeflag === 'g') {
      const paxRecords = parsePaxHeaderRecords(payload);
      if (typeflag === 'g') {
        this.globalPax = { ...this.globalPax, ...paxRecords };
      } else {
        if (this.nextLongName !== null || this.nextLongLinkName !== null) {
          throw new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            'Refusing tar entry mixing GNU LongLink (L/K) and PAX extended (x) headers',
          );
        }
        this.nextPax = { ...(this.nextPax ?? {}), ...paxRecords };
      }
      return;
    }

    const decoded = decodeGnuLongLinkPayload(payload);
    if (typeflag === 'L') {
      if (this.nextLongName !== null && this.nextLongName !== decoded) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          'Refusing tar entry with conflicting duplicate GNU LongName (L) headers',
        );
      }
      this.nextLongName = decoded;
    } else {
      if (this.nextLongLinkName !== null && this.nextLongLinkName !== decoded) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          'Refusing tar entry with conflicting duplicate GNU LongLink (K) headers',
        );
      }
      this.nextLongLinkName = decoded;
    }
  }

  private onHeaderBlock(header: Buffer): void {
    if (isZeroTarBlock(header)) {
      if (this.nextPax !== null || this.nextLongName !== null || this.nextLongLinkName !== null) {
        throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Dangling tar metadata header before EOF');
      }
      this.mode = 'eof_zeros';
      return;
    }

    verifyTarHeaderChecksum(header);
    const headerSize = parseTarSize(header);
    const typeByte = header[156]!;
    const typeflag = typeByte === 0 ? '' : String.fromCharCode(typeByte);

    if (typeflag === 'x' || typeflag === 'g') {
      this.metadataHeaderCount += 1;
      if (this.metadataHeaderCount > this.maxMetadataHeaders) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Workspace tar archive exceeds maximum allowed metadata header count (${this.metadataHeaderCount} > ${this.maxMetadataHeaders})`,
        );
      }
      if (typeflag === 'x' && (this.nextLongName !== null || this.nextLongLinkName !== null)) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          'Refusing tar entry mixing GNU LongLink (L/K) and PAX extended (x) headers',
        );
      }
      const paddedSize = Math.ceil(headerSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
      if (!Number.isSafeInteger(paddedSize) || headerSize > MAX_TAR_METADATA_HEADER_BYTES) {
        throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'PAX extended header exceeds safe bounds');
      }
      if (paddedSize === 0) {
        this.applyMetadataPayload(typeflag, Buffer.alloc(0));
      } else {
        this.mode = 'metadata';
        this.metaTypeflag = typeflag;
        this.metaChunks = [];
        this.metaPayloadRemaining = headerSize;
        this.metaPadRemaining = paddedSize - headerSize;
      }
      return;
    }

    if (typeflag === 'L' || typeflag === 'K') {
      this.metadataHeaderCount += 1;
      if (this.metadataHeaderCount > this.maxMetadataHeaders) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Workspace tar archive exceeds maximum allowed metadata header count (${this.metadataHeaderCount} > ${this.maxMetadataHeaders})`,
        );
      }
      if (this.nextPax !== null) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing tar entry mixing PAX extended (x) and GNU LongLink (${typeflag}) headers`,
        );
      }
      const paddedSize = Math.ceil(headerSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
      if (!Number.isSafeInteger(paddedSize) || headerSize > MAX_TAR_METADATA_HEADER_BYTES) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `GNU LongLink (${typeflag}) payload exceeds safe bounds`,
        );
      }
      if (paddedSize === 0) {
        this.applyMetadataPayload(typeflag, Buffer.alloc(0));
      } else {
        this.mode = 'metadata';
        this.metaTypeflag = typeflag;
        this.metaChunks = [];
        this.metaPayloadRemaining = headerSize;
        this.metaPadRemaining = paddedSize - headerSize;
      }
      return;
    }

    let kind: TarEntryKind;
    if (typeflag === '' || typeflag === '0') {
      kind = 'file';
    } else if (typeflag === '5') {
      kind = 'dir';
    } else if (typeflag === '2') {
      kind = 'symlink';
    } else if (typeflag === '1') {
      kind = 'hardlink';
    } else {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing disallowed tar entry typeflag "${typeflag}" (code ${typeByte})`,
      );
    }

    // R3-B1: POSIX/GNU tar/bsdtar ignore non-zero size on dir/symlink/hardlink and read the next
    // 512-byte block as a header. Fail closed on non-zero size for non-file entries and never
    // apply globalPax.size to non-file entries.
    let effectiveSize: number;
    if (kind !== 'file') {
      if (headerSize !== 0 || (this.nextPax?.size !== undefined && this.nextPax.size !== 0)) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing non-file tar entry (${kind}, typeflag "${typeflag}") with non-zero size (header=${headerSize}, pax=${this.nextPax?.size ?? 0})`,
        );
      }
      effectiveSize = 0;
    } else {
      effectiveSize = this.nextPax?.size ?? this.globalPax.size ?? headerSize;
    }
    if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Invalid tar entry effectiveSize (${String(effectiveSize)})`,
      );
    }
    const paddedSize = Math.ceil(effectiveSize / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    if (!Number.isSafeInteger(paddedSize)) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Truncated tar entry data payload');
    }

    const rawName = readTarNullTerminatedUtf8(header, 0, 100);
    const rawLinkname = readTarNullTerminatedUtf8(header, 157, 100);
    const magic = header.subarray(257, 263).toString('ascii');
    // NB-R3-1: Exact POSIX USTAR magic ("ustar\0") only, so GNU oldgnu ("ustar ") atime/ctime bytes at 345..500 are never read as a prefix.
    const prefix = magic === 'ustar\0' ? readTarNullTerminatedUtf8(header, 345, 155) : '';
    const ustarPath = prefix ? `${prefix}/${rawName}` : rawName;

    // Align precedence strictly with POSIX/GNU tar (PAX x > PAX g > GNU L/K > USTAR)
    // and fail closed whenever PAX (x/g) and GNU (L/K) provide conflicting path or linkpath
    // values, eliminating parser differentials between GNU tar and bsdtar/libarchive.
    const paxPath = this.nextPax?.path ?? this.globalPax.path;
    const paxLinkpath = this.nextPax?.linkpath ?? this.globalPax.linkpath;

    if (paxPath !== undefined && this.nextLongName !== null && paxPath !== this.nextLongName) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing tar entry with conflicting PAX path ("${paxPath}") and GNU LongName ("${this.nextLongName}")`,
      );
    }
    if (paxLinkpath !== undefined && this.nextLongLinkName !== null && paxLinkpath !== this.nextLongLinkName) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing tar entry with conflicting PAX linkpath ("${paxLinkpath}") and GNU LongLink ("${this.nextLongLinkName}")`,
      );
    }

    const entryPath = paxPath ?? this.nextLongName ?? ustarPath;
    const linkTarget = paxLinkpath ?? this.nextLongLinkName ?? rawLinkname;

    this.nextPax = null;
    this.nextLongName = null;
    this.nextLongLinkName = null;

    // Pass 1: validate every entry path against stagingDir and pre-existing disk symlinks
    const resolvedEntry = assertSafeTarEntryPath(entryPath, this.resolvedStagingDir);
    if (kind !== 'dir' && resolvedEntry === this.resolvedStagingDir) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Refusing non-directory tar entry "${entryPath}" targeting stagingDir root`,
      );
    }
    this.assertNoExistingDiskSymlink(resolvedEntry, entryPath);

    if (this.parsedEntries.length >= this.maxEntries) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Workspace tar archive exceeds maximum allowed entry count (${this.parsedEntries.length + 1} > ${this.maxEntries} entries)`,
      );
    }

    this.parsedEntries.push({ kind, entryPath, resolvedEntry, linkTarget });
    if (paddedSize > 0) {
      this.mode = 'skip_payload';
      this.skipRemaining = paddedSize;
    }
  }

  finish(): ValidatedTarArchiveInfo {
    if (this.uncompressedBytes < TAR_BLOCK_SIZE || this.uncompressedBytes % TAR_BLOCK_SIZE !== 0 || this.headerBytesFilled !== 0) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Malformed tar archive byte length (${this.uncompressedBytes}; expected non-empty multiple of ${TAR_BLOCK_SIZE})`,
      );
    }
    if (this.mode === 'metadata') {
      if (this.metaTypeflag === 'x' || this.metaTypeflag === 'g') {
        throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Truncated PAX extended header payload');
      }
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Truncated GNU LongLink (${this.metaTypeflag ?? 'L'}) payload`,
      );
    }
    if (this.mode === 'skip_payload') {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Truncated tar entry data payload');
    }
    if (this.nextPax !== null || this.nextLongName !== null || this.nextLongLinkName !== null) {
      throw new DesktopBuildGuardrailError('UNSAFE_WORKSPACE_ARCHIVE', 'Dangling tar metadata header before EOF');
    }

    // Pass 1b: index all symlinks with Unicode-normalized & case-folded keys (protects APFS/NTFS
    // unconditionally) and validate hardlink/symlink targets syntactically.
    const symlinkKeySet = new Set<string>();
    const symlinkEntries: Array<{ entryPath: string; resolvedEntry: string; target: string }> = [];
    const hardlinkEntries: Array<{ entryPath: string; resolvedEntry: string; target: string; resolvedTarget: string }> = [];

    for (const entry of this.parsedEntries) {
      if (entry.kind === 'symlink') {
        const target = entry.linkTarget;
        if (
          !target ||
          target.includes('\0') ||
          target.includes('\\') ||
          target.startsWith('/') ||
          target.startsWith('~') ||
          /^[A-Za-z]:/.test(target)
        ) {
          throw new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Refusing unsafe symlink target "${target}" for "${entry.entryPath}"`,
          );
        }
        const key = normalizePathKey(entry.resolvedEntry);
        if (symlinkKeySet.has(key)) {
          throw new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Refusing duplicate or colliding symlink entry "${entry.entryPath}"`,
          );
        }
        symlinkKeySet.add(key);
        symlinkEntries.push({ entryPath: entry.entryPath, resolvedEntry: entry.resolvedEntry, target });
      } else if (entry.kind === 'hardlink') {
        const resolvedTarget = assertSafeTarEntryPath(entry.linkTarget, this.resolvedStagingDir);
        if (resolvedTarget === this.resolvedStagingDir) {
          throw new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Refusing hardlink "${entry.entryPath}" targeting stagingDir root`,
          );
        }
        hardlinkEntries.push({
          entryPath: entry.entryPath,
          resolvedEntry: entry.resolvedEntry,
          target: entry.linkTarget,
          resolvedTarget,
        });
      }
    }

    // Pass 2: eliminate 1-hop, 2-hop, N-hop, out-of-order, Unicode/case-colliding, and VFS-collapsed symlink-chain escapes across ALL entries
    for (const entry of this.parsedEntries) {
      if (entry.kind !== 'symlink' && symlinkKeySet.has(normalizePathKey(entry.resolvedEntry))) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing tar entry "${entry.entryPath}" colliding with symlink path (Unicode/case-folded)`,
        );
      }
      const ancestorSymlink = findAncestorInSet(
        entry.resolvedEntry,
        this.resolvedStagingDir,
        symlinkKeySet,
      );
      if (ancestorSymlink !== null) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing tar entry "${entry.entryPath}" traversing symlink ancestor "${ancestorSymlink}"`,
        );
      }
    }

    // R3-B2: VFS-faithful segment-by-segment symlink target walk (catches `sub/..`, `SUB/..`, Unicode NFC/NFD collisions, and step-out-and-back-in)
    for (const sym of symlinkEntries) {
      let cursor = path.dirname(sym.resolvedEntry);
      if (!isInsideDir(cursor, this.resolvedStagingDir) || symlinkKeySet.has(normalizePathKey(cursor))) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing symlink "${sym.entryPath} -> ${sym.target}" with unsafe parent directory`,
        );
      }
      const segments = sym.target.split('/');
      for (const seg of segments) {
        if (seg === '' || seg === '.') continue;
        if (seg === '..') {
          cursor = path.dirname(cursor);
          if (!isInsideDir(cursor, this.resolvedStagingDir)) {
            throw new DesktopBuildGuardrailError(
              'UNSAFE_WORKSPACE_ARCHIVE',
              `Refusing escaping symlink "${sym.entryPath} -> ${sym.target}" stepping outside stagingDir`,
            );
          }
          if (symlinkKeySet.has(normalizePathKey(cursor))) {
            throw new DesktopBuildGuardrailError(
              'UNSAFE_WORKSPACE_ARCHIVE',
              `Refusing chained symlink "${sym.entryPath} -> ${sym.target}" traversing symlink ancestor`,
            );
          }
          this.assertNoExistingDiskSymlink(cursor, `${sym.entryPath} -> ${sym.target}`);
        } else {
          cursor = path.join(cursor, seg);
          if (!isInsideDir(cursor, this.resolvedStagingDir)) {
            throw new DesktopBuildGuardrailError(
              'UNSAFE_WORKSPACE_ARCHIVE',
              `Refusing escaping symlink "${sym.entryPath} -> ${sym.target}" resolving outside stagingDir`,
            );
          }
          if (symlinkKeySet.has(normalizePathKey(cursor))) {
            throw new DesktopBuildGuardrailError(
              'UNSAFE_WORKSPACE_ARCHIVE',
              `Refusing chained symlink "${sym.entryPath} -> ${sym.target}" targeting or traversing another symlink`,
            );
          }
          this.assertNoExistingDiskSymlink(cursor, `${sym.entryPath} -> ${sym.target}`);
        }
      }
    }

    for (const hl of hardlinkEntries) {
      if (
        symlinkKeySet.has(normalizePathKey(hl.resolvedTarget)) ||
        findAncestorInSet(hl.resolvedTarget, this.resolvedStagingDir, symlinkKeySet) !== null
      ) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Refusing hardlink "${hl.entryPath} -> ${hl.target}" targeting or traversing a symlink`,
        );
      }
      this.assertNoExistingDiskSymlink(hl.resolvedTarget, `${hl.entryPath} -> ${hl.target}`);
    }

    return { uncompressedBytes: this.uncompressedBytes, isGzip: this.isGzip };
  }
}

/**
 * Streaming async 512-byte USTAR/PAX/GNU-LongLink tar header validator (`createReadStream -> createGunzip`).
 * Bounds streaming I/O buffers and entry-table growth (`maxEntries`), yields to the Node event loop
 * between chunks, and enforces fail-closed tar-slip, symlink-chain, pre-existing disk symlink,
 * Unicode/case-folding, and uncompressed byte budget invariants.
 */
export async function assertSafeTarArchiveAsync(
  archivePath: string,
  stagingDir: string,
  opts: AssertSafeTarArchiveAsyncOptions = {},
): Promise<ValidatedTarArchiveInfo> {
  if (opts.signal?.aborted) {
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('Tar archive validation aborted');
  }
  const resolvedStagingDir = path.resolve(stagingDir);
  const maxUncompressedBytes = resolveMaxUncompressedBytesBudget(opts);
  const maxEntries = resolveMaxEntriesBudget(opts);

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(archivePath, 'r');
  } catch (err) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Failed to read workspace tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let isGzip = false;
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        'Failed to read workspace tarball: Archive path is not a regular file',
      );
    }
    if (st.size > MAX_UNCOMPRESSED_TAR_BYTES) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Failed to read workspace tarball: Archive exceeds maximum allowed size (${st.size} > ${MAX_UNCOMPRESSED_TAR_BYTES} bytes)`,
      );
    }
    const probe = Buffer.allocUnsafe(2);
    const { bytesRead } = await fh.read(probe, 0, 2, 0);
    isGzip = bytesRead >= 2 && probe[0] === 0x1f && probe[1] === 0x8b;
    if (!isGzip && st.size > maxUncompressedBytes) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Workspace tar archive exceeds maximum allowed uncompressed size (${st.size} > ${maxUncompressedBytes} bytes)`,
      );
    }
  } catch (err) {
    await fh.close().catch(() => {});
    if (err instanceof DesktopBuildGuardrailError) throw err;
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Failed to read workspace tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const validator = new TarHeaderStreamValidator(resolvedStagingDir, maxUncompressedBytes, maxEntries, isGzip);

  return new Promise<ValidatedTarArchiveInfo>((resolve, reject) => {
    const readStream = fh.createReadStream({
      start: 0,
      highWaterMark: STREAM_CHUNK_BYTES,
      autoClose: true,
    });
    const gunzip = isGzip ? zlib.createGunzip({ chunkSize: STREAM_CHUNK_BYTES }) : null;
    const sourceStream = gunzip ?? readStream;

    let settled = false;
    let pendingResult: ValidatedTarArchiveInfo | null = null;
    let pendingError: Error | null = null;
    let readClosed = false;

    const tryFinalize = () => {
      if (!settled || !readClosed) return;
      opts.signal?.removeEventListener('abort', onAbort);
      if (pendingError) {
        reject(pendingError);
      } else {
        resolve(pendingResult!);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      pendingError = err;
      if (gunzip && !gunzip.destroyed) gunzip.destroy();
      if (!readStream.destroyed) readStream.destroy();
      tryFinalize();
    };

    const onAbort = () => {
      const reason =
        opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('Tar archive validation aborted');
      fail(reason);
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    readStream.once('close', () => {
      readClosed = true;
      tryFinalize();
    });

    readStream.on('error', (err) => {
      fail(
        new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Failed to read workspace tarball: ${err.message}`,
        ),
      );
    });

    if (gunzip) {
      gunzip.on('error', (err) => {
        fail(
          new DesktopBuildGuardrailError(
            'UNSAFE_WORKSPACE_ARCHIVE',
            `Failed to decompress workspace tarball (corrupt gzip or exceeds ${maxUncompressedBytes}-byte limit): ${err.message}`,
          ),
        );
      });
      readStream.pipe(gunzip);
    }

    sourceStream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      try {
        validator.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    sourceStream.once('end', () => {
      if (settled) return;
      try {
        pendingResult = validator.finish();
        settled = true;
        if (!readClosed && !readStream.destroyed) {
          readStream.destroy();
        }
        tryFinalize();
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

interface ZlibSyncHandle {
  writeSync(
    flushFlag: number,
    inBuf: Buffer,
    inOff: number,
    inLen: number,
    outBuf: Buffer,
    outOff: number,
    outLen: number,
  ): void;
  onerror?: ((message: string, errno: number, code: string) => void) | null;
}

interface GunzipWithSyncHandle extends zlib.Gunzip {
  readonly _handle?: ZlibSyncHandle | null;
  readonly _writeState?: Uint32Array;
}

const EMPTY_BUFFER = Buffer.alloc(0);

/**
 * Incrementally decompresses a gzip file descriptor in fixed 64 KiB input/output chunks without
 * buffering the whole compressed or uncompressed archive in RAM.
 */
function streamGunzipFdSync(
  fd: number,
  stSize: number,
  maxUncompressedBytes: number,
  validator: TarHeaderStreamValidator,
): void {
  const gunzip = zlib.createGunzip({ chunkSize: STREAM_CHUNK_BYTES }) as GunzipWithSyncHandle;
  const handle = gunzip._handle;
  const writeState = gunzip._writeState;

  if (
    typeof handle?.writeSync !== 'function' ||
    !(writeState instanceof Uint32Array) ||
    writeState.length < 2
  ) {
    try { gunzip.close(); } catch { /* ignore */ }
    const rawArchive = Buffer.allocUnsafe(stSize);
    let offset = 0;
    while (offset < stSize) {
      const n = fs.readSync(fd, rawArchive, offset, stSize - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    let tarBuf: Buffer;
    try {
      tarBuf = zlib.gunzipSync(
        offset === rawArchive.byteLength ? rawArchive : rawArchive.subarray(0, offset),
        { maxOutputLength: maxUncompressedBytes },
      );
    } catch (err) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Failed to decompress workspace tarball (corrupt gzip or exceeds ${maxUncompressedBytes}-byte limit): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    validator.push(tarBuf);
    return;
  }

  let zlibErr: Error | null = null;
  const origOnError = handle.onerror;
  handle.onerror = function onSyncZlibError(message: string, errno: number, code: string) {
    zlibErr = Object.assign(new Error(message || 'zlib decompression failed'), { errno, code });
    if (typeof origOnError === 'function') {
      origOnError.call(this, message, errno, code);
    }
  };
  // Prevent unhandled async 'error' event emitted when origOnError calls self.destroy(err).
  gunzip.on('error', () => {});

  const readBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const outBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const { Z_NO_FLUSH, Z_FINISH } = zlib.constants;

  try {
    let filePos = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, readBuf, 0, STREAM_CHUNK_BYTES, filePos);
      if (bytesRead <= 0) break;
      filePos += bytesRead;
      if (filePos > MAX_UNCOMPRESSED_TAR_BYTES) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Failed to read workspace tarball: Archive exceeds maximum allowed size (${filePos} > ${MAX_UNCOMPRESSED_TAR_BYTES} bytes)`,
        );
      }

      let inOff = 0;
      let inLen = bytesRead;
      while (true) {
        handle.writeSync(Z_NO_FLUSH, readBuf, inOff, inLen, outBuf, 0, outBuf.byteLength);
        if (zlibErr) throw zlibErr;
        const availOutAfter = writeState[0]!;
        const availInAfter = writeState[1]!;
        const have = outBuf.byteLength - availOutAfter;
        const consumed = inLen - availInAfter;
        inOff += consumed;
        inLen = availInAfter;
        if (have > 0) {
          validator.push(outBuf.subarray(0, have));
        }
        if (availOutAfter > 0 && inLen === 0) break;
        if (have === 0 && consumed === 0) {
          if (inLen > 0) {
            throw Object.assign(new Error('unexpected trailing data after gzip stream'), { code: 'Z_DATA_ERROR' });
          }
          break;
        }
      }
    }

    while (true) {
      handle.writeSync(Z_FINISH, EMPTY_BUFFER, 0, 0, outBuf, 0, outBuf.byteLength);
      if (zlibErr) throw zlibErr;
      const availOutAfter = writeState[0]!;
      const have = outBuf.byteLength - availOutAfter;
      if (have > 0) {
        validator.push(outBuf.subarray(0, have));
      }
      if (availOutAfter > 0) break;
    }
  } catch (err) {
    if (err instanceof DesktopBuildGuardrailError) throw err;
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Failed to decompress workspace tarball (corrupt gzip or exceeds ${maxUncompressedBytes}-byte limit): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    try {
      gunzip.close();
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Pure-Node, locale-independent 512-byte USTAR/PAX/GNU-LongLink tar header validator.
 * Supports both gzip-compressed (`.tar.gz`, magic `0x1f 0x8b`) and uncompressed (`.tar`) archives.
 * Fail-closed against gzip bombs, unbounded entry counts, tar-slip (`..`, absolute, drive, `~`, NUL),
 * disallowed special-file typeflags (char/block/FIFO/unknown), hardlink escapes, pre-existing
 * on-disk destination symlinks, and 1-hop/2-hop/N-hop or out-of-order symlink-chain escapes.
 * MUST be called BEFORE `tar -x` writes anything to disk.
 *
 * Exposes `assertSafeTarArchiveSync.async` (`assertSafeTarArchiveAsync`) for non-blocking
 * streaming validation on async turn/build paths.
 */
function assertSafeTarArchiveSyncImpl(
  archivePath: string,
  stagingDir: string,
  opts: AssertSafeTarArchiveOptions = {},
): ValidatedTarArchiveInfo {
  const resolvedStagingDir = path.resolve(stagingDir);
  const maxUncompressedBytes = resolveMaxUncompressedBytesBudget(opts);
  const maxEntries = resolveMaxEntriesBudget(opts);

  let fd: number;
  try {
    fd = fs.openSync(archivePath, 'r');
  } catch (err) {
    throw new DesktopBuildGuardrailError(
      'UNSAFE_WORKSPACE_ARCHIVE',
      `Failed to read workspace tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        'Failed to read workspace tarball: Archive path is not a regular file',
      );
    }
    if (st.size > MAX_UNCOMPRESSED_TAR_BYTES) {
      throw new DesktopBuildGuardrailError(
        'UNSAFE_WORKSPACE_ARCHIVE',
        `Failed to read workspace tarball: Archive exceeds maximum allowed size (${st.size} > ${MAX_UNCOMPRESSED_TAR_BYTES} bytes)`,
      );
    }

    const probe = Buffer.allocUnsafe(2);
    const probeRead = fs.readSync(fd, probe, 0, 2, 0);
    const isGzip = probeRead >= 2 && probe[0] === 0x1f && probe[1] === 0x8b;

    if (!isGzip) {
      if (st.size > maxUncompressedBytes) {
        throw new DesktopBuildGuardrailError(
          'UNSAFE_WORKSPACE_ARCHIVE',
          `Workspace tar archive exceeds maximum allowed uncompressed size (${st.size} > ${maxUncompressedBytes} bytes)`,
        );
      }
      const validator = new TarHeaderStreamValidator(resolvedStagingDir, maxUncompressedBytes, maxEntries, false);
      const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let pos = 0;
      while (true) {
        const bytesRead = fs.readSync(fd, chunkBuf, 0, STREAM_CHUNK_BYTES, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        validator.push(chunkBuf.subarray(0, bytesRead));
      }
      return validator.finish();
    }

    const validator = new TarHeaderStreamValidator(resolvedStagingDir, maxUncompressedBytes, maxEntries, true);
    streamGunzipFdSync(fd, st.size, maxUncompressedBytes, validator);
    return validator.finish();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors
    }
  }
}

export const assertSafeTarArchiveSync: typeof assertSafeTarArchiveSyncImpl & {
  readonly async: typeof assertSafeTarArchiveAsync;
} = Object.assign(assertSafeTarArchiveSyncImpl, {
  async: assertSafeTarArchiveAsync,
});

export function reassembleBase64Chunks(chunks: readonly string[]): Buffer {
  return Buffer.concat(chunks.map((c) => Buffer.from(c, 'base64')));
}
