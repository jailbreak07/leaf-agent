export { handleIssueDiff } from './controller.ts';
export { openEditor } from './editor.ts';
export type { IssueDiffTotals, IssueDiffConflictState, IssueDiffReviewSummary, IssueDiffFileEntry, IssueDiffPatchResult } from './types.ts';
export {
  ISSUE_DIFF_GIT_TIMEOUT_MS, ISSUE_DIFF_MAX_FILES, ISSUE_DIFF_MAX_PATCH_BYTES, ISSUE_DIFF_MAX_PATCH_LINES,
  gitDiffPathPairKey, isDiffPathBytesSensitive, isDiffPathSensitive, parseGitDiffNumstatZ, parseGitDiffRawZ, redactDiffPatch,
  type IssueDiffFileStatus, type IssueDiffPatchReason,
} from '../issue-diff-git.ts';
export { classifyShellTestCommand, type IssueDiffTestCheck, type IssueDiffTestsState } from '../issue-diff-tests.ts';
