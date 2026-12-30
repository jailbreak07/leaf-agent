import { type IssueDiffFileStatus, type IssueDiffPatchReason, type CandidateActorWorktreeRow } from '../issue-diff-git.ts';
import { type IssueDiffTestsState } from '../issue-diff-tests.ts';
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

export interface InternalDiffFile extends IssueDiffFileEntry {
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

export interface StoredReviewSnapshot {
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
