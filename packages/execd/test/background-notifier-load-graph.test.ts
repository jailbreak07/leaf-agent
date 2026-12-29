import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface TracedImportResult {
  status: number | null;
  stdout: string;
  stderr: string;
  loadedRepoModules: string[];
  loadedBuiltins: string[];
}

function makeIsolatedEnv(rootDir: string, reportPath: string): NodeJS.ProcessEnv {
  const homeDir = path.join(rootDir, 'home');
  const tmpDir = path.join(rootDir, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    NODE_DISABLE_COMPILE_CACHE: '1',
    LEAF_LOAD_GRAPH_REPORT: reportPath,
  };
  for (const key of ['PATH', 'Path', 'SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function traceModuleImport(relEntryPath: string, verifySnippet = ''): TracedImportResult {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-load-graph-'));
  tmpDirs.push(dir);
  const preloadPath = path.join(dir, 'trace-hooks.mjs');
  const reportPath = path.join(dir, 'report.json');
  fs.writeFileSync(
    preloadPath,
    `import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const reportPath = process.env.LEAF_LOAD_GRAPH_REPORT;
const files = new Set();
const builtins = new Set();

registerHooks({
  resolve(specifier, context, next) {
    const res = next(specifier, context);
    if (res.url && res.url.startsWith('node:')) {
      builtins.add(res.url);
    }
    return res;
  },
  load(url, context, next) {
    if (url.startsWith('file:')) {
      try {
        files.add(fileURLToPath(url).replaceAll('\\\\', '/'));
      } catch {
        files.add(url);
      }
    } else if (url.startsWith('node:')) {
      builtins.add(url);
    }
    return next(url, context);
  },
});

process.on('exit', () => {
  if (reportPath) {
    fs.writeFileSync(
      reportPath,
      JSON.stringify({ files: [...files].sort(), builtins: [...builtins].sort() }),
      'utf8',
    );
  }
});
`,
    'utf8',
  );

  const absEntry = path.join(REPO_ROOT, relEntryPath);
  const entryUrl = pathToFileURL(absEntry).href;
  const evalScript = `const mod = await import(${JSON.stringify(entryUrl)});\n${verifySnippet}\n`;

  const res = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(preloadPath).href, '--input-type=module', '-e', evalScript],
    {
      cwd: REPO_ROOT,
      env: makeIsolatedEnv(dir, reportPath),
      encoding: 'utf8',
      timeout: 15_000,
    },
  );

  const parsed = fs.existsSync(reportPath)
    ? (JSON.parse(fs.readFileSync(reportPath, 'utf8')) as { files: string[]; builtins: string[] })
    : { files: [], builtins: [] };

  const repoPrefix = `${REPO_ROOT.replaceAll('\\', '/')}/packages/`;
  const loadedRepoModules = parsed.files
    .filter((f) => f.startsWith(repoPrefix))
    .map((f) => f.slice(repoPrefix.length));

  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    loadedRepoModules,
    loadedBuiltins: parsed.builtins,
  };
}

describe('narrow subpath export load-graph decoupling', () => {
  it('loads background-notifier.ts in < 15 repo modules without node:sqlite, kernel, store, or platform barrel', () => {
    const probe = traceModuleImport(
      'packages/execd/src/tools/background-notifier.ts',
      `
      const now = Date.UTC(2026, 11, 25, 12, 0, 0);
      if (mod.parseWhenToDeliverAt('15m', now) !== now + 15 * 60_000) {
        throw new Error('Unexpected parseWhenToDeliverAt result for relative duration');
      }
      if (mod.parseWhenToDeliverAt('2026-12-25T12:30:00Z', now) !== Date.UTC(2026, 11, 25, 12, 30, 0)) {
        throw new Error('Unexpected parseWhenToDeliverAt result for ISO timestamp');
      }
      if (mod.parseExtendDurationMs('30m', now) !== 30 * 60_000) {
        throw new Error('Unexpected parseExtendDurationMs result');
      }
      `,
    );

    assert.equal(probe.status, 0, `subprocess failed:\n${probe.stderr}`);
    assert.ok(
      probe.loadedRepoModules.length < 15,
      `Expected < 15 loaded repo modules for background-notifier.ts, got ${probe.loadedRepoModules.length}:\n${probe.loadedRepoModules.join('\n')}`,
    );
    assert.equal(
      probe.loadedBuiltins.includes('node:sqlite'),
      false,
      `background-notifier.ts must never load node:sqlite (loaded builtins: ${probe.loadedBuiltins.join(', ')})`,
    );
    assert.equal(
      probe.loadedRepoModules.some((m) => m === 'platform/src/index.ts'),
      false,
      `background-notifier.ts must not load platform/src/index.ts:\n${probe.loadedRepoModules.join('\n')}`,
    );
    assert.equal(
      probe.loadedRepoModules.some((m) => m.startsWith('kernel/') || m.startsWith('store/')),
      false,
      `background-notifier.ts must not load kernel or store modules:\n${probe.loadedRepoModules.join('\n')}`,
    );
  });

  it('loads adapter-feishu leaf modules without pulling platform/src/index.ts, gateway/src/index.ts, or node:sqlite', () => {
    for (const relPath of [
      'packages/adapter-feishu/src/config.ts',
      'packages/adapter-feishu/src/message-parser.ts',
      'packages/adapter-feishu/src/pairing.ts',
      'packages/adapter-feishu/src/webhook-security.ts',
      'packages/adapter-feishu/src/api-media.ts',
      'packages/adapter-feishu/src/api-client.ts',
    ]) {
      const probe = traceModuleImport(relPath);
      assert.equal(probe.status, 0, `${relPath} failed to import:\n${probe.stderr}`);
      assert.equal(
        probe.loadedRepoModules.includes('platform/src/index.ts'),
        false,
        `${relPath} must not load platform/src/index.ts:\n${probe.loadedRepoModules.join('\n')}`,
      );
      assert.equal(
        probe.loadedRepoModules.includes('gateway/src/index.ts'),
        false,
        `${relPath} must not load gateway/src/index.ts:\n${probe.loadedRepoModules.join('\n')}`,
      );
      assert.equal(
        probe.loadedBuiltins.includes('node:sqlite'),
        false,
        `${relPath} must not load node:sqlite`,
      );
    }
  });

  it('loads store narrow subpaths without pulling platform/src/index.ts or store/src/index.ts', () => {
    for (const relPath of [
      'packages/store/src/turn-telemetry-ro.ts',
      'packages/store/src/issue-status.ts',
    ]) {
      const probe = traceModuleImport(relPath);
      assert.equal(probe.status, 0, `${relPath} failed to import:\n${probe.stderr}`);
      assert.equal(
        probe.loadedRepoModules.includes('platform/src/index.ts'),
        false,
        `${relPath} must not load platform/src/index.ts:\n${probe.loadedRepoModules.join('\n')}`,
      );
      assert.equal(
        probe.loadedRepoModules.includes('store/src/index.ts'),
        false,
        `${relPath} must not load store/src/index.ts:\n${probe.loadedRepoModules.join('\n')}`,
      );
    }
  });

  it('preserves < 15 module load graph for compiled dist background-notifier.js when dist/ is built', () => {
    const distRel = 'packages/execd/dist/tools/background-notifier.js';
    if (!fs.existsSync(path.join(REPO_ROOT, distRel))) return;
    const probe = traceModuleImport(
      distRel,
      `
      const now = Date.UTC(2026, 11, 25, 12, 0, 0);
      if (mod.parseWhenToDeliverAt('10s', now) !== now + 10_000) {
        throw new Error('Unexpected dist parseWhenToDeliverAt result');
      }
      `,
    );
    assert.equal(probe.status, 0, `dist subprocess failed:\n${probe.stderr}`);
    assert.ok(
      probe.loadedRepoModules.length < 15,
      `Expected < 15 loaded dist modules, got ${probe.loadedRepoModules.length}:\n${probe.loadedRepoModules.join('\n')}`,
    );
    assert.equal(probe.loadedBuiltins.includes('node:sqlite'), false);
    assert.equal(probe.loadedRepoModules.includes('platform/dist/index.js'), false);
  });
});
