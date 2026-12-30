import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { release } from 'node:os';
import path from 'node:path';
import { cliCatalogIdToShortId, isCliProbeAuthCacheFresh, normalizeCliCatalogId, readCliProbeDiskCache, resolveHomeDir } from '../../../node/src/index.ts';
import {
  getRecentGatewayErrors, getRecentSlowRequests, isDefaultWorkerModel, isLoopbackBaseUrl, normalizeModelFamily, parseApiTargetSpec,
  normalizeTurnRuntimeMode, parseCanonicalCliDriverName, parseCliPrefixFromModel, probePiAiAvailable, queryKernelDiagnostics, resolveSettingsRuntimeMode,
  redactDiagnosticsText,
} from '../../../platform/src/index.ts';
import {
  queryDiagnosticsAssistantTurnTelemetry,
  queryDiagnosticsEngineHealthErrors,
  queryDiagnosticsFailedTurnAttempts,
  queryDiagnosticsRecentFailures,
  queryDiagnosticsRunnerCount,
  queryDiagnosticsSystemAlerts,
} from '../../../store/src/index.ts';
import { resolveDbDir } from '../config.ts';
import type { RouteContext } from './context.ts';
import { resolveCurrentBuildSeq } from './desktop-update.ts';
import {
  hasProviderKeyConfiguredInEnv, PROVIDER_ENV_KEY_SPECS, readMergedSettings, readRedactedProviderCredentials, resolveAppVersionAndCommit,
} from './onboarding.ts';
import type { CliModelsProbeResult } from './onboarding-cli-models.ts';
import { getDiagnosticClis } from './onboarding-local-tools.ts';
import { getConsoleRumSnapshot } from './telemetry-rum.ts';

// This report leaves the workspace. Only project known enums and typed scalars.
// Even "redacted" messages, event names, paths and exception strings can contain private prose.
const unknown = 'unknown';
const VERSION_TOKEN_RE = /(?:^|[\s,(])v?(\d{1,6}(?:\.\d{1,6}){1,3})(?=$|[\s\-+,;)])/i;
const version = (raw: unknown): string => {
  if (typeof raw !== 'string') return unknown;
  const candidate = raw.slice(0, 512).trim();
  if (!candidate) return unknown;
  return VERSION_TOKEN_RE.exec(candidate)?.[1] ?? unknown;
};
const count = (raw: unknown) => typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : unknown;
const timestamp = (raw: unknown) => typeof raw === 'number' && raw > 0 && raw < 1e13 ? new Date(raw).toISOString() : unknown;

const nonEmpty = (raw: unknown) => typeof raw === 'string' ? raw.trim() || undefined : undefined;

// Only reproduce public model naming patterns. A custom deployment ID can contain
// an account name or a credential even when it passes ordinary model validation.
function modelSummary(raw: string | undefined): string {
  if (!raw) return 'unset';
  const model = raw.trim().toLowerCase().replace(/^delegate:/, '');
  const id = model.split('/').at(-1)!;
  const known = /^(?:auto|default|gpt-\d{1,2}(?:\.\d{1,2})?o?(?:-(?:codex|mini|nano|pro|turbo|preview|max|high|medium|low))*|o[134](?:-(?:mini|pro|high|medium|low))*|(?:claude-)?(?:sonnet|opus|haiku)(?:-\d{1,2}){0,2}(?:-(?:low|medium|high|xhigh|max|thinking|latest))?|gemini-(?:\d(?:\.\d)?-(?:pro|flash|ultra|nano|neon|carbon|hydrogen|helium)|helium|pro-orchestrator(?:-neon)?)(?:-(?:lite|preview|exp|thinking|low|medium|high|xhigh|max|latest))*|deepseek-(?:chat|reasoner)|swe-\d(?:\.\d)?)$/.test(id);
  const label = known ? id : normalizeModelFamily(model) ?? 'redacted';
  const cli = cliFamily(model);
  if (cli) return model.includes('/') ? `${cli}/${label}` : cli;
  const api = parseApiTargetSpec(model);
  if (!api) return label;
  const prefix = typeof api.provider === 'string' ? `api:${api.provider}` : 'api';
  return api.model ? `${prefix}/${label}` : prefix;
}

function runtimeSummary(ctx: RouteContext, settings: Record<string, unknown>): string {
  const rootId = ctx.store.getRootActorId();
  const root = { kind: 'root', id: rootId };
  const runtime = resolveSettingsRuntimeMode(root, settings) ?? unknown;
  const rootActorModel = nonEmpty(ctx.store.getAgent?.(rootId)?.model);
  const rootModel = nonEmpty(settings['model.root']) ??
    rootActorModel ??
    (parseCanonicalCliDriverName(runtime) && runtime !== unknown ? 'default' : nonEmpty(settings.defaultModel) ?? ctx.config.defaultModel ?? undefined);
  const policy = ctx.config.policyStore?.getSnapshot().policy;
  const pin = nonEmpty(policy?.roleModels?.worker?.model);
  // Setup can mirror the root model into policy. Only an independent role pin
  // takes precedence over worker/project settings (see delegateSettings).
  const project = nonEmpty(settings.projectRuntime) ?? nonEmpty(settings['runtime.project']) ?? runtime;
  const family = (mode: string) => parseCanonicalCliDriverName(mode) ?? mode.toLowerCase();
  const inherited = family(project) === family(runtime) ? rootModel : undefined;
  const worker = isDefaultWorkerModel(pin, settings, policy?.defaultModel)
    ? nonEmpty(settings.worker) ?? nonEmpty(settings['model.worker']) ?? nonEmpty(settings['model.project']) ?? inherited
    : pin;
  return `rootRuntime=${runtime} rootModel=${modelSummary(rootModel)} workerModel=${modelSummary(worker)}`;
}

// Even hostnames can embed tenant IDs or keys. Keep only transport, locality and port.
function endpointSummary(raw: string | undefined): string {
  if (!raw) return 'unset';
  const url = URL.parse(raw);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return 'invalid';
  return `${url.protocol}//${isLoopbackBaseUrl(raw) ? 'localhost' : '[redacted]'}${url.port ? ':' + url.port : ''}`;
}

function providerSummary(ctx: RouteContext, settings: Record<string, unknown>): string[] {
  const env = ctx.env ?? process.env;
  const credentials = readRedactedProviderCredentials(ctx.config.providerKeysPath, env);
  const active = parseApiTargetSpec(nonEmpty(settings.activeProviderKind) ?? nonEmpty(settings.providerKind))?.provider;
  const savedUrl = nonEmpty(settings.providerBaseUrl);
  return (['openai', 'anthropic', 'gemini', 'custom'] as const).flatMap(provider => {
    const entry = credentials.find(item => item.provider === provider);
    const selected = provider === (active ?? (savedUrl ? 'custom' : undefined));
    const envUrl = nonEmpty(env[PROVIDER_ENV_KEY_SPECS[provider].baseUrlVar]);
    if (!entry && !selected && !envUrl) return [];
    const baseUrl = envUrl ?? (provider === 'custom' ? nonEmpty(env.OPENAI_BASE_URL) : undefined)
      ?? entry?.baseUrl ?? (selected ? savedUrl : undefined);
    const configured = entry?.configured || hasProviderKeyConfiguredInEnv(provider, env);
    return [`provider=${provider} baseUrl=${endpointSummary(baseUrl)} keyConfigured=${configured}`];
  });
}

function channelSummary(ctx: RouteContext): string[] {
  return ctx.adapters.list().slice(0, 32).map(adapter => {
    // Use the registered plugin slug, never a display name or the identity returned by health().
    const channel = typeof adapter.channel === 'string' && /^[a-z]{2,16}$/.test(adapter.channel) ? adapter.channel : unknown;
    try {
      const health = adapter.health();
      const status = ['ready', 'degraded', 'stopped'].includes(health.status) ? health.status : unknown;
      const error = status !== 'ready' && health.detail ? ` error=${faultCode(health.detail.slice(0, 1024))}` : '';
      return `channel=${channel} status=${status}${error}`;
    } catch { return `channel=${channel} status=unknown error=HEALTH_CHECK_FAILED`; }
  });
}

async function cliSummary(ctx: RouteContext, workspace: unknown): Promise<string[]> {
  const env = ctx.env ?? process.env;
  const codingClis = await getDiagnosticClis(ctx);
  const dirs = new Set([typeof workspace === 'string' ? workspace : '', resolveHomeDir({ env })]);
  return codingClis.flatMap(cli => {
    const id = normalizeCliCatalogId(cli.id);
    if (!id) return [];
    let state = ['ready', 'needs_sign_in', 'unsupported'].includes(cli.readiness) ? cli.readiness : unknown;
    let installed = version(cli.version);
    // No executable launch or login during export. Match the wizard's binary fingerprint and scope.
    for (const cwd of dirs) {
      if (!cwd || state === 'unsupported' || (installed !== unknown && state !== unknown)) continue;
      const { entry } = readCliProbeDiskCache<CliModelsProbeResult>({ cliId: id, cwd, binaryPath: cli.binaryPath, env });
      if (!entry?.data) continue;
      if (installed === unknown) installed = version(entry.data.version);
      if (state === unknown && isCliProbeAuthCacheFresh(entry)) {
        if (entry.data.authState === 'authenticated') state = 'ready';
        if (entry.data.authState === 'unauthenticated') state = 'needs_sign_in';
      }
    }
    return [`${id} version=${installed} readiness=${state}`];
  });
}

// Model IDs, providers and driver names are user-controlled. Only emit a catalog family.
function cliFamily(raw?: string): string | undefined {
  const id = normalizeCliCatalogId(parseCliPrefixFromModel(raw)?.cli ?? raw?.split('/', 1)[0]);
  return id ? cliCatalogIdToShortId(id) : undefined;
}

// Custom driver names and rejection details may identify a workspace.
const publicDrivers = new Set([
  'agy-stream-json', 'agy-cli-executor', 'claude-stream-json', 'claude-oneshot', 'codex-exec', 'codex-exec-oneshot',
  'codex-app-server', 'antigravity-acp', 'mock', 'http-api',
]);
const publicRejections = new Set([
  'cli_not_found', 'cli_auth_required', 'unsupported_option', 'model_confirmation_failed', 'model_unavailable',
  'model_404', 'unsupported_effort', 'invalid_config_option', 'client_400_non_retryable', 'invalid_request_error',
]);

function fault(raw: string): { code: string; cli?: string; exitCode?: number } {
  // Native reasons encode the CLI in the prefix. Delegate reasons usually append it,
  // except for exit_code, whose payload is a number (or null for a signal).
  const match = /\b(?:([a-z0-9_-]{1,40})_cli|delegate|cli)_(exit_code|auth_required|auth_probation|not_authorized|not_found|rate_limited_429|timeout|aborted)\b(?::([a-z0-9_-]{1,48})(?=$|[\s,"'}]))?/i.exec(raw);
  if (!match) return { code: faultCode(raw) };
  const [, native, kind, value] = match;
  const category = kind!.toLowerCase();
  const cli = cliFamily(native ?? (category === 'exit_code' ? undefined : value));
  switch (category) {
    case 'exit_code': {
      const n = value && /^\d{1,3}$/.test(value) ? Number(value) : NaN;
      return { code: 'PROCESS_EXIT', cli, exitCode: n <= 255 ? n : undefined };
    }
    case 'rate_limited_429': return { code: 'RATE_LIMIT', cli };
    case 'timeout': return { code: 'TIMEOUT', cli };
    case 'aborted': return { code: 'ABORTED', cli };
    default: return { code: 'CLI_' + category.toUpperCase(), cli };
  }
}

function faultCode(raw: string): string {
  const turn = /\b(inference_failed|auth_required|auth_error|account_fatal|runtime_unavailable|host_env_error|worktree_missing|turn_lease_expired_mid_turn|node_disconnected|unsupported_option|model_confirmation_failed|model_unavailable|model_404|unsupported_effort|invalid_config_option|turn_timeout|max_steps_reached|runner_disconnect|kernel_restart_mid_turn|context_generation_changed|tool_call_during_handshake)\b/i.exec(raw);
  if (turn) return turn[1]!.toUpperCase();
  const code = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|ENOENT|EACCES|EPERM|ENOSPC|EADDRINUSE|SQLITE_BUSY|SQLITE_FULL|SQLITE_CORRUPT)\b/i.exec(raw);
  if (code) return code[1]!.toUpperCase();
  if (/rate[ _-]limit|\b429\b|too[ _]many[ _]requests|resource_exhausted/i.test(raw)) return 'RATE_LIMIT';
  if (/timeout|timed out/i.test(raw)) return 'TIMEOUT';
  if (/unauthorized|authentication|needs_sign_in|\b40[13]\b/i.test(raw)) return 'AUTH';
  if (/network error|fetch failed/i.test(raw)) return 'NETWORK';
  if (/circuit[ _-]open/i.test(raw)) return 'CIRCUIT_OPEN';
  if (/child[ _.-]exited|exited unexpectedly/i.test(raw)) return 'PROCESS_EXIT';
  if (/\b(?:model_not_found|invalid\s+model\s+selection)\b|model\s+[^\n]{1,80}\bis\s+not\s+(?:available|supported|found|recognized)\b/i.test(raw)) return 'MODEL_UNAVAILABLE';
  if (/\b(?:owner_stop|user_stop|user_abort|user_cancel(?:led)?|owner_interrupt|interrupted_by_user|user_clicked_stop)\b/i.test(raw)) return 'USER_STOP';
  if (/\b(?:interrupted|aborted|cancelled|canceled)\b/i.test(raw)) return 'INTERRUPTED';
  if (/\bprovider_error\b/i.test(raw)) return 'PROVIDER_ERROR';
  if (/\bExperimentalWarning\b/i.test(raw)) return 'EXPERIMENTAL_WARNING';
  if (/\bDeprecationWarning\b/i.test(raw)) return 'DEPRECATION_WARNING';
  return unknown;
}

const actionableReleases = new Set(['CLI_NOT_AUTHORIZED', 'RATE_LIMIT', 'CLI_AUTH_REQUIRED', 'CLI_AUTH_PROBATION', 'ACCOUNT_FATAL']);

function recentFailures(ctx: RouteContext, settings: Record<string, unknown>): string[] {
  try {
    // Match the partial settled_at index. Bound work even if every recent turn succeeded.
    const rows = queryDiagnosticsRecentFailures(ctx.store.db, 500);
    const result: string[] = [];
    for (const row of rows) {
      const { code, cli, exitCode } = fault(String(row.reason));
      // A blocked launch is a non-consuming release in the kernel. Ordinary releases
      // (idle, stop, etc.) must not crowd out the last ten actionable attempts.
      if (row.status === 'released' && !actionableReleases.has(code)) continue;
      const status = row.status === 'released' && code === 'CLI_NOT_AUTHORIZED' ? 'blocked' : row.status;
      const role = typeof row.kind === 'string' && ['root', 'worker'].includes(row.kind) ? row.kind : unknown;
      const meta = queryDiagnosticsAssistantTurnTelemetry(ctx.store.db, String(row.actor_id), String(row.turn_id));
      const mode = normalizeTurnRuntimeMode(meta?.mode);
      const driver = nonEmpty(meta?.driver);
      const driverId = driver && (publicDrivers.has(driver) || normalizeTurnRuntimeMode(driver)) ? driver : undefined;
      const rejection = nonEmpty(meta?.rejection)?.split(':', 1)[0];
      const family = parseCanonicalCliDriverName(driverId) ?? parseCanonicalCliDriverName(mode);
      const turnRuntime = cli ?? cliFamily(family ?? undefined) ?? (mode === 'api' || driverId === 'http-api' ? 'api' : undefined);
      // Attempts have no model snapshot. A fresh root can inherit API routing with a null actor model.
      const inheritsApi = !turnRuntime && role === 'root' && !nonEmpty(row.model) && typeof row.id === 'string'
        && resolveSettingsRuntimeMode({ id: row.id, kind: role }, settings) === 'api';
      const runtime = turnRuntime ?? (inheritsApi ? 'api' : unknown);
      result.push([
        timestamp(row.settled_at), status, `attempt=${count(row.attempt_num)}`, `steps=${count(row.steps_completed)}`,
        `durationMs=${count(row.duration)}`, code, `role=${role}`, `runtime=${runtime}`,
        inheritsApi && 'runtimeSource=settings',
        exitCode !== undefined && `exitCode=${exitCode}`, mode && `runtimeMode=${mode}`, driverId && `driverId=${driverId}`,
        rejection && publicRejections.has(rejection) && `configRejectionCode=${rejection}`,
      ].filter(Boolean).join(' '));
      if (result.length === 10) break;
    }
    return result;
  } catch { return ['unavailable']; }
}

const unclassifiedWarning = Symbol('unclassified warning');

function logEntry(line: string): string | typeof unclassifiedWarning | null {
  if (line.includes('to show where the warning was created') && /\bnode --trace-(?:warnings|deprecation)\b/i.test(line)) return null;
  const { code, cli, exitCode } = fault(line);
  const severity = /error|failed|failure|fatal|panic|exited unexpectedly|child_exited|circuit_open/i.test(line)
    ? 'ERROR' : /warn|degraded|slow_request|restarting|\brunner\.silent_tool\b/i.test(line) ? 'WARN' : code !== unknown ? 'ERROR' : null;
  if (!severity) return null;
  const source = /\b(gateway|runner|kernel|sidecar|desktop|node)\b/i.exec(line)?.[1]?.toLowerCase() ?? unknown;
  const ts = /"ts"\s*:\s*(\d{13})\b/.exec(line);
  const event = /\b(gateway\.request\.unhandled_error|gateway\.adapter\.start_failed|gateway\.plugin\.load_failed|gateway\.slow_request|runner\.turn_error|runner\.turn|runner\.actor\.auth_held|runner\.silent_tool|turn\.post_end_stall_warning|leaf\.runner_restart_failed|leaf\.child_exited)\b/i.exec(line);
  if (severity === 'WARN' && !event && source === unknown && code === unknown) return unclassifiedWarning;
  return [ts && timestamp(Number(ts[1])), severity, event?.[1]?.toLowerCase() ?? source, code,
    cli && `runtime=${cli}`, exitCode !== undefined && `exitCode=${exitCode}`].filter(Boolean).join(' ');
}

async function logTail(dir: string, name: string): Promise<string[]> {
  const file = path.join(dir, name);
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(file)).isFile()) return [];
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return [];
      const start = Math.max(0, stat.size - 128 * 1024);
      const buffer = Buffer.alloc(stat.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
      const result: string[] = [];
      let unclassifiedWarnings = 0;
      for (let i = lines.length - 1; i >= (start ? 1 : 0) && result.length < 12; i--) {
        const line = lines[i];
        if (!line) continue;
        const summary = logEntry(line);
        if (summary === unclassifiedWarning) {
          unclassifiedWarnings++;
          continue;
        }
        if (summary) result.push(`${name} ${summary}`);
      }
      if (unclassifiedWarnings && result.length < 12) result.push(`${name} WARN unclassified count=${unclassifiedWarnings}`);
      return result;
    } finally { await handle.close(); }
  } catch { return []; }
}

function runnerCount(ctx: RouteContext) {
  try {
    return count(queryDiagnosticsRunnerCount(ctx.store.db));
  } catch { return unknown; }
}

function fallbackDbErrorsAndAlerts(ctx: RouteContext): string[] {
  const out: string[] = [];
  const cap = 10;
  for (const row of queryDiagnosticsEngineHealthErrors(ctx.store.db, 4)) {
    if (out.length >= cap) break;
    const raw = `${row.error_code ?? ''} ${row.reason ?? ''}`;
    const { code, cli } = fault(raw);
    const engine = typeof row.engine === 'string' ? row.engine : '';
    const rt = cli ?? cliFamily(engine) ?? (parseApiTargetSpec(engine) ? 'api' : unknown);
    out.push(`db ${timestamp(row.tripped_at ?? row.updated_at)} ERROR engine_health ${code} runtime=${rt}`);
  }

  for (const row of queryDiagnosticsSystemAlerts(ctx.store.db, 6)) {
    if (out.length >= cap) break;
    const raw = `${row.code ?? ''} ${row.reason ?? ''} ${row.event ?? ''}`.trim();
    const { code, cli, exitCode } = fault(raw);
    out.push([
      'db', timestamp(row.created_at), 'WARN', 'system.alert', code,
      cli && `runtime=${cli}`, exitCode !== undefined && `exitCode=${exitCode}`,
    ].filter(Boolean).join(' '));
  }

  for (const row of queryDiagnosticsFailedTurnAttempts(ctx.store.db, 40)) {
    if (out.length >= cap) break;
    const { code, cli, exitCode } = fault(String(row.reason ?? ''));
    if (row.status === 'released' && !actionableReleases.has(code)) continue;
    const severity = row.status === 'interrupted' || (row.status === 'released' && code !== 'CLI_NOT_AUTHORIZED') ? 'WARN' : 'ERROR';
    out.push([
      'db', timestamp(row.settled_at), severity, 'runner.turn', code,
      cli && `runtime=${cli}`, exitCode !== undefined && `exitCode=${exitCode}`,
    ].filter(Boolean).join(' '));
  }

  return out;
}

export async function buildDiagnosticsExport(ctx: RouteContext): Promise<string> {
  const { appVersion, buildCommit } = await resolveAppVersionAndCommit(ctx);
  const commit = /^(?:[a-f0-9]{7,40}|dev)$/i.test(buildCommit) ? buildCommit : unknown;
  const dataDir = ctx.env?.LEAF_DATA_DIR || resolveDbDir(ctx.config.stateDbPath, '');
  const dir = dataDir && path.join(dataDir, 'logs');
  const settings = readMergedSettings(ctx);
  const files = ['desktop-local-runtime.log', 'sidecar-stderr.log', 'gateway.log', 'runner.log', 'kernel.log'];
  const [kernel, clis, tails] = await Promise.all([
    queryKernelDiagnostics(ctx.config.socketPath, 800, { env: ctx.env }),
    cliSummary(ctx, settings.workspaceDir).catch(() => ['unavailable']),
    dir ? Promise.all(files.map(name => logTail(dir, name))) : [],
  ]);
  const scheduler = kernel.metrics?.scheduler as Record<string, unknown> | undefined;
  const fileLogs = tails.flat();
  const memErrors = getRecentGatewayErrors(ctx.store).slice(0, 5).map(entry => {
    const { code, cli, exitCode } = fault(entry.error);
    const ev = /^(?:gateway\.request\.unhandled_error|gateway\.adapter\.start_failed|gateway\.plugin\.load_failed)$/.test(entry.event)
      ? entry.event : 'gateway';
    return [timestamp(entry.ts), 'ERROR', ev, code, cli && `runtime=${cli}`, exitCode !== undefined && `exitCode=${exitCode}`]
      .filter(Boolean).join(' ');
  });
  const safeRoute = (raw: string): string => {
    const clean = raw.replace(/[\r\n\t\0-\x1f]/g, '').trim();
    return /^(\/api\/[a-z0-9_:/-]+|_unknown|_other)$/i.test(clean) ? clean : '_other';
  };
  const safeMethod = (raw: string): string => (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(raw) ? raw : 'OTHER');
  const perfLines: string[] = [];
  const lat = ctx.latencyTracker?.snapshot(8);
  if (lat && lat.global.count > 0) {
    const g = lat.global;
    perfLines.push(`gateway.global n=${g.count} p50=${g.p50}ms p95=${g.p95}ms p99=${g.p99}ms max=${g.maxMs}ms`);
    for (const entry of lat.top.slice(0, 6)) {
      perfLines.push(`gateway.route ${safeRoute(entry.key)} n=${entry.count} p50=${entry.p50}ms p95=${entry.p95}ms p99=${entry.p99}ms max=${entry.maxMs}ms`);
    }
  }
  const rum = getConsoleRumSnapshot(ctx.store);
  const ux = rum.ux;
  for (const [label, hist] of [
    ['artifact.open_ms', ux.artifactOpenMs],
    ['issue.switch_ms', ux.issueSwitchMs],
    ['bootstrap_ms', ux.bootstrapMs],
  ] as const) {
    if (hist.count > 0) {
      perfLines.push(`frontend.${label} n=${hist.count} p50=${hist.p50}ms p95=${hist.p95}ms p99=${hist.p99}ms max=${hist.maxMs}ms`);
    }
  }
  if (ux.artifactByKind.length > 0) {
    perfLines.push(`frontend.artifact.by_kind ${ux.artifactByKind.slice(0, 6).map((k) => `${k.key}(n=${k.count} p50=${k.p50}ms p95=${k.p95}ms)`).join(' ')}`);
  }
  const slow = getRecentSlowRequests(ctx.store).slice(0, 8).map(req =>
    `${timestamp(req.ts)} WARN gateway.slow_request ${safeMethod(req.method)} ${safeRoute(req.route)} HTTP=${count(req.status)} durationMs=${Math.round(req.totalMs)}`);
  const dbFallback = fileLogs.length === 0 ? fallbackDbErrorsAndAlerts(ctx) : [];
  const logs = [...fileLogs, ...memErrors, ...slow, ...dbFallback];
  const providers = providerSummary(ctx, settings);
  const channels = channelSummary(ctx);
  const failures = recentFailures(ctx, settings);
  return redactDiagnosticsText([
    `Leaf Agent ${version(appVersion)} build=${resolveCurrentBuildSeq(ctx.env) ?? unknown} commit=${commit}`,
    new Date().toISOString(),
    `OS ${process.platform} ${version(release())} ${process.arch} Node ${process.version}`,
    `Gateway online uptimeSec=${Math.floor((Date.now() - ctx.startedAt) / 1000)} rssMiB=${Math.round(process.memoryUsage().rss / 1048576)}`,
    `Kernel ${kernel.available ? 'online' : 'unreachable'} latencyMs=${kernel.latencyMs}`,
    `Runner registered=${kernel.available ? runnerCount(ctx) : unknown} activeTurns=${count(scheduler?.activeTurns)} draining=${typeof scheduler?.draining === 'boolean' ? scheduler.draining : unknown} providerFailures=${count(scheduler?.providerFailuresInWindow)}`,
    '', '[CLI]', ...(clis.length ? clis : ['none']),
    '', '[Runtime]', runtimeSummary(ctx, settings), `@earendil-works/pi-ai available=${probePiAiAvailable(ctx.env)}`,
    '', '[API]', ...(providers.length ? providers : ['none']),
    '', '[Channels]', ...(channels.length ? channels : ['none']),
    '', '[Performance]', ...(perfLines.length ? perfLines : ['none']),
    '', '[最近失败、中断、拦截或限流的回合]', ...(failures.length ? failures : ['none']),
    '', '[近期错误与告警]', ...(logs.length ? logs : ['none']),
  ].join('\n'));
}
