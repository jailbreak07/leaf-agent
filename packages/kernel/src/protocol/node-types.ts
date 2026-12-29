// UDS RPC types for control-plane NodeRegistry (`node.*` and `worktree_lease.*` operations).

export type NodeRuntimeHealth = 'healthy' | 'degraded' | 'unavailable';
export type NodeStatus = 'online' | 'draining' | 'offline';
export type NodePlacement = 'server' | 'desktop';
export type NodeTransportMode = 'local-fs' | 'remote-cas';
export type WorktreeLeaseStatus = 'active' | 'waiting_node' | 'released' | 'expired';

export interface NodeRuntimeCapability {
  agentType: string;
  maxConcurrency: number;
  availableConcurrency: number;
  health: NodeRuntimeHealth;
  models?: readonly string[];
  sandboxModes?: readonly string[];
  driverVersion?: string;
}

export interface NodeRecord {
  nodeId: string;
  os: string;
  arch: string;
  status: NodeStatus;
  runtimes: NodeRuntimeCapability[];
  placement: NodePlacement;
  capabilities: string[];
  transportMode: NodeTransportMode;
  ownerConnId: string | null;
  capabilityManifest: Record<string, unknown> | null;
  manifestRev: number;
  drainReason: string | null;
  appVersion: string | null;
  nodeSha: string | null;
  connectedAt: number | null;
  lastHeartbeatAt: number;
  updatedAt: number;
}

export interface WorktreeLeaseRecord {
  leaseId: string;
  nodeId: string;
  actorId: string;
  turnId: string | null;
  worktreePath: string;
  branch: string | null;
  leaseEpoch: number;
  status: WorktreeLeaseStatus;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
  releasedAt: number | null;
}

export interface NodeRegistrySummary {
  totalNodes: number;
  onlineNodes: number;
  drainingNodes: number;
  activeWorktreeLeases: number;
  waitingNodeLeases: number;
}

export interface NodeRegisterRequest {
  id: string; op: 'node.register'; nodeId: string; os: string; arch: string;
  runtimes: NodeRuntimeCapability[]; status?: NodeStatus;
  placement?: NodePlacement;
  capabilities?: readonly string[];
  transportMode?: NodeTransportMode;
  ownerConnId?: string | null;
  capabilityManifest?: Record<string, unknown> | null;
  manifestRev?: number;
  drainReason?: string | null;
  appVersion?: string | null;
  nodeSha?: string | null;
}
export interface NodeRegisterResponse { ok: true; node: NodeRecord }

export interface NodeHeartbeatRequest {
  id: string; op: 'node.heartbeat'; nodeId: string;
  runtimes?: NodeRuntimeCapability[]; status?: NodeStatus;
  capabilities?: readonly string[];
  capabilityManifest?: Record<string, unknown> | null;
  manifestRev?: number;
  ownerConnId?: string | null;
  drainReason?: string | null;
}
export type NodeHeartbeatResponse =
  | { ok: true; node: NodeRecord }
  | { ok: false; reason: 'node_not_found' | 'stale_owner_conn' | 'node_offline' };

export interface NodeDisconnectRequest {
  id: string; op: 'node.disconnect'; nodeId: string;
  markLeasesWaiting?: boolean;
  ownerConnId?: string | null;
  fastRelease?: boolean;
  closeReason?: string;
}
export type NodeDisconnectResponse =
  | { ok: true; node: NodeRecord | null; waitingLeaseIds: string[]; releasedLeaseIds: string[] }
  | { ok: false; reason: 'stale_owner_conn' };

export interface NodeDeleteRequest {
  id: string;
  op: 'node.delete';
  nodeId: string;
}
export type NodeDeleteFailureReason =
  | 'not_found'
  | 'node_active'
  | 'credential_active'
  | 'active_leases';
export type NodeDeleteResponse =
  | { ok: true; nodeId: string; deletedNode: boolean; deletedCredential: boolean }
  | { ok: false; reason: NodeDeleteFailureReason };

export interface NodeListRequest { id: string; op: 'node.list'; status?: NodeStatus }
export interface NodeListResponse { nodes: NodeRecord[]; summary: NodeRegistrySummary }

export interface WorktreeLeaseAcquireRequest {
  id: string; op: 'worktree_lease.acquire'; leaseId?: string; nodeId: string; actorId: string;
  turnId?: string | null; worktreePath: string; branch?: string | null; ttlMs?: number; remote?: boolean;
}
export type WorktreeLeaseAcquireResponse =
  | { ok: true; lease: WorktreeLeaseRecord; reacquired: boolean }
  | { ok: false; reason: 'writeback_busy' }
  | { ok: false; reason: 'worktree_locked'; holderLeaseId: string; holderNodeId: string }
  | { ok: false; reason: 'lease_conflict'; leaseId: string }
  | { ok: false; reason: 'node_not_found' | 'node_not_online'; nodeId: string; nodeStatus?: NodeStatus };

export interface WorktreeLeaseHeartbeatRequest {
  id: string; op: 'worktree_lease.heartbeat'; leaseId: string; leaseEpoch?: number; ttlMs?: number;
}
export type WorktreeLeaseHeartbeatResponse =
  | { ok: true; lease: WorktreeLeaseRecord }
  | { ok: false; reason: 'lease_not_found' | 'lease_not_active' | 'stale_epoch' };

export interface WorktreeLeaseReleaseRequest {
  id: string; op: 'worktree_lease.release'; leaseId: string; leaseEpoch?: number;
}
export type WorktreeLeaseReleaseResponse =
  | { ok: true; released: boolean; lease: WorktreeLeaseRecord | null }
  | { ok: false; reason: 'stale_epoch'; lease: WorktreeLeaseRecord };

export interface WorktreeLeaseMarkWaitingNodeRequest {
  id: string; op: 'worktree_lease.mark_waiting_node'; nodeId?: string; leaseId?: string;
}
export interface WorktreeLeaseMarkWaitingNodeResponse {
  ok: true; updatedLeaseIds: string[]; leases: WorktreeLeaseRecord[];
}

export interface ActiveWorktreeLeaseToken {
  turnId: string;
  leaseEpoch: number;
  state?: 'running' | 'completing';
}

export interface WorktreeLeaseReconcileDirective {
  turnId: string;
  action: 'continue' | 'cancel_stale';
  reason?:
    | 'stale_epoch'
    | 'unknown_turn'
    | 'lease_expired'
    | 'already_completed'
    | 'already_cancelled'
    | 'already_terminal';
  expectedLeaseEpoch?: number;
  reportedLeaseEpoch?: number;
}

export interface WorktreeLeaseReconcileNodeRequest {
  id: string;
  op: 'worktree_lease.reconcile_node';
  nodeId: string;
  activeLeases?: readonly ActiveWorktreeLeaseToken[];
  activeTurnIds?: readonly string[];
}
export interface WorktreeLeaseReconcileNodeResponse {
  ok: true;
  continuedTurnIds: string[];
  missingTurnIds: string[];
  cancelTurnIds: string[];
  directives: WorktreeLeaseReconcileDirective[];
}

export interface WorktreeLeaseListRequest {
  id: string; op: 'worktree_lease.list';
  nodeId?: string; actorId?: string; status?: WorktreeLeaseStatus; activeOnly?: boolean;
}
export interface WorktreeLeaseListResponse { leases: WorktreeLeaseRecord[] }

export type NodeCredentialStatus = 'active' | 'revoked';

export interface NodeCredentialRecord {
  nodeId: string;
  credentialId: string;
  keyAlg: 'ed25519';
  publicKeyPem: string;
  status: NodeCredentialStatus;
  deviceLabel: string | null;
  os: string | null;
  arch: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  revokeReason: string | null;
}

export interface NodePairCreateRequest {
  id: string;
  op: 'node_pair.create';
  deviceLabel?: string | null;
  createdBy?: string | null;
  ttlMs?: number;
}
export interface NodePairCreateResponse {
  ok: true;
  pairId: string;
  code: string;
  deviceLabel: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface NodePairExchangeRequest {
  id: string;
  op: 'node_pair.exchange';
  code: string;
  publicKeyPem: string;
  nodeId?: string;
  os?: string;
  arch?: string;
  deviceLabel?: string | null;
}
export type NodePairExchangeErrorReason =
  | 'invalid_code'
  | 'code_expired'
  | 'code_already_used'
  | 'code_revoked'
  | 'invalid_public_key'
  | 'invalid_node_id'
  | 'node_id_conflict';
export type NodePairExchangeResponse =
  | { ok: true; credential: NodeCredentialRecord }
  | { ok: false; reason: NodePairExchangeErrorReason };

export interface NodeCredentialGetRequest {
  id: string;
  op: 'node_credential.get';
  nodeId: string;
}
export interface NodeCredentialGetResponse {
  ok: true;
  credential: NodeCredentialRecord | null;
}

export interface NodeCredentialListRequest {
  id: string;
  op: 'node_credential.list';
  status?: NodeCredentialStatus;
}
export interface NodeCredentialListResponse {
  ok: true;
  credentials: NodeCredentialRecord[];
}

export interface NodeCredentialRevokeRequest {
  id: string;
  op: 'node_credential.revoke';
  nodeId: string;
  reason?: string | null;
}
export type NodeCredentialRevokeResponse =
  | { ok: true; revoked: boolean; alreadyRevoked: boolean; credential: NodeCredentialRecord }
  | { ok: false; reason: 'not_found' };

export interface NodeCredentialTouchRequest {
  id: string;
  op: 'node_credential.touch';
  nodeId: string;
}
export interface NodeCredentialTouchResponse {
  ok: true;
  updated: boolean;
  lastUsedAt: number | null;
}

export type NodeControlRequest =
  | NodeRegisterRequest
  | NodeHeartbeatRequest
  | NodeDisconnectRequest
  | NodeDeleteRequest
  | NodeListRequest
  | WorktreeLeaseAcquireRequest
  | WorktreeLeaseHeartbeatRequest
  | WorktreeLeaseReleaseRequest
  | WorktreeLeaseMarkWaitingNodeRequest
  | WorktreeLeaseReconcileNodeRequest
  | WorktreeLeaseListRequest
  | NodePairCreateRequest
  | NodePairExchangeRequest
  | NodeCredentialGetRequest
  | NodeCredentialListRequest
  | NodeCredentialRevokeRequest
  | NodeCredentialTouchRequest;
