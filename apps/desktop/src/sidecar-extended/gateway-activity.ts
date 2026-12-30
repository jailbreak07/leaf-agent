/** Local Gateway actor activity enumeration and background-task counting. */
import fs from 'node:fs';
import path from 'node:path';
import { isWindowsNamedPipe } from '../../../../packages/platform/src/index.ts';
import { buildLocalGatewayHeaders, isLocalGatewayUrl } from './local-gateway-auth.ts';

export const PANIC_GATEWAY_TOTAL_BUDGET_MS = 2_250;
export const PANIC_GATEWAY_STEP_MAX_MS = 1_650;
export const PANIC_GATEWAY_STEP_MIN_MS = 250;

export function computePanicStepTimeoutMs(deadlinePerfMs?: number): number {
  if (deadlinePerfMs === undefined) return PANIC_GATEWAY_STEP_MAX_MS;
  return Math.max(
    PANIC_GATEWAY_STEP_MIN_MS,
    Math.min(PANIC_GATEWAY_STEP_MAX_MS, Math.floor(deadlinePerfMs - performance.now())),
  );
}

const ACTIVE_GATEWAY_ACTOR_STATUSES = new Set([
  'running',
  'busy',
  'working',
  'thinking',
  'in_progress',
  'starting',
  'restarting',
  'draining',
  'compacting',
]);

const TERMINAL_GATEWAY_ACTOR_STATUSES = new Set([
  'idle',
  'exited',
  'killed',
  'closed',
  'stopped',
  'done',
  'failed',
  'cancelled',
  'canceled',
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function isProcessAlivePid(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

export interface ActiveGatewayActor {
  readonly busy: boolean;
  readonly action: 'interrupt' | 'stop' | null;
}

export interface ActiveGatewayActorListResult {
  readonly agents: Map<string, ActiveGatewayActor>;
  readonly headers: Record<string, string>;
  readonly error?: string;
}

export interface BgTaskFileCacheEntry {
  readonly path: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly count: number;
}

export interface GatewayActivityContext {
  readonly env: NodeJS.ProcessEnv;
  readonly statePath: string;
  readonly fetchImpl?: typeof fetch;
  readonly getGatewayUrl: () => string | null;
  readonly getBgTaskFileCache: () => BgTaskFileCacheEntry | null;
  readonly setBgTaskFileCache: (entry: BgTaskFileCacheEntry | null) => void;
}

export async function listActiveGatewayActors(
  gatewayBase: string,
  env: NodeJS.ProcessEnv,
  fetchImplOpt?: typeof fetch,
  timeoutMs = PANIC_GATEWAY_STEP_MAX_MS,
): Promise<ActiveGatewayActorListResult> {
  const fetchImpl = fetchImplOpt ?? globalThis.fetch.bind(globalThis);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(PANIC_GATEWAY_STEP_MIN_MS, timeoutMs));
  timer.unref?.();
  const agents = new Map<string, ActiveGatewayActor>();
  const cursors = new Set<string>();
  const url = new URL(`${gatewayBase}/api/agents?activeOnly=1&view=activity`);
  let headers: Record<string, string> = {};
  let error: string | undefined;
  try {
    headers = await buildLocalGatewayHeaders(env, gatewayBase);
    while (true) {
      controller.signal.throwIfAborted();
      const res = await fetchImpl(url.href, { method: 'GET', headers, redirect: 'manual', signal: controller.signal });
      if (!res.ok) {
        error = `http_${res.status}`;
        break;
      }
      const body: unknown = await res.json();
      const rows = Array.isArray(body) ? body : isObj(body) ? body.agents : null;
      if (!Array.isArray(rows)) {
        error = 'invalid_json';
        break;
      }
      for (const row of rows) {
        if (!isObj(row) || typeof row.id !== 'string' || !row.id.trim() || typeof row.status !== 'string') {
          error = 'invalid_actor';
          continue;
        }
        const id = row.id.trim();
        const status = row.status.trim().toLowerCase();
        const kind = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : '';
        const isBgTaskActor = kind === 'command' || id.startsWith('bg-') || id.startsWith('bg_');
        const runningBusy =
          ACTIVE_GATEWAY_ACTOR_STATUSES.has(status) ||
          (isBgTaskActor && !TERMINAL_GATEWAY_ACTOR_STATUSES.has(status));
        const waiting = status === 'waiting';
        const busy = runningBusy || waiting;
        const queued = row.hasQueuedInput === 1 || row.hasQueuedInput === true;
        if (!busy && !(status === 'idle' && queued)) continue;
        const coordinator = kind === 'root' || kind === 'project' || id === 'root';
        // Waiting coordinators keep sleep-inhibition & QuitGuard active without issuing
        // a failing /interrupt on panic stop; idle actors with queued input use /interrupt.
        const action: 'interrupt' | 'stop' | null = coordinator
          ? (runningBusy || queued ? 'interrupt' : null)
          : (status === 'idle' ? 'interrupt' : 'stop');
        const prev = agents.get(id);
        if (!prev || (busy && !prev.busy) || (action && !prev.action)) {
          agents.set(id, { busy: busy || Boolean(prev?.busy), action: action ?? prev?.action ?? null });
        }
      }
      if (!isObj(body) || body.more !== true) break;
      const cursor = body.nextCursor;
      if (typeof cursor !== 'string' || !cursor.trim() || cursors.has(cursor)) {
        error = 'invalid_cursor';
        break;
      }
      cursors.add(cursor);
      url.searchParams.set('cursor', cursor);
    }
  } catch (err) {
    error = controller.signal.aborted ? 'timeout' : err instanceof SyntaxError ? 'invalid_json' : 'network_error';
  } finally {
    clearTimeout(timer);
  }
  // Keep already discovered targets for best-effort stop if a later page fails.
  return { agents, headers, error };
}

export async function countLocalActiveBgTasks(
  ctx: GatewayActivityContext,
  alreadyCountedIds: ReadonlySet<string>,
): Promise<number> {
  const candidates: string[] = [];
  const pushCandidate = (candidate: string | undefined) => {
    const trimmed = candidate?.trim();
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
  };
  pushCandidate(ctx.env.LEAF_BG_TASKS_STATE_FILE);
  const execdSock = ctx.env.LEAF_EXECD_SOCK?.trim();
  if (execdSock && !isWindowsNamedPipe(execdSock)) {
    pushCandidate(`${execdSock}.bg-tasks.json`);
  }
  const envDataDir = ctx.env.LEAF_DATA_DIR?.trim();
  if (envDataDir) {
    pushCandidate(path.join(envDataDir, 'execd.sock.bg-tasks.json'));
  }
  pushCandidate(path.join(path.dirname(ctx.statePath), 'execd.sock.bg-tasks.json'));

  for (const filePath of candidates) {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(filePath);
    } catch {
      continue;
    }
    const cached = ctx.getBgTaskFileCache();
    if (cached && cached.path === filePath && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.count;
    }
    let raw: string;
    try {
      raw = await fs.promises.readFile(filePath, 'utf8');
    } catch {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isObj(parsed) || parsed.version !== 1 || !Array.isArray(parsed.tasks)) continue;
      if (typeof parsed.daemonPid === 'number' && parsed.daemonPid > 1 && !isProcessAlivePid(parsed.daemonPid)) {
        continue;
      }
      const seen = new Set<string>();
      for (const item of parsed.tasks) {
        if (!isObj(item) || item.state !== 'active' || typeof item.taskId !== 'string') continue;
        const taskId = item.taskId.trim();
        if (!taskId || alreadyCountedIds.has(taskId) || seen.has(taskId)) continue;
        seen.add(taskId);
      }
      const count = seen.size;
      ctx.setBgTaskFileCache({ path: filePath, mtimeMs: stat.mtimeMs, size: stat.size, count });
      return count;
    } catch {
      continue;
    }
  }
  return 0;
}

/**
 * Queries live local Gateway actors (including `waiting` actors and active `bg-*`
 * background tasks) to count busy turns & background jobs while explicitly distinguishing
 * unknown/unreachable states from a verified 0.
 */
export async function probeGatewayBusyActors(
  ctx: GatewayActivityContext,
): Promise<{ status: 'ok'; busy: number } | { status: 'unknown'; reason: string } | { status: 'unbound' }> {
  const gatewayBase = ctx.getGatewayUrl();
  if (!gatewayBase || !isLocalGatewayUrl(gatewayBase)) return { status: 'unbound' };
  const { agents, error } = await listActiveGatewayActors(gatewayBase, ctx.env, ctx.fetchImpl);
  if (error) return { status: 'unknown', reason: error };
  const countedIds = new Set<string>();
  for (const [id, actor] of agents) {
    if (actor.busy) countedIds.add(id);
  }
  const localBgCount = await countLocalActiveBgTasks(ctx, countedIds);
  return { status: 'ok', busy: countedIds.size + localBgCount };
}
