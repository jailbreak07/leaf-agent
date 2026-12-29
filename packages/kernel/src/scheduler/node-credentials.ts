// Single-writer SQLite store for single-use node pairing tokens and Ed25519 node credentials (Schema v5).
// Plaintext pairing codes are returned once on creation and NEVER persisted in SQLite.

import crypto from 'node:crypto';
import type {
  NodeCredentialGetResponse,
  NodeCredentialListResponse,
  NodeCredentialRecord,
  NodeCredentialRevokeResponse,
  NodeCredentialStatus,
  NodeCredentialTouchResponse,
  NodePairCreateResponse,
  NodePairExchangeResponse,
} from '../protocol/node-types.ts';
import type { KernelDb } from '../store/db.ts';
import { badRequest } from './node-registry-helpers.ts';

export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
export const MAX_PAIRING_TTL_MS = 15 * 60 * 1000;
export const SAFE_PAIR_NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const MAX_DEVICE_LABEL_LEN = 128;
const MAX_CREATED_BY_LEN = 128;
const MAX_OS_ARCH_LEN = 64;
const MAX_REVOKE_REASON_LEN = 256;
const MAX_PUBLIC_KEY_PEM_BYTES = 4096;
const VALID_CREDENTIAL_STATUS = new Set<NodeCredentialStatus>(['active', 'revoked']);

interface PairingTokenRow {
  pair_id: string;
  device_label: string | null;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
}

interface NodeCredentialRow {
  node_id: string;
  credential_id: string;
  key_alg: string;
  public_key_pem: string;
  status: NodeCredentialStatus;
  device_label: string | null;
  os: string | null;
  arch: string | null;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  revoke_reason: string | null;
}

export function hashPairingCodeSha256(code: string): string {
  return crypto.createHash('sha256').update(code, 'utf8').digest('hex');
}

export function isValidNodeIdSyntax(nodeId: unknown): nodeId is string {
  return typeof nodeId === 'string' && SAFE_PAIR_NODE_ID_RE.test(nodeId);
}

export function validateEd25519PublicKeyPem(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > MAX_PUBLIC_KEY_PEM_BYTES) return null;
  if (!trimmed.startsWith('-----BEGIN PUBLIC KEY-----') || !trimmed.endsWith('-----END PUBLIC KEY-----')) {
    return null;
  }
  try {
    const keyObj = crypto.createPublicKey({ key: trimmed, format: 'pem' });
    if (keyObj.type !== 'public' || keyObj.asymmetricKeyType !== 'ed25519') return null;
    return keyObj.export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    return null;
  }
}

function normalizeOptionalString(raw: unknown, field: string, maxLen: number): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw badRequest(`${field} must be a string`);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) throw badRequest(`${field} exceeds max length (${maxLen})`);
  if (/[\0\r\n]/.test(trimmed)) throw badRequest(`${field} contains invalid control characters`);
  return trimmed;
}

function toCredentialRecord(row: NodeCredentialRow): NodeCredentialRecord {
  return {
    nodeId: row.node_id,
    credentialId: row.credential_id,
    keyAlg: 'ed25519',
    publicKeyPem: row.public_key_pem,
    status: row.status === 'revoked' ? 'revoked' : 'active',
    deviceLabel: row.device_label ?? null,
    os: row.os ?? null,
    arch: row.arch ?? null,
    createdAt: Number(row.created_at),
    lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
    revokeReason: row.revoke_reason ?? null,
  };
}

function prepareStatements(db: KernelDb) {
  const p = (sql: string) => db.raw.prepare(sql);
  return {
    insertPairingToken: p(
      `INSERT INTO node_pairing_tokens (
         pair_id, code_hash_sha256, device_label, created_by,
         created_at, expires_at, used_at, issued_node_id, revoked_at
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    ),
    selectPairingByCodeHash: p(
      `SELECT pair_id, device_label, expires_at, used_at, revoked_at
       FROM node_pairing_tokens
       WHERE code_hash_sha256 = ?`,
    ),
    consumePairingTokenCas: p(
      `UPDATE node_pairing_tokens
       SET used_at = ?, issued_node_id = ?
       WHERE pair_id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
    ),
    deleteRevokedCredential: p(
      "DELETE FROM node_credentials WHERE node_id = ? AND status = 'revoked'",
    ),
    insertCredential: p(
      `INSERT INTO node_credentials (
         node_id, credential_id, key_alg, public_key_pem, token_hash_sha256,
         status, device_label, os, arch, created_at, last_used_at, revoked_at, revoke_reason
       ) VALUES (?, ?, 'ed25519', ?, NULL, 'active', ?, ?, ?, ?, NULL, NULL, NULL)`,
    ),
    selectCredentialByNodeId: p(
      `SELECT node_id, credential_id, key_alg, public_key_pem, status,
              device_label, os, arch, created_at, last_used_at, revoked_at, revoke_reason
       FROM node_credentials
       WHERE node_id = ?`,
    ),
    selectAllCredentials: p(
      `SELECT node_id, credential_id, key_alg, public_key_pem, status,
              device_label, os, arch, created_at, last_used_at, revoked_at, revoke_reason
       FROM node_credentials
       ORDER BY created_at DESC, node_id ASC`,
    ),
    selectCredentialsByStatus: p(
      `SELECT node_id, credential_id, key_alg, public_key_pem, status,
              device_label, os, arch, created_at, last_used_at, revoked_at, revoke_reason
       FROM node_credentials
       WHERE status = ?
       ORDER BY created_at DESC, node_id ASC`,
    ),
    revokeCredential: p(
      `UPDATE node_credentials
       SET status = 'revoked', revoked_at = ?, revoke_reason = ?
       WHERE node_id = ? AND status = 'active'`,
    ),
    touchCredential: p(
      `UPDATE node_credentials
       SET last_used_at = ?
       WHERE node_id = ? AND status = 'active'`,
    ),
  };
}

export interface CreatePairingTokenInput {
  deviceLabel?: string | null;
  createdBy?: string | null;
  ttlMs?: number;
}

export interface ExchangePairingTokenInput {
  code: string;
  publicKeyPem: string;
  nodeId?: string;
  os?: string;
  arch?: string;
  deviceLabel?: string | null;
}

export class NodeCredentialStore {
  private readonly db: KernelDb;
  private readonly stmts: ReturnType<typeof prepareStatements>;

  constructor(db: KernelDb) {
    this.db = db;
    this.stmts = prepareStatements(db);
  }

  createPairingToken(input: CreatePairingTokenInput = {}, now: number = Date.now()): NodePairCreateResponse {
    let ttlMs = DEFAULT_PAIRING_TTL_MS;
    if (input.ttlMs !== undefined) {
      if (typeof input.ttlMs !== 'number' || !Number.isFinite(input.ttlMs) || input.ttlMs <= 0) {
        throw badRequest('ttlMs must be a positive finite number');
      }
      ttlMs = Math.min(MAX_PAIRING_TTL_MS, Math.trunc(input.ttlMs));
      if (ttlMs < 1) throw badRequest('ttlMs must be at least 1ms');
    }
    const deviceLabel = normalizeOptionalString(input.deviceLabel, 'deviceLabel', MAX_DEVICE_LABEL_LEN);
    const createdBy = normalizeOptionalString(input.createdBy, 'createdBy', MAX_CREATED_BY_LEN);
    const pairId = `pair_${crypto.randomBytes(12).toString('hex')}`;
    const code = `lp_${crypto.randomBytes(24).toString('base64url')}`;
    const codeHash = hashPairingCodeSha256(code);
    const expiresAt = now + ttlMs;

    this.db.inTransaction(() => {
      this.stmts.insertPairingToken.run(pairId, codeHash, deviceLabel, createdBy, now, expiresAt);
    });

    return { ok: true, pairId, code, deviceLabel, createdAt: now, expiresAt };
  }

  exchangePairingToken(input: ExchangePairingTokenInput, now: number = Date.now()): NodePairExchangeResponse {
    const rawCode = typeof input.code === 'string' ? input.code.trim() : '';
    if (!rawCode || rawCode.length > 512) {
      return { ok: false, reason: 'invalid_code' };
    }

    const canonicalPem = validateEd25519PublicKeyPem(input.publicKeyPem);
    if (!canonicalPem) {
      return { ok: false, reason: 'invalid_public_key' };
    }

    let requestedNodeId: string | null = null;
    if (input.nodeId !== undefined) {
      if (typeof input.nodeId !== 'string' || !isValidNodeIdSyntax(input.nodeId.trim())) {
        return { ok: false, reason: 'invalid_node_id' };
      }
      requestedNodeId = input.nodeId.trim();
    }

    const os = normalizeOptionalString(input.os, 'os', MAX_OS_ARCH_LEN);
    const arch = normalizeOptionalString(input.arch, 'arch', MAX_OS_ARCH_LEN);
    const inputDeviceLabel = normalizeOptionalString(input.deviceLabel, 'deviceLabel', MAX_DEVICE_LABEL_LEN);
    const codeHash = hashPairingCodeSha256(rawCode);

    return this.db.inTransaction<NodePairExchangeResponse>(() => {
      const tokenRow = this.stmts.selectPairingByCodeHash.get(codeHash) as PairingTokenRow | undefined;
      if (!tokenRow) return { ok: false, reason: 'invalid_code' };
      if (tokenRow.revoked_at !== null) return { ok: false, reason: 'code_revoked' };
      if (tokenRow.used_at !== null) return { ok: false, reason: 'code_already_used' };
      if (Number(tokenRow.expires_at) <= now) return { ok: false, reason: 'code_expired' };

      const nodeId = requestedNodeId ?? `node-${crypto.randomBytes(6).toString('hex')}`;
      const existingCred = this.stmts.selectCredentialByNodeId.get(nodeId) as NodeCredentialRow | undefined;
      if (existingCred && existingCred.status !== 'revoked') return { ok: false, reason: 'node_id_conflict' };
      // LeafSig authenticates the key, so issuing a new credential ID alone cannot rotate it.
      if (existingCred?.public_key_pem === canonicalPem) return { ok: false, reason: 'invalid_public_key' };

      const casRes = this.stmts.consumePairingTokenCas.run(now, nodeId, tokenRow.pair_id, now);
      if (Number(casRes.changes) !== 1) {
        return { ok: false, reason: 'code_already_used' };
      }

      const credentialId = `cred_${crypto.randomBytes(12).toString('hex')}`;
      const effectiveLabel = inputDeviceLabel ?? tokenRow.device_label ?? null;
      // Replace the entire revoked row in the same transaction as code consumption.
      if (existingCred) this.stmts.deleteRevokedCredential.run(nodeId);
      this.stmts.insertCredential.run(
        nodeId,
        credentialId,
        canonicalPem,
        effectiveLabel,
        os,
        arch,
        now,
      );

      const inserted = this.stmts.selectCredentialByNodeId.get(nodeId) as NodeCredentialRow | undefined;
      if (!inserted) throw new Error('Missing NodeCredentialRow after write');
      return { ok: true, credential: toCredentialRecord(inserted) };
    });
  }

  getCredential(nodeId: string): NodeCredentialGetResponse {
    const trimmed = typeof nodeId === 'string' ? nodeId.trim() : '';
    if (!trimmed) throw badRequest('nodeId must be a non-empty string');
    const row = this.stmts.selectCredentialByNodeId.get(trimmed) as NodeCredentialRow | undefined;
    return { ok: true, credential: row ? toCredentialRecord(row) : null };
  }

  listCredentials(filter: { status?: NodeCredentialStatus } = {}): NodeCredentialListResponse {
    if (filter.status !== undefined) {
      if (!VALID_CREDENTIAL_STATUS.has(filter.status)) {
        throw badRequest(`Invalid credential status: ${String(filter.status)}`);
      }
      const rows = this.stmts.selectCredentialsByStatus.all(filter.status) as unknown as NodeCredentialRow[];
      return { ok: true, credentials: rows.map(toCredentialRecord) };
    }
    const rows = this.stmts.selectAllCredentials.all() as unknown as NodeCredentialRow[];
    return { ok: true, credentials: rows.map(toCredentialRecord) };
  }

  revokeCredential(
    nodeId: string,
    reason?: string | null,
    now: number = Date.now(),
  ): NodeCredentialRevokeResponse {
    const trimmed = typeof nodeId === 'string' ? nodeId.trim() : '';
    if (!trimmed) throw badRequest('nodeId must be a non-empty string');
    const cleanReason = normalizeOptionalString(reason, 'reason', MAX_REVOKE_REASON_LEN);

    return this.db.inTransaction<NodeCredentialRevokeResponse>(() => {
      const existing = this.stmts.selectCredentialByNodeId.get(trimmed) as NodeCredentialRow | undefined;
      if (!existing) return { ok: false, reason: 'not_found' };
      if (existing.status === 'revoked') {
        return {
          ok: true,
          revoked: false,
          alreadyRevoked: true,
          credential: toCredentialRecord(existing),
        };
      }
      const res = this.stmts.revokeCredential.run(now, cleanReason, trimmed);
      const updated = this.stmts.selectCredentialByNodeId.get(trimmed) as NodeCredentialRow | undefined;
      if (!updated) throw new Error('Missing NodeCredentialRow after write');
      return {
        ok: true,
        revoked: Number(res.changes) === 1,
        alreadyRevoked: false,
        credential: toCredentialRecord(updated),
      };
    });
  }

  touchCredential(nodeId: string, now: number = Date.now()): NodeCredentialTouchResponse {
    const trimmed = typeof nodeId === 'string' ? nodeId.trim() : '';
    if (!trimmed) throw badRequest('nodeId must be a non-empty string');
    const res = this.db.inTransaction(() => this.stmts.touchCredential.run(now, trimmed));
    const updated = Number(res.changes) === 1;
    return { ok: true, updated, lastUsedAt: updated ? now : null };
  }

  deleteRevokedCredential(
    nodeId: string,
  ): { ok: true; deleted: boolean } | { ok: false; reason: 'credential_active' } {
    const trimmed = typeof nodeId === 'string' ? nodeId.trim() : '';
    if (!trimmed) throw badRequest('nodeId must be a non-empty string');
    return this.db.inTransaction(() => {
      const existing = this.stmts.selectCredentialByNodeId.get(trimmed) as NodeCredentialRow | undefined;
      if (!existing) return { ok: true, deleted: false } as const;
      if (existing.status !== 'revoked') return { ok: false, reason: 'credential_active' } as const;
      const res = this.stmts.deleteRevokedCredential.run(trimmed);
      return { ok: true, deleted: Number(res.changes) === 1 } as const;
    });
  }
}
