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

export interface HostActorBinding {
  id: string;
  kind: string;
  parent_id: string | null;
  project_id: string | null;
  issue_id: string | null;
  work_dir: string | null;
}

/** Keep the grant fingerprint and remote publication on the same parent/project walk. */
export function* hostCoordinatorDirs(
  actor: HostActorBinding,
  lookup: (id: string) => HostActorBinding | undefined,
): Generator<string> {
  const visited = new Set([actor.id]);
  let cursor = actor.parent_id?.trim();
  for (let hops = 0; cursor && hops < MAX_DELIVERABLE_ANCESTOR_HOPS; hops++) {
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const ancestor = lookup(cursor);
    if (!ancestor) break;
    if (ancestor.kind === 'root' && ancestor.work_dir) yield ancestor.work_dir;
    cursor = ancestor.parent_id?.trim();
  }
  const projectId = actor.project_id?.trim();
  if (projectId && !visited.has(projectId)) {
    const project = lookup(projectId);
    if (project?.kind === 'root' && project.work_dir) yield project.work_dir;
  }
}

export function latestHostRootDir(db: DatabaseSync, excludeId?: string): string | null {
  const row = db.prepare(`SELECT work_dir FROM actors
    WHERE kind = 'root' AND work_dir IS NOT NULL AND TRIM(work_dir) != ''
    ${excludeId ? 'AND id != ?' : ''}
    ORDER BY updated_at DESC LIMIT 1`).get(...(excludeId ? [excludeId] : []));
  return typeof row?.work_dir === 'string' ? row.work_dir : null;
}

/** Resolve in order, skipping unavailable or read-only release trees. */
export function resolveHostCoordinatorDir(
  dirs: Iterable<string>, env: NodeJS.ProcessEnv,
): string | null {
  const roots = resolveReadOnlyReleaseRoots(env);
  for (const dir of dirs) {
    const existing = resolveExistingCoordinatorWorkDir(dir, p => isReleaseReadOnlyDir(p, roots));
    if (existing) return existing;
  }
  return null;
}

/** Mirrors Runner's parent -> project -> latest root resolution for issue-bound workers. */
export function resolveHostDeliverablesDir(
  db: DatabaseSync,
  actorId: string,
  env: NodeJS.ProcessEnv = process.env,
  purpose: 'remote' | 'grant' | 'publish' = 'remote',
): { readonly issueId: string; readonly hostDir: string } | null {
  let issueId: string;
  let coordinator: string | null;
  try {
    const select = db.prepare('SELECT id, kind, parent_id, project_id, issue_id, work_dir FROM actors WHERE id = ?');
    const lookup = (id: string) => select.get(id) as unknown as HostActorBinding | undefined;
    const actor = lookup(actorId);
    if (actor?.kind !== 'worker') return null;
    issueId = actor.issue_id?.trim().toUpperCase() ?? '';
    if (!ISSUE_DELIVERABLES_ID_RE.test(issueId)) return null;

    coordinator = resolveHostCoordinatorDir(hostCoordinatorDirs(actor, lookup), env)
      ?? resolveHostCoordinatorDir([latestHostRootDir(db) ?? ''], env);
  } catch {
    // Older snapshots can lack the actor binding columns.
    return null;
  }
  if (!coordinator) return null;
  const hostDir = coordinatorIssueDirectory(coordinator, issueId, db.location(), env, purpose === 'publish');
  return hostDir ? { issueId, hostDir } : null;
}
