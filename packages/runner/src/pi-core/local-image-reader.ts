// Shared fail-closed local image reader for on-demand multimodal attachments.
// Prevents arbitrary file read, symlink/hardlink traversal, FIFO/device hangs, OOM, and non-image exfiltration.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_UPLOADED_IMAGE_BYTES,
  SCREEN_IMAGE_SUFFIX,
  sniffImageMagicMime,
  type SniffedImageMimeType,
} from '../../../platform/src/model-image.ts';
import { resolveDefaultLocalDataDir } from '../../../platform/src/paths.ts';
import { isSensitiveFilePath } from '../../../platform/src/security-policy/sensitive-paths.ts';
import { isContainedRelativePath } from '../../../platform/src/write-scope.ts';

export const MAX_LOCAL_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
const UPLOADED_SCREEN_SOURCE_RE = /^([a-f0-9]{64})\.(?:png|jpe?g|webp)$/i;

export interface LocalImageReadOptions {
  allowedRoots?: readonly string[];
  env?: NodeJS.ProcessEnv;
  maxBytes?: number;
  /** Prefer a validated smaller pre-compressed `.screen-v2.webp` sibling for uploaded PNG/JPEG/WebP blobs (default: true). */
  preferScreenWebp?: boolean;
}

export interface SafeLocalImageResult {
  mimeType: SniffedImageMimeType;
  base64: string;
  sizeBytes: number;
  realPath: string;
}

interface ImageRoot {
  raw: string;
  uploads?: boolean;
}

function dataDirRoots(dir: string): ImageRoot[] {
  return [{ raw: path.join(dir, 'attachments') }, { raw: path.join(dir, 'uploads'), uploads: true }];
}

export function relativeInsideDir(rootDir: string, targetPath: string): string | null {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (!rel || !isContainedRelativePath(rel)) return null;
  return rel.replaceAll('\\', '/');
}

function resolveTmpAttachmentsFallback(env: NodeJS.ProcessEnv): string {
  const envTmp = env !== process.env ? (env.TMPDIR?.trim() || env.TMP?.trim() || env.TEMP?.trim()) : undefined;
  const baseTmp = envTmp ? path.resolve(envTmp) : os.tmpdir();
  return path.join(baseTmp, 'leaf-attachments');
}

function resolveHomeAttachmentsFallback(env: NodeJS.ProcessEnv): string | null {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || (env === process.env ? os.homedir() : '');
  return home ? path.join(path.resolve(home), '.leaf', 'attachments') : null;
}

function resolveCandidateImageRoots(opts?: LocalImageReadOptions): ImageRoot[] {
  if (opts?.allowedRoots !== undefined) {
    return opts.allowedRoots.filter(r => typeof r === 'string' && r.trim().length > 0).map(raw => ({ raw }));
  }
  const env = opts?.env ?? process.env;
  const explicitAttachmentsDir = env.LEAF_ATTACHMENTS_DIR?.trim() ?? '';
  const explicitUploadsDir = env.LEAF_UPLOADS_DIR?.trim() ?? '';
  const rawDb = env.LEAF_STATE_DB?.trim() ?? '';
  const dataDir = env.LEAF_DATA_DIR?.trim() ?? '';

  const configured: ImageRoot[] = [];
  if (explicitAttachmentsDir) configured.push({ raw: explicitAttachmentsDir });
  if (explicitUploadsDir) configured.push({ raw: explicitUploadsDir, uploads: true });
  if (rawDb && rawDb !== ':memory:' && !rawDb.startsWith('file:')) {
    const dbDir = path.dirname(path.resolve(rawDb));
    configured.push(...dataDirRoots(dbDir));
  }
  if (dataDir) configured.push(...dataDirRoots(path.resolve(dataDir)));

  if (!explicitAttachmentsDir && !dataDir) {
    if (configured.length === 0) {
      configured.push(...dataDirRoots(resolveDefaultLocalDataDir({ env })));
    }
    const homeAttachments = resolveHomeAttachmentsFallback(env);
    if (homeAttachments) configured.push({ raw: homeAttachments });
    const tmpAttachments = resolveTmpAttachmentsFallback(env);
    configured.push({ raw: tmpAttachments });
    if (env !== process.env) {
      const osTmpFallback = path.join(os.tmpdir(), 'leaf-attachments');
      if (osTmpFallback !== tmpAttachments) {
        configured.push({ raw: osTmpFallback });
      }
    }
  }
  return configured;
}

function resolveExistingRealRoots(rawRoots: readonly ImageRoot[]) {
  const roots = new Map<string, ImageRoot & { real: string }>();
  for (const { raw, uploads } of rawRoots) {
    const resolved = path.resolve(raw);
    try {
      const real = fs.realpathSync(resolved);
      const existing = roots.get(real);
      if (existing) {
        if (uploads) existing.uploads = true;
        continue;
      }
      if (!fs.statSync(real).isDirectory()) continue;
      roots.set(real, { raw: resolved, real, uploads });
    } catch {
      // Non-existent root cannot contain a readable file
    }
  }
  return [...roots.values()];
}

/**
 * Safely reads a local image file on demand for multimodal model requests.
 * Enforces:
 * - Absolute path + non-sensitive path check (`@leaf/platform` `isSensitiveFilePath`)
 * - Strict containment within allowed attachments/uploads roots (walking intermediate symlinks)
 * - `O_NOFOLLOW | O_NONBLOCK` open + `fstatSync` regular-file + hardlink (`nlink === 1`) + inode TOCTOU checks
 * - Linux `/proc/self/fd/<fd>` re-verification
 * - Bounded chunked read (upload limit for uploads/images, otherwise 10 MiB)
 * - Strict image magic-byte verification (PNG / JPEG / GIF / WebP)
 */
export function readLocalImageSafely(
  localPath: string,
  opts?: LocalImageReadOptions,
): SafeLocalImageResult | null {
  const result = readLocalImageBytesSafely(localPath, opts);
  if (!result) return null;
  const { buffer, ...info } = result;
  return { ...info, base64: buffer.toString('base64') };
}

// The live provider can render directly from these authorized bytes without
// allocating a second full-size copy and a base64 string on every replay.
function readFdBoundedFromZero(fd: number, expectedSize: number, maxBytes: number): Buffer | null {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const chunkSize = Math.min(Math.max(expectedSize, 4096), 65_536);
  while (true) {
    const toRead = Math.min(chunkSize, maxBytes - totalBytes + 1);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, totalBytes);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) return null;
    chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
  }
  if (totalBytes === 0) return null;
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
}

function tryReadUploadedScreenWebpSafely(
  originalRealPath: string,
  originalSize: number,
  originalFd: number,
  imagesRealDir: string,
  realRoots: readonly string[],
  maxBytes: number,
): (Omit<SafeLocalImageResult, 'base64'> & { buffer: Buffer }) | null {
  const match = UPLOADED_SCREEN_SOURCE_RE.exec(path.basename(originalRealPath));
  if (!match) return null;

  // Verify the authorized original is genuinely a PNG/JPEG/WebP before substituting its WebP derivative.
  const origHeader = Buffer.alloc(16);
  let headerRead = 0;
  try {
    headerRead = fs.readSync(originalFd, origHeader, 0, origHeader.length, 0);
  } catch {
    return null;
  }
  const origMime = sniffImageMagicMime(origHeader.subarray(0, headerRead));
  if (origMime !== 'image/png' && origMime !== 'image/jpeg' && origMime !== 'image/webp') return null;

  const screenPath = path.join(imagesRealDir, `${match[1]!.toLowerCase()}${SCREEN_IMAGE_SUFFIX}`);
  if (isSensitiveFilePath(screenPath, { workFileRoots: realRoots }).blocked) return null;

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(screenPath);
  } catch {
    return null;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) return null;

  let screenRealPath: string;
  try {
    screenRealPath = fs.realpathSync(screenPath);
  } catch {
    return null;
  }
  if (
    screenRealPath !== screenPath ||
    path.dirname(screenRealPath) !== imagesRealDir ||
    isSensitiveFilePath(screenRealPath, { workFileRoots: realRoots }).blocked
  ) {
    return null;
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let screenFd: number;
  try {
    screenFd = fs.openSync(screenPath, openFlags);
  } catch {
    return null;
  }

  try {
    const st = fs.fstatSync(screenFd);
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size >= originalSize || st.size > maxBytes) {
      return null;
    }
    let postLstat: fs.Stats;
    try {
      postLstat = fs.lstatSync(screenPath);
    } catch {
      return null;
    }
    if (
      postLstat.isSymbolicLink() ||
      !postLstat.isFile() ||
      postLstat.nlink !== 1 ||
      postLstat.dev !== st.dev ||
      postLstat.ino !== st.ino
    ) {
      return null;
    }
    if (process.platform === 'linux') {
      let fdReal: string | null = null;
      try {
        fdReal = fs.readlinkSync(`/proc/self/fd/${screenFd}`);
      } catch {
        // /proc unavailable
      }
      if (fdReal !== null) {
        if (!fdReal || fdReal.endsWith(' (deleted)') || fdReal !== screenRealPath) return null;
        if (isSensitiveFilePath(fdReal, { workFileRoots: realRoots }).blocked) return null;
        if (!realRoots.some((root) => relativeInsideDir(root, fdReal) !== null)) return null;
      }
    }

    const buffer = readFdBoundedFromZero(screenFd, st.size, Math.min(maxBytes, originalSize - 1));
    if (!buffer || buffer.length < 12) return null;
    if (buffer.readUInt32LE(4) + 8 !== buffer.length) return null;
    if (sniffImageMagicMime(buffer) !== 'image/webp') return null;

    return {
      mimeType: 'image/webp',
      buffer,
      sizeBytes: buffer.length,
      realPath: screenRealPath,
    };
  } finally {
    try {
      fs.closeSync(screenFd);
    } catch {
      // Best-effort close
    }
  }
}

export function readLocalImageBytesSafely(
  localPath: string,
  opts?: LocalImageReadOptions,
): (Omit<SafeLocalImageResult, 'base64'> & { buffer: Buffer }) | null {
  if (typeof localPath !== 'string') return null;
  const trimmed = localPath.trim();
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) return null;

  const candidateRoots = resolveCandidateImageRoots(opts);
  const rootEntries = resolveExistingRealRoots(candidateRoots);
  if (rootEntries.length === 0) return null;

  const realRoots = rootEntries.map((e) => e.real);
  const workRoots = [...new Set([...rootEntries.map((e) => e.raw), ...realRoots])];

  const resolvedRaw = path.resolve(trimmed);
  if (isSensitiveFilePath(trimmed, { workFileRoots: workRoots }).blocked) return null;
  if (isSensitiveFilePath(resolvedRaw, { workFileRoots: workRoots }).blocked) return null;

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(resolvedRaw);
  } catch {
    return null;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink > 1) return null;

  let realPath: string;
  try {
    realPath = fs.realpathSync(resolvedRaw);
  } catch {
    return null;
  }
  if (isSensitiveFilePath(realPath, { workFileRoots: realRoots }).blocked) return null;

  const matchedEntry = rootEntries.find((entry) => relativeInsideDir(entry.real, realPath) !== null);
  if (!matchedEntry) return null;

  const isUploadedImage = rootEntries.some(
    (entry) => entry.uploads && path.dirname(realPath) === path.join(entry.real, 'images'),
  );
  const defaultLimit = isUploadedImage ? MAX_UPLOADED_IMAGE_BYTES : MAX_LOCAL_IMAGE_BYTES;
  const maxBytes =
    typeof opts?.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : defaultLimit;

  // Walk every path segment inside the matched allowed root to block intermediate symlinks
  const walkBase =
    relativeInsideDir(matchedEntry.real, resolvedRaw) !== null
      ? matchedEntry.real
      : relativeInsideDir(matchedEntry.raw, resolvedRaw) !== null
        ? matchedEntry.raw
        : null;
  const relWalk = walkBase ? relativeInsideDir(walkBase, resolvedRaw) : null;
  if (!walkBase || relWalk === null) return null;

  let cursor = walkBase;
  for (const seg of relWalk.split('/').filter(Boolean)) {
    cursor = path.join(cursor, seg);
    let segStat: fs.Stats;
    try {
      segStat = fs.lstatSync(cursor);
    } catch {
      return null;
    }
    if (segStat.isSymbolicLink()) return null;
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(resolvedRaw, openFlags);
  } catch {
    return null;
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > maxBytes) return null;

    let postLstat: fs.Stats;
    try {
      postLstat = fs.lstatSync(resolvedRaw);
    } catch {
      return null;
    }
    if (
      postLstat.isSymbolicLink() ||
      !postLstat.isFile() ||
      postLstat.nlink !== 1 ||
      postLstat.dev !== st.dev ||
      postLstat.ino !== st.ino
    ) {
      return null;
    }

    if (process.platform === 'linux') {
      let fdReal: string | null = null;
      try {
        fdReal = fs.readlinkSync(`/proc/self/fd/${fd}`);
      } catch {
        // /proc unavailable
      }
      if (fdReal !== null) {
        if (!fdReal || fdReal.endsWith(' (deleted)') || fdReal !== realPath) return null;
        if (isSensitiveFilePath(fdReal, { workFileRoots: realRoots }).blocked) return null;
        if (!realRoots.some((root) => relativeInsideDir(root, fdReal) !== null)) return null;
      }
    }

    if (isUploadedImage && opts?.preferScreenWebp !== false) {
      const screen = tryReadUploadedScreenWebpSafely(
        realPath,
        st.size,
        fd,
        path.dirname(realPath),
        realRoots,
        maxBytes,
      );
      if (screen) return screen;
    }

    const buffer = readFdBoundedFromZero(fd, st.size, maxBytes);
    if (!buffer) return null;
    const mimeType = sniffImageMagicMime(buffer);
    if (!mimeType) return null;

    return {
      mimeType,
      buffer,
      sizeBytes: buffer.length,
      realPath,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Best-effort close
    }
  }
}
