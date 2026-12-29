// Pure routing, capability matching, halted-engine checking, and hygienic TurnAssign
// construction helpers for GatewayNodeTurnDispatcher.

import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createStoreEmbedResolver, expandEmbeds, parseJsonObject, inboxDeliveryReadySql, nonCancelledInboxSqlPredicate, soonInboxReadySql } from '../../store/src/index.ts';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  actorEngineCandidates,
  normalizeEngineId,
  normalizeProviderCircuitKey,
  resolveActorProviderCircuitKey,
} from '../../kernel/src/index.ts';
import { validateActionScopeText } from './action-scope.ts';
import { isValidSha256Hex } from './git-sync.ts';
import type { BridgeTurnAssignInput } from './kernel-bridge.ts';
import type { LeaseStateMachine, TurnLeaseRecord } from './lease-state.ts';
import { parsePlatformTag, platformTag } from './platform-tags.ts';
import {
  assertProtocolHygiene,
  isValidTraceparent,
  type NodeTransportMode, type RuntimeCapability, type TurnEffort, type TurnSandboxMode,
} from './protocol.ts';
import type { DeliverablesBinding, HostUndo, RestoreLink, WorkspaceBinding } from './remote-cas-workspace.ts';
import { DEFAULT_RUNTIME_DRIVER_PRIORITY, parseRemoteModel, remoteRuntimeId } from './setup/drivers.ts';
import type { DispatchTurnResult, RegisteredNodeState } from './wss-server.ts';
export { isValidSha256Hex };
import {
  CONTROL_CHAR_RE, MAX_CAPABILITY_LEN, MAX_REQUIRED_CAPABILITIES, ROUTING_MESSAGE_KINDS,
  TRUSTED_ROUTING_INBOX_KINDS, TRUSTED_ROUTING_SENDER_IDS,
  appendValidCapabilities, findSecretViolation, inboxRequiredCapabilities, isTrustedOwnerSenderId,
  isTrustedRoutingInboxRow, normalizePolicyEffort, normalizePolicyRoleName, parseActorWorkspaceBindingJson, parseCliPrefixFromModel,
  resolveModelFromPolicyAndEnv, resolveNodeDispatchPolicy, resolveTurnExecutionPlan, validateDelegateModelSyntax,
  type ActorWorkspaceBinding, type LeafRuntimePolicy, type NodeDispatchCanaryActorKind, type NodeDispatchMode,
  type NodeDispatchPolicy, type PolicyRoleName, type ResolvedNodeDispatchPolicy, type TurnExecutionPlan,
} from '../../platform/src/index.ts';

const VALID_ACTOR_KINDS = new Set<string>(['root', 'worker', 'command']);
const VALID_SANDBOX_MODES = new Set<TurnSandboxMode>(['read_only', 'workspace_write', 'full_access']);
const SANDBOX_MODE_RANK: Readonly<Record<TurnSandboxMode, number>> = {
  read_only: 0,
  workspace_write: 1,
  full_access: 2,
};
const MAX_BLOB_REFS = 256;
const DEFAULT_FALLBACK_CANDIDATES: readonly string[] = ['default', 'agy', 'agy-cli'];
const GEMINI_ALIASES = ['gemini', 'gemini-cli', 'oar-gemini'];
const AGY_FAMILY_SET = new Set<string>(['agy', 'agy-cli', 'oar-agy']);
const CLI_FAMILY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  gemini: GEMINI_ALIASES, 'gemini-cli': GEMINI_ALIASES, 'oar-gemini': GEMINI_ALIASES,
  agy: ['agy', 'agy-cli', 'oar-agy'], 'agy-cli': ['agy-cli', 'agy', 'oar-agy'], 'oar-agy': ['oar-agy', 'agy', 'agy-cli'],
  codex: ['codex', 'codex-cli', 'codex-exec', 'oar-codex'], 'codex-cli': ['codex-cli', 'codex', 'codex-exec', 'oar-codex'],
  'codex-exec': ['codex-exec', 'codex', 'codex-cli', 'oar-codex'], 'oar-codex': ['oar-codex', 'codex', 'codex-cli', 'codex-exec'],
  claude: ['claude', 'claude-code', 'claude-cli', 'oar-claude'], 'claude-code': ['claude-code', 'claude', 'claude-cli', 'oar-claude'],
  'claude-cli': ['claude-cli', 'claude', 'claude-code', 'oar-claude'], 'oar-claude': ['oar-claude', 'claude', 'claude-code', 'claude-cli'],
  opencode: ['opencode', 'opencode-acp', 'oar-opencode'], 'opencode-acp': ['opencode-acp', 'opencode', 'oar-opencode'],
  'oar-opencode': ['oar-opencode', 'opencode', 'opencode-acp'],
  devin: ['devin', 'devin-cli', 'devin-acp', 'oar-devin'], 'devin-cli': ['devin-cli', 'devin', 'devin-acp', 'oar-devin'],
  'devin-acp': ['devin-acp', 'devin', 'devin-cli', 'oar-devin'], 'oar-devin': ['oar-devin', 'devin', 'devin-cli', 'devin-acp'],
  kimi: ['kimi', 'kimi-cli', 'kimi-acp', 'oar-kimi'], 'kimi-cli': ['kimi-cli', 'kimi', 'kimi-acp', 'oar-kimi'],
  'kimi-acp': ['kimi-acp', 'kimi', 'kimi-cli', 'oar-kimi'], 'oar-kimi': ['oar-kimi', 'kimi', 'kimi-cli', 'kimi-acp'],
  pi: ['pi', 'pi-cli', 'pi-rpc', 'oar-pi'], 'pi-cli': ['pi-cli', 'pi', 'pi-rpc', 'oar-pi'],
  'pi-rpc': ['pi-rpc', 'pi', 'pi-cli', 'oar-pi'], 'oar-pi': ['oar-pi', 'pi', 'pi-cli', 'pi-rpc'],
};

export interface NodeTurnDispatchBridge {
  connectedNodeIds(): string[]; listNodes(): RegisteredNodeState[];
  getNode?(nodeId: string): RegisteredNodeState | null;
  getTurnLease(turnId: string): TurnLeaseRecord | null;
  listActiveTurnLeases?(nodeId?: string): TurnLeaseRecord[];
  dispatchTurn(nodeId: string, assignFrame: BridgeTurnAssignInput): DispatchTurnResult;
  cancelTurn?(nodeId: string, turnId: string, reason?: string): unknown;
  cleanupWorkspace?(nodeId: string, req: { actorId: string; issueId?: string; reason?: string }): boolean;
  readonly wssServer?: {
    readonly leaseMachine?: Pick<LeaseStateMachine, 'onTransition'> & Partial<Pick<LeaseStateMachine, 'listActiveLeases' | 'graceDisconnectMs'>>;
  };
}
export interface NodeTurnDispatcherStore {
  readonly tracesDir?: string;
  readonly db: DatabaseSync;
  getDataVersion?(): number; getLatestSyncSeq?(): number; getSettings?(): Record<string, unknown>;
  getSync?(since?: number, limit?: number): {
    seq?: number; hasMore?: boolean;
    actions: readonly { seq: number; entity_type?: string; entityType?: string; entity_id?: string; entityId?: string; op?: string; payload?: unknown }[];
  };
}
export interface NodeTurnDispatcherMetrics {
  readonly running: boolean; readonly mode: NodeDispatchMode; readonly dispatchedCount: number;
  readonly skippedCount: number; readonly failedDispatchCount: number; readonly inFlightGuardedActors: number;
  readonly stickyActors: number; readonly backedOffActors: number; readonly nackCooledRuntimes: number;
  readonly lastDispatchedAt: number | null; readonly lastError: string | null;
}
export interface NodeTurnResultRecord {
  /** Execution fence, independent of the node/worktree lease epoch. */
  readonly kernelTurnLeaseEpoch?: number;
  readonly workspaceTruncation?: WorkspaceBinding['workspaceTruncation'];
  readonly workspaceBinding?: WorkspaceBinding;
  readonly deliverablesBinding?: DeliverablesBinding;
  readonly transportMode?: NodeTransportMode;
  readonly turnId: string;
  readonly actorId?: string;
  readonly issueId?: string;
  readonly nodeId?: string;
  readonly pinnedNodeId?: string;
  readonly leaseEpoch?: number;
  readonly outcome: 'ok' | 'error' | 'cancelled';
  readonly outputSha256?: string;
  readonly sessionId?: string;
  readonly error?: string;
  readonly diagnostics?: string;
  readonly completedAt: number;
  readonly inboxSeqs?: readonly number[];
}
export interface NodeTurnCompleteMeta {
  readonly outputSha256?: string;
  readonly sessionId?: string;
  readonly error?: string;
  readonly diagnostics?: string;
  readonly nodeId?: string;
  readonly leaseEpoch?: number;
  readonly completedAt?: number;
  readonly actorId?: string;
}
export interface RemoteTurnHistoryEntry {
  readonly turnId: string;
  readonly issueId?: string;
  readonly prompt: string;
  readonly response?: string;
  readonly outcome: 'ok' | 'error' | 'cancelled';
  readonly completedAt: number;
}
export interface RemoteWorkerSessionState {
  readonly actorId: string;
  readonly issueId?: string;
  readonly nodeId: string;
  readonly pinnedNodeId?: string;
  readonly runtimeId?: string;
  readonly driverSessionId?: string;
  readonly supportsNativeResume?: boolean;
  readonly requiredCapabilities?: readonly string[];
  readonly sandboxMode?: TurnSandboxMode;
  readonly lastSyncedCommit?: string;
  readonly lastSyncedRepoRoot?: string;
  readonly turns: readonly RemoteTurnHistoryEntry[];
  readonly updatedAt: number;
}
export interface PersistedDispatchedTurnMeta {
  readonly workspaceBinding?: WorkspaceBinding;
  readonly deliverablesBinding?: DeliverablesBinding;
  readonly inputManifestSha256?: string;
  readonly blobRefs?: readonly string[];
  readonly turnId: string;
  readonly actorId: string;
  readonly issueId?: string;
  readonly nodeId?: string;
  readonly pinnedNodeId?: string;
  readonly leaseEpoch?: number;
  readonly kernelTurnLeaseEpoch?: number;
  readonly transportMode?: NodeTransportMode;
  /** Canonical CLI family resolved before dispatch. Generic remote-cas nodes advertise `default`. */
  readonly cliId?: string;
  readonly oldestInboxSeq: number | null;
  readonly inboxSeqs?: readonly number[];
  readonly remotePrompt?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly sandboxMode?: TurnSandboxMode;
  readonly dispatchedAt: number;
}
export interface PendingHostUndo<Data = Buffer> {
  // Pre-journal releases wrote undo only after an ambiguous RPC (published).
  phase?: 'publishing' | 'published' | 'rollback';
  readonly actorId: string;
  readonly epoch: number;
  workspace?: HostUndo<Data>;
  deliverables?: HostUndo<Data>;
}
export interface NodeTurnResultStore {
  saveHostUndo?(turnId: string, undo: PendingHostUndo | null,
    restore?: { target: 'workspace' | 'deliverables'; link: RestoreLink }): void;
  getHostUndo?(turnId: string): PendingHostUndo | null;
  listReferencedHostUndoBlobs?(): Set<string>;
  queueFailure?(record: NodeTurnResultRecord): void;
  pendingDrains?(): NodeTurnResultRecord[];
  quarantineDrain?(record: NodeTurnResultRecord, preserveUndo?: boolean): void;
  finishDrain?(turnId: string): void;
  get(turnId: string): NodeTurnResultRecord | null;
  set(turnId: string, record: NodeTurnResultRecord): void;
  list?(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[];
  saveDispatchedTurn?(meta: PersistedDispatchedTurnMeta): void;
  getDispatchedTurn?(turnId: string): PersistedDispatchedTurnMeta | null;
  deleteDispatchedTurn?(turnId: string): void;
  saveRemoteSession?(state: RemoteWorkerSessionState): void;
  getRemoteSession?(actorId: string, issueId?: string): RemoteWorkerSessionState | null;
  listRemoteSessions?(actorId: string): RemoteWorkerSessionState[];
  deleteRemoteSession?(actorId: string, issueId?: string): void;
}
export interface RemoteMessageContext {
  readonly systemPrompt?: string;
  readonly images?: unknown[];
  readonly files?: unknown[];
  readonly attachments?: unknown[];
}
export interface RunnableActorCandidate extends RemoteMessageContext {
  readonly projectId?: string;
  readonly actorId: string; readonly kind: string; readonly model?: string | null;
  readonly issueId?: string | null;
  readonly workDir?: string | null; readonly worktreePath?: string | null;
  readonly workspace?: ActorWorkspaceBinding | null;
  readonly remotePrompt?: string;
  readonly sandboxMode?: TurnSandboxMode | null; readonly requiredCapabilities?: readonly string[];
  readonly blobRefs?: readonly string[]; readonly inputManifestSha256?: string | null;
  readonly sessionId?: string | null;
  readonly preferredNodeId?: string | null;
  readonly strictNodePin?: boolean;
  readonly preferRemoteCas?: boolean;
  readonly branch?: string | null; readonly oldestInboxSeq?: number;
  readonly inboxSeqs?: readonly number[];
  readonly goals?: boolean; readonly timeoutMs?: number;
  readonly effort?: TurnEffort; readonly subagents?: boolean; readonly role?: PolicyRoleName;
  /** Existing W3C context to forward across a node hop. */
  readonly traceparent?: string;
}
export interface RunnableQueryStmtCache {
  tracesDir?: string;
  runnableStmt: StatementSync | null;
  inboxMetaStmt?: StatementSync | null;
  claimedBatchStmt?: StatementSync | null;
  interruptedHeadStmt?: StatementSync | null;
  adoptedInboxStmt?: StatementSync | null;
  delegateTimeoutStmt?: StatementSync | null;
  initialized: boolean;
}
export interface SchedulerStateSnapshot {
  readonly draining: boolean; readonly activeTurnActors?: readonly string[];
  readonly activeTurnDetails?: readonly { readonly actorId: string; readonly turnId: string; readonly isRoot?: boolean }[];
  readonly providerCircuitOpen?: boolean; readonly openProviderCircuits?: readonly string[];
  readonly haltedEngines?: readonly string[];
  readonly quarantinedActors?: number; readonly quarantinedActorIds?: readonly string[];
}
export interface DispatchedWorktreeLease {
  readonly leaseId: string;
  readonly leaseEpoch: number;
  readonly worktreePath: string;
  readonly ttlMs: number;
}
export interface DispatchedActorRecord {
  readonly isRoot?: boolean;
  readonly workspaceBinding?: WorkspaceBinding;
  readonly deliverablesBinding?: DeliverablesBinding;
  readonly inputManifestSha256?: string;
  readonly blobRefs?: readonly string[];
  readonly turnId: string; readonly nodeId: string; readonly agentType: string;
  readonly pinnedNodeId?: string;
  readonly issueId?: string;
  readonly remotePrompt?: string;
  readonly requiredCapabilities?: readonly string[];
  readonly sandboxMode?: TurnSandboxMode;
  readonly dispatchedAt: number; readonly nodeLastSeenAt: number;
  readonly oldestInboxSeq: number | null; ackedAt: number | null;
  lastProgressAt?: number;
  lastKernelHeartbeatAt?: number;
  observedKernelActive?: boolean;
  readonly transportMode?: NodeTransportMode;
  readonly dispatchedInboxSeqs?: readonly number[];
  readonly worktreeLease?: DispatchedWorktreeLease;
  readonly kernelTurnLeaseEpoch?: number;
  readonly maxDurationMs?: number;
  readonly goals?: boolean;
  readonly effort?: TurnEffort;
  progressTail?: string[];
  progressTailBytes?: number;
}
export interface NodeRuntimeCooldown { readonly cooldownUntil: number; readonly nackedAtNodeLastSeenAt: number; }
export interface RuntimeChoice { readonly runtime: RuntimeCapability; readonly remaining: number; readonly matchRank: number; }
export interface NodePlacement { readonly node: RegisteredNodeState; readonly choice: RuntimeChoice; }
export interface ResolvedActorRoutingPlan {
  readonly effectiveModel: string; readonly executionPlan: TurnExecutionPlan;
  readonly candidates: readonly string[]; readonly explicit: boolean;
  readonly familySet: ReadonlySet<string>; readonly engineCandidates: readonly string[];
  readonly providerKey: string;
}

export const DEFAULT_NODE_DISPATCH_TICK_MS = 250;
export const DEFAULT_NODE_DISPATCH_SYNC_POLL_MS = 50;
export const DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS = 1_500;
export const DEFAULT_NODE_DISPATCH_BATCH_LIMIT = 64;
export const DEFAULT_ACTOR_BACKOFF_BASE_MS = 250;
export const DEFAULT_ACTOR_BACKOFF_MAX_MS = 5_000;
export const DEFAULT_NODE_NACK_COOLDOWN_MS = 1_000;
export const DEFAULT_CROSSING_HB_ACK_MARGIN_MS = 20;
export const DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS = 50;
export const DEFAULT_MAX_TRACKED_ACTORS = 4096;
export const DEFAULT_NODE_GOALS_TURN_MAX_DURATION_MS = 14_400_000;
export const MAX_NODE_TURN_MAX_DURATION_MS = 86_400_000;
export const DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS = 1_800_000;
export const MAX_REMOTE_NODE_TURN_TIMEOUT_MS = 3_600_000;

export interface ActorTurnTimeoutOptions {
  readonly goals?: boolean;
  readonly effort?: TurnEffort;
  readonly subagents?: boolean;
  readonly role?: PolicyRoleName;
  readonly timeoutMs?: number;
  readonly preferredNodeId?: string;
  readonly requiredCapabilities?: readonly string[];
}

function extractValidPreferredNodeId(obj: Record<string, unknown>): string | undefined {
  const rawPreferred = obj.preferredNodeId ?? obj.preferred_node_id;
  if (typeof rawPreferred !== 'string') return undefined;
  const cleanNode = rawPreferred.trim();
  if (
    cleanNode.length > 0 &&
    cleanNode.length <= MAX_CAPABILITY_LEN &&
    !CONTROL_CHAR_RE.test(cleanNode) &&
    !/\s/.test(cleanNode) &&
    !findSecretViolation(cleanNode)
  ) {
    return cleanNode;
  }
  return undefined;
}

function parsePositiveTimeoutMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) return undefined;
  return Math.min(MAX_NODE_TURN_MAX_DURATION_MS, Math.floor(raw));
}

function extractTimeoutOptionsFromObject(obj: Record<string, unknown>): ActorTurnTimeoutOptions {
  const goals = typeof obj.goals === 'boolean' ? obj.goals : undefined;
  const effort = normalizePolicyEffort(obj.effort);
  const subagents = typeof obj.subagents === 'boolean' ? obj.subagents : undefined;
  const role = normalizePolicyRoleName(obj.role);
  const timeoutMs = parsePositiveTimeoutMs(obj.timeoutMs ?? obj.timeout_ms);
  return {
    ...(goals !== undefined ? { goals } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/**
 * Resolves the effective Gateway turn max-duration ceiling for a single dispatched turn,
 * mirroring `@leaf/runner`'s `resolveTurnTimeoutPolicy` precedence:
 * explicit `timeoutMs` > `goals` or `effort === 'persistent'` (4h default) > base `maxTurnDurationMs` (3h default).
 */
export function resolveNodeTurnMaxDurationMs(opts: {
  readonly baseMaxDurationMs: number;
  readonly goalsMaxDurationMs: number;
  readonly goals?: boolean;
  readonly effort?: TurnEffort;
  readonly timeoutMs?: number;
  readonly ceilingMs?: number;
}): number {
  const baseMax = Math.max(0, Math.floor(opts.baseMaxDurationMs));
  const goalsMax = Math.max(baseMax, Math.floor(opts.goalsMaxDurationMs));
  const ceiling = Math.max(opts.ceilingMs ?? MAX_NODE_TURN_MAX_DURATION_MS, baseMax, goalsMax);
  if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 1) {
    return Math.min(ceiling, Math.floor(opts.timeoutMs));
  }
  if (baseMax === 0) return 0;
  if (opts.goals === true || opts.effort === 'persistent') return goalsMax;
  return baseMax;
}

/**
 * Resolves the effective `timeoutMs` forwarded by Gateway when dispatching a `remote-cas` turn.
 * Prevents remote executors from falling back to their 5-minute (`300_000`ms) standalone default:
 * - explicit `timeoutMs` (clamped to `[1, maxTimeoutMs]`)
 * - `goals: true` or `effort: 'persistent'` -> `maxTimeoutMs` (default `3_600_000`ms = 1h), bounded by `turnMaxDurationMs` when > 0
 * - normal turn -> `defaultTimeoutMs` (default `1_800_000`ms = 30m), bounded by `turnMaxDurationMs` when > 0 and `maxTimeoutMs`
 */
export function resolveRemoteNodeTurnTimeoutMs(opts: {
  readonly defaultTimeoutMs: number;
  readonly maxTimeoutMs?: number;
  readonly turnMaxDurationMs?: number;
  readonly goals?: boolean;
  readonly effort?: TurnEffort;
  readonly timeoutMs?: number;
}): number {
  const ceiling = Math.max(1, Math.floor(opts.maxTimeoutMs ?? MAX_REMOTE_NODE_TURN_TIMEOUT_MS));
  const fallback = Math.max(1, Math.min(ceiling, Math.floor(opts.defaultTimeoutMs)));
  const boundByTurnMax = (ms: number): number =>
    typeof opts.turnMaxDurationMs === 'number' && Number.isFinite(opts.turnMaxDurationMs) && opts.turnMaxDurationMs >= 1
      ? Math.max(1, Math.min(ms, Math.floor(opts.turnMaxDurationMs)))
      : ms;
  if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 1) {
    return Math.max(1, Math.min(ceiling, Math.floor(opts.timeoutMs)));
  }
  if (opts.goals === true || opts.effort === 'persistent') {
    return boundByTurnMax(ceiling);
  }
  return boundByTurnMax(fallback);
}

export const isRuntimeHealthy = (rt: RuntimeCapability): boolean => {
  const h = String(rt.health).toLowerCase();
  return h !== 'unavailable' && h !== 'unhealthy';
};
export const isValidActorKind = (kind: string): boolean => VALID_ACTOR_KINDS.has(kind);
const isSafeWorktreePath = (raw: unknown): raw is string =>
  typeof raw === 'string' && Boolean(raw.trim()) && !raw.includes('\0') && path.isAbsolute(raw.trim()) && !findSecretViolation(raw.trim());

/** Derive ordered candidate `agentType` preferences via `@leaf/platform` SSoT (`parseCliPrefixFromModel`). */
export function resolveCandidateAgentTypes(
  rawModel: string | null | undefined, defaultModel?: string | null,
  policy?: LeafRuntimePolicy | null, env: NodeJS.ProcessEnv = process.env,
): { readonly candidates: readonly string[]; readonly explicit: boolean } {
  const resolved = policy
    ? resolveModelFromPolicyAndEnv(rawModel, policy, env, defaultModel?.trim() || '')
    : (rawModel?.trim() || defaultModel?.trim() || '').trim();
  if (!resolved) return { candidates: DEFAULT_FALLBACK_CANDIDATES, explicit: false };
  const delegate = validateDelegateModelSyntax(resolved);
  if (delegate?.ok) {
    const key = delegate.canonicalCli ?? delegate.engine;
    return { candidates: [...new Set([delegate.engine, ...(CLI_FAMILY_ALIASES[key] ?? [key]), 'default'])], explicit: true };
  }
  const cliPrefix = parseCliPrefixFromModel(resolved);
  if (cliPrefix) {
    const aliases = CLI_FAMILY_ALIASES[cliPrefix.matchedPrefix] ?? CLI_FAMILY_ALIASES[cliPrefix.cli] ?? [cliPrefix.cli];
    return { candidates: [...new Set([cliPrefix.matchedPrefix, cliPrefix.cli, ...aliases, 'default'])], explicit: true };
  }
  return { candidates: DEFAULT_FALLBACK_CANDIDATES, explicit: false };
}

type EngineTransportChannel = 'cli' | 'api' | 'other';

function engineTransportChannel(raw: string): EngineTransportChannel {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return 'other';
  if (trimmed.startsWith('pool:') || trimmed.startsWith('cli:')) return 'cli';
  if (trimmed.startsWith('api:')) return 'api';
  const canonical = normalizeProviderCircuitKey(trimmed);
  if (trimmed.startsWith('delegate:')) {
    return canonical.startsWith('api:') ? 'api' : 'cli';
  }
  if (canonical.startsWith('pool:')) return 'cli';
  if (canonical.startsWith('api:')) return 'api';
  return 'other';
}

/** Mirror `HostTurnExecutor` SSoT: `policy.modelMap`/`defaultModel` -> `resolveTurnExecutionPlan` -> CLI family + engine keys. */
export function resolveActorRoutingPlan(
  candidate: RunnableActorCandidate,
  opts: { policy?: LeafRuntimePolicy | null; settings?: Record<string, unknown> | null; env?: NodeJS.ProcessEnv } = {},
): ResolvedActorRoutingPlan {
  const env = opts.env ?? process.env;
  const policy = opts.policy ?? null;
  const executionPlan = resolveTurnExecutionPlan({
    actor: { id: candidate.actorId, kind: candidate.kind, model: candidate.model ?? null },
    resolvedModel: resolveModelFromPolicyAndEnv(candidate.model, policy, env), policy, settings: opts.settings ?? null, env,
  });
  const effectiveModel = executionPlan.modelRaw;

  let candidates: readonly string[];
  let explicit: boolean;
  let familySet: ReadonlySet<string>;
  if (executionPlan.transport === 'native-cli' || executionPlan.transport === 'delegate-cli') {
    const rawCli = (executionPlan.rawCli ?? '').trim().toLowerCase();
    const parsed = parseCliPrefixFromModel(effectiveModel);
    const aliases = CLI_FAMILY_ALIASES[parsed?.matchedPrefix ?? rawCli] ?? CLI_FAMILY_ALIASES[rawCli] ?? (rawCli ? [rawCli] : []);
    const family = [...new Set([parsed?.matchedPrefix, rawCli, ...aliases].filter((v): v is string => Boolean(v)))];
    familySet = new Set(family);
    candidates = [...new Set([...family, 'default'])];
    explicit = true;
  } else {
    familySet = AGY_FAMILY_SET;
    candidates = DEFAULT_FALLBACK_CANDIDATES;
    explicit = false;
  }

  const defaultModel = policy?.defaultModel?.trim() || env.LEAF_DEFAULT_MODEL?.trim() || null;
  const providerKey = resolveActorProviderCircuitKey(
    { id: candidate.actorId, kind: candidate.kind, model: candidate.model ?? null },
    { resolvedModel: effectiveModel, defaultModel, policy, settings: opts.settings ?? null, env },
  );
  const planChannel: EngineTransportChannel =
    executionPlan.transport === 'native-cli' || executionPlan.transport === 'delegate-cli'
      ? 'cli'
      : executionPlan.transport === 'http-api'
        ? 'api'
        : engineTransportChannel(providerKey);
  const engineSet = new Set<string>();
  const addEngineCandidate = (raw: string | null | undefined): void => {
    if (!raw) return;
    const clean = raw.trim().toLowerCase();
    if (!clean) return;
    const candChannel = engineTransportChannel(clean);
    if (
      (planChannel === 'cli' && candChannel === 'api') ||
      (planChannel === 'api' && candChannel === 'cli')
    ) {
      return;
    }
    engineSet.add(clean);
  };
  for (const cand of actorEngineCandidates(providerKey, null)) {
    addEngineCandidate(cand);
  }
  addEngineCandidate(providerKey);
  if (executionPlan.engine) {
    addEngineCandidate(normalizeEngineId(executionPlan.engine));
    addEngineCandidate(executionPlan.engine);
  }
  if (executionPlan.rawCli && executionPlan.rawCli !== 'mock') {
    const cli = executionPlan.rawCli.trim().toLowerCase();
    addEngineCandidate(cli);
    addEngineCandidate(`pool:${cli}`);
    addEngineCandidate(`delegate:${cli}`);
    addEngineCandidate(`cli:${cli}`);
  }
  return { effectiveModel, executionPlan, candidates, explicit, familySet, engineCandidates: [...engineSet], providerKey };
}

export function isActorProviderCircuitOpen(
  providerKey: string,
  openProviderCircuits: readonly string[] | undefined,
): boolean {
  if (!openProviderCircuits || openProviderCircuits.length === 0) return false;
  const targetChannel = engineTransportChannel(providerKey);
  const normalizedTarget = normalizeProviderCircuitKey(providerKey);
  for (const raw of openProviderCircuits) {
    const rawChannel = engineTransportChannel(raw);
    if (
      (targetChannel === 'cli' && rawChannel === 'api') ||
      (targetChannel === 'api' && rawChannel === 'cli')
    ) {
      continue;
    }
    if (normalizeProviderCircuitKey(raw) === normalizedTarget) return true;
  }
  return false;
}

export function isActorEngineHalted(
  engineCandidatesOrPlan: readonly string[] | Pick<ResolvedActorRoutingPlan, 'engineCandidates'>,
  haltedEngines: readonly string[] | undefined,
): boolean {
  const engineCandidates =
    'engineCandidates' in engineCandidatesOrPlan
      ? engineCandidatesOrPlan.engineCandidates
      : engineCandidatesOrPlan;
  if (!haltedEngines || haltedEngines.length === 0 || engineCandidates.length === 0) return false;
  const haltedByChannel: Record<EngineTransportChannel, Set<string>> = {
    cli: new Set<string>(),
    api: new Set<string>(),
    other: new Set<string>(),
  };
  for (const raw of haltedEngines) {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) continue;
    const channel = engineTransportChannel(trimmed);
    const bucket = haltedByChannel[channel];
    bucket.add(trimmed);
    const norm = normalizeEngineId(trimmed);
    if (norm && engineTransportChannel(norm) === channel) {
      bucket.add(norm);
    }
    const canonical = normalizeProviderCircuitKey(trimmed);
    if (canonical && canonical !== 'default' && engineTransportChannel(canonical) === channel) {
      bucket.add(canonical);
    }
  }
  return engineCandidates.some((c) => {
    const trimmed = c.trim().toLowerCase();
    if (!trimmed) return false;
    const channel = engineTransportChannel(trimmed);
    const matchesBucket = (bucket: ReadonlySet<string>): boolean => {
      if (bucket.size === 0) return false;
      if (bucket.has(trimmed)) return true;
      const norm = normalizeEngineId(trimmed);
      if (norm && engineTransportChannel(norm) === channel && bucket.has(norm)) return true;
      const canonical = normalizeProviderCircuitKey(trimmed);
      return (
        Boolean(canonical) &&
        canonical !== 'default' &&
        engineTransportChannel(canonical) === channel &&
        bucket.has(canonical)
      );
    };
    if (channel === 'cli') {
      return matchesBucket(haltedByChannel.cli) || matchesBucket(haltedByChannel.other);
    }
    if (channel === 'api') {
      return matchesBucket(haltedByChannel.api) || matchesBucket(haltedByChannel.other);
    }
    return (
      matchesBucket(haltedByChannel.other) ||
      matchesBucket(haltedByChannel.cli) ||
      matchesBucket(haltedByChannel.api)
    );
  });
}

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
      if (node.nodeId !== preferredNodeId) continue;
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
    const preferredHit = options.find((o) => o.node.nodeId === preferredNodeId);
    if (preferredHit) {
      return preferredHit;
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

function buildHygienicActionScope(actorId: string, kind: string): string {
  const safeKind = VALID_ACTOR_KINDS.has(kind.trim().toLowerCase()) ? kind.trim().toLowerCase() : 'worker';
  const cleanId = actorId.replace(/[\r\n\0\t]/g, ' ').replace(/\s+/g, '-').trim().slice(0, 48);
  const candidate = cleanId ? `actor_turn: kind=${safeKind} actor=${cleanId}` : `actor_turn: kind=${safeKind}`;
  try {
    validateActionScopeText(candidate);
    if (!findSecretViolation(candidate)) return candidate;
  } catch { /* fall back to minimal safe scope */ }
  const fallback = `actor_turn: kind=${safeKind}`;
  validateActionScopeText(fallback);
  return fallback;
}

export function createTraceparent(): string {
  let traceId = randomBytes(16).toString('hex');
  let spanId = randomBytes(8).toString('hex');
  if (/^0+$/.test(traceId)) traceId = `1${traceId.slice(1)}`;
  if (/^0+$/.test(spanId)) spanId = `1${spanId.slice(1)}`;
  return `00-${traceId}-${spanId}-01`;
}

/** Construct a strict whitelisted `BridgeTurnAssignInput` with zero forbidden keys, SHA-256 `blobRefs`, and valid `actionScope`. */
export function buildActorTurnAssignInput(
  candidate: RunnableActorCandidate, agentType: string, turnId: string, resolvedModel?: string | null,
  worktreeLeaseId?: string | null,
  leaseEpoch?: number | null,
): BridgeTurnAssignInput {
  const cleanActorId = candidate.actorId.trim();
  const safeStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() && !findSecretViolation(v.trim()) ? v.trim() : undefined;
  const cleanModel = safeStr(resolvedModel?.trim() || candidate.model);
  const rawWorktree =
    candidate.worktreePath ??
    (candidate.workspace?.kind === 'worktree' ? candidate.workspace.root : undefined) ??
    candidate.workDir;
  const cleanWorktree = isSafeWorktreePath(rawWorktree) ? rawWorktree.trim() : undefined;
  const cleanSandbox = candidate.sandboxMode && VALID_SANDBOX_MODES.has(candidate.sandboxMode) ? candidate.sandboxMode : undefined;
  const cleanIssueId = safeStr(candidate.issueId);
  const cleanSession = safeStr(candidate.sessionId);
  const cleanLeaseId = safeStr(worktreeLeaseId);
  const cleanLeaseEpoch =
    typeof leaseEpoch === 'number' && Number.isInteger(leaseEpoch) && leaseEpoch >= 1
      ? leaseEpoch
      : undefined;
  const cleanBranch = safeStr(candidate.branch ?? (candidate.workspace?.kind === 'worktree' ? candidate.workspace.branch : undefined));
  const cleanCaps = Array.isArray(candidate.requiredCapabilities)
    ? [...new Set(
        candidate.requiredCapabilities
          .filter((c): c is string => typeof c === 'string')
          .map((c) => c.trim())
          .filter((c) => c.length > 0 && c.length <= MAX_CAPABILITY_LEN && !CONTROL_CHAR_RE.test(c) && !findSecretViolation(c)),
      )].slice(0, MAX_REQUIRED_CAPABILITIES)
    : undefined;
  const cleanBlobRefs = Array.isArray(candidate.blobRefs)
    ? [...new Set(
        candidate.blobRefs.filter((r): r is string => isValidSha256Hex(r)),
      )].slice(0, MAX_BLOB_REFS)
    : undefined;
  const cleanInputManifest = isValidSha256Hex(candidate.inputManifestSha256)
    ? candidate.inputManifestSha256
    : undefined;
  const cleanTimeoutMs = parsePositiveTimeoutMs(candidate.timeoutMs);
  const cleanGoals = typeof candidate.goals === 'boolean' ? candidate.goals : undefined;
  const cleanEffort = normalizePolicyEffort(candidate.effort);
  const cleanSubagents = typeof candidate.subagents === 'boolean' ? candidate.subagents : undefined;
  const traceparent = typeof candidate.traceparent === 'string' && isValidTraceparent(candidate.traceparent.trim())
    ? candidate.traceparent.trim()
    : createTraceparent();
  const input: BridgeTurnAssignInput = {
    turnId, actorId: cleanActorId, agentType, actionScope: buildHygienicActionScope(cleanActorId, candidate.kind),
    ...(cleanLeaseEpoch !== undefined ? { leaseEpoch: cleanLeaseEpoch } : {}),
    ...(cleanModel !== undefined ? { model: cleanModel } : {}),
    ...(cleanWorktree !== undefined ? { worktreePath: cleanWorktree } : {}),
    ...(cleanLeaseId !== undefined ? { worktreeLeaseId: cleanLeaseId } : {}),
    ...(cleanSandbox !== undefined ? { sandboxMode: cleanSandbox } : {}),
    ...(cleanIssueId !== undefined ? { issueId: cleanIssueId } : {}),
    ...(cleanSession !== undefined ? { sessionId: cleanSession } : {}),
    ...(cleanBranch !== undefined ? { branch: cleanBranch } : {}),
    ...(cleanCaps && cleanCaps.length > 0 ? { requiredCapabilities: cleanCaps } : {}),
    ...(cleanBlobRefs && cleanBlobRefs.length > 0 ? { blobRefs: cleanBlobRefs } : {}),
    ...(cleanInputManifest !== undefined ? { inputManifestSha256: cleanInputManifest } : {}),
    ...(cleanTimeoutMs !== undefined ? { timeoutMs: cleanTimeoutMs } : {}),
    ...(cleanGoals !== undefined ? { goals: cleanGoals } : {}),
    ...(cleanEffort !== undefined ? { effort: cleanEffort } : {}),
    ...(cleanSubagents !== undefined ? { subagents: cleanSubagents } : {}),
    traceparent,
  };
  assertProtocolHygiene(input, 'turn.assign');
  return input;
}

function appendValidBlobRefs(raw: unknown, out: string[], seen: Set<string>, allowJsonText = false): void {
  let items: unknown[] | null = null;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (allowJsonText && typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch { /* ignore malformed JSON */ }
    } else if (isValidSha256Hex(trimmed)) {
      items = [trimmed];
    }
  }
  if (!items) return;
  for (const item of items) {
    if (out.length >= MAX_BLOB_REFS) break;
    if (!isValidSha256Hex(item) || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
}

export function tightenSandboxMode(
  current: TurnSandboxMode | undefined,
  requested: TurnSandboxMode | undefined,
): TurnSandboxMode | undefined {
  if (!requested) return current;
  if (!current) return requested;
  return SANDBOX_MODE_RANK[requested] < SANDBOX_MODE_RANK[current] ? requested : current;
}

function isAuthoritativeDelegateTimeoutRow(
  targetActorId: string,
  senderId: string | null | undefined,
  kind: string | null | undefined,
  senderActorKind: string | null | undefined,
): boolean {
  const normKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (normKind !== 'delegate' && normKind !== 'goal') return false;
  const normSender = typeof senderId === 'string' ? senderId.trim() : '';
  if (!normSender || normSender === targetActorId) return false;
  const lowerSender = normSender.toLowerCase();
  if (lowerSender.startsWith('del-') || lowerSender.startsWith('dream-')) return false;
  const normSenderActorKind = typeof senderActorKind === 'string' ? senderActorKind.trim().toLowerCase() : '';
  if (normSenderActorKind) {
    return normSenderActorKind === 'root';
  }
  return TRUSTED_ROUTING_SENDER_IDS.has(lowerSender) || isTrustedOwnerSenderId(senderId);
}

const TRUSTED_NULL_SENDER_SQL = `(
  sa.id IS NULL AND (
    LOWER(TRIM(COALESCE(i.sender_id, ''))) IN ('root', 'system', 'kernel', 'gateway', 'control_plane', 'control-plane', 'user', 'owner')
    OR (SUBSTR(LOWER(TRIM(COALESCE(i.sender_id, ''))), 1, 3) = 'im:' AND LENGTH(TRIM(COALESCE(i.sender_id, ''))) > 3)
  )
)`;

const trustedKindsSql = [...TRUSTED_ROUTING_INBOX_KINDS].map(kind => `'${kind.replaceAll("'", "''")}'`).join(', ');
const TRUSTED_ROUTING_INBOX_FILTER_SQL = `LOWER(TRIM(COALESCE(i.kind, ''))) IN (${trustedKindsSql})
  AND (LOWER(TRIM(COALESCE(sa.kind, ''))) = 'root' OR ${TRUSTED_NULL_SENDER_SQL})`;

type RawRoutingInboxRow = {
  seq: number;
  urgency: string;
  senderId: string | null;
  kind: string | null;
  refId?: string | null;
  senderActorKind: string | null;
  payload: string;
};

function parseTrustedRoutingInboxRows(payloadRows: readonly RawRoutingInboxRow[]): ParsedInboxRoutingRow[] {
  const trustedRows: ParsedInboxRoutingRow[] = [];
  for (const pr of payloadRows) {
    if (!isTrustedRoutingInboxRow(pr.senderId, pr.kind, pr.senderActorKind)) continue;
    const seqNum = Number(pr.seq);
    if (!Number.isFinite(seqNum) || seqNum <= 0) continue;
    trustedRows.push({
      ...parseRoutingMetaFromInboxPayload(Math.trunc(seqNum), pr.kind, pr.payload, pr.refId),
      ...(pr.payload.includes('![[') ? {
        source: { senderId: pr.senderId ?? '', kind: pr.kind ?? '', payload: parseJsonObject(pr.payload) },
      } : {}),
      interrupt: pr.urgency === 'interrupt',
    });
  }
  // SQL reserves room for interrupts in a bounded batch. Deliver in inbox order.
  return trustedRows.sort((a, b) => a.seq - b.seq);
}

// Plain messages can extend a routed prompt, but must never make a local actor
// remote. A claimed task stays at the head even if a later message adds routing.
function selectRemotePayloadRows(
  trustedRows: readonly ParsedInboxRoutingRow[],
  opts: { retry?: boolean; allowPlainHead?: boolean; issueId?: string; nodeId?: string },
): ParsedInboxRoutingRow[] {
  const start = trustedRows.findIndex(row => row.hasRemotePayload || (opts.allowPlainHead && row.prompt));
  if (start < 0) return [];
  const primary = trustedRows[start]!;
  const selected = [primary];
  const issueId = primary.refId ?? opts.issueId;
  const nodeId = primary.preferredNodeId ?? opts.nodeId;
  let blobs = new Set(primary.blobRefs);
  let crossedIssue = false;
  let crossedTask = false;
  for (const row of trustedRows.slice(start + 1)) {
    // Leave independent tasks and their follow-ups queued. A later interrupt
    // can still address the active task, explicitly or without a refId.
    if (primary.isRemoteTurnKind) break;
    if (row.refId && row.refId !== issueId) {
      crossedIssue = true;
      continue;
    }
    if (!row.interrupt && (crossedTask || (crossedIssue && !row.refId))) continue;
    if (!row.isMessage || row.inputManifestSha256 ||
        (row.preferredNodeId && row.preferredNodeId !== nodeId) ||
        (row.requiredCapabilities.length && !row.blobRefs.length && !row.interrupt)) {
      crossedTask = true;
      continue;
    }
    if (!row.prompt && !row.blobRefs.length) continue;
    // An explicit manifest is immutable. Only reference-only supplements
    // can accompany it. A text-bearing supplement needs its own manifest.
    if (primary.inputManifestSha256 && (row.prompt || row.context)) break;
    if (row.blobRefs.length) {
      const combined = new Set([...blobs, ...row.blobRefs]);
      if (combined.size > MAX_BLOB_REFS) {
        crossedTask = true;
        continue;
      }
      blobs = combined;
    }
    selected.push(row);
  }
  // An immutable input or full attachment list can exclude a correction.
  // Dispatch that correction alone on the original node. The boundary holds
  // the interrupted task without acknowledging or rewriting its inputs.
  const correction = opts.retry && trustedRows.find(row =>
    row.seq > primary.seq && row.interrupt && row.isMessage && row.prompt && !selected.includes(row) &&
    (!row.refId || row.refId === issueId) && (!row.preferredNodeId || row.preferredNodeId === nodeId));
  if (correction) return [{
    ...correction,
    refId: correction.refId ?? issueId,
    preferredNodeId: correction.preferredNodeId ?? nodeId,
    requiredCapabilities: [...new Set([...primary.requiredCapabilities, ...correction.requiredCapabilities])],
    sandboxMode: tightenSandboxMode(primary.sandboxMode, correction.sandboxMode),
  }];
  return selected;
}

function remoteBatchContent(
  rows: readonly ParsedInboxRoutingRow[], db: DatabaseSync, viewerActorId: string, tracesDir?: string,
) {
  const prompt = rows.flatMap(row => {
    let text = row.prompt;
    if (!text) return [];
    if (text.includes('![[')) {
      const resolver = createStoreEmbedResolver({ db, tracesDir }, { viewerActorId, source: row.source });
      text = expandEmbeds(text, resolver).text;
    }
    // Legacy IM file labels embed a host path. The remote executor appends
    // its own materialized paths, so retain only the original file label.
    for (const entry of row.context?.attachments ?? []) {
      const item = entry as { kind?: unknown; name?: unknown; localPath?: unknown } | null;
      if (item?.kind !== 'file' || typeof item.name !== 'string' || typeof item.localPath !== 'string') continue;
      const label = '[file: ' + item.name + ']';
      text = text.replaceAll(label + ' (' + item.localPath + ')', () => label);
    }
    return [text];
  }).join('\n\n');
  const systemPrompt = rows.flatMap(row => row.context?.systemPrompt ? [row.context.systemPrompt] : []).join('\n\n');
  const images = rows.flatMap(row => row.context?.images ?? []);
  const files = rows.flatMap(row => row.context?.files ?? []);
  const attachments = rows.flatMap(row => row.context?.attachments ?? []);
  return {
    prompt,
    context: {
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
      ...(attachments.length ? { attachments } : {}),
    },
  };
}

/**
 * Looks up persistent Turn-1 `goals`/`effort: 'persistent'`/`timeoutMs` options from the newest
 * authoritative `delegate`/`goal` inbox row for `actorId` (covers Turn 1 project delegations,
 * Turn 2+ follow-ups, and post-restart lease adoption without allowing self-escalation).
 */
export function queryActorTurnTimeoutOptionsFromDb(
  db: DatabaseSync,
  stmtCache: RunnableQueryStmtCache,
  actorId: string,
  now: number,
  soonWakeupMs: number,
): ActorTurnTimeoutOptions {
  const cleanActorId = actorId.trim();
  if (!cleanActorId) return {};
  try {
    if (stmtCache.delegateTimeoutStmt === undefined) {
      const inboxCols = db.prepare(`PRAGMA table_info(inbox)`).all() as Array<{ name?: string }>;
      const inboxColSet = new Set(inboxCols.map((c) => c.name).filter((n): n is string => typeof n === 'string'));
      const canQuery = inboxColSet.has('payload') && inboxColSet.has('sender_id') && inboxColSet.has('kind');
      const hasDeliveredAt = inboxColSet.has('delivered_at');
      stmtCache.delegateTimeoutStmt = canQuery
        ? db.prepare(
            `SELECT i.sender_id AS senderId, i.kind AS kind, sa.kind AS senderActorKind, i.payload AS payload
             FROM inbox i
             LEFT JOIN actors sa ON sa.id = i.sender_id
             WHERE i.target_actor_id = ?
               AND LOWER(TRIM(COALESCE(i.kind, ''))) IN ('delegate', 'goal')
               AND i.sender_id IS NOT NULL AND TRIM(i.sender_id) != ?
               AND ${inboxDeliveryReadySql('i', hasDeliveredAt)}
               AND ${nonCancelledInboxSqlPredicate('i')}
               AND (i.drained_at >= i.deliver_at OR (
                 i.drained_at IS NULL AND i.deliver_at <= ? AND i.read_urgency != 'next' AND ${soonInboxReadySql('i')}
               ))
               AND (
                 LOWER(TRIM(COALESCE(sa.kind, ''))) = 'root'
                 OR ${TRUSTED_NULL_SENDER_SQL}
               )
             ORDER BY i.seq DESC
             LIMIT 20`,
          )
        : null;
    }
    if (!stmtCache.delegateTimeoutStmt) return {};
    const rows = stmtCache.delegateTimeoutStmt.all(cleanActorId, cleanActorId, now, now - Math.max(0, Math.floor(soonWakeupMs))) as Array<{
      senderId: string | null;
      kind: string | null;
      senderActorKind: string | null;
      payload: string;
    }>;
    for (const row of rows) {
      if (!isAuthoritativeDelegateTimeoutRow(cleanActorId, row.senderId, row.kind, row.senderActorKind)) continue;
      if (typeof row.payload !== 'string' || !row.payload || row.payload === '{}') return {};
      try {
        const parsed = JSON.parse(row.payload);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          const timeoutOpts = extractTimeoutOptionsFromObject(obj);
          const trusted = isTrustedRoutingInboxRow(row.senderId, row.kind, row.senderActorKind);
          const preferredNodeId = trusted ? extractValidPreferredNodeId(obj) : undefined;
          const requiredCapabilities = trusted ? inboxRequiredCapabilities(obj) : [];
          return {
            ...timeoutOpts,
            ...(requiredCapabilities.length ? { requiredCapabilities } : {}),
            ...(preferredNodeId !== undefined ? { preferredNodeId } : {}),
          };
        }
      } catch {
        // Ignore malformed JSON on the newest authoritative delegate row
      }
      return {};
    }
  } catch {
    // Best-effort DB lookup
  }
  return {};
}

const ROUTING_META_SQL_PREDICATE = `(
  instr(i.payload, 'requiredCapabilities') > 0
  OR instr(i.payload, 'required_capabilities') > 0
  OR instr(i.payload, 'preferredNodeId') > 0
  OR instr(i.payload, 'preferred_node_id') > 0
  OR instr(i.payload, 'blobRefs') > 0
  OR instr(i.payload, 'blob_refs') > 0
  OR instr(i.payload, 'inputManifestSha256') > 0
  OR instr(i.payload, 'input_manifest_sha256') > 0
  OR instr(i.payload, 'sandboxMode') > 0
  OR instr(i.payload, 'sandbox_mode') > 0
  OR instr(i.payload, 'goals') > 0
  OR instr(i.payload, 'effort') > 0
  OR instr(i.payload, 'subagents') > 0
  OR instr(i.payload, 'timeoutMs') > 0
  OR instr(i.payload, 'timeout_ms') > 0
  OR instr(i.payload, 'persistent') > 0
  OR LOWER(TRIM(COALESCE(i.kind, ''))) = 'remote_turn'
)`;

interface ParsedInboxRoutingRow {
  readonly source?: { senderId: string; kind: string; payload: Record<string, unknown> };
  readonly seq: number;
  readonly refId?: string;
  readonly isRemoteTurnKind: boolean;
  readonly isMessage: boolean;
  readonly interrupt?: boolean;
  readonly preferredNodeId?: string;
  readonly requiredCapabilities: readonly string[];
  readonly blobRefs: readonly string[];
  readonly inputManifestSha256?: string;
  readonly sandboxMode?: TurnSandboxMode;
  readonly goals?: boolean;
  readonly effort?: TurnEffort;
  readonly subagents?: boolean;
  readonly role?: PolicyRoleName;
  readonly timeoutMs?: number;
  readonly prompt?: string;
  readonly context?: RemoteMessageContext;
  readonly hasCasInput: boolean;
  readonly hasRemotePayload: boolean;
}

export function parseRoutingMetaFromInboxPayload(
  seq: number,
  kind: string | null | undefined,
  rawPayload: string,
  refId?: string | null,
): ParsedInboxRoutingRow {
  const normalizedKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  let preferredNodeId: string | undefined;
  let caps: string[] = [];
  let prompt: string | undefined;
  let context: RemoteMessageContext | undefined;
  const blobs: string[] = [];
  const blobsSeen = new Set<string>();
  let inputManifestSha256: string | undefined;
  let sandboxMode: TurnSandboxMode | undefined;
  let goals: boolean | undefined;
  let effort: TurnEffort | undefined;
  let subagents: boolean | undefined;
  let role: PolicyRoleName | undefined;
  let timeoutMs: number | undefined;

  if (rawPayload && rawPayload !== '{}') {
    try {
      const parsed = JSON.parse(rawPayload) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        preferredNodeId = extractValidPreferredNodeId(obj);
        caps = inboxRequiredCapabilities(obj);
        context = {
          ...(typeof obj.systemPrompt === 'string' ? { systemPrompt: obj.systemPrompt } : {}),
          ...(Array.isArray(obj.images) ? { images: obj.images } : {}),
          ...(Array.isArray(obj.files) ? { files: obj.files } : {}),
          ...(Array.isArray(obj.attachments) && obj.attachments.length ? { attachments: obj.attachments } : {}),
        };
        for (const key of ['goal', 'text', 'body', 'message', 'prompt', 'task', 'instructions']) {
          const value = obj[key];
          if (typeof value === 'string' && value.trim()) { prompt = value; break; }
        }
        appendValidBlobRefs(obj.blobRefs, blobs, blobsSeen);
        appendValidBlobRefs(obj.blob_refs, blobs, blobsSeen);
        const rawManifest = obj.inputManifestSha256 ?? obj.input_manifest_sha256;
        if (isValidSha256Hex(rawManifest)) {
          inputManifestSha256 = rawManifest;
        }
        const rawSandbox = obj.sandboxMode ?? obj.sandbox_mode;
        if (rawSandbox === 'read_only' || rawSandbox === 'workspace_write' || rawSandbox === 'full_access') {
          sandboxMode = rawSandbox;
        }
        const timeoutOpts = extractTimeoutOptionsFromObject(obj);
        if (timeoutOpts.goals !== undefined) goals = timeoutOpts.goals;
        if (timeoutOpts.effort !== undefined) effort = timeoutOpts.effort;
        if (timeoutOpts.subagents !== undefined) subagents = timeoutOpts.subagents;
        if (timeoutOpts.role !== undefined) role = timeoutOpts.role;
        if (timeoutOpts.timeoutMs !== undefined) timeoutMs = timeoutOpts.timeoutMs;
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  const hasCasInput = inputManifestSha256 !== undefined || blobs.length > 0;
  const hasRemotePayload = hasCasInput || caps.length > 0 || preferredNodeId !== undefined;
  const cleanRefId = typeof refId === 'string' && refId.trim() ? refId.trim() : undefined;
  return {
    seq,
    ...(cleanRefId ? { refId: cleanRefId } : {}),
    isRemoteTurnKind: normalizedKind === 'remote_turn',
    isMessage: ROUTING_MESSAGE_KINDS.has(normalizedKind),
    ...(prompt ? { prompt } : {}),
    ...(context && Object.keys(context).length ? { context } : {}),
    ...(preferredNodeId !== undefined ? { preferredNodeId } : {}),
    requiredCapabilities: caps,
    blobRefs: blobs,
    ...(inputManifestSha256 !== undefined ? { inputManifestSha256 } : {}),
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
    ...(goals !== undefined ? { goals } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    hasCasInput,
    hasRemotePayload,
  };
}

export interface RunnableActorCursor {
  afterSeq?: number;
  throughSeq?: number;
}

export function queryRunnableActorsFromDb(
  db: DatabaseSync, stmtCache: RunnableQueryStmtCache,
  now: number, soonWakeupMs: number, limit: number,
  sessionFor?: (actorId: string, issueId?: string) => Pick<RemoteWorkerSessionState, 'nodeId' | 'issueId'> | null,
  cursor?: RunnableActorCursor,
): RunnableActorCandidate[] {
  if (!stmtCache.initialized) {
    stmtCache.initialized = true;
    const actorCols = db.prepare(`PRAGMA table_info(actors)`).all() as Array<{ name?: string }>;
    const actorColSet = new Set(actorCols.map((c) => c.name).filter((n): n is string => typeof n === 'string'));
    const inboxCols = db.prepare(`PRAGMA table_info(inbox)`).all() as Array<{ name?: string }>;
    const inboxColSet = new Set(inboxCols.map((c) => c.name).filter((n): n is string => typeof n === 'string'));
    const canExtractInboxMeta =
      inboxColSet.has('payload') && inboxColSet.has('sender_id') && inboxColSet.has('kind');
    const hasDeliveredAt = inboxColSet.has('delivered_at');
    const wsSelect = actorColSet.has('workspace_json') ? 'a.workspace_json AS workspaceJson' : 'NULL AS workspaceJson';
    const roSelect = actorColSet.has('read_only') ? 'a.read_only AS readOnly' : '0 AS readOnly';
    const sandboxSelect = actorColSet.has('sandbox_mode')
      ? 'a.sandbox_mode AS actorSandboxMode'
      : 'NULL AS actorSandboxMode';
    const capSelect = actorColSet.has('required_capabilities')
      ? 'a.required_capabilities AS actorRequiredCapabilities'
      : 'NULL AS actorRequiredCapabilities';
    const blobSelect = actorColSet.has('blob_refs') ? 'a.blob_refs AS actorBlobRefs' : 'NULL AS actorBlobRefs';
    const issueSelect = actorColSet.has('issue_id') ? 'a.issue_id AS actorIssueId' : 'NULL AS actorIssueId';
    const refIdSelect = inboxColSet.has('ref_id') ? 'i.ref_id AS refId' : 'NULL AS refId';
    const firstMetaSelect = canExtractInboxMeta
      ? `MIN(CASE WHEN ${ROUTING_META_SQL_PREDICATE} THEN i.seq END) AS firstRoutingSeq`
      : 'NULL AS firstRoutingSeq';
    stmtCache.runnableStmt = db.prepare(
      `SELECT a.id AS actorId, a.kind AS kind, a.model AS model, a.work_dir AS workDir,
              ${actorColSet.has('project_id') ? 'a.project_id' : 'NULL'} AS projectId, ${wsSelect}, ${roSelect}, ${sandboxSelect}, ${capSelect}, ${blobSelect}, ${issueSelect}, ${firstMetaSelect},
              MIN(i.seq) AS oldestInboxSeq, MAX(i.read_urgency = 'interrupt') AS hasInterrupt,
              (SELECT MAX(seq) FROM inbox) AS maxInboxSeq
       FROM inbox i INNER JOIN actors a ON a.id = i.target_actor_id
       WHERE i.drained_at IS NULL AND i.target_actor_id != 'user' AND i.deliver_at <= ?
         AND ${inboxDeliveryReadySql('i', hasDeliveredAt)}
         AND ${nonCancelledInboxSqlPredicate('i')}
         AND i.read_urgency != 'next'
         AND ${soonInboxReadySql('i')}
         AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')
       GROUP BY a.id HAVING MIN(i.seq) > ? AND MIN(i.seq) <= ?
       ORDER BY MIN(i.seq) ASC LIMIT ?`,
    );
    // The aggregate gates the extra lookup for local actors. Once routed, read
    // trusted follow-ups too, including plain ctx post bodies without metadata.
    stmtCache.inboxMetaStmt = canExtractInboxMeta
      ? db.prepare(
          `SELECT i.seq AS seq, i.read_urgency AS urgency, i.sender_id AS senderId, i.kind AS kind, ${refIdSelect}, sa.kind AS senderActorKind, i.payload AS payload
           FROM inbox i
           LEFT JOIN actors sa ON sa.id = i.sender_id
           WHERE i.target_actor_id = ? AND i.seq >= ? AND i.drained_at IS NULL AND i.deliver_at <= ?
             AND ${inboxDeliveryReadySql('i', hasDeliveredAt)}
             AND ${nonCancelledInboxSqlPredicate('i')}
             AND i.read_urgency != 'next'
             AND ${soonInboxReadySql('i')}
             AND ${TRUSTED_ROUTING_INBOX_FILTER_SQL}
           ORDER BY (i.seq = ?) DESC, (i.read_urgency = 'interrupt') DESC,
                    CASE WHEN i.read_urgency = 'interrupt' THEN -i.seq ELSE i.seq END
           LIMIT 64`,
        )
      : null;
    // Only the latest interrupted attempt can supply a retry head. The
    // pending query still checks the sender, urgency and delivery time.
    const hasAttempts = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master
      WHERE type = 'table' AND name IN ('turn_attempts', 'turn_attempt_inbox')`).get()?.n === 2;
    stmtCache.interruptedHeadStmt = hasAttempts ? db.prepare(
      `SELECT MIN(tai.inbox_seq) AS seq
       FROM (SELECT actor_id, attempt_id, status FROM turn_attempts
             WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1) ta
       JOIN turn_attempt_inbox tai USING (actor_id, attempt_id)
       JOIN inbox i ON i.target_actor_id = tai.actor_id AND i.seq = tai.inbox_seq
       WHERE ta.status = 'interrupted' AND i.drained_at IS NULL
         AND ${inboxDeliveryReadySql('i', hasDeliveredAt)}
         AND ${nonCancelledInboxSqlPredicate('i')}`,
    ) : null;
  }
  const soonCutoff = now - Math.max(0, Math.floor(soonWakeupMs));
  const pageSize = Math.max(1, Math.min(256, Math.floor(limit)));
  const rows = stmtCache.runnableStmt!.all(
    now, soonCutoff, cursor?.afterSeq ?? 0, cursor?.throughSeq ?? Number.MAX_SAFE_INTEGER,
    cursor ? pageSize + 1 : pageSize,
  ) as Array<{
    actorId: string;
    kind: string;
    model: string | null;
    workDir: string | null;
    workspaceJson: string | null;
    projectId: string | null;
    readOnly: number | null;
    actorSandboxMode: string | null;
    actorRequiredCapabilities: string | null;
    actorBlobRefs: string | null;
    actorIssueId: string | null;
    firstRoutingSeq: number | null;
    hasInterrupt: number;
    oldestInboxSeq: number;
    maxInboxSeq: number;
  }>;
  // Advance even when placement rejects the whole page. Use the grouped queue
  // key, since routing below may select a later message for the same actor.
  if (cursor) {
    if (rows.length > pageSize) {
      rows.pop();
      cursor.afterSeq = rows[pageSize - 1]!.oldestInboxSeq;
      // Freeze the upper bound so arrivals cannot postpone retrying the head.
      cursor.throughSeq ??= rows[0]!.maxInboxSeq;
    } else {
      delete cursor.afterSeq;
      delete cursor.throughSeq;
    }
  }
  return rows.map((r) => {
    const workspace = parseActorWorkspaceBindingJson(r.workspaceJson);
    const capsOut: string[] = [];
    const capsSeen = new Set<string>();
    const blobsOut: string[] = [];
    const blobsSeen = new Set<string>();
    const inboxState: {
      preferredNodeId?: string;
      inputManifestSha256?: string;
      sandboxMode?: TurnSandboxMode;
      goals?: boolean;
      effort?: TurnEffort;
      subagents?: boolean;
      role?: PolicyRoleName;
      timeoutMs?: number;
    } = {};
    const selectedInboxSeqs: number[] = [];
    let remotePrompt: string | undefined;
    let context: RemoteMessageContext | undefined;
    let selectedIssueId: string | undefined = typeof r.actorIssueId === 'string' && r.actorIssueId.trim() ? r.actorIssueId.trim() : undefined;

    if (r.actorRequiredCapabilities) {
      appendValidCapabilities(r.actorRequiredCapabilities, capsOut, capsSeen, true);
    }
    if (r.actorBlobRefs) {
      appendValidBlobRefs(r.actorBlobRefs, blobsOut, blobsSeen, true);
    }
    const persistedOpts = r.kind === 'worker'
      ? queryActorTurnTimeoutOptionsFromDb(db, stmtCache, r.actorId, now, soonWakeupMs)
      : {};
    const retryHead = r.firstRoutingSeq != null || r.hasInterrupt
      ? stmtCache.interruptedHeadStmt?.get(r.actorId)?.seq as number | null | undefined
      : undefined;
    const from = retryHead ?? r.firstRoutingSeq;
    if (from != null && stmtCache.inboxMetaStmt) {
      const payloadRows = stmtCache.inboxMetaStmt.all(r.actorId, from, now, soonCutoff, from) as RawRoutingInboxRow[];
      const trustedRows = parseTrustedRoutingInboxRows(payloadRows);

      const applyRowMeta = (row: ParsedInboxRoutingRow): void => {
        if (row.preferredNodeId !== undefined) {
          inboxState.preferredNodeId = row.preferredNodeId;
        }
        appendValidCapabilities(row.requiredCapabilities, capsOut, capsSeen);
        appendValidBlobRefs(row.blobRefs, blobsOut, blobsSeen);
        if (row.inputManifestSha256 !== undefined) {
          inboxState.inputManifestSha256 = row.inputManifestSha256;
        }
        if (row.sandboxMode !== undefined) {
          inboxState.sandboxMode = tightenSandboxMode(inboxState.sandboxMode, row.sandboxMode);
        }
        if (row.goals !== undefined) inboxState.goals = row.goals;
        if (row.effort !== undefined) inboxState.effort = row.effort;
        if (row.subagents !== undefined) inboxState.subagents = row.subagents;
        if (row.role !== undefined) inboxState.role = row.role;
        if (row.timeoutMs !== undefined) inboxState.timeoutMs = row.timeoutMs;
      };

      const retry = retryHead != null && trustedRows[0]?.seq === retryHead;
      const session = retry ? sessionFor?.(r.actorId, trustedRows[0]?.refId ?? selectedIssueId) : null;
      selectedIssueId ??= session?.issueId;
      const nodeId = persistedOpts.preferredNodeId ?? session?.nodeId;
      const selectedRemoteRows = selectRemotePayloadRows(trustedRows, {
        retry,
        allowPlainHead: retry && Boolean(nodeId),
        issueId: selectedIssueId,
        nodeId,
      });
      if (selectedRemoteRows.length > 0) {
        const primary = selectedRemoteRows[0]!;
        const batch = remoteBatchContent(selectedRemoteRows, db, r.actorId, stmtCache.tracesDir);
        remotePrompt = batch.prompt;
        context = batch.context;
        if (primary.refId) selectedIssueId = primary.refId;
        for (const row of selectedRemoteRows) {
          selectedInboxSeqs.push(row.seq);
          applyRowMeta(row);
        }
      } else {
        for (const row of trustedRows) {
          if (!selectedIssueId && row.refId) selectedIssueId = row.refId;
          applyRowMeta(row);
        }
      }
    }
    inboxState.goals ??= persistedOpts.goals;
    inboxState.effort ??= persistedOpts.effort;
    inboxState.subagents ??= persistedOpts.subagents;
    inboxState.role ??= persistedOpts.role;
    inboxState.timeoutMs ??= persistedOpts.timeoutMs;
    inboxState.preferredNodeId ??= persistedOpts.preferredNodeId;
    // The local runner also honors the last trusted delegation on plain follow-ups.
    if (!capsOut.length) appendValidCapabilities(persistedOpts.requiredCapabilities, capsOut, capsSeen);
    const actorIsReadOnly =
      Number(r.readOnly) === 1 ||
      workspace?.kind === 'none' ||
      ((workspace?.kind === 'dir' || workspace?.kind === 'worktree') &&
        Array.isArray(workspace.writeScope) &&
        workspace.writeScope.length === 0);
    const actorConfiguredSandbox: TurnSandboxMode | undefined =
      typeof r.actorSandboxMode === 'string' && VALID_SANDBOX_MODES.has(r.actorSandboxMode as TurnSandboxMode)
        ? (r.actorSandboxMode as TurnSandboxMode)
        : undefined;
    const baseSandbox: TurnSandboxMode | undefined = actorIsReadOnly ? 'read_only' : actorConfiguredSandbox;
    const sandboxMode = tightenSandboxMode(baseSandbox, inboxState.sandboxMode);
    const effectiveOldestSeq = selectedInboxSeqs.length > 0 ? selectedInboxSeqs[0]! : Number(r.oldestInboxSeq);

    return {
      actorId: r.actorId, kind: r.kind, model: r.model, workDir: r.workDir,
      ...(selectedIssueId ? { issueId: selectedIssueId } : {}),
      ...(workspace !== null ? { workspace } : {}),
      ...(workspace?.kind === 'worktree' ? { worktreePath: workspace.root, branch: workspace.branch } : {}),
      ...(sandboxMode !== undefined ? { sandboxMode } : {}),
      ...(inboxState.preferredNodeId !== undefined ? { preferredNodeId: inboxState.preferredNodeId, strictNodePin: true } : {}),
      ...(capsOut.length > 0 ? { requiredCapabilities: capsOut } : {}),
      ...(blobsOut.length > 0 ? { blobRefs: blobsOut } : {}),
      ...(inboxState.inputManifestSha256 !== undefined ? { inputManifestSha256: inboxState.inputManifestSha256 } : {}),
      ...(inboxState.goals !== undefined ? { goals: inboxState.goals } : {}),
      ...(inboxState.effort !== undefined ? { effort: inboxState.effort } : {}),
      ...(inboxState.subagents !== undefined ? { subagents: inboxState.subagents } : {}),
      ...(inboxState.role !== undefined ? { role: inboxState.role } : {}),
      ...(inboxState.timeoutMs !== undefined ? { timeoutMs: inboxState.timeoutMs } : {}),
      ...(selectedInboxSeqs.length > 0 ? { inboxSeqs: selectedInboxSeqs } : {}),
      ...context,
      ...(r.projectId ? { projectId: r.projectId } : {}),
      ...(remotePrompt && !inboxState.inputManifestSha256 ? { remotePrompt } : {}),
      oldestInboxSeq: effectiveOldestSeq,
    };
  });
}

/** Fetch the pending prompt batch for a worker with a persistent node pin or remote session. */
export function queryActorPendingRemotePromptFromDb(
  db: DatabaseSync,
  stmtCache: RunnableQueryStmtCache,
  actorId: string,
  now: number,
  soonWakeupMs: number,
  issueId?: string,
  oldestInboxSeq?: number,
) {
  const cleanActorId = actorId.trim();
  if (!cleanActorId) return null;
  try {
    if (!stmtCache.initialized) queryRunnableActorsFromDb(db, stmtCache, 0, soonWakeupMs, 1);
    if (!stmtCache.inboxMetaStmt) return null;
    const soonCutoff = now - Math.max(0, Math.floor(soonWakeupMs));
    const rows = stmtCache.inboxMetaStmt.all(cleanActorId, 0, now, soonCutoff, oldestInboxSeq ?? 0) as RawRoutingInboxRow[];
    const selected = selectRemotePayloadRows(parseTrustedRoutingInboxRows(rows), { allowPlainHead: true, issueId });
    const primary = selected[0];
    if (!primary) return null;
    return {
      ...remoteBatchContent(selected, db, cleanActorId, stmtCache.tracesDir),
      seq: primary.seq,
      inboxSeqs: selected.map(row => row.seq),
      issueId: primary.refId,
      sandboxMode: selected.reduce<TurnSandboxMode | undefined>((mode, row) => tightenSandboxMode(mode, row.sandboxMode), undefined),
    };
  } catch {
    // Best-effort DB lookup
  }
  return null;
}

export interface ClaimedRemoteBatch {
  readonly prompt?: string;
  readonly context?: RemoteMessageContext;
  readonly seq: number;
  readonly inboxSeqs: readonly number[];
  readonly issueId?: string;
  readonly preferredNodeId?: string;
  readonly requiredCapabilities: readonly string[];
  readonly blobRefs: readonly string[];
  readonly inputManifestSha256?: string;
  readonly sandboxMode?: TurnSandboxMode;
  readonly goals?: boolean;
  readonly effort?: TurnEffort;
  readonly subagents?: boolean;
  readonly timeoutMs?: number;
}

/**
 * Re-read and assemble a remote-cas prompt/context batch strictly for the exact
 * `claimedInboxSeqs` granted by Kernel `turn.acquire`.
 */
export function queryClaimedRemoteBatchFromDb(
  db: DatabaseSync,
  stmtCache: RunnableQueryStmtCache,
  actorId: string,
  claimedInboxSeqs: readonly number[],
  opts?: { allowPlainHead?: boolean; issueId?: string; nodeId?: string },
): ClaimedRemoteBatch | null {
  const cleanActorId = actorId.trim();
  const cleanSeqs = [...new Set(
    claimedInboxSeqs
      .map((seq) => Number(seq))
      .filter((seq) => Number.isSafeInteger(seq) && seq > 0),
  )].sort((a, b) => a - b);
  if (!cleanActorId || cleanSeqs.length === 0) return null;
  try {
    if (stmtCache.claimedBatchStmt === undefined) {
      const inboxCols = db.prepare(`PRAGMA table_info(inbox)`).all() as Array<{ name?: string }>;
      const inboxColSet = new Set(inboxCols.map((c) => c.name).filter((n): n is string => typeof n === 'string'));
      const canQuery = inboxColSet.has('payload') && inboxColSet.has('sender_id') && inboxColSet.has('kind');
      const refIdSelect = inboxColSet.has('ref_id') ? 'i.ref_id AS refId' : 'NULL AS refId';
      const hasDeliveredAt = inboxColSet.has('delivered_at');
      stmtCache.claimedBatchStmt = canQuery
        ? db.prepare(
            `SELECT i.seq AS seq, i.read_urgency AS urgency, i.sender_id AS senderId, i.kind AS kind, ${refIdSelect}, sa.kind AS senderActorKind, i.payload AS payload
             FROM inbox i
             LEFT JOIN actors sa ON sa.id = i.sender_id
             WHERE i.target_actor_id = ?
               AND i.seq IN (SELECT value FROM json_each(?))
               AND i.drained_at IS NULL
               AND ${inboxDeliveryReadySql('i', hasDeliveredAt)}
               AND ${nonCancelledInboxSqlPredicate('i')}
               AND ${TRUSTED_ROUTING_INBOX_FILTER_SQL}
             ORDER BY i.seq ASC`,
          )
        : null;
    }
    if (!stmtCache.claimedBatchStmt) return null;
    const rows = stmtCache.claimedBatchStmt.all(cleanActorId, JSON.stringify(cleanSeqs)) as RawRoutingInboxRow[];
    const trustedRows = parseTrustedRoutingInboxRows(rows);
    const selected = selectRemotePayloadRows(trustedRows, {
      allowPlainHead: opts?.allowPlainHead ?? true,
      issueId: opts?.issueId,
      nodeId: opts?.nodeId,
    });
    const primary = selected[0];
    if (!primary) return null;
    const capsOut: string[] = [];
    const capsSeen = new Set<string>();
    const blobsOut: string[] = [];
    const blobsSeen = new Set<string>();
    let preferredNodeId: string | undefined;
    let inputManifestSha256: string | undefined;
    let sandboxMode: TurnSandboxMode | undefined;
    let goals: boolean | undefined;
    let effort: TurnEffort | undefined;
    let subagents: boolean | undefined;
    let timeoutMs: number | undefined;
    for (const row of selected) {
      if (row.preferredNodeId !== undefined) preferredNodeId = row.preferredNodeId;
      appendValidCapabilities(row.requiredCapabilities, capsOut, capsSeen);
      appendValidBlobRefs(row.blobRefs, blobsOut, blobsSeen);
      if (row.inputManifestSha256 !== undefined) inputManifestSha256 = row.inputManifestSha256;
      sandboxMode = tightenSandboxMode(sandboxMode, row.sandboxMode);
      if (row.goals !== undefined) goals = row.goals;
      if (row.effort !== undefined) effort = row.effort;
      if (row.subagents !== undefined) subagents = row.subagents;
      if (row.timeoutMs !== undefined) timeoutMs = row.timeoutMs;
    }
    const batch = remoteBatchContent(selected, db, cleanActorId, stmtCache.tracesDir);
    return {
      ...(batch.prompt ? { prompt: batch.prompt } : {}),
      ...(Object.keys(batch.context).length > 0 ? { context: batch.context } : {}),
      seq: primary.seq,
      inboxSeqs: selected.map((row) => row.seq),
      ...(primary.refId ? { issueId: primary.refId } : {}),
      ...(preferredNodeId !== undefined ? { preferredNodeId } : {}),
      requiredCapabilities: capsOut,
      blobRefs: blobsOut,
      ...(inputManifestSha256 !== undefined ? { inputManifestSha256 } : {}),
      ...(sandboxMode !== undefined ? { sandboxMode } : {}),
      ...(goals !== undefined ? { goals } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(subagents !== undefined ? { subagents } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  } catch {
    return null;
  }
}

// Packaging precedes turn.acquire. Even rows created before the lease may
// be absent from its manifest. Never infer membership from wall-clock time.
export function queryAdoptedActorInboxSeqsFromDb(
  db: DatabaseSync,
  stmtCache: RunnableQueryStmtCache,
  actorId: string,
  turnId: string,
  kernelTurnLeaseEpoch?: number,
): number[] | undefined {
  try {
    stmtCache.adoptedInboxStmt ??= db.prepare(
      `SELECT tai.inbox_seq
       FROM (SELECT actor_id, attempt_id FROM turn_attempts WHERE actor_id = ? AND turn_id = ?
               AND (? IS NULL OR lease_epoch = ?)
             ORDER BY lease_epoch DESC LIMIT 1) ta
       LEFT JOIN turn_attempt_inbox tai USING (actor_id, attempt_id)
       ORDER BY tai.inbox_seq`,
    );
    const epoch = kernelTurnLeaseEpoch ?? null;
    const rows = stmtCache.adoptedInboxStmt.all(actorId, turnId, epoch, epoch);
    // An explicit empty claim also overrides stale dispatch metadata.
    if (rows.length) return rows.flatMap(row => row.inbox_seq == null ? [] : [Number(row.inbox_seq)]);
  } catch {
    // Legacy stores may lack the ledger. Only persisted dispatch data can substitute.
  }
  return undefined;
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

export function isDispatchRelevantSyncAction(action: { entity_type?: unknown; entityType?: unknown; op?: unknown; payload?: unknown }): boolean {
  const entity = typeof action.entity_type === 'string' ? action.entity_type : typeof action.entityType === 'string' ? action.entityType : '';
  if (entity === 'worktree_lease') {
    const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
    const payload = action.payload && typeof action.payload === 'object' ? (action.payload as { status?: unknown }) : null;
    const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
    return op === 'delete' || status === 'expired' || status === 'released';
  }
  if (entity !== 'inbox' && entity !== 'actor') return false;
  if (entity === 'inbox' && action.payload && typeof action.payload === 'object') {
    const p = action.payload as { target_actor_id?: unknown; targetActorId?: unknown };
    if ((p.target_actor_id ?? p.targetActorId) === 'user') return false;
  }
  return true;
}

export function normalizeNodeDispatchPolicyInput(
  raw: ResolvedNodeDispatchPolicy | NodeDispatchPolicy | null | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedNodeDispatchPolicy {
  if (!raw) return resolveNodeDispatchPolicy(null, { env });
  const normalized: NodeDispatchPolicy = {
    ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
    ...(raw.fallbackDelayMs !== undefined ? { fallbackDelayMs: raw.fallbackDelayMs } : {}),
    ...(raw.canaryActorKinds !== undefined ? { canaryActorKinds: [...raw.canaryActorKinds] as NodeDispatchCanaryActorKind[] } : {}),
  };
  return resolveNodeDispatchPolicy({ schemaVersion: 1, runtimePolicy: { nodeDispatch: normalized } }, { env });
}
