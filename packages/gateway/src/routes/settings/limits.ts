import { budgetKeys, validBudget } from '../../../../store/src/index.ts';
import { getTurnControl, type RouteContext } from '../context.ts';
import {
  applyConcurrencySettings,
  mergeCliMaxConcurrent,
  validCliLimitsPatch,
  validMaxConcurrent,
} from '../runner-concurrency.ts';

export function validateLimit(
  patch: Record<string, unknown>,
  storageKey: string,
  key: string,
  scope: string | undefined,
  raw: unknown,
): string | undefined {
  if (key.trim() === 'cliMaxConcurrent') {
    if (storageKey !== 'cliMaxConcurrent' || (raw !== null && !validCliLimitsPatch(raw))) {
      return 'cliMaxConcurrent 仅支持工作区级配置，且并发上限需为 1 至 64 的整数';
    }
    if (raw === null) patch.cliMaxConcurrent = undefined;
  }
  if (key.trim() === 'maxConcurrent') {
    if (storageKey !== 'maxConcurrent' || (raw !== null && !validMaxConcurrent(raw))) {
      return 'maxConcurrent 需为 1 至 64 的工作区级整数或 null';
    }
    if (raw === null) patch.maxConcurrent = undefined;
  }
  if (budgetKeys.some((k) => k === key) && (scope || (raw !== null && !validBudget(raw)))) {
    return `${key} 必须是工作区级的 1 至 100000000 美分整数或 null`;
  }
}

export function mergeConcurrencyLimits(
  ctx: RouteContext,
  patch: Record<string, unknown>,
  previous: Record<string, unknown>,
  replace: boolean,
  plan: unknown,
): void {
  mergeCliMaxConcurrent(patch, previous, replace);
  applyConcurrencySettings(patch, previous, ctx.config.policyStore, plan);
  if (replace && !Object.hasOwn(patch, 'maxConcurrent') && validMaxConcurrent(previous.maxConcurrent)
      && previous.maxConcurrent === ctx.config.policyStore?.getSnapshot({ force: true }).policy.runnerMaxConcurrency) {
    patch.maxConcurrent = undefined;
  }
}

export function notifyBudgetChange(ctx: RouteContext, patch: Record<string, unknown>, replace: boolean): void {
  if (replace || Object.hasOwn(patch, 'dailyBudgetCents') || Object.hasOwn(patch, 'monthlyBudgetCents')) {
    getTurnControl(ctx)?.onSettingsUpdated?.();
  }
}
