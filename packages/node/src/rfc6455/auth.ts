// WebSocket upgrade authentication classification and timing-safe Bearer token verification.

import crypto from 'node:crypto';
import type http from 'node:http';
import type { NodePlacement } from '../protocol.ts';

export type AuthResult =
  | boolean
  | {
    ok: boolean;
    reason?: string;
    retryable?: boolean;
    httpStatus?: number;
    retryAfterSeconds?: number;
    authScheme?: 'bearer' | 'leafsig';
    allowedNodeId?: string;
    allowedPlacement?: NodePlacement;
    allowedCapabilities?: readonly string[];
    keyId?: string;
    deviceLabel?: string;
  };

export interface AuthFailureHttpResponse {
  statusCode: 401 | 403 | 503;
  statusText: 'Unauthorized' | 'Forbidden' | 'Service Unavailable';
  retryable: boolean;
  reason?: string;
  headers: Record<string, string>;
}

export const TRANSIENT_AUTH_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'lookup_error',
  'nonce_cache_full',
  'service_unavailable',
  'backend_unavailable',
  'upstream_unavailable',
  'transient_error',
]);

export const RECOVERABLE_AUTH_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'clock_skew_exceeded',
]);

const FORBIDDEN_AUTH_FAILURE_REASONS: ReadonlySet<string> = new Set([
  'forbidden',
  'permission_denied',
  'capability_denied',
  'placement_denied',
]);

const EXPLICIT_REVOKED_AUTH_REASONS: ReadonlySet<string> = new Set([
  'credential_revoked',
  'revoked',
  'node_revoked',
  'invalid_node_token',
]);

export const SAFE_AUTH_REASON_HEADER_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function isTransientAuthFailureReason(reason: string | undefined): boolean {
  if (typeof reason !== 'string') return false;
  return TRANSIENT_AUTH_FAILURE_REASONS.has(reason.trim().toLowerCase());
}

export function isRecoverableAuthFailureReason(reason: string | undefined): boolean {
  if (typeof reason !== 'string') return false;
  return RECOVERABLE_AUTH_FAILURE_REASONS.has(reason.trim().toLowerCase());
}

export function classifyAuthFailure(authRes: AuthResult | undefined): AuthFailureHttpResponse {
  const obj = typeof authRes === 'object' && authRes !== null ? authRes : null;
  const reason = typeof obj?.reason === 'string' && obj.reason.trim().length > 0 ? obj.reason.trim() : undefined;
  const normReason = reason?.toLowerCase();

  if (obj?.retryable === true || obj?.httpStatus === 503 || isTransientAuthFailureReason(normReason)) {
    const rawRetryAfter = obj?.retryAfterSeconds;
    const retryAfterSeconds =
      typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
        ? Math.max(1, Math.min(60, Math.ceil(rawRetryAfter)))
        : 1;
    const headers: Record<string, string> = { 'Retry-After': String(retryAfterSeconds) };
    if (reason && SAFE_AUTH_REASON_HEADER_RE.test(reason)) {
      headers['X-Leaf-Auth-Reason'] = reason;
    }
    return {
      statusCode: 503,
      statusText: 'Service Unavailable',
      retryable: true,
      ...(reason !== undefined ? { reason } : {}),
      headers,
    };
  }

  if (obj?.httpStatus === 403 || (normReason !== undefined && FORBIDDEN_AUTH_FAILURE_REASONS.has(normReason))) {
    const headerReason = normReason && SAFE_AUTH_REASON_HEADER_RE.test(normReason) ? normReason : 'forbidden';
    return {
      statusCode: 403,
      statusText: 'Forbidden',
      retryable: false,
      ...(reason !== undefined ? { reason } : {}),
      headers: { 'X-Leaf-Auth-Reason': headerReason },
    };
  }

  if (isRecoverableAuthFailureReason(normReason) && normReason) {
    return {
      statusCode: 401,
      statusText: 'Unauthorized',
      retryable: true,
      reason,
      headers: { 'X-Leaf-Auth-Reason': normReason },
    };
  }

  const headers: Record<string, string> = {};
  if (normReason && EXPLICIT_REVOKED_AUTH_REASONS.has(normReason) && SAFE_AUTH_REASON_HEADER_RE.test(normReason)) {
    headers['X-Leaf-Auth-Reason'] = normReason;
  }
  return {
    statusCode: 401,
    statusText: 'Unauthorized',
    retryable: false,
    ...(reason !== undefined ? { reason } : {}),
    headers,
  };
}

export function verifyBearerToken(expected: string, provided: string | undefined): boolean {
  if (!expected || typeof provided !== 'string') return false;
  const token = provided.replace(/^bearer\s+/i, '');
  if (!token) return false;
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(expected, 'utf8').digest(),
    crypto.createHash('sha256').update(token, 'utf8').digest(),
  );
}

export function createTokenAuthenticator(
  nodeTokens: Readonly<Record<string, string>>,
): (req: http.IncomingMessage) => AuthResult {
  const entries = Object.entries(nodeTokens);
  return (req: http.IncomingMessage): AuthResult => {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !/^bearer\s+\S+/i.test(auth)) return { ok: false };
    let matched: string | undefined;
    for (const [nodeId, expected] of entries) if (verifyBearerToken(expected, auth)) matched = nodeId;
    return matched !== undefined ? { ok: true, allowedNodeId: matched } : { ok: false };
  };
}
