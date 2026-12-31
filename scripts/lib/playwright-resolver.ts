import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isPathWithinOrEqual, isProductionResourcePath } from '../../packages/platform/src/index.ts';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '../..');

// Playwright discovery searches explicit overrides, workspace/XDG/HOME caches,
// the OS account's standard cache (for isolated worker HOMEs), and standard
// shared system Playwright cache paths without any host- or user-specific paths.
export const DEFAULT_PLAYWRIGHT_MODULE_FALLBACKS = [] as const;
export const DEFAULT_BROWSER_CACHE_FALLBACKS: readonly string[] =
  process.platform === 'win32'
    ? []
    : ['/ms-playwright', '/var/cache/ms-playwright', '/opt/ms-playwright'];

export interface ChromiumResolution {
  browsersPath: string | null;
  executablePath: string | null;
  kind: 'headless-shell' | 'chromium' | 'explicit' | null;
  searched: string[];
}

export interface ConsoleDistResolution {
  dir: string | null;
  fallbackUsed: boolean;
  source: 'override' | 'env' | 'local' | 'main-worktree' | null;
}

export interface PlaywrightLoadResult {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  playwright: any;
  modulePath: string;
  chromium: ChromiumResolution;
}

export interface LaunchChromiumOptions {
  headless?: boolean;
  repoRoot?: string;
  modulePath?: string;
  browsersPath?: string;
  executablePath?: string;
  preferFullChromium?: boolean;
  args?: string[];
  env?: NodeJS.ProcessEnv;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * When executing inside a git worktree whose `.git` is a file pointing at the shared
 * `.git/worktrees/<name>`, resolve the main worktree root so prebuilt `apps/console/dist`
 * and shared `node_modules` can be discovered without mutating the worktree.
 */
export function resolveMainWorktreeRoot(repoRoot: string = REPO_ROOT): string | null {
  try {
    const dotGit = path.join(repoRoot, '.git');
    const st = fs.statSync(dotGit);
    if (!st.isFile()) return null;
    const raw = fs.readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(raw);
    if (!m) return null;
    const gitDir = path.resolve(repoRoot, m[1]!.trim());
    const commonDirFile = path.join(gitDir, 'commondir');
    const commonDir = fs.existsSync(commonDirFile)
      ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
      : path.resolve(gitDir, '../..');
    const mainRoot = path.dirname(commonDir);
    return mainRoot !== path.resolve(repoRoot) && fs.existsSync(mainRoot) ? mainRoot : null;
  } catch {
    return null;
  }
}

/**
 * Resolves `apps/console/dist` containing `index.html`, surfacing whether resolution fell
 * back to the main git worktree (NB5).
 */
export function resolveConsoleDistDirDetailed(
  repoRoot: string = REPO_ROOT,
  override?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): ConsoleDistResolution {
  const resolvedRepoRoot = path.resolve(repoRoot);
  const candidates: Array<{ dir: string; source: ConsoleDistResolution['source']; fallbackUsed: boolean }> = [];
  if (override?.trim()) {
    candidates.push({ dir: path.resolve(override.trim()), source: 'override', fallbackUsed: false });
  }
  const rawEnvDist = env.LEAF_CONSOLE_DIST_DIR?.trim();
  if (rawEnvDist && rawEnvDist.toLowerCase() !== 'none') {
    const resolvedEnvDist = path.resolve(rawEnvDist);
    // Reject ambient production LEAF_CONSOLE_DIST_DIR unless it resides inside
    // the target repoRoot itself or was passed via explicit CLI/API override.
    const isForeignProdDist =
      isProductionResourcePath(resolvedEnvDist, 'path') &&
      !isPathWithinOrEqual(resolvedEnvDist, resolvedRepoRoot);
    if (!isForeignProdDist) {
      candidates.push({ dir: resolvedEnvDist, source: 'env', fallbackUsed: false });
    }
  }
  candidates.push({ dir: path.resolve(resolvedRepoRoot, 'apps/console/dist'), source: 'local', fallbackUsed: false });
  const mainRoot = resolveMainWorktreeRoot(resolvedRepoRoot);
  if (mainRoot) {
    candidates.push({ dir: path.resolve(mainRoot, 'apps/console/dist'), source: 'main-worktree', fallbackUsed: true });
  }

  const seen = new Set<string>();
  for (const cand of candidates) {
    if (seen.has(cand.dir)) continue;
    seen.add(cand.dir);
    if (fs.existsSync(path.join(cand.dir, 'index.html'))) {
      return cand;
    }
  }
  return { dir: null, fallbackUsed: false, source: null };
}

export function resolveConsoleDistDir(
  repoRoot: string = REPO_ROOT,
  override?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return resolveConsoleDistDirDetailed(repoRoot, override, env).dir;
}

function parseRevisionNumber(dirName: string): number {
  const m = /-(\d+)$/.exec(dirName);
  return m ? Number.parseInt(m[1]!, 10) : 0;
}

function scanBrowserCacheDir(
  cacheDir: string,
  preferFullChromium: boolean,
): { executablePath: string; kind: 'headless-shell' | 'chromium' } | null {
  if (!cacheDir || !fs.existsSync(cacheDir)) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const dirs = entries
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => parseRevisionNumber(b) - parseRevisionNumber(a) || b.localeCompare(a));

  const headlessShellCandidates: string[] = [];
  const fullChromiumCandidates: string[] = [];

  for (const name of dirs) {
    const base = path.join(cacheDir, name);
    if (name.startsWith('chromium_headless_shell-')) {
      headlessShellCandidates.push(
        path.join(base, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        path.join(base, 'chrome-linux', 'headless_shell'),
        path.join(base, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
        path.join(base, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
        path.join(base, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
        path.join(base, 'chrome-win', 'headless_shell.exe'),
      );
    } else if (name.startsWith('chromium-')) {
      fullChromiumCandidates.push(
        path.join(base, 'chrome-linux64', 'chrome'),
        path.join(base, 'chrome-linux', 'chrome'),
        path.join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(base, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(base, 'chrome-win64', 'chrome.exe'),
        path.join(base, 'chrome-win', 'chrome.exe'),
      );
    }
  }

  const orderedGroups: Array<{ kind: 'headless-shell' | 'chromium'; paths: string[] }> = preferFullChromium
    ? [
        { kind: 'chromium', paths: fullChromiumCandidates },
        { kind: 'headless-shell', paths: headlessShellCandidates },
      ]
    : [
        { kind: 'headless-shell', paths: headlessShellCandidates },
        { kind: 'chromium', paths: fullChromiumCandidates },
      ];

  for (const group of orderedGroups) {
    for (const candidate of group.paths) {
      if (isExecutableFile(candidate)) {
        return { executablePath: candidate, kind: group.kind };
      }
    }
  }
  return null;
}

function cacheDirHasBundledFfmpeg(cacheDir: string): boolean {
  try {
    return fs.readdirSync(cacheDir).some((name) => name.startsWith('ffmpeg-'));
  } catch {
    return false;
  }
}

function resolvePasswdHomeDir(): string | null {
  try {
    const dir = os.userInfo().homedir?.trim();
    return dir || null;
  } catch {
    return null;
  }
}

/**
 * Discovers checkout-local, workspace-deliverable-parent, and XDG cache directories.
 * A caller that needs a browser outside these standard locations can set PLAYWRIGHT_BROWSERS_PATH.
 */
export function discoverWorkspaceBrowserCacheDirs(
  repoRoot: string = REPO_ROOT,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const dirs: string[] = [];
  const resolvedRepo = path.resolve(repoRoot);
  const mainRoot = resolveMainWorktreeRoot(resolvedRepo);
  for (const base of [resolvedRepo, mainRoot]) {
    if (!base) continue;
    dirs.push(path.resolve(base, '.cache', 'ms-playwright'));
  }
  const workDir = env.LEAF_WORK_DIR?.trim() || '';
  if (workDir) {
    dirs.push(path.resolve(workDir, '.cache', 'ms-playwright'));
  }
  const deliverablesDir = env.LEAF_DELIVERABLES_DIR?.trim() || env.DELIVERABLES_DIR?.trim() || '';
  if (deliverablesDir) {
    dirs.push(path.resolve(deliverablesDir, '../..', '.cache', 'ms-playwright'));
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  if (xdgCache) dirs.push(path.join(xdgCache, 'ms-playwright'));
  return [...new Set(dirs)];
}

/**
 * Resolves a usable local Chromium binary and Playwright browser cache from
 * PLAYWRIGHT_BROWSERS_PATH, XDG/HOME caches, workspace caches, OS account home
 * fallback (when worker HOME is isolated), and standard shared system caches.
 */
export function resolveChromiumExecutable(opts: {
  repoRoot?: string;
  browsersPath?: string;
  executablePath?: string;
  preferFullChromium?: boolean;
  env?: NodeJS.ProcessEnv;
  fallbackCacheDirs?: readonly string[];
  passwdHome?: string | null;
} = {}): ChromiumResolution {
  const env = opts.env ?? process.env;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const preferFull = opts.preferFullChromium === true;
  const searched: string[] = [];

  const homeDir = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  const xdgCache = env.XDG_CACHE_HOME?.trim() || '';
  const localAppData = env.LOCALAPPDATA?.trim() || '';
  const programData = process.platform === 'win32' ? env.ProgramData?.trim() || '' : '';
  const explicitBrowsersPath = opts.browsersPath?.trim() || env.PLAYWRIGHT_BROWSERS_PATH?.trim() || '';
  const passwdHome = opts.passwdHome !== undefined ? opts.passwdHome?.trim() || null : resolvePasswdHomeDir();
  const fallbackCacheDirs = opts.fallbackCacheDirs ?? DEFAULT_BROWSER_CACHE_FALLBACKS;
  const cacheDirs = [
    ...new Set(
      [
        explicitBrowsersPath,
        xdgCache ? path.join(xdgCache, 'ms-playwright') : null,
        path.join(homeDir, '.cache', 'ms-playwright'),
        path.join(homeDir, 'Library', 'Caches', 'ms-playwright'),
        localAppData ? path.join(localAppData, 'ms-playwright') : null,
        ...discoverWorkspaceBrowserCacheDirs(repoRoot, env),
        ...(passwdHome && passwdHome !== homeDir
          ? [
              path.join(passwdHome, '.cache', 'ms-playwright'),
              path.join(passwdHome, 'Library', 'Caches', 'ms-playwright'),
            ]
          : []),
        ...fallbackCacheDirs,
        programData ? path.join(programData, 'ms-playwright') : null,
      ].filter((p): p is string => Boolean(p)),
    ),
  ];

  const explicitExec = opts.executablePath?.trim() || env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() || '';
  if (explicitExec) {
    searched.push(explicitExec);
    if (isExecutableFile(explicitExec)) {
      const inferredBrowsersPath =
        explicitBrowsersPath ||
        cacheDirs.find((d) => fs.existsSync(d) && cacheDirHasBundledFfmpeg(d)) ||
        null;
      return {
        browsersPath: inferredBrowsersPath,
        executablePath: explicitExec,
        kind: 'explicit',
        searched,
      };
    }
  }

  let firstHit: ChromiumResolution | null = null;
  for (const dir of cacheDirs) {
    searched.push(dir);
    const hit = scanBrowserCacheDir(dir, preferFull);
    if (!hit) continue;
    const resolution: ChromiumResolution = {
      browsersPath: dir,
      executablePath: hit.executablePath,
      kind: hit.kind,
      searched,
    };
    if (explicitBrowsersPath && dir === explicitBrowsersPath) {
      return resolution;
    }
    if (cacheDirHasBundledFfmpeg(dir)) {
      return resolution;
    }
    if (!firstHit) {
      firstHit = resolution;
    }
  }
  if (firstHit) {
    return { ...firstHit, searched };
  }
  return { browsersPath: null, executablePath: null, kind: null, searched };
}

function probePlaywrightInNodeModules(nodeModulesDir: string): string[] {
  const found: string[] = [];
  if (!nodeModulesDir || !fs.existsSync(nodeModulesDir)) return found;
  for (const pkg of ['playwright', 'playwright-core']) {
    const esm = path.join(nodeModulesDir, pkg, 'index.mjs');
    const cjs = path.join(nodeModulesDir, pkg, 'index.js');
    if (fs.existsSync(esm)) found.push(esm);
    else if (fs.existsSync(cjs)) found.push(cjs);
  }
  return found;
}

function probePlaywrightFromPath(env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const binNames = process.platform === 'win32'
    ? ['playwright.cmd', 'playwright-cli.cmd', 'playwright.exe', 'playwright', 'playwright-cli']
    : ['playwright', 'playwright-cli'];

  for (const binName of binNames) {
    for (const dir of pathDirs) {
      const binPath = path.join(dir, binName);
      if (!fs.existsSync(binPath)) continue;
      let real = binPath;
      try { real = fs.realpathSync(binPath); } catch { /* keep binPath */ }
      let cur = path.dirname(real);
      for (let i = 0; i < 4; i += 1) {
        if (path.basename(cur) === 'node_modules') {
          found.push(...probePlaywrightInNodeModules(cur));
          break;
        }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      try {
        const stat = fs.statSync(real);
        if (stat.isFile() && stat.size < 4096) {
          const matches = fs.readFileSync(real, 'utf8').match(/(?:\/|[A-Za-z]:\\)[^\s'"]+[\\/]node_modules[\\/][^\s'"]+/g) ?? [];
          for (const ref of matches) {
            const idx = ref.search(/[\\/]node_modules[\\/]/);
            if (idx >= 0) found.push(...probePlaywrightInNodeModules(ref.slice(0, idx + '/node_modules'.length)));
          }
        }
      } catch { /* ignore unreadable wrapper */ }
    }
  }
  return found;
}

function probeGlobalNodeModules(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = [];
  if (env.NODE_PATH) {
    dirs.push(...env.NODE_PATH.split(path.delimiter).filter(Boolean));
  }
  try {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const globalRoot = execFileSync(npmBin, ['root', '-g'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
      timeout: 3000,
    }).trim();
    if (globalRoot) dirs.push(globalRoot);
  } catch {
    // ignore npm failure
  }
  return dirs.flatMap((d) => probePlaywrightInNodeModules(d));
}

let cachedSameUidTempModules: string[] | null = null;

function parseSemverTuple(rawVersion: string): [number, number, number] {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(rawVersion.trim());
  if (!m) return [0, 0, 0];
  return [Number(m[1]!), Number(m[2]!), Number(m[3]!)];
}

function compareSemverDesc(a: [number, number, number], b: [number, number, number]): number {
  return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
}

function isSameUidSafePathSegment(targetPath: string, myUid: number, myGid: number, expectDir: boolean): boolean {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) return false;
    if (expectDir ? !st.isDirectory() : !st.isFile()) return false;
    if (st.uid !== myUid) return false;
    // Reject world-writable paths and foreign-group-writable paths.
    if ((st.mode & 0o002) !== 0) return false;
    if ((st.mode & 0o020) !== 0 && st.gid !== myGid) return false;
    return true;
  } catch {
    return false;
  }
}

function probeSameUidTempPlaywrightModules(): string[] {
  if (cachedSameUidTempModules !== null) return cachedSameUidTempModules;
  if (process.platform === 'win32' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function') {
    cachedSameUidTempModules = [];
    return cachedSameUidTempModules;
  }
  const myUid = process.getuid();
  const myGid = process.getgid();
  const hits: Array<{ entryPath: string; version: [number, number, number] }> = [];
  const tmpRoot = '/tmp';
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tmpRoot, { withFileTypes: true });
  } catch {
    cachedSameUidTempModules = [];
    return cachedSameUidTempModules;
  }

  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const baseDir = path.join(tmpRoot, dirent.name);
    if (!isSameUidSafePathSegment(baseDir, myUid, myGid, true)) continue;

    for (const subPrefix of [[], ['browser'], ['pw']] as const) {
      let okPrefix = true;
      let curDir = baseDir;
      for (const seg of subPrefix) {
        curDir = path.join(curDir, seg);
        if (!isSameUidSafePathSegment(curDir, myUid, myGid, true)) {
          okPrefix = false;
          break;
        }
      }
      if (!okPrefix) continue;
      const nmDir = path.join(curDir, 'node_modules');
      if (!isSameUidSafePathSegment(nmDir, myUid, myGid, true)) continue;

      for (const pkg of ['playwright', 'playwright-core'] as const) {
        const pkgDir = path.join(nmDir, pkg);
        if (!isSameUidSafePathSegment(pkgDir, myUid, myGid, true)) continue;
        const pkgJson = path.join(pkgDir, 'package.json');
        if (!isSameUidSafePathSegment(pkgJson, myUid, myGid, false)) continue;
        const esm = path.join(pkgDir, 'index.mjs');
        const cjs = path.join(pkgDir, 'index.js');
        const entryPath = isSameUidSafePathSegment(esm, myUid, myGid, false)
          ? esm
          : isSameUidSafePathSegment(cjs, myUid, myGid, false)
            ? cjs
            : null;
        if (!entryPath) continue;
        let version: [number, number, number] = [0, 0, 0];
        try {
          const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf8')) as { version?: unknown };
          if (typeof parsed.version === 'string') {
            version = parseSemverTuple(parsed.version);
          }
        } catch {
          /* ignore malformed version */
        }
        hits.push({ entryPath, version });
      }
    }
  }

  hits.sort((a, b) => compareSemverDesc(a.version, b.version) || a.entryPath.localeCompare(b.entryPath));
  cachedSameUidTempModules = hits.map((h) => h.entryPath);
  return cachedSameUidTempModules;
}

export function listPlaywrightModuleCandidates(opts: {
  repoRoot?: string;
  modulePath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string[] {
  const env = opts.env ?? process.env;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const mainRoot = resolveMainWorktreeRoot(repoRoot);

  const localDirs = [
    path.join(repoRoot, 'node_modules'),
    path.join(repoRoot, 'apps', 'console', 'node_modules'),
    ...(mainRoot
      ? [
          path.join(mainRoot, 'node_modules'),
          path.join(mainRoot, 'apps', 'console', 'node_modules'),
        ]
      : []),
  ];

  const existingFallbacks = DEFAULT_PLAYWRIGHT_MODULE_FALLBACKS.filter((p) => fs.existsSync(p));
  const primaryDiskCandidates = [
    opts.modulePath?.trim(),
    env.PLAYWRIGHT_MODULE?.trim(),
    ...localDirs.flatMap((d) => probePlaywrightInNodeModules(d)),
    ...existingFallbacks,
    ...probeGlobalNodeModules(env),
    ...probePlaywrightFromPath(env),
  ].filter((v): v is string => Boolean(v));

  const hasExistingPrimaryOnDisk = primaryDiskCandidates.some((c) => path.isAbsolute(c) && fs.existsSync(c));
  const sameUidTempFallbacks = hasExistingPrimaryOnDisk ? [] : probeSameUidTempPlaywrightModules();

  return [
    ...new Set([
      ...primaryDiskCandidates,
      ...sameUidTempFallbacks,
      'playwright',
      'playwright-core',
    ]),
  ];
}

export function isLocalChromiumAvailable(opts: {
  repoRoot?: string;
  modulePath?: string;
  browsersPath?: string;
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): { available: boolean; reason: string; chromium: ChromiumResolution; moduleCandidate: string | null } {
  const chromium = resolveChromiumExecutable(opts);
  if (!chromium.executablePath) {
    return {
      available: false,
      reason: `No local Chromium executable found (searched: ${chromium.searched.join(', ')})`,
      chromium,
      moduleCandidate: null,
    };
  }
  const candidates = listPlaywrightModuleCandidates(opts).filter((c) => path.isAbsolute(c) && fs.existsSync(c));
  const moduleCandidate = candidates[0] ?? null;
  if (!moduleCandidate) {
    return {
      available: false,
      reason: 'No local Playwright module found on disk',
      chromium,
      moduleCandidate: null,
    };
  }
  return {
    available: true,
    reason: `chromium=${chromium.executablePath}, playwright=${moduleCandidate}`,
    chromium,
    moduleCandidate,
  };
}

export async function loadPlaywright(opts: {
  repoRoot?: string;
  modulePath?: string;
  browsersPath?: string;
  executablePath?: string;
  preferFullChromium?: boolean;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<PlaywrightLoadResult> {
  const env = opts.env ?? process.env;
  const chromium = resolveChromiumExecutable(opts);

  const candidates = listPlaywrightModuleCandidates({
    repoRoot: opts.repoRoot,
    modulePath: opts.modulePath,
    env,
  });

  const effectiveBrowsersPath =
    opts.browsersPath?.trim() ||
    env.PLAYWRIGHT_BROWSERS_PATH?.trim() ||
    chromium.browsersPath ||
    null;

  const errors: string[] = [];
  for (const candidate of candidates) {
    // Playwright's CJS bundle freezes its internal `registryDirectory` (used to locate
    // bundled `ffmpeg-*` for `recordVideo`) from `process.env.PLAYWRIGHT_BROWSERS_PATH`
    // at module evaluation time. Scope the env var strictly around `import()` and restore
    // `process.env` immediately in `finally` so global env is never mutated (NB1).
    const hadGlobalBrowsersEnv = Object.prototype.hasOwnProperty.call(process.env, 'PLAYWRIGHT_BROWSERS_PATH');
    const prevGlobalBrowsersEnv = process.env.PLAYWRIGHT_BROWSERS_PATH;
    const shouldInjectTempBrowsersEnv = !prevGlobalBrowsersEnv?.trim() && Boolean(effectiveBrowsersPath);
    if (shouldInjectTempBrowsersEnv && effectiveBrowsersPath) {
      process.env.PLAYWRIGHT_BROWSERS_PATH = effectiveBrowsersPath;
    }
    try {
      const spec = path.isAbsolute(candidate) ? pathToFileURL(candidate).href : candidate;
      const mod = await import(spec);
      const resolved = mod?.chromium ? mod : mod?.default?.chromium ? mod.default : null;
      if (resolved) {
        return { playwright: resolved, modulePath: candidate, chromium };
      }
    } catch (err) {
      errors.push(`${candidate}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (shouldInjectTempBrowsersEnv) {
        if (!hadGlobalBrowsersEnv) {
          delete process.env.PLAYWRIGHT_BROWSERS_PATH;
        } else if (prevGlobalBrowsersEnv !== undefined) {
          process.env.PLAYWRIGHT_BROWSERS_PATH = prevGlobalBrowsersEnv;
        }
      }
    }
  }

  throw new Error(`Unable to load Playwright chromium driver.\nTried:\n  - ${errors.join('\n  - ')}`);
}

/**
 * Safely closes a Playwright Browser instance with a bounded timeout, falling back
 * to SIGKILL on the browser child PID if graceful close hangs (B2).
 */
export async function closeBrowserWithTimeout(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  browser: any,
  timeoutMs = 4_000,
): Promise<void> {
  if (!browser) return;
  const proc = typeof browser.process === 'function' ? browser.process() : null;
  const pid = typeof proc?.pid === 'number' ? proc.pid : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (pid) {
            try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
          }
          resolve();
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function launchLocalChromium(opts: LaunchChromiumOptions = {}) {
  const headless = opts.headless ?? true;
  const baseEnv = opts.env ?? process.env;
  const loaded = await loadPlaywright({
    repoRoot: opts.repoRoot,
    modulePath: opts.modulePath,
    browsersPath: opts.browsersPath,
    executablePath: opts.executablePath,
    preferFullChromium: opts.preferFullChromium ?? !headless,
    env: baseEnv,
  });

  const launchArgs = [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    ...(opts.args ?? []),
  ];

  // Pass PLAYWRIGHT_BROWSERS_PATH + isolated 0700 ephemeral HOME/XDG dirs to browser launch env:
  // 1. Prevents `chrome_crashpad_handler: --database is required` SIGTRAP when `leaf-verify-dev.sh`
  //    drops UID from root to a non-root service user via `setpriv` while inheriting `HOME=/root` (EACCES).
  // 2. Enforces headless browser isolation so Chromium never touches any real `$HOME/.config`.
  const launchEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === 'string' && k !== 'LEAF_DELIVERABLES_DIR' && k !== 'DELIVERABLES_DIR') {
      launchEnv[k] = v;
    }
  }
  if (!launchEnv.PLAYWRIGHT_BROWSERS_PATH && loaded.chromium.browsersPath) {
    launchEnv.PLAYWRIGHT_BROWSERS_PATH = loaded.chromium.browsersPath;
  }

  const rawTmpBase = typeof baseEnv.TMPDIR === 'string' && baseEnv.TMPDIR.trim() ? baseEnv.TMPDIR.trim() : os.tmpdir();
  const isolatedHome = fs.mkdtempSync(path.join(rawTmpBase, 'leaf-chromium-home-'));
  fs.chmodSync(isolatedHome, 0o700);
  const isolatedConfig = path.join(isolatedHome, '.config');
  const isolatedCache = path.join(isolatedHome, '.cache');
  fs.mkdirSync(isolatedConfig, { recursive: true, mode: 0o700 });
  fs.mkdirSync(isolatedCache, { recursive: true, mode: 0o700 });
  launchEnv.HOME = isolatedHome;
  launchEnv.XDG_CONFIG_HOME = isolatedConfig;
  launchEnv.XDG_CACHE_HOME = isolatedCache;

  let cleanedUp = false;
  const cleanupIsolatedHome = () => {
    if (cleanedUp) return;
    try {
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup; transient errors (e.g. ENOTEMPTY on 'disconnected') retry on close/exit
    }
    if (!fs.existsSync(isolatedHome)) {
      cleanedUp = true;
      process.removeListener('exit', cleanupIsolatedHome);
    }
  };
  process.once('exit', cleanupIsolatedHome);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let browser: any;
  try {
    browser = await loaded.playwright.chromium.launch({
      headless,
      ...(loaded.chromium.executablePath ? { executablePath: loaded.chromium.executablePath } : {}),
      args: [...new Set(launchArgs)],
      env: launchEnv,
    });
  } catch (err) {
    cleanupIsolatedHome();
    if (!loaded.chromium.executablePath && err instanceof Error && loaded.chromium.searched.length > 0) {
      throw new Error(
        `${err.message} (no local Chromium found in: ${loaded.chromium.searched.join(', ')}; set PLAYWRIGHT_BROWSERS_PATH or install Playwright Chromium)`,
        { cause: err },
      );
    }
    throw err;
  }

  if (typeof browser?.on === 'function') {
    browser.on('disconnected', cleanupIsolatedHome);
  }
  if (typeof browser?.close === 'function') {
    const origClose = browser.close.bind(browser);
    browser.close = async (...closeArgs: unknown[]) => {
      try {
        return await origClose(...closeArgs);
      } finally {
        cleanupIsolatedHome();
      }
    };
  }

  return {
    browser,
    playwright: loaded.playwright,
    modulePath: loaded.modulePath,
    chromium: loaded.chromium,
  };
}
