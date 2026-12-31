import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MIN_BUNDLED_NODE_MAJOR = 24;
const MIN_BUNDLED_NODE_MINOR = 15;
export const MIN_BUNDLED_NODE_VERSION = `${MIN_BUNDLED_NODE_MAJOR}.${MIN_BUNDLED_NODE_MINOR}.0`;
export const BUNDLED_NODE_LICENSE_REL = 'node/LICENSE';

export function validateBundledNodeVersion(raw) {
  const version = raw.replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) {
    throw new Error(`Invalid bundled Node version "${raw}": expected semver X.Y.Z (e.g. ${MIN_BUNDLED_NODE_VERSION}).`);
  }
  const major = Number(match[1]);
  if (major < MIN_BUNDLED_NODE_MAJOR || (major === MIN_BUNDLED_NODE_MAJOR && Number(match[2]) < MIN_BUNDLED_NODE_MINOR)) {
    throw new Error(`Bundled Node version "${version}" is below required version ${MIN_BUNDLED_NODE_VERSION}.`);
  }
  return version;
}

export const SUPPORTED_NODE_TARGETS = Object.freeze({
  'darwin-arm64': Object.freeze({
    archiveExt: 'tar.gz',
    archiveBinPath: 'bin/node',
    archiveLicensePath: 'LICENSE',
    stagedRelPath: 'node/bin/node',
    stagedLicenseRelPath: BUNDLED_NODE_LICENSE_REL,
    leafProcRelPath: 'bin/leaf-proc',
    rustTriple: 'aarch64-apple-darwin',
    isWindows: false,
  }),
  'darwin-x64': Object.freeze({
    archiveExt: 'tar.gz',
    archiveBinPath: 'bin/node',
    archiveLicensePath: 'LICENSE',
    stagedRelPath: 'node/bin/node',
    stagedLicenseRelPath: BUNDLED_NODE_LICENSE_REL,
    leafProcRelPath: 'bin/leaf-proc',
    rustTriple: 'x86_64-apple-darwin',
    isWindows: false,
  }),
  'win-x64': Object.freeze({
    archiveExt: 'zip',
    archiveBinPath: 'node.exe',
    archiveLicensePath: 'LICENSE',
    stagedRelPath: 'node/node.exe',
    stagedLicenseRelPath: BUNDLED_NODE_LICENSE_REL,
    leafProcRelPath: 'bin/leaf-proc.exe',
    rustTriple: 'x86_64-pc-windows-msvc',
    isWindows: true,
  }),
  'linux-x64': Object.freeze({
    archiveExt: 'tar.gz',
    archiveBinPath: 'bin/node',
    archiveLicensePath: 'LICENSE',
    stagedRelPath: 'node/bin/node',
    stagedLicenseRelPath: BUNDLED_NODE_LICENSE_REL,
    leafProcRelPath: 'bin/leaf-proc',
    rustTriple: 'x86_64-unknown-linux-gnu',
    isWindows: false,
  }),
  'linux-arm64': Object.freeze({
    archiveExt: 'tar.gz',
    archiveBinPath: 'bin/node',
    archiveLicensePath: 'LICENSE',
    stagedRelPath: 'node/bin/node',
    stagedLicenseRelPath: BUNDLED_NODE_LICENSE_REL,
    leafProcRelPath: 'bin/leaf-proc',
    rustTriple: 'aarch64-unknown-linux-gnu',
    isWindows: false,
  }),
});

const SUPPORTED_RUST_TRIPLES = new Set([
  'aarch64-apple-darwin',
  'x86_64-apple-darwin',
  'x86_64-pc-windows-gnu',
  'x86_64-pc-windows-msvc',
  'x86_64-unknown-linux-gnu',
  'x86_64-unknown-linux-musl',
  'aarch64-unknown-linux-gnu',
  'aarch64-unknown-linux-musl',
]);

const TARGET_ALIASES = Object.freeze({
  'darwin-arm64': 'darwin-arm64',
  'darwin-aarch64': 'darwin-arm64',
  'macos-arm64': 'darwin-arm64',
  'macos-aarch64': 'darwin-arm64',
  'mac-arm64': 'darwin-arm64',
  'aarch64-apple-darwin': 'darwin-arm64',

  'darwin-x64': 'darwin-x64',
  'darwin-x86_64': 'darwin-x64',
  'macos-x64': 'darwin-x64',
  'macos-x86_64': 'darwin-x64',
  'mac-x64': 'darwin-x64',
  'x86_64-apple-darwin': 'darwin-x64',

  'win-x64': 'win-x64',
  'win32-x64': 'win-x64',
  'win-x86_64': 'win-x64',
  'windows-x64': 'win-x64',
  'windows-x86_64': 'win-x64',
  'x86_64-pc-windows-gnu': 'win-x64',
  'x86_64-pc-windows-msvc': 'win-x64',

  'linux-x64': 'linux-x64',
  'linux-x86_64': 'linux-x64',
  'x86_64-unknown-linux-gnu': 'linux-x64',
  'x86_64-unknown-linux-musl': 'linux-x64',

  'linux-arm64': 'linux-arm64',
  'linux-aarch64': 'linux-arm64',
  'aarch64-unknown-linux-gnu': 'linux-arm64',
  'aarch64-unknown-linux-musl': 'linux-arm64',
});

export function normalizeNodeBundleTarget(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Node bundle target must be a non-empty string.');
  }
  const key = raw.trim().toLowerCase();
  const normalized = TARGET_ALIASES[key];
  if (!normalized) {
    throw new Error(
      `Unsupported Node bundle target "${raw}". Supported targets: ${Object.keys(SUPPORTED_NODE_TARGETS).join(', ')} (or matching Rust target triples).`,
    );
  }
  return normalized;
}

export function resolveNodeBundleTarget(opts = {}) {
  const env = opts.env ?? process.env;
  const raw =
    (typeof opts.target === 'string' && opts.target.trim()) ||
    (typeof env.LEAF_DESKTOP_NODE_TARGET === 'string' && env.LEAF_DESKTOP_NODE_TARGET.trim()) ||
    (typeof env.TAURI_ENV_TARGET_TRIPLE === 'string' && env.TAURI_ENV_TARGET_TRIPLE.trim()) ||
    '';

  if (raw) {
    return normalizeNodeBundleTarget(raw);
  }

  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const hostPlatform = platform === 'win32' ? 'win' : platform;
  return normalizeNodeBundleTarget(`${hostPlatform}-${arch}`);
}

export function resolveRustTargetTriple(opts = {}) {
  const env = opts.env ?? process.env;
  const raw =
    (typeof opts.target === 'string' && opts.target.trim()) ||
    (typeof env.LEAF_DESKTOP_NODE_TARGET === 'string' && env.LEAF_DESKTOP_NODE_TARGET.trim()) ||
    (typeof env.TAURI_ENV_TARGET_TRIPLE === 'string' && env.TAURI_ENV_TARGET_TRIPLE.trim()) ||
    '';

  if (raw) {
    const key = raw.trim().toLowerCase();
    if (SUPPORTED_RUST_TRIPLES.has(key)) {
      return key;
    }
  }

  const normalized = resolveNodeBundleTarget(opts);
  return SUPPORTED_NODE_TARGETS[normalized].rustTriple;
}

export function matchesExecutableHeaderForTarget(file, target) {
  const header = Buffer.alloc(4096);
  const fd = fs.openSync(file, 'r');
  try {
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 64) return false;
  } finally {
    fs.closeSync(fd);
  }
  const arm = target.endsWith('-arm64');
  const pe = header.readUInt32LE(60);
  if (target.startsWith('darwin-')) {
    return header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === (arm ? 0x100000c : 0x1000007);
  }
  if (target.startsWith('linux-')) {
    return header.readUInt32BE(0) === 0x7f454c46 && header[4] === 2 && header.readUInt16LE(18) === (arm ? 183 : 62);
  }
  return (
    header.readUInt16LE(0) === 0x5a4d &&
    pe + 6 <= header.length &&
    header.readUInt32LE(pe) === 0x4550 &&
    header.readUInt16LE(pe + 4) === 0x8664
  );
}

// Cross-builds cannot run the target binary. Check its executable header even
// when native so Rosetta cannot mask an Intel binary in an arm64 release.
export function verifyBundledNode(runtimeDir, target) {
  const spec = SUPPORTED_NODE_TARGETS[target];
  const file = path.join(runtimeDir, ...spec.stagedRelPath.split('/'));
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const needsPosixExec = process.platform !== 'win32' && !spec.isWindows;
  if (!stat?.isFile() || stat.size < 64 || (needsPosixExec && !(stat.mode & 0o111))) {
    throw new Error(`Missing or non-executable bundled Node: ${file}`);
  }
  if (!matchesExecutableHeaderForTarget(file, target)) {
    throw new Error(`Bundled Node architecture mismatch: expected ${target} in ${file}`);
  }
  if (target === resolveNodeBundleTarget({ env: {} })) {
    const probe = spawnSync(file, ['--version'], { encoding: 'utf8', timeout: 10000 });
    if (probe.status !== 0) {
      throw new Error(`Expected executable Node >= ${MIN_BUNDLED_NODE_VERSION} in ${file}`);
    }
    validateBundledNodeVersion(probe.stdout.trim());
  }
  const licenseFile = path.join(runtimeDir, ...spec.stagedLicenseRelPath.split('/'));
  const licenseStat = fs.lstatSync(licenseFile, { throwIfNoEntry: false });
  if (!licenseStat?.isFile() || licenseStat.size === 0) {
    throw new Error(`Missing or empty bundled Node.js LICENSE (${spec.stagedLicenseRelPath}): ${licenseFile}`);
  }
  return target;
}

export function verifyBundledLeafProc(runtimeDir, target, opts = {}) {
  const normalized = normalizeNodeBundleTarget(target);
  const spec = SUPPORTED_NODE_TARGETS[normalized];
  const file = path.join(runtimeDir, ...spec.leafProcRelPath.split('/'));
  const staleOther = path.join(runtimeDir, 'bin', spec.isWindows ? 'leaf-proc' : 'leaf-proc.exe');
  if (fs.existsSync(staleOther)) {
    throw new Error(
      `Stale cross-OS leaf-proc binary present for ${normalized}: remove ${staleOther}`,
    );
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  const mode = stat ? stat.mode & 0o777 : 0;
  const needsPosixExec = process.platform !== 'win32' && !spec.isWindows;
  if (!stat?.isFile() || stat.size < 64 || (needsPosixExec && (mode & 0o555) !== 0o555)) {
    throw new Error(
      `Missing or non-executable bundled leaf-proc (${spec.leafProcRelPath}): ${file}`,
    );
  }
  if (!matchesExecutableHeaderForTarget(file, normalized)) {
    throw new Error(`Bundled leaf-proc architecture mismatch: expected ${normalized} in ${file}`);
  }
  if (opts.probe === true && normalized === resolveNodeBundleTarget({ env: {} })) {
    const probe = spawnSync(file, ['--probe'], { encoding: 'utf8', timeout: 10000 });
    let parsed = null;
    try {
      parsed = JSON.parse((probe.stdout || '').trim());
    } catch {
      parsed = null;
    }
    if (probe.status !== 0 || !parsed || typeof parsed.os !== 'string') {
      throw new Error(
        `Bundled leaf-proc --probe failed for ${file} (exit ${probe.status ?? 1}): ${(probe.stderr || probe.stdout || '').trim()}`,
      );
    }
  }
  return { target: normalized, outFile: file, bytes: stat.size };
}
