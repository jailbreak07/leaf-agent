import type { TurnTrace } from './turn-trace.ts';
import { captureWorldRuntime } from './world-capabilities.ts';
import { formatHydratedUserEntryContent } from './api-turn-context.ts';
import {
  extractApiModelFromDelegatePrefix,
  parseApiTargetSpec,
  parseCliPrefixFromModel,
  stripApiModelPrefix,
} from '../../platform/src/index.ts';
import { inboxReplayPayload } from '../../store/src/index.ts';
import { formatRecoveryNotice, readRuntimeSettings } from './harness-turn-runner.ts';
import { readRuntimePolicy } from './prompt-builder.ts';
import {
  approxTokenCount, clearEmittedCompactHints, executeAutoCompact, extractRecentToolTurnTail,
  isCompactOwnerInput, isPriorityOwnerDirectiveText, truncateMiddle,
} from './pi-core/compact.ts';
import type { FrozenHead } from './pi-core/freeze.ts';
import { ContextWindowExceededError } from './pi-core/key-pool.ts';
import type { ModelMessage, ModelProvider, ModelResponse } from './pi-core/provider.ts';
import { buildWorldSnapshot, type WorldBackgroundCommandsState } from './world-snapshot.ts';
import type { InboxRecord } from './store-ro.ts';
import type { ApiGenerate } from './api-harness-driver.ts';
import { buildStepRequestMessages, createApiView, estHeadTokens, hydrateTurnContext } from './api-turn-context.ts';
import type { ApiTurnContext } from './api-turn.ts';

const BARE_CLAUDE_CLI_ALIAS_RE = /^(?:sonnet|opus|haiku)(?:$|[-._\d])/;

function inferBareApiProvider(lowerModel: string): 'openai' | 'anthropic' | 'gemini' | null {
  if (lowerModel.startsWith('claude') || BARE_CLAUDE_CLI_ALIAS_RE.test(lowerModel)) return 'anthropic';
  if (
    lowerModel.startsWith('gpt-') ||
    lowerModel.startsWith('gpt5') ||
    lowerModel.startsWith('codex') ||
    /^o[1-9](?:$|[-._])/.test(lowerModel)
  ) {
    return 'openai';
  }
  if (lowerModel.startsWith('gemini')) return 'gemini';
  return null;
}

/**
 * Resolves an API-compatible lightweight tool model for compaction summarization from
 * `policy.roleModels.tool.model` (preferred) or `settings['model.tool']`.
 * Returns `null` when unset, set to `auto`/`default`, or incompatible with the active API provider.
 */
export function resolveApiCompactToolModel(params: {
  providerKind: ModelProvider['kind'];
  env?: NodeJS.ProcessEnv;
  dbPath?: string;
  policyFilePath?: string;
  settingsPath?: string;
  policy?: { roleModels?: { tool?: { model?: string } } } | null;
  settings?: Record<string, unknown> | null;
}): string | null {
  const env = params.env ?? process.env;
  const policy =
    params.policy !== undefined
      ? params.policy
      : readRuntimePolicy(env, { dbPath: params.dbPath, policyFilePath: params.policyFilePath });
  const settings =
    params.settings !== undefined
      ? params.settings
      : readRuntimeSettings({ settingsPath: params.settingsPath, dbPath: params.dbPath, env });
  const rawCandidate =
    (typeof policy?.roleModels?.tool?.model === 'string' && policy.roleModels.tool.model.trim()) ||
    (typeof settings?.['model.tool'] === 'string' && settings['model.tool'].trim()) ||
    '';
  if (!rawCandidate) return null;
  const lower = rawCandidate.toLowerCase();
  if (lower === 'auto' || lower === 'default') return null;

  const unwrapped = lower.startsWith('delegate:')
    ? extractApiModelFromDelegatePrefix(rawCandidate)
    : rawCandidate;
  if (!unwrapped) return null;
  const unwrappedLower = unwrapped.toLowerCase();
  if (parseCliPrefixFromModel(unwrapped)) return null;

  if (unwrappedLower === 'mock' || unwrappedLower.startsWith('mock/')) {
    return params.providerKind === 'mock' ? unwrapped : null;
  }

  const parsedApi = parseApiTargetSpec(unwrapped);
  if (parsedApi) {
    if (params.providerKind === 'mock') {
      return parsedApi.model || null;
    }
    if (params.providerKind === 'custom') {
      if (parsedApi.provider && parsedApi.provider !== 'custom') {
        if (unwrappedLower.startsWith('api:')) return null;
        return unwrapped;
      }
      return parsedApi.model ? stripApiModelPrefix(unwrapped, 'custom') : null;
    }
    if (parsedApi.provider && parsedApi.provider !== params.providerKind) {
      return null;
    }
    if (!parsedApi.model) return null;
    const stripped = stripApiModelPrefix(unwrapped, params.providerKind);
    const bareVendor = !stripped.includes('/') && !stripped.includes(':')
      ? inferBareApiProvider(stripped.toLowerCase())
      : null;
    if (bareVendor && bareVendor !== params.providerKind) return null;
    if (BARE_CLAUDE_CLI_ALIAS_RE.test(stripped.toLowerCase())) return null;
    return stripped || null;
  }

  if (unwrapped.includes('/') || unwrapped.includes(':')) {
    return params.providerKind === 'custom' || params.providerKind === 'mock' ? unwrapped : null;
  }
  if (BARE_CLAUDE_CLI_ALIAS_RE.test(unwrappedLower)) return null;
  if (params.providerKind === 'openai' || params.providerKind === 'anthropic' || params.providerKind === 'gemini') {
    const inferred = inferBareApiProvider(unwrappedLower);
    if (inferred && inferred !== params.providerKind) return null;
  }
  return unwrapped;
}

export async function compactApiView(params: {
  ctx: ApiTurnContext;
  trace: TurnTrace;
  view: ReturnType<typeof createApiView>;
  modelMessages: ModelMessage[];
  frozen: FrozenHead;
  contextWindowTokens: number;
  compactHintScopeKey: string;
  resetFrozenHeadAfterCompact: (sessionId: string, anchor: string) => FrozenHead;
  resolvePendingInboxRecords: () => InboxRecord[];
  providerKind: ModelProvider['kind'];
  generate: ApiGenerate;
  checkpoint: (usage: ModelResponse['usage']) => Promise<void>;
  step: number;
  stepRecoveryBanner: string | null;
  reactive: boolean;
  backgroundCommands?: WorldBackgroundCommandsState;
}): Promise<void> {
  const { ctx, view, modelMessages, frozen, contextWindowTokens, compactHintScopeKey, resetFrozenHeadAfterCompact,
    resolvePendingInboxRecords, providerKind, generate, checkpoint, step, stepRecoveryBanner, reactive,
    backgroundCommands } = params;
  const { config, actor, env, store, client, isHandshake, turnId, leaseEpoch: activeLeaseEpoch, readTraceBodies, progress } = ctx;
  view.autoCompactCount += 1;
  // Replay budgeting: collect ALL not-yet-sampled inbox claims (both initial step claims
  // in `pendingInboxPersist` and mid-turn `tool_result_note` updates in `unsampledMidTurnUpdates`)
  // BEFORE running auto-compact so we budget unsampled claims FIRST and exclude duplicate pending
  // text from the compacted handoff summary.
  const preservedPendingClaims = [...view.pendingInboxPersist];
  const preservedMidTurnUpdates = [...view.unsampledMidTurnUpdates];
  const preservedPendingMessages: ModelMessage[] = preservedPendingClaims.map((u) => ({
    role: 'user',
    content:
      u.renderedEnvelope ??
      formatHydratedUserEntryContent(u.id, 'user', u.text, u.senderId, {
        actor,
        store,
        env,
        inboxKind: u.inboxKind,
        refId: u.refId,
        createdAt: u.createdAt,
        deliverAt: u.deliverAt,
        dedupKey: u.dedupKey,
        payload: u.inboxPayloadMeta,
        workerCtx: u.workerCtx,
        targetActorId: config.actorId,
        allowPreEnveloped: false,
      }),
    ...(u.attachments && u.attachments.length > 0 ? { attachments: u.attachments } : {}),
  }));
  const preservedMidTurnMessages: ModelMessage[] = preservedMidTurnUpdates.map((u) => ({
    role: 'user',
    content: u.renderedEnvelope,
  }));
  const allUnsampledClaimMessages: ModelMessage[] = [
    ...preservedPendingMessages,
    ...preservedMidTurnMessages,
  ];
  // Keep other chats' stopped inputs out of both the summary and the replay.
  // They remain available if the Owner returns to that conversation.
  const visibleEntries = (id: string) => store.view.entries(id, true)
    .filter(entry => !view.hiddenStopEntryIds.has(entry.entryId));
  const activeViewBeforeCompact = visibleEntries(config.actorId);
  const worldBlockForBudget = !isHandshake
    ? buildWorldSnapshot(store, actor, {
        runtime: actor.kind === 'root' ? captureWorldRuntime(ctx) : undefined,
        ...(backgroundCommands ? { backgroundCommands } : {}),
      })
    : null;
  const estWithTransient = (msgs: readonly ModelMessage[], head: FrozenHead): number =>
    estHeadTokens(buildStepRequestMessages(msgs, stepRecoveryBanner, worldBlockForBudget), head);
  const baseWithTransientTokens = estWithTransient([], frozen);
  const claimsWithTransientTokens =
    allUnsampledClaimMessages.length > 0
      ? estWithTransient(allUnsampledClaimMessages, frozen)
      : baseWithTransientTokens;
  const minHandoffReserveTokens = 96;
  const canReplayClaimsVerbatim =
    allUnsampledClaimMessages.length > 0 &&
    claimsWithTransientTokens + minHandoffReserveTokens <= contextWindowTokens;
  // When there is zero prior activeView history and either (a) pending claims exceed the local
  // context window or (b) the provider already rejected the request reactively with
  // context_length_exceeded (e.g. tokenizer underestimation / smaller upstream window), we MUST
  // compact the unsampled claims rather than emitting an empty handoff + replaying them verbatim
  // (which would make the retry prompt strictly larger and skip LLM summarization).
  const compactOversizedWithoutHistory =
    allUnsampledClaimMessages.length > 0 &&
    (!canReplayClaimsVerbatim || reactive) &&
    activeViewBeforeCompact.length === 0;
  // STOP preservation: when compacting a multi-message initial inbox batch with zero prior
  // history (e.g. reactive overflow or oversized batch `[big, STOP]`), split out priority/compact
  // Owner directives (like standalone STOP) so they are NEVER summarized away or dropped by
  // lossy LLM summaries or deterministic fallback, while single-message oversized inputs still
  // compact cleanly with zero view_entries duplication.
  let pinnedPendingClaims: typeof preservedPendingClaims = [];
  let pinnedPendingMessages: ModelMessage[] = [];
  let compactPendingClaims: typeof preservedPendingClaims = preservedPendingClaims;
  let compactPendingMessages: ModelMessage[] = preservedPendingMessages;
  if (compactOversizedWithoutHistory && preservedPendingClaims.length > 1) {
    const pinnedIndices = new Set<number>();
    for (let idx = 0; idx < preservedPendingClaims.length; idx += 1) {
      const claim = preservedPendingClaims[idx]!;
      const isOwner = isCompactOwnerInput(claim);
      const hasAttachments = Boolean(claim.attachments && claim.attachments.length > 0);
      // Never pin claims carrying binary attachments verbatim — they must flow through
      // compaction so reactive attachment stripping and text-floor budget checks apply
      // (priority Owner directives are still preserved verbatim by Layer 1.5 + missingDirectives).
      if (
        isOwner &&
        !hasAttachments &&
        (isPriorityOwnerDirectiveText(claim.text) || approxTokenCount(claim.text) <= 256)
      ) {
        pinnedIndices.add(idx);
      }
    }
    if (pinnedIndices.size > 0 && pinnedIndices.size < preservedPendingClaims.length) {
      const candPinnedMsgs = preservedPendingMessages.filter((_, idx) => pinnedIndices.has(idx));
      if (estWithTransient(candPinnedMsgs, frozen) + minHandoffReserveTokens <= contextWindowTokens) {
        pinnedPendingClaims = preservedPendingClaims.filter((_, idx) => pinnedIndices.has(idx));
        pinnedPendingMessages = candPinnedMsgs;
        compactPendingClaims = preservedPendingClaims.filter((_, idx) => !pinnedIndices.has(idx));
        compactPendingMessages = preservedPendingMessages.filter((_, idx) => !pinnedIndices.has(idx));
      }
    }
  }
  const compactableClaimTextTokens = compactPendingMessages.reduce(
    (sum, m) => sum + approxTokenCount(m.content),
    0,
  );
  // Exclude `pendingInbox` from compacted handoff text whenever claims will be replayed separately
  // (either verbatim when they fit, or budgeted separately after old-history compaction).
  const excludePendingFromSummary =
    allUnsampledClaimMessages.length > 0 && !compactOversizedWithoutHistory;
  let compactMaxSummaryTokens: number | undefined;
  if (compactOversizedWithoutHistory) {
    const pinnedTokens =
      pinnedPendingMessages.length > 0
        ? Math.max(0, estWithTransient(pinnedPendingMessages, frozen) - baseWithTransientTokens)
        : 0;
    const windowBudget = contextWindowTokens - baseWithTransientTokens - pinnedTokens - 96;
    // Budget reactive shrinkage strictly on text tokens (excluding attachment estimates) so
    // binary attachments cannot inflate the text summary cap.
    const reactiveShrinkCap =
      reactive && canReplayClaimsVerbatim && compactableClaimTextTokens > 128
        ? Math.floor(compactableClaimTextTokens * 0.5)
        : windowBudget;
    compactMaxSummaryTokens = Math.max(64, Math.min(windowBudget, reactiveShrinkCap));
  } else if (canReplayClaimsVerbatim) {
    compactMaxSummaryTokens = Math.max(
      64,
      contextWindowTokens - claimsWithTransientTokens - 48,
    );
  } else if (allUnsampledClaimMessages.length > 0 && activeViewBeforeCompact.length > 0) {
    compactMaxSummaryTokens = Math.max(
      64,
      Math.min(256, Math.floor(Math.max(0, contextWindowTokens - baseWithTransientTokens) * 0.15)),
    );
  }

  const fitHandoffContent = (
    handoffMsg: ModelMessage,
    otherMsgs: readonly ModelMessage[],
    head: FrozenHead,
    minTextTokens = 16,
  ): boolean => {
    if (estWithTransient([handoffMsg, ...otherMsgs], head) <= contextWindowTokens) return true;
    const fixedTokens = estWithTransient([{ ...handoffMsg, content: '' }, ...otherMsgs], head);
    const floor = Math.max(16, minTextTokens);
    let budget = contextWindowTokens - fixedTokens - 16;
    if (budget < floor) return false;
    for (let iter = 0; iter < 6 && budget >= floor; iter += 1) {
      handoffMsg.content = truncateMiddle(handoffMsg.content, budget);
      const cur = estWithTransient([handoffMsg, ...otherMsgs], head);
      if (cur <= contextWindowTokens) return true;
      const overshoot = cur - contextWindowTokens;
      const nextBudget = budget - Math.max(16, overshoot + 8);
      if (nextBudget < floor) break;
      budget = nextBudget;
    }
    return estWithTransient([handoffMsg, ...otherMsgs], head) <= contextWindowTokens;
  };

  const latestPendingOwner = preservedPendingClaims.findLast(isCompactOwnerInput);
  const result = await executeAutoCompact({
    actorId: config.actorId, sessionId: config.sessionId, step, attempt: view.autoCompactCount,
    contextWindowTokens,
    ...(compactMaxSummaryTokens !== undefined ? { maxSummaryTokens: compactMaxSummaryTokens } : {}),
    excludePendingFromSummary,
    replayingOwnerInput: preservedMidTurnUpdates.some(isCompactOwnerInput) ||
      Boolean(latestPendingOwner && (excludePendingFromSummary || pinnedPendingClaims.includes(latestPendingOwner))),
    turnId,
    ...(activeLeaseEpoch !== undefined ? { leaseEpoch: activeLeaseEpoch } : {}),
    store: {
      getActiveViewEntries: visibleEntries,
      getMessage: (id) => {
        const msg = store.messages.get(id);
        // Native and older history can lack the persisted API rendering.
        // Rebuild it under the same read snapshot, using sender metadata.
        if (msg?.role !== 'user' || msg.meta?.renderedEnvelope || !msg.meta?.senderId) return msg;
        const meta = msg.meta;
        const renderedEnvelope = formatHydratedUserEntryContent(id, msg.kind,
          typeof meta.content === 'string' ? meta.content : msg.summary, String(meta.senderId), {
            actor, store, env,
            inboxKind: typeof meta.inboxKind === 'string' ? meta.inboxKind : msg.kind,
            createdAt: typeof meta.inboxCreatedAt === 'number' ? meta.inboxCreatedAt : msg.createdAt,
            payload: inboxReplayPayload({ ...meta, discovery: undefined }),
            allowPreEnveloped: false,
          });
        return { ...msg, meta: { ...meta, renderedEnvelope } };
      },
      withReadSnapshot: (fn) => store.withReadSnapshot(fn),
      readActorContextSnapshot: (id) => store.readActorContextSnapshot(id),
    },
    pendingInbox: excludePendingFromSummary ? [] : compactPendingClaims,
    modelMessages,
    fallbackNextViewPos: view.nextViewPos,
    commitCompact: (compact) => client.commitCompact(view.hiddenStopEntryIds.size
      ? { ...compact, keepIds: [...view.hiddenStopEntryIds] } : compact),
    summarizeWithLlm: async (prompt, snapshot) => {
      // Bind LLM summarizer input strictly to the exact MVCC snapshot being compacted!
      // When `excludePendingFromSummary` is true, summarize ONLY the historical `snapshot.entries`
      // so unsampled pending claims are never duplicated into the handoff note.
      if (excludePendingFromSummary && (!snapshot || snapshot.entries.length === 0)) {
        return null;
      }
      const needsFreshSnapshotMessages = Boolean(
        snapshot &&
          snapshot.entries.length > 0 &&
          (excludePendingFromSummary ||
            pinnedPendingClaims.length > 0 ||
            snapshot.casAttempt > 0 ||
            (snapshot.expectedContextGeneration !== undefined &&
              snapshot.expectedContextGeneration !== view.snapshot.contextGeneration) ||
            (snapshot.watermarkPos !== undefined &&
              snapshot.watermarkPos !== view.snapshot.viewWatermarkPos)),
      );
      const baseSummaryMessages: ModelMessage[] = needsFreshSnapshotMessages
        ? snapshot!.entries.map((entry) => ({
            role: entry.kind === 'assistant' ? 'assistant' : 'user',
            content: entry.renderedEnvelope ?? (entry.kind === 'input' || entry.kind === 'message'
              ? formatHydratedUserEntryContent(entry.id, entry.kind, entry.text, entry.from, { actor, store, env })
              : entry.text),
          }))
        : modelMessages;
      if (estHeadTokens(baseSummaryMessages, frozen) > contextWindowTokens) {
        return null;
      }
      const compactToolModel = resolveApiCompactToolModel({
        providerKind,
        env,
        dbPath: config.dbPath ?? store.dbPath,
        policyFilePath: config.policyFilePath,
        settingsPath: config.settingsPath,
      });
      const summaryMessages: ModelMessage[] = [...baseSummaryMessages, { role: 'user', content: prompt }];
      let res: ModelResponse;
      if (compactToolModel && compactToolModel !== frozen.spec.model) {
        try {
          res = await generate({
            model: compactToolModel, sessionId: frozen.spec.sessionId, system: frozen.system,
            messages: summaryMessages,
            tools: frozen.tools, toolChoice: 'none', maxTokens: 4096, stream: false,
          });
        } catch (err: unknown) {
          const isAbortOrSpend =
            ctx.turnAbort?.signal?.aborted ||
            progress.interrupted ||
            (err instanceof Error &&
              (err.name === 'AbortError' || (err as { code?: string }).code === 'SPEND_CHECKPOINT_FAILED'));
          if (isAbortOrSpend) throw err;
          res = await generate({
            model: frozen.spec.model, sessionId: frozen.spec.sessionId, system: frozen.system,
            messages: summaryMessages,
            tools: frozen.tools, toolChoice: 'none', maxTokens: 4096, stream: false,
          });
        }
      } else {
        res = await generate({
          model: frozen.spec.model, sessionId: frozen.spec.sessionId, system: frozen.system,
          messages: summaryMessages,
          tools: frozen.tools, toolChoice: 'none', maxTokens: 4096, stream: false,
        });
      }
      await checkpoint(res.usage);
      return res.text || null;
    },
  });

  const compactMsg = store.messages.get(result.compactNoteId);
  const compactNotice = formatRecoveryNotice({
    reason: 'compact_handoff',
    boundary: result.compactNoteId,
    tsMs: compactMsg?.createdAt,
  });
  const compactContent =
    result.handoffBody.startsWith('<recovery-notice') || result.handoffBody.startsWith('<compact-handoff>')
      ? result.handoffBody
      : `${compactNotice}\n<compact-handoff>\n${result.handoffBody}\n</compact-handoff>`;
  const rawPreservedTail = extractRecentToolTurnTail(
    modelMessages, Math.max(128, Math.min(2048, Math.floor(contextWindowTokens * 0.25))),
  );
  // Re-hydrate post-compact active entries from DB so post-watermark concurrent
  // notes preserved by `context.ts` are NEVER dropped — AND if an intervening external compact (e.g. G12)
  // landed between our G11 commit and rehydration, adopt G12 cleanly (its own anchor, active messages,
  // and still-pending claims) without mixing G11's anchor or pre-G11 tool tail!
  const postCompactHydrated = hydrateTurnContext({
    trace: params.trace, store,
    actorId: config.actorId,
    peekedInbox: [],
    hiddenStopEntryIds: view.hiddenStopEntryIds,
    readTraceBodies,
    env,
  });
  const postCompactSnap = postCompactHydrated.snapshot;
  const commitGen = result.contextGeneration;
  const interveningExternalCompact = Boolean(
    postCompactSnap.compactBoundaryId !== 'genesis' &&
      ((commitGen !== undefined && postCompactSnap.contextGeneration > commitGen) ||
        (commitGen !== undefined &&
          postCompactSnap.contextGeneration === commitGen &&
          postCompactSnap.compactBoundaryId !== result.compactNoteId)),
  );
  const assertWithinContextWindow = (frozen: FrozenHead): void => {
    const postTokens = estWithTransient(modelMessages, frozen);
    if (postTokens > contextWindowTokens) {
      progress.failurePhase = 'provider';
      throw new ContextWindowExceededError({
        provider: providerKind, model: frozen.spec.model,
        estimatedTokens: postTokens, contextWindow: contextWindowTokens,
      });
    }
  };
  if (interveningExternalCompact) {
    const externalRehydrated = hydrateTurnContext({
      trace: params.trace, store,
      actorId: config.actorId,
      peekedInbox: resolvePendingInboxRecords(),
      hiddenStopEntryIds: view.hiddenStopEntryIds,
      readTraceBodies,
      env,
    });
    modelMessages.splice(0, modelMessages.length, ...externalRehydrated.modelMessages);
    const nextFrozen = resetFrozenHeadAfterCompact(
      `${config.sessionId}:c${step}`,
      externalRehydrated.snapshot.compactBoundaryId,
    );
    assertWithinContextWindow(nextFrozen);
    view.pendingInboxPersist = externalRehydrated.pendingInboxPersist;
    view.snapshot = externalRehydrated.snapshot;
    view.actorSyncSeq = Math.max(result.seq, externalRehydrated.snapshot.actorVersion);
    view.nextViewPos = externalRehydrated.snapshot.viewWatermarkPos + 1;

    view.compactNoteId = externalRehydrated.snapshot.compactBoundaryId;
    clearEmittedCompactHints(compactHintScopeKey);
    return;
  }
  const postWatermarkActiveMsgs =
    postCompactHydrated.modelMessages.length > 1
      ? postCompactHydrated.modelMessages.slice(1)
      : [];
  const handoffMessage: ModelMessage =
    postCompactHydrated.modelMessages.length > 0
      ? { ...postCompactHydrated.modelMessages[0]! }
      : { role: 'user', content: compactContent };
  const nextFrozen = resetFrozenHeadAfterCompact(`${config.sessionId}:c${step}`, result.compactNoteId);
  const nextBaseWithTransientTokens = estWithTransient([], nextFrozen);

  if (compactOversizedWithoutHistory) {
    // Oversized pending input with zero prior activeView history: `executeAutoCompact` compacted
    // the oversized non-pinned claim(s) into `handoffMessage`. Fit `handoffMessage` cleanly within
    // the exact window (including `<world>` and any pinned Owner STOP claims!) and retain only
    // un-compacted pinned claims in `pendingInboxPersist` so view_entries has zero duplication.
    const preservedAfterHandoff: ModelMessage[] = [
      ...postWatermarkActiveMsgs,
      ...pinnedPendingMessages,
      ...preservedMidTurnMessages,
    ];
    // Preserve binary/image attachments from compacted claims onto the post-compact user handoff
    // message whenever they fit cleanly with adequate text headroom AND (on reactive overflow)
    // text compaction actually shrank the prompt text (otherwise binary attachments drove the
    // overflow and must be omitted so the retry is strictly smaller).
    const compactedClaimAttachments = compactPendingClaims.flatMap((u) => u.attachments ?? []);
    if (compactedClaimAttachments.length > 0) {
      const postCompactTextTokens = approxTokenCount(handoffMessage.content);
      const textShrankMeaningfully =
        compactableClaimTextTokens > 0 &&
        postCompactTextTokens < compactableClaimTextTokens &&
        (compactableClaimTextTokens - postCompactTextTokens >= 64 ||
          postCompactTextTokens <= Math.floor(compactableClaimTextTokens * 0.8));
      const allowAttachments = !reactive || textShrankMeaningfully;
      let keptAttachments = false;
      if (allowAttachments) {
        const minAttachmentTextFloor = Math.min(minHandoffReserveTokens, postCompactTextTokens);
        const probeMsg: ModelMessage = {
          ...handoffMessage,
          attachments: [...(handoffMessage.attachments ?? []), ...compactedClaimAttachments],
        };
        if (estWithTransient([probeMsg, ...preservedAfterHandoff], nextFrozen) <= contextWindowTokens) {
          handoffMessage.attachments = probeMsg.attachments;
          keptAttachments = true;
        } else if (
          nextBaseWithTransientTokens < contextWindowTokens &&
          fitHandoffContent(probeMsg, preservedAfterHandoff, nextFrozen, minAttachmentTextFloor) &&
          approxTokenCount(probeMsg.content) >= minAttachmentTextFloor
        ) {
          handoffMessage.content = probeMsg.content;
          handoffMessage.attachments = probeMsg.attachments;
          keptAttachments = true;
        }
      }
      if (!keptAttachments) {
        const omitNote = `[compacted-attachments] ${compactedClaimAttachments.length} binary attachment(s) omitted during auto-compact to stay within context window limits.`;
        if (!handoffMessage.content.includes('[compacted-attachments]')) {
          handoffMessage.content = `${handoffMessage.content}\n\n${omitNote}`;
        }
      }
    }
    let candidate: ModelMessage[] = [handoffMessage, ...preservedAfterHandoff];
    if (
      nextBaseWithTransientTokens < contextWindowTokens &&
      estWithTransient(candidate, nextFrozen) > contextWindowTokens
    ) {
      const fitted = fitHandoffContent(handoffMessage, preservedAfterHandoff, nextFrozen);
      if (
        !fitted &&
        preservedAfterHandoff.length > 0 &&
        estWithTransient(preservedAfterHandoff, nextFrozen) <= contextWindowTokens
      ) {
        candidate = [...preservedAfterHandoff];
      }
    }
    modelMessages.splice(0, modelMessages.length, ...candidate);
    view.pendingInboxPersist = pinnedPendingClaims;
  } else {
    // Preserve every unsampled claim (initial + mid-turn `tool_result_note`) and
    // budget against the EXACT request size including `<world>` and `stepRecoveryBanner`.
    let keptTail: ModelMessage[] = [];
    let replayedMidTurnMsgs: ModelMessage[] = preservedMidTurnMessages;
    if (rawPreservedTail.length > 0) {
      const tailClone = rawPreservedTail.map((m) => ({ ...m }));
      if (preservedMidTurnUpdates.length > 0 && tailClone.at(-1)?.role === 'tool') {
        const lastTool = tailClone[tailClone.length - 1]!;
        const missingEnvelopes = preservedMidTurnUpdates
          .map((u) => u.renderedEnvelope)
          .filter((envText) => !lastTool.content.includes(envText));
        if (missingEnvelopes.length > 0) {
          const suffix = missingEnvelopes.join('\n');
          lastTool.content = lastTool.content ? `${lastTool.content}\n\n${suffix}` : suffix;
        }
        const withTail: ModelMessage[] = [
          handoffMessage,
          ...tailClone,
          ...postWatermarkActiveMsgs,
          ...preservedPendingMessages,
        ];
        if (estWithTransient(withTail, nextFrozen) <= contextWindowTokens) {
          keptTail = tailClone;
          replayedMidTurnMsgs = [];
        }
      } else if (preservedMidTurnUpdates.length === 0) {
        const withTail: ModelMessage[] = [
          handoffMessage,
          ...tailClone,
          ...postWatermarkActiveMsgs,
          ...preservedPendingMessages,
        ];
        if (estWithTransient(withTail, nextFrozen) <= contextWindowTokens) {
          keptTail = tailClone;
        }
      }
    }

    let replayedClaimsMessages: ModelMessage[] = [
      ...preservedPendingMessages,
      ...replayedMidTurnMsgs,
    ];
    let assembled: ModelMessage[] = [
      handoffMessage,
      ...keptTail,
      ...postWatermarkActiveMsgs,
      ...replayedClaimsMessages,
    ];

    // Budget claims + `<world>` FIRST: if handoff + post-watermark + claims + `<world>` exceeds
    // contextWindowTokens, drop optional tool tail, then trim handoff precisely to fit while
    // keeping all replayed claims 100% verbatim.
    if (
      nextBaseWithTransientTokens < contextWindowTokens &&
      replayedClaimsMessages.length > 0 &&
      estWithTransient(assembled, nextFrozen) > contextWindowTokens
    ) {
      if (keptTail.length > 0) {
        keptTail = [];
        replayedClaimsMessages = [...preservedPendingMessages, ...preservedMidTurnMessages];
      }
      const claimsAndActive: ModelMessage[] = [
        ...postWatermarkActiveMsgs,
        ...replayedClaimsMessages,
      ];
      if (estWithTransient(claimsAndActive, nextFrozen) <= contextWindowTokens) {
        const fitted = fitHandoffContent(handoffMessage, claimsAndActive, nextFrozen);
        assembled = fitted ? [handoffMessage, ...claimsAndActive] : [...claimsAndActive];
      } else {
        // Even without handoff, claims + `<world>` exceed window: keep handoff minimal,
        // protect priority/compact claims (e.g. Owner STOP) verbatim, and trim only oversized claims.
        handoffMessage.content = truncateMiddle(handoffMessage.content, 48);
        const protectedMask = replayedClaimsMessages.map(
          (m) => isPriorityOwnerDirectiveText(m.content) || approxTokenCount(m.content) <= 128,
        );
        const trimmableIndices = replayedClaimsMessages
          .map((_, i) => i)
          .filter((i) => !protectedMask[i]);
        const targetIndices =
          trimmableIndices.length > 0
            ? trimmableIndices
            : replayedClaimsMessages.map((_, i) => i);
        const fixedMsgs = [
          handoffMessage,
          ...postWatermarkActiveMsgs,
          ...replayedClaimsMessages.filter((_, i) => !targetIndices.includes(i)),
        ];
        let totalTrimBudget = Math.max(0, contextWindowTokens - estWithTransient(fixedMsgs, nextFrozen) - 24);
        for (let iter = 0; iter < 5; iter += 1) {
          if (totalTrimBudget < targetIndices.length * 16) break;
          const perClaimBudget = Math.max(16, Math.floor(totalTrimBudget / targetIndices.length));
          const nextClaims = replayedClaimsMessages.map((m, idx) =>
            targetIndices.includes(idx)
              ? { ...m, content: truncateMiddle(m.content, perClaimBudget) }
              : m,
          );
          const testAssembled = [handoffMessage, ...postWatermarkActiveMsgs, ...nextClaims];
          const est = estWithTransient(testAssembled, nextFrozen);
          replayedClaimsMessages = nextClaims;
          assembled = testAssembled;
          if (est <= contextWindowTokens) break;
          totalTrimBudget = Math.max(
            targetIndices.length * 16,
            totalTrimBudget - Math.max(16, est - contextWindowTokens + 16),
          );
        }
      }
    } else if (
      nextBaseWithTransientTokens < contextWindowTokens &&
      estWithTransient(assembled, nextFrozen) > contextWindowTokens
    ) {
      fitHandoffContent(handoffMessage, [...keptTail, ...postWatermarkActiveMsgs], nextFrozen);
      assembled = [handoffMessage, ...keptTail, ...postWatermarkActiveMsgs];
    }

    modelMessages.splice(0, modelMessages.length, ...assembled);
    view.pendingInboxPersist = preservedPendingClaims;
  }

  params.trace?.handoff(handoffMessage.content);
  assertWithinContextWindow(nextFrozen);
  const useHydratedSnap =
    postCompactSnap.compactBoundaryId !== 'genesis' &&
    (commitGen === undefined ||
      (postCompactSnap.contextGeneration === commitGen &&
        postCompactSnap.compactBoundaryId === result.compactNoteId));
  if (useHydratedSnap) {
    view.snapshot = postCompactSnap;
    view.actorSyncSeq = Math.max(result.seq, postCompactSnap.actorVersion);
    view.nextViewPos = postCompactSnap.viewWatermarkPos + 1;
  } else {
    view.actorSyncSeq = result.seq;
    view.nextViewPos = result.nextViewPos;
    const postCompactWm =
      typeof result.activeWatermarkPos === 'number' && Number.isFinite(result.activeWatermarkPos)
        ? result.activeWatermarkPos
        : Math.max(0, result.nextViewPos - 1);
    view.snapshot = {
      actorVersion: result.seq,
      contextGeneration: result.contextGeneration ?? view.snapshot.contextGeneration + 1,
      compactBoundaryId: result.compactNoteId,
      viewWatermarkPos: postCompactWm,
    };
  }
   view.compactNoteId = result.compactNoteId;
  clearEmittedCompactHints(compactHintScopeKey);
}
