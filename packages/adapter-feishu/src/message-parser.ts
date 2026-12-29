import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImAttachment } from '../../gateway/src/index.ts';
import {
  isRelativeDeliverablePath,
  resolveRelativeDeliverablePath,
} from '../../platform/src/deliverables-paths.ts';
import { sniffImageMagicMime } from '../../platform/src/model-image.ts';
import {
  isForbiddenUploadRootPath,
  validateSafeUploadPath,
} from '../../platform/src/security-policy.ts';
import { parseAttachmentDownloadUrl } from '../../platform/src/upload-paths.ts';
import {
  findBalancedBracketCloses,
  findFencedCodeLines,
  findInlineCodeSpans,
  normalizeLineEndings,
} from '../../platform/src/markdown-spans.ts';
import type { FeishuApiMessageItem, FeishuBotIdentity, FeishuResourceRef } from './types.ts';

function unwrapPostObject(contentObj: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(contentObj.content)) {
    return contentObj;
  }
  // Feishu webhook post payloads may wrap content under locale keys (zh_cn / en_us / ja_jp)
  for (const key of ['zh_cn', 'en_us', 'ja_jp']) {
    const sub = contentObj[key];
    if (sub && typeof sub === 'object' && Array.isArray((sub as Record<string, unknown>).content)) {
      return sub as Record<string, unknown>;
    }
  }
  for (const val of Object.values(contentObj)) {
    if (val && typeof val === 'object' && Array.isArray((val as Record<string, unknown>).content)) {
      return val as Record<string, unknown>;
    }
  }
  return contentObj;
}

function postImageKey(node: Record<string, unknown>): string {
  return node.tag === 'img' && typeof node.image_key === 'string' ? node.image_key.trim() : '';
}

function postMediaNode(node: Record<string, unknown>): { fileKey: string; fileName?: string } | null {
  if (node.tag !== 'media') return null;
  const fileKey = typeof node.file_key === 'string' ? node.file_key.trim() : '';
  if (!fileKey) return null;
  const fileName = typeof node.file_name === 'string' && node.file_name.trim() ? node.file_name.trim() : undefined;
  return { fileKey, fileName };
}

function extractPostText(
  contentObj: Record<string, unknown>,
  botIdentity?: FeishuBotIdentity,
  inlineImages?: Map<string, ImAttachment>,
  imagePlaceholder?: string,
  opts?: { omitMediaPlaceholders?: boolean },
): string {
  const postObj = unwrapPostObject(contentObj);
  // A post may already link the saved image/media, even in a later paragraph.
  const original = inlineImages?.size ? extractPostText(postObj, botIdentity) : '';
  const consumedMediaKeys = new Set<string>();
  const lines: string[] = [];
  if (typeof postObj.title === 'string' && postObj.title.trim()) {
    lines.push(postObj.title.trim());
  }
  const blocks = Array.isArray(postObj.content) ? postObj.content : [];
  for (const para of blocks) {
    if (!Array.isArray(para)) continue;
    const segs: string[] = [];
    for (const node of para) {
      if (node && typeof node === 'object') {
        const rec = node as Record<string, unknown>;
        const imageKey = postImageKey(rec);
        if (imageKey) {
          const image = inlineImages?.get(imageKey);
          if (image) {
            inlineImages?.delete(imageKey);
            const { line, url } = formatAttachment(image);
            if (!url || !original.includes(url)) segs.push(line);
          } else if (imagePlaceholder) {
            segs.push(imagePlaceholder);
          }
          continue;
        }
        if (rec.tag === 'media') {
          if (opts?.omitMediaPlaceholders) {
            continue;
          }
          const mediaKey = typeof rec.file_key === 'string' ? rec.file_key.trim() : '';
          const mediaName = typeof rec.file_name === 'string' ? rec.file_name.trim() : '';
          const media = mediaKey ? inlineImages?.get(mediaKey) : undefined;
          if (media) {
            inlineImages?.delete(mediaKey);
            consumedMediaKeys.add(mediaKey);
            const { line, url } = formatAttachment(media);
            if (!url || !original.includes(url)) segs.push(line);
          } else if (!mediaKey || !consumedMediaKeys.has(mediaKey)) {
            segs.push(mediaName ? `[视频: ${mediaName}]` : '[视频]');
          }
          continue;
        }
        if (rec.tag === 'at') {
          const atUserId = typeof rec.user_id === 'string' ? rec.user_id.trim() : '';
          const atName = typeof rec.user_name === 'string' ? rec.user_name.trim() : '';
          const isBotAt = isPostAtNodeBot(rec, botIdentity);
          if (!isBotAt) {
            if (atName) segs.push(`@${atName}`);
            else if (atUserId === 'all') segs.push('@all');
          }
          continue;
        }
        const href = rec.tag === 'a' && typeof rec.href === 'string' ? rec.href.trim() : '';
        if (href) {
          const label = typeof rec.text === 'string' ? rec.text.trim() : '';
          segs.push(label && label !== href ? `[${label}](${href})` : `<${href}>`);
        } else if (typeof rec.text === 'string') {
          segs.push(rec.text);
        } else if (typeof rec.href === 'string') {
          segs.push(rec.href);
        }
      }
    }
    if (segs.length > 0) {
      lines.push(segs.join(''));
    }
  }
  return lines.join('\n').trim();
}

export function extractFeishuResources(
  messageType: string,
  rawContent: string,
): FeishuResourceRef[] {
  const refs: FeishuResourceRef[] = [];
  const seenKeys = new Set<string>();
  const add = (ref: FeishuResourceRef) => {
    if (!ref.fileKey || seenKeys.has(`${ref.type}:${ref.fileKey}`)) return;
    seenKeys.add(`${ref.type}:${ref.fileKey}`);
    refs.push(ref);
  };

  let contentObj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawContent);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return refs;
    contentObj = parsed as Record<string, unknown>;
  } catch {
    return refs;
  }

  if (messageType === 'image') {
    if (typeof contentObj.image_key === 'string' && contentObj.image_key.trim()) {
      add({ type: 'image', fileKey: contentObj.image_key.trim() });
    }
    return refs;
  }

  if (messageType === 'file' || messageType === 'media' || messageType === 'audio') {
    if (typeof contentObj.file_key === 'string' && contentObj.file_key.trim()) {
      add({
        type: 'file',
        fileKey: contentObj.file_key.trim(),
        fileName:
          typeof contentObj.file_name === 'string' && contentObj.file_name.trim()
            ? contentObj.file_name.trim()
            : undefined,
      });
    }
    return refs;
  }

  if (messageType === 'post') {
    const postObj = unwrapPostObject(contentObj);
    const blocks = Array.isArray(postObj.content) ? postObj.content : [];
    for (const para of blocks) {
      if (!Array.isArray(para)) continue;
      for (const node of para) {
        if (!node || typeof node !== 'object') continue;
        const rec = node as Record<string, unknown>;
        const imageKey = postImageKey(rec);
        if (imageKey) {
          add({ type: 'image', fileKey: imageKey });
          continue;
        }
        const media = postMediaNode(rec);
        if (media) {
          add({ type: 'file', fileKey: media.fileKey, fileName: media.fileName });
        }
      }
    }
  }

  return refs;
}

export { sniffImageMagicMime };

const VALID_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

const GENERIC_BINARY_MIMES = new Set([
  'application/octet-stream',
  'binary/octet-stream',
  'application/download',
  'application/force-download',
]);

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.opus': 'audio/opus',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
};

const MIME_TO_DISK_EXT: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
  'text/csv': '.csv',
  'text/markdown': '.md',
  'application/zip': '.zip',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/opus': '.opus',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/aac': '.aac',
  'audio/webm': '.webm',
};

function sniffHeifOrAvifMagicMime(buf: Buffer): 'image/heic' | 'image/heif' | 'image/avif' | null {
  if (buf.length < 12 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') return null;
  const declared = buf.readUInt32BE(0);
  const end = Math.min(declared >= 12 ? declared : buf.length, buf.length, 64);
  let foundHeif = false;
  for (let off = 8; off + 4 <= end; off += off === 8 ? 8 : 4) {
    const brand = buf.subarray(off, off + 4).toString('ascii').toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'heic' || brand === 'heix' || brand === 'hevc' || brand === 'hevx') return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1') foundHeif = true;
  }
  return foundHeif ? 'image/heif' : null;
}

function sniffMediaMagicMime(buf: Buffer): 'audio/ogg' | 'video/quicktime' | 'video/mp4' | null {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    if (sniffHeifOrAvifMagicMime(buf)) return null;
    return buf.subarray(8, 12).toString('ascii') === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}

export function sniffMimeType(
  buf: Buffer,
  headerContentType: string | null,
  kind: 'image' | 'file',
  fileName?: string,
): string {
  const rawHeader = headerContentType?.split(';')[0]?.trim().toLowerCase() ?? '';
  const cleanHeader = VALID_MIME_RE.test(rawHeader) ? rawHeader : '';
  const magicImg = sniffImageMagicMime(buf) ?? sniffHeifOrAvifMagicMime(buf);
  if (magicImg && (!cleanHeader || GENERIC_BINARY_MIMES.has(cleanHeader) || cleanHeader.startsWith('image/'))) {
    return magicImg;
  }
  if (cleanHeader && !GENERIC_BINARY_MIMES.has(cleanHeader)) {
    return cleanHeader;
  }
  if (magicImg) return magicImg;
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') {
    return 'application/pdf';
  }
  if (fileName) {
    const ext = path.extname(fileName).toLowerCase();
    if (Object.hasOwn(EXT_TO_MIME, ext)) return EXT_TO_MIME[ext]!;
  }
  const magicMedia = sniffMediaMagicMime(buf);
  if (magicMedia) return magicMedia;
  return kind === 'image' ? 'image/png' : 'application/octet-stream';
}

export function extensionForMime(mimeType: string, buf?: Buffer): string {
  const clean = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (clean && Object.hasOwn(MIME_TO_DISK_EXT, clean)) return MIME_TO_DISK_EXT[clean]!;
  if (buf) {
    const magicImg = sniffImageMagicMime(buf) ?? sniffHeifOrAvifMagicMime(buf);
    if (magicImg && Object.hasOwn(MIME_TO_DISK_EXT, magicImg)) return MIME_TO_DISK_EXT[magicImg]!;
    if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') return '.pdf';
    const magicMedia = sniffMediaMagicMime(buf);
    if (magicMedia && Object.hasOwn(MIME_TO_DISK_EXT, magicMedia)) return MIME_TO_DISK_EXT[magicMedia]!;
  }
  return '.bin';
}

const MAX_FILE_TOKEN_CHARS = 80;
const MAX_FILE_TOKEN_UTF8_BYTES = 160;

function truncateUtf8Safe(input: string, maxChars: number, maxBytes: number): string {
  if (input.length <= maxChars && Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  let out = '';
  let chars = 0;
  let bytes = 0;
  for (const ch of input) {
    const chChars = ch.length;
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (chars + chChars > maxChars || bytes + chBytes > maxBytes) break;
    out += ch;
    chars += chChars;
    bytes += chBytes;
  }
  return out;
}

export function sanitizeFileToken(raw: string): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M}._-]/gu, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^\p{M}+/u, '');
  if (!cleaned) return 'file';
  if (
    cleaned.length <= MAX_FILE_TOKEN_CHARS &&
    Buffer.byteLength(cleaned, 'utf8') <= MAX_FILE_TOKEN_UTF8_BYTES
  ) {
    return cleaned;
  }
  const ext = path.extname(cleaned);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (ext.length > 1 && ext.length <= 16 && extBytes <= 32) {
    const stem = cleaned.slice(0, -ext.length).replace(/\.+$/, '');
    if (stem) {
      const maxStemChars = Math.max(1, MAX_FILE_TOKEN_CHARS - ext.length);
      const maxStemBytes = Math.max(1, MAX_FILE_TOKEN_UTF8_BYTES - extBytes);
      const truncatedStem = truncateUtf8Safe(stem, maxStemChars, maxStemBytes).replace(/\.+$/, '');
      return `${truncatedStem || 'file'}${ext}`;
    }
  }
  return truncateUtf8Safe(cleaned, MAX_FILE_TOKEN_CHARS, MAX_FILE_TOKEN_UTF8_BYTES).replace(/\.+$/, '') || 'file';
}

export interface ResolveAttachmentsDirOptions {
  env?: NodeJS.ProcessEnv;
  dataDir?: string | null;
  homeDir?: string;
}

function isCreatableWritableDir(targetDir: string): boolean {
  try {
    let cur = path.resolve(targetDir);
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
    const st = fs.statSync(cur);
    if (!st.isDirectory()) return false;
    fs.accessSync(cur, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultAttachmentsDir(opts?: ResolveAttachmentsDirOptions): string {
  const env = opts?.env ?? process.env;
  const explicitAttachments = env.LEAF_ATTACHMENTS_DIR?.trim();
  if (explicitAttachments) {
    return path.resolve(explicitAttachments);
  }
  const explicitDataDir = opts?.dataDir?.trim() || env.LEAF_DATA_DIR?.trim();
  if (explicitDataDir) {
    return path.join(path.resolve(explicitDataDir), 'attachments');
  }
  const home =
    opts?.homeDir?.trim() ||
    env.HOME?.trim() ||
    env.USERPROFILE?.trim() ||
    (opts?.env === undefined ? os.homedir() : '');
  if (home) {
    const homeAttachments = path.join(path.resolve(home), '.leaf', 'attachments');
    if (isCreatableWritableDir(homeAttachments)) {
      return homeAttachments;
    }
  }
  const envTmp = opts?.env !== undefined ? (env.TMPDIR?.trim() || env.TMP?.trim() || env.TEMP?.trim()) : undefined;
  const baseTmp = envTmp ? path.resolve(envTmp) : os.tmpdir();
  return path.join(baseTmp, 'leaf-attachments');
}

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface ParsedMentionInfo {
  key: string;
  name: string;
  openId: string;
  userId: string;
  unionId: string;
  appId: string;
  rawId: string;
  hasAnyId: boolean;
}

function parseMentionInfo(raw: unknown): ParsedMentionInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const key = typeof rec.key === 'string' ? rec.key.trim() : '';
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  let openId = '';
  let userId = '';
  let unionId = '';
  let appId = '';
  let rawId = '';

  if (typeof rec.id === 'string') {
    rawId = rec.id.trim();
    const idType = typeof rec.id_type === 'string' ? rec.id_type.trim().toLowerCase() : '';
    if (!idType || idType === 'open_id') openId = rawId;
    else if (idType === 'user_id') userId = rawId;
    else if (idType === 'union_id') unionId = rawId;
    else if (idType === 'app_id') appId = rawId;
  } else if (rec.id && typeof rec.id === 'object' && !Array.isArray(rec.id)) {
    const idObj = rec.id as Record<string, unknown>;
    if (typeof idObj.open_id === 'string') openId = idObj.open_id.trim();
    if (typeof idObj.user_id === 'string') userId = idObj.user_id.trim();
    if (typeof idObj.union_id === 'string') unionId = idObj.union_id.trim();
    if (typeof idObj.app_id === 'string') appId = idObj.app_id.trim();
  }

  const hasAnyId = Boolean(openId || userId || unionId || appId || rawId);
  return { key, name, openId, userId, unionId, appId, rawId, hasAnyId };
}

function isPostAtNodeBot(node: Record<string, unknown>, botIdentity?: FeishuBotIdentity): boolean {
  const userId = typeof node.user_id === 'string' ? node.user_id.trim() : '';
  if (!userId || userId.toLowerCase() === 'all') return false;
  const botOpenId = botIdentity?.botOpenId?.trim() || '';
  const appId = botIdentity?.appId?.trim() || '';
  if (appId && userId === appId) return true;
  if (botOpenId && userId === botOpenId) return true;
  return false;
}

/**
 * Determine whether a Feishu `mentions[]` entry refers to this bot (and never `@_all` or a human colleague).
 */
function isBotMention(mention: unknown, botIdentity?: FeishuBotIdentity): boolean {
  const info = parseMentionInfo(mention);
  if (!info) return false;
  if (info.key.toLowerCase() === '@_all') return false;

  const botOpenId = botIdentity?.botOpenId?.trim() || '';
  const appId = botIdentity?.appId?.trim() || '';
  const botName = botIdentity?.botName?.trim() || '';

  if (appId && (info.appId === appId || info.openId === appId || info.rawId === appId)) {
    return true;
  }

  if (info.hasAnyId) {
    if (botOpenId) {
      return Boolean(info.openId && info.openId === botOpenId);
    }
    // Fail closed when mention carries an ID (colleague or unknown user) and botOpenId is unknown.
    return false;
  }

  // Minimal synthetic fixture without `id`: match explicit botName if known, or bot-like name when botOpenId is unset.
  if (botOpenId) return false;
  if (botName && info.name) {
    return info.name.toLowerCase() === botName.toLowerCase();
  }
  return Boolean(info.name && /\bbot\b|bot$/i.test(info.name));
}

function somePostMention(rawContent: string, matches: (node: Record<string, unknown>) => boolean): boolean {
  try {
    const parsed = JSON.parse(rawContent);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const { content } = unwrapPostObject(parsed);
    if (!Array.isArray(content)) return false;
    return content.some((para) => Array.isArray(para) && para.some(
      (node) => node && typeof node === 'object' && node.tag === 'at' && matches(node),
    ));
  } catch {
    return false;
  }
}

/**
 * Returns true if any mention or post `at` node may need `GET /bot/v3/info` to resolve `botOpenId`.
 */
export function needsBotOpenIdResolution(
  mentions: unknown,
  messageType: string,
  rawContent: string,
  botIdentity?: FeishuBotIdentity,
  ownerOpenId?: string | null,
): boolean {
  if (botIdentity?.botOpenId?.trim()) return false;
  const appId = botIdentity?.appId?.trim() || '';
  const owner = ownerOpenId?.trim() || '';

  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      const info = parseMentionInfo(m);
      if (!info || info.key.toLowerCase() === '@_all') continue;
      if (appId && (info.appId === appId || info.openId === appId || info.rawId === appId)) continue;
      // Feishu Event v2 bot mentions carry `open_id` + `union_id` (`on_*`) without employee `user_id`.
      if (info.openId && !info.userId && (!owner || info.openId !== owner)) {
        return true;
      }
    }
  }

  return messageType === 'post' && somePostMention(rawContent, (node) => {
    const uid = typeof node.user_id === 'string' ? node.user_id.trim() : '';
    return !!uid && uid.toLowerCase() !== 'all' && uid !== owner && uid !== appId;
  });
}

/**
 * Determine whether an inbound message explicitly mentions this bot (via `message.mentions` or `post` `at` nodes).
 */
export function isBotMentionedInMessage(
  mentions: unknown,
  messageType: string,
  rawContent: string,
  botIdentity?: FeishuBotIdentity,
): boolean {
  if (Array.isArray(mentions) && mentions.some((m) => isBotMention(m, botIdentity))) {
    return true;
  }
  return messageType === 'post' && somePostMention(rawContent, (node) => isPostAtNodeBot(node, botIdentity));
}

export function stripMentions(
  text: string,
  mentions: unknown,
  botIdentity?: FeishuBotIdentity,
): string {
  let out = text;
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      const info = parseMentionInfo(m);
      if (!info || !info.key) continue;
      if (isBotMention(m, botIdentity)) {
        const keyRe = new RegExp(`${escapeRegexLiteral(info.key)}[ \\t]*`, 'g');
        out = out.replace(keyRe, '');
      } else if (info.name) {
        out = out.split(info.key).join(`@${info.name}`);
      }
    }
  }
  return out.trim();
}

export function parseFeishuTimestampMs(raw: unknown, fallbackMs: number): number {
  const num =
    typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
  if (!Number.isFinite(num) || num <= 0) return fallbackMs;
  return num < 1e12 ? Math.floor(num * 1000) : Math.floor(num);
}

export function parseFeishuCreateTime(
  raw: unknown,
  fallbackNowMs: number,
): { feishuCreatedAtMs: number | null; receivedAt: number } {
  const num = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
  const feishuCreatedAtMs =
    Number.isFinite(num) && num > 0 ? parseFeishuTimestampMs(raw, fallbackNowMs) : null;
  return { feishuCreatedAtMs, receivedAt: feishuCreatedAtMs ?? fallbackNowMs };
}

export const DEFAULT_QUOTED_CONTEXT_MAX_CHARS = 1200;
export const DEFAULT_MERGE_FORWARD_MAX_ITEMS = 30;
export const DEFAULT_MERGE_FORWARD_MAX_CHARS = 4000;
const MAX_MERGE_FORWARD_DEPTH = 4;
const GENERIC_MERGE_FORWARD_TEXT = 'merged and forwarded message';
const MERGE_FORWARD_UNEXPANDED_FALLBACK = '[合并转发消息（暂无法展开子消息内容）]';

function sliceUnicodeSafe(input: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (input.length <= maxChars) return input;
  let end = maxChars;
  const code = input.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return input.slice(0, Math.max(0, end));
}

function asPlainRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function getItemMessageType(item: FeishuApiMessageItem): string {
  if (typeof item.msg_type === 'string' && item.msg_type.trim()) return item.msg_type.trim();
  if (typeof item.message_type === 'string' && item.message_type.trim()) return item.message_type.trim();
  return 'text';
}

function getItemRawContent(item: FeishuApiMessageItem): string {
  if (typeof item.body?.content === 'string') return item.body.content;
  if (typeof item.content === 'string') return item.content;
  return '{}';
}

function formatSenderLabel(sender: FeishuApiMessageItem['sender']): string | undefined {
  if (!sender || typeof sender !== 'object') return undefined;
  if (typeof sender.name === 'string' && sender.name.trim()) return sender.name.trim();
  const senderType = typeof sender.sender_type === 'string' ? sender.sender_type.trim().toLowerCase() : '';
  const senderId = typeof sender.id === 'string' ? sender.id.trim() : '';
  if (senderType === 'app') return '应用';
  if (senderId) return senderId;
  return undefined;
}

function collectInteractiveCardLines(node: unknown, out: string[], depth = 0): void {
  if (depth > 10 || out.length >= 60 || node == null) return;
  if (Array.isArray(node)) {
    const inlineParts: string[] = [];
    let allInline = node.length > 0;
    for (const entry of node) {
      const rec = asPlainRecord(entry);
      const tag = typeof rec?.tag === 'string' ? rec.tag : '';
      if (tag === 'text' && typeof rec?.text === 'string') {
        inlineParts.push(rec.text);
      } else if (tag === 'a' && typeof rec?.href === 'string') {
        const label = typeof rec.text === 'string' ? rec.text.trim() : '';
        const href = rec.href.trim();
        inlineParts.push(label && label !== href ? `[${label}](${href})` : href);
      } else if (tag === 'at') {
        const name = typeof rec?.user_name === 'string' ? rec.user_name.trim() : '';
        if (name) inlineParts.push(`@${name}`);
      } else if (tag === 'img') {
        inlineParts.push('[图片]');
      } else {
        allInline = false;
        break;
      }
    }
    if (allInline) {
      const joined = inlineParts.join('').trim();
      if (joined) out.push(joined);
      return;
    }
    for (const entry of node) collectInteractiveCardLines(entry, out, depth + 1);
    return;
  }
  const rec = asPlainRecord(node);
  if (!rec) return;

  const tag = typeof rec.tag === 'string' ? rec.tag : '';
  if ((tag === 'plain_text' || tag === 'lark_md' || tag === 'markdown') && typeof rec.content === 'string') {
    const trimmed = rec.content.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (tag === 'text' && typeof rec.text === 'string') {
    const trimmed = rec.text.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (tag === 'img') {
    out.push('[图片]');
    return;
  }
  if (typeof rec.title === 'string' && rec.title.trim()) {
    out.push(rec.title.trim());
  } else if (asPlainRecord(rec.title)) {
    collectInteractiveCardLines(rec.title, out, depth + 1);
  }
  if (asPlainRecord(rec.header)) {
    const hdr = rec.header as Record<string, unknown>;
    collectInteractiveCardLines(hdr.title, out, depth + 1);
    collectInteractiveCardLines(hdr.subtitle, out, depth + 1);
  }
  if (asPlainRecord(rec.text)) {
    collectInteractiveCardLines(rec.text, out, depth + 1);
  }
  if (Array.isArray(rec.fields)) {
    for (const field of rec.fields) {
      const fRec = asPlainRecord(field);
      if (fRec?.text) collectInteractiveCardLines(fRec.text, out, depth + 1);
    }
  }
  if (Array.isArray(rec.elements)) {
    collectInteractiveCardLines(rec.elements, out, depth + 1);
  }
  if (asPlainRecord(rec.body) && Array.isArray((rec.body as Record<string, unknown>).elements)) {
    collectInteractiveCardLines((rec.body as Record<string, unknown>).elements, out, depth + 1);
  }
  if (Array.isArray(rec.columns)) {
    for (const col of rec.columns) {
      const cRec = asPlainRecord(col);
      if (Array.isArray(cRec?.elements)) {
        collectInteractiveCardLines(cRec.elements, out, depth + 1);
      }
    }
  }
}

export function extractInteractiveCardText(contentObj: Record<string, unknown>): string {
  const lines: string[] = [];
  collectInteractiveCardLines(contentObj, lines, 0);
  return lines.join('\n').trim();
}

export function findFeishuMessageItemById(
  items: readonly FeishuApiMessageItem[],
  messageId: string,
): FeishuApiMessageItem | null {
  const targetId = messageId.trim();
  if (!targetId || items.length === 0) return null;
  const exact = items.find((item) => typeof item.message_id === 'string' && item.message_id.trim() === targetId);
  if (exact) return exact;
  if (items.length === 1 && !items[0]?.message_id) return items[0]!;
  return null;
}

export function extractFeishuMessageSummary(
  item: FeishuApiMessageItem,
  opts?: {
    botIdentity?: FeishuBotIdentity;
    inlineImages?: Map<string, ImAttachment>;
    imagePlaceholder?: string;
  },
): string {
  if (item.deleted === true) return '[原消息已撤回]';
  const msgType = getItemMessageType(item);
  const rawContent = getItemRawContent(item);
  const imagePlaceholder = opts?.imagePlaceholder ?? '[图片]';

  let contentObj: Record<string, unknown> | null = null;
  try {
    contentObj = asPlainRecord(JSON.parse(rawContent));
  } catch {
    contentObj = null;
  }

  if (msgType === 'text') {
    const raw = typeof contentObj?.text === 'string' ? contentObj.text : contentObj ? '' : rawContent;
    return stripMentions(raw, item.mentions, opts?.botIdentity);
  }
  if (msgType === 'post') {
    if (!contentObj) return '';
    const postText = extractPostText(contentObj, opts?.botIdentity, opts?.inlineImages, imagePlaceholder);
    return stripMentions(postText, item.mentions, opts?.botIdentity);
  }
  if (msgType === 'interactive') {
    const cardText = contentObj ? extractInteractiveCardText(contentObj) : '';
    return cardText || '[卡片消息]';
  }
  if (msgType === 'image') {
    const imageKey = typeof contentObj?.image_key === 'string' ? contentObj.image_key.trim() : '';
    const downloaded = imageKey ? opts?.inlineImages?.get(imageKey) : undefined;
    if (downloaded) {
      opts?.inlineImages?.delete(imageKey);
      return formatAttachment(downloaded).line;
    }
    return '[图片]';
  }
  if (msgType === 'file') {
    const fileKey = typeof contentObj?.file_key === 'string' ? contentObj.file_key.trim() : '';
    const downloaded = fileKey ? opts?.inlineImages?.get(fileKey) : undefined;
    if (downloaded) {
      opts?.inlineImages?.delete(fileKey);
      return formatAttachment(downloaded).line;
    }
    const fileName = typeof contentObj?.file_name === 'string' ? contentObj.file_name.trim() : '';
    return fileName ? `[文件: ${fileName}]` : '[文件]';
  }
  if (msgType === 'audio') {
    const fileKey = typeof contentObj?.file_key === 'string' ? contentObj.file_key.trim() : '';
    const downloaded = fileKey ? opts?.inlineImages?.get(fileKey) : undefined;
    const durationMs = Number(contentObj?.duration);
    const hasDuration = Number.isFinite(durationMs) && durationMs > 0;
    const durationTag = hasDuration ? `[语音消息 ${Math.max(1, Math.round(durationMs / 1000))}s]` : '';
    if (downloaded) {
      opts?.inlineImages?.delete(fileKey);
      const line = formatAttachment(downloaded).line;
      return durationTag ? `${durationTag} ${line}` : line;
    }
    return durationTag || '[语音消息]';
  }
  if (msgType === 'media') {
    const fileKey = typeof contentObj?.file_key === 'string' ? contentObj.file_key.trim() : '';
    const downloaded = fileKey ? opts?.inlineImages?.get(fileKey) : undefined;
    if (downloaded) {
      opts?.inlineImages?.delete(fileKey);
      return formatAttachment(downloaded).line;
    }
    const fileName = typeof contentObj?.file_name === 'string' ? contentObj.file_name.trim() : '';
    return fileName ? `[视频消息: ${fileName}]` : '[视频消息]';
  }
  if (msgType === 'sticker') return '[表情包]';
  if (msgType === 'share_chat') return '[群名片]';
  if (msgType === 'share_user') return '[用户名片]';
  if (msgType === 'merge_forward') {
    const inline = extractFeishuMergeForwardFromRawContent(rawContent, opts?.botIdentity);
    return inline ?? '[合并转发消息]';
  }
  if (typeof contentObj?.text === 'string' && contentObj.text.trim()) {
    return stripMentions(contentObj.text, item.mentions, opts?.botIdentity);
  }
  return `[feishu:${msgType}]`;
}

export function formatFeishuMergeForwardSummary(
  items: readonly FeishuApiMessageItem[],
  rootMessageId?: string,
  opts?: {
    botIdentity?: FeishuBotIdentity;
    maxItems?: number;
    maxChars?: number;
  },
): string | null {
  const normalizedRootId = rootMessageId?.trim() || '';
  const maxItems = Math.max(1, opts?.maxItems ?? DEFAULT_MERGE_FORWARD_MAX_ITEMS);
  const maxChars = Math.max(120, opts?.maxChars ?? DEFAULT_MERGE_FORWARD_MAX_CHARS);

  const indexedPool: Array<{ item: FeishuApiMessageItem; order: number; ts: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const itemId = typeof item.message_id === 'string' ? item.message_id.trim() : '';
    const msgType = getItemMessageType(item);
    if (normalizedRootId && itemId === normalizedRootId && msgType === 'merge_forward') {
      continue;
    }
    const ts = parseFeishuTimestampMs(item.create_time, 0);
    indexedPool.push({ item, order: i, ts });
  }
  if (indexedPool.length === 0) return null;

  const knownParentIds = new Set<string>();
  if (normalizedRootId) knownParentIds.add(normalizedRootId);
  for (const entry of indexedPool) {
    const id = typeof entry.item.message_id === 'string' ? entry.item.message_id.trim() : '';
    if (id) knownParentIds.add(id);
  }

  const childrenByParent = new Map<string, typeof indexedPool>();
  const pushChild = (parentKey: string, entry: (typeof indexedPool)[number]) => {
    let bucket = childrenByParent.get(parentKey);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(parentKey, bucket);
    }
    bucket.push(entry);
  };

  for (const entry of indexedPool) {
    const upper = typeof entry.item.upper_message_id === 'string' ? entry.item.upper_message_id.trim() : '';
    if (upper && knownParentIds.has(upper) && upper !== entry.item.message_id?.trim()) {
      pushChild(upper, entry);
    } else {
      pushChild('__root__', entry);
    }
  }

  const sortEntries = (list: typeof indexedPool) =>
    [...list].sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.order - b.order));

  let topLevel = [
    ...(normalizedRootId ? childrenByParent.get(normalizedRootId) ?? [] : []),
    ...(childrenByParent.get('__root__') ?? []),
  ];
  if (topLevel.length === 0) {
    topLevel = indexedPool;
  }

  const lines: string[] = [];
  let totalCount = 0;
  let renderedCount = 0;
  let truncatedByCount = false;
  let truncatedByChars = false;
  let usedChars = 0;
  const visited = new Set<string>();
  if (normalizedRootId) visited.add(normalizedRootId);

  const visit = (entries: typeof indexedPool, depth: number): void => {
    for (const entry of sortEntries(entries)) {
      const { item } = entry;
      const itemId = typeof item.message_id === 'string' ? item.message_id.trim() : '';
      if (itemId && visited.has(itemId)) continue;
      if (itemId) visited.add(itemId);

      totalCount += 1;
      const msgType = getItemMessageType(item);
      const nestedChildren =
        msgType === 'merge_forward' && itemId && depth < MAX_MERGE_FORWARD_DEPTH
          ? childrenByParent.get(itemId)
          : undefined;

      if (renderedCount >= maxItems) {
        truncatedByCount = true;
        if (nestedChildren) {
          visit(nestedChildren, depth + 1);
        }
        continue;
      }

      const sender = formatSenderLabel(item.sender) ?? '未知发送者';
      const indent = '  '.repeat(depth);
      const summary = nestedChildren
        ? '[嵌套合并转发]'
        : extractFeishuMessageSummary(item, { botIdentity: opts?.botIdentity, imagePlaceholder: '[图片]' }) ||
          `[feishu:${msgType}]`;
      const normalizedSummary = normalizeLineEndings(summary).trim();
      const formattedLines = normalizedSummary.split('\n');
      const firstLine = `${indent}- ${sender}: ${formattedLines[0] ?? ''}`;
      const restLines = formattedLines.slice(1).map((l) => `${indent}  ${l}`);
      const candidateBlock = [firstLine, ...restLines].join('\n');

      if (!truncatedByChars) {
        const remainingBudget = maxChars - usedChars;
        if (remainingBudget <= 0) {
          truncatedByChars = true;
        } else if (candidateBlock.length + 1 <= remainingBudget) {
          lines.push(candidateBlock);
          usedChars += candidateBlock.length + 1;
          renderedCount += 1;
        } else {
          if (lines.length === 0 || remainingBudget >= 32) {
            const clipped = sliceUnicodeSafe(candidateBlock, Math.max(16, remainingBudget - 1));
            lines.push(`${clipped}…`);
            usedChars = maxChars;
            renderedCount += 1;
          }
          truncatedByChars = true;
        }
      }

      if (nestedChildren) {
        visit(nestedChildren, depth + 1);
      }
    }
  };

  visit(topLevel, 0);
  if (lines.length === 0) return null;

  const header = `[合并转发消息（共 ${totalCount} 条）]`;
  const omitted = Math.max(0, totalCount - renderedCount);
  if (truncatedByCount || truncatedByChars) {
    const suffix =
      omitted > 0
        ? `…（已省略剩余 ${omitted} 条消息）`
        : '…（内容过长已截断）';
    return `${header}\n${lines.join('\n')}\n${suffix}`;
  }
  return `${header}\n${lines.join('\n')}`;
}

export function extractFeishuMergeForwardFromRawContent(
  rawContent: string,
  botIdentity?: FeishuBotIdentity,
): string | null {
  let contentObj: Record<string, unknown> | null = null;
  try {
    contentObj = asPlainRecord(JSON.parse(rawContent));
  } catch {
    return null;
  }
  if (!contentObj) return null;
  const rawItems = Array.isArray(contentObj.items)
    ? contentObj.items
    : Array.isArray(contentObj.messages)
      ? contentObj.messages
      : null;
  if (rawItems) {
    const items = rawItems
      .map((entry) => asPlainRecord(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null) as FeishuApiMessageItem[];
    return formatFeishuMergeForwardSummary(items, undefined, { botIdentity });
  }
  return null;
}

export function formatFeishuQuotedContext(
  quoted: { messageId: string; senderLabel?: string; summary: string },
  opts?: { maxChars?: number },
): string {
  const maxChars = Math.max(40, opts?.maxChars ?? DEFAULT_QUOTED_CONTEXT_MAX_CHARS);
  const rawSummary = normalizeLineEndings(quoted.summary).trim();
  if (!rawSummary) return '';
  const clipped =
    rawSummary.length > maxChars
      ? `${sliceUnicodeSafe(rawSummary, maxChars).trimEnd()}…（引用内容过长已截断）`
      : rawSummary;
  const header = quoted.senderLabel
    ? `> [引用原消息]（${quoted.senderLabel}）:`
    : '> [引用原消息]:';
  const bodyLines = clipped.split('\n').map((line) => (line.length > 0 ? `> ${line}` : '>'));
  return `${header}\n${bodyLines.join('\n')}`;
}

export function prependQuotedContextToText(text: string, quotedBlock: string): string {
  const trimmedQuote = quotedBlock.trim();
  if (!trimmedQuote) return text;
  const trimmedText = text.trim();
  if (!trimmedText) return trimmedQuote;
  return `${trimmedQuote}\n\n${text}`;
}

export function extractFeishuMessageText(
  messageType: string,
  rawContent: string,
  mentions: unknown,
  botIdentity?: FeishuBotIdentity,
  inlineImages?: Map<string, ImAttachment>,
): string {
  if (messageType === 'merge_forward') {
    const expanded = extractFeishuMergeForwardFromRawContent(rawContent, botIdentity);
    if (expanded) return expanded;
    try {
      const contentObj = asPlainRecord(JSON.parse(rawContent));
      if (
        typeof contentObj?.text === 'string' &&
        contentObj.text.trim() &&
        contentObj.text.trim().toLowerCase() !== GENERIC_MERGE_FORWARD_TEXT
      ) {
        return `[合并转发消息] ${stripMentions(contentObj.text, mentions, botIdentity)}`;
      }
    } catch {
      const trimmed = rawContent.trim();
      if (trimmed && trimmed.toLowerCase() !== GENERIC_MERGE_FORWARD_TEXT) {
        return `[合并转发消息] ${stripMentions(trimmed, mentions, botIdentity)}`;
      }
    }
    return MERGE_FORWARD_UNEXPANDED_FALLBACK;
  }

  let text = '';
  try {
    const contentObj = JSON.parse(rawContent) as Record<string, unknown>;
    if (messageType === 'text' && typeof contentObj.text === 'string') {
      text = contentObj.text;
    } else if (messageType === 'post') {
      text = extractPostText(contentObj, botIdentity, inlineImages);
    } else if (messageType === 'interactive') {
      text = extractInteractiveCardText(contentObj) || '[feishu:interactive]';
    } else if (typeof contentObj.text === 'string') {
      text = contentObj.text;
    } else {
      text = `[feishu:${messageType}]`;
    }
  } catch {
    text = rawContent;
  }
  return stripMentions(text, mentions, botIdentity);
}

/**
 * Extracts only the user's own routing prose from a Feishu message, excluding attachment
 * filenames (`file_name`), inline media placeholders, synthetic `[feishu:<type>]` markers,
 * and forwarded chat bundles so attachment names like `compare-I43.png` never hijack routing.
 */
export function extractFeishuRoutingText(
  messageType: string,
  rawContent: string,
  mentions: unknown,
  botIdentity?: FeishuBotIdentity,
): string {
  if (
    messageType === 'merge_forward' ||
    messageType === 'image' ||
    messageType === 'file' ||
    messageType === 'audio' ||
    messageType === 'media' ||
    messageType === 'sticker'
  ) {
    return '';
  }
  let text = '';
  try {
    const contentObj = JSON.parse(rawContent) as Record<string, unknown>;
    if (messageType === 'text' && typeof contentObj.text === 'string') {
      text = contentObj.text;
    } else if (messageType === 'post') {
      text = extractPostText(contentObj, botIdentity, undefined, undefined, {
        omitMediaPlaceholders: true,
      });
    } else if (messageType === 'interactive') {
      text = extractInteractiveCardText(contentObj);
    } else if (typeof contentObj.text === 'string') {
      text = contentObj.text;
    }
  } catch {
    text = rawContent;
  }
  return stripMentions(text, mentions, botIdentity);
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

const MAX_LOCAL_MEDIA_PATH_LEN = 4096;
const IS_CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

export interface ExtractEmbeddedLocalMediaOptions {
  /**
   * Allowed upload root directories. When provided (including `[]`), embedded local paths
   * outside these roots or blocked by upload security policy are ignored and left as plain text.
   */
  uploadRoots?: readonly string[];
  /**
   * Optional Console base URL. When provided, banged `.html`/`.htm` deliverable embeds
   * (`![[deliverables/.../view.html|Title]]`) preserve a clickable Console standalone preview URL
   * in `cleanedText` instead of stripping the title and link to empty text.
   */
  consoleBaseUrl?: string | null;
  /**
   * Optional 1-based starting ordinal for inline image anchor markers (`[配图 N：...]`).
   * Defaults to `1`.
   */
  imageAnchorStartIndex?: number;
}

function isStrictlyWithinRoot(targetPath: string, rootPath: string): boolean {
  if (IS_CASE_INSENSITIVE_FS) {
    const rootLower = rootPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const targetLower = targetPath.replace(/\\/g, '/').toLowerCase();
    if (targetLower === rootLower) return false;
    const prefix = rootLower === '' ? '/' : `${rootLower}/`;
    return targetLower.startsWith(prefix);
  }
  const rel = path.relative(rootPath, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function resolveCandidateUploadRoots(uploadRoots: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (p: string) => {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  for (const root of uploadRoots) {
    if (!root || !root.trim()) continue;
    const resolved = path.resolve(root);
    if (isForbiddenUploadRootPath(resolved)) continue;
    try {
      const real = fs.realpathSync(resolved);
      if (isForbiddenUploadRootPath(real)) continue;
      push(resolved);
      push(real);
    } catch {
      // Non-existent root cannot contain any real file on disk
    }
  }
  return out;
}

function tryResolveExistingLocalFile(
  candidate: string,
  allowedUploadRoots: readonly string[] | undefined,
  candidateRoots: readonly string[] | undefined,
): string | null {
  if (candidate.length > MAX_LOCAL_MEDIA_PATH_LEN || candidate.includes('](') || /[\x00-\x1f\x7f]/.test(candidate)) {
    return null;
  }
  const trimmed = candidate.trim();
  const hadFileScheme = /^file:\/\//i.test(trimmed);
  const cleaned = hadFileScheme ? trimmed.replace(/^file:\/\//i, '') : trimmed;
  if (!cleaned || cleaned.length > MAX_LOCAL_MEDIA_PATH_LEN || /^(?:https?|data):/i.test(cleaned)) {
    return null;
  }

  let resolved: string;
  let pathToValidate: string;
  if (path.isAbsolute(cleaned)) {
    resolved = path.resolve(cleaned);
    pathToValidate = cleaned;
  } else if (!hadFileScheme && isRelativeDeliverablePath(cleaned)) {
    if (allowedUploadRoots === undefined || !candidateRoots || candidateRoots.length === 0) {
      return null;
    }
    const relHit = resolveRelativeDeliverablePath(cleaned, {
      roots: allowedUploadRoots,
      allowSymlinks: false,
    });
    if (!relHit) return null;
    resolved = relHit.candidatePath;
    pathToValidate = relHit.candidatePath;
  } else {
    return null;
  }

  if (allowedUploadRoots !== undefined) {
    if (!candidateRoots || candidateRoots.length === 0) return null;
    if (!candidateRoots.some((root) => isStrictlyWithinRoot(resolved, root))) {
      return null;
    }
  }
  try {
    validateSafeUploadPath(
      pathToValidate,
      allowedUploadRoots !== undefined ? { allowRoots: allowedUploadRoots } : {},
    );
  } catch {
    return null;
  }
  return resolved;
}

function resolveEmbeddedWikiMediaPath(
  raw: string,
  allowedUploadRoots: readonly string[] | undefined,
  candidateRoots: readonly string[] | undefined,
): { resolved: string; alias?: string } | null {
  if (raw.length <= MAX_LOCAL_MEDIA_PATH_LEN) {
    const direct = tryResolveExistingLocalFile(raw, allowedUploadRoots, candidateRoots);
    if (direct) return { resolved: direct };
  }
  const pipeIdx = raw.indexOf('|');
  if (pipeIdx > 0 && pipeIdx <= MAX_LOCAL_MEDIA_PATH_LEN) {
    const byPipe = tryResolveExistingLocalFile(raw.slice(0, pipeIdx), allowedUploadRoots, candidateRoots);
    if (byPipe) {
      const alias = raw.slice(pipeIdx + 1).trim();
      return { resolved: byPipe, ...(alias ? { alias } : {}) };
    }
  }
  return null;
}

export interface ExtractedAttachmentMeta {
  readonly deliverableRelPath?: string;
  readonly label?: string;
}

export interface ExtractedLocalMediaResult {
  attachments: ImAttachment[];
  cleanedText: string;
  extractedMetaByLocalPath?: Map<string, ExtractedAttachmentMeta>;
}

function inferExtractedDeliverableRelPath(
  rawCandidate: string,
  resolvedPath: string,
  candidateRoots?: readonly string[],
): string | null {
  const cleanCandidate = rawCandidate.split('|')[0]?.split(/[?#]/)[0]?.trim() ?? '';
  if (isRelativeDeliverablePath(cleanCandidate)) {
    const norm = cleanCandidate.replace(/\\/g, '/');
    const segs = norm.split('/');
    if (!segs.some((s) => !s || s === '.' || s === '..')) return norm;
  }
  if (candidateRoots) {
    for (const root of candidateRoots) {
      if (!isStrictlyWithinRoot(resolvedPath, root)) continue;
      const rel = path.relative(root, resolvedPath).replace(/\\/g, '/');
      const m = /^(?:[^/]+\/)?(deliverables\/.+)$/.exec(rel);
      if (m && m[1]) {
        const segs = m[1].split('/');
        if (!segs.some((s) => !s || s === '.' || s === '..')) return m[1];
      }
    }
  }
  return null;
}

function buildConsoleDeliverablePreviewUrl(cleanBase: string, relDelivPath: string): string {
  const encoded = encodeURIComponent(relDelivPath);
  const seg1 = relDelivPath.split('/')[1] ?? '';
  if (/\.html?$/i.test(relDelivPath)) {
    const issueQuery = /^I\d+$/.test(seg1) ? `&issueId=${encodeURIComponent(seg1)}` : '';
    return `${cleanBase}/api/deliverables/${encoded}/1/page?standalone=1${issueQuery}`;
  }
  if (/\.(?:md|markdown)$/i.test(relDelivPath)) {
    const targetQuery = /^I\d+$/.test(seg1)
      ? `&issue=${encodeURIComponent(seg1)}`
      : `&ref=${encoded}`;
    return `${cleanBase}/artifacts?path=${encoded}${targetQuery}`;
  }
  return `${cleanBase}/api/deliverables/${encoded}/1/raw`;
}

const EMPTY_CONTAINER_MARKER_RE = /^(?:[ \t]*>)*(?:[ \t]*(?:[-*+]|\d+[.)]))?[ \t]*$/;

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13;
}

/**
 * Extract upload-allowed local image/file paths embedded via `![alt](/path)`, `[label](deliverables/...)`,
 * or `(!)?[[/path]]` outside fenced code blocks and inline code spans:
 * - strips extracted `![[...]]` and `![alt](local-path)` local-media embed tokens from `cleanedText`, and
 * - replaces extracted unbanged `[[path|title]]` and `[label](local-path)` tokens with readable titles
 *   so outbound Feishu messages never leak raw `[[...]]` markers, host paths, or dead relative links.
 */
export function extractAndStripEmbeddedLocalMedia(
  text: string,
  opts?: ExtractEmbeddedLocalMediaOptions,
): ExtractedLocalMediaResult {
  if (!text) return { attachments: [], cleanedText: text };

  const normalized = normalizeLineEndings(text);
  const cleanBase = opts?.consoleBaseUrl?.trim().replace(/\/+$/, '') || '';
  const allowedUploadRoots = opts?.uploadRoots;
  const candidateRoots =
    allowedUploadRoots !== undefined ? resolveCandidateUploadRoots(allowedUploadRoots) : undefined;
  if (candidateRoots !== undefined && candidateRoots.length === 0) {
    return { attachments: [], cleanedText: normalized };
  }

  const lines = normalized.split('\n');
  const fenced = findFencedCodeLines(lines, { closeUnclosedAtEof: true });

  const attachments: ImAttachment[] = [];
  const extractedMetaByLocalPath = new Map<string, ExtractedAttachmentMeta>();
  const seen = new Set<string>();
  const imageOrdinalByLocalPath = new Map<string, number>();
  let nextImageOrdinal =
    typeof opts?.imageAnchorStartIndex === 'number' && Number.isFinite(opts.imageAnchorStartIndex) && opts.imageAnchorStartIndex >= 1
      ? Math.floor(opts.imageAnchorStartIndex)
      : 1;
  const formatInlineImageAnchor = (resolved: string, rawCaption?: string): string => {
    let ordinal = imageOrdinalByLocalPath.get(resolved);
    if (ordinal === undefined) {
      ordinal = nextImageOrdinal;
      nextImageOrdinal += 1;
      imageOrdinalByLocalPath.set(resolved, ordinal);
    }
    const cleanCaption = (rawCaption ?? '').replace(/[\r\n]+/g, ' ').trim();
    return cleanCaption ? `[配图 ${ordinal}：${cleanCaption}]` : `[配图 ${ordinal}]`;
  };
  const add = (resolved: string | null, rawCandidate?: string, label?: string) => {
    if (!resolved) return;
    if (!extractedMetaByLocalPath.has(resolved)) {
      const deliverableRelPath = rawCandidate
        ? inferExtractedDeliverableRelPath(rawCandidate, resolved, candidateRoots) ?? undefined
        : undefined;
      if (deliverableRelPath || label) {
        extractedMetaByLocalPath.set(resolved, {
          ...(deliverableRelPath ? { deliverableRelPath } : {}),
          ...(label ? { label } : {}),
        });
      }
    }
    if (seen.has(resolved)) return;
    seen.add(resolved);
    const kind = isImageFilePath(resolved) ? 'image' : 'file';
    attachments.push({ kind, type: kind, name: path.basename(resolved), localPath: resolved });
  };

  let modifiedAny = false;
  let anyEmptyRemoval = false;
  let anyImageAnchor = false;
  let hasAnyNonAnchorProse = false;
  const lineWasStripped = lines.map(() => false);
  const outLines = lines.map((line, i) => {
    if (fenced[i] || (!line.includes('[[') && !line.includes(']('))) {
      if (line.trim().length > 0) hasAnyNonAnchorProse = true;
      return line;
    }

    const codeSpans = findInlineCodeSpans(line);
    const { doubleClose, singleClose } = findBalancedBracketCloses(line, codeSpans);
    const editRanges: Array<{ start: number; end: number; replacement: string; isImageAnchor?: boolean }> = [];
    let nextUrlStop: Int32Array | null = null;
    if (line.includes('](')) {
      nextUrlStop = new Int32Array(line.length + 1);
      let stop = line.length;
      nextUrlStop[line.length] = stop;
      for (let k = line.length - 1; k >= 0; k -= 1) {
        const c = line.charCodeAt(k);
        if (c === 41 || isWhitespaceCode(c)) stop = k;
        nextUrlStop[k] = stop;
      }
    }

    let pos = 0;
    let codeIdx = 0;

    while (pos < line.length) {
      while (codeIdx < codeSpans.length && codeSpans[codeIdx]![1] <= pos) {
        codeIdx += 1;
      }
      if (codeIdx < codeSpans.length && pos >= codeSpans[codeIdx]![0]) {
        pos = codeSpans[codeIdx]![1];
        continue;
      }

      const ch = line[pos];
      if (ch === '!' && line[pos + 1] === '[') {
        if (line[pos + 2] === '[') {
          const closePos = doubleClose.get(pos + 1);
          if (closePos !== undefined && closePos > pos + 3) {
            const rawInner = line.slice(pos + 3, closePos);
            const match = resolveEmbeddedWikiMediaPath(
              rawInner,
              allowedUploadRoots,
              candidateRoots,
            );
            if (match) {
              const label = match.alias || path.basename(match.resolved);
              add(match.resolved, rawInner, label);
              const relDeliv = cleanBase
                ? inferExtractedDeliverableRelPath(rawInner, match.resolved, candidateRoots)
                : null;
              if (cleanBase && relDeliv && /\.html?$/i.test(match.resolved)) {
                editRanges.push({
                  start: pos,
                  end: closePos + 2,
                  replacement: `[${label.replace(/([[\]])/g, '\\$1')}](${buildConsoleDeliverablePreviewUrl(cleanBase, relDeliv)})`,
                });
              } else if (isImageFilePath(match.resolved)) {
                anyImageAnchor = true;
                editRanges.push({
                  start: pos,
                  end: closePos + 2,
                  replacement: formatInlineImageAnchor(match.resolved, match.alias),
                  isImageAnchor: true,
                });
              } else {
                editRanges.push({ start: pos, end: closePos + 2, replacement: '' });
              }
              pos = closePos + 2;
              continue;
            }
          }
          pos += 1;
          continue;
        }

        const closePos = singleClose.get(pos + 1);
        if (closePos !== undefined && nextUrlStop && line[closePos + 1] === '(') {
          const urlStart = closePos + 2;
          const u = nextUrlStop[urlStart]!;
          if (u < line.length && line[u] === ')' && u > urlStart && u - urlStart <= MAX_LOCAL_MEDIA_PATH_LEN) {
            const rawTarget = line.slice(urlStart, u);
            const resolved = tryResolveExistingLocalFile(
              rawTarget,
              allowedUploadRoots,
              candidateRoots,
            );
            if (resolved) {
              const rawAlt = line.slice(pos + 2, closePos).trim();
              const altLabel = rawAlt || path.basename(resolved);
              add(resolved, rawTarget, altLabel);
              const relDeliv = cleanBase
                ? inferExtractedDeliverableRelPath(rawTarget, resolved, candidateRoots)
                : null;
              if (cleanBase && relDeliv && /\.html?$/i.test(resolved)) {
                editRanges.push({
                  start: pos,
                  end: u + 1,
                  replacement: `[${altLabel.replace(/([[\]])/g, '\\$1')}](${buildConsoleDeliverablePreviewUrl(cleanBase, relDeliv)})`,
                });
              } else if (isImageFilePath(resolved)) {
                anyImageAnchor = true;
                editRanges.push({
                  start: pos,
                  end: u + 1,
                  replacement: formatInlineImageAnchor(resolved, rawAlt),
                  isImageAnchor: true,
                });
              } else {
                editRanges.push({ start: pos, end: u + 1, replacement: '' });
              }
              pos = u + 1;
              continue;
            }
          }
        }
        pos += 2;
        continue;
      }

      if (ch === '[' && line[pos + 1] === '[') {
        const closePos = doubleClose.get(pos);
        if (closePos !== undefined && closePos > pos + 2) {
          const rawInner = line.slice(pos + 2, closePos);
          const match = resolveEmbeddedWikiMediaPath(
            rawInner,
            allowedUploadRoots,
            candidateRoots,
          );
          if (match) {
            const label = match.alias || path.basename(match.resolved);
            add(match.resolved, rawInner, label);
            editRanges.push({
              start: pos,
              end: closePos + 2,
              replacement: label,
            });
            pos = closePos + 2;
            continue;
          }
        }
        pos += 1;
        continue;
      }

      if (ch === '[') {
        const closePos = singleClose.get(pos);
        if (closePos !== undefined && nextUrlStop && line[closePos + 1] === '(') {
          const urlStart = closePos + 2;
          const u = nextUrlStop[urlStart]!;
          if (u < line.length && line[u] === ')' && u > urlStart && u - urlStart <= MAX_LOCAL_MEDIA_PATH_LEN) {
            const rawTarget = line.slice(urlStart, u);
            const resolved = tryResolveExistingLocalFile(
              rawTarget,
              allowedUploadRoots,
              candidateRoots,
            );
            if (resolved) {
              const label = line.slice(pos + 1, closePos).trim() || path.basename(resolved);
              add(resolved, rawTarget, label);
              editRanges.push({ start: pos, end: u + 1, replacement: label });
              pos = u + 1;
              continue;
            }
          }
        }
        pos += 1;
        continue;
      }

      pos += 1;
    }

    if (editRanges.length === 0) {
      if (line.trim().length > 0) hasAnyNonAnchorProse = true;
      return line;
    }
    modifiedAny = true;
    const hasEmptyRemoval = editRanges.some((r) => r.replacement === '');
    if (hasEmptyRemoval) {
      anyEmptyRemoval = true;
      lineWasStripped[i] = true;
    }

    let out = '';
    let outWithoutAnchors = '';
    let last = 0;
    for (const { start, end, replacement, isImageAnchor } of editRanges) {
      const before = line.slice(last, start);
      let afterStart = end;
      if (replacement === '') {
        const prevChar =
          before.length > 0 ? before[before.length - 1] : out.length > 0 ? out[out.length - 1] : '';
        const nextChar = afterStart < line.length ? line[afterStart] : '';
        if ((prevChar === ' ' || prevChar === '\t') && (nextChar === ' ' || nextChar === '\t')) {
          afterStart += 1;
        }
        out += before;
        outWithoutAnchors += before;
      } else {
        out += before + replacement;
        outWithoutAnchors += isImageAnchor ? before : before + replacement;
      }
      last = afterStart;
    }
    const tail = line.slice(last);
    out += tail;
    outWithoutAnchors += tail;

    if (!EMPTY_CONTAINER_MARKER_RE.test(outWithoutAnchors)) {
      hasAnyNonAnchorProse = true;
    }

    if (!hasEmptyRemoval) {
      return editRanges.some((r) => r.isImageAnchor) ? out.replace(/[ \t]+$/, '') : out;
    }
    if (EMPTY_CONTAINER_MARKER_RE.test(out)) return '';
    let tidy = out.replace(/[ \t]+$/, '');
    if (!/^[ \t]/.test(line)) {
      tidy = tidy.replace(/^[ \t]+/, '');
    }
    return tidy;
  });

  if (!modifiedAny) {
    return { attachments, cleanedText: normalized, extractedMetaByLocalPath };
  }
  if (anyImageAnchor && !hasAnyNonAnchorProse) {
    return { attachments, cleanedText: '', extractedMetaByLocalPath };
  }
  if (!anyEmptyRemoval) {
    return { attachments, cleanedText: outLines.join('\n').trimEnd(), extractedMetaByLocalPath };
  }

  let startIdx = 0;
  let firstNonEmpty = 0;
  while (firstNonEmpty < outLines.length && outLines[firstNonEmpty] === '') {
    firstNonEmpty += 1;
  }
  if (firstNonEmpty > 0 && lineWasStripped.slice(0, firstNonEmpty).some(Boolean)) {
    startIdx = firstNonEmpty;
  }

  const collapsed: string[] = [];
  let consecutiveEmpty = 0;
  for (let i = startIdx; i < outLines.length; i += 1) {
    const line = outLines[i]!;
    if (fenced[i]) {
      consecutiveEmpty = 0;
      collapsed.push(line);
      continue;
    }
    if (line === '') {
      consecutiveEmpty += 1;
      if (consecutiveEmpty <= 1) collapsed.push('');
    } else {
      consecutiveEmpty = 0;
      collapsed.push(line);
    }
  }

  return {
    attachments,
    cleanedText: collapsed.join('\n').trimEnd(),
    extractedMetaByLocalPath,
  };
}

function formatAttachment(att: ImAttachment): { line: string; url?: string } {
  if (att.kind === 'file' && att.url && parseAttachmentDownloadUrl(att.url)) {
    const label = att.name.replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1');
    return { line: `[file: ${label}](${att.url})`, url: att.url };
  }
  if (att.kind === 'image' && att.localPath) {
    const baseName = path.win32.basename(att.localPath);
    if (baseName) {
      const safeAlt = (att.name || baseName).replace(/[\r\n]+/g, ' ').trim().replace(/([\\[\]])/g, '\\$1') || 'image';
      const url = `/api/attachments/${encodeURIComponent(baseName)}`;
      return { line: `![${safeAlt}](${url})`, url };
    }
  }
  return { line: `[${att.kind}: ${att.name}] (${att.localPath ?? att.fileKey ?? ''})` };
}

export function appendInboundAttachmentsToText(text: string, attachments: readonly ImAttachment[]): string {
  if (attachments.length === 0) return text;
  if (
    !text.trim() ||
    text === '[feishu:image]' ||
    text === '[feishu:file]' ||
    text === '[feishu:media]' ||
    text === '[feishu:audio]'
  ) {
    return attachments.map((att) => formatAttachment(att).line).join('\n');
  }
  const extra = attachments
    .map(formatAttachment)
    .filter((item) => !item.url || !text.includes(item.url))
    .map((item) => item.line);
  return extra.length > 0 ? `${text}\n${extra.join('\n')}` : text;
}
