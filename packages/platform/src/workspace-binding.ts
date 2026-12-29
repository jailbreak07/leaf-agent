// Canonical authoritative workspace binding contract persisted on `actors.workspace_json`.
// Eliminates fragile inbox-history scraping and filesystem/branch-name ownership guessing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PendingWorktreeCleanup {
  readonly id: string;
  readonly root: string;
  readonly repo: string;
  readonly branch: string;
  readonly writeScope: readonly string[];
  readonly origin: 'merge' | 'kill';
  readonly deleteBranch?: boolean;
  readonly createdAt?: number;
}

export interface RetainedBranchRecord {
  readonly repo: string;
  readonly branch: string;
  readonly baseOid?: string;
  readonly discardedAt?: number;
}

export interface DirectoryWorkspaceBinding {
  readonly kind: 'dir';
  readonly root: string;
  readonly writeScope?: readonly string[];
  readonly pendingCleanup?: PendingWorktreeCleanup;
  readonly retainedBranch?: RetainedBranchRecord;
}

export interface WorktreeWorkspaceBinding {
  readonly kind: 'worktree';
  readonly id: string;
  readonly root: string;
  readonly repo: string;
  readonly branch: string;
  readonly writeScope: readonly string[];
  readonly baseOid?: string;
  readonly createdAt?: number;
}

export interface NoneWorkspaceBinding {
  readonly kind: 'none';
  readonly pendingCleanup?: PendingWorktreeCleanup;
  readonly retainedBranch?: RetainedBranchRecord;
}

export type ActorWorkspaceBinding =
  | DirectoryWorkspaceBinding
  | WorktreeWorkspaceBinding
  | NoneWorkspaceBinding;

const FULL_COMMIT_OID_RE = /^[0-9a-f]{40}$/i;

function invalidArg(message: string): never {
  const err = new Error(message) as Error & { code?: string };
  err.code = 'INVALID_ARGUMENT';
  throw err;
}

function parseOptionalCreatedAt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    invalidArg(`Invalid workspace.${field}: expected non-negative finite number`);
  }
  return Math.trunc(value);
}

function normalizeOptionalBaseOid(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    invalidArg(`Invalid workspace.${field}: expected 40-character hexadecimal commit OID`);
  }
  const trimmed = value.trim();
  if (!FULL_COMMIT_OID_RE.test(trimmed)) {
    invalidArg(`Invalid workspace.${field} ${JSON.stringify(value)}: expected 40-character hexadecimal commit OID`);
  }
  return trimmed.toLowerCase();
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalidArg(`Invalid workspace.${field}: expected non-empty string`);
  }
  if (value.includes('\0')) {
    invalidArg(`Invalid workspace.${field}: NUL byte is forbidden`);
  }
  return value.trim();
}

function normalizeScopeList(value: unknown, field: string, required: boolean): string[] | undefined {
  if (value === undefined) {
    if (required) invalidArg(`Invalid workspace.${field}: expected non-empty string[]`);
    return undefined;
  }
  if (!Array.isArray(value)) {
    invalidArg(`Invalid workspace.${field}: expected string[]`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.includes('\0')) {
      invalidArg(`Invalid workspace.${field}: every entry must be a non-empty string without NUL bytes`);
    }
    out.push(item.trim());
  }
  if (required && out.length === 0) {
    invalidArg(`Invalid workspace.${field}: must contain at least one scope entry`);
  }
  return out;
}

function validatePendingWorktreeCleanup(raw: unknown): PendingWorktreeCleanup | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalidArg('Invalid workspace.pendingCleanup: expected object');
  }
  const obj = raw as Record<string, unknown>;
  const id = requireNonEmptyString(obj.id, 'pendingCleanup.id');
  const root = requireNonEmptyString(obj.root, 'pendingCleanup.root');
  const repo = requireNonEmptyString(obj.repo, 'pendingCleanup.repo');
  const branch = requireNonEmptyString(obj.branch, 'pendingCleanup.branch');
  const writeScope = normalizeScopeList(obj.writeScope, 'pendingCleanup.writeScope', true)!;
  const rawOrigin = typeof obj.origin === 'string' ? obj.origin.trim().toLowerCase() : '';
  if (rawOrigin !== 'merge' && rawOrigin !== 'kill') {
    invalidArg(`Invalid workspace.pendingCleanup.origin ${JSON.stringify(obj.origin)}: expected "merge" or "kill"`);
  }
  const origin: 'merge' | 'kill' = rawOrigin;
  let deleteBranch: boolean | undefined;
  if (obj.deleteBranch !== undefined) {
    if (typeof obj.deleteBranch !== 'boolean') {
      invalidArg('Invalid workspace.pendingCleanup.deleteBranch: expected boolean');
    }
    deleteBranch = obj.deleteBranch;
  }
  const createdAt = parseOptionalCreatedAt(obj.createdAt, 'pendingCleanup.createdAt');
  return {
    id,
    root,
    repo,
    branch,
    writeScope,
    origin,
    ...(deleteBranch !== undefined ? { deleteBranch } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

function validateRetainedBranch(raw: unknown): RetainedBranchRecord | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalidArg('Invalid workspace.retainedBranch: expected object');
  }
  const obj = raw as Record<string, unknown>;
  const repo = requireNonEmptyString(obj.repo, 'retainedBranch.repo');
  const branch = requireNonEmptyString(obj.branch, 'retainedBranch.branch');
  const baseOid = normalizeOptionalBaseOid(obj.baseOid, 'retainedBranch.baseOid');
  const discardedAt = parseOptionalCreatedAt(obj.discardedAt, 'retainedBranch.discardedAt');
  return {
    repo,
    branch,
    ...(baseOid !== undefined ? { baseOid } : {}),
    ...(discardedAt !== undefined ? { discardedAt } : {}),
  };
}

/**
 * Validates and normalizes an `ActorWorkspaceBinding` at the Kernel write boundary.
 * Throws coded `INVALID_ARGUMENT` on malformed or inconsistent shapes.
 */
export function validateActorWorkspaceBinding(raw: unknown): ActorWorkspaceBinding {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalidArg('Invalid workspace: expected object with kind "dir" | "worktree" | "none"');
  }
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : '';
  if (kind === 'dir') {
    const root = requireNonEmptyString(obj.root, 'root');
    const writeScope = normalizeScopeList(obj.writeScope, 'writeScope', false);
    const pendingCleanup = validatePendingWorktreeCleanup(obj.pendingCleanup);
    const retainedBranch = validateRetainedBranch(obj.retainedBranch);
    return {
      kind: 'dir',
      root,
      ...(writeScope !== undefined ? { writeScope } : {}),
      ...(pendingCleanup !== undefined ? { pendingCleanup } : {}),
      ...(retainedBranch !== undefined ? { retainedBranch } : {}),
    };
  }
  if (kind === 'worktree') {
    const id = requireNonEmptyString(obj.id, 'id');
    const root = requireNonEmptyString(obj.root, 'root');
    const repo = requireNonEmptyString(obj.repo, 'repo');
    const branch = requireNonEmptyString(obj.branch, 'branch');
    const writeScope = normalizeScopeList(obj.writeScope, 'writeScope', true)!;
    const baseOid = normalizeOptionalBaseOid(obj.baseOid, 'baseOid');
    const createdAt = parseOptionalCreatedAt(obj.createdAt, 'createdAt');
    return {
      kind: 'worktree',
      id,
      root,
      repo,
      branch,
      writeScope,
      ...(baseOid !== undefined ? { baseOid } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    };
  }
  if (kind === 'none') {
    const pendingCleanup = validatePendingWorktreeCleanup(obj.pendingCleanup);
    const retainedBranch = validateRetainedBranch(obj.retainedBranch);
    return {
      kind: 'none',
      ...(pendingCleanup !== undefined ? { pendingCleanup } : {}),
      ...(retainedBranch !== undefined ? { retainedBranch } : {}),
    };
  }
  invalidArg(`Invalid workspace.kind ${JSON.stringify(obj.kind)}: expected "dir", "worktree", or "none"`);
}

/**
 * Safely parses persisted `actors.workspace_json` on read paths.
 * Returns `null` for null/empty/malformed JSON so read paths never throw on legacy rows.
 * Legacy rows persisted with deprecated `kind: "ro"` are downgraded to `kind: "dir"` on read.
 */
export function parseActorWorkspaceBindingJson(
  raw: string | null | undefined,
): ActorWorkspaceBinding | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).kind === 'string' &&
      ((parsed as Record<string, unknown>).kind as string).trim().toLowerCase() === 'ro'
    ) {
      const legacy = parsed as Record<string, unknown>;
      return validateActorWorkspaceBinding({
        kind: 'dir',
        root: legacy.root,
        ...(legacy.pendingCleanup !== undefined ? { pendingCleanup: legacy.pendingCleanup } : {}),
        ...(legacy.retainedBranch !== undefined ? { retainedBranch: legacy.retainedBranch } : {}),
      });
    }
    return validateActorWorkspaceBinding(parsed);
  } catch {
    return null;
  }
}

export function tempWorktreeDirName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'linux' && process.getuid ? `leaf-worktrees-${process.getuid()}` : 'leaf-worktrees';
}

// Include the legacy shared roots so existing worktrees remain discoverable.
export function tempWorktreeRoots(tmpDir = os.tmpdir(), includeVarTmp = true): string[] {
  const names = new Set([tempWorktreeDirName(), 'leaf-worktrees']);
  const parents = includeVarTmp ? ['/var/tmp', tmpDir] : [tmpDir];
  return parents.flatMap(parent => [...names].map(name => path.join(parent, name)));
}

const SINGLE_CHILD_WORKTREE_CONTAINERS = new Set(['.leaf-worktrees', '.worktrees', 'leaf-worktrees']);

function safeRealpathOrResolve(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isStrictDescendantPath(parentPath: string, childPath: string): boolean {
  const rel = path.relative(parentPath, childPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Returns `true` ONLY when `worktreePath` points to a managed worktree directory
 * (under `LEAF_WORKTREE_BASE_DIR`, `LEAF_COMMAND_WORKTREE_ROOT`, `xwt/<repo>/<wt>`,
 * `.worktrees`, `.leaf-worktrees`, or `leaf-worktrees`), NEVER a main workspace/repo
 * root, home directory, container root, or system root.
 */
export function isManagedWorktreePath(
  worktreePath: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof worktreePath !== 'string') return false;
  const trimmed = worktreePath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;

  const absTarget = path.resolve(trimmed);
  const realTarget = safeRealpathOrResolve(trimmed);

  const forbidden = new Set<string>([
    '/',
    safeRealpathOrResolve(os.homedir()),
    safeRealpathOrResolve(os.tmpdir()),
    safeRealpathOrResolve('/var/tmp'),
  ]);
  for (const raw of [env.LEAF_WORKSPACE_DIR, env.LEAF_REPO_DIR, env.HOME]) {
    if (typeof raw === 'string' && raw.trim() !== '') {
      forbidden.add(path.resolve(raw.trim()));
      forbidden.add(safeRealpathOrResolve(raw.trim()));
    }
  }
  if (forbidden.has(absTarget) || forbidden.has(realTarget)) return false;

  const containerBases: Array<{ abs: string; real: string }> = [];
  for (const rawBase of [
    env.LEAF_WORKTREE_BASE_DIR,
    env.LEAF_COMMAND_WORKTREE_ROOT,
    ...tempWorktreeRoots(),
  ]) {
    if (typeof rawBase === 'string' && rawBase.trim() !== '') {
      containerBases.push({
        abs: path.resolve(rawBase.trim()),
        real: safeRealpathOrResolve(rawBase.trim()),
      });
    }
  }

  // Fail closed: NEVER match any managed container root itself or any ancestor of it.
  for (const base of containerBases) {
    if (
      absTarget === base.abs ||
      realTarget === base.real ||
      isStrictDescendantPath(absTarget, base.abs) ||
      isStrictDescendantPath(realTarget, base.real)
    ) {
      return false;
    }
  }

  for (const base of containerBases) {
    if (isStrictDescendantPath(base.abs, absTarget) || isStrictDescendantPath(base.real, realTarget)) {
      return true;
    }
  }

  for (const candidate of [absTarget, realTarget]) {
    const segments = candidate.split(path.sep).filter(Boolean);
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (SINGLE_CHILD_WORKTREE_CONTAINERS.has(seg) && i < segments.length - 1) {
        return true;
      }
      // Require at least 2 path segments below `xwt` (`.../xwt/<repo>/<worktree>`), NEVER `xwt` or `xwt/<repo>`.
      if (seg === 'xwt' && i < segments.length - 2) {
        return true;
      }
    }
  }
  return false;
}

export interface ResolvedManagedWorktree {
  readonly worktreePath: string;
  readonly branch?: string;
}

/**
 * Resolves the managed worktree target (if any) for an actor/turn.
 * - Authoritative `workspace.kind === 'worktree'` always resolves to `{ worktreePath, branch }`.
 * - Explicit `workspace.kind === 'none'` never resolves to a worktree.
 * - Plain `workDir`/`dir` bindings only resolve when the path is a managed worktree
 *   (e.g. secondary actors sharing a primary worker's worktree), ensuring plain non-worktree
 *   turns never acquire or block on worktree leases.
 */
export function resolveActorManagedWorktree(
  input: {
    readonly workspace?: ActorWorkspaceBinding | null;
    readonly worktreePath?: string | null;
    readonly workDir?: string | null;
    readonly branch?: string | null;
  },
  env: NodeJS.ProcessEnv = process.env,
): ResolvedManagedWorktree | null {
  if (input.workspace?.kind === 'worktree') {
    const root = input.workspace.root.trim();
    if (!root || root.includes('\0')) return null;
    const branch = input.workspace.branch?.trim() || input.branch?.trim();
    return {
      worktreePath: root,
      ...(branch ? { branch } : {}),
    };
  }
  if (input.workspace?.kind === 'none') {
    return null;
  }
  const candidate =
    input.worktreePath?.trim() ||
    (input.workspace?.kind === 'dir' ? input.workspace.root.trim() : '') ||
    input.workDir?.trim() ||
    '';
  if (!candidate || !isManagedWorktreePath(candidate, env)) {
    return null;
  }
  const branch = input.branch?.trim();
  return {
    worktreePath: candidate,
    ...(branch ? { branch } : {}),
  };
}

/**
 * Selects which runner slot drives periodic `worktree.gc` pushes to `execd`.
 * Systemd multi-slot runners (`runner-2`..`runner-64`) defer to slot 1 (`runner-1`)
 * unless explicitly opted in via `LEAF_WORKTREE_GC_LEADER=1`.
 */
export function shouldRunnerOwnWorktreeGc(
  runnerId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const enabled = env.LEAF_WORKTREE_GC_ENABLED?.trim().toLowerCase();
  if (enabled === '0' || enabled === 'false') return false;
  const leader = env.LEAF_WORKTREE_GC_LEADER?.trim().toLowerCase();
  if (leader === '1' || leader === 'true') return true;
  if (leader === '0' || leader === 'false') return false;
  const slotMatch = /^runner-(\d+)$/.exec(runnerId.trim());
  if (slotMatch) {
    const slotNum = Number.parseInt(slotMatch[1]!, 10);
    if (Number.isFinite(slotNum) && slotNum >= 2 && slotNum <= 64) {
      return false;
    }
  }
  return true;
}
