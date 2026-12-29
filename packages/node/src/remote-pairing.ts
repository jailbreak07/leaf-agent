// Remote Execution Node pairing client (`POST /api/nodes/pair/exchange`) and `0600` identity store.
// Persists `<dataDir>/remote-node-identity.json` atomically with strict symlink/permission/TOCTOU checks.

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  PrivateFileError,
  assertNotProdResourceInTest,
  checkResolvedDnsForSsrf,
  createPinnedFetch,
  findBlockedPairingAddressReason,
  isWindowsPathLike,
  normalizeGatewayConnectUrl,
  readDesktopLanPassphrase,
  readEnvVar,
  readRegularFileStrictSync,
  redactSecrets,
  resolveConfiguredPath,
  resolveDefaultLocalDataDir,
  shouldProxyUrl,
  type DnsPin,
  writeAtomicPrivateFileSync,
} from '../../platform/src/index.ts';
import {
  SAFE_LEAF_NODE_ID_RE,
  generateNodeEd25519Keypair,
  sanitizeNodeIdCandidate,
  verifyMatchingEd25519Keypair,
} from './leaf-sig.ts';

export const REMOTE_NODE_IDENTITY_FILENAME = 'remote-node-identity.json';
export const REMOTE_NODE_IDENTITY_SCHEMA_VERSION = 1 as const;
export const DEFAULT_PAIRING_TIMEOUT_MS = 15_000;
export const MAX_REMOTE_IDENTITY_FILE_BYTES = 32_768;

const CONFLICT_BASE_MAX_LEN = 57; // 57 + '-' + 6 hex chars = 64
const MAX_CONFLICT_RETRIES = 3;
const MAX_DEVICE_LABEL_LEN = 128;
const CODE_FORBIDDEN_CHAR_RE = /\s|[\x00-\x1f\x7f]/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;

export interface ControlPlaneEndpoints {
  baseUrl: string;
  wsUrl: string;
}

export interface PersistedRemoteNodeIdentity {
  schemaVersion: 1;
  nodeId: string;
  credentialId: string;
  keyAlg: 'ed25519';
  publicKeyPem: string;
  privateKeyPem: string;
  baseUrl: string;
  wsUrl: string;
  pairedAt: number;
  deviceLabel?: string;
}

export interface PairRemoteNodeOptions {
  url: string;
  code: string;
  nodeId?: string;
  explicitNodeId?: boolean;
  deviceLabel?: string;
  dataDir?: string;
  identityPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  os?: string;
  arch?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface PairRemoteNodeResult {
  identity: PersistedRemoteNodeIdentity;
  identityPath: string;
}

export interface CreateNodePairingCodeOptions {
  url: string;
  deviceLabel?: string;
  ttlMs?: number;
  authToken?: string;
  passphrase?: string;
  localDataDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface CreateNodePairingCodeResult {
  pairId: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  deviceLabel: string | null;
  baseUrl: string;
  wsUrl: string;
  pairCommand: string | null;
  loopbackOnly?: boolean;
  lanAddresses?: string[];
  warning?: string;
}

export interface LoadRemoteNodeIdentityOptions {
  dataDir?: string;
  identityPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const LEADING_SCHEME_OR_SLASHES_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/|:\/\/|\/\/)?/;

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

function scrubCodeAndSecrets(text: string, code: string): string {
  const withoutCode = code ? text.split(code).join('[REDACTED_CODE]') : text;
  return redactSecrets(withoutCode);
}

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
 * and `AbortSignal.timeout()` `TimeoutError`s so底层 `ECONNREFUSED` / `ENOTFOUND` / `ETIMEDOUT` / TLS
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

function sanitizeDeviceLabel(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim().slice(0, MAX_DEVICE_LABEL_LEN);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function resolveRemoteNodeIdentityPath(opts: LoadRemoteNodeIdentityOptions = {}): string {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (opts.identityPath?.trim()) {
    return resolveConfiguredPath(opts.identityPath.trim(), platform);
  }
  const rawDataDir =
    opts.dataDir?.trim() ||
    readEnvVar(env, 'LEAF_DATA_DIR', platform)?.trim() ||
    resolveDefaultLocalDataDir({ env, homeDir: opts.homeDir, platform });
  const resolvedDir = resolveConfiguredPath(rawDataDir, platform);
  return platform === 'win32' || isWindowsPathLike(resolvedDir)
    ? path.win32.join(resolvedDir, REMOTE_NODE_IDENTITY_FILENAME)
    : path.join(resolvedDir, REMOTE_NODE_IDENTITY_FILENAME);
}

function canonicalizeExistingParentDir(dirPath: string): { exists: boolean; canonicalDir: string } {
  try {
    const real = fs.realpathSync(dirPath);
    const st = fs.statSync(real);
    if (!st.isDirectory()) {
      throw new Error(`Remote node identity directory "${dirPath}" is not a directory`);
    }
    return { exists: true, canonicalDir: real };
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, canonicalDir: path.resolve(dirPath) };
    }
    throw err;
  }
}

function assertTargetRegularOrMissing(targetPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(
      `Refusing to access remote node identity at "${targetPath}": ${st.isSymbolicLink() ? 'symlinks are forbidden' : 'target must be a regular file'}`,
    );
  }
}

function persistRemoteIdentityAtomically(
  rawIdentityPath: string,
  identity: PersistedRemoteNodeIdentity,
  env: NodeJS.ProcessEnv,
): string {
  const isWin = process.platform === 'win32';
  const rawParentDir = path.dirname(rawIdentityPath);
  const fileName = path.basename(rawIdentityPath);

  assertNotProdResourceInTest(rawIdentityPath, 'data_dir', env);
  fs.mkdirSync(rawParentDir, isWin ? { recursive: true } : { recursive: true, mode: 0o700 });

  const canonicalParentDir = fs.realpathSync(rawParentDir);
  if (!fs.statSync(canonicalParentDir).isDirectory()) {
    throw new Error(`Remote node identity directory "${rawParentDir}" is not a directory`);
  }

  const finalPath = path.join(canonicalParentDir, fileName);
  assertNotProdResourceInTest(finalPath, 'data_dir', env);

  try {
    writeAtomicPrivateFileSync(finalPath, `${JSON.stringify(identity, null, 2)}\n`, {
      mode: 0o600,
      dirMode: 0o700,
      ensureDir: false,
      fsyncParentDir: false,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && (err.code === 'SYMLINK' || err.code === 'NON_REGULAR')) {
      throw new Error(
        `Refusing to access remote node identity at "${finalPath}": ${err.code === 'SYMLINK' ? 'symlinks are forbidden' : 'target must be a regular file'}`,
      );
    }
    throw err instanceof PrivateFileError && err.cause !== undefined ? err.cause : err;
  }
  return finalPath;
}

/**
 * Pairs a remote Execution Node via `POST ${baseUrl}/api/nodes/pair/exchange` and atomically
 * persists a `0600` Ed25519 identity file (`remote-node-identity.json`).
 */
export async function pairRemoteNode(opts: PairRemoteNodeOptions): Promise<PairRemoteNodeResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => Date.now());
  const timeoutMs = Math.max(100, Math.floor(opts.timeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS));

  const rawEndpoints = normalizeControlPlaneEndpoints(opts.url);
  const endpoints = isWildcardBaseUrl(rawEndpoints.baseUrl)
    ? normalizeControlPlaneEndpoints(normalizeGatewayConnectUrl(rawEndpoints.baseUrl))
    : rawEndpoints;

  const code = typeof opts.code === 'string' ? opts.code.trim() : '';
  if (!code || CODE_FORBIDDEN_CHAR_RE.test(code)) {
    throw new Error('Invalid pairing code: must be non-empty and contain no whitespace or control characters');
  }

  let initialNodeId: string;
  if (opts.explicitNodeId === true) {
    const trimmedId = typeof opts.nodeId === 'string' ? opts.nodeId.trim() : '';
    if (!SAFE_LEAF_NODE_ID_RE.test(trimmedId)) {
      throw new Error(
        `Invalid nodeId "${redactSecrets(trimmedId)}" (expected 1..64 chars matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)`,
      );
    }
    initialNodeId = trimmedId;
  } else {
    initialNodeId = normalizeRemoteCandidateNodeId(opts.nodeId);
  }

  const deviceLabel = sanitizeDeviceLabel(opts.deviceLabel);

  // Pre-validate persistence target BEFORE consuming the single-use pairing code!
  const rawIdentityPath = resolveRemoteNodeIdentityPath({
    dataDir: opts.dataDir,
    identityPath: opts.identityPath,
    homeDir: opts.homeDir,
    platform: opts.platform,
    env,
  });
  assertNotProdResourceInTest(rawIdentityPath, 'data_dir', env);
  const preParent = canonicalizeExistingParentDir(path.dirname(rawIdentityPath));
  const preCheckPath = path.join(preParent.canonicalDir, path.basename(rawIdentityPath));
  assertNotProdResourceInTest(preCheckPath, 'data_dir', env);
  if (preParent.exists) {
    assertTargetRegularOrMissing(preCheckPath);
  }

  // A LAN name can also resolve to a metadata address. Reuse the checked
  // addresses across node ID retries and never forward the code on redirect.
  let pin: DnsPin | undefined;
  const parsedBase = new URL(endpoints.baseUrl);
  const host = parsedBase.hostname;
  const rawHost = host.replace(/^\[|\]$/g, '');
  const isCleartextEndpoint = parsedBase.protocol === 'http:';
  const isLocalOrPrivateEndpoint = isLocalOrPrivatePairingHost(rawHost);
  const wouldProxy = shouldProxyUrl(endpoints.baseUrl, env, opts.platform);
  if (!opts.fetchImpl || opts.fetchImpl === globalThis.fetch) {
    if (!wouldProxy || isCleartextEndpoint || isLocalOrPrivateEndpoint) {
      const dns = await checkResolvedDnsForSsrf(
        host,
        Date.now() + timeoutMs,
        undefined,
        findBlockedPairingAddressReason,
      );
      if (dns.status === 'blocked') {
        throw new Error(`Invalid control plane URL (SSRF protection): ${dns.reason}`);
      }
      if (wouldProxy) {
        const targetKind = isCleartextEndpoint ? 'cleartext' : 'local/private';
        throw new Error(
          `Invalid control plane URL: refusing to forward single-use pairing code to ${targetKind} endpoint "${endpoints.baseUrl}" through an HTTP(S) proxy (use https:// for remote gateways or add "${rawHost}" to NO_PROXY)`,
        );
      }
      if (dns.status !== 'ok') {
        throw new Error(`Remote node pairing DNS lookup failed: ${dns.status}`);
      }
      const ipFamily = net.isIP(rawHost);
      pin =
        dns.pin ??
        (ipFamily === 4 || ipFamily === 6
          ? { host: rawHost, addresses: [{ address: rawHost, family: ipFamily }] }
          : undefined);
    }
  }
  await using transport = await createPinnedFetch(pin, opts.fetchImpl, {
    env: wouldProxy ? env : {},
    platform: opts.platform,
  });
  const keypair = generateNodeEd25519Keypair();
  const exchangeUrl = `${endpoints.baseUrl}/api/nodes/pair/exchange`;
  const nodeOs = opts.os?.trim() || process.platform;
  const nodeArch = opts.arch?.trim() || process.arch;

  let attemptNodeId = initialNodeId;
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
    let res: Response;
    try {
      res = await transport.fetchFn(exchangeUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          code,
          publicKeyPem: keypair.publicKeyPem,
          os: nodeOs,
          arch: nodeArch,
          ...(deviceLabel ? { deviceLabel } : {}),
          nodeId: attemptNodeId,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: unknown) {
      const msg = scrubCodeAndSecrets(describeFetchFailure(err, timeoutMs), code);
      throw new Error(`Remote node pairing request to "${endpoints.baseUrl}" failed: ${msg}`);
    }

    const rawBody = await res.text().catch(() => '');
    let parsedBody: Record<string, unknown> | null = null;
    if (rawBody.trim()) {
      try {
        const json = JSON.parse(rawBody);
        if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
          parsedBody = json as Record<string, unknown>;
        }
      } catch {
        // non-JSON response body
      }
    }

    if (res.status === 409) {
      const errCode = typeof parsedBody?.code === 'string' ? parsedBody.code : 'NODE_ID_CONFLICT';
      if (errCode === 'NODE_ID_CONFLICT' || !parsedBody?.code) {
        if (opts.explicitNodeId === true) {
          throw new Error(
            `Remote node pairing conflict (409 NODE_ID_CONFLICT): nodeId "${attemptNodeId}" is already registered`,
          );
        }
        if (attempt < MAX_CONFLICT_RETRIES) {
          const base = initialNodeId.slice(0, CONFLICT_BASE_MAX_LEN).replace(/[-._]+$/, '') || 'node';
          attemptNodeId = `${base}-${crypto.randomBytes(3).toString('hex')}`;
          continue;
        }
        throw new Error(
          `Remote node pairing failed after ${MAX_CONFLICT_RETRIES + 1} attempts due to repeated nodeId conflicts (409 NODE_ID_CONFLICT)`,
        );
      }
    }

    if (!res.ok) {
      const rawServerCode = typeof parsedBody?.code === 'string' ? parsedBody.code : '';
      const serverCode = rawServerCode ? scrubCodeAndSecrets(rawServerCode, code).slice(0, 64) : '';
      const rawDetail =
        typeof parsedBody?.error === 'string' && parsedBody.error.length > 0
          ? parsedBody.error
          : rawBody.length > 0
            ? rawBody
            : res.statusText || 'request rejected';
      const safeDetail = scrubCodeAndSecrets(rawDetail, code).slice(0, 200);
      if (res.status === 401) {
        throw new Error(`Remote node pairing rejected (401 ${serverCode || 'UNAUTHORIZED'}): ${safeDetail}`);
      }
      if (res.status === 429) {
        const rawRetryAfter = res.headers.get('retry-after')?.trim();
        const safeRetryAfter = rawRetryAfter ? scrubCodeAndSecrets(rawRetryAfter, code).slice(0, 64) : '';
        const formattedRetryAfter = /^\d+$/.test(safeRetryAfter) ? `${safeRetryAfter}s` : safeRetryAfter;
        const suffix = formattedRetryAfter ? ` (retry after ${formattedRetryAfter})` : '';
        throw new Error(`Remote node pairing rate-limited (429): ${safeDetail}${suffix}`);
      }
      throw new Error(
        `Remote node pairing failed (${res.status}${serverCode ? ` ${serverCode}` : ''}): ${safeDetail}`,
      );
    }

    const assignedNodeId = typeof parsedBody?.nodeId === 'string' ? parsedBody.nodeId.trim() : '';
    const credentialId = typeof parsedBody?.credentialId === 'string' ? parsedBody.credentialId.trim() : '';
    const keyAlg = typeof parsedBody?.keyAlg === 'string' ? parsedBody.keyAlg.trim() : 'ed25519';
    if (
      !parsedBody ||
      parsedBody.ok !== true ||
      !SAFE_LEAF_NODE_ID_RE.test(assignedNodeId) ||
      !credentialId ||
      keyAlg !== 'ed25519'
    ) {
      throw new Error('Remote node pairing returned an invalid credential payload');
    }

    const pairedAt =
      typeof parsedBody.createdAt === 'number' && Number.isFinite(parsedBody.createdAt) && parsedBody.createdAt > 0
        ? Math.trunc(parsedBody.createdAt)
        : now();

    const identity: PersistedRemoteNodeIdentity = {
      schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
      nodeId: assignedNodeId,
      credentialId,
      keyAlg: 'ed25519',
      publicKeyPem: keypair.publicKeyPem,
      privateKeyPem: keypair.privateKeyPem,
      baseUrl: endpoints.baseUrl,
      wsUrl: endpoints.wsUrl,
      pairedAt,
      ...(deviceLabel ? { deviceLabel } : {}),
    };

    const identityPath = persistRemoteIdentityAtomically(rawIdentityPath, identity, env);
    return { identity, identityPath };
  }

  throw new Error('Remote node pairing failed unexpectedly');
}

function scrubAuthSecrets(text: string, authToken?: string, passphrase?: string): string {
  let out = text;
  if (authToken) out = out.split(authToken).join('[REDACTED_TOKEN]');
  if (passphrase) out = out.split(passphrase).join('[REDACTED_PASSPHRASE]');
  return redactSecrets(out);
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // non-JSON response body
  }
  return null;
}

function isLoopbackHost(hostname: string): boolean {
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

function isLocalOrPrivatePairingHost(hostnameOrIp: string): boolean {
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

function isWildcardHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    return isLoopbackHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function isWildcardBaseUrl(rawUrl: string): boolean {
  try {
    return isWildcardHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

const LOOPBACK_PAIRING_WARNING =
  '当前仅本机回环监听，需先开启局域网监听并重启才能跨机配对。';
const LOOPBACK_RESTART_WARNING =
  '当前仅本机回环监听，局域网监听配置尚未生效，请先重启 Leaf 才能跨机配对。';
const NO_LAN_ADDRESS_WARNING =
  '已开启局域网监听，但未检测到可用的局域网 IPv4 地址；请在另一台设备执行 leaf node pair 时手动填写本机可达 IP 或域名。';

interface GatewayNetworkInfo {
  isLoopback?: boolean;
  lanAddresses: string[];
  publicOrigin?: string;
  port?: number;
  persistedLanEnabled?: boolean;
  restartRequired?: boolean;
}

async function fetchGatewayNetworkInfo(
  baseUrl: string,
  bearerToken: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<GatewayNetworkInfo | null> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/api/nodes`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const raw = await res.text().catch(() => '');
  const body = parseJsonObjectSafe(raw);
  const net = body?.network;
  if (typeof net !== 'object' || net === null || Array.isArray(net)) return null;
  const netObj = net as Record<string, unknown>;
  const lanAddresses = Array.isArray(netObj.lanAddresses)
    ? netObj.lanAddresses
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && !isLoopbackHost(item) && !isWildcardHost(item))
    : [];
  const publicOrigin =
    typeof netObj.publicOrigin === 'string' && netObj.publicOrigin.trim()
      ? netObj.publicOrigin.trim()
      : undefined;
  const port =
    typeof netObj.port === 'number' && Number.isInteger(netObj.port) && netObj.port > 0
      ? netObj.port
      : undefined;
  return {
    ...(typeof netObj.isLoopback === 'boolean' ? { isLoopback: netObj.isLoopback } : {}),
    lanAddresses,
    ...(publicOrigin ? { publicOrigin } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(typeof netObj.persistedLanEnabled === 'boolean' ? { persistedLanEnabled: netObj.persistedLanEnabled } : {}),
    ...(typeof netObj.restartRequired === 'boolean' ? { restartRequired: netObj.restartRequired } : {}),
  };
}

function resolveReachableEndpointsFromNetwork(
  localBaseUrl: string,
  network: GatewayNetworkInfo,
): ControlPlaneEndpoints | null {
  let parsedLocal: URL;
  try {
    parsedLocal = new URL(localBaseUrl);
  } catch {
    return null;
  }
  const subpath = parsedLocal.pathname.replace(/\/+$/, '');
  if (network.publicOrigin) {
    try {
      const originEndpoints = normalizeControlPlaneEndpoints(network.publicOrigin);
      if (!isLoopbackBaseUrl(originEndpoints.baseUrl) && !isWildcardBaseUrl(originEndpoints.baseUrl)) {
        const parsedOrigin = new URL(originEndpoints.baseUrl);
        if (!parsedOrigin.pathname || parsedOrigin.pathname === '/') {
          return normalizeControlPlaneEndpoints(`${originEndpoints.baseUrl}${subpath}`);
        }
        return originEndpoints;
      }
    } catch {
      // Fall back to lanAddresses below.
    }
  }
  const primaryLan = network.lanAddresses[0];
  if (!primaryLan) return null;
  const formattedHost = primaryLan.includes(':') && !primaryLan.startsWith('[') ? `[${primaryLan}]` : primaryLan;
  const port = parsedLocal.port || (network.port ? String(network.port) : '');
  try {
    return normalizeControlPlaneEndpoints(`${parsedLocal.protocol}//${formattedHost}${port ? `:${port}` : ''}${subpath}`);
  } catch {
    return null;
  }
}

export function formatNodePairingCodeHuman(result: CreateNodePairingCodeResult): string {
  const lines = [
    `Pairing code: ${result.code}`,
    `Expires at:   ${new Date(result.expiresAt).toISOString()}`,
  ];
  if (result.deviceLabel) {
    lines.push(`Device label: ${result.deviceLabel}`);
  }
  if (result.pairCommand) {
    lines.push(`Pair command: ${result.pairCommand}`);
  }
  if (result.lanAddresses && result.lanAddresses.length > 1) {
    lines.push(`LAN addresses: ${result.lanAddresses.join(', ')}`);
  }
  if (result.warning) {
    lines.push(`Warning:      ${result.warning}`);
  } else if (!result.pairCommand && (result.loopbackOnly || isLoopbackBaseUrl(result.baseUrl))) {
    lines.push(`Warning:      ${LOOPBACK_PAIRING_WARNING}`);
  }
  return `${lines.join('\n')}\n`;
}

export class NodeAdminAuthError extends Error {
  constructor(message: string) {
    super(message + ' (pass --token, --token-file, or set LEAF_SESSION_TOKEN / LEAF_AUTH_PASSPHRASE on the client and configure LEAF_AUTH_PASSPHRASE on the server)');
  }
}

export async function requestNodeAdmin(
  opts: Omit<CreateNodePairingCodeOptions, 'deviceLabel' | 'ttlMs'>,
  request: { action: 'list' } | { action: 'revoke'; nodeId: string; reason?: string } |
    { action: 'pair'; deviceLabel?: string; ttlMs?: number },
) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(100, Math.floor(opts.timeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS));
  const rawEndpoints = normalizeControlPlaneEndpoints(opts.url);
  const endpoints = isWildcardBaseUrl(rawEndpoints.baseUrl)
    ? normalizeControlPlaneEndpoints(normalizeGatewayConnectUrl(rawEndpoints.baseUrl))
    : rawEndpoints;
  const route = request.action === 'pair' ? '/pair/start'
    : request.action === 'revoke' ? `/${encodeURIComponent(request.nodeId)}/revoke` : '';
  const operation = request.action === 'pair' ? 'create pairing code'
    : request.action === 'list' ? 'list nodes' : 'revoke node';
  const { action } = request;
  const payload = request.action === 'pair'
    ? { deviceLabel: request.deviceLabel, ttlMs: request.ttlMs }
    : request.action === 'revoke' ? { reason: request.reason } : undefined;
  let bearerToken = opts.authToken?.trim() || undefined;
  const passphrase = opts.passphrase?.trim() ||
    (!bearerToken && opts.localDataDir && isLoopbackBaseUrl(endpoints.baseUrl)
      ? readDesktopLanPassphrase(opts.localDataDir) : undefined);
  if (!bearerToken && passphrase) {
    let loginRes: Response;
    try {
      loginRes = await fetchImpl(`${endpoints.baseUrl}/api/session`, {
        redirect: 'error',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ passphrase }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: unknown) {
      const msg = scrubAuthSecrets(describeFetchFailure(err, timeoutMs), bearerToken, passphrase);
      throw new Error(`Failed to authenticate with "${endpoints.baseUrl}": ${msg}`);
    }
    const loginRaw = await loginRes.text().catch(() => '');
    const loginBody = parseJsonObjectSafe(loginRaw);
    if (!loginRes.ok) {
      const serverCode = typeof loginBody?.code === 'string' ? loginBody.code : '';
      const rawDetail =
        typeof loginBody?.error === 'string' && loginBody.error.length > 0
          ? loginBody.error
          : loginRaw.length > 0
            ? loginRaw
            : loginRes.statusText || 'authentication rejected';
      const detail = scrubAuthSecrets(rawDetail, bearerToken, passphrase).slice(0, 200);
      const Failure = loginRes.status === 401 || loginRes.status === 403 ? NodeAdminAuthError : Error;
      throw new Failure(
        `Gateway session login failed (${loginRes.status}${serverCode ? ` ${serverCode}` : ''}): ${detail}`,
      );
    }
    const sessionToken = typeof loginBody?.token === 'string' ? loginBody.token.trim() : '';
    if (!sessionToken) {
      throw new Error('Gateway session login returned an invalid payload (missing token)');
    }
    bearerToken = sessionToken;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }

  let res: Response;
  try {
    res = await fetchImpl(`${endpoints.baseUrl}/api/nodes${route}`, {
      method: action === 'list' ? 'GET' : 'POST',
      headers,
      ...(action === 'list' ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: unknown) {
    const msg = scrubAuthSecrets(describeFetchFailure(err, timeoutMs), bearerToken, passphrase);
    throw new Error(`${action === 'pair' ? 'Pairing code request' : `Failed to ${operation}: request`} to "${endpoints.baseUrl}" failed: ${msg}`);
  }

  const rawBody = await res.text().catch(() => '');
  const parsedBody = parseJsonObjectSafe(rawBody);
  if (!res.ok) {
    const serverCode = typeof parsedBody?.code === 'string' ? parsedBody.code.slice(0, 64) : '';
    const rawDetail =
      typeof parsedBody?.error === 'string' && parsedBody.error.length > 0
        ? parsedBody.error
        : rawBody.length > 0
          ? rawBody
          : res.statusText || 'request rejected';
    const safeDetail = scrubAuthSecrets(rawDetail, bearerToken, passphrase).slice(0, 200);
    const Failure = res.status === 401 || res.status === 403 ? NodeAdminAuthError : Error;
    throw new Failure(
      `Failed to ${operation} (${res.status}${serverCode ? ` ${serverCode}` : ''}): ${safeDetail}`,
    );
  }

  return { endpoints, parsedBody, bearerToken };
}

/**
 * Mints a single-use remote node pairing code via `POST ${baseUrl}/api/nodes/pair/start`.
 * Supports unauthenticated local mode, explicit Bearer token, or `LEAF_AUTH_PASSPHRASE` session login.
 */
export async function createNodePairingCode(
  opts: CreateNodePairingCodeOptions,
): Promise<CreateNodePairingCodeResult> {
  const deviceLabel = sanitizeDeviceLabel(opts.deviceLabel);

  let ttlMs: number | undefined;
  if (opts.ttlMs !== undefined) {
    if (typeof opts.ttlMs !== 'number' || !Number.isFinite(opts.ttlMs) || opts.ttlMs < 1) {
      throw new Error('Invalid ttlMs: expected a positive integer');
    }
    ttlMs = Math.trunc(opts.ttlMs);
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(100, Math.floor(opts.timeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS));
  const { endpoints, parsedBody, bearerToken } = await requestNodeAdmin(opts, {
    action: 'pair',
    ...(deviceLabel ? { deviceLabel } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  });
  const pairId = typeof parsedBody?.pairId === 'string' ? parsedBody.pairId.trim() : '';
  const code = typeof parsedBody?.code === 'string' ? parsedBody.code.trim() : '';
  const createdAt = typeof parsedBody?.createdAt === 'number' && Number.isFinite(parsedBody.createdAt)
    ? Math.trunc(parsedBody.createdAt)
    : 0;
  const expiresAt = typeof parsedBody?.expiresAt === 'number' && Number.isFinite(parsedBody.expiresAt)
    ? Math.trunc(parsedBody.expiresAt)
    : 0;
  const resolvedLabel = typeof parsedBody?.deviceLabel === 'string' ? parsedBody.deviceLabel : null;

  if (!parsedBody || parsedBody.ok !== true || !pairId || !code || expiresAt <= 0) {
    throw new Error('Control plane returned an invalid pairing code payload');
  }

  let displayEndpoints = endpoints;
  let pairCommand: string | null = `leaf node pair --url ${displayEndpoints.baseUrl} --code ${code}`;
  let loopbackOnly = false;
  let lanAddresses: string[] | undefined;
  let warning: string | undefined;

  if (isLoopbackBaseUrl(endpoints.baseUrl) || isWildcardBaseUrl(opts.url)) {
    const network = await fetchGatewayNetworkInfo(endpoints.baseUrl, bearerToken, fetchImpl, timeoutMs);
    if (network?.isLoopback === false) {
      const reachable = resolveReachableEndpointsFromNetwork(endpoints.baseUrl, network);
      if (reachable) {
        displayEndpoints = reachable;
        pairCommand = `leaf node pair --url ${displayEndpoints.baseUrl} --code ${code}`;
        if (network.lanAddresses.length > 0) {
          lanAddresses = network.lanAddresses;
        }
      } else {
        pairCommand = null;
        warning = NO_LAN_ADDRESS_WARNING;
      }
    } else {
      loopbackOnly = true;
      pairCommand = null;
      warning =
        network?.persistedLanEnabled && network.restartRequired
          ? LOOPBACK_RESTART_WARNING
          : LOOPBACK_PAIRING_WARNING;
    }
  }

  return {
    pairId,
    code,
    createdAt,
    expiresAt,
    deviceLabel: resolvedLabel,
    baseUrl: displayEndpoints.baseUrl,
    wsUrl: displayEndpoints.wsUrl,
    pairCommand,
    ...(loopbackOnly ? { loopbackOnly: true } : {}),
    ...(lanAddresses ? { lanAddresses } : {}),
    ...(warning ? { warning } : {}),
  };
}

/**
 * Loads and strictly validates a persisted `0600` `remote-node-identity.json` file.
 * Returns `null` when the file (or its parent directory) does not exist (`ENOENT`).
 */
export function loadRemoteNodeIdentity(
  opts: LoadRemoteNodeIdentityOptions = {},
): PersistedRemoteNodeIdentity | null {
  const env = opts.env ?? process.env;
  const rawIdentityPath = resolveRemoteNodeIdentityPath(opts);
  assertNotProdResourceInTest(rawIdentityPath, 'data_dir', env);

  const parent = canonicalizeExistingParentDir(path.dirname(rawIdentityPath));
  if (!parent.exists) return null;

  const targetPath = path.join(parent.canonicalDir, path.basename(rawIdentityPath));
  assertNotProdResourceInTest(targetPath, 'data_dir', env);

  let raw: string;
  try {
    raw = readRegularFileStrictSync(targetPath, {
      maxBytes: MAX_REMOTE_IDENTITY_FILE_BYTES,
      minBytes: 1,
      forbiddenModeMask: 0o077,
      forbidHardlinks: true,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      switch (err.code) {
        case 'ENOENT':
          return null;
        case 'SYMLINK':
          throw new Error(`Invalid remote node identity "${targetPath}": symlinks are forbidden`);
        case 'NON_REGULAR':
          throw new Error(`Invalid remote node identity "${targetPath}": must be a regular file`);
        case 'HARDLINK':
          throw new Error(`Invalid remote node identity "${targetPath}": hardlinks are forbidden (nlink=${err.nlink})`);
        case 'INSECURE_MODE':
          throw new Error(
            `Insecure remote node identity "${targetPath}": group/world permissions forbidden (mode 0${(err.mode ?? 0).toString(8)}; use chmod 600)`,
          );
        case 'EMPTY':
          throw new Error(
            `Invalid remote node identity "${targetPath}": size must be between 1 and ${MAX_REMOTE_IDENTITY_FILE_BYTES} bytes`,
          );
        case 'TOO_LARGE':
          throw new Error(
            `Invalid remote node identity "${targetPath}": exceeds maximum size (${MAX_REMOTE_IDENTITY_FILE_BYTES} bytes)`,
          );
        case 'CONCURRENT_SWAP':
          throw new Error(
            `Invalid remote node identity "${targetPath}": symlink or concurrent replacement detected`,
          );
        default:
          throw err.cause !== undefined ? err.cause : err;
      }
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid remote node identity "${targetPath}": malformed JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid remote node identity "${targetPath}": expected JSON object`);
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.schemaVersion !== REMOTE_NODE_IDENTITY_SCHEMA_VERSION) {
    throw new Error(`Invalid remote node identity "${targetPath}": unsupported schemaVersion`);
  }
  const nodeId = typeof obj.nodeId === 'string' ? obj.nodeId.trim() : '';
  if (!SAFE_LEAF_NODE_ID_RE.test(nodeId)) {
    throw new Error(`Invalid remote node identity "${targetPath}": invalid nodeId`);
  }
  const credentialId = typeof obj.credentialId === 'string' ? obj.credentialId.trim() : '';
  if (!credentialId) {
    throw new Error(`Invalid remote node identity "${targetPath}": missing credentialId`);
  }
  if (obj.keyAlg !== 'ed25519') {
    throw new Error(`Invalid remote node identity "${targetPath}": unsupported keyAlg`);
  }
  if (typeof obj.baseUrl !== 'string' || typeof obj.wsUrl !== 'string') {
    throw new Error(`Invalid remote node identity "${targetPath}": missing baseUrl or wsUrl`);
  }
  const fromBase = normalizeControlPlaneEndpoints(obj.baseUrl);
  const fromWs = normalizeControlPlaneEndpoints(obj.wsUrl);
  if (fromBase.baseUrl !== fromWs.baseUrl || fromBase.wsUrl !== fromWs.wsUrl) {
    throw new Error(`Invalid remote node identity "${targetPath}": mismatched baseUrl and wsUrl`);
  }
  if (typeof obj.pairedAt !== 'number' || !Number.isFinite(obj.pairedAt) || obj.pairedAt <= 0) {
    throw new Error(`Invalid remote node identity "${targetPath}": invalid pairedAt timestamp`);
  }
  if (typeof obj.privateKeyPem !== 'string' || typeof obj.publicKeyPem !== 'string') {
    throw new Error(`Invalid remote node identity "${targetPath}": missing Ed25519 keypair`);
  }
  const verifiedKeys = verifyMatchingEd25519Keypair(obj.privateKeyPem, obj.publicKeyPem);
  if (!verifiedKeys) {
    throw new Error(
      `Invalid remote node identity "${targetPath}": privateKeyPem is not a valid Ed25519 key matching publicKeyPem`,
    );
  }

  const deviceLabel =
    obj.deviceLabel !== undefined
      ? typeof obj.deviceLabel === 'string'
        ? sanitizeDeviceLabel(obj.deviceLabel)
        : (() => {
            throw new Error(`Invalid remote node identity "${targetPath}": deviceLabel must be a string`);
          })()
      : undefined;

  return {
    schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
    nodeId,
    credentialId,
    keyAlg: 'ed25519',
    publicKeyPem: verifiedKeys.publicKeyPem,
    privateKeyPem: verifiedKeys.privateKeyPem,
    baseUrl: fromBase.baseUrl,
    wsUrl: fromBase.wsUrl,
    pairedAt: Math.trunc(obj.pairedAt),
    ...(deviceLabel ? { deviceLabel } : {}),
  };
}
