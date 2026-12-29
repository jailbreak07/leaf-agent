import fs from 'node:fs';
import path from 'node:path';
import { inboxCondition, inboxConditionWarning } from './node-inbox.ts';
import { assertNotProdResourceInTest, isProductionResourcePath } from './test-guard.ts';
import { resolveUpload, resolveAttachmentUrlToLocalPath, validateAttachmentLocalPath } from './upload-paths.ts';
import { isSameOrWithinDir } from './workspace-path-policy.ts';

interface AttachmentOptions {
  uploadsDir?: string;
  attachmentsDir?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  screenImages?: boolean;
}

const nonEmpty = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
const asObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;

// Project only display fields across issue.show. Never pass through arbitrary
// payload properties (notably localPath, base64 or dataUrl).
export function inboxUploadRefs(payload: Record<string, unknown>) {
  const fields: Record<string, { url: string; name?: string }[]> = {};
  for (const key of ['images', 'files', 'attachments']) {
    const entries = payload[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const obj = asObj(entry);
      const url = nonEmpty(typeof entry === 'string' ? entry : obj?.url);
      if (!url || !/^\/api\/(?:images|files|attachments)\//.test(url)) continue;
      const name = nonEmpty(obj?.name) ?? nonEmpty(obj?.fileName);
      (fields[key] ??= []).push({ url, ...(name ? { name } : {}) });
    }
  }
  return fields;
}

const UPLOAD_URL_RE = /\/api\/(images|files)\/([a-zA-Z0-9_-]{1,128})(?![a-zA-Z0-9_/-])/g;
// Capture the whole URL segment before validation so malformed escapes and separators cannot resolve a prefix.
const ATTACHMENT_URL_RE = /\/api\/attachments\/(?:[^\s()<>`"'?#,，。!！；;、\]]|\([^()\s]*\))+/g;
export const ATTACHMENT_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i;

interface StorageOptions {
  dbPath?: string;
  /** Gateway already resolves SQLite URIs and configured data-directory symlinks. */
  dbDir?: string;
  env?: NodeJS.ProcessEnv;
}

function resolveDbDir(dbPath: string | undefined, env: NodeJS.ProcessEnv): string {
  const rawDb = dbPath || env.LEAF_STATE_DB?.trim() || '';
  if (rawDb && rawDb !== ':memory:' && !rawDb.startsWith('file:')) return path.dirname(path.resolve(rawDb));
  return env.LEAF_DATA_DIR?.trim() ? path.resolve(env.LEAF_DATA_DIR.trim()) : '';
}

function matchesInstance(dir: string, dbPath: string, dbDir: string, env: NodeJS.ProcessEnv): boolean {
  // Even a child that replaced STATE_DB and DATA_DIR together may still
  // have inherited the host's two file stores.
  if (isProductionResourcePath(dir, 'data_dir')) return isProductionResourcePath(dbPath, 'db');
  // Runner/ctx can supply a dedicated env with custom sandbox read roots.
  if (env !== process.env) return true;
  if (dbDir && isSameOrWithinDir(path.resolve(dir), dbDir)) return true;
  const state = env.LEAF_STATE_DB?.trim();
  if (state) return path.resolve(state) === path.resolve(dbPath);
  const data = env.LEAF_DATA_DIR?.trim();
  return !!data && path.resolve(data) === dbDir;
}

function resolveStorageDir(
  name: 'uploads' | 'attachments',
  explicit: string | undefined,
  { dbPath, dbDir, env = process.env }: StorageOptions,
): string {
  let dir = explicit?.trim();
  if (!dir) {
    const db = dbPath?.trim();
    const base = dbDir ?? resolveDbDir(db, env);
    const configured = (name === 'uploads' ? env.LEAF_UPLOADS_DIR : env.LEAF_ATTACHMENTS_DIR)?.trim();
    dir = configured && (!db || matchesInstance(configured, db, base, env))
      ? configured
      : base && path.join(base, name);
  }
  if (!dir) return '';
  const resolved = path.resolve(dir);
  if (dir !== resolved) assertNotProdResourceInTest(dir, 'data_dir', env);
  assertNotProdResourceInTest(resolved, 'data_dir', env);
  return resolved;
}

export function resolveUploadDir(opts: StorageOptions & { uploadsDir?: string } = {}): string {
  return resolveStorageDir('uploads', opts.uploadsDir, opts);
}

export function resolveAttachmentsDir(opts: StorageOptions & { attachmentsDir?: string } = {}): string {
  return resolveStorageDir('attachments', opts.attachmentsDir, opts);
}

export function formatInboxAttachmentLines(
  payload: Record<string, unknown>,
  expandedText: string,
  opts?: AttachmentOptions,
): string[] {
  if (!expandedText.includes('/api/') && ![payload.attachments, payload.images, payload.files].some(v => Array.isArray(v) && v.length)) return [];
  const uploadsDir = resolveUploadDir(opts);
  const attachmentsDir = resolveAttachmentsDir(opts);
  // ctx can show a stored rendition. Turn prompts retain the original path
  // until the driver checks the sandbox policy and authorizes a replacement.
  const use = opts?.screenImages && !(opts.env ?? process.env).LEAF_SANDBOX_DENY_READ?.trim() ? 'screen' : 'original';
  let realAttachmentsDir = '';
  const allowedRealRoots: string[] = [];
  for (const root of [uploadsDir, attachmentsDir]) {
    if (!root) continue;
    try {
      const realRoot = fs.realpathSync(root);
      if (root === attachmentsDir) realAttachmentsDir = realRoot;
      if (!allowedRealRoots.includes(realRoot)) allowedRealRoots.push(realRoot);
    } catch { /* root does not exist yet */ }
  }
  const lines: string[] = [];
  const seenPaths = new Set<string>();
  const addEntry = (kind: string, name: string | null, localPath: string | null, originalPath?: string) => {
    if (!localPath) return;
    const cleanPath = localPath.replace(/[\r\n]/g, '');
    const cleanOrig = originalPath?.replace(/[\r\n]/g, '');
    if (!cleanPath || seenPaths.has(cleanPath) || expandedText.includes(cleanPath) || (cleanOrig && expandedText.includes(cleanOrig))) return;
    seenPaths.add(cleanPath);
    const label = (name || path.basename(cleanPath)).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 255) || 'attachment';
    lines.push(`[${kind}: ${label}] (${cleanPath})`);
  };
  const resolveAnyApiUrl = (url: string) => {
    const upload = resolveUpload(url, uploadsDir, use);
    if (upload) return upload;
    const localPath = resolveAttachmentUrlToLocalPath(url, realAttachmentsDir);
    return localPath ? { localPath, name: path.basename(localPath) } : null;
  };
  const visitList = (raw: unknown, defaultKind: 'image' | 'file', allowDirectPath: boolean) => {
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      if (typeof entry === 'string') {
        const resolved = resolveAnyApiUrl(entry.trim());
        const kind = entry.trim().startsWith('/api/attachments/') && resolved && ATTACHMENT_IMAGE_EXT_RE.test(resolved.localPath) ? 'image' : defaultKind;
        if (resolved) addEntry(kind, resolved.name, resolved.localPath);
        continue;
      }
      const rec = asObj(entry);
      if (!rec) continue;
      const rawKind = nonEmpty(rec.kind) ?? nonEmpty(rec.type);
      const name = nonEmpty(rec.name) ?? nonEmpty(rec.fileName);
      if (allowDirectPath) {
        const directPath = nonEmpty(rec.localPath) ?? nonEmpty(rec.filePath) ?? nonEmpty(rec.path);
        if (directPath) {
          const validated = validateAttachmentLocalPath(directPath, allowedRealRoots);
          if (validated) {
            const kind = rawKind === 'image' || rawKind === 'file' ? rawKind : defaultKind;
            addEntry(kind, name, validated, directPath);
            continue;
          }
        }
      }
      const url = nonEmpty(rec.url);
      if (url) {
        const resolved = resolveAnyApiUrl(url);
        if (resolved) {
          const inferred = url.startsWith('/api/attachments/') && ATTACHMENT_IMAGE_EXT_RE.test(resolved.localPath) ? 'image' : defaultKind;
          addEntry(rawKind === 'image' || rawKind === 'file' ? rawKind : inferred, name ?? resolved.name, resolved.localPath);
        }
      }
    }
  };
  visitList(payload.attachments, 'file', true);
  visitList(payload.images, 'image', false);
  visitList(payload.files, 'file', false);
  if (uploadsDir) {
    for (const m of expandedText.matchAll(UPLOAD_URL_RE)) {
      const resolved = resolveUpload(`/api/${m[1]}/${m[2]}`, uploadsDir, use);
      if (resolved) addEntry(m[1] === 'images' ? 'image' : 'file', resolved.name, resolved.localPath);
    }
  }
  if (realAttachmentsDir) {
    for (const m of expandedText.matchAll(ATTACHMENT_URL_RE)) {
      const resolved = resolveAttachmentUrlToLocalPath(m[0], realAttachmentsDir);
      if (resolved) addEntry(ATTACHMENT_IMAGE_EXT_RE.test(resolved) ? 'image' : 'file', path.basename(resolved), resolved);
    }
  }
  return lines;
}

export function formatInboxBody(
  payload: Record<string, unknown>,
  expandedText: string,
  opts?: AttachmentOptions,
): string {
  const lines = formatInboxAttachmentLines(payload, expandedText, opts);
  const warning = inboxConditionWarning(inboxCondition(payload));
  const body = warning ? `${warning}\n${expandedText}` : expandedText;
  return lines.length ? [body, ...lines].join('\n') : body;
}
