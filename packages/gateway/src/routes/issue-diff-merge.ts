import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isForbiddenUploadRootPath, isSensitiveFilePath, parseActorWorkspaceBindingJson,
} from '../../../platform/src/index.ts';
import { assertSafeGitPatch, GIT_SYNC_MAX_PATCH_BYTES } from '../../../node/src/index.ts';
import { resolveDbDir } from '../config.ts';
import type { RouteContext } from './context.ts';
import { isGitlink, operationInProgress, withReviewGitlinks } from './issue-diff-gitlinks.ts';
import { createReviewCommit } from './issue-diff-commit.ts';
import {
  checkMergeConflict,
  collectAuthorizedEnclosingRepoRoots,
  findIssueMerges,
  isControlledGitRepo,
  isDiffPathBytesSensitive,
  matchesSquashCommit,
  parseGitDiffRawZ,
  resolveCheckoutGitDirsSync,
  resolveEnclosingGitRepoTopLevelSync,
  REVIEW_STATUS_ARGS,
  runSafeGit,
  splitBufferNull,
  type CandidateActorWorktreeRow,
  type SquashLanding,
  type VerifiedWorktreeTarget,
} from './issue-diff-git.ts';
import { readBoundedRegularFileNoFollow, writeUploadPart } from './upload-io.ts';

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_MERGES = 32;
const MAX_HISTORY_BYTES = 512 * 1024;
const MAX_ANCESTOR_CACHE_ENTRIES = 1_024;
const HISTORY_CONCURRENCY = 4;
type Landing = Pick<VerifiedWorktreeTarget, 'actorId' | 'branch' | 'target' | 'base' | 'head' | 'repoTopLevel'> & {
  mergedSourceHead: string;
} & ({ mode?: 'merge' } | ({ mode: 'squash' } & SquashLanding));

export const MAX_COMMIT_MESSAGE_BYTES = 4 * 1024;

const ancestorCache = new Map<string, boolean>();
const ISSUE_HISTORY_CACHE_MAX = 256;
interface IssueHistoryCacheEntry { fingerprint: string; result: { merges: VerifiedWorktreeTarget[]; partial: boolean } }
const issueHistoryCache = new Map<string, IssueHistoryCacheEntry>();

function statSignature(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return 'missing';
  }
}

function repoHistoryFingerprint(repo: string): string {
  const gitDirs = resolveCheckoutGitDirsSync(repo);
  const gitDir = gitDirs?.gitDir ?? path.join(repo, '.git');
  const commonDir = gitDirs?.commonDir ?? gitDir;
  const headPath = path.join(gitDir, 'HEAD');
  let targetRef = '';
  try {
    const raw = fs.readFileSync(headPath, 'utf8').trim();
    if (raw.startsWith('ref: refs/heads/')) targetRef = raw.slice('ref: '.length);
  } catch { /* missing HEAD is represented by the stat signature */ }
  return [
    statSignature(headPath),
    targetRef ? statSignature(path.join(commonDir, targetRef)) : 'detached',
    statSignature(path.join(commonDir, 'packed-refs')),
    statSignature(path.join(gitDir, 'logs', 'HEAD')),
    statSignature(path.join(commonDir, 'refs', 'heads')),
    statSignature(path.join(commonDir, 'refs', 'leaf', 'archive')),
  ].join('|');
}

function setIssueHistoryCache(key: string, fingerprint: string, result: { merges: VerifiedWorktreeTarget[]; partial: boolean }): void {
  if (issueHistoryCache.has(key)) issueHistoryCache.delete(key);
  issueHistoryCache.set(key, { fingerprint, result });
  while (issueHistoryCache.size > ISSUE_HISTORY_CACHE_MAX) {
    const oldest = issueHistoryCache.keys().next().value;
    if (oldest === undefined) break;
    issueHistoryCache.delete(oldest);
  }
}

export function clearIssueHistoryCacheForTests(): void {
  issueHistoryCache.clear();
}

function setAncestorCache(key: string, val: boolean): void {
  if (ancestorCache.has(key)) ancestorCache.delete(key);
  ancestorCache.set(key, val);
  while (ancestorCache.size > MAX_ANCESTOR_CACHE_ENTRIES) {
    const oldest = ancestorCache.keys().next().value;
    if (oldest === undefined) break;
    ancestorCache.delete(oldest);
  }
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) break;
      out[idx] = await fn(items[idx]!, idx);
    }
  }));
  return out;
}

async function resolveHeadRefAndOid(repo: string): Promise<{ targetRef: string; headOid: string } | null> {
  const res = await runSafeGit(repo, ['rev-parse', 'HEAD^{commit}', '--symbolic-full-name', 'HEAD']);
  if (!res.ok) return null;
  const lines = res.stdout.toString('utf8').trim().split(/\r?\n/);
  const headOid = lines[0]?.trim() ?? '';
  const targetRef = lines[1]?.trim() ?? '';
  if (!OID.test(headOid)) return null;
  return { targetRef, headOid };
}

// Keep only local commit coordinates. Fast-forwards have no merge commit to
// annotate, and private issue IDs must not end up in published Git history.
function historyDir(ctx: RouteContext) {
  return path.join(resolveDbDir(ctx.config.stateDbPath, path.dirname(ctx.config.tracesDir)), 'issue-merges');
}

async function readLandings(ctx: RouteContext, issueId: string): Promise<Landing[]> {
  if (!/^I\d+$/.test(issueId)) return [];
  const result = await readBoundedRegularFileNoFollow(historyDir(ctx), issueId + '.json', MAX_HISTORY_BYTES);
  if (!result.ok) {
    if (result.status === 404) return [];
    throw new Error('Unreadable merge history');
  }
  const rows: Landing[] = JSON.parse(result.data.toString());
  return rows.slice(0, MAX_MERGES).filter(row =>
    row && [row.actorId, row.branch, row.target, row.repoTopLevel].every(s => typeof s === 'string') &&
    [row.base, row.head, row.mergedSourceHead].every(s => typeof s === 'string' && OID.test(s)) &&
    (row.mode === undefined || row.mode === 'merge' || row.mode === 'squash') &&
    (row.mode !== 'squash' || (typeof row.squashTree === 'string' && OID.test(row.squashTree))));
}

function isMainCheckout(repo: string, roots: readonly string[], enclosingRepoRoots?: ReadonlySet<string>) {
  if (!path.isAbsolute(repo) || !isControlledGitRepo(repo, roots, enclosingRepoRoots) ||
      isForbiddenUploadRootPath(repo) || isSensitiveFilePath(repo).blocked) return false;
  try {
    return fs.realpathSync(repo) === repo && resolveCheckoutGitDirsSync(repo) !== null;
  } catch {
    return false;
  }
}

async function ancestor(repo: string, from: string, to: string): Promise<boolean> {
  if (from === to) return true;
  const cacheable = OID.test(from) && OID.test(to);
  const cacheKey = cacheable ? `${repo}\0${from}\0${to}` : '';
  if (cacheable) {
    const hit = ancestorCache.get(cacheKey);
    if (hit !== undefined) {
      ancestorCache.delete(cacheKey);
      ancestorCache.set(cacheKey, hit);
      return hit;
    }
  }
  const res = await runSafeGit(repo, ['merge-base', '--is-ancestor', from, to]);
  if (cacheable && !res.timedOut && (res.exitCode === 0 || res.exitCode === 1)) {
    setAncestorCache(cacheKey, res.ok);
  }
  return res.ok;
}

function historicalTarget(row: Landing): VerifiedWorktreeTarget {
  const commonDir = resolveCheckoutGitDirsSync(row.repoTopLevel)?.commonDir ?? path.join(row.repoTopLevel, '.git');
  return {
    ...row, rawRepo: row.repoTopLevel, repoCommonDir: commonDir,
    targetHead: row.base, rawWorktree: null, worktreeReal: null, worktreeRemoved: false,
  };
}

// For merges made outside the Console, a branch reflog records the previous
// target tip even after the source branch is deleted. Never guess from dates
// or HEAD^ (a single fast-forward can contain many commits).
export async function issueHistory(
  ctx: RouteContext, issueId: string, actors: readonly CandidateActorWorktreeRow[],
  roots: readonly string[], candidates: readonly string[],
) {
  const enclosingRepoRoots = collectAuthorizedEnclosingRepoRoots(roots);
  const saved = await readLandings(ctx, issueId).catch(() => []);
  const repos = new Set(saved.map(row => row.repoTopLevel));
  const branches = new Map<string, { actorId: string; repo?: string }>();
  for (const actor of actors) {
    if (actor.issue_id?.trim().toUpperCase() !== issueId || !/^[\w.-]{1,128}$/.test(actor.id)) continue;
    const ws = parseActorWorkspaceBindingJson(actor.workspace_json);
    const binding = ws?.kind === 'worktree' ? ws : ws?.retainedBranch ?? ws?.pendingCleanup;
    const rawRepo = binding?.repo ?? (ws?.kind === 'dir' ? ws.root : undefined);
    let repo: string | undefined;
    if (rawRepo) {
      try {
        const real = fs.realpathSync(rawRepo);
        repo = resolveEnclosingGitRepoTopLevelSync(real) ?? real;
      } catch { continue; }
      repos.add(repo);
    }
    for (const name of binding ? [binding.branch] : [`leaf/${actor.id}`, `leaf/${actor.id}/head`]) {
      branches.set(name, { actorId: actor.id, repo });
    }
  }
  for (const candidate of candidates) {
    repos.add(candidate);
    const enclosing = resolveEnclosingGitRepoTopLevelSync(candidate);
    if (enclosing && enclosingRepoRoots.has(enclosing)) {
      repos.add(enclosing);
    }
  }
  const fingerprint = [
    statSignature(path.join(historyDir(ctx), issueId + '.json')),
    ...[...repos].sort().map(repo => `${repo}:${repoHistoryFingerprint(repo)}`),
    ...[...branches.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([branch, actor]) => `${branch}:${actor.actorId}:${actor.repo ?? ''}`),
  ].join('\0');
  const cacheKey = `${issueId}\0${roots.join('\0')}\0${[...repos].sort().join('\0')}`;
  const cached = issueHistoryCache.get(cacheKey);
  if (cached && cached.fingerprint === fingerprint) {
    issueHistoryCache.delete(cacheKey);
    issueHistoryCache.set(cacheKey, cached);
    return cached.result;
  }
  const headByRepo = new Map<string, Promise<{ targetRef: string; headOid: string } | null>>();
  const getRepoHead = (repo: string) => {
    let pending = headByRepo.get(repo);
    if (!pending) {
      pending = resolveHeadRefAndOid(repo);
      headByRepo.set(repo, pending);
    }
    return pending;
  };

  const historyPromise = findIssueMerges(issueId, actors, roots, [...repos]);

  const savedPromise = mapBounded(saved, HISTORY_CONCURRENCY, async (row) => {
    const repo = row.repoTopLevel;
    if (!isMainCheckout(repo, roots, enclosingRepoRoots)) return null;
    const repoHead = await getRepoHead(repo);
    if (!repoHead) return null;
    const checks = row.mode === 'squash'
      ? [matchesSquashCommit(repo, row)]
      : [ancestor(repo, row.base, row.head), ancestor(repo, row.mergedSourceHead, row.head)];
    checks.push(ancestor(repo, row.head, repoHead.headOid));
    return (await Promise.all(checks)).every(Boolean) ? historicalTarget(row) : null;
  });

  const reflogRepos = branches.size ? [...repos].slice(0, 8) : [];
  const reflogPromise = mapBounded(reflogRepos, HISTORY_CONCURRENCY, async (repo) => {
    if (!isMainCheckout(repo, roots, enclosingRepoRoots)) return [] as VerifiedWorktreeTarget[];
    const repoHead = await getRepoHead(repo);
    if (!repoHead || !repoHead.targetRef.startsWith('refs/heads/')) return [] as VerifiedWorktreeTarget[];
    const log = await runSafeGit(repo, [
      'reflog', 'show', '-z', '--no-show-signature', '--no-notes', '--no-patch',
      '--max-count=512', '--format=%H%x00%gs', repoHead.targetRef, '--',
    ]);
    if (!log.ok || log.truncatedBytes) return [] as VerifiedWorktreeTarget[];
    const fields = log.stdout.toString().split('\0');
    const candidatesToVerify: Array<{ actorId: string; branch: string; head: string; base: string }> = [];
    const seenHeads = new Set<string>();
    for (let i = 0; i + 2 < fields.length && candidatesToVerify.length < MAX_MERGES; i += 2) {
      const [head, message, base] = fields.slice(i, i + 3);
      const branch = /^merge (?:refs\/heads\/)?(\S+): Fast-forward$/.exec(message)?.[1];
      const actor = branch && branches.get(branch);
      if (!actor || (actor.repo && actor.repo !== repo) || !OID.test(head) || !OID.test(base)) continue;
      if (seenHeads.has(head)) continue;
      seenHeads.add(head);
      candidatesToVerify.push({ actorId: actor.actorId, branch, head, base });
    }
    const target = repoHead.targetRef.slice('refs/heads/'.length);
    const verified = await mapBounded(candidatesToVerify, HISTORY_CONCURRENCY, async (cand) => {
      const [baseOk, inHead] = await Promise.all([
        ancestor(repo, cand.base, cand.head),
        ancestor(repo, cand.head, repoHead.headOid),
      ]);
      if (!baseOk || !inHead) return null;
      return historicalTarget({
        actorId: cand.actorId, repoTopLevel: repo, branch: cand.branch, target,
        head: cand.head, base: cand.base, mergedSourceHead: cand.head,
      });
    });
    return verified.filter((v): v is VerifiedWorktreeTarget => v !== null);
  });

  const [history, savedValidated, reflogByRepo] = await Promise.all([historyPromise, savedPromise, reflogPromise]);
  const mergers = savedValidated.filter((m): m is VerifiedWorktreeTarget => m !== null);
  const known = [...mergers, ...history.merges];
  for (const entries of reflogByRepo) {
    for (const entry of entries) {
      if (known.length >= MAX_MERGES + 1) break;
      if (known.some(m => m.repoTopLevel === entry.repoTopLevel && m.head === entry.head)) continue;
      known.push(entry);
    }
  }
  const result = { merges: known.slice(0, MAX_MERGES), partial: history.partial || known.length > MAX_MERGES };
  setIssueHistoryCache(cacheKey, fingerprint, result);
  return result;
}

async function cleanTree(repo: string, incoming?: ReadonlySet<string>, lfsEnv?: NodeJS.ProcessEnv) {
  const status = await runSafeGit(repo, REVIEW_STATUS_ARGS, {
    timeoutMs: 10_000,
    allowTrustedGitLfs: true,
    lfsEnv,
  });
  if (!status.ok || status.truncatedBytes) return false;
  if (!status.stdout.length) return true;
  if (!incoming) return false;
  // Latin-1 preserves raw Git path bytes, including non-UTF8 filenames. A
  // nested repository is reported as an untracked path with a trailing slash.
  const untracked = new Set<string>();
  for (const entry of status.stdout.toString('latin1').split('\0')) {
    if (!entry) continue;
    if (!entry.startsWith('?? ')) return false;
    untracked.add(entry.slice(3).replace(/\/$/, ''));
  }
  return !overlaps(incoming, untracked) && !overlaps(untracked, incoming);
}

function overlaps(paths: ReadonlySet<string>, files: ReadonlySet<string>) {
  for (const name of paths) {
    if (files.has(name)) return true;
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      if (files.has(name.slice(0, i))) return true;
    }
  }
  return false;
}

function isDetachedHeadRef(targetRef: string): boolean {
  return targetRef === '' || targetRef === 'HEAD';
}

async function checkedOut(repo: string, target: string, head: string): Promise<boolean> {
  if (!target || target === 'HEAD') return false;
  const resolved = await resolveHeadRefAndOid(repo);
  return Boolean(resolved && resolved.targetRef === 'refs/heads/' + target && resolved.headOid === head);
}

async function resolveCheckedOutForApply(
  repo: string,
  target: string,
  targetHead: string,
  base: string,
): Promise<{ targetRef: string; headOid: string } | null> {
  const resolved = await resolveHeadRefAndOid(repo);
  if (!resolved) return null;
  if (target && target !== 'HEAD' && resolved.targetRef === 'refs/heads/' + target && resolved.headOid === targetHead) {
    return resolved;
  }
  if (isDetachedHeadRef(resolved.targetRef) && (resolved.headOid === targetHead || resolved.headOid === base)) {
    return resolved;
  }
  return null;
}
// Called under the shared worktree lock. Compute a divergent merge without
// touching the index. The only checkout operation is a fast-forward to a
// pinned object, never a merge of a mutable client-supplied ref.
export type MergeReviewResult =
  | { ok: true; squash?: SquashLanding }
  | {
      ok: false;
      reason: 'invalid' | 'target-branch' | 'dirty' | 'constraint' | 'conflict' | 'identity' | 'signing' | 'sensitive';
      detail?: string;
      conflictFiles?: string[];
      sensitiveHiddenCount?: number;
    };

const SAFE_CONFLICT_PATH_RE = /^(?![A-Za-z]:[\\/])(?![\\/])(?!.*(?:^|[\\/])\.\.(?:[\\/]|$))[^\x00-\x1f\x7f]+$/;

/** Parse only repository-relative paths from merge-tree diagnostics. */
export function parseMergeConflictFiles(output: string): string[] {
  const files = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    let candidate: string | undefined;
    const tab = line.indexOf('\t');
    if (tab >= 0) {
      const left = line.slice(0, tab).trim();
      if (/(?:^|\s)[123]$/.test(left) || /\b[123]\s*$/.test(left)) candidate = line.slice(tab + 1).trim();
    }
    const conflict = /\bconflict\b.*\bin\s+(.+)$/i.exec(trimmed);
    if (!candidate && conflict) candidate = conflict[1]!.trim();
    if (!candidate || !SAFE_CONFLICT_PATH_RE.test(candidate)) continue;
    const normalized = candidate.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized || normalized.startsWith('/') || normalized.split('/').some(seg => !seg || seg === '..')) continue;
    files.add(normalized);
  }
  return [...files].sort();
}

export type MergePreflightResult =
  | { state: 'clean' }
  | { state: 'conflicted'; conflictFiles?: string[] }
  | { state: 'blocked'; reason: 'target-branch' }
  | { state: 'unknown' };

export async function checkMergeConflictWithFiles(
  target: Pick<VerifiedWorktreeTarget, 'repoTopLevel' | 'repoCommonDir' | 'base' | 'target' | 'targetHead' | 'head' | 'targetCheckedOut'>,
): Promise<MergePreflightResult> {
  if (
    target.targetCheckedOut === false ||
    target.target === 'HEAD' ||
    (target.targetCheckedOut === undefined && !await checkedOut(target.repoTopLevel, target.target, target.targetHead))
  ) {
    return { state: 'blocked', reason: 'target-branch' };
  }
  const state = await checkMergeConflict(target as VerifiedWorktreeTarget);
  if (state !== 'conflicted') return { state };
  const result = await runSafeGit(target.repoTopLevel, [
    'merge-tree', '--write-tree', '--no-messages', target.targetHead, target.head,
  ], { timeoutMs: 2_000, neutralizeDrivers: true });
  const conflictFiles = result.stdout.length ? parseMergeConflictFiles(result.stdout.toString('utf8')) : [];
  return conflictFiles.length ? { state, conflictFiles } : { state };
}

export async function mergeReview(
  ctx: RouteContext,
  issueId: string,
  review: VerifiedWorktreeTarget,
  opts: { mode?: 'merge' | 'squash'; message?: string; allowSensitive?: boolean } = {},
): Promise<MergeReviewResult> {
  const { repoTopLevel: repo, repoCommonDir, worktreeReal, branch, actorId, target, targetHead, head } = review;
  const mode = opts.mode ?? 'merge';
  const gitDirs = resolveCheckoutGitDirsSync(repo);
  if (!/^I\d+$/.test(issueId) || !gitDirs || gitDirs.commonDir !== repoCommonDir || review.base === head) {
    return { ok: false, reason: 'invalid' };
  }
  if (!await checkedOut(repo, target, targetHead)) return { ok: false, reason: 'target-branch' };
  if (operationInProgress(gitDirs.gitDir)) return { ok: false, reason: 'constraint' };
  // Branch mergeoptions can override strategy or enable autostash, so decline them.
  const config = await runSafeGit(repo, [
    'config', '--includes', '--name-only', '--get-regexp', '^branch\\..*\\.mergeoptions$',
  ]);
  if (config.exitCode !== 1 || config.timedOut || config.stdout.length) return { ok: false, reason: 'constraint' };
  const lfsEnv = ctx.env ?? process.env;
  if (worktreeReal && !await cleanTree(worktreeReal, undefined, lfsEnv)) return { ok: false, reason: 'dirty' };
  let destination = head;
  if (review.base !== targetHead) {
    const result = await runSafeGit(repo, [
      'merge-tree', '--write-tree', '--no-messages', targetHead, head,
    ], { neutralizeDrivers: true });
    const tree = result.stdout.toString().trim();
    if (!result.ok || !OID.test(tree)) {
      if (result.exitCode === 1) {
        const conflictFiles = parseMergeConflictFiles(result.stdout.toString('utf8'));
        return conflictFiles.length ? { ok: false, reason: 'conflict', conflictFiles } : { ok: false, reason: 'conflict' };
      }
      return { ok: false, reason: 'constraint' };
    }
    destination = tree;
  } else if (mode === 'squash') {
    const tree = await runSafeGit(repo, ['rev-parse', '--verify', '--end-of-options', `${head}^{tree}`]);
    if (!tree.ok || !OID.test(tree.stdout.toString('utf8').trim())) return { ok: false, reason: 'constraint' };
    destination = tree.stdout.toString('utf8').trim();
  }
  // Use the actual result tree so a divergent merge's directory renames
  // cannot hide a collision. Disable rename detection to include both paths.
  const changes = await runSafeGit(repo, [
    'diff', '--no-renames', '--raw', '--no-abbrev', '-z', '--ignore-submodules=none',
    '--no-ext-diff', '--no-textconv', targetHead, destination, '--',
  ]);
  if (!changes.ok || changes.truncatedBytes || (mode === 'squash' && !changes.stdout.length)) return { ok: false, reason: 'constraint' };
  const entries = parseGitDiffRawZ(changes.stdout);
  if (!entries.length && mode !== 'squash') return { ok: false, reason: 'constraint' };
  // Git can write the index and working tree before attempting to lock the ref.
  if (entries.some(isGitlink) && (fs.existsSync(path.join(gitDirs.gitDir, 'HEAD.lock')) ||
      fs.existsSync(path.join(repoCommonDir, 'refs', 'heads', target + '.lock')))) {
    return { ok: false, reason: 'constraint' };
  }
  if (!opts.allowSensitive) {
    let sensitiveIncomingCount = 0;
    for (const entry of entries) {
      if (isDiffPathBytesSensitive(entry.pathBytes) || (entry.oldPathBytes && isDiffPathBytesSensitive(entry.oldPathBytes))) {
        sensitiveIncomingCount += 1;
      }
    }
    if (sensitiveIncomingCount > 0) {
      return { ok: false, reason: 'sensitive', sensitiveHiddenCount: sensitiveIncomingCount };
    }
    if (review.base !== targetHead) {
      const branchChanges = await runSafeGit(repo, [
        'diff', '--no-renames', '--name-only', '-z', '--no-ext-diff', '--no-textconv', review.base, head, '--',
      ]);
      if (!branchChanges.ok || branchChanges.truncatedBytes) return { ok: false, reason: 'constraint' };
      let branchSensitiveCount = 0;
      for (const pathBuf of splitBufferNull(branchChanges.stdout, false)) {
        if (pathBuf.length > 0 && isDiffPathBytesSensitive(pathBuf)) branchSensitiveCount += 1;
      }
      if (branchSensitiveCount > 0) {
        return { ok: false, reason: 'sensitive', sensitiveHiddenCount: branchSensitiveCount };
      }
    }
  }
  const incoming = new Set(entries.flatMap(entry => [entry.pathBytes, entry.oldPathBytes].filter(Boolean) as Buffer[])
    .map(pathBuf => pathBuf.toString('latin1')));
  if (!await cleanTree(repo, incoming, lfsEnv)) return { ok: false, reason: 'dirty' };
  let landed = head;
  if (review.base !== targetHead || mode === 'squash') {
    const commit = await createReviewCommit(repo, destination, targetHead, head, ctx.env ?? process.env, {
      mode,
      message: opts.message,
    });
    if (!commit.ok) return commit;
    landed = commit.oid;
    if (!OID.test(landed)) return { ok: false, reason: 'constraint' };
  }
  const coordinates = { repoTopLevel: repo, actorId, branch, target, base: targetHead, head: landed, mergedSourceHead: head };
  const row: Landing = mode === 'squash' ? { ...coordinates, mode, squashTree: destination } : coordinates;
  const previous = await readLandings(ctx, issueId);
  const save = async (rows: Landing[]) => {
    const data = JSON.stringify(rows);
    if (Buffer.byteLength(data) > MAX_HISTORY_BYTES) throw new Error('Merge history too large');
    await writeUploadPart(historyDir(ctx), issueId + '.json', data, false, 0o600);
  };
  if (!await checkedOut(repo, target, targetHead)) {
    return { ok: false, reason: 'constraint' };
  }
  if (!await cleanTree(repo, incoming, lfsEnv)) {
    return { ok: false, reason: 'dirty' };
  }
  // Write before moving HEAD. Readers additionally require reachability, so
  // a crash before the fast-forward cannot publish an unmerged review.
  try {
    await save([row, ...previous].slice(0, MAX_MERGES));
  } catch {
    return { ok: false, reason: 'constraint' };
  }
  const failure = await withReviewGitlinks(repo, targetHead, entries, false, async () => {
    if (entries.some(isGitlink) && (!await checkedOut(repo, target, targetHead) || operationInProgress(gitDirs.gitDir))) return false;
    const merged = await runSafeGit(repo, [
      'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--no-edit', landed,
    ], { neutralizeDrivers: true, allowTrustedGitLfs: true, lfsEnv, timeoutMs: 30_000 });
    return merged.ok || await checkedOut(repo, target, landed);
  });
  if (failure) {
    await save(previous).catch(() => {});
    return { ok: false, reason: failure === 'conflict' ? 'dirty' : failure };
  }
  return { ok: true, squash: row.mode === 'squash' ? row : undefined };
}

export type ApplyLocalResult =
  | { ok: true }
  | { ok: false; reason: 'invalid' | 'target-branch' | 'conflict' | 'sensitive' | 'constraint'; sensitiveHiddenCount?: number };

/** Apply a reviewed commit range into the main checkout without creating a commit. */
export async function applyReviewLocally(
  review: Pick<VerifiedWorktreeTarget, 'repoTopLevel' | 'repoCommonDir' | 'base' | 'head' | 'target' | 'targetHead'>,
  opts: { allowSensitive?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<ApplyLocalResult> {
  const { repoTopLevel: repo, repoCommonDir, base, head, target, targetHead } = review;
  const lfsEnv = opts.env ?? process.env;
  const gitDirs = resolveCheckoutGitDirsSync(repo);
  if (!gitDirs || gitDirs.commonDir !== repoCommonDir || !OID.test(base) || !OID.test(head) || base === head ||
      !OID.test(targetHead)) return { ok: false, reason: 'invalid' };
  const initialCheckout = await resolveCheckedOutForApply(repo, target, targetHead, base);
  if (!initialCheckout) return { ok: false, reason: 'target-branch' };

  if (operationInProgress(gitDirs.gitDir)) return { ok: false, reason: 'constraint' };
  // List both sides of renames using raw paths, including names that Git
  // would quote or that cannot be round-tripped through a JS string.
  const range = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', base, head, '--'];
  const raw = await runSafeGit(repo, ['diff', '--raw', '--no-abbrev', '--ignore-submodules=none', '-z', ...range], { neutralizeDrivers: true });
  if (!raw.ok || raw.truncatedBytes) return { ok: false, reason: 'constraint' };
  const entries = parseGitDiffRawZ(raw.stdout);
  if (!entries.length) return { ok: false, reason: 'invalid' };
  let sensitiveCount = 0;
  for (const entry of entries) {
    if (isDiffPathBytesSensitive(entry.pathBytes) || (entry.oldPathBytes && isDiffPathBytesSensitive(entry.oldPathBytes))) {
      sensitiveCount += 1;
    }
    if (!isGitlink(entry) && ![entry.oldMode, entry.newMode].every(mode => ['000000', '100644', '100755'].includes(mode))) {
      return { ok: false, reason: 'constraint' };
    }
  }
  if (sensitiveCount > 0 && !opts.allowSensitive) {
    return { ok: false, reason: 'sensitive', sensitiveHiddenCount: sensitiveCount };
  }
  const finish = async (apply: () => Promise<boolean>): Promise<ApplyLocalResult> => {
    const failure = await withReviewGitlinks(repo, targetHead, entries, true, async () => {
      const currentCheckout = await resolveHeadRefAndOid(repo);
      const sameCheckout = Boolean(currentCheckout &&
        currentCheckout.targetRef === initialCheckout.targetRef && currentCheckout.headOid === initialCheckout.headOid);
      return sameCheckout && !operationInProgress(gitDirs.gitDir) && await apply();
    });
    return failure ? { ok: false, reason: failure } : { ok: true };
  };
  if (entries.every(isGitlink)) return finish(async () => true);

  // Keep the shared binary patch validator strict. Gitlinks never pass
  // through git apply, which would silently ignore their working trees.
  const patch = await runSafeGit(repo, [
    'diff', '--binary', '--ignore-submodules=all', '--src-prefix=a/', '--dst-prefix=b/', ...range,
  ], { timeoutMs: 30_000, maxBytes: GIT_SYNC_MAX_PATCH_BYTES, neutralizeDrivers: true, allowTrustedGitLfs: true, lfsEnv });
  if (!patch.ok || patch.truncatedBytes || patch.truncatedLines) return { ok: false, reason: 'constraint' };
  if (!patch.stdout.length) return { ok: false, reason: 'invalid' };
  try {
    assertSafeGitPatch(patch.stdout, repo);
  } catch {
    return { ok: false, reason: 'constraint' };
  }

  const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'leaf-apply-'));
  try {
    const patchFile = path.join(tempRoot, 'review.patch');
    await fs.promises.writeFile(patchFile, patch.stdout, { mode: 0o600 });
    const apply = (...flags: string[]) => runSafeGit(repo, [
      '-c', 'apply.ignoreWhitespace=no', 'apply', ...flags, '--binary', '--whitespace=nowarn', '--', patchFile,
    ], { timeoutMs: 30_000, neutralizeDrivers: true, allowTrustedGitLfs: true, lfsEnv });
    // Check the index independently. A file removed from the index may still
    // exist as an untracked file that a plain working-tree apply would edit.
    if (!(await apply('--check', '--cached')).ok || !(await apply('--check')).ok) {
      return { ok: false, reason: 'conflict' };
    }
    return await finish(async () => {
      const currentCheckout = await resolveHeadRefAndOid(repo);
      if (
        !currentCheckout ||
        currentCheckout.targetRef !== initialCheckout.targetRef ||
        currentCheckout.headOid !== initialCheckout.headOid
      ) {
        return false;
      }
      return (await apply()).ok;
    });
  } finally {
    await fs.promises.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}
