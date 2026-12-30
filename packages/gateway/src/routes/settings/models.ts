import {
  canonicalCliModelPrefix,
  inferHarnessCli,
  isCanonicalCliFamily,
  parseApiTargetSpec,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
  resolveDelegateModelFromRolePolicy,
  stripApiModelPrefix,
} from '../../../../platform/src/index.ts';
import { RUNTIME_SETTING_KEYS, readSettingStr } from './keys.ts';

export const VALID_RUNTIME_MODES = new Set([
  'api', 'agy-cli', 'agy', 'codex-cli', 'codex', 'claude-cli', 'claude', 'claude-code', 'harness',
  'opencode', 'opencode-acp', 'devin', 'devin-cli', 'devin-acp',
  'kimi', 'kimi-cli', 'kimi-acp', 'pi', 'pi-cli', 'pi-rpc',
  'oar-agy', 'oar-codex', 'oar-claude', 'oar-opencode', 'oar-devin', 'oar-kimi', 'oar-pi',
]);
const KNOWN_RUNTIME_MODEL_PREFIX_RE =
  /^(?:agy-cli\/|agy\/|codex-cli\/|codex-exec\/|codex\/|claude-cli\/|claude-code\/|claude\/|opencode-acp\/|opencode\/|devin-cli\/|devin-acp\/|devin\/|kimi-cli\/|kimi-acp\/|kimi\/|pi-cli\/|pi-rpc\/|pi\/|oar-agy\/|oar-codex\/|oar-claude\/|oar-opencode\/|oar-devin\/|oar-kimi\/|oar-pi\/|api:)/i;
export const isInvalidRuntimeValue = (k: string, v: unknown): boolean =>
  (RUNTIME_SETTING_KEYS.has(k) || k.startsWith('runtime.')) && v !== undefined && v !== null &&
  (typeof v !== 'string' || !VALID_RUNTIME_MODES.has(v.trim().toLowerCase()));

export function runtimeFamily(mode: unknown): string | null {
  if (typeof mode !== 'string') return null;
  const trimmed = mode.trim().toLowerCase();
  if (!trimmed) return null;
  return parseCanonicalCliDriverName(trimmed) ?? trimmed;
}

export function isBareClaudeCliAlias(lower: string): boolean {
  return lower === 'sonnet' || lower === 'opus' || lower === 'haiku' || /^(?:sonnet|opus|haiku)[-._\d]/.test(lower);
}

export function inferBareApiVendor(lower: string): 'openai' | 'anthropic' | 'gemini' | null {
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

export function isUsableApiModel(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:delegate:|mock\/)/i.test(trimmed)) return false;
  if (parseCliPrefixFromModel(trimmed) || resolveDelegateModelFromRolePolicy(trimmed, 'auto')) return false;
  return !isBareClaudeCliAlias(trimmed.toLowerCase());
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
export function settingsModelId(model: string, provider?: string): string {
  if (!/^api:/i.test(model.trim()) || !model.includes('/')) return model;
  return stripApiModelPrefix(model, provider ?? parseApiTargetSpec(model)?.provider);
}

export function normalizeModelSettings(settings: Record<string, unknown>, provider?: string): void {
  for (const key of ['model.root', 'model.project', 'worker', 'model.worker', 'model.tool', 'defaultModel']) {
    const model = settings[key];
    if (typeof model === 'string') settings[key] = settingsModelId(model, provider);
  }
}

export function canonicalizeWorkerModelSettings(settings: Record<string, unknown>): void {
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

export function isExplicitEmptyModelClear(patch: Record<string, unknown>): boolean {
  // The single-key settings route normalizes an explicit null to undefined.
  return patch.clearDefaultModel === true || ['model.root', 'defaultModel'].some(key =>
    Object.hasOwn(patch, key) && (patch[key] === '' || patch[key] == null));
}

export function isExplicitEmptyWorkerModelClear(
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
