import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildSafeGitEnv, HARDENED_GIT_PREFIX_ARGS, isWindowsPathLike, redactSecrets,
  resolveTrustedGitBinary, stripWindowsLongPathPrefix,
} from '../../../platform/src/index.ts';
import { maskSecretText } from '../deliverables/paths.ts';
import { ISSUE_DIFF_GIT_TIMEOUT_MS } from './issue-diff-git.ts';

const git = promisify(execFile);

const MAX_SIGNING_DETAIL_CHARS = 240;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

const SAFE_COMMIT_ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PATHEXT',
  'COMSPEC',
  'TEMP',
  'TMP',
  'ProgramFiles',
  'ProgramFiles(x86)',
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

const DEFAULT_WINDOWS_PATHEXT = ['.exe', '.cmd', '.bat', '.com'] as const;

function readCommitEnvVar(
  source: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (Object.hasOwn(source, key) && typeof source[key] === 'string') return source[key];
  if (platform !== 'win32') return undefined;
  const lower = key.toLowerCase();
  for (const k of Object.keys(source)) {
    if (k.toLowerCase() === lower && typeof source[k] === 'string') return source[k];
  }
  return undefined;
}

function stripOuterDoubleQuotes(raw: string): string {
  return raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1).trim() : raw;
}

function isAbsoluteForCommitPlatform(rawPath: string, platform: NodeJS.Platform): boolean {
  if (!rawPath || /[\x00-\x1f\x7f]/.test(rawPath)) return false;
  if (platform === 'win32') {
    if (isWindowsPathLike(rawPath)) return true;
    // Allow POSIX temp paths when simulating `platform: 'win32'` on POSIX hosts.
    return process.platform !== 'win32' && rawPath.startsWith('/') && !rawPath.startsWith('//');
  }
  return path.posix.isAbsolute(rawPath);
}

function joinCommitPath(dir: string, leaf: string, platform: NodeJS.Platform): string {
  const useWin32 = platform === 'win32' && (process.platform === 'win32' || isWindowsPathLike(dir));
  return useWin32 ? path.win32.join(dir, leaf) : path.join(dir, leaf);
}

function resolvePathextSuffixes(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  if (platform !== 'win32') return [''];
  const rawPathext = readCommitEnvVar(env, 'PATHEXT', 'win32') ?? '';
  const parsedExts: string[] = [];
  const seen = new Set<string>();
  for (const rawExt of rawPathext.split(';')) {
    const ext = rawExt.trim().toLowerCase();
    if (!/^\.[a-z0-9]+$/.test(ext) || seen.has(ext)) continue;
    seen.add(ext);
    parsedExts.push(ext);
  }
  const exts = parsedExts.length > 0 ? parsedExts : [...DEFAULT_WINDOWS_PATHEXT];
  const lowerName = name.toLowerCase();
  if (exts.some((ext) => lowerName.endsWith(ext))) {
    return [''];
  }
  return [...exts, ''];
}

function buildHydratedCommitPath(source: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const delimiter = platform === 'win32' ? ';' : ':';
  const safeDefaults = (buildSafeGitEnv(platform, source).PATH ?? '').split(delimiter);
  const darwinExtra = platform === 'darwin' ? ['/usr/local/MacGPG2/bin'] : [];
  const rawSourcePath = readCommitEnvVar(source, 'PATH', platform) ?? '';
  const sourceEntries = rawSourcePath.split(delimiter);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...sourceEntries, ...safeDefaults, ...darwinExtra]) {
    const trimmed = platform === 'win32' ? stripOuterDoubleQuotes(raw.trim()) : raw.trim();
    // Ignore empty or relative PATH entries so a repository cwd can never shadow a signer binary.
    if (!isAbsoluteForCommitPlatform(trimmed, platform)) continue;
    const key = platform === 'win32' ? trimmed.replace(/[\\/]+$/, '').toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.join(delimiter);
}

// Only config reads and creation of an explicitly requested merge commit need
// developer settings. Keep checkout, diff, and background Git probes isolated.
export function commitEnv(source: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
  const env = buildSafeGitEnv(platform, source);
  delete env.GIT_CONFIG_GLOBAL;
  const hydratedPath = buildHydratedCommitPath(source, platform);
  if (hydratedPath) env.PATH = hydratedPath;
  for (const key of SAFE_COMMIT_ENV_KEYS) {
    const value = readCommitEnvVar(source, key, platform);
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

export function resolveExecutableInPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  isExec: (candidate: string) => boolean = (candidate) => isExecutableFileSync(candidate, platform),
): string | null {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || /[\x00-\x1f\x7f]/.test(name)) {
    return null;
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathVal = readCommitEnvVar(env, 'PATH', platform) ?? '';
  const suffixes = resolvePathextSuffixes(name, env, platform);
  for (const rawDir of pathVal.split(delimiter)) {
    const dir = platform === 'win32' ? stripOuterDoubleQuotes(rawDir.trim()) : rawDir.trim();
    if (!isAbsoluteForCommitPlatform(dir, platform)) continue;
    for (const suffix of suffixes) {
      const candidate = joinCommitPath(dir, name + suffix, platform);
      if (isExec(candidate)) return candidate;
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

export function resolveGlobalSigningProgram(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  isExec: (candidate: string) => boolean = (candidate) => isExecutableFileSync(candidate, platform),
): string | null {
  if (!raw) return null;
  const trimmed = stripOuterQuotes(raw.trim());
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  let candidate = trimmed;
  if (candidate.startsWith('~/') || (platform === 'win32' && candidate.startsWith('~\\'))) {
    const home =
      platform === 'win32'
        ? (readCommitEnvVar(env, 'USERPROFILE', 'win32') ?? readCommitEnvVar(env, 'HOME', 'win32'))
        : (env.HOME ?? env.USERPROFILE);
    if (!home || !isAbsoluteForCommitPlatform(home, platform)) return null;
    candidate = joinCommitPath(home, candidate.slice(2), platform);
  }
  if (isAbsoluteForCommitPlatform(candidate, platform)) {
    const baseName = platform === 'win32' ? path.win32.basename(candidate) : path.posix.basename(candidate);
    const suffixes = resolvePathextSuffixes(baseName, env, platform);
    for (const suffix of suffixes) {
      const full = suffix ? candidate + suffix : candidate;
      if (isExec(full)) return full;
    }
    return null;
  }
  // Never resolve repo-relative paths like ./signer.sh.
  if (candidate.includes('/') || candidate.includes('\\')) return null;
  return resolveExecutableInPath(candidate, env, platform, isExec);
}

export function resolveGlobalDefaultKeyCommand(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  isExec?: (candidate: string) => boolean,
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
  if (!resolveGlobalSigningProgram(token, env, platform, isExec)) return null;
  return trimmed;
}

export function formatRedactedSigningError(
  err: unknown,
  repo: string,
  source: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const rec = err as { stderr?: unknown } | null | undefined;
  const rawStderr = typeof rec?.stderr === 'string'
    ? rec.stderr
    : Buffer.isBuffer(rec?.stderr)
      ? rec.stderr.toString('utf8')
      : '';
  if (!rawStderr.trim()) return undefined;

  let text = rawStderr.replace(ANSI_ESCAPE_RE, '');
  const rawRoots = [
    repo,
    readCommitEnvVar(source, 'HOME', platform),
    readCommitEnvVar(source, 'USERPROFILE', platform),
    os.homedir(),
    os.tmpdir(),
  ];
  const rootVariants = new Set<string>();
  for (const rawRoot of rawRoots) {
    if (typeof rawRoot !== 'string' || rawRoot.trim().length <= 1) continue;
    const cleaned = stripWindowsLongPathPrefix(rawRoot.trim()).replace(/[\\/]+$/, '');
    if (cleaned.length <= 1) continue;
    rootVariants.add(cleaned);
    if (platform === 'win32' || isWindowsPathLike(cleaned)) {
      rootVariants.add(cleaned.replace(/\\/g, '/'));
      rootVariants.add(cleaned.replace(/\//g, '\\'));
    }
  }
  const roots = [...rootVariants].sort((a, b) => b.length - a.length);

  const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const root of roots) {
    if (!root) continue;
    if (platform === 'win32' || isWindowsPathLike(root)) {
      text = text.replace(new RegExp(escapeRegex(root), 'gi'), '<path>');
    } else {
      text = text.split(root).join('<path>');
    }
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
