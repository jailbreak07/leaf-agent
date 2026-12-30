import { budgetKeys } from '../../../../store/src/index.ts';

export const SCOPED_SETTING_SEP = '::';

export const RUNTIME_SETTING_KEYS = new Set(['projectRuntime', 'rootRuntime', 'runtimeMode', 'runtime.project', 'runtime.root']);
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
export const isOwnerOnlySettingKey = (storageKey: string): boolean => {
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

export function readSettingStr(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

export function encodeScopedSettingKey(key: string, scope?: string): string {
  return scope ? `${key}${SCOPED_SETTING_SEP}${scope}` : key;
}

export function decodeScopedSettingKey(storageKey: string): { key: string; scope?: string } {
  const idx = storageKey.indexOf(SCOPED_SETTING_SEP);
  if (idx > 0) {
    const key = storageKey.slice(0, idx);
    const scope = storageKey.slice(idx + SCOPED_SETTING_SEP.length);
    if (scope) return { key, scope };
  }
  return { key: storageKey };
}
