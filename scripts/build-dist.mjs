#!/usr/bin/env node
// Unified single-pass code-split esbuild builder for packages/*/dist and standalone ctx-bundle.
// Replaces per-file unminified TypeScript stripping with tree-shaken, minified ESM chunks
// shared across all workspace package exports and CLI/worker entrypoints.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { hashCtxInputs } from '../packages/cli/bin/cli-runtime.mjs';

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SELF_SCRIPT_PATH), '..');
const RACY_FS_WINDOW_MS = 50;
const BUILD_META_FILENAME = '.build-meta.json';
const BUILD_META_VERSION = 2;
const CHECK_CACHE_VERSION = 2;
const REBUILD_HINT = 'Run `npm run build:dist` (or `npm run build`).';

let cachedBuildScriptSha256 = null;

export const CTX_BUNDLE_WATCH_PACKAGES = [
  'cli',
  'store',
  'kernel',
  'execd',
  'harness',
  'platform',
];

const DEFAULT_EXTERNAL_DEPS = [
  'node:*',
  '@botiverse/oar',
  '@earendil-works/pi-ai',
  '@imagemagick/magick-wasm',
  '@jsquash/webp',
  '@silvia-odwyer/photon-node',
  'undici',
];

// Runtime CLI, worker, and hook entrypoints that are spawned or dynamically loaded by path
// outside of packages/*/package.json exports.
const EXTRA_RUNTIME_ENTRYPOINTS = [
  ['cli/dist/index', 'packages/cli/src/index.ts'],
  ['cli/dist/leaf', 'packages/cli/src/leaf.ts'],
  ['cli/dist/local-inline-probe', 'packages/cli/src/local-inline-probe.ts'],
  ['cli/dist/ctx/index', 'packages/cli/src/ctx/index.ts'],
  ['cli/dist/runner-daemon', 'packages/cli/src/runner-daemon.ts'],
  ['cli/dist/supervisor', 'packages/cli/src/supervisor.ts'],
  ['cli/dist/node-daemon', 'packages/cli/src/node-daemon.ts'],
  ['execd/dist/sandbox/seatbelt-oar-wrapper', 'packages/execd/src/sandbox/seatbelt-oar-wrapper.ts'],
  ['kernel/dist/protocol/handlers/system-diagnostics-worker', 'packages/kernel/src/protocol/handlers/system-diagnostics-worker.ts'],
  ['kernel/dist/protocol/handlers/sql-read-worker', 'packages/kernel/src/protocol/handlers/sql-read-worker.ts'],
  ['node/dist/remote-cas/prep-worker', 'packages/node/src/remote-cas/prep-worker.ts'],
  ['harness/dist/spawner/agy-ctx-body-hook', 'packages/harness/src/spawner/agy-ctx-body-hook.ts'],
  ['harness/dist/oar/envelope-launcher', 'packages/harness/src/oar/envelope-launcher.ts'],
  ['harness/dist/oar/external-bridge', 'packages/harness/src/oar/external-bridge.ts'],
  ['platform/dist/screen-image-worker', 'packages/platform/src/screen-image-worker.ts'],
  ['store/dist/export-worker', 'packages/store/src/export-worker.ts'],
  ['store/dist/gateway-search/search-worker', 'packages/store/src/gateway-search/search-worker.ts'],
  ['runner/dist/pi-core/pi-ai-loader', 'packages/runner/src/pi-core/pi-ai-loader.ts'],
];

const BARREL_FILE_RE =
  /packages[\/\\](platform|store|kernel|execd|harness|node)[\/\\](?:dist|src)[\/\\]index\.(?:js|ts)$/;

const SPECIFIER_BLOCK_PATTERN = String.raw`(?:[^}'"]|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*`;

const BARREL_EXPORT_RE = new RegExp(
  String.raw`(?:^|\n)[ \t]*export\s*\{(${SPECIFIER_BLOCK_PATTERN})\}\s*from\s*['"](\.[^'"]+)['"]`,
  'g',
);

const CROSS_PKG_BARREL_IMPORT_RE = new RegExp(
  String.raw`(^|\n)([ \t]*)(import|export)\s*\{(${SPECIFIER_BLOCK_PATTERN})\}\s*from\s*['"](\.\.\/[^'"]*\/(platform|store|kernel|execd|harness|node)\/(?:dist|src)\/index\.(?:js|ts))['"]\s*;?`,
  'g',
);

export function stripJsComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\r\n]*/g, '');
}

export function parseBarrelExports(barrelPath, barrelCache = new Map()) {
  const cached = barrelCache.get(barrelPath);
  if (cached) return cached;
  const map = new Map();
  const src = fs.readFileSync(barrelPath, 'utf8');
  const dir = path.dirname(barrelPath);
  BARREL_EXPORT_RE.lastIndex = 0;
  let m;
  while ((m = BARREL_EXPORT_RE.exec(src)) !== null) {
    const targetFile = path.resolve(dir, m[2]);
    const cleanSpecs = stripJsComments(m[1]);
    for (const rawItem of cleanSpecs.split(',')) {
      const item = rawItem.trim();
      if (!item) continue;
      const parts = item.split(/\s+as\s+/);
      const orig = parts[0].trim();
      const exported = (parts[1] ?? parts[0]).trim();
      if (orig && exported) {
        map.set(exported, { targetFile, orig });
      }
    }
  }
  barrelCache.set(barrelPath, map);
  return map;
}

export function unwrapBarrelImportsInSource(src, filePath, barrelCache = new Map()) {
  const dir = path.dirname(filePath);
  CROSS_PKG_BARREL_IMPORT_RE.lastIndex = 0;
  return src.replace(
    CROSS_PKG_BARREL_IMPORT_RE,
    (full, leadNl, indent, keyword, specList, relBarrel) => {
      const barrelAbs = path.resolve(dir, relBarrel);
      if (!fs.existsSync(barrelAbs)) return full;
      const bmap = parseBarrelExports(barrelAbs, barrelCache);
      const byTarget = new Map();
      const remaining = [];
      const cleanSpecs = stripJsComments(specList);
      for (const rawItem of cleanSpecs.split(',')) {
        const item = rawItem.trim();
        if (!item) continue;
        const parts = item.split(/\s+as\s+/);
        const imported = parts[0].trim();
        const local = (parts[1] ?? parts[0]).trim();
        let resolved = bmap.get(imported);
        let hops = 0;
        while (
          resolved &&
          hops < 4 &&
          BARREL_FILE_RE.test(resolved.targetFile) &&
          fs.existsSync(resolved.targetFile)
        ) {
          const next = parseBarrelExports(resolved.targetFile, barrelCache).get(resolved.orig);
          if (!next) break;
          resolved = next;
          hops += 1;
        }
        if (resolved) {
          const list = byTarget.get(resolved.targetFile) ?? [];
          list.push(resolved.orig === local ? local : `${resolved.orig} as ${local}`);
          byTarget.set(resolved.targetFile, list);
        } else {
          remaining.push(item);
        }
      }
      const lines = [];
      for (const [targetAbs, items] of byTarget) {
        let rel = path.relative(dir, targetAbs).replaceAll(path.sep, '/');
        if (!rel.startsWith('.')) rel = `./${rel}`;
        lines.push(`${indent}${keyword} { ${items.join(', ')} } from ${JSON.stringify(rel)};`);
      }
      if (remaining.length > 0) {
        lines.push(`${indent}${keyword} { ${remaining.join(', ')} } from ${JSON.stringify(relBarrel)};`);
      }
      if (lines.length === 0) return `${leadNl}`;
      return `${leadNl}${lines.join('\n')}`;
    },
  );
}

export function readGitHeadSnapshot(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const st = fs.statSync(dotGit);
    let gitDir;
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (!m) return null;
      gitDir = path.resolve(repoRoot, m[1].trim());
    } else {
      return null;
    }
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (!headRaw.startsWith('ref:')) return headRaw;
    const refName = headRaw.slice(4).trim();
    let commonDir = gitDir;
    try {
      const commonRel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
      if (commonRel) commonDir = path.resolve(gitDir, commonRel);
    } catch {
      // Regular git repo (not a linked worktree)
    }
    for (const base of [gitDir, commonDir]) {
      try {
        const sha = fs.readFileSync(path.join(base, refName), 'utf8').trim();
        if (sha) return `${refName}:${sha}`;
      } catch {
        // Ref may be packed
      }
    }
    return headRaw;
  } catch {
    return null;
  }
}

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixRel(root, fullPath) {
  return path.relative(root, fullPath).replaceAll(path.sep, '/');
}

function safeRealpath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function walkTsSorted(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsSorted(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

export function walkJsSorted(dir, excludeTopDirs = null, out = []) {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (excludeTopDirs && excludeTopDirs.has(entry.name)) continue;
      walkJsSorted(path.join(dir, entry.name), null, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function readFileCached(filePath, contentCache) {
  if (contentCache) {
    const cached = contentCache.get(filePath);
    if (cached !== undefined) return cached;
    const buf = fs.readFileSync(filePath);
    contentCache.set(filePath, buf);
    return buf;
  }
  return fs.readFileSync(filePath);
}

function statCached(filePath, statCache) {
  if (statCache) {
    const cached = statCache.get(filePath);
    if (cached !== undefined) return cached;
    const st = fs.statSync(filePath);
    statCache.set(filePath, st);
    return st;
  }
  return fs.statSync(filePath);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getBuildScriptSha256() {
  if (cachedBuildScriptSha256) return cachedBuildScriptSha256;
  cachedBuildScriptSha256 = sha256Buffer(fs.readFileSync(SELF_SCRIPT_PATH));
  return cachedBuildScriptSha256;
}

function isBuildMetadataFilename(name) {
  return name === '.meta.json' || (name.startsWith('.') && name.endsWith('meta.json'));
}

function isRacySourceStat(st, refMtimeMs, refCtimeMs) {
  if (!st) return true;
  if (st.ctimeMs >= refCtimeMs - RACY_FS_WINDOW_MS) return true;
  if (Math.abs(st.mtimeMs - refMtimeMs) <= RACY_FS_WINDOW_MS) return true;
  return false;
}

function writeJsonAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
}

function computePackageSourceEntry(repoRoot, tsFiles, contentCache = null) {
  const hash = crypto.createHash('sha256');
  let sumSize = 0;
  for (const filePath of tsFiles) {
    const content = readFileCached(filePath, contentCache);
    sumSize += content.length;
    hash.update(`${toPosixRel(repoRoot, filePath)}\0`);
    hash.update(content);
    hash.update('\0');
  }
  return {
    fileCount: tsFiles.length,
    sumSize,
    sha256: hash.digest('hex'),
  };
}

function computePackageStatsDigest(repoRoot, tsFiles, statCache = new Map()) {
  const hash = crypto.createHash('sha256');
  let maxMtimeMs = 0;
  let maxCtimeMs = 0;
  for (const filePath of tsFiles) {
    const st = statCached(filePath, statCache);
    if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
    if (st.ctimeMs > maxCtimeMs) maxCtimeMs = st.ctimeMs;
    hash.update(`${toPosixRel(repoRoot, filePath)}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
  }
  return { statsSha256: hash.digest('hex'), maxMtimeMs, maxCtimeMs };
}

export function computePackagesSourceManifest(repoRoot, options = {}) {
  const packagesDir = path.join(repoRoot, 'packages');
  const manifest = {};
  const contentCache = options?.contentCache ?? null;
  const tsFilesByPkg = options?.tsFilesByPkg ?? null;
  if (tsFilesByPkg) {
    const pkgNames = (tsFilesByPkg instanceof Map ? [...tsFilesByPkg.keys()] : Object.keys(tsFilesByPkg)).sort(
      compareAscii,
    );
    for (const pkg of pkgNames) {
      const tsFiles = tsFilesByPkg instanceof Map ? tsFilesByPkg.get(pkg) : tsFilesByPkg[pkg];
      if (!tsFiles || tsFiles.length === 0) continue;
      manifest[pkg] = computePackageSourceEntry(repoRoot, tsFiles, contentCache);
    }
    return manifest;
  }
  if (!fs.existsSync(packagesDir)) return manifest;
  const pkgEntries = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .sort((a, b) => compareAscii(a.name, b.name));
  for (const entry of pkgEntries) {
    const srcDir = path.join(packagesDir, entry.name, 'src');
    const tsFiles = walkTsSorted(srcDir);
    if (tsFiles.length === 0) continue;
    manifest[entry.name] = computePackageSourceEntry(repoRoot, tsFiles, contentCache);
  }
  return manifest;
}

export function computeCtxBundleSourceFingerprint(repoRoot, options = {}) {
  const packagesDir = path.join(repoRoot, 'packages');
  const contentCache = options?.contentCache ?? new Map();
  const statCache = options?.statCache ?? new Map();
  const tsFilesByPkg = options?.tsFilesByPkg ?? null;
  const packagesManifestOverride = options?.packagesManifest ?? null;
  let fileCount = 0;
  let maxMtimeMs = 0;
  let maxDirMtimeMs = 0;
  let sumMtimeFloor = 0n;
  let sumSize = 0;
  const watchedFiles = [];

  function recordFile(filePath) {
    try {
      const st = statCached(filePath, statCache);
      fileCount += 1;
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      sumMtimeFloor += BigInt(Math.floor(st.mtimeMs));
      sumSize += st.size;
      watchedFiles.push(filePath);
    } catch {
      // Ignore missing optional package files
    }
  }

  function recordDirMtimes(dir) {
    let dirStat;
    try {
      dirStat = fs.statSync(dir);
    } catch {
      return;
    }
    if (dirStat.mtimeMs > maxDirMtimeMs) maxDirMtimeMs = dirStat.mtimeMs;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) recordDirMtimes(path.join(dir, entry.name));
    }
  }

  function walkDir(dir) {
    let dirStat;
    try {
      dirStat = fs.statSync(dir);
    } catch {
      return;
    }
    if (dirStat.mtimeMs > maxDirMtimeMs) maxDirMtimeMs = dirStat.mtimeMs;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDir(full);
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        recordFile(full);
      }
    }
  }

  for (const pkg of CTX_BUNDLE_WATCH_PACKAGES) {
    recordFile(path.join(packagesDir, pkg, 'package.json'));
    const prewalked = tsFilesByPkg
      ? (tsFilesByPkg instanceof Map ? tsFilesByPkg.get(pkg) : tsFilesByPkg[pkg])
      : null;
    if (prewalked) {
      recordDirMtimes(path.join(packagesDir, pkg, 'src'));
      for (const filePath of prewalked) recordFile(filePath);
    } else {
      walkDir(path.join(packagesDir, pkg, 'src'));
    }
  }

  watchedFiles.sort((a, b) => compareAscii(toPosixRel(repoRoot, a), toPosixRel(repoRoot, b)));
  const sourceHash = crypto.createHash('sha256');
  const watchedStatsHash = crypto.createHash('sha256');
  for (const filePath of watchedFiles) {
    const rel = toPosixRel(repoRoot, filePath);
    const st = statCached(filePath, statCache);
    watchedStatsHash.update(`${rel}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
    sourceHash.update(`${rel}\0`);
    sourceHash.update(readFileCached(filePath, contentCache));
    sourceHash.update('\0');
  }

  return {
    version: 1,
    gitHead: readGitHeadSnapshot(repoRoot),
    fileCount,
    maxMtimeMs,
    maxDirMtimeMs,
    sumMtimeFloor: sumMtimeFloor.toString(),
    sumSize,
    sourceSha256: sourceHash.digest('hex'),
    watchedStatsSha256: watchedStatsHash.digest('hex'),
    packagesManifest:
      packagesManifestOverride ?? computePackagesSourceManifest(repoRoot, { contentCache, tsFilesByPkg }),
  };
}

async function resolveEsbuild() {
  const explicit = process.env.LEAF_ESBUILD_MODULE_PATH?.trim() || process.env.LEAF_ESBUILD_PATH?.trim();
  if (explicit) return import(pathToFileURL(explicit).href);
  return import('esbuild').catch((error) => {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw error;
  });
}

function collectExternalDeps(repoRoot, srcPkgList) {
  const externals = new Set(DEFAULT_EXTERNAL_DEPS);
  const pkgJsons = [path.join(repoRoot, 'package.json')];
  for (const { pkg } of srcPkgList) {
    pkgJsons.push(path.join(repoRoot, 'packages', pkg, 'package.json'));
  }
  for (const p of pkgJsons) {
    const json = readJsonFile(p);
    if (!json) continue;
    for (const field of ['dependencies', 'optionalDependencies']) {
      const deps = json[field];
      if (!deps || typeof deps !== 'object') continue;
      for (const name of Object.keys(deps)) {
        if (!name.startsWith('@leaf/')) externals.add(name);
      }
    }
  }
  return [...externals].sort(compareAscii);
}

/**
 * Discovers every public package export, plugin entry, and runtime/worker entrypoint
 * that must be emitted under `packages/<pkg>/dist/`.
 */
export function discoverDistEntryPoints(repoRoot, srcPkgList = null) {
  const packagesDir = path.join(repoRoot, 'packages');
  const pkgs =
    srcPkgList ??
    fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .sort((a, b) => compareAscii(a.name, b.name))
      .map((e) => {
        const srcDir = path.join(packagesDir, e.name, 'src');
        return { pkg: e.name, srcDir, tsFiles: walkTsSorted(srcDir) };
      })
      .filter((p) => p.tsFiles.length > 0);

  const entries = new Map();
  const countByPkg = new Map();
  const addEntry = (outKey, absSrc, pkg) => {
    if (!fs.existsSync(absSrc)) return;
    if (!entries.has(outKey)) {
      entries.set(outKey, absSrc);
      countByPkg.set(pkg, (countByPkg.get(pkg) ?? 0) + 1);
    }
  };

  for (const { pkg, srcDir } of pkgs) {
    const pkgDir = path.join(packagesDir, pkg);
    const pkgJson = readJsonFile(path.join(pkgDir, 'package.json'));
    if (pkgJson?.exports) {
      const exportVals =
        typeof pkgJson.exports === 'string'
          ? [pkgJson.exports]
          : typeof pkgJson.exports === 'object' && !Array.isArray(pkgJson.exports)
            ? Object.values(pkgJson.exports)
            : [];
      for (const val of exportVals) {
        const rawSource =
          typeof val === 'object' && val && typeof val['@leaf/source'] === 'string'
            ? val['@leaf/source']
            : typeof val === 'string'
              ? val
              : typeof val === 'object' && val && typeof val.default === 'string'
                ? val.default
                : null;
        if (!rawSource) continue;
        const srcMatch = /^\.\/src\/(.+)\.ts$/.exec(rawSource);
        if (srcMatch) {
          addEntry(`${pkg}/dist/${srcMatch[1]}`, path.join(srcDir, `${srcMatch[1]}.ts`), pkg);
          continue;
        }
        const distMatch = /^\.\/dist\/(.+)\.js$/.exec(rawSource);
        if (distMatch) {
          addEntry(`${pkg}/dist/${distMatch[1]}`, path.join(srcDir, `${distMatch[1]}.ts`), pkg);
        }
      }
    }
    const pluginJson = readJsonFile(path.join(pkgDir, 'leaf-plugin.json'));
    if (typeof pluginJson?.entry === 'string') {
      const m = /^\.\/(?:dist|src)\/(.+)\.(?:js|ts)$/.exec(pluginJson.entry);
      if (m) addEntry(`${pkg}/dist/${m[1]}`, path.join(srcDir, `${m[1]}.ts`), pkg);
    }
  }

  for (const [outKey, relSrc] of EXTRA_RUNTIME_ENTRYPOINTS) {
    const pkg = outKey.split('/')[0];
    addEntry(outKey, path.join(repoRoot, ...relSrc.split('/')), pkg);
  }

  // Fallback for minimal packages without explicit `exports` (e.g. test fixtures).
  for (const { pkg, srcDir, tsFiles } of pkgs) {
    if ((countByPkg.get(pkg) ?? 0) > 0) continue;
    const indexTs = path.join(srcDir, 'index.ts');
    if (fs.existsSync(indexTs)) {
      addEntry(`${pkg}/dist/index`, indexTs, pkg);
    } else {
      for (const srcFile of tsFiles) {
        const rel = toPosixRel(srcDir, srcFile).replace(/\.ts$/, '');
        addEntry(`${pkg}/dist/${rel}`, srcFile, pkg);
      }
    }
  }

  const sorted = {};
  for (const key of [...entries.keys()].sort(compareAscii)) {
    sorted[key] = entries.get(key);
  }
  return sorted;
}

function createWorkspaceSourcePlugin(repoRoot, entrySourceToDistRel, options = {}) {
  const stripNonEntryMainGuards = options.stripNonEntryMainGuards ?? false;
  const ctxEntryAbs = options.ctxEntryAbs ? path.resolve(options.ctxEntryAbs) : null;
  const ctxEntryReal = ctxEntryAbs ? safeRealpath(ctxEntryAbs) : null;

  const workspacePackages = new Map();
  const packagesDir = path.join(repoRoot, 'packages');
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const pkgDir = path.join(packagesDir, entry.name);
      const pkgJson = readJsonFile(path.join(pkgDir, 'package.json'));
      if (typeof pkgJson?.name === 'string' && pkgJson.name.startsWith('@leaf/')) {
        workspacePackages.set(pkgJson.name, { pkgDir, exports: pkgJson.exports ?? null });
      }
    }
  }

  const entryDistRelByPath = new Map();
  if (entrySourceToDistRel) {
    for (const [absSrc, distRel] of entrySourceToDistRel) {
      entryDistRelByPath.set(path.resolve(absSrc), distRel);
      entryDistRelByPath.set(safeRealpath(absSrc), distRel);
    }
  }

  return {
    name: 'leaf-workspace-source',
    setup(build) {
      build.onResolve({ filter: /^@leaf\// }, (args) => {
        const parts = args.path.split('/');
        const pkgName = `${parts[0]}/${parts[1]}`;
        const sub = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
        const info = workspacePackages.get(pkgName);
        if (!info || !info.exports || typeof info.exports !== 'object') return null;
        const target = info.exports[sub];
        const rel =
          typeof target === 'string'
            ? target
            : target && typeof target === 'object'
              ? (target['@leaf/source'] ?? target.default)
              : null;
        if (typeof rel !== 'string') return null;
        const resolved = path.resolve(info.pkgDir, rel);
        if (fs.existsSync(resolved)) return { path: resolved };
        return null;
      });

      build.onLoad({ filter: /\.ts$/ }, (args) => {
        const resolved = path.resolve(args.path);
        const real = safeRealpath(args.path);
        if (stripNonEntryMainGuards) {
          if (resolved === ctxEntryAbs || real === ctxEntryReal) return null;
          const src = fs.readFileSync(args.path, 'utf8');
          if (!/isMainModuleUrl|isMainCliModuleUrl|isMainModule|isDirectEntry/.test(src)) return null;
          const rewritten = src
            .replace(/if\s*\(\s*isDirectEntry\s*\(\s*\)\s*\)/g, 'if (false)')
            .replace(/if\s*\(\s*isMainModule\s*\(\s*\)\s*\)/g, 'if (false)')
            .replace(/if\s*\(\s*isMainModuleUrl\s*\(\s*import\.meta\.url\s*\)\s*\)/g, 'if (false)')
            .replace(/if\s*\(\s*isMainCliModuleUrl\s*\(\s*import\.meta\.url\s*\)\s*\)/g, 'if (false)');
          return { contents: rewritten, loader: 'ts' };
        }
        const distRel = entryDistRelByPath.get(resolved) ?? entryDistRelByPath.get(real);
        if (!distRel) return null;
        const src = fs.readFileSync(args.path, 'utf8');
        if (!/isMainModuleUrl|isMainCliModuleUrl|isMainEntry/.test(src)) return null;
        const lit = JSON.stringify(distRel);
        const rewritten = src
          .replace(/\bisMainModuleUrl\s*\(\s*import\.meta\.url\s*\)/g, `isMainModuleUrl(import.meta.url, ${lit})`)
          .replace(/\bisMainCliModuleUrl\s*\(\s*import\.meta\.url\s*\)/g, `isMainCliModuleUrl(import.meta.url, ${lit})`)
          .replace(/\bisMainEntry\s*\(\s*import\.meta\.url\s*\)/g, `isMainEntry(import.meta.url, ${lit})`);
        return { contents: rewritten, loader: 'ts' };
      });
    },
  };
}

export function ensureGroupWritableSubdirs(outdir, parentDistDir) {
  if (process.platform === 'win32') return;
  let parentStat;
  try {
    parentStat = fs.statSync(parentDistDir);
  } catch {
    return;
  }
  if ((parentStat.mode & 0o020) === 0) return;

  const stack = [outdir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let dirStat;
    try {
      dirStat = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    if ((dirStat.mode & 0o020) === 0) {
      try {
        fs.chmodSync(dir, (dirStat.mode & 0o7777) | 0o020);
      } catch {
        // Ignore non-POSIX or unowned directory permission errors
      }
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
    }
  }
}

function normalizeMetaInputRel(repoRoot, inputPath) {
  const abs = path.resolve(repoRoot, inputPath);
  const rel = toPosixRel(repoRoot, abs);
  if (rel.startsWith('packages/')) return rel;
  const realRoot = safeRealpath(repoRoot);
  const relReal = toPosixRel(realRoot, abs);
  if (relReal.startsWith('packages/')) return relReal;
  const marker = '/packages/';
  const posixAbs = abs.replaceAll(path.sep, '/');
  const idx = posixAbs.lastIndexOf(marker);
  if (idx !== -1) return posixAbs.slice(idx + 1);
  return null;
}

export async function buildCtxBundle(options = {}) {
  const esbuild = await resolveEsbuild();
  if (!esbuild) {
    if (process.env.LEAF_REQUIRE_CTX_BUNDLE === '1') {
      throw new Error(
        'build:dist: LEAF_REQUIRE_CTX_BUNDLE=1 is set, but esbuild could not be resolved',
      );
    }
    if (!options.quiet) {
      console.error(
        'build:dist: esbuild not available; skipped ctx-bundle (will fall back to dist/ctx/index.js)',
      );
    }
    return { skipped: true };
  }

  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const cliDistDir = path.join(repoRoot, 'packages', 'cli', 'dist');
  const srcCtxEntry = path.join(repoRoot, 'packages', 'cli', 'src', 'ctx', 'index.ts');
  let entryPoint = options.entryPoint ?? srcCtxEntry;
  // Map legacy dist entryPoint calls (e.g. tests passing dist/ctx/index.js) to source .ts when present.
  if (
    entryPoint.replaceAll(path.sep, '/').endsWith('/packages/cli/dist/ctx/index.js') &&
    fs.existsSync(srcCtxEntry)
  ) {
    entryPoint = srcCtxEntry;
  }
  const outdir = options.outdir ?? path.join(cliDistDir, 'ctx-bundle');
  const parentDistDir = options.parentDistDir ?? cliDistDir;

  fs.rmSync(outdir, { recursive: true, force: true });
  fs.mkdirSync(outdir, { recursive: true });
  fs.mkdirSync(path.join(outdir, 'chunks'), { recursive: true });

  const tb = performance.now();
  const externals = options.external ?? DEFAULT_EXTERNAL_DEPS;
  let result;
  try {
    result = await esbuild.build({
      absWorkingDir: repoRoot,
      entryPoints: [entryPoint],
      outdir,
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      treeShaking: true,
      minify: true,
      preserveSymlinks: true,
      conditions: ['@leaf/source'],
      external: externals,
      chunkNames: 'chunks/[name]-[hash]',
      metafile: true,
      plugins: [
        createWorkspaceSourcePlugin(repoRoot, null, {
          stripNonEntryMainGuards: true,
          ctxEntryAbs: entryPoint,
        }),
      ],
    });
  } finally {
    await esbuild.stop();
  }
  ensureGroupWritableSubdirs(outdir, parentDistDir);

  const outputs = result.metafile?.outputs ?? {};
  const referencedCtxOutputs = new Set();
  for (const outMeta of Object.values(outputs)) {
    for (const imp of outMeta.imports ?? []) {
      if (imp.path) referencedCtxOutputs.add(path.resolve(repoRoot, imp.path));
    }
  }
  for (const [rawKey, outMeta] of Object.entries(outputs)) {
    if (outMeta.bytes > 0) continue;
    const absOut = path.resolve(repoRoot, rawKey);
    const isChunk = absOut.startsWith(path.join(outdir, 'chunks') + path.sep);
    if (isChunk && !referencedCtxOutputs.has(absOut)) {
      fs.rmSync(absOut, { force: true });
      delete outputs[rawKey];
    } else {
      fs.writeFileSync(absOut, 'export {};\n', 'utf8');
      outMeta.bytes = 11;
    }
  }

  const entryOut = path.join(outdir, 'index.js');
  const contentCache = options.contentCache ?? new Map();
  const statCache = options.statCache ?? new Map();
  const fingerprint = computeCtxBundleSourceFingerprint(repoRoot, {
    tsFilesByPkg: options.tsFilesByPkg ?? null,
    packagesManifest: options.packagesManifest ?? null,
    contentCache,
    statCache,
  });
  const buildScriptSha256 = options.buildScriptSha256 ?? getBuildScriptSha256();
  const packagesStats = options.packagesStats ?? null;

  const sources = new Set();
  for (const input of Object.keys(result.metafile.inputs)) {
    const rel = normalizeMetaInputRel(repoRoot, input);
    if (!rel) continue;
    const tsMatch = /^(packages\/[^/]+)\/src\/(.+)\.ts$/.exec(rel);
    if (tsMatch) {
      if (fs.existsSync(path.join(repoRoot, rel))) sources.add(rel);
      const pkgJsonRel = `${tsMatch[1]}/package.json`;
      if (fs.existsSync(path.join(repoRoot, pkgJsonRel))) sources.add(pkgJsonRel);
      continue;
    }
    const jsMatch = /^(packages\/[^/]+)\/dist\/(.+)\.js$/.exec(rel);
    if (jsMatch) {
      const srcRel = `${jsMatch[1]}/src/${jsMatch[2]}.ts`;
      if (fs.existsSync(path.join(repoRoot, srcRel))) sources.add(srcRel);
      const pkgJsonRel = `${jsMatch[1]}/package.json`;
      if (fs.existsSync(path.join(repoRoot, pkgJsonRel))) sources.add(pkgJsonRel);
    }
  }
  // Build reuse must account for every bundled source, including lazy chunks.
  const ctxBuildInputs = [...sources].sort(compareAscii);
  // `ctx` is a thin UDS client. Keep its freshness fingerprint scoped to the
  // CLI entry sources and the protocol client leaf. Backend barrels still feed
  // lazy command chunks, but hashing those hundreds of files on every worker
  // subprocess defeats the cold-start path and is unnecessary for a trusted
  // release bundle (`LEAF_CTX_TRUST_BUNDLE=1`).
  const ctxInputs = ctxBuildInputs.filter((rel) =>
    rel.startsWith('packages/cli/') ||
    rel === 'packages/kernel/src/index.ts' ||
    rel === 'packages/kernel/src/protocol/client.ts',
  );
  const ctxStatsSha256 = hashCtxInputs(repoRoot, ctxInputs, { statsOnly: true });
  const ctxInputsSha256 = hashCtxInputsFromCache(repoRoot, ctxInputs, contentCache);
  const maxWatchedMtimeMs = Math.max(fingerprint.maxMtimeMs, fingerprint.maxDirMtimeMs);
  if (fs.existsSync(entryOut)) {
    const entryStat = fs.statSync(entryOut);
    if (entryStat.mtimeMs <= maxWatchedMtimeMs) {
      const bumped = new Date(Math.max(Date.now(), Math.ceil(maxWatchedMtimeMs) + 10));
      fs.utimesSync(entryOut, bumped, bumped);
    }
    const finalMtimeMs = fs.statSync(entryOut).mtimeMs;
    const metaPayload = {
      ...fingerprint,
      buildScriptSha256,
      ...(packagesStats ? { packagesStats } : {}),
      ctxBuildInputs,
      ctxInputs,
      ctxStatsSha256,
      ctxInputsSha256,
      bundleMtimeMs: finalMtimeMs,
    };
    writeJsonAtomic(path.join(outdir, '.meta.json'), metaPayload);
  }

  const entryBytes = fs.existsSync(entryOut) ? fs.statSync(entryOut).size : 0;
  const outputCount = Object.keys(outputs).length;
  const totalBytes = Object.values(outputs).reduce((acc, o) => acc + o.bytes, 0);
  const entryKey = Object.keys(outputs).find((k) => path.resolve(repoRoot, k) === entryOut);
  let staticClosureBytes = entryBytes;
  if (entryKey) {
    const seen = new Set();
    const stack = [entryKey];
    staticClosureBytes = 0;
    while (stack.length > 0) {
      const cur = stack.pop();
      if (seen.has(cur) || !outputs[cur]) continue;
      seen.add(cur);
      staticClosureBytes += outputs[cur].bytes;
      for (const imp of outputs[cur].imports) {
        if (imp.kind === 'import-statement' && outputs[imp.path]) {
          stack.push(imp.path);
        }
      }
    }
  }
  if (!options.quiet) {
    console.error(
      `build:dist: bundled ctx-bundle (${outputCount} files, ${(totalBytes / 1024).toFixed(1)} KB total, static closure ${(staticClosureBytes / 1024).toFixed(1)} KB) in ${(performance.now() - tb).toFixed(0)}ms`,
    );
  }
  return { skipped: false, outputCount, totalBytes, entryBytes, staticClosureBytes };
}

function hashCtxInputsFromCache(repoRoot, inputs, contentCache) {
  const hash = crypto.createHash('sha256');
  for (const rel of inputs) {
    hash.update(`${rel}\0`);
    hash.update(readFileCached(path.join(repoRoot, rel), contentCache));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function hashCtxInputsStatsFromCache(repoRoot, inputs, statCache) {
  const hash = crypto.createHash('sha256');
  for (const rel of inputs) {
    const full = path.join(repoRoot, rel);
    const st = statCached(full, statCache);
    hash.update(`${rel}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
  }
  return hash.digest('hex');
}

function pruneOrphanDistFiles(distDir, expectedOutSet, excludeTopDir = null) {
  if (!fs.existsSync(distDir)) return 0;
  let removed = 0;

  function walk(dir, isRoot) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (isRoot && excludeTopDir && entry.name === excludeTopDir) continue;
      if (isRoot && entry.isFile() && isBuildMetadataFilename(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, false);
        try {
          if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
        } catch {
          // Ignore non-empty or concurrent directory changes
        }
      } else if (!expectedOutSet.has(path.resolve(full))) {
        try {
          fs.unlinkSync(full);
          removed += 1;
        } catch {
          // Ignore already removed files
        }
      }
    }
  }

  walk(distDir, true);
  return removed;
}

function collectCtxBundleChunkStats(bundleDir) {
  const entryOut = path.join(bundleDir, 'index.js');
  const entryStat = fs.statSync(entryOut, { throwIfNoEntry: false });
  if (!entryStat?.isFile() || entryStat.size === 0) return null;
  const bundleSource = fs.readFileSync(entryOut, 'utf8');
  const seen = new Set();
  const chunks = [];
  for (const m of bundleSource.matchAll(/["'](\.\/chunks\/[^"']+\.js)["']/g)) {
    const relChunk = m[1];
    if (!relChunk || seen.has(relChunk)) continue;
    seen.add(relChunk);
    const chunkAbs = path.resolve(bundleDir, relChunk);
    const chunkStat = fs.statSync(chunkAbs, { throwIfNoEntry: false });
    if (!chunkStat?.isFile() || chunkStat.size === 0) return null;
    chunks.push({ relChunk, chunkAbs, chunkStat });
  }
  chunks.sort((a, b) => compareAscii(a.relChunk, b.relChunk));
  return { entryOut, entryStat, chunks };
}

function readExistingBuildMeta(metaPath, buildScriptSha256, expectedVersion = 1) {
  const metaStat = fs.statSync(metaPath, { throwIfNoEntry: false });
  if (!metaStat?.isFile()) return null;
  const parsed = readJsonFile(metaPath);
  if (
    !parsed ||
    parsed.version !== expectedVersion ||
    (buildScriptSha256 && parsed.buildScriptSha256 !== buildScriptSha256)
  ) {
    return null;
  }
  return {
    meta: parsed,
    metaStat,
    metaMtimeMs: metaStat.mtimeMs,
    metaCtimeMs: metaStat.ctimeMs,
  };
}

function collectWatchedDirectoryMaxMtime(dir) {
  let maxDirMtimeMs = 0;
  function walk(cur) {
    let st;
    try {
      st = fs.statSync(cur);
    } catch {
      return;
    }
    if (st.mtimeMs > maxDirMtimeMs) maxDirMtimeMs = st.mtimeMs;
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(cur, entry.name));
    }
  }
  walk(dir);
  return maxDirMtimeMs;
}

function collectWatchedSummary(repoRoot, tsFilesByPkg, statCache) {
  const packagesDir = path.join(repoRoot, 'packages');
  let fileCount = 0;
  let sumSize = 0;
  let maxMtimeMs = 0;
  let maxDirMtimeMs = 0;
  let maxCtimeMs = 0;
  let sumMtimeFloor = 0n;
  const watchedEntries = [];
  const watchedPkgJsons = [];

  for (const pkg of CTX_BUNDLE_WATCH_PACKAGES) {
    const pkgJson = path.join(packagesDir, pkg, 'package.json');
    const pkgStat = fs.statSync(pkgJson, { throwIfNoEntry: false });
    if (pkgStat?.isFile()) {
      statCache.set(pkgJson, pkgStat);
      fileCount += 1;
      sumSize += pkgStat.size;
      if (pkgStat.mtimeMs > maxMtimeMs) maxMtimeMs = pkgStat.mtimeMs;
      if (pkgStat.ctimeMs > maxCtimeMs) maxCtimeMs = pkgStat.ctimeMs;
      sumMtimeFloor += BigInt(Math.floor(pkgStat.mtimeMs));
      watchedEntries.push(pkgJson);
      watchedPkgJsons.push(pkgJson);
    }
    const srcDir = path.join(packagesDir, pkg, 'src');
    const dirMax = collectWatchedDirectoryMaxMtime(srcDir);
    if (dirMax > maxDirMtimeMs) maxDirMtimeMs = dirMax;
    const pkgTsFiles = tsFilesByPkg.get(pkg) ?? [];
    for (const filePath of pkgTsFiles) {
      const st = statCached(filePath, statCache);
      fileCount += 1;
      sumSize += st.size;
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      if (st.ctimeMs > maxCtimeMs) maxCtimeMs = st.ctimeMs;
      sumMtimeFloor += BigInt(Math.floor(st.mtimeMs));
      watchedEntries.push(filePath);
    }
  }

  watchedEntries.sort((a, b) => compareAscii(toPosixRel(repoRoot, a), toPosixRel(repoRoot, b)));
  const watchedStatsHash = crypto.createHash('sha256');
  for (const filePath of watchedEntries) {
    const st = statCache.get(filePath);
    watchedStatsHash.update(`${toPosixRel(repoRoot, filePath)}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
  }

  return {
    fileCount,
    sumSize,
    maxMtimeMs,
    maxDirMtimeMs,
    maxCtimeMs,
    sumMtimeFloor: sumMtimeFloor.toString(),
    watchedEntries,
    watchedPkgJsons,
    watchedStatsSha256: watchedStatsHash.digest('hex'),
  };
}

function computeWatchedSourceSha256(repoRoot, watchedEntries, contentCache) {
  const sourceHash = crypto.createHash('sha256');
  for (const filePath of watchedEntries) {
    sourceHash.update(`${toPosixRel(repoRoot, filePath)}\0`);
    sourceHash.update(readFileCached(filePath, contentCache));
    sourceHash.update('\0');
  }
  return sourceHash.digest('hex');
}

function collectAllBuildInputs(repoRoot, srcPkgList, statCache) {
  const inputFiles = [];
  let maxMtimeMs = 0;
  let maxCtimeMs = 0;
  let newestFileRel = '';
  const pkgStatsByPkg = {};

  for (const { pkg, tsFiles } of srcPkgList) {
    const pkgDir = path.join(repoRoot, 'packages', pkg);
    const pkgStats = computePackageStatsDigest(repoRoot, tsFiles, statCache);
    pkgStatsByPkg[pkg] = pkgStats.statsSha256;
    for (const f of tsFiles) inputFiles.push(f);
    for (const extraName of ['package.json', 'leaf-plugin.json']) {
      const extraPath = path.join(pkgDir, extraName);
      const st = fs.statSync(extraPath, { throwIfNoEntry: false });
      if (st?.isFile()) {
        statCache.set(extraPath, st);
        inputFiles.push(extraPath);
      }
    }
  }

  // `packages/cli/src/supervisor.ts` imports `packages/cli/bin/cli-runtime.mjs`.
  const cliRuntimePath = path.join(repoRoot, 'packages', 'cli', 'bin', 'cli-runtime.mjs');
  const cliRuntimeStat = fs.statSync(cliRuntimePath, { throwIfNoEntry: false });
  if (cliRuntimeStat?.isFile()) {
    statCache.set(cliRuntimePath, cliRuntimeStat);
    inputFiles.push(cliRuntimePath);
  }

  inputFiles.sort((a, b) => compareAscii(toPosixRel(repoRoot, a), toPosixRel(repoRoot, b)));
  const statsHash = crypto.createHash('sha256');
  for (const filePath of inputFiles) {
    const rel = toPosixRel(repoRoot, filePath);
    const st = statCached(filePath, statCache);
    if (st.mtimeMs > maxMtimeMs) {
      maxMtimeMs = st.mtimeMs;
      newestFileRel = rel;
    }
    if (st.ctimeMs > maxCtimeMs) maxCtimeMs = st.ctimeMs;
    statsHash.update(`${rel}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
  }

  return {
    inputFiles,
    pkgStatsByPkg,
    sourceStatsSha256: statsHash.digest('hex'),
    maxMtimeMs,
    maxCtimeMs,
    newestFileRel,
  };
}

function computeAllInputsContentSha256(repoRoot, inputFiles, contentCache) {
  const hash = crypto.createHash('sha256');
  const fileShaByRel = {};
  for (const filePath of inputFiles) {
    const rel = toPosixRel(repoRoot, filePath);
    const buf = readFileCached(filePath, contentCache);
    fileShaByRel[rel] = sha256Buffer(buf);
    hash.update(`${rel}\0`);
    hash.update(buf);
    hash.update('\0');
  }
  return { sourceSha256: hash.digest('hex'), fileShaByRel };
}

function sameEntryPointsMap(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a).sort(compareAscii);
  const kb = Object.keys(b).sort(compareAscii);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i += 1) {
    if (ka[i] !== kb[i] || a[ka[i]] !== b[kb[i]]) return false;
  }
  return true;
}

function canReuseCtxBundle(
  repoRoot,
  prevMeta,
  metaMtimeMs,
  metaCtimeMs,
  changedSourceRels,
  deletedSourceRels,
  changedPackages,
  tsFilesByPkg,
  statCache,
  contentCache,
) {
  if (!prevMeta) return null;
  const bundleDir = path.join(repoRoot, 'packages', 'cli', 'dist', 'ctx-bundle');
  const chunkInfo = collectCtxBundleChunkStats(bundleDir);
  if (!chunkInfo) return null;
  if (
    !Array.isArray(prevMeta.ctxBuildInputs) ||
    !Array.isArray(prevMeta.ctxInputs) ||
    !prevMeta.ctxInputs.includes('packages/cli/src/ctx/index.ts') ||
    typeof prevMeta.ctxInputsSha256 !== 'string' ||
    !prevMeta.ctxInputsSha256 ||
    typeof prevMeta.fileCount !== 'number' ||
    typeof prevMeta.sumSize !== 'number'
  ) {
    return null;
  }

  for (const rel of prevMeta.ctxBuildInputs) {
    if (changedSourceRels.has(rel) || deletedSourceRels.has(rel)) return null;
  }

  let currentCtxStatsSha256;
  let ctxInputsRacy = false;
  try {
    currentCtxStatsSha256 = hashCtxInputsStatsFromCache(repoRoot, prevMeta.ctxInputs, statCache);
    for (const rel of prevMeta.ctxInputs) {
      const st = statCached(path.join(repoRoot, rel), statCache);
      if (isRacySourceStat(st, metaMtimeMs, metaCtimeMs)) ctxInputsRacy = true;
    }
  } catch {
    return null;
  }

  const ctxStatsMatch =
    Boolean(prevMeta.ctxStatsSha256) && currentCtxStatsSha256 === prevMeta.ctxStatsSha256;
  if (!ctxStatsMatch || ctxInputsRacy) {
    try {
      if (hashCtxInputsFromCache(repoRoot, prevMeta.ctxInputs, contentCache) !== prevMeta.ctxInputsSha256) {
        return null;
      }
    } catch {
      return null;
    }
  }

  const watched = collectWatchedSummary(repoRoot, tsFilesByPkg, statCache);
  const watchedStatsMatch =
    Boolean(prevMeta.watchedStatsSha256) &&
    watched.watchedStatsSha256 === prevMeta.watchedStatsSha256 &&
    watched.fileCount === prevMeta.fileCount &&
    watched.sumSize === prevMeta.sumSize;

  const watchedSet = new Set(CTX_BUNDLE_WATCH_PACKAGES);
  let watchedPkgChanged = false;
  for (const pkg of changedPackages) {
    if (watchedSet.has(pkg)) {
      watchedPkgChanged = true;
      break;
    }
  }
  let watchedPkgJsonRacyOrChanged = !watchedStatsMatch;
  if (!watchedPkgJsonRacyOrChanged) {
    for (const pkgJson of watched.watchedPkgJsons) {
      const st = statCache.get(pkgJson);
      if (isRacySourceStat(st, metaMtimeMs, metaCtimeMs)) {
        watchedPkgJsonRacyOrChanged = true;
        break;
      }
    }
  }

  let nextSourceSha256 = prevMeta.sourceSha256;
  if (
    !nextSourceSha256 ||
    watchedPkgChanged ||
    watched.fileCount !== prevMeta.fileCount ||
    watched.sumSize !== prevMeta.sumSize ||
    watchedPkgJsonRacyOrChanged
  ) {
    nextSourceSha256 = computeWatchedSourceSha256(repoRoot, watched.watchedEntries, contentCache);
  }

  return {
    bundleDir,
    entryStat: chunkInfo.entryStat,
    watched,
    nextSourceSha256,
    currentCtxStatsSha256,
    ctxStatsMatch,
    watchedStatsMatch,
    maxWatchedMtimeMs: Math.max(watched.maxMtimeMs, watched.maxDirMtimeMs),
    statsMatch: watchedStatsMatch && ctxStatsMatch,
  };
}

// ── Private Check Stamp Cache (positive + negative caching for --check / check:dist) ──

const inMemoryCheckCache = new Map();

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

function resolvePrivateCheckCacheDir(env = process.env) {
  try {
    const explicit = env.LEAF_BUILD_CHECK_CACHE_DIR?.trim();
    if (explicit) {
      if (!ensurePrivateDir(explicit)) return null;
      return isPrivateOwnedDir(explicit) ? explicit : null;
    }
    if (env.NODE_COMPILE_CACHE) {
      return isPrivateOwnedDir(env.NODE_COMPILE_CACHE) ? env.NODE_COMPILE_CACHE : null;
    }
    let parent = env.XDG_CACHE_HOME;
    if (parent) {
      if (!ensurePrivateDir(parent)) return null;
    } else {
      const home = env.HOME || (process.platform === 'win32' && env.USERPROFILE);
      if (home && path.isAbsolute(home) && fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) {
        try {
          const homeCache = path.join(home, '.cache');
          if (ensurePrivateDir(homeCache)) parent = homeCache;
        } catch {
          // Read-only HOME falls through to XDG_RUNTIME_DIR below.
        }
      }
      if (!parent || !path.isAbsolute(parent)) parent = env.XDG_RUNTIME_DIR;
      if (!parent || !path.isAbsolute(parent) || !fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
        return null;
      }
    }
    const dir = path.join(parent, 'leaf-dist-check-cache');
    if (!ensurePrivateDir(dir)) return null;
    return isPrivateOwnedDir(dir) ? dir : null;
  } catch {
    return null;
  }
}

function resolveCheckCacheFile(repoRoot, env = process.env) {
  const cacheDir = resolvePrivateCheckCacheDir(env);
  if (!cacheDir) return null;
  const realRoot = safeRealpath(repoRoot);
  const key = crypto.createHash('sha256').update(realRoot).digest('hex').slice(0, 32);
  return path.join(cacheDir, `dist-check-${key}.json`);
}

function readCheckCache(cacheFile, memKey) {
  const mem = inMemoryCheckCache.get(memKey);
  if (mem) return mem;
  if (!cacheFile) return null;
  try {
    const st = fs.lstatSync(cacheFile, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return null;
    if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!parsed || parsed.version !== CHECK_CACHE_VERSION) return null;
    inMemoryCheckCache.set(memKey, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function writeCheckCache(cacheFile, memKey, entry) {
  inMemoryCheckCache.set(memKey, entry);
  if (!cacheFile) return;
  const tmpFile = `${cacheFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    if (fs.lstatSync(cacheFile, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    fs.writeFileSync(tmpFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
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

function formatAgeMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return `${mins}m ${secs}s`;
  }
  const hrs = Math.floor(ms / 3_600_000);
  const mins = Math.floor((ms % 3_600_000) / 60_000);
  return `${hrs}h ${mins}m`;
}

function verifyLegacyOneToOneFreshness(root, srcPackages, ctxBundleExclude) {
  let checkedPackages = 0;
  let checkedFiles = 0;
  const tsFilesByPkg = new Map();
  for (const item of srcPackages) {
    const { pkg, srcDir, distDir, tsFiles } = item;
    tsFilesByPkg.set(pkg, tsFiles);
    if (!fs.existsSync(distDir)) {
      throw new Error(`Missing built dist directory packages/${pkg}/dist/. ${REBUILD_HINT}`);
    }
    const jsFiles = item.jsFiles ?? walkJsSorted(distDir, ctxBundleExclude);
    const expectedOutSet = new Set();
    const missingJs = [];
    const staleJs = [];
    for (const srcFile of tsFiles) {
      const relInSrc = toPosixRel(srcDir, srcFile);
      const outFile = path.join(distDir, relInSrc.replace(/\.ts$/, '.js'));
      expectedOutSet.add(path.resolve(outFile));
      const outStat = fs.statSync(outFile, { throwIfNoEntry: false });
      if (!outStat?.isFile() || outStat.size === 0) {
        missingJs.push(toPosixRel(root, outFile));
        continue;
      }
      const srcStat = fs.statSync(srcFile);
      if (srcStat.mtimeMs > outStat.mtimeMs) {
        staleJs.push({ rel: toPosixRel(root, srcFile), deltaMs: srcStat.mtimeMs - outStat.mtimeMs });
      }
    }
    if (missingJs.length > 0) {
      throw new Error(
        `Missing ${missingJs.length} compiled JS file(s) under packages/${pkg}/dist/ (e.g. ${missingJs.slice(0, 3).join(', ')}). ${REBUILD_HINT}`,
      );
    }
    if (staleJs.length > 0) {
      staleJs.sort((a, b) => b.deltaMs - a.deltaMs);
      throw new Error(
        `Stale packages/${pkg}/dist/: ${staleJs.length} source file(s) are newer than compiled JS (newest: ${staleJs[0].rel}, ${formatAgeMs(staleJs[0].deltaMs)} newer). ${REBUILD_HINT}`,
      );
    }
    const orphanJs = jsFiles.filter((f) => !expectedOutSet.has(path.resolve(f)));
    if (orphanJs.length > 0) {
      throw new Error(
        `Stale packages/${pkg}/dist/: found ${orphanJs.length} orphan compiled JS file(s) without matching source (e.g. ${toPosixRel(root, orphanJs[0])}). ${REBUILD_HINT}`,
      );
    }
    checkedPackages += 1;
    checkedFiles += tsFiles.length;
  }

  const bundleDir = path.join(root, 'packages', 'cli', 'dist', 'ctx-bundle');
  const chunkInfo = collectCtxBundleChunkStats(bundleDir);
  if (!chunkInfo) {
    throw new Error(
      `Missing or incomplete packages/cli/dist/ctx-bundle/index.js. Run \`LEAF_REQUIRE_CTX_BUNDLE=1 npm run build:dist\` (or \`npm run build\`).`,
    );
  }
  const meta = readJsonFile(path.join(bundleDir, '.meta.json'));
  if (!meta || meta.version !== 1 || typeof meta.fileCount !== 'number' || typeof meta.sumSize !== 'number') {
    throw new Error(`Missing or invalid packages/cli/dist/ctx-bundle/.meta.json. ${REBUILD_HINT}`);
  }
  const watched = collectWatchedSummary(root, tsFilesByPkg, new Map());
  if (watched.maxMtimeMs > chunkInfo.entryStat.mtimeMs) {
    throw new Error(
      `Stale packages/cli/dist/ctx-bundle/index.js: source inputs are newer than the bundle. ${REBUILD_HINT}`,
    );
  }
  if (watched.fileCount !== meta.fileCount || watched.sumSize !== meta.sumSize) {
    throw new Error(
      `Stale packages/cli/dist/ctx-bundle/index.js: watched source fingerprint mismatch. ${REBUILD_HINT}`,
    );
  }
  if (meta.sourceSha256) {
    const actualSha = computeWatchedSourceSha256(root, watched.watchedEntries, new Map());
    if (actualSha !== meta.sourceSha256) {
      throw new Error(
        `Stale packages/cli/dist/ctx-bundle/index.js: watched source SHA-256 mismatch. ${REBUILD_HINT}`,
      );
    }
  }
  return {
    checkedPackages,
    checkedFiles,
    ctxBundleChecked: true,
    ctxBundleBytes: chunkInfo.entryStat.size,
    contentFilesHashed: watched.watchedEntries.length,
    cacheHit: 'none',
    detail: `packages/*/dist (${checkedPackages} pkg, ${checkedFiles} modules) and ctx-bundle (${chunkInfo.entryStat.size} bytes) fresh`,
  };
}

/**
 * Fast, deterministic source+dist freshness verification for code-split esbuild outputs
 * with build-meta stamp fast paths and private positive/negative check-result caching.
 */
export function verifySourceDistFreshness(releaseDir, options = {}) {
  const root = path.resolve(releaseDir);
  const packagesDir = path.join(root, 'packages');
  if (!fs.existsSync(packagesDir) || !fs.statSync(packagesDir).isDirectory()) {
    throw new Error(
      `Missing packages/ directory in release ${root}; refusing empty or unbuilt release directory. ${REBUILD_HINT}`,
    );
  }

  const pkgEntries = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .sort((a, b) => compareAscii(a.name, b.name));
  if (pkgEntries.length === 0) {
    throw new Error(
      `Empty packages/ directory in release ${root}; refusing empty or unbuilt release directory. ${REBUILD_HINT}`,
    );
  }

  const ctxBundleExclude = new Set(['ctx-bundle']);
  const srcPackages = options.srcPackages ?? [];
  const distPackages = options.distPackages ?? [];
  if (!options.srcPackages) {
    for (const entry of pkgEntries) {
      const srcDir = path.join(packagesDir, entry.name, 'src');
      const distDir = path.join(packagesDir, entry.name, 'dist');
      const tsFiles = walkTsSorted(srcDir);
      const jsFiles = walkJsSorted(distDir, ctxBundleExclude);
      if (tsFiles.length === 0 && jsFiles.length === 0) {
        throw new Error(
          `Package packages/${entry.name}/ has neither TypeScript sources (src/*.ts) nor compiled JS modules (dist/*.js). ${REBUILD_HINT}`,
        );
      }
      if (tsFiles.length > 0) srcPackages.push({ pkg: entry.name, srcDir, distDir, tsFiles, jsFiles });
      if (jsFiles.length > 0) distPackages.push({ pkg: entry.name, distDir, jsFiles });
    }
  }

  const srcPkgNames = new Set(srcPackages.map((s) => s.pkg));
  for (const { pkg, jsFiles } of distPackages) {
    if (!srcPkgNames.has(pkg)) {
      throw new Error(
        `Inconsistent hybrid release layout: packages/${pkg}/ has dist/ (${jsFiles.length} file(s)) without src/, while sibling packages contain src/. ${REBUILD_HINT}`,
      );
    }
  }

  const buildMetaPath = path.join(packagesDir, 'cli', 'dist', BUILD_META_FILENAME);
  const buildMetaStat = fs.statSync(buildMetaPath, { throwIfNoEntry: false });
  const buildMeta = buildMetaStat?.isFile() ? readJsonFile(buildMetaPath) : null;

  // Fallback for legacy synthetic test fixtures that construct 1:1 src/dist without `.build-meta.json`.
  if (!buildMeta) {
    return verifyLegacyOneToOneFreshness(root, srcPackages, ctxBundleExclude);
  }
  if (
    buildMeta.version !== BUILD_META_VERSION ||
    buildMeta.mode !== 'esbuild-split' ||
    !buildMeta.outputs ||
    typeof buildMeta.outputs !== 'object' ||
    !buildMeta.packages ||
    typeof buildMeta.packages !== 'object'
  ) {
    throw new Error(
      `Invalid packages/cli/dist/${BUILD_META_FILENAME}; cannot verify code-split dist freshness. ${REBUILD_HINT}`,
    );
  }

  const statCache = new Map();
  const contentCache = new Map();
  let contentFilesHashed = 0;
  const trackedContentCache = {
    get: (filePath) => contentCache.get(filePath),
    set: (filePath, buf) => {
      if (!contentCache.has(filePath)) contentFilesHashed += 1;
      contentCache.set(filePath, buf);
    },
  };

  const treeStatsHash = crypto.createHash('sha256');
  let maxObservedCtimeMs = 0;
  let maxObservedMtimeMs = 0;
  const noteStat = (st) => {
    if (!st) return;
    if (st.ctimeMs > maxObservedCtimeMs) maxObservedCtimeMs = st.ctimeMs;
    if (st.mtimeMs > maxObservedMtimeMs) maxObservedMtimeMs = st.mtimeMs;
  };

  noteStat(buildMetaStat);
  treeStatsHash.update(
    `DM\0${buildMetaStat.size}:${buildMetaStat.mtimeMs}:${buildMetaStat.ctimeMs}\0`,
  );

  const tsFilesByPkg = new Map();
  for (const item of srcPackages) {
    tsFilesByPkg.set(item.pkg, item.tsFiles);
    if (!fs.existsSync(item.distDir)) {
      throw new Error(
        `Missing built dist directory packages/${item.pkg}/dist/ (${item.tsFiles.length} source file(s) in packages/${item.pkg}/src/). ${REBUILD_HINT}`,
      );
    }
  }

  const expectedEntryPoints = Object.fromEntries(
    Object.entries(discoverDistEntryPoints(root, srcPackages)).filter(
      ([outKey]) => !outKey.startsWith('platform/dist/security-policy/'),
    ),
  );
  const expectedEntryRelMap = {};
  for (const [k, absSrc] of Object.entries(expectedEntryPoints)) {
    expectedEntryRelMap[k] = toPosixRel(root, absSrc);
  }
  if (!sameEntryPointsMap(expectedEntryRelMap, buildMeta.entryPoints)) {
    throw new Error(
      `Stale packages/*/dist/: entrypoint set changed since last build. ${REBUILD_HINT}`,
    );
  }

  const inputs = collectAllBuildInputs(root, srcPackages, statCache);
  for (const filePath of inputs.inputFiles) {
    const st = statCache.get(filePath);
    noteStat(st);
    treeStatsHash.update(`S\0${toPosixRel(root, filePath)}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
  }

  // Verify every recorded output exists, is non-empty, and is not older than sources.
  const expectedOutAbsSet = new Set();
  const outputEntries = Object.entries(buildMeta.outputs).sort(([a], [b]) => compareAscii(a, b));
  const missingOutputs = [];
  const emptyOutputs = [];
  let minOutputMtimeMs = Number.POSITIVE_INFINITY;
  let allOutputStatsMatch = true;
  let anyOutputRacy = false;
  const checkNowMs = Date.now();
  const verifiedOutputs = [];

  for (const [relOut, rec] of outputEntries) {
    const absOut = path.join(root, ...relOut.split('/'));
    expectedOutAbsSet.add(path.resolve(absOut));
    const st = fs.statSync(absOut, { throwIfNoEntry: false });
    if (!st) {
      missingOutputs.push(relOut);
      continue;
    }
    if (!st.isFile() || st.size === 0) {
      emptyOutputs.push(relOut);
      continue;
    }
    noteStat(st);
    treeStatsHash.update(`O\0${relOut}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
    if (st.mtimeMs < minOutputMtimeMs) minOutputMtimeMs = st.mtimeMs;
    if (
      st.size !== rec.size ||
      st.mtimeMs !== rec.mtimeMs ||
      st.ctimeMs !== rec.ctimeMs
    ) {
      allOutputStatsMatch = false;
    }
    if (Math.abs(checkNowMs - st.ctimeMs) <= RACY_FS_WINDOW_MS) anyOutputRacy = true;
    verifiedOutputs.push({ relOut, absOut, st, rec });
  }

  if (missingOutputs.length > 0) {
    throw new Error(
      `Missing ${missingOutputs.length} compiled JS file(s) under packages/*/dist/ (e.g. ${missingOutputs.slice(0, 3).join(', ')}). ${REBUILD_HINT}`,
    );
  }
  if (emptyOutputs.length > 0) {
    throw new Error(
      `Empty compiled JS file(s) under packages/*/dist/ (e.g. ${emptyOutputs.slice(0, 3).join(', ')}). ${REBUILD_HINT}`,
    );
  }
  if (inputs.maxMtimeMs > minOutputMtimeMs) {
    throw new Error(
      `Stale packages/*/dist/: source file ${inputs.newestFileRel} is ${formatAgeMs(inputs.maxMtimeMs - minOutputMtimeMs)} newer than compiled JS. ${REBUILD_HINT}`,
    );
  }

  // Check for orphan .js files outside recorded outputs (excluding cli/dist/ctx-bundle).
  for (const item of srcPackages) {
    const jsFiles = item.jsFiles ?? walkJsSorted(item.distDir, ctxBundleExclude);
    const orphans = [];
    for (const jsFile of jsFiles) {
      if (!expectedOutAbsSet.has(path.resolve(jsFile))) {
        orphans.push(toPosixRel(root, jsFile));
      }
    }
    if (orphans.length > 0) {
      throw new Error(
        `Stale packages/${item.pkg}/dist/: found ${orphans.length} orphan compiled JS file(s) without matching build output (e.g. ${orphans.slice(0, 3).join(', ')}). ${REBUILD_HINT}`,
      );
    }
  }

  // Verify ctx-bundle entry, chunks, and `.meta.json`.
  const bundleDir = path.join(packagesDir, 'cli', 'dist', 'ctx-bundle');
  const ctxBundleEntry = path.join(bundleDir, 'index.js');
  if (!fs.existsSync(ctxBundleEntry)) {
    throw new Error(
      `Missing packages/cli/dist/ctx-bundle/index.js (required by packages/cli/bin/ctx in immutable releases). Run \`LEAF_REQUIRE_CTX_BUNDLE=1 npm run build:dist\` (or \`npm run build\`).`,
    );
  }
  const bundleStat = fs.statSync(ctxBundleEntry);
  if (!bundleStat.isFile() || bundleStat.size === 0) {
    throw new Error(
      `Invalid or empty packages/cli/dist/ctx-bundle/index.js. Run \`LEAF_REQUIRE_CTX_BUNDLE=1 npm run build:dist\` (or \`npm run build\`).`,
    );
  }
  const chunkInfo = collectCtxBundleChunkStats(bundleDir);
  if (!chunkInfo) {
    throw new Error(
      `Incomplete packages/cli/dist/ctx-bundle/: missing referenced chunk(s). ${REBUILD_HINT}`,
    );
  }
  noteStat(bundleStat);
  treeStatsHash.update(`BE\0${bundleStat.size}:${bundleStat.mtimeMs}:${bundleStat.ctimeMs}\0`);
  for (const { relChunk, chunkStat } of chunkInfo.chunks) {
    noteStat(chunkStat);
    treeStatsHash.update(`BC\0${relChunk}\0${chunkStat.size}:${chunkStat.mtimeMs}:${chunkStat.ctimeMs}\0`);
  }

  const bundleMetaPath = path.join(bundleDir, '.meta.json');
  const bundleMetaStat = fs.statSync(bundleMetaPath, { throwIfNoEntry: false });
  const meta = bundleMetaStat?.isFile() ? readJsonFile(bundleMetaPath) : null;
  if (!meta || meta.version !== 1 || typeof meta.fileCount !== 'number' || typeof meta.sumSize !== 'number') {
    throw new Error(
      `Missing or invalid packages/cli/dist/ctx-bundle/.meta.json; cannot verify ctx-bundle freshness. ${REBUILD_HINT}`,
    );
  }
  noteStat(bundleMetaStat);
  treeStatsHash.update(
    `BM\0${bundleMetaStat.size}:${bundleMetaStat.mtimeMs}:${bundleMetaStat.ctimeMs}\0`,
  );

  const watched = collectWatchedSummary(root, tsFilesByPkg, statCache);
  for (const pkgJson of watched.watchedPkgJsons) {
    const st = statCache.get(pkgJson);
    noteStat(st);
    treeStatsHash.update(`PJ\0${toPosixRel(root, pkgJson)}\0${st.size}:${st.mtimeMs}:${st.ctimeMs}\0`);
  }
  if (watched.maxMtimeMs > bundleStat.mtimeMs) {
    throw new Error(
      `Stale packages/cli/dist/ctx-bundle/index.js: source inputs are ${formatAgeMs(watched.maxMtimeMs - bundleStat.mtimeMs)} newer than the bundle. ${REBUILD_HINT}`,
    );
  }
  if (watched.fileCount !== meta.fileCount || watched.sumSize !== meta.sumSize) {
    throw new Error(
      `Stale packages/cli/dist/ctx-bundle/index.js: watched source fingerprint mismatch (fileCount ${watched.fileCount} vs ${meta.fileCount}, sumSize ${watched.sumSize} vs ${meta.sumSize}). ${REBUILD_HINT}`,
    );
  }
  if (meta.packagesManifest && typeof meta.packagesManifest === 'object') {
    for (const pkg of Object.keys(meta.packagesManifest).sort(compareAscii)) {
      if (!srcPkgNames.has(pkg)) {
        throw new Error(
          `Stale packages/*/dist/: built manifest references removed package "${pkg}". ${REBUILD_HINT}`,
        );
      }
    }
  }

  const checkedPackages = srcPackages.length;
  const checkedFiles = verifiedOutputs.length;
  const buildScriptSha256 = getBuildScriptSha256();
  const treeStatsSha256 = treeStatsHash.digest('hex');
  const useCheckCache = options.useCheckCache !== false;
  const cacheEnv = options.env ?? process.env;
  const cacheFile = useCheckCache ? resolveCheckCacheFile(root, cacheEnv) : null;
  const memKey = `${cacheFile ?? 'mem'}\0${root}`;

  if (useCheckCache) {
    const cached = readCheckCache(cacheFile, memKey);
    if (
      cached &&
      cached.buildScriptSha256 === buildScriptSha256 &&
      cached.treeStatsSha256 === treeStatsSha256 &&
      maxObservedCtimeMs < cached.writtenAtMs - RACY_FS_WINDOW_MS &&
      Math.abs(maxObservedMtimeMs - cached.writtenAtMs) > RACY_FS_WINDOW_MS &&
      checkNowMs - maxObservedCtimeMs > RACY_FS_WINDOW_MS
    ) {
      if (!cached.ok) {
        const err = new Error(cached.error);
        err.cacheHit = 'negative';
        err.contentFilesHashed = 0;
        throw err;
      }
      return {
        checkedPackages,
        checkedFiles,
        ctxBundleChecked: true,
        ctxBundleBytes: bundleStat.size,
        contentFilesHashed: 0,
        cacheHit: 'positive',
        detail: `packages/*/dist (${checkedPackages} pkg, ${checkedFiles} code-split outputs) and ctx-bundle (${bundleStat.size} bytes) fresh`,
      };
    }
  }

  const canWriteCache =
    useCheckCache &&
    checkNowMs - maxObservedCtimeMs > RACY_FS_WINDOW_MS &&
    Math.abs(checkNowMs - maxObservedMtimeMs) > RACY_FS_WINDOW_MS;

  const failAndCache = (message) => {
    if (canWriteCache && contentFilesHashed > 0) {
      writeCheckCache(cacheFile, memKey, {
        version: CHECK_CACHE_VERSION,
        buildScriptSha256,
        treeStatsSha256,
        writtenAtMs: checkNowMs,
        ok: false,
        error: message,
      });
    }
    const err = new Error(message);
    err.cacheHit = 'none';
    err.contentFilesHashed = contentFilesHashed;
    throw err;
  };

  let anySourceRacy = false;
  for (const filePath of inputs.inputFiles) {
    const st = statCache.get(filePath);
    if (isRacySourceStat(st, buildMetaStat.mtimeMs, buildMetaStat.ctimeMs)) {
      anySourceRacy = true;
      break;
    }
  }

  const stampValid =
    buildMeta.buildScriptSha256 === buildScriptSha256 &&
    buildMeta.sourceStatsSha256 === inputs.sourceStatsSha256 &&
    allOutputStatsMatch &&
    !anySourceRacy &&
    !anyOutputRacy;

  // Verify output bytes if output stats drifted or are in the racy window.
  if (!allOutputStatsMatch || anyOutputRacy) {
    for (const { relOut, absOut, st, rec } of verifiedOutputs) {
      const statsMatch = st.size === rec.size && st.mtimeMs === rec.mtimeMs && st.ctimeMs === rec.ctimeMs;
      const racy = Math.abs(checkNowMs - st.ctimeMs) <= RACY_FS_WINDOW_MS;
      if (statsMatch && !racy) continue;
      const actualOutSha = sha256Buffer(readFileCached(absOut, trackedContentCache));
      if (actualOutSha !== rec.sha256) {
        failAndCache(`Stale ${relOut}: compiled output SHA-256 mismatch. ${REBUILD_HINT}`);
      }
    }
  }

  // Verify source content hashes when stamp fast path does not prove equality.
  if (!stampValid) {
    for (const { pkg, tsFiles } of srcPackages) {
      const expected = buildMeta.packages[pkg];
      const actual = computePackageSourceEntry(root, tsFiles, trackedContentCache);
      if (
        !expected ||
        expected.fileCount !== actual.fileCount ||
        expected.sumSize !== actual.sumSize ||
        expected.sha256 !== actual.sha256
      ) {
        const builtSha = typeof expected?.sha256 === 'string' ? expected.sha256.slice(0, 12) : 'missing';
        failAndCache(
          `Stale packages/${pkg}/dist/: source manifest mismatch (built ${builtSha}, current ${actual.sha256.slice(0, 12)}). ${REBUILD_HINT}`,
        );
      }
    }
    const { sourceSha256 } = computeAllInputsContentSha256(root, inputs.inputFiles, trackedContentCache);
    if (sourceSha256 !== buildMeta.sourceSha256) {
      failAndCache(`Stale packages/*/dist/: source manifest mismatch. ${REBUILD_HINT}`);
    }
  }

  // Verify ctx-bundle sourceSha256 and ctxInputsSha256.
  const watchedStatsMatch =
    Boolean(meta.watchedStatsSha256) && meta.watchedStatsSha256 === watched.watchedStatsSha256;
  let watchedPkgJsonRacy = false;
  for (const pkgJson of watched.watchedPkgJsons) {
    if (isRacySourceStat(statCache.get(pkgJson), bundleMetaStat.mtimeMs, bundleMetaStat.ctimeMs)) {
      watchedPkgJsonRacy = true;
      break;
    }
  }
  const canTrustCtxStats =
    stampValid &&
    watchedStatsMatch &&
    !watchedPkgJsonRacy &&
    meta.buildScriptSha256 === buildScriptSha256;

  if (meta.sourceSha256 && !canTrustCtxStats) {
    const actualSourceSha256 = computeWatchedSourceSha256(root, watched.watchedEntries, trackedContentCache);
    if (actualSourceSha256 !== meta.sourceSha256) {
      failAndCache(
        `Stale packages/cli/dist/ctx-bundle/index.js: watched source SHA-256 mismatch. ${REBUILD_HINT}`,
      );
    }
  }

  if (Array.isArray(meta.ctxInputs) && typeof meta.ctxInputsSha256 === 'string' && meta.ctxInputsSha256) {
    let currentCtxStatsSha256;
    let ctxRacy = false;
    try {
      currentCtxStatsSha256 = hashCtxInputsStatsFromCache(root, meta.ctxInputs, statCache);
      for (const rel of meta.ctxInputs) {
        if (isRacySourceStat(statCached(path.join(root, rel), statCache), bundleMetaStat.mtimeMs, bundleMetaStat.ctimeMs)) {
          ctxRacy = true;
        }
      }
    } catch {
      failAndCache(
        `Stale packages/cli/dist/ctx-bundle/index.js: missing ctx input source file. ${REBUILD_HINT}`,
      );
    }
    const ctxStatsMatch = Boolean(meta.ctxStatsSha256) && currentCtxStatsSha256 === meta.ctxStatsSha256;
    if (!ctxStatsMatch || ctxRacy) {
      const actualCtxSha = hashCtxInputsFromCache(root, meta.ctxInputs, trackedContentCache);
      if (actualCtxSha !== meta.ctxInputsSha256) {
        failAndCache(
          `Stale packages/cli/dist/ctx-bundle/index.js: watched source SHA-256 mismatch. ${REBUILD_HINT}`,
        );
      }
    }
  }

  if (canWriteCache && contentFilesHashed > 0) {
    writeCheckCache(cacheFile, memKey, {
      version: CHECK_CACHE_VERSION,
      buildScriptSha256,
      treeStatsSha256,
      writtenAtMs: checkNowMs,
      ok: true,
      error: null,
    });
  }

  return {
    checkedPackages,
    checkedFiles,
    ctxBundleChecked: true,
    ctxBundleBytes: bundleStat.size,
    contentFilesHashed,
    cacheHit: contentFilesHashed === 0 ? 'package-stamp' : 'none',
    detail: `packages/*/dist (${checkedPackages} pkg, ${checkedFiles} code-split outputs) and ctx-bundle (${bundleStat.size} bytes) fresh`,
  };
}

export async function runBuildDist(options = {}) {
  const t0 = performance.now();
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const packagesDir = path.join(repoRoot, 'packages');
  if (options.check) {
    return verifySourceDistFreshness(repoRoot, options);
  }

  const forceRebuild =
    options.force ??
    (process.argv.includes('--force') || process.env.LEAF_BUILD_DIST_FORCE === '1');
  const quiet = options.quiet ?? false;
  const buildScriptSha256 = getBuildScriptSha256();
  const buildMetaPath = path.join(packagesDir, 'cli', 'dist', BUILD_META_FILENAME);
  const bundleMetaPath = path.join(packagesDir, 'cli', 'dist', 'ctx-bundle', '.meta.json');

  const existingBuild = forceRebuild
    ? null
    : readExistingBuildMeta(buildMetaPath, buildScriptSha256, BUILD_META_VERSION);
  const prevBuildMeta =
    existingBuild?.meta?.mode === 'esbuild-split' ? existingBuild.meta : null;
  const existingBundle = forceRebuild ? null : readExistingBuildMeta(bundleMetaPath, buildScriptSha256, 1);
  const prevBundleMeta = existingBundle?.meta ?? null;

  const statCache = new Map();
  const contentCache = new Map();
  const tsFilesByPkg = new Map();
  const prunedPackages = new Set();
  let totalModules = 0;
  let removedCount = 0;
  let timestampHealedCount = 0;

  const pkgEntries = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => compareAscii(a.name, b.name));

  const srcPkgList = [];
  const emptySrcDistDirs = [];
  for (const entry of pkgEntries) {
    const pkg = entry.name;
    const srcDir = path.join(packagesDir, pkg, 'src');
    const distDir = path.join(packagesDir, pkg, 'dist');
    const tsFiles = fs.existsSync(srcDir) ? walkTsSorted(srcDir) : [];
    if (tsFiles.length === 0) {
      if (fs.existsSync(distDir)) emptySrcDistDirs.push({ pkg, distDir });
      continue;
    }
    tsFilesByPkg.set(pkg, tsFiles);
    totalModules += tsFiles.length;
    srcPkgList.push({ pkg, srcDir, distDir, tsFiles });
  }

  // Prune orphan dist directories belonging to removed/empty-src packages.
  if (srcPkgList.length > 0) {
    for (const { pkg, distDir } of emptySrcDistDirs) {
      fs.rmSync(distDir, { recursive: true, force: true });
      const pkgDir = path.dirname(distDir);
      try {
        if (fs.readdirSync(pkgDir).length === 0) fs.rmdirSync(pkgDir);
      } catch {
        // Leave non-empty package directories intact
      }
      prunedPackages.add(pkg);
      removedCount += 1;
    }
  }

  const entryPoints = discoverDistEntryPoints(repoRoot, srcPkgList);
  // Keep narrow security-policy subpath exports as standalone bundles. Including
  // them in the shared split build adds their private helper graph to unrelated
  // entrypoints, which defeats the purpose of the narrow exports.
  const standalonePolicyEntryPoints = Object.fromEntries(
    Object.entries(entryPoints).filter(([outKey]) => outKey.startsWith('platform/dist/security-policy/')),
  );
  for (const outKey of Object.keys(standalonePolicyEntryPoints)) delete entryPoints[outKey];
  const entryRelMap = {};
  for (const [k, absSrc] of Object.entries(entryPoints)) {
    entryRelMap[k] = toPosixRel(repoRoot, absSrc);
  }
  const externals = collectExternalDeps(repoRoot, srcPkgList);
  const inputs = collectAllBuildInputs(repoRoot, srcPkgList, statCache);
  const nowMs = Date.now();
  const ctxBundleExclude = new Set(['ctx-bundle']);

  // Check whether the existing code-split dist outputs can be reused verbatim or healed in place.
  let reusedDistBundle = false;
  let emittedCount = 0;
  let nextOutputs = null;
  let verifiedManifestByPkg = null;
  let currentSourceSha256 = null;
  let currentFileShaByRel = null;
  const changedPackages = new Set(prunedPackages);
  const changedSourceRels = new Set();
  const deletedSourceRels = new Set();

  if (
    prevBuildMeta &&
    prunedPackages.size === 0 &&
    sameEntryPointsMap(entryRelMap, prevBuildMeta.entryPoints) &&
    prevBuildMeta.outputs &&
    typeof prevBuildMeta.outputs === 'object'
  ) {
    const expectedOutSet = new Set();
    let allOutputsExist = true;
    let allOutputStatsMatch = true;
    let anyOutputRacy = false;
    let anyOutputOlderThanSource = false;
    const prevOutEntries = Object.entries(prevBuildMeta.outputs);

    for (const [relOut, rec] of prevOutEntries) {
      const absOut = path.join(repoRoot, ...relOut.split('/'));
      expectedOutSet.add(path.resolve(absOut));
      const st = fs.statSync(absOut, { throwIfNoEntry: false });
      if (!st?.isFile() || st.size === 0 || st.size !== rec.size) {
        allOutputsExist = false;
        break;
      }
      if (st.mtimeMs !== rec.mtimeMs || st.ctimeMs !== rec.ctimeMs) allOutputStatsMatch = false;
      if (Math.abs(nowMs - st.ctimeMs) <= RACY_FS_WINDOW_MS) anyOutputRacy = true;
      if (st.mtimeMs <= inputs.maxMtimeMs || st.ctimeMs < inputs.maxCtimeMs) anyOutputOlderThanSource = true;
    }

    // Check for any orphan `.js` files outside recorded outputs.
    let hasOrphans = false;
    if (allOutputsExist) {
      for (const { distDir } of srcPkgList) {
        for (const jsFile of walkJsSorted(distDir, ctxBundleExclude)) {
          if (!expectedOutSet.has(path.resolve(jsFile))) {
            hasOrphans = true;
            break;
          }
        }
        if (hasOrphans) break;
      }
    }

    if (allOutputsExist && !hasOrphans) {
      let anySourceRacy = false;
      if (existingBuild) {
        for (const filePath of inputs.inputFiles) {
          if (isRacySourceStat(statCache.get(filePath), existingBuild.metaMtimeMs, existingBuild.metaCtimeMs)) {
            anySourceRacy = true;
            break;
          }
        }
      }

      if (
        prevBuildMeta.sourceStatsSha256 === inputs.sourceStatsSha256 &&
        allOutputStatsMatch &&
        !anySourceRacy &&
        !anyOutputRacy &&
        !anyOutputOlderThanSource
      ) {
        reusedDistBundle = true;
        nextOutputs = prevBuildMeta.outputs;
        verifiedManifestByPkg = prevBuildMeta.packages;
        currentSourceSha256 = prevBuildMeta.sourceSha256;
        currentFileShaByRel = prevBuildMeta.sourceFiles ?? null;
      } else {
        // Content-hash confirmation path (CoW timestamp shifts, touches, racy window).
        const hashed = computeAllInputsContentSha256(repoRoot, inputs.inputFiles, contentCache);
        currentSourceSha256 = hashed.sourceSha256;
        currentFileShaByRel = hashed.fileShaByRel;
        if (currentSourceSha256 === prevBuildMeta.sourceSha256) {
          let allOutBytesMatch = true;
          const updatedOutputs = {};
          for (const [relOut, rec] of prevOutEntries) {
            const absOut = path.join(repoRoot, ...relOut.split('/'));
            let st = fs.statSync(absOut);
            const statsMatch = st.mtimeMs === rec.mtimeMs && st.ctimeMs === rec.ctimeMs && !anyOutputRacy;
            if (!statsMatch) {
              const outSha = sha256Buffer(fs.readFileSync(absOut));
              if (outSha !== rec.sha256) {
                allOutBytesMatch = false;
                break;
              }
            }
            if (st.mtimeMs <= inputs.maxMtimeMs || st.ctimeMs < inputs.maxCtimeMs) {
              const bumped = new Date(Math.max(Date.now(), Math.ceil(inputs.maxMtimeMs) + 10));
              fs.utimesSync(absOut, bumped, bumped);
              st = fs.statSync(absOut);
              timestampHealedCount += 1;
            }
            updatedOutputs[relOut] = {
              size: st.size,
              sha256: rec.sha256,
              mtimeMs: st.mtimeMs,
              ctimeMs: st.ctimeMs,
            };
          }
          if (allOutBytesMatch) {
            reusedDistBundle = true;
            nextOutputs = updatedOutputs;
            verifiedManifestByPkg = prevBuildMeta.packages;
            writeJsonAtomic(buildMetaPath, {
              ...prevBuildMeta,
              gitHead: readGitHeadSnapshot(repoRoot),
              sourceStatsSha256: inputs.sourceStatsSha256,
              maxSourceMtimeMs: inputs.maxMtimeMs,
              maxSourceCtimeMs: inputs.maxCtimeMs,
              outputs: updatedOutputs,
              builtAtMs: Date.now(),
            });
          }
        }
      }
    }
  }

  if (!reusedDistBundle) {
    const esbuild = await resolveEsbuild();
    if (!esbuild) {
      throw new Error('build:dist: esbuild is required to build packages/*/dist (not found in node_modules)');
    }

    if (!currentFileShaByRel) {
      const hashed = computeAllInputsContentSha256(repoRoot, inputs.inputFiles, contentCache);
      currentSourceSha256 = hashed.sourceSha256;
      currentFileShaByRel = hashed.fileShaByRel;
    }

    // Determine exact changed/deleted source files & packages vs previous build metadata.
    const prevSourceFiles = prevBuildMeta?.sourceFiles ?? null;
    if (prevSourceFiles) {
      for (const [rel, sha] of Object.entries(currentFileShaByRel)) {
        if (prevSourceFiles[rel] !== sha) {
          changedSourceRels.add(rel);
          const pkgMatch = /^packages\/([^/]+)\//.exec(rel);
          if (pkgMatch) changedPackages.add(pkgMatch[1]);
        }
      }
      for (const prevRel of Object.keys(prevSourceFiles)) {
        if (!(prevRel in currentFileShaByRel)) {
          deletedSourceRels.add(prevRel);
          const pkgMatch = /^packages\/([^/]+)\//.exec(prevRel);
          if (pkgMatch) changedPackages.add(pkgMatch[1]);
        }
      }
    } else {
      for (const { pkg } of srcPkgList) changedPackages.add(pkg);
      for (const rel of Object.keys(currentFileShaByRel)) changedSourceRels.add(rel);
    }

    // Build source -> distRel map so main-module guards survive code-splitting.
    const entrySourceToDistRel = new Map();
    for (const [outKey, absSrc] of Object.entries(entryPoints)) {
      entrySourceToDistRel.set(absSrc, `packages/${outKey}.js`);
    }

    // Pre-create dist directories before esbuild runs (preserves umask / POSIX ACLs).
    for (const { distDir } of srcPkgList) {
      fs.mkdirSync(distDir, { recursive: true });
    }
    fs.mkdirSync(path.join(packagesDir, 'cli', 'dist', '_chunks'), { recursive: true });

    let result;
    try {
      result = await esbuild.build({
        absWorkingDir: repoRoot,
        entryPoints,
        outdir: packagesDir,
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'node',
        target: 'node24',
        treeShaking: true,
        minify: true,
        preserveSymlinks: true,
        conditions: ['@leaf/source'],
        chunkNames: 'cli/dist/_chunks/[name]-[hash]',
        external: externals,
        metafile: true,
        plugins: [createWorkspaceSourcePlugin(repoRoot, entrySourceToDistRel)],
      });
      if (Object.keys(standalonePolicyEntryPoints).length > 0) {
        const narrowResult = await esbuild.build({
          absWorkingDir: repoRoot,
          entryPoints: standalonePolicyEntryPoints,
          outdir: packagesDir,
          bundle: true,
          splitting: false,
          format: 'esm',
          platform: 'node',
          target: 'node24',
          treeShaking: true,
          minify: true,
          preserveSymlinks: true,
          conditions: ['@leaf/source'],
          external: externals,
          metafile: true,
          plugins: [createWorkspaceSourcePlugin(repoRoot, entrySourceToDistRel)],
        });
        result.metafile = {
          ...result.metafile,
          outputs: { ...result.metafile?.outputs, ...narrowResult.metafile?.outputs },
        };
      }
    } finally {
      await esbuild.stop();
    }

    const expectedOutSet = new Set([path.resolve(buildMetaPath)]);
    const outputRecords = {};
    const distCountByPkg = new Map();

    const metaOutputs = result.metafile?.outputs ?? {};
    const referencedOutputs = new Set();
    for (const outMeta of Object.values(metaOutputs)) {
      for (const imp of outMeta.imports ?? []) {
        if (imp.path) referencedOutputs.add(path.resolve(repoRoot, imp.path));
      }
    }

    const metaOutputKeys = Object.keys(metaOutputs).sort(compareAscii);
    for (const rawKey of metaOutputKeys) {
      const absOut = path.resolve(repoRoot, rawKey);
      const relOut = toPosixRel(repoRoot, absOut);
      if (!relOut.startsWith('packages/')) continue;
      let st = fs.statSync(absOut);
      if (st.size === 0) {
        if (relOut.includes('/_chunks/') && !referencedOutputs.has(absOut)) {
          fs.rmSync(absOut, { force: true });
          continue;
        }
        fs.writeFileSync(absOut, 'export {};\n', 'utf8');
        st = fs.statSync(absOut);
      }
      expectedOutSet.add(absOut);
      if (st.mtimeMs <= inputs.maxMtimeMs || st.ctimeMs < inputs.maxCtimeMs) {
        const bumped = new Date(Math.max(Date.now(), Math.ceil(inputs.maxMtimeMs) + 10));
        fs.utimesSync(absOut, bumped, bumped);
        st = fs.statSync(absOut);
      }
      outputRecords[relOut] = {
        size: st.size,
        sha256: sha256Buffer(fs.readFileSync(absOut)),
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      };
      const pkgMatch = /^packages\/([^/]+)\/dist\//.exec(relOut);
      if (pkgMatch) {
        distCountByPkg.set(pkgMatch[1], (distCountByPkg.get(pkgMatch[1]) ?? 0) + 1);
      }
    }

    // Prune stale chunks & orphan JS files across all packages (preserving cli/dist/ctx-bundle).
    for (const { pkg, distDir } of srcPkgList) {
      removedCount += pruneOrphanDistFiles(distDir, expectedOutSet, pkg === 'cli' ? 'ctx-bundle' : null);
      ensureGroupWritableSubdirs(distDir, path.dirname(distDir));
    }

    // Remove legacy per-package `.meta.json` stamps left over from pre-S3-A builds.
    for (const { distDir } of srcPkgList) {
      const legacyMeta = path.join(distDir, '.meta.json');
      if (fs.existsSync(legacyMeta)) {
        try {
          fs.unlinkSync(legacyMeta);
        } catch {
          // ignore
        }
      }
    }

    verifiedManifestByPkg = {};
    for (const { pkg, tsFiles } of srcPkgList) {
      const entry = computePackageSourceEntry(repoRoot, tsFiles, contentCache);
      verifiedManifestByPkg[pkg] = {
        ...entry,
        distFileCount: distCountByPkg.get(pkg) ?? 0,
      };
    }

    nextOutputs = outputRecords;
    emittedCount = Object.keys(outputRecords).length;

    writeJsonAtomic(buildMetaPath, {
      version: BUILD_META_VERSION,
      mode: 'esbuild-split',
      buildScriptSha256,
      gitHead: readGitHeadSnapshot(repoRoot),
      entryPoints: entryRelMap,
      packages: verifiedManifestByPkg,
      sourceStatsSha256: inputs.sourceStatsSha256,
      sourceSha256: currentSourceSha256,
      sourceFiles: currentFileShaByRel,
      maxSourceMtimeMs: inputs.maxMtimeMs,
      maxSourceCtimeMs: inputs.maxCtimeMs,
      outputs: outputRecords,
      builtAtMs: Date.now(),
    });
  }

  // Decide whether standalone `packages/cli/dist/ctx-bundle` can be reused or must be rebuilt.
  const reusableBundle = prevBundleMeta
    ? canReuseCtxBundle(
        repoRoot,
        prevBundleMeta,
        existingBundle.metaMtimeMs,
        existingBundle.metaCtimeMs,
        changedSourceRels,
        deletedSourceRels,
        changedPackages,
        tsFilesByPkg,
        statCache,
        contentCache,
      )
    : null;

  if (reusableBundle) {
    const prevManifestKeys = Object.keys(prevBundleMeta.packagesManifest ?? {}).sort(compareAscii);
    const currentPkgKeys = [...tsFilesByPkg.keys()].sort(compareAscii);
    const pkgListChanged =
      prevManifestKeys.length !== currentPkgKeys.length ||
      prevManifestKeys.some((k, idx) => k !== currentPkgKeys[idx]);
    const statsAnyChanged = currentPkgKeys.some(
      (pkg) => prevBundleMeta.packagesStats?.[pkg] !== inputs.pkgStatsByPkg[pkg],
    );
    const manifestAnyChanged = currentPkgKeys.some((pkg) => {
      const prev = prevBundleMeta.packagesManifest?.[pkg];
      const next = verifiedManifestByPkg[pkg];
      return (
        !prev ||
        prev.fileCount !== next.fileCount ||
        prev.distFileCount !== next.distFileCount ||
        prev.sumSize !== next.sumSize ||
        prev.sha256 !== next.sha256
      );
    });
    const sourceShaChanged = reusableBundle.nextSourceSha256 !== prevBundleMeta.sourceSha256;
    const bundleNeedsMtimeBump = reusableBundle.entryStat.mtimeMs <= reusableBundle.maxWatchedMtimeMs;

    if (
      reusedDistBundle &&
      changedPackages.size === 0 &&
      prunedPackages.size === 0 &&
      !pkgListChanged &&
      !statsAnyChanged &&
      !manifestAnyChanged &&
      !sourceShaChanged &&
      reusableBundle.statsMatch &&
      !bundleNeedsMtimeBump
    ) {
      if (!quiet) {
        console.error(
          `build:dist: all ${Object.keys(nextOutputs).length} code-split outputs and ctx-bundle are up to date (cached in ${(performance.now() - t0).toFixed(0)}ms)`,
        );
      }
      return {
        totalModules,
        outputCount: Object.keys(nextOutputs).length,
        emittedCount: 0,
        timestampHealedCount,
        removedCount,
        reusedDistBundle: true,
        reusedCtxBundle: true,
        rebuiltPackages: [],
        prunedPackages: [],
        wallMs: performance.now() - t0,
      };
    }

    // Non-ctx files changed (or timestamps shifted with identical content):
    // refresh ctx-bundle `.meta.json` without re-running esbuild.
    const entryOut = path.join(reusableBundle.bundleDir, 'index.js');
    if (bundleNeedsMtimeBump) {
      const bumped = new Date(Math.max(Date.now(), Math.ceil(reusableBundle.maxWatchedMtimeMs) + 10));
      fs.utimesSync(entryOut, bumped, bumped);
    }
    const finalMtimeMs = fs.statSync(entryOut).mtimeMs;
    writeJsonAtomic(bundleMetaPath, {
      ...prevBundleMeta,
      gitHead: readGitHeadSnapshot(repoRoot),
      fileCount: reusableBundle.watched.fileCount,
      maxMtimeMs: reusableBundle.watched.maxMtimeMs,
      maxDirMtimeMs: reusableBundle.watched.maxDirMtimeMs,
      sumMtimeFloor: reusableBundle.watched.sumMtimeFloor,
      sumSize: reusableBundle.watched.sumSize,
      sourceSha256: reusableBundle.nextSourceSha256,
      buildScriptSha256,
      packagesManifest: verifiedManifestByPkg,
      packagesStats: inputs.pkgStatsByPkg,
      watchedStatsSha256: reusableBundle.watched.watchedStatsSha256,
      ctxStatsSha256: reusableBundle.currentCtxStatsSha256,
      bundleMtimeMs: finalMtimeMs,
    });

    if (!quiet) {
      const healNote = timestampHealedCount ? `, healed ${timestampHealedCount} timestamps` : '';
      const pruneNote = removedCount ? ` (pruned ${removedCount})` : '';
      console.error(
        `build:dist: emitted ${emittedCount} code-split outputs${pruneNote}${healNote} in ${(performance.now() - t0).toFixed(0)}ms (reused fresh ctx-bundle)`,
      );
    }
    return {
      totalModules,
      outputCount: Object.keys(nextOutputs).length,
      emittedCount,
      timestampHealedCount,
      removedCount,
      reusedDistBundle,
      reusedCtxBundle: true,
      rebuiltPackages: [...changedPackages].sort(compareAscii),
      prunedPackages: [...prunedPackages].sort(compareAscii),
      wallMs: performance.now() - t0,
    };
  }

  if (!quiet) {
    const totalOutBytes = Object.values(nextOutputs).reduce((acc, o) => acc + o.size, 0);
    const pruneNote = removedCount ? ` (pruned ${removedCount})` : '';
    console.error(
      `build:dist: bundled ${Object.keys(entryPoints).length} entrypoints -> ${Object.keys(nextOutputs).length} code-split JS files (${(totalOutBytes / 1024 / 1024).toFixed(2)} MiB)${pruneNote} in ${(performance.now() - t0).toFixed(0)}ms`,
    );
  }

  await buildCtxBundle({
    repoRoot,
    buildScriptSha256,
    packagesStats: inputs.pkgStatsByPkg,
    packagesManifest: verifiedManifestByPkg,
    tsFilesByPkg,
    contentCache,
    statCache,
    external: externals,
    quiet,
  });

  return {
    totalModules,
    outputCount: Object.keys(nextOutputs).length,
    emittedCount,
    timestampHealedCount,
    removedCount,
    reusedDistBundle,
    reusedCtxBundle: false,
    rebuiltPackages: [...changedPackages].sort(compareAscii),
    prunedPackages: [...prunedPackages].sort(compareAscii),
    wallMs: performance.now() - t0,
  };
}

function isMainEntry(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return fileURLToPath(metaUrl) === path.resolve(process.argv[1]);
  }
}

if (isMainEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const force = args.includes('--force') || process.env.LEAF_BUILD_DIST_FORCE === '1';
  let rootArg = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--root' && args[i + 1]) {
      rootArg = args[i + 1];
      i += 1;
    } else if (args[i].startsWith('--root=')) {
      rootArg = args[i].slice('--root='.length);
    }
  }
  if (check) {
    try {
      const res = await runBuildDist({
        ...(rootArg ? { repoRoot: rootArg } : {}),
        check: true,
      });
      console.log(res.detail);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  } else {
    await runBuildDist({
      ...(rootArg ? { repoRoot: rootArg } : {}),
      force,
    });
  }
}
