import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseUpdateManifestWithReason } from '../../../packages/gateway/src/routes/desktop-update.ts';
import {
  DesktopIpcServer,
  DesktopSidecarHost,
  resolveDesktopIpcEndpoint,
  validateWindowsNamedPipeAddress,
} from '../src/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');
const SRC_TAURI_DIR = path.join(DESKTOP_ROOT, 'src-tauri');
const REMOTE_CI_SCRIPT = path.join(REPO_ROOT, 'scripts', 'ci-desktop-remote.mjs');
const WORKFLOW_FILE = path.join(REPO_ROOT, '.github', 'workflows', 'desktop-cross-platform.yml');

describe('Desktop GitHub releases', () => {
  it('grants write access only to the release job after all tag builds pass', () => {
    const [build, release] = fs.readFileSync(WORKFLOW_FILE, 'utf8').split(/^  release:\s*$/m);
    assert.match(build, /push:\s+tags:\s+- 'v\*'/);
    assert.match(build, /^permissions:\s+contents: read$/m);
    assert.doesNotMatch(build, /\bwrite\b|GH_TOKEN/);
    assert.match(release, /^    needs: desktop-build-and-smoke$/m);
    assert.ok(release.includes("if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && needs.desktop-build-and-smoke.result == 'success'"));
    assert.match(release, /runs-on: ubuntu-latest/);
    assert.match(release, /permissions:\s+contents: write\s+steps:/);
    assert.deepEqual([...release.matchAll(/uses:\s*(\S+)@/g)].map(match => match[1]),
      ['actions/checkout', 'actions/setup-node', 'actions/download-artifact']);
    assert.match(release, /persist-credentials: false/);
    assert.ok(release.includes('pattern: leaf-desktop-*'));
    assert.ok(release.includes('path: ${{ runner.temp }}/desktop-artifacts'));
    assert.ok(release.includes('merge-multiple: false'));
    const [prepare, publish] = release.split('- name: Publish desktop release');
    assert.ok(prepare.includes('node apps/desktop/scripts/prepare-github-release.mjs "$RUNNER_TEMP/desktop-artifacts" "$RUNNER_TEMP/desktop-release"'));
    assert.doesNotMatch(prepare, /GH_TOKEN|GITHUB_TOKEN/);
    assert.ok(publish.includes('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}'));
  });

  it('publishes only four verified installers with checksums and updater-compatible URLs', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-release-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const input = path.join(root, 'downloads');
    const output = path.join(root, 'release');
    const version = '1.2.3-rc.1';
    const build = { buildSha: 'ab12cd34', builtAt: '2026-01-02T03:04:05.000Z', buildSeq: 202601020304 };
    const env = {
      ...process.env,
      GITHUB_REF_NAME: `v${version}`,
      GITHUB_REPOSITORY: 'example/desktop',
      GITHUB_SHA: build.buildSha.repeat(5),
      LEAF_DESKTOP_BUILD_SHA: build.buildSha,
      LEAF_DESKTOP_BUILT_AT: build.builtAt,
      LEAF_DESKTOP_BUILD_SEQ: String(build.buildSeq),
    };
    const scripts = path.join(DESKTOP_ROOT, 'scripts');
    const triples = { macos: 'aarch64-apple-darwin', windows: 'x86_64-pc-windows-msvc', linux: 'x86_64-unknown-linux-gnu' };
    const formats = [
      ['macos', 'darwin', 'arm64', 'aarch64.dmg', 'macos-arm64.dmg'],
      ['windows', 'win32', 'x64', 'x64-setup.exe', 'windows-x64-setup.exe'],
      ['linux', 'linux', 'x64', 'amd64.AppImage', 'linux-x64.AppImage'],
      ['linux', 'linux', 'x64', 'amd64.deb', 'linux-x64.deb'],
    ] as const;
    const original = (suffix: string) => `Leaf Agent_${version}_${suffix}`;
    const download = (platform: keyof typeof triples) => path.join(input, `leaf-desktop-${platform}-${triples[platform]}`);
    for (const [platform, , , suffix] of formats) {
      const dir = path.join(root, platform, 'release', 'bundle');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, original(suffix)), suffix);
    }
    // Simulate Tauri v2 downloading linuxdeploy helper AppImages under target/.../release/bundle/
    fs.mkdirSync(path.join(root, 'linux', 'release', 'bundle', 'appimage'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'linux', 'release', 'bundle', 'appimage', 'linuxdeploy-07333c6-x86_64.AppImage'),
      'helper-1',
    );
    fs.writeFileSync(
      path.join(root, 'linux', 'release', 'bundle', 'appimage', 'linuxdeploy-plugin-appimage.AppImage'),
      'helper-2',
    );
    const generate = (platform: keyof typeof triples, buildEnv = env) =>
      spawnSync(process.execPath, [
        path.join(scripts, 'generate-release-manifest.mjs'), '--platform', platform,
        '--target-dir', path.join(root, platform), '--out-dir', download(platform),
        '--version', version, ...(platform === 'linux' ? [] : ['--sha', build.buildSha]),
      ], { env: buildEnv, encoding: 'utf8' });
    const mismatch = generate('linux', { ...env, LEAF_DESKTOP_BUILD_SEQ: String(build.buildSeq + 1) });
    assert.notEqual(mismatch.status, 0);
    assert.match(mismatch.stderr, /LEAF_DESKTOP_BUILD_SEQ does not match LEAF_DESKTOP_BUILT_AT/);
    assert.ok(!fs.existsSync(download('linux')));
    for (const platform of ['macos', 'windows', 'linux'] as const) {
      const res = generate(platform);
      assert.equal(res.status, 0, res.stderr);
      const { buildSha, builtAt, buildSeq } = JSON.parse(fs.readFileSync(path.join(download(platform), 'manifest.json'), 'utf8'));
      assert.deepEqual({ buildSha, builtAt, buildSeq }, build);
    }
    fs.writeFileSync(path.join(download('windows'), 'console.png'), 'screenshot');
    fs.mkdirSync(path.join(download('macos'), 'Leaf Agent.app'));
    const prepare = () => spawnSync(process.execPath, [
      path.join(scripts, 'prepare-github-release.mjs'), input, output,
    ], { env, encoding: 'utf8' });
    const reject = (error: RegExp) => {
      const res = prepare();
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, error);
      assert.ok(!fs.existsSync(output));
    };
    const deb = path.join(download('linux'), original('amd64.deb'));
    const stale = path.join(download('linux'), 'stale.deb');
    fs.copyFileSync(deb, stale);
    reject(/exactly one linux \*\.deb/);
    fs.unlinkSync(stale);
    fs.unlinkSync(deb);
    reject(/exactly one linux \*\.deb/);
    fs.writeFileSync(deb, '');
    reject(/Empty installer/);
    fs.writeFileSync(deb, 'AMD64.deb');
    reject(/does not match manifest/);
    fs.writeFileSync(deb, 'amd64.deb');
    const manifestFile = path.join(download('linux'), 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    for (const change of [{ version: '1.2.2' }, { buildSha: 'deadbeef' }, { builtAt: '2026-01-02T03:04:06.000Z' }]) {
      fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, ...change }));
      reject(/Expected linux build|inconsistent build time/);
    }
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));

    const res = prepare();
    assert.equal(res.status, 0, res.stderr);
    const base = 'https://github.com/example/desktop/releases';
    const latest = JSON.parse(fs.readFileSync(path.join(output, 'latest.json'), 'utf8'));
    const { platforms, ...summary } = latest;
    assert.deepEqual(summary, {
      version, ...build, publishedAt: build.builtAt, downloadUrl: `${base}/tag/v${version}`,
    });
    assert.deepEqual(Object.keys(platforms).sort(), ['linux-x64-appimage', 'linux-x64-deb', 'macos-arm64', 'windows-x64']);
    const guide = fs.readFileSync(path.join(output, 'release-notes.md'), 'utf8');
    assert.ok(guide.startsWith('## 首次打开说明 / First-Launch Unsigned App Guide'));
    assert.ok(guide.includes(`${base}/download/v${version}/SHA256SUMS.txt`));
    assert.ok(guide.includes('xattr -cr "/Applications/Leaf Agent.app"'));
    assert.match(guide, /已损坏，无法打开.*无法验证开发者/);
    assert.match(guide, /SmartScreen.*更多信息（More info）.*仍要运行（Run anyway）/);
    assert.match(guide, /Get-FileHash -Algorithm SHA256/);
    assert.match(guide, /shasum -a 256 -c -/);
    assert.match(guide, /sha256sum -c -/);
    assert.match(guide, /sudo apt install/);
    assert.match(guide, /chmod \+x/);
    assert.match(guide, /libfuse2t64/);
    assert.match(guide, /--appimage-extract-and-run/);
    const files = ['SHA256SUMS.txt', 'latest.json', 'release-notes.md'];
    const sums = [];
    for (const [, platform, arch, suffix, target] of formats) {
      const name = `Leaf-Agent-${version}-${build.buildSha}-${target}`;
      assert.ok(guide.includes(name), `release-notes.md must include ${name}`);
      files.push(name);
      assert.equal(fs.readFileSync(path.join(output, name), 'utf8'), suffix);
      const sha256 = createHash('sha256').update(suffix).digest('hex');
      sums.push(`${sha256}  ${name}`);
      const debian = target.endsWith('.deb');
      const parsed = parseUpdateManifestWithReason(latest, {
        platform, arch, env: {}, osReleaseContent: debian ? 'ID=debian' : 'ID=fedora',
        debianVersionExists: debian, dpkgExists: debian,
      }).manifest;
      assert.equal(parsed?.downloadUrl, `${base}/download/v${version}/${name}`);
      assert.equal(parsed?.sha256, sha256);
      assert.equal(parsed?.sizeBytes, Buffer.byteLength(suffix));
      assert.equal(parsed?.buildSha, build.buildSha);
      assert.equal(parsed?.builtAt, build.builtAt);
      assert.equal(parsed?.buildSeq, build.buildSeq);
    }
    assert.deepEqual(fs.readdirSync(output).sort(), files.sort());
    assert.deepEqual(fs.readFileSync(path.join(output, 'SHA256SUMS.txt'), 'utf8').trim().split('\n').sort(), sums.sort());
  });
});

function readPngDimensions(buf: Buffer): { width: number; height: number } {
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe('Cross-Platform Desktop Tauri v2 Audit, Remote CI Orchestrator & 3-OS Workflow', () => {
  it('validates tauri.conf.json <-> Cargo.toml <-> static boot page, bundle.resources, and upgraded icons', () => {
    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(SRC_TAURI_DIR, 'tauri.conf.json'), 'utf8'),
    ) as {
      $schema: string;
      productName: string;
      identifier: string;
      build: {
        beforeDevCommand: { script: string; wait: boolean };
        beforeBuildCommand: string;
        devUrl: string;
        frontendDist: string;
      };
      bundle: { active: boolean; targets: string; resources?: string[]; icon: string[] };
    };

    // 1. frontendDist, beforeBuildCommand, and bundle.resources
    assert.match(tauriConf.$schema, /schema\.tauri\.app\/config\/2/);
    const resolvedFrontendDist = path.resolve(SRC_TAURI_DIR, tauriConf.build.frontendDist);
    assert.equal(resolvedFrontendDist, path.join(DESKTOP_ROOT, 'boot'));
    assert.ok(tauriConf.build.beforeBuildCommand.includes('prepare-tauri-build.mjs'));
    assert.ok(tauriConf.build.beforeDevCommand.script.includes('prepare-tauri-build.mjs'));
    assert.ok(
      Array.isArray(tauriConf.bundle.resources) &&
        tauriConf.bundle.resources.includes('resources/sidecar/*'),
      'tauri.conf.json must declare bundle.resources: ["resources/sidecar/*"]',
    );
    assert.equal(
      fs.existsSync(path.join(SRC_TAURI_DIR, 'resources', 'sidecar', '.gitkeep')),
      true,
      'resources/sidecar/.gitkeep must be tracked for cargo check before bundle-sidecar runs',
    );
    assert.equal(
      fs.existsSync(path.join(DESKTOP_ROOT, 'scripts', 'bundle-sidecar.mjs')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(DESKTOP_ROOT, 'scripts', 'prepare-tauri-build.mjs')),
      true,
    );

    assert.equal(tauriConf.build.devUrl, undefined);
    assert.equal(tauriConf.build.beforeDevCommand.wait, true);
    assert.match(tauriConf.build.beforeDevCommand.script, /--dev$/);
    const boot = fs.readFileSync(path.join(resolvedFrontendDist, 'index.html'), 'utf8');
    assert.doesNotMatch(boot, /<script[^>]+src=|<link[^>]+stylesheet/);
    assert.match(boot, /leaf-desktop:\/\/boot-status/);
    assert.match(boot, /leaf-desktop:\/\/quit-confirmation-needed/);

    // 2. Upgraded bundle icons: 512px icon.png, dual-frame ICO (32+256), ICNS (ic07+ic08+ic09)
    for (const reqIcon of [
      'icons/32x32.png',
      'icons/128x128.png',
      'icons/128x128@2x.png',
      'icons/icon.icns',
      'icons/icon.ico',
      'icons/icon.png',
    ]) {
      assert.ok(tauriConf.bundle.icon.includes(reqIcon), `tauri.conf.json missing bundle icon: ${reqIcon}`);
      assert.equal(fs.existsSync(path.join(SRC_TAURI_DIR, reqIcon)), true, `Icon missing: ${reqIcon}`);
    }
    assert.deepEqual(readPngDimensions(fs.readFileSync(path.join(SRC_TAURI_DIR, 'icons', '32x32.png'))), {
      width: 32,
      height: 32,
    });
    assert.deepEqual(readPngDimensions(fs.readFileSync(path.join(SRC_TAURI_DIR, 'icons', '128x128.png'))), {
      width: 128,
      height: 128,
    });
    assert.deepEqual(readPngDimensions(fs.readFileSync(path.join(SRC_TAURI_DIR, 'icons', '128x128@2x.png'))), {
      width: 256,
      height: 256,
    });
    assert.deepEqual(readPngDimensions(fs.readFileSync(path.join(SRC_TAURI_DIR, 'icons', 'icon.png'))), {
      width: 512,
      height: 512,
    });

    const icnsBytes = fs.readFileSync(path.join(SRC_TAURI_DIR, 'icons', 'icon.icns'));
    assert.equal(icnsBytes.subarray(0, 4).toString('ascii'), 'icns');
    assert.equal(icnsBytes.readUInt32BE(4), icnsBytes.length);
    const icnsTypes: string[] = [];
    for (let off = 8; off + 8 <= icnsBytes.length; ) {
      icnsTypes.push(icnsBytes.subarray(off, off + 4).toString('ascii'));
      off += icnsBytes.readUInt32BE(off + 4);
    }
    assert.deepEqual(icnsTypes, ['ic07', 'ic08', 'ic09']);

    const icoBytes = fs.readFileSync(path.join(SRC_TAURI_DIR, 'icons', 'icon.ico'));
    assert.deepEqual([...icoBytes.subarray(0, 4)], [0, 0, 1, 0]);
    assert.equal(icoBytes.readUInt16LE(4), 2);
    assert.equal(icoBytes.readUInt8(6), 32);
    assert.equal(icoBytes.readUInt8(22), 0); // 256px frame

    // 3. Cargo.toml Tauri v2 features & Windows target-specific dependencies
    const cargoToml = fs.readFileSync(path.join(SRC_TAURI_DIR, 'Cargo.toml'), 'utf8');
    assert.match(cargoToml, /rust-version\s*=\s*"1\.85"/);
    assert.match(cargoToml, /tauri\s*=\s*\{[^}]*features\s*=\s*\[[^\]]*"tray-icon"[^\]]*"image-png"/);
    assert.match(cargoToml, /\[target\.'cfg\(windows\)'\.dependencies\]/);
    assert.match(cargoToml, /Win32_Foundation/);
    assert.match(cargoToml, /Win32_System_JobObjects/);
    assert.equal(cargoToml.includes('Win32_Security_Cryptography'), false);
    assert.match(cargoToml, /Win32_UI_WindowsAndMessaging/);
  });

  it('enforces spend-redline prevalidation, <=30m duration cap, macos/arm64:6x14 spec, and nsc Docker/script/artifact/parallel lifecycle in ci-desktop-remote.mjs', { skip: process.platform === 'win32' && '[PLATFORM_ONLY] POSIX bash and Linux container orchestration' }, async () => {
    assert.equal(fs.existsSync(REMOTE_CI_SCRIPT), true, 'Missing scripts/ci-desktop-remote.mjs');

    // 1. Duration cap strictly <= 30m (fail closed on 24h / 31m / invalid)
    for (const badDur of ['24h', '31m', '1801s', '0s', 'bogus']) {
      const badRes = spawnSync(
        process.execPath,
        [REMOTE_CI_SCRIPT, '--runner', 'dry-run', '--nsc-duration', badDur, '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
      );
      assert.equal(badRes.status, 1, `Expected --nsc-duration ${badDur} to fail closed`);
      assert.match(badRes.stderr, /--nsc-duration/);
    }

    // 2. Dry-run plan verifies full nsc create/upload/uploadScript/ssh/download/destroy lifecycle
    const res = spawnSync(
      process.execPath,
      [REMOTE_CI_SCRIPT, '--runner', 'dry-run', '--platform', 'all', '--nsc-duration', '20m', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(res.status, 0, `dry-run exited ${res.status}: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      mode: string;
      plan: {
        issue: string;
        platforms: string[];
        spendRedline: {
          allowPlanUpgrade: boolean;
          requirePrevalidateAllPlatforms: boolean;
          maxNscDurationSeconds: number;
          guaranteedDestroyInFinallyAndSignals: boolean;
        };
        stages: Array<{
          id: string;
          targets?: Array<{
            platform: string;
            targetTriple: string;
            githubRunner: string;
            artifactGlobs: string[];
            nsc: {
              machineType: string;
              bare: boolean;
              executionMode: string;
              timeoutsMs: {
                create: number;
                upload: number;
                ssh: number;
                download: number;
                destroy: number;
              };
              remoteScript: string;
              containerScript?: string;
              lifecycle: {
                create: string[];
                upload: string[];
                uploadScript: string[];
                ssh: string[];
                download: string[];
                destroy: string[];
              };
            };
          }>;
        }>;
      };
    };

    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'dry-run');
    assert.deepEqual(parsed.plan.platforms, ['linux', 'macos', 'windows']);
    assert.equal(parsed.plan.spendRedline.allowPlanUpgrade, false);
    assert.equal(parsed.plan.spendRedline.requirePrevalidateAllPlatforms, true);
    assert.equal(parsed.plan.spendRedline.maxNscDurationSeconds, 1800);
    assert.equal(parsed.plan.spendRedline.guaranteedDestroyInFinallyAndSignals, true);

    const tauriStage = parsed.plan.stages[2]!;
    const byPlat = new Map(tauriStage.targets!.map((t) => [t.platform, t]));

    // Lifecycle, bounded timeout, and script portability checks across all 3 platforms
    for (const plat of ['linux', 'macos', 'windows'] as const) {
      const target = byPlat.get(plat)!;
      const lc = target.nsc.lifecycle;
      const expectedBase = plat === 'macos' ? '/tmp' : '/var/tmp';
      assert.ok(lc.create.includes('--ephemeral'), `${plat} must be ephemeral`);
      assert.ok(lc.create.includes('--cidfile'), `${plat} must pass --cidfile`);
      assert.deepEqual(lc.upload, [
        'instance',
        'upload',
        '<instanceId>',
        '<workspace.tar.gz>',
        `${expectedBase}/workspace.tar.gz`,
      ]);
      assert.deepEqual(lc.uploadScript, [
        'instance',
        'upload',
        '<instanceId>',
        '<leaf-remote-build.sh>',
        '/tmp/leaf-remote-build.sh',
      ]);
      // OpenSSH flattening fix: must invoke uploaded script via `bash /tmp/leaf-remote-build.sh`, never inline `bash -lc`
      assert.deepEqual(lc.ssh, ['ssh', '-T', '<instanceId>', '--', 'bash', '/tmp/leaf-remote-build.sh']);
      assert.deepEqual(lc.download.slice(0, 4), [
        'instance',
        'download',
        '<instanceId>',
        `${expectedBase}/leaf-desktop-artifacts.tar.gz`,
      ]);
      assert.deepEqual(lc.destroy.slice(0, 2), ['destroy', '--force']);

      // Explicit bounded timeouts on every nsc step
      assert.equal(target.nsc.timeoutsMs.create, 6 * 60_000);
      assert.equal(target.nsc.timeoutsMs.upload, 3 * 60_000);
      assert.equal(target.nsc.timeoutsMs.download, 3 * 60_000);
      assert.equal(target.nsc.timeoutsMs.destroy, 30_000);
      assert.equal(target.nsc.timeoutsMs.ssh, 20 * 60_000);

      // Every remote script uses platform-safe workspace path (never host root /workspace), cp -Rp, and valid bash syntax
      assert.ok(target.nsc.remoteScript.startsWith('#!/usr/bin/env bash\nset -euo pipefail\n'));
      assert.ok(target.nsc.remoteScript.includes(`${expectedBase}/leaf-workspace`));
      assert.equal(/(^|\n)mkdir -p \/workspace(\s|$)/.test(target.nsc.remoteScript), false);
      if (plat === 'macos') assert.ok(target.nsc.remoteScript.includes('cp -p "$DMG_PATH"'));
      assert.ok(target.nsc.remoteScript.includes('cp -Rp'));
      if (plat !== 'macos') assert.ok(target.nsc.remoteScript.includes('! -name "rw.*.dmg"'));
      const syntaxCheck = spawnSync('bash', ['-n'], {
        input: target.nsc.remoteScript,
        encoding: 'utf8',
      });
      assert.equal(syntaxCheck.status, 0, `${plat} remoteScript bash -n failed: ${syntaxCheck.stderr}`);
    }

    // macOS CI=true & hdiutil fallback
    const macNsc = byPlat.get('macos')!.nsc;
    assert.equal(macNsc.machineType, 'macos/arm64:6x14');
    assert.equal(macNsc.bare, true);
    assert.ok(macNsc.lifecycle.create.includes('--bare'));
    assert.equal(macNsc.lifecycle.create.includes('--volume'), false);
    assert.ok(macNsc.remoteScript.includes('export CI=true'));
    assert.ok(macNsc.remoteScript.includes('export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"'));
    assert.ok(
      macNsc.remoteScript.includes(
        'https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v2.11.0/cargo-tauri-aarch64-apple-darwin.zip',
      ),
    );
    assert.ok(macNsc.remoteScript.includes('unzip -qo /tmp/cargo-tauri.zip -d "$HOME/.cargo/bin"'));
    assert.ok(macNsc.remoteScript.includes('cargo install tauri-cli --version "^2" --locked'));
    assert.ok(macNsc.remoteScript.includes('cd /tmp/leaf-workspace/apps/desktop/src-tauri'));
    assert.ok(macNsc.remoteScript.includes('cargo test --target aarch64-apple-darwin --lib'));
    assert.equal(macNsc.remoteScript.includes('cargo check --target aarch64-apple-darwin --all-targets'), false);
    assert.ok(macNsc.remoteScript.includes('CI=true cargo tauri build --no-sign --target aarch64-apple-darwin'));
    assert.ok(macNsc.remoteScript.includes('--bundles app -- --locked'));
    assert.ok(macNsc.remoteScript.includes('${TMPDIR:-/tmp}'));
    assert.equal(macNsc.remoteScript.includes('$TMPDIR/'), false, 'macOS script must never expand bare $TMPDIR under set -u');
    const macCodesignIdx = macNsc.remoteScript.indexOf('codesign --force --deep --sign - "$APP_BUNDLE"');
    const macHdiutilCreateIdx = macNsc.remoteScript.indexOf(
      'hdiutil create -volname "Leaf Agent" -srcfolder "$DMG_STAGE" -fs HFS+ -ov -format UDRW "$DMG_TMP"',
    );
    const macHdiutilConvertIdx = macNsc.remoteScript.indexOf(
      'hdiutil convert "$DMG_TMP" -format ULMO -ov -o "$DMG_PATH"',
    );
    assert.ok(macCodesignIdx >= 0, 'macOS remote script must emit deep ad-hoc codesign when APPLE_SIGNING_IDENTITY is unset');
    assert.ok(macHdiutilCreateIdx > macCodesignIdx, 'codesign must run strictly BEFORE hdiutil create in macOS remote script');
    assert.ok(macHdiutilConvertIdx > macHdiutilCreateIdx, 'hdiutil convert -format ULMO must run strictly AFTER hdiutil create');
    assert.equal(macNsc.remoteScript.includes('-format UDZO'), false, 'macOS remote script should use ULMO LZMA compression instead of UDZO');
    assert.ok(macNsc.remoteScript.includes('--bundles app'));
    assert.ok(macNsc.remoteScript.includes('entitlements.node.plist'));
    assert.ok(macNsc.remoteScript.includes('xcrun notarytool submit "$DMG_PATH"'));

    // Cargo.toml release profile strips symbols and enables LTO + opt-level="s"
    const cargoToml = fs.readFileSync(path.join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'Cargo.toml'), 'utf8');
    assert.match(cargoToml, /\[profile\.release\]/);
    assert.match(cargoToml, /strip\s*=\s*true/);
    assert.match(cargoToml, /lto\s*=\s*true/);
    assert.match(cargoToml, /codegen-units\s*=\s*1/);
    assert.match(cargoToml, /opt-level\s*=\s*"s"/);

    // Linux: non-bare Docker on /var/tmp (avoids 3.9GB /tmp tmpfs ENOSPC), tauri-cli URL + single-file tar extract
    const linuxNsc = byPlat.get('linux')!.nsc;
    assert.equal(linuxNsc.bare, false);
    assert.equal(linuxNsc.lifecycle.create.includes('--bare'), false);
    assert.ok(linuxNsc.lifecycle.create.includes('--volume'));
    assert.ok(linuxNsc.lifecycle.create.includes('cache:leaf-cargo-registry:/var/tmp/leaf-cargo-registry:10gb'));
    assert.ok(
      linuxNsc.remoteScript.includes(
        'docker run --rm -v /var/tmp/leaf-workspace:/workspace -v /var/tmp/leaf-cargo-registry:/root/.cargo/registry -v /var/tmp/leaf-xwin-cache:/root/.cache/cargo-xwin -w /workspace/apps/desktop/src-tauri ubuntu:24.04 bash /workspace/.leaf-container-build.sh',
      ),
    );
    assert.equal(/(^|[^a-zA-Z0-9_/])\/tmp\/leaf-workspace/.test(linuxNsc.remoteScript), false);
    assert.ok(linuxNsc.containerScript);
    assert.ok(linuxNsc.containerScript.includes('NO_STRIP=true APPIMAGE_EXTRACT_AND_RUN=1'));
    assert.ok(linuxNsc.containerScript.includes('export TMPDIR=/workspace/.tmp'));
    assert.ok(linuxNsc.containerScript.includes('libwebkit2gtk-4.1-dev'));
    for (const pkg of ['unzip', 'desktop-file-utils', 'xdg-utils', 'squashfs-tools']) {
      assert.ok(linuxNsc.containerScript.includes(pkg), `Linux container apt list missing ${pkg}`);
    }
    assert.ok(linuxNsc.containerScript.includes('--profile minimal'));
    assert.ok(
      linuxNsc.containerScript.includes(
        'https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v2.11.0/cargo-tauri-x86_64-unknown-linux-gnu.tgz',
      ),
    );
    assert.ok(linuxNsc.containerScript.includes('tar -xz -C /root/.cargo/bin cargo-tauri'));
    assert.ok(linuxNsc.containerScript.includes('|| cargo install tauri-cli --version "^2" --locked'));
    assert.ok(linuxNsc.containerScript.includes('cd /workspace/apps/desktop/src-tauri'));
    assert.equal(linuxNsc.containerScript.includes('cargo check --all-targets'), false);
    assert.ok(linuxNsc.containerScript.includes('cargo test --lib'));
    assert.ok(linuxNsc.containerScript.includes('--bundles deb,appimage'));
    assert.equal(
      spawnSync('bash', ['-n'], { input: linuxNsc.containerScript, encoding: 'utf8' }).status,
      0,
    );

    // Windows: non-bare Docker on /var/tmp, cargo-xwin v0.25.0, XWIN_ARCH=x86_64 + XWIN_SDK_VERSION=10.0.22621 + persistent xwin cache volume
    const winNsc = byPlat.get('windows')!.nsc;
    const { PLATFORM_SPECS } = await import(pathToFileURL(REMOTE_CI_SCRIPT).href);
    assert.equal(PLATFORM_SPECS.windows.tauriBundles, 'nsis');
    assert.equal(PLATFORM_SPECS.linux.tauriBundles, 'deb,appimage');
    assert.equal(PLATFORM_SPECS.macos.tauriBundles, 'app,dmg');
    assert.deepEqual(byPlat.get('windows')!.artifactGlobs, ['apps/desktop/src-tauri/target/**/bundle/nsis/*-setup.exe']);
    assert.ok(winNsc.remoteScript.includes('-name "*-setup.exe"'));
    assert.doesNotMatch(winNsc.remoteScript, /\.msi\b|-name "\*\.exe"/i);
    assert.equal(winNsc.bare, false);
    assert.equal(winNsc.lifecycle.create.includes('--bare'), false);
    assert.ok(winNsc.lifecycle.create.includes('--volume'));
    assert.ok(winNsc.lifecycle.create.includes('cache:leaf-cargo-registry:/var/tmp/leaf-cargo-registry:10gb'));
    assert.ok(winNsc.lifecycle.create.includes('cache:leaf-xwin-cache:/var/tmp/leaf-xwin-cache:4gb'));
    assert.ok(winNsc.remoteScript.includes('/var/tmp/leaf-workspace'));
    assert.ok(winNsc.remoteScript.includes('-v /var/tmp/leaf-xwin-cache:/root/.cache/cargo-xwin'));
    assert.ok(winNsc.remoteScript.includes('ubuntu:24.04 bash /workspace/.leaf-container-build.sh'));
    assert.ok(winNsc.containerScript);
    assert.ok(
      winNsc.containerScript.includes(
        'export DEBIAN_FRONTEND=noninteractive CI=true XWIN_ACCEPT_LICENSE=yes XWIN_ARCH=x86_64 XWIN_SDK_VERSION=10.0.22621 XWIN_CACHE_DIR=/root/.cache/cargo-xwin',
      ),
    );
    assert.ok(winNsc.containerScript.includes('export TMPDIR=/workspace/.tmp'));
    assert.ok(winNsc.containerScript.includes('unzip'));
    assert.ok(winNsc.containerScript.includes('clang lld llvm nsis libayatana-appindicator3-dev'));
    assert.ok(winNsc.containerScript.includes('ldconfig'));
    assert.ok(winNsc.containerScript.includes('rustup target add x86_64-pc-windows-msvc'));
    assert.ok(
      winNsc.containerScript.includes(
        'https://github.com/rust-cross/cargo-xwin/releases/download/v0.25.0/cargo-xwin-v0.25.0.x86_64-unknown-linux-musl.tar.gz',
      ),
    );
    assert.ok(winNsc.containerScript.includes('|| cargo install --locked cargo-xwin'));
    assert.ok(
      winNsc.containerScript.includes(
        'https://github.com/tauri-apps/tauri/releases/download/tauri-cli-v2.11.0/cargo-tauri-x86_64-unknown-linux-gnu.tgz',
      ),
    );
    assert.ok(winNsc.containerScript.includes('tar -xz -C /root/.cargo/bin cargo-tauri'));
    assert.equal(winNsc.containerScript.includes('cargo xwin check --target x86_64-pc-windows-msvc'), false);
    assert.ok(
      winNsc.containerScript.includes(
        'cargo tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --no-sign --config \'{"build":{"beforeBuildCommand":""}}\' --bundles nsis',
      ),
    );
    assert.equal(
      spawnSync('bash', ['-n'], { input: winNsc.containerScript, encoding: 'utf8' }).status,
      0,
    );

    // Verify --skip-tauri-build switches to check/test-only shapes on all 3 platforms (omits cargo tauri build)
    const mod = (await import(pathToFileURL(REMOTE_CI_SCRIPT).href)) as {
      prevalidateNscPlatforms: (
        platforms: string[],
        probe: { installed: boolean; authenticated: boolean; authDetail: string },
        env: Record<string, string>,
      ) => { ok: boolean; blockers: string[] };
      buildRemoteBuildScript: (platformId: string, opts: { skipTauriBuild?: boolean }) => string;
      buildContainerBuildScript: (platformId: string, opts: { skipTauriBuild?: boolean }) => string | null;
      runAsyncCommand: (
        bin: string,
        args: string[],
        opts?: { cwd?: string; timeoutMs?: number; killGraceMs?: number },
      ) => Promise<{ ok: boolean; timedOut: boolean; status: number | null; error: string | null }>;
      createNscTeardownController: (opts?: {
        runCommand?: (
          bin: string,
          args: string[],
          opts?: { timeoutMs?: number },
        ) => Promise<{ ok: boolean; status: number }>;
        destroyTimeoutMs?: number;
        signalCleanupCapMs?: number;
      }) => {
        activeNscInstances: Set<string>;
        pendingNscCidFiles: Set<string>;
        inFlightNscDestroys: Map<string, Promise<unknown>>;
        registerPendingCidFile: (cidFile: string) => void;
        resolvePendingCidFile: (cidFile: string, instanceId: string | null) => void;
        destroyInstance: (nscBin: string, instanceId: string) => Promise<{ ok: boolean }>;
        cleanupAllOnSignal: (nscBin: string) => Promise<void>;
      };
      extractPlatformArtifactsAndManifest: (
        archivePath: string,
        platformOutDir: string,
        platformId: string,
        options?: { allowEmpty?: boolean; skipTauriBuild?: boolean },
      ) => Promise<{
        ok: boolean;
        error: string | null;
        manifestPath: string | null;
        manifest: {
          platform: string;
          artifactCount: number;
          artifacts: Array<{ name: string; kind: string; sizeBytes: number; sha256: string; fileCount?: number }>;
        } | null;
      }>;
      runNscTargetsInParallel: (
        platforms: string[],
        runTarget: (platformId: string) => Promise<Record<string, unknown>>,
      ) => Promise<{ ok: boolean; targets: Array<Record<string, unknown>> }>;
    };

    const winSkipScript = mod.buildContainerBuildScript('windows', { skipTauriBuild: true })!;
    assert.equal(winSkipScript.includes('cargo tauri build'), false);
    assert.ok(winSkipScript.includes('cargo xwin check --target x86_64-pc-windows-msvc'));
    assert.equal(spawnSync('bash', ['-n'], { input: winSkipScript, encoding: 'utf8' }).status, 0);

    const linuxSkipScript = mod.buildContainerBuildScript('linux', { skipTauriBuild: true })!;
    assert.equal(linuxSkipScript.includes('cargo tauri build'), false);
    assert.ok(linuxSkipScript.includes('cargo check --all-targets'));
    assert.ok(linuxSkipScript.includes('cargo test --lib'));
    assert.equal(spawnSync('bash', ['-n'], { input: linuxSkipScript, encoding: 'utf8' }).status, 0);

    const macSkipScript = mod.buildRemoteBuildScript('macos', { skipTauriBuild: true });
    assert.equal(macSkipScript.includes('cargo tauri build'), false);
    assert.ok(macSkipScript.includes('cargo check --target aarch64-apple-darwin --all-targets'));
    assert.ok(macSkipScript.includes('cargo test --target aarch64-apple-darwin --lib'));
    assert.equal(spawnSync('bash', ['-n'], { input: macSkipScript, encoding: 'utf8' }).status, 0);

    // 3. Artifact extraction preserves `.app` hierarchy, writes SHA-256 manifest, AND fails closed on empty bundle
    const artTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3629-artifacts-'));
    try {
      const stageSrc = path.join(artTmp, 'leaf-out');
      const appMacOsDir = path.join(stageSrc, 'Leaf Agent.app', 'Contents', 'MacOS');
      fs.mkdirSync(appMacOsDir, { recursive: true });
      fs.writeFileSync(path.join(stageSrc, 'Leaf Agent.app', 'Contents', 'Info.plist'), '<plist>ok</plist>');
      fs.writeFileSync(path.join(appMacOsDir, 'leaf-desktop'), Buffer.from('mach-o-stub-binary'));
      fs.writeFileSync(path.join(stageSrc, 'Leaf Agent_0.1.0_aarch64.dmg'), Buffer.from('dmg-installer-payload'));

      const archivePath = path.join(artTmp, 'desktop-artifacts-macos.tar.gz');
      const tarRes = spawnSync('tar', ['-czf', archivePath, '-C', stageSrc, '.'], { encoding: 'utf8' });
      assert.equal(tarRes.status, 0, `tar failed: ${tarRes.stderr}`);

      const extractedDir = path.join(artTmp, 'out', 'macos');
      const extracted = await mod.extractPlatformArtifactsAndManifest(archivePath, extractedDir, 'macos');
      assert.equal(extracted.ok, true, `extract failed: ${extracted.error}`);
      assert.ok(extracted.manifestPath && fs.existsSync(extracted.manifestPath));
      assert.equal(fs.existsSync(path.join(extractedDir, 'Leaf Agent_0.1.0_aarch64.dmg')), true);
      assert.equal(
        fs.existsSync(path.join(extractedDir, 'Leaf Agent.app', 'Contents', 'MacOS', 'leaf-desktop')),
        true,
        '.app bundle hierarchy must be preserved, never flattened',
      );
      assert.equal(extracted.manifest?.artifactCount, 2);
      const dmgEntry = extracted.manifest?.artifacts.find((a) => a.name.endsWith('.dmg'));
      const appEntry = extracted.manifest?.artifacts.find((a) => a.name === 'Leaf Agent.app');
      assert.equal(dmgEntry?.kind, 'file');
      assert.equal(dmgEntry?.sizeBytes, Buffer.from('dmg-installer-payload').length);
      assert.match(dmgEntry?.sha256 ?? '', /^[0-9a-f]{64}$/);
      assert.equal(appEntry?.kind, 'directory-bundle');
      assert.equal(appEntry?.fileCount, 2);
      assert.ok((appEntry?.sizeBytes ?? 0) > 0);
      assert.match(appEntry?.sha256 ?? '', /^[0-9a-f]{64}$/);

      // Empty tarball fails closed when skipTauriBuild is false, succeeds when skipTauriBuild is true
      const emptySrc = path.join(artTmp, 'empty-out');
      fs.mkdirSync(emptySrc, { recursive: true });
      const emptyArchive = path.join(artTmp, 'desktop-artifacts-empty.tar.gz');
      assert.equal(spawnSync('tar', ['-czf', emptyArchive, '-C', emptySrc, '.']).status, 0);

      const emptyFail = await mod.extractPlatformArtifactsAndManifest(
        emptyArchive,
        path.join(artTmp, 'out', 'empty-fail'),
        'linux',
        { skipTauriBuild: false },
      );
      assert.equal(emptyFail.ok, false);
      assert.match(emptyFail.error ?? '', /No desktop installer\/bundle artifacts produced for linux/);
      assert.equal(emptyFail.manifest?.artifactCount, 0);

      const emptyAllowed = await mod.extractPlatformArtifactsAndManifest(
        emptyArchive,
        path.join(artTmp, 'out', 'empty-ok'),
        'linux',
        { skipTauriBuild: true },
      );
      assert.equal(emptyAllowed.ok, true);
      assert.equal(emptyAllowed.manifest?.artifactCount, 0);
    } finally {
      fs.rmSync(artTmp, { recursive: true, force: true });
    }

    // 4. runAsyncCommand enforces bounded timeoutMs (SIGTERM -> SIGKILL)
    const timeoutRes = await mod.runAsyncCommand(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      { timeoutMs: 120, killGraceMs: 80 },
    );
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.timedOut, true);
    assert.equal(timeoutRes.status, null);
    assert.match(timeoutRes.error ?? '', /timed out after 120ms/);

    // 5. Pending cidFile harvest, deduplicated in-flight destroy, wait-before-exit, and retry-once
    const cidTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3629-teardown-'));
    try {
      const pendingCid = path.join(cidTmp, 'pending-create.cid');
      const destroyCalls: Array<{ id: string; timeoutMs?: number }> = [];
      let releaseSlowDestroy!: () => void;
      const slowDestroyGate = new Promise<void>((r) => {
        releaseSlowDestroy = r;
      });
      let flakyAttempts = 0;

      const teardown = mod.createNscTeardownController({
        destroyTimeoutMs: 30_000,
        signalCleanupCapMs: 5_000,
        runCommand: async (_bin, args, opts) => {
          const id = args[2]!;
          destroyCalls.push({ id, timeoutMs: opts?.timeoutMs });
          if (id === 'vm-in-flight') {
            await slowDestroyGate;
            return { ok: true, status: 0 };
          }
          if (id === 'vm-flaky') {
            flakyAttempts += 1;
            return flakyAttempts === 1 ? { ok: false, status: 1 } : { ok: true, status: 0 };
          }
          return { ok: true, status: 0 };
        },
      });

      // Simulate VM created mid-`nsc create` (cidFile written on disk, resolvePendingCidFile not yet called)
      teardown.registerPendingCidFile(pendingCid);
      fs.writeFileSync(pendingCid, 'vm-pending-cid\n', 'utf8');

      // Simulate another VM already mid-destroy inside `finally`
      teardown.activeNscInstances.add('vm-in-flight');
      const finallyDestroyPromise = teardown.destroyInstance('nsc', 'vm-in-flight');
      // Must remain in activeNscInstances until destroy actually resolves!
      assert.equal(teardown.activeNscInstances.has('vm-in-flight'), true);
      assert.equal(teardown.inFlightNscDestroys.has('vm-in-flight'), true);

      // Simulate third active VM whose first destroy fails and must retry once
      teardown.activeNscInstances.add('vm-flaky');

      let signalDone = false;
      const signalCleanupPromise = teardown.cleanupAllOnSignal('nsc').then(() => {
        signalDone = true;
      });

      // Wait briefly; signal cleanup MUST NOT resolve while vm-in-flight destroy is still running
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(signalDone, false, 'cleanupAllOnSignal must await in-flight destroy promises');

      releaseSlowDestroy();
      await Promise.all([finallyDestroyPromise, signalCleanupPromise]);
      assert.equal(signalDone, true);
      assert.equal(teardown.activeNscInstances.size, 0);
      assert.equal(teardown.inFlightNscDestroys.size, 0);

      // Deduplicated: vm-in-flight called exactly once; vm-pending-cid harvested & destroyed; vm-flaky retried once (2 calls)
      assert.equal(destroyCalls.filter((c) => c.id === 'vm-in-flight').length, 1);
      assert.equal(destroyCalls.filter((c) => c.id === 'vm-pending-cid').length, 1);
      assert.equal(destroyCalls.filter((c) => c.id === 'vm-flaky').length, 2);
      assert.ok(destroyCalls.every((c) => c.timeoutMs === 30_000));
    } finally {
      fs.rmSync(cidTmp, { recursive: true, force: true });
    }

    // 6. Bug 4: Stage 3 runs all platforms without short-circuiting if one platform fails or throws
    const started: string[] = [];
    const destroyed: string[] = [];
    const parallelRes = await mod.runNscTargetsInParallel(['linux', 'macos', 'windows'], async (plat) => {
      started.push(plat);
      try {
        if (plat === 'linux') {
          return { ok: false, platform: plat, step: 'nsc_ssh_build', status: 1 };
        }
        if (plat === 'windows') {
          throw new Error('simulated transient network error');
        }
        return { ok: true, platform: plat, artifactsDir: '/tmp/macos' };
      } finally {
        destroyed.push(plat);
      }
    });
    assert.equal(parallelRes.ok, false);
    assert.deepEqual(started.sort(), ['linux', 'macos', 'windows']);
    assert.deepEqual(destroyed.sort(), ['linux', 'macos', 'windows']);
    assert.equal(parallelRes.targets.length, 3);
    assert.equal(parallelRes.targets[0]?.platform, 'linux');
    assert.equal(parallelRes.targets[0]?.ok, false);
    assert.equal(parallelRes.targets[1]?.platform, 'macos');
    assert.equal(parallelRes.targets[1]?.ok, true);
    assert.equal(parallelRes.targets[2]?.platform, 'windows');
    assert.equal(parallelRes.targets[2]?.ok, false);
    assert.equal(parallelRes.targets[2]?.step, 'unexpected_error');

    // 5. Pre-validation blocks ALL platforms (0 VMs created) when macOS spend approval is absent
    const allPrecheck = mod.prevalidateNscPlatforms(
      ['linux', 'macos', 'windows'],
      { installed: true, authenticated: true, authDetail: 'ok' },
      {},
    );
    assert.equal(allPrecheck.ok, false);
    assert.ok(allPrecheck.blockers.some((b) => b.includes('macos/arm64:6x14')));

    const linuxOnlyPrecheck = mod.prevalidateNscPlatforms(
      ['linux'],
      { installed: true, authenticated: true, authDetail: 'ok' },
      {},
    );
    assert.equal(linuxOnlyPrecheck.ok, true);

    // 6. Unauthenticated `--runner nsc --platform all` fails closed immediately with 0 VMs created
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-nsc-unauth-'));
    try {
      const unauthRes = spawnSync(
        process.execPath,
        [REMOTE_CI_SCRIPT, '--runner', 'nsc', '--platform', 'all', '--skip-ui', '--skip-dist', '--json'],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          timeout: 20_000,
          env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: path.join(fakeHome, '.config') },
        },
      );
      assert.equal(unauthRes.status, 1);
      const unauthJson = JSON.parse(unauthRes.stdout) as {
        ok: boolean;
        stages: { 'stage-3-tauri-native'?: { blocked?: boolean; createdInstances?: string[] } };
      };
      assert.equal(unauthJson.ok, false);
      assert.equal(unauthJson.stages['stage-3-tauri-native']?.blocked, true);
      assert.deepEqual(unauthJson.stages['stage-3-tauri-native']?.createdInstances, []);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('validates .github/workflows/desktop-cross-platform.yml 3-OS matrix, NO_STRIP, taiki-e/install-action, build:sidecar & uploads', () => {
    assert.equal(fs.existsSync(WORKFLOW_FILE), true, 'Missing .github/workflows/desktop-cross-platform.yml');
    const yml = fs.readFileSync(WORKFLOW_FILE, 'utf8');

    assert.doesNotMatch(yml, /^    if: .*matrix\./m);
    assert.ok(yml.includes('["linux","macos","windows"]'));
    assert.doesNotMatch(yml, /["']macos-15["']/);
    assert.ok(yml.includes("inputs.macos_runner || vars.LEAF_MACOS_RUNNER || 'macos-latest'"));
    assert.ok(yml.includes('"linux":"ubuntu-24.04","windows":"windows-2022"'));
    assert.ok(yml.includes('"linux":"x86_64-unknown-linux-gnu","macos":"aarch64-apple-darwin","windows":"x86_64-pc-windows-msvc"'));
    assert.ok(yml.includes('"linux":"deb,appimage","macos":"app","windows":"nsis"'));

    assert.match(yml, /node-version:\s*['"]24['"]/);
    const toolchain = fs.readFileSync(path.join(REPO_ROOT, 'rust-toolchain.toml'), 'utf8');
    assert.match(toolchain, /^channel\s*=\s*"\d+\.\d+\.\d+"\s*$/m);
    for (const file of ['ci.yml', 'platform-matrix.yml', 'desktop-cross-platform.yml']) {
      const workflow = fs.readFileSync(path.join(path.dirname(WORKFLOW_FILE), file), 'utf8');
      const install = workflow.search(/^\s*rustup toolchain install\s*$/m);
      assert.ok(install >= 0 && install < workflow.indexOf('cargo check'), file);
      assert.doesNotMatch(workflow, /rust-toolchain@stable/);
    }
    assert.match(yml, /rustup target add "\$TAURI_TARGET"/);
    assert.match(yml, /uses:\s*taiki-e\/install-action@[0-9a-f]{40} # v2\b/);
    assert.match(yml, /tool:\s*tauri-cli/);
    assert.match(yml, /libwebkit2gtk-4\.1-dev/);
    assert.match(yml, /libayatana-appindicator3-dev/);
    assert.match(yml, /APPIMAGE_EXTRACT_AND_RUN:\s*['"]1['"]/);
    assert.match(yml, /NO_STRIP:\s*['"]true['"]/);
    assert.match(yml, /COPYFILE_DISABLE:\s*['"]1['"]/);
    assert.match(yml, /desktop-file-utils/);
    assert.match(yml, /xdg-utils/);
    assert.match(yml, /squashfs-tools/);
    assert.match(yml, /npm --prefix apps\/desktop run build:sidecar/);
    assert.match(yml, /test -s apps\/desktop\/boot\/index.html/);
    assert.match(yml, /fail-fast:\s*false/);
    const consoleInstall = yml.indexOf('npm ci --no-audit');
    assert.ok(consoleInstall >= 0 && consoleInstall < yml.indexOf('npm run build:dist'),
      'Install workspace esbuild before building the required ctx bundle');
    assert.match(yml, /npm --prefix apps\/console run build/);
    assert.match(yml, /npm --prefix apps\/desktop run stage:runtime/);
    assert.match(yml, /node scripts\/ci-desktop-remote\.mjs --smoke-only --json/);
    assert.match(yml, /cargo test (?:--locked )?--manifest-path apps\/desktop\/src-tauri\/Cargo\.toml/);
    assert.match(yml, /buildTauriBuildConfigOverride/);
    assert.ok(yml.includes('cargo tauri build --no-sign --target ${{ env.TAURI_TARGET }} --config .tauri-ci-config.json --bundles ${{ env.TAURI_BUNDLES }} -- --locked'));
    assert.ok(yml.includes('prepare-tauri-build.mjs --node-only --target "${{ env.TAURI_TARGET }}"'));
    assert.ok(yml.includes('--sha "$LEAF_DESKTOP_BUILD_SHA"'));
    assert.ok(yml.includes('macosBundleLines(version, configJson)'));

    for (const ext of [/\.AppImage/, /\.deb/, /\.dmg/, /\.app/, /-setup\.exe/]) {
      assert.match(yml, ext);
    }
  });

  it('bundles standalone sidecar to /tmp outside monorepo, completes 6/6 JSON-RPC 2.0 round-trips, and rejects unsafe Windows Named Pipes server-side', async () => {
    // 1. Server-side Windows Named Pipe fail-closed validation parity
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3620-pipe-'));
    const host = new DesktopSidecarHost({
      nodeId: 'node-i3620-pipe',
      homeDir: tmpHome,
      env: { HOME: tmpHome, PATH: '' },
      enableHotReloadWatcher: false,
      scanOptions: { skipLocalModels: true },
    });
    try {
      const unsafeServer = new DesktopIpcServer({
        host,
        socketPath: '\\\\.\\pipe\\..\\traversal-evil',
      });
      await assert.rejects(() => unsafeServer.start(), /Refusing unsafe Windows Named Pipe/);

      const epWin = resolveDesktopIpcEndpoint({
        homeDir: 'C:\\Users\\Alice\\',
        env: {},
        platform: 'win32',
        role: 'sidecar',
      });
      assert.equal(epWin.kind, 'windows-pipe');
      assert.equal(validateWindowsNamedPipeAddress(epWin.address).ok, true);
    } finally {
      await host.close();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }

    // 2. Live standalone-bundle sidecar E2E smoke test copied into isolated /tmp outside monorepo
    // An inherited data path can be read-only. A regular file is never a
    // usable directory, even for privileged test runners.
    const smokeEnv = { ...process.env, LEAF_DATA_DIR: REMOTE_CI_SCRIPT, XDG_DATA_HOME: REMOTE_CI_SCRIPT };
    const smokeRes = spawnSync(
      process.execPath,
      [REMOTE_CI_SCRIPT, '--smoke-only', '--json'],
      { cwd: REPO_ROOT, env: smokeEnv, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(smokeRes.status, 0, `smoke-only exited ${smokeRes.status}: ${smokeRes.stderr}`);
    const smokeJson = JSON.parse(smokeRes.stdout) as {
      ok: boolean;
      stages: {
        'stage-4-sidecar-ipc-e2e-smoke': {
          ok: boolean;
          standaloneBundle: boolean;
          bundleBytes: number;
          isolatedCwd: string;
          rpcCount: number;
          rpcResults: Record<string, Record<string, unknown>>;
        };
      };
    };
    assert.equal(smokeJson.ok, true);
    const s4 = smokeJson.stages['stage-4-sidecar-ipc-e2e-smoke'];
    assert.equal(s4.ok, true);
    assert.equal(s4.standaloneBundle, true);
    assert.ok(s4.bundleBytes > 50_000, `Unexpected tiny sidecar bundle: ${s4.bundleBytes}`);
    assert.equal(s4.isolatedCwd.startsWith(REPO_ROOT), false, 'Standalone smoke must run outside monorepo');
    assert.equal(s4.rpcCount, 6);
    assert.equal(s4.rpcResults['sidecar.ping']?.ok, true);
    assert.equal(s4.rpcResults['leaf_desktop_get_capability_config']?.panicEngaged, false);
    assert.equal(s4.rpcResults['leaf_desktop_pause_node']?.paused, true);
    assert.equal(s4.rpcResults['leaf_desktop_panic_stop']?.engaged, true);
    assert.equal(s4.rpcResults['sidecar.window_close_requested']?.hidden, true);
  });

  it('waitForChildCleanExit handles already-exited/signalled/SIGTERM-ignoring children (escalating to SIGKILL) and runLiveSidecarJsonRpcSmoke never leaks temp dirs on setup error', async () => {
    const mod = (await import(pathToFileURL(REMOTE_CI_SCRIPT).href)) as {
      waitForChildCleanExit: (
        child: ReturnType<typeof spawn>,
        opts?: { timeoutMs?: number; killGraceMs?: number },
      ) => Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }>;
      runLiveSidecarJsonRpcSmoke: (overrides?: {
        bundleDesktopSidecar?: (entry: string) => Promise<{ bytes: number }>;
        tmpRoot?: string;
      }) => Promise<unknown>;
    };

    // 1. Already-exited child resolves immediately without hanging
    const alreadyDead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise<void>((resolve) => alreadyDead.once('exit', () => resolve()));
    assert.equal(alreadyDead.exitCode, 0);
    const fastOutcome = await mod.waitForChildCleanExit(alreadyDead, { timeoutMs: 2_000 });
    assert.deepEqual(fastOutcome, { code: 0, signal: null, timedOut: false });

    // 2. Non-zero exit code is faithfully reported
    const failChild = spawn(process.execPath, ['-e', 'process.exit(7)'], { stdio: 'ignore' });
    const failOutcome = await mod.waitForChildCleanExit(failChild, { timeoutMs: 2_000 });
    assert.deepEqual(failOutcome, { code: 7, signal: null, timedOut: false });

    // 3. Child ignoring SIGTERM times out and is escalated to SIGKILL (timedOut=true, signal='SIGKILL')
    const stubborn = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);'],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise<void>((resolve) => {
      stubborn.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('READY')) resolve();
      });
    });
    const killedOutcome = await mod.waitForChildCleanExit(stubborn, { timeoutMs: 120, killGraceMs: 120 });
    assert.equal(killedOutcome.timedOut, true);
    // Windows terminates immediately on SIGTERM. There is no handler escalation.
    assert.equal(killedOutcome.signal, process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');

    // 4. Temp dirs created inside runLiveSidecarJsonRpcSmoke are cleaned up if bundleDesktopSidecar throws
    const sandboxTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'i3655-smoke-leak-'));
    try {
      await assert.rejects(
        () =>
          mod.runLiveSidecarJsonRpcSmoke({
            tmpRoot: sandboxTmp,
            bundleDesktopSidecar: async () => {
              throw new Error('simulated_bundle_setup_failure');
            },
          }),
        /simulated_bundle_setup_failure/,
      );
      assert.deepEqual(
        fs.readdirSync(sandboxTmp),
        [],
        'runLiveSidecarJsonRpcSmoke MUST NOT leak leaf-standalone-sidecar-* or leaf-ci-smoke-* temp dirs on setup error',
      );
    } finally {
      fs.rmSync(sandboxTmp, { recursive: true, force: true });
    }
  });
});
