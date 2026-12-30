/** Local Gateway panic stop, turn interruption, drain gate, and execution-hold synchronization. */
import { buildLocalGatewayHeaders, isLocalGatewayUrl } from './local-gateway-auth.ts';
import {
  PANIC_GATEWAY_TOTAL_BUDGET_MS,
  computePanicStepTimeoutMs,
  listActiveGatewayActors,
} from './gateway-activity.ts';

export interface LocalGatewayExecutionState {
  readonly paused: boolean | null;
  readonly panicEngaged: boolean | null;
  readonly panicEngagedAt: string | null;
}

export interface LocalGatewayAbortResult {
  readonly status: 'ok' | 'unbound' | 'unreachable' | 'incomplete';
  readonly listError?: string;
  readonly attempted: number;
  readonly aborted: number;
  readonly failed: number;
  readonly cancelledQueued?: number;
  readonly interruptedCoordinatorIds: readonly string[];
  readonly stoppedWorkerIds: readonly string[];
}

export interface GatewayHoldContext {
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => number;
  readonly fetchImpl?: typeof fetch;
  readonly getGatewayUrl: () => string | null;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Aborts active turns and background workers/commands on the bound local loopback Gateway:
 * - Idle actors with queued input and active persistent coordinators (`root` / `project`) receive `POST /api/agents/:id/interrupt`
 *   so their active LLM/CLI turn & tool calls abort without marking the actor permanently `killed`.
 * - Active or waiting workers & background commands (`worker` / `command`) receive
 *   `POST /api/agents/:id/stop` so both active turns and child commands terminate immediately.
 * Always bounded inside `PANIC_RPC_TIMEOUT_MS` and never throws.
 */
export async function abortLocalGatewayActiveTurns(
  ctx: GatewayHoldContext,
  reason: string,
  requestedAt?: number,
  reconcile = false,
  deadlinePerfMs?: number,
): Promise<LocalGatewayAbortResult> {
  const gatewayBase = ctx.getGatewayUrl();
  if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) {
    return {
      status: 'unbound',
      attempted: 0,
      aborted: 0,
      failed: 0,
      interruptedCoordinatorIds: [],
      stoppedWorkerIds: [],
    };
  }
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const { agents, headers: listHeaders, error } = await listActiveGatewayActors(
    gatewayBase,
    ctx.env,
    ctx.fetchImpl,
    computePanicStepTimeoutMs(deadlinePerfMs),
  );
  const targets = Array.from(agents)
    .filter((entry): entry is [string, { busy: boolean; action: 'interrupt' | 'stop' }] => entry[1].action !== null)
    .map(([id, { action }]) => ({ id, action: reconcile ? 'interrupt' : action }));

  if (targets.length === 0) {
    return {
      status: error ? 'unreachable' : 'ok',
      listError: error,
      attempted: 0,
      aborted: 0,
      failed: 0,
      interruptedCoordinatorIds: [],
      stoppedWorkerIds: [],
    };
  }

  const cleanReason = reason.trim() || 'panic_stop';
  const stopController = new AbortController();
  const stopTimer = setTimeout(() => stopController.abort(), computePanicStepTimeoutMs(deadlinePerfMs));
  stopTimer.unref?.();
  const bodyJson = JSON.stringify({ reason: cleanReason, requestedAt });
  const interruptedCoordinatorIds: string[] = [];
  const stoppedWorkerIds: string[] = [];
  let aborted = 0;
  let cancelledQueued = 0;
  let failed = 0;
  try {
    // Use the same session for the entire panic operation, even if the runtime restarts.
    const headers = { ...listHeaders, 'content-type': 'application/json' };
    await Promise.all(
      targets.map(async (target) => {
        try {
          const res = await fetchImpl(
            `${gatewayBase}/api/agents/${encodeURIComponent(target.id)}/${target.action}`,
            {
              method: 'POST',
              headers,
              body: bodyJson,
              redirect: 'manual',
              signal: stopController.signal,
            },
          );
          if (target.action === 'interrupt' && res.ok) {
            const result: unknown = await res.json();
            if (!isObj(result) || result.ok !== true) {
              failed += 1;
              return;
            }
            const data = isObj(result.data) ? result.data : null;
            if (data?.interrupted === false && result.nodeCancelled !== true) {
              if (data.reason !== 'cancelled' || !(Number(data.cancelled) > 0)) {
                failed += 1;
                return;
              }
              cancelledQueued += 1;
            }
            interruptedCoordinatorIds.push(target.id);
          } else if (target.action === 'stop' && (res.ok || res.status === 404)) {
            stoppedWorkerIds.push(target.id);
          } else {
            failed += 1;
            return;
          }
          aborted += 1;
        } catch {
          failed += 1;
        }
      }),
    );
  } finally {
    clearTimeout(stopTimer);
  }

  return {
    status: error ? 'incomplete' : 'ok',
    listError: error,
    attempted: targets.length,
    aborted,
    cancelledQueued,
    failed,
    interruptedCoordinatorIds,
    stoppedWorkerIds,
  };
}

/**
 * Engages the local Gateway execution hold (`desktop.panicEngaged = true`), aborts active
 * turns once, then persists the Kernel drain gate as a local execution hold. The settings
 * latch blocks new local dispatch while the bounded actor abort completes, and the final
 * gate write avoids a duplicate synthetic interrupt for turns already being stopped.
 */
export async function engagePanicAndAbortLocalGateway(
  ctx: GatewayHoldContext,
  reason: string,
  engagedAt: string | null,
  requestedAt?: number,
  reconcile = false,
): Promise<LocalGatewayAbortResult> {
  const gatewayBase = ctx.getGatewayUrl();
  if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) {
    return {
      status: 'unbound',
      attempted: 0,
      aborted: 0,
      failed: 0,
      interruptedCoordinatorIds: [],
      stoppedWorkerIds: [],
    };
  }
  const deadlinePerfMs = performance.now() + PANIC_GATEWAY_TOTAL_BUDGET_MS;
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const gateController = new AbortController();
  const gateTimer = setTimeout(() => gateController.abort(), computePanicStepTimeoutMs(deadlinePerfMs));
  gateTimer.unref?.();
  let headers: Record<string, string>;
  let gateError: string | undefined;
  try {
    headers = await buildLocalGatewayHeaders(ctx.env, gatewayBase, { jsonBody: true });
    const settingsRes = await fetchImpl(`${gatewayBase}/api/settings`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        settings: {
          'desktop.panicEngaged': true,
          'desktop.panicEngagedAt': engagedAt ?? new Date(ctx.now()).toISOString(),
        },
      }),
      redirect: 'manual',
      signal: gateController.signal,
    });
    if (!settingsRes.ok && settingsRes.status !== 404) {
      gateError = `http_${settingsRes.status}`;
    }
  } catch {
    return {
      status: 'unreachable',
      listError: gateController.signal.aborted ? 'timeout' : 'network_error',
      attempted: 0,
      aborted: 0,
      failed: 0,
      interruptedCoordinatorIds: [],
      stoppedWorkerIds: [],
    };
  } finally {
    clearTimeout(gateTimer);
  }

  const abortRes = await abortLocalGatewayActiveTurns(ctx, reason, requestedAt, reconcile, deadlinePerfMs);
  // Abort the actors first so the durable execution gate below does not emit a second
  // synthetic interrupt for the same active turns. The settings latch was written above,
  // so new local turns remain blocked while this bounded transition completes.
  const drainController = new AbortController();
  const drainTimer = setTimeout(() => drainController.abort(), computePanicStepTimeoutMs(deadlinePerfMs));
  drainTimer.unref?.();
  try {
    const drainRes = await fetchImpl(`${gatewayBase}/api/desktop/update-drain`, {
      method: 'PUT',
      headers,
      // Keep this as an execution hold instead of a second panic transition. The durable
      // settings latch above records the panic, while this route blocks new claims without
      // emitting another actor interrupt for the same turn.
      body: JSON.stringify({ draining: true, reason: 'node_paused' }),
      redirect: 'manual',
      signal: drainController.signal,
    });
    if (!drainRes.ok && drainRes.status !== 404 && !gateError) {
      gateError = `http_${drainRes.status}`;
    }
  } catch {
    if (!gateError) {
      gateError = drainController.signal.aborted ? 'timeout' : 'network_error';
    }
  } finally {
    clearTimeout(drainTimer);
  }
  if (gateError && abortRes.status === 'ok') {
    return {
      ...abortRes,
      status: abortRes.attempted > 0 ? 'incomplete' : 'unreachable',
      listError: gateError,
    };
  }
  return abortRes;
}

/**
 * Best-effort read of `desktop.paused` and `desktop.panicEngaged` from the bound local
 * loopback Gateway `/api/settings` so sidecar crash/restart restores the authoritative hold state.
 */
export async function readLocalGatewayExecutionState(
  ctx: GatewayHoldContext,
): Promise<LocalGatewayExecutionState | null> {
  const gatewayBase = ctx.getGatewayUrl();
  if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) return null;
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 500);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${gatewayBase}/api/settings`, {
      method: 'GET',
      headers: await buildLocalGatewayHeaders(ctx.env, gatewayBase),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json().catch(() => null)) as unknown;
    if (!isObj(payload) || payload.ok === false || !isObj(payload.settings)) return null;
    const rawPaused = payload.settings['desktop.paused'];
    const rawPanic = payload.settings['desktop.panicEngaged'];
    const rawPanicAt = payload.settings['desktop.panicEngagedAt'];
    return {
      paused: typeof rawPaused === 'boolean' ? rawPaused : null,
      panicEngaged: typeof rawPanic === 'boolean' ? rawPanic : null,
      panicEngagedAt: typeof rawPanicAt === 'string' && rawPanicAt.trim() ? rawPanicAt : null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** With no change, read the software update gate without touching pause or panic. */
export async function requestLocalGatewayDrain(
  ctx: GatewayHoldContext,
  change?: { draining: boolean; reason: string },
  signal?: AbortSignal,
): Promise<{ draining: boolean; activeTurnCount?: number } | null> {
  const gatewayBase = ctx.getGatewayUrl();
  if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) return null;
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch.bind(globalThis);
  // Leave room for a second cancel attempt inside the shell's 1s drain RPC.
  const cancel = change?.reason === 'update_drain' && !change.draining;
  const timeout = AbortSignal.timeout(cancel ? 350 : 1_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const headers = await buildLocalGatewayHeaders(ctx.env, gatewayBase, { jsonBody: !!change });
    if (requestSignal.aborted || ctx.getGatewayUrl() !== gatewayBase) return null;
    const res = await fetchImpl(`${gatewayBase}/api/desktop/update-drain`, {
      method: change ? 'PUT' : 'GET',
      headers,
      body: change ? JSON.stringify(change) : undefined,
      redirect: 'manual',
      signal: requestSignal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const payload = (await res.json().catch(() => null)) as unknown;
    if (!isObj(payload) || payload.ok !== true || typeof payload.draining !== 'boolean') return null;
    const activeTurnCount =
      typeof payload.activeTurnCount === 'number' && Number.isFinite(payload.activeTurnCount)
        ? Math.max(0, Math.floor(payload.activeTurnCount))
        : undefined;
    return {
      draining: payload.draining,
      ...(activeTurnCount !== undefined ? { activeTurnCount } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Best-effort sync of `desktop.paused` (and optional panic clear/latch) to `/api/settings`
 * followed by live `runner-inline-1` execution pause gate sync on `/api/desktop/update-drain`.
 */
export async function syncExecutionHoldToLocalGateway(
  ctx: GatewayHoldContext,
  opts: {
    paused?: boolean;
    panicEngaged?: boolean;
    panicEngagedAt?: string | null;
    effectiveHoldReason?: 'panic_stop' | 'node_paused';
  },
): Promise<boolean> {
  const gatewayBase = ctx.getGatewayUrl();
  if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) return false;
  const settingsPatch: Record<string, unknown> = {};
  if (opts.paused !== undefined) settingsPatch['desktop.paused'] = opts.paused;
  if (opts.panicEngaged !== undefined) {
    settingsPatch['desktop.panicEngaged'] = opts.panicEngaged;
    settingsPatch['desktop.panicEngagedAt'] = opts.panicEngaged ? (opts.panicEngagedAt ?? null) : null;
  }
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch.bind(globalThis);
  let settingsReachable = true;
  let settingsOk = true;
  if (Object.keys(settingsPatch).length > 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_000);
    timer.unref?.();
    try {
      const res = await fetchImpl(`${gatewayBase}/api/settings`, {
        method: 'PUT',
        headers: await buildLocalGatewayHeaders(ctx.env, gatewayBase, { jsonBody: true }),
        body: JSON.stringify({ settings: settingsPatch }),
        redirect: 'manual',
        signal: controller.signal,
      });
      settingsOk = res.ok;
    } catch {
      settingsReachable = false;
      settingsOk = false;
    } finally {
      clearTimeout(timer);
    }
  }
  if (!settingsReachable) return false;
  await requestLocalGatewayDrain(ctx, {
    draining: opts.effectiveHoldReason !== undefined,
    reason: opts.effectiveHoldReason ?? 'desktop_execution_gate',
  });
  return settingsOk;
}
