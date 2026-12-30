import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  buildSafeGitEnv, HARDENED_GIT_PREFIX_ARGS, resolveTrustedGitBinary,
} from '../../../platform/src/index.ts';
import { ISSUE_DIFF_GIT_TIMEOUT_MS } from './issue-diff-git.ts';

const git = promisify(execFile);

// Only config reads and creation of an explicitly requested merge commit need
// developer settings. Keep checkout, diff, and background Git probes isolated.
function commitEnv(source: NodeJS.ProcessEnv) {
  const env = buildSafeGitEnv();
  delete env.GIT_CONFIG_GLOBAL;
  for (const key of [
    'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'APPDATA', 'LOCALAPPDATA',
    'GNUPGHOME', 'SSH_AUTH_SOCK',
  ]) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

export async function createReviewCommit(
  repo: string,
  tree: string,
  targetHead: string,
  head: string,
  source: NodeJS.ProcessEnv,
  opts: { mode?: 'merge' | 'squash'; message?: string } = {},
): Promise<{ ok: true; oid: string } | { ok: false; reason: 'identity' | 'signing' | 'constraint' }> {
  const env = commitEnv(source);
  const options = {
    cwd: repo, env, windowsHide: true, timeout: ISSUE_DIFF_GIT_TIMEOUT_MS, maxBuffer: 16_384,
  };
  const config = async (key: string, bool = false) => {
    try {
      const { stdout } = await git(resolveTrustedGitBinary(), [
        ...HARDENED_GIT_PREFIX_ARGS, 'config', '--includes', '--null', ...(bool ? ['--bool'] : []), '--get', key,
      ], options);
      return stdout.slice(0, -1);
    } catch (err) {
      if ((err as { code?: number }).code === 1) return undefined;
      throw err;
    }
  };

  let sign = false;
  try {
    const [name, email, enabled] = await Promise.all([
      config('user.name'), config('user.email'), config('commit.gpgsign', true),
    ]);
    const fallback = name === undefined && email === undefined;
    if (!fallback && (!name?.trim() || !email?.trim())) return { ok: false, reason: 'identity' };
    env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = name ?? 'Leaf Agent';
    env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = email ?? 'noreply@leafagent.app';
    sign = !fallback && enabled === 'true';

    // Never execute repository-supplied signing commands. Enable Git's standard
    // signers only for commit-tree, with the user's configured key and agent.
    const signing = sign ? [
      '-c', 'gpg.program=gpg', '-c', 'gpg.openpgp.program=gpg', '-c', 'gpg.x509.program=gpgsm',
      '-c', 'gpg.ssh.program=ssh-keygen', '-c', 'gpg.ssh.defaultKeyCommand=',
    ] : [];
    const mode = opts.mode ?? 'merge';
    const message = opts.message?.trim() || (mode === 'squash' ? 'Squash merge reviewed changes' : 'Merge reviewed changes');
    const parents = mode === 'squash' ? ['-p', targetHead] : ['-p', targetHead, '-p', head];
    const { stdout } = await git(resolveTrustedGitBinary(), [
      ...HARDENED_GIT_PREFIX_ARGS, ...signing, 'commit-tree', ...(sign ? ['-S'] : fallback ? ['--no-gpg-sign'] : []),
      tree, ...parents, '-m', message,
    ], { ...options, timeout: 30_000 });
    return { ok: true, oid: stdout.trim() };
  } catch {
    return { ok: false, reason: sign ? 'signing' : 'constraint' };
  }
}
