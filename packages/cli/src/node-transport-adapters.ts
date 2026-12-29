// Pluggable TurnTransportAdapter implementations for `leaf node connect`:
// - LocalFsTurnTransportAdapter (`--mode local`, local-fs via shared HostTurnExecutor)
// - RemoteCasTurnTransportAdapter (`--mode remote-cas`, Mac/Linux Desktop workers via LocalCasBlobStore)

import crypto from 'node:crypto';
import {
  DEFAULT_WORKTREE_LEASE_TTL_MS,
  MIN_WORKTREE_LEASE_TTL_MS,
  type WorktreeLeaseAcquireResponse,
  type WorktreeLeaseHeartbeatResponse,
} from '../../kernel/src/index.ts';
import {
  LocalCasBlobStore,
  formatRemoteCasUploadError,
  type NodeWssClient,
  type NodeCliMode,
  type NodeTransportMode,
  type RemoteBlobSyncAdapter,
  type TurnAssignFrame,
  type TurnExecutionOutcome,
  type TurnProgressFrame,
  type TurnTelemetry,
} from '../../node/src/index.ts';
import { redactSecrets, resolveActorManagedWorktree } from '../../platform/src/index.ts';
import type { HostTurnExecutor } from '../../runner/src/index.ts';

const MAX_LOCAL_WORKTREE_LEASE_HEARTBEAT_MS = 30_000;

export interface LocalFsTurnTransportOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly worktreeLeaseTtlMs?: number;
  readonly worktreeLeaseHeartbeatMs?: number;
}

export interface TurnTransportPrepareResult {
  readonly actorId: string;
  readonly sessionId: string;
  readonly worktreePath?: string;
  readonly model?: string;
  readonly hydratedBlobPaths?: ReadonlyMap<string, string>;
}

export interface TurnTransportAdapter {
  attachClient?(client: NodeWssClient): void;
  readonly mode: NodeCliMode;
  readonly transportMode: NodeTransportMode;
  readonly hostExecutor?: HostTurnExecutor;
  prepareTurn(turn: TurnAssignFrame, signal: AbortSignal): Promise<TurnTransportPrepareResult>;
  executeTurn(
    turn: TurnAssignFrame,
    prepared: TurnTransportPrepareResult,
    signal: AbortSignal,
    hooks?: {
      onProgress?: (status: 'running' | 'streaming', summary?: string, events?: TurnProgressFrame['events'], telemetry?: TurnTelemetry) => void;
      isConnected?: () => boolean;
    },
  ): Promise<TurnExecutionOutcome>;
  finalizeTurn?(
    turn: TurnAssignFrame,
    outcome: TurnExecutionOutcome,
  ): Promise<TurnExecutionOutcome>;
  close(): Promise<void>;
}

export class LocalFsTurnTransportAdapter implements TurnTransportAdapter {
  readonly mode: NodeCliMode = 'local';
  readonly transportMode: NodeTransportMode = 'local-fs';
  readonly hostExecutor: HostTurnExecutor;
  private readonly nodeId: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly worktreeLeaseTtlMs: number;
  private readonly worktreeLeaseHeartbeatMs: number;

  constructor(hostExecutor: HostTurnExecutor, nodeId: string, opts: LocalFsTurnTransportOptions = {}) {
    this.hostExecutor = hostExecutor;
    this.nodeId = nodeId;
    this.env = opts.env ?? process.env;
    this.worktreeLeaseTtlMs = Math.max(
      MIN_WORKTREE_LEASE_TTL_MS,
      Math.floor(opts.worktreeLeaseTtlMs ?? DEFAULT_WORKTREE_LEASE_TTL_MS),
    );
    const defaultHbMs = Math.max(
      50,
      Math.min(Math.floor(this.worktreeLeaseTtlMs / 3), MAX_LOCAL_WORKTREE_LEASE_HEARTBEAT_MS),
    );
    this.worktreeLeaseHeartbeatMs = Math.max(25, Math.floor(opts.worktreeLeaseHeartbeatMs ?? defaultHbMs));
  }

  async prepareTurn(turn: TurnAssignFrame): Promise<TurnTransportPrepareResult> {
    const actorId = turn.actorId?.trim();
    if (!actorId) {
      throw new Error('missing_actor_id: local mode turn.assign requires actorId');
    }
    const sessionId = turn.sessionId?.trim() || `node:${this.nodeId}:${turn.turnId}:e${turn.leaseEpoch}`;
    await this.hostExecutor.ensureConnected();
    return {
      actorId,
      sessionId,
      ...(turn.worktreePath ? { worktreePath: turn.worktreePath } : {}),
      ...(turn.model ? { model: turn.model } : {}),
    };
  }

  private async releaseWorktreeLeaseBestEffort(leaseId: string, leaseEpoch: number): Promise<void> {
    if (!this.hostExecutor.client.isConnected()) return;
    await this.hostExecutor.client
      .request({
        op: 'worktree_lease.release',
        leaseId,
        leaseEpoch,
      })
      .catch(() => {});
  }

  async executeTurn(
    turn: TurnAssignFrame,
    prepared: TurnTransportPrepareResult,
    signal: AbortSignal,
    hooks?: {
      onProgress?: (status: 'running' | 'streaming', summary?: string, events?: TurnProgressFrame['events'], telemetry?: TurnTelemetry) => void;
      isConnected?: () => boolean;
    },
  ): Promise<TurnExecutionOutcome> {
    const startedAt = Date.now();
    let lastProgressAt = 0;

    const preAcquiredLeaseId = turn.worktreeLeaseId?.trim() || undefined;
    let locallyAcquiredLease: { leaseId: string; leaseEpoch: number } | undefined;
    let hbTimer: ReturnType<typeof setInterval> | null = null;
    let hbInFlight = false;
    const turnAbort = new AbortController();
    const onExternalAbort = () => {
      if (!turnAbort.signal.aborted) turnAbort.abort(signal.reason ?? 'turn_cancelled');
    };
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const stopLeaseHeartbeat = () => {
      if (hbTimer) {
        clearInterval(hbTimer);
        hbTimer = null;
      }
      hbInFlight = false;
    };

    try {
      if (!preAcquiredLeaseId) {
        const actorRow = (() => {
          try {
            return this.hostExecutor.store.actors.get(prepared.actorId) ?? null;
          } catch {
            return null;
          }
        })();
        const managedWorktree = resolveActorManagedWorktree(
          {
            workspace: actorRow?.workspace,
            worktreePath: prepared.worktreePath ?? turn.worktreePath,
            workDir: actorRow?.workDir,
            branch: turn.branch,
          },
          this.env,
        );
        if (managedWorktree) {
          const acqRes = await this.hostExecutor.client.request<WorktreeLeaseAcquireResponse>({
            op: 'worktree_lease.acquire',
            leaseId: `wl-${crypto.randomUUID()}`,
            nodeId: this.nodeId,
            actorId: prepared.actorId,
            turnId: turn.turnId,
            worktreePath: managedWorktree.worktreePath,
            ...(managedWorktree.branch ? { branch: managedWorktree.branch } : {}),
            ttlMs: this.worktreeLeaseTtlMs,
          });
          if (!acqRes || acqRes.ok !== true || !acqRes.lease) {
            const denyReason = acqRes && 'reason' in acqRes ? acqRes.reason : 'unknown';
            return {
              outcome: 'error',
              error: `worktree_lease_denied:${denyReason}`,
              telemetry: {
                queueMs: Math.max(0, startedAt - turn.ts),
                exitAttribution: `worktree_lease_denied:${denyReason}`,
              },
            };
          }
          locallyAcquiredLease = {
            leaseId: acqRes.lease.leaseId,
            leaseEpoch: acqRes.lease.leaseEpoch,
          };
          if (turnAbort.signal.aborted) {
            return {
              outcome: 'cancelled',
              error: 'turn_cancelled_before_execute',
              telemetry: {
                queueMs: Math.max(0, startedAt - turn.ts),
                exitAttribution: 'turn_cancelled_before_execute',
              },
            };
          }
          const leased = locallyAcquiredLease;
          hbTimer = setInterval(() => {
            if (turnAbort.signal.aborted || hbInFlight) return;
            if (!this.hostExecutor.client.isConnected()) return;
            // Preserve Kernel `waiting_node` while WSS link to control plane is disconnected.
            if (hooks?.isConnected && !hooks.isConnected()) return;
            hbInFlight = true;
            void this.hostExecutor.client
              .request<WorktreeLeaseHeartbeatResponse>({
                op: 'worktree_lease.heartbeat',
                leaseId: leased.leaseId,
                leaseEpoch: leased.leaseEpoch,
                ttlMs: this.worktreeLeaseTtlMs,
              })
              .then((hbRes) => {
                if (hbRes && hbRes.ok === false) {
                  stopLeaseHeartbeat();
                  if (!turnAbort.signal.aborted) {
                    turnAbort.abort(`worktree_lease_${hbRes.reason}`);
                  }
                }
              })
              .catch(() => {})
              .finally(() => {
                hbInFlight = false;
              });
          }, this.worktreeLeaseHeartbeatMs);
          hbTimer.unref?.();
        }
      }

      hooks?.onProgress?.('running');

      const res = await this.hostExecutor.executeTurn({
        actorId: prepared.actorId,
        sessionId: prepared.sessionId,
        turnId: turn.turnId,
        worktreePath: prepared.worktreePath,
        worktreeLeaseManaged: true,
        model: prepared.model,
        ...(turn.requiredCapabilities ? { assignedCapabilities: turn.requiredCapabilities } : {}),
        ...(turn.sandboxMode ? { sandboxMode: turn.sandboxMode } : {}),
        ...(turn.timeoutMs !== undefined ? { timeoutMs: turn.timeoutMs } : {}),
        ...(turn.goals !== undefined ? { goals: turn.goals } : {}),
        externalSignal: turnAbort.signal,
        onEvent: (ev) => {
          const now = Date.now();
          if (now - lastProgressAt < 500) return;
          if (ev.type === 'text_delta' || ev.type === 'thinking_delta' || ev.type === 'tool_call_delta' || ev.type === 'usage') {
            lastProgressAt = now;
            hooks?.onProgress?.('streaming');
          }
        },
      });

      const summary = res.summary;
      const queueMs = Math.max(0, startedAt - turn.ts);
      const telemetry = {
        queueMs,
        exitAttribution: summary.reason || summary.status,
      };

      if (turnAbort.signal.aborted || summary.status === 'interrupted') {
        const abortReason = typeof turnAbort.signal.reason === 'string' ? turnAbort.signal.reason : undefined;
        const reason = summary.reason || abortReason;
        return {
          outcome: 'cancelled',
          ...(reason ? { error: redactSecrets(reason) } : {}),
          telemetry,
        };
      }

      if (summary.status === 'busy') return { outcome: 'busy', telemetry };

      if (summary.status === 'completed' || summary.status === 'idle') {
        const outputSha256 =
          typeof summary.finalReplyText === 'string' && summary.finalReplyText.length > 0
            ? crypto.createHash('sha256').update(summary.finalReplyText, 'utf8').digest('hex')
            : undefined;
        return {
          outcome: 'ok',
          ...(outputSha256 ? { outputSha256 } : {}),
          telemetry,
        };
      }

      return {
        outcome: 'error',
        error: redactSecrets(summary.reason || `turn_${summary.status}`),
        telemetry,
      };
    } finally {
      stopLeaseHeartbeat();
      signal.removeEventListener('abort', onExternalAbort);
      // Control-plane pre-acquired leases (`preAcquiredLeaseId`) are exclusively owned and
      // epoch-fenced by GatewayNodeTurnDispatcher; only release locally acquired fallback leases.
      if (locallyAcquiredLease) {
        await this.releaseWorktreeLeaseBestEffort(locallyAcquiredLease.leaseId, locallyAcquiredLease.leaseEpoch);
      }
    }
  }

  async close(): Promise<void> {
    await this.hostExecutor.close();
  }
}

export interface RemoteCasTurnTransportOptions {
  readonly blobStore: LocalCasBlobStore;
  readonly remoteSync?: RemoteBlobSyncAdapter;
  readonly nodeId: string;
  readonly executeRemoteTurn?: (
    turn: TurnAssignFrame,
    prepared: TurnTransportPrepareResult,
    signal: AbortSignal,
    blobStore: LocalCasBlobStore,
    hooks?: {
      deferUpload?: boolean;
      onProgress?: (status: 'running' | 'streaming', summary?: string, events?: TurnProgressFrame['events'], telemetry?: TurnTelemetry) => void;
      isConnected?: () => boolean;
    },
  ) => Promise<TurnExecutionOutcome>;
}

/**
 * Pluggable remote-cas TurnTransportAdapter reserved for remote Mac/Linux Desktop nodes.
 * Hydrates `blobRefs` through `LocalCasBlobStore` (and optional `RemoteBlobSyncAdapter`) before
 * delegating turn execution to a local desktop runtime handler.
 */
export class RemoteCasTurnTransportAdapter implements TurnTransportAdapter {
  readonly mode: NodeCliMode = 'remote-cas';
  readonly transportMode: NodeTransportMode = 'remote-cas';
  readonly blobStore: LocalCasBlobStore;
  private readonly remoteSync?: RemoteBlobSyncAdapter;
  private readonly nodeId: string;
  private readonly executeRemoteTurn?: RemoteCasTurnTransportOptions['executeRemoteTurn'];

  constructor(opts: RemoteCasTurnTransportOptions) {
    this.blobStore = opts.blobStore;
    this.remoteSync = opts.remoteSync;
    this.nodeId = opts.nodeId;
    this.executeRemoteTurn = opts.executeRemoteTurn;
  }

  async prepareTurn(turn: TurnAssignFrame, signal: AbortSignal): Promise<TurnTransportPrepareResult> {
    if (signal.aborted) throw new Error('turn_cancelled_before_prepare');
    const hydrated = new Map<string, string>();
    const toHydrate: string[] = [];
    if (turn.inputManifestSha256) toHydrate.push(turn.inputManifestSha256);
    for (const sha of turn.blobRefs ?? []) {
      if (!toHydrate.includes(sha)) toHydrate.push(sha);
    }
    const localPaths = new Map<string, string>();
    const missingShas: string[] = [];
    for (const sha of toHydrate) {
      if (signal.aborted) throw new Error('turn_cancelled_during_blob_hydrate');
      const localPath = this.blobStore.getLocalPath(sha);
      if (localPath) {
        this.blobStore.touch(sha);
        localPaths.set(sha, localPath);
      } else {
        missingShas.push(sha);
      }
    }
    let fetchedMap: Awaited<ReturnType<LocalCasBlobStore['hydrateMany']>> | undefined;
    if (missingShas.length > 0) {
      if (signal.aborted) throw new Error('turn_cancelled_during_blob_hydrate');
      try {
        fetchedMap = await this.blobStore.hydrateMany(missingShas, { signal });
      } catch (err) {
        if (signal.aborted) throw new Error('turn_cancelled_during_blob_hydrate', { cause: err });
        throw err;
      }
      if (signal.aborted) throw new Error('turn_cancelled_during_blob_hydrate');
    }
    for (const sha of toHydrate) {
      const localPath = localPaths.get(sha);
      if (localPath) {
        hydrated.set(sha, localPath);
        continue;
      }
      const fetched = fetchedMap?.get(sha);
      if (!fetched) {
        throw new Error(`remote_cas_blob_missing:${sha}`);
      }
      hydrated.set(sha, fetched.localPath);
    }
    return {
      actorId: turn.actorId?.trim() || `remote:${turn.turnId}`,
      sessionId: turn.sessionId?.trim() || `node:${this.nodeId}:${turn.turnId}:e${turn.leaseEpoch}`,
      ...(turn.worktreePath ? { worktreePath: turn.worktreePath } : {}),
      ...(turn.model ? { model: turn.model } : {}),
      hydratedBlobPaths: hydrated,
    };
  }

  async executeTurn(
    turn: TurnAssignFrame,
    prepared: TurnTransportPrepareResult,
    signal: AbortSignal,
    hooks?: {
      onProgress?: (status: 'running' | 'streaming', summary?: string, events?: TurnProgressFrame['events'], telemetry?: TurnTelemetry) => void;
      isConnected?: () => boolean;
    },
  ): Promise<TurnExecutionOutcome> {
    if (!this.executeRemoteTurn) {
      return {
        outcome: 'error',
        error: 'remote_cas_executor_not_configured: pass executeRemoteTurn or custom TurnTransportAdapter',
      };
    }
    return this.executeRemoteTurn(turn, prepared, signal, this.blobStore, { ...hooks, deferUpload: this.clientUploads && !!this.remoteSync });
  }

  private clientUploads = false;

  attachClient(client: NodeWssClient): void {
    client.enableCompletionRecovery(
      this.blobStore.rootDir,
      this.remoteSync ? (sha, opts) => this.blobStore.syncToRemote(sha, undefined, opts) : undefined,
      this.remoteSync ? { probeMissing: (digests) => this.blobStore.probeMissingRemote(digests) } : undefined,
    );
    this.clientUploads = true;
  }

  async finalizeTurn(
    _turn: TurnAssignFrame,
    outcome: TurnExecutionOutcome,
  ): Promise<TurnExecutionOutcome> {
    if (!this.clientUploads && outcome.outputSha256 && this.remoteSync) {
      try {
        if (!await this.blobStore.syncToRemote(outcome.outputSha256)) throw new Error('remote_sync_unavailable');
      } catch (cause) {
        return { outcome: 'error', error: formatRemoteCasUploadError('output', outcome.outputSha256, cause) };
      }
    }
    return outcome;
  }

  async close(): Promise<void> {
    // LocalCasBlobStore is stateless on disk; nothing to tear down.
  }
}
