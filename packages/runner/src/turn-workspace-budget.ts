import {
  budgetBlock, budgetLimits, workspaceTurnReservationId, type WorkspaceBudgetReserveResult,
} from '../../store/src/index.ts';
import { readRuntimeSettings } from './runtime-settings.ts';
import type { HarnessTurnBaseParams } from './harness-turn-types.ts';

// One estimate per paid turn, independent of per-step actor budget holds.
// The Kernel releases it on terminal settlement of this exact turn lease.
export function turnWorkspaceBudget(
  { actor, client, store, turnId, leaseEpoch, settingsPath, dbPath, env }: HarnessTurnBaseParams,
  billing: 'local_free' | 'subscription_estimated' | 'billed' | undefined,
) {
  const exempt = billing === 'local_free' || billing === 'subscription_estimated';
  const reservationId = workspaceTurnReservationId(actor.id, turnId);
  const settings = () => readRuntimeSettings({ settingsPath, dbPath: dbPath ?? store.dbPath, env });
  // Retries, continuation steps and the local-fs handoff must see other
  // turns' holds and all committed spend, including their own checkpoints.
  const check = () => exempt ? null : budgetBlock(store.db, settings(), billing, Date.now(), reservationId);
  let reserved = false;
  const reserve = async (): Promise<string | null> => {
    if (exempt || reserved) return check();
    const limits = budgetLimits(settings());
    if (!limits.dailyBudgetCents && !limits.monthlyBudgetCents) return null;
    if (leaseEpoch === undefined) throw new Error('Workspace budget requires a turn lease');
    const result = await client.request<WorkspaceBudgetReserveResult>({
      op: 'workspace_budget.reserve', actorId: actor.id, turnId, leaseEpoch, ...limits,
    });
    if (!result.ok) return result.detail.reason;
    reserved = true;
    return null;
  };
  return { check, reserve };
}
