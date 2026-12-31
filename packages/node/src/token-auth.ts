// Bearer token loader and timing-safe SHA-256 authenticator for /ws/node ingress.
// Strictly binds each token to an allowedNodeId and fails closed (401) when unconfigured.

import crypto from 'node:crypto';
import type http from 'node:http';
import { PrivateFileError, readRegularFileStrictSync } from '../../platform/src/index.ts';
import {
  DEFAULT_LEAF_SIG_MAX_SKEW_MS,
  EMPTY_BODY_SHA256_HEX,
  LeafSigNonceCache,
  NONCE_EXPIRY_GRACE_MS,
  canonicalizeLeafSigRoutePath,
  completeLeafSigVerification,
  isLeafSigAuthorizationHeader,
  normalizeLeafSigPath,
  preVerifyLeafSigRequest,
  verifyLeafSigRequest,
  type LeafSigCredentialLookupResult,
  type VerifyLeafSigResult,
} from './leaf-sig.ts';
import type { NodePlacement } from './protocol.ts';
import { isTransientAuthFailureReason, type AuthResult } from './rfc6455.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_TOKENS_FILE_BYTES = 1024 * 1024;
const VALID_PLACEMENTS = new Set<NodePlacement>(['server', 'desktop']);

export interface NodeTokenEntry {
  nodeId?: string;
  allowedNodeId?: string;
  token?: string;
  tokenSha256?: string;
  allowedPlacement?: NodePlacement;
  allowedCapabilities?: readonly string[];
  keyId?: string;
}

export interface NormalizedNodeToken {
  readonly nodeId: string;
  readonly tokenSha256: Buffer;
  readonly allowedPlacement?: NodePlacement;
  readonly allowedCapabilities?: readonly string[];
  readonly keyId?: string;
}

export type NodeTokenInput =
  | readonly NormalizedNodeToken[]
  | readonly NodeTokenEntry[]
  | Readonly<Record<string, string | {
    token?: string;
    tokenSha256?: string;
    allowedPlacement?: NodePlacement;
    allowedCapabilities?: readonly string[];
    keyId?: string;
  }>>
  | string;

function toDigestBuffer(raw: { token?: unknown; tokenSha256?: unknown }): Buffer | null {
  if (typeof raw.tokenSha256 === 'string') {
    const trimmed = raw.tokenSha256.trim().replace(/^sha256:/i, '');
    if (SHA256_HEX_RE.test(trimmed)) return Buffer.from(trimmed.toLowerCase(), 'hex');
    return null;
  }
  if (typeof raw.token === 'string' && raw.token.length > 0) {
    if (raw.token.startsWith('sha256:')) {
      const hex = raw.token.slice('sha256:'.length).trim();
      if (SHA256_HEX_RE.test(hex)) return Buffer.from(hex.toLowerCase(), 'hex');
      return null;
    }
    return crypto.createHash('sha256').update(raw.token, 'utf8').digest();
  }
  return null;
}

function parseScopeMetadata(
  rec: Record<string, unknown>,
): { ok: true; allowedPlacement?: NodePlacement; allowedCapabilities?: readonly string[]; keyId?: string } | { ok: false } {
  let allowedPlacement: NodePlacement | undefined;
  if (rec.allowedPlacement !== undefined) {
    if (typeof rec.allowedPlacement !== 'string' || !VALID_PLACEMENTS.has(rec.allowedPlacement as NodePlacement)) {
      return { ok: false };
    }
    allowedPlacement = rec.allowedPlacement as NodePlacement;
  }
  let allowedCapabilities: string[] | undefined;
  if (rec.allowedCapabilities !== undefined) {
    if (!Array.isArray(rec.allowedCapabilities)) return { ok: false };
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of rec.allowedCapabilities) {
      if (typeof c !== 'string' || !c.trim()) return { ok: false };
      const trimmed = c.trim();
      if (!seen.has(trimmed)) { seen.add(trimmed); out.push(trimmed); }
    }
    allowedCapabilities = out;
  }
  let keyId: string | undefined;
  if (rec.keyId !== undefined) {
    if (typeof rec.keyId !== 'string' || !rec.keyId.trim()) return { ok: false };
    keyId = rec.keyId.trim();
  }
  return {
    ok: true,
    ...(allowedPlacement !== undefined ? { allowedPlacement } : {}),
    ...(allowedCapabilities !== undefined ? { allowedCapabilities } : {}),
    ...(keyId !== undefined ? { keyId } : {}),
  };
}

function normalizeEntry(raw: unknown): NormalizedNodeToken | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawNodeId = typeof rec.nodeId === 'string' ? rec.nodeId : typeof rec.allowedNodeId === 'string' ? rec.allowedNodeId : '';
  const nodeId = rawNodeId.trim();
  if (!nodeId) return null;
  const scope = parseScopeMetadata(rec);
  if (!scope.ok) return null;
  const meta = {
    ...(scope.allowedPlacement !== undefined ? { allowedPlacement: scope.allowedPlacement } : {}),
    ...(scope.allowedCapabilities !== undefined ? { allowedCapabilities: scope.allowedCapabilities } : {}),
    ...(scope.keyId !== undefined ? { keyId: scope.keyId } : {}),
  };
  if (Buffer.isBuffer(rec.tokenSha256) && rec.tokenSha256.byteLength === 32) {
    return { nodeId, tokenSha256: Buffer.from(rec.tokenSha256), ...meta };
  }
  const digest = toDigestBuffer(rec);
  return digest ? { nodeId, tokenSha256: digest, ...meta } : null;
}

function parseTokenPayload(raw: unknown): NormalizedNodeToken[] {
  if (Array.isArray(raw)) {
    const out: NormalizedNodeToken[] = [];
    for (const item of raw) {
      const norm = normalizeEntry(item);
      if (norm) out.push(norm);
    }
    return out;
  }
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.tokens)) return parseTokenPayload(obj.tokens);

  const out: NormalizedNodeToken[] = [];
  for (const [key, val] of Object.entries(obj)) {
    const nodeId = key.trim();
    if (!nodeId) continue;
    if (typeof val === 'string' && val.length > 0) {
      const digest = toDigestBuffer({ token: val });
      if (digest) out.push({ nodeId, tokenSha256: digest });
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      const scope = parseScopeMetadata(rec);
      const digest = scope.ok ? toDigestBuffer(rec) : null;
      if (digest && scope.ok) {
        out.push({
          nodeId,
          tokenSha256: digest,
          ...(scope.allowedPlacement !== undefined ? { allowedPlacement: scope.allowedPlacement } : {}),
          ...(scope.allowedCapabilities !== undefined ? { allowedCapabilities: scope.allowedCapabilities } : {}),
          ...(scope.keyId !== undefined ? { keyId: scope.keyId } : {}),
        });
      }
    }
  }
  return out;
}

export function parseNodeTokensInput(input: NodeTokenInput | undefined | null): NormalizedNodeToken[] {
  if (!input) return [];
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    try {
      return parseTokenPayload(JSON.parse(trimmed));
    } catch {
      return [];
    }
  }
  return parseTokenPayload(input);
}

function logSanitizedTokenLoadError(source: string, reason: string): void {
  try {
    process.stderr.write(`${JSON.stringify({ event: 'node.token_auth.load_failed', source, reason, ts: Date.now() })}\n`);
  } catch { /* ignore stderr errors */ }
}

function classifyNodeTokensFileError(err: unknown): string {
  if (err instanceof PrivateFileError) {
    switch (err.code) {
      case 'SYMLINK':
        return 'symlink_forbidden';
      case 'NON_REGULAR':
        return 'not_a_regular_file';
      case 'HARDLINK':
        return 'hardlink_forbidden';
      case 'INSECURE_MODE':
        return 'insecure_file_permissions';
      case 'TOO_LARGE':
        return 'file_too_large';
      case 'CONCURRENT_SWAP':
        return 'concurrent_swap_detected';
      case 'EMPTY':
        return 'empty_file';
      case 'ENOENT':
        return 'ENOENT';
      case 'IO_ERROR':
        return err.errnoCode ?? 'io_error';
      default:
        return err.code;
    }
  }
  if (err instanceof SyntaxError) {
    return 'invalid_json';
  }
  return err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : 'read_or_parse_failed';
}

export function loadNodeTokensFromEnv(env: NodeJS.ProcessEnv = process.env): NormalizedNodeToken[] {
  const out: NormalizedNodeToken[] = [];
  const filePath = env.LEAF_NODE_TOKENS_FILE?.trim();
  if (filePath) {
    try {
      const raw = readRegularFileStrictSync(filePath, {
        maxBytes: MAX_TOKENS_FILE_BYTES,
        minBytes: 1,
        forbiddenModeMask: 0o077,
        forbidHardlinks: true,
      });
      const parsed = JSON.parse(raw) as unknown;
      out.push(...parseTokenPayload(parsed));
    } catch (err) {
      logSanitizedTokenLoadError('LEAF_NODE_TOKENS_FILE', classifyNodeTokensFileError(err));
    }
  }

  const rawJson = env.LEAF_NODE_TOKENS_JSON?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      out.push(...parseTokenPayload(parsed));
    } catch {
      logSanitizedTokenLoadError('LEAF_NODE_TOKENS_JSON', 'invalid_json');
    }
  }
  return out;
}

function createNodeTokenAuthenticator(
  entries: readonly NormalizedNodeToken[],
): (req: http.IncomingMessage) => AuthResult {
  const snapshot: NormalizedNodeToken[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    const nodeId = typeof e.nodeId === 'string' ? e.nodeId.trim() : '';
    if (!nodeId) {
      throw new Error(`Invalid node token entry[${i}]: nodeId must be a non-empty string`);
    }
    if (!Buffer.isBuffer(e.tokenSha256) || e.tokenSha256.byteLength !== 32) {
      throw new Error(`Invalid node token entry[${i}] for "${nodeId}": tokenSha256 must be a 32-byte Buffer`);
    }
    snapshot.push({
      nodeId,
      tokenSha256: Buffer.from(e.tokenSha256),
      ...(e.allowedPlacement !== undefined ? { allowedPlacement: e.allowedPlacement } : {}),
      ...(e.allowedCapabilities !== undefined ? { allowedCapabilities: [...e.allowedCapabilities] } : {}),
      ...(e.keyId !== undefined ? { keyId: e.keyId } : {}),
    });
  }
  return (req: http.IncomingMessage): AuthResult => {
    if (snapshot.length === 0) return { ok: false };
    const auth = req.headers.authorization;
    if (typeof auth !== 'string') return { ok: false };
    const match = /^bearer\s+(\S+)\s*$/i.exec(auth.trim());
    if (!match || !match[1]) return { ok: false };
    const providedDigest = crypto.createHash('sha256').update(match[1], 'utf8').digest();
    let matched: NormalizedNodeToken | undefined;
    for (const entry of snapshot) {
      if (crypto.timingSafeEqual(providedDigest, entry.tokenSha256)) {
        matched = entry;
      }
    }
    if (!matched) return { ok: false };
    return {
      ok: true,
      authScheme: 'bearer',
      allowedNodeId: matched.nodeId,
      ...(matched.allowedPlacement !== undefined ? { allowedPlacement: matched.allowedPlacement } : {}),
      ...(matched.allowedCapabilities !== undefined ? { allowedCapabilities: [...matched.allowedCapabilities] } : {}),
      ...(matched.keyId !== undefined ? { keyId: matched.keyId } : {}),
    };
  };
}

export interface CombinedNodeAuthenticatorOptions {
  tokens?: readonly NormalizedNodeToken[];
  resolveCredential?: (
    nodeId: string,
  ) => Promise<LeafSigCredentialLookupResult | null> | LeafSigCredentialLookupResult | null;
  nonceCache?: LeafSigNonceCache;
  maxSkewMs?: number;
  now?: () => number;
  onLeafSigVerified?: (nodeId: string) => void;
}

export type PreAuthRequestResult =
  | { ok: true; kind: 'bearer'; auth: AuthResult }
  | { ok: true; kind: 'leafsig'; finalize: (bodySha256Hex: string) => AuthResult }
  | { ok: false; reason?: string; retryable?: boolean };

export interface NodeHttpAuthenticator {
  authenticateUpgrade: (req: http.IncomingMessage) => AuthResult | Promise<AuthResult>;
  authenticateRequest: (req: http.IncomingMessage, bodySha256Hex?: string) => Promise<AuthResult>;
  preAuthenticateRequest: (req: http.IncomingMessage) => Promise<PreAuthRequestResult>;
  readonly nonceCache: LeafSigNonceCache;
}

export function createCombinedNodeAuthenticator(
  opts: CombinedNodeAuthenticatorOptions = {},
): NodeHttpAuthenticator {
  const bearerAuth = createNodeTokenAuthenticator(opts.tokens ?? []);
  const maxSkewMs = opts.maxSkewMs ?? DEFAULT_LEAF_SIG_MAX_SKEW_MS;
  const nonceCache = opts.nonceCache ?? new LeafSigNonceCache({
    ttlMs: Math.max(2 * maxSkewMs + NONCE_EXPIRY_GRACE_MS, 121_000),
  });

  const toLeafSigAuthResult = (result: VerifyLeafSigResult): AuthResult => {
    if (!result.ok) {
      return isTransientAuthFailureReason(result.reason)
        ? { ok: false, reason: result.reason, retryable: true }
        : { ok: false, reason: result.reason };
    }
    opts.onLeafSigVerified?.(result.nodeId);
    return {
      ok: true,
      authScheme: 'leafsig',
      allowedNodeId: result.nodeId,
      ...(result.keyId !== undefined ? { keyId: result.keyId } : result.credentialId !== undefined ? { keyId: result.credentialId } : {}),
      ...(result.deviceLabel !== undefined ? { deviceLabel: result.deviceLabel } : {}),
      ...(result.allowedPlacement !== undefined ? { allowedPlacement: result.allowedPlacement } : {}),
      ...(result.allowedCapabilities !== undefined ? { allowedCapabilities: [...result.allowedCapabilities] } : {}),
    };
  };

  const resolveVerifyPaths = (rawUrl: string | undefined): { path: string; alternatePaths?: string[] } => {
    const rawPath = rawUrl ?? '/';
    const canonical = canonicalizeLeafSigRoutePath(rawPath);
    if (!canonical.ok) return { path: rawPath };
    const rawNorm = normalizeLeafSigPath(rawPath);
    const alternatePaths = rawNorm.ok && rawNorm.path !== canonical.path ? [rawNorm.path] : undefined;
    return { path: canonical.path, ...(alternatePaths ? { alternatePaths } : {}) };
  };

  const verifyLeafSig = async (req: http.IncomingMessage, bodySha256Hex: string): Promise<AuthResult> => {
    if (!opts.resolveCredential) return { ok: false, reason: 'leaf_sig_unavailable' };
    const { path: verifyPath, alternatePaths } = resolveVerifyPaths(req.url);
    const result = await verifyLeafSigRequest({
      authorization: req.headers.authorization,
      method: req.method ?? 'GET',
      path: verifyPath,
      ...(alternatePaths ? { alternatePaths } : {}),
      bodySha256Hex,
      resolveCredential: opts.resolveCredential,
      nonceCache,
      maxSkewMs,
      now: opts.now,
    });
    return toLeafSigAuthResult(result);
  };

  const authenticateUpgrade = (req: http.IncomingMessage): AuthResult | Promise<AuthResult> => {
    const authHeader = req.headers.authorization;
    if (isLeafSigAuthorizationHeader(authHeader)) {
      const method = (req.method ?? 'GET').trim().toUpperCase();
      if (method !== 'GET') {
        return { ok: false, reason: 'leaf_sig_body_auth_required' };
      }
      return verifyLeafSig(req, EMPTY_BODY_SHA256_HEX);
    }
    return bearerAuth(req);
  };

  const authenticateRequest = async (
    req: http.IncomingMessage,
    bodySha256Hex: string = EMPTY_BODY_SHA256_HEX,
  ): Promise<AuthResult> => {
    const authHeader = req.headers.authorization;
    if (isLeafSigAuthorizationHeader(authHeader)) {
      return verifyLeafSig(req, bodySha256Hex);
    }
    return bearerAuth(req);
  };

  const preAuthenticateRequest = async (req: http.IncomingMessage): Promise<PreAuthRequestResult> => {
    const authHeader = req.headers.authorization;
    if (isLeafSigAuthorizationHeader(authHeader)) {
      if (!opts.resolveCredential) return { ok: false, reason: 'leaf_sig_unavailable' };
      const { path: verifyPath, alternatePaths } = resolveVerifyPaths(req.url);
      const pre = await preVerifyLeafSigRequest({
        authorization: authHeader,
        method: req.method ?? 'GET',
        path: verifyPath,
        ...(alternatePaths ? { alternatePaths } : {}),
        resolveCredential: opts.resolveCredential,
        nonceCache,
        maxSkewMs,
        now: opts.now,
      });
      if (!pre.ok) {
        return isTransientAuthFailureReason(pre.reason)
          ? { ok: false, reason: pre.reason, retryable: true }
          : { ok: false, reason: pre.reason };
      }
      return {
        ok: true,
        kind: 'leafsig',
        finalize: (bodySha256Hex: string): AuthResult =>
          toLeafSigAuthResult(
            completeLeafSigVerification(pre.pending, {
              bodySha256Hex,
              nonceCache,
              now: opts.now,
            }),
          ),
      };
    }
    const bearerRes = bearerAuth(req);
    const ok = typeof bearerRes === 'boolean' ? bearerRes : bearerRes.ok;
    if (!ok) {
      return { ok: false, reason: typeof bearerRes === 'object' ? bearerRes.reason : undefined };
    }
    return { ok: true, kind: 'bearer', auth: bearerRes };
  };

  return {
    authenticateUpgrade,
    authenticateRequest,
    preAuthenticateRequest,
    nonceCache,
  };
}
