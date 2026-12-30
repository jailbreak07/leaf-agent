/** Inbound media download, multimodal image normalization, and upload root resolution for DingTalk. */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ImAttachment } from '../../../../gateway/src/index.ts';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES,
  isPortableAttachmentName,
  needsUploadNormalization,
  normalizeUploadImage,
  renderScreenImage,
  resolveDefaultLocalDataDir,
} from '../../../../platform/src/index.ts';
import type { DingTalkApiClient } from '../../api-client.ts';
import type { ResolvedDingTalkConfig } from '../../types.ts';
import { ensureSafeAttachmentsDir, trimString } from '../config.ts';
import {
  buildPortableAttachmentNames,
  extensionForMime,
  sniffMimeFromBytes,
} from '../media.ts';

export interface DingTalkInboundMediaRef {
  readonly kind: 'image' | 'file' | 'audio';
  readonly downloadCode: string;
  readonly fileName?: string;
}

export function resolveDingTalkAttachmentsDir(config: ResolvedDingTalkConfig): string {
  if (config.attachmentsDir) return path.resolve(config.attachmentsDir);
  if (config.dataDir) return path.join(path.resolve(config.dataDir), 'attachments');
  return path.join(resolveDefaultLocalDataDir(), 'attachments');
}

export function resolveDingTalkAllowedUploadRoots(config: ResolvedDingTalkConfig): readonly string[] | undefined {
  const roots = [
    ...config.uploadRoots,
    ...(config.getWorkFileRoots?.() ?? []),
    ...(config.attachmentsDir ? [config.attachmentsDir] : []),
    ...(config.dataDir ? [path.join(config.dataDir, 'attachments')] : []),
  ]
    .map((r) => trimString(r))
    .filter((r) => r.length > 0);
  return roots.length > 0 ? [...new Set(roots)] : undefined;
}

export async function downloadDingTalkInboundMedia(params: {
  readonly config: ResolvedDingTalkConfig;
  readonly apiClient: DingTalkApiClient;
  readonly msgId: string;
  readonly refs: readonly DingTalkInboundMediaRef[];
}): Promise<ImAttachment[]> {
  const { config, apiClient, msgId, refs } = params;
  if (refs.length === 0) return [];
  const attachments: ImAttachment[] = [];
  let realDir: string | null = null;
  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i]!;
    try {
      const downloaded = await apiClient.downloadMessageFile(ref.downloadCode, {
        maxBytes: config.maxInboundMediaBytes,
      });
      if (!realDir) {
        realDir = ensureSafeAttachmentsDir(resolveDingTalkAttachmentsDir(config));
      }
      let finalBytes = downloaded.bytes;
      let mimeType = sniffMimeFromBytes(finalBytes, downloaded.contentType, ref.kind, ref.fileName);
      let sha256 = createHash('sha256').update(finalBytes).digest('hex');
      let effectiveKind: 'image' | 'file' | 'audio' = ref.kind;
      let transcoded = false;

      // Pre-compress HEIC/HEIF camera photos and oversize inbound images
      // (>5MB base64 payload budget or >2048px dimensions) cleanly for native
      // multimodal channels, falling back safely to original bytes on error.
      const isHeifImage = mimeType === 'image/heic' || mimeType === 'image/heif';
      const isOversizeBytes =
        ref.kind === 'image' && 4 * Math.ceil(finalBytes.byteLength / 3) > MAX_MODEL_IMAGE_BASE64_BYTES;
      const needsDimOrFormatNorm =
        ref.kind === 'image' && finalBytes.byteLength >= 24 && needsUploadNormalization(finalBytes, mimeType);
      if (isHeifImage || isOversizeBytes || needsDimOrFormatNorm) {
        try {
          const rendered =
            !isHeifImage && (mimeType === 'image/png' || mimeType === 'image/jpeg' || mimeType === 'image/webp')
              ? (await renderScreenImage(finalBytes, mimeType, 'screen-v2', sha256).catch(() => null)) ??
                (await normalizeUploadImage(finalBytes).catch(() => null))
              : await normalizeUploadImage(finalBytes).catch(() => null);
          if (rendered?.data) {
            const outBytes = Buffer.from(rendered.data, 'base64');
            const fitsModelBudget = 4 * Math.ceil(outBytes.length / 3) <= MAX_MODEL_IMAGE_BASE64_BYTES;
            const shouldAccept =
              outBytes.length > 0 &&
              (isHeifImage ||
                (fitsModelBudget && (isOversizeBytes ? outBytes.length < finalBytes.byteLength : true)));
            if (shouldAccept) {
              finalBytes = outBytes;
              sha256 = createHash('sha256').update(outBytes).digest('hex');
              mimeType = rendered.mimeType;
              effectiveKind = 'image';
              transcoded = true;
            }
          }
        } catch {
          // Safe fallback: preserve original downloaded bytes intact.
        }
      }

      const ext = extensionForMime(mimeType);
      const { displayName, diskName } = buildPortableAttachmentNames({
        msgId,
        index: i,
        fileName: ref.fileName,
        ext,
        kind: effectiveKind,
        sha256,
        forceExt: transcoded,
      });
      const finalPath = path.join(realDir ?? resolveDingTalkAttachmentsDir(config), diskName);
      if (path.dirname(finalPath) !== realDir || !isPortableAttachmentName(diskName)) {
        throw new Error(`Invalid DingTalk attachment target name: ${diskName}`);
      }
      try {
        const existingStat = fs.lstatSync(finalPath);
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw new Error(`Refusing to overwrite symlink or non-regular attachment: ${diskName}`);
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') throw statErr;
      }
      const tmpPath = path.join(realDir, `.tmp_${i + 1}_${sha256.slice(0, 10)}_${randomBytes(4).toString('hex')}.tmp`);
      try {
        await fsp.writeFile(tmpPath, finalBytes, { mode: 0o600, flag: 'wx' });
        await fsp.rename(tmpPath, finalPath);
      } catch (writeErr) {
        await fsp.unlink(tmpPath).catch(() => {});
        throw writeErr;
      }
      attachments.push({
        kind: effectiveKind,
        type: effectiveKind,
        name: displayName,
        mime: mimeType,
        mimeType,
        localPath: finalPath,
        ...(effectiveKind !== 'image'
          ? { url: `/api/attachments/${encodeURIComponent(diskName)}?download=${sha256}` }
          : {}),
        sizeBytes: finalBytes.byteLength,
        sha256,
      });
    } catch (err: unknown) {
      config.log?.('warn', 'dingtalk.inbound.media_download_failed', {
        msgId,
        kind: ref.kind,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return attachments;
}
