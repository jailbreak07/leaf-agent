import { AsyncLocalStorage } from 'node:async_hooks';
import { parseActorWorkspaceBindingJson } from '../../../../platform/src/index.ts';
import {
  buildActorPath,
  formatActorContextSummary,
  hasTableColumn,
  probeWorkspaceGitState,
  queryActorContextWatermark,
  queryActorObservation,
  queryRunningRetries,
  type PsActorsSnapshot,
  type RunningRetry,
  type ActorContextWatermark,
  type ActorHierarchyNode,
  type ActorProcessLivenessState,
  type ActorStatusSnapshot,
  type ActorThreeAxisObservation,
} from '../../../../store/src/index.ts';
import {
  assertAllowedFlags,
  formatCliFlag,
  getBoolFlag,
  parseCliArgs,
  withReadOnlyDbOrProxy,
  writeOutput,
  type CtxEnv,
  type ParsedCliArgs,
} from '../env.ts';
import { formatRunningRetry } from './work-ps-pipeline.ts';
import { cmdCat } from './context.ts';
import { issueShow } from './issue.ts';
import { mapRawActorWaitRow, type RawActorWaitRow } from './wait-list.ts';

const INBOX_REF_RE = /^(?:inbox:(?:.+:)?|timer:)\d+$/i;
const WAIT_ID_RE = /^wait[-_]/i;
const BG_ID_RE = /^bg[-_]/i;
const TASK_ID_RE = /^task[-_]/i;

const SHOW_FLAGS = new Set([
  'help', 'json', 'n', 'number', 'lines', 'range', 'all', 'full', 'comments', 'all-children',
]);

const SHOW_USAGE =
  'Usage: ctx show <id>[#L1-L20] [<id> ...] [-n] [--lines A-B] [--all|--full] [--all-children] [--comments N] [--json]';

const SHOW_HELP = [
  SHOW_USAGE,
  '  Inspects issues (I123), actors (agent*/del-*), waits (wait-*), bg tasks (bg-*/bg_*/task-*),',
  '  inbox (inbox:<seq> | inbox:<actor>:<seq>), or entries/traces.',
].join('\n');

const SHOW_ISSUE_UNSUPPORTED_FLAGS = ['lines', 'range'] as const;
const SHOW_INBOX_UNSUPPORTED_FLAGS = ['comments', 'n', 'number', 'all-children'] as const;
const SHOW_BARE_INBOX_UNSUPPORTED_FLAGS = ['comments', 'lines', 'range', 'n', 'number', 'all-children'] as const;
const SHOW_ACTOR_UNSUPPORTED_FLAGS = ['comments', 'lines', 'range', 'n', 'number', 'all', 'full'] as const;
const SHOW_RECORD_UNSUPPORTED_FLAGS = ['comments', 'lines', 'range', 'n', 'number', 'all', 'full', 'all-children'] as const;
const SHOW_CAT_UNSUPPORTED_FLAGS = ['all-children'] as const;
const SHOW_BOOL_FLAGS = new Set(['n', 'number', 'all', 'full', 'all-children']);

const DEFAULT_SHOW_RECENT_CLOSED_CHILDREN = 10;
const HISTORICAL_ACTOR_CHILD_STATUSES = new Set(['closed', 'exited', 'killed']);

function isHistoricalActorChildStatus(status: unknown): boolean {
  return HISTORICAL_ACTOR_CHILD_STATUSES.has(String(status ?? '').trim().toLowerCase());
}

export interface SummarizedActorChildren<T extends Record<string, unknown> = Record<string, unknown>> {
  shown: T[];
  totalCount: number;
  activeCount: number;
  historicalCount: number;
  omittedHistoricalCount: number;
}

function summarizeActorChildren<T extends Record<string, unknown>>(
  children: readonly T[],
  opts: { showAll?: boolean; recentClosedLimit?: number } = {},
): SummarizedActorChildren<T> {
  const showAll = opts.showAll === true;
  const recentClosedLimit = Math.max(0, opts.recentClosedLimit ?? DEFAULT_SHOW_RECENT_CLOSED_CHILDREN);
  const active: T[] = [];
  const historical: T[] = [];
  for (const child of children) {
    if (isHistoricalActorChildStatus(child.status)) {
      historical.push(child);
    } else {
      active.push(child);
    }
  }
  if (showAll || historical.length <= recentClosedLimit) {
    return {
      shown: [...active, ...historical],
      totalCount: children.length,
      activeCount: active.length,
      historicalCount: historical.length,
      omittedHistoricalCount: 0,
    };
  }
  const recentHistorical = historical.slice(0, recentClosedLimit);
  return {
    shown: [...active, ...recentHistorical],
    totalCount: children.length,
    activeCount: active.length,
    historicalCount: historical.length,
    omittedHistoricalCount: historical.length - recentHistorical.length,
  };
}

function rejectUnsupportedShowFlags(
  parsed: ParsedCliArgs,
  unsupported: readonly string[],
  targetLabel: string,
  hint: string,
): void {
  const found = unsupported.filter((k) =>
    SHOW_BOOL_FLAGS.has(k) ? getBoolFlag(parsed, k) : parsed.flags.has(k),
  );
  if (found.length > 0) {
    throw new Error(
      `${found.map(formatCliFlag).join('/')} ${found.length === 1 ? 'is' : 'are'} not supported when showing ${targetLabel} (${hint}).`,
    );
  }
}

const showStdoutCaptureStore = new AsyncLocalStorage<string[]>();

async function captureShowStdout<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string }> {
  const chunks: string[] = [];
  const prevWrite = process.stdout.write;
  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean => {
    const active = showStdoutCaptureStore.getStore();
    if (active !== chunks) {
      return prevWrite.call(process.stdout, chunk, encodingOrCb as BufferEncoding, cb);
    }
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    if (callback) callback(null);
    return true;
  }) as typeof process.stdout.write;
  try {
    const result = await showStdoutCaptureStore.run(chunks, fn);
    return { result, stdout: chunks.join('') };
  } finally {
    process.stdout.write = prevWrite;
  }
}

interface ShowSingleOptions {
  asJson: boolean;
  showFull: boolean;
  showAllChildren: boolean;
  jsonArgv: readonly string[];
}

export async function cmdShow(argv: string[], ctxEnv: CtxEnv): Promise<number> {
  const parsed = parseCliArgs(argv, { booleanFlags: ['number', 'all', 'full', 'all-children'] });
  if (getBoolFlag(parsed, 'help')) {
    process.stdout.write(`${SHOW_HELP}\n`);
    return 0;
  }
  assertAllowedFlags(parsed, SHOW_FLAGS, 'ctx show', SHOW_HELP);
  const asJson = getBoolFlag(parsed, 'json');
  const showFull = getBoolFlag(parsed, 'full', 'all');
  const showAllChildren = getBoolFlag(parsed, 'all-children');
  getBoolFlag(parsed, 'n', 'number');
  const jsonArgv = asJson ? ['--json'] : parsed.flags.has('json') ? ['--json=false'] : [];
  const opts: ShowSingleOptions = { asJson, showFull, showAllChildren, jsonArgv };

  const targets = parsed.positionals;
  if (targets.length === 0 || targets.some((id) => !id)) {
    throw new Error(SHOW_USAGE);
  }
  if (targets.length === 1) {
    return showSingleTarget(targets[0]!, parsed, argv, ctxEnv, opts);
  }

  const positionalIndexSet = new Set(parsed.positionalIndices);
  const flagArgv = argv.filter((_, idx) => !positionalIndexSet.has(idx));
  const hasDashDash = flagArgv.includes('--');

  const captured: Array<{ id: string; stdout: string }> = [];
  for (const rawId of targets) {
    const singleArgv =
      !hasDashDash && rawId.startsWith('-')
        ? [...flagArgv, '--', rawId]
        : [...flagArgv, rawId];
    const { stdout } = await captureShowStdout(() =>
      showSingleTarget(rawId, parsed, singleArgv, ctxEnv, opts),
    );
    captured.push({ id: rawId, stdout });
  }

  if (asJson) {
    const items = captured.map(({ stdout }) => JSON.parse(stdout) as unknown);
    writeOutput(items, true);
    return 0;
  }

  const formatted = captured
    .map(({ id, stdout }) => {
      const body = stdout.replace(/\n+$/, '');
      return body ? `--- ${id} ---\n${body}` : `--- ${id} ---`;
    })
    .join('\n\n');
  process.stdout.write(`${formatted}\n`);
  return 0;
}

async function showSingleTarget(
  rawId: string,
  parsed: ParsedCliArgs,
  argv: string[],
  ctxEnv: CtxEnv,
  opts: ShowSingleOptions,
): Promise<number> {
  const { asJson, showFull, showAllChildren, jsonArgv } = opts;

  // Explicit `#L1-L20` line-range target always routes directly to cat slicing
  if (rawId.includes('#')) {
    rejectUnsupportedShowFlags(
      parsed,
      SHOW_CAT_UNSUPPORTED_FLAGS,
      'an entry/trace',
      'only -n, --lines, --all, --full, and --json apply',
    );
    return cmdCat(argv, ctxEnv);
  }

  // Self-describing inbox refs (`inbox:<seq>`, `inbox:<actor>:<seq>`, `timer:<seq>`)
  if (INBOX_REF_RE.test(rawId)) {
    if (parsed.flags.has('lines') || parsed.flags.has('range')) {
      rejectUnsupportedShowFlags(
        parsed,
        SHOW_CAT_UNSUPPORTED_FLAGS,
        'an inbox message',
        'use --lines A-B to slice lines, or --json',
      );
      return cmdCat(argv, ctxEnv);
    }
    rejectUnsupportedShowFlags(
      parsed,
      SHOW_INBOX_UNSUPPORTED_FLAGS,
      'an inbox message',
      'use --lines A-B to slice lines, --all/--full for full content, or --json',
    );
    const { handleInboxShow } = await import('./inbox.ts');
    return handleInboxShow([rawId, ...jsonArgv], ctxEnv);
  }

  // Typed identifiers are already authoritative. Route them directly instead of
  // probing `issue.get` and then opening a second connection for the detail RPC.
  if (/^i\d+$/i.test(rawId)) {
    rejectUnsupportedShowFlags(
      parsed,
      SHOW_ISSUE_UNSUPPORTED_FLAGS,
      'an issue',
      'only --comments, --all/--full, --all-children, and --json apply',
    );
    const issueArgv = [rawId, ...jsonArgv];
    if (showFull) issueArgv.push('--full');
    if (showAllChildren) issueArgv.push('--all-children');
    if (parsed.flags.has('comments')) {
      const rawComments = parsed.flags.get('comments');
      if (parsed.danglingFlags?.has('comments') || typeof rawComments !== 'string' || !rawComments.trim()) {
        throw new Error('Missing value for --comments. Example: ctx show I1 --comments 20');
      }
      issueArgv.push(`--comments=${rawComments}`);
    }
    return issueShow(issueArgv, ctxEnv);
  }
  if (/^(?:note|tool)\d+$/i.test(rawId)) {
    rejectUnsupportedShowFlags(
      parsed,
      SHOW_CAT_UNSUPPORTED_FLAGS,
      'an entry/trace',
      'only -n, --lines, --all, --full, and --json apply',
    );
    return cmdCat(argv, ctxEnv);
  }

  // Probe state.db FIRST for issues & non-command actors so actors like `ap-payments`, `bg-indexer`,
  // or `wait-monitor` are never hijacked by prefix routing.
  type ShowActorPayload = Record<string, unknown> &
    ActorContextWatermark & {
      path: string;
      retry?: RunningRetry;
      liveness: ActorThreeAxisObservation['liveness'];
      context: ActorThreeAxisObservation['context'];
      workspaceState: ActorThreeAxisObservation['workspaceState'];
      inboxPending: number;
      children: Array<Record<string, unknown>>;
    };
  type ShowLookupResult =
    | { kind: 'issue'; id: string }
    | { kind: 'actor'; actor: ShowActorPayload }
    | null;

  const lookup = await withReadOnlyDbOrProxy<ShowLookupResult>(
    ctxEnv,
    (db) => {
      const issueRow = db
        .prepare(`SELECT id FROM issues WHERE id = ?`)
        .get(rawId) as { id: string } | undefined;
      if (issueRow) {
        return { kind: 'issue' as const, id: issueRow.id };
      }

      const contextGenSelect = hasTableColumn(db, 'actors', 'context_generation')
        ? 'context_generation'
        : '0 AS context_generation';
      const workspaceJsonSelect = hasTableColumn(db, 'actors', 'workspace_json')
        ? 'workspace_json'
        : 'NULL AS workspace_json';
      const actorRow = db
        .prepare(
          `SELECT id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, ${contextGenSelect}, ${workspaceJsonSelect}, updated_at
           FROM actors WHERE id = ?`,
        )
        .get(rawId) as Record<string, unknown> | undefined;
      if (actorRow) {
        const allNodes = db
          .prepare(`SELECT id, name, parent_id FROM actors`)
          .all();
        const actorMap = new Map<string, ActorHierarchyNode>();
        for (const n of allNodes) {
          const id = String(n.id);
          actorMap.set(id, { id, name: String(n.name), parent_id: n.parent_id === null ? null : String(n.parent_id) });
        }
        const actorPath = buildActorPath(String(actorRow.id), actorMap);
        const compactAtOpts = { dbPath: ctxEnv.stateDbPath, cwd: ctxEnv.cwd, env: ctxEnv.rawEnv };
        const watermark = queryActorContextWatermark(
          db,
          rawId,
          compactAtOpts,
          actorRow,
        );
        const retry = actorRow.kind === 'worker' ? queryRunningRetries(db, [rawId]).get(rawId) : undefined;
        const observation = queryActorObservation(db, actorRow, {
          compactAtOpts,
          precomputedWatermark: watermark,
          probeGitStatus: true,
        });
        const parsedWorkspace = parseActorWorkspaceBindingJson(
          typeof actorRow.workspace_json === 'string' ? actorRow.workspace_json : null,
        );
        const inboxPending = Number(
          (
            db
              .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = ? AND drained_at IS NULL`)
              .get(rawId) as { c: number }
          ).c,
        );
        const children = db
          .prepare(`SELECT id, kind, name, status FROM actors WHERE parent_id = ? ORDER BY updated_at DESC, id ASC`)
          .all(rawId) as Array<Record<string, unknown>>;

        return {
          kind: 'actor' as const,
          actor: Object.assign({}, actorRow, {
            ...(parsedWorkspace !== null ? { workspace: parsedWorkspace } : {}),
            path: actorPath,
            ...watermark,
            ...(retry ? { retry } : {}),
            liveness: observation.liveness,
            context: observation.context,
            workspaceState: observation.workspaceState,
            inboxPending,
            children,
          }),
        };
      }

      return null;
    },
    async (client) => {
      const issue = await client.request<{ id: string } | null>({
        op: 'issue.get',
        issueId: rawId,
      });
      if (issue) {
        return { kind: 'issue' as const, id: issue.id };
      }

      const psSnap = await client.request<PsActorsSnapshot>({
        op: 'actor.ps',
        filter: { showAll: true, showFull: true },
      });
      const actorRow = psSnap.actors.find((a) => String(a.id) === rawId);
      if (!actorRow) return null;

      const statusSnap = await client.request<ActorStatusSnapshot & Partial<ActorThreeAxisObservation>>({
        op: 'actor.status',
        targetActorId: rawId,
      });
      const parsedWorkspace = parseActorWorkspaceBindingJson(
        typeof actorRow.workspace_json === 'string' ? actorRow.workspace_json : null,
      );
      const children = psSnap.actors
        .filter((a) => String(a.parent_id ?? '') === rawId)
        .sort(
          (left, right) =>
            Number(right.updated_at ?? 0) - Number(left.updated_at ?? 0) ||
            String(left.id ?? '').localeCompare(String(right.id ?? '')),
        )
        .map((a) => ({ id: a.id, kind: a.kind, name: a.name, status: a.status }));
      const psLiveness =
        actorRow.liveness && typeof actorRow.liveness === 'object'
          ? (actorRow.liveness as ActorThreeAxisObservation['liveness'])
          : undefined;
      const psContext =
        actorRow.context && typeof actorRow.context === 'object'
          ? (actorRow.context as ActorThreeAxisObservation['context'])
          : undefined;
      const psWorkspaceState =
        actorRow.workspaceState && typeof actorRow.workspaceState === 'object'
          ? (actorRow.workspaceState as ActorThreeAxisObservation['workspaceState'])
          : undefined;

      const rawStatus = String(actorRow.status ?? 'idle');
      const normStatus = rawStatus.trim().toLowerCase();
      const fallbackProcessState: ActorProcessLivenessState =
        normStatus === 'closed' || normStatus === 'killed' || normStatus === 'exited'
          ? 'closed'
          : normStatus === 'held'
            ? 'held'
            : normStatus === 'running' || normStatus === 'active'
              ? 'running'
              : 'idle';
      const fallbackSessionId = statusSnap.latestPostCompactSessionId ?? null;
      const liveness: ActorThreeAxisObservation['liveness'] = statusSnap.liveness ?? psLiveness ?? {
        status: rawStatus,
        processState: fallbackProcessState,
        activeTurnId: null,
        activeTurnStartedAt: null,
        lastTurnActivityAt: null,
        sessionId: fallbackSessionId,
        sessionResumable: fallbackProcessState !== 'closed' && fallbackSessionId !== null,
        pendingWaits: statusSnap.waitingCount,
        activeLeaseCount: 0,
      };
      const used = statusSnap.contextWindowTokens;
      const cap = statusSnap.compactAtTokens;
      const context: ActorThreeAxisObservation['context'] = statusSnap.context ?? psContext ?? {
        used,
        cap,
        ctx: `${used !== null ? String(used) : 'unknown'}/${cap}`,
        remaining: used !== null ? Math.max(0, cap - used) : null,
        utilizationPct: statusSnap.contextUtilizationPct,
        contextGeneration: Number(actorRow.context_generation ?? 0),
        compactCount: statusSnap.compactCount,
        isFreshPostCompactSession: statusSnap.isFreshPostCompactSession,
      };
      let workspaceState: ActorThreeAxisObservation['workspaceState'] | undefined =
        statusSnap.workspaceState ?? psWorkspaceState;
      if (!workspaceState) {
        const workDir =
          typeof actorRow.work_dir === 'string' && actorRow.work_dir.trim() ? actorRow.work_dir.trim() : null;
        const wsKind = parsedWorkspace?.kind ?? (workDir ? 'dir' : 'none');
        const wsRoot = parsedWorkspace?.kind === 'none' ? null : (parsedWorkspace?.root ?? workDir);
        const wsBranch = parsedWorkspace && parsedWorkspace.kind === 'worktree' ? (parsedWorkspace.branch ?? null) : null;
        const wsRepo = parsedWorkspace && parsedWorkspace.kind === 'worktree' ? (parsedWorkspace.repo ?? null) : null;
        const wsWriteScope =
          parsedWorkspace && parsedWorkspace.kind !== 'none' ? [...(parsedWorkspace.writeScope ?? [])] : [];
        const gitProbe = wsRoot
          ? probeWorkspaceGitState(wsRoot, { probeGitStatus: true })
          : { exists: false, gitStatus: 'missing' as const, dirtyFiles: null, branch: null };
        workspaceState = {
          kind: wsKind,
          root: wsRoot,
          exists: gitProbe.exists,
          branch: wsBranch ?? gitProbe.branch,
          repo: wsRepo,
          writeScope: wsWriteScope,
          gitStatus: wsRoot ? gitProbe.gitStatus : 'missing',
          dirtyFiles: wsRoot ? gitProbe.dirtyFiles : null,
          activeLease: null,
        };
      }
      return {
        kind: 'actor' as const,
        actor: Object.assign({}, actorRow, {
          ...(parsedWorkspace !== null ? { workspace: parsedWorkspace } : {}),
          path: typeof actorRow.path === 'string' ? actorRow.path : String(actorRow.id),
          ...statusSnap,
          liveness,
          context,
          workspaceState,
          inboxPending: statusSnap.inboxReady + statusSnap.inboxScheduled,
          children,
        }),
      };
    },
  );

  if (lookup?.kind === 'issue') {
    rejectUnsupportedShowFlags(
      parsed,
      SHOW_ISSUE_UNSUPPORTED_FLAGS,
      'an issue',
      'only --comments, --all/--full, --all-children, and --json apply',
    );
    const issueArgv = [lookup.id, ...jsonArgv];
    if (showFull) issueArgv.push('--full');
    if (showAllChildren) issueArgv.push('--all-children');
    if (parsed.flags.has('comments')) {
      const rawComments = parsed.flags.get('comments');
      if (parsed.danglingFlags?.has('comments') || typeof rawComments !== 'string' || !rawComments.trim()) {
        throw new Error('Missing value for --comments. Example: ctx show I1 --comments 20');
      }
      issueArgv.push(`--comments=${rawComments}`);
    }
    return issueShow(issueArgv, ctxEnv);
  }

  if (lookup?.kind === 'actor') {
    rejectUnsupportedShowFlags(
      parsed,
      SHOW_ACTOR_UNSUPPORTED_FLAGS,
      'an actor',
      'only --all-children and --json apply',
    );
    const a = lookup.actor;
    const childrenSummary = summarizeActorChildren(a.children, { showAll: showAllChildren });
    const outputActor: Record<string, unknown> = {
      ...a,
      children: childrenSummary.shown,
      ...(childrenSummary.omittedHistoricalCount > 0
        ? {
            childrenTruncated: true,
            childrenTotal: childrenSummary.totalCount,
            childrenOmitted: childrenSummary.omittedHistoricalCount,
          }
        : {}),
    };
    if (asJson) {
      writeOutput(outputActor, true);
      return 0;
    }
    const spent = Number(a.spent_cents ?? 0);
    const budget = Number(a.budget_cents ?? -1);
    const budgetStr = budget >= 0 ? `${spent}/${budget}c` : `${spent}c`;
    const l = a.liveness;
    const c = a.context;
    const w = a.workspaceState;
    const sessionStr = l.sessionResumable
      ? `resumable${l.sessionId ? `(${l.sessionId})` : ''}`
      : 'cold';
    const gitStr =
      w.gitStatus === 'dirty' && w.dirtyFiles !== null && w.dirtyFiles > 0
        ? `dirty(${w.dirtyFiles})`
        : w.gitStatus;
    const wsParts = [
      `kind=${w.kind}`,
      ...(w.branch ? [`branch=${w.branch}`] : []),
      `git=${gitStr}`,
      ...(w.writeScope.length > 0 ? [`scope=${w.writeScope.join(',')}`] : []),
      ...(w.activeLease
        ? [`lease=${w.activeLease.leaseId}(${w.activeLease.status},e${w.activeLease.leaseEpoch})`]
        : []),
    ];
    const lines = [
      `${a.id} [${a.kind}] (${a.status}) ${a.path}`,
      ...(a.retry ? [formatRunningRetry(a.retry, Date.now())] : []),
      `model=${a.model ?? '-'} work_dir=${a.work_dir ?? '-'}`,
      `parent=${a.parent_id ?? '-'} project=${a.project_id ?? '-'} budget=${budgetStr}`,
      `context: ${formatActorContextSummary(a)}, inbox_pending=${a.inboxPending}`,
      `liveness: process=${l.processState} session=${sessionStr} active_turn=${l.activeTurnId ?? '-'} waits=${l.pendingWaits} leases=${l.activeLeaseCount}`,
      `context_watermark: ctx=${c.ctx} gen=${c.contextGeneration} compacts=${c.compactCount}${c.remaining !== null ? ` remaining=${c.remaining}` : ''}`,
      `workspace: ${wsParts.join(' ')}`,
    ];
    if (childrenSummary.totalCount > 0) {
      const childList = childrenSummary.shown.map((child) => `${child.id}(${child.status})`).join(', ');
      const omittedHint =
        childrenSummary.omittedHistoricalCount > 0
          ? `(+${childrenSummary.omittedHistoricalCount.toLocaleString('en-US')} closed/exited, use --all-children to expand)`
          : '';
      const childrenBody = [childList, omittedHint].filter(Boolean).join(' ');
      lines.push(`children: ${childrenBody}`);
    }
    writeOutput(outputActor, false, lines.join('\n'));
    return 0;
  }

  // Polymorphic prefix routing after issue/actor resolution
  if (WAIT_ID_RE.test(rawId)) {
    const { formatWaitDetail, queryActorWaitById } = await import('./wait-list.ts');
    const wait = await withReadOnlyDbOrProxy(
      ctxEnv,
      (db) => queryActorWaitById(db, ctxEnv.actorId, rawId),
      async (client) => {
        const rows = await client.request<RawActorWaitRow[]>({ op: 'wait.list', waitId: rawId, limit: 1 });
        return rows[0] ? mapRawActorWaitRow(rows[0]) : null;
      },
    );
    if (wait) {
      rejectUnsupportedShowFlags(parsed, SHOW_RECORD_UNSUPPORTED_FLAGS, 'a wait', 'only --json applies');
      writeOutput(wait, asJson, formatWaitDetail(wait));
      return 0;
    }
  }
  if (BG_ID_RE.test(rawId) || TASK_ID_RE.test(rawId)) {
    rejectUnsupportedShowFlags(parsed, SHOW_RECORD_UNSUPPORTED_FLAGS, 'a background task', 'only --json applies');
    const { cmdBgStatus } = await import('./wait-list.ts');
    return cmdBgStatus([rawId, ...jsonArgv], ctxEnv);
  }

  // Fallback to cat (traces, messages_meta notes/messages/tools, expired toolN)
  rejectUnsupportedShowFlags(
    parsed,
    SHOW_CAT_UNSUPPORTED_FLAGS,
    'an entry/trace',
    'only -n, --lines, --all, --full, and --json apply',
  );
  try {
    return await cmdCat(argv, ctxEnv);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/^Entry not found:/i.test(msg)) {
      throw err;
    }
    if (WAIT_ID_RE.test(rawId)) {
      throw new Error(`Wait not found: ${rawId}`);
    }
    if (/^\d+$/.test(rawId)) {
      rejectUnsupportedShowFlags(
        parsed,
        SHOW_BARE_INBOX_UNSUPPORTED_FLAGS,
        'an inbox message',
        'only --all/--full and --json apply (or use inbox:<seq> --lines A-B)',
      );
      const { handleInboxShow } = await import('./inbox.ts');
      return handleInboxShow([`inbox:${rawId}`, ...jsonArgv], ctxEnv);
    }
    throw new Error(`Not found: ${rawId} (checked issues, actors, waits, bg tasks, inbox, and entries/traces)`);
  }
}
