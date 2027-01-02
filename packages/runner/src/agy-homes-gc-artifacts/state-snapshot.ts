// Read-only state DB snapshot, single-actor in-lock recheck, and shared filesystem/segment helpers
// for `agy-homes` GC.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sanitizePersistentHomeSegment } from '../../../harness/src/index.ts';
import { assertRuntimeResource, RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';

export const SANITIZED_RELEASE_CANARY_HOME_SEG = sanitizePersistentHomeSegment(
  RELEASE_CANARY_ACTOR_ID,
  'actor',
);

const ONESHOT_DIR_RE = /^(?:dream|del)-.+$/;
export const PROTECTED_KINDS = new Set(['root', 'project']);
export const TERMINAL_STATUSES = new Set(['closed', 'exited', 'killed']);

// Retained idle archives and recoverable issue sessions still own their native session.
function protectedActorStatusSql(db: DatabaseSync): string {
  const hasIdleArchives = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idle_worker_archives' LIMIT 1").get(),
  );
  const hasIssueSessions = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'actor_issue_sessions' LIMIT 1").get(),
  );
  const clauses: string[] = [];
  if (hasIdleArchives) {
    clauses.push("(status = 'closed' AND EXISTS (SELECT 1 FROM idle_worker_archives WHERE actor_id = actors.id))");
  }
  if (hasIssueSessions) {
    clauses.push(
      "(status IN ('closed', 'exited') AND EXISTS (SELECT 1 FROM actor_issue_sessions b WHERE b.actor_id = actors.id AND b.role IN ('lead', 'candidate')))",
    );
  }
  return clauses.length > 0
    ? `CASE WHEN ${clauses.join(' OR ')} THEN 'idle' ELSE status END AS status`
    : 'status';
}

export interface AgyHomeCandidate {
  dirName: string;
  actorId: string;
  fullPath: string;
  actorStatus: string | null;
  actorKind: string | null;
  bytes: number;
  action: 'delete' | 'keep';
  reason: string;
}

export interface AgyHomeArtifactCandidate {
  dirName: string;
  actorId: string;
  kind: 'inactive_conversation' | 'bloated_summaries';
  sessionId?: string;
  paths: string[];
  bytes: number;
  action: 'delete' | 'keep';
  reason: string;
}

export interface ActorDbRow {
  id: string;
  kind: string;
  status: string;
  workDir: string | null;
}

export interface ActorSessionSnapshot {
  hasCompact: boolean;
  protectedSessionIds: Set<string>;
  supersededSessionIds: Set<string>;
}

export interface ConversationLineage {
  childrenByParent: Map<string, Set<string>>;
  parentsByChild: Map<string, Set<string>>;
}

export interface ResolvedSessionDisposition {
  protectedIds: Set<string>;
  supersededIds: Set<string>;
  protectedHasDescendants: boolean;
}

export interface DbSnapshot {
  actorsById: Map<string, ActorDbRow>;
  actorsBySanitizedSeg: Map<string, ActorDbRow>;
  protectedActorWorkDirs: Set<string>;
  sessionsAvailable: boolean;
  sessionsByActor: Map<string, ActorSessionSnapshot>;
}

export interface ScannedHomeDir {
  dirName: string;
  slotSeg: string | null;
  actorSeg: string;
  actorId: string;
  fullPath: string;
  depth: 1 | 2;
}

export interface PlannedConversationPrune {
  sessionId: string;
  dbFiles: string[];
  brainDir: string | null;
  bytes: number;
  newestMtimeMs: number;
}

export interface PlannedSummariesPrune {
  files: string[];
  bytes: number;
  newestMtimeMs: number;
}

export interface RecheckedActorState {
  status: string | null;
  sessionSnap: ActorSessionSnapshot;
}

export function isOneShotHomeSegment(seg: string): boolean {
  return (
    ONESHOT_DIR_RE.test(seg) ||
    seg === RELEASE_CANARY_ACTOR_ID ||
    seg === SANITIZED_RELEASE_CANARY_HOME_SEG
  );
}

/**
 * Guard against UID 0 EVER directly opening live SQLite WAL DBs in-process.
 * Even `{ readOnly: true }` in SQLite WAL mode can create a root-owned `-shm` file during a kernel
 * restart TOCTOU window, permanently locking out the DB owner service user (`EACCES`).
 */
export function canOpenStateDbReadOnly(dbPath: string, uid?: number): boolean {
  if (!dbPath || !fs.existsSync(dbPath)) return false;
  const effectiveUid =
    typeof uid === 'number'
      ? uid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : -1;
  return effectiveUid !== 0;
}

export function bestEffortRealpath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function computeDirSizeBytes(dirPath: string): number {
  let total = 0;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        try {
          total += fs.lstatSync(full).size;
        } catch {
          // Ignore disappearing temp files
        }
      }
    }
  }
  return total;
}

export function getDirNewestMtimeMs(dirPath: string): number {
  let newest = 0;
  try {
    newest = fs.lstatSync(dirPath).mtimeMs;
  } catch {
    return Date.now();
  }
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      try {
        const st = fs.lstatSync(path.join(dirPath, entry.name));
        if (st.mtimeMs > newest) newest = st.mtimeMs;
      } catch {
        // Ignore transient entries
      }
    }
  } catch {
    // Ignore unreadable listing
  }
  return newest;
}

/**
 * Matches `harness-session-continuity.ts:300` session-ID extraction priority exactly.
 * Intentionally excludes legacy `sessionId` (e.g. `"runner-6:s1954"`) so GC always protects
 * the real CLI resume target rather than a non-resumable legacy string.
 */
function extractSessionIdFromMeta(rawMeta: string | null): string | null {
  if (!rawMeta) return null;
  try {
    const parsed = JSON.parse(rawMeta) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    for (const key of ['agySessionId', 'externalSessionId', 'conversationId'] as const) {
      const val = parsed[key];
      if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    }
  } catch {
    // Ignore malformed JSON
  }
  return null;
}

/**
 * Walk each actor's history newest first. The first compact row divides the
 * two eras (including when timestamps tie). Stream the same classification
 * for the pre-lock sweep and the mandatory in-lock single-actor recheck.
 */
function queryActorSessionSnapshots(
  db: DatabaseSync,
  actorIds: readonly string[],
  nowMs: number,
  recentSessionGraceMs: number,
): Map<string, ActorSessionSnapshot> {
  const snapshots = new Map<string, ActorSessionSnapshot>();
  for (const id of actorIds) {
    snapshots.set(id, { hasCompact: false, protectedSessionIds: new Set(), supersededSessionIds: new Set() });
  }
  if (!actorIds.length) return snapshots;

  // Keep compact markers even with empty metadata, and escaped JSON keys
  // even when none of the literal names occurs in the serialized object.
  const rows = db.prepare(
    `SELECT actor_id, kind, meta, created_at FROM messages_meta
     WHERE actor_id IN (SELECT value FROM json_each(?))
       AND (kind = 'compact' OR instr(meta, 'agySessionId') OR instr(meta, 'externalSessionId')
            OR instr(meta, 'conversationId') OR instr(meta, '\\u'))
     ORDER BY actor_id DESC, created_at DESC, rowid DESC`,
  ).iterate(JSON.stringify(actorIds)) as Iterable<{
    actor_id: string; kind: string; meta: string | null; created_at: number;
  }>;

  let latestActor: string | undefined;
  for (const row of rows) {
    const snapshot = snapshots.get(row.actor_id)!;
    if (row.kind === 'compact') snapshot.hasCompact = true;
    const sid = extractSessionIdFromMeta(row.meta)?.toLowerCase();
    if (!sid) continue;

    const latest = !snapshot.hasCompact && row.kind !== 'turn_interrupted' && latestActor !== row.actor_id;
    if (latest) latestActor = row.actor_id;
    if (latest || (Number.isFinite(row.created_at) && nowMs - row.created_at < recentSessionGraceMs)) {
      snapshot.protectedSessionIds.add(sid);
      snapshot.supersededSessionIds.delete(sid);
    } else if (snapshot.hasCompact && !snapshot.protectedSessionIds.has(sid)) {
      snapshot.supersededSessionIds.add(sid);
    }
  }
  return snapshots;
}

export function loadStateDbSnapshot(
  dbPath: string,
  uid: number | undefined,
  nowMs: number,
  recentSessionGraceMs: number,
): DbSnapshot {
  assertRuntimeResource(dbPath, 'db', 'client');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`FAIL-CLOSED: State DB not found: ${dbPath}`);
  }
  if (!canOpenStateDbReadOnly(dbPath, uid)) {
    throw new Error(
      `FAIL-CLOSED: Refusing to open SQLite WAL DB "${dbPath}" as UID 0 (root) because read-only WAL open can create a root-owned -shm file and lock out the DB owner service user; run as the DB owner service user.`,
    );
  }

  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 10_000 });
  const actorsById = new Map<string, ActorDbRow>();
  const actorsBySanitizedSeg = new Map<string, ActorDbRow>();
  const protectedActorWorkDirs = new Set<string>();
  let sessionsByActor = new Map<string, ActorSessionSnapshot>();
  let sessionsAvailable = false;

  try {
    db.exec('PRAGMA query_only = ON;');
    const rows = db
      .prepare(`SELECT id, kind, ${protectedActorStatusSql(db)}, work_dir FROM actors`)
      .all() as Array<{ id: string; kind: string; status: string; work_dir: string | null }>;

    for (const row of rows) {
      const actor: ActorDbRow = { id: row.id, kind: row.kind, status: row.status, workDir: row.work_dir };
      actorsById.set(row.id, actor);
      actorsBySanitizedSeg.set(sanitizePersistentHomeSegment(row.id, 'actor'), actor);
      if (row.work_dir && (PROTECTED_KINDS.has(row.kind) || !TERMINAL_STATUSES.has(row.status) || row.id === 'root')) {
        protectedActorWorkDirs.add(path.resolve(row.work_dir));
        protectedActorWorkDirs.add(bestEffortRealpath(row.work_dir));
      }
    }

    const hasMessagesMeta = Boolean(
      db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'messages_meta' LIMIT 1`).get(),
    );
    if (hasMessagesMeta) {
      sessionsAvailable = true;
      const ids = [...actorsById.keys()].filter(id => !isOneShotHomeSegment(id));
      sessionsByActor = queryActorSessionSnapshots(db, ids, nowMs, recentSessionGraceMs);
    }
  } finally {
    db.close();
  }

  return { actorsById, actorsBySanitizedSeg, protectedActorWorkDirs, sessionsAvailable, sessionsByActor };
}

/**
 * Re-reads a single actor's live `status` and session snapshot from `state.db`
 * (read-only) while holding the persistent-home root lock so Pass 1 / Pass 2 pruning
 * never acts on a stale pre-lock DB snapshot. Returns `null` on DB/guard error (fail-closed).
 */
export function recheckActorStateReadOnly(
  dbPath: string,
  uid: number | undefined,
  actorId: string,
  nowMs: number,
  recentSessionGraceMs: number,
): RecheckedActorState | null {
  assertRuntimeResource(dbPath, 'db', 'client');
  if (!canOpenStateDbReadOnly(dbPath, uid)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 10_000 });
    db.exec('PRAGMA query_only = ON;');
    const actorRow = db
      .prepare(`SELECT ${protectedActorStatusSql(db)} FROM actors WHERE id = ? LIMIT 1`)
      .get(actorId) as { status?: string | null } | undefined;
    const status = typeof actorRow?.status === 'string' ? actorRow.status : null;

    const hasMessagesMeta = Boolean(
      db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'messages_meta' LIMIT 1`).get(),
    );
    const sessionSnap: ActorSessionSnapshot = hasMessagesMeta
      ? queryActorSessionSnapshots(db, [actorId], nowMs, recentSessionGraceMs).get(actorId)!
      : { hasCompact: false, protectedSessionIds: new Set(), supersededSessionIds: new Set() };

    return { status, sessionSnap };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}
