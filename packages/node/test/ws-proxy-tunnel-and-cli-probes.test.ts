import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  LeafNodeClient,
  scanCodingClis,
  scanCodingClisAsync,
  upgradeHttpToWebSocket,
} from '../src/index.ts';
import { WebSocketHandshakeError, openNode24WebSocket } from '../src/rfc6455.ts';
import { summarizeCliProbeCrashStderr } from '../src/scan/local-probes.ts';
import { runSetupCliSubcommand } from '../src/setup/cli-handlers.ts';
import { makeTmpDir, writeExecutable } from './helpers/tmp.ts';

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xff) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.byteLength), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(bytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes));
}

function derInt(bytes: Buffer): Buffer {
  const needsPad = bytes.byteLength === 0 || (bytes[0]! & 0x80) !== 0;
  return derTag(0x02, needsPad ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes);
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const s = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

/**
 * Pure-Node self-signed P-256 X.509v3 certificate generator with DNS SAN (zero `openssl` CLI dependency).
 */
function generateSelfSignedTlsCert(dnsName: string): { keyPem: string; certPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const ecdsaWithSha256 = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const cnAttr = derSet(
    derSeq(derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from(dnsName, 'utf8'))),
  );
  const name = derSeq(cnAttr);
  const now = Date.now();
  const validity = derSeq(
    derUtcTime(new Date(now - 3_600_000)),
    derUtcTime(new Date(now + 86_400_000 * 30)),
  );
  // SAN extension (2.5.29.17) -> GeneralNames -> dNSName [2] IMPLICIT IA5String
  const sanValue = derSeq(derTag(0x82, Buffer.from(dnsName, 'ascii')));
  const sanExt = derSeq(derOid([0x55, 0x1d, 0x11]), derTag(0x04, sanValue));
  const extensions = derTag(0xa3, derSeq(sanExt));

  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))), // v3
    derInt(crypto.randomBytes(12)),
    ecdsaWithSha256,
    name,
    validity,
    name,
    spkiDer,
    extensions,
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const bitString = derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]));
  const certDer = derSeq(tbs, ecdsaWithSha256, bitString);
  const b64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n').trim();
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { keyPem, certPem };
}

const trackedServerSockets = new WeakMap<net.Server, Set<net.Socket>>();

function listenLoopback(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  trackedServerSockets.set(server, sockets);
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('error', () => {});
    s.once('close', () => sockets.delete(s));
  });
  if ('on' in server) {
    server.on('tlsClientError', () => {});
  }
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Expected TCP port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeNetServer(server: net.Server): Promise<void> {
  const sockets = trackedServerSockets.get(server);
  if (sockets) {
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {
        // ignore
      }
    }
    sockets.clear();
  }
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('RFC 6455 WebSocket HTTP CONNECT & SOCKS5 proxy tunneling, node setup hint, and CLI crash stderr', () => {
  it('tunnels ws:// and wss:// (TLS + SNI) through HTTP CONNECT proxy with Proxy-Authorization, honors NO_PROXY, and avoids false credential_revoked on proxy 401/407/403', async (t) => {
    const upgradeHeadersSeen: http.IncomingHttpHeaders[] = [];
    const sniSeen: string[] = [];

    const wsHttpServer = http.createServer();
    wsHttpServer.on('upgrade', (req, socket, head) => {
      upgradeHeadersSeen.push(req.headers);
      const conn = upgradeHttpToWebSocket(req, socket, head);
      if (!conn) return;
      conn.onMessage((msg) => conn.send(`ws:${msg}`));
    });

    const { keyPem, certPem } = generateSelfSignedTlsCert('gateway.example.invalid');
    const wssHttpsServer = https.createServer({
      key: keyPem,
      cert: certPem,
      SNICallback: (servername, cb) => {
        sniSeen.push(servername);
        cb(null, undefined);
      },
    });
    wssHttpsServer.on('upgrade', (req, socket, head) => {
      upgradeHeadersSeen.push(req.headers);
      const conn = upgradeHttpToWebSocket(req, socket, head);
      if (!conn) return;
      conn.onMessage((msg) => conn.send(`wss:${msg}`));
    });

    const connectRequests: Array<{ authority: string; proxyAuth: string | undefined }> = [];
    let requiredBasicAuth: string | null = `Basic ${Buffer.from('corp-user:SecretProxy77').toString('base64')}`;
    let rejectWithStatus: number | null = null;

    const proxyServer = http.createServer((_req, res) => {
      res.writeHead(405).end();
    });
    const proxySockets = new Set<net.Socket>();
    proxyServer.on('connection', (s) => {
      proxySockets.add(s);
      s.once('close', () => proxySockets.delete(s));
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
      const proxyAuth = typeof req.headers['proxy-authorization'] === 'string'
        ? req.headers['proxy-authorization']
        : undefined;
      connectRequests.push({ authority: req.url ?? '', proxyAuth });

      if (rejectWithStatus !== null) {
        clientSocket.write(`HTTP/1.1 ${rejectWithStatus} Forbidden\r\nConnection: close\r\n\r\n`);
        clientSocket.end();
        return;
      }
      if (requiredBasicAuth && proxyAuth !== requiredBasicAuth) {
        clientSocket.write(
          'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="corp"\r\nConnection: close\r\n\r\n',
        );
        clientSocket.end();
        return;
      }

      const [, portStr] = (req.url ?? '').split(':');
      const targetPort = Number.parseInt(portStr ?? '0', 10);
      const upstream = net.connect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.byteLength > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });

    const [wsPort, wssPort, proxyPort] = await Promise.all([
      listenLoopback(wsHttpServer),
      listenLoopback(wssHttpsServer),
      listenLoopback(proxyServer),
    ]);

    t.after(async () => {
      for (const s of proxySockets) s.destroy();
      await Promise.all([
        closeNetServer(wsHttpServer),
        closeNetServer(wssHttpsServer),
        closeNetServer(proxyServer),
      ]);
    });

    const proxyEnv = {
      HTTP_PROXY: `http://corp-user:SecretProxy77@127.0.0.1:${proxyPort}`,
      HTTPS_PROXY: `http://corp-user:SecretProxy77@127.0.0.1:${proxyPort}`,
      NO_PROXY: '*.direct.example.invalid',
    };

    // 1. Plain ws:// over HTTP CONNECT tunnel (unresolvable synthetic hostname proves tunnel usage)
    const wsConn = await openNode24WebSocket(`ws://gateway.example.invalid:${wsPort}/ws/node`, {
      authToken: 'node-secret-token',
      env: proxyEnv,
    });
    const wsReplyP = new Promise<string>((resolve) => wsConn.onMessage(resolve));
    wsConn.send('hello-through-connect');
    assert.equal(await wsReplyP, 'ws:hello-through-connect');
    wsConn.close();

    // 2. Secure wss:// (TLS + SNI + certificate verification + Ping) over HTTP CONNECT tunnel via ALL_PROXY
    const wssConn = await openNode24WebSocket(`wss://gateway.example.invalid:${wssPort}/ws/node`, {
      authToken: 'node-secret-token',
      ca: certPem,
      env: { ALL_PROXY: `http://corp-user:SecretProxy77@127.0.0.1:${proxyPort}` },
    });
    const wssReplyP = new Promise<string>((resolve) => wssConn.onMessage(resolve));
    wssConn.send('secure-hello');
    assert.equal(await wssReplyP, 'wss:secure-hello');
    await wssConn.ping(AbortSignal.timeout(2_000));
    wssConn.close();

    assert.deepEqual(sniSeen, ['gateway.example.invalid']);
    assert.equal(connectRequests.length, 2);
    assert.equal(connectRequests[0]?.authority, `gateway.example.invalid:${wsPort}`);
    assert.equal(connectRequests[1]?.authority, `gateway.example.invalid:${wssPort}`);
    // Proxy-Authorization MUST never leak into inner WebSocket Upgrade headers
    for (const hdrs of upgradeHeadersSeen) {
      assert.equal(hdrs['proxy-authorization'], undefined);
      assert.equal(hdrs.authorization, 'Bearer node-secret-token');
    }

    // 3. Loopback target bypasses proxy automatically via guaranteed loopback NO_PROXY
    const beforeLoopbackCount = connectRequests.length;
    const directConn = await openNode24WebSocket(`ws://127.0.0.1:${wsPort}/ws/node`, {
      env: proxyEnv,
    });
    directConn.close();
    assert.equal(connectRequests.length, beforeLoopbackCount);

    // 4. Proxy 407 / 401 / 403 rejections report `proxy_*` without statusCode so LeafNodeClient retries instead of terminal credential_revoked
    await assert.rejects(
      openNode24WebSocket(`ws://gateway.example.invalid:${wsPort}/ws/node`, {
        env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
      }),
      (err: unknown) =>
        err instanceof WebSocketHandshakeError &&
        err.code === 'proxy_auth_required' &&
        err.statusCode === undefined,
    );

    rejectWithStatus = 403;
    const prevHttpProxy = process.env.HTTP_PROXY;
    const prevLowerHttpProxy = process.env.http_proxy;
    const prevNoProxy = process.env.NO_PROXY;
    process.env.HTTP_PROXY = `http://corp-user:SecretProxy77@127.0.0.1:${proxyPort}`;
    delete process.env.http_proxy;
    delete process.env.NO_PROXY;

    const connectErrors: string[] = [];
    const disconnectedReasons: string[] = [];
    const client = new LeafNodeClient({
      nodeId: 'proxy-403-node',
      url: `ws://gateway.example.invalid:${wsPort}/ws/node`,
      authToken: 'valid-token',
      reconnectBaseMs: 40,
      reconnectMaxMs: 80,
      onConnectError: (reason) => connectErrors.push(reason),
      onDisconnected: (reason) => disconnectedReasons.push(reason),
    });
    try {
      void client.connect(200).catch(() => {});
      const deadline = Date.now() + 1_500;
      while (connectErrors.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(connectErrors.includes('proxy_http_403'), `expected proxy_http_403, got ${JSON.stringify(connectErrors)}`);
      assert.equal(
        disconnectedReasons.some((r) => r.includes('credential_revoked')),
        false,
        `proxy 403 must never trigger credential_revoked: ${JSON.stringify(disconnectedReasons)}`,
      );
    } finally {
      await client.close('test_done');
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = prevHttpProxy;
      if (prevLowerHttpProxy === undefined) delete process.env.http_proxy;
      else process.env.http_proxy = prevLowerHttpProxy;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
    }
  });

  it('tunnels ws:// through SOCKS5 proxy (ALL_PROXY=socks5:// with RFC 1929 auth and remote domain ATYP=0x03)', async (t) => {
    const wsServer = http.createServer();
    wsServer.on('upgrade', (req, socket, head) => {
      const conn = upgradeHttpToWebSocket(req, socket, head);
      conn?.onMessage((m) => conn.send(`socks5:${m}`));
    });
    const wsPort = await listenLoopback(wsServer);

    const socksObservedHosts: string[] = [];
    const socksSockets = new Set<net.Socket>();
    const socksServer = net.createServer((client) => {
      socksSockets.add(client);
      client.once('close', () => socksSockets.delete(client));
      let stage: 'greet' | 'auth' | 'req' | 'piping' = 'greet';
      let buf = Buffer.alloc(0);
      client.on('data', (chunk) => {
        if (stage === 'piping') return;
        buf = Buffer.concat([buf, chunk]);
        while (stage !== 'piping') {
          if (stage === 'greet') {
            if (buf.byteLength < 2) return;
            const nMethods = buf[1]!;
            if (buf.byteLength < 2 + nMethods) return;
            const methods = buf.subarray(2, 2 + nMethods);
            buf = buf.subarray(2 + nMethods);
            if (!methods.includes(0x02)) {
              client.write(Buffer.from([0x05, 0xff]));
              client.end();
              return;
            }
            stage = 'auth';
            client.write(Buffer.from([0x05, 0x02]));
            continue;
          }
          if (stage === 'auth') {
            if (buf.byteLength < 2) return;
            const uLen = buf[1]!;
            if (buf.byteLength < 3 + uLen) return;
            const pLen = buf[2 + uLen]!;
            if (buf.byteLength < 3 + uLen + pLen) return;
            const user = buf.subarray(2, 2 + uLen).toString('utf8');
            const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
            buf = buf.subarray(3 + uLen + pLen);
            if (user !== 'suser' || pass !== 'spass') {
              client.write(Buffer.from([0x01, 0x01]));
              client.end();
              return;
            }
            stage = 'req';
            client.write(Buffer.from([0x01, 0x00]));
            continue;
          }
          if (stage === 'req') {
            if (buf.byteLength < 5) return;
            const atyp = buf[3]!;
            assert.equal(atyp, 0x03, 'expected domain ATYP 0x03');
            const dLen = buf[4]!;
            if (buf.byteLength < 5 + dLen + 2) return;
            const domain = buf.subarray(5, 5 + dLen).toString('utf8');
            const port = buf.readUInt16BE(5 + dLen);
            const rest = buf.subarray(5 + dLen + 2);
            buf = Buffer.alloc(0);
            socksObservedHosts.push(`${domain}:${port}`);
            stage = 'piping';
            const upstream = net.connect(wsPort, '127.0.0.1', () => {
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, (wsPort >> 8) & 0xff, wsPort & 0xff]));
              if (rest.byteLength > 0) upstream.write(rest);
              upstream.pipe(client);
              client.pipe(upstream);
            });
            upstream.on('error', () => client.destroy());
            client.on('error', () => upstream.destroy());
            return;
          }
        }
      });
    });
    const socksPort = await listenLoopback(socksServer);

    t.after(async () => {
      for (const s of socksSockets) s.destroy();
      await Promise.all([closeNetServer(wsServer), closeNetServer(socksServer)]);
    });

    const conn = await openNode24WebSocket(`ws://gateway.example.invalid:${wsPort}/ws/node`, {
      env: { ALL_PROXY: `socks5://suser:spass@127.0.0.1:${socksPort}` },
    });
    const replyP = new Promise<string>((resolve) => conn.onMessage(resolve));
    conn.send('ping-over-socks5');
    assert.equal(await replyP, 'socks5:ping-over-socks5');
    conn.close();
    assert.deepEqual(socksObservedHosts, [`gateway.example.invalid:${wsPort}`]);
  });

  it('runSetupCliSubcommand emits `leaf node setup --plan --json` on PLAN_ID_MISMATCH', async () => {
    const tmp = makeTmpDir('leaf-i5209-plan-hint-');
    try {
      let stdout = '';
      const code = await runSetupCliSubcommand({
        configDir: path.join(tmp, 'cfg'),
        dataDir: path.join(tmp, 'data'),
        homeDir: tmp,
        env: { HOME: tmp, PATH: '' },
        platform: 'linux',
        json: true,
        planFlag: false,
        applyFlag: true,
        requestedPlanId: 'stale-plan-id-000',
        // This case only verifies stale-plan reporting. Keep discovery
        // deterministic and avoid launching real runtime probes in a shared
        // test process, where a late child pipe close can affect the next file.
        runCommand: async () => ({ exitCode: null, stdout: '', stderr: '', errorCode: 'ENOENT' }),
        fetchFn: async () => {
          throw new Error('offline');
        },
        writeOut: (c) => {
          stdout += c;
        },
        writeErr: () => {},
      });
      assert.equal(code, 10);
      const parsed = JSON.parse(stdout) as { code: string; nextAction: string };
      assert.equal(parsed.code, 'PLAN_ID_MISMATCH');
      assert.match(parsed.nextAction, /leaf node setup --plan --json/);
      assert.doesNotMatch(parsed.nextAction, /`leaf setup --plan --json`/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves redacted child CLI crash stderr (Node version/ABI mismatch) in detectionNote while keeping network-offline silent and supplying host Node fallback on minimal PATH', async (t) => {
    // 1. Unit parser: Node runtime crash vs generic crash vs network offline vs secret redaction
    const nodeCrashNote = summarizeCliProbeCrashStderr({
      exitCode: 1,
      stdout: '',
      stderr:
        '/Users/dev/.npm-global/lib/cli.js:12\nconst x = a ?? b;\n            ^\nSyntaxError: Unexpected token \'?\' (key=sk-ant-' + 'api03-SecretLeakToken1234567890abcd)\n    at wrapSafe (internal/modules/cjs/loader.js:915:16)\n',
    });
    assert.ok(nodeCrashNote);
    assert.match(nodeCrashNote, /Node\.js runtime error on PATH/);
    assert.match(nodeCrashNote, /SyntaxError: Unexpected token/);
    assert.doesNotMatch(nodeCrashNote, /SecretLeakToken1234567890abcd/);

    assert.equal(
      summarizeCliProbeCrashStderr({
        exitCode: 1,
        stdout: '',
        stderr: 'Fetching available models...\nError: dial tcp: lookup api.example.invalid: no such host\n',
      }),
      undefined,
    );

    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');

    const tmp = makeTmpDir('leaf-i5209-node-probe-');
    try {
      // 2. Old Node on front of PATH + script CLI without sibling `node` -> crash stderr surfaced on CodingCliDiscovery.detectionNote
      const oldNodeDir = path.join(tmp, 'old-node-v16');
      const npmGlobalBin = path.join(tmp, 'npm-global-bin');
      const oldNodeBin = path.join(oldNodeDir, 'node');
      const claudeBin = path.join(npmGlobalBin, 'claude');
      const warmupEnv = {
        ...process.env,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      };
      writeExecutable(
        oldNodeBin,
        '#!/bin/sh\nif [ "$1" = "--warmup" ]; then exit 0; fi\necho "SyntaxError: Unexpected token \'?\'" >&2\nexit 1\n',
      );
      writeExecutable(
        claudeBin,
        '#!/usr/bin/env node\nif (process.argv[2] === \'--warmup\') process.exit(0);\nconsole.log(\'{"loggedIn":true}\');\n',
      );
      execFileSync(oldNodeBin, ['--warmup'], { stdio: 'ignore' });
      execFileSync(claudeBin, ['--warmup'], { stdio: 'ignore', env: warmupEnv });

      const crashEnv = {
        HOME: tmp,
        PATH: `${oldNodeDir}:${npmGlobalBin}:/usr/bin:/bin`,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      };
      const syncClis = scanCodingClis({
        homeDir: tmp,
        env: crashEnv,
        platform: process.platform,
        includeSystemDirs: false,
      });
      const asyncClis = await scanCodingClisAsync({
        homeDir: tmp,
        env: crashEnv,
        platform: process.platform,
        includeSystemDirs: false,
      });
      for (const list of [syncClis, asyncClis]) {
        const claude = list.find((c) => c.id === 'claude')!;
        assert.equal(claude.found, true);
        assert.equal(claude.authStatus, 'unknown');
        assert.match(claude.detectionNote ?? '', /Node\.js runtime error on PATH.*SyntaxError/);
      }

      // 3. Minimal PATH with `~/.npm-global/bin` and NO `node` on PATH -> falls back to Leaf's own `process.execPath` at PATH tail
      const minimalEnv = {
        HOME: tmp,
        PATH: `${npmGlobalBin}:/usr/bin:/bin`,
        // Only assertauthenticated when /usr/bin and /bin don't happen to carry an incompatible `node`
      };
      const onlyCustomBinEnv = {
        HOME: tmp,
        PATH: npmGlobalBin,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      };
      // Use direct `#!/usr/bin/env` path only if `/usr/bin/env` exists on POSIX
      if (fs.existsSync('/usr/bin/env')) {
        writeExecutable(
          claudeBin,
          '#!/usr/bin/env node\nif (process.argv[2] === \'--warmup\') process.exit(0);\nprocess.stdout.write(JSON.stringify({ loggedIn: true }) + "\\n");\n',
        );
        execFileSync(claudeBin, ['--warmup'], { stdio: 'ignore', env: warmupEnv });
        const rescued = await scanCodingClisAsync({
          homeDir: tmp,
          env: onlyCustomBinEnv,
          platform: process.platform,
          includeSystemDirs: false,
        });
        assert.equal(rescued.find((c) => c.id === 'claude')?.authStatus, 'authenticated');
      }
      void minimalEnv;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
