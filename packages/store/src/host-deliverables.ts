import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  coordinatorIssueDirectory,
  isWindowsPathLike,
  ownedReportWorkspace,
  ISSUE_DELIVERABLES_ID_RE,
  resolveConfiguredPath,
  resolveExistingCoordinatorWorkDir,
  splitConfiguredPathList,
  stripWindowsLongPathPrefix,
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

function readHostEnv(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (Object.hasOwn(env, key) && typeof env[key] === 'string') return env[key];
  if (platform !== 'win32') return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower && typeof env[k] === 'string') return env[k];
  }
  return undefined;
}

function normalizeReleaseComparePath(raw: string, platform: NodeJS.Platform): string {
  const resolved = stripWindowsLongPathPrefix(resolveConfiguredPath(raw, platform));
  const slash = resolved
    .replace(/^\\\\[?.]\\UNC\\/i, '//')
    .replace(/^\\\\[?.]\\/, '')
    .replaceAll('\\', '/');
  const trimmed =
    slash === '/' || /^[a-z]:\/$/i.test(slash)
      ? slash
      : slash.replace(/\/+$/, '');
  const caseInsensitive = platform === 'win32' || platform === 'darwin' || isWindowsPathLike(raw);
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

export function resolveReadOnlyReleaseRoots(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const roots: string[] = [];
  for (const key of ['LEAF_RELEASES_DIR', 'LEAF_CURRENT_DIR', 'LEAF_FORBIDDEN_WORKTREE_ROOTS'] as const) {
    const raw = readHostEnv(env, key, platform);
    if (!raw) continue;
    for (const part of splitConfiguredPathList(raw)) {
      const normalized = normalizeReleaseComparePath(part, platform);
      if (normalized) roots.push(normalized);
    }
  }
  return [...new Set(roots)];
}

export function isReleaseReadOnlyDir(
  candidatePath: string,
  releaseRoots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (releaseRoots.length === 0) return false;
  const check = (p: string): boolean => {
    const normalized = normalizeReleaseComparePath(p, platform);
    return releaseRoots.some((root) => {
      if (normalized === root) return true;
      const prefix = root.endsWith('/') ? root : `${root}/`;
      return normalized.startsWith(prefix);
    });
  };
  if (check(candidatePath)) return true;
  if (platform === 'win32' && process.platform !== 'win32' && isWindowsPathLike(candidatePath)) {
    return false;
  }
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
  dirs: Iterable<string>, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform,
): string | null {
  const roots = resolveReadOnlyReleaseRoots(env, platform);
  for (const dir of dirs) {
    const existing = resolveExistingCoordinatorWorkDir(dir, p => isReleaseReadOnlyDir(p, roots, platform));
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
