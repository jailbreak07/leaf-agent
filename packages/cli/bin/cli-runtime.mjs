import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import nodeModule from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function isRealDir(dir) {
  return Boolean(dir && path.isAbsolute(dir) && fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
}

function isPrivateOwnedDir(dir) {
  if (!dir || !path.isAbsolute(dir)) return false;
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) return false;
  if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) return false;
  return true;
}

function ensurePrivateDir(dir) {
  if (!dir || !path.isAbsolute(dir)) return false;
  const existed = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (existed) return existed.isDirectory();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const created = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!created || !created.isDirectory()) return false;
  if (
    process.platform !== 'win32' &&
    (!process.getuid || created.uid === process.getuid()) &&
    (created.mode & 0o777) !== 0o700
  ) {
    fs.chmodSync(dir, 0o700);
  }
  return true;
}

function resolvePrivateCliCacheDir(env = process.env) {
  try {
    if (env.NODE_COMPILE_CACHE) {
      return isPrivateOwnedDir(env.NODE_COMPILE_CACHE) ? env.NODE_COMPILE_CACHE : null;
    }
    let parent = env.XDG_CACHE_HOME;
    if (parent) {
      if (!ensurePrivateDir(parent)) return null;
    } else {
      const home = env.HOME || (process.platform === 'win32' && env.USERPROFILE);
      if (isRealDir(home)) {
        try {
          const homeCache = path.join(home, '.cache');
          if (ensurePrivateDir(homeCache)) parent = homeCache;
        } catch {
          // Read-only HOME falls through to XDG_RUNTIME_DIR below.
        }
      }
      if (!isRealDir(parent)) parent = env.XDG_RUNTIME_DIR;
      if (!isRealDir(parent)) return null;
    }
    const dir = path.join(parent, 'leaf-v8-cache');
    if (!ensurePrivateDir(dir)) return null;
    return isPrivateOwnedDir(dir) ? dir : null;
  } catch {
    return null;
  }
}

// Match bin/ctx's private cache locations. Setting the env alone is too late
// for this process, so enable the cache before importing any application code.
export function enableCliCompileCache() {
  const env = process.env;
  if (env.NODE_COMPILE_CACHE || env.NODE_DISABLE_COMPILE_CACHE) return;
  // Node writes cold cache entries synchronously after JS exit handlers run.
  // A first Pi turn can leave thousands of files to create and rename on NTFS
  // after the inline stack has already checkpointed, inside the host's grace.
  if (process.platform === 'win32' && env.LEAF_SHUTDOWN_ON_STDIN_EOF === '1' && process.argv[2] === 'up') return;
  const dir = resolvePrivateCliCacheDir(env);
  if (!dir) return;
  try {
    const result = nodeModule.enableCompileCache(dir);
    if (result.status === nodeModule.constants.compileCacheStatus.ENABLED) env.NODE_COMPILE_CACHE = dir;
  } catch {
    // Read-only or inaccessible home directories must not prevent CLI startup.
  }
}

export function hashCtxInputs(root, inputs, { statsOnly = false } = {}) {
  const hash = createHash('sha256');
  for (const rel of inputs) {
    hash.update(rel + '\0');
    const file = path.join(root, rel);
    if (statsOnly) {
      // ctime also changes when an editor restores the original mtime.
      const { size, mtimeMs, ctimeMs } = fs.statSync(file);
      hash.update(`${size}:${mtimeMs}:${ctimeMs}`);
    } else {
      hash.update(fs.readFileSync(file));
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

function resolveFreshnessCacheFile(root, bundleDir) {
  const cacheDir = resolvePrivateCliCacheDir();
  if (!cacheDir) return null;
  let realRoot = root;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    realRoot = path.resolve(root);
  }
  const key = createHash('sha256')
    .update(realRoot)
    .update('\0')
    .update(path.resolve(bundleDir))
    .digest('hex')
    .slice(0, 32);
  return path.join(cacheDir, `ctx-fresh-${key}.json`);
}

function readFreshnessCache(cacheFile) {
  if (!cacheFile) return null;
  try {
    const st = fs.lstatSync(cacheFile, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return null;
    if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return parsed && parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

const inMemoryBundleFreshnessCache = new Map();

function writeFreshnessCache(cacheFile, ctxInputsSha256, ctxStatsSha256, fresh) {
  if (!cacheFile) return;
  const tmpFile = `${cacheFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    if (fs.lstatSync(cacheFile, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    fs.writeFileSync(
      tmpFile,
      `${JSON.stringify({ version: 1, ctxInputsSha256, ctxStatsSha256, fresh })}\n`,
      { mode: 0o600 },
    );
    if (process.platform !== 'win32') fs.chmodSync(tmpFile, 0o600);
    fs.renameSync(tmpFile, cacheFile);
  } catch {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // Ignore cleanup failure on read-only cache fs.
    }
  }
}

export function isBundleFresh(root, bundleDir) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(bundleDir, '.meta.json'), 'utf8'));
    if (meta.version !== 1) return false;
    // Release installs and managed worktrees can pin an immutable bundle. In that
    // mode avoid traversing every source input on each `ctx` subprocess startup.
    // The normal development path keeps the freshness checks below unchanged.
    if (process.env.LEAF_CTX_TRUST_BUNDLE === '1' && fs.existsSync(path.join(bundleDir, 'index.js'))) {
      return true;
    }
    // A worktree copy changes both HEAD and timestamps even for identical files.
    if ('ctxInputs' in meta || 'ctxInputsSha256' in meta) {
      const { ctxInputs, ctxStatsSha256, ctxInputsSha256 } = meta;
      if (!Array.isArray(ctxInputs) || !ctxInputs.includes('packages/cli/src/ctx/index.ts')) return false;
      if (typeof ctxInputsSha256 !== 'string' || !ctxInputsSha256) return false;
      const currentStatsSha256 = hashCtxInputs(root, ctxInputs, { statsOnly: true });
      if (ctxStatsSha256 && currentStatsSha256 === ctxStatsSha256) return true;
      const memKey = `${path.resolve(root)}\0${path.resolve(bundleDir)}`;
      const memCached = inMemoryBundleFreshnessCache.get(memKey);
      if (
        memCached &&
        memCached.ctxInputsSha256 === ctxInputsSha256 &&
        memCached.ctxStatsSha256 === currentStatsSha256
      ) {
        return memCached.fresh;
      }
      const cacheFile = resolveFreshnessCacheFile(root, bundleDir);
      const cached = readFreshnessCache(cacheFile);
      if (
        cached &&
        cached.ctxInputsSha256 === ctxInputsSha256 &&
        cached.ctxStatsSha256 === currentStatsSha256
      ) {
        const fresh = cached.fresh !== false;
        inMemoryBundleFreshnessCache.set(memKey, {
          ctxInputsSha256,
          ctxStatsSha256: currentStatsSha256,
          fresh,
        });
        return fresh;
      }
      const contentMatch = hashCtxInputs(root, ctxInputs) === ctxInputsSha256;
      inMemoryBundleFreshnessCache.set(memKey, {
        ctxInputsSha256,
        ctxStatsSha256: currentStatsSha256,
        fresh: contentMatch,
      });
      writeFreshnessCache(cacheFile, ctxInputsSha256, currentStatsSha256, contentMatch);
      return contentMatch;
    }
    // Bundles built before the esbuild input list used a package-wide digest.
    const matches = (glob, sha) => {
      const files = fs.globSync(glob, { cwd: root }).filter(file => !file.endsWith('.d.ts')).map(file => file.replaceAll(path.sep, '/')).sort();
      return hashCtxInputs(root, files) === sha;
    };
    // node was tracked separately, but also contributes to lazy commands.
    const node = meta.packagesManifest?.node;
    return (!node || matches('packages/node/src/**/*.ts', node.sha256)) &&
      matches('packages/{cli,store,kernel,execd,harness,platform}/{package.json,src/**/*.ts}', meta.sourceSha256);
  } catch {
    return false;
  }
}

function walkTreeFiles(dir, excludeTopDirs = null, out = [], visited = new Set(), isRoot = true) {
  if (!fs.existsSync(dir)) return out;
  let realDir;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return out;
  }
  if (visited.has(realDir)) return out;
  visited.add(realDir);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (isRoot && excludeTopDirs?.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) walkTreeFiles(full, null, out, visited, false);
    else if (stat.isFile()) out.push(full);
  }
  return out;
}

function sourceToDistRelative(relative) {
  if (/\.tsx?$/.test(relative)) return relative.replace(/\.tsx?$/, '.js');
  if (/\.mts$/.test(relative)) return relative.replace(/\.mts$/, '.mjs');
  if (/\.cts$/.test(relative)) return relative.replace(/\.cts$/, '.cjs');
  return relative;
}

function isRuntimeSourceFile(file) {
  return !file.endsWith('.d.ts') && /\.(?:ts|tsx|mts|cts|js|mjs|cjs|json)$/.test(file);
}

function isBuildMetadataFile(file) {
  const base = path.basename(file);
  return base === '.meta.json' || (base.startsWith('.') && base.endsWith('meta.json'));
}

function isRuntimeDistFile(file) {
  return !isBuildMetadataFile(file) && /\.(?:js|mjs|cjs|json)$/.test(file);
}

const CLI_DIST_EXCLUDED_TOP_DIRS = new Set(['ctx-bundle']);

function readGitHeadFast(root) {
  try {
    const sha = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1' },
    }).stdout?.trim();
    if (!sha) return null;
    return sha;
  } catch {
    return null;
  }
}

function isGitSourceTreeCleanFast(root) {
  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1' };
  try {
    const status = spawnSync('git', ['status', '--porcelain=v1', '--untracked-files=all', '--', 'packages'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: gitEnv,
    });
    return status.status === 0 && !String(status.stdout ?? '').trim();
  } catch {
    return false;
  }
}

function isCodeSplitDistFreshFast(root, packagesDir, packageEntries, buildMeta) {
  if (!buildMeta?.gitHead || !Number.isFinite(buildMeta.builtAtMs)) return false;
  const builtHead = String(buildMeta.gitHead).includes(':')
    ? String(buildMeta.gitHead).slice(String(buildMeta.gitHead).lastIndexOf(':') + 1)
    : String(buildMeta.gitHead);
  if (readGitHeadFast(root) !== builtHead || !isGitSourceTreeCleanFast(root)) return false;
  try {
    // Git clean + matching HEAD proves the source tree is unchanged since the build. Verify the
    // stamp and the primary CLI output, then trust the build's output manifest without walking all
    // 600+ source/dist files on every invocation. Missing outputs naturally fall through.
    const metaStat = fs.statSync(path.join(packagesDir, 'cli', 'dist', '.build-meta.json'));
    if (metaStat.mtimeMs < buildMeta.builtAtMs) return false;
    const cliEntry = fs.statSync(path.join(packagesDir, 'cli', 'dist', 'leaf.js'), { throwIfNoEntry: false });
    if (!cliEntry?.isFile() || cliEntry.size === 0) return false;
    for (const packageEntry of packageEntries) {
      if (!packageEntry.isDirectory() || packageEntry.name.startsWith('.')) continue;
      const srcDir = fs.statSync(path.join(packagesDir, packageEntry.name, 'src'), { throwIfNoEntry: false });
      const distDir = fs.statSync(path.join(packagesDir, packageEntry.name, 'dist'), { throwIfNoEntry: false });
      if (srcDir?.isDirectory() && !distDir?.isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isCodeSplitDistFresh(root, packagesDir, packageEntries, buildMeta) {
  if (
    !buildMeta ||
    buildMeta.version !== 2 ||
    buildMeta.mode !== 'esbuild-split' ||
    !buildMeta.outputs ||
    typeof buildMeta.outputs !== 'object' ||
    !buildMeta.packages ||
    typeof buildMeta.packages !== 'object'
  ) {
    return false;
  }

  let sawSource = false;
  let maxSourceMtimeMs = 0;
  let maxSourceCtimeMs = 0;
  const expectedOutAbs = new Set();

  for (const [relOut, rec] of Object.entries(buildMeta.outputs)) {
    const absOut = path.join(root, ...relOut.split('/'));
    expectedOutAbs.add(path.resolve(absOut));
    const st = fs.statSync(absOut, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0 || st.size !== rec.size) return false;
  }

  const inputFiles = [];
  for (const packageEntry of packageEntries) {
    if (!packageEntry.isDirectory() || packageEntry.name.startsWith('.')) continue;
    const pkg = packageEntry.name;
    const pkgDir = path.join(packagesDir, pkg);
    const srcDir = path.join(pkgDir, 'src');
    const distDir = path.join(pkgDir, 'dist');
    const sourceFiles = walkTreeFiles(srcDir).filter((file) => isRuntimeSourceFile(file));
    const excludeTopDirs = pkg === 'cli' ? CLI_DIST_EXCLUDED_TOP_DIRS : null;
    const distFiles = walkTreeFiles(distDir, excludeTopDirs).filter((file) => isRuntimeDistFile(file));
    if (sourceFiles.length === 0) {
      if (distFiles.length > 0) return false;
      continue;
    }
    sawSource = true;
    if (!(pkg in buildMeta.packages)) return false;
    for (const sourceFile of sourceFiles) {
      if (fs.lstatSync(sourceFile).isSymbolicLink()) return false;
      const st = fs.statSync(sourceFile);
      if (st.mtimeMs > maxSourceMtimeMs) maxSourceMtimeMs = st.mtimeMs;
      if (st.ctimeMs > maxSourceCtimeMs) maxSourceCtimeMs = st.ctimeMs;
      if (sourceFile.endsWith('.ts')) inputFiles.push(sourceFile);
    }
    for (const extraName of ['package.json', 'leaf-plugin.json']) {
      const extraPath = path.join(pkgDir, extraName);
      const st = fs.statSync(extraPath, { throwIfNoEntry: false });
      if (st?.isFile()) {
        if (st.mtimeMs > maxSourceMtimeMs) maxSourceMtimeMs = st.mtimeMs;
        if (st.ctimeMs > maxSourceCtimeMs) maxSourceCtimeMs = st.ctimeMs;
        inputFiles.push(extraPath);
      }
    }
    for (const distFile of distFiles) {
      if (!expectedOutAbs.has(path.resolve(distFile))) return false;
    }
  }

  if (!sawSource) return false;
  const cliRuntimePath = path.join(packagesDir, 'cli', 'bin', 'cli-runtime.mjs');
  const cliRuntimeStat = fs.statSync(cliRuntimePath, { throwIfNoEntry: false });
  if (cliRuntimeStat?.isFile()) {
    if (cliRuntimeStat.mtimeMs > maxSourceMtimeMs) maxSourceMtimeMs = cliRuntimeStat.mtimeMs;
    if (cliRuntimeStat.ctimeMs > maxSourceCtimeMs) maxSourceCtimeMs = cliRuntimeStat.ctimeMs;
    inputFiles.push(cliRuntimePath);
  }

  for (const relOut of Object.keys(buildMeta.outputs)) {
    const absOut = path.join(root, ...relOut.split('/'));
    const outStat = fs.statSync(absOut);
    if (maxSourceMtimeMs >= outStat.mtimeMs || maxSourceCtimeMs > outStat.ctimeMs) {
      return false;
    }
  }

  inputFiles.sort((a, b) => {
    const ra = path.relative(root, a).replaceAll(path.sep, '/');
    const rb = path.relative(root, b).replaceAll(path.sep, '/');
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
  const statsHash = createHash('sha256');
  for (const filePath of inputFiles) {
    const rel = path.relative(root, filePath).replaceAll(path.sep, '/');
    const st = fs.statSync(filePath);
    statsHash.update(`${rel}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
  }
  if (statsHash.digest('hex') === buildMeta.sourceStatsSha256) return true;

  // Fallback for timestamp/CoW shifts: verify exact source content SHA-256.
  const contentHash = createHash('sha256');
  for (const filePath of inputFiles) {
    const rel = path.relative(root, filePath).replaceAll(path.sep, '/');
    contentHash.update(`${rel}\0`);
    contentHash.update(fs.readFileSync(filePath));
    contentHash.update('\0');
  }
  return contentHash.digest('hex') === buildMeta.sourceSha256;
}

/**
 * Check the build:dist freshness contract before selecting a compiled CLI entrypoint.
 * Supports both code-split esbuild builds (`.build-meta.json`) and legacy 1:1 layouts
 * (used by isolated unit tests). Immutable package installs skip this scan because
 * source files are absent and the caller already requires the dist entry to exist.
 */
export function isDistTreeFresh(root) {
  try {
    const packagesDir = path.join(root, 'packages');
    const packageEntries = fs.readdirSync(packagesDir, { withFileTypes: true });
    const buildMetaPath = path.join(packagesDir, 'cli', 'dist', '.build-meta.json');
    if (fs.statSync(buildMetaPath, { throwIfNoEntry: false })?.isFile()) {
      const buildMeta = JSON.parse(fs.readFileSync(buildMetaPath, 'utf8'));
      if (isCodeSplitDistFreshFast(root, packagesDir, packageEntries, buildMeta)) return true;
      return isCodeSplitDistFresh(root, packagesDir, packageEntries, buildMeta);
    }
    let sawSource = false;
    for (const packageEntry of packageEntries) {
      if (!packageEntry.isDirectory() || packageEntry.name.startsWith('.')) continue;
      const srcDir = path.join(packagesDir, packageEntry.name, 'src');
      const distDir = path.join(packagesDir, packageEntry.name, 'dist');
      const sourceFiles = walkTreeFiles(srcDir).filter((file) =>
        isRuntimeSourceFile(file),
      );
      const excludeTopDirs = packageEntry.name === 'cli' ? CLI_DIST_EXCLUDED_TOP_DIRS : null;
      const distFiles = walkTreeFiles(distDir, excludeTopDirs).filter((file) => isRuntimeDistFile(file));
      if (sourceFiles.length === 0) {
        if (distFiles.length > 0) return false;
        continue;
      }
      sawSource = true;
      const expectedDist = new Set();
      for (const sourceFile of sourceFiles) {
        if (fs.lstatSync(sourceFile).isSymbolicLink()) return false;
        const relativeDist = sourceToDistRelative(path.relative(srcDir, sourceFile));
        expectedDist.add(path.resolve(distDir, relativeDist));
        const distFile = path.join(distDir, relativeDist);
        const sourceStat = fs.statSync(sourceFile);
        const distStat = fs.statSync(distFile, { throwIfNoEntry: false });
        if (
          !distStat?.isFile() ||
          distStat.size === 0 ||
          sourceStat.mtimeMs >= distStat.mtimeMs ||
          sourceStat.ctimeMs > distStat.ctimeMs
        ) {
          return false;
        }
      }
      for (const distFile of distFiles) {
        if (!expectedDist.has(path.resolve(distFile))) return false;
      }
    }
    return sawSource;
  } catch {
    return false;
  }
}

const LEAF_SOURCE_CONDITION = '@leaf/source';
const LEAF_SOURCE_REEXEC_ENV = 'LEAF_CLI_SOURCE_REEXEC';

export function hasLeafSourceCondition(execArgv = process.execArgv) {
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = execArgv[i];
    if (arg === `--conditions=${LEAF_SOURCE_CONDITION}` || arg === `-C=${LEAF_SOURCE_CONDITION}`) return true;
    if ((arg === '--conditions' || arg === '-C') && execArgv[i + 1] === LEAF_SOURCE_CONDITION) return true;
  }
  return false;
}

function mergeLoadGraphReportAfterExit(childModules) {
  const reportPath = process.env.LEAF_LOAD_GRAPH_REPORT;
  if (!reportPath) return;
  const childSet = new Set(Array.isArray(childModules) ? childModules : []);
  process.on('exit', () => {
    try {
      const parentModules = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      const merged = new Set(Array.isArray(parentModules) ? parentModules : []);
      for (const modulePath of childSet) merged.add(modulePath);
      fs.writeFileSync(reportPath, JSON.stringify([...merged].sort()), 'utf8');
    } catch {
      // The preload owns the initial report. A missing or malformed report must not
      // prevent the CLI from preserving the child's exit status.
    }
  });
}

const FORWARDED_REEXEC_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
const SIGNAL_EXIT_CODES = { SIGTERM: 15, SIGINT: 2, SIGHUP: 1 };

export async function reexecWithSourceConditionIfNeeded(entry) {
  if (
    !entry?.endsWith('.ts') ||
    hasLeafSourceCondition() ||
    process.env[LEAF_SOURCE_REEXEC_ENV] === '1' ||
    !process.argv[1]
  ) {
    return null;
  }
  const child = spawn(
    process.execPath,
    [`--conditions=${LEAF_SOURCE_CONDITION}`, ...process.execArgv, ...process.argv.slice(1)],
    {
      stdio: 'inherit',
      env: { ...process.env, [LEAF_SOURCE_REEXEC_ENV]: '1' },
    },
  );
  const forwardSignal = (signal) => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    } catch {
      // The child may have exited between the state check and kill().
    }
  };
  for (const signal of FORWARDED_REEXEC_SIGNALS) process.on(signal, forwardSignal);
  try {
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    if (process.env.LEAF_LOAD_GRAPH_REPORT) {
      let childModules = [];
      try {
        childModules = JSON.parse(fs.readFileSync(process.env.LEAF_LOAD_GRAPH_REPORT, 'utf8'));
      } catch {
        // The child may have exited before its preload could write a report.
      }
      mergeLoadGraphReportAfterExit(childModules);
    }
    if (result.code !== null) return result.code;
    return 128 + (SIGNAL_EXIT_CODES[result.signal] ?? 1);
  } finally {
    for (const signal of FORWARDED_REEXEC_SIGNALS) process.removeListener(signal, forwardSignal);
  }
}

export async function runCtx(root, argv, options) {
  const cli = path.join(root, 'packages', 'cli');
  const src = path.join(cli, 'src', 'ctx', 'index.ts');
  const dist = path.join(cli, 'dist', 'ctx', 'index.js');
  const bundle = path.join(cli, 'dist', 'ctx-bundle', 'index.js');
  const installed = root.split(path.sep).includes('node_modules') || !fs.existsSync(src);
  const forceSrc = ['1', 'true'].includes(process.env.LEAF_CTX_USE_SRC) && fs.existsSync(src);
  let entry = src;
  if (!forceSrc && fs.existsSync(bundle)) {
    if (installed || !fs.existsSync(path.join(root, '.git')) || isBundleFresh(root, path.dirname(bundle))) {
      entry = bundle;
    }
  } else if (!forceSrc && installed && fs.existsSync(dist)) {
    entry = dist;
  }
  if (!fs.existsSync(entry)) {
    process.stderr.write(`ctx: entrypoint not found at ${entry}\n`);
    return 1;
  }
  const reexecCode = await reexecWithSourceConditionIfNeeded(entry);
  if (reexecCode !== null) return reexecCode;
  const { runCtxCli } = await import(pathToFileURL(entry).href);
  try {
    return await runCtxCli(argv, process.env, process.cwd(), options);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`ctx error: ${msg}\n`);
    return 1;
  }
}
