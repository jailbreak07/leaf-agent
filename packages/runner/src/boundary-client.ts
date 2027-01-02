// Unified Unix Socket NDJSON BoundaryClient speaking the exact @leaf/kernel protocol.
// Zero read IPC (reads live in ReadOnlyLocalStore); all writes, turn locks, and budget holds
// go through leaf-kernel over Unix Domain Socket.

import net from 'node:net';
import { isWindowsNamedPipe, normalizeWindowsNamedPipe } from '../../platform/src/ipc-endpoint.ts';
import { isOwnerInboxMessage } from '../../platform/src/owner-inbox.ts';
import { createNdjsonChunkHandler } from '../../platform/src/stream-lines.ts';
import { assertRuntimeResource } from '../../platform/src/test-guard.ts';
import type {
  ActorUpsertInput,
  BoundaryRequest,
  CompactCommitInput,
  InboxPostInput,
  IssueCreateInput,
  IssueUpdateInput,
  KernelNotify,
  KernelRequest,
  KernelResponse,
  LiveEvent,
  LiveEventKind,
  ReleaseTurnOutcomeInput,
  ReleaseTurnOutcomeQuery,
  ReleaseTurnOutcomeQueryResult,
  WaitRegisterInput,
} from '../../kernel/src/protocol/types.ts';
import type {
  EngineHaltResult,
  EngineHealthRecord,
  EngineResetResult,
} from '../../kernel/src/scheduler/engine-health.ts';
import type {
  AcquireTurnResult,
  ReleaseTurnResult,
} from '../../kernel/src/scheduler/turn-scheduler.ts';
import type { ReleaseResult, ReserveResult } from '../../kernel/src/store/group-commit.ts';

export class ProtocolError extends Error {
  readonly code: string;
  readonly data: unknown;

  constructor(code: string, message: string, data?: unknown) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.data = data;
  }
}

export type BoundaryStaleConflictClass =
  | 'context_generation_changed'
  | 'view_watermark_changed'
  | 'actor_state_changed'
  | 'actor_version_changed';

export interface BoundaryStaleDetails {
  conflictClass?: BoundaryStaleConflictClass;
  expectedContextGeneration?: number;
  latestContextGeneration?: number;
  expectedViewWatermark?: number;
  latestViewWatermark?: number;
  latestCompactId?: string | null;
}

export class BoundaryStale extends ProtocolError {
  readonly actorId: string;
  readonly expectedSyncSeq: number;
  readonly latestSyncSeq: number;
  readonly conflictClass: BoundaryStaleConflictClass;
  readonly expectedContextGeneration?: number;
  readonly latestContextGeneration?: number;
  readonly expectedViewWatermark?: number;
  readonly latestViewWatermark?: number;
  readonly latestCompactId?: string | null;

  constructor(
    actorId: string,
    expectedSyncSeq: number,
    latestSyncSeq: number,
    message: string,
    details: BoundaryStaleDetails = {},
  ) {
    const conflictClass = details.conflictClass ?? 'actor_version_changed';
    super('STALE', message, {
      actorId,
      expectedSyncSeq,
      latestSyncSeq,
      conflictClass,
      ...(details.expectedContextGeneration !== undefined
        ? { expectedContextGeneration: details.expectedContextGeneration }
        : {}),
      ...(details.latestContextGeneration !== undefined
        ? { latestContextGeneration: details.latestContextGeneration }
        : {}),
      ...(details.expectedViewWatermark !== undefined
        ? { expectedViewWatermark: details.expectedViewWatermark }
        : {}),
      ...(details.latestViewWatermark !== undefined
        ? { latestViewWatermark: details.latestViewWatermark }
        : {}),
      ...(details.latestCompactId !== undefined ? { latestCompactId: details.latestCompactId } : {}),
    });
    this.name = 'BoundaryStale';
    this.actorId = actorId;
    this.expectedSyncSeq = expectedSyncSeq;
    this.latestSyncSeq = latestSyncSeq;
    this.conflictClass = conflictClass;
    this.expectedContextGeneration = details.expectedContextGeneration;
    this.latestContextGeneration = details.latestContextGeneration;
    this.expectedViewWatermark = details.expectedViewWatermark;
    this.latestViewWatermark = details.latestViewWatermark;
    this.latestCompactId = details.latestCompactId;
  }
}

export function getBoundaryCommitInterruptedReason(err: unknown): string | null {
  if (!(err instanceof ProtocolError)) return null;
  if (err.code === 'ACTOR_TERMINATED') {
    const status =
      err.data &&
      typeof err.data === 'object' &&
      typeof (err.data as { currentStatus?: unknown }).currentStatus === 'string'
        ? (err.data as { currentStatus: string }).currentStatus
        : null;
    return status ? `actor_${status}` : 'actor_terminated';
  }
  if (err.code === 'TURN_NOT_OWNED') {
    return 'turn_not_owned';
  }
  if (err.code === 'ATTEMPT_ALREADY_SETTLED') {
    return 'attempt_already_settled';
  }
  return null;
}

export interface BoundaryEngineHaltReply extends EngineHaltResult {
  siblingActorIds: string[];
  interruptedSiblings: Array<{ actorId: string; turnId: string; interrupted: boolean }>;
  seq: number;
}

export interface BoundaryEngineResetReply extends EngineResetResult {
  seq: number;
}

export interface BoundaryCommitReply {
  seq: number;
  committedAt: number;
  spentCents: number;
  drained: number;
  activeWatermarkPos?: number;
  quarantinedUntil?: number | null;
  providerCircuitOpen?: boolean;
  idempotent?: boolean;
}

export type NotifyHandler = (notify: KernelNotify & Record<string, unknown>) => void;
export type DisconnectHandler = (reason: string) => void;

const MAX_LIVE_WRITE_BUFFER_BYTES = 256 * 1024;
const CLOSE_FORCE_DESTROY_MS = 250;
const SLICE_DETACH_MIN_PARENT_CHARS = 4096;
export const DEFAULT_MAX_BOUNDARY_FRAME_BYTES = 16 * 1024 * 1024;
export const DEFAULT_ACQUIRE_TURN_RPC_TIMEOUT_MS = 15_000;
export const DEFAULT_RELEASE_TURN_RPC_TIMEOUT_MS = 15_000;
export const DEFAULT_BOUNDARY_RPC_TIMEOUT_MS = 30_000;

export interface BoundaryClientOptions {
  defaultTimeoutMs?: number;
  acquireTurnTimeoutMs?: number;
  maxFrameBytes?: number;
  /** Optional shared IPC auth token for authenticating kernel UDS/named-pipe frames (falls back to `LEAF_KERNEL_AUTH_TOKEN`). */
  authToken?: string | null;
  /** Optional env map used to read `LEAF_KERNEL_AUTH_TOKEN` when `authToken` is omitted. */
  env?: NodeJS.ProcessEnv;
}

export interface BoundaryRequestOptions {
  timeoutMs?: number;
}

export type KernelRequestPayload = KernelRequest extends infer R
  ? R extends { id: string }
    ? Omit<R, 'id'>
    : never
  : never;

function resolvePositiveFiniteTimeoutMs(raw: number | undefined, fallback: number): number {
  return raw !== undefined && Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : fallback;
}

export class BoundaryClient {
  readonly socketPath: string;
  private readonly defaultTimeoutMs: number;
  private readonly acquireTurnTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly authToken: string | null;
  private socket: net.Socket | null = null;
  private nextId = 1;
  private explicitlyClosed = false;
  private connecting: Promise<void> | null = null;
  private connectingSocket: net.Socket | null = null;
  private rejectConnecting: ((err: Error) => void) | null = null;
  private connectEpoch = 0;
  private readonly socketFailers = new WeakMap<net.Socket, (reason: string) => void>();
  private readonly pending = new Map<
    string,
    {
      sock: net.Socket;
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly notifyHandlers = new Set<NotifyHandler>();
  private readonly disconnectHandlers = new Set<DisconnectHandler>();
  /** Counts outgoing requests by op (proves 0 store.read IPC in tests). */
  readonly sent = new Map<string, number>();

  constructor(socketPath: string, opts?: BoundaryClientOptions) {
    this.socketPath = isWindowsNamedPipe(socketPath)
      ? normalizeWindowsNamedPipe(socketPath)
      : socketPath;
    this.defaultTimeoutMs = resolvePositiveFiniteTimeoutMs(
      opts?.defaultTimeoutMs,
      DEFAULT_BOUNDARY_RPC_TIMEOUT_MS,
    );
    this.acquireTurnTimeoutMs = resolvePositiveFiniteTimeoutMs(
      opts?.acquireTurnTimeoutMs,
      DEFAULT_ACQUIRE_TURN_RPC_TIMEOUT_MS,
    );
    this.maxFrameBytes = resolvePositiveFiniteTimeoutMs(
      opts?.maxFrameBytes,
      DEFAULT_MAX_BOUNDARY_FRAME_BYTES,
    );
    const rawAuthToken =
      opts?.authToken !== undefined
        ? opts.authToken
        : (opts?.env ?? process.env).LEAF_KERNEL_AUTH_TOKEN;
    this.authToken = typeof rawAuthToken === 'string' && rawAuthToken.trim().length > 0 ? rawAuthToken.trim() : null;
  }

  isConnected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && this.socket.writable);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private connectInternal(): Promise<void> {
    if (this.explicitlyClosed) {
      return Promise.reject(new ProtocolError('CLOSED', 'BoundaryClient socket was explicitly closed'));
    }
    if (this.isConnected()) return Promise.resolve();
    if (this.connecting) return this.connecting;

    const epoch = this.connectEpoch;
    let settled = false;
    const p = new Promise<void>((resolve, reject) => {
      let sock: net.Socket;
      try {
        assertRuntimeResource(this.socketPath, 'socket', 'client');
        sock = net.createConnection(this.socketPath);
      } catch (err) {
        settled = true;
        reject(err);
        return;
      }
      sock.setEncoding('utf8');
      this.connectingSocket = sock;
      this.rejectConnecting = reject;

      const clearConnecting = () => {
        settled = true;
        if (this.connectingSocket === sock) this.connectingSocket = null;
        if (this.rejectConnecting === reject) this.rejectConnecting = null;
        if (this.connectEpoch === epoch && this.connecting === p) this.connecting = null;
      };

      const onError = (err: Error) => {
        sock.removeListener('connect', onConnect);
        sock.removeListener('close', onClose);
        clearConnecting();
        if (!sock.destroyed) sock.destroy();
        if (this.explicitlyClosed || this.connectEpoch !== epoch) {
          reject(new ProtocolError('CLOSED', 'BoundaryClient closed'));
          return;
        }
        reject(err);
      };
      const onClose = () => {
        sock.removeListener('connect', onConnect);
        sock.removeListener('error', onError);
        clearConnecting();
        reject(new ProtocolError('CLOSED', 'BoundaryClient closed'));
      };
      const onConnect = () => {
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
        clearConnecting();
        if (this.explicitlyClosed || this.connectEpoch !== epoch) {
          if (!sock.destroyed) sock.destroy();
          reject(new ProtocolError('CLOSED', 'BoundaryClient closed'));
          return;
        }
        this.attach(sock);
        resolve();
      };
      sock.once('error', onError);
      sock.once('close', onClose);
      sock.once('connect', onConnect);
    });
    if (!settled && this.connectEpoch === epoch && !this.explicitlyClosed) {
      this.connecting = p;
    }
    return p;
  }

  async connect(): Promise<void> {
    this.explicitlyClosed = false;
    await this.connectInternal();
  }

  async ensureConnected(maxAttempts = 3, retryMs = 150): Promise<void> {
    if (this.explicitlyClosed) {
      throw new ProtocolError('CLOSED', 'BoundaryClient socket was explicitly closed');
    }
    if (this.isConnected()) return;
    let lastErr: unknown;
    for (let i = 0; i < maxAttempts; i += 1) {
      if (this.explicitlyClosed) {
        throw new ProtocolError('CLOSED', 'BoundaryClient socket was explicitly closed');
      }
      try {
        await this.connectInternal();
        return;
      } catch (err) {
        lastErr = err;
        if (this.explicitlyClosed) {
          throw new ProtocolError('CLOSED', 'BoundaryClient socket was explicitly closed');
        }
        if (i + 1 < maxAttempts) {
          await new Promise((r) => setTimeout(r, retryMs));
        }
      }
    }
    throw new ProtocolError(
      'CLOSED',
      lastErr instanceof Error ? lastErr.message : 'BoundaryClient failed to reconnect',
    );
  }

  onNotify(handler: NotifyHandler): () => void {
    this.notifyHandlers.add(handler);
    return () => {
      this.notifyHandlers.delete(handler);
    };
  }

  onDisconnect(handler: DisconnectHandler): () => void {
    this.disconnectHandlers.add(handler);
    return () => {
      this.disconnectHandlers.delete(handler);
    };
  }

  ping(): Promise<{ ts: number; seq: number }> {
    return this.request<{ ts: number; seq: number }>({ op: 'ping' });
  }

  acquireTurn(
    actorId: string,
    turnId: string,
    opts?: {
      inboxSeqs?: number[];
      maxInboxBatch?: number;
      maxAttempts?: number;
      timeoutMs?: number;
    },
  ): Promise<AcquireTurnResult> {
    const timeoutMs = resolvePositiveFiniteTimeoutMs(opts?.timeoutMs, this.acquireTurnTimeoutMs);
    return this.request<AcquireTurnResult>(
      {
        op: 'turn.acquire',
        actorId,
        turnId,
        ...(opts?.inboxSeqs !== undefined ? { inboxSeqs: opts.inboxSeqs } : {}),
        ...(opts?.maxInboxBatch !== undefined ? { maxInboxBatch: opts.maxInboxBatch } : {}),
        ...(opts?.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
      },
      { timeoutMs },
    );
  }

  releaseTurn(
    actorId: string,
    turnId?: string,
    leaseEpoch?: number,
    opts?: { outcome?: 'released' | 'failed' | 'interrupted'; failureReason?: string; timeoutMs?: number;
      stoppedApiHistory?: Extract<KernelRequest, { op: 'turn.release' }>['stoppedApiHistory'] },
  ): Promise<ReleaseTurnResult> {
    const timeoutMs = resolvePositiveFiniteTimeoutMs(
      opts?.timeoutMs,
      DEFAULT_RELEASE_TURN_RPC_TIMEOUT_MS,
    );
    return this.request<ReleaseTurnResult>(
      {
        op: 'turn.release',
        actorId,
        ...(turnId !== undefined ? { turnId } : {}),
        ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
        ...(opts?.outcome !== undefined ? { outcome: opts.outcome } : {}),
        ...(opts?.failureReason !== undefined ? { failureReason: opts.failureReason } : {}),
        ...(opts?.stoppedApiHistory ? { stoppedApiHistory: opts.stoppedApiHistory } : {}),
      },
      { timeoutMs },
    );
  }

  async confirmCompactHint(actorId: string, messageId: string, inputId: string): Promise<void> {
    // Late ACKs can outlive the turn-owned socket. Isolate the timeout from
    // any shared transport that may already be running a different turn.
    const client = new BoundaryClient(this.socketPath, { authToken: this.authToken });
    const deadline = setTimeout(() => void client.close(), 2_000);
    deadline.unref();
    try {
      await client.connect();
      await client.request({ op: 'compact.hint_ack', actorId, messageId, inputId });
    } finally {
      clearTimeout(deadline);
      await client.close();
    }
  }

  async commitCompact(compact: CompactCommitInput): Promise<{
    watermarkPos: number;
    activeWatermarkPos?: number;
    compactNoteId: string;
    seq: number;
    contextGeneration?: number;
  }> {
    try {
      return await this.request<{
        watermarkPos: number;
        activeWatermarkPos?: number;
        compactNoteId: string;
        seq: number;
        contextGeneration?: number;
      }>({ op: 'compact.commit', compact });
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'STALE') {
        const d = (err.data ?? {}) as {
          actorId?: string;
          expectedSyncSeq?: number;
          latestSyncSeq?: number;
          conflictClass?: BoundaryStaleConflictClass;
          expectedContextGeneration?: number;
          latestContextGeneration?: number;
          expectedViewWatermark?: number;
          latestViewWatermark?: number;
          latestCompactId?: string | null;
        };
        throw new BoundaryStale(
          d.actorId ?? compact.actorId,
          d.expectedSyncSeq ?? 0,
          d.latestSyncSeq ?? 0,
          err.message,
          {
            conflictClass: d.conflictClass ?? 'context_generation_changed',
            expectedContextGeneration: d.expectedContextGeneration ?? compact.expectedContextGeneration,
            latestContextGeneration: d.latestContextGeneration,
            expectedViewWatermark: d.expectedViewWatermark,
            latestViewWatermark: d.latestViewWatermark,
            latestCompactId: d.latestCompactId,
          },
        );
      }
      throw err;
    }
  }

  reserveBudget(
    actorId: string,
    reservationId: string,
    amountCents: number,
  ): Promise<ReserveResult> {
    return this.request<ReserveResult>({
      op: 'budget.reserve',
      actorId,
      reservationId,
      amountCents,
    });
  }

  releaseBudget(reservationId: string): Promise<ReleaseResult> {
    return this.request<ReleaseResult>({
      op: 'budget.release',
      reservationId,
    });
  }

  async commitBoundary(boundary: BoundaryRequest): Promise<BoundaryCommitReply> {
    try {
      return await this.request<BoundaryCommitReply>({
        op: 'boundary.commit',
        boundary,
      });
    } catch (error) {
      if (error instanceof ProtocolError && error.code === 'STALE') {
        const d = (error.data ?? {}) as {
          actorId?: string;
          expectedSyncSeq?: number;
          latestSyncSeq?: number;
          conflictClass?: BoundaryStaleConflictClass;
          expectedContextGeneration?: number;
          latestContextGeneration?: number;
          expectedViewWatermark?: number;
          latestViewWatermark?: number;
          latestCompactId?: string | null;
        };
        throw new BoundaryStale(
          d.actorId ?? boundary.actorId,
          d.expectedSyncSeq ?? boundary.expectedSyncSeq ?? 0,
          d.latestSyncSeq ?? 0,
          error.message,
          {
            conflictClass: d.conflictClass,
            expectedContextGeneration: d.expectedContextGeneration ?? boundary.expectedContextGeneration,
            latestContextGeneration: d.latestContextGeneration,
            expectedViewWatermark: d.expectedViewWatermark ?? boundary.expectedViewWatermark,
            latestViewWatermark: d.latestViewWatermark,
            latestCompactId: d.latestCompactId,
          },
        );
      }
      throw error;
    }
  }

  upsertActor(actor: ActorUpsertInput): Promise<{ id: string; seq: number }> {
    return this.request<{ id: string; seq: number }>({ op: 'actor.upsert', actor });
  }

  postInbox(message: InboxPostInput): Promise<{ inboxSeq: number; syncSeq: number }> {
    return this.request<{ inboxSeq: number; syncSeq: number }>({ op: 'inbox.post', message });
  }

  createIssue(issue: IssueCreateInput): Promise<{ id: string; seq: number }> {
    return this.request<{ id: string; seq: number }>({ op: 'issue.create', issue });
  }

  updateIssue(issue: IssueUpdateInput): Promise<{ id: string; seq: number }> {
    return this.request<{ id: string; seq: number }>({ op: 'issue.update', issue });
  }

  interruptActor(
    actorId: string,
    reason?: string,
  ): Promise<{ interrupted: boolean; turnId?: string; reason?: string }> {
    return this.request<{ interrupted: boolean; turnId?: string; reason?: string }>({
      op: 'actor.interrupt',
      actorId,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  haltEngine(input: {
    engine: string;
    reason: string;
    errorCode?: string;
    trippedByActor?: string;
  }): Promise<BoundaryEngineHaltReply> {
    return this.request<BoundaryEngineHaltReply>({
      op: 'engine.halt',
      engine: input.engine,
      reason: input.reason,
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
      ...(input.trippedByActor !== undefined ? { trippedByActor: input.trippedByActor } : {}),
    });
  }

  getEngineStatus(engine: string): Promise<EngineHealthRecord>;
  getEngineStatus(): Promise<{ engines: EngineHealthRecord[] }>;
  getEngineStatus(
    engine?: string,
  ): Promise<EngineHealthRecord | { engines: EngineHealthRecord[] }> {
    return this.request<EngineHealthRecord | { engines: EngineHealthRecord[] }>({
      op: 'engine.status',
      ...(engine !== undefined ? { engine } : {}),
    });
  }

  resetEngine(engine: string, reason?: string): Promise<BoundaryEngineResetReply> {
    return this.request<BoundaryEngineResetReply>({
      op: 'engine.reset',
      engine,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  recordReleaseTurnOutcome(
    outcome: ReleaseTurnOutcomeInput,
  ): Promise<{ id: number; releaseSha: string; settledAt: number }> {
    return this.request<{ id: number; releaseSha: string; settledAt: number }>({
      op: 'release.record_turn_outcome',
      outcome,
    });
  }

  queryReleaseTurnOutcomes(
    query?: ReleaseTurnOutcomeQuery,
  ): Promise<ReleaseTurnOutcomeQueryResult> {
    return this.request<ReleaseTurnOutcomeQueryResult>({
      op: 'release.query_turn_outcomes',
      ...(query ? { query } : {}),
    });
  }

  /**
   * Best-effort non-blocking fire-and-forget ephemeral live event publish.
   * Never throws, never awaits a response, and drops silently under backpressure or closed socket.
   */
  publishLive(event: LiveEvent): void {
    const sock = this.socket;
    if (!sock || sock.destroyed || !sock.writable) return;
    if ((sock.writableLength ?? 0) >= MAX_LIVE_WRITE_BUFFER_BYTES) return;
    try {
      const liveFrame = this.authToken
        ? { op: 'live.publish', id: '', event, authToken: this.authToken }
        : { op: 'live.publish', id: '', event };
      sock.write(`${JSON.stringify(liveFrame)}\n`, () => {
        // Ignore write errors on best-effort live events
      });
    } catch {
      // Never fail or slow down a turn on ephemeral live publish errors
    }
  }

  async request<T = unknown>(
    payload: KernelRequestPayload,
    opts?: BoundaryRequestOptions,
  ): Promise<T> {
    if (!this.isConnected()) {
      if (this.explicitlyClosed) {
        throw new ProtocolError('CLOSED', 'BoundaryClient socket is not connected');
      }
      await this.ensureConnected();
    }
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      throw new ProtocolError('CLOSED', 'BoundaryClient socket is not connected');
    }
    const id = `r${this.nextId++}`;
    this.sent.set(payload.op, (this.sent.get(payload.op) ?? 0) + 1);
    const frame = JSON.stringify(
      this.authToken ? { ...payload, id, authToken: this.authToken } : { ...payload, id },
    );
    const defaultTimeoutForOp =
      payload.op === 'turn.acquire'
        ? this.acquireTurnTimeoutMs
        : payload.op === 'turn.release'
          ? DEFAULT_RELEASE_TURN_RPC_TIMEOUT_MS
          : this.defaultTimeoutMs;
    const timeoutMs = resolvePositiveFiniteTimeoutMs(opts?.timeoutMs, defaultTimeoutForOp);
    return new Promise<T>((resolve, reject) => {
      const entry: {
        sock: net.Socket;
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
        timer?: ReturnType<typeof setTimeout>;
      } = {
        sock,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      const timer = setTimeout(() => {
        const current = this.pending.get(id);
        if (current !== entry) return;
        this.pending.delete(id);
        entry.timer = undefined;
        const timeoutErr = new ProtocolError(
          'RPC_TIMEOUT',
          `BoundaryClient request ${payload.op} (${id}) timed out after ${timeoutMs}ms`,
          { op: payload.op, id, timeoutMs },
        );
        entry.reject(timeoutErr);
        // A timed-out RPC has an unknown outcome.  Keep late frames from being
        // matched to a subsequent request by fencing the entire UDS session.
        this.forceDisconnectSocket(sock, timeoutErr.message);
      }, timeoutMs);
      timer.unref?.();
      entry.timer = timer;
      this.pending.set(id, entry);
      sock.write(`${frame}\n`, (err) => {
        if (err) {
          if (this.socket === sock) this.socket = null;
          sock.destroy();
          const current = this.pending.get(id);
          if (current && current.sock === sock) {
            if (current.timer !== undefined) {
              clearTimeout(current.timer);
              current.timer = undefined;
            }
            this.pending.delete(id);
            current.reject(new ProtocolError('CLOSED', err.message));
          }
        }
      });
    });
  }

  private forceDisconnectSocket(sock: net.Socket, reason: string): void {
    const failAll = this.socketFailers.get(sock);
    if (failAll) {
      failAll(reason);
    } else if (this.socket === sock) {
      this.socket = null;
    }
    if (!sock.destroyed) {
      sock.destroy();
    }
  }

  private failAllPending(reason: string): void {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      this.pending.delete(id);
      entry.reject(new ProtocolError('CLOSED', reason));
    }
  }

  async close(): Promise<void> {
    this.explicitlyClosed = true;
    this.connectEpoch += 1;
    const sock = this.socket;
    const connectingSock = this.connectingSocket;
    const rejectConnecting = this.rejectConnecting;
    this.socket = null;
    this.connecting = null;
    this.connectingSocket = null;
    this.rejectConnecting = null;

    if (sock) {
      this.socketFailers.get(sock)?.('BoundaryClient closed');
    }
    this.failAllPending('BoundaryClient closed');
    if (rejectConnecting) {
      rejectConnecting(new ProtocolError('CLOSED', 'BoundaryClient closed'));
    }

    const closePromises: Array<Promise<void>> = [];
    if (connectingSock && connectingSock !== sock && !connectingSock.destroyed) {
      closePromises.push(
        new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(forceTimer);
            resolve();
          };
          const forceTimer = setTimeout(finish, CLOSE_FORCE_DESTROY_MS);
          forceTimer.unref?.();
          connectingSock.once('close', finish);
          connectingSock.on('error', () => {});
          connectingSock.destroy();
        }),
      );
    }
    if (sock && !sock.destroyed) {
      closePromises.push(
        new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(forceTimer);
            resolve();
          };
          const forceTimer = setTimeout(() => {
            if (!sock.destroyed) {
              sock.destroy();
            } else {
              finish();
            }
          }, CLOSE_FORCE_DESTROY_MS);
          forceTimer.unref?.();
          sock.once('close', finish);
          try {
            sock.end();
          } catch {
            if (!sock.destroyed) sock.destroy();
            else finish();
          }
        }),
      );
    }
    if (closePromises.length > 0) {
      await Promise.all(closePromises);
    }
  }

  private attach(sock: net.Socket): void {
    this.socket = sock;
    let failed = false;
    const failAll = (reason: string, errorCode = 'CLOSED') => {
      if (failed) return;
      failed = true;
      if (this.socket === sock) this.socket = null;
      for (const [id, entry] of this.pending.entries()) {
        if (entry.sock !== sock) continue;
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        this.pending.delete(id);
        entry.reject(new ProtocolError(errorCode, reason));
      }
      if (!this.explicitlyClosed) {
        for (const handler of [...this.disconnectHandlers]) {
          try {
            handler(reason);
          } catch {
            // Isolate disconnect listener errors from socket teardown
          }
        }
      }
    };
    const onChunk = createNdjsonChunkHandler({
      onLine: (line) => this.handleLine(line),
      isStopped: () => failed,
      limit: {
        maxFrameBytes: this.maxFrameBytes,
        onOversized: () => {
          failAll(
            `BoundaryClient NDJSON frame exceeded max size (${this.maxFrameBytes} bytes)`,
            'FRAME_TOO_LARGE',
          );
          if (!sock.destroyed) sock.destroy();
        },
      },
    });
    sock.on('data', (chunk: string) => {
      if (failed) return;
      if (chunk.length >= SLICE_DETACH_MIN_PARENT_CHARS) {
        const lastNl = chunk.lastIndexOf('\n');
        if (lastNl !== -1 && lastNl + 1 < chunk.length) {
          const tailLen = chunk.length - (lastNl + 1);
          if (
            (lastNl >= SLICE_DETACH_MIN_PARENT_CHARS || tailLen <= SLICE_DETACH_MIN_PARENT_CHARS) &&
            tailLen <= this.maxFrameBytes
          ) {
            onChunk(chunk.slice(0, lastNl + 1));
            if (!failed) {
              // Flatten trailing partial frame via UTF-8 round-trip so V8 SlicedString never pins multi-MB parent chunk.
              const detachedTail = Buffer.from(chunk.slice(lastNl + 1), 'utf8').toString('utf8');
              onChunk(detachedTail);
            }
            return;
          }
        }
      }
      onChunk(chunk);
    });
    this.socketFailers.set(sock, (reason) => failAll(reason));
    sock.on('error', (err) => failAll(err.message));
    sock.on('close', () => failAll('BoundaryClient socket closed'));
  }

  private handleLine(line: string): void {
    let parsed: KernelResponse | (KernelNotify & Record<string, unknown>);
    try {
      parsed = JSON.parse(line) as KernelResponse | (KernelNotify & Record<string, unknown>);
    } catch {
      return;
    }
    if ('event' in parsed && !('id' in parsed)) {
      for (const handler of this.notifyHandlers) handler(parsed);
      return;
    }
    const resp = parsed as KernelResponse;
    const waiter = this.pending.get(resp.id);
    if (!waiter) return;
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
    }
    this.pending.delete(resp.id);
    if (resp.ok) {
      waiter.resolve(resp.data);
    } else {
      waiter.reject(
        new ProtocolError(
          resp.error?.code ?? 'KERNEL_ERROR',
          resp.error?.message ?? 'Kernel request failed',
          resp.error?.data,
        ),
      );
    }
  }
}

const ISSUE_ID_RE = /^I\d+$/i;
const ISSUE_SCOPED_INBOX_KINDS = new Set(['issue_say', 'issue.approved', 'issue.rejected']);

export interface TurnIssueInboxCandidate {
  kind?: string;
  refId?: string | null;
  readUrgency?: string | null;
  payload?: Record<string, unknown> | null;
}

export interface TurnMainInputInboxCandidate extends TurnIssueInboxCandidate {
  seq?: number | null;
  senderId?: string | null;
}

function extractInboxItemIssueId(item: TurnIssueInboxCandidate): string | null {
  const payloadIssue =
    item.payload && typeof item.payload.issueId === 'string' && ISSUE_ID_RE.test(item.payload.issueId.trim())
      ? item.payload.issueId.trim().toUpperCase()
      : null;
  if (payloadIssue) return payloadIssue;
  if (typeof item.refId === 'string' && ISSUE_ID_RE.test(item.refId.trim())) {
    return item.refId.trim().toUpperCase();
  }
  return null;
}

/** Keep each direct Owner thread separate even when one turn claims several conversations. */
export function groupOwnerThreads<T extends TurnMainInputInboxCandidate>(items: readonly T[]): Map<string | null, T[]> {
  const threads = new Map<string | null, T[]>();
  for (const item of items) {
    if (item.payload?.cc === true || !isOwnerInboxMessage(item)) continue;
    const issueId = extractInboxItemIssueId(item);
    const group = threads.get(issueId);
    if (group) group.push(item);
    else threads.set(issueId, [item]);
  }
  return threads;
}

/**
 * Derive the single issue scope (`Ixxxx`) for a turn from the inbox items that triggered it.
 * - Ignores passive FYI CC copies (`payload.cc === true`).
 * - Prefers waking items (`readUrgency !== 'next'`) over passive piggybacked items.
 * - Returns `Ixxxx` iff every candidate item resolves to the exact same issue ID; otherwise `null` (main chat).
 */
export function turnIssueIds(peekedInbox: readonly TurnIssueInboxCandidate[]): Set<string> {
  const ids = new Set<string>();
  for (const item of peekedInbox) {
    if (item.payload?.cc === true) continue;
    const id = extractInboxItemIssueId(item);
    if (id) ids.add(id);
    if (Array.isArray(item.payload?.issueIds)) {
      for (const value of item.payload.issueIds) {
        if (typeof value === 'string' && ISSUE_ID_RE.test(value.trim())) ids.add(value.trim().toUpperCase());
      }
    }
  }
  return ids;
}

export function resolveTurnIssueId(peekedInbox: readonly TurnIssueInboxCandidate[]): string | null {
  const nonCc = peekedInbox.filter((item) => item.payload?.cc !== true);
  if (nonCc.length === 0) return null;
  const waking = nonCc.filter((item) => item.readUrgency !== 'next');
  const candidates = waking.length > 0 ? waking : nonCc;

  if (turnIssueIds(candidates).size > 1) return null;
  let resolved: string | null = null;
  for (const item of candidates) {
    const issueId = extractInboxItemIssueId(item);
    if (!issueId) return null;
    if (resolved === null) {
      resolved = issueId;
    } else if (resolved !== issueId) {
      return null;
    }
  }
  return resolved;
}

export const INTERNAL_WORKLOG_META = Object.freeze({
  internal: true,
  channel: 'worklog',
} as const);

function shallowMetaEqual(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Derive the live-stream issue scope (`Ixxxx`) strictly so coordinator turns draining
 * mixed batches (e.g. a worker completion with `refId=null` + an Owner `issue_say`) do
 * NOT stamp the entire turn with a single issue ID. Falls back to `actor.issueId` only
 * when the actor itself is a single-issue worker.
 */
export function resolveLiveTurnIssueId(opts: {
  actor?: { kind?: string | null; issueId?: string | null } | null;
  peekedInbox: readonly TurnIssueInboxCandidate[];
}): string | null {
  const fromStrictInbox = resolveTurnIssueId(opts.peekedInbox);
  if (fromStrictInbox) return fromStrictInbox;
  if (turnIssueIds(opts.peekedInbox).size) return null;
  if (
    opts.actor?.kind === 'worker' &&
    typeof opts.actor.issueId === 'string' &&
    ISSUE_ID_RE.test(opts.actor.issueId.trim())
  ) {
    return opts.actor.issueId.trim().toUpperCase();
  }
  return null;
}

function normalizeMainInputSeq(seq: number | null | undefined): number | undefined {
  if (typeof seq !== 'number' || !Number.isFinite(seq) || seq <= 0) return undefined;
  return Math.floor(seq);
}

/**
 * Derive the latest main-chat Owner input inbox `seq` from a turn's claimed inbox batch.
 * Excludes passive CC copies (`payload.cc === true`), non-Owner/synthetic messages
 * (`isOwnerInboxMessage`), issue-scoped `payload.issueId`, issue `refId`, and issue kinds.
 */
export function resolveLiveTurnMainInputSeq(
  peekedInbox: readonly TurnMainInputInboxCandidate[],
): number | undefined {
  let latestSeq: number | undefined;
  for (const item of peekedInbox) {
    if (item.payload?.cc === true) continue;
    if (!isOwnerInboxMessage({ senderId: item.senderId, kind: item.kind })) continue;
    const normKind = typeof item.kind === 'string' ? item.kind.trim().toLowerCase() : '';
    if (normKind && ISSUE_SCOPED_INBOX_KINDS.has(normKind)) continue;
    if (typeof item.payload?.issueId === 'string' && item.payload.issueId.trim().length > 0) continue;
    if (extractInboxItemIssueId(item) !== null) continue;
    const seq = normalizeMainInputSeq(item.seq);
    if (seq !== undefined && (latestSeq === undefined || seq > latestSeq)) {
      latestSeq = seq;
    }
  }
  return latestSeq;
}

export class LiveEventPublisher {
  private readonly client: BoundaryClient;
  private readonly actorId: string;
  private readonly turnId: string;
  private readonly coalesceMs: number;
  private issueId: string | null;
  private issueIds: readonly string[] = [];
  private mainInputSeq: number | undefined;
  private pendingKind: 'thinking' | 'token' | 'tool_stdout' | null = null;
  private pendingText = '';
  private pendingMeta: Record<string, unknown> | undefined = undefined;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private microtaskScheduled = false;
  private lastFlushAt = 0;
  private lastFlushKind: 'thinking' | 'token' | 'tool_stdout' | null = null;

  constructor(
    client: BoundaryClient,
    actorId: string,
    turnId: string,
    coalesceMs = 16,
    issueId: string | null = null,
    mainInputSeq?: number,
  ) {
    this.client = client;
    this.actorId = actorId;
    this.turnId = turnId;
    this.coalesceMs = coalesceMs;
    this.issueId = issueId;
    this.mainInputSeq = normalizeMainInputSeq(mainInputSeq);
  }

  setIssueId(issueId: string | null): void {
    this.issueId = issueId;
  }

  getIssueId(): string | null {
    return this.issueId;
  }

  setMainInputSeq(mainInputSeq: number | undefined): void {
    this.mainInputSeq = normalizeMainInputSeq(mainInputSeq);
  }

  getMainInputSeq(): number | undefined {
    return this.mainInputSeq;
  }

  /** Progress belongs to every direct Owner input. Reply text still has one destination. */
  publishRunning(inputs: readonly TurnMainInputInboxCandidate[]): void {
    this.flush();
    const ids = new Set(this.issueIds);
    for (const id of groupOwnerThreads(inputs).keys()) if (id) ids.add(id);
    this.issueIds = [...ids];
    const main = resolveLiveTurnMainInputSeq(inputs);
    if (main && main > (this.mainInputSeq ?? 0)) this.mainInputSeq = main;
    this.emit({ kind: 'status', text: 'running' });
  }

  private withTurnMeta(meta?: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = meta ? { ...meta } : {};
    if (!Object.prototype.hasOwnProperty.call(out, 'issueId')) {
      out.issueId = this.issueId;
    }
    if (this.issueIds.length) out.issueIds = this.issueIds;
    if (
      this.mainInputSeq !== undefined &&
      !Object.prototype.hasOwnProperty.call(out, 'mainInputSeq')
    ) {
      out.mainInputSeq = this.mainInputSeq;
    }
    return out;
  }

  emitDelta(
    kind: 'thinking' | 'token' | 'tool_stdout',
    text: string,
    meta?: Record<string, unknown>,
  ): void {
    if (!text) return;
    if (this.pendingKind && (this.pendingKind !== kind || !shallowMetaEqual(this.pendingMeta, meta))) {
      this.flush();
    }
    this.pendingKind = kind;
    this.pendingText += text;
    this.pendingMeta = meta ? { ...meta } : undefined;
    if (!this.flushTimer && !this.microtaskScheduled) {
      if (this.coalesceMs <= 0) {
        this.flush();
      } else {
        const now = Date.now();
        const elapsed = this.lastFlushAt > 0 ? now - this.lastFlushAt : this.coalesceMs;
        if (this.lastFlushKind !== kind || elapsed >= this.coalesceMs) {
          // Leading-edge flush via microtask: 0ms latency for the first token across async I/O chunks,
          // while still coalescing synchronous bursts emitted within the same JS tick.
          this.microtaskScheduled = true;
          queueMicrotask(() => {
            this.microtaskScheduled = false;
            this.flush();
          });
        } else {
          const delayMs = Math.max(1, this.coalesceMs - elapsed);
          this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            this.flush();
          }, delayMs);
          this.flushTimer.unref?.();
        }
      }
    }
  }

  emit(event: Omit<LiveEvent, 'actorId' | 'turnId' | 'ts'> & { ts?: number }): void {
    this.flush();
    this.client.publishLive({
      actorId: this.actorId,
      turnId: this.turnId,
      ts: event.ts ?? Date.now(),
      ...event,
      meta: this.withTurnMeta(event.meta),
    });
  }

  resetStream(): void {
    // emit() normally flushes pending text. Discard the interrupted attempt first.
    if (this.pendingKind === 'thinking' || this.pendingKind === 'token') this.pendingText = '';
    this.lastFlushAt = 0;
    this.lastFlushKind = null;
    this.emit({ kind: 'status', text: 'stream_reset' });
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.pendingKind || !this.pendingText) {
      this.pendingKind = null;
      this.pendingText = '';
      this.pendingMeta = undefined;
      return;
    }
    const kind = this.pendingKind;
    const text = this.pendingText;
    const meta = this.pendingMeta;
    this.pendingKind = null;
    this.pendingText = '';
    this.pendingMeta = undefined;
    const now = Date.now();
    this.lastFlushAt = now;
    this.lastFlushKind = kind;
    this.client.publishLive({
      actorId: this.actorId,
      turnId: this.turnId,
      kind,
      ts: now,
      text,
      meta: this.withTurnMeta(meta),
    });
  }

  close(): void {
    this.flush();
  }
}

export type {
  ActorUpsertInput,
  BoundaryRequest,
  InboxPostInput,
  IssueCreateInput,
  IssueUpdateInput,
  KernelNotify,
  KernelRequest,
  KernelResponse,
  LiveEvent,
  LiveEventKind,
  WaitRegisterInput,
};
