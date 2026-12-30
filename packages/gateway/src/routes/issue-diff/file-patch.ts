import os from 'node:os';
import path from 'node:path';
import { readBoundedRegularFileNoFollow } from '../upload-io.ts';
import { isPathWithinOrEqual } from '../../../../platform/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { ISSUE_DIFF_GIT_TIMEOUT_MS, ISSUE_DIFF_MAX_PATCH_BYTES, ISSUE_DIFF_MAX_PATCH_LINES, ISSUE_DIFF_RAW_HEADER_BYTES, enforcePatchLimits, isDiffPathBytesSensitive, isolateTargetFilePatch, parseGitDiffRawZ, parseWorkspaceFilePatch, readObjectBackedFilePatch, redactDiffPatch, runSafeGit, type IssueDiffPatchReason } from '../issue-diff-git.ts';
import { type RouteContext } from '../context.ts';
import { type StoredReviewSnapshot, type InternalDiffFile, type IssueDiffPatchResult } from './types.ts';

export async function handleIssueDiffFilePatch(
  ctx: RouteContext, res: import('node:http').ServerResponse, snapshot: StoredReviewSnapshot, fileId: string, controlledRoots: readonly string[],
): Promise<boolean> {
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
