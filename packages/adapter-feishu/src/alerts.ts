import type { FeishuApiClient } from './api-client.ts';
import {
  createRequestAbortScope,
  feishuGuardedFetch,
  raceWithAbort,
  readJsonWithAbort,
  resolvePositiveTimeoutMs,
} from './http-timeout.ts';
import {
  FEISHU_CARD_MAX_BYTES,
  FEISHU_MEDIA_GENERIC_FALLBACK,
  FEISHU_MEDIA_OVERSIZE_FALLBACK,
  clipUtf8ByBytes,
  enforceFeishuCardByteLimit,
} from './markdown.ts';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  type FeishuInteractiveCard,
  type ResolvedFeishuConfig,
  type SystemAlertInput,
  type SystemAlertResult,
  type SystemAlertSeverity,
} from './types.ts';

const SEVERITY_COLOR: Readonly<Record<SystemAlertSeverity, string>> = {
  critical: 'red', error: 'red', warning: 'orange', info: 'blue',
};

const SEVERITY_LABEL: Readonly<Record<SystemAlertSeverity, string>> = {
  critical: '严重提醒', error: '异常提醒', warning: '注意提醒', info: '系统通知',
};

const ALERT_TITLE_MAX_CHARS = 120;
const ALERT_DETAIL_MAX_BYTES = 16_000;

const ROOT_ALERT_ACTOR_RE = /^(?:master|agent[\s_-]?1|root)$/i;
const BACKGROUND_ALERT_ACTOR_RE =
  /^(?:[a-z][a-z0-9._-]*:)?(?:(?:w-)?del-[a-z0-9._-]+|dream-[a-z0-9._-]+(?:-c\d+)?|(?:fork|worker|subagent)[-_]?\w*)$/i;
const PAREN_ALERT_ACTOR_RE = /^(.+?)\s*[（(]\s*([^）)]+?)\s*[）)]$/;
const ISSUE_ID_TOKEN_RE = /\b(I\d+)\b/i;

function formatBeijingTimestamp(tsMs: number): string {
  const date = new Date(tsMs + 8 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function formatAlertSourceLabel(rawSource: string | null | undefined): string {
  const trimmed = (rawSource ?? '').trim();
  if (!trimmed) return '系统服务';
  const parenMatch = PAREN_ALERT_ACTOR_RE.exec(trimmed);
  if (parenMatch) {
    const inner = parenMatch[2]!.trim();
    if (ROOT_ALERT_ACTOR_RE.test(inner)) return '主助手';
    if (BACKGROUND_ALERT_ACTOR_RE.test(inner)) return '后台协作任务';
  }
  if (ROOT_ALERT_ACTOR_RE.test(trimmed)) return '主助手';
  if (BACKGROUND_ALERT_ACTOR_RE.test(trimmed)) return '后台协作任务';
  const lower = trimmed.toLowerCase();
  if (lower === 'system') return '系统服务';
  if (lower === 'kernel' || lower === 'gateway' || lower === 'runner' || lower === 'execd' || lower === 'node') {
    return '系统服务';
  }
  if (lower === 'adapter-feishu' || lower.startsWith('feishu')) return '飞书通道';
  if (/^[a-z0-9._:/-]+$/i.test(trimmed)) return '系统服务';
  return sanitizeAlertProse(trimmed);
}

function sanitizeAlertProse(text: string): string {
  if (!text) return '';
  return text
    // Strip parenthesized internal actor IDs like "研究助手 (del-sim-123)" or "Master (agent1)"
    .replace(
      /(?:[^\s，。：；（）()【】「」]+?\s*)?[（(]\s*(?:master|agent[\s_-]?1|root)\s*[）)]/gi,
      '主助手',
    )
    .replace(
      /(?:[^\s，。：；（）()【】「」]+?\s*)?[（(]\s*(?:[a-z][a-z0-9._-]*:)?(?:(?:w-)?del-[a-z0-9._-]+|dream-[a-z0-9._-]+(?:-c\d+)?)\s*[）)]/gi,
      '后台协作任务',
    )
    // Replace standalone internal actor IDs (including adjacent CJK/punctuation boundaries)
    .replace(
      /(?<![a-z0-9._-])(?:[a-z][a-z0-9._-]*:)?(?:(?:w-)?del-[a-z0-9._-]+|dream-[a-z0-9._-]+(?:-c\d+)?)(?![a-z0-9._-])/gi,
      '后台协作任务',
    )
    .replace(
      /(?<![a-z0-9._-])agent[\s_-]?1(?![a-z0-9._-])/gi,
      '主助手',
    )
    // Strip raw FEISHU_MEDIA_* codes and raw English system alert keys
    .replace(/\bFEISHU_MEDIA_TOO_LARGE\b/g, FEISHU_MEDIA_OVERSIZE_FALLBACK)
    .replace(/\bFEISHU_MEDIA_[A-Z0-9_]+\b/g, FEISHU_MEDIA_GENERIC_FALLBACK)
    .replace(/\bSystem alert\s*(?:\([^)]*\))?/gi, '系统运行提醒')
    .replace(/\bKernel UDS unreachable on Feishu inbound\b/gi, '飞书消息接收暂时中断')
    .replace(/\brunner\.workspace_budget_blocked\b/gi, '工作区预算已达上限')
    .replace(/\bfeishu-inbound-kernel-unreachable\b/gi, '飞书消息接收暂时中断')
    .trim();
}

function extractAlertIssueId(alert: SystemAlertInput): string | null {
  const explicit = alert.issueId?.trim();
  if (explicit && /^I\d+$/i.test(explicit)) return explicit.toUpperCase();
  for (const field of [alert.title, alert.detail]) {
    if (!field) continue;
    const match = ISSUE_ID_TOKEN_RE.exec(field);
    if (match) return match[1]!.toUpperCase();
  }
  return null;
}

export function buildSystemAlertCard(alert: SystemAlertInput, tsMs: number): FeishuInteractiveCard {
  const severityLabel = SEVERITY_LABEL[alert.severity] ?? '异常提醒';
  const sanitizedTitle = sanitizeAlertProse((alert.title ?? '').trim()) || '系统运行提醒';
  const safeTitle =
    sanitizedTitle.length > ALERT_TITLE_MAX_CHARS
      ? `${sanitizedTitle.slice(0, ALERT_TITLE_MAX_CHARS)}...`
      : sanitizedTitle;
  const sourceLabel = formatAlertSourceLabel(alert.source);
  const issueId = extractAlertIssueId(alert);
  const rawDetail = sanitizeAlertProse(alert.detail?.trim() ?? '');
  let safeDetail = '';
  if (rawDetail) {
    const clipped = clipUtf8ByBytes(rawDetail, ALERT_DETAIL_MAX_BYTES);
    safeDetail = clipped.truncated ? `${clipped.text.trimEnd()}\n...(已截断)` : clipped.text;
  }
  const lines = [
    `**来源**：${sourceLabel}`,
    `**发生时间**：${formatBeijingTimestamp(tsMs)}`,
    ...(issueId ? [`**关联工单**：${issueId}`] : []),
    `**异常说明**：${safeDetail || safeTitle}`,
  ];
  const rawCard: FeishuInteractiveCard = {
    config: { wide_screen_mode: true, enable_forward: true },
    header: {
      template: SEVERITY_COLOR[alert.severity] ?? 'red',
      title: { tag: 'plain_text', content: `${severityLabel}｜${safeTitle}` },
    },
    elements: [{ tag: 'markdown', content: lines.join('\n') }],
  };
  return enforceFeishuCardByteLimit(rawCard, FEISHU_CARD_MAX_BYTES).card as unknown as FeishuInteractiveCard;
}

const MAX_ALERT_DEDUP_ENTRIES = 512;

/** Independent system alert channel with in-memory per-dedupKey cooldown; never throws. */
export class FeishuAlertChannel {
  private readonly config: ResolvedFeishuConfig;
  private readonly apiClient: FeishuApiClient;
  private readonly lastSentByKey = new Map<string, number>();

  constructor(config: ResolvedFeishuConfig, apiClient: FeishuApiClient) {
    this.config = config;
    this.apiClient = apiClient;
  }

  get dedupSize(): number {
    return this.lastSentByKey.size;
  }

  private recordSent(key: string, now: number, cooldownMs: number): void {
    if (this.lastSentByKey.has(key)) this.lastSentByKey.delete(key);
    this.lastSentByKey.set(key, now);
    if (this.lastSentByKey.size > MAX_ALERT_DEDUP_ENTRIES) {
      for (const [k, ts] of this.lastSentByKey) {
        if (now - ts >= cooldownMs) this.lastSentByKey.delete(k);
      }
      while (this.lastSentByKey.size > MAX_ALERT_DEDUP_ENTRIES) {
        const oldest = this.lastSentByKey.keys().next().value;
        if (oldest === undefined) break;
        this.lastSentByKey.delete(oldest);
      }
    }
  }

  async send(alert: SystemAlertInput): Promise<SystemAlertResult> {
    const primary = this.config.alertWebhookUrl ? 'webhook' : this.config.alertChatId ? 'chat_id' : 'none';
    if (primary === 'none') return { ok: false, target: 'none', error: 'No Feishu alert channel configured' };

    const now = this.config.now();
    const cooldownMs = Math.max(0, alert.cooldownMs ?? this.config.alertCooldownMs);
    const key = alert.dedupKey?.trim() || `${alert.severity}:${alert.source}:${alert.title}`;
    const prev = this.lastSentByKey.get(key);
    if (prev !== undefined && cooldownMs > 0 && now - prev < cooldownMs) {
      return { ok: true, deduplicated: true, target: primary };
    }

    try {
      const card = buildSystemAlertCard(alert, now);
      let webhookErr: string | undefined;
      if (this.config.alertWebhookUrl) {
        const scope = createRequestAbortScope({
          label: 'alertWebhook',
          timeoutMs: resolvePositiveTimeoutMs(undefined, this.config.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
        });
        try {
          await using guarded = await raceWithAbort(
            feishuGuardedFetch(this.config, this.config.alertWebhookUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json; charset=utf-8' },
              body: JSON.stringify({ msg_type: 'interactive', card }),
              signal: scope.signal,
            }),
            scope.signal,
            () => scope.createError(),
          );
          const res = guarded.response;
          const { parsedOk, value } = await readJsonWithAbort(res, scope.signal, () => scope.createError());
          const data = (
            parsedOk && value && typeof value === 'object' && !Array.isArray(value) ? value : null
          ) as { code?: number; StatusCode?: number; msg?: string; StatusMessage?: string } | null;
          const status = data?.code === undefined ? data?.StatusCode : data.code;
          if (res.ok && status === 0 && (data?.StatusCode === undefined || data.StatusCode === 0)) {
            this.recordSent(key, now, cooldownMs);
            return { ok: true, target: 'webhook' };
          }
          webhookErr = data?.msg ?? data?.StatusMessage ?? `Feishu alert webhook HTTP ${res.status} (code=${status ?? 'missing'})`;
        } catch (err) {
          webhookErr = (scope.timedOut || scope.externalAborted ? scope.createError() : err instanceof Error ? err : new Error(String(err))).message;
        } finally {
          scope.cleanup();
        }
      }
      if (this.config.alertChatId) {
        const receipt = await this.apiClient.postMessage(this.config.alertChatId, 'interactive', JSON.stringify(card), { receiveIdType: 'chat_id' });
        if (receipt.ok) {
          this.recordSent(key, now, cooldownMs);
          return { ok: true, target: 'chat_id', externalMessageId: receipt.externalMessageId };
        }
        return { ok: false, target: 'chat_id', error: receipt.error?.message ?? webhookErr };
      }
      return { ok: false, target: primary, error: webhookErr ?? 'Feishu alert delivery failed' };
    } catch (err) {
      return { ok: false, target: primary, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
