// Execution Node inventory listing, credential revocation, and offline node deletion routes.

import { DEFAULT_NODE_STALE_MS } from '../../../../kernel/src/scheduler/node-registry.ts';
import type { NodeCredentialRecord, NodeRecord } from '../../../../kernel/src/client.ts';
import { sendError, sendJson } from '../../auth.ts';
import { isLoopbackAddress } from '../../config.ts';
import { isManagedRuntimeMode } from '../../managed-runtime.ts';
import {
  admitAuth,
  assertOriginCsrfHeaders,
  getTurnControl,
  readJsonBody,
  safeDecodeURIComponent,
  type RouteRequest,
} from '../context.ts';
import { resolveAppVersionAndCommit } from '../onboarding.ts';
import { publishSettingsUpdated } from '../sync-and-sse.ts';
import {
  listPrivateLanIpv4Addresses,
  readPersistedLanConfigState,
  readRemoteNodeIdentitySummary,
  requireMethod,
  resolveEffectivePort,
  resolveGatewayDataDir,
  resolvePairingOrigin,
  sanitizeCredential,
} from './network-and-policy.ts';
import { listRecentPairingReceipts } from './pairing.ts';

const MAX_REVOKE_BODY_BYTES = 8 * 1024;

export async function handleNodeInventoryRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;

  // GET /api/nodes (authenticated Console/Admin session)
  if (pathname === '/api/nodes') {
    if (!requireMethod(res, method, 'GET')) return true;
    if (!admitAuth(ctx, req, res, 'read')) return true;
    if (isManagedRuntimeMode(ctx.env ?? process.env)) {
      sendError(res, 403, 'MANAGED_RUNTIME_FORBIDDEN', 'Host nodes are unavailable in managed mode');
      return true;
    }

    const [credRes, regRes] = await Promise.all([
      ctx.bridge.listNodeCredentials ? ctx.bridge.listNodeCredentials() : Promise.resolve({ ok: true as const, credentials: [] as NodeCredentialRecord[] }),
      ctx.bridge.listNodes ? ctx.bridge.listNodes() : Promise.resolve({ nodes: [] as NodeRecord[], summary: null }),
    ]);

    const regById = new Map<string, NodeRecord>();
    for (const n of regRes.nodes) regById.set(n.nodeId, n);
    const credById = new Map<string, NodeCredentialRecord>();
    for (const c of credRes.credentials) credById.set(c.nodeId, c);

    const allIds = new Set<string>([...credById.keys(), ...regById.keys()]);
    const staleCutoff = Date.now() - DEFAULT_NODE_STALE_MS;
    const activeTurnByTurnId = new Map<string, { actorId: string; issueId: string | null; startedAt?: number }>();
    const turnControl = getTurnControl(ctx);
    if (turnControl) {
      const listed = ctx.store.listAgents();
      const agents = Array.isArray(listed) ? listed : listed.agents;
      for (const agent of agents) {
        const active = turnControl.getActiveActorTurn(agent.id);
        if (active?.turnId) {
          const agentIssueId =
            (agent as { issueId?: string | null; issue_id?: string | null }).issueId ??
            (agent as { issue_id?: string | null }).issue_id ??
            null;
          activeTurnByTurnId.set(active.turnId, {
            actorId: agent.id,
            issueId: active.issueId ?? agentIssueId,
            ...(typeof active.startedAt === 'number' && Number.isFinite(active.startedAt)
              ? { startedAt: active.startedAt }
              : {}),
          });
        }
      }
    }
    const nodes = [...allIds].map((id) => {
      const cred = credById.get(id) ?? null;
      const reg = regById.get(id) ?? null;
      const liveWss = ctx.nodeBridge?.getNode(id) ?? null;
      // Socket presence and scheduler readiness are separate. Never wait for
      // the periodic registry sweep to reflect disconnects or stale heartbeats.
      const connected = Boolean(liveWss?.connected);
      const regLastHeartbeatAt =
        typeof reg?.lastHeartbeatAt === 'number' && Number.isFinite(reg.lastHeartbeatAt) ? reg.lastHeartbeatAt : null;
      const liveLastSeenAt =
        typeof liveWss?.lastSeenAt === 'number' && Number.isFinite(liveWss.lastSeenAt) ? liveWss.lastSeenAt : null;
      const lastHeartbeatAt =
        regLastHeartbeatAt !== null && liveLastSeenAt !== null
          ? Math.max(regLastHeartbeatAt, liveLastSeenAt)
          : regLastHeartbeatAt ?? liveLastSeenAt;
      const liveWssFresher =
        liveLastSeenAt !== null && (regLastHeartbeatAt === null || liveLastSeenAt > regLastHeartbeatAt);
      const livePreferredStatus = liveWssFresher
        ? (liveWss?.status === 'draining' || liveWss?.status === 'online' ? liveWss.status : reg?.status)
        : (reg?.status === 'draining' || reg?.status === 'online' ? reg.status : liveWss?.status);
      const status = connected && cred?.status !== 'revoked' && lastHeartbeatAt !== null && lastHeartbeatAt > staleCutoff
        ? (livePreferredStatus === 'draining' ? 'draining' : 'online')
        : 'offline';
      const rawActiveLeases =
        typeof ctx.nodeBridge?.listActiveTurnLeases === 'function'
          ? ctx.nodeBridge.listActiveTurnLeases(id)
          : [];
      const activeLeases = rawActiveLeases.map((lease) => {
        const fromSummary = turnControl?.getDispatchedTurnSummary?.(lease.turnId) ?? null;
        const fromAgent = activeTurnByTurnId.get(lease.turnId) ?? null;
        const leaseExtra = lease as unknown as { actorId?: unknown; issueId?: unknown };
        const actorId =
          fromSummary?.actorId ??
          fromAgent?.actorId ??
          (typeof leaseExtra.actorId === 'string' && leaseExtra.actorId.trim() ? leaseExtra.actorId.trim() : null);
        const issueId =
          fromSummary?.issueId ??
          fromAgent?.issueId ??
          (typeof leaseExtra.issueId === 'string' && leaseExtra.issueId.trim() ? leaseExtra.issueId.trim() : null);
        const startedAt =
          typeof lease.createdAt === 'number' && Number.isFinite(lease.createdAt)
            ? lease.createdAt
            : (fromSummary?.startedAt ?? fromAgent?.startedAt ?? Date.now());
        return { actorId, issueId, startedAt };
      });
      return {
        nodeId: id,
        credentialId: cred?.credentialId ?? null,
        keyAlg: cred?.keyAlg ?? null,
        credentialStatus: cred?.status ?? null,
        deviceLabel: cred?.deviceLabel ?? null,
        os: reg?.os ?? cred?.os ?? null,
        arch: reg?.arch ?? cred?.arch ?? null,
        appVersion: reg?.appVersion ?? liveWss?.appVersion ?? null,
        nodeSha: reg?.nodeSha ?? liveWss?.nodeSha ?? null,
        status,
        drainReason: reg?.drainReason ?? null,
        connected,
        placement: reg?.placement ?? liveWss?.placement ?? null,
        capabilities: reg?.capabilities ?? liveWss?.capabilities ?? [],
        runtimes: reg?.runtimes ?? liveWss?.runtimes ?? [],
        activeTurnCount: activeLeases.length,
        activeLeases,
        createdAt: cred?.createdAt ?? null,
        lastUsedAt: cred?.lastUsedAt ?? null,
        revokedAt: cred?.revokedAt ?? null,
        revokeReason: cred?.revokeReason ?? null,
        connectedAt: reg?.connectedAt ?? liveWss?.connectedAt ?? null,
        lastHeartbeatAt,
      };
    });

    const dataDir = resolveGatewayDataDir(ctx);
    const persistedLan = readPersistedLanConfigState(dataDir, ctx.env);
    const isLoopback = isLoopbackAddress(ctx.config.host);
    const remoteNode = readRemoteNodeIdentitySummary(dataDir, ctx.env);
    const { appVersion, buildCommit: rawBuildCommit } = await resolveAppVersionAndCommit(ctx);
    const buildCommit =
      rawBuildCommit !== 'dev' && rawBuildCommit !== 'leaf-agent'
        ? rawBuildCommit
        : ctx.env?.LEAF_NODE_SHA?.trim() || ctx.env?.LEAF_RELEASE_SHA?.trim() || rawBuildCommit;

    sendJson(res, 200, {
      ok: true,
      appVersion,
      buildCommit,
      nodes,
      credentials: credRes.credentials.map(sanitizeCredential),
      summary: regRes.summary && {
        ...regRes.summary,
        onlineNodes: nodes.filter(n => n.status === 'online').length,
        drainingNodes: nodes.filter(n => n.status === 'draining').length,
      },
      network: {
        bindHost: ctx.config.host,
        publicOrigin: resolvePairingOrigin(req, ctx),
        port: resolveEffectivePort(req, ctx.config.port),
        isLoopback,
        requireAuth: ctx.config.requireAuth,
        lanAddresses: listPrivateLanIpv4Addresses(),
        persistedLanEnabled: persistedLan.enabled,
        hasPersistedPassphrase: persistedLan.hasPassphrase,
        restartRequired: isLoopback ? persistedLan.override === true : persistedLan.override === false,
      },
      ...(remoteNode ? { remoteNode } : {}),
      pairings: listRecentPairingReceipts(ctx.store, ctx.now ? ctx.now() : Date.now()),
    });
    return true;
  }

  // POST /api/nodes/:nodeId/revoke (authenticated Console/Admin session)
  const revokeMatch = pathname.match(/^\/api\/nodes\/([^/]+)\/revoke$/);
  if (revokeMatch) {
    if (!requireMethod(res, method, 'POST')) return true;
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    if (!ctx.bridge.revokeNodeCredential) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前网关未启用节点凭证吊销功能');
      return true;
    }
    const nodeId = safeDecodeURIComponent(revokeMatch[1]!).trim();
    if (!nodeId) {
      sendError(res, 400, 'BAD_REQUEST', '节点 ID 不能为空');
      return true;
    }
    const body = await readJsonBody(req, MAX_REVOKE_BODY_BYTES);
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    // The credential transaction also releases worktrees. Sync polling, a
    // guard check or a heartbeat can observe that release before the RPC
    // returns. Remember the active epochs, never historical cancellations.
    const connectedBefore = ctx.nodeBridge?.connectedNodeIds().includes(nodeId) === true;
    const activeBefore = ctx.nodeBridge?.listActiveTurnLeases(nodeId) ?? [];
    const result = await ctx.bridge.revokeNodeCredential(nodeId, reason);
    if (!result.ok) {
      sendError(res, 404, 'NOT_FOUND', `未找到节点「${nodeId}」的凭证`);
      return true;
    }
    const cancelled = new Set<string>();
    if (result.revoked && ctx.nodeBridge) {
      for (const { turnId, leaseEpoch } of activeBefore) {
        const lease = ctx.nodeBridge.getTurnLease(turnId);
        if (lease?.nodeId !== nodeId || lease.leaseEpoch !== leaseEpoch || lease.state !== 'cancelled') continue;
        if (lease.cancelReason === 'worktree_lease_fast_release' ||
            lease.cancelReason === 'worktree_lease_released' ||
            lease.cancelReason === 'worktree_lease_lease_not_active') {
          cancelled.add(turnId);
        }
      }
    }
    const turnControl = getTurnControl(ctx);
    if (turnControl) {
      for (const turn of turnControl.cancelNodeTurns(nodeId, 'credential_revoked')) {
        if (turn.cancelled) cancelled.add(turn.turnId);
      }
    } else if (ctx.nodeBridge) {
      for (const lease of ctx.nodeBridge.listActiveTurnLeases(nodeId)) {
        const turn = ctx.nodeBridge.cancelTurn(nodeId, lease.turnId, 'credential_revoked');
        if (turn.cancelled) cancelled.add(lease.turnId);
      }
    }
    // The revoke RPC may synchronously close the connection before this final
    // call. Preserve the operation result from the pre-revoke snapshot in that
    // race, while keeping false for nodes that were already offline.
    const disconnected = ctx.nodeBridge
      ? ctx.nodeBridge.disconnectNode(nodeId, 'credential_revoked') || connectedBefore
      : false;
    publishSettingsUpdated(ctx, ['nodes']);
    sendJson(res, 200, {
      ok: true,
      nodeId,
      revoked: result.revoked,
      alreadyRevoked: result.alreadyRevoked,
      cancelledTurns: cancelled.size,
      disconnected,
      credential: sanitizeCredential(result.credential),
    });
    return true;
  }

  // DELETE /api/nodes/:nodeId (authenticated Owner session; safely removes offline/revoked nodes)
  const deleteMatch = pathname.match(/^\/api\/nodes\/([^/]+)$/);
  if (deleteMatch) {
    if (!requireMethod(res, method, 'DELETE')) return true;
    if (!admitAuth(ctx, req, res, 'owner')) return true;
    assertOriginCsrfHeaders(req);
    if (!ctx.bridge.deleteNode) {
      sendError(res, 501, 'NOT_IMPLEMENTED', '当前网关未启用节点删除功能');
      return true;
    }
    const nodeId = safeDecodeURIComponent(deleteMatch[1]!).trim();
    if (!nodeId) {
      sendError(res, 400, 'BAD_REQUEST', '节点 ID 不能为空');
      return true;
    }
    if (ctx.nodeBridge?.getNode(nodeId)?.connected) {
      sendError(res, 409, 'NODE_ACTIVE', '节点当前仍在线，请先断开或吊销凭证后再移除');
      return true;
    }
    const result = await ctx.bridge.deleteNode(nodeId);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        sendError(res, 404, 'NOT_FOUND', `未找到节点「${nodeId}」`);
        return true;
      }
      if (result.reason === 'credential_active') {
        sendError(res, 409, 'CREDENTIAL_ACTIVE', '请先吊销该节点的有效凭证，再执行移除操作');
        return true;
      }
      if (result.reason === 'active_leases') {
        sendError(res, 409, 'ACTIVE_LEASES', '该节点仍有正在执行的工作区任务，无法立即移除');
        return true;
      }
      sendError(res, 409, 'NODE_ACTIVE', '节点当前仍在线，请先断开或吊销凭证后再移除');
      return true;
    }
    publishSettingsUpdated(ctx, ['nodes']);
    sendJson(res, 200, {
      ok: true,
      nodeId: result.nodeId,
      deletedNode: result.deletedNode,
      deletedCredential: result.deletedCredential,
    });
    return true;
  }

  return false;
}
