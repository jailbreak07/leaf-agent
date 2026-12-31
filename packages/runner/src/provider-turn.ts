import type { InboxPostInput } from '../../kernel/src/index.ts';
import { resolveBundledPiEntrypoints, type PolicyEffortLevel } from '../../platform/src/index.ts';
import { groupOwnerThreads, type LiveEventPublisher } from './boundary-client.ts';
import { readRuntimeSettings, type DelegateUsage } from './harness-turn-helpers.ts';
import { runAgyCliTurn } from './harness-turn-runner.ts';
import type { HarnessTurnBaseParams, TurnFailureSettlementTracker } from './harness-turn-types.ts';
import { probePiAiAvailable, stripApiModelPrefix } from './pi-core/provider.ts';
import { PROVIDER_KIND_ALIASES, resolveConfiguredProviderModel } from './provider-keys-resolver.ts';
import type { emitReleaseTurnOutcomeBestEffort } from './release-turn-outcome.ts';
import type { RunnerLoopConfig, TurnSummary } from './runner-loop.ts';
import type { BuildApiStopHistory } from './turn-settlement-core.ts';
import { TurnTrace } from './turn-trace.ts';
import type { StepBoundaryInterruptController } from './turn-watchdog.ts';
import { runBundledPiTurn } from './api-pi-turn.ts';

export interface TurnProgress {
  stepsCompleted: number;
  committedSeq: number;
  totalToolCallsCount: number;
  apiStreamEventsCount: number;
  interrupted: boolean;
  interruptReason?: string;
  finalReplyText?: string;
  failurePhase: 'acquire' | 'provider' | 'commit' | 'turn';
  apiStepInterrupt?: StepBoundaryInterruptController;
  buildStopHistory?: BuildApiStopHistory;
  settleApiTerminalFailure?: (code: 'auth_error' | 'model_access_denied' | 'model_404' | 'spend_checkpoint_failed', detail?: string) => Promise<Partial<TurnSummary>>;
  settleApiRetry?: (isAbort: boolean, reason: string, isQuotaOrRateLimit: boolean, httpStatus?: number) => Promise<Partial<TurnSummary>>;
  getRecordedTurnUsage?: () => DelegateUsage | undefined;
}

export interface ApiTurnContext extends HarnessTurnBaseParams {
  selectedProject?: string;
  progress: TurnProgress;
  config: RunnerLoopConfig;
  live: LiveEventPublisher;
  registerStepBoundaryInterrupt: NonNullable<HarnessTurnBaseParams['registerStepBoundaryInterrupt']>;
  turnIssueId?: string | null;
  turnWallStartedAt: number;
  failureSettlement: TurnFailureSettlementTracker;
  drainedInboxSeqs: number[];
  resolvedModelRaw: string;
  roleEffort?: PolicyEffortLevel;
  env: NodeJS.ProcessEnv;
  isHandshake: boolean;
  makeSummary: (status: TurnSummary['status'], extra?: Partial<TurnSummary>) => TurnSummary;
  emitApiReleaseTurnOutcome: (
    outcome: Parameters<typeof emitReleaseTurnOutcomeBestEffort>[1]['outcomeClass'],
    failureKind?: string | null, replyExcerpt?: string | null,
  ) => Promise<void>;
}

export type TurnSimulation = (ctx: ApiTurnContext, trace: TurnTrace, model: string) => Promise<TurnSummary>;

export async function runProviderTurn(ctx: ApiTurnContext, simulate?: TurnSimulation): Promise<TurnSummary> {
  const { actor, client, config, env, store, progress, peekedInbox, drainedInboxSeqs, turnId,
    leaseEpoch: activeLeaseEpoch, resolvedModelRaw, makeSummary, emitApiReleaseTurnOutcome } = ctx;
  const trace = new TurnTrace(actor, ctx.tracesDir, peekedInbox, ctx.turnIssueId);
  // Drain once so a setup error won't loop. A hint alone must not mark the request as read.
  const commitSetupFailure = async (
    idempotencyPrefix: string,
    reason: string,
    hintText: string,
  ): Promise<TurnSummary> => {
    const cliInboxSeqs = peekedInbox
      .filter((item) => item.payload?.source === 'cli')
      .map((item) => item.seq);
    const hasNonCliInbox = peekedInbox.some((item) => item.payload?.source !== 'cli');
    const cliOnly = cliInboxSeqs.length > 0 && !hasNonCliInbox;
    const holdForAutoResume = reason === 'model_not_configured' && !cliOnly;
    const drainSeqs = holdForAutoResume ? cliInboxSeqs : peekedInbox.map((i) => i.seq);
    const effectiveHintText =
      cliOnly && reason === 'model_not_configured'
        ? '尚未完成模型或编程助手配置，本次命令未执行。请先运行 `leaf setup` 完成配置后再重新执行。'
        : hintText;
    const replyTarget = actor.kind === 'root' || !actor.parentId ? 'user' : actor.parentId;
    // One turn can drain multiple questions. Reply once per originating thread,
    // ignoring passive copies and keeping ordinary chat on its own channel.
    const threads = new Set(groupOwnerThreads(peekedInbox).keys());
    if (!threads.size && !peekedInbox.every(item => item.payload?.cc === true)) threads.add(null);
    const outboundInbox = Array.from(threads, issueId => ({
      targetActorId: replyTarget,
      senderId: actor.id,
      kind: issueId ? 'issue_say' : 'message',
      ...(issueId ? { refId: issueId } : {}),
      readUrgency: 'now',
      payload: {
        text: effectiveHintText,
        reason,
        tag: reason,
        ...(cliOnly ? { terminalFailure: true } : {}),
        ...(issueId ? { issueId } : {}),
      },
    } satisfies InboxPostInput));
    for (const outbound of outboundInbox) trace.observeOutbound(outbound);
    const commitReply = await client.commitBoundary({
      actorId: config.actorId,
      turnId,
      ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
      idempotencyKey: `${idempotencyPrefix}:${config.sessionId}:${progress.committedSeq + 1}`,
      ...(holdForAutoResume
        ? (drainSeqs.length > 0 ? { drainInboxSeqs: drainSeqs } : {})
        : { actorStatus: 'idle', drainInboxSeqs: drainSeqs }),
      outboundInbox,
      turnAttemptSettlement: { status: 'failed', hadProgress: false, stepsCompleted: 0, failureReason: reason },
      ...(holdForAutoResume
        ? {
            // Keep the original non-CLI inbox rows pending while setup is incomplete.
            // The fatal quarantine makes the root quiescent, and the
            // settings/CLI setup resume path can wake it once a usable runtime
            // is ready.
            quarantine: { fatal: true, reason, countTowardsGlobalCb: false },
          }
        : {}),
    });
    progress.committedSeq = commitReply.seq;
    if (drainSeqs.length > 0) drainedInboxSeqs.push(...drainSeqs);
    progress.stepsCompleted = 0;
    progress.finalReplyText = effectiveHintText;
    await emitApiReleaseTurnOutcome('local_fault', reason, effectiveHintText);
    return makeSummary('failed', {
      reason,
      finalReplyText: effectiveHintText,
      retryAfterMs: 0,
      ...(holdForAutoResume ? { apiConfigHeld: true } : {}),
    });
  };

  // Only an explicit mock selection may run without configured credentials.
  const rawActorModelLower = (actor.model ?? '').trim().toLowerCase();
  const explicitMockRequested =
    rawActorModelLower === 'mock' ||
    rawActorModelLower.startsWith('mock/') ||
    env.LEAF_MODEL_PROVIDER?.trim().toLowerCase() === 'mock' ||
    env.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() === 'mock';
  if (
    !config.provider &&
    !explicitMockRequested &&
    (!simulate || config.rejectUnconfiguredMockFallback === true || env.LEAF_REJECT_MOCK_FALLBACK === '1')
  ) {
    return await commitSetupFailure(
      'unconfigured',
      'model_not_configured',
      '尚未完成模型或编程助手配置；完成配置或登录后将自动继续处理这条消息。',
    );
  }

  const provider = config.provider;
  if (!simulate && (!provider || provider.kind === 'mock')) {
    return runAgyCliTurn({
      ...ctx, runtimeMode: 'harness', harnessDriverId: 'mock', onEvent: config.onEvent,
    });
  }

  let effectiveApiModelRaw = resolvedModelRaw;
  // Older Settings saves removed just "api:" from the actor. Require the
  // matching full route on disk before treating a slash as routing syntax.
  if ((actor.kind === 'root') && effectiveApiModelRaw.includes('/') &&
      !/^api:/i.test(effectiveApiModelRaw) && effectiveApiModelRaw === actor.model) {
    const settings = readRuntimeSettings({ settingsPath: config.settingsPath, dbPath: config.dbPath ?? store.dbPath, env });
    const saved = settings[`model.${actor.kind}`];
    if (typeof saved === 'string' && /^api:/i.test(saved.trim()) && stripApiModelPrefix(saved) === effectiveApiModelRaw) {
      effectiveApiModelRaw = saved;
    }
  }

  // Never send placeholder sentinel `mock/leaf-agent` to a real upstream HTTP API provider.
  //     Resolve from provider-keys.json `model` or official provider default; if still unset
  //     (e.g. custom relay or Ollama with 0 pulled models), return an actionable Chinese hint.
  const lowerResolvedApiModel = effectiveApiModelRaw.trim().toLowerCase();
  const isSentinelMockApiModel =
    lowerResolvedApiModel === 'mock' || lowerResolvedApiModel.startsWith('mock/');
  const isBareApiPlaceholderModel =
    lowerResolvedApiModel === 'api' ||
    (lowerResolvedApiModel.startsWith('api:') &&
      !lowerResolvedApiModel.includes('/') &&
      Boolean(PROVIDER_KIND_ALIASES[lowerResolvedApiModel.slice('api:'.length).trim()]));
  if (
    provider && provider.kind !== 'mock' &&
    (isSentinelMockApiModel || isBareApiPlaceholderModel) &&
    (!simulate || !explicitMockRequested)
  ) {
    const normalizedKind = PROVIDER_KIND_ALIASES[provider.kind.trim().toLowerCase()];
    const fallbackApiModel = normalizedKind
      ? resolveConfiguredProviderModel(normalizedKind, env, config.env !== undefined)
      : undefined;
    if (fallbackApiModel) {
      effectiveApiModelRaw = fallbackApiModel;
    } else {
      return await commitSetupFailure(
        'missing-model',
        'model_name_required',
        '尚未设置具体模型名称，暂时无法发起模型调用（尚未向自定义端点发起连接）。\n\n请打开「设置」填写可用的模型名称（例如 Ollama 已拉取的 `qwen3:8b` / `llama3.2`，或服务商提供的模型 ID），保存后重新发送消息。',
      );
    }
  }

  const resolvedModel = stripApiModelPrefix(effectiveApiModelRaw, provider?.kind);
  if (simulate) return simulate(ctx, trace, resolvedModel);
  if (!provider) throw new Error('Missing controlled provider configuration');
  if (!probePiAiAvailable(env)) {
    return commitSetupFailure('missing-sdk', 'missing_pi_ai',
      'Optional package @earendil-works/pi-ai is not installed. Run `npm install @earendil-works/pi-ai` or set LEAF_PI_AI_PATH.');
  }
  const entry = resolveBundledPiEntrypoints();
  if (!entry) {
    return commitSetupFailure('missing-pi-runtime', 'missing_pi_coding_agent',
      'Bundled @earendil-works/pi-coding-agent is missing or incomplete. Reinstall Leaf to restore the API runtime.');
  }
  return runBundledPiTurn(ctx, trace, provider, resolvedModel, entry.rpc);
}
