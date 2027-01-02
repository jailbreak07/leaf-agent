import fs from 'node:fs';
import path from 'node:path';
import { hasTableColumn, openReadOnlyDb } from '../../../store/src/index.ts';
import { MANAGED_WORKTREE_BRANCH_PREFIX, TERMINAL_WORKTREE_ACTOR_STATUSES, WORKTREE_ARCHIVE_REF_PREFIX, listManagedLeafBranchRefs, listWorktreeCheckedOutBranches, parseActorWorkspaceBindingJson, parseWorktreeArchiveRefsOutput, resolveRepoMergeTargetRefs, checkCommitMergedIntoTargets, safeRealpathOrResolve, type ArchiveRefInfo, type ManagedBranchInfo, type WorktreeGitRunner, type WorktreeGitStdinRunner } from '../../../platform/src/index.ts';
import { isManagedWorktreeBranch, resolveNamedHeadRef } from '../../../execd/src/index.ts';
import { runCleanGit, runCleanGitWithStdin } from './inspect.ts';

export interface DbWorktreeSnapshot {
  readonly activeBranches: Set<string>;
  readonly activePaths: Map<string, string>;
  readonly candidatePaths: string[];
  readonly candidateRepos: string[];
}

export function readSettingsWorkspaceDirsReadOnly(settingsPath: string): string[] {
  const dirs: string[] = [];
  try {
    const st = fs.lstatSync(settingsPath);
    if (st.isSymbolicLink() || !st.isFile()) return dirs;
    const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    for (const key of ['workspaceDir', 'defaultWorkspace']) {
      const val = raw[key];
      if (typeof val === 'string' && val.trim() !== '') dirs.push(path.resolve(val.trim()));
    }
  } catch {
    // Missing or unreadable settings.json.
  }
  return dirs;
}

export function readDbWorktreeSnapshot(stateDbPath: string | undefined, liveOnly = false): DbWorktreeSnapshot {
  const activeBranches = new Set<string>();
  const protectActor = (id: string, branch?: string | null) => {
    if (branch) activeBranches.add(branch.replace(/^refs\/heads\//, ''));
    if (id) {
      activeBranches.add(`${MANAGED_WORKTREE_BRANCH_PREFIX}${id}`);
      activeBranches.add(`${MANAGED_WORKTREE_BRANCH_PREFIX}${id}/head`);
    }
  };
  const activePaths = new Map<string, string>();
  const candidatePaths: string[] = [];
  const candidateRepos: string[] = [];

  if (!stateDbPath || (!liveOnly && !fs.existsSync(stateDbPath))) {
    return { activePaths, activeBranches, candidatePaths, candidateRepos };
  }

  let db: ReturnType<typeof openReadOnlyDb> | null = null;
  try {
    db = openReadOnlyDb(stateDbPath);
    db.exec('BEGIN');
    const hasActors = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'actors' LIMIT 1`).get(),
    );
    if (liveOnly && !hasActors) throw new Error('Cannot verify active workers');
    if (hasActors) {
      const hasWorkspaceJson = hasTableColumn(db, 'actors', 'workspace_json');
      const hasIdleArchives = Boolean(
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idle_worker_archives' LIMIT 1`).get(),
      );
      const hasIssueSessions = Boolean(
        db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'actor_issue_sessions' LIMIT 1`).get(),
      );
      const retainedClauses: string[] = [];
      if (hasIdleArchives) {
        retainedClauses.push(
          `(a.status = 'closed' AND EXISTS (SELECT 1 FROM idle_worker_archives p WHERE p.actor_id = a.id))`,
        );
      }
      if (hasIssueSessions) {
        retainedClauses.push(
          `(a.status IN ('closed', 'exited') AND EXISTS (SELECT 1 FROM actor_issue_sessions b WHERE b.actor_id = a.id AND b.role IN ('lead', 'candidate')))`,
        );
      }
      const retainedExpr = retainedClauses.length > 0 ? `(${retainedClauses.join(' OR ')})` : '0';
      const cols = hasWorkspaceJson
        ? `a.id, a.status, a.work_dir, a.workspace_json, CASE WHEN ${retainedExpr} THEN 1 ELSE 0 END AS retained`
        : `a.id, a.status, a.work_dir, CASE WHEN ${retainedExpr} THEN 1 ELSE 0 END AS retained`;
      const sql = `SELECT ${cols} FROM actors a`;
      const rows = db
        .prepare(liveOnly ? `${sql} WHERE a.status NOT IN ('exited', 'closed', 'killed') OR ${retainedExpr}` : sql)
        .all() as Array<{
          id?: string;
          status?: string;
          work_dir?: string | null;
          workspace_json?: string | null;
          retained?: number;
        }>;
      for (const row of rows) {
        const actorId = typeof row.id === 'string' ? row.id : '';
        const isActive =
          !TERMINAL_WORKTREE_ACTOR_STATUSES.has(typeof row.status === 'string' ? row.status : '') ||
          row.retained === 1;
        if (isActive) protectActor(actorId);
        if (typeof row.work_dir === 'string' && row.work_dir.trim() !== '') {
          const realWorkDir = safeRealpathOrResolve(row.work_dir.trim());
          candidatePaths.push(realWorkDir);
          if (isActive) activePaths.set(realWorkDir, actorId);
        }
        if (typeof row.workspace_json === 'string' && row.workspace_json.trim() !== '') {
          const parsed = parseActorWorkspaceBindingJson(row.workspace_json);
          if (parsed) {
            if ('root' in parsed && parsed.root) {
              const realRoot = safeRealpathOrResolve(parsed.root);
              candidatePaths.push(realRoot);
              if (isActive) activePaths.set(realRoot, actorId);
            }
            if (parsed.kind === 'worktree' && parsed.repo) {
              if (isActive) protectActor(actorId, parsed.branch);
              candidateRepos.push(safeRealpathOrResolve(parsed.repo));
            }
          }
        }
      }
    }

    const hasLeases = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'worktree_leases' LIMIT 1`).get(),
    );
    if (liveOnly && !hasLeases) throw new Error('Cannot verify worktree leases');
    if (hasLeases) {
      const leaseRows = db
        .prepare(
          liveOnly
            ? "SELECT actor_id, worktree_path, branch, status FROM worktree_leases WHERE status NOT IN ('released', 'expired', 'revoked')"
            : 'SELECT actor_id, worktree_path, status FROM worktree_leases',
        )
        .all() as Array<{ actor_id?: string; branch?: string; worktree_path?: string | null; status?: string }>;
      for (const row of leaseRows) {
        if (typeof row.worktree_path !== 'string' || row.worktree_path.trim() === '') continue;
        const realPath = safeRealpathOrResolve(row.worktree_path.trim());
        candidatePaths.push(realPath);
        const st = typeof row.status === 'string' ? row.status : '';
        if (st !== 'released' && st !== 'expired' && st !== 'revoked') {
          protectActor(row.actor_id ?? '', row.branch);
          if (!activePaths.has(realPath)) {
            activePaths.set(realPath, typeof row.actor_id === 'string' ? row.actor_id : 'lease');
          }
        }
      }
    }
  } catch (err) {
    if (liveOnly) throw err;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  return { activePaths, activeBranches, candidatePaths, candidateRepos };
}

export async function listRepoManagedBranches(
  repoDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ManagedBranchInfo[]> {
  const realRepo = safeRealpathOrResolve(repoDir);
  if (!fs.existsSync(realRepo)) return [];
  const gitNoLocks: WorktreeGitRunner = (cwd, args) => runCleanGit(cwd, args, env, { noOptionalLocks: true });
  const gitStdinNoLocks: WorktreeGitStdinRunner = (cwd, args, stdin) =>
    runCleanGitWithStdin(cwd, args, stdin, env, { noOptionalLocks: true });
  const checkedOutBranches = await listWorktreeCheckedOutBranches(realRepo, gitNoLocks).catch(
    () => new Set<string>(),
  );
  const target = await resolveNamedHeadRef(realRepo, env);
  if (target) checkedOutBranches.add(target.slice('refs/heads/'.length));
  const mergeTargets = await resolveRepoMergeTargetRefs(realRepo, gitNoLocks);

  const rawRefs = await listManagedLeafBranchRefs(realRepo, gitNoLocks);
  const branches: ManagedBranchInfo[] = [];
  for (const { ref, branch, sha } of rawRefs) {
    if (!isManagedWorktreeBranch(branch)) continue;
    const candidateTargets = mergeTargets.filter((t) => t.ref !== ref);
    const mergeStatus = await checkCommitMergedIntoTargets(realRepo, sha, candidateTargets, gitNoLocks, {
      runGitWithStdin: gitStdinNoLocks,
    });
    branches.push({
      repo: realRepo,
      branch,
      ref,
      sha,
      checkedOut: checkedOutBranches.has(branch),
      merged: mergeStatus.status === 'merged',
    });
  }
  return branches.sort((a, b) => a.branch.localeCompare(b.branch));
}

export async function listRepoArchiveRefs(
  repoDir: string,
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): Promise<ArchiveRefInfo[]> {
  const realRepo = safeRealpathOrResolve(repoDir);
  if (!fs.existsSync(realRepo)) return [];
  try {
    const res = await runCleanGit(
      realRepo,
      [
        'for-each-ref',
        '--format=%(refname)%01%(objectname)%01%(committerdate:unix)%01%(contents)%00',
        WORKTREE_ARCHIVE_REF_PREFIX,
      ],
      env,
      { noOptionalLocks: true },
    );
    return parseWorktreeArchiveRefsOutput(realRepo, res.stdout, now);
  } catch {
    return [];
  }
}

