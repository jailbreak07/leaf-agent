import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  cliCatalogIdToShortId,
  isWindowsDriveOrUncPath,
  joinPathForHost,
  type CanonicalCliCatalogId,
} from '../../../../node/src/index.ts';
import { readEnvVar } from '../../../../platform/src/index.ts';
import type { NpmGlobalInstallPrefixPlan } from './types.ts';

function isWritableOrCreatableDir(targetDir: string): boolean {
  const resolved = path.resolve(targetDir);
  let cur = resolved;
  for (let depth = 0; depth < 64; depth += 1) {
    let st: fs.Stats;
    try {
      st = fs.statSync(cur);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        try {
          fs.lstatSync(cur);
          // Dangling symlink at `cur` would fail `mkdir` with `EEXIST`.
          return false;
        } catch {
          // Path segment truly absent; walk up to nearest existing ancestor.
        }
        const parent = path.dirname(cur);
        if (!parent || parent === cur) return false;
        cur = parent;
        continue;
      }
      return false;
    }
    if (!st.isDirectory()) return false;
    // Reject 0555/0444 read-only directories even when tests run as uid 0 in containers.
    if ((st.mode & 0o222) === 0) return false;
    try {
      const mask =
        process.platform === 'win32'
          ? fs.constants.W_OK
          : fs.constants.W_OK | fs.constants.X_OK;
      fs.accessSync(cur, mask);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function extractPosixNpmPrefixFromBinaryPath(binOrScriptPath: string): string | null {
  const normalized = path.posix.normalize(binOrScriptPath.trim());
  if (!path.posix.isAbsolute(normalized)) return null;
  const libexecMatch = /^(.*)\/libexec\/lib\/node_modules\/npm\/bin\/[^/]+$/.exec(normalized);
  if (libexecMatch?.[1]) return libexecMatch[1];
  const libMatch = /^(.*)\/lib\/node_modules\/npm\/bin\/[^/]+$/.exec(normalized);
  if (libMatch?.[1]) return libMatch[1];
  const shareMatch = /^(.*)\/share\/(?:nodejs|npm)\/npm\/bin\/[^/]+$/.exec(normalized);
  if (shareMatch?.[1]) return shareMatch[1];
  const parentDir = path.posix.dirname(normalized);
  if (path.posix.basename(parentDir) === 'bin') {
    const root = path.posix.dirname(parentDir);
    return root && root !== '/' ? root : null;
  }
  return null;
}

function inferPosixNpmCandidatePrefixes(npmBin: string): string[] {
  const rawPaths = new Set<string>([npmBin]);
  try {
    rawPaths.add(fs.realpathSync(npmBin));
  } catch {
    // ignore missing realpath on simulated paths
  }
  const siblingNode = path.posix.join(path.posix.dirname(npmBin), 'node');
  try {
    if (fs.existsSync(siblingNode)) {
      rawPaths.add(siblingNode);
      rawPaths.add(fs.realpathSync(siblingNode));
    }
  } catch {
    // ignore inaccessible sibling node
  }

  const prefixes = new Set<string>();
  for (const p of rawPaths) {
    const extracted = extractPosixNpmPrefixFromBinaryPath(p);
    if (extracted && extracted !== '/') {
      prefixes.add(extracted);
    }
  }

  // Account for distro & Homebrew keg builtin `npmrc` prefix redirects.
  for (const prefix of [...prefixes]) {
    if (
      prefix === '/usr' ||
      prefix.startsWith('/usr/local/opt/') ||
      prefix.startsWith('/usr/local/Cellar/')
    ) {
      prefixes.add('/usr/local');
    } else if (
      prefix.startsWith('/opt/homebrew/opt/') ||
      prefix.startsWith('/opt/homebrew/Cellar/')
    ) {
      prefixes.add('/opt/homebrew');
    }
  }

  return [...prefixes];
}

function isPosixNpmPrefixWritable(
  prefixDir: string,
  npmPkg: string,
  shortCliBinName: string,
): boolean {
  const normalized = path.posix.normalize(prefixDir.trim());
  if (!path.posix.isAbsolute(normalized) || normalized === '/') return false;
  try {
    const rootStat = fs.statSync(normalized);
    if (!rootStat.isDirectory()) return false;
    // Never treat world-writable sticky temp dirs (`/tmp`, `/var/tmp`) as a valid global npm prefix.
    if ((rootStat.mode & 0o1000) !== 0) return false;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') return false;
  }

  const pkgSegments = npmPkg.split('/').filter(Boolean);
  const scopeSegment = npmPkg.startsWith('@') && pkgSegments.length >= 2 ? pkgSegments[0]! : null;
  const pkgDir = path.posix.join(normalized, 'lib', 'node_modules', ...pkgSegments);
  const requiredDirs = [
    normalized,
    path.posix.join(normalized, 'bin'),
    path.posix.join(normalized, 'lib'),
    path.posix.join(normalized, 'lib', 'node_modules'),
    ...(scopeSegment ? [path.posix.join(normalized, 'lib', 'node_modules', scopeSegment)] : []),
    pkgDir,
  ];
  for (const dir of requiredDirs) {
    if (!isWritableOrCreatableDir(dir)) return false;
  }

  try {
    const pkgJson = path.posix.join(pkgDir, 'package.json');
    const pkgJsonStat = fs.lstatSync(pkgJson);
    if ((pkgJsonStat.mode & 0o222) === 0) return false;
    fs.accessSync(pkgJson, fs.constants.W_OK);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code && code !== 'ENOENT') return false;
  }

  const binDir = path.posix.join(normalized, 'bin');
  const binTarget = path.posix.join(binDir, shortCliBinName);
  try {
    const targetLstat = fs.lstatSync(binTarget);
    const binStat = fs.statSync(binDir);
    if (
      (binStat.mode & 0o1000) !== 0 &&
      typeof process.getuid === 'function' &&
      targetLstat.uid !== process.getuid() &&
      binStat.uid !== process.getuid()
    ) {
      return false;
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code && code !== 'ENOENT') return false;
  }

  return true;
}

/**
 * Determines whether `npm install -g <npmPkg>` requires a user-writable `npm_config_prefix`
 * override (and `<prefix>/bin` PATH injection on POSIX, or `%APPDATA%\npm` on Windows).
 *
 * - POSIX (`darwin`/`linux`): official `nodejs.org` `.pkg` (`/usr/local/lib/node_modules`) and
 *   system Node (`/opt/node-*`, `/usr/local`, `/usr`) are owned by `root` and fail with `EACCES`
 *   (exit 243) under non-root desktop sessions. When the active/inferred prefix is not writable,
 *   automatically isolates global installs into `~/.npm-global` (`~/.npm-global/bin` is natively
 *   indexed by `resolvePosixStandardCliDirs`, Tauri sidecar PATH enrichment, and Seatbelt/bwrap).
 * - Windows (`win32`): native `npm` already defaults to user-writable `%APPDATA%\npm` with flat
 *   `.cmd`/`.ps1` shims directly in `<prefix>` (no `bin\` subdirectory), so POSIX `~/.local` /
 *   `~/.npm-global` structures are never injected on Windows. Only rescues if an explicit
 *   `NPM_CONFIG_PREFIX` points at an unwritable system directory (e.g. `C:\Program Files\nodejs`).
 */
export function resolveNpmGlobalInstallPrefixPlan(opts: {
  readonly npmBin: string;
  readonly npmPkg: string;
  readonly cliId: CanonicalCliCatalogId;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly includeSystemDirs?: boolean;
}): NpmGlobalInstallPrefixPlan {
  const { npmBin, npmPkg, cliId, env, platform, includeSystemDirs } = opts;
  const shortId = cliCatalogIdToShortId(cliId);

  if (platform === 'win32') {
    const configuredPrefix = readEnvVar(env, 'NPM_CONFIG_PREFIX', 'win32')?.trim() || '';
    const explicitAppData = readEnvVar(env, 'APPDATA', 'win32')?.trim() || '';
    const explicitUserProfile = readEnvVar(env, 'USERPROFILE', 'win32')?.trim() || '';
    const appData =
      explicitAppData ||
      (explicitUserProfile
        ? joinPathForHost(explicitUserProfile, 'AppData', 'Roaming')
        : includeSystemDirs !== false && process.platform === 'win32'
          ? path.win32.join(os.homedir(), 'AppData', 'Roaming')
          : '');
    const userWinNpmDir = appData ? joinPathForHost(appData, 'npm') : '';

    if (configuredPrefix) {
      const canProbeLocalFs =
        process.platform === 'win32' ||
        (!isWindowsDriveOrUncPath(configuredPrefix) && path.isAbsolute(configuredPrefix));
      if (canProbeLocalFs && !isWritableOrCreatableDir(configuredPrefix)) {
        if (userWinNpmDir) {
          return {
            npmConfigPrefix: userWinNpmDir,
            npmConfigCache: null,
            binDir: userWinNpmDir,
            ensureDirs: [userWinNpmDir],
          };
        }
      }
      return {
        npmConfigPrefix: null,
        npmConfigCache: null,
        binDir: configuredPrefix,
        ensureDirs: canProbeLocalFs ? [configuredPrefix] : [],
      };
    }

    return {
      npmConfigPrefix: null,
      npmConfigCache: null,
      binDir: null,
      ensureDirs: process.platform === 'win32' && userWinNpmDir ? [userWinNpmDir] : [],
    };
  }

  // POSIX (`darwin` / `linux` / etc.)
  const explicitHome = readEnvVar(env, 'HOME', platform)?.trim() || '';
  const posixHome =
    explicitHome ||
    (includeSystemDirs !== false && platform === process.platform ? os.homedir() : '');
  const userPrefix =
    posixHome && path.posix.isAbsolute(posixHome) ? path.posix.join(posixHome, '.npm-global') : '';
  const userBinDir = userPrefix ? path.posix.join(userPrefix, 'bin') : '';

  let fallbackCacheDir: string | null = null;
  const explicitCache = readEnvVar(env, 'NPM_CONFIG_CACHE', platform)?.trim() || '';
  if (!explicitCache && posixHome && userPrefix && (platform === process.platform || fs.existsSync(posixHome))) {
    const defaultCacheDir = path.posix.join(posixHome, '.npm');
    if (
      !isWritableOrCreatableDir(defaultCacheDir) ||
      !isWritableOrCreatableDir(path.posix.join(defaultCacheDir, '_cacache'))
    ) {
      fallbackCacheDir = path.posix.join(userPrefix, '.npm-cache');
    }
  }

  const configuredPrefix = readEnvVar(env, 'NPM_CONFIG_PREFIX', platform)?.trim() || '';
  if (configuredPrefix && path.posix.isAbsolute(configuredPrefix)) {
    const canProbeConfigured =
      platform === process.platform ||
      fs.existsSync(configuredPrefix) ||
      (posixHome !== '' && fs.existsSync(posixHome));
    const isKnownReadOnlySystemPrefix =
      configuredPrefix === '/' ||
      configuredPrefix === '/usr' ||
      configuredPrefix === '/usr/local' ||
      configuredPrefix.startsWith('/opt/');
    const configuredWritable = canProbeConfigured
      ? isPosixNpmPrefixWritable(configuredPrefix, npmPkg, shortId)
      : !isKnownReadOnlySystemPrefix;
    if (configuredWritable) {
      const configuredBin = path.posix.join(configuredPrefix, 'bin');
      return {
        npmConfigPrefix: configuredPrefix,
        npmConfigCache: fallbackCacheDir,
        binDir: configuredBin,
        ensureDirs: [
          configuredPrefix,
          configuredBin,
          path.posix.join(configuredPrefix, 'lib', 'node_modules'),
          ...(fallbackCacheDir ? [fallbackCacheDir] : []),
        ],
      };
    }
  } else if (!configuredPrefix) {
    const candidates = inferPosixNpmCandidatePrefixes(npmBin);
    const canProbeCandidates =
      candidates.length > 0 &&
      (platform === process.platform || candidates.some((cand) => fs.existsSync(cand)));
    const defaultWritable =
      canProbeCandidates &&
      candidates.every((cand) => isPosixNpmPrefixWritable(cand, npmPkg, shortId));
    if (defaultWritable) {
      return {
        npmConfigPrefix: null,
        npmConfigCache: fallbackCacheDir,
        binDir: null,
        ensureDirs: fallbackCacheDir ? [fallbackCacheDir] : [],
      };
    }
  }

  if (!userPrefix || !userBinDir) {
    return {
      npmConfigPrefix: null,
      npmConfigCache: fallbackCacheDir,
      binDir: null,
      ensureDirs: fallbackCacheDir ? [fallbackCacheDir] : [],
    };
  }

  return {
    npmConfigPrefix: userPrefix,
    npmConfigCache: fallbackCacheDir,
    binDir: userBinDir,
    ensureDirs: [
      userPrefix,
      userBinDir,
      path.posix.join(userPrefix, 'lib', 'node_modules'),
      ...(fallbackCacheDir ? [fallbackCacheDir] : []),
    ],
  };
}
