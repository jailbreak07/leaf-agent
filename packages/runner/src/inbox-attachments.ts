import path from 'node:path';
import fs from 'node:fs';
import {
  ATTACHMENT_IMAGE_EXT_RE,
  resolveAttachmentsDir,
  resolveUploadDir,
} from '../../platform/src/inbox-attachments.ts';
import { SCREEN_IMAGE_SUFFIX } from '../../platform/src/model-image.ts';
import { isOwnerInboxMessage, parseImSenderId } from '../../platform/src/owner-inbox.ts';
import { resolveAttachmentUrlToLocalPath, resolveUpload } from '../../platform/src/upload-paths.ts';
import { safeRealpath } from '../../platform/src/workspace-path-policy.ts';
import type { FormatAgyInboxPromptOptions } from './harness-inbox-format.ts';
import type { ModelImageAttachment } from './pi-core/provider.ts';
import { asObj } from './runner-primitives.ts';
import type { InboxRecord } from './store-ro.ts';
import { extractVideoKeyframes, readVideoFrameManifest } from './video-keyframes.ts';

export { formatInboxBody, resolveAttachmentsDir, resolveUploadDir } from '../../platform/src/inbox-attachments.ts';

// Pin trusted ancestors even before the first upload creates its directories.
// Leave the final component intact so execd rejects a redirected read root.
export function pinReadRootParent(root: string): string {
  let parent = path.dirname(root);
  while (true) {
    const real = safeRealpath(parent);
    if (real) return path.join(real, path.relative(parent, root));
    const next = path.dirname(parent);
    if (next === parent) return root;
    parent = next;
  }
}

// A ctx proxy can hide the DB and its alias. Use the same canonical locations
// in child environments as in the sandbox read mounts, including before first upload.
export function resolveAttachmentEnv(dbPath: string | null | undefined, env: NodeJS.ProcessEnv) {
  const opts = { dbPath: dbPath ?? undefined, env };
  const uploads = resolveUploadDir(opts);
  const attachments = resolveAttachmentsDir(opts);
  return {
    ...(uploads ? { LEAF_UPLOADS_DIR: safeRealpath(uploads) ?? pinReadRootParent(uploads) } : {}),
    ...(attachments ? { LEAF_ATTACHMENTS_DIR: pinReadRootParent(attachments) } : {}),
  };
}

const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;

type ImageInbox = Pick<InboxRecord, 'senderId' | 'kind' | 'payload'> & Partial<Pick<InboxRecord, 'targetActorId'>>;
type Recipient = FormatAgyInboxPromptOptions['actor'];

// Only a direct assignment or follow-up from this worker's actual parent may
// promote references in text. Never infer authority from kind or payload alone.
function fromParent(item: ImageInbox, actor: Recipient): boolean {
  return actor?.kind === 'worker' && !!actor.parentId && item.senderId === actor.parentId &&
    item.targetActorId === actor.id && ['delegate', 'goal', 'message', 'issue_say'].includes(item.kind) &&
    item.payload.cc !== true && item.payload.external !== true;
}

// Node 24 provides RegExp.escape, which TypeScript 5.9's standard library omits.
const { escape: escapeRegExp } = RegExp as RegExpConstructor & { escape(input: string): string };

// ctx show also prints the canonical local path. Convert only exact matches
// back to upload/attachment URLs, so neither runner nor execd opens a path from text.
function* forwardedUrls(text: string, uploadsDir?: string, attachmentsDir?: string) {
  const realRoot = uploadsDir && text.includes(path.sep + 'images' + path.sep) ? safeRealpath(uploadsDir) : null;
  const prefix = realRoot && escapeRegExp(path.join(realRoot, 'images') + path.sep);
  const local = prefix ? `|${prefix}([a-f0-9]{64})(?:\\.(?:png|jpe?g|gif|webp)|${escapeRegExp(SCREEN_IMAGE_SUFFIX)})` : '';
  const ref = new RegExp(String.raw`(?:^|[\s("'\x60（：])(/api/images/([a-f0-9]{64})${local})(?=$|[\s)"'\x60，。；、）])`, 'gi');

  const realAttRoot = attachmentsDir ? safeRealpath(attachmentsDir) : null;
  const attRef = /(?:^|[\s("'\x60（：])(\/api\/attachments\/(?:[^\s()<>`"'?#,，。!！；;、\]/\\]+))(?=$|[\s)"'\x60，。；、）])/gi;
  const attLocalPrefixes: string[] = [];
  if (realAttRoot) {
    const candidates = [realAttRoot, ...(attachmentsDir && attachmentsDir !== realAttRoot ? [attachmentsDir] : [])];
    for (const dir of candidates) {
      const p = dir + path.sep;
      if (text.includes(p)) attLocalPrefixes.push(escapeRegExp(p));
    }
  }
  const attLocalRef = attLocalPrefixes.length > 0
    ? new RegExp(String.raw`(?:^|[\s("'\x60（：])((?:${attLocalPrefixes.join('|')})([^/\s\\"'` + '`' + String.raw`<>()（），。；、\]]+))(?=$|[\s)"'\x60，。；、）])`, 'g')
    : null;

  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('>')) continue;
    for (const [, value, id, localId] of line.matchAll(ref)) {
      const url = '/api/images/' + (id ?? localId)!.toLowerCase();
      if (id || (realRoot && (resolveUpload(url, realRoot)?.localPath === value ||
        resolveUpload(url, realRoot, 'screen')?.localPath === value))) yield url;
    }
    if (line.includes('/api/attachments/')) {
      for (const [, rawAttUrl] of line.matchAll(attRef)) {
        if (!rawAttUrl) continue;
        if (attachmentsDir !== undefined) {
          if (!realAttRoot) continue;
          const resolved = resolveAttachmentUrlToLocalPath(rawAttUrl, realAttRoot);
          if (resolved && ATTACHMENT_IMAGE_EXT_RE.test(resolved)) {
            yield '/api/attachments/' + encodeURIComponent(path.basename(resolved));
          }
        } else {
          const encodedName = rawAttUrl.slice('/api/attachments/'.length);
          let decoded = '';
          try {
            decoded = decodeURIComponent(encodedName);
          } catch {
            continue;
          }
          if (
            decoded &&
            decoded !== '.' &&
            decoded !== '..' &&
            !/[/\\\0\x00-\x1f\x7f]/.test(decoded) &&
            ATTACHMENT_IMAGE_EXT_RE.test(decoded)
          ) {
            yield '/api/attachments/' + encodeURIComponent(decoded);
          }
        }
      }
    }
    if (attLocalRef && realAttRoot) {
      for (const [, , basename] of line.matchAll(attLocalRef)) {
        if (!basename || !ATTACHMENT_IMAGE_EXT_RE.test(basename)) continue;
        const attUrl = '/api/attachments/' + encodeURIComponent(basename);
        const resolved = resolveAttachmentUrlToLocalPath(attUrl, realAttRoot);
        if (resolved && resolved === path.join(realAttRoot, basename)) {
          yield attUrl;
        }
      }
    }
  }
}

function* forwardedVideoUrls(text: string) {
  const ref = /(?:^|[\s("'\x60（：])\/api\/files\/([a-zA-Z0-9_-]{1,128})(?=$|[\s)"'\x60，。；、）])/gi;
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('>')) continue;
    for (const [, id] of line.matchAll(ref)) yield `/api/files/${id}`;
  }
}

const AUDIO_UPLOAD_EXTS = new Set(['.m4a', '.m4b', '.aac', '.mp3', '.wav', '.ogg', '.oga', '.opus', '.flac', '.weba']);
const VIDEO_UPLOAD_EXTS = new Set(['.webm', '.mp4', '.mov']);
const ISO_BMFF_AUDIO_BRANDS = new Set(['m4a ', 'm4b ', 'f4a ', 'f4b ']);
const ISO_BMFF_VIDEO_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'hvc1', 'hev1',
  'M4V ', 'f4v ', 'mmp4', 'msnv', 'dash', 'cmfc', '3gp4', '3gp5', '3gp6', 'qt  ',
]);

function readSiblingUploadMeta(localPath: string): Record<string, unknown> | null {
  try {
    const ext = path.extname(localPath);
    const stem = path.basename(localPath, ext);
    if (!stem) return null;
    const metaPath = path.join(path.dirname(localPath), `${stem}.meta.json`);
    const fd = fs.openSync(metaPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > 16 * 1024) return null;
      return asObj(JSON.parse(fs.readFileSync(fd, 'utf8')));
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function isVideoUpload(localPath: string, displayName?: string): boolean {
  try {
    const displayExt = displayName ? path.extname(displayName).toLowerCase() : '';
    const localExt = path.extname(localPath).toLowerCase();
    if (AUDIO_UPLOAD_EXTS.has(displayExt) || AUDIO_UPLOAD_EXTS.has(localExt)) return false;

    const meta = readSiblingUploadMeta(localPath);
    if (meta) {
      const metaMime = typeof meta.mime === 'string' ? meta.mime.split(';')[0]?.trim().toLowerCase() ?? '' : '';
      if (metaMime.startsWith('audio/') || metaMime.startsWith('image/')) return false;
      const metaExt = typeof meta.ext === 'string' ? meta.ext.trim().toLowerCase() : '';
      const metaNameExt = typeof meta.name === 'string' ? path.extname(meta.name).toLowerCase() : '';
      if (AUDIO_UPLOAD_EXTS.has(metaExt) || AUDIO_UPLOAD_EXTS.has(metaNameExt)) return false;
    }

    const header = Buffer.alloc(64);
    let bytesRead = 0;
    const fd = fs.openSync(localPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      bytesRead = fs.readSync(fd, header, 0, header.length, 0);
      if (bytesRead < 12) return false;
    } finally { fs.closeSync(fd); }

    if (header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return true;

    if (header.toString('ascii', 4, 8) === 'ftyp') {
      const major = header.toString('ascii', 8, 12);
      if (ISO_BMFF_AUDIO_BRANDS.has(major.toLowerCase())) return false;
      const declaredSize = header.readUInt32BE(0);
      const boxSize = Math.min(declaredSize >= 12 ? declaredSize : 32, bytesRead, 64);
      let hasVideoBrand = ISO_BMFF_VIDEO_BRANDS.has(major);
      for (let off = 16; off + 4 <= boxSize; off += 4) {
        const brand = header.toString('ascii', off, off + 4);
        if (ISO_BMFF_AUDIO_BRANDS.has(brand.toLowerCase())) return false;
        if (ISO_BMFF_VIDEO_BRANDS.has(brand)) hasVideoBrand = true;
      }
      return hasVideoBrand;
    }

    // Reject obvious audio containers even if renamed to a video extension.
    if (
      header.toString('ascii', 0, 3) === 'ID3' ||
      header.toString('ascii', 0, 4) === 'OggS' ||
      header.toString('ascii', 0, 4) === 'fLaC' ||
      (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE')
    ) {
      return false;
    }

    const ext = displayExt || localExt;
    return VIDEO_UPLOAD_EXTS.has(ext);
  } catch { return false; }
}

function resolveVideoUpload(url: string, uploadsDir: string): { localPath: string; name: string } | null {
  const resolved = resolveUpload(url, uploadsDir);
  if (resolved && isVideoUpload(resolved.localPath, resolved.name)) return resolved;
  const id = /^\/api\/files\/([a-zA-Z0-9_-]{1,128})$/.exec(url)?.[1];
  if (!id) return null;
  const root = safeRealpath(path.join(uploadsDir, 'files'));
  if (!root) return null;
  for (const ext of ['.webm', '.mp4', '.mov']) {
    const candidate = path.join(path.join(uploadsDir, 'files'), `${id}${ext}`);
    try {
      const st = fs.lstatSync(candidate);
      const real = fs.realpathSync(candidate);
      if (st.isFile() && !st.isSymbolicLink() && real.startsWith(root + path.sep) && isVideoUpload(real, candidate)) return { localPath: real, name: path.basename(real) };
    } catch { /* try the next managed extension */ }
  }
  return null;
}

export function inboxImageUrls(items: readonly ImageInbox[], actor?: Recipient, uploadsDir?: string, attachmentsDir?: string) {
  const urls = new Set<string>();
  for (const item of items) {
    const forwarded = fromParent(item, actor);
    if (!forwarded && !isOwnerInboxMessage(item)) continue;
    const { images, goal, text, body, message } = item.payload;
    for (const entry of Array.isArray(images) ? images : []) {
      const url = nonEmpty(typeof entry === 'string' ? entry : asObj(entry)?.url);
      if (url && /^\/api\/images\/[a-f0-9]{64}$/i.test(url)) urls.add(url.toLowerCase());
    }
    // CLI only. Pass a verified basename, never a caller-supplied path, to
    // execd. API messages already carry the original IM attachment.
    if (attachmentsDir && !forwarded && parseImSenderId(item.senderId) !== null && Array.isArray(item.payload.attachments)) {
      const root = safeRealpath(attachmentsDir);
      for (const entry of item.payload.attachments) {
        const att = asObj(entry);
        const local = nonEmpty(att?.localPath);
        if (!root || !local || att?.kind !== 'image' || !path.isAbsolute(local)) continue;
        if (path.dirname(local) !== attachmentsDir && safeRealpath(path.dirname(local)) !== root) continue;
        const url = '/api/attachments/' + encodeURIComponent(path.basename(local));
        if (resolveAttachmentUrlToLocalPath(url, root) === path.join(root, path.basename(local))) urls.add(url);
      }
    }
    if (!forwarded) continue;
    // ctx delegate writes goal, ctx post writes body. Do not scan metadata,
    // remote URLs, arbitrary file paths, quoted replies or stripped review text.
    const raw = nonEmpty(goal) ?? nonEmpty(text) ?? nonEmpty(body) ?? nonEmpty(message);
    if (!raw) continue;
    for (const url of forwardedUrls(raw, uploadsDir, attachmentsDir)) urls.add(url);
  }
  if (uploadsDir) for (const videoUrl of inboxVideoUrls(items, actor, uploadsDir)) {
    for (const frameUrl of readVideoFrameManifest(uploadsDir, videoUrl.slice('/api/files/'.length))) urls.add(frameUrl);
  }
  return [...urls];
}

export function inboxVideoUrls(items: readonly ImageInbox[], actor?: Recipient, uploadsDir?: string): string[] {
  if (!uploadsDir) return [];
  const urls = new Set<string>();
  for (const item of items) {
    const forwarded = fromParent(item, actor);
    if (!forwarded && !isOwnerInboxMessage(item)) continue;
    const payloadFiles = [item.payload.files, item.payload.attachments].flatMap((entries) => Array.isArray(entries) ? entries : [])
      .map((entry) => nonEmpty(typeof entry === 'string' ? entry : asObj(entry)?.url)).filter((url): url is string => !!url);
    for (const url of payloadFiles) if (/^\/api\/files\/[a-zA-Z0-9_-]{1,128}$/.test(url)) urls.add(url);
    if (forwarded) {
      const raw = nonEmpty(item.payload.goal) ?? nonEmpty(item.payload.text) ?? nonEmpty(item.payload.body) ?? nonEmpty(item.payload.message);
      if (raw) for (const url of forwardedVideoUrls(raw)) urls.add(url);
    }
  }
  return [...urls].filter((url) => {
    const resolved = resolveVideoUpload(url, uploadsDir);
    return !!resolved && isVideoUpload(resolved.localPath, resolved.name);
  });
}

export async function prewarmInboxVideoKeyframes(items: readonly ImageInbox[], actor?: Recipient, uploadsDir?: string): Promise<void> {
  if (!uploadsDir) return;
  await Promise.all(inboxVideoUrls(items, actor, uploadsDir).map(async (url) => {
    const resolved = resolveVideoUpload(url, uploadsDir);
    if (resolved) await extractVideoKeyframes(resolved.localPath, uploadsDir, url.slice('/api/files/'.length));
  }));
}

// Only promote verified upload URLs. Never copy localPath, dataUrl or base64
// fields from an images entry.
export function resolveInboxAttachments(
  item: ImageInbox,
  opts: Pick<FormatAgyInboxPromptOptions, 'dbPath' | 'env' | 'actor'>,
): ModelImageAttachment[] | undefined {
  const { attachments } = item.payload;
  const existing: ModelImageAttachment[] | undefined = Array.isArray(attachments) ? attachments : undefined;
  const uploadsDir = resolveUploadDir(opts);
  const attachmentsDir = resolveAttachmentsDir(opts);
  const urls = inboxImageUrls([item], opts.actor, uploadsDir, attachmentsDir || undefined);
  const realAttachmentsDir = attachmentsDir ? safeRealpath(attachmentsDir) : null;
  const result = [...(existing ?? [])];
  const seen = new Set<string>();
  for (const a of result) {
    if (!a?.localPath) continue;
    seen.add(a.localPath);
    const real = safeRealpath(a.localPath);
    if (real) seen.add(real);
  }
  for (const url of urls) {
    const localPath = resolveUpload(url, uploadsDir)?.localPath
      ?? (realAttachmentsDir ? resolveAttachmentUrlToLocalPath(url, realAttachmentsDir) : null);
    if (!localPath || seen.has(localPath)) continue;
    seen.add(localPath);
    result.push({ type: 'image', localPath });
  }
  if (!urls.length && result.length === (existing?.length ?? 0)) return existing;
  return result;
}
