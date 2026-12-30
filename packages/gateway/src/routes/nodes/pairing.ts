// Execution Node pairing routes (/api/nodes/pair/*), pairing receipt cache, and exchange rate limiting.

import { createHash } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import {
  loadRemoteNodeIdentity,
  normalizeControlPlaneEndpoints,
  pairRemoteNode,
  resolveRemoteNodeIdentityPath,
} from '../../../../node/src/index.ts';
import { parsePositiveIntEnv, resolveClientIp, sendError, sendJson } from '../../auth.ts';
import { admitAuth, readJsonBody, type RouteContext, type RouteRequest } from '../context.ts';
import { publishSettingsUpdated } from '../sync-and-sse.ts';
import {
  AUTO_NODE_DISPATCH_PAIR_ACTOR,
  assertOwnerOrLoopbackLocal,
  ensureNodeDispatchEnabledForPairing,
  requireMethod,
  resolveGatewayDataDir,
} from './network-and-policy.ts';

const MAX_PAIR_START_BODY_BYTES = 8 * 1024;
const MAX_PAIR_EXCHANGE_BODY_BYTES = 16 * 1024;
const MAX_PAIR_JOIN_BODY_BYTES = 8 * 1024;
const PAIR_CODE_FORBIDDEN_CHAR_RE = /\s|[\x00-\x1f\x7f]/;
const DEFAULT_EXCHANGE_RATE_WINDOW_MS = 60_000;
const DEFAULT_EXCHANGE_RATE_MAX = 20;
const MAX_RATE_BUCKETS = 4096;

interface RateBucket { count: number; resetAt: number; }
interface PairingReceiptRecord {
  pairId: string;
  codeHash: string | null;
  deviceLabel: string | null;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
  redeemedNodeId: string | null;
}

const MAX_PAIRING_RECEIPTS = 64;
const PAIRING_RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;

const exchangeRateByStore = new WeakMap<object, Map<string, RateBucket>>();
const pairingReceiptsByStore = new WeakMap<object, Map<string, PairingReceiptRecord>>();

function hashPairingCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

function getPairingReceipts(store: object): Map<string, PairingReceiptRecord> {
  let map = pairingReceiptsByStore.get(store);
  if (!map) {
    map = new Map();
    pairingReceiptsByStore.set(store, map);
  }
  return map;
}

function insertPairingReceipt(
  receipts: Map<string, PairingReceiptRecord>,
  id: string,
  entry: PairingReceiptRecord,
  now: number = Date.now(),
): void {
  const cutoff = now - PAIRING_RECEIPT_RETENTION_MS;
  for (const [existingId, r] of receipts) {
    if (Math.max(r.expiresAt, r.consumedAt ?? 0) < cutoff) receipts.delete(existingId);
  }
  receipts.delete(id);
  while (receipts.size >= MAX_PAIRING_RECEIPTS) {
    const oldest = receipts.keys().next().value;
    if (oldest === undefined) break;
    receipts.delete(oldest);
  }
  receipts.set(id, entry);
}

function recordPairingStarted(
  store: object,
  created: { pairId: string; code: string; deviceLabel?: string | null; createdAt: number; expiresAt: number },
  now: number = Date.now(),
): void {
  const receipts = getPairingReceipts(store);
  insertPairingReceipt(
    receipts,
    created.pairId,
    {
      pairId: created.pairId,
      codeHash: hashPairingCode(created.code),
      deviceLabel: created.deviceLabel ?? null,
      createdAt: created.createdAt,
      expiresAt: created.expiresAt,
      consumedAt: null,
      redeemedNodeId: null,
    },
    now,
  );
}

function recordPairingRedeemed(
  store: object,
  code: string,
  nodeId: string,
  consumedAt: number,
  deviceLabel?: string | null,
  now: number = Date.now(),
): PairingReceiptRecord | null {
  const receipts = getPairingReceipts(store);
  const targetHash = hashPairingCode(code);
  for (const receipt of receipts.values()) {
    if (receipt.codeHash === targetHash && receipt.consumedAt === null) {
      receipt.consumedAt = consumedAt;
      receipt.redeemedNodeId = nodeId;
      receipt.codeHash = null;
      return receipt;
    }
  }
  const fallbackId = `redeemed_${nodeId}_${consumedAt}`;
  const entry: PairingReceiptRecord = {
    pairId: fallbackId,
    codeHash: null,
    deviceLabel: deviceLabel ?? null,
    createdAt: consumedAt,
    expiresAt: consumedAt,
    consumedAt,
    redeemedNodeId: nodeId,
  };
  insertPairingReceipt(receipts, fallbackId, entry, now);
  return entry;
}

export function listRecentPairingReceipts(store: object, now: number) {
  const receipts = getPairingReceipts(store);
  const cutoff = now - PAIRING_RECEIPT_RETENTION_MS;
  const out: Array<{
    pairId: string;
    deviceLabel: string | null;
    createdAt: number;
    expiresAt: number;
    status: 'pending' | 'redeemed' | 'expired';
    consumedAt: number | null;
    redeemedNodeId: string | null;
  }> = [];
  for (const [id, r] of receipts) {
    if (Math.max(r.expiresAt, r.consumedAt ?? 0) < cutoff) {
      receipts.delete(id);
      continue;
    }
    out.push({
      pairId: r.pairId,
      deviceLabel: r.deviceLabel,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      status: r.consumedAt !== null ? 'redeemed' : r.expiresAt <= now ? 'expired' : 'pending',
      consumedAt: r.consumedAt,
      redeemedNodeId: r.redeemedNodeId,
    });
  }
  return out;
}

function getRateBuckets(map: WeakMap<object, Map<string, RateBucket>>, store: object): Map<string, RateBucket> {
  let buckets = map.get(store);
  if (!buckets) { buckets = new Map<string, RateBucket>(); map.set(store, buckets); }
  return buckets;
}

function checkRateLimit(
  buckets: Map<string, RateBucket>,
  ip: string,
  maxReqs: number,
  windowMs: number,
  increment: boolean,
  nowMs = Date.now(),
): { ok: true } | { ok: false; retryAfterSec: number } {
  const existing = buckets.get(ip);
  if (existing && existing.resetAt > nowMs) {
    if (existing.count >= maxReqs) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000)) };
    if (increment) existing.count += 1;
    return { ok: true };
  }
  if (existing) buckets.delete(ip);
  if (!increment) return { ok: true };
  if (buckets.size >= MAX_RATE_BUCKETS) {
    for (const [k, v] of buckets) if (v.resetAt <= nowMs) buckets.delete(k);
    while (buckets.size >= MAX_RATE_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }
  buckets.set(ip, { count: 1, resetAt: nowMs + windowMs });
  return { ok: true };
}

function checkPairExchangeRateLimit(ctx: RouteContext, req: IncomingMessage, nowMs = Date.now()): { ok: true } | { ok: false; retryAfterSec: number } {
  const maxReqs = parsePositiveIntEnv(ctx.env, 'LEAF_PAIR_EXCHANGE_RATE_MAX', DEFAULT_EXCHANGE_RATE_MAX);
  const windowMs = parsePositiveIntEnv(ctx.env, 'LEAF_PAIR_EXCHANGE_RATE_WINDOW_MS', DEFAULT_EXCHANGE_RATE_WINDOW_MS);
  const clientIp = resolveClientIp(req, ctx.config.trustProxy);
  return checkRateLimit(getRateBuckets(exchangeRateByStore, ctx.store), clientIp, maxReqs, windowMs, true, nowMs);
}

export async function handleNodePairingRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;

  // POST /api/nodes/pair/start (authenticated Console/Admin session)
  if (pathname === '/api/nodes/pair/start') {
    if (!requireMethod(res, method, 'POST')) return true;
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    if (!ctx.bridge.createNodePairing) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前网关未启用节点配对功能');
      return true;
    }
    const body = await readJsonBody(req, MAX_PAIR_START_BODY_BYTES);
    const deviceLabel = typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined;
    const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : undefined;
    const created = await ctx.bridge.createNodePairing({
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      createdBy: session.role,
    });
    recordPairingStarted(ctx.store, created);
    sendJson(res, 200, {
      ok: true,
      pairId: created.pairId,
      code: created.code,
      expiresAt: created.expiresAt,
      createdAt: created.createdAt,
      deviceLabel: created.deviceLabel,
    });
    return true;
  }

  // Both operations modify this desktop's saved child identity.
  const leaving = pathname === '/api/nodes/pair/leave';
  if (leaving || pathname === '/api/nodes/pair/join') {
    if (!requireMethod(res, method, 'POST')) return true;
    const session = admitAuth(ctx, req, res, 'owner');
    if (!session) return true;
    if (!assertOwnerOrLoopbackLocal(ctx, req, res, session)) return true;

    const body = await readJsonBody(req, MAX_PAIR_JOIN_BODY_BYTES);
    if (leaving) {
      const opts = { dataDir: resolveGatewayDataDir(ctx), env: ctx.env };
      try {
        const identity = loadRemoteNodeIdentity(opts);
        if (identity) {
          if (identity.nodeId !== body.nodeId || identity.pairedAt !== body.pairedAt) {
            sendError(res, 409, 'PAIRING_CHANGED', '主机配置已变更，请刷新后重试');
            return true;
          }
          // DesktopNodeWssSupervisor watches this file and disconnects on deletion.
          unlinkSync(resolveRemoteNodeIdentityPath(opts));
        }
      } catch {
        sendError(res, 500, 'LEAVE_FAILED', '无法移除本机的主机配置');
        return true;
      }
      publishSettingsUpdated(ctx, ['nodes.remoteNode']);
      sendJson(res, 200, { ok: true });
      return true;
    }

    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const rawCode = typeof body.code === 'string' ? body.code.trim() : '';
    const deviceLabel = typeof body.deviceLabel === 'string' ? body.deviceLabel.trim() : undefined;
    if (body.nodeId !== undefined && typeof body.nodeId !== 'string') {
      sendError(res, 400, 'INVALID_NODE_ID', '节点 ID 格式无效');
      return true;
    }
    const rawNodeId = typeof body.nodeId === 'string' ? body.nodeId.trim() : '';

    if (!rawUrl) {
      sendError(res, 400, 'INVALID_URL', '请输入主机地址');
      return true;
    }
    try {
      normalizeControlPlaneEndpoints(rawUrl);
    } catch {
      sendError(res, 400, 'INVALID_URL', '主机地址格式无效，请检查后重试');
      return true;
    }
    if (!rawCode || PAIR_CODE_FORBIDDEN_CHAR_RE.test(rawCode)) {
      sendError(res, 400, 'INVALID_PAIRING_CODE', '请输入有效的一次性配对码（不能包含空白字符）');
      return true;
    }

    const dataDir = resolveGatewayDataDir(ctx);
    try {
      const paired = await pairRemoteNode({
        url: rawUrl,
        code: rawCode,
        ...(deviceLabel ? { deviceLabel } : {}),
        ...(rawNodeId ? { nodeId: rawNodeId, explicitNodeId: true } : {}),
        dataDir,
        env: ctx.env,
        fetchImpl: ctx.fetchImpl,
        now: ctx.now,
      });
      publishSettingsUpdated(ctx, ['nodes.remoteNode']);
      sendJson(res, 200, {
        ok: true,
        nodeId: paired.identity.nodeId,
        credentialId: paired.identity.credentialId,
        baseUrl: paired.identity.baseUrl,
        wsUrl: paired.identity.wsUrl,
        deviceLabel: paired.identity.deviceLabel ?? null,
        pairedAt: paired.identity.pairedAt,
        identitySaved: true,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const errCode = (err as NodeJS.ErrnoException | null)?.code
        ?? ((err as { cause?: NodeJS.ErrnoException } | null)?.cause?.code);
      const isLocalPersistError =
        msg.includes('Refusing to access remote node identity') ||
        msg.includes('Remote node identity directory') ||
        (!msg.startsWith('Remote node pairing ') &&
          typeof errCode === 'string' &&
          ['EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(errCode));
      if (msg.includes('(401 ')) {
        sendError(res, 401, 'INVALID_PAIRING_CODE', '配对码无效或已过期，请在主机重新生成后再试');
      } else if (msg.includes('(429)')) {
        sendError(res, 429, 'RATE_LIMITED', '配对尝试次数过多，请稍后再试');
      } else if (msg.includes('(409 ') || msg.includes('NODE_ID_CONFLICT')) {
        sendError(res, 409, 'NODE_ID_CONFLICT', '该节点 ID 已被注册，请更换名称或先在主机移除旧节点');
      } else if (msg.includes('through an HTTP(S) proxy')) {
        sendError(
          res,
          400,
          'PROXY_BYPASS_REQUIRED',
          '检测到系统 HTTP(S) 代理拦截了明文或局域网配对地址，请改用 https:// 或将该主机加入 NO_PROXY 后重试',
        );
      } else if (msg.includes('SSRF protection')) {
        sendError(res, 400, 'BLOCKED_PAIRING_HOST', '该主机地址属于受保护元数据或非法网段，已拒绝配对连接');
      } else if (isLocalPersistError) {
        sendError(
          res,
          500,
          'IDENTITY_PERSIST_FAILED',
          '保存本机节点凭据失败，请检查数据目录读写权限与磁盘空间（若配对码已失效，请在主机重新生成）',
        );
      } else if (
        msg.startsWith('Invalid nodeId') ||
        msg.startsWith('Invalid pairing code') ||
        msg.startsWith('Invalid control plane URL')
      ) {
        sendError(res, 400, 'BAD_REQUEST', '配对参数无效，请检查主机地址与配对码');
      } else {
        sendError(res, 502, 'PAIRING_FAILED', '连接主机配对失败，请确认主机地址可达且已开启局域网接入');
      }
    }
    return true;
  }

  // POST /api/nodes/pair/exchange (node-called, rate-limited per IP, strict body cap)
  if (pathname === '/api/nodes/pair/exchange') {
    if (!requireMethod(res, method, 'POST')) return true;
    const rl = checkPairExchangeRateLimit(ctx, req);
    if (!rl.ok) {
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      sendError(res, 429, 'RATE_LIMITED', `配对请求过于频繁，请 ${rl.retryAfterSec} 秒后再试`);
      return true;
    }
    if (!ctx.bridge.exchangeNodePairing) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前网关未启用节点配对功能');
      return true;
    }
    const body = await readJsonBody(req, MAX_PAIR_EXCHANGE_BODY_BYTES);
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const publicKeyPem = typeof body.publicKeyPem === 'string' ? body.publicKeyPem : '';
    const os = typeof body.os === 'string' ? body.os.trim() : '';
    const arch = typeof body.arch === 'string' ? body.arch.trim() : '';
    const deviceLabel = typeof body.deviceLabel === 'string' ? body.deviceLabel : undefined;
    if (body.nodeId !== undefined && typeof body.nodeId !== 'string') {
      sendError(res, 400, 'INVALID_NODE_ID', 'nodeId must be a string');
      return true;
    }
    const nodeId = body.nodeId;

    if (!publicKeyPem.trim()) {
      sendError(res, 400, 'INVALID_PUBLIC_KEY', 'publicKeyPem is required');
      return true;
    }
    if (!os || !arch) {
      sendError(res, 400, 'BAD_REQUEST', 'os and arch are required non-empty strings');
      return true;
    }
    if (!code) {
      sendError(res, 401, 'INVALID_PAIRING_CODE', '配对码无效或已过期');
      return true;
    }

    const exchanged = await ctx.bridge.exchangeNodePairing({
      code,
      publicKeyPem,
      os,
      arch,
      ...(deviceLabel !== undefined ? { deviceLabel } : {}),
      ...(nodeId !== undefined ? { nodeId } : {}),
    });

    if (!exchanged.ok) {
      if (exchanged.reason === 'invalid_public_key') {
        sendError(res, 400, 'INVALID_PUBLIC_KEY', 'Invalid Ed25519 SPKI publicKeyPem');
        return true;
      }
      if (exchanged.reason === 'invalid_node_id') {
        sendError(res, 400, 'INVALID_NODE_ID', 'Invalid nodeId syntax');
        return true;
      }
      if (exchanged.reason === 'node_id_conflict') {
        sendError(res, 409, 'NODE_ID_CONFLICT', '该节点 ID 已被注册');
        return true;
      }
      // Uniform 401 for bad / used / expired / revoked pairing codes (no oracle).
      sendError(res, 401, 'INVALID_PAIRING_CODE', '配对码无效或已过期');
      return true;
    }

    ensureNodeDispatchEnabledForPairing(ctx, AUTO_NODE_DISPATCH_PAIR_ACTOR);
    const receipt = recordPairingRedeemed(
      ctx.store,
      code,
      exchanged.credential.nodeId,
      exchanged.credential.createdAt,
      exchanged.credential.deviceLabel,
    );

    publishSettingsUpdated(ctx, ['nodes']);
    sendJson(res, 200, {
      ok: true,
      nodeId: exchanged.credential.nodeId,
      credentialId: exchanged.credential.credentialId,
      keyAlg: 'ed25519',
      createdAt: exchanged.credential.createdAt,
      ...(receipt ? { pairId: receipt.pairId, consumedAt: receipt.consumedAt, redeemedNodeId: receipt.redeemedNodeId } : {}),
    });
    return true;
  }

  return false;
}
