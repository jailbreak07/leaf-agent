import { stripAmbientProviderApiKeys, turnBillingMode } from '../../platform/src/index.ts';
// Autonomous Control-Plane Node Turn Dispatcher.
// Watches runnable Kernel actors and pushes hygienic `turn.assign` frames over Gateway's
// `/ws/node` WSS bridge in `canary` and `active` modes while doing ZERO work in `off`/`shadow`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { remoteContextAsync } from './remote-cas-context.ts';
import type { StatementSync } from 'node:sqlite';
import {
  DEFAULT_WORKTREE_LEASE_TTL_MS, MIN_WORKTREE_LEASE_TTL_MS, tryLockHostWriteback, canonicalHostRoot,
  findRecoverableKernelRestartRemoteAttemptInDb,
  type BoundaryRequest, type BoundarySpendAccountingItem, type LiveEvent, type RecoverableKernelRestartRemoteAttempt,
  type WorktreeLeaseAcquireResponse, type WorktreeLeaseHeartbeatResponse, type WorktreeLeaseListResponse,
} from '../../kernel/src/index.ts';
import { GIT_SYNC_FEATURE, TURN_BUSY_REASON, readTurnUsage, type NodeHeartbeatFrame, type RemoteTraceEvent, type TurnProgressFrame } from './protocol.ts';
import { cliDispatchBlockCode, cliDispatchBlockReason } from './cli-dispatch.ts';
import { DEFAULT_GRACE_DISCONNECT_MS, isActiveLeaseState, type LeaseTransitionEvent, type TurnLeaseRecord } from './lease-state.ts';
import { isStaleRemoteSessionError, remoteRuntimeId } from './setup/drivers.ts';
import { isValidGitCommitSha } from './git-sync.ts';
import { LazyKernelUdsRpcClient, type KernelRpcFn } from './kernel-bridge.ts';
import { normalizeCliCatalogId } from './scan/cli-models.ts';
import {
  cleanWorktreeHead,
  cleanupDeliverablesBackups,
  cleanupHostUndoBlobs,
  collectHostUndoBlobIds,
  extractInputManifestBlobRefs,
  extractOutputBlobRefs,
  packageGitWorkspace,
  packageWorkspaceAsync,
  prepareDeliverablesApply,
  prepareWorkspaceApply,
  resolveGitCommonDir,
  rollbackHostUndo,
  sweepOrphanHostUndoBlobs,
  touchCasBlob,
  type DeliverablesBinding, type StagedApplyPlan,
  type WorkspaceBinding, type WorkspaceStore,
} from './remote-cas-workspace.ts';
import type { DispatchTurnResult, RegisteredNodeState } from './wss-server.ts';
import {
  DEFAULT_POLICY_STAT_CACHE_MS, PolicyStore, clampSandboxModeWithRolePolicy,
  formatUnsafeRemoteWorkspaceRootMessage, matchUnsafeRemoteWorkspaceRoot,
  normalizePolicyEffort, parseActorWorkspaceBindingJson, redactSecrets,
  resolveActorManagedWorktree, resolveActorRoleModelPolicy, resolveNodeDispatchPolicy, resolvePolicyFilePath,
  type LeafRuntimePolicy, type NodeDispatchPolicy, type ResolvedNodeDispatchPolicy,
} from '../../platform/src/index.ts';
import {
  DEFAULT_SOON_WAKEUP_MS,
  budgetLimits,
  clearLiveActorContextTelemetry,
  getWorkspaceBudgetInFlightCents,
  inboxDeliveryReadySql,
  nonCancelledInboxSqlPredicate,
  queryActorPostCompactMetricsLight,
  queryLiveDbEpoch,
  readDbVersionSnapshot,
  recordLiveActorContextTelemetry,
  releaseWorkspaceBudgetReservation,
  reserveWorkspaceBudget,
  resolveHostDeliverablesDir as resolveRemoteDeliverablesDir,
  resolveSqliteDbFilePath,
  workspaceBudgetBlockDetail,
  workspaceTurnReservationId,
  type DbVersionSnapshot,
  type WorkspaceBudgetBlockDetail,
  type WorkspaceBudgetReserveResult,
} from '../../store/src/index.ts';
import {
  DEFAULT_ACTOR_BACKOFF_BASE_MS, DEFAULT_ACTOR_BACKOFF_MAX_MS, DEFAULT_CROSSING_HB_ACK_MARGIN_MS,
  DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS, DEFAULT_MAX_TRACKED_ACTORS, DEFAULT_NODE_DISPATCH_BATCH_LIMIT,
  DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS, DEFAULT_NODE_DISPATCH_SYNC_POLL_MS, DEFAULT_NODE_DISPATCH_TICK_MS,
  DEFAULT_NODE_GOALS_TURN_MAX_DURATION_MS, DEFAULT_NODE_NACK_COOLDOWN_MS, DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
  MAX_NODE_TURN_MAX_DURATION_MS, MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
  buildActorTurnAssignInput, buildRemainingConcurrencyMap, isActorEngineHalted,
  isActorProviderCircuitOpen, isDispatchRelevantSyncAction, isRuntimeHealthy, isValidActorKind, isValidSha256Hex,
  parseRoutingMetaFromInboxPayload, normalizeNodeDispatchPolicyInput, queryActorPendingRemotePromptFromDb, queryActorTurnTimeoutOptionsFromDb,
  queryAdoptedActorInboxSeqsFromDb, queryClaimedRemoteBatchFromDb, queryRunnableActorsFromDb, resolveActorRoutingPlan, resolveCandidateAgentTypes,
  resolveExpectedRemoteRuntimeId, resolveNodeTurnMaxDurationMs, resolveRemoteNodeTurnTimeoutMs, selectNodePlacement, tightenSandboxMode,
  type DispatchedActorRecord, type DispatchedWorktreeLease, type NodeRuntimeCooldown, type NodeTurnCompleteMeta,
  type NodeTurnDispatchBridge, type NodeTurnDispatcherMetrics, type NodeTurnDispatcherStore,
  type NodeTurnResultRecord, type NodeTurnResultStore, type PendingHostUndo, type PersistedDispatchedTurnMeta,
  type RemoteTurnHistoryEntry, type RemoteWorkerSessionState,
  type RunnableActorCandidate, type RunnableActorCursor, type RunnableQueryStmtCache, type SchedulerStateSnapshot,
} from './node-turn-routing.ts';

export const DEFAULT_NODE_TURN_ACK_TIMEOUT_MS = 30_000;
export const DEFAULT_NODE_TURN_NO_PROGRESS_TIMEOUT_MS = 20 * 60_000;
export const DEFAULT_NODE_TURN_MAX_DURATION_MS = 10_800_000;
export const DEFAULT_CAS_KEEPALIVE_MS = 5 * 60_000;
export const DEFAULT_NODE_DISPATCH_PREPARE_CONCURRENCY = 4;
const NODE_STARTUP_GRACE_MS = 5_000;
const DEFAULT_BUDGET_EXHAUSTED_CACHE_MS = 5_000;
const DEFAULT_BUDGET_EXHAUSTED_BACKOFF_BASE_MS = 500;
const DEFAULT_BUDGET_EXHAUSTED_BACKOFF_MAX_MS = 5_000;
const MAX_CAS_REF_CACHE_ENTRIES = 512;
const MAX_REMOTE_SESSION_HISTORY_TURNS = 8;
const MAX_REMOTE_SESSION_TEXT_CHARS = 2_048;
const MAX_REMOTE_PROGRESS_TAIL_ENTRIES = 20;
const MAX_REMOTE_PROGRESS_TAIL_BYTES = 4_096;
const MAX_REMOTE_ERROR_DIAGNOSTICS_CHARS = 4_096;
const MAX_NODE_REPO_SYNCED_ENTRIES = 256;
const MAX_NODE_REPO_COMMITS_PER_ENTRY = 16;
const MAX_REMOTE_PERSISTED_STEPS = 200;
const MAX_REMOTE_PERSISTED_STEP_TEXT_CHARS = 8_192;
const MAX_REMOTE_PERSISTED_STEP_DETAIL_CHARS = 1_024;
const REMOTE_WORKSPACE_ABS_RE = /[^\s"'`]*\/remote-workspaces\/[^/\s"'`]+\/workspace(?:\/([^\s"'`]*))?/g;
const DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS = 15_000;
const DEFAULT_SYSTEM_WAKE_RECONNECT_GRACE_MS = 90_000;
const DEFAULT_DISK_FULL_NODE_COOLDOWN_MS = 60_000;
const NATIVE_DATE_NOW = Date.now;
const REMOTE_DISK_FULL_ERROR_RE = /\b(?:ENOSPC|EDQUOT|disk_full)\b|no space left on device|disk quota exceeded/i;

interface ReopenedLeaseAwareWssServer {
  readonly onReopenedLeaseTransition?: (listener: (event: LeaseTransitionEvent) => void) => () => void;
  readonly listReopenedActiveLeases?: (nodeId?: string) => TurnLeaseRecord[];
}

function isRemoteDiskFullError(error: string | undefined): boolean {
  return typeof error === 'string' && REMOTE_DISK_FULL_ERROR_RE.test(error);
}

const RECOVERABLE_REMOTE_COMPLETION_SOURCES = new Set([
  'kernel_restart',
  'turn_lease_expired',
  'runner_disconnect',
  'runner_drain',
]);

const RECOVERABLE_REMOTE_COMPLETION_REASONS = new Set([
  'kernel_restart_mid_turn',
  'kernel_restart_orphan_sweep',
  'turn_lease_expired_mid_turn',
  'runner_disconnected_mid_turn',
  'runner_disconnected_during_drain',
  'node_disconnected',
  'turn_timeout',
  'turn_ack_timeout',
  'claim_grace_pruned',
  'adopted_lease_missing',
  'adopted_already_cancelled',
  'kernel_attempt_interrupted',
  'turn_attempt_interrupted',
  'kernel_turn_inactive',
  'kernel_turn_not_owned',
  'kernel_turn_turn_not_owned',
  'kernel_turn_lease_expired',
  'kernel_turn_attempt_already_settled',
  'kernel_reconcile:lease_expired',
  'kernel_reconcile:already_cancelled',
  'kernel_reconcile:unknown_turn',
  'actor_idle:kernel_restart',
  'actor_idle:turn_lease_expired',
  'actor_idle:runner_disconnect',
  'actor_idle:runner_drain',
]);

function isRecoverableRemoteAttemptInterruption(recoverySource: unknown, failureReason: unknown): boolean {
  const src = typeof recoverySource === 'string' ? recoverySource.trim() : '';
  if (src !== '' && !RECOVERABLE_REMOTE_COMPLETION_SOURCES.has(src)) return false;
  const reason = typeof failureReason === 'string' ? failureReason.trim() : '';
  if (!reason) return false;
  return RECOVERABLE_REMOTE_COMPLETION_REASONS.has(reason) || reason.startsWith('worktree_lease_');
}

export {
  DEFAULT_ACTOR_BACKOFF_BASE_MS, DEFAULT_ACTOR_BACKOFF_MAX_MS, DEFAULT_CROSSING_HB_ACK_MARGIN_MS,
  DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS, DEFAULT_MAX_TRACKED_ACTORS, DEFAULT_NODE_DISPATCH_BATCH_LIMIT,
  DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS, DEFAULT_NODE_DISPATCH_SYNC_POLL_MS, DEFAULT_NODE_DISPATCH_TICK_MS,
  DEFAULT_NODE_GOALS_TURN_MAX_DURATION_MS, DEFAULT_NODE_NACK_COOLDOWN_MS, DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
  MAX_NODE_TURN_MAX_DURATION_MS, MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
  buildActorTurnAssignInput, resolveActorRoutingPlan, resolveCandidateAgentTypes, resolveNodeTurnMaxDurationMs,
  resolveRemoteNodeTurnTimeoutMs,
  type DispatchedActorRecord, type NodeTurnCompleteMeta, type NodeTurnDispatchBridge,
  type NodeTurnDispatcherMetrics, type NodeTurnDispatcherStore, type NodeTurnResultRecord,
  type NodeTurnResultStore, type PersistedDispatchedTurnMeta, type RemoteTurnHistoryEntry,
  type RemoteWorkerSessionState, type RunnableActorCandidate, type SchedulerStateSnapshot,
};

interface PendingTurnRelease {
  request: {
    op: 'turn.release';
    actorId: string;
    turnId: string;
    leaseEpoch: number;
    outcome: 'released' | 'failed' | 'interrupted';
    failureReason?: string;
  };
  inFlight: Promise<void> | null;
  failures: number;
  retryAt: number;
}

export interface GatewayNodeTurnDispatcherOptions {
  readonly workspaceStore?: WorkspaceStore;
  readonly putInputManifest?: (data: Buffer) => string | Promise<string>;
  readonly nodeBridge: NodeTurnDispatchBridge; readonly store?: NodeTurnDispatcherStore;
  readonly kernelSocketPath?: string; readonly kernelRequest?: KernelRpcFn;
  readonly commitBoundary?: (boundary: BoundaryRequest) => Promise<unknown>;
  readonly drainInbox?: (seqs: number[], ownerActorId: string) => Promise<unknown>;
  readonly getSchedulerState?: () => Promise<SchedulerStateSnapshot> | SchedulerStateSnapshot;
  readonly listRunnable?: (input: { now: number; limit: number; soonWakeupMs: number }) => Promise<readonly RunnableActorCandidate[]> | readonly RunnableActorCandidate[];
  readonly policyStore?: PolicyStore; readonly policyFilePath?: string;
  readonly getNodeDispatchPolicy?: () => ResolvedNodeDispatchPolicy | NodeDispatchPolicy | null | undefined;
  readonly getPolicyDocument?: () => LeafRuntimePolicy | null | undefined;
  readonly getSettings?: () => Record<string, unknown> | null | undefined;
  readonly policyStatCacheMs?: number; readonly tickMs?: number; readonly syncPollMs?: number;
  readonly claimGraceMs?: number; readonly baseBackoffMs?: number; readonly maxBackoffMs?: number;
  readonly nackCooldownMs?: number; readonly crossingHeartbeatAckMarginMs?: number;
  readonly crossingHeartbeatUnackedMarginMs?: number; readonly soonWakeupMs?: number;
  readonly batchLimit?: number; readonly maxTrackedActors?: number; readonly now?: () => number;
  readonly dispatchPrepareConcurrency?: number;
  readonly worktreeLeaseTtlMs?: number; readonly worktreeLeaseHeartbeatMs?: number;
  readonly casKeepaliveMs?: number;
  readonly ackTimeoutMs?: number; readonly maxTurnDurationMs?: number;
  readonly remoteNoProgressTimeoutMs?: number;
  readonly goalsMaxTurnDurationMs?: number;
  readonly remoteTurnTimeoutMs?: number;
  readonly turnResultStore?: NodeTurnResultStore;
  readonly maxStoredTurnResults?: number;
  readonly onTurnResult?: (result: NodeTurnResultRecord) => void;
  readonly onLiveEvent?: (event: LiveEvent) => void;
  readonly generateTurnId?: (actorId: string) => string; readonly log?: (entry: Record<string, unknown>) => void;
  readonly env?: NodeJS.ProcessEnv;
}

type AdoptedTurnInbox = Pick<DispatchedActorRecord,
  'oldestInboxSeq' | 'workspaceBinding' | 'deliverablesBinding' | 'inputManifestSha256' | 'blobRefs' | 'dispatchedInboxSeqs' | 'transportMode'>;

const MAX_WORKTREE_LEASE_HEARTBEAT_MS = 30_000;
const canonicalWorktreeKey = (raw: string): string => {
  const abs = path.resolve(raw);
  try { return fs.realpathSync.native(abs); } catch { return abs; }
};

const TERMINAL_ACTOR_STATUS_SET = new Set(['exited', 'killed', 'closed']);
const CANCELLABLE_ACTOR_STATUS_SET = new Set(['exited', 'killed', 'closed', 'held']);

function resolveDispatchedInboxSeqs(candidate: Pick<RunnableActorCandidate, 'inboxSeqs'>, fallbackSeq: number | null): number[] | undefined {
  const seqSet = new Set<number>();
  if (Array.isArray(candidate.inboxSeqs) && candidate.inboxSeqs.length > 0) {
    for (const raw of candidate.inboxSeqs) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) seqSet.add(Math.trunc(n));
    }
  } else if (fallbackSeq !== null && Number.isFinite(fallbackSeq) && fallbackSeq > 0) {
    seqSet.add(Math.trunc(fallbackSeq));
  }
  return seqSet.size > 0 ? [...seqSet].sort((a, b) => a - b) : undefined;
}

function normalizeTurnResultRecord(input: NodeTurnResultRecord): NodeTurnResultRecord {
  const cleanOutputSha = isValidSha256Hex(input.outputSha256) ? input.outputSha256 : undefined;
  const cleanSessionId =
    typeof input.sessionId === 'string' && input.sessionId.trim().length > 0 && input.sessionId.trim().length <= 256
      ? input.sessionId.trim()
      : undefined;
  const cleanError = typeof input.error === 'string' && input.error.trim().length > 0 ? input.error : undefined;
  const cleanDiagnostics =
    typeof input.diagnostics === 'string' && input.diagnostics.trim().length > 0
      ? redactSecrets(input.diagnostics.trim()).slice(0, MAX_REMOTE_ERROR_DIAGNOSTICS_CHARS)
      : undefined;
  const cleanActorId = typeof input.actorId === 'string' && input.actorId.trim().length > 0 ? input.actorId.trim() : undefined;
  const cleanIssueId = typeof input.issueId === 'string' && input.issueId.trim().length > 0 ? input.issueId.trim() : undefined;
  const cleanNodeId = typeof input.nodeId === 'string' && input.nodeId.trim().length > 0 ? input.nodeId.trim() : undefined;
  const cleanLeaseEpoch =
    typeof input.leaseEpoch === 'number' && Number.isInteger(input.leaseEpoch) && input.leaseEpoch > 0
      ? input.leaseEpoch
      : undefined;
  const cleanSeqs =
    Array.isArray(input.inboxSeqs) && input.inboxSeqs.length > 0
      ? [...new Set(input.inboxSeqs.filter((s) => Number.isFinite(s) && s > 0).map((s) => Math.trunc(s)))].sort((a, b) => a - b)
      : undefined;
  return {
    turnId: input.turnId.trim(),
    ...(input.workspaceBinding ? { workspaceBinding: input.workspaceBinding } : {}),
    ...(input.deliverablesBinding ? { deliverablesBinding: input.deliverablesBinding } : {}),
    ...(cleanActorId !== undefined ? { actorId: cleanActorId } : {}),
    ...(cleanIssueId !== undefined ? { issueId: cleanIssueId } : {}),
    ...(cleanNodeId !== undefined ? { nodeId: cleanNodeId } : {}),
    ...(input.kernelTurnLeaseEpoch && Number.isSafeInteger(input.kernelTurnLeaseEpoch) && input.kernelTurnLeaseEpoch > 0
      ? { kernelTurnLeaseEpoch: input.kernelTurnLeaseEpoch } : {}),
    ...(cleanLeaseEpoch !== undefined ? { leaseEpoch: cleanLeaseEpoch } : {}),
    ...(input.transportMode === 'remote-cas' ? { transportMode: input.transportMode } : {}),
    outcome: input.outcome,
    ...(cleanOutputSha !== undefined ? { outputSha256: cleanOutputSha } : {}),
    ...(cleanSessionId !== undefined ? { sessionId: cleanSessionId } : {}),
    ...(cleanError !== undefined ? { error: cleanError } : {}),
    ...(cleanDiagnostics !== undefined ? { diagnostics: cleanDiagnostics } : {}),
    completedAt: Number.isFinite(input.completedAt) ? Math.floor(input.completedAt) : Date.now(),
    ...(cleanSeqs && cleanSeqs.length > 0 ? { inboxSeqs: cleanSeqs } : {}),
  };
}

interface TurnAttemptStatus {
  readonly state: 'found';
  readonly status: string;
  readonly failureReason: string | null;
  readonly recoverySource: string | null;
  readonly settledAt: number | null;
}

// Kernel groups plain releases, interruptions and superseded attempts
// under already_cancelled. Stops and recovery are terminal fences too.
function isPlainLocalRelease(
  dispatch: Pick<DispatchedActorRecord, 'transportMode' | 'worktreeLease'>,
  attempt: TurnAttemptStatus,
): boolean {
  return dispatch.transportMode !== 'remote-cas' && !dispatch.worktreeLease &&
    attempt.status === 'released' && !attempt.failureReason && !attempt.recoverySource;
}

function withinDisconnectGrace(lease: TurnLeaseRecord, now: number): boolean {
  return lease.state === 'grace_disconnected' && lease.graceExpiresAt !== null && now < lease.graceExpiresAt;
}

// Older local-fs nodes sent the exact capacity reason as a turn error.
function isBusyCompletion(outcome: TurnLeaseRecord['outcome'], error?: string): boolean {
  return (outcome === 'cancelled' && error === TURN_BUSY_REASON) ||
    (outcome === 'error' && error === 'runtime_at_capacity');
}

function remoteSessionKey(actorId: string, issueId?: string): string {
  return `${actorId.trim()}\0${issueId?.trim() ?? ''}`;
}

function nodeRepoSyncKey(nodeId: string, gitCommonDir: string): string {
  return `${nodeId.trim()}\0${gitCommonDir}`;
}

function normalizeRemotePersistedStepPath(raw: string): string {
  return raw.replace(REMOTE_WORKSPACE_ABS_RE, (_m, sub?: string) => (sub ? sub : '.'));
}

function extractSanitizedRemoteSteps(
  output: Record<string, unknown> | null,
  workspaceRoot?: string,
): Array<Record<string, unknown>> {
  if (!output || !Array.isArray(output.steps)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const raw of output.steps) {
    if (out.length >= MAX_REMOTE_PERSISTED_STEPS) break;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const obj = raw as Record<string, unknown>;
    const kind = obj.kind === 'thinking' || obj.kind === 'tool' ? obj.kind : null;
    if (!kind) continue;
    const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? Math.floor(obj.ts) : Date.now();
    const endTs = typeof obj.endTs === 'number' && Number.isFinite(obj.endTs) ? Math.floor(obj.endTs) : undefined;
    const rawStatus = typeof obj.status === 'string' ? obj.status : 'done';
    const status = rawStatus === 'error' || rawStatus === 'running' || rawStatus === 'done' ? rawStatus : 'done';
    if (kind === 'thinking') {
      const text = typeof obj.text === 'string' && obj.text.trim()
        ? redactSecrets(normalizeRemotePersistedStepPath(obj.text)).slice(0, MAX_REMOTE_PERSISTED_STEP_TEXT_CHARS)
        : '';
      if (!text) continue;
      out.push({
        kind: 'thinking',
        text,
        status: status === 'running' ? 'done' : status,
        ts,
        ...(endTs !== undefined ? { endTs } : {}),
      });
      continue;
    }
    const toolName = typeof obj.toolName === 'string' && obj.toolName.trim()
      ? obj.toolName.trim().slice(0, 64)
      : 'tool';
    const detail = typeof obj.detail === 'string' && obj.detail.trim()
      ? redactSecrets(normalizeRemotePersistedStepPath(obj.detail.trim())).slice(0, MAX_REMOTE_PERSISTED_STEP_DETAIL_CHARS)
      : undefined;
    const stepOutput = typeof obj.output === 'string' && obj.output.length > 0
      ? redactSecrets(normalizeRemotePersistedStepPath(obj.output)).slice(0, MAX_REMOTE_PERSISTED_STEP_TEXT_CHARS)
      : undefined;
    const callId = typeof obj.callId === 'string' && obj.callId.trim()
      ? obj.callId.trim().slice(0, 128)
      : undefined;
    const exitCode = typeof obj.exitCode === 'number' && Number.isFinite(obj.exitCode)
      ? Math.trunc(obj.exitCode)
      : undefined;
    let cwd: string | undefined;
    if (typeof obj.cwd === 'string' && obj.cwd.trim()) {
      const normalizedCwd = normalizeRemotePersistedStepPath(obj.cwd.trim()).replaceAll('\\', '/').replace(/^\.\//, '');
      if (!normalizedCwd || normalizedCwd === '.') {
        cwd = workspaceRoot ? '.' : '.';
      } else if (!path.isAbsolute(normalizedCwd) && !/(?:^|\/)\.\.(?:\/|$)/.test(normalizedCwd)) {
        cwd = normalizedCwd.slice(0, 256);
      }
    } else if (workspaceRoot) {
      cwd = '.';
    }
    out.push({
      kind: 'tool',
      toolName,
      ...(detail ? { detail } : {}),
      ...(cwd ? { cwd } : {}),
      ...(stepOutput ? { output: stepOutput } : {}),
      ...(callId ? { callId } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      status: status === 'running' ? 'done' : status,
      ts,
      ...(endTs !== undefined ? { endTs } : {}),
    });
  }
  return out;
}

function sanitizeHistoryText(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const clean = redactSecrets(trimmed);
  return clean.length > MAX_REMOTE_SESSION_TEXT_CHARS ? clean.slice(0, MAX_REMOTE_SESSION_TEXT_CHARS) : clean;
}

function isTurnNotOwnedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'TURN_NOT_OWNED' || code === 'ATTEMPT_ALREADY_SETTLED') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /TURN_NOT_OWNED|ATTEMPT_ALREADY_SETTLED|is not the active lease|lease expired|is already terminal \(status=/i.test(msg);
}

function formatDiagnosticSection(label: string, raw: unknown, maxChars = 1_500): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const clean = redactSecrets(trimmed);
  const bounded = clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean;
  return `[${label}]\n${bounded}`;
}

function cloneTurnResultRecord(rec: NodeTurnResultRecord): NodeTurnResultRecord {
  const { workspaceBinding, deliverablesBinding: _deliverablesBinding, kernelTurnLeaseEpoch: _epoch, ...result } = rec;
  return {
    ...result,
    ...(workspaceBinding?.workspaceTruncation ? { workspaceTruncation: { ...workspaceBinding.workspaceTruncation } } : {}),
    ...(rec.inboxSeqs ? { inboxSeqs: [...rec.inboxSeqs] } : {}),
  };
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function extractPrunableActorIdFromSyncAction(action: {
  entity_type?: unknown; entityType?: unknown; entity_id?: unknown; entityId?: unknown; op?: unknown; payload?: unknown;
}): string | null {
  const entity = typeof action.entity_type === 'string' ? action.entity_type : typeof action.entityType === 'string' ? action.entityType : '';
  if (entity !== 'actor') return null;
  const payload = action.payload && typeof action.payload === 'object' ? (action.payload as Record<string, unknown>) : null;
  const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
  const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
  if (op !== 'delete' && !TERMINAL_ACTOR_STATUS_SET.has(status)) return null;
  const rawId =
    typeof action.entity_id === 'string' ? action.entity_id
      : typeof action.entityId === 'string' ? action.entityId
        : typeof payload?.id === 'string' ? payload.id
          : '';
  const trimmed = rawId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

interface ActorBackoffState { readonly attempts: number; readonly cooldownUntil: number; readonly lastOldestInboxSeq: number | null; }
interface PendingWorkspaceCleanup {
  readonly actorId: string;
  readonly issueId?: string;
  readonly reason: string;
  readonly queuedAt: number;
}

const defaultLog = (entry: Record<string, unknown>): void => {
  try { process.stderr.write(`${JSON.stringify(entry)}\n`); } catch { /* ignore stderr errors */ }
};
const parsePositiveInt = (raw: string | undefined, fallback: number, min: number): number => {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
};

const MAX_RECONCILED_NODE_WAKE_EPOCH_ENTRIES = 1024;
const MAX_REOPENED_CANCELLED_TURN_IDS = 1024;
const MAX_BUDGET_BLOCKED_NOTIFIED_ENTRIES = 1024;

function setBoundedMapLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addBoundedSetFifo<V>(set: Set<V>, value: V, maxSize: number): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export class GatewayNodeTurnDispatcher {
  private readonly nodeBridge: NodeTurnDispatchBridge; private readonly store?: NodeTurnDispatcherStore;
  private readonly customGetSchedulerState?: () => Promise<SchedulerStateSnapshot> | SchedulerStateSnapshot;
  private readonly workspaceStore?: WorkspaceStore;
  private readonly putInputManifest?: GatewayNodeTurnDispatcherOptions['putInputManifest'];
  private readonly customListRunnable?: GatewayNodeTurnDispatcherOptions['listRunnable'];
  private readonly rpcFn: KernelRpcFn | null; private readonly ownedRpcClient: LazyKernelUdsRpcClient | null;
  private readonly commitBoundary?: (boundary: BoundaryRequest) => Promise<unknown>;
  private readonly customDrainInbox?: (seqs: number[], ownerActorId: string) => Promise<unknown>;
  private readonly policyStore: PolicyStore; private readonly env: NodeJS.ProcessEnv;
  private readonly hasExplicitPolicySource: boolean;
  private readonly getNodeDispatchPolicy?: GatewayNodeTurnDispatcherOptions['getNodeDispatchPolicy'];
  private readonly getPolicyDocument?: GatewayNodeTurnDispatcherOptions['getPolicyDocument'];
  private readonly getSettings: NonNullable<GatewayNodeTurnDispatcherOptions['getSettings']>;
  private readonly tickMs: number; private readonly syncPollMs: number; private readonly claimGraceMs: number;
  private readonly baseBackoffMs: number; private readonly maxBackoffMs: number; private readonly nackCooldownMs: number;
  private readonly crossingHbAckMarginMs: number; private readonly crossingHbUnackedMarginMs: number;
  private readonly soonWakeupMs: number; private readonly batchLimit: number; private readonly maxTrackedActors: number;
  private readonly dispatchPrepareConcurrency: number;
  private readonly worktreeLeaseTtlMs: number; private readonly worktreeLeaseHeartbeatMs: number;
  private readonly casKeepaliveMs: number;
  private readonly ackTimeoutMs: number; private readonly maxTurnDurationMs: number;
  private readonly remoteNoProgressTimeoutMs: number;
  private readonly goalsMaxTurnDurationMs: number;
  private readonly remoteTurnTimeoutMs: number;
  private readonly hasCustomNow: boolean;
  private readonly now: () => number; private readonly generateTurnId: (actorId: string) => string;
  private readonly log: (entry: Record<string, unknown>) => void;
  private readonly turnResultStore?: NodeTurnResultStore;
  private readonly onTurnResult?: (result: NodeTurnResultRecord) => void;
  private readonly onLiveEvent?: (event: LiveEvent) => void;
  private readonly maxStoredTurnResults: number;
  private readonly stmtCache: RunnableQueryStmtCache = { runnableStmt: null, inboxMetaStmt: null, initialized: false };
  private readonly runnableCursor: RunnableActorCursor = {};
  private readonly placementGrace = new Map<string, { seq: number; since: number }>();
  private readonly revokedNodes = new Set<string>();
  private offlineCheck: ReturnType<typeof setTimeout> | null = null;
  private stmtInboxUndrained: StatementSync | null = null;
  private stmtTurnAttemptStatus: StatementSync | null = null;
  private turnAttemptStatusPrepared = false;
  private stmtActiveTurnAttempt: StatementSync | null = null;
  private activeTurnAttemptPrepared = false;
  private stmtLatestTurnAttempt: StatementSync | null = null;
  private latestTurnAttemptPrepared = false;
  private stmtRunningTurnAttemptByTurnId: StatementSync | null = null;
  private runningTurnAttemptByTurnIdPrepared = false;
  private stmtTurnAttemptLimitsByTurnId: StatementSync | null = null;
  private turnAttemptLimitsByTurnIdPrepared = false;
  private stmtTurnAttemptLimitsByInboxSeq: StatementSync | null = null;
  private turnAttemptLimitsByInboxSeqPrepared = false;
  private stmtWorktreeLeaseStatus: StatementSync | null = null;
  private worktreeLeaseStatusPrepared = false;
  private readonly dispatchedByActor = new Map<string, DispatchedActorRecord>();
  // Generic remote-cas runtimes advertise agentType="default". Keep the
  // resolved CLI separately so cliMaxConcurrent still accounts for them after
  // a later cleanup/reconciliation pass.
  private readonly resolvedCliIdByActor = new Map<string, string | null>();
  private readonly skipBackoffCancelTurns = new Set<string>();
  private readonly kernelTurnLeases = new Map<string, { actorId: string; leaseEpoch: number; receiptEpoch?: number }>();
  private readonly turnResultsById = new Map<string, NodeTurnResultRecord>();
  private readonly settledTurnIds = new Map<string, number>();
  private readonly reopenedCancelledTurnIds = new Set<string>();
  private readonly terminalDiskFullTurns = new Set<string>();
  private readonly drainingActors = new Set<string>();
  private readonly inFlightDrains = new Set<Promise<void>>();
  private readonly inFlightLeaseOps = new Set<Promise<void>>();
  private readonly pendingTurnReleases = new Map<string, PendingTurnRelease>();
  private readonly pendingWorktreeReleases = new Map<string, Set<Promise<void>>>();
  private readonly adoptingNodePromises = new Map<string, Promise<void>>();
  private readonly adoptingNodeTurnIds = new Map<string, Set<string>>();
  private readonly adoptingNodeRecheck = new Set<string>();
  private readonly adoptionRetries = new Map<string, NodeJS.Timeout>();
  private readonly leaseHeartbeatTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly leaseHeartbeatInFlight = new Set<string>();
  private readonly blockedActorsByWorktree = new Map<string, Set<string>>();
  private readonly actorByTurnId = new Map<string, string>();
  private readonly stickyNodeByActor = new Map<string, string>();
  private readonly remoteSessions = new Map<string, RemoteWorkerSessionState>();
  private readonly remoteSessionKeysByActor = new Map<string, Set<string>>();
  /** Cross-session verified commits per `(nodeId, gitCommonDir)` (newest-first, bounded LRU). */
  private readonly nodeRepoSyncedCommits = new Map<string, string[]>();
  private readonly gitCommonDirByTurnId = new Map<string, string>();
  private readonly gitCommonDirByRoot = new Map<string, string>();
  private readonly pendingWorkspaceCleanups = new Map<string, Map<string, PendingWorkspaceCleanup>>();
  private readonly actorBackoff = new Map<string, ActorBackoffState>();
  private readonly busyUntil = new Map<string, number>();
  private readonly lastOkSeqByActor = new Map<string, number>();
  private readonly budgetBlockedNotified = new Map<string, string>();
  // Only pending dispatches need explicit cancellation. A bound reservation
  // belongs to the Kernel turn lease, even if this Gateway disconnects.
  private readonly pendingBudgetTurns = new Map<string, string>();
  private budgetExhaustedCache: {
    readonly detail: WorkspaceBudgetBlockDetail;
    readonly dailyBudgetCents: number | null;
    readonly monthlyBudgetCents: number | null;
    readonly inFlightCents: number;
    readonly checkedAt: number;
    readonly expiresAt: number;
    readonly dbVersion: DbVersionSnapshot | null;
  } | null = null;
  private budgetExhaustedIdleBackoff: {
    readonly dailyBudgetCents: number | null;
    readonly monthlyBudgetCents: number | null;
    readonly inFlightCents: number;
    readonly dbVersion: DbVersionSnapshot;
    readonly connectedNodesKey: string;
    readonly policyMode: string;
    readonly policyDoc: LeafRuntimePolicy | null;
    readonly resetAt: number;
    readonly until: number;
    readonly streak: number;
  } | null = null;
  private readonly nodeRuntimeNackCooldown = new Map<string, NodeRuntimeCooldown>();
  private readonly delayedWakeTimers = new Set<ReturnType<typeof setTimeout>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private casKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastCasKeepaliveAt = -Infinity;
  private readonly casManifestRefsCache = new Map<string, readonly string[]>();
  private readonly casOutputRefsCache = new Map<string, readonly string[]>();
  private syncCursor = 0; private lastSyncDv = -1;
  private lastDbEpoch: string | null = null;
  private unsubscribeLease: (() => void) | null = null;
  private unsubscribeReopenedLease: (() => void) | null = null;
  private lastLiveWallClockAt: number | null = null;
  private lastLiveMonotonicNs: bigint | null = null;
  private wakeGraceUntil = 0;
  private wakeEpoch = 0;
  private readonly reconciledNodeWakeEpoch = new Map<string, number>();
  private running = false; private stopping = false; private tickInFlight = false; private reschedulePending = false;
  private inFlightTickPromise: Promise<number> | null = null;
  private dispatchedCount = 0; private skippedCount = 0; private failedDispatchCount = 0;
  private lastDispatchedAt: number | null = null; private lastError: string | null = null;

  constructor(opts: GatewayNodeTurnDispatcherOptions) {
    this.workspaceStore = opts.workspaceStore;
    this.putInputManifest = opts.putInputManifest;
    this.nodeBridge = opts.nodeBridge; this.store = opts.store;
    this.stmtCache.tracesDir = opts.store?.tracesDir;
    this.customGetSchedulerState = opts.getSchedulerState; this.customListRunnable = opts.listRunnable;
    this.env = opts.env ?? process.env; this.getNodeDispatchPolicy = opts.getNodeDispatchPolicy;
    this.getPolicyDocument = opts.getPolicyDocument;
    this.getSettings = opts.getSettings ?? (() => this.store?.getSettings?.());
    this.hasCustomNow = typeof opts.now === 'function';
    this.now = opts.now ?? (() => Date.now());
    this.commitBoundary = opts.commitBoundary;
    this.customDrainInbox = opts.drainInbox;
    this.tickMs = Math.max(20, Math.floor(opts.tickMs ?? DEFAULT_NODE_DISPATCH_TICK_MS));
    this.syncPollMs = Math.max(15, Math.floor(opts.syncPollMs ?? DEFAULT_NODE_DISPATCH_SYNC_POLL_MS));
    this.claimGraceMs = Math.max(0, Math.floor(opts.claimGraceMs ?? DEFAULT_NODE_DISPATCH_CLAIM_GRACE_MS));
    this.baseBackoffMs = Math.max(10, Math.floor(opts.baseBackoffMs ?? DEFAULT_ACTOR_BACKOFF_BASE_MS));
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Math.floor(opts.maxBackoffMs ?? DEFAULT_ACTOR_BACKOFF_MAX_MS));
    this.nackCooldownMs = Math.max(10, Math.floor(opts.nackCooldownMs ?? DEFAULT_NODE_NACK_COOLDOWN_MS));
    this.crossingHbAckMarginMs = Math.max(0, Math.floor(opts.crossingHeartbeatAckMarginMs ?? DEFAULT_CROSSING_HB_ACK_MARGIN_MS));
    this.crossingHbUnackedMarginMs = Math.max(0, Math.floor(opts.crossingHeartbeatUnackedMarginMs ?? DEFAULT_CROSSING_HB_UNACKED_MARGIN_MS));
    this.soonWakeupMs = Math.max(0, Math.floor(opts.soonWakeupMs ?? parsePositiveInt(this.env.LEAF_SOON_WAKEUP_MS, DEFAULT_SOON_WAKEUP_MS, 1)));
    this.batchLimit = Math.max(1, Math.min(256, Math.floor(opts.batchLimit ?? DEFAULT_NODE_DISPATCH_BATCH_LIMIT)));
    this.maxTrackedActors = Math.max(1, Math.floor(opts.maxTrackedActors ?? DEFAULT_MAX_TRACKED_ACTORS));
    this.dispatchPrepareConcurrency = Math.max(
      1,
      Math.min(
        16,
        Math.floor(
          opts.dispatchPrepareConcurrency ??
            parsePositiveInt(
              this.env.LEAF_NODE_DISPATCH_PREPARE_CONCURRENCY,
              DEFAULT_NODE_DISPATCH_PREPARE_CONCURRENCY,
              1,
            ),
        ),
      ),
    );
    this.worktreeLeaseTtlMs = Math.max(
      MIN_WORKTREE_LEASE_TTL_MS,
      Math.floor(opts.worktreeLeaseTtlMs ?? DEFAULT_WORKTREE_LEASE_TTL_MS),
    );
    const defaultHbMs = Math.max(50, Math.min(Math.floor(this.worktreeLeaseTtlMs / 3), MAX_WORKTREE_LEASE_HEARTBEAT_MS));
    this.worktreeLeaseHeartbeatMs = Math.max(25, Math.floor(opts.worktreeLeaseHeartbeatMs ?? defaultHbMs));
    this.casKeepaliveMs = Math.max(
      25,
      Math.floor(opts.casKeepaliveMs ?? parsePositiveInt(this.env.LEAF_NODE_CAS_KEEPALIVE_MS, DEFAULT_CAS_KEEPALIVE_MS, 25)),
    );
    this.ackTimeoutMs = Math.max(
      0,
      Math.floor(opts.ackTimeoutMs ?? parsePositiveInt(this.env.LEAF_NODE_TURN_ACK_TIMEOUT_MS, DEFAULT_NODE_TURN_ACK_TIMEOUT_MS, 0)),
    );
    this.maxTurnDurationMs = Math.max(
      0,
      Math.floor(opts.maxTurnDurationMs ?? parsePositiveInt(this.env.LEAF_NODE_TURN_MAX_DURATION_MS, DEFAULT_NODE_TURN_MAX_DURATION_MS, 0)),
    );
    this.remoteNoProgressTimeoutMs = Math.max(
      0,
      Math.floor(
        opts.remoteNoProgressTimeoutMs ??
          parsePositiveInt(this.env.LEAF_REMOTE_TURN_NO_PROGRESS_TIMEOUT_MS, DEFAULT_NODE_TURN_NO_PROGRESS_TIMEOUT_MS, 0),
      ),
    );
    const rawEnvGoalsMax =
      this.env.LEAF_NODE_GOALS_TURN_MAX_DURATION_MS?.trim() || this.env.LEAF_GOALS_TURN_HARD_TIMEOUT_MS?.trim();
    const envGoalsMaxMs = parsePositiveInt(rawEnvGoalsMax, DEFAULT_NODE_GOALS_TURN_MAX_DURATION_MS, 1);
    this.goalsMaxTurnDurationMs = Math.max(
      this.maxTurnDurationMs,
      Math.floor(opts.goalsMaxTurnDurationMs ?? envGoalsMaxMs),
    );
    const envRemoteTurnTimeoutMs = parsePositiveInt(
      this.env.LEAF_NODE_REMOTE_TURN_TIMEOUT_MS,
      DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
      1,
    );
    this.remoteTurnTimeoutMs = Math.max(
      1,
      Math.min(
        MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
        Math.floor(opts.remoteTurnTimeoutMs ?? envRemoteTurnTimeoutMs),
      ),
    );
    this.generateTurnId = opts.generateTurnId ?? (() => `gw-turn-${crypto.randomUUID()}`);
    this.log = opts.log ?? defaultLog;
    this.turnResultStore = opts.turnResultStore;
    this.onTurnResult = opts.onTurnResult;
    this.onLiveEvent = opts.onLiveEvent;
    this.maxStoredTurnResults = Math.max(1, Math.floor(opts.maxStoredTurnResults ?? this.maxTrackedActors));
    this.hasExplicitPolicySource = Boolean(
      opts.policyStore ||
      opts.policyFilePath?.trim() ||
      opts.env?.LEAF_POLICY_FILE?.trim() ||
      opts.env?.LEAF_DATA_DIR?.trim() ||
      opts.env?.LEAF_STATE_DB?.trim(),
    );
    this.policyStore = opts.policyStore ?? new PolicyStore({
      policyFilePath: resolvePolicyFilePath({ policyFilePath: opts.policyFilePath, env: this.env }),
      env: this.env, statCacheTtlMs: opts.policyStatCacheMs ?? DEFAULT_POLICY_STAT_CACHE_MS, now: this.now,
    });
    if (opts.kernelRequest) { this.rpcFn = opts.kernelRequest; this.ownedRpcClient = null; }
    else if (opts.kernelSocketPath?.trim()) {
      this.ownedRpcClient = new LazyKernelUdsRpcClient(opts.kernelSocketPath.trim(), undefined, undefined, { env: this.env });
      this.rpcFn = this.ownedRpcClient.request.bind(this.ownedRpcClient);
    } else { this.rpcFn = null; this.ownedRpcClient = null; }
  }

  private resolveCurrentPolicyDoc(): LeafRuntimePolicy | null {
    if (this.getPolicyDocument) return this.getPolicyDocument() ?? null;
    if (this.getNodeDispatchPolicy && !this.hasExplicitPolicySource) return null;
    return this.policyStore.getSnapshot().policy;
  }

  resolvePolicy(): ResolvedNodeDispatchPolicy {
    if (this.getNodeDispatchPolicy) return normalizeNodeDispatchPolicyInput(this.getNodeDispatchPolicy(), this.env);
    return resolveNodeDispatchPolicy(this.policyStore.getSnapshot().policy, { env: this.env });
  }

  private hasWorkForTickTimer(): boolean {
    if (!this.running || this.stopping) return false;
    if (this.pendingTurnReleases.size || this.pendingDrains.size || this.dispatchedByActor.size) return true;
    if (this.nodeBridge.connectedNodeIds().length === 0) return false;
    return this.resolvePolicy().mode !== 'off';
  }

  private hasWorkForSyncTimer(): boolean {
    if (!this.running || this.stopping || !this.store?.getDataVersion || !this.store?.getSync) return false;
    if (this.dispatchedByActor.size > 0) return true;
    if (this.nodeBridge.connectedNodeIds().length === 0) return false;
    const mode = this.resolvePolicy().mode;
    return mode !== 'off' && mode !== 'shadow';
  }

  private syncPollingTimers(): void {
    // Keep the normal tick and sync polls stopped with zero connections. A
    // sparse safety check covers new pinned work even with no live WS events.
    const checkOffline = this.running && !this.stopping && this.rpcFn && this.store?.db &&
      !this.nodeBridge.connectedNodeIds().length && this.workerDispatchEnabled();
    if (checkOffline && !this.offlineCheck) {
      this.offlineCheck = setTimeout(() => {
        this.offlineCheck = null;
        if (this.running && !this.stopping) void this.tickOnce();
      }, NODE_STARTUP_GRACE_MS);
      this.offlineCheck.unref();
    } else if (!checkOffline && this.offlineCheck) {
      clearTimeout(this.offlineCheck);
      this.offlineCheck = null;
    }
    const needTick = this.hasWorkForTickTimer();
    if (needTick && !this.timer) {
      this.timer = setInterval(() => {
        if (!this.running) return;
        if (this.pendingDrains.size) {
          this.maybeRefreshActiveRemoteCasBlobs(this.now());
          this.resumeDrains();
        }
        if (!this.hasWorkForTickTimer()) {
          this.syncPollingTimers();
          return;
        }
        if (!this.pendingTurnReleases.size && !this.dispatchedByActor.size && !this.nodeBridge.connectedNodeIds().length) return;
        if (this.shouldSkipTimerTickDueToBudgetExhaustion()) return;
        void this.tickOnce();
      }, this.tickMs);
      this.timer.unref?.();
    } else if (!needTick && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    const needSync = this.hasWorkForSyncTimer();
    if (needSync && !this.syncTimer) {
      this.lastSyncDv = -1;
      this.syncTimer = setInterval(() => this.pollSyncActions(), this.syncPollMs);
      this.syncTimer.unref?.();
    } else if (!needSync && this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  start(): void {
    if (this.running) return;
    this.stopping = false; this.running = true;
    const leaseMachine = this.nodeBridge.wssServer?.leaseMachine;
    if (leaseMachine && !this.unsubscribeLease) this.unsubscribeLease = leaseMachine.onTransition((ev) => this.handleLeaseTransition(ev));
    const reopenedWss = this.nodeBridge.wssServer as (typeof this.nodeBridge.wssServer & ReopenedLeaseAwareWssServer) | undefined;
    if (reopenedWss?.onReopenedLeaseTransition && !this.unsubscribeReopenedLease) {
      this.unsubscribeReopenedLease = reopenedWss.onReopenedLeaseTransition((ev) => this.handleLeaseTransition(ev));
    }
    if (this.store?.db && (this.commitBoundary || this.customDrainInbox || this.rpcFn)) {
      for (const receipt of this.turnResultStore?.pendingDrains?.() ?? []) {
        const saved = normalizeTurnResultRecord(receipt);
        if (saved.transportMode !== 'remote-cas' || saved.outcome === 'cancelled') continue;
        // Older versions saved only the node lease. A later execution may
        // reuse the turn ID, so never assign its epoch to an old receipt.
        if (!saved.actorId || !saved.kernelTurnLeaseEpoch) {
          this.turnResultStore?.quarantineDrain?.(saved);
          this.log({ event: 'gateway.node_turn_dispatcher.remote_cas_drain_quarantined',
            level: 'warn', ts: this.now(), turnId: saved.turnId, reason: 'missing_execution_epoch' });
          continue;
        }
        const { actorId, turnId, kernelTurnLeaseEpoch } = saved;
        const claimed = queryAdoptedActorInboxSeqsFromDb(this.store.db, this.stmtCache, actorId, turnId, kernelTurnLeaseEpoch);
        const record = claimed ? normalizeTurnResultRecord({ ...saved, inboxSeqs: claimed }) : saved;
        const result = this.readPersistedTurnResult(turnId);
        if (!result || (claimed && result.kernelTurnLeaseEpoch === kernelTurnLeaseEpoch &&
            result.inboxSeqs?.join() !== record.inboxSeqs?.join())) {
          const corrected = result ? { ...result, inboxSeqs: record.inboxSeqs } : record;
          setBoundedLru(this.turnResultsById, turnId, corrected, this.maxStoredTurnResults);
          this.persistTurnResult(corrected);
        }
        this.ensureKernelTurnLeaseTracked(actorId, turnId, kernelTurnLeaseEpoch);
        setBoundedLru(this.settledTurnIds, turnId, this.now(), this.maxTrackedActors);
        this.pendingDrains.set(turnId, record);
      }
      if (this.pendingDrains.size > 0) this.touchActiveRemoteCasBlobs(this.now());
      this.resumeDrains();
    }
    if (this.workspaceStore?.cas) {
      this.trackLeaseOp(this.sweepOrphanUndoBlobs());
      this.casKeepaliveTimer = setInterval(() => {
        if (!this.running || this.stopping) return;
        if (this.dispatchedByActor.size === 0 && this.pendingDrains.size === 0) return;
        this.touchActiveRemoteCasBlobs(this.now());
      }, this.casKeepaliveMs);
      this.casKeepaliveTimer.unref?.();
    }
    if (this.store?.getDataVersion && this.store?.getSync) {
      try { this.syncCursor = this.store.getLatestSyncSeq?.() ?? 0; this.lastSyncDv = this.store.getDataVersion(); } catch { /* ignore */ }
    }
    this.lastDbEpoch = this.readStoreDbEpoch();
    this.syncPollingTimers();
    if (this.nodeBridge.connectedNodeIds().length > 0) {
      let adopting = false;
      for (const nodeId of this.nodeBridge.connectedNodeIds()) {
        this.flushPendingWorkspaceCleanups(nodeId);
        if (this.adoptUntrackedNodeWorktreeLeases(nodeId, { wakeOnDone: true })) adopting = true;
      }
      if (!adopting) this.wake();
    } else if (this.offlineCheck) this.wake();
  }

  async stop(): Promise<void> {
    this.running = false; this.stopping = true; this.reschedulePending = false;
    if (this.offlineCheck) clearTimeout(this.offlineCheck);
    this.offlineCheck = null;
    this.adoptingNodeRecheck.clear();
    for (const timer of this.adoptionRetries.values()) clearTimeout(timer);
    this.adoptionRetries.clear();
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    if (this.casKeepaliveTimer) { clearInterval(this.casKeepaliveTimer); this.casKeepaliveTimer = null; }
    for (const t of this.delayedWakeTimers) clearTimeout(t);
    this.delayedWakeTimers.clear();
    for (const t of this.leaseHeartbeatTimers.values()) clearInterval(t);
    this.leaseHeartbeatTimers.clear();
    this.leaseHeartbeatInFlight.clear();
    if (this.unsubscribeLease) { this.unsubscribeLease(); this.unsubscribeLease = null; }
    if (this.unsubscribeReopenedLease) { this.unsubscribeReopenedLease(); this.unsubscribeReopenedLease = null; }
    if (this.inFlightTickPromise) { try { await this.inFlightTickPromise; } catch { /* ignore */ } }
    if (this.inFlightDrains.size > 0) { await Promise.allSettled([...this.inFlightDrains]); }
    if (this.inFlightLeaseOps.size > 0) { await Promise.allSettled([...this.inFlightLeaseOps]); }
    for (const turnId of this.pendingBudgetTurns.keys()) this.releaseTurnBudgetReservation(turnId);
    if (this.inFlightLeaseOps.size > 0) { await Promise.allSettled([...this.inFlightLeaseOps]); }
    this.invalidateBudgetExhaustedState();
    this.reopenedCancelledTurnIds.clear();
    this.reconciledNodeWakeEpoch.clear();
    this.budgetBlockedNotified.clear();
    if (this.ownedRpcClient) await this.ownedRpcClient.close().catch(() => {});
  }

  notifySystemWake(sleepMs: number, now = this.now()): { shiftedTurns: number; graceUntil: number } {
    const cleanSleepMs = Number.isFinite(sleepMs) ? Math.max(0, Math.floor(sleepMs)) : 0;
    const graceUntil = Math.max(this.wakeGraceUntil, now + DEFAULT_SYSTEM_WAKE_RECONNECT_GRACE_MS);
    if (cleanSleepMs <= 0) {
      return { shiftedTurns: 0, graceUntil: Math.max(this.wakeGraceUntil, now) };
    }
    this.wakeEpoch += 1;
    this.reconciledNodeWakeEpoch.clear();
    this.wakeGraceUntil = graceUntil;
    let shiftedTurns = 0;
    for (const rec of this.dispatchedByActor.values()) {
      const mutable = rec as { dispatchedAt: number; ackedAt: number | null };
      mutable.dispatchedAt = Math.min(now, rec.dispatchedAt + cleanSleepMs);
      if (rec.ackedAt !== null) {
        mutable.ackedAt = Math.min(now, rec.ackedAt + cleanSleepMs);
      }
      shiftedTurns += 1;
    }
    if (this.workspaceStore?.cas && (this.dispatchedByActor.size > 0 || this.pendingDrains.size > 0)) {
      this.touchActiveRemoteCasBlobs(now);
    }
    this.log({
      event: 'gateway.node_turn_dispatcher.system_wake',
      ts: now,
      sleepMs: cleanSleepMs,
      shiftedTurns,
      graceUntil,
    });
    return { shiftedTurns, graceUntil };
  }

  private maybeDetectSystemWake(now: number): number {
    if (this.hasCustomNow || Date.now !== NATIVE_DATE_NOW || !Number.isFinite(now)) return 0;
    const monoNow = process.hrtime.bigint();
    if (this.lastLiveWallClockAt !== null && this.lastLiveMonotonicNs !== null) {
      const wallDeltaMs = now - this.lastLiveWallClockAt;
      const monoDeltaMs = Math.max(0, Number(monoNow - this.lastLiveMonotonicNs) / 1_000_000);
      this.lastLiveWallClockAt = now;
      this.lastLiveMonotonicNs = monoNow;
      const sleepDeltaMs = Math.floor(wallDeltaMs - monoDeltaMs);
      if (sleepDeltaMs >= DEFAULT_SYSTEM_WAKE_CLOCK_JUMP_THRESHOLD_MS) {
        this.notifySystemWake(sleepDeltaMs, now);
        return sleepDeltaMs;
      }
      return 0;
    }
    this.lastLiveWallClockAt = now;
    this.lastLiveMonotonicNs = monoNow;
    return 0;
  }

  wake(): void {
    this.budgetExhaustedIdleBackoff = null;
    if (!this.running || this.stopping) return;
    this.syncPollingTimers();
    if (!this.offlineCheck && !this.nodeBridge.connectedNodeIds().length && !this.dispatchedByActor.size) return;
    if (this.tickInFlight) { this.reschedulePending = true; return; }
    void this.tickOnce();
  }

  private scheduleDelayedWake(delayMs: number): void {
    if (!this.running || this.stopping) return;
    const t = setTimeout(() => { this.delayedWakeTimers.delete(t); this.wake(); }, Math.max(10, Math.min(this.maxBackoffMs, Math.floor(delayMs))));
    t.unref?.();
    this.delayedWakeTimers.add(t);
  }

  private readStoreDbEpoch(): string | null {
    return queryLiveDbEpoch(this.store?.db);
  }

  private maybeReconcileStoreEpoch(replaySyncFromZero: boolean): boolean {
    const currentDbEpoch = this.readStoreDbEpoch();
    if (currentDbEpoch !== null) {
      if (this.lastDbEpoch === null) {
        this.lastDbEpoch = currentDbEpoch;
      } else if (currentDbEpoch !== this.lastDbEpoch) {
        this.onWorkspaceEpochChange(currentDbEpoch, { replaySyncFromZero, wake: false });
        return true;
      }
    }
    if (typeof this.store?.getLatestSyncSeq === 'function') {
      try {
        const latestSeq = this.store.getLatestSyncSeq();
        if (typeof latestSeq === 'number' && Number.isFinite(latestSeq) && latestSeq >= 0 && latestSeq < this.syncCursor) {
          this.onWorkspaceEpochChange(currentDbEpoch, { replaySyncFromZero, wake: false });
          return true;
        }
      } catch {
        // Ignore transient read errors.
      }
    }
    return false;
  }

  onWorkspaceEpochChange(dbEpoch?: string | null, opts?: { replaySyncFromZero?: boolean; wake?: boolean }): void {
    const knownActors = new Set<string>(['agent1']);
    for (const actorId of this.dispatchedByActor.keys()) knownActors.add(actorId);
    for (const actorId of this.remoteSessionKeysByActor.keys()) knownActors.add(actorId);
    for (const session of this.remoteSessions.values()) knownActors.add(session.actorId);
    for (const actorId of this.stickyNodeByActor.keys()) knownActors.add(actorId);
    for (const actorId of this.actorBackoff.keys()) knownActors.add(actorId);
    for (const actorId of this.busyUntil.keys()) knownActors.add(actorId);
    for (const actorId of this.lastOkSeqByActor.keys()) knownActors.add(actorId);
    for (const item of this.turnResultsById.values()) if (item.actorId) knownActors.add(item.actorId);
    for (const item of this.pendingDrains.values()) if (item.actorId) knownActors.add(item.actorId);
    try {
      for (const item of this.turnResultStore?.list?.({ limit: 500 }) ?? []) {
        if (item.actorId) knownActors.add(item.actorId);
      }
    } catch { /* best-effort */ }
    try {
      for (const item of this.turnResultStore?.pendingDrains?.() ?? []) {
        if (item.actorId) knownActors.add(item.actorId);
      }
    } catch { /* best-effort */ }
    if (this.store?.db) {
      try {
        const rows = this.store.db.prepare('SELECT id FROM actors').all() as Array<{ id?: unknown }>;
        for (const row of rows) {
          if (typeof row?.id === 'string' && row.id.trim()) knownActors.add(row.id.trim());
        }
      } catch { /* optional in mock stores */ }
    }

    const knownTurnIds = new Set<string>();
    for (const rec of this.dispatchedByActor.values()) knownTurnIds.add(rec.turnId);
    for (const turnId of this.actorByTurnId.keys()) knownTurnIds.add(turnId);
    for (const turnId of this.turnResultsById.keys()) knownTurnIds.add(turnId);
    for (const turnId of this.pendingDrains.keys()) knownTurnIds.add(turnId);
    for (const turnId of this.settledTurnIds.keys()) knownTurnIds.add(turnId);
    for (const turnId of this.kernelTurnLeases.keys()) knownTurnIds.add(turnId);

    for (const [actorId, rec] of [...this.dispatchedByActor.entries()]) {
      knownTurnIds.add(rec.turnId);
      this.cancelActorTurn(actorId, 'workspace_epoch_changed', { skipBackoff: true, wake: false });
    }
    const leaseResetter = this.nodeBridge.wssServer as
      (typeof this.nodeBridge.wssServer & { resetLeaseState?: (reason?: string) => void }) | undefined;
    leaseResetter?.resetLeaseState?.('workspace_epoch_changed');
    this.dispatchedByActor.clear();
    this.resolvedCliIdByActor.clear();
    this.actorByTurnId.clear();
    this.nodeRepoSyncedCommits.clear();
    this.gitCommonDirByTurnId.clear();
    this.gitCommonDirByRoot.clear();
    for (const timer of this.leaseHeartbeatTimers.values()) clearInterval(timer);
    this.leaseHeartbeatTimers.clear();
    this.leaseHeartbeatInFlight.clear();

    for (const actorId of knownActors) {
      const cleanActor = actorId.trim();
      if (!cleanActor) continue;
      this.cleanupActorWorkspace(cleanActor, undefined, 'workspace_epoch_changed');
      try {
        this.turnResultStore?.deleteRemoteSession?.(cleanActor);
      } catch { /* best-effort */ }
    }

    for (const [turnId, pending] of [...this.pendingDrains.entries()]) {
      if (this.pendingUndo.has(turnId) || this.turnResultStore?.getHostUndo?.(turnId)) {
        try { this.turnResultStore?.quarantineDrain?.(pending, true); } catch { /* ignore */ }
      }
      try { this.turnResultStore?.finishDrain?.(turnId); } catch { /* ignore */ }
    }
    for (const turnId of knownTurnIds) {
      this.deletePersistedDispatchedTurn(turnId);
    }

    const cleanEpoch = typeof dbEpoch === 'string' && dbEpoch.trim() ? dbEpoch.trim() : this.readStoreDbEpoch();
    const epochAwareStore = this.turnResultStore as (NodeTurnResultStore & {
      onWorkspaceEpochChange?: (dbEpoch?: string) => void;
      clear?: () => void;
    }) | undefined;
    try {
      if (typeof epochAwareStore?.onWorkspaceEpochChange === 'function') {
        epochAwareStore.onWorkspaceEpochChange(cleanEpoch ?? undefined);
      } else if (typeof epochAwareStore?.clear === 'function') {
        epochAwareStore.clear();
      }
    } catch { /* best-effort */ }

    for (const turnId of this.pendingBudgetTurns.keys()) {
      this.releaseTurnBudgetReservation(turnId);
    }
    this.invalidateBudgetExhaustedState();
    this.pendingUndo.clear();
    this.pendingDrains.clear();
    this.preAcquireFailureBaselineEpoch.clear();
    this.pendingTurnReleases.clear();
    this.kernelTurnLeases.clear();
    this.remoteSessions.clear();
    this.remoteSessionKeysByActor.clear();
    this.stickyNodeByActor.clear();
    this.actorBackoff.clear();
    this.busyUntil.clear();
    this.lastOkSeqByActor.clear();
    this.blockedActorsByWorktree.clear();
    this.budgetBlockedNotified.clear();
    this.reopenedCancelledTurnIds.clear();
    this.reconciledNodeWakeEpoch.clear();
    this.turnResultsById.clear();
    this.settledTurnIds.clear();
    this.nodeRuntimeNackCooldown.clear();
    this.placementGrace.clear();
    this.revokedNodes.clear();
    delete this.runnableCursor.afterSeq;
    delete this.runnableCursor.throughSeq;

    this.lastDbEpoch = cleanEpoch;
    let latestSeq = 0;
    if (!opts?.replaySyncFromZero) {
      try { latestSeq = this.store?.getLatestSyncSeq?.() ?? 0; } catch { latestSeq = 0; }
    }
    this.syncCursor = Math.max(0, latestSeq);
    this.lastSyncDv = -1;
    this.log({
      event: 'gateway.node_turn_dispatcher.workspace_epoch_changed',
      ts: this.now(),
      ...(cleanEpoch ? { dbEpoch: cleanEpoch } : {}),
      syncCursor: this.syncCursor,
    });
    this.syncPollingTimers();
    if (opts?.wake !== false && this.running && !this.stopping) {
      this.wake();
    }
  }

  private pollSyncActions(): void {
    if (!this.running || this.stopping || !this.store?.getDataVersion || !this.store?.getSync) return;
    this.maybeDetectSystemWake(this.now());
    if (!this.hasWorkForSyncTimer()) {
      this.syncPollingTimers();
      return;
    }
    const mode = this.resolvePolicy().mode;
    try {
      const dv = this.store.getDataVersion();
      const epochSwitched = this.maybeReconcileStoreEpoch(true);
      if (!epochSwitched && dv === this.lastSyncDv) return;
      let shouldWake = epochSwitched;
      let hasMore = false;
      for (let pageIdx = 0; pageIdx < 5; pageIdx += 1) {
        const page = this.store.getSync(this.syncCursor, 100);
        const prevCursor = this.syncCursor;
        for (const action of page.actions) {
          this.syncCursor = Math.max(this.syncCursor, action.seq);
          this.handleCancelSyncAction(action);
          const prunableActorId = extractPrunableActorIdFromSyncAction(action);
          if (prunableActorId) this.forgetActor(prunableActorId);
          if (isDispatchRelevantSyncAction(action)) shouldWake = true;
        }
        if (typeof page.seq === 'number' && page.seq > this.syncCursor) this.syncCursor = page.seq;
        hasMore = page.hasMore === true && this.syncCursor > prevCursor;
        if (!hasMore) break;
      }
      if (!hasMore) this.lastSyncDv = dv;
      if (shouldWake && mode !== 'off' && mode !== 'shadow') this.wake();
    } catch { /* ignore transient RO SQLite read error */ }
  }

  private handleCancelSyncAction(action: {
    entity_type?: unknown; entityType?: unknown; entity_id?: unknown; entityId?: unknown; op?: unknown; payload?: unknown;
  }): void {
    if (this.dispatchedByActor.size === 0 && this.blockedActorsByWorktree.size === 0) return;
    const entity = typeof action.entity_type === 'string' ? action.entity_type : typeof action.entityType === 'string' ? action.entityType : '';
    const payload = action.payload && typeof action.payload === 'object' ? (action.payload as Record<string, unknown>) : null;
    if (entity === 'worktree_lease') {
      const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
      const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
      if (op !== 'delete' && status !== 'expired' && status !== 'released') return;
      const rawLeaseId =
        typeof action.entity_id === 'string' ? action.entity_id
          : typeof action.entityId === 'string' ? action.entityId
            : typeof payload?.leaseId === 'string' ? payload.leaseId
              : '';
      const leaseId = rawLeaseId.trim();
      const payloadActorId = typeof payload?.actorId === 'string' ? payload.actorId.trim() : '';
      const payloadTurnId = typeof payload?.turnId === 'string' ? payload.turnId.trim() : '';
      const payloadWorktreePath = typeof payload?.worktreePath === 'string' ? payload.worktreePath.trim() : '';
      const rawEpoch = payload?.leaseEpoch;
      const payloadLeaseEpoch =
        typeof rawEpoch === 'number' && Number.isInteger(rawEpoch) && rawEpoch > 0 ? rawEpoch : undefined;
      const reasonSuffix =
        typeof payload?.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : status || op || 'lost';
      const reason = `worktree_lease_${reasonSuffix}`;

      let matchedAny = false;
      for (const [actorId, rec] of [...this.dispatchedByActor.entries()]) {
        if (!rec.worktreeLease) continue;
        const matchesLeaseId = Boolean(leaseId && rec.worktreeLease.leaseId === leaseId);
        const matchesTurn = Boolean(payloadTurnId && rec.turnId === payloadTurnId);
        if (!matchesLeaseId && !matchesTurn) continue;
        if (payloadActorId && payloadActorId !== actorId) continue;
        if (payloadLeaseEpoch !== undefined && payloadLeaseEpoch < rec.worktreeLease.leaseEpoch) {
          continue;
        }
        if (payloadLeaseEpoch === undefined || payloadLeaseEpoch === rec.worktreeLease.leaseEpoch) {
          // Guard against delayed or pre-revival sync actions when the exact lease epoch is active/waiting in DB.
          const current = this.queryWorktreeLeaseStatus(rec.worktreeLease.leaseId);
          if (
            current.state === 'found' &&
            current.leaseEpoch === rec.worktreeLease.leaseEpoch &&
            (current.status === 'active' ||
              (current.status === 'waiting_node' && (current.expiresAt <= 0 || this.now() < current.expiresAt)))
          ) {
            continue;
          }
        }
        if (this.isAwaitingPostWakeNodeReconcile(actorId, rec)) {
          continue;
        }
        matchedAny = true;
        this.cancelActorTurn(actorId, reason, { expectedTurnId: rec.turnId, skipBackoff: true, wake: true });
      }
      if (!matchedAny && payloadWorktreePath) {
        this.unblockWorktreeWaiters(payloadWorktreePath);
      }
      return;
    }
    if (this.dispatchedByActor.size === 0) return;
    if (entity === 'actor') {
      const op = typeof action.op === 'string' ? action.op.toLowerCase() : '';
      const status = typeof payload?.status === 'string' ? payload.status.toLowerCase() : '';
      const isIdleReset = op !== 'delete' && status === 'idle';
      if (op !== 'delete' && !isIdleReset && !CANCELLABLE_ACTOR_STATUS_SET.has(status)) return;
      const rawId =
        typeof action.entity_id === 'string' ? action.entity_id
          : typeof action.entityId === 'string' ? action.entityId
            : typeof payload?.id === 'string' ? payload.id
              : '';
      const actorId = rawId.trim();
      if (!actorId) return;
      const rec = this.dispatchedByActor.get(actorId);
      if (!rec) return;
      if (isIdleReset) {
        const eventTurnId =
          typeof payload?.turnId === 'string' && payload.turnId.trim() ? payload.turnId.trim() : null;
        const recoverySource =
          typeof payload?.recoverySource === 'string' && payload.recoverySource.trim()
            ? payload.recoverySource.trim()
            : null;
        // Never let a delayed idle event for a different turnId cancel a newly dispatched turn.
        if (eventTurnId !== null && eventTurnId !== rec.turnId) return;

        const lookup = this.queryTurnAttemptStatus(actorId, rec.turnId);
        if (lookup.state === 'error') {
          // Transient SQLite read error: fail-safe keep guard and retry on subsequent ticks.
          return;
        }
        if (lookup.state === 'found') {
          if (lookup.status === 'running') {
            rec.observedKernelActive = true;
            return;
          }
          // Normal completion in flight: wait for the node's WSS turn.complete frame.
          if (lookup.status === 'completed' || lookup.status === 'committed' || lookup.status === 'released') {
            return;
          }
          // Completed remote-cas checkpoint recovering across a Kernel restart or sleep/wake window:
          // let the node finish uploading and deliver its original turn.complete frame.
          if (
            this.isAwaitingKernelRestartCompletion(actorId, rec, undefined, lookup) ||
            this.isAwaitingPostWakeNodeReconcile(actorId, rec, undefined, lookup)
          ) {
            return;
          }
          // Confirmed DB terminal-aborted state (interrupted/failed/exhausted/superseded) for this exact turnId.
          const reason =
            typeof payload?.reason === 'string' && payload.reason.trim()
              ? payload.reason.trim()
              : lookup.failureReason
                ? lookup.failureReason
                : `turn_attempt_${lookup.status}`;
          this.cancelActorTurn(actorId, reason, { skipBackoff: true, wake: true });
          return;
        }

        // Fail-safe when no DB attempt row exists (e.g. remote-cas or pre-claim window):
        // ONLY cancel when the recovery event explicitly identifies THIS exact dispatched turnId.
        if (eventTurnId !== null && eventTurnId === rec.turnId && recoverySource !== null) {
          if (this.isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
          const reason =
            typeof payload?.reason === 'string' && payload.reason.trim()
              ? payload.reason.trim()
              : `actor_idle:${recoverySource}`;
          this.cancelActorTurn(actorId, reason, { skipBackoff: true, wake: true });
        }
        return;
      }
      const reason =
        typeof payload?.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : typeof payload?.holdReason === 'string' && payload.holdReason.trim()
            ? `actor_held:${payload.holdReason.trim()}`
            : `actor_${status || op}`;
      this.cancelActorTurn(actorId, reason);
      return;
    }
    if (entity === 'inbox' && payload) {
      const urgency = typeof payload.read_urgency === 'string'
        ? payload.read_urgency
        : typeof payload.readUrgency === 'string'
          ? payload.readUrgency
          : '';
      if (urgency !== 'interrupt') return;
      const targetRaw = typeof payload.target_actor_id === 'string'
        ? payload.target_actor_id
        : typeof payload.targetActorId === 'string'
          ? payload.targetActorId
          : '';
      const actorId = targetRaw.trim();
      if (!actorId) return;
      const rec = this.dispatchedByActor.get(actorId);
      if (!rec) return;
      const rawSeq = payload.seq ?? action.entity_id ?? action.entityId;
      const seqNum = typeof rawSeq === 'number' ? rawSeq : typeof rawSeq === 'string' ? Number.parseInt(rawSeq, 10) : NaN;
      if (Number.isFinite(seqNum) && seqNum > 0) {
        if (rec.oldestInboxSeq === seqNum || rec.dispatchedInboxSeqs?.includes(seqNum)) return;
      }
      this.cancelActorTurn(actorId, 'inbox_interrupt');
      return;
    }
    if (entity === 'engine_health' && payload && (payload.state === 'halted' || payload.state === 'halted_fatal')) {
      const engine = typeof payload.engine === 'string' ? payload.engine.trim() : '';
      const siblings = Array.isArray(payload.siblingActorIds)
        ? new Set(payload.siblingActorIds.filter((s): s is string => typeof s === 'string'))
        : null;
      const reason = engine ? `engine_halted:${engine}` : 'engine_halted';
      for (const [actorId, rec] of [...this.dispatchedByActor.entries()]) {
        const matchesSibling = siblings?.has(actorId) === true;
        const matchesEngine = Boolean(engine && isActorEngineHalted([rec.agentType], [engine]));
        if (matchesSibling || matchesEngine) {
          this.cancelActorTurn(actorId, reason);
        }
      }
    }
  }

  getActiveActorTurn(
    actorId: string,
    includeInputs = false,
  ): { turnId: string; nodeId: string; issueId?: string; startedAt?: number; inboxSeqs?: number[] } | null {
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return null;
    const rec = this.dispatchedByActor.get(cleanActorId);
    if (!rec) return null;
    const seqs = includeInputs && rec.transportMode === 'remote-cas'
      ? rec.dispatchedInboxSeqs ?? (rec.oldestInboxSeq !== null ? [rec.oldestInboxSeq] : []) : [];
    return {
      turnId: rec.turnId,
      nodeId: rec.nodeId,
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      startedAt: rec.dispatchedAt,
      ...(seqs.length ? { inboxSeqs: [...seqs] } : {}),
    };
  }

  getDispatchedTurnSummary(
    turnId: string,
  ): { actorId: string; nodeId: string; issueId?: string; startedAt: number } | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const actorId = this.actorByTurnId.get(cleanTurnId);
    const rec = actorId ? this.dispatchedByActor.get(actorId) : undefined;
    if (actorId && rec && rec.turnId === cleanTurnId) {
      return {
        actorId,
        nodeId: rec.nodeId,
        ...(rec.issueId ? { issueId: rec.issueId } : {}),
        startedAt: rec.dispatchedAt,
      };
    }
    const persisted = this.getPersistedDispatchedTurn(cleanTurnId);
    if (persisted?.actorId && persisted.nodeId) {
      return {
        actorId: persisted.actorId,
        nodeId: persisted.nodeId,
        ...(persisted.issueId ? { issueId: persisted.issueId } : {}),
        startedAt: persisted.dispatchedAt,
      };
    }
    return null;
  }

  private getNodeRepoSyncedCommits(nodeId: string, gitCommonDir: string | undefined): readonly string[] {
    if (!nodeId.trim() || !gitCommonDir) return [];
    const key = nodeRepoSyncKey(nodeId, gitCommonDir);
    const commits = this.nodeRepoSyncedCommits.get(key);
    if (!commits || commits.length === 0) return [];
    // Refresh LRU order on read.
    this.nodeRepoSyncedCommits.delete(key);
    this.nodeRepoSyncedCommits.set(key, commits);
    return [...commits];
  }

  private recordNodeRepoSyncedCommit(nodeId: string, gitCommonDir: string | undefined, commitSha: string | undefined): void {
    if (!nodeId.trim() || !gitCommonDir || !isValidGitCommitSha(commitSha)) return;
    const normalized = commitSha.toLowerCase();
    const key = nodeRepoSyncKey(nodeId, gitCommonDir);
    const prev = this.nodeRepoSyncedCommits.get(key) ?? [];
    const next = [normalized, ...prev.filter((sha) => sha !== normalized)].slice(0, MAX_NODE_REPO_COMMITS_PER_ENTRY);
    setBoundedLru(this.nodeRepoSyncedCommits, key, next, MAX_NODE_REPO_SYNCED_ENTRIES);
  }

  private invalidateNodeRepoSyncedCommits(nodeId: string, gitCommonDir?: string): void {
    const cleanNode = nodeId.trim();
    if (!cleanNode) return;
    if (gitCommonDir) {
      this.nodeRepoSyncedCommits.delete(nodeRepoSyncKey(cleanNode, gitCommonDir));
      return;
    }
    const prefix = `${cleanNode}\0`;
    for (const key of [...this.nodeRepoSyncedCommits.keys()]) {
      if (key.startsWith(prefix)) this.nodeRepoSyncedCommits.delete(key);
    }
  }

  getDispatchedTurnOwnership(turnId: string): { nodeId?: string; leaseEpoch?: number; releasedLocally?: boolean } | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const actorId = this.actorByTurnId.get(cleanTurnId);
    const rec = actorId ? this.dispatchedByActor.get(actorId) : undefined;
    const active = rec?.turnId === cleanTurnId ? rec : undefined;
    const persisted = active
      ? undefined
      : (this.getPersistedDispatchedTurn(cleanTurnId) ?? this.recoverCancelledRemoteTurnMeta(cleanTurnId) ?? undefined);
    const dispatch = active ?? persisted;
    const dispatchActorId = active ? actorId : persisted?.actorId;
    if (!dispatch || !dispatchActorId) return null;
    const lease = this.nodeBridge.getTurnLease(cleanTurnId);
    const leaseEpoch = active ? active.worktreeLease?.leaseEpoch ?? lease?.leaseEpoch : persisted?.leaseEpoch;
    const attempt = dispatch.transportMode !== 'remote-cas' && !active?.worktreeLease
      ? this.queryTurnAttemptStatus(dispatchActorId, cleanTurnId) : undefined;
    return {
      ...(dispatch.nodeId ? { nodeId: dispatch.nodeId } : {}),
      ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
      ...(attempt?.state === 'found' && isPlainLocalRelease(dispatch, attempt) &&
        (!lease || lease.state === 'connected' || withinDisconnectGrace(lease, this.now()))
        ? { releasedLocally: true } : {}),
    };
  }

  cancelActorTurn(
    actorId: string,
    reason = 'cancelled',
    opts?: { skipBackoff?: boolean; wake?: boolean; expectedTurnId?: string },
  ): { cancelled: boolean; turnId?: string; nodeId?: string; reason?: string } {
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return { cancelled: false, reason: 'invalid_actor_id' };
    const rec = this.dispatchedByActor.get(cleanActorId);
    if (!rec) return { cancelled: false, reason: 'no_active_node_turn' };
    if (opts?.expectedTurnId && rec.turnId !== opts.expectedTurnId) {
      return { cancelled: false, reason: 'turn_changed' };
    }
    const cleanReason = reason.trim() || 'cancelled';
    if (opts?.skipBackoff === true) this.skipBackoffCancelTurns.add(rec.turnId);
    let bridgeResult: { cancelled?: boolean; reason?: string } | undefined;
    try {
      bridgeResult =
        typeof this.nodeBridge.cancelTurn === 'function'
          ? (this.nodeBridge.cancelTurn(rec.nodeId, rec.turnId, cleanReason) as
              | { cancelled?: boolean; reason?: string }
              | undefined)
          : undefined;
    } finally {
      if (opts?.skipBackoff === true) this.skipBackoffCancelTurns.delete(rec.turnId);
    }
    if (bridgeResult && bridgeResult.cancelled === false && bridgeResult.reason === 'node_mismatch') {
      return { cancelled: false, turnId: rec.turnId, nodeId: rec.nodeId, reason: 'node_mismatch' };
    }
    if (this.dispatchedByActor.get(cleanActorId)?.turnId === rec.turnId) {
      this.settleGuardedTurn(
        cleanActorId,
        rec,
        'cancelled',
        cleanReason,
        this.now(),
        opts?.wake === true,
        undefined,
        opts?.skipBackoff === true,
      );
    }
    this.log({
      event: 'gateway.node_turn_dispatcher.turn_cancelled',
      ts: this.now(),
      actorId: cleanActorId,
      nodeId: rec.nodeId,
      turnId: rec.turnId,
      reason: cleanReason,
    });
    return { cancelled: true, turnId: rec.turnId, nodeId: rec.nodeId };
  }

  cancelNodeTurns(
    nodeId: string,
    reason = 'node_cancelled',
  ): Array<{ actorId?: string; turnId: string; cancelled: boolean }> {
    const cleanNodeId = nodeId.trim();
    if (!cleanNodeId) return [];
    const cleanReason = reason.trim() || 'node_cancelled';
    // This is the authenticated revoke route, including revocation of an
    // already disconnected node. Never trust a peer-supplied close reason.
    const revoked = cleanReason === 'credential_revoked';
    if (revoked) addBoundedSetFifo(this.revokedNodes, cleanNodeId, this.maxTrackedActors);
    const results: Array<{ actorId?: string; turnId: string; cancelled: boolean }> = [];
    const handledTurnIds = new Set<string>();
    for (const [actorId, rec] of [...this.dispatchedByActor.entries()]) {
      if (rec.nodeId !== cleanNodeId) continue;
      handledTurnIds.add(rec.turnId);
      const res = this.cancelActorTurn(actorId, cleanReason, { skipBackoff: revoked });
      results.push({ actorId, turnId: rec.turnId, cancelled: res.cancelled });
    }
    if (typeof this.nodeBridge.cancelTurn === 'function') {
      for (const lease of this.listBridgeActiveTurnLeases(cleanNodeId)) {
        if (handledTurnIds.has(lease.turnId)) continue;
        handledTurnIds.add(lease.turnId);
        const res = this.nodeBridge.cancelTurn(cleanNodeId, lease.turnId, cleanReason) as
          | { cancelled?: boolean }
          | undefined;
        results.push({ turnId: lease.turnId, cancelled: res?.cancelled !== false });
      }
    }
    if (revoked) {
      this.holdIdleWorkersOnRevokedNode(cleanNodeId);
      this.wake();
    }
    return results;
  }

  private resolveRemoteSession(actorId: string, issueId?: string): RemoteWorkerSessionState | null {
    const cleanActor = actorId.trim();
    if (!cleanActor) return null;
    const cleanIssue = issueId?.trim() || undefined;
    const key = remoteSessionKey(cleanActor, cleanIssue);
    const cached = this.remoteSessions.get(key);
    if (cached) return cached;
    try {
      const persisted = this.turnResultStore?.getRemoteSession?.(cleanActor, cleanIssue) ?? null;
      if (persisted) {
        setBoundedLru(this.remoteSessions, key, persisted, this.maxTrackedActors);
        let keys = this.remoteSessionKeysByActor.get(cleanActor);
        if (!keys) this.remoteSessionKeysByActor.set(cleanActor, (keys = new Set()));
        keys.add(key);
        return persisted;
      }
    } catch { /* best-effort */ }
    return null;
  }

  private findAnyRemoteSessionForActor(actorId: string): RemoteWorkerSessionState | null {
    const cleanActor = actorId.trim();
    if (!cleanActor) return null;
    let latest: RemoteWorkerSessionState | null = null;
    const keys = this.remoteSessionKeysByActor.get(cleanActor);
    if (keys) {
      for (const k of keys) {
        const s = this.remoteSessions.get(k);
        if (s && (!latest || s.updatedAt > latest.updatedAt)) latest = s;
      }
    }
    if (latest) return latest;
    try {
      const persistedList = this.turnResultStore?.listRemoteSessions?.(cleanActor) ?? [];
      for (const s of persistedList) {
        const key = remoteSessionKey(s.actorId, s.issueId);
        setBoundedLru(this.remoteSessions, key, s, this.maxTrackedActors);
        let actorKeys = this.remoteSessionKeysByActor.get(cleanActor);
        if (!actorKeys) this.remoteSessionKeysByActor.set(cleanActor, (actorKeys = new Set()));
        actorKeys.add(key);
        if (!latest || s.updatedAt > latest.updatedAt) latest = s;
      }
    } catch { /* best-effort */ }
    return latest;
  }

  private recordRemoteSessionTurnComplete(input: {
    actorId: string;
    issueId?: string;
    nodeId: string;
    pinnedNodeId?: string;
    turnId: string;
    prompt?: string;
    outputSha256?: string;
    sessionId?: string;
    requiredCapabilities?: readonly string[];
    sandboxMode?: DispatchedActorRecord['sandboxMode'];
    workspaceRoot?: string;
    outcome: 'ok' | 'error' | 'cancelled';
    completedAt: number;
  }): void {
    const cleanActor = input.actorId.trim();
    if (!cleanActor) return;
    const cleanIssue = input.issueId?.trim() || undefined;
    let driverSessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim() && !input.sessionId.trim().startsWith('node:')
        ? input.sessionId.trim()
        : undefined;
    let runtimeId: string | undefined;
    let supportsNativeResume: boolean | undefined;
    let responseText: string | undefined;
    let sessionReset = false;
    let syncedCommit: string | undefined;

    if (input.outputSha256 && isValidSha256Hex(input.outputSha256) && this.workspaceStore?.cas) {
      try {
        const blob = this.workspaceStore.cas.getSync(input.outputSha256);
        if (blob) {
          const parsed = JSON.parse(blob.data.toString('utf8')) as Record<string, unknown>;
          if (!driverSessionId && typeof parsed.sessionId === 'string' && parsed.sessionId.trim() && !parsed.sessionId.trim().startsWith('node:')) {
            driverSessionId = parsed.sessionId.trim();
          }
          if (typeof parsed.runtimeId === 'string' && parsed.runtimeId.trim()) {
            runtimeId = parsed.runtimeId.trim();
          }
          if (typeof parsed.supportsSessionResume === 'boolean') {
            supportsNativeResume = parsed.supportsSessionResume;
          }
          if (parsed.sessionReset === true) {
            sessionReset = true;
          }
          if (typeof parsed.text === 'string' && parsed.text.trim()) {
            responseText = sanitizeHistoryText(parsed.text);
          }
          const gs = parsed.gitSync;
          if (gs && typeof gs === 'object' && !Array.isArray(gs)) {
            const rawSynced = (gs as Record<string, unknown>).syncedCommit;
            if (isValidGitCommitSha(rawSynced)) {
              syncedCommit = rawSynced;
            }
          }
        }
      } catch { /* best-effort CAS metadata read */ }
    }

    const turnGitCommonDir =
      this.gitCommonDirByTurnId.get(input.turnId) ??
      (input.workspaceRoot ? this.gitCommonDirByRoot.get(input.workspaceRoot) : undefined);
    if (syncedCommit && turnGitCommonDir) {
      this.recordNodeRepoSyncedCommit(input.nodeId, turnGitCommonDir, syncedCommit);
    }

    const existing = this.resolveRemoteSession(cleanActor, cleanIssue);
    const sameNode = existing?.nodeId === input.nodeId;
    const sameRuntime =
      !runtimeId ||
      !existing?.runtimeId ||
      remoteRuntimeId(runtimeId) === remoteRuntimeId(existing.runtimeId);
    const effectiveDriverSessionId =
      driverSessionId ?? (!sessionReset && sameNode && sameRuntime ? existing?.driverSessionId : undefined);
    const effectiveRuntimeId = runtimeId ?? (sameNode ? existing?.runtimeId : undefined);
    const effectiveSupportsResume = supportsNativeResume ?? (sameNode && sameRuntime ? existing?.supportsNativeResume : undefined);
    const effectiveLastSyncedCommit = syncedCommit ?? (sameNode ? existing?.lastSyncedCommit : undefined);
    const effectiveLastSyncedRepoRoot = syncedCommit
      ? (input.workspaceRoot ?? (sameNode ? existing?.lastSyncedRepoRoot : undefined))
      : (sameNode ? existing?.lastSyncedRepoRoot : undefined);
    const cleanPrompt = sanitizeHistoryText(input.prompt);
    const prevTurns = existing?.turns ?? [];
    const nextTurns: RemoteTurnHistoryEntry[] = cleanPrompt
      ? [
          ...prevTurns.filter((t) => t.turnId !== input.turnId),
          {
            turnId: input.turnId,
            ...(cleanIssue ? { issueId: cleanIssue } : {}),
            prompt: cleanPrompt,
            ...(responseText ? { response: responseText } : {}),
            outcome: input.outcome,
            completedAt: input.completedAt,
          },
        ].slice(-MAX_REMOTE_SESSION_HISTORY_TURNS)
      : [...prevTurns];

    const nextState: RemoteWorkerSessionState = {
      actorId: cleanActor,
      ...(cleanIssue ? { issueId: cleanIssue } : {}),
      nodeId: input.nodeId,
      ...(input.pinnedNodeId ? { pinnedNodeId: input.pinnedNodeId } : existing?.pinnedNodeId ? { pinnedNodeId: existing.pinnedNodeId } : {}),
      ...(effectiveRuntimeId ? { runtimeId: effectiveRuntimeId } : {}),
      ...(effectiveDriverSessionId ? { driverSessionId: effectiveDriverSessionId } : {}),
      ...(effectiveSupportsResume !== undefined ? { supportsNativeResume: effectiveSupportsResume } : {}),
      ...(input.requiredCapabilities?.length
        ? { requiredCapabilities: [...input.requiredCapabilities] }
        : existing?.requiredCapabilities?.length
          ? { requiredCapabilities: [...existing.requiredCapabilities] }
          : {}),
      ...(input.sandboxMode
        ? { sandboxMode: input.sandboxMode }
        : existing?.sandboxMode
          ? { sandboxMode: existing.sandboxMode }
          : {}),
      ...(effectiveLastSyncedCommit ? { lastSyncedCommit: effectiveLastSyncedCommit } : {}),
      ...(effectiveLastSyncedRepoRoot ? { lastSyncedRepoRoot: effectiveLastSyncedRepoRoot } : {}),
      turns: nextTurns,
      updatedAt: input.completedAt,
    };

    const key = remoteSessionKey(cleanActor, cleanIssue);
    setBoundedLru(this.remoteSessions, key, nextState, this.maxTrackedActors);
    let keys = this.remoteSessionKeysByActor.get(cleanActor);
    if (!keys) this.remoteSessionKeysByActor.set(cleanActor, (keys = new Set()));
    keys.add(key);
    try {
      this.turnResultStore?.saveRemoteSession?.(nextState);
    } catch { /* best-effort */ }
  }

  private mutateRemoteSession(
    actorId: string,
    issueId: string | undefined,
    now: number,
    shouldMutate: (existing: RemoteWorkerSessionState) => boolean,
    omit: { readonly driverSessionId?: boolean; readonly gitSync?: boolean },
  ): void {
    const cleanActor = actorId.trim();
    if (!cleanActor) return;
    const cleanIssue = issueId?.trim() || undefined;
    const existing = this.resolveRemoteSession(cleanActor, cleanIssue);
    if (!existing || !shouldMutate(existing)) return;
    const nextState: RemoteWorkerSessionState = {
      actorId: existing.actorId,
      ...(existing.issueId ? { issueId: existing.issueId } : {}),
      nodeId: existing.nodeId,
      ...(existing.pinnedNodeId ? { pinnedNodeId: existing.pinnedNodeId } : {}),
      ...(existing.runtimeId ? { runtimeId: existing.runtimeId } : {}),
      ...(!omit.driverSessionId && existing.driverSessionId ? { driverSessionId: existing.driverSessionId } : {}),
      ...(existing.supportsNativeResume !== undefined ? { supportsNativeResume: existing.supportsNativeResume } : {}),
      ...(existing.requiredCapabilities?.length ? { requiredCapabilities: [...existing.requiredCapabilities] } : {}),
      ...(existing.sandboxMode ? { sandboxMode: existing.sandboxMode } : {}),
      ...(!omit.gitSync && existing.lastSyncedCommit ? { lastSyncedCommit: existing.lastSyncedCommit } : {}),
      ...(!omit.gitSync && existing.lastSyncedRepoRoot ? { lastSyncedRepoRoot: existing.lastSyncedRepoRoot } : {}),
      turns: existing.turns,
      updatedAt: now,
    };
    const key = remoteSessionKey(cleanActor, cleanIssue);
    setBoundedLru(this.remoteSessions, key, nextState, this.maxTrackedActors);
    try {
      this.turnResultStore?.saveRemoteSession?.(nextState);
    } catch { /* best-effort */ }
  }

  private invalidateRemoteSessionDriverId(actorId: string, issueId: string | undefined, now: number): void {
    this.mutateRemoteSession(actorId, issueId, now, (s) => Boolean(s.driverSessionId), { driverSessionId: true });
  }

  private invalidateRemoteSessionGitSync(actorId: string, issueId: string | undefined, now: number): void {
    this.mutateRemoteSession(
      actorId,
      issueId,
      now,
      (s) => Boolean(s.lastSyncedCommit || s.lastSyncedRepoRoot),
      { gitSync: true },
    );
  }

  private remoteSessionForCandidate(actorId: string, candidateIssue?: string): RemoteWorkerSessionState | null {
    const exact = this.resolveRemoteSession(actorId, candidateIssue);
    if (exact) return exact;
    const fallback = this.findAnyRemoteSessionForActor(actorId);
    return fallback && (!candidateIssue || !fallback.issueId || fallback.issueId === candidateIssue) ? fallback : null;
  }

  private hydrateRemoteCandidate(candidate: RunnableActorCandidate, actorId: string, now: number): RunnableActorCandidate {
    const candidateIssue = candidate.issueId?.trim() || undefined;
    const existingRemote = this.remoteSessionForCandidate(actorId, candidateIssue);
    if (!existingRemote && !(candidate.strictNodePin && candidate.preferredNodeId && this.putInputManifest)) {
      return candidate;
    }
    const hasExplicitRemoteInput = Boolean(
      candidate.inputManifestSha256 || candidate.blobRefs?.length || candidate.requiredCapabilities?.length,
    );
    if (!hasExplicitRemoteInput && !this.putInputManifest) return candidate;

    // A persistent pin works even before the first successful session. Both
    // paths must dispatch and acknowledge the same complete follow-up batch.
    const needsPrompt = !candidate.remotePrompt && !candidate.inputManifestSha256 && !candidate.blobRefs?.length;
    const pending = needsPrompt && this.store?.db
      ? queryActorPendingRemotePromptFromDb(this.store.db, this.stmtCache, actorId, now, this.soonWakeupMs, candidateIssue, candidate.oldestInboxSeq)
      : null;
    const issueId = pending?.issueId ?? candidateIssue ?? existingRemote?.issueId;
    const sandboxMode = tightenSandboxMode(candidate.sandboxMode ?? existingRemote?.sandboxMode, pending?.sandboxMode);
    const hydrated = {
      ...candidate,
      ...(issueId ? { issueId } : {}),
      ...(sandboxMode ? { sandboxMode } : {}),
      ...pending?.context,
      ...(pending?.prompt ? { remotePrompt: pending.prompt } : {}),
      ...(pending ? { inboxSeqs: pending.inboxSeqs, oldestInboxSeq: pending.seq } : {}),
    };
    if (!existingRemote) return hydrated;
    const explicitPreferredNodeId = candidate.preferredNodeId?.trim() || undefined;
    const pinnedNodeId = explicitPreferredNodeId ?? (existingRemote.pinnedNodeId?.trim() || undefined);
    const effectiveStrictPin = Boolean(explicitPreferredNodeId || candidate.strictNodePin || existingRemote.pinnedNodeId);
    const stickySessionNodeId =
      !effectiveStrictPin && this.isNodeDiskFullCooledDown(existingRemote.nodeId, now)
        ? undefined
        : existingRemote.nodeId;
    const effectivePreferredNodeId = pinnedNodeId ?? stickySessionNodeId;
    return {
      ...hydrated,
      ...(effectivePreferredNodeId ? { preferredNodeId: effectivePreferredNodeId } : {}),
      ...(effectiveStrictPin ? { strictNodePin: true } : {}),
      preferRemoteCas: true,
      ...(!candidate.requiredCapabilities?.length && existingRemote.requiredCapabilities?.length
        ? { requiredCapabilities: [...existingRemote.requiredCapabilities] }
        : {}),
    };
  }

  private applyCandidateExecutionDefaults(
    candidate: RunnableActorCandidate,
    policyDoc: LeafRuntimePolicy | null,
    settings: Record<string, unknown> | null | undefined,
  ): RunnableActorCandidate {
    const rolePolicy = policyDoc
      ? resolveActorRoleModelPolicy(policyDoc, { id: candidate.actorId, kind: candidate.kind }, candidate.role)
      : undefined;
    const effectiveEffort =
      candidate.effort ??
      normalizePolicyEffort(rolePolicy?.effort) ??
      normalizePolicyEffort(settings?.reasoningEffort);
    const effectiveSandboxMode = clampSandboxModeWithRolePolicy(
      candidate.sandboxMode ?? undefined,
      rolePolicy?.sandboxMode,
    );
    if (effectiveEffort === candidate.effort && effectiveSandboxMode === (candidate.sandboxMode ?? undefined)) {
      return candidate;
    }
    return {
      ...candidate,
      ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      ...(effectiveSandboxMode !== undefined ? { sandboxMode: effectiveSandboxMode } : {}),
    };
  }

  private queuePendingWorkspaceCleanup(nodeId: string, actorId: string, issueId: string | undefined, reason: string): void {
    let byKey = this.pendingWorkspaceCleanups.get(nodeId);
    if (!byKey) {
      byKey = new Map();
      this.pendingWorkspaceCleanups.set(nodeId, byKey);
    }
    const wholeActorKey = remoteSessionKey(actorId, undefined);
    if (issueId && byKey.has(wholeActorKey)) return;
    if (!issueId) {
      for (const [k, existing] of [...byKey.entries()]) {
        if (existing.actorId === actorId && existing.issueId !== undefined) {
          byKey.delete(k);
        }
      }
    }
    const key = remoteSessionKey(actorId, issueId);
    setBoundedLru(
      byKey,
      key,
      {
        actorId,
        ...(issueId ? { issueId } : {}),
        reason,
        queuedAt: this.now(),
      },
      Math.max(this.maxTrackedActors, 1_000),
    );
    this.log({
      event: 'gateway.node_turn_dispatcher.workspace_cleanup_deferred',
      ts: this.now(),
      nodeId,
      actorId,
      ...(issueId ? { issueId } : {}),
      reason,
    });
  }

  private clearPendingWorkspaceCleanup(nodeId: string, actorId: string, issueId?: string): void {
    const byKey = this.pendingWorkspaceCleanups.get(nodeId);
    if (!byKey) return;
    if (issueId) {
      byKey.delete(remoteSessionKey(actorId, issueId));
    } else {
      for (const [k, existing] of [...byKey.entries()]) {
        if (existing.actorId === actorId) byKey.delete(k);
      }
    }
    if (byKey.size === 0) this.pendingWorkspaceCleanups.delete(nodeId);
  }

  private clearPendingWorkspaceCleanupOnDispatch(nodeId: string, actorId: string, issueId?: string): void {
    const byKey = this.pendingWorkspaceCleanups.get(nodeId);
    if (!byKey) return;
    byKey.delete(remoteSessionKey(actorId, undefined));
    if (issueId) byKey.delete(remoteSessionKey(actorId, issueId));
    if (byKey.size === 0) this.pendingWorkspaceCleanups.delete(nodeId);
  }

  private listDeferredCleanupNodesForActor(actorId: string, issueId?: string): Set<string> {
    const deferred = new Set<string>();
    const wholeActorKey = remoteSessionKey(actorId, undefined);
    const issueKey = issueId ? remoteSessionKey(actorId, issueId) : undefined;
    for (const [nodeId, byKey] of this.pendingWorkspaceCleanups.entries()) {
      if (byKey.has(wholeActorKey)) {
        deferred.add(nodeId);
        continue;
      }
      if (issueKey) {
        if (byKey.has(issueKey)) deferred.add(nodeId);
      } else {
        for (const entry of byKey.values()) {
          if (entry.actorId === actorId) {
            deferred.add(nodeId);
            break;
          }
        }
      }
    }
    return deferred;
  }

  private deleteSingleRemoteSession(actorId: string, issueId: string): void {
    const k = remoteSessionKey(actorId, issueId);
    this.remoteSessions.delete(k);
    const actorKeys = this.remoteSessionKeysByActor.get(actorId);
    if (actorKeys) {
      actorKeys.delete(k);
      if (actorKeys.size === 0) this.remoteSessionKeysByActor.delete(actorId);
    }
    try { this.turnResultStore?.deleteRemoteSession?.(actorId, issueId); } catch { /* ignore */ }
  }

  private pruneRemoteSessionsForCleanup(
    actorId: string,
    issueId: string | undefined,
    deferredNodes: ReadonlySet<string>,
  ): void {
    if (issueId) {
      if (deferredNodes.size > 0) {
        const k = remoteSessionKey(actorId, issueId);
        const existing = this.remoteSessions.get(k) ?? this.turnResultStore?.getRemoteSession?.(actorId, issueId) ?? null;
        if (existing && deferredNodes.has(existing.nodeId)) return;
      }
      this.deleteSingleRemoteSession(actorId, issueId);
      return;
    }

    const actorKeys = this.remoteSessionKeysByActor.get(actorId);
    if (deferredNodes.size === 0) {
      if (actorKeys) {
        for (const k of actorKeys) this.remoteSessions.delete(k);
        this.remoteSessionKeysByActor.delete(actorId);
      }
      try { this.turnResultStore?.deleteRemoteSession?.(actorId); } catch { /* ignore */ }
      return;
    }

    if (actorKeys) {
      for (const k of [...actorKeys]) {
        const s = this.remoteSessions.get(k);
        if (!s || !deferredNodes.has(s.nodeId)) {
          this.remoteSessions.delete(k);
          actorKeys.delete(k);
        }
      }
      if (actorKeys.size === 0) this.remoteSessionKeysByActor.delete(actorId);
    }
    try {
      for (const s of this.turnResultStore?.listRemoteSessions?.(actorId) ?? []) {
        if (!deferredNodes.has(s.nodeId) && s.issueId) {
          this.turnResultStore?.deleteRemoteSession?.(actorId, s.issueId);
        }
      }
    } catch { /* ignore */ }
  }

  private flushPendingWorkspaceCleanups(nodeId: string, node?: RegisteredNodeState): number {
    const cleanNodeId = nodeId.trim();
    if (!cleanNodeId) return 0;
    const byKey = this.pendingWorkspaceCleanups.get(cleanNodeId);
    if (!byKey || byKey.size === 0) return 0;
    const resolvedNode =
      node ?? this.nodeBridge.getNode?.(cleanNodeId) ?? this.nodeBridge.listNodes().find((n) => n.nodeId === cleanNodeId);
    if (resolvedNode && resolvedNode.transportMode !== 'remote-cas') {
      this.pendingWorkspaceCleanups.delete(cleanNodeId);
      return 0;
    }
    if (typeof this.nodeBridge.cleanupWorkspace !== 'function') return 0;
    let flushed = 0;
    for (const [key, entry] of [...byKey.entries()]) {
      const sent = this.nodeBridge.cleanupWorkspace(cleanNodeId, {
        actorId: entry.actorId,
        ...(entry.issueId ? { issueId: entry.issueId } : {}),
        reason: entry.reason,
      });
      if (!sent) continue;
      byKey.delete(key);
      flushed += 1;
      const remainingDeferred = this.listDeferredCleanupNodesForActor(entry.actorId, entry.issueId);
      this.pruneRemoteSessionsForCleanup(entry.actorId, entry.issueId, remainingDeferred);
      this.log({
        event: 'gateway.node_turn_dispatcher.workspace_cleanup_flushed',
        ts: this.now(),
        nodeId: cleanNodeId,
        actorId: entry.actorId,
        ...(entry.issueId ? { issueId: entry.issueId } : {}),
        reason: entry.reason,
      });
    }
    if (byKey.size === 0) this.pendingWorkspaceCleanups.delete(cleanNodeId);
    return flushed;
  }

  cleanupActorWorkspace(actorId: string, issueId?: string, reason = 'workspace_cleanup'): boolean {
    const cleanActor = actorId.trim();
    if (!cleanActor) return false;
    const cleanIssue = issueId?.trim() || undefined;
    const targetNodes = new Set<string>();
    const sticky = this.stickyNodeByActor.get(cleanActor);
    if (sticky) targetNodes.add(sticky);
    const keys = this.remoteSessionKeysByActor.get(cleanActor);
    if (keys) {
      for (const k of keys) {
        const s = this.remoteSessions.get(k);
        if (s && (!cleanIssue || s.issueId === cleanIssue)) targetNodes.add(s.nodeId);
      }
    }
    try {
      for (const s of this.turnResultStore?.listRemoteSessions?.(cleanActor) ?? []) {
        if (!cleanIssue || s.issueId === cleanIssue) targetNodes.add(s.nodeId);
      }
    } catch { /* best-effort */ }

    let sent = false;
    const deferredNodes = new Set<string>();
    if (typeof this.nodeBridge.cleanupWorkspace === 'function') {
      for (const nodeId of targetNodes) {
        const node = this.nodeBridge.getNode?.(nodeId) ?? this.nodeBridge.listNodes().find((n) => n.nodeId === nodeId);
        if (node && node.transportMode !== 'remote-cas') continue;
        if (this.nodeBridge.cleanupWorkspace(nodeId, { actorId: cleanActor, ...(cleanIssue ? { issueId: cleanIssue } : {}), reason })) {
          sent = true;
          this.clearPendingWorkspaceCleanup(nodeId, cleanActor, cleanIssue);
        } else {
          deferredNodes.add(nodeId);
          this.queuePendingWorkspaceCleanup(nodeId, cleanActor, cleanIssue, reason);
        }
      }
    }
    for (const nodeId of this.listDeferredCleanupNodesForActor(cleanActor, cleanIssue)) {
      deferredNodes.add(nodeId);
    }
    this.pruneRemoteSessionsForCleanup(cleanActor, cleanIssue, deferredNodes);
    return sent;
  }

  forgetActor(actorId: string): void {
    this.placementGrace.delete(actorId);
    this.cleanupActorWorkspace(actorId, undefined, 'actor_terminal');
    this.stickyNodeByActor.delete(actorId);
    this.actorBackoff.delete(actorId);
    this.busyUntil.delete(actorId);
    this.lastOkSeqByActor.delete(actorId);
    this.budgetBlockedNotified.delete(actorId);
    for (const [wtKey, waiters] of this.blockedActorsByWorktree.entries()) {
      waiters.delete(actorId);
      if (waiters.size === 0) this.blockedActorsByWorktree.delete(wtKey);
    }
  }

  onKernelLiveEvent(event: unknown): void {
    if (this.stopping || !event || typeof event !== 'object') return;
    const ev = event as {
      kind?: unknown;
      actorId?: unknown;
      turnId?: unknown;
      text?: unknown;
      meta?: unknown;
    };
    if (ev.kind !== 'status') return;
    const meta = ev.meta && typeof ev.meta === 'object' ? (ev.meta as Record<string, unknown>) : null;
    if (meta?.interrupt === true && typeof ev.actorId === 'string' && ev.actorId.trim()) {
      const actorId = ev.actorId.trim();
      const rec = this.dispatchedByActor.get(actorId);
      if (rec) {
        const eventTurnId = typeof ev.turnId === 'string' && ev.turnId.trim() ? ev.turnId.trim() : undefined;
        if (eventTurnId && rec.turnId !== eventTurnId) return;
        const inboxSeq = typeof meta.inboxSeq === 'number' && Number.isFinite(meta.inboxSeq) ? meta.inboxSeq : undefined;
        if (inboxSeq !== undefined && (rec.oldestInboxSeq === inboxSeq || rec.dispatchedInboxSeqs?.includes(inboxSeq))) {
          return;
        }
        const reason =
          typeof meta.reason === 'string' && meta.reason.trim()
            ? meta.reason.trim()
            : typeof ev.text === 'string' && ev.text.trim()
              ? ev.text.trim()
              : 'interrupted';
        this.cancelActorTurn(actorId, reason);
      }
      return;
    }
    if (this.running) this.wake();
  }
  onNodeRegistered(node?: RegisteredNodeState): void {
    this.syncPollingTimers();
    const nodeIds = node?.nodeId ? [node.nodeId] : this.nodeBridge.connectedNodeIds();
    let adopting = false;
    for (const nodeId of nodeIds) {
      this.revokedNodes.delete(nodeId);
      if (this.wakeEpoch > 0) {
        setBoundedMapLru(this.reconciledNodeWakeEpoch, nodeId, this.wakeEpoch, MAX_RECONCILED_NODE_WAKE_EPOCH_ENTRIES);
      }
      this.flushPendingWorkspaceCleanups(nodeId, node?.nodeId === nodeId ? node : undefined);
      if (this.adoptUntrackedNodeWorktreeLeases(nodeId, { node: node?.nodeId === nodeId ? node : undefined, wakeOnDone: true })) {
        adopting = true;
      }
    }
    if (!adopting) this.wake();
  }
  private resolveNoProgressTimeoutMs(rec: DispatchedActorRecord): number {
    // Local-fs turns have a direct process lifecycle and their own TurnWatchdog.
    // This lease heartbeat timeout is exclusively a remote WebSocket safeguard.
    if (rec.transportMode !== 'remote-cas') return 0;
    if (this.remoteNoProgressTimeoutMs <= 0) return 0;
    const base =
      rec.goals === true || rec.effort === 'persistent'
        ? Math.max(this.remoteNoProgressTimeoutMs, 40 * 60_000)
        : this.remoteNoProgressTimeoutMs;
    const effectiveMax = rec.maxDurationMs ?? this.maxTurnDurationMs;
    return effectiveMax > 0 ? Math.min(base, effectiveMax) : base;
  }

  private recordRemoteLiveContextTelemetry(
    actorId: string,
    turnId: string,
    contextTokens: number,
    contextWindowTokens: number | undefined,
    now: number,
  ): void {
    const db = this.store?.db;
    if (!db) return;
    const dbPath = resolveSqliteDbFilePath(db);
    if (!dbPath) return;
    try {
      const compactBoundary = queryActorPostCompactMetricsLight(db, actorId).latestCompactBoundaryId;
      recordLiveActorContextTelemetry({
        actorId,
        dbPath,
        contextTokens,
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
        compactBoundary,
        turnId,
        nowMs: now,
        env: this.env,
      });
    } catch {
      // Best-effort telemetry must never interfere with turn progress forwarding.
    }
  }

  private clearRemoteLiveContextTelemetry(actorId: string, turnId: string): void {
    const db = this.store?.db;
    if (!db) return;
    const dbPath = resolveSqliteDbFilePath(db);
    if (!dbPath) return;
    try {
      clearLiveActorContextTelemetry({ actorId, dbPath, turnId, env: this.env });
    } catch {
      // Best-effort cleanup
    }
  }

  private heartbeatRemoteTurn(
    actorId: string,
    rec: DispatchedActorRecord,
    opts?: { progressObserved?: boolean },
  ): void {
    if (rec.transportMode !== 'remote-cas' || !rec.kernelTurnLeaseEpoch || !this.rpcFn || this.stopping) return;
    if (this.isAwaitingKernelRestartCompletion(actorId, rec) || this.isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
    const progressObserved = opts?.progressObserved !== false;
    this.trackLeaseOp(this.rpcFn<{ ok: boolean; reason?: string }>({
      op: 'turn.heartbeat', actorId, turnId: rec.turnId,
      leaseEpoch: rec.kernelTurnLeaseEpoch, remoteNodeId: rec.nodeId,
      progressObserved,
    }).then(res => {
      if (res?.ok !== false || this.stopping || this.dispatchedByActor.get(actorId) !== rec) return;
      if (this.isAwaitingKernelRestartCompletion(actorId, rec) || this.isAwaitingPostWakeNodeReconcile(actorId, rec)) return;
      this.log({ event: 'gateway.node_turn_dispatcher.turn_heartbeat_rejected',
        ts: this.now(), actorId, turnId: rec.turnId, reason: res.reason });
      this.cancelActorTurn(actorId, 'kernel_turn_' + (res.reason ?? 'not_owned'), {
        expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
      });
    }, err => this.log({
      event: 'gateway.node_turn_dispatcher.turn_heartbeat_error',
      ts: this.now(), actorId, turnId: rec.turnId, error: String(err),
    })));
  }

  onNodeHeartbeat(node?: RegisteredNodeState, frame?: NodeHeartbeatFrame): void {
    if (node) {
      this.adoptUntrackedNodeWorktreeLeases(node.nodeId, { node, wakeOnDone: true });
      const now = this.now();
      const reportedLeases = frame && Array.isArray(frame.activeLeases)
        ? new Map(frame.activeLeases.map((tok) => [tok.turnId, tok]))
        : null;
      // A dispatcher UDS connection can also be lost without a WS reconnect.
      // Reconcile each dispatched turn against the node's reported active lease set
      // and never let bare transport heartbeats mask a vanished or stalled zero-progress turn.
      for (const [actorId, rec] of [...this.dispatchedByActor.entries()]) {
        if (rec.nodeId !== node.nodeId) continue;
        const lease = this.nodeBridge.getTurnLease(rec.turnId);
        const awaitingSpecial =
          this.isAwaitingKernelRestartCompletion(actorId, rec, lease ?? undefined) ||
          this.isAwaitingPostWakeNodeReconcile(actorId, rec, lease ?? undefined, undefined, now);
        if (reportedLeases && !awaitingSpecial) {
          const reported = reportedLeases.get(rec.turnId);
          const epochMismatch =
            reported !== undefined &&
            lease !== null &&
            reported.leaseEpoch !== lease.leaseEpoch;
          if (!reported || epochMismatch) {
            const pastClaimGrace = rec.ackedAt !== null || now - rec.dispatchedAt >= this.claimGraceMs;
            if (pastClaimGrace) {
              this.log({
                event: 'gateway.node_turn_dispatcher.turn_missing_from_node_heartbeat',
                ts: now, actorId, nodeId: node.nodeId, turnId: rec.turnId,
                epochMismatch,
              });
              this.cancelActorTurn(actorId, 'remote_turn_not_active_on_node', {
                expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
              });
              continue;
            }
          }
          if (reported?.state === 'completing') {
            this.heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
            continue;
          }
        }
        if (lease?.completing === true) {
          this.heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
          continue;
        }
        const noProgressLimitMs = this.resolveNoProgressTimeoutMs(rec);
        const quietAnchor = rec.lastProgressAt ?? rec.ackedAt ?? rec.dispatchedAt;
        if (!awaitingSpecial && noProgressLimitMs > 0 && now - quietAnchor >= noProgressLimitMs) {
          this.log({
            event: 'gateway.node_turn_dispatcher.turn_no_progress_timeout',
            ts: now, actorId, nodeId: node.nodeId, turnId: rec.turnId,
            quietMs: Math.max(0, now - quietAnchor), thresholdMs: noProgressLimitMs,
          });
          this.cancelActorTurn(actorId, 'remote_turn_no_progress_timeout', {
            expectedTurnId: rec.turnId, skipBackoff: true, wake: true,
          });
          continue;
        }
        this.heartbeatRemoteTurn(actorId, rec, { progressObserved: false });
      }
      for (const rt of node.runtimes) {
        const key = `${node.nodeId}\0${rt.agentType}`;
        const cd = this.nodeRuntimeNackCooldown.get(key);
        if (cd && node.lastSeenAt > cd.nackedAtNodeLastSeenAt && node.status !== 'draining' && rt.availableConcurrency > 0) this.nodeRuntimeNackCooldown.delete(key);
      }
    }
    this.wake();
  }
  onTurnAck(turnId: string, accepted: boolean, reason?: string): void {
    const actorId = this.actorByTurnId.get(turnId);
    const rec = actorId ? this.dispatchedByActor.get(actorId) : undefined;
    if (!actorId || !rec || rec.turnId !== turnId) return;
    const now = this.now();
    if (accepted) { rec.ackedAt = now; return; }
    this.applyNodeNackCooldown(actorId, rec, reason ?? 'rejected', now);
  }
  onTurnProgress(frame: TurnProgressFrame, nodeId?: string): void {
    const turnId = typeof frame?.turnId === 'string' ? frame.turnId.trim() : '';
    if (!turnId) return;
    const actorId = this.actorByTurnId.get(turnId);
    const rec = actorId ? this.dispatchedByActor.get(actorId) : undefined;
    if (!actorId || !rec || rec.turnId !== turnId) return;
    const cleanNodeId = typeof nodeId === 'string' ? nodeId.trim() : '';
    if (cleanNodeId && rec.nodeId !== cleanNodeId) return;
    const now = this.now();
    if (rec.ackedAt === null) rec.ackedAt = now;
    rec.lastProgressAt = now;
    if (now - (rec.lastKernelHeartbeatAt ?? 0) >= 10_000) {
      rec.lastKernelHeartbeatAt = now;
      this.heartbeatRemoteTurn(actorId, rec, { progressObserved: true });
    }
    const liveContextTokens = frame.telemetry?.usage?.contextTokens;
    if (typeof liveContextTokens === 'number' && Number.isSafeInteger(liveContextTokens) && liveContextTokens > 0) {
      this.recordRemoteLiveContextTelemetry(
        actorId,
        rec.turnId,
        liveContextTokens,
        frame.telemetry?.contextWindowTokens,
        now,
      );
    }
    const cleanSummary =
      typeof frame.summary === 'string' && frame.summary.trim().length > 0
        ? redactSecrets(frame.summary.trim())
        : undefined;
    if (cleanSummary) {
      if (!rec.progressTail) {
        rec.progressTail = [];
        rec.progressTailBytes = 0;
      }
      const entryBytes = Buffer.byteLength(cleanSummary, 'utf8');
      rec.progressTail.push(cleanSummary);
      rec.progressTailBytes = (rec.progressTailBytes ?? 0) + entryBytes;
      while (
        rec.progressTail.length > MAX_REMOTE_PROGRESS_TAIL_ENTRIES ||
        ((rec.progressTailBytes ?? 0) > MAX_REMOTE_PROGRESS_TAIL_BYTES && rec.progressTail.length > 1)
      ) {
        const dropped = rec.progressTail.shift();
        if (dropped) rec.progressTailBytes = Math.max(0, (rec.progressTailBytes ?? 0) - Buffer.byteLength(dropped, 'utf8'));
      }
    }
    const ts = Number.isFinite(frame.ts) ? frame.ts : now;
    const meta: Record<string, unknown> = {
      nodeId: rec.nodeId,
      ...(rec.transportMode ? { transportMode: rec.transportMode } : {}),
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      progressStatus: frame.status,
      ...(frame.telemetry ? { telemetry: frame.telemetry } : {}),
    };
    const traceEvents = Array.isArray(frame.events) ? frame.events : [];
    if (traceEvents.length > 0) {
      for (const rawEv of traceEvents) {
        const evTs = typeof rawEv.ts === 'number' && Number.isFinite(rawEv.ts) ? rawEv.ts : ts;
        const evText =
          typeof rawEv.text === 'string' && rawEv.text.length > 0
            ? redactSecrets(normalizeRemotePersistedStepPath(rawEv.text))
            : undefined;
        const evDetail =
          typeof rawEv.detail === 'string' && rawEv.detail.trim().length > 0
            ? redactSecrets(normalizeRemotePersistedStepPath(rawEv.detail.trim()))
            : undefined;
        const evCwd =
          typeof rawEv.cwd === 'string' && rawEv.cwd.trim().length > 0
            ? normalizeRemotePersistedStepPath(rawEv.cwd.trim())
            : undefined;
        const evMeta: Record<string, unknown> = {
          ...meta,
          ...(rawEv.callId ? { callId: rawEv.callId } : {}),
          ...(evDetail ? { detail: evDetail } : {}),
          ...(evCwd ? { cwd: evCwd } : {}),
          ...(rawEv.isError === true ? { isError: true } : {}),
        };
        const liveText =
          rawEv.kind === 'tool_start'
            ? (evDetail ?? evText ?? rawEv.toolName)
            : evText;
        this.emitRemoteLiveEvent({
          actorId,
          turnId,
          kind: rawEv.kind,
          ts: evTs,
          ...(liveText !== undefined ? { text: liveText } : {}),
          ...(rawEv.toolName ? { toolName: rawEv.toolName } : {}),
          ...(rawEv.exitCode !== undefined ? { exitCode: rawEv.exitCode } : {}),
          meta: evMeta,
        });
      }
      return;
    }
    if (frame.status === 'streaming' && cleanSummary) {
      this.emitRemoteLiveEvent({
        actorId,
        turnId,
        kind: 'token',
        ts,
        text: cleanSummary,
        meta,
      });
    } else {
      this.emitRemoteLiveEvent({
        actorId,
        turnId,
        kind: 'status',
        ts,
        text: cleanSummary ?? 'running',
        meta,
      });
    }
  }
  private emitRemoteLiveEvent(event: LiveEvent): void {
    if (this.onLiveEvent) {
      try {
        this.onLiveEvent(event);
      } catch (err) {
        this.log({
          event: 'gateway.node_turn_dispatcher.live_event_hook_error',
          ts: this.now(),
          actorId: event.actorId,
          turnId: event.turnId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (this.rpcFn) {
      const rpc = this.rpcFn;
      void Promise.resolve()
        .then(() => rpc({ op: 'live.publish', event }))
        .catch(() => { /* best-effort live event broadcast */ });
    }
  }
  private releaseKernelTurnLease(
    actorId: string,
    turnId: string,
    outcome: 'released' | 'failed' | 'interrupted',
    failureReason?: string,
  ): Promise<void> {
    const lease = this.kernelTurnLeases.get(turnId);
    if (!lease || !this.rpcFn) return Promise.resolve();
    // Retiring leases must not authorize writeback. Keep their exact epochs
    // separately, since recovery can grant a new epoch for the same turnId.
    this.kernelTurnLeases.delete(turnId);
    const key = `${turnId}:${lease.leaseEpoch}`;
    const existing = this.pendingTurnReleases.get(key);
    if (existing) return existing.inFlight ?? Promise.resolve();
    const cleanReason =
      typeof failureReason === 'string' && failureReason.trim().length > 0
        ? redactSecrets(failureReason.trim()).slice(0, 500)
        : undefined;
    const pending: PendingTurnRelease = {
      request: {
        op: 'turn.release', actorId: lease.actorId || actorId, turnId, leaseEpoch: lease.leaseEpoch, outcome,
        ...(cleanReason ? { failureReason: cleanReason } : {}),
      },
      inFlight: null, failures: 0, retryAt: 0,
    };
    this.pendingTurnReleases.set(key, pending);
    return this.sendTurnRelease(key, pending);
  }

  private sendTurnRelease(key: string, pending: PendingTurnRelease): Promise<void> {
    const rpc = this.rpcFn!;
    const task = Promise.resolve()
      .then(() => rpc(pending.request))
      .then(
        () => {
          // A definitive not_active/not_owned also settles a lost reply.
          this.pendingTurnReleases.delete(key);
          if (pending.request.failureReason === 'credential_revoked') this.wake();
        },
        (err) => {
          pending.inFlight = null;
          pending.failures++;
          const delay = this.baseBackoffMs * 2 ** Math.min(pending.failures - 1, 10);
          pending.retryAt = this.now() + Math.min(this.maxBackoffMs, delay);
          this.syncPollingTimers();
          const { actorId, turnId, leaseEpoch, outcome } = pending.request;
          this.log({
            event: 'gateway.node_turn_dispatcher.turn_release_error',
            ts: this.now(), actorId, turnId, leaseEpoch, outcome,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
    pending.inFlight = task;
    this.trackLeaseOp(task);
    return task;
  }
  private buildFailureDiagnostics(input: {
    turnId: string;
    actorId: string;
    nodeId?: string;
    outputSha256?: string;
    progressTail?: readonly string[];
    existingDiagnostics?: string;
  }): string | undefined {
    const sections: string[] = [];
    if (input.existingDiagnostics?.trim()) {
      sections.push(redactSecrets(input.existingDiagnostics.trim()));
    }
    if (input.outputSha256 && isValidSha256Hex(input.outputSha256) && this.workspaceStore?.cas) {
      try {
        const blob = this.workspaceStore.cas.getSync(input.outputSha256);
        if (blob) {
          const parsed = JSON.parse(blob.data.toString('utf8')) as Record<string, unknown>;
          const matchesTurn =
            !parsed.turnId || parsed.turnId === input.turnId;
          const matchesActor =
            !parsed.actorId || parsed.actorId === input.actorId;
          if (parsed && typeof parsed === 'object' && matchesTurn && matchesActor) {
            const stderrSec = formatDiagnosticSection('stderr', parsed.stderr);
            const stdoutSec = formatDiagnosticSection('stdout', parsed.stdout);
            // A completed answer is delivered in full by remoteBoundary.
            const partialSec = parsed.errorCode === 'remote_cas_snapshot_too_large'
              ? null : formatDiagnosticSection('partial_output', parsed.partialOutput ?? parsed.text);
            const diagSec = formatDiagnosticSection('diagnostics', parsed.diagnostics);
            if (stderrSec) sections.push(stderrSec);
            if (stdoutSec) sections.push(stdoutSec);
            if (partialSec) sections.push(partialSec);
            if (diagSec) sections.push(diagSec);
          }
        }
      } catch { /* best-effort diagnostic CAS read */ }
    }
    if (input.progressTail && input.progressTail.length > 0) {
      const joined = input.progressTail.join('\n').trim();
      if (joined) {
        const progressSec = formatDiagnosticSection('progress_tail', joined, 1_500);
        if (progressSec) sections.push(progressSec);
      }
    }
    if (sections.length === 0) return undefined;
    const combined = redactSecrets(sections.join('\n\n'));
    return combined.length > MAX_REMOTE_ERROR_DIAGNOSTICS_CHARS
      ? `${combined.slice(0, MAX_REMOTE_ERROR_DIAGNOSTICS_CHARS)}…`
      : combined;
  }
  private readPersistedTurnResult(turnId: string): NodeTurnResultRecord | null {
    if (!this.turnResultStore) return null;
    try {
      const stored = this.turnResultStore.get(turnId);
      return stored ? normalizeTurnResultRecord(stored) : null;
    } catch (err) {
      this.log({
        event: 'gateway.node_turn_dispatcher.turn_result_read_error',
        ts: this.now(), turnId, error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private persistTurnResult(record: NodeTurnResultRecord): void {
    if (!this.turnResultStore) return;
    try {
      this.turnResultStore.set(record.turnId, record);
    } catch (err) {
      this.log({
        event: 'gateway.node_turn_dispatcher.turn_result_persist_error',
        ts: this.now(), turnId: record.turnId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private recordTurnResult(input: NodeTurnResultRecord): { record: NodeTurnResultRecord; created: boolean } {
    const normalized = normalizeTurnResultRecord({
      ...input, kernelTurnLeaseEpoch: this.kernelTurnLeases.get(input.turnId)?.leaseEpoch ?? input.kernelTurnLeaseEpoch,
    });
    const existing = this.turnResultsById.get(normalized.turnId) ?? this.readPersistedTurnResult(normalized.turnId);
    if (existing) {
      const canUpgradeReopenedCancelled =
        existing.outcome === 'cancelled' &&
        normalized.outcome !== 'cancelled' &&
        this.reopenedCancelledTurnIds.has(normalized.turnId) &&
        (!existing.nodeId || !normalized.nodeId || existing.nodeId === normalized.nodeId) &&
        (!existing.leaseEpoch || !normalized.leaseEpoch || existing.leaseEpoch === normalized.leaseEpoch);
      if (canUpgradeReopenedCancelled) {
        this.reopenedCancelledTurnIds.delete(normalized.turnId);
        const upgraded = normalizeTurnResultRecord({
          ...existing,
          ...normalized,
          kernelTurnLeaseEpoch: existing.kernelTurnLeaseEpoch ?? normalized.kernelTurnLeaseEpoch,
          workspaceBinding: normalized.workspaceBinding ?? existing.workspaceBinding,
          deliverablesBinding: normalized.deliverablesBinding ?? existing.deliverablesBinding,
          transportMode: normalized.transportMode ?? existing.transportMode,
          actorId: normalized.actorId ?? existing.actorId,
          issueId: normalized.issueId ?? existing.issueId,
          nodeId: normalized.nodeId ?? existing.nodeId,
          pinnedNodeId: normalized.pinnedNodeId ?? existing.pinnedNodeId,
          leaseEpoch: normalized.leaseEpoch ?? existing.leaseEpoch,
          inboxSeqs: normalized.inboxSeqs ?? existing.inboxSeqs,
          ...(normalized.outcome === 'ok' ? { error: undefined, diagnostics: undefined } : {}),
        });
        setBoundedLru(this.turnResultsById, upgraded.turnId, upgraded, this.maxStoredTurnResults);
        this.persistTurnResult(upgraded);
        if (this.onTurnResult) {
          try {
            this.onTurnResult(cloneTurnResultRecord(upgraded));
          } catch (err) {
            this.log({
              event: 'gateway.node_turn_dispatcher.turn_result_hook_error',
              ts: this.now(), turnId: upgraded.turnId, error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return { record: upgraded, created: true };
      }
      if (existing.outcome !== normalized.outcome ||
          (existing.nodeId && normalized.nodeId && existing.nodeId !== normalized.nodeId) ||
          (existing.leaseEpoch && normalized.leaseEpoch && existing.leaseEpoch !== normalized.leaseEpoch) ||
          (existing.outputSha256 && normalized.outputSha256 && existing.outputSha256 !== normalized.outputSha256)) {
        return { record: existing, created: false };
      }
      const merged: NodeTurnResultRecord = {
        ...existing,
        kernelTurnLeaseEpoch: existing.kernelTurnLeaseEpoch ?? normalized.kernelTurnLeaseEpoch,
        workspaceBinding: existing.workspaceBinding ?? normalized.workspaceBinding,
        deliverablesBinding: existing.deliverablesBinding ?? normalized.deliverablesBinding,
        transportMode: existing.transportMode ?? normalized.transportMode,
        ...(existing.actorId === undefined && normalized.actorId !== undefined ? { actorId: normalized.actorId } : {}),
        ...(existing.nodeId === undefined && normalized.nodeId !== undefined ? { nodeId: normalized.nodeId } : {}),
        ...(existing.leaseEpoch === undefined && normalized.leaseEpoch !== undefined ? { leaseEpoch: normalized.leaseEpoch } : {}),
        ...(existing.outputSha256 === undefined && normalized.outputSha256 !== undefined ? { outputSha256: normalized.outputSha256 } : {}),
        ...(existing.error === undefined && normalized.error !== undefined ? { error: normalized.error } : {}),
        ...(existing.diagnostics === undefined && normalized.diagnostics !== undefined ? { diagnostics: normalized.diagnostics } : {}),
        ...(input.inboxSeqs !== undefined ? { inboxSeqs: normalized.inboxSeqs } : {}),
      };
      const changed =
        merged.kernelTurnLeaseEpoch !== existing.kernelTurnLeaseEpoch ||
        merged.workspaceBinding !== existing.workspaceBinding ||
        merged.deliverablesBinding !== existing.deliverablesBinding ||
        merged.transportMode !== existing.transportMode ||
        merged.actorId !== existing.actorId ||
        merged.nodeId !== existing.nodeId ||
        merged.leaseEpoch !== existing.leaseEpoch ||
        merged.outputSha256 !== existing.outputSha256 ||
        merged.error !== existing.error ||
        merged.diagnostics !== existing.diagnostics ||
        merged.inboxSeqs !== existing.inboxSeqs;
      setBoundedLru(this.turnResultsById, merged.turnId, merged, this.maxStoredTurnResults);
      if (changed) this.persistTurnResult(merged);
      return { record: merged, created: false };
    }
    setBoundedLru(this.turnResultsById, normalized.turnId, normalized, this.maxStoredTurnResults);
    this.persistTurnResult(normalized);
    if (this.onTurnResult) {
      try {
        this.onTurnResult(cloneTurnResultRecord(normalized));
      } catch (err) {
        this.log({
          event: 'gateway.node_turn_dispatcher.turn_result_hook_error',
          ts: this.now(), turnId: normalized.turnId, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { record: normalized, created: true };
  }

  getTurnResult(turnId: string): NodeTurnResultRecord | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return null;
    const cached = this.turnResultsById.get(cleanTurnId);
    if (cached) return cloneTurnResultRecord(cached);
    const persisted = this.readPersistedTurnResult(cleanTurnId);
    if (persisted) {
      setBoundedLru(this.turnResultsById, persisted.turnId, persisted, this.maxStoredTurnResults);
      return cloneTurnResultRecord(persisted);
    }
    const lease = this.nodeBridge.getTurnLease(cleanTurnId);
    if (lease && !isActiveLeaseState(lease.state) && lease.outcome) {
      if (isBusyCompletion(lease.outcome, lease.error)) return null;
      return normalizeTurnResultRecord({
        turnId: lease.turnId,
        nodeId: lease.nodeId,
        leaseEpoch: lease.leaseEpoch,
        outcome: lease.outcome,
        ...(lease.outputSha256 !== undefined ? { outputSha256: lease.outputSha256 } : {}),
        ...(lease.error !== undefined ? { error: lease.error } : lease.cancelReason !== undefined ? { error: lease.cancelReason } : {}),
        completedAt: lease.completedAt ?? lease.updatedAt,
      });
    }
    return null;
  }

  listTurnResults(opts?: { actorId?: string; limit?: number }): NodeTurnResultRecord[] {
    const filterActorId = opts?.actorId?.trim() || undefined;
    const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 50)));
    const byId = new Map<string, NodeTurnResultRecord>();
    if (this.turnResultStore?.list) {
      try {
        for (const item of this.turnResultStore.list({ actorId: filterActorId, limit })) {
          const norm = normalizeTurnResultRecord(item);
          if (filterActorId && norm.actorId !== filterActorId) continue;
          byId.set(norm.turnId, norm);
        }
      } catch (err) {
        this.log({
          event: 'gateway.node_turn_dispatcher.turn_result_list_error',
          ts: this.now(), error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    for (const item of this.turnResultsById.values()) {
      if (filterActorId && item.actorId !== filterActorId) continue;
      byId.set(item.turnId, item);
    }
    return [...byId.values()]
      .sort((a, b) => b.completedAt - a.completedAt)
      .slice(0, limit)
      .map(cloneTurnResultRecord);
  }

  onTurnComplete(turnId: string, outcome: 'ok' | 'error' | 'cancelled' = 'ok', meta?: NodeTurnCompleteMeta): void {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId) return;
    const actorId = this.actorByTurnId.get(cleanTurnId);
    const rec = actorId ? this.dispatchedByActor.get(actorId) : undefined;
    if (actorId && rec && rec.turnId === cleanTurnId) {
      this.settleGuardedTurn(actorId, rec, outcome, undefined, this.now(), true, meta);
      return;
    }
    const lease = this.nodeBridge.getTurnLease(cleanTurnId);
    if (outcome !== 'cancelled' && !this.pendingDrains.has(cleanTurnId) && this.settledTurnIds.has(cleanTurnId)) {
      this.maybeReopenCancelledRemoteTurn(cleanTurnId, meta?.nodeId ?? lease?.nodeId);
    }
    if (lease && !isActiveLeaseState(lease.state) && !this.hasSettledTurn(cleanTurnId) &&
        this.trySettleUntrackedTurn(lease, meta)) return;
    // The lease transition may already have released the dispatch guard.
    if (isBusyCompletion(outcome, meta?.error ?? lease?.error)) return;
    this.recordTurnResult({
      turnId: cleanTurnId,
      ...(meta?.actorId !== undefined ? { actorId: meta.actorId } : {}),
      ...(meta?.nodeId !== undefined ? { nodeId: meta.nodeId } : lease?.nodeId !== undefined ? { nodeId: lease.nodeId } : {}),
      ...(meta?.leaseEpoch !== undefined ? { leaseEpoch: meta.leaseEpoch } : lease?.leaseEpoch !== undefined ? { leaseEpoch: lease.leaseEpoch } : {}),
      outcome,
      ...(meta?.outputSha256 !== undefined ? { outputSha256: meta.outputSha256 } : lease?.outputSha256 !== undefined ? { outputSha256: lease.outputSha256 } : {}),
      ...(meta?.error !== undefined ? { error: meta.error } : lease?.error !== undefined ? { error: lease.error } : {}),
      completedAt: meta?.completedAt ?? lease?.completedAt ?? this.now(),
    });
  }
  private releaseTurnBudgetReservation(turnId: string): void {
    const actorId = this.pendingBudgetTurns.get(turnId);
    if (!actorId) return;
    this.pendingBudgetTurns.delete(turnId);
    if (this.rpcFn) {
      this.trackLeaseOp(this.rpcFn({ op: 'workspace_budget.release', actorId, turnId })
        .then(() => {}, err => {
          // An unclaimed handoff also expires if the connection is lost.
          this.log({ event: 'gateway.node_turn_dispatcher.budget_release_error', ts: this.now(),
            actorId, turnId, error: err instanceof Error ? err.message : String(err) });
        }));
    } else if (this.store?.db) {
      releaseWorkspaceBudgetReservation(this.store.db, workspaceTurnReservationId(actorId, turnId));
    }
    this.invalidateBudgetExhaustedState();
  }

  private invalidateBudgetExhaustedState(): void {
    this.budgetExhaustedCache = null;
    this.budgetExhaustedIdleBackoff = null;
  }

  onSettingsUpdated(): void {
    this.invalidateBudgetExhaustedState();
    this.wake();
  }

  private resolveBilledWorkspaceBudgetBlock(
    settings: Record<string, unknown>,
    now: number,
  ): WorkspaceBudgetBlockDetail | null {
    const db = this.store?.db;
    if (!db) return null;
    const limits = budgetLimits(settings);
    if (!limits.dailyBudgetCents && !limits.monthlyBudgetCents) {
      this.invalidateBudgetExhaustedState();
      return null;
    }
    const dbVersion = readDbVersionSnapshot(db);
    const currentInFlight = getWorkspaceBudgetInFlightCents(db, now);
    const cached = this.budgetExhaustedCache;
    if (
      cached &&
      cached.dailyBudgetCents === limits.dailyBudgetCents &&
      cached.monthlyBudgetCents === limits.monthlyBudgetCents &&
      now >= cached.checkedAt &&
      now < cached.expiresAt &&
      now < cached.detail.resetAt &&
      currentInFlight >= cached.inFlightCents &&
      dbVersion !== null &&
      cached.dbVersion !== null &&
      dbVersion.dataVersion === cached.dbVersion.dataVersion &&
      dbVersion.schemaVersion === cached.dbVersion.schemaVersion &&
      dbVersion.totalChanges === cached.dbVersion.totalChanges
    ) {
      return cached.detail;
    }
    const detail = workspaceBudgetBlockDetail(db, settings, 'billed', now);
    if (!detail) {
      this.invalidateBudgetExhaustedState();
      return null;
    }
    this.budgetExhaustedCache = {
      detail,
      dailyBudgetCents: limits.dailyBudgetCents,
      monthlyBudgetCents: limits.monthlyBudgetCents,
      inFlightCents: detail.inFlightCents,
      checkedAt: now,
      expiresAt: Math.min(now + DEFAULT_BUDGET_EXHAUSTED_CACHE_MS, detail.resetAt),
      dbVersion,
    };
    return detail;
  }

  private shouldSkipTimerTickDueToBudgetExhaustion(): boolean {
    const backoff = this.budgetExhaustedIdleBackoff;
    if (!backoff) return false;
    if (
      this.customListRunnable ||
      !this.store?.db ||
      this.dispatchedByActor.size > 0 ||
      this.pendingDrains.size > 0 ||
      this.pendingTurnReleases.size > 0
    ) {
      this.budgetExhaustedIdleBackoff = null;
      return false;
    }
    const now = this.now();
    if (now >= backoff.resetAt) {
      this.invalidateBudgetExhaustedState();
      return false;
    }
    if (now >= backoff.until) {
      return false;
    }
    const settings = this.getSettings() ?? null;
    const limits = budgetLimits(settings ?? {});
    if (
      limits.dailyBudgetCents !== backoff.dailyBudgetCents ||
      limits.monthlyBudgetCents !== backoff.monthlyBudgetCents
    ) {
      this.invalidateBudgetExhaustedState();
      return false;
    }
    if (getWorkspaceBudgetInFlightCents(this.store.db, now) < backoff.inFlightCents) {
      this.invalidateBudgetExhaustedState();
      return false;
    }
    const dbVersion = readDbVersionSnapshot(this.store.db);
    if (
      !dbVersion ||
      dbVersion.dataVersion !== backoff.dbVersion.dataVersion ||
      dbVersion.schemaVersion !== backoff.dbVersion.schemaVersion ||
      dbVersion.totalChanges !== backoff.dbVersion.totalChanges
    ) {
      this.invalidateBudgetExhaustedState();
      return false;
    }
    const connectedNodesKey = this.nodeBridge.connectedNodeIds().slice().sort().join('\0');
    if (connectedNodesKey !== backoff.connectedNodesKey) {
      this.budgetExhaustedIdleBackoff = null;
      return false;
    }
    const policy = this.resolvePolicy();
    if (policy.mode !== backoff.policyMode || this.resolveCurrentPolicyDoc() !== backoff.policyDoc) {
      this.budgetExhaustedIdleBackoff = null;
      return false;
    }
    return true;
  }

  private updateBudgetExhaustedIdleBackoff(input: {
    readonly allBudgetBlocked: boolean;
    readonly detail: WorkspaceBudgetBlockDetail | null;
    readonly settings: Record<string, unknown>;
    readonly connectedIds: readonly string[];
    readonly policyMode: string;
    readonly policyDoc: LeafRuntimePolicy | null;
    readonly now: number;
  }): void {
    if (
      !input.allBudgetBlocked ||
      !input.detail ||
      this.customListRunnable ||
      !this.store?.db ||
      this.dispatchedByActor.size > 0 ||
      this.pendingDrains.size > 0 ||
      this.pendingTurnReleases.size > 0
    ) {
      this.budgetExhaustedIdleBackoff = null;
      return;
    }
    const dbVersion = readDbVersionSnapshot(this.store.db);
    if (!dbVersion) {
      this.budgetExhaustedIdleBackoff = null;
      return;
    }
    const limits = budgetLimits(input.settings);
    const prev = this.budgetExhaustedIdleBackoff;
    const sameStreak =
      prev !== null &&
      prev.dailyBudgetCents === limits.dailyBudgetCents &&
      prev.monthlyBudgetCents === limits.monthlyBudgetCents &&
      prev.dbVersion.dataVersion === dbVersion.dataVersion &&
      prev.dbVersion.schemaVersion === dbVersion.schemaVersion &&
      prev.dbVersion.totalChanges === dbVersion.totalChanges;
    const nextStreak = sameStreak ? Math.min(prev.streak + 1, 6) : 1;
    const backoffMs = Math.min(
      DEFAULT_BUDGET_EXHAUSTED_BACKOFF_MAX_MS,
      DEFAULT_BUDGET_EXHAUSTED_BACKOFF_BASE_MS * (2 ** (nextStreak - 1)),
    );
    this.budgetExhaustedIdleBackoff = {
      dailyBudgetCents: limits.dailyBudgetCents,
      monthlyBudgetCents: limits.monthlyBudgetCents,
      inFlightCents: input.detail.inFlightCents,
      dbVersion,
      connectedNodesKey: input.connectedIds.slice().sort().join('\0'),
      policyMode: input.policyMode,
      policyDoc: input.policyDoc,
      resetAt: input.detail.resetAt,
      until: Math.min(input.now + backoffMs, input.detail.resetAt),
      streak: nextStreak,
    };
  }

  private clearBudgetBlockedNotice(actorId: string): void {
    if (this.budgetBlockedNotified.delete(actorId) && this.rpcFn) {
      void this.rpcFn({ op: 'actor.patch', actorId, patch: { statusLine: null } }).catch(() => {});
    }
  }

  private notifyBudgetBlocked(
    detail: WorkspaceBudgetBlockDetail,
    actorId: string,
    issueId: string | undefined,
    now: number,
  ): void {
    if (this.lastError !== detail.reason) {
      this.log({ event: 'gateway.node_turn_dispatcher.budget_blocked', ts: now, reason: detail.reason, actorId });
    }
    this.lastError = detail.reason;
    const windowKey = `${detail.period}:${detail.resetAt}`;
    if (this.budgetBlockedNotified.get(actorId) !== windowKey) {
      setBoundedMapLru(this.budgetBlockedNotified, actorId, windowKey, MAX_BUDGET_BLOCKED_NOTIFIED_ENTRIES);
      if (this.rpcFn) {
        const statusLine = `[budget_exceeded] ${detail.reason}`.slice(0, 200);
        void this.rpcFn({ op: 'actor.patch', actorId, patch: { statusLine } }).catch(() => {});
        const bj = new Date(detail.resetAt + 8 * 3_600_000);
        const pad = (n: number) => String(n).padStart(2, '0');
        const resetLabel = `北京时间 ${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
        const issueSuffix = issueId ? `（工单 ${issueId}）` : '';
        const text = `【任务因工作区预算上限已暂停等待】${actorId}${issueSuffix} 已暂停跨机派发：${detail.reason}\n调整预算上限或等待新周期重置（预计 ${resetLabel}）后，任务将自动恢复继续执行。`;
        void this.rpcFn({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'system',
            kind: 'alert',
            readUrgency: 'now',
            ...(issueId ? { refId: issueId } : {}),
            dedupKey: `workspace_budget_blocked:${actorId}:${windowKey}`,
            payload: {
              event: 'runner.workspace_budget_blocked',
              priority: 'high',
              severity: 'warning',
              text,
              actorId,
              ...(issueId ? { issueId } : {}),
              reason: detail.reason,
              period: detail.period,
              resetAt: detail.resetAt,
            },
          },
        }).catch(() => {});
      }
    }
  }

  private async readRemoteCasOutputAsync(
    receipt: Pick<NodeTurnResultRecord, 'outputSha256' | 'nodeId'>,
    turnId: string,
    actorId: string,
    failed: boolean,
  ): Promise<Record<string, unknown> | null> {
    if (!receipt.outputSha256) return null;
    if (!failed) {
      const blob = this.workspaceStore?.cas ? await this.workspaceStore.cas.get(receipt.outputSha256) : null;
      if (!blob) throw new Error('remote_cas_missing_output');
      const output = JSON.parse(blob.data.toString('utf8'));
      if (!output || typeof output !== 'object' || output.turnId !== turnId || output.actorId !== actorId || output.nodeId !== receipt.nodeId) {
        throw new Error('remote_cas_invalid_output');
      }
      return output as Record<string, unknown>;
    }
    if (!isValidSha256Hex(receipt.outputSha256) || !this.workspaceStore?.cas) return null;
    try {
      const blob = await this.workspaceStore.cas.get(receipt.outputSha256);
      if (!blob) return null;
      const parsed = JSON.parse(blob.data.toString('utf8'));
      if (
        parsed &&
        typeof parsed === 'object' &&
        (!parsed.turnId || parsed.turnId === turnId) &&
        (!parsed.actorId || parsed.actorId === actorId) &&
        (!parsed.nodeId || !receipt.nodeId || parsed.nodeId === receipt.nodeId)
      ) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* best-effort usage/metrics read on failed turn */ }
    return null;
  }

  private extractRemoteCasOutputMetrics(output: Record<string, unknown>, turnId: string, issueId?: string): {
    costCents: number;
    spendItem?: BoundarySpendAccountingItem;
    metrics: Record<string, unknown>;
  } {
    const metrics: Record<string, unknown> = {};
    let model: string | undefined;
    const durationMs = output.durationMs ?? output.latencyMs;
    if (Number.isSafeInteger(durationMs) && (durationMs as number) >= 0) metrics.durationMs = durationMs;
    const rawModel = output.model || output.runtimeId;
    if (typeof rawModel === 'string' && rawModel.trim()) {
      model = redactSecrets(rawModel.slice(0, 256));
      metrics.model = model;
    }
    const usage = readTurnUsage(output.usage);
    if (!usage) return { costCents: 0, metrics };
    const local = output.runtimeId === 'ollama' || output.runtimeId === 'lmstudio';
    const costMicrocents = local ? 0 : Math.round((usage.costUsd ?? 0) * 1e8);
    const costCents = Math.round(costMicrocents / 1e6);
    metrics.usage = { ...usage, costCents };
    if (usage.contextTokens) metrics.contextTokens = usage.contextTokens;
    metrics.billingMode = local ? 'local_free' : output.runtimeId === 'api' || usage.costUsd ? 'billed' : 'subscription_estimated';
    if (local) metrics.localFree = true;
    const estimate = output.subscriptionEstimatedCents;
    if (metrics.billingMode === 'subscription_estimated' && typeof estimate === 'number' &&
        Number.isSafeInteger(estimate) && estimate >= 0) {
      metrics.subscriptionEstimatedCents = estimate;
    }
    if (!Number.isSafeInteger(costMicrocents) || (!costMicrocents && !metrics.subscriptionEstimatedCents &&
        !usage.inputTokens && !usage.outputTokens && !usage.cacheReadTokens && !usage.cacheWriteTokens)) {
      return { costCents, metrics };
    }
    return {
      costCents, metrics,
      spendItem: {
        accountingId: `remote-cas:${turnId}`,
        kind: 'main',
        costCents,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        apiUsage: {
          costMicrocents,
          model: model ?? 'unknown',
          ...(issueId ? { issueId } : {}),
          cacheReadTokens: usage.cacheReadTokens ?? 0,
          cacheWriteTokens: usage.cacheWriteTokens ?? 0,
          inputTokensIncludesCache: usage.inputTokensIncludesCache,
          ...(local ? { localFree: true } : {}),
          ...(metrics.billingMode === 'subscription_estimated'
            ? { subscriptionEstimatedCents: Number(metrics.subscriptionEstimatedCents ?? 0) } : {}),
        },
      },
    };
  }

  private reconcileNonTerminalRemoteSpend(
    actorId: string,
    turnId: string,
    receipt: Pick<NodeTurnResultRecord, 'outputSha256' | 'nodeId' | 'issueId'>,
  ): Promise<void> | null {
    if (
      !this.commitBoundary ||
      !this.store?.db ||
      !receipt.outputSha256 ||
      !isValidSha256Hex(receipt.outputSha256) ||
      !this.workspaceStore?.cas
    ) {
      return null;
    }
    const commit = this.commitBoundary;
    return (async () => {
      const output = await this.readRemoteCasOutputAsync(receipt, turnId, actorId, true);
      if (!output) return;
      const { spendItem } = this.extractRemoteCasOutputMetrics(output, turnId, receipt.issueId);
      if (!spendItem) return;
      await commit({
        actorId,
        idempotencyKey: `remote-cas-spend:${turnId}`,
        spendReconciliationOnly: true,
        spendItems: [spendItem],
      });
    })()
      .catch((err) => {
        this.log({
          event: 'gateway.node_turn_dispatcher.remote_cas_failed_spend_reconcile_error',
          ts: this.now(),
          actorId,
          turnId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  onTurnReleased(turnId: string): void {
    const actorId = this.actorByTurnId.get(turnId);
    if (!actorId) {
      this.releaseTurnBudgetReservation(turnId);
      return;
    }
    this.actorByTurnId.delete(turnId);
    const rec = this.dispatchedByActor.get(actorId);
    if (rec?.turnId === turnId) {
      this.dispatchedByActor.delete(actorId);
      this.resolvedCliIdByActor.delete(actorId);
      this.releaseTurnBudgetReservation(turnId);
      this.stopAndReleaseWorktreeLease(turnId, rec.worktreeLease, 'turn_released');
      void this.releaseKernelTurnLease(actorId, turnId, 'released', 'turn_released');
    }
  }
  onNodeDisconnected(nodeId: string): void {
    this.maybeDetectSystemWake(this.now());
    clearTimeout(this.adoptionRetries.get(nodeId));
    this.adoptionRetries.delete(nodeId);
    let releasedAny = false;
    for (const [actorId, rec] of this.dispatchedByActor.entries()) {
      if (rec.nodeId !== nodeId) continue;
      const lease = this.nodeBridge.getTurnLease(rec.turnId);
      if (lease === null || !isActiveLeaseState(lease.state)) {
        this.dispatchedByActor.delete(actorId); this.resolvedCliIdByActor.delete(actorId); this.actorByTurnId.delete(rec.turnId); releasedAny = true;
        this.releaseTurnBudgetReservation(rec.turnId);
        this.stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, 'node_disconnected');
        void this.releaseKernelTurnLease(actorId, rec.turnId, 'interrupted', 'node_disconnected');
      }
    }
    const prefix = `${nodeId}\0`;
    for (const key of this.nodeRuntimeNackCooldown.keys()) {
      if (key.startsWith(prefix)) this.nodeRuntimeNackCooldown.delete(key);
    }
    if (releasedAny || this.rpcFn) this.wake();
    else this.syncPollingTimers();
  }

  private trackLeaseOp(task: Promise<void>): void {
    this.inFlightLeaseOps.add(task);
    void task.finally(() => { this.inFlightLeaseOps.delete(task); });
  }

  private listBridgeActiveTurnLeases(nodeId: string): TurnLeaseRecord[] {
    const byTurn = new Map<string, TurnLeaseRecord>();
    if (typeof this.nodeBridge.listActiveTurnLeases === 'function') {
      for (const l of this.nodeBridge.listActiveTurnLeases(nodeId)) {
        if (isActiveLeaseState(l.state)) byTurn.set(l.turnId, l);
      }
    } else {
      const leaseMachine = this.nodeBridge.wssServer?.leaseMachine;
      if (leaseMachine && typeof leaseMachine.listActiveLeases === 'function') {
        for (const l of leaseMachine.listActiveLeases(nodeId)) {
          if (isActiveLeaseState(l.state)) byTurn.set(l.turnId, l);
        }
      }
    }
    const reopenedWss = this.nodeBridge.wssServer as (typeof this.nodeBridge.wssServer & ReopenedLeaseAwareWssServer) | undefined;
    if (typeof reopenedWss?.listReopenedActiveLeases === 'function') {
      for (const l of reopenedWss.listReopenedActiveLeases(nodeId)) {
        if (!isActiveLeaseState(l.state)) continue;
        const prev = byTurn.get(l.turnId);
        if (!prev || prev.leaseEpoch <= l.leaseEpoch) byTurn.set(l.turnId, l);
      }
    }
    return [...byTurn.values()];
  }

  private savePersistedDispatchedTurn(meta: PersistedDispatchedTurnMeta): void {
    if (!this.turnResultStore?.saveDispatchedTurn) return;
    try {
      this.turnResultStore.saveDispatchedTurn(meta);
    } catch {
      // Best-effort persistence; never fail live turn dispatch.
    }
  }

  private getPersistedDispatchedTurn(turnId: string): PersistedDispatchedTurnMeta | null {
    if (!this.turnResultStore?.getDispatchedTurn) return null;
    try {
      return this.turnResultStore.getDispatchedTurn(turnId);
    } catch {
      return null;
    }
  }

  private deletePersistedDispatchedTurn(turnId: string): void {
    if (!this.turnResultStore?.deleteDispatchedTurn) return;
    try {
      this.turnResultStore.deleteDispatchedTurn(turnId);
    } catch {
      // Best-effort cleanup.
    }
  }

  private releaseBusyTurn(actorId: string, turnId: string, now: number, allowWake = true): void {
    void this.releaseKernelTurnLease(actorId, turnId, 'released');
    // Replayed completion and worktree adoption can both observe the same lease.
    // Hold only this actor across heartbeat/adoption wakes, leaving root eligible.
    if ((this.busyUntil.get(actorId) ?? 0) > now) return;
    setBoundedLru(this.busyUntil, actorId, now + this.nackCooldownMs, this.maxTrackedActors);
    if (allowWake) this.scheduleDelayedWake(this.nackCooldownMs);
  }

  private releaseAdoptedTurn(actorId: string, lease: TurnLeaseRecord): void {
    // Checkpoint delivery may have taken over settlement while adoption
    // awaited the lease list or inbox. It owns release even after finishing.
    if (this.hasSettledTurn(lease.turnId)) return;
    setBoundedLru(this.settledTurnIds, lease.turnId, this.now(), this.maxTrackedActors);
    if (isBusyCompletion(lease.outcome, lease.error)) {
      this.releaseBusyTurn(actorId, lease.turnId, this.now());
      return;
    }
    const outcome = lease.state === 'cancelled' ? 'interrupted' : lease.outcome === 'error' ? 'failed' : 'released';
    void this.releaseKernelTurnLease(actorId, lease.turnId, outcome, lease.cancelReason ?? lease.error);
  }

  private recoverCancelledRemoteTurnMeta(turnId: string, nodeId?: string): PersistedDispatchedTurnMeta | null {
    const cleanTurnId = turnId.trim();
    if (!cleanTurnId || this.pendingDrains.has(cleanTurnId)) return null;
    const prior = this.turnResultsById.get(cleanTurnId) ?? this.readPersistedTurnResult(cleanTurnId);
    if (!prior || prior.outcome !== 'cancelled' || prior.transportMode !== 'remote-cas' || !prior.actorId) {
      return null;
    }
    const effectiveNodeId = nodeId?.trim() || prior.nodeId;
    if (!effectiveNodeId || (prior.nodeId && prior.nodeId !== effectiveNodeId)) {
      return null;
    }
    const running = this.queryRunningTurnAttemptByTurnId(cleanTurnId);
    const recoverable = running
      ? null
      : this.queryRecoverableKernelRestartAttemptByTurnId(cleanTurnId, effectiveNodeId, prior.actorId);
    if (!running && !recoverable) return null;
    const actorId = running?.actorId ?? recoverable?.actorId ?? prior.actorId;
    if (actorId !== prior.actorId) return null;
    const seqs = prior.inboxSeqs?.length ? [...prior.inboxSeqs] : recoverable?.inboxSeqs;
    return {
      turnId: cleanTurnId,
      actorId,
      ...(prior.issueId ? { issueId: prior.issueId } : {}),
      nodeId: effectiveNodeId,
      ...(prior.pinnedNodeId ? { pinnedNodeId: prior.pinnedNodeId } : {}),
      ...(prior.leaseEpoch !== undefined ? { leaseEpoch: prior.leaseEpoch } : {}),
      ...((running?.leaseEpoch ?? recoverable?.receiptEpoch ?? prior.kernelTurnLeaseEpoch) !== undefined
        ? { kernelTurnLeaseEpoch: running?.leaseEpoch ?? recoverable?.receiptEpoch ?? prior.kernelTurnLeaseEpoch }
        : {}),
      ...(prior.workspaceBinding ? { workspaceBinding: prior.workspaceBinding } : {}),
      ...(prior.deliverablesBinding ? { deliverablesBinding: prior.deliverablesBinding } : {}),
      transportMode: 'remote-cas',
      oldestInboxSeq: seqs?.[0] ?? null,
      ...(seqs?.length ? { inboxSeqs: seqs } : {}),
      dispatchedAt: running?.startedAt ?? recoverable?.startedAt ?? prior.completedAt,
    };
  }

  private maybeReopenCancelledRemoteTurn(turnId: string, nodeId?: string): PersistedDispatchedTurnMeta | null {
    const meta = this.recoverCancelledRemoteTurnMeta(turnId, nodeId);
    if (!meta) return null;
    this.settledTurnIds.delete(meta.turnId);
    addBoundedSetFifo(this.reopenedCancelledTurnIds, meta.turnId, MAX_REOPENED_CANCELLED_TURN_IDS);
    return meta;
  }

  private async resolveAdoptedTurnInbox(
    actorId: string,
    turnId: string,
    acquiredAt: number,
    resolvedNode: RegisteredNodeState | null,
    fallbackPersisted?: PersistedDispatchedTurnMeta | null,
  ): Promise<AdoptedTurnInbox> {
    const saved = this.getPersistedDispatchedTurn(turnId) ?? fallbackPersisted ?? null;
    const persisted = saved?.actorId === actorId ? saved : null;
    const transportMode = resolvedNode?.transportMode ?? persisted?.transportMode;
    const claimed = this.store?.db && transportMode === 'remote-cas'
      ? queryAdoptedActorInboxSeqsFromDb(this.store.db, this.stmtCache, actorId, turnId)
      : undefined;
    if (claimed || persisted) {
      const seqs = claimed ?? (persisted && resolveDispatchedInboxSeqs(persisted, persisted.oldestInboxSeq));
      return {
        workspaceBinding: persisted?.workspaceBinding,
        deliverablesBinding: persisted?.deliverablesBinding,
        ...(Array.isArray(persisted?.blobRefs) ? { blobRefs: persisted.blobRefs } : {}),
        ...(persisted?.inputManifestSha256 ? { inputManifestSha256: persisted.inputManifestSha256 } : {}),
        oldestInboxSeq: seqs?.[0] ?? null,
        ...(transportMode === 'remote-cas' && seqs?.length ? { dispatchedInboxSeqs: seqs } : {}),
        ...(transportMode ? { transportMode } : {}),
      };
    }

    if (!this.store?.db && this.customListRunnable) {
      try {
        const runnable = await this.customListRunnable({
          now: Number.isFinite(acquiredAt) && acquiredAt > 0 ? Math.floor(acquiredAt) : this.now(),
          limit: this.batchLimit,
          soonWakeupMs: this.soonWakeupMs,
        });
        const match = runnable.find((c) => c.actorId?.trim() === actorId);
        if (match) {
          const candidateSeq = match.inboxSeqs?.[0] ?? match.oldestInboxSeq ?? null;
          const seqs =
            transportMode === 'remote-cas'
              ? resolveDispatchedInboxSeqs(match, candidateSeq)
              : undefined;
          return {
            oldestInboxSeq: candidateSeq,
            ...(seqs && seqs.length > 0 ? { dispatchedInboxSeqs: seqs } : {}),
            ...(transportMode ? { transportMode } : {}),
          };
        }
      } catch {
        // Ignore custom listRunnable failures during adoption fallback.
      }
    }

    return {
      oldestInboxSeq: null,
      ...(transportMode ? { transportMode } : {}),
    };
  }

  private isAdoptedRoot(actorId: string): boolean {
    try {
      return this.store?.db.prepare('SELECT kind FROM actors WHERE id = ?').get(actorId)?.kind === 'root';
    } catch {
      return false;
    }
  }

  private resolveAdoptedCliId(
    actorId: string,
    persisted: PersistedDispatchedTurnMeta | null | undefined,
    resolvedNode: RegisteredNodeState | null,
  ): string | null {
    // Persisted dispatch metadata is authoritative. This is required for
    // generic remote-cas runtimes whose advertised agentType is `default`.
    const persistedCliId = normalizeCliCatalogId(persisted?.cliId);
    if (persistedCliId) return persistedCliId;

    // Legacy records may predate cliId. Re-run the normal actor routing plan
    // when the Kernel DB is available so the fallback follows current model /
    // settings policy instead of trusting a generic node advertisement.
    if (this.store?.db) {
      try {
        const row = this.store.db.prepare('SELECT kind, model FROM actors WHERE id = ?').get(actorId) as
          | { kind?: unknown; model?: unknown }
          | undefined;
        const candidate: RunnableActorCandidate = {
          actorId,
          kind: typeof row?.kind === 'string' && row.kind.trim() ? row.kind.trim() : 'worker',
          model: typeof row?.model === 'string' && row.model.trim() ? row.model.trim() : null,
          ...(persisted?.issueId ? { issueId: persisted.issueId } : {}),
        };
        const settings = this.getSettings() ?? null;
        const routing = resolveActorRoutingPlan(candidate, {
          policy: this.resolveCurrentPolicyDoc(), settings, env: this.env,
        });
        const routeCliId = normalizeCliCatalogId(routing.executionPlan.rawCli);
        if (routeCliId) return routeCliId;
      } catch {
        // Fall through to the advertised runtime for legacy/minimal stores.
      }
    }

    // A concrete runtime is a safe final fallback. Never let `default` erase
    // a known persisted or route-derived CLI identity.
    return normalizeCliCatalogId(resolvedNode?.runtimes[0]?.agentType);
  }

  private adoptUntrackedNodeWorktreeLeases(
    nodeId: string,
    opts?: { node?: RegisteredNodeState; hintTurnIds?: readonly string[]; wakeOnDone?: boolean },
  ): boolean {
    if (this.stopping || !this.rpcFn) return false;
    const untrackedTurnIds = new Set<string>();
    for (const turnId of opts?.hintTurnIds ?? []) {
      if (turnId && !this.actorByTurnId.has(turnId)) untrackedTurnIds.add(turnId);
    }
    for (const lease of this.listBridgeActiveTurnLeases(nodeId)) {
      if (!this.actorByTurnId.has(lease.turnId)) untrackedTurnIds.add(lease.turnId);
    }
    if (untrackedTurnIds.size === 0) return false;

    const inFlightSet = this.adoptingNodeTurnIds.get(nodeId);
    if (this.adoptingNodePromises.has(nodeId)) {
      let hasNew = false;
      for (const turnId of untrackedTurnIds) {
        if (!inFlightSet?.has(turnId)) {
          inFlightSet?.add(turnId);
          hasNew = true;
        }
      }
      if (hasNew) this.adoptingNodeRecheck.add(nodeId);
      return true;
    }

    clearTimeout(this.adoptionRetries.get(nodeId));
    this.adoptionRetries.delete(nodeId);
    const trackedSet = new Set<string>(untrackedTurnIds);
    this.adoptingNodeTurnIds.set(nodeId, trackedSet);
    const rpc = this.rpcFn;
    const task = (async () => {
      try {
        const res = await rpc<WorktreeLeaseListResponse>({
          op: 'worktree_lease.list',
          nodeId,
          activeOnly: true,
        });
        if (this.stopping) return;
        const leases = Array.isArray(res?.leases) ? res.leases : [];
        const resolvedNode =
          opts?.node ??
          this.nodeBridge.getNode?.(nodeId) ??
          this.nodeBridge.listNodes().find((n) => n.nodeId === nodeId) ??
          null;
        const adoptedWorktreeTurnIds = new Set<string>();
        for (const wl of leases) {
          const turnId = wl.turnId?.trim();
          if (!turnId || wl.nodeId !== nodeId) continue;
          if (wl.status !== 'active' && wl.status !== 'waiting_node') continue;
          adoptedWorktreeTurnIds.add(turnId);
          if (this.actorByTurnId.has(turnId)) continue;

          const turnLease = this.nodeBridge.getTurnLease(turnId);
          const matched = (turnLease !== null && turnLease.nodeId === nodeId) || trackedSet.has(turnId);
          if (!matched) continue;

          const reopenedWorktreeMeta =
            turnLease?.completing === true && this.settledTurnIds.has(turnId) && !this.pendingDrains.has(turnId)
              ? this.maybeReopenCancelledRemoteTurn(turnId, nodeId)
              : null;
          const persistedForWorktree = this.getPersistedDispatchedTurn(turnId) ?? reopenedWorktreeMeta;
          const adoptedWorktreeLease: DispatchedWorktreeLease = {
            leaseId: wl.leaseId,
            leaseEpoch: wl.leaseEpoch,
            worktreePath: wl.worktreePath,
            ttlMs: this.worktreeLeaseTtlMs,
          };
          const adoptedInbox = await this.resolveAdoptedTurnInbox(
            wl.actorId,
            turnId,
            wl.acquiredAt,
            resolvedNode,
            persistedForWorktree,
          );
          if (this.stopping) return;
          if (this.actorByTurnId.has(turnId)) continue;
          if (this.hasSettledTurn(turnId)) {
            this.stopAndReleaseWorktreeLease(turnId, adoptedWorktreeLease, 'adopted_already_settled');
            continue;
          }
          const trackedKernelLease = this.ensureKernelTurnLeaseTracked(
            wl.actorId,
            turnId,
            persistedForWorktree?.kernelTurnLeaseEpoch,
            nodeId,
          );
          const latestTurnLease = this.nodeBridge.getTurnLease(turnId);
          if (latestTurnLease === null && turnLease !== null) {
            this.stopAndReleaseWorktreeLease(turnId, adoptedWorktreeLease, 'adopted_lease_missing');
            void this.releaseKernelTurnLease(wl.actorId, turnId, 'interrupted', 'adopted_lease_missing');
            this.deletePersistedDispatchedTurn(turnId);
            continue;
          }
          const effectiveTurnLease = latestTurnLease ?? turnLease;
          if (effectiveTurnLease && !isActiveLeaseState(effectiveTurnLease.state)) {
            this.stopAndReleaseWorktreeLease(turnId, adoptedWorktreeLease, `adopted_already_${effectiveTurnLease.state}`);
            this.settleRecoveredTurn(wl.actorId, effectiveTurnLease, persistedForWorktree, adoptedInbox);
            continue;
          }
          const existingActorRec = this.dispatchedByActor.get(wl.actorId);
          if (existingActorRec && existingActorRec.turnId !== turnId) {
            const existingLease = this.nodeBridge.getTurnLease(existingActorRec.turnId);
            if (existingLease && isActiveLeaseState(existingLease.state)) continue;
            this.actorByTurnId.delete(existingActorRec.turnId);
            this.stopWorktreeLeaseHeartbeat(existingActorRec.turnId);
          }
          const adoptNow = this.now();
          const reflectedAckedAt = Math.min(wl.acquiredAt, adoptNow - this.crossingHbAckMarginMs);
          const reflectedNodeLastSeenAt = resolvedNode ? Math.max(0, resolvedNode.lastSeenAt - 1) : 0;
          const adoptedTimeoutOpts = this.store?.db
            ? queryActorTurnTimeoutOptionsFromDb(this.store.db, this.stmtCache, wl.actorId, adoptNow, this.soonWakeupMs)
            : {};
          const adoptedMaxDurationMs = resolveNodeTurnMaxDurationMs({
            baseMaxDurationMs: this.maxTurnDurationMs,
            goalsMaxDurationMs: this.goalsMaxTurnDurationMs,
            goals: adoptedTimeoutOpts.goals,
            effort: adoptedTimeoutOpts.effort,
            timeoutMs: adoptedTimeoutOpts.timeoutMs,
          });
          const adoptedRec: DispatchedActorRecord = {
            turnId,
            isRoot: this.isAdoptedRoot(wl.actorId),
            nodeId,
            agentType: resolvedNode?.runtimes[0]?.agentType ?? 'default',
            dispatchedAt: wl.acquiredAt,
            ...adoptedInbox,
            nodeLastSeenAt: reflectedNodeLastSeenAt,
            ackedAt: reflectedAckedAt,
            worktreeLease: adoptedWorktreeLease,
            ...(trackedKernelLease ? { kernelTurnLeaseEpoch: trackedKernelLease.leaseEpoch } : {}),
            maxDurationMs: adoptedMaxDurationMs,
            ...(adoptedTimeoutOpts.goals !== undefined ? { goals: adoptedTimeoutOpts.goals } : {}),
            ...(adoptedTimeoutOpts.effort !== undefined ? { effort: adoptedTimeoutOpts.effort } : {}),
          };
          this.dispatchedByActor.set(wl.actorId, adoptedRec);
          this.resolvedCliIdByActor.set(
            wl.actorId,
            this.resolveAdoptedCliId(wl.actorId, persistedForWorktree, resolvedNode),
          );
          this.heartbeatRemoteTurn(wl.actorId, adoptedRec);
          this.actorByTurnId.set(turnId, wl.actorId);
          setBoundedLru(this.stickyNodeByActor, wl.actorId, nodeId, this.maxTrackedActors);
          this.touchTurnCasBlobs(adoptedRec, adoptNow);
          this.startWorktreeLeaseHeartbeat(wl.actorId, turnId, nodeId, adoptedWorktreeLease);
        }

        // Adopt non-worktree remote turns (workspace.kind === 'dir' | 'none') that were
        // reconciled as active via Kernel turn_attempts / Gateway persisted dispatch metadata.
        for (const turnId of trackedSet) {
          if (this.stopping) return;
          if (adoptedWorktreeTurnIds.has(turnId) || this.actorByTurnId.has(turnId)) continue;
          const turnLease = this.nodeBridge.getTurnLease(turnId);
          if (turnLease !== null && turnLease.nodeId !== nodeId) continue;
          const reopenedNonWorktreeMeta =
            turnLease?.completing === true && this.settledTurnIds.has(turnId) && !this.pendingDrains.has(turnId)
              ? this.maybeReopenCancelledRemoteTurn(turnId, nodeId)
              : null;
          if (this.hasSettledTurn(turnId)) continue;

          const saved =
            this.getPersistedDispatchedTurn(turnId) ??
            reopenedNonWorktreeMeta ??
            (turnLease?.completing === true ? this.recoverCancelledRemoteTurnMeta(turnId, nodeId) : null);
          const runningAttempt = this.queryRunningTurnAttemptByTurnId(turnId);
          const restartAttempt =
            runningAttempt === null && turnLease?.completing === true
              ? this.queryRecoverableKernelRestartAttemptByTurnId(turnId, nodeId)
              : null;
          const actorId = runningAttempt?.actorId ?? restartAttempt?.actorId ?? saved?.actorId;
          if (!actorId) continue;
          const persisted = saved?.actorId === actorId ? saved : null;
          if (persisted?.nodeId && persisted.nodeId !== nodeId) continue;

          const acquiredAt = persisted?.dispatchedAt ?? runningAttempt?.startedAt ?? restartAttempt?.startedAt ?? this.now();
          const adoptedInbox = await this.resolveAdoptedTurnInbox(
            actorId,
            turnId,
            acquiredAt,
            resolvedNode,
            persisted,
          );
          if (this.stopping) return;
          if (this.actorByTurnId.has(turnId) || this.hasSettledTurn(turnId)) continue;
          const trackedKernelLease = this.ensureKernelTurnLeaseTracked(
            actorId,
            turnId,
            runningAttempt?.leaseEpoch ?? restartAttempt?.receiptEpoch ?? persisted?.kernelTurnLeaseEpoch,
            nodeId,
          );
          const latestTurnLease = this.nodeBridge.getTurnLease(turnId);
          if (latestTurnLease === null && turnLease !== null) {
            void this.releaseKernelTurnLease(actorId, turnId, 'interrupted', 'adopted_lease_missing');
            this.deletePersistedDispatchedTurn(turnId);
            continue;
          }
          const effectiveTurnLease = latestTurnLease ?? turnLease;
          if (effectiveTurnLease && !isActiveLeaseState(effectiveTurnLease.state)) {
            this.settleRecoveredTurn(actorId, effectiveTurnLease, persisted, adoptedInbox);
            continue;
          }
          const existingActorRec = this.dispatchedByActor.get(actorId);
          if (existingActorRec && existingActorRec.turnId !== turnId) {
            const existingLease = this.nodeBridge.getTurnLease(existingActorRec.turnId);
            if (existingLease && isActiveLeaseState(existingLease.state)) continue;
            this.actorByTurnId.delete(existingActorRec.turnId);
            this.stopWorktreeLeaseHeartbeat(existingActorRec.turnId);
          }
          const adoptNow = this.now();
          const reflectedAckedAt = Math.min(acquiredAt, adoptNow - this.crossingHbAckMarginMs);
          const reflectedNodeLastSeenAt = resolvedNode ? Math.max(0, resolvedNode.lastSeenAt - 1) : 0;
          const adoptedTimeoutOpts = this.store?.db
            ? queryActorTurnTimeoutOptionsFromDb(this.store.db, this.stmtCache, actorId, adoptNow, this.soonWakeupMs)
            : {};
          const adoptedMaxDurationMs = resolveNodeTurnMaxDurationMs({
            baseMaxDurationMs: this.maxTurnDurationMs,
            goalsMaxDurationMs: this.goalsMaxTurnDurationMs,
            goals: adoptedTimeoutOpts.goals,
            effort: adoptedTimeoutOpts.effort,
            timeoutMs: adoptedTimeoutOpts.timeoutMs,
          });
          const adoptedRec: DispatchedActorRecord = {
            turnId,
            isRoot: this.isAdoptedRoot(actorId),
            nodeId,
            agentType: resolvedNode?.runtimes[0]?.agentType ?? 'default',
            dispatchedAt: acquiredAt,
            ...(persisted?.pinnedNodeId ? { pinnedNodeId: persisted.pinnedNodeId } : {}),
            ...(persisted?.issueId ? { issueId: persisted.issueId } : {}),
            ...(persisted?.remotePrompt ? { remotePrompt: persisted.remotePrompt } : {}),
            ...(persisted?.requiredCapabilities?.length ? { requiredCapabilities: [...persisted.requiredCapabilities] } : {}),
            ...(persisted?.sandboxMode ? { sandboxMode: persisted.sandboxMode } : {}),
            ...adoptedInbox,
            nodeLastSeenAt: reflectedNodeLastSeenAt,
            ackedAt: reflectedAckedAt,
            ...(trackedKernelLease ? { kernelTurnLeaseEpoch: trackedKernelLease.leaseEpoch } : {}),
            maxDurationMs: adoptedMaxDurationMs,
            ...(adoptedTimeoutOpts.goals !== undefined ? { goals: adoptedTimeoutOpts.goals } : {}),
            ...(adoptedTimeoutOpts.effort !== undefined ? { effort: adoptedTimeoutOpts.effort } : {}),
          };
          this.dispatchedByActor.set(actorId, adoptedRec);
          this.resolvedCliIdByActor.set(
            actorId,
            this.resolveAdoptedCliId(actorId, persisted, resolvedNode),
          );
          this.heartbeatRemoteTurn(actorId, adoptedRec);
          this.actorByTurnId.set(turnId, actorId);
          setBoundedLru(this.stickyNodeByActor, actorId, nodeId, this.maxTrackedActors);
          this.touchTurnCasBlobs(adoptedRec, adoptNow);
        }
      } catch (err) {
        this.log({
          event: 'gateway.node_turn_dispatcher.adopt_worktree_leases_error',
          ts: this.now(), nodeId, error: err instanceof Error ? err.message : String(err),
        });
        // Registration and reconciliation may coalesce into a single failed
        // list. Retry even if the node has no additional turns to announce.
        if (!this.stopping && this.nodeBridge.connectedNodeIds().includes(nodeId)) {
          const timer = setTimeout(() => {
            this.adoptionRetries.delete(nodeId);
            if (this.nodeBridge.connectedNodeIds().includes(nodeId)) {
              this.adoptUntrackedNodeWorktreeLeases(nodeId, { wakeOnDone: true });
            }
          }, 500);
          timer.unref();
          this.adoptionRetries.set(nodeId, timer);
        }
      } finally {
        this.adoptingNodePromises.delete(nodeId);
        this.adoptingNodeTurnIds.delete(nodeId);
        const shouldRecheck = this.adoptingNodeRecheck.delete(nodeId);
        const rechecked = shouldRecheck && !this.stopping
          ? this.adoptUntrackedNodeWorktreeLeases(nodeId, { node: opts?.node, wakeOnDone: opts?.wakeOnDone })
          : false;
        if (!rechecked && opts?.wakeOnDone !== false && this.running && !this.stopping) {
          this.wake();
        }
      }
    })();
    this.adoptingNodePromises.set(nodeId, task);
    this.trackLeaseOp(task);
    return true;
  }

  private stopWorktreeLeaseHeartbeat(turnId: string): void {
    const timer = this.leaseHeartbeatTimers.get(turnId);
    if (timer) { clearInterval(timer); this.leaseHeartbeatTimers.delete(turnId); }
    this.leaseHeartbeatInFlight.delete(turnId);
  }

  private unblockWorktreeWaiters(worktreePath: string): void {
    const wtKey = canonicalWorktreeKey(worktreePath);
    const waiters = this.blockedActorsByWorktree.get(wtKey);
    if (!waiters || waiters.size === 0) return;
    this.blockedActorsByWorktree.delete(wtKey);
    for (const waiterActorId of waiters) {
      this.actorBackoff.delete(waiterActorId);
    }
    if (this.running && !this.stopping) this.wake();
  }

  private stopAndReleaseWorktreeLease(
    turnId: string,
    lease: DispatchedWorktreeLease | undefined,
    reason: string,
  ): void {
    this.stopWorktreeLeaseHeartbeat(turnId);
    if (!lease || !this.rpcFn) return;
    const rpc = this.rpcFn;
    const wtKey = canonicalWorktreeKey(lease.worktreePath);
    let pendingSet = this.pendingWorktreeReleases.get(wtKey);
    if (!pendingSet) {
      pendingSet = new Set();
      this.pendingWorktreeReleases.set(wtKey, pendingSet);
    }
    const task: Promise<void> = Promise.resolve()
      .then(() =>
        rpc({
          op: 'worktree_lease.release',
          leaseId: lease.leaseId,
          leaseEpoch: lease.leaseEpoch,
        }),
      )
      .then(
        () => undefined,
        (err) => {
          this.log({
            event: 'gateway.node_turn_dispatcher.worktree_lease_release_error',
            ts: this.now(), turnId, leaseId: lease.leaseId, leaseEpoch: lease.leaseEpoch, reason,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      )
      .finally(() => {
        const current = this.pendingWorktreeReleases.get(wtKey);
        if (current) {
          current.delete(task);
          if (current.size === 0) this.pendingWorktreeReleases.delete(wtKey);
        }
        this.unblockWorktreeWaiters(lease.worktreePath);
      });
    pendingSet.add(task);
    this.trackLeaseOp(task);
  }

  private startWorktreeLeaseHeartbeat(
    actorId: string,
    turnId: string,
    nodeId: string,
    lease: DispatchedWorktreeLease,
  ): void {
    if (!this.rpcFn) return;
    this.stopWorktreeLeaseHeartbeat(turnId);
    const rpc = this.rpcFn;
    const timer = setInterval(() => {
      if (this.stopping || this.dispatchedByActor.get(actorId)?.turnId !== turnId) {
        this.stopWorktreeLeaseHeartbeat(turnId);
        return;
      }
      // Keep active Remote-CAS blobs fresh even if the node is temporarily disconnected.
      this.maybeRefreshActiveRemoteCasBlobs(this.now());
      if (this.leaseHeartbeatInFlight.has(turnId)) return;
      // Preserve Kernel `waiting_node` while disconnected; resume once node reconnects and reconciles.
      const wssLease = this.nodeBridge.getTurnLease(turnId);
      if (wssLease && wssLease.state !== 'connected') return;
      if (!this.nodeBridge.connectedNodeIds().includes(nodeId)) return;

      this.leaseHeartbeatInFlight.add(turnId);
      const task = (async () => {
        try {
          const hbRes = await rpc<WorktreeLeaseHeartbeatResponse>({
            op: 'worktree_lease.heartbeat',
            leaseId: lease.leaseId,
            leaseEpoch: lease.leaseEpoch,
            ttlMs: lease.ttlMs,
          });
          if (hbRes && hbRes.ok === false) {
            const activeRec = this.dispatchedByActor.get(actorId);
            if (activeRec?.turnId === turnId && this.isAwaitingPostWakeNodeReconcile(actorId, activeRec)) {
              return;
            }
            this.stopWorktreeLeaseHeartbeat(turnId);
            this.log({
              event: 'gateway.node_turn_dispatcher.worktree_lease_lost',
              ts: this.now(), actorId, nodeId, turnId,
              leaseId: lease.leaseId, leaseEpoch: lease.leaseEpoch, reason: hbRes.reason,
            });
            if (this.dispatchedByActor.get(actorId)?.turnId === turnId) {
              this.cancelActorTurn(actorId, `worktree_lease_${hbRes.reason}`, {
                expectedTurnId: turnId,
                skipBackoff: true,
                wake: true,
              });
            }
          }
        } catch (err) {
          this.log({
            event: 'gateway.node_turn_dispatcher.worktree_lease_heartbeat_error',
            ts: this.now(), actorId, nodeId, turnId, leaseId: lease.leaseId,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          this.leaseHeartbeatInFlight.delete(turnId);
        }
      })();
      this.trackLeaseOp(task);
    }, this.worktreeLeaseHeartbeatMs);
    timer.unref?.();
    this.leaseHeartbeatTimers.set(turnId, timer);
  }

  private touchInputManifestBlobs(
    manifestSha: string | undefined,
    nowMs: number,
    seen: Set<string>,
  ): number {
    const cas = this.workspaceStore?.cas;
    if (!cas || !isValidSha256Hex(manifestSha)) return 0;
    let touched = 0;
    if (!seen.has(manifestSha)) {
      seen.add(manifestSha);
      if (touchCasBlob(cas, manifestSha, nowMs)) touched += 1;
    }
    let refs = this.casManifestRefsCache.get(manifestSha);
    if (!refs) {
      refs = extractInputManifestBlobRefs(cas, manifestSha);
      setBoundedLru(this.casManifestRefsCache, manifestSha, refs, MAX_CAS_REF_CACHE_ENTRIES);
    }
    for (const refSha of refs) {
      if (seen.has(refSha)) continue;
      seen.add(refSha);
      if (touchCasBlob(cas, refSha, nowMs)) touched += 1;
    }
    return touched;
  }

  private touchTurnCasBlobs(
    rec: Pick<DispatchedActorRecord, 'inputManifestSha256' | 'blobRefs' | 'workspaceBinding' | 'deliverablesBinding'>,
    nowMs: number,
    seen = new Set<string>(),
  ): number {
    const cas = this.workspaceStore?.cas;
    if (!cas) return 0;
    const manifests = new Set<string>();
    if (isValidSha256Hex(rec.inputManifestSha256)) manifests.add(rec.inputManifestSha256);
    if (isValidSha256Hex(rec.workspaceBinding?.manifest)) manifests.add(rec.workspaceBinding.manifest);
    if (isValidSha256Hex(rec.deliverablesBinding?.manifest)) manifests.add(rec.deliverablesBinding.manifest);
    let touched = 0;
    for (const manifestSha of manifests) {
      touched += this.touchInputManifestBlobs(manifestSha, nowMs, seen);
    }
    for (const sha of rec.blobRefs ?? []) {
      if (!isValidSha256Hex(sha) || seen.has(sha)) continue;
      seen.add(sha);
      if (touchCasBlob(cas, sha, nowMs)) touched += 1;
    }
    return touched;
  }

  private touchOutputReceiptBlobs(
    receipt: Pick<NodeTurnResultRecord, 'workspaceBinding' | 'deliverablesBinding' | 'outputSha256'>,
    nowMs: number,
    seen?: Set<string>,
  ): number {
    const cas = this.workspaceStore?.cas;
    if (!cas) return 0;
    let touched = 0;
    for (const manifestSha of [receipt.workspaceBinding?.manifest, receipt.deliverablesBinding?.manifest]) {
      if (!isValidSha256Hex(manifestSha) || seen?.has(manifestSha)) continue;
      seen?.add(manifestSha);
      if (touchCasBlob(cas, manifestSha, nowMs)) touched += 1;
    }
    const outputSha = receipt.outputSha256;
    if (isValidSha256Hex(outputSha)) {
      if (!seen || !seen.has(outputSha)) {
        seen?.add(outputSha);
        if (touchCasBlob(cas, outputSha, nowMs)) touched += 1;
      }
      let outRefs = this.casOutputRefsCache.get(outputSha);
      if (!outRefs) {
        outRefs = extractOutputBlobRefs(cas, outputSha);
        setBoundedLru(this.casOutputRefsCache, outputSha, outRefs, MAX_CAS_REF_CACHE_ENTRIES);
      }
      for (const refSha of outRefs) {
        if (seen?.has(refSha)) continue;
        seen?.add(refSha);
        if (touchCasBlob(cas, refSha, nowMs)) touched += 1;
      }
    }
    return touched;
  }

  /**
   * Refreshes `mtime` on all CAS blobs pinned by currently active Remote-CAS turns
   * and pending-drain receipts so Kernel's 30m unreferenced-blob GC never reclaims them.
   */
  touchActiveRemoteCasBlobs(nowMs = this.now()): number {
    if (!this.workspaceStore?.cas) return 0;
    const seen = new Set<string>();
    let touched = 0;
    for (const rec of this.dispatchedByActor.values()) {
      touched += this.touchTurnCasBlobs(rec, nowMs, seen);
    }
    for (const receipt of this.pendingDrains.values()) {
      touched += this.touchOutputReceiptBlobs(receipt, nowMs, seen);
    }
    this.lastCasKeepaliveAt = nowMs;
    return touched;
  }

  private maybeRefreshActiveRemoteCasBlobs(nowMs: number): void {
    if (!this.workspaceStore?.cas) return;
    if (this.dispatchedByActor.size === 0 && this.pendingDrains.size === 0) return;
    if (nowMs - this.lastCasKeepaliveAt < this.casKeepaliveMs) return;
    this.touchActiveRemoteCasBlobs(nowMs);
  }

  private applyNodeNackCooldown(actorId: string, rec: DispatchedActorRecord, _reason: string, now: number): void {
    if (this.dispatchedByActor.get(actorId)?.turnId === rec.turnId) {
      this.dispatchedByActor.delete(actorId);
      this.resolvedCliIdByActor.delete(actorId);
    }
    this.actorByTurnId.delete(rec.turnId);
    this.releaseTurnBudgetReservation(rec.turnId);
    this.deletePersistedDispatchedTurn(rec.turnId);
    this.stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, 'node_nack');
    void this.releaseKernelTurnLease(actorId, rec.turnId, 'released', `node_nack:${_reason}`);
    const currentNode = this.nodeBridge.getNode?.(rec.nodeId) ?? this.nodeBridge.listNodes().find((n) => n.nodeId === rec.nodeId);
    const nackedAtNodeLastSeenAt = Math.max(rec.nodeLastSeenAt, currentNode?.lastSeenAt ?? 0, now);
    this.nodeRuntimeNackCooldown.set(`${rec.nodeId}\0${rec.agentType}`, { cooldownUntil: now + this.nackCooldownMs, nackedAtNodeLastSeenAt });
    if (this.nodeBridge.connectedNodeIds().some((id) => id !== rec.nodeId)) this.wake();
    else this.scheduleDelayedWake(this.nackCooldownMs);
  }

  private recordActorBackoff(actorId: string, now: number, lastOldestInboxSeq: number | null, scheduleWake: boolean): void {
    const attempts = (this.actorBackoff.get(actorId)?.attempts ?? 0) + 1;
    const delayMs = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** Math.min(attempts - 1, 10));
    setBoundedLru(this.actorBackoff, actorId, { attempts, cooldownUntil: now + delayMs, lastOldestInboxSeq }, this.maxTrackedActors);
    if (scheduleWake) this.scheduleDelayedWake(delayMs);
  }

  private isInboxSeqStillUndrained(seq: number): boolean {
    if (!this.store?.db) return false;
    try {
      if (!this.stmtInboxUndrained) this.stmtInboxUndrained = this.store.db.prepare(`SELECT 1 AS ok FROM inbox WHERE seq = ? AND drained_at IS NULL LIMIT 1`);
      return this.stmtInboxUndrained.get(seq) !== undefined;
    } catch {
      // A transient SQLite read error is not evidence of a successful drain.
      return true;
    }
  }

  private queryWorktreeLeaseStatus(
    leaseId: string,
  ):
    | {
        readonly state: 'found';
        readonly status: string;
        readonly leaseEpoch: number;
        readonly expiresAt: number;
      }
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!this.store?.db) return { state: 'unavailable' };
    try {
      if (!this.worktreeLeaseStatusPrepared) {
        this.stmtWorktreeLeaseStatus = this.store.db.prepare(
          `SELECT status, lease_epoch, expires_at
           FROM worktree_leases
           WHERE lease_id = ?
           LIMIT 1`,
        );
        this.worktreeLeaseStatusPrepared = true;
      }
      if (!this.stmtWorktreeLeaseStatus) return { state: 'unavailable' };
      const row = this.stmtWorktreeLeaseStatus.get(leaseId) as
        | { status?: unknown; lease_epoch?: unknown; expires_at?: unknown }
        | undefined;
      if (!row || typeof row.status !== 'string' || !row.status.trim()) return { state: 'missing' };
      const leaseEpoch = Number(row.lease_epoch);
      const expiresAt = Number(row.expires_at);
      return {
        state: 'found',
        status: row.status.trim().toLowerCase(),
        leaseEpoch: Number.isFinite(leaseEpoch) ? leaseEpoch : 0,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
      };
    } catch {
      return { state: 'error' };
    }
  }

  private resolveLostWorktreeLeaseReason(
    worktreeLease: DispatchedWorktreeLease,
    now: number,
  ): string | null {
    const lookup = this.queryWorktreeLeaseStatus(worktreeLease.leaseId);
    if (lookup.state !== 'found') return null;
    if (lookup.status === 'expired') return 'worktree_lease_expired';
    if (lookup.status === 'released') return 'worktree_lease_released';
    if (lookup.leaseEpoch > worktreeLease.leaseEpoch) return 'worktree_lease_stale_epoch';
    // Once a disconnected `waiting_node` worktree lease passes its Kernel expires_at,
    // any concurrent acquire can inline-expire and reuse the worktree immediately.
    if (lookup.status === 'waiting_node' && lookup.expiresAt > 0 && now >= lookup.expiresAt) {
      return 'worktree_lease_expired';
    }
    return null;
  }

  private queryTurnAttemptStatus(
    actorId: string,
    turnId: string,
  ):
    | TurnAttemptStatus
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!this.store?.db) return { state: 'unavailable' };
    try {
      if (!this.turnAttemptStatusPrepared) {
        const stmt = this.store.db.prepare(
          `SELECT status, failure_reason, recovery_source, settled_at
           FROM turn_attempts
           WHERE actor_id = ? AND turn_id = ?
           ORDER BY lease_epoch DESC
           LIMIT 1`,
        );
        this.stmtTurnAttemptStatus = stmt;
        this.turnAttemptStatusPrepared = true;
      }
      if (!this.stmtTurnAttemptStatus) return { state: 'unavailable' };
      const row = this.stmtTurnAttemptStatus.get(actorId, turnId) as
        | { status?: unknown; failure_reason?: unknown; recovery_source?: unknown; settled_at?: unknown }
        | undefined;
      if (!row || typeof row.status !== 'string' || !row.status.trim()) return { state: 'missing' };
      return {
        state: 'found',
        status: row.status.trim().toLowerCase(),
        failureReason: typeof row.failure_reason === 'string' && row.failure_reason.trim() ? row.failure_reason.trim() : null,
        recoverySource: typeof row.recovery_source === 'string' && row.recovery_source.trim() ? row.recovery_source.trim() : null,
        settledAt: typeof row.settled_at === 'number' && Number.isFinite(row.settled_at) ? row.settled_at : null,
      };
    } catch {
      return { state: 'error' };
    }
  }

  private queryTurnAttemptId(
    actorId: string,
    onlyRunning: boolean,
  ):
    | { readonly state: 'found'; readonly turnId: string; readonly leaseEpoch: number }
    | { readonly state: 'missing' }
    | { readonly state: 'unavailable' }
    | { readonly state: 'error' } {
    if (!this.store?.db) return { state: 'unavailable' };
    try {
      let stmt: StatementSync | null;
      if (onlyRunning) {
        if (!this.activeTurnAttemptPrepared) {
          this.stmtActiveTurnAttempt = this.store.db.prepare(
            `SELECT turn_id, lease_epoch
             FROM turn_attempts
             WHERE actor_id = ? AND status = 'running'
             ORDER BY lease_epoch DESC
             LIMIT 1`,
          );
          this.activeTurnAttemptPrepared = true;
        }
        stmt = this.stmtActiveTurnAttempt;
      } else {
        if (!this.latestTurnAttemptPrepared) {
          this.stmtLatestTurnAttempt = this.store.db.prepare(
            `SELECT turn_id, lease_epoch
             FROM turn_attempts
             WHERE actor_id = ?
             ORDER BY lease_epoch DESC
             LIMIT 1`,
          );
          this.latestTurnAttemptPrepared = true;
        }
        stmt = this.stmtLatestTurnAttempt;
      }
      if (!stmt) return { state: 'unavailable' };
      const row = stmt.get(actorId) as { turn_id?: unknown; lease_epoch?: unknown } | undefined;
      if (!row || typeof row.turn_id !== 'string' || !row.turn_id.trim()) return { state: 'missing' };
      const leaseEpoch = Number(row.lease_epoch);
      return {
        state: 'found',
        turnId: row.turn_id.trim(),
        leaseEpoch: Number.isFinite(leaseEpoch) && leaseEpoch > 0 ? Math.trunc(leaseEpoch) : 0,
      };
    } catch {
      return { state: 'error' };
    }
  }

  private queryActiveTurnAttemptId(actorId: string) {
    return this.queryTurnAttemptId(actorId, true);
  }

  private queryLatestTurnAttemptId(actorId: string) {
    return this.queryTurnAttemptId(actorId, false);
  }

  private queryRunningTurnAttemptByTurnId(
    turnId: string,
  ): { readonly actorId: string; readonly leaseEpoch: number; readonly startedAt: number } | null {
    if (!this.store?.db) return null;
    try {
      if (!this.runningTurnAttemptByTurnIdPrepared) {
        this.stmtRunningTurnAttemptByTurnId = this.store.db.prepare(
          `SELECT actor_id, lease_epoch, started_at
           FROM turn_attempts
           WHERE turn_id = ? AND status = 'running'
           ORDER BY lease_epoch DESC
           LIMIT 1`,
        );
        this.runningTurnAttemptByTurnIdPrepared = true;
      }
      if (!this.stmtRunningTurnAttemptByTurnId) return null;
      const row = this.stmtRunningTurnAttemptByTurnId.get(turnId) as
        | { actor_id?: unknown; lease_epoch?: unknown; started_at?: unknown }
        | undefined;
      if (!row || typeof row.actor_id !== 'string' || !row.actor_id.trim()) return null;
      const leaseEpoch = Number(row.lease_epoch);
      if (!Number.isInteger(leaseEpoch) || leaseEpoch <= 0) return null;
      const startedAt = Number(row.started_at);
      return {
        actorId: row.actor_id.trim(),
        leaseEpoch,
        startedAt: Number.isFinite(startedAt) && startedAt > 0 ? Math.floor(startedAt) : this.now(),
      };
    } catch {
      return null;
    }
  }

  private queryRecoverableKernelRestartAttemptByTurnId(
    turnId: string,
    nodeId: string,
    actorId?: string,
  ): RecoverableKernelRestartRemoteAttempt | null {
    if (!this.store?.db) return null;
    try {
      return findRecoverableKernelRestartRemoteAttemptInDb(
        this.store.db,
        { turnId, remoteNodeId: nodeId, ...(actorId ? { actorId } : {}) },
        this.now(),
      );
    } catch {
      return null;
    }
  }

  private isAwaitingKernelRestartCompletion(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'nodeId' | 'transportMode'>,
    lease = this.nodeBridge.getTurnLease(rec.turnId),
    lookup?: TurnAttemptStatus,
  ): boolean {
    if (rec.transportMode !== 'remote-cas') return false;
    if (!lease || !isActiveLeaseState(lease.state) || lease.completing !== true || lease.nodeId !== rec.nodeId) {
      return false;
    }
    if (lookup && lookup.status !== 'interrupted') {
      return false;
    }
    return this.queryRecoverableKernelRestartAttemptByTurnId(rec.turnId, rec.nodeId, actorId) !== null;
  }

  private isAwaitingPostWakeNodeReconcile(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'nodeId' | 'transportMode'>,
    lease = this.nodeBridge.getTurnLease(rec.turnId),
    lookup?: TurnAttemptStatus,
    now = this.now(),
  ): boolean {
    if (rec.transportMode !== 'remote-cas') return false;
    if (this.wakeEpoch <= 0 || now >= this.wakeGraceUntil) return false;
    if ((this.reconciledNodeWakeEpoch.get(rec.nodeId) ?? 0) >= this.wakeEpoch) return false;
    if (!lease || !isActiveLeaseState(lease.state) || lease.nodeId !== rec.nodeId) return false;
    if (lookup) {
      if (lookup.status === 'running' || lookup.status === 'completed' || lookup.status === 'committed') return true;
      if (lookup.status !== 'interrupted') return false;
      if (!isRecoverableRemoteAttemptInterruption(lookup.recoverySource, lookup.failureReason)) return false;
    }
    if (this.queryRunningTurnAttemptByTurnId(rec.turnId)?.actorId === actorId) return true;
    return this.queryRecoverableKernelRestartAttemptByTurnId(rec.turnId, rec.nodeId, actorId) !== null;
  }

  private ensureKernelTurnLeaseTracked(
    actorId: string,
    turnId: string,
    preferredLeaseEpoch?: number,
    remoteNodeId?: string,
  ): { actorId: string; leaseEpoch: number } | undefined {
    const existing = this.kernelTurnLeases.get(turnId);
    if (existing) return existing;
    let leaseEpoch =
      typeof preferredLeaseEpoch === 'number' && Number.isInteger(preferredLeaseEpoch) && preferredLeaseEpoch > 0
        ? preferredLeaseEpoch
        : undefined;
    let resolvedActorId = actorId.trim();
    if (leaseEpoch === undefined || !resolvedActorId) {
      const running = this.queryRunningTurnAttemptByTurnId(turnId);
      if (running) {
        if (!resolvedActorId) resolvedActorId = running.actorId;
        if (leaseEpoch === undefined) leaseEpoch = running.leaseEpoch;
      } else if (remoteNodeId) {
        const restart = this.queryRecoverableKernelRestartAttemptByTurnId(turnId, remoteNodeId, resolvedActorId || undefined);
        if (restart) {
          if (!resolvedActorId) resolvedActorId = restart.actorId;
          if (leaseEpoch === undefined) leaseEpoch = restart.receiptEpoch;
        }
      }
    }
    if (!resolvedActorId || leaseEpoch === undefined) return undefined;
    const entry = { actorId: resolvedActorId, leaseEpoch };
    this.kernelTurnLeases.set(turnId, entry);
    return entry;
  }

  private async verifyRemoteCasLeaseBeforeWrite(
    actorId: string,
    turnId: string,
    kernelLease?: { actorId: string; leaseEpoch: number },
    remoteNodeId?: string,
  ): Promise<{ readonly valid: true } | { readonly valid: false; readonly reason: string; readonly error?: string }> {
    if (kernelLease && this.rpcFn) {
      try {
        const hb = await this.rpcFn<{ ok?: boolean; reason?: string }>({
          op: 'turn.heartbeat',
          remoteNodeId,
          actorId: kernelLease.actorId || actorId,
          turnId,
          leaseEpoch: kernelLease.leaseEpoch,
        });
        if (hb && hb.ok === false) {
          const reason = typeof hb.reason === 'string' && hb.reason.trim() ? hb.reason.trim() : 'turn_not_owned';
          return { valid: false, reason };
        }
      } catch (err) {
        if (isTurnNotOwnedError(err)) {
          return {
            valid: false,
            reason: 'turn_not_owned',
            error: err instanceof Error ? err.message : String(err),
          };
        }
        throw err;
      }
    }
    if (this.store?.db) {
      if (kernelLease) {
        const attempt = this.queryTurnAttemptStatus(actorId, turnId);
        if (attempt.state === 'found' && attempt.status !== 'running') {
          return { valid: false, reason: `turn_attempt_${attempt.status}` };
        }
      }
      const active = this.queryActiveTurnAttemptId(actorId);
      if (active.state === 'found' && active.turnId !== turnId) {
        return { valid: false, reason: 'turn_preempted_by_active_attempt' };
      }
      const preAcquireBaselineEpoch = !kernelLease ? this.preAcquireFailureBaselineEpoch.get(turnId) : undefined;
      const latest = this.queryLatestTurnAttemptId(actorId);
      if (preAcquireBaselineEpoch !== undefined) {
        if (latest.state === 'found' && latest.leaseEpoch > preAcquireBaselineEpoch) {
          return { valid: false, reason: 'turn_superseded_by_newer_attempt' };
        }
      } else if (latest.state === 'found' && latest.turnId !== turnId) {
        return { valid: false, reason: 'turn_superseded_by_newer_attempt' };
      }
    }
    return { valid: true };
  }

  private interruptedByKernelRestart(receipt: NodeTurnResultRecord | undefined, epoch: number | undefined): boolean {
    if (!this.store?.db || !receipt?.actorId || !epoch || receipt.outcome !== 'ok') return false;
    const row = this.store.db.prepare(`SELECT recovery_source, failure_reason FROM turn_attempts
      WHERE actor_id=? AND turn_id=? AND lease_epoch=? AND status='interrupted'`)
      .get(receipt.actorId, receipt.turnId, epoch) as
      | { recovery_source?: unknown; failure_reason?: unknown }
      | undefined;
    return Boolean(row && isRecoverableRemoteAttemptInterruption(row.recovery_source, row.failure_reason));
  }

  private async recoverRemoteReceipt(receipt: NodeTurnResultRecord, seqs: number[]) {
    const { actorId, turnId, nodeId, kernelTurnLeaseEpoch: receiptEpoch } = receipt;
    if (!this.rpcFn || !this.commitBoundary || !actorId || !nodeId || !receiptEpoch ||
        !receipt.outputSha256 || !isValidSha256Hex(receipt.outputSha256) ||
        !this.interruptedByKernelRestart(receipt, receiptEpoch)) return;
    // Never promote an arbitrary stale epoch. The Kernel checks again inside
    // the claim transaction, including the latest attempt and exact membership.
    const grant = await this.rpcFn<{ ok: boolean; reason?: string; leaseEpoch: number }>({
      op: 'turn.recover_remote_receipt', actorId, turnId, remoteNodeId: nodeId, receiptEpoch, inboxSeqs: seqs,
    });
    if (grant.reason === 'stale_receipt') return;
    if (!grant.ok || !Number.isSafeInteger(grant.leaseEpoch) || grant.leaseEpoch <= receiptEpoch) {
      // Contention and transport errors leave the outbox intact.
      throw new Error('remote_cas_receipt_recovery: ' + (grant.reason ?? 'invalid_epoch'));
    }
    const lease = { actorId, leaseEpoch: grant.leaseEpoch, receiptEpoch };
    this.kernelTurnLeases.set(turnId, lease);
    return lease;
  }

  private abandonStaleRemoteCasDrain(
    actorId: string,
    turnId: string,
    seqs: number[],
    details: {
      readonly stage: 'pre_write_lease_check' | 'commit_boundary';
      readonly reason: string;
      readonly leaseEpoch?: number;
      readonly error?: string;
    },
  ): void {
    const wasPreAcquireFailure = this.preAcquireFailureBaselineEpoch.has(turnId);
    this.kernelTurnLeases.delete(turnId);
    const pending = this.pendingDrains.get(turnId);
    if (pending && (this.pendingUndo.has(turnId) || this.turnResultStore?.getHostUndo?.(turnId))) {
      // A stale epoch can never safely resume compensation. Preserve its
      // evidence outside the delivery queue, including unfinished rollback.
      this.turnResultStore?.quarantineDrain?.(pending, true);
    }
    this.finishDrain(turnId);
    if (wasPreAcquireFailure) {
      this.recordActorBackoff(actorId, this.now(), seqs[0] ?? null, false);
    }
    this.log({
      event: 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned',
      level: 'warn',
      ts: this.now(),
      actorId,
      turnId,
      ...(details.leaseEpoch !== undefined ? { leaseEpoch: details.leaseEpoch } : {}),
      seqs,
      stage: details.stage,
      reason: details.reason,
      ...(details.error ? { error: details.error } : {}),
    });
  }

  private readonly pendingUndo = new Map<string, PendingHostUndo>();
  private readonly pendingDrains = new Map<string, NodeTurnResultRecord>();
  private readonly preAcquireFailureBaselineEpoch = new Map<string, number>();

  private async cleanupUndoBlobs(turnId: string, undo?: PendingHostUndo): Promise<void> {
    if (!this.workspaceStore || !undo) return;
    for (const part of [undo.workspace, undo.deliverables]) {
      if (!part) continue;
      try {
        await cleanupHostUndoBlobs(part, this.workspaceStore);
      } catch (err) {
        this.log({ event: 'gateway.node_turn_dispatcher.remote_cas_undo_blob_cleanup_error',
          ts: this.now(), turnId, error: String(err) });
      }
    }
  }

  private async sweepOrphanUndoBlobs(): Promise<void> {
    if (!this.workspaceStore || !this.turnResultStore?.listReferencedHostUndoBlobs) return;
    try {
      const referenced = this.turnResultStore.listReferencedHostUndoBlobs();
      for (const undo of this.pendingUndo.values()) {
        collectHostUndoBlobIds(undo.workspace, referenced);
        collectHostUndoBlobIds(undo.deliverables, referenced);
      }
      await sweepOrphanHostUndoBlobs(this.workspaceStore, referenced, { nowMs: this.now() });
    } catch (err) {
      this.log({ event: 'gateway.node_turn_dispatcher.remote_cas_undo_blob_sweep_error',
        ts: this.now(), error: String(err) });
    }
  }

  private async cleanupCommittedBackups(receipt: NodeTurnResultRecord, undo?: PendingHostUndo): Promise<void> {
    if (receipt.deliverablesBinding && undo?.deliverables) {
      try {
        await cleanupDeliverablesBackups(undo.deliverables, receipt.deliverablesBinding);
      } catch (err) {
        this.log({ event: 'gateway.node_turn_dispatcher.remote_cas_backup_cleanup_error',
          ts: this.now(), turnId: receipt.turnId, error: String(err) });
      }
    }
    await this.cleanupUndoBlobs(receipt.turnId, undo);
  }

  private finishDrain(turnId: string): void {
    this.pendingUndo.delete(turnId);
    this.pendingDrains.delete(turnId);
    this.preAcquireFailureBaselineEpoch.delete(turnId);
    this.turnResultStore?.finishDrain?.(turnId);
    this.releaseTurnBudgetReservation(turnId);
    this.syncPollingTimers();
  }

  private resumeDrains(): void {
    for (const receipt of this.pendingDrains.values()) {
      const { actorId, turnId, inboxSeqs } = receipt;
      if (!actorId || this.drainingActors.has(actorId)) continue;
      if ((this.actorBackoff.get(actorId)?.cooldownUntil ?? 0) > this.now()) continue;
      const seqs = (inboxSeqs ?? []).filter((seq) => this.isInboxSeqStillUndrained(seq));
      const committed = receipt.kernelTurnLeaseEpoch && this.hasCommittedBoundary({
        actorId, turnId, leaseEpoch: receipt.kernelTurnLeaseEpoch, idempotencyKey: 'remote-cas:' + turnId,
      });
      if (seqs.length === 0 || committed) {
        const undo = this.pendingUndo.get(turnId) ?? this.turnResultStore?.getHostUndo?.(turnId);
        if (committed && undo?.phase === 'published') {
          this.trackLeaseOp(this.cleanupCommittedBackups(receipt, undo));
        } else if (!committed && undo) {
          this.turnResultStore?.quarantineDrain?.(receipt, true);
        }
        void this.releaseKernelTurnLease(actorId, turnId, 'released');
        this.finishDrain(turnId);
      } else this.drainRemoteCasInbox(actorId, { turnId, oldestInboxSeq: seqs[0]! }, seqs, this.running);
    }
  }

  private hasExhaustedTurnAttempts(actorId: string, seq: number, turnId?: string): boolean {
    if (!this.store?.db) return false;
    const isExhausted = (row: { attempt_num?: unknown; max_attempts?: unknown } | undefined): boolean => {
      if (!row) return false;
      const attemptNum = Number(row.attempt_num);
      const maxAttempts = Number(row.max_attempts);
      return Number.isFinite(attemptNum) && Number.isFinite(maxAttempts) && maxAttempts > 0 && attemptNum >= maxAttempts;
    };
    if (turnId) {
      try {
        if (!this.turnAttemptLimitsByTurnIdPrepared) {
          this.stmtTurnAttemptLimitsByTurnId = this.store.db.prepare(
            `SELECT attempt_num, max_attempts
             FROM turn_attempts
             WHERE actor_id = ? AND turn_id = ?
             ORDER BY lease_epoch DESC
             LIMIT 1`,
          );
          this.turnAttemptLimitsByTurnIdPrepared = true;
        }
        if (this.stmtTurnAttemptLimitsByTurnId) {
          const row = this.stmtTurnAttemptLimitsByTurnId.get(actorId, turnId) as
            | { attempt_num?: unknown; max_attempts?: unknown }
            | undefined;
          if (isExhausted(row)) return true;
        }
      } catch {
        // Minimal/legacy DB without turn_attempts table.
      }
    }
    try {
      if (!this.turnAttemptLimitsByInboxSeqPrepared) {
        this.stmtTurnAttemptLimitsByInboxSeq = this.store.db.prepare(
          `SELECT tai.attempt_num, ta.max_attempts
           FROM turn_attempt_inbox tai
           JOIN turn_attempts ta ON ta.actor_id = tai.actor_id AND ta.attempt_id = tai.attempt_id
           WHERE tai.actor_id = ? AND tai.inbox_seq = ?
           ORDER BY ta.lease_epoch DESC, tai.attempt_num DESC
           LIMIT 1`,
        );
        this.turnAttemptLimitsByInboxSeqPrepared = true;
      }
      if (this.stmtTurnAttemptLimitsByInboxSeq) {
        const row = this.stmtTurnAttemptLimitsByInboxSeq.get(actorId, seq) as
          | { attempt_num?: unknown; max_attempts?: unknown }
          | undefined;
        if (isExhausted(row)) return true;
      }
    } catch {
      // Minimal/legacy DB without turn_attempt_inbox/turn_attempts tables.
    }
    return false;
  }

  private markNodeDiskFullCooldown(nodeId: string, agentType: string | undefined, now: number): void {
    const cleanNodeId = nodeId.trim();
    if (!cleanNodeId) return;
    const cooldownMs = Math.max(this.nackCooldownMs, DEFAULT_DISK_FULL_NODE_COOLDOWN_MS);
    const cooldownUntil = now + cooldownMs;
    const currentNode =
      this.nodeBridge.getNode?.(cleanNodeId) ?? this.nodeBridge.listNodes().find((n) => n.nodeId === cleanNodeId);
    // Keep nackedAtNodeLastSeenAt >= cooldownUntil so periodic `healthy` heartbeats from a full node
    // do not prematurely clear the disk-full routing cooldown before space is reclaimed or failover runs.
    const nackedAtNodeLastSeenAt = Math.max(currentNode?.lastSeenAt ?? 0, cooldownUntil);
    const agents = new Set<string>();
    if (agentType?.trim()) agents.add(agentType.trim());
    for (const rt of currentNode?.runtimes ?? []) {
      if (rt.agentType?.trim()) agents.add(rt.agentType.trim());
    }
    if (agents.size === 0) agents.add('default');
    for (const ag of agents) {
      this.nodeRuntimeNackCooldown.set(`${cleanNodeId}\0${ag}`, { cooldownUntil, nackedAtNodeLastSeenAt });
    }
  }

  private isNodeDiskFullCooledDown(nodeId: string, now: number): boolean {
    const prefix = `${nodeId.trim()}\0`;
    if (prefix === '\0') return false;
    for (const [key, cd] of this.nodeRuntimeNackCooldown.entries()) {
      if (key.startsWith(prefix) && now < cd.cooldownUntil && cd.nackedAtNodeLastSeenAt >= cd.cooldownUntil) {
        return true;
      }
    }
    return false;
  }

  private hasAlternateNodeForDiskFullFailover(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'pinnedNodeId' | 'issueId' | 'requiredCapabilities' | 'sandboxMode'>,
    failedNodeId: string,
    now: number,
  ): boolean {
    if (rec.pinnedNodeId && rec.pinnedNodeId === failedNodeId) return false;
    const connectedSet = new Set(this.nodeBridge.connectedNodeIds());
    const otherNodes = this.nodeBridge
      .listNodes()
      .filter(
        (n) =>
          n.nodeId !== failedNodeId &&
          n.connected !== false &&
          connectedSet.has(n.nodeId) &&
          n.status !== 'draining' &&
          n.status !== 'offline',
      );
    if (otherNodes.length === 0) return false;
    let actorKind = 'worker';
    let actorModel: string | null = null;
    if (this.store?.db) {
      try {
        const row = this.store.db.prepare('SELECT kind, model FROM actors WHERE id = ?').get(actorId) as
          | { kind?: unknown; model?: unknown }
          | undefined;
        if (typeof row?.kind === 'string' && row.kind.trim()) actorKind = row.kind.trim();
        if (typeof row?.model === 'string' && row.model.trim()) actorModel = row.model.trim();
      } catch { /* ignore */ }
    }
    const probeCandidate: RunnableActorCandidate = {
      actorId,
      kind: actorKind,
      model: actorModel,
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      ...(rec.requiredCapabilities?.length ? { requiredCapabilities: [...rec.requiredCapabilities] } : {}),
      ...(rec.sandboxMode ? { sandboxMode: rec.sandboxMode } : {}),
      preferRemoteCas: true,
    };
    const remaining = buildRemainingConcurrencyMap(
      otherNodes,
      this.dispatchedByActor.values(),
      this.crossingHbAckMarginMs,
      this.crossingHbUnackedMarginMs,
    );
    const policyDoc = this.resolveCurrentPolicyDoc();
    const settings = this.getSettings() ?? null;
    const routing = resolveActorRoutingPlan(probeCandidate, { policy: policyDoc, settings, env: this.env });
    return (
      selectNodePlacement(
        probeCandidate,
        routing,
        otherNodes,
        remaining,
        this.stickyNodeByActor,
        this.nodeRuntimeNackCooldown,
        now,
      ) !== null
    );
  }

  private terminalRemoteError(actorId: string, seq: number, error: string, turnId?: string): boolean {
    if (!this.commitBoundary || !this.store?.db) return false;
    if (turnId && this.terminalDiskFullTurns.has(turnId)) return true;
    const prior = this.actorBackoff.get(actorId);
    return /^remote_cas_snapshot_too_large\b/.test(error)
      || /remote_cas_(no_supported_runtime|capability_denied|unsafe_root|workspace_conflict|workspace_rebound|deliverables_rebound|deliverables_dir_unsafe|invalid_deliverables|git_sync_(?:bundle_too_large|patch_too_large|untracked_too_large|too_many_untracked_files)|manifest_too_large|invalid_attachment|missing_prompt)\b/.test(error)
      || /\bAUTH_REQUIRED\b/i.test(error)
      || (prior?.lastOldestInboxSeq === seq && prior.attempts >= 2)
      || this.hasExhaustedTurnAttempts(actorId, seq, turnId);
  }

  private queueRemoteFailure(receipt: NodeTurnResultRecord): void {
    this.pendingDrains.set(receipt.turnId, receipt);
    this.syncPollingTimers();
    this.touchOutputReceiptBlobs(receipt, this.now());
    try {
      this.turnResultStore?.queueFailure?.(receipt);
    } catch (err) {
      this.log({ event: 'gateway.node_turn_dispatcher.turn_result_persist_error',
        ts: this.now(), turnId: receipt.turnId, error: String(err) });
    }
    this.resumeDrains();
  }

  private remoteBoundary(
    actorId: string,
    receipt: NodeTurnResultRecord,
    seqs: number[],
    output: Record<string, unknown> | null,
    artifactOverflow: boolean,
    kernelLease?: { actorId: string; leaseEpoch: number },
  ): BoundaryRequest | undefined {
    const db = this.store!.db;
    const actor = db.prepare('SELECT parent_id, kind FROM actors WHERE id=?').get(actorId);
    const parent = actor?.parent_id ? 'parent' : (actor?.kind === 'worker'
      ? db.prepare("SELECT id FROM actors WHERE kind='root' LIMIT 1").get()?.id : undefined);
    const { turnId, issueId } = receipt;
    const meta = { turnId, ...(issueId ? { issueId } : {}) };
    const messages: NonNullable<BoundaryRequest['messages']> = [];
    let deferredSeq: number | undefined;
    const selectInput = db.prepare(
      'SELECT kind, payload, sender_id, created_at, read_urgency FROM inbox WHERE target_actor_id=? AND seq=? AND drained_at IS NULL',
    );
    for (const seq of seqs) {
      const row = selectInput.get(actorId, seq);
      if (!row) return;
      if (seq === seqs[0] && row.read_urgency === 'interrupt' && receipt.outcome === 'ok') {
        // Reconstruct the hold from durable membership, including after a restart.
        deferredSeq = db.prepare(`SELECT i.seq FROM turn_attempt_inbox tai
          JOIN inbox i ON i.target_actor_id=tai.actor_id AND i.seq=tai.inbox_seq
          WHERE tai.actor_id=? AND tai.status='interrupted' AND i.drained_at IS NULL
            AND i.seq < ? AND (i.ref_id IS NULL OR i.ref_id=? OR ? IS NULL)
          ORDER BY i.seq LIMIT 1`).get(actorId, seq, issueId ?? null, issueId ?? null)?.seq as number | undefined;
      }
      const prompt = parseRoutingMetaFromInboxPayload(seq, String(row.kind), String(row.payload)).prompt;
      if (prompt) messages.push({
        id: `inbox:${actorId}:${seq}`, role: 'user', kind: 'user', summary: prompt,
        meta: { ...meta, inboxSeq: seq, trigger: { messages: [
          { ref: `inbox:${seq}`, from: row.sender_id, at: row.created_at, text: prompt },
        ] } },
      });
    }
    const failed = receipt.outcome === 'error';
    const failureDiagnostics = failed && !artifactOverflow
      ? this.buildFailureDiagnostics({
          turnId,
          actorId,
          nodeId: receipt.nodeId,
          outputSha256: receipt.outputSha256,
          existingDiagnostics: receipt.diagnostics,
        })
      : undefined;
    const omittedCount = Array.isArray(output?.omittedDeliverables) ? output.omittedDeliverables.length : 0;
    const overflowTitle = omittedCount
      ? `远端产物超限，${omittedCount} 个交付文件未回传，代码改动未回写，任务已暂停。`
      : '远端工作区超限，改动未回写，任务已暂停。';
    const diskFull = failed && !artifactOverflow && isRemoteDiskFullError(receipt.error);
    const diskFullTitle = receipt.nodeId
      ? `远端节点（${redactSecrets(receipt.nodeId)}）磁盘空间不足，任务已暂停等待清理空间。`
      : '远端节点磁盘空间不足，任务已暂停等待清理空间。';
    const failureTitle = artifactOverflow ? overflowTitle : diskFull ? `${diskFullTitle}\n错误详情：` : '远端任务失败，已暂停等待处理。';
    let body = failed
      ? `${failureTitle}${redactSecrets(receipt.error || 'unknown error')}${failureDiagnostics ? `\n\n诊断摘要：\n${failureDiagnostics}` : ''}`
      : '远端任务已完成。';
    const extracted = output && this.extractRemoteCasOutputMetrics(output, turnId, issueId);
    const costCents = extracted?.costCents ?? 0;
    const metrics = extracted?.metrics ?? {};
    if (failed) {
      if (failureDiagnostics) metrics.diagnostics = failureDiagnostics;
      if (receipt.outputSha256) metrics.outputSha256 = receipt.outputSha256;
    }
    if (typeof output?.text === 'string' && output.text.trim()) {
      if (!failed) body = output.text;
      else if (artifactOverflow) body += `\n\n远端最终回答\n${redactSecrets(output.text)}`;
    }
    if (!failed && omittedCount > 0 && Array.isArray(output?.omittedDeliverables)) {
      const sanitizedOmitted = output.omittedDeliverables
        .filter((entry): entry is { path: string; sizeBytes: number } =>
          Boolean(entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string'
            && typeof (entry as { sizeBytes?: unknown }).sizeBytes === 'number'
            && Number.isFinite((entry as { sizeBytes: number }).sizeBytes)))
        .slice(0, 64)
        .map((entry) => ({ path: redactSecrets(entry.path).slice(0, 256), sizeBytes: Math.max(0, Math.trunc(entry.sizeBytes)) }));
      const warningText = typeof output.deliverablesWarning === 'string' && output.deliverablesWarning.trim()
        ? redactSecrets(output.deliverablesWarning.trim()).slice(0, 1024)
        : sanitizedOmitted.map((f) => `${f.path} (${f.sizeBytes} bytes)`).join(', ');
      const isUploadOrFilterWarning =
        /^(?:deliverable upload failed|skipped disallowed\/scratch deliverables|remote_cas_deliverable_upload_failed:)/i.test(
          warningText,
        );
      body += isUploadOrFilterWarning
        ? `\n\n⚠️ 远端有 ${omittedCount} 个交付文件未回传（代码改动与其余交付物已正常写回）：${warningText}`
        : `\n\n⚠️ 远端有 ${omittedCount} 个交付文件超过大小上限未回传（代码改动与其余交付物已正常写回）：${warningText}`;
      if (receipt.outputSha256) metrics.outputSha256 = receipt.outputSha256;
      metrics.omittedDeliverables = sanitizedOmitted;
      metrics.deliverablesWarning = warningText;
    } else if (!failed && typeof output?.deliverablesWarning === 'string' && output.deliverablesWarning.trim()) {
      const warningText = redactSecrets(output.deliverablesWarning.trim()).slice(0, 1024);
      body += `\n\n⚠️ 远端交付物回传告警（代码改动已正常写回）：${warningText}`;
      if (receipt.outputSha256) metrics.outputSha256 = receipt.outputSha256;
      metrics.deliverablesWarning = warningText;
    }
    if (!failed) {
      const workspaceWarnings: string[] = [];
      if (typeof output?.workspaceWarning === 'string' && output.workspaceWarning.trim()) {
        workspaceWarnings.push(redactSecrets(output.workspaceWarning.trim()).slice(0, 2_048));
      }
      const omittedUntracked = (Array.isArray(output?.omittedUntracked) ? output.omittedUntracked : [])
        .filter((entry) => Boolean(entry && typeof entry === 'object' &&
          typeof (entry as { path?: unknown }).path === 'string' &&
          typeof (entry as { sizeBytes?: unknown }).sizeBytes === 'number'))
        .slice(0, 64) as { path: string; sizeBytes: number; reason?: string }[];
      const skippedSymlinks = (Array.isArray(output?.skippedSymlinks) ? output.skippedSymlinks : [])
        .filter((entry) => Boolean(entry && typeof entry === 'object' &&
          typeof (entry as { path?: unknown }).path === 'string'))
        .slice(0, 64) as { path: string; safe?: boolean; kind?: string }[];
      if (omittedUntracked.length > 0) {
        const examples = omittedUntracked.slice(0, 3).map((entry) =>
          `${redactSecrets(entry.path).slice(0, 256)} (${Math.max(0, Math.trunc(entry.sizeBytes))} bytes)`).join(', ');
        workspaceWarnings.push(`远端工作区有 ${omittedUntracked.length} 个未跟踪文件未同步：${examples}`);
        metrics.omittedUntracked = omittedUntracked;
      }
      if (skippedSymlinks.length > 0) {
        const examples = skippedSymlinks.slice(0, 3).map((entry) => redactSecrets(entry.path).slice(0, 256)).join(', ');
        workspaceWarnings.push(`远端工作区跳过了 ${skippedSymlinks.length} 个符号链接：${examples}`);
        metrics.skippedSymlinks = skippedSymlinks;
      }
      if (receipt.workspaceTruncation?.truncated || output?.workspaceTruncation && typeof output.workspaceTruncation === 'object') {
        const truncation = receipt.workspaceTruncation ?? (output?.workspaceTruncation as Record<string, unknown>);
        const included = typeof truncation.includedFiles === 'number' ? Math.trunc(truncation.includedFiles) : 0;
        const omitted = typeof truncation.omittedFiles === 'number' ? Math.trunc(truncation.omittedFiles) : 0;
        workspaceWarnings.push(`远端工作区快照不完整，已同步 ${included} 个文件，省略 ${omitted} 个文件。`);
        metrics.workspaceTruncation = truncation;
      }
      if (workspaceWarnings.length > 0) body += `\n\n⚠️ 远端工作区同步告警：${workspaceWarnings.join('；')}`;
      if (workspaceWarnings.length > 0 && receipt.outputSha256) metrics.outputSha256 = receipt.outputSha256;
      if (workspaceWarnings.length > 0) metrics.workspaceWarning = workspaceWarnings.join('；');
    }
    if (deferredSeq != null) {
      body += `\n\n纠偏消息已单独处理。原任务 inbox:${deferredSeq} 已暂停，原始输入和附件已保留。`;
    }
    // The console reads trigger.messages. A string reference reuses the row's
    // sender, timestamp and summary without duplicating the answer in metadata.
    const truncationMeta = receipt.workspaceTruncation?.truncated
      ? { workspaceTruncation: receipt.workspaceTruncation }
      : {};
    const remoteSteps = extractSanitizedRemoteSteps(output, receipt.workspaceBinding?.root);
    const outputGitSync =
      output?.gitSync && typeof output.gitSync === 'object' && !Array.isArray(output.gitSync)
        ? (output.gitSync as Record<string, unknown>)
        : null;
    const observedHead =
      (isValidGitCommitSha(outputGitSync?.headCommit) ? outputGitSync.headCommit : undefined) ??
      (isValidGitCommitSha(receipt.workspaceBinding?.gitSync?.head) ? receipt.workspaceBinding?.gitSync?.head : undefined);
    const id = `assistant:${turnId}`;
    messages.push({ id, role: 'assistant', kind: 'assistant', summary: body,
      costCents,
      meta: {
        ...meta,
        ...metrics,
        ...truncationMeta,
        ...(remoteSteps.length > 0 ? { steps: remoteSteps } : {}),
        ...(observedHead ? { gitHead: observedHead } : {}),
        failed,
        trigger: { messages: [id] },
      } });
    // The node lease belongs to Gateway. Kernel fences this administrative
    // boundary against concurrent local turns and deduplicates delivery retries.
    return {
      actorId, idempotencyKey: 'remote-cas:' + turnId, actorStatus: failed || deferredSeq != null ? 'held' : 'idle',
      ...(kernelLease
        ? {
            turnId,
            leaseEpoch: kernelLease.leaseEpoch,
            turnAttemptSettlement: {
              status: failed ? ('failed' as const) : ('completed' as const),
              ...(failed ? { failureReason: redactSecrets(receipt.error || 'remote_turn_failed').slice(0, 500) } : {}),
            },
          }
        : {}),
      // Kernel records the precise charge and marks the assistant reply as its
      // mirror atomically. Administrative commits without a lease cannot carry spendItems.
      ...(kernelLease && extracted?.spendItem?.apiUsage?.costMicrocents
        ? { spendItems: [extracted.spendItem] }
        : { actualCostCents: costCents }),
      messages, viewEntries: messages.map(m => ({ entryId: m.id, entryKind: m.kind })),
      drainInboxSeqs: failed ? [] : seqs,
      outboundInbox: typeof parent === 'string' && parent !== actorId ? [{
        targetActorId: parent, senderId: actorId, kind: 'message', readUrgency: 'now',
        refId: issueId, payload: { body, turnId, end: true, ...truncationMeta },
      }] : [],
    };
  }

  // Check grants that predate our exclusive lock. Other actors can own
  // the same plain directory or issue without a worktree lease. A remote
  // executor tracked by this dispatcher can only publish through this lock.
  private assertNoOtherHostWriter(actorId: string, receipt: NodeTurnResultRecord): void {
    const db = this.store?.db;
    if (!db) return;
    const roots = [receipt.workspaceBinding?.root, receipt.deliverablesBinding?.hostDir]
      .filter((dir): dir is string => !!dir).map(canonicalHostRoot);
    const issueId = receipt.deliverablesBinding?.issueId;
    const contains = (parent: string, child: string) => {
      const rel = path.relative(parent, child);
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
    };
    const overlaps = (dir: string) => roots.some(root => contains(root, dir) || contains(dir, root));
    const peers = db.prepare(`SELECT t.actor_id, t.turn_id, t.lease_epoch, t.host_scope_json, a.work_dir, a.issue_id
      FROM turn_attempts t LEFT JOIN actors a ON a.id = t.actor_id
      WHERE t.status = 'running' AND t.actor_id <> ?`).all(actorId);
    for (const peer of peers) {
      const other = this.dispatchedByActor.get(String(peer.actor_id));
      const pending = this.pendingDrains.get(String(peer.turn_id));
      if ((other?.transportMode === 'remote-cas' && other.turnId === peer.turn_id &&
          other.kernelTurnLeaseEpoch === peer.lease_epoch) ||
          (pending?.transportMode === 'remote-cas' && pending.actorId === peer.actor_id &&
          this.kernelTurnLeases.get(pending.turnId)?.leaseEpoch === peer.lease_epoch)) continue;
      const scope = typeof peer.host_scope_json === 'string' ? JSON.parse(peer.host_scope_json) : null;
      // Pre-upgrade local grants cannot prove disjointness. Include both
      // the canonical grant-time path (never resolve it again) and the
      // current binding. Root/project workdirs also cover reports.
      const reports = peer.issue_id && resolveRemoteDeliverablesDir(db, String(peer.actor_id), this.env, 'grant');
      if (!scope || [scope, ...(scope.additional ?? [])].some(grant =>
          (grant.workDir && overlaps(grant.workDir)) ||
          (grant.deliverablesDir && overlaps(grant.deliverablesDir)) ||
          (issueId && issueId === grant.issueId)) ||
          (typeof peer.work_dir === 'string' && peer.work_dir.trim() && overlaps(canonicalHostRoot(peer.work_dir.trim()))) ||
          (reports && overlaps(canonicalHostRoot(reports.hostDir))) ||
          (issueId && issueId === peer.issue_id)) {
        throw new Error('remote_cas_writeback_busy');
      }
    }
  }

  // An execution epoch and a worktree epoch are independent. In particular,
  // a completed node releases its worktree lease before boundary.commit.
  // A newer path lease (even one since released) fences compensation too.
  private hostWriteGuard(actorId: string, receipt: NodeTurnResultRecord, epoch?: number): () => void {
    const db = this.store?.db;
    if (!db) return () => {};
    const latest = db.prepare(`SELECT turn_id, lease_epoch, status FROM turn_attempts
      WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1`);
    const workspace = receipt.workspaceBinding;
    const pathLease = workspace?.worktree && db.prepare(`SELECT turn_id, lease_epoch FROM worktree_leases
      WHERE worktree_path = ? ORDER BY lease_epoch DESC LIMIT 1`);
    return () => {
      const turn = latest.get(actorId);
      const lease = workspace && pathLease?.get(workspace.root);
      const turnChanged = turn && (turn.turn_id !== receipt.turnId ||
        (epoch !== undefined && (turn.lease_epoch !== epoch || turn.status !== 'running')));
      const pathChanged = lease && (lease.turn_id !== receipt.turnId || lease.lease_epoch !== receipt.leaseEpoch);
      // The socket-backed dispatcher and the Kernel share the same durable
      // store. Missing evidence there cannot authorize a host mutation.
      const missingOwner = this.ownedRpcClient && (!epoch || !turn || (pathLease && !lease));
      if (missingOwner || turnChanged || pathChanged) {
        throw Object.assign(new Error('TURN_NOT_OWNED: host writeback superseded'), { code: 'TURN_NOT_OWNED' });
      }
    };
  }

  // boundary_batches is written in the same transaction as the assistant
  // message, inbox drain and attempt settlement. An absent row alone cannot
  // prove rejection: GroupCommit may still be processing a disconnected RPC.
  private hasCommittedBoundary(boundary: Pick<BoundaryRequest, 'actorId' | 'turnId' | 'leaseEpoch' | 'idempotencyKey'>): boolean {
    if (!boundary.idempotencyKey) return false;
    const row = this.store!.db.prepare(
      'SELECT response_json FROM boundary_batches WHERE actor_id = ? AND idempotency_key = ?',
    ).get(boundary.actorId, boundary.idempotencyKey);
    if (!row) return false;
    const meta = JSON.parse(String(row.response_json))._idemMeta;
    if (meta?.op !== 'boundary.commit' || meta.spendReconciliationOnly || meta.turnId !== (boundary.turnId ?? null)) return false;
    if (meta.leaseEpoch === (boundary.leaseEpoch ?? null)) return true;
    // The Gateway journal always names the execution, even after a delivery
    // on a new epoch committed and the reply was lost.
    return !!boundary.leaseEpoch && !!meta.leaseEpoch && !!this.store!.db.prepare(`SELECT 1 FROM turn_attempts
      WHERE actor_id=? AND turn_id=? AND lease_epoch=? AND remote_receipt_epoch=?`)
      .get(boundary.actorId, boundary.turnId!, meta.leaseEpoch, boundary.leaseEpoch);
  }

  private drainRemoteCasInbox(
    actorId: string,
    rec: Pick<DispatchedActorRecord, 'turnId' | 'oldestInboxSeq'>,
    seqs: number[],
    allowWake: boolean,
  ): void {
    const drainFn = this.customDrainInbox
      ? (s: number[]) => this.customDrainInbox!(s, actorId)
      : this.rpcFn
        ? (s: number[]) => this.rpcFn!({ op: 'inbox.drain', seqs: s, ownerActorId: actorId })
        : null;
    if (!drainFn && !this.commitBoundary) return;
    if (this.store?.db && !this.pendingDrains.has(rec.turnId)) {
      const receipt = this.turnResultsById.get(rec.turnId);
      if (receipt?.outcome === 'ok') {
        this.pendingDrains.set(rec.turnId, receipt);
        this.touchOutputReceiptBlobs(receipt, this.now());
      }
    }
    this.drainingActors.add(actorId);
    const task = (async () => {
      let shouldWake = false;
      let preparingResult = false;
      let artifactOverflow = false;
      let boundaryCommitted = false;
      const receipt = this.pendingDrains.get(rec.turnId) ?? this.turnResultsById.get(rec.turnId);
      const lockHost = () => {
        if (!this.store?.db || !(receipt?.workspaceBinding || receipt?.deliverablesBinding)) return () => {};
        const unlock = tryLockHostWriteback(this.store.db, actorId,
          receipt.workspaceBinding?.root ?? null, receipt.deliverablesBinding?.issueId ?? null, 'publish', receipt.deliverablesBinding?.hostDir);
        if (!unlock) throw new Error('remote_cas_writeback_busy');
        try {
          this.assertNoOtherHostWriter(actorId, receipt);
          return unlock;
        } catch (err) {
          unlock();
          throw err;
        }
      };
      try {
        let kernelLease = this.kernelTurnLeases.get(rec.turnId);
        if (receipt?.kernelTurnLeaseEpoch && (!kernelLease ||
            (kernelLease.receiptEpoch ?? kernelLease.leaseEpoch) !== receipt.kernelTurnLeaseEpoch ||
            kernelLease.actorId !== actorId)) {
          this.abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check', reason: 'execution_epoch_mismatch', leaseEpoch: receipt.kernelTurnLeaseEpoch,
          });
          return;
        }
        let leaseCheck = await this.verifyRemoteCasLeaseBeforeWrite(actorId, rec.turnId, kernelLease, receipt?.nodeId);
        if (!leaseCheck.valid && receipt) {
          const recovered = await this.recoverRemoteReceipt(receipt, seqs);
          if (recovered) {
            kernelLease = recovered;
            leaseCheck = { valid: true };
          }
        }
        if (!leaseCheck.valid) {
          this.abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check',
            reason: leaseCheck.reason,
            leaseEpoch: kernelLease?.leaseEpoch,
            error: leaseCheck.error,
          });
          return;
        }
        preparingResult = true;

        const previous = this.pendingUndo.get(rec.turnId) ?? this.turnResultStore?.getHostUndo?.(rec.turnId);
        const executionEpoch = kernelLease?.receiptEpoch ?? kernelLease?.leaseEpoch;
        if (previous && (previous.actorId !== actorId || previous.epoch !== executionEpoch)) {
          throw new Error('TURN_NOT_OWNED: undo epoch mismatch');
        }
        const undo: PendingHostUndo = previous ?? { actorId, epoch: executionEpoch ?? 0 };
        const saveUndo = (phase: PendingHostUndo['phase']) => {
          if (!undo.workspace && !undo.deliverables) return;
          undo.phase = phase;
          this.pendingUndo.set(rec.turnId, undo);
          this.turnResultStore?.saveHostUndo?.(rec.turnId, undo);
        };
        const assertOwner = receipt && (receipt.workspaceBinding || receipt.deliverablesBinding)
          ? this.hostWriteGuard(actorId, receipt, kernelLease?.leaseEpoch) : () => {};
        const rollbackLocked = async (stage: string) => {
          for (const target of ['deliverables', 'workspace'] as const) {
            const part = undo[target];
            if (!part) continue;
            const binding = target === 'workspace' ? receipt?.workspaceBinding : receipt?.deliverablesBinding;
            try {
              if (!binding) throw new Error('remote_cas_rollback_binding_missing');
              await rollbackHostUndo(part, binding, assertOwner, link => {
                this.turnResultStore?.saveHostUndo?.(rec.turnId, undo, { target, link });
              }, this.workspaceStore);
            } catch (err) {
              this.log({ event: 'gateway.node_turn_dispatcher.remote_cas_rollback_error',
                ts: this.now(), actorId, turnId: rec.turnId, stage, target, error: String(err) });
              throw err;
            }
          }
          // Replay is idempotent across partially completed compensation.
          // Never discard the only preimages until *both* targets succeeded.
          if (this.pendingUndo.has(rec.turnId)) {
            this.turnResultStore?.saveHostUndo?.(rec.turnId, null);
            this.pendingUndo.delete(rec.turnId);
            await this.cleanupUndoBlobs(rec.turnId, undo);
          }
        };
        const rollbackApplied = async (stage: string) => {
          if (boundaryCommitted || !(undo.workspace || undo.deliverables)) return;
          saveUndo('rollback'); // before lock acquisition, which may fail
          const unlock = lockHost();
          try { await rollbackLocked(stage); } finally { unlock(); }
        };
        if (previous) this.pendingUndo.set(rec.turnId, previous);
        const compensating = previous?.phase === 'publishing' || previous?.phase === 'rollback';

        // Phase 1: Validate & stage BOTH workspace and deliverables (plus boundary payload)
        // completely asynchronously BEFORE mutating any host file or Git branch HEAD.
        let workspacePlan: StagedApplyPlan<void> | null = null;
        if (receipt?.outcome === 'ok' && receipt.workspaceBinding) {
          if (!this.workspaceStore) throw new Error('remote_cas_store_unavailable');
          if (this.store?.db) {
            const binding = receipt.workspaceBinding;
            const actor = this.store.db.prepare(binding.worktree
              ? 'SELECT work_dir, workspace_json FROM actors WHERE id = ?'
              : 'SELECT work_dir FROM actors WHERE id = ?').get(actorId);
            if (binding.worktree) {
              const current = parseActorWorkspaceBindingJson(typeof actor?.workspace_json === 'string' ? actor.workspace_json : null);
              if (current?.kind !== 'worktree' || current.branch !== binding.worktree.branch ||
                  (await fsp.realpath(current.root)) !== binding.root || JSON.stringify(current.writeScope) !== JSON.stringify(binding.writeScope)) {
                throw new Error('remote_cas_workspace_rebound');
              }
            }
            if (typeof actor?.work_dir !== 'string' || (await fsp.realpath(actor.work_dir)) !== receipt.workspaceBinding.root) {
              throw new Error('remote_cas_workspace_rebound');
            }
          }
          if (!previous) workspacePlan = await prepareWorkspaceApply(this.workspaceStore, receipt.workspaceBinding, receipt);
        }

        // Failed diagnostics may omit identity fields. Only recover a completed
        // answer and independent reports from an explicitly bound overflow result.
        const useBoundary = Boolean(receipt && this.commitBoundary && this.store?.db);
        const output = !compensating && useBoundary && receipt
          ? await this.readRemoteCasOutputAsync(receipt, rec.turnId, actorId, receipt.outcome === 'error')
          : null;
        artifactOverflow = receipt?.outcome === 'error' && !!receipt.error?.startsWith('remote_cas_snapshot_too_large:')
          && output?.errorCode === 'remote_cas_snapshot_too_large' && output.outcome === 'error' && output.schemaVersion === 1
          && output.turnId === rec.turnId && output.actorId === actorId && output.nodeId === receipt.nodeId
          && Array.isArray(output.artifacts) && output.artifacts.length === 0;
        let deliverablesPlan: StagedApplyPlan<string[]> | null = null;
        const checkDeliverablesBinding = (purpose: 'remote' | 'publish') => {
          const binding = receipt?.deliverablesBinding;
          if (!this.store?.db || !binding) return;
          const expected = resolveRemoteDeliverablesDir(this.store.db, actorId, this.env, purpose);
          if (!expected || expected.hostDir !== binding.hostDir || expected.issueId !== binding.issueId) {
            throw new Error('remote_cas_deliverables_rebound');
          }
        };
        if (receipt?.deliverablesBinding && (receipt.outcome === 'ok' || artifactOverflow || undo.deliverables)) {
          if (!this.workspaceStore) throw new Error('remote_cas_store_unavailable');
          checkDeliverablesBinding('remote');
          if (!previous) deliverablesPlan = await prepareDeliverablesApply(this.workspaceStore, receipt.deliverablesBinding, receipt);
        }

        if (compensating) {
          // No RPC was possible before the published checkpoint, or Kernel
          // already rejected it. Complete compensation before any redelivery.
          preparingResult = false;
          await rollbackApplied('resume');
          this.recordActorBackoff(actorId, this.now(), rec.oldestInboxSeq, allowWake && !this.stopping);
          return;
        }

        const boundary = useBoundary
          ? this.remoteBoundary(actorId, receipt!, seqs, output, artifactOverflow, kernelLease)
          : undefined;
        if (!useBoundary && (!drainFn || receipt?.outcome === 'error')) {
          throw new Error('remote_cas_boundary_unavailable');
        }

        // A binding grants a destination even for text-only turns. Lock only
        // for staged writes or a prior publication with outstanding undo.
        const unlock = workspacePlan?.writesHost || deliverablesPlan?.writesHost || previous ? lockHost() : undefined;
        try {
          assertOwner();
          // 'publish' can provision the managed report root for Git coordinators.
          if (deliverablesPlan?.writesHost) checkDeliverablesBinding('publish');
          // A publishing checkpoint precedes each destructive syscall.
          // Only a fully published result can be sent to Kernel or replayed.
          if (workspacePlan) {
            const applied = await workspacePlan.commit(assertOwner, part => {
              undo.workspace = part;
              saveUndo('publishing');
            });
            undo.workspace = applied.undo;
          }
          if (deliverablesPlan) {
            const applied = await deliverablesPlan.commit(assertOwner, part => {
              undo.deliverables = part;
              saveUndo('publishing');
            });
            undo.deliverables = applied.undo;
          }
          if (!previous) saveUndo('published');
        } catch (err) {
          if (!previous && this.pendingUndo.has(rec.turnId)) {
            saveUndo('rollback');
            await rollbackLocked('apply_host');
          }
          throw err;
        } finally {
          unlock?.();
        }

        preparingResult = false;
        if (useBoundary) {
          if (boundary) {
            try {
              await this.commitBoundary!(boundary);
              boundaryCommitted = true;
            } catch (commitErr) {
              if (this.hasCommittedBoundary(boundary)) {
                boundaryCommitted = true;
                this.log({
                  event: 'gateway.node_turn_dispatcher.remote_cas_commit_reconciled',
                  ts: this.now(), actorId, turnId: rec.turnId, leaseEpoch: kernelLease?.leaseEpoch,
                });
              } else if (isTurnNotOwnedError(commitErr)) {
                // A rejection can race a successor. Never compensate on its lease.
                const owner = await this.verifyRemoteCasLeaseBeforeWrite(actorId, rec.turnId, kernelLease, receipt?.nodeId);
                // Restart between heartbeat and commit. Leave the published
                // checkpoint intact for a fresh claim on the next drain.
                if (!owner.valid && this.interruptedByKernelRestart(receipt, kernelLease?.leaseEpoch)) throw commitErr;
                if (owner.valid) await rollbackApplied('commit_boundary');
                this.abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
                  stage: 'commit_boundary',
                  reason: 'turn_not_owned',
                  leaseEpoch: kernelLease?.leaseEpoch,
                  error: commitErr instanceof Error ? commitErr.message : String(commitErr),
                });
                return;
              } else {
                // Keep the receipt and host files on an unknown transport
                // outcome. The next delivery uses the same idempotency key.
                if (commitErr instanceof Error && 'kernelRejected' in commitErr && commitErr.kernelRejected) {
                  await rollbackApplied('commit_boundary');
                }
                throw commitErr;
              }
            }
          } else {
            boundaryCommitted = true;
          }
          await this.releaseKernelTurnLease(
            actorId,
            rec.turnId,
            receipt!.outcome === 'error' ? 'failed' : 'released',
            receipt!.outcome === 'error' ? receipt!.error : undefined,
          );
        } else {
          try {
            await drainFn!(seqs);
            boundaryCommitted = true;
          } catch (drainErr) {
            if (this.store?.db && seqs.every(seq => !this.isInboxSeqStillUndrained(seq))) {
              boundaryCommitted = true;
            } else {
              if (drainErr instanceof Error && 'kernelRejected' in drainErr && drainErr.kernelRejected) {
                await rollbackApplied('drain_inbox');
              }
              throw drainErr;
            }
          }
          await this.releaseKernelTurnLease(actorId, rec.turnId, 'released');
        }
        if (receipt) await this.cleanupCommittedBackups(receipt, undo);
        if (receipt?.outcome !== 'error' && this.store?.db && seqs.some((s) => this.isInboxSeqStillUndrained(s))) {
          this.recordActorBackoff(actorId, this.now(), rec.oldestInboxSeq, allowWake && !this.stopping);
          return;
        }
        this.finishDrain(rec.turnId);
        this.actorBackoff.delete(actorId);
        if (!this.store?.db && rec.oldestInboxSeq !== null) {
          setBoundedLru(this.lastOkSeqByActor, actorId, rec.oldestInboxSeq, this.maxTrackedActors);
        }
        shouldWake = allowWake && !this.stopping;
      } catch (err) {
        if (err instanceof Error && err.message === 'remote_cas_writeback_busy') {
          this.recordActorBackoff(actorId, this.now(), rec.oldestInboxSeq, allowWake && !this.stopping);
          return;
        }
        if (preparingResult && isTurnNotOwnedError(err)) {
          const leaseEpoch = this.kernelTurnLeases.get(rec.turnId)?.leaseEpoch;
          if (this.interruptedByKernelRestart(receipt, leaseEpoch)) {
            this.recordActorBackoff(actorId, this.now(), rec.oldestInboxSeq, allowWake && !this.stopping);
            return;
          }
          // A newer path lease need not have superseded the actor lease yet.
          await this.releaseKernelTurnLease(actorId, rec.turnId, 'interrupted', 'host_writeback_superseded');
          this.abandonStaleRemoteCasDrain(actorId, rec.turnId, seqs, {
            stage: 'pre_write_lease_check', reason: 'host_writeback_superseded', leaseEpoch,
          });
          return;
        }
        this.lastError = err instanceof Error ? err.message : String(err);
        const pending = this.pendingDrains.get(rec.turnId);
        // Only processing failures exhaust the task. A Kernel outage retries
        // delivery of the same receipt without running the node again.
        if (preparingResult && !this.pendingUndo.has(rec.turnId) && pending?.outcome === 'ok' &&
            this.terminalRemoteError(actorId, seqs[0]!, this.lastError, rec.turnId)) {
          this.queueRemoteFailure({ ...pending, outcome: 'error', error: this.lastError });
        } else if (preparingResult && !this.pendingUndo.has(rec.turnId) && pending?.deliverablesBinding && artifactOverflow) {
          // A rejected report must not prevent settlement of the completed model call.
          this.queueRemoteFailure({ ...pending, deliverablesBinding: undefined,
            error: `${pending.error}，报告未写入（${redactSecrets(this.lastError).slice(0, 500)}）` });
        }
        this.log({
          event: 'gateway.node_turn_dispatcher.remote_cas_drain_error',
          ts: this.now(), actorId, turnId: rec.turnId, seqs, error: this.lastError,
        });
        this.recordActorBackoff(actorId, this.now(), rec.oldestInboxSeq, allowWake && !this.stopping);
      } finally {
        this.drainingActors.delete(actorId);
      }
      if (shouldWake) this.wake();
    })();
    this.inFlightDrains.add(task);
    void task.finally(() => {
      this.inFlightDrains.delete(task);
    });
  }

  private settleGuardedTurn(
    actorId: string, rec: DispatchedActorRecord, outcome: 'ok' | 'error' | 'cancelled',
    cancelReason: string | undefined, now: number, allowWake: boolean,
    meta?: NodeTurnCompleteMeta,
    skipBackoff = false,
  ): void {
    const alreadySettled = this.hasSettledTurn(rec.turnId);
    setBoundedLru(this.settledTurnIds, rec.turnId, now, this.maxTrackedActors);
    if (cancelReason?.startsWith('node_nack:')) { this.applyNodeNackCooldown(actorId, rec, cancelReason, now); return; }
    if (this.dispatchedByActor.get(actorId)?.turnId === rec.turnId) {
      this.dispatchedByActor.delete(actorId);
      this.resolvedCliIdByActor.delete(actorId);
    }
    this.actorByTurnId.delete(rec.turnId);
    this.clearRemoteLiveContextTelemetry(actorId, rec.turnId);
    const lease = this.nodeBridge.getTurnLease(rec.turnId);
    // A reconnect may deliver turn.complete before worktree_lease.list returns.
    // Resolve the same Kernel membership for the receipt and the actual drain.
    const claimed = rec.transportMode === 'remote-cas' && this.store?.db
      ? queryAdoptedActorInboxSeqsFromDb(this.store.db, this.stmtCache, actorId, rec.turnId,
          this.kernelTurnLeases.get(rec.turnId)?.leaseEpoch ?? rec.kernelTurnLeaseEpoch)
      : undefined;
    const resultInboxSeqs = claimed ?? rec.dispatchedInboxSeqs ??
      (rec.oldestInboxSeq !== null ? [rec.oldestInboxSeq] : undefined);
    const outputSha256 = meta?.outputSha256 ?? lease?.outputSha256;
    const sessionId = meta?.sessionId ?? lease?.sessionId;
    const errorMsg = meta?.error ?? lease?.error ?? cancelReason;
    if (isBusyCompletion(outcome, errorMsg)) {
      this.deletePersistedDispatchedTurn(rec.turnId);
      this.stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, TURN_BUSY_REASON);
      this.releaseTurnBudgetReservation(rec.turnId);
      this.releaseBusyTurn(actorId, rec.turnId, now, allowWake);
      return;
    }
    const completedAt = meta?.completedAt ?? lease?.completedAt ?? now;
    const failureDiagnostics =
      outcome === 'error' && rec.transportMode === 'remote-cas'
        ? this.buildFailureDiagnostics({
            turnId: rec.turnId,
            actorId,
            nodeId: meta?.nodeId ?? rec.nodeId,
            outputSha256,
            progressTail: rec.progressTail,
            existingDiagnostics: meta?.diagnostics,
          })
        : undefined;
    const { record } = this.recordTurnResult({
      turnId: rec.turnId,
      transportMode: rec.transportMode,
      workspaceBinding: rec.workspaceBinding,
      deliverablesBinding: rec.deliverablesBinding,
      actorId,
      ...(rec.issueId ? { issueId: rec.issueId } : {}),
      nodeId: meta?.nodeId ?? rec.nodeId,
      ...(meta?.leaseEpoch !== undefined ? { leaseEpoch: meta.leaseEpoch } : lease?.leaseEpoch !== undefined ? { leaseEpoch: lease.leaseEpoch } : {}),
      outcome,
      ...(outputSha256 !== undefined ? { outputSha256 } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(errorMsg !== undefined ? { error: errorMsg } : {}),
      ...(failureDiagnostics !== undefined ? { diagnostics: failureDiagnostics } : {}),
      completedAt,
      ...(resultInboxSeqs ? { inboxSeqs: resultInboxSeqs } : {}),
    });
    if (rec.transportMode === 'remote-cas') {
      this.emitRemoteLiveEvent({
        actorId,
        turnId: rec.turnId,
        kind: 'status',
        ts: completedAt,
        text: outcome === 'ok' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'failed',
        meta: {
          nodeId: meta?.nodeId ?? rec.nodeId,
          transportMode: 'remote-cas',
          ...(rec.issueId ? { issueId: rec.issueId } : {}),
          outcome,
          ...(errorMsg ? { error: redactSecrets(errorMsg).slice(0, 500) } : {}),
        },
      });
    }
    if (rec.transportMode === 'remote-cas' && outcome === 'ok') {
      this.recordRemoteSessionTurnComplete({
        actorId,
        issueId: rec.issueId,
        nodeId: meta?.nodeId ?? rec.nodeId,
        ...(rec.pinnedNodeId ? { pinnedNodeId: rec.pinnedNodeId } : {}),
        turnId: rec.turnId,
        prompt: rec.remotePrompt,
        outputSha256,
        sessionId,
        requiredCapabilities: rec.requiredCapabilities,
        sandboxMode: rec.sandboxMode,
        workspaceRoot: rec.workspaceBinding?.root,
        outcome,
        completedAt,
      });
    } else if (rec.transportMode === 'remote-cas' && outcome === 'error') {
      this.log({
        event: 'gateway.node_turn_dispatcher.remote_turn_error_diagnostics',
        ts: completedAt,
        actorId,
        nodeId: meta?.nodeId ?? rec.nodeId,
        turnId: rec.turnId,
        ...(errorMsg ? { error: redactSecrets(errorMsg).slice(0, 1000) } : {}),
        ...(outputSha256 ? { outputSha256 } : {}),
        ...(failureDiagnostics ? { diagnostics: failureDiagnostics } : {}),
      });
      if (isStaleRemoteSessionError(errorMsg)) {
        this.invalidateRemoteSessionDriverId(actorId, rec.issueId, completedAt);
      }
      if (typeof errorMsg === 'string' && errorMsg.includes('remote_cas_git_sync_base_missing')) {
        this.invalidateRemoteSessionGitSync(actorId, rec.issueId, completedAt);
        const failedGitCommonDir =
          this.gitCommonDirByTurnId.get(rec.turnId) ??
          (rec.workspaceBinding?.root ? this.gitCommonDirByRoot.get(rec.workspaceBinding.root) : undefined);
        this.invalidateNodeRepoSyncedCommits(meta?.nodeId ?? rec.nodeId, failedGitCommonDir);
      }
    }
    this.gitCommonDirByTurnId.delete(rec.turnId);
    this.deletePersistedDispatchedTurn(rec.turnId);
    this.stopAndReleaseWorktreeLease(rec.turnId, rec.worktreeLease, `turn_${outcome}`);
    if (outcome !== 'ok') {
      let diskFullFailoverReady = false;
      if (rec.transportMode === 'remote-cas' && outcome === 'error' && isRemoteDiskFullError(errorMsg)) {
        const failedNodeId = meta?.nodeId ?? rec.nodeId;
        if (this.stickyNodeByActor.get(actorId) === failedNodeId) {
          this.stickyNodeByActor.delete(actorId);
        }
        this.markNodeDiskFullCooldown(failedNodeId, rec.agentType, now);
        if (this.hasAlternateNodeForDiskFullFailover(actorId, rec, failedNodeId, now)) {
          diskFullFailoverReady = true;
        } else {
          this.terminalDiskFullTurns.add(rec.turnId);
        }
      }
      const isTerminalErr =
        rec.transportMode === 'remote-cas' &&
        outcome === 'error' &&
        Boolean(resultInboxSeqs?.length) &&
        this.terminalRemoteError(actorId, resultInboxSeqs![0]!, errorMsg ?? '', rec.turnId);
      this.terminalDiskFullTurns.delete(rec.turnId);
      if (isTerminalErr) {
        this.queueRemoteFailure(record);
        return;
      }
      // The Kernel lease also holds the estimate. Do not reopen the slot
      // between a failed remote call and accounting for its partial usage.
      const release = () => {
        this.releaseTurnBudgetReservation(rec.turnId);
        return this.releaseKernelTurnLease(actorId, rec.turnId, outcome === 'cancelled' ? 'interrupted' : 'failed', errorMsg);
      };
      const reconciliation = rec.transportMode === 'remote-cas' && this.reconcileNonTerminalRemoteSpend(actorId, rec.turnId, record);
      if (reconciliation) this.trackLeaseOp(reconciliation.finally(release));
      else void release();
      if (skipBackoff) {
        this.actorBackoff.delete(actorId);
        if (allowWake) this.wake();
      } else if (diskFullFailoverReady) {
        const attempts = (this.actorBackoff.get(actorId)?.attempts ?? 0) + 1;
        setBoundedLru(
          this.actorBackoff,
          actorId,
          { attempts, cooldownUntil: now, lastOldestInboxSeq: rec.oldestInboxSeq },
          this.maxTrackedActors,
        );
        if (allowWake) this.wake();
      } else {
        this.recordActorBackoff(actorId, now, rec.oldestInboxSeq, allowWake);
      }
      return;
    }
    if (rec.transportMode === 'remote-cas' && (this.commitBoundary || this.customDrainInbox || this.rpcFn)) {
      if (alreadySettled) {
        // The first settlement owns its Kernel lease until writeback ends.
        if (!this.drainingActors.has(actorId) && allowWake) this.wake();
        return;
      }
      const candidateSeqs = [...(resultInboxSeqs ?? [])];
      const seqsToDrain = this.store?.db
        ? candidateSeqs.filter((seq) => this.isInboxSeqStillUndrained(seq))
        : candidateSeqs;
      if (seqsToDrain.length > 0) {
        this.drainRemoteCasInbox(actorId, rec, seqsToDrain, allowWake);
        return;
      }
      this.releaseTurnBudgetReservation(rec.turnId);
      void this.releaseKernelTurnLease(actorId, rec.turnId, 'released');
      this.actorBackoff.delete(actorId);
      if (allowWake) this.wake();
      return;
    }
    this.releaseTurnBudgetReservation(rec.turnId);
    void this.releaseKernelTurnLease(actorId, rec.turnId, 'released');
    if (rec.oldestInboxSeq !== null) {
      if (this.store?.db) {
        if (this.isInboxSeqStillUndrained(rec.oldestInboxSeq)) { this.recordActorBackoff(actorId, now, rec.oldestInboxSeq, allowWake); return; }
        this.actorBackoff.delete(actorId);
      } else setBoundedLru(this.lastOkSeqByActor, actorId, rec.oldestInboxSeq, this.maxTrackedActors);
    } else this.actorBackoff.delete(actorId);
    if (allowWake) this.wake();
  }

  private handleLeaseTransition(ev: LeaseTransitionEvent): void {
    this.maybeDetectSystemWake(this.now());
    if (ev.to === 'connected' && ev.reason === 'adopted_on_reconnect') {
      if (!this.actorByTurnId.has(ev.turnId)) {
        this.adoptUntrackedNodeWorktreeLeases(ev.nodeId, { hintTurnIds: [ev.turnId], wakeOnDone: true });
      }
      return;
    }
    const actorId = this.actorByTurnId.get(ev.turnId);
    const rec = actorId ? this.dispatchedByActor.get(actorId) : undefined;
    if (ev.to === 'connected' && ev.reason === 'reconciled_reconnect') {
      // The handshake matched the node, turn and epoch. Record receipt before
      // registration wakes the dispatcher, even if turn.ack was lost.
      if (rec?.turnId === ev.turnId && rec.nodeId === ev.nodeId) rec.ackedAt ??= this.now();
      return;
    }
    if (ev.to === 'waiting_node') {
      if (actorId && rec && rec.turnId === ev.turnId && rec.worktreeLease) {
        const now = this.now();
        const lostReason = this.resolveLostWorktreeLeaseReason(rec.worktreeLease, now);
        if (lostReason) {
          this.cancelActorTurn(actorId, lostReason, { expectedTurnId: rec.turnId, skipBackoff: true, wake: true });
        } else {
          const wtStatus = this.queryWorktreeLeaseStatus(rec.worktreeLease.leaseId);
          if (wtStatus.state === 'found' && wtStatus.status === 'waiting_node' && wtStatus.expiresAt > now) {
            this.scheduleDelayedWake(wtStatus.expiresAt - now + 1);
          }
        }
      }
      return;
    }
    if (ev.to !== 'completed' && ev.to !== 'cancelled') return;
    const lease = this.nodeBridge.getTurnLease(ev.turnId);
    const meta: NodeTurnCompleteMeta = {
      nodeId: ev.nodeId,
      leaseEpoch: ev.leaseEpoch,
      completedAt: ev.ts,
      ...(ev.outputSha256 !== undefined ? { outputSha256: ev.outputSha256 } : lease?.outputSha256 !== undefined ? { outputSha256: lease.outputSha256 } : {}),
      ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : lease?.sessionId !== undefined ? { sessionId: lease.sessionId } : {}),
      ...(ev.error !== undefined ? { error: ev.error } : lease?.error !== undefined ? { error: lease.error } : {}),
    };
    if (actorId && rec && rec.turnId === ev.turnId) {
      this.settleGuardedTurn(
        actorId,
        rec,
        lease?.outcome ?? (ev.to === 'cancelled' ? 'cancelled' : 'ok'),
        lease?.cancelReason ?? (ev.to === 'cancelled' ? ev.reason : undefined),
        this.now(),
        true,
        meta,
        this.skipBackoffCancelTurns.has(ev.turnId),
      );
      return;
    }
    if (ev.to === 'completed' && !this.pendingDrains.has(ev.turnId) && this.settledTurnIds.has(ev.turnId)) {
      this.maybeReopenCancelledRemoteTurn(ev.turnId, ev.nodeId);
    }
    if (this.hasSettledTurn(ev.turnId)) return;
    if (lease && this.trySettleUntrackedTurn(lease, meta)) return;
    if (isBusyCompletion(lease?.outcome, meta.error)) {
      this.releaseTurnBudgetReservation(ev.turnId);
      return;
    }
    if (ev.to === 'completed') {
      // Legacy bridges may only identify the actor after async adoption.
      this.recordTurnResult({ ...meta, turnId: ev.turnId, outcome: lease?.outcome ?? 'ok', completedAt: ev.ts });
    }
  }

  private hasSettledTurn(turnId: string): boolean {
    return this.settledTurnIds.has(turnId) || this.pendingDrains.has(turnId);
  }

  private trySettleUntrackedTurn(lease: TurnLeaseRecord, meta?: NodeTurnCompleteMeta): boolean {
    const { turnId } = lease;
    const running = this.queryRunningTurnAttemptByTurnId(turnId);
    const restart = running ? null : this.queryRecoverableKernelRestartAttemptByTurnId(turnId, lease.nodeId);
    const reopened = !isActiveLeaseState(lease.state) && lease.state === 'completed'
      ? this.maybeReopenCancelledRemoteTurn(turnId, lease.nodeId)
      : null;
    const saved = this.getPersistedDispatchedTurn(turnId) ?? reopened;
    const actorId = running?.actorId ?? restart?.actorId ?? saved?.actorId;
    if (!actorId) return false;
    const persisted = saved?.actorId === actorId ? saved : null;
    this.ensureKernelTurnLeaseTracked(
      actorId,
      turnId,
      running?.leaseEpoch ?? restart?.receiptEpoch ?? persisted?.kernelTurnLeaseEpoch,
      lease.nodeId,
    );
    this.settleRecoveredTurn(actorId, lease, persisted, undefined, meta);
    return true;
  }

  private queryLiveWorktreeLeaseForTurn(turnId: string, nodeId: string): DispatchedWorktreeLease | undefined {
    if (!this.store?.db) return undefined;
    try {
      const row = this.store.db.prepare(
        `SELECT lease_id, lease_epoch, worktree_path
         FROM worktree_leases
         WHERE turn_id = ? AND node_id = ? AND status IN ('active', 'waiting_node')
         ORDER BY lease_epoch DESC
         LIMIT 1`,
      ).get(turnId, nodeId) as { lease_id?: unknown; lease_epoch?: unknown; worktree_path?: unknown } | undefined;
      if (!row || typeof row.lease_id !== 'string' || typeof row.worktree_path !== 'string') return undefined;
      const leaseEpoch = Number(row.lease_epoch);
      if (!Number.isInteger(leaseEpoch) || leaseEpoch <= 0) return undefined;
      return {
        leaseId: row.lease_id,
        leaseEpoch,
        worktreePath: row.worktree_path,
        ttlMs: this.worktreeLeaseTtlMs,
      };
    } catch {
      return undefined;
    }
  }

  private settleRecoveredTurn(
    actorId: string, lease: TurnLeaseRecord, persisted: PersistedDispatchedTurnMeta | null,
    adopted?: AdoptedTurnInbox,
    meta?: NodeTurnCompleteMeta,
  ): void {
    const { turnId, nodeId } = lease;
    const transportMode = adopted?.transportMode ?? persisted?.transportMode ??
      this.nodeBridge.getNode?.(nodeId)?.transportMode ??
      this.nodeBridge.listNodes().find(node => node.nodeId === nodeId)?.transportMode;
    // Only a successful remote delivery needs to take over settlement from
    // adoption. Preserve the adoption release and busy cooldown for the rest.
    if (adopted && (transportMode !== 'remote-cas' || lease.state !== 'completed' || lease.outcome !== 'ok' ||
        adopted.oldestInboxSeq === null || !(this.commitBoundary || this.customDrainInbox || this.rpcFn))) {
      this.deletePersistedDispatchedTurn(turnId);
      this.releaseAdoptedTurn(actorId, lease);
      return;
    }
    const recoveredWorktreeLease = this.queryLiveWorktreeLeaseForTurn(turnId, nodeId);
    const rec: DispatchedActorRecord = {
      ...persisted, ...adopted, turnId, nodeId, transportMode,
      agentType: 'default', dispatchedAt: persisted?.dispatchedAt ?? lease.createdAt,
      nodeLastSeenAt: 0, ackedAt: lease.createdAt,
      oldestInboxSeq: adopted ? adopted.oldestInboxSeq : persisted?.oldestInboxSeq ?? null,
      dispatchedInboxSeqs: adopted ? adopted.dispatchedInboxSeqs : persisted?.inboxSeqs,
      ...(recoveredWorktreeLease ? { worktreeLease: recoveredWorktreeLease } : {}),
    };
    this.settleGuardedTurn(actorId, rec, lease.outcome ?? (lease.state === 'cancelled' ? 'cancelled' : 'ok'),
      lease.cancelReason, this.now(), true, meta);
  }

  private awaitingTurnReport(
    entry: DispatchedActorRecord, attempt: TurnAttemptStatus, now: number,
    lease = this.nodeBridge.getTurnLease(entry.turnId),
  ): boolean {
    if (attempt.status !== 'completed' && attempt.status !== 'committed' && attempt.status !== 'released') return false;
    if (now - (attempt.settledAt ?? entry.dispatchedAt) < this.claimGraceMs) return true;
    if (!lease || lease.nodeId !== entry.nodeId || !isPlainLocalRelease(entry, attempt)) return false;
    // Local release precedes the node's report. Keep its transport lease
    // through disconnect grace, then allow one claim window for replay.
    // A connected lease's updatedAt tracks handshake, not heartbeat.
    return withinDisconnectGrace(lease, now) ||
      (lease.state === 'connected' && now - lease.updatedAt < this.claimGraceMs);
  }

  private pruneDispatchedGuards(now: number): boolean {
    this.maybeDetectSystemWake(now);
    let cancelledTerminal = false;
    for (const [actorId, entry] of [...this.dispatchedByActor.entries()]) {
      const lease = this.nodeBridge.getTurnLease(entry.turnId);
      if (lease === null) {
        if (now - entry.dispatchedAt >= this.claimGraceMs) {
          this.dispatchedByActor.delete(actorId); this.resolvedCliIdByActor.delete(actorId); this.actorByTurnId.delete(entry.turnId);
          this.releaseTurnBudgetReservation(entry.turnId);
          this.deletePersistedDispatchedTurn(entry.turnId);
          this.stopAndReleaseWorktreeLease(entry.turnId, entry.worktreeLease, 'claim_grace_pruned');
          void this.releaseKernelTurnLease(actorId, entry.turnId, 'interrupted', 'claim_grace_pruned');
        }
      } else if (!isActiveLeaseState(lease.state)) {
        this.settleGuardedTurn(
          actorId,
          entry,
          lease.outcome ?? (lease.state === 'cancelled' ? 'cancelled' : 'ok'),
          lease.cancelReason,
          now,
          false,
          {
            nodeId: lease.nodeId,
            leaseEpoch: lease.leaseEpoch,
            completedAt: lease.completedAt ?? now,
            ...(lease.outputSha256 !== undefined ? { outputSha256: lease.outputSha256 } : {}),
            ...(lease.error !== undefined ? { error: lease.error } : {}),
          },
        );
      } else {
        const lookup = this.queryTurnAttemptStatus(actorId, entry.turnId);
        const awaitingWakeReconcile = this.isAwaitingPostWakeNodeReconcile(
          actorId,
          entry,
          lease,
          lookup.state === 'found' ? lookup : undefined,
          now,
        );
        let awaitingKernelRestartCompletion = false;
        if (lookup.state === 'found') {
          if (lookup.status === 'running') {
            entry.observedKernelActive = true;
          } else if (awaitingWakeReconcile || this.isAwaitingKernelRestartCompletion(actorId, entry, lease, lookup)) {
            awaitingKernelRestartCompletion = true;
          } else if (!this.awaitingTurnReport(entry, lookup, now, lease)) {
            const reason = lookup.failureReason || `kernel_attempt_${lookup.status}`;
            if (this.cancelActorTurn(actorId, reason, { skipBackoff: true, wake: false }).cancelled) {
              cancelledTerminal = true;
            }
            continue;
          }
        }
        if (entry.worktreeLease && !awaitingWakeReconcile) {
          const lostWorktreeReason = this.resolveLostWorktreeLeaseReason(entry.worktreeLease, now);
          if (lostWorktreeReason) {
            if (
              this.cancelActorTurn(actorId, lostWorktreeReason, {
                expectedTurnId: entry.turnId,
                skipBackoff: true,
                wake: false,
              }).cancelled
            ) {
              cancelledTerminal = true;
            }
            continue;
          }
        }
        if (
          lease.state === 'connected' &&
          entry.ackedAt === null &&
          this.ackTimeoutMs > 0 &&
          now - entry.dispatchedAt >= this.ackTimeoutMs
        ) {
          this.cancelActorTurn(actorId, 'turn_ack_timeout');
        } else {
          const effectiveMaxDurationMs = entry.maxDurationMs ?? this.maxTurnDurationMs;
          const timeoutAnchor =
            awaitingKernelRestartCompletion || awaitingWakeReconcile || lease.completing === true
              ? Math.max(entry.dispatchedAt, lease.createdAt, lease.updatedAt)
              : entry.dispatchedAt;
          const noProgressLimitMs = this.resolveNoProgressTimeoutMs(entry);
          const quietAnchor = entry.lastProgressAt ?? entry.ackedAt ?? entry.dispatchedAt;
          if (effectiveMaxDurationMs > 0 && now - timeoutAnchor >= effectiveMaxDurationMs) {
            this.cancelActorTurn(actorId, 'turn_timeout');
          } else if (
            !awaitingKernelRestartCompletion &&
            !awaitingWakeReconcile &&
            lease.completing !== true &&
            noProgressLimitMs > 0 &&
            now - quietAnchor >= noProgressLimitMs
          ) {
            this.log({
              event: 'gateway.node_turn_dispatcher.turn_no_progress_timeout',
              ts: now, actorId, nodeId: entry.nodeId, turnId: entry.turnId,
              quietMs: Math.max(0, now - quietAnchor), thresholdMs: noProgressLimitMs,
            });
            this.cancelActorTurn(actorId, 'remote_turn_no_progress_timeout', {
              expectedTurnId: entry.turnId, skipBackoff: true, wake: false,
            });
          }
        }
      }
    }
    for (const [key, cd] of this.nodeRuntimeNackCooldown.entries()) {
      if (now >= cd.cooldownUntil) this.nodeRuntimeNackCooldown.delete(key);
    }
    const backoffExpireGraceMs = Math.max(this.maxBackoffMs * 4, 300_000);
    for (const [actorId, state] of this.actorBackoff.entries()) {
      if (this.dispatchedByActor.has(actorId) || this.drainingActors.has(actorId)) continue;
      if (now >= state.cooldownUntil + backoffExpireGraceMs) this.actorBackoff.delete(actorId);
    }
    return cancelledTerminal;
  }

  private async fetchSchedulerState(): Promise<SchedulerStateSnapshot> {
    if (this.customGetSchedulerState) {
      const state = await this.customGetSchedulerState();
      return {
        ...state,
        // Keep the inline sibling latch authoritative even when embedding
        // callers provide scheduler metrics directly instead of a Kernel RPC.
        draining: state.draining === true || this.env.LEAF_LOCAL_INLINE_DISPATCH_HOLD === '1',
      };
    }
    if (!this.rpcFn) return { draining: false, quarantinedActorIds: [] };
    const res = await this.rpcFn<{
      draining?: boolean; activeTurnActors?: string[];
      activeTurnDetails?: Array<{ actorId?: string; turnId?: string; isRoot?: boolean }>;
      providerCircuitOpen?: boolean;
      openProviderCircuits?: string[];
      haltedEngines?: string[]; quarantinedActors?: number; quarantinedActorIds?: string[];
    }>({ op: 'scheduler.metrics' });
    const activeTurnDetails = Array.isArray(res?.activeTurnDetails)
      ? res.activeTurnDetails
          .filter((d): d is { actorId: string; turnId: string; isRoot?: boolean } =>
            Boolean(d && typeof d.actorId === 'string' && d.actorId.trim() && typeof d.turnId === 'string' && d.turnId.trim()),
          )
          .map((d) => ({ actorId: d.actorId.trim(), turnId: d.turnId.trim(), isRoot: d.isRoot === true }))
      : undefined;
    return {
      // local-inline deliberately keeps update_drain out of the durable
      // scheduler gate so worker handoffs can settle. Its shared env object is
      // the authoritative sibling latch for the remote `/ws/node` dispatcher.
      // The same latch covers node_paused, which must freeze remote dispatch
      // even though inline execution treats that hold separately.
      draining: res?.draining === true || this.env.LEAF_LOCAL_INLINE_DISPATCH_HOLD === '1',
      ...(Array.isArray(res?.activeTurnActors) ? { activeTurnActors: res.activeTurnActors } : {}),
      ...(activeTurnDetails ? { activeTurnDetails } : {}),
      providerCircuitOpen: res?.providerCircuitOpen === true,
      ...(Array.isArray(res?.openProviderCircuits) ? { openProviderCircuits: res.openProviderCircuits } : {}),
      haltedEngines: Array.isArray(res?.haltedEngines) ? res.haltedEngines : [],
      quarantinedActors: typeof res?.quarantinedActors === 'number' ? res.quarantinedActors : undefined,
      quarantinedActorIds: Array.isArray(res?.quarantinedActorIds) ? res.quarantinedActorIds : [],
    };
  }

  private async fetchRunnableActors(now: number): Promise<readonly RunnableActorCandidate[]> {
    if (this.customListRunnable) return await this.customListRunnable({ now, limit: this.batchLimit, soonWakeupMs: this.soonWakeupMs });
    if (this.store) return queryRunnableActorsFromDb(
      this.store.db, this.stmtCache, now, this.soonWakeupMs, this.batchLimit,
      (actorId, issueId) => this.remoteSessionForCandidate(actorId, issueId),
      this.runnableCursor,
    );
    return [];
  }

  private workerDispatchEnabled(): boolean {
    const policy = this.resolvePolicy();
    return policy.mode === 'active' || (policy.mode === 'canary' && policy.canaryActorKinds.includes('worker'));
  }

  private async holdPlacement(actorId: string, placementInboxSeq: number | null, detail: string): Promise<void> {
    if (!this.rpcFn || this.stopping) return;
    const reason = redactSecrets(detail).slice(0, 500);
    try {
      await this.rpcFn({ op: 'actor.hold', actorId, holdReason: 'recovery_gate', reason, placementInboxSeq });
      this.placementGrace.delete(actorId);
      this.lastError = reason;
      this.log({ event: 'gateway.node_turn_dispatcher.placement_held', actorId, reason, ts: this.now() });
    } catch (error) {
      this.log({ event: 'gateway.node_turn_dispatcher.placement_hold_failed', actorId, reason,
        error: error instanceof Error ? error.message : String(error), ts: this.now() });
    }
  }

  private holdIdleWorkersOnRevokedNode(nodeId: string): void {
    // A revoked pin blocks both queued workers and workers between turns.
    // Match the Kernel's placement guard without waiting for a dispatch tick.
    if (!this.store?.db || !this.rpcFn || !this.workerDispatchEnabled()) return;
    const db = this.store.db;
    const now = this.now();
    const idle = db.prepare("SELECT id FROM actors WHERE kind = 'worker' AND status = 'idle'").all();
    const ready = db.prepare(`SELECT i.seq FROM inbox i WHERE i.target_actor_id = ? AND i.drained_at IS NULL
      AND i.deliver_at <= ? AND ${inboxDeliveryReadySql('i')} AND ${nonCancelledInboxSqlPredicate('i')}
      AND i.read_urgency != 'next' ORDER BY i.seq LIMIT 1`);
    for (const row of idle) {
      const actorId = String(row.id);
      const opts = queryActorTurnTimeoutOptionsFromDb(db, this.stmtCache, actorId, now, this.soonWakeupMs);
      if (opts.preferredNodeId === nodeId) {
        const head = ready.get(actorId, now);
        this.trackLeaseOp(this.holdPlacement(actorId, head ? Number(head.seq) : null, `credential_revoked: ${nodeId}`));
      }
    }
  }

  private placementFailure(
    candidate: RunnableActorCandidate, routing: ReturnType<typeof resolveActorRoutingPlan>,
    eligible: readonly RegisteredNodeState[], nodes: readonly RegisteredNodeState[], now: number,
  ): string | undefined {
    const pin = candidate.strictNodePin || !candidate.preferRemoteCas ? candidate.preferredNodeId : undefined;
    const { actorId, oldestInboxSeq: seq } = candidate;
    if (!this.rpcFn || candidate.kind !== 'worker' || !seq || (!pin && !candidate.requiredCapabilities?.length)) return;
    if (pin && this.revokedNodes.has(pin)) return `credential_revoked: ${pin}`;

    // Probe the *same* model, sandbox and capability checks with free slots
    // and no NACK cooldown. A busy match always stays queued, even if another
    // runtime or node in the same pool produced an explicit rejection.
    let rejection: string | undefined;
    const capacity = new Map<string, number>();
    for (const node of nodes) {
      for (const rt of node.runtimes) capacity.set(`${node.nodeId}\0${rt.agentType}`, rt.maxConcurrency);
    }
    const possible = selectNodePlacement(candidate, routing, eligible, capacity, this.stickyNodeByActor,
      new Map(), now, reason => { rejection = reason; });
    if (possible) {
      this.placementGrace.delete(actorId);
      return;
    }

    const targets = pin ? nodes.filter(n => n.nodeId === pin) : nodes;
    let reconnecting = targets.some(n => !eligible.includes(n) || n.runtimes.some(rt => !isRuntimeHealthy(rt)));
    const db = this.store?.db;
    if (db && (!pin || !targets.length)) {
      // The WSS cache starts empty and can evict disconnected nodes. Count
      // paired nodes even before hello and legacy nodes without credentials.
      const registered = db.prepare(`SELECT node_id, status = 'revoked' AS revoked FROM node_credentials
        WHERE (? IS NULL OR node_id = ?)
        UNION ALL SELECT node_id, 0 FROM nodes WHERE (? IS NULL OR node_id = ?)
        AND node_id NOT IN (SELECT node_id FROM node_credentials)`).all(pin ?? null, pin ?? null, pin ?? null, pin ?? null);
      if (pin && registered.some(row => row.revoked)) return `credential_revoked: ${pin}`;
      reconnecting ||= registered.some(row => !row.revoked && !nodes.some(n => n.nodeId === row.node_id));
    }
    if (reconnecting || !targets.length) {
      // A new delegation may arrive before first hello. Once paired, allow
      // the full lease reconnect interval even if the first check was earlier.
      const previous = this.placementGrace.get(actorId);
      const since = previous?.seq === seq ? previous.since : now;
      const grace = reconnecting
        ? this.nodeBridge.wssServer?.leaseMachine?.graceDisconnectMs ?? DEFAULT_GRACE_DISCONNECT_MS
        : NODE_STARTUP_GRACE_MS;
      setBoundedMapLru(this.placementGrace, actorId, { seq, since }, this.maxTrackedActors);
      if (now < Math.max(since + grace, this.wakeGraceUntil)) return;
      if (pin && !reconnecting) return `pinned_node_unknown: ${pin}`;
    }
    return rejection ?? `no_matching_node: ${candidate.requiredCapabilities?.join(', ')}`;
  }

  private async runDispatchPass(policy: ResolvedNodeDispatchPolicy): Promise<number> {
    if (this.adoptingNodePromises.size > 0) {
      await Promise.allSettled([...this.adoptingNodePromises.values()]);
    }
    if (this.stopping) return 0;

    // Fast path: run cheap local guard pruning, local RO SQLite runnable
    // lookup, and local routing/placement pre-screening BEFORE issuing the `scheduler.metrics`
    // Kernel UDS RPC. Only definitive placement failures need a hold RPC
    // when no candidate is routable to an eligible node.
    const now = this.now();
    this.maybeRefreshActiveRemoteCasBlobs(now);
    const prunedTerminal = this.pruneDispatchedGuards(now);
    if (prunedTerminal && this.inFlightLeaseOps.size > 0) {
      await Promise.allSettled([...this.inFlightLeaseOps]);
      if (this.stopping) return 0;
    }
    if (this.pendingDrains.size) this.resumeDrains();
    const connectedIds = this.nodeBridge.connectedNodeIds();
    if (this.stopping) return 0;
    const runnable = await this.fetchRunnableActors(now);
    if (this.stopping || runnable.length === 0) return 0;

    const connectedSet = new Set(connectedIds);
    const nodes = this.nodeBridge.listNodes().filter(n => !this.revokedNodes.has(n.nodeId));
    const eligibleNodes = nodes.filter(n =>
      n.connected !== false && connectedSet.has(n.nodeId) && n.status !== 'draining' && n.status !== 'offline');

    let remaining = buildRemainingConcurrencyMap(eligibleNodes, this.dispatchedByActor.values(), this.crossingHbAckMarginMs, this.crossingHbUnackedMarginMs);
    const canaryKinds = new Set<string>(policy.canaryActorKinds.map((k) => k.toLowerCase()));
    const policyDoc = this.resolveCurrentPolicyDoc();
    const settings = this.getSettings() ?? null;
    // Workspace and per-CLI limits are shared settings.  Node advertisements
    // describe physical capacity only and must never raise these policy caps.
    const configuredWorkspaceLimit = (() => {
      const raw = settings?.maxConcurrent ?? policyDoc?.runnerMaxConcurrency;
      return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null;
    })();
    const cliLimits = new Map<string, number>();
    const rawCliLimits = settings?.cliMaxConcurrent;
    if (rawCliLimits && typeof rawCliLimits === 'object' && !Array.isArray(rawCliLimits)) {
      for (const [rawId, rawLimit] of Object.entries(rawCliLimits)) {
        const id = normalizeCliCatalogId(rawId);
        if (id && typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit > 0) {
          cliLimits.set(id, rawLimit);
        }
      }
    }
    const cliInFlight = new Map<string, number>();
    const recomputeCliInFlight = (): void => {
      cliInFlight.clear();
      if (cliLimits.size === 0) return;
      for (const [actorId, rec] of this.dispatchedByActor) {
        const id = this.resolvedCliIdByActor.has(actorId)
          ? this.resolvedCliIdByActor.get(actorId) ?? null
          : normalizeCliCatalogId(rec.agentType);
        if (id && cliLimits.has(id)) cliInFlight.set(id, (cliInFlight.get(id) ?? 0) + 1);
      }
    };
    recomputeCliInFlight();
    const seenActors = new Set<string>();
    for (const receipt of this.pendingDrains.values()) if (receipt.actorId) seenActors.add(receipt.actorId);
    const localCandidates: Array<{
      readonly candidate: RunnableActorCandidate;
      readonly actorId: string;
      readonly candidateSeq: number | null;
      readonly routing: ReturnType<typeof resolveActorRoutingPlan>;
    }> = [];
    const reconcilableDispatched: Array<{
      readonly candidate: RunnableActorCandidate;
      readonly actorId: string;
      readonly candidateSeq: number | null;
    }> = [];
    let preSkipped = 0;

    for (const candidate of runnable) {
      if (this.stopping) return 0;
      const actorId = candidate.actorId?.trim();
      if (!actorId || seenActors.has(actorId)) continue;
      seenActors.add(actorId);
      const kind = (candidate.kind ?? '').trim().toLowerCase();
      if (policy.mode === 'canary' ? !canaryKinds.has(kind) : !isValidActorKind(kind)) { preSkipped += 1; continue; }
      if (this.drainingActors.has(actorId)) { preSkipped += 1; continue; }
      const dispatchedRec = this.dispatchedByActor.get(actorId);
      if (dispatchedRec) {
        if (
          dispatchedRec.transportMode !== 'remote-cas' &&
          dispatchedRec.ackedAt !== null &&
          now - dispatchedRec.ackedAt >= this.claimGraceMs &&
          (dispatchedRec.observedKernelActive === true || !this.store?.db)
        ) {
          const candidateSeq = candidate.inboxSeqs?.[0] ?? candidate.oldestInboxSeq ?? null;
          reconcilableDispatched.push({ candidate, actorId, candidateSeq });
        } else {
          preSkipped += 1;
        }
        continue;
      }

      const candidateSeq = candidate.inboxSeqs?.[0] ?? candidate.oldestInboxSeq ?? null;
      const busyUntil = this.busyUntil.get(actorId);
      if (busyUntil !== undefined) {
        if (now < busyUntil) { preSkipped += 1; continue; }
        this.busyUntil.delete(actorId);
      }
      const lastOkSeq = this.lastOkSeqByActor.get(actorId);
      if (lastOkSeq !== undefined) {
        this.lastOkSeqByActor.delete(actorId);
        if (candidateSeq !== null && candidateSeq === lastOkSeq) {
          this.recordActorBackoff(actorId, now, candidateSeq, this.running);
          preSkipped += 1;
          continue;
        }
        this.actorBackoff.delete(actorId);
      }
      const backoff = this.actorBackoff.get(actorId);
      if (backoff) {
        if (candidateSeq !== null && backoff.lastOldestInboxSeq !== null && candidateSeq !== backoff.lastOldestInboxSeq) this.actorBackoff.delete(actorId);
        else if (now < backoff.cooldownUntil) { preSkipped += 1; continue; }
      }

      const effectiveCandidate = this.applyCandidateExecutionDefaults(
        this.hydrateRemoteCandidate(candidate, actorId, now),
        policyDoc,
        settings,
      );

      const routing = resolveActorRoutingPlan(effectiveCandidate, { policy: policyDoc, settings, env: this.env });
      let rejection: string | undefined;
      const placement = selectNodePlacement(effectiveCandidate, routing, eligibleNodes, remaining,
        this.stickyNodeByActor, this.nodeRuntimeNackCooldown, now, (reason) => { rejection = reason; });
      if (!placement) {
        if (rejection) this.lastError = rejection;
        const failure = this.placementFailure(effectiveCandidate, routing, eligibleNodes, nodes, now);
        if (failure && effectiveCandidate.oldestInboxSeq) {
          await this.holdPlacement(actorId, effectiveCandidate.oldestInboxSeq, failure);
        }
        preSkipped += 1;
        continue;
      }
      this.placementGrace.delete(actorId);
      localCandidates.push({ candidate: effectiveCandidate, actorId, candidateSeq: effectiveCandidate.inboxSeqs?.[0] ?? candidateSeq, routing });
    }

    if (localCandidates.length === 0 && reconcilableDispatched.length === 0) {
      this.skippedCount += preSkipped;
      this.budgetExhaustedIdleBackoff = null;
      return 0;
    }

    const schedulerState = await this.fetchSchedulerState();
    const hasPerProviderCircuits = Array.isArray(schedulerState.openProviderCircuits);
    if (this.stopping || schedulerState.draining || (!hasPerProviderCircuits && schedulerState.providerCircuitOpen)) {
      return 0;
    }

    // Count each non-root actor once, including dispatches awaiting a Kernel
    // claim. Keep root in the full liveness snapshot for lease reconciliation.
    const recomputeWorkspaceRemaining = (): number => {
      if (configuredWorkspaceLimit === null) return Number.POSITIVE_INFINITY;
      const rootHint = new Map<string, boolean>();
      const isRootActor = (actorId: string, hint?: boolean): boolean => {
        if (hint === true) return true;
        const cached = rootHint.get(actorId);
        if (cached !== undefined) return cached;
        const root = this.dispatchedByActor.get(actorId)?.isRoot === true || this.isAdoptedRoot(actorId);
        rootHint.set(actorId, root);
        return root;
      };
      const busy = new Set<string>();
      for (const rawId of schedulerState.activeTurnActors ?? []) {
        if (typeof rawId !== 'string' || !rawId.trim()) continue;
        const id = rawId.trim();
        if (isRootActor(id)) busy.delete(id);
        else busy.add(id);
      }
      for (const [actorId, rec] of this.dispatchedByActor) {
        if (isRootActor(actorId, rec.isRoot)) busy.delete(actorId);
        else busy.add(actorId);
      }
      for (const detail of schedulerState.activeTurnDetails ?? []) {
        if (typeof detail.actorId !== 'string' || !detail.actorId.trim()) continue;
        const id = detail.actorId.trim();
        if (isRootActor(id, detail.isRoot)) busy.delete(id);
        else busy.add(id);
      }
      return Math.max(0, configuredWorkspaceLimit - busy.size);
    };
    let workspaceRemaining = recomputeWorkspaceRemaining();

    const activeTurnActors = new Set(schedulerState.activeTurnActors ?? []);
    const activeTurnIdByActor = new Map<string, string>();
    if (Array.isArray(schedulerState.activeTurnDetails)) {
      for (const detail of schedulerState.activeTurnDetails) {
        if (detail.actorId && detail.turnId) activeTurnIdByActor.set(detail.actorId, detail.turnId);
      }
    }

    // Reconcile dispatched turns against Kernel scheduler state:
    // 1. Observe active Kernel liveness for dispatched turns so slow-starting turns that have not
    //    claimed yet are never mistaken for zombies.
    // 2. If Kernel reports a different active turnId for an actor, the older dispatched turn is superseded.
    // 3. Only if a local-fs turn was previously observed active in Kernel, is now runnable (idle) and
    //    absent from Kernel's explicit activeTurnActors list, AND is not a normal completion within
    //    its settledAt grace window, cancel the zombie turn and unblock Attempt 2.
    let cancelledReconciled = false;
    const hasExplicitActiveTurnActors = Array.isArray(schedulerState.activeTurnActors);
    const reconciledCandidates: Array<{
      readonly candidate: RunnableActorCandidate;
      readonly actorId: string;
      readonly candidateSeq: number | null;
    }> = [];
    for (const [actorId, rec] of [...this.dispatchedByActor.entries()]) {
      const kernelTurnId = activeTurnIdByActor.get(actorId);
      if (kernelTurnId) {
        if (kernelTurnId === rec.turnId) {
          rec.observedKernelActive = true;
        } else {
          // Only cancel as superseded when we have positive proof rec.turnId was actually superseded
          // (either rec was previously observed active in Kernel, or DB confirms rec.turnId is terminal).
          // Stale metrics still reporting a prior turnId must never cancel a newly dispatched turn.
          const lookup = rec.observedKernelActive === true
            ? null
            : this.queryTurnAttemptStatus(actorId, rec.turnId);
          const confirmedSuperseded =
            rec.observedKernelActive === true ||
            (lookup !== null && lookup.state === 'found' && lookup.status !== 'running');
          if (
            confirmedSuperseded &&
            this.cancelActorTurn(actorId, 'kernel_turn_superseded', { skipBackoff: true, wake: false }).cancelled
          ) {
            cancelledReconciled = true;
          }
        }
      } else if (hasExplicitActiveTurnActors && activeTurnActors.has(actorId)) {
        rec.observedKernelActive = true;
      }
    }
    for (const item of reconcilableDispatched) {
      const rec = this.dispatchedByActor.get(item.actorId);
      if (!rec) {
        reconciledCandidates.push(item);
        continue;
      }
      if (hasExplicitActiveTurnActors && !activeTurnActors.has(item.actorId) && rec.observedKernelActive === true) {
        const lookup = this.queryTurnAttemptStatus(item.actorId, rec.turnId);
        if (lookup.state === 'error') {
          // Transient SQLite read error: fail-safe keep guard and retry on subsequent ticks.
          preSkipped += 1;
          continue;
        }
        if (lookup.state === 'found') {
          if (lookup.status === 'running') {
            preSkipped += 1;
            continue;
          }
          if (
            this.awaitingTurnReport(rec, lookup, now) ||
            this.isAwaitingKernelRestartCompletion(item.actorId, rec, undefined, lookup)
          ) {
            preSkipped += 1;
            continue;
          }
        }
        if (this.cancelActorTurn(item.actorId, 'kernel_turn_inactive', { skipBackoff: true, wake: false }).cancelled) {
          cancelledReconciled = true;
          reconciledCandidates.push(item);
        } else {
          preSkipped += 1;
        }
      } else {
        preSkipped += 1;
      }
    }
    if (cancelledReconciled) {
      if (this.inFlightLeaseOps.size > 0) {
        await Promise.allSettled([...this.inFlightLeaseOps]);
        if (this.stopping) return 0;
      }
      remaining = buildRemainingConcurrencyMap(eligibleNodes, this.dispatchedByActor.values(), this.crossingHbAckMarginMs, this.crossingHbUnackedMarginMs);
      workspaceRemaining = recomputeWorkspaceRemaining();
      recomputeCliInFlight();
      for (const { candidate, actorId, candidateSeq } of reconciledCandidates) {
        if (this.dispatchedByActor.has(actorId) || this.drainingActors.has(actorId)) continue;
        const effectiveCandidate = this.applyCandidateExecutionDefaults(candidate, policyDoc, settings);
        const routing = resolveActorRoutingPlan(effectiveCandidate, { policy: policyDoc, settings, env: this.env });
        let rejection: string | undefined;
        const placement = selectNodePlacement(effectiveCandidate, routing, eligibleNodes, remaining,
          this.stickyNodeByActor, this.nodeRuntimeNackCooldown, now, (reason) => { rejection = reason; });
        if (!placement) {
          if (rejection) this.lastError = rejection;
          preSkipped += 1;
          continue;
        }
        localCandidates.push({ candidate: effectiveCandidate, actorId, candidateSeq, routing });
      }
    }

    this.skippedCount += preSkipped;
    if (localCandidates.length === 0) {
      this.budgetExhaustedIdleBackoff = null;
      return 0;
    }
    let passBilledBudgetChecked = false;
    let passBilledBudgetDetail: WorkspaceBudgetBlockDetail | null = null;
    let budgetBlockedCount = 0;
    const blocked = (
      billing: ReturnType<typeof turnBillingMode>,
      actorId: string,
      issueId?: string,
    ) => {
      if (!this.store?.db) return false;
      if (billing === 'local_free' || billing === 'subscription_estimated') {
        this.clearBudgetBlockedNotice(actorId);
        return false;
      }
      if (!passBilledBudgetChecked) {
        passBilledBudgetDetail = this.resolveBilledWorkspaceBudgetBlock(settings ?? {}, now);
        passBilledBudgetChecked = true;
      }
      if (!passBilledBudgetDetail) {
        this.clearBudgetBlockedNotice(actorId);
        return false;
      }
      this.notifyBudgetBlocked(passBilledBudgetDetail, actorId, issueId, now);
      budgetBlockedCount += 1;
      return true;
    };
    const cliBillingEnv = stripAmbientProviderApiKeys(this.env);
    const quarantinedSet = new Set<string>(schedulerState.quarantinedActorIds ?? []);
    const claimedActors = new Set<string>();
    let skippedDueToPlacement = false;

    interface PlannedCandidateDispatch {
      readonly candidate: RunnableActorCandidate;
      readonly actorId: string;
      readonly candidateSeq: number | null;
      readonly routing: ReturnType<typeof resolveActorRoutingPlan>;
      readonly placement: NonNullable<ReturnType<typeof selectNodePlacement>>;
      readonly effectiveIssueId: string | undefined;
      readonly remoteSession: RemoteWorkerSessionState | null;
      readonly billing: ReturnType<typeof turnBillingMode>;
      readonly cli: string | null;
      readonly reusableSessionId: string | undefined;
      readonly priorTurns: readonly RemoteTurnHistoryEntry[] | undefined;
      readonly initialInputCandidate: RunnableActorCandidate;
      readonly agentType: string;
      readonly resolvedCliId: string | null;
      readonly remKey: string;
      readonly managedWorktree: ReturnType<typeof resolveActorManagedWorktree>;
      readonly wtKey: string | null;
    }

    const plannedDispatches: PlannedCandidateDispatch[] = [];
    for (const { candidate, actorId, candidateSeq, routing } of localCandidates) {
      if (this.stopping) break;
      if (
        activeTurnActors.has(actorId) ||
        quarantinedSet.has(actorId) ||
        this.dispatchedByActor.has(actorId) ||
        this.drainingActors.has(actorId) ||
        claimedActors.has(actorId)
      ) {
        this.skippedCount += 1;
        continue;
      }
      if (isActorEngineHalted(routing.engineCandidates, schedulerState.haltedEngines)) { this.skippedCount += 1; continue; }
      if (isActorProviderCircuitOpen(routing.providerKey, schedulerState.openProviderCircuits)) { this.skippedCount += 1; continue; }
      const placement = selectNodePlacement(candidate, routing, eligibleNodes, remaining, this.stickyNodeByActor, this.nodeRuntimeNackCooldown, now);
      if (!placement) { this.skippedCount += 1; skippedDueToPlacement = true; continue; }

      let initialInputCandidate = candidate;
      const effectiveIssueId = candidate.issueId?.trim() || undefined;
      const expectedRuntimeId = placement.node.transportMode === 'remote-cas'
        ? resolveExpectedRemoteRuntimeId(placement.choice.runtime.agentType, routing, initialInputCandidate)
        : undefined;
      // Remote CAS can pin a driver independently of the local actor runtime.
      const cli = placement.node.transportMode === 'remote-cas'
        ? (expectedRuntimeId && ['api', 'ollama', 'lmstudio'].includes(expectedRuntimeId)
          ? null : expectedRuntimeId ?? routing.executionPlan.rawCli ?? 'default')
        : routing.executionPlan.rawCli;
      const denied = cliDispatchBlockReason(settings, cli);
      if (denied) { this.lastError = denied; this.skippedCount += 1; continue; }
      const billing = turnBillingMode(expectedRuntimeId ?? placement.choice.runtime.agentType, cliBillingEnv);
      if (blocked(billing, actorId, effectiveIssueId)) { this.skippedCount += 1; continue; }
      const remoteSession = placement.node.transportMode === 'remote-cas'
        ? this.resolveRemoteSession(actorId, effectiveIssueId)
        : null;
      const runtimeCompatible =
        !remoteSession?.runtimeId ||
        !expectedRuntimeId ||
        remoteRuntimeId(remoteSession.runtimeId) === remoteRuntimeId(expectedRuntimeId);
      const reusableSessionId =
        remoteSession &&
        remoteSession.nodeId === placement.node.nodeId &&
        runtimeCompatible &&
        remoteSession.driverSessionId
          ? remoteSession.driverSessionId
          : undefined;
      const priorTurns = remoteSession?.turns.length ? remoteSession.turns : undefined;
      if (placement.node.transportMode === 'remote-cas' && reusableSessionId && !initialInputCandidate.sessionId) {
        initialInputCandidate = { ...initialInputCandidate, sessionId: reusableSessionId };
      }

      const agentType = placement.choice.runtime.agentType;
      const isRoot = candidate.kind.trim().toLowerCase() === 'root';
      if (!isRoot && workspaceRemaining <= 0) {
        this.skippedCount += 1;
        continue;
      }
      // Generic remote-cas nodes advertise agentType="default". The resolved
      // CLI/expected runtime is the authoritative identity for cliMaxConcurrent.
      const cliId = normalizeCliCatalogId(cli ?? expectedRuntimeId ?? agentType);
      const cliLimit = cliId ? cliLimits.get(cliId) : undefined;
      if (cliLimit !== undefined && (cliInFlight.get(cliId!) ?? 0) >= cliLimit) {
        this.skippedCount += 1;
        continue;
      }
      const remKey = `${placement.node.nodeId}\0${agentType}`;
      remaining.set(remKey, Math.max(0, (remaining.get(remKey) ?? 1) - 1));
      if (!isRoot) workspaceRemaining -= 1;
      if (cliId && cliLimit !== undefined) cliInFlight.set(cliId, (cliInFlight.get(cliId) ?? 0) + 1);
      claimedActors.add(actorId);

      const managedWorktree = resolveActorManagedWorktree(
        { workspace: candidate.workspace, worktreePath: candidate.worktreePath, workDir: candidate.workDir, branch: candidate.branch },
        this.env,
      );
      const wtKey = managedWorktree ? canonicalWorktreeKey(managedWorktree.worktreePath) : null;

      plannedDispatches.push({
        candidate,
        actorId,
        candidateSeq,
        routing,
        placement,
        effectiveIssueId,
        remoteSession,
        cli,
        billing,
        reusableSessionId,
        priorTurns,
        initialInputCandidate,
        agentType,
        resolvedCliId: cliId,
        remKey,
        managedWorktree,
        wtKey,
      });
    }

    if (plannedDispatches.length === 0) {
      this.updateBudgetExhaustedIdleBackoff({
        allBudgetBlocked: budgetBlockedCount > 0 && budgetBlockedCount === localCandidates.length && reconcilableDispatched.length === 0,
        detail: passBilledBudgetDetail,
        settings: settings ?? {},
        connectedIds,
        policyMode: policy.mode,
        policyDoc,
        now,
      });
      return 0;
    }
    this.budgetExhaustedIdleBackoff = null;

    const releaseReservedSlot = (remKey: string): void => {
      remaining.set(remKey, (remaining.get(remKey) ?? 0) + 1);
      if (skippedDueToPlacement || preSkipped > 0) {
        this.reschedulePending = true;
      }
    };

    const executePlannedDispatch = async (plan: PlannedCandidateDispatch): Promise<number> => {
      const {
        candidate,
        actorId,
        candidateSeq,
        routing,
        placement,
        effectiveIssueId,
        remoteSession,
        cli,
        billing,
        reusableSessionId,
        priorTurns,
        agentType,
        resolvedCliId,
        remKey,
        managedWorktree,
        wtKey,
      } = plan;
      if (this.stopping) {
        releaseReservedSlot(remKey);
        return 0;
      }

      const turnMaxDurationMs = resolveNodeTurnMaxDurationMs({
        baseMaxDurationMs: this.maxTurnDurationMs,
        goalsMaxDurationMs: this.goalsMaxTurnDurationMs,
        goals: candidate.goals,
        effort: candidate.effort,
        timeoutMs: candidate.timeoutMs,
      });
      const remoteTurnTimeoutMs =
        placement.node.transportMode === 'remote-cas'
          ? resolveRemoteNodeTurnTimeoutMs({
              defaultTimeoutMs: this.remoteTurnTimeoutMs,
              maxTimeoutMs: MAX_REMOTE_NODE_TURN_TIMEOUT_MS,
              turnMaxDurationMs,
              goals: candidate.goals,
              effort: candidate.effort,
              timeoutMs: candidate.timeoutMs,
            })
          : undefined;
      let inputCandidate = plan.initialInputCandidate;
      let workspaceBinding: WorkspaceBinding | undefined;
      let deliverablesBinding: DeliverablesBinding | undefined;
      let packagedManifestBase: {
        readonly gitSync?: NonNullable<Awaited<ReturnType<typeof packageGitWorkspace>>>['gitSync'];
        readonly files?: NonNullable<Awaited<ReturnType<typeof packageWorkspaceAsync>>>['files'];
        readonly workspaceWarning?: string;
        readonly omittedUntracked?: NonNullable<Awaited<ReturnType<typeof packageGitWorkspace>>>['omittedUntracked'];
        readonly skippedSymlinks?: NonNullable<Awaited<ReturnType<typeof packageGitWorkspace>>>['skippedSymlinks'];
        readonly resolvedDeliverables: ReturnType<typeof resolveRemoteDeliverablesDir>;
        readonly reportsFiles?: NonNullable<Awaited<ReturnType<typeof packageWorkspaceAsync>>>['files'];
        readonly reportsTruncated?: boolean;
        readonly sessionPayload: Record<string, unknown>;
        readonly metadata: Record<string, unknown>;
      } | undefined;
      let packagedGitCommonDir: string | undefined;
      if (placement.node.transportMode === 'remote-cas' && !candidate.inputManifestSha256) {
        const latestBeforePrepare = this.queryLatestTurnAttemptId(actorId);
        const preAcquireBaselineEpoch =
          latestBeforePrepare.state === 'found' ? latestBeforePrepare.leaseEpoch : 0;
        try {
          if (!candidate.remotePrompt?.trim() && !candidate.blobRefs?.length) throw new Error('remote_cas_missing_prompt');
          const worktree = this.workspaceStore && candidate.workspace?.kind === 'worktree' && candidate.sandboxMode !== 'read_only'
            ? { branch: candidate.workspace.branch, head: await cleanWorktreeHead(candidate.workspace.root, candidate.workspace.branch) }
            : undefined;
          const nodeSupportsGitSync = Boolean(placement.node.features?.includes(GIT_SYNC_FEATURE));
          if (candidate.workspace?.kind !== 'none' && candidate.workDir && this.workspaceStore) {
            const unsafeRoot = matchUnsafeRemoteWorkspaceRoot(candidate.workDir, { env: this.env });
            if (unsafeRoot) {
              throw new Error(`remote_cas_unsafe_root: ${formatUnsafeRemoteWorkspaceRootMessage(candidate.workDir, unsafeRoot)}`);
            }
          }
          let gitSnapshot: Awaited<ReturnType<typeof packageGitWorkspace>> = null;
          if (nodeSupportsGitSync && candidate.workspace?.kind !== 'none' && candidate.workDir && this.workspaceStore) {
            let realWorkDir: string | undefined;
            try { realWorkDir = await fsp.realpath(candidate.workDir); } catch { /* ignore */ }
            const gitCommonDir = realWorkDir ? await resolveGitCommonDir(realWorkDir) : undefined;
            const lastSyncedCommit =
              remoteSession &&
              remoteSession.nodeId === placement.node.nodeId &&
              remoteSession.lastSyncedCommit &&
              realWorkDir &&
              remoteSession.lastSyncedRepoRoot === realWorkDir
                ? remoteSession.lastSyncedCommit
                : undefined;
            const syncedCommits = this.getNodeRepoSyncedCommits(placement.node.nodeId, gitCommonDir);
            gitSnapshot = await packageGitWorkspace(this.workspaceStore, candidate.workDir, {
              lastSyncedCommit,
              ...(syncedCommits.length > 0 ? { syncedCommits } : {}),
            });
            if (gitSnapshot) {
              packagedGitCommonDir = gitSnapshot.gitCommonDir;
              setBoundedLru(this.gitCommonDirByRoot, gitSnapshot.binding.root, gitSnapshot.gitCommonDir, MAX_NODE_REPO_SYNCED_ENTRIES);
            }
            if (this.stopping) {
              releaseReservedSlot(remKey);
              return 0;
            }
          }
          const snapshot = !gitSnapshot && candidate.workspace?.kind !== 'none' && candidate.workDir && this.workspaceStore
            ? await packageWorkspaceAsync(this.workspaceStore, candidate.workDir)
            : undefined;
          if (snapshot && snapshot.skippedUnreadable.count > 0) {
            this.log({
              event: 'gateway.node_turn_dispatcher.remote_workspace_unreadable_entries',
              level: 'warn',
              ts: this.now(),
              actorId,
              nodeId: placement.node.nodeId,
              skippedUnreadableCount: snapshot.skippedUnreadable.count,
              skippedUnreadableSamples: snapshot.skippedUnreadable.entries.map((e) => `${e.path} (${e.code})`),
              message: 'Skipped unreadable entries while snapshotting remote workspace.',
            });
          }
          if (this.stopping) {
            releaseReservedSlot(remKey);
            return 0;
          }
          const resolvedDeliverables = this.store?.db
            ? resolveRemoteDeliverablesDir(this.store.db, actorId, this.env)
            : null;
          if (candidate.remotePrompt?.trim() || gitSnapshot || snapshot || resolvedDeliverables) {
            if (!this.putInputManifest) throw new Error('remote_cas_store_unavailable');
            const reports = resolvedDeliverables && this.workspaceStore
              ? await packageWorkspaceAsync(this.workspaceStore, resolvedDeliverables.hostDir, undefined, 'deliverables')
              : undefined;
            const workspaceWarning = gitSnapshot?.workspaceWarning ?? snapshot?.workspaceWarning;
            const omittedUntracked = gitSnapshot?.omittedUntracked;
            const skippedSymlinks = gitSnapshot?.skippedSymlinks ?? snapshot?.skippedSymlinks;
            const metadata = {
              ...(snapshot?.workspaceTruncation.truncated ? { workspaceTruncation: snapshot.workspaceTruncation } : {}),
              ...(workspaceWarning ? { workspaceWarning } : {}),
              ...(omittedUntracked?.length ? { omittedUntracked } : {}),
              ...(skippedSymlinks?.length ? { skippedSymlinks } : {}),
            };
            const sessionPayload = {
              resumeSession: Boolean(reusableSessionId),
              ...(reusableSessionId ? { sessionId: reusableSessionId } : {}),
              ...(reusableSessionId && remoteSession?.runtimeId ? { sessionRuntimeId: remoteSession.runtimeId } : {}),
              ...(priorTurns ? { priorTurns } : {}),
            };
            packagedManifestBase = {
              ...(gitSnapshot ? { gitSync: gitSnapshot.gitSync } : {}),
              ...(snapshot ? { files: snapshot.files } : {}),
              resolvedDeliverables,
              ...(reports ? { reportsFiles: reports.files, reportsTruncated: reports.workspaceTruncation.truncated } : {}),
              sessionPayload,
              metadata,
            };
            const bytes = Buffer.from(JSON.stringify({
              prompt: candidate.remotePrompt,
              ...(remoteTurnTimeoutMs !== undefined ? { timeoutMs: remoteTurnTimeoutMs } : {}),
              ...(candidate.effort !== undefined ? { effort: candidate.effort } : {}),
              ...(candidate.goals !== undefined ? { goals: candidate.goals } : {}),
              ...(candidate.subagents !== undefined ? { subagents: candidate.subagents } : {}),
              ...(await remoteContextAsync(candidate, this.store?.db, this.workspaceStore, resolvedDeliverables?.issueId)),
              ...(gitSnapshot ? { gitSync: gitSnapshot.gitSync } : snapshot ? { files: snapshot.files } : {}),
              ...(resolvedDeliverables ? { deliverables: {
                issueId: resolvedDeliverables.issueId,
                files: reports?.files ?? [],
                ...(reports?.workspaceTruncation.truncated ? { truncated: true } : {}),
              } } : {}),
              ...sessionPayload,
              ...metadata,
            }));
            if (bytes.length > 2 * 1024 * 1024) throw new Error('remote_cas_manifest_too_large');
            const manifest = await this.putInputManifest(bytes);
            inputCandidate = { ...inputCandidate, inputManifestSha256: manifest };
            if (resolvedDeliverables) {
              deliverablesBinding = {
                issueId: resolvedDeliverables.issueId,
                hostDir: resolvedDeliverables.hostDir,
                manifest,
              };
            }
            const scope = candidate.workspace?.kind === 'none' || candidate.sandboxMode === 'read_only'
              ? [] : candidate.workspace?.writeScope;
            if (gitSnapshot) {
              workspaceBinding = {
                ...gitSnapshot.binding,
                manifest,
                writeScope: scope,
                gitSync: {
                  baseCommit: gitSnapshot.gitSync.baseCommit,
                  ...(gitSnapshot.gitSync.head ? { head: gitSnapshot.gitSync.head } : {}),
                  ...(gitSnapshot.gitSync.branch ? { branch: gitSnapshot.gitSync.branch } : {}),
                  ...(gitSnapshot.gitSync.shallow ? { shallow: true } : {}),
                  ...(gitSnapshot.gitSync.incremental ? { incremental: true } : {}),
                  ...(gitSnapshot.gitSync.parentCommit ? { parentCommit: gitSnapshot.gitSync.parentCommit } : {}),
                  ...(gitSnapshot.gitSync.workspaceSubdir ? { workspaceSubdir: gitSnapshot.gitSync.workspaceSubdir } : {}),
                },
              };
            } else if (snapshot) {
              workspaceBinding = { ...snapshot.binding, manifest, writeScope: scope, ...metadata };
            }
            if (worktree && candidate.workspace?.kind === 'worktree') {
              if (!workspaceBinding || workspaceBinding.root !== (await fsp.realpath(candidate.workspace.root)) ||
                  (gitSnapshot && gitSnapshot.gitSync.baseCommit !== worktree.head)) throw new Error('remote_cas_workspace_rebound');
              workspaceBinding.worktree = worktree;
            }
          }
        } catch (err) {
          const errNow = this.now();
          releaseReservedSlot(remKey);
          this.failedDispatchCount += 1;
          this.lastError = err instanceof Error ? err.message : String(err);
          if (this.stopping || (candidateSeq !== null && this.store?.db && !this.isInboxSeqStillUndrained(candidateSeq))) {
            this.log({ event: 'gateway.node_turn_dispatcher.remote_input_error', ts: errNow, actorId, error: this.lastError });
            return 0;
          }
          if (candidateSeq !== null && this.terminalRemoteError(actorId, candidateSeq, this.lastError)) {
            const { record } = this.recordTurnResult({
              turnId: this.generateTurnId(actorId), actorId, nodeId: placement.node.nodeId,
              transportMode: 'remote-cas', issueId: effectiveIssueId, inboxSeqs: [candidateSeq],
              outcome: 'error', error: this.lastError, completedAt: errNow,
            });
            this.preAcquireFailureBaselineEpoch.set(record.turnId, preAcquireBaselineEpoch);
            this.queueRemoteFailure(record);
          } else {
            this.recordActorBackoff(actorId, errNow, candidateSeq, this.running);
          }
          this.log({ event: 'gateway.node_turn_dispatcher.remote_input_error', ts: errNow, actorId, error: this.lastError });
          return 0;
        }
      }

      if (this.stopping || this.dispatchedByActor.has(actorId) || this.drainingActors.has(actorId)) {
        releaseReservedSlot(remKey);
        return 0;
      }

      // Workspace/git packaging can take seconds. Re-read the node registry after that
      // await and re-run capability routing against the live manifest before acquiring a
      // turn slot. A node that revoked a required capability must remain queued so the
      // next pass can use another eligible peer (or wait when the node is pinned).
      if (placement.node.transportMode === 'remote-cas' && candidate.requiredCapabilities?.length) {
        const liveNode = this.nodeBridge.getNode?.(placement.node.nodeId) ??
          this.nodeBridge.listNodes().find((n) => n.nodeId === placement.node.nodeId);
        const liveEligible = liveNode && liveNode.connected !== false &&
          liveNode.status !== 'draining' && liveNode.status !== 'offline' ? liveNode : undefined;
        const liveRemaining = new Map<string, number>([[remKey, 1]]);
        const livePlacement = liveEligible
          ? selectNodePlacement(candidate, routing, [liveEligible], liveRemaining,
            this.stickyNodeByActor, this.nodeRuntimeNackCooldown, this.now())
          : null;
        if (!livePlacement) {
          const deniedNow = this.now();
          releaseReservedSlot(remKey);
          this.lastError = `remote_cas_capability_denied: ${placement.node.nodeId}`;
          this.recordActorBackoff(actorId, deniedNow, candidateSeq, this.running);
          this.reschedulePending = true;
          this.log({
            event: 'gateway.node_turn_dispatcher.remote_capability_revoked',
            ts: deniedNow, actorId, nodeId: placement.node.nodeId,
            plannedManifestRev: placement.node.manifestRev, liveManifestRev: liveNode?.manifestRev,
            requiredCapabilities: candidate.requiredCapabilities,
          });
          return 0;
        }
      }

      const turnId = this.generateTurnId(actorId);
      if (packagedGitCommonDir) {
        setBoundedLru(this.gitCommonDirByTurnId, turnId, packagedGitCommonDir, this.maxTrackedActors);
      }
      let acquiredLease: DispatchedWorktreeLease | undefined;
      if (managedWorktree && wtKey && this.rpcFn) {
        const pendingReleases = this.pendingWorktreeReleases.get(wtKey);
        if (pendingReleases && pendingReleases.size > 0) {
          await Promise.allSettled([...pendingReleases]);
          if (this.stopping) {
            releaseReservedSlot(remKey);
            return 0;
          }
        }
        let acqRes: WorktreeLeaseAcquireResponse;
        try {
          acqRes = await this.rpcFn<WorktreeLeaseAcquireResponse>({
            op: 'worktree_lease.acquire',
            leaseId: `wl-${crypto.randomUUID()}`,
            nodeId: placement.node.nodeId,
            actorId,
            turnId,
            worktreePath: managedWorktree.worktreePath,
            ...(managedWorktree.branch ? { branch: managedWorktree.branch } : {}),
            ttlMs: this.worktreeLeaseTtlMs,
            ...(placement.node.transportMode === 'remote-cas' ? { remote: true } : {}),
          });
        } catch (err) {
          const errNow = this.now();
          releaseReservedSlot(remKey);
          this.failedDispatchCount += 1;
          this.lastError = err instanceof Error ? err.message : String(err);
          this.recordActorBackoff(actorId, errNow, candidateSeq, this.running);
          this.log({
            event: 'gateway.node_turn_dispatcher.worktree_lease_error',
            ts: errNow, actorId, nodeId: placement.node.nodeId, turnId,
            worktreePath: managedWorktree.worktreePath, error: this.lastError,
          });
          return 0;
        }
        if (!acqRes || acqRes.ok !== true || !acqRes.lease) {
          const deniedNow = this.now();
          releaseReservedSlot(remKey);
          if (acqRes && acqRes.ok === false && acqRes.reason === 'worktree_locked') {
            let waiters = this.blockedActorsByWorktree.get(wtKey);
            if (!waiters) { waiters = new Set(); this.blockedActorsByWorktree.set(wtKey, waiters); }
            waiters.add(actorId);
            this.skippedCount += 1;
            this.recordActorBackoff(actorId, deniedNow, candidateSeq, this.running);
            this.log({
              event: 'gateway.node_turn_dispatcher.worktree_lease_locked',
              ts: deniedNow, actorId, nodeId: placement.node.nodeId, turnId,
              worktreePath: managedWorktree.worktreePath,
              holderLeaseId: acqRes.holderLeaseId, holderNodeId: acqRes.holderNodeId,
            });
          } else {
            this.failedDispatchCount += 1;
            this.log({
              event: 'gateway.node_turn_dispatcher.worktree_lease_denied',
              ts: deniedNow, actorId, nodeId: placement.node.nodeId, turnId,
              worktreePath: managedWorktree.worktreePath,
              reason: acqRes && 'reason' in acqRes ? acqRes.reason : 'unknown',
            });
          }
          return 0;
        }
        acquiredLease = {
          leaseId: acqRes.lease.leaseId,
          leaseEpoch: acqRes.lease.leaseEpoch,
          worktreePath: acqRes.lease.worktreePath,
          ttlMs: this.worktreeLeaseTtlMs,
        };
        if (this.stopping) {
          releaseReservedSlot(remKey);
          this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'dispatcher_stopping');
          return 0;
        }
      }

      if (remoteTurnTimeoutMs !== undefined) {
        inputCandidate = { ...inputCandidate, timeoutMs: remoteTurnTimeoutMs };
      }
      let assignInput = buildActorTurnAssignInput(
        inputCandidate, agentType, turnId, routing.effectiveModel, acquiredLease?.leaseId, acquiredLease?.leaseEpoch,
      );
      const truncation = workspaceBinding?.workspaceTruncation;
      if (truncation) {
        assignInput.workspaceTruncation = { ...truncation };
        this.log({
          event: 'gateway.node_turn_dispatcher.remote_workspace_truncated', level: 'warn', ts: this.now(),
          actorId, turnId, nodeId: placement.node.nodeId, files: truncation.includedFiles, bytes: truncation.includedBytes,
          workspaceTruncation: { ...truncation }, message: 'Remote workspace is incomplete. Some files may be missing.',
        });
      }
      const dispatchedInboxSeqs = placement.node.transportMode === 'remote-cas'
        ? resolveDispatchedInboxSeqs(candidate, candidateSeq) : undefined;
      let effectiveDispatchedInboxSeqs = dispatchedInboxSeqs;
      let effectiveCandidateSeq = candidateSeq;
      let effectiveRemotePrompt = candidate.remotePrompt;
      let effectiveSandboxMode = candidate.sandboxMode ?? undefined;
      // Snapshot preparation and lease acquisition can yield while Stop commits.
      if (this.store?.db && dispatchedInboxSeqs?.some(seq => !this.isInboxSeqStillUndrained(seq))) {
        releaseReservedSlot(remKey);
        this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'input_drained');
        return 0;
      }
      let acquiredKernelTurnLeaseEpoch: number | undefined;
      if (placement.node.transportMode === 'remote-cas' && this.rpcFn) {
        try {
          const acqTurnRes = await this.rpcFn<{
            ok?: boolean;
            reason?: string;
            leaseEpoch?: number;
            claimedInboxSeqs?: unknown;
          }>({
            op: 'turn.acquire',
            remoteNodeId: placement.node.nodeId,
            actorId,
            turnId,
            ...(dispatchedInboxSeqs && dispatchedInboxSeqs.length > 0 ? { inboxSeqs: dispatchedInboxSeqs } : {}),
            ...(turnMaxDurationMs > 0 ? { leaseTtlMs: Math.max(turnMaxDurationMs + 60_000, 300_000) } : {}),
          }, { timeoutMs: 15_000 });
          if (acqTurnRes && acqTurnRes.ok === false) {
            const deniedNow = this.now();
            releaseReservedSlot(remKey);
            this.stopAndReleaseWorktreeLease(turnId, acquiredLease, `turn_acquire_${acqTurnRes.reason ?? 'denied'}`);
            this.skippedCount += 1;
            this.recordActorBackoff(actorId, deniedNow, candidateSeq, this.running);
            this.log({
              event: 'gateway.node_turn_dispatcher.turn_acquire_denied',
              ts: deniedNow, actorId, nodeId: placement.node.nodeId, turnId,
              reason: acqTurnRes.reason ?? 'unknown',
            });
            return 0;
          }
          if (
            acqTurnRes &&
            acqTurnRes.ok === true &&
            typeof acqTurnRes.leaseEpoch === 'number' &&
            Number.isInteger(acqTurnRes.leaseEpoch) &&
            acqTurnRes.leaseEpoch > 0
          ) {
            acquiredKernelTurnLeaseEpoch = acqTurnRes.leaseEpoch;
            this.kernelTurnLeases.set(turnId, { actorId, leaseEpoch: acquiredKernelTurnLeaseEpoch });
            if (this.stopping) {
              releaseReservedSlot(remKey);
              this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'dispatcher_stopping');
              void this.releaseKernelTurnLease(actorId, turnId, 'released', 'dispatcher_stopping');
              return 0;
            }
          }
          if (acqTurnRes && acqTurnRes.ok === true && Array.isArray(acqTurnRes.claimedInboxSeqs)) {
            const claimedInboxSeqs = [...new Set(
              acqTurnRes.claimedInboxSeqs
                .map((seq) => Number(seq))
                .filter((seq) => Number.isSafeInteger(seq) && seq > 0),
            )].sort((a, b) => a - b);
            if (claimedInboxSeqs.length === 0) {
              const emptyNow = this.now();
              releaseReservedSlot(remKey);
              this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'no_claimed_inbox');
              void this.releaseKernelTurnLease(actorId, turnId, 'released', 'no_claimed_inbox');
              this.skippedCount += 1;
              if (candidateSeq !== null && this.store?.db && this.isInboxSeqStillUndrained(candidateSeq)) {
                this.recordActorBackoff(actorId, emptyNow, candidateSeq, this.running);
              }
              this.log({
                event: 'gateway.node_turn_dispatcher.turn_acquire_empty_claim',
                ts: emptyNow, actorId, nodeId: placement.node.nodeId, turnId,
                requestedInboxSeqs: dispatchedInboxSeqs ?? [],
              });
              return 0;
            }
            const requestedMatchesClaimed =
              dispatchedInboxSeqs !== undefined &&
              dispatchedInboxSeqs.length === claimedInboxSeqs.length &&
              dispatchedInboxSeqs.every((seq, idx) => seq === claimedInboxSeqs[idx]);
            if (!requestedMatchesClaimed) {
              if (dispatchedInboxSeqs === undefined && !this.store?.db) {
                effectiveDispatchedInboxSeqs = claimedInboxSeqs;
                effectiveCandidateSeq = claimedInboxSeqs[0] ?? candidateSeq;
              } else {
                const abortClaimMismatch = (reason: string): number => {
                  const mismatchNow = this.now();
                  releaseReservedSlot(remKey);
                  this.stopAndReleaseWorktreeLease(turnId, acquiredLease, reason);
                  void this.releaseKernelTurnLease(actorId, turnId, 'released', reason);
                  this.skippedCount += 1;
                  this.reschedulePending = true;
                  this.log({
                    event: 'gateway.node_turn_dispatcher.turn_acquire_claim_mismatch',
                    ts: mismatchNow, actorId, nodeId: placement.node.nodeId, turnId,
                    reason,
                    requestedInboxSeqs: dispatchedInboxSeqs ?? [],
                    claimedInboxSeqs,
                  });
                  return 0;
                };
                const rebuilt =
                  this.store?.db && packagedManifestBase && !candidate.inputManifestSha256 && this.putInputManifest
                    ? queryClaimedRemoteBatchFromDb(this.store.db, this.stmtCache, actorId, claimedInboxSeqs, {
                        allowPlainHead: true,
                        issueId: effectiveIssueId,
                        nodeId: placement.node.nodeId,
                      })
                    : null;
                const candidateCapSet = new Set(candidate.requiredCapabilities ?? []);
                const rebuiltSeqsMatch =
                  rebuilt !== null &&
                  rebuilt.inboxSeqs.length === claimedInboxSeqs.length &&
                  rebuilt.inboxSeqs.every((seq, idx) => seq === claimedInboxSeqs[idx]);
                const rebuiltCompatible =
                  rebuilt !== null &&
                  rebuiltSeqsMatch &&
                  Boolean(rebuilt.prompt?.trim()) &&
                  !rebuilt.inputManifestSha256 &&
                  rebuilt.blobRefs.length === 0 &&
                  (candidate.blobRefs?.length ?? 0) === 0 &&
                  (rebuilt.issueId === undefined || rebuilt.issueId === effectiveIssueId) &&
                  (rebuilt.preferredNodeId === undefined || rebuilt.preferredNodeId === placement.node.nodeId) &&
                  rebuilt.requiredCapabilities.every((cap) => candidateCapSet.has(cap));
                if (!rebuiltCompatible || !rebuilt || !packagedManifestBase || !this.putInputManifest) {
                  return abortClaimMismatch('claimed_inbox_mismatch');
                }
                const { systemPrompt: _sp, images: _im, files: _fl, attachments: _at, ...baseCandidate } = inputCandidate;
                const nextSandboxMode = tightenSandboxMode(effectiveSandboxMode, rebuilt.sandboxMode);
                const nextEffort = rebuilt.effort ?? baseCandidate.effort;
                const nextGoals = rebuilt.goals ?? baseCandidate.goals;
                const nextSubagents = rebuilt.subagents ?? baseCandidate.subagents;
                const reconciledCandidate: RunnableActorCandidate = {
                  ...baseCandidate,
                  ...rebuilt.context,
                  ...(rebuilt.prompt ? { remotePrompt: rebuilt.prompt } : {}),
                  ...(nextSandboxMode !== undefined ? { sandboxMode: nextSandboxMode } : {}),
                  ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
                  ...(nextGoals !== undefined ? { goals: nextGoals } : {}),
                  ...(nextSubagents !== undefined ? { subagents: nextSubagents } : {}),
                  inboxSeqs: claimedInboxSeqs,
                  oldestInboxSeq: claimedInboxSeqs[0]!,
                };
                const rebuiltBytes = Buffer.from(JSON.stringify({
                  prompt: reconciledCandidate.remotePrompt,
                  ...(remoteTurnTimeoutMs !== undefined ? { timeoutMs: remoteTurnTimeoutMs } : {}),
                  ...(nextEffort !== undefined ? { effort: nextEffort } : {}),
                  ...(nextGoals !== undefined ? { goals: nextGoals } : {}),
                  ...(nextSubagents !== undefined ? { subagents: nextSubagents } : {}),
                  ...(await remoteContextAsync(
                    reconciledCandidate,
                    this.store?.db,
                    this.workspaceStore,
                    packagedManifestBase.resolvedDeliverables?.issueId,
                  )),
                  ...(packagedManifestBase.gitSync
                    ? { gitSync: packagedManifestBase.gitSync }
                    : packagedManifestBase.files
                      ? { files: packagedManifestBase.files }
                      : {}),
                  ...(packagedManifestBase.resolvedDeliverables ? {
                    deliverables: {
                      issueId: packagedManifestBase.resolvedDeliverables.issueId,
                      files: packagedManifestBase.reportsFiles ?? [],
                      ...(packagedManifestBase.reportsTruncated ? { truncated: true } : {}),
                    },
                  } : {}),
                  ...packagedManifestBase.sessionPayload,
                  ...packagedManifestBase.metadata,
                }));
                if (rebuiltBytes.length > 2 * 1024 * 1024) {
                  return abortClaimMismatch('remote_cas_manifest_too_large');
                }
                const rebuiltManifest = await this.putInputManifest(rebuiltBytes);
                if (this.stopping) {
                  releaseReservedSlot(remKey);
                  this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'dispatcher_stopping');
                  void this.releaseKernelTurnLease(actorId, turnId, 'released', 'dispatcher_stopping');
                  return 0;
                }
                inputCandidate = { ...reconciledCandidate, inputManifestSha256: rebuiltManifest };
                if (workspaceBinding) workspaceBinding = { ...workspaceBinding, manifest: rebuiltManifest };
                if (deliverablesBinding) deliverablesBinding = { ...deliverablesBinding, manifest: rebuiltManifest };
                effectiveDispatchedInboxSeqs = claimedInboxSeqs;
                effectiveCandidateSeq = claimedInboxSeqs[0]!;
                effectiveRemotePrompt = rebuilt.prompt;
                effectiveSandboxMode = nextSandboxMode;
                assignInput = buildActorTurnAssignInput(
                  inputCandidate, agentType, turnId, routing.effectiveModel, acquiredLease?.leaseId, acquiredLease?.leaseEpoch,
                );
                if (truncation) assignInput.workspaceTruncation = { ...truncation };
              }
            }
          }
        } catch (err) {
          const errNow = this.now();
          releaseReservedSlot(remKey);
          this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'turn_acquire_error');
          if (acquiredKernelTurnLeaseEpoch !== undefined) {
            void this.releaseKernelTurnLease(actorId, turnId, 'released', 'turn_acquire_error');
          }
          this.failedDispatchCount += 1;
          this.lastError = err instanceof Error ? err.message : String(err);
          this.recordActorBackoff(actorId, errNow, candidateSeq, this.running);
          this.log({
            event: 'gateway.node_turn_dispatcher.turn_acquire_error',
            ts: errNow, actorId, nodeId: placement.node.nodeId, turnId,
            error: this.lastError,
          });
          return 0;
        }
      }
      if (this.stopping || this.dispatchedByActor.has(actorId) || this.drainingActors.has(actorId)) {
        releaseReservedSlot(remKey);
        this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'actor_busy');
        void this.releaseKernelTurnLease(actorId, turnId, 'released', 'actor_busy');
        return 0;
      }
      let res: DispatchTurnResult;
      try {
        const latestSettings = this.getSettings() ?? settings ?? {};
        const denied = cliDispatchBlockReason(latestSettings, cli);
        if (denied) {
          this.lastError = denied;
          this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'cli_not_authorized');
          void this.releaseKernelTurnLease(actorId, turnId, 'released', cliDispatchBlockCode(cli));
          releaseReservedSlot(remKey);
          this.skippedCount += 1;
          return 0;
        }
        // Atomically check and reserve in-flight workspace budget before dispatching so
        // concurrent turns in the same tick or overlapping remote turns cannot bypass the cap.
        const limits = budgetLimits(latestSettings);
        if ((this.store?.db || this.rpcFn) && billing !== 'local_free' && billing !== 'subscription_estimated' &&
            (limits.dailyBudgetCents || limits.monthlyBudgetCents)) {
          const budgetNow = this.now();
          if (acquiredKernelTurnLeaseEpoch === undefined) this.pendingBudgetTurns.set(turnId, actorId);
          const reservation = this.rpcFn
            ? await this.rpcFn<WorkspaceBudgetReserveResult>({
                op: 'workspace_budget.reserve', actorId, turnId, ...limits,
                ...(acquiredKernelTurnLeaseEpoch !== undefined
                  ? { leaseEpoch: acquiredKernelTurnLeaseEpoch }
                  : { ttlMs: this.ackTimeoutMs + 60_000 }),
              })
            : reserveWorkspaceBudget(this.store!.db!, latestSettings, {
                reservationId: workspaceTurnReservationId(actorId, turnId), actorId, now: budgetNow,
                ...(turnMaxDurationMs > 0 ? { ttlMs: turnMaxDurationMs + 60_000 } : {}),
              });
          if (!reservation.ok) {
            this.pendingBudgetTurns.delete(turnId);
            this.notifyBudgetBlocked(reservation.detail, actorId, effectiveIssueId, budgetNow);
            this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'budget_blocked');
            void this.releaseKernelTurnLease(actorId, turnId, 'released', 'budget_blocked');
            releaseReservedSlot(remKey);
            this.skippedCount += 1;
            return 0;
          }
          this.clearBudgetBlockedNotice(actorId);
          if (this.stopping || this.dispatchedByActor.has(actorId) || this.drainingActors.has(actorId)) {
            this.releaseTurnBudgetReservation(turnId);
            releaseReservedSlot(remKey);
            this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'actor_busy');
            void this.releaseKernelTurnLease(actorId, turnId, 'released', 'actor_busy');
            return 0;
          }
        }
        res = this.nodeBridge.dispatchTurn(placement.node.nodeId, assignInput);
      }
      catch (err) {
        const errNow = this.now();
        this.releaseTurnBudgetReservation(turnId);
        releaseReservedSlot(remKey);
        this.stopAndReleaseWorktreeLease(turnId, acquiredLease, 'dispatch_error');
        void this.releaseKernelTurnLease(actorId, turnId, 'released', 'dispatch_error');
        this.failedDispatchCount += 1;
        this.lastError = err instanceof Error ? err.message : String(err);
        this.log({ event: 'gateway.node_turn_dispatcher.dispatch_error', ts: errNow, actorId, nodeId: placement.node.nodeId, turnId, error: this.lastError });
        return 0;
      }
      if (res.ok) {
        const rawDispatchNow = this.now();
        this.maybeDetectSystemWake(rawDispatchNow);
        const dispatchedAt =
          !this.hasCustomNow && typeof res.lease?.createdAt === 'number' && Number.isFinite(res.lease.createdAt)
            ? Math.max(rawDispatchNow, res.lease.createdAt)
            : rawDispatchNow;
        const currentNode =
          this.nodeBridge.getNode?.(placement.node.nodeId) ??
          this.nodeBridge.listNodes().find((n) => n.nodeId === placement.node.nodeId);
        const nodeLastSeenAt = Math.max(placement.node.lastSeenAt, currentNode?.lastSeenAt ?? 0);
        const { inputManifestSha256, blobRefs } = assignInput;
        const casInputs = {
          ...(inputManifestSha256 ? { inputManifestSha256 } : {}),
          ...(blobRefs?.length ? { blobRefs } : {}),
        };
        const rawPreferred = candidate.preferredNodeId?.trim() || undefined;
        const pinnedNodeId =
          rawPreferred && (candidate.strictNodePin === true || candidate.preferRemoteCas !== true)
            ? rawPreferred
            : undefined;
        const dispatchedRec: DispatchedActorRecord = {
          turnId, nodeId: placement.node.nodeId, agentType, dispatchedAt,
          isRoot: candidate.kind.trim().toLowerCase() === 'root',
          ...(pinnedNodeId ? { pinnedNodeId } : {}),
          ...(effectiveIssueId ? { issueId: effectiveIssueId } : {}),
          ...(effectiveRemotePrompt ? { remotePrompt: effectiveRemotePrompt } : {}),
          ...(candidate.requiredCapabilities?.length ? { requiredCapabilities: [...candidate.requiredCapabilities] } : {}),
          ...(effectiveSandboxMode ? { sandboxMode: effectiveSandboxMode } : {}),
          nodeLastSeenAt, oldestInboxSeq: effectiveCandidateSeq, ackedAt: null,
          ...(workspaceBinding ? { workspaceBinding } : {}),
          ...(deliverablesBinding ? { deliverablesBinding } : {}),
          ...casInputs,
          transportMode: placement.node.transportMode,
          ...(effectiveDispatchedInboxSeqs && effectiveDispatchedInboxSeqs.length > 0 ? { dispatchedInboxSeqs: effectiveDispatchedInboxSeqs } : {}),
          ...(acquiredLease ? { worktreeLease: acquiredLease } : {}),
          ...(acquiredKernelTurnLeaseEpoch !== undefined ? { kernelTurnLeaseEpoch: acquiredKernelTurnLeaseEpoch } : {}),
          maxDurationMs: turnMaxDurationMs,
          ...(inputCandidate.goals !== undefined ? { goals: inputCandidate.goals } : {}),
          ...(inputCandidate.effort !== undefined ? { effort: inputCandidate.effort } : {}),
        };
        this.dispatchedByActor.set(actorId, dispatchedRec);
        this.resolvedCliIdByActor.set(actorId, resolvedCliId);
        this.actorByTurnId.set(turnId, actorId);
        const dispatchedLeaseEpoch = res.lease?.leaseEpoch ?? acquiredLease?.leaseEpoch;
        this.savePersistedDispatchedTurn({
          turnId,
          actorId,
          ...(effectiveIssueId ? { issueId: effectiveIssueId } : {}),
          nodeId: placement.node.nodeId,
          ...(pinnedNodeId ? { pinnedNodeId } : {}),
          ...(dispatchedLeaseEpoch !== undefined ? { leaseEpoch: dispatchedLeaseEpoch } : {}),
          ...(acquiredKernelTurnLeaseEpoch !== undefined ? { kernelTurnLeaseEpoch: acquiredKernelTurnLeaseEpoch } : {}),
          ...(workspaceBinding ? { workspaceBinding } : {}),
          ...(deliverablesBinding ? { deliverablesBinding } : {}),
          ...casInputs,
          transportMode: placement.node.transportMode,
          ...(resolvedCliId ? { cliId: resolvedCliId } : {}),
          oldestInboxSeq: effectiveCandidateSeq,
          ...(effectiveDispatchedInboxSeqs && effectiveDispatchedInboxSeqs.length > 0 ? { inboxSeqs: effectiveDispatchedInboxSeqs } : {}),
          ...(effectiveRemotePrompt ? { remotePrompt: effectiveRemotePrompt } : {}),
          ...(candidate.requiredCapabilities?.length ? { requiredCapabilities: [...candidate.requiredCapabilities] } : {}),
          ...(effectiveSandboxMode ? { sandboxMode: effectiveSandboxMode } : {}),
          dispatchedAt,
        });
        if (placement.node.transportMode === 'remote-cas') {
          this.touchTurnCasBlobs(dispatchedRec, dispatchedAt);
        }
        if (acquiredLease) {
          this.startWorktreeLeaseHeartbeat(actorId, turnId, placement.node.nodeId, acquiredLease);
        }
        if (placement.node.transportMode === 'remote-cas') {
          this.clearPendingWorkspaceCleanupOnDispatch(placement.node.nodeId, actorId, effectiveIssueId);
          this.emitRemoteLiveEvent({
            actorId,
            turnId,
            kind: 'status',
            ts: dispatchedAt,
            text: 'running',
            meta: {
              nodeId: placement.node.nodeId,
              transportMode: 'remote-cas',
              ...(effectiveIssueId ? { issueId: effectiveIssueId } : {}),
            },
          });
        }
        setBoundedLru(this.stickyNodeByActor, actorId, placement.node.nodeId, this.maxTrackedActors);
        this.dispatchedCount += 1; this.lastDispatchedAt = dispatchedAt; this.lastError = null;
        return 1;
      } else {
        this.releaseTurnBudgetReservation(turnId);
        releaseReservedSlot(remKey);
        this.stopAndReleaseWorktreeLease(turnId, acquiredLease, `dispatch_${res.reason}`);
        void this.releaseKernelTurnLease(actorId, turnId, 'released', `dispatch_${res.reason}`);
        this.failedDispatchCount += 1;
        return 0;
      }
    };

    // Group candidates that target the exact same managed worktree so they run sequentially
    // in deterministic priority order, while distinct worktrees/repos/nodes prepare and dispatch
    // concurrently up to `dispatchPrepareConcurrency` without head-of-line blocking.
    const groups: PlannedCandidateDispatch[][] = [];
    const groupByWorktree = new Map<string, PlannedCandidateDispatch[]>();
    for (const plan of plannedDispatches) {
      if (plan.wtKey) {
        let group = groupByWorktree.get(plan.wtKey);
        if (!group) {
          group = [];
          groupByWorktree.set(plan.wtKey, group);
          groups.push(group);
        }
        group.push(plan);
      } else {
        groups.push([plan]);
      }
    }

    let dispatched = 0;
    const workerCount = Math.min(this.dispatchPrepareConcurrency, groups.length);
    if (workerCount <= 1) {
      for (const group of groups) {
        for (const plan of group) {
          dispatched += await executePlannedDispatch(plan);
        }
      }
      return dispatched;
    }

    let nextGroupIdx = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      let localDispatched = 0;
      while (true) {
        const idx = nextGroupIdx++;
        if (idx >= groups.length) return localDispatched;
        const group = groups[idx]!;
        for (const plan of group) {
          localDispatched += await executePlannedDispatch(plan);
        }
      }
    });
    const counts = await Promise.all(workers);
    for (const c of counts) dispatched += c;
    return dispatched;
  }

  async tickOnce(): Promise<number> {
    if (this.stopping) return 0;
    this.maybeDetectSystemWake(this.now());
    if (this.tickInFlight) { this.reschedulePending = true; return 0; }
    this.maybeReconcileStoreEpoch(false);
    // Release retries remain necessary when dispatch is off or the last node left.
    for (const [key, pending] of this.pendingTurnReleases) {
      if (!pending.inFlight && pending.retryAt <= this.now()) void this.sendTurnRelease(key, pending);
    }
    const policy = this.resolvePolicy();
    if (policy.mode === 'off' || policy.mode === 'shadow') {
      if (this.dispatchedByActor.size > 0) this.pruneDispatchedGuards(this.now());
      this.syncPollingTimers();
      return 0;
    }
    if (!this.rpcFn && !this.nodeBridge.connectedNodeIds().length) {
      if (this.dispatchedByActor.size > 0) this.pruneDispatchedGuards(this.now());
      this.syncPollingTimers();
      return 0;
    }
    this.tickInFlight = true;
    const task = (async (): Promise<number> => {
      try { return await this.runDispatchPass(policy); }
      catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.log({ event: 'gateway.node_turn_dispatcher.tick_error', ts: this.now(), error: this.lastError });
        return 0;
      } finally {
        this.tickInFlight = false; this.inFlightTickPromise = null;
        this.syncPollingTimers();
        if (this.reschedulePending && this.running && !this.stopping) { this.reschedulePending = false; void this.tickOnce(); }
      }
    })();
    this.inFlightTickPromise = task;
    return task;
  }

  getMetrics(): NodeTurnDispatcherMetrics {
    return {
      running: this.running, mode: this.resolvePolicy().mode, dispatchedCount: this.dispatchedCount,
      skippedCount: this.skippedCount, failedDispatchCount: this.failedDispatchCount,
      inFlightGuardedActors: this.dispatchedByActor.size, stickyActors: this.stickyNodeByActor.size,
      backedOffActors: this.actorBackoff.size, nackCooledRuntimes: this.nodeRuntimeNackCooldown.size,
      lastDispatchedAt: this.lastDispatchedAt, lastError: this.lastError,
    };
  }
}
