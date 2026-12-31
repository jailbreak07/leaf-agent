import {
  buildObservabilityPullSummary,
  formatDiagnosticsSummary,
  type GatewayHealthzState,
  type KernelDiagnosticsSnapshot,
} from '../../../../../platform/src/index.ts';
import type { DiagGatewaySnapshot } from './probes.ts';

export function formatConsoleRumLines(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const rum = raw as Record<string, any>;
  const batches = typeof rum.batchesReceived === 'number' && Number.isFinite(rum.batchesReceived) ? rum.batchesReceived : 0;
  if (batches <= 0) return [];
  const ttfb = rum.coldBoot?.ttfbMs ?? {};
  const load = rum.coldBoot?.loadMs ?? {};
  const lcp = rum.lcpMs ?? {};
  const inp = rum.inpMs ?? {};
  const lt = rum.longTasks ?? {};
  const sse = rum.sseDisconnects ?? {};
  const errs = rum.clientErrors ?? {};
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const cleanStr = (v: unknown, fallback: string) => String(v ?? fallback).replace(/[\r\n]+/g, ' ').trim() || fallback;
  const lines: string[] = [
    `console_rum: batches=${batches} boot(ttfb=${n(ttfb.p50)}/${n(ttfb.p95)}ms load=${n(load.p50)}/${n(load.p95)}ms) lcp(p95=${n(lcp.p95)}ms) inp(p95=${n(inp.p95)}ms) longTasks=${n(lt.count)}(max=${n(lt.maxDurationMs)}ms) sseDisc=${n(sse.count)}(reconnP95=${n(sse.reconnectMs?.p95)}ms) errors=${n(errs.total)}`,
  ];
  const routes = Array.isArray(rum.apiByRoute?.routes) ? (rum.apiByRoute.routes as unknown[]).filter(isObj).slice(0, 3) : [];
  if (routes.length > 0) {
    const items = routes.map(
      (r) => `${cleanStr(r.route, '_other')}(n=${n(r.count)} cli=${n(r.clientP50Ms)}/${n(r.clientP95Ms)}ms srv=${n(r.serverTotalP50Ms)}/${n(r.serverTotalP95Ms)}ms net=${n(r.networkOverheadP50Ms)}/${n(r.networkOverheadP95Ms)}ms)`,
    );
    lines.push(`  api_top: ${items.join(', ')}`);
  }
  const ux = isObj(rum.ux) ? (rum.ux as Record<string, any>) : null;
  if (ux) {
    const uxParts: string[] = [];
    for (const [label, hist] of [
      ['artifact.open', ux.artifactOpenMs],
      ['issue.switch', ux.issueSwitchMs],
      ['bootstrap', ux.bootstrapMs],
    ] as const) {
      if (isObj(hist) && n(hist.count) > 0) {
        uxParts.push(`${label}(n=${n(hist.count)} p50=${n(hist.p50)}/p95=${n(hist.p95)}ms max=${n(hist.maxMs)}ms)`);
      }
    }
    if (uxParts.length > 0) {
      const slowCount = Array.isArray(ux.recentSlow) ? ux.recentSlow.length : 0;
      lines.push(`  ux: ${uxParts.join(', ')}${slowCount > 0 ? ` slow=${slowCount}` : ''}`);
    }
  }
  const topErrs = Array.isArray(errs.top) ? (errs.top as unknown[]).filter(isObj).slice(0, 2) : [];
  if (topErrs.length > 0) {
    lines.push(`  err_top: ${topErrs.map((e) => `${cleanStr(e.fingerprint, 'unknown')}(${n(e.count)})`).join(', ')}`);
  }
  return lines.map((line) => line.replace(/[\r\n]+/g, ' '));
}

function extractOverflowNoteIds(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const obj = raw as Record<string, unknown>;
  if (obj.truncated !== true || !Array.isArray(obj.droppedNoteIds)) return [];
  return obj.droppedNoteIds
    .map((id) => String(id ?? '').replace(/[\r\n\t,\s]+/g, '').trim())
    .filter(Boolean);
}

export function formatPinnedMemoryBudgetLines(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const obj = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
  const cleanStr = (v: unknown, fallback: string) =>
    String(v ?? fallback).replace(/[\r\n\t]+/g, ' ').trim() || fallback;

  const entries: Array<Record<string, unknown>> = Array.isArray(obj.overflowActors) && obj.overflowActors.length > 0
    ? (obj.overflowActors as unknown[]).filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object' && !Array.isArray(e))
    : [obj];

  const lines: string[] = [];
  for (const entry of entries) {
    const droppedIds = extractOverflowNoteIds(entry);
    if (droppedIds.length === 0) continue;
    const actorId = cleanStr(entry.actorId, 'root');
    const usedChars = n(entry.usedChars);
    const keptChars = n(entry.keptChars);
    const maxChars = n(entry.maxChars) || 16_000;
    const totalNotes = n(entry.totalNotes);
    const maxNotes = n(entry.maxNotes) || 50;
    const countPrefix =
      entry.truncationReason === 'count_limit' ? `${totalNotes}/${maxNotes} notes, ` : '';
    lines.push(
      `pinned_memory(${actorId}): ${countPrefix}${usedChars}/${maxChars} chars (${keptChars} kept, ${droppedIds.length} omitted) pinned_overflow=${droppedIds.join(',')}`,
    );
  }
  return lines.map((line) => line.replace(/[\r\n]+/g, ' '));
}

export function formatTurnTelemetryLines(raw: unknown, pinnedMemoryBudget?: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const tel = raw as Record<string, any>;
  const w1 = tel.window1h && typeof tel.window1h === 'object' ? tel.window1h : null;
  const w24 = tel.window24h && typeof tel.window24h === 'object' ? tel.window24h : null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const fmtMs = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v)}` : '-');
  const fmtPct = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 1000) / 10}%` : '0%');
  const cleanStr = (v: unknown, fallback: string) => String(v ?? fallback).replace(/[\r\n]+/g, ' ').trim() || fallback;
  const count24 = n(w24?.turnCount);
  const count1 = n(w1?.turnCount);
  if (count24 <= 0 && count1 <= 0) return [];

  const primary = count24 > 0 ? w24 : w1;
  const winLabel = count24 > 0 ? '24h' : '1h';
  const lat = primary?.latencyMs ?? {};
  const tok = primary?.tokens ?? {};
  const roles = tok.byRole ?? {};
  const f1 = w1?.faults ?? {};
  const f24 = w24?.faults ?? {};

  const lines: string[] = [
    `turn_telemetry(${winLabel}): turns=${n(primary?.turnCount)} wall=${fmtMs(lat.turnWallMs?.p50)}/${fmtMs(lat.turnWallMs?.p95)}ms ttft=${fmtMs(lat.llmTtftMs?.p50)}/${fmtMs(lat.llmTtftMs?.p95)}ms spawn(p95)=${fmtMs(lat.harnessSpawnMs?.p95)}ms tool(p95)=${fmtMs(lat.toolExecMs?.p95)}ms wait(p95)=${fmtMs(lat.inboxQueueWaitMs?.p95)}ms`,
    `  tokens(${winLabel}): in=${n(tok.input)} cacheRead=${n(tok.cacheRead)}(hit=${fmtPct(tok.weightedCacheHitRate)}) out=${n(tok.output)} roles(root=${n(roles.root?.turnCount)} proj=${n(roles.project?.turnCount)} del=${n(roles.delegate?.turnCount)})`,
  ];

  const primaryFaults = primary?.faults ?? f24;
  const errEntries =
    primaryFaults.byErrorCode && typeof primaryFaults.byErrorCode === 'object' && !Array.isArray(primaryFaults.byErrorCode)
      ? Object.entries(primaryFaults.byErrorCode as Record<string, unknown>)
          .filter(([, c]) => typeof c === 'number' && Number.isFinite(c) && c > 0)
          .slice(0, 3)
          .map(([k, c]) => `${cleanStr(k, 'unknown')}(${n(c)})`)
      : [];
  const hasFaultsOrTrunc =
    n(f1.nonZeroExitCount) > 0 ||
    n(f24.nonZeroExitCount) > 0 ||
    n(f1.alreadyActiveCount) > 0 ||
    n(f24.alreadyActiveCount) > 0 ||
    n(f1.timeoutCount) > 0 ||
    n(f24.timeoutCount) > 0 ||
    n(w1?.promptTruncationCount) > 0 ||
    n(w24?.promptTruncationCount) > 0 ||
    errEntries.length > 0;
  if (hasFaultsOrTrunc) {
    const trunc1 = n(w1?.promptTruncationCount);
    const trunc24 = n(w24?.promptTruncationCount);
    const overflowIds =
      trunc1 > 0 || trunc24 > 0 ? extractOverflowNoteIds(pinnedMemoryBudget) : [];
    const overflowSuffix =
      overflowIds.length > 0 ? ` pinned_overflow=${overflowIds.join(',')}` : '';
    lines.push(
      `  faults(1h/24h): nonZero=${n(f1.nonZeroExitCount)}/${n(f24.nonZeroExitCount)}(${fmtPct(f1.nonZeroExitRate)}/${fmtPct(f24.nonZeroExitRate)}) alreadyActive=${n(f1.alreadyActiveCount)}/${n(f24.alreadyActiveCount)} timeout=${n(f1.timeoutCount)}/${n(f24.timeoutCount)} trunc=${trunc1}/${trunc24}${errEntries.length > 0 ? ` top=${errEntries.join(',')}` : ''}${overflowSuffix}`,
    );
  }
  return lines.map((line) => line.replace(/[\r\n]+/g, ' '));
}

function metricObject(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

function metricNumber(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
}

function metricReason(raw: unknown): string {
  return typeof raw === 'string' && /^[a-z_]{1,32}$/.test(raw) ? raw : 'unknown';
}

export function formatConnectionExperienceLines(connectionsRaw: unknown, experienceRaw: unknown): string[] {
  const connections = metricObject(connectionsRaw);
  const experience = metricObject(experienceRaw);
  const lines: string[] = [];
  const n = metricNumber;
  const transport = (label: string, raw: unknown) => {
    if (!raw) return `${label}(unavailable)`;
    const stats = metricObject(raw);
    const gaps = metricObject(stats.reconnectGaps);
    const last = metricObject(stats.lastDisconnect);
    const counts = metricObject(stats.reasons);
    const reasons = Object.keys(counts).filter(key => n(counts[key])).map(key => `${metricReason(key)}=${n(counts[key])}`);
    return `${label}(active=${n(stats.active)} disconnects=${n(stats.totalDisconnects)} rejected=${n(stats.rejected)}` +
      ` gap<5s=${n(gaps.silent_under_5s)} gap>=5s=${n(gaps.visible_over_5s)}` +
      (reasons.length ? ` reasons(${reasons.join(',')})` : '') +
      (last.at ? ` last=${metricReason(last.reason)}@${n(last.at)}` : '') + ')';
  };
  if (connections.sse || connections.nodeWs) {
    lines.push(`connections: ${transport('sse', connections.sse)} ${transport('nodeWs', connections.nodeWs)}`);
  }
  const incident = (key: string) => {
    const data = metricObject(experience[key]);
    return data.cause ? ` ${key}=${metricReason(data.cause)} server=${metricReason(metricObject(data.server).reason)}` : '';
  };
  if (experience.visibleBanners !== undefined) {
    lines.push(`client_experience: banners=${n(experience.visibleBanners)} uiErrors=${n(experience.uiErrors)}` +
      ` slowBootstrap=${n(experience.slowBootstrap)} slowSync=${n(experience.slowSync)}` +
      incident('lastBanner') + incident('lastDisconnect'));
  }
  return lines;
}

export function formatTurnPhaseLines(raw: unknown): string[] {
  const value = metricObject(raw);
  const lines: string[] = [];
  const n = metricNumber;
  for (const [label, source] of [['1h', value.window1h], ['lifetime', value.lifetime]] as const) {
    const group = metricObject(source);
    const count = n(metricObject(group.totalMs).count);
    if (!count) continue;
    const phases = ['queueWait', 'harnessSpawn', 'llmTtft', 'toolExec', 'total'].map(name => {
      const phase = metricObject(group[name + 'Ms']);
      return name + '=' + (n(phase.count) ? `${n(phase.p50)}/${n(phase.p95)}/${n(phase.max)}ms` : 'n/a');
    });
    lines.push(`turn_phases(${label}): n=${count} p50/p95/max ${phases.join(' ')}`);
  }
  if (lines.length && Array.isArray(value.recent)) {
    const latest = metricObject(value.recent[0]);
    lines[0] += ` slowOrRetry=${value.recent.length}` +
      (latest.outcome ? ` last=${metricReason(latest.outcome)}` : '') +
      (latest.retryReason ? ` reason=${metricReason(latest.retryReason)}` : '');
  }
  return lines;
}

function formatCompactBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${bytes}B`;
}

export function formatSelfAuditLines(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const audit = raw as Record<string, any>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const clean = (v: unknown, fallback = ''): string =>
    String(v ?? fallback).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim() || fallback;
  const lines: string[] = [];

  const checks = Array.isArray(audit.invariants?.checks)
    ? (audit.invariants.checks as unknown[]).filter(isObj)
    : [];
  if (checks.length > 0) {
    const violated = checks.filter((c) => c.status === 'violation');
    const okCount = checks.filter((c) => c.status === 'ok').length;
    const skippedCount = checks.filter((c) => c.status === 'skipped').length;
    if (violated.length === 0) {
      const skipSuffix = skippedCount > 0 ? `, skipped=${skippedCount}` : '';
      lines.push(`invariants: OK (${okCount}/${checks.length}${skipSuffix})`);
    } else {
      const details = violated.map((c) => {
        const law = clean(c.law, 'unknown');
        const summary = clean(c.summary);
        const brief = summary.length > 80 ? `${summary.slice(0, 77)}...` : summary;
        return brief ? `${law}(${brief})` : `${law}(${n(c.count)})`;
      });
      lines.push(`invariants: VIOLATION (${details.join('; ')})`);
    }
  }

  const friction = isObj(audit.frictionDigest) ? (audit.frictionDigest as Record<string, any>) : null;
  if (friction) {
    const ctxClusters = Array.isArray(friction.ctxErrorClusters)
      ? (friction.ctxErrorClusters as unknown[]).filter(isObj)
      : [];
    const toolClusters = Array.isArray(friction.toolErrorClusters)
      ? (friction.toolErrorClusters as unknown[]).filter(isObj)
      : [];
    const ctxErrCount = ctxClusters.reduce((acc, c) => acc + n(c.count), 0);
    const toolErrCount = toolClusters.reduce((acc, c) => acc + n(c.count), 0);
    const sqlTotal = n(friction.ctxSql?.totalCalls);
    const sqlErr = n(friction.ctxSql?.errorCalls);
    const bloat = isObj(friction.contextBloat) ? (friction.contextBloat as Record<string, any>) : {};
    const dbHealth = isObj(audit.dbHealth) ? (audit.dbHealth as Record<string, unknown>) : null;

    const bloatParts: string[] = [];
    const highCompacts = Array.isArray(bloat.highCompacts) ? bloat.highCompacts.length : 0;
    const largeViews = Array.isArray(bloat.largeActiveViews) ? bloat.largeActiveViews.length : 0;
    const oversizedMeta = Array.isArray(bloat.oversizedMeta) ? bloat.oversizedMeta.length : 0;
    const metaGt32k = dbHealth ? n(dbHealth.oversizedMetaRowsGt32k) : 0;
    const activeViewsGt100k = dbHealth ? n(dbHealth.activeViewsGt100k) : 0;
    if (highCompacts > 0) bloatParts.push(`compacts=${highCompacts}`);
    if (largeViews > 0) bloatParts.push(`views>100k=${largeViews}`);
    else if (activeViewsGt100k > 0) bloatParts.push(`views>100k=${activeViewsGt100k}`);
    if (oversizedMeta > 0) bloatParts.push(`meta>100KB=${oversizedMeta}`);
    else if (metaGt32k > 0) bloatParts.push(`meta>32KB=${metaGt32k}`);
    const bloatSummary = bloatParts.length > 0 ? bloatParts.join(',') : 'none';
    const walPart =
      dbHealth && typeof dbHealth.walBytes === 'number' && Number.isFinite(dbHealth.walBytes)
        ? ` wal=${formatCompactBytes(dbHealth.walBytes)}`
        : '';
    lines.push(
      `friction(7d): ctx_errors=${ctxErrCount} sql_workarounds=${sqlTotal}(err=${sqlErr}) tool_failures=${toolErrCount} bloat=${bloatSummary}${walPart}`,
    );
  }

  return lines.map((line) => line.replace(/[\r\n]+/g, ' '));
}

export function formatNodeDispatchLine(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const nd = raw as Record<string, unknown>;
  if (typeof nd.mode !== 'string') return null;
  const mode = nd.mode.replace(/[\r\n\t]+/g, ' ').trim();
  if (!mode) return null;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return `  node_dispatch: mode=${mode} running=${Boolean(nd.running)} dispatched=${n(nd.dispatchedCount)} inFlight=${n(nd.inFlightCount)} failed=${n(nd.failedDispatchCount)} backoff=${n(nd.backedOffActors)}`;
}

export interface DiagHumanReportInput {
  report: Parameters<typeof formatDiagnosticsSummary>[0];
  asSummary: boolean;
  baselineDiag: unknown;
  gateway: DiagGatewaySnapshot | null;
  gatewayHealth: { state: GatewayHealthzState; statusLabel: string } | null;
  kernel: KernelDiagnosticsSnapshot;
  selfAudit?: Record<string, unknown>;
  pinnedMemoryBudget?: unknown;
}

export function formatDiagHumanReport(input: DiagHumanReportInput): string {
  const { report, asSummary, baselineDiag, gateway, gatewayHealth, kernel, selfAudit, pinnedMemoryBudget } = input;
  let baseHumanText = asSummary
    ? buildObservabilityPullSummary(report, baselineDiag)
    : formatDiagnosticsSummary(report);
  if (asSummary && gateway?.available && !gateway.data && gatewayHealth) {
    const httpStatus = gateway.status ?? 200;
    let summaryLine: string | null = null;
    if (gateway.diagnosticsAuthRequired) {
      if (gatewayHealth.state === 'degraded') {
        summaryLine = `gateway /api/*: DEGRADED (healthz ${httpStatus} status=${gatewayHealth.statusLabel}; detailed diagnostics require coordinator auth)`;
      } else if (gatewayHealth.state === 'unknown') {
        const detail = gateway.health ? `unrecognized /healthz ${httpStatus}` : `non-JSON /healthz ${httpStatus}`;
        summaryLine = `gateway /api/*: UNKNOWN (${detail}; health=unknown; detailed diagnostics require coordinator auth)`;
      } else {
        summaryLine = `gateway /api/*: auth required (healthz ${httpStatus}; detailed diagnostics require coordinator auth)`;
      }
    } else if (gatewayHealth.state === 'degraded') {
      summaryLine = `gateway /api/*: DEGRADED (via ${gateway.fallback ?? 'healthz'} status=${gatewayHealth.statusLabel})`;
    } else if (gatewayHealth.state === 'unknown') {
      summaryLine = `gateway /api/*: UNKNOWN (via ${gateway.fallback ?? 'healthz'} health=unknown)`;
    } else {
      summaryLine = `gateway /api/*: ok (via ${gateway.fallback ?? 'healthz'} ${httpStatus}; detailed diagnostics unavailable)`;
    }
    if (summaryLine) {
      baseHumanText = baseHumanText.replace(/^gateway \/api\/\*: unavailable$/m, summaryLine);
    }
  }
  const gwData = gateway?.data as Record<string, unknown> | undefined;
  const nodeDispatchLine = formatNodeDispatchLine(gwData?.nodeDispatch);
  if (!asSummary && nodeDispatchLine) {
    const lines = baseHumanText.split('\n');
    const gwIdx = lines.findIndex((line) => line.startsWith('gateway: '));
    if (gwIdx !== -1) {
      let insertAt = gwIdx + 1;
      while (insertAt < lines.length && lines[insertAt]!.startsWith('  ')) insertAt += 1;
      lines.splice(insertAt, 0, nodeDispatchLine);
      baseHumanText = lines.join('\n');
    } else {
      baseHumanText = `${baseHumanText}\n${nodeDispatchLine}`;
    }
  }
  const rumLines = formatConsoleRumLines(gwData?.consoleRum)
    .map((line) => line.replace(/[\r\n]+/g, ' '));
  const turnTelemetryLines = formatTurnTelemetryLines(gwData?.turn_telemetry, pinnedMemoryBudget)
    .map((line) => line.replace(/[\r\n]+/g, ' '));
  const pinnedMemoryLines = formatPinnedMemoryBudgetLines(pinnedMemoryBudget);
  const connectionLines = formatConnectionExperienceLines(gwData?.connections, gwData?.clientExperience);
  const kernelMetrics = kernel.metrics ?? metricObject(metricObject(gwData?.kernel).metrics);
  const turnPhaseLines = formatTurnPhaseLines(kernelMetrics.turnPhases);
  const lock = metricObject(kernelMetrics.writeLock);
  if (lock.count) {
    turnPhaseLines.push(`sqlite_begin: n=${metricNumber(lock.count)} p95=${metricNumber(lock.p95)}ms` +
      ` max=${metricNumber(lock.maxMs)}ms busy=${metricNumber(lock.busyErrors)}`);
  }
  const selfAuditLines = formatSelfAuditLines(selfAudit)
    .map((line) => line.replace(/[\r\n]+/g, ' '));
  const extraLines = [...connectionLines, ...turnPhaseLines, ...rumLines, ...turnTelemetryLines, ...pinnedMemoryLines, ...selfAuditLines];
  return extraLines.length > 0
    ? (asSummary
        ? [...baseHumanText.split('\n'), ...extraLines].slice(0, 30).join('\n')
        : `${baseHumanText}\n${extraLines.join('\n')}`)
    : baseHumanText;
}
