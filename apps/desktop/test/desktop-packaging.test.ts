import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  buildContainerBuildScript,
  buildImmutableInstallerFilename,
  buildLinuxMonotonicVersion,
  buildMacosBundleVersion,
  buildRemoteBuildScript,
  buildTauriBuildConfigOverride,
  cleanStaleNativeBundleDirs,
  extractPlatformArtifactsAndManifest,
  formatUtcBuildStamp,
  resolveDesktopBuildSha,
} from '../../../scripts/ci-desktop-remote.mjs';
import { checkDesktopUpdate } from '../../../packages/gateway/src/routes/desktop-update.ts';
import {
  DESKTOP_RUNTIME_PACKAGES,
  pruneStagedRuntime,
  stageLocalRuntime,
  verifySharedDesktopResources,
} from '../scripts/stage-local-runtime.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
const SRC_TAURI_DIR = path.join(DESKTOP_ROOT, 'src-tauri');

describe('Desktop packaging: Unix signal teardown, PID orphan guard, runtime slimming, AppleDouble/manifest/deb, Build SHA', () => {
  it('declares Cargo.toml signal feature/metadata and build.rs compile-time LEAF_DESKTOP_BUILD_SHA plumbing', () => {
    const cargoToml = fs.readFileSync(path.join(SRC_TAURI_DIR, 'Cargo.toml'), 'utf8');
    assert.match(cargoToml, /tokio\s*=\s*\{[^}]*"signal"/, 'Cargo.toml must enable tokio "signal" feature');
    assert.equal(
      cargoToml.includes('Tauri v2 desktop host'),
      false,
      'Cargo.toml description must not expose internal "Tauri v2 desktop host" jargon',
    );
    assert.match(cargoToml, /^authors\s*=\s*\[/m, 'Cargo.toml must declare authors for .deb Maintainer');

    const buildRs = fs.readFileSync(path.join(SRC_TAURI_DIR, 'build.rs'), 'utf8');
    assert.ok(buildRs.includes('cargo:rustc-env=LEAF_DESKTOP_BUILD_SHA='));
    assert.ok(buildRs.includes('cargo:rerun-if-env-changed=LEAF_DESKTOP_BUILD_SHA'));
  });

  it('injects compile-time LEAF_DESKTOP_BUILT_AT and LEAF_DESKTOP_BUILD_SEQ in build.rs and forwards them to local-inline gateway to block same-version downgrades on all 3 platforms', async () => {
    const buildRs = fs.readFileSync(path.join(SRC_TAURI_DIR, 'build.rs'), 'utf8');
    assert.ok(buildRs.includes('cargo:rustc-env=LEAF_DESKTOP_BUILT_AT='));
    assert.ok(buildRs.includes('cargo:rerun-if-env-changed=LEAF_DESKTOP_BUILT_AT'));
    assert.ok(buildRs.includes('cargo:rustc-env=LEAF_DESKTOP_BUILD_SEQ='));
    assert.ok(buildRs.includes('cargo:rerun-if-env-changed=LEAF_DESKTOP_BUILD_SEQ'));
    assert.ok(buildRs.includes('std::env::var("LEAF_DESKTOP_BUILT_AT")'));
    assert.ok(buildRs.includes('std::env::var("LEAF_DESKTOP_BUILD_SEQ")'));

    const localRuntimeRs = fs.readFileSync(path.join(SRC_TAURI_DIR, 'src', 'local_runtime.rs'), 'utf8');
    assert.ok(localRuntimeRs.includes('option_env!("LEAF_DESKTOP_BUILT_AT")'));
    assert.ok(localRuntimeRs.includes('option_env!("LEAF_DESKTOP_BUILD_SEQ")'));
    assert.ok(localRuntimeRs.includes('.env("LEAF_DESKTOP_BUILT_AT", DESKTOP_BUILT_AT)'));
    assert.ok(localRuntimeRs.includes('.env("LEAF_DESKTOP_BUILD_SEQ", DESKTOP_BUILD_SEQ)'));

    // Verify end-to-end with checkDesktopUpdate using the exact env shape injected by local_runtime.rs:
    // newer same-version local build on macOS/Windows/Linux must NOT be prompted to downgrade to older latest.json packages.
    const olderManifest = {
      version: '0.1.2',
      buildSha: null,
      publishedAt: '2026-12-19T10:00:00.000Z',
      downloadUrl: 'https://github.com/jailbreak07/leaf-agent/releases/latest',
      platforms: {
        'macos-arm64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-8f41517f-macos-arm64.dmg',
          buildSha: '8f41517f',
          builtAt: '2026-12-18T10:00:00.000Z',
        },
        'windows-x64': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-windows-x64-setup.exe',
          buildSha: '69078505',
          builtAt: '2026-12-19T10:00:00.000Z',
        },
        'linux-x64-appimage': {
          url: 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/Leaf-Agent-0.1.2-69078505-linux-x64.AppImage',
          buildSha: '69078505',
          builtAt: '2026-12-19T10:00:00.000Z',
        },
      },
    };
    const injectedEnv = {
      LEAF_APP_VERSION: '0.1.2',
      LEAF_DESKTOP_BUILD_SHA: '9796b76d',
      LEAF_DESKTOP_BUILT_AT: '2026-12-20T21:51:48Z',
      LEAF_DESKTOP_BUILD_SEQ: '202612202151',
      LEAF_BUILD_ID: '0.1.2+9796b76d',
    };
    const fakeStore = {} as never;
    const mkCtx = () =>
      ({
        store: fakeStore,
        config: { buildId: injectedEnv.LEAF_BUILD_ID },
        env: injectedEnv,
        fetchImpl: async () => Response.json(olderManifest),
      }) as never;

    for (const target of [
      { platform: 'darwin' as const, arch: 'arm64' },
      { platform: 'win32' as const, arch: 'x64' },
      { platform: 'linux' as const, arch: 'x64' },
    ]) {
      const result = await checkDesktopUpdate(mkCtx(), { force: true, ...target });
      assert.equal(
        result.status,
        'up_to_date',
        `${target.platform}/${target.arch}: newer build must not prompt downgrade`,
      );
      assert.equal(result.updateAvailable, false);
    }
  });

  it('rejects a missing or empty packaged boot page before checking runtime binaries', t => {
    const desktopRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-boot-'));
    t.after(() => fs.rmSync(desktopRoot, { recursive: true, force: true }));
    const verify = () => verifySharedDesktopResources({ desktopRoot });
    assert.throws(verify, /missing boot page/);
    fs.mkdirSync(path.join(desktopRoot, 'boot'));
    fs.writeFileSync(path.join(desktopRoot, 'boot', 'index.html'), '');
    assert.throws(verify, /missing boot page/);
  });

  it('configures user-facing .deb metadata in tauri.conf.json without distro nodejs Depends/Recommends and documents Node.js 24+ install sources', () => {
    const conf = JSON.parse(
      fs.readFileSync(path.join(SRC_TAURI_DIR, 'tauri.conf.json'), 'utf8'),
    ) as {
      bundle: {
        publisher?: string;
        homepage?: string;
        category?: string;
        shortDescription?: string;
        longDescription?: string;
        linux?: {
          deb?: {
            section?: string;
            depends?: string[];
            recommends?: string[];
          };
        };
      };
    };

    assert.equal(conf.bundle.publisher, 'Leaf Agent');
    assert.equal(conf.bundle.homepage, 'https://leafagent.app');
    assert.equal(conf.bundle.category, 'DeveloperTool');
    assert.ok(conf.bundle.shortDescription && conf.bundle.shortDescription.length > 10);
    assert.ok(conf.bundle.longDescription && conf.bundle.longDescription.includes('Node.js 24+'));
    assert.ok(conf.bundle.longDescription && conf.bundle.longDescription.includes('NodeSource'));
    assert.ok(
      conf.bundle.longDescription && /distro apt nodejs/i.test(conf.bundle.longDescription),
      'longDescription must warn that distro apt nodejs packages are too old',
    );
    assert.equal(JSON.stringify(conf).includes('Tauri v2 desktop host'), false);
    assert.equal(
      conf.bundle.linux?.deb?.recommends?.some((r) => r.includes('nodejs')) ?? false,
      false,
      '.deb must not recommend distro nodejs (< 24 on Ubuntu/Debian)',
    );
    assert.equal(
      conf.bundle.linux?.deb?.depends?.some((d) => d.includes('nodejs')) ?? false,
      false,
      '.deb must not hard-depend on nodejs so nvm/fnm/volta Ubuntu users are never blocked',
    );
  });

  it('excludes AppleDouble ._* / .DS_Store across build scripts, manifest extraction, and Mac artifact inspection, and fixes manifest.archive', async () => {
    const macScript = buildRemoteBuildScript('macos', { skipTauriBuild: false, buildSha: 'a73cf4cb' });
    const linuxScript = buildContainerBuildScript('linux', { skipTauriBuild: false, buildSha: 'a73cf4cb' })!;
    const winScript = buildContainerBuildScript('windows', { skipTauriBuild: false, buildSha: 'a73cf4cb' })!;

    for (const [label, script] of [
      ['macos-nsc', macScript],
      ['linux-container', linuxScript],
      ['windows-container', winScript],
    ] as const) {
      assert.equal(spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' }).status, 0, `${label} syntax error`);
      assert.ok(script.includes('COPYFILE_DISABLE=1'), `${label} must export COPYFILE_DISABLE=1`);
      assert.ok(
        script.includes('rm -f resources/runtime/.gitignore resources/runtime/.gitkeep resources/sidecar/.gitkeep'),
        `${label} must strip git placeholder files before cargo tauri build`,
      );
    }
    assert.ok(macScript.includes('find "$APP_BUNDLE" \\( -name "._*"'));
    assert.ok(macScript.includes('LEAF_DESKTOP_BUILD_SHA="a73cf4cb"'));
    assert.ok(linuxScript.includes('LEAF_DESKTOP_BUILD_SHA="a73cf4cb"'));
    assert.ok(winScript.includes('LEAF_DESKTOP_BUILD_SHA="a73cf4cb"'));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-appledouble-test-'));
    try {
      const stageDir = path.join(tmp, 'stage');
      fs.mkdirSync(path.join(stageDir, 'Leaf Agent.app', 'Contents', 'MacOS'), { recursive: true });
      fs.writeFileSync(path.join(stageDir, 'Leaf Agent.app', 'Contents', 'MacOS', 'leaf-desktop'), 'bin');
      fs.writeFileSync(path.join(stageDir, 'Leaf Agent.app', 'Contents', '._Info.plist'), 'appledouble');
      fs.writeFileSync(path.join(stageDir, 'Leaf Agent_0.1.1_aarch64.dmg'), 'dmg-bytes');
      fs.writeFileSync(path.join(stageDir, '._Leaf Agent_0.1.1_aarch64.dmg'), 'appledouble-120b');
      fs.writeFileSync(path.join(stageDir, '.DS_Store'), 'ds-store');

      const archivePath = path.join(tmp, 'desktop-artifacts-macos.tar.gz');
      assert.equal(spawnSync('tar', ['-czf', path.basename(archivePath), '-C', 'stage', '.'], { cwd: tmp }).status, 0);

      // Retained sibling archive -> portable relative archive path, zero AppleDouble files
      const outRetained = path.join(tmp, 'macos');
      const resRetained = await extractPlatformArtifactsAndManifest(archivePath, outRetained, 'macos', {
        version: '0.1.1',
        buildSha: 'a73cf4cb',
      });
      assert.equal(resRetained.ok, true, resRetained.error ?? undefined);
      assert.equal(fs.existsSync(path.join(outRetained, '._Leaf Agent_0.1.1_aarch64.dmg')), false);
      assert.equal(fs.existsSync(path.join(outRetained, '.DS_Store')), false);
      assert.equal(fs.existsSync(path.join(outRetained, 'Leaf Agent.app', 'Contents', '._Info.plist')), false);
      assert.deepEqual(
        resRetained.manifest?.artifacts.map((a) => a.name).sort(),
        ['Leaf Agent.app', 'Leaf Agent_0.1.1_aarch64.dmg'],
      );
      assert.equal(resRetained.manifest?.archive, '../desktop-artifacts-macos.tar.gz');
      assert.equal(
        fs.existsSync(path.resolve(outRetained, resRetained.manifest!.archive!)),
        true,
        'manifest.archive relative path must resolve to an existing file',
      );
      assert.equal(resRetained.manifest?.version, '0.1.1');
      assert.equal(resRetained.manifest?.buildSha, 'a73cf4cb');

      // Removed archive -> manifest.archive is null (never a broken path!)
      const outRemoved = path.join(tmp, 'macos-no-archive');
      const resRemoved = await extractPlatformArtifactsAndManifest(archivePath, outRemoved, 'macos', {
        removeArchiveAfterExtract: true,
      });
      assert.equal(resRemoved.ok, true, resRemoved.error ?? undefined);
      assert.equal(fs.existsSync(archivePath), false);
      assert.equal(resRemoved.manifest?.archive, null);
      assert.equal(resRemoved.manifest?.archiveName, 'desktop-artifacts-macos.tar.gz');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stages only allowlisted packages with discoverable Feishu, pre-built dist/_chunks and ctx-bundle, excluding git/AppleDouble junk', () => {
    assert.ok(DESKTOP_RUNTIME_PACKAGES.includes('adapter-feishu'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-slim-runtime-'));
    try {
      const stagedDir = path.join(tmp, 'runtime');
      const res = stageLocalRuntime(stagedDir);
      assert.equal(res.packageCount, DESKTOP_RUNTIME_PACKAGES.length);
      const packages = path.join(stagedDir, 'packages');
      assert.deepEqual(fs.readdirSync(packages).sort(), [...DESKTOP_RUNTIME_PACKAGES].sort());
      const adapter = path.join(packages, 'adapter-feishu');
      assert.deepEqual(fs.readdirSync(adapter).sort(), ['dist', 'leaf-plugin.json', 'package.json']);
      assert.deepEqual(fs.readdirSync(path.join(adapter, 'dist')), ['index.js']);
      const pkg = JSON.parse(fs.readFileSync(path.join(adapter, 'package.json'), 'utf8'));
      assert.equal(pkg.name, '@leaf/adapter-feishu');
      for (const dep of Object.keys(pkg.dependencies)) {
        assert.match(dep, /^@leaf\//);
        const manifest = path.join(packages, dep.slice('@leaf/'.length), 'package.json');
        assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).name, dep);
      }

      // Exercise the packaged Gateway's discovery and shared chunks without starting a bot.
      const discovery = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { loadConfiguredPlugins } from './packages/gateway/dist/index.js';
        const mounted = [];
        const host = {
          hasPlugin: () => false,
          mount: plugin => mounted.push(plugin.manifest.id),
          recordLoadFailure: (_, error) => { throw error; },
        };
        await loadConfiguredPlugins(host, { env: {} });
        assert.deepEqual(mounted, []);
        await loadConfiguredPlugins(host, { env: { LEAF_FEISHU_APP_ID: 'cli_test' } });
        assert.deepEqual(mounted, ['feishu']);
      `], { cwd: stagedDir, encoding: 'utf8', env: { ...process.env, LEAF_RUNTIME_ROOT: stagedDir } });
      assert.equal(discovery.status, 0, discovery.stderr);
      assert.equal(
        fs.existsSync(path.join(stagedDir, 'packages', 'cli', 'dist', 'ctx', 'index.js')),
        true,
        'staged runtime must include shared-chunk cli/dist/ctx/index.js',
      );
      assert.equal(
        fs.existsSync(path.join(stagedDir, 'packages', 'cli', 'dist', 'index.js')),
        true,
        'staged runtime must include shared-chunk cli/dist/index.js for sidecar remote turns',
      );
      assert.equal(
        fs.existsSync(path.join(stagedDir, 'packages', 'cli', 'dist', 'ctx-bundle', 'index.js')),
        true,
        'staged runtime must preserve pre-built cli/dist/ctx-bundle/index.js from build:dist',
      );
      assert.equal(
        fs.existsSync(path.join(stagedDir, 'packages', 'cli', 'dist', '_chunks')),
        true,
        'staged runtime must preserve pre-built cli/dist/_chunks from build:dist',
      );
      assert.equal(fs.existsSync(path.join(stagedDir, '.gitignore')), false);
      assert.equal(fs.existsSync(path.join(stagedDir, '.gitkeep')), false);

      // bin/ctx works cleanly inside the staged runtime using pre-built dist outputs
      const [command, ...args] = process.platform === 'win32'
        ? [process.execPath, path.join(stagedDir, 'bin', 'ctx.mjs'), '--help']
        : [path.join(stagedDir, 'bin', 'ctx'), '--help'];
      const ctxRes = spawnSync(command!, args, {
        encoding: 'utf8',
        env: { ...process.env, LEAF_NODE_BIN: process.execPath },
      });
      assert.equal(ctxRes.status, 0, `staged bin/ctx --help failed: ${ctxRes.error ?? ctxRes.stderr}`);
      assert.match(ctxRes.stdout, /Usage:/i);

      // Verify pruneStagedRuntime strips ._* / .DS_Store / .gitignore / .gitkeep while keeping bundled ctx entry
      const dirty = path.join(tmp, 'dirty');
      fs.mkdirSync(path.join(dirty, 'packages', 'cli', 'dist', 'ctx'), { recursive: true });
      fs.writeFileSync(path.join(dirty, 'packages', 'cli', 'dist', 'ctx', 'index.js'), 'bundle');
      fs.writeFileSync(path.join(dirty, '.gitignore'), '*\n');
      fs.writeFileSync(path.join(dirty, '.gitkeep'), '');
      fs.writeFileSync(path.join(dirty, '._junk'), 'x');
      fs.writeFileSync(path.join(dirty, '.DS_Store'), 'x');
      pruneStagedRuntime(dirty);
      assert.equal(
        fs.existsSync(path.join(dirty, 'packages', 'cli', 'dist', 'ctx', 'index.js')),
        true,
        'pruneStagedRuntime must preserve bundled cli/dist/ctx/index.js',
      );
      for (const rel of ['.gitignore', '.gitkeep', '._junk', '.DS_Store']) {
        assert.equal(fs.existsSync(path.join(dirty, rel)), false, `Expected ${rel} to be pruned`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('uses immutable installer names and documents bundled launchers and hotkeys', () => {
    assert.match(resolveDesktopBuildSha(REPO_ROOT), /^[0-9a-f]{4,12}$|^dev$/);
    assert.equal(
      buildImmutableInstallerFilename('macos-arm64', '0.1.1', 'a73cf4cb'),
      'Leaf-Agent-0.1.1-a73cf4cb-macos-arm64.dmg',
    );
    assert.equal(
      buildImmutableInstallerFilename('windows-x64', '0.1.1', 'a73cf4cb'),
      'Leaf-Agent-0.1.1-a73cf4cb-windows-x64-setup.exe',
    );
    assert.equal(
      buildImmutableInstallerFilename('linux-x64-appimage', '0.1.1', 'a73cf4cb'),
      'Leaf-Agent-0.1.1-a73cf4cb-linux-x64.AppImage',
    );
    assert.equal(
      buildImmutableInstallerFilename('linux-x64-deb', '0.1.1', 'a73cf4cb'),
      'Leaf-Agent-0.1.1-a73cf4cb-linux-x64.deb',
    );

    const installSkill = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'install-skill.md'), 'utf8');
    const trayRs = fs.readFileSync(path.join(SRC_TAURI_DIR, 'src', 'tray_and_hotkeys.rs'), 'utf8');
    assert.ok(trayRs.includes('pub const EMERGENCY_STOP_SHORTCUT_LABEL: &str = "Ctrl+Alt+Shift+Escape";'));

    for (const term of ['--appimage-extract', 'setup scan-work', 'SSH 私钥', 'leaf status', 'leaf stop', 'leaf uninstall --apply']) {
      assert.ok(installSkill.includes(term), term);
    }
    for (const root of ['/usr/lib/Leaf Agent/resources/runtime', './squashfs-root/usr/lib/Leaf Agent/resources/runtime']) {
      assert.ok(installSkill.includes(`"${root}/node/bin/node" "${root}/bin/leaf.mjs"`));
    }
    assert.ok(installSkill.includes(String.raw`& "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\node\node.exe" "$env:LOCALAPPDATA\Leaf Agent\resources\runtime\bin\leaf.mjs"`));
    assert.ok(installSkill.includes('full_access'));

    // docs/install-skill.md must never expose raw <version>-<shortSha> placeholders or maintainer notes
    for (const forbidden of [
      '<version>',
      '<shortSha>',
      '防 CDN 缓存撞 SHA',
      'agy login',
      'claude login',
      '@cognition/devin',
    ]) {
      assert.equal(installSkill.includes(forbidden), false, `docs/install-skill.md must not expose "${forbidden}"`);
    }
    assert.ok(installSkill.includes('agy acp --login'), 'docs/install-skill.md must document agy acp --login');
    assert.ok(installSkill.includes('claude auth login'), 'docs/install-skill.md must document claude auth login');
    assert.ok(installSkill.includes('SHA256SUMS.txt'));
    for (const key of ['Ctrl+Alt+Shift+Escape', 'Cmd+Shift+Escape', 'Ctrl+Shift+Escape']) {
      assert.ok(installSkill.includes(key), key);
    }
    assert.ok(installSkill.includes('仍要打开'));
    assert.ok(installSkill.includes('xattr -cr'));
    assert.doesNotMatch(installSkill, /Windows \/ Linux 为 `Ctrl\+Shift\+Esc`|不需要敲命令行|主聊(?!天)/);
    for (const jargon of ['冷起审阅员', '全新冷起的审阅员', '开待拍板单', '开单叫你拍板', '自动核对', '细节与合约']) {
      assert.equal(installSkill.includes(jargon), false, jargon);
    }
  });

  it('emits monotonic Linux +YYYYMMDDHHMM.<shortSha> version, numeric macOS CFBundleVersion, pure Windows X.Y.Z, and discovers +metadata .deb artifacts', () => {
    const fixedDate = new Date('2026-12-18T05:00:00Z');
    const laterDate = new Date('2026-12-18T05:01:00Z');
    const linuxVer = buildLinuxMonotonicVersion('0.1.1', 'abc12345', fixedDate);
    const laterLinuxVer = buildLinuxMonotonicVersion('0.1.1', '00000001', laterDate);
    assert.equal(linuxVer, '0.1.1+202612180500.abc12345');
    assert.equal(laterLinuxVer, '0.1.1+202612180501.00000001');
    assert.match(linuxVer, /^\d+\.\d+\.\d+\+\d{12}\.[0-9a-z-]+$/);

    const macBundleVer = buildMacosBundleVersion(fixedDate);
    assert.equal(macBundleVer, '20261218.0500');
    assert.match(macBundleVer, /^\d{8}\.\d{4}$/);

    // Verify real Debian dpkg version validity & monotonic upgrade ordering on Linux hosts with dpkg
    const dpkgCheck = spawnSync('dpkg', ['--compare-versions', linuxVer, 'gt', '0.1.1'], { encoding: 'utf8' });
    if (!dpkgCheck.error) {
      assert.equal(dpkgCheck.status, 0, `Expected dpkg to treat ${linuxVer} > 0.1.1`);
      const dpkgMono = spawnSync('dpkg', ['--compare-versions', laterLinuxVer, 'gt', linuxVer], { encoding: 'utf8' });
      assert.equal(dpkgMono.status, 0, `Expected dpkg to treat ${laterLinuxVer} > ${linuxVer}`);
      const dpkgValidate = spawnSync('dpkg', ['--validate-version', linuxVer], { encoding: 'utf8' });
      assert.equal(dpkgValidate.status, 0, `Expected valid Debian version: ${dpkgValidate.stderr}`);
    }

    // Guard buildDate=null/invalid so it never falls back to 1970
    const fromNull = formatUtcBuildStamp(null);
    const fromInvalid = formatUtcBuildStamp(new Date('invalid'));
    assert.equal(fromNull.compact.startsWith('1970'), false, `buildDate=null must never emit 1970: ${fromNull.compact}`);
    assert.equal(fromInvalid.compact.startsWith('1970'), false, `invalid Date must never emit 1970: ${fromInvalid.compact}`);
    assert.match(fromNull.compact, /^20\d{10}$/);
    assert.match(fromNull.macosBundleVersion, /^20\d{6}\.\d{4}$/);

    // Verify per-platform Tauri --config overrides
    const linuxCfg = buildTauriBuildConfigOverride('linux', {
      baseVersion: '0.1.1',
      buildSha: 'abc12345',
      buildDate: fixedDate,
    });
    assert.deepEqual(linuxCfg, {
      build: { beforeBuildCommand: '' },
      version: '0.1.1+202612180500.abc12345',
    });

    const macCfg = buildTauriBuildConfigOverride('macos', {
      baseVersion: '0.1.1',
      buildSha: 'abc12345',
      buildDate: fixedDate,
    });
    assert.deepEqual(macCfg, {
      build: { beforeBuildCommand: '' },
      bundle: { macOS: { bundleVersion: '20261218.0500' } },
    });
    assert.equal('version' in macCfg, false, 'macOS must keep CFBundleShortVersionString = base version');

    const winCfg = buildTauriBuildConfigOverride('windows', {
      baseVersion: '0.1.1',
      buildSha: 'abc12345',
      buildDate: fixedDate,
    });
    assert.deepEqual(winCfg, { build: { beforeBuildCommand: '' } });
    assert.equal('version' in winCfg, false, 'Windows must NEVER receive +metadata version override');

    // Verify emitted build scripts for Linux, macOS (nsc & @leaf/node), and Windows
    const linuxScript = buildContainerBuildScript('linux', {
      skipTauriBuild: false,
      baseVersion: '0.1.1',
      buildSha: 'abc12345',
      buildDate: fixedDate,
    })!;
    assert.ok(
      linuxScript.includes(`--config '${JSON.stringify(linuxCfg)}'`),
      `Linux container build script must pass monotonic version override: ${linuxScript}`,
    );
    const linuxCleanIdx = linuxScript.indexOf(
      'rm -rf "${CARGO_TARGET_DIR:-target}/release/bundle/deb" "${CARGO_TARGET_DIR:-target}/release/bundle/appimage"',
    );
    const linuxBuildIdx = linuxScript.indexOf('cargo tauri build');
    assert.ok(
      linuxCleanIdx !== -1 && linuxBuildIdx !== -1 && linuxCleanIdx < linuxBuildIdx,
      'Linux build script must clean release/bundle/{deb,appimage} immediately before cargo tauri build',
    );
    assert.equal(spawnSync('bash', ['-n'], { input: linuxScript, encoding: 'utf8' }).status, 0);

    const macScript = buildRemoteBuildScript('macos', {
      skipTauriBuild: false,
      buildSha: 'abc12345',
      buildDate: fixedDate,
    });
    assert.ok(
      macScript.includes(`--config '${JSON.stringify(macCfg)}'`),
      'macOS remote build script must pass numeric bundle.macOS.bundleVersion override',
    );
    const macCleanIdx = macScript.indexOf('rm -rf "$BUNDLE_DIR"');
    const macBuildIdx = macScript.indexOf('cargo tauri build');
    assert.ok(
      macCleanIdx !== -1 && macBuildIdx !== -1 && macCleanIdx < macBuildIdx,
      'macOS remote build script must clean release/bundle/{dmg,macos} before cargo tauri build',
    );
    assert.equal(spawnSync('bash', ['-n'], { input: macScript, encoding: 'utf8' }).status, 0);

    const winScript = buildContainerBuildScript('windows', {
      skipTauriBuild: false,
      buildSha: 'abc12345',
      buildDate: fixedDate,
    })!;
    assert.ok(
      winScript.includes(`--config '{"build":{"beforeBuildCommand":""}}'`),
      'Windows container build script must keep pure X.Y.Z from tauri.conf.json without +metadata',
    );
    const winCleanIdx = winScript.indexOf('release/bundle/nsis');
    const winBuildIdx = winScript.indexOf('cargo tauri build');
    assert.ok(
      winCleanIdx !== -1 && winBuildIdx !== -1 && winCleanIdx < winBuildIdx,
      'Windows build script must clean release/bundle/{nsis,msi} before cargo tauri build',
    );
    assert.equal(winScript.includes('+202612180500'), false);

    // P1 regression: cleanStaleNativeBundleDirs wipes stale .deb/.AppImage from persistent target cache
    // without touching compiled Rust deps.
    const cacheTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-stale-bundle-clean-'));
    try {
      const targetDir = path.join(cacheTmp, 'target');
      const debDir = path.join(targetDir, 'release', 'bundle', 'deb');
      const appImgDir = path.join(targetDir, 'release', 'bundle', 'appimage');
      const depsDir = path.join(targetDir, 'release', 'deps');
      fs.mkdirSync(debDir, { recursive: true });
      fs.mkdirSync(appImgDir, { recursive: true });
      fs.mkdirSync(depsDir, { recursive: true });
      fs.writeFileSync(path.join(debDir, 'Leaf Agent_0.1.1_amd64.deb'), 'stale-legacy');
      fs.writeFileSync(path.join(debDir, `Leaf Agent_${linuxVer}_amd64.deb`), 'stale-monotonic');
      fs.writeFileSync(path.join(appImgDir, 'Leaf Agent_0.1.1_amd64.AppImage'), 'stale-appimage');
      fs.writeFileSync(path.join(depsDir, 'keep.rlib'), 'rust-cache');

      const removed = cleanStaleNativeBundleDirs(targetDir, 'linux');
      assert.equal(removed.length, 2);
      assert.equal(fs.existsSync(debDir), false);
      assert.equal(fs.existsSync(appImgDir), false);
      assert.equal(fs.existsSync(path.join(depsDir, 'keep.rlib')), true, 'must preserve compiled Rust cache');
    } finally {
      fs.rmSync(cacheTmp, { recursive: true, force: true });
    }
  });

  it('enforces single-instance dependency, no .deb recommends nodejs, and executable WebView ACL selftest script', async () => {
    const cargoToml = fs.readFileSync(path.join(SRC_TAURI_DIR, 'Cargo.toml'), 'utf8');
    const libRs = fs.readFileSync(path.join(SRC_TAURI_DIR, 'src', 'lib.rs'), 'utf8');
    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(SRC_TAURI_DIR, 'tauri.conf.json'), 'utf8'),
    ) as { bundle?: { linux?: { deb?: { recommends?: string[] } }; longDescription?: string } };

    // Single-instance crate declared and registered before global-shortcut plugin
    assert.match(cargoToml, /^tauri-plugin-single-instance\s*=\s*"2"/m);
    const singleIdx = libRs.indexOf('tauri_plugin_single_instance::init(');
    const shortcutIdx = libRs.indexOf('tauri_plugin_global_shortcut::Builder::new().build()');
    assert.ok(
      singleIdx !== -1 && shortcutIdx !== -1 && singleIdx < shortcutIdx,
      'lib.rs must register tauri_plugin_single_instance::init FIRST before other plugins',
    );

    // No .deb recommends nodejs
    assert.equal(
      tauriConf.bundle?.linux?.deb?.recommends?.some((r) => r.includes('nodejs')) ?? false,
      false,
      '.deb must never recommend distro nodejs (< 24 on Ubuntu/Debian)',
    );
    assert.ok(tauriConf.bundle?.longDescription?.includes('Node.js 24+'));

    // Execute the actual embedded IPC_SELFTEST_SCRIPT JS snippet in vm to verify zero syntax errors,
    // read-only command set, structured RPC error formatting, and ACL denial flagging.
    const scriptMatch = /const IPC_SELFTEST_SCRIPT: &str = r#"([\s\S]*?)"#;/.exec(libRs);
    assert.ok(scriptMatch, 'lib.rs must define IPC_SELFTEST_SCRIPT raw string');
    const selftestJs = scriptMatch[1]!;
    assert.equal(
      selftestJs.includes('leaf_desktop_scan_local_tools'),
      false,
      'IPC_SELFTEST_SCRIPT must stay read-only (must not invoke side-effecting leaf_desktop_scan_local_tools)',
    );

    async function runSelftestSnippet(errorsByCommand: Record<string, unknown> = {}) {
      let emittedEvent: { event: string; payload: unknown } | null = null;
      const winObj: Record<string, unknown> = {
        location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/' },
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string) => {
            if (Object.prototype.hasOwnProperty.call(errorsByCommand, cmd)) {
              throw errorsByCommand[cmd];
            }
            return { ok: true, cmd };
          },
        },
        __TAURI__: {
          event: {
            emit: async (event: string, payload: unknown) => {
              emittedEvent = { event, payload };
            },
          },
        },
      };
      vm.runInNewContext(selftestJs, {
        window: winObj,
        document: { title: '' },
        Promise,
      });
      await new Promise((r) => setImmediate(r));
      return (emittedEvent ? JSON.parse(JSON.stringify(emittedEvent)) : null) as {
        event: string;
        payload: {
          ok: boolean;
          aclOk: boolean;
          passed: number;
          aclDeniedCount: number;
          total: number;
          origin: string;
          results: Array<{ command: string; ok: boolean; aclDenied: boolean; error?: string }>;
        };
      } | null;
    }

    const passRun = await runSelftestSnippet();
    assert.ok(passRun, 'selftest snippet must emit result event');
    assert.equal(passRun.event, 'leaf-desktop://ipc-selftest-result');
    assert.equal(passRun.payload.ok, true);
    assert.equal(passRun.payload.aclOk, true);
    assert.equal(passRun.payload.passed, 3);
    assert.equal(passRun.payload.aclDeniedCount, 0);
    assert.equal(passRun.payload.total, 3);
    assert.equal(passRun.payload.origin, 'http://127.0.0.1:41234');
    assert.deepEqual(
      passRun.payload.results.map((r) => r.command),
      [
        'leaf_desktop_get_node_status',
        'leaf_desktop_get_capability_config',
        'leaf_desktop_get_local_runtime_status',
      ],
    );

    // Structured HostBridgeRpcError & plain object errors serialize cleanly (never "[object Object]") with aclDenied=false
    const handlerErrRun = await runSelftestSnippet({
      leaf_desktop_get_node_status: { code: 'sidecar_unavailable', message: 'Sidecar warming up' },
      leaf_desktop_get_capability_config: { code: 'E_BUSY', retryAfterMs: 500 },
    });
    assert.ok(handlerErrRun);
    assert.equal(handlerErrRun.payload.ok, false);
    assert.equal(handlerErrRun.payload.aclOk, true);
    assert.equal(handlerErrRun.payload.aclDeniedCount, 0);
    assert.equal(handlerErrRun.payload.passed, 1);
    const rpcErrItem = handlerErrRun.payload.results.find((r) => r.command === 'leaf_desktop_get_node_status');
    assert.equal(rpcErrItem?.ok, false);
    assert.equal(rpcErrItem?.aclDenied, false);
    assert.equal(rpcErrItem?.error, 'sidecar_unavailable: Sidecar warming up');
    const plainObjItem = handlerErrRun.payload.results.find((r) => r.command === 'leaf_desktop_get_capability_config');
    assert.equal(plainObjItem?.ok, false);
    assert.equal(plainObjItem?.aclDenied, false);
    assert.equal(plainObjItem?.error, '{"code":"E_BUSY","retryAfterMs":500}');
    assert.equal(plainObjItem?.error?.includes('[object Object]'), false);

    // Tauri ACL denial is distinctly flagged with aclDenied=true and aclOk=false
    const aclFailRun = await runSelftestSnippet({
      leaf_desktop_get_node_status: 'Command leaf_desktop_get_node_status not allowed on window "main"',
    });
    assert.ok(aclFailRun);
    assert.equal(aclFailRun.payload.ok, false);
    assert.equal(aclFailRun.payload.aclOk, false);
    assert.equal(aclFailRun.payload.aclDeniedCount, 1);
    assert.equal(aclFailRun.payload.passed, 2);
    const failedItem = aclFailRun.payload.results.find((r) => r.command === 'leaf_desktop_get_node_status');
    assert.equal(failedItem?.ok, false);
    assert.equal(failedItem?.aclDenied, true);
    assert.match(failedItem?.error ?? '', /not allowed/);
  });
});
