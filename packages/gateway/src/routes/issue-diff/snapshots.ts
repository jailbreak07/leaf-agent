import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathWithinOrEqual, parseActorWorkspaceBindingJson } from '../../../../platform/src/index.ts';
import { normalizeSearchRoots, queryActiveRootWorkspaceJsons, queryIssueWorktreeCandidateRows } from '../../../../store/src/index.ts';
import { githubCompareUrl } from '../issue-diff-github.ts';
import { checkMergeConflictWithFiles, issueHistory } from '../issue-diff-merge.ts';
import { type RouteContext } from '../context.ts';
import {
  ISSUE_DIFF_MAX_FILES, ISSUE_DIFF_MAX_PATCH_BYTES, collectAuthorizedEnclosingRepoRoots, decodeGitPathBytes,
  detachBufferSlice, gitDiffPathPairKey, isDiffPathBytesSensitive, isDiffPathSensitive, parseGitDiffNumstatZ,
  parseGitDiffRawZ, resolveCheckoutGitDirsSync, runSafeGit, splitBufferNull, verifyActorWorktree,
  type CandidateActorWorktreeRow, type ParsedNumstatEntry, type VerifiedWorktreeTarget,
} from '../issue-diff-git.ts';
import { resolveIssueDiffTestsAsync, type IssueDiffTestsState } from '../issue-diff-tests.ts';
import {
  type InternalDiffFile, type IssueDiffFileEntry, type IssueDiffReviewSummary,
  type StoredReviewSnapshot,
} from './types.ts';

type IssuedSnapshotRecord = { issueId: string; createdAt: number };
type IssueDiffSnapshotRegistry = { activeSnapshots: Map<string, StoredReviewSnapshot>; mergedSnapshots: Map<string, StoredReviewSnapshot>; issued: Map<string, IssuedSnapshotRecord> };

const MAX_ACTIVE_SNAPSHOTS = 512;
const MAX_MERGED_SNAPSHOTS = 512;
const SNAPSHOT_TTL_MS = 30 * 60 * 1_000;
const snapshotRegistryByStore = new WeakMap<object, IssueDiffSnapshotRegistry>();
export const mergedFreshnessCache = new Map<string, { fingerprint: string; ok: boolean }>();
function diffStatSignature(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return 'missing';
  }
}

export function actorWorkspaceFingerprint(actor: CandidateActorWorktreeRow | undefined): string {
  return actor ? `${actor.id}:${actor.issue_id ?? ''}:${actor.workspace_json ?? ''}` : 'missing';
}

export function mergedFreshnessFingerprint(snapshot: StoredReviewSnapshot): string {
  const gitDirs = resolveCheckoutGitDirsSync(snapshot.repoTopLevel);
  const gitDir = gitDirs?.gitDir ?? snapshot.repoCommonDir;
  const commonDir = gitDirs?.commonDir ?? snapshot.repoCommonDir;
  const headPath = path.join(gitDir, 'HEAD');
  let targetRef = '';
  try {
    const raw = fs.readFileSync(headPath, 'utf8').trim();
    if (raw.startsWith('ref: refs/heads/')) targetRef = raw.slice('ref: '.length);
  } catch { /* missing HEAD is represented by the stat signature */ }
  return [
    diffStatSignature(headPath),
    targetRef ? diffStatSignature(path.join(commonDir, targetRef)) : 'detached',
    diffStatSignature(path.join(commonDir, 'packed-refs')),
    diffStatSignature(path.join(gitDir, 'logs', 'HEAD')),
    diffStatSignature(path.join(commonDir, 'refs', 'heads')),
    diffStatSignature(path.join(commonDir, 'refs', 'leaf', 'archive')),
  ].join('|');
}

export function getSnapshotRegistry(store: object): IssueDiffSnapshotRegistry {
  let reg = snapshotRegistryByStore.get(store);
  if (!reg) {
    reg = { activeSnapshots: new Map(), mergedSnapshots: new Map(), issued: new Map() };
    snapshotRegistryByStore.set(store, reg);
  }
  return reg;
}

export function setBoundedMap<K, V>(map: Map<K, V>, key: K, val: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function getRegisteredSnapshot(
  registry: IssueDiffSnapshotRegistry,
  reviewId: string,
): StoredReviewSnapshot | undefined {
  const active = registry.activeSnapshots.get(reviewId);
  if (active) {
    registry.activeSnapshots.delete(reviewId);
    registry.activeSnapshots.set(reviewId, active);
    return active;
  }
  const merged = registry.mergedSnapshots.get(reviewId);
  if (merged) {
    registry.mergedSnapshots.delete(reviewId);
    registry.mergedSnapshots.set(reviewId, merged);
    return merged;
  }
  return undefined;
}

export function storeRegisteredSnapshot(
  registry: IssueDiffSnapshotRegistry,
  snapshot: StoredReviewSnapshot,
): void {
  if (snapshot.summary.state === 'merged') {
    registry.activeSnapshots.delete(snapshot.id);
    setBoundedMap(registry.mergedSnapshots, snapshot.id, snapshot, MAX_MERGED_SNAPSHOTS);
  } else {
    registry.mergedSnapshots.delete(snapshot.id);
    setBoundedMap(registry.activeSnapshots, snapshot.id, snapshot, MAX_ACTIVE_SNAPSHOTS);
  }
}

export function deleteRegisteredSnapshot(registry: IssueDiffSnapshotRegistry, reviewId: string): void {
  registry.activeSnapshots.delete(reviewId);
  registry.mergedSnapshots.delete(reviewId);
  mergedFreshnessCache.delete(reviewId);
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]!, idx);
    }
  }));
  return results;
}

function mintOpaqueId(secret: string, prefix: 'rev' | 'file', parts: readonly string[]): string {
  const h = crypto.createHmac('sha256', secret);
  h.update(`leaf-diff:${prefix}:`);
  for (const part of parts) {
    h.update(part);
    h.update('\0');
  }
  return `${prefix}_${h.digest('hex').slice(0, 24)}`;
}

export function collectControlledRepoRoots(ctx: RouteContext) {
  const candidates: string[] = [...ctx.store.getAuthorizedSearchRoots(ctx.config.workFileRoots)];
  const env = ctx.env ?? process.env;
  for (const raw of [env.LEAF_REPO_DIR, env.LEAF_WORKSPACE_DIR]) {
    if (typeof raw === 'string' && raw.trim() && path.isAbsolute(raw.trim())) {
      candidates.push(raw.trim());
    }
  }
  for (const wsJson of queryActiveRootWorkspaceJsons(ctx.store.db, 16)) {
    const ws = parseActorWorkspaceBindingJson(wsJson);
    if (ws?.kind === 'dir' && path.isAbsolute(ws.root)) {
      candidates.push(ws.root);
    }
  }
  const controlledRoots = normalizeSearchRoots(candidates);
  const enclosingRepoRoots = [...collectAuthorizedEnclosingRepoRoots(controlledRoots)];
  return {
    controlledRoots,
    repoCandidates: [...new Set([...(ctx.config.workFileRoots ?? []), ...candidates, ...enclosingRepoRoots])],
  };
}

export function queryIssueWorktreeActors(
  ctx: RouteContext,
  issueId: string,
  assigneeId: string | null,
): CandidateActorWorktreeRow[] {
  return queryIssueWorktreeCandidateRows(ctx.store.db, issueId, assigneeId).map((row) => ({
    ...row,
    project_id: null,
  }));
}

function inspectUntrackedWorkspaceFile(worktree: string, relPath: string): { added: number; deleted: number; binary: boolean } {
  if (isDiffPathSensitive(relPath)) return { added: 0, deleted: 0, binary: true };
  const absolute = path.resolve(worktree, relPath);
  if (!isPathWithinOrEqual(absolute, worktree)) return { added: 0, deleted: 0, binary: true };
  try {
    const st = fs.lstatSync(absolute);
    if (!st.isFile() || st.isSymbolicLink() || st.size > ISSUE_DIFF_MAX_PATCH_BYTES) {
      return { added: 0, deleted: 0, binary: true };
    }
    const data = fs.readFileSync(absolute);
    if (data.includes(0)) return { added: 0, deleted: 0, binary: true };
    if (data.length === 0) return { added: 0, deleted: 0, binary: false };
    const text = data.toString('utf8');
    const lines = text.split(/\r?\n/);
    const added = text.endsWith('\n') || text.endsWith('\r') ? Math.max(0, lines.length - 1) : lines.length;
    return { added, deleted: 0, binary: false };
  } catch {
    return { added: 0, deleted: 0, binary: true };
  }
}

export async function buildReviewSnapshot(
  ctx: RouteContext,
  issueId: string,
  target: VerifiedWorktreeTarget,
  controlledRoots: readonly string[],
): Promise<StoredReviewSnapshot | null> {
  const merged = Boolean(target.mergedSourceHead);
  const countHead = target.mode === 'squash' ? target.head : target.mergedSourceHead ?? target.head;
  const [countRes, statusRes, workspaceNumstatRes, rawDiffRes, conflictResult, headCommitTsRes, githubUrl] = await Promise.all([
    runSafeGit(target.repoTopLevel, ['rev-list', '--count', '--end-of-options', `${target.base}..${countHead}`, '--']),
    target.worktreeReal
      ? runSafeGit(target.worktreeReal, [
          'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty',
        ], { allowTrustedGitLfs: true, lfsEnv: ctx.env ?? process.env })
      : Promise.resolve({ ok: true, stdout: Buffer.alloc(0), truncatedBytes: false, truncatedLines: false, timedOut: false }),
    target.worktreeReal
      ? runSafeGit(target.worktreeReal, [
          'diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', 'HEAD', '--',
        ], { neutralizeDrivers: true })
      : Promise.resolve({ ok: true, stdout: Buffer.alloc(0), truncatedBytes: false, truncatedLines: false, timedOut: false }),
    runSafeGit(target.repoTopLevel, [
      'diff', '--raw', '--numstat', '-z', '--no-abbrev', '-M', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short',
      target.base, target.head,
    ], { neutralizeDrivers: true }),
    merged ? Promise.resolve({ state: 'unknown' as const, conflictFiles: undefined }) : checkMergeConflictWithFiles(target),
    merged ? null : runSafeGit(target.repoTopLevel, ['show', '-s', '--no-show-signature', '--format=%ct', '--end-of-options', target.head, '--']),
    merged || target.base === target.head ? undefined : githubCompareUrl(target),
  ]);

  let partial = false;
  if (rawDiffRes.timedOut || rawDiffRes.truncatedBytes) partial = true;
  if (workspaceNumstatRes.timedOut || workspaceNumstatRes.truncatedBytes) partial = true;
  if (!statusRes.ok || statusRes.truncatedBytes || !workspaceNumstatRes.ok || workspaceNumstatRes.truncatedBytes) partial = true;
  if (!rawDiffRes.ok && !rawDiffRes.timedOut && !rawDiffRes.truncatedBytes) return null;

  if (merged && rawDiffRes.ok && !rawDiffRes.stdout.length) return null;

  const commits = countRes.ok
    ? Math.max(0, Number.parseInt(countRes.stdout.toString('utf8').trim(), 10) || 0)
    : 0;
  let dirty = target.worktreeReal ? (statusRes.ok ? statusRes.stdout.length > 0 : true) : false;

  const reviewId = mintOpaqueId(ctx.config.sessionSecret, 'rev', [
    issueId,
    target.actorId,
    target.repoCommonDir,
    target.branch,
    target.base,
    target.head,
    target.targetHead,
    merged ? 'merged' : target.worktreeReal ?? 'removed',
    target.target,
    ...(merged || target.targetCheckedOut !== false ? [] : ['detached']),
    githubUrl ?? '',
    crypto.createHash('sha256').update(statusRes.stdout).digest('hex'),
    crypto.createHash('sha256').update(workspaceNumstatRes.stdout).digest('hex'),
    `${workspaceNumstatRes.ok ? 'ok' : 'error'}:${workspaceNumstatRes.truncatedBytes ? 'bytes' : ''}${workspaceNumstatRes.truncatedLines ? 'lines' : ''}`,
  ]);

  const rawEntries = parseGitDiffRawZ(rawDiffRes.stdout, { dropTrailingIncomplete: rawDiffRes.truncatedBytes });
  const numstatMap = rawDiffRes.ok
    ? parseGitDiffNumstatZ(rawDiffRes.stdout, { dropTrailingIncomplete: rawDiffRes.truncatedBytes })
    : new Map<string, ParsedNumstatEntry>();
  if (!rawDiffRes.ok) partial = true;

  const files: InternalDiffFile[] = [];
  const filesById = new Map<string, InternalDiffFile>();
  let totalAdded = 0;
  let totalDeleted = 0;
  let sensitiveHiddenCount = 0;
  let committedSensitiveHiddenCount = 0;
  let hiddenNonEnvironmentCount = 0;
  let workspaceFilesCount = 0;
  let workspaceAdded = 0;
  let workspaceDeleted = 0;
  const workspaceNumstatMap = workspaceNumstatRes.ok
    ? parseGitDiffNumstatZ(workspaceNumstatRes.stdout, { dropTrailingIncomplete: workspaceNumstatRes.truncatedBytes })
    : new Map<string, ParsedNumstatEntry>();

  for (const entry of rawEntries) {
    if (
      isDiffPathBytesSensitive(entry.pathBytes) ||
      (entry.oldPathBytes && isDiffPathBytesSensitive(entry.oldPathBytes))
    ) {
      committedSensitiveHiddenCount += 1;
      sensitiveHiddenCount += 1;
      continue;
    }

    if (files.length >= ISSUE_DIFF_MAX_FILES) {
      partial = true;
      continue;
    }

    const isSymlink = entry.oldMode === '120000' || entry.newMode === '120000';
    const isSubmodule = entry.oldMode === '160000' || entry.newMode === '160000';
    const pathPairKey = gitDiffPathPairKey(entry.oldPathBytes, entry.pathBytes);
    const stat = numstatMap.get(pathPairKey);
    const binary = Boolean(stat?.binary);
    const added = binary || isSymlink || isSubmodule ? 0 : (stat?.added ?? 0);
    const deleted = binary || isSymlink || isSubmodule ? 0 : (stat?.deleted ?? 0);
    const fileId = mintOpaqueId(ctx.config.sessionSecret, 'file', [
      reviewId,
      entry.status,
      pathPairKey,
    ]);

    const item: InternalDiffFile = {
      id: fileId,
      path: entry.path,
      oldPath: entry.oldPath,
      pathBytes: entry.pathBytes,
      oldPathBytes: entry.oldPathBytes,
      nonUtf8Path: entry.nonUtf8Path,
      oldMode: entry.oldMode,
      newMode: entry.newMode,
      oldSha: entry.oldSha,
      newSha: entry.newSha,
      status: entry.status,
      added,
      deleted,
      binary,
      isSymlink,
      isSubmodule,
    };
    files.push(item);
    filesById.set(fileId, item);
    totalAdded += added;
    totalDeleted += deleted;
  }

  // Keep commit totals and test evidence separate from live index / working tree previews.
  if (target.worktreeReal) {
    const committedCount = files.length;
    const records = splitBufferNull(statusRes.stdout, true); // never use an incomplete path from truncated output
    workspace: for (const record of records) {
      if (record.length < 4) continue;
      const nameBytes = detachBufferSlice(record.subarray(3));
      if (isDiffPathBytesSensitive(nameBytes)) {
        sensitiveHiddenCount += 1;
        if (!/^((?:[^/]+)\/)*\.env(?:\.[^/]*)?$/i.test(nameBytes.toString('utf8'))) {
          hiddenNonEnvironmentCount += 1;
        }
        continue;
      }
      const decoded = decodeGitPathBytes(nameBytes);
      const pathKey = gitDiffPathPairKey(null, nameBytes);
      const code0 = String.fromCharCode(record[0] ?? 0);
      const code1 = String.fromCharCode(record[1] ?? 0);
      const untracked = code0 === '?' || code1 === '?';
      const stat = workspaceNumstatMap.get(pathKey);
      const untrackedStats = untracked && !decoded.nonUtf8
        ? inspectUntrackedWorkspaceFile(target.worktreeReal, decoded.display)
        : null;
      const stats = untrackedStats ?? {
        added: stat?.added ?? 0,
        deleted: stat?.deleted ?? 0,
        binary: stat?.binary ?? false,
      };
      workspaceFilesCount += 1;
      workspaceAdded += stats.binary ? 0 : stats.added;
      workspaceDeleted += stats.binary ? 0 : stats.deleted;
      for (const column of [0, 1]) {
        const codeByte = record[column];
        if (!codeByte || codeByte === 0x20 || (column && codeByte === 0x3f)) continue;
        const code = String.fromCharCode(codeByte);
        if (filesById.size - committedCount >= ISSUE_DIFF_MAX_FILES) { partial = true; break workspace; }
        const stage = code === '?' ? 'untracked' : column ? 'unstaged' : 'staged';
        const id = mintOpaqueId(ctx.config.sessionSecret, 'file', [reviewId, stage, pathKey]);
        const status = code === '?' || code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'T' ? 'typechange' : 'modified';
        filesById.set(id, {
          id,
          path: decoded.display,
          oldPath: null,
          pathBytes: nameBytes,
          oldPathBytes: null,
          nonUtf8Path: decoded.nonUtf8,
          oldMode: '',
          newMode: '',
          oldSha: '',
          newSha: '',
          stage,
          status,
          added: stats.added,
          deleted: stats.deleted,
          binary: stats.binary,
          isSymlink: false,
          isSubmodule: false,
        });
      }
    }
  }

  // Materialized .env* files are local runtime inputs and must not block a
  // commit merge. Other hidden sensitive paths remain a dirty-worktree guard.
  if (target.worktreeReal && statusRes.ok) {
    dirty = workspaceFilesCount > 0 || hiddenNonEnvironmentCount > 0;
  }

  const env = ctx.env ?? process.env;
  const knownRoots = [
    target.repoTopLevel,
    target.repoCommonDir,
    ...(target.worktreeReal ? [target.worktreeReal] : []),
    target.rawRepo,
    ...(target.rawWorktree ? [target.rawWorktree] : []),
    os.homedir(),
    env.HOME ?? '',
    env.USERPROFILE ?? '',
    ...controlledRoots,
  ];
  const headCommitSec = headCommitTsRes?.ok
    ? Number.parseInt(headCommitTsRes.stdout.toString('utf8').trim(), 10)
    : Number.NaN;
  const headCommitMs = Number.isFinite(headCommitSec) && headCommitSec > 0 ? headCommitSec * 1_000 : null;
  const tests: IssueDiffTestsState = merged
    ? { state: 'unconfigured', head: target.head, checks: [] }
    : await resolveIssueDiffTestsAsync({
        db: ctx.store.db,
        tracesDir: ctx.store.tracesDir,
        issueId,
        actorId: target.actorId,
        head: target.head,
        headCommitMs,
        dirty,
        worktreeReal: target.worktreeReal ?? target.repoTopLevel,
        repoTopLevel: target.repoTopLevel,
        rawWorktree: target.rawWorktree ?? undefined,
        rawRepo: target.rawRepo,
        knownRoots,
      });

  const summary: IssueDiffReviewSummary = {
    state: merged ? 'merged' : 'active',
    id: reviewId,
    actorId: target.actorId,
    branch: target.branch,
    base: target.base,
    head: target.head,
    target: target.target,
    commits,
    dirty,
    ...(target.worktreeRemoved ? { worktreeRemoved: true } : {}),
    conflict: {
      state: conflictResult.state,
      ...(conflictResult.state === 'blocked' ? { reason: conflictResult.reason } : {}),
      target: target.target,
      targetHead: target.targetHead,
      head: target.head,
      ...(conflictResult.state === 'conflicted' && conflictResult.conflictFiles?.length
        ? { conflictFiles: conflictResult.conflictFiles }
        : {}),
    },
    tests,
    totals: {
      files: files.length,
      added: totalAdded,
      deleted: totalDeleted,
    },
    partial,
    workspaceTotals: { files: workspaceFilesCount, added: workspaceAdded, deleted: workspaceDeleted },
    sensitiveHiddenCount,
    committedSensitiveHiddenCount,
    ...(githubUrl ? { githubCompareUrl: githubUrl } : {}),
  };

  return {
    id: reviewId,
    issueId,
    actorId: target.actorId,
    repoTopLevel: target.repoTopLevel,
    repoCommonDir: target.repoCommonDir,
    worktreeReal: target.worktreeReal,
    rawRepo: target.rawRepo,
    rawWorktree: target.rawWorktree,
    worktreeRemoved: target.worktreeRemoved,
    branch: target.branch,
    base: target.base,
    head: target.head,
    target: target.target,
    targetHead: target.targetHead,
    targetCheckedOut: target.targetCheckedOut !== false,
    summary,
    files,
    filesById,
    workspaceTotals: { files: workspaceFilesCount, added: workspaceAdded, deleted: workspaceDeleted },
    sensitiveHiddenCount,
    committedSensitiveHiddenCount,
    createdAt: Date.now(),
  };
}

export function toPublicFileEntry(file: InternalDiffFile): IssueDiffFileEntry {
  return {
    id: file.id,
    path: file.path,
    oldPath: file.oldPath,
    status: file.status,
    stage: file.stage,
    added: file.added,
    deleted: file.deleted,
    binary: file.binary,
  };
}

export async function verifySnapshotFreshness(
  ctx: RouteContext,
  issueId: string,
  assigneeId: string | null,
  snapshot: StoredReviewSnapshot,
  controlledRoots: readonly string[],
  opts: { bypassCache?: boolean; allowTargetAdvance?: boolean } = {},
): Promise<{ ok: boolean; verified?: VerifiedWorktreeTarget }> {
  if (Date.now() - snapshot.createdAt > SNAPSHOT_TTL_MS) return { ok: false };
  const matchingActor = snapshot.actorId
    ? queryIssueWorktreeActors(ctx, issueId, assigneeId).find(a => a.id === snapshot.actorId)
    : undefined;
  if (snapshot.summary.state === 'merged') {
    const actorFingerprint = actorWorkspaceFingerprint(matchingActor);
    const fingerprint = `${mergedFreshnessFingerprint(snapshot)}|actor:${actorFingerprint}`;
    const cached = mergedFreshnessCache.get(snapshot.id);
    if (cached && cached.fingerprint === fingerprint) return { ok: cached.ok };
    const { merges } = await issueHistory(ctx, issueId, matchingActor ? [matchingActor] : [], controlledRoots, [snapshot.repoTopLevel]);
    const ok = merges.some(m => m.repoCommonDir === snapshot.repoCommonDir && m.head === snapshot.head && m.base === snapshot.base);
    mergedFreshnessCache.set(snapshot.id, { fingerprint, ok });
    return { ok };
  }
  if (!matchingActor) return { ok: false };
  const verified = await verifyActorWorktree(matchingActor, controlledRoots, ctx.env ?? process.env, opts);
  if (!verified) return { ok: false };
  const sourceUnchanged =
    verified.repoCommonDir === snapshot.repoCommonDir &&
    verified.worktreeReal === snapshot.worktreeReal &&
    verified.worktreeRemoved === snapshot.worktreeRemoved &&
    verified.branch === snapshot.branch &&
    verified.head === snapshot.head &&
    verified.base === snapshot.base &&
    verified.target === snapshot.target;
  if (!sourceUnchanged) return { ok: false };
  if (!opts.allowTargetAdvance && (
    verified.targetHead !== snapshot.targetHead ||
    (verified.targetCheckedOut !== false) !== snapshot.targetCheckedOut
  )) {
    return { ok: false };
  }
  return { ok: true, verified };
}
