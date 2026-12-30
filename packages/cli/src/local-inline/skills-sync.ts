import fs from 'node:fs';
import path from 'node:path';
import {
  readEnvVar,
  resolveDesktopRuntimeRoot,
} from '../../../platform/src/index.ts';

const SKIPPED_BUNDLED_SKILL_META = new Set(['.DS_Store', 'Thumbs.db']);

export function normalizePathForMatch(rawPath: string, platform: NodeJS.Platform): string {
  const isWin = platform === 'win32';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const real = (() => {
    try {
      return fs.realpathSync(trimmed);
    } catch {
      return isWin ? path.win32.resolve(trimmed) : path.resolve(trimmed);
    }
  })();
  return isWin
    ? real.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase()
    : real.replace(/\/+$/, '') || '/';
}

export function syncBundledSkillsToDataDir(
  srcSkillsDir: string,
  dstSkillsDir: string,
  buildIdentity: { buildId?: string; desktopBuildSha?: string } = {},
): string | null {
  try {
    if (!fs.existsSync(srcSkillsDir) || !fs.statSync(srcSkillsDir).isDirectory()) return null;
    fs.mkdirSync(dstSkillsDir, { recursive: true, mode: 0o755 });
    const stampPath = path.join(dstSkillsDir, '.leaf-skills-stamp');
    const sourceStat = fs.statSync(srcSkillsDir);
    const sourceEntries = fs.readdirSync(srcSkillsDir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && !SKIPPED_BUNDLED_SKILL_META.has(entry.name))
      .map((entry) => entry.name)
      .sort();
    const skillStats: Array<{ path: string; mtimeMs: number; size: number }> = [];
    const collectSkillStats = (dir: string, relative = ''): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || SKIPPED_BUNDLED_SKILL_META.has(entry.name)) continue;
        const sourcePath = path.join(dir, entry.name);
        const childRelative = relative ? path.join(relative, entry.name) : entry.name;
        if (entry.isDirectory()) collectSkillStats(sourcePath, childRelative);
        else if (entry.isFile() && entry.name === 'SKILL.md') {
          try {
            const stat = fs.statSync(sourcePath);
            skillStats.push({ path: childRelative, mtimeMs: stat.mtimeMs, size: stat.size });
          } catch { /* file disappeared during a best-effort stamp scan */ }
        }
      }
    };
    collectSkillStats(srcSkillsDir);
    skillStats.sort((a, b) => a.path.localeCompare(b.path));
    const stamp = JSON.stringify({
      source: normalizePathForMatch(srcSkillsDir, process.platform),
      mtimeMs: sourceStat.mtimeMs,
      size: sourceStat.size,
      entries: sourceEntries,
      buildId: buildIdentity.buildId ?? '',
      desktopBuildSha: buildIdentity.desktopBuildSha ?? '',
      skillStats,
    });
    // Packaged skills are immutable between desktop builds.  Persisting the source identity lets
    // warm boots avoid recursively reading every skill and comparing every destination buffer.
    try {
      const currentEntries = fs.readdirSync(dstSkillsDir, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith('.') && !SKIPPED_BUNDLED_SKILL_META.has(entry.name))
        .map((entry) => entry.name)
        .sort();
      const previous = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { entries?: unknown };
      if (
        fs.readFileSync(stampPath, 'utf8') === stamp &&
        JSON.stringify(previous.entries) === JSON.stringify(currentEntries)
      ) {
        return dstSkillsDir;
      }
    } catch { /* first boot or an interrupted sync */ }
    let syncedSkillCount = 0;
    const syncTree = (fromDir: string, toDir: string, depth: number, topSkillName: string): void => {
      fs.mkdirSync(toDir, { recursive: true, mode: 0o755 });
      const keep = new Set<string>();
      for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
        const name = entry.name;
        if (
          entry.isSymbolicLink() ||
          SKIPPED_BUNDLED_SKILL_META.has(name) ||
          name.startsWith('._') ||
          name.startsWith('.leaf-skill-sync-')
        ) {
          continue;
        }
        if (depth === 0 && name.startsWith('.')) continue;
        if (depth === 1 && topSkillName === 'discovery' && name === 'examples.md') continue;
        const srcPath = path.join(fromDir, name);
        const dstPath = path.join(toDir, name);
        if (entry.isDirectory()) {
          keep.add(name);
          syncTree(srcPath, dstPath, depth + 1, depth === 0 ? name : topSkillName);
        } else if (entry.isFile()) {
          keep.add(name);
          const srcBuf = fs.readFileSync(srcPath);
          let unchanged = false;
          try {
            const dstStat = fs.lstatSync(dstPath);
            if (dstStat.isFile() && !dstStat.isSymbolicLink() && dstStat.size === srcBuf.length) {
              unchanged = Buffer.compare(fs.readFileSync(dstPath), srcBuf) === 0;
            }
          } catch { /* missing */ }
          if (!unchanged) {
            try { fs.chmodSync(dstPath, 0o644); } catch { /* ignore */ }
            const tmpPath = path.join(toDir, `.leaf-skill-sync-${process.pid}-${name}.tmp`);
            try {
              fs.writeFileSync(tmpPath, srcBuf, { mode: 0o644 });
              fs.renameSync(tmpPath, dstPath);
            } catch {
              try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
              fs.writeFileSync(dstPath, srcBuf, { mode: 0o644 });
            }
          }
          if (depth === 1 && name === 'SKILL.md' && srcBuf.length > 0) syncedSkillCount += 1;
        }
      }
      for (const existing of fs.readdirSync(toDir, { withFileTypes: true })) {
        if (!keep.has(existing.name)) {
          const stalePath = path.join(toDir, existing.name);
          try { fs.chmodSync(stalePath, 0o755); } catch { /* ignore */ }
          fs.rmSync(stalePath, { recursive: true, force: true });
        }
      }
    };
    syncTree(srcSkillsDir, dstSkillsDir, 0, '');
    if (syncedSkillCount > 0) {
      try {
        fs.writeFileSync(stampPath, stamp, { mode: 0o600 });
      } catch { /* best effort */ }
    }
    return syncedSkillCount > 0 ? dstSkillsDir : null;
  } catch {
    return null;
  }
}

function resolveDesktopBundledSourceSkillsDir(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  desktopRuntimeRoot?: string | null,
): string | null {
  const pathApi = platform === 'win32' ? path.win32 : path;
  const root = desktopRuntimeRoot !== undefined ? desktopRuntimeRoot : resolveDesktopRuntimeRoot();
  if (root) return pathApi.join(root, 'skills');
  const buildSha = readEnvVar(baseEnv, 'LEAF_DESKTOP_BUILD_SHA', platform)?.trim();
  const consoleDist = readEnvVar(baseEnv, 'LEAF_CONSOLE_DIST_DIR', platform)?.trim();
  if (buildSha && consoleDist) {
    return pathApi.resolve(consoleDist, '../../..', 'skills');
  }
  return null;
}

export function materializeDesktopBundledSkillsDir(
  dataDir: string,
  baseEnv: NodeJS.ProcessEnv,
  opts: { desktopRuntimeRoot?: string | null; platform?: NodeJS.Platform } = {},
): { materializedSkillsDir: string | null; bundledSourceSkillsDir: string | null } {
  const platform = opts.platform ?? process.platform;
  const bundledSourceSkillsDir = resolveDesktopBundledSourceSkillsDir(baseEnv, platform, opts.desktopRuntimeRoot);
  if (!bundledSourceSkillsDir) return { materializedSkillsDir: null, bundledSourceSkillsDir: null };
  const rawSkills = readEnvVar(baseEnv, 'LEAF_SKILLS_DIR', platform)?.trim();
  if (
    rawSkills &&
    normalizePathForMatch(rawSkills, platform) !== normalizePathForMatch(bundledSourceSkillsDir, platform)
  ) {
    return { materializedSkillsDir: null, bundledSourceSkillsDir };
  }
  const dst = (platform === 'win32' ? path.win32 : path).join(dataDir, 'bundled-skills');
  return {
    materializedSkillsDir: syncBundledSkillsToDataDir(bundledSourceSkillsDir, dst, {
      buildId: readEnvVar(baseEnv, 'LEAF_BUILD_ID', platform),
      desktopBuildSha: readEnvVar(baseEnv, 'LEAF_DESKTOP_BUILD_SHA', platform),
    }),
    bundledSourceSkillsDir,
  };
}
