// Ed25519 request & WSS handshake authentication (`Authorization: LeafSig ...`).
// Canonical signing payload:
//   LEAFSIG-V1\n<METHOD>\n<PATH>\n<nodeId>\n<ts>\n<nonce>\n<bodySha256Hex>

import crypto from 'node:crypto';
import type { NodePlacement } from './protocol.ts';

export const LEAF_SIG_SCHEME = 'LeafSig';
export const LEAF_SIG_VERSION = 'LEAFSIG-V1';
export const DEFAULT_LEAF_SIG_MAX_SKEW_MS = 60_000;
export const DEFAULT_NONCE_CACHE_MAX_ENTRIES = 10_000;
export const DEFAULT_NONCE_CACHE_MAX_PER_NODE = 1_000;
export const NONCE_EXPIRY_GRACE_MS = 1_000;
export const SAFE_LEAF_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_LEAF_NODE_ID_LEN = 64;
export const EMPTY_BODY_SHA256_HEX = crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex');

const NONCE_HEX_RE = /^[0-9a-f]{16,128}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]{80,128}$/;
const ABS_URL_SCHEME_RE = /^(?:https?|wss?):\/\//i;
const VALID_HEADER_KEYS = new Set(['nodeId', 'ts', 'nonce', 'sig']);

export interface NodeEd25519Keypair {
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface SanitizeNodeIdCandidateOptions {
  /** Fallback nodeId (or factory) used when the sanitized string fails `SAFE_LEAF_NODE_ID_RE`. */
  fallback?: string | (() => string);
}

export interface ParsedLeafSigHeader {
  nodeId: string;
  ts: number;
  nonce: string;
  sig: string;
}

export interface SignLeafSigRequestInput {
  method: string;
  path: string;
  nodeId: string;
  privateKeyPem: string | crypto.KeyObject;
  body?: Buffer | Uint8Array | string | null;
  bodySha256Hex?: string;
  ts?: number;
  nonce?: string;
}

export interface SignedLeafSigRequest {
  authorization: string;
  nodeId: string;
  ts: number;
  nonce: string;
  sig: string;
  bodySha256Hex: string;
}

export interface LeafSigCredentialLookupResult {
  publicKeyPem: string;
  status?: 'active' | 'revoked';
  credentialId?: string;
  keyId?: string;
  deviceLabel?: string;
  allowedPlacement?: NodePlacement;
  allowedCapabilities?: readonly string[];
}

export type LeafSigVerifyFailureReason =
  | 'missing_header'
  | 'invalid_scheme'
  | 'malformed_header'
  | 'invalid_node_id'
  | 'invalid_timestamp'
  | 'invalid_path'
  | 'clock_skew_exceeded'
  | 'invalid_nonce'
  | 'invalid_signature_encoding'
  | 'nonce_replayed'
  | 'nonce_cache_full'
  | 'credential_not_found'
  | 'credential_revoked'
  | 'invalid_public_key'
  | 'signature_mismatch'
  | 'lookup_error';

export type VerifyLeafSigResult =
  | {
      ok: true;
      nodeId: string;
      ts: number;
      nonce: string;
      bodySha256Hex: string;
      credentialId?: string;
      keyId?: string;
      deviceLabel?: string;
      allowedPlacement?: NodePlacement;
      allowedCapabilities?: readonly string[];
    }
  | {
      ok: false;
      reason: LeafSigVerifyFailureReason;
    };

export interface VerifyLeafSigRequestInput {
  authorization: string | undefined;
  method: string;
  path: string;
  alternatePaths?: readonly string[];
  body?: Buffer | Uint8Array | string | null;
  bodySha256Hex?: string;
  resolveCredential: (
    nodeId: string,
  ) => Promise<LeafSigCredentialLookupResult | null> | LeafSigCredentialLookupResult | null;
  nonceCache?: LeafSigNonceCache;
  maxSkewMs?: number;
  now?: () => number;
}

export interface LeafSigNonceCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  maxPerNodeEntries?: number;
}

export type NonceRecordResult =
  | { ok: true }
  | { ok: false; reason: 'nonce_replayed' | 'nonce_cache_full' };

export interface PreVerifiedLeafSigRequest {
  readonly nodeId: string;
  readonly ts: number;
  readonly nonce: string;
  readonly sigBuf: Buffer;
  readonly method: string;
  readonly canonicalPath: string;
  readonly alternateCanonicalPaths?: readonly string[];
  readonly nowMs: number;
  readonly maxSkewMs: number;
  readonly pubKey: crypto.KeyObject;
  readonly credential: LeafSigCredentialLookupResult;
}

export type PreVerifyLeafSigResult =
  | { ok: true; pending: PreVerifiedLeafSigRequest }
  | { ok: false; reason: LeafSigVerifyFailureReason };

export function generateNodeEd25519Keypair(): NodeEd25519Keypair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

/**
 * Strictly validates that both PEM strings parse cleanly as Ed25519 keys (private + public)
 * and that the public key derived from `privateKeyPem` has byte-identical SPKI DER to `publicKeyPem`.
 * Returns canonical PEM exports on success, or `null` on any mismatch or parse failure.
 */
export function verifyMatchingEd25519Keypair(
  privateKeyPem: string,
  publicKeyPem: string,
): NodeEd25519Keypair | null {
  if (typeof privateKeyPem !== 'string' || typeof publicKeyPem !== 'string') return null;
  if (!/-----BEGIN [A-Z0-9 ]*PUBLIC KEY-----/.test(publicKeyPem)) return null;
  try {
    const priv = crypto.createPrivateKey({ key: privateKeyPem, format: 'pem' });
    if (priv.type !== 'private' || priv.asymmetricKeyType !== 'ed25519') return null;
    const derivedPub = crypto.createPublicKey(priv);
    const declaredPub = crypto.createPublicKey({ key: publicKeyPem, format: 'pem' });
    if (declaredPub.type !== 'public' || declaredPub.asymmetricKeyType !== 'ed25519') return null;
    const derivedDer = derivedPub.export({ type: 'spki', format: 'der' });
    const declaredDer = declaredPub.export({ type: 'spki', format: 'der' });
    if (!derivedDer.equals(declaredDer)) return null;
    return {
      privateKeyPem: priv.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKeyPem: derivedPub.export({ type: 'spki', format: 'pem' }).toString(),
    };
  } catch {
    return null;
  }
}

export function isValidLeafNodeId(nodeId: unknown): nodeId is string {
  return typeof nodeId === 'string' && SAFE_LEAF_NODE_ID_RE.test(nodeId);
}

/**
 * Normalizes an arbitrary hostname or label into a valid `SAFE_LEAF_NODE_ID_RE` identifier.
 */
export function sanitizeNodeIdCandidate(
  rawNodeId: string,
  opts: SanitizeNodeIdCandidateOptions = {},
): string {
  const trimmed = rawNodeId.trim();
  if (SAFE_LEAF_NODE_ID_RE.test(trimmed)) return trimmed;
  const cleaned = trimmed
    .replace(/['’`]+/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, MAX_LEAF_NODE_ID_LEN)
    .replace(/[-._]+$/, '');
  if (SAFE_LEAF_NODE_ID_RE.test(cleaned)) return cleaned;
  if (typeof opts.fallback === 'function') return opts.fallback();
  return opts.fallback ?? 'local-node';
}

/**
 * Merges and deduplicates advertised capability strings (trimming empties, sorted deterministically).
 */
export function mergeAdvertisedCapabilities(
  primary: readonly string[],
  extra?: readonly string[],
): string[] {
  const merged = new Set<string>();
  for (const cap of primary) {
    const trimmed = cap.trim();
    if (trimmed) merged.add(trimmed);
  }
  for (const cap of extra ?? []) {
    const trimmed = cap.trim();
    if (trimmed) merged.add(trimmed);
  }
  return [...merged].sort();
}

export function computeBodySha256Hex(body?: Buffer | Uint8Array | string | null): string {
  if (body === undefined || body === null) return EMPTY_BODY_SHA256_HEX;
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  if (buf.byteLength === 0) return EMPTY_BODY_SHA256_HEX;
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function normalizeLeafSigPath(
  rawPath: string,
): { ok: true; path: string } | { ok: false; reason: 'invalid_path' } {
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: true, path: '/' };
  if (ABS_URL_SCHEME_RE.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return { ok: true, path: `${parsed.pathname}${parsed.search}` };
    } catch {
      return { ok: false, reason: 'invalid_path' };
    }
  }
  const hashIdx = trimmed.indexOf('#');
  const withoutFragment = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  return { ok: true, path: withoutFragment.startsWith('/') ? withoutFragment : `/${withoutFragment}` };
}

function hasCleanSubpathPrefix(prefix: string): boolean {
  if (!prefix) return false;
  return !prefix.split('/').includes('..');
}

/**
 * Strips any reverse-proxy mount prefix (e.g. `/leaf/ws/node` -> `/ws/node`,
 * `/leaf/api/node/cas/<sha>` -> `/api/node/cas/<sha>`) so client signing and
 * Gateway verification agree regardless of whether a reverse proxy strips subpaths.
 */
export function canonicalizeLeafSigRoutePath(
  rawPath: string,
): { ok: true; path: string } | { ok: false; reason: 'invalid_path' } {
  const normalized = normalizeLeafSigPath(rawPath);
  if (!normalized.ok) return normalized;

  const qIdx = normalized.path.indexOf('?');
  const pathname = qIdx === -1 ? normalized.path : normalized.path.slice(0, qIdx);
  const search = qIdx === -1 ? '' : normalized.path.slice(qIdx);

  if (pathname === '/ws/node' || pathname.startsWith('/api/node/cas/')) {
    return normalized;
  }

  if (pathname.endsWith('/ws/node')) {
    const prefix = pathname.slice(0, -'/ws/node'.length);
    if (hasCleanSubpathPrefix(prefix)) {
      return { ok: true, path: `/ws/node${search}` };
    }
  }

  const casIdx = pathname.indexOf('/api/node/cas/');
  if (casIdx > 0 && hasCleanSubpathPrefix(pathname.slice(0, casIdx))) {
    return { ok: true, path: `${pathname.slice(casIdx)}${search}` };
  }

  return normalized;
}

export function buildLeafSigSigningString(params: {
  method: string;
  path: string;
  nodeId: string;
  ts: number;
  nonce: string;
  bodySha256Hex: string;
}): string {
  const method = params.method.trim().toUpperCase();
  const normalized = normalizeLeafSigPath(params.path);
  if (!normalized.ok) {
    throw new Error(`Invalid LeafSig request path: ${params.path}`);
  }
  return `${LEAF_SIG_VERSION}\n${method}\n${normalized.path}\n${params.nodeId}\n${params.ts}\n${params.nonce}\n${params.bodySha256Hex}`;
}

export function isLeafSigAuthorizationHeader(header: string | undefined): boolean {
  return typeof header === 'string' && /^leafsig\s+/i.test(header.trim());
}

export function parseLeafSigHeader(
  header: string | undefined,
): { ok: true; value: ParsedLeafSigHeader } | { ok: false; reason: LeafSigVerifyFailureReason } {
  if (typeof header !== 'string' || !header.trim()) {
    return { ok: false, reason: 'missing_header' };
  }
  const trimmed = header.trim();
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx === -1) return { ok: false, reason: 'malformed_header' };
  const scheme = trimmed.slice(0, spaceIdx);
  if (scheme.toLowerCase() !== LEAF_SIG_SCHEME.toLowerCase()) {
    return { ok: false, reason: 'invalid_scheme' };
  }
  const rest = trimmed.slice(spaceIdx + 1).trim();
  if (!rest) return { ok: false, reason: 'malformed_header' };

  const parts = rest.split(',');
  if (parts.length !== 4) return { ok: false, reason: 'malformed_header' };

  const fields = new Map<string, string>();
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) return { ok: false, reason: 'malformed_header' };
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!VALID_HEADER_KEYS.has(k) || fields.has(k) || !v) {
      return { ok: false, reason: 'malformed_header' };
    }
    fields.set(k, v);
  }

  const nodeId = fields.get('nodeId')!;
  if (!isValidLeafNodeId(nodeId)) return { ok: false, reason: 'invalid_node_id' };

  const tsStr = fields.get('ts')!;
  if (!/^[1-9]\d{0,15}$/.test(tsStr)) return { ok: false, reason: 'invalid_timestamp' };
  const ts = Number(tsStr);
  if (!Number.isSafeInteger(ts) || ts <= 0) return { ok: false, reason: 'invalid_timestamp' };

  const nonce = fields.get('nonce')!;
  if (!NONCE_HEX_RE.test(nonce)) return { ok: false, reason: 'invalid_nonce' };

  const sig = fields.get('sig')!;
  if (!BASE64URL_RE.test(sig)) return { ok: false, reason: 'invalid_signature_encoding' };
  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(sig, 'base64url');
  } catch {
    return { ok: false, reason: 'invalid_signature_encoding' };
  }
  if (sigBuf.byteLength !== 64 || sigBuf.toString('base64url') !== sig) {
    return { ok: false, reason: 'invalid_signature_encoding' };
  }

  return { ok: true, value: { nodeId, ts, nonce: nonce.toLowerCase(), sig } };
}

export class LeafSigNonceCache {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxPerNodeEntries: number;
  private readonly seen = new Map<string, { nodeId: string; expiresAt: number }>();
  private readonly countsByNode = new Map<string, number>();

  constructor(opts: LeafSigNonceCacheOptions = {}) {
    const ttlMs = opts.ttlMs ?? (DEFAULT_LEAF_SIG_MAX_SKEW_MS * 2 + NONCE_EXPIRY_GRACE_MS);
    const maxEntries = opts.maxEntries ?? DEFAULT_NONCE_CACHE_MAX_ENTRIES;
    if (!Number.isFinite(ttlMs) || ttlMs < 1) throw new Error('LeafSigNonceCache ttlMs must be >= 1');
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new Error('LeafSigNonceCache maxEntries must be positive int');
    const maxPerNodeEntries = opts.maxPerNodeEntries ?? Math.min(maxEntries, DEFAULT_NONCE_CACHE_MAX_PER_NODE);
    if (!Number.isInteger(maxPerNodeEntries) || maxPerNodeEntries < 1) {
      throw new Error('LeafSigNonceCache maxPerNodeEntries must be positive int');
    }
    this.ttlMs = Math.trunc(ttlMs);
    this.maxEntries = maxEntries;
    this.maxPerNodeEntries = maxPerNodeEntries;
  }

  private deleteEntry(key: string, nodeId: string): void {
    if (this.seen.delete(key)) {
      const prev = this.countsByNode.get(nodeId) ?? 0;
      if (prev <= 1) this.countsByNode.delete(nodeId);
      else this.countsByNode.set(nodeId, prev - 1);
    }
  }

  private prune(nowMs: number): void {
    for (const [k, entry] of this.seen) {
      if (entry.expiresAt < nowMs) this.deleteEntry(k, entry.nodeId);
    }
  }

  hasActive(nodeId: string, nonce: string, nowMs: number = Date.now()): boolean {
    const key = `${nodeId}:${nonce.toLowerCase()}`;
    const entry = this.seen.get(key);
    if (entry === undefined) return false;
    if (entry.expiresAt < nowMs) {
      this.deleteEntry(key, entry.nodeId);
      return false;
    }
    return true;
  }

  hasCapacityFor(nodeId: string, nowMs: number = Date.now()): boolean {
    const nodeCount = this.countsByNode.get(nodeId) ?? 0;
    if (this.seen.size < this.maxEntries && nodeCount < this.maxPerNodeEntries) return true;
    this.prune(nowMs);
    return this.seen.size < this.maxEntries && (this.countsByNode.get(nodeId) ?? 0) < this.maxPerNodeEntries;
  }

  checkAndRecord(
    nodeId: string,
    nonce: string,
    nowMs: number = Date.now(),
    expiresAtOverride?: number,
  ): NonceRecordResult {
    const key = `${nodeId}:${nonce.toLowerCase()}`;
    const existing = this.seen.get(key);
    if (existing !== undefined) {
      if (existing.expiresAt >= nowMs) return { ok: false, reason: 'nonce_replayed' };
      this.deleteEntry(key, existing.nodeId);
    }
    if (this.seen.size >= this.maxEntries || (this.countsByNode.get(nodeId) ?? 0) >= this.maxPerNodeEntries) {
      this.prune(nowMs);
    }
    if ((this.countsByNode.get(nodeId) ?? 0) >= this.maxPerNodeEntries || this.seen.size >= this.maxEntries) {
      return { ok: false, reason: 'nonce_cache_full' };
    }
    const expiresAt = expiresAtOverride !== undefined ? expiresAtOverride : nowMs + this.ttlMs;
    this.seen.set(key, { nodeId, expiresAt });
    this.countsByNode.set(nodeId, (this.countsByNode.get(nodeId) ?? 0) + 1);
    return { ok: true };
  }

  get size(): number {
    return this.seen.size;
  }

  sizeForNode(nodeId: string): number {
    return this.countsByNode.get(nodeId) ?? 0;
  }

  clear(): void {
    this.seen.clear();
    this.countsByNode.clear();
  }
}

export function signLeafSigRequest(input: SignLeafSigRequestInput): SignedLeafSigRequest {
  if (!isValidLeafNodeId(input.nodeId)) {
    throw new Error(`Invalid LeafSig nodeId: ${String(input.nodeId)}`);
  }
  const method = typeof input.method === 'string' && input.method.trim() ? input.method.trim().toUpperCase() : '';
  if (!method) throw new Error('LeafSig signing requires non-empty method');

  const ts = input.ts ?? Date.now();
  if (!Number.isSafeInteger(ts) || ts <= 0) {
    throw new Error('LeafSig signing requires positive integer ts');
  }

  const nonce = (input.nonce ?? crypto.randomBytes(16).toString('hex')).toLowerCase();
  if (!NONCE_HEX_RE.test(nonce)) {
    throw new Error('LeafSig signing requires hex nonce (16..128 hex chars)');
  }

  let bodySha256Hex: string;
  if (input.bodySha256Hex !== undefined) {
    const lower = input.bodySha256Hex.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(lower)) throw new Error('Invalid bodySha256Hex');
    bodySha256Hex = lower;
  } else {
    bodySha256Hex = computeBodySha256Hex(input.body);
  }

  const privKey = typeof input.privateKeyPem === 'string'
    ? crypto.createPrivateKey({ key: input.privateKeyPem, format: 'pem' })
    : input.privateKeyPem;
  if (privKey.type !== 'private' || privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('LeafSig signing requires an Ed25519 private key');
  }

  const signingString = buildLeafSigSigningString({
    method,
    path: input.path,
    nodeId: input.nodeId,
    ts,
    nonce,
    bodySha256Hex,
  });
  const sig = crypto.sign(null, Buffer.from(signingString, 'utf8'), privKey).toString('base64url');
  const authorization = `${LEAF_SIG_SCHEME} nodeId=${input.nodeId},ts=${ts},nonce=${nonce},sig=${sig}`;

  return { authorization, nodeId: input.nodeId, ts, nonce, sig, bodySha256Hex };
}

export async function preVerifyLeafSigRequest(
  input: Omit<VerifyLeafSigRequestInput, 'body' | 'bodySha256Hex'>,
): Promise<PreVerifyLeafSigResult> {
  const parsed = parseLeafSigHeader(input.authorization);
  if (!parsed.ok) return parsed;

  const { nodeId, ts, nonce, sig } = parsed.value;
  const normalizedPath = normalizeLeafSigPath(input.path);
  if (!normalizedPath.ok) return normalizedPath;
  const canonicalRoute = canonicalizeLeafSigRoutePath(input.path);
  const primaryPath = canonicalRoute.ok ? canonicalRoute.path : normalizedPath.path;
  const alternateCanonicalPaths: string[] = [];
  const seenPaths = new Set<string>([primaryPath]);
  if (!seenPaths.has(normalizedPath.path)) {
    seenPaths.add(normalizedPath.path);
    alternateCanonicalPaths.push(normalizedPath.path);
  }
  if (input.alternatePaths && input.alternatePaths.length > 0) {
    for (const alt of input.alternatePaths) {
      const normAlt = normalizeLeafSigPath(alt);
      if (normAlt.ok && !seenPaths.has(normAlt.path)) {
        seenPaths.add(normAlt.path);
        alternateCanonicalPaths.push(normAlt.path);
      }
    }
  }

  const maxSkewMs = input.maxSkewMs ?? DEFAULT_LEAF_SIG_MAX_SKEW_MS;
  const nowMs = (input.now ?? Date.now)();
  if (Math.abs(nowMs - ts) > maxSkewMs) {
    return { ok: false, reason: 'clock_skew_exceeded' };
  }

  if (input.nonceCache) {
    if (input.nonceCache.hasActive(nodeId, nonce, nowMs)) {
      return { ok: false, reason: 'nonce_replayed' };
    }
    if (!input.nonceCache.hasCapacityFor(nodeId, nowMs)) {
      return { ok: false, reason: 'nonce_cache_full' };
    }
  }

  let sigBuf: Buffer;
  try {
    sigBuf = Buffer.from(sig, 'base64url');
  } catch {
    return { ok: false, reason: 'invalid_signature_encoding' };
  }
  if (sigBuf.byteLength !== 64 || sigBuf.toString('base64url') !== sig) {
    return { ok: false, reason: 'invalid_signature_encoding' };
  }

  let cred: LeafSigCredentialLookupResult | null;
  try {
    cred = await input.resolveCredential(nodeId);
  } catch {
    return { ok: false, reason: 'lookup_error' };
  }
  if (!cred) return { ok: false, reason: 'credential_not_found' };
  if (cred.status !== undefined && cred.status !== 'active') {
    return { ok: false, reason: 'credential_revoked' };
  }

  let pubKey: crypto.KeyObject;
  try {
    pubKey = crypto.createPublicKey({ key: cred.publicKeyPem, format: 'pem' });
  } catch {
    return { ok: false, reason: 'invalid_public_key' };
  }
  if (pubKey.type !== 'public' || pubKey.asymmetricKeyType !== 'ed25519') {
    return { ok: false, reason: 'invalid_public_key' };
  }

  return {
    ok: true,
    pending: {
      nodeId,
      ts,
      nonce,
      sigBuf,
      method: input.method.trim().toUpperCase(),
      canonicalPath: primaryPath,
      ...(alternateCanonicalPaths.length > 0 ? { alternateCanonicalPaths } : {}),
      nowMs,
      maxSkewMs,
      pubKey,
      credential: cred,
    },
  };
}

export function completeLeafSigVerification(
  pending: PreVerifiedLeafSigRequest,
  opts: {
    body?: Buffer | Uint8Array | string | null;
    bodySha256Hex?: string;
    nonceCache?: LeafSigNonceCache;
    now?: () => number;
  } = {},
): VerifyLeafSigResult {
  let bodySha256Hex: string;
  if (opts.bodySha256Hex !== undefined) {
    const lower = opts.bodySha256Hex.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(lower)) return { ok: false, reason: 'signature_mismatch' };
    bodySha256Hex = lower;
  } else {
    bodySha256Hex = computeBodySha256Hex(opts.body);
  }

  const candidatePaths = pending.alternateCanonicalPaths?.length
    ? [pending.canonicalPath, ...pending.alternateCanonicalPaths]
    : [pending.canonicalPath];

  let valid = false;
  for (const candidatePath of candidatePaths) {
    const signingString = `${LEAF_SIG_VERSION}\n${pending.method}\n${candidatePath}\n${pending.nodeId}\n${pending.ts}\n${pending.nonce}\n${bodySha256Hex}`;
    try {
      if (crypto.verify(null, Buffer.from(signingString, 'utf8'), pending.pubKey, pending.sigBuf)) {
        valid = true;
        break;
      }
    } catch {
      // try next candidate
    }
  }
  if (!valid) return { ok: false, reason: 'signature_mismatch' };

  if (opts.nonceCache) {
    const recordNowMs = opts.now ? opts.now() : pending.nowMs;
    const expiresAt = Math.max(recordNowMs, pending.ts) + pending.maxSkewMs + NONCE_EXPIRY_GRACE_MS;
    const recorded = opts.nonceCache.checkAndRecord(pending.nodeId, pending.nonce, recordNowMs, expiresAt);
    if (!recorded.ok) {
      return { ok: false, reason: recorded.reason };
    }
  }

  const cred = pending.credential;
  return {
    ok: true,
    nodeId: pending.nodeId,
    ts: pending.ts,
    nonce: pending.nonce,
    bodySha256Hex,
    ...(cred.credentialId !== undefined ? { credentialId: cred.credentialId } : {}),
    ...(cred.keyId !== undefined ? { keyId: cred.keyId } : {}),
    ...(cred.deviceLabel !== undefined ? { deviceLabel: cred.deviceLabel } : {}),
    ...(cred.allowedPlacement !== undefined ? { allowedPlacement: cred.allowedPlacement } : {}),
    ...(cred.allowedCapabilities !== undefined ? { allowedCapabilities: [...cred.allowedCapabilities] } : {}),
  };
}

export async function verifyLeafSigRequest(input: VerifyLeafSigRequestInput): Promise<VerifyLeafSigResult> {
  const pre = await preVerifyLeafSigRequest(input);
  if (!pre.ok) return pre;
  return completeLeafSigVerification(pre.pending, {
    body: input.body,
    bodySha256Hex: input.bodySha256Hex,
    nonceCache: input.nonceCache,
    now: input.now,
  });
}
