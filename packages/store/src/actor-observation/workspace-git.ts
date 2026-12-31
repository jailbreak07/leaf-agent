import fs from 'node:fs';
import path from 'node:path';
import {
  parseActorWorkspaceBindingJson,
  runHardenedGit,
  runHardenedGitSync,
  type ActorWorkspaceBinding,
  type SafeGitRunResult,
} from '../../../platform/src/index.ts';
import type { ActorWorkspaceObservation, WorkspaceGitProbeResult } from './types.ts';

const GIT_STATUS_ARGS = ['status', '--porcelain'] as const;
const GIT_STATUS_OPTIONS = { timeoutMs: 1_500, maxBytes: 2 * 1024 * 1024, allowTrustedGitLfs: true };
const ASYNC_GIT_STATUS_TTL_MS = 3_000;
const asyncGitStatusCache = new Map<string, { expiresAt: number; result: WorkspaceGitProbeResult }>();
const asyncGitStatusInflight = new Map<string, Promise<WorkspaceGitProbeResult>>();

function readGitHeadBranchFast(root: string): string | null {
  try {
    const dotGit = path.join(root, '.git');
    const st = fs.lstatSync(dotGit);
    let gitDir: string | null = null;
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/im.exec(text);
      if (m?.[1]) gitDir = path.resolve(root, m[1].trim());
    }
    if (!gitDir) return null;
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headRaw);
    return refMatch?.[1] ? refMatch[1].trim() : null;
  } catch {
    return null;
  }
}

function workspaceGitStatus(branch: string | null, result?: SafeGitRunResult): WorkspaceGitProbeResult {
  if (!result?.ok || result.truncatedBytes) {
    return { exists: true, gitStatus: 'unknown', dirtyFiles: null, branch };
  }
  const dirtyFiles = result.stdout.toString('utf8').split(/\r?\n/).filter((line) => line.trim()).length;
  return { exists: true, gitStatus: dirtyFiles > 0 ? 'dirty' : 'clean', dirtyFiles, branch };
}

export function probeWorkspaceGitState(
  root: string | null | undefined,
  opts?: { probeGitStatus?: boolean; cache?: Map<string, WorkspaceGitProbeResult> },
): WorkspaceGitProbeResult {
  if (!root || typeof root !== 'string' || !root.trim()) {
    return { exists: false, gitStatus: 'missing', dirtyFiles: null, branch: null };
  }
  const absRoot = path.resolve(root.trim());
  const cacheKey = `${opts?.probeGitStatus === false ? '0' : '1'}:${absRoot}`;
  const cached = opts?.cache?.get(cacheKey);
  if (cached) return cached;

  let isDir = false;
  try {
    isDir = fs.statSync(absRoot).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    const res: WorkspaceGitProbeResult = {
      exists: false,
      gitStatus: 'missing',
      dirtyFiles: null,
      branch: null,
    };
    opts?.cache?.set(cacheKey, res);
    return res;
  }

  const dotGitPath = path.join(absRoot, '.git');
  let hasDotGit = false;
  try {
    const st = fs.lstatSync(dotGitPath);
    hasDotGit = st.isDirectory() || st.isFile();
  } catch {
    hasDotGit = false;
  }
  const cacheResult = (res: WorkspaceGitProbeResult): WorkspaceGitProbeResult => {
    opts?.cache?.set(cacheKey, res);
    return res;
  };
  if (!hasDotGit) {
    return cacheResult({ exists: true, gitStatus: 'not_git', dirtyFiles: null, branch: null });
  }

  const branch = readGitHeadBranchFast(absRoot);
  if (opts?.probeGitStatus === false) {
    return cacheResult(workspaceGitStatus(branch));
  }

  try {
    return cacheResult(workspaceGitStatus(branch, runHardenedGitSync(absRoot, GIT_STATUS_ARGS, GIT_STATUS_OPTIONS)));
  } catch {
    return cacheResult(workspaceGitStatus(branch));
  }
}

/**
 * Non-blocking counterpart used by the KernelServer RPC loop. Branch and filesystem
 * metadata remain cheap synchronous reads, while `git status` is deduplicated and
 * cached for a short window so concurrent `actor.ps` calls never block the loop.
 */
export async function probeWorkspaceGitStateAsync(
  root: string | null | undefined,
  opts?: { probeGitStatus?: boolean },
): Promise<WorkspaceGitProbeResult> {
  if (!root || typeof root !== 'string' || !root.trim()) {
    return { exists: false, gitStatus: 'missing', dirtyFiles: null, branch: null };
  }
  const absRoot = path.resolve(root.trim());
  let base: WorkspaceGitProbeResult;
  try {
    base = probeWorkspaceGitState(absRoot, { probeGitStatus: false });
  } catch {
    return { exists: false, gitStatus: 'missing', dirtyFiles: null, branch: null };
  }
  if (opts?.probeGitStatus === false || base.gitStatus !== 'unknown') return base;
  const now = Date.now();
  const cached = asyncGitStatusCache.get(absRoot);
  if (cached && cached.expiresAt > now) return cached.result;
  const existing = asyncGitStatusInflight.get(absRoot);
  if (existing) return existing;
  const task = (async () => {
    let result = base;
    try {
      result = workspaceGitStatus(base.branch, await runHardenedGit(absRoot, GIT_STATUS_ARGS, GIT_STATUS_OPTIONS));
    } catch {
      result = base;
    }
    const expiresAt = Date.now() + ASYNC_GIT_STATUS_TTL_MS;
    if (asyncGitStatusCache.size >= 512) {
      for (const [cachedRoot, entry] of asyncGitStatusCache) {
        if (entry.expiresAt <= Date.now()) asyncGitStatusCache.delete(cachedRoot);
      }
    }
    asyncGitStatusCache.set(absRoot, { expiresAt, result });
    return result;
  })().finally(() => {
    asyncGitStatusInflight.delete(absRoot);
  });
  asyncGitStatusInflight.set(absRoot, task);
  return task;
}

export function resolveAuthoritativeWorkspace(actorRow: Record<string, unknown>): {
  binding: ActorWorkspaceBinding | null;
  kind: 'worktree' | 'dir' | 'none';
  root: string | null;
  branch: string | null;
  repo: string | null;
  writeScope: string[];
} {
  const parsed = parseActorWorkspaceBindingJson(
    typeof actorRow.workspace_json === 'string' ? actorRow.workspace_json : null,
  );
  const workDirCol =
    typeof actorRow.work_dir === 'string' && actorRow.work_dir.trim().length > 0
      ? actorRow.work_dir.trim()
      : null;

  if (parsed) {
    if (parsed.kind === 'worktree') {
      return {
        binding: parsed,
        kind: 'worktree',
        root: parsed.root,
        branch: parsed.branch,
        repo: parsed.repo,
        writeScope: [...parsed.writeScope],
      };
    }
    if (parsed.kind === 'none') {
      return {
        binding: parsed,
        kind: 'none',
        root: null,
        branch: null,
        repo: null,
        writeScope: [],
      };
    }
    return {
      binding: parsed,
      kind: 'dir',
      root: parsed.root,
      branch: null,
      repo: null,
      writeScope: [...(parsed.writeScope ?? [])],
    };
  }

  if (!workDirCol) {
    return {
      binding: null,
      kind: 'none',
      root: null,
      branch: null,
      repo: null,
      writeScope: [],
    };
  }
  return {
    binding: null,
    kind: 'dir',
    root: workDirCol,
    branch: null,
    repo: null,
    writeScope: [],
  };
}

export function formatWorkspaceCompactTag(ws: ActorWorkspaceObservation): string {
  if (ws.kind === 'worktree') {
    const branchLabel = ws.branch ?? 'detached';
    const dirtySuffix =
      ws.gitStatus === 'dirty' && ws.dirtyFiles !== null && ws.dirtyFiles > 0
        ? `dirty:${ws.dirtyFiles}`
        : ws.gitStatus;
    return `worktree:${branchLabel}(${dirtySuffix})`;
  }
  if (ws.kind === 'dir') {
    return ws.exists ? 'dir' : 'dir(missing)';
  }
  return 'none';
}
