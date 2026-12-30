import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildSafeGitEnv, HARDENED_GIT_PREFIX_ARGS, redactSecrets, resolveTrustedGitBinary,
} from '../../../platform/src/index.ts';
import { maskSecretText } from '../deliverables/paths.ts';
import { ISSUE_DIFF_GIT_TIMEOUT_MS } from './issue-diff-git.ts';

const git = promisify(execFile);

const MAX_SIGNING_DETAIL_CHARS = 240;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

const SAFE_COMMIT_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'GIT_CONFIG_GLOBAL',
  'APPDATA',
  'LOCALAPPDATA',
  'GNUPGHOME',
  'SSH_AUTH_SOCK',
  'XDG_RUNTIME_DIR',
  'GPG_TTY',
  'GPG_AGENT_INFO',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
] as const;

function buildHydratedCommitPath(source: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const safeDefaults = (buildSafeGitEnv(platform).PATH ?? '').split(path.delimiter);
  const darwinExtra = platform === 'darwin' ? ['/usr/local/MacGPG2/bin'] : [];
  const rawSourcePath = source.PATH ?? (platform === 'win32' ? source.Path : undefined) ?? '';
  const sourceEntries = rawSourcePath.split(path.delimiter);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...sourceEntries, ...safeDefaults, ...darwinExtra]) {
    const trimmed = raw.trim();
    // Ignore empty or relative PATH entries so a repository cwd can never shadow a signer binary.
    if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed) || !path.isAbsolute(trimmed)) continue;
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.join(path.delimiter);
}

// Only config reads and creation of an explicitly requested merge commit need
// developer settings. Keep checkout, diff, and background Git probes isolated.
function commitEnv(source: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  const env = buildSafeGitEnv(platform);
  delete env.GIT_CONFIG_GLOBAL;
  const hydratedPath = buildHydratedCommitPath(source, platform);
  if (hydratedPath) env.PATH = hydratedPath;
  for (const key of SAFE_COMMIT_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && !/[\x00\r\n]/.test(value)) {
      env[key] = value;
    }
  }
  return env;
}

function isExecutableFileSync(candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!candidate || /[\x00-\x1f\x7f]/.test(candidate)) return false;
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableInPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || /[\x00-\x1f\x7f]/.test(name)) {
    return null;
  }
  const pathVal = env.PATH ?? (platform === 'win32' ? env.Path : undefined) ?? '';
  const suffixes = platform === 'win32' && !/\.[a-z0-9]+$/i.test(name)
    ? ['.exe', '.cmd', '.bat', '']
    : [''];
  for (const rawDir of pathVal.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir || !path.isAbsolute(dir) || /[\x00-\x1f\x7f]/.test(dir)) continue;
    for (const suffix of suffixes) {
      const candidate = path.join(dir, name + suffix);
      if (isExecutableFileSync(candidate, platform)) return candidate;
    }
  }
  return null;
}

function stripOuterQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function resolveGlobalSigningProgram(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!raw) return null;
  const trimmed = stripOuterQuotes(raw.trim());
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  let candidate = trimmed;
  if (candidate.startsWith('~/') || (platform === 'win32' && candidate.startsWith('~\\'))) {
    const home = env.HOME ?? env.USERPROFILE;
    if (!home || !path.isAbsolute(home)) return null;
    candidate = path.join(home, candidate.slice(2));
  }
  if (path.isAbsolute(candidate)) {
    return isExecutableFileSync(candidate, platform) ? candidate : null;
  }
  // Never resolve repo-relative paths like ./signer.sh.
  if (candidate.includes('/') || candidate.includes('\\')) return null;
  return resolveExecutableInPath(candidate, env, platform);
}

function resolveGlobalDefaultKeyCommand(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  let token = '';
  if (trimmed[0] === '"' || trimmed[0] === '\'') {
    const close = trimmed.indexOf(trimmed[0], 1);
    if (close <= 1) return null;
    token = trimmed.slice(1, close);
  } else {
    const space = trimmed.search(/\s/);
    token = space === -1 ? trimmed : trimmed.slice(0, space);
  }
  if (!resolveGlobalSigningProgram(token, env, platform)) return null;
  return trimmed;
}

function formatRedactedSigningError(
  err: unknown,
  repo: string,
  source: NodeJS.ProcessEnv,
): string | undefined {
  const rec = err as { stderr?: unknown } | null | undefined;
  const rawStderr = typeof rec?.stderr === 'string'
    ? rec.stderr
    : Buffer.isBuffer(rec?.stderr)
      ? rec.stderr.toString('utf8')
      : '';
  if (!rawStderr.trim()) return undefined;

  let text = rawStderr.replace(ANSI_ESCAPE_RE, '');
  const roots = [
    repo,
    source.HOME,
    source.USERPROFILE,
    os.homedir(),
    os.tmpdir(),
  ]
    .filter((root): root is string => typeof root === 'string' && root.trim().length > 1)
    .map((root) => root.trim().replace(/[\\/]+$/, ''))
    .sort((a, b) => b.length - a.length);

  for (const root of roots) {
    if (!root) continue;
    text = text.split(root).join('<path>');
  }
  text = maskSecretText(redactSecrets(text));

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/[\x00-\x1f\x7f]+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const joined = lines.join('; ');
  return joined.length > MAX_SIGNING_DETAIL_CHARS
    ? `${joined.slice(0, MAX_SIGNING_DETAIL_CHARS - 3)}...`
    : joined;
}

export async function createReviewCommit(
  repo: string,
  tree: string,
  targetHead: string,
  head: string,
  source: NodeJS.ProcessEnv,
  opts: { mode?: 'merge' | 'squash'; message?: string } = {},
): Promise<{ ok: true; oid: string } | { ok: false; reason: 'identity' | 'signing' | 'constraint'; detail?: string }> {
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
  // Strictly read user global config (--global) for signing programs/commands so a
  // malicious repo-local .git/config can never override signing executables.
  const globalConfig = async (key: string): Promise<string | undefined> => {
    try {
      const { stdout } = await git(resolveTrustedGitBinary(), [
        ...HARDENED_GIT_PREFIX_ARGS, 'config', '--global', '--includes', '--null', '--get', key,
      ], options);
      return stdout.endsWith('\0') ? stdout.slice(0, -1) : stdout;
    } catch {
      return undefined;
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

    // Never execute repository-supplied signing commands. Honor verified executables
    // from the user's global Git config (e.g. 1Password op-ssh-sign, MacGPG2, hardware
    // SSH signers), falling back to standard signers resolved from hydrated user PATH.
    let signing: string[] = [];
    if (sign) {
      const [
        globalGpg,
        globalOpenpgp,
        globalX509,
        globalSsh,
        globalDefaultKeyCmd,
      ] = await Promise.all([
        globalConfig('gpg.program'),
        globalConfig('gpg.openpgp.program'),
        globalConfig('gpg.x509.program'),
        globalConfig('gpg.ssh.program'),
        globalConfig('gpg.ssh.defaultKeyCommand'),
      ]);
      const gpgProgram = resolveGlobalSigningProgram(globalGpg, env) ?? resolveExecutableInPath('gpg', env) ?? 'gpg';
      const openpgpProgram = resolveGlobalSigningProgram(globalOpenpgp, env) ?? gpgProgram;
      const x509Program = resolveGlobalSigningProgram(globalX509, env) ?? resolveExecutableInPath('gpgsm', env) ?? 'gpgsm';
      const sshProgram = resolveGlobalSigningProgram(globalSsh, env) ?? resolveExecutableInPath('ssh-keygen', env) ?? 'ssh-keygen';
      const defaultKeyCommand = resolveGlobalDefaultKeyCommand(globalDefaultKeyCmd, env) ?? '';
      signing = [
        '-c', `gpg.program=${gpgProgram}`,
        '-c', `gpg.openpgp.program=${openpgpProgram}`,
        '-c', `gpg.x509.program=${x509Program}`,
        '-c', `gpg.ssh.program=${sshProgram}`,
        '-c', `gpg.ssh.defaultKeyCommand=${defaultKeyCommand}`,
      ];
    }

    const mode = opts.mode ?? 'merge';
    const message = opts.message?.trim() || (mode === 'squash' ? 'Squash merge reviewed changes' : 'Merge reviewed changes');
    const parents = mode === 'squash' ? ['-p', targetHead] : ['-p', targetHead, '-p', head];
    const { stdout } = await git(resolveTrustedGitBinary(), [
      ...HARDENED_GIT_PREFIX_ARGS, ...signing, 'commit-tree', ...(sign ? ['-S'] : fallback ? ['--no-gpg-sign'] : []),
      tree, ...parents, '-m', message,
    ], { ...options, timeout: 30_000 });
    return { ok: true, oid: stdout.trim() };
  } catch (err) {
    if (sign) {
      const detail = formatRedactedSigningError(err, repo, source);
      return detail ? { ok: false, reason: 'signing', detail } : { ok: false, reason: 'signing' };
    }
    return { ok: false, reason: 'constraint' };
  }
}
