import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  DesktopBuildGuardrailError,
} from '../../../packages/node/src/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..', '..');
const REMOTE_CI_SCRIPT = path.join(REPO_ROOT, 'scripts', 'ci-desktop-remote.mjs');
const LOCAL_RUNNER_MODULE = path.join(REPO_ROOT, 'scripts', 'lib', 'desktop-local-runner.mjs');

interface CiRemoteModule {
  SUPPORTED_RUNNERS: readonly string[];
  SUPPORTED_LOCAL_BACKENDS: readonly string[];
  PLATFORM_SPECS: Record<string, { systemDepsApt?: string[]; tauriBundles: string }>;
  TAURI_CLI_LINUX_URL: string;
  CARGO_XWIN_LINUX_URL: string;
  parseCliArgs: (argv: string[]) => Record<string, unknown>;
  buildExecutionPlan: (opts: Record<string, unknown>) => {
    runner: string;
    localBackend: string;
    stages: Array<{
      id: string;
      targets?: Array<{
        platform: string;
        nsc: { containerScript?: string };
        local: { containerScript?: string; localBackend: string };
      }>;
    }>;
  };
  buildContainerBuildScript: (platformId: string, opts: { skipTauriBuild?: boolean }) => string | null;
  resolveLocalCacheLayout: (env?: Record<string, string>, homeDir?: string) => {
    baseDir: string;
    cargoRegistry: string;
    cargoGit: string;
    rustup: string;
    xwinCache: string;
    targetLinux: string;
    targetWindows: string;
  };
  probeLocalNativeBackend: (
    platformId: string,
    deps?: {
      platform?: NodeJS.Platform;
      env?: Record<string, string>;
      execSync?: (bin: string, args: string[]) => { ok: boolean; status: number; stdout: string; stderr: string; error: string | null };
    },
  ) => { ok: boolean; platform: string; hostPlatform: string; missing: string[] };
  probeLocalContainerBackend: (deps?: {
    platform?: NodeJS.Platform;
    getuid?: () => number;
    env?: Record<string, string>;
    existsSync?: (p: string) => boolean;
    execSync?: (bin: string, args: string[]) => { ok: boolean; status: number; stdout: string; stderr: string; error: string | null };
  }) => {
    ok: boolean;
    blocked: boolean;
    engine: string | null;
    engineBin: string | null;
    version: string | null;
    useCgroupfs: boolean;
    sandboxNestedUsernsBlocked: boolean;
    detail: string;
    remediation: string | null;
  };
  resolveLocalBackend: (
    platformId: string,
    requestedBackend?: string,
    probes?: Record<string, unknown>,
  ) => {
    ok: boolean;
    blocked?: boolean;
    backend: string;
    sandboxNestedUsernsBlocked?: boolean;
    reason?: string;
    remediation?: string;
  };
  buildLocalContainerRunSpec: (
    platformId: string,
    opts: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => {
    engine: string;
    bin: string;
    args: string[];
    useCgroupfs: boolean;
    mounts: string[];
    image: string;
  };
  runStage3DesktopBuild: (
    platforms: string[],
    opts: Record<string, unknown>,
    overrides?: Record<string, unknown>,
  ) => Promise<{
    ok: boolean;
    blocked?: boolean;
    sandboxNestedUsernsBlocked?: boolean;
    routing?: Record<string, string>;
    targets: Array<Record<string, unknown>>;
  }>;
  extractPlatformArtifactsAndManifest: (
    archivePath: string,
    platformOutDir: string,
    platformId: string,
    options?: { allowEmpty?: boolean; skipTauriBuild?: boolean },
  ) => Promise<{ ok: boolean; error: string | null; manifestPath: string | null; manifest: unknown }>;
}

function buildRawTarBlockForTest(
  entryName: string,
  opts: { typeflag?: string; linkname?: string; content?: Buffer } = {},
): Buffer {
  const header = Buffer.alloc(512, 0);
  const content = opts.content ?? Buffer.alloc(0);
  const typeflag = opts.typeflag ?? '0';
  header.write(entryName, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${content.byteLength.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  if (opts.linkname) header.write(opts.linkname, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i]!;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const padded = Buffer.alloc(Math.ceil(content.byteLength / 512) * 512, 0);
  content.copy(padded);
  return Buffer.concat([header, padded]);
}

describe('Local 3-OS desktop packaging pipeline (--runner local)', () => {
  it('supports CLI runners/flags and shares single-source-of-truth Ubuntu 24.04 container recipes with nsc', { skip: process.platform === 'win32' && '[PLATFORM_ONLY] POSIX bash and Linux container orchestration' }, async () => {
    const mod = (await import(pathToFileURL(REMOTE_CI_SCRIPT).href)) as CiRemoteModule;
    const localMod = (await import(pathToFileURL(LOCAL_RUNNER_MODULE).href)) as {
      buildUbuntuContainerScript: (
        platformId: string,
        opts: { skipTauriBuild?: boolean; buildDate?: Date },
        specs: Record<string, unknown>,
        urls: { tauriCliLinuxUrl: string; cargoXwinLinuxUrl: string },
      ) => string | null;
      shouldUsePodmanCgroupfs: (deps?: Record<string, unknown>) => boolean;
    };

    assert.deepEqual([...mod.SUPPORTED_RUNNERS], ['nsc', 'local', 'dry-run']);
    assert.deepEqual([...mod.SUPPORTED_LOCAL_BACKENDS], ['auto', 'container', 'native']);

    const parsed = mod.parseCliArgs([
      '--runner',
      'local',
      '--platform',
      'all',
      '--local-backend',
      'container',
      '--json',
    ]);
    assert.equal(parsed.runner, 'local');
    assert.equal(parsed.localBackend, 'container');

    assert.throws(() => mod.parseCliArgs(['--local-backend', 'bogus']), /Invalid --local-backend/);
    assert.throws(() => mod.parseCliArgs(['--runner', 'bogus']), /Invalid --runner/);

    // Single source of truth: nsc containerScript === local containerScript === buildUbuntuContainerScript
    const buildDate = new Date('2026-12-31T23:59:59.999Z');
    const plan = mod.buildExecutionPlan({ ...parsed, buildDate });
    const stage3 = plan.stages.find((s) => s.id === 'stage-3-tauri-native')!;
    const byPlat = new Map(stage3.targets!.map((t) => [t.platform, t]));

    for (const plat of ['linux', 'windows'] as const) {
      const t = byPlat.get(plat)!;
      const sharedScript = localMod.buildUbuntuContainerScript(
        plat,
        { skipTauriBuild: false, buildDate },
        mod.PLATFORM_SPECS,
        {
          tauriCliLinuxUrl: mod.TAURI_CLI_LINUX_URL,
          cargoXwinLinuxUrl: mod.CARGO_XWIN_LINUX_URL,
        },
      );
      assert.ok(sharedScript);
      assert.equal(t.nsc.containerScript, sharedScript, `${plat} nsc script must match single source of truth`);
      assert.equal(t.local.containerScript, sharedScript, `${plat} local script must match single source of truth`);
      assert.equal(spawnSync('bash', ['-n'], { input: sharedScript, encoding: 'utf8' }).status, 0);
    }

    // Rootless Linux podman cgroupfs detection + persistent cache mounts
    assert.equal(
      localMod.shouldUsePodmanCgroupfs({
        platform: 'linux',
        getuid: () => 1002,
        env: {},
        existsSync: () => false,
      }),
      true,
    );
    assert.equal(
      localMod.shouldUsePodmanCgroupfs({
        platform: 'linux',
        getuid: () => 1002,
        env: { XDG_RUNTIME_DIR: '/run/user/1002' },
        existsSync: (p: string) => p === '/run/user/1002/bus',
      }),
      false,
    );

    const cacheLayout = mod.resolveLocalCacheLayout(
      { LEAF_DESKTOP_CI_CACHE_DIR: '/var/cache/custom-leaf-ci' },
      '/home/alice',
    );
    assert.equal(cacheLayout.baseDir, '/var/cache/custom-leaf-ci');
    assert.equal(cacheLayout.cargoRegistry, '/var/cache/custom-leaf-ci/cargo-registry');
    assert.equal(cacheLayout.cargoGit, '/var/cache/custom-leaf-ci/cargo-git');
    assert.equal(cacheLayout.rustup, '/var/cache/custom-leaf-ci/rustup');
    assert.equal(cacheLayout.xwinCache, '/var/cache/custom-leaf-ci/xwin-cache');
    assert.equal(cacheLayout.targetLinux, '/var/cache/custom-leaf-ci/target-linux');
    assert.equal(cacheLayout.targetWindows, '/var/cache/custom-leaf-ci/target-windows');

    const podmanSpec = mod.buildLocalContainerRunSpec('windows', {}, {
      engine: 'podman',
      engineBin: '/usr/bin/podman',
      useCgroupfs: true,
      stagingWorkspaceDir: '/tmp/stage-win',
      outDir: '/tmp/out-win',
      cacheLayout,
      env: {},
    });
    assert.equal(podmanSpec.args[0], '--cgroup-manager=cgroupfs');
    assert.equal(podmanSpec.args[1], 'run');
    assert.equal(podmanSpec.args[2], '--rm');
    assert.equal(podmanSpec.args.includes('--network=host'), false);
    assert.ok(podmanSpec.mounts.includes('/tmp/stage-win:/workspace'));
    assert.ok(podmanSpec.mounts.includes('/var/cache/custom-leaf-ci/cargo-registry:/root/.cargo/registry'));
    assert.ok(podmanSpec.mounts.includes('/var/cache/custom-leaf-ci/cargo-git:/root/.cargo/git'));
    assert.ok(podmanSpec.mounts.includes('/var/cache/custom-leaf-ci/rustup:/root/.rustup'));
    assert.ok(podmanSpec.mounts.includes('/var/cache/custom-leaf-ci/xwin-cache:/root/.cache/cargo-xwin'));
    assert.ok(podmanSpec.mounts.includes('/var/cache/custom-leaf-ci/target-windows:/workspace/apps/desktop/src-tauri/target'));
    assert.ok(podmanSpec.mounts.includes('/tmp/out-win:/out'));

    // Loopback proxy on host (e.g. HTTP_PROXY=http://127.0.0.1:18102) MUST enable --network=host
    // and forward proxy env keys by name only (no credentials/values in argv).
    const loopbackProxySpec = mod.buildLocalContainerRunSpec('linux', {}, {
      engine: 'podman',
      engineBin: '/usr/bin/podman',
      useCgroupfs: true,
      stagingWorkspaceDir: '/tmp/stage-linux',
      outDir: '/tmp/out-linux',
      cacheLayout,
      env: {
        HTTP_PROXY: 'http://user:secret@127.0.0.1:18102',
        HTTPS_PROXY: 'http://127.0.0.1:18102',
        NO_PROXY: 'localhost,127.0.0.1',
      },
    });
    assert.ok(loopbackProxySpec.args.includes('--network=host'));
    assert.ok(loopbackProxySpec.args.includes('-e'));
    assert.ok(loopbackProxySpec.args.includes('HTTP_PROXY'));
    assert.ok(loopbackProxySpec.args.includes('HTTPS_PROXY'));
    assert.ok(loopbackProxySpec.args.includes('NO_PROXY'));
    assert.equal(
      loopbackProxySpec.args.some((a) => a.includes('18102') || a.includes('secret')),
      false,
      'proxy URL values/credentials must never be embedded into container CLI argv',
    );

    // Non-loopback corporate proxy keeps default isolated container networking while forwarding env keys
    const corpProxySpec = mod.buildLocalContainerRunSpec('linux', {}, {
      engine: 'docker',
      engineBin: '/usr/bin/docker',
      useCgroupfs: false,
      stagingWorkspaceDir: '/tmp/stage-linux',
      outDir: '/tmp/out-linux',
      cacheLayout,
      env: {
        HTTPS_PROXY: 'http://proxy.corp.internal:3128',
      },
    });
    assert.equal(corpProxySpec.args.includes('--network=host'), false);
    assert.ok(corpProxySpec.args.includes('HTTPS_PROXY'));

    // Explicit safe network override works and unsafe values fail closed
    const explicitHostSpec = mod.buildLocalContainerRunSpec('linux', {}, {
      engine: 'podman',
      engineBin: '/usr/bin/podman',
      useCgroupfs: false,
      stagingWorkspaceDir: '/tmp/stage-linux',
      outDir: '/tmp/out-linux',
      cacheLayout,
      env: { LEAF_DESKTOP_CONTAINER_NETWORK: 'host' },
    });
    assert.ok(explicitHostSpec.args.includes('--network=host'));
    assert.throws(
      () =>
        mod.buildLocalContainerRunSpec('linux', {}, {
          engine: 'podman',
          engineBin: '/usr/bin/podman',
          useCgroupfs: false,
          stagingWorkspaceDir: '/tmp/stage-linux',
          outDir: '/tmp/out-linux',
          cacheLayout,
          env: { LEAF_DESKTOP_CONTAINER_NETWORK: 'host --privileged' },
        }),
      /Refusing unsafe container network mode/,
    );
  });

  it('probes auto/container/native backends accurately and reports structured nested-bwrap userns diagnostics live on host-01', async () => {
    const mod = (await import(pathToFileURL(REMOTE_CI_SCRIPT).href)) as CiRemoteModule;

    // 1. Native probe: Linux missing webkit2gtk + cargo
    const missingLinux = mod.probeLocalNativeBackend('linux', {
      platform: 'linux',
      execSync: () => ({ ok: false, status: 1, stdout: '', stderr: 'not found', error: 'ENOENT' }),
    });
    assert.equal(missingLinux.ok, false);
    assert.ok(missingLinux.missing.includes('cargo/rustc'));
    assert.ok(missingLinux.missing.some((m) => m.includes('libwebkit2gtk-4.1-dev')));

    // 2. Native probe: Windows cross-build on Linux checks cargo-xwin, clang-cl, lld-link, makensis
    const okWinNative = mod.probeLocalNativeBackend('windows', {
      platform: 'linux',
      execSync: () => ({ ok: true, status: 0, stdout: 'ok', stderr: '', error: null }),
    });
    assert.equal(okWinNative.ok, true);

    // 3. Container probe: simulated nested bwrap userns block returns structured remediation
    const blockedPodman = mod.probeLocalContainerBackend({
      platform: 'linux',
      getuid: () => 1002,
      env: {},
      existsSync: (p) => p === '/usr/bin/podman',
      execSync: (bin, args) => {
        if (bin === '/usr/bin/podman' && args[0] === '--version') {
          return { ok: true, status: 0, stdout: 'podman version 4.9.3', stderr: '', error: null };
        }
        if (bin === '/usr/bin/podman' && args.includes('unshare')) {
          return {
            ok: false,
            status: 125,
            stdout: '',
            stderr: 'ERRO[0000] running `/usr/bin/newuidmap`: write to uid_map failed: Operation not permitted',
            error: null,
          };
        }
        return { ok: false, status: 1, stdout: '', stderr: '', error: 'ENOENT' };
      },
    });
    assert.equal(blockedPodman.ok, false);
    assert.equal(blockedPodman.blocked, true);
    assert.equal(blockedPodman.engine, 'podman');
    assert.equal(blockedPodman.useCgroupfs, true);
    assert.equal(blockedPodman.sandboxNestedUsernsBlocked, true);
    assert.ok(blockedPodman.remediation && blockedPodman.remediation.includes('bwrap'));

    // Auto backend resolution propagates sandboxNestedUsernsBlocked fail-closed
    const resolvedAuto = mod.resolveLocalBackend('linux', 'auto', {
      nativeProbe: missingLinux,
      containerProbe: blockedPodman,
    });
    assert.equal(resolvedAuto.ok, false);
    assert.equal(resolvedAuto.blocked, true);
    assert.equal(resolvedAuto.sandboxNestedUsernsBlocked, true);
    assert.ok(resolvedAuto.remediation);

    // Container backend explicitly rejected for macOS
    const macContainer = mod.resolveLocalBackend('macos', 'container', {
      nativeProbe: { ok: false, platform: 'macos', hostPlatform: 'linux', missing: ['native macOS host'] },
    });
    assert.equal(macContainer.ok, false);
    assert.equal(macContainer.blocked, true);
    assert.match(macContainer.remediation ?? '', /--runner node/);

    // 4. LIVE host/sandbox container probe on current host-01 worker environment!
    const liveProbe = mod.probeLocalContainerBackend();
    assert.equal(typeof liveProbe.ok, 'boolean');
    assert.equal(typeof liveProbe.blocked, 'boolean');
    assert.equal(typeof liveProbe.sandboxNestedUsernsBlocked, 'boolean');
    if (!liveProbe.ok) {
      assert.equal(liveProbe.blocked, true);
      assert.ok(liveProbe.remediation && liveProbe.remediation.length > 10);
      if (fs.existsSync('/usr/bin/podman')) {
        assert.equal(liveProbe.engine, 'podman');
        assert.equal(typeof liveProbe.sandboxNestedUsernsBlocked, 'boolean');
      }
    }
  });

  it('extractPlatformArtifactsAndManifest rejects 2-hop symlink-chain escape, out-of-order symlink ancestor, and FIFO typeflag BEFORE tar -xzf', async () => {
    const mod = (await import(pathToFileURL(REMOTE_CI_SCRIPT).href)) as CiRemoteModule;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r2-b3-extract-'));
    try {
      const outDir = path.join(tmpRoot, 'out', 'macos');

      const twoHopTar = path.join(tmpRoot, 'two-hop.tar.gz');
      fs.writeFileSync(
        twoHopTar,
        gzipSync(
          Buffer.concat([
            buildRawTarBlockForTest('a/b/c/up', { typeflag: '2', linkname: '../../..' }),
            buildRawTarBlockForTest('a/b/c/up/esc', { typeflag: '2', linkname: '../../..' }),
            buildRawTarBlockForTest('a/b/c/up/esc/pwned.txt', { typeflag: '0', content: Buffer.from('pwned') }),
            Buffer.alloc(1024, 0),
          ]),
        ),
      );

      const outOfOrderTar = path.join(tmpRoot, 'out-of-order.tar.gz');
      fs.writeFileSync(
        outOfOrderTar,
        gzipSync(
          Buffer.concat([
            buildRawTarBlockForTest('a/link/file.txt', { typeflag: '0', content: Buffer.from('pwned') }),
            buildRawTarBlockForTest('a/link', { typeflag: '2', linkname: '..' }),
            Buffer.alloc(1024, 0),
          ]),
        ),
      );

      const fifoTar = path.join(tmpRoot, 'fifo.tar.gz');
      fs.writeFileSync(
        fifoTar,
        gzipSync(Buffer.concat([buildRawTarBlockForTest('evil-fifo', { typeflag: '6' }), Buffer.alloc(1024, 0)])),
      );

      for (const badTar of [twoHopTar, outOfOrderTar, fifoTar]) {
        await assert.rejects(
          () => mod.extractPlatformArtifactsAndManifest(badTar, outDir, 'macos'),
          (err: unknown) => err instanceof DesktopBuildGuardrailError && err.code === 'UNSAFE_WORKSPACE_ARCHIVE',
          `[R2-B3] extractPlatformArtifactsAndManifest must reject ${path.basename(badTar)}`,
        );
      }

      assert.equal(fs.existsSync(outDir), false, 'Rejected tarball must NOT create or extract into outDir');
      assert.equal(fs.existsSync(path.join(tmpRoot, 'pwned.txt')), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('desktop-local-runner native artifact packing uses pure Node traversal + cwd-relative tar (zero bash, zero POSIX find, zero drive-letter paths)', async () => {
    const localMod = (await import(pathToFileURL(LOCAL_RUNNER_MODULE).href)) as {
      collectNativeBundleArtifacts: (targetDir: string) => { files: string[]; appDirs: string[] };
      packNativeArtifactsArchive: (
        platformId: string,
        targetDir: string,
        archiveOutPath: string,
        deps: {
          runAsyncCommand: (
            bin: string,
            args: string[],
            opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
          ) => Promise<{ ok: boolean; status: number | null; stderrTail: string; error: string | null }>;
          env?: NodeJS.ProcessEnv;
        },
      ) => Promise<{ ok: boolean; error: string | null; fileCount: number; appDirCount: number }>;
    };

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3655-native-pack-'));
    try {
      const targetDir = path.join(tmpRoot, 'target');
      fs.mkdirSync(path.join(targetDir, 'release', 'bundle', 'nsis'), { recursive: true });
      fs.mkdirSync(path.join(targetDir, 'release', 'bundle', 'msi'), { recursive: true });
      fs.mkdirSync(path.join(targetDir, 'release', 'bundle', 'dmg'), { recursive: true });
      fs.mkdirSync(path.join(targetDir, 'release', 'bundle', 'appimage', 'Leaf Agent.AppDir'), { recursive: true });
      fs.mkdirSync(path.join(targetDir, 'release', 'bundle', 'tools'), { recursive: true });
      fs.mkdirSync(path.join(targetDir, 'release', 'bundle', 'macos', 'Leaf Agent.app', 'Contents', 'MacOS'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(targetDir, 'release', 'deps'), { recursive: true });

      fs.writeFileSync(path.join(targetDir, 'release', 'bundle', 'nsis', 'Leaf Agent_0.1.0_x64-setup.exe'), 'nsis-bytes');
      fs.writeFileSync(path.join(targetDir, 'release', 'bundle', 'msi', 'Leaf Agent_0.1.0_x64.msi'), 'msi-bytes');
      fs.writeFileSync(path.join(targetDir, 'release', 'bundle', 'dmg', 'rw.12345.Leaf Agent.dmg'), 'temp-dmg-ignored');
      fs.writeFileSync(path.join(targetDir, 'release', 'bundle', 'dmg', 'Leaf Agent_0.1.0_aarch64.dmg'), 'final-dmg');
      fs.writeFileSync(
        path.join(targetDir, 'release', 'bundle', 'appimage', 'linuxdeploy-07333c6-x86_64.AppImage'),
        'tauri-helper-ignored',
      );
      fs.writeFileSync(
        path.join(targetDir, 'release', 'bundle', 'appimage', 'linuxdeploy-plugin-appimage.AppImage'),
        'tauri-plugin-ignored',
      );
      fs.writeFileSync(
        path.join(targetDir, 'release', 'bundle', 'appimage', 'Leaf Agent.AppDir', 'nested.AppImage'),
        'appdir-ignored',
      );
      fs.writeFileSync(
        path.join(targetDir, 'release', 'bundle', 'tools', 'AppRun-x86_64.AppImage'),
        'tools-ignored',
      );
      fs.writeFileSync(
        path.join(targetDir, 'release', 'bundle', 'macos', 'Leaf Agent.app', 'Contents', 'MacOS', 'leaf-desktop'),
        'mac-bin',
      );
      fs.writeFileSync(path.join(targetDir, 'release', 'deps', 'unrelated.exe'), 'non-bundle-ignored');

      const collected = localMod.collectNativeBundleArtifacts(targetDir);
      assert.deepEqual(
        collected.files.map((f) => path.basename(f)).sort(),
        ['Leaf Agent_0.1.0_aarch64.dmg', 'Leaf Agent_0.1.0_x64-setup.exe', 'Leaf Agent_0.1.0_x64.msi'],
      );
      assert.deepEqual(
        collected.appDirs.map((d) => path.basename(d)),
        ['Leaf Agent.app'],
      );

      const archiveOutPath = path.join(tmpRoot, 'out', 'desktop-artifacts-windows.tar.gz');
      const invokedCalls: Array<{ bin: string; args: string[]; cwd?: string }> = [];
      const packRes = await localMod.packNativeArtifactsArchive('windows', targetDir, archiveOutPath, {
        runAsyncCommand: async (bin, args, opts) => {
          invokedCalls.push({ bin, args, cwd: opts?.cwd });
          const r = spawnSync(bin, args, { cwd: opts?.cwd, encoding: 'utf8' });
          return {
            ok: r.status === 0 && !r.error,
            status: r.status,
            stderrTail: r.stderr || '',
            error: r.error ? r.error.message : null,
          };
        },
      });

      assert.equal(packRes.ok, true, `pack failed: ${packRes.error}`);
      assert.equal(packRes.fileCount, 3);
      assert.equal(packRes.appDirCount, 1);
      assert.equal(invokedCalls.length, 1);
      assert.equal(invokedCalls[0]?.bin, 'tar', 'must invoke tar directly without bash or find');
      for (const arg of invokedCalls[0]!.args) {
        assert.equal(path.isAbsolute(arg), false, `tar arg "${arg}" must be cwd-relative (no absolute or C: drive path)`);
        assert.equal(arg.includes(':'), false, `tar arg "${arg}" must not contain drive-letter colons`);
      }

      // Extract and verify contents
      const verifyDir = path.join(tmpRoot, 'verify');
      fs.mkdirSync(verifyDir, { recursive: true });
      assert.equal(spawnSync('tar', ['-xzf', 'out/desktop-artifacts-windows.tar.gz', '-C', 'verify'], { cwd: tmpRoot }).status, 0);
      const entries = fs.readdirSync(verifyDir).sort();
      assert.deepEqual(entries, [
        'Leaf Agent.app',
        'Leaf Agent_0.1.0_aarch64.dmg',
        'Leaf Agent_0.1.0_x64-setup.exe',
        'Leaf Agent_0.1.0_x64.msi',
      ]);
      assert.equal(
        fs.readFileSync(path.join(verifyDir, 'Leaf Agent.app', 'Contents', 'MacOS', 'leaf-desktop'), 'utf8'),
        'mac-bin',
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('configures POSIX-sh Linux .deb maintainer scripts in tauri.conf.json to gracefully stop running /usr/bin/leaf-desktop', () => {
    const srcTauriDir = path.join(REPO_ROOT, 'apps', 'desktop', 'src-tauri');
    const tauriConfPath = path.join(srcTauriDir, 'tauri.conf.json');
    const conf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8')) as {
      bundle?: {
        linux?: {
          deb?: {
            preInstallScript?: string;
            postInstallScript?: string;
            preRemoveScript?: string;
          };
        };
      };
    };

    const deb = conf.bundle?.linux?.deb;
    assert.ok(deb, 'tauri.conf.json must define bundle.linux.deb');
    const configuredScripts = [
      ['preInstallScript', deb.preInstallScript],
      ['postInstallScript', deb.postInstallScript],
      ['preRemoveScript', deb.preRemoveScript],
    ] as const;

    for (const [key, relPath] of configuredScripts) {
      assert.equal(typeof relPath, 'string', `bundle.linux.deb.${key} must be configured`);
      assert.ok(relPath && relPath.length > 0, `bundle.linux.deb.${key} must be non-empty`);
    }

    const uniqueScriptPaths = [...new Set(configuredScripts.map(([, relPath]) => path.resolve(srcTauriDir, relPath!)))];
    for (const scriptPath of uniqueScriptPaths) {
      assert.equal(fs.existsSync(scriptPath), true, `Configured .deb script must exist on disk: ${scriptPath}`);
      const content = fs.readFileSync(scriptPath, 'utf8');
      assert.ok(content.startsWith('#!/bin/sh\n'), `${path.basename(scriptPath)} must use #!/bin/sh POSIX shebang`);
      assert.ok(content.includes('/usr/bin/leaf-desktop'), `${path.basename(scriptPath)} must target /usr/bin/leaf-desktop`);
      assert.ok(
        content.includes('/usr/bin/leaf-desktop (deleted)'),
        `${path.basename(scriptPath)} must also match unlinked /usr/bin/leaf-desktop (deleted) processes`,
      );
      assert.ok(content.includes('kill -TERM'), `${path.basename(scriptPath)} must signal graceful SIGTERM`);
      assert.ok(content.includes('kill -USR1'), `${path.basename(scriptPath)} must prefer active-task-aware SIGUSR1 on upgrade configure`);
      assert.equal(/pkill\s+-f\b/.test(content), false, `${path.basename(scriptPath)} must never use broad pkill -f`);

      if (process.platform !== 'win32') {
        const syntax = spawnSync('/bin/sh', ['-n', scriptPath], { encoding: 'utf8' });
        assert.equal(syntax.status, 0, `sh -n failed for ${scriptPath}: ${syntax.stderr}`);

        // Spawn an unrelated process and ensure running the script across dpkg lifecycle phases
        // exits 0 cleanly (including with an empty PATH where pkill/pgrep are unavailable) without killing it.
        const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        try {
          for (const arg of [[], ['upgrade'], ['configure'], ['remove'], ['abort-upgrade']]) {
            const run = spawnSync('/bin/sh', [scriptPath, ...arg], { encoding: 'utf8' });
            assert.equal(run.status, 0, `${scriptPath} ${arg.join(' ')} must exit 0: ${run.stderr}`);
          }
          const noPathRun = spawnSync('/bin/sh', [scriptPath, 'upgrade'], {
            env: { PATH: '' },
            encoding: 'utf8',
          });
          assert.equal(noPathRun.status, 0, `${scriptPath} must exit 0 when PATH is empty: ${noPathRun.stderr}`);
          assert.equal(unrelated.exitCode, null, 'unrelated process must remain alive');
          assert.doesNotThrow(() => process.kill(unrelated.pid!, 0), 'unrelated process PID must still exist');
        } finally {
          unrelated.kill('SIGKILL');
        }
      }
    }
  });
});
