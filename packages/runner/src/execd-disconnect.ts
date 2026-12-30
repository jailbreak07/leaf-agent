import type { ToolResultRecord } from './pi-core/calls.ts';
import { isReplaySafeTool } from './tools/builtin-tools.ts';

export const DEFAULT_EXECD_RECONNECT_BACKOFF_MS = 750;

const EXECD_DISCONNECT_CODES = new Set([
  'CLOSED', 'CONNECTION_FAILED', 'EXECD_DISCONNECTED', 'ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE',
]);
const EXECD_DISCONNECT_MSG_RE =
  /\b(execd\s+socket\s+(?:closed|error|write\s+failed)|socket\s+closed|socket\s+is\s+not\s+connected|socket\s+write\s+failed|failed\s+to\s+connect\s+to\s+leaf-execd|connect\s+enoent|enoent|econnrefused|econnreset|epipe|execd_disconnected)\b/i;
const EXECD_SPECIFIC_MSG_RE =
  /\b(execd\s+socket\s+(?:closed|error|write\s+failed)|execd_disconnected|failed\s+to\s+connect\s+to\s+leaf-execd)\b|connect\s+enoent\b.*execd/i;

export class ExecdDisconnectedError extends Error {
  readonly code = 'EXECD_DISCONNECTED';
  readonly tool?: string;
  readonly callId?: string;
  readonly originalMessage: string;

  constructor(detail: string, opts: { tool?: string; callId?: string } = {}) {
    const clean = detail.trim() || 'execd socket closed';
    super(/^execd_disconnected\b/i.test(clean) ? clean : `execd_disconnected: ${clean}`);
    this.name = 'ExecdDisconnectedError';
    this.originalMessage = clean;
    this.tool = opts.tool;
    this.callId = opts.callId;
  }
}

export function isExecdDisconnectMessage(text: string): boolean {
  return EXECD_DISCONNECT_MSG_RE.test(text);
}

export function isExecdDisconnectError(error: unknown): boolean {
  if (error instanceof ExecdDisconnectedError) return true;
  if (error && typeof error === 'object') {
    const code = 'code' in error ? String((error as { code?: unknown }).code ?? '').toUpperCase() : '';
    if (code === 'ABORTED') return false;
    if (EXECD_DISCONNECT_CODES.has(code)) return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (!msg || (/\baborted\b/i.test(msg) && !EXECD_SPECIFIC_MSG_RE.test(msg))) return false;
  return isExecdDisconnectMessage(msg);
}

const EXECD_PRE_DISPATCH_MSG_RE =
  /\b(failed\s+to\s+connect\s+to\s+leaf-execd|connect\s+(?:enoent|econnrefused)|execdclient\s+socket\s+is\s+not\s+connected|socket\s+is\s+not\s+connected)\b/i;

export function isNotDispatchedExecdError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const code = 'code' in error ? String((error as { code?: unknown }).code ?? '').toUpperCase() : '';
    if (code === 'CONNECTION_FAILED' || code === 'ENOENT' || code === 'ECONNREFUSED') return true;
    const data = 'data' in error ? (error as { data?: unknown }).data : undefined;
    if (data && typeof data === 'object' && (data as { dispatched?: unknown }).dispatched === false) return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return EXECD_PRE_DISPATCH_MSG_RE.test(msg);
}

export function isNotDispatchedExecdOutcome(
  record: Pick<ToolResultRecord, 'text' | 'meta'>,
): boolean {
  if (record.meta?.notDispatched === true) return true;
  if (record.meta?.outcome === 'not_run') return true;
  if (
    record.meta?.outcome !== 'unknown' &&
    record.meta?.exitCode === undefined &&
    EXECD_PRE_DISPATCH_MSG_RE.test(record.text)
  ) {
    return true;
  }
  return false;
}

export function isExecdDisconnectToolOutcome(
  record: Pick<ToolResultRecord, 'isError' | 'text' | 'meta'>,
): boolean {
  if (record.meta?.interrupted === true) return false;
  if (record.meta?.execdDisconnected === true) return true;
  if (!record.isError) return false;
  if (record.meta?.outcome === 'unknown' && isExecdDisconnectMessage(record.text)) return true;
  return EXECD_SPECIFIC_MSG_RE.test(record.text);
}

/**
 * Returns true ONLY when an execd disconnect failure is safe to auto-replay:
 * - the call is proven not dispatched before disconnect (e.g. ENOENT / CONNECTION_FAILED), OR
 * - the tool is explicitly read-only / idempotent (`read`).
 * Non-idempotent tools whose outcome is `unknown` after dispatch MUST NOT be auto-replayed.
 */
export function canAutoReplayExecdDisconnect(
  record: Pick<ToolResultRecord, 'isError' | 'text' | 'meta'>,
  toolName?: string,
): boolean {
  if (!isExecdDisconnectToolOutcome(record)) return false;
  if (isNotDispatchedExecdOutcome(record)) return true;
  const effectiveTool = toolName ?? record.meta?.tool ?? '';
  return isReplaySafeTool(effectiveTool);
}
