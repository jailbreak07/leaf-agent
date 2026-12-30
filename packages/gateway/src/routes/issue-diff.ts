import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { readBoundedRegularFileNoFollow } from './upload-io.ts';
import os from 'node:os';
import path from 'node:path';
import {
  isPathWithinOrEqual,
  isWindowsPathLike,
  parseActorWorkspaceBindingJson,
  withGitWorktreeLockOnCommonDir,
  type ActorWorkspaceBinding,
  type RetainedBranchRecord,
} from '../../../platform/src/index.ts';
import {
  isClosedIssueStatus,
  normalizeSearchRoots,
  queryActiveRootWorkspaceJsons,
  queryActiveWorktreeLeases,
  queryDiscardWorktreeActorRows,
  queryIssueWorktreeCandidateRows,
  type DiscardWorktreeActorRow,
} from '../../../store/src/index.ts';
import { sendError, sendJson } from '../auth.ts';
import { isLoopbackAddress } from '../config.ts';
import { deleteLandedBranch, inspectRemoval, removeWorktreeWithLockRetry } from './issue-diff-cleanup.ts';
import { githubCompareUrl, prepareGithubPr } from './issue-diff-github.ts';
import {
  applyReviewLocally, checkMergeConflictWithFiles, issueHistory, MAX_COMMIT_MESSAGE_BYTES, mergeReview,
} from './issue-diff-merge.ts';
import { admitAuth, isAllowedLoopbackHostHeader, readJsonBody, type RouteContext, type RouteRequest } from './context.ts';
import {
  ISSUE_DIFF_GIT_TIMEOUT_MS,
  ISSUE_DIFF_MAX_FILES,
  ISSUE_DIFF_MAX_PATCH_BYTES,
  ISSUE_DIFF_MAX_PATCH_LINES,
  ISSUE_DIFF_RAW_HEADER_BYTES,
  REVIEW_STATUS_ARGS,
  collectAuthorizedEnclosingRepoRoots,
  decodeGitPathBytes,
  detachBufferSlice,
  enforcePatchLimits,
  gitDiffPathPairKey,
  isDiffPathBytesSensitive,
  isDiffPathSensitive,
  isolateTargetFilePatch,
  parseGitDiffNumstatZ,
  parseGitDiffRawZ,
  parseWorkspaceFilePatch,
  readObjectBackedFilePatch,
  redactDiffPatch,
  runSafeGit,
  splitBufferNull,
  verifyActorWorktree,
  type CandidateActorWorktreeRow,
  type IssueDiffFileStatus,
  type IssueDiffPatchReason,
  type ParsedNumstatEntry,
  type SquashLanding,
  type VerifiedWorktreeTarget,
} from './issue-diff-git.ts';
import {
  classifyShellTestCommand,
  resolveIssueDiffTestsAsync,
  type IssueDiffTestCheck,
  type IssueDiffTestsState,
} from './issue-diff-tests.ts';

export {
  ISSUE_DIFF_GIT_TIMEOUT_MS,
  ISSUE_DIFF_MAX_FILES,
  ISSUE_DIFF_MAX_PATCH_BYTES,
  ISSUE_DIFF_MAX_PATCH_LINES,
  gitDiffPathPairKey,
  isDiffPathBytesSensitive,
  isDiffPathSensitive,
  parseGitDiffNumstatZ,
  parseGitDiffRawZ,
  redactDiffPatch,
  type IssueDiffFileStatus,
  type IssueDiffPatchReason,
} from './issue-diff-git.ts';
export {
  classifyShellTestCommand,
  type IssueDiffTestCheck,
  type IssueDiffTestsState,
} from './issue-diff-tests.ts';

const MAX_ACTIVE_SNAPSHOTS = 512;
const MAX_MERGED_SNAPSHOTS = 512;
const MAX_ISSUED_SNAPSHOT_HISTORY = 2_048;
const SNAPSHOT_TTL_MS = 30 * 60 * 1_000;
const ISSUE_DIFF_CONCURRENCY = 4;

const OPAQUE_REVIEW_ID_RE = /^rev_[0-9a-f]{24}$/;
const OPAQUE_FILE_ID_RE = /^file_[0-9a-f]{24}$/;

const TERMINAL_ACTOR_STATUSES = new Set(['closed', 'killed', 'exited']);
const IDLE_OR_TERMINAL_ACTOR_STATUSES = new Set(['idle', 'closed', 'killed', 'exited']);

function canonicalizePathBestEffort(rawPath: string): string {
  const abs = path.resolve(rawPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

type DiscardActorRow = DiscardWorktreeActorRow;

interface DiscardActorUnbindPlan {
  actorId: string;
  patch: { workDir: string | null; workspace: ActorWorkspaceBinding | null };
  rollbackPatch?: { workDir: string | null; workspace: ActorWorkspaceBinding | null };
}

function actorRowTargetsWorktree(
  row: Pick<DiscardActorRow, 'work_dir' | 'workspace_json'>,
  targetWorktreeCanon: string,
): { targetsWorktree: boolean; wsBinding: ActorWorkspaceBinding | null } {
  const wsBinding = parseActorWorkspaceBindingJson(row.workspace_json);
  const candidates: string[] = [];
  if (typeof row.work_dir === 'string' && row.work_dir.trim()) {
    candidates.push(canonicalizePathBestEffort(row.work_dir.trim()));
  }
  if (wsBinding && (wsBinding.kind === 'worktree' || wsBinding.kind === 'dir')) {
    candidates.push(canonicalizePathBestEffort(wsBinding.root));
  }
  const targetsWorktree = candidates.some((c) => isPathWithinOrEqual(c, targetWorktreeCanon));
  return { targetsWorktree, wsBinding };
}

function inspectDiscardActorsAndLeases(
  ctx: RouteContext,
  snapshot: StoredReviewSnapshot & { worktreeReal: string },
):
  | { ok: false }
  | {
      ok: true;
      leasesToRelease: Array<{ leaseId: string; leaseEpoch: number }>;
      unbindPlans: DiscardActorUnbindPlan[];
    } {
  const db = ctx.store.db;
  const targetCanon = canonicalizePathBestEffort(snapshot.worktreeReal);
  const actorRows = queryDiscardWorktreeActorRows(db, snapshot.actorId);

  const primaryRow = actorRows.find((r) => r.id === snapshot.actorId);
  const primaryStatus = typeof primaryRow?.status === 'string' ? primaryRow.status.trim().toLowerCase() : '';
  if (!primaryRow || primaryRow.kind !== 'worker' || !IDLE_OR_TERMINAL_ACTOR_STATUSES.has(primaryStatus)) {
    return { ok: false };
  }

  const unbindPlans: DiscardActorUnbindPlan[] = [];
  for (const row of actorRows) {
    const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const isTerminal = TERMINAL_ACTOR_STATUSES.has(status);
    const { targetsWorktree, wsBinding } = actorRowTargetsWorktree(row, targetCanon);

    if (row.id === snapshot.actorId) {
      const existingBaseOid = wsBinding?.kind === 'worktree' ? wsBinding.baseOid : undefined;
      const retainedBranch: RetainedBranchRecord = {
        repo: snapshot.repoTopLevel,
        branch: snapshot.branch,
        ...(existingBaseOid ? { baseOid: existingBaseOid } : {}),
        discardedAt: Date.now(),
      };
      const patch = isTerminal
        ? { workDir: null, workspace: { kind: 'none', retainedBranch } as ActorWorkspaceBinding }
        : {
            workDir: snapshot.repoTopLevel,
            workspace: { kind: 'dir', root: snapshot.repoTopLevel, retainedBranch } as ActorWorkspaceBinding,
          };
      unbindPlans.push({
        actorId: row.id,
        patch,
        rollbackPatch: {
          workDir: row.work_dir ?? null,
          workspace: wsBinding,
        },
      });
      continue;
    }

    if (!targetsWorktree) continue;
    if (status === 'running') {
      return { ok: false };
    }
    unbindPlans.push({
      actorId: row.id,
      patch: isTerminal
        ? { workDir: null, workspace: null }
        : { workDir: snapshot.repoTopLevel, workspace: { kind: 'dir', root: snapshot.repoTopLevel } },
      rollbackPatch: {
        workDir: row.work_dir ?? null,
        workspace: wsBinding,
      },
    });
  }

  const leasesToRelease: Array<{ leaseId: string; leaseEpoch: number }> = [];
  const leaseRows = queryActiveWorktreeLeases(db, Date.now());
  for (const lease of leaseRows) {
    const leaseCanon = canonicalizePathBestEffort(lease.worktree_path);
    const matches =
      isPathWithinOrEqual(leaseCanon, targetCanon) ||
      isPathWithinOrEqual(targetCanon, leaseCanon) ||
      (lease.actor_id === snapshot.actorId && Boolean(lease.branch) && lease.branch === snapshot.branch);
    if (!matches) continue;
    const hasActiveTurn = typeof lease.turn_id === 'string' && lease.turn_id.trim().length > 0;
    if (lease.actor_id !== snapshot.actorId || hasActiveTurn) {
      return { ok: false };
    }
    leasesToRelease.push({ leaseId: lease.lease_id, leaseEpoch: Number(lease.lease_epoch) });
  }

  return { ok: true, leasesToRelease, unbindPlans };
}

async function cleanupLandedBranch(ctx: RouteContext, review: VerifiedWorktreeTarget, squash?: SquashLanding) {
  const { actorId, branch, repoTopLevel } = review;
  if (branch !== `leaf/${actorId}/head` || !ctx.bridge.patchActor) return;
  const rows = queryDiscardWorktreeActorRows(ctx.store.db, actorId);
  const owner = rows.find(row => row.id === actorId);
  const workspace = parseActorWorkspaceBindingJson(owner?.workspace_json);
  if (!owner || !workspace || workspace.kind === 'worktree' ||
      workspace.retainedBranch?.branch !== branch || workspace.retainedBranch.repo !== repoTopLevel) return;
  for (const row of rows) {
    const ws = parseActorWorkspaceBindingJson(row.workspace_json);
    const bindings = ws?.kind === 'worktree' ? [ws] : [row !== owner && ws?.retainedBranch, ws?.pendingCleanup];
    if (bindings.some(binding => binding && binding.branch === branch &&
        canonicalizePathBestEffort(binding.repo) === repoTopLevel)) return;
  }
  if (queryActiveWorktreeLeases(ctx.store.db, Date.now()).some(lease => lease.branch === branch)) return;
  if (!await deleteLandedBranch(review, squash)) return;
  // Do not overwrite a new binding acquired during the Git operation.
  const current = queryDiscardWorktreeActorRows(ctx.store.db, actorId).find(row => row.id === actorId);
  if (current?.workspace_json !== owner.workspace_json || current?.work_dir !== owner.work_dir) return;
  const { retainedBranch: _, ...remaining } = workspace;
  await ctx.bridge.patchActor(actorId, { workDir: owner.work_dir, workspace: remaining });
}

async function discardWorktree(
  ctx: RouteContext,
  activeSnapshot: StoredReviewSnapshot & { worktreeReal: string },
  squash?: SquashLanding,
): Promise<'busy' | 'removed' | 'failed'> {
  // Align dirty detection with GET /diff (do not treat .gitignore-ignored files such as
  // materialized .env* / node_modules as uncommitted source edits), while still blocking
  // staged, unstaged, untracked source files, and dirty submodules.
  const status = await runSafeGit(activeSnapshot.worktreeReal, REVIEW_STATUS_ARGS, {
    timeoutMs: 10_000,
    allowTrustedGitLfs: true,
    lfsEnv: ctx.env ?? process.env,
  });
  if (!status.ok || hasVisibleWorkspaceChanges(status.stdout) || status.truncatedBytes) {
    return 'busy';
  }
  const removal = await inspectRemoval(activeSnapshot.worktreeReal, activeSnapshot.repoCommonDir);
  if (!removal) return 'failed';
  const guard = inspectDiscardActorsAndLeases(ctx, activeSnapshot);
  if (!guard.ok) {
    return 'busy';
  }
  if (!ctx.bridge.patchActor) {
    return 'failed';
  }
  if (guard.leasesToRelease.length > 0 && !ctx.bridge.releaseWorktreeLease) {
    return 'failed';
  }
  // Release leases and unbind actor work_dir / workspace BEFORE deleting the directory
  // so SQLite never retains a dangling deleted worktree path.
  for (const lease of guard.leasesToRelease) {
    await ctx.bridge.releaseWorktreeLease!(lease);
  }
  const appliedPlans: DiscardActorUnbindPlan[] = [];
  try {
    for (const plan of guard.unbindPlans) {
      await ctx.bridge.patchActor(plan.actorId, plan.patch);
      appliedPlans.push(plan);
    }
  } catch {
    for (const plan of appliedPlans) {
      if (plan.rollbackPatch) {
        await ctx.bridge.patchActor(plan.actorId, plan.rollbackPatch).catch(() => {});
      }
    }
    return 'failed';
  }

  // From the first removal attempt onward, even a surviving directory may
  // have lost files. Never rebind actors to it, including on cleanup failure.
  const ok = await removeWorktreeWithLockRetry(
    activeSnapshot.repoTopLevel, activeSnapshot.worktreeReal, activeSnapshot.head, removal,
  );
  if (!ok) return 'failed';
  await cleanupLandedBranch(ctx, activeSnapshot, squash).catch(() => {});
  return 'removed';
}

function stripTrailingSlashBytes(buf: Buffer): Buffer {
  return buf.length > 1 && buf[buf.length - 1] === 0x2f ? buf.subarray(0, buf.length - 1) : buf;
}

function hasVisibleWorkspaceChanges(status: Buffer): boolean {
  const records = splitBufferNull(status, true);
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i]!;
    if (record.length < 4) continue;
    const xy = String.fromCharCode(record[0] ?? 0, record[1] ?? 0);
    const rawPathBytes = record.subarray(3);
    const pathBytes = xy === '??' ? stripTrailingSlashBytes(rawPathBytes) : rawPathBytes;
    if (!isDiffPathBytesSensitive(pathBytes)) return true;
    if (xy.includes('R') || xy.includes('C')) {
      const original = records[++i];
      if (original && !isDiffPathBytesSensitive(original)) return true;
    }
  }
  return false;
}

function localBrowser({ req, ctx }: RouteRequest): boolean {
  if (req.headers.origin !== undefined) {
    try {
      if (!isAllowedLoopbackHostHeader(new URL(req.headers.origin).host)) return false;
    } catch { return false; }
  }
  return ctx.config.trustProxy !== true && isLoopbackAddress(req.socket.remoteAddress) &&
    isAllowedLoopbackHostHeader(req.headers.host) &&
    !Object.keys(req.headers).some(h => h === 'forwarded' || h === 'x-real-ip' || h.startsWith('x-forwarded-'));
}

type EditorId = 'cursor' | 'zed' | 'windsurf' | 'vscode';

interface OpenEditorOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  searchPaths?: readonly string[];
  execFileFn?: typeof execFile;
}

const EDITOR_ALIASES: Record<string, EditorId> = {
  code: 'vscode',
  'code-insiders': 'vscode',
  vscode: 'vscode',
  'visual-studio-code': 'vscode',
  cursor: 'cursor',
  zed: 'zed',
  windsurf: 'windsurf',
};

function editorIdFromValue(raw: string | undefined): EditorId | undefined {
  if (!raw) return undefined;
  const first = raw.trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, '');
  if (!first) return undefined;
  return EDITOR_ALIASES[path.basename(first.replace(/\\/g, '/')).replace(/\.exe$/i, '').toLowerCase()];
}

function editorExecutableCandidates(id: EditorId, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, searchPaths: readonly string[]): string[] {
  const names: Record<EditorId, string[]> = {
    cursor: platform === 'win32' ? ['Cursor.exe', 'cursor.cmd'] : ['cursor'],
    zed: platform === 'win32' ? ['Zed.exe', 'zed.cmd'] : ['zed'],
    windsurf: platform === 'win32' ? ['Windsurf.exe', 'windsurf.cmd'] : ['windsurf'],
    vscode: platform === 'win32' ? ['Code.exe', 'code.cmd', 'code-insiders.exe', 'code-insiders.cmd'] : ['code', 'code-insiders'],
  };
  const joinEditorPath = (dir: string, ...parts: string[]) =>
    platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(dir))
      ? path.win32.join(dir, ...parts)
      : path.join(dir, ...parts);
  const candidates: string[] = [];
  for (const dir of searchPaths) for (const name of names[id]) candidates.push(joinEditorPath(dir, name));
  if (platform === 'darwin') {
    const appNames: Record<EditorId, string> = {
      cursor: 'Cursor', zed: 'Zed', windsurf: 'Windsurf', vscode: 'Visual Studio Code',
    };
    for (const root of ['/Applications', path.join(env.HOME ?? '', 'Applications')]) {
      candidates.push(path.join(root, `${appNames[id]}.app`, 'Contents', 'MacOS', appNames[id]));
    }
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA;
    const programs = env.ProgramFiles;
    for (const root of [local && joinEditorPath(local, 'Programs'), programs].filter(Boolean) as string[]) {
      const appNames: Record<EditorId, string> = {
        cursor: 'Cursor', zed: 'Zed', windsurf: 'Windsurf', vscode: 'Microsoft VS Code',
      };
      candidates.push(joinEditorPath(root, appNames[id], `${appNames[id] === 'Microsoft VS Code' ? 'Code' : appNames[id]}.exe`));
    }
  }
  return [...new Set(candidates)];
}

function isExecutableFile(file: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    return platform === 'win32' || (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export async function openEditor(worktree: string, requested?: string, options: OpenEditorOptions = {}): Promise<boolean> {
  // No shell, repository executables, arbitrary user commands or inherited Gateway credentials.
  // An unavailable CLI falls back to the path response.
  const platform = options.platform ?? process.platform;
  const processEnv = options.env ?? process.env;
  const readEnv = (key: string): string | undefined => {
    if (Object.hasOwn(processEnv, key) && typeof processEnv[key] === 'string') return processEnv[key];
    if (platform !== 'win32') return undefined;
    const lower = key.toLowerCase();
    for (const k of Object.keys(processEnv)) {
      if (k.toLowerCase() === lower && typeof processEnv[k] === 'string') return processEnv[k];
    }
    return undefined;
  };
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['HOME', 'USER', 'USERPROFILE', 'SYSTEMROOT', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'TEMP', 'TMP',
    'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'LANG']) {
    const val = readEnv(key);
    if (val) env[key] = val;
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const isAbsEntry = (entry: string) =>
    platform === 'win32'
      ? isWindowsPathLike(entry) || (process.platform !== 'win32' && entry.startsWith('/') && !entry.startsWith('//'))
      : path.posix.isAbsolute(entry);
  const configuredSearchPaths =
    options.searchPaths ?? (platform === 'win32' ? [] : ['/usr/local/bin', '/usr/bin', '/bin', '/snap/bin', '/opt/homebrew/bin']);
  // Keep the executable allowlist strict while honoring a developer's normal
  // PATH for package-manager installs under ~/.local/bin, nvm, Homebrew, etc.
  // Relative PATH entries are ignored so a repository cannot shadow an editor
  // binary through the Gateway's current working directory.
  const pathSearchPaths = (readEnv('PATH') ?? '')
    .split(delimiter)
    .map(entry => {
      const trimmed = entry.trim();
      return platform === 'win32' && trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
        ? trimmed.slice(1, -1).trim()
        : trimmed;
    })
    .filter(entry => entry && isAbsEntry(entry));
  const requestedToken = requested?.trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, '');
  const requestedDir = requestedToken && isAbsEntry(requestedToken)
    ? (platform === 'win32' && isWindowsPathLike(requestedToken) ? path.win32.dirname(requestedToken) : path.dirname(requestedToken))
    : undefined;
  const searchPaths = [...new Set([
    ...configuredSearchPaths,
    ...pathSearchPaths,
    ...(requestedDir ? [requestedDir] : []),
  ])];
  env.PATH = searchPaths.join(delimiter);
  const requestedId = editorIdFromValue(requested) ?? editorIdFromValue(processEnv.VISUAL) ?? editorIdFromValue(processEnv.EDITOR);
  const order: EditorId[] = requestedId ? [requestedId] : ['vscode', 'cursor', 'zed', 'windsurf'];
  const execFileFn = options.execFileFn ?? execFile;
  for (const id of order) {
    const file = editorExecutableCandidates(id, platform, env, searchPaths).find(candidate => isExecutableFile(candidate, platform));
    if (!file) continue;
    const opened = await new Promise<boolean>(resolve => {
      execFileFn(file, [worktree], { env, timeout: 5000, windowsHide: true }, err => resolve(!err));
    });
    if (opened) return true;
  }
  return false;
}

export interface IssueDiffTotals {
  files: number;
  added: number;
  deleted: number;
}

export interface IssueDiffConflictState {
  state: 'unknown' | 'clean' | 'conflicted' | 'blocked';
  reason?: 'target-branch';
  target: string;
  targetHead: string;
  head: string;
  conflictFiles?: string[];
}

export interface IssueDiffReviewSummary {
  state: 'active' | 'merged';
  id: string;
  actorId: string;
  branch: string;
  base: string;
  head: string;
  target: string;
  commits: number;
  dirty: boolean;
  worktreeRemoved?: boolean;
  conflict: IssueDiffConflictState;
  tests: IssueDiffTestsState;
  totals: IssueDiffTotals;
  partial: boolean;
  workspaceTotals?: IssueDiffTotals;
  sensitiveHiddenCount?: number;
  committedSensitiveHiddenCount?: number;
  githubCompareUrl?: string;
}

export interface IssueDiffFileEntry {
  id: string;
  path: string;
  oldPath: string | null;
  status: IssueDiffFileStatus;
  stage?: 'staged' | 'unstaged' | 'untracked';
  added: number;
  deleted: number;
  binary: boolean;
}

export interface IssueDiffPatchResult {
  head: string;
  patch: string;
  truncated: boolean;
  reason: IssueDiffPatchReason;
}

interface InternalDiffFile extends IssueDiffFileEntry {
  pathBytes: Buffer;
  oldPathBytes: Buffer | null;
  nonUtf8Path: boolean;
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  isSymlink: boolean;
  isSubmodule: boolean;
}

interface StoredReviewSnapshot {
  id: string;
  issueId: string;
  actorId: string;
  repoTopLevel: string;
  repoCommonDir: string;
  worktreeReal: string | null;
  rawRepo: string;
  rawWorktree: string | null;
  worktreeRemoved: boolean;
  branch: string;
  base: string;
  head: string;
  target: string;
  targetHead: string;
  targetCheckedOut: boolean;
  summary: IssueDiffReviewSummary;
  files: InternalDiffFile[];
  filesById: Map<string, InternalDiffFile>;
  workspaceTotals: IssueDiffTotals;
  sensitiveHiddenCount: number;
  committedSensitiveHiddenCount: number;
  createdAt: number;
}

interface IssuedSnapshotRecord {
  issueId: string;
  createdAt: number;
}

interface IssueDiffSnapshotRegistry {
  activeSnapshots: Map<string, StoredReviewSnapshot>;
  mergedSnapshots: Map<string, StoredReviewSnapshot>;
  issued: Map<string, IssuedSnapshotRecord>;
}

const snapshotRegistryByStore = new WeakMap<object, IssueDiffSnapshotRegistry>();
const mergedFreshnessCache = new Map<string, { fingerprint: string; ok: boolean }>();

function diffStatSignature(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return 'missing';
  }
}

function actorWorkspaceFingerprint(actor: CandidateActorWorktreeRow | undefined): string {
  return actor ? `${actor.id}:${actor.issue_id ?? ''}:${actor.workspace_json ?? ''}` : 'missing';
}

function mergedFreshnessFingerprint(snapshot: StoredReviewSnapshot): string {
  const git = snapshot.repoCommonDir;
  const headPath = path.join(git, 'HEAD');
  let targetRef = '';
  try {
    const raw = fs.readFileSync(headPath, 'utf8').trim();
    if (raw.startsWith('ref: refs/heads/')) targetRef = raw.slice('ref: '.length);
  } catch { /* missing HEAD is represented by the stat signature */ }
  return [
    diffStatSignature(headPath),
    targetRef ? diffStatSignature(path.join(git, targetRef)) : 'detached',
    diffStatSignature(path.join(git, 'packed-refs')),
    diffStatSignature(path.join(git, 'logs', 'HEAD')),
    diffStatSignature(path.join(git, 'refs', 'heads')),
    diffStatSignature(path.join(git, 'refs', 'leaf', 'archive')),
  ].join('|');
}

function getSnapshotRegistry(store: object): IssueDiffSnapshotRegistry {
  let reg = snapshotRegistryByStore.get(store);
  if (!reg) {
    reg = { activeSnapshots: new Map(), mergedSnapshots: new Map(), issued: new Map() };
    snapshotRegistryByStore.set(store, reg);
  }
  return reg;
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, val: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function getRegisteredSnapshot(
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

function storeRegisteredSnapshot(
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

function deleteRegisteredSnapshot(registry: IssueDiffSnapshotRegistry, reviewId: string): void {
  registry.activeSnapshots.delete(reviewId);
  registry.mergedSnapshots.delete(reviewId);
  mergedFreshnessCache.delete(reviewId);
}

async function mapWithConcurrency<T, R>(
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

function collectControlledRepoRoots(ctx: RouteContext) {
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

function queryIssueWorktreeActors(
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

async function buildReviewSnapshot(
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

function toPublicFileEntry(file: InternalDiffFile): IssueDiffFileEntry {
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

async function verifySnapshotFreshness(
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

export async function handleIssueDiff(r: RouteRequest, issueIdParam: string): Promise<boolean> {
  const { ctx, req, res, url } = r;
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const session = admitAuth(ctx, req, res, 'owner');
  if (!session) return true;

  // Reject any unexpected query parameter (paths, refs, commands, etc.) fail-closed.
  for (const key of url.searchParams.keys()) {
    if (key !== 'review' && key !== 'file') {
      sendError(res, 400, 'BAD_REQUEST', 'Unsupported query parameter');
      return true;
    }
  }
  const reviewParams = url.searchParams.getAll('review');
  const fileParams = url.searchParams.getAll('file');
  if (reviewParams.length > 1 || fileParams.length > 1) {
    sendError(res, 400, 'BAD_REQUEST', 'Duplicate query parameter');
    return true;
  }
  const reviewId = reviewParams[0] ?? null;
  const fileId = fileParams[0] ?? null;
  if (fileId !== null && reviewId === null) {
    sendError(res, 400, 'BAD_REQUEST', 'Query parameter "file" requires "review"');
    return true;
  }
  if (reviewId !== null && !OPAQUE_REVIEW_ID_RE.test(reviewId)) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid opaque review id');
    return true;
  }
  if (fileId !== null && !OPAQUE_FILE_ID_RE.test(fileId)) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid opaque file id');
    return true;
  }

  const action = req.method === 'POST' ? await readJsonBody(req, ctx.config.maxBodyBytes) : null;
  if (action && (!reviewId || fileId || typeof action.action !== 'string' || !['path', 'preflight', 'discard', 'merge', 'open-in-editor', 'apply_local', 'prepare_pr'].includes(action.action)
    || Object.keys(action).some(k => !['action', 'confirm', 'confirmSensitive', 'cleanup', 'editor', 'mode', 'message'].includes(k))
    || (action.editor !== undefined && (action.action !== 'open-in-editor' || typeof action.editor !== 'string' || action.editor.length > 80))
    || (action.cleanup !== undefined && (action.action !== 'merge' || typeof action.cleanup !== 'boolean'))
    || (action.confirmSensitive !== undefined && ((action.action !== 'merge' && action.action !== 'apply_local') || typeof action.confirmSensitive !== 'boolean'))
    || (action.mode !== undefined && (action.action !== 'merge' || (action.mode !== 'merge' && action.mode !== 'squash')))
    || (action.message !== undefined && (action.action !== 'merge' || typeof action.message !== 'string' || action.message.includes('\0') || Buffer.byteLength(action.message, 'utf8') > MAX_COMMIT_MESSAGE_BYTES)))) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid review action');
    return true;
  }

  if (action && !ctx.config.requireAuth && !localBrowser(r)) {
    sendError(res, 403, 'FORBIDDEN', 'Local owner required');
    return true;
  }

  const existing = ctx.store.getIssueById(issueIdParam);
  if (!existing) {
    sendError(res, 404, 'NOT_FOUND', `Issue not found: ${issueIdParam}`);
    return true;
  }

  const { controlledRoots, repoCandidates } = collectControlledRepoRoots(ctx);
  const registry = getSnapshotRegistry(ctx.store);

  // 1. Active reviews first, followed by the changes actually landed in each merge.
  if (reviewId === null) {
    const actors = queryIssueWorktreeActors(ctx, existing.id, existing.assignee_id);
    const [rawVerifiedTargets, { merges, partial: partialHistory }] = await Promise.all([
      mapWithConcurrency(actors, ISSUE_DIFF_CONCURRENCY, (actor) =>
        verifyActorWorktree(actor, controlledRoots, ctx.env ?? process.env),
      ),
      issueHistory(ctx, existing.id, actors, controlledRoots, repoCandidates),
    ]);
    const verifiedTargets = rawVerifiedTargets.filter((v): v is VerifiedWorktreeTarget => v !== null);
    // Prefer live worktrees over retained-branch fallbacks when deduplicating by (repoCommonDir, branch).
    verifiedTargets.sort((a, b) => Number(a.worktreeRemoved) - Number(b.worktreeRemoved));

    const dedupedTargets: VerifiedWorktreeTarget[] = [];
    const seenBranchKeys = new Set<string>();
    for (const verified of [...verifiedTargets, ...merges]) {
      const dedupeKey = `${verified.repoCommonDir}\0${verified.mergedSourceHead ? verified.head : verified.branch}`;
      if (seenBranchKeys.has(dedupeKey)) continue;
      seenBranchKeys.add(dedupeKey);
      dedupedTargets.push(verified);
    }

    const builtSnapshots = await mapWithConcurrency(
      dedupedTargets,
      ISSUE_DIFF_CONCURRENCY,
      (verified) => buildReviewSnapshot(ctx, existing.id, verified, controlledRoots),
    );

    const reviews: IssueDiffReviewSummary[] = [];
    for (let i = 0; i < dedupedTargets.length; i += 1) {
      const verified = dedupedTargets[i]!;
      const snapshot = builtSnapshots[i];
      if (!snapshot) continue;
      if (verified.mergedSourceHead && partialHistory) snapshot.summary.partial = true;
      // Squashing preserves no source ancestry. Hide only the exact source
      // tip of a verified landing, keeping new edits and newer commits visible.
      if (!verified.mergedSourceHead && !snapshot.summary.dirty) {
        const inTarget = verified.base === verified.head;
        if ((inTarget && isClosedIssueStatus(existing.status)) || merges.some(m =>
          (inTarget || m.mode === 'squash') && m.repoCommonDir === verified.repoCommonDir &&
          m.mergedSourceHead === verified.head && (!m.branch || m.branch === verified.branch)
        )) continue;
      }

      storeRegisteredSnapshot(registry, snapshot);
      if (snapshot.summary.state === 'merged') {
        mergedFreshnessCache.set(snapshot.id, {
          fingerprint: `${mergedFreshnessFingerprint(snapshot)}|actor:${actorWorkspaceFingerprint(actors.find(actor => actor.id === snapshot.actorId))}`,
          ok: merges.some(m => m.repoCommonDir === snapshot.repoCommonDir && m.head === snapshot.head && m.base === snapshot.base),
        });
      }
      setBoundedMap(
        registry.issued,
        snapshot.id,
        { issueId: existing.id, createdAt: snapshot.createdAt },
        MAX_ISSUED_SNAPSHOT_HISTORY,
      );
      reviews.push(snapshot.summary);
    }

    sendJson(res, 200, { reviews });
    return true;
  }

  // 2. Snapshot lookup scoped strictly to existing.id.
  const snapshot = getRegisteredSnapshot(registry, reviewId);
  if (!snapshot) {
    const historical = registry.issued.get(reviewId);
    if (historical && historical.issueId === existing.id) {
      sendError(res, 409, 'STALE_SNAPSHOT', 'Diff snapshot is stale; please refresh');
      return true;
    }
    sendError(res, 404, 'NOT_FOUND', 'Diff review not found');
    return true;
  }

  if (snapshot.issueId !== existing.id) {
    sendError(res, 404, 'NOT_FOUND', 'Diff review not found');
    return true;
  }

  if (action && snapshot.summary.state === 'merged') {
    sendError(res, 409, 'REVIEW_MERGED', '已合入的变更仅供查看。');
    return true;
  }

  const allowTargetAdvance = action?.action === 'merge' || action?.action === 'preflight' ||
    action?.action === 'apply_local' || action?.action === 'prepare_pr';
  const freshness = await verifySnapshotFreshness(
    ctx,
    existing.id,
    existing.assignee_id,
    snapshot,
    controlledRoots,
    { allowTargetAdvance },
  );
  if (!freshness.ok) {
    deleteRegisteredSnapshot(registry, reviewId);
    sendError(res, 409, 'STALE_SNAPSHOT', 'Diff snapshot is stale; please refresh');
    return true;
  }

  if (action) {
    if (action.action === 'merge' || action.action === 'open-in-editor' || action.action === 'apply_local' || action.action === 'prepare_pr') {
      if (snapshot.repoCommonDir !== path.join(snapshot.repoTopLevel, '.git') ||
          snapshot.repoTopLevel !== fs.realpathSync(snapshot.rawRepo) ||
          !fs.lstatSync(snapshot.repoCommonDir).isDirectory()) {
        sendError(res, 409, 'STALE_SNAPSHOT', 'Diff snapshot is stale; please refresh');
        return true;
      }
    }
    if (action.action === 'path' || action.action === 'open-in-editor') {
      if (action.action === 'open-in-editor' && !localBrowser(r)) {
        sendError(res, 403, 'REMOTE_CLIENT', '当前通过远端浏览器访问，无法直接唤起服务端本机编辑器', { reason: 'remote-client' });
        return true;
      }
      if (!snapshot.worktreeReal) {
        sendError(res, 409, 'WORKTREE_REMOVED', '工作区目录已移除，仅保留分支和提交。');
        return true;
      }
      res.setHeader('Cache-Control', 'no-store');
      const opened = action.action === 'open-in-editor' && localBrowser(r) &&
        await openEditor(snapshot.worktreeReal, typeof action.editor === 'string' ? action.editor : undefined);
      sendJson(res, 200, opened ? { opened } : { path: snapshot.worktreeReal });
    } else if (action.action === 'merge') {
      if (action.cleanup && (!snapshot.worktreeReal || action.confirm !== snapshot.branch)) {
        sendError(res, 400, 'BAD_REQUEST', '请确认待清理的分支。');
        return true;
      }
      const confirmSensitive = action.confirmSensitive === true;
      let mergeConflictFiles: string[] | undefined;
      let mergeFailureDetail: string | undefined;
      let sensitiveCount = snapshot.committedSensitiveHiddenCount;
      const outcome = await withGitWorktreeLockOnCommonDir(snapshot.repoCommonDir, 'gateway.issue-diff.merge', async () => {
        const roots = collectControlledRepoRoots(ctx).controlledRoots;
        const lockedFresh = await verifySnapshotFreshness(ctx, existing.id, existing.assignee_id, snapshot, roots, {
          bypassCache: true,
          allowTargetAdvance: true,
        });
        if (!lockedFresh.ok || !lockedFresh.verified) return 'stale';
        if (snapshot.committedSensitiveHiddenCount > 0 && !confirmSensitive) {
          sensitiveCount = snapshot.committedSensitiveHiddenCount;
          return 'sensitive';
        }
        // Use the live targetHead so sequential merges of non-overlapping sibling
        // branches flow through 3-way `git merge-tree` without fake STALE_SNAPSHOT.
        const mergeTarget: VerifiedWorktreeTarget = {
          ...snapshot,
          targetHead: lockedFresh.verified.targetHead,
          targetCheckedOut: lockedFresh.verified.targetCheckedOut,
        };
        const mergeResult = snapshot.summary.dirty
          ? { ok: false as const, reason: 'constraint' as const }
          : await mergeReview(ctx, existing.id, mergeTarget, {
              mode: action.mode === 'squash' ? 'squash' : 'merge',
              message: typeof action.message === 'string' ? action.message : undefined,
              allowSensitive: confirmSensitive,
            });
        if (!mergeResult.ok) {
          if (mergeResult.reason === 'conflict' && mergeResult.conflictFiles?.length) mergeConflictFiles = mergeResult.conflictFiles;
          if (mergeResult.reason === 'signing' && 'detail' in mergeResult && mergeResult.detail) {
            mergeFailureDetail = mergeResult.detail;
          }
          if (mergeResult.reason === 'sensitive' && mergeResult.sensitiveHiddenCount) {
            sensitiveCount = Math.max(sensitiveCount, mergeResult.sensitiveHiddenCount);
          }
          return mergeResult.reason;
        }
        if (snapshot.worktreeRemoved) await cleanupLandedBranch(ctx, mergeTarget, mergeResult.squash).catch(() => {});
        if (!action.cleanup || !snapshot.worktreeReal) return 'merged';
        try {
          const actor = queryIssueWorktreeActors(ctx, existing.id, existing.assignee_id).find(a => a.id === snapshot.actorId);
          const current = actor && await verifyActorWorktree(actor, roots, ctx.env ?? process.env, { bypassCache: true });
          if (!current || current.head !== snapshot.head || current.target !== snapshot.target ||
              (mergeResult.squash ? current.targetHead !== mergeResult.squash.head : current.base !== current.head) ||
              current.branch !== snapshot.branch || current.repoCommonDir !== snapshot.repoCommonDir ||
              current.worktreeReal !== snapshot.worktreeReal) return 'busy';
          return await discardWorktree(ctx, { ...snapshot, worktreeReal: snapshot.worktreeReal }, mergeResult.squash);
        } catch {
          return 'failed';
        }
      }).catch(() => 'constraint' as const);
      const mergeFailureMessages: Record<string, string> = {
        signing: '合并失败：当前仓库开启了 Git 提交签名，但后台无法完成免交互签名。请先在终端解锁签名密钥，或在终端手动合并。',
        identity: '合并失败：检测到不完整的 Git 身份配置（需同时配置 user.name 与 user.email）。请在终端补齐后再试。',
        'target-branch': '合入未执行：主代码目录当前不在目标主分支，为保护你正在处理的分支未改动本地代码。',
        dirty: '合入未执行：主代码目录有未保存或未提交的本地修改，为保护你的改动未执行合入。',
        conflict: '合入失败：与主分支最新改动存在同位置代码冲突，请让助手先同步主分支并解冲突后再试。',
        constraint: '合入未完成：主分支状态发生变化或本地合并约束拦截，请刷新变更状态后再试。',
        invalid: '合入未完成：主分支状态发生变化或本地合并约束拦截，请刷新变更状态后再试。',
      };
      if (outcome === 'sensitive') {
        const committedCount = Math.max(snapshot.committedSensitiveHiddenCount, sensitiveCount);
        sendError(
          res,
          409,
          'SENSITIVE_FILES_PRESENT',
          `含 ${committedCount} 个已隐藏的本地敏感文件，已阻止合入。请先从提交中移除敏感文件，或确认后再继续。`,
          {
            reason: 'sensitive',
            sensitiveHiddenCount: Math.max(snapshot.sensitiveHiddenCount, committedCount),
            committedSensitiveHiddenCount: committedCount,
          },
        );
      } else if (outcome !== 'stale' && outcome !== 'merged' && outcome !== 'removed' && outcome !== 'busy' && outcome !== 'failed') {
        const baseMessage = mergeFailureMessages[outcome] ?? mergeFailureMessages.constraint;
        const message = outcome === 'signing' && mergeFailureDetail
          ? `${baseMessage}（${mergeFailureDetail}）`
          : baseMessage;
        sendError(res, 409, 'MERGE_FAILED', message, {
          reason: outcome,
          ...(mergeConflictFiles?.length ? { conflictFiles: mergeConflictFiles } : {}),
          ...(outcome === 'signing' && mergeFailureDetail ? { detail: mergeFailureDetail } : {}),
        });
      } else if (outcome === 'stale') {
        sendError(res, 409, 'STALE_SNAPSHOT', 'Diff snapshot is stale; please refresh');
      } else {
        deleteRegisteredSnapshot(registry, reviewId);
        sendJson(res, 200, { ok: true, ...(action.cleanup ? { removed: outcome === 'removed' } : {}) });
      }
    } else if (action.action === 'apply_local' || action.action === 'prepare_pr') {
      const push = action.action === 'prepare_pr';
      const confirmSensitive = !push && action.confirmSensitive === true;
      const outcome = await withGitWorktreeLockOnCommonDir(snapshot.repoCommonDir, `gateway.issue-diff.${action.action}`, async () => {
        const roots = collectControlledRepoRoots(ctx).controlledRoots;
        const locked = await verifySnapshotFreshness(ctx, existing.id, existing.assignee_id, snapshot, roots, {
          bypassCache: true, allowTargetAdvance: true,
        });
        if (!locked.ok || !locked.verified) return { ok: false as const, reason: 'stale' as const };
        if (push) return prepareGithubPr(locked.verified, snapshot.summary.githubCompareUrl, ctx.env ?? process.env);
        if (snapshot.committedSensitiveHiddenCount > 0 && !confirmSensitive) {
          return {
            ok: false as const,
            reason: 'sensitive' as const,
            sensitiveHiddenCount: snapshot.committedSensitiveHiddenCount,
          };
        }
        return applyReviewLocally(locked.verified, { allowSensitive: confirmSensitive });
      }).catch(() => ({ ok: false as const, reason: push ? 'push' as const : 'constraint' as const }));
      if (outcome.ok) {
        sendJson(res, 200, outcome);
      } else if (outcome.reason === 'stale') {
        deleteRegisteredSnapshot(registry, reviewId);
        sendError(res, 409, 'STALE_SNAPSHOT', 'Diff snapshot is stale; please refresh');
      } else if (outcome.reason === 'sensitive') {
        const committedCount = Math.max(
          snapshot.committedSensitiveHiddenCount,
          'sensitiveHiddenCount' in outcome ? (outcome.sensitiveHiddenCount ?? 0) : 0,
        );
        sendError(
          res,
          409,
          'SENSITIVE_FILES_PRESENT',
          `含 ${committedCount} 个已隐藏的本地敏感文件，已阻止应用到本地工作区。请先从提交中移除敏感文件，或确认后再继续。`,
          {
            reason: 'sensitive',
            sensitiveHiddenCount: Math.max(snapshot.sensitiveHiddenCount, committedCount),
            committedSensitiveHiddenCount: committedCount,
          },
        );
      } else if (outcome.reason === 'push') {
        sendError(res, 502, 'GITHUB_PUSH_FAILED', '推送远端分支失败，请检查本机 Git 远端权限');
      } else if (outcome.reason === 'conflict') {
        sendError(res, 409, 'APPLY_LOCAL_CONFLICT', '本地工作区存在冲突改动，未能自动应用，请先处理冲突文件');
      } else if (outcome.reason === 'target-branch') {
        sendError(
          res,
          409,
          'APPLY_LOCAL_FAILED',
          '本地代码目录当前未检出目标分支或基线提交，为保护你正在处理的改动未执行应用。',
          { reason: outcome.reason },
        );
      } else {
        sendError(res, 409, 'APPLY_LOCAL_FAILED', '操作失败，请刷新重试', { reason: outcome.reason });
      }
    } else if (action.action === 'preflight') {
      const target = freshness.verified
        ? {
            ...snapshot,
            targetHead: freshness.verified.targetHead,
            targetCheckedOut: freshness.verified.targetCheckedOut,
          }
        : snapshot;
      const result = await checkMergeConflictWithFiles(target);
      let committedSensitiveCount = snapshot.committedSensitiveHiddenCount;
      if (snapshot.summary.partial && committedSensitiveCount === 0) {
        const branchChanges = await runSafeGit(target.repoTopLevel, [
          'diff', '--no-renames', '--name-only', '-z', '--no-ext-diff', '--no-textconv', target.base, target.head, '--',
        ]);
        if (branchChanges.ok && !branchChanges.truncatedBytes) {
          for (const pathBuf of splitBufferNull(branchChanges.stdout, false)) {
            if (pathBuf.length > 0 && isDiffPathBytesSensitive(pathBuf)) committedSensitiveCount += 1;
          }
        }
      }
      const sensitiveMeta = committedSensitiveCount > 0
        ? {
            sensitiveHiddenCount: Math.max(snapshot.sensitiveHiddenCount, committedSensitiveCount),
            committedSensitiveHiddenCount: committedSensitiveCount,
          }
        : {};
      if (result.state === 'clean') {
        sendJson(res, 200, { state: result.state, ...sensitiveMeta });
      } else if (result.state === 'blocked') {
        sendError(
          res,
          409,
          'MERGE_CHECK_FAILED',
          '主代码目录当前不在目标主分支（处于分离 HEAD 状态），请先切回目标分支后再合并。',
          { reason: result.reason, ...sensitiveMeta },
        );
      } else {
        sendError(
          res,
          409,
          'MERGE_CHECK_FAILED',
          result.state === 'conflicted' ? '合并存在冲突，请先解决冲突再重试。' : '无法完成合并预检，请刷新重试。',
          {
            reason: result.state,
            ...sensitiveMeta,
            ...(result.state === 'conflicted' && result.conflictFiles?.length ? { conflictFiles: result.conflictFiles } : {}),
            ...sensitiveMeta,
          },
        );
      }
    } else if (action.action !== 'discard' || action.confirm !== snapshot.branch) {
      sendError(res, 400, 'BAD_REQUEST', '请确认待清理的分支。');
    } else if (!snapshot.worktreeReal) {
      sendError(res, 409, 'WORKTREE_REMOVED', '工作区目录已移除。');
    } else {
      const activeSnapshot = snapshot as StoredReviewSnapshot & { worktreeReal: string };
      let outcome: 'busy' | 'removed' | 'failed';
      try {
        outcome = await withGitWorktreeLockOnCommonDir(activeSnapshot.repoCommonDir, 'gateway.issue-diff.discard', async () => {
          const lockedFresh = await verifySnapshotFreshness(ctx, existing.id, existing.assignee_id, activeSnapshot, controlledRoots, { bypassCache: true });
          if (!lockedFresh.ok) return 'busy';
          return discardWorktree(ctx, activeSnapshot);
        });
      } catch {
        outcome = 'failed';
      }
      if (outcome === 'busy') {
        sendError(res, 409, 'WORKTREE_BUSY', '协作者仍在运行或工作区仍有未提交改动，无法清理。');
      } else if (outcome === 'failed') {
        sendError(res, 409, 'REMOVE_FAILED', '工作区清理失败，请刷新并检查锁定状态。');
      } else {
        deleteRegisteredSnapshot(registry, reviewId);
        sendJson(res, 200, { ok: true });
      }
    }
    return true;
  }

  // 2a. Review file list (`?review=<id>`)
  if (fileId === null) {
    sendJson(res, 200, {
      ...snapshot.summary,
      workspaceFiles: [...snapshot.filesById.values()].filter(f => f.stage).map(toPublicFileEntry),
      files: snapshot.files.map(toPublicFileEntry),
    });
    return true;
  }

  // 2b. Single-file patch (`?review=<id>&file=<id>`)
  const targetFile = snapshot.filesById.get(fileId);
  if (!targetFile) {
    sendError(res, 404, 'NOT_FOUND', 'Diff file not found');
    return true;
  }
  if (
    isDiffPathBytesSensitive(targetFile.pathBytes) ||
    (targetFile.oldPathBytes && isDiffPathBytesSensitive(targetFile.oldPathBytes))
  ) {
    sendError(res, 404, 'NOT_FOUND', 'Diff file not found');
    return true;
  }
  if (targetFile.binary) {
    const out: IssueDiffPatchResult = { head: snapshot.head, patch: '', truncated: false, reason: 'binary' };
    sendJson(res, 200, out);
    return true;
  }
  if (targetFile.isSymlink) {
    const out: IssueDiffPatchResult = { head: snapshot.head, patch: '', truncated: false, reason: 'symlink' };
    sendJson(res, 200, out);
    return true;
  }

  const env = ctx.env ?? process.env;
  const knownRoots = [
    snapshot.repoTopLevel,
    snapshot.repoCommonDir,
    ...(snapshot.worktreeReal ? [snapshot.worktreeReal] : []),
    snapshot.rawRepo,
    ...(snapshot.rawWorktree ? [snapshot.rawWorktree] : []),
    os.homedir(),
    env.HOME ?? '',
    env.USERPROFILE ?? '',
    ...controlledRoots,
  ];
  const stage = targetFile.stage;
  if (stage && !snapshot.worktreeReal) {
    sendError(res, 409, 'STALE_SNAPSHOT', 'Diff snapshot is stale; please refresh');
    return true;
  }
  const cwd = snapshot.worktreeReal ?? snapshot.repoTopLevel;

  if (targetFile.nonUtf8Path) {
    let objectTarget: Parameters<typeof readObjectBackedFilePatch>[1] | null = null;
    let objectRepoDir = snapshot.repoTopLevel;
    if (!stage) {
      objectTarget = targetFile;
    } else if (stage === 'staged') {
      objectRepoDir = cwd;
      const stagedRawRes = await runSafeGit(
        cwd,
        [
          'diff', '--raw', '-z', '--no-abbrev', '--no-renames',
          '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short',
          '--cached', snapshot.head,
        ],
        { timeoutMs: ISSUE_DIFF_GIT_TIMEOUT_MS, neutralizeDrivers: true },
      );
      if (stagedRawRes.timedOut) {
        sendJson(res, 200, { head: snapshot.head, patch: '', truncated: true, reason: 'timeout' } satisfies IssueDiffPatchResult);
        return true;
      }
      if (stagedRawRes.ok || stagedRawRes.truncatedBytes) {
        const stagedEntries = parseGitDiffRawZ(stagedRawRes.stdout, {
          dropTrailingIncomplete: stagedRawRes.truncatedBytes,
        });
        objectTarget = stagedEntries.find((e) => e.pathBytes.equals(targetFile.pathBytes)) ?? null;
      }
    }

    if (!objectTarget) {
      sendJson(res, 200, { head: snapshot.head, patch: '', truncated: false, reason: 'unsafe' } satisfies IssueDiffPatchResult);
      return true;
    }

    const objPatch = await readObjectBackedFilePatch(objectRepoDir, objectTarget);
    if (objPatch.timedOut) {
      sendJson(res, 200, { head: snapshot.head, patch: '', truncated: true, reason: 'timeout' } satisfies IssueDiffPatchResult);
      return true;
    }
    if (objPatch.reasonOverride && objPatch.reasonOverride !== 'submodule') {
      sendJson(res, 200, { head: snapshot.head, patch: '', truncated: false, reason: objPatch.reasonOverride } satisfies IssueDiffPatchResult);
      return true;
    }
    // readObjectBackedFilePatch may be fed a byte-capped Git response. Drop the
    // final partial line before redaction so a shortened secret URL cannot survive
    // when path redaction later brings the result back under the byte limit.
    const completeLines = objPatch.truncatedBytes
      ? objPatch.rawText.slice(0, objPatch.rawText.lastIndexOf('\n') + 1)
      : objPatch.rawText;
    const redacted = redactDiffPatch(completeLines, knownRoots);
    const isSub = objPatch.reasonOverride === 'submodule' || targetFile.isSubmodule;
    const initialReason: IssueDiffPatchReason = objPatch.truncatedLines
      ? 'line_limit'
      : objPatch.truncatedBytes
        ? 'size_limit'
        : isSub
          ? 'submodule'
          : null;
    const bounded = enforcePatchLimits(
      redacted,
      objPatch.truncatedBytes || objPatch.truncatedLines,
      initialReason,
    );
    sendJson(res, 200, {
      head: snapshot.head,
      patch: bounded.patch,
      truncated: bounded.truncated,
      reason: bounded.reason,
    } satisfies IssueDiffPatchResult);
    return true;
  }

  const pathspecs = targetFile.oldPath
    ? [`:(literal)${targetFile.oldPath}`, `:(literal)${targetFile.path}`]
    : [`:(literal)${targetFile.path}`];

  if (stage === 'untracked') {
    const name = targetFile.path;
    const dir = path.dirname(path.join(cwd, name));
    const listed = await runSafeGit(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...pathspecs]);
    let reason: IssueDiffPatchReason = 'unsafe';
    let patch = '';
    let sourceTruncated = false;
    try {
      if (listed.ok && listed.stdout.toString() === name + '\0') {
        const file = await readBoundedRegularFileNoFollow(dir, path.basename(name), ISSUE_DIFF_MAX_PATCH_BYTES, { requireRealDir: true });
        if (file.ok && file.data.includes(0)) reason = 'binary';
        else if (file.ok) {
          const source = file.data.toString();
          // Keep a standard hunk header so consumers can render line numbers.
          // Prefix only the bounded head and let the shared limit helper report
          // truncation when the source exceeds the display cap.
          const logical = source.replace(/\r?\n$/, '').split('\n');
          sourceTruncated = logical.length > ISSUE_DIFF_MAX_PATCH_LINES;
          const shown = logical.slice(0, ISSUE_DIFF_MAX_PATCH_LINES);
          const body = shown.map((line) => `+${line}`).join('\n');
          const prefixed = source.length > 0
            ? `@@ -0,0 +1,${shown.length} @@\n${body}`
            : '';
          patch = prefixed ? redactDiffPatch(prefixed, knownRoots) : '';
          reason = null;
        } else if (file.status === 413) reason = 'size_limit';
      }
    } catch { /* path disappeared */ }
    const bounded = enforcePatchLimits(
      patch,
      reason === 'size_limit' || sourceTruncated,
      sourceTruncated ? 'line_limit' : reason,
    );
    sendJson(res, 200, { head: snapshot.head, ...bounded });
    return true;
  }

  const diffRes = await runSafeGit(
    stage ? cwd : snapshot.repoTopLevel,
    [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--unified=3',
      '--submodule=short',
      ...(stage ? ['--patch-with-raw', '-z'] : []),
      ...(stage === 'staged' ? ['--no-renames', '--cached', snapshot.head]
        : stage ? ['--no-renames'] : ['-M', snapshot.base, snapshot.head]),
      '--',
      ...pathspecs,
    ],
    {
      timeoutMs: ISSUE_DIFF_GIT_TIMEOUT_MS,
      maxBytes: ISSUE_DIFF_MAX_PATCH_BYTES + 1 + (stage ? ISSUE_DIFF_RAW_HEADER_BYTES + targetFile.pathBytes.length : 0),
      maxLines: ISSUE_DIFF_MAX_PATCH_LINES + 1 + (stage ? targetFile.path.split('\n').length - 1 : 0),
      neutralizeDrivers: true,
    },
  );

  if (diffRes.timedOut) {
    const out: IssueDiffPatchResult = { head: snapshot.head, patch: '', truncated: true, reason: 'timeout' };
    sendJson(res, 200, out);
    return true;
  }

  if (!diffRes.ok && !diffRes.truncatedBytes && !diffRes.truncatedLines) {
    const out: IssueDiffPatchResult = { head: snapshot.head, patch: '', truncated: false, reason: 'unsafe' };
    sendJson(res, 200, out);
    return true;
  }

  const { rawText, reason } = stage
    ? parseWorkspaceFilePatch(diffRes.stdout, targetFile)
    : { rawText: isolateTargetFilePatch(diffRes.stdout.toString('utf8'), targetFile), reason: null };
  if (reason && reason !== 'submodule') {
    sendJson(res, 200, { head: snapshot.head, patch: '', truncated: false, reason });
    return true;
  }
  // A byte limit can split URL credentials before the terminating '@'.
  const completeLines = diffRes.truncatedBytes ? rawText.slice(0, rawText.lastIndexOf('\n') + 1) : rawText;
  const redacted = redactDiffPatch(completeLines, knownRoots);
  const initialReason: IssueDiffPatchReason = diffRes.truncatedLines
    ? 'line_limit'
    : diffRes.truncatedBytes
      ? 'size_limit'
      : targetFile.isSubmodule || reason === 'submodule'
        ? 'submodule'
        : null;
  const bounded = enforcePatchLimits(
    redacted,
    diffRes.truncatedBytes || diffRes.truncatedLines,
    initialReason,
  );

  const out: IssueDiffPatchResult = {
    head: snapshot.head,
    patch: bounded.patch,
    truncated: bounded.truncated,
    reason: bounded.reason,
  };
  sendJson(res, 200, out);
  return true;
}
