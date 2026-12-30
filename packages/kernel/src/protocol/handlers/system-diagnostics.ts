import fs from 'node:fs';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_LOCAL_GATEWAY_URL,
  isTestRuntime,
  redactSecrets,
  resolveDiagGatewayUrl,
  resolveIpcClientAddress,
  roundDurationMs,
  type ExecdDiagnosticsSnapshot,
  type ExecdPingSnapshot,
  type GatewayDiagnosticsSnapshot,
  type SystemdDriftReport,
} from '../../../../platform/src/index.ts';
import { seedCasFrictionCache } from './friction-digest.ts';
import {
  captureMessagesMetaSyncHint,
  isDbInTransaction,
  type MessagesMetaSyncHint,
} from './diagnostics-invariants-cache.ts';
import { readQuarantinedActorIds, type KernelHandlerContext } from './handler-context.ts';
import { requirePlatformCaller, type KernelCallerIdentity } from './subtree-authz.ts';
import {
  checkSystemdUnitDriftMemoized,
  closeSystemDiagnosticsWorkerDb,
  evaluateSelfAuditOnDb,
  getDbInstanceId,
  getSystemdHashMemoStats,
  isOnDiskSqlitePath,
  MAX_REDACT_DEPTH,
  redactSecretsDeep,
  resetSystemdHashMemoCacheForTest,
  resolveDiagnosticsWorkerUrl,
  runInDiagnosticsWorker,
  setDiagnosticsWorkerTestConfigForTest,
  shutdownSystemDiagnosticsWorker,
  type DiagnosticsWorkerError,
  type DiagnosticsWorkerEvalActor,
  type DiagnosticsWorkerSystemdOptions,
  type SelfAuditEvalOutput,
  type SystemDiagnosticsDbHealth,
  type SystemDiagnosticsSelfAudit,
} from './system-diagnostics-worker.ts';

export {
  checkSystemdUnitDriftMemoized,
  closeSystemDiagnosticsWorkerDb,
  getSystemdHashMemoStats,
  MAX_REDACT_DEPTH,
  redactSecretsDeep,
  resetSystemdHashMemoCacheForTest,
  resolveDiagnosticsWorkerUrl,
  setDiagnosticsWorkerTestConfigForTest,
  shutdownSystemDiagnosticsWorker,
  type SystemDiagnosticsDbHealth,
  type SystemDiagnosticsSelfAudit,
};

export const DEFAULT_SYSTEM_DIAG_GATEWAY_URL = DEFAULT_LOCAL_GATEWAY_URL;
export const DEFAULT_EXECD_SOCK_PATH = '/run/leaf-execd/execd.sock';
export const MAX_DIAG_RESPONSE_BYTES = 2 * 1024 * 1024;
export const SELF_AUDIT_CACHE_TTL_MS = 15_000;
export const SELF_AUDIT_CACHE_MAX_ENTRIES = 16;
const DEFAULT_DIAG_TIMEOUT_MS = 2000;
const MIN_DIAG_TIMEOUT_MS = 200;
const MAX_DIAG_TIMEOUT_MS = 10_000;

const LOOPBACK_URL_RE = /^(https?):\/\/((?:\[::1\]|127\.0\.0\.1|localhost)(?::(\d{1,5}))?)\/?$/i;
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export interface SystemDiagnosticsInput {
  actorId: string;
  gatewayUrl?: string;
  timeoutMs?: number;
  probeGateway?: boolean;
  probeExecd?: boolean;
  probeSystemd?: boolean;
  refresh?: boolean;
  execdSockPath?: string | null;
  execdAuthToken?: string;
}

export interface SystemDiagnosticsGatewayResult {
  available: boolean;
  url: string;
  status?: number;
  latencyMs: number;
  data?: GatewayDiagnosticsSnapshot;
  fallback?: 'healthz';
  health?: Record<string, unknown>;
  error?: string;
  skipped?: boolean;
}

export interface SystemDiagnosticsExecdResult extends ExecdDiagnosticsSnapshot {
  diagnostics?: Record<string, unknown>;
  skipped?: boolean;
}

export interface SystemDiagnosticsResult {
  turnPhases?: ReturnType<NonNullable<KernelHandlerContext['turnPhases']>['snapshot']>;
  writeLock?: ReturnType<KernelHandlerContext['db']['writeLockMetrics']>;
  gateway: SystemDiagnosticsGatewayResult;
  execd: SystemDiagnosticsExecdResult;
  selfAudit: SystemDiagnosticsSelfAudit;
  systemdDrift?: SystemdDriftReport;
}

function makeDiagError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function resolveDefaultGatewayUrl(
  env: NodeJS.ProcessEnv,
  opts: { dataDir?: string | null } = {},
): string {
  return resolveDiagGatewayUrl({
    env,
    dataDir: opts.dataDir,
    defaultUrl: DEFAULT_SYSTEM_DIAG_GATEWAY_URL,
  });
}

/**
 * Validates that `gatewayUrl` is strictly a loopback http/https origin with no credentials,
 * path prefix, query string, or fragment (SSRF defense).
 */
export function validateLoopbackGatewayOrigin(rawUrl: string): string {
  if (typeof rawUrl !== 'string') throw makeDiagError('BAD_REQUEST', 'gatewayUrl must be a string');
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\\\0]/.test(trimmed)) throw makeDiagError('BAD_REQUEST', 'gatewayUrl must be a valid loopback http/https origin');
  const m = LOOPBACK_URL_RE.exec(trimmed);
  if (!m) {
    throw makeDiagError(
      'BAD_REQUEST',
      'gatewayUrl rejected: only loopback http/https origins (127.0.0.1, localhost, [::1]) without credentials or path prefixes are allowed',
    );
  }
  if (m[3] !== undefined) {
    const port = Number.parseInt(m[3], 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw makeDiagError('BAD_REQUEST', 'gatewayUrl port must be between 1 and 65535');
  }
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw makeDiagError('BAD_REQUEST', 'gatewayUrl is not a valid URL'); }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
    throw makeDiagError('BAD_REQUEST', 'gatewayUrl must use http/https without credentials');
  }
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    throw makeDiagError('BAD_REQUEST', 'gatewayUrl host must be loopback (127.0.0.1, localhost, or [::1])');
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw makeDiagError('BAD_REQUEST', 'gatewayUrl must not contain a custom path prefix, query, or hash');
  }
  return parsed.origin;
}

function resolveGatewayBearerToken(env: NodeJS.ProcessEnv): string | undefined {
  return (
    env.LEAF_GATEWAY_TOKEN?.trim() ||
    env.LEAF_CONSOLE_TOKEN?.trim() ||
    env.LEAF_AUTH_TOKEN?.trim() ||
    env.LEAF_AUTH_PASSPHRASE?.trim() ||
    env.LEAF_EDITOR_TOKEN?.trim() ||
    undefined
  );
}

async function readBoundedJsonResponse(res: Response, maxBytes: number): Promise<unknown> {
  const cl = Number(res.headers.get('content-length'));
  if (res.headers.get('content-length') !== null && Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error('gateway_response_too_large');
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
        throw new Error('gateway_response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'));
}

async function probeGatewayFromKernel(
  origin: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<SystemDiagnosticsGatewayResult> {
  const token = resolveGatewayBearerToken(env);
  const diagUrl = `${origin}/api/diagnostics`;
  const healthUrl = `${origin}/healthz`;
  const headers: Record<string, string> = { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) };

  const t0 = performance.now();
  try {
    const res = await fetch(diagUrl, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const latencyMs = roundDurationMs(performance.now() - t0);
    if (res.ok) {
      const parsed = (await readBoundedJsonResponse(res, MAX_DIAG_RESPONSE_BYTES)) as GatewayDiagnosticsSnapshot;
      return { available: true, url: diagUrl, status: res.status, latencyMs, data: redactSecretsDeep(parsed) };
    }
    await res.body?.cancel().catch(() => {});
    if (!token || res.status === 401 || res.status === 403 || res.status === 404) {
      const tHealth = performance.now();
      try {
        const healthRes = await fetch(healthUrl, { method: 'GET', headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
        const healthLatencyMs = roundDurationMs(performance.now() - tHealth);
        if (healthRes.ok) {
          let health: Record<string, unknown> | undefined;
          try {
            const raw = await readBoundedJsonResponse(healthRes, MAX_DIAG_RESPONSE_BYTES);
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) health = redactSecretsDeep(raw as Record<string, unknown>);
          } catch (bodyErr) {
            if (bodyErr instanceof Error && bodyErr.message === 'gateway_response_too_large') {
              return { available: false, url: healthUrl, status: healthRes.status, latencyMs: healthLatencyMs, error: 'gateway_response_too_large' };
            }
          }
          return { available: true, url: healthUrl, status: healthRes.status, latencyMs: healthLatencyMs, fallback: 'healthz', ...(health ? { health } : {}) };
        }
        await healthRes.body?.cancel().catch(() => {});
        return { available: false, url: diagUrl, status: res.status, latencyMs, error: `HTTP ${res.status} (healthz fallback: HTTP ${healthRes.status})` };
      } catch (hErr) {
        return { available: false, url: diagUrl, status: res.status, latencyMs, error: redactSecrets(`HTTP ${res.status} (healthz fallback failed: ${hErr instanceof Error ? hErr.message : String(hErr)})`) };
      }
    }
    return { available: false, url: diagUrl, status: res.status, latencyMs, error: `HTTP ${res.status}` };
  } catch (err) {
    return { available: false, url: diagUrl, latencyMs: roundDurationMs(performance.now() - t0), error: redactSecrets(err instanceof Error ? err.message : String(err)) };
  }
}

type IpcProbeResult =
  | { ok: true; response: Record<string, unknown>; latencyMs: number }
  | { ok: false; error: string; latencyMs: number };

function sendExecdUdsRequest(socketPath: string, payload: Record<string, unknown>, timeoutMs: number): Promise<IpcProbeResult> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    if (!socketPath.startsWith('\\\\.\\pipe\\') && !fs.existsSync(socketPath)) {
      return resolve({ ok: false, error: 'socket_not_found', latencyMs: roundDurationMs(performance.now() - t0) });
    }
    let settled = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const sock = net.createConnection({ path: socketPath });
    const done = (res: IpcProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(res);
    };
    const timer = setTimeout(() => done({ ok: false, error: `timeout_after_${timeoutMs}ms`, latencyMs: roundDurationMs(performance.now() - t0) }), timeoutMs);
    timer.unref?.();

    sock.on('connect', () => sock.write(`${JSON.stringify(payload)}\n`));
    sock.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_DIAG_RESPONSE_BYTES) return done({ ok: false, error: 'execd_response_too_large', latencyMs: roundDurationMs(performance.now() - t0) });
      chunks.push(chunk);
      if (chunk.indexOf(10) === -1) return;
      const merged = Buffer.concat(chunks, totalBytes);
      try {
        const parsed = JSON.parse(merged.subarray(0, merged.indexOf(10)).toString('utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return done({ ok: false, error: 'invalid_execd_response', latencyMs: roundDurationMs(performance.now() - t0) });
        }
        done({ ok: true, response: parsed as Record<string, unknown>, latencyMs: roundDurationMs(performance.now() - t0) });
      } catch (err) {
        done({ ok: false, error: err instanceof Error ? err.message : 'invalid_json', latencyMs: roundDurationMs(performance.now() - t0) });
      }
    });
    sock.on('error', (err) => done({ ok: false, error: err.message || 'ipc_error', latencyMs: roundDurationMs(performance.now() - t0) }));
    sock.on('close', () => done({ ok: false, error: 'socket_closed_before_response', latencyMs: roundDurationMs(performance.now() - t0) }));
  });
}

function normalizeExecdPayload(raw: unknown): { ping: ExecdPingSnapshot; diagnostics?: Record<string, unknown> } {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? redactSecretsDeep(raw as Record<string, unknown>) : {};
  const src = obj.ping && typeof obj.ping === 'object' && !Array.isArray(obj.ping) ? (obj.ping as Record<string, unknown>) : obj;
  const ping: ExecdPingSnapshot = {
    ok: typeof src.ok === 'boolean' ? src.ok : true,
    ...(typeof src.pid === 'number' ? { pid: src.pid } : {}),
    ...(typeof src.uid === 'number' ? { uid: src.uid } : {}),
    ...(typeof src.gid === 'number' ? { gid: src.gid } : {}),
    ...(typeof src.uptimeMs === 'number' ? { uptimeMs: src.uptimeMs } : {}),
    ...(typeof src.admissionErrorTotal === 'number' ? { admissionErrorTotal: src.admissionErrorTotal } : {}),
    ...(src.admissionErrorCounts && typeof src.admissionErrorCounts === 'object' && !Array.isArray(src.admissionErrorCounts)
      ? { admissionErrorCounts: src.admissionErrorCounts as Record<string, number> }
      : {}),
  };
  return { ping, ...(Object.keys(obj).length > 0 ? { diagnostics: obj } : {}) };
}

async function probeExecdFromKernel(
  socketPath: string | null,
  authToken: string | undefined,
  timeoutMs: number,
): Promise<SystemDiagnosticsExecdResult> {
  if (!socketPath) return { configured: false, available: false, socketPath: null, error: 'execd_socket_not_configured' };

  let res = await sendExecdUdsRequest(socketPath, { id: 'sys-diag-execd', method: 'diagnostics', ...(authToken ? { token: authToken } : {}) }, timeoutMs);
  if (res.ok && res.response.ok !== true && (res.response.error as { code?: string } | undefined)?.code === 'UNKNOWN_METHOD') {
    res = await sendExecdUdsRequest(socketPath, { id: 'sys-diag-execd-ping', method: 'ping', ...(authToken ? { token: authToken } : {}) }, timeoutMs);
  }
  if (!res.ok) return { configured: true, available: false, socketPath, latencyMs: res.latencyMs, error: redactSecrets(res.error) };
  if (res.response.ok !== true) {
    const errObj = res.response.error as { code?: string; message?: string } | undefined;
    return { configured: true, available: false, socketPath, latencyMs: res.latencyMs, error: redactSecrets(errObj?.message ?? errObj?.code ?? 'execd_diagnostics_failed') };
  }
  const normalized = normalizeExecdPayload(res.response.result ?? res.response.data);
  return { configured: true, available: true, socketPath, latencyMs: res.latencyMs, ping: normalized.ping, ...(normalized.diagnostics ? { diagnostics: normalized.diagnostics } : {}) };
}

// ---------------------------------------------------------------------------
// Singleflight coalescing + 15s TTL cache for off-thread diagnostics worker
// ---------------------------------------------------------------------------

interface CachedSelfAuditEntry {
  expiresAt: number;
  audit: SystemDiagnosticsSelfAudit;
  quarantinedKey: string;
  systemdDrift?: SystemdDriftReport;
  systemdKey?: string;
}

interface InFlightSelfAuditEntry {
  readonly dbSyncKey: string;
  readonly includeSystemd: boolean;
  readonly systemdKey: string | null;
  readonly quarantinedKey: string;
  readonly promise: Promise<SelfAuditEvalOutput>;
}

const selfAuditCacheByDb = new WeakMap<object, Map<string, CachedSelfAuditEntry>>();
const selfAuditInFlightByDb = new WeakMap<object, Map<string, InFlightSelfAuditEntry>>();

function getSelfAuditScopeMap(db: object): Map<string, CachedSelfAuditEntry> {
  let map = selfAuditCacheByDb.get(db);
  if (!map) {
    map = new Map();
    selfAuditCacheByDb.set(db, map);
  }
  return map;
}

function getSelfAuditInFlightMap(db: object): Map<string, InFlightSelfAuditEntry> {
  let map = selfAuditInFlightByDb.get(db);
  if (!map) {
    map = new Map();
    selfAuditInFlightByDb.set(db, map);
  }
  return map;
}

function storeSelfAuditCache(
  scopeMap: Map<string, CachedSelfAuditEntry>,
  scopeKey: string,
  entry: {
    audit: SystemDiagnosticsSelfAudit;
    quarantinedKey: string;
    systemdDrift?: SystemdDriftReport;
    systemdKey?: string;
    refresh: boolean;
  },
  now: number,
): void {
  const prev = scopeMap.get(scopeKey);
  const preservePrevSystemd = !entry.refresh && entry.systemdDrift === undefined && prev != null && now < prev.expiresAt;
  const systemdDrift = entry.systemdDrift ?? (preservePrevSystemd ? prev.systemdDrift : undefined);
  const systemdKey = entry.systemdDrift !== undefined ? entry.systemdKey : (preservePrevSystemd ? prev.systemdKey : undefined);
  scopeMap.delete(scopeKey);
  if (scopeMap.size >= SELF_AUDIT_CACHE_MAX_ENTRIES) {
    for (const [key, item] of scopeMap) {
      if (now >= item.expiresAt) scopeMap.delete(key);
    }
    while (scopeMap.size >= SELF_AUDIT_CACHE_MAX_ENTRIES) {
      const oldestKey = scopeMap.keys().next().value;
      if (oldestKey === undefined) break;
      scopeMap.delete(oldestKey);
    }
  }
  scopeMap.set(scopeKey, {
    expiresAt: now + SELF_AUDIT_CACHE_TTL_MS,
    audit: entry.audit,
    quarantinedKey: entry.quarantinedKey,
    ...(systemdDrift ? { systemdDrift, ...(systemdKey !== undefined ? { systemdKey } : {}) } : {}),
  });
}

function buildSystemdWorkerOptions(env: NodeJS.ProcessEnv): DiagnosticsWorkerSystemdOptions {
  const releaseDir = env.LEAF_SYSTEMD_RELEASE_DIR?.trim() || undefined;
  const installedDir = env.LEAF_SYSTEMD_INSTALLED_DIR?.trim() || undefined;
  return {
    ...(releaseDir ? { releaseDir } : {}),
    ...(installedDir ? { installedDir } : {}),
    platform: process.platform,
  };
}

function formatDbSyncHintKey(hint: MessagesMetaSyncHint | null): string {
  return hint ? `${hint.dataVersion}:${hint.mutGen}:${hint.insGen}:${hint.trackerEpoch}:${hint.maxRowid ?? ''}` : 'none';
}

function formatSystemdOptionsKey(systemdOpts: DiagnosticsWorkerSystemdOptions | null): string | null {
  return systemdOpts ? `${systemdOpts.releaseDir ?? ''}|${systemdOpts.installedDir ?? ''}|${systemdOpts.platform ?? ''}` : null;
}

function evaluateSelfAuditInProcess(
  ctx: KernelHandlerContext,
  actor: DiagnosticsWorkerEvalActor,
  now: number,
  systemdOpts: DiagnosticsWorkerSystemdOptions | null,
  quarantinedActorIds: readonly string[],
): SelfAuditEvalOutput {
  const selfAudit = evaluateSelfAuditOnDb(
    ctx.db.raw,
    ctx.db.dbPath,
    ctx.tracesDir,
    actor,
    now,
    undefined,
    undefined,
    { quarantinedActorIds, ...(ctx.dataDir ? { dataDir: ctx.dataDir } : {}) },
  );
  const systemdDrift = systemdOpts
    ? checkSystemdUnitDriftMemoized({
        releaseDir: systemdOpts.releaseDir,
        installedDir: systemdOpts.installedDir,
        platform: systemdOpts.platform,
        env: {},
      })
    : undefined;
  return { selfAudit, ...(systemdDrift ? { systemdDrift } : {}) };
}

async function evaluateSelfAuditAsync(
  ctx: KernelHandlerContext,
  actor: DiagnosticsWorkerEvalActor,
  refresh = false,
  includeSystemd = true,
): Promise<SelfAuditEvalOutput> {
  const now = Date.now();
  const scopeKey = JSON.stringify([actor.kind, actor.id, actor.project_id ?? null]);
  const scopeMap = getSelfAuditScopeMap(ctx.db.raw);
  const systemdOpts = includeSystemd ? buildSystemdWorkerOptions(ctx.runtimeEnv) : null;
  const systemdKey = formatSystemdOptionsKey(systemdOpts);
  const quarantinedActorIds = readQuarantinedActorIds(ctx, now);
  const quarantinedKey = quarantinedActorIds.join('\0');

  if (!refresh) {
    const hit = scopeMap.get(scopeKey);
    if (
      hit &&
      now < hit.expiresAt &&
      hit.quarantinedKey === quarantinedKey &&
      (!includeSystemd || (hit.systemdDrift !== undefined && hit.systemdKey === systemdKey))
    ) {
      scopeMap.delete(scopeKey);
      scopeMap.set(scopeKey, hit);
      return {
        selfAudit: { ...structuredClone(hit.audit), cached: true },
        ...(includeSystemd && hit.systemdDrift ? { systemdDrift: structuredClone(hit.systemdDrift) } : {}),
      };
    }
  }

  const canUseWorker = isOnDiskSqlitePath(ctx.db.dbPath) && !isDbInTransaction(ctx.db.raw);
  const syncHint = canUseWorker ? captureMessagesMetaSyncHint(ctx.db.raw) : null;
  const dbSyncKey = formatDbSyncHintKey(syncHint);

  const inFlightMap = getSelfAuditInFlightMap(ctx.db.raw);
  const existing = inFlightMap.get(scopeKey);
  const systemdCompatible =
    existing != null &&
    existing.quarantinedKey === quarantinedKey &&
    (!includeSystemd || (existing.includeSystemd && existing.systemdKey === systemdKey));
  if (existing && systemdCompatible && (!refresh || existing.dbSyncKey === dbSyncKey)) {
    const shared = await existing.promise;
    return {
      selfAudit: structuredClone(shared.selfAudit),
      ...(includeSystemd && shared.systemdDrift ? { systemdDrift: structuredClone(shared.systemdDrift) } : {}),
    };
  }

  const runPromise: Promise<SelfAuditEvalOutput> = (async () => {
    let result: SelfAuditEvalOutput;
    if (canUseWorker) {
      try {
        result = await runInDiagnosticsWorker({
          dbPath: ctx.db.dbPath,
          dbInstanceId: getDbInstanceId(ctx.db.raw),
          ...(ctx.dataDir ? { dataDir: ctx.dataDir } : {}),
          tracesDir: ctx.tracesDir,
          actor: { id: actor.id, kind: actor.kind, project_id: actor.project_id ?? null },
          now,
          syncHint,
          systemdOpts,
          quarantinedActorIds,
        });
        if (result.hydratedCas && result.hydratedCas.length > 0) {
          seedCasFrictionCache(ctx.db.raw, ctx.tracesDir, result.hydratedCas);
        }
      } catch (err) {
        if ((err as Partial<DiagnosticsWorkerError> | null)?.allowInProcessFallback === true) {
          result = evaluateSelfAuditInProcess(ctx, actor, now, systemdOpts, quarantinedActorIds);
        } else {
          throw err;
        }
      }
    } else {
      result = evaluateSelfAuditInProcess(ctx, actor, now, systemdOpts, quarantinedActorIds);
    }
    storeSelfAuditCache(
      scopeMap,
      scopeKey,
      {
        audit: result.selfAudit,
        quarantinedKey,
        systemdDrift: result.systemdDrift,
        systemdKey: systemdKey ?? undefined,
        refresh,
      },
      now,
    );
    return result;
  })();

  inFlightMap.set(scopeKey, { dbSyncKey, includeSystemd, systemdKey, quarantinedKey, promise: runPromise });
  try {
    const fresh = await runPromise;
    return {
      selfAudit: structuredClone(fresh.selfAudit),
      ...(includeSystemd && fresh.systemdDrift ? { systemdDrift: structuredClone(fresh.systemdDrift) } : {}),
    };
  } finally {
    if (inFlightMap.get(scopeKey)?.promise === runPromise) {
      inFlightMap.delete(scopeKey);
    }
  }
}

/**
 * Kernel RPC handler for `op: 'system.diagnostics'`.
 * Strictly restricted to `root` coordinator (`actors.kind === 'root'`); pins Gateway probing
 * to Kernel's canonical loopback origin (blocking token exfiltration to caller-controlled ports);
 * bounds HTTP/UDS responses to 2 MiB; deeply redacts secrets fail-closed; and offloads on-disk
 * WAL `selfAudit` + stat-memoized `systemd` unit drift inspection to a worker thread with
 * singleflight coalescing so the single-writer Kernel main event loop stays unblocked.
 */
export async function execSystemDiagnostics(
  ctx: KernelHandlerContext,
  input: SystemDiagnosticsInput,
  caller?: KernelCallerIdentity,
): Promise<SystemDiagnosticsResult> {
  requirePlatformCaller(ctx.db.raw, caller, 'system.diagnostics');
  const actorId = typeof input.actorId === 'string' ? input.actorId.trim() : '';
  if (!actorId) throw makeDiagError('FORBIDDEN', 'system.diagnostics requires a non-empty root actorId');
  const actorRow = ctx.stmts.stmtSelectActorById.get(actorId) as
    | { id: string; kind: string; project_id?: string | null }
    | undefined;
  if (!actorRow || actorRow.kind !== 'root') {
    throw makeDiagError('FORBIDDEN', `system.diagnostics is restricted to root coordinator (actor="${actorId}", kind="${actorRow?.kind ?? 'missing'}")`);
  }

  const trustedGatewayOrigin = validateLoopbackGatewayOrigin(
    resolveDefaultGatewayUrl(ctx.runtimeEnv, { dataDir: ctx.dataDir }),
  );
  if (typeof input.gatewayUrl === 'string' && input.gatewayUrl.trim().length > 0) {
    const requestedOrigin = validateLoopbackGatewayOrigin(input.gatewayUrl);
    if (requestedOrigin !== trustedGatewayOrigin) {
      throw makeDiagError('FORBIDDEN', `gatewayUrl origin "${requestedOrigin}" does not match kernel canonical gateway origin`);
    }
  }

  const rawTimeout = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) ? Math.floor(input.timeoutMs) : DEFAULT_DIAG_TIMEOUT_MS;
  const timeoutMs = Math.min(MAX_DIAG_TIMEOUT_MS, Math.max(MIN_DIAG_TIMEOUT_MS, rawTimeout));
  const explicitExecdSock = input.execdSockPath?.trim() || ctx.runtimeEnv.LEAF_EXECD_SOCK?.trim() || '';
  const execdSockPath = explicitExecdSock || (isTestRuntime(ctx.runtimeEnv) ? null : DEFAULT_EXECD_SOCK_PATH);
  const execdAuthToken = input.execdAuthToken?.trim() || ctx.runtimeEnv.LEAF_EXECD_AUTH_TOKEN?.trim() || undefined;
  const shouldProbeGateway = input.probeGateway !== false;
  const shouldProbeExecd = input.probeExecd !== false;
  const shouldProbeSystemd = input.probeSystemd !== false;

  const [gateway, execd, auditOut] = await Promise.all([
    shouldProbeGateway
      ? probeGatewayFromKernel(trustedGatewayOrigin, ctx.runtimeEnv, timeoutMs)
      : Promise.resolve<SystemDiagnosticsGatewayResult>({
          available: false,
          url: `${trustedGatewayOrigin}/api/diagnostics`,
          latencyMs: 0,
          skipped: true,
        }),
    shouldProbeExecd
      ? probeExecdFromKernel(
          execdSockPath && resolveIpcClientAddress(execdSockPath, 'execd', { tmpDir: ctx.runtimeEnv.TMPDIR }),
          execdAuthToken,
          timeoutMs,
        )
      : Promise.resolve<SystemDiagnosticsExecdResult>({
          configured: Boolean(execdSockPath),
          available: false,
          socketPath: execdSockPath,
          latencyMs: 0,
          skipped: true,
        }),
    evaluateSelfAuditAsync(ctx, actorRow, input.refresh === true, shouldProbeSystemd),
  ]);
  return {
    gateway,
    execd,
    turnPhases: ctx.turnPhases?.snapshot(),
    writeLock: ctx.db.writeLockMetrics(),
    selfAudit: auditOut.selfAudit,
    ...(auditOut.systemdDrift ? { systemdDrift: auditOut.systemdDrift } : {}),
  };
}
