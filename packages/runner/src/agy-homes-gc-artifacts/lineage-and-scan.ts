// Conversation lineage reader, home directory scanner, and Pass 1 one-shot precheck
// for `agy-homes` GC.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PERSISTENT_HOME_MARKER_DIRS } from '../../../harness/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import { getErrnoCode } from '../runner-primitives.ts';
import {
  type ActorDbRow,
  type ActorSessionSnapshot,
  bestEffortRealpath,
  canOpenStateDbReadOnly,
  type ConversationLineage,
  type DbSnapshot,
  getDirNewestMtimeMs,
  isOneShotHomeSegment,
  PROTECTED_KINDS,
  type ResolvedSessionDisposition,
  SANITIZED_RELEASE_CANARY_HOME_SEG,
  type ScannedHomeDir,
  TERMINAL_STATUSES,
} from './state-snapshot.ts';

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
