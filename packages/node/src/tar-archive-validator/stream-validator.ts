// Incremental 512-byte USTAR / PAX (x/g) / GNU-LongLink (L/K) tar stream state machine
// with pre-existing destination symlink probing.

import fs from 'node:fs';
import path from 'node:path';
import {
  DesktopBuildGuardrailError,
  MAX_TAR_METADATA_HEADER_BYTES,
  TAR_BLOCK_SIZE,
  type ParsedPaxHeaders,
  type ParsedTarEntry,
  type TarEntryKind,
  type ValidatedTarArchiveInfo,
} from './contract.ts';
import {
  assertSafeTarEntryPath,
  decodeGnuLongLinkPayload,
  isZeroTarBlock,
  parsePaxHeaderRecords,
  parseTarSize,
  readTarNullTerminatedUtf8,
  verifyTarHeaderChecksum,
} from './header-parser.ts';
import { validateParsedTarLinkGraph } from './link-graph.ts';

/**
 * Incremental 512-byte USTAR / PAX (`x`/`g`) / GNU-LongLink (`L`/`K`) tar stream state machine.
 * Buffers only 512-byte headers, bounded metadata records, and a capped entry table (`maxEntries`)
 * while counting & discarding regular file payload bytes in-flight and rejecting pre-existing
 * on-disk symlinks along traversed destination paths.
 */
export class TarHeaderStreamValidator {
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

    validateParsedTarLinkGraph(
      this.parsedEntries,
      this.resolvedStagingDir,
      (resolvedTarget, label) => this.assertNoExistingDiskSymlink(resolvedTarget, label),
    );

    return { uncompressedBytes: this.uncompressedBytes, isGzip: this.isGzip };
  }
}
