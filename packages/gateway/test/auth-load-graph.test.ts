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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-auth-load-graph-'));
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

describe('gateway auth and leaf subpath load-graph decoupling', () => {
  it('cold-loads packages/gateway/src/auth.ts in < 15 repo modules with sqlite=false and zero giant barrels', () => {
    const probe = traceModuleImport(
      'packages/gateway/src/auth.ts',
      `
      const auth = new mod.GatewayAuth({
        requireAuth: true,
        authPassphrase: 'test-passphrase-value',
        editorToken: null,
        sessionSecret: 'test-session-secret-0123456789abcdef',
        trustProxy: 'loopback',
      });
      const token = auth.signSessionToken('owner');
      const req = {
        headers: { cookie: 'leaf_session=' + encodeURIComponent(token) },
        socket: { remoteAddress: '127.0.0.1' },
      };
      const session = auth.inspect(req);
      if (!session.signedIn || session.role !== 'owner') {
        throw new Error('Expected signed-in owner session: ' + JSON.stringify(session));
      }
      if (mod.resolveClientIp(req, 'loopback') !== '127.0.0.1') {
        throw new Error('Unexpected resolveClientIp result');
      }
      `,
    );

    assert.equal(probe.status, 0, `subprocess failed:\n${probe.stderr}`);
    assert.ok(
      probe.loadedRepoModules.length < 15,
      `Expected < 15 loaded repo modules for auth.ts, got ${probe.loadedRepoModules.length}:\n${probe.loadedRepoModules.join('\n')}`,
    );
    assert.equal(
      probe.loadedBuiltins.includes('node:sqlite'),
      false,
      `auth.ts must not load node:sqlite (loaded builtins: ${probe.loadedBuiltins.join(', ')})`,
    );
    for (const forbidden of [
      'platform/src/index.ts',
      'kernel/src/index.ts',
      'store/src/index.ts',
      'gateway/src/config.ts',
    ]) {
      assert.equal(
        probe.loadedRepoModules.includes(forbidden),
        false,
        `auth.ts must not pull ${forbidden}:\n${probe.loadedRepoModules.join('\n')}`,
      );
    }
  });

  it('cold-loads decoupled execd and runner leaf modules in < 15 repo modules with sqlite=false', () => {
    const leaves = [
      'packages/execd/src/ndjson.ts',
      'packages/execd/src/delegate/dispatch-guard.ts',
      'packages/runner/src/pi-core/calls.ts',
    ];
    for (const relPath of leaves) {
      const probe = traceModuleImport(relPath);
      assert.equal(probe.status, 0, `${relPath} failed to import:\n${probe.stderr}`);
      assert.ok(
        probe.loadedRepoModules.length < 15,
        `Expected < 15 loaded repo modules for ${relPath}, got ${probe.loadedRepoModules.length}:\n${probe.loadedRepoModules.join('\n')}`,
      );
      assert.equal(
        probe.loadedBuiltins.includes('node:sqlite'),
        false,
        `${relPath} must not load node:sqlite`,
      );
      for (const barrel of ['platform/src/index.ts', 'kernel/src/index.ts', 'store/src/index.ts']) {
        assert.equal(
          probe.loadedRepoModules.includes(barrel),
          false,
          `${relPath} must not pull ${barrel}:\n${probe.loadedRepoModules.join('\n')}`,
        );
      }
    }
  });

  it('preserves < 15 module load graph and sqlite=false for compiled dist/auth.js when dist/ is built', () => {
    const distRel = 'packages/gateway/dist/auth.js';
    if (!fs.existsSync(path.join(REPO_ROOT, distRel))) return;
    const probe = traceModuleImport(
      distRel,
      `
      const auth = new mod.GatewayAuth({
        requireAuth: true,
        authPassphrase: 'test-passphrase-value',
        editorToken: null,
        sessionSecret: 'test-session-secret-0123456789abcdef',
        trustProxy: 'loopback',
      });
      const token = auth.signSessionToken('owner');
      const session = auth.inspect({
        headers: { cookie: 'leaf_session=' + encodeURIComponent(token) },
        socket: { remoteAddress: '127.0.0.1' },
      });
      if (!session.signedIn || session.role !== 'owner') {
        throw new Error('Unexpected dist auth session: ' + JSON.stringify(session));
      }
      `,
    );
    assert.equal(probe.status, 0, `dist subprocess failed:\n${probe.stderr}`);
    assert.ok(
      probe.loadedRepoModules.length < 15,
      `Expected < 15 loaded dist modules for auth.js, got ${probe.loadedRepoModules.length}:\n${probe.loadedRepoModules.join('\n')}`,
    );
    assert.equal(probe.loadedBuiltins.includes('node:sqlite'), false);
    assert.equal(probe.loadedRepoModules.includes('platform/dist/index.js'), false);
    assert.equal(probe.loadedRepoModules.includes('kernel/dist/index.js'), false);
  });
});
