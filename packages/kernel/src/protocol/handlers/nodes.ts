// Kernel UDS RPC handler for NodeRegistry (`node.*` and `worktree_lease.*` operations).

import { assertNoForbiddenControlPlaneFields } from '../../scheduler/node-registry.ts';
import type { GroupCommitTx } from '../../store/group-commit.ts';
import type { NodeControlRequest } from '../node-types.ts';
import { guardHostLeaseGrant, type KernelHandlerContext, type PrecomputedHostScope } from './handler-context.ts';
import {
  requirePlatformCaller,
  resolveCallerIdentity,
  type KernelCallerIdentity,
} from './subtree-authz.ts';

const KNOWN_NODE_CONTROL_OPS = new Set<string>([
  'node.register',
  'node.heartbeat',
  'node.disconnect',
  'node.delete',
  'node.list',
  'worktree_lease.acquire',
  'worktree_lease.heartbeat',
  'worktree_lease.release',
  'worktree_lease.mark_waiting_node',
  'worktree_lease.reconcile_node',
  'worktree_lease.list',
  'node_pair.create',
  'node_pair.exchange',
  'node_credential.get',
  'node_credential.list',
  'node_credential.revoke',
  'node_credential.touch',
]);

const MUTATING_NODE_CONTROL_OPS = new Set<string>([
  'node.register',
  'node.heartbeat',
  'node.disconnect',
  'node.delete',
  'worktree_lease.acquire',
  'worktree_lease.heartbeat',
  'worktree_lease.release',
  'worktree_lease.mark_waiting_node',
  'worktree_lease.reconcile_node',
  'node_pair.create',
  'node_pair.exchange',
  'node_credential.revoke',
  'node_credential.touch',
]);

export function isNodeControlRequest(op: string): boolean {
  return KNOWN_NODE_CONTROL_OPS.has(op);
}

export function isMutatingNodeControlRequest(op: string): boolean {
  return MUTATING_NODE_CONTROL_OPS.has(op);
}

export function execNodeControlRequest(
  ctx: KernelHandlerContext,
  req: NodeControlRequest,
  now: number = Date.now(),
  tx?: GroupCommitTx,
  caller?: KernelCallerIdentity,
  precomputedHostScope?: PrecomputedHostScope,
): unknown {
  const opName = (req as { op?: string }).op;
  if (!opName || !KNOWN_NODE_CONTROL_OPS.has(opName)) {
    throw new Error(`Unknown op: ${opName ?? 'unknown'}`);
  }
  if (opName === 'node.list') {
    resolveCallerIdentity(ctx.db.raw, caller);
  } else {
    requirePlatformCaller(ctx.db.raw, caller, opName);
  }
  assertNoForbiddenControlPlaneFields(req, opName);
  const registry = ctx.nodeRegistry;
  switch (req.op) {
    case 'node.register':
      return registry.registerNode(
        {
          nodeId: req.nodeId,
          os: req.os,
          arch: req.arch,
          runtimes: req.runtimes,
          status: req.status,
          placement: req.placement,
          capabilities: req.capabilities,
          transportMode: req.transportMode,
          ownerConnId: req.ownerConnId,
          capabilityManifest: req.capabilityManifest,
          manifestRev: req.manifestRev,
          drainReason: req.drainReason,
          appVersion: req.appVersion,
          nodeSha: req.nodeSha,
        },
        now,
        tx,
      );

    case 'node.heartbeat':
      return registry.heartbeatNode(
        {
          nodeId: req.nodeId,
          runtimes: req.runtimes,
          status: req.status,
          capabilities: req.capabilities,
          capabilityManifest: req.capabilityManifest,
          manifestRev: req.manifestRev,
          ownerConnId: req.ownerConnId,
          drainReason: req.drainReason,
        },
        now,
        tx,
      );

    case 'node.disconnect':
      return registry.disconnectNode(
        req.nodeId,
        {
          markLeasesWaiting: req.markLeasesWaiting,
          ownerConnId: req.ownerConnId,
          fastRelease: req.fastRelease,
          closeReason: req.closeReason,
        },
        now,
        tx,
      );

    case 'node.delete':
      return ctx.db.inTransaction(() => {
        const nodeId = typeof req.nodeId === 'string' ? req.nodeId.trim() : '';
        const cred = ctx.nodeCredentials.getCredential(nodeId).credential;
        if (cred && cred.status !== 'revoked') {
          return { ok: false, reason: 'credential_active' } as const;
        }
        const existingNode = registry.getNode(nodeId);
        if (!existingNode && !cred) {
          return { ok: false, reason: 'not_found' } as const;
        }
        const nodeDel = registry.deleteOfflineNode(nodeId, now, tx);
        if (!nodeDel.ok) return nodeDel;
        const credDel = ctx.nodeCredentials.deleteRevokedCredential(nodeId);
        if (!credDel.ok) return credDel;
        return {
          ok: true,
          nodeId,
          deletedNode: nodeDel.deleted,
          deletedCredential: credDel.deleted,
        } as const;
      });

    case 'node.list':
      return registry.listNodes({ status: req.status });

    case 'worktree_lease.acquire':
      if (tx && !guardHostLeaseGrant(ctx, req.actorId, tx, req.worktreePath, undefined, precomputedHostScope)) {
        return { ok: false, reason: 'writeback_busy' };
      }
      return registry.acquireWorktreeLease(
        {
          leaseId: req.leaseId,
          nodeId: req.nodeId,
          actorId: req.actorId,
          turnId: req.turnId,
          worktreePath: req.worktreePath,
          branch: req.branch,
          ttlMs: req.ttlMs,
          remote: req.remote,
        },
        now,
        tx,
      );

    case 'worktree_lease.heartbeat':
      return registry.heartbeatWorktreeLease(
        {
          leaseId: req.leaseId,
          leaseEpoch: req.leaseEpoch,
          ttlMs: req.ttlMs,
        },
        now,
        tx,
      );

    case 'worktree_lease.release':
      return registry.releaseWorktreeLease(
        {
          leaseId: req.leaseId,
          leaseEpoch: req.leaseEpoch,
        },
        now,
        tx,
      );

    case 'worktree_lease.mark_waiting_node':
      return registry.markWorktreeLeasesWaitingNode(
        {
          nodeId: req.nodeId,
          leaseId: req.leaseId,
        },
        now,
        tx,
      );

    case 'worktree_lease.reconcile_node':
      return registry.reconcileNodeWorktreeLeases(
        req.nodeId,
        {
          activeLeases: req.activeLeases,
          activeTurnIds: req.activeTurnIds,
        },
        now,
        tx,
      );

    case 'worktree_lease.list':
      return registry.listWorktreeLeases({
        nodeId: req.nodeId,
        actorId: req.actorId,
        status: req.status,
        activeOnly: req.activeOnly,
      });

    case 'node_pair.create':
      return ctx.nodeCredentials.createPairingToken(
        {
          deviceLabel: req.deviceLabel,
          createdBy: req.createdBy,
          ttlMs: req.ttlMs,
        },
        now,
      );

    case 'node_pair.exchange':
      return ctx.nodeCredentials.exchangePairingToken(
        {
          code: req.code,
          publicKeyPem: req.publicKeyPem,
          nodeId: req.nodeId,
          os: req.os,
          arch: req.arch,
          deviceLabel: req.deviceLabel,
        },
        now,
      );

    case 'node_credential.get':
      return ctx.nodeCredentials.getCredential(req.nodeId);

    case 'node_credential.list':
      return ctx.nodeCredentials.listCredentials({ status: req.status });

    case 'node_credential.revoke':
      return ctx.db.inTransaction(() => {
        const revokeRes = ctx.nodeCredentials.revokeCredential(req.nodeId, req.reason, now);
        if (!revokeRes.ok) return revokeRes;
        const targetNodeId = revokeRes.credential.nodeId;
        const existingNode = registry.getNode(targetNodeId);
        const hasLiveLeases =
          registry.listWorktreeLeases({ nodeId: targetNodeId, activeOnly: true }).leases.length > 0;
        if ((existingNode && existingNode.status !== 'offline') || hasLiveLeases) {
          registry.disconnectNode(
            targetNodeId,
            { fastRelease: true, closeReason: 'credential_revoked' },
            now,
          );
        }
        return revokeRes;
      });

    case 'node_credential.touch':
      return ctx.nodeCredentials.touchCredential(req.nodeId, now);

    default:
      throw new Error(`Unknown op: ${(req as { op?: string }).op ?? 'unknown'}`);
  }
}
