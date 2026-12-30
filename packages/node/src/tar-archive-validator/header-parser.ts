// Binary 512-byte POSIX USTAR, PAX (x/g), and GNU LongLink (L/K) header parsing
// and APFS/NTFS-safe path canonicalization primitives.

import path from 'node:path';
import {
  DesktopBuildGuardrailError,
  TAR_BLOCK_SIZE,
  type ParsedPaxHeaders,
} from './contract.ts';

const TAR_UNSAFE_SEGMENT_RE = /(?:^|\/)\.\.(?:\/|$)/;

// Canonical APFS/NTFS-safe path key: normalizes NFC/NFD equivalents (e.g. `caf\u00e9` vs
// `cafe\u0301`) and folds case (including Unicode simple case-folding pairs such as `ς`/`σ`)
// so symlink collision and ancestor checks cannot be bypassed on normalization- or
// case-insensitive filesystems.
export function normalizePathKey(p: string): string {
  // Lowercasing first is important for the multi-character Unicode fold of
  // U+1E9E/U+00DF.  Uppercase-then-lowercase leaves `ẞ` as `ß`, while this
  // sequence canonicalizes `ẞ`, `ß`, and `ss` to the same key (`ss`).
  return p.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
}

export function isInsideDir(candidateAbs: string, rootAbs: string): boolean {
  const rootNorm = rootAbs.endsWith(path.sep) ? rootAbs.slice(0, -1) : rootAbs;
  return candidateAbs === rootNorm || candidateAbs.startsWith(`${rootNorm}${path.sep}`);
}

export function assertSafeTarEntryPath(entryPath: string, resolvedStagingDir: string): string {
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

export function isZeroTarBlock(block: Buffer): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

export function readTarNullTerminatedUtf8(block: Buffer, start: number, maxLen: number): string {
  let end = start;
  const limit = start + maxLen;
  while (end < limit && block[end] !== 0) end += 1;
  return block.subarray(start, end).toString('utf8');
}

export function verifyTarHeaderChecksum(block: Buffer): void {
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

export function parseTarSize(block: Buffer): number {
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

export function parsePaxHeaderRecords(payload: Buffer): ParsedPaxHeaders {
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

export function decodeGnuLongLinkPayload(payload: Buffer): string {
  let end = payload.byteLength;
  while (end > 0 && payload[end - 1] === 0) end -= 1;
  return payload.subarray(0, end).toString('utf8');
}

export function findAncestorInSet(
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
