import {
  mergeUiPrefs, uiSnapshot, validUiPrefs, type LeafRuntimePolicy,
  canonicalCliModelPrefix,
  formatApiWorkerModel,
  inferHarnessCli,
  isCanonicalCliFamily,
  parseApiTargetSpec,
  hasDesktopRuntimeSettings,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  resolveDelegateModelFromRolePolicy,
  resolveSettingsRuntimeMode,
  resolveSafeWorkspaceDir,
  safeRealpath,
  stripApiModelPrefix,
} from '../../../platform/src/index.ts';
import { cliCatalogIdToShortId, cliDispatchBlockReason } from '../../../node/src/index.ts';
import {
  activeDiscoveryProject,
  budgetKeys,
  queryActiveRootActorRows,
  queryHeldOrActiveActorRows,
  validBudget,
  type WireActor,
} from '../../../store/src/index.ts';
import { applyConcurrencySettings, defaultMaxConcurrent, mergeCliMaxConcurrent, validCliLimitsPatch, validMaxConcurrent } from './runner-concurrency.ts';
import { readBudgetLimits } from './workspace-budget.ts';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sendError, sendJson } from '../auth.ts';
import {
  buildWorkspacePathCheckOptions,
  checkForbiddenWorkspacePath,
  isLoopbackAddress,
  sameWorkspaceRoot,
  validateWorkspaceDirCandidate,
  type GatewayConfig,
} from '../config.ts';
import {
  findPrototypePollutionKey,
  findSecretViolation,
  isPrototypePollutionKey,
} from '../settings-store.ts';
import {
  admitAuth,
  getEphemeralUiState,
  makeHttpError,
  readEffectiveSettings,
  readEffectiveSettingsStrict,
  readJsonBody,
  reconcileSettingsOverlay,
  withRuntimeSettingsSyncQueue,
  withSettingsWriteQueue,
  type RouteContext,
  type RouteRequest,
} from './context.ts';
import { invalidateResponseCacheDomain } from './response-cache.ts';
import {
  commitStagedProviderKeyInFile,
  hasProviderKeyConfiguredInEnv,
  hasStagedProviderKeyInFile,
  isKeylessLocalProviderTarget,
  readProviderActivationTarget,
  readRedactedProviderCredentials,
  resolveAppVersionAndCommit,
  sanitizeDesktopImportsForPersistence,
  syncDefaultWorkerModel,
  syncNodeSetupPolicyBestEffort,
  setDefaultProviderInKeyFile,
  validateProviderBaseUrl,
} from './onboarding.ts';
import { checkCliRuntimeReadiness } from './onboarding-local-tools.ts';
import { validAgentSetting } from '../agent-settings.ts';
import { invalidateSyncReadDomains, publishSettingsUpdated, publishUiPrefs } from './sync-and-sse.ts';
import { RELEASE_CANARY_ACTOR_ID } from './sync-vnext-mappers.ts';
import {
  inferRootRuntimeFromModel,
  isManagedRuntimeForbiddenSettingKey,
  isManagedRuntimeMode,
  readManagedQuotaStatusForContext,
} from '../managed-runtime.ts';

const SCOPED_SETTING_SEP = '::';
const EDITOR_WRITABLE_SETTING_KEYS = new Set(['uiPrefs', 'theme']);
const VALID_TOP_LEVEL_THEMES = new Set(['system', 'light', 'dark']);
const NON_OWNER_READABLE_SETTING_KEYS = new Set([
  'uiPrefs',
  'uiPrefsUpdatedAt',
  'theme',
  'onboardingCompleted',
  'rootRuntime',
  'projectRuntime',
  'runtimeMode',
  'runtime.root',
  'runtime.project',
  'model.root',
  'defaultModel',
  'worker',
  'model.worker',
  'model.tool',
  'workerEnd',
  'providerKind',
  'activeProviderKind',
  'defaultProvider',
  'reasoningEffort',
]);
const RUNTIME_SETTING_KEYS = new Set(['projectRuntime', 'rootRuntime', 'runtimeMode', 'runtime.project', 'runtime.root']);
const OWNER_ONLY_SETTING_KEYS = new Set([
  ...budgetKeys,
  'rootRuntime',
  'projectRuntime',
  'runtimeMode',
  'defaultModel',
  'clearDefaultModel',
  'maxConcurrent',
  'cliMaxConcurrent',
  'actorRuntimes',
  'workspaceDir',
  'defaultWorkspace',
  'workFileRoots',
  'workPathAliases',
  'worker',
  'workerEnd',
  'activeProviderKind',
  'defaultProvider',
  'providerKind',
  'providerBaseUrl',
  'providerKeyStagingId',
  'customProfileId',
  'reasoningEffort',
  'compactAtTokens',
  'compactTrigger',
  'midTurnInjectMode',
  'onboardingCompleted',
  'desktop.imports',
]);
const isOwnerOnlySettingKey = (storageKey: string): boolean => {
  const { key } = decodeScopedSettingKey(storageKey);
  const trimmed = key.trim();
  return (
    OWNER_ONLY_SETTING_KEYS.has(trimmed) ||
    trimmed === 'runtime' ||
    trimmed.startsWith('runtime.') ||
    trimmed === 'runner' ||
    trimmed.startsWith('runner.') ||
    trimmed === 'model' ||
    trimmed.startsWith('model.') ||
    trimmed === 'provider' ||
    trimmed.startsWith('provider.') ||
    trimmed === 'engine' ||
    trimmed.startsWith('engine.')
  );
};
const VALID_RUNTIME_MODES = new Set([
  'api', 'agy-cli', 'agy', 'codex-cli', 'codex', 'claude-cli', 'claude', 'claude-code', 'harness',
  'opencode', 'opencode-acp', 'devin', 'devin-cli', 'devin-acp',
  'kimi', 'kimi-cli', 'kimi-acp', 'pi', 'pi-cli', 'pi-rpc',
  'oar-agy', 'oar-codex', 'oar-claude', 'oar-opencode', 'oar-devin', 'oar-kimi', 'oar-pi',
]);
const KNOWN_RUNTIME_MODEL_PREFIX_RE =
  /^(?:agy-cli\/|agy\/|codex-cli\/|codex-exec\/|codex\/|claude-cli\/|claude-code\/|claude\/|opencode-acp\/|opencode\/|devin-cli\/|devin-acp\/|devin\/|kimi-cli\/|kimi-acp\/|kimi\/|pi-cli\/|pi-rpc\/|pi\/|oar-agy\/|oar-codex\/|oar-claude\/|oar-opencode\/|oar-devin\/|oar-kimi\/|oar-pi\/|api:)/i;
const isInvalidRuntimeValue = (k: string, v: unknown): boolean =>
  (RUNTIME_SETTING_KEYS.has(k) || k.startsWith('runtime.')) && v !== undefined && v !== null &&
  (typeof v !== 'string' || !VALID_RUNTIME_MODES.has(v.trim().toLowerCase()));

function runtimeFamily(mode: unknown): string | null {
  if (typeof mode !== 'string') return null;
  const trimmed = mode.trim().toLowerCase();
  if (!trimmed) return null;
  return parseCanonicalCliDriverName(trimmed) ?? trimmed;
}

function isBareClaudeCliAlias(lower: string): boolean {
  return lower === 'sonnet' || lower === 'opus' || lower === 'haiku' || /^(?:sonnet|opus|haiku)[-._\d]/.test(lower);
}

function inferBareApiVendor(lower: string): 'openai' | 'anthropic' | 'gemini' | null {
  if (lower.startsWith('claude') || isBareClaudeCliAlias(lower)) return 'anthropic';
  if (lower.startsWith('gpt-') || lower.startsWith('gpt5') || lower.startsWith('codex') || /^o[1-9](?:$|[-._])/.test(lower)) return 'openai';
  if (lower.startsWith('gemini')) return 'gemini';
  return null;
}

export function isSettingModelIncompatibleWithRuntime(
  rawModel: string | null | undefined,
  runtimeMode: string | null | undefined,
  apiProvider?: string | null,
): boolean {
  if (typeof rawModel !== 'string' || typeof runtimeMode !== 'string') return false;
  const trimmed = rawModel.trim();
  const rt = runtimeMode.trim().toLowerCase();
  if (!trimmed || !rt || trimmed.toLowerCase() === 'default' || trimmed.toLowerCase() === 'auto') return false;
  const cli = parseCanonicalCliDriverName(rt);
  if (isCanonicalCliFamily(cli)) {
    return resolveDelegateModelFromRolePolicy(trimmed, cli) === undefined;
  }
  if (rt === 'api') {
    if (parseCliPrefixFromModel(trimmed) || resolveDelegateModelFromRolePolicy(trimmed, 'auto')) return true;
    const lower = trimmed.toLowerCase();
    if (!trimmed.includes('/') && !trimmed.includes(':')) {
      if (isBareClaudeCliAlias(lower)) return true;
      const provider = apiProvider ? parseApiTargetSpec(apiProvider)?.provider : undefined;
      if (provider && provider !== 'custom') {
        const inferred = inferBareApiVendor(lower);
        if (inferred && inferred !== provider) return true;
      }
    }
  }
  return false;
}

function isLoopbackUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return isLoopbackAddress(new URL(raw).hostname);
  } catch {
    return false;
  }
}

function isKeylessLocalBaseUrl(raw: string | undefined, providerHint?: string): boolean {
  return isLoopbackUrl(raw) || isKeylessLocalProviderTarget(raw, providerHint);
}

function normalizeApiProviderSlot(raw: string | undefined): 'openai' | 'anthropic' | 'gemini' | 'custom' | null {
  const lower = raw?.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'openai' || lower === 'anthropic' || lower === 'gemini' || lower === 'custom') return lower;
  if (lower === 'google') return 'gemini';
  if (lower === 'ollama' || lower === 'lmstudio' || lower === 'lm_studio' || lower === 'openai-compatible') return 'custom';
  return null;
}

function isUsableApiModel(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:delegate:|mock\/)/i.test(trimmed)) return false;
  if (parseCliPrefixFromModel(trimmed) || resolveDelegateModelFromRolePolicy(trimmed, 'auto')) return false;
  return !isBareClaudeCliAlias(trimmed.toLowerCase());
}

function readSettingStr(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Keep the legacy runtime aliases in lockstep whenever a global runtime mode is
 * submitted.  Older console clients sent `runtimeMode` together with
 * `rootRuntime` and relied on it as the project fallback.  Leaving an older
 * `projectRuntime` or `runtime.*` alias on disk makes later readers disagree
 * about the selected runtime.
 */
export function canonicalizeRuntimeSettingsPatch(
  patch: Record<string, unknown>,
  existing: Record<string, unknown>,
): Record<string, unknown> {
  const hasRoot = Object.hasOwn(patch, 'rootRuntime') || Object.hasOwn(patch, 'runtime.root');
  const hasProject = Object.hasOwn(patch, 'projectRuntime') || Object.hasOwn(patch, 'runtime.project');
  const hasFallback = Object.hasOwn(patch, 'runtimeMode');
  if (!hasRoot && !hasProject && !hasFallback) return patch;

  const root = (hasRoot || hasFallback)
    ? readSettingStr(patch, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
      readSettingStr(existing, 'rootRuntime', 'runtime.root', 'runtimeMode')
    : undefined;
  // An explicit runtimeMode is the old global selector.  When projectRuntime
  // is omitted, apply it to the project scope as well so a CLI -> API switch
  // cannot leave the worker side bound to the previous CLI.
  const project = readSettingStr(patch, 'projectRuntime', 'runtime.project') ??
    (hasFallback ? readSettingStr(patch, 'runtimeMode') : undefined);
  if (!root && !project) return patch;

  const next = { ...patch };
  if (root) {
    next.rootRuntime = root;
    next['runtime.root'] = root;
    if (hasFallback || Object.hasOwn(existing, 'runtimeMode')) {
      // runtimeMode remains the compatibility fallback and follows the root
      // runtime, rather than a stale value from an earlier save.
      next.runtimeMode = root;
    }
  }
  if (project) {
    next.projectRuntime = project;
    next['runtime.project'] = project;
  }
  return next;
}

export function canonicalizeRootModelSettingsPatch(patch: Record<string, unknown>): Record<string, unknown> {
  const hasRoot = Object.hasOwn(patch, 'model.root');
  const hasDefault = Object.hasOwn(patch, 'defaultModel');
  if (!hasRoot && !hasDefault) return patch;
  const next = { ...patch };
  const value = hasRoot ? patch['model.root'] : patch.defaultModel;
  next['model.root'] = value;
  next.defaultModel = value;
  return next;
}

// Policy routes are not model IDs. Only unwrap concrete API targets, leaving
// provider-only placeholders and user-entered vendor/model IDs intact.
function settingsModelId(model: string, provider?: string): string {
  if (!/^api:/i.test(model.trim()) || !model.includes('/')) return model;
  return stripApiModelPrefix(model, provider ?? parseApiTargetSpec(model)?.provider);
}

function normalizeModelSettings(settings: Record<string, unknown>, provider?: string): void {
  for (const key of ['model.root', 'model.project', 'worker', 'model.worker', 'model.tool', 'defaultModel']) {
    const model = settings[key];
    if (typeof model === 'string') settings[key] = settingsModelId(model, provider);
  }
}

function canonicalizeWorkerModelSettings(settings: Record<string, unknown>): void {
  const canonical = readSettingStr(settings, 'worker', 'model.worker', 'model.project');
  if (canonical !== undefined) {
    settings.worker = canonical;
  } else if (
    Object.prototype.hasOwnProperty.call(settings, 'model.worker') ||
    Object.prototype.hasOwnProperty.call(settings, 'model.project')
  ) {
    delete settings.worker;
  }
  delete settings['model.worker'];
  delete settings['model.project'];
}

export function applyRuntimeModeToActorModel(
  currentModel: string | null | undefined,
  newRuntimeMode: string,
  apiProvider?: string,
): string | null {
  if (typeof currentModel !== 'string') return null;
  const trimmed = currentModel.trim();
  if (!trimmed || /^(?:delegate:|mock\/)/i.test(trimmed)) return null;
  const mode = newRuntimeMode.trim().toLowerCase();
  if (!VALID_RUNTIME_MODES.has(mode)) return null;

  let baseModel = settingsModelId(trimmed, apiProvider);
  while (KNOWN_RUNTIME_MODEL_PREFIX_RE.test(baseModel)) {
    baseModel = baseModel.replace(KNOWN_RUNTIME_MODEL_PREFIX_RE, '').trim();
  }
  if (!baseModel || /^(?:delegate:|mock\/)/i.test(baseModel)) return null;

  if (mode === 'api') return baseModel;
  if (mode === 'harness') {
    if (parseCliPrefixFromModel(trimmed)) return trimmed;
    return `${canonicalCliModelPrefix(inferHarnessCli(baseModel) ?? 'agy')}/${baseModel}`;
  }
  if (mode === 'agy' || mode === 'agy-cli') return `agy-cli/${baseModel}`;
  if (mode === 'codex' || mode === 'codex-cli') return `codex-cli/${baseModel}`;
  if (mode === 'claude' || mode === 'claude-cli' || mode === 'claude-code') return `claude-cli/${baseModel}`;
  if (mode === 'opencode' || mode === 'opencode-acp') return `opencode/${baseModel}`;
  if (mode === 'devin' || mode === 'devin-cli' || mode === 'devin-acp') return `devin/${baseModel}`;
  if (mode === 'kimi' || mode === 'kimi-cli' || mode === 'kimi-acp') return `kimi/${baseModel}`;
  if (mode === 'pi' || mode === 'pi-cli' || mode === 'pi-rpc') return `pi/${baseModel}`;
  if (
    mode === 'oar-agy' ||
    mode === 'oar-codex' ||
    mode === 'oar-claude' ||
    mode === 'oar-opencode' ||
    mode === 'oar-devin' ||
    mode === 'oar-kimi' ||
    mode === 'oar-pi'
  ) {
    return `${mode}/${baseModel}`;
  }
  return null;
}

function queryActiveRootActors(store: RouteContext['store']): WireActor[] {
  const cols = typeof store.resolveActorSelectCols === 'function' ? store.resolveActorSelectCols() : '*';
  const rows = queryActiveRootActorRows<WireActor>(store.db, cols);
  if (rows) return rows;
  try {
    return store.listAgents?.({ kind: 'root', excludeStatuses: ['closed', 'exited', 'killed'], limit: 500 })?.agents ?? [];
  } catch {
    return [];
  }
}

const AUTO_UNHOLD_REASON_RE =
  /\b(?:circuit_breaker|model_not_configured|auth_required|cli_auth_required|delegate_auth_required|auth_error|auth_expired|unauthenticated|unauthorized|cli_not_authorized|cli_not_found|model_404|model_unavailable|fatal_4xx|circuit_open|turn_failed|turn_failed_exhausted|inference_failed|provider_circuit_open|account_fatal|runtime_unavailable|unsupported_option|invalid_config_option)\b/i;

export function isAutoUnholdEligibleHeldActor(actor: {
  status?: string | null;
  hold_reason?: string | null;
  status_line?: string | null;
} | null | undefined): boolean {
  if (!actor || typeof actor.status !== 'string' || actor.status.trim().toLowerCase() !== 'held') return false;
  const holdReason = typeof actor.hold_reason === 'string' ? actor.hold_reason.trim().toLowerCase() : '';
  if (holdReason === 'user' || holdReason === 'recovery_gate') return false;
  if (holdReason === 'circuit_breaker' || AUTO_UNHOLD_REASON_RE.test(holdReason)) return true;
  const statusLine = typeof actor.status_line === 'string' ? actor.status_line.trim() : '';
  if (statusLine && AUTO_UNHOLD_REASON_RE.test(statusLine)) return true;
  return false;
}

function queryHeldActors(store: RouteContext['store'], includeIdle = false): WireActor[] {
  const cols = typeof store.resolveActorSelectCols === 'function' ? store.resolveActorSelectCols() : '*';
  const rows = queryHeldOrActiveActorRows<WireActor>(store.db, includeIdle, cols);
  if (rows) {
    return rows.filter((a) => a && a.id && a.id !== RELEASE_CANARY_ACTOR_ID);
  }
  try {
    return (store.listAgents?.(
      includeIdle
        ? { excludeStatuses: ['closed', 'exited', 'killed'], limit: 500 }
        : { status: 'held', limit: 500 },
    )?.agents ?? []).filter(
      (a) => a && a.id && a.id !== RELEASE_CANARY_ACTOR_ID,
    );
  } catch {
    return [];
  }
}

function extractCanonicalCliFromModel(rawModel: string | null | undefined): string | null {
  if (typeof rawModel !== 'string') return null;
  const trimmed = rawModel.trim().replace(/^delegate:/i, '').trim();
  if (!trimmed) return null;
  const parsed = parseCliPrefixFromModel(trimmed);
  if (parsed?.cli) return parsed.cli;
  return parseCanonicalCliDriverName(trimmed.toLowerCase()) ?? null;
}

function extractCanonicalCliFromHoldText(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const patterns = [
    /\b(?:delegate_auth_required|auth_required|cli_auth_required|cli_not_authorized)[:\s]+([a-z0-9._-]+)/i,
    /\b([a-z0-9_-]+)_cli_auth_required\b/i,
    /\bCLI\s+['"`]([a-z0-9._-]+)['"`]/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    const token = m?.[1]?.trim().toLowerCase();
    if (!token) continue;
    const cli = parseCanonicalCliDriverName(token);
    if (cli) return cli;
  }
  return null;
}

function matchesReauthenticatedCli(ctx: RouteContext, actor: WireActor, targetCli: string): boolean {
  const canonicalTarget = parseCanonicalCliDriverName(targetCli.trim().toLowerCase()) ?? targetCli.trim().toLowerCase();
  if (!canonicalTarget) return false;
  const holdCli =
    extractCanonicalCliFromHoldText(actor.hold_reason) ?? extractCanonicalCliFromHoldText(actor.status_line);
  if (holdCli) return holdCli === canonicalTarget;

  const modelCli = extractCanonicalCliFromModel(actor.model);
  if (modelCli) return modelCli === canonicalTarget;

  if (actor.kind === 'root') {
    const mergedSettings = readEffectiveSettings(ctx);
    const configuredRoot =
      readSettingStr(mergedSettings, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
      readSettingStr(mergedSettings, 'model.root', 'defaultModel');
    const configuredCli = extractCanonicalCliFromModel(configuredRoot);
    if (configuredCli) return configuredCli === canonicalTarget;
    return true;
  }
  return false;
}

function collectEngineSettingsAutoUnholdScope(
  patch: Record<string, unknown>,
  opts: { replace: boolean; hasStagedProviderKey: boolean },
): { includeRoot: boolean; targetedActorIds: string[] } {
  const targetedActorIds = new Set<string>();
  let includeRoot = opts.replace || opts.hasStagedProviderKey;

  for (const storageKey of Object.keys(patch)) {
    const { key, scope } = decodeScopedSettingKey(storageKey);
    const trimmed = key.trim();
    if (scope) {
      if (trimmed === 'runtimeMode' || trimmed === 'runtime' || trimmed === 'model' || trimmed === 'engine') {
        targetedActorIds.add(scope);
      }
      continue;
    }
    if (trimmed === 'actorRuntimes') {
      const map = patch[storageKey];
      if (map && typeof map === 'object' && !Array.isArray(map)) {
        for (const actorId of Object.keys(map as Record<string, unknown>)) {
          if (actorId.trim()) targetedActorIds.add(actorId.trim());
        }
      }
      continue;
    }
    if (trimmed.startsWith('runtime.') && trimmed !== 'runtime.root' && trimmed !== 'runtime.project') {
      const actorId = trimmed.slice('runtime.'.length).trim();
      if (actorId) targetedActorIds.add(actorId);
      continue;
    }
    if (
      RUNTIME_SETTING_KEYS.has(trimmed) ||
      trimmed === 'model' ||
      trimmed.startsWith('model.') ||
      trimmed === 'defaultModel' ||
      trimmed === 'clearDefaultModel' ||
      trimmed === 'worker' ||
      trimmed === 'engine' ||
      trimmed.startsWith('engine.') ||
      trimmed === 'activeProviderKind' ||
      trimmed === 'defaultProvider' ||
      trimmed === 'providerKind' ||
      trimmed === 'providerBaseUrl' ||
      trimmed === 'provider' ||
      trimmed.startsWith('provider.') ||
      trimmed === 'desktop.imports'
    ) {
      includeRoot = true;
    }
  }

  return { includeRoot, targetedActorIds: [...targetedActorIds] };
}

export async function autoResumeHeldActorsBestEffort(
  ctx: RouteContext,
  opts: {
    readonly trigger: 'settings_save' | 'slot_reauth' | 'slot_clear_auth';
    readonly actorIds?: readonly string[];
    readonly includeRoot?: boolean;
    readonly matchCli?: string | null;
    readonly resetCircuit?: boolean;
  },
): Promise<string[]> {
  if (typeof ctx.bridge?.resumeActor !== 'function') return [];

  const candidates = new Map<string, WireActor>();
  const addCandidate = (actor: WireActor | null | undefined) => {
    if (!actor || !actor.id || actor.id === RELEASE_CANARY_ACTOR_ID) return;
    const status = typeof actor.status === 'string' ? actor.status.trim().toLowerCase() : '';
    const resetIdleCircuit = opts.resetCircuit !== false && (status === 'idle' || status === 'running');
    if (!isAutoUnholdEligibleHeldActor(actor) && !resetIdleCircuit) return;
    candidates.set(actor.id, actor);
  };

  if (opts.matchCli) {
    for (const actor of queryHeldActors(ctx.store, true)) {
      if (matchesReauthenticatedCli(ctx, actor, opts.matchCli)) {
        addCandidate(actor);
      }
    }
  } else {
    if (opts.includeRoot) {
      for (const rootActor of queryActiveRootActors(ctx.store)) {
        addCandidate(rootActor);
      }
    }
    if (opts.actorIds) {
      for (const id of opts.actorIds) {
        if (!id) continue;
        try {
          addCandidate(ctx.store.getAgent?.(id) ?? null);
        } catch {
          // Ignore mock store lookup errors
        }
      }
    }
  }

  if (candidates.size === 0) return [];

  const resumedIds: string[] = [];
  for (const actor of candidates.values()) {
    try {
      const res = await ctx.bridge.resumeActor(actor.id, {
        resetCircuit: opts.resetCircuit ?? true,
      });
      if (res && (res.status === 'idle' || res.status === 'running')) {
        resumedIds.push(res.actorId ?? actor.id);
      }
    } catch (err: unknown) {
      try {
        process.stderr.write(
          `${JSON.stringify({
            event: 'gateway.actor.auto_resume_failed',
            trigger: opts.trigger,
            actorId: actor.id,
            ...(opts.matchCli ? { cli: opts.matchCli } : {}),
            error: err instanceof Error ? err.message : String(err),
            ts: Date.now(),
          })}\n`,
        );
      } catch {
        // Ignore stderr logging failure
      }
    }
  }

  if (resumedIds.length > 0) {
    invalidateResponseCacheDomain(ctx.store, 'agents');
    invalidateResponseCacheDomain(ctx.store, 'monitor');
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
    invalidateSyncReadDomains(ctx.store);
  }
  return resumedIds;
}

function readExplicitActorRuntimeOverride(mergedSettings: Record<string, unknown>, actorId: string): string | undefined {
  const scoped = mergedSettings[`runtimeMode${SCOPED_SETTING_SEP}${actorId}`];
  if (typeof scoped === 'string' && VALID_RUNTIME_MODES.has(scoped.trim().toLowerCase())) {
    return scoped.trim().toLowerCase();
  }
  // `runtime.root` and `runtime.project` are role-level aliases for rootRuntime/projectRuntime,
  // never per-actor overrides even when an actor's id happens to be `'root'` or `'project'`.
  if (actorId !== 'root' && actorId !== 'project') {
    const dotted = mergedSettings[`runtime.${actorId}`];
    if (typeof dotted === 'string' && VALID_RUNTIME_MODES.has(dotted.trim().toLowerCase())) {
      return dotted.trim().toLowerCase();
    }
  }
  const actorRuntimes = mergedSettings.actorRuntimes;
  if (actorRuntimes && typeof actorRuntimes === 'object' && !Array.isArray(actorRuntimes)) {
    const nested = (actorRuntimes as Record<string, unknown>)[actorId];
    if (typeof nested === 'string' && VALID_RUNTIME_MODES.has(nested.trim().toLowerCase())) {
      return nested.trim().toLowerCase();
    }
  }
  return undefined;
}

function hasExplicitActorRuntimeOverride(mergedSettings: Record<string, unknown>, actorId: string): boolean {
  return readExplicitActorRuntimeOverride(mergedSettings, actorId) !== undefined;
}

function getSettingsChangedAt(store: RouteContext['store']): Map<string, number> {
  return getEphemeralUiState(store).settingsChangedAt;
}

function encodeScopedSettingKey(key: string, scope?: string): string {
  return scope ? `${key}${SCOPED_SETTING_SEP}${scope}` : key;
}

function decodeScopedSettingKey(storageKey: string): { key: string; scope?: string } {
  const idx = storageKey.indexOf(SCOPED_SETTING_SEP);
  if (idx > 0) {
    const key = storageKey.slice(0, idx);
    const scope = storageKey.slice(idx + SCOPED_SETTING_SEP.length);
    if (scope) return { key, scope };
  }
  return { key: storageKey };
}

function settingAppliesMode(key: string): 'now' | 'new' {
  if (key === 'worker' || key === 'workerEnd' || key.startsWith('model.') || key.startsWith('engine.')) return 'new';
  return 'now';
}

export const makeSettingsError = makeHttpError;

function readTrimmedEnvKey(
  source: NodeJS.ProcessEnv | undefined,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (!source) return undefined;
  const direct = source[key];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (platform !== 'win32') return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(source)) {
    if (k.toLowerCase() === lower) {
      const value = source[k];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return undefined;
}

/**
 * Resolves the user home directory from `env` aligned with `packages/platform/src/paths.ts`:
 * on Windows (`win32`) prefers `USERPROFILE` over `HOME` so Git Bash / MSYS2 `HOME=/c/Users/...`
 * never hijacks Windows workspace expansion.
 */
export function resolveHomeDirFromEnv(
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return (
      readTrimmedEnvKey(env, 'USERPROFILE', platform) ??
      readTrimmedEnvKey(env, 'HOME', platform) ??
      readTrimmedEnvKey(process.env, 'USERPROFILE', platform) ??
      readTrimmedEnvKey(process.env, 'HOME', platform) ??
      os.homedir()
    );
  }
  return (
    readTrimmedEnvKey(env, 'HOME', platform) ??
    readTrimmedEnvKey(env, 'USERPROFILE', platform) ??
    readTrimmedEnvKey(process.env, 'HOME', platform) ??
    readTrimmedEnvKey(process.env, 'USERPROFILE', platform) ??
    os.homedir()
  );
}

/**
 * Host-side workspace validation and creation for settings and provider key saves.
 *  - Expands `~/<subpath>` against host HOME/USERPROFILE (preferring USERPROFILE on Windows; rejects bare `~` / `$HOME`)
 *  - Validates path syntax for the host OS (rejects control chars, relative paths, `.`/`..` segments)
 *  - Rejects filesystem roots, forbidden system/state roots (`isForbiddenUploadRootPath`), sensitive paths,
 *    protected data/state dirs, and symlinks targeting any forbidden location (including via existing ancestors before `fsp.mkdir`)
 *  - Rejects existing regular files / non-directories
 *  - Auto-creates missing directories (`fsp.mkdir(..., { recursive: true })`) as promised by UI
 *  - Canonicalizes via `fsp.realpath` and re-verifies the canonical path
 */
export async function ensureAndCanonicalizeWorkspaceDir(
  raw: unknown,
  env?: NodeJS.ProcessEnv,
  config?: Pick<
    GatewayConfig,
    'stateDbPath' | 'tracesDir' | 'attachmentsDir' | 'uploadsDir' | 'settingsPath' | 'providerKeysPath' | 'policyFilePath'
  >,
): Promise<string> {
  const baseCheckOpts = buildWorkspacePathCheckOptions(config, env);
  const checkOpts = {
    ...baseCheckOpts,
    home: resolveHomeDirFromEnv(env, process.platform),
  };

  const checked = validateWorkspaceDirCandidate(raw, checkOpts);
  if (!checked.ok) {
    throw makeSettingsError(400, 'INVALID_WORKSPACE_DIR', checked.reason);
  }
  const resolved = checked.resolved;

  let exists = false;
  try {
    const st = await fsp.stat(resolved);
    exists = true;
    if (!st.isDirectory()) {
      throw makeSettingsError(
        400,
        'INVALID_WORKSPACE_DIR',
        `所选路径「${resolved}」是文件而非目录，请选择一个有效的文件夹`,
      );
    }
  } catch (err: unknown) {
    if (err instanceof Error && 'status' in err) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      throw makeSettingsError(
        400,
        'INVALID_WORKSPACE_DIR',
        `无法访问工作目录「${resolved}」：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!exists) {
    try {
      await fsp.mkdir(resolved, { recursive: true });
    } catch (err: unknown) {
      throw makeSettingsError(
        400,
        'INVALID_WORKSPACE_DIR',
        `无法创建工作目录「${resolved}」：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  try {
    const finalSt = await fsp.stat(resolved);
    if (!finalSt.isDirectory()) {
      throw makeSettingsError(
        400,
        'INVALID_WORKSPACE_DIR',
        `所选路径「${resolved}」不是有效目录`,
      );
    }
  } catch (err: unknown) {
    if (err instanceof Error && 'status' in err) throw err;
    throw makeSettingsError(
      400,
      'INVALID_WORKSPACE_DIR',
      `工作目录不可用「${resolved}」：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let canonical = resolved;
  try {
    canonical = await fsp.realpath(resolved);
  } catch {
    canonical = resolved;
  }

  const finalErr = checkForbiddenWorkspacePath(canonical, checkOpts);
  if (finalErr) {
    throw makeSettingsError(400, 'INVALID_WORKSPACE_DIR', finalErr);
  }

  return canonical;
}

function workspacePolicyPatch(ctx: RouteContext, policy: LeafRuntimePolicy, previous: unknown, next: string, priorRoots: readonly string[]) {
  // An explicit host allowlist must never be widened by a settings change.
  if (ctx.env?.LEAF_WORK_FILE_ROOTS?.trim()) return;
  const roots = policy.workFileRoots;
  const canonical = (dir: string) => safeRealpath(dir) ?? dir;
  const oldDir = resolveSafeWorkspaceDir(previous, buildWorkspacePathCheckOptions(ctx.config, ctx.env));
  const newRoot = canonical(next);
  const updated = new Set<string>();
  for (const root of roots ?? []) {
    const dir = canonical(root);
    const replace = (oldDir && sameWorkspaceRoot(dir, oldDir)) || sameWorkspaceRoot(dir, newRoot);
    updated.add(replace ? next : root);
  }
  updated.add(next);
  const workFileRoots = [...updated];
  const history = policy.historicalWorkFileRoots;
  // Only retain an already authorized directory. An actor's work_dir alone
  // does not grant access. Store the real path so aliases cannot redirect it.
  const retired = oldDir && !sameWorkspaceRoot(oldDir, newRoot) && priorRoots.some(r => sameWorkspaceRoot(canonical(r), oldDir))
    ? oldDir : null;
  const historicalWorkFileRoots = [...new Set([
    ...(retired ? [retired] : []),
    ...(history ?? []).filter(root => !sameWorkspaceRoot(root, newRoot)),
  ])];
  if (roots && roots.length === updated.size && roots.every((r, i) => r === workFileRoots[i]) &&
      historicalWorkFileRoots.length === (history?.length ?? 0) && !retired) return;
  return { workFileRoots, historicalWorkFileRoots };
}

const ROOT_MODEL_POLICY_KEYS = ['model.root', 'defaultModel', 'rootRuntime', 'runtime.root', 'runtimeMode'] as const;

function patchTouchesRootModelPolicy(patch: Record<string, unknown>): boolean {
  return patch.clearDefaultModel === true || ROOT_MODEL_POLICY_KEYS.some((key) => Object.hasOwn(patch, key));
}

function resolvePolicyToolModelTarget(
  rawToolModel: string,
  effectiveSettings: Record<string, unknown>,
): string {
  const trimmed = rawToolModel.trim();
  if (parseCliPrefixFromModel(trimmed) || /^(?:delegate:|api:|mock(?:\/|$))/i.test(trimmed)) {
    return trimmed;
  }
  const activeProvider = parseApiTargetSpec(
    readSettingStr(effectiveSettings, 'activeProviderKind', 'providerKind'),
  )?.provider;
  const parsedApi = parseApiTargetSpec(trimmed);
  if (parsedApi) {
    if (activeProvider === 'custom' && parsedApi.provider !== 'custom') {
      return formatApiWorkerModel('custom', trimmed);
    }
    return parsedApi.actorModel;
  }
  const rt = (
    readSettingStr(effectiveSettings, 'rootRuntime', 'runtime.root', 'projectRuntime', 'runtime.project', 'runtimeMode') ??
    'api'
  ).toLowerCase();
  if (rt === 'harness') {
    const inferredCli = inferHarnessCli(trimmed);
    if (inferredCli) return `${canonicalCliModelPrefix(inferredCli)}/${trimmed}`;
    return activeProvider ? formatApiWorkerModel(activeProvider, trimmed) : trimmed;
  }
  const cli = parseCanonicalCliDriverName(rt);
  if (isCanonicalCliFamily(cli)) {
    return resolveDelegateModelFromRolePolicy(trimmed, cli) !== undefined
      ? `${canonicalCliModelPrefix(cli)}/${trimmed}`
      : trimmed;
  }
  return activeProvider ? formatApiWorkerModel(activeProvider, trimmed) : trimmed;
}

// Publish policy fields in one revision so a later provider failure can undo all
// without rolling back another writer's policy changes.
export function syncSettingsPolicy(
  ctx: RouteContext, patch: Record<string, unknown>,
  workspace?: { previous: unknown; next: string; priorRoots: readonly string[] },
  effectiveSettings?: Record<string, unknown>,
): (() => void) | undefined {
  const store = ctx.config.policyStore;
  const clearStalePolicyDefault = patchTouchesRootModelPolicy(patch);
  const touchesToolModel = Object.hasOwn(patch, 'model.tool');
  if (!store || (!workspace && !Object.hasOwn(patch, 'maxConcurrent') && !clearStalePolicyDefault && !touchesToolModel)) return;
  const { policy, revision } = store.getSnapshot({ force: true });
  const changes: Record<string, unknown> = workspace
    ? workspacePolicyPatch(ctx, policy, workspace.previous, workspace.next, workspace.priorRoots) ?? {} : {};
  const unsetPaths: string[] = [];
  if (Object.hasOwn(patch, 'maxConcurrent') && patch.maxConcurrent !== policy.runnerMaxConcurrency) {
    if (patch.maxConcurrent === undefined) unsetPaths.push('runnerMaxConcurrency');
    else changes.runnerMaxConcurrency = patch.maxConcurrent;
  }
  if (clearStalePolicyDefault && policy.defaultModel !== undefined) {
    unsetPaths.push('defaultModel');
  }
  if (touchesToolModel) {
    const rawTool = typeof patch['model.tool'] === 'string' ? patch['model.tool'].trim() : '';
    const normalizedTool =
      rawTool && rawTool.toLowerCase() !== 'auto' && rawTool.toLowerCase() !== 'default' ? rawTool : '';
    const prevToolModel = policy.roleModels?.tool?.model?.trim() || undefined;
    const prevDreamModel = policy.roleModels?.dream?.model?.trim() || undefined;
    const dreamAlignedWithTool = prevDreamModel === undefined || prevDreamModel === prevToolModel;
    if (normalizedTool) {
      const targetToolModel = resolvePolicyToolModelTarget(normalizedTool, effectiveSettings ?? readEffectiveSettings(ctx));
      const nextRoleModels: Record<string, { model: string }> = {};
      if (targetToolModel !== prevToolModel) {
        nextRoleModels.tool = { model: targetToolModel };
      }
      if (dreamAlignedWithTool && targetToolModel !== prevDreamModel) {
        nextRoleModels.dream = { model: targetToolModel };
      }
      if (Object.keys(nextRoleModels).length > 0) {
        changes.roleModels = nextRoleModels;
      }
    } else {
      if (prevToolModel !== undefined) unsetPaths.push('roleModels.tool.model');
      if (prevDreamModel !== undefined && dreamAlignedWithTool) unsetPaths.push('roleModels.dream.model');
    }
  }
  const topLevelRestoreKeys = [...new Set([
    ...Object.keys(changes),
    ...unsetPaths.map((p) => p.split('.')[0]!),
  ])];
  if (!topLevelRestoreKeys.length) return;
  const actorId = 'settings';
  const result = store.update(changes, { actorId, expectedRevision: revision, unsetPaths });
  return () => {
    const restore: Record<string, unknown> = {};
    const remove: string[] = [];
    for (const key of topLevelRestoreKeys) {
      const value = policy[key as keyof LeafRuntimePolicy];
      if (value === undefined) {
        remove.push(key);
      } else {
        restore[key] = value;
        if (key === 'roleModels') {
          if (policy.roleModels?.tool?.model === undefined) remove.push('roleModels.tool.model');
          if (policy.roleModels?.dream?.model === undefined) remove.push('roleModels.dream.model');
        }
      }
    }
    store.update(restore, { actorId, expectedRevision: result.revision, unsetPaths: remove });
  };
}

function isExplicitEmptyModelClear(patch: Record<string, unknown>): boolean {
  // The single-key settings route normalizes an explicit null to undefined.
  return patch.clearDefaultModel === true || ['model.root', 'defaultModel'].some(key =>
    Object.hasOwn(patch, key) && (patch[key] === '' || patch[key] == null));
}

function isExplicitEmptyWorkerModelClear(
  patch: Record<string, unknown>,
  projectRuntimeTargeted: boolean,
): boolean {
  const hasWorkerKey =
    Object.prototype.hasOwnProperty.call(patch, 'worker') ||
    Object.prototype.hasOwnProperty.call(patch, 'model.worker') ||
    Object.prototype.hasOwnProperty.call(patch, 'model.project');
  if (hasWorkerKey) {
    return !readSettingStr(patch, 'worker', 'model.worker', 'model.project');
  }
  return patch.clearDefaultModel === true && projectRuntimeTargeted;
}

export async function syncActorsForRuntimeSettings(
  ctx: RouteContext,
  patch: Record<string, unknown>,
  staged?: { patch: Record<string, unknown>; replace: boolean },
): Promise<{ rollback: () => Promise<void>; updatedActorIds: string[] }> {
  const noop = { rollback: async () => undefined, updatedActorIds: [] as string[] };
  const canPatch = typeof ctx.bridge?.patchActor === 'function';
  const canUpsert = typeof ctx.bridge?.upsertActor === 'function';

  let unscopedRootRuntime: string | null = null;
  let unscopedProjectRuntime: string | null = null;
  let unscopedFallbackRuntime: string | null = null;
  const scopedActorRuntimes = new Map<string, string>();

  for (const [storageKey, rawVal] of Object.entries(patch)) {
    if (typeof rawVal !== 'string') continue;
    const mode = rawVal.trim().toLowerCase();
    if (!VALID_RUNTIME_MODES.has(mode)) continue;
    const decoded = decodeScopedSettingKey(storageKey);
    if (decoded.scope) {
      if (decoded.key === 'runtimeMode' || decoded.key === 'runtime') scopedActorRuntimes.set(decoded.scope, mode);
    } else if (decoded.key === 'rootRuntime' || decoded.key === 'runtime.root') {
      unscopedRootRuntime = mode;
    } else if (decoded.key === 'projectRuntime' || decoded.key === 'runtime.project') {
      unscopedProjectRuntime = mode;
    } else if (decoded.key === 'runtimeMode') {
      unscopedFallbackRuntime = mode;
    } else if (decoded.key.startsWith('runtime.')) {
      const actorId = decoded.key.slice('runtime.'.length).trim();
      if (actorId && actorId !== 'root' && actorId !== 'project') scopedActorRuntimes.set(actorId, mode);
    }
  }
  if (patch.actorRuntimes && typeof patch.actorRuntimes === 'object' && !Array.isArray(patch.actorRuntimes)) {
    for (const [id, value] of Object.entries(patch.actorRuntimes)) {
      const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (VALID_RUNTIME_MODES.has(mode)) scopedActorRuntimes.set(id, mode);
    }
  }
  const patchedRootModel = readSettingStr(patch, Object.hasOwn(patch, 'model.root') ? 'model.root' : 'defaultModel');
  const shouldClearRootModel = !patchedRootModel && isExplicitEmptyModelClear(patch);
  const patchedWorkerModel = readSettingStr(patch, 'worker', 'model.worker', 'model.project') ?? null;
  const explicitWorkerModelEmpty = !patchedWorkerModel && isExplicitEmptyWorkerModelClear(patch, false);
  const hasWorkspaceChange =
    Object.prototype.hasOwnProperty.call(patch, 'workspaceDir') &&
    patch.workspaceDir !== undefined &&
    patch.workspaceDir !== null &&
    !(typeof patch.workspaceDir === 'string' && patch.workspaceDir.trim() === '');
  const patchedRootWorkDir = hasWorkspaceChange
    ? await ensureAndCanonicalizeWorkspaceDir(patch.workspaceDir, ctx.env, ctx.config)
    : null;
  if (
    !unscopedRootRuntime &&
    !unscopedProjectRuntime &&
    !unscopedFallbackRuntime &&
    scopedActorRuntimes.size === 0 &&
    !patchedRootModel &&
    !shouldClearRootModel &&
    !patchedWorkerModel &&
    !explicitWorkerModelEmpty &&
    !patchedRootWorkDir
  ) {
    return noop;
  }

  const mergedSettings: Record<string, unknown> = staged?.replace ? {} : readEffectiveSettings(ctx);
  for (const [key, value] of Object.entries(staged?.patch ?? patch)) {
    if (value === undefined) delete mergedSettings[key];
    else mergedSettings[key] = value;
  }
  const provider = readSettingStr(mergedSettings, 'activeProviderKind', 'providerKind');
  const hasExplicitRuntimeScopeSetting = (scopeKind: 'root' | 'worker'): boolean => {
    const keys = scopeKind === 'root' ? ['rootRuntime', 'runtime.root'] : ['projectRuntime', 'runtime.project'];
    return keys.some((k) => typeof mergedSettings[k] === 'string' && VALID_RUNTIME_MODES.has((mergedSettings[k] as string).trim().toLowerCase()));
  };
  const effectiveRootRuntime = unscopedRootRuntime ?? (!hasExplicitRuntimeScopeSetting('root') ? unscopedFallbackRuntime : null);
  const effectiveProjectRuntime = unscopedProjectRuntime ?? (!hasExplicitRuntimeScopeSetting('worker') ? unscopedFallbackRuntime : null);
  const shouldClearWorkerModel =
    !patchedWorkerModel && isExplicitEmptyWorkerModelClear(patch, Boolean(effectiveProjectRuntime));
  const inferredMergedRootRuntime = inferRootRuntimeFromModel(
    readSettingStr(mergedSettings, 'model.root', 'defaultModel') ?? ctx.config?.defaultModel,
  );
  const mergedRootRuntime =
    effectiveRootRuntime ??
    (typeof mergedSettings.rootRuntime === 'string' && VALID_RUNTIME_MODES.has(mergedSettings.rootRuntime.trim().toLowerCase())
      ? mergedSettings.rootRuntime.trim().toLowerCase()
      : typeof mergedSettings['runtime.root'] === 'string' && VALID_RUNTIME_MODES.has(mergedSettings['runtime.root'].trim().toLowerCase())
        ? mergedSettings['runtime.root'].trim().toLowerCase()
        : inferredMergedRootRuntime ?? 'api');

  const inferredMergedProjectRuntime =
    inferRootRuntimeFromModel(readSettingStr(mergedSettings, 'worker', 'model.worker', 'model.project')) ??
    inferredMergedRootRuntime;
  const mergedProjectRuntime =
    effectiveProjectRuntime ??
    (typeof mergedSettings.projectRuntime === 'string' && VALID_RUNTIME_MODES.has(mergedSettings.projectRuntime.trim().toLowerCase())
      ? mergedSettings.projectRuntime.trim().toLowerCase()
      : typeof mergedSettings['runtime.project'] === 'string' && VALID_RUNTIME_MODES.has(mergedSettings['runtime.project'].trim().toLowerCase())
        ? mergedSettings['runtime.project'].trim().toLowerCase()
        : inferredMergedProjectRuntime ?? 'api');

  // Check only selected targets. Removing an existing grant must still be
  // possible, including revoking all CLI access with an explicit empty list.
  const validateTarget = (mode: string, model?: string | null) => {
    const family = mode === 'harness' ? inferHarnessCli(model) ?? 'agy' : parseCanonicalCliDriverName(mode);
    const prefix = parseCliPrefixFromModel(model);
    const blocked = cliDispatchBlockReason(mergedSettings, family) ??
      cliDispatchBlockReason(mergedSettings, prefix?.cli ?? null);
    if (blocked) throw makeSettingsError(400, 'CLI_NOT_AUTHORIZED', blocked);
    if (family && prefix && family !== prefix.cli) {
      throw makeSettingsError(400, 'MODEL_RUNTIME_MISMATCH', '模型与选定的本机编码工具不匹配，请重新选择。');
    }
  };
  const syncRoot = effectiveRootRuntime || patchedRootModel || shouldClearRootModel;
  if (syncRoot) validateTarget(mergedRootRuntime, patchedRootModel);
  if (effectiveProjectRuntime || patchedWorkerModel || shouldClearWorkerModel) {
    validateTarget(mergedProjectRuntime, patchedWorkerModel);
  }
  for (const mode of scopedActorRuntimes.values()) validateTarget(mode);
  if (!canPatch && !canUpsert) return noop;

  const updates = new Map<string, { actor: WireActor; nextModel?: string | null; nextWorkDir?: string }>();
  const queueActor = (actor: WireActor | null | undefined, mode: string, respectOverride: boolean) => {
    if (!actor || actor.id === RELEASE_CANARY_ACTOR_ID) return;
    if (respectOverride && hasExplicitActorRuntimeOverride(mergedSettings, actor.id)) return;
    const nextModel = applyRuntimeModeToActorModel(actor.model, mode, provider);
    if (nextModel && nextModel !== actor.model) {
      const prev = updates.get(actor.id);
      updates.set(actor.id, { ...(prev ?? { actor }), nextModel });
    }
  };

  const desktop = hasDesktopRuntimeSettings(mergedSettings);
  const checkOverrides = desktop && scopedActorRuntimes.size > 0 && hasExplicitRuntimeScopeSetting('root');
  const activeRoots = syncRoot || checkOverrides || patchedRootWorkDir ? queryActiveRootActors(ctx.store) : [];
  if (syncRoot || checkOverrides) {
    for (const actor of activeRoots) {
      if (!actor || actor.id === RELEASE_CANARY_ACTOR_ID) continue;
      if (!syncRoot && !scopedActorRuntimes.has(actor.id)) continue;
      const explicitOverride = readExplicitActorRuntimeOverride(mergedSettings, actor.id);
      if (explicitOverride) {
        if (desktop && runtimeFamily(explicitOverride) !== runtimeFamily(mergedRootRuntime)) {
          throw makeSettingsError(400, 'RUNTIME_CONFLICT', '主助手的单独运行设置与所选工具不一致，请先清除覆盖设置。');
        }
        if (!desktop) continue;
        // Do not reapply the scoped mode to the stale actor model below.
        scopedActorRuntimes.delete(actor.id);
      }
      // Keep the settings dropdown empty while binding execution to the
      // selected CLI. An empty actor model would resurrect old policy defaults.
      const priorCli = parseCliPrefixFromModel(actor.model);
      const useDefault = shouldClearRootModel || (!patchedRootModel && !readSettingStr(mergedSettings, 'model.root') &&
        (mergedRootRuntime === 'api' ? priorCli && !priorCli.strippedModel : desktop || !actor.model));
      const nextModel = useDefault
        ? mergedRootRuntime === 'api' ? null : applyRuntimeModeToActorModel('default', mergedRootRuntime)
        : applyRuntimeModeToActorModel(patchedRootModel ?? actor.model, mergedRootRuntime, provider);
      if ((useDefault || nextModel) && nextModel !== actor.model) updates.set(actor.id, { actor, nextModel });
    }
  }
  if (patchedRootWorkDir) {
    for (const actor of activeRoots) {
      if (!actor || actor.id === RELEASE_CANARY_ACTOR_ID) continue;
      if (actor.work_dir !== patchedRootWorkDir) {
        const prev = updates.get(actor.id);
        updates.set(actor.id, { ...(prev ?? { actor }), nextWorkDir: patchedRootWorkDir });
      }
    }
  }
  for (const [actorId, mode] of scopedActorRuntimes) {
    try { queueActor(ctx.store.getAgent?.(actorId), mode, false); } catch { /* Ignore missing/mock store lookup errors. */ }
  }
  if (updates.size === 0) return noop;

  const entries = Array.from(updates.values());
  const canReadBack = typeof ctx.store.getAgent === 'function';
  const writeActorFields = async (
    actor: WireActor,
    fields: { model?: string | null; workDir?: string | null },
  ): Promise<unknown> => {
    if (canPatch) {
      return await ctx.bridge.patchActor!(actor.id, fields);
    }
    return await ctx.bridge.upsertActor({
      id: actor.id,
      kind: actor.kind as 'root' | 'worker',
      name: actor.name,
      parentId: actor.parent_id,
      projectId: actor.project_id,
      status: actor.status,
      model: fields.model !== undefined ? fields.model : actor.model,
      workDir: fields.workDir !== undefined ? fields.workDir : actor.work_dir,
      budgetCents: actor.budget_cents,
      spentCents: actor.spent_cents,
    });
  };

  const verifyActorFieldsApplied = (
    actor: WireActor,
    res: unknown,
    expected: { model?: string | null; workDir?: string | null },
    phaseLabel: 'update' | 'rollback',
  ): void => {
    if (!res || typeof res !== 'object' || ('ok' in res && (res as { ok?: unknown }).ok === false)) {
      throw new Error(`actor ${actor.id} ${phaseLabel} rejected`);
    }
    if (canPatch && Array.isArray((res as { updatedFields?: unknown }).updatedFields)) {
      const updatedFields = (res as { updatedFields: unknown[] }).updatedFields.map((f) => String(f));
      const missing: string[] = [];
      if (expected.model !== undefined && !updatedFields.includes('model')) {
        missing.push('model');
      }
      if (
        expected.workDir !== undefined &&
        !updatedFields.includes('workDir') &&
        !updatedFields.includes('work_dir')
      ) {
        missing.push('workDir');
      }
      if (missing.length > 0) {
        throw new Error(
          `actor ${actor.id} ${phaseLabel} did not apply requested fields: ${missing.join(', ')}`,
        );
      }
    }
    if (canReadBack) {
      const live = ctx.store.getAgent(actor.id);
      if (!live) {
        throw new Error(`actor ${actor.id} ${phaseLabel} read-back missing actor`);
      }
      if (expected.model !== undefined) {
        const liveModel = live.model ?? null;
        const wantModel = expected.model ?? null;
        if (liveModel !== wantModel) {
          throw new Error(
            `actor ${actor.id} ${phaseLabel} read-back model mismatch (expected ${String(wantModel)}, got ${String(liveModel)})`,
          );
        }
      }
      if (expected.workDir !== undefined) {
        const liveWorkDir = live.work_dir ?? null;
        const wantWorkDir = expected.workDir ?? null;
        if (liveWorkDir !== wantWorkDir) {
          throw new Error(
            `actor ${actor.id} ${phaseLabel} read-back workDir mismatch (expected ${String(wantWorkDir)}, got ${String(liveWorkDir)})`,
          );
        }
      }
    }
  };

  let updatedCount = 0;
  const failures: string[] = [];
  const applied: Array<{
    actor: WireActor;
    nextModel?: string | null;
    nextWorkDir?: string;
  }> = [];

  for (let i = 0; i < entries.length; i += 16) {
    const batch = entries.slice(i, i + 16);
    const results = await Promise.allSettled(
      batch.map(async (entry) => {
        const { actor, nextModel, nextWorkDir } = entry;
        const patchFields: { model?: string | null; workDir?: string } = {
          ...(nextModel !== undefined ? { model: nextModel } : {}),
          ...(nextWorkDir !== undefined ? { workDir: nextWorkDir } : {}),
        };
        const res = await writeActorFields(actor, patchFields);
        verifyActorFieldsApplied(actor, res, patchFields, 'update');
        return entry;
      }),
    );
    for (let j = 0; j < results.length; j += 1) {
      const outcome = results[j]!;
      const actorEntry = batch[j]!;
      if (outcome.status === 'fulfilled') {
        updatedCount += 1;
        applied.push(actorEntry);
      } else {
        const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        // Allow legacy lightweight mock tests where only `upsertActor` is stubbed with `UNSUPPORTED_OP`
        // for non-workspace project runtime updates; ALWAYS fail closed on workspaceDir/root/patchActor errors (P0-01).
        if (!patchedRootWorkDir && !canPatch && actorEntry.nextWorkDir === undefined && msg === 'UNSUPPORTED_OP') {
          continue;
        }
        // If a partial mutation still landed on this actor before read-back failed, include it in compensation.
        if (canReadBack) {
          try {
            const live = ctx.store.getAgent(actorEntry.actor.id);
            if (
              live &&
              ((actorEntry.nextModel !== undefined && (live.model ?? null) !== (actorEntry.actor.model ?? null)) ||
                (actorEntry.nextWorkDir !== undefined && (live.work_dir ?? null) !== (actorEntry.actor.work_dir ?? null)))
            ) {
              applied.push(actorEntry);
            }
          } catch {
            // Best-effort live inspection
          }
        }
        failures.push(`${actorEntry.actor.id}: ${msg}`);
      }
    }
  }

  const rollbackApplied = async (): Promise<string[]> => {
    const rollbackFailures: string[] = [];
    for (const entry of applied) {
      const revertFields: { model?: string | null; workDir?: string | null } = {
        ...(entry.nextModel !== undefined ? { model: entry.actor.model ?? null } : {}),
        ...(entry.nextWorkDir !== undefined ? { workDir: entry.actor.work_dir ?? null } : {}),
      };
      try {
        const revertRes = await writeActorFields(entry.actor, revertFields);
        verifyActorFieldsApplied(entry.actor, revertRes, revertFields, 'rollback');
      } catch (revertErr: unknown) {
        const rMsg = revertErr instanceof Error ? revertErr.message : String(revertErr);
        rollbackFailures.push(`${entry.actor.id}: ${rMsg}`);
      }
    }
    invalidateResponseCacheDomain(ctx.store, 'agents');
    invalidateResponseCacheDomain(ctx.store, 'monitor');
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
    return rollbackFailures;
  };

  if (failures.length > 0) {
    const rollbackFailures = await rollbackApplied();
    const rollbackNote =
      rollbackFailures.length > 0 ? `；回滚校验失败：${rollbackFailures.join('; ')}` : '';
    throw makeSettingsError(
      502,
      'ACTOR_SYNC_FAILED',
      `同步 Agent 运行时/工作目录失败：${failures.join('; ')}${rollbackNote}`,
    );
  }

  if (updatedCount > 0) {
    invalidateResponseCacheDomain(ctx.store, 'agents');
    invalidateResponseCacheDomain(ctx.store, 'monitor');
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
  }

  return {
    rollback: async () => {
      if (applied.length > 0) {
        await rollbackApplied();
      }
    },
    updatedActorIds: applied.map((entry) => entry.actor.id),
  };
}

interface WireSettingEntry {
  key: string;
  scope?: string;
  value: unknown;
  file: unknown;
  changed?: { value: unknown; at: number; by: string; ignored?: string };
  applies: 'now' | 'new';
}

async function buildWireSettingsPayload(ctx: RouteContext, isOwner = false): Promise<Record<string, unknown>> {
  const managed = isManagedRuntimeMode(ctx.env ?? process.env);
  const baseSettings = { ...(ctx.settingsStore?.readAll() ?? ctx.store.getSettings()) };
  const overrideSettings: Record<string, unknown> = readEffectiveSettings(ctx);
  if (isOwner && !managed) {
    const project = activeDiscoveryProject(ctx.store.db, ctx.env);
    if (project) overrideSettings.workspaceDir = project.selected;
  }
  if (managed) {
    for (const secretPathKey of ['workspaceDir', 'defaultWorkspace', 'workFileRoots', 'workPathAliases']) {
      delete baseSettings[secretPathKey];
      delete overrideSettings[secretPathKey];
    }
  }
  const policySnapshot = ctx.config.policyStore?.getSnapshot({ force: true }).policy;
  const policyLimit = policySnapshot?.runnerMaxConcurrency;
  if (policyLimit !== undefined) overrideSettings.maxConcurrent = policyLimit;
  const policyToolModel = policySnapshot?.roleModels?.tool?.model;
  if (
    typeof policyToolModel === 'string' &&
    policyToolModel.trim() &&
    overrideSettings['model.tool'] === undefined &&
    baseSettings['model.tool'] === undefined
  ) {
    const rootRt = readSettingStr(overrideSettings, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
      readSettingStr(baseSettings, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
      inferRootRuntimeFromModel(
        readSettingStr(overrideSettings, 'model.root', 'defaultModel') ??
          readSettingStr(baseSettings, 'model.root', 'defaultModel') ??
          ctx.config.defaultModel,
      ) ??
      undefined;
    const rootCli = parseCanonicalCliDriverName(rootRt);
    const parsedToolCli = parseCliPrefixFromModel(policyToolModel);
    overrideSettings['model.tool'] =
      parsedToolCli && parsedToolCli.strippedModel && rootCli === parsedToolCli.cli
        ? parsedToolCli.strippedModel
        : policyToolModel.trim();
  }
  const provider = readSettingStr(overrideSettings, 'activeProviderKind', 'providerKind') ??
    readSettingStr(baseSettings, 'activeProviderKind', 'providerKind');
  normalizeModelSettings(baseSettings, provider);
  normalizeModelSettings(overrideSettings, provider);
  canonicalizeWorkerModelSettings(baseSettings);
  canonicalizeWorkerModelSettings(overrideSettings);
  const explicitRootRuntime =
    readSettingStr(overrideSettings, 'rootRuntime', 'runtime.root', 'runtimeMode') ??
    readSettingStr(baseSettings, 'rootRuntime', 'runtime.root', 'runtimeMode');
  const inferredRootRuntime = explicitRootRuntime
    ? null
    : inferRootRuntimeFromModel(
        readSettingStr(overrideSettings, 'model.root', 'defaultModel') ??
          readSettingStr(baseSettings, 'model.root', 'defaultModel') ??
          ctx.config.defaultModel,
      );
  const explicitProjectRuntime =
    readSettingStr(overrideSettings, 'projectRuntime', 'runtime.project', 'runtimeMode') ??
    readSettingStr(baseSettings, 'projectRuntime', 'runtime.project', 'runtimeMode');
  const inferredProjectRuntime = explicitProjectRuntime
    ? null
    : inferRootRuntimeFromModel(
        readSettingStr(overrideSettings, 'worker') ??
          readSettingStr(baseSettings, 'worker') ??
          ctx.config.defaultModel,
      ) ?? inferredRootRuntime;
  const fullMergedSettings: Record<string, unknown> = {
    ...baseSettings,
    ...overrideSettings,
    ...readBudgetLimits(ctx),
    ...uiSnapshot(overrideSettings),
    ...(inferredRootRuntime ? { rootRuntime: inferredRootRuntime } : {}),
    ...(inferredProjectRuntime ? { projectRuntime: inferredProjectRuntime } : {}),
  };
  if (managed) {
    delete fullMergedSettings.workspaceDir;
    delete fullMergedSettings.defaultWorkspace;
    delete fullMergedSettings.workFileRoots;
    delete fullMergedSettings.workPathAliases;
  }
  const mergedSettings: Record<string, unknown> = isOwner
    ? fullMergedSettings
    : Object.fromEntries(
        Object.entries(fullMergedSettings).filter(([k]) => NON_OWNER_READABLE_SETTING_KEYS.has(k)),
      );
  const models = [...new Set(ctx.config.availableModels.map(model => settingsModelId(model, provider)))];
  const defaultModel = settingsModelId(ctx.config.defaultModel ?? models[0] ?? '', provider);
  if (defaultModel && !models.includes(defaultModel)) models.unshift(defaultModel);

  const defaults: Record<string, unknown> = {
    worker: defaultModel,
    projectRuntime: inferredProjectRuntime ?? 'api',
    rootRuntime: inferredRootRuntime ?? 'api',
    maxConcurrent: defaultMaxConcurrent(fullMergedSettings),
    workerEnd: 'idle',
  };
  const changedAt = getSettingsChangedAt(ctx.store);
  const allKeys = new Set<string>([...Object.keys(defaults), ...Object.keys(baseSettings), ...Object.keys(overrideSettings)]);

  const fields: WireSettingEntry[] = [];
  for (const storageKey of allKeys) {
    if (!isOwner && !NON_OWNER_READABLE_SETTING_KEYS.has(storageKey)) continue;
    const { key, scope } = decodeScopedSettingKey(storageKey);
    const hasBase = Object.prototype.hasOwnProperty.call(baseSettings, storageKey);
    const hasDefault = Object.prototype.hasOwnProperty.call(defaults, storageKey);
    const hasOverride = Object.prototype.hasOwnProperty.call(overrideSettings, storageKey) && overrideSettings[storageKey] !== undefined;
    const fileVal = hasBase ? baseSettings[storageKey] : hasDefault ? defaults[storageKey] : null;
    const value = hasOverride ? overrideSettings[storageKey] : fileVal;
    const entry: WireSettingEntry = {
      key, ...(scope ? { scope } : {}), value: value ?? null, file: fileVal ?? null, applies: settingAppliesMode(key),
    };
    if (hasOverride) {
      const changedTs =
        storageKey === 'worker'
          ? (changedAt.get('worker') ?? changedAt.get('model.worker') ?? changedAt.get('model.project'))
          : changedAt.get(storageKey);
      entry.changed = { value: overrideSettings[storageKey], at: changedTs ?? ctx.startedAt, by: 'user' };
    }
    fields.push(entry);
  }

  const credentials = isOwner && !managed ? readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env) : [];
  const managedQuota = readManagedQuotaStatusForContext(ctx);
  const buildVersion = await (async () => {
    const rawBuild = ctx.config.buildId?.trim() || null;
    if (rawBuild && rawBuild !== 'leaf-agent') return rawBuild;
    const { appVersion, buildCommit } = await resolveAppVersionAndCommit(ctx);
    if (appVersion && appVersion !== 'unknown') {
      return buildCommit && buildCommit !== 'dev' ? `${appVersion}+${buildCommit}` : appVersion;
    }
    return buildCommit || rawBuild;
  })();
  return {
    ...(managed ? { managedRuntime: true } : {}),
    ...(managedQuota ? { managedQuota } : {}),
    settings: mergedSettings, fields, credentials, models, engines: [],
    file: {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      retries: 3, rootBudgetDollars: 0, rootModel: defaultModel,
    },
    channels: {
      ...Object.fromEntries(ctx.adapters.list().map((a) => [a.channel, true])),
      editor: { configured: ctx.config.editorToken !== null },
    },
    about: {
      build: buildVersion,
      startedAt: new Date(ctx.startedAt).toISOString(),
      uptimeS: Math.max(0, Math.floor((Date.now() - ctx.startedAt) / 1000)),
      storeBytes: null, backups: [],
    },
  };
}

export async function handleSettingsRoute(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method } = r;
  if (method === 'GET') {
    const session = admitAuth(ctx, req, res, 'read');
    if (!session) return true;
    const isOwner = session.role === 'owner' || session.role === 'local';
    sendJson(res, 200, await buildWireSettingsPayload(ctx, isOwner));
    return true;
  }
  if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') return false;
  const session = admitAuth(ctx, req, res, 'user');
  if (!session) return true;
  const isOwner = session.role === 'owner' || session.role === 'local';

  const body = await readJsonBody(req, ctx.config.maxBodyBytes);
  const replace = method === 'PUT' && body.replace === true;
  let patch: Record<string, unknown> = {};
  const singleKey = typeof body.key === 'string' ? body.key : undefined;

  if (singleKey !== undefined) {
    const key = singleKey.trim();
    if (!key) { sendError(res, 400, 'BAD_REQUEST', 'key is required'); return true; }
    let scope: string | undefined;
    if (body.scope !== undefined && body.scope !== null) {
      if (typeof body.scope !== 'string') { sendError(res, 400, 'BAD_REQUEST', 'scope must be a string'); return true; }
      scope = body.scope.trim() || undefined;
    }
    if (isPrototypePollutionKey(key) || (scope && isPrototypePollutionKey(scope))) {
      sendError(res, 400, 'BAD_REQUEST', 'Forbidden setting key');
      return true;
    }
    const protoErr = findPrototypePollutionKey(body.value, key);
    if (protoErr) { sendError(res, 400, 'BAD_REQUEST', protoErr); return true; }
    if (isManagedRuntimeMode(ctx.env ?? process.env) && isManagedRuntimeForbiddenSettingKey(key)) {
      const msg = '托管在线工作台不支持修改工作目录、运行时引擎、CLI 路径或服务商密钥';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    const secretErr =
      findSecretViolation(body.value, key) ??
      (scope ? findSecretViolation(scope, 'scope') ?? findSecretViolation(null, scope) : null);
    if (secretErr) { sendError(res, 400, 'SECRET_NOT_ALLOWED', secretErr); return true; }
    if (isInvalidRuntimeValue(key, body.value)) {
      sendError(res, 400, 'BAD_REQUEST', `Invalid runtime mode for "${key}": unsupported runtime mode`);
      return true;
    }
    const storageKey = encodeScopedSettingKey(key, scope);
    patch = { [storageKey]: body.value === null ? undefined : body.value };
  } else if (body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
    patch = body.settings as Record<string, unknown>;
  } else if (method === 'PUT' || method === 'PATCH') {
    const { replace: _r, ...rest } = body;
    if (Object.keys(rest).length > 0 || replace) {
      patch = rest;
    } else {
      sendError(res, 400, 'BAD_REQUEST', 'key or settings object is required');
      return true;
    }
  } else {
    sendError(res, 400, 'BAD_REQUEST', 'key or settings object is required');
    return true;
  }

  if (isManagedRuntimeMode(ctx.env ?? process.env)) {
    if (replace) {
      const msg = '托管在线工作台不支持整体覆盖设置';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    for (const k of Object.keys(patch)) {
      const decoded = decodeScopedSettingKey(k);
      if (isPrototypePollutionKey(k) || isPrototypePollutionKey(decoded.key) || (decoded.scope && isPrototypePollutionKey(decoded.scope))) {
        sendError(res, 400, 'BAD_REQUEST', `Setting key "${k}" is not allowed`);
        return true;
      }
      if (isManagedRuntimeForbiddenSettingKey(k)) {
        const msg = '托管在线工作台不支持修改工作目录、运行时引擎、CLI 路径或服务商密钥';
        sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
        return true;
      }
    }
  }

  if (req.headers['x-leaf-root-token'] !== undefined &&
      (replace || Object.entries(patch).some(([k, v]) => !validAgentSetting(k, v)))) {
    sendError(res, 403, 'FORBIDDEN', 'Unsupported assistant setting');
    return true;
  }

  // The subscription is only a hint for this onboarding write, including flat PUT payloads.
  const plan = body.plan ?? patch.plan;
  if (patch.onboardingCompleted === true && Object.hasOwn(patch, 'plan')) {
    patch = { ...patch };
    delete patch.plan;
  }

  for (const [storageKey, value] of Object.entries(patch)) {
    const { key, scope } = decodeScopedSettingKey(storageKey);
    if (key.trim() === 'gatewayPort') {
      if (storageKey !== 'gatewayPort' || !Number.isInteger(value) || Number(value) <= 0 || Number(value) > 65_535) {
        sendError(res, 400, 'BAD_REQUEST', 'gatewayPort must be an integer from 1 to 65535');
        return true;
      }
    }
    if (key.trim() === 'uiPrefsUpdatedAt' || key.trim().startsWith('uiPrefs.') ||
        (key.trim() === 'uiPrefs' && (storageKey !== 'uiPrefs' || (value != null && !validUiPrefs(value))))) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid UI preferences or server-owned timestamp');
      return true;
    }
    if (key.trim() === 'theme') {
      const rawTheme = singleKey ? body.value : value;
      if (
        storageKey !== 'theme' ||
        (rawTheme !== undefined &&
          rawTheme !== null &&
          (typeof rawTheme !== 'string' || !VALID_TOP_LEVEL_THEMES.has(rawTheme.trim())))
      ) {
        sendError(res, 400, 'BAD_REQUEST', 'theme must be an unscoped preference ("system", "light", or "dark")');
        return true;
      }
      if (rawTheme === null) {
        patch = { ...patch, theme: undefined };
      } else if (typeof rawTheme === 'string') {
        patch = { ...patch, theme: rawTheme.trim() };
      }
    }
    if (key.trim() === 'cliMaxConcurrent') {
      const raw = singleKey ? body.value : value;
      if (storageKey !== 'cliMaxConcurrent' || (raw !== null && !validCliLimitsPatch(raw))) {
        sendError(res, 400, 'BAD_REQUEST', 'cliMaxConcurrent 仅支持工作区级配置，且并发上限需为 1 至 64 的整数');
        return true;
      }
      if (raw === null) patch.cliMaxConcurrent = undefined;
    }
    if (key.trim() === 'maxConcurrent') {
      const raw = singleKey ? body.value : value;
      if (storageKey !== 'maxConcurrent' || (raw !== null && !validMaxConcurrent(raw))) {
        sendError(res, 400, 'BAD_REQUEST', 'maxConcurrent 需为 1 至 64 的工作区级整数或 null');
        return true;
      }
      if (raw === null) patch.maxConcurrent = undefined;
    }
    if (key.trim() === 'model.tool') {
      const raw = singleKey ? body.value : value;
      if (storageKey !== 'model.tool' || (raw !== undefined && raw !== null && typeof raw !== 'string')) {
        sendError(res, 400, 'BAD_REQUEST', 'model.tool 需为工作区级字符串或 null');
        return true;
      }
      const trimmedTool = typeof raw === 'string' ? raw.trim() : '';
      patch = {
        ...patch,
        'model.tool':
          !trimmedTool || trimmedTool.toLowerCase() === 'auto' || trimmedTool.toLowerCase() === 'default'
            ? undefined
            : trimmedTool,
      };
    }
    if (key.trim() === 'autopilotUntil') {
      sendError(res, 400, 'BAD_REQUEST', '请通过 /api/autopilot 调整自动推进状态');
      return true;
    }
    if (!budgetKeys.some((k) => k === key)) continue;
    const raw = singleKey ? body.value : value;
    if (scope || (raw !== null && !validBudget(raw))) {
      sendError(res, 400, 'BAD_REQUEST', `${key} 必须是工作区级的 1 至 100000000 美分整数或 null`);
      return true;
    }
  }

  if (!singleKey) {
    for (const [k, v] of Object.entries(patch)) {
      const decoded = decodeScopedSettingKey(k);
      if (isPrototypePollutionKey(k) || isPrototypePollutionKey(decoded.key) || (decoded.scope && isPrototypePollutionKey(decoded.scope))) {
        sendError(res, 400, 'BAD_REQUEST', `Setting key "${k}" is not allowed`);
        return true;
      }
      const protoErr = findPrototypePollutionKey(v, k);
      if (protoErr) { sendError(res, 400, 'BAD_REQUEST', protoErr); return true; }
      const secretErr =
        findSecretViolation(v, decoded.key) ??
        (decoded.scope ? findSecretViolation(decoded.scope, 'scope') ?? findSecretViolation(null, decoded.scope) : null);
      if (secretErr) { sendError(res, 400, 'SECRET_NOT_ALLOWED', secretErr); return true; }
      if (isInvalidRuntimeValue(decoded.key, v)) {
        sendError(res, 400, 'BAD_REQUEST', `Invalid runtime mode for "${decoded.key}": unsupported runtime mode`);
        return true;
      }
    }
  }

  if (
    patch.onboardingCompleted === true &&
    typeof patch.projectRuntime === 'string' &&
    patch.projectRuntime.trim() &&
    patch.rootRuntime === undefined &&
    patch['runtime.root'] === undefined
  ) {
    patch = { ...patch, rootRuntime: patch.projectRuntime.trim() };
  }

  if (replace && !isOwner) {
    sendError(res, 403, 'FORBIDDEN', '需要管理员（Owner）登录会话才能整体覆盖设置');
    return true;
  }
  if (!isOwner && Object.keys(patch).some((k) => !EDITOR_WRITABLE_SETTING_KEYS.has(k))) {
    sendError(
      res,
      403,
      'FORBIDDEN',
      '需要管理员（Owner）登录会话才能修改非界面偏好设置',
    );
    return true;
  }

  // Unified host-side workspace validation, directory creation & canonicalization
  for (const storageKey of Object.keys(patch)) {
    const decodedKey = decodeScopedSettingKey(storageKey).key.trim();
    const rawVal = patch[storageKey];
    if (
      (decodedKey === 'workspaceDir' || decodedKey === 'defaultWorkspace') &&
      rawVal !== undefined &&
      rawVal !== null &&
      !(typeof rawVal === 'string' && rawVal.trim() === '')
    ) {
      try {
        const canonicalWs = await ensureAndCanonicalizeWorkspaceDir(rawVal, ctx.env, ctx.config);
        patch = { ...patch, [storageKey]: canonicalWs };
      } catch (err: unknown) {
        const e = err as Error & { status?: number; code?: string };
        sendError(res, e.status ?? 400, e.code ?? 'INVALID_WORKSPACE_DIR', e.message);
        return true;
      }
    } else if (
      decodedKey === 'providerBaseUrl' &&
      rawVal !== undefined &&
      rawVal !== null &&
      !(typeof rawVal === 'string' && rawVal.trim() === '')
    ) {
      if (typeof rawVal !== 'string') {
        sendError(res, 400, 'INVALID_PROVIDER_BASE_URL', 'providerBaseUrl must be a non-empty http(s) URL');
        return true;
      }
      const checked = validateProviderBaseUrl(rawVal);
      if (!checked.ok) {
        sendError(res, 400, 'INVALID_PROVIDER_BASE_URL', checked.error);
        return true;
      }
      patch = { ...patch, [storageKey]: checked.normalized };
    }
  }

  // Serialize runtime/model/workspace/provider/replace mutations across the full read-existing ->
  // actor sync -> settings/policy/provider-keys commit -> rollback critical section,
  // while letting pure UI preference saves (theme, uiPrefs, etc.) bypass hung actor IPC.
  const requiresRuntimeSyncQueue = replace || Object.keys(patch).some((k) => isOwnerOnlySettingKey(k));
  const runSaveFlow = async (): Promise<boolean> => {
  patch = { ...patch };

  // P1-04 / P1-11: Extract optional staged provider-key activation token before persisting settings
  let providerKeyStagingId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(patch, 'providerKeyStagingId')) {
    const rawStaging = patch.providerKeyStagingId;
    const cleanedPatch: Record<string, unknown> = { ...patch };
    delete cleanedPatch.providerKeyStagingId;
    patch = cleanedPatch;
    if (typeof rawStaging === 'string' && rawStaging.trim()) {
      providerKeyStagingId = rawStaging.trim();
      if (
        !ctx.config.providerKeysPath ||
        !hasStagedProviderKeyInFile(ctx.config.providerKeysPath, providerKeyStagingId)
      ) {
        sendError(
          res,
          400,
          'STAGED_PROVIDER_NOT_FOUND',
          '待激活的模型凭证已过期或不存在，请重新保存模型配置',
        );
        return true;
      }
    }
  }

  let customProfileId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(patch, 'customProfileId')) {
    const rawCustomProfile = patch.customProfileId;
    const cleanedPatch: Record<string, unknown> = { ...patch };
    delete cleanedPatch.customProfileId;
    patch = cleanedPatch;
    if (typeof rawCustomProfile === 'string' && rawCustomProfile.trim()) {
      const candidate = rawCustomProfile.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(candidate)) {
        sendError(res, 400, 'BAD_REQUEST', 'Invalid customProfileId');
        return true;
      }
      customProfileId = candidate;
    }
  }

  // Explicit model reset on CLI switch or default selection (P1-10) + defensive cross-runtime cleanup (R58-2)
  const existingSettings = replace ? {} : readEffectiveSettingsStrict(ctx, { bypassCache: true });

  // Normalize all runtime aliases before validation, actor sync, and disk
  // persistence.  This makes a single settings save the source of truth for
  // both root and project runtime readers, including legacy runtimeMode-only
  // clients.
  patch = canonicalizeRuntimeSettingsPatch(patch, existingSettings);
  // `defaultModel` is the legacy spelling of `model.root`. Persist both on a
  // write so policy, onboarding, and runtime readers cannot select different
  // models after a partial settings save.
  patch = canonicalizeRootModelSettingsPatch(patch);

  // Flat root + worker model unification: fold legacy `model.project` / `model.worker`
  // writes into canonical `worker` and purge competing alias keys from persisted settings.
  const hasPatchWorker = Object.prototype.hasOwnProperty.call(patch, 'worker');
  const hasPatchModelWorker = Object.prototype.hasOwnProperty.call(patch, 'model.worker');
  const hasPatchModelProject = Object.prototype.hasOwnProperty.call(patch, 'model.project');
  if (hasPatchWorker || hasPatchModelWorker || hasPatchModelProject) {
    const folded: Record<string, unknown> = { ...patch };
    const nextWorkerVal =
      readSettingStr(patch, 'worker', 'model.worker', 'model.project') ??
      (hasPatchWorker ? patch.worker : hasPatchModelWorker ? patch['model.worker'] : patch['model.project']);
    folded.worker = nextWorkerVal;
    if (!replace && (hasPatchModelWorker || Object.prototype.hasOwnProperty.call(existingSettings, 'model.worker'))) {
      folded['model.worker'] = undefined;
    } else {
      delete folded['model.worker'];
    }
    if (!replace && (hasPatchModelProject || Object.prototype.hasOwnProperty.call(existingSettings, 'model.project'))) {
      folded['model.project'] = undefined;
    } else {
      delete folded['model.project'];
    }
    patch = folded;
  }

  // P2-02: Sanitize desktop.imports on raw Settings saves too (strip retired CLI IDs & invalid primary),
  // preserving previously imported non-CLI selections when omitted by a partial update (e.g. custom_api clearing CLIs).
  if (
    patch['desktop.imports'] &&
    typeof patch['desktop.imports'] === 'object' &&
    !Array.isArray(patch['desktop.imports'])
  ) {
    const incomingImports = patch['desktop.imports'] as Record<string, unknown>;
    const prevImports =
      !replace &&
      existingSettings['desktop.imports'] &&
      typeof existingSettings['desktop.imports'] === 'object' &&
      !Array.isArray(existingSettings['desktop.imports'])
        ? (existingSettings['desktop.imports'] as Record<string, unknown>)
        : null;
    if (req.headers['x-leaf-root-token'] !== undefined && (!Array.isArray(prevImports?.codingCliIds) ||
        !prevImports.codingCliIds.includes(incomingImports.primaryCodingCliId))) {
      sendError(res, 400, 'BAD_REQUEST', 'Select an already imported CLI');
      return true;
    }
    const mergedImports: Record<string, unknown> = { ...incomingImports };
    if (prevImports) {
      for (const keepKey of ['codingCliIds', 'mcpServerIds', 'gitRepoIds', 'browserProfileIds', 'modelRuntimeIds'] as const) {
        if (!Object.hasOwn(incomingImports, keepKey) && Array.isArray(prevImports[keepKey])) {
          mergedImports[keepKey] = prevImports[keepKey];
        }
      }
    }
    const sanitizedImports = sanitizeDesktopImportsForPersistence(mergedImports);
    patch = { ...patch, 'desktop.imports': sanitizedImports };
  }
  const nextProjectRuntime = readSettingStr(patch, 'projectRuntime', 'runtime.project');
  const prevProjectRuntime = readSettingStr(existingSettings, 'projectRuntime', 'runtime.project', 'rootRuntime', 'runtime.root', 'runtimeMode');
  const nextRootRuntime = readSettingStr(patch, 'rootRuntime', 'runtime.root');
  const prevRootRuntime = readSettingStr(existingSettings, 'rootRuntime', 'runtime.root', 'runtimeMode');
  const nextFallbackRuntime = readSettingStr(patch, 'runtimeMode');

  // Guard A: Block activating an unauthenticated or unsupported CLI runtime.
  const requestedCliDrivers = new Set<string>();
  const collectCliDriver = (mode: unknown) => {
    const cli = typeof mode === 'string' ? parseCanonicalCliDriverName(mode.trim().toLowerCase()) : null;
    if (cli) requestedCliDrivers.add(cli);
  };
  collectCliDriver(nextRootRuntime);
  collectCliDriver(nextProjectRuntime);
  collectCliDriver(nextFallbackRuntime);
  for (const [storageKey, rawVal] of Object.entries(patch)) {
    const decoded = decodeScopedSettingKey(storageKey);
    if (decoded.scope && (decoded.key === 'runtimeMode' || decoded.key === 'runtime')) collectCliDriver(rawVal);
    else if (!decoded.scope && decoded.key.startsWith('runtime.') && decoded.key !== 'runtime.root' && decoded.key !== 'runtime.project') {
      collectCliDriver(rawVal);
    }
  }
  if (patch.actorRuntimes && typeof patch.actorRuntimes === 'object' && !Array.isArray(patch.actorRuntimes)) {
    for (const rawVal of Object.values(patch.actorRuntimes)) collectCliDriver(rawVal);
  }
  const patchedImports = patch['desktop.imports'];
  if (patchedImports && typeof patchedImports === 'object' && !Array.isArray(patchedImports)) {
    const primaryId = (patchedImports as Record<string, unknown>).primaryCodingCliId;
    if (typeof primaryId === 'string' && primaryId.trim()) {
      const shortCli = cliCatalogIdToShortId(primaryId.trim() as Parameters<typeof cliCatalogIdToShortId>[0]);
      if (shortCli) requestedCliDrivers.add(shortCli);
    }
  }
  for (const cliDriver of requestedCliDrivers) {
    const cliErr = await checkCliRuntimeReadiness(ctx, cliDriver);
    if (cliErr) {
      sendError(res, 400, cliErr.code, cliErr.message);
      return true;
    }
  }

  const rawActiveProvider = readSettingStr(patch, 'activeProviderKind', 'defaultProvider') ??
    (patch.rootRuntime === 'api' || patch.projectRuntime === 'api' ? readSettingStr(patch, 'providerKind') : undefined);
  let mappedSlot = normalizeApiProviderSlot(rawActiveProvider);
  const explicitProviderActivation = Boolean(mappedSlot);

  // Guard B: Block switching to API without configured credentials or resolvable API model.
  const switchingRootToApi = runtimeFamily(nextRootRuntime) === 'api' || (!nextRootRuntime && runtimeFamily(nextFallbackRuntime) === 'api');
  const switchingProjectToApi = runtimeFamily(nextProjectRuntime) === 'api' || (!nextProjectRuntime && runtimeFamily(nextFallbackRuntime) === 'api');
  const isActivatingApi = (switchingRootToApi || switchingProjectToApi) && !providerKeyStagingId;
  if (isActivatingApi) {
    const configuredCreds = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env).filter((c) => c.configured);
    const effectiveBaseUrl = readSettingStr(patch, 'providerBaseUrl') ?? readSettingStr(existingSettings, 'providerBaseUrl');
    const providerHint = rawActiveProvider ?? readSettingStr(existingSettings, 'activeProviderKind', 'providerKind');
    const hasKeylessLocalBaseUrl = isKeylessLocalBaseUrl(effectiveBaseUrl, providerHint);
    const existingApiSlot = normalizeApiProviderSlot(readSettingStr(existingSettings, 'activeProviderKind', 'providerKind'));
    const hasSlotCred = (slot: 'openai' | 'anthropic' | 'gemini' | 'custom'): boolean =>
      slot === 'custom' && customProfileId
        ? configuredCreds.some((c) => c.provider === 'custom' && c.profileId === customProfileId)
        : configuredCreds.some((c) => c.provider === slot) ||
          hasProviderKeyConfiguredInEnv(slot, ctx.env) ||
          (slot === 'custom' && hasKeylessLocalBaseUrl);

    if (mappedSlot) {
      if (!hasSlotCred(mappedSlot)) {
        sendError(
          res,
          400,
          'PROVIDER_NOT_CONFIGURED',
          `目标模型提供商 "${mappedSlot}" 尚未配置有效凭证，无法切换运行槽位`,
        );
        return true;
      }
    } else {
      const resolvedSlot =
        (existingApiSlot && hasSlotCred(existingApiSlot) ? existingApiSlot : null) ??
        configuredCreds[0]?.provider ??
        null;
      if (!resolvedSlot && !hasKeylessLocalBaseUrl) {
        sendError(
          res,
          400,
          'API_NOT_CONFIGURED',
          'API 尚未配置可用凭证，请先在「模型服务与 API Key」添加并保存服务商配置后再切换。',
        );
        return true;
      }
      if (resolvedSlot && (!existingApiSlot || readSettingStr(existingSettings, 'providerKind') === 'local_cli')) {
        mappedSlot = resolvedSlot;
        patch = { ...patch, activeProviderKind: resolvedSlot, providerKind: resolvedSlot };
      }
    }
  }

  // The Console's "set default" PUT carries only the provider and runtimes.
  // Derive the model before actor/policy sync so all writes share the same rollback.
  const activateRootProvider = mappedSlot && !providerKeyStagingId && (explicitProviderActivation || switchingRootToApi) && runtimeFamily(nextRootRuntime ?? prevRootRuntime ?? 'api') === 'api';
  if (activateRootProvider && mappedSlot) {
    const target = readProviderActivationTarget(
      ctx,
      mappedSlot,
      mappedSlot === 'custom' ? customProfileId : undefined,
    );
    patch = { ...patch, activeProviderKind: mappedSlot, providerKind: mappedSlot, providerBaseUrl: target.providerBaseUrl };
    if (!isExplicitEmptyModelClear(patch)) {
      const model = readSettingStr(patch, 'model.root', 'defaultModel') ?? target['model.root'];
      patch['model.root'] = patch.defaultModel = model;
    }
  }
  if (isActivatingApi && !explicitProviderActivation) {
    const activeBaseUrl = readSettingStr(patch, 'providerBaseUrl') ?? readSettingStr(existingSettings, 'providerBaseUrl');
    const activeProviderHint = readSettingStr(patch, 'activeProviderKind', 'providerKind') ?? readSettingStr(existingSettings, 'activeProviderKind', 'providerKind');
    const resolvedSlot =
      mappedSlot ??
      normalizeApiProviderSlot(readSettingStr(existingSettings, 'activeProviderKind', 'providerKind')) ??
      (isKeylessLocalBaseUrl(activeBaseUrl, activeProviderHint) ? 'custom' : null);
    const providerTargetModel = resolvedSlot
      ? readProviderActivationTarget(
          ctx,
          resolvedSlot,
          resolvedSlot === 'custom' ? customProfileId : undefined,
        )['model.root']
      : undefined;
    const patchRootModel = readSettingStr(patch, 'model.root', 'defaultModel');
    const patchWorkerModel = readSettingStr(patch, 'worker');
    const existingRootModel = !isExplicitEmptyModelClear(patch)
      ? readSettingStr(existingSettings, 'model.root', 'defaultModel')
      : undefined;
    const existingWorkerModel = !isExplicitEmptyWorkerModelClear(patch, nextProjectRuntime !== undefined)
      ? readSettingStr(existingSettings, 'worker', 'model.worker', 'model.project')
      : undefined;
    const hasRootActorApiModel = () =>
      queryActiveRootActors(ctx.store).some((a) => isUsableApiModel(applyRuntimeModeToActorModel(a.model, 'api', resolvedSlot ?? undefined)));
    const hasRootApiModel =
      isUsableApiModel(patchRootModel) ||
      isUsableApiModel(existingRootModel) ||
      isUsableApiModel(providerTargetModel) ||
      isUsableApiModel(ctx.config.defaultModel) ||
      (isKeylessLocalBaseUrl(activeBaseUrl, activeProviderHint) && hasRootActorApiModel());
    const hasWorkerApiModel =
      isUsableApiModel(patchWorkerModel) ||
      hasRootApiModel ||
      isUsableApiModel(existingWorkerModel);
    if ((switchingRootToApi && !hasRootApiModel) || (switchingProjectToApi && !hasWorkerApiModel)) {
      sendError(
        res,
        400,
        'API_MODEL_REQUIRED',
        'API 尚未设置默认模型，请先选择或填写默认模型后再保存。',
      );
      return true;
    }
  }
  if (runtimeFamily(nextRootRuntime) === 'harness' && !isExplicitEmptyModelClear(patch) &&
      !readSettingStr(patch, 'model.root', 'defaultModel')) {
    const saved = readSettingStr(existingSettings, 'model.root', 'defaultModel');
    if (saved && inferHarnessCli(saved)) patch['model.root'] = saved;
  }
  const effectiveApiProvider = readSettingStr(patch, 'activeProviderKind', 'providerKind') ?? readSettingStr(existingSettings, 'activeProviderKind', 'providerKind');
  normalizeModelSettings(patch, effectiveApiProvider);
  const projectRuntimeChanged = Boolean(nextProjectRuntime && prevProjectRuntime && runtimeFamily(nextProjectRuntime) !== runtimeFamily(prevProjectRuntime));
  const rootRuntimeChanged = Boolean(nextRootRuntime && prevRootRuntime && runtimeFamily(nextRootRuntime) !== runtimeFamily(prevRootRuntime));
  // A bare name from the last CLI can look valid to another driver. Treat a
  // primary CLI change without a new model as a reset, including partial PUTs.
  if (nextRootRuntime && runtimeFamily(nextRootRuntime) !== 'api' && (!prevRootRuntime || rootRuntimeChanged) &&
      !readSettingStr(patch, 'model.root', 'defaultModel') && hasDesktopRuntimeSettings({ ...existingSettings, ...patch })) {
    patch['model.root'] = '';
  }
  const syncPatch: Record<string, unknown> = { ...patch };
  const effectiveApiProviderHasCustomBaseUrl = (() => {
    if (!effectiveApiProvider) return false;
    const parsed = parseApiTargetSpec(effectiveApiProvider)?.provider;
    if (!parsed || parsed === 'custom') return true;
    const creds = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
    const match = creds.find((c) => c.provider === parsed && c.configured);
    return Boolean(match?.baseUrl && match.baseUrl.trim());
  })();
  const isExplicitApiProviderMismatch = (
    key: 'worker' | 'model.root',
    targetRuntime: string | undefined,
    runtimeChanged: boolean,
  ): string | null => {
    if (!targetRuntime || runtimeFamily(targetRuntime) !== 'api' || runtimeChanged || providerKeyStagingId) return null;
    if (!Object.prototype.hasOwnProperty.call(patch, key)) return null;
    const candidate = patch[key];
    if (typeof candidate !== 'string' || !candidate.trim()) return null;
    const trimmed = candidate.trim();
    if (trimmed.includes('/') || trimmed.includes(':')) return null;
    const lower = trimmed.toLowerCase();
    if (isBareClaudeCliAlias(lower) || parseCliPrefixFromModel(trimmed) || resolveDelegateModelFromRolePolicy(trimmed, 'auto')) return null;
    if (effectiveApiProviderHasCustomBaseUrl) return null;
    const provider = effectiveApiProvider ? parseApiTargetSpec(effectiveApiProvider)?.provider : undefined;
    if (!provider || provider === 'custom') return null;
    const inferred = inferBareApiVendor(lower);
    if (inferred && inferred !== provider) return trimmed;
    return null;
  };
  const mismatchedExplicitApiModel =
    isExplicitApiProviderMismatch('model.root', nextRootRuntime, rootRuntimeChanged) ??
    isExplicitApiProviderMismatch('worker', nextProjectRuntime, projectRuntimeChanged);
  if (mismatchedExplicitApiModel) {
    sendError(
      res,
      400,
      'MODEL_PROVIDER_MISMATCH',
      `模型 "${mismatchedExplicitApiModel}" 与当前默认 API 服务商（${effectiveApiProvider}）不兼容，请先在「模型服务与 API Key」切换默认服务商或选择匹配模型`,
    );
    return true;
  }
  const shouldClearIncompatibleModel = (
    key: 'worker' | 'model.root',
    targetRuntime: string | undefined,
    runtimeChanged: boolean,
  ): boolean => {
    if (!targetRuntime) return false;
    const hasInPatch = Object.prototype.hasOwnProperty.call(patch, key);
    const candidate = hasInPatch
      ? patch[key]
      : key === 'worker'
        ? readSettingStr(existingSettings, 'worker', 'model.worker', 'model.project')
        : existingSettings[key];
    if (typeof candidate !== 'string' || !candidate.trim()) return false;
    if (hasInPatch && !runtimeChanged && runtimeFamily(targetRuntime) === 'api' && effectiveApiProviderHasCustomBaseUrl) {
      const trimmed = candidate.trim();
      const lower = trimmed.toLowerCase();
      if (!trimmed.includes('/') && !trimmed.includes(':') && !isBareClaudeCliAlias(lower) && !parseCliPrefixFromModel(trimmed) && !resolveDelegateModelFromRolePolicy(trimmed, 'auto')) {
        return false;
      }
    }
    if (!isSettingModelIncompatibleWithRuntime(candidate, targetRuntime, effectiveApiProvider)) return false;
    return !hasInPatch || runtimeChanged || (!candidate.includes('/') && !candidate.includes(':'));
  };

  const incompatibleWorkerClear = shouldClearIncompatibleModel('worker', nextProjectRuntime, projectRuntimeChanged);
  const incompatibleRootModelClear = shouldClearIncompatibleModel('model.root', nextRootRuntime, rootRuntimeChanged);

  const projectRuntimeTargeted = Boolean(
    nextProjectRuntime ||
      (!readSettingStr(existingSettings, 'projectRuntime', 'runtime.project') &&
        readSettingStr(patch, 'runtimeMode')),
  );
  const explicitModelClear =
    (!(typeof patch['model.root'] === 'string' && patch['model.root'].trim()) &&
      isExplicitEmptyModelClear(patch)) ||
    incompatibleRootModelClear;
  const explicitWorkerModelClear =
    (!(typeof patch.worker === 'string' && patch.worker.trim()) &&
      isExplicitEmptyWorkerModelClear(patch, projectRuntimeTargeted)) ||
    incompatibleWorkerClear;
  if (
    explicitModelClear ||
    explicitWorkerModelClear ||
    Object.prototype.hasOwnProperty.call(patch, 'clearDefaultModel')
  ) {
    const cleanedPatch: Record<string, unknown> = { ...patch };
    delete cleanedPatch.clearDefaultModel;
    if (explicitModelClear) {
      cleanedPatch['model.root'] = undefined;
      cleanedPatch.defaultModel = undefined;
      if (incompatibleRootModelClear) syncPatch['model.root'] = '';
    }
    if (explicitWorkerModelClear) {
      cleanedPatch.worker = undefined;
      if (!replace && Object.prototype.hasOwnProperty.call(existingSettings, 'model.worker')) {
        cleanedPatch['model.worker'] = undefined;
      }
      if (!replace && Object.prototype.hasOwnProperty.call(existingSettings, 'model.project')) {
        cleanedPatch['model.project'] = undefined;
      }
      if (incompatibleWorkerClear) syncPatch.worker = '';
    }
    patch = cleanedPatch;
  }

  // Keep tentative settings private while the bridge awaits actor writes. Snapshot and
  // publish synchronously afterwards so a failed request cannot undo another save.
  const nextWorkspace = typeof patch.workspaceDir === 'string' ? patch.workspaceDir.trim() : '';
  // Capture the read-authorized fallback (e.g. CLI restore into data/workspace)
  // before actor sync changes the directory used by the live fileReadRoots getter.
  const priorRoots = nextWorkspace ? ctx.config.fileReadRoots ?? ctx.config.workFileRoots : [];
  const previousActorDir = nextWorkspace ? ctx.store.getAgent?.(ctx.store.getRootActorId?.() ?? 'root')?.work_dir : undefined;
  let actorSync: { rollback: () => Promise<void>; updatedActorIds: string[] };
  try {
    actorSync = await syncActorsForRuntimeSettings(ctx, syncPatch, { patch, replace });
  } catch (err: unknown) {
    const e = err as Error & { status?: number; code?: string };
    sendError(res, e.status ?? 502, e.code ?? 'ACTOR_SYNC_FAILED', e.message);
    return true;
  }

  let commitFailure:
    | { status: number; code: string; message: string }
    | { rethrow: unknown }
    | undefined;
  let successPayload: Record<string, unknown> | undefined;
  await withSettingsWriteQueue(ctx, async () => {
  let prevDiskSettings: Record<string, unknown> | undefined;
  const persistToStore = () => {
    if (ctx.settingsStore) {
      if (replace) {
        try {
          prevDiskSettings = ctx.settingsStore.readAllStrict({ bypassCache: true });
        } catch {
          prevDiskSettings = undefined;
        }
      } else {
        prevDiskSettings = ctx.settingsStore.readAllStrict({ bypassCache: true });
      }
    }
    if (ctx.settingsStore) {
      reconcileSettingsOverlay(ctx);
    }
    const previous = ctx.settingsStore
      ? { ...prevDiskSettings, ...Object.fromEntries(ctx.settingsOverlay) }
      : Object.fromEntries(ctx.settingsOverlay);
    mergeUiPrefs(patch, previous, replace);
    mergeCliMaxConcurrent(patch, previous, replace);
    applyConcurrencySettings(patch, previous, ctx.config.policyStore, plan);
    if (replace && !Object.hasOwn(patch, 'maxConcurrent') && validMaxConcurrent(previous.maxConcurrent)
        && previous.maxConcurrent === ctx.config.policyStore?.getSnapshot({ force: true }).policy.runnerMaxConcurrency) {
      patch.maxConcurrent = undefined;
    }
    if (ctx.settingsStore) {
      ctx.settingsStore.setPatch(patch, replace);
    }
  };
  try {
    if (ctx.settingsStore) {
      ctx.settingsStore.withWriteLock(persistToStore);
    } else {
      persistToStore();
    }
  } catch (err) {
    commitFailure = { rethrow: err };
    return;
  }
  const prevOverlay = new Map(ctx.settingsOverlay);
  const prevChangedAt = new Map(getSettingsChangedAt(ctx.store));

  let rollbackPolicy: (() => void) | undefined;
  const rollbackSettings = () => {
    try {
      rollbackPolicy?.();
    } catch {
      // A concurrent policy edit takes precedence over best-effort compensation.
    }
    ctx.settingsOverlay.clear();
    for (const [k, v] of prevOverlay.entries()) ctx.settingsOverlay.set(k, v);
    changedAt.clear();
    for (const [k, v] of prevChangedAt.entries()) changedAt.set(k, v);
    if (ctx.settingsStore && prevDiskSettings !== undefined) {
      try {
        ctx.settingsStore.setPatch(prevDiskSettings, true);
      } catch {
        // Best-effort rollback
      }
    }
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
  };

  if (replace) ctx.settingsOverlay.clear();
  const now = Date.now();
  const changedAt = getSettingsChangedAt(ctx.store);
  if (replace) changedAt.clear();
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) {
      ctx.settingsOverlay.delete(k);
      changedAt.delete(k);
    } else {
      ctx.settingsOverlay.set(k, v);
      changedAt.set(k, now);
    }
  }

  const prevPolicyDefault = ctx.config.policyStore?.getSnapshot({ force: true }).policy.defaultModel;
  if (nextWorkspace || Object.hasOwn(patch, 'maxConcurrent') || patchTouchesRootModelPolicy(patch) || Object.hasOwn(patch, 'model.tool')) {
    const previous = prevDiskSettings?.workspaceDir ?? prevOverlay.get('workspaceDir') ?? previousActorDir;
    try {
      rollbackPolicy = syncSettingsPolicy(
        ctx,
        patch,
        nextWorkspace ? { previous, next: nextWorkspace, priorRoots } : undefined,
        readEffectiveSettings(ctx),
      );
    } catch (err) {
      rollbackSettings();
      commitFailure = { status: 500, code: 'POLICY_SYNC_FAILED', message: err instanceof Error ? err.message : String(err) };
      return;
    }
  }

  // P1-04 / P1-11: Atomically commit staged provider slot OR activate existing slot AFTER settings + actor sync succeed
  if (providerKeyStagingId && ctx.config.providerKeysPath) {
    try {
      const committed = commitStagedProviderKeyInFile(
        ctx.config.providerKeysPath,
        providerKeyStagingId,
        mappedSlot ?? undefined,
      );
      if (!committed.committed) {
        rollbackSettings();
        commitFailure = {
          status: 409,
          code: 'PROVIDER_ACTIVATION_FAILED',
          message: '无法激活待生效的模型凭证槽位，已回滚设置变更',
        };
        return;
      }
    } catch (err: unknown) {
      rollbackSettings();
      const msg = err instanceof Error ? err.message : String(err);
      commitFailure = { status: 500, code: 'PROVIDER_ACTIVATION_FAILED', message: `激活模型凭证失败：${msg}` };
      return;
    }
  } else if (mappedSlot && ctx.config.providerKeysPath) {
    let keyFileExists = false;
    try {
      keyFileExists = fs.existsSync(ctx.config.providerKeysPath);
    } catch {
      keyFileExists = false;
    }
    let activated = false;
    if (keyFileExists) {
      try {
        activated = setDefaultProviderInKeyFile(
          ctx.config.providerKeysPath,
          mappedSlot,
          mappedSlot === 'custom' && customProfileId ? { profileId: customProfileId } : {},
        );
      } catch (err: unknown) {
        rollbackSettings();
        const msg = err instanceof Error ? err.message : String(err);
        commitFailure = { status: 500, code: 'PROVIDER_ACTIVATION_FAILED', message: `切换默认模型提供商失败：${msg}` };
        return;
      }
    }
    const isSwitchingToApi = activateRootProvider || patch.rootRuntime === 'api' || patch.projectRuntime === 'api';
    if (!activated && isSwitchingToApi && !hasProviderKeyConfiguredInEnv(mappedSlot, ctx.env)) {
      rollbackSettings();
      commitFailure = {
        status: 400,
        code: 'PROVIDER_NOT_CONFIGURED',
        message: `目标模型提供商 "${mappedSlot}" 尚未配置有效凭证，无法切换运行槽位`,
      };
      return;
    }
  }

  // Settings now drive delegation directly. Retire the old setup mirror only
  // after actor sync and credential activation have both succeeded.
  if (replace || Object.keys(patch).some((key) =>
    RUNTIME_SETTING_KEYS.has(key) || ['model.root', 'model.project', 'worker', 'defaultModel', 'activeProviderKind', 'providerKind', 'providerBaseUrl'].includes(key)
  )) {
    syncDefaultWorkerModel(ctx, { ...prevDiskSettings, ...Object.fromEntries(prevOverlay) }, undefined, prevPolicyDefault);
    const effectiveAfter = readEffectiveSettings(ctx);
    const effectiveRootRuntime = readSettingStr(effectiveAfter, 'rootRuntime', 'runtime.root', 'runtimeMode');
    if (effectiveRootRuntime) {
      syncNodeSetupPolicyBestEffort(ctx, {
        runtime: effectiveRootRuntime,
        model: readSettingStr(effectiveAfter, 'model.root', 'defaultModel') ?? null,
        baseUrl: readSettingStr(effectiveAfter, 'providerBaseUrl') ?? null,
      });
    }
  }

  // Settings are read from storage. Posting to the root inbox starts a paid turn.
  invalidateResponseCacheDomain(ctx.store, 'bootstrap');
  if (Object.prototype.hasOwnProperty.call(patch, 'workspaceDir')) {
    invalidateResponseCacheDomain(ctx.store, 'issues');
  }
  if (Object.hasOwn(patch, 'uiPrefs')) publishUiPrefs(ctx);
  const nonUiKeys = Object.keys(patch).filter((k) => k !== 'uiPrefs' && k !== 'uiPrefsUpdatedAt');
  if (replace || nonUiKeys.length > 0) publishSettingsUpdated(ctx, nonUiKeys);
  if (replace || Object.hasOwn(patch, 'dailyBudgetCents') || Object.hasOwn(patch, 'monthlyBudgetCents')) {
    ctx.nodeTurnDispatcher?.onSettingsUpdated?.();
  }
  successPayload = { ok: true, ...(await buildWireSettingsPayload(ctx, isOwner)) };
  });
  if (commitFailure) {
    await actorSync.rollback();
    if ('rethrow' in commitFailure) throw commitFailure.rethrow;
    sendError(res, commitFailure.status, commitFailure.code, commitFailure.message);
    return true;
  }
  const autoUnholdScope = collectEngineSettingsAutoUnholdScope(syncPatch, {
    replace,
    hasStagedProviderKey: Boolean(providerKeyStagingId),
  });
  const resumeActorIds = [...new Set([...autoUnholdScope.targetedActorIds, ...actorSync.updatedActorIds])];
  if (autoUnholdScope.includeRoot || resumeActorIds.length > 0) {
    await autoResumeHeldActorsBestEffort(ctx, {
      trigger: 'settings_save',
      includeRoot: autoUnholdScope.includeRoot,
      actorIds: resumeActorIds,
    });
  }
  sendJson(res, 200, successPayload ?? { ok: true, ...(await buildWireSettingsPayload(ctx, isOwner)) });
  return true;
  };
  return requiresRuntimeSyncQueue
    ? await withRuntimeSettingsSyncQueue(ctx, runSaveFlow)
    : await runSaveFlow();
}
