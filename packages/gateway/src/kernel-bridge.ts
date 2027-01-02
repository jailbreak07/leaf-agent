import type { TraceAnnotation, TraceAnnotationInput } from '../../store/src/index.ts';
import {
  KernelClient,
  type ActorPatchInput,
  type ActorUpsertInput,
  type BoundaryRequest,
  type InboxPostInput,
  type IssueCreateInput,
  type HistoryDeletion,
  type WorkspaceReset,
  type CliHistoryImportInput,
  type CliHistoryDeleteInput,
  type IssueOwnerStateInput,
  type IssueOwnerStateResult,
  type IssueUpdateInput,
  type KernelRequest,
  type LiveEvent,
  type NodeCredentialListResponse,
  type NodeCredentialRevokeResponse,
  type NodeCredentialStatus,
  type NodeDeleteResponse,
  type NodeListResponse,
  type NodePairCreateRequest,
  type NodePairCreateResponse,
  type NodePairExchangeRequest,
  type NodePairExchangeResponse,
  type NodeStatus,
  type NoteCreateInput,
  type PendingChatScope,
} from '../../kernel/src/client.ts';
import type { WorkspaceRestore } from '../../kernel/src/store/workspace-backup.ts';

type ActorPatch = Pick<ActorPatchInput, 'name' | 'description' | 'model' | 'workDir' | 'workspace'>;
type NodePairCreateInput = Omit<NodePairCreateRequest, 'id' | 'op'>;
type NodePairExchangeInput = Omit<NodePairExchangeRequest, 'id' | 'op'>;

interface ExecutionGateState {
  panicEngaged: boolean;
  updateDraining: boolean;
  nodePaused: boolean;
  reason: string | null;
  updatedAt: number | null;
}

export interface KernelWriteBridge {
  ping(): Promise<{ pong: boolean; ts: number }>;
  getExecutionGate(): Promise<ExecutionGateState>;
  setExecutionGate(input: { draining: boolean; reason?: string }): Promise<ExecutionGateState & {
    activeTurnCount: number;
    activeTurnActors: string[];
  }>;
  createIssue(issue: IssueCreateInput): Promise<{ id: string; num?: number; seq: number }>;
  updateIssue(issue: IssueUpdateInput): Promise<{
    id: string;
    seq: number;
    closeEventId?: number;
    closeInboxSeq?: number | null;
    resolvedRequestCount?: number;
    deduplicated?: boolean;
  }>;
  updateIssueOwnerState(params: IssueOwnerStateInput): Promise<IssueOwnerStateResult>;
  addIssueDep(issueId: string, blockedById: string): Promise<{ seq: number }>;
  restoreHistory(target: WorkspaceRestore): Promise<{ issues: number; messages: number }>;
  resetHistory(target: WorkspaceReset): Promise<{ issues: number; messages: number }>;
  deleteHistory(target: HistoryDeletion): Promise<boolean>;
  createTraceAnnotation(input: TraceAnnotationInput): Promise<TraceAnnotation>;
  deleteTraceAnnotation(annotationId: string): Promise<{ deleted: boolean }>;
  importCliHistory(input: CliHistoryImportInput): Promise<{ imported: number; skipped: number }>;
  deleteCliHistory(input: CliHistoryDeleteInput): Promise<{ deleted: number }>;
  removeIssueDep(issueId: string, blockedById: string): Promise<{ seq: number }>;
  setAutopilot(autopilotUntil: number | null, once?: { clientMutationId?: string }, discovery?: { allowDiscovery: boolean; discoveryOnly?: boolean }): Promise<{ autopilotUntil: number | null; inboxSeq?: number }>;
  postInbox(message: InboxPostInput): Promise<{ inboxSeq: number; syncSeq: number; targetActorId?: string; issueId?: string | null }>;
  commitBoundary(boundary: BoundaryRequest): Promise<unknown>;
  drainInbox(seqs: number[], ownerActorId?: string): Promise<{ drained: number; syncSeq: number }>;
  cancelInboxTimer(seq: number): Promise<{ cancelled: boolean }>;
  markInboxSeen(seqs: number[]): Promise<{ seen: number; syncSeq: number }>;
  upsertActor(actor: ActorUpsertInput): Promise<{ id: string; seq: number }>;
  patchActor(actorId: string, patch: ActorPatch): Promise<{ id: string; updatedFields: string[]; seq: number }>;
  releaseWorktreeLease(input: { leaseId: string; leaseEpoch?: number }): Promise<{ ok: boolean; released?: boolean }>;
  interruptActor(actorId: string, reason?: string, cancelPending?: PendingChatScope): Promise<unknown>;
  killActor(actorId: string, reason?: string): Promise<unknown>;
  resetEngineAfterSlotAuth(cli: string, reason: 'slot_clear_auth' | 'slot_reauth'): Promise<{
    previousState: 'healthy' | 'halted_fatal';
  }>;
  resumeActor(
    actorId: string,
    opts?: { resetCircuit?: boolean },
  ): Promise<{
    actorId: string;
    status: string;
    previousStatus: string;
    previousHoldReason: string | null;
    circuitReset: boolean;
    seq: number;
  }>;
  unpinNote(noteId: string, actorId: string): Promise<{ unpinned: boolean }>;
  createNote(note: NoteCreateInput, callerActorId?: string): Promise<{ id: string; traceId: string | null; position: number; seq: number }>;
  cancelWait(waitId: string): Promise<{ cancelled: boolean; seq: number }>;
  createNodePairing(input?: NodePairCreateInput): Promise<NodePairCreateResponse>;
  exchangeNodePairing(input: NodePairExchangeInput): Promise<NodePairExchangeResponse>;
  listNodeCredentials(status?: NodeCredentialStatus): Promise<NodeCredentialListResponse>;
  revokeNodeCredential(nodeId: string, reason?: string | null): Promise<NodeCredentialRevokeResponse>;
  deleteNode(nodeId: string): Promise<NodeDeleteResponse>;
  listNodes(status?: NodeStatus): Promise<NodeListResponse>;
  subscribeLive(onEvent: (event: LiveEvent) => void): () => void;
  close(): Promise<void>;
}

// Omit the transport's request id without losing the fields of each op in the union.
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;
export type KernelRpcPayload = WithoutId<KernelRequest>;

/** Both transports use the same RPCs. Even optional additions must be implemented here. */
export abstract class KernelRpcBridge implements Required<KernelWriteBridge> {
  protected constructor(_env?: NodeJS.ProcessEnv) {}

  protected abstract send<T>(payload: KernelRpcPayload): Promise<T>;
  abstract subscribeLive(onEvent: (event: LiveEvent) => void): () => void;
  abstract close(): Promise<void>;

  async ping(): Promise<{ pong: boolean; ts: number }> {
    const result = await this.send<{ ts: number }>({ op: 'ping' });
    return { pong: true, ...result };
  }

  getExecutionGate(): ReturnType<KernelWriteBridge['getExecutionGate']> {
    return this.send({ op: 'execution.gate.get' });
  }

  setExecutionGate(input: { draining: boolean; reason?: string }): ReturnType<KernelWriteBridge['setExecutionGate']> {
    return this.send({
      op: 'execution.gate',
      draining: input.draining,
      reason: input.reason?.trim() || 'update_drain',
    });
  }

  createIssue(issue: IssueCreateInput): Promise<{ id: string; num?: number; seq: number }> {
    return this.send({ op: 'issue.create', issue });
  }

  updateIssue(issue: IssueUpdateInput): ReturnType<KernelWriteBridge['updateIssue']> {
    return this.send({ op: 'issue.update', issue });
  }

  updateIssueOwnerState(params: IssueOwnerStateInput): Promise<IssueOwnerStateResult> {
    return this.send({ op: 'issue.owner_state', state: params });
  }

  addIssueDep(issueId: string, blockedById: string): Promise<{ seq: number }> {
    return this.send({ op: 'issue.dep.add', issueId, blockedById });
  }

  restoreHistory(target: WorkspaceRestore): Promise<{ issues: number; messages: number }> {
    return this.send({ op: 'history.restore', target });
  }

  resetHistory(target: WorkspaceReset): Promise<{ issues: number; messages: number }> {
    return this.send({ op: 'history.reset', target });
  }

  deleteHistory(target: HistoryDeletion): Promise<boolean> {
    return this.send({ op: 'history.delete', target });
  }

  createTraceAnnotation(input: TraceAnnotationInput): Promise<TraceAnnotation> {
    return this.send({ op: 'trace_annotation.create', input });
  }

  deleteTraceAnnotation(annotationId: string): Promise<{ deleted: boolean }> {
    return this.send({ op: 'trace_annotation.delete', annotationId });
  }

  importCliHistory(input: CliHistoryImportInput): Promise<{ imported: number; skipped: number }> {
    return this.send({ op: 'cli_history.import', input });
  }

  deleteCliHistory(input: CliHistoryDeleteInput): Promise<{ deleted: number }> {
    return this.send({ op: 'cli_history.delete', input });
  }

  removeIssueDep(issueId: string, blockedById: string): Promise<{ seq: number }> {
    return this.send({ op: 'issue.dep.remove', issueId, blockedById });
  }

  setAutopilot(autopilotUntil: number | null, once?: { clientMutationId?: string }, discovery?: { allowDiscovery: boolean; discoveryOnly?: boolean }): ReturnType<KernelWriteBridge['setAutopilot']> {
    return this.send({ op: 'autopilot.set', autopilotUntil, ...(once !== undefined ? { once } : {}), ...discovery });
  }

  postInbox(message: InboxPostInput): ReturnType<KernelWriteBridge['postInbox']> {
    return this.send({ op: 'inbox.post', message });
  }

  commitBoundary(boundary: BoundaryRequest): Promise<unknown> {
    return this.send({ op: 'boundary.commit', boundary });
  }

  drainInbox(seqs: number[], ownerActorId?: string): Promise<{ drained: number; syncSeq: number }> {
    return this.send({ op: 'inbox.drain', seqs, ...(ownerActorId ? { ownerActorId } : {}) });
  }

  cancelInboxTimer(seq: number): Promise<{ cancelled: boolean }> {
    return this.send({ op: 'inbox.cancelTimer', seq });
  }

  markInboxSeen(seqs: number[]): Promise<{ seen: number; syncSeq: number }> {
    return this.send({ op: 'inbox.seen', seqs });
  }

  upsertActor(actor: ActorUpsertInput): Promise<{ id: string; seq: number }> {
    return this.send({ op: 'actor.upsert', actor });
  }

  patchActor(actorId: string, patch: ActorPatch): ReturnType<KernelWriteBridge['patchActor']> {
    return this.send({ op: 'actor.patch', actorId, patch });
  }

  releaseWorktreeLease(input: { leaseId: string; leaseEpoch?: number }): Promise<{ ok: boolean; released?: boolean }> {
    return this.send({
      op: 'worktree_lease.release',
      leaseId: input.leaseId,
      ...(input.leaseEpoch !== undefined ? { leaseEpoch: input.leaseEpoch } : {}),
    });
  }

  interruptActor(actorId: string, reason?: string, cancelPending?: PendingChatScope): Promise<unknown> {
    return this.send({
      op: 'actor.interrupt',
      actorId,
      ...(reason !== undefined ? { reason } : {}),
      ...(cancelPending !== undefined ? { cancelPending } : {}),
    });
  }

  killActor(actorId: string, reason?: string): Promise<unknown> {
    return this.send({ op: 'actor.kill', actorId, ...(reason !== undefined ? { reason } : {}) });
  }

  resetEngineAfterSlotAuth(
    cli: string,
    reason: 'slot_clear_auth' | 'slot_reauth',
  ): ReturnType<KernelWriteBridge['resetEngineAfterSlotAuth']> {
    return this.send({ op: 'engine.reset', engine: `pool:${cli}`, reason, slotAuthRecovered: true });
  }

  resumeActor(actorId: string, opts?: { resetCircuit?: boolean }): ReturnType<KernelWriteBridge['resumeActor']> {
    return this.send({
      op: 'actor.resume',
      actorId,
      ...(opts?.resetCircuit !== undefined ? { resetCircuit: opts.resetCircuit } : {}),
    });
  }

  unpinNote(noteId: string, actorId: string): Promise<{ unpinned: boolean }> {
    return this.send({ op: 'note.unpin', noteId, actorId });
  }

  createNote(note: NoteCreateInput, callerActorId?: string): Promise<{ id: string; traceId: string | null; position: number; seq: number }> {
    return this.send({ op: 'note.create', note, ...(callerActorId !== undefined ? { callerActorId } : {}) });
  }

  cancelWait(waitId: string): Promise<{ cancelled: boolean; seq: number }> {
    return this.send({ op: 'wait.cancel', waitId });
  }

  createNodePairing(input: NodePairCreateInput = {}): Promise<NodePairCreateResponse> {
    return this.send({
      op: 'node_pair.create',
      ...(input.deviceLabel !== undefined ? { deviceLabel: input.deviceLabel } : {}),
      ...(input.createdBy !== undefined ? { createdBy: input.createdBy } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
    });
  }

  exchangeNodePairing(input: NodePairExchangeInput): Promise<NodePairExchangeResponse> {
    return this.send({
      op: 'node_pair.exchange',
      code: input.code,
      publicKeyPem: input.publicKeyPem,
      ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      ...(input.os !== undefined ? { os: input.os } : {}),
      ...(input.arch !== undefined ? { arch: input.arch } : {}),
      ...(input.deviceLabel !== undefined ? { deviceLabel: input.deviceLabel } : {}),
    });
  }

  listNodeCredentials(status?: NodeCredentialStatus): Promise<NodeCredentialListResponse> {
    return this.send({ op: 'node_credential.list', ...(status !== undefined ? { status } : {}) });
  }

  revokeNodeCredential(nodeId: string, reason?: string | null): Promise<NodeCredentialRevokeResponse> {
    return this.send({
      op: 'node_credential.revoke',
      nodeId,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  deleteNode(nodeId: string): Promise<NodeDeleteResponse> {
    return this.send({ op: 'node.delete', nodeId });
  }

  listNodes(status?: NodeStatus): Promise<NodeListResponse> {
    return this.send({ op: 'node.list', ...(status !== undefined ? { status } : {}) });
  }
}

const LIVE_RECONNECT_INITIAL_MS = 50;
const LIVE_RECONNECT_MAX_MS = 2_000;
export const DEFAULT_HISTORY_RPC_TIMEOUT_MS = 15 * 60_000;

export interface UnixKernelBridgeOptions {
  readonly timeoutMs?: number;
  readonly historyTimeoutMs?: number;
  /** Optional shared IPC auth token for kernel UDS/named-pipe frames (falls back to `env.LEAF_KERNEL_AUTH_TOKEN`). */
  readonly authToken?: string | null;
}

function resolvePositiveTimeoutMs(explicit: number | undefined, rawEnv: string | undefined, fallback: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  if (typeof rawEnv === 'string' && rawEnv.trim()) {
    const parsed = Number(rawEnv.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return fallback;
}

/**
 * Auto-connecting Unix-socket write bridge from stateless @leaf/gateway to leaf-kernel.
 * All state mutations traverse this single-writer boundary; reads never touch it.
 */
export class UnixKernelBridge extends KernelRpcBridge {
  readonly socketPath: string;
  private readonly timeoutMs: number | undefined;
  private readonly historyTimeoutMs: number;
  private readonly authToken: string | null;
  private client: KernelClient | null = null;
  private connecting: Promise<KernelClient> | null = null;
  private historyClient: KernelClient | null = null;
  private historyConnecting: Promise<KernelClient> | null = null;
  private liveClient: KernelClient | null = null;
  private liveConnectPromise: Promise<void> | null = null;
  private pendingLiveClose: Promise<void> | null = null;
  private liveReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private liveBackoffMs = LIVE_RECONNECT_INITIAL_MS;
  private closed = false;
  private readonly liveListeners = new Set<(event: LiveEvent) => void>();

  constructor(
    socketPath: string,
    env: NodeJS.ProcessEnv = process.env,
    opts?: UnixKernelBridgeOptions,
  ) {
    super(env);
    this.socketPath = socketPath;
    this.timeoutMs =
      typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.floor(opts.timeoutMs)
        : undefined;
    this.historyTimeoutMs = resolvePositiveTimeoutMs(
      opts?.historyTimeoutMs,
      env.LEAF_HISTORY_RPC_TIMEOUT_MS,
      DEFAULT_HISTORY_RPC_TIMEOUT_MS,
    );
    const rawAuthToken = opts?.authToken !== undefined ? opts.authToken : env.LEAF_KERNEL_AUTH_TOKEN;
    this.authToken = typeof rawAuthToken === 'string' && rawAuthToken.trim().length > 0 ? rawAuthToken.trim() : null;
  }

  private async ensureClient(op: KernelRpcPayload['op']): Promise<KernelClient> {
    // Keep slow workspace operations off the regular RPC connection and timeout.
    if (op.startsWith('history.')) return this.ensureHistoryClient();
    if (this.closed) throw new Error('Kernel bridge is closed');
    if (this.client?.isConnected()) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const c = new KernelClient(this.socketPath, {
        ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
        authToken: this.authToken,
      });
      await c.connect();
      c.onClose(() => {
        if (this.client === c) this.client = null;
      });
      this.client = c;
      return c;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private async ensureHistoryClient(): Promise<KernelClient> {
    if (this.closed) throw new Error('Kernel bridge is closed');
    if (this.historyClient?.isConnected()) return this.historyClient;
    if (this.historyConnecting) return this.historyConnecting;

    this.historyConnecting = (async () => {
      const c = new KernelClient(this.socketPath, {
        timeoutMs: this.historyTimeoutMs,
        authToken: this.authToken,
      });
      await c.connect();
      c.onClose(() => {
        if (this.historyClient === c) this.historyClient = null;
      });
      this.historyClient = c;
      return c;
    })();

    try {
      return await this.historyConnecting;
    } finally {
      this.historyConnecting = null;
    }
  }

  protected async send<T>(payload: KernelRpcPayload): Promise<T> {
    let client = await this.ensureClient(payload.op);
    // Reconnect only before writing. A lost reply may hide a committed mutation.
    if (!client.isConnected()) client = await this.ensureClient(payload.op);
    if (this.closed) throw new Error('Kernel bridge is closed');
    try {
      return await client.request<T>(payload);
    } catch (err) {
      if (!client.isConnected()) {
        if (this.client === client) this.client = null;
        if (this.historyClient === client) this.historyClient = null;
      }
      throw err;
    }
  }

  /**
   * Maintain a lightweight dedicated UDS live-subscription connection (auto-reconnecting
   * with exponential backoff on Kernel restart) and forward pushed ephemeral LiveEvents.
   */
  subscribeLive(onEvent: (event: LiveEvent) => void): () => void {
    this.liveListeners.add(onEvent);
    if (!this.closed) {
      this.ensureLiveSubscription();
    }
    return () => {
      this.liveListeners.delete(onEvent);
      if (this.liveListeners.size === 0) {
        this.teardownLiveSubscription();
      }
    };
  }

  private ensureLiveSubscription(): void {
    if (
      this.closed ||
      this.liveListeners.size === 0 ||
      this.liveConnectPromise ||
      this.liveClient
    ) {
      return;
    }

    const connectTask = (async () => {
      const c = new KernelClient(this.socketPath, { authToken: this.authToken });
      c.onLive((event) => {
        for (const fn of this.liveListeners) {
          try {
            fn(event);
          } catch {
            // Never break live relay on listener error
          }
        }
      });
      c.onClose(() => {
        if (this.liveClient === c) {
          this.liveClient = null;
        }
        this.scheduleLiveReconnect();
      });

      try {
        await c.connect();
        if (this.closed || this.liveListeners.size === 0) {
          await c.close();
          return;
        }
        await c.request({ op: 'live.subscribe' });
        if (this.closed || this.liveListeners.size === 0) {
          await c.close();
          return;
        }
        this.liveClient = c;
        this.liveBackoffMs = LIVE_RECONNECT_INITIAL_MS;
      } catch {
        try {
          await c.close();
        } catch {
          // Ignore close error
        }
        this.scheduleLiveReconnect();
      }
    })();

    const tracked = connectTask.finally(() => {
      if (this.liveConnectPromise === tracked) {
        this.liveConnectPromise = null;
      }
    });
    this.liveConnectPromise = tracked;
  }

  private scheduleLiveReconnect(): void {
    if (this.closed || this.liveListeners.size === 0 || this.liveReconnectTimer) {
      return;
    }
    const delay = this.liveBackoffMs;
    this.liveBackoffMs = Math.min(LIVE_RECONNECT_MAX_MS, this.liveBackoffMs * 2);
    const timer = setTimeout(() => {
      this.liveReconnectTimer = null;
      this.ensureLiveSubscription();
    }, delay);
    timer.unref?.();
    this.liveReconnectTimer = timer;
  }

  private teardownLiveSubscription(): Promise<void> {
    if (this.liveReconnectTimer) {
      clearTimeout(this.liveReconnectTimer);
      this.liveReconnectTimer = null;
    }
    const lc = this.liveClient;
    this.liveClient = null;
    if (lc) {
      const closing = lc.close().catch(() => {});
      this.pendingLiveClose = closing;
      return closing;
    }
    return this.pendingLiveClose ?? Promise.resolve();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.liveListeners.clear();
    const liveClose = this.teardownLiveSubscription();
    const inFlightConnect = this.liveConnectPromise;
    await Promise.all([
      liveClose,
      this.connecting?.catch(() => null),
      this.historyConnecting?.catch(() => null),
      inFlightConnect ? inFlightConnect.catch(() => {}) : Promise.resolve(),
    ]);
    await this.teardownLiveSubscription();

    const c = this.client;
    this.client = null;
    const hc = this.historyClient;
    this.historyClient = null;
    await Promise.all([c ? c.close() : Promise.resolve(), hc ? hc.close() : Promise.resolve()]);
  }
}
