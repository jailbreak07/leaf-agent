import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as runTestsModule from '../../../scripts/run-tests.mjs';
import { useTempDirs } from './helpers/tmp.ts';

interface RunTestsCliPlan {
  mode: string;
  code?: number;
  message?: string;
  flags?: string[];
  nodeTargets?: string[];
  vitestGroups?: Array<{ appRelDir: string; subTargets: string[] }>;
  missingTargets?: string[];
  emptyDirTargets?: string[];
  extraArgs?: string[];
}

const runTests = runTestsModule as unknown as {
  resolveRunTestsCliPlan: (rawArgs?: readonly string[], repoRoot?: string) => RunTestsCliPlan;
  parseCoreShardSpec: (raw?: string) => { index: number; count: number; raw: string };
  makeCleanEnv: (allowKeys?: readonly string[], baseEnv?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RUN_TESTS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'run-tests.mjs');

function writeMinimalPassingTest(filePath: string, testName: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    [
      "import assert from 'node:assert/strict';",
      "import { it } from 'node:test';",
      `it(${JSON.stringify(testName)}, () => {`,
      '  assert.equal(1 + 1, 2);',
      '});',
      '',
    ].join('\n'),
  );
}

describe('run-tests target validation and CLI routing', () => {
  const { makeTempDir } = useTempDirs('leaf-run-tests-targets-');

  it('fails closed when a missing test path is passed alone or mixed with valid test files', () => {
    const missingSingle = runTests.resolveRunTestsCliPlan(
      ['packages/runner/test/does-not-exist.test.ts'],
      REPO_ROOT,
    );
    assert.equal(missingSingle.mode, 'error');
    assert.equal(missingSingle.code, 1);
    assert.deepEqual(missingSingle.missingTargets, ['packages/runner/test/does-not-exist.test.ts']);
    assert.match(missingSingle.message ?? '', /packages\/runner\/test\/does-not-exist\.test\.ts/);

    const mixedWithValid = runTests.resolveRunTestsCliPlan(
      [
        'packages/platform/test/stream-lines.test.ts',
        'packages/runner/test/does-not-exist-a.test.ts',
        'packages/kernel/test/does-not-exist-b.test.ts',
      ],
      REPO_ROOT,
    );
    assert.equal(mixedWithValid.mode, 'error');
    assert.equal(mixedWithValid.code, 1);
    assert.deepEqual(mixedWithValid.missingTargets, [
      'packages/runner/test/does-not-exist-a.test.ts',
      'packages/kernel/test/does-not-exist-b.test.ts',
    ]);
    assert.match(mixedWithValid.message ?? '', /does-not-exist-a\.test\.ts/);
    assert.match(mixedWithValid.message ?? '', /does-not-exist-b\.test\.ts/);

    const mixedViaAllFlag = runTests.resolveRunTestsCliPlan(
      [
        '--all',
        'packages/platform/test/stream-lines.test.ts',
        'packages/runner/test/missing-via-all.test.ts',
      ],
      REPO_ROOT,
    );
    assert.equal(mixedViaAllFlag.mode, 'error');
    assert.equal(mixedViaAllFlag.code, 1);
    assert.deepEqual(mixedViaAllFlag.missingTargets, ['packages/runner/test/missing-via-all.test.ts']);
  });

  it('fails closed when a directory target expands to 0 matching tests, even when mixed with valid files', () => {
    const emptyDirMixed = runTests.resolveRunTestsCliPlan(
      ['packages/platform/test/stream-lines.test.ts', 'packages/platform/src'],
      REPO_ROOT,
    );
    assert.equal(emptyDirMixed.mode, 'error');
    assert.equal(emptyDirMixed.code, 1);
    assert.deepEqual(emptyDirMixed.emptyDirTargets, ['packages/platform/src']);
    assert.match(emptyDirMixed.message ?? '', /packages\/platform\/src/);

    const bothMissingAndEmpty = runTests.resolveRunTestsCliPlan(
      [
        'packages/platform/test/stream-lines.test.ts',
        'packages/runner/test/missing-sibling.test.ts',
        'packages/platform/src',
      ],
      REPO_ROOT,
    );
    assert.equal(bothMissingAndEmpty.mode, 'error');
    assert.equal(bothMissingAndEmpty.code, 1);
    assert.deepEqual(bothMissingAndEmpty.missingTargets, ['packages/runner/test/missing-sibling.test.ts']);
    assert.deepEqual(bothMissingAndEmpty.emptyDirTargets, ['packages/platform/src']);
    assert.match(bothMissingAndEmpty.message ?? '', /missing-sibling\.test\.ts/);
    assert.match(bothMissingAndEmpty.message ?? '', /packages\/platform\/src/);
  });

  it('validates Vitest targets, globs, symlinks, and out-of-repo directories without breaking existing modes', () => {
    // Missing Vitest path mixed with valid Vitest target must fail closed
    const missingVitest = runTests.resolveRunTestsCliPlan(
      ['apps/console/test/core/app-route.test.ts', 'apps/console/test/core/missing-vitest.test.ts'],
      REPO_ROOT,
    );
    assert.equal(missingVitest.mode, 'error');
    assert.equal(missingVitest.code, 1);
    assert.deepEqual(missingVitest.missingTargets, ['apps/console/test/core/missing-vitest.test.ts']);

    // Existing non-test directory under apps/console must fail closed
    const emptyVitestDir = runTests.resolveRunTestsCliPlan(
      ['apps/console/test/core/app-route.test.ts', 'apps/console/public'],
      REPO_ROOT,
    );
    assert.equal(emptyVitestDir.mode, 'error');
    assert.equal(emptyVitestDir.code, 1);
    assert.deepEqual(emptyVitestDir.emptyDirTargets, ['apps/console/public']);

    // Valid Vitest dir + file keeps whole-app scope cleanly
    const validVitestWhole = runTests.resolveRunTestsCliPlan(
      ['apps/console', 'apps/console/test/core/app-route.test.ts'],
      REPO_ROOT,
    );
    assert.equal(validVitestWhole.mode, 'vitest');
    assert.deepEqual(validVitestWhole.vitestGroups, [{ appRelDir: 'apps/console', subTargets: [] }]);

    // Valid glob expands; unmatched glob fails closed
    const validGlob = runTests.resolveRunTestsCliPlan(['test/packaging/*.test.ts'], REPO_ROOT);
    assert.equal(validGlob.mode, 'node-test');
    assert.ok((validGlob.nodeTargets?.length ?? 0) >= 1);
    assert.ok(validGlob.nodeTargets?.includes('test/packaging/ci-gate.test.ts'));

    const unmatchedGlob = runTests.resolveRunTestsCliPlan(
      ['packages/platform/test/stream-lines.test.ts', 'test/packaging/no-such-match-*.test.ts'],
      REPO_ROOT,
    );
    assert.equal(unmatchedGlob.mode, 'error');
    assert.equal(unmatchedGlob.code, 1);
    assert.match(unmatchedGlob.message ?? '', /no-such-match-\*\.test\.ts/);

    // Preserves default no-arg, --core, --test-shard, and valid multi-file + directory expansion
    assert.deepEqual(runTests.resolveRunTestsCliPlan([], REPO_ROOT), { mode: 'all' });
    assert.deepEqual(runTests.resolveRunTestsCliPlan(['--core'], REPO_ROOT), {
      mode: 'core',
      extraArgs: [],
    });
    assert.deepEqual(runTests.parseCoreShardSpec('2/4'), { index: 1, count: 4, raw: '2/4' });

    const shardedValid = runTests.resolveRunTestsCliPlan(
      ['--test-shard', '1/2', 'packages/platform/test/stream-lines.test.ts', 'apps/console/e2e/inspect'],
      REPO_ROOT,
    );
    assert.equal(shardedValid.mode, 'node-test');
    assert.deepEqual(shardedValid.flags, ['--test-shard', '1/2']);
    assert.deepEqual(shardedValid.nodeTargets, [
      'packages/platform/test/stream-lines.test.ts',
      'apps/console/e2e/inspect/inspect-regressions.test.ts',
    ]);

    const shardedMissing = runTests.resolveRunTestsCliPlan(
      ['--test-shard', '1/2', 'packages/platform/test/stream-lines.test.ts', 'packages/platform/test/absent.test.ts'],
      REPO_ROOT,
    );
    assert.equal(shardedMissing.mode, 'error');
    assert.equal(shardedMissing.code, 1);

    // Deduplicates overlapping file + parent directory while preserving all valid targets
    const deduped = runTests.resolveRunTestsCliPlan(
      ['packages/platform/test/stream-lines.test.ts', 'packages/platform/test'],
      REPO_ROOT,
    );
    assert.equal(deduped.mode, 'node-test');
    const streamOccurrences = (deduped.nodeTargets ?? []).filter(
      (t) => t === 'packages/platform/test/stream-lines.test.ts',
    );
    assert.equal(streamOccurrences.length, 1);

    // Broken symlink fails closed; external empty dir fails closed; valid external dir succeeds
    const tmp = makeTempDir('leaf-run-tests-ext-');
    const emptyExternalDir = path.join(tmp, 'empty-dir');
    fs.mkdirSync(emptyExternalDir, { recursive: true });
    const populatedExternalDir = path.join(tmp, 'populated-dir');
    const externalTestFile = path.join(populatedExternalDir, 'alpha.test.ts');
    writeMinimalPassingTest(externalTestFile, 'external alpha');
    const brokenLink = path.join(tmp, 'broken-link.test.ts');
    fs.symlinkSync(path.join(tmp, 'never-created.test.ts'), brokenLink);

    const brokenPlan = runTests.resolveRunTestsCliPlan([externalTestFile, brokenLink], REPO_ROOT);
    assert.equal(brokenPlan.mode, 'error');
    assert.equal(brokenPlan.code, 1);
    assert.deepEqual(brokenPlan.missingTargets, [brokenLink]);

    const emptyExtPlan = runTests.resolveRunTestsCliPlan([externalTestFile, emptyExternalDir], REPO_ROOT);
    assert.equal(emptyExtPlan.mode, 'error');
    assert.equal(emptyExtPlan.code, 1);
    assert.deepEqual(emptyExtPlan.emptyDirTargets, [emptyExternalDir]);

    const validExtPlan = runTests.resolveRunTestsCliPlan([populatedExternalDir], REPO_ROOT);
    assert.equal(validExtPlan.mode, 'node-test');
    assert.deepEqual(validExtPlan.nodeTargets, [externalTestFile]);
  });

  it('enforces fail-closed exit codes and runs all valid mixed targets through the real CLI entrypoint', () => {
    const tmp = makeTempDir('leaf-run-tests-cli-');
    const isolatedHome = path.join(tmp, 'home');
    const isolatedTmp = path.join(tmp, 'tmp');
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.mkdirSync(isolatedTmp, { recursive: true });

    const suiteDir = path.join(tmp, 'suite-dir');
    const dirFileA = path.join(suiteDir, 'dir-a.test.ts');
    const dirFileB = path.join(suiteDir, 'nested', 'dir-b.test.ts');
    const standaloneFile = path.join(tmp, 'standalone.test.ts');
    const emptyDir = path.join(tmp, 'empty-suite');
    fs.mkdirSync(emptyDir, { recursive: true });
    writeMinimalPassingTest(dirFileA, 'dir-a passes');
    writeMinimalPassingTest(dirFileB, 'dir-b passes');
    writeMinimalPassingTest(standaloneFile, 'standalone passes');

    const env = {
      ...runTests.makeCleanEnv(),
      HOME: isolatedHome,
      TMPDIR: isolatedTmp,
    };

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [RUN_TESTS_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        env,
        encoding: 'utf8',
      });

    // 1. Single missing path -> non-zero + names missing path
    const singleMissing = runCli(['packages/runner/test/nonexistent-single.test.ts']);
    assert.notEqual(singleMissing.status, 0);
    assert.match(singleMissing.stderr, /packages\/runner\/test\/nonexistent-single\.test\.ts/);

    // 2. Mixed valid file + missing path -> non-zero + names missing path + does not silently pass valid file
    const mixedMissing = runCli([standaloneFile, 'packages/runner/test/nonexistent-mixed.test.ts']);
    assert.notEqual(mixedMissing.status, 0);
    assert.match(mixedMissing.stderr, /packages\/runner\/test\/nonexistent-mixed\.test\.ts/);
    assert.equal(mixedMissing.stdout.includes('standalone passes'), false);

    // 3. Mixed valid file + empty directory -> non-zero + names empty directory
    const mixedEmptyDir = runCli([standaloneFile, emptyDir]);
    assert.notEqual(mixedEmptyDir.status, 0);
    assert.ok(mixedEmptyDir.stderr.includes(emptyDir), mixedEmptyDir.stderr);

    // 4. Mixed valid standalone files + valid directory -> exit 0 + executes every test
    const mixedValid = runCli([
      'packages/platform/test/stream-lines.test.ts',
      standaloneFile,
      suiteDir,
    ]);
    assert.equal(mixedValid.status, 0, `${mixedValid.stdout}\n${mixedValid.stderr}`);
    assert.match(mixedValid.stdout, /standalone passes/);
    assert.match(mixedValid.stdout, /dir-a passes/);
    assert.match(mixedValid.stdout, /dir-b passes/);
    assert.match(mixedValid.stdout, /NDJSON socket framing/);

    // 5. Sharded execution via --test-shard=1/2 with valid files -> exit 0
    const sharded = runCli(['--test-shard=1/2', standaloneFile, dirFileA]);
    assert.equal(sharded.status, 0, `${sharded.stdout}\n${sharded.stderr}`);
  });
});
