import fs from 'node:fs';
import { KernelClient } from '../../../kernel/src/client.ts';
import {
  isWindowsNamedPipe,
  normalizeGatewayConnectUrl,
  parseLocalRuntimeRunnersState,
  type LocalRuntimeRunnersState,
} from '../../../platform/src/index.ts';

export const DEFAULT_PROBE_TIMEOUT_MS = 2_500;
const PROBE_TIMEOUT_RETRY_DELAY_MS = 150;

function isTimeoutLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; cause?: unknown };
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  if (e.code === 'ABORT_ERR' || e.code === 'ETIMEDOUT') return true;
  if (e.cause && e.cause !== err) return isTimeoutLikeError(e.cause);
  return false;
}

async function probeKernelSocketOnce(
  socketPath: string,
  timeoutMs: number,
  opts?: { authToken?: string | null; env?: NodeJS.ProcessEnv },
): Promise<'ok' | 'timeout' | 'failed'> {
  if (!isWindowsNamedPipe(socketPath) && !fs.existsSync(socketPath)) {
    return 'failed';
  }
  const client = new KernelClient(socketPath, opts);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const outcome = await Promise.race<'ok' | 'timeout' | 'failed'>([
      (async (): Promise<'ok' | 'failed'> => {
        await client.connect();
        try {
          const pong = (await client.request({ op: 'ping' } as never)) as { ts?: unknown };
          return typeof pong?.ts === 'number' ? 'ok' : 'failed';
        } catch (err) {
          // An authenticated kernel socket rejects unauthenticated ping with UNAUTHORIZED;
          // receiving a protocol-level kernel rejection still proves the kernel is alive.
          const e = err as { code?: unknown; kernelRejected?: unknown } | null;
          if (e?.code === 'UNAUTHORIZED' && e?.kernelRejected === true) {
            return 'ok';
          }
          return 'failed';
        }
      })(),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), Math.max(100, timeoutMs));
        timer.unref?.();
      }),
    ]);
    return outcome;
  } catch {
    return 'failed';
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

export async function probeKernelSocket(
  socketPath: string,
  timeoutMs: number,
  opts?: {
    authToken?: string | null;
    env?: NodeJS.ProcessEnv;
    retryOnTimeout?: boolean;
    retryDelayMs?: number;
  },
): Promise<boolean> {
  const first = await probeKernelSocketOnce(socketPath, timeoutMs, opts);
  if (first === 'ok') return true;
  if (first === 'timeout' && opts?.retryOnTimeout) {
    const delayMs = Math.max(0, opts.retryDelayMs ?? PROBE_TIMEOUT_RETRY_DELAY_MS);
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return (await probeKernelSocketOnce(socketPath, timeoutMs, opts)) === 'ok';
  }
  return false;
}

export function resolveHealthzProbeUrl(gatewayUrl: string): string {
  return `${normalizeGatewayConnectUrl(gatewayUrl.trim()).replace(/\/+$/, '')}/healthz`;
}

export interface GatewayHealthzProbeDetails {
  readonly ok: boolean;
  readonly status?: string;
  readonly degraded?: boolean;
  readonly runners?: LocalRuntimeRunnersState;
}

async function probeGatewayHealthzDetailsOnce(
  gatewayUrl: string,
  timeoutMs: number,
): Promise<{ details: GatewayHealthzProbeDetails; timedOut: boolean }> {
  try {
    const healthUrl = resolveHealthzProbeUrl(gatewayUrl);
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(Math.max(150, timeoutMs)) });
    if (!res.ok) return { details: { ok: false }, timedOut: false };
    const body = (await res.json()) as {
      ok?: unknown;
      status?: unknown;
      degraded?: unknown;
      runners?: unknown;
    };
    const ok = body.ok === true;
    const status = typeof body.status === 'string' && body.status.trim() ? body.status.trim() : undefined;
    const runners = parseLocalRuntimeRunnersState(body.runners);
    const degraded =
      body.degraded === true ||
      (status !== undefined && status.toLowerCase() !== 'ok') ||
      Boolean(runners?.degraded);
    return {
      details: {
        ok,
        ...(status !== undefined ? { status } : {}),
        ...(degraded ? { degraded: true } : {}),
        ...(runners ? { runners } : {}),
      },
      timedOut: false,
    };
  } catch (err) {
    return { details: { ok: false }, timedOut: isTimeoutLikeError(err) };
  }
}

export async function probeGatewayHealthzDetails(
  gatewayUrl: string,
  timeoutMs: number,
  opts?: { retryOnTimeout?: boolean; retryDelayMs?: number },
): Promise<GatewayHealthzProbeDetails> {
  const first = await probeGatewayHealthzDetailsOnce(gatewayUrl, timeoutMs);
  if (first.details.ok || !first.timedOut || !opts?.retryOnTimeout) {
    return first.details;
  }
  const delayMs = Math.max(0, opts.retryDelayMs ?? PROBE_TIMEOUT_RETRY_DELAY_MS);
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  return (await probeGatewayHealthzDetailsOnce(gatewayUrl, timeoutMs)).details;
}

export async function probeGatewayHealthz(gatewayUrl: string, timeoutMs: number): Promise<boolean> {
  return (await probeGatewayHealthzDetails(gatewayUrl, timeoutMs)).ok;
}
