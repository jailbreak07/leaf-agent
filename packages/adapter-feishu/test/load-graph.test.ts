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

const FORBIDDEN_SRC_BARRELS = [
  'platform/src/index.ts',
  'store/src/index.ts',
  'kernel/src/index.ts',
  'gateway/src/index.ts',
  'harness/src/index.ts',
  'execd/src/index.ts',
  'node/src/index.ts',
];

const FORBIDDEN_DIST_BARRELS = [
  'platform/dist/index.js',
  'store/dist/index.js',
  'kernel/dist/index.js',
  'gateway/dist/index.js',
  'harness/dist/index.js',
  'execd/dist/index.js',
  'node/dist/index.js',
];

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-runner-load-graph-'));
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

  const nodeArgs = [
    ...(relEntryPath.endsWith('.ts') ? ['--conditions=@leaf/source'] : []),
    '--import',
    pathToFileURL(preloadPath).href,
    '--input-type=module',
    '-e',
    evalScript,
  ];
  const res = spawnSync(
    process.execPath,
    nodeArgs,
    {
      cwd: REPO_ROOT,
      env: makeIsolatedEnv(dir, reportPath),
      encoding: 'utf8',
      timeout: 20_000,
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

function assertCleanLoadGraph(
  relPath: string,
  probe: TracedImportResult,
  maxModules: number,
  forbiddenBarrels: readonly string[],
): void {
  assert.equal(probe.status, 0, `${relPath} failed to load/verify:\n${probe.stderr}`);
  assert.ok(
    probe.loadedRepoModules.length <= maxModules,
    `Expected <= ${maxModules} repo modules for ${relPath}, got ${probe.loadedRepoModules.length}:\n${probe.loadedRepoModules.join('\n')}`,
  );
  assert.equal(
    probe.loadedBuiltins.includes('node:sqlite'),
    false,
    `${relPath} must not load node:sqlite (builtins: ${probe.loadedBuiltins.join(', ')})`,
  );
  for (const barrel of forbiddenBarrels) {
    assert.equal(
      probe.loadedRepoModules.includes(barrel),
      false,
      `${relPath} must not pull giant barrel ${barrel}:\n${probe.loadedRepoModules.join('\n')}`,
    );
  }
}

describe('@leaf/adapter-feishu and @leaf/runner narrow subpath load-graph regressions', () => {
  it('cold-loads @leaf/adapter-feishu entrypoint and adapter without gateway/kernel/store barrels or node:sqlite (TS source)', () => {
    const feishuEntryVerify = `
      const cfg = mod.loadFeishuConfigFromEnv({
        LEAF_FEISHU_APP_ID: 'cli_test',
        LEAF_FEISHU_APP_SECRET: 'secret_test',
        LEAF_FEISHU_OWNER_OPEN_ID: 'ou_owner',
      });
      if (!cfg || cfg.appId !== 'cli_test') throw new Error('Unexpected loadFeishuConfigFromEnv result');
      const cardJson = mod.buildFeishuMarkdownCardV2Content('Hello **Leaf**');
      const card = typeof cardJson === 'string' ? JSON.parse(cardJson) : cardJson;
      if (!card || card.schema !== '2.0') throw new Error('Unexpected card schema: ' + JSON.stringify(card));
      const adapter = new mod.FeishuAdapter({
        appId: 'cli_test',
        appSecret: 'secret_test',
        ownerOpenId: 'ou_owner',
        apiBase: 'https://open.feishu.cn/open-apis',
      });
      if (adapter.channel !== 'feishu') throw new Error('Unexpected adapter channel');
      await adapter.stop();
    `;
    assertCleanLoadGraph(
      'packages/adapter-feishu/src/index.ts',
      traceModuleImport('packages/adapter-feishu/src/index.ts', feishuEntryVerify),
      35,
      FORBIDDEN_SRC_BARRELS,
    );

    const adapterVerify = `
      const adapter = new mod.FeishuAdapter({
        appId: 'cli_test',
        appSecret: 'secret_test',
        ownerOpenId: 'ou_owner',
        apiBase: 'https://open.feishu.cn/open-apis',
      });
      if (adapter.channel !== 'feishu') throw new Error('Unexpected adapter channel');
      await adapter.stop();
    `;
    assertCleanLoadGraph(
      'packages/adapter-feishu/src/adapter.ts',
      traceModuleImport('packages/adapter-feishu/src/adapter.ts', adapterVerify),
      35,
      FORBIDDEN_SRC_BARRELS,
    );
  });

  it('lazily loads ImStateStore only when stateDbPath is requested (TS source and compiled dist)', () => {
    const targets = ['packages/adapter-feishu/src/adapter.ts'];
    if (fs.existsSync(path.join(REPO_ROOT, 'packages/adapter-feishu/dist/adapter.js'))) {
      targets.push('packages/adapter-feishu/dist/adapter.js');
    }
    for (const relPath of targets) {
      const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-lazy-db-'));
      tmpDirs.push(dbDir);
      const stateDbPath = path.join(dbDir, 'im-state.db');
      const probe = traceModuleImport(
        relPath,
        `
        const adapter = new mod.FeishuAdapter({
          appId: 'cli_test',
          appSecret: 'secret_test',
          ownerOpenId: 'ou_owner',
          apiBase: 'https://open.feishu.cn/open-apis',
          stateDbPath: ${JSON.stringify(stateDbPath)},
        });
        await adapter.stop();
        `,
      );
      assert.equal(probe.status, 0, `${relPath} lazy stateDbPath failed:\n${probe.stderr}`);
      assert.equal(fs.existsSync(stateDbPath), true, `${relPath} should initialize SQLite DB at stateDbPath`);
    }
  });

  it('keeps pure Feishu leaf modules tight with sqlite=false (TS source)', () => {
    const leaves: ReadonlyArray<readonly [string, number]> = [
      ['packages/adapter-feishu/src/webhook-security.ts', 5],
      ['packages/adapter-feishu/src/api-client.ts', 20],
      ['packages/adapter-feishu/src/poller.ts', 20],
      ['packages/adapter-feishu/src/webhook.ts', 20],
      ['packages/adapter-feishu/src/websocket.ts', 22],
    ];
    for (const [relPath, maxMods] of leaves) {
      assertCleanLoadGraph(relPath, traceModuleImport(relPath), maxMods, FORBIDDEN_SRC_BARRELS);
    }
  });

  it('keeps decoupled @leaf/runner pi-core and helper modules free of giant barrels and node:sqlite (TS source)', () => {
    const runnerTargets: ReadonlyArray<readonly [string, number]> = [
      ['packages/runner/src/pi-core/freeze.ts', 5],
      ['packages/runner/src/pi-core/embed.ts', 6],
      ['packages/runner/src/pi-core/classify.ts', 6],
      ['packages/runner/src/pi-core/f3-view-hydration.ts', 8],
      ['packages/runner/src/pi-core/local-image-reader.ts', 10],
      ['packages/runner/src/pi-core/anthropic-history.ts', 15],
      ['packages/runner/src/pi-core/history-sanitizer.ts', 16],
      ['packages/runner/src/pi-core/pi-ai-loader.ts', 16],
      ['packages/runner/src/pi-core/model-capabilities.ts', 16],
      ['packages/runner/src/pi-core/provider-adapter.ts', 35],
      ['packages/runner/src/pi-core/compact.ts', 45],
      ['packages/runner/src/pi-core/key-pool.ts', 55],
      ['packages/runner/src/pi-core/provider.ts', 65],
      ['packages/runner/src/provider-error-classifier.ts', 6],
      ['packages/runner/src/provider-keys-resolver.ts', 12],
      ['packages/runner/src/live-context-telemetry.ts', 10],
      ['packages/runner/src/boundary-client.ts', 12],
      ['packages/runner/src/release-turn-outcome.ts', 14],
      ['packages/runner/src/usage-accounting.ts', 18],
      ['packages/runner/src/turn-retry-policy.ts', 25],
      ['packages/runner/src/rate-limit-spin-guard.ts', 25],
      ['packages/runner/src/post-end-observer.ts', 25],
      ['packages/runner/src/owner-reply-progress.ts', 25],
    ];
    for (const [relPath, maxMods] of runnerTargets) {
      assertCleanLoadGraph(relPath, traceModuleImport(relPath), maxMods, FORBIDDEN_SRC_BARRELS);
    }
  });

  it('preserves reduced module counts and sqlite=false for compiled dist/*.js modules when dist/ is built', () => {
    const distTargets: ReadonlyArray<readonly [string, number, string?]> = [
      [
        'packages/adapter-feishu/dist/index.js',
        35,
        `
        const adapter = new mod.FeishuAdapter({
          appId: 'cli_test',
          appSecret: 'secret_test',
          ownerOpenId: 'ou_owner',
          apiBase: 'https://open.feishu.cn/open-apis',
        });
        if (adapter.channel !== 'feishu') throw new Error('Unexpected dist adapter channel');
        await adapter.stop();
        `,
      ],
      ['packages/adapter-feishu/dist/webhook-security.js', 5],
      ['packages/runner/dist/pi-core/freeze.js', 5],
      ['packages/runner/dist/pi-core/embed.js', 5],
      ['packages/runner/dist/pi-core/classify.js', 6],
      ['packages/runner/dist/pi-core/f3-view-hydration.js', 8],
      ['packages/runner/dist/pi-core/pi-ai-loader.js', 16],
      ['packages/runner/dist/pi-core/provider.js', 65],
      ['packages/runner/dist/provider-keys-resolver.js', 10],
      ['packages/runner/dist/boundary-client.js', 12],
      ['packages/runner/dist/turn-retry-policy.js', 25],
    ];
    for (const [distRel, maxMods, snippet] of distTargets) {
      if (!fs.existsSync(path.join(REPO_ROOT, distRel))) continue;
      assertCleanLoadGraph(
        distRel,
        traceModuleImport(distRel, snippet ?? ''),
        maxMods,
        FORBIDDEN_DIST_BARRELS,
      );
    }
  });
});
