// Authoritative Host -> Execd worktree GC coordinator.
// Runs in `leaf-runner` and `local`-mode `leaf-node` (both have access to `kernel.sock`,
// RO `state.db`, and `execd.sock`). Supplies the initial scan and fresh pre-delete
// checks via `worktree.gc`, serialized across daemons via cross-process file lock.
// An unverifiable snapshot prevents starting or resuming deletion.

import fs from 'node:fs';
import path from 'node:path';
import type { ExecdClient, ExecdWorktreeGcParams, OrphanWorktreeGcReport } from '../../execd/src/index.ts';
import { tryLockHostWriteback } from '../../kernel/src/store/db.ts';
import { isManagedWorktreePath, renameWithRetrySync, TERMINAL_WORKTREE_ACTOR_STATUSES, withFileLock } from '../../platform/src/index.ts';
import type { BoundaryClient } from './boundary-client.ts';
import { errorMessage, getErrnoCode } from './runner-primitives.ts';
import type { ReadOnlyLocalStore } from './store-ro.ts';

export const DEFAULT_RUNNER_WORKTREE_GC_INTERVAL_MS = 30 * 60 * 1000;
export const DEFAULT_RUNNER_WORKTREE_GC_INITIAL_MIN_DELAY_MS = 30_000;
export const DEFAULT_RUNNER_WORKTREE_GC_INITIAL_MAX_DELAY_MS = 60_000;
export const DEFAULT_RUNNER_WORKTREE_GC_RPC_TIMEOUT_MS = 10_000;
export const DEFAULT_GC_COORDINATOR_LOCK_TIMEOUT_MS = 150;
export const DEFAULT_GC_COORDINATOR_LOCK_STALE_MS = 10 * 60 * 1000;

interface GcActor {
  id: string;
  status: string;
  workDir?: string | null;
  workspace?: { kind?: string; root?: string; repo?: string; branch?: string } | null;
}

function parseRetainedWorkspace(raw: unknown): GcActor['workspace'] {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as GcActor['workspace'])
      : null;
  } catch {
    return null;
  }
}

function safeRealpathOrResolve(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export interface GcCoordinatorPassStamp {
  readonly completedAt: number;
  readonly ownerId: string;
  readonly pid: number;
}

function readGcCoordinatorStamp(stampPath: string): GcCoordinatorPassStamp | null {
  try {
    const st = fs.lstatSync(stampPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as Record<string, unknown>;
    if (
      typeof raw.completedAt === 'number' &&
      Number.isFinite(raw.completedAt) &&
      typeof raw.ownerId === 'string' &&
      raw.ownerId.trim().length > 0 &&
      typeof raw.pid === 'number' &&
      Number.isInteger(raw.pid)
    ) {
      return { completedAt: raw.completedAt, ownerId: raw.ownerId, pid: raw.pid };
    }
    return null;
  } catch {
    return null;
  }
}

function writeGcCoordinatorStamp(stampPath: string, ownerId: string, nowMs: number): void {
  const tmpPath = `${stampPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    const payload = JSON.stringify({ completedAt: nowMs, ownerId, pid: process.pid });
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    renameWithRetrySync(tmpPath, stampPath);
  } catch {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  }
}

export type GcCoordinatorLockedRunResult<T> =
  | { readonly acquired: true; readonly skippedByPeerCooldown: false; readonly value: T }
  | { readonly acquired: true; readonly skippedByPeerCooldown: true; readonly peerOwnerId: string }
  | { readonly acquired: false; readonly reason: 'lock_contended' };

/**
 * Serializes a periodic GC pass across coexisting host daemons (`leaf-runner` and `leaf-node`)
 * using `@leaf/platform`'s symlink-safe exclusive `withFileLock` plus an atomic peer-completion
 * stamp so Stage 1-3 coexistence never runs concurrent or redundant back-to-back GC passes.
 */
export async function runWithGcCoordinatorLock<T>(opts: {
  readonly lockPath: string | null;
  readonly ownerId: string;
  readonly lockTimeoutMs?: number;
  readonly respectPeerCooldown?: boolean;
  readonly peerCooldownMs?: number;
  readonly shouldRecordStamp?: (value: T) => boolean;
  readonly fn: () => Promise<T>;
}): Promise<GcCoordinatorLockedRunResult<T>> {
  if (!opts.lockPath) {
    const value = await opts.fn();
    return { acquired: true, skippedByPeerCooldown: false, value };
  }
  const resolvedLock = path.resolve(opts.lockPath);
  const stampPath = `${resolvedLock}.last.json`;
  const timeoutMs = Math.max(100, Math.floor(opts.lockTimeoutMs ?? DEFAULT_GC_COORDINATOR_LOCK_TIMEOUT_MS));
  try {
    return await withFileLock<GcCoordinatorLockedRunResult<T>>(
      resolvedLock,
      async () => {
        const cooldownMs = Math.max(0, Math.floor(opts.peerCooldownMs ?? 0));
        if (opts.respectPeerCooldown && cooldownMs > 0) {
          const stamp = readGcCoordinatorStamp(stampPath);
          if (stamp && stamp.ownerId !== opts.ownerId && Date.now() - stamp.completedAt < cooldownMs) {
            return { acquired: true, skippedByPeerCooldown: true, peerOwnerId: stamp.ownerId };
          }
        }
        const value = await opts.fn();
        if (!opts.shouldRecordStamp || opts.shouldRecordStamp(value)) {
          writeGcCoordinatorStamp(stampPath, opts.ownerId, Date.now());
        }
        return { acquired: true, skippedByPeerCooldown: false, value };
      },
      {
        timeoutMs,
        staleMs: DEFAULT_GC_COORDINATOR_LOCK_STALE_MS,
        pollMs: 25,
        mode: 0o600,
      },
    );
  } catch (err) {
    const msg = errorMessage(err);
    if (msg.includes('waiting for file lock')) {
      return { acquired: false, reason: 'lock_contended' };
    }
    throw err;
  }
}

export function resolveGcLockPath(
  lockFileName: string,
  opts: { lockPath?: string; dbPath?: string; env?: NodeJS.ProcessEnv },
): string | null {
  if (opts.lockPath?.trim()) return path.resolve(opts.lockPath.trim());
  const dbPath = opts.dbPath?.trim() || opts.env?.LEAF_STATE_DB?.trim();
  if (dbPath) return path.join(path.dirname(path.resolve(dbPath)), 'locks', lockFileName);
  const dataDir = opts.env?.LEAF_DATA_DIR?.trim();
  if (dataDir) return path.join(path.resolve(dataDir), 'locks', lockFileName);
  return null;
}

/**
 * Returns `true` ONLY when `worktreePath` points to a managed worktree directory
 * (under `LEAF_WORKTREE_BASE_DIR`, `xwt`, `.worktrees`, `.leaf-worktrees`, or `leaf-worktrees`),
 * NEVER a main workspace/repo root, home directory, or system root.
 */
export function isManagedWorktreeCleanupTarget(
  worktreePath: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isManagedWorktreePath(worktreePath, env);
}

/**
 * Returns `true` ONLY when `worktreePath` is a managed worktree cleanup target
 * AND is owned by `actorId` (never a foreign actor's borrowed worktree).
 */
export function isActorOwnedManagedWorktree(
  actorId: string,
  worktreePath: string | null | undefined,
  opts?: { env?: NodeJS.ProcessEnv },
): boolean {
  if (!actorId || typeof actorId !== 'string') return false;
  const normalizedActorId = actorId.trim();
  if (
    !normalizedActorId ||
    normalizedActorId === '.' ||
    normalizedActorId === '..' ||
    /[\\/\0]/.test(normalizedActorId)
  ) {
    return false;
  }
  if (!isManagedWorktreeCleanupTarget(worktreePath, opts?.env)) return false;
  const absTarget = path.resolve(worktreePath!.trim());
  try {
    if (fs.lstatSync(absTarget).isSymbolicLink()) return false;
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') return false;
  }
  return path.basename(safeRealpathOrResolve(absTarget)) === normalizedActorId;
}

export function resolveRunnerWorktreeGcIntervalMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return Math.max(0, Math.floor(explicit));
  }
  const raw = env.LEAF_WORKTREE_GC_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_RUNNER_WORKTREE_GC_INTERVAL_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RUNNER_WORKTREE_GC_INTERVAL_MS;
}

export function resolveRunnerWorktreeGcInitialDelayMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    return Math.max(0, Math.floor(explicit));
  }
  const raw = env.LEAF_WORKTREE_GC_INITIAL_DELAY_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  const span = DEFAULT_RUNNER_WORKTREE_GC_INITIAL_MAX_DELAY_MS - DEFAULT_RUNNER_WORKTREE_GC_INITIAL_MIN_DELAY_MS;
  return DEFAULT_RUNNER_WORKTREE_GC_INITIAL_MIN_DELAY_MS + Math.floor(Math.random() * span);
}

export { shouldRunnerOwnWorktreeGc } from '../../platform/src/index.ts';

/**
 * Selects whether a local-mode `leaf-node` daemon owns periodic `worktree.gc` pushes to `execd`.
 * Defaults to `true` (safe to coexist with `runner-1` via cross-process file lock + peer cooldown)
 * unless disabled via `LEAF_WORKTREE_GC_ENABLED=0|false` or `LEAF_WORKTREE_GC_LEADER=0|false`.
 */
export function shouldNodeOwnWorktreeGc(
  _nodeId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = env.LEAF_WORKTREE_GC_ENABLED?.trim().toLowerCase();
  if (enabled === '0' || enabled === 'false') return false;
  const leader = env.LEAF_WORKTREE_GC_LEADER?.trim().toLowerCase();
  if (leader === '1' || leader === 'true') return true;
  if (leader === '0' || leader === 'false') return false;
  return true;
}

export type ActiveWorktreesCollectionResult =
  | {
      readonly ok: true;
      readonly activeWorktrees: string[];
      readonly activeActorIds: string[];
      readonly activeBranches: string[];
      readonly sourceRepos: string[];
      readonly actorCount: number;
      readonly leaseCount: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'actor_list_failed' | 'actor_list_empty' | 'worktree_leases_failed';
      readonly error?: string;
    };

async function requestWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  const effectiveMs = Math.max(10, Math.floor(timeoutMs));
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${effectiveMs}ms`));
        }, effectiveMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type GcSnapshot = Extract<ActiveWorktreesCollectionResult, { ok: true }>;

export async function collectAuthoritativeActiveWorktrees(deps: {
  readonly initial?: GcSnapshot;
  readonly client: Pick<BoundaryClient, 'request'>;
  readonly store?: Pick<ReadOnlyLocalStore, 'db'> | null;
  readonly actorListTimeoutMs?: number;
}): Promise<ActiveWorktreesCollectionResult> {
  const timeoutMs =
    typeof deps.actorListTimeoutMs === 'number' && Number.isFinite(deps.actorListTimeoutMs) && deps.actorListTimeoutMs > 0
      ? deps.actorListTimeoutMs
      : DEFAULT_RUNNER_WORKTREE_GC_RPC_TIMEOUT_MS;
  let res: { actors?: GcActor[] } | null;
  // Only non-terminal actors (running, idle, held, etc.) and active leases belong in
  // `activeWorktrees`. Terminal workers (`exited`, `closed`, `killed`) are handed off to
  // downstream pruners, which enforce grace-period protection, merge-equivalence checks,
  // and 30-day soft-archival (`refs/leaf/archive/*`) before reclaiming disk space.
  const db = deps.store?.db;
  try {
    res = await requestWithTimeout(
      deps.client.request<{ actors?: GcActor[] }>({
        op: 'actor.list',
        filter: { activeOnly: true },
      }),
      timeoutMs,
      'actor.list',
    );
  } catch (err) {
    return {
      ok: false,
      reason: 'actor_list_failed',
      error: errorMessage(err),
    };
  }

  if (!res || !Array.isArray(res.actors) || res.actors.some(a => typeof a?.id !== 'string' || !a.id.trim() || !a.status)) {
    return {
      ok: false,
      reason: 'actor_list_failed',
      error: 'Malformed actor.list response',
    };
  }

  // Fail-closed: an empty actor list indicates a transient RPC/DB anomaly (at minimum root exists).
  if (res.actors.length === 0) {
    return {
      ok: false,
      reason: 'actor_list_empty',
      error: 'actor.list returned 0 actors; refusing to prune worktrees fail-closed',
    };
  }

  // Keep any initial active protections across mid-pass live rechecks while refreshing
  // active actors and leases. Never classify terminal workers as active.
  const activeSet = new Set(deps.initial?.activeWorktrees);
  const activeActorIds = new Set(deps.initial?.activeActorIds);
  const activeBranches = new Set(deps.initial?.activeBranches);
  const sourceRepos = new Set(deps.initial?.sourceRepos);
  const actors: GcActor[] = [];
  for (const actor of res.actors) {
    if (TERMINAL_WORKTREE_ACTOR_STATUSES.has(actor.status)) {
      if (actor.workspace?.kind === 'worktree' && typeof actor.workspace.repo === 'string' && actor.workspace.repo.trim() !== '') {
        sourceRepos.add(actor.workspace.repo.trim());
      }
      continue;
    }
    actors.push(actor);
  }
  if (db) {
    // The active-only RPC excludes retained terminal workers (idle archives and
    // recoverable lead/candidate issue sessions). Keep their paths and branches
    // protected until they are archived/unbound or restored.
    const seenActorIds = new Set(actors.map(a => a.id));
    const pushRetainedRow = (row: Record<string, unknown>) => {
      const id = String(row.id ?? '').trim();
      if (!id || seenActorIds.has(id)) return;
      seenActorIds.add(id);
      actors.push({
        id,
        status: 'idle',
        workDir: typeof row.work_dir === 'string' ? row.work_dir : null,
        workspace: parseRetainedWorkspace(row.workspace_json),
      });
    };
    try {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='idle_worker_archives'").get()) {
        for (const row of db.prepare(`SELECT a.id, a.work_dir, a.workspace_json FROM idle_worker_archives p
          JOIN actors a ON a.id = p.actor_id WHERE a.status = 'closed'`).all()) {
          pushRetainedRow(row);
        }
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='actor_issue_sessions'").get()) {
        for (const row of db.prepare(`SELECT DISTINCT a.id, a.work_dir, a.workspace_json FROM actor_issue_sessions b
          JOIN actors a ON a.id = b.actor_id
          WHERE b.role IN ('lead', 'candidate') AND a.status IN ('closed', 'exited')`).all()) {
          pushRetainedRow(row);
        }
      }
    } catch {
      // Retained session/archive rows are an optional compatibility aid for local
      // stores. A busy or pre-migration local store must not turn a valid
      // actor.list response into an actor-list failure. Lease protection below
      // remains authoritative and fails closed if its query is unavailable.
    }
    if (!deps.initial) {
      try {
        const rows = db.prepare(
          `SELECT DISTINCT json_extract(workspace_json, '$.repo') AS repo FROM actors
           WHERE status IN ('exited', 'closed', 'killed') AND workspace_json IS NOT NULL
             AND json_valid(workspace_json) AND json_extract(workspace_json, '$.kind') = 'worktree'`,
        ).all() as Array<{ repo?: string | null }>;
        for (const row of rows) {
          if (typeof row.repo === 'string' && row.repo.trim() !== '') {
            sourceRepos.add(row.repo.trim());
          }
        }
      } catch {
        // Best-effort repo discovery for orphan branch/archive expiry; active protection comes from Kernel/leases.
      }
    }
  }
  for (const actor of actors) {
    if (typeof actor.id === 'string' && actor.id.trim() !== '') {
      activeActorIds.add(actor.id.trim());
    }
    if (typeof actor.workDir === 'string' && actor.workDir.trim() !== '') {
      activeSet.add(actor.workDir.trim());
    }
    const ws = actor.workspace;
    if (ws && typeof ws === 'object') {
      if (typeof ws.root === 'string' && ws.root.trim() !== '') {
        activeSet.add(ws.root.trim());
      }
      if (ws.kind === 'worktree') {
        if (typeof ws.branch === 'string' && ws.branch.trim() !== '') {
          activeBranches.add(ws.branch.trim().replace(/^refs\/heads\//, ''));
        }
        if (typeof ws.repo === 'string' && ws.repo.trim() !== '') {
          sourceRepos.add(ws.repo.trim());
        }
      }
    }
  }

  let leaseCount = 0;
  try {
    const hasTable = db?.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktree_leases' LIMIT 1`).get();
    // A coordinator without a local store still needs a verified lease snapshot.
    type Lease = { actorId: string; worktreePath: string; branch?: string | null; status: string };
    const leases = db && !deps.initial && hasTable
      ? db.prepare(
          `SELECT actor_id AS actorId, worktree_path AS worktreePath, branch, status FROM worktree_leases
           WHERE status NOT IN ('released', 'expired', 'revoked')`,
        ).all() as Lease[]
      : (await requestWithTimeout(
          deps.client.request<{ leases: Lease[] }>({ op: 'worktree_lease.list', activeOnly: true }),
          timeoutMs,
          'worktree_lease.list',
        )).leases;
    if (!Array.isArray(leases)) throw new Error('Malformed worktree_lease.list response');
    for (const lease of leases) {
      if (!lease?.actorId?.trim() || !lease.worktreePath?.trim() ||
          (lease.status !== 'active' && lease.status !== 'waiting_node')) throw new Error('Malformed worktree lease');
      activeActorIds.add(lease.actorId.trim());
      if (lease.branch?.trim()) activeBranches.add(lease.branch.trim().replace(/^refs\/heads\//, ''));
      activeSet.add(lease.worktreePath.trim());
      leaseCount += 1;
    }
  } catch (err) {
    return { ok: false, reason: 'worktree_leases_failed', error: errorMessage(err) };
  }

  return {
    ok: true,
    activeWorktrees: [...activeSet],
    activeActorIds: [...activeActorIds],
    activeBranches: [...activeBranches],
    sourceRepos: [...sourceRepos],
    actorCount: actors.length,
    leaseCount,
  };
}

export interface WorktreeGcCoordinatorOptions {
  readonly client: Pick<BoundaryClient, 'request'>;
  readonly store?: Pick<ReadOnlyLocalStore, 'db'> | null;
  readonly execdClient: Pick<ExecdClient, 'pruneWorktrees'> & Partial<Pick<ExecdClient, 'socketPath' | 'bgActive'>>;
  readonly runnerId: string;
  readonly dbPath?: string;
  readonly lockPath?: string;
  readonly lockTimeoutMs?: number;
  readonly eventPrefix?: 'runner' | 'node';
  readonly env?: NodeJS.ProcessEnv;
  readonly intervalMs?: number;
  readonly initialDelayMs?: number;
  readonly baseDir?: string;
  readonly extraBaseDirs?: string[];
  readonly minAgeMs?: number;
  readonly dryRun?: boolean;
  readonly actorListTimeoutMs?: number;
  readonly emit?: (event: Record<string, unknown>) => void;
}

export interface WorktreeGcPassResult {
  readonly ran: boolean;
  readonly skippedReason?: string;
  readonly report?: OrphanWorktreeGcReport;
  readonly activeWorktrees?: readonly string[];
}

export interface WorktreeGcCoordinatorHandle {
  runOnce(override?: {
    baseDir?: string;
    extraBaseDirs?: string[];
    minAgeMs?: number;
    dryRun?: boolean;
    respectPeerCooldown?: boolean;
  }): Promise<WorktreeGcPassResult>;
  whenIdle(): Promise<void>;
  stop(): void;
}

function gcSnapshot(snapshot: GcSnapshot) {
  const { activeWorktrees, activeActorIds, activeBranches } = snapshot;
  return { activeWorktrees, activeActorIds, activeBranches };
}

async function pruneWithLiveRechecks(
  opts: WorktreeGcCoordinatorOptions,
  initial: GcSnapshot,
  params: Omit<ExecdWorktreeGcParams, 'activeWorktrees'>,
): Promise<OrphanWorktreeGcReport> {
  // The inline pruner has its own live DB check. For UDS, Execd requests
  // fresh state at the point of removal, while still holding its GC lock.
  if (!opts.execdClient.socketPath) {
    return opts.execdClient.pruneWorktrees({ ...params, ...gcSnapshot(initial) });
  }
  let report = await opts.execdClient.pruneWorktrees({ ...params, coordinatorSnapshot: gcSnapshot(initial) });
  while (report.recheck) {
    const { id, candidate } = report.recheck;
    const db = opts.store?.db;
    let unlock: (() => void) | null = null;
    try {
      let canCheck = true;
      if (candidate !== undefined) {
        const env = opts.env ?? process.env;
        const roots = [params.baseDir, ...(params.extraBaseDirs ?? [])];
        canCheck = typeof candidate === 'string' && path.isAbsolute(candidate) && !candidate.includes('\0') &&
          safeRealpathOrResolve(candidate) === candidate &&
          (isManagedWorktreePath(candidate, env) ||
            roots.some(root => root && safeRealpathOrResolve(root) === path.dirname(candidate)));
        // Fence Kernel grants on the same path from the live read through
        // removal. The next reply is the next check or the end of the pass.
        if (canCheck && db?.location()) {
          unlock = tryLockHostWriteback(db, path.basename(candidate), candidate, null, 'publish');
          canCheck = !!unlock;
        }
      }
      // Always use the coordinator's established Kernel connection here,
      // including for worktree_lease.list. Never accept a socket path from the peer.
      const fresh = canCheck ? await collectAuthoritativeActiveWorktrees({
        initial,
        client: opts.client,
        store: opts.store,
        actorListTimeoutMs: opts.actorListTimeoutMs,
      }) : null;
      report = await opts.execdClient.pruneWorktrees({
        recheckId: id, coordinatorSnapshot: fresh?.ok ? gcSnapshot(fresh) : null,
      });
    } finally {
      unlock?.();
    }
  }
  return report;
}

export function startWorktreeGcCoordinator(
  opts: WorktreeGcCoordinatorOptions,
): WorktreeGcCoordinatorHandle {
  const env = opts.env ?? process.env;
  const intervalMs = resolveRunnerWorktreeGcIntervalMs(opts.intervalMs, env);
  const initialDelayMs = resolveRunnerWorktreeGcInitialDelayMs(opts.initialDelayMs, env);
  const eventPrefix = opts.eventPrefix ?? 'runner';
  const lockPath = resolveGcLockPath('worktree-gc.lock', {
    lockPath: opts.lockPath,
    dbPath: opts.dbPath,
    env: opts.env,
  });
  const emit = opts.emit ?? (() => {});

  let afterId = '';
  let stopped = false;
  let inFlight = false;
  let activeRunPromise: Promise<WorktreeGcPassResult> | null = null;

  const executePass = async (override?: {
    baseDir?: string;
    extraBaseDirs?: string[];
    minAgeMs?: number;
    dryRun?: boolean;
    respectPeerCooldown?: boolean;
  }): Promise<WorktreeGcPassResult> => {
    try {
      const locked = await runWithGcCoordinatorLock<WorktreeGcPassResult>({
        lockPath,
        ownerId: opts.runnerId,
        lockTimeoutMs: opts.lockTimeoutMs,
        respectPeerCooldown: override?.respectPeerCooldown === true,
        peerCooldownMs: intervalMs > 0 ? Math.floor(intervalMs * 0.5) : 0,
        shouldRecordStamp: (res) => res.ran && !res.report?.skippedReason,
        fn: async () => {
          if (stopped) return { ran: false, skippedReason: 'stopped' };
          const snapshot = await collectAuthoritativeActiveWorktrees({
            client: opts.client,
            store: opts.store,
            ...(opts.actorListTimeoutMs !== undefined ? { actorListTimeoutMs: opts.actorListTimeoutMs } : {}),
          });
          if (!snapshot.ok) {
            emit({
              event: `${eventPrefix}.worktree_gc_skipped`,
              level: 'warn',
              ts: Date.now(),
              runnerId: opts.runnerId,
              pid: process.pid,
              reason: snapshot.reason,
              ...(snapshot.error ? { error: snapshot.error } : {}),
            });
            return { ran: false, skippedReason: snapshot.reason };
          }

          // Keep the Runner's RPC snapshot on the same explicit instance root as
          // execd. If callers configured LEAF_WORKTREE_BASE_DIR without filling in
          // `opts.baseDir`, omitting this field would let an execd with a different
          // environment rediscover host-global xwt/temp roots.
          const envBaseDir = env.LEAF_WORKTREE_BASE_DIR?.trim();
          const baseDir = override?.baseDir ?? opts.baseDir ?? (envBaseDir || undefined);
          const extraBaseDirs = override?.extraBaseDirs ?? opts.extraBaseDirs;
          const minAgeMs = override?.minAgeMs ?? opts.minAgeMs;
          const dryRun = override?.dryRun ?? opts.dryRun;

          let detached = 0;
          const db = opts.store?.db;
          if (!dryRun && db?.location() && opts.execdClient.bgActive) {
            const { detachFinishedWorktrees } = await import('./resumable-worktree.ts');
            const result = await detachFinishedWorktrees({
              db, client: opts.client, execd: { bgActive: opts.execdClient.bgActive.bind(opts.execdClient) },
              env, roots: [...(baseDir ? [baseDir] : []), ...(extraBaseDirs ?? [])],
              cutoff: Date.now() - Math.max(0, minAgeMs ?? 60 * 60_000), afterId,
              onError: (actorId, reason) => emit({ event: `${eventPrefix}.worktree_detach_skipped`, actorId, reason }),
            });
            afterId = result.afterId;
            detached = result.detached;
          }

          const report = await pruneWithLiveRechecks(opts, snapshot, {
            ...(snapshot.sourceRepos.length > 0 ? { sourceRepos: snapshot.sourceRepos } : {}),
            ...(baseDir !== undefined ? { baseDir } : {}),
            ...(extraBaseDirs !== undefined ? { extraBaseDirs } : {}),
            ...(minAgeMs !== undefined ? { minAgeMs } : {}),
            ...(dryRun !== undefined ? { dryRun } : {}),
          });

          emit({
            event: `${eventPrefix}.worktree_gc`,
            ...(report.skippedReason ? { level: 'warn', reason: report.skippedReason } : {}),
            ts: Date.now(),
            runnerId: opts.runnerId,
            pid: process.pid,
            activeWorktrees: snapshot.activeWorktrees.length,
            actorCount: snapshot.actorCount,
            leaseCount: snapshot.leaseCount,
            scanned: report.scanned,
            detached,
            pruned: report.pruned.length,
            archived: report.archived.length,
            prunedBranches: report.prunedBranches?.length ?? 0,
            skippedActive: report.skippedActive.length,
            skippedRecent: report.skippedRecent.length,
            errors: report.errors.length,
          });

          return {
            ran: true, report, activeWorktrees: snapshot.activeWorktrees,
            ...(report.skippedReason ? { skippedReason: report.skippedReason } : {}),
          };
        },
      });
      if (!locked.acquired) {
        emit({
          event: `${eventPrefix}.worktree_gc_skipped`,
          ts: Date.now(),
          runnerId: opts.runnerId,
          pid: process.pid,
          reason: locked.reason,
        });
        return { ran: false, skippedReason: locked.reason };
      }
      if (locked.skippedByPeerCooldown) {
        emit({
          event: `${eventPrefix}.worktree_gc_skipped`,
          ts: Date.now(),
          runnerId: opts.runnerId,
          pid: process.pid,
          reason: 'recently_completed_by_peer',
          peerOwnerId: locked.peerOwnerId,
        });
        return { ran: false, skippedReason: 'recently_completed_by_peer' };
      }
      return locked.value;
    } catch (err) {
      emit({
        event: `${eventPrefix}.worktree_gc_failed`,
        level: 'warn',
        ts: Date.now(),
        runnerId: opts.runnerId,
        pid: process.pid,
        error: errorMessage(err),
      });
      return { ran: false, skippedReason: 'rpc_error' };
    }
  };

  const runOnce: WorktreeGcCoordinatorHandle['runOnce'] = (override) => {
    if (stopped || inFlight) {
      return Promise.resolve({ ran: false, skippedReason: stopped ? 'stopped' : 'in_flight' });
    }
    inFlight = true;
    const task = executePass(override).finally(() => {
      inFlight = false;
      if (activeRunPromise === task) activeRunPromise = null;
    });
    activeRunPromise = task;
    return task;
  };

  let initialTimer: ReturnType<typeof setTimeout> | null = null;
  let periodicTimer: ReturnType<typeof setInterval> | null = null;

  if (intervalMs > 0) {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      void runOnce({ respectPeerCooldown: true });
    }, initialDelayMs);
    initialTimer.unref?.();

    periodicTimer = setInterval(() => {
      void runOnce({ respectPeerCooldown: true });
    }, intervalMs);
    periodicTimer.unref?.();
  }

  return {
    runOnce,
    async whenIdle() {
      if (activeRunPromise) await activeRunPromise.catch(() => {});
    },
    stop() {
      stopped = true;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = null;
      }
    },
  };
}
