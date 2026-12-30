import type { FeishuBotIdentity } from '../types.ts';
import { unwrapPostObject } from './post.ts';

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

