import fs from 'node:fs';
import {
  RELEASE_CANARY_ACTOR_ID,
  parseActorWorkspaceBindingJson,
} from '../../../../platform/src/index.ts';
import {
  formatWorkspaceCompactTag,
  queryActorObservationsBatch,
  queryPsActorsSnapshot,
  type ActorThreeAxisObservation,
  type RunningRetry,
  type PendingInboxRow,
  type PsActorsSnapshot,
  type WorkspaceGitProbeResult,
} from '../../../../store/src/index.ts';
import {
  assertAllowedFlags,
  getBoolFlag,
  parseCliArgs,
  parsePositiveLimitFlag,
  requireCsvFlagValues,
  requireOptionalStringFlag,
  stripLongFlags,
  withKernelClient,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
  type ParsedCliArgs,
} from '../env.ts';
import { parseSinceCutoffMs } from './context-log.ts';
import {
  buildPipelineScoreboard,
  formatPipelineScoreboardText,
  formatRunningRetry,
} from './work-ps-pipeline.ts';
export { cmdWait, cmdWaitList, normalizeWaitSpecArg } from './wait-list.ts';
export {
  parseDelegateNativeFlags,
  parseWorktreeCommandArgs,
  resolveDelegateCliAndGoal,
} from './work-args.ts';

const PS_FLAGS = new Set([
  'help', 'json', 'all', 'full', 'project', 'parent', 'grep', 'since', 'status', 'kind', 'limit', 'page',
  'timers', 'waits', 'bg', 'pipeline',
]);
const PS_PIPELINE_FLAGS = new Set(['help', 'json', 'pipeline', 'parent', 'limit']);
const PS_ALL_DEFAULT_LIMIT = 100;
const VALID_PS_STATUSES = ['running', 'idle', 'held', 'closed', 'killed', 'exited'] as const;
const VALID_PS_STATUS_SET = new Set<string>(VALID_PS_STATUSES);
const VALID_PS_KINDS = ['root', 'worker'] as const;
const VALID_PS_KIND_SET = new Set<string>(VALID_PS_KINDS);
const PS_DEFAULT_RECENT_IDLE_WINDOW_MS = 2 * 3600_000;
const PS_DEFAULT_RECENT_HELD_WINDOW_MS = 24 * 3600_000;
const PS_USAGE =
  'ctx ps [--all] [--full] [--project ID] [--parent ID] [--grep TEXT] [--since DUR|ISO] [--status CSV] [--kind CSV] [--limit N] [--page N] [--timers [--waits] | --waits | --bg | --pipeline] [--json]';
const PS_PIPELINE_USAGE = 'Usage: ctx ps --pipeline [--parent ID] [--limit N] [--json]';

function parseValidatedCsvFlag(
  parsed: ParsedCliArgs,
  flagName: 'status' | 'kind',
  validSet: ReadonlySet<string>,
  validList: readonly string[],
): string[] {
  const parts = requireCsvFlagValues(parsed, [flagName], `--${flagName}`, {
    missingMessage: `Invalid --${flagName} value: expected comma-separated list of ${validList.join('|')}. Example: ${PS_USAGE}`,
    emptyMessage: (raw) =>
      `Invalid --${flagName} value ${JSON.stringify(raw)}: expected ${validList.join('|')}. Example: ${PS_USAGE}`,
  });
  if (!parts) return [];
  const values: string[] = [];
  for (const part of parts) {
    const normalized = part.toLowerCase();
    if (!validSet.has(normalized)) {
      throw new Error(
        `Invalid --${flagName} value ${JSON.stringify(part)}: expected ${validList.join('|')}. Example: ${PS_USAGE}`,
      );
    }
    if (!values.includes(normalized)) values.push(normalized);
  }
  return values;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function formatHeldDuration(durationMs: number): string {
  const sec = Math.max(0, Math.floor(durationMs / 1_000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  const remMin = min % 60;
  if (hours < 24) return hours < 10 && remMin > 0 ? `${hours}h${remMin}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

function formatRunningTags(a: Record<string, unknown>, nowMs = Date.now()): string[] {
  if (String(a.status ?? '') !== 'running') return [];
  const liveness = a.liveness as ActorThreeAxisObservation['liveness'] | undefined;
  if (!liveness) return [];
  const tags: string[] = [];
  if (typeof liveness.activeTurnStartedAt === 'number' && Number.isFinite(liveness.activeTurnStartedAt)) {
    tags.push(`run=${formatHeldDuration(Math.max(0, nowMs - liveness.activeTurnStartedAt))}`);
  }
  if (typeof liveness.lastTurnActivityAt === 'number' && Number.isFinite(liveness.lastTurnActivityAt)) {
    const quietMs = Math.max(0, nowMs - liveness.lastTurnActivityAt);
    if (quietMs >= 60_000) tags.push(`quiet=${formatHeldDuration(quietMs)}`);
  }
  return tags;
}

function formatHeldExtraTags(a: Record<string, unknown>): string[] {
  if (String(a.status ?? '') !== 'held') return [];
  const tags: string[] = [];
  if (typeof a.held_for_ms === 'number' && Number.isFinite(a.held_for_ms)) {
    tags.push(`held=${formatHeldDuration(a.held_for_ms)}`);
  }
  const rawReason = typeof a.hold_reason === 'string' && a.hold_reason.trim().length > 0
    ? a.hold_reason.trim()
    : 'unknown';
  tags.push(`reason=${rawReason}`);
  const pendingInbox = Number(a.pending_inbox_count ?? 0);
  if (pendingInbox > 0) {
    tags.push(`inbox=${pendingInbox}`);
  }
  if (a.work_dir_missing === true) {
    tags.push('work_dir=missing');
  }
  return tags;
}

function isStaleCircuitBreakerHeldWorker(
  a: Record<string, unknown>,
  recentCircuitBreakerCutoff: number,
): boolean {
  if (String(a.kind ?? '') !== 'worker') return false;
  const holdReason =
    typeof a.hold_reason === 'string' && a.hold_reason.trim().length > 0
      ? a.hold_reason.trim()
      : null;
  return holdReason === 'circuit_breaker' && Number(a.updated_at ?? 0) < recentCircuitBreakerCutoff;
}

function shouldShowHeldActorInDefaultPs(
  a: Record<string, unknown>,
  recentHeldCutoff: number,
  recentCircuitBreakerCutoff: number,
  pendingInboxCount: number,
): boolean {
  const kind = String(a.kind ?? '');
  if (kind === 'root') return true;
  const holdReason =
    typeof a.hold_reason === 'string' && a.hold_reason.trim().length > 0
      ? a.hold_reason.trim()
      : null;
  const hasStatusLine = typeof a.status_line === 'string' && a.status_line.trim().length > 0;
  const workDirMissing = a.work_dir_missing === true;
  // Stale (>2h) circuit-broken workers collapse into a compact footer count in default `ctx ps`
  // so long-stranded provider/auth holds do not permanently crowd the active worker table.
  if (isStaleCircuitBreakerHeldWorker(a, recentCircuitBreakerCutoff)) {
    return false;
  }
  // Workers in `held` state are shown by default whenever they are recent, carry pending inbox,
  // point to a missing work_dir, carry a status_line, or were held by non-user/unclassified reasons.
  return (
    Number(a.updated_at ?? 0) >= recentHeldCutoff ||
    pendingInboxCount > 0 ||
    workDirMissing ||
    holdReason !== 'user' ||
    hasStatusLine
  );
}

function formatActorIssueTag(a: Record<string, unknown>): string | null {
  const issueIds = Array.isArray(a.issue_ids)
    ? a.issue_ids.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
    : [];
  if (issueIds.length > 0) return `issue=${issueIds.join(',')}`;
  const single = typeof a.issue_id === 'string' && a.issue_id.trim().length > 0 ? a.issue_id.trim() : null;
  return single ? `issue=${single}` : null;
}

function formatPsActorLine(a: Record<string, unknown>, showFull: boolean): string {
  const liveness = a.liveness as ActorThreeAxisObservation['liveness'] | undefined;
  const ctxObs = a.context as ActorThreeAxisObservation['context'] | undefined;
  const wsObs = a.workspaceState as ActorThreeAxisObservation['workspaceState'] | undefined;
  const statusTags = formatHeldExtraTags(a);
  const runningTags = formatRunningTags(a);
  if (a.retry) statusTags.push(formatRunningRetry(a.retry as RunningRetry, Date.now()));
  const issueTag = formatActorIssueTag(a);
  if (showFull) {
    const statusNote = a.status_line ? `\tstatus_line=${a.status_line}` : '';
    const axesParts: string[] = [...(issueTag ? [issueTag] : []), ...statusTags, ...runningTags];
    if (liveness) {
      const sessTag = liveness.sessionResumable ? '(resumable)' : '';
      axesParts.push(`proc=${liveness.processState}${sessTag}`);
    }
    if (ctxObs) {
      axesParts.push(`ctx=${ctxObs.ctx}(g${ctxObs.contextGeneration})`);
    }
    if (wsObs) {
      axesParts.push(`ws=${formatWorkspaceCompactTag(wsObs)}`);
    }
    const axesSuffix = axesParts.length > 0 ? `\t${axesParts.join('\t')}` : '';
    return `${a.id}\t${a.kind}\t${a.status}\t${a.path}\tmodel=${a.model ?? '-'}\twork_dir=${a.work_dir ?? '-'}${axesSuffix}${statusNote}`;
  }
  const extra: string[] = [];
  if (a.name && a.name !== a.id) extra.push(String(a.name));
  if (issueTag) extra.push(issueTag);
  if (a.parent_id) extra.push(`parent=${a.parent_id}`);
  if (a.project_id && a.project_id !== a.parent_id && a.project_id !== a.id) extra.push(`proj=${a.project_id}`);
  const spent = Number(a.spent_cents ?? 0);
  const budget = Number(a.budget_cents ?? -1);
  if (budget >= 0) extra.push(`${spent}/${budget}c`);
  else if (spent > 0) extra.push(`${spent}c`);
  if (ctxObs && (ctxObs.used !== null || ctxObs.contextGeneration > 0)) {
    extra.push(`ctx=${ctxObs.ctx}(g${ctxObs.contextGeneration})`);
  }
  if (
    liveness &&
    liveness.processState !== 'running' &&
    liveness.processState !== 'closed' &&
    liveness.sessionResumable
  ) {
    extra.push('session=resumable');
  }
  if (wsObs && wsObs.kind === 'worktree') {
    const dirtyTag =
      wsObs.gitStatus === 'dirty' && wsObs.dirtyFiles !== null && wsObs.dirtyFiles > 0
        ? `dirty:${wsObs.dirtyFiles}`
        : wsObs.gitStatus;
    extra.push(`wt=${wsObs.branch ?? 'detached'}(${dirtyTag})`);
  }
  extra.push(...statusTags);
  extra.push(...runningTags);
  if (a.status_line) extra.push(`note=${String(a.status_line)}`);
  return `${a.id}\t${a.kind}\t${a.status}${extra.length > 0 ? `\t${extra.join('\t')}` : ''}`;
}

function parseRequiredStringFlag(parsed: ParsedCliArgs, flagName: string, usage: string): string | undefined {
  if (!parsed.flags.has(flagName)) return undefined;
  const raw = parsed.flags.get(flagName);
  const val = typeof raw === 'string' ? raw.trim() : '';
  if (parsed.danglingFlags?.has(flagName) || !val) {
    throw new Error(`Missing value for --${flagName}. Example: ${usage}`);
  }
  return val;
}

function matchesPsGrep(a: Record<string, unknown>, needleLower: string): boolean {
  for (const key of ['id', 'name', 'status_line', 'hold_reason', 'model', 'work_dir'] as const) {
    const val = a[key];
    if (typeof val === 'string' && val.toLowerCase().includes(needleLower)) return true;
  }
  return false;
}

export async function cmdPs(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, {
    booleanFlags: ['all', 'full', 'timers', 'waits', 'bg', 'pipeline'],
  });
  const wantTimers = getBoolFlag(parsed, 'timers');
  const wantWaits = getBoolFlag(parsed, 'waits');
  const wantBg = getBoolFlag(parsed, 'bg');
  const wantPipeline = getBoolFlag(parsed, 'pipeline');
  if (getBoolFlag(parsed, 'help')) {
    if (wantPipeline && !wantTimers && !wantWaits && !wantBg) {
      process.stdout.write(`${PS_PIPELINE_USAGE}\n`);
      return 0;
    }
    if (wantTimers && !wantPipeline && !wantBg) {
      const rest = stripLongFlags(argv, ['timers', 'waits', 'bg']);
      const { cmdTimers } = await import('./inbox.ts');
      return cmdTimers(rest, ctxEnv);
    }
    if (wantWaits && !wantTimers && !wantPipeline && !wantBg) {
      const rest = stripLongFlags(argv, ['timers', 'waits', 'bg']);
      const { cmdWaitList } = await import('./wait-list.ts');
      return cmdWaitList(rest, ctxEnv);
    }
    if (wantBg && !wantTimers && !wantWaits && !wantPipeline) {
      const rest = stripLongFlags(argv, ['timers', 'waits', 'bg']);
      const { cmdBgList } = await import('./wait-list.ts');
      return cmdBgList(rest, ctxEnv);
    }
    process.stdout.write(`Usage: ${PS_USAGE}\n`);
    return 0;
  }
  if (wantPipeline && (wantTimers || wantWaits || wantBg)) {
    throw new Error(`Cannot combine --pipeline with --timers, --waits, or --bg. Example: ${PS_USAGE}`);
  }
  if (wantBg && (wantTimers || wantWaits)) {
    throw new Error(`Cannot combine --bg with --timers or --waits. Example: ${PS_USAGE}`);
  }
  if (wantPipeline) {
    assertAllowedFlags(parsed, PS_PIPELINE_FLAGS, 'ctx ps --pipeline', PS_USAGE);
    if (parsed.positionals.length > 0) {
      throw new Error(
        `Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx ps --pipeline". Example: ${PS_USAGE}`,
      );
    }
    const asJson = getBoolFlag(parsed, 'json');
    const parentFilter = parseRequiredStringFlag(parsed, 'parent', PS_USAGE);
    const limit = parsePositiveLimitFlag(parsed, 'limit', {
      missingMessage: `Invalid --limit value: missing value for --limit. Expected positive integer >= 1. Example: ${PS_USAGE}`,
    });
    const board = await buildPipelineScoreboard(ctxEnv, {
      ...(parentFilter ? { parentFilter } : {}),
      ...(limit !== undefined ? { readyLimit: limit } : {}),
    });
    writeOutput(board, asJson, formatPipelineScoreboardText(board));
    return 0;
  }
  if (wantTimers) {
    const rest = stripLongFlags(argv, ['timers', 'waits', 'bg']);
    const { cmdTimers } = await import('./inbox.ts');
    return cmdTimers(rest, ctxEnv);
  }
  if (wantWaits) {
    const rest = stripLongFlags(argv, ['timers', 'waits', 'bg']);
    const { cmdWaitList } = await import('./wait-list.ts');
    return cmdWaitList(rest, ctxEnv);
  }
  if (wantBg) {
    const rest = stripLongFlags(argv, ['timers', 'waits', 'bg']);
    const { cmdBgList } = await import('./wait-list.ts');
    return cmdBgList(rest, ctxEnv);
  }
  assertAllowedFlags(parsed, PS_FLAGS, 'ctx ps', `Example: ${PS_USAGE}`, { inline: true });
  if (parsed.positionals.length > 0) {
    throw new Error(`Unexpected argument ${JSON.stringify(parsed.positionals[0])} for "ctx ps". Example: ${PS_USAGE}`);
  }
  const asJson = getBoolFlag(parsed, 'json');
  const showAll = getBoolFlag(parsed, 'all');
  const showFull = getBoolFlag(parsed, 'full');
  const projectFilter = parseRequiredStringFlag(parsed, 'project', PS_USAGE);
  const parentFilter = parseRequiredStringFlag(parsed, 'parent', PS_USAGE);
  const grepFilter = parseRequiredStringFlag(parsed, 'grep', PS_USAGE);
  const grepLower = grepFilter?.toLowerCase();
  const rawSince = parseRequiredStringFlag(parsed, 'since', PS_USAGE);
  const sinceCutoffMs = rawSince !== undefined ? parseSinceCutoffMs(rawSince, Date.now()) : undefined;
  const statuses = parseValidatedCsvFlag(parsed, 'status', VALID_PS_STATUS_SET, VALID_PS_STATUSES);
  const kinds = parseValidatedCsvFlag(parsed, 'kind', VALID_PS_KIND_SET, VALID_PS_KINDS);
  const limit = parsePositiveLimitFlag(parsed, 'limit', {
    missingMessage: `Invalid --limit value: missing value for --limit. Expected positive integer >= 1. Example: ${PS_USAGE}`,
  });
  const rawPage = parsePositiveLimitFlag(parsed, 'page', {
    missingMessage: `Invalid --page value: missing value for --page. Expected positive integer >= 1. Example: ${PS_USAGE}`,
  });
  const hasExplicitStatus = statuses.length > 0;
  const hasExplicitKind = kinds.length > 0;
  const hasClientFilters = Boolean(parentFilter || grepLower || sinceCutoffMs !== undefined);
  const effectiveLimit = limit ?? (showAll || rawPage !== undefined ? PS_ALL_DEFAULT_LIMIT : undefined);
  const page = rawPage ?? 1;
  const offset = effectiveLimit !== undefined && page > 1 ? (page - 1) * effectiveLimit : 0;
  const shouldCollapse =
    !asJson &&
    !showAll &&
    !showFull &&
    !projectFilter &&
    !hasClientFilters &&
    !hasExplicitStatus &&
    !hasExplicitKind &&
    limit === undefined &&
    rawPage === undefined;

  const queryLimit = hasClientFilters
    ? undefined
    : !showAll && effectiveLimit !== undefined
      ? effectiveLimit + 1
      : effectiveLimit;
  const psFilter = {
    showAll,
    showFull,
    ...(projectFilter ? { projectFilter } : {}),
    ...(hasExplicitStatus ? { statuses } : {}),
    ...(hasExplicitKind ? { kinds } : {}),
    ...(queryLimit !== undefined ? { limit: queryLimit } : {}),
    ...(!hasClientFilters && offset > 0 ? { offset } : {}),
  };

  const selectActors = (snap: PsActorsSnapshot, holdReasonByActor: Map<string, string | null>) => {
    let filtered = snap.actors.map((a) =>
      String(a.status ?? '') === 'held'
        ? { ...a, hold_reason: holdReasonByActor.get(String(a.id)) ?? (a.hold_reason ?? null) }
        : a,
    );
    const canaryDropped = !showAll && filtered.some((a) => a.id === RELEASE_CANARY_ACTOR_ID);
    if (!showAll) {
      filtered = filtered.filter((a) => a.id !== RELEASE_CANARY_ACTOR_ID);
    }
    if (parentFilter) {
      filtered = filtered.filter((a) => String(a.parent_id ?? '') === parentFilter);
    }
    if (grepLower) {
      filtered = filtered.filter((a) => matchesPsGrep(a, grepLower));
    }
    if (sinceCutoffMs !== undefined) {
      filtered = filtered.filter((a) => Number(a.updated_at ?? 0) >= sinceCutoffMs);
    }
    if (hasClientFilters) {
      const total = filtered.length;
      const paged = effectiveLimit !== undefined ? filtered.slice(offset, offset + effectiveLimit) : filtered;
      const hasMore = effectiveLimit !== undefined && offset + paged.length < total;
      return { actors: paged, hasMore, total };
    }
    const sliced = effectiveLimit !== undefined ? filtered.slice(0, effectiveLimit) : filtered;
    const hasMore = effectiveLimit !== undefined
      ? (filtered.length > effectiveLimit || Boolean(snap.hasMore))
      : false;
    const total = snap.total !== undefined
      ? Math.max(sliced.length, snap.total - (canaryDropped ? 1 : 0))
      : undefined;
    return { actors: sliced, hasMore, total };
  };

  const { data, pagination, pendingInboxCounts } = await withReadOnlyDbOrProxy(
    ctxEnv,
    (db) => {
      const snap = queryPsActorsSnapshot(db, psFilter);
      const pendingCounts = new Map<string, number>();
      try {
        const rows = db
          .prepare(`SELECT target_actor_id, COUNT(*) AS cnt FROM inbox WHERE drained_at IS NULL GROUP BY target_actor_id`)
          .all() as Array<{ target_actor_id: string; cnt: number }>;
        for (const r of rows) pendingCounts.set(r.target_actor_id, Number(r.cnt ?? 0));
      } catch {
        // Older/minimal DB without inbox table
      }
      const holdReasonByActor = new Map<string, string | null>();
      try {
        const rows = db
          .prepare(`SELECT id, hold_reason FROM actors WHERE status = 'held'`)
          .all() as Array<{ id: string; hold_reason: string | null }>;
        for (const r of rows) holdReasonByActor.set(r.id, r.hold_reason ?? null);
      } catch {
        // Older/minimal DB without hold_reason column
      }
      const remoteLeaseActors = new Set<string>();
      try {
        const rows = db
          .prepare(
            `SELECT DISTINCT actor_id FROM worktree_leases WHERE status IN ('active', 'waiting_node') AND node_id != 'local'`,
          )
          .all() as Array<{ actor_id: string }>;
        for (const r of rows) remoteLeaseActors.add(r.actor_id);
      } catch {
        // Older/minimal DB without worktree_leases table
      }
      const selected = selectActors(snap, holdReasonByActor);
      const limitedActors = selected.actors;
      const nowMs = Date.now();
      const compactAtOpts = { dbPath: ctxEnv.stateDbPath, cwd: ctxEnv.cwd, env: ctxEnv.rawEnv };
      const gitProbeCache = new Map<string, WorkspaceGitProbeResult>();
      const obsMap = queryActorObservationsBatch(db, limitedActors, {
        nowMs,
        compactAtOpts,
        gitProbeCache,
        maxGitStatusProbes: 8,
      });
      const actors = limitedActors.map((actorRow) => {
        const id = String(actorRow.id);
        const obs = obsMap.get(id)!;
        const parsedWs = parseActorWorkspaceBindingJson(
          typeof actorRow.workspace_json === 'string' ? actorRow.workspace_json : null,
        );
        const isHeld = String(actorRow.status ?? '') === 'held';
        const pendingInboxCount = pendingCounts.get(id) ?? 0;
        const trimmedWorkDir = typeof actorRow.work_dir === 'string' ? actorRow.work_dir.trim() : '';
        const workDirMissing =
          isHeld &&
          trimmedWorkDir.length > 0 &&
          !remoteLeaseActors.has(id) &&
          !isExistingDirectory(trimmedWorkDir);
        return Object.assign({}, actorRow, {
          ...(parsedWs !== null ? { workspace: parsedWs } : {}),
          ...(isHeld
            ? {
                held_for_ms: Math.max(0, nowMs - Number(actorRow.updated_at ?? nowMs)),
                pending_inbox_count: pendingInboxCount,
                work_dir_missing: workDirMissing,
              }
            : {}),
          liveness: obs.liveness,
          context: obs.context,
          workspaceState: obs.workspaceState,
        });
      });
      const includePagination = selected.hasMore || rawPage !== undefined;
      return {
        data: {
          actors,
          ...(includePagination
            ? {
                page,
                ...(effectiveLimit !== undefined ? { limit: effectiveLimit } : {}),
                hasMore: selected.hasMore,
                ...(selected.total !== undefined ? { total: selected.total } : {}),
              }
            : {}),
        },
        pagination: selected,
        pendingInboxCounts: pendingCounts,
      };
    },
    async (client) => {
      const snap = await client.request<PsActorsSnapshot>({ op: 'actor.ps', filter: psFilter });
      const hasHeld = snap.actors.some((a) => String(a.status ?? '') === 'held');
      const [heldList, pendingRows] = await Promise.all([
        hasHeld
          ? client
              .request<{ actors: Array<{ id: string; holdReason?: string | null }> }>({
                op: 'actor.list',
                filter: { status: 'held' },
              })
              .catch(() => null)
          : Promise.resolve(null),
        client
          .request<PendingInboxRow[]>({ op: 'inbox.list', mode: 'pending', showAll: true, limit: 1000 })
          .catch(() => [] as PendingInboxRow[]),
      ]);
      const holdReasonByActor = new Map<string, string | null>();
      for (const a of heldList?.actors ?? []) {
        holdReasonByActor.set(a.id, a.holdReason ?? null);
      }
      const pendingCounts = new Map<string, number>();
      for (const row of pendingRows) {
        pendingCounts.set(row.target_actor_id, (pendingCounts.get(row.target_actor_id) ?? 0) + 1);
      }
      const selected = selectActors(snap, holdReasonByActor);
      const limitedActors = selected.actors;
      const nowMs = Date.now();
      const actors = limitedActors.map((actorRow) => {
        const id = String(actorRow.id);
        const parsedWs = parseActorWorkspaceBindingJson(
          typeof actorRow.workspace_json === 'string' ? actorRow.workspace_json : null,
        );
        const isHeld = String(actorRow.status ?? '') === 'held';
        const pendingInboxCount = pendingCounts.get(id) ?? 0;
        return Object.assign({}, actorRow, {
          ...(parsedWs !== null ? { workspace: parsedWs } : {}),
          ...(isHeld
            ? {
                held_for_ms: Math.max(0, nowMs - Number(actorRow.updated_at ?? nowMs)),
                pending_inbox_count: pendingInboxCount,
                work_dir_missing: false,
              }
            : {}),
        });
      });
      const includePagination = selected.hasMore || rawPage !== undefined;
      return {
        data: {
          actors,
          ...(includePagination
            ? {
                page,
                ...(effectiveLimit !== undefined ? { limit: effectiveLimit } : {}),
                hasMore: selected.hasMore,
                ...(selected.total !== undefined ? { total: selected.total } : {}),
              }
            : {}),
        },
        pagination: selected,
        pendingInboxCounts: pendingCounts,
      };
    },
  );

  if (asJson) {
    writeOutput(data, true);
    return 0;
  }

  let displayActors = data.actors;
  let collapsedHeld = 0;
  let collapsedStaleCircuitBreakerHeld = 0;
  let collapsedStaleIdle = 0;
  if (shouldCollapse) {
    const nowMs = Date.now();
    const recentIdleCutoff = nowMs - PS_DEFAULT_RECENT_IDLE_WINDOW_MS;
    const recentHeldCutoff = nowMs - PS_DEFAULT_RECENT_HELD_WINDOW_MS;
    displayActors = [];
    for (const a of data.actors) {
      const id = String(a.id);
      const status = String(a.status ?? '');
      const kind = String(a.kind ?? '');
      const pendingCount = pendingInboxCounts.get(id) ?? 0;
      if (status === 'running') {
        displayActors.push(a);
      } else if (status === 'held') {
        if (shouldShowHeldActorInDefaultPs(a, recentHeldCutoff, recentIdleCutoff, pendingCount)) {
          displayActors.push(a);
        } else if (isStaleCircuitBreakerHeldWorker(a, recentIdleCutoff)) {
          collapsedStaleCircuitBreakerHeld += 1;
        } else {
          collapsedHeld += 1;
        }
      } else if (kind === 'root') {
        displayActors.push(a);
      } else if (status === 'idle') {
        if (Number(a.updated_at ?? 0) >= recentIdleCutoff || pendingCount > 0) {
          displayActors.push(a);
        } else {
          collapsedStaleIdle += 1;
        }
      } else {
        displayActors.push(a);
      }
    }
  }

  const lines: string[] = [];
  if (
    displayActors.length === 0 &&
    collapsedHeld === 0 &&
    collapsedStaleCircuitBreakerHeld === 0 &&
    collapsedStaleIdle === 0
  ) {
    lines.push('(no actors)');
  } else {
    for (const a of displayActors) {
      lines.push(formatPsActorLine(a, showFull));
    }
  }
  if (collapsedHeld > 0 || collapsedStaleCircuitBreakerHeld > 0 || collapsedStaleIdle > 0) {
    const parts: string[] = [];
    const hintStatuses: string[] = [];
    if (collapsedHeld > 0) {
      parts.push(`+${collapsedHeld} held`);
      hintStatuses.push('held');
    }
    if (collapsedStaleCircuitBreakerHeld > 0) {
      parts.push(`+${collapsedStaleCircuitBreakerHeld} held(circuit_breaker >2h)`);
      if (!hintStatuses.includes('held')) hintStatuses.push('held');
    }
    if (collapsedStaleIdle > 0) {
      parts.push(`+${collapsedStaleIdle} idle workers >2h`);
      hintStatuses.push('idle');
    }
    lines.push(`(${parts.join(', ')} — pass --all or --status ${hintStatuses.join(',')} to list)`);
  }
  if (pagination.hasMore || page > 1) {
    const startIdx = displayActors.length > 0 ? offset + 1 : 0;
    const endIdx = offset + displayActors.length;
    const totalSuffix = pagination.total !== undefined ? ` of ${pagination.total}` : '';
    const nextHint = pagination.hasMore ? ` — pass --page ${page + 1} or --limit N to view more` : '';
    lines.push(`(showing ${startIdx}-${endIdx}${totalSuffix} actors${nextHint})`);
  }
  writeOutput(data, false, lines.join('\n'));
  return 0;
}

const HOLD_USAGE = 'Usage: ctx actor hold <actorId> [--off] [--reason TEXT] [--json]';
const HOLD_FLAGS = new Set(['help', 'json', 'reason']);
const RESUME_USAGE = 'Usage: ctx actor resume <actorId> [--json]';
const RESUME_FLAGS = new Set(['help', 'json']);

export async function cmdHold(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${HOLD_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, HOLD_FLAGS, 'ctx actor hold', HOLD_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  const actorId = parsed.positionals[0];
  if (!actorId) {
    throw new Error(HOLD_USAGE);
  }
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx actor hold".\n${HOLD_USAGE}`);
  }
  const reason = requireOptionalStringFlag(parsed, ['reason'], '--reason');

  const res = await withKernelClient(ctxEnv, (client) =>
    client.request<{ actorId: string; status: string; seq: number }>({
      op: 'actor.hold',
      actorId,
      ...(reason ? { reason } : {}),
    }),
  );

  writeOutput(res, asJson, `held ${res.actorId}`);
  return 0;
}

export async function cmdResume(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${RESUME_USAGE}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, RESUME_FLAGS, 'ctx actor resume', RESUME_USAGE);
  const asJson = getBoolFlag(parsed, 'json');
  const actorId = parsed.positionals[0];
  if (!actorId) {
    throw new Error(RESUME_USAGE);
  }
  if (parsed.positionals.length > 1) {
    throw new Error(`Unexpected extra argument ${JSON.stringify(parsed.positionals[1])} for "ctx actor resume".\n${RESUME_USAGE}`);
  }

  const res = await withKernelClient(ctxEnv, (client) =>
    client.request<{ actorId: string; status: string; previousStatus: string; seq: number }>({
      op: 'actor.resume',
      actorId,
    }),
  );

  writeOutput(res, asJson, `resumed ${res.actorId} (${res.previousStatus} -> ${res.status})`);
  return 0;
}
