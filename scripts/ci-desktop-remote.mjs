#!/usr/bin/env node
/**
 * Leaf Agent Cross-Platform Desktop (Linux / macOS / Windows) Remote CI Orchestrator.
 *
 * Usage:
 *   node scripts/ci-desktop-remote.mjs [--platform linux|macos|windows|all] [--runner nsc|local|dry-run] [--json]
 *   node scripts/ci-desktop-remote.mjs --smoke-only [--json]
 *
 * Stages:
 *   1. Build `apps/console`, standalone sidecar (`build:sidecar`), and `npm run build:dist`
 *   2. Run `@leaf/desktop` Node 24 typecheck & cross-platform sidecar / IPC / WSS tests
 *   3. Execute Rust/Tauri v2 build (`nsc` ephemeral VM lifecycle — bare macOS arm64 + Docker ubuntu:24.04 on Linux — OR local `cargo` / `tauri build`)
 *   4. Run headless live standalone-bundle sidecar-to-host JSON-RPC 2.0 E2E smoke check (from `/tmp`)
 *
 * Spend Redline & Teardown Guarantees:
 *   - `--nsc-duration` is strictly validated and capped at `<= 30m` (fail-closed on `> 30m` or invalid).
 *   - All requested platforms are pre-validated against the spend redline BEFORE creating any remote VM.
 *   - Uses async `child_process.spawn` + active `instanceIds` registry + `SIGINT`/`SIGTERM` handlers +
 *     `try / finally` calling `nsc destroy --force <instanceId>` for guaranteed teardown.
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUPPORTED_LOCAL_BACKENDS,
  buildLinuxMonotonicVersion,
  buildLocalContainerRunSpec,
  buildMacosBundleVersion,
  buildTauriBuildConfigOverride,
  buildUbuntuContainerScript,
  cleanStaleNativeBundleDirs,
  desktopBuildExports,
  formatUtcBuildStamp,
  probeLocalContainerBackend,
  probeLocalNativeBackend,
  resolveLocalBackend,
  resolveLocalCacheLayout,
  runLocalPlatformTarget,
} from './lib/desktop-local-runner.mjs';
import { assertSafeTarArchiveSync } from '../packages/node/src/tar-archive-validator.ts';
import { desktopBuildTime } from '../apps/desktop/scripts/desktop-build-time.mjs';
import { macosBundleLines } from '../apps/desktop/scripts/macos-bundle.mjs';
import { DEFAULT_BUNDLED_NODE_VERSION } from '../apps/desktop/scripts/prepare-tauri-build.mjs';
import { verifySharedDesktopResources, verifyStagedDesktopResources } from '../apps/desktop/scripts/stage-local-runtime.mjs';

export {
  SUPPORTED_LOCAL_BACKENDS,
  buildLinuxMonotonicVersion,
  buildLocalContainerRunSpec,
  buildMacosBundleVersion,
  buildTauriBuildConfigOverride,
  cleanStaleNativeBundleDirs,
  formatUtcBuildStamp,
  probeLocalContainerBackend,
  probeLocalNativeBackend,
  resolveLocalBackend,
  resolveLocalCacheLayout,
  verifyStagedDesktopResources,
};

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const SRC_TAURI_DIR = path.join(REPO_ROOT, 'apps', 'desktop', 'src-tauri');
const SIDECAR_BUNDLE_PATH = path.join(SRC_TAURI_DIR, 'resources', 'sidecar', 'ipc-transport.mjs');
const ARTIFACTS_OUT_DIR = path.join(REPO_ROOT, 'leaf-trial-run', 'desktop-artifacts');

export const SUPPORTED_PLATFORMS = Object.freeze(['linux', 'macos', 'windows']);
export const SUPPORTED_RUNNERS = Object.freeze(['nsc', 'local', 'dry-run']);
export const MAX_NSC_DURATION_SECONDS = 30 * 60; // Hard 30m ceiling
export const MIN_NSC_DURATION_SECONDS = 60; // Minimum 1m

export const PLATFORM_SPECS = Object.freeze({
  linux: Object.freeze({
    id: 'linux',
    targetTriple: 'x86_64-unknown-linux-gnu',
    githubRunner: 'ubuntu-24.04',
    nscMachineType: '4x8',
    tauriBundles: 'deb,appimage',
    artifactGlobs: [
      'apps/desktop/src-tauri/target/**/bundle/appimage/*.AppImage',
      'apps/desktop/src-tauri/target/**/bundle/deb/*.deb',
    ],
    systemDepsApt: [
      'ca-certificates',
      'curl',
      'wget',
      'nodejs',
      'unzip',
      'file',
      'build-essential',
      'pkg-config',
      'libssl-dev',
      'libgtk-3-dev',
      'libwebkit2gtk-4.1-dev',
      'libayatana-appindicator3-dev',
      'librsvg2-dev',
      'libxdo-dev',
      'patchelf',
      'desktop-file-utils',
      'xdg-utils',
      'squashfs-tools',
    ],
  }),
  macos: Object.freeze({
    id: 'macos',
    targetTriple: 'aarch64-apple-darwin',
    secondaryTargetTriple: 'x86_64-apple-darwin',
    githubRunner: 'macos-14',
    nscMachineType: 'macos/arm64:6x14',
    requiresExplicitSpendApproval: true,
    nscNote:
      'Namespace macOS Apple Silicon (macos/arm64:6x14) requires verified included quota + explicit LEAF_NSC_ALLOW_MACOS_QUOTA=1; never auto-upgrade plan.',
    tauriBundles: 'app,dmg',
    artifactGlobs: [
      'apps/desktop/src-tauri/target/**/bundle/dmg/*.dmg',
      'apps/desktop/src-tauri/target/**/bundle/macos/*.app',
    ],
  }),
  windows: Object.freeze({
    id: 'windows',
    targetTriple: 'x86_64-pc-windows-msvc',
    githubRunner: 'windows-2022',
    nscMachineType: '4x8',
    nscFallback:
      'Docker ubuntu:24.04 + cargo-xwin + nsis (cross-builds Windows x86_64 *-setup.exe on Linux nsc VM) or GitHub Actions windows-2022 (NSIS bundle)',
    // Only NSIS runs the shutdown, file unlock and leaf:// hooks in windows/installer-hooks.nsh.
    tauriBundles: 'nsis',
    systemDepsApt: [
      'ca-certificates',
      'curl',
      'wget',
      'nodejs',
      'unzip',
      'build-essential',
      'pkg-config',
      'clang',
      'lld',
      'llvm',
      'nsis',
      'libayatana-appindicator3-dev',
    ],
    artifactGlobs: [
      'apps/desktop/src-tauri/target/**/bundle/nsis/*-setup.exe',
    ],
  }),
});

/**
 * Parses a Go-style duration string (e.g. `15m`, `30m`, `900s`, `10m30s`) and enforces
 * `MIN_NSC_DURATION_SECONDS <= secs <= MAX_NSC_DURATION_SECONDS` (1m..30m).
 */
export function parseAndValidateNscDuration(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Invalid --nsc-duration: must be a non-empty duration <= 30m (e.g. 15m).');
  }
  const trimmed = raw.trim();
  if (!/^(?:\d+(?:h|m|s))+$/.test(trimmed)) {
    throw new Error(
      `Invalid --nsc-duration "${raw}": expected positive Go duration using h/m/s units (e.g. 15m, 900s) and <= 30m.`,
    );
  }
  let totalSeconds = 0;
  for (const match of trimmed.matchAll(/(\d+)(h|m|s)/g)) {
    const val = Number.parseInt(match[1], 10);
    const unit = match[2];
    if (unit === 'h') totalSeconds += val * 3600;
    else if (unit === 'm') totalSeconds += val * 60;
    else totalSeconds += val;
  }
  if (totalSeconds < MIN_NSC_DURATION_SECONDS || totalSeconds > MAX_NSC_DURATION_SECONDS) {
    throw new Error(
      `Refusing --nsc-duration "${raw}" (${totalSeconds}s): must be between ${MIN_NSC_DURATION_SECONDS}s (1m) and ${MAX_NSC_DURATION_SECONDS}s (30m) per spend redline.`,
    );
  }
  return { raw: trimmed, seconds: totalSeconds };
}

export function parseCliArgs(argv) {
  const opts = {
    platform: 'all',
    runner: 'dry-run',
    localBackend: 'auto',
    artifactsOutDir: '',
    json: false,
    smokeOnly: false,
    skipUi: false,
    skipDist: false,
    skipRuntime: false,
    skipTauriBuild: false,
    nscDuration: '15m',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--dry-run') {
      opts.runner = 'dry-run';
    } else if (arg === '--smoke-only') {
      opts.smokeOnly = true;
    } else if (arg === '--skip-ui') {
      opts.skipUi = true;
    } else if (arg === '--skip-dist') {
      opts.skipDist = true;
    } else if (arg === '--skip-runtime') {
      opts.skipRuntime = true;
    } else if (arg === '--skip-tauri-build') {
      opts.skipTauriBuild = true;
    } else if (arg === '--platform' && argv[i + 1]) {
      opts.platform = argv[++i];
    } else if (arg.startsWith('--platform=')) {
      opts.platform = arg.slice('--platform='.length);
    } else if (arg === '--runner' && argv[i + 1]) {
      opts.runner = argv[++i];
    } else if (arg.startsWith('--runner=')) {
      opts.runner = arg.slice('--runner='.length);
    } else if (arg === '--local-backend' && argv[i + 1]) {
      opts.localBackend = argv[++i];
    } else if (arg.startsWith('--local-backend=')) {
      opts.localBackend = arg.slice('--local-backend='.length);
    } else if (arg === '--artifacts-out-dir' && argv[i + 1]) {
      opts.artifactsOutDir = argv[++i];
    } else if (arg.startsWith('--artifacts-out-dir=')) {
      opts.artifactsOutDir = arg.slice('--artifacts-out-dir='.length);
    } else if (arg === '--nsc-duration' && argv[i + 1]) {
      opts.nscDuration = argv[++i];
    } else if (arg.startsWith('--nsc-duration=')) {
      opts.nscDuration = arg.slice('--nsc-duration='.length);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (opts.platform !== 'all' && !SUPPORTED_PLATFORMS.includes(opts.platform)) {
    throw new Error(`Invalid --platform "${opts.platform}". Expected linux|macos|windows|all.`);
  }
  if (!SUPPORTED_RUNNERS.includes(opts.runner)) {
    throw new Error(`Invalid --runner "${opts.runner}". Expected ${SUPPORTED_RUNNERS.join('|')}.`);
  }
  if (!SUPPORTED_LOCAL_BACKENDS.includes(opts.localBackend)) {
    throw new Error(`Invalid --local-backend "${opts.localBackend}". Expected ${SUPPORTED_LOCAL_BACKENDS.join('|')}.`);
  }
  parseAndValidateNscDuration(opts.nscDuration);
  return opts;
}

export function expandPlatforms(platformArg) {
  return platformArg === 'all' ? [...SUPPORTED_PLATFORMS] : [platformArg];
}

/**
 * Pre-validates ALL requested platforms against the strict owner spend redline BEFORE
 * creating any remote Namespace VM (all-or-nothing fail-closed check).
 */
export function prevalidateNscPlatforms(platforms, nscProbe, env = process.env) {
  const blockers = [];
  if (!nscProbe.installed) {
    blockers.push('nsc CLI is not installed');
  } else if (!nscProbe.authenticated) {
    blockers.push(
      `nsc is not authenticated (${nscProbe.authDetail}); run \`nsc login\` locally or use GitHub Actions desktop-cross-platform.yml`,
    );
  }
  const allowMacos = env.LEAF_NSC_ALLOW_MACOS_QUOTA === '1';
  for (const p of platforms) {
    if (PLATFORM_SPECS[p].requiresExplicitSpendApproval && !allowMacos) {
      blockers.push(
        `Strict spend redline blocked platform "${p}" (${PLATFORM_SPECS[p].nscMachineType}): verify included macOS quota and set LEAF_NSC_ALLOW_MACOS_QUOTA=1, or run --platform linux / GitHub Actions macos-14.`,
      );
    }
  }
  return {
    ok: blockers.length === 0,
    blockers,
  };
}

export function probeNscEnvironment(env = process.env) {
  const binCandidates = ['/usr/local/bin/nsc', 'nsc'];
  let nscBin = null;
  for (const cand of binCandidates) {
    if (cand.startsWith('/') && fs.existsSync(cand)) {
      nscBin = cand;
      break;
    }
    const probe = spawnSync(cand, ['version'], { encoding: 'utf8', env, timeout: 5_000 });
    if (probe.status === 0) {
      nscBin = cand;
      break;
    }
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, '.config') : '');
  const configDir = xdgConfigHome ? path.join(xdgConfigHome, 'ns') : '';
  let hostConfigAccessible = false;
  let hostConfigError = null;
  try {
    fs.accessSync(configDir, fs.constants.R_OK);
    hostConfigAccessible = true;
  } catch (err) {
    hostConfigError = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'inaccessible';
  }

  if (!nscBin) {
    return {
      installed: false,
      bin: null,
      version: null,
      authenticated: false,
      authDetail: 'nsc binary not found on PATH or /usr/local/bin/nsc',
      configDir,
      hostConfigAccessible,
      hostConfigError,
    };
  }

  const verRes = spawnSync(nscBin, ['version'], { encoding: 'utf8', env, timeout: 8_000 });
  const authRes = spawnSync(nscBin, ['auth', 'check'], { encoding: 'utf8', env, timeout: 8_000 });
  const authStdout = (authRes.stdout || '').trim();
  const authStderr = (authRes.stderr || '').trim();
  let parsedAuth = null;
  try {
    parsedAuth = authStdout ? JSON.parse(authStdout) : null;
  } catch {
    parsedAuth = null;
  }
  const authenticated =
    authRes.status === 0 &&
    parsedAuth !== null &&
    typeof parsedAuth === 'object' &&
    !('invalid' in parsedAuth);

  return {
    installed: true,
    bin: nscBin,
    version: (verRes.stdout || '').trim().split('\n')[0] || null,
    authenticated,
    authDetail: parsedAuth?.invalid || authStdout || authStderr || `exit=${authRes.status}`,
    configDir,
    hostConfigAccessible,
    hostConfigError,
  };
}

export const TAURI_CLI_LINUX_URL =
  'https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v2.11.0/cargo-tauri-x86_64-unknown-linux-gnu.tgz';
export const TAURI_CLI_MACOS_ARM64_URL =
  'https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v2.11.0/cargo-tauri-aarch64-apple-darwin.zip';
export const CARGO_XWIN_LINUX_URL =
  'https://github.com/rust-cross/cargo-xwin/releases/download/v0.25.0/cargo-xwin-v0.25.0.x86_64-unknown-linux-musl.tar.gz';

export const NSC_TIMEOUTS_MS = Object.freeze({
  create: 6 * 60_000,
  upload: 3 * 60_000,
  download: 3 * 60_000,
  destroy: 30_000,
  minSsh: 120_000,
  signalCleanupCap: 15_000,
});

export function getRemotePaths(platformId) {
  if (platformId === 'macos') {
    return {
      baseDir: '/tmp',
      workspaceTar: '/tmp/workspace.tar.gz',
      workspaceDir: '/tmp/leaf-workspace',
      outDir: '/tmp/leaf-out',
      artifactsTar: '/tmp/leaf-desktop-artifacts.tar.gz',
      scriptPath: '/tmp/leaf-remote-build.sh',
    };
  }
  // Linux/Windows Namespace VMs mount /tmp as a 3.9GB RAM tmpfs while /var/tmp sits on /dev/root (58GB+ disk).
  return {
    baseDir: '/var/tmp',
    workspaceTar: '/var/tmp/workspace.tar.gz',
    workspaceDir: '/var/tmp/leaf-workspace',
    outDir: '/var/tmp/leaf-out',
    artifactsTar: '/var/tmp/leaf-desktop-artifacts.tar.gz',
    scriptPath: '/tmp/leaf-remote-build.sh',
    cargoRegistryDir: '/var/tmp/leaf-cargo-registry',
    xwinCacheDir: '/var/tmp/leaf-xwin-cache',
  };
}

function buildPackArtifactsLines(platformId) {
  const remote = getRemotePaths(platformId);
  const targetDir = `${remote.workspaceDir}/apps/desktop/src-tauri/target`;
  const bundleDir = platformId === 'windows'
    ? `${targetDir}/${PLATFORM_SPECS.windows.targetTriple}/release/bundle/nsis`
    : targetDir;
  return [
    `rm -rf ${remote.outDir} ${remote.artifactsTar}`,
    `mkdir -p ${remote.outDir}`,
    `TARGET_DIR="${bundleDir}"`,
    'if [ -d "$TARGET_DIR" ]; then',
    platformId === 'windows'
      ? `  find "$TARGET_DIR" -maxdepth 1 -type f -name "*-setup.exe" ! -name "rw.*.dmg" ! -name "._*" -exec cp -p {} ${remote.outDir}/ \\;`
      : platformId === 'macos'
        ? `  find "$TARGET_DIR" -path "*/bundle/dmg/*.dmg" -type f ! -name "rw.*.dmg" ! -name "._*" -exec cp -p {} ${remote.outDir}/ \\;`
        : `  find "$TARGET_DIR" -path "*/bundle/*" ! -path "*.AppDir/*" -type f \\( -name "*.deb" -o -name "*.AppImage" \\) ! -name "rw.*.dmg" ! -name "linuxdeploy*.AppImage" ! -name "AppRun*.AppImage" ! -name "._*" -exec cp -p {} ${remote.outDir}/ \\;`,
    `  find "$TARGET_DIR" -path "*/bundle/macos/*.app" -type d -prune -exec cp -Rp {} ${remote.outDir}/ \\; 2>/dev/null || true`,
    `  find ${remote.outDir} \\( -name "._*" -o -name ".DS_Store" \\) -type f -delete 2>/dev/null || true`,
    'fi',
    `COPYFILE_DISABLE=1 tar -czf ${remote.artifactsTar} -C ${remote.outDir} .`,
  ];
}

export function buildContainerBuildScript(platformId, opts) {
  return buildUbuntuContainerScript(
    platformId,
    opts,
    PLATFORM_SPECS,
    {
      tauriCliLinuxUrl: TAURI_CLI_LINUX_URL,
      cargoXwinLinuxUrl: CARGO_XWIN_LINUX_URL,
    },
  );
}

export function resolveDesktopVersion(repoRoot = REPO_ROOT) {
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

function normalizeBuildSha(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (/^[0-9a-f]{40}$/.test(trimmed)) return trimmed.slice(0, 8);
  if (/^[0-9a-z_-]{4,12}$/.test(trimmed)) return trimmed;
  return '';
}

export function resolveDesktopBuildSha(repoRoot = REPO_ROOT, env = process.env) {
  const fromEnv = normalizeBuildSha(env.LEAF_DESKTOP_BUILD_SHA);
  if (fromEnv) return fromEnv;
  try {
    const res = spawnSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd: repoRoot,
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

export function buildImmutableInstallerFilename(kind, version, buildSha) {
  const safeVer = String(version || '0.1.0').trim().replace(/[^0-9A-Za-z._+-]/g, '');
  const safeSha = String(buildSha || 'dev').trim().toLowerCase().replace(/[^0-9a-z_-]/g, '').slice(0, 12) || 'dev';
  switch (kind) {
    case 'macos-arm64':
      return `Leaf-Agent-${safeVer}-${safeSha}-macos-arm64.dmg`;
    case 'windows-x64':
      return `Leaf-Agent-${safeVer}-${safeSha}-windows-x64-setup.exe`;
    case 'linux-x64-appimage':
      return `Leaf-Agent-${safeVer}-${safeSha}-linux-x64.AppImage`;
    case 'linux-x64-deb':
      return `Leaf-Agent-${safeVer}-${safeSha}-linux-x64.deb`;
    default:
      throw new Error(`Unknown desktop installer kind: ${String(kind)}`);
  }
}

export function buildRemoteBuildScript(platformId, opts) {
  const remote = getRemotePaths(platformId);

  if (platformId === 'macos') {
    const buildDate = opts.buildDate ?? new Date();
    const buildSha = normalizeBuildSha(opts.buildSha) || resolveDesktopBuildSha(REPO_ROOT);
    const lines = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'export CI=true',
      'export COPYFILE_DISABLE=1',
      ...desktopBuildExports(buildSha, buildDate),
      `rm -rf ${remote.workspaceDir} ${remote.outDir} ${remote.artifactsTar}`,
      `mkdir -p ${remote.workspaceDir} ${remote.outDir}`,
      `tar -xzf ${remote.workspaceTar} -C ${remote.workspaceDir}`,
      'export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
      'if ! command -v cargo >/dev/null 2>&1; then',
      '  curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal',
      'fi',
      'export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
      'if command -v rustup >/dev/null 2>&1; then',
      '  rustup target add aarch64-apple-darwin',
      'fi',
    ];
    if (!opts.skipTauriBuild) {
      lines.push(
        'if ! cargo tauri --version >/dev/null 2>&1; then',
        '  mkdir -p "$HOME/.cargo/bin"',
        `  (curl -fsSL -o /tmp/cargo-tauri.zip ${TAURI_CLI_MACOS_ARM64_URL} && unzip -qo /tmp/cargo-tauri.zip -d "$HOME/.cargo/bin" && rm -f /tmp/cargo-tauri.zip && chmod +x "$HOME/.cargo/bin/cargo-tauri" && cargo tauri --version >/dev/null 2>&1) || (rm -f /tmp/cargo-tauri.zip && cargo install tauri-cli --version "^2" --locked)`,
        'fi',
      );
    }
    lines.push(`cd ${remote.workspaceDir}/apps/desktop/src-tauri`);
    if (opts.skipTauriBuild) {
      lines.push('cargo check --target aarch64-apple-darwin --all-targets');
    }
    lines.push('cargo test --target aarch64-apple-darwin --lib');
    if (!opts.skipTauriBuild) {
      const desktopVersion = resolveDesktopVersion(REPO_ROOT);
      const macosTauriConfigJson = JSON.stringify(
        buildTauriBuildConfigOverride('macos', {
          ...opts,
          repoRoot: REPO_ROOT,
          baseVersion: desktopVersion,
          buildDate,
          buildSha,
        }),
      );
      // Bare NSC images need not have Node. Bootstrap from the same checked
      // archive used for bundling and let prepare-tauri-build reuse its cache.
      lines.push(
        `if ! node --input-type=module -e 'import { validateBundledNodeVersion } from "../scripts/node-target.mjs"; validateBundledNodeVersion(process.versions.node)' 2>/dev/null; then`,
        `  ver=v${DEFAULT_BUNDLED_NODE_VERSION}`,
        '  export LEAF_NODE_CACHE_DIR="$PWD/../../../.node-cache"',
        '  mkdir -p "$LEAF_NODE_CACHE_DIR"',
        '  (cd "$LEAF_NODE_CACHE_DIR"',
        '   archive="node-$ver-darwin-arm64.tar.gz"',
        '   curl -fsSL --retry 3 "https://nodejs.org/dist/$ver/SHASUMS256.txt" -o "$ver-SHASUMS256.txt"',
        '   curl -fsSL --retry 3 "https://nodejs.org/dist/$ver/$archive" -o "$archive"',
        '   grep -F "  $archive" "$ver-SHASUMS256.txt" | shasum -a 256 -c -',
        '   tar -xzf "$archive" "node-$ver-darwin-arm64/bin/node")',
        '  export PATH="$LEAF_NODE_CACHE_DIR/node-$ver-darwin-arm64/bin:$PATH"',
        'fi',
        'node ../scripts/prepare-tauri-build.mjs --node-only --target darwin-arm64',
        'rm -f resources/runtime/.gitignore resources/runtime/.gitkeep resources/sidecar/.gitkeep',
        ...macosBundleLines(desktopVersion, macosTauriConfigJson),
        `cp -p "$DMG_PATH" ${remote.outDir}/`,
        `cp -Rp "$APP_BUNDLE" ${remote.outDir}/`,
      );
    }
    lines.push(`tar -czf ${remote.artifactsTar} -C ${remote.outDir} .`);
    return `${lines.join('\n')}\n`;
  }

  // Linux & Windows cross-build run inside ubuntu:24.04 container on non-bare Namespace Linux VM
  // using /var/tmp (58GB+ /dev/root disk) instead of /tmp (3.9GB RAM tmpfs).
  const containerScript = buildContainerBuildScript(platformId, opts).trimEnd();
  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `rm -rf ${remote.workspaceDir} ${remote.outDir} ${remote.artifactsTar}`,
    `mkdir -p ${remote.workspaceDir} ${remote.outDir} ${remote.cargoRegistryDir} ${remote.xwinCacheDir}`,
    `tar -xzf ${remote.workspaceTar} -C ${remote.workspaceDir}`,
    `cat <<'LEAF_CONTAINER_BUILD_EOF' > ${remote.workspaceDir}/.leaf-container-build.sh`,
    containerScript,
    'LEAF_CONTAINER_BUILD_EOF',
    `chmod +x ${remote.workspaceDir}/.leaf-container-build.sh`,
    `docker run --rm -v ${remote.workspaceDir}:/workspace -v ${remote.cargoRegistryDir}:/root/.cargo/registry -v ${remote.xwinCacheDir}:/root/.cache/cargo-xwin -w /workspace/apps/desktop/src-tauri ubuntu:24.04 bash /workspace/.leaf-container-build.sh`,
    ...buildPackArtifactsLines(platformId),
  ];
  return `${lines.join('\n')}\n`;
}

export function buildNscCreateArgs(platformId, opts, cidFile = '<tmp-cidfile>') {
  const spec = PLATFORM_SPECS[platformId];
  const remote = getRemotePaths(platformId);
  const purpose = `leaf-desktop-ci-${platformId}`;
  const createArgs = ['create', '--ephemeral'];
  if (platformId === 'macos') {
    createArgs.push('--bare');
  }
  createArgs.push(
    '-o',
    'json',
    '--cidfile',
    cidFile,
    '--duration',
    opts.nscDuration,
    '--machine_type',
    spec.nscMachineType,
    '--purpose',
    purpose,
    '--wait_timeout',
    '5m',
  );
  if (platformId !== 'macos') {
    createArgs.push('--volume', `cache:leaf-cargo-registry:${remote.cargoRegistryDir}:10gb`);
  }
  if (platformId === 'windows') {
    createArgs.push('--volume', `cache:leaf-xwin-cache:${remote.xwinCacheDir}:4gb`);
  }
  return createArgs;
}

export function buildNscLifecycleSpec(platformId, opts) {
  const spec = PLATFORM_SPECS[platformId];
  const remote = getRemotePaths(platformId);
  const createArgs = buildNscCreateArgs(platformId, opts, '<tmp-cidfile>');
  const remoteScript = buildRemoteBuildScript(platformId, opts);
  const containerScript = buildContainerBuildScript(platformId, opts);
  const sshTimeoutMs = Math.max(
    NSC_TIMEOUTS_MS.minSsh,
    parseAndValidateNscDuration(opts.nscDuration).seconds * 1000,
  );
  return {
    executable: 'nsc',
    machineType: spec.nscMachineType,
    bare: platformId === 'macos',
    executionMode: platformId === 'macos' ? 'bare-macos-host' : 'docker-ubuntu-24.04',
    duration: opts.nscDuration,
    maxDurationSeconds: MAX_NSC_DURATION_SECONDS,
    timeoutsMs: {
      create: NSC_TIMEOUTS_MS.create,
      upload: NSC_TIMEOUTS_MS.upload,
      ssh: sshTimeoutMs,
      download: NSC_TIMEOUTS_MS.download,
      destroy: NSC_TIMEOUTS_MS.destroy,
    },
    lifecycle: {
      create: createArgs,
      upload: ['instance', 'upload', '<instanceId>', '<workspace.tar.gz>', remote.workspaceTar],
      uploadScript: ['instance', 'upload', '<instanceId>', '<leaf-remote-build.sh>', remote.scriptPath],
      ssh: ['ssh', '-T', '<instanceId>', '--', 'bash', remote.scriptPath],
      download: [
        'instance',
        'download',
        '<instanceId>',
        remote.artifactsTar,
        `<artifacts-${platformId}.tar.gz>`,
        '--mkdir',
      ],
      destroy: ['destroy', '--force', '<instanceId>'],
    },
    remoteScript,
    ...(containerScript ? { containerScript } : {}),
    billingGuard:
      platformId === 'macos'
        ? 'strict_owner_spend_redline_requires_LEAF_NSC_ALLOW_MACOS_QUOTA_eq_1'
        : 'ephemeral_docker_vm_with_guaranteed_finally_destroy_and_30m_cap',
    note: spec.nscNote || spec.nscFallback || 'Requires authenticated `nsc auth check` locally or in CI.',
  };
}

function buildLocalCommand(platformId, opts) {
  const spec = PLATFORM_SPECS[platformId];
  const hostPlat = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
  const isNative = hostPlat === platformId;
  if (isNative) {
    const cmds = [
      ['cargo', ['check', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--all-targets']],
      ['cargo', ['test', '--manifest-path', 'apps/desktop/src-tauri/Cargo.toml', '--lib']],
    ];
    if (!opts.skipTauriBuild) {
      const localTauriConfigJson = JSON.stringify(
        buildTauriBuildConfigOverride(platformId, {
          ...opts,
          repoRoot: REPO_ROOT,
        }),
      );
      cmds.push([
        'cargo',
        ['tauri', 'build', '--no-sign', '--config', localTauriConfigJson, '--bundles', spec.tauriBundles],
      ]);
    }
    return {
      native: true,
      env: { LEAF_DESKTOP_BUILD_SHA: opts.buildSha, ...desktopBuildTime(opts.buildDate).env },
      targetTriple: spec.targetTriple,
      linuxEnv: platformId === 'linux' ? { NO_STRIP: 'true', APPIMAGE_EXTRACT_AND_RUN: '1' } : undefined,
      commands: cmds.map(([bin, args]) => ({ bin, args })),
    };
  }

  if (platformId === 'windows' && hostPlat === 'linux') {
    return {
      native: false,
      targetTriple: spec.targetTriple,
      commands: [
        {
          bin: 'cargo',
          args: [
            'xwin',
            'check',
            '--manifest-path',
            'apps/desktop/src-tauri/Cargo.toml',
            '--target',
            spec.targetTriple,
          ],
        },
      ],
      note: 'Cross-compile check via cargo-xwin; NSIS packaging runs on windows-2022.',
    };
  }

  return {
    native: false,
    targetTriple: spec.targetTriple,
    commands: [],
    note: `Cannot natively compile ${platformId} (${spec.targetTriple}) on host ${hostPlat}; run via --runner nsc or GitHub Actions (${spec.githubRunner}).`,
  };
}

export function buildExecutionPlan(opts, nscProbe = probeNscEnvironment()) {
  const platforms = expandPlatforms(opts.platform);
  opts = withBuildMetadata(opts, process.env);
  const parsedDuration = parseAndValidateNscDuration(opts.nscDuration);
  const cacheLayout = resolveLocalCacheLayout();
  return {
    schemaVersion: 2,
    runner: opts.runner,
    localBackend: opts.localBackend ?? 'auto',
    platforms,
    localCacheLayout: cacheLayout,
    spendRedline: {
      allowPlanUpgrade: false,
      allowCreditPurchase: false,
      allowOutOfPlanPaidInstances: false,
      requireAuthPreflight: true,
      requirePrevalidateAllPlatforms: true,
      maxNscDurationSeconds: MAX_NSC_DURATION_SECONDS,
      requestedDurationSeconds: parsedDuration.seconds,
      guaranteedDestroyInFinallyAndSignals: true,
    },
    nscProbe,
    stages: [
      {
        id: 'stage-1-ui-and-dist',
        name: 'Build apps/console, standalone sidecar bundle, dist & local runtime',
        enabled: !opts.smokeOnly,
        commands: [
          { bin: 'npm', args: ['--prefix', 'apps/desktop', 'run', 'build:sidecar'] },
          ...(!opts.skipDist ? [{ bin: 'npm', args: ['run', 'build:dist'] }] : []),
          ...(!opts.skipUi ? [{ bin: 'npm', args: ['--prefix', 'apps/console', 'run', 'build'] }] : []),
          ...(!opts.skipRuntime
            ? [{ bin: 'npm', args: ['--prefix', 'apps/desktop', 'run', 'stage:runtime'] }]
            : []),
        ],
      },
      {
        id: 'stage-2-sidecar-tests',
        name: 'Typecheck & test @leaf/desktop Node 24 sidecar',
        enabled: !opts.smokeOnly,
        commands: [
          { bin: 'npm', args: ['--prefix', 'apps/desktop', 'run', 'typecheck'] },
          { bin: 'node', args: ['--test', 'apps/desktop/test/*.test.ts'] },
        ],
      },
      {
        id: 'stage-3-tauri-native',
        name: 'Cross-platform Rust & Tauri v2 verification',
        enabled: !opts.smokeOnly,
        targets: platforms.map((p) => ({
          platform: p,
          targetTriple: PLATFORM_SPECS[p].targetTriple,
          githubRunner: PLATFORM_SPECS[p].githubRunner,
          artifactGlobs: PLATFORM_SPECS[p].artifactGlobs,
          nsc: buildNscLifecycleSpec(p, opts),
          local: {
            ...buildLocalCommand(p, opts),
            localBackend: opts.localBackend ?? 'auto',
            ...(p === 'linux' || p === 'windows'
              ? { containerScript: buildContainerBuildScript(p, opts) }
              : {}),
          },
        })),
      },
      {
        id: 'stage-4-sidecar-ipc-e2e-smoke',
        name: 'Headless standalone-bundle sidecar JSON-RPC 2.0 E2E smoke check',
        enabled: true,
        commands: [
          { bin: 'npm', args: ['--prefix', 'apps/desktop', 'run', 'build:sidecar'] },
          { bin: 'node', args: ['/tmp/<isolated>/ipc-transport.mjs', '--socket', '<ephemeral-ipc-endpoint>'] },
        ],
        verifiedRpcMethods: [
          'sidecar.ping',
          'leaf_desktop_get_node_status',
          'leaf_desktop_get_capability_config',
          'leaf_desktop_pause_node',
          'leaf_desktop_panic_stop',
          'sidecar.window_close_requested',
        ],
      },
    ],
  };
}

/**
 * Async child process runner (never blocks JS event loop / SIGINT / SIGTERM handlers).
 * Supports bounded `timeoutMs` (sends SIGTERM on timeout, SIGKILL after `killGraceMs` default 3000ms).
 */
export function runAsyncCommand(bin, args, opts = {}) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd ?? REPO_ROOT,
      env: opts.env ?? process.env,
      shell: process.platform === 'win32' && bin === 'npm',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timeoutTimer = null;
    let killTimer = null;

    const clearTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    if (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
      const graceMs =
        typeof opts.killGraceMs === 'number' && Number.isFinite(opts.killGraceMs) && opts.killGraceMs >= 0
          ? opts.killGraceMs
          : 3_000;
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Process already exited
        }
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Process already exited
            }
          }
        }, graceMs);
        killTimer.unref?.();
      }, opts.timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      finish({
        ok: false,
        timedOut,
        bin,
        args,
        status: timedOut ? null : 1,
        durationMs: Date.now() - startedAt,
        error: timedOut ? `Command timed out after ${opts.timeoutMs}ms` : err.message,
        stdout,
        stderr,
        stdoutTail: stdout.trim().split('\n').slice(-20).join('\n'),
        stderrTail: stderr.trim().split('\n').slice(-20).join('\n'),
      });
    });
    child.once('close', (code) => {
      finish({
        ok: !timedOut && code === 0,
        timedOut,
        bin,
        args,
        status: timedOut ? null : (code ?? 1),
        durationMs: Date.now() - startedAt,
        error: timedOut ? `Command timed out after ${opts.timeoutMs}ms` : null,
        stdout,
        stderr,
        stdoutTail: stdout.trim().split('\n').slice(-20).join('\n'),
        stderrTail: stderr.trim().split('\n').slice(-20).join('\n'),
      });
    });
  });
}

/**
 * Keep desktop Stage 2 deterministic when the caller is itself running inside
 * a Leaf session. The desktop tests create their own isolated state and must
 * not inherit routing, mode, auth, or host socket variables from the parent.
 */
export function buildDesktopStage2Env(env = process.env) {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^LEAF_/i.test(key)),
  );
}

/**
 * Coordinates orphan-free Namespace VM teardown across `nsc create` (pending cidFiles),
 * concurrent `finally` + signal-handler destroys (deduplicated + retried once on non-zero exit),
 * and bounded signal cleanup waiting.
 */
export function createNscTeardownController(options = {}) {
  const runCmd = options.runCommand ?? runAsyncCommand;
  const destroyTimeoutMs = options.destroyTimeoutMs ?? NSC_TIMEOUTS_MS.destroy;
  const signalCleanupCapMs = options.signalCleanupCapMs ?? NSC_TIMEOUTS_MS.signalCleanupCap;
  const activeNscInstances = new Set();
  const pendingNscCidFiles = new Set();
  const inFlightNscDestroys = new Map();

  function registerPendingCidFile(cidFile) {
    if (cidFile) pendingNscCidFiles.add(cidFile);
  }

  function resolvePendingCidFile(cidFile, instanceId) {
    if (instanceId) {
      activeNscInstances.add(instanceId);
    }
    if (cidFile) {
      pendingNscCidFiles.delete(cidFile);
    }
  }

  function harvestPendingCidFiles() {
    const discovered = [];
    for (const cidFile of [...pendingNscCidFiles]) {
      try {
        if (fs.existsSync(cidFile)) {
          const id = fs.readFileSync(cidFile, 'utf8').trim();
          if (id) {
            activeNscInstances.add(id);
            discovered.push(id);
          }
        }
      } catch {
        // Ignore unreadable/raced cidFile
      }
    }
    return discovered;
  }

  function destroyInstance(nscBin, instanceId) {
    if (!instanceId) {
      return Promise.resolve({ ok: true, skipped: true });
    }
    const existing = inFlightNscDestroys.get(instanceId);
    if (existing) {
      return existing;
    }
    const promise = (async () => {
      let res = await runCmd(nscBin, ['destroy', '--force', instanceId], {
        timeoutMs: destroyTimeoutMs,
      });
      if (!res.ok) {
        // NB3: retry once if destroy failed
        res = await runCmd(nscBin, ['destroy', '--force', instanceId], {
          timeoutMs: destroyTimeoutMs,
        });
      }
      // Remove from active registry ONLY AFTER destroy resolves
      activeNscInstances.delete(instanceId);
      return res;
    })().finally(() => {
      inFlightNscDestroys.delete(instanceId);
    });
    inFlightNscDestroys.set(instanceId, promise);
    return promise;
  }

  async function cleanupAllOnSignal(nscBin) {
    harvestPendingCidFiles();
    const ids = new Set([...activeNscInstances, ...inFlightNscDestroys.keys()]);
    for (const id of ids) {
      void destroyInstance(nscBin, id);
    }
    const pending = [...inFlightNscDestroys.values()];
    if (pending.length === 0) return;

    let capTimer = null;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => {
          capTimer = setTimeout(resolve, signalCleanupCapMs);
          capTimer.unref?.();
        }),
      ]);
    } finally {
      if (capTimer) clearTimeout(capTimer);
    }
  }

  return {
    activeNscInstances,
    pendingNscCidFiles,
    inFlightNscDestroys,
    registerPendingCidFile,
    resolvePendingCidFile,
    harvestPendingCidFiles,
    destroyInstance,
    cleanupAllOnSignal,
  };
}

// Active remote Namespace instance teardown coordinator for guaranteed teardown on SIGINT/SIGTERM & finally.
const nscTeardown = createNscTeardownController();
let signalHandlersInstalled = false;
let activeNscBin = '/usr/local/bin/nsc';

async function destroyNscInstance(nscBin, instanceId) {
  return nscTeardown.destroyInstance(nscBin, instanceId);
}

function installNscSignalHandlers(nscBin) {
  activeNscBin = nscBin || activeNscBin;
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  let cleaningUp = false;
  const handleSignal = async (signal) => {
    if (cleaningUp) return;
    cleaningUp = true;
    await nscTeardown.cleanupAllOnSignal(activeNscBin);
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', () => void handleSignal('SIGINT'));
  process.once('SIGTERM', () => void handleSignal('SIGTERM'));
}

// Only tracked sources plus the platform-neutral Stage 1 outputs. Do not
// recurse through the checkout: ignored caches, screenshots and host Node
// binaries must never enter a remote request.
export async function packWorkspaceArchive(archivePath, cwd = REPO_ROOT) {
  const runtime = 'apps/desktop/src-tauri/resources/runtime';
  const sidecar = 'apps/desktop/src-tauri/resources/sidecar';
  const outputs = ['apps/desktop/boot', sidecar, runtime];
  const git = spawnSync('git', ['ls-files', '--cached', '-z'], { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (git.status !== 0) throw new Error(`Cannot enumerate desktop build sources: ${git.stderr || git.error}`);
  const sources = git.stdout.split('\0').filter((file) => {
    if (!file || outputs.some((dir) => file === dir || file.startsWith(dir + '/'))) return false;
    const stat = fs.lstatSync(path.join(cwd, file), { throwIfNoEntry: false });
    return stat && !stat.isDirectory();
  });
  const inputs = [...sources, ...outputs.filter((dir) => fs.existsSync(path.join(cwd, dir)))];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-desktop-inputs-'));
  try {
    const list = path.join(tmp, 'files');
    fs.writeFileSync(list, inputs.map((file) => `./${file}\0`).join(''));
    // Git Bash GNU tar treats drive letters as remote hosts. Windows ships
    // libarchive tar, which also handles lists and archives on different drives.
    const tar = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
    const res = await runAsyncCommand(
      tar,
      [
        '-czf',
        archivePath,
        `--exclude=./${runtime}/node`,
        `--exclude=./${runtime}/bin/leaf-proc`,
        `--exclude=./${runtime}/bin/leaf-proc.exe`,
        '--null',
        '-T',
        list,
      ],
      {
        cwd,
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      },
    );
    if (!res.ok) throw new Error(`Failed to pack workspace tarball: ${res.stderrTail || res.error}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function extractInstanceId(cidFile, stdoutText) {
  if (fs.existsSync(cidFile)) {
    const raw = fs.readFileSync(cidFile, 'utf8').trim();
    if (raw) return raw;
  }
  try {
    const parsed = JSON.parse(stdoutText);
    const id = parsed?.instance_id || parsed?.instanceId || parsed?.id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  } catch {
    // Fallback to empty
  }
  return null;
}

function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function isAppleDoubleOrOsJunkName(name) {
  return name.startsWith('._') || name === '.DS_Store';
}

function purgeAppleDoubleFilesSync(rootDir) {
  let removed = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (isAppleDoubleOrOsJunkName(entry.name) && (entry.isFile() || entry.isSymbolicLink())) {
        fs.rmSync(full, { force: true });
        removed += 1;
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(full);
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return removed;
}

async function inspectDirectoryBundle(rootDir) {
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (isAppleDoubleOrOsJunkName(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        files.push({ full, rel: path.relative(rootDir, full).replaceAll('\\', '/'), isSymlink: entry.isSymbolicLink() });
      }
    }
  };
  walk(rootDir);

  let totalBytes = 0;
  const composite = crypto.createHash('sha256');
  for (const item of files) {
    if (item.isSymlink) {
      const linkTarget = fs.readlinkSync(item.full);
      composite.update(`symlink:${item.rel}->${linkTarget}\n`);
    } else {
      const st = fs.statSync(item.full);
      totalBytes += st.size;
      const digest = await hashFileSha256(item.full);
      composite.update(`file:${item.rel}:${st.size}:${digest}\n`);
    }
  }
  return {
    sizeBytes: totalBytes,
    fileCount: files.length,
    sha256: composite.digest('hex'),
  };
}

/**
 * Extracts `desktop-artifacts-<platform>.tar.gz` into `platformOutDir` (preserving `.app` directory trees)
 * and writes `<platformOutDir>/manifest.json` with SHA-256 and byte sizes.
 * Fails closed if `artifactCount === 0` unless `options.allowEmpty` or `options.skipTauriBuild` is true (NB1).
 */
export async function extractPlatformArtifactsAndManifest(archivePath, platformOutDir, platformId, options = {}) {
  const allowEmpty = Boolean(options.allowEmpty ?? options.skipTauriBuild ?? false);
  assertSafeTarArchiveSync(archivePath, platformOutDir);
  fs.rmSync(platformOutDir, { recursive: true, force: true });
  fs.mkdirSync(platformOutDir, { recursive: true });

  const extractCwd = path.dirname(path.resolve(archivePath));
  const extractOutDir = path.resolve(platformOutDir);
  const relOutDir = path.relative(extractCwd, extractOutDir);
  // Avoid passing a Windows drive-letter path (C:\...) to GNU/MSYS tar -C.
  const tarOutDir = relOutDir && !path.isAbsolute(relOutDir)
    ? relOutDir.split(path.sep).join('/')
    : !relOutDir
      ? '.'
      : extractOutDir.split(path.sep).join('/');
  // libarchive can unpack AppleDouble streams before applying pathname exclusions.
  // Check the actual tar on PATH: even macOS builders may select GNU tar.
  const version = await runAsyncCommand('tar', ['--version'], { cwd: extractCwd });
  const isBsdTar = /^bsdtar\b/i.test(version.stdout.trimStart());
  const extractRes = await runAsyncCommand('tar', [
    '-xzf', path.basename(archivePath), ...(isBsdTar ? ['--no-mac-metadata'] : []),
    '--exclude=._*', '--exclude=*/._*', '--exclude=.DS_Store', '--exclude=*/.DS_Store', '-C', tarOutDir,
  ], { cwd: extractCwd, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (!extractRes.ok) {
    return {
      ok: false,
      error: `Failed to extract ${archivePath}: ${extractRes.stderrTail || extractRes.error}`,
      manifestPath: null,
      manifest: null,
    };
  }

  purgeAppleDoubleFilesSync(platformOutDir);

  const archiveStat = fs.statSync(archivePath);
  const archiveSha256 = await hashFileSha256(archivePath);
  const entries = fs
    .readdirSync(platformOutDir, { withFileTypes: true })
    .filter((entry) => entry.name !== 'manifest.json' && !isAppleDoubleOrOsJunkName(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const artifacts = [];
  for (const entry of entries) {
    const fullPath = path.join(platformOutDir, entry.name);
    // Native archives can include stale bundles or Tauri AppImage helper tools from Cargo target directories.
    if (platformId === 'windows' && !(entry.isFile() && entry.name.endsWith('-setup.exe'))) {
      fs.rmSync(fullPath, { recursive: true, force: true });
      continue;
    }
    if (
      platformId === 'linux' &&
      entry.isFile() &&
      /^(?:linuxdeploy|AppRun)(?:[-._].*)?\.AppImage$/i.test(entry.name)
    ) {
      fs.rmSync(fullPath, { force: true });
      continue;
    }
    if (entry.isDirectory()) {
      const bundleInfo = await inspectDirectoryBundle(fullPath);
      artifacts.push({
        name: entry.name,
        relativePath: entry.name,
        path: fullPath,
        kind: 'directory-bundle',
        sizeBytes: bundleInfo.sizeBytes,
        fileCount: bundleInfo.fileCount,
        sha256: bundleInfo.sha256,
      });
    } else if (entry.isFile()) {
      const st = fs.statSync(fullPath);
      const sha256 = await hashFileSha256(fullPath);
      artifacts.push({
        name: entry.name,
        relativePath: entry.name,
        path: fullPath,
        kind: 'file',
        sizeBytes: st.size,
        sha256,
      });
    }
  }

  if (!allowEmpty && platformId === 'windows' && (artifacts.length !== 1 || !artifacts[0].sizeBytes)) {
    return { ok: false, error: 'Expected exactly one nonempty Windows NSIS *-setup.exe', manifestPath: null, manifest: null };
  }

  if (!allowEmpty && platformId === 'macos') {
    const dmgs = artifacts.filter((a) => a.name.endsWith('.dmg') && !a.name.startsWith('rw.'));
    const dmg = dmgs[0];
    const expected = options.expectedArtifacts?.filter((a) => a.name.endsWith('.dmg'));
    if (dmgs.length !== 1 || dmg.kind !== 'file' || !dmg.sizeBytes ||
        (expected && (expected.length !== 1 || expected[0].name !== dmg.name ||
          expected[0].sha256 !== dmg.sha256 || expected[0].sizeBytes !== dmg.sizeBytes))) {
      return { ok: false, error: 'Expected exactly one verified, nonempty macOS .dmg', manifestPath: null, manifest: null };
    }
  }

  const removeArchiveAfterExtract = Boolean(options.removeArchiveAfterExtract);
  if (removeArchiveAfterExtract) {
    fs.rmSync(archivePath, { force: true });
  }
  const archiveRetained = !removeArchiveAfterExtract && fs.existsSync(archivePath);
  const resolvedOutDir = path.resolve(platformOutDir);
  const resolvedArchive = path.resolve(archivePath);
  const archiveField = archiveRetained
    ? (path.dirname(resolvedArchive) === path.dirname(resolvedOutDir)
        ? path.relative(resolvedOutDir, resolvedArchive).replaceAll('\\', '/')
        : resolvedArchive)
    : null;

  const time = options.buildDate ? desktopBuildTime(options.buildDate) : null;
  const manifest = {
    platform: platformId,
    ...(time ? { builtAt: time.builtAt, buildSeq: time.buildSeq } : {}),
    version: options.version ?? resolveDesktopVersion(REPO_ROOT),
    buildSha: options.buildSha ?? resolveDesktopBuildSha(REPO_ROOT),
    archive: archiveField,
    archiveName: path.basename(archivePath),
    archiveSizeBytes: archiveStat.size,
    archiveSha256,
    extractedDir: platformOutDir,
    generatedAt: new Date().toISOString(),
    artifactCount: artifacts.length,
    artifacts,
  };
  const manifestPath = path.join(platformOutDir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  if (!allowEmpty && artifacts.length === 0) {
    return {
      ok: false,
      error: `No desktop installer/bundle artifacts produced for ${platformId}`,
      manifestPath,
      manifest,
    };
  }

  return {
    ok: true,
    error: null,
    manifestPath,
    manifest,
  };
}

/**
 * Aggregates verified installer files across all completed platform targets and writes:
 *   - `<artifactsOutDir>/SHA256SUMS.txt` (standard `sha256sum -c` format: `<sha256>  <platform>/<name>`)
 *   - `<artifactsOutDir>/release-summary.json` (structured paths, sizes, SHA-256, per-platform metadata)
 *
 * When invoked for a subset of platforms (e.g. serial per-OS builds into the same artifactsOutDir),
 * preserves existing verified entries for other platforms already present in `<artifactsOutDir>/<platform>/manifest.json`
 * (or existing `SHA256SUMS.txt`) so prior platforms are never silently dropped.
 */
export function writeReleaseArtifactsSummary(artifactsOutDir, targets, meta = {}) {
  if (!artifactsOutDir || !Array.isArray(targets)) return null;
  const resolvedOutDir = path.resolve(artifactsOutDir);
  const installers = [];
  const platforms = {};
  const updatedPlatforms = new Set();

  const recordPlatform = (platformId, fileArtifacts, info) => {
    const sortedArtifacts = fileArtifacts
      .filter((entry) => entry && entry.kind === 'file' && typeof entry.name === 'string' && /^[0-9a-f]{64}$/i.test(String(entry.sha256 || '')))
      .filter((entry) => platformId !== 'windows' || entry.name.endsWith('-setup.exe'))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (sortedArtifacts.length === 0) return;

    const platformInstallers = sortedArtifacts.map((entry) => {
      const relPath = `${platformId}/${entry.name}`;
      return {
        platform: platformId,
        name: entry.name,
        relativePath: relPath,
        path: entry.path || path.join(resolvedOutDir, platformId, entry.name),
        sizeBytes: entry.sizeBytes,
        sha256: String(entry.sha256).toLowerCase(),
      };
    });

    platforms[platformId] = {
      runner: info.runner ?? null,
      version: info.version ?? null,
      buildSha: info.buildSha ?? null,
      artifactsDir: info.artifactsDir ?? path.join(resolvedOutDir, platformId),
      manifestPath: info.manifestPath ?? path.join(resolvedOutDir, platformId, 'manifest.json'),
      installerCount: platformInstallers.length,
      installers: platformInstallers,
    };

    installers.push(...platformInstallers);
  };

  for (const target of targets) {
    if (!target || !target.ok || !target.platform || !target.manifest) continue;
    const platformId = String(target.platform);
    updatedPlatforms.add(platformId);
    const fileArtifacts = Array.isArray(target.manifest.artifacts) ? target.manifest.artifacts : [];
    recordPlatform(platformId, fileArtifacts, {
      runner: target.routedRunner ?? target.runner ?? target.backend ?? meta.runner ?? null,
      version: target.manifest.version ?? meta.version ?? null,
      buildSha: target.manifest.buildSha ?? meta.buildSha ?? null,
      artifactsDir: target.artifactsDir ?? path.join(resolvedOutDir, platformId),
      manifestPath: target.manifestPath ?? path.join(resolvedOutDir, platformId, 'manifest.json'),
    });
  }

  // Merge prior platform builds already on disk so serial per-platform runs don't drop other OSes.
  let priorSummaryPlatforms = {};
  const summaryPath = path.join(resolvedOutDir, 'release-summary.json');
  try {
    if (fs.existsSync(summaryPath)) {
      const parsed = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      if (parsed && typeof parsed.platforms === 'object' && parsed.platforms && !Array.isArray(parsed.platforms)) {
        priorSummaryPlatforms = parsed.platforms;
      }
    }
  } catch {
    // Ignore malformed prior release-summary.json
  }

  const candidateExistingPlatforms = new Set(['macos', 'windows', 'linux', ...Object.keys(priorSummaryPlatforms)]);
  for (const platformId of candidateExistingPlatforms) {
    if (updatedPlatforms.has(platformId) || platforms[platformId]) continue;
    const platformDir = path.join(resolvedOutDir, platformId);
    const manifestPath = path.join(platformDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!manifest || manifest.platform !== platformId || !Array.isArray(manifest.artifacts)) continue;
      const onDiskArtifacts = manifest.artifacts.filter((entry) => {
        if (!entry || entry.kind !== 'file' || typeof entry.name !== 'string') return false;
        const candidatePath = path.join(platformDir, entry.name);
        return fs.existsSync(candidatePath);
      });
      if (onDiskArtifacts.length === 0) continue;
      recordPlatform(
        platformId,
        onDiskArtifacts.map((entry) => ({
          ...entry,
          path: path.join(platformDir, entry.name),
        })),
        {
          runner: priorSummaryPlatforms[platformId]?.runner ?? null,
          version: manifest.version ?? priorSummaryPlatforms[platformId]?.version ?? null,
          buildSha: manifest.buildSha ?? priorSummaryPlatforms[platformId]?.buildSha ?? null,
          artifactsDir: platformDir,
          manifestPath,
        },
      );
    } catch {
      // Ignore unreadable/corrupt prior platform manifest
    }
  }

  if (installers.length === 0) return null;

  installers.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const sha256SumsPath = path.join(resolvedOutDir, 'SHA256SUMS.txt');
  const sha256SumsLines = installers.map((item) => `${item.sha256}  ${item.relativePath}`);
  fs.writeFileSync(sha256SumsPath, `${sha256SumsLines.join('\n')}\n`, 'utf8');

  const releaseSummary = {
    schemaVersion: 1,
    runner: meta.runner ?? null,
    version: meta.version ?? resolveDesktopVersion(REPO_ROOT),
    buildSha: meta.buildSha ?? null,
    generatedAt: new Date().toISOString(),
    artifactsOutDir: resolvedOutDir,
    sha256SumsPath,
    summaryPath,
    installerCount: installers.length,
    installers,
    platforms,
  };
  fs.writeFileSync(summaryPath, `${JSON.stringify(releaseSummary, null, 2)}\n`, 'utf8');

  return {
    summaryPath,
    sha256SumsPath,
    releaseSummary,
  };
}

/**
 * Runs all requested Stage 3 Namespace platform targets concurrently WITHOUT short-circuiting
 * remaining platforms when one platform fails or throws.
 */
export async function runNscTargetsInParallel(platforms, runTarget) {
  const targets = await Promise.all(
    platforms.map(async (platformId) => {
      try {
        return await runTarget(platformId);
      } catch (err) {
        return {
          ok: false,
          platform: platformId,
          step: 'unexpected_error',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
  return {
    ok: targets.every((t) => Boolean(t && t.ok)),
    targets,
  };
}

async function runSingleNscRemoteTarget(nscBin, platformId, opts, sharedWorkspaceTar = null) {
  installNscSignalHandlers(nscBin);
  const remote = getRemotePaths(platformId);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-nsc-${platformId}-`));
  const cidFile = path.join(tmpDir, 'instance.cid');
  const workspaceTar = sharedWorkspaceTar ?? path.join(tmpDir, 'workspace.tar.gz');
  const localScriptPath = path.join(tmpDir, 'leaf-remote-build.sh');
  const localArtifactsTar = path.join(ARTIFACTS_OUT_DIR, `desktop-artifacts-${platformId}.tar.gz`);
  const platformArtifactsDir = path.join(ARTIFACTS_OUT_DIR, platformId);
  const sshTimeoutMs = Math.max(
    NSC_TIMEOUTS_MS.minSsh,
    parseAndValidateNscDuration(opts.nscDuration).seconds * 1000,
  );
  let instanceId = null;

  try {
    const remoteScript = buildRemoteBuildScript(platformId, opts);
    fs.writeFileSync(localScriptPath, remoteScript, { encoding: 'utf8', mode: 0o755 });
    if (!sharedWorkspaceTar) {
      await packWorkspaceArchive(workspaceTar);
    }

    const createArgs = buildNscCreateArgs(platformId, opts, cidFile);
    nscTeardown.registerPendingCidFile(cidFile);
    const createRes = await runAsyncCommand(nscBin, createArgs, { timeoutMs: NSC_TIMEOUTS_MS.create });
    instanceId = extractInstanceId(cidFile, createRes.stdout);
    nscTeardown.resolvePendingCidFile(cidFile, instanceId);
    if (!createRes.ok || !instanceId) {
      return {
        ok: false,
        platform: platformId,
        step: 'nsc_create',
        instanceId,
        status: createRes.status,
        timedOut: createRes.timedOut,
        stderrTail: createRes.stderrTail || createRes.error,
      };
    }

    const uploadRes = await runAsyncCommand(
      nscBin,
      ['instance', 'upload', instanceId, workspaceTar, remote.workspaceTar],
      { timeoutMs: NSC_TIMEOUTS_MS.upload },
    );
    if (!uploadRes.ok) {
      return {
        ok: false,
        platform: platformId,
        step: 'nsc_upload',
        instanceId,
        status: uploadRes.status,
        timedOut: uploadRes.timedOut,
        stderrTail: uploadRes.stderrTail || uploadRes.error,
      };
    }

    const uploadScriptRes = await runAsyncCommand(
      nscBin,
      ['instance', 'upload', instanceId, localScriptPath, remote.scriptPath],
      { timeoutMs: NSC_TIMEOUTS_MS.upload },
    );
    if (!uploadScriptRes.ok) {
      return {
        ok: false,
        platform: platformId,
        step: 'nsc_upload_script',
        instanceId,
        status: uploadScriptRes.status,
        timedOut: uploadScriptRes.timedOut,
        stderrTail: uploadScriptRes.stderrTail || uploadScriptRes.error,
      };
    }

    const sshRes = await runAsyncCommand(
      nscBin,
      ['ssh', '-T', instanceId, '--', 'bash', remote.scriptPath],
      { timeoutMs: sshTimeoutMs },
    );
    if (!sshRes.ok) {
      return {
        ok: false,
        platform: platformId,
        step: 'nsc_ssh_build',
        instanceId,
        status: sshRes.status,
        timedOut: sshRes.timedOut,
        stdoutTail: sshRes.stdoutTail,
        stderrTail: sshRes.stderrTail || sshRes.error,
      };
    }

    const downloadRes = await runAsyncCommand(
      nscBin,
      ['instance', 'download', instanceId, remote.artifactsTar, localArtifactsTar, '--mkdir'],
      { timeoutMs: NSC_TIMEOUTS_MS.download },
    );
    if (!downloadRes.ok) {
      return {
        ok: false,
        platform: platformId,
        step: 'nsc_download',
        instanceId,
        status: downloadRes.status,
        timedOut: downloadRes.timedOut,
        artifactsArchive: null,
        sshDurationMs: sshRes.durationMs,
        stdoutTail: sshRes.stdoutTail,
        stderrTail: downloadRes.stderrTail || downloadRes.error,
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
      instanceId,
      artifactsArchive: localArtifactsTar,
      artifactsDir: extracted.ok ? platformArtifactsDir : null,
      manifestPath: extracted.manifestPath,
      manifest: extracted.manifest,
      sshDurationMs: sshRes.durationMs,
      stdoutTail: sshRes.stdoutTail,
      stderrTail: extracted.ok ? sshRes.stderrTail : extracted.error,
    };
  } finally {
    if (!instanceId) {
      instanceId = extractInstanceId(cidFile, '');
    }
    nscTeardown.resolvePendingCidFile(cidFile, instanceId);
    if (instanceId) {
      await destroyNscInstance(nscBin, instanceId);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Waits for a child process to exit cleanly after EOF/shutdown.
 * - Checks `child.exitCode !== null || child.signalCode !== null` BEFORE waiting so an already-exited
 *   child never hangs waiting for an `'exit'` event that already fired.
 * - Resolves `{ code, signal, timedOut }`.
 * - On timeout, sends `SIGTERM` and escalates to `SIGKILL` after `killGraceMs`.
 */
export function waitForChildCleanExit(child, opts = {}) {
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0
      ? opts.timeoutMs
      : 3_000;
  const killGraceMs =
    typeof opts.killGraceMs === 'number' && Number.isFinite(opts.killGraceMs) && opts.killGraceMs >= 0
      ? opts.killGraceMs
      : 1_000;

  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      code: child.exitCode,
      signal: child.signalCode,
      timedOut: false,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let termTimer = null;
    let killTimer = null;

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code, signal, timedOut });
    };

    child.once('exit', (code, signal) => finish(code, signal));
    child.once('error', () => finish(child.exitCode ?? 1, child.signalCode ?? null));

    termTimer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode !== null || child.signalCode !== null) {
        finish(child.exitCode, child.signalCode);
        return;
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already exited
      }
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited
          }
        }
      }, killGraceMs);
      killTimer.unref?.();
    }, timeoutMs);
    termTimer.unref?.();
  });
}

/**
 * Stage 4: Live headless standalone-bundle sidecar-to-host JSON-RPC 2.0 E2E smoke test.
 * 1. Builds the self-contained bundle (`apps/desktop/src-tauri/resources/sidecar/ipc-transport.mjs`).
 * 2. Copies it into an isolated `/tmp` directory completely outside the monorepo.
 * 3. Spawns `node /tmp/.../ipc-transport.mjs`, connects over `0600` UDS / Windows Named Pipe,
 *    verifies all 8 JSON-RPC 2.0 round-trips, and asserts clean stdin-EOF exit 0.
 */
export async function runLiveSidecarJsonRpcSmoke(overrides = {}) {
  const startedAt = Date.now();
  const bundleDesktopSidecar =
    overrides.bundleDesktopSidecar ??
    (await import('../apps/desktop/scripts/bundle-sidecar.mjs')).bundleDesktopSidecar;
  const { DesktopIpcClient, resolveDesktopIpcEndpoint } = await import(
    '../apps/desktop/src/ipc-transport.ts'
  );
  const tmpRoot = overrides.tmpRoot ?? os.tmpdir();

  let isolatedRunDir = null;
  let tmpHome = null;
  let child = null;
  let client = null;
  const rpcResults = {};
  try {
    isolatedRunDir = fs.mkdtempSync(path.join(tmpRoot, 'leaf-standalone-sidecar-'));
    const authToken = crypto.randomBytes(32).toString('hex');
    const standaloneEntry = path.join(isolatedRunDir, 'ipc-transport.mjs');
    const bundleResult = await bundleDesktopSidecar(standaloneEntry);

    tmpHome = fs.mkdtempSync(path.join(tmpRoot, 'leaf-ci-smoke-'));
    const token = crypto.randomBytes(6).toString('hex');
    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\leaf-desktop-smoke-${token}`
        : resolveDesktopIpcEndpoint({
            explicit: path.join(tmpHome, `smoke-${token}.sock`),
            homeDir: tmpHome,
            role: 'sidecar',
          }).address;

    const stderrChunks = [];
    child = spawn(process.execPath, [standaloneEntry, '--socket', endpoint], {
      cwd: isolatedRunDir,
      env: {
        ...process.env,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        LEAF_DATA_DIR: path.join(tmpHome, 'data'),
        XDG_DATA_HOME: path.join(tmpHome, 'xdg'),
        LEAF_DESKTOP_SIDECAR_AUTH_TOKEN: authToken,
        LEAF_DESKTOP_SIDECAR_SOCK: endpoint,
        LEAF_DESKTOP_DISABLE_WSS: '1',
        LEAF_DESKTOP_EXIT_ON_STDIN_EOF: '1',
      },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));

    client = new DesktopIpcClient({ socketPath: endpoint, authToken, requestTimeoutMs: 5_000 });

    const deadline = Date.now() + 8_000;
    let connected = false;
    let lastConnectErr = '';
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Standalone sidecar exited prematurely (code=${child.exitCode}, signal=${child.signalCode}): ${stderrChunks.join('').trim()}`,
        );
      }
      try {
        await client.connect();
        connected = true;
        break;
      } catch (err) {
        lastConnectErr = err instanceof Error ? err.message : String(err);
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    if (!connected) {
      throw new Error(`Timed out connecting to standalone sidecar at ${endpoint}: ${lastConnectErr}`);
    }

    const ping = await client.call('sidecar.ping');
    if (!ping || ping.ok !== true) {
      throw new Error(`Unexpected sidecar.ping response: ${JSON.stringify(ping)}`);
    }
    rpcResults['sidecar.ping'] = { ok: true, nodeId: ping.nodeId, online: ping.online };

    const bridge = client.createHostBridge('tauri');
    const status = await bridge.getNodeStatus();
    rpcResults['leaf_desktop_get_node_status'] = {
      nodeId: status.nodeId,
      paused: status.paused,
      online: status.online,
    };

    const config = await bridge.getCapabilityConfig();
    if (config.nodeId !== status.nodeId || config.paused !== status.paused || config.panic.engaged !== false) {
      throw new Error('Unexpected initial node or panic state in standalone sidecar smoke');
    }
    rpcResults['leaf_desktop_get_capability_config'] = {
      nodeId: config.nodeId,
      paused: config.paused,
      panicEngaged: config.panic.engaged,
    };

    const paused = await bridge.pauseNode({ paused: true });
    if (paused.nodeId !== status.nodeId || paused.paused !== true) {
      throw new Error('leaf_desktop_pause_node did not pause the current node');
    }
    rpcResults['leaf_desktop_pause_node'] = { nodeId: paused.nodeId, paused: paused.paused };

    const panicCfg = await bridge.panicStop({ source: 'hotkey' });
    if (panicCfg.panic.engaged !== true || panicCfg.panic.source !== 'hotkey') {
      throw new Error('leaf_desktop_panic_stop did not engage panic state');
    }
    rpcResults['leaf_desktop_panic_stop'] = {
      engaged: panicCfg.panic.engaged,
      source: panicCfg.panic.source,
    };

    const closeOutcome = await client.call('sidecar.window_close_requested');
    if (!closeOutcome || closeOutcome.hidden !== true || closeOutcome.shouldExitProcess !== false) {
      throw new Error(`Unexpected window_close_requested outcome: ${JSON.stringify(closeOutcome)}`);
    }
    rpcResults['sidecar.window_close_requested'] = {
      hidden: closeOutcome.hidden,
      shouldExitProcess: closeOutcome.shouldExitProcess,
    };

    await client.close();
    child.stdin.end();
    const exitOutcome = await waitForChildCleanExit(child, {
      timeoutMs: overrides.exitTimeoutMs ?? 3_000,
      killGraceMs: overrides.killGraceMs ?? 1_000,
    });

    if (exitOutcome.timedOut || exitOutcome.signal !== null || exitOutcome.code !== 0) {
      throw new Error(
        `Standalone sidecar did not exit cleanly on stdin EOF (code=${exitOutcome.code}, signal=${exitOutcome.signal}, timedOut=${exitOutcome.timedOut})`,
      );
    }

    return {
      ok: true,
      platform: process.platform,
      standaloneBundle: true,
      bundleBytes: bundleResult.bytes,
      isolatedCwd: isolatedRunDir,
      endpointKind: process.platform === 'win32' ? 'windows-pipe' : 'unix-socket',
      durationMs: Date.now() - startedAt,
      rpcCount: Object.keys(rpcResults).length,
      rpcResults,
    };
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already exited
      }
      await waitForChildCleanExit(child, { timeoutMs: 500, killGraceMs: 500 }).catch(() => {});
    }
    if (tmpHome) {
      fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5 });
    }
    if (isolatedRunDir) {
      fs.rmSync(isolatedRunDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

function withBuildMetadata(opts, env) {
  return {
    ...opts,
    buildSha: normalizeBuildSha(opts.buildSha) || resolveDesktopBuildSha(REPO_ROOT, env),
    buildDate: opts.buildDate ?? new Date(),
  };
}

export async function runStage3DesktopBuild(platforms, opts, overrides = {}) {
  const toolUrls = {
    tauriCliLinuxUrl: TAURI_CLI_LINUX_URL,
    cargoXwinLinuxUrl: CARGO_XWIN_LINUX_URL,
  };
  const packFn = overrides.packWorkspaceArchive ?? packWorkspaceArchive;
  const runCmdFn = overrides.runAsyncCommand ?? runAsyncCommand;
  const extractFn = overrides.extractPlatformArtifactsAndManifest ?? extractPlatformArtifactsAndManifest;
  const env = overrides.env ?? process.env;
  const artifactsOutDir =
    overrides.artifactsOutDir ??
    ((typeof opts.artifactsOutDir === 'string' && opts.artifactsOutDir.trim()) ||
      (typeof env.LEAF_DESKTOP_ARTIFACTS_DIR === 'string' && env.LEAF_DESKTOP_ARTIFACTS_DIR.trim()) ||
      ARTIFACTS_OUT_DIR);
  const homeDir = overrides.homeDir ?? os.homedir();
  opts = withBuildMetadata(opts, env);
  const attachSummary = (stageResult) => {
    if (!stageResult?.ok || opts.skipTauriBuild) return stageResult;
    const summaryInfo = writeReleaseArtifactsSummary(artifactsOutDir, stageResult.targets, {
      runner: opts.runner,
      buildSha: opts.buildSha,
      version: resolveDesktopVersion(REPO_ROOT),
    });
    return summaryInfo ? { ...stageResult, ...summaryInfo } : stageResult;
  };

  if (opts.runner === 'nsc') {
    const nscBin = overrides.nscBin ?? 'nsc';
    const sharedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-nsc-stage3-'));
    const sharedWorkspaceTar = path.join(sharedTmpDir, 'workspace.tar.gz');
    try {
      await packFn(sharedWorkspaceTar);
      return attachSummary(
        await runNscTargetsInParallel(platforms, (p) =>
          runSingleNscRemoteTarget(nscBin, p, opts, sharedWorkspaceTar),
        ),
      );
    } finally {
      fs.rmSync(sharedTmpDir, { recursive: true, force: true });
    }
  }

  const sharedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-${opts.runner}-stage3-`));
  let sharedWorkspaceTar = overrides.sharedWorkspaceTar ?? null;
  const ensureWorkspaceTar = async () => {
    if (!sharedWorkspaceTar) {
      sharedWorkspaceTar = path.join(sharedTmpDir, 'workspace.tar.gz');
      await packFn(sharedWorkspaceTar);
    }
    return sharedWorkspaceTar;
  };

  try {
    if (opts.runner === 'local') {
      const containerProbe = overrides.containerProbe ?? probeLocalContainerBackend({ env });
      const resolvedByPlatform = new Map();
      let needsArchive = false;
      for (const p of platforms) {
        const nativeProbe = overrides.nativeProbes?.[p] ?? probeLocalNativeBackend(p, { env });
        const resolution = resolveLocalBackend(p, opts.localBackend ?? 'auto', {
          nativeProbe,
          containerProbe: p === 'linux' || p === 'windows' ? containerProbe : null,
        });
        resolvedByPlatform.set(p, { nativeProbe, containerProbe, resolution });
        if (resolution.ok && resolution.backend === 'container') {
          needsArchive = true;
        }
      }
      if (needsArchive) {
        await ensureWorkspaceTar();
      }
      const targets = [];
      for (const p of platforms) {
        const probeInfo = resolvedByPlatform.get(p);
        const r = await runLocalPlatformTarget(p, opts, {
          repoRoot: REPO_ROOT,
          artifactsOutDir,
          platformSpecs: PLATFORM_SPECS,
          toolUrls,
          sharedWorkspaceTar,
          packWorkspaceArchive: packFn,
          runAsyncCommand: runCmdFn,
          extractPlatformArtifactsAndManifest: extractFn,
          env,
          homeDir,
          probes: {
            nativeProbe: probeInfo.nativeProbe,
            containerProbe: probeInfo.containerProbe,
          },
        });
        targets.push(r);
      }
      const anyBlocked = targets.some((t) => Boolean(t.blocked));
      const anySandboxUsernsBlocked = targets.some((t) => Boolean(t.sandboxNestedUsernsBlocked));
      return attachSummary({
        ok: targets.every((t) => Boolean(t.ok)),
        ...(anyBlocked ? { blocked: true } : {}),
        ...(anySandboxUsernsBlocked ? { sandboxNestedUsernsBlocked: true } : {}),
        localBackend: opts.localBackend ?? 'auto',
        targets,
      });
    }

    throw new Error(`Unsupported runner in Stage 3: ${opts.runner}`);
  } finally {
    fs.rmSync(sharedTmpDir, { recursive: true, force: true });
  }
}

async function runPipeline(opts) {
  const needsNscProbe = opts.runner === 'nsc' || opts.runner === 'dry-run';
  const nscProbe = needsNscProbe ? probeNscEnvironment() : null;

  if (opts.smokeOnly) {
    const smoke = await runLiveSidecarJsonRpcSmoke();
    return {
      ok: smoke.ok,
      mode: 'smoke-only',
      platform: process.platform,
      stages: { 'stage-4-sidecar-ipc-e2e-smoke': smoke },
    };
  }

  if (opts.runner === 'dry-run') {
    const plan = buildExecutionPlan(opts, nscProbe);
    return { ok: true, mode: 'dry-run', plan };
  }

  const platforms = expandPlatforms(opts.platform);
  const results = {};

  // Pre-validate ALL nsc targets against auth & spend redline BEFORE running/provisioning anything!
  if (opts.runner === 'nsc') {
    const precheck = prevalidateNscPlatforms(platforms, nscProbe);
    if (!precheck.ok) {
      results['stage-3-tauri-native'] = {
        ok: false,
        blocked: true,
        createdInstances: [],
        blockers: precheck.blockers,
        reason: precheck.blockers.join(' | '),
        nscProbe,
      };
      return { ok: false, mode: 'nsc', nscProbe, stages: results };
    }
  }

  // Stage 1: Console + standalone sidecar bundle + dist + staged local runtime
  const stage1 = [];
  stage1.push(await runAsyncCommand('npm', ['--prefix', 'apps/desktop', 'run', 'build:sidecar']));
  if (!opts.skipDist) {
    stage1.push(
      await runAsyncCommand('npm', ['run', 'build:dist'], {
        env: { ...process.env, LEAF_REQUIRE_CTX_BUNDLE: '1' },
      }),
    );
  }
  if (!opts.skipUi) {
    stage1.push(await runAsyncCommand('npm', ['--prefix', 'apps/console', 'run', 'build']));
  }
  if (!opts.skipRuntime) {
    stage1.push(await runAsyncCommand('npm', ['--prefix', 'apps/desktop', 'run', 'stage:runtime']));
  }
  results['stage-1-ui-and-dist'] = {
    ok: stage1.every((r) => r.ok),
    commands: stage1,
  };
  if (!results['stage-1-ui-and-dist'].ok) {
    return { ok: false, mode: opts.runner, nscProbe, stages: results };
  }

  // Stage 2: @leaf/desktop Node 24 typecheck & tests
  const desktopTestDir = path.join(REPO_ROOT, 'apps', 'desktop', 'test');
  const stage2Env = buildDesktopStage2Env(process.env);
  const desktopTestFiles = fs
    .readdirSync(desktopTestDir)
    .filter((f) => f.endsWith('.test.ts'))
    .sort()
    .map((f) => path.join('apps', 'desktop', 'test', f));
  const stage2 = [
    await runAsyncCommand('npm', ['--prefix', 'apps/desktop', 'run', 'typecheck'], { env: stage2Env }),
    await runAsyncCommand(process.execPath, ['--test', ...desktopTestFiles], { env: stage2Env }),
  ];
  results['stage-2-sidecar-tests'] = {
    ok: stage2.every((r) => r.ok),
    commands: stage2,
  };
  if (!results['stage-2-sidecar-tests'].ok) {
    return { ok: false, mode: opts.runner, nscProbe, stages: results };
  }

  // Stage 3 preflight: verify staged resources are fresh & complete before packing/building
  if (!opts.skipTauriBuild) {
    try {
      results['stage-3-preflight'] = verifySharedDesktopResources({ repoRoot: REPO_ROOT });
    } catch (err) {
      results['stage-3-preflight'] = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      return { ok: false, mode: opts.runner, nscProbe, stages: results };
    }
  }

  // Stage 3: Rust / Tauri v2 verification via `nsc` or `local`
  results['stage-3-tauri-native'] = await runStage3DesktopBuild(platforms, opts, {
    nscBin: nscProbe?.bin || 'nsc',
  });
  if (!results['stage-3-tauri-native'].ok) {
    return { ok: false, mode: opts.runner, nscProbe, stages: results };
  }

  // Stage 4: Live headless standalone-bundle sidecar JSON-RPC 2.0 E2E smoke check
  const smoke = await runLiveSidecarJsonRpcSmoke();
  results['stage-4-sidecar-ipc-e2e-smoke'] = smoke;

  return { ok: smoke.ok, mode: opts.runner, nscProbe, stages: results };
}

function printUsage() {
  process.stdout.write(
    [
      'Leaf Agent Cross-Platform Desktop Remote CI Orchestrator',
      '',
      'Usage:',
      '  node scripts/ci-desktop-remote.mjs [options]',
      '',
      'Options:',
      '  --platform <linux|macos|windows|all>        Target platform(s) (default: all)',
      '  --runner <nsc|local|dry-run>                Execution runner (default: dry-run)',
      '  --local-backend <auto|container|native>     Local runner backend (default: auto)',
      '  --artifacts-out-dir <dir>                   Output directory for installers & SHA256SUMS.txt',
      '  --dry-run                                   Alias for --runner dry-run',
      '  --smoke-only                                Build a standalone sidecar in a temporary directory and test IPC',
      '  --skip-ui                                   Skip apps/console Vite build',
      '  --skip-dist                                 Skip npm run build:dist',
      '  --skip-runtime                              Skip staging apps/desktop/src-tauri/resources/runtime',
      '  --skip-tauri-build                          Run cargo check/test only (skip cargo tauri build)',
      '  --nsc-duration <duration>                   Ephemeral nsc duration, capped <= 30m (default: 15m)',
      '  --json                                      Output structured JSON report',
      '  -h, --help                                  Show this help message',
      '',
    ].join('\n'),
  );
}

if (import.meta.main) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const report = await runPipeline(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[ci-desktop-remote] mode=${report.mode} ok=${report.ok}\n${JSON.stringify(report, null, 2)}\n`,
      );
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[ci-desktop-remote] error: ${msg}\n`);
    process.exit(1);
  }
}
