import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveLeafRuntimeRoot } from '../../../../platform/src/index.ts';
import type { RouteContext } from '../context.ts';
import { nonEmpty } from './validation.ts';

let cachedPackageVersionPromise: Promise<string> | null = null;
let cachedGitShortCommitPromise: Promise<string | null> | null = null;
const DEFAULT_PLACEHOLDER_BUILD_ID = 'leaf-agent';

async function readFileIfExistsUtf8(filePath: string): Promise<string | null> {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function readGitShortCommitFromRoot(runtimeRoot: string): Promise<string | null> {
  try {
    const dotGitPath = path.join(runtimeRoot, '.git');
    let st: Stats;
    try {
      st = await fsp.lstat(dotGitPath);
    } catch {
      return null;
    }
    let gitDir: string;
    if (st.isDirectory()) {
      gitDir = dotGitPath;
    } else if (st.isFile()) {
      const dotGitText = await readFileIfExistsUtf8(dotGitPath);
      const match = dotGitText ? /^gitdir:\s*(.+)$/im.exec(dotGitText) : null;
      if (!match?.[1]?.trim()) return null;
      gitDir = path.resolve(runtimeRoot, match[1].trim());
    } else {
      return null;
    }
    const headRaw = (await readFileIfExistsUtf8(path.join(gitDir, 'HEAD')))?.trim();
    if (!headRaw) return null;
    if (/^[0-9a-f]{7,40}$/i.test(headRaw)) return headRaw.slice(0, 8).toLowerCase();
    const refMatch = /^ref:\s*(.+)$/i.exec(headRaw);
    if (!refMatch?.[1]) return null;
    const refName = refMatch[1].trim();
    if (!refName || refName.includes('..') || path.isAbsolute(refName)) return null;

    let commonGitDir = gitDir;
    const relCommon = (await readFileIfExistsUtf8(path.join(gitDir, 'commondir')))?.trim();
    if (relCommon) commonGitDir = path.resolve(gitDir, relCommon);

    for (const baseDir of [gitDir, commonGitDir]) {
      const sha = (await readFileIfExistsUtf8(path.join(baseDir, refName)))?.trim();
      if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 8).toLowerCase();
    }

    const packedRefsRaw = await readFileIfExistsUtf8(path.join(commonGitDir, 'packed-refs'));
    if (packedRefsRaw !== null) {
      const lines = packedRefsRaw.split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx < 7) continue;
        if (line.slice(spaceIdx + 1).trim() === refName) {
          const sha = line.slice(0, spaceIdx).trim();
          if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 8).toLowerCase();
        }
      }
    }
  } catch {
    // ignore git metadata read failures in packaged/archive builds
  }
  return null;
}

function readFallbackGitShortCommit(): Promise<string | null> {
  if (!cachedGitShortCommitPromise) {
    const runtimeRoot = resolveLeafRuntimeRoot(import.meta.url, '../../../../..');
    cachedGitShortCommitPromise = readGitShortCommitFromRoot(runtimeRoot);
  }
  return cachedGitShortCommitPromise;
}

function readFallbackPackageVersion(): Promise<string> {
  if (!cachedPackageVersionPromise) {
    cachedPackageVersionPromise = (async () => {
      try {
        const runtimeRoot = resolveLeafRuntimeRoot(import.meta.url, '../../../../..');
        const candidates = [
          // Desktop releases can advance independently of the repository package.
          path.join(runtimeRoot, 'apps', 'desktop', 'package.json'),
          path.join(runtimeRoot, 'package.json'),
          path.join(runtimeRoot, 'packages', 'gateway', 'package.json'),
        ];
        for (const candidate of candidates) {
          const raw = await readFileIfExistsUtf8(candidate);
          if (raw === null) continue;
          const parsed = JSON.parse(raw) as { version?: unknown };
          if (typeof parsed.version === 'string' && parsed.version.trim()) {
            return parsed.version.trim();
          }
        }
      } catch {
        // fallback below
      }
      return 'unknown';
    })();
  }
  return cachedPackageVersionPromise;
}

export async function resolveAppVersionAndCommit(
  ctx: RouteContext,
): Promise<{ appVersion: string; buildCommit: string }> {
  const rawBuildId = nonEmpty(ctx.config.buildId);
  const envVersion = nonEmpty(ctx.env?.LEAF_APP_VERSION);
  const envCommit = nonEmpty(ctx.env?.LEAF_DESKTOP_BUILD_SHA);
  if (rawBuildId) {
    const plusMatch = /^(\d+\.\d+\.\d+(?:-[^+]+)?)\+([A-Za-z0-9._-]+)$/.exec(rawBuildId);
    if (plusMatch) {
      return {
        appVersion: envVersion ?? plusMatch[1]!,
        buildCommit: envCommit ?? plusMatch[2]!,
      };
    }
  }
  const explicitBuildId =
    rawBuildId && rawBuildId !== DEFAULT_PLACEHOLDER_BUILD_ID ? rawBuildId : undefined;
  const [fallbackVersion, fallbackCommit] = await Promise.all([
    envVersion ? Promise.resolve(envVersion) : readFallbackPackageVersion(),
    envCommit ?? explicitBuildId ? Promise.resolve(envCommit ?? explicitBuildId!) : readFallbackGitShortCommit(),
  ]);
  return {
    appVersion: fallbackVersion,
    buildCommit: fallbackCommit ?? 'dev',
  };
}
