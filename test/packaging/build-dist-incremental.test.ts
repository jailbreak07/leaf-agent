import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDistTreeFresh } from '../../packages/cli/bin/cli-runtime.mjs';
import { runBuildDist, verifySourceDistFreshness } from '../../scripts/build-dist.mjs';
import { verifyReleaseDistFreshness } from '../../scripts/check-dist.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BUILD_DIST_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-dist.mjs');
const CHECK_DIST_SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-dist.mjs');

interface FixtureRepo {
  root: string;
  homeDir: string;
  cacheDir: string;
  env: NodeJS.ProcessEnv;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function createCleanFixtureRepo(t: { after: (fn: () => void) => void }): FixtureRepo {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-build-dist-inc-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const root = path.join(base, 'repo');
  const homeDir = path.join(base, 'home');
  const cacheDir = path.join(base, 'check-cache');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

  // Symlink root node_modules so esbuild resolves cleanly without copying dependencies.
  const repoNodeModules = path.join(REPO_ROOT, 'node_modules');
  if (fs.existsSync(repoNodeModules)) {
    fs.symlinkSync(repoNodeModules, path.join(root, 'node_modules'), 'dir');
  }

  writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'fixture-monorepo', type: 'module' }, null, 2),
  );

  // packages/platform (watched by ctx-bundle; shared.ts is imported by ctx/index.ts via barrel)
  writeFile(
    path.join(root, 'packages/platform/package.json'),
    JSON.stringify({ name: '@fixture/platform', type: 'module' }, null, 2),
  );
  writeFile(
    path.join(root, 'packages/platform/src/shared.ts'),
    'export const SHARED_TOKEN: string = "v1";\n',
  );
  writeFile(
    path.join(root, 'packages/platform/src/unused.ts'),
    'export const UNUSED_HELPER: number = 1;\n',
  );
  writeFile(
    path.join(root, 'packages/platform/src/index.ts'),
    'export { SHARED_TOKEN } from "./shared.ts";\nexport { UNUSED_HELPER } from "./unused.ts";\n',
  );

  // packages/kernel (watched by ctx-bundle; extra.ts is NOT imported by ctx/index.ts)
  writeFile(
    path.join(root, 'packages/kernel/package.json'),
    JSON.stringify({ name: '@fixture/kernel', type: 'module' }, null, 2),
  );
  writeFile(
    path.join(root, 'packages/kernel/src/extra.ts'),
    'export const KERNEL_EXTRA: number = 10;\n',
  );
  writeFile(
    path.join(root, 'packages/kernel/src/index.ts'),
    'export { KERNEL_EXTRA } from "./extra.ts";\n',
  );

  // packages/gateway (not in CTX_BUNDLE_WATCH_PACKAGES)
  writeFile(
    path.join(root, 'packages/gateway/package.json'),
    JSON.stringify({ name: '@fixture/gateway', type: 'module' }, null, 2),
  );
  writeFile(
    path.join(root, 'packages/gateway/src/alpha.ts'),
    'export const ALPHA: string = "alpha-1";\n',
  );
  writeFile(
    path.join(root, 'packages/gateway/src/beta.ts'),
    'export const BETA: string = "beta-1";\n',
  );
  writeFile(
    path.join(root, 'packages/gateway/src/nested/removable.ts'),
    'export const REMOVABLE: boolean = true;\n',
  );
  writeFile(
    path.join(root, 'packages/gateway/src/index.ts'),
    'export { ALPHA } from "./alpha.ts";\nexport { BETA } from "./beta.ts";\n',
  );

  // packages/cli (hosts ctx entrypoint + non-ctx sibling leaf.ts)
  writeFile(
    path.join(root, 'packages/cli/package.json'),
    JSON.stringify({ name: '@fixture/cli', type: 'module' }, null, 2),
  );
  writeFile(
    path.join(root, 'packages/cli/src/ctx/index.ts'),
    'import { SHARED_TOKEN } from "../../../platform/src/index.ts";\nexport function runCtxCli(): string { return SHARED_TOKEN; }\n',
  );
  writeFile(
    path.join(root, 'packages/cli/src/leaf.ts'),
    'export const LEAF_CLI_VERSION: number = 1;\n',
  );

  // Clean env-i style environment (never inherits live LEAF_* variables)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: base,
    LEAF_BUILD_CHECK_CACHE_DIR: cacheDir,
  };

  return { root, homeDir, cacheDir, env };
}

function runNodeClean(
  args: string[],
  fixture: FixtureRepo,
  cwd = fixture.root,
): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, args, {
    cwd,
    env: fixture.env,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('scripts/build-dist.mjs code-split incremental cache and --check accuracy', () => {
  it('builds cold, hits warm no-op cache with 0 reads, and reuses ctx-bundle across non-ctx edits', async (t) => {
    const fixture = createCleanFixtureRepo(t);
    const { root, env } = fixture;

    // Allow fixture source ctimes to settle outside the 50ms racy window before cold build
    // writes `.build-meta.json` stamps (matching real checkouts where sources predate dist builds).
    sleepMs(65);

    // 1. Cold build via CLI under clean env -i
    const coldCli = runNodeClean([BUILD_DIST_SCRIPT, '--root', root], fixture);
    assert.equal(coldCli.status, 0, String(coldCli.stderr));
    assert.equal(isDistTreeFresh(root), true);

    const buildMetaPath = path.join(root, 'packages', 'cli', 'dist', '.build-meta.json');
    assert.equal(fs.existsSync(buildMetaPath), true, `expected ${buildMetaPath}`);
    const initialCheck = verifyReleaseDistFreshness(root);
    assert.ok(initialCheck.checkedFiles >= 5, `expected code-split outputs, got ${initialCheck.checkedFiles}`);

    // Allow newly emitted dist output ctimes to settle outside the 50ms racy window.
    sleepMs(65);

    // 2. Warm --check and check:dist both pass with 0 content reads via build-meta stamps.
    const checkCli = runNodeClean([BUILD_DIST_SCRIPT, '--check', '--root', root], fixture);
    assert.equal(checkCli.status, 0, String(checkCli.stderr));
    const checkDistCli = runNodeClean([CHECK_DIST_SCRIPT, root], fixture);
    assert.equal(checkDistCli.status, 0, String(checkDistCli.stderr));

    const verifiedWarm = verifySourceDistFreshness(root, { env });
    assert.equal(verifiedWarm.cacheHit, 'package-stamp');
    assert.equal(verifiedWarm.contentFilesHashed, 0);

    // 3. Warm no-op build emits 0 outputs and reuses both dist bundle and ctx-bundle.
    const warmBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.equal(warmBuild.emittedCount, 0);
    assert.equal(warmBuild.reusedDistBundle, true);
    assert.equal(warmBuild.reusedCtxBundle, true);
    assert.deepEqual(warmBuild.rebuiltPackages, []);

    // 4. Editing 1 file in a non-ctx package (gateway) rebuilds code-split dist and reuses ctx-bundle.
    const bundleEntry = path.join(root, 'packages/cli/dist/ctx-bundle/index.js');
    const bundleMtimeBefore = fs.statSync(bundleEntry).mtimeMs;

    writeFile(
      path.join(root, 'packages/gateway/src/alpha.ts'),
      'export const ALPHA: string = "alpha-2";\n',
    );
    assert.equal(runNodeClean([BUILD_DIST_SCRIPT, '--check', '--root', root], fixture).status, 1);

    const gwEditBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.ok(gwEditBuild.emittedCount > 0);
    assert.equal(gwEditBuild.reusedDistBundle, false);
    assert.deepEqual(gwEditBuild.rebuiltPackages, ['gateway']);
    assert.equal(gwEditBuild.reusedCtxBundle, true);
    assert.equal(fs.statSync(bundleEntry).mtimeMs, bundleMtimeBefore);
    assert.equal(runNodeClean([BUILD_DIST_SCRIPT, '--check', '--root', root], fixture).status, 0);
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, gwEditBuild.outputCount);

    // 5. Editing 1 file in a watched package (kernel) NOT in ctxInputs skips ctx-bundle rebuild.
    writeFile(
      path.join(root, 'packages/kernel/src/extra.ts'),
      'export const KERNEL_EXTRA: number = 20;\n',
    );
    const kernelEditBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.ok(kernelEditBuild.emittedCount > 0);
    assert.deepEqual(kernelEditBuild.rebuiltPackages, ['kernel']);
    assert.equal(kernelEditBuild.reusedCtxBundle, true);
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, kernelEditBuild.outputCount);

    // 6. Editing a bundled dependency outside the CLI startup check must still rebuild both bundles.
    const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(bundleEntry), '.meta.json'), 'utf8'));
    assert.ok(!meta.ctxInputs.includes('packages/platform/src/shared.ts'));
    assert.ok(meta.ctxBuildInputs.includes('packages/platform/src/shared.ts'));
    writeFile(
      path.join(root, 'packages/platform/src/shared.ts'),
      'export const SHARED_TOKEN: string = "v2";\n',
    );
    const ctxInputBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.ok(ctxInputBuild.emittedCount > 0);
    assert.deepEqual(ctxInputBuild.rebuiltPackages, ['platform']);
    assert.equal(ctxInputBuild.reusedCtxBundle, false);

    const bundledMod = await import(`${pathToFileURL(bundleEntry).href}?t=${Date.now()}`);
    assert.equal(bundledMod.runCtxCli(), 'v2');
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, ctxInputBuild.outputCount);

    // 7. Deleting packages/cli/dist rebuilds dist + ctx-bundle cleanly.
    fs.rmSync(path.join(root, 'packages/cli/dist'), { recursive: true, force: true });
    const cliOnlyRebuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.ok(cliOnlyRebuild.emittedCount > 0);
    assert.equal(cliOnlyRebuild.reusedCtxBundle, false);
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, cliOnlyRebuild.outputCount);
  });

  it('propagates file deletions, prunes orphan dist files/packages, heals CoW timestamps, and catches older-mtime edits', async (t) => {
    const fixture = createCleanFixtureRepo(t);
    const { root } = fixture;

    const cold = await runBuildDist({ repoRoot: root, quiet: true });
    sleepMs(65);

    // 1. Orphan compiled JS dropped into a package dist dir: --check fails on orphan, build prunes it.
    const orphanJs = path.join(root, 'packages/gateway/dist/nested/orphan.js');
    writeFile(orphanJs, 'export const orphan = true;\n');
    assert.throws(() => verifySourceDistFreshness(root, { env: fixture.env }), /orphan compiled JS/);
    assert.equal(runNodeClean([BUILD_DIST_SCRIPT, '--check', '--root', root], fixture).status, 1);

    const pruneOrphanBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.ok(pruneOrphanBuild.removedCount >= 1);
    assert.equal(pruneOrphanBuild.reusedCtxBundle, true);
    assert.equal(fs.existsSync(orphanJs), false);
    assert.equal(fs.existsSync(path.dirname(orphanJs)), false);
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, cold.outputCount);

    // 2. Deleting an unreferenced source file triggers clean rebuild without rebuilding ctx-bundle.
    fs.unlinkSync(path.join(root, 'packages/gateway/src/nested/removable.ts'));
    assert.equal(runNodeClean([BUILD_DIST_SCRIPT, '--check', '--root', root], fixture).status, 1);
    const deleteSrcBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.equal(deleteSrcBuild.reusedCtxBundle, true);
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, deleteSrcBuild.outputCount);

    // 3. Orphan dist-only package (e.g. removed package across CoW worktree branch): pruned cleanly.
    const orphanDistFile = path.join(root, 'packages/removed-pkg/dist/stale.js');
    writeFile(orphanDistFile, 'export const stale = 1;\n');
    assert.throws(() => verifyReleaseDistFreshness(root), /Inconsistent hybrid release layout/);

    const prunePkgBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.deepEqual(prunePkgBuild.prunedPackages, ['removed-pkg']);
    assert.equal(fs.existsSync(path.join(root, 'packages/removed-pkg/dist')), false);
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, prunePkgBuild.outputCount);

    // 4. CoW worktree timestamp shift (all src files newer than dist, content identical):
    // heals timestamps without re-running esbuild and reuses ctx-bundle.
    const futureSec = Date.now() / 1000 + 5;
    for (const pkg of ['cli', 'gateway', 'kernel', 'platform']) {
      const srcDir = path.join(root, 'packages', pkg, 'src');
      const stack = [srcDir];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else if (entry.name.endsWith('.ts')) fs.utimesSync(full, futureSec, futureSec);
        }
      }
    }
    const cowHealBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.equal(cowHealBuild.emittedCount, 0);
    assert.equal(cowHealBuild.reusedDistBundle, true);
    assert.equal(cowHealBuild.timestampHealedCount, cowHealBuild.outputCount);
    assert.equal(cowHealBuild.reusedCtxBundle, true);
    assert.equal(isDistTreeFresh(root), true);
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, cowHealBuild.outputCount);

    // 5. Mixed edit in same package: alpha.ts has newer mtime AND beta.ts has content changed with OLDER mtime.
    // Compiled gateway/dist/index.js MUST include both updated values (zero silent stale output).
    const alphaSrc = path.join(root, 'packages/gateway/src/alpha.ts');
    const betaSrc = path.join(root, 'packages/gateway/src/beta.ts');
    const gatewayDist = path.join(root, 'packages/gateway/dist/index.js');
    writeFile(alphaSrc, 'export const ALPHA: string = "alpha-3";\n');
    writeFile(betaSrc, 'export const BETA: string = "beta-9";\n');
    fs.utimesSync(betaSrc, 1, 1);

    const mixedBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.ok(mixedBuild.emittedCount > 0);
    const gatewayCode = fs.readFileSync(gatewayDist, 'utf8');
    assert.match(gatewayCode, /alpha-3/);
    assert.match(gatewayCode, /beta-9/);
    assert.equal(verifyReleaseDistFreshness(root).checkedFiles, mixedBuild.outputCount);

    // 6. Corrupted dist output file (same byte length, same mtime, different bytes) is caught & repaired.
    const prevGatewayStat = fs.statSync(gatewayDist);
    const goodGatewayJs = fs.readFileSync(gatewayDist, 'utf8');
    const corruptedJs = goodGatewayJs.replace('alpha-3', 'corrupt');
    assert.equal(corruptedJs.length, goodGatewayJs.length);
    fs.writeFileSync(gatewayDist, corruptedJs, 'utf8');
    fs.utimesSync(gatewayDist, prevGatewayStat.atime, prevGatewayStat.mtime);
    assert.throws(() => verifySourceDistFreshness(root, { env: fixture.env }), /output SHA-256 mismatch/);

    const repairBuild = await runBuildDist({ repoRoot: root, quiet: true });
    assert.ok(repairBuild.emittedCount > 0);
    assert.equal(fs.readFileSync(gatewayDist, 'utf8'), goodGatewayJs);
  });

  it('caches negative --check results on unchanged stale trees and invalidates immediately on change', async (t) => {
    const fixture = createCleanFixtureRepo(t);
    const { root, env } = fixture;

    await runBuildDist({ repoRoot: root, quiet: true });

    // Edit gateway/src/beta.ts with identical byte size and older mtime so mtime/size checks pass
    // and content SHA-256 verification is required to detect staleness.
    const betaSrc = path.join(root, 'packages/gateway/src/beta.ts');
    const origBeta = fs.readFileSync(betaSrc, 'utf8');
    const mutatedBeta = origBeta.replace('beta-1', 'beta-2');
    assert.equal(mutatedBeta.length, origBeta.length);
    fs.writeFileSync(betaSrc, mutatedBeta, 'utf8');
    fs.utimesSync(betaSrc, 1, 1);

    // Wait outside RACY_FS_WINDOW_MS so the negative check result can be cached safely.
    sleepMs(70);

    // First check hashes content and throws stale manifest mismatch.
    let firstErr: (Error & { cacheHit?: string; contentFilesHashed?: number }) | null = null;
    try {
      verifySourceDistFreshness(root, { env });
    } catch (err) {
      firstErr = err as Error & { cacheHit?: string; contentFilesHashed?: number };
    }
    assert.ok(firstErr, 'Expected first check to throw on stale content');
    assert.match(firstErr.message, /source manifest mismatch/);
    assert.equal(firstErr.cacheHit, 'none');
    assert.ok((firstErr.contentFilesHashed ?? 0) > 0);

    // Second check on the exact same untouched stale tree hits the negative cache with 0 content reads.
    let secondErr: (Error & { cacheHit?: string; contentFilesHashed?: number }) | null = null;
    try {
      verifySourceDistFreshness(root, { env });
    } catch (err) {
      secondErr = err as Error & { cacheHit?: string; contentFilesHashed?: number };
    }
    assert.ok(secondErr, 'Expected second check to throw from negative cache');
    assert.equal(secondErr.message, firstErr.message);
    assert.equal(secondErr.cacheHit, 'negative');
    assert.equal(secondErr.contentFilesHashed, 0);

    // CLI `--check` under clean env -i also returns exit 1 while stale, then 0 once rebuilt.
    const staleCli = runNodeClean([BUILD_DIST_SCRIPT, '--check', '--root', root], fixture);
    assert.equal(staleCli.status, 1);
    assert.match(String(staleCli.stderr), /source manifest mismatch/);

    const rebuildCli = runNodeClean([BUILD_DIST_SCRIPT, '--root', root], fixture);
    assert.equal(rebuildCli.status, 0, String(rebuildCli.stderr));

    const freshCli = runNodeClean([BUILD_DIST_SCRIPT, '--check', '--root', root], fixture);
    assert.equal(freshCli.status, 0, String(freshCli.stderr));
  });
});
