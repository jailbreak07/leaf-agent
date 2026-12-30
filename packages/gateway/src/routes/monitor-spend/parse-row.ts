import {
  isCanonicalCliFamily,
  isLoopbackBaseUrl,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
} from '../../../../platform/src/index.ts';
import { localModels } from '@leaf/platform/provider-descriptors';
import {
  estimateEquivalentCostCents,
  extractPromptTokensFromTuple,
  normalizeAttributedIssueId,
  parseExtractedJsonTuple,
  type SpendMessageRow,
} from '../../../../store/src/index.ts';
import type { ParsedSpendTurn, SpendRowKind } from './types.ts';

// Historical spend rows used the model prefix for both engine and model.
// The generic "local" prefix is only valid before a slash in a model name.
const LOCAL_ENGINES = new Set<string>(localModels.flatMap(row => row.aliasesByInput.modelPrefix));
const LOCAL_MODEL_PREFIXES = [...LOCAL_ENGINES, 'local'].map(id => id + '/');

export function parseSpendMessageRow(
  m: SpendMessageRow,
  frozenModel: (prefix: string) => string,
): ParsedSpendTurn {
  const createdAt = Number(m.created_at ?? 0);
  const tuple = parseExtractedJsonTuple(m.ext);
  const parsed = extractPromptTokensFromTuple(tuple);
  const costCents = Math.max(0, Number(m.cost_cents ?? 0));
  const hasTokens =
    parsed.promptTokens > 0 ||
    parsed.cacheReadTokens > 0 ||
    parsed.cacheWriteTokens > 0 ||
    parsed.outputTokens > 0;
  const rawSubEst =
    typeof tuple?.[17] === 'number' && Number.isFinite(tuple[17]) && tuple[17] >= 0
      ? tuple[17]
      : null;
  if (costCents <= 0 && !hasTokens && !rawSubEst) {
    return {
      createdAt,
      ignored: true,
      actorId: m.actor_id,
      modelKey: 'unknown',
      issueId: null,
      rowKind: 'billed',
      costCents: 0,
      subEstCents: 0,
      promptTokens: parsed.promptTokens,
      uncachedInputTokens: 0,
      cacheReadTokens: parsed.cacheReadTokens,
      cacheWriteTokens: 0,
      outputTokens: 0,
      pricingUnknown: false,
    };
  }

  const rawMetaModel = tuple?.[15] ?? tuple?.[20];
  const metaModel = typeof rawMetaModel === 'string' && rawMetaModel.trim() ? rawMetaModel.trim() : null;
  let modelKey = metaModel || (typeof tuple?.[21] === 'string' && frozenModel(tuple[21])) || 'unknown';
  const issueId = tuple?.[14] == null ? undefined : normalizeAttributedIssueId(tuple[14]);
  const rawBillingMode = typeof tuple?.[16] === 'string' ? tuple[16].trim().toLowerCase() : null;
  const rawLocalFree = tuple?.[18] === true || tuple?.[18] === 1 || tuple?.[18] === 'true';
  const rawBaseUrl = tuple?.[19];
  const rawPricingUnknown = tuple?.[22] === true || tuple?.[22] === 1 || tuple?.[22] === 'true';
  const rawEngine = typeof tuple?.[13] === 'string' ? tuple[13].trim().toLowerCase() : '';
  // Older runners persisted the unset-model placeholder even after a real
  // CLI turn. Require matching execution evidence before repairing attribution.
  if (metaModel === 'mock/leaf-agent' && typeof tuple?.[23] === 'string') {
    const cli = parseCanonicalCliDriverName(tuple[23]);
    if (isCanonicalCliFamily(cli) && rawEngine === `pool:${cli}`) modelKey = cli;
  } else if (metaModel) {
    const parsedDefault = parseCliPrefixFromModel(metaModel);
    if (
      parsedDefault &&
      !parsedDefault.strippedModel &&
      (rawEngine === `pool:${parsedDefault.cli}` || rawEngine === `delegate:${parsedDefault.cli}`)
    ) {
      modelKey = parsedDefault.cli;
    }
  }
  const modelLower = modelKey.trim().toLowerCase();
  const isMock = rawEngine === 'mock' || modelLower === 'mock' || modelLower.startsWith('mock/');
  const isLocalFree =
    costCents === 0 &&
    (rawBillingMode === 'local_free' ||
      rawLocalFree ||
      isLoopbackBaseUrl(rawBaseUrl) ||
      LOCAL_MODEL_PREFIXES.some(prefix => modelLower.startsWith(prefix)) ||
      LOCAL_ENGINES.has(rawEngine));

  let rowKind: SpendRowKind;
  let subEstCents = 0;
  if (isLocalFree) {
    rowKind = 'local_free';
  } else if (costCents > 0 || rawBillingMode === 'billed') {
    rowKind = 'billed';
  } else if (!isMock && (hasTokens || rawSubEst)) {
    rowKind = 'subscription_estimated';
    subEstCents =
      (rawSubEst !== null && (rawSubEst > 0 || !hasTokens))
        ? rawSubEst
        : estimateEquivalentCostCents(modelKey, {
            uncachedInputTokens: parsed.uncachedInputTokens,
            cacheReadTokens: parsed.cacheReadTokens,
            cacheWriteTokens: parsed.cacheWriteTokens,
            outputTokens: parsed.outputTokens,
          });
  } else {
    rowKind = 'billed';
  }

  return {
    createdAt,
    ignored: false,
    actorId: m.actor_id,
    modelKey,
    issueId,
    rowKind,
    costCents,
    subEstCents,
    promptTokens: parsed.promptTokens,
    uncachedInputTokens: parsed.uncachedInputTokens,
    cacheReadTokens: parsed.cacheReadTokens,
    cacheWriteTokens: parsed.cacheWriteTokens,
    outputTokens: parsed.outputTokens,
    pricingUnknown: rawPricingUnknown,
  };
}
