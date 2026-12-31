// Remote turn policy driver authorization, runtime slot matching, node placement
// scoring, and in-flight remaining concurrency accounting.

import {
  CONTROL_CHAR_RE,
  MAX_CAPABILITY_LEN,
  findSecretViolation,
} from '../../../platform/src/index.ts';
import { isValidSha256Hex } from '../git-sync.ts';
import { parsePlatformTag, platformTag } from '../platform-tags.ts';
import type { TurnSandboxMode } from '../protocol.ts';
import {
  DEFAULT_RUNTIME_DRIVER_PRIORITY,
  parseRemoteModel,
  remoteRuntimeId,
} from '../setup/drivers.ts';
import type { RegisteredNodeState } from '../wss-server.ts';
import {
  CLI_FAMILY_ALIASES,
  isRuntimeHealthy,
  type DispatchedActorRecord,
  type NodePlacement,
  type NodeRuntimeCooldown,
  type ResolvedActorRoutingPlan,
  type RunnableActorCandidate,
  type RuntimeChoice,
} from './contracts.ts';

type PlacementRejection = (reason: string) => void;

function matchingRemotePolicyDrivers(
  node: RegisteredNodeState,
  agent: string,
  routing: ResolvedActorRoutingPlan,
  mode: TurnSandboxMode,
): string[] {
  if (!node.features?.includes('remote-turn-policy')) return [];
  if (agent === 'http-api') agent = 'api';
  return node.features.flatMap((feature) => {
    const [kind, id, sandbox] = feature.split(':');
    if (kind !== 'sandbox' || sandbox !== mode || !id) return [];
    const matches = agent === 'default' ? !routing.explicit || routing.familySet.has(id)
      : agent === id || CLI_FAMILY_ALIASES[agent]?.includes(id);
    return matches ? [id] : [];
  });
}

function hasAuthorizedRemotePolicyCapabilities(
  node: RegisteredNodeState,
  agent: string,
  routing: ResolvedActorRoutingPlan,
  candidate: RunnableActorCandidate,
  required: readonly string[],
): boolean {
  if (required.length === 0) return true;
  const grants = node.capabilityManifest?.turnCapabilities as Record<string, unknown> | undefined;
  return matchingRemotePolicyDrivers(node, agent, routing, candidate.sandboxMode ?? 'full_access').some((id) => {
    const allowed = grants?.[id];
    return Array.isArray(allowed) && required.every((cap) => allowed.includes(cap.trim()));
  });
}

function hasAuthorizedRemotePolicyCapabilityForNode(
  node: RegisteredNodeState,
  capability: string,
  routing: ResolvedActorRoutingPlan,
  candidate: RunnableActorCandidate,
): boolean {
  if (parsePlatformTag(capability)) return false;
  return node.runtimes.some((runtime) => {
    const agent = runtime.agentType.trim().toLowerCase();
    return hasAuthorizedRemotePolicyCapabilities(node, agent, routing, candidate, [capability]);
  });
}

function remotePolicyRejection(
  node: RegisteredNodeState, agent: string, routing: ResolvedActorRoutingPlan, candidate: RunnableActorCandidate,
): string | undefined {
  if (!node.features?.includes('remote-turn-policy')) return;
  const mode = candidate.sandboxMode ?? 'full_access';
  const drivers = matchingRemotePolicyDrivers(node, agent, routing, mode);
  if (!drivers.length) return `unsupported_sandbox: ${node.nodeId}/${agent} has no discovered driver enforcing ${mode}`;
  const required = candidate.requiredCapabilities?.filter((cap) => !parsePlatformTag(cap)) ?? [];
  if (!required.length) return;
  if (!hasAuthorizedRemotePolicyCapabilities(node, agent, routing, candidate, required)) {
    return `capability_denied: ${node.nodeId}/${agent} lacks an authorized driver for the requested tools`;
  }
}

export function findMatchingRuntime(
  node: RegisteredNodeState, candidate: RunnableActorCandidate, routing: ResolvedActorRoutingPlan,
  remaining: ReadonlyMap<string, number>, nackCooldowns: ReadonlyMap<string, NodeRuntimeCooldown>, now: number,
  reject?: PlacementRejection,
): RuntimeChoice | null {
  const trimmedModel = routing.effectiveModel || candidate.model?.trim() || '';
  const pin = node.transportMode === 'remote-cas' ? parseRemoteModel(trimmedModel).driverId : undefined;
  if (pin) {
    routing = { ...routing, explicit: true, familySet: new Set([pin]) };
  }
  let best: RuntimeChoice | null = null;
  for (const rt of node.runtimes) {
    if (!isRuntimeHealthy(rt)) continue;
    const key = `${node.nodeId}\0${rt.agentType}`;
    const rem = remaining.get(key) ?? 0;
    if (rem <= 0) continue;
    const cd = nackCooldowns.get(key);
    if (cd && now < cd.cooldownUntil && node.lastSeenAt <= cd.nackedAtNodeLastSeenAt) continue;

    const rtAgent = rt.agentType.trim().toLowerCase();
    // An exact model listing cannot override the requested driver. Legacy desktop
    // slots use the built-in registry and check installation when executing.
    if (pin && (rtAgent === 'default'
      ? pin === 'cursor' || !DEFAULT_RUNTIME_DRIVER_PRIORITY.includes(pin)
      : remoteRuntimeId(rtAgent) !== pin)) {
      reject?.(`unsupported_remote_runtime:${pin}`);
      continue;
    }
    let rank = -1;
    if (trimmedModel && Array.isArray(rt.models) && rt.models.includes(trimmedModel)) rank = 0;
    else if (pin) rank = rtAgent === 'default' ? 2 : 1;
    else if (routing.explicit) rank = routing.familySet.has(rtAgent) ? 1 : rtAgent === 'default' ? 2 : -1;
    else rank = rtAgent === 'default' ? 1 : routing.familySet.has(rtAgent) ? 2 : -1;
    if (rank < 0) continue;
    const denial = remotePolicyRejection(node, rtAgent, routing, candidate);
    if (denial) { reject?.(denial); continue; }

    const hp = rt.health === 'healthy' ? 0 : 1;
    const bhp = best ? (best.runtime.health === 'healthy' ? 0 : 1) : 2;
    if (!best || rank < best.matchRank || (rank === best.matchRank && (hp < bhp || (hp === bhp && rem > best.remaining)))) {
      best = { runtime: rt, remaining: rem, matchRank: rank };
    }
  }
  return best;
}

export function resolveExpectedRemoteRuntimeId(
  agentType: string,
  routing: ResolvedActorRoutingPlan,
  candidate: RunnableActorCandidate,
): string | undefined {
  const trimmedModel = routing.effectiveModel || candidate.model?.trim() || '';
  const pinned = parseRemoteModel(trimmedModel).driverId;
  if (pinned) return remoteRuntimeId(pinned);
  const rtAgent = agentType.trim().toLowerCase();
  if (rtAgent && rtAgent !== 'default') return remoteRuntimeId(rtAgent);
  return undefined;
}

export type ResolvedTargetNodeResult =
  | { readonly kind: 'matched'; readonly node: RegisteredNodeState; readonly matchedBy: 'nodeId' | 'label' }
  | { readonly kind: 'ambiguous'; readonly nodeIds: string[] }
  | { readonly kind: 'none' };

/**
 * Resolves a `--node <target>` selector against registered nodes:
 * matches exact `nodeId` first, then falls back to an unambiguous paired node `label`.
 */
export function resolveTargetNode(
  nodes: readonly RegisteredNodeState[],
  target: string,
): ResolvedTargetNodeResult {
  const trimmed = target.trim();
  if (!trimmed) return { kind: 'none' };
  const byId = nodes.find((n) => n.nodeId === trimmed);
  if (byId) return { kind: 'matched', node: byId, matchedBy: 'nodeId' };
  const byLabel = nodes.filter((n) => typeof n.label === 'string' && n.label.trim() === trimmed);
  if (byLabel.length === 1) return { kind: 'matched', node: byLabel[0]!, matchedBy: 'label' };
  if (byLabel.length > 1) {
    return {
      kind: 'ambiguous',
      nodeIds: byLabel.map((n) => n.nodeId).sort((a, b) => a.localeCompare(b)),
    };
  }
  return { kind: 'none' };
}

export function selectNodePlacement(
  candidate: RunnableActorCandidate, routing: ResolvedActorRoutingPlan, eligibleNodes: readonly RegisteredNodeState[],
  remaining: ReadonlyMap<string, number>, stickyNodeByActor: ReadonlyMap<string, string>,
  nackCooldowns: ReadonlyMap<string, NodeRuntimeCooldown>, now: number,
  reject?: PlacementRejection,
): NodePlacement | null {
  const hasValidBlobRefs =
    Array.isArray(candidate.blobRefs) &&
    candidate.blobRefs.some((r) => isValidSha256Hex(r));
  const hasValidManifest = isValidSha256Hex(candidate.inputManifestSha256);
  const isRemoteCasTurn = hasValidBlobRefs || hasValidManifest;
  const preferredNodeId = candidate.preferredNodeId?.trim() || undefined;
  const isStrictNodePin = Boolean(
    preferredNodeId && (candidate.strictNodePin === true || candidate.preferRemoteCas !== true),
  );
  const resolvedStrictPin = isStrictNodePin && preferredNodeId
    ? resolveTargetNode(eligibleNodes, preferredNodeId)
    : null;
  if (resolvedStrictPin?.kind === 'ambiguous') {
    reject?.(`ambiguous_node_label: ${preferredNodeId} matches multiple nodes (${resolvedStrictPin.nodeIds.join(', ')})`);
    return null;
  }
  const pinnedTargetNodeId = resolvedStrictPin?.kind === 'matched' ? resolvedStrictPin.node.nodeId : undefined;
  const isRemoteSessionContinuation = candidate.preferRemoteCas === true || Boolean(preferredNodeId);
  const reqCaps = (candidate.requiredCapabilities ?? [])
    .map((c) => c.trim())
    .filter((c) => c.length > 0 && c.length <= MAX_CAPABILITY_LEN && !CONTROL_CHAR_RE.test(c) && !findSecretViolation(c));
  const allowRemoteCas = isRemoteCasTurn || reqCaps.length > 0 || isRemoteSessionContinuation;
  let emittedRejection = false;
  const reportReject: PlacementRejection = (reason: string) => {
    emittedRejection = true;
    reject?.(reason);
  };
  let matchedPinnedNode = false;
  const options: NodePlacement[] = [];
  for (const node of eligibleNodes) {
    if (isStrictNodePin) {
      if (!pinnedTargetNodeId || node.nodeId !== pinnedTargetNodeId) continue;
      matchedPinnedNode = true;
    } else if (candidate.preferRemoteCas === true && node.transportMode !== 'remote-cas') {
      continue;
    }
    if (!allowRemoteCas && node.transportMode === 'remote-cas') continue;
    if (reqCaps.length > 0) {
      const nodeCaps = new Set(node.capabilities ?? []);
      const missing = reqCaps.find((cap) => {
        const tag = parsePlatformTag(cap);
        if (tag) return tag !== platformTag(node.os, node.arch);
        if (nodeCaps.has(cap)) return false;
        // remote-turn-policy grants are driver-scoped and intentionally need not be
        // duplicated in the node-wide capability list. The runtime pass below still
        // enforces the same-driver grant before a placement can be returned.
        return !hasAuthorizedRemotePolicyCapabilityForNode(node, cap, routing, candidate);
      });
      if (missing) {
        reportReject(`${parsePlatformTag(missing) ? 'platform_mismatch' : 'capability_missing'}: ${node.nodeId} lacks ${missing}`);
        continue;
      }
    }
    const choice = findMatchingRuntime(node, candidate, routing, remaining, nackCooldowns, now, reportReject);
    if (choice) options.push({ node, choice });
  }
  if (options.length === 0) {
    if (isStrictNodePin) {
      if (!matchedPinnedNode) {
        reject?.(`pinned_node_offline: ${preferredNodeId}`);
      } else if (!emittedRejection) {
        reject?.(`pinned_node_unavailable: ${preferredNodeId}`);
      }
    } else if (candidate.preferRemoteCas === true && !emittedRejection) {
      reject?.('remote_cas_node_unavailable');
    }
    return null;
  }
  if (preferredNodeId) {
    const preferredTarget = resolveTargetNode(options.map((o) => o.node), preferredNodeId);
    if (preferredTarget.kind === 'ambiguous') {
      reject?.(`ambiguous_node_label: ${preferredNodeId} matches multiple nodes (${preferredTarget.nodeIds.join(', ')})`);
      if (isStrictNodePin) return null;
    } else if (preferredTarget.kind === 'matched') {
      const preferredHit = options.find((o) => o.node.nodeId === preferredTarget.node.nodeId);
      if (preferredHit) {
        return preferredHit;
      }
    }
    if (isStrictNodePin) {
      if (!emittedRejection) reject?.(`pinned_node_unavailable: ${preferredNodeId}`);
      return null;
    }
  }
  const stickyNodeId = stickyNodeByActor.get(candidate.actorId);
  if (stickyNodeId) {
    const stickyHit = options.find((o) => o.node.nodeId === stickyNodeId);
    const hasLocalFsAlternative =
      !isRemoteCasTurn && !isRemoteSessionContinuation && options.some((o) => o.node.transportMode !== 'remote-cas');
    const stickyAllowedByTransport =
      stickyHit !== undefined && (!hasLocalFsAlternative || stickyHit.node.transportMode !== 'remote-cas');
    const hasHealthyAlternative =
      stickyAllowedByTransport &&
      stickyHit.choice.runtime.health !== 'healthy' &&
      options.some((o) => {
        if (o.choice.runtime.health !== 'healthy') return false;
        if (isRemoteSessionContinuation) return o.node.transportMode === stickyHit.node.transportMode;
        if (!isRemoteCasTurn && hasLocalFsAlternative) return o.node.transportMode !== 'remote-cas';
        return true;
      });
    if (stickyAllowedByTransport && !hasHealthyAlternative) {
      return stickyHit;
    }
  }
  options.sort((a, b) => {
    if (isRemoteSessionContinuation) {
      const aRemote = a.node.transportMode === 'remote-cas' ? 1 : 0;
      const bRemote = b.node.transportMode === 'remote-cas' ? 1 : 0;
      if (aRemote !== bRemote) return bRemote - aRemote;
    } else if (!isRemoteCasTurn) {
      const aRemote = a.node.transportMode === 'remote-cas' ? 1 : 0;
      const bRemote = b.node.transportMode === 'remote-cas' ? 1 : 0;
      if (aRemote !== bRemote) return aRemote - bRemote;
    }
    const ah = a.choice.runtime.health === 'healthy' ? 0 : 1;
    const bh = b.choice.runtime.health === 'healthy' ? 0 : 1;
    if (ah !== bh) return ah - bh;
    if (a.choice.matchRank !== b.choice.matchRank) return a.choice.matchRank - b.choice.matchRank;
    if (b.choice.remaining !== a.choice.remaining) return b.choice.remaining - a.choice.remaining;
    return a.node.nodeId.localeCompare(b.node.nodeId);
  });
  return options[0] ?? null;
}

export function buildRemainingConcurrencyMap(
  nodes: readonly RegisteredNodeState[],
  dispatched: Iterable<DispatchedActorRecord>,
  ackMarginMs: number,
  unackedMarginMs: number,
): Map<string, number> {
  const remaining = new Map<string, number>();
  const nodeById = new Map<string, RegisteredNodeState>();
  for (const node of nodes) {
    nodeById.set(node.nodeId, node);
    for (const rt of node.runtimes) remaining.set(`${node.nodeId}\0${rt.agentType}`, Math.max(0, Math.floor(rt.availableConcurrency)));
  }
  for (const rec of dispatched) {
    const node = nodeById.get(rec.nodeId);
    if (!node) continue;
    const reflected = node.lastSeenAt > rec.nodeLastSeenAt && (
      rec.ackedAt !== null ? node.lastSeenAt >= rec.ackedAt + ackMarginMs : node.lastSeenAt >= rec.dispatchedAt + unackedMarginMs
    );
    if (reflected) continue;
    const key = `${rec.nodeId}\0${rec.agentType}`;
    const cur = remaining.get(key);
    if (cur !== undefined && cur > 0) remaining.set(key, cur - 1);
  }
  return remaining;
}
