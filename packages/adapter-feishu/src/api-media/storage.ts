import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES,
  normalizeUploadImage,
  renderScreenImage,
} from '../../../platform/src/screen-image.ts';
import { isPortableAttachmentName } from '../../../platform/src/upload-paths.ts';
import { clipUtf8ByBytes } from '../markdown.ts';
import { extensionForMime, sanitizeFileToken } from '../message-parser/attachments.ts';
import type { ResolvedFeishuConfig } from '../types.ts';
import { isStrictlyWithinDir } from '../api-media.ts';

export const MAGIC_SNIFF_BYTES = 64;
export const ATTACHMENT_TMP_FILE_MODE = 0o600;
export const ATTACHMENT_FINAL_FILE_MODE = 0o644;

export function ensureSafeAttachmentsDir(dir: string): string {
  let preDir: fs.Stats | null = null;
  try {
    preDir = fs.lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    fs.mkdirSync(dir, { recursive: true });
  }
  const dirStat = preDir ?? fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing to write attachment into symlink or non-directory: ${dir}`);
  }
  return fs.realpathSync(dir);
}

function assertTargetRegularOrMissing(targetPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to overwrite symlink or non-regular file: ${targetPath}`);
  }
}

function resolveAttachmentDiskName(
  messageId: string,
  fileKey: string,
  mimeType: string,
  magicBuf: Buffer,
  fileName?: string,
): { displayName: string; diskName: string } {
  const safeMsgId = sanitizeFileToken(messageId);
  const safeKey = sanitizeFileToken(fileKey);
  const sniffedExt = extensionForMime(mimeType, magicBuf);
  const rawFileBase = fileName ? sanitizeFileToken(path.win32.basename(fileName)) : '';
  const rawExt = rawFileBase ? path.extname(rawFileBase).toLowerCase() : '';
  const rawFileExt = rawExt === '.' ? '' : rawExt;
  const stripTrailingDots = (s: string) => s.replace(/\.+$/, '');
  const hasMatchingExt = (base: string, ext: string): boolean => {
    const cur = path.extname(base).toLowerCase();
    return cur === ext || (cur === '.jpeg' && ext === '.jpg');
  };
  let displayName: string;
  if (rawFileBase) {
    if ((!rawFileExt || rawFileExt === '.bin') && sniffedExt !== '.bin') {
      const baseStem = rawFileExt === '.bin' ? rawFileBase.slice(0, -4) : rawFileBase;
      const stem = stripTrailingDots(baseStem) || stripTrailingDots(safeKey) || 'file';
      displayName = hasMatchingExt(stem, sniffedExt) ? stem : `${stem}${sniffedExt}`;
    } else {
      displayName = rawExt === '.' ? (stripTrailingDots(rawFileBase) || safeKey) : rawFileBase;
    }
  } else {
    const cleanKey = stripTrailingDots(safeKey) || 'file';
    if (cleanKey.toLowerCase().endsWith('.bin') && sniffedExt !== '.bin') {
      const stem = stripTrailingDots(cleanKey.slice(0, -4)) || 'file';
      displayName = hasMatchingExt(stem, sniffedExt) ? stem : `${stem}${sniffedExt}`;
    } else {
      displayName = hasMatchingExt(cleanKey, sniffedExt) ? cleanKey : `${cleanKey}${sniffedExt}`;
    }
  }
  return { displayName, diskName: `${safeMsgId}_${displayName}` };
}

function buildDisambiguatedAttachmentDiskName(
  safeMsgId: string,
  fileKey: string,
  sha256: string,
  displayName: string,
): string {
  const keyDigest = crypto
    .createHash('sha256')
    .update(`${fileKey}:${sha256}`)
    .digest('hex')
    .slice(0, 10);
  const ext = path.extname(displayName);
  const rawStem = ext ? displayName.slice(0, -ext.length) : displayName;
  const prefix = `${safeMsgId}_${keyDigest}_`;
  const maxCharsForStem = Math.max(8, 190 - prefix.length - ext.length);
  const maxBytesForStem = Math.max(16, 235 - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(ext, 'utf8'));
  let stem = rawStem.slice(0, maxCharsForStem);
  stem = clipUtf8ByBytes(stem, maxBytesForStem).text.replace(/\.+$/, '') || 'file';
  const candidate = `${prefix}${stem}${ext}`;
  return isPortableAttachmentName(candidate) ? candidate : `${prefix}file${ext}`;
}

async function computeRegularFileSha256IfSameSize(
  targetPath: string,
  expectedSizeBytes: number,
): Promise<string | null> {
  let st: fs.Stats;
  try {
    st = await fsp.lstat(targetPath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size !== expectedSizeBytes) {
    return null;
  }
  let fh: fsp.FileHandle | null = null;
  try {
    fh = await fsp.open(
      targetPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    const fst = await fh.stat();
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || fst.size !== expectedSizeBytes) {
      return null;
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, expectedSizeBytes)));
    let pos = 0;
    while (pos < expectedSizeBytes) {
      const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, expectedSizeBytes - pos), pos);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return pos === expectedSizeBytes ? hash.digest('hex') : null;
  } catch {
    return null;
  } finally {
    try {
      await fh?.close();
    } catch {
      /* ignore */
    }
  }
}

interface DirSweepState {
  inflight: Promise<void> | null;
  lastSweepAtMs: number;
  trackedBytes: number;
}

const ATTACHMENTS_SWEEP_THROTTLE_MS = 10_000;
const attachmentsSweepStateByDir = new Map<string, DirSweepState>();

export async function sweepAttachmentsDirQuota(
  realDir: string,
  config: Pick<
    ResolvedFeishuConfig,
    'maxAttachmentsDirBytes' | 'attachmentsRetentionMs' | 'attachmentsActiveGraceMs' | 'now'
  >,
  protectedDiskName?: string,
  addedBytes = 0,
  force = false,
): Promise<void> {
  const maxBytes = config.maxAttachmentsDirBytes;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;

  let state = attachmentsSweepStateByDir.get(realDir);
  if (!state) {
    state = { inflight: null, lastSweepAtMs: 0, trackedBytes: 0 };
    attachmentsSweepStateByDir.set(realDir, state);
    if (attachmentsSweepStateByDir.size > 64) {
      const oldestKey = attachmentsSweepStateByDir.keys().next().value;
      if (oldestKey && oldestKey !== realDir) attachmentsSweepStateByDir.delete(oldestKey);
    }
  }

  const now = config.now();
  const projectedBytes = state.trackedBytes + Math.max(0, addedBytes);
  if (
    !force &&
    state.lastSweepAtMs > 0 &&
    now - state.lastSweepAtMs < ATTACHMENTS_SWEEP_THROTTLE_MS &&
    projectedBytes <= maxBytes
  ) {
    state.trackedBytes = projectedBytes;
    return;
  }

  if (state.inflight) {
    await state.inflight;
    if (!force && state.trackedBytes <= maxBytes) return;
  }

  const run = (async () => {
    try {
      const entries = await fsp.readdir(realDir, { withFileTypes: true });
      const candidates: Array<{ name: string; fullPath: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      const curNow = config.now();
      const retentionMs = config.attachmentsRetentionMs;
      const activeGraceMs = Math.max(0, config.attachmentsActiveGraceMs);

      for (const entry of entries) {
        if (!entry.name || entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const fullPath = path.resolve(realDir, entry.name);
        if (!isStrictlyWithinDir(fullPath, realDir)) continue;
        let st: fs.Stats;
        try {
          st = await fsp.lstat(fullPath);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue;
        const ageMs = curNow - st.mtimeMs;
        if (
          entry.name !== protectedDiskName &&
          retentionMs > 0 &&
          ageMs > retentionMs &&
          ageMs >= activeGraceMs
        ) {
          try {
            await fsp.unlink(fullPath);
            continue;
          } catch {
            /* keep counting if unlink failed */
          }
        }
        totalBytes += st.size;
        if (entry.name !== protectedDiskName && ageMs >= activeGraceMs) {
          candidates.push({ name: entry.name, fullPath, size: st.size, mtimeMs: st.mtimeMs });
        }
      }

      if (totalBytes > maxBytes && candidates.length > 0) {
        candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
        for (const item of candidates) {
          if (totalBytes <= maxBytes) break;
          try {
            await fsp.unlink(item.fullPath);
            totalBytes = Math.max(0, totalBytes - item.size);
          } catch {
            /* ignore concurrent unlink */
          }
        }
      }

      state!.trackedBytes = totalBytes;
      state!.lastSweepAtMs = curNow;
    } catch {
      /* best-effort quota maintenance must never fail inbound delivery */
    } finally {
      state!.inflight = null;
    }
  })();

  state.inflight = run;
  await run;
}

export async function publishAttachment(params: {
  tmpPath: string;
  realDir: string;
  openFlags: number;
  messageId: string;
  fileKey: string;
  fileName?: string;
  type: 'image' | 'file';
  magicSlice: Buffer;
  mimeType: string;
  sha256: string;
  sizeBytes: number;
}) {
  const { tmpPath, realDir, openFlags, messageId, fileKey, fileName, type } = params;
  let { magicSlice, mimeType, sha256, sizeBytes } = params;
  let effectiveType: 'image' | 'file' = type;
  const safeMsgId = sanitizeFileToken(messageId);

  // Pre-compress HEIC/HEIF camera photos and oversize raw images (>5MB base64)
  // at Feishu ingress so downstream model APIs never reject raw camera payloads.
  // Fall back safely to the original file if decoding is unsupported or fails.
  const isHeifImage = mimeType === 'image/heic' || mimeType === 'image/heif';
  const isOversizeImage =
    type === 'image' && 4 * Math.ceil(sizeBytes / 3) > MAX_MODEL_IMAGE_BASE64_BYTES;
  if (isHeifImage || isOversizeImage) {
    try {
      const rawBytes = await fsp.readFile(tmpPath);
      const rendered =
        !isHeifImage && (mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp')
          ? (await renderScreenImage(rawBytes, mimeType, 'screen-v2', sha256).catch(() => null)) ??
            (await normalizeUploadImage(rawBytes).catch(() => null))
          : await normalizeUploadImage(rawBytes).catch(() => null);
      if (rendered?.data) {
        const outBytes = Buffer.from(rendered.data, 'base64');
        if (outBytes.length > 0 && (isHeifImage || outBytes.length < rawBytes.length)) {
          const outTmpPath = path.join(realDir, `.feishu-norm-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
          const outFh = await fsp.open(outTmpPath, openFlags, ATTACHMENT_TMP_FILE_MODE);
          try {
            await outFh.writeFile(outBytes);
            if (process.platform !== 'win32') {
              await outFh.chmod(ATTACHMENT_FINAL_FILE_MODE);
            }
          } finally {
            await outFh.close();
          }
          await fsp.rename(outTmpPath, tmpPath);
          sizeBytes = outBytes.length;
          sha256 = crypto.createHash('sha256').update(outBytes).digest('hex');
          magicSlice = outBytes.subarray(0, Math.min(MAGIC_SNIFF_BYTES, outBytes.length));
          mimeType = rendered.mimeType;
          effectiveType = 'image';
        }
      }
    } catch {
      // Safe fallback: preserve original downloaded file intact.
    }
  }

  const { displayName, diskName: primaryDiskName } = resolveAttachmentDiskName(
    messageId,
    fileKey,
    mimeType,
    magicSlice,
    fileName,
  );
  if (!primaryDiskName || /[/\\\0]/.test(primaryDiskName) || path.basename(primaryDiskName) !== primaryDiskName) {
    throw new Error(`Invalid attachment filename: ${primaryDiskName}`);
  }
  let finalDiskName = primaryDiskName;
  let targetRealPath = path.resolve(realDir, finalDiskName);
  if (!isStrictlyWithinDir(targetRealPath, realDir)) {
    throw new Error(`Attachment target escapes attachments directory: ${finalDiskName}`);
  }

  assertTargetRegularOrMissing(targetRealPath);
  try {
    await fsp.link(tmpPath, targetRealPath);
    await fsp.unlink(tmpPath);
  } catch (linkErr) {
    const linkCode = (linkErr as NodeJS.ErrnoException)?.code;
    if (linkCode === 'EEXIST') {
      const existingSha = await computeRegularFileSha256IfSameSize(targetRealPath, sizeBytes);
      if (existingSha === sha256) {
        await fsp.unlink(tmpPath);
      } else {
        finalDiskName = buildDisambiguatedAttachmentDiskName(safeMsgId, fileKey, sha256, displayName);
        targetRealPath = path.resolve(realDir, finalDiskName);
        if (!isStrictlyWithinDir(targetRealPath, realDir)) {
          throw new Error(`Disambiguated attachment target escapes attachments directory: ${finalDiskName}`);
        }
        assertTargetRegularOrMissing(targetRealPath);
        try {
          await fsp.link(tmpPath, targetRealPath);
          await fsp.unlink(tmpPath);
        } catch (secondErr) {
          if ((secondErr as NodeJS.ErrnoException)?.code === 'EEXIST') {
            const secondSha = await computeRegularFileSha256IfSameSize(targetRealPath, sizeBytes);
            if (secondSha === sha256) {
              await fsp.unlink(tmpPath);
            } else {
              await fsp.rename(tmpPath, targetRealPath);
            }
          } else {
            await fsp.rename(tmpPath, targetRealPath);
          }
        }
      }
    } else {
      // Filesystem without hardlink support: fall back to atomic rename.
      await fsp.rename(tmpPath, targetRealPath);
    }
  }

  return { displayName, finalDiskName, effectiveType, mimeType, sha256, sizeBytes };
}
