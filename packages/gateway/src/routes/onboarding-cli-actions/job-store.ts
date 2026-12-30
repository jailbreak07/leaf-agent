import type { CanonicalCliCatalogId } from '../../../../node/src/index.ts';
import type { RouteRequest } from '../context.ts';
import {
  MAX_ACTION_INPUT_CHARS,
  MAX_RETAINED_JOBS,
  type CliOnboardingActionJob,
  type CliOnboardingActionKind,
  type CliOnboardingActionRunnerHandle,
  type CliOnboardingActionStatus,
  type SubmitCliOnboardingActionInputResult,
} from './types.ts';

export type InternalJobPhase = 'running' | 'finalizing' | 'settled';
export type TerminalCliOnboardingActionStatus = Exclude<CliOnboardingActionStatus, 'running'>;

export interface InternalJobState {
  job: CliOnboardingActionJob;
  phase: InternalJobPhase;
  terminalStatus: TerminalCliOnboardingActionStatus | null;
  controller: AbortController;
  handle: CliOnboardingActionRunnerHandle | null;
  starting: boolean;
  startCompletePromise: Promise<void> | null;
  acceptsStdinInput: boolean;
  settledFired: boolean;
  onSettled?: () => void | Promise<void>;
  pendingFinalize: Promise<void> | null;
}

export const DEFAULT_JOB_BUCKET = {};
const jobsByContext = new WeakMap<object, Map<string, InternalJobState>>();

export function isPromiseLike<T = unknown>(value: unknown): value is PromiseLike<T> {
  return Boolean(
    value &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof (value as PromiseLike<T>).then === 'function',
  );
}

export function getJobStore(bucket: object): Map<string, InternalJobState> {
  let map = jobsByContext.get(bucket);
  if (!map) {
    map = new Map<string, InternalJobState>();
    jobsByContext.set(bucket, map);
  }
  return map;
}

export function pruneFinishedJobs(store: Map<string, InternalJobState>): void {
  if (store.size <= MAX_RETAINED_JOBS) return;
  const finished = [...store.entries()].filter(([, rec]) => rec.phase === 'settled');
  while (store.size > MAX_RETAINED_JOBS && finished.length > 0) {
    const oldest = finished.shift();
    if (oldest) store.delete(oldest[0]);
  }
}

export function safeInvokeOnSettled(fn: (() => void | Promise<void>) | undefined): Promise<void> | void {
  if (!fn) return;
  try {
    const res = fn();
    if (isPromiseLike<void>(res)) {
      return Promise.resolve(res).catch(() => undefined);
    }
  } catch {
    // ignore cleanup hook failure
  }
}

export function invokeSettledOnce(rec: InternalJobState): Promise<void> | void {
  if (rec.settledFired) return;
  rec.settledFired = true;
  return safeInvokeOnSettled(rec.onSettled);
}

function cancelInternalJobRecord(rec: InternalJobState): void {
  // Single atomic terminal-state guard: once onFinish or a prior cancel
  // has claimed the transition out of 'running', never overwrite the terminal state.
  if (rec.phase !== 'running') return;
  rec.phase = 'finalizing';
  rec.terminalStatus = 'cancelled';
  const doneIso = new Date().toISOString();
  rec.job = {
    ...rec.job,
    status: 'cancelled',
    updatedAt: doneIso,
    finishedAt: doneIso,
    ...(rec.acceptsStdinInput ? { awaitingInput: false } : {}),
    message: '已取消当前操作，可随时重试或复制下方命令在终端执行。',
  };

  rec.controller.abort();

  // If runner() is still starting asynchronously, wait until it yields a handle
  // (or throws), cancel the handle, and wait for its process to exit BEFORE settling.
  if (rec.starting && rec.startCompletePromise) {
    rec.pendingFinalize = rec.startCompletePromise
      .catch(() => undefined)
      .then(async () => {
        const cancelRes = rec.handle?.cancel();
        const waitForExit = rec.handle?.exited ?? (isPromiseLike<void>(cancelRes) ? cancelRes : null);
        if (waitForExit) {
          await Promise.resolve(waitForExit).catch(() => undefined);
        }
        await invokeSettledOnce(rec);
      })
      .finally(() => {
        rec.phase = 'settled';
        rec.pendingFinalize = null;
      });
    return;
  }

  const cancelRes = rec.handle?.cancel();
  const waitForExit = rec.handle?.exited ?? (isPromiseLike<void>(cancelRes) ? cancelRes : null);
  if (waitForExit) {
    // Wait until the login subprocess actually exits before releasing onSettled.
    rec.pendingFinalize = Promise.resolve(waitForExit)
      .catch(() => undefined)
      .then(() => invokeSettledOnce(rec))
      .finally(() => {
        rec.phase = 'settled';
        rec.pendingFinalize = null;
      });
    return;
  }

  // Synchronous stub handle (no child-exit promise): settle immediately once.
  const settledRes = invokeSettledOnce(rec);
  if (settledRes) {
    rec.pendingFinalize = settledRes.finally(() => {
      rec.phase = 'settled';
      rec.pendingFinalize = null;
    });
  } else {
    rec.phase = 'settled';
  }
}

export function clearCliOnboardingActionsForTests(bucket: object = DEFAULT_JOB_BUCKET): void {
  const map = jobsByContext.get(bucket);
  if (!map) return;
  for (const rec of map.values()) {
    if (rec.phase === 'running') {
      cancelInternalJobRecord(rec);
    }
  }
  map.clear();
}

export function findActiveCliOnboardingActionJob(
  ctx: RouteRequest['ctx'],
  key: {
    readonly cliId: CanonicalCliCatalogId;
    readonly action: CliOnboardingActionKind;
    readonly nodeId?: string;
    readonly slotId?: string;
  },
): CliOnboardingActionJob | null {
  const store = getJobStore(ctx.store ?? DEFAULT_JOB_BUCKET);
  for (const rec of store.values()) {
    if (
      rec.job.cliId === key.cliId &&
      rec.job.action === key.action &&
      rec.job.nodeId === key.nodeId &&
      rec.job.slotId === key.slotId &&
      rec.phase === 'running' &&
      rec.job.status === 'running'
    ) {
      return rec.job;
    }
  }
  return null;
}

export async function getCliOnboardingActionJobAsync(
  ctx: RouteRequest['ctx'],
  jobId: string,
): Promise<CliOnboardingActionJob | null> {
  const store = getJobStore(ctx.store ?? DEFAULT_JOB_BUCKET);
  const rec = store.get(jobId);
  if (!rec) return null;
  if (rec.pendingFinalize) {
    await rec.pendingFinalize;
  }
  return rec.job;
}

export function submitCliOnboardingActionInput(
  ctx: RouteRequest['ctx'],
  jobId: string,
  rawInput: string,
): SubmitCliOnboardingActionInputResult {
  const store = getJobStore(ctx.store ?? DEFAULT_JOB_BUCKET);
  const rec = store.get(jobId);
  if (!rec) {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: `Unknown CLI onboarding action job: ${jobId}` };
  }
  if (rec.phase !== 'running' || rec.job.status !== 'running') {
    return {
      ok: false,
      status: 409,
      code: 'JOB_NOT_RUNNING',
      error: `CLI onboarding action job "${jobId}" is no longer running (status: ${rec.terminalStatus ?? rec.job.status})`,
    };
  }
  if (!rec.acceptsStdinInput || typeof rec.handle?.submitInput !== 'function') {
    return {
      ok: false,
      status: 400,
      code: 'INPUT_UNSUPPORTED',
      error: `CLI onboarding action job "${jobId}" does not accept interactive input`,
    };
  }
  const cleaned = rawInput.trim();
  if (!cleaned || cleaned.length > MAX_ACTION_INPUT_CHARS || /[\r\n\0]/.test(cleaned)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_INPUT',
      error: 'Authorization code or callback URL must be a single non-empty line (<= 4096 chars)',
    };
  }
  const accepted = rec.handle.submitInput(cleaned);
  if (!accepted) {
    return {
      ok: false,
      status: 409,
      code: 'INPUT_NOT_ACCEPTED',
      error: 'Interactive login process is no longer accepting stdin input',
    };
  }
  rec.job = {
    ...rec.job,
    updatedAt: new Date().toISOString(),
    awaitingInput: false,
    message: '已提交授权码，正在等待 CLI 完成登录验证…',
  };
  return { ok: true, job: rec.job };
}

export async function cancelCliOnboardingActionJobAsync(
  ctx: RouteRequest['ctx'],
  jobId: string,
): Promise<CliOnboardingActionJob | null> {
  const store = getJobStore(ctx.store ?? DEFAULT_JOB_BUCKET);
  const rec = store.get(jobId);
  if (!rec) return null;
  cancelInternalJobRecord(rec);
  if (rec.pendingFinalize) {
    await rec.pendingFinalize;
  }
  return rec.job;
}
