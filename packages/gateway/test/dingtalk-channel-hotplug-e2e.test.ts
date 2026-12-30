import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  upgradeHttpToWebSocket,
  type Rfc6455ServerConnection,
} from '../../node/src/index.ts';
import {
  ChannelConnectorRegistry,
  GatewayServer,
  ImAdapterRegistry,
  type ChannelConnector,
} from '../src/index.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function trackTmp(prefix: string): string {
  const dir = makeTmpDir(prefix);
  tmpDirs.push(dir);
  return dir;
}

function registerCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

function makeFakeSecret(tag: string): string {
  return ['dt', 'e2e', 'sec', 'val', tag].join('_');
}

function makeFakeToken(tag: string): string {
  return ['dt', 'e2e', 'tok', tag].join('_');
}

function makeFakeDeviceCode(tag: string): string {
  return ['dt', 'e2e', 'dev', 'code', tag].join('_');
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

interface RecordedApiCall {
  readonly path: string;
  readonly query: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

interface TrackedStreamSocket {
  readonly id: number;
  readonly ticket: string;
  readonly clientId: string;
  readonly conn: Rfc6455ServerConnection;
  readonly receivedFrames: Array<Record<string, unknown>>;
  closed: boolean;
  closeCode: number | null;
  closeReason: string | null;
  sendFrame(frame: Record<string, unknown>): void;
}

interface MockDingTalkUpstream {
  readonly baseUrl: string;
  readonly wsBaseUrl: string;
  readonly credentials: Map<string, string>;
  readonly registrationCalls: Array<{ path: string; body: Record<string, unknown> }>;
  readonly tokenCalls: RecordedApiCall[];
  readonly streamOpenCalls: RecordedApiCall[];
  readonly sessionWebhookCalls: RecordedApiCall[];
  readonly dmSendCalls: RecordedApiCall[];
  readonly groupSendCalls: RecordedApiCall[];
  readonly sockets: TrackedStreamSocket[];
  setRegistrationConfig(cfg: {
    clientId: string;
    clientSecret: string;
    pendingPolls?: number;
    userCode?: string;
    deviceCode?: string;
  }): void;
  close(): Promise<void>;
}

async function readJsonRequest(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJsonResponse(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

async function startMockDingTalkUpstream(): Promise<MockDingTalkUpstream> {
  const credentials = new Map<string, string>();
  const registrationCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const tokenCalls: RecordedApiCall[] = [];
  const streamOpenCalls: RecordedApiCall[] = [];
  const sessionWebhookCalls: RecordedApiCall[] = [];
  const dmSendCalls: RecordedApiCall[] = [];
  const groupSendCalls: RecordedApiCall[] = [];
  const sockets: TrackedStreamSocket[] = [];
  const activeTokens = new Set<string>();
  const ticketToClient = new Map<string, string>();
  const devicePollCounts = new Map<string, number>();

  let regConfig = {
    clientId: 'ding_qr_bot_01',
    clientSecret: makeFakeSecret('qr_default'),
    pendingPolls: 1,
    userCode: 'LEAF-2026-PAIR',
    deviceCode: makeFakeDeviceCode('qr_default'),
  };
  let nextTicketSeq = 0;
  let nextQueryKeySeq = 0;
  let nextSocketId = 0;
  let latestNonce = 'dt_nonce_01';

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const body = await readJsonRequest(req);

      if (req.method === 'POST' && url.pathname === '/app/registration/init') {
        registrationCalls.push({ path: url.pathname, body });
        latestNonce = `dt_nonce_${registrationCalls.length}`;
        sendJsonResponse(res, 200, {
          errcode: 0,
          errmsg: 'ok',
          nonce: latestNonce,
          expires_in: 300,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/app/registration/begin') {
        registrationCalls.push({ path: url.pathname, body });
        if (body.nonce !== latestNonce) {
          sendJsonResponse(res, 400, { errcode: 40001, errmsg: 'invalid nonce' });
          return;
        }
        devicePollCounts.set(regConfig.deviceCode, 0);
        sendJsonResponse(res, 200, {
          errcode: 0,
          errmsg: 'ok',
          device_code: regConfig.deviceCode,
          user_code: regConfig.userCode,
          verification_uri: `https://open-dev.dingtalk.com/openapp/registration/openClaw?source=${encodeURIComponent(String(body.source ?? 'DING_DWS_CLAW'))}`,
          verification_uri_complete: `https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=${encodeURIComponent(regConfig.userCode)}`,
          expires_in: 7200,
          interval: 2,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/app/registration/poll') {
        registrationCalls.push({ path: url.pathname, body });
        const devCode = typeof body.device_code === 'string' ? body.device_code : '';
        if (devCode !== regConfig.deviceCode) {
          sendJsonResponse(res, 200, { errcode: 0, status: 'EXPIRED' });
          return;
        }
        const count = (devicePollCounts.get(devCode) ?? 0) + 1;
        devicePollCounts.set(devCode, count);
        if (count <= regConfig.pendingPolls) {
          sendJsonResponse(res, 200, { errcode: 0, errmsg: 'ok', status: 'WAITING' });
          return;
        }
        credentials.set(regConfig.clientId, regConfig.clientSecret);
        sendJsonResponse(res, 200, {
          errcode: 0,
          errmsg: 'ok',
          status: 'SUCCESS',
          client_id: regConfig.clientId,
          client_secret: regConfig.clientSecret,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1.0/oauth2/accessToken') {
        tokenCalls.push({ path: url.pathname, query: url.search, headers: req.headers, body });
        const appKey = typeof body.appKey === 'string' ? body.appKey : '';
        const appSecret = typeof body.appSecret === 'string' ? body.appSecret : '';
        const expectedSecret = credentials.get(appKey);
        if (!expectedSecret || expectedSecret !== appSecret) {
          sendJsonResponse(res, 400, {
            code: 'invalidClientSecret',
            message: `invalid credentials for ${appKey} (${appSecret})`,
          });
          return;
        }
        const token = makeFakeToken(`${appKey}_${tokenCalls.length}`);
        activeTokens.add(token);
        sendJsonResponse(res, 200, { accessToken: token, expireIn: 7200 });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1.0/gateway/connections/open') {
        streamOpenCalls.push({ path: url.pathname, query: url.search, headers: req.headers, body });
        const clientId = typeof body.clientId === 'string' ? body.clientId : '';
        const clientSecret = typeof body.clientSecret === 'string' ? body.clientSecret : '';
        if (!clientId || credentials.get(clientId) !== clientSecret) {
          sendJsonResponse(res, 401, { code: 'UNAUTHORIZED', message: 'invalid stream client credentials' });
          return;
        }
        const ticket = `dt-ticket-${++nextTicketSeq}`;
        ticketToClient.set(ticket, clientId);
        const addr = server.address() as AddressInfo;
        sendJsonResponse(res, 200, {
          endpoint: `ws://127.0.0.1:${addr.port}/connect`,
          ticket,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/robot/sendBySession') {
        const token = String(req.headers['x-acs-dingtalk-access-token'] ?? '');
        if (!activeTokens.has(token)) {
          sendJsonResponse(res, 401, { code: 'INVALID_TOKEN', message: 'missing or unknown access token' });
          return;
        }
        sessionWebhookCalls.push({ path: url.pathname, query: url.search, headers: req.headers, body });
        sendJsonResponse(res, 200, {
          errcode: 0,
          errmsg: 'ok',
          processQueryKey: `pqk-webhook-${++nextQueryKeySeq}`,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1.0/robot/oToMessages/batchSend') {
        const token = String(req.headers['x-acs-dingtalk-access-token'] ?? '');
        if (!activeTokens.has(token)) {
          sendJsonResponse(res, 401, { code: 'INVALID_TOKEN', message: 'missing or unknown access token' });
          return;
        }
        dmSendCalls.push({ path: url.pathname, query: url.search, headers: req.headers, body });
        sendJsonResponse(res, 200, { processQueryKey: `pqk-dm-${++nextQueryKeySeq}` });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1.0/robot/groupMessages/send') {
        const token = String(req.headers['x-acs-dingtalk-access-token'] ?? '');
        if (!activeTokens.has(token)) {
          sendJsonResponse(res, 401, { code: 'INVALID_TOKEN', message: 'missing or unknown access token' });
          return;
        }
        groupSendCalls.push({ path: url.pathname, query: url.search, headers: req.headers, body });
        sendJsonResponse(res, 200, { processQueryKey: `pqk-group-${++nextQueryKeySeq}` });
        return;
      }

      sendJsonResponse(res, 404, { code: 'NOT_FOUND', message: `Unhandled ${req.method} ${url.pathname}` });
    })().catch((err: unknown) => {
      if (!res.headersSent) {
        sendJsonResponse(res, 500, { code: 'MOCK_ERROR', message: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ticket = url.searchParams.get('ticket') ?? '';
    const clientId = ticketToClient.get(ticket);
    if (url.pathname !== '/connect' || !clientId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const conn = upgradeHttpToWebSocket(req, socket, head);
    if (!conn) return;
    const tracked: TrackedStreamSocket = {
      id: ++nextSocketId,
      ticket,
      clientId,
      conn,
      receivedFrames: [],
      closed: false,
      closeCode: null,
      closeReason: null,
      sendFrame(frame) {
        conn.send(JSON.stringify(frame));
      },
    };
    conn.onMessage((payload) => {
      try {
        const parsed = JSON.parse(payload);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          tracked.receivedFrames.push(parsed as Record<string, unknown>);
        }
      } catch {
        // ignore non-JSON test frames
      }
    });
    conn.onClose((code, reason) => {
      tracked.closed = true;
      tracked.closeCode = code;
      tracked.closeReason = reason;
    });
    sockets.push(tracked);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  let closed = false;

  return {
    baseUrl,
    wsBaseUrl,
    credentials,
    registrationCalls,
    tokenCalls,
    streamOpenCalls,
    sessionWebhookCalls,
    dmSendCalls,
    groupSendCalls,
    sockets,
    setRegistrationConfig(cfg) {
      regConfig = {
        clientId: cfg.clientId,
        clientSecret: cfg.clientSecret,
        pendingPolls: cfg.pendingPolls ?? 1,
        userCode: cfg.userCode ?? 'LEAF-2026-PAIR',
        deviceCode: cfg.deviceCode ?? makeFakeDeviceCode(cfg.clientId),
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const s of sockets) {
        if (!s.closed) s.conn.close(1000, 'upstream-shutdown');
      }
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // best-effort teardown so failed tests never leave open handles
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DingTalk built-in channel hot-plug E2E (real HTTP + real WebSocket Stream)', () => {
  it('completes auto-discovery, QR pairing hot-mount, real WS Stream inbound/outbound dual-path with idempotent dedup, restart recovery, and clean DELETE teardown', async () => {
    const upstream = await startMockDingTalkUpstream();
    registerCleanup(() => upstream.close());
    const botClientId = 'ding_e2e_bot_01';
    const botSecret = makeFakeSecret('bot_01');
    const qrDeviceCode = makeFakeDeviceCode('bot_01');
    upstream.setRegistrationConfig({
      clientId: botClientId,
      clientSecret: botSecret,
      pendingPolls: 1,
      userCode: 'LEAF-E2E-8888',
      deviceCode: qrDeviceCode,
    });

    const dir = trackTmp('leaf-dt-hotplug-e2e-');
    const dtEnv: NodeJS.ProcessEnv = {
      LEAF_DINGTALK_ALLOW_CUSTOM_API_BASE: '1',
      LEAF_DINGTALK_REGISTRATION_BASE_URL: upstream.baseUrl,
      LEAF_DINGTALK_API_BASE: upstream.baseUrl,
    };

    const stack = await startGatewayStack({
      dir,
      seed: (db) => {
        const now = Date.now();
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, updated_at)
             VALUES ('root', 'root', 'Master', 'idle', ?)`,
          )
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at)
             VALUES ('I1', 1, 'DingTalk E2E test issue', 'Seed issue for routing check', 'doing', 2, 'root', 'root', ?, ?)`,
          )
          .run(now, now);
      },
      gatewayOptions: {
        requireAuth: true,
        authPassphrase: 'owner-dt-e2e-passphrase',
        editorToken: 'editor-dt-e2e-token',
        env: dtEnv,
        outbound: { pollMs: 60_000 },
      },
    });
    registerCleanup(() => stack.cleanup());

    try {
      // 1. Auth boundary + login as Owner.
      assert.equal((await fetch(`${stack.baseUrl}/api/settings/channels`)).status, 401);
      assert.equal(
        (
          await fetch(`${stack.baseUrl}/api/settings/channels`, {
            headers: { Authorization: 'Bearer editor-dt-e2e-token' },
          })
        ).status,
        403,
      );

      const loginRes = await fetch(`${stack.baseUrl}/api/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase: 'owner-dt-e2e-passphrase' }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const ownerHeaders = {
        Cookie: cookie,
        Origin: stack.baseUrl,
        'Content-Type': 'application/json',
      };

      // 2. Auto-discovery & unconfigured redacted view via GET /api/settings/channels.
      const list0Res = await fetch(`${stack.baseUrl}/api/settings/channels`, {
        headers: { Cookie: cookie },
      });
      assert.equal(list0Res.status, 200);
      const list0 = (await list0Res.json()) as { ok: boolean; channels: Array<Record<string, any>> };
      assert.equal(list0.ok, true);
      const dt0 = list0.channels.find((c) => c.id === 'dingtalk');
      assert.ok(dt0, 'expected auto-discovered built-in dingtalk channel');
      assert.equal(dt0.displayName, '钉钉');
      assert.equal(dt0.capabilities.deviceSetup, true);
      assert.equal(dt0.capabilities.selfServiceConfig, true);
      assert.deepEqual(dt0.capabilities.inboundModes, ['stream']);
      assert.equal(dt0.capabilities.defaultSelfServiceInboundMode, 'stream');
      assert.ok(Array.isArray(dt0.configFields) && dt0.configFields.some((f: any) => f.key === 'clientId'));
      assert.ok(dt0.configFields.some((f: any) => f.key === 'clientSecret' && f.kind === 'secret'));
      assert.equal(dt0.enabled, false);
      assert.equal(dt0.mounted, false);
      assert.equal(dt0.configured, false);
      assert.equal(dt0.source, 'none');
      assert.equal(dt0.config.hasClientSecret, false);
      assert.equal(dt0.config.clientSecret, undefined);
      assert.equal(dt0.pairing, null);

      // 3. One-click QR registration flow: begin -> poll (pending) -> poll (authorized & auto-committed).
      const beginRes = await fetch(`${stack.baseUrl}/api/settings/channels/dingtalk/pairing`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ action: 'begin' }),
      });
      assert.equal(beginRes.status, 200);
      const beginText = await beginRes.text();
      assert.equal(beginText.includes(qrDeviceCode), false, 'pairing begin must never leak device_code');
      const beginBody = JSON.parse(beginText) as { ok: boolean; pairing: Record<string, any> };
      assert.equal(beginBody.ok, true);
      const sessionId = String(beginBody.pairing.sessionId);
      assert.ok(sessionId.length > 0);
      assert.equal(beginBody.pairing.userCode, 'LEAF-E2E-8888');
      assert.match(String(beginBody.pairing.verificationUri), /user_code=LEAF-E2E-8888/);

      const poll1Res = await fetch(`${stack.baseUrl}/api/settings/channels/dingtalk/pairing`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ action: 'poll', sessionId }),
      });
      assert.equal(poll1Res.status, 200);
      const poll1Body = (await poll1Res.json()) as { ok: boolean; pairing: Record<string, any> };
      assert.equal(poll1Body.pairing.status, 'pending');
      assert.equal(stack.gateway.adapters.get('dingtalk'), undefined, 'adapter must not mount while pending');
      assert.equal(stack.gateway.channelVault.exists(), false, 'vault must not be written while pending');

      const poll2Res = await fetch(`${stack.baseUrl}/api/settings/channels/dingtalk/pairing`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ action: 'poll', sessionId }),
      });
      assert.equal(poll2Res.status, 200);
      const poll2Text = await poll2Res.text();
      assert.equal(poll2Text.includes(botSecret), false, 'authorized poll response must never leak clientSecret');
      const poll2Body = JSON.parse(poll2Text) as { ok: boolean; pairing: Record<string, any> };
      assert.equal(poll2Body.ok, true);
      assert.equal(poll2Body.pairing.status, 'authorized');
      assert.equal(poll2Body.pairing.channel.id, 'dingtalk');
      assert.equal(poll2Body.pairing.channel.mounted, true);
      assert.equal(poll2Body.pairing.channel.enabled, true);
      assert.equal(poll2Body.pairing.channel.source, 'vault');
      assert.equal(poll2Body.pairing.channel.config.clientId, botClientId);
      assert.equal(poll2Body.pairing.channel.config.hasClientSecret, true);
      assert.equal(poll2Body.pairing.channel.config.clientSecret, undefined);
      const pairCommand = String(poll2Body.pairing.channel.pairing?.command ?? '');
      assert.match(pairCommand, /^\/pair [0-9a-f]{32}$/);

      // Replaying commit on an already-consumed session must fail with 410.
      const replayCommitRes = await fetch(`${stack.baseUrl}/api/settings/channels/dingtalk/pairing`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          action: 'commit',
          sessionId,
          clientId: botClientId,
          clientSecret: botSecret,
        }),
      });
      assert.equal(replayCommitRes.status, 410);

      // Verify vault permissions and zero secret leak in GET /api/settings/channels & /healthz.
      const vaultFile = path.join(dir, 'vault', 'channels.json');
      assert.equal(fs.existsSync(vaultFile), true);
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(path.dirname(vaultFile)).mode & 0o777, 0o700);
        assert.equal(fs.lstatSync(vaultFile).mode & 0o777, 0o600);
      }

      const list1Text = await (
        await fetch(`${stack.baseUrl}/api/settings/channels`, { headers: { Cookie: cookie } })
      ).text();
      assert.equal(list1Text.includes(botSecret), false, 'GET /api/settings/channels must never leak clientSecret');

      const healthzText = await (
        await fetch(`${stack.baseUrl}/healthz`, { headers: { Cookie: cookie } })
      ).text();
      assert.equal(healthzText.includes(botSecret), false, '/healthz must never leak clientSecret');
      assert.equal(healthzText.includes(pairCommand), false, '/healthz must never leak /pair command');

      // 4. Real WebSocket Stream connection opens automatically without restarting Gateway.
      await waitForCondition(() => upstream.sockets.length >= 1, 5_000, 'first DingTalk Stream WS connection');
      const ws1 = upstream.sockets[0]!;
      assert.equal(ws1.clientId, botClientId);

      await waitForCondition(
        () => stack.gateway.adapters.get('dingtalk')?.health().status === 'ready',
        5_000,
        'DingTalk adapter ready health',
      );

      // Verify SYSTEM/ping heartbeat round-trip over real WebSocket.
      ws1.sendFrame({
        type: 'SYSTEM',
        headers: { topic: 'ping', messageId: 'ping-e2e-1' },
        data: '{"opaque":"hb-1"}',
      });
      await waitForCondition(
        () => ws1.receivedFrames.some((f) => (f.headers as any)?.topic === 'ping' && f.code === 200),
        3_000,
        'SYSTEM ping response over real WS',
      );

      // 5. Bind Owner via /pair DM over real WS, then push inbound text & richText messages.
      const sessionWebhookUrl = `${upstream.baseUrl}/robot/sendBySession?session=dm-s1`;
      ws1.sendFrame({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'cb-pair-e2e-1' },
        data: JSON.stringify({
          msgId: 'msg-pair-e2e-1',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-dm-owner',
          senderStaffId: 'staff-owner-1',
          senderNick: 'OwnerOne',
          text: { content: pairCommand },
          sessionWebhook: sessionWebhookUrl,
          sessionWebhookExpiredTime: Date.now() + 10 * 60_000,
        }),
      });
      await waitForCondition(
        () => stack.gateway.adapters.get('dingtalk')?.getPairingState?.()?.paired === true,
        3_000,
        'Owner DM pairing completion',
      );
      await waitForCondition(
        () => upstream.sessionWebhookCalls.length >= 1,
        3_000,
        'pairing confirmation reply via sessionWebhook',
      );
      await waitForCondition(
        () => ws1.receivedFrames.some((f) => (f.headers as any)?.messageId === 'cb-pair-e2e-1' && f.code === 200),
        3_000,
        'pairing CALLBACK must be immediately ACKed over WS',
      );

      // Push plain text DM referencing seeded issue [[I1]] + duplicate business msgId retry.
      const textMsgPayload = JSON.stringify({
        msgId: 'msg-text-e2e-1',
        msgtype: 'text',
        conversationType: '1',
        conversationId: 'cid-dm-owner',
        senderStaffId: 'staff-owner-1',
        senderNick: 'OwnerOne',
        createAt: Date.now() - 100,
        text: { content: '[[I1]] 请确认钉钉长连接入站正常' },
        sessionWebhook: sessionWebhookUrl,
        sessionWebhookExpiredTime: Date.now() + 10 * 60_000,
      });
      ws1.sendFrame({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'cb-text-e2e-1' },
        data: textMsgPayload,
      });
      // Redeliver same business msgId with a new protocol messageId -> must deduplicate.
      ws1.sendFrame({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'cb-text-e2e-1-dup' },
        data: textMsgPayload,
      });

      // Push richText + quoted DM over real WS.
      ws1.sendFrame({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'cb-rich-e2e-1' },
        data: JSON.stringify({
          msgId: 'msg-rich-e2e-1',
          msgtype: 'richText',
          conversationType: '1',
          conversationId: 'cid-dm-owner',
          senderStaffId: 'staff-owner-1',
          senderNick: 'OwnerOne',
          content: {
            richText: [{ text: '富文本开头 ' }, { downloadCode: 'img-dl-1' }, { text: ' 结尾' }],
            isReplyMsg: true,
            repliedMsg: { msgType: 'text', content: JSON.stringify({ text: '上一条内容' }) },
          },
          sessionWebhook: sessionWebhookUrl,
          sessionWebhookExpiredTime: Date.now() + 10 * 60_000,
        }),
      });

      // Push @bot group message from bound Owner so group OpenAPI path is also verified.
      ws1.sendFrame({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'cb-grp-e2e-1' },
        data: JSON.stringify({
          msgId: 'msg-grp-e2e-1',
          msgtype: 'text',
          conversationType: '2',
          conversationId: 'cid-group-owner',
          senderStaffId: 'staff-owner-1',
          senderNick: 'OwnerOne',
          isInAtList: true,
          text: { content: '群聊测试消息' },
        }),
      });

      await waitForCondition(() => {
        const countRow = stack.db.raw
          .prepare("SELECT COUNT(*) AS cnt FROM inbox WHERE sender_id LIKE 'im:%dingtalk:%'")
          .get() as { cnt: number };
        return countRow.cnt === 3;
      }, 5_000, '3 deduplicated DingTalk inbound rows in isolated DB');

      const inboundRows = stack.db.raw
        .prepare(
          `SELECT sender_id, kind, ref_id, dedup_key, payload
           FROM inbox
           WHERE sender_id LIKE 'im:%dingtalk:%'
           ORDER BY seq ASC`,
        )
        .all() as Array<{
        sender_id: string;
        kind: string;
        ref_id: string | null;
        dedup_key: string;
        payload: string;
      }>;
      assert.equal(inboundRows.length, 3);
      assert.equal(inboundRows[0]!.sender_id, 'im:local:dingtalk:staff-owner-1');
      assert.equal(inboundRows[0]!.kind, 'issue_say');
      assert.equal(inboundRows[0]!.ref_id, 'I1');
      assert.equal(inboundRows[0]!.dedup_key, 'im:local:dingtalk:msg-text-e2e-1');

      const richPayload = JSON.parse(inboundRows[1]!.payload) as Record<string, unknown>;
      assert.equal(inboundRows[1]!.kind, 'user_message');
      assert.equal(inboundRows[1]!.dedup_key, 'im:local:dingtalk:msg-rich-e2e-1');
      assert.equal(richPayload.text, '[引用] 上一条内容\n富文本开头 [图片] 结尾');

      const grpPayload = JSON.parse(inboundRows[2]!.payload) as Record<string, unknown>;
      assert.equal(grpPayload.conversationId, 'cid-group-owner');
      assert.equal(grpPayload.text, '群聊测试消息');

      // 6. Dual-path outbound delivery: sessionWebhook reply + OpenAPI DM + OpenAPI Group + idempotent dedup.
      const webhookCallsBefore = upstream.sessionWebhookCalls.length;
      const now = Date.now() - 10;
      const insertUserInbox = stack.db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at)
         VALUES ('user', 'root', 'message', ?, ?, ?, ?)`,
      );
      const replySeq = Number(
        insertUserInbox.run(
          'I1',
          JSON.stringify({
            channel: 'dingtalk',
            conversationId: 'cid-dm-owner',
            replyToExternalId: 'msg-text-e2e-1',
            text: '已收到，走 sessionWebhook 实时回复',
          }),
          now,
          now,
        ).lastInsertRowid,
      );
      const proactiveDmSeq = Number(
        insertUserInbox.run(
          'I1',
          JSON.stringify({
            channel: 'dingtalk',
            conversationId: 'cid-dm-owner',
            text: '**主动推送**\n走 OpenAPI 单聊通道',
          }),
          now + 1,
          now + 1,
        ).lastInsertRowid,
      );
      const groupSeq = Number(
        insertUserInbox.run(
          null,
          JSON.stringify({
            channel: 'dingtalk',
            conversationId: 'cid-group-owner',
            text: '群聊 OpenAPI 回复',
          }),
          now + 2,
          now + 2,
        ).lastInsertRowid,
      );

      await stack.gateway.outbound.pollOnce();
      assert.equal(
        upstream.sessionWebhookCalls.length,
        webhookCallsBefore + 1,
        'reply with replyToExternalId and fresh webhook must deliver via sessionWebhook',
      );
      assert.equal(upstream.dmSendCalls.length, 1, 'proactive DM must deliver via OpenAPI batchSend');
      assert.deepEqual(upstream.dmSendCalls[0]!.body.userIds, ['staff-owner-1']);
      assert.equal(upstream.dmSendCalls[0]!.body.msgKey, 'sampleMarkdown');
      assert.equal(upstream.groupSendCalls.length, 1, 'group reply must deliver via OpenAPI groupMessages/send');
      assert.equal(upstream.groupSendCalls[0]!.body.openConversationId, 'cid-group-owner');

      for (const seq of [replySeq, proactiveDmSeq, groupSeq]) {
        const row = stack.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(seq) as {
          drained_at: number | null;
        };
        assert.ok(row.drained_at !== null, `expected outbound inbox row ${seq} to be drained`);
      }

      // Verify adapter-level outbound idempotent dedup on both sessionWebhook and OpenAPI paths.
      const dingtalkAdapter = stack.gateway.adapters.get('dingtalk')!;
      const webhookBeforeDedup = upstream.sessionWebhookCalls.length;
      const dmBeforeDedup = upstream.dmSendCalls.length;

      const idemWebhookKey = 'e2e-idem-webhook-1';
      const w1 = await dingtalkAdapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-dm-owner',
        replyToExternalId: 'msg-text-e2e-1',
        text: '幂等 Webhook 回复',
        idempotencyKey: idemWebhookKey,
      });
      const w2 = await dingtalkAdapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-dm-owner',
        replyToExternalId: 'msg-text-e2e-1',
        text: '幂等 Webhook 回复',
        idempotencyKey: idemWebhookKey,
      });
      assert.equal(w1.ok, true);
      assert.equal(w2.ok, true);
      assert.equal(upstream.sessionWebhookCalls.length, webhookBeforeDedup + 1, 'duplicate webhook idempotencyKey must not re-send');

      const idemOpenApiKey = 'e2e-idem-openapi-1';
      const o1 = await dingtalkAdapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-dm-owner',
        text: '幂等 OpenAPI 推送',
        idempotencyKey: idemOpenApiKey,
      });
      const o2 = await dingtalkAdapter.send({
        channel: 'dingtalk',
        conversationId: 'cid-dm-owner',
        text: '幂等 OpenAPI 推送',
        idempotencyKey: idemOpenApiKey,
      });
      assert.equal(o1.ok, true);
      assert.equal(o2.ok, true);
      assert.equal(upstream.dmSendCalls.length, dmBeforeDedup + 1, 'duplicate OpenAPI idempotencyKey must not re-send');

      // 7. Simulate Gateway restart -> auto-recover DingTalk from encrypted/private vault + restore pairing + preserve persisted idempotency!
      await stack.gateway.close();
      await waitForCondition(() => ws1.closed, 3_000, 'ws1 close on gateway shutdown');

      const restarted = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        uploadsDir: stack.uploadsDir,
        settingsPath: stack.settingsPath,
        socketPath: stack.socketPath,
        consoleDistDir: null,
        requireAuth: false,
        autoDiscoverPlugins: false,
        env: dtEnv,
        outbound: { pollMs: 60_000 },
      });
      registerCleanup(() => restarted.close());

      try {
        const addr2 = await restarted.start();
        await waitForCondition(() => upstream.sockets.length >= 2, 5_000, 'restarted Gateway Stream WS connection');
        const ws2 = upstream.sockets[1]!;
        assert.equal(ws2.clientId, botClientId);

        const restartedAdapter = restarted.adapters.get('dingtalk');
        assert.ok(restartedAdapter, 'restarted gateway must auto-mount dingtalk from vault');
        await waitForCondition(
          () => restartedAdapter.health().status === 'ready',
          5_000,
          'restarted DingTalk adapter ready',
        );
        assert.equal(restartedAdapter.getPairingState?.()?.paired, true, 'paired Owner binding must survive restart');

        // Persisted im_delivery_keys must still suppress duplicate send after restart!
        const dmCountAfterRestart = upstream.dmSendCalls.length;
        const dupAfterRestart = await restartedAdapter.send({
          channel: 'dingtalk',
          conversationId: 'cid-dm-owner',
          text: '幂等 OpenAPI 推送',
          idempotencyKey: idemOpenApiKey,
        });
        assert.equal(dupAfterRestart.ok, true);
        assert.equal(upstream.dmSendCalls.length, dmCountAfterRestart, 'persisted delivery key must prevent duplicate send across restart');

        // Fresh proactive outbound after restart succeeds via OpenAPI.
        const freshAfterRestart = await restartedAdapter.send({
          channel: 'dingtalk',
          conversationId: 'cid-dm-owner',
          text: '重启后首条 OpenAPI 主动消息',
          idempotencyKey: 'e2e-after-restart-1',
        });
        assert.equal(freshAfterRestart.ok, true);
        assert.equal(upstream.dmSendCalls.length, dmCountAfterRestart + 1);

        // 8. DELETE /api/settings/channels/dingtalk closes WS cleanly, clears active state, leaves ZERO reconnect timers, and resumes Console-only draining.
        const seenAt = Date.now() - 10;
        const seenSeq = Number(
          stack.db.raw
            .prepare(
              `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at, console_seen_at, delivered_at)
               VALUES ('user', 'root', 'message', 'I1', '{"text":"console seen after delete"}', ?, ?, ?, ?)`,
            )
            .run(seenAt, seenAt, seenAt, seenAt).lastInsertRowid,
        );

        const openCallsBeforeDelete = upstream.streamOpenCalls.length;
        const socketsBeforeDelete = upstream.sockets.length;

        const delRes = await fetch(`${addr2.url}/api/settings/channels/dingtalk`, {
          method: 'DELETE',
          headers: { Origin: addr2.url },
        });
        assert.equal(delRes.status, 200);
        const delBody = (await delRes.json()) as { ok: boolean; channel: Record<string, any> };
        assert.equal(delBody.ok, true);
        assert.equal(delBody.channel.enabled, false);
        assert.equal(delBody.channel.mounted, false);
        assert.equal(delBody.channel.health.status, 'stopped');
        assert.equal(restarted.adapters.get('dingtalk'), undefined);
        assert.equal(restarted.channelVault.getChannel('dingtalk'), null);

        await waitForCondition(() => ws2.closed, 3_000, 'ws2 close after DELETE');
        assert.equal(ws2.closeCode, 1000);

        // Wait longer than BASE_RECONNECT_MS (1000ms) and assert zero reconnect attempts/timers fired.
        await new Promise((resolve) => setTimeout(resolve, 1_250));
        assert.equal(
          upstream.streamOpenCalls.length,
          openCallsBeforeDelete,
          'no Stream reconnect open call may occur after DELETE',
        );
        assert.equal(
          upstream.sockets.length,
          socketsBeforeDelete,
          'no Stream WS socket may reconnect after DELETE',
        );

        // Console-only draining resumes once the channel is disconnected.
        await restarted.outbound.pollOnce();
        const drainedRow = stack.db.raw
          .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
          .get(seenSeq) as { drained_at: number | null };
        assert.ok(drainedRow.drained_at !== null, 'Console-only draining must resume after DELETE');
      } finally {
        await restarted.close();
      }
    } finally {
      await stack.cleanup();
      await upstream.close();
    }
  });

  it('supports explicit pairing commit action and redacts secrets on pre-flight validation errors', async () => {
    const upstream = await startMockDingTalkUpstream();
    registerCleanup(() => upstream.close());
    const botClientId = 'ding_commit_bot_02';
    const validSecret = makeFakeSecret('commit_ok');
    const wrongSecret = makeFakeSecret('commit_bad');
    upstream.credentials.set(botClientId, validSecret);
    upstream.setRegistrationConfig({
      clientId: botClientId,
      clientSecret: validSecret,
      pendingPolls: 5,
      userCode: 'LEAF-COMMIT-02',
    });

    const dir = trackTmp('leaf-dt-commit-e2e-');
    const stack = await startGatewayStack({
      dir,
      gatewayOptions: {
        requireAuth: false,
        env: {
          LEAF_DINGTALK_ALLOW_CUSTOM_API_BASE: '1',
          LEAF_DINGTALK_REGISTRATION_BASE_URL: upstream.baseUrl,
          LEAF_DINGTALK_API_BASE: upstream.baseUrl,
        },
        outbound: { pollMs: 60_000 },
      },
    });
    registerCleanup(() => stack.cleanup());

    try {
      // 1. Pre-flight validation failure must return 400 without leaking clientSecret or writing vault.
      const badPut = await fetch(`${stack.baseUrl}/api/settings/channels/dingtalk`, {
        method: 'PUT',
        headers: { Origin: stack.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: botClientId, clientSecret: wrongSecret }),
      });
      assert.equal(badPut.status, 400);
      const badPutText = await badPut.text();
      assert.equal(badPutText.includes(wrongSecret), false, 'error response must never echo submitted clientSecret');
      assert.equal(stack.gateway.channelVault.exists(), false);
      assert.equal(stack.gateway.adapters.get('dingtalk'), undefined);

      // 2. Drive pairing begin -> poll (pending) -> explicit commit action.
      const beginRes = await fetch(`${stack.baseUrl}/api/settings/channels/dingtalk/pairing`, {
        method: 'POST',
        headers: { Origin: stack.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'begin' }),
      });
      assert.equal(beginRes.status, 200);
      const { pairing: session } = (await beginRes.json()) as { pairing: { sessionId: string } };

      const pollRes = await fetch(`${stack.baseUrl}/api/settings/channels/dingtalk/pairing`, {
        method: 'POST',
        headers: { Origin: stack.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'poll', sessionId: session.sessionId }),
      });
      assert.equal(pollRes.status, 200);
      assert.equal(((await pollRes.json()) as { pairing: { status: string } }).pairing.status, 'pending');

      const commitRes = await fetch(`${stack.baseUrl}/api/settings/channels/dingtalk/pairing`, {
        method: 'POST',
        headers: { Origin: stack.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'commit',
          sessionId: session.sessionId,
          clientId: botClientId,
          clientSecret: validSecret,
          ownerStaffId: 'staff-commit-owner',
        }),
      });
      assert.equal(commitRes.status, 200);
      const commitText = await commitRes.text();
      assert.equal(commitText.includes(validSecret), false, 'commit response must never leak clientSecret');
      const commitBody = JSON.parse(commitText) as { ok: boolean; channel: Record<string, any> };
      assert.equal(commitBody.ok, true);
      assert.equal(commitBody.channel.mounted, true);
      assert.equal(commitBody.channel.source, 'vault');
      assert.equal(commitBody.channel.config.clientId, botClientId);
      assert.equal(commitBody.channel.config.hasClientSecret, true);
      assert.equal(commitBody.channel.pairing.required, false);
      assert.equal(commitBody.channel.pairing.paired, true);

      await waitForCondition(() => upstream.sockets.length >= 1, 5_000, 'WS Stream after explicit commit');
      await waitForCondition(
        () => stack.gateway.adapters.get('dingtalk')?.health().status === 'ready',
        5_000,
        'DingTalk adapter ready after explicit commit',
      );
    } finally {
      await stack.cleanup();
      await upstream.close();
    }
  });

  it('enforces multi-tenant partner connectorScope isolation across vaults, WS streams, inbound dedup, and outbound delivery', async () => {
    const upstream = await startMockDingTalkUpstream();
    registerCleanup(() => upstream.close());
    const alphaClientId = 'ding_partner_alpha';
    const alphaSecret = makeFakeSecret('alpha');
    const betaClientId = 'ding_partner_beta';
    const betaSecret = makeFakeSecret('beta');
    upstream.credentials.set(alphaClientId, alphaSecret);
    upstream.credentials.set(betaClientId, betaSecret);

    const dirA = trackTmp('leaf-dt-partner-a-');
    const dirB = trackTmp('leaf-dt-partner-b-');
    const commonEnv: NodeJS.ProcessEnv = {
      LEAF_DINGTALK_ALLOW_CUSTOM_API_BASE: '1',
      LEAF_DINGTALK_REGISTRATION_BASE_URL: upstream.baseUrl,
      LEAF_DINGTALK_API_BASE: upstream.baseUrl,
    };

    const seedRoot = (db: { raw: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }) => {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at)
           VALUES ('root', 'root', 'Master', 'idle', ?)`,
        )
        .run(now);
    };

    const stackA = await startGatewayStack({
      dir: dirA,
      seed: seedRoot,
      gatewayOptions: {
        requireAuth: false,
        env: { ...commonEnv, LEAF_PARTNER_INSTANCE_ID: 'partner-alpha' },
        connectorScope: { instanceId: 'partner-alpha', dataDir: dirA },
        outbound: { pollMs: 60_000 },
      },
    });
    registerCleanup(() => stackA.cleanup());
    const stackB = await startGatewayStack({
      dir: dirB,
      seed: seedRoot,
      gatewayOptions: {
        requireAuth: false,
        env: { ...commonEnv, LEAF_PARTNER_INSTANCE_ID: 'partner-beta' },
        connectorScope: { instanceId: 'partner-beta', dataDir: dirB },
        outbound: { pollMs: 60_000 },
      },
    });
    registerCleanup(() => stackB.cleanup());

    try {
      const putA = await fetch(`${stackA.baseUrl}/api/settings/channels/dingtalk`, {
        method: 'PUT',
        headers: { Origin: stackA.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: alphaClientId,
          clientSecret: alphaSecret,
          ownerStaffId: 'staff-alpha',
        }),
      });
      assert.equal(putA.status, 200);

      const putB = await fetch(`${stackB.baseUrl}/api/settings/channels/dingtalk`, {
        method: 'PUT',
        headers: { Origin: stackB.baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: betaClientId,
          clientSecret: betaSecret,
          ownerStaffId: 'staff-beta',
        }),
      });
      assert.equal(putB.status, 200);

      await waitForCondition(
        () =>
          upstream.sockets.some((s) => s.clientId === alphaClientId) &&
          upstream.sockets.some((s) => s.clientId === betaClientId),
        5_000,
        'both partner Stream WS sockets',
      );
      const wsA = upstream.sockets.find((s) => s.clientId === alphaClientId)!;
      const wsB = upstream.sockets.find((s) => s.clientId === betaClientId)!;

      // 1. Vault files are isolated per partner dataDir.
      assert.equal(stackA.gateway.channelVault.getChannel('dingtalk')?.config.clientId, alphaClientId);
      assert.equal(stackB.gateway.channelVault.getChannel('dingtalk')?.config.clientId, betaClientId);
      assert.notEqual(stackA.gateway.channelVault.filePath, stackB.gateway.channelVault.filePath);

      // 2. Identical external msgId delivered to both partners stays isolated in senderId & dedupKey.
      wsA.sendFrame({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'cb-shared-1' },
        data: JSON.stringify({
          msgId: 'shared-msg-id-01',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-alpha-dm',
          senderStaffId: 'staff-alpha',
          senderNick: 'AlphaOwner',
          text: { content: 'hello alpha' },
        }),
      });
      wsB.sendFrame({
        type: 'CALLBACK',
        headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'cb-shared-1' },
        data: JSON.stringify({
          msgId: 'shared-msg-id-01',
          msgtype: 'text',
          conversationType: '1',
          conversationId: 'cid-beta-dm',
          senderStaffId: 'staff-beta',
          senderNick: 'BetaOwner',
          text: { content: 'hello beta' },
        }),
      });

      await waitForCondition(() => {
        const a = stackA.db.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE sender_id LIKE 'im:%'").get() as { c: number };
        const b = stackB.db.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE sender_id LIKE 'im:%'").get() as { c: number };
        return a.c === 1 && b.c === 1;
      }, 5_000, 'isolated inbound rows in both partner DBs');

      const rowA = stackA.db.raw
        .prepare("SELECT sender_id, dedup_key, payload FROM inbox WHERE sender_id LIKE 'im:%'")
        .get() as { sender_id: string; dedup_key: string; payload: string };
      const rowB = stackB.db.raw
        .prepare("SELECT sender_id, dedup_key, payload FROM inbox WHERE sender_id LIKE 'im:%'")
        .get() as { sender_id: string; dedup_key: string; payload: string };

      assert.equal(rowA.sender_id, 'im:partner-alpha:dingtalk:staff-alpha');
      assert.equal(rowA.dedup_key, 'im:partner-alpha:dingtalk:shared-msg-id-01');
      assert.equal((JSON.parse(rowA.payload) as Record<string, unknown>).connectorInstanceId, 'partner-alpha');

      assert.equal(rowB.sender_id, 'im:partner-beta:dingtalk:staff-beta');
      assert.equal(rowB.dedup_key, 'im:partner-beta:dingtalk:shared-msg-id-01');
      assert.equal((JSON.parse(rowB.payload) as Record<string, unknown>).connectorInstanceId, 'partner-beta');

      // 3. Cross-partner outbound & registry mount fail closed without touching DingTalk upstream.
      const dmCallsBefore = upstream.dmSendCalls.length;
      const adapterA = stackA.gateway.adapters.get('dingtalk')!;
      const adapterB = stackB.gateway.adapters.get('dingtalk')!;

      const crossRegistrySend = await stackA.gateway.adapters.sendOutbound({
        channel: 'dingtalk',
        conversationId: 'cid-alpha-dm',
        text: 'cross tenant via registry',
        connectorInstanceId: 'partner-beta',
      });
      assert.equal(crossRegistrySend.ok, false);
      assert.equal(crossRegistrySend.error?.code, 'CONNECTOR_SCOPE_MISMATCH');

      const crossAdapterSend = await adapterA.send({
        channel: 'dingtalk',
        conversationId: 'cid-alpha-dm',
        text: 'cross tenant via adapter',
        connectorInstanceId: 'partner-beta',
      });
      assert.equal(crossAdapterSend.ok, false);
      assert.equal(crossAdapterSend.error?.code, 'CONNECTOR_SCOPE_MISMATCH');

      // OutboundDispatcher also rejects cross-partner inbox rows fail-closed.
      const now = Date.now() - 10;
      const badRowSeq = Number(
        stackA.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, created_at, deliver_at)
             VALUES ('user', 'root', 'message', ?, ?, ?)`,
          )
          .run(
            JSON.stringify({
              channel: 'dingtalk',
              conversationId: 'cid-alpha-dm',
              connectorInstanceId: 'partner-beta',
              text: 'must be rejected',
            }),
            now,
            now,
          ).lastInsertRowid,
      );
      await stackA.gateway.outbound.pollOnce();
      const badRow = stackA.db.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(badRowSeq) as { drained_at: number | null };
      assert.ok(badRow.drained_at !== null, 'cross-partner row must be immediately dead-lettered');
      assert.equal(upstream.dmSendCalls.length, dmCallsBefore, 'zero upstream HTTP sends on scope mismatch');

      // Registering partner-beta adapter into partner-alpha registry must throw.
      const connRegA = new ChannelConnectorRegistry({ instanceId: 'partner-alpha', dataDir: dirA });
      assert.throws(() => connRegA.register(adapterB as unknown as ChannelConnector), /scope does not match/);
      const imRegA = new ImAdapterRegistry({
        connectorScope: { instanceId: 'partner-alpha', dataDir: dirA },
        sink: async () => ({ inboxSeq: 1, syncSeq: 1 }),
      });
      assert.throws(() => imRegA.register(adapterB), /scope does not match/);

      // 4. Disconnecting partner-alpha does not affect partner-beta's live WS or outbound.
      const delA = await fetch(`${stackA.baseUrl}/api/settings/channels/dingtalk`, {
        method: 'DELETE',
        headers: { Origin: stackA.baseUrl },
      });
      assert.equal(delA.status, 200);
      await waitForCondition(() => wsA.closed, 3_000, 'partner-alpha WS closed on DELETE');
      assert.equal(wsB.closed, false, 'partner-beta WS must stay connected');
      assert.equal(stackB.gateway.channelVault.getChannel('dingtalk')?.config.clientId, betaClientId);

      const betaSend = await adapterB.send({
        channel: 'dingtalk',
        conversationId: 'cid-beta-dm',
        text: 'partner beta still live',
        connectorInstanceId: 'partner-beta',
      });
      assert.equal(betaSend.ok, true);
      assert.equal(upstream.dmSendCalls.length, dmCallsBefore + 1);
      assert.deepEqual(upstream.dmSendCalls[upstream.dmSendCalls.length - 1]!.body.userIds, ['staff-beta']);
    } finally {
      await stackA.cleanup();
      await stackB.cleanup();
      await upstream.close();
    }
  });
});
