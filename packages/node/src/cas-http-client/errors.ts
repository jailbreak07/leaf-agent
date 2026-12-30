// Error classes, retry/disk-full classifiers, HTTP error detail reader, and secret-redacted diagnostic formatters for CAS HTTP.

import { findSecretViolation } from '../../../platform/src/index.ts';
import { BlobIntegrityError, isRetryableCasPullError } from '../blob-store.ts';
import { sanitizeOutboundText } from '../guardrails/outbound-redaction-guard.ts';

const DISK_FULL_ERRNO_CODES = new Set(['ENOSPC', 'EDQUOT']);

export class CasTransportReconnectError extends Error {
  readonly code = 'CAS_TRANSPORT_RECONNECTED';
  readonly generation: number;
  readonly reason: string;

  constructor(reason: string, generation: number) {
    super(`CAS HTTP request aborted due to transport reconnect (${reason}, gen=${generation})`);
    this.name = 'CasTransportReconnectError';
    this.reason = reason;
    this.generation = generation;
  }
}

export class CasHttpError extends Error {
  readonly status: number;
  readonly method: string;
  readonly sha256: string;
  readonly detail?: string;
  readonly retryAfterMs?: number;

  constructor(method: string, sha256: string, status: number, detail?: string, retryAfterMs?: number) {
    super(`CAS HTTP ${method} ${sha256} failed with status ${status}${detail ? `: ${detail}` : ''}`);
    this.name = 'CasHttpError';
    this.status = status;
    this.method = method;
    this.sha256 = sha256;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
  }
}

function sanitizeInlineUrls(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s"'<>)\]]+/gi, (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return rawUrl.replace(/[?#].*$/, '');
    }
  });
}

function normalizeSingleLineDiagnostic(text: string, maxLen = 160): string {
  const cleaned = sanitizeInlineUrls(text)
    .replace(/<[^>]{1,128}>/g, ' ')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

function extractStructuredHttpErrorDetail(rawDetail: string | undefined): string {
  if (typeof rawDetail !== 'string' || !rawDetail.trim()) return '';
  const trimmed = rawDetail.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        code?: unknown;
        message?: unknown;
        error?: { code?: unknown; message?: unknown } | string;
      };
      const nested = parsed && typeof parsed.error === 'object' && parsed.error !== null ? parsed.error : undefined;
      const code = typeof nested?.code === 'string'
        ? nested.code.trim()
        : typeof parsed?.code === 'string'
          ? parsed.code.trim()
          : '';
      const msg = typeof nested?.message === 'string'
        ? nested.message.trim()
        : typeof parsed?.message === 'string'
          ? parsed.message.trim()
          : typeof parsed?.error === 'string'
            ? parsed.error.trim()
            : '';
      if (code && msg) return normalizeSingleLineDiagnostic(`${code}: ${msg}`);
      if (code) return normalizeSingleLineDiagnostic(code);
      if (msg) return normalizeSingleLineDiagnostic(msg);
    } catch {
      // Fall back to sanitized plain-text snippet when JSON is truncated or invalid.
    }
  }
  const titleMatch = /<title[^>]*>([^<]{1,160})<\/title>/i.exec(trimmed);
  if (titleMatch?.[1]) {
    const title = normalizeSingleLineDiagnostic(titleMatch[1]);
    if (title) return title;
  }
  return normalizeSingleLineDiagnostic(trimmed);
}

/**
 * Extracts a concise, single-line, secret-redacted underlying failure reason from a CAS upload error
 * (preserving HTTP method/status, structured Gateway error codes, or nested `fetch` errno/timeout causes).
 */
export function formatCasUploadFailureReason(cause: unknown, maxLength = 240): string {
  if (cause === undefined || cause === null) return '';
  if (typeof cause === 'string') {
    const clean = normalizeSingleLineDiagnostic(cause, maxLength);
    return clean ? sanitizeOutboundText(clean, maxLength) : '';
  }

  const codes: string[] = [];
  const messages: string[] = [];
  const names: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = cause;
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null && !seen.has(cur); depth += 1) {
    seen.add(cur);
    if (typeof cur === 'string') {
      const clean = normalizeSingleLineDiagnostic(cur, maxLength);
      if (clean && !messages.includes(clean)) messages.push(clean);
      break;
    }
    if (typeof cur !== 'object') break;

    const status = (cur as { status?: unknown }).status;
    if (typeof status === 'number' && Number.isFinite(status)) {
      const rawMethod = (cur as { method?: unknown }).method;
      const method = typeof rawMethod === 'string' && rawMethod.trim() ? `${rawMethod.trim().toUpperCase()} ` : '';
      const statusPart = `HTTP ${method}${Math.trunc(status)}`;
      const rawDetail = typeof (cur as { detail?: unknown }).detail === 'string'
        ? (cur as { detail: string }).detail
        : undefined;
      let extra = extractStructuredHttpErrorDetail(rawDetail);
      if (!extra && typeof (cur as { message?: unknown }).message === 'string') {
        const msg = (cur as { message: string }).message.trim();
        const casPrefixMatch = /^CAS HTTP [A-Z]+ [0-9a-f]{64} failed with status \d+(?::\s*(.*))?$/s.exec(msg);
        if (casPrefixMatch) {
          extra = extractStructuredHttpErrorDetail(casPrefixMatch[1]);
        } else if (msg) {
          extra = normalizeSingleLineDiagnostic(msg);
        }
      }
      const formatted = extra ? `${statusPart} (${extra})` : statusPart;
      return sanitizeOutboundText(formatted, maxLength);
    }

    const rawCode = (cur as { code?: unknown; errnoCode?: unknown }).code ?? (cur as { errnoCode?: unknown }).errnoCode;
    const isDomException = typeof DOMException !== 'undefined' && cur instanceof DOMException;
    if (
      (typeof rawCode === 'string' || (typeof rawCode === 'number' && !isDomException)) &&
      String(rawCode).trim()
    ) {
      const codeStr = normalizeSingleLineDiagnostic(String(rawCode), 64);
      if (codeStr && !codes.includes(codeStr)) codes.push(codeStr);
    }
    const rawMsg = (cur as { message?: unknown }).message;
    if (typeof rawMsg === 'string' && rawMsg.trim()) {
      const msgStr = normalizeSingleLineDiagnostic(rawMsg, maxLength);
      if (msgStr && !messages.includes(msgStr)) messages.push(msgStr);
    }
    const rawName = (cur as { name?: unknown }).name;
    if (typeof rawName === 'string' && rawName.trim() && rawName.trim() !== 'Error') {
      const nameStr = normalizeSingleLineDiagnostic(rawName, 64);
      if (nameStr && !names.includes(nameStr)) names.push(nameStr);
    }
    cur = (cur as { cause?: unknown }).cause;
  }

  const nonGenericMessages = messages.length > 1 || codes.length > 0
    ? messages.filter((m) => m.toLowerCase() !== 'fetch failed')
    : messages;
  const joinedMessages = (nonGenericMessages.length > 0 ? nonGenericMessages : messages).join(': ');
  const primaryCode = codes[0];
  let combined = joinedMessages;
  if (primaryCode) {
    if (!combined) {
      combined = primaryCode;
    } else if (!combined.includes(primaryCode)) {
      combined = `${primaryCode}: ${combined}`;
    }
  }
  if (!combined && names.length > 0) {
    combined = names[0]!;
  }
  if (!combined) return '';
  return sanitizeOutboundText(combined, maxLength);
}

export function formatRemoteCasUploadError(
  kind: 'artifact' | 'output' | 'deliverable',
  sha256: string,
  cause?: unknown,
  artifactPath?: string,
): string {
  const prefix = `remote_cas_${kind}_upload_failed:${sha256}`;
  const reason = formatCasUploadFailureReason(cause) || 'unknown_upload_error';
  const cleanPath = typeof artifactPath === 'string' && artifactPath.trim()
    ? sanitizeOutboundText(normalizeSingleLineDiagnostic(artifactPath, 160), 160)
    : '';
  const pathSuffix = cleanPath ? ` [path=${cleanPath}]` : '';
  const combined = `${prefix}: ${reason}${pathSuffix}`;
  if (findSecretViolation({ error: combined }, 'frame')) {
    return `${prefix}: [REDACTED_SECRET_CONTENT]`;
  }
  return combined;
}

export function retryAfterMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647 ? ms : undefined;
}

export async function readErrorDetail(res: Response): Promise<string> {
  if (!res.body || res.body.locked) return res.statusText?.trim() ?? '';
  const reader = res.body.getReader();
  const prefix = new Uint8Array(256);
  let used = 0;
  try {
    while (used < prefix.length) {
      const { done, value } = await reader.read();
      if (done || !value.byteLength) break;
      const part = value.subarray(0, prefix.length - used);
      prefix.set(part, used);
      used += part.length;
    }
    // Omit an incomplete UTF-8 sequence at the byte limit.
    const decoded = new TextDecoder().decode(prefix.subarray(0, used), { stream: used === prefix.length });
    return decoded.trim() ? decoded : (res.statusText?.trim() ?? '');
  } catch {
    // A broken error body must not obscure the HTTP status.
    return res.statusText?.trim() ?? '';
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function isLocalDiskFullError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur && typeof cur === 'object'; depth += 1) {
    const code = (cur as { code?: unknown; errnoCode?: unknown }).code ?? (cur as { errnoCode?: unknown }).errnoCode;
    if (typeof code === 'string' && DISK_FULL_ERRNO_CODES.has(code)) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export function isRetryableCasHttpPullError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (isLocalDiskFullError(err)) return false;
  return isRetryableCasPullError(err, callerSignal);
}

export function isRetryableCasPushError(err: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted) return false;
  if (err instanceof BlobIntegrityError || isLocalDiskFullError(err)) return false;
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code;
    if (code === 'ERR_BUFFER_TOO_LARGE') return false;
    const message = (err as { message?: unknown }).message;
    if (message === 'remote_sync_unavailable') return false;
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number') {
      return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 507);
    }
  }
  return true;
}
