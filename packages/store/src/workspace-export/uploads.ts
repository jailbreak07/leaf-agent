import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  inboxUploadRefs,
  isPortableAttachmentName,
  isSafeLegacyAttachmentName,
  parseAttachmentDownloadUrl,
  portableUploadKey,
  readFileSafelyForUpload,
  resolveAttachmentUrlToLocalPath,
  resolveUpload,
  SCREEN_IMAGE_SUFFIX,
  sniffImageMagicMime,
  UploadSecurityError,
  validateAttachmentLocalPath,
} from '../../../platform/src/index.ts';
import { clean } from './redaction.ts';
import {
  MAX_FILE_BYTES,
  portableCollisionKey,
  resolveRealDirectoryOrNull,
  samePlatformPath,
  type UploadRef,
} from './report-paths.ts';

// Capture whole segments, including unsupported names, before validation.
const textUpload = /(?:^|[\s(<])(\/api\/(?:files|images|attachments)\/[^\s)>\]]+)(?=$|[\s)>\]])/gu;
const PORTABLE_BACKUP_IMAGE_EXT_RE = /^\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;
const IMAGE_UPLOAD_LOCAL_EXT_RE = /^([a-f0-9]{64})\.(?:png|jpe?g|gif|webp|bmp|avif|bin)$/i;
const FILE_UPLOAD_LOCAL_EXT_RE = /^([\w-]{1,128})\.[a-z0-9]{1,12}$/i;

export function disambiguateCaseCollidingUploadUrl(url: string, claimedLower: Set<string>): string {
  const original = portableUploadKey(url);
  const lower = original
    ? portableCollisionKey(`${original.kind}/${original.id}`)
    : portableCollisionKey(url);
  if (!claimedLower.has(lower)) {
    claimedLower.add(lower);
    return url;
  }
  const parsed = portableUploadKey(url);
  if (!parsed || parsed.kind === 'images') {
    claimedLower.add(lower);
    return url;
  }
  const ext = parsed.kind === 'attachments' ? path.posix.extname(parsed.id) : '';
  const stem = ext ? parsed.id.slice(0, -ext.length) : parsed.id;
  const maxIdLen = parsed.kind === 'files' ? 128 : 200;
  for (let n = 1; ; n++) {
    const suffix = `-${n}${ext}`;
    const trimmedStem =
      stem.length + suffix.length <= maxIdLen ? stem : stem.slice(0, Math.max(1, maxIdLen - suffix.length));
    const key = portableUploadKey(`/api/${parsed.kind}/${encodeURIComponent(trimmedStem + suffix)}`);
    if (!key) throw new Error('Invalid workspace backup upload URL');
    const candLower = portableCollisionKey(`${key.kind}/${key.id}`);
    if (claimedLower.has(candLower)) continue;
    claimedLower.add(candLower);
    return key.url;
  }
}

export function rewriteRowUploadUrls(row: Record<string, unknown>, renamedUploads: ReadonlyMap<string, string>): void {
  if (!renamedUploads.size) return;
  for (const key of ['text', 'summary', 'content', 'body', 'result']) {
    const field = row[key];
    if (typeof field !== 'string' || !field.includes('/api/')) continue;
    let pos = 0;
    let rewritten = '';
    for (const match of field.matchAll(textUpload)) {
      const rawUrl = match[1]!;
      const canonical = portableUploadKey(rawUrl)?.url ?? rawUrl;
      const mapped = renamedUploads.get(canonical) ?? renamedUploads.get(rawUrl);
      if (mapped && mapped !== rawUrl) {
        const end = match.index + match[0].length;
        rewritten += field.slice(pos, end - rawUrl.length) + mapped;
        pos = end;
      }
    }
    if (pos) row[key] = rewritten + field.slice(pos);
  }
}

// Use the same portable file key for a live IM download and a legacy localPath.
function imFileRef(id: string, sha256?: string, name?: string, legacyNonPortable = false): UploadRef {
  return {
    url: '/api/files/im-' + createHash('sha256').update(id + '\0' + (sha256 ?? '')).digest('hex'),
    ...(legacyNonPortable
      ? { legacyDiskName: id }
      : { source: '/api/attachments/' + encodeURIComponent(id) }),
    ...(name ? { name: path.win32.basename(name).slice(0, 255) } : {}),
    sha256,
  };
}

function uploadRef(url: string, name?: string): UploadRef | null {
  const download = parseAttachmentDownloadUrl(url);
  if (!download) return { url };
  return clean(download.id) === download.id ? imFileRef(download.id, download.sha256, name) : null;
}

function managedUploadRefFromLocalPath(
  local: string,
  entry: Record<string, unknown>,
  uploads: string,
  realUploads: string | null,
): UploadRef | null {
  const base = path.basename(local);
  // The stored path may use a symlinked parent even after the configured
  // root was canonicalized. Keep the leaf lexical for the guarded read.
  const parent = path.dirname(local);
  if (local.split(/[\\/]/).includes('..') || !samePlatformPath(path.join(parent, base), local)) return null;
  const realParent = realUploads ? resolveRealDirectoryOrNull(parent) : null;
  const matchesManagedPath = (subdir: 'images' | 'files'): boolean =>
    Boolean(uploads && samePlatformPath(local, path.join(uploads, subdir, base))) ||
    Boolean(realUploads && samePlatformPath(local, path.join(realUploads, subdir, base))) ||
    Boolean(realUploads && realParent && samePlatformPath(realParent, path.join(realUploads, subdir)));
  if (matchesManagedPath('images')) {
    let stem: string | null = null;
    if (base.toLowerCase().endsWith(SCREEN_IMAGE_SUFFIX)) {
      stem = base.slice(0, -SCREEN_IMAGE_SUFFIX.length);
    } else {
      const m = IMAGE_UPLOAD_LOCAL_EXT_RE.exec(base);
      if (m) stem = m[1]!;
    }
    if (!stem) return null;
    const key = portableUploadKey('/api/images/' + stem);
    if (!key || clean(key.id) !== key.id) return null;
    return { url: key.url };
  }

  if (matchesManagedPath('files')) {
    const m = FILE_UPLOAD_LOCAL_EXT_RE.exec(base);
    if (!m) return null;
    const key = portableUploadKey('/api/files/' + m[1]!);
    if (!key || clean(key.id) !== key.id) return null;
    const rawName =
      typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : typeof entry.fileName === 'string' && entry.fileName.trim()
          ? entry.fileName.trim()
          : undefined;
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256 : undefined;
    return {
      url: key.url,
      ...(rawName ? { name: path.win32.basename(rawName).slice(0, 255) } : {}),
      ...(sha256 ? { sha256 } : {}),
    };
  }

  return null;
}

export function* referencedUploads(
  row: Record<string, unknown>,
  payload: unknown,
  legacy: string,
  realLegacy: string | null,
  uploads: string,
  realUploads: string | null,
): Generator<UploadRef | null> {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const message = payload as Record<string, unknown>;
    for (const entries of Object.values(inboxUploadRefs(message))) {
      for (const { url, name } of entries) yield uploadRef(url, name);
    }
    const nestedMeta =
      message.inboxPayloadMeta && typeof message.inboxPayloadMeta === 'object' && !Array.isArray(message.inboxPayloadMeta)
        ? (message.inboxPayloadMeta as Record<string, unknown>)
        : null;
    if (nestedMeta) {
      for (const entries of Object.values(inboxUploadRefs(nestedMeta))) {
        for (const { url, name } of entries) yield uploadRef(url, name);
      }
    }
    // Older Feishu messages and API turn message attachments can supply only a
    // localPath. Project only direct children of the configured uploads/legacy
    // stores by validated basename, never opening an arbitrary supplied path.
    const seenLocalPaths = new Set<string>();
    const visitLocalAttachments = function* (entries: unknown, skipSeen: boolean): Generator<UploadRef | null> {
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const local = rec.localPath;
        if (typeof local !== 'string' || !local || portableUploadKey(rec.url) || parseAttachmentDownloadUrl(rec.url)) continue;
        if (skipSeen && seenLocalPaths.has(local)) continue;
        seenLocalPaths.add(local);
        const managedRef = managedUploadRefFromLocalPath(local, rec, uploads, realUploads);
        if (managedRef) {
          if (typeof row.text === 'string') row.text = row.text.replaceAll('] (' + local + ')', '](' + managedRef.url + ')');
          yield managedRef;
          continue;
        }
        const id = path.basename(local);
        const parentDir = path.dirname(local);
        const realParentDir =
          realLegacy && !local.split(/[\\/]/).includes('..') && samePlatformPath(path.join(parentDir, id), local)
            ? resolveRealDirectoryOrNull(parentDir)
            : null;
        const matchesLegacyRoot =
          Boolean(legacy && samePlatformPath(local, path.join(legacy, id))) ||
          Boolean(realLegacy && samePlatformPath(local, path.join(realLegacy, id))) ||
          Boolean(realLegacy && realParentDir && samePlatformPath(realParentDir, realLegacy));
        const portable = isPortableAttachmentName(id);
        if (!matchesLegacyRoot || (!portable && !isSafeLegacyAttachmentName(id)) || clean(id) !== id) {
          yield null;
          continue;
        }
        const sha256 = typeof rec.sha256 === 'string' ? rec.sha256 : undefined;
        const displayName = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
        if (rec.kind === 'image' || rec.type === 'image') {
          if (portable) {
            const source = '/api/attachments/' + encodeURIComponent(id);
            if (typeof row.text === 'string') row.text = row.text.replaceAll('] (' + local + ')', '](' + source + ')');
            yield { url: source, ...(displayName ? { name: path.win32.basename(displayName).slice(0, 255) } : {}), sha256 };
          } else {
            const rawExt = path.extname(id).toLowerCase();
            if (!PORTABLE_BACKUP_IMAGE_EXT_RE.test(rawExt)) {
              yield null;
              continue;
            }
            const normExt = rawExt === '.jpeg' ? '.jpg' : rawExt;
            const portableId = 'im-' + createHash('sha256').update(id + '\0' + (sha256 ?? '')).digest('hex').slice(0, 32) + normExt;
            const portableUrl = '/api/attachments/' + portableId;
            if (typeof row.text === 'string') row.text = row.text.replaceAll('] (' + local + ')', '](' + portableUrl + ')');
            yield {
              url: portableUrl,
              legacyDiskName: id,
              ...(displayName ? { name: path.win32.basename(displayName).slice(0, 255) } : {}),
              sha256,
            };
          }
        } else {
          const ref = imFileRef(id, sha256, displayName, !portable);
          if (typeof row.text === 'string') row.text = row.text.replaceAll('] (' + local + ')', '](' + ref.url + ')');
          yield ref;
        }
      }
    };
    yield* visitLocalAttachments(message.attachments, false);
    if (nestedMeta) yield* visitLocalAttachments(nestedMeta.attachments, true);
  }
  // A message may have only Markdown. Rewrite links even in those rows.
  for (const key of ['text', 'summary', 'content', 'body', 'result']) {
    const field = row[key];
    if (typeof field !== 'string') continue;
    let pos = 0, rewritten = '';
    for (const match of field.matchAll(textUpload)) {
      const url = match[1]!;
      const ref = uploadRef(url);
      if (ref?.source) {
        const end = match.index + match[0].length;
        rewritten += field.slice(pos, end - url.length) + ref.url;
        pos = end;
      }
      yield ref;
    }
    if (pos) row[key] = rewritten + field.slice(pos);
  }
}

export function readAttachment(ref: UploadRef, uploads: string, legacy: string): {
  name?: string;
  buffer?: Buffer;
  omitted?: string;
} {
  try {
    const lookupUrl = ref.lookupUrl ?? ref.url;
    const legacyImage = lookupUrl.startsWith('/api/attachments/');
    const source = ref.source ?? (legacyImage ? lookupUrl : null);
    const configuredRoot = ref.legacyDiskName || source ? legacy : uploads;
    const realRoot = resolveRealDirectoryOrNull(configuredRoot);
    if (!realRoot) return { omitted: 'unavailable' };
    let file: string | null | undefined;
    let uploadName: string | undefined;
    if (ref.legacyDiskName) {
      if (isSafeLegacyAttachmentName(ref.legacyDiskName)) {
        const candidate = path.resolve(realRoot, ref.legacyDiskName);
        if (samePlatformPath(path.dirname(candidate), realRoot)) {
          file = validateAttachmentLocalPath(candidate, [realRoot]);
        }
      }
    } else if (source) {
      file = resolveAttachmentUrlToLocalPath(source, realRoot);
    } else {
      const upload = resolveUpload(lookupUrl, realRoot);
      file = upload?.localPath;
      uploadName = upload?.name;
    }
    if (!file) return { omitted: 'unavailable' };
    const { buffer } = readFileSafelyForUpload(file, {
      allowRoots: [realRoot], maxBytes: MAX_FILE_BYTES,
    });
    if ((legacyImage || lookupUrl.startsWith('/api/images/')) && !sniffImageMagicMime(buffer)) return { omitted: 'unsupported' };
    return { name: clean(ref.name || uploadName || path.basename(file)), buffer };
  } catch (err) {
    if (err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE') {
      return { omitted: 'file_limit' };
    }
    return { omitted: 'unavailable' };
  }
}
