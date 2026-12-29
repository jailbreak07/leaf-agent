import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { ImStateStore } from '../src/adapters/im-state-store.ts';
import { computeSessionCapBinding, GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { computeDeliverableCap } from '../src/deliverables.ts';
import { startGateway } from '../src/index.ts';
import { verifyDeliverableCap } from '../src/routes/deliverables-page.ts';
import { extractCookiePair, fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe('passphrase trim, LAN passphrase hot-reload, and Chinese error messages', () => {
  it('trims leading/trailing whitespace on POST /api/session and returns Chinese 401/429 messages', async (t) => {
    const passphrase = 'leaf-trim-passphrase-2026';
    const stack = await startGatewayStack({
      prefix: 'leaf-i4872-trim-',
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: passphrase,
        env: {
          LEAF_LOGIN_MAX_FAILURES: '2',
          LEAF_LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
        },
      },
    });
    t.after(stack.cleanup);

    // 1. Unauthenticated protected route -> 401 signin + Chinese error
    const unauth = await fetchJson<{ ok: boolean; code: string; error: string }>(`${stack.baseUrl}/api/nodes`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.code, 'signin');
    assert.match(unauth.body.error, /请先登录/);

    // 2. Leading & trailing spaces/newlines around the real passphrase succeed (200)
    const trimmedOk = await fetchJson<{ ok: boolean; token?: string }>(`${stack.baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: `  ${passphrase} \t\n ` }),
    });
    assert.equal(trimmedOk.status, 200);
    assert.equal(trimmedOk.body.ok, true);
    assert.ok(trimmedOk.body.token);

    // 3. Whitespace-only passphrase -> 401 signin + Chinese prompt
    const blank = await fetchJson<{ ok: boolean; code: string; error: string }>(`${stack.baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: '   \t\n  ' }),
    });
    assert.equal(blank.status, 401);
    assert.equal(blank.body.code, 'signin');
    assert.match(blank.body.error, /请输入访问口令/);

    // 4. Wrong passphrase -> 401 signin + Chinese message; 2nd failure triggers 429 RATE_LIMITED in Chinese
    const wrong1 = await fetchJson<{ ok: boolean; code: string; error: string }>(`${stack.baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: 'wrong-passphrase-1' }),
    });
    assert.equal(wrong1.status, 401);
    assert.equal(wrong1.body.code, 'signin');
    assert.match(wrong1.body.error, /访问口令错误/);

    const locked = await fetchJson<{ ok: boolean; code: string; error: string; retryAfterSec?: number }>(
      `${stack.baseUrl}/api/session`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'wrong-passphrase-2' }),
      },
    );
    assert.equal(locked.status, 429);
    assert.equal(locked.body.code, 'RATE_LIMITED');
    assert.match(locked.body.error, /登录尝试次数过多.*秒后再试/);
    assert.ok((locked.body.retryAfterSec ?? 0) >= 1);
  });

  it('hot-reloads LAN passphrase in running Gateway memory via POST /api/nodes/lan-config without restart', async (t) => {
    const initialPass = 'initial-lan-passphrase-2026';
    const rotatedPass = 'rotated-lan-passphrase-2026';
    const stack = await startGatewayStack({
      prefix: 'leaf-i4872-hotreload-',
      gatewayOptions: (paths) => ({
        host: '0.0.0.0',
        requireAuth: true,
        authPassphrase: initialPass,
        env: { LEAF_DATA_DIR: paths.dir },
      }),
    });
    t.after(stack.cleanup);

    const baseUrl = `http://127.0.0.1:${stack.port}`;

    // Login with initial passphrase to obtain Owner session token
    const loginInitial = await fetchJson<{ ok: boolean; token: string }>(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: initialPass }),
    });
    assert.equal(loginInitial.status, 200);
    const ownerToken = loginInitial.body.token;
    assert.ok(ownerToken);

    // Invalid short passphrase returns Chinese error while preserving INVALID_PASSPHRASE code
    const shortRes = await fetchJson<{ ok: boolean; code: string; error: string }>(`${baseUrl}/api/nodes/lan-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ enabled: true, passphrase: 'too-short' }),
    });
    assert.equal(shortRes.status, 400);
    assert.equal(shortRes.body.code, 'INVALID_PASSPHRASE');
    assert.match(shortRes.body.error, /至少需要 16 位字符/);

    // Rotate LAN passphrase (with trailing spaces) while Gateway is already bound to 0.0.0.0
    const rotateRes = await fetchJson<{
      ok: boolean;
      enabled: boolean;
      hasPassphrase: boolean;
      restartRequired: boolean;
    }>(`${baseUrl}/api/nodes/lan-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ enabled: true, passphrase: `  ${rotatedPass}  ` }),
    });
    assert.equal(rotateRes.status, 200);
    assert.equal(rotateRes.body.ok, true);
    assert.equal(rotateRes.body.enabled, true);
    assert.equal(rotateRes.body.hasPassphrase, true);
    assert.equal(rotateRes.body.restartRequired, false, 'Hot-reloaded passphrase on non-loopback host requires no restart');

    // Disk file stores trimmed new passphrase
    const diskPass = fs.readFileSync(path.join(stack.dir, 'desktop-lan-auth-passphrase'), 'utf8').trim();
    assert.equal(diskPass, rotatedPass);

    // Without restarting Gateway: old passphrase MUST immediately fail (401)
    const oldLogin = await fetchJson<{ ok: boolean; code: string; error: string }>(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: initialPass }),
    });
    assert.equal(oldLogin.status, 401);
    assert.equal(oldLogin.body.code, 'signin');
    assert.match(oldLogin.body.error, /访问口令错误/);

    // Without restarting Gateway: new passphrase (even with trailing spaces) MUST immediately succeed (200)
    const newLogin = await fetchJson<{ ok: boolean; token?: string }>(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: `${rotatedPass}   ` }),
    });
    assert.equal(newLogin.status, 200);
    assert.equal(newLogin.body.ok, true);
    assert.ok(newLogin.body.token);

    // Plaintext Bearer header auth also reflects the hot-reloaded passphrase immediately
    const bearerOld = await fetch(`${baseUrl}/api/nodes`, {
      headers: { Authorization: `Bearer ${initialPass}` },
    });
    assert.equal(bearerOld.status, 401);

    const bearerNew = await fetch(`${baseUrl}/api/nodes`, {
      headers: { Authorization: `Bearer ${rotatedPass}` },
    });
    assert.equal(bearerNew.status, 200);
  });
});

describe("LAN passphrase rotation session revocation and atomic persistence", () => {
  function extractBaseCap(html: string): string {
    const m = html.match(/\/page\/([A-Za-z0-9._-]+)\//);
    assert.ok(m?.[1], `Expected deliverable page HTML to embed <base href=".../page/<cap>/">: ${html.slice(0, 300)}`);
    return m[1];
  }

  function openSseStream(
    port: number,
    urlPath: string,
    cookie: string,
  ): Promise<{ status: number; closedPromise: Promise<void>; destroy: () => void }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: urlPath,
          method: 'GET',
          headers: { Cookie: cookie, Accept: 'text/event-stream' },
        },
        (res) => {
          let firstChunkSeen = false;
          const closedPromise = new Promise<void>((resClosed) => {
            res.once('end', () => resClosed());
            res.once('close', () => resClosed());
          });
          res.on('data', () => {
            if (!firstChunkSeen) {
              firstChunkSeen = true;
              resolve({
                status: res.statusCode ?? 0,
                closedPromise,
                destroy: () => req.destroy(),
              });
            }
          });
          if ((res.statusCode ?? 0) !== 200) {
            res.resume();
            resolve({
              status: res.statusCode ?? 0,
              closedPromise,
              destroy: () => req.destroy(),
            });
          }
        },
      );
      req.once('error', reject);
      req.end();
    });
  }

  describe('F-02 & F-03: LAN passphrase rotation session/SSE/cap revocation & enabled=false atomic persistence', () => {
    it('F-02 (Unit): GatewayAuth.setAuthPassphrase advances & persists owner watermark and closes owner SSE hooks on change or clear without affecting editor', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5193-auth-unit-'));
      const store1 = new ImStateStore(path.join(tmpDir, 'im-state.db'));
      let store2: ImStateStore | null = null;
      try {
        let clockMs = 1_785_000_000_000;
        const secret = 'i5193-unit-session-secret-0123456789abcdef';
        const cfg = loadGatewayConfig(
          {
            stateDbPath: path.join(tmpDir, 'state.db'),
            requireAuth: true,
            authPassphrase: 'old-owner-passphrase-1234',
            editorToken: 'stable-editor-token-1234',
            sessionSecret: secret,
          },
          { LEAF_DATA_DIR: tmpDir },
        );

        const auth1 = new GatewayAuth(cfg, {}, {
          revocationStore: store1,
          now: () => clockMs,
        });

        const ownerTok = auth1.signSessionToken('owner');
        const ownerFp = crypto.createHash('sha256').update(ownerTok).digest('hex');
        const editorTok = auth1.signSessionToken('editor');
        const editorFp = crypto.createHash('sha256').update(editorTok).digest('hex');

        const ownerCap = computeDeliverableCap(secret, '/work/doc.html', 1, {
          scope: {
            kind: 'session',
            id: computeSessionCapBinding(secret, ownerFp),
            role: 'owner',
            issuedAtMs: clockMs,
          },
          nowMs: clockMs,
          ttlMs: 300_000,
        });
        const editorCap = computeDeliverableCap(secret, '/work/doc.html', 1, {
          scope: {
            kind: 'session',
            id: computeSessionCapBinding(secret, editorFp),
            role: 'editor',
            issuedAtMs: clockMs,
          },
          nowMs: clockMs,
          ttlMs: 300_000,
        });

        let ownerHookClosed = 0;
        let editorHookClosed = 0;
        auth1.registerSessionCloseHook(ownerFp, () => {
          ownerHookClosed += 1;
        });
        auth1.registerSessionCloseHook(editorFp, () => {
          editorHookClosed += 1;
        });

        // Unchanged passphrase MUST NOT revoke sessions or close SSE hooks
        assert.equal(auth1.setAuthPassphrase('  old-owner-passphrase-1234  '), false);
        assert.equal(auth1.verifySessionToken(ownerTok), 'owner');
        assert.equal(ownerHookClosed, 0);

        // Same-millisecond rotation MUST revoke old owner token, cap & SSE hook while keeping editor intact
        assert.equal(auth1.setAuthPassphrase('new-owner-passphrase-5678'), true);
        assert.equal(ownerHookClosed, 1);
        assert.equal(editorHookClosed, 0);
        assert.equal(auth1.verifySessionToken(ownerTok), null);
        assert.equal(auth1.verifySessionToken(editorTok), 'editor');
        assert.equal(
          verifyDeliverableCap(secret, '/work/doc.html', 1, ownerCap, {
            nowMs: clockMs,
            requireAuth: true,
            isScopeActive: (scope, atMs) => auth1.isDeliverableCapScopeActive(scope, atMs),
          }),
          false,
        );
        assert.equal(
          verifyDeliverableCap(secret, '/work/doc.html', 1, editorCap, {
            nowMs: clockMs,
            requireAuth: true,
            isScopeActive: (scope, atMs) => auth1.isDeliverableCapScopeActive(scope, atMs),
          }),
          true,
        );

        // Minting a replacement owner token in the exact same millisecond succeeds and is revoked when passphrase is cleared
        const reissuedOwnerTok = auth1.signSessionToken('owner');
        const reissuedOwnerFp = crypto.createHash('sha256').update(reissuedOwnerTok).digest('hex');
        assert.equal(auth1.verifySessionToken(reissuedOwnerTok), 'owner');
        let reissuedHookClosed = 0;
        auth1.registerSessionCloseHook(reissuedOwnerFp, () => {
          reissuedHookClosed += 1;
        });

        assert.equal(auth1.setAuthPassphrase(null), true);
        assert.equal(reissuedHookClosed, 1);
        assert.equal(auth1.verifySessionToken(reissuedOwnerTok), null);
        assert.equal(auth1.verifySessionToken(editorTok), 'editor');

        // Persist check across GatewayAuth restart
        store1.close();
        store2 = new ImStateStore(path.join(tmpDir, 'im-state.db'));
        clockMs += 1_000;
        const auth2 = new GatewayAuth(cfg, {}, {
          revocationStore: store2,
          now: () => clockMs,
        });
        assert.equal(auth2.verifySessionToken(ownerTok), null);
        assert.equal(auth2.verifySessionToken(reissuedOwnerTok), null);
        assert.equal(auth2.verifySessionToken(editorTok), 'editor');
      } finally {
        store1.close();
        store2?.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('F-02 (HTTP E2E): POST /api/nodes/lan-config passphrase rotation revokes old 30d leaf_session, deliverable <cap>, and live SSE stream (persisted across restart) while reissuing fresh Cookie to caller', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5193-f02-e2e-'));
      let gw1Closed = false;
      let gw2Closed = true;
      let gw1: Awaited<ReturnType<typeof startGateway>> | null = null;
      let gw2: Awaited<ReturnType<typeof startGateway>> | null = null;
      let kdb: ReturnType<typeof openKernelDb> | null = null;
      let kernel: KernelServer | null = null;
      const sseCleanups: Array<() => void> = [];

      try {
        const dbPath = path.join(tmpDir, 'state.db');
        const tracesDir = path.join(tmpDir, 'traces');
        const uploadsDir = path.join(tmpDir, 'uploads');
        const settingsPath = path.join(tmpDir, 'settings.json');
        const workDir = path.join(tmpDir, 'work');
        const socketPath = path.join(tmpDir, 'kernel.sock');
        fs.mkdirSync(tracesDir, { recursive: true });
        fs.mkdirSync(uploadsDir, { recursive: true });
        fs.mkdirSync(path.join(workDir, 'assets'), { recursive: true });
        kdb = openKernelDb(dbPath);
        kernel = new KernelServer(kdb, {
          socketPath,
          tracesDir,
          groupCommitMs: 1,
          walCheckpointIntervalMs: 0,
          idleSweepIntervalMs: 0,
          disableTimers: true,
        });
        await kernel.start();

        const htmlFile = path.join(workDir, 'report.html');
        fs.writeFileSync(htmlFile, '<!doctype html><html><head></head><body>Confidential</body></html>', 'utf8');
        fs.writeFileSync(path.join(workDir, 'assets/style.css'), 'body{color:#111}\n', 'utf8');
        const encHtml = encodeURIComponent(htmlFile);

        const oldPass = 'initial-lan-passphrase-2026';
        const newPass = 'rotated-lan-passphrase-2026';
        const editorToken = 'independent-editor-token-2026';
        const sessionSecret = 'i5193-fixed-session-secret-0123456789abcdef';

        const makeOpts = (authPassphrase: string) => ({
          host: '0.0.0.0',
          port: 0,
          stateDbPath: dbPath,
          tracesDir,
          uploadsDir,
          settingsPath,
          socketPath,
          workFileRoots: [workDir],
          requireAuth: true,
          authPassphrase,
          editorToken,
          sessionSecret,
          env: { NODE_TEST_CONTEXT: '1', LEAF_DATA_DIR: tmpDir },
        });

        gw1 = await startGateway(makeOpts(oldPass));
        const port1 = gw1.address().port;
        const base1 = `http://127.0.0.1:${port1}`;

        // 1. Device A (other LAN browser) and Device B (current operator tab) both log in with oldPass
        const loginA = await fetch(`${base1}/api/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base1 },
          body: JSON.stringify({ passphrase: oldPass }),
        });
        assert.equal(loginA.status, 200);
        const cookieDeviceA = extractCookiePair(loginA);

        const loginB = await fetch(`${base1}/api/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base1 },
          body: JSON.stringify({ passphrase: oldPass }),
        });
        assert.equal(loginB.status, 200);
        const oldCookieDeviceB = extractCookiePair(loginB);

        const loginEditor = await fetch(`${base1}/api/session`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: base1 },
          body: JSON.stringify({ token: editorToken }),
        });
        assert.equal(loginEditor.status, 200);
        const cookieEditor = extractCookiePair(loginEditor);

        // 2. Device A opens a deliverable preview (<cap>) AND a live SSE /api/sync/stream subscription
        const pageA = await fetch(`${base1}/api/deliverables/${encHtml}/1/page`, {
          headers: { Cookie: cookieDeviceA },
        });
        assert.equal(pageA.status, 200);
        const capDeviceA = extractBaseCap(await pageA.text());
        assert.equal(
          (await fetch(`${base1}/api/deliverables/${encHtml}/1/page/${capDeviceA}/assets/style.css`, { headers: { Origin: 'null' } })).status,
          200,
        );

        const sseDeviceA = await openSseStream(port1, '/api/sync/stream?since=0', cookieDeviceA);
        sseCleanups.push(sseDeviceA.destroy);
        assert.equal(sseDeviceA.status, 200);

        const sseEditor = await openSseStream(port1, '/api/sync/stream?since=0', cookieEditor);
        sseCleanups.push(sseEditor.destroy);
        assert.equal(sseEditor.status, 200);

        // 3. Device B rotates the LAN passphrase via POST /api/nodes/lan-config
        const rotateRes = await fetch(`${base1}/api/nodes/lan-config`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: base1,
            Cookie: oldCookieDeviceB,
          },
          body: JSON.stringify({ enabled: true, passphrase: newPass }),
        });
        assert.equal(rotateRes.status, 200);
        const rotateBody = (await rotateRes.json()) as { ok: boolean; restartRequired: boolean; hasPassphrase: boolean };
        assert.equal(rotateBody.ok, true);
        assert.equal(rotateBody.restartRequired, false);
        assert.equal(rotateBody.hasPassphrase, true);

        // Caller receives a freshly rotated leaf_session Cookie in Set-Cookie
        const reissuedCookieDeviceB = extractCookiePair(rotateRes);
        assert.notEqual(reissuedCookieDeviceB, oldCookieDeviceB);

        // 4. Device A's live SSE stream closes immediately!
        await Promise.race([
          sseDeviceA.closedPromise,
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for old owner SSE stream to close')), 2_000)),
        ]);

        // Device A's 30-day leaf_session Cookie and session-bound deliverable <cap> are IMMEDIATELY rejected (401)
        assert.equal((await fetch(`${base1}/api/nodes`, { headers: { Cookie: cookieDeviceA } })).status, 401);
        assert.equal((await fetch(`${base1}/api/nodes`, { headers: { Cookie: oldCookieDeviceB } })).status, 401);
        assert.equal(
          (await fetch(`${base1}/api/deliverables/${encHtml}/1/page/${capDeviceA}/assets/style.css`, { headers: { Origin: 'null' } })).status,
          401,
        );

        // Meanwhile current operator Device B's reissued Cookie AND independent Editor session stay valid (200)
        assert.equal((await fetch(`${base1}/api/nodes`, { headers: { Cookie: reissuedCookieDeviceB } })).status, 200);
        assert.equal((await fetch(`${base1}/api/nodes`, { headers: { Cookie: cookieEditor } })).status, 200);

        // 5. Restart Gateway with the same LEAF_SESSION_SECRET & stateDb -> old sessions/<cap> remain revoked!
        for (const fn of sseCleanups.splice(0)) fn();
        await gw1.close();
        gw1Closed = true;

        gw2 = await startGateway(makeOpts(newPass));
        gw2Closed = false;
        const base2 = `http://127.0.0.1:${gw2.address().port}`;

        assert.equal((await fetch(`${base2}/api/nodes`, { headers: { Cookie: cookieDeviceA } })).status, 401);
        assert.equal((await fetch(`${base2}/api/nodes`, { headers: { Cookie: oldCookieDeviceB } })).status, 401);
        assert.equal(
          (await fetch(`${base2}/api/deliverables/${encHtml}/1/page/${capDeviceA}/assets/style.css`, { headers: { Origin: 'null' } })).status,
          401,
        );
        assert.equal((await fetch(`${base2}/api/nodes`, { headers: { Cookie: reissuedCookieDeviceB } })).status, 200);
      } finally {
        for (const fn of sseCleanups) fn();
        if (gw1 && !gw1Closed) await gw1.close();
        if (gw2 && !gw2Closed) await gw2.close();
        if (kernel) await kernel.close();
        kdb?.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('F-03: POST /api/nodes/lan-config persists valid passphrase atomically even when enabled=false and reports truthful persisted hasPassphrase', async (t) => {
      const stack = await startGatewayStack({
        prefix: 'leaf-i5193-f03-',
        gatewayOptions: (paths) => ({
          host: '127.0.0.1',
          requireAuth: false,
          env: { LEAF_DATA_DIR: paths.dir },
        }),
      });
      t.after(stack.cleanup);

      const passPath = path.join(stack.dir, 'desktop-lan-auth-passphrase');
      const bindPath = path.join(stack.dir, 'desktop-lan-bind.json');

      // 1. Fresh install: enabled=false without passphrase accurately reports hasPassphrase: false
      const initialOff = await fetchJson<{ ok: boolean; enabled: boolean; hasPassphrase: boolean }>(
        `${stack.baseUrl}/api/nodes/lan-config`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false }),
        },
      );
      assert.equal(initialOff.status, 200);
      assert.equal(initialOff.body.enabled, false);
      assert.equal(initialOff.body.hasPassphrase, false);
      assert.equal(fs.existsSync(passPath), false);

      // 2. Pre-stage valid passphrase with enabled=false -> MUST write 0600 file to disk and match GET /api/nodes
      const prestagedPass = 'prestaged-lan-passphrase-2026';
      const prestageRes = await fetchJson<{ ok: boolean; enabled: boolean; hasPassphrase: boolean }>(
        `${stack.baseUrl}/api/nodes/lan-config`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false, passphrase: `  ${prestagedPass}  ` }),
        },
      );
      assert.equal(prestageRes.status, 200);
      assert.equal(prestageRes.body.ok, true);
      assert.equal(prestageRes.body.enabled, false);
      assert.equal(prestageRes.body.hasPassphrase, true);
      assert.equal(fs.existsSync(passPath), true);
      assert.equal(fs.readFileSync(passPath, 'utf8').trim(), prestagedPass);
      assert.equal((JSON.parse(fs.readFileSync(bindPath, 'utf8')) as { enabled: boolean }).enabled, false);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(passPath).mode & 0o777, 0o600);
      }

      const nodesAfterPrestage = await fetchJson<{
        network: { persistedLanEnabled: boolean; hasPersistedPassphrase: boolean };
      }>(`${stack.baseUrl}/api/nodes`);
      assert.equal(nodesAfterPrestage.status, 200);
      assert.equal(nodesAfterPrestage.body.network.persistedLanEnabled, false);
      assert.equal(nodesAfterPrestage.body.network.hasPersistedPassphrase, true);

      // 3. Subsequent { enabled: true } WITHOUT repeating passphrase succeeds (no 400 PASSPHRASE_REQUIRED)
      const enableRes = await fetchJson<{ ok: boolean; enabled: boolean; hasPassphrase: boolean }>(
        `${stack.baseUrl}/api/nodes/lan-config`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: true }),
        },
      );
      assert.equal(enableRes.status, 200);
      assert.equal(enableRes.body.ok, true);
      assert.equal(enableRes.body.enabled, true);
      assert.equal(enableRes.body.hasPassphrase, true);

      // 4. Disable LAN while rotating passphrase -> overwrites old passphrase on disk AND updates in-memory passphrase
      const rotatedWhileOff = 'rotated-while-disabling-2026';
      const disableAndRotateRes = await fetchJson<{ ok: boolean; enabled: boolean; hasPassphrase: boolean }>(
        `${stack.baseUrl}/api/nodes/lan-config`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: false, passphrase: rotatedWhileOff }),
        },
      );
      assert.equal(disableAndRotateRes.status, 200);
      assert.equal(disableAndRotateRes.body.enabled, false);
      assert.equal(disableAndRotateRes.body.hasPassphrase, true);
      assert.equal(fs.readFileSync(passPath, 'utf8').trim(), rotatedWhileOff);

      // Old prestaged passphrase can no longer log in; new rotated passphrase succeeds
      const oldLogin = await fetchJson(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: prestagedPass }),
      });
      assert.equal(oldLogin.status, 401);

      const newLogin = await fetchJson(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: rotatedWhileOff }),
      });
      assert.equal(newLogin.status, 200);
    });
  });
});
