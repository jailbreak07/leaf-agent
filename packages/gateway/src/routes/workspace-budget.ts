import {
  isLoopbackBaseUrl,
  resolveCliBillingEnv,
  resolveTurnExecutionPlan,
  turnBillingMode,
} from '../../../platform/src/index.ts';
import { budgetBlock, budgetLimits } from '../../../store/src/index.ts';
import { sendError } from '../auth.ts';
import type { RouteContext, RouteRequest } from './context.ts';

export function readBudgetLimits(ctx: RouteContext) {
  return budgetLimits(ctx.settingsStore?.readAll() ?? Object.fromEntries(ctx.settingsOverlay));
}

export function actorBudgetBlock(store: RouteContext['store'], settings: Record<string, unknown>,
  env: NodeJS.ProcessEnv, actorId = 'root') {
  const actor = store.getAgent(actorId === 'root' ? store.getRootActorId() : actorId);
  if (!actor) return budgetBlock(store.db, settings);
  const plan = resolveTurnExecutionPlan({ actor, settings, env });
  if (plan.transport === 'http-api') {
    const local = isLoopbackBaseUrl(settings.providerBaseUrl) || turnBillingMode(actor.model ?? '', env) === 'local_free';
    return budgetBlock(store.db, settings, local ? 'local_free' : 'billed');
  }
  return budgetBlock(
    store.db,
    settings,
    turnBillingMode(plan.rawCli ?? plan.modelRaw, resolveCliBillingEnv(env, { cli: plan.rawCli })),
  );
}

export function rejectOverBudget({ ctx, res }: RouteRequest, actorId: string) {
  const settings = ctx.settingsStore?.readAll() ?? Object.fromEntries(ctx.settingsOverlay);
  const reason = actorBudgetBlock(ctx.store, settings, ctx.env ?? process.env, actorId);
  if (reason) sendError(res, 409, 'WORKSPACE_BUDGET_EXCEEDED', reason);
  return Boolean(reason);
}
