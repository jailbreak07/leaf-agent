import fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from '../cli-output.ts';
import { deleteManagedBranchAfterWorktreeRemoval, isManagedWorktreeBranch, pruneMissingWorktreeMetadata, pruneOrphanWorktrees, resolveNamedHeadRef, resolveWorktreeBaseDir, withGitWorktreeLock, withTransientGitLockRetry, type ExecdClient, type ExecdWorktreeGcParams, type OrphanWorktreeGcReport } from '../../../execd/src/index.ts';
import { MANAGED_WORKTREE_BRANCH_PREFIX, siblingLeafWorktreesDir } from '../../../platform/src/index.ts';
import { runCleanGit, inspectWorktreeChanges } from './inspect.ts';
import { scanLocalWorktreeLandscape, type LocalWorktreeLandscape, type LocalWorktreePrunerOptions } from './scan.ts';
import { resolveScopedDataDirWorktreeBase, hasExplicitDataDirMarker, safeRealpathOrResolve, hasRawSymlink, isStrictDescendantPath, resolveCanonicalPath, isCustomNonDefaultDataDir, hasSymlinkComponentWithin, isSafeWorktreeContainerDir } from './common.ts';
import { readDbWorktreeSnapshot, listRepoManagedBranches, listRepoArchiveRefs } from './metadata.ts';


function makeSkippedGcReport(baseDir: string, skippedReason = 'unsafe_base_dir'): OrphanWorktreeGcReport {
  return {
    baseDir: path.resolve(baseDir),
    scanned: 0,
    pruned: [],
    archived: [],
    skippedActive: [],
    skippedRecent: [],
    skippedUnsafe: [path.resolve(baseDir)],
    skippedReason,
    errors: [],
  };
}

function resolveSafeContainerInput(
  rawPath: string,
  env: NodeJS.ProcessEnv,
  dataDir: string | undefined,
  scopedBase: string | undefined,
): string | undefined {
  const abs = path.resolve(rawPath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return undefined;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
  if (dataDir && hasSymlinkComponentWithin(abs, dataDir)) return undefined;
  if (!isSafeWorktreeContainerDir(abs, env)) return undefined;
  const real = safeRealpathOrResolve(abs);
  if (hasExplicitDataDirMarker(dataDir, env)) {
    if (!scopedBase || (real !== scopedBase && !isStrictDescendantPath(scopedBase, real))) return undefined;
  }
  return real;
}

export function createLocalWorktreePruner(
  opts: LocalWorktreePrunerOptions = {},
): Pick<ExecdClient, 'pruneWorktrees'> {
  const env = opts.env ?? process.env;
  const dataDir = opts.dataDir ?? env.LEAF_DATA_DIR?.trim();
  const dbPath = opts.stateDbPath ?? (dataDir ? path.join(dataDir, 'state.db') : undefined);
  const nowFn = opts.now ?? Date.now;

  return {
    async pruneWorktrees(params: ExecdWorktreeGcParams): Promise<OrphanWorktreeGcReport> {
      const now = nowFn();
      const extraBaseDirs = [...(opts.extraBaseDirs ?? []), ...(params.extraBaseDirs ?? [])];
      const dataDirForScope = opts.dataDir ?? dataDir;
      const rawScopedBase = env.LEAF_WORKTREE_BASE_DIR?.trim();
      const scopedBase = resolveScopedDataDirWorktreeBase(dataDirForScope, env);
      const isScopedDataDirScan = hasExplicitDataDirMarker(dataDirForScope, env);
      if (isScopedDataDirScan && (!scopedBase || !rawScopedBase || hasRawSymlink(rawScopedBase))) {
        return makeSkippedGcReport(rawScopedBase || path.join(dataDirForScope!, 'worktrees'));
      }
      const landscape = await scanLocalWorktreeLandscape({
        dataDir: opts.dataDir,
        stateDbPath: opts.stateDbPath,
        settingsPath: opts.settingsPath,
        extraRepos: [...(opts.extraRepos ?? []), ...(params.sourceRepos ?? [])],
        extraBaseDirs: [...extraBaseDirs, ...(params.baseDir ? [params.baseDir] : [])],
        activeWorktrees: params.activeWorktrees,
        env,
        now,
      });

      const prunable = new Map(
        landscape.worktrees
          .filter(
            (wt) =>
              wt.status === 'residual_dangling' ||
              ((wt.status === 'residual_clean' || wt.status === 'residual_unmerged') &&
                wt.sourceRepo !== null &&
                !wt.inspectionError &&
                isManagedWorktreeBranch(wt.branch)),
          )
          .map((wt) => [wt.path, wt]),
      );
      const liveDb = opts.stateDbPath ?? (dbPath && fs.existsSync(dbPath) ? dbPath : undefined);
      const readLive = () => readDbWorktreeSnapshot(liveDb, true);
      const initialLive = readLive();
      const activeBranches = new Set(initialLive.activeBranches);
      const paramActiveBranches = 'activeBranches' in params ? params.activeBranches : undefined;
      for (const b of paramActiveBranches ?? []) {
        const normalized = b.trim().replace(/^refs\/heads\//, '');
        if (normalized) activeBranches.add(normalized);
      }
      const activeActorIds = new Set<string>(
        ('activeActorIds' in params ? params.activeActorIds : undefined) ?? [],
      );
      for (const actorId of initialLive.activePaths.values()) {
        if (actorId) activeActorIds.add(actorId);
      }
      for (const p of landscape.activeWorktreePaths) {
        const base = path.basename(p);
        if (base && base !== '.' && base !== '..') {
          activeActorIds.add(base);
          activeBranches.add(`${MANAGED_WORKTREE_BRANCH_PREFIX}${base}`);
          activeBranches.add(`${MANAGED_WORKTREE_BRANCH_PREFIX}${base}/head`);
        }
      }

      const mergedExtraBaseDirs = Array.from(
        new Set<string>(
          [
            ...extraBaseDirs
              .map((d) => resolveSafeContainerInput(d, env, dataDirForScope, scopedBase))
              .filter((d): d is string => d !== undefined),
            ...landscape.containerDirs,
          ],
        ),
      );
      let envGraceMs: number | undefined;
      if (env.LEAF_WORKTREE_GC_GRACE_MS?.trim()) {
        const parsed = Number.parseInt(env.LEAF_WORKTREE_GC_GRACE_MS.trim(), 10);
        if (Number.isFinite(parsed) && parsed >= 0) envGraceMs = parsed;
      }
      const gracePeriodMs = params.minAgeMs ?? opts.defaultGracePeriodMs ?? envGraceMs;
      const sourceDir = landscape.knownRepos.length === 1 ? landscape.knownRepos[0] : undefined;
      const safeRequestedBase = params.baseDir
        ? resolveSafeContainerInput(params.baseDir, env, dataDirForScope, scopedBase)
        : undefined;
      const preferred = resolveWorktreeBaseDir(env, safeRequestedBase, { sourceDir });
      const resolvedPreferred = resolveCanonicalPath(preferred);
      const siblingPreferred =
        !safeRequestedBase && sourceDir ? siblingLeafWorktreesDir(sourceDir) : undefined;
      const resolvedSiblingPreferred = siblingPreferred
        ? resolveCanonicalPath(siblingPreferred)
        : undefined;
      // An explicit data-dir stack may have no worktrees yet, so its private base can be absent
      // while a settings workspace still has a sibling container to sweep. Leaving `baseDir`
      // unset in that case avoids pruneOrphanWorktrees' early return for a missing explicit base
      // and still keeps the env-pinned private root as the primary candidate.
      const omitMissingScopedBase =
        Boolean(params.baseDir) &&
        Boolean(resolveScopedDataDirWorktreeBase(opts.dataDir ?? dataDir, env)) &&
        !fs.existsSync(preferred);
      const isCustomDataDirWithoutHostWorktreeBase =
        isCustomNonDefaultDataDir(dataDirForScope, env) && !env.LEAF_WORKTREE_BASE_DIR?.trim();
      const baseDir =
        !omitMissingScopedBase &&
        (safeRequestedBase ||
          landscape.containerDirs.includes(preferred) ||
          landscape.containerDirs.includes(resolvedPreferred))
          ? preferred
          : !omitMissingScopedBase &&
              resolvedSiblingPreferred &&
              landscape.containerDirs.includes(resolvedSiblingPreferred)
            ? resolvedSiblingPreferred
            : mergedExtraBaseDirs.length === 1 && !env.LEAF_WORKTREE_BASE_DIR?.trim()
              ? mergedExtraBaseDirs[0]
              : isCustomDataDirWithoutHostWorktreeBase && mergedExtraBaseDirs.length === 0 && dataDirForScope
                ? path.join(path.resolve(dataDirForScope), 'worktrees')
                : undefined;

      const report = await pruneOrphanWorktrees({
        env,
        kernelSockPath: null,
        activeWorktrees: params.activeWorktrees,
        activeBranches: [...activeBranches],
        activeActorIds: [...activeActorIds],
        secondaryActiveWorktrees: landscape.activeWorktreePaths,
        getSecondaryActiveWorktrees: () => [...readLive().activePaths.keys()],
        deferBranchCleanup: true,
        async canPrune(candidate) {
          const wt = prunable.get(candidate);
          if (!wt) return false;
          const live = readLive();
          if (live.activePaths.has(candidate)) return false;
          if (wt.status === 'residual_dangling') {
            const base = path.basename(candidate);
            const branchA = `${MANAGED_WORKTREE_BRANCH_PREFIX}${base}`;
            const branchB = `${MANAGED_WORKTREE_BRANCH_PREFIX}${base}/head`;
            if (
              activeActorIds.has(base) ||
              activeBranches.has(branchA) ||
              activeBranches.has(branchB) ||
              live.activeBranches.has(branchA) ||
              live.activeBranches.has(branchB)
            ) {
              return false;
            }
            const current = await inspectWorktreeChanges(candidate, env);
            return current.isGitWorktree && current.isDangling && !current.isUnsafe && !current.sourceRepo;
          }
          if (!wt.sourceRepo || !wt.branch || activeBranches.has(wt.branch) || live.activeBranches.has(wt.branch)) {
            return false;
          }
          const current = await inspectWorktreeChanges(candidate, env);
          if (
            current.isUnsafe ||
            current.isDangling ||
            current.inspectionError ||
            current.sourceRepo !== wt.sourceRepo ||
            current.branch !== wt.branch ||
            !isManagedWorktreeBranch(current.branch)
          ) {
            return false;
          }
          if (!(await resolveNamedHeadRef(current.sourceRepo, env))) return false;
          return !readLive().activeBranches.has(wt.branch);
        },
        ...(baseDir ? { baseDir } : {}),
        ...(mergedExtraBaseDirs.length > 0 ? { extraBaseDirs: mergedExtraBaseDirs } : {}),
        ...(gracePeriodMs !== undefined ? { gracePeriodMs } : {}),
        ...(params.dryRun !== undefined ? { dryRun: params.dryRun } : {}),
        now,
      });

      if (params.dryRun) return report;

      const prunedSet = new Set(report.pruned);
      const archivedByRepoAndBranch = new Map<string, Map<string, { archiveRef: string; commitSha: string }>>();
      for (const entry of report.archived) {
        if (!prunedSet.has(entry.worktreeDir)) continue;
        const wt = prunable.get(entry.worktreeDir);
        if (!wt?.sourceRepo || !wt.branch || !isManagedWorktreeBranch(wt.branch)) continue;
        let byBranch = archivedByRepoAndBranch.get(wt.sourceRepo);
        if (!byBranch) {
          byBranch = new Map();
          archivedByRepoAndBranch.set(wt.sourceRepo, byBranch);
        }
        byBranch.set(wt.branch, { archiveRef: entry.archiveRef, commitSha: entry.commitSha });
      }

      const prunedBranches = new Set<string>(report.prunedBranches ?? []);
      const expiredArchiveRefs = new Set<string>(report.expiredArchiveRefs ?? []);

      for (const repo of landscape.knownRepos) {
        if (!fs.existsSync(repo)) continue;
        try {
          await withGitWorktreeLock(repo, 'local-gc.sweep', async () => {
            await pruneMissingWorktreeMetadata(repo, env).catch(() => {});
            const archivedBranches = archivedByRepoAndBranch.get(repo);
            for (const b of await listRepoManagedBranches(repo, env)) {
              if (b.checkedOut || activeBranches.has(b.branch)) continue;
              if (readLive().activeBranches.has(b.branch)) continue;
              if (b.merged) {
                if (await deleteManagedBranchAfterWorktreeRemoval(repo, b.branch, { archived: false, env })) {
                  prunedBranches.add(b.branch);
                }
                continue;
              }
              const archived = archivedBranches?.get(b.branch);
              if (
                archived &&
                (await deleteManagedBranchAfterWorktreeRemoval(repo, b.branch, {
                  snapshot: {
                    branch: b.branch,
                    headSha: b.sha,
                    archived: true,
                    archiveRef: archived.archiveRef,
                    commitSha: archived.commitSha,
                  },
                  env,
                }))
              ) {
                prunedBranches.add(b.branch);
              }
            }
            for (const arch of await listRepoArchiveRefs(repo, env, now)) {
              if (!arch.expired) continue;
              try {
                await withTransientGitLockRetry(() =>
                  runCleanGit(repo, ['update-ref', '--no-deref', '-d', '--', arch.ref, arch.sha], env),
                );
                expiredArchiveRefs.add(arch.ref);
              } catch (err) {
                report.errors.push({ path: arch.ref, error: errorMessage(err) });
              }
            }
          });
        } catch (err) {
          report.errors.push({ path: repo, error: errorMessage(err) });
        }
      }

      if (prunedBranches.size > 0) report.prunedBranches = [...prunedBranches].sort();
      if (expiredArchiveRefs.size > 0) report.expiredArchiveRefs = [...expiredArchiveRefs].sort();
      return report;
    },
  };
}
