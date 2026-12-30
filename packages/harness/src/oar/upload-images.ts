import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createExplicitDenyReadMatcher, MAX_MODEL_IMAGE_BASE64_BYTES, MAX_UPLOADED_IMAGE_BYTES, needsUploadNormalization,
  normalizeUploadImage, parseSandboxDenyReadEnv,
  readFileSafelyForUpload, renderScreenImage, resolveAttachmentUrlToLocalPath, resolveUpload, SCREEN_IMAGE_SUFFIX,
  sniffImageMagicMime, UploadSecurityError,
} from '../../../platform/src/index.ts';
import type { ArtifactRef } from '../contracts/records.ts';

const failures = {
  ACCESS_DENIED: '图片不在本轮允许读取的范围内',
  READ_FAILED: '图片不存在或无法安全读取',
  FILE_TOO_LARGE: '原图超过单张 25 MiB 上限',
  INVALID_IMAGE: '不支持的图片格式',
  RENDER_FAILED: '无法保存缩略图',
  BASE64_TOO_LARGE: '无法安全压缩到 Claude 单图 Base64 上限以内',
  TURN_TOO_LARGE: '缩放后图片总量超过本轮 25 MiB 上限',
};

class UploadImages {
  readonly artifacts: ArtifactRef[] = [];
  readonly warnings: { url: string; code: keyof typeof failures }[] = [];
  readonly temporaryFiles: string[] = [];
  readonly paths = new Map<string, string>();

  prompt(text: string) {
    // Replace only the parenthesized path in the displayed attachment. Never
    // persist a per-turn path or use arbitrary text to authorize a file read.
    for (const [file, input] of this.paths) text = text.replaceAll(`(${file})`, () => `(${input})`);
    const warnings = this.warnings.map(({ url, code }) =>
      `<image-unavailable url="${url}" code="${code}">${failures[code]}，未附图。请在回复中说明缺图原因。</image-unavailable>`);
    return {
      text: [text, ...warnings].join('\n'),
      ...(this.artifacts.length ? { artifacts: this.artifacts } : {}),
    };
  }

  [Symbol.dispose]() {
    for (const file of this.temporaryFiles) {
      try { fs.unlinkSync(file); } catch { /* Best effort after turn completion or cancellation. */ }
    }
  }
}

// OAR reads files on the host (Claude/Agy ACP) or passes paths to a sandboxed
// child (Codex). Keep renditions in the existing read mount until the turn ends.
export async function oarUploadImages(
  driverId: string,
  urls: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
  policy?: { roBinds?: readonly string[]; denyRead?: readonly string[] },
  signal?: AbortSignal,
) {
  const result = new UploadImages();
  const native =
    driverId === 'oar-claude' ||
    driverId === 'oar-codex' ||
    driverId === 'oar-agy' ||
    driverId === 'oar-pi' ||
    driverId === 'codex-exec' ||
    driverId === 'cli-codex';
  if (!native && !['agy-stream-json', 'agy-cli-executor'].includes(driverId)) return result;
  if (!Array.isArray(urls) || !urls.length) return result;
  const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
    [...parseSandboxDenyReadEnv(env), ...(policy?.denyRead ?? [])], cwd, os.homedir(),
  );
  let remaining = MAX_UPLOADED_IMAGE_BYTES; // Bound the outgoing turn, not the sum of unscaled originals.
  for (const url of new Set(urls)) {
    if (signal?.aborted) break;
    if (typeof url !== 'string') continue;
    const im = url.startsWith('/api/attachments/');
    if (!im && !/^\/api\/images\/[a-f0-9]{64}$/i.test(url)) continue;
    const rawRoot = (im ? env.LEAF_ATTACHMENTS_DIR : env.LEAF_UPLOADS_DIR)?.trim();
    const rawImages = rawRoot ? path.resolve(im ? rawRoot : path.join(rawRoot, 'images')) : undefined;
    const attach = native;
    const warn = (code: keyof typeof failures) => {
      if (attach) result.warnings.push({ url, code });
    };
    const isBound = (dir: string) => Boolean(policy?.roBinds?.includes(dir));
    if (!rawRoot || !rawImages || isExplicitlyDeniedRead(rawImages)) {
      warn('ACCESS_DENIED');
      continue;
    }
    let realImages: string;
    try {
      // Never follow a redirected child `images` directory; resolve only parent symlinks on the root.
      const dirStat = fs.lstatSync(rawImages);
      if (!im && !dirStat.isDirectory()) {
        warn('ACCESS_DENIED');
        continue;
      }
      realImages = fs.realpathSync(rawImages);
      if (!fs.statSync(realImages).isDirectory()) {
        warn('ACCESS_DENIED');
        continue;
      }
    } catch {
      warn(policy && !isBound(rawImages) ? 'ACCESS_DENIED' : 'READ_FAILED');
      continue;
    }
    if ((policy && !isBound(rawImages) && !isBound(realImages)) || isExplicitlyDeniedRead(realImages)) {
      warn('ACCESS_DENIED');
      continue;
    }
    const file = im ? resolveAttachmentUrlToLocalPath(url, realImages) : resolveUpload(url, rawRoot)?.localPath;
    if (!file) { warn('READ_FAILED'); continue; }
    if (path.dirname(file) !== realImages || isExplicitlyDeniedRead(file)) { warn('ACCESS_DENIED'); continue; }
    try {
      const { buffer, realPath } = readFileSafelyForUpload(file, {
        allowRoots: [realImages], maxBytes: im ? 10 * 1024 * 1024 : MAX_UPLOADED_IMAGE_BYTES,
      });
      const mime = sniffImageMagicMime(buffer);
      if (realPath !== file) { warn('ACCESS_DENIED'); continue; }
      // Older uploads and IM files may have bypassed browser and Gateway
      // conversion. Only decode after authorizing the actual local file.
      let rendered = mime ? await renderScreenImage(buffer, mime) : null;
      if (!rendered && (!mime || needsUploadNormalization(buffer, mime))) {
        rendered = await normalizeUploadImage(buffer);
      }
      if (!mime && !rendered) { warn('INVALID_IMAGE'); continue; }
      if (signal?.aborted) break;
      if (!attach && !rendered) continue;
      const bytes = rendered ? Buffer.from(rendered.data, 'base64') : buffer;
      const mimeType = rendered?.mimeType ?? mime!;
      // Animation, EXIF orientation and unsafe dimensions can prevent resizing.
      if (attach && driverId === 'oar-claude' && 4 * Math.ceil(bytes.length / 3) > MAX_MODEL_IMAGE_BASE64_BYTES) {
        warn('BASE64_TOO_LARGE');
        continue;
      }
      if (bytes.length > remaining) { warn('TURN_TOO_LARGE'); continue; }
      let input = file;
      if (rendered) {
        // Reuse a Gateway file only after authorizing the original and
        // comparing its independently rendered bytes. Older uploads and IM
        // images have no persistent copy.
        const screen = !im && path.join(realImages, path.parse(file).name + SCREEN_IMAGE_SUFFIX);
        if (screen && !isExplicitlyDeniedRead(screen)) {
          try {
            const stored = readFileSafelyForUpload(screen, { allowRoots: [realImages], maxBytes: bytes.length });
            if (stored.realPath === screen && stored.buffer.equals(bytes)) input = screen;
          } catch { /* Use the verified in-memory rendition below. */ }
        }
        if (input === file) {
          const ext = mimeType === 'image/webp' ? 'webp' : mimeType === 'image/png' ? 'png' : 'jpg';
          input = path.join(realImages, `.screen-${randomUUID()}.${ext}`);
          if (isExplicitlyDeniedRead(input)) { warn('ACCESS_DENIED'); continue; }
          try {
            const fd = fs.openSync(input, 'wx', 0o600);
            result.temporaryFiles.push(input);
            try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
          } catch { warn('RENDER_FAILED'); continue; }
        }
        result.paths.set(file, input);
        if (rawImages !== realImages) {
          result.paths.set(path.join(rawImages, path.basename(file)), input);
        }
        if (screen && screen !== input) result.paths.set(screen, input);
      }
      if (attach) result.artifacts.push({ kind: 'image', id: path.basename(file), path: input, mimeType });
      remaining -= bytes.length;
    } catch (err) {
      warn(err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE' ? 'FILE_TOO_LARGE' : 'READ_FAILED');
    }
  }
  return result;
}
