import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  LOOPBACK_NO_PROXY_ENTRIES,
  SsrfBlockedError,
  applyGlobalFetchProxyFromEnv,
  createPinnedFetch,
  fetchWithSsrfGuard,
  findBlockedProbeAddressReason,
  findBlockedProviderAddressReason,
  findBlockedPublicAddressReason,
  mergeLoopbackNoProxy,
  normalizeProxyUrl,
  readProxyEnvConfig,
  resetGlobalFetchProxyStateForTests,
  shouldProxyUrl,
  syncProxyEnvToTarget,
  type UndiciProxyModule,
} from '../src/index.ts';

function listenEphemeral(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('Node 24 fetch proxy hot-reload helper (EnvHttpProxyAgent + loopback NO_PROXY)', () => {
  it('mergeLoopbackNoProxy always guarantees 127.0.0.1, localhost, and ::1 while preserving custom entries', () => {
    assert.deepEqual(LOOPBACK_NO_PROXY_ENTRIES, ['127.0.0.1', 'localhost', '::1']);
    assert.equal(mergeLoopbackNoProxy(undefined), '127.0.0.1,localhost,::1');
    assert.equal(mergeLoopbackNoProxy(''), '127.0.0.1,localhost,::1');
    assert.equal(
      mergeLoopbackNoProxy('corp.internal, .example.local'),
      'corp.internal,.example.local,127.0.0.1,localhost,::1',
    );
    // Deduplicates case-insensitively and treats [::1] as satisfying ::1
    assert.equal(
      mergeLoopbackNoProxy('LOCALHOST, [::1], corp.internal, 127.0.0.1'),
      'LOCALHOST,[::1],corp.internal,127.0.0.1',
    );
    // Port-scoped loopback exclusions must not suppress wildcard-port loopback guarantees
    assert.equal(
      mergeLoopbackNoProxy('127.0.0.1:8080,[::1]:11434'),
      '127.0.0.1:8080,[::1]:11434,127.0.0.1,localhost,::1',
    );
  });

  it('readProxyEnvConfig normalizes proxy URLs, handles POSIX/Windows casing, and ignores invalid URLs', () => {
    assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
    assert.equal(normalizeProxyUrl('https://proxy.corp:8443'), 'https://proxy.corp:8443');
    assert.equal(normalizeProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
    assert.equal(normalizeProxyUrl('ftp://unsupported:21'), undefined);
    assert.equal(normalizeProxyUrl('http://[::1'), undefined);

    // Lowercase takes precedence over uppercase on POSIX; empty lowercase falls back to uppercase
    const posixCfg = readProxyEnvConfig(
      {
        http_proxy: 'http://lower:7890',
        HTTP_PROXY: 'http://upper:7890',
        https_proxy: '   ',
        HTTPS_PROXY: 'proxy.corp:8443',
        no_proxy: 'a.internal',
        NO_PROXY: 'b.internal',
      },
      'linux',
    );
    assert.equal(posixCfg.hasProxy, true);
    assert.equal(posixCfg.httpProxy, 'http://lower:7890');
    assert.equal(posixCfg.httpsProxy, 'http://proxy.corp:8443');
    assert.equal(posixCfg.noProxy, 'a.internal,b.internal,127.0.0.1,localhost,::1');

    // Windows case-insensitive keys
    const winCfg = readProxyEnvConfig(
      {
        Http_Proxy: 'http://win-proxy:8080',
        No_Proxy: 'intranet.local',
      },
      'win32',
    );
    assert.equal(winCfg.hasProxy, true);
    assert.equal(winCfg.httpProxy, 'http://win-proxy:8080');
    assert.equal(winCfg.httpsProxy, undefined);
    assert.equal(winCfg.noProxy, 'intranet.local,127.0.0.1,localhost,::1');

    // Invalid proxy URLs degrade to hasProxy: false without throwing
    const invalidCfg = readProxyEnvConfig({ HTTP_PROXY: 'invalid:::url' }, 'linux');
    assert.equal(invalidCfg.hasProxy, false);
    assert.equal(invalidCfg.httpProxy, undefined);
    assert.equal(invalidCfg.noProxy, '127.0.0.1,localhost,::1');
  });

  it('pinned fetch honors environment proxies before global dispatcher initialization', async t => {
    resetGlobalFetchProxyStateForTests();
    const proxy = http.createServer((req, res) => res.end(req.url));
    const port = await listenEphemeral(proxy);
    const previous = new Map<string, string | undefined>(
      ['http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_OPTIONS']
        .map((key) => [key, process.env[key]]),
    );
    t.after(async () => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await closeServer(proxy);
    });
    process.env.http_proxy = `http://127.0.0.1:${port}`;
    process.env.NO_PROXY = '';
    process.env.no_proxy = '';
    delete process.env.NODE_USE_ENV_PROXY;
    delete process.env.NODE_OPTIONS;
    const host = 'model.invalid';
    await using pinned = await createPinnedFetch({ host, addresses: [{ address: '127.0.0.1', family: 4 }] });
    const url = `http://${host}:${port}/models`;
    assert.equal(await (await pinned.fetchFn(url)).text(), url);
  });

  it('hot-updates real Node 24 globalThis.fetch via EnvHttpProxyAgent, bypasses loopback, and restores Agent when cleared', async (t) => {
    resetGlobalFetchProxyStateForTests();
    const proxy1Hits: string[] = [];
    const proxy2Hits: string[] = [];
    const directHits: string[] = [];

    const proxy1 = http.createServer((req, res) => {
      proxy1Hits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('from-proxy-1');
    });
    const proxy2 = http.createServer((req, res) => {
      proxy2Hits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('from-proxy-2');
    });
    const directServer = http.createServer((req, res) => {
      directHits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('from-direct');
    });

    const [p1Port, p2Port, dPort] = await Promise.all([
      listenEphemeral(proxy1),
      listenEphemeral(proxy2),
      listenEphemeral(directServer),
    ]);
    t.after(async () => {
      await applyGlobalFetchProxyFromEnv({}, { force: true, syncProcessEnv: false });
      resetGlobalFetchProxyStateForTests();
      await Promise.all([closeServer(proxy1), closeServer(proxy2), closeServer(directServer)]);
    });

    const targetEnv: NodeJS.ProcessEnv = { HOME: '/tmp/test' };

    // 1. Activate proxy #1 (without any NO_PROXY in source env)
    const res1 = await applyGlobalFetchProxyFromEnv(
      { HTTP_PROXY: `http://127.0.0.1:${p1Port}` },
      { syncProcessEnv: true, targetEnv, platform: 'linux' },
    );
    assert.equal(res1.applied, true);
    assert.equal(res1.mode, 'proxy');
    assert.equal(targetEnv.HTTP_PROXY, `http://127.0.0.1:${p1Port}`);
    assert.equal(targetEnv.http_proxy, `http://127.0.0.1:${p1Port}`);
    assert.equal(targetEnv.NO_PROXY, '127.0.0.1,localhost,::1');
    assert.equal(targetEnv.no_proxy, '127.0.0.1,localhost,::1');

    // External host routes through proxy #1
    const rExt1 = await fetch('http://example.invalid/api/v1/ping');
    assert.equal(await rExt1.text(), 'from-proxy-1');
    assert.deepEqual(proxy1Hits, ['http://example.invalid/api/v1/ping']);

    // Loopback targets (127.0.0.1 and localhost) MUST bypass proxy #1 and hit direct server
    const rLoop1 = await fetch(`http://127.0.0.1:${dPort}/healthz`);
    assert.equal(await rLoop1.text(), 'from-direct');
    const rLoop2 = await fetch(`http://localhost:${dPort}/ollama`);
    assert.equal(await rLoop2.text(), 'from-direct');
    assert.deepEqual(directHits, ['/healthz', '/ollama']);
    assert.equal(proxy1Hits.length, 1);

    // 2. Repeating identical config is a no-op
    const resSame = await applyGlobalFetchProxyFromEnv(
      { HTTP_PROXY: `http://127.0.0.1:${p1Port}` },
      { syncProcessEnv: true, targetEnv, platform: 'linux' },
    );
    assert.equal(resSame.applied, false);
    assert.equal(resSame.mode, 'unchanged');

    // 3. Hot-swap to proxy #2 with custom NO_PROXY
    const res2 = await applyGlobalFetchProxyFromEnv(
      { HTTP_PROXY: `http://127.0.0.1:${p2Port}`, NO_PROXY: 'corp.internal' },
      { syncProcessEnv: true, targetEnv, platform: 'linux' },
    );
    assert.equal(res2.applied, true);
    assert.equal(res2.mode, 'proxy');
    assert.equal(targetEnv.NO_PROXY, 'corp.internal,127.0.0.1,localhost,::1');
    const rExt2 = await fetch('http://example.invalid/api/v2/models');
    assert.equal(await rExt2.text(), 'from-proxy-2');
    assert.deepEqual(proxy2Hits, ['http://example.invalid/api/v2/models']);

    // Per-probe dispatchers pin direct NO_PROXY destinations while retaining proxy routing.
    const addresses = [{ address: '127.0.0.1', family: 4 }];
    await using direct = await createPinnedFetch({ host: 'model.corp.internal', addresses });
    const local = await direct.fetchFn(`http://model.corp.internal:${dPort}/models`);
    assert.equal(await local.text(), 'from-direct');
    await using proxied = await createPinnedFetch({ host: 'example.invalid', addresses });
    const remote = await proxied.fetchFn(`http://example.invalid:${dPort}/models`);
    assert.equal(await remote.text(), 'from-proxy-2');
    assert.deepEqual(directHits, ['/healthz', '/ollama', '/models']);

    // 4. Clearing proxy env restores plain Agent and removes synced proxy vars from targetEnv
    const resClear = await applyGlobalFetchProxyFromEnv(
      {},
      { syncProcessEnv: true, targetEnv, platform: 'linux' },
    );
    assert.equal(resClear.applied, true);
    assert.equal(resClear.mode, 'direct');
    assert.equal(targetEnv.HTTP_PROXY, undefined);
    assert.equal(targetEnv.http_proxy, undefined);
    // Direct loopback fetch still works cleanly after restoring plain Agent
    const rLoop3 = await fetch(`http://127.0.0.1:${dPort}/after-clear`);
    assert.equal(await rLoop3.text(), 'from-direct');
  });

  it('degrades safely when undici is unavailable and ignores stale concurrent loads', async (t) => {
    resetGlobalFetchProxyStateForTests();
    t.after(() => resetGlobalFetchProxyStateForTests());

    const unavailable = await applyGlobalFetchProxyFromEnv(
      { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      { syncProcessEnv: false, loadUndici: async () => null },
    );
    assert.equal(unavailable.applied, false);
    assert.equal(unavailable.mode, 'unavailable');

    const throwing = await applyGlobalFetchProxyFromEnv(
      { HTTPS_PROXY: 'http://127.0.0.1:7890' },
      {
        syncProcessEnv: false,
        loadUndici: async () => {
          throw new Error('Cannot find package undici');
        },
      },
    );
    assert.equal(throwing.applied, false);
    assert.equal(throwing.mode, 'unavailable');

    // Out-of-order concurrent hot-reload: slow earlier call must not clobber newer call
    const appliedDispatchers: Array<{ kind: string; opts?: unknown }> = [];
    const fakeUndici: UndiciProxyModule = {
      Agent: class FakeAgent {
        readonly kind = 'agent';
      },
      EnvHttpProxyAgent: class FakeEnvProxy {
        readonly kind = 'env-proxy';
        readonly opts: unknown;
        constructor(opts?: unknown) {
          this.opts = opts;
        }
      },
      setGlobalDispatcher: (d: unknown) => {
        appliedDispatchers.push(d as { kind: string; opts?: unknown });
      },
    };
    const slowGate = Promise.withResolvers<UndiciProxyModule | null>();
    const first = applyGlobalFetchProxyFromEnv(
      { HTTP_PROXY: 'http://stale-proxy:7890' },
      { syncProcessEnv: false, loadUndici: () => slowGate.promise },
    );
    const second = await applyGlobalFetchProxyFromEnv(
      { HTTP_PROXY: 'http://fresh-proxy:7891' },
      { syncProcessEnv: false, loadUndici: async () => fakeUndici },
    );
    assert.equal(second.applied, true);
    assert.equal(appliedDispatchers.length, 1);

    slowGate.resolve(fakeUndici);
    const firstRes = await first;
    assert.equal(firstRes.applied, false);
    assert.equal(firstRes.mode, 'unchanged');
    assert.equal(appliedDispatchers.length, 1);
    assert.deepEqual(appliedDispatchers[0]?.opts, {
      httpProxy: 'http://fresh-proxy:7891',
      httpsProxy: '',
      noProxy: '127.0.0.1,localhost,::1',
    });

    // Windows sync cleans mixed-case variants to canonical uppercase keys
    const winTarget: NodeJS.ProcessEnv = { Http_Proxy: 'http://old:1', No_Proxy: 'corp' };
    syncProxyEnvToTarget(
      winTarget,
      readProxyEnvConfig({ HTTP_PROXY: 'http://new:2', NO_PROXY: 'corp' }, 'win32'),
      'win32',
    );
    assert.equal('Http_Proxy' in winTarget, false);
    assert.equal('No_Proxy' in winTarget, false);
    assert.equal(winTarget.HTTP_PROXY, 'http://new:2');
    assert.equal(winTarget.NO_PROXY, 'corp,127.0.0.1,localhost,::1');
  });

  it('shouldProxyUrl matches EnvHttpProxyAgent routing and createPinnedFetch honors opts.env when pin is omitted', async (t) => {
    resetGlobalFetchProxyStateForTests();
    const proxyHits: string[] = [];
    const proxy = http.createServer((req, res) => {
      proxyHits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'proxied-model' }] }));
    });
    const proxyPort = await listenEphemeral(proxy);
    t.after(async () => {
      resetGlobalFetchProxyStateForTests();
      await closeServer(proxy);
    });

    const httpsOnlyEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: 'corp.internal,*.bypass.test' };
    assert.equal(shouldProxyUrl('https://api.openai.com/v1', httpsOnlyEnv), true);
    assert.equal(shouldProxyUrl('http://api.openai.com/v1', httpsOnlyEnv), false);
    assert.equal(shouldProxyUrl('https://corp.internal/v1', httpsOnlyEnv), false);
    assert.equal(shouldProxyUrl('https://llm.corp.internal/v1', httpsOnlyEnv), false);
    assert.equal(shouldProxyUrl('https://sub.bypass.test/v1', httpsOnlyEnv), false);
    assert.equal(shouldProxyUrl('https://bypass.test/v1', httpsOnlyEnv), true);
    assert.equal(shouldProxyUrl('https://127.0.0.1:11434/v1', httpsOnlyEnv), false);
    assert.equal(shouldProxyUrl('https://localhost:11434/v1', httpsOnlyEnv), false);
    assert.equal(shouldProxyUrl('https://[::1]:11434/v1', httpsOnlyEnv), false);

    // HTTP_PROXY acts as fallback for https: requests (matching undici EnvHttpProxyAgent)
    const httpProxyEnv = { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` };
    assert.equal(shouldProxyUrl('http://model.invalid/v1', httpProxyEnv), true);
    assert.equal(shouldProxyUrl('https://model.invalid/v1', httpProxyEnv), true);
    assert.equal(shouldProxyUrl('http://model.invalid/v1', { ...httpProxyEnv, NO_PROXY: '*' }), false);
    assert.equal(shouldProxyUrl('https://api.openai.com/v1', {}), false);

    // Unpinned fetch with opts.env routes through proxy even without global dispatcher init
    await using transport = await createPinnedFetch(undefined, globalThis.fetch, { env: httpProxyEnv });
    const res = await transport.fetchFn('http://nxdomain.invalid/v1/models');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { data: [{ id: 'proxied-model' }] });
    assert.deepEqual(proxyHits, ['http://nxdomain.invalid/v1/models']);
  });

  it('SSRF address policy distinguishes untrusted probes from explicit provider endpoints while preserving metadata guards', () => {
    // High-risk SSRF baseline MUST remain blocked across both policies
    for (const addr of [
      '169.254.169.254',
      '169.254.170.2',
      '100.100.100.200',
      '0.0.0.0',
      '0.1.2.3',
      '::',
      'fe80::1',
      'fd00:ec2::254',
      'metadata.google.internal',
      'metadata.azure.internal',
      'metadata.aliyuncs.com',
      '::ffff:169.254.169.254',
      '::ffff:100.100.100.200',
      '::ffff:0.0.0.0',
      '64:ff9b::169.254.169.254',
      '64:ff9b::100.100.100.200',
      '2002:a9fe:a9fe::1',
    ]) {
      assert.ok(findBlockedProbeAddressReason(addr), `probe should block ${addr}`);
      assert.ok(findBlockedProviderAddressReason(addr), `provider should block ${addr}`);
    }

    // TUN Fake-IP (198.18.0.0/15) is permitted so Clash/Mihomo/Surge/Sing-box TUN works
    for (const fakeIp of ['198.18.0.1', '198.18.0.42', '198.19.255.254']) {
      assert.equal(findBlockedProbeAddressReason(fakeIp), null, `probe should allow TUN Fake-IP ${fakeIp}`);
      assert.equal(findBlockedProviderAddressReason(fakeIp), null, `provider should allow TUN Fake-IP ${fakeIp}`);
    }

    // LAN RFC1918, Tailscale CGNAT (except Alibaba metadata), and IPv6 ULA (except AWS EC2 metadata):
    // blocked by strict untrusted probe policy, allowed for explicit user-configured provider endpoints.
    for (const lanOrOverlay of [
      '10.0.0.5',
      '172.16.3.1',
      '192.168.1.100',
      '100.64.0.1',
      '100.100.1.2',
      '100.127.255.254',
      'fc00::1',
      'fd12::1',
      'fd7a:115c:a1e0::1',
    ]) {
      assert.ok(findBlockedProbeAddressReason(lanOrOverlay), `strict probe should still block ${lanOrOverlay}`);
      assert.equal(findBlockedProviderAddressReason(lanOrOverlay), null, `provider endpoint should allow ${lanOrOverlay}`);
    }
  });

  it('readProxyEnvConfig supports ALL_PROXY/all_proxy fallback and emits deduped credential-free warnings for socks5h://', async (t) => {
    resetGlobalFetchProxyStateForTests();
    t.after(async () => {
      await applyGlobalFetchProxyFromEnv({}, { force: true, syncProcessEnv: false });
      resetGlobalFetchProxyStateForTests();
    });

    // 1. ALL_PROXY populates both httpProxy and httpsProxy when HTTP_PROXY / HTTPS_PROXY are unset
    const allCfg = readProxyEnvConfig({ ALL_PROXY: 'http://127.0.0.1:7890' }, 'linux');
    assert.equal(allCfg.hasProxy, true);
    assert.equal(allCfg.httpProxy, 'http://127.0.0.1:7890');
    assert.equal(allCfg.httpsProxy, 'http://127.0.0.1:7890');
    assert.equal(allCfg.warnings, undefined);
    assert.equal(shouldProxyUrl('https://gateway.example.invalid/ws/node', { ALL_PROXY: 'http://127.0.0.1:7890' }), true);
    assert.equal(shouldProxyUrl('http://gateway.example.invalid/ws/node', { ALL_PROXY: 'http://127.0.0.1:7890' }), true);
    assert.equal(shouldProxyUrl('http://127.0.0.1:3140/healthz', { ALL_PROXY: 'http://127.0.0.1:7890' }), false);

    // Lowercase `all_proxy` wins over `ALL_PROXY` on POSIX, while explicit `HTTP_PROXY` overrides `ALL_PROXY` for its slot
    const mixedCfg = readProxyEnvConfig(
      {
        HTTP_PROXY: 'http://http-only.example.invalid:8080',
        all_proxy: 'socks5://127.0.0.1:1080',
        ALL_PROXY: 'http://ignored-upper.example.invalid:9999',
      },
      'linux',
    );
    assert.equal(mixedCfg.httpProxy, 'http://http-only.example.invalid:8080');
    assert.equal(mixedCfg.httpsProxy, 'socks5://127.0.0.1:1080');
    assert.equal(mixedCfg.warnings, undefined);

    // Windows case-insensitive All_Proxy lookup
    const winAllCfg = readProxyEnvConfig({ All_Proxy: '127.0.0.1:7899' }, 'win32');
    assert.equal(winAllCfg.httpProxy, 'http://127.0.0.1:7899');
    assert.equal(winAllCfg.httpsProxy, 'http://127.0.0.1:7899');

    // 2. Unsupported `socks5h://` emits explicit, deduped, credential-stripped warning instead of silent fallback
    const socks5hEnv = { ALL_PROXY: 'socks5h://corp-user:TopSecretPass99@127.0.0.1:7890' };
    const socks5hCfg = readProxyEnvConfig(socks5hEnv, 'linux');
    assert.equal(socks5hCfg.hasProxy, false);
    assert.equal(socks5hCfg.warnings?.length, 1);
    assert.match(socks5hCfg.warnings![0]!, /ALL_PROXY.*socks5h:\/\/.*socks5:\/\/127\.0\.0\.1:7890/);
    assert.doesNotMatch(socks5hCfg.warnings![0]!, /corp-user|TopSecretPass99/);

    const emitted: string[] = [];
    await applyGlobalFetchProxyFromEnv(socks5hEnv, {
      syncProcessEnv: false,
      warn: (msg) => emitted.push(msg),
    });
    assert.equal(emitted.length, 1);
    assert.match(emitted[0]!, /socks5h:\/\//);
    assert.doesNotMatch(emitted[0]!, /TopSecretPass99/);

    // Repeating the same env does not spam duplicate warnings unless forced
    await applyGlobalFetchProxyFromEnv(socks5hEnv, {
      syncProcessEnv: false,
      warn: (msg) => emitted.push(msg),
    });
    assert.equal(emitted.length, 1);
  });

  it('fetchWithSsrfGuard enforces public SSRF policy, DNS rebinding checks, and safe hop-by-hop redirects', async () => {
    for (const addr of ['127.0.0.1', '::1', 'localhost', 'sub.localhost', '169.254.169.254', '100.100.100.200', '10.0.0.1', 'fd00:ec2::254']) {
      assert.ok(findBlockedPublicAddressReason(addr), `public policy must block ${addr}`);
    }
    assert.equal(findBlockedPublicAddressReason('1.1.1.1'), null);

    // DNS rebinding to metadata or loopback is blocked even when static hostname looks public
    await assert.rejects(
      () =>
        fetchWithSsrfGuard('https://rebind.example.test/api', {}, {
          fetchImpl: async () => new Response('unreachable'),
          lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      (err: unknown) => err instanceof SsrfBlockedError && err.code === 'SSRF_BLOCKED',
    );
    await assert.rejects(
      () =>
        fetchWithSsrfGuard('https://loopback-rebind.example.test/api', {}, {
          fetchImpl: async () => new Response('unreachable'),
          lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        }),
      (err: unknown) => err instanceof SsrfBlockedError && err.code === 'SSRF_BLOCKED',
    );

    // maxRedirects=0 rejects 302
    await assert.rejects(
      () =>
        fetchWithSsrfGuard('https://api.example.test/v1', {}, {
          fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://cdn.example.test/file' } }),
          lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
          maxRedirects: 0,
        }),
      (err: unknown) => err instanceof SsrfBlockedError && err.code === 'SSRF_REDIRECT_BLOCKED',
    );

    // Safe cross-origin HTTPS redirect strips Authorization & Cookie headers and validates redirect hop DNS
    const seen: Array<{ url: string; auth: string | null; cookie: string | null }> = [];
    {
      await using guarded = await fetchWithSsrfGuard(
        'https://github.com/owner/repo/releases/latest/download/latest.json',
        { headers: { Authorization: 'Bearer tok-secret', Cookie: 'sid=abc' } },
        {
          fetchImpl: async (input, init) => {
            const urlStr = String(input);
            const hdrs = new Headers(init?.headers);
            seen.push({ url: urlStr, auth: hdrs.get('authorization'), cookie: hdrs.get('cookie') });
            if (urlStr.startsWith('https://github.com/')) {
              return new Response(null, { status: 302, headers: { location: 'https://objects.githubusercontent.com/asset/latest.json' } });
            }
            return new Response('{"version":"1.0.0"}', { status: 200 });
          },
          lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
          maxRedirects: 3,
        },
      );
      assert.equal(guarded.redirectCount, 1);
      assert.equal(await guarded.response.text(), '{"version":"1.0.0"}');
    }
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.auth, 'Bearer tok-secret');
    assert.equal(seen[1]!.auth, null, 'cross-origin redirect must strip Authorization');
    assert.equal(seen[1]!.cookie, null, 'cross-origin redirect must strip Cookie');

    // Redirect to metadata IP, loopback, or HTTPS->HTTP downgrade is rejected
    for (const badLoc of ['http://169.254.169.254/latest', 'https://127.0.0.1/secret', 'http://cdn.example.test/downgrade']) {
      await assert.rejects(
        () =>
          fetchWithSsrfGuard('https://origin.example.test/start', {}, {
            fetchImpl: async () => new Response(null, { status: 302, headers: { location: badLoc } }),
            lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
            maxRedirects: 3,
          }),
        (err: unknown) => err instanceof SsrfBlockedError && err.code === 'SSRF_REDIRECT_BLOCKED',
        `redirect to ${badLoc} must be blocked`,
      );
    }
  });
});
