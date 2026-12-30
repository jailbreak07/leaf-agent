import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  parseGitStatusPorcelainZ as parseGitStatusPorcelainZEntries,
} from '../../../../../platform/src/index.ts';
import { errorMessage } from '../../../cli-output.ts';
import { canonicalizePathBestEffort, withReadOnlyDb, type CtxEnv } from '../../env.ts';
import {
  DEFAULT_PIPELINE_GIT_TIMEOUT_MS,
  WORKTREE_PROBE_CONCURRENCY,
  type PipelineConflictActorRef,
  type PipelineDirtyFileConflict,
  type PipelineQueryOptions,
  type PipelineScoreboard,
  type PipelineWorktreeEntry,
  type WorktreeDirtyProbeResult,
} from './contracts.ts';
import { queryPipelineDbSnapshot } from './db-snapshot.ts';

const execFileAsync = promisify(execFile);

function normalizeRepoRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * Parses `git status --porcelain -z -uall` NUL-delimited output into a sorted,
 * deduplicated list of repo-relative modified/untracked/renamed file paths.
 */
export function parseGitStatusPorcelainZ(stdout: string): string[] {
  const files = new Set<string>();
  for (const entry of parseGitStatusPorcelainZEntries(stdout)) {
    const filePath = normalizeRepoRelPath(entry.path);
    if (filePath) files.add(filePath);
    if (entry.origPath) {
      const origPath = normalizeRepoRelPath(entry.origPath);
      if (origPath) files.add(origPath);
    }
  }
  return [...files].sort((a, b) => a.localeCompare(b));
}

/**
 * Runs a strictly read-only, short-timeout `git status --porcelain -z -uall`
 * probe on a single worktree directory. Never throws; degrades safely on timeout,
 * missing directory, non-git path, or git error.
 */
export async function probeWorktreeDirtyFiles(
  root: string,
  opts: { timeoutMs?: number } = {},
): Promise<WorktreeDirtyProbeResult> {
  const trimmed = typeof root === 'string' ? root.trim() : '';
  if (!trimmed) return { probeStatus: 'missing', dirtyFiles: [] };
  const absRoot = path.resolve(trimmed);
  try {
    if (!fs.statSync(absRoot).isDirectory()) return { probeStatus: 'missing', dirtyFiles: [] };
  } catch {
    return { probeStatus: 'missing', dirtyFiles: [] };
  }
  try {
    const st = fs.lstatSync(path.join(absRoot, '.git'));
    if (!st.isDirectory() && !st.isFile()) return { probeStatus: 'not_git', dirtyFiles: [] };
  } catch {
    return { probeStatus: 'not_git', dirtyFiles: [] };
  }

  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs)
      : DEFAULT_PIPELINE_GIT_TIMEOUT_MS;

  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', absRoot, 'status', '--porcelain', '-z', '-uall'],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
    );
    return { probeStatus: 'ok', dirtyFiles: parseGitStatusPorcelainZ(stdout) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
    const reason =
      e?.killed || e?.signal === 'SIGTERM' || e?.code === 'ETIMEDOUT'
        ? `timeout(${timeoutMs}ms)`
        : e?.code || errorMessage(err);
    return { probeStatus: 'degraded', dirtyFiles: [], error: reason };
  }
}

export async function buildPipelineScoreboard(
  ctxEnv: CtxEnv,
  opts: PipelineQueryOptions = {},
): Promise<PipelineScoreboard> {
  // Hold the read-only SQLite handle strictly for synchronous queries, then close it
  // before spawning any read-only `git status --porcelain` child processes.
  const dbSnap = withReadOnlyDb(ctxEnv, (db) => queryPipelineDbSnapshot(db, opts));
  const probeFn = opts.probeWorktreeDirtyFiles ?? probeWorktreeDirtyFiles;
  const gitTimeoutMs = opts.gitTimeoutMs ?? DEFAULT_PIPELINE_GIT_TIMEOUT_MS;

  const worktrees: PipelineWorktreeEntry[] = new Array(dbSnap.worktreeCandidates.length);
  const probeCache = new Map<string, Promise<WorktreeDirtyProbeResult>>();

  let cursor = 0;
  const workerCount = Math.min(WORKTREE_PROBE_CONCURRENCY, dbSnap.worktreeCandidates.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= dbSnap.worktreeCandidates.length) return;
        const cand = dbSnap.worktreeCandidates[idx]!;
        const cacheKey = path.resolve(cand.root);
        let probePromise = probeCache.get(cacheKey);
        if (!probePromise) {
          probePromise = probeFn(cand.root, { timeoutMs: gitTimeoutMs }).catch((err) => ({
            probeStatus: 'degraded' as const,
            dirtyFiles: [],
            error: errorMessage(err),
          }));
          probeCache.set(cacheKey, probePromise);
        }
        const probe = await probePromise;
        worktrees[idx] = {
          ...cand,
          probeStatus: probe.probeStatus,
          dirtyFiles: probe.dirtyFiles,
          ...(probe.error ? { error: probe.error } : {}),
        };
      }
    }),
  );

  // Detect dirty-file intersections across >=2 distinct active worktrees in the same repo.
  const byRepoAndPath = new Map<string, { path: string; repo: string; actorsById: Map<string, PipelineConflictActorRef> }>();
  let degradedWorktreeProbes = 0;
  for (const wt of worktrees) {
    if (wt.probeStatus === 'degraded') degradedWorktreeProbes += 1;
    if (wt.probeStatus !== 'ok' || wt.dirtyFiles.length === 0) continue;
    const canonRepo = canonicalizePathBestEffort(wt.repo);
    for (const filePath of wt.dirtyFiles) {
      const key = `${canonRepo}\0${filePath}`;
      let bucket = byRepoAndPath.get(key);
      if (!bucket) {
        bucket = { path: filePath, repo: wt.repo, actorsById: new Map() };
        byRepoAndPath.set(key, bucket);
      }
      if (!bucket.actorsById.has(wt.actorId)) {
        bucket.actorsById.set(wt.actorId, {
          actorId: wt.actorId,
          name: wt.name,
          status: wt.status,
          branch: wt.branch,
          issueId: wt.issueId,
        });
      }
    }
  }

  const dirtyFileConflicts: PipelineDirtyFileConflict[] = [];
  for (const bucket of byRepoAndPath.values()) {
    if (bucket.actorsById.size >= 2) {
      dirtyFileConflicts.push({
        path: bucket.path,
        repo: bucket.repo,
        actors: [...bucket.actorsById.values()].sort((a, b) => a.actorId.localeCompare(b.actorId)),
      });
    }
  }
  dirtyFileConflicts.sort((a, b) => b.actors.length - a.actors.length || a.path.localeCompare(b.path));

  return {
    generatedAt: dbSnap.nowMs,
    poolCapacity: dbSnap.poolCapacity,
    concurrency: dbSnap.concurrency,
    readyIssues: dbSnap.readyIssues,
    worktrees,
    dirtyFileConflicts,
    degradedWorktreeProbes,
  };
}
