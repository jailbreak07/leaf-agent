import type { ImAttachment } from '../../../gateway/src/index.ts';
import type { FeishuApiMessageItem, FeishuBotIdentity, FeishuResourceRef } from '../types.ts';
import { formatAttachment } from './attachments.ts';
import { isPostAtNodeBot } from './mentions.ts';
import { sniffImageMagicMime } from './mime.ts';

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
