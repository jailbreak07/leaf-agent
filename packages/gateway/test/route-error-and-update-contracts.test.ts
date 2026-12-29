import assert from 'node:assert/strict';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildLeafStackEnv, loadLeafUpConfig } from '../../cli/src/config.ts';
import { DEFAULT_UPDATE_MANIFEST_URL, parseSemver } from '../src/routes/desktop-update.ts';
import { loginOwner, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const ROOT_PACKAGE_VERSION = (JSON.parse(
  fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
) as { version: string }).version;
const parsedRootVersion = parseSemver(ROOT_PACKAGE_VERSION);
if (!parsedRootVersion || parsedRootVersion.prerelease.length > 0) {
  throw new Error(`Expected a stable workspace package version, got ${ROOT_PACKAGE_VERSION}`);
}
const NEXT_PACKAGE_VERSION = `${parsedRootVersion.major}.${parsedRootVersion.minor}.${parsedRootVersion.patch + 1}`;

describe("Provider models, record 404, verify-provider, and node join error contracts", () => {
  function writePrivateJson(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600);
  }

  describe('Gateway route error contracts (F-04, F-05)', () => {
    it('F-04a: POST /api/settings/provider-models surfaces sanitized warning & statusCode on upstream 401 or connection failure without leaking secrets', async (t) => {
      let mode: '401' | 'net_err' | 'ok' = '401';
      const secretKey = 'sk-proj-' + 'super-secret-token-9999';
      const stack = await startGatewayStack({
        seed: (_, { settingsPath }) => writePrivateJson(settingsPath, { activeProviderKind: 'openai' }),
        gatewayOptions: ({ dir }) => ({
          env: { HOME: dir, LEAF_DATA_DIR: dir },
          providerKeysPath: path.join(dir, 'provider-keys.json'),
          fetchImpl: async () => {
            if (mode === '401') {
              return new Response(JSON.stringify({ error: { message: `Invalid key ${secretKey}` } }), {
                status: 401,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (mode === 'net_err') {
              throw new Error(`connect ECONNREFUSED 127.0.0.1:11434 (key=${secretKey})`);
            }
            return Response.json({ data: [{ id: 'gpt-5' }] });
          },
        }),
      });
      t.after(stack.cleanup);

      writePrivateJson(path.join(stack.dir, 'provider-keys.json'), {
        version: 1,
        providers: {
          openai: { slots: [{ id: 'default', apiKey: secretKey, baseUrl: 'https://relay.example/v1' }] },
        },
      });

      const authRes = await postJson<Record<string, unknown>>(
        `${stack.baseUrl}/api/settings/provider-models`,
        { refresh: true },
      );
      assert.equal(authRes.status, 200);
      assert.equal(authRes.body.ok, true);
      assert.deepEqual(authRes.body.models, []);
      assert.equal(authRes.body.statusCode, 401);
      assert.match(String(authRes.body.warning), /鉴权失败.*HTTP 401/);
      assert.ok(!String(authRes.body.warning).includes(secretKey));

      mode = 'net_err';
      const netRes = await postJson<Record<string, unknown>>(
        `${stack.baseUrl}/api/settings/provider-models`,
        { refresh: true },
      );
      assert.equal(netRes.status, 200);
      assert.deepEqual(netRes.body.models, []);
      assert.match(String(netRes.body.warning), /无法连接模型端点/);
      assert.ok(!String(netRes.body.warning).includes(secretKey));

      // Failed probes must not poison the 60s catalog cache once upstream recovers
      mode = 'ok';
      const okRes = await postJson<Record<string, unknown>>(
        `${stack.baseUrl}/api/settings/provider-models`,
        { refresh: false },
      );
      assert.equal(okRes.status, 200);
      assert.deepEqual(okRes.body, { ok: true, models: ['gpt-5'] });
    });

    it('F-04b & F-04c: GET /api/record/:name 404 and POST /api/onboarding/verify-provider 400 expose top-level { code, error/message } while keeping legacy fields', async (t) => {
      const stack = await startGatewayStack();
      t.after(stack.cleanup);

      const recRes = await fetch(`${stack.baseUrl}/api/record/input3100764`);
      assert.equal(recRes.status, 404);
      const recBody = (await recRes.json()) as Record<string, unknown>;
      assert.equal(recBody.found, false);
      assert.equal(recBody.code, 'NOT_FOUND');
      assert.match(String(recBody.message), /Record not found: input3100764/);
      assert.deepEqual(recBody.error, { code: 'NOT_FOUND', message: 'Record not found: input3100764' });

      // 1. Missing API key on remote endpoint -> 400 with code + error + detail
      const noKeyRes = await postJson<Record<string, unknown>>(
        `${stack.baseUrl}/api/onboarding/verify-provider`,
        { providerKind: 'openai', baseUrl: 'https://api.openai.com/v1' },
      );
      assert.equal(noKeyRes.status, 400);
      assert.equal(noKeyRes.body.ok, false);
      assert.equal(noKeyRes.body.code, 'INVALID_PROVIDER_CONFIG');
      assert.equal(noKeyRes.body.error, noKeyRes.body.detail);
      assert.match(String(noKeyRes.body.error), /API Key/);

      // 2. Invalid URL scheme -> 400 with code + error + detail
      const badSchemeRes = await postJson<Record<string, unknown>>(
        `${stack.baseUrl}/api/onboarding/verify-provider`,
        { baseUrl: 'ftp://example.com/v1', apiKey: 'sk-test' },
      );
      assert.equal(badSchemeRes.status, 400);
      assert.equal(badSchemeRes.body.code, 'INVALID_PROVIDER_CONFIG');
      assert.equal(badSchemeRes.body.error, badSchemeRes.body.detail);
      assert.match(String(badSchemeRes.body.error), /Base URL 无效/);

      // 3. SSRF metadata IP -> 400 with code + error + detail
      const ssrfRes = await postJson<Record<string, unknown>>(
        `${stack.baseUrl}/api/onboarding/verify-provider`,
        { baseUrl: 'http://169.254.169.254/v1', apiKey: 'sk-test' },
      );
      assert.equal(ssrfRes.status, 400);
      assert.equal(ssrfRes.body.code, 'INVALID_PROVIDER_CONFIG');
      assert.equal(ssrfRes.body.error, ssrfRes.body.detail);
      assert.match(String(ssrfRes.body.error), /SSRF/);
    });

    it('F-05: POST /api/nodes/join distinguishes HTTP_PROXY cleartext block, SSRF host block, and local identity persistence failure', async (t) => {
      const proxyDir = makeTmpDir('leaf-i5226-join-proxy-');
      const proxyStack = await startGatewayStack({
        dir: proxyDir,
        gatewayOptions: {
          requireAuth: true,
          authPassphrase: 'i5226-owner-passphrase',
          env: {
            HOME: proxyDir,
            LEAF_DATA_DIR: proxyDir,
            HTTP_PROXY: 'http://127.0.0.1:8888',
            NO_PROXY: '',
          },
        },
      });
      t.after(async () => {
        await proxyStack.cleanup();
        fs.rmSync(proxyDir, { recursive: true, force: true });
      });

      const token = await loginOwner(proxyStack.baseUrl, 'i5226-owner-passphrase');
      const authHeaders = { Authorization: `Bearer ${token}` };

      // 1. HTTP_PROXY blocking cleartext LAN URL -> 400 PROXY_BYPASS_REQUIRED
      const proxyRes = await postJson<Record<string, unknown>>(
        `${proxyStack.baseUrl}/api/nodes/pair/join`,
        { url: 'http://192.168.1.50:3140', code: 'PAIR-CODE-1234' },
        authHeaders,
      );
      assert.equal(proxyRes.status, 400);
      assert.equal(proxyRes.body.code, 'PROXY_BYPASS_REQUIRED');
      assert.match(String(proxyRes.body.error), /NO_PROXY/);

      // 2. Local identity persistence failure & DNS-rebound SSRF host block
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');

      let exchangedCount = 0;
      const fakeMaster = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/api/nodes/pair/exchange') {
          exchangedCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              nodeId: 'node-joined-1',
              credentialId: 'cred-1',
              keyAlg: 'ed25519',
              createdAt: Date.now(),
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => fakeMaster.listen(0, '127.0.0.1', resolve));
      t.after(() => fakeMaster.close());
      const masterAddr = fakeMaster.address();
      assert.ok(masterAddr && typeof masterAddr !== 'string');

      const persistDir = makeTmpDir('leaf-i5226-join-persist-');
      const lockedDataDir = path.join(persistDir, 'locked-data');
      fs.mkdirSync(lockedDataDir, { recursive: true, mode: 0o700 });
      const persistStack = await startGatewayStack({
        dir: persistDir,
        gatewayOptions: {
          requireAuth: true,
          authPassphrase: 'i5226-owner-passphrase',
          env: { HOME: persistDir, LEAF_DATA_DIR: lockedDataDir, NO_PROXY: '*' },
        },
      });
      t.after(async () => {
        try { fs.chmodSync(lockedDataDir, 0o700); } catch { /* ignore */ }
        await persistStack.cleanup();
        fs.rmSync(persistDir, { recursive: true, force: true });
      });

      const persistToken = await loginOwner(persistStack.baseUrl, 'i5226-owner-passphrase');
      const persistAuth = { Authorization: `Bearer ${persistToken}` };

      const restoreLookup = t.mock.method(dns.promises, 'lookup', async () => [
        { address: '169.254.169.254', family: 4 },
      ]);
      const ssrfRes = await postJson<Record<string, unknown>>(
        `${persistStack.baseUrl}/api/nodes/pair/join`,
        { url: 'https://rebind.example.test:3140', code: 'PAIR-CODE-1234' },
        persistAuth,
      );
      restoreLookup.mock.restore();
      assert.equal(ssrfRes.status, 400);
      assert.equal(ssrfRes.body.code, 'BLOCKED_PAIRING_HOST');
      assert.match(String(ssrfRes.body.error), /受保护元数据|非法网段/);

      // Lock directory write permission so exchange succeeds (consuming single-use code) and atomic file write fails with EACCES
      fs.chmodSync(lockedDataDir, 0o500);
      const persistRes = await postJson<Record<string, unknown>>(
        `${persistStack.baseUrl}/api/nodes/pair/join`,
        { url: `http://127.0.0.1:${masterAddr.port}`, code: 'ONE-TIME-CODE' },
        persistAuth,
      );
      fs.chmodSync(lockedDataDir, 0o700);

      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        assert.equal(exchangedCount, 1);
        assert.equal(persistRes.status, 500);
        assert.equal(persistRes.body.code, 'IDENTITY_PERSIST_FAILED');
        assert.match(String(persistRes.body.error), /保存本机节点凭据失败/);
        assert.ok(!String(persistRes.body.error).includes(lockedDataDir));
      }
    });
  });
});

describe("Desktop update check disable switches", () => {
  for (const { name, env, isolated, disabled } of [
    { name: 'isolated --data-dir', env: { LEAF_NO_UPDATE_CHECK: '1' }, isolated: true, disabled: true },
    { name: 'NO overrides a false DISABLE', env: { LEAF_NO_UPDATE_CHECK: ' true ', LEAF_DISABLE_UPDATE_CHECK: '0' }, disabled: true },
    { name: 'DISABLE overrides a false NO', env: { LEAF_DISABLE_UPDATE_CHECK: 'TRUE', LEAF_NO_UPDATE_CHECK: '0' }, disabled: true },
    { name: 'both off', env: { LEAF_NO_UPDATE_CHECK: 'false', LEAF_DISABLE_UPDATE_CHECK: '0' }, disabled: false },
  ]) {
    it(`desktop update checks honor both switches for automatic and forced requests (${name})`, async (t) => {
      const requests: string[] = [];
      const stack = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({
          buildId: '0.1.2',
          env: isolated ? buildLeafStackEnv(loadLeafUpConfig({ dataDir: dir }, env), env) : env,
          fetchImpl: async (url) => {
            requests.push(String(url));
            return Response.json({ version: '0.1.2' });
          },
        }),
      });
      t.after(stack.cleanup);
      for (const suffix of ['', '?force=1']) {
        const res = await fetch(`${stack.baseUrl}/api/desktop/update-check${suffix}`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).status, disabled ? 'disabled' : 'up_to_date');
      }
      assert.deepEqual(requests, disabled ? [] : [DEFAULT_UPDATE_MANIFEST_URL, DEFAULT_UPDATE_MANIFEST_URL]);
    });
  }

  it('treats anonymous 404 on private GitHub release manifest gracefully as up_to_date instead of an error', async (t) => {
    const stack = await startGatewayStack({
      gatewayOptions: {
        buildId: ROOT_PACKAGE_VERSION,
        env: {},
        fetchImpl: async () => new Response('Not Found', { status: 404 }),
      },
    });
    t.after(stack.cleanup);

    const res = await fetch(`${stack.baseUrl}/api/desktop/update-check`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.status, 'up_to_date');
    assert.equal(body.updateAvailable, false);
    assert.equal(body.currentVersion, ROOT_PACKAGE_VERSION);
    assert.equal(body.latestVersion, null);
    assert.match(String(body.message), /LEAF_GITHUB_UPDATE_TOKEN/);
    assert.doesNotMatch(String(body.message), /HTTP 404|暂不可用/);
  });

  it('uses LEAF_GITHUB_UPDATE_TOKEN via GitHub Releases API when private repo web release URL returns 404, and never leaks token to non-GitHub hosts', async (t) => {
    const secretToken = 'ghp_' + 'private_release_token_1234567890';
    const seenRequests: Array<{ url: string; auth: string | null; accept: string | null }> = [];
    const stack = await startGatewayStack({
      gatewayOptions: {
        buildId: ROOT_PACKAGE_VERSION,
        env: { LEAF_GITHUB_UPDATE_TOKEN: secretToken },
        fetchImpl: async (input, init) => {
          const url = String(input);
          const headers = new Headers(init?.headers);
          seenRequests.push({ url, auth: headers.get('authorization'), accept: headers.get('accept') });
          if (url === DEFAULT_UPDATE_MANIFEST_URL) {
            return new Response('Not Found', { status: 404 });
          }
          if (url === 'https://api.github.com/repos/jailbreak07/leaf-agent/releases/latest') {
            assert.equal(headers.get('authorization'), `Bearer ${secretToken}`);
            return Response.json({
              tag_name: `v${NEXT_PACKAGE_VERSION}`,
              html_url: `https://github.com/jailbreak07/leaf-agent/releases/tag/v${NEXT_PACKAGE_VERSION}`,
              assets: [
                {
                  name: 'latest.json',
                  url: 'https://api.github.com/repos/jailbreak07/leaf-agent/releases/assets/9988',
                },
              ],
            });
          }
          if (url === 'https://api.github.com/repos/jailbreak07/leaf-agent/releases/assets/9988') {
            assert.equal(headers.get('authorization'), `Bearer ${secretToken}`);
            assert.equal(headers.get('accept'), 'application/octet-stream');
            return Response.json({
              version: NEXT_PACKAGE_VERSION,
              platforms: {
                'macos-arm64': `https://github.com/jailbreak07/leaf-agent/releases/download/v${NEXT_PACKAGE_VERSION}/Leaf-Agent-${NEXT_PACKAGE_VERSION}-macos-arm64.dmg`,
              },
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      },
    });
    t.after(stack.cleanup);

    const res = await fetch(`${stack.baseUrl}/api/desktop/update-check?platform=darwin&arch=arm64`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, 'update_available');
    assert.equal(body.updateAvailable, true);
    assert.equal(body.latestVersion, NEXT_PACKAGE_VERSION);
    assert.equal(body.downloadUrl, `https://github.com/jailbreak07/leaf-agent/releases/download/v${NEXT_PACKAGE_VERSION}/Leaf-Agent-${NEXT_PACKAGE_VERSION}-macos-arm64.dmg`);
    assert.equal(seenRequests.length, 3);

    // Non-GitHub custom manifest URL must NEVER receive LEAF_GITHUB_UPDATE_TOKEN
    let thirdPartyAuth: string | null = null;
    const customStack = await startGatewayStack({
      gatewayOptions: {
        buildId: ROOT_PACKAGE_VERSION,
        env: {
          LEAF_GITHUB_UPDATE_TOKEN: secretToken,
          LEAF_UPDATE_MANIFEST_URL: 'https://updates.example.test/latest.json',
        },
        fetchImpl: async (_input, init) => {
          thirdPartyAuth = new Headers(init?.headers).get('authorization');
          return Response.json({ version: ROOT_PACKAGE_VERSION });
        },
      },
    });
    t.after(customStack.cleanup);
    const customRes = await fetch(`${customStack.baseUrl}/api/desktop/update-check`);
    assert.equal(customRes.status, 200);
    assert.equal(thirdPartyAuth, null);

    // Invalid GitHub token -> error status without leaking token
    const badAuthStack = await startGatewayStack({
      gatewayOptions: {
        buildId: ROOT_PACKAGE_VERSION,
        env: { LEAF_GITHUB_UPDATE_TOKEN: secretToken },
        fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
      },
    });
    t.after(badAuthStack.cleanup);
    const badAuthRes = await fetch(`${badAuthStack.baseUrl}/api/desktop/update-check`);
    assert.equal(badAuthRes.status, 200);
    const badAuthBody = (await badAuthRes.json()) as Record<string, unknown>;
    assert.equal(badAuthBody.status, 'error');
    assert.match(String(badAuthBody.message), /LEAF_GITHUB_UPDATE_TOKEN/);
    assert.ok(!String(badAuthBody.message).includes(secretToken));
  });
});
