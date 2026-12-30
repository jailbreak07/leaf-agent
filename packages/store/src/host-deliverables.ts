import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  coordinatorIssueDirectory,
  ownedReportWorkspace,
  ISSUE_DELIVERABLES_ID_RE,
  resolveExistingCoordinatorWorkDir,
} from '../../platform/src/index.ts';
import { getCachedPreparedStatement } from './db.ts';

export const REPORT_WORKSPACE_KEY = 'report_workspace';

// Use the live database for previews, whole-tree backups and removal. A
// missing or mismatched marker never authorizes a fallback to the old path.
export function databaseReportWorkspace(db: DatabaseSync, env = process.env): string | null {
  const row = getCachedPreparedStatement(db, 'SELECT val FROM kernel_meta WHERE key = ?')?.get(REPORT_WORKSPACE_KEY);
  return ownedReportWorkspace(row?.val, env);
}

const MAX_DELIVERABLE_ANCESTOR_HOPS = 16;

function resolveReadOnlyReleaseRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  for (const raw of [env.LEAF_RELEASES_DIR, env.LEAF_CURRENT_DIR, env.LEAF_FORBIDDEN_WORKTREE_ROOTS]) {
    if (!raw) continue;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) roots.push(path.resolve(trimmed).replaceAll('\\', '/'));
    }
  }
  return [...new Set(roots)];
}

function isReleaseReadOnlyDir(candidatePath: string, releaseRoots: readonly string[]): boolean {
  if (releaseRoots.length === 0) return false;
  const check = (p: string): boolean => {
    const normalized = path.resolve(p).replaceAll('\\', '/');
    return releaseRoots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
  };
  if (check(candidatePath)) return true;
  try {
    return check(fs.realpathSync(candidatePath));
  } catch {
    return false;
  }
}

/**
 * Resolution of an issue-bound worker's authoritative host deliverables
 * directory (`<coordinatorPersistentWorkDir>/deliverables/<Ixxxx>`). Mirrors Runner's
 * `resolveActorIssueDeliverablesDir`: strictly scoped to `kind === 'worker'` and authoritative
 * `actors.issue_id`, walking `parent_id -> project_id -> root` while skipping read-only release paths.
 */
export function resolveHostDeliverablesDir(
  db: DatabaseSync,
  actorId: string,
  env: NodeJS.ProcessEnv = process.env,
  purpose: 'remote' | 'grant' | 'publish' = 'remote',
): { readonly issueId: string; readonly hostDir: string } | null {
  let actor: {
    id: string;
    kind: string;
    parent_id?: string | null;
    project_id?: string | null;
    issue_id?: string | null;
  } | undefined;
  try {
    actor = db.prepare(
      'SELECT id, kind, parent_id, project_id, issue_id FROM actors WHERE id = ?',
    ).get(actorId) as typeof actor;
  } catch {
    return null;
  }
  if (!actor || actor.kind !== 'worker') return null;
  const rawIssueId = typeof actor.issue_id === 'string' ? actor.issue_id.trim().toUpperCase() : '';
  if (!ISSUE_DELIVERABLES_ID_RE.test(rawIssueId)) return null;

  const releaseRoots = resolveReadOnlyReleaseRoots(env);
  const selectActor = db.prepare('SELECT id, kind, parent_id, work_dir FROM actors WHERE id = ?');
  let coordinatorWorkDir: string | null = null;

  // 1. Walk up parent_id to nearest project/root coordinator with an existing persistent work_dir.
  const visited = new Set<string>([actor.id]);
  let cursorId = typeof actor.parent_id === 'string' && actor.parent_id.trim() ? actor.parent_id.trim() : null;
  let hops = 0;
  while (cursorId && hops < MAX_DELIVERABLE_ANCESTOR_HOPS && !coordinatorWorkDir) {
    if (visited.has(cursorId)) break;
    visited.add(cursorId);
    hops += 1;
    let anc: { id: string; kind: string; parent_id?: string | null; work_dir?: string | null } | undefined;
    try {
      anc = selectActor.get(cursorId) as typeof anc;
    } catch {
      break;
    }
    if (!anc) break;
    if (anc.kind === 'root') {
      coordinatorWorkDir = resolveExistingCoordinatorWorkDir(anc.work_dir, (p) => isReleaseReadOnlyDir(p, releaseRoots));
    }
    cursorId = typeof anc.parent_id === 'string' && anc.parent_id.trim() ? anc.parent_id.trim() : null;
  }

  // 2. Fallback to actor.project_id if distinct.
  const projId = typeof actor.project_id === 'string' && actor.project_id.trim() ? actor.project_id.trim() : null;
  if (!coordinatorWorkDir && projId && !visited.has(projId)) {
    try {
      const proj = selectActor.get(projId) as { kind: string; work_dir?: string | null } | undefined;
      if (proj && proj.kind === 'root') {
        coordinatorWorkDir = resolveExistingCoordinatorWorkDir(proj.work_dir, (p) => isReleaseReadOnlyDir(p, releaseRoots));
      }
    } catch { /* ignore */ }
  }

  // 3. Fallback to latest root actor's persistent work_dir.
  if (!coordinatorWorkDir) {
    try {
      const rootRow = db.prepare(
        `SELECT work_dir FROM actors
         WHERE kind = 'root' AND work_dir IS NOT NULL AND TRIM(work_dir) != ''
         ORDER BY updated_at DESC LIMIT 1`,
      ).get() as { work_dir?: string | null } | undefined;
      coordinatorWorkDir = resolveExistingCoordinatorWorkDir(rootRow?.work_dir, (p) => isReleaseReadOnlyDir(p, releaseRoots));
    } catch { /* ignore */ }
  }
  if (!coordinatorWorkDir) return null;

  const hostDir = coordinatorIssueDirectory(coordinatorWorkDir, rawIssueId, db.location(), env, purpose === 'publish');
  return hostDir ? { issueId: rawIssueId, hostDir } : null;
}
