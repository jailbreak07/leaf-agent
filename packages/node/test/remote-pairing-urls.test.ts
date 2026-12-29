import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createNodePairingCode, describeFetchFailure, formatNodePairingCodeHuman, pairRemoteNode, requestNodeAdmin } from '../src/remote-pairing.ts';

describe("Pairing destination validation", () => {
  describe('pairing destination checks', () => {
    it('rejects metadata and link-local targets before exchange and preserves LAN and loopback pairing', async (t) => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pair-'));
      t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
      const requested: string[] = [];
      const fetchImpl: typeof fetch = async (url, init) => {
        requested.push(String(url));
        assert.equal(init?.redirect, 'error');
        return Response.json({ ok: true, nodeId: 'child', credentialId: 'cred' });
      };
      const options = { dataDir, code: 'one-time-code', fetchImpl, env: {} };
      for (const host of [
        '169.254.169.254', '100.100.100.200', '[fd00:ec2::254]', 'METADATA.google.internal.',
        'instance-data.ec2.internal', '[fe80::1]', '[::ffff:169.254.169.254]', '[64:ff9b::100.100.100.200]',
      ]) {
        await assert.rejects(pairRemoteNode({ ...options, url: `wss://${host}/ws/node` }), /SSRF/);
      }
      assert.deepEqual(requested, []);
      assert.deepEqual(fs.readdirSync(dataDir), []);

      for (const host of ['192.168.0.3', '172.16.0.2', '10.0.1.5', '[fd12::2]', '127.0.0.1', '[::1]', 'localhost']) {
        const url = `http://${host}:3140`;
        const result = await pairRemoteNode({ ...options, url });
        assert.equal(result.identity.baseUrl, url);
        assert.equal(requested.at(-1), `${url}/api/nodes/pair/exchange`);
      }
    });

    it('checks every DNS answer, pins LAN names and refuses to resend a code on redirect', async (t) => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pair-dns-'));
      t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
      const hits: string[] = [];
      const server = http.createServer((req, res) => {
        hits.push(req.url!);
        res.writeHead(307, { location: '/unexpected' }).end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      t.after(() => server.close());
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const options = { dataDir, url: `http://node.invalid:${addr.port}`, code: 'pair-once', env: {} };
      const records = [{ address: '127.0.0.1', family: 4 }, { address: '169.254.169.254', family: 4 }];
      const lookup = t.mock.method(dns, 'lookup', async () => records);
      await assert.rejects(pairRemoteNode(options), /SSRF/);
      assert.deepEqual(hits, []);
      records.pop();
      await assert.rejects(pairRemoteNode(options), /pairing request .* failed/);
      assert.equal(lookup.mock.callCount(), 2);
      assert.deepEqual(hits, ['/api/nodes/pair/exchange']);
      assert.deepEqual(fs.readdirSync(dataDir), []);
    });

    it('enforces local DNS SSRF checks and refuses cleartext or local/private proxy forwarding when HTTP_PROXY/HTTPS_PROXY is set', async (t) => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pair-proxy-'));
      t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

      const proxyHits: string[] = [];
      const proxyServer = http.createServer((req, res) => {
        proxyHits.push(`${req.method} ${req.url}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, nodeId: 'leaked', credentialId: 'cred-leaked' }));
      });
      proxyServer.on('connect', (req, socket) => {
        proxyHits.push(`CONNECT ${req.url}`);
        socket.destroy();
      });
      await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
      t.after(() => proxyServer.close());
      const proxyAddr = proxyServer.address();
      assert.ok(proxyAddr && typeof proxyAddr === 'object');

      const directHits: string[] = [];
      const directServer = http.createServer((req, res) => {
        directHits.push(`${req.method} ${req.url}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, nodeId: 'direct-lan-node', credentialId: 'cred-direct' }));
      });
      await new Promise<void>((resolve) => directServer.listen(0, '127.0.0.1', resolve));
      t.after(() => directServer.close());
      const directAddr = directServer.address();
      assert.ok(directAddr && typeof directAddr === 'object');

      const secretCode = 'lp_SingleUseSecretCode_99887766';
      const proxyEnv = {
        HTTP_PROXY: `http://127.0.0.1:${proxyAddr.port}`,
        HTTPS_PROXY: `http://127.0.0.1:${proxyAddr.port}`,
      };

      const records = [
        { address: '127.0.0.1', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ];
      const lookup = t.mock.method(dns, 'lookup', async () => records);

      // 1. Even with HTTP_PROXY/HTTPS_PROXY active, local SSRF DNS validation runs FIRST on http:// and local/private https:// hosts
      await assert.rejects(
        pairRemoteNode({ dataDir, url: `http://node.invalid:${directAddr.port}`, code: secretCode, env: proxyEnv }),
        /SSRF/,
      );
      await assert.rejects(
        pairRemoteNode({ dataDir, url: `https://gateway.local:${directAddr.port}`, code: secretCode, env: proxyEnv }),
        /SSRF/,
      );
      assert.equal(lookup.mock.callCount(), 2);
      assert.deepEqual(proxyHits, [], 'SSRF-blocked endpoints must never contact HTTP_PROXY/HTTPS_PROXY');

      // 2. When DNS resolves cleanly (or for private LAN literals), pairRemoteNode refuses to leak the pairing code through HTTP_PROXY/HTTPS_PROXY
      records.pop();
      for (const blockedViaProxyUrl of [
        `http://node.invalid:${directAddr.port}`,
        `ws://192.168.1.50:${directAddr.port}/ws/node`,
        `http://10.0.0.8:${directAddr.port}`,
        `https://192.168.1.50:${directAddr.port}`,
        `https://gateway.local:${directAddr.port}`,
      ]) {
        await assert.rejects(
          pairRemoteNode({ dataDir, url: blockedViaProxyUrl, code: secretCode, env: proxyEnv }),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /refusing to forward single-use pairing code/i);
            assert.equal(err.message.includes(secretCode), false, 'error message must never contain the pairing code');
            return true;
          },
        );
      }
      assert.deepEqual(proxyHits, [], 'single-use pairing code must never be sent to HTTP_PROXY/HTTPS_PROXY');
      assert.deepEqual(directHits, []);
      assert.deepEqual(fs.readdirSync(dataDir), []);

      // 3. Loopback (auto-merged into NO_PROXY) and explicit NO_PROXY LAN hosts bypass proxy and pair directly with pinned DNS
      const loopRes = await pairRemoteNode({
        dataDir,
        url: `http://127.0.0.1:${directAddr.port}`,
        code: secretCode,
        env: proxyEnv,
      });
      assert.equal(loopRes.identity.nodeId, 'direct-lan-node');
      assert.deepEqual(proxyHits, []);
      assert.deepEqual(directHits, ['POST /api/nodes/pair/exchange']);

      const noProxyLanRes = await pairRemoteNode({
        dataDir,
        url: `http://node.invalid:${directAddr.port}`,
        code: secretCode,
        env: { ...proxyEnv, NO_PROXY: 'node.invalid' },
      });
      assert.equal(noProxyLanRes.identity.nodeId, 'direct-lan-node');
      assert.deepEqual(proxyHits, []);
      assert.deepEqual(directHits, ['POST /api/nodes/pair/exchange', 'POST /api/nodes/pair/exchange']);
    });
  });

  function makePairStartResponse(code = 'lp_test_code_1234567890') {
    return Response.json({
      ok: true,
      pairId: 'pair_01',
      code,
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_300_000,
      deviceLabel: 'Studio-Mac',
    });
  }

  describe('createNodePairingCode & formatNodePairingCodeHuman URL resolution (R91)', () => {
    it('uses real lanAddresses in pairCommand when LAN listening is active and never exposes 0.0.0.0', async () => {
      const requestedUrls: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith('/api/nodes/pair/start')) return makePairStartResponse();
        if (url.endsWith('/api/nodes')) {
          return Response.json({
            ok: true,
            nodes: [],
            network: {
              bindHost: '0.0.0.0',
              port: 13910,
              isLoopback: false,
              lanAddresses: ['192.168.1.50', '10.0.0.12'],
              persistedLanEnabled: true,
              restartRequired: false,
            },
          });
        }
        return new Response('not found', { status: 404 });
      };

      const result = await createNodePairingCode({
        url: 'http://0.0.0.0:13910',
        deviceLabel: 'Studio-Mac',
        fetchImpl,
      });

      assert.deepEqual(requestedUrls, [
        'http://127.0.0.1:13910/api/nodes/pair/start',
        'http://127.0.0.1:13910/api/nodes',
      ]);
      assert.equal(result.baseUrl, 'http://192.168.1.50:13910');
      assert.equal(result.wsUrl, 'ws://192.168.1.50:13910/ws/node');
      assert.equal(result.pairCommand, 'leaf node pair --url http://192.168.1.50:13910 --code lp_test_code_1234567890');
      assert.equal(result.loopbackOnly, undefined);
      assert.equal(result.warning, undefined);
      assert.deepEqual(result.lanAddresses, ['192.168.1.50', '10.0.0.12']);

      const human = formatNodePairingCodeHuman(result);
      assert.match(human, /Pair command:\s+leaf node pair --url http:\/\/192\.168\.1\.50:13910 --code lp_test_code_1234567890/);
      assert.match(human, /LAN addresses:\s+192\.168\.1\.50, 10\.0\.0\.12/);
      assert.equal(human.includes('0.0.0.0'), false);
      assert.equal(human.includes('127.0.0.1'), false);
      assert.equal(human.includes('Warning:'), false);
    });

    it('prefers publicOrigin over lanAddresses when configured on LAN gateway', async () => {
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith('/api/nodes/pair/start')) return makePairStartResponse();
        if (url.endsWith('/api/nodes')) {
          return Response.json({
            ok: true,
            nodes: [],
            network: {
              bindHost: '0.0.0.0',
              port: 13910,
              isLoopback: false,
              publicOrigin: 'https://leaf.example.com',
              lanAddresses: ['192.168.1.50'],
            },
          });
        }
        return new Response('not found', { status: 404 });
      };

      const result = await createNodePairingCode({ url: 'http://127.0.0.1:13910', fetchImpl });
      assert.equal(result.baseUrl, 'https://leaf.example.com');
      assert.equal(result.wsUrl, 'wss://leaf.example.com/ws/node');
      assert.equal(result.pairCommand, 'leaf node pair --url https://leaf.example.com --code lp_test_code_1234567890');
    });

    it('warns clearly and omits misleading pairCommand when gateway is loopback-only', async () => {
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith('/api/nodes/pair/start')) return makePairStartResponse();
        if (url.endsWith('/api/nodes')) {
          return Response.json({
            ok: true,
            nodes: [],
            network: {
              bindHost: '127.0.0.1',
              port: 13910,
              isLoopback: true,
              lanAddresses: ['192.168.1.50'],
              persistedLanEnabled: false,
              restartRequired: false,
            },
          });
        }
        return new Response('not found', { status: 404 });
      };

      const result = await createNodePairingCode({ url: 'http://127.0.0.1:13910', fetchImpl });
      assert.equal(result.loopbackOnly, true);
      assert.equal(result.pairCommand, null);
      assert.match(result.warning ?? '', /当前仅本机回环监听.*局域网监听.*重启.*跨机配对/);

      const human = formatNodePairingCodeHuman(result);
      assert.match(human, /Pairing code:\s+lp_test_code_1234567890/);
      assert.match(human, /Warning:\s+当前仅本机回环监听/);
      assert.equal(human.includes('Pair command:'), false);
      assert.equal(human.includes('127.0.0.1'), false);
      assert.equal(human.includes('0.0.0.0'), false);
    });

    it('warns that restart is required when LAN config is persisted but gateway is still loopback-only', async () => {
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith('/api/nodes/pair/start')) return makePairStartResponse();
        if (url.endsWith('/api/nodes')) {
          return Response.json({
            ok: true,
            nodes: [],
            network: {
              bindHost: '127.0.0.1',
              port: 13910,
              isLoopback: true,
              lanAddresses: ['192.168.1.50'],
              persistedLanEnabled: true,
              restartRequired: true,
            },
          });
        }
        return new Response('not found', { status: 404 });
      };

      const result = await createNodePairingCode({ url: 'http://127.0.0.1:13910', fetchImpl });
      assert.equal(result.loopbackOnly, true);
      assert.equal(result.pairCommand, null);
      assert.match(result.warning ?? '', /尚未生效.*重启/);
    });

    it('never displays 0.0.0.0 when LAN listening is active but no LAN IPv4 address is detected', async () => {
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith('/api/nodes/pair/start')) return makePairStartResponse();
        if (url.endsWith('/api/nodes')) {
          return Response.json({
            ok: true,
            nodes: [],
            network: {
              bindHost: '0.0.0.0',
              port: 13910,
              isLoopback: false,
              lanAddresses: [],
            },
          });
        }
        return new Response('not found', { status: 404 });
      };

      const result = await createNodePairingCode({ url: 'http://0.0.0.0:13910', fetchImpl });
      assert.equal(result.baseUrl, 'http://127.0.0.1:13910');
      assert.equal(result.pairCommand, null);
      assert.match(result.warning ?? '', /未检测到可用的局域网 IPv4 地址/);

      const human = formatNodePairingCodeHuman(result);
      assert.equal(human.includes('0.0.0.0'), false);
      assert.equal(human.includes('Pair command:'), false);
    });

    it('preserves explicit remote URL directly without extra /api/nodes probe', async () => {
      const requestedUrls: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        requestedUrls.push(String(input));
        return makePairStartResponse();
      };

      const result = await createNodePairingCode({ url: 'https://host.example/leaf', fetchImpl });
      assert.deepEqual(requestedUrls, ['https://host.example/leaf/api/nodes/pair/start']);
      assert.equal(result.baseUrl, 'https://host.example/leaf');
      assert.equal(result.wsUrl, 'wss://host.example/leaf/ws/node');
      assert.equal(result.pairCommand, 'leaf node pair --url https://host.example/leaf --code lp_test_code_1234567890');
      assert.equal(result.warning, undefined);
    });
  });
});

describe("Pairing network/TLS cause diagnostics and secret redaction", () => {
  async function getClosedLoopbackPort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          srv.close(() => reject(new Error('Failed to resolve ephemeral port')));
          return;
        }
        const { port } = addr;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
    });
  }

  describe('F-06: remote-pairing preserves Node 24 fetch err.cause network/TLS codes and redacts secrets', () => {
    it('surfaces real Node 24 fetch ECONNREFUSED on closed port across pairRemoteNode, list, revoke, and pair-code', async (t) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-i5227-f06-'));
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

      const closedPort = await getClosedLoopbackPort();
      const url = `http://127.0.0.1:${closedPort}`;

      await assert.rejects(
        () =>
          pairRemoteNode({
            url,
            code: 'PAIR-SECRET-CODE-999',
            dataDir: tmpDir,
            homeDir: tmpDir,
            env: { HOME: tmpDir, LEAF_DATA_DIR: tmpDir },
            timeoutMs: 2_000,
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /ECONNREFUSED/);
          assert.match(err.message, /listening on the target port/i);
          assert.doesNotMatch(err.message, /failed: fetch failed$/i);
          assert.ok(!err.message.includes('PAIR-SECRET-CODE-999'));
          return true;
        },
      );

      for (const action of [
        { action: 'list' as const },
        { action: 'revoke' as const, nodeId: 'node-1', reason: 'cleanup' },
        { action: 'pair' as const, deviceLabel: 'laptop' },
      ]) {
        await assert.rejects(
          () => requestNodeAdmin({ url, timeoutMs: 2_000 }, action),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /ECONNREFUSED/);
            assert.match(err.message, /listening on the target port/i);
            assert.doesNotMatch(err.message, /failed: fetch failed$/i);
            return true;
          },
        );
      }

      await assert.rejects(
        () => createNodePairingCode({ url, passphrase: 'my-secret-passphrase', timeoutMs: 2_000 }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Failed to authenticate with/);
          assert.match(err.message, /ECONNREFUSED/);
          assert.ok(!err.message.includes('my-secret-passphrase'));
          return true;
        },
      );
    });

    it('surfaces real Node 24 AbortSignal.timeout ETIMEDOUT diagnostic when remote gateway hangs', async (t) => {
      const sockets = new Set<net.Socket>();
      const hangingServer = http.createServer((_req, _res) => {
        // Intentionally never respond so AbortSignal.timeout triggers
      });
      hangingServer.on('connection', (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
      });

      await new Promise<void>((resolve, reject) => {
        hangingServer.once('error', reject);
        hangingServer.listen(0, '127.0.0.1', () => resolve());
      });
      t.after(async () => {
        for (const sock of sockets) sock.destroy();
        await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
      });

      const addr = hangingServer.address();
      assert.ok(addr && typeof addr === 'object');
      const url = `http://127.0.0.1:${addr.port}`;

      await assert.rejects(
        () => requestNodeAdmin({ url, timeoutMs: 120 }, { action: 'list' }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /ETIMEDOUT|timed out after 120ms/i);
          assert.doesNotMatch(err.message, /failed: fetch failed$/i);
          return true;
        },
      );
    });

    it('unpacks ENOTFOUND, AggregateError, TLS self-signed/altname codes, and scrubs leaked secrets in nested causes', async (t) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-i5227-cause-'));
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

      // 1. DNS ENOTFOUND nested inside TypeError('fetch failed', { cause })
      const dnsErr = new TypeError('fetch failed', {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND gateway.invalid'), {
          code: 'ENOTFOUND',
        }),
      });
      assert.match(describeFetchFailure(dnsErr), /ENOTFOUND.*DNS settings/i);

      // 2. Dual-stack AggregateError with empty outer message
      const aggCause = Object.assign(
        new AggregateError(
          [
            Object.assign(new Error('connect ECONNREFUSED ::1:3140'), { code: 'ECONNREFUSED' }),
            Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:3140'), { code: 'ECONNREFUSED' }),
          ],
          '',
        ),
        { code: 'ECONNREFUSED' },
      );
      const aggFetchErr = new TypeError('fetch failed', { cause: aggCause });
      const aggText = describeFetchFailure(aggFetchErr);
      assert.match(aggText, /connect ECONNREFUSED ::1:3140/);
      assert.match(aggText, /connect ECONNREFUSED 127\.0\.0\.1:3140/);
      assert.match(aggText, /listening on the target port/i);

      // 3. Self-signed TLS certificate error & secret scrubbing through pairRemoteNode / requestNodeAdmin
      const secretCode = 'SINGLE-USE-PAIR-7788';
      const tlsFetch: typeof fetch = async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(
            new Error(`self-signed certificate while sending ${secretCode} and ${'sk-ant-'}api03-1234567890abcdef123456`),
            { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
          ),
        });
      };

      await assert.rejects(
        () =>
          pairRemoteNode({
            url: 'https://192.168.1.50:3140',
            code: secretCode,
            dataDir: tmpDir,
            homeDir: tmpDir,
            env: { HOME: tmpDir, LEAF_DATA_DIR: tmpDir },
            fetchImpl: tlsFetch,
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /DEPTH_ZERO_SELF_SIGNED_CERT/);
          assert.match(err.message, /TLS certificate verification failed/i);
          assert.ok(!err.message.includes(secretCode));
          assert.ok(!err.message.includes('sk-ant-' + 'api03-1234567890abcdef123456'));
          return true;
        },
      );

      const authToken = 'tok-super-secret-bearer-9911';
      await assert.rejects(
        () =>
          requestNodeAdmin(
            {
              url: 'https://192.168.1.50:3140',
              authToken,
              fetchImpl: async () => {
                throw new TypeError('fetch failed', {
                  cause: Object.assign(
                    new Error(`Hostname/IP does not match certificate (token=${authToken})`),
                    { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
                  ),
                });
              },
            },
            { action: 'list' },
          ),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /ERR_TLS_CERT_ALTNAME_INVALID/);
          assert.match(err.message, /TLS certificate verification failed/i);
          assert.ok(!err.message.includes(authToken));
          return true;
        },
      );
    });
  });
});
