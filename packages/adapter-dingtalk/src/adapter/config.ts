import fs from 'node:fs';
import {
  DEFAULT_DINGTALK_API_BASE,
  DEFAULT_DINGTALK_OAPI_BASE,
  DINGTALK_DEFAULT_REQUEST_TIMEOUT_MS,
  DINGTALK_MAX_INBOUND_MEDIA_BYTES,
  DINGTALK_MAX_OUTBOUND_MEDIA_BYTES,
  DINGTALK_MAX_MARKDOWN_CHARS,
  type DingTalkAdapterConfig,
  type DingTalkBotMessagePayload,
  type ResolvedDingTalkConfig,
} from '../types.ts';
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


export { setBoundedMap, trimString, isRecord, resolveContentRecord, ensureSafeAttachmentsDir };
