/**
 * Disk identity reconciliation, local CLI/Desktop lease ownership arbitration,
 * graceful `local_identity_handoff` drain, and bounded shutdown drain helpers.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  IdentityFileWatcher,
  identityFingerprint,
  loadRemoteNodeIdentity,
  type LeafNodeClient,
  type PersistedRemoteNodeIdentity,
} from '../../../../packages/node/src/index.ts';
import type {
  ChildNodeConnectionState,
  ChildNodeConnectionStatus,
} from '../../../../packages/platform/src/desktop-contracts/contracts.ts';
import {
  DesktopIdentityLease,
  validatePinnedIdentity,
  type ClientAuthSpec,
} from '../node-wss-identity.ts';
import {
  DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS,
  type DesktopNodeWssSupervisorCloseOptions,
  type DesktopNodeWssSupervisorOptions,
  type LeaseOwner,
} from './types.ts';

/**
 * Sends a bounded stop-accepting `'draining'` heartbeat and waits up to `drainGraceMs`
 * (clamped by optional `maxDrainBudgetMs`) for in-flight turns and pending completions to flush.
 */
export async function drainClientForClose(
  active: LeafNodeClient,
  reason: string,
  drainGraceMs: number,
  closeOpts?: DesktopNodeWssSupervisorCloseOptions,
): Promise<void> {
  if (!active.isConnected()) return;
  active.setDraining(true, reason);
  const isRevoked = reason.toLowerCase().includes('credential_revoked');
  const hasExplicitBudget =
    closeOpts?.maxDrainBudgetMs !== undefined && Number.isFinite(closeOpts.maxDrainBudgetMs);
  const overallDeadline = hasExplicitBudget
    ? Date.now() + Math.max(0, Math.floor(closeOpts!.maxDrainBudgetMs!))
    : null;
  const baseHbTimeoutMs = isRevoked
    ? 250
    : Math.min(DEFAULT_WSS_DRAIN_HEARTBEAT_MAX_MS, Math.max(250, drainGraceMs));
  const hbTimeoutMs =
    overallDeadline !== null
      ? Math.max(0, Math.min(baseHbTimeoutMs, overallDeadline - Date.now()))
      : baseHbTimeoutMs;
  if (hbTimeoutMs > 0) {
    await active.sendHeartbeatNow('draining', reason, hbTimeoutMs).catch(() => false);
  }
  if (!isRevoked && drainGraceMs > 0) {
    const flushDeadline =
      overallDeadline !== null
        ? Math.min(Date.now() + drainGraceMs, overallDeadline)
        : Date.now() + drainGraceMs;
    while (
      active.isConnected() &&
      (active.getActiveTurnCount() > 0 || active.getPendingCompletionCount() > 0) &&
      Date.now() < flushDeadline
    ) {
      await new Promise<void>((r) => setTimeout(r, 25));
    }
  }
}

export interface IdentityReconcilerHost {
  readonly isClosed: () => boolean;
  readonly getClient: () => LeafNodeClient | null;
  readonly getIdentityTarget: () => { readonly nodeId: string; readonly url: string };
  readonly setIdentityEndpoint: (
    endpoint: { readonly nodeId: string; readonly url: string; readonly baseUrl: string },
    notifyHostNodeId?: boolean,
  ) => void;
  readonly clearIdentityEndpoint: () => void;
  readonly getChildStatus: () => {
    readonly state: ChildNodeConnectionState | null;
    readonly reason: string | null;
  };
  readonly setChildStatus: (state: ChildNodeConnectionState | null, reason: string | null) => void;
  readonly syncHostState: () => void;
  readonly teardownCurrentClient: (reason: string) => Promise<void>;
  readonly createClient: (
    spec: ClientAuthSpec,
    identityKey: string | null,
  ) => Promise<LeafNodeClient>;
  readonly closeClientTracked: (client: LeafNodeClient, reason: string) => Promise<void>;
  readonly activateClient: (client: LeafNodeClient) => void;
  readonly getCachedDrainingState: () => {
    readonly draining: boolean;
    readonly reason: string | undefined;
  };
  readonly onError?: (err: unknown) => void;
}

export interface IdentityReconcilerOptions {
  readonly opts: DesktopNodeWssSupervisorOptions;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly identityPath: string;
  readonly identityPollIntervalMs: number;
  readonly handoffDrainGraceMs: number;
  readonly pinnedWsUrl: string | undefined;
  readonly pinnedNodeId: string | undefined;
  readonly host: IdentityReconcilerHost;
}

export class IdentityReconciler {
  readonly #opts: DesktopNodeWssSupervisorOptions;
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #identityPath: string;
  readonly #handoffDrainGraceMs: number;
  readonly #pinnedWsUrl: string | undefined;
  readonly #pinnedNodeId: string | undefined;
  readonly #host: IdentityReconcilerHost;
  readonly #identityWatcher: IdentityFileWatcher;

  #lease?: DesktopIdentityLease;
  #owner?: LeaseOwner;
  #cliLeaseTimer?: ReturnType<typeof setInterval>;
  #activeIdentityKey: string | null = null;
  #revokedIdentityKey: string | null = null;
  #reconcileRunning = false;
  #reconcilePromise: Promise<void> | null = null;
  #reconcileQueued = false;

  constructor(params: IdentityReconcilerOptions) {
    this.#opts = params.opts;
    this.#env = params.env;
    this.#platform = params.platform;
    this.#identityPath = params.identityPath;
    this.#handoffDrainGraceMs = params.handoffDrainGraceMs;
    this.#pinnedWsUrl = params.pinnedWsUrl;
    this.#pinnedNodeId = params.pinnedNodeId;
    this.#host = params.host;

    // Ensure the watched parent exists before IdentityFileWatcher starts. This lets fs.watch
    // handle first-time pairing immediately while its 30s stat fallback remains available for
    // filesystems that drop events.
    try {
      fs.mkdirSync(path.dirname(params.identityPath), { recursive: true, mode: 0o700 });
    } catch {
      // The fallback poller retries when the parent becomes available.
    }
    this.#identityWatcher = new IdentityFileWatcher({
      identityPath: params.identityPath,
      platform: this.#platform,
      pollIntervalMs: params.identityPollIntervalMs,
      watchCliLocks: true,
      onPoll: () => this.checkLeaseOwner(),
      onChange: () => {
        void this.reconcileFromDisk();
      },
    });
  }

  get owner(): LeaseOwner | undefined {
    return this.#owner;
  }

  get cliStatus(): string | undefined {
    if (this.#owner === 'cli-online') return '由本机 CLI 节点接管在线';
    if (this.#owner === 'cli-connecting') return '本机 CLI 节点连接中';
    return undefined;
  }

  deriveChildConnection(input: {
    readonly closed: boolean;
    readonly url: string;
    readonly nodeId: string;
    readonly baseUrl: string;
    readonly childState: ChildNodeConnectionState | null;
    readonly childReason: string | null;
    readonly clientConnected: boolean;
  }): ChildNodeConnectionStatus | null {
    if (input.closed || !input.url || !input.nodeId || input.childState === null) return null;
    const owner: 'desktop' | 'cli' =
      this.#owner === 'cli-online' || this.#owner === 'cli-connecting' ? 'cli' : 'desktop';
    const state: ChildNodeConnectionState =
      this.#owner === 'cli-online'
        ? 'connected'
        : this.#owner === 'cli-connecting'
          ? 'connecting'
          : this.#owner === 'other-desktop'
            ? 'disconnected'
            : input.clientConnected
              ? 'connected'
              : input.childState;
    const reason =
      state === 'connected' || state === 'connecting'
        ? undefined
        : this.#owner === 'other-desktop'
          ? 'other_desktop_active'
          : input.childReason || undefined;
    return {
      state,
      nodeId: input.nodeId,
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      wsUrl: input.url,
      owner,
      ...(reason ? { reason } : {}),
    };
  }

  get reconcilePromise(): Promise<void> | null {
    return this.#reconcilePromise;
  }

  refreshStatSignature(): void {
    this.#identityWatcher.refreshStatSignature();
  }

  startWatching(): void {
    this.#identityWatcher.start();
  }

  stopWatching(): void {
    this.#identityWatcher.stop();
    clearInterval(this.#cliLeaseTimer);
    this.#cliLeaseTimer = undefined;
  }

  closeLease(): void {
    this.#lease?.close();
    this.#lease = undefined;
    this.#owner = undefined;
  }

  clearActiveIdentity(): void {
    this.#activeIdentityKey = null;
  }

  markRevokedIdentity(identityKey: string): void {
    this.#revokedIdentityKey = identityKey;
  }

  checkLeaseOwner(): void {
    if (this.#host.isClosed() || this.#reconcileRunning) return;
    try {
      if (this.#lease?.owner() !== this.#owner) void this.reconcileFromDisk();
    } catch (err) {
      this.#host.onError?.(err);
    }
  }

  async #dropIdentity(reason: string): Promise<void> {
    await this.#host.teardownCurrentClient(reason);
    this.#lease?.close();
    this.#lease = undefined;
    this.#owner = undefined;
    this.#host.clearIdentityEndpoint();
    this.#host.setChildStatus(null, null);
    this.#host.syncHostState();
  }

  async #drainClientForHandoff(
    client: LeafNodeClient,
    reason: string,
  ): Promise<'ready' | 'aborted_by_cli'> {
    client.setDraining(true, reason);
    const hasWork = () =>
      client.getActiveTurnCount() > 0 || client.getPendingCompletionCount() > 0;
    if (!hasWork() || this.#handoffDrainGraceMs <= 0) {
      return 'ready';
    }
    if (client.isConnected()) {
      const hbTimeoutMs = Math.min(1_000, Math.max(250, this.#handoffDrainGraceMs));
      await client.sendHeartbeatNow('draining', reason, hbTimeoutMs).catch(() => false);
    }
    const deadline = Date.now() + this.#handoffDrainGraceMs;
    while (
      !this.#host.isClosed() &&
      this.#host.getClient() === client &&
      hasWork() &&
      Date.now() < deadline
    ) {
      if (
        this.#revokedIdentityKey !== null &&
        this.#revokedIdentityKey === this.#activeIdentityKey
      ) {
        break;
      }
      if (this.#lease) {
        try {
          if (this.#lease.owner() === 'desktop') {
            const cached = this.#host.getCachedDrainingState();
            client.setDraining(cached.draining, cached.reason);
            if (client.isConnected()) {
              void client
                .sendHeartbeatNow(cached.draining ? 'draining' : 'online', cached.reason, 1_000)
                .catch(() => false);
            }
            return 'aborted_by_cli';
          }
        } catch {
          // Proceed with normal handoff teardown if lock probe fails.
        }
      }
      await new Promise<void>((r) => setTimeout(r, 25));
    }
    return 'ready';
  }

  reconcileFromDisk(): Promise<void> {
    if (this.#host.isClosed()) return this.#reconcilePromise ?? Promise.resolve();
    if (this.#reconcileRunning) {
      this.#reconcileQueued = true;
      return this.#reconcilePromise ?? Promise.resolve();
    }
    this.#reconcileRunning = true;
    const run = (async () => {
      try {
        do {
          this.#reconcileQueued = false;
          if (this.#host.isClosed()) return;
          this.#identityWatcher.refreshStatSignature();
          let paired: PersistedRemoteNodeIdentity | null = null;
          try {
            paired = loadRemoteNodeIdentity({
              dataDir: this.#opts.dataDir,
              identityPath: this.#opts.identityPath,
              homeDir: this.#opts.homeDir,
              platform: this.#platform,
              env: this.#env,
            });
          } catch (err: unknown) {
            this.#host.onError?.(err);
            continue;
          }

          if (!paired) {
            this.#revokedIdentityKey = null;
            if (this.#lease || this.#host.getChildStatus().state !== null) {
              await this.#dropIdentity('identity_deleted');
            }
            continue;
          }

          try {
            validatePinnedIdentity(paired, this.#pinnedWsUrl, this.#pinnedNodeId);
          } catch (err: unknown) {
            this.#host.onError?.(err);
            await this.#dropIdentity('identity_mismatch');
            this.#host.setIdentityEndpoint({
              nodeId: paired.nodeId,
              url: paired.wsUrl,
              baseUrl: paired.baseUrl,
            });
            this.#host.setChildStatus('disconnected', 'identity_mismatch');
            this.#host.syncHostState();
            continue;
          }

          const currentTarget = this.#host.getIdentityTarget();
          if (
            this.#lease &&
            (paired.nodeId !== currentTarget.nodeId || paired.wsUrl !== currentTarget.url)
          ) {
            await this.#dropIdentity('identity_rotated');
            if (this.#host.isClosed()) return;
          }

          let nextOwner: LeaseOwner;
          try {
            this.#lease ??= new DesktopIdentityLease(
              this.#identityPath,
              paired.wsUrl,
              paired.nodeId,
            );
            nextOwner = this.#lease.owner();
          } catch (err) {
            this.#host.onError?.(err);
            await this.#dropIdentity('identity_lock_failed');
            this.#host.setIdentityEndpoint({
              nodeId: paired.nodeId,
              url: paired.wsUrl,
              baseUrl: paired.baseUrl,
            });
            this.#host.setChildStatus('disconnected', 'identity_lock_failed');
            this.#host.syncHostState();
            continue;
          }

          if (nextOwner !== 'desktop') {
            const currentClient = this.#host.getClient();
            if (!currentClient) {
              // Update ownership synchronously before any await so standby startup GC sees non-ownership immediately.
              this.#owner = nextOwner;
              this.#lease.release();
            } else {
              const drainOutcome = await this.#drainClientForHandoff(
                currentClient,
                'local_identity_handoff',
              );
              if (this.#host.isClosed()) return;
              if (drainOutcome === 'aborted_by_cli') {
                this.#owner = 'desktop';
                this.#host.syncHostState();
                continue;
              }
              await this.#host.teardownCurrentClient('local_identity_handoff');
              if (this.#host.isClosed()) return;
              this.#lease.release();
              this.#owner = nextOwner;
            }
            this.#host.setIdentityEndpoint(
              { nodeId: paired.nodeId, url: paired.wsUrl, baseUrl: paired.baseUrl },
              true,
            );
            const nextState: ChildNodeConnectionState =
              this.#owner === 'cli-online'
                ? 'connected'
                : this.#owner === 'cli-connecting'
                  ? 'connecting'
                  : 'disconnected';
            this.#host.setChildStatus(
              nextState,
              this.#owner === 'other-desktop' ? 'other_desktop_active' : null,
            );
            this.#host.syncHostState();
            continue;
          }

          this.#owner = nextOwner;
          const nextKey = identityFingerprint(paired);
          if (nextKey === this.#revokedIdentityKey) {
            this.#host.setIdentityEndpoint({
              nodeId: paired.nodeId,
              url: paired.wsUrl,
              baseUrl: paired.baseUrl,
            });
            if (this.#host.getClient() && this.#activeIdentityKey === nextKey) {
              await this.#host.teardownCurrentClient('credential_revoked');
            }
            const curReason = this.#host.getChildStatus().reason;
            const nextReason =
              curReason && curReason.toLowerCase().includes('credential_revoked')
                ? curReason
                : 'credential_revoked';
            this.#host.setChildStatus('disconnected', nextReason);
            this.#host.syncHostState();
            continue;
          }

          if (nextKey === this.#activeIdentityKey && this.#host.getClient()) {
            continue;
          }

          this.#revokedIdentityKey = null;
          if (this.#host.getClient()) {
            await this.#host.teardownCurrentClient('identity_rotated');
            if (this.#host.isClosed()) return;
          }

          this.#host.setIdentityEndpoint(
            { nodeId: paired.nodeId, url: paired.wsUrl, baseUrl: paired.baseUrl },
            true,
          );
          this.#host.setChildStatus('connecting', null);
          this.#host.syncHostState();

          const nextClient = await this.#host.createClient(
            {
              nodeId: paired.nodeId,
              wsUrl: paired.wsUrl,
              baseUrl: paired.baseUrl,
              privateKeyPem: paired.privateKeyPem,
            },
            nextKey,
          );
          if (this.#host.isClosed()) {
            await this.#host.closeClientTracked(nextClient, 'desktop_sidecar_shutdown');
            return;
          }
          this.#activeIdentityKey = nextKey;
          this.#host.activateClient(nextClient);
        } while (this.#reconcileQueued && !this.#host.isClosed());
      } finally {
        this.#reconcileRunning = false;
        this.#reconcilePromise = null;
        // A killed CLI cannot touch the lock on exit. Probe only the open
        // SQLite lease while standing by, without polling the identity file.
        if (
          !this.#host.isClosed() &&
          (this.#owner === 'cli-connecting' || this.#owner === 'cli-online')
        ) {
          this.#cliLeaseTimer ??= setInterval(() => this.checkLeaseOwner(), 4_000);
          this.#cliLeaseTimer.unref?.();
        } else {
          clearInterval(this.#cliLeaseTimer);
          this.#cliLeaseTimer = undefined;
        }
      }
    })();
    if (this.#reconcileRunning) {
      this.#reconcilePromise = run;
    }
    return run;
  }
}
