#!/usr/bin/env node
/**
 * Stages a self-contained Node 24 local runtime (`leaf up`) bundle into:
 *   `apps/desktop/src-tauri/resources/runtime/`
 *
 * Packaged Tauri v2 installers (.app, .dmg, .deb, .AppImage, .msi, .exe) ship this directory
 * via `bundle.resources` (`resources/runtime/`) so double-clicking Leaf Agent on macOS, Windows,
 * or Linux starts a pure-local `Kernel + Inline Runner + Gateway + Console` stack with zero
 * monorepo checkout and zero user-directory pollution.
 */

import {
  matchesExecutableHeaderForTarget,
  MIN_BUNDLED_NODE_VERSION,
  resolveNodeBundleTarget,
  resolveRustTargetTriple,
  SUPPORTED_NODE_TARGETS,
  verifyBundledLeafProc,
  verifyBundledNode,
} from './node-target.mjs';
export { verifyBundledLeafProc };
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_SCRIPT_PATH = fileURLToPath(import.meta.url);
const SELF_SCRIPT_SHA256 = crypto
  .createHash('sha256')
  .update(fs.readFileSync(SELF_SCRIPT_PATH))
  .digest('hex');
const SCRIPT_DIR = path.dirname(SELF_SCRIPT_PATH);
export const DESKTOP_ROOT = path.resolve(SCRIPT_DIR, '..');
export const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
export const RUNTIME_STAGE_OUT = path.join(
  DESKTOP_ROOT,
  'src-tauri',
  'resources',
  'runtime',
);

const PRESERVED_ROOT_FILES = new Set(['.gitkeep', '.gitignore']);
const STRIPPED_META_FILES = new Set(['.gitkeep', '.gitignore', '.npmignore', '.ds_store']);
const NODE_MODULES_DOC_BASENAME_RE = /^(?:readme|changelog|history|contributing)(?:\.(?:mdx?|markdown|rst|txt))?$/i;
const NODE_MODULES_COMPLIANCE_BASENAME_RE = /^(?:license|licence|notice|copying)(?:[.-].*)?$/i;
const DTS_OR_BUILDINFO_RE = /\.(?:d\.[cm]?ts|tsbuildinfo)$/i;
const TS_SOURCE_RE = /\.[cm]?ts$/i;
const NON_RUNTIME_CONDITION_KEYS = new Set(['types', 'typings', 'source']);
export const DESKTOP_RUNTIME_PACKAGES = Object.freeze([
  'adapter-dingtalk',
  'adapter-feishu',
  'cli',
  'execd',
  'gateway',
  'harness',
  'kernel',
  'node',
  'platform',
  'runner',
  'store',
]);
export const REQUIRED_RUNTIME_DEPS = Object.freeze([
  '@botiverse/oar',
  // OAR needs both host packages even when launching an external Pi CLI.
  '@earendil-works/pi-ai',
  '@earendil-works/pi-coding-agent',
  // Keep the codecs next to their .wasm files, outside the JS chunks.
  '@imagemagick/magick-wasm',
  '@jsquash/webp',
  '@silvia-odwyer/photon-node',
  'undici',
]);
export const REQUIRED_BUNDLED_SKILLS = Object.freeze([
  'compact',
  'discovery',
  'issue',
  'settings',
  'skill-creator',
  'trace-xray',
]);
export const REQUIRED_GATEWAY_ASSETS = Object.freeze([
  'chart.umd.js',
]);
export const REQUIRED_HARNESS_BINS = Object.freeze([
  'leaf-oar-launcher',
  'leaf-oar-launcher.cmd',
]);
export const REQUIRED_RUNNER_PROMPTS = Object.freeze([
  'root-system-prompt.md',
  'worker-system-prompt.md',
  'shared-workspace-guide.md',
]);
export const REQUIRED_LEGAL_NOTICES = Object.freeze([
  Object.freeze({ srcRel: 'LICENSE', dstName: 'LICENSE' }),
  Object.freeze({ srcRel: 'docs/THIRD_PARTY_NOTICES.md', dstName: 'THIRD_PARTY_NOTICES.md' }),
]);
const SIDECAR_CHUNK_IMPORT_RE =
  /(?:from\s+|import\s*\(\s*|import\s+)["'](\.\/chunk-[^"'\\]+\.mjs)["']/g;
const POSIX_EXECUTABLE_HARNESS_BINS = new Set([
  'leaf-oar-launcher',
]);
export const DIST_BUILD_META_REL = path.join('packages', 'cli', 'dist', '.build-meta.json');
const DESKTOP_RUNTIME_PACKAGE_SET = new Set(DESKTOP_RUNTIME_PACKAGES);
const REQUIRED_RUNTIME_DIST_ENTRIES = Object.freeze([
  'packages/adapter-dingtalk/dist/index.js',
  'packages/adapter-feishu/dist/index.js',
  'packages/cli/dist/index.js',
  'packages/cli/dist/leaf.js',
  'packages/cli/dist/local-inline-probe.js',
  'packages/cli/dist/ctx/index.js',
  'packages/cli/dist/ctx-bundle/index.js',
  'packages/cli/dist/.build-meta.json',
  'packages/execd/dist/sandbox/seatbelt-oar-wrapper.js',
  'packages/gateway/dist/index.js',
  'packages/harness/dist/oar/envelope-launcher.js',
  'packages/harness/dist/oar/external-bridge.js',
  'packages/harness/dist/spawner/agy-ctx-body-hook.js',
  'packages/kernel/dist/index.js',
  'packages/kernel/dist/protocol/handlers/sql-read-worker.js',
  'packages/kernel/dist/protocol/handlers/system-diagnostics-worker.js',
  'packages/node/dist/remote-cas/prep-worker.js',
  'packages/platform/dist/process-envelope.js',
  'packages/platform/dist/screen-image.js',
  'packages/platform/dist/screen-image-worker.js',
  'packages/runner/dist/pi-core/pi-ai-loader.js',
  'packages/store/dist/export-worker.js',
  'packages/store/dist/gateway-search/search-worker.js',
]);

const STAGE_CACHE_SCHEMA_VERSION = 'v2';
const TARGET_PLATFORM_ARCH = Object.freeze({
  'darwin-arm64': Object.freeze({ platform: 'darwin', arch: 'arm64' }),
  'darwin-x64': Object.freeze({ platform: 'darwin', arch: 'x64' }),
  'win-x64': Object.freeze({ platform: 'win32', arch: 'x64' }),
  'linux-x64': Object.freeze({ platform: 'linux', arch: 'x64' }),
  'linux-arm64': Object.freeze({ platform: 'linux', arch: 'arm64' }),
});

function replaceCacheDirAtomically(tmpDir, targetCacheDir, isValidExistingCache, renameImpl = fs.renameSync) {
  let staleDir = null;
  try {
    if (fs.lstatSync(targetCacheDir, { throwIfNoEntry: false })) {
      if (isValidExistingCache()) {
        return false;
      }
      staleDir = `${targetCacheDir}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        renameImpl(targetCacheDir, staleDir);
      } catch {
        if (!isValidExistingCache()) {
          fs.rmSync(targetCacheDir, { recursive: true, force: true });
        }
      }
    }
    renameImpl(tmpDir, targetCacheDir);
    return true;
  } finally {
    if (staleDir) {
      fs.rmSync(staleDir, { recursive: true, force: true });
    }
  }
}

function resolveStageCacheDir(opts = {}) {
  const env = opts.env ?? process.env;
  const explicit =
    (typeof opts.cacheDir === 'string' && opts.cacheDir.trim()) ||
    (typeof env.LEAF_RUNTIME_STAGE_CACHE_DIR === 'string' &&
      env.LEAF_RUNTIME_STAGE_CACHE_DIR.trim());
  if (explicit) {
    return path.resolve(explicit);
  }
  const uidSuffix = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(os.tmpdir(), `leaf-runtime-stage-cache-${uidSuffix}`);
}

function isTruthyEnvFlag(val) {
  if (typeof val !== 'string') return false;
  const lower = val.trim().toLowerCase();
  return lower === '1' || lower === 'true' || lower === 'yes';
}

function copyDirTreeSync(srcDir, dstDir) {
  // Request independent copy-on-write files where supported. The non-FORCE
  // flag lets Node fall back to copying across volumes or on older filesystems.
  fs.cpSync(srcDir, dstDir, {
    recursive: true,
    dereference: true,
    mode: fs.constants.COPYFILE_FICLONE,
  });
}

function normalizePosixReadTraversePerms(rootDir) {
  if (process.platform === 'win32' || !fs.existsSync(rootDir)) return;
  const walk = (dir) => {
    const dirSt = fs.lstatSync(dir);
    if (dirSt.isDirectory()) {
      const nextDirMode = (dirSt.mode & 0o7777) | 0o555;
      if (nextDirMode !== (dirSt.mode & 0o7777)) fs.chmodSync(dir, nextDirMode);
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const st = fs.lstatSync(full);
        const cur = st.mode & 0o7777;
        const next = cur | (cur & 0o111 ? 0o555 : 0o444);
        if (next !== cur) fs.chmodSync(full, next);
      }
    }
  };
  walk(rootDir);
}

function isStrippedMetaBasename(name) {
  return name.startsWith('._') || STRIPPED_META_FILES.has(name.toLowerCase());
}

function quoteWindowsCmdArg(value) {
  const arg = String(value);
  if (!arg || /[\s"&|<>()^%]/.test(arg)) {
    return `"${arg.replace(/(["^])/g, '^$1')}"`;
  }
  return arg;
}

export function buildNpmSpawnSpec(npmArgs, cwd, platform, env) {
  if (platform !== 'win32') {
    return {
      command: 'npm',
      args: npmArgs,
      options: {
        cwd,
        env,
        stdio: 'inherit',
        shell: false,
      },
    };
  }

  // npm is a .cmd shim on Windows. Invoke cmd.exe explicitly so Node does not
  // concatenate an argument array through `shell: true` (DEP0190), while the
  // target package directory remains an OS-level cwd and never enters this
  // command line.
  const commandLine = ['npm.cmd', ...npmArgs].map(quoteWindowsCmdArg).join(' ');
  return {
    command: env.ComSpec || env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/c', commandLine],
    options: {
      cwd,
      env,
      stdio: 'inherit',
      shell: false,
      windowsHide: true,
    },
  };
}

export function runNpm(args, cwd = REPO_ROOT, opts = {}) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const spec = buildNpmSpawnSpec(args, cwd, platform, env);
  const res = (opts.spawnSyncImpl ?? spawnSync)(spec.command, spec.args, spec.options);
  if (res.status !== 0) {
    throw new Error(`Command failed: npm ${args.join(' ')} (exit ${res.status ?? 1})`);
  }
}

function resolveRequiredRuntimeDepSpecs(rootPkg) {
  const deps = rootPkg?.dependencies && typeof rootPkg.dependencies === 'object' ? rootPkg.dependencies : {};
  const optDeps =
    rootPkg?.optionalDependencies && typeof rootPkg.optionalDependencies === 'object'
      ? rootPkg.optionalDependencies
      : {};
  const resolved = {};
  for (const [pkgName, spec] of Object.entries(deps)) {
    if (pkgName.startsWith('@leaf/')) continue;
    if (typeof spec === 'string' && spec.trim()) {
      resolved[pkgName] = spec.trim();
    }
  }
  for (const pkgName of REQUIRED_RUNTIME_DEPS) {
    const spec = deps[pkgName] ?? optDeps[pkgName];
    if (typeof spec !== 'string' || !spec.trim()) {
      throw new Error(
        `Root package.json is missing required runtime dependency "${pkgName}" in dependencies/optionalDependencies.`,
      );
    }
    resolved[pkgName] = spec.trim();
  }
  return resolved;
}

function matchesNpmConstraintList(list, actual) {
  if (!Array.isArray(list) || list.length === 0) return true;
  const entries = list
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim());
  if (entries.length === 0) return true;
  if (entries.includes(`!${actual}`)) return false;
  const positives = entries.filter((item) => !item.startsWith('!'));
  if (positives.length === 0) return true;
  return positives.includes(actual) || positives.includes('any');
}

export function matchesPackagePlatform(pkg, targetPlatform, targetArch, targetLibc) {
  if (!pkg || typeof pkg !== 'object') return true;
  if (
    !matchesNpmConstraintList(pkg.os, targetPlatform) ||
    !matchesNpmConstraintList(pkg.cpu, targetArch)
  ) {
    return false;
  }
  if (targetLibc && Array.isArray(pkg.libc) && pkg.libc.length > 0) {
    return matchesNpmConstraintList(pkg.libc, targetLibc);
  }
  return true;
}

export function matchesNativeBinaryForTarget(filePath, target) {
  const normalizedTarget = resolveNodeBundleTarget({ target, env: {} });
  if (matchesExecutableHeaderForTarget(filePath, normalizedTarget)) {
    return true;
  }
  if (!normalizedTarget.startsWith('darwin-')) {
    return false;
  }
  // Support macOS Universal2 (Fat Mach-O) native .node addons containing arm64 + x86_64 slices.
  const header = Buffer.alloc(512);
  let bytesRead = 0;
  const fd = fs.openSync(filePath, 'r');
  try {
    bytesRead = fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (bytesRead < 28) return false;
  const magic = header.readUInt32BE(0);
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return false;
  const nfatArch = header.readUInt32BE(4);
  if (nfatArch < 1 || nfatArch > 16) return false;
  const stride = magic === 0xcafebabf ? 32 : 20;
  const expectedCpuType = normalizedTarget.endsWith('-arm64') ? 0x0100000c : 0x01000007;
  for (let i = 0; i < nfatArch; i += 1) {
    const offset = 8 + i * stride;
    if (offset + 4 > bytesRead) break;
    if (header.readUInt32BE(offset) === expectedCpuType) {
      return true;
    }
  }
  return false;
}

export function verifyStagedNodeModulesNativeBinaries(nodeModulesDir, target) {
  const normalizedTarget = resolveNodeBundleTarget({ target, env: {} });
  const addonFiles = [];
  if (!fs.existsSync(nodeModulesDir)) {
    return { target: normalizedTarget, addonFiles };
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.node')) {
        const rel = path.relative(nodeModulesDir, full).replaceAll('\\', '/');
        if (!matchesNativeBinaryForTarget(full, normalizedTarget)) {
          throw new Error(
            `Staged runtime contains incompatible native addon for target ${normalizedTarget}: node_modules/${rel}`,
          );
        }
        addonFiles.push(rel);
      }
    }
  };
  walk(nodeModulesDir);
  addonFiles.sort();
  return { target: normalizedTarget, addonFiles };
}

function resolvePackageDirFrom(depName, fromLogicalDir, sourceRoot, sourceNodeModulesDir) {
  let cur = fromLogicalDir;
  while (true) {
    if (path.basename(cur) !== 'node_modules') {
      const cand = path.join(cur, 'node_modules', ...depName.split('/'));
      const pkgJsonPath = path.join(cand, 'package.json');
      if (fs.existsSync(pkgJsonPath)) {
        const relInstallPath = path.relative(sourceNodeModulesDir, cand).replaceAll('\\', '/');
        return {
          logicalDir: cand,
          realDir: fs.realpathSync(cand),
          relInstallPath,
        };
      }
    }
    if (cur === sourceRoot) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function collectPackageOwnNativeAddons(realPkgDir) {
  const addonRelFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.node')) {
        addonRelFiles.push(path.relative(realPkgDir, full).replaceAll('\\', '/'));
      }
    }
  };
  walk(realPkgDir);
  addonRelFiles.sort();
  return addonRelFiles;
}

function hasPlatformConstraint(pkg) {
  return Boolean(
    pkg &&
      typeof pkg === 'object' &&
      ((Array.isArray(pkg.os) && pkg.os.length > 0) ||
        (Array.isArray(pkg.cpu) && pkg.cpu.length > 0) ||
        (Array.isArray(pkg.libc) && pkg.libc.length > 0)),
  );
}

const KNOWN_OPTIONAL_OS_TOKENS = new Map([
  ['linux', 'linux'],
  ['darwin', 'darwin'],
  ['macos', 'darwin'],
  ['osx', 'darwin'],
  ['win32', 'win32'],
  ['windows', 'win32'],
  ['freebsd', 'freebsd'],
  ['openbsd', 'openbsd'],
  ['netbsd', 'netbsd'],
  ['sunos', 'sunos'],
  ['aix', 'aix'],
  ['android', 'android'],
]);

const KNOWN_OPTIONAL_CPU_TOKENS = new Map([
  ['x64', 'x64'],
  ['amd64', 'x64'],
  ['x86_64', 'x64'],
  ['arm64', 'arm64'],
  ['aarch64', 'arm64'],
  ['ia32', 'ia32'],
  ['x86', 'ia32'],
  ['i386', 'ia32'],
  ['i686', 'ia32'],
  ['arm', 'arm'],
  ['armhf', 'arm'],
  ['armv7', 'arm'],
  ['armv7l', 'arm'],
  ['ppc64', 'ppc64'],
  ['ppc64le', 'ppc64'],
  ['s390x', 's390x'],
  ['riscv64', 'riscv64'],
  ['loong64', 'loong64'],
  ['mips64el', 'mips64el'],
]);

function inferPlatformConstraintFromPackageName(pkgName) {
  if (typeof pkgName !== 'string' || !pkgName.trim()) return null;
  const trimmed = pkgName.trim().toLowerCase();
  if (trimmed === 'fsevents') {
    return { os: ['darwin'], cpu: [] };
  }
  const slashIdx = trimmed.lastIndexOf('/');
  const unscoped = (slashIdx === -1 ? trimmed : trimmed.slice(slashIdx + 1)).replaceAll(
    'x86_64',
    'x64',
  );
  const tokens = unscoped.split(/[-_]+/).filter(Boolean);
  const osSet = new Set();
  const cpuSet = new Set();
  const libcSet = new Set();
  let sawWinShortToken = false;
  let sawUniversalToken = false;

  for (const tok of tokens) {
    const mappedOs = KNOWN_OPTIONAL_OS_TOKENS.get(tok);
    if (mappedOs) {
      osSet.add(mappedOs);
      continue;
    }
    if (tok === 'win') {
      sawWinShortToken = true;
      continue;
    }
    const mappedCpu = KNOWN_OPTIONAL_CPU_TOKENS.get(tok);
    if (mappedCpu) {
      cpuSet.add(mappedCpu);
      continue;
    }
    if (tok === 'universal') {
      sawUniversalToken = true;
      continue;
    }
    if (tok === 'gnu' || tok === 'glibc' || tok === 'gnueabihf') {
      libcSet.add('glibc');
    } else if (tok === 'musl' || tok === 'musleabihf') {
      libcSet.add('musl');
    }
  }

  if (sawWinShortToken && (cpuSet.size > 0 || tokens.includes('msvc'))) {
    osSet.add('win32');
  }
  if (sawUniversalToken && osSet.has('darwin') && cpuSet.size === 0) {
    cpuSet.add('x64');
    cpuSet.add('arm64');
  }
  if (osSet.size === 0) {
    return null;
  }

  const inferred = {
    os: [...osSet],
    cpu: [...cpuSet],
  };
  if (osSet.has('linux') && libcSet.size > 0) {
    inferred.libc = [...libcSet];
  }
  return inferred;
}

function detectHostLinuxLibc() {
  if (process.platform !== 'linux') return 'glibc';
  try {
    const report = process.report?.getReport?.();
    const glibcVer = report?.header?.glibcVersionRuntime;
    if (typeof glibcVer === 'string' && glibcVer.trim()) {
      return 'glibc';
    }
    if (report && report.header && 'glibcVersionRuntime' in report.header && !glibcVer) {
      return 'musl';
    }
  } catch {
    // Default to glibc
  }
  return 'glibc';
}

function resolveTargetLinuxLibc(opts, targetPlatform) {
  if (targetPlatform !== 'linux') return null;
  const env = opts.env ?? process.env;
  const triple = resolveRustTargetTriple({
    target: opts.target,
    env,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
  });
  if (triple.endsWith('-musl')) return 'musl';
  const explicitRaw =
    (typeof opts.target === 'string' && opts.target.trim()) ||
    (typeof env.LEAF_DESKTOP_NODE_TARGET === 'string' && env.LEAF_DESKTOP_NODE_TARGET.trim()) ||
    (typeof env.TAURI_ENV_TARGET_TRIPLE === 'string' && env.TAURI_ENV_TARGET_TRIPLE.trim()) ||
    '';
  if (!explicitRaw && (opts.platform ?? process.platform) === 'linux') {
    return detectHostLinuxLibc();
  }
  return 'glibc';
}

function loadRepoPackageLock(repoRoot) {
  const lockPath = path.join(repoRoot, 'package-lock.json');
  try {
    if (!fs.statSync(lockPath, { throwIfNoEntry: false })?.isFile()) return null;
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {
    // Fall back to manifest inspection when package-lock.json is absent or unreadable.
  }
  return null;
}

function resolveLockfileOptionalMeta(lockfile, parentRelInstallPath, depName) {
  if (!lockfile || typeof lockfile !== 'object') return null;
  const pkgs =
    lockfile.packages && typeof lockfile.packages === 'object' ? lockfile.packages : null;
  if (pkgs) {
    if (parentRelInstallPath) {
      let curPrefix = `node_modules/${parentRelInstallPath}`;
      while (true) {
        const nestedKey = `${curPrefix}/node_modules/${depName}`;
        if (pkgs[nestedKey] && typeof pkgs[nestedKey] === 'object') {
          return pkgs[nestedKey];
        }
        const markerIdx = curPrefix.lastIndexOf('/node_modules/');
        if (markerIdx === -1) break;
        curPrefix = curPrefix.slice(0, markerIdx);
      }
    }
    const rootKey = `node_modules/${depName}`;
    if (pkgs[rootKey] && typeof pkgs[rootKey] === 'object') {
      return pkgs[rootKey];
    }
  }

  const legacyDeps =
    lockfile.dependencies && typeof lockfile.dependencies === 'object'
      ? lockfile.dependencies
      : null;
  if (legacyDeps) {
    if (parentRelInstallPath) {
      const segments = parentRelInstallPath.split('/node_modules/');
      let cursor = legacyDeps;
      const chain = [];
      for (const seg of segments) {
        const entry = cursor?.[seg];
        if (!entry || typeof entry !== 'object') break;
        chain.push(entry);
        cursor = entry.dependencies;
      }
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const hit = chain[i]?.dependencies?.[depName];
        if (hit && typeof hit === 'object') return hit;
      }
    }
    if (legacyDeps[depName] && typeof legacyDeps[depName] === 'object') {
      return legacyDeps[depName];
    }
  }
  return null;
}

function isTypesRelInstallPath(relInstallPath) {
  return (
    relInstallPath.startsWith('@types/') ||
    relInstallPath.includes('/node_modules/@types/')
  );
}

function isPrePrunedNodeModulesFile(fileName) {
  const lower = fileName.toLowerCase();
  return (
    isStrippedMetaBasename(fileName) ||
    lower.endsWith('.map') ||
    DTS_OR_BUILDINFO_RE.test(fileName) ||
    (!NODE_MODULES_COMPLIANCE_BASENAME_RE.test(fileName) &&
      (lower.endsWith('.md') || NODE_MODULES_DOC_BASENAME_RE.test(fileName)))
  );
}

function updateHashWithPackageContents(hash, entry) {
  hash.update(
    `pkg:${entry.relInstallPath}\0${entry.realDir}\0${entry.pkgJsonMtimeMs}\0${entry.pkgJsonRaw.length}\0`,
  );
  hash.update(entry.pkgJsonRaw);
  hash.update('\0');
  if (entry.excludedRelFiles.size > 0) {
    hash.update(`excl:${[...entry.excludedRelFiles].sort().join(',')}\0`);
  }
  if (isTypesRelInstallPath(entry.relInstallPath)) {
    return;
  }
  const walk = (dir) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of entries) {
      if (dirent.name === 'node_modules' || dirent.isSymbolicLink()) continue;
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(full);
      } else if (dirent.isFile()) {
        const relInPkg = path.relative(entry.realDir, full).replaceAll('\\', '/');
        if (entry.excludedRelFiles.has(relInPkg)) continue;
        const st = fs.lstatSync(full);
        if (isPrePrunedNodeModulesFile(dirent.name)) {
          hash.update(`pruned:${relInPkg}:${st.size}\0`);
          continue;
        }
        const buf = fs.readFileSync(full);
        hash.update(`file:${relInPkg}:${buf.length}:${Math.trunc(st.mtimeMs)}\0`);
        hash.update(buf);
        hash.update('\0');
      }
    }
  };
  walk(entry.realDir);
}

export function resolveLocalRuntimeDependencyPlan(opts = {}) {
  const env = opts.env ?? process.env;
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const resolvedTarget = resolveNodeBundleTarget({
    target: opts.target,
    env,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
  });
  const { platform: targetPlatform, arch: targetArch } = TARGET_PLATFORM_ARCH[resolvedTarget];
  const targetLibc = resolveTargetLinuxLibc(opts, targetPlatform);

  const sourceRoot = repoRoot;
  const sourceNodeModulesDir = path.join(sourceRoot, 'node_modules');
  if (!fs.existsSync(sourceNodeModulesDir) || !fs.statSync(sourceNodeModulesDir).isDirectory()) {
    return {
      ok: false,
      target: resolvedTarget,
      targetPlatform,
      targetArch,
      reason: `missing local node_modules directory at ${sourceNodeModulesDir}`,
    };
  }

  const rootPkgPath = path.join(repoRoot, 'package.json');
  if (!fs.existsSync(rootPkgPath)) {
    return {
      ok: false,
      target: resolvedTarget,
      targetPlatform,
      targetArch,
      reason: `missing root package.json at ${rootPkgPath}`,
    };
  }
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
  const lockfile = loadRepoPackageLock(repoRoot);
  const directRootDeps = Object.keys(
    rootPkg?.dependencies && typeof rootPkg.dependencies === 'object' ? rootPkg.dependencies : {},
  ).filter((name) => !name.startsWith('@leaf/'));
  const optionalRootDeps = Object.keys(
    rootPkg?.optionalDependencies && typeof rootPkg.optionalDependencies === 'object'
      ? rootPkg.optionalDependencies
      : {},
  ).filter((name) => !name.startsWith('@leaf/'));

  const requiredSeeds = opts.requiredDeps
    ? [...new Set(opts.requiredDeps)].filter((name) => !name.startsWith('@leaf/'))
    : directRootDeps;
  const optionalSeeds = (opts.optionalDeps ? [...new Set(opts.optionalDeps)] : optionalRootDeps).filter(
    (name) => !name.startsWith('@leaf/') && !requiredSeeds.includes(name),
  );

  const traverseClosure = (seeds, baseMap) => {
    const localMap = new Map();
    const queue = seeds.map((depName) => ({ depName, fromDir: sourceRoot }));

    while (queue.length > 0) {
      const { depName, fromDir } = queue.shift();
      if (depName.startsWith('@leaf/')) continue;
      const hit = resolvePackageDirFrom(depName, fromDir, sourceRoot, sourceNodeModulesDir);
      if (!hit) {
        return {
          ok: false,
          reason: `missing dependency "${depName}" (imported from ${path.relative(sourceRoot, fromDir) || '.'})`,
        };
      }
      if (baseMap.has(hit.relInstallPath) || localMap.has(hit.relInstallPath)) {
        continue;
      }

      const pkgJsonFile = path.join(hit.realDir, 'package.json');
      let pkgJsonRaw;
      let pkg;
      try {
        pkgJsonRaw = fs.readFileSync(pkgJsonFile, 'utf8');
        pkg = JSON.parse(pkgJsonRaw);
      } catch (err) {
        return {
          ok: false,
          reason: `unreadable package.json at node_modules/${hit.relInstallPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      if (!matchesPackagePlatform(pkg, targetPlatform, targetArch, targetLibc)) {
        return {
          ok: false,
          reason: `package "${pkg.name ?? depName}" (node_modules/${hit.relInstallPath}) requires os=${JSON.stringify(pkg.os ?? [])} cpu=${JSON.stringify(pkg.cpu ?? [])}, incompatible with target ${resolvedTarget} (${targetPlatform}/${targetArch})`,
        };
      }

      const addonRelFiles = collectPackageOwnNativeAddons(hit.realDir);
      const compatibleAddonRelFiles = [];
      const incompatibleAddonRelFiles = [];
      for (const relAddon of addonRelFiles) {
        if (matchesNativeBinaryForTarget(path.join(hit.realDir, relAddon), resolvedTarget)) {
          compatibleAddonRelFiles.push(relAddon);
        } else {
          incompatibleAddonRelFiles.push(relAddon);
        }
      }
      if (addonRelFiles.length > 0 && compatibleAddonRelFiles.length === 0) {
        return {
          ok: false,
          reason: `package "${pkg.name ?? depName}" (node_modules/${hit.relInstallPath}) contains native binary (${incompatibleAddonRelFiles[0]}) incompatible with target ${resolvedTarget}`,
        };
      }

      const stat = fs.statSync(pkgJsonFile);
      localMap.set(hit.relInstallPath, {
        name: typeof pkg.name === 'string' ? pkg.name : depName,
        version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
        relInstallPath: hit.relInstallPath,
        logicalDir: hit.logicalDir,
        realDir: hit.realDir,
        pkgJsonRaw,
        pkgJsonMtimeMs: Math.trunc(stat.mtimeMs),
        compatibleAddonRelFiles,
        excludedRelFiles: new Set(incompatibleAddonRelFiles),
      });

      const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
      for (const childDep of Object.keys(deps)) {
        queue.push({ depName: childDep, fromDir: hit.logicalDir });
      }

      const bundledList = Array.isArray(pkg?.bundleDependencies)
        ? pkg.bundleDependencies
        : Array.isArray(pkg?.bundledDependencies)
          ? pkg.bundledDependencies
          : [];
      for (const bundledDep of bundledList) {
        if (typeof bundledDep === 'string' && bundledDep.trim()) {
          queue.push({ depName: bundledDep.trim(), fromDir: hit.logicalDir });
        }
      }

      const peerDeps =
        pkg?.peerDependencies && typeof pkg.peerDependencies === 'object'
          ? pkg.peerDependencies
          : {};
      const peerMeta =
        pkg?.peerDependenciesMeta && typeof pkg.peerDependenciesMeta === 'object'
          ? pkg.peerDependenciesMeta
          : {};
      for (const peerDep of Object.keys(peerDeps)) {
        if (peerMeta[peerDep]?.optional === true) continue;
        queue.push({ depName: peerDep, fromDir: hit.logicalDir });
      }

      const optDeps =
        pkg?.optionalDependencies && typeof pkg.optionalDependencies === 'object'
          ? pkg.optionalDependencies
          : {};
      const optNames = Object.keys(optDeps);
      if (optNames.length > 0) {
        let sawOpaquePlatformOptional = false;
        let matchedPlatformOptional = false;
        const missingTargetPlatformOptionals = [];
        const unknownMissingOptionals = [];
        for (const optName of optNames) {
          // A required runtime package may have a different version nested under
          // its consumer (e.g. OAR's pi-ai). Keep the version Node would load.
          if (requiredSeeds.includes(optName)) {
            queue.push({ depName: optName, fromDir: hit.logicalDir });
            continue;
          }
          const optHit = resolvePackageDirFrom(
            optName,
            hit.logicalDir,
            sourceRoot,
            sourceNodeModulesDir,
          );
          if (!optHit) {
            const lockMeta = resolveLockfileOptionalMeta(
              lockfile,
              hit.relInstallPath,
              optName,
            );
            if (lockMeta) {
              if (
                hasPlatformConstraint(lockMeta) &&
                matchesPackagePlatform(lockMeta, targetPlatform, targetArch, targetLibc)
              ) {
                missingTargetPlatformOptionals.push(optName);
              }
              continue;
            }
            const inferredMeta = inferPlatformConstraintFromPackageName(optName);
            if (inferredMeta) {
              if (matchesPackagePlatform(inferredMeta, targetPlatform, targetArch, targetLibc)) {
                missingTargetPlatformOptionals.push(optName);
              }
              continue;
            }
            unknownMissingOptionals.push(optName);
            continue;
          }
          let optPkg;
          try {
            optPkg = JSON.parse(fs.readFileSync(path.join(optHit.realDir, 'package.json'), 'utf8'));
          } catch {
            unknownMissingOptionals.push(optName);
            continue;
          }
          if (!hasPlatformConstraint(optPkg)) {
            // Omit non-platform optionalDependencies (matching `npm install --omit=optional` for pure optional extras).
            continue;
          }
          if (!inferPlatformConstraintFromPackageName(optName)) {
            sawOpaquePlatformOptional = true;
          }
          if (matchesPackagePlatform(optPkg, targetPlatform, targetArch, targetLibc)) {
            matchedPlatformOptional = true;
            queue.push({ depName: optName, fromDir: hit.logicalDir });
          }
        }
        if (missingTargetPlatformOptionals.length > 0) {
          return {
            ok: false,
            reason: `package "${pkg.name ?? depName}" uses platform-specific optionalDependencies, missing target ${resolvedTarget} package(s) in local node_modules: ${missingTargetPlatformOptionals.join(', ')}`,
          };
        }
        if (
          sawOpaquePlatformOptional &&
          !matchedPlatformOptional &&
          unknownMissingOptionals.length > 0
        ) {
          return {
            ok: false,
            reason: `package "${pkg.name ?? depName}" uses platform-specific optionalDependencies, none installed in local node_modules match target ${resolvedTarget} (missing: ${unknownMissingOptionals.join(', ')})`,
          };
        }
      }
    }

    return { ok: true, localMap };
  };

  const accepted = new Map();
  const reqClosure = traverseClosure(requiredSeeds, accepted);
  if (!reqClosure.ok) {
    return {
      ok: false,
      target: resolvedTarget,
      targetPlatform,
      targetArch,
      reason: reqClosure.reason,
    };
  }
  for (const [k, v] of reqClosure.localMap) {
    accepted.set(k, v);
  }

  const includedOptionalRoots = [];
  const skippedOptionalRoots = [];
  for (const optSeed of optionalSeeds) {
    const seedHit = resolvePackageDirFrom(optSeed, sourceRoot, sourceRoot, sourceNodeModulesDir);
    if (!seedHit) {
      const rootOptMeta =
        resolveLockfileOptionalMeta(lockfile, '', optSeed) ??
        inferPlatformConstraintFromPackageName(optSeed);
      if (
        rootOptMeta &&
        hasPlatformConstraint(rootOptMeta) &&
        matchesPackagePlatform(rootOptMeta, targetPlatform, targetArch, targetLibc)
      ) {
        return {
          ok: false,
          target: resolvedTarget,
          targetPlatform,
          targetArch,
          reason: `root package.json uses platform-specific optionalDependencies, missing target ${resolvedTarget} package in local node_modules: ${optSeed}`,
        };
      }
      skippedOptionalRoots.push({ name: optSeed, reason: 'not-installed' });
      continue;
    }
    const optClosure = traverseClosure([optSeed], accepted);
    if (!optClosure.ok) {
      skippedOptionalRoots.push({ name: optSeed, reason: optClosure.reason });
      continue;
    }
    includedOptionalRoots.push(optSeed);
    for (const [k, v] of optClosure.localMap) {
      accepted.set(k, v);
    }
  }

  const sortedPackages = [...accepted.values()].sort((a, b) =>
    a.relInstallPath < b.relInstallPath ? -1 : a.relInstallPath > b.relInstallPath ? 1 : 0,
  );

  let normalizedSourceNodeModulesDir;
  try {
    normalizedSourceNodeModulesDir = fs.realpathSync(sourceNodeModulesDir);
  } catch {
    normalizedSourceNodeModulesDir = path.resolve(sourceNodeModulesDir);
  }

  const hash = crypto.createHash('sha256');
  const targetCacheId = targetLibc ? `${resolvedTarget}:${targetLibc}` : resolvedTarget;
  hash.update(
    `nm:${STAGE_CACHE_SCHEMA_VERSION}:${SELF_SCRIPT_SHA256}:${targetCacheId}:${normalizedSourceNodeModulesDir}\0`,
  );
  for (const entry of sortedPackages) {
    updateHashWithPackageContents(hash, entry);
  }

  return {
    ok: true,
    target: resolvedTarget,
    targetPlatform,
    targetArch,
    sourceRoot,
    sourceNodeModulesDir: normalizedSourceNodeModulesDir,
    packages: sortedPackages,
    includedOptionalRoots,
    skippedOptionalRoots,
    cacheKey: hash.digest('hex'),
  };
}

function materializeResolvedPackagesIntoDir(plan, stageRootDir) {
  const dstNodeModulesDir = path.join(stageRootDir, 'node_modules');
  fs.mkdirSync(dstNodeModulesDir, { recursive: true });
  let prePrunedFiles = 0;
  let prePrunedBytes = 0;
  let prePrunedDirs = 0;

  const tallySkippedTree = (dirPath) => {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        tallySkippedTree(full);
        prePrunedDirs += 1;
      } else if (entry.isFile()) {
        prePrunedFiles += 1;
        prePrunedBytes += fs.lstatSync(full).size;
      }
    }
    prePrunedDirs += 1;
  };

  for (const pkgEntry of plan.packages) {
    if (isTypesRelInstallPath(pkgEntry.relInstallPath)) {
      tallySkippedTree(pkgEntry.realDir);
      continue;
    }

    const dstPkgDir = path.join(dstNodeModulesDir, ...pkgEntry.relInstallPath.split('/'));
    const copyPkgWalk = (fromDir, toDir) => {
      let wroteEntry = false;
      for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.isSymbolicLink()) continue;
        const srcFull = path.join(fromDir, entry.name);
        if (entry.isDirectory()) {
          const dstFull = path.join(toDir, entry.name);
          if (copyPkgWalk(srcFull, dstFull)) {
            wroteEntry = true;
          } else {
            prePrunedDirs += 1;
          }
        } else if (entry.isFile()) {
          const relInPkg = path.relative(pkgEntry.realDir, srcFull).replaceAll('\\', '/');
          if (pkgEntry.excludedRelFiles.has(relInPkg)) {
            continue;
          }
          if (isPrePrunedNodeModulesFile(entry.name)) {
            prePrunedFiles += 1;
            prePrunedBytes += fs.lstatSync(srcFull).size;
            continue;
          }
          if (!wroteEntry) {
            fs.mkdirSync(toDir, { recursive: true });
            wroteEntry = true;
          }
          fs.copyFileSync(srcFull, path.join(toDir, entry.name));
        }
      }
      return wroteEntry;
    };
    copyPkgWalk(pkgEntry.realDir, dstPkgDir);
  }

  const nmPruned = pruneStagedRuntime(stageRootDir, { preserveRootGitMarkers: false });
  normalizePosixReadTraversePerms(dstNodeModulesDir);
  const realStageRoot = fs.realpathSync(stageRootDir);
  const nmStats = measureAndValidateNodeModules(dstNodeModulesDir, realStageRoot);
  verifyStagedNodeModulesNativeBinaries(dstNodeModulesDir, plan.target);

  return {
    packageCount: plan.packages.length,
    fileCount: nmStats.fileCount,
    totalBytes: nmStats.totalBytes,
    prunedFiles: prePrunedFiles + nmPruned.prunedFiles,
    prunedBytes: prePrunedBytes + nmPruned.prunedBytes,
    prunedDirs: prePrunedDirs + nmPruned.prunedDirs,
  };
}

function readValidNodeModulesCacheMeta(cacheEntryDir, plan) {
  const cacheMetaPath = path.join(cacheEntryDir, '.template-meta.json');
  const cacheNmDir = path.join(cacheEntryDir, 'node_modules');
  try {
    if (!fs.statSync(cacheMetaPath, { throwIfNoEntry: false })?.isFile()) return null;
    if (!fs.statSync(cacheNmDir, { throwIfNoEntry: false })?.isDirectory()) return null;
    const meta = JSON.parse(fs.readFileSync(cacheMetaPath, 'utf8'));
    if (
      !meta ||
      typeof meta !== 'object' ||
      meta.version !== 1 ||
      meta.target !== plan.target ||
      meta.cacheKey !== plan.cacheKey ||
      meta.packageCount !== plan.packages.length ||
      typeof meta.fileCount !== 'number' ||
      !Number.isFinite(meta.fileCount) ||
      meta.fileCount < 0 ||
      typeof meta.totalBytes !== 'number' ||
      !Number.isFinite(meta.totalBytes) ||
      meta.totalBytes < 0 ||
      typeof meta.prunedFiles !== 'number' ||
      !Number.isFinite(meta.prunedFiles) ||
      meta.prunedFiles < 0 ||
      typeof meta.prunedBytes !== 'number' ||
      !Number.isFinite(meta.prunedBytes) ||
      meta.prunedBytes < 0 ||
      typeof meta.prunedDirs !== 'number' ||
      !Number.isFinite(meta.prunedDirs) ||
      meta.prunedDirs < 0
    ) {
      return null;
    }
    for (const pkgEntry of plan.packages) {
      if (isTypesRelInstallPath(pkgEntry.relInstallPath)) continue;
      const cachedPkgJson = path.join(
        cacheNmDir,
        ...pkgEntry.relInstallPath.split('/'),
        'package.json',
      );
      if (!fs.statSync(cachedPkgJson, { throwIfNoEntry: false })?.isFile()) {
        return null;
      }
    }
    const measured = measureAndValidateNodeModules(cacheNmDir, cacheEntryDir);
    if (
      measured.fileCount !== meta.fileCount ||
      measured.totalBytes !== meta.totalBytes ||
      measured.fileCount <= 0 ||
      measured.totalBytes <= 0
    ) {
      return null;
    }
    return meta;
  } catch {
    return null;
  }
}

export function stageRuntimeNodeModules(outDir, opts = {}) {
  const env = opts.env ?? process.env;
  const hostTarget = resolveNodeBundleTarget({
    env: {},
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
  });
  const plan =
    opts.forceNpmInstall === true
      ? {
          ok: false,
          target: resolveNodeBundleTarget({
            target: opts.target,
            env,
            platform: opts.platform ?? process.platform,
            arch: opts.arch ?? process.arch,
          }),
          reason: 'forceNpmInstall requested',
        }
      : resolveLocalRuntimeDependencyPlan(opts);

  const dstNodeModulesDir = path.join(outDir, 'node_modules');
  fs.rmSync(dstNodeModulesDir, { recursive: true, force: true });

  if (plan.ok) {
    const useCache = opts.useCache !== false;
    if (!useCache) {
      const stats = materializeResolvedPackagesIntoDir(plan, outDir);
      return {
        source: 'local-node-modules',
        target: plan.target,
        packageCount: stats.packageCount,
        prePruned: true,
        prunedFiles: stats.prunedFiles,
        prunedBytes: stats.prunedBytes,
        prunedDirs: stats.prunedDirs,
        includedOptionalRoots: plan.includedOptionalRoots,
      };
    }

    const cacheParentDir = path.join(resolveStageCacheDir(opts), 'node-modules');
    const cacheEntryDir = path.join(
      cacheParentDir,
      `${plan.target}-${plan.cacheKey.slice(0, 28)}`,
    );
    const cacheNmDir = path.join(cacheEntryDir, 'node_modules');

    const cachedMeta = readValidNodeModulesCacheMeta(cacheEntryDir, plan);
    if (cachedMeta) {
      copyDirTreeSync(cacheNmDir, dstNodeModulesDir);
      return {
        source: 'cache',
        target: plan.target,
        packageCount: cachedMeta.packageCount,
        prePruned: true,
        prunedFiles: cachedMeta.prunedFiles,
        prunedBytes: cachedMeta.prunedBytes,
        prunedDirs: cachedMeta.prunedDirs ?? 0,
        includedOptionalRoots: plan.includedOptionalRoots,
      };
    }

    fs.mkdirSync(cacheParentDir, { recursive: true });
    const tmpBuildDir = path.join(
      cacheParentDir,
      `.tmp-nm-${plan.target}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    try {
      const stats = materializeResolvedPackagesIntoDir(plan, tmpBuildDir);
      fs.writeFileSync(
        path.join(tmpBuildDir, '.template-meta.json'),
        `${JSON.stringify({
          version: 1,
          target: plan.target,
          cacheKey: plan.cacheKey,
          ...stats,
        })}\n`,
        'utf8',
      );
      // Copy while the freshly materialized tree is still private. Publishing the
      // directory first would let another self-healing process rename and remove
      // the shared cache before this copy starts.
      copyDirTreeSync(path.join(tmpBuildDir, 'node_modules'), dstNodeModulesDir);
      try {
        replaceCacheDirAtomically(
          tmpBuildDir,
          cacheEntryDir,
          () => Boolean(readValidNodeModulesCacheMeta(cacheEntryDir, plan)),
          opts.renameSyncImpl ?? fs.renameSync,
        );
      } catch {
        // The local copy is complete even when another process wins cache
        // publication or removes a stale entry during this attempt.
      }
      return {
        source: 'local-node-modules',
        target: plan.target,
        packageCount: stats.packageCount,
        prePruned: true,
        prunedFiles: stats.prunedFiles,
        prunedBytes: stats.prunedBytes,
        prunedDirs: stats.prunedDirs,
        includedOptionalRoots: plan.includedOptionalRoots,
      };
    } finally {
      fs.rmSync(tmpBuildDir, { recursive: true, force: true });
    }
  }

  const targetSpec = TARGET_PLATFORM_ARCH[plan.target];
  const offlineRequested =
    opts.offline === true ||
    opts.allowNpmFallback === false ||
    isTruthyEnvFlag(env.npm_config_offline ?? env.NPM_CONFIG_OFFLINE);
  if (offlineRequested) {
    throw new Error(
      `Cannot stage runtime node_modules for target "${plan.target}" offline: ${plan.reason}`,
    );
  }

  fs.mkdirSync(outDir, { recursive: true });
  const npmArgs = [
    'install',
    '--prefer-offline',
    '--omit=dev',
    '--no-audit',
    '--no-fund',
    '--ignore-scripts',
    '--no-package-lock',
    '--fetch-retries=1',
    '--fetch-retry-mintimeout=1000',
    '--fetch-retry-maxtimeout=5000',
  ];
  if (plan.target !== hostTarget && targetSpec) {
    npmArgs.push(`--os=${targetSpec.platform}`, `--cpu=${targetSpec.arch}`);
  }
  runNpm(npmArgs, outDir, {
    env,
    platform: opts.platform ?? process.platform,
    spawnSyncImpl: opts.spawnSyncImpl,
  });
  fs.rmSync(path.join(dstNodeModulesDir, '.bin'), { recursive: true, force: true });
  // npm installs all of Pi TUI's platform prebuilds. Prune before target verification.
  const pruned = pruneStagedRuntime(outDir);
  verifyStagedNodeModulesNativeBinaries(dstNodeModulesDir, plan.target);

  return {
    source: 'npm-install',
    target: plan.target,
    packageCount: 0,
    prePruned: true,
    ...pruned,
    includedOptionalRoots: [],
  };
}

/**
 * Resolves the canonical desktop release version for the staged runtime `package.json`
 * so embedded `leaf --version` and Gateway `/api/onboarding/status` match the packaged
 * desktop application (`tauri.conf.json` -> `apps/desktop/package.json` -> root `package.json`).
 */
export function resolveStagedDesktopVersion(desktopRoot = DESKTOP_ROOT, repoRoot = REPO_ROOT) {
  const candidates = [
    path.join(desktopRoot, 'src-tauri', 'tauri.conf.json'),
    path.join(desktopRoot, 'package.json'),
    path.join(repoRoot, 'package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next fallback manifest
    }
  }
  return '0.1.0';
}

function isNonRuntimeConditionKey(key) {
  if (typeof key !== 'string') return false;
  return NON_RUNTIME_CONDITION_KEYS.has(key) || key.endsWith('/source');
}

function collectPackageRuntimeTsReferences(pkgDir, exactPaths, wildcardPatterns) {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return;
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    return;
  }
  if (!pkg || typeof pkg !== 'object') return;

  const visit = (val, condKey = null) => {
    if (isNonRuntimeConditionKey(condKey)) return;
    if (typeof val === 'string') {
      if (TS_SOURCE_RE.test(val) && !DTS_OR_BUILDINFO_RE.test(val)) {
        if (val.includes('*')) {
          const normalized = val.replace(/^\.\//, '');
          const escaped = normalized.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
          wildcardPatterns.push({ pkgDir: path.resolve(pkgDir), regex: new RegExp(`^${escaped}$`) });
        } else {
          exactPaths.add(path.resolve(pkgDir, val));
        }
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item, condKey);
      return;
    }
    if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        visit(v, k);
      }
    }
  };

  for (const field of ['main', 'module', 'bin', 'exports', 'imports']) {
    if (field in pkg) {
      visit(pkg[field]);
    }
  }
}

function collectRuntimeTsReferences(nodeModulesDir) {
  const exactPaths = new Set();
  const wildcardPatterns = [];
  if (!fs.existsSync(nodeModulesDir)) {
    return { exactPaths, wildcardPatterns };
  }
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '@types' && path.basename(dir) === 'node_modules') continue;
        walk(full);
      } else if (entry.isFile() && entry.name === 'package.json') {
        collectPackageRuntimeTsReferences(dir, exactPaths, wildcardPatterns);
      }
    }
  };
  walk(nodeModulesDir);
  return { exactPaths, wildcardPatterns };
}

function isRuntimeTsReferenced(filePath, refs) {
  const abs = path.resolve(filePath);
  if (refs.exactPaths.has(abs)) return true;
  for (const pat of refs.wildcardPatterns) {
    const prefix = `${pat.pkgDir}${path.sep}`;
    if (!abs.startsWith(prefix)) continue;
    const relPosix = abs.slice(prefix.length).replaceAll('\\', '/');
    if (pat.regex.test(relPosix)) return true;
  }
  return false;
}

/**
 * Prunes non-runtime compile-time / documentation / sourcemap bloat from the staged runtime:
 *   - `.map` files across the entire runtime (`packages/<pkg>/dist`, `apps/console/dist`, `node_modules`)
 *   - Inside `node_modules/`:
 *       - `@types/` packages
 *       - `.d.ts`, `.d.mts`, `.d.cts`, `.tsbuildinfo`
 *       - `.ts`, `.mts`, `.cts` NOT referenced by any `package.json` runtime entry (`main`/`module`/`bin`/`exports`/`imports`)
 *       - `.md` and `README`/`CHANGELOG`/`HISTORY`/`CONTRIBUTING` docs while preserving `LICENSE`/`NOTICE`/`COPYING`
 *   - Empty directories left behind inside `node_modules/`
 */
export function pruneStagedRuntime(outDir, opts = {}) {
  const preserveRootGitMarkers =
    opts.preserveRootGitMarkers ??
    path.resolve(outDir) === path.resolve(RUNTIME_STAGE_OUT);
  let prunedFiles = 0;
  let prunedBytes = 0;
  let prunedDirs = 0;

  const removeFile = (fullPath) => {
    try {
      const st = fs.lstatSync(fullPath);
      if (!st.isFile()) return;
      prunedFiles += 1;
      prunedBytes += st.size;
      fs.unlinkSync(fullPath);
    } catch {
      // Ignore transient/missing entries
    }
  };

  const removeDirTree = (dirPath) => {
    const tally = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          tally(full);
          prunedDirs += 1;
        } else if (entry.isFile()) {
          prunedFiles += 1;
          prunedBytes += fs.lstatSync(full).size;
        }
      }
    };
    tally(dirPath);
    prunedDirs += 1;
    fs.rmSync(dirPath, { recursive: true, force: true });
  };

  const nodeModulesDir = path.join(outDir, 'node_modules');
  if (!opts.skipNodeModules && fs.existsSync(nodeModulesDir)) {
    // The RPC host never uses Pi's interactive clipboard helpers. Their native
    // binaries would also tie the shared desktop resources to the build host.
    const piExtras = [
      path.join('node_modules', '@earendil-works', 'pi-tui', 'native'),
      path.join('node_modules', '@earendil-works', 'pi-coding-agent', 'docs'),
      path.join('node_modules', '@earendil-works', 'pi-coding-agent', 'examples'),
    ];
    const runtimeTsRefs = collectRuntimeTsReferences(nodeModulesDir);
    const pruneNodeModules = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (
            (entry.name === '@types' && path.basename(dir) === 'node_modules') ||
            piExtras.some((suffix) => full.endsWith(suffix))
          ) {
            removeDirTree(full);
            continue;
          }
          pruneNodeModules(full);
          if (fs.existsSync(full) && fs.readdirSync(full).length === 0) {
            fs.rmdirSync(full);
            prunedDirs += 1;
          }
        } else if (entry.isFile()) {
          const lower = entry.name.toLowerCase();
          if (isStrippedMetaBasename(entry.name)) {
            removeFile(full);
            continue;
          }
          if (lower.endsWith('.map') || DTS_OR_BUILDINFO_RE.test(entry.name)) {
            removeFile(full);
            continue;
          }
          if (TS_SOURCE_RE.test(entry.name)) {
            if (!isRuntimeTsReferenced(full, runtimeTsRefs)) {
              removeFile(full);
            }
            continue;
          }
          if (
            !NODE_MODULES_COMPLIANCE_BASENAME_RE.test(entry.name) &&
            (lower.endsWith('.md') || NODE_MODULES_DOC_BASENAME_RE.test(entry.name))
          ) {
            removeFile(full);
          }
        }
      }
    };
    pruneNodeModules(nodeModulesDir);
  }

  // Strip `.map` files and AppleDouble/git metadata files outside `node_modules/`.
  const pruneNonNodeModules = (dir, isRoot) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (isRoot && entry.name === 'node_modules') continue;
      if (isRoot && preserveRootGitMarkers && PRESERVED_ROOT_FILES.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        pruneNonNodeModules(full, false);
      } else if (
        entry.isFile() &&
        (entry.name.toLowerCase().endsWith('.map') || isStrippedMetaBasename(entry.name))
      ) {
        removeFile(full);
      }
    }
  };
  pruneNonNodeModules(outDir, true);

  return { prunedFiles, prunedBytes, prunedDirs };
}

function measureStagedTree(outDir, nodeModulesStats) {
  // Reuse the validated counts instead of stat'ing every dependency twice.
  let { fileCount, totalBytes } = nodeModulesStats;
  const walk = (dir, isRoot) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (isRoot && (entry.name === 'node_modules' || PRESERVED_ROOT_FILES.has(entry.name))) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, false);
      } else if (entry.isFile()) {
        fileCount += 1;
        totalBytes += fs.statSync(full).size;
      }
    }
  };
  walk(outDir, true);
  return { fileCount, totalBytes };
}

function measureAndValidateNodeModules(nodeModulesDir, realOutDir) {
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = fs.realpathSync(full);
        } catch {
          throw new Error(`Staged runtime contains broken symlink: ${path.relative(realOutDir, full)}`);
        }
        if (!target.startsWith(`${realOutDir}${path.sep}`)) {
          throw new Error(
            `Staged runtime contains external symlink escaping runtime root: ${path.relative(realOutDir, full)} -> ${target}`,
          );
        }
        continue;
      }
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        fileCount += 1;
        totalBytes += fs.statSync(full).size;
      }
    }
  };
  walk(nodeModulesDir);
  return { fileCount, totalBytes };
}

export function verifyStagedRuntimeDependencies(outDir, opts = {}) {
  const realOutDir = fs.realpathSync(outDir);
  const stagedPkgPath = path.join(realOutDir, 'package.json');
  const expectedPrefix = `${path.join(realOutDir, 'node_modules')}${path.sep}`;
  const req = createRequire(stagedPkgPath);
  const depsToVerify = Array.isArray(opts.requiredDeps)
    ? [...opts.requiredDeps]
    : [...REQUIRED_RUNTIME_DEPS];

  for (const pkgName of depsToVerify) {
    const pkgJsonPath = path.join(realOutDir, 'node_modules', ...pkgName.split('/'), 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
      throw new Error(
        `Staged local runtime incomplete: missing ${path.relative(realOutDir, pkgJsonPath)}`,
      );
    }
    const resolvedPkgJson = fs.realpathSync(req.resolve(pkgJsonPath));
    if (!resolvedPkgJson.startsWith(expectedPrefix)) {
      throw new Error(
        `Staged local runtime resolved "${pkgName}/package.json" outside staged node_modules: ${resolvedPkgJson}`,
      );
    }
  }

  let shouldImportModules = true;
  if (opts.target) {
    const normalizedTarget = resolveNodeBundleTarget({ target: opts.target, env: {} });
    const hostTarget =
      opts.hostTarget ??
      resolveNodeBundleTarget({
        env: {},
        platform: opts.platform ?? process.platform,
        arch: opts.arch ?? process.arch,
      });
    const nativeCheck = verifyStagedNodeModulesNativeBinaries(
      path.join(realOutDir, 'node_modules'),
      normalizedTarget,
    );
    if (normalizedTarget !== hostTarget && nativeCheck.addonFiles.length > 0) {
      // Cross-OS native .node binaries are header-verified above and cannot be dlopen'd on the host OS.
      shouldImportModules = false;
    }
  }

  // Probe actual ESM resolution + module load from `cwd = realOutDir` so Node resolves
  // bare specifiers strictly against `outDir/node_modules/` (never the monorepo root).
  const probeScript = [
    'import fs from "node:fs";',
    'import { fileURLToPath } from "node:url";',
    'const out = {};',
    'const shouldImport = process.argv[2] === "1";',
    'for (const pkg of JSON.parse(process.argv[1])) {',
    '  const url = import.meta.resolve(pkg);',
    '  if (!url.startsWith("file:")) throw new Error(`Non-file resolution for ${pkg}: ${url}`);',
    '  const resolved = fs.realpathSync(fileURLToPath(url));',
    '  if (shouldImport) {',
    '    const mod = await import(pkg);',
    '    if (!mod || typeof mod !== "object") throw new Error(`Failed to import ${pkg}`);',
    '  }',
    '  out[pkg] = resolved;',
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');

  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      probeScript,
      JSON.stringify(depsToVerify),
      shouldImportModules ? '1' : '0',
    ],
    { cwd: realOutDir, encoding: 'utf8' },
  );
  if (probe.status !== 0) {
    throw new Error(
      `Staged local runtime dependency probe failed (exit ${probe.status ?? 1}): ${(probe.stderr || probe.stdout || '').trim()}`,
    );
  }

  const resolvedEntries = JSON.parse(probe.stdout);
  for (const pkgName of depsToVerify) {
    const realResolved = resolvedEntries[pkgName];
    if (
      typeof realResolved !== 'string' ||
      !fs.existsSync(realResolved) ||
      !realResolved.startsWith(expectedPrefix)
    ) {
      throw new Error(
        `Staged local runtime resolved "${pkgName}" outside staged node_modules: ${String(realResolved)}`,
      );
    }
  }

  return resolvedEntries;
}

function stageAssetDir(srcDir, dstDir, missingLabel, copyOpts) {
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    throw new Error(`Missing ${missingLabel} (${path.relative(REPO_ROOT, srcDir)}).`);
  }
  return copyTreeStats(srcDir, dstDir, copyOpts);
}

function verifyStagedFlatAssets(outDir, relParts, requiredNames, srcDir, opts = {}) {
  const relLabel = relParts.join('/');
  const stagedDir = path.join(outDir, ...relParts);
  if (!fs.existsSync(stagedDir) || !fs.statSync(stagedDir).isDirectory()) {
    throw new Error(`Staged local runtime incomplete: missing ${relLabel} directory`);
  }

  const expected = new Set(requiredNames);
  if (srcDir && fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (
        entry.isSymbolicLink() ||
        !entry.isFile() ||
        isStrippedMetaBasename(entry.name) ||
        entry.name.toLowerCase().endsWith('.map')
      ) {
        continue;
      }
      expected.add(entry.name);
    }
  }

  const sortedExpected = [...expected].sort();
  if (sortedExpected.length === 0) {
    throw new Error(`Staged local runtime incomplete: no ${relLabel} files found`);
  }

  for (const name of sortedExpected) {
    const stagedPath = path.join(stagedDir, name);
    if (!fs.existsSync(stagedPath)) {
      throw new Error(`Staged local runtime incomplete: missing ${path.relative(outDir, stagedPath)}`);
    }
    const st = fs.statSync(stagedPath);
    if (!st.isFile() || st.size === 0) {
      throw new Error(`Staged local runtime incomplete: missing ${path.relative(outDir, stagedPath)}`);
    }
    if (process.platform !== 'win32' && opts.posixExecutableNames?.has(name)) {
      const mode = st.mode & 0o777;
      if ((mode & 0o555) !== 0o555) {
        throw new Error(
          `Staged local runtime incomplete: ${path.relative(outDir, stagedPath)} must be POSIX executable (0755, got 0${mode.toString(8)})`,
        );
      }
    }
  }

  return fs
    .readdirSync(stagedDir, { withFileTypes: true })
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile())
    .map((entry) => entry.name)
    .sort();
}

export function stageBundledSkills(
  outDir,
  srcSkillsDir = path.join(REPO_ROOT, 'skills'),
) {
  return stageAssetDir(srcSkillsDir, path.join(outDir, 'skills'), 'built-in skills directory', {
    skipTopLevelDirs: new Set(['.optional']),
    skipFiles: new Set([path.join('discovery', 'examples.md')]),
  });
}

export function verifyStagedRuntimeSkills(
  outDir,
  srcSkillsDir = path.join(REPO_ROOT, 'skills'),
) {
  const stagedSkillsDir = path.join(outDir, 'skills');
  if (!fs.existsSync(stagedSkillsDir) || !fs.statSync(stagedSkillsDir).isDirectory()) {
    throw new Error('Staged local runtime incomplete: missing skills directory');
  }

  const expectedSkills = new Set(REQUIRED_BUNDLED_SKILLS);
  if (srcSkillsDir && fs.existsSync(srcSkillsDir) && fs.statSync(srcSkillsDir).isDirectory()) {
    for (const entry of fs.readdirSync(srcSkillsDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.')) continue;
      const srcSkillMd = path.join(srcSkillsDir, entry.name, 'SKILL.md');
      if (fs.existsSync(srcSkillMd) && fs.statSync(srcSkillMd).isFile()) {
        expectedSkills.add(entry.name);
      }
    }
  }

  const sortedExpected = [...expectedSkills].sort();
  if (sortedExpected.length === 0) {
    throw new Error('Staged local runtime incomplete: no built-in skills/*/SKILL.md found');
  }

  for (const skillName of sortedExpected) {
    const stagedSkillMd = path.join(stagedSkillsDir, skillName, 'SKILL.md');
    if (
      !fs.existsSync(stagedSkillMd) ||
      !fs.statSync(stagedSkillMd).isFile() ||
      fs.statSync(stagedSkillMd).size === 0
    ) {
      throw new Error(
        `Staged local runtime incomplete: missing ${path.relative(outDir, stagedSkillMd)}`,
      );
    }
  }

  return fs
    .readdirSync(stagedSkillsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        fs.existsSync(path.join(stagedSkillsDir, entry.name, 'SKILL.md')) &&
        fs.statSync(path.join(stagedSkillsDir, entry.name, 'SKILL.md')).isFile(),
    )
    .map((entry) => entry.name)
    .sort();
}

export function stageGatewayAssets(
  outDir,
  srcAssetsDir = path.join(REPO_ROOT, 'packages', 'gateway', 'assets'),
) {
  return stageAssetDir(
    srcAssetsDir,
    path.join(outDir, 'packages', 'gateway', 'assets'),
    'gateway assets directory',
  );
}

export function verifyStagedGatewayAssets(
  outDir,
  srcAssetsDir = path.join(REPO_ROOT, 'packages', 'gateway', 'assets'),
) {
  return verifyStagedFlatAssets(
    outDir,
    ['packages', 'gateway', 'assets'],
    REQUIRED_GATEWAY_ASSETS,
    srcAssetsDir,
  );
}

export function stageHarnessBins(
  outDir,
  srcBinDir = path.join(REPO_ROOT, 'packages', 'harness', 'bin'),
) {
  const dstBinDir = path.join(outDir, 'packages', 'harness', 'bin');
  const copied = stageAssetDir(srcBinDir, dstBinDir, 'harness bin directory');
  if (process.platform !== 'win32') {
    const enforcePerms = (fromDir, toDir) => {
      for (const entry of fs.readdirSync(toDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const srcPath = path.join(fromDir, entry.name);
        const dstPath = path.join(toDir, entry.name);
        if (entry.isDirectory()) {
          fs.chmodSync(dstPath, 0o755);
          enforcePerms(srcPath, dstPath);
        } else if (entry.isFile()) {
          const isWindowsBatch = /\.(?:cmd|bat)$/i.test(entry.name);
          const srcExec =
            !isWindowsBatch &&
            fs.existsSync(srcPath) &&
            (fs.statSync(srcPath).mode & 0o111) !== 0;
          if (POSIX_EXECUTABLE_HARNESS_BINS.has(entry.name) || srcExec) {
            fs.chmodSync(dstPath, 0o755);
          }
        }
      }
    };
    enforcePerms(srcBinDir, dstBinDir);
  }
  return copied;
}

export function verifyStagedHarnessBins(
  outDir,
  srcBinDir = path.join(REPO_ROOT, 'packages', 'harness', 'bin'),
) {
  return verifyStagedFlatAssets(
    outDir,
    ['packages', 'harness', 'bin'],
    REQUIRED_HARNESS_BINS,
    srcBinDir,
    { posixExecutableNames: POSIX_EXECUTABLE_HARNESS_BINS },
  );
}

export function stageRunnerPrompts(
  outDir,
  srcPromptsDir = path.join(REPO_ROOT, 'packages', 'runner', 'prompts'),
) {
  return stageAssetDir(
    srcPromptsDir,
    path.join(outDir, 'packages', 'runner', 'prompts'),
    'runner prompts directory',
  );
}

export function stageLegalNotices(outDir, repoRoot = REPO_ROOT) {
  fs.mkdirSync(outDir, { recursive: true });
  let fileCount = 0;
  let totalBytes = 0;
  const files = [];
  for (const { srcRel, dstName } of REQUIRED_LEGAL_NOTICES) {
    const srcPath = path.join(repoRoot, ...srcRel.split('/'));
    const st = fs.statSync(srcPath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0) {
      throw new Error(`Missing required legal notice file (${srcRel}).`);
    }
    const dstPath = path.join(outDir, dstName);
    fs.copyFileSync(srcPath, dstPath);
    fileCount += 1;
    totalBytes += st.size;
    files.push(dstName);
  }
  return { fileCount, totalBytes, files };
}

export function verifyStagedLegalNotices(outDir, repoRoot = REPO_ROOT) {
  const verified = [];
  for (const { srcRel, dstName } of REQUIRED_LEGAL_NOTICES) {
    const stagedPath = path.join(outDir, dstName);
    const st = fs.statSync(stagedPath, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0) {
      throw new Error(`Staged local runtime incomplete: missing ${dstName}`);
    }
    if (repoRoot) {
      const repoPath = path.join(repoRoot, ...srcRel.split('/'));
      const repoSt = fs.statSync(repoPath, { throwIfNoEntry: false });
      if (repoSt?.isFile() && repoSt.size > 0) {
        const stagedSha = hashFileSha256Sync(stagedPath);
        const repoSha = hashFileSha256Sync(repoPath);
        if (stagedSha !== repoSha) {
          throw new Error(
            `Staged desktop preflight failed: staged ${dstName} is stale (${stagedSha.slice(0, 12)} !== repo ${repoSha.slice(0, 12)}). Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
          );
        }
      }
    }
    verified.push(dstName);
  }
  return verified;
}

function verifyOptionalSha256(filePath, expectedSha256, label) {
  const actual = hashFileSha256Sync(filePath);
  if (!expectedSha256) return actual;
  if (typeof expectedSha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(expectedSha256.trim())) {
    throw new Error(`Invalid expected SHA-256 checksum for ${label}: "${String(expectedSha256)}"`);
  }
  const expected = expectedSha256.trim().toLowerCase();
  if (actual !== expected) {
    throw new Error(
      `SHA-256 verification failed for ${label}: expected ${expected}, got ${actual}`,
    );
  }
  return actual;
}

function copyLeafProcIntoRuntime(srcBin, outDir, spec) {
  const binDir = path.join(outDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  // Always remove stale cross-OS leaf-proc binaries before staging the target binary.
  fs.rmSync(path.join(binDir, 'leaf-proc'), { force: true });
  fs.rmSync(path.join(binDir, 'leaf-proc.exe'), { force: true });
  const destFile = path.join(outDir, ...spec.leafProcRelPath.split('/'));
  fs.copyFileSync(srcBin, destFile);
  if (process.platform !== 'win32') {
    fs.chmodSync(destFile, spec.isWindows ? 0o644 : 0o755);
  }
  return { destFile, bytes: fs.statSync(destFile).size };
}

/**
 * Builds or stages the native `crates/leaf-proc` process supervisor binary into:
 *   `<outDir>/bin/leaf-proc` (POSIX, 0755) or `<outDir>/bin/leaf-proc.exe` (Windows).
 *
 * Precedence:
 *   1. Explicit prebuilt binary (`opts.explicitBin` / `LEAF_BUNDLED_LEAF_PROC_BIN`, optional SHA-256)
 *   2. Cargo release build (`cargo xwin build` for non-Windows -> `*-pc-windows-msvc`, `cargo build` otherwise)
 *   3. Existing architecture-verified prebuilt release binary in `CARGO_TARGET_DIR` / `crates/leaf-proc/target`
 */
export function stageLeafProcBinary(outDir = RUNTIME_STAGE_OUT, opts = {}) {
  const env = opts.env ?? process.env;
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const hostPlatform = opts.platform ?? process.platform;
  const hostArch = opts.arch ?? process.arch;
  const target = resolveNodeBundleTarget({
    target: opts.target,
    env,
    platform: hostPlatform,
    arch: hostArch,
  });
  const rustTriple = resolveRustTargetTriple({
    target: opts.target,
    env,
    platform: hostPlatform,
    arch: hostArch,
  });
  const spec = SUPPORTED_NODE_TARGETS[target];
  const exeName = spec.isWindows ? 'leaf-proc.exe' : 'leaf-proc';
  const required = opts.required !== false;
  const shouldBuild = opts.build !== false;
  const spawnImpl = opts.spawnSyncImpl ?? spawnSync;

  // 1. Offline / explicit prebuilt binary override (`LEAF_BUNDLED_LEAF_PROC_BIN`)
  const explicitBinRaw =
    (typeof opts.explicitBin === 'string' && opts.explicitBin.trim()) ||
    (typeof env.LEAF_BUNDLED_LEAF_PROC_BIN === 'string' && env.LEAF_BUNDLED_LEAF_PROC_BIN.trim()) ||
    '';
  if (explicitBinRaw) {
    const resolvedBin = path.resolve(explicitBinRaw);
    const st = fs.statSync(resolvedBin, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0) {
      throw new Error(`LEAF_BUNDLED_LEAF_PROC_BIN does not exist or is empty: ${resolvedBin}`);
    }
    const expectedSha =
      (typeof opts.expectedSha256 === 'string' && opts.expectedSha256.trim()) ||
      (typeof env.LEAF_BUNDLED_LEAF_PROC_SHA256 === 'string' && env.LEAF_BUNDLED_LEAF_PROC_SHA256.trim()) ||
      '';
    const sha256 = verifyOptionalSha256(resolvedBin, expectedSha, path.basename(resolvedBin));
    const { destFile, bytes } = copyLeafProcIntoRuntime(resolvedBin, outDir, spec);
    return {
      skipped: false,
      source: 'explicit',
      target,
      rustTriple,
      outFile: destFile,
      bytes,
      sha256,
    };
  }

  const manifestPath = path.join(repoRoot, 'crates', 'leaf-proc', 'Cargo.toml');
  const cargoTargetDir = env.CARGO_TARGET_DIR?.trim()
    ? path.resolve(repoRoot, env.CARGO_TARGET_DIR.trim())
    : path.join(repoRoot, 'crates', 'leaf-proc', 'target');
  const hostTarget = resolveNodeBundleTarget({ env: {}, platform: hostPlatform, arch: hostArch });
  const isNativeHostTarget = target === hostTarget;
  const needsXwin = hostPlatform !== 'win32' && rustTriple.endsWith('-pc-windows-msvc');

  let buildFailureDetail = '';
  let allowPrebuiltFallback = !shouldBuild;

  // 2. Compile crates/leaf-proc for the requested Rust target triple
  if (shouldBuild) {
    if (!fs.existsSync(manifestPath)) {
      buildFailureDetail = `missing Cargo manifest (${path.relative(repoRoot, manifestPath)})`;
      allowPrebuiltFallback = true;
    } else {
      const cargoArgs = needsXwin
        ? ['xwin', 'build', '--manifest-path', manifestPath, '--release', '--target', rustTriple]
        : ['build', '--manifest-path', manifestPath, '--release', '--target', rustTriple];
      const res = spawnImpl('cargo', cargoArgs, {
        cwd: repoRoot,
        env,
        encoding: 'utf8',
      });
      if (res.status === 0) {
        const builtCandidates = [
          path.join(cargoTargetDir, rustTriple, 'release', exeName),
          ...(isNativeHostTarget ? [path.join(cargoTargetDir, 'release', exeName)] : []),
        ];
        const builtBin = builtCandidates.find((p) => {
          const st = fs.statSync(p, { throwIfNoEntry: false });
          return Boolean(st?.isFile() && st.size > 0);
        });
        if (!builtBin) {
          throw new Error(
            `cargo build succeeded for ${rustTriple} but did not produce ${builtCandidates[0]}`,
          );
        }
        const sha256 = hashFileSha256Sync(builtBin);
        const { destFile, bytes } = copyLeafProcIntoRuntime(builtBin, outDir, spec);
        return {
          skipped: false,
          source: 'cargo',
          target,
          rustTriple,
          outFile: destFile,
          bytes,
          sha256,
        };
      }
      if (res.error?.code === 'ENOENT') {
        buildFailureDetail = 'cargo executable not found in PATH';
        allowPrebuiltFallback = true;
      } else {
        const outputTail = String(res.stderr || res.stdout || res.error?.message || '')
          .trim()
          .slice(-600);
        buildFailureDetail = `cargo ${cargoArgs[0]} failed (exit ${res.status ?? 1})${outputTail ? `: ${outputTail}` : ''}`;
      }
    }
  }

  // 3. Architecture-verified prebuilt release binary (only when build disabled or cargo absent)
  if (allowPrebuiltFallback) {
    const prebuiltCandidates = [
      path.join(cargoTargetDir, rustTriple, 'release', exeName),
      ...(isNativeHostTarget ? [path.join(cargoTargetDir, 'release', exeName)] : []),
      path.join(repoRoot, 'crates', 'leaf-proc', 'target', rustTriple, 'release', exeName),
      ...(isNativeHostTarget
        ? [path.join(repoRoot, 'crates', 'leaf-proc', 'target', 'release', exeName)]
        : []),
    ];
    for (const candidate of new Set(prebuiltCandidates)) {
      const st = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (!st?.isFile() || st.size < 64) continue;
      if (!matchesExecutableHeaderForTarget(candidate, target)) continue;
      const sha256 = hashFileSha256Sync(candidate);
      const { destFile, bytes } = copyLeafProcIntoRuntime(candidate, outDir, spec);
      return {
        skipped: false,
        source: 'prebuilt',
        target,
        rustTriple,
        outFile: destFile,
        bytes,
        sha256,
      };
    }
  }

  const reason = buildFailureDetail || `no prebuilt release ${exeName} found under ${cargoTargetDir}`;
  if (!required) {
    return {
      skipped: true,
      source: 'none',
      target,
      rustTriple,
      outFile: null,
      bytes: 0,
      reason,
    };
  }
  throw new Error(
    `Failed to build or locate native leaf-proc binary for ${target} (${rustTriple}): ${reason}. Ensure Rust toolchain${needsXwin ? ' + cargo-xwin' : ''} and target "${rustTriple}" are installed, or set LEAF_BUNDLED_LEAF_PROC_BIN to a prebuilt ${exeName}.`,
  );
}

export function verifyStagedRunnerPrompts(
  outDir,
  srcPromptsDir = path.join(REPO_ROOT, 'packages', 'runner', 'prompts'),
) {
  return verifyStagedFlatAssets(
    outDir,
    ['packages', 'runner', 'prompts'],
    REQUIRED_RUNNER_PROMPTS,
    srcPromptsDir,
  );
}

export function verifyStagedSidecarBundle(
  sidecarPath = path.join(DESKTOP_ROOT, 'src-tauri', 'resources', 'sidecar', 'ipc-transport.mjs'),
  repoRoot = REPO_ROOT,
) {
  const resolvedEntry = path.resolve(sidecarPath);
  if (
    !fs.existsSync(resolvedEntry) ||
    !fs.statSync(resolvedEntry).isFile() ||
    fs.statSync(resolvedEntry).size === 0
  ) {
    throw new Error(
      `Staged desktop preflight failed: missing standalone sidecar bundle (${path.relative(repoRoot, resolvedEntry)}). Run \`npm --prefix apps/desktop run build:sidecar\`.`,
    );
  }

  const visited = new Set([resolvedEntry]);
  const queue = [resolvedEntry];
  const referencedChunks = new Set();

  while (queue.length > 0) {
    const currentFile = queue.shift();
    const source = fs.readFileSync(currentFile, 'utf8');
    SIDECAR_CHUNK_IMPORT_RE.lastIndex = 0;
    let match;
    while ((match = SIDECAR_CHUNK_IMPORT_RE.exec(source)) !== null) {
      const relSpec = match[1];
      const chunkPath = path.resolve(path.dirname(currentFile), relSpec);
      if (
        !fs.existsSync(chunkPath) ||
        !fs.statSync(chunkPath).isFile() ||
        fs.statSync(chunkPath).size === 0
      ) {
        throw new Error(
          `Staged desktop preflight failed: sidecar bundle (${path.relative(repoRoot, currentFile)}) references missing chunk ${relSpec} (expected ${path.relative(repoRoot, chunkPath)}). Re-run \`npm --prefix apps/desktop run build:sidecar\` and ensure the full resources/sidecar/ directory is copied.`,
        );
      }
      referencedChunks.add(path.basename(chunkPath));
      if (!visited.has(chunkPath)) {
        visited.add(chunkPath);
        queue.push(chunkPath);
      }
    }
  }

  return {
    entry: resolvedEntry,
    referencedChunks: [...referencedChunks].sort(),
  };
}

function cleanStageDir(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
    if (PRESERVED_ROOT_FILES.has(entry.name)) continue;
    fs.rmSync(path.join(outDir, entry.name), { recursive: true, force: true });
  }
}

function copyTreeStats(srcDir, dstDir, opts = {}) {
  const skipTopLevelDirs = opts.skipTopLevelDirs ?? null;
  const relPrefix = opts.relPrefix ?? '';
  const files = opts.collectFiles ? [] : null;
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (fromDir, toDir, depth) => {
    fs.mkdirSync(toDir, { recursive: true });
    for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      if (isStrippedMetaBasename(entry.name)) continue;
      if (depth === 0 && entry.isDirectory() && skipTopLevelDirs?.has(entry.name)) continue;
      const srcPath = path.join(fromDir, entry.name);
      const relFromSrc = path.relative(srcDir, srcPath);
      if (opts.skipFiles?.has(relFromSrc)) continue;
      const dstPath = path.join(toDir, entry.name);
      if (entry.isDirectory()) {
        walk(srcPath, dstPath, depth + 1);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
        fileCount += 1;
        totalBytes += fs.statSync(dstPath).size;
        if (files) {
          const posixRel = relFromSrc.replaceAll('\\', '/');
          files.push(relPrefix ? `${relPrefix}/${posixRel}` : posixRel);
        }
      }
    }
  };
  walk(srcDir, dstDir, 0);
  if (files) files.sort();
  return files ? { fileCount, totalBytes, files } : { fileCount, totalBytes };
}

function latestTreeMtime(dir, opts = {}) {
  if (!fs.existsSync(dir)) return 0;
  let latest = 0;
  const skip = opts.skip ?? new Set(['node_modules', 'dist']);
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || (entry.isDirectory() && skip.has(entry.name))) continue;
      const full = path.join(current, entry.name);
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs > latest) latest = stat.mtimeMs;
        if (entry.isDirectory()) walk(full);
      } catch {
        // A concurrently removed source is rebuilt on the next invocation.
      }
    }
  };
  try {
    const stat = fs.statSync(dir);
    latest = stat.mtimeMs;
  } catch {
    return 0;
  }
  walk(dir);
  return latest;
}

function runtimeDistNeedsBuild(repoRoot = REPO_ROOT) {
  for (const relSrc of REQUIRED_RUNTIME_DIST_ENTRIES) {
    if (!fs.existsSync(path.join(repoRoot, ...relSrc.split('/')))) return true;
  }
  const buildMetaPath = path.join(repoRoot, DIST_BUILD_META_REL);
  let buildMetaMtime = 0;
  try {
    const st = fs.statSync(buildMetaPath);
    if (st.isFile() && st.size > 0) buildMetaMtime = st.mtimeMs;
  } catch {
    buildMetaMtime = 0;
  }
  for (const pkgName of DESKTOP_RUNTIME_PACKAGES) {
    const srcDir = path.join(repoRoot, 'packages', pkgName, 'src');
    const distDir = path.join(repoRoot, 'packages', pkgName, 'dist');
    if (!fs.existsSync(srcDir) || !fs.existsSync(distDir)) return true;
    const distMtime = buildMetaMtime > 0 ? buildMetaMtime : latestTreeMtime(distDir);
    if (latestTreeMtime(srcDir) > distMtime) return true;
  }
  return false;
}

function consoleDistNeedsBuild(consoleIndexHtml, repoRoot = REPO_ROOT) {
  if (!fs.existsSync(consoleIndexHtml)) return true;
  const consoleSources = path.join(repoRoot, 'apps', 'console', 'src');
  const sourceMtime = Math.max(
    latestTreeMtime(consoleSources),
    latestTreeMtime(path.join(repoRoot, 'apps', 'console', 'index.html')),
    latestTreeMtime(path.join(repoRoot, 'apps', 'console', 'vite.config.ts')),
    latestTreeMtime(path.join(repoRoot, 'apps', 'console', 'package.json')),
  );
  return sourceMtime > fs.statSync(consoleIndexHtml).mtimeMs;
}

function ensureRuntimeBuilds(autoBuild, repoRoot = REPO_ROOT) {
  const cliDistEntry = path.join(repoRoot, 'packages', 'cli', 'dist', 'leaf.js');
  const consoleDistDir = path.join(repoRoot, 'apps', 'console', 'dist');
  const consoleIndexHtml = path.join(consoleDistDir, 'index.html');

  if (autoBuild && runtimeDistNeedsBuild(repoRoot)) {
    runNpm(['run', 'build:dist'], repoRoot);
  }
  if (autoBuild && consoleDistNeedsBuild(consoleIndexHtml, repoRoot)) {
    runNpm(['run', 'build:console'], repoRoot);
  }

  if (!fs.existsSync(cliDistEntry)) {
    throw new Error(
      `Missing built packages dist (${path.relative(repoRoot, cliDistEntry)}). Run \`npm run build:dist\` first or pass --build.`,
    );
  }
  if (!fs.existsSync(consoleIndexHtml)) {
    throw new Error(
      `Missing built console dist (${path.relative(repoRoot, consoleIndexHtml)}). Run \`npm --prefix apps/console run build\` first or pass --build.`,
    );
  }
  return consoleDistDir;
}

function statFileStamp(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return { mtimeMs: Math.trunc(st.mtimeMs), size: st.size };
  } catch {
    return null;
  }
}

function sameFileStamp(a, b) {
  if (a === null && b === null) return true;
  if (!a || !b) return false;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function resolvePrepareFingerprintPath(stageCacheDir, targetCacheId, normalizedRepoRoot) {
  const repoHash = crypto
    .createHash('sha256')
    .update(`${STAGE_CACHE_SCHEMA_VERSION}:${targetCacheId}:${normalizedRepoRoot}`)
    .digest('hex')
    .slice(0, 20);
  const safeTarget = targetCacheId.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return path.join(stageCacheDir, `prepare-fingerprint-${safeTarget}-${repoHash}.json`);
}

function verifyPrepareFingerprint({
  fingerprintPath,
  resolvedTarget,
  targetLibc,
  normalizedRepoRoot,
  normalizedSourceNodeModulesDir,
  rootPkgPath,
  lockfilePath,
  nmLockPath,
  nmDirMtimeMs,
}) {
  try {
    if (!fs.statSync(fingerprintPath, { throwIfNoEntry: false })?.isFile()) return null;
    const fp = JSON.parse(fs.readFileSync(fingerprintPath, 'utf8'));
    if (
      !fp ||
      typeof fp !== 'object' ||
      fp.version !== 1 ||
      fp.schemaVersion !== STAGE_CACHE_SCHEMA_VERSION ||
      fp.scriptSha256 !== SELF_SCRIPT_SHA256 ||
      fp.target !== resolvedTarget ||
      (fp.targetLibc ?? null) !== (targetLibc ?? null) ||
      fp.repoRoot !== normalizedRepoRoot ||
      fp.sourceNodeModulesDir !== normalizedSourceNodeModulesDir ||
      fp.nmDirMtimeMs !== nmDirMtimeMs ||
      typeof fp.cacheEntryDir !== 'string' ||
      !fp.cacheEntryDir ||
      typeof fp.cacheKey !== 'string' ||
      !fp.cacheKey ||
      !Array.isArray(fp.pkgStats)
    ) {
      return null;
    }
    if (!sameFileStamp(fp.rootPkgStat ?? null, statFileStamp(rootPkgPath))) return null;
    if (!sameFileStamp(fp.lockfileStat ?? null, statFileStamp(lockfilePath))) return null;
    if (!sameFileStamp(fp.nmLockStat ?? null, statFileStamp(nmLockPath))) return null;

    const cacheMetaPath = path.join(fp.cacheEntryDir, '.template-meta.json');
    const cacheNmDir = path.join(fp.cacheEntryDir, 'node_modules');
    if (!sameFileStamp(fp.cacheMetaStat ?? null, statFileStamp(cacheMetaPath))) return null;
    if (!fs.statSync(cacheNmDir, { throwIfNoEntry: false })?.isDirectory()) return null;

    for (const item of fp.pkgStats) {
      if (!item || typeof item.relInstallPath !== 'string') return null;
      const pkgJsonPath = path.join(
        normalizedSourceNodeModulesDir,
        ...item.relInstallPath.split('/'),
        'package.json',
      );
      if (!sameFileStamp(item.stat ?? null, statFileStamp(pkgJsonPath))) return null;
    }
    return fp;
  } catch {
    return null;
  }
}

/**
 * Prepares shared runtime builds and warms the zero-network `node_modules` template cache
 * without copying/deleting throwaway `/tmp` trees on every invocation. Unchanged trees
 * validate via a stat-based prepare fingerprint in `<50ms` and fail closed on any drift.
 */
export function prepareLocalRuntime(opts = {}) {
  const t0 = performance.now();
  const env = opts.env ?? process.env;
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const autoBuild = opts.autoBuild !== false;
  if (opts.skipBuilds !== true) {
    ensureRuntimeBuilds(autoBuild, repoRoot);
  }

  const resolvedTarget = resolveNodeBundleTarget({
    target: opts.target,
    env,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
  });
  const { platform: targetPlatform } = TARGET_PLATFORM_ARCH[resolvedTarget];
  const targetLibc = resolveTargetLinuxLibc(opts, targetPlatform);
  const targetCacheId = targetLibc ? `${resolvedTarget}:${targetLibc}` : resolvedTarget;

  const sourceNodeModulesDir = path.join(repoRoot, 'node_modules');
  let normalizedRepoRoot = repoRoot;
  let normalizedSourceNodeModulesDir = sourceNodeModulesDir;
  try {
    normalizedRepoRoot = fs.realpathSync(repoRoot);
  } catch {
    // keep resolved path
  }
  let nmDirMtimeMs = -1;
  try {
    const nmSt = fs.statSync(sourceNodeModulesDir);
    if (nmSt.isDirectory()) {
      nmDirMtimeMs = Math.trunc(nmSt.mtimeMs);
      normalizedSourceNodeModulesDir = fs.realpathSync(sourceNodeModulesDir);
    }
  } catch {
    // handled below by dependency plan resolution
  }

  const stageCacheDir = resolveStageCacheDir(opts);
  const rootPkgPath = path.join(repoRoot, 'package.json');
  const lockfilePath = path.join(repoRoot, 'package-lock.json');
  const nmLockPath = path.join(sourceNodeModulesDir, '.package-lock.json');
  const fingerprintPath = resolvePrepareFingerprintPath(stageCacheDir, targetCacheId, normalizedRepoRoot);

  if (opts.useCache !== false && nmDirMtimeMs >= 0) {
    const hit = verifyPrepareFingerprint({
      fingerprintPath,
      resolvedTarget,
      targetLibc,
      normalizedRepoRoot,
      normalizedSourceNodeModulesDir,
      rootPkgPath,
      lockfilePath,
      nmLockPath,
      nmDirMtimeMs,
    });
    if (hit) {
      return {
        ok: true,
        target: resolvedTarget,
        cacheHit: true,
        fingerprintHit: true,
        cacheEntryDir: hit.cacheEntryDir,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }
  }

  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
  const requiredDeps = opts.requiredDeps
    ? [...new Set(opts.requiredDeps)]
    : Object.keys(resolveRequiredRuntimeDepSpecs(rootPkg));
  const plan = resolveLocalRuntimeDependencyPlan({
    repoRoot,
    target: resolvedTarget,
    env,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
    requiredDeps,
  });
  if (!plan.ok) {
    return {
      ok: false,
      target: plan.target,
      reason: plan.reason,
      cacheHit: false,
      fingerprintHit: false,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }

  const cacheParentDir = path.join(stageCacheDir, 'node-modules');
  const cacheEntryDir = path.join(
    cacheParentDir,
    `${plan.target}-${plan.cacheKey.slice(0, 28)}`,
  );
  const existingMeta = readValidNodeModulesCacheMeta(cacheEntryDir, plan);
  let cacheHit = Boolean(existingMeta);

  if (!existingMeta) {
    fs.mkdirSync(cacheParentDir, { recursive: true });
    const tmpBuildDir = path.join(
      cacheParentDir,
      `.tmp-nm-${plan.target}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    try {
      const stats = materializeResolvedPackagesIntoDir(plan, tmpBuildDir);
      fs.writeFileSync(
        path.join(tmpBuildDir, '.template-meta.json'),
        `${JSON.stringify({
          version: 1,
          target: plan.target,
          cacheKey: plan.cacheKey,
          ...stats,
        })}\n`,
        'utf8',
      );
      try {
        replaceCacheDirAtomically(
          tmpBuildDir,
          cacheEntryDir,
          () => Boolean(readValidNodeModulesCacheMeta(cacheEntryDir, plan)),
          opts.renameSyncImpl ?? fs.renameSync,
        );
      } catch {
        // Another concurrent preparer may have published the cache entry first.
      }
    } finally {
      fs.rmSync(tmpBuildDir, { recursive: true, force: true });
    }
  }

  const cacheMetaStat = statFileStamp(path.join(cacheEntryDir, '.template-meta.json'));
  if (opts.useCache !== false && cacheMetaStat) {
    try {
      fs.mkdirSync(stageCacheDir, { recursive: true });
      const pkgStats = plan.packages.map((entry) => ({
        relInstallPath: entry.relInstallPath,
        stat: statFileStamp(path.join(entry.realDir, 'package.json')),
      }));
      const fpPayload = {
        version: 1,
        schemaVersion: STAGE_CACHE_SCHEMA_VERSION,
        scriptSha256: SELF_SCRIPT_SHA256,
        target: plan.target,
        targetLibc: targetLibc ?? null,
        repoRoot: normalizedRepoRoot,
        sourceNodeModulesDir: plan.sourceNodeModulesDir,
        nmDirMtimeMs,
        rootPkgStat: statFileStamp(rootPkgPath),
        lockfileStat: statFileStamp(lockfilePath),
        nmLockStat: statFileStamp(nmLockPath),
        cacheEntryDir,
        cacheKey: plan.cacheKey,
        cacheMetaStat,
        pkgStats,
      };
      const tmpFp = `${fingerprintPath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmpFp, `${JSON.stringify(fpPayload)}\n`, 'utf8');
      fs.renameSync(tmpFp, fingerprintPath);
    } catch {
      // Best-effort fingerprint write; cache remains valid without it.
    }
  }

  return {
    ok: true,
    target: plan.target,
    cacheHit,
    fingerprintHit: false,
    cacheEntryDir,
    elapsedMs: Math.round(performance.now() - t0),
  };
}

// Gateway discovers built-in adapters from disk, outside the static import graph.
function verifyStagedBuiltinAdapters(outDir) {
  for (const pkgName of ['adapter-dingtalk', 'adapter-feishu']) {
    const dir = path.join(outDir, 'packages', pkgName);
    for (const file of ['package.json', 'leaf-plugin.json', 'dist/index.js']) {
      const target = path.join(dir, file);
      const stat = fs.statSync(target, { throwIfNoEntry: false });
      if (!stat?.isFile() || !stat.size) {
        throw new Error(`Staged local runtime incomplete: missing ${path.relative(outDir, target)}`);
      }
    }
  }
}

export function stageLocalRuntime(outDir = RUNTIME_STAGE_OUT, opts = {}) {
  const t0 = performance.now();
  const consoleDistDir = ensureRuntimeBuilds(Boolean(opts.autoBuild));
  const skillsSrcDir = path.join(REPO_ROOT, 'skills');
  const gatewayAssetsSrcDir = path.join(REPO_ROOT, 'packages', 'gateway', 'assets');
  const harnessBinSrcDir = path.join(REPO_ROOT, 'packages', 'harness', 'bin');
  const runnerPromptsSrcDir = path.join(REPO_ROOT, 'packages', 'runner', 'prompts');

  if (!fs.existsSync(skillsSrcDir) || !fs.statSync(skillsSrcDir).isDirectory()) {
    throw new Error(
      `Missing built-in skills directory (${path.relative(REPO_ROOT, skillsSrcDir)}).`,
    );
  }
  if (!fs.existsSync(gatewayAssetsSrcDir) || !fs.statSync(gatewayAssetsSrcDir).isDirectory()) {
    throw new Error(
      `Missing gateway assets directory (${path.relative(REPO_ROOT, gatewayAssetsSrcDir)}).`,
    );
  }
  if (!fs.existsSync(harnessBinSrcDir) || !fs.statSync(harnessBinSrcDir).isDirectory()) {
    throw new Error(
      `Missing harness bin directory (${path.relative(REPO_ROOT, harnessBinSrcDir)}).`,
    );
  }
  if (!fs.existsSync(runnerPromptsSrcDir) || !fs.statSync(runnerPromptsSrcDir).isDirectory()) {
    throw new Error(
      `Missing runner prompts directory (${path.relative(REPO_ROOT, runnerPromptsSrcDir)}).`,
    );
  }

  cleanStageDir(outDir);

  let fileCount = 0;
  let totalBytes = 0;
  let packageCount = 0;

  // 1. Standalone root package.json ensuring Node 24 ESM + explicit prod runtime dependencies
  //    aligned with the desktop application version (`tauri.conf.json` / `apps/desktop/package.json`).
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const runtimeDeps = resolveRequiredRuntimeDepSpecs(rootPkg);
  const stagedVersion =
    typeof opts.version === 'string' && opts.version.trim()
      ? opts.version.trim()
      : resolveStagedDesktopVersion(DESKTOP_ROOT, REPO_ROOT);
  const stagedPkgPath = path.join(outDir, 'package.json');
  const stagedPkgContent = `${JSON.stringify(
    {
      name: 'leaf-agent-desktop-runtime',
      version: stagedVersion,
      private: true,
      type: 'module',
      engines: { node: `>=${MIN_BUNDLED_NODE_VERSION}` },
      dependencies: runtimeDeps,
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(stagedPkgPath, stagedPkgContent, 'utf8');
  fileCount += 1;
  totalBytes += Buffer.byteLength(stagedPkgContent, 'utf8');

  // 2. Stage leaf and ctx for POSIX and Windows shells.
  const binOutDir = path.join(outDir, 'bin');
  fs.mkdirSync(binOutDir, { recursive: true });
  for (const binFile of ['desktop-runtime.mjs', 'cli-runtime.mjs', 'leaf.mjs', 'leaf', 'leaf.cmd', 'ctx.mjs', 'ctx', 'ctx.cmd']) {
    const srcBin = binFile === 'desktop-runtime.mjs'
      ? path.join(REPO_ROOT, 'apps', 'desktop', 'src', binFile)
      : path.join(REPO_ROOT, 'packages', 'cli', 'bin', binFile);
    if (!fs.existsSync(srcBin)) continue;
    const dstBin = path.join(binOutDir, binFile);
    fs.copyFileSync(srcBin, dstBin);
    if (process.platform !== 'win32' && (binFile === 'ctx' || binFile === 'leaf')) {
      fs.chmodSync(dstBin, 0o755);
    }
    fileCount += 1;
    totalBytes += fs.statSync(dstBin).size;
  }

  // 2b. Stage native `crates/leaf-proc` supervisor binary (`bin/leaf-proc` or `bin/leaf-proc.exe`).
  //     Required when explicit binary/target/build is requested; opportunistic prebuilt copy otherwise
  //     so platform-neutral Stage 1 succeeds on Rust-less host runners before per-target packaging.
  const stageEnv = opts.env ?? process.env;
  const leafProcExplicitlyRequested = Boolean(
    opts.leafProcBin ||
      stageEnv.LEAF_BUNDLED_LEAF_PROC_BIN?.trim() ||
      opts.target ||
      opts.buildLeafProc ||
      opts.requireLeafProc,
  );
  const stagedLeafProcRes = stageLeafProcBinary(outDir, {
    repoRoot: REPO_ROOT,
    env: stageEnv,
    target: opts.target,
    explicitBin: opts.leafProcBin,
    expectedSha256: opts.leafProcSha256,
    build: opts.buildLeafProc ?? Boolean(opts.target || opts.autoBuild),
    required: opts.requireLeafProc ?? leafProcExplicitlyRequested,
  });
  const stagedLeafProc = stagedLeafProcRes.skipped ? null : stagedLeafProcRes;
  if (stagedLeafProc) {
    fileCount += 1;
    totalBytes += stagedLeafProc.bytes;
  }

  // 3. Stage allowlisted workspace package manifests, pre-built `packages/*/dist/` outputs
  //    from `npm run build:dist` (including `packages/cli/dist/_chunks`, `ctx-bundle`, and
  //    `.build-meta.json`), and static package assets.
  const packagesDir = path.join(REPO_ROOT, 'packages');
  const stagedDistFiles = [];
  for (const pkgName of DESKTOP_RUNTIME_PACKAGES) {
    const pkgDist = path.join(packagesDir, pkgName, 'dist');
    if (!fs.existsSync(pkgDist)) {
      throw new Error(
        `Missing built package dist (packages/${pkgName}/dist). Run \`npm run build:dist\` first.`,
      );
    }
    const dstPkgDir = path.join(outDir, 'packages', pkgName);
    fs.mkdirSync(dstPkgDir, { recursive: true });

    const copiedDist = copyTreeStats(pkgDist, path.join(dstPkgDir, 'dist'), {
      collectFiles: true,
      relPrefix: `${pkgName}/dist`,
    });
    fileCount += copiedDist.fileCount;
    totalBytes += copiedDist.totalBytes;
    stagedDistFiles.push(...copiedDist.files);

    const srcPkgJson = path.join(packagesDir, pkgName, 'package.json');
    if (fs.existsSync(srcPkgJson)) {
      const dstPkgJson = path.join(dstPkgDir, 'package.json');
      fs.copyFileSync(srcPkgJson, dstPkgJson);
      fileCount += 1;
      totalBytes += fs.statSync(dstPkgJson).size;
    }

    const srcPluginManifest = path.join(packagesDir, pkgName, 'leaf-plugin.json');
    if (fs.existsSync(srcPluginManifest)) {
      const manifest = path.join(dstPkgDir, 'leaf-plugin.json');
      fs.copyFileSync(srcPluginManifest, manifest);
      fileCount += 1;
      totalBytes += fs.statSync(manifest).size;
    }

    if (pkgName === 'cli') {
      // The supervisor imports this helper relative to its own package.
      const runtime = path.join(dstPkgDir, 'bin', 'cli-runtime.mjs');
      fs.mkdirSync(path.dirname(runtime), { recursive: true });
      fs.copyFileSync(path.join(binOutDir, 'cli-runtime.mjs'), runtime);
      fileCount += 1;
      totalBytes += fs.statSync(runtime).size;
    }

    // Preserve offline artifact libraries (e.g. `chart.umd.js`) beside `packages/gateway/dist/`
    // so `packages/gateway/dist/routes/static-console.js` serves `/artifact-libs/*` offline.
    if (pkgName === 'gateway') {
      const copiedAssets = stageGatewayAssets(outDir, gatewayAssetsSrcDir);
      fileCount += copiedAssets.fileCount;
      totalBytes += copiedAssets.totalBytes;
    }

    // Preserve static 0755 OAR envelope launcher shims (`leaf-oar-launcher`, `leaf-oar-launcher.cmd`)
    // beside `packages/harness/dist/` so `resolveStaticLauncherShimPath()` works in packaged runtimes.
    if (pkgName === 'harness') {
      const copiedBins = stageHarnessBins(outDir, harnessBinSrcDir);
      fileCount += copiedBins.fileCount;
      totalBytes += copiedBins.totalBytes;
    }

    // Preserve system prompt markdown templates (`root-system-prompt.md`, `worker-system-prompt.md`,
    // `shared-workspace-guide.md`) beside `packages/runner/dist/` so `prompt-builder.ts` never ENOENTs.
    if (pkgName === 'runner') {
      const copiedPrompts = stageRunnerPrompts(outDir, runnerPromptsSrcDir);
      fileCount += copiedPrompts.fileCount;
      totalBytes += copiedPrompts.totalBytes;
    }

    packageCount += 1;
  }
  stagedDistFiles.sort();

  // 4. Stage built `apps/console/dist/**` for local Gateway static hosting
  const copiedConsole = copyTreeStats(consoleDistDir, path.join(outDir, 'apps', 'console', 'dist'));
  fileCount += copiedConsole.fileCount;
  totalBytes += copiedConsole.totalBytes;

  // 4b. Stage built-in `skills/**` (`compact/SKILL.md`, `discovery/SKILL.md`, `issue/SKILL.md`, `skill-creator/SKILL.md`, etc.)
  //     so packaged local agents and Gateway `/api/skills` resolve bundled skills without ENOENT.
  const copiedSkills = stageBundledSkills(outDir, skillsSrcDir);
  fileCount += copiedSkills.fileCount;
  totalBytes += copiedSkills.totalBytes;

  // 4c. Stage root `LICENSE` and `docs/THIRD_PARTY_NOTICES.md` into the runtime root so packaged
  //     desktop installers always ship license and third-party attribution notices alongside bundled code.
  const copiedLegalNotices = stageLegalNotices(outDir, REPO_ROOT);
  fileCount += copiedLegalNotices.fileCount;
  totalBytes += copiedLegalNotices.totalBytes;

  // 5. Materialize standalone production `node_modules/` deterministically from compatible local
  //    monorepo `node_modules/` (or per-target template cache) with zero network dependency,
  //    zero monorepo symlinks, and strict target OS/arch native binary validation.
  const resolvedTarget = resolveNodeBundleTarget({
    target: opts.target,
    env: stageEnv,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
  });
  const nmStaged = stageRuntimeNodeModules(outDir, {
    repoRoot: REPO_ROOT,
    target: resolvedTarget,
    env: stageEnv,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
    requiredDeps: Object.keys(runtimeDeps),
    cacheDir: opts.cacheDir,
    useCache: opts.useCache,
    offline: opts.offline,
    allowNpmFallback: opts.allowNpmFallback,
    forceNpmInstall: opts.forceNpmInstall,
    spawnSyncImpl: opts.spawnSyncImpl,
  });
  const nodeModulesDir = path.join(outDir, 'node_modules');

  // 5a. Prune dead compile-time / sourcemap / doc bloat before validating & measuring payload size.
  const postPruned = pruneStagedRuntime(outDir, { skipNodeModules: nmStaged.prePruned });
  const pruned = {
    prunedFiles: nmStaged.prunedFiles + postPruned.prunedFiles,
    prunedBytes: nmStaged.prunedBytes + postPruned.prunedBytes,
    prunedDirs: nmStaged.prunedDirs + postPruned.prunedDirs,
  };

  const realOutDir = fs.realpathSync(outDir);
  const nmStats = measureAndValidateNodeModules(nodeModulesDir, realOutDir);
  const finalStats = measureStagedTree(outDir, nmStats);
  fileCount = finalStats.fileCount;
  totalBytes = finalStats.totalBytes;

  // 5b. Normalize POSIX world-read/traverse bits (a+rX) so restrictive builder umasks (e.g. 0007)
  //     never leave 0660/0770 files inside AppImage/.deb/.dmg resource trees.
  normalizePosixReadTraversePerms(outDir);

  // 6. Hard post-stage self-check: verify core runtime artifacts, built-in skills, AND runtime npm packages
  const requiredFiles = [
    path.join(outDir, 'package.json'),
    ...REQUIRED_LEGAL_NOTICES.map(({ dstName }) => path.join(outDir, dstName)),
    path.join(outDir, 'bin', 'leaf.mjs'),
    path.join(outDir, 'bin', 'desktop-runtime.mjs'),
    path.join(outDir, 'bin', 'leaf'),
    path.join(outDir, 'bin', 'leaf.cmd'),
    path.join(outDir, 'bin', 'ctx.mjs'),
    path.join(outDir, 'bin', 'ctx'),
    path.join(outDir, 'bin', 'ctx.cmd'),
    ...REQUIRED_RUNTIME_DIST_ENTRIES.map((rel) => path.join(outDir, ...rel.split('/'))),
    ...REQUIRED_GATEWAY_ASSETS.map((asset) =>
      path.join(outDir, 'packages', 'gateway', 'assets', asset),
    ),
    ...REQUIRED_HARNESS_BINS.map((binFile) =>
      path.join(outDir, 'packages', 'harness', 'bin', binFile),
    ),
    ...REQUIRED_RUNNER_PROMPTS.map((promptFile) =>
      path.join(outDir, 'packages', 'runner', 'prompts', promptFile),
    ),
    path.join(outDir, 'apps', 'console', 'dist', 'index.html'),
    ...REQUIRED_BUNDLED_SKILLS.map((skill) => path.join(outDir, 'skills', skill, 'SKILL.md')),
    ...REQUIRED_RUNTIME_DEPS.map(dep => path.join(outDir, 'node_modules', dep, 'package.json')),
    path.join(outDir, 'node_modules', '@imagemagick', 'magick-wasm', 'dist', 'x86', 'magick.wasm'),
    path.join(outDir, 'node_modules', '@jsquash', 'webp', 'codec', 'enc', 'webp_enc.wasm'),
    path.join(outDir, 'node_modules', '@silvia-odwyer', 'photon-node', 'photon_rs_bg.wasm'),
  ];
  for (const reqFile of requiredFiles) {
    if (!fs.existsSync(reqFile)) {
      throw new Error(`Staged local runtime incomplete: missing ${path.relative(outDir, reqFile)}`);
    }
  }
  verifyStagedDistBuildMeta(outDir, REPO_ROOT);
  verifyStagedBuiltinAdapters(outDir);
  const stagedSkills = verifyStagedRuntimeSkills(outDir, skillsSrcDir);
  const stagedGatewayAssets = verifyStagedGatewayAssets(outDir, gatewayAssetsSrcDir);
  const stagedHarnessBins = verifyStagedHarnessBins(outDir, harnessBinSrcDir);
  const stagedRunnerPrompts = verifyStagedRunnerPrompts(outDir, runnerPromptsSrcDir);
  const stagedLegalNotices = verifyStagedLegalNotices(outDir, REPO_ROOT);
  const resolvedDependencies = verifyStagedRuntimeDependencies(outDir, {
    target: resolvedTarget,
    platform: opts.platform ?? process.platform,
    arch: opts.arch ?? process.arch,
  });

  const defaultSidecarPath = path.join(
    DESKTOP_ROOT,
    'src-tauri',
    'resources',
    'sidecar',
    'ipc-transport.mjs',
  );
  const sidecarPathToVerify = opts.sidecarPath
    ? path.resolve(opts.sidecarPath)
    : path.resolve(outDir) === path.resolve(RUNTIME_STAGE_OUT) && fs.existsSync(defaultSidecarPath)
      ? defaultSidecarPath
      : null;
  const stagedSidecar = sidecarPathToVerify
    ? verifyStagedSidecarBundle(sidecarPathToVerify, REPO_ROOT)
    : null;

  const elapsedMs = Math.round(performance.now() - t0);
  return {
    outDir,
    version: stagedVersion,
    packageCount,
    stagedLeafProc,
    stagedSkills,
    stagedGatewayAssets,
    stagedHarnessBins,
    stagedRunnerPrompts,
    stagedLegalNotices,
    stagedSidecarChunks: stagedSidecar?.referencedChunks ?? [],
    stagedDistFiles,
    fileCount,
    totalBytes,
    nodeModulesBytes: nmStats.totalBytes,
    nodeModulesSource: nmStaged.source,
    prunedFiles: pruned.prunedFiles,
    prunedBytes: pruned.prunedBytes,
    resolvedDependencies,
    elapsedMs,
  };
}

function hashFileSha256Sync(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function verifyStagedDistBuildMeta(runtimeDir, repoRoot) {
  const buildMetaPath = path.join(runtimeDir, DIST_BUILD_META_REL);
  if (!fs.existsSync(buildMetaPath)) {
    throw new Error(
      `Staged desktop preflight failed: missing dist build metadata (${path.relative(repoRoot, buildMetaPath)}). Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
    );
  }
  let buildMeta;
  try {
    buildMeta = JSON.parse(fs.readFileSync(buildMetaPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Staged desktop preflight failed: unreadable dist build metadata (${path.relative(repoRoot, buildMetaPath)}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!buildMeta || typeof buildMeta !== 'object' || !buildMeta.outputs || typeof buildMeta.outputs !== 'object') {
    throw new Error(
      `Staged desktop preflight failed: invalid dist build metadata (${path.relative(repoRoot, buildMetaPath)}). Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
    );
  }
  for (const relOutput of Object.keys(buildMeta.outputs)) {
    if (typeof relOutput !== 'string' || !relOutput) continue;
    const pkgMatch = /^packages\/([^/]+)\/dist\//.exec(relOutput);
    if (!pkgMatch || !DESKTOP_RUNTIME_PACKAGE_SET.has(pkgMatch[1])) continue;
    const absOutput = path.join(runtimeDir, ...relOutput.split('/'));
    const st = fs.statSync(absOutput, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0) {
      throw new Error(
        `Staged desktop preflight failed: missing staged runtime dist file ${relOutput}. Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
      );
    }
  }
  const repoBuildMetaPath = path.join(repoRoot, DIST_BUILD_META_REL);
  if (fs.existsSync(repoBuildMetaPath) && fs.statSync(repoBuildMetaPath).size > 0) {
    const stagedMetaSha = hashFileSha256Sync(buildMetaPath);
    const repoMetaSha = hashFileSha256Sync(repoBuildMetaPath);
    if (stagedMetaSha !== repoMetaSha) {
      throw new Error(
        `Staged desktop preflight failed: staged dist .build-meta.json is stale (${stagedMetaSha.slice(0, 12)} !== repo ${repoMetaSha.slice(0, 12)}). Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
      );
    }
  }
}

/**
 * Fail-closed freshness & completeness gate for pre-staged Tauri desktop resources.
 * Prevents packaging stale `resources/runtime/` or `resources/sidecar/ipc-transport.mjs`
 * (e.g. version drift, outdated `console`/`cli`/`ctx` builds, missing shared chunks,
 * or missing `chart.umd.js` / `leaf-oar-launcher` / bundled skills) when CI or local
 * container runners bypass `beforeBuildCommand`.
 */
export function verifyStagedDesktopResources(opts = {}) {
  const common = verifySharedDesktopResources(opts);
  const resolvedTarget = resolveNodeBundleTarget(opts);
  const target = verifyBundledNode(common.runtimeDir, resolvedTarget);
  const leafProc = verifyBundledLeafProc(common.runtimeDir, resolvedTarget, {
    probe: Boolean(opts.probeLeafProc),
  });
  return { ...common, target, leafProc };
}

// The shared archive is intentionally platform-neutral. Each isolated target
// must run the full check above after preparing its own Node executable.
export function verifySharedDesktopResources(opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const desktopRoot = path.resolve(opts.desktopRoot ?? path.join(repoRoot, 'apps', 'desktop'));
  const runtimeDir = path.resolve(
    opts.runtimeDir ?? path.join(desktopRoot, 'src-tauri', 'resources', 'runtime'),
  );
  const sidecarPath = path.resolve(
    opts.sidecarPath ?? path.join(desktopRoot, 'src-tauri', 'resources', 'sidecar', 'ipc-transport.mjs'),
  );
  const bootIndexPath = path.resolve(
    opts.bootIndexPath ?? path.join(desktopRoot, 'boot', 'index.html'),
  );

  if (!fs.existsSync(bootIndexPath) || fs.statSync(bootIndexPath).size === 0) {
    throw new Error(
      `Staged desktop preflight failed: missing boot page (${path.relative(repoRoot, bootIndexPath)}).`,
    );
  }
  const stagedSidecar = verifyStagedSidecarBundle(sidecarPath, repoRoot);

  const expectedVersion = resolveStagedDesktopVersion(desktopRoot, repoRoot);
  const stagedPkgPath = path.join(runtimeDir, 'package.json');
  if (!fs.existsSync(stagedPkgPath)) {
    throw new Error(
      `Staged desktop preflight failed: missing staged runtime package.json (${path.relative(repoRoot, stagedPkgPath)}). Run \`npm --prefix apps/desktop run stage:runtime\`.`,
    );
  }
  let stagedPkg;
  try {
    stagedPkg = JSON.parse(fs.readFileSync(stagedPkgPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Staged desktop preflight failed: unreadable ${path.relative(repoRoot, stagedPkgPath)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (stagedPkg?.version !== expectedVersion) {
    throw new Error(
      `Staged desktop preflight failed: staged runtime version "${String(stagedPkg?.version ?? '')}" does not match desktop version "${expectedVersion}". Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
    );
  }

  const stagedConsoleIndex = path.join(runtimeDir, 'apps', 'console', 'dist', 'index.html');
  if (!fs.existsSync(stagedConsoleIndex) || fs.statSync(stagedConsoleIndex).size === 0) {
    throw new Error(
      `Staged desktop preflight failed: missing staged console dist (${path.relative(repoRoot, stagedConsoleIndex)}).`,
    );
  }
  const stagedConsoleSha256 = hashFileSha256Sync(stagedConsoleIndex);
  const repoConsoleIndex = path.join(repoRoot, 'apps', 'console', 'dist', 'index.html');
  if (fs.existsSync(repoConsoleIndex) && fs.statSync(repoConsoleIndex).size > 0) {
    const repoConsoleSha256 = hashFileSha256Sync(repoConsoleIndex);
    if (stagedConsoleSha256 !== repoConsoleSha256) {
      throw new Error(
        `Staged desktop preflight failed: staged console index.html is stale (${stagedConsoleSha256.slice(0, 12)} !== repo ${repoConsoleSha256.slice(0, 12)}). Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
      );
    }
  }

  const launcher = path.join(runtimeDir, 'bin', 'desktop-runtime.mjs');
  if (!fs.existsSync(launcher) || fs.statSync(launcher).size === 0) {
    throw new Error('Staged desktop preflight failed: missing desktop-runtime.mjs');
  }
  const sourceLauncher = path.join(desktopRoot, 'src', 'desktop-runtime.mjs');
  if (fs.existsSync(sourceLauncher) && hashFileSha256Sync(launcher) !== hashFileSha256Sync(sourceLauncher)) {
    throw new Error('Staged desktop preflight failed: stale desktop-runtime.mjs');
  }
  const stagedCliEntry = path.join(runtimeDir, 'packages', 'cli', 'dist', 'leaf.js');
  if (!fs.existsSync(stagedCliEntry) || fs.statSync(stagedCliEntry).size === 0) {
    throw new Error(
      `Staged desktop preflight failed: missing staged CLI entry (${path.relative(repoRoot, stagedCliEntry)}).`,
    );
  }
  const stagedCliSha256 = hashFileSha256Sync(stagedCliEntry);
  const repoCliEntry = path.join(repoRoot, 'packages', 'cli', 'dist', 'leaf.js');
  if (fs.existsSync(repoCliEntry) && fs.statSync(repoCliEntry).size > 0) {
    const repoCliSha256 = hashFileSha256Sync(repoCliEntry);
    if (stagedCliSha256 !== repoCliSha256) {
      throw new Error(
        `Staged desktop preflight failed: staged CLI leaf.js is stale (${stagedCliSha256.slice(0, 12)} !== repo ${repoCliSha256.slice(0, 12)}). Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
      );
    }
  }

  for (const relEntry of [
    'packages/cli/dist/index.js',
    'packages/cli/dist/ctx/index.js',
    'packages/cli/dist/ctx-bundle/index.js',
  ]) {
    const absEntry = path.join(runtimeDir, ...relEntry.split('/'));
    if (!fs.existsSync(absEntry) || !fs.statSync(absEntry).isFile() || fs.statSync(absEntry).size === 0) {
      throw new Error(
        `Staged desktop preflight failed: missing staged CLI entry (${path.relative(repoRoot, absEntry)}). Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
      );
    }
  }
  for (const [relEntry, label] of [
    ['packages/cli/dist/ctx/index.js', 'ctx/index.js'],
    ['packages/cli/dist/ctx-bundle/index.js', 'ctx-bundle/index.js'],
  ]) {
    const stagedEntry = path.join(runtimeDir, ...relEntry.split('/'));
    const repoEntry = path.join(repoRoot, ...relEntry.split('/'));
    if (fs.existsSync(repoEntry) && fs.statSync(repoEntry).size > 0) {
      const stagedSha = hashFileSha256Sync(stagedEntry);
      const repoSha = hashFileSha256Sync(repoEntry);
      if (stagedSha !== repoSha) {
        throw new Error(
          `Staged desktop preflight failed: staged CLI ${label} is stale (${stagedSha.slice(0, 12)} !== repo ${repoSha.slice(0, 12)}). Re-run \`npm --prefix apps/desktop run stage:runtime\`.`,
        );
      }
    }
  }
  verifyStagedDistBuildMeta(runtimeDir, repoRoot);

  verifyStagedBuiltinAdapters(runtimeDir);
  const stagedSkills = verifyStagedRuntimeSkills(runtimeDir, path.join(repoRoot, 'skills'));
  const stagedGatewayAssets = verifyStagedGatewayAssets(
    runtimeDir,
    path.join(repoRoot, 'packages', 'gateway', 'assets'),
  );
  const stagedHarnessBins = verifyStagedHarnessBins(
    runtimeDir,
    path.join(repoRoot, 'packages', 'harness', 'bin'),
  );
  const stagedRunnerPrompts = verifyStagedRunnerPrompts(
    runtimeDir,
    path.join(repoRoot, 'packages', 'runner', 'prompts'),
  );
  const stagedLegalNotices = verifyStagedLegalNotices(runtimeDir, repoRoot);

  return {
    ok: true,
    runtimeDir,
    version: expectedVersion,
    consoleSha256: stagedConsoleSha256,
    cliSha256: stagedCliSha256,
    stagedSkills,
    stagedGatewayAssets,
    stagedHarnessBins,
    stagedRunnerPrompts,
    stagedLegalNotices,
    stagedSidecarChunks: stagedSidecar.referencedChunks,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let prepareOnly = false;
  let autoBuild = false;
  let buildLeafProc = false;
  let target = null;
  let leafProcBin = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--prepare-only') {
      prepareOnly = true;
    } else if (arg === '--build') {
      autoBuild = true;
    } else if (arg === '--build-leaf-proc') {
      buildLeafProc = true;
    } else if (arg === '--target' && i + 1 < argv.length) {
      target = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
    } else if (arg === '--leaf-proc-bin' && i + 1 < argv.length) {
      leafProcBin = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--leaf-proc-bin=')) {
      leafProcBin = arg.slice('--leaf-proc-bin='.length);
    }
  }
  if (prepareOnly) {
    // Finish shared builds and warm zero-network runtime staging caches before parallel desktop tests run.
    prepareLocalRuntime({
      repoRoot: REPO_ROOT,
      target: target || undefined,
      autoBuild: true,
    });
  } else {
    const res = stageLocalRuntime(RUNTIME_STAGE_OUT, {
      autoBuild,
      buildLeafProc: buildLeafProc || undefined,
      target: target || undefined,
      leafProcBin: leafProcBin || undefined,
    });
    const procLabel = res.stagedLeafProc
      ? ` + leaf-proc(${res.stagedLeafProc.target}:${res.stagedLeafProc.source})`
      : '';
    process.stdout.write(
      `stage:runtime: staged ${res.packageCount} packages + console + ${res.stagedSkills.length} skills${procLabel} (${res.fileCount} files, ${(res.totalBytes / 1024).toFixed(1)} KB; pruned ${res.prunedFiles} files, ${(res.prunedBytes / 1024).toFixed(1)} KB) -> ${path.relative(REPO_ROOT, res.outDir)} in ${res.elapsedMs}ms\n`,
    );
  }
}
