import type { NodeHeartbeatFrame, RuntimeCapability } from '../protocol.ts';
import type { RegisteredNodeState } from '../wss-server.ts';

const cloneRuntime = (r: RuntimeCapability): RuntimeCapability => ({
  ...r,
  ...(r.models !== undefined ? { models: [...r.models] } : {}),
  ...(r.sandboxModes !== undefined ? { sandboxModes: [...r.sandboxModes] } : {}),
});
const cloneNode = (n: RegisteredNodeState): RegisteredNodeState => ({
  ...n,
  runtimes: n.runtimes.map(cloneRuntime),
  ...(n.capabilities !== undefined ? { capabilities: [...n.capabilities] } : {}),
  ...(n.capabilityManifest !== undefined ? { capabilityManifest: structuredClone(n.capabilityManifest) } : {}),
  ...(n.features !== undefined ? { features: [...n.features] } : {}),
});

export function buildCandidateHeartbeatNode(
  node: RegisteredNodeState,
  frame: NodeHeartbeatFrame,
  effectiveCaps: string[] | undefined,
  now: number,
): RegisteredNodeState {
  return {
    ...cloneNode(node),
    runtimes: frame.runtimes.map(cloneRuntime),
    ...(frame.features !== undefined ? { features: [...frame.features] } : {}),
    ...(frame.status !== undefined ? { status: frame.status } : {}),
    ...(effectiveCaps !== undefined ? { capabilities: [...effectiveCaps] } : {}),
    ...(frame.manifestRev !== undefined ? { manifestRev: frame.manifestRev } : {}),
    ...(frame.capabilityManifest !== undefined ? { capabilityManifest: structuredClone(frame.capabilityManifest) } : {}),
    lastSeenAt: now,
  };
}

export function applyHeartbeatToLiveNode(
  liveNode: RegisteredNodeState,
  frame: NodeHeartbeatFrame,
  effectiveCaps: string[] | undefined,
  now: number,
): void {
  liveNode.runtimes = frame.runtimes.map(cloneRuntime);
  if (frame.features !== undefined) liveNode.features = [...frame.features];
  if (frame.status !== undefined) liveNode.status = frame.status;
  if (effectiveCaps !== undefined) liveNode.capabilities = [...effectiveCaps];
  if (frame.manifestRev !== undefined) liveNode.manifestRev = frame.manifestRev;
  if (frame.capabilityManifest !== undefined) liveNode.capabilityManifest = structuredClone(frame.capabilityManifest);
  liveNode.lastSeenAt = now;
}

