import type { StatementSync } from "node:sqlite";
import type { KernelDb } from "../../store/db.ts";
import type { TurnScheduler } from "../turn-scheduler.ts";
import {
  READY_ISSUE_OWNER_CLEARANCE_SQL,
  READY_ISSUE_SCHEDULE_AND_DEPS_SQL,
} from "../idle-sweep-sql.ts";
import {
  BRIEF_EXCERPT_SQL,
  DEFAULT_DISCOVERY_DISPATCH_WINDOW_MS,
  DEFAULT_DISCOVERY_PEAK_WINDOW_MS,
  DEFAULT_DISCOVERY_RUNNING_DURATION_MS,
  DEFAULT_DISCOVERY_SHADOW_MAX_PERSISTED,
  DISCOVERY_TRIGGER_SHADOW_META_KEY,
  type DiscoveryShadowOptions,
  type DiscoveryShadowRule,
  type Wave,
  type DiscoveryHintPayload,
  type DiscoveryShadowEvent,
  type ActiveDirectWorkerSample,
  normalizeNonNegativeMs,
  normalizePositiveInt,
  tryPrepare,
} from "./types.ts";
export class DiscoveryShadowBase {
  protected readonly db: KernelDb;
  protected readonly scheduler: TurnScheduler;
  protected readonly peakWindowMs: number;
  protected readonly dispatchWindowMs: number;
  protected readonly runningDurationMs: number;
  protected readonly liveHintEnabled: boolean;
  protected readonly maxPersistedEvents: number;
  protected readonly logStream: { write: (chunk: string) => unknown };
  protected readonly stmtMaxIssueNum: StatementSync;
  protected readonly stmtReadyTodoCount: StatementSync;
  protected readonly stmtRecentDelegates: StatementSync;
  protected readonly stmtLatestBriefByWorkers: StatementSync;
  protected readonly stmtRunningAttemptStartedAt: StatementSync | null;
  protected readonly stmtGetMeta: StatementSync | null;
  protected readonly stmtUpsertMeta: StatementSync | null;
  protected readonly stmtHasPendingDiscoveryHint: StatementSync | null;
  protected readonly peakDeque: Array<{ ts: number; count: number }> = [];
  protected readonly runningSinceByWorker = new Map<string, number>();
  protected cachedHintState: {
    rawVal: string | null;
    waves: Map<string, Wave>;
  } | null = null;
  protected inFlightTransitions = 0;
  protected matched = 0;
  protected totalLiveHintsEmitted = 0;
  protected readonly totalEventsByRule: Record<DiscoveryShadowRule, number> = {
    A: 0,
    B: 0,
  };
  constructor(
    db: KernelDb,
    scheduler: TurnScheduler,
    opts: DiscoveryShadowOptions = {},
  ) {
    this.db = db;
    this.scheduler = scheduler;
    this.peakWindowMs = normalizeNonNegativeMs(
      opts.peakWindowMs,
      DEFAULT_DISCOVERY_PEAK_WINDOW_MS,
    );
    this.dispatchWindowMs = normalizeNonNegativeMs(
      opts.dispatchWindowMs,
      DEFAULT_DISCOVERY_DISPATCH_WINDOW_MS,
    );
    this.runningDurationMs = normalizeNonNegativeMs(
      opts.runningDurationMs,
      DEFAULT_DISCOVERY_RUNNING_DURATION_MS,
    );
    this.liveHintEnabled = opts.liveHintEnabled !== false;
    this.maxPersistedEvents = normalizePositiveInt(
      opts.maxPersistedEvents,
      DEFAULT_DISCOVERY_SHADOW_MAX_PERSISTED,
    );
    this.logStream = opts.logStream ?? process.stdout;
    this.stmtMaxIssueNum = db.raw.prepare(
      "SELECT COALESCE(MAX(num), 0) AS num FROM issues",
    );
    this.stmtReadyTodoCount = db.raw.prepare(
      `SELECT COUNT(*) AS count FROM issues i WHERE i.status = 'todo' ${READY_ISSUE_OWNER_CLEARANCE_SQL} AND (i.assignee_id IS NULL OR TRIM(i.assignee_id) = '' OR i.assignee_id = ?) AND i.id NOT IN (SELECT value FROM json_each(?)) ${READY_ISSUE_SCHEDULE_AND_DEPS_SQL}`,
    );
    this.stmtRecentDelegates = db.raw.prepare(
      `SELECT ib.seq, ${BRIEF_EXCERPT_SQL} AS brief_excerpt FROM inbox ib JOIN actors w ON w.id = ib.target_actor_id WHERE ib.kind = 'delegate' AND ib.sender_id = ? AND w.kind = 'worker' AND w.parent_id = ib.sender_id AND ib.created_at > ? AND ib.created_at <= ? ORDER BY ib.seq DESC LIMIT 200`,
    );
    this.stmtLatestBriefByWorkers = db.raw.prepare(
      `SELECT a.value AS actor_id, (SELECT ${BRIEF_EXCERPT_SQL} FROM inbox ib WHERE ib.target_actor_id = a.value AND ib.sender_id = ? AND ib.kind IN ('delegate', 'message') AND ib.created_at <= ? ORDER BY ib.seq DESC LIMIT 1) AS brief_excerpt FROM json_each(?) a`,
    );
    this.stmtRunningAttemptStartedAt = tryPrepare(
      db,
      `SELECT started_at FROM turn_attempts WHERE actor_id = ? AND status = 'running' LIMIT 1`,
    );
    this.stmtGetMeta = tryPrepare(
      db,
      `SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`,
    );
    this.stmtUpsertMeta = tryPrepare(
      db,
      `INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at`,
    );
    this.stmtHasPendingDiscoveryHint = tryPrepare(
      db,
      `SELECT 1 AS ok FROM inbox WHERE target_actor_id = ? AND kind = 'discovery_hint' AND drained_at IS NULL LIMIT 1`,
    );
  }
}
