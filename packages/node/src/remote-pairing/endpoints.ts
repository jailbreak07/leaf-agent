// Control-plane endpoint normalization, host classification, secret redaction,
// and Node fetch error diagnostics for remote node pairing.

import crypto from 'node:crypto';
import os from 'node:os';
import {
  findBlockedPairingAddressReason,
  redactSecrets,
} from '../../../platform/src/index.ts';
import { sanitizeNodeIdCandidate } from '../leaf-sig.ts';
import type { ControlPlaneEndpoints } from './contracts.ts';

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const LEADING_SCHEME_OR_SLASHES_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/|:\/\/|\/\/)?/;

const TLS_ERROR_CODE_RE =
  /^(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|HOSTNAME_MISMATCH)/;
const TLS_ERROR_MESSAGE_RE =
  /self[- ]signed certificate|unable to verify the first certificate|certificate has expired|hostname\/ip does not match certificate|tls|ssl routines/i;
const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

export function sanitizeUrlForError(raw: string): string {
  if (EXPLICIT_SCHEME_RE.test(raw)) {
    try {
      const parsed = new URL(raw);
      const hasAmbiguousAt =
        parsed.pathname.includes('@') || parsed.search.includes('@') || parsed.hash.includes('@');
      if (!hasAmbiguousAt) {
        const hasCreds = Boolean(parsed.username || parsed.password);
        const hasQueryOrHash = parsed.search.length > 0 || parsed.hash.length > 0;
        const base = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
        const tags: string[] = [];
        if (hasCreds) tags.push('credentials-redacted');
        if (hasQueryOrHash) tags.push('query-redacted');
        return redactSecrets(tags.length > 0 ? `${base} [${tags.join(', ')}]` : base);
      }
    } catch {
      // fall through to defensive fallback below
    }
  }
  const firstQueryOrHash = raw.search(/[?#]/);
  const hadQueryOrHash = firstQueryOrHash >= 0;
  const tags: string[] = [];
  let sanitized = raw;
  const lastAt = raw.lastIndexOf('@');
  if (lastAt >= 0) {
    const schemePrefix = LEADING_SCHEME_OR_SLASHES_RE.exec(raw.slice(0, lastAt))?.[0] ?? '';
    if (firstQueryOrHash >= 0 && lastAt > firstQueryOrHash) {
      sanitized = `${schemePrefix}[REDACTED]`;
    } else {
      const postAt = raw.slice(lastAt).replace(/[?#][\s\S]*$/, '');
      sanitized = `${schemePrefix}[REDACTED]${postAt}`;
    }
    tags.push('credentials-redacted');
  } else {
    sanitized = raw.replace(/[?#][\s\S]*$/, '');
  }
  if (hadQueryOrHash) tags.push('query-redacted');
  return redactSecrets(tags.length > 0 ? `${sanitized} [${tags.join(', ')}]` : sanitized);
}

export function scrubCodeAndSecrets(text: string, code: string): string {
  const withoutCode = code ? text.split(code).join('[REDACTED_CODE]') : text;
  return redactSecrets(withoutCode);
}

export function scrubAuthSecrets(text: string, authToken?: string, passphrase?: string): string {
  let out = text;
  if (authToken) out = out.split(authToken).join('[REDACTED_TOKEN]');
  if (passphrase) out = out.split(passphrase).join('[REDACTED_PASSPHRASE]');
  return redactSecrets(out);
}

function fetchFailureHint(
  primaryCode: string | undefined,
  detail: string,
  isTimeout: boolean,
  timeoutMs?: number,
): string | undefined {
  if (primaryCode === 'ECONNREFUSED') {
    return 'check that the Leaf gateway is running and listening on the target port';
  }
  if (primaryCode === 'ENOTFOUND' || primaryCode === 'EAI_AGAIN' || primaryCode === 'EAI_NODATA') {
    return 'check the gateway hostname and DNS settings';
  }
  if (isTimeout) {
    return `request timed out${timeoutMs ? ` after ${timeoutMs}ms` : ''}; check network reachability and firewall rules`;
  }
  if (primaryCode === 'EHOSTUNREACH' || primaryCode === 'ENETUNREACH') {
    return 'host or network unreachable; check LAN/VPN routing and firewall rules';
  }
  if (primaryCode === 'ECONNRESET' || primaryCode === 'EPIPE' || primaryCode === 'UND_ERR_SOCKET') {
    return 'connection closed unexpectedly by remote host or proxy';
  }
  if (primaryCode === 'EPROTO') {
    return 'TLS/protocol handshake failed; verify whether the URL scheme (http vs https) matches the gateway port';
  }
  if ((primaryCode && TLS_ERROR_CODE_RE.test(primaryCode)) || TLS_ERROR_MESSAGE_RE.test(detail)) {
    return 'TLS certificate verification failed; check the HTTPS certificate, trust chain, and hostname';
  }
  return undefined;
}

/**
 * Unpacks Node 24 `fetch` (`undici`) `TypeError("fetch failed", { cause })`, nested `AggregateError`s,
 * and `AbortSignal.timeout()` `TimeoutError`s so underlying `ECONNREFUSED` / `ENOTFOUND` / `ETIMEDOUT` / TLS
 * codes and actionable troubleshooting hints are preserved instead of collapsing to `"fetch failed"`.
 */
export function describeFetchFailure(err: unknown, timeoutMs?: number): string {
  if (!(err instanceof Error) && (typeof err !== 'object' || err === null)) {
    return String(err);
  }
  const codes: string[] = [];
  const messages: string[] = [];
  const names = new Set<string>();
  const visited = new Set<unknown>();

  const visit = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object' || visited.has(node) || depth > 8) return;
    visited.add(node);
    const rec = node as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (typeof rec.name === 'string' && rec.name.trim()) {
      names.add(rec.name.trim());
    }
    if (typeof rec.code === 'string' && rec.code.trim()) {
      const c = rec.code.trim();
      if (!codes.includes(c)) codes.push(c);
    }
    if (typeof rec.message === 'string') {
      const m = rec.message.trim();
      if (m && m.toLowerCase() !== 'fetch failed' && !messages.includes(m)) {
        messages.push(m);
      }
    }
    if (Array.isArray(rec.errors)) {
      for (const sub of rec.errors) visit(sub, depth + 1);
    }
    if (rec.cause !== undefined) {
      visit(rec.cause, depth + 1);
    }
  };

  visit(err, 0);

  const isTimeout =
    names.has('TimeoutError') || codes.some((c) => TIMEOUT_ERROR_CODES.has(c));
  const primaryCode = codes[0] ?? (names.has('TimeoutError') ? 'ETIMEDOUT' : undefined);
  const topMsg =
    err instanceof Error
      ? err.message.trim()
      : typeof (err as { message?: unknown }).message === 'string'
        ? ((err as { message: string }).message.trim())
        : String(err).trim();

  const detail =
    messages.length > 0
      ? messages.join('; ')
      : topMsg || primaryCode || 'network request failed';
  const base =
    primaryCode && !detail.includes(primaryCode) ? `${primaryCode}: ${detail}` : detail;
  const hint = fetchFailureHint(primaryCode, detail, isTimeout, timeoutMs);
  return hint ? `${base} (${hint})` : base;
}

/**
 * Normalizes a Control Plane HTTP(S) or WS(S) endpoint into canonical `{ baseUrl, wsUrl }`.
 * Preserves reverse-proxy subpaths and rejects embedded credentials, query strings, fragments,
 * and unsupported protocols.
 */
export function normalizeControlPlaneEndpoints(rawUrl: string): ControlPlaneEndpoints {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Control plane URL must be a non-empty http(s):// or ws(s):// URL');
  }
  const trimmed = rawUrl.trim();
  if (!EXPLICIT_SCHEME_RE.test(trimmed)) {
    throw new Error(`Invalid control plane URL "${sanitizeUrlForError(trimmed)}"`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid control plane URL "${sanitizeUrlForError(trimmed)}"`);
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:' && proto !== 'ws:' && proto !== 'wss:') {
    throw new Error(
      `Unsupported control plane URL protocol "${proto}" in "${sanitizeUrlForError(trimmed)}" (expected http:, https:, ws:, or wss:)`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(`Control plane URL "${sanitizeUrlForError(trimmed)}" is missing a hostname`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Embedded credentials are forbidden in control plane URL "${sanitizeUrlForError(trimmed)}"`);
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error(`Query strings and fragments are forbidden in control plane URL "${sanitizeUrlForError(trimmed)}"`);
  }
  const blocked = findBlockedPairingAddressReason(parsed.hostname);
  if (blocked) throw new Error(`Invalid control plane URL (SSRF protection): ${blocked}`);

  const isSecure = proto === 'https:' || proto === 'wss:';
  const httpProto = isSecure ? 'https:' : 'http:';
  const wsProto = isSecure ? 'wss:' : 'ws:';

  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath === '/ws/node') {
    cleanPath = '';
  } else if (cleanPath.endsWith('/ws/node')) {
    cleanPath = cleanPath.slice(0, -'/ws/node'.length).replace(/\/+$/, '');
  }

  const baseUrl = `${httpProto}//${parsed.host}${cleanPath}`;
  const wsUrl = `${wsProto}//${parsed.host}${cleanPath}/ws/node`;
  return { baseUrl, wsUrl };
}

/**
 * Pre-normalizes a candidate nodeId (defaulting to `os.hostname()`) into `SAFE_LEAF_NODE_ID_RE`.
 */
export function normalizeRemoteCandidateNodeId(rawNodeId?: string): string {
  return sanitizeNodeIdCandidate(rawNodeId ?? os.hostname() ?? '', {
    fallback: () => `node-${crypto.randomBytes(3).toString('hex')}`,
  });
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function isLocalOrPrivateIpv4Octets(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function parseIpv6GroupsForPairing(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  if (!lower.includes(':')) return null;
  let normalized = lower;
  const lastColon = normalized.lastIndexOf(':');
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes('.')) {
    const parts = tail.split('.');
    if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
    const octets = parts.map((p) => Number.parseInt(p, 10));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups.length === 8 ? groups : null;
}

export function isLocalOrPrivatePairingHost(hostnameOrIp: string): boolean {
  const cleaned = hostnameOrIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .replace(/\.+$/, '');
  if (!cleaned) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(cleaned);
  if (v4) {
    const a = Number.parseInt(v4[1]!, 10);
    const b = Number.parseInt(v4[2]!, 10);
    const c = Number.parseInt(v4[3]!, 10);
    const d = Number.parseInt(v4[4]!, 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    return isLocalOrPrivateIpv4Octets(a, b);
  }
  const groups = parseIpv6GroupsForPairing(cleaned);
  if (groups) {
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 <= 1) {
      return true;
    }
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfec0) {
      return true;
    }
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isLocalOrPrivateIpv4Octets(g6 >> 8, g6 & 0xff);
    }
    return false;
  }
  if (cleaned === 'localhost' || cleaned.endsWith('.localhost') || !cleaned.includes('.')) {
    return true;
  }
  return (
    cleaned.endsWith('.local') ||
    cleaned.endsWith('.lan') ||
    cleaned.endsWith('.internal') ||
    cleaned.endsWith('.home.arpa') ||
    cleaned.endsWith('.localdomain') ||
    cleaned.endsWith('.intranet')
  );
}

export function isWildcardHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

export function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export function isWildcardBaseUrl(rawUrl: string): boolean {
  try {
    return isWildcardHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}
