import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  buildSafeGitEnv, HARDENED_GIT_PREFIX_ARGS, resolveTrustedGitBinary,
} from '../../../platform/src/index.ts';
import { runSafeGit, withReviewObjects, type VerifiedWorktreeTarget } from './issue-diff-git.ts';

const git = promisify(execFile);

export function parseGithubRemoteUrl(raw: string): { owner: string; repo: string } | null {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(raw);
  if (!match || match[2] === '.' || match[2] === '..') return null;
  return { owner: match[1]!, repo: match[2]! };
}

type Review = Pick<VerifiedWorktreeTarget, 'repoTopLevel' | 'target' | 'branch'>;
const encodeRef = (name: string) => name.split('/').map(encodeURIComponent).join('/');

async function githubOrigin({ repoTopLevel, target, branch }: Review) {
  if (!target || !branch || branch === target || target === 'HEAD') return;
  // A fetch URL alone does not say where a push goes. Reject multiple
  // destinations and repositories whose push URL points somewhere else.
  const read = async (push: boolean) => {
    const result = await runSafeGit(repoTopLevel, [
      'remote', 'get-url', ...(push ? ['--push'] : []), '--all', 'origin',
    ], { maxBytes: 4096 });
    if (!result.ok || result.truncatedBytes) return;
    const url = result.stdout.toString('utf8').replace(/\r?\n$/, '');
    const parsed = parseGithubRemoteUrl(url);
    return parsed ? { ...parsed, url } : undefined;
  };
  const fetch = await read(false);
  if (!fetch) return;
  const push = await read(true);
  if (!push || push.owner !== fetch.owner || push.repo !== fetch.repo) return;
  const refs = encodeRef(target) + '...' + encodeRef(branch);
  return { remote: push.url, compare: `https://github.com/${push.owner}/${push.repo}/compare/${refs}?expand=1` };
}

export async function githubCompareUrl(review: Review) {
  return (await githubOrigin(review))?.compare;
}

function pushEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = buildSafeGitEnv();
  delete env.GIT_CONFIG_GLOBAL;
  delete env.GIT_CONFIG_NOSYSTEM;
  for (const key of [
    'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'APPDATA', 'LOCALAPPDATA',
    'SSH_AUTH_SOCK', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_SSH_COMMAND',
    'GIT_SSH', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'GCM_INTERACTIVE',
  ]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  env.GIT_ALLOW_PROTOCOL = 'https:ssh';
  return env;
}

export async function prepareGithubPr(
  review: VerifiedWorktreeTarget, expectedUrl: string | undefined, source: NodeJS.ProcessEnv,
): Promise<{ ok: true; githubCompareUrl: string } | { ok: false; reason: 'stale' | 'push' }> {
  const origin = await githubOrigin(review);
  if (!origin || origin.compare !== expectedUrl || review.base === review.head) return { ok: false, reason: 'stale' };
  // Only this explicit action has access to developer credentials. Push an
  // immutable commit via a single pinned origin, never a mutable branch tip.
  try {
    await withReviewObjects(review.repoCommonDir, review.head, async cwd => {
      const options = { cwd, env: pushEnv(source), windowsHide: true, maxBuffer: 64 * 1024 };
      const added = await runSafeGit(cwd, ['remote', 'add', 'origin', origin.remote]);
      if (!added.ok) throw new Error('Cannot pin origin');
      const resolved = await git(resolveTrustedGitBinary(), [
        ...HARDENED_GIT_PREFIX_ARGS, 'remote', 'get-url', '--push', '--all', 'origin',
      ], { ...options, timeout: 3_000 });
      if (resolved.stdout.trimEnd() !== origin.remote) throw new Error('Origin changed');
      await git(resolveTrustedGitBinary(), [
        ...HARDENED_GIT_PREFIX_ARGS, 'push', '--no-verify', '--no-follow-tags', '--no-recurse-submodules',
        'origin', `${review.head}:refs/heads/${review.branch}`,
      ], { ...options, timeout: 60_000, killSignal: 'SIGKILL' });
    });
    return { ok: true, githubCompareUrl: origin.compare };
  } catch {
    return { ok: false, reason: 'push' };
  }
}
