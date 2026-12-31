#!/usr/bin/env node
/**
 * CWD-independent Tauri v2 pre-build/pre-dev helper.
 *
 * Always resolves workspace paths from `import.meta.url`, so Tauri CLI works identically
 * whether invoked from repo root, `apps/desktop`, or `apps/desktop/src-tauri`:
 *   - default (build mode): builds the Console and workspace packages,
 *     bundles the standalone Node 24 sidecar
 *     (`apps/desktop/src-tauri/resources/sidecar/ipc-transport.mjs`), stages the
 *     self-contained local `leaf up` runtime (`apps/desktop/src-tauri/resources/runtime/`),
 *     bundles the target platform's official Node 24 LTS single binary
 *     (`resources/runtime/node/bin/node` or Windows `resources/runtime/node/node.exe`),
 *     AND builds/stages the target platform's native `crates/leaf-proc` supervisor
 *     (`resources/runtime/bin/leaf-proc` or Windows `resources/runtime/bin/leaf-proc.exe`).
 *   - `--dev`: prepares local development assets for the static boot page.
 *   - `--skip-node-bundle` or `LEAF_SKIP_NODE_BUNDLE=1`: skips bundling Node for fast local dev.
 *   - `--skip-leaf-proc` or `LEAF_SKIP_LEAF_PROC=1`: skips building/bundling `leaf-proc` for fast local dev.
 *   - `--target <triple|target>` / `LEAF_DESKTOP_NODE_TARGET` / `TAURI_ENV_TARGET_TRIPLE`:
 *     selects target (`darwin-arm64`, `darwin-x64`, `win-x64`, `linux-x64`, `linux-arm64`).
 *   - `LEAF_NODE_CACHE_DIR`: local cache directory for downloaded Node archives & SHASUMS256.
 *   - `LEAF_BUNDLED_NODE_BIN`: offline/explicit single Node binary path override.
 *   - `LEAF_BUNDLED_LEAF_PROC_BIN`: offline/explicit prebuilt `leaf-proc(.exe)` binary path override.
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundleDesktopSidecar, DESKTOP_ROOT, REPO_ROOT } from './bundle-sidecar.mjs';
import {
  RUNTIME_STAGE_OUT,
  buildNpmSpawnSpec,
  stageLeafProcBinary,
  stageLocalRuntime,
  verifyBundledLeafProc,
  verifyStagedDesktopResources,
} from './stage-local-runtime.mjs';

import {
  MIN_BUNDLED_NODE_MAJOR,
  MIN_BUNDLED_NODE_VERSION,
  validateBundledNodeVersion,
  SUPPORTED_NODE_TARGETS,
  normalizeNodeBundleTarget,
  resolveNodeBundleTarget,
  resolveRustTargetTriple,
} from './node-target.mjs';
import { verifyDesktopVersionParity } from './verify-desktop-version.mjs';
export {
  MIN_BUNDLED_NODE_MAJOR,
  SUPPORTED_NODE_TARGETS,
  normalizeNodeBundleTarget,
  resolveNodeBundleTarget,
  resolveRustTargetTriple,
  verifyBundledLeafProc,
  verifyDesktopVersionParity,
};


export const DEFAULT_BUNDLED_NODE_VERSION = MIN_BUNDLED_NODE_VERSION;
export const DEFAULT_NODE_DIST_BASE_URL = 'https://nodejs.org/dist';

function isTruthyFlag(val) {
  if (typeof val !== 'string') return false;
  const lower = val.trim().toLowerCase();
  return lower === '1' || lower === 'true' || lower === 'yes';
}

export function resolveBundledNodeVersion(opts = {}) {
  const env = opts.env ?? process.env;
  const raw =
    (typeof opts.version === 'string' && opts.version.trim()) ||
    (typeof env.LEAF_BUNDLED_NODE_VERSION === 'string' && env.LEAF_BUNDLED_NODE_VERSION.trim()) ||
    DEFAULT_BUNDLED_NODE_VERSION;
  return validateBundledNodeVersion(raw);
}

export function resolveNodeCacheDir(opts = {}) {
  const env = opts.env ?? process.env;
  const explicit =
    (typeof opts.cacheDir === 'string' && opts.cacheDir.trim()) ||
    (typeof env.LEAF_NODE_CACHE_DIR === 'string' && env.LEAF_NODE_CACHE_DIR.trim());
  if (explicit) {
    return path.resolve(explicit);
  }
  if ((opts.platform ?? process.platform) === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return path.join(localAppData, 'leaf-desktop-node-cache');
    }
  }
  return path.join(opts.homeDir ?? os.homedir(), '.cache', 'leaf-desktop-node');
}

export function shouldSkipNodeBundle(argv = process.argv.slice(2), env = process.env) {
  if (Array.isArray(argv) && argv.includes('--skip-node-bundle')) {
    return true;
  }
  return isTruthyFlag(env?.LEAF_SKIP_NODE_BUNDLE);
}

export function shouldSkipLeafProc(argv = process.argv.slice(2), env = process.env) {
  if (Array.isArray(argv) && argv.includes('--skip-leaf-proc')) {
    return true;
  }
  return isTruthyFlag(env?.LEAF_SKIP_LEAF_PROC);
}

export function parsePrepareCliArgs(argv = process.argv.slice(2)) {
  let devMode = false;
  let skipNodeBundle = false;
  let skipLeafProc = false;
  let nodeOnly = false;
  let target = null;
  let nodeVersion = null;
  let leafProcBin = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dev') {
      devMode = true;
    } else if (arg === '--skip-node-bundle') {
      skipNodeBundle = true;
    } else if (arg === '--skip-leaf-proc') {
      skipLeafProc = true;
    } else if (arg === '--node-only') {
      nodeOnly = true;
    } else if (arg === '--target' && i + 1 < argv.length) {
      target = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length);
    } else if (arg === '--node-version' && i + 1 < argv.length) {
      nodeVersion = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--node-version=')) {
      nodeVersion = arg.slice('--node-version='.length);
    } else if (arg === '--leaf-proc-bin' && i + 1 < argv.length) {
      leafProcBin = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--leaf-proc-bin=')) {
      leafProcBin = arg.slice('--leaf-proc-bin='.length);
    }
  }

  return { devMode, skipNodeBundle, skipLeafProc, nodeOnly, target, nodeVersion, leafProcBin };
}

export function parseShasums256(content) {
  if (typeof content !== 'string') {
    throw new Error('SHASUMS256 content must be a string.');
  }
  const map = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    map.set(match[2].trim(), match[1].toLowerCase());
  }
  return map;
}

export function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function verifyFileSha256(filePath, expectedSha256, label = path.basename(filePath)) {
  if (typeof expectedSha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(expectedSha256.trim())) {
    throw new Error(`Invalid expected SHA-256 checksum for ${label}: "${String(expectedSha256)}"`);
  }
  const expected = expectedSha256.trim().toLowerCase();
  const actual = computeFileSha256(filePath);
  if (actual !== expected) {
    throw new Error(
      `SHA-256 verification failed for ${label}: expected ${expected}, got ${actual}`,
    );
  }
  return actual;
}

export function getNodeArchiveSpec(
  version,
  target,
  distBaseUrl = DEFAULT_NODE_DIST_BASE_URL,
) {
  const normalizedTarget = normalizeNodeBundleTarget(target);
  const spec = SUPPORTED_NODE_TARGETS[normalizedTarget];
  const baseUrl = String(distBaseUrl || DEFAULT_NODE_DIST_BASE_URL).replace(/\/+$/, '');
  const archiveDir = `node-v${version}-${normalizedTarget}`;
  const archiveName = `${archiveDir}.${spec.archiveExt}`;
  return {
    target: normalizedTarget,
    version,
    archiveDir,
    archiveName,
    archiveUrl: `${baseUrl}/v${version}/${archiveName}`,
    shasumsUrl: `${baseUrl}/v${version}/SHASUMS256.txt`,
    archiveBinMember: `${archiveDir}/${spec.archiveBinPath}`,
    archiveLicenseMember: `${archiveDir}/${spec.archiveLicensePath}`,
    stagedRelPath: spec.stagedRelPath,
    stagedLicenseRelPath: spec.stagedLicenseRelPath,
    isWindows: spec.isWindows,
  };
}

async function downloadToFile(url, destPath, fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch is unavailable in this Node runtime.');
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    const res = await fetchImpl(url);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText || ''} fetching ${url}`.trim());
    }
    const arrayBuf = await res.arrayBuffer();
    fs.writeFileSync(tmpPath, Buffer.from(arrayBuf));
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

export function resolveExplicitNodeLicensePath(resolvedBin, opts = {}) {
  const env = opts.env ?? process.env;
  const explicitRaw =
    (typeof opts.explicitLicense === 'string' && opts.explicitLicense.trim()) ||
    (typeof env.LEAF_BUNDLED_NODE_LICENSE === 'string' && env.LEAF_BUNDLED_NODE_LICENSE.trim()) ||
    '';
  if (explicitRaw) {
    const resolvedLicense = path.resolve(explicitRaw);
    const st = fs.statSync(resolvedLicense, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size === 0) {
      throw new Error(`LEAF_BUNDLED_NODE_LICENSE does not exist or is empty: ${resolvedLicense}`);
    }
    return resolvedLicense;
  }

  const candidateBins = [];
  const pushBinWithRealpath = (binPath) => {
    if (!binPath || typeof binPath !== 'string') return;
    const abs = path.resolve(binPath);
    if (!candidateBins.includes(abs)) candidateBins.push(abs);
    try {
      const real = fs.realpathSync(abs);
      if (!candidateBins.includes(real)) candidateBins.push(real);
    } catch {
      // Ignore unresolvable symlinks
    }
  };
  pushBinWithRealpath(resolvedBin);
  pushBinWithRealpath(opts.fallbackExecPath ?? process.execPath);

  const tried = new Set();
  for (const binPath of candidateBins) {
    const binDir = path.dirname(binPath);
    const parentDir = path.dirname(binDir);
    for (const candidate of [
      path.join(binDir, 'LICENSE'),
      path.join(parentDir, 'LICENSE'),
      path.join(parentDir, 'share', 'doc', 'node', 'LICENSE'),
    ]) {
      if (tried.has(candidate)) continue;
      tried.add(candidate);
      const st = fs.statSync(candidate, { throwIfNoEntry: false });
      if (st?.isFile() && st.size > 0) {
        return candidate;
      }
    }
  }

  throw new Error(
    `Could not locate Node.js LICENSE alongside "${resolvedBin}" or local Node distribution. Provide LEAF_BUNDLED_NODE_LICENSE=<path-to-node-LICENSE>.`,
  );
}

export function extractNodeBinaryFromArchive(archivePath, archiveSpec, destBinPath, destLicensePath) {
  const tmpExtractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-extract-'));
  try {
    const member = archiveSpec.archiveBinMember;
    const licenseMember = archiveSpec.archiveLicenseMember ?? `${archiveSpec.archiveDir}/LICENSE`;
    const members = [member, licenseMember];
    const resolvedLicenseDest =
      destLicensePath ??
      path.join(archiveSpec.isWindows ? path.dirname(destBinPath) : path.dirname(path.dirname(destBinPath)), 'LICENSE');

    if (archiveSpec.archiveName.endsWith('.tar.gz')) {
      const res = spawnSync('tar', ['-xzf', path.basename(archivePath), '-C', tmpExtractDir, ...members], {
        cwd: path.dirname(path.resolve(archivePath)),
        encoding: 'utf8',
      });
      if (res.status !== 0) {
        throw new Error(
          `Failed to extract ${members.join(', ')} from ${archivePath}: ${(res.stderr || res.stdout || '').trim() || `exit ${res.status}`}`,
        );
      }
    } else if (archiveSpec.archiveName.endsWith('.zip')) {
      let extracted = false;
      const errors = [];

      const unzipRes = spawnSync('unzip', ['-o', '-q', archivePath, ...members, '-d', tmpExtractDir], {
        encoding: 'utf8',
      });
      if (unzipRes.status === 0) {
        extracted = true;
      } else {
        errors.push(`unzip: ${(unzipRes.stderr || unzipRes.error?.message || `exit ${unzipRes.status}`).trim()}`);
      }

      if (!extracted) {
        // bsdtar (macOS, modern Windows, Linux with libarchive) supports .zip extraction natively
        const tarRes = spawnSync('tar', ['-xf', path.basename(archivePath), '-C', tmpExtractDir, ...members], {
          cwd: path.dirname(path.resolve(archivePath)),
          encoding: 'utf8',
        });
        if (tarRes.status === 0) {
          extracted = true;
        } else {
          errors.push(`tar: ${(tarRes.stderr || tarRes.error?.message || `exit ${tarRes.status}`).trim()}`);
        }
      }

      if (!extracted) {
        const pyRes = spawnSync(
          'python3',
          [
            '-c',
            'import sys, zipfile\nzf=zipfile.ZipFile(sys.argv[1])\nfor m in sys.argv[3:]: zf.extract(m, sys.argv[2])',
            archivePath,
            tmpExtractDir,
            ...members,
          ],
          { encoding: 'utf8' },
        );
        if (pyRes.status === 0) {
          extracted = true;
        } else {
          errors.push(`python3: ${(pyRes.stderr || pyRes.error?.message || `exit ${pyRes.status}`).trim()}`);
        }
      }

      if (!extracted && process.platform === 'win32') {
        const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${tmpExtractDir.replace(/'/g, "''")}' -Force`;
        const psRes = spawnSync('powershell', ['-NoProfile', '-Command', psCmd], {
          encoding: 'utf8',
        });
        if (psRes.status === 0) {
          extracted = true;
        } else {
          errors.push(`powershell: ${(psRes.stderr || psRes.error?.message || `exit ${psRes.status}`).trim()}`);
        }
      }

      if (!extracted) {
        throw new Error(`Failed to extract ${members.join(', ')} from ${archivePath} (${errors.join('; ')})`);
      }
    } else {
      throw new Error(`Unsupported Node archive format: ${archiveSpec.archiveName}`);
    }

    const extractedBin = path.join(tmpExtractDir, ...member.split('/'));
    if (!fs.existsSync(extractedBin) || !fs.statSync(extractedBin).isFile()) {
      throw new Error(`Extracted Node binary not found at expected path: ${member}`);
    }
    const size = fs.statSync(extractedBin).size;
    if (size === 0) {
      throw new Error(`Extracted Node binary is empty: ${member}`);
    }

    const extractedLicense = path.join(tmpExtractDir, ...licenseMember.split('/'));
    if (!fs.existsSync(extractedLicense) || !fs.statSync(extractedLicense).isFile()) {
      throw new Error(`Extracted Node.js LICENSE not found at expected path: ${licenseMember}`);
    }
    const licenseSize = fs.statSync(extractedLicense).size;
    if (licenseSize === 0) {
      throw new Error(`Extracted Node.js LICENSE is empty: ${licenseMember}`);
    }

    fs.mkdirSync(path.dirname(destBinPath), { recursive: true });
    fs.copyFileSync(extractedBin, destBinPath);
    if (process.platform !== 'win32' && !archiveSpec.isWindows) {
      fs.chmodSync(destBinPath, 0o755);
    }

    fs.mkdirSync(path.dirname(resolvedLicenseDest), { recursive: true });
    fs.copyFileSync(extractedLicense, resolvedLicenseDest);
    if (process.platform !== 'win32') {
      fs.chmodSync(resolvedLicenseDest, 0o644);
    }

    return { bytes: size, licenseBytes: licenseSize, licenseFile: resolvedLicenseDest };
  } finally {
    fs.rmSync(tmpExtractDir, { recursive: true, force: true });
  }
}

function isElfBinaryFile(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const magic = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, magic, 0, 4, 0);
    return (
      bytesRead === 4 &&
      magic[0] === 0x7f &&
      magic[1] === 0x45 &&
      magic[2] === 0x4c &&
      magic[3] === 0x46
    );
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

export function maybeStripLinuxElfBinary(filePath, opts = {}) {
  const resolvedPath = path.resolve(filePath);
  const bytesBefore = fs.statSync(resolvedPath).size;
  const target = typeof opts.target === 'string' ? opts.target.trim().toLowerCase() : '';
  if (!target.startsWith('linux-')) {
    return { stripped: false, reason: 'non_linux_target', bytesBefore, bytesAfter: bytesBefore };
  }
  if (!isElfBinaryFile(resolvedPath)) {
    return { stripped: false, reason: 'not_elf', bytesBefore, bytesAfter: bytesBefore };
  }

  const env = opts.env ?? process.env;
  const hostArch = opts.arch ?? process.arch;
  const spawnImpl = opts.spawnSyncImpl ?? spawnSync;
  const explicitStrip =
    (typeof opts.stripBin === 'string' && opts.stripBin.trim()) ||
    (typeof env.LEAF_STRIP_BIN === 'string' && env.LEAF_STRIP_BIN.trim()) ||
    '';
  const candidates = explicitStrip
    ? [explicitStrip]
    : target === 'linux-arm64' && hostArch !== 'arm64'
      ? ['aarch64-linux-gnu-strip', 'llvm-strip', 'strip']
      : target === 'linux-x64' && hostArch !== 'x64'
        ? ['x86_64-linux-gnu-strip', 'llvm-strip', 'strip']
        : ['strip', 'llvm-strip'];

  for (const tool of candidates) {
    const tmpPath = `${resolvedPath}.strip.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.copyFileSync(resolvedPath, tmpPath);
      const res = spawnImpl(tool, ['--strip-unneeded', tmpPath], {
        encoding: 'utf8',
        env,
      });
      if (res && res.status === 0 && fs.existsSync(tmpPath)) {
        const bytesAfter = fs.statSync(tmpPath).size;
        if (bytesAfter > 0 && isElfBinaryFile(tmpPath)) {
          if (process.platform !== 'win32') {
            fs.chmodSync(tmpPath, 0o755);
          }
          fs.renameSync(tmpPath, resolvedPath);
          return { stripped: true, tool, bytesBefore, bytesAfter };
        }
      }
    } catch {
      // Try next strip candidate
    } finally {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  return { stripped: false, reason: 'strip_unavailable', bytesBefore, bytesAfter: bytesBefore };
}

export async function prepareBundledNode(opts = {}) {
  const env = opts.env ?? process.env;
  const runtimeOutDir = path.resolve(opts.runtimeOutDir ?? RUNTIME_STAGE_OUT);
  const target = resolveNodeBundleTarget({
    target: opts.target,
    env,
    platform: opts.platform,
    arch: opts.arch,
  });
  const version = resolveBundledNodeVersion({ version: opts.version, env });
  const distBaseUrl =
    (typeof opts.distBaseUrl === 'string' && opts.distBaseUrl.trim()) ||
    (typeof env.LEAF_NODE_DIST_BASE_URL === 'string' && env.LEAF_NODE_DIST_BASE_URL.trim()) ||
    DEFAULT_NODE_DIST_BASE_URL;
  const archiveSpec = getNodeArchiveSpec(version, target, distBaseUrl);
  const nodeRootDir = path.join(runtimeOutDir, 'node');
  const destBinPath = path.join(runtimeOutDir, ...archiveSpec.stagedRelPath.split('/'));
  const destLicensePath = path.join(runtimeOutDir, ...archiveSpec.stagedLicenseRelPath.split('/'));

  // Always clear stale node/ dir so switching target OS never leaves stray node / node.exe
  fs.rmSync(nodeRootDir, { recursive: true, force: true });

  // OAR parses .cmd files without executing them. Only a sibling node.exe
  // gives it an absolute interpreter without changing the external CLI's PATH.
  if (archiveSpec.isWindows) {
    fs.mkdirSync(nodeRootDir, { recursive: true });
    for (const name of ['leaf-oar-launcher.cmd', 'leaf-oar-launcher.mjs']) {
      fs.copyFileSync(path.join(REPO_ROOT, 'packages', 'harness', 'bin', name), path.join(nodeRootDir, name));
    }
  }

  // 1. Offline / explicit binary override (`LEAF_BUNDLED_NODE_BIN`)
  const explicitBinRaw =
    (typeof opts.explicitBin === 'string' && opts.explicitBin.trim()) ||
    (typeof env.LEAF_BUNDLED_NODE_BIN === 'string' && env.LEAF_BUNDLED_NODE_BIN.trim()) ||
    '';
  if (explicitBinRaw) {
    const resolvedBin = path.resolve(explicitBinRaw);
    if (!fs.existsSync(resolvedBin) || !fs.statSync(resolvedBin).isFile()) {
      throw new Error(`LEAF_BUNDLED_NODE_BIN does not exist or is not a file: ${resolvedBin}`);
    }
    const stat = fs.statSync(resolvedBin);
    if (stat.size === 0) {
      throw new Error(`LEAF_BUNDLED_NODE_BIN is empty: ${resolvedBin}`);
    }
    const expectedExplicitSha =
      (typeof opts.expectedSha256 === 'string' && opts.expectedSha256.trim()) ||
      (typeof env.LEAF_BUNDLED_NODE_SHA256 === 'string' && env.LEAF_BUNDLED_NODE_SHA256.trim()) ||
      '';
    if (expectedExplicitSha) {
      verifyFileSha256(resolvedBin, expectedExplicitSha, path.basename(resolvedBin));
    }

    const sourceLicensePath = resolveExplicitNodeLicensePath(resolvedBin, {
      explicitLicense: opts.explicitLicense,
      fallbackExecPath: opts.fallbackExecPath,
      env,
    });

    fs.mkdirSync(path.dirname(destBinPath), { recursive: true });
    fs.copyFileSync(resolvedBin, destBinPath);
    if (process.platform !== 'win32' && !archiveSpec.isWindows) {
      fs.chmodSync(destBinPath, 0o755);
    }
    fs.mkdirSync(path.dirname(destLicensePath), { recursive: true });
    fs.copyFileSync(sourceLicensePath, destLicensePath);
    if (process.platform !== 'win32') {
      fs.chmodSync(destLicensePath, 0o644);
    }
    const stripRes = maybeStripLinuxElfBinary(destBinPath, {
      target,
      env,
      arch: opts.arch,
      stripBin: opts.stripBin,
      spawnSyncImpl: opts.spawnSyncImpl,
    });
    const finalBytes = fs.statSync(destBinPath).size;
    const licenseBytes = fs.statSync(destLicensePath).size;
    const actualSha = computeFileSha256(destBinPath);
    return {
      skipped: false,
      source: 'explicit',
      target,
      version,
      outFile: destBinPath,
      licenseFile: destLicensePath,
      licenseBytes,
      bytes: finalBytes,
      sha256: actualSha,
      stripped: stripRes.stripped,
    };
  }

  // 2. Cached / downloaded official Node 24 LTS archive with SHASUMS256 verification
  const cacheDir = resolveNodeCacheDir({
    cacheDir: opts.cacheDir,
    env,
    platform: opts.platform,
    homeDir: opts.homeDir,
  });
  fs.mkdirSync(cacheDir, { recursive: true });

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const cachedShasumsPath = path.join(cacheDir, `v${version}-SHASUMS256.txt`);
  if (!fs.existsSync(cachedShasumsPath)) {
    await downloadToFile(archiveSpec.shasumsUrl, cachedShasumsPath, fetchImpl);
  }
  const shasums = parseShasums256(fs.readFileSync(cachedShasumsPath, 'utf8'));
  const expectedArchiveSha = shasums.get(archiveSpec.archiveName);
  if (!expectedArchiveSha) {
    throw new Error(
      `SHASUMS256.txt for Node v${version} does not contain checksum for ${archiveSpec.archiveName}`,
    );
  }

  const cachedArchivePath = path.join(cacheDir, archiveSpec.archiveName);
  let cacheHit = false;
  if (fs.existsSync(cachedArchivePath)) {
    try {
      verifyFileSha256(cachedArchivePath, expectedArchiveSha, archiveSpec.archiveName);
      cacheHit = true;
    } catch {
      // Cached archive is corrupted or stale; remove and re-download
      fs.rmSync(cachedArchivePath, { force: true });
    }
  }

  if (!cacheHit) {
    const tmpArchivePath = `${cachedArchivePath}.download.${process.pid}.${Date.now()}`;
    try {
      await downloadToFile(archiveSpec.archiveUrl, tmpArchivePath, fetchImpl);
      verifyFileSha256(tmpArchivePath, expectedArchiveSha, archiveSpec.archiveName);
      fs.renameSync(tmpArchivePath, cachedArchivePath);
    } catch (err) {
      try {
        fs.rmSync(tmpArchivePath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
  }

  const extracted = extractNodeBinaryFromArchive(cachedArchivePath, archiveSpec, destBinPath, destLicensePath);
  const stripRes = maybeStripLinuxElfBinary(destBinPath, {
    target,
    env,
    arch: opts.arch,
    stripBin: opts.stripBin,
    spawnSyncImpl: opts.spawnSyncImpl,
  });
  const bytes = fs.statSync(destBinPath).size;
  const binSha256 = computeFileSha256(destBinPath);
  return {
    skipped: false,
    source: cacheHit ? 'cache' : 'download',
    target,
    version,
    outFile: destBinPath,
    licenseFile: extracted.licenseFile,
    licenseBytes: extracted.licenseBytes,
    bytes,
    sha256: binSha256,
    archiveSha256: expectedArchiveSha,
    cacheDir,
    stripped: stripRes.stripped,
  };
}

export function prepareBundledLeafProc(opts = {}) {
  const runtimeOutDir = path.resolve(opts.runtimeOutDir ?? RUNTIME_STAGE_OUT);
  return stageLeafProcBinary(runtimeOutDir, {
    ...opts,
    repoRoot: opts.repoRoot ?? REPO_ROOT,
    build: opts.build ?? true,
    required: true,
  });
}

export function runNpm(prefixDir, npmArgs, extraEnv = null, opts = {}) {
  const cwd = prefixDir ?? REPO_ROOT;
  const envBase = opts.env ?? process.env;
  const env = extraEnv ? { ...envBase, ...extraEnv } : envBase;
  const platform = opts.platform ?? process.platform;
  const spec = buildNpmSpawnSpec(npmArgs, cwd, platform, env);
  const res = (opts.spawnSyncImpl ?? spawnSync)(spec.command, spec.args, spec.options);
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

if (import.meta.main) {
  const cli = parsePrepareCliArgs(process.argv.slice(2));
  const skipNode = cli.devMode || cli.skipNodeBundle || shouldSkipNodeBundle(process.argv.slice(2), process.env);
  const skipLeafProc = cli.devMode || cli.skipLeafProc || shouldSkipLeafProc(process.argv.slice(2), process.env);

  if (!cli.devMode) {
    verifyDesktopVersionParity({
      repoRoot: REPO_ROOT,
      requireAllManifests: true,
      env: process.env,
    });
  }

  if (cli.nodeOnly) {
    if (skipNode) throw new Error('Cannot skip bundled Node in --node-only mode');
    if (skipLeafProc) throw new Error('Cannot skip bundled leaf-proc in --node-only mode');
    const nodeRes = await prepareBundledNode({
      target: cli.target,
      version: cli.nodeVersion,
    });
    const leafProcRes = prepareBundledLeafProc({
      target: cli.target,
      explicitBin: cli.leafProcBin,
    });
    verifyStagedDesktopResources({
      target: nodeRes.target,
      probeLeafProc: leafProcRes.source !== 'explicit',
    });
    process.stdout.write(
      `prepare-tauri-build: bundled Node v${nodeRes.version} (${nodeRes.target}, ${(nodeRes.bytes / (1024 * 1024)).toFixed(1)} MB, source=${nodeRes.source}) -> ${path.relative(DESKTOP_ROOT, nodeRes.outFile)}; leaf-proc (${leafProcRes.rustTriple}, ${(leafProcRes.bytes / 1024).toFixed(1)} KB, source=${leafProcRes.source}) -> ${path.relative(DESKTOP_ROOT, leafProcRes.outFile)}\n`,
    );
  } else {
    runNpm(null, ['run', 'build:dist'], { LEAF_REQUIRE_CTX_BUNDLE: '1' });
    runNpm(null, ['run', 'build:console']);
    const bundled = await bundleDesktopSidecar();
    const staged = stageLocalRuntime();
    let leafProcSummary = 'leaf-proc skipped';
    let leafProcRes = null;
    if (!skipLeafProc) {
      leafProcRes = prepareBundledLeafProc({
        target: cli.target,
        explicitBin: cli.leafProcBin,
      });
      leafProcSummary = `leaf-proc ${leafProcRes.rustTriple} ${(leafProcRes.bytes / 1024).toFixed(1)} KB [${leafProcRes.source}]`;
    }
    let nodeSummary = 'node skipped';
    if (!skipNode) {
      const nodeRes = await prepareBundledNode({
        target: cli.target,
        version: cli.nodeVersion,
      });
      if (!skipLeafProc) {
        verifyStagedDesktopResources({
          target: nodeRes.target,
          probeLeafProc: leafProcRes?.source !== 'explicit',
        });
      }
      nodeSummary = `node v${nodeRes.version} ${nodeRes.target} ${(nodeRes.bytes / (1024 * 1024)).toFixed(1)} MB [${nodeRes.source}]`;
    } else if (leafProcRes) {
      verifyBundledLeafProc(RUNTIME_STAGE_OUT, leafProcRes.target, {
        probe: leafProcRes.source !== 'explicit',
      });
    }
    process.stdout.write(
      `prepare-tauri-build: ready (${path.relative(DESKTOP_ROOT, bundled.outFile)}, ${(bundled.bytes / 1024).toFixed(1)} KB; runtime ${staged.packageCount} pkgs + console, ${(staged.totalBytes / 1024).toFixed(1)} KB; ${nodeSummary}; ${leafProcSummary})\n`,
    );
  }
}
