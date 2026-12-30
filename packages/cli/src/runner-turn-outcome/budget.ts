import { readRuntimeSettings, type ActorRecord, type ReadOnlyLocalStore } from '../../../runner/src/index.ts';
import { budgetDay, workspaceBudgetBlockDetail } from '../../../store/src/index.ts';
import { isRootActorIdentity, PERMANENT_FAILURE_BACKOFF_MS, quarantineActor } from '../runner-daemon-helpers.ts';
import { WORKSPACE_BUDGET_FALLBACK_BACKOFF_MS, type TurnSettlement } from './state.ts';

const ISSUE_ID_RE = /^I\d+$/i;

function formatBeijingTimestamp(ms: number): string {
  const bj = new Date(ms + 8 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `北京时间 ${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
}

function resolveBudgetBlockedIssueId(actorId: string, store?: ReadOnlyLocalStore | null): string | null {
  try {
    const actorRow = store?.actors?.get?.(actorId);
    const direct = typeof actorRow?.issueId === 'string' ? actorRow.issueId.trim() : '';
    if (direct && ISSUE_ID_RE.test(direct)) return direct.toUpperCase();
    const pending = store?.inbox?.peek?.(actorId, 8) ?? [];
    for (const item of pending) {
      const ref = typeof item.refId === 'string' ? item.refId.trim() : '';
      if (ref && ISSUE_ID_RE.test(ref)) return ref.toUpperCase();
    }
  } catch { /* ignore read-only store lookup errors */ }
  return null;
}

export async function settleWorkspaceBudgetBlock({
  opts, actorFastFailoverHops, actorBudgetBlocked, emitTurnEvent,
}: TurnSettlement): Promise<void> {
  const { summary, actorId, actorName, actorKind, client, store, settingsPath, dbPath, env } = opts;
  const { actorCooldownUntil, actorErrorStatusVisible } = opts.state;
  const now = opts.now ?? Date.now();
  const db = (store as { db?: Parameters<typeof workspaceBudgetBlockDetail>[0] } | null | undefined)?.db;
  const settings = db
    ? readRuntimeSettings({
        settingsPath,
        dbPath: dbPath ?? (store as { dbPath?: string }).dbPath,
        env: env ?? process.env,
      })
    : {};
  const detail = db ? workspaceBudgetBlockDetail(db, settings, undefined, now) : null;
  const reason =
    detail?.reason ??
    summary.reason?.trim() ??
    '工作区已达到 API 预算上限，请在设置「额度与花费」提高或清除上限，或等待预算重置后重试。';
  const period: 'daily' | 'monthly' = detail?.period ?? (reason.includes('每月') ? 'monthly' : 'daily');
  const resetAt = detail?.resetAt ?? null;
  const limitsKey = detail
    ? `${detail.dailyBudgetCents ?? 'none'}:${detail.monthlyBudgetCents ?? 'none'}`
    : 'unknown';
  const cooldownUntil = resetAt !== null && resetAt > now ? resetAt : now + WORKSPACE_BUDGET_FALLBACK_BACKOFF_MS;
  const backoffMs = Math.max(0, cooldownUntil - now);
  actorFastFailoverHops.delete(actorId);
  actorCooldownUntil.set(actorId, cooldownUntil);

  const prevEntry = actorBudgetBlocked.get(actorId);
  const issueId = resolveBudgetBlockedIssueId(actorId, store);
  const statusLine = `[budget_exceeded] ${reason}`.slice(0, 200);
  let currentStatusLine: string | null | undefined;
  try {
    currentStatusLine = store?.actors?.get?.(actorId)?.statusLine;
  } catch { /* ignore */ }
  if (currentStatusLine !== statusLine) {
    await client
      .request({
        op: 'actor.patch',
        actorId,
        patch: { statusLine },
      })
      .catch(() => {});
  }
  actorErrorStatusVisible.add(actorId);

  const alreadyNotifiedSameWindow =
    Boolean(prevEntry?.notified) &&
    prevEntry?.period === period &&
    prevEntry?.resetAt === resetAt;
  if (!alreadyNotifiedSameWindow) {
    const isRootActor = isRootActorIdentity(actorId, actorKind, store);
    const actorLabel = actorName && actorName !== actorId ? `${actorName} (${actorId})` : actorId;
    const issueSuffix = issueId ? `（工单 ${issueId}）` : '';
    const resetHint = resetAt !== null ? `（预计 ${formatBeijingTimestamp(resetAt)}）` : '';
    const text = isRootActor
      ? `【工作区预算已达上限，任务已暂停等待】${reason}\n调整预算上限或等待新周期重置${resetHint}后，任务将自动恢复继续执行。`
      : `【任务因工作区预算上限已暂停等待】${actorLabel}${issueSuffix} 已暂停执行：${reason}\n调整预算上限或等待新周期重置${resetHint}后，任务将自动恢复继续执行。`;
    const windowKey = resetAt !== null ? `${period}:${resetAt}` : `${period}:${budgetDay(now)}`;
    await client
      .request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'system',
          kind: 'alert',
          readUrgency: 'now',
          ...(issueId ? { refId: issueId } : {}),
          dedupKey: `workspace_budget_blocked:${actorId}:${windowKey}`,
          payload: {
            event: 'runner.workspace_budget_blocked',
            priority: 'high',
            severity: 'warning',
            text,
            actorId,
            actorKind: actorKind ?? (isRootActor ? 'root' : 'worker'),
            ...(issueId ? { issueId } : {}),
            reason,
            period,
            ...(resetAt !== null ? { resetAt } : {}),
          },
        },
      })
      .catch(() => {});
  }

  actorBudgetBlocked.set(actorId, {
    reason,
    blockedAt: prevEntry?.blockedAt ?? now,
    period,
    resetAt,
    limitsKey,
    notified: true,
    issueId,
  });
  emitTurnEvent(
    {
      status: 'blocked',
      reason,
      backoffMs,
      ...(resetAt !== null ? { resetAt } : {}),
    },
    now,
  );
}

export async function settleActorBudgetBlock({
  opts, actorFastFailoverHops, actorBudgetBlocked, emitTurnEvent,
}: TurnSettlement): Promise<void> {
  const { actorId, actorName, actorKind, parentId, client, store, provider } = opts;
  const { actorCooldownUntil, actorFailures, actorErrorStatusVisible } = opts.state;
  const now = opts.now ?? Date.now();
  actorFastFailoverHops.delete(actorId);
  actorFailures.delete(actorId);
  actorBudgetBlocked.delete(actorId);
  actorCooldownUntil.set(actorId, now + PERMANENT_FAILURE_BACKOFF_MS);

  let actorRow: ActorRecord | null | undefined;
  try {
    actorRow = store?.actors?.get?.(actorId);
  } catch {
    actorRow = undefined;
  }
  const wasAlreadyHeld = actorRow?.status === 'held';
  const budgetCents =
    typeof actorRow?.budgetCents === 'number' && Number.isFinite(actorRow.budgetCents) && actorRow.budgetCents >= 0
      ? actorRow.budgetCents
      : null;
  const spentCents =
    typeof actorRow?.spentCents === 'number' && Number.isFinite(actorRow.spentCents) && actorRow.spentCents >= 0
      ? actorRow.spentCents
      : null;
  const budgetDetail =
    budgetCents !== null && spentCents !== null
      ? ` ($${(spentCents / 100).toFixed(2)} / $${(budgetCents / 100).toFixed(2)})`
      : budgetCents !== null
        ? ` (limit $${(budgetCents / 100).toFixed(2)})`
        : '';
  const holdReason = 'budget_exceeded';

  await quarantineActor(client, {
    actorId,
    reason: holdReason,
    fatal: true,
    countTowardsGlobalCb: false,
    ...(provider ? { provider } : {}),
  });

  const statusLine = `[budget_exceeded] Actor budget exceeded${budgetDetail}; increase budget and resume`.slice(0, 200);
  if (actorRow?.statusLine !== statusLine) {
    await client
      .request({
        op: 'actor.patch',
        actorId,
        patch: { statusLine },
      })
      .catch(() => {});
  }
  actorErrorStatusVisible.add(actorId);

  const isRootActor = isRootActorIdentity(actorId, actorKind, store);
  const resolvedParentId = parentId?.trim() || actorRow?.parentId?.trim() || '';
  let alertTarget = 'user';
  if (!isRootActor && resolvedParentId && resolvedParentId !== actorId) {
    alertTarget = resolvedParentId;
  } else if (!isRootActor) {
    try {
      const root = store.db.prepare(`
        SELECT id FROM actors WHERE kind = 'root' AND id <> ?
          AND status NOT IN ('exited', 'killed', 'closed')
        ORDER BY updated_at DESC LIMIT 1
      `).get(actorId);
      if (typeof root?.id === 'string') alertTarget = root.id;
    } catch {
      // Keep the owner fallback if the read-only store is unavailable.
    }
  }

  if (alertTarget && alertTarget !== actorId && !wasAlreadyHeld) {
    const actorLabel = actorName && actorName !== actorId ? `${actorName} (${actorId})` : actorId;
    const issueId = resolveBudgetBlockedIssueId(actorId, store);
    const isUserTarget = alertTarget === 'user';
    const budgetCapKey = budgetCents !== null ? String(budgetCents) : 'unknown';
    const issueSuffix = issueId ? `（工单 ${issueId}）` : '';
    const budgetSuffixZh =
      budgetCents !== null && spentCents !== null
        ? `（已花费 $${(spentCents / 100).toFixed(2)} / 预算上限 $${(budgetCents / 100).toFixed(2)}）`
        : budgetCents !== null
          ? `（预算上限 $${(budgetCents / 100).toFixed(2)}）`
          : '';
    const alertText = isUserTarget
      ? `【花费已达预算上限，任务已暂停】当前任务${issueSuffix}已触达你在「设置 → 额度与花费」中设定的花费上限${budgetSuffixZh}，系统已暂停后续执行。如需继续，可在「设置 → 额度与花费」调高上限，或直接发消息告诉我。`
      : `Actor ${actorLabel}${issueId ? ` (issue ${issueId})` : ''} held (${holdReason}): actor budget cap reached${budgetDetail}. Increase budget and resume this actor to continue.`;
    await client
      .request({
        op: 'inbox.post',
        message: {
          targetActorId: alertTarget,
          senderId: isUserTarget ? 'system' : actorId,
          kind: 'alert',
          readUrgency: 'now',
          ...(issueId ? { refId: issueId } : {}),
          dedupKey: `runner_budget_hold:${actorId}:${budgetCapKey}`,
          payload: {
            event: 'runner.actor.budget_held',
            priority: 'high',
            severity: 'warning',
            text: alertText,
            actorId,
            actorKind: actorKind ?? (isRootActor ? 'root' : 'worker'),
            ...(issueId ? { issueId } : {}),
            tag: 'budget_exceeded',
            holdReason,
            held: true,
            reason: holdReason,
            ...(budgetCents !== null ? { budgetCents } : {}),
            ...(spentCents !== null ? { spentCents } : {}),
          },
        },
      })
      .catch(() => {});
  }

  emitTurnEvent(
    {
      status: 'held',
      reason: holdReason,
      holdReason,
      backoffMs: 0,
      circuitBroken: true,
    },
    now,
  );
}
