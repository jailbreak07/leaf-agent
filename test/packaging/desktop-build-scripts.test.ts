import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const LOCAL_RUNNER_PATH = path.join(REPO_ROOT, 'scripts', 'lib', 'desktop-local-runner.mjs');
const CI_REMOTE_PATH = path.join(REPO_ROOT, 'scripts', 'ci-desktop-remote.mjs');

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Local desktop build scripts hardening', () => {
  it('desktop-local-runner.mjs persists cargo-bin in local container cache mounts while staying backwards-compatible', async () => {
    const localRunner = await import(pathToFileURL(LOCAL_RUNNER_PATH).href);
    const cacheLayout = localRunner.resolveLocalCacheLayout(
      { XDG_CACHE_HOME: '/tmp/podman-leaf-build/cache' },
      '/tmp/podman-leaf-build',
    );
    assert.equal(cacheLayout.baseDir, '/tmp/podman-leaf-build/cache/leaf-desktop-ci');
    assert.equal(cacheLayout.cargoBin, '/tmp/podman-leaf-build/cache/leaf-desktop-ci/cargo-bin');

    const spec = localRunner.buildLocalContainerRunSpec('linux', {}, {
      engine: 'podman',
      engineBin: '/usr/bin/podman',
      useCgroupfs: true,
      stagingWorkspaceDir: '/tmp/stage',
      outDir: '/tmp/out',
      cacheLayout,
      env: {},
    });
    assert.ok(spec.mounts.includes('/tmp/podman-leaf-build/cache/leaf-desktop-ci/cargo-bin:/root/.cargo/bin'));

    const legacySpec = localRunner.buildLocalContainerRunSpec('linux', {}, {
      engine: 'podman',
      stagingWorkspaceDir: '/tmp/stage',
      outDir: '/tmp/out',
      cacheLayout: {
        baseDir: '/tmp/cache',
        cargoRegistry: '/tmp/cache/cargo-registry',
        cargoGit: '/tmp/cache/cargo-git',
        rustup: '/tmp/cache/rustup',
        xwinCache: '/tmp/cache/xwin-cache',
        targetLinux: '/tmp/cache/target-linux',
        targetWindows: '/tmp/cache/target-windows',
      },
      env: {},
    });
    assert.ok(!legacySpec.mounts.some((m: string) => m.endsWith(':/root/.cargo/bin')));
  });

  it('ci-desktop-remote.mjs supports --artifacts-out-dir and writes unified SHA256SUMS.txt + release-summary.json', async (t) => {
    const ciMod = await import(pathToFileURL(CI_REMOTE_PATH).href);
    const parsed = ciMod.parseCliArgs([
      '--platform',
      'linux',
      '--runner',
      'local',
      '--artifacts-out-dir',
      '/tmp/custom-release-out',
    ]);
    assert.equal(parsed.runner, 'local');
    assert.equal(parsed.artifactsOutDir, '/tmp/custom-release-out');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-summary-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const artifactsOutDir = path.join(tmpDir, 'artifacts');
    const makePlatformTar = (platform: string, files: Record<string, string>) => {
      const stage = path.join(tmpDir, `stage-${platform}`);
      fs.mkdirSync(stage, { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(stage, name), content);
      }
      const tarPath = path.join(tmpDir, `desktop-artifacts-${platform}.tar.gz`);
      execFileSync('tar', ['-czf', tarPath, '-C', stage, '.']);
      return tarPath;
    };

    const linuxTar = makePlatformTar('linux', {
      'Leaf Agent_0.1.2+202612201342.abcd1234_amd64.deb': 'deb-bytes',
      'Leaf Agent_0.1.2_amd64.AppImage': 'appimage-bytes',
    });
    const winTar = makePlatformTar('windows', {
      'Leaf Agent_0.1.2_x64-setup.exe': 'exe-bytes',
    });

    const stage3 = await ciMod.runStage3DesktopBuild(
      ['linux', 'windows'],
      {
        runner: 'local',
        localBackend: 'container',
        artifactsOutDir,
        buildSha: 'abcd1234',
      },
      {
        env: { XDG_CACHE_HOME: path.join(tmpDir, 'cache') },
        homeDir: tmpDir,
        containerProbe: {
          ok: true,
          blocked: false,
          engine: 'podman',
          engineBin: '/usr/bin/podman',
          version: 'podman version 5.0.0',
          useCgroupfs: true,
          sandboxNestedUsernsBlocked: false,
        },
        packWorkspaceArchive: async (outTar: string) => {
          const wsStage = path.join(tmpDir, 'ws-stage');
          fs.mkdirSync(wsStage, { recursive: true });
          fs.writeFileSync(path.join(wsStage, 'README.md'), 'leaf');
          execFileSync('tar', ['-czf', outTar, '-C', wsStage, '.']);
        },
        runAsyncCommand: async (bin: string, args: string[]) => {
          if (bin === 'tar') {
            execFileSync('tar', args);
            return { ok: true, status: 0, stdoutTail: '', stderrTail: '', durationMs: 1 };
          }
          const outMount = args.find((a) => a.endsWith(':/out'));
          assert.ok(outMount);
          const hostOutDir = outMount.slice(0, -':/out'.length);
          const isWin = args.some((a) => a.includes('target-windows'));
          const srcTar = isWin ? winTar : linuxTar;
          const destName = isWin ? 'desktop-artifacts-windows.tar.gz' : 'desktop-artifacts-linux.tar.gz';
          fs.copyFileSync(srcTar, path.join(hostOutDir, destName));
          return { ok: true, status: 0, stdoutTail: 'ok', stderrTail: '', durationMs: 5 };
        },
      },
    );

    assert.equal(stage3.ok, true, JSON.stringify(stage3));
    assert.equal(stage3.sha256SumsPath, path.join(artifactsOutDir, 'SHA256SUMS.txt'));
    assert.equal(stage3.summaryPath, path.join(artifactsOutDir, 'release-summary.json'));
    assert.ok(fs.existsSync(stage3.sha256SumsPath));
    assert.ok(fs.existsSync(stage3.summaryPath));

    const sumsText = fs.readFileSync(stage3.sha256SumsPath, 'utf8');
    assert.match(sumsText, new RegExp(`${sha256Hex(Buffer.from('deb-bytes'))}  linux/Leaf Agent_0\\.1\\.2\\+202612201342\\.abcd1234_amd64\\.deb`));
    assert.match(sumsText, new RegExp(`${sha256Hex(Buffer.from('appimage-bytes'))}  linux/Leaf Agent_0\\.1\\.2_amd64\\.AppImage`));
    assert.match(sumsText, new RegExp(`${sha256Hex(Buffer.from('exe-bytes'))}  windows/Leaf Agent_0\\.1\\.2_x64-setup\\.exe`));

    if (process.platform === 'linux') {
      const verifyOut = execFileSync('sha256sum', ['-c', 'SHA256SUMS.txt'], {
        cwd: artifactsOutDir,
        encoding: 'utf8',
      });
      assert.match(verifyOut, /OK/);
    }

    const summary = JSON.parse(fs.readFileSync(stage3.summaryPath, 'utf8'));
    assert.equal(summary.runner, 'local');
    assert.equal(summary.buildSha, 'abcd1234');
    assert.equal(summary.installerCount, 3);
    assert.deepEqual(Object.keys(summary.platforms).sort(), ['linux', 'windows']);
  });
});
