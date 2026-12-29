import type { DatabaseSync } from 'node:sqlite';
import {
  evaluateActorRuntimePoolCooldown,
  getEarliestRuntimePoolRetryAt,
  readRuntimeStateSnapshotSync,
  resolveDataDirFromSqliteDb,
  type ReadOnlyRuntimeStateSnapshot,
} from '../../platform/src/index.ts';
import type { RoActorRow } from './watermarks.ts';

export interface RoActorRuntimeState {
  kind: 'cooldown' | 'at_capacity' | 'retrying' | 'held' | 'waiting' | 'queued';
  reason?: string | null;
  retryAt?: number | null;
  attempt?: number | null;
  maxAttempts?: number | null;
  waitingCount?: number | null;
  waitingActors?: Array<{ id: string; name: string; status?: string }>;
  pendingInboxCount?: number | null;
  updatedAt?: number;
}

export type DispatchBlockCodeParser = (reason?: string | null) => string | undefined;

export interface ActorRuntimeProjectionOptions {
  /** Override `<dataDir>` containing Runner's `runtime-state.json` & `locks/`. Defaults to `dirname(state.db)`. */
  readonly dataDir?: string | null;
  /** Override explicit path to Runner's `runtime-state.json` (mainly for isolated tests). */
  readonly runtimeStatePath?: string | null;
  /** Optional parser normalizing CLI authorization denial reasons (e.g. `@leaf/node`'s `parseCliDispatchBlockCode`). */
  readonly parseDispatchBlockCode?: DispatchBlockCodeParser;
}

const TERMINAL_ACTOR_STATUSES = new Set(['exited', 'closed', 'killed']);
const CHUNK_SIZE = 400;

export const LATEST_TURN_ATTEMPT_FOR_ACTOR_SQL =
  `SELECT actor_id, attempt_id, attempt_num, max_attempts, status, failure_reason, updated_at
   FROM turn_attempts
   WHERE actor_id = ?
   ORDER BY lease_epoch DESC, updated_at DESC, attempt_id DESC
   LIMIT 1`;

export const TURN_ATTEMPT_INBOX_STATS_BY_ATTEMPT_SQL =
  `SELECT
     COUNT(*) AS total_links,
     SUM(CASE WHEN i.drained_at IS NULL AND i.deliver_at <= ? AND i.read_urgency != 'next' THEN 1 ELSE 0 END) AS active_links
   FROM turn_attempt_inbox tai
   LEFT JOIN inbox i ON i.seq = tai.inbox_seq
   WHERE tai.actor_id = ?
     AND tai.attempt_id = ?`;

interface ParsedStatusTag {
  kind: 'cooldown' | 'at_capacity' | 'retrying' | 'held';
  retryAt: number | null;
  attempt: number | null;
  maxAttempts: number | null;
  reason: string | null;
}

const STRUCTURED_TAG_RE =
  /^\s*\[(cooldown|at_capacity|retrying|circuit_open|turn_failed(?:_exhausted)?|model_404|fatal_4xx)([^\]]*)\]\s*(.*)$/i;

export function parseActorStatusLineTag(
  statusLine: string | null | undefined,
  parseDispatchBlockCode?: DispatchBlockCodeParser,
): ParsedStatusTag | null {
  if (typeof statusLine !== 'string') return null;
  const trimmed = statusLine.trim();
  if (!trimmed) return null;
  const match = STRUCTURED_TAG_RE.exec(trimmed);
  if (!match) return null;
  const tag = (match[1] ?? '').toLowerCase();
  const attrs = match[2] ?? '';
  const tail = (match[3] ?? '').trim() || null;

  const untilMatch = /\buntil=(\d{10,16})\b/i.exec(attrs);
  const retryAt = untilMatch?.[1] ? Number.parseInt(untilMatch[1], 10) : null;
  const ratioMatch = /\b(\d+)\/(\d+)\b/.exec(attrs);
  const attemptMatch = ratioMatch ? null : /\bx(\d+)\b/i.exec(attrs);
  const attempt = ratioMatch?.[1]
    ? Number.parseInt(ratioMatch[1], 10)
    : attemptMatch?.[1]
      ? Number.parseInt(attemptMatch[1], 10)
      : null;
  const maxAttempts = ratioMatch?.[2] ? Number.parseInt(ratioMatch[2], 10) : null;

  if (tag === 'at_capacity') {
    return { kind: 'at_capacity', retryAt, attempt, maxAttempts, reason: tail ?? 'all_at_capacity' };
  }
  if (tag === 'cooldown' || tag === 'circuit_open') {
    return { kind: 'cooldown', retryAt, attempt, maxAttempts, reason: tail ?? tag };
  }
  if (tag === 'retrying') {
    return { kind: 'retrying', retryAt, attempt, maxAttempts, reason: tail ?? 'retrying' };
  }
  const denial = tag === 'turn_failed' && parseDispatchBlockCode?.(tail);
  if (denial) return { kind: 'held', reason: denial, retryAt: null, attempt: null, maxAttempts: null };
  if (tag === 'turn_failed' && tail && /\b(429|rate_limit|all_cooldown|quota|cooldown|too_many_requests)\b/i.test(tail)) {
    return { kind: 'cooldown', retryAt, attempt, maxAttempts, reason: tail };
  }
  return null;
}

function queryChunks<T>(
  db: DatabaseSync,
  ids: readonly string[],
  buildSql: (placeholders: string) => string,
  extraBefore: readonly (string | number)[] = [],
  extraAfter: readonly (string | number)[] = [],
): T[] {
  if (ids.length === 0) return [];
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
    const chunk = ids.slice(i, i + CHUNK_SIZE);
    const ph = chunk.map(() => '?').join(', ');
    try {
      const rows = db.prepare(buildSql(ph)).all(...extraBefore, ...chunk, ...extraAfter) as unknown as T[];
      for (const r of rows) out.push(r);
    } catch {
      return out;
    }
  }
  return out;
}

/**
 * Batch-projects honest, read-only runtime/scheduler state for actors in `/api/bootstrap` and `/api/sync`:
 *   - `held` (with `hold_reason` / `status_line`)
 *   - `cooldown` (429 / `all_cooldown` / `provider_circuit_open` / active Runner `runtime-state.json` pool or model-family cooldown with `retryAt`)
 *   - `at_capacity` (`all_at_capacity` / `runtime_at_capacity`)
 *   - `retrying` (active retry attempt N of M from `status_line` or latest failed `turn_attempts` with pending inbox)
 *   - `waiting` (active child workers `running`/`waiting` or pending `actor_waits`)
 *   - `queued` (undrained deliverable inbox messages waiting for runner pickup)
 *
 * Returns `null` (omitted) for running, terminal, or genuinely idle actors with no pending work.
 */
export function batchProjectActorRuntimeStates(
  db: DatabaseSync,
  actors: readonly RoActorRow[],
  nowMs: number = Date.now(),
  opts?: ActorRuntimeProjectionOptions,
): Map<string, RoActorRuntimeState> {
  const result = new Map<string, RoActorRuntimeState>();
  const nonTerminal = actors.filter((a) => !TERMINAL_ACTOR_STATUSES.has(a.status) && a.status !== 'running');
  if (nonTerminal.length === 0) return result;

  const parseDispatchBlockCode = opts?.parseDispatchBlockCode;
  const actorIds = nonTerminal.map((a) => a.id);

  // 1. Undrained deliverable inbox per actor (drives `queued` + validates retrying/slot cooldown relevance)
  const pendingInboxByActor = new Map<string, { count: number; oldestAt: number }>();
  for (const row of queryChunks<{ target_actor_id: string; cnt: number; oldest_at: number }>(
    db,
    actorIds,
    (ph) =>
      `SELECT target_actor_id, COUNT(*) AS cnt, MIN(created_at) AS oldest_at
       FROM inbox
       WHERE drained_at IS NULL
         AND deliver_at <= ?
         AND read_urgency != 'next'
         AND target_actor_id IN (${ph})
       GROUP BY target_actor_id`,
    [nowMs],
  )) {
    const cnt = Number(row.cnt ?? 0);
    if (cnt > 0) {
      pendingInboxByActor.set(row.target_actor_id, { count: cnt, oldestAt: Number(row.oldest_at ?? nowMs) });
    }
  }

  // 2. Active child workers (`running` or `waiting`) per parent actor
  const activeChildrenByParent = new Map<string, Array<{ id: string; name: string; status: string }>>();
  for (const row of queryChunks<{ id: string; name: string; parent_id: string; status: string }>(
    db,
    actorIds,
    (ph) =>
      `SELECT id, name, parent_id, status
       FROM actors
       WHERE parent_id IN (${ph})
         AND status IN ('running', 'waiting')
         AND kind = 'worker'
       ORDER BY updated_at DESC`,
  )) {
    let list = activeChildrenByParent.get(row.parent_id);
    if (!list) activeChildrenByParent.set(row.parent_id, (list = []));
    if (list.length < 6) list.push({ id: row.id, name: row.name || row.id, status: row.status });
  }

  // 3. Pending `actor_waits` per actor (agent / issue / until)
  const pendingWaitsByActor = new Map<
    string,
    { count: number; nextUntilAt: number | null; hint: string | null }
  >();
  for (const row of queryChunks<{
    actor_id: string;
    wait_kind: string;
    until_at: number | null;
    next_hint: string | null;
  }>(
    db,
    actorIds,
    (ph) =>
      `SELECT actor_id, wait_kind, until_at, next_hint
       FROM actor_waits
       WHERE status = 'waiting'
         AND wait_kind != 'owner'
         AND actor_id IN (${ph})
       ORDER BY created_at ASC`,
  )) {
    const cur = pendingWaitsByActor.get(row.actor_id) ?? { count: 0, nextUntilAt: null, hint: null };
    cur.count += 1;
    if (typeof row.until_at === 'number' && Number.isFinite(row.until_at) && row.until_at > nowMs) {
      cur.nextUntilAt = cur.nextUntilAt === null ? row.until_at : Math.min(cur.nextUntilAt, row.until_at);
    }
    if (!cur.hint && typeof row.next_hint === 'string' && row.next_hint.trim()) {
      cur.hint = row.next_hint.trim().slice(0, 120);
    }
    pendingWaitsByActor.set(row.actor_id, cur);
  }

  // 4. Latest `turn_attempts` row per actor (regardless of status) for actors with pending inbox.
  //    Only a latest row in ('failed', 'interrupted') with remaining retries — not superseded by a newer
  //    completed/settled attempt and still relevant to currently undrained inbox — projects retrying/cooldown.
  const pendingInboxActorIds = [...pendingInboxByActor.keys()];
  const actorsWithAttempts = new Set<string>();
  const latestRetryAttemptByActor = new Map<
    string,
    { attempt: number; maxAttempts: number; reason: string | null; updatedAt: number }
  >();
  if (pendingInboxActorIds.length > 0) {
    type LatestAttemptRow = {
      actor_id: string;
      attempt_id: string;
      attempt_num: number;
      max_attempts: number;
      status: string;
      failure_reason: string | null;
      updated_at: number;
    };
    const candidateRetryRows: Array<{
      actorId: string;
      attemptId: string;
      attempt: number;
      maxAttempts: number;
      reason: string | null;
      updatedAt: number;
    }> = [];
    try {
      const stmtLatest = db.prepare(LATEST_TURN_ATTEMPT_FOR_ACTOR_SQL);
      for (const actorId of pendingInboxActorIds) {
        const row = stmtLatest.get(actorId) as LatestAttemptRow | undefined;
        if (!row) continue;
        actorsWithAttempts.add(actorId);
        const denied = row.status === 'released' && parseDispatchBlockCode?.(row.failure_reason);
        if (!denied && row.status !== 'failed' && row.status !== 'interrupted') continue;
        const attempt = Number(row.attempt_num ?? 0);
        const maxAttempts = Number(row.max_attempts ?? 3);
        if (denied || (attempt > 0 && attempt < maxAttempts)) {
          candidateRetryRows.push({
            actorId: row.actor_id,
            attemptId: row.attempt_id,
            attempt,
            maxAttempts,
            reason: row.failure_reason ?? null,
            updatedAt: Number(row.updated_at ?? nowMs),
          });
        }
      }
    } catch {
      // ignore on minimal/legacy schema without turn_attempts
    }

    if (candidateRetryRows.length > 0) {
      let stmtLinkStats: ReturnType<DatabaseSync['prepare']> | null = null;
      try {
        stmtLinkStats = db.prepare(TURN_ATTEMPT_INBOX_STATS_BY_ATTEMPT_SQL);
      } catch {
        // ignore on minimal/legacy schema without turn_attempt_inbox
      }

      for (const cand of candidateRetryRows) {
        const pendingInbox = pendingInboxByActor.get(cand.actorId);
        if (!pendingInbox) continue;
        let linkStats: { total: number; active: number } | undefined;
        if (stmtLinkStats) {
          try {
            const linkRow = stmtLinkStats.get(nowMs, cand.actorId, cand.attemptId) as
              | { total_links?: number | null; active_links?: number | null }
              | undefined;
            if (linkRow) {
              linkStats = {
                total: Number(linkRow.total_links ?? 0),
                active: Number(linkRow.active_links ?? 0),
              };
            }
          } catch {
            // ignore on minimal/legacy schema
          }
        }
        const relevantToPendingInbox = linkStats && linkStats.total > 0
          ? linkStats.active > 0
          : cand.updatedAt >= pendingInbox.oldestAt;
        if (!relevantToPendingInbox) continue;
        latestRetryAttemptByActor.set(cand.actorId, {
          attempt: cand.attempt,
          maxAttempts: cand.maxAttempts,
          reason: cand.reason,
          updatedAt: cand.updatedAt,
        });
      }
    }
  }

  // 5. Passive read-only snapshot of Runner's SSOT `runtime-state.json` (+ `locks/runtime-halted-*.json`),
  //    consulted per actor pool + modelFamily (`cooldownByFamily` / `cooldownUntil`) when pending inbox exists.
  let runtimeStateSnapshot: ReadOnlyRuntimeStateSnapshot | null = null;
  if (pendingInboxActorIds.length > 0) {
    const dataDir = opts?.dataDir !== undefined ? opts.dataDir : resolveDataDirFromSqliteDb(db);
    if (dataDir || opts?.runtimeStatePath) {
      runtimeStateSnapshot = readRuntimeStateSnapshotSync({
        dataDir,
        runtimeStatePath: opts?.runtimeStatePath,
        nowMs,
      });
    }
  }

  for (const actor of nonTerminal) {
    const updatedAt = Number(actor.updated_at ?? 0) || nowMs;
    if (actor.status === 'held') {
      const reason =
        (typeof actor.status_line === 'string' && actor.status_line.trim()) ||
        (typeof actor.hold_reason === 'string' && actor.hold_reason.trim()) ||
        'user';
      result.set(actor.id, { kind: 'held', reason, updatedAt });
      continue;
    }

    const pendingInbox = pendingInboxByActor.get(actor.id);
    const parsedTag = parseActorStatusLineTag(actor.status_line, parseDispatchBlockCode);
    const retryAttempt = latestRetryAttemptByActor.get(actor.id);
    // Prefer the kernel's link to this input. A stale status line cannot
    // hold a new batch after the denied input was withdrawn or drained.
    const denial = parseDispatchBlockCode?.(retryAttempt?.reason) ??
      (parsedTag?.kind === 'held' && !actorsWithAttempts.has(actor.id) &&
       pendingInbox && updatedAt >= pendingInbox.oldestAt ? parsedTag.reason : null);
    if (pendingInbox && denial) {
      result.set(actor.id, { kind: 'held', reason: denial, pendingInboxCount: pendingInbox.count,
        updatedAt: retryAttempt?.updatedAt ?? updatedAt });
      continue;
    }

    // Honor active structured cooldown / at_capacity / retrying status_line tags
    if (parsedTag && parsedTag.kind !== 'held' && (parsedTag.retryAt === null || parsedTag.retryAt > nowMs || Boolean(pendingInbox))) {
      result.set(actor.id, {
        kind: parsedTag.kind,
        reason: parsedTag.reason,
        ...(parsedTag.retryAt !== null ? { retryAt: parsedTag.retryAt } : {}),
        ...(parsedTag.attempt !== null
          ? { attempt: parsedTag.attempt }
          : retryAttempt
            ? { attempt: retryAttempt.attempt }
            : {}),
        ...(parsedTag.maxAttempts !== null
          ? { maxAttempts: parsedTag.maxAttempts }
          : retryAttempt
            ? { maxAttempts: retryAttempt.maxAttempts }
            : {}),
        ...(pendingInbox ? { pendingInboxCount: pendingInbox.count } : {}),
        updatedAt,
      });
      continue;
    }

    const poolCooldown =
      pendingInbox && runtimeStateSnapshot
        ? evaluateActorRuntimePoolCooldown(runtimeStateSnapshot, actor.model, nowMs)
        : null;
    if (pendingInbox && poolCooldown !== null) {
      result.set(actor.id, {
        kind: 'cooldown',
        reason: poolCooldown.reason,
        retryAt: poolCooldown.retryAt,
        ...(retryAttempt
          ? { attempt: retryAttempt.attempt + 1, maxAttempts: retryAttempt.maxAttempts }
          : {}),
        pendingInboxCount: pendingInbox.count,
        updatedAt,
      });
      continue;
    }

    if (pendingInbox && retryAttempt) {
      const isCooldownReason = Boolean(
        retryAttempt.reason &&
          /\b(429|rate_limit|all_cooldown|quota|cooldown|too_many_requests)\b/i.test(retryAttempt.reason),
      );
      result.set(actor.id, {
        kind: isCooldownReason ? 'cooldown' : 'retrying',
        reason: retryAttempt.reason,
        attempt: retryAttempt.attempt + 1,
        maxAttempts: retryAttempt.maxAttempts,
        pendingInboxCount: pendingInbox.count,
        updatedAt: retryAttempt.updatedAt,
      });
      continue;
    }

    const children = activeChildrenByParent.get(actor.id);
    const waits = pendingWaitsByActor.get(actor.id);
    if ((children && children.length > 0) || (waits && waits.count > 0) || actor.status === 'waiting') {
      const waitingCount = Math.max(children?.length ?? 0, waits?.count ?? 0);
      result.set(actor.id, {
        kind: 'waiting',
        ...(waitingCount > 0 ? { waitingCount } : {}),
        ...(children && children.length > 0 ? { waitingActors: children } : {}),
        ...(waits?.nextUntilAt ? { retryAt: waits.nextUntilAt } : {}),
        ...(waits?.hint ? { reason: waits.hint } : {}),
        ...(pendingInbox ? { pendingInboxCount: pendingInbox.count } : {}),
        updatedAt,
      });
      continue;
    }

    if (pendingInbox) {
      result.set(actor.id, {
        kind: 'queued',
        pendingInboxCount: pendingInbox.count,
        updatedAt: pendingInbox.oldestAt,
      });
    }
  }

  return result;
}

/**
 * Returns the earliest future `retryAt` (> `nowMs`) across active actor cooldowns/retries,
 * or `null` when none exists. Used to cap `/api/bootstrap` and `/api/sync` response cache TTLs.
 */
export function queryEarliestActorRuntimeRetryAt(
  db: DatabaseSync,
  nowMs: number = Date.now(),
  opts?: ActorRuntimeProjectionOptions,
): number | null {
  let minAt = Number.POSITIVE_INFINITY;
  try {
    const rows = db
      .prepare(
        `SELECT status_line FROM actors
         WHERE status NOT IN ('exited', 'closed', 'killed', 'running')
           AND status_line IS NOT NULL
           AND status_line LIKE '%until=%'`,
      )
      .all() as unknown as Array<{ status_line: string | null }>;
    for (const r of rows) {
      const parsed = parseActorStatusLineTag(r.status_line, opts?.parseDispatchBlockCode);
      if (parsed?.retryAt && parsed.retryAt > nowMs && parsed.retryAt < minAt) {
        minAt = parsed.retryAt;
      }
    }
  } catch {
    // ignore on minimal/legacy schema
  }
  const dataDir = opts?.dataDir !== undefined ? opts.dataDir : resolveDataDirFromSqliteDb(db);
  if (dataDir || opts?.runtimeStatePath) {
    const snapshot = readRuntimeStateSnapshotSync({
      dataDir,
      runtimeStatePath: opts?.runtimeStatePath,
      nowMs,
    });
    const poolMinAt = getEarliestRuntimePoolRetryAt(snapshot, nowMs);
    if (poolMinAt !== null && poolMinAt > nowMs && poolMinAt < minAt) {
      minAt = poolMinAt;
    }
  }
  try {
    const waitRow = db
      .prepare(
        `SELECT MIN(until_at) AS min_until
         FROM actor_waits
         WHERE status = 'waiting'
           AND wait_kind != 'owner'
           AND until_at IS NOT NULL
           AND until_at > ?`,
      )
      .get(nowMs) as { min_until?: number | null } | undefined;
    if (typeof waitRow?.min_until === 'number' && waitRow.min_until > nowMs && waitRow.min_until < minAt) {
      minAt = waitRow.min_until;
    }
  } catch {
    // ignore on minimal/legacy schema
  }
  return Number.isFinite(minAt) ? Math.trunc(minAt) : null;
}
