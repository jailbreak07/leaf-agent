// Guardrail 4: Outbound secret redaction for turn.progress, turn.complete, and manifest summaries.
// Uses redactSecrets() + findSecretViolation() from @leaf/platform so local env secrets can never leak out.

import { findSecretViolation, redactSecrets } from '../../../platform/src/index.ts';
import { MAX_CAPABILITY_MANIFEST_BYTES, type TurnCompleteFrame, type TurnProgressFrame, type TurnTelemetry } from '../protocol.ts';

export class OutboundSecretViolationError extends Error {
  readonly code: 'SECRET_VIOLATION' | 'MANIFEST_TOO_LARGE';

  constructor(code: 'SECRET_VIOLATION' | 'MANIFEST_TOO_LARGE', message: string) {
    super(message);
    this.name = 'OutboundSecretViolationError';
    this.code = code;
  }
}

const PRIVATE_POSIX_PATH_RE =
  /(?<![A-Za-z0-9._-])\/(?:srv|home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>()[\]{},;:]*[^\s"'`<>()[\]{},;:.]|\/[^\s"'`<>()[\]{},;:.])?/g;
const PRIVATE_WINDOWS_PATH_RE =
  /(?<![A-Za-z0-9._-])[A-Za-z]:\\Users\\[^\s"'`<>()[\]{},;:]*[^\s"'`<>()[\]{},;:.]/gi;
const RFC1918_IPV4_RE =
  /(?<![\d.])(?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g;

function scrubPrivateHostPathsAndLanIps(text: string): string {
  return text
    .replace(PRIVATE_POSIX_PATH_RE, '[REDACTED_PATH]')
    .replace(PRIVATE_WINDOWS_PATH_RE, '[REDACTED_PATH]')
    .replace(RFC1918_IPV4_RE, '[REDACTED_LAN_IP]');
}

/**
 * Redacts secret patterns, private host filesystem paths, and RFC1918 LAN IPs from outbound text;
 * fail-closed fallback if `findSecretViolation` still flags it.
 */
export function sanitizeOutboundText(text: string, maxLength?: number): string {
  let out = scrubPrivateHostPathsAndLanIps(redactSecrets(text));
  if (findSecretViolation(out, 'outboundText')) {
    // Secondary inline convergence pass in case path/IP scrubbing exposed a glued pattern,
    // before falling back to the fail-closed full-message guard below.
    out = scrubPrivateHostPathsAndLanIps(redactSecrets(out));
  }
  if (findSecretViolation(out, 'outboundText')) {
    out = '[REDACTED_SECRET_CONTENT]';
  }
  if (maxLength !== undefined && maxLength > 0 && out.length > maxLength) {
    return out.slice(0, maxLength);
  }
  return out;
}

function sanitizeTurnTelemetry(telemetry: TurnTelemetry): TurnTelemetry {
  return {
    ...telemetry,
    ...(telemetry.exitAttribution !== undefined
      ? { exitAttribution: sanitizeOutboundText(telemetry.exitAttribution, 512) }
      : {}),
  };
}

/**
 * Sanitizes outbound `turn.progress` payload fields (`summary`, `telemetry.exitAttribution`).
 */
export function sanitizeTurnProgressPayload(
  frame: Pick<TurnProgressFrame, 'summary' | 'telemetry'>,
  maxSummaryLen = 512,
): { summary?: string; telemetry?: TurnTelemetry } {
  const out: { summary?: string; telemetry?: TurnTelemetry } = {};
  if (frame.summary !== undefined) {
    out.summary = sanitizeOutboundText(frame.summary, maxSummaryLen);
  }
  if (frame.telemetry !== undefined) {
    out.telemetry = sanitizeTurnTelemetry(frame.telemetry);
  }
  return out;
}

/**
 * Sanitizes outbound `turn.complete` payload fields (`error`, `telemetry.exitAttribution`).
 */
export function sanitizeTurnCompletePayload(
  frame: Pick<TurnCompleteFrame, 'error' | 'telemetry'>,
  maxErrorLen = 4096,
): { error?: string; telemetry?: TurnTelemetry } {
  const out: { error?: string; telemetry?: TurnTelemetry } = {};
  if (frame.error !== undefined) {
    out.error = sanitizeOutboundText(frame.error, maxErrorLen);
  }
  if (frame.telemetry !== undefined) {
    out.telemetry = sanitizeTurnTelemetry(frame.telemetry);
  }
  return out;
}

function redactRecursive(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return sanitizeOutboundText(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) return undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const safeVal = redactRecursive(v, seen);
    if (typeof safeVal === 'string' && findSecretViolation({ [k]: safeVal }, k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = safeVal;
    }
  }
  return out;
}

/**
 * Recursively redacts an outbound summary/manifest object and verifies zero secret violations (fail-closed).
 */
export function sanitizeOutboundManifestSummary(
  manifest: Record<string, unknown>,
  opts: { maxBytes?: number } = {},
): Record<string, unknown> {
  const sanitized = redactRecursive(manifest) as Record<string, unknown>;
  return assertCleanOutboundManifest(sanitized, opts);
}

/**
 * Fail-closed verification that an outbound manifest contains zero secrets and stays within the 64 KiB cap.
 */
export function assertCleanOutboundManifest(
  manifest: Record<string, unknown>,
  opts: { maxBytes?: number } = {},
): Record<string, unknown> {
  const hit = findSecretViolation(manifest, 'capabilityManifest');
  if (hit) {
    throw new OutboundSecretViolationError('SECRET_VIOLATION', hit);
  }
  const maxBytes = opts.maxBytes ?? MAX_CAPABILITY_MANIFEST_BYTES;
  const bytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
  if (bytes > maxBytes) {
    throw new OutboundSecretViolationError(
      'MANIFEST_TOO_LARGE',
      `Outbound manifest exceeds ${maxBytes} bytes (${bytes})`,
    );
  }
  return structuredClone(manifest);
}
