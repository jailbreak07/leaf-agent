// Cross-platform passive binary lookup on PATH with Windows PATHEXT and WindowsApps support.

import fs from 'node:fs';
import path from 'node:path';
import {
  isWindowsExecutableFile,
  lookPath,
  readEnvVar,
  readPathEnv,
} from '../../../../platform/src/index.ts';
import {
  ensureWindowsPathextWithPs1,
  joinPathForHost,
  normalizeWindowsDriveLetter,
} from './host-paths.ts';
import { resolvePlatformScanEnv } from './scan-env.ts';

export interface WindowsExecutableFsOps {
  statSync: (filePath: string) => Pick<fs.Stats, 'isFile'>;
  lstatSync: (filePath: string) => Pick<fs.Stats, 'isDirectory'>;
  readdirSync?: (dirPath: string) => string[];
}

/**
 * Cross-platform passive binary lookup on `PATH` with Windows case-insensitive `PATHEXT`
 * precedence and WindowsApps reparse point (App Execution Alias) support, zero subprocesses.
 */
export function lookupBinaryOnPath(
  binaryName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fsOps?: WindowsExecutableFsOps,
): string | null {
  if (platform !== 'win32') {
    const resolved = lookPath(binaryName, { env, platform });
    if (!resolved) return null;
    // Preserve clean POSIX PATH symlink (e.g. `~/.nvm/.../bin/claude`) when npm packages
    // such as `@anthropic-ai/claude-code` symlink a POSIX bin entry to a `.exe` target.
    if (/\.exe$/i.test(resolved) && !/\.exe$/i.test(binaryName) && !binaryName.includes('/')) {
      const pathRaw = readEnvVar(env, 'PATH', platform) ?? '';
      for (const rawDir of pathRaw.split(':')) {
        const dir = rawDir.trim();
        if (!dir) continue;
        const candidate = path.posix.join(dir, binaryName);
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
          if ((fs.realpathSync.native ?? fs.realpathSync)(candidate) === resolved) {
            return candidate;
          }
        } catch {
          // try next PATH dir
        }
      }
    }
    return resolved;
  }

  const trimmed = binaryName.trim();
  if (!trimmed) return null;
  const effectivePathext = ensureWindowsPathextWithPs1(readEnvVar(env, 'PATHEXT', 'win32'));
  const exts = effectivePathext
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));

  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');
  const existingExt = path.win32.extname(trimmed).toLowerCase();
  const candidateExts = existingExt ? [''] : exts;
  const winFs: WindowsExecutableFsOps = fsOps ?? fs;
  const readDirFn = fsOps ? fsOps.readdirSync : (dirPath: string) => fs.readdirSync(dirPath);

  const readDirLowerMap = (dirPath: string): Map<string, string[]> | null => {
    if (!readDirFn) return null;
    try {
      const entries = readDirFn(dirPath);
      const map = new Map<string, string[]>();
      for (const name of entries) {
        const lower = name.toLowerCase();
        const existing = map.get(lower);
        if (existing) existing.push(name);
        else map.set(lower, [name]);
      }
      return map;
    } catch {
      return null;
    }
  };

  // Resolve matched filenames against directory entries when accessible so case-insensitive
  // filesystems (APFS, NTFS) and case-sensitive filesystems (ext4) both return exact on-disk
  // entry casing while preserving PATHEXT precedence.
  const resolveCandidateInDir = (
    directName: string,
    lowerMap: Map<string, string[]> | null,
    buildPath: (entryName: string) => string,
  ): string | null => {
    if (lowerMap) {
      const matches = lowerMap.get(directName.toLowerCase());
      if (!matches || matches.length === 0) return null;
      const ordered =
        matches.length > 1 && matches.includes(directName)
          ? [directName, ...matches.filter((m) => m !== directName)]
          : matches;
      for (const entryName of ordered) {
        const full = buildPath(entryName);
        if (path.win32.extname(full) && isWindowsExecutableFile(full, winFs)) {
          return normalizeWindowsDriveLetter(full);
        }
      }
      return null;
    }
    const directFull = buildPath(directName);
    if (path.win32.extname(directFull) && isWindowsExecutableFile(directFull, winFs)) {
      return normalizeWindowsDriveLetter(directFull);
    }
    return null;
  };

  if (hasSeparator) {
    const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    const prefix = trimmed.slice(0, lastSep + 1);
    const rawParent = trimmed.slice(0, lastSep);
    const parentDir =
      lastSep === 0
        ? trimmed.slice(0, 1)
        : rawParent.endsWith(':')
          ? `${rawParent}\\`
          : rawParent;
    const baseName = trimmed.slice(lastSep + 1);
    if (!baseName) return null;
    const lowerMap = readDirLowerMap(parentDir);
    for (const ext of candidateExts) {
      const resolved = resolveCandidateInDir(`${baseName}${ext}`, lowerMap, (entryName) => `${prefix}${entryName}`);
      if (resolved) return resolved;
    }
    return null;
  }

  const pathRaw = readPathEnv(env, 'win32');

  for (const rawDir of pathRaw.split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;

    const lowerMap = readDirLowerMap(dir);

    for (const ext of candidateExts) {
      const resolved = resolveCandidateInDir(`${trimmed}${ext}`, lowerMap, (entryName) => joinPathForHost(dir, entryName));
      if (resolved) return resolved;
    }
  }
  return null;
}

/**
 * Passive lookup for the `ollama` binary (`ollama.exe` / `ollama.cmd` on Windows, `ollama` on
 * macOS/Linux) across the platform-augmented PATH with zero subprocess execution.
 */
export function discoverOllamaCliBinary(
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  const effectiveEnv = resolvePlatformScanEnv(env, homeDir, platform);
  return lookupBinaryOnPath('ollama', effectiveEnv, platform);
}
