/**
 * Outbound secret redaction utilities for @leaf/desktop.
 *
 * Combines canonical `redactSecrets()` / `findSecretViolation()` from `@leaf/platform` with
 * `@leaf/desktop/contracts`'s `redactSecretLike()` so CLI flags (`--token=...`, `--api-key '...'`),
 * URL userinfo/query secrets, Bearer/Basic headers, PEM keys, API keys, and `KEY=value`
 * assignments never cross the host bridge, audit trail, error payloads, or quick-dispatch text.
 */

import { findSecretViolation, redactSecrets } from '../../../packages/platform/src/index.ts';
import { REDACTION_MARK, redactSecretLike } from '../../../packages/platform/src/desktop-contracts/secrets.ts';

export { REDACTION_MARK };

export interface RedactTextResult {
  readonly text: string;
  readonly redacted: boolean;
}

/**
 * Redacts free-form outbound text (errors, logs, audit summaries, command summaries,
 * quick-dispatch prompts, and helper status details) via `@leaf/platform` `redactSecrets()`
 * followed by `@leaf/desktop/contracts` `redactSecretLike()`.
 */
export function redactOutboundFreeText(input: string): RedactTextResult {
  if (typeof input !== 'string' || input.length === 0) {
    return { text: '', redacted: false };
  }
  const stage1 = redactSecrets(input);
  // Normalize `[REDACTED...]` markers or remaining CLI/query/Basic patterns through redactSecretLike
  // while keeping idempotency for UI consumers that check for REDACTION_MARK (`•••`) or `[REDACTED]`.
  let out = redactSecretLike(stage1);
  if (out !== input) {
    out = out.replace(/\[REDACTED(?:_[A-Z0-9_]+)?\]/g, REDACTION_MARK);
  }
  if (findSecretViolation(out, 'outboundFreeText') !== null) {
    return { text: `[REDACTED:${REDACTION_MARK}]`, redacted: true };
  }
  return { text: out, redacted: out !== input };
}

/** Convenience string-only wrapper around `redactOutboundFreeText`. */
export function sanitizeFreeText(input: string): string {
  return redactOutboundFreeText(input).text;
}

// Preserve identifiers and timestamps while still applying platform redaction.
const STRUCTURAL_STRING_KEYS = new Set([
  'id',
  'nodeId',
  'taskId',
  'tierId',
  'suggestionId',
  'contractVersion',
  'sha256',
  'scannedAt',
  'updatedAt',
  'expiresAt',
  'engagedAt',
  'acceptedAt',
  'stagedAt',
  'at',
]);

const SECRET_NORMALIZED_SUBSTRINGS = [
  'password',
  'passwd',
  'clientsecret',
  'apikey',
  'accesstoken',
  'refreshtoken',
  'privatekey',
  'authorization',
  'cookie',
  'sessionkey',
] as const;

const SECRET_WORD_SET = new Set([
  'password',
  'passwd',
  'pwd',
  'secret',
  'authorization',
  'cookie',
  'bearer',
]);

function isSecretKeyHint(keyHint: string): boolean {
  if (!keyHint || keyHint === 'secretsUploaded' || STRUCTURAL_STRING_KEYS.has(keyHint)) {
    return false;
  }
  const normalized = keyHint.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (normalized.endsWith('token')) return true;
  for (const sub of SECRET_NORMALIZED_SUBSTRINGS) {
    if (normalized.includes(sub)) return true;
  }
  const words = keyHint
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (const w of words) {
    if (SECRET_WORD_SET.has(w)) return true;
  }
  return false;
}

/**
 * Deeply sanitizes an arbitrary outbound JSON-serializable payload before it crosses IPC or logs.
 * Counts how many string fields required secret redaction.
 */
export function redactOutboundPayload<T>(payload: T): { value: T; redactions: number } {
  let redactions = 0;
  const seen = new WeakSet<object>();

  const visit = (node: unknown, keyHint?: string): unknown => {
    if (typeof node === 'string') {
      if (keyHint !== undefined && isSecretKeyHint(keyHint)) {
        if (node.length === 0 || node === REDACTION_MARK) {
          return node;
        }
        redactions += 1;
        return REDACTION_MARK;
      }
      if (keyHint !== undefined && STRUCTURAL_STRING_KEYS.has(keyHint)) {
        const cleaned = redactSecrets(node);
        if (cleaned !== node) {
          redactions += 1;
          return cleaned.replace(/\[REDACTED(?:_[A-Z0-9_]+)?\]/g, REDACTION_MARK);
        }
        return cleaned;
      }
      const res = redactOutboundFreeText(node);
      if (res.redacted) redactions += 1;
      return res.text;
    }
    if (node === null || node === undefined || typeof node !== 'object') {
      return node;
    }
    if (seen.has(node)) {
      return undefined;
    }
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => visit(item, keyHint));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = visit(v, k);
    }
    return out;
  };

  return {
    value: visit(payload) as T,
    redactions,
  };
}

/** Redacts any Error or unknown thrown value into a safe message string. */
export function redactErrorMessage(err: unknown, fallback = '宿主操作失败'): RedactTextResult {
  if (err instanceof Error) {
    return redactOutboundFreeText(err.message || fallback);
  }
  if (typeof err === 'string' && err.trim().length > 0) {
    return redactOutboundFreeText(err);
  }
  if (typeof err === 'object' && err !== null) {
    const maybeMsg = (err as { message?: unknown }).message;
    if (typeof maybeMsg === 'string' && maybeMsg.trim().length > 0) {
      return redactOutboundFreeText(maybeMsg);
    }
  }
  return { text: fallback, redacted: false };
}
