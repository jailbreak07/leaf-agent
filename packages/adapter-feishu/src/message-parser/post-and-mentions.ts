import type { ImAttachment } from '../../../gateway/src/index.ts';
import type { FeishuApiMessageItem, FeishuBotIdentity, FeishuResourceRef } from '../types.ts';
import { formatAttachment } from './attachments-and-mime.ts';
import { sniffImageMagicMime } from './attachments-and-mime.ts';

export function unwrapPostObject(contentObj: Record<string, unknown>): Record<string, unknown> {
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

export function extractPostText(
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

export function isPostAtNodeBot(node: Record<string, unknown>, botIdentity?: FeishuBotIdentity): boolean {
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

