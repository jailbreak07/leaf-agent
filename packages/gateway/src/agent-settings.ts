import { validUiPrefs } from '../../platform/src/index.ts';
import { validBudget } from '../../store/src/index.ts';
import { validCliLimitsPatch, validMaxConcurrent } from './routes/runner-concurrency.ts';
import { findSecretViolation } from './settings-store.ts';

// The same allowlist gates the CLI (including disconnected writes) and the loopback capability.
export const agentSettingKeys = new Set([
  'uiPrefs', 'reasoningEffort', 'compactAtTokens', 'midTurnInjectMode', 'dailyBudgetCents', 'monthlyBudgetCents',
  'rootRuntime', 'projectRuntime', 'model.root', 'worker', 'workspaceDir',
  'maxConcurrent', 'cliMaxConcurrent', 'activeProviderKind', 'providerKind', 'desktop.imports',
]);

export function validAgentSetting(key: string, value: unknown): boolean {
  if (!agentSettingKeys.has(key) || findSecretViolation(value, key)) return false;
  switch (key) {
    case 'uiPrefs': return validUiPrefs(value);
    case 'dailyBudgetCents': case 'monthlyBudgetCents': return value === null || validBudget(value);
    case 'maxConcurrent': return value === null || validMaxConcurrent(value);
    case 'cliMaxConcurrent': return value === null || validCliLimitsPatch(value);
    case 'compactAtTokens': return Number.isInteger(value) && Number(value) >= 4000 && Number(value) <= 2_000_000;
    case 'reasoningEffort': return typeof value === 'string' && /^(none|off|minimal|low|medium|high|xhigh|max|persistent)$/.test(value);
    case 'midTurnInjectMode': return value === 'off' || value === 'tool_result_note';
    case 'providerKind': case 'activeProviderKind':
      return typeof value === 'string' && /^(anthropic|openai|gemini|custom)$/.test(value);
    case 'desktop.imports':
      return !!value && typeof value === 'object' && Object.keys(value).length === 1 &&
        'primaryCodingCliId' in value && typeof value.primaryCodingCliId === 'string';
    case 'model.root': case 'worker': return typeof value === 'string';
    default: return typeof value === 'string' && !!value.trim();
  }
}
