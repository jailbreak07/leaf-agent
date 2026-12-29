import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  computeReverseDependencyClosure,
  detectGraphCycles,
  extractModuleSpecifiersFromSource,
  formatCyclePath,
  loadWorkspaceDeclaredGraph,
  validateWorkspaceDag,
} from './workspace-dag.ts';
import * as runRatchetsModule from '../../scripts/run-ratchets.mjs';
import * as runTestsModule from '../../scripts/run-tests.mjs';
import * as stageRuntimeModule from '../../apps/desktop/scripts/stage-local-runtime.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO_PACKAGES_DIR = path.join(REPO_ROOT, 'packages');

interface SyntheticPackageSpec {
  dir: string;
  pkgJson?: Record<string, unknown> | null;
  files: Record<string, string>;
}

function withSyntheticWorkspace(
  specs: SyntheticPackageSpec[],
  fn: (packagesDir: string) => void,
): void {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-workspace-dag-'));
  const packagesDir = path.join(tmpRoot, 'packages');
  fs.mkdirSync(packagesDir, { recursive: true });
  try {
    for (const spec of specs) {
      const pkgDir = path.join(packagesDir, spec.dir);
      fs.mkdirSync(path.join(pkgDir, 'src'), { recursive: true });
      if (spec.pkgJson !== null) {
        const manifest = spec.pkgJson ?? {
          name: `@leaf/${spec.dir}`,
          version: '0.1.0',
          private: true,
          type: 'module',
          exports: { '.': './src/index.ts' },
          dependencies: {},
        };
        fs.writeFileSync(
          path.join(pkgDir, 'package.json'),
          `${JSON.stringify(manifest, null, 2)}\n`,
          'utf8',
        );
      }
      for (const [relFile, content] of Object.entries(spec.files)) {
        const absFile = path.join(pkgDir, relFile);
        fs.mkdirSync(path.dirname(absFile), { recursive: true });
        fs.writeFileSync(absFile, content, 'utf8');
      }
    }
    fn(packagesDir);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

describe('Workspace DAG validator self-tests', () => {
  it('detects direct 2-node cycles (a -> b -> a) with readable cycle path', () => {
    const cycles = detectGraphCycles({
      '@leaf/a': ['@leaf/b'],
      '@leaf/b': ['@leaf/a'],
    });
    assert.deepEqual(
      cycles.map(formatCyclePath),
      ['@leaf/a -> @leaf/b -> @leaf/a'],
    );

    withSyntheticWorkspace(
      [
        {
          dir: 'a',
          pkgJson: {
            name: '@leaf/a',
            exports: { '.': './src/index.ts' },
            dependencies: { '@leaf/b': '0.1.0' },
          },
          files: { 'src/index.ts': "export { b } from '../../b/src/index.ts';\nexport const a = 1;\n" },
        },
        {
          dir: 'b',
          pkgJson: {
            name: '@leaf/b',
            exports: { '.': './src/index.ts' },
            dependencies: { '@leaf/a': '0.1.0' },
          },
          files: { 'src/index.ts': "import { a } from '../../a/src/index.ts';\nexport const b = a + 1;\n" },
        },
      ],
      (packagesDir) => {
        const report = validateWorkspaceDag(packagesDir);
        assert.deepEqual(report.actualCycles.map(formatCyclePath), ['@leaf/a -> @leaf/b -> @leaf/a']);
        assert.deepEqual(report.declaredCycles.map(formatCyclePath), ['@leaf/a -> @leaf/b -> @leaf/a']);
        assert.ok(
          report.violations.some(
            (v) => v.kind === 'actual-import-cycle' && v.message.includes('@leaf/a -> @leaf/b -> @leaf/a'),
          ),
        );
        assert.ok(
          report.violations.some(
            (v) =>
              v.kind === 'declared-dependency-cycle' &&
              v.message.includes('@leaf/a -> @leaf/b -> @leaf/a'),
          ),
        );
      },
    );
  });

  it('detects 3-node cycles (a -> b -> c -> a) with exact trimmed cycle path', () => {
    const cycles = detectGraphCycles({
      '@leaf/entry': ['@leaf/a'],
      '@leaf/a': ['@leaf/b'],
      '@leaf/b': ['@leaf/c'],
      '@leaf/c': ['@leaf/a'],
    });
    assert.deepEqual(
      cycles.map(formatCyclePath),
      ['@leaf/a -> @leaf/b -> @leaf/c -> @leaf/a'],
    );

    withSyntheticWorkspace(
      [
        {
          dir: 'a',
          pkgJson: {
            name: '@leaf/a',
            exports: { '.': './src/index.ts' },
            dependencies: { '@leaf/b': '0.1.0' },
          },
          files: { 'src/index.ts': "import type { B } from '../../b/src/index.ts';\nexport type A = B;\n" },
        },
        {
          dir: 'b',
          pkgJson: {
            name: '@leaf/b',
            exports: { '.': './src/index.ts' },
            dependencies: { '@leaf/c': '0.1.0' },
          },
          files: { 'src/index.ts': "export async function loadC() { return import('../../c/src/index.ts'); }\nexport type B = string;\n" },
        },
        {
          dir: 'c',
          pkgJson: {
            name: '@leaf/c',
            exports: { '.': './src/index.ts' },
            dependencies: { '@leaf/a': '0.1.0' },
          },
          files: { 'src/index.ts': "import '@leaf/a';\nexport const c = 3;\n" },
        },
      ],
      (packagesDir) => {
        const report = validateWorkspaceDag(packagesDir);
        assert.deepEqual(
          report.actualCycles.map(formatCyclePath),
          ['@leaf/a -> @leaf/b -> @leaf/c -> @leaf/a'],
        );
        assert.deepEqual(
          report.declaredCycles.map(formatCyclePath),
          ['@leaf/a -> @leaf/b -> @leaf/c -> @leaf/a'],
        );
      },
    );
  });

  it('catches undeclared cross-package imports (relative, @leaf/*, dynamic, type-only)', () => {
    withSyntheticWorkspace(
      [
        {
          dir: 'base',
          files: { 'src/index.ts': 'export const base = 1;\n' },
        },
        {
          dir: 'types',
          files: { 'src/index.ts': 'export type Token = string;\n' },
        },
        {
          dir: 'lazy',
          files: { 'src/index.ts': 'export const lazy = true;\n' },
        },
        {
          dir: 'app',
          pkgJson: {
            name: '@leaf/app',
            exports: { '.': './src/index.ts' },
            dependencies: {},
          },
          files: {
            'src/index.ts': [
              "import { base } from '../../base/src/index.ts';",
              "import type { Token } from '@leaf/types';",
              "export async function run(t: Token) { const m = await import('../../lazy/src/index.ts'); return [base, t, m.lazy]; }",
            ].join('\n'),
          },
        },
      ],
      (packagesDir) => {
        const report = validateWorkspaceDag(packagesDir);
        const undeclared = report.violations
          .filter((v) => v.kind === 'undeclared-workspace-dep')
          .map((v) => v.message);
        assert.equal(undeclared.length, 3);
        assert.ok(undeclared.some((m) => m.includes('"@leaf/base"')));
        assert.ok(undeclared.some((m) => m.includes('"@leaf/types"')));
        assert.ok(undeclared.some((m) => m.includes('"@leaf/lazy"')));
      },
    );
  });

  it('catches stale/unused declared @leaf/* dependencies and unknown workspace packages', () => {
    withSyntheticWorkspace(
      [
        {
          dir: 'base',
          files: { 'src/index.ts': 'export const base = 1;\n' },
        },
        {
          dir: 'consumer',
          pkgJson: {
            name: '@leaf/consumer',
            exports: { '.': './src/index.ts' },
            dependencies: {
              '@leaf/base': '0.1.0',
              '@leaf/nonexistent': '0.1.0',
            },
          },
          files: {
            'src/index.ts': '// Mentioning @leaf/base in a comment is NOT an import.\nexport const ok = true;\n',
          },
        },
      ],
      (packagesDir) => {
        const report = validateWorkspaceDag(packagesDir);
        assert.ok(
          report.violations.some(
            (v) => v.kind === 'unused-workspace-dep' && v.pkg === '@leaf/consumer' && v.message.includes('@leaf/base'),
          ),
        );
        assert.ok(
          report.violations.some(
            (v) =>
              v.kind === 'unknown-workspace-dep' &&
              v.pkg === '@leaf/consumer' &&
              v.message.includes('@leaf/nonexistent'),
          ),
        );
      },
    );
  });

  it('catches missing exports, empty exports, broken export targets, and invalid package metadata', () => {
    withSyntheticWorkspace(
      [
        {
          dir: 'no-exports',
          pkgJson: {
            name: '@leaf/no-exports',
            dependencies: {},
          },
          files: { 'src/index.ts': 'export const a = 1;\n' },
        },
        {
          dir: 'empty-exports',
          pkgJson: {
            name: '@leaf/empty-exports',
            exports: {},
            dependencies: {},
          },
          files: { 'src/index.ts': 'export const b = 2;\n' },
        },
        {
          dir: 'broken-target',
          pkgJson: {
            name: '@leaf/broken-target',
            exports: {
              '.': {
                '@leaf/source': './src/index.ts',
                default: './dist/index.js',
              },
              './missing': './src/does-not-exist.ts',
              './missing-dist': {
                '@leaf/source': './src/index.ts',
                default: './dist/no-source-match.js',
              },
            },
            dependencies: {},
          },
          files: { 'src/index.ts': 'export const c = 3;\n' },
        },
        {
          dir: 'bad-name',
          pkgJson: {
            name: '@other/wrong',
            exports: { '.': './src/index.ts' },
            dependencies: {},
          },
          files: { 'src/index.ts': 'export const d = 4;\n' },
        },
        {
          dir: 'no-manifest',
          pkgJson: null,
          files: { 'src/index.ts': 'export const e = 5;\n' },
        },
      ],
      (packagesDir) => {
        const report = validateWorkspaceDag(packagesDir);
        assert.ok(
          report.violations.some((v) => v.pkg === '@leaf/no-exports' && v.kind === 'missing-exports'),
        );
        assert.ok(
          report.violations.some((v) => v.pkg === '@leaf/empty-exports' && v.kind === 'missing-exports'),
        );
        assert.ok(
          report.violations.some(
            (v) =>
              v.pkg === '@leaf/broken-target' &&
              v.kind === 'broken-export-target' &&
              v.message.includes('./src/does-not-exist.ts'),
          ),
        );
        assert.ok(
          report.violations.some(
            (v) =>
              v.pkg === '@leaf/broken-target' &&
              v.kind === 'broken-export-target' &&
              v.message.includes('./dist/no-source-match.js'),
          ),
        );
        assert.equal(
          report.violations.some(
            (v) =>
              v.pkg === '@leaf/broken-target' &&
              v.kind === 'broken-export-target' &&
              v.message.includes('./dist/index.js'),
          ),
          false,
          'conditional dist export backed by existing src/index.ts must be accepted before build:dist',
        );
        assert.ok(
          report.violations.some((v) => v.pkg === '@leaf/bad-name' && v.kind === 'invalid-package-name'),
        );
        assert.ok(
          report.violations.some((v) => v.pkg === '@leaf/no-manifest' && v.kind === 'missing-package-json'),
        );
      },
    );
  });

  it('passes on a valid layered diamond DAG without false positives', () => {
    withSyntheticWorkspace(
      [
        {
          dir: 'platform',
          pkgJson: {
            name: '@leaf/platform',
            exports: { '.': './src/index.ts' },
            dependencies: {},
          },
          files: { 'src/index.ts': 'export const platform = "ok";\n' },
        },
        {
          dir: 'core-a',
          pkgJson: {
            name: '@leaf/core-a',
            exports: { '.': './src/index.ts' },
            dependencies: { '@leaf/platform': '0.1.0' },
          },
          files: { 'src/index.ts': "import { platform } from '../../platform/src/index.ts';\nexport const a = platform;\n" },
        },
        {
          dir: 'core-b',
          pkgJson: {
            name: '@leaf/core-b',
            exports: { '.': './src/index.ts', './extra': './src/extra.ts' },
            dependencies: { '@leaf/platform': '0.1.0' },
          },
          files: {
            'src/index.ts': "export { platform } from '../../platform/src/index.ts';\n",
            'src/extra.ts': 'export const extra = 42;\n',
          },
        },
        {
          dir: 'app',
          pkgJson: {
            name: '@leaf/app',
            exports: { '.': './src/main.ts' },
            dependencies: {
              '@leaf/core-a': '0.1.0',
              '@leaf/core-b': '0.1.0',
            },
          },
          files: {
            'src/main.ts': [
              "import { a } from '../../core-a/src/index.ts';",
              "import { extra } from '../../core-b/src/extra.ts';",
              'export const result = `${a}:${extra}`;',
            ].join('\n'),
          },
        },
      ],
      (packagesDir) => {
        const report = validateWorkspaceDag(packagesDir);
        assert.deepEqual(report.violations, []);
        assert.deepEqual(report.actualCycles, []);
        assert.deepEqual(report.declaredCycles, []);
        assert.deepEqual(report.actualGraph, report.declaredGraph);
      },
    );
  });

  it('ignores fake import/export/import()/require() inside string literals, template literals, comments, and regex literals', () => {
    const source = [
      `const s1 = "import { a } from '@leaf/fake-dq'";`,
      `const s2 = 'export { b } from "@leaf/fake-sq"';`,
      `const s3 = 'export * from "@leaf/fake-star"';`,
      `const s4 = "import '@leaf/fake-side'";`,
      `const s5 = "import('@leaf/fake-dyn')";`,
      `const s6 = "require('@leaf/fake-req')";`,
      `const s7 = "createRequire(import.meta.url)('@leaf/fake-cr')";`,
      'const t1 = `',
      "  import { a } from '@leaf/fake-tpl-1';",
      "  export * from '@leaf/fake-tpl-2';",
      "  const x = await import('@leaf/fake-tpl-3');",
      "  const y = require('@leaf/fake-tpl-4');",
      "  const z = createRequire(import.meta.url)('@leaf/fake-tpl-5');",
      '`;',
      'const t2 = `prefix ${"import \'@leaf/fake-tpl-nested-str\'"} mid ${{ a: 1 }.a} import { c } from \'@leaf/fake-tpl-tail\'`;',
      'const t3 = `escaped \\` import \'@leaf/fake-escaped-bt\' and \\${import(\'@leaf/fake-escaped-expr\')}`;',
      `// import { a } from '@leaf/fake-line-comment'`,
      `/* export * from '@leaf/fake-block-comment' */`,
      `const re1 = /['"\`]/;`,
      `const re2 = /"import { a } from '@leaf/fake-regex'"/;`,
      `const re3 = /[/'\"\`]/g;`,
      `const div1 = a / b; const s8 = "import '@leaf/fake-after-div'"; const div2 = (a + b) / c;`,
      `if (cond) /'/.test(s1);`,
      `const realInInterp = \`before \${await import('@leaf/real-interp')} after import '@leaf/fake-after-interp'\`;`,
      `import { ok } from '@leaf/real-after-regex';`,
    ].join('\n');

    assert.deepEqual(
      extractModuleSpecifiersFromSource(source).sort(),
      ['@leaf/real-after-regex', '@leaf/real-interp'],
    );
  });

  it('extracts compact whitespace-free ESM imports and re-exports', () => {
    const source = [
      `import{a}from'@leaf/foo';`,
      `export{b}from'@leaf/bar';`,
      `export*from'@leaf/baz';`,
      `import'@leaf/side';`,
      `import*as ns from'@leaf/ns';`,
      `import type{T}from'@leaf/types';`,
      `export*as re from'@leaf/re-ns';`,
    ].join('\n');

    assert.deepEqual(extractModuleSpecifiersFromSource(source).sort(), [
      '@leaf/bar',
      '@leaf/baz',
      '@leaf/foo',
      '@leaf/ns',
      '@leaf/re-ns',
      '@leaf/side',
      '@leaf/types',
    ]);
  });

  it('extracts comment-spliced ESM imports without fusing adjacent tokens', () => {
    const source = [
      `import/*c*/{a}/*c*/from/*c*/'@leaf/foo';`,
      `export/*c*/{b}/*c*/from/*c*/'@leaf/bar';`,
      `export/*c*/*/*c*/from/*c*/'@leaf/baz';`,
      `import/*c*/'@leaf/side';`,
      `import/*c*/(/*c*/'@leaf/dyn'/*c*/);`,
      `const notReq = req/*c*/uire('@leaf/not-fused');`,
    ].join('\n');

    assert.deepEqual(extractModuleSpecifiersFromSource(source).sort(), [
      '@leaf/bar',
      '@leaf/baz',
      '@leaf/dyn',
      '@leaf/foo',
      '@leaf/side',
    ]);
  });

  it('extracts interpolation-free backtick dynamic imports and ignores interpolated templates', () => {
    const source = [
      'const a = import(`@leaf/foo`);',
      'const b = import(`@leaf/bar`, { with: { type: "json" } });',
      'const c = import(`@leaf/${dynamicPart}`);',
      'const d = import("@leaf/" + dynamicPart);',
    ].join('\n');

    assert.deepEqual(extractModuleSpecifiersFromSource(source).sort(), [
      '@leaf/bar',
      '@leaf/foo',
    ]);
  });

  it('extracts non-method require() and createRequire(...)() while ignoring method calls like obj.require()', () => {
    const source = [
      `const a = require('@leaf/foo');`,
      `const b = createRequire(import.meta.url)('@leaf/bar');`,
      'const c = require(`@leaf/tpl-req`);',
      'const d = module.createRequire(import.meta.url)(`@leaf/mod-cr`);',
      `const localReq = createRequire(import.meta.url);`,
      `const e = localReq('@leaf/alias-cr');`,
      `const ignored1 = obj.require('@leaf/baz');`,
      `const ignored2 = obj?.require('@leaf/opt-baz');`,
      `const ignored3 = this.#require('@leaf/priv-baz');`,
      `const ignored4 = obj.localReq('@leaf/obj-alias');`,
      `const ignored5 = obj.import('@leaf/obj-import');`,
      `class Registry { require(id: string) { return id; } }`,
    ].join('\n');

    assert.deepEqual(extractModuleSpecifiersFromSource(source).sort(), [
      '@leaf/alias-cr',
      '@leaf/bar',
      '@leaf/foo',
      '@leaf/mod-cr',
      '@leaf/tpl-req',
    ]);
  });

  it('scans all aligned source extensions (.ts, .mts, .cts, .js, .mjs, .cjs) under packages/*/src/', () => {
    withSyntheticWorkspace(
      [
        { dir: 'a', files: { 'src/index.ts': 'export const a = 1;\n' } },
        { dir: 'b', files: { 'src/index.ts': 'export const b = 2;\n' } },
        { dir: 'c', files: { 'src/index.ts': 'export const c = 3;\n' } },
        { dir: 'd', files: { 'src/index.ts': 'export const d = 4;\n' } },
        { dir: 'e', files: { 'src/index.ts': 'export const e = 5;\n' } },
        {
          dir: 'consumer',
          pkgJson: {
            name: '@leaf/consumer',
            exports: { '.': './src/index.ts' },
            dependencies: {},
          },
          files: {
            'src/index.ts': 'export const ok = true;\n',
            'src/mod.mts': "import{a}from'@leaf/a'; export const x = a;\n",
            'src/mod.cts': "const b = require('@leaf/b'); module.exports = b;\n",
            'src/mod.js': "export*from'@leaf/c';\n",
            'src/mod.mjs': 'export const load = () => import(`@leaf/d`);\n',
            'src/mod.cjs': "const e = createRequire(import.meta.url)('@leaf/e'); module.exports = e;\n",
          },
        },
      ],
      (packagesDir) => {
        const report = validateWorkspaceDag(packagesDir);
        assert.deepEqual(report.actualGraph['@leaf/consumer'], [
          '@leaf/a',
          '@leaf/b',
          '@leaf/c',
          '@leaf/d',
          '@leaf/e',
        ]);
        const undeclared = report.violations.filter((v) => v.kind === 'undeclared-workspace-dep');
        assert.equal(undeclared.length, 5);
      },
    );
  });

  it('passes on the real repository packages/* workspace DAG', () => {
    const report = validateWorkspaceDag(REPO_PACKAGES_DIR);
    assert.deepEqual(report.violations, []);
    assert.deepEqual(report.actualCycles, []);
    assert.deepEqual(report.declaredCycles, []);
    assert.equal(report.packages.length, 11);
    assert.deepEqual(report.declaredGraph, {
      '@leaf/adapter-dingtalk': ['@leaf/gateway', '@leaf/platform'],
      '@leaf/adapter-feishu': ['@leaf/gateway', '@leaf/platform'],
      '@leaf/cli': [
        '@leaf/execd',
        '@leaf/gateway',
        '@leaf/kernel',
        '@leaf/node',
        '@leaf/platform',
        '@leaf/runner',
        '@leaf/store',
      ],
      '@leaf/execd': ['@leaf/harness', '@leaf/kernel', '@leaf/platform'],
      '@leaf/gateway': ['@leaf/kernel', '@leaf/node', '@leaf/platform', '@leaf/store'],
      '@leaf/harness': ['@leaf/platform'],
      '@leaf/kernel': ['@leaf/platform', '@leaf/store'],
      '@leaf/node': ['@leaf/kernel', '@leaf/platform', '@leaf/store'],
      '@leaf/platform': [],
      '@leaf/runner': [
        '@leaf/execd',
        '@leaf/harness',
        '@leaf/kernel',
        '@leaf/node',
        '@leaf/platform',
        '@leaf/store',
      ],
      '@leaf/store': ['@leaf/platform'],
    });
    assert.deepEqual(report.actualGraph, report.declaredGraph);
  });

  it('computes reverse transitive workspace dependency closure accurately', () => {
    const declared = loadWorkspaceDeclaredGraph(REPO_PACKAGES_DIR);
    assert.deepEqual(computeReverseDependencyClosure(declared, ['@leaf/adapter-dingtalk']), [
      '@leaf/adapter-dingtalk',
    ]);
    assert.deepEqual(computeReverseDependencyClosure(declared, ['@leaf/adapter-feishu']), [
      '@leaf/adapter-feishu',
    ]);
    assert.deepEqual(computeReverseDependencyClosure(declared, ['@leaf/cli']), ['@leaf/cli']);
    assert.deepEqual(computeReverseDependencyClosure(declared, ['@leaf/execd']), [
      '@leaf/cli',
      '@leaf/execd',
      '@leaf/runner',
    ]);
    assert.deepEqual(computeReverseDependencyClosure(declared, ['@leaf/harness']), [
      '@leaf/cli',
      '@leaf/execd',
      '@leaf/harness',
      '@leaf/runner',
    ]);
    assert.equal(computeReverseDependencyClosure(declared, ['@leaf/platform']).length, 11);
  });
});

interface AffectedPlanResult {
  fallbackToAll: boolean;
  fallbackReasons: string[];
  changedFiles: string[];
  seedPackages: string[];
  affectedPackages: string[];
  coreFiles: string[];
  harnessFiles: string[];
  desktopFiles: string[];
  runDesktopTests: boolean;
  runConsoleVitest: boolean;
  runRatchets: boolean;
}

const runTests = runTestsModule as unknown as {
  resolveRunTestsCliPlan: (rawArgs?: readonly string[], repoRoot?: string) => Record<string, unknown>;
  collectAffectedChangedFiles: (
    repoRoot?: string,
    baseRef?: string | null,
    opts?: { spawnSyncImpl?: (...args: unknown[]) => { status?: number | null; stdout?: string; stderr?: string; error?: Error } },
  ) => { ok: boolean; files: string[]; reason: string | null };
  planAffectedTestRun: (opts: {
    changedFiles: readonly string[];
    repoRoot?: string;
    graph?: Record<string, string[]> | null;
    includeUi?: boolean;
  }) => AffectedPlanResult;
};

const runRatchets = runRatchetsModule as unknown as {
  buildRatchetEnv: (baseEnv?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

const stageRuntime = stageRuntimeModule as unknown as {
  prepareLocalRuntime: (opts?: Record<string, unknown>) => {
    ok: boolean;
    cacheHit: boolean;
    fingerprintHit: boolean;
    elapsedMs: number;
    cacheEntryDir?: string;
  };
};

interface ConsoleE2eExports {
  isConsoleDistFresh: (opts?: { consoleRoot?: string; workspaceRoot?: string }) => boolean;
  ensureFreshBuild: (opts?: {
    consoleRoot?: string;
    workspaceRoot?: string;
    env?: NodeJS.ProcessEnv;
    buildFn?: () => void;
  }) => string;
}

async function loadConsoleE2eModule(): Promise<ConsoleE2eExports> {
  const scriptFile = path.join(REPO_ROOT, 'apps', 'console', 'e2e', ['run', 'e2e.mjs'].join('-'));
  return (await import(pathToFileURL(scriptFile).href)) as unknown as ConsoleE2eExports;
}

describe('Verification runner --affected DAG targeting, caching, and E2E freshness', () => {
  it('parses --affected CLI flags safely and fails closed on malformed args', () => {
    assert.deepEqual(runTests.resolveRunTestsCliPlan(['--affected'], REPO_ROOT), {
      mode: 'affected',
      baseRef: null,
      includeUi: true,
      dryRun: false,
    });
    assert.deepEqual(runTests.resolveRunTestsCliPlan(['--affected', '--base', 'main'], REPO_ROOT), {
      mode: 'affected',
      baseRef: 'main',
      includeUi: true,
      dryRun: false,
    });
    assert.deepEqual(runTests.resolveRunTestsCliPlan(['--affected', '--base=HEAD~2', '--no-ui', '--dry-run'], REPO_ROOT), {
      mode: 'affected',
      baseRef: 'HEAD~2',
      includeUi: false,
      dryRun: true,
    });
    assert.equal(runTests.resolveRunTestsCliPlan(['--affected', '--base'], REPO_ROOT).mode, 'error');
    assert.equal(runTests.resolveRunTestsCliPlan(['--affected', '--unknown'], REPO_ROOT).mode, 'error');
  });

  it('computes reverse-DAG affected suites accurately across packages, desktop, and console', () => {
    // 1. Leaf plugin change -> only adapter-feishu tests + ratchets (no desktop, no console)
    const feishuPlan = runTests.planAffectedTestRun({
      changedFiles: ['packages/adapter-feishu/src/index.ts'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(feishuPlan.fallbackToAll, false);
    assert.deepEqual(feishuPlan.affectedPackages, ['@leaf/adapter-feishu']);
    assert.equal(feishuPlan.runDesktopTests, false);
    assert.equal(feishuPlan.runConsoleVitest, false);
    assert.equal(feishuPlan.runRatchets, true);
    assert.ok(feishuPlan.coreFiles.length > 0);
    assert.ok(feishuPlan.coreFiles.every((f) => f.startsWith('packages/adapter-feishu/test/')));

    // 2. execd change -> reverse closure includes runner, cli, desktop (no console)
    const execdPlan = runTests.planAffectedTestRun({
      changedFiles: ['packages/execd/src/tools/daemon-tool-handler.ts'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(execdPlan.fallbackToAll, false);
    assert.deepEqual(execdPlan.affectedPackages, [
      '@leaf/cli',
      '@leaf/desktop',
      '@leaf/execd',
      '@leaf/runner',
    ]);
    assert.equal(execdPlan.runDesktopTests, true);
    assert.equal(execdPlan.runConsoleVitest, false);
    assert.ok(execdPlan.desktopFiles.length > 0);
    assert.equal(execdPlan.harnessFiles.length, 0);

    // 3. harness change -> includes harness tests + harness-conformance + downstream execd/runner/cli/desktop
    const harnessPlan = runTests.planAffectedTestRun({
      changedFiles: ['packages/harness/src/index.ts'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(harnessPlan.fallbackToAll, false);
    assert.ok(harnessPlan.harnessFiles.some((f) => f.startsWith('packages/harness/test/')));
    assert.ok(harnessPlan.harnessFiles.some((f) => f.startsWith('test/harness-conformance/')));
    assert.equal(harnessPlan.runDesktopTests, true);

    // 4. platform src change -> fans out to all packages + desktop + console Vitest
    const platformPlan = runTests.planAffectedTestRun({
      changedFiles: ['packages/platform/src/observability.ts'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(platformPlan.fallbackToAll, false);
    assert.equal(platformPlan.runDesktopTests, true);
    assert.equal(platformPlan.runConsoleVitest, true);

    // 4b. gateway & store src changes -> HTTP/SSE wire contract edges trigger console Vitest
    const gatewayPlan = runTests.planAffectedTestRun({
      changedFiles: ['packages/gateway/src/routes/feed-and-overview.ts'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(gatewayPlan.fallbackToAll, false);
    assert.equal(gatewayPlan.runConsoleVitest, true);
    assert.ok(gatewayPlan.affectedPackages.includes('@leaf/console'));
    assert.ok(gatewayPlan.affectedPackages.includes('@leaf/gateway'));

    const storePlan = runTests.planAffectedTestRun({
      changedFiles: ['packages/store/src/gateway-issues-ro.ts'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(storePlan.fallbackToAll, false);
    assert.equal(storePlan.runConsoleVitest, true);
    assert.ok(storePlan.affectedPackages.includes('@leaf/console'));
    assert.ok(storePlan.affectedPackages.includes('@leaf/store'));

    const gatewayTestOnlyPlan = runTests.planAffectedTestRun({
      changedFiles: ['packages/gateway/test/ro-store.test.ts'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(gatewayTestOnlyPlan.fallbackToAll, false);
    assert.deepEqual(gatewayTestOnlyPlan.affectedPackages, ['@leaf/gateway']);
    assert.equal(gatewayTestOnlyPlan.runConsoleVitest, false);

    // 5. Direct package unit test edit stays scoped to that package without downstream fan-out
    const directTestPlan = runTests.planAffectedTestRun({
      changedFiles: ['packages/platform/test/observability.test.ts'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(directTestPlan.fallbackToAll, false);
    assert.deepEqual(directTestPlan.affectedPackages, ['@leaf/platform']);
    assert.equal(directTestPlan.runDesktopTests, false);
    assert.equal(directTestPlan.runConsoleVitest, false);

    // 6. Console-only change -> only console Vitest + ratchets (zero backend / desktop)
    const consolePlan = runTests.planAffectedTestRun({
      changedFiles: ['apps/console/src/App.tsx'],
      repoRoot: REPO_ROOT,
    });
    assert.equal(consolePlan.fallbackToAll, false);
    assert.equal(consolePlan.runConsoleVitest, true);
    assert.equal(consolePlan.runDesktopTests, false);
    assert.deepEqual(consolePlan.coreFiles, []);
    assert.deepEqual(consolePlan.desktopFiles, []);

    // 7. Empty diff -> ratchets only
    const emptyPlan = runTests.planAffectedTestRun({
      changedFiles: [],
      repoRoot: REPO_ROOT,
    });
    assert.equal(emptyPlan.fallbackToAll, false);
    assert.equal(emptyPlan.runRatchets, true);
    assert.equal(emptyPlan.runDesktopTests, false);
    assert.equal(emptyPlan.runConsoleVitest, false);
    assert.deepEqual(emptyPlan.coreFiles, []);
  });

  it('fails closed to full --all on root manifests, build/test scripts, unclassified paths, and git errors', () => {
    for (const trigger of [
      'package.json',
      'package-lock.json',
      'tsconfig.packages.json',
      'vitest.config.ts',
      'scripts/run-tests.mjs',
      '.github/workflows/ci.yml',
      'Dockerfile',
      'crates/leaf-proc/src/main.rs',
      'packages/nonexistent-pkg/src/index.ts',
    ]) {
      const plan = runTests.planAffectedTestRun({
        changedFiles: [trigger],
        repoRoot: REPO_ROOT,
      });
      assert.equal(plan.fallbackToAll, true, `Expected ${trigger} to trigger fail-closed --all fallback`);
      assert.ok(plan.fallbackReasons.length > 0);
    }

    // git failure fails closed
    const failedGit = runTests.collectAffectedChangedFiles(REPO_ROOT, 'nonexistent-rev', {
      spawnSyncImpl: () => ({ status: 128, stdout: '', stderr: 'bad revision' }),
    });
    assert.equal(failedGit.ok, false);
    assert.match(failedGit.reason ?? '', /bad revision/);

    // Verify runCoreSuite does not stage desktop runtime
    const runTestsSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'run-tests.mjs'), 'utf8');
    const coreSuiteMatch = /export async function runCoreSuite\([\s\S]*?\n\}/.exec(runTestsSrc);
    assert.ok(coreSuiteMatch, 'Expected runCoreSuite function in scripts/run-tests.mjs');
    assert.equal(
      coreSuiteMatch[0].includes('prepareRuntimeForTests'),
      false,
      'runCoreSuite must not call prepareRuntimeForTests() when apps/desktop/test is not scheduled',
    );
  });

  it('injects NODE_COMPILE_CACHE in scripts/run-ratchets.mjs and caches --prepare-only fingerprints', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ratchet-cache-'));
    try {
      const cleanEnv = runRatchets.buildRatchetEnv({
        PATH: process.env.PATH,
        TMPDIR: tmp,
        LEAF_STATE_DB: '/tmp/polluted.db',
        NODE_TEST_CONTEXT: 'child-v8',
      });
      assert.equal('LEAF_STATE_DB' in cleanEnv, false);
      assert.equal('NODE_TEST_CONTEXT' in cleanEnv, false);
      assert.ok(cleanEnv.NODE_COMPILE_CACHE?.startsWith(tmp), 'Expected NODE_COMPILE_CACHE under TMPDIR');

      const disabledEnv = runRatchets.buildRatchetEnv({
        PATH: process.env.PATH,
        TMPDIR: tmp,
        NODE_DISABLE_COMPILE_CACHE: '1',
      });
      assert.equal(disabledEnv.NODE_COMPILE_CACHE, undefined);

      // Synthetic repo for prepareLocalRuntime fingerprint cache hit + fail-closed invalidation
      const repoDir = path.join(tmp, 'repo');
      const cacheDir = path.join(tmp, 'stage-cache');
      const depDir = path.join(repoDir, 'node_modules', 'demo-dep');
      fs.mkdirSync(depDir, { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'package.json'),
        JSON.stringify({ name: 'demo', version: '0.1.0', type: 'module', dependencies: { 'demo-dep': '1.0.0' } }),
      );
      fs.writeFileSync(
        path.join(depDir, 'package.json'),
        JSON.stringify({ name: 'demo-dep', version: '1.0.0', main: './index.js' }),
      );
      fs.writeFileSync(path.join(depDir, 'index.js'), 'export const ok = true;\n');

      const first = stageRuntime.prepareLocalRuntime({
        repoRoot: repoDir,
        cacheDir,
        target: 'linux-x64',
        skipBuilds: true,
        requiredDeps: ['demo-dep'],
      });
      assert.equal(first.ok, true);
      assert.equal(first.fingerprintHit, false);

      const second = stageRuntime.prepareLocalRuntime({
        repoRoot: repoDir,
        cacheDir,
        target: 'linux-x64',
        skipBuilds: true,
        requiredDeps: ['demo-dep'],
      });
      assert.equal(second.ok, true);
      assert.equal(second.cacheHit, true);
      assert.equal(second.fingerprintHit, true);
      assert.ok(second.elapsedMs < 50, `Expected cached prepare fingerprint <50ms, got ${second.elapsedMs}ms`);

      // Mutate dependency manifest -> fingerprint must invalidate fail-closed
      fs.writeFileSync(
        path.join(depDir, 'package.json'),
        JSON.stringify({ name: 'demo-dep', version: '1.0.1', main: './index.js' }),
      );
      const third = stageRuntime.prepareLocalRuntime({
        repoRoot: repoDir,
        cacheDir,
        target: 'linux-x64',
        skipBuilds: true,
        requiredDeps: ['demo-dep'],
      });
      assert.equal(third.ok, true);
      assert.equal(third.fingerprintHit, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('auto-skips Console E2E npm run build when dist/index.html is newer than console & platform sources unless E2E_FORCE_BUILD=1', async () => {
    const consoleE2e = await loadConsoleE2eModule();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-e2e-fresh-'));
    try {
      fs.mkdirSync(path.join(tmp, 'node_modules'), { recursive: true });
      const consoleRoot = path.join(tmp, 'apps', 'console');
      const consoleSrc = path.join(consoleRoot, 'src', 'App.tsx');
      const consoleHtml = path.join(consoleRoot, 'index.html');
      const platformSrc = path.join(tmp, 'packages', 'platform', 'src', 'index.ts');
      const distIndex = path.join(consoleRoot, 'dist', 'index.html');
      for (const f of [consoleSrc, consoleHtml, platformSrc, distIndex]) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, 'x\n');
      }
      const oldSec = 1_700_000_000;
      const freshSec = oldSec + 60;
      const newerSec = oldSec + 120;
      for (const f of [consoleSrc, consoleHtml, platformSrc]) fs.utimesSync(f, oldSec, oldSec);
      fs.utimesSync(distIndex, freshSec, freshSec);

      assert.equal(consoleE2e.isConsoleDistFresh({ consoleRoot, workspaceRoot: tmp }), true);
      let builds = 0;
      consoleE2e.ensureFreshBuild({ consoleRoot, workspaceRoot: tmp, env: {}, buildFn: () => { builds += 1; } });
      assert.equal(builds, 0, 'Fresh dist/index.html must skip build');

      // E2E_FORCE_BUILD=1 forces rebuild even when dist is fresh
      consoleE2e.ensureFreshBuild({
        consoleRoot,
        workspaceRoot: tmp,
        env: { E2E_FORCE_BUILD: '1' },
        buildFn: () => { builds += 1; },
      });
      assert.equal(builds, 1, 'E2E_FORCE_BUILD=1 must force build');

      // Newer file in packages/platform/src invalidates freshness
      fs.utimesSync(platformSrc, newerSec, newerSec);
      assert.equal(consoleE2e.isConsoleDistFresh({ consoleRoot, workspaceRoot: tmp }), false);
      consoleE2e.ensureFreshBuild({ consoleRoot, workspaceRoot: tmp, env: {}, buildFn: () => { builds += 1; } });
      assert.equal(builds, 2, 'Newer packages/platform/src file must trigger rebuild');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
