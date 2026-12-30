import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTempDirTracker } from './helpers/tmp.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..', '..');
const STAGE_SCRIPT_PATH = path.join(
  REPO_ROOT,
  'apps',
  'desktop',
  'scripts',
  'stage-local-runtime.mjs',
);

interface ResolvedDependencyPlan {
  ok: boolean;
  target: string;
  targetPlatform?: string;
  targetArch?: string;
  sourceRoot?: string;
  sourceNodeModulesDir?: string;
  packages?: Array<{ name: string; relInstallPath: string }>;
  includedOptionalRoots?: string[];
  skippedOptionalRoots?: Array<{ name: string; reason: string }>;
  cacheKey?: string;
  reason?: string;
}

interface StageNodeModulesResult {
  source: 'local-node-modules' | 'cache' | 'npm-install';
  target: string;
  packageCount: number;
  prePruned: boolean;
  prunedFiles: number;
  prunedBytes: number;
  prunedDirs: number;
  includedOptionalRoots: string[];
}

interface StageLocalRuntimeModule {
  matchesPackagePlatform: (
    pkg: Record<string, unknown>,
    targetPlatform: string,
    targetArch: string,
    targetLibc?: string | null,
  ) => boolean;
  resolveLocalRuntimeDependencyPlan: (opts?: Record<string, unknown>) => ResolvedDependencyPlan;
  stageRuntimeNodeModules: (
    outDir: string,
    opts?: Record<string, unknown>,
  ) => StageNodeModulesResult;
}

let cachedStageModPromise: Promise<StageLocalRuntimeModule> | null = null;
function loadStageLocalRuntimeModule(): Promise<StageLocalRuntimeModule> {
  if (!cachedStageModPromise) {
    cachedStageModPromise = import(
      pathToFileURL(STAGE_SCRIPT_PATH).href
    ) as unknown as Promise<StageLocalRuntimeModule>;
  }
  return cachedStageModPromise;
}

function makeFakeExecutableHeader(
  target: 'linux-x64' | 'linux-arm64' | 'darwin-arm64' | 'darwin-x64' | 'win-x64',
): Buffer {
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

function setUniformTreeTimestamp(rootDir: string, epochSec: number): void {
  const walk = (p: string) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(p)) {
        walk(path.join(p, entry));
      }
    }
    fs.utimesSync(p, epochSec, epochSec);
  };
  walk(rootDir);
}

describe('stage-local-runtime corrupted cache self-healing, source content cache keys & platform optional native bindings', () => {
  it('1a: self-heals corrupted or partial node_modules template cache entries and never copies unverified broken cacheNmDir on rename races', async () => {
    const mod = await loadStageLocalRuntimeModule();
    const tracker = createTempDirTracker('leaf-i5491-nm-cache-');
    try {
      const tmp = tracker.makeDir();
      const repoDir = path.join(tmp, 'repo');
      const nmDir = path.join(repoDir, 'node_modules');
      const cacheDir = path.join(tmp, 'stage-cache');
      fs.mkdirSync(nmDir, { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        `${JSON.stringify({
          name: 'i5491-cache-repo',
          version: '0.1.0',
          type: 'module',
          dependencies: {
            'dep-a': '1.0.0',
            'dep-b': '1.0.0',
          },
        })}\n`,
        'utf8',
      );
      writeSyntheticNpmPackage(
        nmDir,
        'dep-a',
        { name: 'dep-a', version: '1.0.0' },
        { 'index.js': 'export const a = "healthy-a";\n' },
      );
      writeSyntheticNpmPackage(
        nmDir,
        'dep-b',
        { name: 'dep-b', version: '1.0.0' },
        { 'index.js': 'export const b = "healthy-b";\n' },
      );

      const plan = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: repoDir,
        target: 'linux-x64',
      });
      assert.equal(plan.ok, true);
      assert.ok(plan.cacheKey);

      const cacheParentDir = path.join(cacheDir, 'node-modules');
      const cacheEntryDir = path.join(
        cacheParentDir,
        `${plan.target}-${plan.cacheKey.slice(0, 28)}`,
      );
      const cacheMetaPath = path.join(cacheEntryDir, '.template-meta.json');
      const cacheNmDir = path.join(cacheEntryDir, 'node_modules');

      // 1. Cold build populates cacheEntryDir; warm build hits cache.
      const outCold = path.join(tmp, 'out-cold');
      const coldRes = mod.stageRuntimeNodeModules(outCold, {
        repoRoot: repoDir,
        target: 'linux-x64',
        cacheDir,
        offline: true,
      });
      assert.equal(coldRes.source, 'local-node-modules');
      assert.equal(fs.existsSync(cacheMetaPath), true);

      const outWarm = path.join(tmp, 'out-warm');
      const warmRes = mod.stageRuntimeNodeModules(outWarm, {
        repoRoot: repoDir,
        target: 'linux-x64',
        cacheDir,
        offline: true,
      });
      assert.equal(warmRes.source, 'cache');

      // 2. Corrupt .template-meta.json AND truncate cacheNmDir (delete dep-b + plant corrupt canary).
      //    Previously renameSync(tmpBuildDir, cacheEntryDir) hit ENOTEMPTY and catch copied broken cacheNmDir!
      fs.writeFileSync(cacheMetaPath, '{corrupted-json', 'utf8');
      fs.rmSync(path.join(cacheNmDir, 'dep-b'), { recursive: true, force: true });
      fs.writeFileSync(path.join(cacheNmDir, 'dep-a', 'CORRUPT_CANARY.js'), 'bad\n', 'utf8');

      const outHealed = path.join(tmp, 'out-healed');
      const healedRes = mod.stageRuntimeNodeModules(outHealed, {
        repoRoot: repoDir,
        target: 'linux-x64',
        cacheDir,
        offline: true,
      });
      assert.equal(healedRes.source, 'local-node-modules');
      assert.equal(
        fs.readFileSync(path.join(outHealed, 'node_modules', 'dep-b', 'index.js'), 'utf8'),
        'export const b = "healthy-b";\n',
      );
      assert.equal(
        fs.existsSync(path.join(outHealed, 'node_modules', 'dep-a', 'CORRUPT_CANARY.js')),
        false,
      );
      // Verify cacheEntryDir itself was atomically healed and no .stale-*/.tmp-* dirs leaked.
      const parsedHealedMeta = JSON.parse(fs.readFileSync(cacheMetaPath, 'utf8')) as {
        version: number;
        cacheKey: string;
        packageCount: number;
      };
      assert.equal(parsedHealedMeta.version, 1);
      assert.equal(parsedHealedMeta.cacheKey, plan.cacheKey);
      assert.equal(parsedHealedMeta.packageCount, 2);
      assert.deepEqual(
        fs.readdirSync(cacheParentDir).filter((n) => n.includes('.stale-') || n.startsWith('.tmp-')),
        [],
      );

      // Next stage call must hit the freshly healed cache cleanly.
      const outAfterHeal = path.join(tmp, 'out-after-heal');
      const afterHealRes = mod.stageRuntimeNodeModules(outAfterHeal, {
        repoRoot: repoDir,
        target: 'linux-x64',
        cacheDir,
        offline: true,
      });
      assert.equal(afterHealRes.source, 'cache');
      assert.equal(
        fs.existsSync(path.join(outAfterHeal, 'node_modules', 'dep-b', 'package.json')),
        true,
      );

      // 3. Valid JSON syntax with missing fields OR deleted cached package directory must also trigger self-heal.
      fs.rmSync(path.join(cacheNmDir, 'dep-b'), { recursive: true, force: true });
      const outMissingPkgHeal = path.join(tmp, 'out-missing-pkg-heal');
      const missingPkgHealRes = mod.stageRuntimeNodeModules(outMissingPkgHeal, {
        repoRoot: repoDir,
        target: 'linux-x64',
        cacheDir,
        offline: true,
      });
      assert.equal(missingPkgHealRes.source, 'local-node-modules');
      assert.equal(
        fs.existsSync(path.join(outMissingPkgHeal, 'node_modules', 'dep-b', 'package.json')),
        true,
      );

      // 4. Simulate renameSync race failure in catch branch while cacheEntryDir still holds broken metadata
      //    and truncated cacheNmDir: must copy from complete tmpBuildDir, NEVER from broken cacheNmDir!
      fs.writeFileSync(cacheMetaPath, '{still-corrupt', 'utf8');
      fs.rmSync(path.join(cacheNmDir, 'dep-b'), { recursive: true, force: true });
      fs.writeFileSync(path.join(cacheNmDir, 'dep-a', 'RACE_POISON.js'), 'poison\n', 'utf8');

      const outRaceSafe = path.join(tmp, 'out-race-safe');
      const raceSafeRes = mod.stageRuntimeNodeModules(outRaceSafe, {
        repoRoot: repoDir,
        target: 'linux-x64',
        cacheDir,
        offline: true,
        renameSyncImpl: () => {
          const err = Object.assign(new Error('ENOTEMPTY: directory not empty'), {
            code: 'ENOTEMPTY',
          });
          throw err;
        },
      });
      assert.equal(raceSafeRes.source, 'local-node-modules');
      assert.equal(
        fs.existsSync(path.join(outRaceSafe, 'node_modules', 'dep-b', 'package.json')),
        true,
        'catch fallback must copy complete tmpBuildDir/node_modules instead of truncated cacheNmDir',
      );
      assert.equal(
        fs.existsSync(path.join(outRaceSafe, 'node_modules', 'dep-a', 'RACE_POISON.js')),
        false,
        'catch fallback must never copy unverified cacheNmDir contents',
      );

      // 5. Simulate concurrent process finishing valid cacheEntryDir right as our renameSync throws EEXIST:
      //    heal cacheEntryDir inside renameSyncImpl before throwing, proving verified concurrent cache reuse works.
      const outConcurrentValid = path.join(tmp, 'out-concurrent-valid');
      const concurrentRes = mod.stageRuntimeNodeModules(outConcurrentValid, {
        repoRoot: repoDir,
        target: 'linux-x64',
        cacheDir,
        offline: true,
        renameSyncImpl: (src: string, dst: string) => {
          if (dst === cacheEntryDir) {
            // Simulate winning concurrent worker having just written a complete, valid cacheEntryDir
            const winnerSrc = 'export const winner = true;\n';
            fs.rmSync(cacheEntryDir, { recursive: true, force: true });
            fs.cpSync(src, cacheEntryDir, { recursive: true });
            fs.writeFileSync(
              path.join(cacheNmDir, 'dep-a', 'CONCURRENT_WINNER.js'),
              winnerSrc,
              'utf8',
            );
            const metaPath = path.join(cacheEntryDir, '.template-meta.json');
            const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
              fileCount: number;
              totalBytes: number;
            };
            meta.fileCount += 1;
            meta.totalBytes += Buffer.byteLength(winnerSrc, 'utf8');
            fs.writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, 'utf8');
            throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' });
          }
          fs.renameSync(src, dst);
        },
      });
      assert.equal(concurrentRes.source, 'local-node-modules');
      assert.equal(
        fs.existsSync(path.join(outConcurrentValid, 'node_modules', 'dep-a', 'package.json')),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(outConcurrentValid, 'node_modules', 'dep-b', 'package.json')),
        true,
      );
      // Subsequent staging reuses the preserved winning cacheEntryDir (`source: 'cache'`).
      const outFromPreservedWinner = path.join(tmp, 'out-from-preserved-winner');
      const reusedRes = mod.stageRuntimeNodeModules(outFromPreservedWinner, {
        repoRoot: repoDir,
        target: 'linux-x64',
        cacheDir,
        offline: true,
      });
      assert.equal(reusedRes.source, 'cache');
      assert.equal(
        fs.existsSync(path.join(outFromPreservedWinner, 'node_modules', 'dep-a', 'CONCURRENT_WINNER.js')),
        true,
        'preserved concurrent cache winner is reused when .template-meta.json and packages are verified valid',
      );
    } finally {
      tracker.cleanup();
    }
  });

  it('2: resolveLocalRuntimeDependencyPlan cacheKey invalidates on same-mtime/same-size.js/.mjs/.cjs/.wasm edits and isolates distinct sourceNodeModulesDir', async () => {
    const mod = await loadStageLocalRuntimeModule();
    const tracker = createTempDirTracker('leaf-i5491-cachekey-');
    try {
      const tmp = tracker.makeDir();
      const cacheDir = path.join(tmp, 'shared-cache');
      const fixedEpochSec = 1_700_000_000;

      const buildFixtureRepo = (dirName: string): string => {
        const repoDir = path.join(tmp, dirName);
        const nmDir = path.join(repoDir, 'node_modules');
        fs.mkdirSync(nmDir, { recursive: true });
        fs.writeFileSync(
          path.join(repoDir, 'package.json'),
          `${JSON.stringify({
            name: 'i5491-key-fixture',
            version: '0.1.0',
            type: 'module',
            dependencies: {
              'codec-pkg': '1.0.0',
            },
          })}\n`,
          'utf8',
        );
        const initialWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x11]);
        writeSyntheticNpmPackage(
          nmDir,
          'codec-pkg',
          { name: 'codec-pkg', version: '1.0.0' },
          {
            'index.js': 'export const VERSION_TAG = "v1";\n',
            'helper.mjs': 'export const HELPER_TAG = "m1";\n',
            'legacy.cjs': 'module.exports = { tag: "c1" };\n',
            'codec.wasm': initialWasm,
          },
        );
        setUniformTreeTimestamp(repoDir, fixedEpochSec);
        return repoDir;
      };

      const repoA = buildFixtureRepo('repo-a');
      const repoB = buildFixtureRepo('repo-b');

      // 1. Cross-directory isolation: identical package.json, file contents, and timestamps in
      //    distinct sourceNodeModulesDir roots must yield distinct cacheKeys.
      const planA1 = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: repoA,
        target: 'linux-x64',
      });
      const planB1 = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: repoB,
        target: 'linux-x64',
      });
      assert.equal(planA1.ok, true);
      assert.equal(planB1.ok, true);
      assert.notEqual(planA1.sourceNodeModulesDir, planB1.sourceNodeModulesDir);
      assert.notEqual(
        planA1.cacheKey,
        planB1.cacheKey,
        'Distinct sourceNodeModulesDir paths must never share the same global cacheKey',
      );

      // Stage repoA to warm shared cache
      const outA1 = path.join(tmp, 'out-a1');
      assert.equal(
        mod.stageRuntimeNodeModules(outA1, {
          repoRoot: repoA,
          target: 'linux-x64',
          cacheDir,
          offline: true,
        }).source,
        'local-node-modules',
      );
      const outA1Warm = path.join(tmp, 'out-a1-warm');
      assert.equal(
        mod.stageRuntimeNodeModules(outA1Warm, {
          repoRoot: repoA,
          target: 'linux-x64',
          cacheDir,
          offline: true,
        }).source,
        'cache',
      );

      // 2. Same package.json, same byte length, AND identical restored mtime on .js edit -> must miss old cache!
      const jsFile = path.join(repoA, 'node_modules', 'codec-pkg', 'index.js');
      fs.writeFileSync(jsFile, 'export const VERSION_TAG = "v2";\n', 'utf8');
      setUniformTreeTimestamp(repoA, fixedEpochSec);

      const planA2 = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: repoA,
        target: 'linux-x64',
      });
      assert.notEqual(planA2.cacheKey, planA1.cacheKey, 'In-place .js edit with same mtime must change cacheKey');

      const outA2 = path.join(tmp, 'out-a2');
      const resA2 = mod.stageRuntimeNodeModules(outA2, {
        repoRoot: repoA,
        target: 'linux-x64',
        cacheDir,
        offline: true,
      });
      assert.equal(resA2.source, 'local-node-modules');
      assert.equal(
        fs.readFileSync(path.join(outA2, 'node_modules', 'codec-pkg', 'index.js'), 'utf8'),
        'export const VERSION_TAG = "v2";\n',
      );

      // 3. Same-length, same-mtime .mjs and .cjs edits -> must each change cacheKey
      const mjsFile = path.join(repoA, 'node_modules', 'codec-pkg', 'helper.mjs');
      fs.writeFileSync(mjsFile, 'export const HELPER_TAG = "m2";\n', 'utf8');
      setUniformTreeTimestamp(repoA, fixedEpochSec);
      const planA3 = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: repoA,
        target: 'linux-x64',
      });
      assert.notEqual(planA3.cacheKey, planA2.cacheKey, 'In-place .mjs edit with same mtime must change cacheKey');

      const cjsFile = path.join(repoA, 'node_modules', 'codec-pkg', 'legacy.cjs');
      fs.writeFileSync(cjsFile, 'module.exports = { tag: "c2" };\n', 'utf8');
      setUniformTreeTimestamp(repoA, fixedEpochSec);
      const planA4 = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: repoA,
        target: 'linux-x64',
      });
      assert.notEqual(planA4.cacheKey, planA3.cacheKey, 'In-place .cjs edit with same mtime must change cacheKey');

      // 4. Same-length, same-mtime .wasm binary edit (containing NUL bytes) -> must change cacheKey and stage new .wasm
      const wasmFile = path.join(repoA, 'node_modules', 'codec-pkg', 'codec.wasm');
      const updatedWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x22]);
      fs.writeFileSync(wasmFile, updatedWasm);
      setUniformTreeTimestamp(repoA, fixedEpochSec);

      const planA5 = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: repoA,
        target: 'linux-x64',
      });
      assert.notEqual(planA5.cacheKey, planA4.cacheKey, 'In-place .wasm edit with same mtime must change cacheKey');

      const outA5 = path.join(tmp, 'out-a5');
      const resA5 = mod.stageRuntimeNodeModules(outA5, {
        repoRoot: repoA,
        target: 'linux-x64',
        cacheDir,
        offline: true,
      });
      assert.equal(resA5.source, 'local-node-modules');
      assert.equal(
        Buffer.compare(
          fs.readFileSync(path.join(outA5, 'node_modules', 'codec-pkg', 'codec.wasm')),
          updatedWasm,
        ),
        0,
      );
    } finally {
      tracker.cleanup();
    }
  });

  it('3a: detects when all platform-specific optional native bindings were omitted on host (with or without package-lock.json) while ignoring pure-JS or other-OS optionals', async () => {
    const mod = await loadStageLocalRuntimeModule();
    const tracker = createTempDirTracker('leaf-i5491-opt-missing-');
    try {
      const tmp = tracker.makeDir();

      // Case A: Lockfile-backed opaque optional native bindings (host installed with --omit=optional so 0 optional dirs exist)
      const lockRepo = path.join(tmp, 'repo-with-lock');
      const lockNm = path.join(lockRepo, 'node_modules');
      fs.mkdirSync(lockNm, { recursive: true });
      fs.writeFileSync(
        path.join(lockRepo, 'package.json'),
        `${JSON.stringify({
          name: 'i5491-lock-repo',
          version: '0.1.0',
          type: 'module',
          dependencies: {
            'opaque-native-wrapper': '1.0.0',
          },
        })}\n`,
        'utf8',
      );
      writeSyntheticNpmPackage(lockNm, 'opaque-native-wrapper', {
        name: 'opaque-native-wrapper',
        version: '1.0.0',
        optionalDependencies: {
          '@vendor/binding-alpha': '1.0.0',
          '@vendor/binding-beta': '1.0.0',
          '@vendor/binding-gamma': '1.0.0',
          '@vendor/pure-js-plugin': '1.0.0',
        },
      });
      fs.writeFileSync(
        path.join(lockRepo, 'package-lock.json'),
        `${JSON.stringify({
          name: 'i5491-lock-repo',
          lockfileVersion: 3,
          packages: {
            '': {
              dependencies: { 'opaque-native-wrapper': '1.0.0' },
            },
            'node_modules/opaque-native-wrapper': {
              version: '1.0.0',
              optionalDependencies: {
                '@vendor/binding-alpha': '1.0.0',
                '@vendor/binding-beta': '1.0.0',
                '@vendor/binding-gamma': '1.0.0',
                '@vendor/pure-js-plugin': '1.0.0',
              },
            },
            'node_modules/@vendor/binding-alpha': {
              version: '1.0.0',
              optional: true,
              os: ['linux'],
              cpu: ['x64'],
              libc: ['glibc'],
            },
            'node_modules/@vendor/binding-beta': {
              version: '1.0.0',
              optional: true,
              os: ['linux'],
              cpu: ['x64'],
              libc: ['musl'],
            },
            'node_modules/@vendor/binding-gamma': {
              version: '1.0.0',
              optional: true,
              os: ['win32'],
              cpu: ['x64'],
            },
            'node_modules/@vendor/pure-js-plugin': {
              version: '1.0.0',
              optional: true,
            },
          },
        })}\n`,
        'utf8',
      );

      for (const [target, expectedMissing] of [
        ['x86_64-unknown-linux-gnu', '@vendor/binding-alpha'],
        ['x86_64-unknown-linux-musl', '@vendor/binding-beta'],
        ['win-x64', '@vendor/binding-gamma'],
      ] as const) {
        const plan = mod.resolveLocalRuntimeDependencyPlan({
          repoRoot: lockRepo,
          target,
        });
        assert.equal(plan.ok, false, `Expected plan.ok=false when ${expectedMissing} is missing for ${target}`);
        assert.match(String(plan.reason), /platform-specific optionalDependencies/);
        assert.ok(
          String(plan.reason).includes(expectedMissing),
          `Expected reason "${String(plan.reason)}" to mention ${expectedMissing}`,
        );
        assert.throws(
          () =>
            mod.stageRuntimeNodeModules(path.join(tmp, `out-offline-${target}`), {
              repoRoot: lockRepo,
              target,
              cacheDir: path.join(tmp, 'cache'),
              offline: true,
            }),
          /Cannot stage runtime node_modules.*platform-specific optionalDependencies/,
        );
      }

      // Installing @vendor/binding-alpha satisfies x86_64-unknown-linux-gnu even though musl/win32/pure-js optionals remain absent
      writeSyntheticNpmPackage(
        lockNm,
        '@vendor/binding-alpha',
        {
          name: '@vendor/binding-alpha',
          version: '1.0.0',
          os: ['linux'],
          cpu: ['x64'],
          libc: ['glibc'],
        },
        {
          'index.js': 'export default 1;\n',
          'alpha.node': makeFakeExecutableHeader('linux-x64'),
        },
      );
      const satisfiedGlibcPlan = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: lockRepo,
        target: 'x86_64-unknown-linux-gnu',
      });
      assert.equal(satisfiedGlibcPlan.ok, true);

      // Case B: No package-lock.json present; parent declares @napi/* and @img/sharp-* optionalDependencies, none installed on disk
      const noLockRepo = path.join(tmp, 'repo-no-lock');
      const noLockNm = path.join(noLockRepo, 'node_modules');
      fs.mkdirSync(noLockNm, { recursive: true });
      fs.writeFileSync(
        path.join(noLockRepo, 'package.json'),
        `${JSON.stringify({
          name: 'i5491-nolock-repo',
          version: '0.1.0',
          type: 'module',
          dependencies: {
            'sharp-like': '1.0.0',
          },
        })}\n`,
        'utf8',
      );
      writeSyntheticNpmPackage(noLockNm, 'sharp-like', {
        name: 'sharp-like',
        version: '1.0.0',
        optionalDependencies: {
          '@img/sharp-linux-x64': '1.0.0',
          '@img/sharp-libvips-linux-x64': '1.0.0',
          '@img/sharp-darwin-arm64': '1.0.0',
          '@napi/binding-win32-x64-msvc': '1.0.0',
          'pure-js-extra': '1.0.0',
        },
      });

      for (const [target, expectedPkg] of [
        ['linux-x64', '@img/sharp-linux-x64'],
        ['darwin-arm64', '@img/sharp-darwin-arm64'],
        ['win-x64', '@napi/binding-win32-x64-msvc'],
      ] as const) {
        const plan = mod.resolveLocalRuntimeDependencyPlan({
          repoRoot: noLockRepo,
          target,
        });
        assert.equal(plan.ok, false, `Expected plan.ok=false without lockfile for ${target}`);
        assert.match(String(plan.reason), /platform-specific optionalDependencies/);
        assert.ok(String(plan.reason).includes(expectedPkg));
      }

      // Partial multi-package platform optional (only sharp-linux-x64 installed, sharp-libvips-linux-x64 still missing) must ALSO fail closed
      writeSyntheticNpmPackage(
        noLockNm,
        '@img/sharp-linux-x64',
        { name: '@img/sharp-linux-x64', version: '1.0.0', os: ['linux'], cpu: ['x64'] },
        { 'index.js': 'export default 1;\n', 'sharp.node': makeFakeExecutableHeader('linux-x64') },
      );
      const halfInstalledLinuxPlan = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: noLockRepo,
        target: 'linux-x64',
      });
      assert.equal(halfInstalledLinuxPlan.ok, false);
      assert.ok(String(halfInstalledLinuxPlan.reason).includes('@img/sharp-libvips-linux-x64'));

      // Once the second required linux-x64 optional binding is also installed, linux-x64 succeeds!
      writeSyntheticNpmPackage(
        noLockNm,
        '@img/sharp-libvips-linux-x64',
        { name: '@img/sharp-libvips-linux-x64', version: '1.0.0', os: ['linux'], cpu: ['x64'] },
        { 'index.js': 'export default 1;\n' },
      );
      const fullInstalledLinuxPlan = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: noLockRepo,
        target: 'linux-x64',
      });
      assert.equal(fullInstalledLinuxPlan.ok, true);

      // Case C: Pure-JS optional bloat + macOS-only fsevents missing on a Linux host must NOT false-positive on linux-x64,
      //         while cross-targeting darwin-arm64 without fsevents accurately detects missing fsevents.
      const fseventsRepo = path.join(tmp, 'repo-fsevents');
      const fseventsNm = path.join(fseventsRepo, 'node_modules');
      fs.mkdirSync(fseventsNm, { recursive: true });
      fs.writeFileSync(
        path.join(fseventsRepo, 'package.json'),
        `${JSON.stringify({
          name: 'i5491-fsevents-repo',
          version: '0.1.0',
          type: 'module',
          dependencies: { 'watcher-pkg': '1.0.0' },
        })}\n`,
        'utf8',
      );
      writeSyntheticNpmPackage(fseventsNm, 'watcher-pkg', {
        name: 'watcher-pkg',
        version: '1.0.0',
        optionalDependencies: {
          fsevents: '^2.3.3',
          '@botiverse/bottega': '~0.3.0',
        },
      });
      assert.equal(
        mod.resolveLocalRuntimeDependencyPlan({ repoRoot: fseventsRepo, target: 'linux-x64' }).ok,
        true,
      );
      const darwinFseventsPlan = mod.resolveLocalRuntimeDependencyPlan({
        repoRoot: fseventsRepo,
        target: 'darwin-arm64',
      });
      assert.equal(darwinFseventsPlan.ok, false);
      assert.ok(String(darwinFseventsPlan.reason).includes('fsevents'));
    } finally {
      tracker.cleanup();
    }
  });

  it('3b: non-offline cross-platform and host-recovery npm install fallbacks omit --omit=optional so npm fetches target optionalDependencies', async () => {
    const mod = await loadStageLocalRuntimeModule();
    const tracker = createTempDirTracker('leaf-i5491-npm-fallback-');
    try {
      const tmp = tracker.makeDir();
      const repoDir = path.join(tmp, 'repo');
      const nmDir = path.join(repoDir, 'node_modules');
      fs.mkdirSync(nmDir, { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        `${JSON.stringify({
          name: 'i5491-fallback-repo',
          version: '0.1.0',
          type: 'module',
          dependencies: {
            'napi-parent': '1.0.0',
          },
        })}\n`,
        'utf8',
      );
      // Host node_modules ran with --omit=optional: napi-parent is installed, zero @napi/* bindings on disk
      writeSyntheticNpmPackage(nmDir, 'napi-parent', {
        name: 'napi-parent',
        version: '1.0.0',
        optionalDependencies: {
          '@napi/linux-x64': '1.0.0',
          '@napi/win32-x64': '1.0.0',
        },
      });

      // 1. Cross-target fallback (linux-x64 host -> win-x64 target)
      const crossCalls: Array<{ command: string; args: string[]; cwd: string }> = [];
      const outCrossWin = path.join(tmp, 'out-cross-win');
      const crossRes = mod.stageRuntimeNodeModules(outCrossWin, {
        repoRoot: repoDir,
        target: 'win-x64',
        platform: 'linux',
        arch: 'x64',
        env: {},
        cacheDir: path.join(tmp, 'cache'),
        spawnSyncImpl: (command: string, args: string[], options: { cwd: string }) => {
          crossCalls.push({ command, args: [...args], cwd: options.cwd });
          // Pi TUI ships optional clipboard helpers for multiple targets in one package.
          writeSyntheticNpmPackage(
            path.join(options.cwd, 'node_modules'),
            '@earendil-works/pi-tui',
            { name: '@earendil-works/pi-tui', version: '1.9.1' },
            {
              'native/linux/prebuilds/linux-x64/linux-platform-x11.node': makeFakeExecutableHeader('linux-x64'),
              'native/win32/prebuilds/win32-x64/win32-platform.node': makeFakeExecutableHeader('win-x64'),
            },
          );
          writeSyntheticNpmPackage(
            path.join(options.cwd, 'node_modules'),
            '@napi/win32-x64',
            { name: '@napi/win32-x64', version: '1.0.0', os: ['win32'], cpu: ['x64'] },
            {
              'index.js': 'export default 1;\n',
              'binding.node': makeFakeExecutableHeader('win-x64'),
            },
          );
          return { status: 0, stdout: '', stderr: '' };
        },
      });

      assert.equal(crossRes.source, 'npm-install');
      assert.equal(crossRes.target, 'win-x64');
      assert.equal(fs.existsSync(path.join(outCrossWin, 'node_modules', '@earendil-works', 'pi-tui', 'native')), false);
      assert.ok(fs.existsSync(path.join(outCrossWin, 'node_modules', '@napi', 'win32-x64', 'binding.node')));
      assert.equal(crossCalls.length, 1);
      assert.equal(crossCalls[0]!.command, 'npm');
      assert.equal(crossCalls[0]!.cwd, outCrossWin);
      assert.ok(crossCalls[0]!.args.includes('install'));
      assert.ok(crossCalls[0]!.args.includes('--omit=dev'));
      assert.ok(crossCalls[0]!.args.includes('--os=win32'));
      assert.ok(crossCalls[0]!.args.includes('--cpu=x64'));
      assert.equal(
        crossCalls[0]!.args.includes('--omit=optional'),
        false,
        `Cross-target npm install must NOT pass --omit=optional (got args: ${crossCalls[0]!.args.join(' ')})`,
      );

      // 2. Same-platform fallback when host node_modules omitted platform optional bindings
      const hostCalls: Array<{ command: string; args: string[] }> = [];
      const outHostLinux = path.join(tmp, 'out-host-linux');
      const hostRes = mod.stageRuntimeNodeModules(outHostLinux, {
        repoRoot: repoDir,
        target: 'linux-x64',
        platform: 'linux',
        arch: 'x64',
        env: {},
        cacheDir: path.join(tmp, 'cache'),
        spawnSyncImpl: (command: string, args: string[], options: { cwd: string }) => {
          hostCalls.push({ command, args: [...args] });
          writeSyntheticNpmPackage(
            path.join(options.cwd, 'node_modules'),
            '@napi/linux-x64',
            { name: '@napi/linux-x64', version: '1.0.0', os: ['linux'], cpu: ['x64'] },
            {
              'index.js': 'export default 1;\n',
              'binding.node': makeFakeExecutableHeader('linux-x64'),
            },
          );
          return { status: 0, stdout: '', stderr: '' };
        },
      });

      assert.equal(hostRes.source, 'npm-install');
      assert.equal(hostCalls.length, 1);
      assert.ok(hostCalls[0]!.args.includes('--omit=dev'));
      assert.equal(
        hostCalls[0]!.args.includes('--omit=optional'),
        false,
        `Host recovery npm install must NOT pass --omit=optional (got args: ${hostCalls[0]!.args.join(' ')})`,
      );
    } finally {
      tracker.cleanup();
    }
  });
});
