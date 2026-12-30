import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_LOCAL_GATEWAY_URL,
  redactSecrets,
  resolveDiagGatewayUrl,
  roundDurationMs,
  type ExecdDiagnosticsSnapshot,
  type GatewayDiagnosticsSnapshot,
  type GatewayHealthzState,
  type SystemdDriftReport,
} from '../../../../../platform/src/index.ts';
import { errorMessage } from '../../../cli-output.ts';
import type { CtxEnv } from '../../env.ts';
import { KernelClient } from '../../kernel-client.ts';

export { DEFAULT_LOCAL_GATEWAY_URL };

export function resolveDiagDataDir(ctxEnv: CtxEnv): string | undefined {
  const env = ctxEnv.rawEnv;
  if (env.LEAF_DATA_DIR?.trim()) return path.resolve(ctxEnv.cwd, env.LEAF_DATA_DIR.trim());
  if (env.LEAF_STATE_DB?.trim()) return path.dirname(path.resolve(ctxEnv.cwd, env.LEAF_STATE_DB.trim()));
  if (ctxEnv.hasCtxProxy) return undefined;
  return ctxEnv.dataDir ?? (ctxEnv.stateDbPath ? path.dirname(ctxEnv.stateDbPath) : undefined);
}

export function resolveGatewayUrl(
  parsedGateway: string | undefined,
  env: NodeJS.ProcessEnv,
  opts: { dataDir?: string | null } = {},
): string {
  return resolveDiagGatewayUrl({
    explicitGatewayUrl: parsedGateway,
    env,
    dataDir: opts.dataDir,
    defaultUrl: DEFAULT_LOCAL_GATEWAY_URL,
  });
}

export type DiagGatewaySnapshot = {
  available: boolean;
  ok?: boolean;
  degraded?: boolean;
  healthState?: GatewayHealthzState;
  url: string;
  status?: number;
  latencyMs: number;
  data?: GatewayDiagnosticsSnapshot;
  fallback?: 'healthz';
  health?: Record<string, unknown>;
  diagnosticsAuthRequired?: boolean;
  diagnosticsStatus?: number;
  error?: string;
};

const MAX_HEALTHZ_RESPONSE_BYTES = 256 * 1024;

async function readBoundedHealthzJson(res: Response, maxBytes: number): Promise<unknown> {
  const cl = Number(res.headers.get('content-length'));
  if (res.headers.get('content-length') !== null && Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error('healthz_response_too_large');
  }
  if (!res.body) return JSON.parse(await res.text());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('healthz_response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks, totalBytes).toString('utf8').trim();
  return text ? JSON.parse(text) : undefined;
}

function extractSafeHealthzFields(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof obj.ok === 'boolean') safe.ok = obj.ok;
  if (typeof obj.status === 'string') {
    const cleaned = obj.status.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64);
    if (cleaned) safe.status = cleaned;
  }
  if (typeof obj.pid === 'number' && Number.isFinite(obj.pid)) safe.pid = obj.pid;
  if (typeof obj.uptimeMs === 'number' && Number.isFinite(obj.uptimeMs)) safe.uptimeMs = obj.uptimeMs;
  if (typeof obj.uptimeSec === 'number' && Number.isFinite(obj.uptimeSec)) safe.uptimeSec = obj.uptimeSec;
  if (typeof obj.build === 'string') {
    const cleaned = obj.build.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 64);
    if (cleaned) safe.build = cleaned;
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

export async function probeGatewayHealthzFallback(
  baseUrl: string,
  prior: DiagGatewaySnapshot,
  timeoutMs: number,
): Promise<DiagGatewaySnapshot> {
  const healthUrl = `${baseUrl.replace(/\/+$/, '')}/healthz`;
  const priorStatus = prior.status ?? 401;
  const t0 = performance.now();
  try {
    const healthRes = await fetch(healthUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = roundDurationMs(performance.now() - t0);
    if (healthRes.ok) {
      let health: Record<string, unknown> | undefined;
      try {
        const raw = await readBoundedHealthzJson(healthRes, MAX_HEALTHZ_RESPONSE_BYTES);
        health = extractSafeHealthzFields(raw);
      } catch (bodyErr) {
        if (bodyErr instanceof Error && bodyErr.message === 'healthz_response_too_large') {
          return {
            ...prior,
            available: false,
            error: `HTTP ${priorStatus} (healthz fallback failed: response_too_large)`,
          };
        }
      }
      return {
        available: true,
        url: healthUrl,
        status: healthRes.status,
        latencyMs,
        fallback: 'healthz',
        diagnosticsAuthRequired: true,
        diagnosticsStatus: priorStatus,
        ...(health ? { health } : {}),
      };
    }
    await healthRes.body?.cancel().catch(() => {});
    return {
      ...prior,
      available: false,
      error: `HTTP ${priorStatus} (healthz fallback: HTTP ${healthRes.status})`,
    };
  } catch (err) {
    return {
      ...prior,
      available: false,
      error: redactSecrets(
        `HTTP ${priorStatus} (healthz fallback failed: ${errorMessage(err)})`,
      ),
    };
  }
}

export interface KernelSystemDiagnosticsResponse {
  gateway?: DiagGatewaySnapshot & { skipped?: boolean };
  execd?: ExecdDiagnosticsSnapshot & { skipped?: boolean };
  selfAudit?: Record<string, unknown>;
  systemdDrift?: SystemdDriftReport;
}

export async function querySystemDiagnosticsViaKernel(
  socketPath: string,
  actorId: string,
  gatewayUrl: string | undefined,
  timeoutMs: number,
  opts: { probeGateway?: boolean; probeExecd?: boolean; probeSystemd?: boolean; refresh?: boolean; authToken?: string | null } = {},
): Promise<KernelSystemDiagnosticsResponse | null> {
  const client = new KernelClient(socketPath, { authToken: opts.authToken ?? null });
  let timer: NodeJS.Timeout | undefined;
  try {
    const rpcPromise = (async () => {
      await client.connect();
      return await client.request<KernelSystemDiagnosticsResponse>({
        op: 'system.diagnostics',
        actorId,
        ...(gatewayUrl ? { gatewayUrl } : {}),
        timeoutMs,
        ...(opts.probeGateway !== undefined ? { probeGateway: opts.probeGateway } : {}),
        ...(opts.probeExecd !== undefined ? { probeExecd: opts.probeExecd } : {}),
        ...(opts.probeSystemd !== undefined ? { probeSystemd: opts.probeSystemd } : {}),
        ...(opts.refresh ? { refresh: true } : {}),
      });
    })().catch(() => null);
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(1500, timeoutMs * 2 + 500));
      timer.unref?.();
    });
    return await Promise.race([rpcPromise, timeoutPromise]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
  }
}
