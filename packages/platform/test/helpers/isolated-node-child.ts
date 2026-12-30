// Plain Node entry point. All filesystem and IPC operations target the
// caller's temporary fixture. Only realpath classification is simulated.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { mock } from 'node:test';
import { startKernel, openKernelDb, KernelClient, loadKernelConfig } from '../../../kernel/src/index.ts';
import { openReadOnlyDb } from '../../../store/src/index.ts';
import { BoundaryClient } from '../../../runner/src/boundary-client.ts';
import { startLeafStack } from '../../../cli/src/up.ts';
import { createSandboxDriver } from '../../../execd/src/sandbox/driver.ts';
import { assertRuntimeResource, resolveIpcEndpoint } from '../../../platform/src/index.ts';
import { cloneStateDbSafely } from '../../../../apps/console/e2e/inspect/seed.ts';
import { cloneStateDbOnline, udsRpc } from '../../../../scripts/verify-dev-release.ts';

const host = path.join(process.argv[2], 'host');
const db = path.join(host, 'state.db');
assert.equal(process.env.LEAF_STATE_DB, db);
assert.equal(process.env.LEAF_DATA_DIR, host);
const local = path.join(path.dirname(host), 'local');
const localDb = path.join(local, 'state.db');
const hostSocket = path.join(host, 'kernel.sock');
const localSocket = path.join(local, 'kernel.sock');
assert.equal(process.env.NODE_TEST_CONTEXT, undefined);
// A worker with only a capability proxy derives a second IPC address.
const inherited = { ...process.env, LEAF_KERNEL_SOCK: undefined, LEAF_CTX_PROXY_SOCK: path.join(local, 'proxy.sock') };
assert.equal(loadKernelConfig({}, inherited).socketPath, resolveIpcEndpoint({ dataDir: host, role: 'kernel' }).address);
const real = fs.realpathSync;
mock.method(fs, 'realpathSync', (p: string) => p === host ? '/var/lib/leaf-prod-guard-fixture' : real(p));
const blocked = /LEAF_PROD_GUARD_BLOCKED/;
await assert.rejects(startKernel({}, inherited), blocked);
await assert.rejects(startKernel({ socketPath: localSocket }), blocked);
await assert.rejects(startKernel({ stateDbPath: localDb, socketPath: hostSocket }), blocked);
assert.equal(fs.existsSync(localDb), false);
await assert.rejects(startLeafStack({ processModel: 'multi' }), blocked);
assert.throws(() => openKernelDb(db), blocked);
assert.throws(() => openReadOnlyDb(db), blocked);
await assert.rejects(new KernelClient(hostSocket).connect(), blocked);
await assert.rejects(new BoundaryClient(hostSocket).connect(), blocked);
await assert.rejects(cloneStateDbSafely(db, localDb, local), blocked);
await assert.rejects(cloneStateDbOnline(db, localDb, { allowFreshDb: true }), blocked);
await assert.rejects(udsRpc(hostSocket, {}), blocked);
assert.equal(fs.existsSync(localDb), false);
// POSIX names ending in spaces are distinct. The unspaced names do
// not exist. Even an accidental dial here only reaches our local listener.
const listener = net.createServer(sock => sock.destroy());
await new Promise<void>(resolve => listener.listen(hostSocket, resolve));
try {
  const aliasDb = path.join(local, 'db-link ');
  const aliasSock = path.join(local, 'sock-link ');
  fs.symlinkSync(db, aliasDb);
  fs.symlinkSync(hostSocket, aliasSock);
  for (const marker of [null, 'NODE_TEST_CONTEXT', 'VITEST']) {
    if (marker) process.env[marker] = 'true';
    const expected = marker ? /TEST_PROD_GUARD_BLOCKED/ : blocked;
    assert.throws(() => openKernelDb(aliasDb), expected);
    assert.throws(() => openReadOnlyDb(aliasDb), expected);
    await assert.rejects(new KernelClient(aliasSock).connect(), expected);
    await assert.rejects(new BoundaryClient(aliasSock).connect(), expected);
    if (marker) delete process.env[marker];
  }
} finally {
  listener.close();
}
const driver = createSandboxDriver({ mode: 'lightweight', env: { PATH: process.env.PATH } });
const shell = await driver.exec({
  command: 'echo "$LEAF_STATE_DB|$LEAF_DATA_DIR|$LEAF_KERNEL_SOCK|$LEAF_CTX_STATE_DB"',
  cwd: local, policy: { worktreeRoot: local, writeScope: ['.'] },
  env: { LEAF_DATA_DIR: host, LEAF_STATE_DB: db, LEAF_KERNEL_SOCK: hostSocket },
});
assert.equal(shell.stdout.trim(), '|||' + db);
const kernel = await startKernel({ stateDbPath: localDb, socketPath: localSocket, disableTimers: true });
await kernel.stop();
assert.equal(fs.readFileSync(db, 'utf8'), 'untouched');
// Check the two deployment layouts without starting an installed process.
let root = '/opt/leaf/releases/abc1234';
let entry = '/packages/kernel/src/index.ts';
mock.method(fs, 'realpathSync', (p: string) => root + (p === process.argv[1] ? entry : '/packages/platform/src/test-guard.ts'));
for (entry of ['/packages/kernel/src/index.ts', '/packages/gateway/src/index.ts', '/packages/execd/src/daemon.ts',
  '/packages/cli/src/runner-daemon.ts', '/packages/cli/bin/leaf.mjs', '/packages/cli/src/leaf.ts']) {
  assertRuntimeResource('/var/lib/leaf-prod-guard-fixture/test', 'db', 'server');
  assertRuntimeResource('/run/leaf-prod-guard-fixture/test', 'socket', 'client');
}
delete process.env.INVOCATION_ID;
assert.throws(() => assertRuntimeResource('/var/lib/leaf-prod-guard-fixture/test', 'db', 'server'), blocked);
for (entry of ['/packages/cli/bin/ctx.mjs', '/packages/cli/dist/ctx-bundle/index.js', '/packages/cli/src/ctx/index.ts',
  '/scripts/release-handshake.ts', '/scripts/verify-dev-release.ts', '/packages/cli/src/leaf.ts']) {
  process.argv[2] = 'ctx';
  assertRuntimeResource('/run/leaf-prod-guard-fixture/test', 'socket', 'client');
  assert.throws(() => assertRuntimeResource('/var/lib/leaf-prod-guard-fixture/test', 'db', 'server'), blocked);
}
process.argv[2] = 'up';
assert.throws(() => assertRuntimeResource('/run/leaf-prod-guard-fixture/test', 'socket', 'client'), blocked);
root = '/tmp/checkout';
entry = '/packages/cli/bin/ctx.mjs';
const proxy = '/run/leaf-ctx-proxy-1/cp-' + 'a'.repeat(32) + '.sock';
process.env.LEAF_CTX_PROXY_SOCK = proxy;
const installedRealpath = fs.realpathSync;
let proxyTarget = proxy;
mock.method(fs, 'realpathSync', (p: string) => p === proxy ? proxyTarget : installedRealpath(p));
assertRuntimeResource(proxy, 'socket', 'client');
proxyTarget = '/run/leaf-prod-guard-fixture/kernel.sock';
assert.throws(() => assertRuntimeResource(proxy, 'socket', 'client'), blocked);
assert.throws(() => assertRuntimeResource(proxyTarget, 'socket', 'client'), blocked);
assert.throws(() => assertRuntimeResource('/var/lib/leaf-prod-guard-fixture/test', 'db', 'client'), blocked);
root = '/app';
delete process.env.LEAF_CONTAINER_ISOLATED;
assertRuntimeResource('/var/lib/leaf-prod-guard-fixture/test', 'db', 'client');
assert.throws(() => assertRuntimeResource('/var/lib/leaf-prod-guard-fixture/test', 'db', 'server'), blocked);
process.env.LEAF_CONTAINER_ISOLATED = '1';
assertRuntimeResource('/var/lib/leaf-prod-guard-fixture/test', 'db', 'server');
process.env.NODE_TEST_CONTEXT = 'child-v8';
assert.throws(() => assertRuntimeResource('/var/lib/leaf-prod-guard-fixture/test', 'db', 'server'), /TEST_PROD_GUARD_BLOCKED/);
