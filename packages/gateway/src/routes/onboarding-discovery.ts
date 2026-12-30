import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import {
  DISCOVERY_WINDOW_MS,
  hasActiveDiscoveryWorkInDb,
  hasDiscoveryReplyInDb,
  queryLatestDiscoveryInput,
  type DiscoveryInputRow,
} from '../../../store/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import { admitAuth, readJsonBody, type RouteRequest } from './context.ts';
import { discoveryCliSummary } from './onboarding-cli-models.ts';
import { availableDiscoverySources, snapshot, type DiscoverySource } from './discovery-snapshot.ts';
import { invalidateSyncReadDomains } from './sync-and-sse.ts';
import { rejectOverBudget } from './workspace-budget.ts';
import { isManagedRuntimeMode } from '../managed-runtime.ts';

type Run = { id: string; started: number; empty: boolean; gaps?: string[]; seq?: number };
// Only accept server-issued paths. POST checks the selected roots again, without
// re-enumerating the home directory or probing unrelated sources a second time.
type Approval = { targetActorId: string; workspace: string; receiver: unknown; model: unknown; sources: DiscoverySource[] };
type ActiveRun = {
  run: Run;
  approval: Approval;
  timer?: ReturnType<typeof setTimeout>;
  reported?: boolean;
  reporting?: boolean;
};

export const DISCOVERY_FALLBACK_INITIAL_MS = 42_000;
export const DISCOVERY_FALLBACK_RECHECK_MS = 15_000;
export const DISCOVERY_FALLBACK_MAX_MS = 240_000;

const plans = new WeakMap<object, Approval>();
const runs = new WeakMap<object, ActiveRun>();

function clearRunTimer(entry?: ActiveRun) {
  if (!entry?.timer) return;
  clearTimeout(entry.timer);
  entry.timer = undefined;
}

function latestDiscoveryInput(ctx: RouteRequest['ctx'], run: Run, target: string): DiscoveryInputRow | undefined {
  if (!run.seq) return undefined;
  return queryLatestDiscoveryInput(ctx.store.db, run.seq, target, run.id);
}

function inputState(ctx: RouteRequest['ctx'], run: Run, target: string) {
  const row = latestDiscoveryInput(ctx, run, target);
  if (!row || row.drained_at !== null) return;
  const running = row.status === 'running' && row.attempt_status === 'running';
  return { running, pending: row.status === null || running };
}

function hasDiscoveryReply(
  ctx: RouteRequest['ctx'],
  run: Run,
  target: string,
  row: DiscoveryInputRow,
): boolean {
  if (!run.seq) return false;
  // An unclaimed, undrained request has not been consumed by root yet, so any
  // concurrent message to user belongs to an earlier unrelated turn.
  if (row.turn_id === null && row.drained_at === null) return false;
  return hasDiscoveryReplyInDb(ctx.store.db, run.seq, target, row);
}

function isDiscoveryWorkActive(
  ctx: RouteRequest['ctx'],
  target: string,
  row: DiscoveryInputRow,
): boolean {
  if (row.drained_at === null && row.status === 'running' && row.attempt_status === 'running') {
    return true;
  }
  return hasActiveDiscoveryWorkInDb(ctx.store.db, target, RELEASE_CANARY_ACTOR_ID);
}

export async function discovery(
  r: RouteRequest,
  status: () => Record<string, unknown> | Promise<Record<string, unknown>>,
  home: string,
) {
  const { ctx, req, res, method } = r;
  if (!admitAuth(ctx, req, res, 'owner')) return true;
  if (isManagedRuntimeMode(ctx.env ?? process.env)) {
    const msg = '托管在线工作台不支持扫描服务端本机项目目录';
    sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
    return true;
  }
  if (!['GET', 'POST'].includes(method)) {
    sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Unsupported method');
    return true;
  }
  const body = method === 'GET' ? {} : await readJsonBody(req, 65536);
  const targetActorId = ctx.store.getRootActorId();
  const s = await status();
  const receiver = s.rootRuntime === 'api' ? s.providerBaseUrl || s.providerKind : s.rootRuntime;
  if (!s.onboardingCompleted || !receiver) {
    sendError(res, 409, 'CONFLICT', '请先确认模型和接收服务');
    return true;
  }
  const workspace = String(s.workspaceDir ?? '');
  const model = s.defaultModel || s.rootRuntime;
  if (method === 'GET') {
    const sources = await availableDiscoverySources(home, workspace);
    plans.set(ctx.store, { targetActorId, workspace, receiver, model, sources });
    sendJson(res, 200, { receiver, model, sources });
    return true;
  }
  const issued = plans.get(ctx.store);
  const ids = body.selected;
  const selected = issued?.sources.filter(source => Array.isArray(ids) && ids.includes(source.id)) ?? [];
  if (!issued || workspace !== issued.workspace || targetActorId !== issued.targetActorId ||
      receiver !== issued.receiver || model !== issued.model || !Array.isArray(ids) || selected.length !== ids.length ||
      !isDeepStrictEqual(body.plan, { receiver, model, sources: issued.sources })) {
    sendError(res, 400, 'BAD_REQUEST', '请重新核对模型与范围');
    return true;
  }
  if (!selected.length) {
    sendJson(res, 200, { empty: true });
    return true;
  }
  const approval = { ...issued, sources: selected };
  const current = runs.get(ctx.store);
  if (current && !current.run.seq) {
    sendError(res, 409, 'CONFLICT', '本轮正在启动');
    return true;
  }
  const priorInput = current
    ? inputState(ctx, current.run, current.approval.targetActorId) : undefined;
  if (current && priorInput?.pending && Date.now() < current.run.started + DISCOVERY_WINDOW_MS &&
      isDeepStrictEqual(current.approval, approval)) {
    sendJson(res, 200, current.run);
    return true;
  }
  if (rejectOverBudget(r, targetActorId)) return true;
  const stillApproved = async () => {
    const latest = await status();
    return Boolean(latest.onboardingCompleted) && ctx.store.getRootActorId() === targetActorId &&
      ['defaultModel', 'rootRuntime', 'providerBaseUrl', 'providerKind', 'workspaceDir'].every(k => latest[k] === s[k]);
  };
  const run: Run = { id: randomUUID(), started: Date.now(), empty: false };
  const entry: ActiveRun = { run, approval };
  clearRunTimer(current);
  runs.set(ctx.store, entry);
  try {
    // Two queued discoveries in the same turn would invalidate each other's
    // approved roots. Withdraw just the superseded, unclaimed input.
    if (current && priorInput && !priorInput.running) {
      await ctx.bridge.drainInbox([current.run.seq!], current.approval.targetActorId);
    }
    const signal = AbortSignal.timeout(15000);
    const { results, takeover } = await snapshot(home, selected, run.started, signal, ctx.env);
    if (signal.aborted || req.destroyed && !req.complete) throw Error();
    if (!(await stillApproved())) {
      clearRunTimer(entry);
      runs.delete(ctx.store);
      sendError(res, 400, 'BAD_REQUEST', '请重新核对模型与范围');
      return true;
    }
    run.gaps = [...results.flatMap(x => x.gaps), ...takeover.meta.warnings];
    run.empty = !takeover.projects.length && !takeover.unassignedMessages.length;
    if (run.empty) {
      clearRunTimer(entry);
      runs.delete(ctx.store);
      sendJson(res, 200, run);
      return true;
    }
    const ack = await ctx.bridge.postInbox({
      targetActorId, senderId: 'user', kind: 'user_message', readUrgency: 'now', clientMutationId: run.id,
      payload: {
        text: '帮我盘点近期在做的工作，列出值得接着推进的事，等我选。',
        discovery: {
          id: run.id, started: run.started, results, takeover,
          tools: discoveryCliSummary(ctx, workspace),
        },
      },
    });
    run.seq = ack.inboxSeq;
    const scheduleFallback = (delayMs: number) => {
      clearRunTimer(entry);
      entry.timer = setTimeout(() => { void report().catch(() => undefined); }, Math.max(0, delayMs));
      entry.timer.unref?.();
    };
    // Never infer progress from elapsed time. Report only the completed local
    // snapshot, defer & recheck while root or a direct worker is still active
    // (capped at DISCOVERY_FALLBACK_MAX_MS so a hung turn cannot stay silent
    // forever), and suppress the reminder once an actual reply or alert lands.
    const report = async () => {
      clearRunTimer(entry);
      if (entry.reported || entry.reporting || runs.get(ctx.store)?.run !== run) return;
      const now = Date.now();
      if (now >= run.started + DISCOVERY_WINDOW_MS || !(await stillApproved())) return;
      const row = latestDiscoveryInput(ctx, run, targetActorId);
      if (!row) return;
      if (row.drained_at !== null && (
        row.status === null ||
        row.status === 'interrupted' ||
        row.attempt_status === 'interrupted'
      )) return;
      if (hasDiscoveryReply(ctx, run, targetActorId, row)) return;
      const maxDeadline = run.started + DISCOVERY_FALLBACK_MAX_MS;
      if (isDiscoveryWorkActive(ctx, targetActorId, row)) {
        const remainingMs = maxDeadline - now;
        if (remainingMs > 0) {
          scheduleFallback(Math.min(DISCOVERY_FALLBACK_RECHECK_MS, remainingMs));
          return;
        }
      }
      entry.reporting = true;
      try {
        const checked = results.filter(x => x.status === 'checked').map(x => x.label);
        const text = (checked.length ? '已检查 ' + checked.join('、') + '。' : '部分目录未能完整检查。') + '暂未收到主助手的分析结果。';
        await ctx.bridge.postInbox({
          targetActorId: 'user', senderId: 'system', kind: 'message', readUrgency: 'soon',
          clientMutationId: 'progress-' + run.id, payload: { text },
        });
        entry.reported = true;
        invalidateSyncReadDomains(ctx.store);
      } finally {
        entry.reporting = false;
      }
    };
    scheduleFallback(run.started + DISCOVERY_FALLBACK_INITIAL_MS - Date.now());
    invalidateSyncReadDomains(ctx.store);
    sendJson(res, 200, run);
  } catch {
    clearRunTimer(entry);
    runs.delete(ctx.store);
    sendError(res, 503, 'DISCOVERY_FAILED', '未能确认启动，请检查主对话后重试');
  }
  return true;
}
