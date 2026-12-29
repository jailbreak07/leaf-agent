// Read-only SQL conservation laws evaluated during compact-triggered Dream.
// Guarantees: zero LLM calls, zero external/upstream polling, zero DB writes, zero new tables, <25ms.
// Every check is individually guarded so missing optional tables or legacy schemas never break commits.

import type { DatabaseSync } from 'node:sqlite';
import {
  RELEASE_CANARY_ACTOR_ID,
  readRuntimeStateSnapshotSync,
  resolveDataDirFromSqliteDb,
  type ReadOnlyRuntimeEntryState,
} from '../../../../platform/src/index.ts';
import {
  aggregateStormFromSignals,
  aggregateTelemetryFromSignals,
  DREAM_SUBTREE_CTE as SUBTREE_CTE,
  NON_FAULT_ABORT_REASONS_SQL,
  scanInvariantSignalRows,
  type InvariantSignalTuple,
  type MessagesMetaSyncHint,
} from './dream-invariants-cache.ts';

const DAY_MS = 86_400_000;
const TELEMETRY_PRIMARY_WINDOW_MS = 2 * DAY_MS; // 48h primary alerting window
const TELEMETRY_BASELINE_WINDOW_MS = 7 * DAY_MS; // 7d legacy baseline window
const STORM_WINDOW_MS = DAY_MS;
const STORM_ACTIVE_WINDOW_MS = 2 * 3_600_000; // 2h active alerting window
const STORM_FLAP_WINDOW_MS = 30 * 60_000; // 30m recent-failure density window for flapping guard
const STORM_RECOVERY_CLEAN_STREAK = 3; // minimum consecutive clean turns proving early (<2h) recovery
const STORM_MAX_REQUIRED_CLEAN_STREAK = 10; // upper cap on sustained clean-turn proof after transient bursts
const STORM_TAIL_INSPECT_LIMIT = 32; // bounded descending turn inspection via idx_messages_actor_created
const MAX_SAMPLES = 5;
export const DREAM_INVARIANTS_TAIL_ROW_LIMIT = 5_000;
const TAIL_ROW_LIMIT = DREAM_INVARIANTS_TAIL_ROW_LIMIT;
const SYNC_SCAN_LIMIT = 4_000;

const TERMINAL_STORM_EXCLUDED_STATUSES = new Set(['closed', 'killed']);
const SYNTHETIC_ALERT_SENDERS = new Set(['harness', 'kernel', 'system', 'runner', 'scheduler']);
const STATUS_LINE_STORM_RE =
  /turn_failed_exhausted|turn_failed\s+x(?:[2-9]|\d{2,})|\[(?:circuit_open|model_404|fatal_4xx)\]/i;

export interface DreamInvariantScope {
  actorId: string;
  actorKind: string;
  projectId?: string | null;
}

export type ConservationLawName =
  | 'telemetry_conservation'
  | 'ownership_reachability'
  | 'restart_failure_storm'
  | 'local_quota_imbalance';

export type ConservationLawStatus = 'ok' | 'violation' | 'skipped';

export interface ConservationCheckResult {
  law: ConservationLawName;
  status: ConservationLawStatus;
  count: number;
  summary: string;
  samples: string[];
}

export interface ConservationReport {
  scopeLabel: string;
  checkedAt: number;
  checks: ConservationCheckResult[];
}

const skippedCheck = (law: ConservationLawName): ConservationCheckResult => ({
  law, status: 'skipped', count: 0, summary: 'table unavailable', samples: [],
});

const makeCheck = (
  law: ConservationLawName,
  count: number,
  okSummary: string,
  violationSummary: string,
  samples: string[],
): ConservationCheckResult => ({
  law, status: count > 0 ? 'violation' : 'ok', count, summary: count === 0 ? okSummary : violationSummary, samples,
});

const scopedQuery = <T>(
  db: DatabaseSync,
  isGlobal: boolean,
  actorId: string,
  sql: string,
  ...args: Array<string | number>
): T[] => (isGlobal ? db.prepare(sql).all(...args) : db.prepare(sql).all(actorId, ...args)) as T[];

export function extractRetryExhaustedActor(
  dedupKey: string | null,
  payloadStr: string,
  senderId: string | null | undefined,
  targetActorId?: string,
): string {
  try {
    const parsed = JSON.parse(payloadStr) as {
      actorId?: unknown;
      workerId?: unknown;
      targetId?: unknown;
    };
    for (const candidate of [parsed.actorId, parsed.workerId, parsed.targetId]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
  } catch { /* fall through */ }
  if (typeof dedupKey === 'string' && dedupKey.startsWith('turn_retry_exhausted:')) {
    const rest = dedupKey.slice('turn_retry_exhausted:'.length);
    const colon = rest.indexOf(':');
    const candidate = (colon >= 0 ? rest.slice(0, colon) : rest).trim();
    if (candidate) return candidate;
  }
  const trimmedSender = typeof senderId === 'string' ? senderId.trim() : '';
  if (trimmedSender && !SYNTHETIC_ALERT_SENDERS.has(trimmedSender.toLowerCase())) {
    return trimmedSender;
  }
  if (typeof targetActorId === 'string' && targetActorId.trim()) return targetActorId.trim();
  return trimmedSender;
}

function checkTelemetryConservation(
  signals: readonly InvariantSignalTuple[] | null,
  now: number,
): ConservationCheckResult {
  if (!signals) return skippedCheck('telemetry_conservation');
  const rows = aggregateTelemetryFromSignals(
    signals,
    now - TELEMETRY_PRIMARY_WINDOW_MS,
    now - TELEMETRY_BASELINE_WINDOW_MS,
    RELEASE_CANARY_ACTOR_ID,
  );
  const count48h = rows.reduce((acc, r) => acc + r.cnt48h, 0);
  const count7d = rows.reduce((acc, r) => acc + r.cnt7d, 0);
  const recentRows = rows.filter((r) => r.cnt48h > 0);
  const samples = recentRows.slice(0, MAX_SAMPLES).map((r) => `${r.actorId}(${r.cnt48h})`);
  const okSummary =
    count7d > 0
      ? `0 anomalies in 48h (${count7d} resolved legacy in 7d)`
      : '0 anomalies in 48h (0 in 7d)';
  const legacyCount = count7d - count48h;
  const violationSummary =
    legacyCount > 0
      ? `${count48h} assistant message(s) in 48h (${count7d} in 7d) with inputTokens>0 missing/zero contextTokens; actors: ${samples.join(', ')}`
      : `${count48h} assistant message(s) in 48h with inputTokens>0 missing/zero contextTokens; actors: ${samples.join(', ')}`;
  return makeCheck('telemetry_conservation', count48h, okSummary, violationSummary, samples);
}

function checkOwnershipReachability(
  db: DatabaseSync,
  scope: DreamInvariantScope,
  isGlobal: boolean,
): ConservationCheckResult {
  try {
    const sql = `${isGlobal ? '' : `${SUBTREE_CTE}\n`}SELECT i.id, i.assignee_id, a.id AS actor_exists, a.status AS actor_status
      FROM issues i LEFT JOIN actors a ON a.id = i.assignee_id
      WHERE ${isGlobal ? '' : 'i.assignee_id IN (SELECT id FROM subtree) AND '}i.status NOT IN ('done', 'cancelled')
        AND i.status IN ('todo', 'doing')
        AND i.assignee_id IS NOT NULL AND TRIM(i.assignee_id) != ''
        AND i.assignee_id != '${RELEASE_CANARY_ACTOR_ID}'
        AND (
          a.id IS NULL
          OR a.status IN ('exited', 'closed', 'killed')
          OR a.status = 'held'
        )
      ORDER BY i.priority ASC, i.updated_at DESC, i.id ASC`;
    const rows = (
      isGlobal
        ? db.prepare(sql).all()
        : db.prepare(sql).all(scope.actorId)
    ) as Array<{
      id: string;
      assignee_id: string;
      actor_exists: string | null;
      actor_status: string | null;
    }>;
    const samples = rows.slice(0, MAX_SAMPLES).map((r) => {
      if (!r.actor_exists) return `${r.id}[missing:${r.assignee_id}]`;
      return `${r.id}[${r.actor_status}:${r.assignee_id}]`;
    });
    return makeCheck(
      'ownership_reachability', rows.length,
      '0 unreachable or idle-sweep-mismatched open issues',
      `${rows.length} open issue(s) unreachable/mismatched: ${samples.join(', ')}`,
      samples,
    );
  } catch {
    return skippedCheck('ownership_reachability');
  }
}

function checkRestartFailureStorm(
  db: DatabaseSync,
  scope: DreamInvariantScope,
  isGlobal: boolean,
  now: number,
  signals: readonly InvariantSignalTuple[] | null,
  quarantinedActorIds?: ReadonlySet<string> | null,
): ConservationCheckResult {
  const cutoff = now - STORM_WINDOW_MS;
  const flapCutoff = now - STORM_FLAP_WINDOW_MS;
  const reasonsByActor = new Map<string, Set<string>>();
  const lastFailureAtByActor = new Map<string, number>();
  const recentFailureCountByActor = new Map<string, number>();
  const addReason = (actorId: string, reason: string) => {
    if (actorId === RELEASE_CANARY_ACTOR_ID) return;
    let set = reasonsByActor.get(actorId);
    if (!set) reasonsByActor.set(actorId, (set = new Set()));
    set.add(reason);
  };
  const recordFailureAt = (actorId: string, ts: number) => {
    if (actorId === RELEASE_CANARY_ACTOR_ID || !Number.isFinite(ts)) return;
    const prev = lastFailureAtByActor.get(actorId);
    if (prev === undefined || ts > prev) lastFailureAtByActor.set(actorId, ts);
  };
  const addRecentFailures = (actorId: string, delta: number) => {
    if (actorId === RELEASE_CANARY_ACTOR_ID || !Number.isFinite(delta) || delta <= 0) return;
    recentFailureCountByActor.set(actorId, (recentFailureCountByActor.get(actorId) ?? 0) + Math.floor(delta));
  };
  const ctePrefix = isGlobal ? '' : `${SUBTREE_CTE}\n`;
  let succeededSources = 0;

  // 1. actors.status_line storm patterns in 24h (exclude terminal actors whose updated_at was bumped on close/reap)
  try {
    const rows = scopedQuery<{ id: string; status_line: string }>(
      db, isGlobal, scope.actorId,
      `${ctePrefix}SELECT id, status_line FROM actors
       WHERE ${isGlobal ? '' : 'id IN (SELECT id FROM subtree) AND '}updated_at >= ?
         AND status NOT IN ('closed', 'killed', 'exited')
         AND status_line IS NOT NULL AND TRIM(status_line) != ''`,
      cutoff,
    );
    succeededSources += 1;
    for (const r of rows) if (STATUS_LINE_STORM_RE.test(r.status_line)) addReason(r.id, 'status_line');
  } catch { /* legacy guard */ }

  // 2. messages_meta structured failure markers via single-pass C bitmask + write-delta cache
  if (signals) {
    succeededSources += 1;
    const msgStormByActor = aggregateStormFromSignals(signals, cutoff, RELEASE_CANARY_ACTOR_ID, flapCutoff);
    for (const [actorId, acc] of msgStormByActor.entries()) {
      recordFailureAt(actorId, acc.lastAt);
      if (acc.recentCnt > 0) addRecentFailures(actorId, acc.recentCnt);
      if (acc.cnt >= 2 || acc.hasExhausted) {
        addReason(actorId, acc.hasExhausted ? `failures:${acc.cnt}/exhausted` : `failures:${acc.cnt}`);
      }
    }
  }

  // 3. inbox single-pass tail scan for turn.retry_exhausted alerts
  try {
    const alertScope = isGlobal
      ? ''
      : `AND COALESCE(
           CASE WHEN json_valid(i.payload) = 1 THEN COALESCE(
             CASE WHEN json_type(i.payload, '$.actorId') = 'text' THEN NULLIF(TRIM(json_extract(i.payload, '$.actorId')), '') END,
             CASE WHEN json_type(i.payload, '$.workerId') = 'text' THEN NULLIF(TRIM(json_extract(i.payload, '$.workerId')), '') END,
             CASE WHEN json_type(i.payload, '$.targetId') = 'text' THEN NULLIF(TRIM(json_extract(i.payload, '$.targetId')), '') END
           ) END,
           CASE WHEN i.dedup_key GLOB 'turn_retry_exhausted:*'
             THEN NULLIF(TRIM(substr(i.dedup_key, 22, instr(substr(i.dedup_key, 22) || ':', ':') - 1)), '') END,
           CASE WHEN LOWER(TRIM(COALESCE(i.sender_id, ''))) NOT IN ('', 'harness', 'kernel', 'system', 'runner', 'scheduler')
             THEN TRIM(i.sender_id) END,
           i.target_actor_id
         ) IN (SELECT id FROM subtree)`;
    const rows = scopedQuery<{ target_actor_id: string; sender_id: string; kind: string; dedup_key: string | null; payload: string; created_at: number }>(
      db, isGlobal, scope.actorId,
      `${ctePrefix}SELECT i.target_actor_id, i.sender_id, i.kind, i.dedup_key, i.payload, i.created_at
       FROM (SELECT seq FROM inbox ORDER BY seq DESC LIMIT ${TAIL_ROW_LIMIT}) top
       JOIN inbox i ON i.seq = top.seq
       WHERE i.created_at >= ?
         AND i.kind = 'alert'
         AND (
           i.dedup_key GLOB 'turn_retry_exhausted:*'
           OR CASE WHEN json_valid(i.payload) = 1 THEN json_extract(i.payload, '$.event') = 'turn.retry_exhausted' ELSE 0 END = 1
         )
         ${alertScope}`,
      cutoff,
    );
    succeededSources += 1;
    for (const r of rows) {
      const ts = Number(r.created_at);
      const actorId = extractRetryExhaustedActor(r.dedup_key, r.payload, r.sender_id, r.target_actor_id);
      addReason(actorId, 'retry_exhausted');
      recordFailureAt(actorId, ts);
      if (ts >= flapCutoff) addRecentFailures(actorId, 1);
    }
  } catch { /* legacy guard */ }

  // 4. sync_actions actor failure bursts in 24h (force idx_sync_actions_ts via +entity_type)
  try {
    const rows = scopedQuery<{ entity_id: string; cnt: number; last_at: number; recent_cnt: number }>(
      db, isGlobal, scope.actorId,
      `${ctePrefix}SELECT s.entity_id, COUNT(*) AS cnt, MAX(s.ts) AS last_at,
         SUM(CASE WHEN s.ts >= ? THEN 1 ELSE 0 END) AS recent_cnt
       FROM (SELECT entity_id, payload, ts FROM sync_actions WHERE ts >= ? AND +entity_type = 'actor' ORDER BY ts DESC LIMIT ${SYNC_SCAN_LIMIT}) s
       WHERE ${isGlobal ? '' : 's.entity_id IN (SELECT id FROM subtree) AND '}(
         lower(s.payload) LIKE '%turn_failed%' OR lower(s.payload) LIKE '%retry_exhausted%' OR lower(s.payload) LIKE '%account_fatal%'
       )
       GROUP BY s.entity_id HAVING COUNT(*) >= 2`,
      flapCutoff,
      cutoff,
    );
    succeededSources += 1;
    for (const r of rows) {
      addReason(r.entity_id, `sync_fail:${Number(r.cnt)}`);
      recordFailureAt(r.entity_id, Number(r.last_at));
      if (Number(r.recent_cnt) > 0) addRecentFailures(r.entity_id, Number(r.recent_cnt));
    }
  } catch { /* legacy guard */ }

  if (succeededSources === 0) return skippedCheck('restart_failure_storm');

  const actorStatusById = new Map<string, string>();
  if (reasonsByActor.size > 0) {
    const candidateIds = [...reasonsByActor.keys()];
    try {
      for (let offset = 0; offset < candidateIds.length; offset += 500) {
        const chunk = candidateIds.slice(offset, offset + 500);
        const placeholders = chunk.map(() => '?').join(', ');
        const statusRows = db
          .prepare(`SELECT id, status FROM actors WHERE id IN (${placeholders})`)
          .all(...chunk) as Array<{ id: string; status: string | null }>;
        for (const r of statusRows) {
          if (typeof r.status === 'string') actorStatusById.set(r.id, r.status);
        }
      }
    } catch { /* legacy guard */ }
  }

  const activeCutoff = now - STORM_ACTIVE_WINDOW_MS;
  const activeEntries: Array<[string, Set<string>]> = [];
  let recoveredCount = 0;
  let terminatedCount = 0;
  let cleanStreakStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let cleanStreakStmtInit = false;
  const countTrailingCleanTurns = (actorId: string, lastFailureAt: number): number => {
    if (!cleanStreakStmtInit) {
      cleanStreakStmtInit = true;
      try {
        cleanStreakStmt = db.prepare(
          `SELECT
             CASE
               WHEN COALESCE(json_valid(m.meta), 0) = 0 THEN 1
               WHEN COALESCE(json_extract(m.meta, '$.failed'), 0) != 1
                AND COALESCE(json_extract(m.meta, '$.aborted'), 0) != 1
                AND COALESCE(json_extract(m.meta, '$.timedOut'), 0) != 1
                AND json_extract(m.meta, '$.turnRetry') IS NULL
                AND json_extract(m.meta, '$.accountFatal') IS NULL
               THEN 1
               WHEN COALESCE(json_extract(m.meta, '$.timedOut'), 0) = 1
                 OR json_extract(m.meta, '$.accountFatal') IS NOT NULL
                 OR (
                   (COALESCE(json_extract(m.meta, '$.failed'), 0) = 1 OR json_extract(m.meta, '$.turnRetry') IS NOT NULL)
                   AND (
                     COALESCE(json_extract(m.meta, '$.turnRetry.exhausted'), 0) = 1
                     OR COALESCE(
                       NULLIF(json_extract(m.meta, '$.abortReason'), ''),
                       NULLIF(json_extract(m.meta, '$.turnRetry.reason'), ''),
                       ''
                     ) NOT IN (${NON_FAULT_ABORT_REASONS_SQL})
                   )
                 )
               THEN -1
               ELSE 0
             END AS turn_state
           FROM messages_meta m
           WHERE m.actor_id = ? AND m.created_at > ?
             AND m.role = 'assistant' AND m.kind IN ('assistant', 'delegate')
           ORDER BY m.created_at DESC, m.rowid DESC
           LIMIT ${STORM_TAIL_INSPECT_LIMIT}`,
        );
      } catch {
        cleanStreakStmt = null;
      }
    }
    if (!cleanStreakStmt) return 0;
    try {
      const rows = cleanStreakStmt.all(actorId, lastFailureAt) as Array<{ turn_state: number }>;
      let streak = 0;
      for (const row of rows) {
        const st = Number(row.turn_state);
        if (st < 0) break;
        if (st > 0) streak += 1;
      }
      return streak;
    } catch {
      return 0;
    }
  };

  for (const [actorId, reasons] of reasonsByActor.entries()) {
    const lastFailureAt = lastFailureAtByActor.get(actorId);
    const actorStatus = actorStatusById.get(actorId);
    const isTerminated =
      (actorStatus !== undefined && TERMINAL_STORM_EXCLUDED_STATUSES.has(actorStatus)) ||
      (actorStatus === 'exited' && (lastFailureAt === undefined || lastFailureAt < activeCutoff));
    if (isTerminated) {
      terminatedCount += 1;
      continue;
    }
    const isQuarantined = Boolean(quarantinedActorIds?.has(actorId));
    const isUnhealthyStatus =
      actorStatus === 'held' || actorStatus === 'exited';
    let isRecovered = false;
    if (!reasons.has('status_line') && !isQuarantined && !isUnhealthyStatus && lastFailureAt !== undefined) {
      const trailingClean = countTrailingCleanTurns(actorId, lastFailureAt);
      if (lastFailureAt < activeCutoff) {
        isRecovered = trailingClean >= 1;
      } else {
        const recentFails = recentFailureCountByActor.get(actorId) ?? 0;
        const requiredStreak = Math.min(
          STORM_MAX_REQUIRED_CLEAN_STREAK,
          recentFails >= STORM_RECOVERY_CLEAN_STREAK ? recentFails + 1 : STORM_RECOVERY_CLEAN_STREAK,
        );
        isRecovered = trailingClean >= requiredStreak;
      }
    }
    if (isRecovered) recoveredCount += 1;
    else activeEntries.push([actorId, reasons]);
  }

  const ordered = activeEntries.sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
  const samples = ordered.slice(0, MAX_SAMPLES).map(([id, reasons]) => `${id}(${[...reasons].join('+')})`);
  const resolvedParts: string[] = [];
  if (recoveredCount > 0) resolvedParts.push(`${recoveredCount} recovered`);
  if (terminatedCount > 0) resolvedParts.push(`${terminatedCount} terminated`);
  const resolvedSuffix = resolvedParts.length > 0 ? ` (${resolvedParts.join(', ')} in 24h)` : '';
  const okSummary = `0 active failure storms${resolvedSuffix}`;
  const violationSummary = `${ordered.length} active failure storm(s)${resolvedSuffix}: ${samples.join(', ')}`;
  return makeCheck('restart_failure_storm', ordered.length, okSummary, violationSummary, samples);
}

function describeAccountStress(slot: ReadOnlyRuntimeEntryState, now: number): string | null {
  if (slot.haltedAt !== null) {
    return `${slot.id}:halted_fatal${slot.haltErrorCode ? `/${slot.haltErrorCode}` : ''}`;
  }
  if (slot.authQuarantinedUntil !== null && slot.authQuarantinedUntil > now) {
    return `${slot.id}:auth_required${slot.authQuarantineErrorCode ? `/${slot.authQuarantineErrorCode}` : ''}`;
  }
  if (slot.cooldownUntil !== null && slot.cooldownUntil > now) {
    return `${slot.id}:cooldown/429`;
  }
  return null;
}

function isHardDegradedSlot(slot: ReadOnlyRuntimeEntryState, now: number): boolean {
  return (
    slot.haltedAt !== null ||
    (slot.authQuarantinedUntil !== null && slot.authQuarantinedUntil > now)
  );
}

function checkLocalQuotaImbalance(
  db: DatabaseSync,
  now: number,
  runtimeOpts?: { dataDir?: string | null; runtimeStatePath?: string | null },
): ConservationCheckResult {
  const imbalances: string[] = [];
  let succeededSources = 0;

  // 1. Passive read-only inspection of Runner's SSOT `runtime-state.json` (+ `locks/runtime-halted-*.json`),
  //    checking both account-wide and per-model-family (`cooldownByFamily`) degradation/imbalance.
  const dataDir =
    runtimeOpts?.dataDir !== undefined ? runtimeOpts.dataDir : resolveDataDirFromSqliteDb(db);
  if (dataDir || runtimeOpts?.runtimeStatePath) {
    const runtimeSnapshot = readRuntimeStateSnapshotSync({
      dataDir,
      runtimeStatePath: runtimeOpts?.runtimeStatePath,
      nowMs: now,
    });
    if (runtimeSnapshot.present) {
      succeededSources += 1;
      for (const [pool, slots] of runtimeSnapshot.pools.entries()) {
        if (slots.length === 0) continue;

        // (a) Hard pool-wide degradation: every slot is permanently halted (403) or auth-quarantined
        if (slots.every((s) => isHardDegradedSlot(s, now))) {
          const desc = slots.slice(0, 3).map((s) => describeAccountStress(s, now)!).join(',');
          imbalances.push(`pool:${pool}(degraded=[${desc}])`);
          continue;
        }

        if (slots.length < 2) continue;

        // (b) Account-wide imbalance: actively degraded/cooling-down slots vs clean healthy siblings
        const accountStressed: Array<{ slot: ReadOnlyRuntimeEntryState; label: string }> = [];
        const accountCleanSiblings: ReadOnlyRuntimeEntryState[] = [];
        for (const s of slots) {
          const label = describeAccountStress(s, now);
          if (label) accountStressed.push({ slot: s, label });
          else accountCleanSiblings.push(s);
        }
        if (accountStressed.length > 0 && accountCleanSiblings.length > 0) {
          const stressedDesc = accountStressed.slice(0, 3).map((x) => x.label).join(',');
          const siblingDesc = accountCleanSiblings.slice(0, 3).map((s) => `${s.id}:healthy`).join(',');
          imbalances.push(`pool:${pool}(stressed=[${stressedDesc}],clean_siblings=[${siblingDesc}])`);
        }

        // (c) Per-model-family (`cooldownByFamily`) imbalance among account-healthy siblings only
        //     (never double-reporting slots already flagged for account-wide stress in step (b))
        if (accountCleanSiblings.length >= 2) {
          const activeFamilies = new Set<string>();
          for (const s of accountCleanSiblings) {
            if (!s.cooldownByFamily) continue;
            for (const [fam, cd] of Object.entries(s.cooldownByFamily)) {
              if (cd.cooldownUntil > now) activeFamilies.add(fam);
            }
          }
          for (const family of [...activeFamilies].sort((a, b) => a.localeCompare(b))) {
            const famStressed: string[] = [];
            const famCleanSiblings: ReadOnlyRuntimeEntryState[] = [];
            for (const s of accountCleanSiblings) {
              const famCd = s.cooldownByFamily?.[family];
              if (famCd && famCd.cooldownUntil > now) {
                famStressed.push(`${s.id}:cooldown/429`);
              } else {
                famCleanSiblings.push(s);
              }
            }
            if (famStressed.length > 0 && famCleanSiblings.length > 0) {
              const stressedDesc = famStressed.slice(0, 3).join(',');
              const siblingDesc = famCleanSiblings.slice(0, 3).map((s) => `${s.id}:healthy`).join(',');
              imbalances.push(`pool:${pool}/${family}(stressed=[${stressedDesc}],clean_siblings=[${siblingDesc}])`);
            }
          }
        }
      }
    }
  }

  // 2. Passive local read of engine_health (untouched healthy engines have no row -> flag any non-healthy row directly)
  try {
    const degraded = db
      .prepare(`SELECT engine, state, error_code FROM engine_health WHERE state != 'healthy' ORDER BY engine ASC`)
      .all() as Array<{ engine: string; state: string; error_code: string | null }>;
    succeededSources += 1;
    if (degraded.length > 0) {
      const desc = degraded.slice(0, 3).map((e) => `${e.engine}:${e.state}${e.error_code ? `/${e.error_code}` : ''}`).join(',');
      imbalances.push(`engines(degraded=[${desc}])`);
    }
  } catch { /* legacy guard */ }

  if (succeededSources === 0) return skippedCheck('local_quota_imbalance');
  const samples = imbalances.slice(0, MAX_SAMPLES);
  return makeCheck(
    'local_quota_imbalance', imbalances.length,
    '0 imbalanced pools/engines',
    `${imbalances.length} imbalanced pool/engine group(s): ${samples.join('; ')}`,
    samples,
  );
}

export function evaluateDreamConservationInvariants(
  db: DatabaseSync,
  scope: DreamInvariantScope,
  now: number = Date.now(),
  opts?: {
    syncHint?: MessagesMetaSyncHint | null;
    allowReadOnlySnapshotTx?: boolean;
    quarantinedActorIds?: ReadonlySet<string> | null;
    dataDir?: string | null;
    runtimeStatePath?: string | null;
  },
): ConservationReport {
  const isGlobal = scope.actorKind === 'root';
  const scopeProjectId = scope.projectId ?? null;
  const signals = scanInvariantSignalRows(
    db,
    SUBTREE_CTE,
    scope.actorId,
    isGlobal,
    now - TELEMETRY_BASELINE_WINDOW_MS,
    TAIL_ROW_LIMIT,
    opts?.syncHint,
    opts?.allowReadOnlySnapshotTx === true,
  );
  return {
    scopeLabel: isGlobal ? 'global' : `project:${scopeProjectId ?? scope.actorId}`,
    checkedAt: now,
    checks: [
      checkTelemetryConservation(signals, now),
      checkOwnershipReachability(db, scope, isGlobal),
      checkRestartFailureStorm(db, scope, isGlobal, now, signals, opts?.quarantinedActorIds),
      checkLocalQuotaImbalance(db, now, {
        dataDir: opts?.dataDir,
        runtimeStatePath: opts?.runtimeStatePath,
      }),
    ],
  };
}

export function hasDreamConservationViolations(report: ConservationReport): boolean {
  return report.checks.some((c) => c.status === 'violation');
}

export function formatConservationInvariantsBlock(report: ConservationReport): string {
  const checkedIso = new Date(report.checkedAt).toISOString();
  return [
    `<conservation-invariants scope="${report.scopeLabel}" checked_at="${checkedIso}">`,
    ...report.checks.map((c) => `- ${c.law}: ${c.status === 'ok' ? 'OK' : c.status === 'violation' ? 'VIOLATION' : 'SKIPPED'} (${c.summary})`),
    '</conservation-invariants>',
  ].join('\n');
}
