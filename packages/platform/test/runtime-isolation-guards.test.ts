import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadGatewayConfig } from '../../gateway/src/index.ts';
import { startGatewayStack } from '../../gateway/test/helpers/stack.ts';
import { openKernelDb, reconcileHistoryDeleteStaging } from '../../kernel/src/index.ts';
import { resetWorkspaceHistory } from '../../kernel/src/protocol/handlers/history.ts';
import {
  assertNotProdResourceInTest,
  isolateWorkerInstanceEnv,
  resolveAttachmentsDir,
  resolveUploadDir,
  restoreCtxInstanceEnv,
  scrubLiveLeafEnv,
} from '../src/index.ts';
import { bindIpcServer, buildExcludedSharedDirs } from '../src/ipc-bind.ts';
import { isRuntimeRootWalkBoundary, resolveLeafRuntimeRoot } from '../src/paths.ts';
import { useTempDirs } from './helpers/tmp.ts';

const blocked = /TEST_PROD_GUARD_BLOCKED/;
const hostStores = {
  LEAF_ATTACHMENTS_DIR: '/var/lib/leaf/attachments',
  LEAF_UPLOADS_DIR: '/var/lib/leaf/v4/uploads',
};

function setProcessEnvForTest(t: TestContext, values: NodeJS.ProcessEnv): void {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(values)) previous.set(key, process.env[key]);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function routes(dir: string) {
  return {
    LEAF_STATE_DB: path.join(dir, 'state.db'),
    LEAF_DATA_DIR: dir,
    LEAF_TRACES_DIR: path.join(dir, 'traces'),
    LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
    LEAF_KERNEL_SOCKET: path.join(dir, 'kernel.sock'),
  };
}

// Only temporary paths enter the actual test process and running servers.
// Simulate a protected mount at the canonical realpath boundary.
function simulatedHost(t: TestContext, host: string) {
  const real = fs.realpathSync;
  t.mock.method(fs, 'realpathSync', (p: string) => (p === host ? '/var/lib/leaf' : real(p)));
  return {
    LEAF_ATTACHMENTS_DIR: path.join(host, 'attachments'),
    LEAF_UPLOADS_DIR: path.join(host, 'v4', 'uploads'),
  };
}

const BUILT_IN_ROOTS = ['/var/lib/leaf', '/var/lib/leaf-dev'];
const isBuiltInRoot = (candidate: string) =>
  BUILT_IN_ROOTS.some((root) => {
    const relative = path.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });

function fsPath(candidate: fs.PathLike): string {
  return typeof candidate === 'string'
    ? candidate
    : Buffer.isBuffer(candidate)
      ? candidate.toString()
      : candidate.toString();
}

describe('attachment and upload production store isolation', () => {
  const { makeTempDir } = useTempDirs('leaf-store-guard-');

  it('reserves production file stores for ctx, including when nested commands lose test markers', () => {
    const child = isolateWorkerInstanceEnv(hostStores);
    assert.equal(child.LEAF_UPLOADS_DIR, undefined);
    assert.equal(child.LEAF_ATTACHMENTS_DIR, undefined);
    const ctx = restoreCtxInstanceEnv(child);
    assert.equal(ctx.LEAF_UPLOADS_DIR, hostStores.LEAF_UPLOADS_DIR);
    assert.equal(ctx.LEAF_ATTACHMENTS_DIR, hostStores.LEAF_ATTACHMENTS_DIR);
    assert.deepEqual(scrubLiveLeafEnv(ctx), {});
    for (const dir of ['/var/lib/leaf2/uploads', '/run/leaf.sock', '/var/run/leaf_node/files']) {
      assert.throws(() => assertNotProdResourceInTest(dir, 'data_dir'), blocked);
    }
  });

  it('ignores inherited production stores after only the five original instance variables change', () => {
    const dir = makeTempDir();
    const env = { ...hostStores, ...routes(dir) };
    const dbPath = env.LEAF_STATE_DB;
    assert.equal(resolveUploadDir({ dbPath, env }), path.join(dir, 'uploads'));
    assert.equal(resolveAttachmentsDir({ dbPath, env }), path.join(dir, 'attachments'));
    const config = loadGatewayConfig({ stateDbPath: dbPath }, env);
    assert.equal(config.uploadsDir, path.join(dir, 'uploads'));
    assert.equal(config.attachmentsDir, path.join(dir, 'attachments'));
    assert.equal(config.tracesDir, env.LEAF_TRACES_DIR);
    assert.throws(() => resolveUploadDir({ env }), blocked);
    assert.throws(() => resolveAttachmentsDir({ env }), blocked);
    const prod = hostStores.LEAF_ATTACHMENTS_DIR;
    assert.throws(() => resolveUploadDir({ dbPath, uploadsDir: prod }), blocked);
    assert.throws(() => resolveAttachmentsDir({ dbPath, attachmentsDir: prod }), blocked);
    for (const key of ['uploadsDir', 'attachmentsDir', 'tracesDir']) {
      assert.throws(() => loadGatewayConfig({ stateDbPath: dbPath, [key]: prod }, env), blocked);
    }
  });

  it('distinguishes unrelated ambient stores from scoped custom paths and explicit overrides', (t) => {
    const dir = makeTempDir();
    const other = makeTempDir();
    const dbPath = routes(dir).LEAF_STATE_DB;
    const custom = {
      LEAF_UPLOADS_DIR: path.join(other, 'custom-uploads'),
      LEAF_ATTACHMENTS_DIR: path.join(other, 'custom-attachments'),
    };
    setProcessEnvForTest(t, { ...routes(other), ...custom });
    assert.equal(resolveUploadDir({ dbPath }), path.join(dir, 'uploads'));
    assert.equal(resolveAttachmentsDir({ dbPath }), path.join(dir, 'attachments'));
    Object.assign(process.env, routes(dir));
    assert.equal(resolveUploadDir({ dbPath }), custom.LEAF_UPLOADS_DIR);
    assert.equal(resolveAttachmentsDir({ dbPath }), custom.LEAF_ATTACHMENTS_DIR);
    assert.equal(resolveUploadDir({ dbPath, uploadsDir: dir }), dir);
    assert.equal(resolveAttachmentsDir({ dbPath, attachmentsDir: dir }), dir);
  });

  it('blocks explicit protected roots before startup scans or the first reset move', (t) => {
    const dir = makeTempDir();
    const host = simulatedHost(t, fs.realpathSync(makeTempDir()));
    const db = openKernelDb(path.join(dir, 'state.db'));
    t.after(() => db.close());
    const tx = {
      onCommit() {},
      onRollback() {
        assert.fail('staging already started');
      },
    };
    for (const key of ['attachmentsDir', 'uploadsDir', 'tracesDir']) {
      const dirs = { [key]: host.LEAF_ATTACHMENTS_DIR };
      if (key !== 'tracesDir') assert.throws(() => reconcileHistoryDeleteStaging(db, dirs), blocked);
      assert.throws(() => resetWorkspaceHistory(db, { workspace: db.dbPath, confirm: true, ...dirs }, tx), blocked);
    }
  });

  it('POST /api/workspace/reset clears only this database’s uploads, legacy attachments and traces', async (t) => {
    const dir = fs.realpathSync(makeTempDir());
    const host = fs.realpathSync(makeTempDir());
    const files = ['uploads/images/a.png', 'uploads/files/b.txt', 'attachments/c.txt', 'traces/root.jsonl'];
    for (const file of files) {
      for (const dest of [path.join(dir, file), path.join(host, file.replace(/^uploads/, 'v4/uploads'))]) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, 'original');
      }
    }
    setProcessEnvForTest(t, { ...simulatedHost(t, host), ...routes(dir) });
    const dbPath = process.env.LEAF_STATE_DB;
    assert.equal(resolveUploadDir({ dbPath }), path.join(dir, 'uploads'));
    assert.equal(resolveAttachmentsDir({ dbPath }), path.join(dir, 'attachments'));
    const stack = await startGatewayStack({
      dir,
      gatewayOptions: { uploadsDir: undefined, tracesDir: undefined, requireAuth: false },
    });
    try {
      const response = await fetch(stack.baseUrl + '/api/workspace/reset?confirm=true', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"confirm":true}',
      });
      assert.equal(response.status, 200, await response.text());
      for (const file of files) {
        assert.equal(fs.existsSync(path.join(dir, file)), false, file);
        assert.equal(fs.readFileSync(path.join(host, file.replace(/^uploads/, 'v4/uploads')), 'utf8'), 'original');
      }
    } finally {
      await stack.cleanup();
    }
  });
});

describe('runtime root at the temporary directory boundary', () => {
  const { makeTempDir } = useTempDirs('leaf-runtime-root-');

  function makeRuntime(): string {
    const root = makeTempDir();
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    fs.mkdirSync(path.join(root, 'packages'));
    return root;
  }

  function writeModule(file: string): string {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'export {};\n');
    return pathToFileURL(file).href;
  }

  // Use fallbacks that cannot resolve to the expected root by coincidence.
  for (const [entry, fallback] of [
    ['bin/leaf.mjs', '../../..'],
    ['packages/cli/dist/index.js', '../..'],
    ['packages/_chunks/chunk.js', '../../..'],
    ['sidecar/entry.mjs', '../../..'],
  ]) {
    it(`finds a runtime unpacked directly into TMPDIR from ${entry}`, () => {
      const root = makeRuntime();
      const url = writeModule(path.join(root, entry));
      assert.equal(resolveLeafRuntimeRoot(url, fallback, { TMPDIR: root }), root);
    });
  }

  it('stops at incomplete TMPDIR even if its parent is a runtime', () => {
    const tmp = path.join(makeRuntime(), 'tmp');
    const dir = path.join(tmp, 'packages', '_chunks');
    const url = writeModule(path.join(dir, 'orphan.js'));
    assert.equal(resolveLeafRuntimeRoot(url, '.', { TMPDIR: tmp }), dir);
  });

  it('ignores runtime markers in a shared TMPDIR for an unrelated script on disk', () => {
    const root = makeRuntime();
    const dir = path.join(root, 'work', 'sidecar');
    const url = writeModule(path.join(dir, 'orphan.mjs'));
    assert.equal(resolveLeafRuntimeRoot(url, '.', { TMPDIR: root }), dir);
  });

  it('resolves relative directories before checking the boundary', () => {
    assert.equal(isRuntimeRootWalkBoundary('.', {}), false);
    assert.equal(isRuntimeRootWalkBoundary('.', { TMPDIR: process.cwd() }), true);
    assert.equal(isRuntimeRootWalkBoundary('missing/..', { TMPDIR: process.cwd() }), true);
  });

  it('recognizes extended-length and device UNC share roots with either separator', () => {
    for (const root of [
      '//?/UNC/server/share',
      '//./unc/server/share/',
      '\\\\?\\UNC\\server\\share',
      '\\\\.\\UNC\\server\\share\\',
    ]) {
      assert.equal(isRuntimeRootWalkBoundary(root, {}), true, root);
      // Avoid asking Windows to resolve a nonexistent network share via realpath.
      if (process.platform !== 'win32') {
        assert.equal(isRuntimeRootWalkBoundary(path.win32.join(root, 'child'), {}), false, root);
      }
    }
  });
});

describe('IPC bind avoids production root metadata in isolated instances', () => {
  const { makeTempDir } = useTempDirs('leaf-ipc-bind-');

  it('keeps literal production exclusions while skipping their realpath calls for a temporary target', () => {
    const target = makeTempDir();
    const env = { LEAF_DATA_DIR: target };
    const realpathSync = fs.realpathSync;
    const calls: string[] = [];
    mock.method(fs, 'realpathSync', ((candidate: fs.PathLike) => {
      calls.push(fsPath(candidate));
      return realpathSync(candidate);
    }) as typeof fs.realpathSync);
    try {
      const excluded = buildExcludedSharedDirs(env, path.join(target, 'run'));
      for (const root of BUILT_IN_ROOTS) {
        assert.equal(excluded.has(root), true, root);
        assert.equal(calls.some((candidate) => isBuiltInRoot(candidate)), false, root);
      }
    } finally {
      mock.reset();
    }
  });

  it('resolves a custom temporary LEAF_DATA_DIR symlink alias and preserves its root mode', async () => {
    const target = makeTempDir();
    const realDataDir = path.join(target, 'data');
    const alias = path.join(target, 'data-alias');
    const runDir = path.join(realDataDir, 'run');
    fs.mkdirSync(runDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(realDataDir, 0o751);
    fs.symlinkSync(realDataDir, alias);
    const calls: string[] = [];
    const realpathSync = fs.realpathSync;
    mock.method(fs, 'realpathSync', ((candidate: fs.PathLike) => {
      const value = fsPath(candidate);
      calls.push(value);
      return realpathSync(candidate);
    }) as typeof fs.realpathSync);
    const server = net.createServer();
    const bound = await bindIpcServer(server, {
      address: path.join(runDir, 'kernel.sock'),
      runtimeMode: 'local',
      env: { LEAF_DATA_DIR: alias },
    });
    try {
      assert.equal(fs.statSync(realDataDir).mode & 0o777, 0o751);
      assert.equal(calls.includes(alias), true);
    } finally {
      await bound.close();
      mock.reset();
    }
  });

  it('binds in an env -i child with no production-root realpath calls', () => {
    const target = makeTempDir();
    const moduleUrl = new URL('../src/ipc-bind.ts', import.meta.url).href;
    const childScript = `
      import fs from 'node:fs';
      import net from 'node:net';
      const original = fs.realpathSync;
      const calls = [];
      fs.realpathSync = ((candidate, ...rest) => {
        calls.push(String(candidate));
        return original(candidate, ...rest);
      });
      const { bindIpcServer } = await import(${JSON.stringify(moduleUrl)});
      const address = ${JSON.stringify(path.join(target, 'kernel.sock'))};
      const server = net.createServer();
      const bound = await bindIpcServer(server, { address, runtimeMode: 'local', env: { LEAF_DATA_DIR: ${JSON.stringify(target)} } });
      await bound.close();
      const roots = ['/var/lib/leaf', '/var/lib/leaf-dev'];
      const productionCalls = calls.filter((candidate) => roots.some((root) => candidate === root || candidate.startsWith(root + '/')));
      if (productionCalls.length) throw new Error(JSON.stringify(productionCalls));
      process.stdout.write(JSON.stringify({ productionCalls }));
    `;
    const envArgs = [
      '-i',
      `PATH=${process.env.PATH ?? '/usr/bin:/bin'}`,
      `TMPDIR=${os.tmpdir()}`,
      process.execPath,
      '--input-type=module',
      '-e',
      childScript,
    ];
    let result = spawnSync('env', envArgs, { cwd: process.cwd(), encoding: 'utf8' });
    const straceProbe = spawnSync('strace', ['-V'], { encoding: 'utf8' });
    if (straceProbe.status === 0) {
      const traceFile = path.join(target, 'strace.log');
      const traced = spawnSync('strace', ['-f', '-e', 'trace=%file', '-o', traceFile, 'env', ...envArgs], {
        cwd: process.cwd(),
        encoding: 'utf8',
      });
      if (traced.status === 0) {
        result = traced;
        const trace = fs.readFileSync(traceFile, 'utf8');
        assert.equal(trace.split('\n').some((line) => BUILT_IN_ROOTS.some((root) => line.includes(`"${root}`))), false);
      }
    }
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), { productionCalls: [] });
  });
});
