import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isNonInteractivePagerValue, renameWithRetry, rmWithRetry } from '../../../../platform/src/index.ts';
import { isHostHomeDirectory } from '../agy-home-policy.ts';

export interface EnsureIsolatedHomeGitConfigOptions {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly bestEffort?: boolean;
}

export type IsolatedHomeGitConfigSkippedReason =
  | 'invalid_home_dir'
  | 'host_home_refused'
  | 'home_missing_or_symlink'
  | 'symlink_or_non_file'
  | 'io_error';

export interface EnsureIsolatedHomeGitConfigResult {
  readonly applied: boolean;
  readonly written: boolean;
  readonly skippedReason?: IsolatedHomeGitConfigSkippedReason;
}

const GITCONFIG_SECTION_RE = /^\s*\[\s*([^\s\]"]+)\s*(?:"([^"]*)")?\s*\](?:\s*[#;].*)?$/;
const GITCONFIG_KV_RE = /^\s*([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*(.*)$/;

function parseGitConfigScalarValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) {
    let value = '';
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (escaped) {
        value += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') break;
      value += ch;
    }
    return value.trim();
  }
  const commentIdx = trimmed.search(/[#;]/);
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
}

/**
 * Ensures an isolated delegate/worker `.gitconfig` configures `[core] pager = cat`
 * without clobbering existing sections or keys. Idempotent when `core.pager` is
 * already set to a non-interactive pager (`cat`, `/bin/cat`, `/usr/bin/cat`, `true`, `:`).
 */
export function mergeIsolatedGitConfigContent(existingRaw: string | null): string {
  if (!existingRaw || existingRaw.trim().length === 0) {
    return '[core]\n\tpager = cat\n';
  }
  const stripped = existingRaw.replace(/^\uFEFF/, '');
  let inCoreSection = false;
  let lastCorePager: string | undefined;
  for (const line of stripped.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const secMatch = GITCONFIG_SECTION_RE.exec(line);
    if (secMatch) {
      inCoreSection = secMatch[1]!.toLowerCase() === 'core' && secMatch[2] === undefined;
      continue;
    }
    if (!inCoreSection) continue;
    const kvMatch = GITCONFIG_KV_RE.exec(line);
    if (kvMatch && kvMatch[1]!.toLowerCase() === 'pager') {
      lastCorePager = parseGitConfigScalarValue(kvMatch[2]!);
    }
  }
  if (lastCorePager !== undefined && isNonInteractivePagerValue(lastCorePager)) {
    return existingRaw;
  }
  const suffix = existingRaw.endsWith('\n') ? '' : '\n';
  return `${existingRaw}${suffix}\n[core]\n\tpager = cat\n`;
}

/**
 * Seeds or merges `[core]\n\tpager = cat\n` into `<homeDir>/.gitconfig` ONLY inside
 * Leaf-owned isolated homes so even `env -i PATH="$PATH" HOME="$delegateHome" git diff`
 * inside a PTY exits immediately instead of spawning `/usr/bin/pager`.
 * Strictly refuses the host user's real `$HOME` and never follows symlinks.
 */
export async function ensureIsolatedHomeGitConfig(
  homeDir: string,
  opts: EnsureIsolatedHomeGitConfigOptions = {},
): Promise<EnsureIsolatedHomeGitConfigResult> {
  const platform = opts.platform ?? process.platform;
  const bestEffort = opts.bestEffort ?? true;
  const trimmed = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return { applied: false, written: false, skippedReason: 'invalid_home_dir' };
  }
  const baseEnv = opts.baseEnv ?? process.env;
  if (isHostHomeDirectory(trimmed, baseEnv, platform)) {
    return { applied: false, written: false, skippedReason: 'host_home_refused' };
  }

  let realHome: string;
  try {
    const st = await fsp.lstat(trimmed);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { applied: false, written: false, skippedReason: 'home_missing_or_symlink' };
    }
    realHome = await fsp.realpath(trimmed);
    if (isHostHomeDirectory(realHome, baseEnv, platform)) {
      return { applied: false, written: false, skippedReason: 'host_home_refused' };
    }
  } catch {
    return { applied: false, written: false, skippedReason: 'home_missing_or_symlink' };
  }

  const gitConfigPath = path.join(realHome, '.gitconfig');
  try {
    let existingRaw: string | null = null;
    try {
      const st = await fsp.lstat(gitConfigPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { applied: false, written: false, skippedReason: 'symlink_or_non_file' };
      }
      existingRaw = await fsp.readFile(gitConfigPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err;
    }

    const nextContent = mergeIsolatedGitConfigContent(existingRaw);
    if (existingRaw !== null && existingRaw === nextContent) {
      return { applied: true, written: false };
    }

    const tmp = `${gitConfigPath}.leaf-git-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
    try {
      await fsp.writeFile(tmp, nextContent, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try {
        await fsp.chmod(tmp, 0o600);
      } catch {
        // Best-effort on platforms without POSIX chmod.
      }
      await renameWithRetry(tmp, gitConfigPath);
      return { applied: true, written: true };
    } catch (err) {
      await rmWithRetry(tmp, { force: true }).catch(() => {});
      throw err;
    }
  } catch (err) {
    if (!bestEffort) throw err;
    return { applied: false, written: false, skippedReason: 'io_error' };
  }
}
