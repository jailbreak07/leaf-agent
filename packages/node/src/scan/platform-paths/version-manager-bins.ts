// Passive discovery of versioned Node runtime manager bin directories
// across POSIX (`nvm`, `fnm`, `mise`, `asdf`) and Windows (`fnm`, `mise`).

import fs from 'node:fs';
import path from 'node:path';
import { readEnvVar } from '../../../../platform/src/index.ts';
import {
  isWindowsDriveOrUncPath,
  joinPathForHost,
  normalizePathKey,
} from './host-paths.ts';

const MAX_NVM_BIN_DIRS = 16;
const MAX_VERSIONED_NODE_BIN_DIRS = 8;

function normalizePosixRoot(p: string): string {
  const normalized = path.posix.normalize(p);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

export function findNvmBinDirs(
  homeDir: string,
  env?: NodeJS.ProcessEnv,
  platform: Exclude<NodeJS.Platform, 'win32'> = 'linux',
): string[] {
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  const addRoot = (candidate: string): void => {
    const trimmed = candidate.trim();
    if (!trimmed || !path.posix.isAbsolute(trimmed)) return;
    const key = normalizePosixRoot(trimmed);
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    roots.push(key);
  };

  if (env) {
    const rawNvmDir = readEnvVar(env, 'NVM_DIR', platform)?.trim() || '';
    if (rawNvmDir) addRoot(rawNvmDir);
    const rawXdgConfigHome = readEnvVar(env, 'XDG_CONFIG_HOME', platform)?.trim() || '';
    if (rawXdgConfigHome && path.posix.isAbsolute(rawXdgConfigHome)) {
      addRoot(joinPathForHost(rawXdgConfigHome, 'nvm'));
    }
  }

  const trimmedHome = homeDir.trim();
  if (trimmedHome) {
    addRoot(joinPathForHost(trimmedHome, '.nvm'));
    addRoot(joinPathForHost(trimmedHome, '.config', 'nvm'));
  }

  const results: string[] = [];
  const seenBins = new Set<string>();

  for (const root of roots) {
    if (results.length >= MAX_NVM_BIN_DIRS) break;
    const nvmNodeDir = joinPathForHost(root, 'versions', 'node');
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(nvmNodeDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parsed: Array<{ major: number; minor: number; patch: number; raw: string; binDir: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const binDir = joinPathForHost(nvmNodeDir, entry.name, 'bin');
      try {
        if (!fs.statSync(binDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(entry.name.trim());
      parsed.push({
        major: m ? Number.parseInt(m[1]!, 10) : 0,
        minor: m?.[2] ? Number.parseInt(m[2], 10) : 0,
        patch: m?.[3] ? Number.parseInt(m[3], 10) : 0,
        raw: entry.name,
        binDir,
      });
    }
    parsed.sort(
      (a, b) =>
        b.major - a.major ||
        b.minor - a.minor ||
        b.patch - a.patch ||
        b.raw.localeCompare(a.raw),
    );
    for (const item of parsed) {
      if (results.length >= MAX_NVM_BIN_DIRS) break;
      const key = normalizePosixRoot(item.binDir);
      if (seenBins.has(key)) continue;
      seenBins.add(key);
      results.push(item.binDir);
    }
  }

  return results;
}

function findVersionedNodeBinDirs(
  candidateRoots: readonly string[],
  containerSubpath: readonly string[],
  tailSubpath: readonly string[],
  maxDirs: number = MAX_VERSIONED_NODE_BIN_DIRS,
): string[] {
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  for (const candidate of candidateRoots) {
    const trimmed = candidate.trim();
    if (!trimmed || !path.posix.isAbsolute(trimmed)) continue;
    const key = normalizePosixRoot(trimmed);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    roots.push(key);
  }

  const results: string[] = [];
  const seenBins = new Set<string>();

  for (const root of roots) {
    if (results.length >= maxDirs) break;
    const containerDir = joinPathForHost(root, ...containerSubpath);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(containerDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parsed: Array<{ major: number; minor: number; patch: number; raw: string; binDir: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const binDir = joinPathForHost(containerDir, entry.name, ...tailSubpath);
      try {
        if (!fs.statSync(binDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(entry.name.trim());
      parsed.push({
        major: m ? Number.parseInt(m[1]!, 10) : 0,
        minor: m?.[2] ? Number.parseInt(m[2], 10) : 0,
        patch: m?.[3] ? Number.parseInt(m[3], 10) : 0,
        raw: entry.name,
        binDir,
      });
    }
    parsed.sort(
      (a, b) =>
        b.major - a.major ||
        b.minor - a.minor ||
        b.patch - a.patch ||
        b.raw.localeCompare(a.raw),
    );
    for (const item of parsed) {
      if (results.length >= maxDirs) break;
      const key = normalizePosixRoot(item.binDir);
      if (seenBins.has(key)) continue;
      seenBins.add(key);
      results.push(item.binDir);
    }
  }

  return results;
}

export function findFnmVersionedBinDirs(
  homeDir: string,
  env?: NodeJS.ProcessEnv,
  platform: Exclude<NodeJS.Platform, 'win32'> = 'linux',
): string[] {
  const roots: string[] = [];
  if (env) {
    const rawFnmDir = readEnvVar(env, 'FNM_DIR', platform)?.trim() || '';
    if (rawFnmDir) roots.push(rawFnmDir);
    const rawXdgDataHome = readEnvVar(env, 'XDG_DATA_HOME', platform)?.trim() || '';
    if (rawXdgDataHome && path.posix.isAbsolute(rawXdgDataHome)) {
      roots.push(joinPathForHost(rawXdgDataHome, 'fnm'));
    }
  }
  const trimmedHome = homeDir.trim();
  if (trimmedHome) {
    roots.push(joinPathForHost(trimmedHome, '.fnm'));
    roots.push(joinPathForHost(trimmedHome, '.local', 'share', 'fnm'));
    if (platform === 'darwin') {
      roots.push(joinPathForHost(trimmedHome, 'Library', 'Application Support', 'fnm'));
    }
  }
  return findVersionedNodeBinDirs(roots, ['node-versions'], ['installation', 'bin']);
}

export function findMiseNodeBinDirs(
  homeDir: string,
  env?: NodeJS.ProcessEnv,
  platform: Exclude<NodeJS.Platform, 'win32'> = 'linux',
): string[] {
  const roots: string[] = [];
  if (env) {
    const rawMiseDataDir = readEnvVar(env, 'MISE_DATA_DIR', platform)?.trim() || '';
    if (rawMiseDataDir) roots.push(rawMiseDataDir);
    const rawXdgDataHome = readEnvVar(env, 'XDG_DATA_HOME', platform)?.trim() || '';
    if (rawXdgDataHome && path.posix.isAbsolute(rawXdgDataHome)) {
      roots.push(joinPathForHost(rawXdgDataHome, 'mise'));
    }
  }
  const trimmedHome = homeDir.trim();
  if (trimmedHome) {
    roots.push(joinPathForHost(trimmedHome, '.local', 'share', 'mise'));
  }
  return findVersionedNodeBinDirs(roots, ['installs', 'node'], ['bin']);
}

export function findAsdfNodeBinDirs(
  homeDir: string,
  env?: NodeJS.ProcessEnv,
  platform: Exclude<NodeJS.Platform, 'win32'> = 'linux',
): string[] {
  const roots: string[] = [];
  if (env) {
    const rawAsdfDataDir = readEnvVar(env, 'ASDF_DATA_DIR', platform)?.trim() || '';
    if (rawAsdfDataDir) roots.push(rawAsdfDataDir);
    const rawAsdfDir = readEnvVar(env, 'ASDF_DIR', platform)?.trim() || '';
    if (rawAsdfDir) roots.push(rawAsdfDir);
  }
  const trimmedHome = homeDir.trim();
  if (trimmedHome) {
    roots.push(joinPathForHost(trimmedHome, '.asdf'));
  }
  return findVersionedNodeBinDirs(roots, ['installs', 'nodejs'], ['bin']);
}

function findWindowsVersionedDirs(
  candidateRoots: readonly string[],
  containerSubpath: readonly string[],
  tailVariants: readonly (readonly string[])[],
  maxDirs: number = MAX_VERSIONED_NODE_BIN_DIRS,
): string[] {
  const roots: string[] = [];
  const seenRoots = new Set<string>();
  for (const candidate of candidateRoots) {
    const trimmed = candidate.trim();
    if (!trimmed || (!isWindowsDriveOrUncPath(trimmed) && !path.posix.isAbsolute(trimmed))) continue;
    const key = normalizePathKey(trimmed, 'win32');
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    roots.push(trimmed);
  }

  const results: string[] = [];
  const seenBins = new Set<string>();
  for (const root of roots) {
    if (results.length >= maxDirs) break;
    const containerDir = joinPathForHost(root, ...containerSubpath);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(containerDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parsed: Array<{ major: number; minor: number; patch: number; raw: string; dirs: string[] }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const matchedDirs: string[] = [];
      for (const tail of tailVariants) {
        const candDir =
          tail.length > 0
            ? joinPathForHost(containerDir, entry.name, ...tail)
            : joinPathForHost(containerDir, entry.name);
        try {
          if (fs.statSync(candDir).isDirectory()) {
            matchedDirs.push(candDir);
          }
        } catch {
          // ignore missing variant
        }
      }
      if (matchedDirs.length === 0) continue;
      const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(entry.name.trim());
      parsed.push({
        major: m ? Number.parseInt(m[1]!, 10) : 0,
        minor: m?.[2] ? Number.parseInt(m[2], 10) : 0,
        patch: m?.[3] ? Number.parseInt(m[3], 10) : 0,
        raw: entry.name,
        dirs: matchedDirs,
      });
    }
    parsed.sort(
      (a, b) =>
        b.major - a.major ||
        b.minor - a.minor ||
        b.patch - a.patch ||
        b.raw.localeCompare(a.raw),
    );
    for (const item of parsed) {
      for (const binDir of item.dirs) {
        if (results.length >= maxDirs) break;
        const key = normalizePathKey(binDir, 'win32');
        if (seenBins.has(key)) continue;
        seenBins.add(key);
        results.push(binDir);
      }
      if (results.length >= maxDirs) break;
    }
  }
  return results;
}

export function findWindowsFnmVersionedBinDirs(candidateRoots: readonly string[]): string[] {
  // Windows fnm places node.exe and npm shims directly inside `<root>\node-versions\<ver>\installation`.
  return findWindowsVersionedDirs(candidateRoots, ['node-versions'], [['installation']]);
}

export function findWindowsMiseNodeBinDirs(candidateRoots: readonly string[]): string[] {
  // Windows mise extracts Node zips directly to `<root>\installs\node\<ver>` (or `<ver>\bin`).
  return findWindowsVersionedDirs(candidateRoots, ['installs', 'node'], [['bin'], []]);
}
