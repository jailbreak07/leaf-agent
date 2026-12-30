import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadCtxEnv } from '../../cli/src/ctx/env.ts';
import { loadKernelConfig } from '../../kernel/src/index.ts';
import {
  assertRuntimeResource, isolateWorkerInstanceEnv, restoreCtxInstanceEnv, scrubLiveLeafEnv,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('production instance isolation', () => {
  const { makeTempDir } = useTempDirs('leaf-prod-iso-');

  it('only ctx recovers controller routes, with the capability proxy still authoritative', () => {
    const dir = fs.realpathSync(makeTempDir());
    const routes = {
      LEAF_STATE_DB: '/var/lib/leaf/cutover/current/state.db',
      LEAF_DATA_DIR: '/var/lib/leaf',
      LEAF_TRACES_DIR: '/var/lib/leaf/traces',
      LEAF_KERNEL_SOCK: '/run/leaf/kernel.sock',
    };
    const proxy = path.join(dir, 'proxy.sock');
    const child = isolateWorkerInstanceEnv({
      ...routes, LEAF_CTX_PROXY_SOCK: proxy, LEAF_ACTOR_ID: 'worker',
      INVOCATION_ID: 'a'.repeat(32), LEAF_ALLOW_PROD_DB_IN_TEST: '1',
    });
    for (const key of [...Object.keys(routes), 'INVOCATION_ID', 'LEAF_ALLOW_PROD_DB_IN_TEST', 'LEAF_CTX_KERNEL_SOCK']) {
      assert.equal(child[key], undefined, key);
    }
    assert.deepEqual(scrubLiveLeafEnv(child), {});
    const ctx = loadCtxEnv(child);
    assert.equal(ctx.actorId, 'worker');
    assert.equal(ctx.socketPath, proxy);
    assert.equal(ctx.stateDbPath, routes.LEAF_STATE_DB);
    assert.equal(ctx.tracesDir, routes.LEAF_TRACES_DIR);
    assert.equal(restoreCtxInstanceEnv(isolateWorkerInstanceEnv(routes)).LEAF_KERNEL_SOCK, routes.LEAF_KERNEL_SOCK);
    const config = loadKernelConfig({}, child);
    assert.notEqual(config.stateDbPath, routes.LEAF_STATE_DB);
    assert.notEqual(config.socketPath, routes.LEAF_KERNEL_SOCK);
  });

  it('rejects a SQLite URI even with encoded separators and a query string', () => {
    assert.throws(() => assertRuntimeResource('file:///var/lib%2Fleaf/v4/state.db?mode=ro', 'db', 'client'),
      /TEST_PROD_GUARD_BLOCKED/);
  });

  it(
    'keeps a plain node child off a protected DB even with a different free socket',
    { skip: process.platform !== 'linux' && '[PLATFORM_ONLY] requires Linux production instance isolation' },
    () => {
    const dir = fs.realpathSync(makeTempDir());
    const host = path.join(dir, 'host');
    const local = path.join(dir, 'local');
    fs.mkdirSync(host);
    fs.mkdirSync(local);
    const db = path.join(host, 'state.db');
    fs.writeFileSync(db, 'untouched');
    const script = path.join(import.meta.dirname, 'helpers/isolated-node-child.ts');
    const env = scrubLiveLeafEnv(process.env);
    delete env.NODE_TEST_CONTEXT;
    delete env.VITEST;
    execFileSync(process.execPath, ['--conditions=@leaf/source', script, dir], {
      cwd: dir, timeout: 20_000, stdio: 'pipe',
      env: {
        ...env, LEAF_STATE_DB: db, LEAF_DATA_DIR: host, LEAF_TRACES_DIR: path.join(local, 'traces'),
        LEAF_KERNEL_SOCK: path.join(local, 'kernel.sock'), LEAF_KERNEL_SOCKET: path.join(local, 'kernel.sock'),
        INVOCATION_ID: 'a'.repeat(32), LEAF_MODE: 'server', LEAF_CONTAINER_ISOLATED: '1', LEAF_ALLOW_PROD_DB_IN_TEST: '1',
      },
    });
  });
});
