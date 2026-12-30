import { isSensitiveFilePath } from '../../../../platform/src/index.ts';
import { SAFE_REPO_DOTFILES, type ParsedRawDiffEntry, type ParsedNumstatEntry, type IssueDiffFileStatus } from './git-core.ts';

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function decodeStrictUtf8(buf: Buffer): string | null {
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch {
    return null;
  }
}

function validUtf8SequenceLength(buf: Buffer, offset: number): number {
  const b0 = buf[offset]!;
  if (b0 <= 0x7f) return 1;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    if (offset + 1 < buf.length && (buf[offset + 1]! & 0xc0) === 0x80) return 2;
    return 0;
  }
  if (b0 === 0xe0) {
    if (
      offset + 2 < buf.length &&
      buf[offset + 1]! >= 0xa0 && buf[offset + 1]! <= 0xbf &&
      (buf[offset + 2]! & 0xc0) === 0x80
    ) {
      return 3;
    }
    return 0;
  }
  if ((b0 >= 0xe1 && b0 <= 0xec) || (b0 >= 0xee && b0 <= 0xef)) {
    if (
      offset + 2 < buf.length &&
      (buf[offset + 1]! & 0xc0) === 0x80 &&
      (buf[offset + 2]! & 0xc0) === 0x80
    ) {
      return 3;
    }
    return 0;
  }
  if (b0 === 0xed) {
    if (
      offset + 2 < buf.length &&
      buf[offset + 1]! >= 0x80 && buf[offset + 1]! <= 0x9f &&
      (buf[offset + 2]! & 0xc0) === 0x80
    ) {
      return 3;
    }
    return 0;
  }
  if (b0 === 0xf0) {
    if (
      offset + 3 < buf.length &&
      buf[offset + 1]! >= 0x90 && buf[offset + 1]! <= 0xbf &&
      (buf[offset + 2]! & 0xc0) === 0x80 &&
      (buf[offset + 3]! & 0xc0) === 0x80
    ) {
      return 4;
    }
    return 0;
  }
  if (b0 >= 0xf1 && b0 <= 0xf3) {
    if (
      offset + 3 < buf.length &&
      (buf[offset + 1]! & 0xc0) === 0x80 &&
      (buf[offset + 2]! & 0xc0) === 0x80 &&
      (buf[offset + 3]! & 0xc0) === 0x80
    ) {
      return 4;
    }
    return 0;
  }
  if (b0 === 0xf4) {
    if (
      offset + 3 < buf.length &&
      buf[offset + 1]! >= 0x80 && buf[offset + 1]! <= 0x8f &&
      (buf[offset + 2]! & 0xc0) === 0x80 &&
      (buf[offset + 3]! & 0xc0) === 0x80
    ) {
      return 4;
    }
    return 0;
  }
  return 0;
}

export function decodeGitPathBytes(buf: Buffer): { display: string; nonUtf8: boolean } {
  const strict = decodeStrictUtf8(buf);
  if (strict !== null) return { display: strict, nonUtf8: false };
  let out = '';
  let i = 0;
  while (i < buf.length) {
    const seqLen = validUtf8SequenceLength(buf, i);
    if (seqLen > 0) {
      out += buf.subarray(i, i + seqLen).toString('utf8');
      i += seqLen;
    } else {
      out += `\\x${buf[i]!.toString(16).padStart(2, '0')}`;
      i += 1;
    }
  }
  return { display: out, nonUtf8: true };
}

/**
 * Produces a bijective Map/HMAC key for a Git (oldPath, newPath) raw-byte pair.
 * Valid UTF-8 pairs keep the exact `${old}\0${new}` format (1 NUL); any pair containing
 * non-UTF-8 bytes uses `\0raw:${oldHex}\0${newHex}` (2 NULs), mathematically disjoint
 * from all valid UTF-8 path pairs (since Git paths never contain NUL).
 */
export function gitDiffPathPairKey(oldPathBytes: Buffer | null, newPathBytes: Buffer): string {
  const oldUtf8 = oldPathBytes ? decodeStrictUtf8(oldPathBytes) : '';
  const newUtf8 = decodeStrictUtf8(newPathBytes);
  if (oldUtf8 !== null && newUtf8 !== null) {
    return `${oldUtf8}\0${newUtf8}`;
  }
  return `\0raw:${oldPathBytes ? oldPathBytes.toString('hex') : ''}\0${newPathBytes.toString('hex')}`;
}

/**
 * Copies a Buffer slice into an exact-sized unpooled ArrayBuffer so cached path slices
 * never pin a multi-MiB parent git stdout Buffer (or a shared Buffer slab) in old space.
 */
export function detachBufferSlice(buf: Buffer): Buffer {
  if (buf.byteLength === 0) return Buffer.alloc(0);
  const copy = Buffer.allocUnsafeSlow(buf.byteLength);
  buf.copy(copy);
  return copy;
}

export function splitBufferNull(buf: Buffer, dropTrailingIncomplete = false): Buffer[] {
  if (buf.length === 0) return [];
  const parts: Buffer[] = [];
  let start = 0;
  while (start <= buf.length) {
    const idx = buf.indexOf(0x00, start);
    if (idx === -1) {
      parts.push(detachBufferSlice(buf.subarray(start)));
      break;
    }
    parts.push(detachBufferSlice(buf.subarray(start, idx)));
    start = idx + 1;
  }
  if (dropTrailingIncomplete) {
    parts.pop();
  } else if (parts.length > 0 && parts[parts.length - 1]!.length === 0) {
    parts.pop();
  }
  return parts;
}

function isSafeRepoRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || relPath.startsWith('/') || relPath.includes('\\')) {
    return false;
  }
  const segs = relPath.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return false;
  return true;
}

function isSafeRepoRelativePathBytes(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0x00) || buf[0] === 0x2f || buf.includes(0x5c)) return false;
  let start = 0;
  while (start <= buf.length) {
    let end = buf.indexOf(0x2f, start);
    if (end === -1) end = buf.length;
    const len = end - start;
    if (len === 0) return false;
    if (len === 1 && buf[start] === 0x2e) return false;
    if (len === 2 && buf[start] === 0x2e && buf[start + 1] === 0x2e) return false;
    if (end === buf.length) break;
    start = end + 1;
  }
  return true;
}

export function isDiffPathSensitive(relPath: string): boolean {
  if (!isSafeRepoRelativePath(relPath)) return true;
  // The shared guard trims the whole path. Check each component too, and
  // reserve the dotfile exceptions for the actual, unpadded Git names.
  const segs = relPath.split('/');
  if (segs.some(seg => seg !== seg.trim() && seg.trimStart().startsWith('.'))) return true;
  const verdict = isSensitiveFilePath(relPath);
  if (!verdict.blocked) return false;
  if (verdict.reason && verdict.reason.startsWith('hidden dotfile')) {
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i]!;
      if (!seg.startsWith('.')) continue;
      const isLast = i === segs.length - 1;
      if (!isLast && seg.toLowerCase() === '.github') continue;
      if (isLast && SAFE_REPO_DOTFILES.has(seg.toLowerCase())) continue;
      return true;
    }
    return false;
  }
  return true;
}

export function isDiffPathBytesSensitive(rawPath: Buffer): boolean {
  if (!isSafeRepoRelativePathBytes(rawPath)) return true;
  // Invalid bytes >= 0x80 decode to U+FFFD without ever producing ASCII '/', '\\', '.',
  // or control chars, preserving every sensitive directory/filename/extension match.
  return isDiffPathSensitive(rawPath.toString('utf8'));
}

function mapGitStatusCode(raw: string): IssueDiffFileStatus {
  switch (raw[0] ?? 'M') {
    case 'A': return 'added';
    case 'D': return 'deleted';
    case 'R': return 'renamed';
    case 'C': return 'copied';
    case 'T': return 'typechange';
    default: return 'modified';
  }
}

export function parseGitDiffRawZ(buf: Buffer, opts: { dropTrailingIncomplete?: boolean } = {}): ParsedRawDiffEntry[] {
  if (buf.length === 0) return [];
  const tokens = splitBufferNull(buf, opts.dropTrailingIncomplete === true);
  const entries: ParsedRawDiffEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const headerBuf = tokens[i++]!;
    if (headerBuf.length === 0 || headerBuf[0] !== 0x3a) continue; // ':'
    const parts = headerBuf.subarray(1).toString('ascii').split(' ');
    if (parts.length < 5) continue;
    const oldMode = parts[0]!;
    const newMode = parts[1]!;
    const oldSha = parts[2]!;
    const newSha = parts[3]!;
    const statusRaw = parts[4]!;
    const code = statusRaw[0] ?? 'M';
    if (code === 'R' || code === 'C') {
      const oldPathBytes = tokens[i++];
      const pathBytes = tokens[i++];
      if (oldPathBytes === undefined || pathBytes === undefined) break;
      const oldDecoded = decodeGitPathBytes(oldPathBytes);
      const newDecoded = decodeGitPathBytes(pathBytes);
      entries.push({
        oldMode,
        newMode,
        oldSha,
        newSha,
        status: mapGitStatusCode(statusRaw),
        oldPath: oldDecoded.display,
        path: newDecoded.display,
        oldPathBytes,
        pathBytes,
        nonUtf8Path: oldDecoded.nonUtf8 || newDecoded.nonUtf8,
      });
    } else {
      const pathBytes = tokens[i++];
      if (pathBytes === undefined) break;
      const decoded = decodeGitPathBytes(pathBytes);
      entries.push({
        oldMode,
        newMode,
        oldSha,
        newSha,
        status: mapGitStatusCode(statusRaw),
        oldPath: null,
        path: decoded.display,
        oldPathBytes: null,
        pathBytes,
        nonUtf8Path: decoded.nonUtf8,
      });
    }
  }
  return entries;
}

/** Drop a byte/line-capped blob's final line when the cap split that line. */
export function dropIncompleteTrailingLine(buf: Buffer, truncated: boolean): Buffer {
  if (!truncated || buf.length === 0) return buf;
  const lastNl = buf.lastIndexOf(0x0a);
  return lastNl < 0 ? Buffer.alloc(0) : buf.subarray(0, lastNl + 1);
}

export function parseGitDiffNumstatZ(
  buf: Buffer,
  opts: { dropTrailingIncomplete?: boolean } = {},
): Map<string, ParsedNumstatEntry> {
  const out = new Map<string, ParsedNumstatEntry>();
  if (buf.length === 0) return out;
  const tokens = splitBufferNull(buf, opts.dropTrailingIncomplete === true);
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++]!;
    const tab1 = token.indexOf(0x09);
    if (tab1 === -1) continue;
    const tab2 = token.indexOf(0x09, tab1 + 1);
    if (tab2 === -1) continue;
    const addedStr = token.subarray(0, tab1).toString('ascii');
    const deletedStr = token.subarray(tab1 + 1, tab2).toString('ascii');
    const tail = token.subarray(tab2 + 1);
    const binary = addedStr === '-' && deletedStr === '-';
    const added = binary ? 0 : Math.max(0, Number.parseInt(addedStr, 10) || 0);
    const deleted = binary ? 0 : Math.max(0, Number.parseInt(deletedStr, 10) || 0);
    if (tail.length === 0) {
      const oldPathBytes = tokens[i++];
      const newPathBytes = tokens[i++];
      if (oldPathBytes === undefined || newPathBytes === undefined) break;
      out.set(gitDiffPathPairKey(oldPathBytes, newPathBytes), { added, deleted, binary });
    } else {
      out.set(gitDiffPathPairKey(null, tail), { added, deleted, binary });
    }
  }
  return out;
}

