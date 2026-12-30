import fs from 'node:fs';
import path from 'node:path';
import type { GatewayServer } from '../../../gateway/src/index.ts';
import type { LeafUpConfig } from '../config.ts';
import type { InlineDesktopHoldReason } from './types.ts';

export function isDesktopExecutionGateReason(reason: string | undefined): boolean {
  return reason === 'panic_stop' || reason === 'node_paused' || reason === 'node_resumed'
    || reason === 'desktop_execution_gate';
}

export function readInlineSettings(settingsPath: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, ''));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
}

function readInlineJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function inlineNonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function hasConfiguredProviderKeysFile(providerKeysPath: string, env: NodeJS.ProcessEnv): boolean {
  const doc = readInlineJsonObject(providerKeysPath);
  if (!doc) return false;
  const providersNode =
    doc.providers && typeof doc.providers === 'object' && !Array.isArray(doc.providers)
      ? (doc.providers as Record<string, unknown>)
      : doc;
  const inspectEntry = (entry: unknown): boolean => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const rec = entry as Record<string, unknown>;
    if (inlineNonEmpty(rec.apiKey)) return true;
    const keyEnv = inlineNonEmpty(rec.apiKeyEnv);
    if (keyEnv && inlineNonEmpty(env[keyEnv])) return true;
    if (Array.isArray(rec.keys)) {
      return rec.keys.some((item) => inspectEntry(item));
    }
    return false;
  };
  for (const value of Object.values(providersNode)) {
    if (inspectEntry(value)) return true;
  }
  return false;
}

export function hasConfiguredExecutionBackend(opts: {
  settingsPath: string;
  dataDir: string;
  gatewayConfig: GatewayServer['config'];
  env: NodeJS.ProcessEnv;
  explicitMockMode: boolean;
  mode: LeafUpConfig['mode'];
}): boolean {
  if (opts.explicitMockMode) return true;
  const managed = inlineNonEmpty(opts.env.LEAF_MANAGED_RUNTIME)?.toLowerCase();
  if (managed === '1' || managed === 'true') return true;
  if (opts.gatewayConfig.availableModels.length > 0 || Boolean(opts.gatewayConfig.defaultModel?.trim())) {
    return true;
  }
  const settings = readInlineSettings(opts.settingsPath);
  if (settings?.onboardingCompleted === true) return true;
  const rootRuntime = (
    inlineNonEmpty(settings?.rootRuntime) ?? inlineNonEmpty(settings?.['runtime.root'])
  )?.toLowerCase();
  if (rootRuntime && rootRuntime !== 'api') return true;
  if (
    inlineNonEmpty(settings?.['model.root']) ||
    inlineNonEmpty(settings?.defaultModel) ||
    inlineNonEmpty(settings?.providerBaseUrl)
  ) {
    return true;
  }
  const policyPath = inlineNonEmpty(opts.env.LEAF_POLICY_PATH) ?? path.join(opts.dataDir, 'policy.json');
  const policy = readInlineJsonObject(policyPath);
  if (inlineNonEmpty(policy?.defaultModel)) return true;
  const providerKeysPath = opts.gatewayConfig.providerKeysPath ?? path.join(opts.dataDir, 'provider-keys.json');
  if (hasConfiguredProviderKeysFile(providerKeysPath, opts.env)) return true;
  const explicitEnvProvider = Boolean(
    opts.mode === 'server' ||
      inlineNonEmpty(opts.env.LEAF_ACTIVE_PROVIDER) ||
      inlineNonEmpty(opts.env.LEAF_DEFAULT_PROVIDER) ||
      inlineNonEmpty(opts.env.LEAF_PROVIDER),
  );
  if (
    explicitEnvProvider &&
    ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY']
      .some((key) => Boolean(inlineNonEmpty(opts.env[key])))
  ) {
    return true;
  }
  return false;
}

export function readDesktopHoldReason(
  settingsPath: string,
  previous?: InlineDesktopHoldReason,
): InlineDesktopHoldReason | undefined {
  const settings = readInlineSettings(settingsPath);
  if (settings === null) return previous;
  if (settings['desktop.panicEngaged'] === true) return 'panic_stop';
  if (settings['desktop.paused'] === true) return 'node_paused';
  return undefined;
}
