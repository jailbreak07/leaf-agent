import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  ChannelAdapter,
  ChannelConnectorScope,
  ChannelProbeResult,
  ImAdapterContext,
  ImAdapterHealth,
  ImAdapterPairingState,
  ImAttachment,
  ImDeliveryReceipt,
  ImInboundMessage,
  ImOutboundMessage,
  ImStateStore,
  PluginDedupStore,
} from '../../../gateway/src/index.ts';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES,
  UploadSecurityError,
  findFencedCodeLines,
  isPortableAttachmentName,
  needsUploadNormalization,
  normalizeUploadImage,
  parseAttachmentDownloadUrl,
  readFileSafelyForUpload,
  renderScreenImage,
  resolveDefaultLocalDataDir,
  sniffImageMagicMime,
  timingSafeEqualStr,
} from '../../../platform/src/index.ts';
import { DingTalkApiClient, DingTalkApiError, type DingTalkSendResponse } from '../api-client.ts';
import {
  maskDingTalkOwnerId,
  prepareDingTalkPairing,
  readDingTalkPairingToken,
  type DingTalkPairingHandler,
} from '../pairing.ts';
import { runDingTalkStreamLoop } from '../stream-client.ts';
import {
  DEFAULT_DINGTALK_API_BASE,
  DEFAULT_DINGTALK_OAPI_BASE,
  DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
  DINGTALK_MAX_INBOUND_MEDIA_BYTES,
  DINGTALK_MAX_MARKDOWN_CHARS,
  DINGTALK_MAX_OUTBOUND_MEDIA_BYTES,
  DINGTALK_TOPIC_ROBOT,
  type DingTalkAdapterConfig,
  type DingTalkBotMessagePayload,
  type DingTalkStreamFrame,
  type ResolvedDingTalkConfig,
} from '../types.ts';
import { trimString, isRecord, resolveContentRecord } from './config.ts';

const MAX_INMEM_DEDUP = 2048;
const DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_KNOWN_CONVERSATIONS = 512;
const WEBHOOK_EXPIRY_MARGIN_MS = 10_000;
const EXPLICIT_ISSUE_REF_RE = /\[\[(I\d+)\]\]/i;
const DELIVERABLE_WIKI_RE = /(!)?\[\[(deliverables\/[^|\]]+?)(?:\|([^\]]+))?\]\]/g;
const KNOWN_GROUP_IDS_KV_KEY = 'known_group_ids';
const LAST_DM_CONVERSATION_KV_KEY = 'last_dm_conversation_id';
const DM_STAFF_BY_CONVERSATION_KV_KEY = 'dm_staff_by_conversation';

interface DingTalkInboundMediaRef {
  readonly kind: 'image' | 'file' | 'audio';
  readonly downloadCode: string;
  readonly fileName?: string;
}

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

function sanitizePortableToken(raw: string, maxChars = 80, maxBytes = 128, fallback = 'file'): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M}._-]+/gu, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^\p{M}+/u, '')
    .replace(/^_+|_+$/g, '')
    .replace(/^\.+|\.+$/g, '');
  if (!cleaned) return fallback;
  if (cleaned.length <= maxChars && Buffer.byteLength(cleaned, 'utf8') <= maxBytes) {
    return cleaned;
  }
  const ext = path.extname(cleaned);
  const extBytes = Buffer.byteLength(ext, 'utf8');
  if (ext.length > 1 && ext.length <= 16 && extBytes <= 32) {
    const stem = cleaned.slice(0, -ext.length).replace(/\.+$/, '');
    if (stem) {
      const maxStemChars = Math.max(1, maxChars - ext.length);
      const maxStemBytes = Math.max(1, maxBytes - extBytes);
      const truncatedStem = truncateUtf8Safe(stem, maxStemChars, maxStemBytes).replace(/\.+$/, '');
      return `${truncatedStem || fallback}${ext}`;
    }
  }
  return truncateUtf8Safe(cleaned, maxChars, maxBytes).replace(/\.+$/, '') || fallback;
}

function buildPortableAttachmentNames(params: {
  readonly msgId: string;
  readonly index: number;
  readonly fileName?: string;
  readonly ext: string;
  readonly kind: 'image' | 'file' | 'audio';
  readonly sha256: string;
  readonly forceExt: boolean;
}): { displayName: string; diskName: string } {
  const { msgId, index, fileName, ext, kind, sha256, forceExt } = params;
  const safeExt = /^\.[a-z0-9]{1,12}$/i.test(ext) ? ext.toLowerCase() : '.bin';

  // Preserve the user's original display filename in metadata while stripping
  // path separators and ASCII control characters.
  const rawBase = fileName
    ? path.win32
        .basename(fileName)
        .replace(/[\x00-\x1f\x7f/\\]+/g, '_')
        .trim()
        .slice(0, 255)
    : '';
  const cleanDisplayBase = rawBase && rawBase !== '.' && rawBase !== '..' ? rawBase : '';
  const displayExt = cleanDisplayBase ? path.extname(cleanDisplayBase) : '';
  const displayName = cleanDisplayBase
    ? displayExt && displayExt !== '.'
      ? cleanDisplayBase
      : `${cleanDisplayBase.replace(/\.+$/, '') || kind}${safeExt}`
    : `${kind}_${index + 1}_${sha256.slice(0, 8)}${safeExt}`;

  const cleanMsg = sanitizePortableToken(msgId, 48, 64, 'msg');
  // Append a short digest when msgId had non-portable characters (e.g. Base64 +, /, =)
  // so distinct message IDs never collide on disk.
  const msgPrefix =
    cleanMsg === msgId
      ? cleanMsg
      : `${cleanMsg}_${createHash('sha256').update(msgId).digest('hex').slice(0, 8)}`;

  let portableBase: string;
  if (cleanDisplayBase) {
    const rawExt = path.extname(cleanDisplayBase).toLowerCase();
    const validRawExt = /^\.[a-z0-9]{1,12}$/i.test(rawExt) ? rawExt : '';
    const rawStem = validRawExt ? cleanDisplayBase.slice(0, -validRawExt.length) : cleanDisplayBase;
    const cleanStem = sanitizePortableToken(rawStem, 96, 128, '').replace(/\.+$/, '').replace(/_+$/, '') || kind;
    const chosenExt = forceExt
      ? safeExt
      : !validRawExt || (validRawExt === '.bin' && safeExt !== '.bin')
        ? safeExt
        : validRawExt;
    portableBase = `${cleanStem}${chosenExt}`;
  } else {
    portableBase = `${kind}_${index + 1}_${sha256.slice(0, 8)}${safeExt}`;
  }

  const prefix = `${msgPrefix}_${index + 1}_`;
  const finalExt = path.extname(portableBase);
  const finalStem = finalExt ? portableBase.slice(0, -finalExt.length) : portableBase;
  const maxStemChars = Math.max(1, 200 - prefix.length - finalExt.length);
  const maxStemBytes = Math.max(1, 255 - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength(finalExt, 'utf8'));
  const clippedStem = truncateUtf8Safe(finalStem, maxStemChars, maxStemBytes).replace(/\.+$/, '') || kind;
  let candidate = `${prefix}${clippedStem}${finalExt}`;

  if (!isPortableAttachmentName(candidate)) {
    const prefixed = `dt_${candidate}`;
    if (isPortableAttachmentName(prefixed)) {
      candidate = prefixed;
    } else {
      candidate = `dt_${index + 1}_${sha256.slice(0, 12)}${safeExt}`;
    }
  }

  return { displayName, diskName: candidate };
}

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

function sniffMimeFromBytes(buf: Buffer, headerType: string | null, kind: 'image' | 'file' | 'audio', fileName?: string): string {
  const magicImg = sniffImageMagicMime(buf) ?? sniffHeifOrAvifMagicMime(buf);
  if (magicImg) return magicImg;
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d && buf.length >= 26) return 'image/bmp';
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'application/zip';
  const cleanHeader = headerType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (cleanHeader && cleanHeader !== 'application/octet-stream') return cleanHeader;
  const ext = fileName ? path.extname(fileName).toLowerCase() : '';
  const byExt: Record<string, string> = {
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
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.zip': 'application/zip',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.amr': 'audio/amr',
    '.wav': 'audio/wav',
  };
  if (ext && byExt[ext]) return byExt[ext]!;
  if (kind === 'image') return 'image/png';
  if (kind === 'audio') return 'audio/mpeg';
  return 'application/octet-stream';
}

function extensionForMime(mime: string): string {
  const map: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'image/avif': '.avif',
    'image/heic': '.heic',
    'image/heif': '.heif',
    'application/pdf': '.pdf',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'application/json': '.json',
    'text/csv': '.csv',
    'application/zip': '.zip',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'audio/amr': '.amr',
    'audio/wav': '.wav',
  };
  return map[mime.toLowerCase()] ?? '.bin';
}

function isImageAttachment(att: ImAttachment): boolean {
  if (att.kind === 'image' || att.type === 'image') return true;
  const candidate = att.localPath || att.name || '';
  return /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(candidate);
}

function normalizeSafeDeliverableRelPath(rawPath: string): string | null {
  const clean = rawPath.split(/[?#]/)[0]?.trim() ?? '';
  if (!clean.startsWith('deliverables/') || clean.length <= 'deliverables/'.length || clean.length > 512) {
    return null;
  }
  if (/[\x00-\x1f\x7f\\]/.test(clean)) return null;
  const segs = clean.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  return clean;
}

function buildConsoleDeliverableUrl(cleanBase: string, relPath: string): string {
  const encoded = encodeURIComponent(relPath);
  const seg1 = relPath.split('/')[1] ?? '';
  if (/\.html?$/i.test(relPath)) {
    const issueQuery = /^I\d+$/.test(seg1) ? `&issueId=${encodeURIComponent(seg1)}` : '';
    return `${cleanBase}/api/deliverables/${encoded}/1/page?standalone=1${issueQuery}`;
  }
  if (/\.(?:md|markdown)$/i.test(relPath)) {
    const targetQuery = /^I\d+$/.test(seg1) ? `&issue=${encodeURIComponent(seg1)}` : `&ref=${encoded}`;
    return `${cleanBase}/artifacts?path=${encoded}${targetQuery}`;
  }
  return `${cleanBase}/api/deliverables/${encoded}/1/raw`;
}

export function formatDingTalkDeliverableRefs(text: string, consoleBaseUrl?: string | null): string {
  if (!text.includes('[[deliverables/')) return text;
  const cleanBase = consoleBaseUrl?.trim().replace(/\/+$/, '') || '';
  const lines = text.split('\n');
  const fenced = findFencedCodeLines(lines);
  return lines
    .map((line, i) => {
      if (fenced[i] || !line.includes('[[deliverables/')) return line;
      return line.replace(DELIVERABLE_WIKI_RE, (full, _bang, rawRel: string, rawAlias?: string) => {
        const safeRel = normalizeSafeDeliverableRelPath(rawRel);
        if (!safeRel) return full;
        const label = (rawAlias?.trim() || path.posix.basename(safeRel)).replace(/([[\]])/g, '\\$1');
        if (cleanBase) {
          return `[${label}](${buildConsoleDeliverableUrl(cleanBase, safeRel)})`;
        }
        return `📄 ${label} (\`${safeRel}\`)`;
      });
    })
    .join('\n');
}

function extractDingTalkInboundMediaRefs(payload: DingTalkBotMessagePayload): DingTalkInboundMediaRef[] {
  const msgtype = trimString(payload.msgtype) || 'text';
  const contentObj = resolveContentRecord(payload.content);
  const refs: DingTalkInboundMediaRef[] = [];
  if (msgtype === 'picture') {
    const downloadCode = trimString(contentObj?.downloadCode) || trimString(contentObj?.pictureDownloadCode);
    if (downloadCode) refs.push({ kind: 'image', downloadCode });
  } else if (msgtype === 'file') {
    const downloadCode = trimString(contentObj?.downloadCode);
    const fileName = trimString(contentObj?.fileName) || undefined;
    if (downloadCode) refs.push({ kind: 'file', downloadCode, ...(fileName ? { fileName } : {}) });
  } else if (msgtype === 'richText') {
    const richItems = Array.isArray(contentObj?.richText)
      ? contentObj.richText
      : Array.isArray(payload.richText?.richTextList)
        ? payload.richText.richTextList
        : [];
    for (const item of richItems) {
      if (!isRecord(item)) continue;
      const downloadCode = trimString(item.downloadCode) || trimString(item.pictureDownloadCode);
      if (downloadCode) refs.push({ kind: 'image', downloadCode });
    }
  } else if (msgtype === 'audio') {
    const downloadCode = trimString(contentObj?.downloadCode);
    if (downloadCode) refs.push({ kind: 'audio', downloadCode });
  } else if (msgtype === 'video') {
    const downloadCode = trimString(contentObj?.downloadCode);
    if (downloadCode) refs.push({ kind: 'file', downloadCode });
  }
  return refs;
}

function formatDingTalkInboundAttachment(att: ImAttachment): { line: string; url?: string } {
  if (att.kind !== 'image' && att.url && parseAttachmentDownloadUrl(att.url)) {
    const label = att.name.replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1');
    return { line: `[${att.kind}: ${label}](${att.url})`, url: att.url };
  }
  if (att.kind === 'image' && att.localPath) {
    const baseName = path.win32.basename(att.localPath);
    if (baseName && isPortableAttachmentName(baseName)) {
      const safeAlt = (att.name || baseName).replace(/[\r\n]+/g, ' ').trim().replace(/([\\[\]])/g, '\\$1') || 'image';
      const url = `/api/attachments/${encodeURIComponent(baseName)}`;
      return { line: `![${safeAlt}](${url})`, url };
    }
  }
  return { line: `[${att.kind}: ${att.name}] (${att.localPath ?? att.fileKey ?? ''})` };
}

function appendInboundAttachmentsToText(text: string, attachments: readonly ImAttachment[]): string {
  if (attachments.length === 0) return text;
  const formatted = attachments.map(formatDingTalkInboundAttachment);
  const trimmed = text.trim();
  if (
    !trimmed ||
    trimmed === '[图片]' ||
    trimmed === '[语音消息]' ||
    trimmed === '[视频]' ||
    /^\[文件:\s*[^\]]+\]$/.test(trimmed)
  ) {
    return formatted.map((item) => item.line).join('\n');
  }
  const extra = formatted
    .filter((item) => !item.url || !text.includes(item.url))
    .map((item) => item.line);
  return extra.length > 0 ? `${text}\n${extra.join('\n')}` : text;
}


export { buildPortableAttachmentNames, formatDingTalkInboundAttachment, appendInboundAttachmentsToText, isImageAttachment, normalizeSafeDeliverableRelPath, sniffMimeFromBytes, extensionForMime, extractDingTalkInboundMediaRefs, buildConsoleDeliverableUrl };
