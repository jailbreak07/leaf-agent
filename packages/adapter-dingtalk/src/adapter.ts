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
} from '../../gateway/src/index.ts';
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
} from '../../platform/src/index.ts';
import { DingTalkApiClient, DingTalkApiError, type DingTalkSendResponse } from './api-client.ts';
import {
  maskDingTalkOwnerId,
  prepareDingTalkPairing,
  readDingTalkPairingToken,
  type DingTalkPairingHandler,
} from './pairing.ts';
import { runDingTalkStreamLoop } from './stream-client.ts';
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
} from './types.ts';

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

function ensureSafeAttachmentsDir(dir: string): string {
  let preDir: fs.Stats | null = null;
  try {
    preDir = fs.lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    fs.mkdirSync(dir, { recursive: true });
  }
  const st = preDir ?? fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to write DingTalk attachment into symlink or non-directory: ${dir}`);
  }
  return fs.realpathSync(dir);
}

function resolveDefaultOapiBase(apiBase: string, explicitOapiBase?: string): string {
  const cleanExplicit = trimString(explicitOapiBase).replace(/\/+$/, '');
  if (cleanExplicit) return cleanExplicit;
  if (apiBase === DEFAULT_DINGTALK_API_BASE) return DEFAULT_DINGTALK_OAPI_BASE;
  return apiBase;
}

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function resolveContentRecord(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractQuotedText(container: Record<string, unknown> | null): string | null {
  if (!container || !container.isReplyMsg) return null;
  const replied = isRecord(container.repliedMsg) ? container.repliedMsg : null;
  if (!replied) return null;
  const msgType = trimString(replied.msgType) || 'text';
  const contentObj = resolveContentRecord(replied.content);
  let body = '';
  if (msgType === 'text') {
    body = trimString(contentObj?.text) || trimString(replied.text);
  } else if (msgType === 'richText' && Array.isArray(contentObj?.richText)) {
    body = contentObj.richText
      .map((item) => (isRecord(item) ? trimString(item.text) : ''))
      .filter(Boolean)
      .join('');
  } else if (msgType === 'audio') {
    body = trimString(contentObj?.recognition) || '[语音消息]';
  } else if (msgType === 'file') {
    const fileName = trimString(contentObj?.fileName) || 'file';
    body = `[文件: ${fileName}]`;
  } else if (msgType === 'picture') {
    body = '[图片]';
  } else if (msgType === 'video') {
    body = '[视频]';
  } else {
    body = trimString(contentObj?.text) || `[${msgType}]`;
  }
  return body ? `[引用] ${body}` : null;
}

export function extractDingTalkMessageText(payload: DingTalkBotMessagePayload): string {
  const msgtype = trimString(payload.msgtype) || 'text';
  const contentObj = resolveContentRecord(payload.content);
  const textObj = isRecord(payload.text) ? payload.text : null;
  const quoted = extractQuotedText(textObj) ?? extractQuotedText(contentObj);

  let body = '';
  if (msgtype === 'text') {
    body = trimString(payload.text?.content);
  } else if (msgtype === 'richText') {
    const richItems = Array.isArray(contentObj?.richText)
      ? contentObj.richText
      : Array.isArray(payload.richText?.richTextList)
        ? payload.richText.richTextList
        : [];
    const parts: string[] = [];
    for (const item of richItems) {
      if (!isRecord(item)) continue;
      if (typeof item.text === 'string' && item.text.length > 0) parts.push(item.text);
      else if (trimString(item.downloadCode) || trimString(item.pictureUrl)) parts.push('[图片]');
    }
    body = parts.join('').trim();
  } else if (msgtype === 'picture') {
    body = '[图片]';
  } else if (msgtype === 'audio') {
    body = trimString(contentObj?.recognition) || '[语音消息]';
  } else if (msgtype === 'file') {
    const name = trimString(contentObj?.fileName) || 'file';
    body = `[文件: ${name}]`;
  } else if (msgtype === 'video') {
    body = '[视频]';
  } else {
    body = trimString(payload.text?.content) || trimString(contentObj?.text) || `[${msgtype}]`;
  }

  if (quoted && body) return `${quoted}\n${body}`;
  return body || quoted || '';
}

export function splitDingTalkMarkdown(text: string, maxChars = DINGTALK_MAX_MARKDOWN_CHARS): string[] {
  if (!text) return [];
  const limit = Math.max(64, Math.floor(maxChars));
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + limit, text.length);
    if (end < text.length) {
      const minPreferred = offset + Math.floor(limit / 2);
      const nl = text.lastIndexOf('\n', end - 1);
      if (nl >= minPreferred) {
        end = nl + 1;
      }
      if (end > offset && end < text.length) {
        const prevCode = text.charCodeAt(end - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          end -= 1;
        }
      }
      if (end === offset) {
        end = Math.min(offset + 2, text.length);
      }
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

export function resolveDingTalkConfig(input: DingTalkAdapterConfig): ResolvedDingTalkConfig {
  const clientId = trimString(input.clientId);
  const clientSecret = trimString(input.clientSecret);
  if (!clientId) throw new Error('DingTalk clientId is required');
  if (!clientSecret) throw new Error('DingTalk clientSecret is required');
  const apiBase = (trimString(input.apiBase) || DEFAULT_DINGTALK_API_BASE).replace(/\/+$/, '');
  const oapiBase = resolveDefaultOapiBase(apiBase, input.oapiBase);
  const ownerStaffId = trimString(input.ownerStaffId) || undefined;
  const defaultConversationId = trimString(input.defaultConversationId) || undefined;
  const attachmentsDir = trimString(input.attachmentsDir) || undefined;
  const consoleBaseUrl = trimString(input.consoleBaseUrl) || undefined;
  const uploadRoots = (input.uploadRoots ?? [])
    .map((r) => trimString(r))
    .filter((r) => r.length > 0);
  return {
    clientId,
    clientSecret,
    robotCode: trimString(input.robotCode) || clientId,
    inboundMode: input.inboundMode ?? 'stream',
    apiBase,
    oapiBase,
    ...(ownerStaffId ? { ownerStaffId } : {}),
    ...(defaultConversationId ? { defaultConversationId } : {}),
    ...(input.dataDir ? { dataDir: input.dataDir } : {}),
    ...(attachmentsDir ? { attachmentsDir } : {}),
    uploadRoots,
    ...(input.getWorkFileRoots ? { getWorkFileRoots: input.getWorkFileRoots } : {}),
    ...(consoleBaseUrl ? { consoleBaseUrl } : {}),
    maxInboundMediaBytes:
      typeof input.maxInboundMediaBytes === 'number' && Number.isFinite(input.maxInboundMediaBytes) && input.maxInboundMediaBytes > 0
        ? Math.floor(input.maxInboundMediaBytes)
        : DINGTALK_MAX_INBOUND_MEDIA_BYTES,
    maxOutboundMediaBytes:
      typeof input.maxOutboundMediaBytes === 'number' && Number.isFinite(input.maxOutboundMediaBytes) && input.maxOutboundMediaBytes > 0
        ? Math.floor(input.maxOutboundMediaBytes)
        : DINGTALK_MAX_OUTBOUND_MEDIA_BYTES,
    ...(input.stateDbPath ? { stateDbPath: input.stateDbPath } : {}),
    ...(input.stateStore ? { stateStore: input.stateStore } : {}),
    ...(input.dedup ? { dedup: input.dedup } : {}),
    ...(input.connectorScope ? { connectorScope: input.connectorScope } : {}),
    requestTimeoutMs:
      typeof input.requestTimeoutMs === 'number' && Number.isFinite(input.requestTimeoutMs) && input.requestTimeoutMs > 0
        ? Math.floor(input.requestTimeoutMs)
        : DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
    fetchImpl: input.fetchImpl ?? fetch,
    ...(input.webSocketFactory ? { webSocketFactory: input.webSocketFactory } : {}),
    now: input.now ?? (() => Date.now()),
    ...(input.log ? { log: input.log } : {}),
  };
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class DingTalkAdapter implements ChannelAdapter {
  readonly channel = 'dingtalk';
  readonly displayName = 'DingTalk';
  connectorScope?: ChannelConnectorScope;

  private readonly config: ResolvedDingTalkConfig;
  private readonly apiClient: DingTalkApiClient;
  private readonly usesPairing: boolean;
  private stateStore: ImStateStore | null;
  private dedupStore: PluginDedupStore | null;
  private readonly seenDedupKeys = new Set<string>();
  private readonly deliveredKeys = new Set<string>();
  private readonly knownGroupIds = new Set<string>();
  private readonly dmStaffByConversation = new Map<string, string>();
  private readonly webhooksByConversation = new Map<string, { url: string; expiresAt: number }>();

  private pairingHandler: DingTalkPairingHandler | null = null;
  private ctx: ImAdapterContext | null = null;
  private abortController: AbortController | null = null;
  private streamTask: Promise<void> | null = null;
  private started = false;
  private connected = false;
  private lastError: string | null = null;
  private lastEventAt: number | undefined = undefined;
  private lastDmConversationId: string | null = null;

  constructor(rawConfig: DingTalkAdapterConfig) {
    this.config = resolveDingTalkConfig(rawConfig);
    this.connectorScope = this.config.connectorScope;
    this.apiClient = new DingTalkApiClient(this.config);
    this.stateStore = this.config.stateStore ?? null;
    this.dedupStore =
      this.config.dedup ??
      (this.stateStore && !this.stateStore.isClosed()
        ? this.stateStore.createPluginStoreScope('dingtalk').dedup
        : null);
    this.usesPairing = !this.config.ownerStaffId;
    this.restorePersistedRoutingState(this.stateStore);
  }

  attachStateStore(store: ImStateStore): void {
    this.stateStore = store;
    if (!this.dedupStore) {
      this.dedupStore = store.createPluginStoreScope('dingtalk').dedup;
    }
    this.restorePersistedRoutingState(store);
  }

  private activeStore(store: ImStateStore | null = this.stateStore): ImStateStore | null {
    return store && !store.isClosed() ? store : null;
  }

  private restorePersistedRoutingState(store: ImStateStore | null): void {
    const active = this.activeStore(store);
    if (!active || typeof active.getPluginKv !== 'function') return;
    const now = this.config.now();
    const savedGroups = active.getPluginKv<unknown>(this.channel, KNOWN_GROUP_IDS_KV_KEY, now);
    if (Array.isArray(savedGroups)) {
      for (const raw of savedGroups) {
        if (typeof raw === 'string' && raw.trim()) {
          const groupId = raw.trim();
          this.knownGroupIds.add(groupId);
          this.dmStaffByConversation.delete(groupId);
        }
      }
    }
    if (this.lastDmConversationId && this.knownGroupIds.has(this.lastDmConversationId)) {
      this.lastDmConversationId = null;
    }
    const savedDmStaff = active.getPluginKv<unknown>(this.channel, DM_STAFF_BY_CONVERSATION_KV_KEY, now);
    if (isRecord(savedDmStaff)) {
      for (const [convId, staffId] of Object.entries(savedDmStaff)) {
        const cleanConv = convId.trim();
        const cleanStaff = typeof staffId === 'string' ? staffId.trim() : '';
        if (cleanConv && cleanStaff && !this.knownGroupIds.has(cleanConv)) {
          setBoundedMap(this.dmStaffByConversation, cleanConv, cleanStaff, MAX_KNOWN_CONVERSATIONS);
        }
      }
    }
    if (!this.usesPairing && !this.lastDmConversationId) {
      const savedDm = active.getPluginKv<unknown>(this.channel, LAST_DM_CONVERSATION_KV_KEY, now);
      if (typeof savedDm === 'string' && savedDm.trim() && !this.knownGroupIds.has(savedDm.trim())) {
        this.lastDmConversationId = savedDm.trim();
      }
    }
  }

  private recordGroupConversationId(conversationId: string): void {
    const trimmed = conversationId.trim();
    if (!trimmed) return;
    const hadDmStaff = this.dmStaffByConversation.delete(trimmed);
    const clearedLastDm = this.lastDmConversationId === trimmed;
    if (clearedLastDm) {
      this.lastDmConversationId = null;
    }
    const alreadyKnown = this.knownGroupIds.has(trimmed);
    if (!alreadyKnown) {
      if (this.knownGroupIds.size >= MAX_KNOWN_CONVERSATIONS) {
        const oldest = this.knownGroupIds.values().next().value;
        if (oldest !== undefined) this.knownGroupIds.delete(oldest);
      }
      this.knownGroupIds.add(trimmed);
    }
    const store = this.activeStore();
    if (store && typeof store.setPluginKv === 'function') {
      const now = this.config.now();
      if (!alreadyKnown) {
        store.setPluginKv(this.channel, KNOWN_GROUP_IDS_KV_KEY, [...this.knownGroupIds], undefined, now);
      }
      if (hadDmStaff) {
        store.setPluginKv(
          this.channel,
          DM_STAFF_BY_CONVERSATION_KV_KEY,
          Object.fromEntries(this.dmStaffByConversation.entries()),
          undefined,
          now,
        );
      }
      if (clearedLastDm && !this.usesPairing) {
        store.setPluginKv(this.channel, LAST_DM_CONVERSATION_KV_KEY, null, undefined, now);
      }
    }
  }

  private recordDmConversation(conversationId: string, staffId?: string): void {
    const trimmed = conversationId.trim();
    if (!trimmed || this.knownGroupIds.has(trimmed)) return;
    this.lastDmConversationId = trimmed;
    const cleanStaff = staffId?.trim() || '';
    if (cleanStaff) {
      setBoundedMap(this.dmStaffByConversation, trimmed, cleanStaff, MAX_KNOWN_CONVERSATIONS);
    }
    const store = this.activeStore();
    if (store && typeof store.setPluginKv === 'function') {
      const now = this.config.now();
      if (!this.usesPairing) {
        store.setPluginKv(this.channel, LAST_DM_CONVERSATION_KV_KEY, trimmed, undefined, now);
      }
      if (cleanStaff) {
        store.setPluginKv(
          this.channel,
          DM_STAFF_BY_CONVERSATION_KV_KEY,
          Object.fromEntries(this.dmStaffByConversation.entries()),
          undefined,
          now,
        );
      }
    }
  }

  onWorkspaceEpochChange(_dbEpoch: string): void {
    this.deliveredKeys.clear();
  }

  private hasDeliveredKey(key: string): boolean {
    if (!key) return false;
    if (this.stateStore && !this.stateStore.isClosed()) {
      return this.stateStore.hasDeliveryKey(this.channel, key);
    }
    return this.deliveredKeys.has(key);
  }

  private recordDeliveredKey(key: string, nowMs: number): void {
    if (!key) return;
    if (this.stateStore && !this.stateStore.isClosed()) {
      this.stateStore.recordDeliveryKey(this.channel, key, nowMs);
      return;
    }
    if (this.deliveredKeys.size >= MAX_INMEM_DEDUP) {
      const oldest = this.deliveredKeys.values().next().value;
      if (oldest !== undefined) this.deliveredKeys.delete(oldest);
    }
    this.deliveredKeys.add(key);
  }

  private reserveDedupKeys(keys: readonly string[]): boolean {
    const clean = [...new Set(keys.filter(Boolean))];
    if (clean.length === 0) return true;
    if (this.dedupStore) {
      const nowMs = this.config.now();
      return this.dedupStore.reserveDedup(clean, nowMs, DEDUP_TTL_MS);
    }
    for (const k of clean) {
      if (this.seenDedupKeys.has(k)) return false;
    }
    for (const k of clean) {
      if (this.seenDedupKeys.size >= MAX_INMEM_DEDUP) {
        const oldest = this.seenDedupKeys.values().next().value;
        if (oldest !== undefined) this.seenDedupKeys.delete(oldest);
      }
      this.seenDedupKeys.add(k);
    }
    return true;
  }

  private commitDedupKeys(keys: readonly string[], meta?: { inboxSeq?: number; syncSeq?: number }): void {
    const clean = [...new Set(keys.filter(Boolean))];
    if (clean.length === 0) return;
    if (this.dedupStore) {
      this.dedupStore.commitDedup(clean, this.config.now(), DEDUP_TTL_MS, undefined, meta);
    }
  }

  private releaseDedupKeys(keys: readonly string[]): void {
    const clean = [...new Set(keys.filter(Boolean))];
    if (clean.length === 0) return;
    if (this.dedupStore) {
      this.dedupStore.releaseDedup(clean);
      return;
    }
    for (const k of clean) {
      this.seenDedupKeys.delete(k);
    }
  }

  private resolveAttachmentsDir(): string {
    if (this.config.attachmentsDir) return path.resolve(this.config.attachmentsDir);
    if (this.config.dataDir) return path.join(path.resolve(this.config.dataDir), 'attachments');
    return path.join(resolveDefaultLocalDataDir(), 'attachments');
  }

  private resolveAllowedUploadRoots(): readonly string[] | undefined {
    const roots = [
      ...this.config.uploadRoots,
      ...(this.config.getWorkFileRoots?.() ?? []),
      ...(this.config.attachmentsDir ? [this.config.attachmentsDir] : []),
      ...(this.config.dataDir ? [path.join(this.config.dataDir, 'attachments')] : []),
    ]
      .map((r) => trimString(r))
      .filter((r) => r.length > 0);
    return roots.length > 0 ? [...new Set(roots)] : undefined;
  }

  private async downloadInboundMedia(
    msgId: string,
    refs: readonly DingTalkInboundMediaRef[],
  ): Promise<ImAttachment[]> {
    if (refs.length === 0) return [];
    const attachments: ImAttachment[] = [];
    let realDir: string | null = null;
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i]!;
      try {
        const downloaded = await this.apiClient.downloadMessageFile(ref.downloadCode, {
          maxBytes: this.config.maxInboundMediaBytes,
        });
        if (!realDir) {
          realDir = ensureSafeAttachmentsDir(this.resolveAttachmentsDir());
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
        const finalPath = path.join(realDir, diskName);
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
        this.config.log?.('warn', 'dingtalk.inbound.media_download_failed', {
          msgId,
          kind: ref.kind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return attachments;
  }

  async start(ctx: ImAdapterContext): Promise<void> {
    if (this.started) return;
    if (ctx.connectorScope && !this.connectorScope) {
      this.connectorScope = ctx.connectorScope;
    }
    this.ctx = ctx;

    if (this.usesPairing) {
      const dbPath = this.config.stateDbPath;
      this.pairingHandler = prepareDingTalkPairing(this.config, dbPath, (staffId, conversationId) => {
        this.lastDmConversationId = conversationId;
        setBoundedMap(this.dmStaffByConversation, conversationId, staffId, MAX_KNOWN_CONVERSATIONS);
      });
    }

    this.started = true;
    this.lastError = null;
    const ac = new AbortController();
    this.abortController = ac;

    this.streamTask = runDingTalkStreamLoop(
      {
        config: this.config,
        apiClient: this.apiClient,
        onCallback: (frame) => this.handleStreamCallback(frame),
        onStatus: ({ connected, error }) => {
          this.connected = connected;
          this.lastError = error;
          if (connected) {
            this.lastEventAt = this.config.now();
          }
        },
      },
      ac.signal,
    ).catch((err: unknown) => {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
    });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.connected = false;
    const ac = this.abortController;
    this.abortController = null;
    ac?.abort();
    const task = this.streamTask;
    this.streamTask = null;
    if (task) {
      await task.catch(() => {});
    }
    this.ctx = null;
  }

  async reload(ctx: ImAdapterContext): Promise<void> {
    await this.stop();
    await this.start(ctx);
  }

  health(): ImAdapterHealth {
    if (!this.started) {
      return { channel: this.channel, status: 'stopped', detail: 'DingTalk Stream adapter stopped' };
    }
    if (this.connected && !this.lastError) {
      return {
        channel: this.channel,
        status: 'ready',
        detail: 'DingTalk Stream WebSocket connected',
        ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
      };
    }
    return {
      channel: this.channel,
      status: 'degraded',
      detail: this.lastError ?? 'Connecting to DingTalk Stream...',
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
    };
  }

  healthSnapshot(): ImAdapterHealth {
    return this.health();
  }

  async testProbe(): Promise<ChannelProbeResult> {
    return this.apiClient.probeCredentials(this.config.requestTimeoutMs);
  }

  getPairingState(): ImAdapterPairingState {
    if (!this.usesPairing) {
      return {
        required: false,
        paired: true,
        ...(this.config.ownerStaffId ? { ownerHint: maskDingTalkOwnerId(this.config.ownerStaffId) } : {}),
      };
    }
    if (this.config.ownerStaffId) {
      return {
        required: true,
        paired: true,
        ownerHint: maskDingTalkOwnerId(this.config.ownerStaffId),
      };
    }
    const token = readDingTalkPairingToken(this.config, this.config.stateDbPath);
    return {
      required: true,
      paired: false,
      ...(token ? { command: `/pair ${token}` } : {}),
    };
  }

  getLastConversationId(): string | null {
    return this.lastDmConversationId;
  }

  getDefaultConversationId(): string | null {
    if (this.config.defaultConversationId) return this.config.defaultConversationId;
    if (this.lastDmConversationId) return this.lastDmConversationId;
    if (this.config.ownerStaffId) return `staff:${this.config.ownerStaffId}`;
    return null;
  }

  isKnownGroupConversationId(conversationId: string): boolean {
    return this.knownGroupIds.has(conversationId);
  }

  getConversationWaitError(
    conversationId: string | null,
  ): { code: string; message: string; retryable: true } | null {
    if (conversationId) return null;
    if (this.getDefaultConversationId()) return null;
    return {
      code: this.usesPairing ? 'OWNER_PAIRING_REQUIRED' : 'NO_TARGET_CONVERSATION',
      message: this.usesPairing
        ? 'Waiting for DingTalk Owner /pair DM before outbound delivery'
        : 'Waiting for first DingTalk conversation',
      retryable: true,
    };
  }

  async handleStreamCallback(frame: DingTalkStreamFrame): Promise<void> {
    const topic = trimString(frame.headers?.topic);
    if (topic && topic !== DINGTALK_TOPIC_ROBOT) return;

    const protocolId = trimString(frame.headers?.messageId);

    if (typeof frame.data !== 'string' || !frame.data.trim()) return;
    let payload: DingTalkBotMessagePayload;
    try {
      const parsed = JSON.parse(frame.data);
      if (!isRecord(parsed)) return;
      payload = parsed as DingTalkBotMessagePayload;
    } catch {
      return;
    }

    const businessMsgId = trimString(payload.msgId);
    const msgId = businessMsgId || protocolId;
    if (!msgId) return;

    const dedupKeys: string[] = [];
    if (protocolId) dedupKeys.push(`proto:${protocolId}`);
    if (businessMsgId) dedupKeys.push(`msg:${businessMsgId}`);
    if (!this.reserveDedupKeys(dedupKeys)) return;

    let committed = false;
    try {
      const conversationId = trimString(payload.conversationId);
      if (!conversationId) {
        this.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }

      const isGroup = trimString(payload.conversationType) === '2';
      const senderStaffId = trimString(payload.senderStaffId);
      const senderId = senderStaffId || trimString(payload.senderId);
      if (!senderId) {
        this.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }

      const senderName = trimString(payload.senderNick) || senderId;
      const rawText = extractDingTalkMessageText(payload);
      const mediaRefs = extractDingTalkInboundMediaRefs(payload);
      if (!rawText && mediaRefs.length === 0) {
        this.commitDedupKeys(dedupKeys);
        committed = true;
        return;
      }

      this.lastEventAt = this.config.now();

      const sessionWebhook = trimString(payload.sessionWebhook);
      const webhookExpiry =
        typeof payload.sessionWebhookExpiredTime === 'number' && Number.isFinite(payload.sessionWebhookExpiredTime)
          ? payload.sessionWebhookExpiredTime
          : this.config.now() + 15 * 60_000;
      if (sessionWebhook) {
        setBoundedMap(
          this.webhooksByConversation,
          conversationId,
          { url: sessionWebhook, expiresAt: webhookExpiry },
          MAX_KNOWN_CONVERSATIONS,
        );
      }

      if (isGroup) {
        this.recordGroupConversationId(conversationId);
        // Group messages must mention the bot and come from the bound Owner.
        if (payload.isInAtList === false) {
          this.commitDedupKeys(dedupKeys);
          committed = true;
          return;
        }
        if (!this.config.ownerStaffId || !timingSafeEqualStr(senderId, this.config.ownerStaffId)) {
          this.commitDedupKeys(dedupKeys);
          committed = true;
          return;
        }
      } else {
        // Direct message: run single-Owner pairing gate when pairing is enabled.
        if (this.pairingHandler) {
          const pairingReply = this.pairingHandler(senderId, conversationId, rawText);
          if (pairingReply !== null) {
            if (pairingReply.length > 0) {
              await this.replyPairingMessage(conversationId, senderStaffId || senderId, sessionWebhook, pairingReply);
            }
            this.commitDedupKeys(dedupKeys);
            committed = true;
            return;
          }
        }
        if (this.config.ownerStaffId && !timingSafeEqualStr(senderId, this.config.ownerStaffId)) {
          this.commitDedupKeys(dedupKeys);
          committed = true;
          return;
        }
        this.recordDmConversation(conversationId, senderStaffId);
      }

      const activeCtx = this.ctx;
      if (!activeCtx) {
        this.releaseDedupKeys(dedupKeys);
        return;
      }

      const attachments = await this.downloadInboundMedia(msgId, mediaRefs);
      const text = appendInboundAttachmentsToText(rawText, attachments);

      const explicitIssueMatch = EXPLICIT_ISSUE_REF_RE.exec(text);
      const explicitIssueId = explicitIssueMatch ? explicitIssueMatch[1]!.toUpperCase() : null;

      const inbound: ImInboundMessage = {
        channel: this.channel,
        externalMessageId: msgId,
        conversationId,
        senderId,
        senderName,
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        receivedAt: this.config.now(),
        ...(typeof payload.createAt === 'number' && Number.isFinite(payload.createAt) && payload.createAt > 0
          ? { sourceCreatedAt: Math.floor(payload.createAt) }
          : {}),
        ...(explicitIssueId
          ? {
              routeHint: {
                targetActorId: 'root',
                issueId: explicitIssueId,
                readUrgency: 'now',
              },
            }
          : {}),
        ...(this.connectorScope ? { connectorInstanceId: this.connectorScope.instanceId } : {}),
        channelMeta: {
          conversationType: isGroup ? 'group' : 'dm',
          ...(senderStaffId ? { senderStaffId } : {}),
          ...(payload.robotCode ? { robotCode: payload.robotCode } : {}),
        },
      };

      const res = await activeCtx.onInbound(inbound);
      this.commitDedupKeys(dedupKeys, { inboxSeq: res?.inboxSeq, syncSeq: res?.syncSeq });
      committed = true;
    } catch (err: unknown) {
      if (!committed) {
        this.releaseDedupKeys(dedupKeys);
      }
      throw err;
    }
  }

  private async replyPairingMessage(
    conversationId: string,
    staffId: string,
    sessionWebhook: string,
    text: string,
  ): Promise<void> {
    try {
      if (sessionWebhook) {
        await this.apiClient.sendSessionWebhook(sessionWebhook, text, { preferPlainText: true });
        return;
      }
      if (staffId) {
        await this.apiClient.sendDirectMessage(staffId, text, { preferPlainText: true });
      }
    } catch (err: unknown) {
      this.config.log?.('warn', 'dingtalk.pairing.reply_failed', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async deliverChunk(params: {
    readonly conversationId: string;
    readonly chunk: string;
    readonly isGroup: boolean;
    readonly mappedStaff: string;
    readonly cachedWebhook?: { readonly url: string; readonly expiresAt: number };
    readonly preferSessionWebhook: boolean;
  }): Promise<DingTalkSendResponse | null> {
    const { conversationId, chunk, isGroup, mappedStaff, cachedWebhook, preferSessionWebhook } = params;
    const sendViaOpenApi = async (): Promise<DingTalkSendResponse | null> => {
      if (isGroup) return this.apiClient.sendGroupMessage(conversationId, chunk);
      if (mappedStaff) return this.apiClient.sendDirectMessage(mappedStaff, chunk);
      return null;
    };

    if (preferSessionWebhook && cachedWebhook) {
      try {
        return await this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
      } catch (err: unknown) {
        if (!isGroup && !mappedStaff) throw err;
        this.config.log?.('warn', 'dingtalk.outbound.session_webhook_fallback', {
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        const fallback = await sendViaOpenApi();
        if (fallback) return fallback;
        throw err;
      }
    }

    if (isGroup || mappedStaff) {
      try {
        const res = await sendViaOpenApi();
        if (res) return res;
      } catch (err: unknown) {
        if (!cachedWebhook) throw err;
        this.config.log?.('warn', 'dingtalk.outbound.openapi_fallback_webhook', {
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        return this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
      }
    }

    if (cachedWebhook) {
      return this.apiClient.sendSessionWebhook(cachedWebhook.url, chunk);
    }
    return null;
  }

  private async deliverAttachment(params: {
    readonly conversationId: string;
    readonly attachment: ImAttachment;
    readonly isGroup: boolean;
    readonly mappedStaff: string;
    readonly cachedWebhook?: { readonly url: string; readonly expiresAt: number };
  }): Promise<DingTalkSendResponse | null> {
    const { conversationId, attachment, isGroup, mappedStaff, cachedWebhook } = params;
    const isLink = attachment.kind === 'link' || attachment.type === 'link';
    if (isLink && attachment.url) {
      const label = (attachment.name || attachment.url).replace(/([[\]])/g, '\\$1');
      return this.deliverChunk({
        conversationId,
        chunk: `[${label}](${attachment.url})`,
        isGroup,
        mappedStaff,
        cachedWebhook,
        preferSessionWebhook: false,
      });
    }

    const isImg = isImageAttachment(attachment);
    const isAudio = attachment.kind === 'audio' || attachment.type === 'audio';
    let mediaId = trimString(attachment.fileKey);
    let fileName = trimString(attachment.name) || (attachment.localPath ? path.basename(attachment.localPath) : 'attachment');

    if (!mediaId) {
      const localPath = trimString(attachment.localPath);
      if (!localPath) {
        throw new DingTalkApiError('DingTalk outbound attachment requires localPath or fileKey', {
          code: 'DINGTALK_MEDIA_INVALID',
          retryable: false,
        });
      }
      const allowRoots = this.resolveAllowedUploadRoots();
      let buf: Buffer;
      let resolvedPath: string;
      try {
        const read = readFileSafelyForUpload(localPath, {
          maxBytes: this.config.maxOutboundMediaBytes,
          ...(allowRoots ? { allowRoots } : {}),
        });
        buf = read.buffer;
        resolvedPath = read.realPath;
      } catch (err: unknown) {
        if (err instanceof UploadSecurityError) {
          throw new DingTalkApiError(err.message, {
            code: `DINGTALK_MEDIA_${err.code}`,
            retryable: false,
          });
        }
        throw new DingTalkApiError(err instanceof Error ? err.message : String(err), {
          code: 'DINGTALK_MEDIA_READ_FAILED',
          retryable: false,
        });
      }
      if (buf.byteLength <= 0) {
        throw new DingTalkApiError(`DingTalk outbound attachment is empty: ${fileName}`, {
          code: 'DINGTALK_MEDIA_EMPTY',
          retryable: false,
        });
      }
      if (!trimString(attachment.name)) {
        fileName = path.basename(resolvedPath);
      }
      const mimeType = sniffMimeFromBytes(buf, attachment.mimeType ?? attachment.mime ?? null, isImg ? 'image' : isAudio ? 'audio' : 'file', fileName);
      mediaId = await this.apiClient.uploadMedia({
        type: isImg ? 'image' : isAudio ? 'voice' : 'file',
        data: buf,
        fileName,
        mimeType,
      });
    }

    const msgKey = isImg ? 'sampleImageMsg' : 'sampleFile';
    const rawExt = path.extname(fileName).replace(/^\./, '').toLowerCase() || 'file';
    const msgParam = isImg
      ? JSON.stringify({ photoURL: mediaId })
      : JSON.stringify({ mediaId, fileName, fileType: rawExt });

    if (isGroup) {
      return this.apiClient.sendGroupRobotMessage(conversationId, msgKey, msgParam);
    }
    if (mappedStaff) {
      return this.apiClient.sendDirectRobotMessage(mappedStaff, msgKey, msgParam);
    }
    if (cachedWebhook) {
      const fallbackText = isImg ? `[图片: ${fileName}]` : `[文件: ${fileName}]`;
      return this.apiClient.sendSessionWebhook(cachedWebhook.url, fallbackText);
    }
    return null;
  }

  async send(message: ImOutboundMessage): Promise<ImDeliveryReceipt> {
    const requestedInstance = message.connectorInstanceId?.trim();
    if (this.connectorScope && requestedInstance && requestedInstance !== this.connectorScope.instanceId) {
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: 'CONNECTOR_SCOPE_MISMATCH',
          message: 'Outbound message connector scope does not match this instance',
          retryable: false,
        },
      };
    }

    const conversationId = trimString(message.conversationId) || this.getDefaultConversationId() || '';
    if (!conversationId) {
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: this.usesPairing ? 'OWNER_PAIRING_REQUIRED' : 'NO_TARGET_CONVERSATION',
          message: 'No DingTalk target conversation available',
          retryable: true,
        },
      };
    }

    const formattedText = formatDingTalkDeliverableRefs(message.text, this.config.consoleBaseUrl);
    const chunks = splitDingTalkMarkdown(formattedText);
    const attachments = Array.isArray(message.attachments) ? message.attachments : [];
    if (chunks.length === 0 && attachments.length === 0) {
      return {
        ok: true,
        channel: this.channel,
        deliveredAt: this.config.now(),
      };
    }

    const isGroup = this.knownGroupIds.has(conversationId);
    const explicitStaff = conversationId.startsWith('staff:') ? conversationId.slice('staff:'.length).trim() : '';
    const mappedStaff = explicitStaff || this.dmStaffByConversation.get(conversationId) || this.config.ownerStaffId || '';
    const cachedWebhook = this.webhooksByConversation.get(conversationId);
    const freshWebhook =
      cachedWebhook && cachedWebhook.expiresAt > this.config.now() + WEBHOOK_EXPIRY_MARGIN_MS
        ? cachedWebhook
        : undefined;
    const preferSessionWebhook = Boolean(trimString(message.replyToExternalId));
    const baseIdempotencyKey = trimString(message.idempotencyKey);

    let lastQueryKey: string | undefined;
    try {
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        const chunkKey = baseIdempotencyKey
          ? chunks.length === 1 && attachments.length === 0
            ? baseIdempotencyKey
            : `${baseIdempotencyKey}:p${i + 1}/${chunks.length}`
          : '';
        if (chunkKey && this.hasDeliveredKey(chunkKey)) {
          continue;
        }
        const res = await this.deliverChunk({
          conversationId,
          chunk,
          isGroup,
          mappedStaff,
          cachedWebhook: freshWebhook,
          preferSessionWebhook,
        });
        if (res === null) {
          return {
            ok: false,
            channel: this.channel,
            deliveredAt: this.config.now(),
            error: {
              code: 'NO_TARGET_STAFF_ID',
              message: 'No DingTalk staffId or active sessionWebhook available for direct delivery',
              retryable: true,
            },
          };
        }
        if (res.processQueryKey) lastQueryKey = res.processQueryKey;
        if (chunkKey) {
          this.recordDeliveredKey(chunkKey, this.config.now());
        }
      }

      for (let i = 0; i < attachments.length; i += 1) {
        const att = attachments[i]!;
        const attDigest = createHash('sha256')
          .update(JSON.stringify([att.kind, att.name, att.localPath ?? '', att.fileKey ?? '', att.url ?? '']))
          .digest('hex')
          .slice(0, 16);
        const attKey = baseIdempotencyKey ? `${baseIdempotencyKey}:att:${i}:${attDigest}` : '';
        if (attKey && this.hasDeliveredKey(attKey)) {
          continue;
        }
        const res = await this.deliverAttachment({
          conversationId,
          attachment: att,
          isGroup,
          mappedStaff,
          cachedWebhook: freshWebhook,
        });
        if (res === null) {
          return {
            ok: false,
            channel: this.channel,
            deliveredAt: this.config.now(),
            error: {
              code: 'NO_TARGET_STAFF_ID',
              message: 'No DingTalk staffId or active sessionWebhook available for attachment delivery',
              retryable: true,
            },
          };
        }
        if (res.processQueryKey) lastQueryKey = res.processQueryKey;
        if (attKey) {
          this.recordDeliveredKey(attKey, this.config.now());
        }
      }

      return {
        ok: true,
        channel: this.channel,
        ...(lastQueryKey ? { externalMessageId: lastQueryKey } : {}),
        deliveredAt: this.config.now(),
      };
    } catch (err: unknown) {
      const apiErr = err instanceof DingTalkApiError ? err : null;
      return {
        ok: false,
        channel: this.channel,
        deliveredAt: this.config.now(),
        error: {
          code: apiErr?.code ?? (apiErr?.httpStatus ? `HTTP_${apiErr.httpStatus}` : 'DINGTALK_SEND_FAILED'),
          message: err instanceof Error ? err.message : String(err),
          retryable: apiErr ? apiErr.retryable : true,
        },
      };
    }
  }
}
