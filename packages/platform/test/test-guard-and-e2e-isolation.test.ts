import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  findSecretLeakageInText,
  runProbeF,
  verifyGatewayApiContracts,
} from '../../../apps/console/e2e/inspect/probe-f-live-reactivity.ts';
import {
  assertNotProdResource,
  buildIsolatedInspectEnv,
  startEphemeralFullStack,
} from '../../../apps/console/e2e/inspect/seed.ts';
import { ALL_PROBES, parseInspectArgs } from '../../../scripts/e2e-console-inspect.ts';
import {
  isLocalChromiumAvailable,
  launchLocalChromium,
  resolveConsoleDistDirDetailed,
} from '../../../scripts/lib/playwright-resolver.ts';
import { parseVerifyArgs } from '../../../scripts/verify-dev-release.ts';
import { loadCtxEnv } from '../../cli/src/ctx/env.ts';
import { cleanCtxTestEnv } from '../../cli/test/helpers/clean-ctx-env.ts';
import { ExecdClient, ExecdDaemon } from '../../execd/src/index.ts';
import {
  LIVE_LEAF_POLLUTION_ENV_KEYS,
  resolveIpcEndpoint,
  assertNotProdResourceInTest,
  isProdResourcePath,
  isProductionResourcePath,
  scrubLiveLeafEnv,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

async function withMockGatewayServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('test-guard-and-e2e-isolation (@leaf/platform): prod resource guards, env scrubbing, ctx proxy isolation, and e2e inspect probes', () => {
  const { makeTempDir } = useTempDirs('leaf-test-guard-');

  it('scrubLiveLeafEnv strips all live LEAF_* runtime vars and cleanCtxTestEnv delegates cleanly', () => {
    const polluted: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/tmp/home',
      LEAF_CTX_PROXY_SOCK: '/run/leaf-ctx-proxy-2/cp-live.sock',
      LEAF_CTX_PROXY_DIR: '/run/leaf-ctx-proxy-2',
      LEAF_CTX_PROXY_TOKEN: 'tok-live',
      LEAF_EXECD_SOCK: '/run/leaf-execd/execd.sock',
      LEAF_EXECD_AUTH_TOKEN: 'secret-execd',
      LEAF_EXECD_AUTH_TOKEN_FILE: '/etc/leaf/execd.token',
      LEAF_VAULT_HMAC_SECRET: 'secret-vault',
      LEAF_VAULT_HMAC_SECRET_FILE: '/etc/leaf/vault.secret',
      LEAF_CONSOLE_DIST_DIR: '/opt/leaf/current/apps/console-vnext/dist',
      LEAF_KERNEL_SOCK: '/run/leaf/kernel.sock',
      LEAF_STATE_DB: '/var/lib/leaf/v4/state.db',
      LEAF_DATA_DIR: '/var/lib/leaf/v4',
      LEAF_TRACES_DIR: '/var/lib/leaf/v4/traces',
      LEAF_ACTOR_ID: 'agent1',
      MAGPIE_LIVE: '1',
      FEISHU_SECRET: 'f-secret',
    };

    const scrubbed = scrubLiveLeafEnv(polluted, ['LEAF_TEST_FAST_SQLITE'], ['MAGPIE_', 'FEISHU_']);
    for (const key of LIVE_LEAF_POLLUTION_ENV_KEYS) {
      assert.equal(scrubbed[key], undefined, `expected scrubLiveLeafEnv to strip ${key}`);
    }
    assert.equal(scrubbed.MAGPIE_LIVE, undefined);
    assert.equal(scrubbed.FEISHU_SECRET, undefined);
    assert.equal(scrubbed.PATH, '/usr/local/bin:/usr/bin');

    const prevDist = process.env.LEAF_CONSOLE_DIST_DIR;
    const prevProxy = process.env.LEAF_CTX_PROXY_SOCK;
    const prevExecd = process.env.LEAF_EXECD_SOCK;
    const prevVaultFile = process.env.LEAF_VAULT_HMAC_SECRET_FILE;
    process.env.LEAF_CONSOLE_DIST_DIR = '/opt/leaf/current/apps/console-vnext/dist';
    process.env.LEAF_CTX_PROXY_SOCK = '/run/leaf-ctx-proxy-2/cp-live.sock';
    process.env.LEAF_EXECD_SOCK = '/run/leaf-execd/execd.sock';
    process.env.LEAF_VAULT_HMAC_SECRET_FILE = '/etc/leaf/vault.secret';
    try {
      const cleaned = cleanCtxTestEnv({ LEAF_ACTOR_ID: 'test-actor' });
      assert.equal(cleaned.LEAF_CONSOLE_DIST_DIR, undefined);
      assert.equal(cleaned.LEAF_CTX_PROXY_SOCK, undefined);
      assert.equal(cleaned.LEAF_EXECD_SOCK, undefined);
      assert.equal(cleaned.LEAF_VAULT_HMAC_SECRET_FILE, undefined);
      assert.equal(cleaned.LEAF_ACTOR_ID, 'test-actor');
    } finally {
      if (prevDist === undefined) delete process.env.LEAF_CONSOLE_DIST_DIR;
      else process.env.LEAF_CONSOLE_DIST_DIR = prevDist;
      if (prevProxy === undefined) delete process.env.LEAF_CTX_PROXY_SOCK;
      else process.env.LEAF_CTX_PROXY_SOCK = prevProxy;
      if (prevExecd === undefined) delete process.env.LEAF_EXECD_SOCK;
      else process.env.LEAF_EXECD_SOCK = prevExecd;
      if (prevVaultFile === undefined) delete process.env.LEAF_VAULT_HMAC_SECRET_FILE;
      else process.env.LEAF_VAULT_HMAC_SECRET_FILE = prevVaultFile;
    }
  });

  it('assertNotProdResourceInTest blocks /var/lib/leaf, /run/leaf*, /opt/leaf, /etc/leaf across ExecdClient, ExecdDaemon, and seed.ts while allowing /tmp/leaf-cp-<uid>', async () => {
    const tmp = makeTempDir('leaf-guard-');
    const blockedCases: Array<[string, 'db' | 'socket' | 'data_dir' | 'path']> = [
      ['/var/lib/leaf/v4/state.db', 'db'],
      ['/var/lib/leaf-dev/state.db', 'db'],
      ['/run/leaf/kernel.sock', 'socket'],
      ['/run/leaf-execd/execd.sock', 'socket'],
      ['/run/leaf-ctx-proxy-2/cp-abc.sock', 'socket'],
      ['/opt/leaf/current/apps/console-vnext/dist', 'path'],
      ['/opt/leaf/releases/abc123', 'data_dir'],
      ['/etc/leaf/leaf.env', 'data_dir'],
    ];
    for (const [targetPath, kind] of blockedCases) {
      assert.equal(isProdResourcePath(targetPath, kind), true, `expected prod path blocked: ${targetPath}`);
      assert.throws(() => assertNotProdResourceInTest(targetPath, kind), /TEST_PROD_GUARD_BLOCKED/, `expected throw for ${targetPath}`);
    }

    const symOpt = path.join(tmp, 'link-opt');
    fs.symlinkSync('/opt/leaf/current', symOpt);
    assert.throws(() => assertNotProdResourceInTest(path.join(symOpt, 'apps/console/dist'), 'path'), /TEST_PROD_GUARD_BLOCKED/);

    assert.equal(isProdResourcePath('/tmp/leaf-cp-1002/cp-0123456789abcdef0123456789abcdef.sock', 'socket'), false);
    assert.doesNotThrow(() =>
      assertNotProdResourceInTest('/tmp/leaf-cp-1002/cp-0123456789abcdef0123456789abcdef.sock', 'socket'),
    );

    const execdClient = new ExecdClient({ socketPath: '/run/leaf-execd/execd.sock', env: {} });
    await assert.rejects(() => execdClient.connect(), /TEST_PROD_GUARD_BLOCKED/);

    const execdDaemon = new ExecdDaemon({ socketPath: '/run/leaf-execd/execd.sock', env: {} });
    await assert.rejects(() => execdDaemon.start(), /TEST_PROD_GUARD_BLOCKED/);

    assert.throws(() => assertNotProdResource({ tmpDir: '/opt/leaf/current' }), /TEST_PROD_GUARD_BLOCKED|Refusing to touch production path/);
    assert.throws(() => assertNotProdResource({ kernelSockPath: '/run/leaf-execd/execd.sock' }), /TEST_PROD_GUARD_BLOCKED|Refusing to touch production path/);
  });

  it('isProductionResourcePath resolves <symlink>/.. via realpath before lexical collapse', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink traversal resolution test requires POSIX');
      return;
    }
    const dir = makeTempDir('leaf-guard-sym-');
    const symProdSub = path.join(dir, 'link_to_var_lib_leaf_sub');
    fs.symlinkSync('/var/lib/leaf/sub', symProdSub);

    const traversalDb = `${symProdSub}/../state.db`;
    const traversalRoot = `${symProdSub}/..`;
    assert.equal(isProductionResourcePath(traversalDb, 'db'), true, `Expected ${traversalDb} to resolve to /var/lib/leaf/state.db`);
    assert.equal(isProductionResourcePath(traversalRoot, 'data_dir'), true, `Expected ${traversalRoot} to resolve to /var/lib/leaf`);
    assert.throws(
      () => assertNotProdResourceInTest(traversalDb, 'db', { NODE_TEST_CONTEXT: 'child-v8' }),
      /TEST_PROD_GUARD_BLOCKED/,
    );

    const relToProdSub = path.relative(dir, '/var/lib/leaf/sub');
    const relSym = path.join(dir, 'rel_link_to_prod_sub');
    fs.symlinkSync(relToProdSub, relSym);
    assert.equal(isProductionResourcePath(`${relSym}/../state.db`, 'db'), true);

    const benignSub = path.join(dir, 'safe', 'sub');
    fs.mkdirSync(benignSub, { recursive: true });
    const symSafe = path.join(dir, 'link_to_safe_sub');
    fs.symlinkSync(benignSub, symSafe);
    assert.equal(isProductionResourcePath(`${symSafe}/../state.db`, 'db'), false);
  });

  it('resolveConsoleDistDirDetailed and seed.ts ignore inherited LEAF_CONSOLE_DIST_DIR=/opt/leaf/current/... and serve workspace dist', async () => {
    const tmp = makeTempDir('leaf-guard-dist-');
    const workspaceRoot = path.join(tmp, 'workspace');
    const localDist = path.join(workspaceRoot, 'apps', 'console', 'dist');
    const customOverrideDist = path.join(tmp, 'explicit-override-dist');
    fs.mkdirSync(localDist, { recursive: true });
    fs.mkdirSync(customOverrideDist, { recursive: true });
    fs.writeFileSync(path.join(localDist, 'index.html'), '<!doctype html><html><body><script src="/assets/workspace.js"></script></body></html>');
    fs.writeFileSync(path.join(customOverrideDist, 'index.html'), '<!doctype html><html><body><script src="/assets/override.js"></script></body></html>');

    const prodDist = '/opt/leaf/current/apps/console-vnext/dist';

    const res = resolveConsoleDistDirDetailed(workspaceRoot, null, { LEAF_CONSOLE_DIST_DIR: prodDist });
    assert.equal(res.dir, localDist);
    assert.equal(res.source, 'local');
    assert.equal(res.fallbackUsed, false);

    const overrideRes = resolveConsoleDistDirDetailed(workspaceRoot, customOverrideDist, { LEAF_CONSOLE_DIST_DIR: prodDist });
    assert.equal(overrideRes.dir, customOverrideDist);
    assert.equal(overrideRes.source, 'override');

    const isolated = buildIsolatedInspectEnv({
      PATH: process.env.PATH,
      LEAF_CONSOLE_DIST_DIR: prodDist,
      LEAF_CTX_PROXY_SOCK: '/run/leaf-ctx-proxy-2/x.sock',
    });
    assert.equal(isolated.LEAF_CONSOLE_DIST_DIR, undefined);
    assert.equal(isolated.LEAF_CTX_PROXY_SOCK, undefined);

    const prevDist = process.env.LEAF_CONSOLE_DIST_DIR;
    process.env.LEAF_CONSOLE_DIST_DIR = prodDist;
    let stack: Awaited<ReturnType<typeof startEphemeralFullStack>> | null = null;
    try {
      stack = await startEphemeralFullStack({ mode: 'seed', repoRoot: workspaceRoot });
      assert.equal(stack.consoleDistDir, localDist);
      assert.equal(stack.consoleDistDir.startsWith('/opt/leaf/'), false);
      const resp = await fetch(`${stack.baseUrl}/`);
      assert.equal(resp.status, 200);
      assert.match(await resp.text(), /\/assets\/workspace\.js/);
    } finally {
      if (stack) await stack.close();
      if (prevDist === undefined) delete process.env.LEAF_CONSOLE_DIST_DIR;
      else process.env.LEAF_CONSOLE_DIST_DIR = prevDist;
    }
  });

  it('ctx/env.ts prevents inherited runner/host proxy sockets from hijacking ephemeral LEAF_KERNEL_SOCK in tests while keeping production & escape attempts unbypassable', () => {
    const tmp = fs.realpathSync(makeTempDir('leaf-guard-ctx-env-'));
    const tmpSock = path.join(tmp, 'kernel.sock');
    const expected = resolveIpcEndpoint({ explicit: tmpSock, dataDir: tmp, role: 'kernel' }).address;

    const leakedProxies = [
      '/run/leaf-ctx/proxy.sock',
      '/run/leaf-ctx-proxy-2/leaf-ctx-proxy-985232-abcdef0123456789.sock',
      '/run/leaf-dev-ctx-proxy-1/cp-0123456789abcdef0123456789abcdef.sock',
      '/run/leaf-node-ctx-proxy/cp-0123456789abcdef0123456789abcdef.sock',
      '/tmp/leaf-ctx-proxy-1001/leaf-ctx-proxy-123-abcdef0123456789.sock',
      '/tmp/leaf-cp-1001/cp-0123456789abcdef0123456789abcdef.sock',
      '/tmp/leaf-fwd-1002/f-0123456789abcdef01234567.sock',
      '/tmp/leaf-rcp-1002/cp-0123456789abcdef0123456789abcdef.sock',
      '/tmp/rcp-1001/cp-0123456789abcdef0123456789abcdef.sock',
    ];
    for (const leakedProxy of leakedProxies) {
      const ctxEnv = loadCtxEnv(
        {
          NODE_TEST_CONTEXT: '1',
          LEAF_KERNEL_SOCK: tmpSock,
          LEAF_CTX_PROXY_SOCK: leakedProxy,
          LEAF_ACTOR_ID: 'test-actor',
        },
        process.cwd(),
      );
      assert.equal(ctxEnv.socketPath, expected, `ephemeral LEAF_KERNEL_SOCK must not be hijacked by inherited proxy ${leakedProxy}`);
    }

    for (const leakedProxy of leakedProxies) {
      const prodEnv = loadCtxEnv(
        {
          LEAF_KERNEL_SOCK: tmpSock,
          LEAF_CTX_PROXY_SOCK: leakedProxy,
          LEAF_ACTOR_ID: 'worker-1',
        },
        process.cwd(),
      );
      assert.equal(prodEnv.socketPath, leakedProxy, `non-test env MUST NEVER bypass LEAF_CTX_PROXY_SOCK=${leakedProxy}`);
    }

    const sneakySockLink = path.join(tmp, 'sneaky.sock');
    fs.symlinkSync('/opt/example-escape/kernel.sock', sneakySockLink);
    const sneakyDirLink = path.join(tmp, 'sneaky-dir');
    fs.symlinkSync('/opt/example-escape', sneakyDirLink);
    const fwdProxy = '/tmp/leaf-fwd-1002/f-0123456789abcdef01234567.sock';
    assert.equal(
      loadCtxEnv({ NODE_TEST_CONTEXT: '1', LEAF_KERNEL_SOCK: sneakySockLink, LEAF_CTX_PROXY_SOCK: fwdProxy }, process.cwd()).socketPath,
      fwdProxy,
      'symlink socket escaping temp root must NEVER bypass LEAF_CTX_PROXY_SOCK',
    );
    assert.equal(
      loadCtxEnv(
        { NODE_TEST_CONTEXT: '1', LEAF_KERNEL_SOCK: path.join(sneakyDirLink, 'kernel.sock'), LEAF_CTX_PROXY_SOCK: fwdProxy },
        process.cwd(),
      ).socketPath,
      fwdProxy,
      'symlink ancestor dir escaping temp root must NEVER bypass LEAF_CTX_PROXY_SOCK',
    );

    assert.equal(
      loadCtxEnv(
        {
          NODE_TEST_CONTEXT: '1',
          TMPDIR: '/home/victim/.leaf',
          LEAF_KERNEL_SOCK: '/home/victim/.leaf/kernel.sock',
          LEAF_CTX_PROXY_SOCK: fwdProxy,
        },
        process.cwd(),
      ).socketPath,
      fwdProxy,
      'untrusted TMPDIR outside fixed system temp roots must NEVER bypass LEAF_CTX_PROXY_SOCK',
    );

    for (const forbiddenTempTarget of [
      '/tmp/leaf-1001/k-0123456789abcdef.sock',
      '/tmp/leaf-user/k-0123456789abcdef.sock',
      '/tmp/leaf-cp-1001/k-0123456789abcdef.sock',
      '/tmp/leaf-fwd-1002/k-0123456789abcdef.sock',
    ]) {
      assert.equal(
        loadCtxEnv({ NODE_TEST_CONTEXT: '1', LEAF_KERNEL_SOCK: forbiddenTempTarget, LEAF_CTX_PROXY_SOCK: fwdProxy }, process.cwd()).socketPath,
        fwdProxy,
        `real local/desktop or proxy socket dir (${forbiddenTempTarget}) must NEVER bypass LEAF_CTX_PROXY_SOCK`,
      );
    }

    const sandboxProxies = [
      '/run/leaf-ctx-proxy-2/x.sock',
      '/tmp/leaf-cp-1001/cp-0123456789abcdef0123456789abcdef.sock',
      '/tmp/leaf-fwd-1002/f-0123456789abcdef01234567.sock',
      '/tmp/leaf-ctx-proxy-1001/cp-0123456789abcdef0123456789abcdef.sock',
    ];
    for (const proxySock of sandboxProxies) {
      assert.equal(
        loadCtxEnv(
          { NODE_TEST_CONTEXT: '1', LEAF_KERNEL_SOCK: '/run/leaf/kernel.sock', LEAF_CTX_PROXY_SOCK: proxySock, LEAF_ACTOR_ID: 'worker-1' },
          process.cwd(),
        ).socketPath,
        proxySock,
        `sandboxed worker with prod LEAF_KERNEL_SOCK MUST route through ${proxySock}`,
      );
      assert.equal(
        loadCtxEnv(
          { NODE_TEST_CONTEXT: '1', LEAF_STATE_DB: path.join(tmp, 'state.db'), LEAF_CTX_PROXY_SOCK: proxySock, LEAF_ACTOR_ID: 'worker-1' },
          process.cwd(),
        ).socketPath,
        proxySock,
        `sandboxed worker setting LEAF_STATE_DB=/tmp/... MUST NOT bypass ${proxySock}`,
      );
    }
  });

  it('verify-dev-release.ts parseVerifyArgs defaults requireBrowserE2e and enforces mutual exclusivity', () => {
    const tmp = makeTempDir('leaf-guard-verify-');
    const relWithAssets = path.join(tmp, 'rel-with-assets');
    fs.mkdirSync(path.join(relWithAssets, 'apps', 'console', 'dist', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(relWithAssets, 'apps', 'console', 'dist', 'index.html'), '<html><script src="/assets/app.js"></script></html>');

    const relWithoutDist = path.join(tmp, 'rel-no-dist');
    fs.mkdirSync(relWithoutDist, { recursive: true });

    const chromiumAvail = isLocalChromiumAvailable({ repoRoot: relWithAssets, env: {} }).available;
    const defaultOpts = parseVerifyArgs(['--sha', 'a'.repeat(40), '--release-dir', relWithAssets], {});
    assert.equal(defaultOpts.requireBrowserE2e, chromiumAvail);
    assert.equal(defaultOpts.explicitUiE2e, false);
    assert.equal(defaultOpts.noBrowserE2e, false);

    const noBrowserOpts = parseVerifyArgs(['--sha', 'a'.repeat(40), '--release-dir', relWithAssets, '--no-browser-e2e'], {});
    assert.equal(noBrowserOpts.noBrowserE2e, true);
    assert.equal(noBrowserOpts.requireBrowserE2e, false);
    assert.equal(noBrowserOpts.explicitUiE2e, false);

    const explicitUiOpts = parseVerifyArgs(['--sha', 'a'.repeat(40), '--release-dir', relWithoutDist, '--ui-e2e'], {});
    assert.equal(explicitUiOpts.requireBrowserE2e, true);
    assert.equal(explicitUiOpts.explicitUiE2e, true);

    assert.throws(() => parseVerifyArgs(['--sha', 'a'.repeat(40), '--ui-e2e', '--no-browser-e2e'], {}), /Cannot combine --ui-e2e/);
  });

  it('launchLocalChromium isolates HOME/XDG dirs so setpriv UID-drop never hits crashpad SIGTRAP and cleans up on close', async (t) => {
    const chromium = isLocalChromiumAvailable();
    if (!chromium.available) {
      t.skip(`[CAPABILITY_SKIP] Chromium unavailable (${chromium.reason})`);
      return;
    }
    const tmp = makeTempDir('leaf-guard-crashpad-');
    const { browser } = await launchLocalChromium({
      headless: true,
      env: {
        ...process.env,
        TMPDIR: tmp,
        HOME: '/root',
        XDG_CONFIG_HOME: '/root/.config',
        XDG_CACHE_HOME: '/root/.cache',
      },
    });
    const duringEntries = fs.readdirSync(tmp).filter((e) => e.startsWith('leaf-chromium-home-'));
    assert.equal(duringEntries.length, 1, 'must allocate an isolated 0700 HOME inside TMPDIR');
    const page = await browser.newPage();
    await page.setContent('<html><body><h1>ok</h1></body></html>');
    assert.equal(await page.textContent('h1'), 'ok');
    await browser.close();
    const afterEntries = fs.readdirSync(tmp).filter((e) => e.startsWith('leaf-chromium-home-'));
    assert.equal(afterEntries.length, 0, 'must clean up isolated HOME on browser.close()');
  });

  it('playwright-resolver retries isolated HOME cleanup after transient ENOTEMPTY', async () => {
    const tmp = makeTempDir('leaf-guard-enotempty-');
    const fakeModulePath = path.join(tmp, 'fake-playwright.mjs');
    fs.writeFileSync(
      fakeModulePath,
      `export const chromium = {
        async launch() {
          const handlers = new Map();
          return {
            on(ev, fn) { handlers.set(ev, [...(handlers.get(ev) || []), fn]); },
            emit(ev) { for (const fn of handlers.get(ev) || []) fn(); },
            async close() {},
          };
        },
      };\n`,
      'utf8',
    );

    const origRmSync = fs.rmSync;
    let rmCallsForHome = 0;
    let isolatedHomeDir = '';
    try {
      const { browser } = await launchLocalChromium({
        headless: true,
        modulePath: fakeModulePath,
        executablePath: process.execPath,
        env: { ...process.env, TMPDIR: tmp },
      });
      const dirs = fs.readdirSync(tmp).filter((e) => e.startsWith('leaf-chromium-home-'));
      assert.equal(dirs.length, 1);
      isolatedHomeDir = path.join(tmp, dirs[0]!);

      (fs as { rmSync: typeof fs.rmSync }).rmSync = ((target: fs.PathLike, opts?: fs.RmOptions) => {
        if (String(target) === isolatedHomeDir) {
          rmCallsForHome += 1;
          if (rmCallsForHome === 1) {
            const err = new Error('directory not empty') as NodeJS.ErrnoException;
            err.code = 'ENOTEMPTY';
            throw err;
          }
        }
        return origRmSync(target, opts);
      }) as typeof fs.rmSync;

      browser.emit('disconnected');
      assert.equal(rmCallsForHome, 1);
      assert.equal(fs.existsSync(isolatedHomeDir), true, 'dir should still exist after transient ENOTEMPTY');

      await browser.close();
      assert.equal(rmCallsForHome, 2, 'cleanupIsolatedHome must retry on browser.close() after transient ENOTEMPTY');
      assert.equal(fs.existsSync(isolatedHomeDir), false, 'dir must be removed on retry');
    } finally {
      (fs as { rmSync: typeof fs.rmSync }).rmSync = origRmSync;
    }
  });

  it('e2e-console-inspect parses probe subsets A..L and fault-injection args while failing closed on invalid inputs', () => {
    const expectedAll = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'];
    assert.deepEqual([...ALL_PROBES], expectedAll);

    const defaults = parseInspectArgs(['--seed']);
    assert.equal(defaults.mode, 'seed');
    assert.deepEqual([...defaults.probes], expectedAll);

    assert.deepEqual([...parseInspectArgs(['--probes', 'f']).probes], ['F']);
    assert.deepEqual([...parseInspectArgs(['--probes', 'g']).probes], ['G']);
    assert.deepEqual([...parseInspectArgs(['--probes', 'k']).probes], ['K']);
    assert.deepEqual([...parseInspectArgs(['--probes', 'l']).probes], ['L']);

    const subset = parseInspectArgs(['--probes', 'A,B,F,G,K,L', '--json']);
    assert.equal(subset.json, true);
    assert.deepEqual([...subset.probes], ['A', 'B', 'F', 'G', 'K', 'L']);

    assert.throws(() => parseInspectArgs(['--probes', 'M']), /Invalid probe id: M \(expected A\.\.L\)/);
    assert.throws(() => parseInspectArgs(['--probes', '']), /at least one probe id/);

    const opts = parseInspectArgs(['--seed', '--probes', 'A', '--inject-fault', 'console-error', '--json']);
    assert.equal(opts.mode, 'seed');
    assert.deepEqual([...opts.probes], ['A']);
    assert.equal(opts.injectFault, 'console-error');
    assert.equal(opts.json, true);

    assert.equal(parseInspectArgs(['--inject-fault', 'overflow-360']).injectFault, 'overflow-360');
    assert.equal(parseInspectArgs(['--inject-fault', 'bridge-disconnect']).injectFault, 'bridge-disconnect');
    assert.throws(() => parseInspectArgs(['--inject-fault', 'nonexistent']), /Invalid --inject-fault/);
  });

  it('probe-f detects secret leakage, skips live mutation in external mode, and fails closed on API contract violations', async () => {
    const clean = JSON.stringify({
      ok: true,
      gateway: { pid: 123, uptimeSec: 4 },
      authPassphrase: '[REDACTED]',
      editorToken: '***',
    });
    assert.deepEqual(findSecretLeakageInText(clean, ['super-secret-bearer-token-123']), []);
    assert.ok(findSecretLeakageInText('{"token":"ghp_' + '1234567890abcdefghijklmnop"}').includes('github_pat'));
    assert.ok(findSecretLeakageInText('{"key":"sk-proj-' + '1234567890abcdefghijkl"}').includes('api_sk_token'));
    assert.ok(findSecretLeakageInText('{"pem":"-----BEGIN ' + 'PRIVATE KEY-----"}').includes('pem_private_key'));
    assert.ok(findSecretLeakageInText('{"authPassphrase":"plain-text-secret-value"}').includes('unredacted_secret_field'));
    assert.ok(
      findSecretLeakageInText('echoed super-secret-bearer-token-123 here', ['super-secret-bearer-token-123']).includes(
        'explicit_auth_token_echoed',
      ),
    );

    let seenAuthHeader: string | undefined;
    await withMockGatewayServer(
      (req, res) => {
        seenAuthHeader = req.headers.authorization;
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        res.setHeader('content-type', 'application/json');
        if (url.pathname === '/api/search') {
          res.end(JSON.stringify({ hits: [{ kind: 'issue', id: 'I101', title: 'Sample issue' }], next: null, truncated: false }));
          return;
        }
        if (url.pathname === '/api/diagnostics') {
          res.end(JSON.stringify({ ok: true, ts: Date.now(), gateway: { pid: 1, uptimeSec: 1 } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
      },
      async (baseUrl) => {
        const res = await runProbeF({
          browser: null,
          baseUrl,
          mode: 'external',
          authHeaders: { Authorization: 'Bearer test-probe-f-token-012345' },
          seededIssueWithHtml: 'I101',
          seededPlainIssue: 'I103',
          seededTurnTraceMessageId: 'msg-1',
        });
        assert.equal(res.id, 'F');
        assert.equal(res.ok, true, res.failures.join('; '));
        assert.equal(res.skipped, true);
        assert.equal(res.diagnostics.liveMutationSkipped, true);
        assert.equal(seenAuthHeader, 'Bearer test-probe-f-token-012345');
      },
    );

    await withMockGatewayServer(
      (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        res.setHeader('content-type', 'application/json');
        if (url.pathname === '/api/search') {
          res.end(JSON.stringify({ hits: [], next: null, truncated: false }));
          return;
        }
        if (url.pathname === '/api/diagnostics') {
          res.end(JSON.stringify({ ok: true, gateway: { pid: 1 }, authPassphrase: 'leaked-passphrase-value' }));
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      },
      async (baseUrl) => {
        const check = await verifyGatewayApiContracts({
          baseUrl,
          searchQuery: 'E2E_LIVE_SSE_MISSING',
          expectedIssueId: 'I999',
        });
        assert.equal(check.searchMatchedLiveIssue, false);
        assert.ok(check.secretLeaks.includes('unredacted_secret_field'));
        assert.ok(check.failures.some((f) => f.includes('without I999')));
        assert.ok(check.failures.some((f) => f.includes('leaked potential secret')));
      },
    );
  });
});
