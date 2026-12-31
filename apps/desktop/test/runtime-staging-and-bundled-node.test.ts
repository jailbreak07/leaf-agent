import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { makeTempDirSync as makeTempDir } from './helpers/tmp.ts';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DIST_BUILD_META_REL, REQUIRED_GATEWAY_ASSETS, REQUIRED_HARNESS_BINS, REQUIRED_LEGAL_NOTICES, REQUIRED_RUNNER_PROMPTS, matchesNativeBinaryForTarget, matchesPackagePlatform, pruneStagedRuntime, resolveLocalRuntimeDependencyPlan, stageBundledSkills, stageGatewayAssets, stageHarnessBins, stageLegalNotices, stageLocalRuntime, stageRunnerPrompts, stageRuntimeNodeModules, verifySharedDesktopResources, verifyStagedGatewayAssets, verifyStagedHarnessBins, verifyStagedLegalNotices, verifyStagedNodeModulesNativeBinaries, verifyStagedRunnerPrompts, verifyStagedSidecarBundle } from '../scripts/stage-local-runtime.mjs';
import { resolveLeafProcBinary, resolveLeafRuntimeRoot } from '../../../packages/platform/src/index.ts';
import { resolveEsbuild } from '../scripts/bundle-sidecar.mjs';
import { spawnSync } from 'node:child_process';
import { computeFileSha256, getNodeArchiveSpec, normalizeNodeBundleTarget, parsePrepareCliArgs, parseShasums256, prepareBundledNode, resolveBundledNodeVersion, resolveNodeBundleTarget, resolveNodeCacheDir, shouldSkipNodeBundle, verifyFileSha256 } from '../scripts/prepare-tauri-build.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..', '..');

describe('Bundled Gateway offline Chart.js asset staging & fail-closed verification', () => {
  it('stages packages/gateway/assets/chart.umd.js non-empty and byte-identical to repo source, aligned with static-console.ts', () => {
    const srcChartPath = path.join(REPO_ROOT, 'packages', 'gateway', 'assets', 'chart.umd.js');
    assert.equal(
      fs.existsSync(srcChartPath),
      true,
      'repo source packages/gateway/assets/chart.umd.js must exist',
    );
    const srcChartBytes = fs.readFileSync(srcChartPath);
    assert.ok(
      srcChartBytes.length > 0,
      'repo source packages/gateway/assets/chart.umd.js must be non-empty',
    );
    assert.ok(
      REQUIRED_GATEWAY_ASSETS.includes('chart.umd.js'),
      'REQUIRED_GATEWAY_ASSETS must include chart.umd.js',
    );

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3865-gateway-assets-'));
    try {
      const stagedDir = path.join(tmp, 'runtime');
      const cliReady = fs.existsSync(path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'leaf.js'));
      const consoleReady = fs.existsSync(
        path.join(REPO_ROOT, 'apps', 'console', 'dist', 'index.html'),
      );

      if (cliReady && consoleReady) {
        const res = stageLocalRuntime(stagedDir);
        assert.ok(
          res.stagedGatewayAssets.includes('chart.umd.js'),
          `stageLocalRuntime must report chart.umd.js in stagedGatewayAssets: ${JSON.stringify(res.stagedGatewayAssets)}`,
        );
      } else {
        const copied = stageGatewayAssets(stagedDir);
        assert.ok(copied.fileCount >= REQUIRED_GATEWAY_ASSETS.length);
        assert.ok(copied.totalBytes >= srcChartBytes.length);
        pruneStagedRuntime(stagedDir);
        const verified = verifyStagedGatewayAssets(stagedDir);
        assert.ok(verified.includes('chart.umd.js'));
      }

      const dstChartPath = path.join(stagedDir, 'packages', 'gateway', 'assets', 'chart.umd.js');
      assert.equal(
        fs.existsSync(dstChartPath),
        true,
        'staged runtime missing packages/gateway/assets/chart.umd.js',
      );
      const dstChartBytes = fs.readFileSync(dstChartPath);
      assert.ok(
        dstChartBytes.length > 0,
        'staged packages/gateway/assets/chart.umd.js must be non-empty',
      );
      assert.equal(
        Buffer.compare(dstChartBytes, srcChartBytes),
        0,
        'staged packages/gateway/assets/chart.umd.js must match repo source byte-for-byte',
      );

      // Verify exact path alignment with packages/gateway/src/routes/static-console.ts:
      // path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets')
      const resolvedFromStagedRoute = path.resolve(
        path.join(stagedDir, 'packages', 'gateway', 'dist', 'routes'),
        '..',
        '..',
        'assets',
        'chart.umd.js',
      );
      assert.equal(resolvedFromStagedRoute, dstChartPath);

      // Hard negative fail-closed checks: missing dir, missing chart.umd.js, and 0-byte chart.umd.js
      const noAssetsDir = path.join(tmp, 'no-assets-dir');
      fs.mkdirSync(noAssetsDir, { recursive: true });
      assert.throws(
        () => verifyStagedGatewayAssets(noAssetsDir),
        /missing packages\/gateway\/assets directory/,
      );

      const missingChartDir = path.join(tmp, 'missing-chart');
      fs.mkdirSync(path.join(missingChartDir, 'packages', 'gateway', 'assets'), {
        recursive: true,
      });
      assert.throws(
        () => verifyStagedGatewayAssets(missingChartDir),
        /missing packages[/\\]gateway[/\\]assets[/\\]chart\.umd\.js/,
      );

      const emptyChartDir = path.join(tmp, 'empty-chart');
      fs.mkdirSync(path.join(emptyChartDir, 'packages', 'gateway', 'assets'), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(emptyChartDir, 'packages', 'gateway', 'assets', 'chart.umd.js'),
        '',
      );
      assert.throws(
        () => verifyStagedGatewayAssets(emptyChartDir),
        /missing packages[/\\]gateway[/\\]assets[/\\]chart\.umd\.js/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Bundled Runner system prompts & sidecar chunk completeness verification', () => {
  it('stages packages/runner/prompts/*.md byte-identical to repo source and fails closed when missing', () => {
    const srcRootPromptPath = path.join(REPO_ROOT, 'packages', 'runner', 'prompts', 'root-system-prompt.md');
    assert.equal(fs.existsSync(srcRootPromptPath), true, 'repo source root-system-prompt.md must exist');
    const srcRootPromptBytes = fs.readFileSync(srcRootPromptPath);
    assert.ok(srcRootPromptBytes.length > 0);
    assert.ok(REQUIRED_RUNNER_PROMPTS.includes('root-system-prompt.md'));
    assert.ok(REQUIRED_RUNNER_PROMPTS.includes('worker-system-prompt.md'));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3727-runner-prompts-'));
    try {
      const stagedDir = path.join(tmp, 'runtime');
      const cliReady = fs.existsSync(path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'leaf.js'));
      const consoleReady = fs.existsSync(path.join(REPO_ROOT, 'apps', 'console', 'dist', 'index.html'));

      if (cliReady && consoleReady) {
        const res = stageLocalRuntime(stagedDir);
        assert.ok(
          res.stagedRunnerPrompts.includes('root-system-prompt.md'),
          `stageLocalRuntime must report root-system-prompt.md: ${JSON.stringify(res.stagedRunnerPrompts)}`,
        );
        assert.ok(
          res.stagedRunnerPrompts.includes('worker-system-prompt.md'),
          `stageLocalRuntime must report worker-system-prompt.md: ${JSON.stringify(res.stagedRunnerPrompts)}`,
        );
      } else {
        const copied = stageRunnerPrompts(stagedDir);
        assert.ok(copied.fileCount >= REQUIRED_RUNNER_PROMPTS.length);
        pruneStagedRuntime(stagedDir);
        const verified = verifyStagedRunnerPrompts(stagedDir);
        assert.ok(verified.includes('root-system-prompt.md'));
        assert.ok(verified.includes('worker-system-prompt.md'));
      }

      const dstRootPromptPath = path.join(stagedDir, 'packages', 'runner', 'prompts', 'root-system-prompt.md');
      assert.equal(fs.existsSync(dstRootPromptPath), true);
      assert.equal(Buffer.compare(fs.readFileSync(dstRootPromptPath), srcRootPromptBytes), 0);

      // Verify path alignment with packages/runner/src/prompt-builder.ts:
      // path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../prompts')
      const resolvedFromRunnerDist = path.resolve(
        path.join(stagedDir, 'packages', 'runner', 'dist'),
        '../prompts',
        'root-system-prompt.md',
      );
      assert.equal(resolvedFromRunnerDist, dstRootPromptPath);

      // Fail closed on missing directory, missing file, and empty file
      const noPromptsDir = path.join(tmp, 'no-prompts-dir');
      fs.mkdirSync(noPromptsDir, { recursive: true });
      assert.throws(() => verifyStagedRunnerPrompts(noPromptsDir), /missing packages\/runner\/prompts directory/);

      const missingRootPromptDir = path.join(tmp, 'missing-root-prompt');
      fs.mkdirSync(path.join(missingRootPromptDir, 'packages', 'runner', 'prompts'), { recursive: true });
      assert.throws(
        () => verifyStagedRunnerPrompts(missingRootPromptDir),
        /missing packages[/\\]runner[/\\]prompts[/\\]root-system-prompt\.md/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('verifyStagedSidecarBundle recursively verifies direct and transitive chunk-*.mjs references and fails closed on missing chunks', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3727-sidecar-chunks-'));
    try {
      const sidecarDir = path.join(tmp, 'resources', 'sidecar');
      fs.mkdirSync(sidecarDir, { recursive: true });
      const entry = path.join(sidecarDir, 'ipc-transport.mjs');
      const chunkA = path.join(sidecarDir, 'chunk-a-1111.mjs');
      const chunkB = path.join(sidecarDir, 'chunk-b-2222.mjs');

      fs.writeFileSync(entry, 'import { a } from "./chunk-a-1111.mjs";\nexport const run = () => a;\n');
      fs.writeFileSync(chunkA, 'export const a = () => import("./chunk-b-2222.mjs");\n');
      fs.writeFileSync(chunkB, 'export const b = 42;\n');

      const ok = verifyStagedSidecarBundle(entry, tmp);
      assert.deepEqual(ok.referencedChunks, ['chunk-a-1111.mjs', 'chunk-b-2222.mjs']);

      // Missing transitive chunk fails closed
      fs.unlinkSync(chunkB);
      assert.throws(
        () => verifyStagedSidecarBundle(entry, tmp),
        /references missing chunk \.\/chunk-b-2222\.mjs/,
      );

      // Empty chunk fails closed
      fs.writeFileSync(chunkB, '');
      assert.throws(
        () => verifyStagedSidecarBundle(entry, tmp),
        /references missing chunk \.\/chunk-b-2222\.mjs/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function copyDirRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function materializeEnvelopeLauncherLayout(runtimeRoot: string): string {
  fs.mkdirSync(runtimeRoot, { recursive: true });
  fs.writeFileSync(
    path.join(runtimeRoot, 'package.json'),
    JSON.stringify({ name: 'leaf-i4136-test-runtime', private: true, type: 'module' }) + '\n',
    'utf8',
  );

  const builtLauncher = path.join(REPO_ROOT, 'packages', 'harness', 'dist', 'oar', 'envelope-launcher.js');
  const builtPlatformDir = path.join(REPO_ROOT, 'packages', 'platform', 'dist');
  const builtCliChunksDir = path.join(REPO_ROOT, 'packages', 'cli', 'dist', '_chunks');
  if (fs.existsSync(builtLauncher) && fs.existsSync(builtPlatformDir)) {
    copyDirRecursive(
      path.join(REPO_ROOT, 'packages', 'harness', 'dist'),
      path.join(runtimeRoot, 'packages', 'harness', 'dist'),
    );
    copyDirRecursive(
      builtPlatformDir,
      path.join(runtimeRoot, 'packages', 'platform', 'dist'),
    );
    if (fs.existsSync(builtCliChunksDir)) {
      copyDirRecursive(
        builtCliChunksDir,
        path.join(runtimeRoot, 'packages', 'cli', 'dist', '_chunks'),
      );
    }
    return path.join(runtimeRoot, 'packages', 'harness', 'dist', 'oar', 'envelope-launcher.js');
  }

  const dstOarDir = path.join(runtimeRoot, 'packages', 'harness', 'src', 'oar');
  fs.mkdirSync(dstOarDir, { recursive: true });
  for (const fileName of ['envelope-launcher.ts', 'sandbox-policy.ts']) {
    fs.copyFileSync(
      path.join(REPO_ROOT, 'packages', 'harness', 'src', 'oar', fileName),
      path.join(dstOarDir, fileName),
    );
  }
  copyDirRecursive(
    path.join(REPO_ROOT, 'packages', 'platform', 'src'),
    path.join(runtimeRoot, 'packages', 'platform', 'src'),
  );
  return path.join(dstOarDir, 'envelope-launcher.ts');
}

describe('Bundled @leaf/harness OAR envelope launcher bin staging & verification', () => {
  it('stages packages/harness/bin/leaf-oar-launcher(.cmd) byte-identical with POSIX 0755 and fail-closed verification', () => {
    assert.ok(
      REQUIRED_HARNESS_BINS.includes('leaf-oar-launcher'),
      'REQUIRED_HARNESS_BINS must include leaf-oar-launcher',
    );
    assert.ok(
      REQUIRED_HARNESS_BINS.includes('leaf-oar-launcher.cmd'),
      'REQUIRED_HARNESS_BINS must include leaf-oar-launcher.cmd',
    );

    const srcPosixPath = path.join(REPO_ROOT, 'packages', 'harness', 'bin', 'leaf-oar-launcher');
    const srcWinPath = path.join(REPO_ROOT, 'packages', 'harness', 'bin', 'leaf-oar-launcher.cmd');
    assert.equal(fs.existsSync(srcPosixPath), true, 'repo source leaf-oar-launcher must exist');
    assert.equal(fs.existsSync(srcWinPath), true, 'repo source leaf-oar-launcher.cmd must exist');
    const srcPosixBytes = fs.readFileSync(srcPosixPath);
    const srcWinBytes = fs.readFileSync(srcWinPath);
    assert.ok(srcPosixBytes.length > 0, 'repo source leaf-oar-launcher must be non-empty');
    assert.ok(srcWinBytes.length > 0, 'repo source leaf-oar-launcher.cmd must be non-empty');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4136-harness-bins-'));
    try {
      const stagedDir = path.join(tmp, 'runtime');
      const cliReady = fs.existsSync(path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'leaf.js'));
      const consoleReady = fs.existsSync(
        path.join(REPO_ROOT, 'apps', 'console', 'dist', 'index.html'),
      );

      if (cliReady && consoleReady) {
        const res = stageLocalRuntime(stagedDir);
        assert.ok(
          res.stagedHarnessBins.includes('leaf-oar-launcher'),
          `stageLocalRuntime must report leaf-oar-launcher: ${JSON.stringify(res.stagedHarnessBins)}`,
        );
        assert.ok(
          res.stagedHarnessBins.includes('leaf-oar-launcher.cmd'),
          `stageLocalRuntime must report leaf-oar-launcher.cmd: ${JSON.stringify(res.stagedHarnessBins)}`,
        );
      } else {
        const copied = stageHarnessBins(stagedDir);
        assert.ok(copied.fileCount >= REQUIRED_HARNESS_BINS.length);
        assert.ok(copied.totalBytes >= srcPosixBytes.length + srcWinBytes.length);
        pruneStagedRuntime(stagedDir);
        const verified = verifyStagedHarnessBins(stagedDir);
        assert.ok(verified.includes('leaf-oar-launcher'));
        assert.ok(verified.includes('leaf-oar-launcher.cmd'));
      }

      const dstPosixPath = path.join(stagedDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher');
      const dstWinPath = path.join(stagedDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher.cmd');
      assert.equal(fs.existsSync(dstPosixPath), true, 'staged runtime missing leaf-oar-launcher');
      assert.equal(fs.existsSync(dstWinPath), true, 'staged runtime missing leaf-oar-launcher.cmd');
      assert.equal(
        Buffer.compare(fs.readFileSync(dstPosixPath), srcPosixBytes),
        0,
        'staged leaf-oar-launcher must match repo source byte-for-byte',
      );
      assert.equal(
        Buffer.compare(fs.readFileSync(dstWinPath), srcWinBytes),
        0,
        'staged leaf-oar-launcher.cmd must match repo source byte-for-byte',
      );

      if (process.platform !== 'win32') {
        const mode = fs.statSync(dstPosixPath).mode & 0o777;
        assert.equal(
          mode,
          0o755,
          `staged leaf-oar-launcher must have POSIX 0755 permissions, got 0${mode.toString(8)}`,
        );
        fs.accessSync(dstPosixPath, fs.constants.X_OK);

        // Even if a source checkout stripped +x (0644), stageHarnessBins must restore 0755.
        const strippedSrcDir = path.join(tmp, 'stripped-src-bin');
        fs.mkdirSync(strippedSrcDir, { recursive: true });
        fs.writeFileSync(path.join(strippedSrcDir, 'leaf-oar-launcher'), srcPosixBytes);
        fs.writeFileSync(path.join(strippedSrcDir, 'leaf-oar-launcher.cmd'), srcWinBytes);
        fs.chmodSync(path.join(strippedSrcDir, 'leaf-oar-launcher'), 0o644);
        const restoredOut = path.join(tmp, 'restored-runtime');
        stageHarnessBins(restoredOut, strippedSrcDir);
        const restoredMode =
          fs.statSync(path.join(restoredOut, 'packages', 'harness', 'bin', 'leaf-oar-launcher'))
            .mode & 0o777;
        assert.equal(restoredMode, 0o755);
      }

      // Hard negative fail-closed checks
      const noBinDir = path.join(tmp, 'no-bin-dir');
      fs.mkdirSync(noBinDir, { recursive: true });
      assert.throws(
        () => verifyStagedHarnessBins(noBinDir),
        /missing packages\/harness\/bin directory/,
      );

      const missingPosixDir = path.join(tmp, 'missing-posix');
      fs.mkdirSync(path.join(missingPosixDir, 'packages', 'harness', 'bin'), { recursive: true });
      fs.writeFileSync(
        path.join(missingPosixDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher.cmd'),
        srcWinBytes,
      );
      assert.throws(
        () => verifyStagedHarnessBins(missingPosixDir),
        /missing packages[/\\]harness[/\\]bin[/\\]leaf-oar-launcher/,
      );

      const missingWinDir = path.join(tmp, 'missing-win');
      stageHarnessBins(missingWinDir);
      fs.unlinkSync(path.join(missingWinDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher.cmd'));
      assert.throws(
        () => verifyStagedHarnessBins(missingWinDir),
        /missing packages[/\\]harness[/\\]bin[/\\]leaf-oar-launcher\.cmd/,
      );

      const emptyPosixDir = path.join(tmp, 'empty-posix');
      fs.mkdirSync(path.join(emptyPosixDir, 'packages', 'harness', 'bin'), { recursive: true });
      fs.writeFileSync(
        path.join(emptyPosixDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher'),
        '',
      );
      fs.writeFileSync(
        path.join(emptyPosixDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher.cmd'),
        srcWinBytes,
      );
      assert.throws(
        () => verifyStagedHarnessBins(emptyPosixDir),
        /missing packages[/\\]harness[/\\]bin[/\\]leaf-oar-launcher/,
      );

      if (process.platform !== 'win32') {
        for (const badMode of [0o644, 0o750]) {
          const nonExecDir = path.join(tmp, `non-exec-${badMode.toString(8)}`);
          fs.mkdirSync(path.join(nonExecDir, 'packages', 'harness', 'bin'), { recursive: true });
          fs.writeFileSync(
            path.join(nonExecDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher'),
            srcPosixBytes,
          );
          fs.writeFileSync(
            path.join(nonExecDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher.cmd'),
            srcWinBytes,
          );
          fs.chmodSync(
            path.join(nonExecDir, 'packages', 'harness', 'bin', 'leaf-oar-launcher'),
            badMode,
          );
          assert.throws(
            () => verifyStagedHarnessBins(nonExecDir),
            /must be POSIX executable/,
          );
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolveStaticLauncherShimPath() resolves staged shims inside an isolated staged directory and executes on POSIX', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4136-resolve-shim-'));
    try {
      // 1. Positive case: isolated staged directory outside the monorepo WITH staged packages/harness/bin/
      const stagedOkDir = path.join(tmp, 'staged-ok');
      const okLauncherEntry = materializeEnvelopeLauncherLayout(stagedOkDir);
      stageHarnessBins(stagedOkDir);
      pruneStagedRuntime(stagedOkDir);
      verifyStagedHarnessBins(stagedOkDir);

      const realStagedOk = fs.realpathSync(stagedOkDir);
      const expectedPosixShim = path.join(
        realStagedOk,
        'packages',
        'harness',
        'bin',
        'leaf-oar-launcher',
      );
      const expectedWinShim = path.join(
        realStagedOk,
        'packages',
        'harness',
        'bin',
        'leaf-oar-launcher.cmd',
      );

      const okMod = (await import(pathToFileURL(okLauncherEntry).href)) as {
        resolveStaticLauncherShimPath: (platform?: NodeJS.Platform) => string;
      };

      assert.equal(fs.realpathSync(okMod.resolveStaticLauncherShimPath('linux')), expectedPosixShim);
      assert.equal(fs.realpathSync(okMod.resolveStaticLauncherShimPath('darwin')), expectedPosixShim);
      assert.equal(fs.realpathSync(okMod.resolveStaticLauncherShimPath('win32')), expectedWinShim);
      assert.equal(
        fs.realpathSync(okMod.resolveStaticLauncherShimPath()),
        process.platform === 'win32' ? expectedWinShim : expectedPosixShim,
      );

      // On POSIX, execute the staged 0755 shim directly to verify shebang + exec bit work end-to-end.
      if (process.platform !== 'win32') {
        const probeLauncher = path.join(tmp, 'probe-launcher.mjs');
        fs.writeFileSync(
          probeLauncher,
          'process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2) }));\n',
          'utf8',
        );
        const execRes = spawnSync(expectedPosixShim, ['--envelope-check', 'i4136'], {
          encoding: 'utf8',
          env: {
            ...process.env,
            LEAF_OAR_NODE_BIN: process.execPath,
            LEAF_OAR_LAUNCHER_PATH: probeLauncher,
          },
        });
        assert.equal(
          execRes.status,
          0,
          `staged leaf-oar-launcher execution failed: stderr=${execRes.stderr}`,
        );
        assert.deepEqual(JSON.parse(execRes.stdout), {
          ok: true,
          argv: ['--envelope-check', 'i4136'],
        });
      }

      // 2. Negative regression proof: without packages/harness/bin/, isolated staged runtime fails
      //    immediately with the expected missing-shim error (nest 5 levels inside tmp so the 8-parent walk
      //    in resolveStaticLauncherShimPath never escapes tmp into shared host /tmp).
      const stagedMissingDir = path.join(tmp, 'isolated', 'a', 'b', 'c', 'd', 'staged-missing-bin');
      const brokenLauncherEntry = materializeEnvelopeLauncherLayout(stagedMissingDir);
      const brokenMod = (await import(pathToFileURL(brokenLauncherEntry).href)) as {
        resolveStaticLauncherShimPath: (platform?: NodeJS.Platform) => string;
      };
      assert.throws(
        () => brokenMod.resolveStaticLauncherShimPath('linux'),
        /Missing static OAR envelope launcher shim: packages\/harness\/bin\/leaf-oar-launcher/,
      );
      assert.throws(
        () => brokenMod.resolveStaticLauncherShimPath('win32'),
        /Missing static OAR envelope launcher shim: packages\/harness\/bin\/leaf-oar-launcher\.cmd/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function makeMockFetch(routes: Record<string, Buffer | string>, callLog: string[]) {
  return async (url: string) => {
    callLog.push(url);
    const body = routes[url];
    if (body === undefined) {
      return {
        ok: false,
        status: 404,
        statusText: 'Not Found',
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      };
    }
    const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      async arrayBuffer() {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
    };
  };
}

describe('Desktop bundled Node 24 build & staging', () => {
  it('normalizes canonical targets, Rust/Tauri triples, and env precedence', () => {
    assert.equal(normalizeNodeBundleTarget('darwin-arm64'), 'darwin-arm64');
    assert.equal(normalizeNodeBundleTarget('aarch64-apple-darwin'), 'darwin-arm64');
    assert.equal(normalizeNodeBundleTarget('x86_64-apple-darwin'), 'darwin-x64');
    assert.equal(normalizeNodeBundleTarget('x86_64-pc-windows-gnu'), 'win-x64');
    assert.equal(normalizeNodeBundleTarget('x86_64-pc-windows-msvc'), 'win-x64');
    assert.equal(normalizeNodeBundleTarget('x86_64-unknown-linux-gnu'), 'linux-x64');
    assert.equal(normalizeNodeBundleTarget('aarch64-unknown-linux-gnu'), 'linux-arm64');

    assert.throws(() => normalizeNodeBundleTarget('mips64-unknown-linux-gnu'), /Unsupported Node bundle target/);

    // Precedence: explicit target > LEAF_DESKTOP_NODE_TARGET > TAURI_ENV_TARGET_TRIPLE > host
    assert.equal(
      resolveNodeBundleTarget({
        target: 'darwin-arm64',
        env: {
          LEAF_DESKTOP_NODE_TARGET: 'win-x64',
          TAURI_ENV_TARGET_TRIPLE: 'x86_64-unknown-linux-gnu',
        },
        platform: 'linux',
        arch: 'x64',
      }),
      'darwin-arm64',
    );
    assert.equal(
      resolveNodeBundleTarget({
        env: {
          LEAF_DESKTOP_NODE_TARGET: 'x86_64-pc-windows-gnu',
          TAURI_ENV_TARGET_TRIPLE: 'x86_64-unknown-linux-gnu',
        },
        platform: 'linux',
        arch: 'x64',
      }),
      'win-x64',
    );
    assert.equal(
      resolveNodeBundleTarget({
        env: { TAURI_ENV_TARGET_TRIPLE: 'aarch64-apple-darwin' },
        platform: 'linux',
        arch: 'x64',
      }),
      'darwin-arm64',
    );
    assert.equal(
      resolveNodeBundleTarget({ env: {}, platform: 'win32', arch: 'x64' }),
      'win-x64',
    );
    assert.equal(
      resolveNodeBundleTarget({ env: {}, platform: 'linux', arch: 'arm64' }),
      'linux-arm64',
    );
  });

  it('parses CLI flags, skip switches, cache dir, and requires Node >= 24.15.0', () => {
    const cli = parsePrepareCliArgs([
      '--target',
      'x86_64-pc-windows-gnu',
      '--node-version=v24.15.0',
      '--skip-node-bundle',
      '--node-only',
    ]);
    assert.equal(cli.target, 'x86_64-pc-windows-gnu');
    assert.equal(cli.nodeVersion, 'v24.15.0');
    assert.equal(cli.skipNodeBundle, true);
    assert.equal(cli.nodeOnly, true);
    assert.equal(cli.devMode, false);

    assert.equal(shouldSkipNodeBundle(['--skip-node-bundle'], {}), true);
    assert.equal(shouldSkipNodeBundle([], { LEAF_SKIP_NODE_BUNDLE: '1' }), true);
    assert.equal(shouldSkipNodeBundle([], { LEAF_SKIP_NODE_BUNDLE: 'true' }), true);
    assert.equal(shouldSkipNodeBundle([], { LEAF_SKIP_NODE_BUNDLE: '0' }), false);
    assert.equal(shouldSkipNodeBundle([], {}), false);

    assert.equal(resolveBundledNodeVersion({ version: 'v24.15.0' }), '24.15.0');
    assert.equal(resolveBundledNodeVersion({ env: { LEAF_BUNDLED_NODE_VERSION: '24.21.0' } }), '24.21.0');
    assert.equal(resolveBundledNodeVersion({ version: '25.0.0' }), '25.0.0');
    for (const version of ['23.99.0', '24.0.0', 'v24.14.99']) {
      assert.throws(() => resolveBundledNodeVersion({ version }), /below required version 24\.15\.0/);
    }
    assert.throws(() => resolveBundledNodeVersion({ env: { LEAF_BUNDLED_NODE_VERSION: '24.14.0' } }), /below required version/);
    assert.throws(() => resolveBundledNodeVersion({ version: 'not-a-version' }), /Invalid bundled Node version/);

    assert.equal(
      resolveNodeCacheDir({ env: { LEAF_NODE_CACHE_DIR: '/tmp/custom-node-cache' } }),
      path.resolve('/tmp/custom-node-cache'),
    );
  });

  it('defaults to the desktop engine floor and its official Node archive checksums', () => {
    const version = resolveBundledNodeVersion({ env: {} });
    assert.equal(version, '24.15.0');
    const desktop = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
    assert.equal(desktop.engines.node, `>=${version}`);
    for (const target of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win-x64']) {
      const spec = getNodeArchiveSpec(version, target);
      const ext = target === 'win-x64' ? 'zip' : 'tar.gz';
      assert.equal(spec.archiveUrl, `https://nodejs.org/dist/v24.15.0/node-v24.15.0-${target}.${ext}`);
      assert.equal(spec.shasumsUrl, 'https://nodejs.org/dist/v24.15.0/SHASUMS256.txt');
    }
  });

  it('parses SHASUMS256.txt and rejects checksum mismatches', () => {
    const tmpDir = makeTempDir('leaf-i4409-sha-');
    try {
      const sampleFile = path.join(tmpDir, 'sample.bin');
      fs.writeFileSync(sampleFile, 'leaf-desktop-bundled-node-test');
      const goodSha = computeFileSha256(sampleFile);

      const parsed = parseShasums256(
        `# comment\n${goodSha}  node-v24.15.0-linux-x64.tar.gz\n${'0'.repeat(64)}  node-v24.15.0-win-x64.zip\n`,
      );
      assert.equal(parsed.get('node-v24.15.0-linux-x64.tar.gz'), goodSha);
      assert.equal(parsed.get('node-v24.15.0-win-x64.zip'), '0'.repeat(64));

      assert.equal(verifyFileSha256(sampleFile, goodSha.toUpperCase()), goodSha);
      assert.throws(() => verifyFileSha256(sampleFile, 'f'.repeat(64)), /SHA-256 verification failed/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports offline explicit binary override (LEAF_BUNDLED_NODE_BIN) and clears stale cross-OS files', async () => {
    const tmpDir = makeTempDir('leaf-i4409-explicit-');
    try {
      const runtimeOutDir = path.join(tmpDir, 'runtime');
      const fakeUnixBin = path.join(tmpDir, 'offline-node');
      fs.writeFileSync(fakeUnixBin, '#!/bin/sh\necho v24.15.0\n');
      const unixSha = computeFileSha256(fakeUnixBin);

      const unixRes = await prepareBundledNode({
        runtimeOutDir,
        target: 'linux-x64',
        env: {
          LEAF_BUNDLED_NODE_BIN: fakeUnixBin,
          LEAF_BUNDLED_NODE_SHA256: unixSha,
        },
      });
      assert.equal(unixRes.source, 'explicit');
      assert.equal(unixRes.target, 'linux-x64');
      assert.equal(unixRes.outFile, path.join(runtimeOutDir, 'node', 'bin', 'node'));
      assert.equal(unixRes.licenseFile, path.join(runtimeOutDir, 'node', 'LICENSE'));
      assert.equal(fs.existsSync(unixRes.outFile), true);
      assert.equal(fs.existsSync(unixRes.licenseFile), true);
      assert.ok(fs.statSync(unixRes.licenseFile).size > 0);
      if (process.platform !== 'win32') {
        assert.equal((fs.statSync(unixRes.outFile).mode & 0o111) !== 0, true);
      }

      // Switching target to win-x64 must remove stale Unix node/bin/node and stage node/node.exe + node/LICENSE
      const fakeWinBin = path.join(tmpDir, 'offline-node.exe');
      const fakeWinLicense = path.join(tmpDir, 'NODE_WIN_LICENSE');
      fs.writeFileSync(fakeWinBin, 'MZ-fake-win-node');
      fs.writeFileSync(fakeWinLicense, 'Copyright Node.js contributors.\n');
      const winRes = await prepareBundledNode({
        runtimeOutDir,
        target: 'x86_64-pc-windows-gnu',
        env: {
          LEAF_BUNDLED_NODE_BIN: fakeWinBin,
          LEAF_BUNDLED_NODE_LICENSE: fakeWinLicense,
        },
      });
      assert.equal(winRes.source, 'explicit');
      assert.equal(winRes.target, 'win-x64');
      assert.equal(winRes.outFile, path.join(runtimeOutDir, 'node', 'node.exe'));
      assert.equal(winRes.licenseFile, path.join(runtimeOutDir, 'node', 'LICENSE'));
      assert.equal(fs.existsSync(winRes.outFile), true);
      assert.equal(fs.readFileSync(winRes.licenseFile, 'utf8'), 'Copyright Node.js contributors.\n');
      assert.equal(fs.existsSync(path.join(runtimeOutDir, 'node', 'bin', 'node')), false);

      // Mismatched explicit SHA-256 fails closed
      await assert.rejects(
        () =>
          prepareBundledNode({
            runtimeOutDir,
            target: 'linux-x64',
            env: {
              LEAF_BUNDLED_NODE_BIN: fakeUnixBin,
              LEAF_BUNDLED_NODE_SHA256: 'a'.repeat(64),
            },
          }),
        /SHA-256 verification failed/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('downloads, verifies SHASUMS256, extracts only bin/node from tar.gz, reuses cache, and recovers from corrupted cache', async () => {
    const tmpDir = makeTempDir('leaf-i4409-targz-');
    try {
      const version = '24.15.0';
      const target = 'linux-x64';
      const distBaseUrl = 'https://mock-node-dist.local/dist';
      const spec = getNodeArchiveSpec(version, target, distBaseUrl);

      // Build a real .tar.gz containing bin/node + LICENSE + extra npm/README bloat that must NOT be extracted
      const srcTree = path.join(tmpDir, 'src');
      const archiveRoot = path.join(srcTree, spec.archiveDir);
      fs.mkdirSync(path.join(archiveRoot, 'bin'), { recursive: true });
      fs.mkdirSync(path.join(archiveRoot, 'share', 'doc'), { recursive: true });
      fs.writeFileSync(path.join(archiveRoot, 'bin', 'node'), '#!/bin/sh\necho v24.15.0\n');
      fs.writeFileSync(path.join(archiveRoot, 'LICENSE'), 'Copyright Node.js contributors. All rights reserved.\n');
      fs.writeFileSync(path.join(archiveRoot, 'bin', 'npm'), '#!/bin/sh\necho npm\n');
      fs.writeFileSync(path.join(archiveRoot, 'share', 'doc', 'README.md'), 'bloat');

      const archiveFile = path.join(tmpDir, spec.archiveName);
      const tarRes = spawnSync('tar', ['-czf', spec.archiveName, '-C', 'src', spec.archiveDir], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      assert.equal(tarRes.status, 0, `tar create failed: ${tarRes.stderr}`);

      const archiveBytes = fs.readFileSync(archiveFile);
      const archiveSha = computeFileSha256(archiveFile);
      const shasumsText = `${archiveSha}  ${spec.archiveName}\n`;

      const cacheDir = path.join(tmpDir, 'cache');
      const runtimeOutDir = path.join(tmpDir, 'runtime');
      const calls: string[] = [];
      const mockFetch = makeMockFetch(
        {
          [spec.shasumsUrl]: shasumsText,
          [spec.archiveUrl]: archiveBytes,
        },
        calls,
      );

      // 1. Cold run: downloads SHASUMS256 + archive, extracts ONLY bin/node
      const first = await prepareBundledNode({
        runtimeOutDir,
        cacheDir,
        target,
        version,
        distBaseUrl,
        fetchImpl: mockFetch,
        env: {},
      });
      assert.equal(first.source, 'download');
      assert.equal(calls.length, 2);
      assert.equal(fs.existsSync(path.join(runtimeOutDir, 'node', 'bin', 'node')), true);
      assert.equal(fs.readFileSync(path.join(runtimeOutDir, 'node', 'LICENSE'), 'utf8'), 'Copyright Node.js contributors. All rights reserved.\n');
      assert.equal(fs.existsSync(path.join(runtimeOutDir, 'node', 'bin', 'npm')), false);
      assert.equal(fs.existsSync(path.join(runtimeOutDir, 'node', 'share')), false);

      // 2. Warm run: zero network calls, served from verified cache
      calls.length = 0;
      const second = await prepareBundledNode({
        runtimeOutDir,
        cacheDir,
        target,
        version,
        distBaseUrl,
        fetchImpl: mockFetch,
        env: {},
      });
      assert.equal(second.source, 'cache');
      assert.equal(calls.length, 0);

      // 3. Corrupted cached archive: evicted and re-downloaded cleanly
      fs.writeFileSync(path.join(cacheDir, spec.archiveName), 'corrupted-bytes');
      const third = await prepareBundledNode({
        runtimeOutDir,
        cacheDir,
        target,
        version,
        distBaseUrl,
        fetchImpl: mockFetch,
        env: {},
      });
      assert.equal(third.source, 'download');
      assert.deepEqual(calls, [spec.archiveUrl]);

      // 4. Tampered remote download fails closed and does NOT poison cache
      const badCacheDir = path.join(tmpDir, 'bad-cache');
      const badCalls: string[] = [];
      const badFetch = makeMockFetch(
        {
          [spec.shasumsUrl]: shasumsText,
          [spec.archiveUrl]: Buffer.from('tampered-archive-payload'),
        },
        badCalls,
      );
      await assert.rejects(
        () =>
          prepareBundledNode({
            runtimeOutDir,
            cacheDir: badCacheDir,
            target,
            version,
            distBaseUrl,
            fetchImpl: badFetch,
            env: {},
          }),
        /SHA-256 verification failed/,
      );
      assert.equal(fs.existsSync(path.join(badCacheDir, spec.archiveName)), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts only node.exe from Windows win-x64 zip archive (Podman x86_64-pc-windows-gnu compatible)', async () => {
    const tmpDir = makeTempDir('leaf-i4409-winzip-');
    try {
      const version = '24.15.0';
      const target = 'x86_64-pc-windows-gnu';
      const distBaseUrl = 'https://mock-node-dist.local/dist';
      const spec = getNodeArchiveSpec(version, target, distBaseUrl);
      assert.equal(spec.target, 'win-x64');
      assert.equal(spec.stagedRelPath, 'node/node.exe');

      const archiveFile = path.join(tmpDir, spec.archiveName);
      const pyRes = spawnSync(
        process.platform === 'win32' ? 'python' : 'python3',
        [
          '-c',
          [
            'import sys, zipfile',
            'with zipfile.ZipFile(sys.argv[1], "w") as zf:',
            '  zf.writestr(sys.argv[2] + "/node.exe", b"MZ-fake-node-24-exe")',
            '  zf.writestr(sys.argv[2] + "/LICENSE", b"Copyright Node.js contributors. All rights reserved.\\n")',
            '  zf.writestr(sys.argv[2] + "/npm.cmd", b"@echo off")',
          ].join('\n'),
          archiveFile,
          spec.archiveDir,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(pyRes.status, 0, `Python zipfile failed: ${pyRes.stderr}`);

      const archiveBytes = fs.readFileSync(archiveFile);
      const archiveSha = computeFileSha256(archiveFile);
      const calls: string[] = [];
      const mockFetch = makeMockFetch(
        {
          [spec.shasumsUrl]: `${archiveSha}  ${spec.archiveName}\n`,
          [spec.archiveUrl]: archiveBytes,
        },
        calls,
      );

      const runtimeOutDir = path.join(tmpDir, 'runtime');
      const cacheDir = path.join(tmpDir, 'cache');
      const res = await prepareBundledNode({
        runtimeOutDir,
        cacheDir,
        target,
        version,
        distBaseUrl,
        fetchImpl: mockFetch,
        env: {},
      });

      assert.equal(res.source, 'download');
      assert.equal(res.target, 'win-x64');
      assert.equal(res.outFile, path.join(runtimeOutDir, 'node', 'node.exe'));
      assert.equal(res.licenseFile, path.join(runtimeOutDir, 'node', 'LICENSE'));
      assert.equal(fs.readFileSync(res.outFile, 'utf8'), 'MZ-fake-node-24-exe');
      assert.equal(fs.readFileSync(res.licenseFile, 'utf8'), 'Copyright Node.js contributors. All rights reserved.\n');
      assert.equal(fs.existsSync(path.join(runtimeOutDir, 'node', 'npm.cmd')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifyBundledNode fails closed when bundled Node.js LICENSE is missing and THIRD_PARTY_NOTICES covers bundled Node and transitive Console JS deps', async () => {
    const { verifyBundledNode } = await import('../scripts/node-target.mjs');
    const tmpDir = makeTempDir('leaf-node-license-check-');
    try {
      const runtimeOutDir = path.join(tmpDir, 'runtime');
      // Keep the synthetic PE check cross-target on Windows. A fake executable
      // must never enter verifyBundledNode's native --version probe.
      const hostTarget = resolveNodeBundleTarget({ env: {} });
      const crossTarget = (hostTarget === 'win-x64' ? 'linux-x64' : 'win-x64') as Parameters<typeof makeFakeExecutableHeader>[0];
      const fakeCrossBin = path.join(tmpDir, crossTarget === 'win-x64' ? 'node.exe' : 'node');
      fs.writeFileSync(fakeCrossBin, makeFakeExecutableHeader(crossTarget));
      const fakeLic = path.join(tmpDir, 'LICENSE');
      fs.writeFileSync(fakeLic, 'Copyright Node.js contributors.\n');

      await prepareBundledNode({
        runtimeOutDir,
        target: crossTarget,
        explicitBin: fakeCrossBin,
        explicitLicense: fakeLic,
        env: {},
      });
      assert.equal(verifyBundledNode(runtimeOutDir, crossTarget), crossTarget);

      fs.unlinkSync(path.join(runtimeOutDir, 'node', 'LICENSE'));
      assert.throws(
        () => verifyBundledNode(runtimeOutDir, crossTarget),
        /Missing or empty bundled Node\.js LICENSE/,
      );

      // Separately exercise the native probe with this host's real Node binary,
      // then verify that removing its LICENSE still fails closed on every host.
      const nativeRuntimeDir = path.join(tmpDir, 'native-runtime');
      const nativeBin = path.join(
        nativeRuntimeDir,
        'node',
        hostTarget === 'win-x64' ? 'node.exe' : 'bin/node',
      );
      fs.mkdirSync(path.dirname(nativeBin), { recursive: true });
      fs.copyFileSync(process.execPath, nativeBin);
      if (process.platform !== 'win32') fs.chmodSync(nativeBin, 0o755);
      fs.writeFileSync(path.join(nativeRuntimeDir, 'node', 'LICENSE'), 'Copyright Node.js contributors.\n');
      assert.equal(verifyBundledNode(nativeRuntimeDir, hostTarget), hostTarget);
      fs.unlinkSync(path.join(nativeRuntimeDir, 'node', 'LICENSE'));
      assert.throws(
        () => verifyBundledNode(nativeRuntimeDir, hostTarget),
        /Missing or empty bundled Node\.js LICENSE/,
      );

      const notices = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'THIRD_PARTY_NOTICES.md'), 'utf8');
      for (const required of [
        'resources/runtime/node/LICENSE',
        'Copyright Node.js contributors',
        '@dagrejs/dagre',
        'Chris Pettitt',
        '@dagrejs/graphlib',
        '@ungap/structured-clone',
        'Andrea Giammarchi',
        'inline-style-parser',
        'TJ Holowaychuk',
        'style-to-object',
        'Menglin "Mark" Xu',
        'extend',
        'Stefan Thomas',
        'is-plain-obj',
        'escape-string-regexp',
        'Sindre Sorhus',
        '## ISC License',
      ]) {
        assert.ok(notices.includes(required), `docs/THIRD_PARTY_NOTICES.md must include "${required}"`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Esbuild chunked desktop runtime bundle & LEAF_RUNTIME_ROOT resolution', () => {
  it('sidecar chunks find bundled skills and prompts in the sibling runtime without an env override', async () => {
    const tmp = fs.realpathSync(makeTempDir('leaf-i5016-'));
    try {
      const contents = path.join(tmp, 'Leaf Agent.app', 'Contents');
      const resources = path.join(contents, 'Resources', 'resources');
      const runtime = path.join(resources, 'runtime');
      const chunk = path.join(resources, 'sidecar', 'chunk-runner.mjs');
      const chunkUrl = pathToFileURL(chunk).href;
      stageBundledSkills(runtime);
      stageRunnerPrompts(runtime);
      // Ignore incomplete siblings and never redirect unrelated modules.
      assert.equal(resolveLeafRuntimeRoot(chunkUrl, '../../..', {}), contents);
      fs.writeFileSync(path.join(runtime, 'package.json'), '{"name":"leaf-agent-desktop-runtime"}');
      assert.equal(resolveLeafRuntimeRoot(chunkUrl, '../../..', {}), runtime);
      assert.equal(resolveLeafRuntimeRoot(chunkUrl, '../../..', { LEAF_RUNTIME_ROOT: tmp }), tmp);
      const otherUrl = pathToFileURL(path.join(resources, 'other', 'x.mjs')).href;
      assert.equal(resolveLeafRuntimeRoot(otherUrl, '..', {}), resources);

      // Bundle the real runner module so its import.meta.url belongs to the sidecar.
      const esbuild = await resolveEsbuild();
      assert.ok(esbuild);
      await esbuild.build({
        entryPoints: [path.join(REPO_ROOT, 'packages/runner/src/prompt-builder.ts')],
        outfile: chunk, platform: 'node', target: 'node24', format: 'esm', bundle: true,
      });
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { DEFAULT_BUNDLED_SKILLS_DIR, DEFAULT_PROMPTS_DIR } from ${JSON.stringify(chunkUrl)};
        console.log(JSON.stringify([DEFAULT_BUNDLED_SKILLS_DIR, DEFAULT_PROMPTS_DIR]));
      `], { env: { ...process.env, LEAF_RUNTIME_ROOT: '' }, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      const [skills, prompts] = JSON.parse(result.stdout);
      assert.equal(skills, path.join(runtime, 'skills'));
      assert.equal(prompts, path.join(runtime, 'packages', 'runner', 'prompts'));
      assert.ok(fs.readFileSync(path.join(skills, 'issue', 'SKILL.md'), 'utf8').length);
      assert.ok(fs.readFileSync(path.join(prompts, 'root-system-prompt.md'), 'utf8').length);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolveLeafRuntimeRoot honors LEAF_RUNTIME_ROOT, walks up from bundled _chunks/, and falls back cleanly', () => {
    const tmp = makeTempDir('leaf-i4638-root-');
    try {
      const fakeRt = path.join(tmp, 'rt');
      const chunkFile = path.join(fakeRt, 'packages', 'cli', 'dist', '_chunks', 'chunk-TEST.js');
      fs.mkdirSync(path.dirname(chunkFile), { recursive: true });
      fs.writeFileSync(path.join(fakeRt, 'package.json'), '{"name":"test"}\n');
      fs.writeFileSync(chunkFile, 'export {};\n');

      const chunkUrl = pathToFileURL(chunkFile).href;
      assert.equal(resolveLeafRuntimeRoot(chunkUrl, '../../..', {}), fakeRt);

      const overrideDir = path.join(tmp, 'override');
      assert.equal(
        resolveLeafRuntimeRoot(chunkUrl, '../../..', { LEAF_RUNTIME_ROOT: overrideDir }),
        overrideDir,
      );

      const syntheticFile = path.join(tmp, 'isolated', 'a', 'b', 'c.js');
      assert.equal(
        resolveLeafRuntimeRoot(pathToFileURL(syntheticFile).href, '../..', {}),
        path.join(tmp, 'isolated'),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stageLocalRuntime copies pre-built packages/*/dist directly (with _chunks, ctx-bundle, and .build-meta.json) and verifySharedDesktopResources fails closed on missing chunks or stale entries', async () => {
    const tmp = makeTempDir('leaf-dist-stage-');
    try {
      const stagedDir = path.join(tmp, 'runtime');
      const res = stageLocalRuntime(stagedDir);
      assert.ok(Array.isArray(res.stagedDistFiles), 'stageLocalRuntime must report stagedDistFiles');
      assert.ok(
        res.stagedDistFiles.length > 0,
        'stageLocalRuntime must stage pre-built packages/*/dist files',
      );

      const metaPath = path.join(stagedDir, DIST_BUILD_META_REL);
      assert.equal(fs.existsSync(metaPath), true, 'staged runtime must include .build-meta.json from build:dist');
      assert.equal(
        fs.existsSync(path.join(stagedDir, 'packages', 'cli', 'dist', '.runtime-bundle-meta.json')),
        false,
        'staged runtime must not emit legacy second-pass .runtime-bundle-meta.json',
      );
      const buildMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        mode: string;
        outputs: Record<string, { size: number; sha256: string }>;
      };
      assert.equal(buildMeta.mode, 'esbuild-split');
      assert.ok(Object.keys(buildMeta.outputs).length > 0);

      // Exercise the actual worker URL and the local WASM codecs after direct dist staging and pruning.
      const renderer = await import(pathToFileURL(path.join(stagedDir, 'packages/platform/dist/screen-image.js')).href);
      const png = fs.readFileSync(path.join(REPO_ROOT, 'apps/console/e2e/golden/01-overview-3pane.png'));
      const converted = await renderer.normalizeUploadImage(png);
      assert.equal(converted?.mimeType, 'image/webp');
      const image = await renderer.renderScreenImage(png, 'image/png');
      assert.equal(image?.mimeType, 'image/webp');
      assert.ok(Buffer.byteLength(image.data, 'base64') < png.length);

      // Antigravity executes this file directly from hooks.json, outside the runner bundle.
      const hook = 'harness/dist/spawner/agy-ctx-body-hook.js';
      assert.ok(res.stagedDistFiles.includes(hook));
      const check = spawnSync(process.execPath, [path.join(stagedDir, 'packages', hook)], {
        input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ctx post <<EOF\n`pwd`\nEOF' } } }),
        encoding: 'utf8',
      });
      assert.equal(check.status, 0, check.stderr);
      assert.equal(JSON.parse(check.stdout).decision, 'deny');
      assert.match(JSON.parse(check.stdout).reason, /<<'EOF'/);

      const chunkRel = Object.keys(buildMeta.outputs).find((f) => f.startsWith('packages/cli/dist/_chunks/'));
      assert.ok(chunkRel, 'Expected shared esbuild chunks under packages/cli/dist/_chunks/');
      assert.ok(res.stagedDistFiles.includes('cli/dist/index.js'), 'Expected cli/dist/index.js in staged runtime');
      assert.ok(res.stagedDistFiles.includes('cli/dist/ctx/index.js'), 'Expected cli/dist/ctx/index.js in staged runtime');
      assert.ok(res.stagedDistFiles.includes('cli/dist/ctx-bundle/index.js'), 'Expected cli/dist/ctx-bundle/index.js in staged runtime');
      assert.equal(
        res.stagedDistFiles.some((f) => /undici/i.test(f)),
        false,
        'Expected undici to be externalized into runtime/node_modules instead of bundled into _chunks/',
      );

      const bootIndexPath = path.join(tmp, 'boot-index.html');
      const sidecarPath = path.join(tmp, 'ipc-transport.mjs');
      fs.writeFileSync(bootIndexPath, '<html>ui</html>\n');
      fs.writeFileSync(sidecarPath, 'export const ok = true;\n');

      const okRes = verifySharedDesktopResources({
        repoRoot: REPO_ROOT,
        desktopRoot: DESKTOP_ROOT,
        runtimeDir: stagedDir,
        sidecarPath,
        bootIndexPath,
      });
      assert.equal(okRes.ok, true);
      assert.deepEqual(res.stagedLegalNotices, ['LICENSE', 'THIRD_PARTY_NOTICES.md']);
      assert.deepEqual(okRes.stagedLegalNotices, ['LICENSE', 'THIRD_PARTY_NOTICES.md']);
      for (const { srcRel, dstName } of REQUIRED_LEGAL_NOTICES) {
        const repoBytes = fs.readFileSync(path.join(REPO_ROOT, ...srcRel.split('/')));
        const stagedBytes = fs.readFileSync(path.join(stagedDir, dstName));
        assert.equal(Buffer.compare(stagedBytes, repoBytes), 0, `staged ${dstName} must match ${srcRel}`);
      }

      // Fail closed on missing or stale staged legal notices
      const stagedNoticesPath = path.join(stagedDir, 'THIRD_PARTY_NOTICES.md');
      const savedNotices = fs.readFileSync(stagedNoticesPath);
      fs.writeFileSync(stagedNoticesPath, '# stale notice\n', 'utf8');
      assert.throws(
        () =>
          verifySharedDesktopResources({
            repoRoot: REPO_ROOT,
            desktopRoot: DESKTOP_ROOT,
            runtimeDir: stagedDir,
            sidecarPath,
            bootIndexPath,
          }),
        /staged THIRD_PARTY_NOTICES\.md is stale/,
      );
      fs.unlinkSync(stagedNoticesPath);
      assert.throws(
        () => verifyStagedLegalNotices(stagedDir, REPO_ROOT),
        /missing THIRD_PARTY_NOTICES\.md/,
      );
      stageLegalNotices(stagedDir, REPO_ROOT);
      assert.equal(Buffer.compare(fs.readFileSync(stagedNoticesPath), savedNotices), 0);

      // Fail closed on missing pre-built chunk recorded in .build-meta.json
      const chunkAbs = path.join(stagedDir, ...chunkRel.split('/'));
      const savedChunk = fs.readFileSync(chunkAbs);
      fs.unlinkSync(chunkAbs);
      assert.throws(
        () =>
          verifySharedDesktopResources({
            repoRoot: REPO_ROOT,
            desktopRoot: DESKTOP_ROOT,
            runtimeDir: stagedDir,
            sidecarPath,
            bootIndexPath,
          }),
        /missing staged runtime dist file/,
      );
      fs.writeFileSync(chunkAbs, savedChunk);

      // Fail closed on stale CLI leaf.js
      const stagedLeafPath = path.join(stagedDir, 'packages', 'cli', 'dist', 'leaf.js');
      const savedLeaf = fs.readFileSync(stagedLeafPath);
      fs.writeFileSync(stagedLeafPath, '// stale leaf entry\n', 'utf8');
      assert.throws(
        () =>
          verifySharedDesktopResources({
            repoRoot: REPO_ROOT,
            desktopRoot: DESKTOP_ROOT,
            runtimeDir: stagedDir,
            sidecarPath,
            bootIndexPath,
          }),
        /staged CLI leaf\.js is stale/,
      );
      fs.writeFileSync(stagedLeafPath, savedLeaf);

      // Fail closed on stale .build-meta.json
      const savedMeta = fs.readFileSync(metaPath, 'utf8');
      fs.writeFileSync(metaPath, JSON.stringify({ ...buildMeta, gitHead: 'stale-sha' }));
      assert.throws(
        () =>
          verifySharedDesktopResources({
            repoRoot: REPO_ROOT,
            desktopRoot: DESKTOP_ROOT,
            runtimeDir: stagedDir,
            sidecarPath,
            bootIndexPath,
          }),
        /staged dist \.build-meta\.json is stale/,
      );
      fs.writeFileSync(metaPath, savedMeta);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function makeFakeExecutableHeader(target: 'linux-x64' | 'linux-arm64' | 'darwin-arm64' | 'darwin-x64' | 'win-x64'): Buffer {
  const buf = Buffer.alloc(128, 0);
  if (target === 'linux-x64' || target === 'linux-arm64') {
    buf.writeUInt32BE(0x7f454c46, 0);
    buf[4] = 2;
    buf.writeUInt16LE(target === 'linux-arm64' ? 183 : 62, 18);
  } else if (target === 'darwin-arm64' || target === 'darwin-x64') {
    buf.writeUInt32LE(0xfeedfacf, 0);
    buf.writeUInt32LE(target === 'darwin-arm64' ? 0x100000c : 0x1000007, 4);
  } else {
    buf.writeUInt16LE(0x5a4d, 0);
    buf.writeUInt32LE(64, 60);
    buf.writeUInt32LE(0x4550, 64);
    buf.writeUInt16LE(0x8664, 68);
  }
  return buf;
}

describe('Native crates/leaf-proc staging, cross-target build & resolveLeafProcBinary()', () => {
  it('stages bin/leaf-proc(.exe) with 0755 on POSIX, clears stale cross-OS binaries, verifies headers, and resolves cleanly via resolveLeafProcBinary()', async () => {
    const stageMod = await import('../scripts/stage-local-runtime.mjs') as Record<string, unknown>;
    const prepareMod = await import('../scripts/prepare-tauri-build.mjs') as Record<string, unknown>;
    const targetMod = await import('../scripts/node-target.mjs') as Record<string, unknown>;
    const launcherMod = await import('../../../packages/harness/bin/leaf-oar-launcher-runtime.mjs') as Record<string, unknown>;

    assert.equal(typeof stageMod.stageLeafProcBinary, 'function', 'stage-local-runtime.mjs must export stageLeafProcBinary');
    assert.equal(typeof prepareMod.prepareBundledLeafProc, 'function', 'prepare-tauri-build.mjs must export prepareBundledLeafProc');
    assert.equal(typeof targetMod.verifyBundledLeafProc, 'function', 'node-target.mjs must export verifyBundledLeafProc');
    assert.equal(typeof targetMod.resolveRustTargetTriple, 'function', 'node-target.mjs must export resolveRustTargetTriple');
    assert.equal(typeof launcherMod.resolveLeafProcBinary, 'function', 'leaf-oar-launcher-runtime.mjs must export resolveLeafProcBinary');

    const prepareBundledLeafProc = prepareMod.prepareBundledLeafProc as (opts: Record<string, unknown>) => {
      source: string;
      target: string;
      rustTriple: string;
      outFile: string;
      bytes: number;
      sha256: string;
    };
    const verifyBundledLeafProc = targetMod.verifyBundledLeafProc as (runtimeDir: string, target: string, opts?: Record<string, unknown>) => {
      target: string;
      outFile: string;
      bytes: number;
    };
    const resolveRustTargetTriple = targetMod.resolveRustTargetTriple as (opts: Record<string, unknown>) => string;
    const launcherResolveLeafProc = launcherMod.resolveLeafProcBinary as (env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => string | null;

    assert.equal(resolveRustTargetTriple({ target: 'linux-x64' }), 'x86_64-unknown-linux-gnu');
    assert.equal(resolveRustTargetTriple({ target: 'linux-arm64' }), 'aarch64-unknown-linux-gnu');
    assert.equal(resolveRustTargetTriple({ target: 'darwin-arm64' }), 'aarch64-apple-darwin');
    assert.equal(resolveRustTargetTriple({ target: 'darwin-x64' }), 'x86_64-apple-darwin');
    assert.equal(resolveRustTargetTriple({ target: 'win-x64' }), 'x86_64-pc-windows-msvc');
    assert.equal(resolveRustTargetTriple({ target: 'x86_64-pc-windows-gnu' }), 'x86_64-pc-windows-gnu');

    const tmp = makeTempDir('leaf-i5145-proc-');
    try {
      const runtimeDir = path.join(tmp, 'runtime');
      fs.mkdirSync(path.join(runtimeDir, 'packages'), { recursive: true });
      fs.writeFileSync(path.join(runtimeDir, 'package.json'), '{"name":"leaf-agent-desktop-runtime"}\n');

      // 1. Before staging bin/leaf-proc, resolveLeafProcBinary returns null and verifyBundledLeafProc fails closed
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: runtimeDir }, 'linux'), null);
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: runtimeDir }, 'darwin'), null);
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: runtimeDir }, 'win32'), null);
      assert.throws(() => verifyBundledLeafProc(runtimeDir, 'linux-x64'), /Missing or non-executable bundled leaf-proc/);

      // 2. Stage Linux ELF x64 via explicit override -> bin/leaf-proc (0755)
      const fakeLinuxBin = path.join(tmp, 'prebuilt-linux-leaf-proc');
      fs.writeFileSync(fakeLinuxBin, makeFakeExecutableHeader('linux-x64'));
      const linuxSha = computeFileSha256(fakeLinuxBin);
      const linuxRes = prepareBundledLeafProc({
        runtimeOutDir: runtimeDir,
        target: 'linux-x64',
        env: {
          LEAF_BUNDLED_LEAF_PROC_BIN: fakeLinuxBin,
          LEAF_BUNDLED_LEAF_PROC_SHA256: linuxSha,
        },
      });
      assert.equal(linuxRes.source, 'explicit');
      assert.equal(linuxRes.target, 'linux-x64');
      assert.equal(linuxRes.rustTriple, 'x86_64-unknown-linux-gnu');
      assert.equal(linuxRes.outFile, path.join(runtimeDir, 'bin', 'leaf-proc'));
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(linuxRes.outFile).mode & 0o777, 0o755);
      }
      verifyBundledLeafProc(runtimeDir, 'linux-x64');
      assert.throws(() => verifyBundledLeafProc(runtimeDir, 'darwin-arm64'), /architecture mismatch/);
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: runtimeDir }, 'linux'), linuxRes.outFile);
      assert.equal(launcherResolveLeafProc({ LEAF_RUNTIME_ROOT: runtimeDir }, 'linux'), linuxRes.outFile);

      // 3. Stage macOS Mach-O arm64 -> bin/leaf-proc (0755)
      const fakeMacBin = path.join(tmp, 'prebuilt-mac-leaf-proc');
      fs.writeFileSync(fakeMacBin, makeFakeExecutableHeader('darwin-arm64'));
      const macRes = prepareBundledLeafProc({
        runtimeOutDir: runtimeDir,
        target: 'aarch64-apple-darwin',
        env: { LEAF_BUNDLED_LEAF_PROC_BIN: fakeMacBin },
      });
      assert.equal(macRes.target, 'darwin-arm64');
      assert.equal(macRes.outFile, path.join(runtimeDir, 'bin', 'leaf-proc'));
      verifyBundledLeafProc(runtimeDir, 'darwin-arm64');
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: runtimeDir }, 'darwin'), macRes.outFile);
      assert.equal(launcherResolveLeafProc({ LEAF_RUNTIME_ROOT: runtimeDir }, 'darwin'), macRes.outFile);

      // 4. Switch to Windows PE x64 -> clears stale POSIX bin/leaf-proc, stages bin/leaf-proc.exe
      const fakeWinBin = path.join(tmp, 'prebuilt-win-leaf-proc.exe');
      fs.writeFileSync(fakeWinBin, makeFakeExecutableHeader('win-x64'));
      const winRes = prepareBundledLeafProc({
        runtimeOutDir: runtimeDir,
        target: 'x86_64-pc-windows-msvc',
        env: { LEAF_BUNDLED_LEAF_PROC_BIN: fakeWinBin },
      });
      assert.equal(winRes.target, 'win-x64');
      assert.equal(winRes.rustTriple, 'x86_64-pc-windows-msvc');
      assert.equal(winRes.outFile, path.join(runtimeDir, 'bin', 'leaf-proc.exe'));
      assert.equal(fs.existsSync(path.join(runtimeDir, 'bin', 'leaf-proc')), false, 'switching to win-x64 must remove stale POSIX bin/leaf-proc');
      verifyBundledLeafProc(runtimeDir, 'win-x64');
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: runtimeDir }, 'win32'), winRes.outFile);
      assert.equal(launcherResolveLeafProc({ LEAF_RUNTIME_ROOT: runtimeDir }, 'win32'), winRes.outFile);

      // 5. SHA-256 mismatch fails closed
      assert.throws(
        () =>
          prepareBundledLeafProc({
            runtimeOutDir: runtimeDir,
            target: 'linux-x64',
            env: {
              LEAF_BUNDLED_LEAF_PROC_BIN: fakeLinuxBin,
              LEAF_BUNDLED_LEAF_PROC_SHA256: 'f'.repeat(64),
            },
          }),
        /SHA-256 verification failed/,
      );

      // 6. Cross-compilation invocation: Linux -> Windows MSVC uses cargo xwin; native/POSIX uses cargo build; respects CARGO_TARGET_DIR
      const cargoCalls: Array<{ bin: string; args: string[] }> = [];
      const customTargetDir = path.join(tmp, 'cargo-target-cache');
      const winCrossRes = prepareBundledLeafProc({
        runtimeOutDir: runtimeDir,
        repoRoot: REPO_ROOT,
        target: 'win-x64',
        platform: 'linux',
        arch: 'x64',
        env: { CARGO_TARGET_DIR: customTargetDir },
        spawnSyncImpl: (bin: string, args: string[]) => {
          cargoCalls.push({ bin, args });
          const out = path.join(customTargetDir, 'x86_64-pc-windows-msvc', 'release', 'leaf-proc.exe');
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, makeFakeExecutableHeader('win-x64'));
          return { status: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(winCrossRes.source, 'cargo');
      assert.equal(cargoCalls.length, 1);
      assert.equal(cargoCalls[0]!.bin, 'cargo');
      assert.equal(cargoCalls[0]!.args[0], 'xwin');
      assert.equal(cargoCalls[0]!.args[1], 'build');
      assert.ok(cargoCalls[0]!.args.includes('--release'));
      assert.ok(cargoCalls[0]!.args.includes('x86_64-pc-windows-msvc'));
      verifyBundledLeafProc(runtimeDir, 'win-x64');

      // 7. Missing cargo & no prebuilt binary fails closed with clear actionable error
      assert.throws(
        () =>
          prepareBundledLeafProc({
            runtimeOutDir: runtimeDir,
            repoRoot: path.join(tmp, 'empty-repo'),
            target: 'linux-x64',
            env: {},
            spawnSyncImpl: () => ({ status: null, error: Object.assign(new Error('spawn cargo ENOENT'), { code: 'ENOENT' }), stdout: '', stderr: '' }),
          }),
        /Failed to build or locate native leaf-proc binary.*LEAF_BUNDLED_LEAF_PROC_BIN/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('stageLocalRuntime stages bin/leaf-proc(.exe) when provided and bundled process-envelope.js resolves it without fallback', async () => {
    const tmp = makeTempDir('leaf-i5145-staged-e2e-');
    try {
      const stagedDir = path.join(tmp, 'runtime');
      const fakeHostTarget = resolveNodeBundleTarget({ env: {} }) as 'linux-x64' | 'linux-arm64' | 'darwin-arm64' | 'darwin-x64' | 'win-x64';
      const fakeBin = path.join(tmp, process.platform === 'win32' ? 'leaf-proc.exe' : 'leaf-proc');
      fs.writeFileSync(fakeBin, makeFakeExecutableHeader(fakeHostTarget));

      const res = stageLocalRuntime(stagedDir, {
        leafProcBin: fakeBin,
        target: fakeHostTarget,
      }) as Record<string, unknown>;
      const stagedProc = path.join(stagedDir, 'bin', process.platform === 'win32' ? 'leaf-proc.exe' : 'leaf-proc');
      assert.equal(fs.existsSync(stagedProc), true, 'stageLocalRuntime must stage bin/leaf-proc(.exe)');
      assert.ok(res.stagedLeafProc, 'stageLocalRuntime must report stagedLeafProc');

      // Verify the actual bundled packages/platform/dist/process-envelope.js inside the staged runtime resolves bin/leaf-proc(.exe) cleanly (NOT null)!
      const bundledProcessEnvelope = path.join(stagedDir, 'packages', 'platform', 'dist', 'process-envelope.js');
      const probe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { resolveLeafProcBinary } from ${JSON.stringify(pathToFileURL(bundledProcessEnvelope).href)};
           console.log(JSON.stringify({ resolved: resolveLeafProcBinary(undefined, {}) }));`,
        ],
        {
          env: { PATH: process.env.PATH ?? '' },
          encoding: 'utf8',
        },
      );
      assert.equal(probe.status, 0, probe.stderr);
      const parsed = JSON.parse(probe.stdout) as { resolved: string | null };
      assert.equal(parsed.resolved, stagedProc, 'bundled process-envelope.js must auto-resolve staged bin/leaf-proc(.exe) without falling back to null');

      // Verify tauri.conf.json bundles resources/runtime/ and desktop-cross-platform.yml builds/tests crates/leaf-proc
      const tauriConf = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')) as {
        bundle?: { resources?: string[] };
      };
      assert.ok(tauriConf.bundle?.resources?.includes('resources/runtime/'));
      const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'desktop-cross-platform.yml'), 'utf8');
      assert.match(workflow, /crates\/leaf-proc\/Cargo\.toml/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function makeFakeUniversalMachOHeader(cpuTypes: number[]): Buffer {
  const buf = Buffer.alloc(128, 0);
  buf.writeUInt32BE(0xcafebabe, 0);
  buf.writeUInt32BE(cpuTypes.length, 4);
  for (let i = 0; i < cpuTypes.length; i += 1) {
    buf.writeUInt32BE(cpuTypes[i]!, 8 + i * 20);
  }
  return buf;
}

function writeSyntheticNpmPackage(
  nmRoot: string,
  relInstallPath: string,
  manifest: Record<string, unknown>,
  files: Record<string, string | Buffer> = { 'index.js': 'export default {};\n' },
): string {
  const pkgDir = path.join(nmRoot, ...relInstallPath.split('/'));
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    `${JSON.stringify({ type: 'module', main: './index.js', ...manifest }, null, 2)}\n`,
    'utf8',
  );
  for (const [relFile, content] of Object.entries(files)) {
    const full = path.join(pkgDir, ...relFile.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (typeof content === 'string') {
      fs.writeFileSync(full, content, 'utf8');
    } else {
      fs.writeFileSync(full, content);
    }
  }
  return pkgDir;
}

describe('Zero-network deterministic runtime node_modules staging, template caching & cross-target native addon guard', () => {
  it('stages full local runtime offline (npm_config_offline=true + empty cache + bogus proxy) with zero npm spawns and bounded template reuse', (t) => {
    const tmp = makeTempDir('leaf-i5426-offline-full-');
    try {
      const isolatedCacheDir = path.join(tmp, 'stage-cache');
      const emptyNpmCache = path.join(tmp, 'empty-npm-cache');
      const offlineEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '',
        HOME: path.join(tmp, 'empty-home'),
        TMPDIR: tmp,
        npm_config_offline: 'true',
        NPM_CONFIG_OFFLINE: 'true',
        npm_config_cache: emptyNpmCache,
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        npm_config_proxy: 'http://127.0.0.1:1',
        npm_config_https_proxy: 'http://127.0.0.1:1',
      };

      let npmSpawnCount = 0;
      const forbidNpmSpawn = () => {
        npmSpawnCount += 1;
        throw new Error('stageLocalRuntime must not invoke npm when local node_modules satisfies target');
      };

      const coldDir = path.join(tmp, 'runtime-cold');
      const tCold0 = performance.now();
      const coldRes = stageLocalRuntime(coldDir, {
        env: offlineEnv,
        cacheDir: isolatedCacheDir,
        offline: true,
        spawnSyncImpl: forbidNpmSpawn,
      }) as Record<string, unknown>;

      const coldWallMs = performance.now() - tCold0;
      const tWarm0 = performance.now();
      const warmDir = path.join(tmp, 'runtime-warm');
      const warmRes = stageLocalRuntime(warmDir, {
        env: offlineEnv,
        cacheDir: isolatedCacheDir,
        offline: true,
        spawnSyncImpl: forbidNpmSpawn,
      }) as Record<string, unknown>;
      const warmWallMs = performance.now() - tWarm0;

      assert.equal(npmSpawnCount, 0, 'Expected zero npm subprocess invocations');
      assert.equal(coldRes.nodeModulesSource, 'local-node-modules');
      assert.equal(warmRes.nodeModulesSource, 'cache');
      // Even with copy-on-write, both runs traverse and validate every file.
      // Concurrent CI disk activity can affect either run independently.
      // Windows Defender and NTFS metadata checks dominate this copy-heavy
      // test under the full desktop shard. Keep the fast POSIX guard while
      // allowing the measured Windows warm-cache path a bounded CI margin.
      const budgetMs = process.platform === 'win32' ? 30_000 : 10_000;
      const timings = `stageLocalRuntime cold=${Math.round(coldWallMs)}ms warm=${Math.round(warmWallMs)}ms`;
      t.diagnostic(timings);
      assert.ok(warmWallMs < budgetMs, `${timings}, expected warm < ${Math.round(budgetMs)}ms`);

      // Cold and warm template outputs must match in file count, payload bytes, and pruning metrics.
      assert.equal(warmRes.fileCount, coldRes.fileCount);
      assert.equal(warmRes.totalBytes, coldRes.totalBytes);
      assert.equal(warmRes.nodeModulesBytes, coldRes.nodeModulesBytes);
      assert.equal(warmRes.prunedFiles, coldRes.prunedFiles);
      assert.equal(warmRes.prunedBytes, coldRes.prunedBytes);
      assert.ok((warmRes.prunedFiles as number) > 1_000);

      // Both Pi host packages are required even for an external CLI.
      for (const expectedPkg of [
        '@botiverse/oar',
        '@silvia-odwyer/photon-node',
        '@imagemagick/magick-wasm',
        '@jsquash/webp',
        'undici',
        '@earendil-works/pi-ai',
        '@earendil-works/pi-coding-agent',
        'zod',
      ]) {
        assert.equal(
          fs.existsSync(path.join(warmDir, 'node_modules', ...expectedPkg.split('/'), 'package.json')),
          true,
          `Expected ${expectedPkg} in staged node_modules`,
        );
      }
      assert.equal(fs.existsSync(path.join(warmDir, 'node_modules', '@botiverse', 'bottega')), false);
      assert.equal(fs.existsSync(path.join(warmDir, 'node_modules', '@types')), false);

      const piPackages = path.join(warmDir, 'node_modules', '@earendil-works');
      assert.equal(fs.existsSync(path.join(piPackages, 'pi-tui', 'native')), false);
      assert.equal(fs.existsSync(path.join(piPackages, 'pi-coding-agent', 'docs')), false);
      assert.equal(fs.existsSync(path.join(piPackages, 'pi-coding-agent', 'examples')), false);

      // Probe the staged OAR module without any global Pi installation or repo imports.
      const piProbe = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { piInstallationFor } from './node_modules/@botiverse/oar/dist/runtimes/pi/installation.js';
        import agent from './node_modules/@earendil-works/pi-coding-agent/package.json' with { type: 'json' };
        const cli = './node_modules/@earendil-works/pi-coding-agent/' + agent.bin.pi;
        const external = await piInstallationFor({ execution: 'subprocess', command: process.execPath, args: [cli] })();
        assert.equal(external.kind, 'available', JSON.stringify(external));
        assert.equal(external.via, 'executable');
        assert.equal(external.version, agent.version);
        const bundled = await piInstallationFor({ execution: 'subprocess' })();
        assert.equal(bundled.kind, 'available', JSON.stringify(bundled));
        assert.equal(bundled.via, 'bundled');
      `], { cwd: warmDir, env: offlineEnv, encoding: 'utf8' });
      assert.equal(piProbe.status, 0, piProbe.stderr);

      // Staging must never share a writable file with another install or the cache.
      const manifest = path.join('node_modules', 'undici', 'package.json');
      const original = fs.readFileSync(path.join(coldDir, manifest));
      const warmManifest = path.join(warmDir, manifest);
      assert.deepEqual(fs.readFileSync(warmManifest), original);
      assert.equal(fs.statSync(warmManifest).nlink, 1);
      fs.writeFileSync(warmManifest, '{}');
      assert.deepEqual(fs.readFileSync(path.join(coldDir, manifest)), original);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolves transitive deps, nested shadowed deps, non-optional peers, and optional @earendil-works/pi-ai (present vs absent)', () => {
    const tmp = makeTempDir('leaf-i5426-graph-');
    try {
      const repoDir = path.join(tmp, 'repo');
      const nmDir = path.join(repoDir, 'node_modules');
      fs.mkdirSync(nmDir, { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'leaf-i5426-fixture',
          version: '0.1.0',
          type: 'module',
          dependencies: {
            '@botiverse/oar': '^0.153.0',
            '@silvia-odwyer/photon-node': '0.3.4',
            '@imagemagick/magick-wasm': '0.0.47',
            '@jsquash/webp': '1.5.0',
            undici: '8.12.4',
          },
          optionalDependencies: {
            '@earendil-works/pi-ai': '^1.4.0',
          },
          devDependencies: {
            'dev-only-bloat': '1.0.0',
          },
        }) + '\n',
      );

      writeSyntheticNpmPackage(nmDir, '@botiverse/oar', {
        name: '@botiverse/oar',
        version: '0.153.0',
        dependencies: { 'shared-dep': '^1.0.0', 'peer-consumer': '1.0.0' },
        optionalDependencies: { 'pure-js-optional-bloat': '1.0.0' },
      });
      // Nested shadowed version inside @botiverse/oar/node_modules/shared-dep@1.0.0 alongside hoisted shared-dep@2.0.0
      writeSyntheticNpmPackage(nmDir, '@botiverse/oar/node_modules/shared-dep', {
        name: 'shared-dep',
        version: '1.0.0',
        dependencies: { 'nested-leaf-dep': '1.0.0' },
      });
      writeSyntheticNpmPackage(nmDir, 'nested-leaf-dep', { name: 'nested-leaf-dep', version: '1.0.0' });
      writeSyntheticNpmPackage(nmDir, 'shared-dep', { name: 'shared-dep', version: '2.0.0' });
      writeSyntheticNpmPackage(nmDir, 'peer-consumer', {
        name: 'peer-consumer',
        version: '1.0.0',
        peerDependencies: { 'req-peer': '^1.0.0', 'opt-peer': '^1.0.0' },
        peerDependenciesMeta: { 'opt-peer': { optional: true } },
      });
      writeSyntheticNpmPackage(nmDir, 'req-peer', { name: 'req-peer', version: '1.2.0' });
      writeSyntheticNpmPackage(nmDir, 'opt-peer', { name: 'opt-peer', version: '1.0.0' });
      writeSyntheticNpmPackage(nmDir, 'pure-js-optional-bloat', { name: 'pure-js-optional-bloat', version: '1.0.0' });
      writeSyntheticNpmPackage(nmDir, 'dev-only-bloat', { name: 'dev-only-bloat', version: '1.0.0' });
      writeSyntheticNpmPackage(nmDir, '@silvia-odwyer/photon-node', { name: '@silvia-odwyer/photon-node', version: '0.3.4' });
      writeSyntheticNpmPackage(nmDir, '@imagemagick/magick-wasm', { name: '@imagemagick/magick-wasm', version: '0.0.47' });
      writeSyntheticNpmPackage(nmDir, '@jsquash/webp', { name: '@jsquash/webp', version: '1.5.0' });
      writeSyntheticNpmPackage(nmDir, 'undici', { name: 'undici', version: '8.12.4', dependencies: { 'shared-dep': '^2.0.0' } });

      // Workspace symlink @leaf/cli -> must never be copied into staged node_modules
      const wsPkgDir = path.join(repoDir, 'packages', 'cli');
      fs.mkdirSync(path.join(nmDir, '@leaf'), { recursive: true });
      fs.mkdirSync(wsPkgDir, { recursive: true });
      fs.writeFileSync(path.join(wsPkgDir, 'package.json'), '{"name":"@leaf/cli","version":"0.1.0"}\n');
      fs.symlinkSync(wsPkgDir, path.join(nmDir, '@leaf', 'cli'), 'dir');

      // Case 1: optional @earendil-works/pi-ai is absent -> stages 4 direct deps + transitive + required peers cleanly
      const outAbsent = path.join(tmp, 'out-without-piai');
      const resAbsent = stageRuntimeNodeModules(outAbsent, {
        repoRoot: repoDir,
        cacheDir: path.join(tmp, 'cache'),
        offline: true,
      }) as Record<string, unknown>;
      assert.equal(resAbsent.source, 'local-node-modules');
      assert.deepEqual(resAbsent.includedOptionalRoots, []);
      assert.equal(fs.existsSync(path.join(outAbsent, 'node_modules', '@earendil-works', 'pi-ai')), false);
      assert.equal(
        JSON.parse(fs.readFileSync(path.join(outAbsent, 'node_modules', 'shared-dep', 'package.json'), 'utf8')).version,
        '2.0.0',
      );
      assert.equal(
        JSON.parse(
          fs.readFileSync(
            path.join(outAbsent, 'node_modules', '@botiverse', 'oar', 'node_modules', 'shared-dep', 'package.json'),
            'utf8',
          ),
        ).version,
        '1.0.0',
      );
      assert.equal(fs.existsSync(path.join(outAbsent, 'node_modules', 'nested-leaf-dep', 'package.json')), true);
      assert.equal(fs.existsSync(path.join(outAbsent, 'node_modules', 'req-peer', 'package.json')), true);
      assert.equal(fs.existsSync(path.join(outAbsent, 'node_modules', 'opt-peer')), false);
      assert.equal(fs.existsSync(path.join(outAbsent, 'node_modules', 'pure-js-optional-bloat')), false);
      assert.equal(fs.existsSync(path.join(outAbsent, 'node_modules', 'dev-only-bloat')), false);
      assert.equal(fs.existsSync(path.join(outAbsent, 'node_modules', '@leaf')), false);

      // Case 2: install optional @earendil-works/pi-ai + its transitive dep -> automatically staged and invalidates cache key
      writeSyntheticNpmPackage(nmDir, '@earendil-works/pi-ai', {
        name: '@earendil-works/pi-ai',
        version: '1.10.0',
        dependencies: { '@earendil-works/pi-schema': '1.10.0' },
      });
      writeSyntheticNpmPackage(nmDir, '@earendil-works/pi-schema', {
        name: '@earendil-works/pi-schema',
        version: '1.10.0',
      });

      const outPresent = path.join(tmp, 'out-with-piai');
      const resPresent = stageRuntimeNodeModules(outPresent, {
        repoRoot: repoDir,
        cacheDir: path.join(tmp, 'cache'),
        offline: true,
      }) as Record<string, unknown>;
      assert.deepEqual(resPresent.includedOptionalRoots, ['@earendil-works/pi-ai']);
      assert.equal(fs.existsSync(path.join(outPresent, 'node_modules', '@earendil-works', 'pi-ai', 'package.json')), true);
      assert.equal(fs.existsSync(path.join(outPresent, 'node_modules', '@earendil-works', 'pi-schema', 'package.json')), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces target OS/arch native .node binary & os/cpu compatibility so cross-platform staging never copies incompatible Linux .node binaries', () => {
    assert.equal(matchesPackagePlatform({ os: ['linux'], cpu: ['x64'] }, 'linux', 'x64'), true);
    assert.equal(matchesPackagePlatform({ os: ['linux'], cpu: ['x64'] }, 'win32', 'x64'), false);
    assert.equal(matchesPackagePlatform({ os: ['!win32'] }, 'darwin', 'arm64'), true);
    assert.equal(matchesPackagePlatform({ os: ['!win32'] }, 'win32', 'x64'), false);

    const tmp = makeTempDir('leaf-i5426-native-cross-');
    try {
      // Check Universal2 Fat Mach-O header matching alongside single-arch ELF/Mach-O/PE
      const fatBin = path.join(tmp, 'universal.node');
      fs.writeFileSync(fatBin, makeFakeUniversalMachOHeader([0x01000007, 0x0100000c]));
      assert.equal(matchesNativeBinaryForTarget(fatBin, 'darwin-arm64'), true);
      assert.equal(matchesNativeBinaryForTarget(fatBin, 'darwin-x64'), true);
      assert.equal(matchesNativeBinaryForTarget(fatBin, 'win-x64'), false);
      assert.equal(matchesNativeBinaryForTarget(fatBin, 'linux-x64'), false);

      // 1. Host-only Linux ELF .node addon: stages for linux-x64, rejected when cross-staging win-x64 or darwin-arm64
      const hostOnlyRepo = path.join(tmp, 'repo-host-addon');
      const hostOnlyNm = path.join(hostOnlyRepo, 'node_modules');
      fs.mkdirSync(hostOnlyNm, { recursive: true });
      fs.writeFileSync(
        path.join(hostOnlyRepo, 'package.json'),
        JSON.stringify({ name: 'host-addon-repo', dependencies: { 'linux-compiled-addon': '1.0.0' } }) + '\n',
      );
      writeSyntheticNpmPackage(
        hostOnlyNm,
        'linux-compiled-addon',
        { name: 'linux-compiled-addon', version: '1.0.0' },
        {
          'index.js': 'export const ok = true;\n',
          'build/Release/addon.node': makeFakeExecutableHeader('linux-x64'),
        },
      );

      const outLinux = path.join(tmp, 'out-linux');
      stageRuntimeNodeModules(outLinux, {
        repoRoot: hostOnlyRepo,
        target: 'linux-x64',
        cacheDir: path.join(tmp, 'cache'),
        offline: true,
      });
      assert.equal(
        fs.existsSync(path.join(outLinux, 'node_modules', 'linux-compiled-addon', 'build', 'Release', 'addon.node')),
        true,
      );

      for (const crossTarget of ['win-x64', 'darwin-arm64'] as const) {
        const crossPlan = resolveLocalRuntimeDependencyPlan({
          repoRoot: hostOnlyRepo,
          target: crossTarget,
        }) as { ok: boolean; reason?: string };
        assert.equal(crossPlan.ok, false);
        assert.match(String(crossPlan.reason), /incompatible with target/);

        const outCross = path.join(tmp, `out-${crossTarget}`);
        assert.throws(
          () =>
            stageRuntimeNodeModules(outCross, {
              repoRoot: hostOnlyRepo,
              target: crossTarget,
              cacheDir: path.join(tmp, 'cache'),
              offline: true,
            }),
          /Cannot stage runtime node_modules.*incompatible with target/,
        );
        assert.equal(fs.existsSync(path.join(outCross, 'node_modules')), false);
      }

      // 2. Multi-prebuild package + platform-specific optionalDependencies:
      //    cross-staging win-x64 or darwin-arm64 on Linux copies ONLY target-matching .node binaries!
      const multiRepo = path.join(tmp, 'repo-multi-native');
      const multiNm = path.join(multiRepo, 'node_modules');
      fs.mkdirSync(multiNm, { recursive: true });
      fs.writeFileSync(
        path.join(multiRepo, 'package.json'),
        JSON.stringify({
          name: 'multi-native-repo',
          dependencies: { 'multi-prebuild-pkg': '1.0.0', 'napi-style-pkg': '1.0.0' },
        }) + '\n',
      );
      writeSyntheticNpmPackage(
        multiNm,
        'multi-prebuild-pkg',
        { name: 'multi-prebuild-pkg', version: '1.0.0' },
        {
          'index.js': 'export const ok = true;\n',
          'prebuilds/linux-x64/binding.node': makeFakeExecutableHeader('linux-x64'),
          'prebuilds/darwin-arm64/binding.node': makeFakeUniversalMachOHeader([0x01000007, 0x0100000c]),
          'prebuilds/win32-x64/binding.node': makeFakeExecutableHeader('win-x64'),
        },
      );
      writeSyntheticNpmPackage(multiNm, 'napi-style-pkg', {
        name: 'napi-style-pkg',
        version: '1.0.0',
        optionalDependencies: {
          '@napi-style/linux-x64': '1.0.0',
          '@napi-style/win32-x64': '1.0.0',
        },
      });
      writeSyntheticNpmPackage(
        multiNm,
        '@napi-style/linux-x64',
        { name: '@napi-style/linux-x64', version: '1.0.0', os: ['linux'], cpu: ['x64'] },
        { 'index.js': 'export default 1;\n', 'native.node': makeFakeExecutableHeader('linux-x64') },
      );

      // Before @napi-style/win32-x64 is installed on disk, staging win-x64 refuses to pretend Linux node_modules satisfies win-x64
      const missingWinPlan = resolveLocalRuntimeDependencyPlan({
        repoRoot: multiRepo,
        target: 'win-x64',
      }) as { ok: boolean; reason?: string };
      assert.equal(missingWinPlan.ok, false);
      assert.match(String(missingWinPlan.reason), /platform-specific optionalDependencies/);

      // Once @napi-style/win32-x64 is present, staging win-x64 copies ONLY win32-x64 binaries and ZERO Linux .node files
      writeSyntheticNpmPackage(
        multiNm,
        '@napi-style/win32-x64',
        { name: '@napi-style/win32-x64', version: '1.0.0', os: ['win32'], cpu: ['x64'] },
        { 'index.js': 'export default 1;\n', 'native.node': makeFakeExecutableHeader('win-x64') },
      );

      const stagedWin = path.join(tmp, 'staged-win-x64');
      stageRuntimeNodeModules(stagedWin, {
        repoRoot: multiRepo,
        target: 'win-x64',
        cacheDir: path.join(tmp, 'cache'),
        offline: true,
      });
      const winCheck = verifyStagedNodeModulesNativeBinaries(path.join(stagedWin, 'node_modules'), 'win-x64');
      assert.deepEqual(winCheck.addonFiles, [
        '@napi-style/win32-x64/native.node',
        'multi-prebuild-pkg/prebuilds/win32-x64/binding.node',
      ]);
      assert.equal(fs.existsSync(path.join(stagedWin, 'node_modules', '@napi-style', 'linux-x64')), false);
      assert.equal(
        fs.existsSync(path.join(stagedWin, 'node_modules', 'multi-prebuild-pkg', 'prebuilds', 'linux-x64')),
        false,
      );

      // Post-stage tamper check: injecting a Linux ELF .node into a win-x64 tree fails closed immediately
      const rogueAddon = path.join(stagedWin, 'node_modules', 'multi-prebuild-pkg', 'rogue-linux.node');
      fs.writeFileSync(rogueAddon, makeFakeExecutableHeader('linux-x64'));
      assert.throws(
        () => verifyStagedNodeModulesNativeBinaries(path.join(stagedWin, 'node_modules'), 'win-x64'),
        /incompatible native addon for target win-x64/,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
