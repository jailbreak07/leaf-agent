// Gateway /ws/node WSS <-> Kernel.NodeRegistry bridge (Milestone A3 Slice 1).
// Decouples @leaf/node from @leaf/kernel via injectable `kernelRequest` callback or
// lightweight lazy NDJSON UDS RPC client speaking Kernel's line-delimited JSON protocol.

import type http from 'node:http';
import type { Duplex } from 'node:stream';
import {
  DEFAULT_GRACE_DISCONNECT_MS, isActiveLeaseState,
  type CancelTurnResult, type LeaseTransitionEvent, type TurnLeaseRecord,
} from './lease-state.ts';
import type { NodeTurnDispatchBridge } from './node-turn-routing.ts';
import type { LeafSigCredentialLookupResult } from './leaf-sig.ts';
import {
  buildNodeRegisterRpcPayload,
  LazyKernelUdsRpcClient,
  mapKernelReconcileDirectives,
  type BridgeTurnAssignInput,
  type GatewayNodeWssBridgeOptions,
  type KernelReconcileResponseWire,
  type KernelRpcFn,
} from './kernel-uds-rpc.ts';
import {
  assertProtocolHygiene, type LeaseReconcileDirective, type NodeHeartbeatFrame, type NodeHelloFrame,
} from './protocol.ts';
import type { AuthResult } from './rfc6455.ts';
import {
  createCombinedNodeAuthenticator, loadNodeTokensFromEnv, parseNodeTokensInput,
  type NodeHttpAuthenticator, type NormalizedNodeToken, type PreAuthRequestResult,
} from './token-auth.ts';
import {
  ControlPlaneWssServer, type ConnectionAuthScope, type DispatchTurnResult, type RegisteredNodeState,
} from './wss-server.ts';

export {
  DEFAULT_MAX_UDS_BUFFER_BYTES,
  LazyKernelUdsRpcClient,
  type BridgeTurnAssignInput,
  type GatewayNodeWssBridgeOptions,
  type KernelRpcFn,
} from './kernel-uds-rpc.ts';

/** Keep both the normal and reopened lease streams behind one dispatch view.
 * Injected bridges may only implement the original list method or expose a
 * lease machine. Never cache its contents across calls or a workspace reset.
 */
export function createDispatchLeaseView(bridge: NodeTurnDispatchBridge) {
  return {
    get graceDisconnectMs() {
      return bridge.wssServer?.leaseMachine?.graceDisconnectMs ?? DEFAULT_GRACE_DISCONNECT_MS;
    },
    reset(reason: string) {
      bridge.wssServer?.resetLeaseState?.(reason);
    },
    subscribe(listener: (event: LeaseTransitionEvent) => void) {
      const normal = bridge.wssServer?.leaseMachine?.onTransition(listener);
      const reopened = bridge.wssServer?.onReopenedLeaseTransition?.(listener);
      return () => { normal?.(); reopened?.(); };
    },
    listActive(nodeId: string): TurnLeaseRecord[] {
      const normal = bridge.listActiveTurnLeases?.(nodeId) ??
        bridge.wssServer?.leaseMachine?.listActiveLeases?.(nodeId) ?? [];
      const reopened = bridge.wssServer?.listReopenedActiveLeases?.(nodeId) ?? [];
      const byTurn = new Map<string, TurnLeaseRecord>();
      for (const lease of [...normal, ...reopened]) {
        if (lease.nodeId !== nodeId || !isActiveLeaseState(lease.state)) continue;
        const prior = byTurn.get(lease.turnId);
        if (!prior || prior.leaseEpoch <= lease.leaseEpoch) byTurn.set(lease.turnId, lease);
      }
      return [...byTurn.values()];
    },
  };
}

function parsePositiveIntEnvValue(env: NodeJS.ProcessEnv | undefined, key: string): number | undefined {
  const raw = env?.[key];
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : undefined;
}

export class GatewayNodeWssBridge {
  readonly wssServer: ControlPlaneWssServer;
  readonly path: string;
  private readonly defaultRejectUnknownPath: boolean;
  private readonly rpcFn: KernelRpcFn | null;
  private readonly ownedUdsClient: LazyKernelUdsRpcClient | null;
  private readonly onError?: (context: string, err: unknown) => void;
  private readonly getDispatchedTurnMeta?: GatewayNodeWssBridgeOptions['getDispatchedTurnMeta'];
  private readonly nodeOpQueues = new Map<string, Promise<void>>();
  private readonly latestOwnerConnByNode = new Map<string, string>();
  private readonly attachedCleanups = new Set<() => void>();
  private readonly httpAuth: NodeHttpAuthenticator;
  private readonly tokenCount: number;
  private closed = false;

  constructor(opts: GatewayNodeWssBridgeOptions = {}) {
    this.path = opts.path ?? '/ws/node';
    this.defaultRejectUnknownPath = opts.rejectUnknownPath !== false;
    this.onError = opts.onError;
    this.getDispatchedTurnMeta = opts.getDispatchedTurnMeta;

    const loadedTokens: NormalizedNodeToken[] = [
      ...loadNodeTokensFromEnv(opts.env ?? process.env),
      ...parseNodeTokensInput(opts.nodeTokens),
    ];
    this.tokenCount = loadedTokens.length;

    if (opts.kernelRequest) {
      this.rpcFn = opts.kernelRequest;
      this.ownedUdsClient = null;
    } else if (opts.kernelSocketPath?.trim()) {
      this.ownedUdsClient = new LazyKernelUdsRpcClient(
        opts.kernelSocketPath.trim(),
        opts.kernelRequestTimeoutMs,
        opts.kernelMaxBufferBytes,
        {
          env: opts.env,
          ...(opts.kernelAuthToken !== undefined ? { authToken: opts.kernelAuthToken } : {}),
        },
      );
      this.rpcFn = <T = unknown>(req: Record<string, unknown> & { op: string }) => this.ownedUdsClient!.request<T>(req);
    } else {
      this.rpcFn = null;
      this.ownedUdsClient = null;
    }

    const resolveCredential = this.rpcFn && opts.enableLeafSig !== false
      ? async (nodeId: string): Promise<LeafSigCredentialLookupResult | null> => {
          const res = await this.rpcFn!<{
            ok?: boolean;
            credential?: {
              publicKeyPem: string;
              status: 'active' | 'revoked';
              credentialId?: string;
              deviceLabel?: string | null;
            } | null;
          }>({ op: 'node_credential.get', nodeId });
          if (res && res.ok === false) {
            throw new Error(`Kernel node_credential.get failed for "${nodeId}"`);
          }
          if (!res || !res.credential) return null;
          const deviceLabel = typeof res.credential.deviceLabel === 'string' && res.credential.deviceLabel.trim()
            ? res.credential.deviceLabel.trim()
            : undefined;
          return {
            publicKeyPem: res.credential.publicKeyPem,
            status: res.credential.status,
            ...(res.credential.credentialId ? { credentialId: res.credential.credentialId } : {}),
            ...(deviceLabel ? { deviceLabel } : {}),
          };
        }
      : undefined;

    this.httpAuth = createCombinedNodeAuthenticator({
      tokens: loadedTokens,
      resolveCredential,
      nonceCache: opts.leafSigNonceCache,
      maxSkewMs: opts.leafSigMaxSkewMs,
      now: opts.now,
      onLeafSigVerified: this.rpcFn
        ? (nodeId: string) => {
            void this.rpcFn!({ op: 'node_credential.touch', nodeId }).catch(() => {});
          }
        : undefined,
    });
    const authenticate = opts.authenticate ?? this.httpAuth.authenticateUpgrade;

    const env = opts.env ?? process.env;
    const maxConnections = opts.maxConnections ?? parsePositiveIntEnvValue(env, 'LEAF_NODE_WS_MAX_CONNECTIONS');
    const authFailRateLimitMax =
      opts.authFailRateLimitMax ?? parsePositiveIntEnvValue(env, 'LEAF_NODE_WS_AUTH_RATE_LIMIT_MAX');
    const authFailRateLimitWindowMs =
      opts.authFailRateLimitWindowMs ?? parsePositiveIntEnvValue(env, 'LEAF_NODE_WS_AUTH_RATE_LIMIT_WINDOW_MS');

    this.wssServer = new ControlPlaneWssServer({
      path: this.path,
      heartbeatIntervalMs: opts.heartbeatIntervalMs,
      helloTimeoutMs: opts.helloTimeoutMs,
      idleTimeoutMs: opts.idleTimeoutMs,
      idleCheckIntervalMs: opts.idleCheckIntervalMs,
      now: opts.now,
      features: opts.features,
      appVersion: opts.appVersion,
      graceDisconnectMs: opts.graceDisconnectMs,
      maxPayloadBytes: opts.maxPayloadBytes,
      maxFragments: opts.maxFragments,
      maxInboundQueueFrames: opts.maxInboundQueueFrames,
      maxInboundQueueBytes: opts.maxInboundQueueBytes,
      ...(opts.trustProxy !== undefined ? { trustProxy: opts.trustProxy } : {}),
      ...(maxConnections !== undefined ? { maxConnections } : {}),
      ...(authFailRateLimitMax !== undefined ? { authFailRateLimitMax } : {}),
      ...(authFailRateLimitWindowMs !== undefined ? { authFailRateLimitWindowMs } : {}),
      leaseMachine: opts.leaseMachine,
      authenticate,
      ...(!opts.authenticate
        ? {
            authenticateRequest: this.httpAuth.authenticateRequest,
            preAuthenticateRequest: this.httpAuth.preAuthenticateRequest,
          }
        : {}),
      verifyNodeActive: resolveCredential
        ? async (nodeId: string, scope: ConnectionAuthScope): Promise<boolean> => {
            if (scope.authScheme !== 'leafsig') return true;
            const cred = await resolveCredential(nodeId);
            return Boolean(cred && (cred.status === undefined || cred.status === 'active'));
          }
        : undefined,
      onError: (context, err) => this.reportError(context, err),
      onBeforeHelloAck: (node, frame, ownerConnId) => this.handleNodeRegister(node, frame, ownerConnId),
      onHelloCommitted: (node, frame, ownerConnId) => this.handleNodeLeaseReconcile(node, frame, ownerConnId),
      onHelloAborted: (info) => {
        void this.handleHelloAborted(info);
        opts.onHelloAborted?.(info);
      },
      onBeforeHeartbeatAck: (node, frame) => this.handleNodeHeartbeat(node, frame),
      onNodeRegistered: opts.onNodeRegistered,
      onNodeHeartbeat: opts.onNodeHeartbeat,
      onNodeDisconnected: (nodeId, closeReason, ownerConnId, affectedTurns) => {
        void this.handleNodeDisconnected(nodeId, closeReason, ownerConnId);
        opts.onNodeDisconnected?.(nodeId, closeReason, ownerConnId, affectedTurns);
      },
      onMissingTurns: opts.onMissingTurns,
      onTurnAck: (frame, nodeId) => {
        // The legacy dispatcher callback only receives a turn ID. Fence the
        // full frame here, before the caller can drop node and epoch.
        const lease = this.getTurnLease(frame.turnId);
        if (lease?.nodeId !== nodeId || lease.leaseEpoch !== frame.leaseEpoch) return;
        opts.onTurnAck?.(frame, nodeId);
      },
      onTurnProgress: opts.onTurnProgress,
      onTurnComplete: opts.onTurnComplete,
    });
  }

  hasConfiguredTokens(): boolean { return this.tokenCount > 0; }

  private enqueueNodeOp<T>(nodeId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.nodeOpQueues.get(nodeId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.nodeOpQueues.set(nodeId, tail);
    void tail.finally(() => {
      if (this.nodeOpQueues.get(nodeId) === tail) this.nodeOpQueues.delete(nodeId);
    });
    return run;
  }

  private reportError(context: string, err: unknown): void {
    if (this.onError) {
      this.onError(context, err);
      return;
    }
    try {
      process.stderr.write(`${JSON.stringify({
        event: 'gateway.node_wss_bridge.error', context,
        error: err instanceof Error ? err.message : String(err), ts: Date.now(),
      })}\n`);
    } catch { /* ignore stderr errors */ }
  }

  private async handleNodeRegister(
    node: RegisteredNodeState,
    frame: NodeHelloFrame,
    ownerConnId: string,
  ): Promise<void> {
    const rpc = this.rpcFn;
    if (!rpc) return;
    await this.enqueueNodeOp(frame.nodeId, async () => {
      const regRes = await rpc<{ ok?: boolean } | undefined>(
        buildNodeRegisterRpcPayload({
          node,
          nodeId: frame.nodeId,
          os: frame.os,
          arch: frame.arch,
          runtimes: frame.runtimes,
          status: frame.status,
          ownerConnId,
        }),
      );
      if (regRes === undefined || regRes.ok !== false) {
        this.latestOwnerConnByNode.set(frame.nodeId, ownerConnId);
      }
    });
  }

  private async handleNodeLeaseReconcile(
    _node: RegisteredNodeState,
    frame: NodeHelloFrame,
    ownerConnId: string,
  ): Promise<LeaseReconcileDirective[] | void> {
    const rpc = this.rpcFn;
    if (!rpc) return;
    return this.enqueueNodeOp(frame.nodeId, async () => {
      const latestOwner = this.latestOwnerConnByNode.get(frame.nodeId);
      if (
        this.closed ||
        this.wssServer.getActiveOwnerConnId(frame.nodeId) !== ownerConnId ||
        (latestOwner !== undefined && latestOwner !== ownerConnId)
      ) {
        return;
      }
      const reportedEpochByTurn = new Map<string, number>();
      const activeLeases: Array<{ turnId: string; leaseEpoch: number; state?: 'running' | 'completing' }> = [];
      for (const l of frame.activeLeases) {
        if (!reportedEpochByTurn.has(l.turnId)) {
          reportedEpochByTurn.set(l.turnId, l.leaseEpoch);
          activeLeases.push({
            turnId: l.turnId,
            leaseEpoch: l.leaseEpoch,
            ...(l.state === 'completing' ? { state: 'completing' as const } : {}),
          });
        }
      }
      const rec = await rpc<KernelReconcileResponseWire>({
        op: 'worktree_lease.reconcile_node',
        nodeId: frame.nodeId,
        activeLeases,
      });
      const directives = mapKernelReconcileDirectives(rec, reportedEpochByTurn);
      if (!this.getDispatchedTurnMeta) return directives;
      return directives.map((d): LeaseReconcileDirective => {
        if (d.action !== 'continue' && d.reason !== 'already_cancelled') return d;
        const meta = this.getDispatchedTurnMeta!(d.turnId);
        if (!meta) return d;
        if (d.action === 'cancel_stale') {
          // A local runner releases its claim before returning to the WSS client.
          // Keep only the matching transport lease open for the actual result.
          // This neither reclaims the kernel turn nor infers busy from a release.
          if (meta.releasedLocally && frame.transportMode !== 'remote-cas' &&
              meta.nodeId === frame.nodeId && meta.leaseEpoch === d.leaseEpoch) {
            return { turnId: d.turnId, leaseEpoch: d.leaseEpoch, action: 'continue' };
          }
          return d;
        }
        if (meta.nodeId && meta.nodeId !== frame.nodeId) {
          return {
            turnId: d.turnId,
            leaseEpoch: d.leaseEpoch,
            action: 'cancel_stale',
            reason: 'node_mismatch',
          };
        }
        if (meta.leaseEpoch !== undefined && meta.leaseEpoch !== d.leaseEpoch) {
          return {
            turnId: d.turnId,
            leaseEpoch: d.leaseEpoch,
            action: 'cancel_stale',
            reason: 'stale_epoch',
          };
        }
        return d;
      });
    });
  }

  private async handleNodeHeartbeat(node: RegisteredNodeState, frame: NodeHeartbeatFrame): Promise<void> {
    const rpc = this.rpcFn;
    if (!rpc) return;
    await this.enqueueNodeOp(frame.nodeId, async () => {
      const res = await rpc<{ ok?: boolean; reason?: string }>({
        op: 'node.heartbeat',
        nodeId: frame.nodeId,
        runtimes: frame.runtimes,
        ...(frame.status !== undefined ? { status: frame.status } : {}),
        ...(frame.drainReason !== undefined ? { drainReason: frame.drainReason } : {}),
        ...(frame.capabilities !== undefined ? { capabilities: frame.capabilities } : {}),
        ...(frame.manifestRev !== undefined ? { manifestRev: frame.manifestRev } : {}),
        ...(frame.capabilityManifest !== undefined ? { capabilityManifest: frame.capabilityManifest } : {}),
        ...(node.ownerConnId !== undefined ? { ownerConnId: node.ownerConnId } : {}),
      });
      if (res && res.ok === false && (res.reason === 'node_offline' || res.reason === 'stale_owner_conn')) {
        // Never silently re-register on node_offline/stale_owner_conn (would bypass out-of-band
        // revocation or resurrect a superseded socket). Evict ONLY the offending connection matching ownerConnId
        // and reject so ControlPlaneWssServer skips lastSeenAt update & control.heartbeat_ack.
        if (node.ownerConnId) {
          this.wssServer.disconnectNodeConn(node.nodeId, node.ownerConnId, res.reason, 1012);
          if (this.latestOwnerConnByNode.get(node.nodeId) === node.ownerConnId) {
            this.latestOwnerConnByNode.delete(node.nodeId);
          }
        } else if (!this.wssServer.getActiveOwnerConnId(node.nodeId)) {
          this.wssServer.disconnectNode(node.nodeId, res.reason);
        }
        const err = new Error(
          `Kernel rejected node.heartbeat for "${node.nodeId}" (${res.reason}); evicted connection`,
        ) as Error & { code?: string };
        err.code = res.reason;
        throw err;
      }
      if (res && res.ok === false && res.reason === 'node_not_found') {
        const regRes = await rpc<{ ok?: boolean } | undefined>(
          buildNodeRegisterRpcPayload({ node, runtimes: frame.runtimes, status: frame.status }),
        );
        if (node.ownerConnId && (regRes === undefined || regRes.ok !== false)) {
          this.latestOwnerConnByNode.set(node.nodeId, node.ownerConnId);
        }
      }
    });
  }

  private async sendNodeDisconnect(nodeId: string, ownerConnId: string, closeReason: string): Promise<void> {
    const rpc = this.rpcFn;
    if (!rpc) return;
    const fastRelease = closeReason === 'host_sleep' || closeReason === 'node_shutdown';
    let shouldFallbackMarkWaiting = false;
    try {
      const res = await rpc<{ ok?: boolean; reason?: string; code?: string } | undefined>({
        op: 'node.disconnect',
        nodeId,
        markLeasesWaiting: true,
        ownerConnId,
        closeReason,
        fastRelease,
      });
      if (res && res.ok === false) {
        const reason = typeof res.reason === 'string' ? res.reason.toLowerCase() : '';
        const code = typeof res.code === 'string' ? res.code.toLowerCase() : '';
        shouldFallbackMarkWaiting =
          reason === 'unsupported_op' || reason === 'unknown_op' || reason === 'not_implemented' ||
          code === 'unsupported_op' || code === 'unknown_op' || code === 'not_implemented';
      }
    } catch (err) {
      this.reportError(`node.disconnect:${nodeId}`, err);
      const errCode = typeof (err as { code?: unknown })?.code === 'string'
        ? ((err as { code: string }).code).toLowerCase()
        : '';
      shouldFallbackMarkWaiting =
        errCode !== 'stale_owner_conn' && errCode !== 'superseded' && errCode !== 'owner_mismatch';
    }
    const stillLatestOwner = !ownerConnId
      || this.latestOwnerConnByNode.get(nodeId) === undefined
      || this.latestOwnerConnByNode.get(nodeId) === ownerConnId;
    if (shouldFallbackMarkWaiting && stillLatestOwner) {
      try {
        await rpc({ op: 'worktree_lease.mark_waiting_node', nodeId });
      } catch (err) {
        this.reportError(`worktree_lease.mark_waiting_node:${nodeId}`, err);
      }
    }
    if (ownerConnId && this.latestOwnerConnByNode.get(nodeId) === ownerConnId) {
      this.latestOwnerConnByNode.delete(nodeId);
    }
  }

  private async handleHelloAborted(info: { nodeId: string; ownerConnId: string; closeReason?: string }): Promise<void> {
    const rpc = this.rpcFn;
    if (!rpc || this.closed) return;
    const { nodeId, ownerConnId: abortedOwnerConnId } = info;
    const closeReason = info.closeReason || 'transport_closed';
    await this.enqueueNodeOp(nodeId, async () => {
      if (this.latestOwnerConnByNode.get(nodeId) !== abortedOwnerConnId) {
        return;
      }
      const liveNode = this.wssServer.getLiveNode(nodeId);
      if (liveNode && liveNode.ownerConnId && liveNode.ownerConnId !== abortedOwnerConnId) {
        try {
          const regRes = await rpc<{ ok?: boolean } | undefined>(buildNodeRegisterRpcPayload({ node: liveNode }));
          if (regRes === undefined || regRes.ok !== false) {
            this.latestOwnerConnByNode.set(nodeId, liveNode.ownerConnId);
          }
        } catch (err) {
          this.reportError(`node.register.restore:${nodeId}`, err);
        }
        return;
      }
      await this.sendNodeDisconnect(nodeId, abortedOwnerConnId, closeReason);
    });
  }

  private async handleNodeDisconnected(nodeId: string, closeReason: string, ownerConnId: string): Promise<void> {
    const rpc = this.rpcFn;
    if (!rpc || this.closed) return;
    if (closeReason === 'node_offline' || closeReason === 'stale_owner_conn') {
      if (ownerConnId && this.latestOwnerConnByNode.get(nodeId) === ownerConnId) {
        this.latestOwnerConnByNode.delete(nodeId);
      }
      return;
    }
    await this.enqueueNodeOp(nodeId, async () => {
      const latestOwner = this.latestOwnerConnByNode.get(nodeId);
      if (ownerConnId && latestOwner !== undefined && latestOwner !== ownerConnId) {
        return;
      }
      await this.sendNodeDisconnect(nodeId, ownerConnId, closeReason);
    });
  }

  handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    opts?: { rejectUnknownPath?: boolean },
  ): boolean {
    return this.wssServer.handleUpgrade(req, socket, head, {
      rejectUnknownPath: opts?.rejectUnknownPath ?? this.defaultRejectUnknownPath,
    });
  }

  attachToHttpServer(server: http.Server, opts?: { rejectUnknownPath?: boolean }): () => void {
    const listener = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      this.handleUpgrade(req, socket, head, opts);
    };
    server.on('upgrade', listener);
    const detach = () => {
      server.off('upgrade', listener);
      this.attachedCleanups.delete(detach);
    };
    this.attachedCleanups.add(detach);
    return detach;
  }

  dispatchTurn(nodeId: string, assignFrame: BridgeTurnAssignInput): DispatchTurnResult {
    assertProtocolHygiene(assignFrame, 'turn.assign');
    return this.wssServer.dispatchTurn({ ...assignFrame, nodeId });
  }

  cancelTurn(nodeId: string, turnId: string, reason = 'cancelled', expectedEpoch?: number): CancelTurnResult {
    const lease = this.wssServer.getTurnLease(turnId);
    if (lease && lease.nodeId !== nodeId) {
      return { cancelled: false, reason: 'node_mismatch', lease };
    }
    if (lease && expectedEpoch !== undefined && lease.leaseEpoch !== expectedEpoch) {
      return { cancelled: false, reason: 'stale_epoch', lease };
    }
    return this.wssServer.cancelTurn(turnId, reason);
  }

  cleanupWorkspace(nodeId: string, req: { actorId: string; issueId?: string; reason?: string }): boolean {
    assertProtocolHygiene(req, 'workspace.cleanup');
    return this.wssServer.cleanupWorkspace(nodeId, req);
  }

  disconnectNode(nodeId: string, reason = 'revoked'): boolean {
    return this.wssServer.disconnectNode(nodeId, reason);
  }

  authenticateHttpRequest(req: http.IncomingMessage, bodySha256Hex?: string): Promise<AuthResult> {
    return this.httpAuth.authenticateRequest(req, bodySha256Hex);
  }

  preAuthenticateHttpRequest(req: http.IncomingMessage): Promise<PreAuthRequestResult> {
    return this.httpAuth.preAuthenticateRequest(req);
  }

  connectedNodeIds(): string[] { return this.wssServer.connectedNodeIds(); }
  getNode(nodeId: string): RegisteredNodeState | null { return this.wssServer.getNode(nodeId); }
  listNodes(): RegisteredNodeState[] { return this.wssServer.listNodes(); }
  getTurnLease(turnId: string): TurnLeaseRecord | null { return this.wssServer.getTurnLease(turnId); }
  listActiveTurnLeases(nodeId?: string): TurnLeaseRecord[] { return this.wssServer.leaseMachine.listActiveLeases(nodeId); }

  async whenIdle(nodeId?: string): Promise<void> {
    if (nodeId !== undefined) {
      await (this.nodeOpQueues.get(nodeId) ?? Promise.resolve());
      return;
    }
    await Promise.all([...this.nodeOpQueues.values()]);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const detach of [...this.attachedCleanups]) detach();
    this.attachedCleanups.clear();
    await this.wssServer.close();
    const pendingOps = [...this.nodeOpQueues.values()];
    if (pendingOps.length > 0) {
      await Promise.race([
        Promise.all(pendingOps),
        new Promise<void>((r) => { const t = setTimeout(r, 300); t.unref?.(); }),
      ]);
    }
    if (this.ownedUdsClient) await this.ownedUdsClient.close();
  }
}

export function createGatewayNodeWssBridge(opts: GatewayNodeWssBridgeOptions = {}): GatewayNodeWssBridge {
  return new GatewayNodeWssBridge(opts);
}
