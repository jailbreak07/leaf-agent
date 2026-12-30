// Unified local execution engine & shared attempt-recovery shell for @leaf/runner:
// - Single direct `@leaf/harness` engine for `native` (including lightweight `HarnessDriver`
//   adapter for injected `AgyCliProcessExecutor`) and `delegate-direct` modes.
// - Shared session-recovery state machine, zero-loss discarded usage accounting, and worker lifecycle settlement.

import { activatesTurnContextOnPrompt, createTurnContextTracker } from '../../../harness/src/index.ts';
import type { HarnessAttemptContextGuard } from '../harness-context-guard.ts';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deriveKernelAndDbPaths, monitorSilentTools, resolveTrustedPreconfiguredProxySocket } from '../../../execd/src/index.ts';
import {
  AgyStreamJsonDriver, oarUploadImages, classifyFailure, createHarnessSession, isDeterministicConfigRefusal, isManagedNonConfigFailureKind, ModelConfirmationError,
  localAgyHomeIsolation, normalizeToolInput, withAgyProfileArgs, prepareSeededHome, resolveEphemeralHomeRoot, resolvePersistentDelegateHomeRoot,
  resolvePersistentHomePath, subtractUsageSnapshots, UnsupportedOptionError, validContextWindow,
  type ClassifiedFailure, type ControlOutcome, type HarnessCapabilities, type HarnessDriver,
  type HarnessDriverRegistry, type HarnessFailureKind, type HarnessOpenOptions, type HarnessSandboxMode, type HarnessSession,
  type HarnessSessionSpi, type HomeIsolationOptions, type NormalizedToolInput, type QueueInput, type RawRecord, type RawSubscribeOptions,
  type ResolvedPromptInput, type RuntimeEventBody, type RuntimePermissionMode,
} from '../../../harness/src/index.ts';
import {
  allowsLocalAmbientCliEnv, createDeliverablesTurnTracker, ensureRootDeliverablesDirSync, isLocalCliProviderEnvKey,
  parseCanonicalCliDriverName, parseCliPrefixFromModel, readRuntimeStateSnapshotSync,
} from '../../../platform/src/index.ts';
import { INTERNAL_WORKLOG_META } from '../boundary-client.ts';
import {
  resolveCredentialSyncPaths,
  resolveSlotCredentialLockBase,
  snapshotSlotCredentialFiles,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
  writebackSlotCredentialsFromActorHome,
  writebackSlotCredentialsLocked,
  type CredentialFileSnapshot,
} from '../credential-lock.ts';
import { inboxImageUrls, prewarmInboxVideoKeyframes } from '../inbox-attachments.ts';
import { defaultAgyCliExecutor } from '../harness-agy-executor.ts';
import {
  isOneShotNativeActor, isSensitiveHostDaemonEnvKey, isTurnAlreadyActiveFailure, parseRootTokenExpiresAtMs, prepareAgyChildEnv,
} from '../harness-child-env.ts';
import { CTX_POST_END_CUTOFF_REASON } from '../harness-context-guard.ts';
import { executeDelegateMode } from '../harness-delegate-executor.ts';
import {
  createRunnerHarnessRegistry, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget,
  type NativeHarnessTarget, type StructuredTurnFailure, type TurnExecutionOutcome as BaseTurnExecutionOutcome,
} from '../harness-native-registry.ts';
import {
  BoundedRawRecordBuffer,
  DEFAULT_MAX_RETAINED_ENTRIES,
  DEFAULT_RETAINED_BYTES,
} from '../harness-retention.ts';
import {
  AGY_CLI_SPEC, buildAgyCliArgs, completedNativeCompaction, createBoundedEventLog, createBoundedStderrBuffer,
  createBoundedTextBuffer, DEFAULT_TURN_ERROR_MESSAGES_MAX, DEFAULT_TURN_EVENT_LOG_MAX_BYTES,
  DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES, DEFAULT_TURN_STDERR_MAX_BYTES, DEFAULT_TURN_TEXT_MAX_BYTES,
  detectStderrAccountFatalNarrow, formatAgyStreamJsonInput, formatAgyToolInputDetail,
  formatAgyToolOutputDetail, forwardDelegateEventToLive, isResumeSessionNotFoundFailure, isSessionInUseFailure, nonEmpty,
  resolveAgyToolInputSummary, resolveSessionInUseRetryDelayMs, resolveTurnEventLogLimits, resolveTurnStderrMaxBytes,
  resolveTurnTextMaxBytes, waitAbortableMs,
  type AgyCliProcessExecutor, type AgyEffortLevel, type BoundedEventLog, type BoundedStderrBuffer,
  type BoundedTurnTextAccumulator, type DelegateAccountFatalInfo,
  type DelegateExecutionResult, type DelegateUsage, type PersistedTurnStep, type PreDispatchAbortReason,
  type TurnStepCollector, type TurnStepCollectorCheckpoint,
} from '../harness-turn-helpers.ts';
import type { AgyCliTurnParams, DelegateTurnParams } from '../harness-turn-runner.ts';
import { hasExplicitContextTokensInNativeFrame } from '../harness-usage-and-fatal.ts';
import { discoveryProjectRoots, isDiscoveryRequest } from '../discovery.ts';
import { findOwningCoordinatorWorkDir, selectedRootWorkspace } from '../issue-deliverables.ts';
import { applyWorkerEnvHygiene, resolveActorReadOnlyRoots } from '../host-turn-env.ts';
import { removeWorkerTmpDir } from '../host-turn-runtime-env.ts';
import { resolveLocalRuntimeSlotId, type LocalRuntimeConfig } from '../local-runtime-env.ts';
import type { StreamEvent } from '../pi-core/provider.ts';
import { classifySlotFailure } from '../provider-error-classifier.ts';
import { startRunnerCtxProxy, type StartedRunnerCtxProxy } from '../runner-ctx-proxy.ts';
import { readPersistedSessionWatermark } from '../session-watermark.ts';
import {
  detectDeterministicConfigRejection,
  isIntentionalPreemptionInterruptReason,
  isUserStopInterruptReason,
} from '../turn-retry-policy.ts';
import type { PromptTruncationInfo, TurnTimingTracker } from '../turn-telemetry.ts';
import type { ActiveToolKeyTracker, StepBoundaryInterruptController, TurnWatchdogHandle } from '../turn-watchdog.ts';
import { errorMessage, getErrnoCode } from '../runner-primitives.ts';
import { isCumulativeSessionUsage } from '../usage-accounting.ts';
import {
  computePersistentChildEnvFingerprint,
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, waitForCloseBounded, type PersistentCliSessionHandle,
  type PersistentWorkerLifecycleManager, type WorkerLifecycleState,
} from '../worker-lifecycle.ts';

export {
  createBoundedEventLog, createBoundedStderrBuffer, createBoundedTextBuffer, createRunnerHarnessRegistry,
  defaultAgyCliExecutor, DEFAULT_TURN_EVENT_LOG_MAX_BYTES, DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES,
  DEFAULT_TURN_STDERR_MAX_BYTES, DEFAULT_TURN_TEXT_MAX_BYTES,
  executeDelegateMode, resolveHeadlessOpenSecurity, resolveNativeHarnessTarget, resolveTurnEventLogLimits,
  resolveTurnStderrMaxBytes, resolveTurnTextMaxBytes,
  type BoundedEventLog, type BoundedStderrBuffer, type BoundedTurnTextAccumulator,
  type NativeHarnessTarget, type StructuredTurnFailure,
};

export interface ResolvedNativeDriverInvocation {
  readonly driver: HarnessDriver;
  readonly driverModel: string | undefined;
}

/**
 * Handshake-only CLI switches. ACP runtimes receive their own protocol argv and
 * must not inherit stream-json flags. In particular, agy rejects
 * `--disable-slash-commands` after the `acp` subcommand with a usage error.
 */
export function resolveHandshakeExtraArgs(driverId: string, isHandshake: boolean | undefined): readonly string[] | undefined {
  return isHandshake && (driverId === 'agy-stream-json' || driverId === 'agy-cli-executor')
    ? ['--disable-slash-commands']
    : undefined;
}

/** Single authoritative native driver + effective model resolver shared by turn-runner and executeNativeMode. */
export function resolveNativeDriverInvocation(ctx: {
  harnessRegistry?: HarnessDriverRegistry; harnessDriverId?: string; driverId?: string;
  effectiveRawCli: string; resolvedModelRaw: string; actorModel?: string | null; cliModel?: string; env: NodeJS.ProcessEnv;
}): ResolvedNativeDriverInvocation {
  const registry = ctx.harnessRegistry ?? createRunnerHarnessRegistry(ctx.env);
  const lowerResolved = ctx.resolvedModelRaw.trim().toLowerCase();
  const rawActor = (ctx.actorModel ?? '').trim().toLowerCase();
  const isMockSentinel = lowerResolved === 'mock' || lowerResolved.startsWith('mock/');
  const isExplicitMock = isMockSentinel && (rawActor === 'mock' || rawActor.startsWith('mock/'));
  const explicitId = ctx.harnessDriverId ?? ctx.driverId;
  const prefix = parseCliPrefixFromModel(ctx.resolvedModelRaw);
  const fallbackCliId = !explicitId && !isExplicitMock && !prefix
    ? parseCanonicalCliDriverName(ctx.effectiveRawCli) ?? undefined
    : undefined;
  const driver = registry.require({ driverId: explicitId ?? fallbackCliId, model: ctx.resolvedModelRaw, env: ctx.env });
  const driverModel = (prefix && !prefix.strippedModel) || (isMockSentinel && driver.id !== 'mock')
    ? undefined
    : driver.normalizeModel
      ? (nonEmpty(driver.normalizeModel(ctx.resolvedModelRaw)) ?? undefined)
      : ctx.cliModel;
  return { driver, driverModel };
}

const LEGACY_EXECUTOR_CAPABILITIES: HarnessCapabilities = {
  transport: 'stdio', supportsResume: true, supportsFork: false, supportsSteer: 'none',
  supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
  supportsLiveModelSwitch: false, supportsLiveEffortSwitch: false, supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false, supportsPersistentSession: false, supportsPostEndEarlyCutoff: true, attribution: 'attributed',
  queue: { durable: false }, refusedOptions: {}, resumeSemantics: { systemPrompt: 'immediate', model: 'immediate', cwdEnforced: false },
};

/** Lightweight HarnessDriver adapter wrapping a backwards-compatible `AgyCliProcessExecutor` for unified HarnessSession execution. */
export function createAgyCliExecutorDriver(opts: {
  executor: AgyCliProcessExecutor;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxRetainedBytes?: number;
  maxRetainedEntries?: number;
}): HarnessDriver {
  const bin = nonEmpty(opts.env.LEAF_AGY_BIN) ?? nonEmpty(opts.env.LEAF_DELEGATE_AGY_BIN) ?? AGY_CLI_SPEC.defaultBin;
  return {
    id: 'agy-cli-executor', transport: 'stdio', continuationKey: 'agy',
    probe: async () => ({ driverId: 'agy-cli-executor', transport: 'stdio', available: true, bin }),
    capabilities: () => LEGACY_EXECUTOR_CAPABILITIES,
    async open(openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
      const rootSessionId = `agy-exec-${randomUUID().slice(0, 8)}`;
      let externalSessionId: string | null = openOpts.sessionId ?? null;
      let seq = 0;
      let disposed = false;
      const retained = new BoundedRawRecordBuffer({
        maxBytes: opts.maxRetainedBytes ?? DEFAULT_RETAINED_BYTES,
        maxEntries: opts.maxRetainedEntries ?? DEFAULT_MAX_RETAINED_ENTRIES,
      });
      const observers = new Set<(rec: RawRecord) => void>();
      let turnAc: AbortController | null = null;
      const emit = (rec: RawRecord) => {
        if (disposed) return;
        retained.push(rec);
        for (const obs of [...observers]) try { obs(rec); } catch {}
      };
      const emitFrame = (frameType: string, native: unknown, events: readonly RuntimeEventBody[], ts?: number) => {
        emit({ seq: ++seq, sessionId: rootSessionId, agentPath: [], receivedAt: ts ?? Date.now(), kind: 'frame', frameType, native, events });
      };
      const emitExit = (requestId: string, exitCode: number | null, signal: NodeJS.Signals | null) => {
        emit({ seq: ++seq, sessionId: rootSessionId, agentPath: [], receivedAt: Date.now(), kind: 'response', requestId, body: { status: 'exited', exitCode, signal } });
      };
      return {
        driverId: 'agy-cli-executor', rootSessionId, capabilities: LEGACY_EXECUTOR_CAPABILITIES,
        get externalSessionId() { return externalSessionId; },
        setInteractionHandler() {},
        records: () => retained.records(),
        subscribeRaw(observer: (rec: RawRecord) => void, subOpts?: RawSubscribeOptions) {
          if (disposed) return () => {};
          const highWater = seq;
          observers.add(observer);
          if (subOpts?.afterSeq !== undefined && !Number.isNaN(subOpts.afterSeq)) {
            const gap = subOpts.onGap ? retained.checkReplayGap(subOpts.afterSeq, highWater) : null;
            if (gap && subOpts.onGap) try { subOpts.onGap(gap); } catch {}
            for (const r of retained.sliceAfter(subOpts.afterSeq, highWater)) {
              if (!observers.has(observer)) break;
              try { observer(r); } catch {}
            }
          }
          return () => { observers.delete(observer); };
        },
        queue: async (q: QueueInput): Promise<ControlOutcome> => ({ ok: false, code: 'unsupported', message: 'Queue unsupported', requestId: q.inputId }),
        abort: async () => { turnAc?.abort('stop'); return { ok: true, requestId: randomUUID() }; },
        dispose: async () => {
          if (disposed) return;
          disposed = true;
          const ac = turnAc;
          turnAc = null;
          ac?.abort('close');
          observers.clear();
          retained.clear();
        },
        async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
          if (disposed) return { ok: false, code: 'unreachable', message: 'Session is disposed', requestId: input.inputId };
          const ac = new AbortController();
          turnAc = ac;
          const onAbort = () => { if (!ac.signal.aborted) ac.abort(input.signal?.reason); };
          if (input.signal?.aborted) onAbort(); else input.signal?.addEventListener('abort', onAbort, { once: true });
          const args = withAgyProfileArgs(buildAgyCliArgs({
            prompt: input.text,
            ...(openOpts.sessionId ? { resumeSessionId: openOpts.sessionId } : {}),
            ...(openOpts.model ? { model: openOpts.model } : {}),
            ...(openOpts.effort ? { effort: openOpts.effort } : {}),
            ...(openOpts.extraArgs ? { extraArgs: openOpts.extraArgs } : {}),
          }), openOpts.agyProfileDir);
          let resultText: string | undefined;
          let sawTextDelta = false;
          let hasAssistantPart = false;
          const assistantBuf = createBoundedTextBuffer(resolveTurnTextMaxBytes(openOpts.env));
          void (async () => {
            try {
              const out = await opts.executor({
                bin, args, stdin: formatAgyStreamJsonInput(input.text), cwd: openOpts.cwd, env: openOpts.env ?? {},
                signal: ac.signal, timeoutMs: opts.timeoutMs,
                onRawActivity: () => emitFrame('agy-legacy/activity', null, []),
                onEvent(ev) {
                  if (ev.type === 'session') {
                    externalSessionId = ev.sessionId;
                    emitFrame('agy/init', ev, [{ type: 'session_opened', externalSessionId: ev.sessionId, resumed: Boolean(openOpts.sessionId) }], ev.ts);
                  } else if (ev.type === 'thinking') emitFrame('agy/thinking', ev, [{ type: 'thinking_delta', text: ev.text }], ev.ts);
                  else if (ev.type === 'text_delta') { sawTextDelta = true; emitFrame('agy/text', ev, [{ type: 'text_delta', text: ev.text, provisional: false }], ev.ts); }
                  else if (ev.type === 'assistant_text') {
                    if (hasAssistantPart) assistantBuf.push('\n');
                    assistantBuf.push(ev.text);
                    hasAssistantPart = true;
                    emitFrame('agy-legacy/assistant_text', { text: ev.text }, [], ev.ts);
                  }
                  else if (ev.type === 'tool_start') {
                    emitFrame(
                      'agy/tool_start',
                      ev,
                      [{ type: 'tool_started', callId: ev.callId ?? '', toolName: ev.toolName, input: { raw: ev.input } }],
                      ev.ts,
                    );
                  }
                  else if (ev.type === 'tool_end') {
                    emitFrame(
                      'agy/tool_end',
                      ev,
                      [{
                        type: 'tool_ended',
                        callId: ev.callId ?? '',
                        toolName: ev.toolName ?? 'tool',
                        output: { raw: ev.output, isError: Boolean(ev.isError) },
                      }],
                      ev.ts,
                    );
                  }
                  else if (ev.type === 'usage') {
                    const isRes = ev.scope === 'result';
                    const nativeCtx = ev.usage.contextTokens !== undefined ? { contextTokens: ev.usage.contextTokens } : null;
                    // agy stream-json result frames report cumulative session totals across resumed turns,
                    // even when parsed via generic parseAgyStreamLine (which defaults result scope to 'turn_total').
                    const uk = isRes ? 'cumulative_session' : ev.usage.usageKind;
                    const usage = isRes && ev.usage.usageKind !== 'cumulative_session'
                      ? { ...ev.usage, usageKind: 'cumulative_session' as const }
                      : ev.usage;
                    emitFrame(
                      isRes ? 'agy/result' : 'agy/step',
                      nativeCtx,
                      [{
                        type: 'usage_updated',
                        usage,
                        ...(uk !== undefined ? { usageKind: uk } : {}),
                        ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
                      }],
                      ev.ts,
                    );
                  } else if (ev.type === 'result') {
                    if (ev.sessionId) {
                      externalSessionId = ev.sessionId;
                      emitFrame(
                        'agy/init',
                        ev,
                        [{ type: 'session_opened', externalSessionId: ev.sessionId, resumed: Boolean(openOpts.sessionId) }],
                        ev.ts,
                      );
                    }
                    if (ev.usage) {
                      const nativeCtx = ev.usage.contextTokens !== undefined ? { contextTokens: ev.usage.contextTokens } : null;
                      const uk = ev.usage.usageKind ?? 'cumulative_session';
                      const usage = ev.usage.usageKind === undefined ? { ...ev.usage, usageKind: uk } : ev.usage;
                      emitFrame(
                        'agy/result',
                        nativeCtx,
                        [{
                          type: 'usage_updated',
                          usage,
                          usageKind: uk,
                          ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
                        }],
                        ev.ts,
                      );
                    }
                    if ((ev.text ?? ev.result) !== undefined) resultText = ev.text ?? ev.result;
                  } else if (ev.type === 'error' || ev.type === 'account_fatal') {
                    const isFatal = ev.type === 'account_fatal';
                    const kind = isFatal
                      ? 'account_fatal'
                      : ev.statusCode === 401
                        ? 'auth'
                        : ev.statusCode === 429
                          ? 'rate_limited'
                          : 'unknown';
                    emitFrame('agy-legacy/error', {
                      failure: {
                        kind, message: ev.message,
                        ...(isFatal ? { code: ev.code ?? (ev.statusCode === 403 ? 'HTTP_403' : 'ACCOUNT_FATAL_403') } : ev.code ? { code: ev.code } : {}),
                        ...(ev.statusCode !== undefined ? { httpStatus: ev.statusCode } : {}), retryable: kind === 'rate_limited',
                      } satisfies ClassifiedFailure,
                    }, [], ev.ts);
                  }
                },
              });
              if (out.stderr) emitFrame('agy/stderr', null, [{ type: 'stderr_chunk', text: out.stderr }]);
              if (out.rawUnstructuredStdout?.trim()) {
                emitFrame('agy-legacy/error', { failure: { kind: 'unknown', message: out.rawUnstructuredStdout.trim(), retryable: false } satisfies ClassifiedFailure }, []);
              }
              const finalText = resultText ?? (!sawTextDelta && hasAssistantPart ? assistantBuf.toString() : undefined);
              const isTimedOut = Boolean(out.timedOut);
              const outcome: 'completed' | 'cancelled' | 'failed' = isTimedOut || out.aborted ? 'cancelled' : out.exitCode === 0 ? 'completed' : 'failed';
              emitFrame(
                'stream-json/turn_ended',
                {
                  exitCode: out.exitCode,
                  inputId: input.inputId,
                  ...(isTimedOut ? { timedOut: true } : {}),
                  ...(out.durationMs !== undefined ? { durationMs: out.durationMs } : {}),
                },
                [{ type: 'turn_ended', outcome, ...(finalText !== undefined ? { finalText } : {}) }],
              );
              emitExit(input.inputId, out.exitCode, out.signal ?? null);
            } catch (err) {
              emitFrame(
                'stream-json/turn_ended',
                { exitCode: 1, inputId: input.inputId },
                [{
                  type: 'turn_ended',
                  outcome: 'failed',
                  failure: { kind: 'unknown', message: errorMessage(err), retryable: false },
                }],
              );
              emitExit(input.inputId, 1, null);
            } finally {
              input.signal?.removeEventListener('abort', onAbort);
              assistantBuf.clear();
              if (turnAc === ac) turnAc = null;
            }
          })();
          return { ok: true, requestId: input.inputId };
        },
      };
    },
  };
}

