// Deterministic, security-bounded resolution & provisioning of an issue-bound worker's
// persistent deliverables directory (`<persistentWorkDir>/deliverables/<Ixxxx>`).
//
// Invariants:
// - Strictly scoped to `actor.kind === 'worker'`, non-Dream actors, and authoritative `actor.issueId`
//   (persisted on `actors.issue_id` by Kernel — NEVER inferred from untrusted inbox message text).
// - Walks `parentId` (bounded, cycle-safe) -> `projectId` -> `root` actor in `ReadOnlyLocalStore`
//   to locate the owning coordinator's persistent `workDir` (skipping read-only release paths).
// - Never exposes parent `deliverables/` or sibling `deliverables/Iother/`.
// - Refuses symlinks on `deliverables/` or `<Ixxxx>` and refuses nonexistent workspace roots.

import { activeDiscoveryProject } from '../../store/src/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import {
  coordinatorIssueDirectory,
  ensureIssueDeliverablesDirSync,
  isGitWorkspace, managedReportWorkspace,
  ISSUE_DELIVERABLES_ID_RE,
  resolveExistingCoordinatorWorkDir,
  validateExistingWritableMountDirSync,
} from '../../platform/src/index.ts';
import { isReadOnlyReleasePath } from './host-turn-runtime-env.ts';
import type { ActorRecord, ReadOnlyLocalStore } from './store-ro.ts';

// A root keeps its persistent workspace when discovery changes only its cwd.
export function selectedRootWorkspace(actor: Pick<ActorRecord, 'kind' | 'id' | 'workDir'>,
  store: Pick<ReadOnlyLocalStore, 'db'> | undefined, env: NodeJS.ProcessEnv, provision = false) {
  if (actor.kind !== 'root' || !store) return;
  const project = activeDiscoveryProject(store.db, env);
  const workspace = project?.actorId === actor.id && project.selected === actor.workDir
    ? project.workspace : actor.workDir;
  if (workspace && isGitWorkspace(workspace)) {
    return managedReportWorkspace(store.db?.location?.(), env, provision ? 'ensure' : 'resolve');
  }
  if (workspace && workspace !== actor.workDir) return workspace;
  const existing = resolveExistingCoordinatorWorkDir(workspace, (p) => isReadOnlyReleasePath(p, env));
  if (!existing) return undefined;
  return validateExistingWritableMountDirSync(existing, { hostHomeDir: env.HOME ?? env.USERPROFILE }) ?? undefined;
}

const MAX_ANCESTOR_HOPS = 16;

function normalizeStrictIssueId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  return ISSUE_DELIVERABLES_ID_RE.test(trimmed) ? trimmed : null;
}

export function findOwningCoordinatorWorkDir(
  actor: Pick<ActorRecord, 'id' | 'kind' | 'parentId' | 'projectId'>,
  store: Pick<ReadOnlyLocalStore, 'actors'> | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  if (actor.kind !== 'worker' || !store) return null;

  // 1. Walk up `parentId` to nearest coordinator (`project` or `root`) with an existing workDir
  const visited = new Set<string>([actor.id]);
  let cursorId = actor.parentId?.trim() || null;
  let hops = 0;
  while (cursorId && hops < MAX_ANCESTOR_HOPS) {
    if (visited.has(cursorId)) break;
    visited.add(cursorId);
    hops += 1;
    let anc: ActorRecord | undefined;
    try {
      anc = store.actors.get(cursorId);
    } catch {
      break;
    }
    if (!anc) break;
    if (anc.kind === 'root') {
      const wd = resolveExistingCoordinatorWorkDir(anc.workDir, (p) => isReadOnlyReleasePath(p, env));
      if (wd) return wd;
    }
    cursorId = anc.parentId?.trim() || null;
  }

  // 2. Fallback to `actor.projectId` if distinct
  const projId = actor.projectId?.trim() || null;
  if (projId && !visited.has(projId)) {
    try {
      const proj = store.actors.get(projId);
      if (proj && (proj.kind === 'root')) {
        const wd = resolveExistingCoordinatorWorkDir(proj.workDir, (p) => isReadOnlyReleasePath(p, env));
        if (wd) return wd;
      }
    } catch {
      // Ignore store read error
    }
  }

  return null;
}

// Only deliverables use the global fallback. Never inherit another root's skills.
function findPersistentCoordinatorWorkDir(
  actor: ResolveActorIssueDeliverablesOptions['actor'],
  store: ResolveActorIssueDeliverablesOptions['store'],
  env: NodeJS.ProcessEnv,
): string | null {
  const owned = findOwningCoordinatorWorkDir(actor, store, env);
  if (owned || !store) return owned;

  // 3. Fallback to active `root` actor's persistent `work_dir`
  const db = store.db;
  if (db && typeof db.prepare === 'function') {
    try {
      const row = db
        .prepare(
          `SELECT work_dir FROM actors
           WHERE kind = 'root' AND work_dir IS NOT NULL AND TRIM(work_dir) != ''
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get() as { work_dir?: string | null } | undefined;
      const wd = resolveExistingCoordinatorWorkDir(row?.work_dir, (p) => isReadOnlyReleasePath(p, env));
      if (wd) return wd;
    } catch {
      // Ignore DB probe error
    }
  }

  return null;
}

export interface ResolveActorIssueDeliverablesOptions {
  readonly actor: Pick<ActorRecord, 'id' | 'kind' | 'parentId' | 'projectId' | 'issueId'> & {
    issueIds?: readonly string[] | null;
  };
  readonly store?: Pick<ReadOnlyLocalStore, 'actors' | 'db'>;
  readonly env?: NodeJS.ProcessEnv;
  readonly isDreamWorker?: boolean;
}

/**
 * Resolves all authoritative bound issue IDs for an actor (`actor.issueId`, optional `actor.issueIds`,
 * plus secondary rows in `actor_issues` ordered by `created_at ASC, issue_id ASC`).
 */
export function resolveActorBoundIssueIds(
  actor: Pick<ActorRecord, 'id' | 'issueId'> & { issueIds?: readonly string[] | null },
  store?: Pick<ReadOnlyLocalStore, 'db'>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | null | undefined): void => {
    const norm = normalizeStrictIssueId(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  };
  push(actor.issueId);
  if (Array.isArray(actor.issueIds)) {
    for (const raw of actor.issueIds) push(raw);
  }
  const db = store?.db;
  if (db && typeof db.prepare === 'function') {
    try {
      const hasTable = Boolean(
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'actor_issues' LIMIT 1`).get(),
      );
      if (hasTable) {
        const rows = db
          .prepare(
            `SELECT issue_id FROM actor_issues
             WHERE actor_id = ?
             ORDER BY created_at ASC, issue_id ASC`,
          )
          .all(actor.id) as Array<{ issue_id: string | null }>;
        for (const r of rows) push(r.issue_id);
      }
    } catch {
      // Graceful fallback on minimal test fixtures without actor_issues table.
    }
  }
  return out;
}

/**
 * Pure read-only resolution of all canonical persistent deliverables paths
 * (`<persistentWorkDir>/deliverables/<Ixxxx>`) for an issue-bound worker.
 * Safe for system prompt assembly (no disk writes).
 */
export function resolveActorIssueDeliverablesDirs(opts: ResolveActorIssueDeliverablesOptions): string[] {
  return issueDirectories(opts, false);
}

/**
 * Pure read-only resolution of an issue-bound worker's primary canonical persistent deliverables path
 * (`<persistentWorkDir>/deliverables/<Ixxxx>`). Safe for system prompt assembly (no disk writes).
 */
export function resolveActorIssueDeliverablesDir(opts: ResolveActorIssueDeliverablesOptions): string | null {
  return issueDirectories(opts, false)[0] ?? null;
}

function issueDirectories(opts: ResolveActorIssueDeliverablesOptions, provision: boolean): string[] {
  if (opts.actor.kind !== 'worker' || opts.isDreamWorker === true) return [];
  const issueIds = resolveActorBoundIssueIds(opts.actor, opts.store);
  if (issueIds.length === 0) return [];

  const env = opts.env ?? process.env;
  const owner = findPersistentCoordinatorWorkDir(opts.actor, opts.store, env);
  if (!owner) return [];

  const dbLocation = opts.store?.db?.location?.();
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const issueId of issueIds) {
    const dir = coordinatorIssueDirectory(owner, issueId, dbLocation, env, provision);
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      dirs.push(dir);
    }
  }
  return dirs;
}

/**
 * Resolves and best-effort provisions `<persistentWorkDir>/deliverables/<Ixxxx>` for every bound
 * issue of a worker with shared-group permissions (`277x`). In split-user service deployments
 * (runner -> execd), if runner lacks write permission to create a directory itself, still returns
 * the validated path so `execd` creates and bind-mounts it safely.
 */
export function provisionActorIssueDeliverablesDirs(
  opts: ResolveActorIssueDeliverablesOptions,
): string[] {
  const resolved = issueDirectories(opts, true);
  if (resolved.length === 0) return [];
  const out: string[] = [];
  let revalidated: Set<string> | null = null;
  for (const dir of resolved) {
    const ensured = ensureIssueDeliverablesDirSync(dir);
    if (ensured) {
      out.push(ensured);
      continue;
    }
    // Re-verify no symlink was introduced; return validated path for execd provisioning
    revalidated ??= new Set(issueDirectories(opts, false));
    if (revalidated.has(dir)) out.push(dir);
  }
  return out;
}

/**
 * Resolves and best-effort provisions `<persistentWorkDir>/deliverables/<Ixxxx>` for the worker's
 * primary bound issue.
 */
export function provisionActorIssueDeliverablesDir(
  opts: ResolveActorIssueDeliverablesOptions,
): string | null {
  return provisionActorIssueDeliverablesDirs(opts)[0] ?? null;
}
