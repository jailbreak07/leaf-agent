import type http from 'node:http';
import type { LeaseStateMachine, TurnLeaseRecord } from '../lease-state.ts';
import type {
  LeaseReconcileDirective,
  NodeHeartbeatFrame,
  NodeHelloFrame,
  NodePlacement,
  NodeStatus,
  NodeTransportMode,
  RuntimeCapability,
  TurnAckFrame,
  TurnAssignFrame,
  TurnCompleteFrame,
  TurnEffort,
  TurnProgressFrame,
  TurnSandboxMode,
  TurnTelemetry,
} from '../protocol.ts';
import type { AuthResult } from '../rfc6455.ts';
import type { PreAuthRequestResult } from '../token-auth.ts';

export interface RegisteredNodeState {
  nodeId: string; os: string; arch: string; runtimes: RuntimeCapability[];
  label?: string;
  status?: NodeStatus;
  ownerConnId?: string;
  placement?: NodePlacement;
  capabilities?: string[];
  transportMode?: NodeTransportMode;
  manifestRev?: number;
  capabilityManifest?: Record<string, unknown>;
  keyId?: string;
  features?: string[];
  appVersion?: string;
  nodeSha?: string;
  connected: boolean; sessionId: string; connectedAt: number; lastSeenAt: number;
}

export interface ConnectionAuthScope {
  authScheme?: 'bearer' | 'leafsig';
  allowedNodeId?: string;
  allowedPlacement?: NodePlacement;
  allowedCapabilities?: readonly string[];
  keyId?: string;
  deviceLabel?: string;
}

export interface DispatchTurnRequest {
  turnId: string; nodeId: string; agentType: string; actionScope: string;
  leaseEpoch?: number;
  model?: string; sandboxMode?: TurnSandboxMode; requiredCapabilities?: readonly string[];
  actorId?: string; issueId?: string; sessionId?: string; worktreeLeaseId?: string; worktreePath?: string; branch?: string;
  workspaceTruncation?: TurnAssignFrame['workspaceTruncation'];
  blobRefs?: readonly string[]; inputManifestSha256?: string; timeoutMs?: number;
  effort?: TurnEffort; subagents?: boolean;
  traceparent?: string; telemetry?: TurnTelemetry;
}

const cloneRuntime = (r: RuntimeCapability): RuntimeCapability => ({
  ...r,
  ...(r.models !== undefined ? { models: [...r.models] } : {}),
  ...(r.sandboxModes !== undefined ? { sandboxModes: [...r.sandboxModes] } : {}),
});

export const cloneNode = (n: RegisteredNodeState): RegisteredNodeState => ({
  ...n,
  runtimes: n.runtimes.map(cloneRuntime),
  ...(n.capabilities !== undefined ? { capabilities: [...n.capabilities] } : {}),
  ...(n.capabilityManifest !== undefined ? { capabilityManifest: structuredClone(n.capabilityManifest) } : {}),
  ...(n.features !== undefined ? { features: [...n.features] } : {}),
});

export type DispatchTurnResult =
  | { ok: true; lease: TurnLeaseRecord }
  | { ok: false; reason: 'node_not_connected' | 'already_active' | 'already_completed' | 'invalid_input'; lease?: TurnLeaseRecord };

export const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_INBOUND_QUEUE_FRAMES = 128;
export const DEFAULT_MAX_INBOUND_QUEUE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_WS_CONNECTIONS = 128;
export const DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_MAX = 20;
export const DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_WINDOW_MS = 60_000;

export interface ControlPlaneWssServerOptions {
  host?: string; port?: number; path?: string;
  heartbeatIntervalMs?: number; helloTimeoutMs?: number; idleTimeoutMs?: number; idleCheckIntervalMs?: number;
  now?: () => number; features?: readonly string[]; appVersion?: string;
  graceDisconnectMs?: number; maxPayloadBytes?: number; maxFragments?: number;
  maxInboundQueueFrames?: number; maxInboundQueueBytes?: number;
  trustProxy?: boolean | 'loopback';
  maxConnections?: number;
  authFailRateLimitMax?: number;
  authFailRateLimitWindowMs?: number;
  nodeTokens?: Readonly<Record<string, string>>;
  authenticate?: (req: http.IncomingMessage, bodySha256Hex?: string) => AuthResult | Promise<AuthResult>;
  authenticateRequest?: (req: http.IncomingMessage, bodySha256Hex: string) => AuthResult | Promise<AuthResult>;
  preAuthenticateRequest?: (req: http.IncomingMessage) => PreAuthRequestResult | Promise<PreAuthRequestResult>;
  verifyNodeActive?: (nodeId: string, authScope: ConnectionAuthScope) => Promise<boolean> | boolean;
  leaseMachine?: LeaseStateMachine;
  onError?: (context: string, err: unknown) => void;
  onBeforeHelloAck?: (node: RegisteredNodeState, frame: NodeHelloFrame, ownerConnId: string) => Promise<LeaseReconcileDirective[] | void>;
  onHelloCommitted?: (node: RegisteredNodeState, frame: NodeHelloFrame, ownerConnId: string) => Promise<LeaseReconcileDirective[] | void>;
  onHelloAborted?: (info: { nodeId: string; ownerConnId: string; closeReason?: string }) => Promise<void> | void;
  onBeforeHeartbeatAck?: (node: RegisteredNodeState, frame: NodeHeartbeatFrame) => Promise<void>;
  onNodeRegistered?: (node: RegisteredNodeState, frame: NodeHelloFrame) => void;
  onNodeHeartbeat?: (node: RegisteredNodeState, frame: NodeHeartbeatFrame) => void;
  onNodeDisconnected?: (nodeId: string, closeReason: string, ownerConnId: string, affectedTurns: TurnLeaseRecord[]) => void;
  onMissingTurns?: (nodeId: string, missingTurnIds: string[]) => void;
  onTurnAck?: (frame: TurnAckFrame, nodeId: string) => void;
  onTurnProgress?: (frame: TurnProgressFrame, nodeId: string) => void;
  onTurnComplete?: (frame: TurnCompleteFrame, nodeId: string) => void;
}
