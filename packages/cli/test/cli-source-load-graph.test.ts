import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTempDirTracker } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_CTX_MJS = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'ctx.mjs');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages', 'cli', 'bin', 'leaf.mjs');

interface LoadGraphProbeResult {
  status: number | null;
  stdout: string;
  stderr: string;
  loadedRepoModules: string[];
  byPackage: Record<string, string[]>;
}

function makeIsolatedSourceCliEnv(rootDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const homeDir = path.join(rootDir, 'home');
  const dataDir = path.join(rootDir, 'data');
  const tmpDir = path.join(rootDir, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    LEAF_DATA_DIR: dataDir,
    LEAF_STATE_DB: path.join(dataDir, 'state.db'),
    LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
    LEAF_ATTACHMENTS_DIR: path.join(dataDir, 'attachments'),
    LEAF_UPLOADS_DIR: path.join(dataDir, 'uploads'),
    LEAF_KERNEL_SOCK: path.join(dataDir, 'kernel.sock'),
    LEAF_KERNEL_SOCKET: path.join(dataDir, 'kernel.sock'),
    LEAF_CTX_USE_SRC: '1',
    NODE_DISABLE_COMPILE_CACHE: '1',
  };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

function writeLoadGraphPreload(dir: string): { preloadUrl: string; reportPath: string } {
  const preloadPath = path.join(dir, 'trace-load-hooks.mjs');
  const reportPath = path.join(dir, 'loaded-modules.json');
  fs.writeFileSync(
    preloadPath,
    `import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const reportPath = process.env.LEAF_LOAD_GRAPH_REPORT;
const faultInject = process.env.LEAF_FAULT_INJECT_MODULES === '1';
const loaded = new Set();

registerHooks({
  load(url, context, next) {
    if (url.startsWith('file:')) {
      let normalized = url;
      try {
        normalized = fileURLToPath(url).replaceAll('\\\\', '/');
      } catch {
        // Keep raw URL if conversion fails
      }
      loaded.add(normalized);
      if (
        faultInject &&
        /(?:context-embeddings-indexer|artifact-bridge)\\.(?:[cm]?[jt]s)$/.test(normalized)
      ) {
        throw new Error('FAULT_INJECTED_FORBIDDEN_MODULE_LOAD: ' + normalized);
      }
    }
    return next(url, context);
  },
});

process.on('exit', () => {
  if (reportPath) {
    fs.writeFileSync(reportPath, JSON.stringify([...loaded].sort()), 'utf8');
  }
});
`,
    'utf8',
  );
  return { preloadUrl: pathToFileURL(preloadPath).href, reportPath };
}

function runTracedSourceCli(
  dir: string,
  entryAndArgs: readonly string[],
  extraEnv: NodeJS.ProcessEnv = {},
): LoadGraphProbeResult {
  const { preloadUrl, reportPath } = writeLoadGraphPreload(dir);
  if (fs.existsSync(reportPath)) fs.unlinkSync(reportPath);

  const env = makeIsolatedSourceCliEnv(dir, {
    LEAF_LOAD_GRAPH_REPORT: reportPath,
    ...extraEnv,
  });

  // Trace the actual source process. The launcher's re-exec would overwrite its child's report at exit.
  const res = spawnSync(process.execPath, ['--conditions=@leaf/source', '--import', preloadUrl, ...entryAndArgs], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
  });

  const rawLoaded: string[] = fs.existsSync(reportPath)
    ? (JSON.parse(fs.readFileSync(reportPath, 'utf8')) as string[])
    : [];

  const repoPrefix = `${REPO_ROOT.replaceAll('\\', '/')}/packages/`;
  const loadedRepoModules: string[] = [];
  const byPackage: Record<string, string[]> = {};

  for (const modPath of rawLoaded) {
    if (!modPath.startsWith(repoPrefix)) continue;
    const relFromPackages = modPath.slice(repoPrefix.length);
    const [pkg, area] = relFromPackages.split('/');
    if (!pkg || (area !== 'src' && area !== 'dist' && area !== 'bin')) continue;
    const relRepoPath = `packages/${relFromPackages}`;
    loadedRepoModules.push(relRepoPath);
    byPackage[pkg] ??= [];
    byPackage[pkg]!.push(relRepoPath);
  }

  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    loadedRepoModules,
    byPackage,
  };
}

describe('Source-mode CLI entrypoint load-graph isolation', () => {
  const tmp = createTempDirTracker('leaf-cli-load-graph-');
  afterEach(() => tmp.cleanup());

  it('keeps ctx --help and leaf --version / --help under <= 12 lightweight CLI modules with 0 cross-package loads', () => {
    const dir = tmp.makeDir('probe-');

    const cases: Array<{
      label: string;
      args: string[];
      expectedMatch: RegExp;
    }> = [
      { label: 'ctx --help', args: [BIN_CTX_MJS, '--help'], expectedMatch: /ctx - Leaf Agent CLI/ },
      { label: 'ctx -h', args: [BIN_CTX_MJS, '-h'], expectedMatch: /ctx - Leaf Agent CLI/ },
      { label: 'ctx help', args: [BIN_CTX_MJS, 'help'], expectedMatch: /ctx - Leaf Agent CLI/ },
      { label: 'leaf --version', args: [BIN_LEAF_MJS, '--version'], expectedMatch: /^leaf v\d+\.\d+\.\d+/ },
      { label: 'leaf -V', args: [BIN_LEAF_MJS, '-V'], expectedMatch: /^leaf v\d+\.\d+\.\d+/ },
      { label: 'leaf -v', args: [BIN_LEAF_MJS, '-v'], expectedMatch: /^leaf v\d+\.\d+\.\d+/ },
      { label: 'leaf --help', args: [BIN_LEAF_MJS, '--help'], expectedMatch: /leaf — Leaf Agent cross-platform runtime launcher & CLI/ },
      { label: 'leaf up --help', args: [BIN_LEAF_MJS, 'up', '--help'], expectedMatch: /leaf up — Launch the Leaf Agent/ },
      { label: 'leaf run --help', args: [BIN_LEAF_MJS, 'run', '--help'], expectedMatch: /leaf run — Submit a task directly/ },
      { label: 'leaf ctx --help', args: [BIN_LEAF_MJS, 'ctx', '--help'], expectedMatch: /ctx - Leaf Agent CLI/ },
    ];

    for (const tc of cases) {
      const probe = runTracedSourceCli(dir, tc.args);
      assert.equal(probe.status, 0, `${tc.label} failed: ${probe.stderr}`);
      assert.match(probe.stdout, tc.expectedMatch, `${tc.label} output mismatch`);
      assert.ok(
        probe.loadedRepoModules.length > 0 && probe.loadedRepoModules.length <= 12,
        `${tc.label} loaded ${probe.loadedRepoModules.length} repo modules (expected 1..12): ${JSON.stringify(probe.loadedRepoModules)}`,
      );
      // Verify source-mode execution (no prebuilt dist fallback masking source imports).
      assert.ok(
        probe.loadedRepoModules.some((m) => m.startsWith('packages/cli/src/') && m.endsWith('.ts')),
        `${tc.label} must execute unbuilt TypeScript source modules: ${JSON.stringify(probe.loadedRepoModules)}`,
      );
      for (const forbiddenPkg of ['kernel', 'store', 'platform', 'gateway', 'runner', 'node', 'execd', 'harness']) {
        assert.deepEqual(
          probe.byPackage[forbiddenPkg] ?? [],
          [],
          `${tc.label} must load 0 modules from packages/${forbiddenPkg}`,
        );
      }
    }
  });

  it('survives load-hook fault injection on context-embeddings-indexer.ts and artifact-bridge.ts', () => {
    const dir = tmp.makeDir('fault-');

    for (const args of [
      [BIN_CTX_MJS, '--help'],
      [BIN_LEAF_MJS, '--version'],
      [BIN_LEAF_MJS, '--help'],
    ]) {
      const probe = runTracedSourceCli(dir, args, { LEAF_FAULT_INJECT_MODULES: '1' });
      assert.equal(probe.status, 0, `${args.join(' ')} failed under fault injection: ${probe.stderr}`);
      assert.ok(probe.stdout.trim().length > 0);
    }

    // Positive self-check: verify the load-hook fault injector genuinely fails if either module is imported.
    const { preloadUrl } = writeLoadGraphPreload(dir);
    for (const relTarget of [
      'packages/kernel/src/store/context-embeddings-indexer.ts',
      'packages/platform/src/artifact-bridge.ts',
    ]) {
      const targetUrl = pathToFileURL(path.join(REPO_ROOT, relTarget)).href;
      const control = spawnSync(
        process.execPath,
        ['--import', preloadUrl, '--input-type=module', '-e', `await import(${JSON.stringify(targetUrl)});`],
        {
          cwd: REPO_ROOT,
          env: makeIsolatedSourceCliEnv(dir, { LEAF_FAULT_INJECT_MODULES: '1' }),
          encoding: 'utf8',
        },
      );
      assert.notEqual(control.status, 0, `Expected fault hook to reject direct import of ${relTarget}`);
      assert.match(control.stderr, /FAULT_INJECTED_FORBIDDEN_MODULE_LOAD/);
    }
  });
});
