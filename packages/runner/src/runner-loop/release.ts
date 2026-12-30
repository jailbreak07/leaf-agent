import type { BoundaryMessageInput } from '../../../kernel/src/index.ts';
import { type BoundaryClient, ProtocolError } from '../boundary-client.ts';
import { normalizeExecutor } from '../harness-child-env.ts';
import type { TurnFailureSettlementTracker } from '../harness-turn-types.ts';
import { resolveSafeEmptyReleaseWatermarkAdvance } from '../session-watermark.ts';
import type { ReadOnlyLocalStore } from '../store-ro.ts';
import {
  DEFAULT_MAX_CONCURRENT_TURN_RELEASES,
  DEFAULT_RELEASE_RECONCILE_INTERVAL_MS,
  DEFAULT_RELEASE_RETRY_BACKOFF_MS,
  isTurnReleaseConfirmed,
  TurnReleaseReconciler,
  type TurnReleaseOptions,
} from '../turn-release-reconciler.ts';
import type { RunnerLoopConfig } from './types.ts';

const sharedClientReleaseRetryQueues = new WeakMap<
  BoundaryClient,
  { reconciler: TurnReleaseReconciler; unsubscribeDisconnect: () => void }
>();

export function getSharedClientPendingReleaseCount(client: BoundaryClient): number {
  return sharedClientReleaseRetryQueues.get(client)?.reconciler.size ?? 0;
}

export function scheduleSharedClientTurnReleaseRetry(input: {
  client: BoundaryClient;
  actorId: string;
  turnId: string;
  leaseEpoch: number | undefined;
  releaseOpts: TurnReleaseOptions | undefined;
  backoffMs?: readonly number[];
  reconcileIntervalMs?: number;
  maxConcurrency?: number;
}): void {
  const { client, actorId, turnId, leaseEpoch, releaseOpts } = input;
  if (!client.isConnected()) return;
  let queue = sharedClientReleaseRetryQueues.get(client);
  if (!queue) {
    let entryRef: { reconciler: TurnReleaseReconciler; unsubscribeDisconnect: () => void } | null = null;
    const cleanupQueue = () => {
      const current = sharedClientReleaseRetryQueues.get(client);
      if (!current || (entryRef && current !== entryRef)) return;
      sharedClientReleaseRetryQueues.delete(client);
      current.unsubscribeDisconnect();
    };
    const reconciler = new TurnReleaseReconciler({
      client,
      backoffMs: input.backoffMs ?? DEFAULT_RELEASE_RETRY_BACKOFF_MS,
      reconcileIntervalMs: input.reconcileIntervalMs ?? DEFAULT_RELEASE_RECONCILE_INTERVAL_MS,
      maxConcurrency: input.maxConcurrency ?? DEFAULT_MAX_CONCURRENT_TURN_RELEASES,
      onDrained: cleanupQueue,
    });
    const unsubscribeDisconnect = client.onDisconnect(() => {
      reconciler.clear();
      cleanupQueue();
    });
    entryRef = { reconciler, unsubscribeDisconnect };
    queue = entryRef;
    sharedClientReleaseRetryQueues.set(client, queue);
  }
  // NEVER evict or abandon unresolved owned leases due to queue capacity;
  // TurnReleaseReconciler bounds concurrent RPCs on one shared `.unref()` timer instead.
  queue.reconciler.enqueue({
    actorId,
    turnId,
    ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
    ...(releaseOpts ? { outcome: releaseOpts.outcome, ...(releaseOpts.failureReason ? { failureReason: releaseOpts.failureReason } : {}) } : {}),
  });
}

export async function releaseAcquiredTurn(opts: {
  config: RunnerLoopConfig;
  store: ReadOnlyLocalStore;
  client: BoundaryClient;
  ownsClient: boolean;
  turnId: string;
  activeLeaseEpoch: number | undefined;
  failureSettlement: TurnFailureSettlementTracker;
  stoppedApiHistory: { expectedContextGeneration: number; messages: BoundaryMessageInput[] } | undefined;
  zeroCliTouchIdleExit: boolean;
  enteredTurnExecution: boolean;
  sealedCalls: number;
}): Promise<void> {
  const {
    config, store, client, ownsClient, turnId, activeLeaseEpoch, failureSettlement,
    stoppedApiHistory, zeroCliTouchIdleExit, enteredTurnExecution, sealedCalls,
  } = opts;
  // Never downgrade an unconfirmed failure settlement to plain 'released'
  // (which would bypass retry budgets), retry transient release errors with bounded backoff,
  // and NEVER call client.close() on a shared (!ownsClient) transport (which would kill unrelated
  // concurrent actors and permanently wedge ensureConnected() via explicitlyClosed = true).
  const releaseOpts = failureSettlement.unconfirmed
    ? {
        outcome: failureSettlement.outcome,
        ...(failureSettlement.reason ? { failureReason: failureSettlement.reason } : {}),
      }
    : undefined;
  // Scoped stops are already terminal. A normal boundary cannot write their history.
  const releaseRequest = stoppedApiHistory ? { ...releaseOpts, stoppedApiHistory } : releaseOpts;
  let releaseConfirmed = false;
  let releasedByThisAttempt = false;
  for (let relAttempt = 0; relAttempt < 3; relAttempt += 1) {
    try {
      const relRes = await client.releaseTurn(config.actorId, turnId, activeLeaseEpoch, releaseRequest);
      if (isTurnReleaseConfirmed(relRes, turnId, activeLeaseEpoch)) {
        releaseConfirmed = true;
        // Distinguish `confirmed_terminal` (e.g. released:false + reason:'not_owned'/'not_active')
        // from `released_by_this_attempt` (released:true) — only the latter may advance idle CAS watermark.
        if (relRes && typeof relRes === 'object' && relRes.released === true) {
          releasedByThisAttempt = true;
        }
        break;
      }
      if (relAttempt < 2 && client.isConnected()) {
        await new Promise((r) => setTimeout(r, 25 * (relAttempt + 1)));
      }
    } catch (relErr) {
      if (
        relErr instanceof ProtocolError &&
        (relErr.code === 'TURN_NOT_OWNED' ||
          relErr.code === 'ATTEMPT_ALREADY_SETTLED' ||
          relErr.code === 'NOT_FOUND')
      ) {
        releaseConfirmed = true;
        break;
      }
      if (relAttempt < 2 && client.isConnected()) {
        await new Promise((r) => setTimeout(r, 25 * (relAttempt + 1)));
      }
    }
  }
  if (
    releasedByThisAttempt &&
    zeroCliTouchIdleExit &&
    !enteredTurnExecution &&
    sealedCalls === 0 &&
    !failureSettlement.unconfirmed &&
    activeLeaseEpoch !== undefined
  ) {
    const advance = resolveSafeEmptyReleaseWatermarkAdvance(store, config.actorId, turnId, activeLeaseEpoch);
    if (advance) {
      config.workerLifecycle?.advanceIdleEmptyReleaseWatermark(config.actorId, advance);
      const normExec = normalizeExecutor(config.delegateExecutor);
      if (normExec && typeof normExec.commitDelegateSessionWatermark === 'function') {
        await normExec
          .commitDelegateSessionWatermark({
            actorId: config.actorId,
            expectedPreviousWatermark: advance.expectedPreviousWatermark,
            watermark: advance.nextWatermark,
          })
          .catch(() => {});
      }
    }
  }
  if (!releaseConfirmed) {
    // Treat both synchronous throws and async rejections from
    // `onUnconfirmedTurnRelease` as an unresolved handoff and fall back to local
    // ownership recovery (isolated close or shared-client TurnReleaseReconciler).
    let handedOffToHost = false;
    if (config.onUnconfirmedTurnRelease) {
      try {
        await config.onUnconfirmedTurnRelease({
          actorId: config.actorId,
          turnId,
          leaseEpoch: activeLeaseEpoch,
          client,
          ownsClient,
          ...(releaseOpts ? { outcome: releaseOpts.outcome, failureReason: releaseOpts.failureReason } : {}),
        });
        handedOffToHost = true;
      } catch (handoffErr) {
        const msg = handoffErr instanceof Error ? handoffErr.message : String(handoffErr);
        process.stderr.write(
          `[runner.turn-release] onUnconfirmedTurnRelease handoff failed for ${config.actorId}/${turnId}: ${msg}; falling back to local release recovery\n`,
        );
      }
    }
    if (!handedOffToHost) {
      if (ownsClient) {
        // Safe to close ONLY an isolated per-turn client so Kernel's disconnect recovery reclaims the lease.
        await client.close().catch(() => {});
      } else {
        // Shared transport without an explicit host callback (or after handoff failure):
        // schedule non-destructive background retries without ever closing the shared client.
        scheduleSharedClientTurnReleaseRetry({
          client,
          actorId: config.actorId,
          turnId,
          leaseEpoch: activeLeaseEpoch,
          releaseOpts,
        });
      }
    }
  }
}
