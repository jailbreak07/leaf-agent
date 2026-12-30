// Shared helpers for `agy-homes` GC: read-only state DB snapshot, home directory
// scanner, `conversation_summaries.db` lineage reader, and Pass 2 persistent-home
// artifact inspection / lock-guarded quarantine.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isStrictlyInsideRoot,
  makeQuarantinePath,
  markQuarantineInFlight,
  PERSISTENT_HOME_MARKER_DIRS,
  sanitizePersistentHomeSegment,
} from '../../harness/src/index.ts';
import { assertRuntimeResource, RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import { getErrnoCode } from './runner-primitives.ts';

export const SANITIZED_RELEASE_CANARY_HOME_SEG = sanitizePersistentHomeSegment(
  RELEASE_CANARY_ACTOR_ID,
  'actor',
);

const ONESHOT_DIR_RE = /^(?:dream|del)-.+$/;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONVERSATION_DB_FILE_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(?:-wal|-shm)?$/i;
const CONVERSATION_SUMMARIES_FILES = [
  'conversation_summaries.db',
  'conversation_summaries.db-wal',
  'conversation_summaries.db-shm',
] as const;
const PROTECTED_KINDS = new Set(['root', 'project']);
// A proven legacy idle close still owns its native session.
function protectedActorStatusSql(db: DatabaseSync): string {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idle_worker_archives'").get()
    ? "CASE WHEN status = 'closed' AND EXISTS (SELECT 1 FROM idle_worker_archives WHERE actor_id = actors.id) THEN 'idle' ELSE status END AS status"
    : 'status';
}

const TERMINAL_STATUSES = new Set(['closed', 'exited', 'killed']);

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

function bestEffortRealpath(p: string): string {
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

export interface RecheckedActorState {
  status: string | null;
  sessionSnap: ActorSessionSnapshot;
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

function addLineageEdge(
  childrenByParent: Map<string, Set<string>>,
  parentsByChild: Map<string, Set<string>>,
  rawParent: unknown,
  rawChild: unknown,
): void {
  if (typeof rawParent !== 'string' || typeof rawChild !== 'string') return;
  const parent = rawParent.trim().toLowerCase();
  const child = rawChild.trim().toLowerCase();
  if (!parent || !child || parent === child) return;
  let children = childrenByParent.get(parent);
  if (!children) {
    children = new Set();
    childrenByParent.set(parent, children);
  }
  children.add(child);
  let parents = parentsByChild.get(child);
  if (!parents) {
    parents = new Set();
    parentsByChild.set(child, parents);
  }
  parents.add(parent);
}

function toSqliteFileUri(filePath: string): string {
  const normalized = path.resolve(filePath).replace(/\\/g, '/');
  const encoded = normalized.replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23');
  return normalized.startsWith('/') ? `file:${encoded}` : `file:/${encoded}`;
}

/**
 * Reads `conversation_summaries.db` strictly read-only to construct the parent -> child
 * subagent/workflow conversation lineage graph from BOTH `conversation_summaries` and
 * (if present) `conversation_parents`.
 *
 * Fail-closed: returns `null` if the DB is missing, symlinked, unreadable, corrupt,
 * lacks the expected columns, or UID 0 prevents a safe read-only WAL open.
 */
export function readConversationLineageReadOnly(
  realCliDir: string,
  uid: number | undefined,
): ConversationLineage | null {
  const dbPath = path.join(realCliDir, 'conversation_summaries.db');
  try {
    const st = fs.lstatSync(dbPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (fs.realpathSync(path.dirname(dbPath)) !== realCliDir) return null;
  } catch {
    return null;
  }
  if (!canOpenStateDbReadOnly(dbPath, uid)) return null;

  // When no non-empty `-wal` sidecar exists, use `mode=ro&immutable=1` so reading a cleanly
  // checkpointed WAL-mode DB never creates `-wal`/`-shm` sidecars or mutates mtimes.
  // When a non-empty `-wal` file DOES exist, open normally read-only so all committed WAL
  // frames (e.g. recently spawned subagent rows) are included in the lineage graph.
  let hasNonEmptyWal = false;
  try {
    const walSt = fs.lstatSync(`${dbPath}-wal`);
    if (walSt.isSymbolicLink()) return null;
    if (walSt.isFile() && walSt.size > 0) hasNonEmptyWal = true;
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') return null;
  }

  let db: DatabaseSync | null = null;
  try {
    db = hasNonEmptyWal
      ? new DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 })
      : new DatabaseSync(`${toSqliteFileUri(dbPath)}?mode=ro&immutable=1`, { readOnly: true, timeout: 5_000 });
    db.exec('PRAGMA query_only = ON;');

    const summaryCols = db
      .prepare(`PRAGMA table_info(conversation_summaries)`)
      .all() as Array<{ name?: string }>;
    const summaryColNames = new Set(summaryCols.map((c) => c.name));
    if (!summaryColNames.has('conversation_id') || !summaryColNames.has('parent_conversation_id')) {
      return null;
    }

    const childrenByParent = new Map<string, Set<string>>();
    const parentsByChild = new Map<string, Set<string>>();

    const summaryRows = db
      .prepare(
        `SELECT conversation_id, parent_conversation_id FROM conversation_summaries
         WHERE parent_conversation_id IS NOT NULL AND parent_conversation_id != ''`,
      )
      .all() as Array<{ conversation_id?: string | null; parent_conversation_id?: string | null }>;
    for (const row of summaryRows) {
      addLineageEdge(childrenByParent, parentsByChild, row.parent_conversation_id, row.conversation_id);
    }

    const hasParentsTable = Boolean(
      db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents' LIMIT 1`).get(),
    );
    if (hasParentsTable) {
      const parentCols = db
        .prepare(`PRAGMA table_info(conversation_parents)`)
        .all() as Array<{ name?: string }>;
      const parentColNames = new Set(parentCols.map((c) => c.name));
      if (!parentColNames.has('conversation_id') || !parentColNames.has('parent_id')) {
        return null;
      }
      const parentRows = db
        .prepare(
          `SELECT conversation_id, parent_id FROM conversation_parents
           WHERE parent_id IS NOT NULL AND parent_id != ''`,
        )
        .all() as Array<{ conversation_id?: string | null; parent_id?: string | null }>;
      for (const row of parentRows) {
        addLineageEdge(childrenByParent, parentsByChild, row.parent_id, row.conversation_id);
      }
    }

    return { childrenByParent, parentsByChild };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * Expands `protectedSessionIds` and `supersededSessionIds` transitively through the
 * `conversation_summaries.db` parent -> child lineage graph.
 *
 * - Every transitive descendant of any protected session is protected.
 * - Only UUIDs positively reachable from `supersededSessionIds` (and NOT in `protectedIds`)
 *   are marked superseded; unknown/manual UUIDs are never in `supersededIds`.
 */
export function resolveSessionDisposition(
  sessionSnap: ActorSessionSnapshot,
  lineage: ConversationLineage,
): ResolvedSessionDisposition {
  const protectedIds = new Set<string>(sessionSnap.protectedSessionIds);
  let protectedHasDescendants = false;
  const pQueue = [...protectedIds];
  while (pQueue.length > 0) {
    const cur = pQueue.pop()!;
    const children = lineage.childrenByParent.get(cur);
    if (!children || children.size === 0) continue;
    protectedHasDescendants = true;
    for (const child of children) {
      if (!protectedIds.has(child)) {
        protectedIds.add(child);
        pQueue.push(child);
      }
    }
  }

  const supersededIds = new Set<string>();
  const sQueue: string[] = [];
  for (const sid of sessionSnap.supersededSessionIds) {
    if (!protectedIds.has(sid) && !supersededIds.has(sid)) {
      supersededIds.add(sid);
      sQueue.push(sid);
    }
  }
  while (sQueue.length > 0) {
    const cur = sQueue.pop()!;
    const children = lineage.childrenByParent.get(cur);
    if (!children) continue;
    for (const child of children) {
      if (protectedIds.has(child) || supersededIds.has(child)) continue;
      supersededIds.add(child);
      sQueue.push(child);
    }
  }

  return { protectedIds, supersededIds, protectedHasDescendants };
}

function resolveScannedActorId(seg: string, snapshot: DbSnapshot): string {
  const actor = snapshot.actorsById.get(seg) ?? snapshot.actorsBySanitizedSeg.get(seg);
  if (actor) return actor.id;
  return seg === SANITIZED_RELEASE_CANARY_HOME_SEG ? RELEASE_CANARY_ACTOR_ID : seg;
}

function dirHasDirectHomeMarker(dirPath: string): boolean {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .some((c) => c.isDirectory() && !c.isSymbolicLink() && PERSISTENT_HOME_MARKER_DIRS.has(c.name));
  } catch {
    return false;
  }
}

export function scanHomeDirs(realHomesDir: string, snapshot: DbSnapshot): ScannedHomeDir[] {
  const topDirents = fs
    .readdirSync(realHomesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const targets: ScannedHomeDir[] = [];
  for (const top of topDirents) {
    const topPath = path.join(realHomesDir, top.name);
    let allChildren: fs.Dirent[];
    try {
      const topLstat = fs.lstatSync(topPath);
      if (!topLstat.isDirectory() || topLstat.isSymbolicLink()) continue;
      allChildren = fs.readdirSync(topPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const hasDirectHomeMarker = allChildren.some(
      (c) => c.isDirectory() && !c.isSymbolicLink() && PERSISTENT_HOME_MARKER_DIRS.has(c.name),
    );
    const nonDotChildDirs = allChildren
      .filter((c) => c.isDirectory() && !c.isSymbolicLink() && !c.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));

    // A del-* or dream-* slot with persistent home markers in its children
    // must be scanned at depth 2 even though its name looks like a one-shot actor.
    const scanChildren = isOneShotHomeSegment(top.name)
      ? nonDotChildDirs.some((c) => dirHasDirectHomeMarker(path.join(topPath, c.name)))
      : !snapshot.actorsById.has(top.name) && !snapshot.actorsBySanitizedSeg.has(top.name) &&
        top.name !== 'root' && !hasDirectHomeMarker && nonDotChildDirs.length > 0;
    if (scanChildren) {
      for (const child of nonDotChildDirs) {
        targets.push({
          dirName: `${top.name}/${child.name}`,
          slotSeg: top.name,
          actorSeg: child.name,
          actorId: resolveScannedActorId(child.name, snapshot),
          fullPath: path.join(topPath, child.name),
          depth: 2,
        });
      }
    } else {
      targets.push({
        dirName: top.name,
        slotSeg: null,
        actorSeg: top.name,
        actorId: resolveScannedActorId(top.name, snapshot),
        fullPath: topPath,
        depth: 1,
      });
    }
  }
  return targets;
}

export function evaluateOneShotPrecheck(
  target: ScannedHomeDir,
  actor: ActorDbRow | undefined,
  snapshot: DbSnapshot,
  now: number,
  orphanMinAgeMs: number,
): string | null {
  const realCandidate = bestEffortRealpath(target.fullPath);
  if (snapshot.protectedActorWorkDirs.has(target.fullPath) || snapshot.protectedActorWorkDirs.has(realCandidate)) {
    return 'referenced_by_active_actor_work_dir';
  }
  if (actor) {
    if (actor.id === 'root' || PROTECTED_KINDS.has(actor.kind)) return `protected_kind:${actor.kind}`;
    if (!TERMINAL_STATUSES.has(actor.status)) return `active_or_non_terminal_status:${actor.status}`;
    return null;
  }
  if (now - getDirNewestMtimeMs(target.fullPath) < orphanMinAgeMs) return 'young_orphan_dir';
  return null;
}

export function inspectPersistentHomeArtifacts(opts: {
  realActorHome: string;
  myUid: number | null;
  uid?: number;
  sessionSnap: ActorSessionSnapshot;
  nowMs: number;
  inactiveConversationMinAgeMs: number;
  summariesMaxBytes: number;
  pruneInactiveConversations: boolean;
  pruneBloatedSummaries: boolean;
}): {
  realCliDir: string | null;
  conversations: PlannedConversationPrune[];
  summaries: PlannedSummariesPrune | null;
} {
  const empty = { realCliDir: null, conversations: [] as PlannedConversationPrune[], summaries: null as PlannedSummariesPrune | null };
  const cliDir = path.join(opts.realActorHome, '.gemini', 'antigravity-cli');
  let realCliDir: string;
  try {
    const cliStat = fs.lstatSync(cliDir);
    if (cliStat.isSymbolicLink() || !cliStat.isDirectory()) return empty;
    if (opts.myUid !== null && cliStat.uid !== opts.myUid) return empty;
    realCliDir = fs.realpathSync(cliDir);
    if (!isStrictlyInsideRoot(realCliDir, opts.realActorHome)) return empty;
  } catch {
    return empty;
  }

  // Fail-closed lineage load: whenever conversations, brain dirs, or conversation_summaries.db
  // exist, require a clean read-only parse of `conversation_summaries.db`. If missing, corrupt,
  // unreadable, schema-mismatched, or blocked by UID 0 guard -> skip Pass 2 completely for this actor.
  const lineage = readConversationLineageReadOnly(realCliDir, opts.uid);
  if (!lineage) return empty;

  const disposition = resolveSessionDisposition(opts.sessionSnap, lineage);

  const conversations: PlannedConversationPrune[] = [];
  if (opts.pruneInactiveConversations && disposition.supersededIds.size > 0) {
    const byUuid = new Map<string, { dbFiles: string[]; brainDir: string | null; bytes: number; newestMtimeMs: number }>();
    const ensure = (uuid: string) => {
      let rec = byUuid.get(uuid);
      if (!rec) {
        rec = { dbFiles: [], brainDir: null, bytes: 0, newestMtimeMs: 0 };
        byUuid.set(uuid, rec);
      }
      return rec;
    };

    const convDir = path.join(realCliDir, 'conversations');
    try {
      const convStat = fs.lstatSync(convDir);
      if (!convStat.isSymbolicLink() && convStat.isDirectory()) {
        const realConvDir = fs.realpathSync(convDir);
        if (isStrictlyInsideRoot(realConvDir, realCliDir)) {
          for (const entry of fs.readdirSync(realConvDir, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || !entry.isFile()) continue;
            const m = CONVERSATION_DB_FILE_RE.exec(entry.name);
            if (!m) continue;
            const uuid = m[1]!.toLowerCase();
            // Positive identification ONLY: skip anything not proven superseded or any protected UUID.
            if (!disposition.supersededIds.has(uuid) || disposition.protectedIds.has(uuid)) continue;
            const full = path.join(realConvDir, entry.name);
            try {
              const st = fs.lstatSync(full);
              if (st.isSymbolicLink() || !st.isFile()) continue;
              const rec = ensure(uuid);
              rec.dbFiles.push(full);
              rec.bytes += st.size;
              if (st.mtimeMs > rec.newestMtimeMs) rec.newestMtimeMs = st.mtimeMs;
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* no conversations dir */ }

    const brainRoot = path.join(realCliDir, 'brain');
    try {
      const brainStat = fs.lstatSync(brainRoot);
      if (!brainStat.isSymbolicLink() && brainStat.isDirectory()) {
        const realBrainRoot = fs.realpathSync(brainRoot);
        if (isStrictlyInsideRoot(realBrainRoot, realCliDir)) {
          for (const entry of fs.readdirSync(realBrainRoot, { withFileTypes: true })) {
            if (entry.isSymbolicLink() || !entry.isDirectory() || !UUID_SEGMENT_RE.test(entry.name)) continue;
            const uuid = entry.name.toLowerCase();
            if (!disposition.supersededIds.has(uuid) || disposition.protectedIds.has(uuid)) continue;
            const full = path.join(realBrainRoot, entry.name);
            try {
              const st = fs.lstatSync(full);
              if (st.isSymbolicLink() || !st.isDirectory()) continue;
              const rec = ensure(uuid);
              rec.brainDir = full;
              rec.bytes += computeDirSizeBytes(full);
              const dirMtime = getDirNewestMtimeMs(full);
              if (dirMtime > rec.newestMtimeMs) rec.newestMtimeMs = dirMtime;
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* no brain dir */ }

    for (const [uuid, rec] of byUuid.entries()) {
      if ((rec.dbFiles.length > 0 || rec.brainDir) && opts.nowMs - rec.newestMtimeMs >= opts.inactiveConversationMinAgeMs) {
        conversations.push({
          sessionId: uuid,
          dbFiles: rec.dbFiles.sort(),
          brainDir: rec.brainDir,
          bytes: rec.bytes,
          newestMtimeMs: rec.newestMtimeMs,
        });
      }
    }
    conversations.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  }

  let summaries: PlannedSummariesPrune | null = null;
  if (opts.pruneBloatedSummaries && opts.summariesMaxBytes > 0 && !disposition.protectedHasDescendants) {
    const files: string[] = [];
    let bytes = 0;
    let newestMtimeMs = 0;
    let hasNonEmptyWal = false;
    try {
      const wst = fs.lstatSync(path.join(realCliDir, 'conversation_summaries.db-wal'));
      hasNonEmptyWal = !wst.isSymbolicLink() && wst.isFile() && wst.size > 0;
    } catch { /* no wal */ }
    for (const fileName of CONVERSATION_SUMMARIES_FILES) {
      const full = path.join(realCliDir, fileName);
      try {
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (opts.myUid !== null && st.uid !== opts.myUid) continue;
        files.push(full);
        bytes += st.size;
        // When a non-empty `-wal` exists, our own read-only WAL open creates/updates `-shm`
        // (WAL index) without touching `.db` or `-wal`; any real SQLite write updates `.db` or `-wal`.
        const ignoreShmMtime = hasNonEmptyWal && fileName === 'conversation_summaries.db-shm';
        if (!ignoreShmMtime && st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs;
      } catch { /* missing variant */ }
    }
    if (files.length > 0 && bytes > opts.summariesMaxBytes && opts.nowMs - newestMtimeMs >= opts.inactiveConversationMinAgeMs) {
      summaries = { files, bytes, newestMtimeMs };
    }
  }

  return { realCliDir, conversations, summaries };
}

/**
 * Pass 2 in-lock artifact quarantine: re-verifies positive superseded disposition,
 * sibling `-wal`/`-shm` freshness, symlink/UID containment, and atomically quarantine-renames
 * files & `brain/<uuid>` dirs into a single `<realHomesDir>/.gc-trash-*` staging directory.
 * Caller deletes `quarantineDir` asynchronously AFTER releasing the cross-process root lock.
 */
export async function quarantineArtifactsInsideLock(opts: {
  realHomesDir: string;
  realCliDir: string;
  myUid: number | null;
  conversations: readonly PlannedConversationPrune[];
  summaries: PlannedSummariesPrune | null;
  nowMs: number;
  inactiveConversationMinAgeMs: number;
  disposition: ResolvedSessionDisposition;
  doRename: (src: string, dst: string) => Promise<void>;
}): Promise<{
  deletedConvs: PlannedConversationPrune[];
  deletedSummaries: PlannedSummariesPrune | null;
  quarantineDir: string | null;
}> {
  const { realHomesDir, realCliDir, myUid, conversations, summaries, nowMs, inactiveConversationMinAgeMs, disposition, doRename } = opts;
  const deletedConvs: PlannedConversationPrune[] = [];
  let quarantineDir: string | null = null;
  let seq = 0;

  const ensureQuarantineDir = async (): Promise<string | null> => {
    if (quarantineDir) return quarantineDir;
    const cand = makeQuarantinePath(realHomesDir);
    try {
      await fsp.mkdir(cand, { mode: 0o700 });
      markQuarantineInFlight(cand);
      quarantineDir = cand;
      return cand;
    } catch {
      return null;
    }
  };

  const convDir = path.join(realCliDir, 'conversations');
  let realConvDir: string | null = null;
  let convDirEntries: fs.Dirent[] = [];
  try {
    const convStat = fs.lstatSync(convDir);
    if (!convStat.isSymbolicLink() && convStat.isDirectory()) {
      const resolved = fs.realpathSync(convDir);
      if (isStrictlyInsideRoot(resolved, realCliDir)) {
        realConvDir = resolved;
        convDirEntries = fs.readdirSync(resolved, { withFileTypes: true });
      }
    }
  } catch { /* missing conversations dir */ }

  const brainRoot = path.join(realCliDir, 'brain');
  let realBrainRoot: string | null = null;
  let brainDirEntries: fs.Dirent[] = [];
  try {
    const brainStat = fs.lstatSync(brainRoot);
    if (!brainStat.isSymbolicLink() && brainStat.isDirectory()) {
      const resolved = fs.realpathSync(brainRoot);
      if (isStrictlyInsideRoot(resolved, realCliDir)) {
        realBrainRoot = resolved;
        brainDirEntries = fs.readdirSync(resolved, { withFileTypes: true });
      }
    }
  } catch { /* missing brain dir */ }

  for (const conv of conversations) {
    const uuidLower = conv.sessionId.toLowerCase();
    if (!disposition.supersededIds.has(uuidLower) || disposition.protectedIds.has(uuidLower)) continue;

    // Re-discover ALL live sibling files on disk (`<uuid>.db`, `-wal`, `-shm`) inside the lock
    // so a freshly written `-wal` sidecar after the pre-lock scan blocks pruning `<uuid>.db`.
    const liveDbFileSet = new Set<string>(conv.dbFiles);
    if (realConvDir) {
      for (const entry of convDirEntries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const m = CONVERSATION_DB_FILE_RE.exec(entry.name);
        if (m && m[1]!.toLowerCase() === uuidLower) {
          liveDbFileSet.add(path.join(realConvDir, entry.name));
        }
      }
    }
    const liveDbFiles = [...liveDbFileSet].sort();

    let liveBrainDir: string | null = conv.brainDir;
    if (!liveBrainDir && realBrainRoot) {
      const matchedBrain = brainDirEntries.find(
        (e) => !e.isSymbolicLink() && e.isDirectory() && e.name.toLowerCase() === uuidLower,
      );
      if (matchedBrain) {
        liveBrainDir = path.join(realBrainRoot, matchedBrain.name);
      }
    }

    let ok = true;
    const existingDbFiles: string[] = [];
    for (const f of liveDbFiles) {
      try {
        const st = fs.lstatSync(f);
        if (st.isSymbolicLink() || !st.isFile()) { ok = false; break; }
        if ((myUid !== null && st.uid !== myUid) || nowMs - st.mtimeMs < inactiveConversationMinAgeMs) {
          ok = false;
          break;
        }
        if (!isStrictlyInsideRoot(fs.realpathSync(path.dirname(f)), realCliDir)) {
          ok = false;
          break;
        }
        existingDbFiles.push(f);
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') { ok = false; break; }
      }
    }
    let brainExists = false;
    if (ok && liveBrainDir) {
      try {
        const st = fs.lstatSync(liveBrainDir);
        if (
          st.isSymbolicLink() || !st.isDirectory() ||
          (myUid !== null && st.uid !== myUid) ||
          nowMs - getDirNewestMtimeMs(liveBrainDir) < inactiveConversationMinAgeMs ||
          !isStrictlyInsideRoot(fs.realpathSync(liveBrainDir), realCliDir)
        ) {
          ok = false;
        } else {
          brainExists = true;
        }
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') ok = false;
      }
    }
    if (!ok || (existingDbFiles.length === 0 && !brainExists)) continue;

    const qDir = await ensureQuarantineDir();
    if (!qDir) break;

    const movedDbFiles: string[] = [];
    let moveFailed = false;
    for (const f of existingDbFiles) {
      seq += 1;
      try {
        await doRename(f, path.join(qDir, `c-${seq}-${path.basename(f)}`));
        movedDbFiles.push(f);
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          moveFailed = true;
          break;
        }
      }
    }
    let movedBrain: string | null = null;
    if (!moveFailed && brainExists && liveBrainDir) {
      seq += 1;
      try {
        await doRename(liveBrainDir, path.join(qDir, `b-${seq}-${path.basename(liveBrainDir)}`));
        movedBrain = liveBrainDir;
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          moveFailed = true;
        }
      }
    }
    if (movedDbFiles.length > 0 || movedBrain) {
      deletedConvs.push({
        ...conv,
        dbFiles: movedDbFiles,
        brainDir: movedBrain,
      });
    }
  }

  let deletedSummaries: PlannedSummariesPrune | null = null;
  if (summaries && !disposition.protectedHasDescendants) {
    // Re-stat ALL 3 `CONVERSATION_SUMMARIES_FILES` siblings on disk inside the lock so a fresh
    // `-wal` / `.db` written after the pre-lock scan blocks quarantining `conversation_summaries.db`.
    const liveSummaryFiles: string[] = [];
    let ok = true;
    let hasNonEmptyWal = false;
    try {
      const wst = fs.lstatSync(path.join(realCliDir, 'conversation_summaries.db-wal'));
      hasNonEmptyWal = !wst.isSymbolicLink() && wst.isFile() && wst.size > 0;
    } catch { /* no wal */ }
    for (const fileName of CONVERSATION_SUMMARIES_FILES) {
      const f = path.join(realCliDir, fileName);
      try {
        const st = fs.lstatSync(f);
        const ignoreShmMtime = hasNonEmptyWal && fileName === 'conversation_summaries.db-shm';
        if (
          st.isSymbolicLink() || !st.isFile() ||
          (myUid !== null && st.uid !== myUid) ||
          (!ignoreShmMtime && nowMs - st.mtimeMs < inactiveConversationMinAgeMs) ||
          fs.realpathSync(path.dirname(f)) !== realCliDir
        ) {
          ok = false;
          break;
        }
        liveSummaryFiles.push(f);
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') { ok = false; break; }
      }
    }
    if (ok && liveSummaryFiles.length > 0) {
      const qDir = await ensureQuarantineDir();
      if (qDir) {
        const movedSummaryFiles: string[] = [];
        for (const f of liveSummaryFiles) {
          seq += 1;
          try {
            await doRename(f, path.join(qDir, `s-${seq}-${path.basename(f)}`));
            movedSummaryFiles.push(f);
          } catch (err) {
            if (getErrnoCode(err) !== 'ENOENT') break;
          }
        }
        if (movedSummaryFiles.length > 0) {
          deletedSummaries = { ...summaries, files: movedSummaryFiles };
        }
      }
    }
  }

  return { deletedConvs, deletedSummaries, quarantineDir };
}
