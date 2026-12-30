import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KernelClient, KernelServer, openKernelDb, type KernelDb } from '../../packages/kernel/src/index.ts';
import { ImStateStore } from '../../packages/gateway/src/adapters/im-state-store.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_ENTRY = path.resolve(__dirname, '../../packages/gateway/src/index.ts');

const VERIFICATION_TOKEN = 'tok_feishu_e2e';
const DEFAULT_CHAT_ID = 'oc_feishu_e2e';

// Valid minimal 1x1 PNG (67 bytes, valid PNG magic header)
const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

interface RecordedMessage {
  receiveId: string;
  msgType: string;
  content: string;
  uuid?: string;
  ts: number;
  messageId: string;
}

interface RecordedUpload {
  kind: 'image' | 'file';
  key: string;
  contentType: string;
  rawBody: string;
  ts: number;
}

interface RecordedAlert {
  body: Record<string, unknown>;
  ts: number;
}

interface RateLimitEvent {
  attemptTs: number;
  retryAfterSec: number;
  marker: string;
}

interface MockFeishuServer {
  baseUrl: string;
  apiBase: string;
  alertWebhookUrl: string;
  tokenCalls: number;
  uploads: RecordedUpload[];
  messages: RecordedMessage[];
  alerts: RecordedAlert[];
  rateLimitEvents: RateLimitEvent[];
  armRateLimitOnce: (marker: string, retryAfterSec?: number) => void;
  close: () => Promise<void>;
}

function readReqBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function startMockFeishuServer(): Promise<MockFeishuServer> {
  let tokenCalls = 0;
  let imgSeq = 0;
  let fileSeq = 0;
  let msgSeq = 0;
  const uploads: RecordedUpload[] = [];
  const messages: RecordedMessage[] = [];
  const alerts: RecordedAlert[] = [];
  const rateLimitEvents: RateLimitEvent[] = [];
  let pendingRateLimit: { marker: string; retryAfterSec: number } | null = null;

  const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(payload)),
      ...headers,
    });
    res.end(payload);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();
    const rawBuf = await readReqBody(req);
    const rawStr = rawBuf.toString('utf8');

    if (method === 'POST' && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      tokenCalls += 1;
      sendJson(res, 200, {
        code: 0,
        msg: 'ok',
        tenant_access_token: `t-mock-token-${tokenCalls}`,
        expire: 7200,
      });
      return;
    }

    if (method === 'POST' && url.pathname === '/open-apis/im/v1/images') {
      if (!req.headers.authorization?.startsWith('Bearer ')) {
        sendJson(res, 401, { code: 99991663, msg: 'missing bearer token' });
        return;
      }
      imgSeq += 1;
      const key = `img_v3_mock_${imgSeq}`;
      uploads.push({
        kind: 'image',
        key,
        contentType: String(req.headers['content-type'] ?? ''),
        rawBody: rawStr,
        ts: Date.now(),
      });
      sendJson(res, 200, { code: 0, msg: 'ok', data: { image_key: key } });
      return;
    }

    if (method === 'POST' && url.pathname === '/open-apis/im/v1/files') {
      if (!req.headers.authorization?.startsWith('Bearer ')) {
        sendJson(res, 401, { code: 99991663, msg: 'missing bearer token' });
        return;
      }
      fileSeq += 1;
      const key = `file_v3_mock_${fileSeq}`;
      uploads.push({
        kind: 'file',
        key,
        contentType: String(req.headers['content-type'] ?? ''),
        rawBody: rawStr,
        ts: Date.now(),
      });
      sendJson(res, 200, { code: 0, msg: 'ok', data: { file_key: key } });
      return;
    }

    if (method === 'POST' && url.pathname === '/open-apis/im/v1/messages') {
      if (!req.headers.authorization?.startsWith('Bearer ')) {
        sendJson(res, 401, { code: 99991663, msg: 'missing bearer token' });
        return;
      }
      const parsed = JSON.parse(rawStr) as {
        receive_id?: string;
        msg_type?: string;
        content?: string;
        uuid?: string;
      };
      if (pendingRateLimit && typeof parsed.content === 'string' && parsed.content.includes(pendingRateLimit.marker)) {
        const { marker, retryAfterSec } = pendingRateLimit;
        pendingRateLimit = null;
        rateLimitEvents.push({ attemptTs: Date.now(), retryAfterSec, marker });
        sendJson(
          res,
          429,
          { code: 99991400, msg: 'rate limited' },
          { 'Retry-After': String(retryAfterSec) },
        );
        return;
      }
      msgSeq += 1;
      const messageId = `om_mock_out_${msgSeq}`;
      messages.push({
        receiveId: String(parsed.receive_id ?? ''),
        msgType: String(parsed.msg_type ?? ''),
        content: String(parsed.content ?? ''),
        uuid: parsed.uuid,
        ts: Date.now(),
        messageId,
      });
      sendJson(res, 200, { code: 0, msg: 'ok', data: { message_id: messageId } });
      return;
    }

    if (method === 'POST' && url.pathname === '/alert-webhook') {
      const parsed = JSON.parse(rawStr || '{}') as Record<string, unknown>;
      alerts.push({ body: parsed, ts: Date.now() });
      sendJson(res, 200, { code: 0, StatusCode: 0, msg: 'ok' });
      return;
    }

    sendJson(res, 404, { code: 404, msg: `Unknown mock endpoint: ${method} ${url.pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    apiBase: `${baseUrl}/open-apis`,
    alertWebhookUrl: `${baseUrl}/alert-webhook`,
    get tokenCalls() {
      return tokenCalls;
    },
    uploads,
    messages,
    alerts,
    rateLimitEvents,
    armRateLimitOnce(marker: string, retryAfterSec = 1) {
      pendingRateLimit = { marker, retryAfterSec };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface FeishuE2eHarness {
  tmpDir: string;
  stateDbPath: string;
  imStateDbPath: string;
  socketPath: string;
  uploadDir: string;
  kernelDb: KernelDb;
  kernelServer: KernelServer;
  mockFeishu: MockFeishuServer;
  child: ChildProcess;
  url: string;
  stderrLogs: string[];
  postToUserInbox: (payload: Record<string, unknown>, dedupKey?: string) => Promise<{ inboxSeq: number; syncSeq: number }>;
  closeKernel: () => Promise<void>;
  restartKernel: () => Promise<void>;
  cleanup: () => Promise<void>;
}

async function terminateProcessGroup(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid && child.exitCode === null) {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 1500);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  if (pid) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // process group already gone
    }
    if (child.exitCode === null) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function waitForGatewayStarted(
  child: ChildProcess,
  stderrLogs: string[],
  timeoutMs = 20_000,
): Promise<{ url: string }> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new Error(
          `Timed out waiting for gateway.started (${timeoutMs}ms). stdout=${stdoutBuf} stderr=${stderrLogs.join('')}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    const onStdout = (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      for (const line of stdoutBuf.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            event?: string;
            url?: string;
          };
          if (parsed.event === 'gateway.started' && typeof parsed.url === 'string') {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.stdout?.off('data', onStdout);
            child.off('exit', onExit);
            resolve({ url: parsed.url });
            return;
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    };

    const onExit = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new Error(
          `Gateway exited before started (code=${code}, signal=${signal}). stderr=${stderrLogs.join('')}`,
        ),
      );
    };

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', (d: Buffer) => {
      stderrLogs.push(d.toString('utf8'));
    });
    child.once('exit', onExit);
  });
}

async function startFeishuE2eHarness(t: TestContext): Promise<FeishuE2eHarness> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-feishu-e2e-'));
  const stateDbPath = path.join(tmpDir, 'state.db');
  const imStateDbPath = path.join(tmpDir, 'gateway-im-state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const uploadDir = path.join(tmpDir, 'uploads');
  const socketPath = path.join(tmpDir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });

  const mockFeishu = await startMockFeishuServer();
  const kernelDb = openKernelDb(stateDbPath);
  let kernelServer: KernelServer | null = new KernelServer(kernelDb, {
    socketPath,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
  });
  await kernelServer.start();

  const stderrLogs: string[] = [];
  const child = spawn(process.execPath, ['--conditions=@leaf/source', GATEWAY_ENTRY], {
    detached: true,
    env: {
      ...process.env,
      LEAF_GATEWAY_HOST: '127.0.0.1',
      LEAF_GATEWAY_PORT: '0',
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_SETTINGS_PATH: path.join(tmpDir, 'settings.json'),
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_REQUIRE_AUTH: '0',
      LEAF_OUTBOUND_POLL_MS: '40',
      LEAF_FEISHU_APP_ID: 'cli_feishu_e2e',
      LEAF_FEISHU_APP_SECRET: 'sec_feishu_e2e',
      LEAF_FEISHU_API_BASE: mockFeishu.apiBase,
      LEAF_FEISHU_VERIFICATION_TOKEN: VERIFICATION_TOKEN,
      LEAF_FEISHU_INBOUND_MODE: 'webhook',
      LEAF_FEISHU_OWNER_OPEN_ID: 'ou_feishu_e2e_user',
      LEAF_FEISHU_DEFAULT_CHAT_ID: DEFAULT_CHAT_ID,
      LEAF_FEISHU_UPLOAD_ROOTS: uploadDir,
      LEAF_FEISHU_ALERT_WEBHOOK_URL: mockFeishu.alertWebhookUrl,
      LEAF_FEISHU_ALERT_COOLDOWN_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await terminateProcessGroup(child);
    await mockFeishu.close();
    if (kernelServer) {
      const ks = kernelServer;
      kernelServer = null;
      await ks.close();
    }
    try {
      kernelDb.close();
    } catch {
      // already closed
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  t.after(async () => {
    await cleanup();
  });

  const started = await waitForGatewayStarted(child, stderrLogs);

  const postToUserInbox = async (payload: Record<string, unknown>, dedupKey?: string) => {
    const client = new KernelClient(socketPath);
    await client.connect();
    try {
      return await client.request<{ inboxSeq: number; syncSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'agent_message',
          readUrgency: 'now',
          ...(dedupKey ? { dedupKey } : {}),
          payload,
        },
      });
    } finally {
      await client.close();
    }
  };

  return {
    tmpDir,
    stateDbPath,
    imStateDbPath,
    socketPath,
    uploadDir,
    kernelDb,
    get kernelServer() {
      return kernelServer!;
    },
    mockFeishu,
    child,
    url: started.url,
    stderrLogs,
    postToUserInbox,
    async closeKernel() {
      if (kernelServer) {
        const ks = kernelServer;
        kernelServer = null;
        await ks.close();
      }
      try {
        fs.rmSync(socketPath, { force: true });
      } catch {
        // ignore
      }
    },
    async restartKernel() {
      if (!kernelServer) {
        kernelServer = new KernelServer(kernelDb, {
          socketPath,
          groupCommitMs: 1,
          walCheckpointIntervalMs: 0,
        });
        await kernelServer.start();
      }
    },
    cleanup,
  };
}

function makeFeishuWebhookBody(eventId: string, messageId: string, text: string): string {
  return JSON.stringify({
    schema: '2.0',
    header: {
      create_time: String(Date.now()),
      event_id: eventId,
      event_type: 'im.message.receive_v1',
      token: VERIFICATION_TOKEN,
    },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_feishu_e2e_user' } },
      message: {
        message_id: messageId,
        chat_id: DEFAULT_CHAT_ID,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
      },
    },
  });
}

test('Scenario 1: Concurrent duplicate Feishu webhooks dispatch exactly once with SQLite dedup and zero drops', async (t) => {
  const h = await startFeishuE2eHarness(t);
  try {
    assert.ok(h.child.pid && isPidAlive(h.child.pid), 'Gateway process must be alive');

    const distinctEvents = 6;
    const duplicatesPerEvent = 6;
    const requests: Array<Promise<{ eventIdx: number; status: number; body: Record<string, unknown> }>> = [];

    for (let i = 0; i < distinctEvents; i += 1) {
      const rawBody = makeFeishuWebhookBody(`evt_dup_${i}`, `om_dup_${i}`, `concurrent message ${i}`);
      for (let d = 0; d < duplicatesPerEvent; d += 1) {
        requests.push(
          fetch(`${h.url}/api/webhooks/feishu`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: rawBody,
          }).then(async (r) => ({
            eventIdx: i,
            status: r.status,
            body: (await r.json()) as Record<string, unknown>,
          })),
        );
      }
    }

    const results = await Promise.all(requests);
    assert.equal(results.length, distinctEvents * duplicatesPerEvent);

    for (let i = 0; i < distinctEvents; i += 1) {
      const group = results.filter((r) => r.eventIdx === i);
      const dispatched = group.filter(
        (r) => r.status === 200 && r.body.ok === true && typeof r.body.inboxSeq === 'number' && r.body.deduplicated !== true,
      );
      const suppressed = group.filter(
        (r) =>
          (r.status === 200 && r.body.ok === true && r.body.deduplicated === true) ||
          (r.status === 503 && r.body.ok === false && r.body.code === 'EVENT_IN_FLIGHT'),
      );
      assert.equal(dispatched.length, 1, `Event ${i} must dispatch exactly once`);
      assert.equal(
        suppressed.length,
        duplicatesPerEvent - 1,
        `Event ${i} duplicates must return 200 deduplicated:true or 503 EVENT_IN_FLIGHT`,
      );
    }

    const inboxRow = h.kernelDb.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE dedup_key LIKE 'im:local:feishu:om_dup_%'`)
      .get() as { cnt: number };
    assert.equal(inboxRow.cnt, distinctEvents, 'Kernel inbox must contain exactly 1 row per distinct event');

    // Verify SQLite ImStateStore dedup table recorded the keys
    const imStore = new ImStateStore(h.imStateDbPath);
    try {
      for (let i = 0; i < distinctEvents; i += 1) {
        assert.equal(imStore.hasPluginEventDedup('feishu', `evt_dup_${i}`), true, `plugin_event_dedup must persist evt_dup_${i}`);
        assert.equal(imStore.hasPluginEventDedup('feishu', `om_dup_${i}`), true, `plugin_event_dedup must persist om_dup_${i}`);
      }
    } finally {
      imStore.close();
    }
  } finally {
    await h.cleanup();
  }
});

test('Scenario 2: Outbound image/file attachments, long fenced Markdown chunking, and HTTP 429 Retry-After recovery', async (t) => {
  const h = await startFeishuE2eHarness(t);
  try {
    // Prepare real local image and PDF file inside allowed uploadRoots
    const imgPath = path.join(h.uploadDir, 'chart.png');
    const pdfPath = path.join(h.uploadDir, 'summary.pdf');
    fs.writeFileSync(imgPath, MINIMAL_PNG);
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8'));

    // (a) Real local image attachment
    await h.postToUserInbox({
      text: 'Attached chart image',
      attachments: [{ kind: 'image', name: 'chart.png', localPath: imgPath }],
    });

    // (b) Real local file attachment
    await h.postToUserInbox({
      text: 'Attached PDF report',
      attachments: [{ kind: 'file', name: 'summary.pdf', localPath: pdfPath }],
    });

    // (c) Long Markdown (>12,000 chars) with fenced code blocks that must not break fences
    const codeLines = Array.from({ length: 180 }, (_, idx) => `const value_${idx} = "${'x'.repeat(55)}";`).join('\n');
    const longMarkdown = [
      '# Feishu Report',
      '',
      'Intro paragraph before code block.',
      '',
      '```ts',
      codeLines,
      '```',
      '',
      'Closing summary after code block.',
    ].join('\n');
    assert.ok(longMarkdown.length > 12_000, 'Long markdown must exceed single Feishu post chunk limit');
    await h.postToUserInbox({ text: longMarkdown });

    // (d) Simulated HTTP 429 with Retry-After: 1
    h.mockFeishu.armRateLimitOnce('RATE_LIMIT_429_MARKER', 1);
    await h.postToUserInbox({ text: 'RATE_LIMIT_429_MARKER payload must survive 429' });

    // Wait until all user inbox rows are drained
    await waitFor(
      () => {
        const row = h.kernelDb.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'user' AND drained_at IS NULL`)
          .get() as { cnt: number };
        return row.cnt === 0 && h.mockFeishu.messages.some((m) => m.content.includes('RATE_LIMIT_429_MARKER'));
      },
      12_000,
      'all outbound scenarios (image, file, long markdown, 429 retry) to deliver and drain',
    );

    // Assert (a) image upload + image message
    const imgUploads = h.mockFeishu.uploads.filter((u) => u.kind === 'image');
    assert.equal(imgUploads.length, 1, 'Expected 1 /im/v1/images upload');
    assert.ok(imgUploads[0]!.rawBody.includes('chart.png'), 'Image upload multipart must include chart.png');
    const imgMsgs = h.mockFeishu.messages.filter((m) => m.msgType === 'image');
    assert.equal(imgMsgs.length, 1, 'Expected 1 outbound image message');
    assert.equal(JSON.parse(imgMsgs[0]!.content).image_key, imgUploads[0]!.key);

    // Assert (b) file upload + file message
    const fileUploads = h.mockFeishu.uploads.filter((u) => u.kind === 'file');
    assert.equal(fileUploads.length, 1, 'Expected 1 /im/v1/files upload');
    assert.ok(fileUploads[0]!.rawBody.includes('summary.pdf'), 'File upload multipart must include summary.pdf');
    assert.ok(fileUploads[0]!.rawBody.includes('pdf'), 'File upload multipart must infer file_type=pdf');
    const fileMsgs = h.mockFeishu.messages.filter((m) => m.msgType === 'file');
    assert.equal(fileMsgs.length, 1, 'Expected 1 outbound file message');
    assert.equal(JSON.parse(fileMsgs[0]!.content).file_key, fileUploads[0]!.key);

    // Assert (c) long Markdown chunking preserves balanced code fences in every chunk
    const mdChunks = h.mockFeishu.messages
      .filter((m) => m.msgType === 'post')
      .map((m) => {
        const parsed = JSON.parse(m.content) as { zh_cn?: { content?: Array<Array<{ text?: string }>> } };
        return parsed.zh_cn?.content?.[0]?.[0]?.text ?? '';
      })
      .filter((txt) => txt.includes('Feishu Report') || txt.includes('const value_') || txt.includes('Closing summary'));
    assert.ok(mdChunks.length >= 2, `Expected >= 2 markdown chunks, got ${mdChunks.length}`);
    for (let i = 0; i < mdChunks.length; i += 1) {
      const fenceCount = mdChunks[i]!.split('\n').filter((line) => /^\s*```/.test(line)).length;
      assert.equal(
        fenceCount % 2,
        0,
        `Markdown chunk ${i} has unbalanced code fences (count=${fenceCount})`,
      );
    }

    // Assert (d) HTTP 429 Retry-After triggered and recovered cleanly with zero loss
    assert.equal(h.mockFeishu.rateLimitEvents.length, 1, 'Expected exactly 1 simulated 429 response');
    const delivered429 = h.mockFeishu.messages.filter((m) => m.content.includes('RATE_LIMIT_429_MARKER'));
    assert.equal(delivered429.length, 1, '429-retried message must be delivered exactly once');
    const retryElapsedMs = delivered429[0]!.ts - h.mockFeishu.rateLimitEvents[0]!.attemptTs;
    assert.ok(
      retryElapsedMs >= 850,
      `Expected retry after Retry-After: 1s (>=850ms), got ${retryElapsedMs}ms`,
    );
  } finally {
    await h.cleanup();
  }
});

test('Scenario 4: Kernel crash / unreachable UDS returns 503 and emits independent error alert without hanging or crashing gateway', async (t) => {
  const h = await startFeishuE2eHarness(t);
  try {
    // Confirm gateway is healthy before Kernel crash
    const healthBefore = await fetch(`${h.url}/healthz`);
    assert.equal(healthBefore.status, 200);
    await healthBefore.text();

    // Crash/close Kernel UDS while the gateway is running
    await h.closeKernel();

    // Send Feishu inbound webhook while Kernel UDS is unreachable
    const rawBody = makeFeishuWebhookBody('evt_kernel_down_1', 'om_kernel_down_1', 'hello during kernel outage');
    const downRes = await fetch(`${h.url}/api/webhooks/feishu`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    const downJson = (await downRes.json()) as { ok?: boolean; code?: string; error?: string };
    assert.ok(
      downRes.status === 502 || downRes.status === 503,
      `Expected 502/503 when Kernel UDS is unreachable, got ${downRes.status}`,
    );
    assert.equal(downJson.ok, false);
    assert.ok(typeof downJson.code === 'string' && downJson.code.length > 0);

    // Assert independent alert channel emitted an error alert card without needing Kernel UDS
    await waitFor(
      () => h.mockFeishu.alerts.length >= 1,
      5_000,
      'independent Feishu alert webhook to receive Kernel UDS unreachable alert',
    );
    const alertPayload = h.mockFeishu.alerts[0]!.body as {
      msg_type?: string;
      card?: { header?: { title?: { content?: string } } };
    };
    assert.equal(alertPayload.msg_type, 'interactive');
    assert.ok(
      alertPayload.card?.header?.title?.content?.startsWith('异常提醒｜'),
      `Alert card title should start with 异常提醒｜, got: ${JSON.stringify(alertPayload)}`,
    );

    // Gateway must still be alive and responsive on /healthz
    const healthAfter = await fetch(`${h.url}/healthz`);
    assert.equal(healthAfter.status, 200);
    await healthAfter.text();
    assert.ok(h.child.pid && isPidAlive(h.child.pid), 'Gateway process must stay alive during Kernel UDS outage');

    // Restart Kernel and retry the exact same event -> dedup key must have been released so retry succeeds
    await h.restartKernel();
    const retryRes = await fetch(`${h.url}/api/webhooks/feishu`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    const retryJson = (await retryRes.json()) as { ok?: boolean; deduplicated?: boolean; inboxSeq?: number };
    assert.equal(retryRes.status, 200, 'Retry after Kernel recovery must succeed');
    assert.equal(retryJson.ok, true);
    assert.notEqual(retryJson.deduplicated, true, 'Failed 503 webhook must NOT remain committed in dedup store');
    assert.equal(typeof retryJson.inboxSeq, 'number');
  } finally {
    await h.cleanup();
  }
});
