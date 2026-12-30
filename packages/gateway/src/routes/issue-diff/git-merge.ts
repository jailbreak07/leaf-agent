import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isForbiddenUploadRootPath, isPathWithinOrEqual, isSensitiveFilePath, parseActorWorkspaceBindingJson } from '../../../../platform/src/index.ts';
import { runSafeGit, FULL_GIT_SHA_RE, SAFE_BRANCH_NAME_RE, MAX_HISTORY_REPOS, MAX_ISSUE_MERGES, MAX_TITLE_ACTORS, MAX_ISSUE_MERGES_CACHE_ENTRIES, ISSUE_MERGES_REPO_CONCURRENCY, issueMergesCache, setLruEntry, type CandidateActorWorktreeRow, type VerifiedWorktreeTarget } from './git-core.ts';
import { resolveEnclosingGitRepoTopLevelSync, collectAuthorizedEnclosingRepoRoots, isControlledGitRepo, safeRealpath, isPathWithinAnyRoot } from './git-repo.ts';

export function parseWorktreeListPorcelain(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice('worktree '.length).trim();
    if (!wt) continue;
    const real = safeRealpath(wt);
    if (real) paths.push(real);
  }
  return paths;
}

export async function resolveTargetBranch(
  repoTopLevel: string,
): Promise<{ target: string; targetHead: string; targetCheckedOut: boolean } | null> {
  const symRes = await runSafeGit(repoTopLevel, ['symbolic-ref', '--quiet', 'HEAD']);
  if (symRes.ok) {
    const ref = symRes.stdout.toString('utf8').trim();
    if (ref.startsWith('refs/heads/') && ref !== 'refs/heads/HEAD') {
      const target = ref.slice('refs/heads/'.length);
      const shaRes = await runSafeGit(repoTopLevel, [
        'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`,
      ]);
      const sha = shaRes.stdout.toString('utf8').trim();
      if (shaRes.ok && FULL_GIT_SHA_RE.test(sha)) {
        return { target, targetHead: sha, targetCheckedOut: true };
      }
    }
  }
  for (const fallback of ['main', 'master']) {
    const shaRes = await runSafeGit(repoTopLevel, [
      'rev-parse', '--verify', '--end-of-options', `refs/heads/${fallback}^{commit}`,
    ]);
    const sha = shaRes.stdout.toString('utf8').trim();
    if (shaRes.ok && FULL_GIT_SHA_RE.test(sha)) {
      return { target: fallback, targetHead: sha, targetCheckedOut: false };
    }
  }
  const headRes = await runSafeGit(repoTopLevel, [
    'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}',
  ]);
  const headSha = headRes.stdout.toString('utf8').trim();
  if (headRes.ok && FULL_GIT_SHA_RE.test(headSha)) {
    return { target: 'HEAD', targetHead: headSha, targetCheckedOut: false };
  }
  return null;
}

// Actor cleanup removes both the worktree binding and the branch. Only consult
// explicit, authorized main checkouts, never a parent found by walking upwards.
export async function findIssueMerges(
  issueId: string,
  actors: readonly CandidateActorWorktreeRow[],
  controlledRoots: readonly string[],
  repoCandidates: readonly string[],
): Promise<{ merges: VerifiedWorktreeTarget[]; partial: boolean }> {
  const merges: VerifiedWorktreeTarget[] = [];
  if (!/^I\d+$/.test(issueId) || !controlledRoots.length) return { merges, partial: false };
  const enclosingRepoRoots = collectAuthorizedEnclosingRepoRoots(controlledRoots);
  const candidates = new Set<string>();
  const titleActors = new Map<string, { repo?: string; branch?: string }>();
  for (const actor of actors) {
    const ws = parseActorWorkspaceBindingJson(actor.workspace_json);
    const binding = ws?.kind === 'worktree' ? ws : ws?.retainedBranch ?? ws?.pendingCleanup;
    if (binding) candidates.add(binding.repo);
    if (ws?.kind === 'dir') candidates.add(ws.root);
    // Titles don't carry issue numbers. Only match a worker tied to this issue,
    // respecting any remaining repository and branch binding after cleanup.
    if (actor.issue_id?.trim().toUpperCase() === issueId && /^[\w.-]{1,128}$/.test(actor.id)) {
      const repo = binding?.repo ?? (ws?.kind === 'dir' ? ws.root : undefined);
      const resolvedRepo = repo
        ? (resolveEnclosingGitRepoTopLevelSync(repo) ?? safeRealpath(repo) ?? repo)
        : undefined;
      titleActors.set(actor.id, { repo: resolvedRepo, branch: binding?.branch });
    }
  }
  for (const root of repoCandidates) {
    candidates.add(root);
    if (path.isAbsolute(root)) {
      const rootReal = safeRealpath(root);
      if (rootReal && isPathWithinAnyRoot(rootReal, controlledRoots)) {
        const enclosing = resolveEnclosingGitRepoTopLevelSync(rootReal);
        if (enclosing && enclosingRepoRoots.has(enclosing)) {
          candidates.add(enclosing);
        }
      }
    }
  }

  const seen = new Set<string>();
  const validRepos: Array<{ rawRepo: string; repoTopLevel: string; repoCommonDir: string }> = [];
  let partial = false;
  for (const rawRepo of candidates) {
    if (!path.isAbsolute(rawRepo)) continue;
    const repoTopLevel = safeRealpath(rawRepo);
    if (!repoTopLevel || seen.has(repoTopLevel)) continue;
    if (!isControlledGitRepo(repoTopLevel, controlledRoots, enclosingRepoRoots)) continue;
    if (isForbiddenUploadRootPath(repoTopLevel) || isSensitiveFilePath(repoTopLevel).blocked) continue;
    const repoCommonDir = path.join(repoTopLevel, '.git');
    try {
      if (!fs.lstatSync(repoCommonDir).isDirectory()) continue;
    } catch {
      continue; // absent or inaccessible checkout
    }
    if (seen.size >= MAX_HISTORY_REPOS) {
      partial = true;
      break;
    }
    seen.add(repoTopLevel);
    validRepos.push({ rawRepo, repoTopLevel, repoCommonDir });
  }

  const perRepoResults: Array<{ merges: VerifiedWorktreeTarget[]; partial: boolean }> = new Array(validRepos.length);
  let nextRepoIdx = 0;
  const workerCount = Math.min(ISSUE_MERGES_REPO_CONCURRENCY, validRepos.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextRepoIdx++;
      if (idx >= validRepos.length) break;
      const { rawRepo, repoTopLevel, repoCommonDir } = validRepos[idx]!;
      const location = await runSafeGit(repoTopLevel, [
        'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--verify', 'HEAD^{commit}',
      ]);
      const [top, common, headOid] = location.stdout.toString().trim().split(/\r?\n/);
      if (!location.ok || !top || !common || !headOid || !FULL_GIT_SHA_RE.test(headOid)) {
        perRepoResults[idx] = { merges: [], partial: false };
        continue;
      }
      if (safeRealpath(top) !== repoTopLevel || safeRealpath(common) !== repoCommonDir) {
        perRepoResults[idx] = { merges: [], partial: false };
        continue;
      }

      const actorEntries = [...titleActors]
        .filter(([, a]) => !a.repo || a.repo === repoTopLevel)
        .sort(([a], [b]) => a.localeCompare(b));
      const actorIds = actorEntries.map(([id]) => id);
      let repoPartial = actorIds.length > MAX_TITLE_ACTORS;
      const boundedActorEntries = actorEntries.slice(0, MAX_TITLE_ACTORS);
      const actorSig = boundedActorEntries.map(([id, a]) => `${id}:${a.branch ?? ''}`).join('\x1f');
      const cacheKey = `${repoTopLevel}\0${headOid}\0${issueId}\0${actorSig}`;
      const cached = issueMergesCache.get(cacheKey);
      if (cached) {
        issueMergesCache.delete(cacheKey);
        issueMergesCache.set(cacheKey, cached);
        perRepoResults[idx] = {
          merges: cached.merges.map((m) => ({ ...m, rawRepo })),
          partial: repoPartial || cached.partial,
        };
        continue;
      }

      const names = boundedActorEntries.map(([id]) => id.replaceAll('.', '[.]'));
      const titleGrep = names.length
        ? [`--grep=^Merge branch 'leaf/(${names.join('|')})(/head)?'( into [^[:space:]]+)?$`]
        : [];
      // Filter before limiting. First-parent traversal avoids counting worker
      // commits twice when both the merge and the source carry the trailer.
      const log = await runSafeGit(repoTopLevel, [
        'log', '--first-parent', '--min-parents=1', '--max-parents=2', `--max-count=${MAX_ISSUE_MERGES + 1}`,
        '--no-show-signature', '--no-notes', '--no-decorate', '--no-patch', '-z',
        '--extended-regexp', `--grep=^Issue: ${issueId}$`, ...titleGrep,
        '--format=%H%x00%P%x00%s%x00%(trailers:key=Issue,valueonly,separator=%x0a)%x00%b', headOid, '--',
      ]);
      if (!log.ok || log.truncatedBytes) {
        perRepoResults[idx] = { merges: [], partial: true };
        continue;
      }
      const repoMerges: VerifiedWorktreeTarget[] = [];
      const fields = log.stdout.toString().split('\0');
      for (let i = 0; i + 5 < fields.length; i += 5) {
        if (repoMerges.length >= MAX_ISSUE_MERGES) {
          repoPartial = true;
          break;
        }
        const [head, parents, subject, issues, body] = fields.slice(i, i + 5);
        const [base, source] = parents.split(' ');
        if (![head, base, source ?? head].every(sha => FULL_GIT_SHA_RE.test(sha))) continue;
        const match = source && subject.length <= 1024
          ? /^Merge branch '(leaf\/([\w.-]+)(?:\/head)?)'(?: into (\S+))?$/.exec(subject)
          : null;
        const [, branch = '', actorId = '', target = ''] = match ?? [];
        const named = match && SAFE_BRANCH_NAME_RE.test(branch) && (!target || SAFE_BRANCH_NAME_RE.test(target));
        // Explicit attribution wins. Never reinterpret a conflicting trailer or
        // a misplaced Issue line as a title-only merge.
        if (!issues.split('\n').includes(issueId)) {
          if (!named || issues || /^Issue:/im.test(body) || !actorIds.includes(actorId)) continue;
          const boundBranch = titleActors.get(actorId)?.branch;
          if (boundBranch && branch !== boundBranch) continue;
        }
        repoMerges.push({
          actorId: named ? actorId : '', branch: named ? branch : '', target: named ? target : '',
          head, base, targetHead: base, mergedSourceHead: source ?? head,
          rawRepo, repoTopLevel, repoCommonDir, worktreeReal: null, rawWorktree: null, worktreeRemoved: false,
        });
      }
      setLruEntry(
        issueMergesCache,
        cacheKey,
        { merges: repoMerges, partial: repoPartial },
        MAX_ISSUE_MERGES_CACHE_ENTRIES,
      );
      perRepoResults[idx] = { merges: repoMerges, partial: repoPartial };
    }
  }));

  for (const res of perRepoResults) {
    if (!res) continue;
    if (res.partial) partial = true;
    for (const m of res.merges) {
      if (merges.length >= MAX_ISSUE_MERGES) {
        return { merges, partial: true };
      }
      merges.push(m);
    }
  }
  return { merges, partial };
}

const ARCHIVE_REF_PREFIX = 'refs/leaf/archive/';
const ARCHIVE_TIMESTAMP_SUFFIX_RE = /^\d{8}T\d{9}Z(?:-[0-9a-f]+)?$/;
// Restrict compatibility fallback strictly to timestamp or hex archive suffixes so
// refs belonging to another actor sharing a prefix (e.g. `actor-1-foo-*`) never collide.
const ARCHIVE_COMPAT_SUFFIX_RE = /^(?:\d{8}T\d{6,9}Z(?:-[0-9a-f]{4,40})?|\d{10,17}(?:-[0-9a-f]{4,40})?|[0-9a-f]{7,40})$/i;

function sanitizeArchiveRefComponent(raw: string): string {
  return raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[./-]+|[./-]+$/g, '');
}

export async function resolveLatestArchiveRefForActor(
  repoTopLevel: string,
  actorId: string,
  worktreeName?: string | null,
): Promise<{ ref: string; head: string } | null> {
  const prefixes = new Set<string>();
  for (const candidate of [actorId, worktreeName ?? '']) {
    const clean = sanitizeArchiveRefComponent(candidate);
    if (clean) prefixes.add(clean);
  }
  if (prefixes.size === 0) return null;

  // In git for-each-ref, the last --sort key is the primary key: newest committerdate first,
  // with lexicographically descending refname as deterministic tiebreaker for sub-second timestamps.
  const listRes = await runSafeGit(repoTopLevel, [
    'for-each-ref',
    '--sort=-refname',
    '--sort=-committerdate',
    '--format=%(refname)%09%(objectname)',
    ARCHIVE_REF_PREFIX,
  ]);
  if (!listRes.ok) return null;

  const lines = listRes.stdout
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let fallbackMatch: { ref: string; head: string } | null = null;
  for (const line of lines) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx <= 0) continue;
    const ref = line.slice(0, tabIdx);
    const sha = line.slice(tabIdx + 1).trim();
    if (!ref.startsWith(ARCHIVE_REF_PREFIX) || !FULL_GIT_SHA_RE.test(sha)) continue;
    const leafName = ref.slice(ARCHIVE_REF_PREFIX.length);
    for (const prefix of prefixes) {
      if (!leafName.startsWith(`${prefix}-`)) continue;
      const suffix = leafName.slice(prefix.length + 1);
      if (ARCHIVE_TIMESTAMP_SUFFIX_RE.test(suffix)) {
        const verifiedSha = await runSafeGit(repoTopLevel, [
          'rev-parse',
          '--verify',
          '--end-of-options',
          `${ref}^{commit}`,
        ]);
        const head = verifiedSha.ok ? verifiedSha.stdout.toString('utf8').trim() : '';
        if (FULL_GIT_SHA_RE.test(head)) return { ref, head };
      } else if (!fallbackMatch && ARCHIVE_COMPAT_SUFFIX_RE.test(suffix)) {
        fallbackMatch = { ref, head: sha };
      }
    }
  }

  if (fallbackMatch) {
    const verifiedSha = await runSafeGit(repoTopLevel, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${fallbackMatch.ref}^{commit}`,
    ]);
    const head = verifiedSha.ok ? verifiedSha.stdout.toString('utf8').trim() : '';
    if (FULL_GIT_SHA_RE.test(head)) return { ref: fallbackMatch.ref, head };
  }
  return null;
}

