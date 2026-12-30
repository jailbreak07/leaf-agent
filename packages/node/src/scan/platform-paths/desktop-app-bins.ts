// Passive zero-subprocess discovery of bundled desktop-app CLI directories
// (Windows Codex MSIX packages, Windows Codex Desktop build-hash dirs, macOS Claude Desktop CLI dirs).

import fs from 'node:fs';
import path from 'node:path';
import { readEnvVar } from '../../../../platform/src/index.ts';
import {
  isWindowsDriveOrUncPath,
  joinPathForHost,
  normalizeWindowsDriveLetter,
} from './host-paths.ts';

const MAX_WINDOWS_CODEX_MSIX_PACKAGES = 8;
const MAX_WINDOWS_CODEX_BUILD_DIRS = 8;
const MAX_MACOS_CLAUDE_DESKTOP_DIRS = 8;
const WINDOWS_CODEX_FAMILY_DIR_RE = /^OpenAI\.(?:Codex|ChatGPT-Desktop)_[A-Za-z0-9]+$/i;
const WINDOWS_CODEX_PACKAGE_DIR_RE =
  /^OpenAI\.(?:Codex|ChatGPT-Desktop)_(\d+(?:\.\d+){1,3})_([A-Za-z0-9-]+)__[A-Za-z0-9]+$/i;

function resolveWindowsHostArch(env: NodeJS.ProcessEnv): string {
  const procArch =
    readEnvVar(env, 'PROCESSOR_ARCHITEW6432', 'win32')?.trim() ||
    readEnvVar(env, 'PROCESSOR_ARCHITECTURE', 'win32')?.trim() ||
    '';
  const lower = procArch.toLowerCase();
  if (lower === 'amd64' || lower === 'x86_64') return 'x64';
  if (lower === 'arm64' || lower === 'aarch64') return 'arm64';
  if (lower === 'x86' || lower === 'ia32') return 'x86';
  return process.arch.toLowerCase();
}

function compareWindowsCodexMsixPackages(
  a: { name: string; version: number[]; arch: string; isCodexApp: boolean },
  b: { name: string; version: number[]; arch: string; isCodexApp: boolean },
  hostArch: string,
): number {
  const rankArch = (arch: string): number => {
    const lower = arch.toLowerCase();
    if (lower === hostArch) return 2;
    if (lower === 'neutral') return 1;
    return 0;
  };
  if (a.isCodexApp !== b.isCodexApp) return a.isCodexApp ? -1 : 1;
  const maxLen = Math.max(a.version.length, b.version.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (b.version[i] ?? 0) - (a.version[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return rankArch(b.arch) - rankArch(a.arch) || b.name.localeCompare(a.name);
}

/**
 * Passive, zero-subprocess discovery of bundled Codex CLI directories inside Windows
 * MSIX packages (`OpenAI.Codex_*` / `OpenAI.ChatGPT-Desktop_*`) via:
 * 1. `%LOCALAPPDATA%\Microsoft\WindowsApps\<family>\*.exe` alias symlink targets, and
 * 2. Readable `WindowsApps` package roots under `%ProgramW6432%` / `%ProgramFiles%` / `%LOCALAPPDATA%\Microsoft`.
 */
export function findWindowsCodexMsixBinDirs(
  localAppData: string,
  programFilesRoots: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const discoveredRoots = new Map<string, { name: string; root: string }>();

  const recordPackageRoot = (pkgName: string, pkgRoot: string): void => {
    const trimmedRoot = pkgRoot.trim().replace(/[\\/]+$/, '');
    if (!trimmedRoot || !WINDOWS_CODEX_PACKAGE_DIR_RE.test(pkgName)) return;
    const normalizedRoot = isWindowsDriveOrUncPath(trimmedRoot)
      ? normalizeWindowsDriveLetter(trimmedRoot)
      : trimmedRoot;
    const key = normalizedRoot.toLowerCase();
    if (!discoveredRoots.has(key)) {
      discoveredRoots.set(key, { name: pkgName, root: normalizedRoot });
    }
  };

  // 1. Resolve alias symlinks under %LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.*
  if (localAppData) {
    const localWindowsApps = joinPathForHost(localAppData, 'Microsoft', 'WindowsApps');
    try {
      const familyEntries = fs.readdirSync(localWindowsApps, { withFileTypes: true });
      for (const family of familyEntries) {
        if (!family.isDirectory() || !WINDOWS_CODEX_FAMILY_DIR_RE.test(family.name)) continue;
        const familyDir = joinPathForHost(localWindowsApps, family.name);
        let aliasFiles: string[];
        try {
          aliasFiles = fs.readdirSync(familyDir);
        } catch {
          continue;
        }
        for (const entryName of aliasFiles) {
          if (!entryName.toLowerCase().endsWith('.exe')) continue;
          let linkTarget: string;
          try {
            linkTarget = fs.readlinkSync(joinPathForHost(familyDir, entryName));
          } catch {
            continue;
          }
          const resolved =
            isWindowsDriveOrUncPath(linkTarget) || isWindowsDriveOrUncPath(familyDir)
              ? normalizeWindowsDriveLetter(path.win32.resolve(familyDir, linkTarget))
              : path.resolve(familyDir, linkTarget);
          const match = /^(.*[\\/]WindowsApps[\\/]([^\\/]+))(?:[\\/]|$)/i.exec(resolved);
          if (match) {
            recordPackageRoot(match[2]!, match[1]!);
          }
        }
      }
    } catch {
      // ignore missing/inaccessible local WindowsApps dir
    }
  }

  // 2. Scan readable WindowsApps package roots directly
  const appsRoots: string[] = [];
  const seenAppsRoots = new Set<string>();
  const addAppsRoot = (candidate: string): void => {
    const trimmed = candidate.trim().replace(/[\\/]+$/, '');
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seenAppsRoots.has(key)) return;
    seenAppsRoots.add(key);
    appsRoots.push(trimmed);
  };
  for (const pf of programFilesRoots) {
    if (pf.trim()) addAppsRoot(joinPathForHost(pf.trim(), 'WindowsApps'));
  }
  if (localAppData) {
    addAppsRoot(joinPathForHost(localAppData, 'Microsoft', 'WindowsApps'));
  }

  for (const appsRoot of appsRoots) {
    try {
      const entries = fs.readdirSync(appsRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !WINDOWS_CODEX_PACKAGE_DIR_RE.test(entry.name)) continue;
        recordPackageRoot(entry.name, joinPathForHost(appsRoot, entry.name));
      }
    } catch {
      // WindowsApps under Program Files is often ACL-restricted; silently ignore
    }
  }

  if (discoveredRoots.size === 0) return [];

  const hostArch = resolveWindowsHostArch(env);
  const parsed = [...discoveredRoots.values()]
    .flatMap(({ name, root }) => {
      const m = WINDOWS_CODEX_PACKAGE_DIR_RE.exec(name);
      if (!m) return [];
      return [
        {
          name,
          root,
          version: m[1]!.split('.').map((part) => Number.parseInt(part, 10) || 0),
          arch: m[2]!,
          isCodexApp: /^OpenAI\.Codex_/i.test(name),
        },
      ];
    })
    .sort((a, b) => compareWindowsCodexMsixPackages(a, b, hostArch))
    .slice(0, MAX_WINDOWS_CODEX_MSIX_PACKAGES);

  const binDirs: string[] = [];
  const seenBinDirs = new Set<string>();
  for (const pkg of parsed) {
    const candidates = [
      joinPathForHost(pkg.root, 'app', 'resources', 'codex-cli', 'bin'),
      joinPathForHost(pkg.root, 'app', 'resources'),
    ];
    for (const dir of candidates) {
      const key = dir.toLowerCase();
      if (seenBinDirs.has(key)) continue;
      try {
        if (fs.statSync(dir).isDirectory()) {
          seenBinDirs.add(key);
          binDirs.push(dir);
        }
      } catch {
        // skip nonexistent subpath
      }
    }
  }
  return binDirs;
}

function parseNumericVersionSegments(raw: string): number[] {
  const cleaned = raw.trim().replace(/^v/i, '');
  const parts = cleaned.split(/[^0-9]+/).filter(Boolean);
  if (parts.length === 0) return [0];
  return parts.slice(0, 6).map((p) => Number.parseInt(p, 10) || 0);
}

function compareVersionSegmentsDesc(a: readonly number[], b: readonly number[]): number {
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Passive discovery of Windows Codex Desktop build-hash CLI subdirectories under:
 * - `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\<build-hash>`
 * - `%LOCALAPPDATA%\OpenAI\Codex\bin\<build-hash>`
 * Sorted newest mtime first (tie-broken lexicographically descending).
 */
export function findWindowsCodexDesktopBinDirs(localAppData: string): string[] {
  const trimmed = localAppData.trim();
  if (!trimmed) return [];
  const roots = [
    joinPathForHost(trimmed, 'Programs', 'OpenAI', 'Codex', 'bin'),
    joinPathForHost(trimmed, 'OpenAI', 'Codex', 'bin'),
  ];
  const discovered: Array<{ dir: string; mtimeMs: number; name: string }> = [];
  const seen = new Set<string>();

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const subDir = joinPathForHost(root, entry.name);
      const key = subDir.toLowerCase();
      if (seen.has(key)) continue;
      let mtimeMs = 0;
      try {
        const st = fs.statSync(subDir);
        if (!st.isDirectory()) continue;
        mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0;
      } catch {
        continue;
      }
      seen.add(key);
      discovered.push({ dir: subDir, mtimeMs, name: entry.name });
    }
  }

  discovered.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return discovered.slice(0, MAX_WINDOWS_CODEX_BUILD_DIRS).map((item) => item.dir);
}

/**
 * Passive discovery of macOS Claude Desktop versioned bundled Claude Code CLI directories:
 * `~/Library/Application Support/Claude/claude-code/<version>/<build>/claude.app/Contents/MacOS`
 * Sorted newest version/build first.
 */
export function findMacosClaudeDesktopCliDirs(homeDir: string): string[] {
  const trimmed = homeDir.trim();
  if (!trimmed) return [];
  const claudeCodeRoot = joinPathForHost(trimmed, 'Library', 'Application Support', 'Claude', 'claude-code');
  let versionEntries: fs.Dirent[];
  try {
    versionEntries = fs.readdirSync(claudeCodeRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: Array<{
    versionSegs: number[];
    versionRaw: string;
    buildSegs: number[];
    buildRaw: string;
    binDir: string;
  }> = [];
  const seen = new Set<string>();

  for (const versionEntry of versionEntries) {
    if (!versionEntry.isDirectory()) continue;
    const versionDir = joinPathForHost(claudeCodeRoot, versionEntry.name);
    const versionSegs = parseNumericVersionSegments(versionEntry.name);

    const directMacOsDir = joinPathForHost(versionDir, 'claude.app', 'Contents', 'MacOS');
    try {
      if (fs.statSync(directMacOsDir).isDirectory() && !seen.has(directMacOsDir)) {
        seen.add(directMacOsDir);
        candidates.push({
          versionSegs,
          versionRaw: versionEntry.name,
          buildSegs: [0],
          buildRaw: '',
          binDir: directMacOsDir,
        });
      }
    } catch {
      // check nested <build> subdirs below
    }

    let buildEntries: fs.Dirent[];
    try {
      buildEntries = fs.readdirSync(versionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const buildEntry of buildEntries) {
      if (!buildEntry.isDirectory() || buildEntry.name.toLowerCase() === 'claude.app') continue;
      const macOsDir = joinPathForHost(versionDir, buildEntry.name, 'claude.app', 'Contents', 'MacOS');
      if (seen.has(macOsDir)) continue;
      try {
        if (!fs.statSync(macOsDir).isDirectory()) continue;
      } catch {
        continue;
      }
      seen.add(macOsDir);
      candidates.push({
        versionSegs,
        versionRaw: versionEntry.name,
        buildSegs: parseNumericVersionSegments(buildEntry.name),
        buildRaw: buildEntry.name,
        binDir: macOsDir,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      compareVersionSegmentsDesc(a.versionSegs, b.versionSegs) ||
      b.versionRaw.localeCompare(a.versionRaw) ||
      compareVersionSegmentsDesc(a.buildSegs, b.buildSegs) ||
      b.buildRaw.localeCompare(a.buildRaw),
  );

  return candidates.slice(0, MAX_MACOS_CLAUDE_DESKTOP_DIRS).map((item) => item.binDir);
}
