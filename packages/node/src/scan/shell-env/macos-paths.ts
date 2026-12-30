import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolvePosixStandardCliDirs } from '../platform-paths.ts';
import { isWslMountPathEntry } from './merge-sanitize.ts';
import type { MacosPathHelperFilesOptions } from './types.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_MACOS_PATH_HELPER_DIRS = [
  '/usr/local/bin',
  '/System/Cryptexes/App/usr/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
] as const;

function normalizePosixPathDir(dir: string): string {
  return dir.replace(/\/+$/, '') || '/';
}

function splitColonPathEntries(raw: string): string[] {
  return raw
    .split(':')
    .map((entry) => entry.trim())
    .filter((entry) => Boolean(entry) && !entry.includes('\0') && !isWslMountPathEntry(entry));
}

function appendMacosPathsFileLines(filePath: string, out: string[], seen: Set<string>): void {
  let content: string;
  try {
    if (!fs.statSync(filePath).isFile()) return;
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.includes('\0') || !line.startsWith('/') || isWslMountPathEntry(line)) continue;
    const norm = normalizePosixPathDir(line);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(line);
  }
}

/**
 * Reads `/etc/paths` followed by lexicographically sorted files in `/etc/paths.d`
 * matching macOS `/usr/libexec/path_helper` enumeration order.
 */
export function readMacosPathHelperDirs(opts?: MacosPathHelperFilesOptions): string[] {
  const etcPathsFile =
    opts?.etcPathsFile ?? (process.platform === 'darwin' ? '/etc/paths' : undefined);
  const etcPathsDir =
    opts?.etcPathsDir ?? (process.platform === 'darwin' ? '/etc/paths.d' : undefined);
  const out: string[] = [];
  const seen = new Set<string>();

  if (etcPathsFile) {
    appendMacosPathsFileLines(etcPathsFile, out, seen);
  }
  if (etcPathsDir) {
    let names: string[] = [];
    try {
      names = fs
        .readdirSync(etcPathsDir)
        .filter((name) => !name.startsWith('.'))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      names = [];
    }
    for (const name of names) {
      appendMacosPathsFileLines(path.join(etcPathsDir, name), out, seen);
    }
  }

  return out;
}

/**
 * Restores user `~/.zshenv` prepended `PATH` entries ahead of macOS `/etc/zprofile`
 * (`path_helper -s`) system defaults while keeping `~/.zprofile` / `~/.zshrc` / `~/.zlogin`
 * entries at the front and explicitly appended `~/.zshenv` entries at the tail.
 */
export function restoreMacosZshenvPathPriority(params: {
  readonly loginPath: string;
  readonly zshenvPath: string;
  readonly initialPath?: string;
  readonly macosPathFiles?: MacosPathHelperFilesOptions;
}): string {
  const loginParts = splitColonPathEntries(params.loginPath);
  const zshenvParts = splitColonPathEntries(params.zshenvPath);
  if (loginParts.length === 0 || zshenvParts.length === 0) {
    return params.loginPath;
  }

  const pathHelperSet = new Set<string>(
    [...DEFAULT_MACOS_PATH_HELPER_DIRS, ...readMacosPathHelperDirs(params.macosPathFiles)].map(
      normalizePosixPathDir,
    ),
  );
  const initialParts = splitColonPathEntries(params.initialPath ?? '');
  const initialSystemAnchor = new Set<string>();
  for (const part of initialParts) {
    const norm = normalizePosixPathDir(part);
    if (pathHelperSet.has(norm)) {
      initialSystemAnchor.add(norm);
    }
  }
  const anchorSet = initialSystemAnchor.size > 0 ? initialSystemAnchor : pathHelperSet;

  const zshenvPrepended: string[] = [];
  const seenPrepended = new Set<string>();
  for (const part of zshenvParts) {
    const norm = normalizePosixPathDir(part);
    if (anchorSet.has(norm)) break;
    if (!seenPrepended.has(norm)) {
      seenPrepended.add(norm);
      zshenvPrepended.push(part);
    }
  }
  if (zshenvPrepended.length === 0) {
    return params.loginPath;
  }

  const firstSystemIdx = loginParts.findIndex((part) =>
    pathHelperSet.has(normalizePosixPathDir(part)),
  );
  if (firstSystemIdx === -1) {
    return params.loginPath;
  }

  const loginSet = new Set<string>(loginParts.map(normalizePosixPathDir));
  const reordered: string[] = [];
  const emitted = new Set<string>();

  for (const part of loginParts.slice(0, firstSystemIdx)) {
    const norm = normalizePosixPathDir(part);
    if (!emitted.has(norm)) {
      emitted.add(norm);
      reordered.push(part);
    }
  }
  for (const part of zshenvPrepended) {
    const norm = normalizePosixPathDir(part);
    if (loginSet.has(norm) && !emitted.has(norm)) {
      emitted.add(norm);
      reordered.push(part);
    }
  }
  for (const part of loginParts.slice(firstSystemIdx)) {
    const norm = normalizePosixPathDir(part);
    if (!emitted.has(norm)) {
      emitted.add(norm);
      reordered.push(part);
    }
  }

  return reordered.join(':');
}

function isExistingDirectorySync(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Shell-free macOS fallback `PATH` builder when both login-shell capture and
 * `/bin/launchctl getenv PATH` fail or return empty `""` (default on modern macOS).
 * Combines existing user/Homebrew/version-manager CLI directories on disk ahead of
 * `/etc/paths` and `/etc/paths.d/*`.
 */
export function resolveMacosFallbackPath(
  baseEnv: NodeJS.ProcessEnv,
  macosPathFiles?: MacosPathHelperFilesOptions,
): string | null {
  const includeSystemDirs =
    macosPathFiles?.includeSystemDirs ?? (process.platform === 'darwin');
  const standardCandidates = resolvePosixStandardCliDirs(baseEnv, undefined, 'darwin', {
    includeSystemDirs,
  }).filter((dir) => Boolean(dir) && !dir.includes('\0') && isExistingDirectorySync(dir));
  const pathHelperDirs = readMacosPathHelperDirs(macosPathFiles);

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...standardCandidates, ...pathHelperDirs]) {
    const trimmed = dir.trim();
    if (!trimmed || trimmed.includes('\0') || isWslMountPathEntry(trimmed)) continue;
    const norm = normalizePosixPathDir(trimmed);
    if (seen.has(norm)) continue;
    seen.add(norm);
    merged.push(trimmed);
  }
  return merged.length > 0 ? merged.join(':') : null;
}

export async function runLaunchctlGetPath(
  timeoutMs: number,
  baseEnv: NodeJS.ProcessEnv = process.env,
  macosPathFiles?: MacosPathHelperFilesOptions,
): Promise<string | null> {
  let launchctlPath = '';
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('/bin/launchctl', ['getenv', 'PATH'], {
        timeout: timeoutMs,
        encoding: 'utf8',
      });
      launchctlPath = stdout.trim();
    } catch {
      launchctlPath = '';
    }
  }

  const fallbackPath = resolveMacosFallbackPath(baseEnv, macosPathFiles);
  if (!launchctlPath) {
    return fallbackPath;
  }
  if (!fallbackPath) {
    return launchctlPath;
  }

  const merged: string[] = [];
  const seen = new Set<string>();
  for (const part of [
    ...splitColonPathEntries(launchctlPath),
    ...splitColonPathEntries(fallbackPath),
  ]) {
    const norm = normalizePosixPathDir(part);
    if (seen.has(norm)) continue;
    seen.add(norm);
    merged.push(part);
  }
  return merged.length > 0 ? merged.join(':') : null;
}
