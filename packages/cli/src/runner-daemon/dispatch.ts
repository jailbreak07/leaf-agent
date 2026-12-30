import crypto from 'node:crypto';
import { validateDelegateModelSyntax, type ResolvedNodeDispatchPolicy } from '../../../platform/src/index.ts';
import {
  createInboxWaitReader,
  createNodeRequirementReader,
  evaluateRunnerFallbackEligibility,
} from '../runner-daemon-helpers.ts';
import { createRunnerAffinity } from '../runner-affinity.ts';
import type { TurnSlotPriority } from '../runner-slot-manager.ts';
import {
  createGuardedModelProvider,
  handleRunnerTurnFailure,
  settleRunnerTurnSummary,
  stillDeniedCli,
  type RunnerTurnState,
  type TurnFailureFlags,
} from '../runner-turn-outcome.ts';
import type { ReadOnlyLocalStore } from '../../../runner/src/index.ts';
import type { RunnerContext } from './loop.ts';

export function createDispatchReaders(store: ReadOnlyLocalStore, soonWakeupMs: number) {
  return {
    requiresNode: createNodeRequirementReader(store),
    readInboxWaitMs: createInboxWaitReader(store, soonWakeupMs),
  };
}

export function createTurnDispatcher(
  { host, slots, opts, runnerId, dbPath, settingsPath, env, emit }: RunnerContext,
  turnState: RunnerTurnState,
  pollMs: number,
  soonWakeupMs: number,
  { requiresNode, readInboxWaitMs }: ReturnType<typeof createDispatchReaders>,
) {
  const { store, client, runtimeRegistry } = host;
  let turnCounter = 0;
  const runnerBootId = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const busySkipCooldownMs = Math.max(pollMs * 20, 1_000);

  const launchActorTurn = (
    actorId: string,
    sessionId: string,
    priority: TurnSlotPriority = 'normal',
  ): boolean => {
    const flags: TurnFailureFlags = {
      quarantinedDuringTurn: false,
      circuitBrokenDuringTurn: false,
      providerCircuitOpenDuringTurn: false,
    };
    let turnProvider: string | undefined;
    return slots.launch(
      actorId,
      sessionId,
      async ({ abort, setPhase }) => {
        const res = await host.executeTurn({
          actorId,
          sessionId,
          externalSignal: abort.signal,
          onPhaseChange: setPhase,
          wrapProvider: (effectiveProvider, ctx) => {
            turnProvider = ctx.provider;
            return createGuardedModelProvider({
              actorId,
              effectiveProvider,
              provider: ctx.provider,
              client,
              actorFailures: turnState.actorFailures,
              flags,
            });
          },
        });
        turnProvider = res.provider;

        await settleRunnerTurnSummary({
          summary: res.summary,
          actorId,
          actorName: res.actorRow?.name ?? null,
          actorKind: res.actorRow?.kind ?? null,
          parentId: res.actorRow?.parentId ?? null,
          client,
          store,
          runnerId,
          pollMs,
          busySkipCooldownMs,
          emit,
          signalWakeup: () => slots.signalWakeup(),
          state: turnState,
          flags,
          provider: res.provider,
          settingsPath: opts.settingsPath,
          dbPath,
          env,
        });
      },
      async (failedActorId, err) => {
        const errorMsg = err instanceof Error ? err.message : String(err);
        const actorRow = (() => {
          try {
            return store.actors.get(failedActorId) ?? null;
          } catch {
            return null;
          }
        })();
        await handleRunnerTurnFailure({
          client, store, runnerId, emit, state: turnState,
          actorId: failedActorId,
          actorName: actorRow?.name ?? null,
          actorKind: actorRow?.kind ?? null,
          parentId: actorRow?.parentId ?? null,
          reason: errorMsg,
          flags,
          isError: true, status: 'failed', stepsCompleted: 0,
          ...(turnProvider ? { provider: turnProvider } : {}),
        });
      },
      { priority },
    );
  };

  // Supervisor IDs are runner-1, runner-2, ... . Spread custom IDs too.
  const ordinal = /^runner-([1-9]\d*)$/.exec(runnerId);
  const affinity = createRunnerAffinity(Number(ordinal?.[1]), Number(env.LEAF_RUNNER_POOL_SIZE), pollMs);
  let workerWave = ordinal
    ? Number(ordinal[1]) - 1
    : crypto.createHash('sha256').update(runnerId).digest().readUInt32LE();

  return function dispatchCandidates(now: number, activeNodeDispatch: ResolvedNodeDispatchPolicy) {
    let sawCandidates = false;
    let dispatchedAny = false;
    let earliestCooldownUntil = Infinity;
    const excluded = new Set<string>(slots.getActiveActorIds());
    for (const [id, until] of turnState.actorCooldownUntil.entries()) {
      if (until > now) {
        excluded.add(id);
        if (until < earliestCooldownUntil) earliestCooldownUntil = until;
      } else {
        turnState.actorCooldownUntil.delete(id);
      }
    }

    const available = Math.max(slots.availableSlots(), slots.availableSlots('root'));
    if (available > 0) {
      const useFallbackFilter =
        activeNodeDispatch.mode === 'canary' || activeNodeDispatch.mode === 'active';
      const candidates: Iterable<string> = (function* (): IterableIterator<string> {
        if (!opts.findCandidateActors) {
          yield* store.iterateCandidateActors(now, excluded, soonWakeupMs);
          return;
        }
        const pageLimit = Math.max(available, 64);
        const seen = new Set<string>(excluded);
        while (true) {
          const batch = opts.findCandidateActors(now, seen, soonWakeupMs, pageLimit);
          if (!Array.isArray(batch)) {
            for (const id of batch) {
              if (!seen.has(id)) {
                seen.add(id);
                yield id;
              }
            }
            return;
          }
          let yieldedInPage = 0;
          for (const id of batch) {
            if (seen.has(id)) continue;
            seen.add(id);
            yieldedInPage += 1;
            yield id;
          }
          if (yieldedInPage === 0 || batch.length < Math.min(pageLimit, 64)) return;
        }
      })();
      const shouldDefer = affinity?.(performance.now());
      let saturated: Set<string> | undefined;
      const workers: Array<() => void> = [];
      for (const actorId of candidates) {
        if (!slots.canAcceptMore() && !slots.canAcceptMore('root')) break;
        const actorRow = store.actors.get(actorId);
        if (actorRow?.statusLine?.includes('cli_not_authorized') && stillDeniedCli(actorRow, {
          store, dbPath, settingsPath, env, policy: host.policyStore.getSnapshot().policy,
        })) continue;
        sawCandidates = true;
        const priority: TurnSlotPriority = actorRow?.kind === 'root' ? 'root' : 'normal';
        if (!slots.canAcceptMore(priority)) {
          // Only the store guarantees root-first ordering. A busy root
          // slot must never hide candidates for idle worker slots.
          if (priority === 'normal' && !opts.findCandidateActors) break;
          continue;
        }
        if (requiresNode(actorId, now, actorRow?.kind)) continue;
        if (runtimeRegistry && priority === 'normal') {
          const target = validateDelegateModelSyntax(actorRow?.model);
          if (target?.ok) {
            saturated ??= runtimeRegistry.getSaturatedAgentTypes();
            if (saturated.has(target.engine)) continue;
          }
        }
        let fallbackEvent: Record<string, unknown> | undefined;
        if (useFallbackFilter) {
          const waitMs = readInboxWaitMs(actorId, now);
          const decision = evaluateRunnerFallbackEligibility({
            actorKind: actorRow?.kind,
            waitMs,
            nodeDispatch: activeNodeDispatch,
          });
          if (!decision.claim) continue;
          if (decision.isFallback) {
            // Avoid taking a kernel turn just to return busy on a known-full
            // delegate pool. Recheck atomically at acquire for every path,
            // including inferred models, root overflow and concurrent polls.
            if (runtimeRegistry && priority === 'normal') {
              const target = validateDelegateModelSyntax(actorRow?.model);
              if (target?.ok) {
                saturated ??= runtimeRegistry.getSaturatedAgentTypes();
                if (saturated.has(target.engine)) continue;
              }
            }
            fallbackEvent = {
              event: 'runner.node_fallback_claim',
              ts: now,
              runnerId,
              pid: process.pid,
              actorId,
              actorKind: actorRow?.kind ?? null,
              nodeDispatchMode: decision.mode,
              waitMs: decision.waitMs,
              fallbackDelayMs: decision.fallbackDelayMs,
            };
          }
        }
        if (shouldDefer?.(actorId)) continue;
        const launch = () => {
          if (fallbackEvent) emit(fallbackEvent);
          turnCounter += 1;
          if (launchActorTurn(actorId, `${runnerId}:${runnerBootId}:s${turnCounter}`, priority)) {
            dispatchedAny = true;
          }
        };
        if (priority === 'root') launch();
        else {
          workers.push(launch);
          if (workers.length >= 4 * slots.availableSlots()) break;
        }
      }
      // Rotate a bounded window of eligible workers in slot-sized batches.
      // Advance after dispatch so a single runner also revisits the oldest batch.
      const count = Math.min(slots.availableSlots(), workers.length);
      if (count > 0) {
        const start = (workerWave++ * count) % workers.length;
        for (let i = 0; i < count; i++) workers[(start + i) % workers.length]!();
      }
    }
    return { sawCandidates, dispatchedAny, earliestCooldownUntil };
  };
}
