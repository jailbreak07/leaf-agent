import fs from 'node:fs';
import path from 'node:path';
import { withGitWorktreeLockOnCommonDir } from '../../../../platform/src/index.ts';
import { isClosedIssueStatus } from '../../../../store/src/index.ts';
import { sendError, sendJson } from '../../auth.ts';
import { isLoopbackAddress } from '../../config.ts';
import { prepareGithubPr } from '../issue-diff-github.ts';
import { applyReviewLocally, checkMergeConflictWithFiles, issueHistory, MAX_COMMIT_MESSAGE_BYTES, mergeReview } from '../issue-diff-merge.ts';
import { admitAuth, isAllowedLoopbackHostHeader, readJsonBody, type RouteContext, type RouteRequest } from '../context.ts';
import { isDiffPathBytesSensitive, resolveCheckoutGitDirsSync, runSafeGit, safeRealpath, splitBufferNull, verifyActorWorktree, type VerifiedWorktreeTarget } from '../issue-diff-git.ts';
import { handleIssueDiffFilePatch } from './file-patch.ts';
import { openEditor } from './editor.ts';
import { cleanupLandedBranch, discardWorktree } from './worktree.ts';
import {
  collectControlledRepoRoots, getRegisteredSnapshot, getSnapshotRegistry, mapWithConcurrency,
  queryIssueWorktreeActors, storeRegisteredSnapshot, deleteRegisteredSnapshot, buildReviewSnapshot,
  mergedFreshnessFingerprint, mergedFreshnessCache, actorWorkspaceFingerprint, verifySnapshotFreshness, toPublicFileEntry,
  setBoundedMap,
} from './snapshots.ts';
import { type IssueDiffReviewSummary, type StoredReviewSnapshot } from './types.ts';

const MAX_ACTIVE_SNAPSHOTS = 512;
const MAX_MERGED_SNAPSHOTS = 512;
const MAX_ISSUED_SNAPSHOT_HISTORY = 2_048;
const ISSUE_DIFF_CONCURRENCY = 4;
const OPAQUE_REVIEW_ID_RE = /^rev_[0-9a-f]{24}$/;
const OPAQUE_FILE_ID_RE = /^file_[0-9a-f]{24}$/;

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
      const gitDirs = resolveCheckoutGitDirsSync(snapshot.repoTopLevel);
      if (!gitDirs ||
          gitDirs.commonDir !== snapshot.repoCommonDir ||
          snapshot.repoTopLevel !== safeRealpath(snapshot.rawRepo)) {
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
        return applyReviewLocally(locked.verified, { allowSensitive: confirmSensitive, env: ctx.env ?? process.env });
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
  return handleIssueDiffFilePatch(ctx, res, snapshot, fileId, controlledRoots);
}
