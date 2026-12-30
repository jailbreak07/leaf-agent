/**
 * Server-side $0 local desktop packaging backend (`--runner local` with `auto|container|native`)
 * and single source of truth for Ubuntu 24.04 Linux/Windows container build recipes.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopBuildTime } from '../../apps/desktop/scripts/desktop-build-time.mjs';
import { macosBundleLines } from '../../apps/desktop/scripts/macos-bundle.mjs';
import { assertSafeTarArchiveSync } from '../../packages/node/src/tar-archive-validator.ts';

const RUNNER_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(RUNNER_DIR, '..', '..');

export const SUPPORTED_LOCAL_BACKENDS = Object.freeze(['auto', 'container', 'native']);
export const DEFAULT_LOCAL_CONTAINER_IMAGE = 'ubuntu:24.04';

const NESTED_USERNS_PATTERNS = [
  /newuidmap/i,
  /write to uid_map failed/i,
  /cannot set up namespace/i,
  /unshare.*operation not permitted/i,
  /operation not permitted/i,
  /read-only file system/i,
  /permission denied.*libpod/i,
  /user namespace/i,
];

/**
 * Resolves persistent host cache directories for $0 local incremental container builds.
 */
export function resolveLocalCacheLayout(env = process.env, homeDir = os.homedir()) {
  const baseDir =
    (env.LEAF_DESKTOP_CI_CACHE_DIR && env.LEAF_DESKTOP_CI_CACHE_DIR.trim()) ||
    path.join(
      (env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim()) || path.join(homeDir, '.cache'),
      'leaf-desktop-ci',
    );
  return {
    baseDir,
    cargoBin: path.join(baseDir, 'cargo-bin'),
    cargoRegistry: path.join(baseDir, 'cargo-registry'),
    cargoGit: path.join(baseDir, 'cargo-git'),
    rustup: path.join(baseDir, 'rustup'),
    xwinCache: path.join(baseDir, 'xwin-cache'),
    targetLinux: path.join(baseDir, 'target-linux'),
    targetWindows: path.join(baseDir, 'target-windows'),
  };
}

function resolveContainerBuildSha(opts, env = process.env) {
  const explicit = typeof opts?.buildSha === 'string' ? opts.buildSha.trim() : '';
  if (/^[0-9a-zA-Z_-]{4,12}$/.test(explicit)) {
    return explicit.toLowerCase();
  }
  const fromEnv = typeof env?.LEAF_DESKTOP_BUILD_SHA === 'string' ? env.LEAF_DESKTOP_BUILD_SHA.trim() : '';
  if (/^[0-9a-zA-Z_-]{4,12}$/.test(fromEnv)) {
    return fromEnv.toLowerCase();
  }
  try {
    const res = spawnSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      encoding: 'utf8',
      timeout: 3_000,
    });
    const sha = (res.stdout || '').trim().toLowerCase();
    if (res.status === 0 && /^[0-9a-f]{4,12}$/.test(sha)) {
      return sha;
    }
  } catch {
    // Fallback below
  }
  return 'dev';
}

function resolveDesktopVersionFromRepoRoot(repoRoot = DEFAULT_REPO_ROOT) {
  try {
    const confPath = path.join(repoRoot, 'apps', 'desktop', 'src-tauri', 'tauri.conf.json');
    const parsed = JSON.parse(fs.readFileSync(confPath, 'utf8'));
    if (typeof parsed?.version === 'string' && /^[0-9A-Za-z._+-]+$/.test(parsed.version.trim())) {
      return parsed.version.trim();
    }
  } catch {
    // Fall back to default desktop version when tauri.conf.json is unavailable
  }
  return '0.1.0';
}

export function formatUtcBuildStamp(dateInput) {
  const date =
    dateInput instanceof Date && !Number.isNaN(dateInput.getTime()) ? dateInput : new Date();
  const { env, macosBundleVersion } = desktopBuildTime(date);
  return { compact: env.LEAF_DESKTOP_BUILD_SEQ, macosBundleVersion };
}

export function desktopBuildExports(buildSha, buildDate) {
  const { env } = desktopBuildTime(buildDate);
  return Object.entries({ LEAF_DESKTOP_BUILD_SHA: buildSha, ...env })
    .map(([key, value]) => `export ${key}=${JSON.stringify(value)}`);
}

/**
 * Builds a monotonically increasing valid Debian + SemVer 2.0.0 version for Linux `.deb` builds
 * (e.g. `0.1.1+202612180500.abc12345`), strictly greater than bare `0.1.1` under `dpkg --compare-versions`.
 */
export function buildLinuxMonotonicVersion(baseVersion, buildSha, dateInput = new Date()) {
  const cleanBase =
    String(baseVersion || '0.1.0')
      .trim()
      .split('+')[0]
      .replace(/[^0-9A-Za-z.-]/g, '') || '0.1.0';
  const cleanSha =
    String(buildSha || 'dev')
      .trim()
      .toLowerCase()
      .replace(/[^0-9a-z-]/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 12) || 'dev';
  const { compact } = formatUtcBuildStamp(dateInput);
  return `${cleanBase}+${compact}.${cleanSha}`;
}

/**
 * Builds a valid Apple numeric dot-separated `CFBundleVersion` (e.g. `20261218.0500`)
 * while keeping `CFBundleShortVersionString` at the clean release version (`0.1.1`).
 */
export function buildMacosBundleVersion(dateInput = new Date()) {
  return formatUtcBuildStamp(dateInput).macosBundleVersion;
}

/**
 * Constructs the platform-specific Tauri v2 `--config` JSON override:
 * - `linux`: adds monotonic SemVer+Debian `version` (`X.Y.Z+<YYYYMMDDHHMM>.<shortSha>`) so `apt install`
 *   recognizes newer beta builds as upgrades over bare `0.1.1`.
 * - `macos`: adds numeric `bundle.macOS.bundleVersion` (`YYYYMMDD.HHMM`) while keeping `version` (`CFBundleShortVersionString`) clean.
 * - `windows`: NEVER adds `+metadata` to `version` (NSIS/MSI rejects SemVer build metadata).
 */
export function buildTauriBuildConfigOverride(platformId, opts = {}) {
  const config = {
    build: { beforeBuildCommand: '' },
  };
  if (platformId === 'linux') {
    const baseVersion = opts.baseVersion ?? resolveDesktopVersionFromRepoRoot(opts.repoRoot);
    const buildSha = opts.buildSha ?? resolveContainerBuildSha(opts);
    config.version = buildLinuxMonotonicVersion(baseVersion, buildSha, opts.buildDate);
  } else if (platformId === 'macos') {
    config.bundle = {
      macOS: {
        bundleVersion: buildMacosBundleVersion(opts.buildDate),
      },
    };
  }
  return config;
}

/**
 * Single source of truth for the Ubuntu 24.04 container build scripts
 * shared by BOTH `--runner nsc` and `--runner local --local-backend container`.
 */
export function buildUbuntuContainerScript(platformId, opts, platformSpecs, toolUrls) {
  const spec = platformSpecs[platformId];
  if (!spec) return null;
  const buildSha = resolveContainerBuildSha(opts);
  const buildDate = opts.buildDate ?? new Date();
  const tauriConfigJson = JSON.stringify(
    buildTauriBuildConfigOverride(platformId, {
      ...opts,
      buildSha,
      buildDate,
    }),
  );

  if (platformId === 'linux') {
    const lines = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'umask 0022',
      'export DEBIAN_FRONTEND=noninteractive NO_STRIP=true APPIMAGE_EXTRACT_AND_RUN=1 CI=true',
      'export COPYFILE_DISABLE=1',
      ...desktopBuildExports(buildSha, buildDate),
      'mkdir -p /workspace/.tmp',
      'export TMPDIR=/workspace/.tmp',
      `apt-get update -qq && apt-get install -y -qq ${spec.systemDepsApt.join(' ')}`,
      'ldconfig || true',
      'export CARGO_HOME=/root/.cargo',
      'export PATH="/root/.cargo/bin:$PATH"',
      'if ! command -v cargo >/dev/null 2>&1; then',
      '  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal',
      'fi',
      'export PATH="/root/.cargo/bin:$PATH"',
    ];
    if (!opts.skipTauriBuild) {
      lines.push(
        'if ! cargo tauri --version >/dev/null 2>&1; then',
        '  mkdir -p /root/.cargo/bin',
        `  (curl -fsSL ${toolUrls.tauriCliLinuxUrl} | tar -xz -C /root/.cargo/bin cargo-tauri && chmod +x /root/.cargo/bin/cargo-tauri && cargo tauri --version >/dev/null 2>&1) || cargo install tauri-cli --version "^2" --locked`,
        'fi',
      );
    }
    lines.push('cd /workspace/apps/desktop/src-tauri');
    if (opts.skipTauriBuild) {
      lines.push('cargo check --all-targets');
    }
    lines.push('cargo test --lib');
    if (!opts.skipTauriBuild) {
      lines.push(
        'node ../scripts/prepare-tauri-build.mjs --node-only --target linux-x64',
        'rm -f resources/runtime/.gitignore resources/runtime/.gitkeep resources/sidecar/.gitkeep',
        'rm -rf "${CARGO_TARGET_DIR:-target}/release/bundle/deb" "${CARGO_TARGET_DIR:-target}/release/bundle/appimage"',
        'chmod -R a+rX /workspace/apps/desktop/src-tauri/resources /workspace/apps/desktop/src-tauri/icons',
        `NO_STRIP=true APPIMAGE_EXTRACT_AND_RUN=1 cargo tauri build --verbose --no-sign --config '${tauriConfigJson}' --bundles ${spec.tauriBundles}`,
      );
    }
    return `${lines.join('\n')}\n`;
  }

  if (platformId === 'windows') {
    const lines = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'export DEBIAN_FRONTEND=noninteractive CI=true XWIN_ACCEPT_LICENSE=yes XWIN_ARCH=x86_64 XWIN_SDK_VERSION=10.0.22621 XWIN_CACHE_DIR=/root/.cache/cargo-xwin',
      'export COPYFILE_DISABLE=1',
      ...desktopBuildExports(buildSha, buildDate),
      'mkdir -p /workspace/.tmp /root/.cache/cargo-xwin',
      'export TMPDIR=/workspace/.tmp',
      `apt-get update -qq && apt-get install -y -qq ${spec.systemDepsApt.join(' ')}`,
      'ldconfig || true',
      'export CARGO_HOME=/root/.cargo',
      'export PATH="/root/.cargo/bin:$PATH"',
      'if ! command -v cargo >/dev/null 2>&1; then',
      '  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal',
      'fi',
      'export PATH="/root/.cargo/bin:$PATH"',
      'rustup target add x86_64-pc-windows-msvc',
      'if ! command -v cargo-xwin >/dev/null 2>&1; then',
      '  mkdir -p /root/.cargo/bin',
      `  (curl -fsSL ${toolUrls.cargoXwinLinuxUrl} | tar -xz -C /root/.cargo/bin && chmod +x /root/.cargo/bin/cargo-xwin && cargo xwin --version >/dev/null 2>&1) || cargo install --locked cargo-xwin`,
      'fi',
    ];
    if (!opts.skipTauriBuild) {
      lines.push(
        'if ! cargo tauri --version >/dev/null 2>&1; then',
        '  mkdir -p /root/.cargo/bin',
        `  (curl -fsSL ${toolUrls.tauriCliLinuxUrl} | tar -xz -C /root/.cargo/bin cargo-tauri && chmod +x /root/.cargo/bin/cargo-tauri && cargo tauri --version >/dev/null 2>&1) || cargo install tauri-cli --version "^2" --locked`,
        'fi',
      );
    }
    lines.push('cd /workspace/apps/desktop/src-tauri');
    if (opts.skipTauriBuild) {
      lines.push('cargo xwin check --target x86_64-pc-windows-msvc');
    } else {
      lines.push(
        'node ../scripts/prepare-tauri-build.mjs --node-only --target win-x64',
        'rm -f resources/runtime/.gitignore resources/runtime/.gitkeep resources/sidecar/.gitkeep',
        'rm -rf "${CARGO_TARGET_DIR:-target}/x86_64-pc-windows-msvc/release/bundle/nsis" "${CARGO_TARGET_DIR:-target}/x86_64-pc-windows-msvc/release/bundle/msi"',
        `cargo tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --no-sign --config '${tauriConfigJson}' --bundles nsis`,
      );
    }
    return `${lines.join('\n')}\n`;
  }

  return null;
}

const BUNDLE_FILE_EXT_RE = /\.(dmg|deb|AppImage|exe|msi)$/;
const RW_DMG_RE = /^rw\..*\.dmg$/;
const TAURI_BUNDLER_TOOL_APPIMAGE_RE = /^(?:linuxdeploy|AppRun)(?:[-._].*)?\.AppImage$/i;

/**
 * Removes stale installer bundle directories under `<targetDir>` before `cargo tauri build`
 * so monotonic versioned filenames (e.g. `Leaf Agent_0.1.1+YYYYMMDDHHMM.sha_amd64.deb`)
 * never accumulate across persistent cargo target caches and trigger ambiguous artifact failures.
 */
export function cleanStaleNativeBundleDirs(targetDir, platformId, targetTriple = '') {
  if (!targetDir) return [];
  const bundleSubdirs =
    platformId === 'linux'
      ? ['deb', 'appimage']
      : platformId === 'windows'
        ? ['nsis', 'msi']
        : platformId === 'macos'
          ? ['dmg', 'macos']
          : [];
  const removed = [];
  const releaseRoots = [path.join(targetDir, 'release', 'bundle')];
  if (typeof targetTriple === 'string' && targetTriple.trim()) {
    releaseRoots.push(path.join(targetDir, targetTriple.trim(), 'release', 'bundle'));
  }
  for (const root of releaseRoots) {
    for (const sub of bundleSubdirs) {
      const dir = path.join(root, sub);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        removed.push(dir);
      }
    }
  }
  return removed;
}

/**
 * Pure-Node cross-platform traversal for native desktop installer artifacts under `<targetDir>/.../bundle/...`.
 * Replaces `bash` + POSIX `find` so native Windows/macOS/Linux packing works without `bash` or GNU/BSD find drift.
 */
export function collectNativeBundleArtifacts(targetDir) {
  const files = [];
  const appDirs = [];
  if (!targetDir || !fs.existsSync(targetDir)) {
    return { files, appDirs };
  }

  const walk = (dir, ancestors) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    const inBundle = ancestors.includes('bundle');
    const inBundleMacos =
      ancestors.length >= 2 &&
      ancestors[ancestors.length - 2] === 'bundle' &&
      ancestors[ancestors.length - 1] === 'macos';

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (inBundleMacos && entry.name.endsWith('.app')) {
          appDirs.push(fullPath);
          continue;
        }
        if (inBundle && (entry.name.endsWith('.AppDir') || entry.name === 'tools')) {
          continue;
        }
        walk(fullPath, [...ancestors, entry.name]);
      } else if (entry.isFile()) {
        if (
          inBundle &&
          !entry.name.startsWith('._') &&
          entry.name !== '.DS_Store' &&
          BUNDLE_FILE_EXT_RE.test(entry.name) &&
          !RW_DMG_RE.test(entry.name) &&
          !TAURI_BUNDLER_TOOL_APPIMAGE_RE.test(entry.name)
        ) {
          files.push(fullPath);
        }
      }
    }
  };

  walk(targetDir, []);
  return { files, appDirs };
}

/**
 * Pure-Node artifact staging + `cwd`-relative `tar` archive creation (zero `bash`, zero POSIX `find`,
 * zero drive-letter `C:` remote-host errors on GNU tar / Windows bsdtar).
 */
export async function packNativeArtifactsArchive(platformId, targetDir, archiveOutPath, deps = {}) {
  const runCmd = deps.runAsyncCommand;
  const env = deps.env ?? process.env;
  const packTmp = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-native-pack-${platformId}-`));
  try {
    const stageDir = path.join(packTmp, 'stage');
    fs.mkdirSync(stageDir, { recursive: true });

    const { files, appDirs } = collectNativeBundleArtifacts(targetDir);
    for (const filePath of files) {
      fs.copyFileSync(filePath, path.join(stageDir, path.basename(filePath)));
    }
    for (const appDirPath of appDirs) {
      fs.cpSync(appDirPath, path.join(stageDir, path.basename(appDirPath)), {
        recursive: true,
        verbatimSymlinks: true,
      });
    }

    const stagedArchiveName = `desktop-artifacts-${platformId}.tar.gz`;
    const packRes = await runCmd('tar', ['-czf', stagedArchiveName, '-C', 'stage', '.'], {
      cwd: packTmp,
      env: { ...env, COPYFILE_DISABLE: '1' },
    });
    if (!packRes.ok) {
      return {
        ok: false,
        error: packRes.stderrTail || packRes.error || 'tar_pack_failed',
        fileCount: files.length,
        appDirCount: appDirs.length,
      };
    }

    fs.mkdirSync(path.dirname(archiveOutPath), { recursive: true });
    fs.copyFileSync(path.join(packTmp, stagedArchiveName), archiveOutPath);
    return {
      ok: true,
      error: null,
      fileCount: files.length,
      appDirCount: appDirs.length,
    };
  } finally {
    fs.rmSync(packTmp, { recursive: true, force: true });
  }
}

export function buildLocalPackArtifactsScript(platformId, targetDirExpr, archiveOutPath) {
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'PACK_STAGE="$(mktemp -d)"',
    'trap \'rm -rf "$PACK_STAGE"\' EXIT',
    `TARGET_DIR=${JSON.stringify(targetDirExpr)}`,
    'if [ -d "$TARGET_DIR" ]; then',
    '  find "$TARGET_DIR" -path "*/bundle/*" ! -path "*.AppDir/*" -type f \\( -name "*.dmg" -o -name "*.deb" -o -name "*.AppImage" -o -name "*.exe" -o -name "*.msi" \\) ! -name "rw.*.dmg" ! -name "linuxdeploy*.AppImage" ! -name "AppRun*.AppImage" ! -name "._*" ! -name ".DS_Store" -exec cp -p {} "$PACK_STAGE/" \\; 2>/dev/null || true',
    '  find "$TARGET_DIR" -path "*/bundle/macos/*.app" -type d -prune -exec cp -Rp {} "$PACK_STAGE/" \\; 2>/dev/null || true',
    '  find "$PACK_STAGE" \\( -name "._*" -o -name ".DS_Store" \\) -type f -delete 2>/dev/null || true',
    'fi',
    `mkdir -p ${JSON.stringify(path.dirname(archiveOutPath))}`,
    `COPYFILE_DISABLE=1 tar -czf ${JSON.stringify(archiveOutPath)} -C "$PACK_STAGE" .`,
  ];
  return `${lines.join('\n')}\n`;
}

function defaultExecSync(bin, args, opts = {}) {
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 8_000,
    env: opts.env ?? process.env,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error ? res.error.message : null,
  };
}

/**
 * Determines whether rootless Linux `podman` must pass `--cgroup-manager=cgroupfs`
 * (whenever `$XDG_RUNTIME_DIR/bus` is absent so cgroup creation never fails on systemd D-Bus).
 */
export function shouldUsePodmanCgroupfs(deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const uid = typeof deps.getuid === 'function' ? deps.getuid() : (typeof process.getuid === 'function' ? process.getuid() : 1000);
  if (uid === 0) return false;
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (!xdgRuntimeDir) return true;
  return !existsSync(path.join(xdgRuntimeDir, 'bus'));
}

export function probeLocalNativeBackend(platformId, deps = {}) {
  const execSyncFn = deps.execSync ?? defaultExecSync;
  const hostPlat =
    (deps.platform ?? process.platform) === 'darwin'
      ? 'macos'
      : (deps.platform ?? process.platform) === 'win32'
        ? 'windows'
        : 'linux';
  const env = deps.env ?? process.env;

  const checks = {};
  const missing = [];

  const cargoRes = execSyncFn('cargo', ['--version'], { env });
  checks.cargo = cargoRes.ok;
  if (!cargoRes.ok) missing.push('cargo/rustc');

  if (platformId === 'linux') {
    if (hostPlat !== 'linux') {
      return {
        ok: false,
        platform: platformId,
        hostPlatform: hostPlat,
        checks,
        missing: [`native linux host (current host: ${hostPlat})`],
      };
    }
    const pkgRes = execSyncFn('pkg-config', ['--exists', 'webkit2gtk-4.1', 'ayatana-appindicator3-0.1'], { env });
    checks.pkgConfigWebkitAppindicator = pkgRes.ok;
    if (!pkgRes.ok) missing.push('libwebkit2gtk-4.1-dev + libayatana-appindicator3-dev');
  } else if (platformId === 'windows') {
    if (hostPlat === 'windows') {
      const nsisRes = execSyncFn('makensis', ['-VERSION'], { env });
      checks.makensis = nsisRes.ok;
      if (!nsisRes.ok) missing.push('makensis');
    } else if (hostPlat === 'linux') {
      const xwinDirect = execSyncFn('cargo-xwin', ['--version'], { env });
      const xwinSub = xwinDirect.ok ? xwinDirect : execSyncFn('cargo', ['xwin', '--version'], { env });
      checks.cargoXwin = xwinSub.ok;
      if (!xwinSub.ok) missing.push('cargo-xwin');

      const clangCl = execSyncFn('clang-cl', ['--version'], { env });
      checks.clangCl = clangCl.ok;
      if (!clangCl.ok) missing.push('clang-cl');

      const lldLink = execSyncFn('lld-link', ['--version'], { env });
      checks.lldLink = lldLink.ok;
      if (!lldLink.ok) missing.push('lld-link');

      const makensis = execSyncFn('makensis', ['-VERSION'], { env });
      checks.makensis = makensis.ok;
      if (!makensis.ok) missing.push('makensis');
    } else {
      missing.push(`linux or windows host for windows build (current host: ${hostPlat})`);
    }
  } else if (platformId === 'macos') {
    if (hostPlat !== 'macos') {
      return {
        ok: false,
        platform: platformId,
        hostPlatform: hostPlat,
        checks,
        missing: [`native macOS host (current host: ${hostPlat})`],
      };
    }
    const hdiutilRes = execSyncFn('hdiutil', ['help'], { env });
    checks.hdiutil = hdiutilRes.ok;
    if (!hdiutilRes.ok) missing.push('hdiutil');
  }

  return {
    ok: missing.length === 0,
    platform: platformId,
    hostPlatform: hostPlat,
    checks,
    missing,
  };
}

function looksLikeNestedUsernsBlock(detail) {
  return NESTED_USERNS_PATTERNS.some((re) => re.test(detail));
}

/**
 * Probes container runtime (`podman` first, then `docker`) including rootless userns viability.
 * Fail-closed with structured `{ ok: false, blocked: true, sandboxNestedUsernsBlocked: true, remediation }`
 * when invoked inside a nested `bwrap` sandbox that blocks nested `unshare` / `newuidmap`.
 */
export function probeLocalContainerBackend(deps = {}) {
  const execSyncFn = deps.execSync ?? defaultExecSync;
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const useCgroupfs = shouldUsePodmanCgroupfs({
    platform: deps.platform,
    getuid: deps.getuid,
    env,
    existsSync,
  });

  // 1. Probe podman first
  const podmanCandidates = ['/usr/bin/podman', 'podman'];
  let podmanBin = null;
  let podmanVersion = null;
  let podmanProbeDetail = '';
  let podmanFoundButBlocked = false;

  // Prepare an isolated writable XDG_RUNTIME_DIR if current runtime dir is absent/read-only (e.g. bwrap)
  let tempRuntimeDir = null;
  const getProbeEnv = () => {
    if (!tempRuntimeDir) {
      tempRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-podman-probe-'));
    }
    return { ...env, XDG_RUNTIME_DIR: tempRuntimeDir };
  };

  try {
    for (const cand of podmanCandidates) {
      if (cand.startsWith('/') && !existsSync(cand)) continue;
      let verRes = execSyncFn(cand, ['--version'], { env });
      if (!verRes.ok && looksLikeNestedUsernsBlock(`${verRes.stderr}\n${verRes.stdout}`)) {
        verRes = execSyncFn(cand, ['--version'], { env: getProbeEnv() });
      }
      if (verRes.ok) {
        podmanBin = cand;
        podmanVersion = verRes.stdout.split('\n')[0] || 'podman';
        break;
      }
      const errDetail = `${verRes.stderr}\n${verRes.stdout}\n${verRes.error || ''}`.trim();
      if (errDetail && (cand.startsWith('/') || !/ENOENT/i.test(errDetail))) {
        podmanBin = cand;
        podmanProbeDetail = errDetail;
        podmanFoundButBlocked = looksLikeNestedUsernsBlock(errDetail);
        break;
      }
    }

    if (podmanBin) {
      const unshareArgs = useCgroupfs
        ? ['--cgroup-manager=cgroupfs', 'unshare', 'true']
        : ['unshare', 'true'];
      let unshareRes = execSyncFn(podmanBin, unshareArgs, { env });
      if (!unshareRes.ok && /read-only file system|libpod/i.test(`${unshareRes.stderr}\n${unshareRes.stdout}`)) {
        unshareRes = execSyncFn(podmanBin, unshareArgs, { env: getProbeEnv() });
      }
      if (unshareRes.ok) {
        return {
          ok: true,
          blocked: false,
          engine: 'podman',
          engineBin: podmanBin,
          version: podmanVersion,
          useCgroupfs,
          sandboxNestedUsernsBlocked: false,
          detail: 'rootless podman unshare verified',
          remediation: null,
        };
      }
      podmanProbeDetail = `${unshareRes.stderr}\n${unshareRes.stdout}\n${unshareRes.error || ''}`.trim() || podmanProbeDetail;
      podmanFoundButBlocked = looksLikeNestedUsernsBlock(podmanProbeDetail);
    }

    // 2. Fallback probe: docker
    const dockerCandidates = ['/usr/bin/docker', 'docker'];
    for (const cand of dockerCandidates) {
      if (cand.startsWith('/') && !existsSync(cand)) continue;
      const verRes = execSyncFn(cand, ['--version'], { env });
      if (!verRes.ok) continue;
      const infoRes = execSyncFn(cand, ['info', '--format', '{{.ServerVersion}}'], { env });
      if (infoRes.ok) {
        return {
          ok: true,
          blocked: false,
          engine: 'docker',
          engineBin: cand,
          version: verRes.stdout.split('\n')[0] || 'docker',
          useCgroupfs: false,
          sandboxNestedUsernsBlocked: false,
          detail: `docker daemon verified (${infoRes.stdout || 'ok'})`,
          remediation: null,
        };
      }
    }

    if (podmanBin && podmanFoundButBlocked) {
      return {
        ok: false,
        blocked: true,
        engine: 'podman',
        engineBin: podmanBin,
        version: podmanVersion,
        useCgroupfs,
        sandboxNestedUsernsBlocked: true,
        detail: podmanProbeDetail,
        remediation:
          'Rootless podman is installed on this host, but nested user-namespace creation (`unshare`/`newuidmap`) is blocked inside the current bwrap sandbox. Run `node scripts/ci-desktop-remote.mjs --runner local` directly on the host outside bwrap (with `/etc/subuid` rootless podman) or provide native Rust/WebKit/NSIS toolchains.',
      };
    }

    return {
      ok: false,
      blocked: true,
      engine: podmanBin ? 'podman' : null,
      engineBin: podmanBin,
      version: podmanVersion,
      useCgroupfs,
      sandboxNestedUsernsBlocked: false,
      detail: podmanProbeDetail || 'Neither working rootless podman nor docker daemon found on PATH',
      remediation:
        'Install rootless podman (with /etc/subuid & /etc/subgid configured) or docker, or install native Rust/WebKit/cargo-xwin/makensis toolchains.',
    };
  } finally {
    if (tempRuntimeDir) {
      fs.rmSync(tempRuntimeDir, { recursive: true, force: true });
    }
  }
}

export function resolveLocalBackend(platformId, requestedBackend = 'auto', probes = {}) {
  if (!SUPPORTED_LOCAL_BACKENDS.includes(requestedBackend)) {
    throw new Error(
      `Invalid --local-backend "${requestedBackend}". Expected ${SUPPORTED_LOCAL_BACKENDS.join('|')}.`,
    );
  }
  const nativeProbe = probes.nativeProbe ?? probeLocalNativeBackend(platformId, probes.deps);
  const containerProbe =
    platformId === 'linux' || platformId === 'windows'
      ? (probes.containerProbe ?? probeLocalContainerBackend(probes.deps))
      : null;

  if (requestedBackend === 'native') {
    if (nativeProbe.ok) {
      return { ok: true, backend: 'native', nativeProbe, containerProbe };
    }
    return {
      ok: false,
      blocked: true,
      backend: 'native',
      sandboxNestedUsernsBlocked: false,
      nativeProbe,
      containerProbe,
      reason: `Native prerequisites missing for ${platformId}: ${nativeProbe.missing.join(', ')}`,
      remediation:
        platformId === 'macos'
          ? 'Run on a macOS host with cargo + hdiutil or dispatch to a Mac @leaf/node via --runner node / --runner zero-cost.'
          : 'Use --local-backend auto or --local-backend container (rootless podman/docker ubuntu:24.04) or install the missing native toolchains.',
    };
  }

  if (requestedBackend === 'container') {
    if (platformId === 'macos') {
      return {
        ok: false,
        blocked: true,
        backend: 'container',
        sandboxNestedUsernsBlocked: false,
        nativeProbe,
        containerProbe: null,
        reason: 'Container backend (ubuntu:24.04) cannot build macOS .dmg/.app bundles.',
        remediation: 'Use --runner node or --runner zero-cost to route macOS builds to a low-interference Mac @leaf/node builder.',
      };
    }
    if (containerProbe?.ok) {
      return { ok: true, backend: 'container', nativeProbe, containerProbe };
    }
    return {
      ok: false,
      blocked: true,
      backend: 'container',
      sandboxNestedUsernsBlocked: Boolean(containerProbe?.sandboxNestedUsernsBlocked),
      nativeProbe,
      containerProbe,
      reason: containerProbe?.detail || `Container backend unavailable for ${platformId}`,
      remediation: containerProbe?.remediation || 'Ensure rootless podman or docker daemon is accessible.',
    };
  }

  // auto
  if (nativeProbe.ok) {
    return { ok: true, backend: 'native', nativeProbe, containerProbe };
  }
  if ((platformId === 'linux' || platformId === 'windows') && containerProbe?.ok) {
    return { ok: true, backend: 'container', nativeProbe, containerProbe };
  }
  return {
    ok: false,
    blocked: true,
    backend: 'auto',
    sandboxNestedUsernsBlocked: Boolean(containerProbe?.sandboxNestedUsernsBlocked),
    nativeProbe,
    containerProbe,
    reason:
      platformId === 'macos'
        ? `Cannot natively build macOS on ${nativeProbe.hostPlatform} (missing: ${nativeProbe.missing.join(', ')})`
        : `Neither native prerequisites (${nativeProbe.missing.join(', ')}) nor container backend (${containerProbe?.detail || 'unavailable'}) are available for ${platformId}`,
    remediation:
      platformId === 'macos'
        ? 'Route macOS builds through a low-interference Mac @leaf/node using --runner node or --runner zero-cost.'
        : containerProbe?.remediation || 'Install rootless podman/docker or native Rust/WebKit/NSIS toolchains.',
  };
}

const CONTAINER_PROXY_URL_ENV_KEYS = Object.freeze([
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
]);

const CONTAINER_PROXY_PASSTHROUGH_ENV_KEYS = Object.freeze([
  ...CONTAINER_PROXY_URL_ENV_KEYS,
  'NO_PROXY',
  'no_proxy',
]);

const SAFE_CONTAINER_NETWORK_RE = /^(?:host|none|bridge|slirp4netns|pasta)$/;

/**
 * Returns true if any configured proxy URL (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`, upper/lower)
 * targets a host loopback address (`127.0.0.0/8`, `localhost`, `::1`, `0.0.0.0`), which cannot be
 * reached from an isolated container network namespace without `--network=host`.
 */
export function hasLoopbackProxyEnv(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  for (const key of CONTAINER_PROXY_URL_ENV_KEYS) {
    const raw = typeof env[key] === 'string' ? env[key].trim() : '';
    if (!raw) continue;
    let host = '';
    try {
      const parsed = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`);
      host = parsed.hostname.toLowerCase();
    } catch {
      continue;
    }
    const bareHost = host.replace(/^\[|\]$/g, '');
    if (
      bareHost === 'localhost' ||
      bareHost === '::1' ||
      bareHost === '0.0.0.0' ||
      /^127(?:\.\d{1,3}){3}$/.test(bareHost)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the safe container network mode for local Ubuntu 24.04 builds:
 * - Honors an allowlisted explicit `networkMode` or `LEAF_DESKTOP_CONTAINER_NETWORK`.
 * - Automatically selects `'host'` when a host loopback proxy (`127.0.0.1`/`localhost`/`::1`) is
 *   configured so container `apt-get`, `curl`, and `cargo` can reach the host proxy.
 * - Keeps default isolated container networking (`null`) otherwise.
 */
export function resolveLocalContainerNetworkMode(env = process.env, explicitMode = '') {
  const candidate =
    (typeof explicitMode === 'string' && explicitMode.trim()) ||
    (typeof env?.LEAF_DESKTOP_CONTAINER_NETWORK === 'string'
      ? env.LEAF_DESKTOP_CONTAINER_NETWORK.trim()
      : '');
  if (candidate) {
    const lower = candidate.toLowerCase();
    if (!SAFE_CONTAINER_NETWORK_RE.test(lower)) {
      throw new Error(
        `Refusing unsafe container network mode "${candidate}": expected one of host|none|bridge|slirp4netns|pasta.`,
      );
    }
    return lower;
  }
  return hasLoopbackProxyEnv(env) ? 'host' : null;
}

/**
 * Builds the exact rootless Podman / Docker invocation for local Ubuntu 24.04 builds
 * with persistent host caches, explicit `--cgroup-manager=cgroupfs` when needed, and
 * loopback-proxy-aware `--network=host` + secret-free `-e KEY` proxy forwarding.
 */
export function buildLocalContainerRunSpec(platformId, opts, context) {
  const {
    engine = 'podman',
    engineBin = engine,
    useCgroupfs = false,
    stagingWorkspaceDir,
    outDir,
    cacheLayout,
    image = DEFAULT_LOCAL_CONTAINER_IMAGE,
    env = process.env,
    networkMode = '',
  } = context;

  const resolvedNetworkMode = resolveLocalContainerNetworkMode(env, networkMode);
  const proxyEnvKeys = CONTAINER_PROXY_PASSTHROUGH_ENV_KEYS.filter(
    (key) => typeof env?.[key] === 'string' && env[key].trim().length > 0,
  );

  const targetCacheDir = platformId === 'windows' ? cacheLayout.targetWindows : cacheLayout.targetLinux;
  const mounts = [
    `${stagingWorkspaceDir}:/workspace`,
    ...(cacheLayout.cargoBin ? [`${cacheLayout.cargoBin}:/root/.cargo/bin`] : []),
    `${cacheLayout.cargoRegistry}:/root/.cargo/registry`,
    `${cacheLayout.cargoGit}:/root/.cargo/git`,
    `${cacheLayout.rustup}:/root/.rustup`,
    `${cacheLayout.xwinCache}:/root/.cache/cargo-xwin`,
    `${targetCacheDir}:/workspace/apps/desktop/src-tauri/target`,
    `${outDir}:/out`,
  ];

  const args = [];
  if (engine === 'podman' && useCgroupfs) {
    args.push('--cgroup-manager=cgroupfs');
  }
  args.push('run', '--rm');
  if (resolvedNetworkMode) {
    args.push(`--network=${resolvedNetworkMode}`);
  }
  for (const key of proxyEnvKeys) {
    // Pass key name only (no `=value`) so proxy URLs/credentials never appear in process argv.
    args.push('-e', key);
  }
  for (const m of mounts) {
    args.push('-v', m);
  }
  args.push('-w', '/workspace/apps/desktop/src-tauri', image, 'bash', '/workspace/.leaf-local-entrypoint.sh');

  return {
    engine,
    bin: engineBin,
    args,
    image,
    useCgroupfs: engine === 'podman' && useCgroupfs,
    networkMode: resolvedNetworkMode,
    proxyEnvKeys,
    mounts,
    cacheLayout,
    targetCacheDir,
    archiveInsideContainer: `/out/desktop-artifacts-${platformId}.tar.gz`,
  };
}

export async function runLocalPlatformTarget(platformId, opts, deps) {
  const {
    repoRoot,
    artifactsOutDir,
    platformSpecs,
    toolUrls,
    sharedWorkspaceTar,
    packWorkspaceArchive,
    runAsyncCommand,
    extractPlatformArtifactsAndManifest,
    env = process.env,
    homeDir = os.homedir(),
    probes,
  } = deps;

  opts = { ...opts, buildDate: opts.buildDate ?? new Date(), buildSha: resolveContainerBuildSha(opts, env) };
  const requestedBackend = opts.localBackend ?? 'auto';
  const resolution = resolveLocalBackend(platformId, requestedBackend, probes ?? { deps: { env } });
  if (!resolution.ok) {
    return {
      ok: false,
      blocked: true,
      platform: platformId,
      backend: resolution.backend,
      sandboxNestedUsernsBlocked: resolution.sandboxNestedUsernsBlocked,
      reason: resolution.reason,
      remediation: resolution.remediation,
      nativeProbe: resolution.nativeProbe,
      containerProbe: resolution.containerProbe,
    };
  }

  const platformArtifactsDir = path.join(artifactsOutDir, platformId);
  const localArtifactsTar = path.join(artifactsOutDir, `desktop-artifacts-${platformId}.tar.gz`);
  fs.mkdirSync(artifactsOutDir, { recursive: true });

  if (resolution.backend === 'container') {
    const cacheLayout = resolveLocalCacheLayout(env, homeDir);
    for (const dir of [
      cacheLayout.baseDir,
      cacheLayout.cargoBin,
      cacheLayout.cargoRegistry,
      cacheLayout.cargoGit,
      cacheLayout.rustup,
      cacheLayout.xwinCache,
      cacheLayout.targetLinux,
      cacheLayout.targetWindows,
    ].filter(Boolean)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-local-${platformId}-`));
    const stagingWorkspaceDir = path.join(tmpDir, 'workspace');
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(stagingWorkspaceDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    try {
      const workspaceTar = sharedWorkspaceTar ?? path.join(tmpDir, 'workspace.tar.gz');
      if (!sharedWorkspaceTar) {
        await packWorkspaceArchive(workspaceTar);
      }
      assertSafeTarArchiveSync(workspaceTar, stagingWorkspaceDir);
      const unpackRes = await runAsyncCommand('tar', ['-xzf', workspaceTar, '-C', stagingWorkspaceDir]);
      if (!unpackRes.ok) {
        return {
          ok: false,
          platform: platformId,
          backend: 'container',
          step: 'unpack_workspace',
          error: unpackRes.stderrTail || unpackRes.error,
        };
      }

      const containerScript = buildUbuntuContainerScript(platformId, opts, platformSpecs, toolUrls);
      const packScript = buildLocalPackArtifactsScript(
        platformId,
        '/workspace/apps/desktop/src-tauri/target',
        `/out/desktop-artifacts-${platformId}.tar.gz`,
      );
      const entrypointScript = [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'bash /workspace/.leaf-container-build.sh',
        'bash /workspace/.leaf-pack-artifacts.sh',
        '',
      ].join('\n');

      fs.writeFileSync(path.join(stagingWorkspaceDir, '.leaf-container-build.sh'), containerScript, {
        encoding: 'utf8',
        mode: 0o755,
      });
      fs.writeFileSync(path.join(stagingWorkspaceDir, '.leaf-pack-artifacts.sh'), packScript, {
        encoding: 'utf8',
        mode: 0o755,
      });
      fs.writeFileSync(path.join(stagingWorkspaceDir, '.leaf-local-entrypoint.sh'), entrypointScript, {
        encoding: 'utf8',
        mode: 0o755,
      });

      const runSpec = buildLocalContainerRunSpec(platformId, opts, {
        engine: resolution.containerProbe.engine,
        engineBin: resolution.containerProbe.engineBin,
        useCgroupfs: resolution.containerProbe.useCgroupfs,
        stagingWorkspaceDir,
        outDir,
        cacheLayout,
        env,
      });

      const runRes = await runAsyncCommand(runSpec.bin, runSpec.args, { cwd: repoRoot, env });
      if (!runRes.ok) {
        return {
          ok: false,
          platform: platformId,
          backend: 'container',
          engine: runSpec.engine,
          step: 'container_build',
          status: runRes.status,
          stdoutTail: runRes.stdoutTail,
          stderrTail: runRes.stderrTail || runRes.error,
        };
      }

      const producedTar = path.join(outDir, `desktop-artifacts-${platformId}.tar.gz`);
      if (!fs.existsSync(producedTar)) {
        return {
          ok: false,
          platform: platformId,
          backend: 'container',
          engine: runSpec.engine,
          step: 'collect_artifacts',
          error: `Container build did not produce ${producedTar}`,
        };
      }
      fs.copyFileSync(producedTar, localArtifactsTar);

      const extracted = await extractPlatformArtifactsAndManifest(
        localArtifactsTar,
        platformArtifactsDir,
        platformId,
        { skipTauriBuild: Boolean(opts.skipTauriBuild), buildSha: opts.buildSha, buildDate: opts.buildDate },
      );

      return {
        ok: extracted.ok,
        platform: platformId,
        backend: 'container',
        engine: runSpec.engine,
        useCgroupfs: runSpec.useCgroupfs,
        cacheDir: cacheLayout.baseDir,
        artifactsArchive: localArtifactsTar,
        artifactsDir: extracted.ok ? platformArtifactsDir : null,
        manifestPath: extracted.manifestPath,
        manifest: extracted.manifest,
        durationMs: runRes.durationMs,
        stdoutTail: runRes.stdoutTail,
        stderrTail: extracted.ok ? runRes.stderrTail : extracted.error,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Native backend execution
  const spec = platformSpecs[platformId];
  const srcTauriDir = path.join(repoRoot, 'apps', 'desktop', 'src-tauri');
  const nativeEnv =
    platformId === 'linux'
      ? { ...env, NO_STRIP: 'true', APPIMAGE_EXTRACT_AND_RUN: '1', CI: 'true' }
      : { ...env, CI: 'true' };

  nativeEnv.LEAF_DESKTOP_BUILD_SHA = opts.buildSha;
  Object.assign(nativeEnv, desktopBuildTime(opts.buildDate).env);
  const commands = [];
  if (!opts.skipTauriBuild) {
    commands.push({ bin: process.execPath, args: ['../scripts/prepare-tauri-build.mjs', '--node-only', '--target', spec.targetTriple], cwd: srcTauriDir });
  }
  if (platformId === 'windows' && resolution.nativeProbe.hostPlatform === 'linux') {
    if (opts.skipTauriBuild) {
      commands.push({ bin: 'cargo', args: ['xwin', 'check', '--target', spec.targetTriple], cwd: srcTauriDir });
    } else {
      const winCrossTauriConfigJson = JSON.stringify(
        buildTauriBuildConfigOverride(platformId, {
          ...opts,
          repoRoot,
        }),
      );
      commands.push({
        bin: 'cargo',
        args: [
          'tauri',
          'build',
          '--runner',
          'cargo-xwin',
          '--target',
          spec.targetTriple,
          '--no-sign',
          '--config',
          winCrossTauriConfigJson,
          '--bundles',
          'nsis',
        ],
        cwd: srcTauriDir,
      });
    }
  } else {
    if (opts.skipTauriBuild) {
      commands.push({
        bin: 'cargo',
        args: ['check', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--all-targets'],
        cwd: repoRoot,
      });
    }
    commands.push({
      bin: 'cargo',
      args: ['test', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--lib'],
      cwd: repoRoot,
    });
    if (!opts.skipTauriBuild) {
      const nativeTauriConfigJson = JSON.stringify(
        buildTauriBuildConfigOverride(platformId, {
          ...opts,
          repoRoot,
        }),
      );
      if (platformId === 'macos') {
        nativeEnv.COPYFILE_DISABLE = '1';
        const script = macosBundleLines(resolveDesktopVersionFromRepoRoot(repoRoot), nativeTauriConfigJson);
        commands.push({ bin: 'bash', args: ['-euc', ['set -o pipefail', ...script].join('\n')], cwd: srcTauriDir });
      } else {
        commands.push({
          bin: 'cargo',
          args: ['tauri', 'build', '--no-sign', '--config', nativeTauriConfigJson, '--bundles', spec.tauriBundles],
          cwd: srcTauriDir,
        });
      }
    }
  }

  const nativeTargetDir =
    typeof nativeEnv?.CARGO_TARGET_DIR === 'string' && nativeEnv.CARGO_TARGET_DIR.trim()
      ? path.resolve(srcTauriDir, nativeEnv.CARGO_TARGET_DIR.trim())
      : path.join(srcTauriDir, 'target');
  if (!opts.skipTauriBuild) {
    cleanStaleNativeBundleDirs(nativeTargetDir, platformId, spec.targetTriple);
  }

  const commandResults = [];
  for (const cmd of commands) {
    const r = await runAsyncCommand(cmd.bin, cmd.args, { cwd: cmd.cwd, env: nativeEnv });
    commandResults.push(r);
    if (!r.ok) {
      return {
        ok: false,
        platform: platformId,
        backend: 'native',
        step: 'native_build',
        commands: commandResults,
        stderrTail: r.stderrTail || r.error,
      };
    }
  }

  // Pack native artifacts using pure Node traversal + cwd-relative tar (cross-platform incl. native Windows)
  const packRes = await packNativeArtifactsArchive(
    platformId,
    platformId === 'macos' ? path.join(nativeTargetDir, spec.targetTriple) : nativeTargetDir,
    localArtifactsTar,
    { runAsyncCommand, env: nativeEnv },
  );
  if (!packRes.ok) {
    return {
      ok: false,
      platform: platformId,
      backend: 'native',
      step: 'collect_artifacts',
      error: packRes.error,
    };
  }

  const extracted = await extractPlatformArtifactsAndManifest(
    localArtifactsTar,
    platformArtifactsDir,
    platformId,
    { skipTauriBuild: Boolean(opts.skipTauriBuild), buildSha: opts.buildSha, buildDate: opts.buildDate },
  );

  return {
    ok: extracted.ok,
    platform: platformId,
    backend: 'native',
    commands: commandResults,
    artifactsArchive: localArtifactsTar,
    artifactsDir: extracted.ok ? platformArtifactsDir : null,
    manifestPath: extracted.manifestPath,
    manifest: extracted.manifest,
    stderrTail: extracted.ok ? '' : extracted.error,
  };
}
