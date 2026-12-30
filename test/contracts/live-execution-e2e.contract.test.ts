// Wave 6 Track B1: Full-Stack Live Execution E2E Contract Suite
// Exercises the REAL full stack (KernelServer over Unix socket + state.db + GatewayServer +
// RunnerLoop + ExecdDaemon/ExecdClient + Lightweight Isolation) across BOTH production execution paths:
//
// PATH 1 — Self-Hosted Harness:
//   1A. Multi-key sequential failover (ProviderKeyPool + createModelProvider over local loopback HTTP):
//       - Turn 1: Primary HTTP 429 + Retry-After -> immediate failover to Backup -> boundary.commit + reply delivered
//       - Turn 2 (during cooldown): 100% stickiness to Backup (ZERO round-robin)
//       - Turn 3 (after cooldown expires): automatic return to Primary (primary stickiness + cache affinity)
//       - Turn 4: Primary Gemini 503 UNAVAILABLE (high demand) -> temporary cooldown (NOT disabled_auth/ban)
//                 -> fails over to Backup -> Turn 5 recovers cleanly back to Primary after cooldown
//   1B. Standard-Protocol External Gateway (Scheme A, zero Magpie runtime coupling):
//       - Standard OpenAI-compatible baseUrl + custom headers -> full RunnerLoop turn -> boundary.commit
//         persists response, real token usage, and zero Leaf-specific gateway assumptions.
//
// PATH 2 — External Worker (delegate:agy via ExecdDaemon/ExecdClient + Lightweight Isolation + Persisted Threshold-1 CB):
//   2A. Lightweight proxy env forwarding (upstreamProxyUrl + NO_PROXY)
//       + real ExecdDaemon/ExecdClient + agy stream-json stub:
//       - Turn 1: Gateway HTTP -> Kernel -> RunnerLoop -> ExecdClient -> agy stub -> persists externalSessionId
//                 (conversationId) + real token usage
//       - Turn 2: Resumes with exact --conversation <id> + verifies reply dedup when worker calls ctx post --end
//   2B. Fatal Ban / 403 Circuit Breaker Across KernelServer Restart:
//       - agy stub emits HTTP 403 / ToS ban (account_fatal) -> threshold-1 engine.halt (ZERO retries, ZERO rotation)
//         + high-priority engine_halt_alert to parent & owner
//       - STOP and RESTART KernelServer on the exact same state.db
//       - Verify delegate:agy actor is STILL blocked with ENGINE_HALTED_FATAL after restart, while a healthy
//         Path-1 API actor on the same restarted KernelServer continues executing turns normally
//       - Call engine.reset -> verify delegate:agy actor resumes cleanly.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createAdmissionController,
  createExecdClient,
  createExecdDaemon,
  type DelegateProvider,
  type ExecdClient,
} from '../../packages/execd/src/index.ts';
import { GatewayServer } from '../../packages/gateway/src/index.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelDb,
} from '../../packages/kernel/src/index.ts';
import { runFixtureTurn } from '../../packages/runner/test/helpers/mock-turn.ts';
import { runTurnLoop } from '../../packages/runner/src/runner-loop.ts';
import {
  createModelProvider,
  ProviderKeyPool,
  type DelegateExecutionRequest,
  type DelegateExecutionResult,
  type DelegateExecutor,
  type EngineHaltAlertEvent,
} from '../../packages/runner/src/index.ts';
import { estimateExactCostCents } from '../../packages/runner/src/pi-core/pi-ai-loader.ts';

const OWNER_PASS = 'e2e-owner-passphrase-2026';

async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const HOST_PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
] as const;

function cleanProcessEnvForExecd(extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env };
  for (const key of HOST_PROXY_ENV_KEYS) {
    delete out[key];
  }
  return { ...out, ...extra };
}

interface FullStackHarness {
  tmpDir: string;
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  db: KernelDb;
  kernel: KernelServer;
  gateway: GatewayServer;
  gatewayUrl: string;
  kc: KernelClient;
  authHeaders: Record<string, string>;
  createIssue(opts: { title: string; assignee: string; project?: string }): Promise<string>;
  sayOnIssue(issueId: string, text: string, to?: string): Promise<Record<string, unknown>>;
  restartKernel(newSocketName?: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function createFullStackHarness(prefix: string): Promise<FullStackHarness> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  let socketPath = path.join(tmpDir, 'kernel.sock');

  let db = openKernelDb(dbPath);
  let kernel = new KernelServer(db, {
    socketPath,
    tracesDir,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
  });
  await kernel.start();

  let gateway = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    requireAuth: true,
    authPassphrase: OWNER_PASS,
    sessionSecret: 'live-e2e-hmac-secret',
    ssePollMs: 15,
    sseHeartbeatMs: 10_000,
  });
  let addr = await gateway.start();

  let kc = new KernelClient(socketPath);
  await kc.connect();

  await kc.request({
    op: 'actor.upsert',
    actor: {
      id: 'root',
      kind: 'root',
      name: 'root',
      model: 'gemini-4-neon',
      workDir: tmpDir,
      budgetCents: -1,
      status: 'idle',
    },
  });

  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${OWNER_PASS}`,
  };

  const harness: FullStackHarness = {
    tmpDir,
    dbPath,
    tracesDir,
    get socketPath() {
      return socketPath;
    },
    get db() {
      return db;
    },
    get kernel() {
      return kernel;
    },
    get gateway() {
      return gateway;
    },
    get gatewayUrl() {
      return addr.url;
    },
    get kc() {
      return kc;
    },
    authHeaders,

    async createIssue(opts) {
      const res = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: opts.title,
          project: opts.project ?? 'proj-e2e',
          assignee: opts.assignee,
        }),
      });
      assert.equal(res.status, 201, `createIssue failed: ${JSON.stringify(res.body)}`);
      return (res.body.issue as Record<string, unknown>).id as string;
    },

    async sayOnIssue(issueId, text, to) {
      const res = await fetchJson(`${addr.url}/api/issues/${issueId}/say`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text, ...(to ? { to } : {}) }),
      });
      assert.equal(res.status, 200, `sayOnIssue failed: ${JSON.stringify(res.body)}`);
      return res.body;
    },

    async restartKernel(newSocketName = 'kernel-restarted.sock') {
      await kc.close();
      await gateway.close();
      await kernel.close();
      db.close();

      socketPath = path.join(tmpDir, newSocketName);
      db = openKernelDb(dbPath);
      kernel = new KernelServer(db, {
        socketPath,
        tracesDir,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
      });
      await kernel.start();

      gateway = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        requireAuth: true,
        authPassphrase: OWNER_PASS,
        sessionSecret: 'live-e2e-hmac-secret',
        ssePollMs: 15,
        sseHeartbeatMs: 10_000,
      });
      addr = await gateway.start();

      kc = new KernelClient(socketPath);
      await kc.connect();
    },

    async cleanup() {
      await kc.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try {
        db.close();
      } catch {
        // already closed
      }
      await fsp.rm(tmpDir, { recursive: true, force: true });
    },
  };

  return harness;
}

/**
 * Bridges RunnerLoop's `DelegateExecutor` contract (`DelegateExecutionRequest` / `DelegateExecutionResult`)
 * onto a real `ExecdClient` (`runDelegate` / `cancelDelegate`) over Unix socket.
 * Note: RunnerLoop's `delegate-runner.ts` currently sends `{ cwd, externalSessionId, signal }` whereas
 * `ExecdClient.runDelegate` expects `{ worktreeRoot, conversationId }` + `signal` as 3rd arg and returns
 * `{ conversationId, accountFatal: { message, code, statusCode } }`.
 */
function createExecdDelegateBridge(
  client: ExecdClient,
  opts: {
    worktreeRoot: string;
    runtimeEnv?: Record<string, string>;
    upstreamProxyUrl?: string;
  },
): DelegateExecutor {
  const activeRunIdByActor = new Map<string, string>();
  return {
    async runDelegate(req: DelegateExecutionRequest): Promise<DelegateExecutionResult> {
      const runId = `del-${req.actorId}-${req.turnId}`;
      activeRunIdByActor.set(req.actorId, runId);
      try {
        const res = await client.runDelegate(
          {
            runId,
            provider: req.provider as DelegateProvider,
            prompt: req.prompt,
            worktreeRoot: opts.worktreeRoot,
            workDir: req.cwd,
            actorId: req.actorId,
            conversationId: req.externalSessionId ?? undefined,
            ephemeralHome: true,
            runtimeEnv: opts.runtimeEnv,
            ...(opts.upstreamProxyUrl ? { upstreamProxyUrl: opts.upstreamProxyUrl } : {}),
          },
          undefined,
          req.signal,
        );
        return {
          exitCode: res.exitCode,
          signal: res.signal,
          timedOut: res.timedOut,
          aborted: res.aborted,
          durationMs: res.durationMs,
          text: res.finalText ?? res.text,
          stderr: res.stderr,
          externalSessionId: res.conversationId ?? null,
          usage: res.usage
            ? {
                inputTokens: res.usage.inputTokens ?? 0,
                outputTokens: res.usage.outputTokens ?? 0,
                cacheReadTokens: res.usage.cacheReadTokens,
                cacheWriteTokens: res.usage.cacheWriteTokens,
              }
            : undefined,
          accountFatal: res.accountFatal
            ? {
                reason: res.accountFatal.message,
                errorCode: res.accountFatal.code ?? `HTTP_${res.accountFatal.statusCode ?? 403}`,
                httpStatus: res.accountFatal.statusCode,
              }
            : null,
          events: res.events as unknown as readonly Record<string, unknown>[],
        };
      } finally {
        if (activeRunIdByActor.get(req.actorId) === runId) {
          activeRunIdByActor.delete(req.actorId);
        }
      }
    },
    async cancelDelegate(actorId: string, reason?: string): Promise<void> {
      const runId = activeRunIdByActor.get(actorId);
      if (runId) {
        await client.cancelDelegate(runId, reason);
      }
    },
  };
}

// ============================================================================
// PATH 1 — Self-Hosted Harness (Multi-Key Failover + External Gateway)
// ============================================================================
describe('Wave 6 Track B1 Path 1: Self-Hosted Harness (Multi-Key Failover + External Gateway)', () => {
  it('1A: multi-key sequential failover on 429+Retry-After, backup stickiness during cooldown, auto-return to primary, and Gemini 503 UNAVAILABLE temporary cooldown + recovery', async () => {
    const h = await createFullStackHarness('leaf-b1-path1a-');

    const PRIMARY_KEY = 'AI' + 'zaSy-e2e-primary-key-1111';
    const BACKUP_KEY = 'AI' + 'zaSy-e2e-backup-key-2222';
    const receivedKeys: string[] = [];
    let primaryBehavior: 'ok' | '429' | '503_high_demand' = '429';
    let turnCounter = 0;

    const mockGemini = await startHttpServer((req, res) => {
      const apiKey = String(req.headers['x-goog-api-key'] ?? '');
      receivedKeys.push(apiKey);
      req.resume();
      req.on('end', () => {
        if (apiKey === PRIMARY_KEY && primaryBehavior === '429') {
          res.writeHead(429, {
            'content-type': 'application/json',
            'retry-after': '15',
          });
          res.end(
            JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Rate limit exceeded. Retry in 15s.',
                details: [{ retryDelay: '15s' }],
              },
            }),
          );
          return;
        }

        if (apiKey === PRIMARY_KEY && primaryBehavior === '503_high_demand') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                code: 503,
                message:
                  'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.',
                status: 'UNAVAILABLE',
              },
            }),
          );
          return;
        }

        turnCounter += 1;
        const slotTag = apiKey === PRIMARY_KEY ? 'primary' : 'backup';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunks = [
          {
            candidates: [
              {
                content: { parts: [{ text: `reply-${turnCounter} via ${slotTag}` }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 35 },
          },
        ];
        for (const chunk of chunks) {
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        res.end();
      });
    });

    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-api-1a',
          kind: 'worker',
          name: 'api-worker-1a',
          parentId: 'root',
          projectId: 'proj-e2e',
          model: 'gemini-4-neon',
          workDir: h.tmpDir,
          budgetCents: 10_000,
          status: 'idle',
        },
      });

      const issueId = await h.createIssue({
        title: 'Path 1A Multi-Key Failover E2E',
        assignee: 'worker-api-1a',
      });

      let clock = 1_750_000_000_000;
      const pool = new ProviderKeyPool({
        provider: 'aistudio',
        now: () => clock,
        defaultCooldownMs: 30_000,
        transportCooldownMs: 10_000,
        slots: [
          { id: 'primary', apiKey: PRIMARY_KEY },
          { id: 'backup', apiKey: BACKUP_KEY },
        ],
      });

      const provider = createModelProvider({
        kind: 'gemini',
        baseUrl: mockGemini.baseUrl,
        keyPool: pool,
      });

      // Turn 1: User posts via Gateway HTTP -> Primary returns 429 + Retry-After: 15 -> immediate failover to Backup
      await h.sayOnIssue(issueId, 'Turn 1: trigger 429 failover');
      const t1 = await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'worker-api-1a',
        sessionId: 'sess-1a',
        provider,
        tools: [],
      });
      assert.equal(t1.status, 'completed');
      assert.equal(t1.finalReplyText, 'reply-1 via backup');
      assert.equal(t1.drainedInboxSeqs.length, 1);
      assert.deepEqual(receivedKeys, [PRIMARY_KEY, BACKUP_KEY]);

      const snap1 = pool.snapshot();
      assert.equal(snap1.slots[0]!.id, 'primary');
      assert.equal(snap1.slots[0]!.state, 'cooldown');
      assert.equal(snap1.slots[0]!.cooldownRemainingMs, 15_000);
      assert.equal(snap1.activeSlotId, 'backup');

      // Verify reply persisted in state.db via boundary.commit
      const persistedT1 = h.db.raw
        .prepare("SELECT summary FROM messages_meta WHERE actor_id = 'worker-api-1a' AND role = 'assistant' ORDER BY id DESC LIMIT 1")
        .get() as { summary: string };
      assert.equal(persistedT1.summary, 'reply-1 via backup');

      // Turn 2 (during cooldown, t + 5s): Traffic sticks 100% to Backup (ZERO round-robin)
      clock += 5_000;
      await h.sayOnIssue(issueId, 'Turn 2: verify backup stickiness during cooldown');
      const t2 = await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'worker-api-1a',
        sessionId: 'sess-1a',
        initialBatchSeq: t1.committedSeq,
        provider,
        tools: [],
      });
      assert.equal(t2.status, 'completed');
      assert.equal(t2.finalReplyText, 'reply-2 via backup');
      assert.deepEqual(receivedKeys, [PRIMARY_KEY, BACKUP_KEY, BACKUP_KEY]);

      // Turn 3 (after cooldown expires, t + 11s -> total 16s > 15s): Traffic automatically returns to Primary
      clock += 11_000;
      primaryBehavior = 'ok';
      await h.sayOnIssue(issueId, 'Turn 3: verify automatic return to primary');
      const t3 = await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'worker-api-1a',
        sessionId: 'sess-1a',
        initialBatchSeq: t2.committedSeq,
        provider,
        tools: [],
      });
      assert.equal(t3.status, 'completed');
      assert.equal(t3.finalReplyText, 'reply-3 via primary');
      assert.deepEqual(receivedKeys, [PRIMARY_KEY, BACKUP_KEY, BACKUP_KEY, PRIMARY_KEY]);
      assert.equal(pool.snapshot().slots[0]!.state, 'active');
      assert.equal(pool.snapshot().activeSlotId, 'primary');

      // Turn 4: Primary returns Gemini 503 UNAVAILABLE (high demand) -> temporary cooldown (NOT disabled_auth/ban) -> Backup
      primaryBehavior = '503_high_demand';
      await h.sayOnIssue(issueId, 'Turn 4: trigger Gemini 503 UNAVAILABLE high demand');
      const t4 = await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'worker-api-1a',
        sessionId: 'sess-1a',
        initialBatchSeq: t3.committedSeq,
        provider,
        tools: [],
      });
      assert.equal(t4.status, 'completed');
      assert.equal(t4.finalReplyText, 'reply-4 via backup');
      assert.deepEqual(receivedKeys, [
        PRIMARY_KEY,
        BACKUP_KEY,
        BACKUP_KEY,
        PRIMARY_KEY,
        PRIMARY_KEY,
        BACKUP_KEY,
      ]);

      const snapAfter503 = pool.snapshot();
      assert.equal(snapAfter503.slots[0]!.state, 'cooldown', 'Gemini 503 UNAVAILABLE must enter temporary cooldown, NOT disabled_auth/ban');
      assert.notEqual(snapAfter503.slots[0]!.state, 'disabled_auth');
      assert.notEqual(snapAfter503.slots[0]!.state, 'disabled_revoked');
      assert.ok(snapAfter503.slots[0]!.cooldownRemainingMs >= 10_000);

      // Turn 5: After 503 cooldown expires -> recovers cleanly back to Primary
      clock += snapAfter503.slots[0]!.cooldownRemainingMs + 1_000;
      primaryBehavior = 'ok';
      await h.sayOnIssue(issueId, 'Turn 5: verify recovery back to primary after 503 cooldown');
      const t5 = await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'worker-api-1a',
        sessionId: 'sess-1a',
        initialBatchSeq: t4.committedSeq,
        provider,
        tools: [],
      });
      assert.equal(t5.status, 'completed');
      assert.equal(t5.finalReplyText, 'reply-5 via primary');
      assert.equal(pool.snapshot().slots[0]!.state, 'active');
      assert.equal(pool.snapshot().activeSlotId, 'primary');
    } finally {
      await mockGemini.close();
      await h.cleanup();
    }
  });

  it('1B: standard-protocol external gateway (Scheme A, OpenAI-compatible baseUrl + custom headers, zero Magpie coupling)', async () => {
    const h = await createFullStackHarness('leaf-b1-path1b-');
    const capturedRequests: Array<{
      url: string;
      headers: http.IncomingHttpHeaders;
      body: Record<string, unknown>;
    }> = [];

    const mockExtGateway = await startHttpServer((req, res) => {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        capturedRequests.push({
          url: req.url ?? '',
          headers: req.headers,
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-ext-gw-1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'Scheme A external gateway reply' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 210, completion_tokens: 48, total_tokens: 258 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-ext-gw',
          kind: 'worker',
          name: 'ext-gw-worker',
          parentId: 'root',
          projectId: 'proj-e2e',
          model: 'gpt-4o-mini',
          workDir: h.tmpDir,
          budgetCents: 10_000,
          status: 'idle',
        },
      });

      const issueId = await h.createIssue({
        title: 'Path 1B Standard External Gateway E2E',
        assignee: 'worker-ext-gw',
      });

      const provider = createModelProvider({
        kind: 'openai',
        apiMode: 'chat',
        baseUrl: `${mockExtGateway.baseUrl}/v1`,
        apiKey: 'sk-standard-ext-gw-key-9999',
        headers: {
          'X-Tenant-Id': 'tenant-scheme-a',
          'X-Gateway-Route': 'standard-openai-compat',
        },
        retry: false,
      });

      await h.sayOnIssue(issueId, 'Verify standard OpenAI-compatible external gateway turn');

      const summary = await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'worker-ext-gw',
        sessionId: 'sess-1b',
        provider,
        tools: [],
      });

      assert.equal(summary.status, 'completed');
      assert.equal(summary.finalReplyText, 'Scheme A external gateway reply');
      assert.equal(summary.drainedInboxSeqs.length, 1);

      // Verify standard OpenAI-compatible HTTP wire contract + custom headers + zero Leaf/Magpie headers
      assert.equal(capturedRequests.length, 1);
      const req0 = capturedRequests[0]!;
      assert.equal(req0.url, '/v1/chat/completions');
      assert.equal(req0.headers.authorization, 'Bearer sk-standard-ext-gw-key-9999');
      assert.equal(req0.headers['x-tenant-id'], 'tenant-scheme-a');
      assert.equal(req0.headers['x-gateway-route'], 'standard-openai-compat');
      assert.equal(req0.body.model, 'gpt-4o-mini');
      const headerNames = Object.keys(req0.headers).map((k) => k.toLowerCase());
      assert.equal(
        headerNames.some((k) => k.includes('magpie') || k.includes('leaf')),
        false,
        `expected zero Leaf/Magpie-specific headers, got: ${headerNames.join(', ')}`,
      );

      // Verify boundary.commit persisted response and real token usage
      const msgRow = h.db.raw
        .prepare("SELECT summary, token_count, cost_cents FROM messages_meta WHERE actor_id = 'worker-ext-gw' AND role = 'assistant' ORDER BY id DESC LIMIT 1")
        .get() as { summary: string; token_count: number; cost_cents: number };
      assert.equal(msgRow.summary, 'Scheme A external gateway reply');
      assert.ok(msgRow.token_count >= 48, `expected real token usage persisted, got ${msgRow.token_count}`);
      // loopback baseUrl (127.0.0.1) is local-free (cost_cents = 0, no artificial $0.01 floor),
      // while the same model/token usage against a non-loopback external gateway prices positively.
      assert.equal(msgRow.cost_cents, 0, `expected loopback endpoint cost_cents === 0, got ${msgRow.cost_cents}`);
      const remoteExactCost = estimateExactCostCents('openai', 'gpt-4o-mini', 210, 48, {
        baseUrl: 'https://gateway.example.com/v1',
      });
      assert.ok(remoteExactCost > 0, `expected positive fractional cost for non-loopback gateway, got ${remoteExactCost}`);
    } finally {
      await mockExtGateway.close();
      await h.cleanup();
    }
  });
});

// ============================================================================
// PATH 2 — External Worker (delegate:agy + Execd + Lightweight Isolation + Persisted CB)
// ============================================================================
describe('Wave 6 Track B1 Path 2: External Worker (delegate:agy via ExecdClient + Lightweight Isolation + Persisted Engine CB)', () => {
  it('2A: real ExecdDaemon + ExecdClient + lightweight proxy env forwarding + agy stub (externalSessionId resume + ctx post --end dedup)', async () => {
    const h = await createFullStackHarness('leaf-b1-path2a-');
    const execdSock = path.join(h.tmpDir, 'execd.sock');
    const worktree = path.join(h.tmpDir, 'worktree');
    const fakeCgroupRoot = path.join(h.tmpDir, 'cgroup');
    const cgroupState = path.join(h.tmpDir, 'cgroups.json');
    const stubPath = path.join(h.tmpDir, 'agy-stub-2a.mjs');
    const captureLogPath = path.join(h.tmpDir, 'agy-2a-captures.jsonl');

    await fsp.mkdir(worktree, { recursive: true });
    await fsp.mkdir(fakeCgroupRoot, { recursive: true });

    // Full stack Gateway -> Kernel -> RunnerLoop -> ExecdClient -> ExecdDaemon (lightweight isolation) -> agy stub
    const stubScript = `#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';

const args = process.argv.slice(2);
const convIdx = args.includes('--resume') ? args.indexOf('--resume') : args.indexOf('--conversation');
const receivedConversationId = convIdx >= 0 ? args[convIdx + 1] : null;
const capture = {
  args,
  receivedConversationId,
  httpsProxy: process.env.HTTPS_PROXY || '',
  noProxy: process.env.NO_PROXY ?? null,
  kernelSock: process.env.LEAF_KERNEL_SOCK || '',
  actorId: process.env.LEAF_ACTOR_ID || '',
};
fs.appendFileSync(${JSON.stringify(captureLogPath)}, JSON.stringify(capture) + '\\n');

if (!receivedConversationId) {
  // Turn 1: emit session conversationId + text deltas + real token usage
  console.log(JSON.stringify({ type: 'session', conversationId: 'conv-agy-e2e-777' }));
  console.log(JSON.stringify({ type: 'text_delta', text: 'Turn 1 ' }));
  console.log(JSON.stringify({ type: 'text_delta', text: 'completed by agy stub.' }));
  console.log(JSON.stringify({
    type: 'result',
    result: 'Turn 1 completed by agy stub.',
    conversationId: 'conv-agy-e2e-777',
    usage: { input_tokens: 420, output_tokens: 135, total_tokens: 555 },
  }));
  process.exit(0);
}

// Turn 2: simulate worker calling \`ctx post --end\` via WorkerCapabilityProxy / kernel Unix socket BEFORE emitting redundant stdout
async function postCtxEnd() {
  const sockPath = process.env.LEAF_CTX_PROXY_SOCK || process.env.LEAF_KERNEL_SOCK;
  if (!sockPath) throw new Error('missing LEAF_CTX_PROXY_SOCK / LEAF_KERNEL_SOCK');
  await new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    sock.setEncoding('utf8');
    let buf = '';
    sock.once('error', reject);
    sock.on('connect', () => {
      const frame = JSON.stringify({
        id: 'ctx-end-1',
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: process.env.LEAF_ACTOR_ID || 'w-agy-2a',
          kind: 'message',
          readUrgency: 'now',
          payload: { text: 'Authoritative Turn 2 result via ctx post --end', end: true },
        },
      }) + '\\n';
      sock.write(frame);
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.includes('\\n')) {
        sock.end();
        resolve();
      }
    });
  });
}

await postCtxEnd();
console.log(JSON.stringify({ type: 'session', conversationId: receivedConversationId }));
console.log(JSON.stringify({
  type: 'result',
  result: 'REDUNDANT_STDOUT_MUST_BE_DEDUPLICATED',
  conversationId: receivedConversationId,
  usage: { input_tokens: 180, output_tokens: 60, total_tokens: 240 },
}));
`;
    await fsp.writeFile(stubPath, stubScript, { mode: 0o755 });

    const admission = createAdmissionController({
      platform: 'linux',
      cgroupRoot: fakeCgroupRoot,
      stateFilePath: cgroupState,
      maxConcurrency: 4,
    });
    const execdDaemon = createExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      admission,
      env: cleanProcessEnvForExecd({
        LEAF_DELEGATE_AGY_BIN: stubPath,
        LEAF_HARNESS_DRIVER: 'agy-stream-json',
      }),
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      await execdDaemon.start();

      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-agy-2a',
          kind: 'worker',
          name: 'agy-worker-2a',
          parentId: 'root',
          projectId: 'proj-e2e',
          model: 'delegate:agy',
          workDir: worktree,
          budgetCents: 10_000,
          status: 'idle',
        },
      });

      const issueId = await h.createIssue({
        title: 'Path 2A delegate:agy E2E',
        assignee: 'w-agy-2a',
      });

      const delegateExecutor = createExecdDelegateBridge(execdClient, {
        worktreeRoot: worktree,
        runtimeEnv: {
          LEAF_KERNEL_SOCK: h.socketPath,
          LEAF_ACTOR_ID: 'w-agy-2a',
        },
        upstreamProxyUrl: 'http://127.0.0.1:18888',
      });

      // Turn 1: Gateway HTTP -> Kernel -> RunnerLoop -> ExecdClient -> ExecdDaemon -> agy stub
      await h.sayOnIssue(issueId, 'Turn 1: run agy worker');
      const turn1 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'w-agy-2a',
        sessionId: 'sess-2a-1',
        delegateExecutor,
        requireSandboxedDelegate: true,
      });

      assert.equal(turn1.status, 'completed');
      assert.equal(turn1.externalSessionId, 'conv-agy-e2e-777');
      assert.equal(turn1.usage?.inputTokens, 420);
      assert.equal(turn1.usage?.outputTokens, 135);
      assert.equal(turn1.finalReplyText, 'Turn 1 completed by agy stub.');

      // Verify SQLite messages_meta persisted externalSessionId & real token usage
      const metaRow = h.db.raw
        .prepare("SELECT meta, token_count FROM messages_meta WHERE actor_id = 'w-agy-2a' ORDER BY id DESC LIMIT 1")
        .get() as { meta: string; token_count: number };
      const meta = JSON.parse(metaRow.meta) as Record<string, unknown>;
      assert.equal(meta.externalSessionId, 'conv-agy-e2e-777');
      assert.equal(meta.conversationId, 'conv-agy-e2e-777');
      assert.equal(meta.inputTokens, 420);
      assert.equal(meta.outputTokens, 135);
      assert.equal(metaRow.token_count, 135);

      // Verify parent 'root' received Turn 1 reply
      const rootMsgsAfterT1 = h.db.raw
        .prepare("SELECT payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'w-agy-2a' ORDER BY seq ASC")
        .all() as Array<{ payload: string }>;
      assert.equal(rootMsgsAfterT1.length, 1);
      assert.match(rootMsgsAfterT1[0]!.payload, /Turn 1 completed by agy stub\./);

      // Turn 2: Resumes with exact --conversation conv-agy-e2e-777 AND deduplicates reply after ctx post --end
      await h.sayOnIssue(issueId, 'Turn 2: resume conversation and post with ctx post --end');
      const turn2 = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'w-agy-2a',
        sessionId: 'sess-2a-2',
        delegateExecutor,
        requireSandboxedDelegate: true,
      });

      assert.equal(turn2.status, 'completed');
      assert.equal(turn2.externalSessionId, 'conv-agy-e2e-777');

      // Verify agy stub captures: Turn 1 had upstreamProxyUrl injected as HTTPS_PROXY + NO_PROXY, Turn 2 received exact --conversation
      const captures = (await fsp.readFile(captureLogPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as {
          args: string[];
          receivedConversationId: string | null;
          httpsProxy: string;
          noProxy: string | null;
        });
      assert.equal(captures.length, 2);
      assert.equal(captures[0]!.httpsProxy, 'http://127.0.0.1:18888', 'ExecdDaemon must forward configured upstreamProxyUrl as HTTPS_PROXY');
      assert.equal(captures[0]!.noProxy, '127.0.0.1,localhost');
      assert.equal(captures[0]!.receivedConversationId, null);
      assert.equal(captures[1]!.receivedConversationId, 'conv-agy-e2e-777');
      assert.equal(captures[1]!.args.includes('--resume') || captures[1]!.args.includes('--conversation'), true);

      // Verify reply dedup: root should have ONLY 2 messages total (1 from Turn 1 + 1 from Turn 2 ctx post --end)
      const rootMsgsAfterT2 = h.db.raw
        .prepare("SELECT payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'w-agy-2a' ORDER BY seq ASC")
        .all() as Array<{ payload: string }>;
      assert.equal(rootMsgsAfterT2.length, 2, 'expected exactly 1 message for Turn 2 (no stdout double-post)');
      assert.match(rootMsgsAfterT2[1]!.payload, /Authoritative Turn 2 result via ctx post --end/);
      assert.doesNotMatch(rootMsgsAfterT2[1]!.payload, /REDUNDANT_STDOUT_MUST_BE_DEDUPLICATED/);
    } finally {
      await execdClient.close().catch(() => {});
      await execdDaemon.close('test_done').catch(() => {});
      await h.cleanup();
    }
  });

  it('2B: threshold-1 403/ToS ban trips engine.halt with ZERO retries, survives KernelServer restart while Path-1 API actor keeps running, and recovers on engine.reset', async () => {
    const h = await createFullStackHarness('leaf-b1-path2b-');
    const execdSock = path.join(h.tmpDir, 'execd-2b.sock');
    const worktree = path.join(h.tmpDir, 'worktree-2b');
    const fakeCgroupRoot = path.join(h.tmpDir, 'cgroup-2b');
    const cgroupState = path.join(h.tmpDir, 'cgroups-2b.json');
    const stubPath = path.join(h.tmpDir, 'agy-stub-2b.mjs');
    const modeFile = path.join(h.tmpDir, 'agy-2b-mode.txt');
    const invokeCountFile = path.join(h.tmpDir, 'agy-2b-invocations.txt');

    await fsp.mkdir(worktree, { recursive: true });
    await fsp.mkdir(fakeCgroupRoot, { recursive: true });
    await fsp.writeFile(modeFile, 'fatal_403', 'utf8');
    await fsp.writeFile(invokeCountFile, '', 'utf8');

    const stubScript = `#!/usr/bin/env node
import fs from 'node:fs';

fs.appendFileSync(${JSON.stringify(invokeCountFile)}, '1\\n');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'fatal_403') {
  console.log(JSON.stringify({
    type: 'error',
    status: 403,
    code: 'HTTP_403_TOS_BAN',
    message: 'HTTP 403 PERMISSION_DENIED: Terms of Service violation / account banned',
  }));
  console.error('HTTP 403 PERMISSION_DENIED: Terms of Service violation / account banned');
  process.exit(1);
}
console.log(JSON.stringify({ type: 'session', conversationId: 'conv-agy-recovered-1' }));
console.log(JSON.stringify({
  type: 'result',
  result: 'Recovered cleanly after engine.reset',
  conversationId: 'conv-agy-recovered-1',
  usage: { input_tokens: 90, output_tokens: 25, total_tokens: 115 },
}));
`;
    await fsp.writeFile(stubPath, stubScript, { mode: 0o755 });

    // Local mock OpenAI-compatible server for the healthy Path-1 API actor
    const mockHealthyApi = await startHttpServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-healthy-api-1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'Healthy Path-1 API actor unaffected' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    const admission = createAdmissionController({
      platform: 'linux',
      cgroupRoot: fakeCgroupRoot,
      stateFilePath: cgroupState,
      maxConcurrency: 4,
    });
    const execdDaemon = createExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      admission,
      env: cleanProcessEnvForExecd({
        LEAF_DELEGATE_AGY_BIN: stubPath,
        LEAF_HARNESS_DRIVER: 'agy-stream-json',
      }),
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    const countStubInvocations = (): number => {
      const raw = fs.readFileSync(invokeCountFile, 'utf8').trim();
      return raw ? raw.split('\n').length : 0;
    };

    try {
      await execdDaemon.start();

      for (const actor of [
        {
          id: 'w-agy-trip',
          kind: 'worker' as const,
          name: 'agy-trip',
          parentId: 'root',
          projectId: 'proj-e2e',
          model: 'delegate:agy',
          workDir: worktree,
          budgetCents: 10_000,
          status: 'idle',
        },
        {
          id: 'w-agy-next',
          kind: 'worker' as const,
          name: 'agy-next',
          parentId: 'root',
          projectId: 'proj-e2e',
          model: 'delegate:agy',
          workDir: worktree,
          budgetCents: 10_000,
          status: 'idle',
        },
        {
          id: 'worker-healthy-api',
          kind: 'worker' as const,
          name: 'healthy-api-worker',
          parentId: 'root',
          projectId: 'proj-e2e',
          model: 'gpt-4o-mini',
          workDir: h.tmpDir,
          budgetCents: 10_000,
          status: 'idle',
        },
      ]) {
        await h.kc.request({ op: 'actor.upsert', actor });
      }

      const agyIssueId = await h.createIssue({ title: 'Path 2B Fatal CB', assignee: 'w-agy-trip' });
      const apiIssueId = await h.createIssue({ title: 'Path 2B Healthy API', assignee: 'worker-healthy-api' });

      const delegateExecutor = createExecdDelegateBridge(execdClient, { worktreeRoot: worktree });
      const alerts: EngineHaltAlertEvent[] = [];

      // Step 1: Post message to w-agy-trip -> stub emits 403/ToS ban -> threshold-1 engine.halt (ZERO retries)
      await h.sayOnIssue(agyIssueId, 'Trigger fatal 403 ToS ban', 'w-agy-trip');
      const fatalSummary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'w-agy-trip',
        sessionId: 'sess-2b-fatal',
        delegateExecutor,
        requireSandboxedDelegate: true,
        onEngineHaltAlert: (a) => alerts.push(a),
      });

      assert.equal(countStubInvocations(), 1, 'ZERO retries: agy stub must be invoked strictly once');
      assert.equal(fatalSummary.status, 'failed');
      assert.match(fatalSummary.reason ?? '', /account_fatal/);

      // Verify high-priority engine_halt_alert emitted to callback, parent ('root'), and owner ('user')
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]!.engine, 'delegate:agy');
      assert.equal(alerts[0]!.actorId, 'w-agy-trip');

      const rootAlerts = h.db.raw
        .prepare("SELECT kind, payload FROM inbox WHERE target_actor_id = 'root' AND kind = 'engine_halt_alert'")
        .all() as Array<{ kind: string; payload: string }>;
      const userAlerts = h.db.raw
        .prepare("SELECT kind, payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'engine_halt_alert'")
        .all() as Array<{ kind: string; payload: string }>;
      assert.equal(rootAlerts.length, 1);
      assert.equal(userAlerts.length, 1);
      assert.equal(JSON.parse(userAlerts[0]!.payload).priority, 'high');

      // Verify engine.status is halted_fatal BEFORE restart
      const preRestartStatus = await h.kc.request<{ engine: string; state: string }>({
        op: 'engine.status',
        engine: 'delegate:agy',
      });
      assert.equal(preRestartStatus.state, 'halted_fatal');

      // Step 2: STOP and RESTART KernelServer on the EXACT SAME state.db!
      await h.restartKernel('kernel-2b-restarted.sock');

      const postRestartStatus = await h.kc.request<{ engine: string; state: string }>({
        op: 'engine.status',
        engine: 'delegate:agy',
      });
      assert.equal(postRestartStatus.state, 'halted_fatal', 'halted_fatal MUST persist across KernelServer restart');

      // Step 3: Verify delegate:agy actor is STILL blocked with ENGINE_HALTED_FATAL after restart (stub never called)
      await h.sayOnIssue(agyIssueId, 'Attempt agy turn after KernelServer restart', 'w-agy-next');
      const blockedAfterRestart = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'w-agy-next',
        sessionId: 'sess-2b-blocked',
        delegateExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(blockedAfterRestart.status, 'blocked');
      assert.match(blockedAfterRestart.reason ?? '', /ENGINE_HALTED_FATAL/);
      assert.equal(countStubInvocations(), 1, 'agy stub MUST NOT be invoked while engine is halted_fatal');

      // Step 4: Healthy Path-1 API actor on the exact same restarted KernelServer executes normally!
      const healthyApiProvider = createModelProvider({
        kind: 'openai',
        apiMode: 'chat',
        baseUrl: `${mockHealthyApi.baseUrl}/v1`,
        apiKey: 'sk-healthy-api-key',
        retry: false,
      });
      await h.sayOnIssue(apiIssueId, 'Healthy Path-1 API turn while delegate:agy is halted');
      const healthySummary = await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'worker-healthy-api',
        sessionId: 'sess-2b-healthy-api',
        provider: healthyApiProvider,
        tools: [],
      });
      assert.equal(healthySummary.status, 'completed');
      assert.equal(healthySummary.finalReplyText, 'Healthy Path-1 API actor unaffected');

      // Step 5: Call engine.reset -> verify Master-only selective resume holds w-agy-next
      // (preventing thundering-herd auto-resume), and after explicit actor.resume it completes cleanly!
      const resetRes = await h.kc.request<{ engine: string; state: string; previousState: string }>({
        op: 'engine.reset',
        engine: 'delegate:agy',
        reason: 'operator verified account restored in E2E test',
      });
      assert.equal(resetRes.state, 'healthy');
      assert.equal(resetRes.previousState, 'halted_fatal');

      const heldRow = h.db.raw
        .prepare("SELECT status FROM actors WHERE id = 'w-agy-next'")
        .get() as { status: string };
      assert.equal(heldRow.status, 'held', 'engine.reset must hold pending non-root actors until Master resumes');

      await h.kc.request({ op: 'actor.resume', actorId: 'w-agy-next' });
      await fsp.writeFile(modeFile, 'healthy', 'utf8');
      const resumedSummary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.socketPath,
        actorId: 'w-agy-next',
        sessionId: 'sess-2b-resumed',
        delegateExecutor,
        requireSandboxedDelegate: true,
      });
      assert.equal(resumedSummary.status, 'completed');
      assert.equal(resumedSummary.finalReplyText, 'Recovered cleanly after engine.reset');
      assert.equal(resumedSummary.externalSessionId, 'conv-agy-recovered-1');
      assert.equal(countStubInvocations(), 2);
    } finally {
      await mockHealthyApi.close();
      await execdClient.close().catch(() => {});
      await execdDaemon.close('test_done').catch(() => {});
      await h.cleanup();
    }
  });
});
