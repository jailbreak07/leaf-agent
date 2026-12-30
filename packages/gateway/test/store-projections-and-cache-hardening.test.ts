import { queryActiveDeliverables } from '../../store/src/index.ts';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, describe, it } from 'node:test';
import { FeishuAdapter } from '../../adapter-feishu/src/index.ts';
import { sanitizeFileToken } from '../../adapter-feishu/src/message-parser.ts';
import { KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { backfillDeliverablesIfNeeded } from '../../kernel/src/store/deliverables-backfill.ts';
import {
  LeaseStateMachine,
  assertProtocolHygiene,
  parseCliDispatchBlockCode,
  type BridgeTurnAssignInput,
  type DispatchTurnResult,
  type RegisteredNodeState,
} from '../../node/src/index.ts';
import { RecordReadOnlyReader } from '../../store/src/gateway-record-ro.ts';
import {
  FeedReadOnlyQueries,
  INBOX_SEQ_BASE,
  LATEST_TURN_ATTEMPT_FOR_ACTOR_SQL,
  ReadOnlyStoreContext,
  TURN_ATTEMPT_INBOX_STATS_BY_ATTEMPT_SQL,
  batchProjectActorRuntimeStates,
  parseActorStatusLineTag,
  parseJsonObject as safeParseJson,
  queryEarliestActorRuntimeRetryAt,
  queryLatestIssueReceipts,
  safeParseJsonOrEmpty,
  type WireActor,
} from '../../store/src/index.ts';
import { ImStateStore } from '../src/adapters/im-state-store.ts';
import type { ImInboundMessage } from '../src/adapters/interface.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { extractFileLinksFromText, extractFilesFromNoteMeta, resolveSafeWorkFilePath } from '../src/deliverables/paths.ts';
import { GatewayRoStore, GatewayServer, startGateway } from '../src/index.ts';
import {
  GatewayNodeTurnDispatcher,
  NodeTurnResultStoreDb,
  buildActorTurnAssignInput,
  type NodeTurnDispatchBridge,
} from '../../node/src/index.ts';
import { handleAgentsAndOps } from '../src/routes/agents-and-ops.ts';
import { type RouteContext } from '../src/routes/context.ts';
import { handleFeedAndOverview } from '../src/routes/feed-and-overview.ts';
import { handleIssues } from '../src/routes/issues.ts';
import {
  buildMonitorSpendAsync,
  getMonitorSpendFreshnessToken,
  MONITOR_SPEND_MSG_ALL_SQL,
  MONITOR_SPEND_MSG_WINDOW_SQL,
  SPEND_WINDOWS,
} from '../src/routes/monitor-spend.ts';
import { handleOpsCatalog } from '../src/routes/ops-catalog.ts';
import { getResponseCacheEntryCount, sendCachedJson } from '../src/routes/response-cache.ts';
import { getConsoleRumSnapshot, sanitizeRumFingerprint } from '../src/routes/telemetry-rum.ts';
import { getUploadsUsedBytes } from '../src/routes/uploads.ts';
import { rawRequest } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, makeTmpEnv } from './helpers/tmp.ts';

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeActor(id: string, overrides: Partial<WireActor> = {}): WireActor {
  return {
    id,
    kind: 'worker',
    parent_id: 'agent1',
    project_id: 'agent1',
    name: id,
    status: 'idle',
    model: 'sonnet',
    work_dir: null,
    budget_cents: 0,
    spent_cents: 0,
    issue_id: null,
    status_line: null,
    hold_reason: null,
    updated_at: 10_000,
    ...overrides,
  };
}


function makeSeededStore(dir: string): { dbPath: string; tracesDir: string; store: GatewayRoStore } {
  const dbPath = path.join(dir, 'state.db');
  const tracesDir = path.join(dir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  const now = Date.now();
  kdb.inTransaction(() => {
    kdb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('root', 'root', 'Root', null, null, 'idle', 'leaf-vnext', dir, 0, 0, now);
    kdb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('worker-1', 'worker', 'Worker 1', 'root', null, 'running', 'leaf-vnext', dir, 0, 0, now);
    kdb.raw
      .prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('I1', 1, 'Seed Issue', '', 'todo', 2, 'root', null, now, now, '{}');
  });
  kdb.close();
  const store = new GatewayRoStore({ dbPath, tracesDir, buildId: 'i3657-test' });
  return { dbPath, tracesDir, store };
}

function makeMockReq(method: string, reqPath: string, bodyObj?: Record<string, unknown>, extraHeaders?: Record<string, string>): IncomingMessage {
  const buf = bodyObj !== undefined ? [Buffer.from(JSON.stringify(bodyObj), 'utf8')] : [];
  const req = Readable.from(buf) as unknown as IncomingMessage;
  req.method = method;
  req.url = reqPath;
  req.headers = {
    host: '127.0.0.1',
    ...(bodyObj !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(extraHeaders ?? {}),
  };
  return req;
}

function makeMockRes(): { res: ServerResponse; getStatus: () => number; getBody: () => string } {
  let statusCode = 0;
  let bodyText = '';
  const res = {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    writeHead(code: number) {
      statusCode = code;
      this.headersSent = true;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) bodyText += String(chunk);
      this.writableEnded = true;
    },
  };
  return { res: res as unknown as ServerResponse, getStatus: () => statusCode, getBody: () => bodyText };
}

describe('Gateway P1-5, P2-1, P2-2, P2-4 regressions', () => {
  it('[P1-5] enforces Origin/Sec-Fetch-Site CSRF checks on bodyless mutating routes', async () => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i3657-p15-',
      seed: (kdb, paths) => {
        const now = Date.now();
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('root', 'root', 'Root', null, null, 'idle', 'leaf-vnext', paths.dir, 0, 0, now);
          kdb.raw
            .prepare(
              `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at)
               VALUES (?, 'root', 'until', NULL, ?, 'csrf test', 'waiting', ?)`,
            )
            .run('timer-1', now + 60_000, now);
          kdb.raw
            .prepare(
              `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at)
               VALUES (?, 'root', 'until', NULL, ?, 'csrf test cli', 'waiting', ?)`,
            )
            .run('timer-2', now + 60_000, now);
        });
      },
      gatewayOptions: {
        requireAuth: false,
        env: { LEAF_MODE: 'local' },
      },
    });
    const gw = stack.gateway;
    let cancelWaitCalls = 0;
    const origCancelWait = gw.bridge.cancelWait.bind(gw.bridge);
    gw.bridge.cancelWait = async (waitId: string) => {
      cancelWaitCalls += 1;
      return origCancelWait(waitId);
    };
    const addr = { url: stack.baseUrl };

    try {
      // Cross-origin Origin, Origin: null, and Sec-Fetch-Site: cross-site must be rejected with 403 CSRF_ORIGIN_DENIED
      // across bodyless mutating routes including timers/:id/cancel and DELETE /api/session
      const csrfTargets: Array<{ method: string; endpoint: string; cliEndpoint?: string }> = [
        { method: 'POST', endpoint: '/api/timers/timer-1/cancel', cliEndpoint: '/api/timers/timer-2/cancel' },
        { method: 'DELETE', endpoint: '/api/session' },
      ];
      for (const { method, endpoint, cliEndpoint } of csrfTargets) {
        const evilOrigin = await rawRequest(`${addr.url}${endpoint}`, {
          method,
          headers: { Origin: 'https://evil.example' },
        });
        assert.equal(evilOrigin.status, 403, `Expected 403 on cross-origin ${method} ${endpoint}`);
        const evilJson = JSON.parse(evilOrigin.body.toString('utf8')) as { code?: string; error?: { code?: string } | string };
        assert.equal(evilJson.code ?? (typeof evilJson.error === 'object' ? evilJson.error?.code : undefined), 'CSRF_ORIGIN_DENIED');

        const nullOrigin = await rawRequest(`${addr.url}${endpoint}`, {
          method,
          headers: { Origin: 'null' },
        });
        assert.equal(nullOrigin.status, 403, `Expected 403 on Origin: null ${method} ${endpoint}`);

        const crossSite = await rawRequest(`${addr.url}${endpoint}`, {
          method,
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        });
        assert.equal(crossSite.status, 403, `Expected 403 on cross-site ${method} ${endpoint}`);

        // Cross-origin rejections must occur before invoking kernel cancelWait
        if (endpoint.includes('/timers/')) {
          assert.equal(cancelWaitCalls, 0, 'cross-origin timer cancel must be rejected before calling cancelWait');
        }

        // Same-origin request succeeds with 200
        const sameOrigin = await rawRequest(`${addr.url}${endpoint}`, {
          method,
          headers: { Origin: addr.url, 'Sec-Fetch-Site': 'same-origin' },
        });
        assert.equal(sameOrigin.status, 200, `Expected 200 on same-origin ${method} ${endpoint}`);

        // Headerless non-browser CLI request still succeeds with 200
        const cliReq = await rawRequest(`${addr.url}${cliEndpoint ?? endpoint}`, { method });
        assert.equal(cliReq.status, 200, `Expected 200 on headerless CLI ${method} ${cliEndpoint ?? endpoint}`);
      }
      assert.equal(cancelWaitCalls, 2);
    } finally {
      await stack.cleanup();
    }
  });

  it('[P2-1] configures Gateway HTTP server keepAliveTimeout=125s and headersTimeout=130s above Caddy 120s pool', async () => {
    const dir = makeTmpDir('leaf-i3657-p21-');
    const { dbPath, tracesDir, store } = makeSeededStore(dir);
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      stateDbPath: dbPath,
      tracesDir,
      store,
      env: { LEAF_MODE: 'local' },
      autoDiscoverPlugins: false,
    });
    try {
      const rawServer = (gw as unknown as { server: http.Server }).server;
      assert.equal(rawServer.keepAliveTimeout, 125_000);
      assert.equal(rawServer.headersTimeout, 130_000);
      assert.ok(rawServer.headersTimeout > rawServer.keepAliveTimeout);
      assert.ok(rawServer.keepAliveTimeout > 120_000);
    } finally {
      await gw.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('[P2-2] invalidates bootstrap, sync, and feed response-cache domains alongside issues/agents/overview on local Gateway mutations', async () => {
    const stack = await startGatewayStack({
      prefix: 'leaf-i3657-p22-',
      seed: (kdb, paths) => {
        const now = Date.now();
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('root', 'root', 'Root', null, null, 'idle', 'leaf-vnext', paths.dir, 0, 0, now);
          kdb.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('worker-1', 'worker', 'Worker 1', 'root', null, 'running', 'leaf-vnext', paths.dir, 0, 0, now);
          kdb.raw
            .prepare(
              `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('I1', 1, 'Seed Issue', '', 'todo', 2, 'root', null, now, now, '{}');
          kdb.raw
            .prepare(
              `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at)
               VALUES ('w1', 'root', 'until', NULL, ?, 'cache test', 'waiting', ?)`,
            )
            .run(now + 60_000, now);
        });
      },
      gatewayOptions: {
        requireAuth: false,
        env: { LEAF_MODE: 'local' },
      },
    });
    const store = stack.gateway.store;

    const ctx: RouteContext = {
      config: stack.gateway.config,
      env: { LEAF_MODE: 'local' },
      store,
      bridge: stack.gateway.bridge,
      auth: stack.gateway.auth,
      adapters: stack.gateway.adapters,
      startedAt: Date.now(),
      settingsOverlay: new Map(),
      activeSseCloseFns: new Set(),
    };

    const warmDomains = async () => {
      for (const domain of ['bootstrap', 'sync', 'feed', 'issues', 'agents', 'overview'] as const) {
        await sendCachedJson(store, makeMockRes().res, `${domain}|warm`, () => ({ domain }), { domain });
      }
      assert.equal(getResponseCacheEntryCount(store), 6);
    };

    try {
      // 1. POST /api/say invalidates bootstrap, sync, feed (and issues when about is set)
      await warmDomains();
      {
        const { res, getStatus } = makeMockRes();
        await handleFeedAndOverview({
          ctx,
          req: makeMockReq('POST', '/api/say', { text: 'hello', about: 'I1' }),
          res,
          method: 'POST',
          url: new URL('http://127.0.0.1/api/say'),
          pathname: '/api/say',
        });
        assert.equal(getStatus(), 200);
        // Only agents & overview remain (4 domains invalidated: bootstrap, sync, feed, issues)
        assert.equal(getResponseCacheEntryCount(store), 2);
      }

      // 2. POST /api/issues invalidates issues + bootstrap, sync, feed
      await warmDomains();
      {
        const { res, getStatus } = makeMockRes();
        await handleIssues({
          ctx,
          req: makeMockReq('POST', '/api/issues', { title: 'Cache invalidation test' }),
          res,
          method: 'POST',
          url: new URL('http://127.0.0.1/api/issues'),
          pathname: '/api/issues',
        });
        assert.equal(getStatus(), 201);
        assert.equal(getResponseCacheEntryCount(store), 2);
      }

      // 4. POST /api/issues/I1/close (issues-verbs) invalidates issues + bootstrap, sync, feed
      await warmDomains();
      {
        const { res, getStatus } = makeMockRes();
        await handleIssues({
          ctx,
          req: makeMockReq('POST', '/api/issues/I1/close', { reason: 'done' }),
          res,
          method: 'POST',
          url: new URL('http://127.0.0.1/api/issues/I1/close'),
          pathname: '/api/issues/I1/close',
        });
        assert.equal(getStatus(), 200);
        assert.equal(getResponseCacheEntryCount(store), 2);
      }

      // 5. POST /api/agents/worker-1/stop invalidates agents + bootstrap, sync, feed
      await warmDomains();
      {
        const { res, getStatus } = makeMockRes();
        await handleAgentsAndOps({
          ctx,
          req: makeMockReq('POST', '/api/agents/worker-1/stop', { reason: 'test' }),
          res,
          method: 'POST',
          url: new URL('http://127.0.0.1/api/agents/worker-1/stop'),
          pathname: '/api/agents/worker-1/stop',
        });
        assert.equal(getStatus(), 200);
        // Only issues & overview remain
        assert.equal(getResponseCacheEntryCount(store), 2);
      }

      // 6. Wave20 B4: POST /api/timers/:id/cancel invalidates timers + bootstrap, sync, feed
      await warmDomains();
      await sendCachedJson(store, makeMockRes().res, 'timers|warm', () => ({ timers: [] }), { domain: 'timers' });
      assert.equal(getResponseCacheEntryCount(store), 7);
      {
        const { res, getStatus } = makeMockRes();
        await handleOpsCatalog({
          ctx,
          req: makeMockReq('POST', '/api/timers/w1/cancel'),
          res,
          method: 'POST',
          url: new URL('http://127.0.0.1/api/timers/w1/cancel'),
          pathname: '/api/timers/w1/cancel',
        });
        assert.equal(getStatus(), 200);
        // Only issues, agents & overview remain (timers, bootstrap, sync, feed invalidated)
        assert.equal(getResponseCacheEntryCount(store), 3);
      }
    } finally {
      await stack.cleanup();
    }
  });

  it('[P2-4] normalizes @I\\d+ and @del-sim-[0-9a-f]+ entity IDs to @:id in sanitizeRumFingerprint so 32-key RUM map never overflows', async () => {
    assert.equal(
      sanitizeRumFingerprint('TypeError: failed loading @I3657 in detail pane'),
      'TypeError: failed loading @:id in detail pane',
    );
    assert.equal(
      sanitizeRumFingerprint('RenderError @del-sim-deadbeef crashed'),
      'RenderError @:id crashed',
    );
    assert.equal(
      sanitizeRumFingerprint('WorkerError @del-sim-gemini-4-neon-eb425b2f timeout'),
      'WorkerError @:id timeout',
    );
    // Normal npm scope / non-entity @ mentions remain intact
    assert.equal(
      sanitizeRumFingerprint('Import failed in @leaf/console/App.tsx'),
      'Import failed in @leaf/console/App.tsx',
    );

    // End-to-end: send 50 distinct @I<num> and 50 distinct @del-sim-<hex> error fingerprints via POST /api/telemetry/client
    const dir = makeTmpDir('leaf-i3657-p24-');
    const { dbPath, tracesDir, store } = makeSeededStore(dir);
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      stateDbPath: dbPath,
      tracesDir,
      store,
      env: { LEAF_MODE: 'local' },
      autoDiscoverPlugins: false,
    });
    const addr = await gw.start();

    try {
      const issueErrors = Array.from({ length: 40 }, (_, i) => ({
        fingerprint: `IssuePanelError @I${3000 + i}`,
        count: 1,
      }));
      const res1 = await rawRequest(`${addr.url}/api/telemetry/client`, {
        method: 'POST',
        headers: { Origin: addr.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ errors: issueErrors }),
      });
      assert.equal(res1.status, 204);

      const agentErrors = Array.from({ length: 40 }, (_, i) => ({
        fingerprint: `AgentStreamError @del-sim-${i.toString(16).padStart(8, '0')}`,
        count: 1,
      }));
      const res2 = await rawRequest(`${addr.url}/api/telemetry/client`, {
        method: 'POST',
        headers: { Origin: addr.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ errors: agentErrors }),
      });
      assert.equal(res2.status, 204);

      const snap = getConsoleRumSnapshot(store);
      assert.equal(snap.clientErrors.total, 80);
      assert.equal(snap.clientErrors.uniqueFingerprints, 2);
      assert.equal(snap.clientErrors.overflowCount, 0);
      assert.deepEqual(snap.clientErrors.top, [
        { fingerprint: 'AgentStreamError @:id', count: 40 },
        { fingerprint: 'IssuePanelError @:id', count: 40 },
      ]);
    } finally {
      await gw.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function seedRootActor(db: ReturnType<typeof openKernelDb>, now: number): void {
  db.raw
    .prepare(
      `INSERT OR IGNORE INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', 'm1', '/tmp', -1, 0, ?)`,
    )
    .run(now);
}

describe('Gateway & Store Hardening Regressions', () => {
  it('P1-1: getDeliverableOrigin canonicalizes workspace/tmp/legacy paths directly from authoritative deliverables table', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p1-1-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        const ins = kdb.raw.prepare(
          `INSERT INTO deliverables
             (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
           VALUES ('issue', ?, 1, ?, ?, ?, 'result', ?, 'root', ?, 0, ?)`,
        );
        ins.run('I1', '/tmp/leaf-test/LeafAgent/projects/a.html', 'a.html', 'html', 'body:I1', now + 1, 'A');
        ins.run('I2', '/tmp/out.md', 'out.md', 'md', 'body:I2', now + 2, 'B');
        ins.run('I3', '~/LeafAgent/work/a.md', 'a.md', 'md', 'body:I3', now + 3, 'C');
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const d1 = ro.getDeliverableOrigin('/tmp/leaf-test/LeafAgent/projects/a.html');
        assert.equal(d1.target, 'local:~/LeafAgent/projects/a.html');
        assert.equal(d1.message, 'body:I1');

        const d2 = ro.getDeliverableOrigin('/tmp/out.md');
        assert.equal(d2.target, '/tmp/out.md');
        assert.equal(d2.message, 'body:I2');

        const d3 = ro.getDeliverableOrigin('~/LeafAgent/work/a.md');
        assert.equal(d3.target, 'local:~/LeafAgent/work/a.md');
        assert.equal(d3.message, 'body:I3');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-2: backfill writes 4-part lastMemWm and getDeliverableOrigin reads authoritative deliverables table without dual-track bypass', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p1-2-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        // Backfill requires >= 100 messages_meta rows
        const insMsg = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES (?, 'root', 'assistant', 'assistant', ?, 10, 0, ?, '{}')`,
        );
        for (let i = 1; i <= 105; i += 1) {
          insMsg.run(`m${i}`, `msg ${i}`, now + i);
        }
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES ('I1', 1, 'Issue One', 'See [[~/LeafAgent/projects/i1.md]] and [[~/LeafAgent/projects/shared.md]]', 'todo', 1, 'root', NULL, ?, ?, '{}')`,
          )
          .run(now + 200, now + 200);
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
             VALUES ('mem1', 'root', 'system', 'note', 'Topic', 10, 0, ?, ?)`,
          )
          .run(
            now + 150,
            JSON.stringify({
              systemPin: true,
              scope: 'global',
              topic: 'Topic',
              content: 'Memory ref [[~/LeafAgent/projects/mem-only.md]] and [[~/LeafAgent/projects/shared.md]]',
            }),
          );
        kdb.appendSyncAction('message', 'mem1', 'upsert', { topic: 'Topic', systemPin: true }, now + 150);
        kdb.appendSyncAction('issue', 'I1', 'upsert', { title: 'Issue One' }, now + 200);
      });

      // Run one-time backfill explicitly after populating >= 100 messages
      kdb.raw.exec(`DELETE FROM deliverables_meta WHERE key = 'backfill_v1'`);
      backfillDeliverablesIfNeeded(kdb.raw);

      const metaRow = kdb.raw
        .prepare(`SELECT val FROM deliverables_meta WHERE key = 'backfill_v1'`)
        .get() as { val: string };
      const wm = JSON.parse(metaRow.val) as { lastMemWm: string };
      const memParts = wm.lastMemWm.split(':').map(Number);
      assert.equal(memParts.length, 4, `Expected 4-part lastMemWm, got ${wm.lastMemWm}`);
      assert.ok(memParts[2]! >= 1, `Expected at least 1 pinned note in lastMemWm, got ${wm.lastMemWm}`);

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const sharedFirst = ro.getDeliverableOrigin('local:~/LeafAgent/projects/shared.md');
        assert.equal(sharedFirst.versions, 2);
        assert.ok(ro.getDeliverableOrigin('local:~/LeafAgent/projects/mem-only.md').origin);
        assert.ok(ro.getDeliverableOrigin('local:~/LeafAgent/projects/i1.md').origin);

        // Retiring rows via removed_from_source = 1 in authoritative deliverables table immediately reflects
        // without falling back to legacy 4-table regex scanning.
        kdb.raw.prepare(`UPDATE deliverables SET removed_from_source = 1 WHERE source_kind = 'hist' AND source_id = 'mem1'`).run();
        assert.equal(ro.getDeliverableOrigin('local:~/LeafAgent/projects/mem-only.md').origin, undefined);
        assert.equal(ro.getDeliverableOrigin('local:~/LeafAgent/projects/shared.md').versions, 1);

        // Swapping I1 -> I2 in authoritative deliverables table immediately unlinks I1 and exposes I2
        kdb.inTransaction(() => {
          kdb.raw.prepare(`UPDATE deliverables SET removed_from_source = 1 WHERE source_kind = 'issue' AND source_id = 'I1'`).run();
          kdb.raw
            .prepare(
              `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, removed_from_source)
               VALUES ('issue', 'I2', 0, '~/LeafAgent/projects/i2.md', 'i2.md', 'md', 'link', 'body:I2', 'root', ?, 0, 'Issue Two', 0)`,
            )
            .run(now + 501);
        });
        assert.equal(ro.getDeliverableOrigin('local:~/LeafAgent/projects/i1.md').origin, undefined);
        assert.equal(ro.getDeliverableOrigin('local:~/LeafAgent/projects/shared.md').origin, undefined);
        assert.equal(ro.getDeliverableOrigin('local:~/LeafAgent/projects/i2.md').message, 'body:I2');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-4: safeParseJsonOrEmpty and safeParseJson handle JSON "null" without TypeError on issue/meta reads', () => {
    assert.deepEqual(safeParseJsonOrEmpty('null'), {});
    assert.deepEqual(safeParseJsonOrEmpty(undefined), {});
    assert.deepEqual(safeParseJson('null'), {});
    assert.deepEqual(safeParseJson('[1, 2, 3]'), {});
    assert.deepEqual(safeParseJson('42'), {});

    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p1-4-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, owner_exposed_at, parent_id, created_at, updated_at, meta)
             VALUES ('I1', 1, 'Null Meta Issue', '![[~/LeafAgent/projects/null-meta.md]]', 'todo', 1, 1, NULL, ?, ?, 'null')`,
          )
          .run(now, now);
      });
      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const listed = ro.listIssues({ state: 'all' });
        assert.equal(listed.issues.length, 1);
        assert.deepEqual(listed.issues[0]!.meta, {});
        const byId = ro.getIssueById('I1');
        assert.ok(byId);
        assert.deepEqual(byId.meta, {});
        const detail = ro.getIssueDetail('I1');
        assert.ok(detail);
        const artifacts = ro.listHumanEmbeddedArtifacts();
        assert.equal(artifacts.length, 1);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-5 & P2-10: LIKE token cap prevents SQLite expression depth error and bogus status returns empty', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p1-5-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES ('I1', 1, 'Alpha task', 'Some body', 'todo', 1, 'root', NULL, ?, ?, '{}')`,
          )
          .run(now, now);
      });
      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        // 1,050 distinct punctuation tokens that bypass FTS and hit LIKE fallback
        const hugePunct = Array.from({ length: 1050 }, (_, i) => `!?${'!'.repeat((i % 5) + 1)}${'?'.repeat((i % 7) + 1)}@${i % 97}`).join(' ');
        const res1 = ro.listIssues({ q: hugePunct });
        assert.deepEqual(res1.issues, []);

        const repeatedPunct = '! '.repeat(1100);
        const res2 = ro.listIssues({ q: repeatedPunct });
        assert.deepEqual(res2.issues, []);

        // P2-10: unknown/bogus status must return empty, NOT all issues
        const bogus = ro.listIssues({ status: 'bogus' });
        assert.equal(bogus.issues.length, 0);
        assert.equal(bogus.total, 0);

        const valid = ro.listIssues({ status: 'todo' });
        assert.equal(valid.issues.length, 1);
        assert.equal(valid.issues[0]!.id, 'I1');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-6: readFeedBefore and readFeedAfter report more=true across exact-limit inbox/messages_meta boundaries', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p1-6-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        const insMsg = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES (?, 'root', 'assistant', 'say', ?, 10, 0, ?, '{}')`,
        );
        insMsg.run('hist1', 'Historical 1', now + 1);
        insMsg.run('hist2', 'Historical 2', now + 2);
        // Add a noise input after hist2 to ensure probe skips noise and still finds real rows
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
             VALUES ('noise1', 'root', 'user', 'input', '[harness] ping', 1, 0, ?, '{}')`,
          )
          .run(now + 3);

        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('user', 'root', 'report', NULL, ?, 'normal', ?, ?)`,
        );
        insInbox.run(JSON.stringify({ text: 'Inbox 1' }), now + 10, now + 10);
        insInbox.run(JSON.stringify({ text: 'Inbox 2' }), now + 11, now + 11);
      });

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const feedRo = new FeedReadOnlyQueries(ctx);

        // readFeedBefore: exactly 2 inbox rows match limit=2, plus 2 older hist rows -> more MUST be true
        const b1 = feedRo.readFeedBefore(INBOX_SEQ_BASE + 999, 2, 'root');
        assert.equal(b1.feed.length, 2);
        assert.deepEqual(b1.feed.map((i) => i.text), ['Inbox 1', 'Inbox 2']);
        assert.equal(b1.more, true);

        const b2 = feedRo.readFeedBefore(b1.feed[0]!.seq, 2, 'root');
        assert.equal(b2.feed.length, 2);
        assert.deepEqual(b2.feed.map((i) => i.text), ['Historical 1', 'Historical 2']);
        assert.equal(b2.more, false);

        // readFeedAfter: exactly 2 hist rows match limit=2, plus 2 newer inbox rows -> more MUST be true
        const a1 = feedRo.readFeedAfter(0, 2, 'root');
        assert.equal(a1.feed.length, 2);
        assert.deepEqual(a1.feed.map((i) => i.text), ['Historical 1', 'Historical 2']);
        assert.equal(a1.more, true);

        const a2 = feedRo.readFeedAfter(a1.feed[1]!.seq, 2, 'root');
        assert.equal(a2.feed.length, 2);
        assert.deepEqual(a2.feed.map((i) => i.text), ['Inbox 1', 'Inbox 2']);
        assert.equal(a2.more, false);
      } finally {
        ctx.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-7: readRecord resolves I42 and body:I42 before stmtInboxByRefId and excludes kind=issue.read', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p1-7-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
             VALUES ('I42', 42, 'Issue 42 Title', 'Spec at [[~/LeafAgent/projects/spec42.md]]', 'todo', 1, 'root', NULL, ?, ?, '{}')`,
          )
          .run(now, now);
        const insInbox = kdb.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('root', 'user', ?, ?, ?, 'normal', ?, ?)`,
        );
        insInbox.run('issue_say', 'I42', JSON.stringify({ text: 'Shadow reply on I42' }), now + 1, now + 1);
        insInbox.run('issue.read', 'I42', JSON.stringify({ text: '' }), now + 2, now + 2);
        insInbox.run('issue_say', 'custom-ref', JSON.stringify({ text: 'Real custom ref body' }), now + 3, now + 3);
        insInbox.run('issue.read', 'custom-ref', JSON.stringify({ text: '' }), now + 4, now + 4);
        insInbox.run('issue.read', 'ack-only-ref', JSON.stringify({ text: '' }), now + 5, now + 5);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const rec = ro.readRecord('I42');
        assert.ok(rec);
        assert.equal(rec.kind, 'issue');
        assert.equal(rec.title, 'Issue 42 Title');
        assert.match(rec.text, /spec42\.md/);
        assert.equal(rec.files?.length, 1);
        assert.equal(rec.files?.[0]?.path, '~/LeafAgent/projects/spec42.md');

        const bodyRec = ro.readRecord('body:I42');
        assert.ok(bodyRec);
        assert.equal(bodyRec.kind, 'note');
        assert.match(bodyRec.text, /spec42\.md/);

        // stmtInboxByRefId excludes kind='issue.read'
        const customRec = ro.readRecord('custom-ref');
        assert.ok(customRec);
        assert.equal(customRec.text, 'Real custom ref body');
        assert.equal(ro.readRecord('ack-only-ref'), null);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-8: queryHumanEmbeddedArtifacts filters by ?q= before seenPaths deduplication', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p1-8-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        const ins = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, owner_exposed_at, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, '![[~/LeafAgent/projects/shared-report.html]]', 'todo', 1, 1, NULL, ?, ?, '{}')`,
        );
        ins.run('I10', 10, 'Launch Review Dashboard', now + 10, now + 10);
        ins.run('I20', 20, 'Routine Weekly Sync', now + 20, now + 20);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const all = ro.listHumanEmbeddedArtifacts();
        assert.equal(all.length, 1);
        assert.equal(all[0]!.issueId, 'I20');

        const byTitle = ro.listHumanEmbeddedArtifacts({ q: 'launch' });
        assert.equal(byTitle.length, 1);
        assert.equal(byTitle[0]!.issueId, 'I10');

        const byId = ro.listHumanEmbeddedArtifacts({ q: 'I10' });
        assert.equal(byId.length, 1);
        assert.equal(byId[0]!.issueId, 'I10');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-9: cached issue details and list projections refresh when only issue dependencies change', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p1-9-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        const ins = kdb.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, 'body', 'todo', 1, 'root', NULL, ?, ?, '{}')`,
        );
        ins.run('I1', 1, 'Blocker', now + 1, now + 1);
        ins.run('I2', 2, 'Dependent', now + 2, now + 2);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        assert.deepEqual(ro.getIssueDetail('I2')?.blockedBy, []);
        const token = ro.getIssueDetailFreshnessToken('I2');
        assert.equal(ro.getIssueDetailFreshnessToken('I2'), token);
        assert.deepEqual(ro.listIssues().issues.find((x) => x.id === 'I2')?.blockedBy, []);

        // Mutate ONLY issue_deps + issue_dep sync_action (issues table untouched!)
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I2', 'I1', ?)`)
            .run(now + 50);
          kdb.appendSyncAction('issue_dep', 'I2:I1', 'upsert', { issue_id: 'I2', blocked_by_id: 'I1' }, now + 50);
        });

        assert.notEqual(ro.getIssueDetailFreshnessToken('I2'), token);
        assert.deepEqual(ro.getIssueDetail('I2')?.blockedBy, ['I1']);
        const { issues } = ro.listIssues();
        assert.deepEqual(issues.find((x) => x.id === 'I2')?.blockedBy, ['I1']);
        assert.deepEqual(issues.find((x) => x.id === 'I1')?.blocks, ['I2']);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2-9: extractFilesFromNoteMeta strips sensitive paths like ~/.ssh/id_rsa and .env', () => {
    const files = extractFilesFromNoteMeta(
      {
        files: [
          '~/.ssh/id_rsa',
          '/tmp/example-workspace/app/.env',
          { path: 'mac:~/.aws/credentials', role: 'evidence' },
          '~/LeafAgent/projects/safe-report.md',
        ],
      },
      {},
    );
    assert.equal(files.length, 1);
    assert.equal(files[0]!.path, '~/LeafAgent/projects/safe-report.md');
  });

  it('P2-11a: listNotes orders by created_at DESC, rowid DESC with composite cursor without dropping same-ms siblings', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p2-11a-');
    const kdb = openKernelDb(dbPath);
    const ts = 1_770_000_000_500;
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, ts);
        const ins = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
           VALUES (?, 'root', 'assistant', 'note', ?, 10, 0, ?, '{}')`,
        );
        for (let i = 1; i <= 5; i += 1) {
          ins.run(`note${i}`, `Same-ms note ${i}`, ts);
        }
      });

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const reader = new RecordReadOnlyReader(ctx);
        const seenIds: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 5; page += 1) {
          const res = reader.listNotes({ limit: 2, before: cursor });
          seenIds.push(...res.notes.map((n) => n.id));
          if (!res.more) {
            assert.equal(res.nextCursor, null);
            break;
          }
          assert.ok(res.nextCursor);
          cursor = res.nextCursor;
        }
        assert.deepEqual(seenIds, ['note5', 'note4', 'note3', 'note2', 'note1']);

        // Backward-compatible numeric before cursor still works
        const numericBefore = reader.listNotes({ limit: 10, before: ts + 1 });
        assert.equal(numericBefore.notes.length, 5);
        const numericExact = reader.listNotes({ limit: 10, before: ts });
        assert.equal(numericExact.notes.length, 0);
      } finally {
        ctx.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2-11b: getOrSyncIssueInboxIndex evicts deleted inbox rows from pendingSeqs and byIssue', () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3665-p2-11b-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    try {
      let insertedSeq = 0;
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        const info = kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
             VALUES ('root', 'user', 'user_message', 'I99', ?, 'normal', ?, ?)`,
          )
          .run(JSON.stringify({ text: 'Pending message on I99' }), now, now);
        insertedSeq = Number(info.lastInsertRowid);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const first = queryLatestIssueReceipts(ro.db, ['I99'], 'root');
        assert.equal(first.hasLiveInbox.has('I99'), true);
        assert.equal(first.receipts.get('I99')?.replyId, `inbox:${insertedSeq}`);

        // Delete the pending inbox row on writer connection
        kdb.inTransaction(() => {
          kdb.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(insertedSeq);
        });

        const second = queryLatestIssueReceipts(ro.db, ['I99'], 'root');
        assert.equal(second.hasLiveInbox.has('I99'), false);
        assert.equal(second.receipts.has('I99'), false);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Bug #6: getDeliverableOrigin & listActiveDeliverables dedupe dual-source active rows and reveal comment row after body drop', async () => {
    const { dir, dbPath, tracesDir } = makeTmpEnv('leaf-i3713-bug6-gw-');
    const kdb = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    const reportPath = '/tmp/leaf-test/LeafAgent/projects/I706/report.html';
    try {
      kdb.inTransaction(() => {
        seedRootActor(kdb, now);
        const ins = kdb.raw.prepare(
          `INSERT INTO deliverables
             (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES ('issue', 'I706', ?, ?, 'report.html', 'html', ?, ?, 'root', ?, 0, 'I706', ?, ?)`,
        );
        ins.run(1, reportPath, 'link', 'body:I706', now + 100, now + 50, 0);
        ins.run(84269000, reportPath, 'embed', 'inbox:84259', now + 200, now + 10, 0);
        kdb.raw
          .prepare(`INSERT OR REPLACE INTO deliverables_meta (key, val) VALUES ('backfill_v1', ?)`)
          .run(
            JSON.stringify({
              rootId: 'root',
              lastMsgRowid: 0,
              lastMsgCount: 0,
              lastMsgSyncSeq: 0,
              lastInboxSeq: 0,
              lastMemWm: '0:0:0:0',
              lastIssueSyncSeq: 0,
              lastIssueMaxTs: 0,
              lastIssueSumTs: 0,
              lastIssueCount: 0,
            }),
          );
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        // Dual active rows -> projection returns 1 canonical body row with merged role/at/human_exposed_at
        const originBeforeDrop = ro.getDeliverableOrigin(reportPath);
        assert.equal(originBeforeDrop.message, 'body:I706');
        assert.equal(originBeforeDrop.at, now + 200);

        const activeBeforeDrop = queryActiveDeliverables(ro.db, { sourceKind: 'issue', sourceId: 'I706' });
        assert.equal(activeBeforeDrop.length, 1);
        assert.equal(activeBeforeDrop[0]!.message_id, 'body:I706');
        assert.equal(activeBeforeDrop[0]!.file_role, 'embed');
        assert.equal(activeBeforeDrop[0]!.human_exposed_at, now + 10);

        // Simulate body dropping the link (soft-retire exposed body row) -> comment row automatically takes over!
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(`UPDATE deliverables SET removed_from_source = 1 WHERE source_id = 'I706' AND message_id = 'body:I706'`)
            .run();
        });

        const originAfterDrop = ro.getDeliverableOrigin(reportPath);
        assert.equal(originAfterDrop.message, 'inbox:84259');

        const activeAfterDrop = queryActiveDeliverables(ro.db, { sourceKind: 'issue', sourceId: 'I706' });
        assert.equal(activeAfterDrop.length, 1);
        assert.equal(activeAfterDrop[0]!.message_id, 'inbox:84259');
        assert.equal(activeAfterDrop[0]!.human_exposed_at, now + 10);

        // Retire the remaining comment row too -> GatewayRoStore.searchAsync must exclude removed_from_source = 1
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(`UPDATE deliverables SET removed_from_source = 1 WHERE source_id = 'I706' AND message_id = 'inbox:84259'`)
            .run();
        });
        const liveSearchAfterAllRemoved = await ro.searchAsync('report.html', 10, 'deliverables');
        assert.equal(liveSearchAfterAllRemoved.hits.length, 0);
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('actor runtime state projection', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3713-rt-'));
  const dbPath = path.join(tmpDir, 'state.db');
  const kdb = openKernelDb(dbPath);
  const db = kdb.raw;

  after(() => {
    try { kdb.close(); } catch { /* ignore */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses structured cooldown, at_capacity, retrying, and 429 turn_failed status_line tags', () => {
    const cd = parseActorStatusLineTag('[cooldown until=1700000030000 2/3] 429 rate_limit');
    assert.deepEqual(cd, { kind: 'cooldown', retryAt: 1700000030000, attempt: 2, maxAttempts: 3, reason: '429 rate_limit' });

    const cap = parseActorStatusLineTag('[at_capacity until=1700000040000] all_at_capacity');
    assert.deepEqual(cap, { kind: 'at_capacity', retryAt: 1700000040000, attempt: null, maxAttempts: null, reason: 'all_at_capacity' });

    const ret = parseActorStatusLineTag('[retrying x2] upstream_503');
    assert.deepEqual(ret, { kind: 'retrying', retryAt: null, attempt: 2, maxAttempts: null, reason: 'upstream_503' });

    const tf429 = parseActorStatusLineTag('[turn_failed 1/3] HTTP 429 rate_limit exceeded');
    assert.equal(tf429?.kind, 'cooldown');
    assert.equal(tf429?.attempt, 1);
    assert.equal(tf429?.maxAttempts, 3);

    assert.equal(parseActorStatusLineTag('normal freeform status'), null);
  });

  it('projects held, cooldown, at_capacity, retrying, waiting (direct running child workers/waits only), and queued states', () => {
    const now = 1_700_000_000_000;
    const retryAt = now + 25_000;

    // Seed actors in kernel DB
    const insertActor = db.prepare(
      `INSERT INTO actors (id, kind, parent_id, name, status, status_line, hold_reason, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertActor.run('root-idle', 'root', null, 'Master', 'idle', null, null, now);
    insertActor.run('bg-worker-idle', 'worker', 'root-idle', 'leaf-vnext', 'idle', null, null, now);
    insertActor.run('a-held', 'worker', 'root-idle', 'Held', 'held', null, 'owner_pause', now);
    insertActor.run('a-cooldown', 'worker', 'root-idle', 'Cooldown', 'idle', `[cooldown until=${retryAt}] 429 quota`, null, now);
    insertActor.run('a-cap', 'worker', 'root-idle', 'Capacity', 'idle', '[at_capacity] all_at_capacity', null, now);
    insertActor.run('a-wait-parent', 'worker', 'root-idle', 'WaitParent', 'idle', null, null, now);
    insertActor.run('a-wait-child', 'worker', 'a-wait-parent', 'ChildWorker', 'running', null, null, now);
    insertActor.run('a-queued', 'worker', 'root-idle', 'Queued', 'idle', null, null, now);
    insertActor.run('a-retrying', 'worker', 'root-idle', 'Retrying', 'idle', null, null, now);
    insertActor.run('a-running', 'worker', 'bg-worker-idle', 'Running', 'running', null, null, now);

    // Undrained inbox for a-queued and a-retrying
    const insertInbox = db.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
       VALUES (?, 'user', 'message', '{"text":"ping"}', 'normal', ?, ?)`,
    );
    insertInbox.run('a-queued', now - 1000, now - 1000);
    insertInbox.run('a-queued', now - 500, now - 500);
    insertInbox.run('a-retrying', now - 1000, now - 1000);

    // Failed retryable turn_attempt for a-retrying
    db.prepare(
      `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, started_at, updated_at)
       VALUES ('ta-1', 'a-retrying', 'turn-1', 1, 1, 3, 'failed', 'upstream_502', ?, ?)`,
    ).run(now - 500, now - 200);

    const actors: WireActor[] = [
      makeActor('root-idle', { kind: 'root', parent_id: null, status: 'idle', updated_at: now }),
      makeActor('a-held', { status: 'held', hold_reason: 'owner_pause', updated_at: now }),
      makeActor('a-cooldown', { status: 'idle', status_line: `[cooldown until=${retryAt}] 429 quota`, updated_at: now }),
      makeActor('a-cap', { status: 'idle', status_line: '[at_capacity] all_at_capacity', updated_at: now }),
      makeActor('a-wait-parent', { kind: 'worker', status: 'idle', updated_at: now }),
      makeActor('a-queued', { status: 'idle', updated_at: now }),
      makeActor('a-retrying', { status: 'idle', updated_at: now }),
      makeActor('a-running', { status: 'running', updated_at: now }),
    ];

    const projected = batchProjectActorRuntimeStates(db, actors, now);

    // Running grandchild under an idle child must NOT mark root-idle as waiting
    assert.equal(projected.get('root-idle'), undefined);
    assert.equal(projected.get('a-running'), undefined);

    assert.equal(projected.get('a-held')?.kind, 'held');
    assert.equal(projected.get('a-held')?.reason, 'owner_pause');

    assert.equal(projected.get('a-cooldown')?.kind, 'cooldown');
    assert.equal(projected.get('a-cooldown')?.retryAt, retryAt);

    assert.equal(projected.get('a-cap')?.kind, 'at_capacity');

    const waitState = projected.get('a-wait-parent');
    assert.equal(waitState?.kind, 'waiting');
    assert.equal(waitState?.waitingCount, 1);
    assert.equal(waitState?.waitingActors?.[0]?.id, 'a-wait-child');

    const queuedState = projected.get('a-queued');
    assert.equal(queuedState?.kind, 'queued');
    assert.equal(queuedState?.pendingInboxCount, 2);

    const retryingState = projected.get('a-retrying');
    assert.equal(retryingState?.kind, 'retrying');
    assert.equal(retryingState?.attempt, 2);
    assert.equal(retryingState?.maxAttempts, 3);
    assert.equal(retryingState?.reason, 'upstream_502');

    // Cache expiry helper finds earliest future retryAt
    assert.equal(queryEarliestActorRuntimeRetryAt(db, now), retryAt);

    // R1 non-blocking: queryEarliestActorRuntimeRetryAt also accounts for non-owner actor_waits.until_at
    const earlierWaitUntil = now + 10_000;
    const ownerWaitUntil = now + 5_000;
    db.prepare(
      `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, status, created_at)
       VALUES (?, ?, ?, NULL, ?, 'waiting', ?)`,
    ).run('w-owner', 'a-wait-parent', 'owner', ownerWaitUntil, now);
    db.prepare(
      `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, status, created_at)
       VALUES (?, ?, ?, NULL, ?, 'waiting', ?)`,
    ).run('w-until', 'a-wait-parent', 'until', earlierWaitUntil, now);
    assert.equal(queryEarliestActorRuntimeRetryAt(db, now), earlierWaitUntil);
  });

  it('projects released CLI denials only for the affected pending input, including old status tags', () => {
    const actor = makeActor('denied', { status: 'idle', updated_at: 10 });
    const view = (line?: string) =>
      batchProjectActorRuntimeStates(db, [{ ...actor, status_line: line ?? null }], 15, {
        parseDispatchBlockCode: parseCliDispatchBlockCode,
      }).get('denied');
    db.exec(`
      INSERT INTO actors(id,kind,name,updated_at) VALUES ('denied','root','Root',10);
      INSERT INTO inbox(seq,target_actor_id,sender_id,kind,deliver_at,created_at) VALUES (77,'denied','user','message',1,1);
    `);
    const old = '[turn_failed x2] cli_not_authorized:agy';
    assert.equal(view(old)?.kind, 'held');
    db.exec(`
      INSERT INTO turn_attempts(attempt_id,actor_id,turn_id,lease_epoch,status,failure_reason,started_at,updated_at)
        VALUES ('blocked','denied','turn',1,'released','cli_not_authorized:agy',2,10);
      INSERT INTO turn_attempt_inbox(attempt_id,actor_id,inbox_seq,attempt_num,status,updated_at)
        VALUES ('blocked','denied',77,1,'released',10);
    `);
    assert.deepEqual(view(), { kind: 'held', reason: 'cli_not_authorized:agy', pendingInboxCount: 1, updatedAt: 10 });
    db.exec("UPDATE inbox SET drained_at=11 WHERE seq=77");
    assert.equal(view(old), undefined);
    db.exec("INSERT INTO inbox(target_actor_id,sender_id,kind,deliver_at,created_at) VALUES ('denied','user','message',12,12)");
    assert.equal(view(old)?.kind, 'queued');
  });

  it('R1 P1 regression: historical failed turn_attempts superseded by completed turn or drained batch never poison future queued actors', () => {
    const now = 1_700_001_000_000;
    const insertActor = db.prepare(
      `INSERT INTO actors (id, kind, parent_id, name, status, status_line, hold_reason, updated_at)
       VALUES (?, 'worker', 'root-idle', ?, 'idle', NULL, NULL, ?)`,
    );
    insertActor.run('a-recovered', 'Recovered', now);
    insertActor.run('a-stale-batch', 'StaleBatch', now);
    insertActor.run('a-active-retry', 'ActiveRetry', now);

    // 1. a-recovered: historical failed (lease 1) -> newer completed (lease 2) -> fresh queued inbox
    db.prepare(
      `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, started_at, updated_at)
       VALUES ('ta-rec-1', 'a-recovered', 'turn-r1', 1, 1, 3, 'failed', '429 rate_limit', ?, ?)`,
    ).run(now - 6_000, now - 5_000);
    db.prepare(
      `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, started_at, updated_at)
       VALUES ('ta-rec-2', 'a-recovered', 'turn-r2', 2, 2, 3, 'completed', NULL, ?, ?)`,
    ).run(now - 3_000, now - 2_000);
    db.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
       VALUES ('a-recovered', 'user', 'message', '{"text":"next"}', 'normal', ?, ?)`,
    ).run(now - 100, now - 100);

    // 2. a-stale-batch: failed attempt linked only to an already-drained inbox row, plus a brand-new queued message
    const drainedSeq = Number(
      db
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('a-stale-batch', 'user', 'message', '{"text":"old"}', 'normal', ?, ?, ?)`,
        )
        .run(now - 5_000, now - 3_000, now - 5_000).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, started_at, updated_at)
       VALUES ('ta-stale-1', 'a-stale-batch', 'turn-s1', 1, 1, 3, 'failed', '429 rate_limit', ?, ?)`,
    ).run(now - 4_500, now - 4_000);
    db.prepare(
      `INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
       VALUES ('ta-stale-1', 'a-stale-batch', ?, 1, 'failed', ?)`,
    ).run(drainedSeq, now - 4_000);
    db.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
       VALUES ('a-stale-batch', 'user', 'message', '{"text":"fresh"}', 'normal', ?, ?)`,
    ).run(now - 50, now - 50);

    // 3. a-active-retry: failed attempt linked to a STILL-undrained inbox row -> must still project cooldown
    const undrainedSeq = Number(
      db
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
           VALUES ('a-active-retry', 'user', 'message', '{"text":"retry me"}', 'normal', ?, ?)`,
        )
        .run(now - 2_000, now - 2_000).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, started_at, updated_at)
       VALUES ('ta-act-1', 'a-active-retry', 'turn-a1', 1, 1, 3, 'failed', '429 rate_limit', ?, ?)`,
    ).run(now - 1_500, now - 1_000);
    db.prepare(
      `INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
       VALUES ('ta-act-1', 'a-active-retry', ?, 1, 'failed', ?)`,
    ).run(undrainedSeq, now - 1_000);

    const projected = batchProjectActorRuntimeStates(
      db,
      [
        makeActor('a-recovered', { status: 'idle', updated_at: now }),
        makeActor('a-stale-batch', { status: 'idle', updated_at: now }),
        makeActor('a-active-retry', { status: 'idle', updated_at: now }),
      ],
      now,
    );

    assert.equal(projected.get('a-recovered')?.kind, 'queued');
    assert.equal(projected.get('a-recovered')?.pendingInboxCount, 1);

    assert.equal(projected.get('a-stale-batch')?.kind, 'queued');
    assert.equal(projected.get('a-stale-batch')?.pendingInboxCount, 1);

    assert.equal(projected.get('a-active-retry')?.kind, 'cooldown');
    assert.equal(projected.get('a-active-retry')?.attempt, 2);
    assert.equal(projected.get('a-active-retry')?.maxAttempts, 3);
  });

  it('SSOT regression: reads Runner runtime-state.json with cooldownByFamily isolation, auto-recovery, and ignores dead slot_health', () => {
    const rtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3713-rt-ssot-'));
    const rtDbPath = path.join(rtDir, 'state.db');
    const rtKdb = openKernelDb(rtDbPath);
    const rtDb = rtKdb.raw;

    try {
      const now = 1_760_000_000_000;
      const claudeUntil1 = now + 45_000;
      const claudeUntil2 = now + 90_000;
      const statePath = path.join(rtDir, 'runtime-state.json');

      const insertActor = rtDb.prepare(
        `INSERT INTO actors (id, kind, parent_id, name, status, model, updated_at)
         VALUES (?, 'worker', 'root', ?, 'idle', ?, ?)`,
      );
      const insertInbox = rtDb.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES (?, 'user', 'message', '{"text":"go"}', 'normal', ?, ?)`,
      );

      insertActor.run('a-agy-claude', 'AgyClaude', 'delegate:agy/claude-opus-5-5-high', now);
      insertActor.run('a-bare-sonnet', 'BareSonnet', 'sonnet', now);
      insertActor.run('a-agy-gemini', 'AgyGemini', 'delegate:agy/gemini-4-neon', now);
      insertActor.run('a-agy-default', 'AgyDefault', 'delegate:agy', now);
      insertActor.run('a-codex-gpt', 'CodexGpt', 'delegate:codex/gpt-5.4', now);
      insertActor.run('a-no-model', 'NoModel', null, now);
      for (const id of ['a-agy-claude', 'a-bare-sonnet', 'a-agy-gemini', 'a-agy-default', 'a-codex-gpt', 'a-no-model']) {
        insertInbox.run(id, now - 500, now - 500);
      }

      const wireActors: WireActor[] = [
        makeActor('a-agy-claude', { model: 'delegate:agy/claude-opus-5-5-high', updated_at: now }),
        makeActor('a-bare-sonnet', { model: 'sonnet', updated_at: now }),
        makeActor('a-agy-gemini', { model: 'delegate:agy/gemini-4-neon', updated_at: now }),
        makeActor('a-agy-default', { model: 'delegate:agy', updated_at: now }),
        makeActor('a-codex-gpt', { model: 'delegate:codex/gpt-5.4', updated_at: now }),
        makeActor('a-no-model', { model: null, updated_at: now }),
      ];

      // 0. Seed stale rows in dead legacy SQLite slot_health table — MUST be completely ignored
      rtDb.exec(`
        CREATE TABLE IF NOT EXISTS slot_health (
          pool TEXT NOT NULL,
          slot_id TEXT NOT NULL,
          state TEXT NOT NULL,
          cooldown_until INTEGER,
          cooldown_streak INTEGER NOT NULL DEFAULT 0,
          http_status INTEGER,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (pool, slot_id)
        ) STRICT;
      `);
      rtDb.prepare(
        `INSERT INTO slot_health (pool, slot_id, state, cooldown_until, cooldown_streak, http_status, updated_at)
         VALUES ('agy', 'legacy-slot', 'cooldown', ?, 3, 429, ?)`,
      ).run(now + 120_000, now - 1_000);

      const withoutRuntimeState = batchProjectActorRuntimeStates(rtDb, wireActors, now);
      assert.equal(withoutRuntimeState.get('a-agy-claude')?.kind, 'queued', 'dead slot_health must not trigger cooldown');
      assert.equal(withoutRuntimeState.get('a-agy-gemini')?.kind, 'queued');
      assert.equal(queryEarliestActorRuntimeRetryAt(rtDb, now), null, 'dead slot_health must not affect retryAt');

      // 1. Only agy-01 is cooling down on claude while agy-02 is a healthy sibling in pools.agy (never wrote to runtimes)
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          stateRevision: 1,
          updatedAt: now,
          pools: { agy: ['agy-01', 'agy-02'], codex: ['codex-01'] },
          runtimes: {
            'agy-01': {
              cooldownUntil: null,
              consecutive429s: 0,
              lastUsedAt: now - 1_000,
              last429At: null,
              cooldownByFamily: {
                claude: { cooldownUntil: claudeUntil1, consecutive429s: 1, last429AtMs: now - 500 },
              },
            },
          },
        }),
      );
      const partialProj = batchProjectActorRuntimeStates(rtDb, wireActors, now);
      assert.equal(partialProj.get('a-agy-claude')?.kind, 'queued', 'healthy sibling agy-02 prevents false all_cooldown');
      assert.equal(partialProj.get('a-agy-gemini')?.kind, 'queued');
      assert.equal(queryEarliestActorRuntimeRetryAt(rtDb, now), null);

      // 2. Both agy-01 & agy-02 cooling down on claude (429), while gemini & codex remain completely healthy
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          stateRevision: 2,
          updatedAt: now,
          pools: { agy: ['agy-01', 'agy-02'], codex: ['codex-01'] },
          runtimes: {
            'agy-01': {
              cooldownUntil: null,
              consecutive429s: 0,
              lastUsedAt: now - 1_000,
              last429At: null,
              cooldownByFamily: {
                claude: { cooldownUntil: claudeUntil1, consecutive429s: 2, last429AtMs: now - 500 },
              },
            },
            'agy-02': {
              cooldownUntil: null,
              consecutive429s: 0,
              lastUsedAt: now - 1_000,
              last429At: null,
              cooldownByFamily: {
                claude: { cooldownUntil: claudeUntil2, consecutive429s: 1, last429AtMs: now - 400 },
              },
            },
          },
        }),
      );

      const familyProj = batchProjectActorRuntimeStates(rtDb, wireActors, now);
      assert.equal(familyProj.get('a-agy-claude')?.kind, 'cooldown');
      assert.equal(familyProj.get('a-agy-claude')?.retryAt, claudeUntil1);
      assert.equal(familyProj.get('a-agy-claude')?.reason, 'all_cooldown:claude');
      assert.equal(familyProj.get('a-bare-sonnet')?.kind, 'cooldown');
      assert.equal(familyProj.get('a-bare-sonnet')?.retryAt, claudeUntil1);
      // Gemini, default agy (-> gemini), codex, and unknown-model actors MUST NOT be falsely marked as cooldown
      assert.equal(familyProj.get('a-agy-gemini')?.kind, 'queued');
      assert.equal(familyProj.get('a-agy-default')?.kind, 'queued');
      assert.equal(familyProj.get('a-codex-gpt')?.kind, 'queued');
      assert.equal(familyProj.get('a-no-model')?.kind, 'queued');
      assert.equal(queryEarliestActorRuntimeRetryAt(rtDb, now), claudeUntil1);

      // 3. Expired cooldown auto-recovers immediately once nowMs >= claudeUntil1 (agy-01 becomes available)
      const afterFirstExpiry = batchProjectActorRuntimeStates(rtDb, wireActors, claudeUntil1);
      assert.equal(afterFirstExpiry.get('a-agy-claude')?.kind, 'queued');
      assert.equal(afterFirstExpiry.get('a-bare-sonnet')?.kind, 'queued');
      assert.equal(queryEarliestActorRuntimeRetryAt(rtDb, claudeUntil1), null);

      // 4. Mixed 403 halt sentinel (agy-01) + claude family cooldown (agy-02) -> claude cools down until claudeUntil2, gemini stays queued
      fs.mkdirSync(path.join(rtDir, 'locks'), { recursive: true });
      fs.writeFileSync(
        path.join(rtDir, 'locks', 'runtime-halted-agy-01.json'),
        JSON.stringify({ runtimeId: 'agy-01', agentType: 'agy', haltedAt: now - 10_000, reason: '403 suspended', errorCode: 'ACCOUNT_FATAL_403' }),
      );
      const mixedProj = batchProjectActorRuntimeStates(rtDb, wireActors, claudeUntil1);
      assert.equal(mixedProj.get('a-agy-claude')?.kind, 'cooldown');
      assert.equal(mixedProj.get('a-agy-claude')?.retryAt, claudeUntil2);
      assert.equal(mixedProj.get('a-agy-gemini')?.kind, 'queued');
      assert.equal(queryEarliestActorRuntimeRetryAt(rtDb, claudeUntil1), claudeUntil2);

      // 5. Account-wide global cooldownUntil (legacy / non-family 429) blocks both claude & gemini on agy, not codex; auto-recovers after expiry
      fs.rmSync(path.join(rtDir, 'locks'), { recursive: true, force: true });
      const globalUntil = now + 30_000;
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          stateRevision: 3,
          updatedAt: now,
          pools: { agy: ['agy-01'], codex: ['codex-01'] },
          runtimes: {
            'agy-01': { cooldownUntil: globalUntil, consecutive429s: 2, lastUsedAt: now - 500, last429At: now - 500 },
          },
        }),
      );
      const globalProj = batchProjectActorRuntimeStates(rtDb, wireActors, now);
      assert.equal(globalProj.get('a-agy-claude')?.kind, 'cooldown');
      assert.equal(globalProj.get('a-agy-claude')?.retryAt, globalUntil);
      assert.equal(globalProj.get('a-agy-claude')?.reason, 'all_cooldown');
      assert.equal(globalProj.get('a-agy-gemini')?.kind, 'cooldown');
      assert.equal(globalProj.get('a-agy-gemini')?.retryAt, globalUntil);
      assert.equal(globalProj.get('a-codex-gpt')?.kind, 'queued');
      assert.equal(queryEarliestActorRuntimeRetryAt(rtDb, now), globalUntil);

      const globalRecovered = batchProjectActorRuntimeStates(rtDb, wireActors, globalUntil + 1);
      assert.equal(globalRecovered.get('a-agy-claude')?.kind, 'queued');
      assert.equal(globalRecovered.get('a-agy-gemini')?.kind, 'queued');
      assert.equal(queryEarliestActorRuntimeRetryAt(rtDb, globalUntil + 1), null);

      // 6. R1 P1-1 & P1-3: retired healthy accounts do NOT mask active cooldowns, and api:*/mock/* actors are strictly exempt
      insertActor.run('a-direct-api', 'DirectApi', 'api:anthropic/claude-opus-4-6', now);
      insertActor.run('a-mock', 'MockActor', 'mock/leaf-agent', now);
      insertInbox.run('a-direct-api', now - 500, now - 500);
      insertInbox.run('a-mock', now - 500, now - 500);
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          stateRevision: 4,
          updatedAt: now,
          pools: { agy: ['agy-02'] },
          runtimes: {
            'agy-01': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 5_000, last429At: null },
            'agy-02': { cooldownUntil: globalUntil, consecutive429s: 2, lastUsedAt: now - 500, last429At: now - 500 },
          },
        }),
      );
      const r1Proj = batchProjectActorRuntimeStates(
        rtDb,
        [
          makeActor('a-agy-claude', { model: 'delegate:agy/claude-opus-5-5-high', updated_at: now }),
          makeActor('a-direct-api', { model: 'api:anthropic/claude-opus-4-6', updated_at: now }),
          makeActor('a-mock', { model: 'mock/leaf-agent', updated_at: now }),
        ],
        now,
      );
      assert.equal(r1Proj.get('a-agy-claude')?.kind, 'cooldown', 'retired agy-01 must not mask active agy-02 cooldown');
      assert.equal(r1Proj.get('a-agy-claude')?.retryAt, globalUntil);
      assert.equal(r1Proj.get('a-direct-api')?.kind, 'queued', 'direct api:* actor must not inherit CLI pool cooldown');
      assert.equal(r1Proj.get('a-mock')?.kind, 'queued', 'mock/* actor must not inherit CLI pool cooldown');
    } finally {
      try { rtKdb.close(); } catch { /* ignore */ }
      fs.rmSync(rtDir, { recursive: true, force: true });
    }
  });

  it('R1 P1-2: response-cache freshnessToken invalidates and overwrites in-place with zero zombie cache entries', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cache-freshness-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    try {
      const makeFakeRes = () => {
        let body = '';
        return {
          get body() { return body; },
          writeHead: () => {},
          end: (chunk?: string | Buffer) => {
            if (chunk !== undefined) body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          },
        };
      };

      let computeCount = 0;
      for (let i = 0; i < 20; i += 1) {
        const token = `sig-${i}`;
        const res1 = makeFakeRes();
        await sendCachedJson(
          store,
          res1 as never,
          'bootstrap|0||1',
          () => ({ gen: ++computeCount, token }),
          { domain: 'bootstrap', freshnessToken: token, coalesceMs: 0 },
        );
        assert.deepEqual(JSON.parse(res1.body), { gen: i + 1, token });

        // Same freshnessToken + same data_version -> warm cache hit (computeCount unchanged)
        const res2 = makeFakeRes();
        await sendCachedJson(
          store,
          res2 as never,
          'bootstrap|0||1',
          () => ({ gen: ++computeCount, token }),
          { domain: 'bootstrap', freshnessToken: token, coalesceMs: 0 },
        );
        assert.deepEqual(JSON.parse(res2.body), { gen: i + 1, token });

        // Strictly 1 entry in cache across all 20 token rotations (zero zombie key accumulation)
        assert.equal(getResponseCacheEntryCount(store), 1);
      }
      assert.equal(computeCount, 20);
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Obsidian Vault-relative deliverables/... extraction and safe resolution', () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3713-deliv-'));
  const outsideFile = path.join(os.tmpdir(), `leaf-i3713-outside-${process.pid}.md`);
  fs.writeFileSync(outsideFile, 'secret outside root\n', 'utf8');

  after(() => {
    fs.rmSync(workRoot, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  });

  it('extracts relative deliverables/... links and rejects traversal or sensitive paths', () => {
    const text = [
      '交付物如下：',
      '- ![[deliverables/I3713/report.md]]',
      '- ![[deliverables/I3713/design.html|交互原型]]',
      '![[deliverables/../../etc/passwd]]',
      '![[deliverables/I3713/.env]]',
      '![[deliverables/I3713/server.key]]',
      '![[https://example.com/deliverables/I3713/remote.md]]',
    ].join('\n');

    const extracted = extractFileLinksFromText(text, { canonicalHost: 'mac' });
    assert.deepEqual(
      extracted.map((f) => ({ path: f.path, canonical: f.deliverable?.path, kind: f.kind, format: f.format })),
      [
        { path: 'deliverables/I3713/report.md', canonical: 'deliverables/I3713/report.md', kind: 'embed', format: 'md' },
        { path: 'deliverables/I3713/design.html', canonical: 'deliverables/I3713/design.html', kind: 'embed', format: 'html' },
      ],
    );
  });

  it('resolves deliverables/... under root, root/Master, and 1-level project subdir while blocking traversal, symlinks, and secrets', () => {
    const directFile = path.join(workRoot, 'deliverables/I3713/direct.md');
    const masterFile = path.join(workRoot, 'Master/deliverables/I3713/master.html');
    const projectFile = path.join(workRoot, 'ProjectA/deliverables/I3713/project.md');
    const secretFile = path.join(workRoot, 'Master/deliverables/I3713/private.key');
    const escapeLink = path.join(workRoot, 'deliverables/I3713/escape.md');

    for (const f of [directFile, masterFile, projectFile, secretFile]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'ok\n', 'utf8');
    }
    fs.symlinkSync(outsideFile, escapeLink);

    const opts = { roots: [workRoot] };

    const rDirect = resolveSafeWorkFilePath('deliverables/I3713/direct.md', opts);
    assert.equal(rDirect.ok, true);
    if (rDirect.ok) assert.equal(rDirect.realPath, fs.realpathSync(directFile));

    const rMaster = resolveSafeWorkFilePath('deliverables/I3713/master.html', opts);
    assert.equal(rMaster.ok, true);
    if (rMaster.ok) assert.equal(rMaster.realPath, fs.realpathSync(masterFile));

    const rProject = resolveSafeWorkFilePath('deliverables/I3713/project.md', opts);
    assert.equal(rProject.ok, true);
    if (rProject.ok) assert.equal(rProject.realPath, fs.realpathSync(projectFile));

    const rTraversal = resolveSafeWorkFilePath('deliverables/../../etc/passwd', opts);
    assert.equal(rTraversal.ok, false);
    if (!rTraversal.ok) assert.equal(rTraversal.status, 400);

    const rSecret = resolveSafeWorkFilePath('deliverables/I3713/private.key', opts);
    assert.equal(rSecret.ok, false);
    if (!rSecret.ok) assert.equal(rSecret.status, 403);

    const rEscape = resolveSafeWorkFilePath('deliverables/I3713/escape.md', opts);
    assert.equal(rEscape.ok, false);
    if (!rEscape.ok) assert.equal(rEscape.status, 403);

    // R1 P2 security: URI schemes must fail closed with 400 BAD_REQUEST before stripHostPrefix / realpathSync
    for (const uri of [
      'file:///etc/passwd',
      `file://${directFile}`,
      `http://${directFile.replace(/^\/+/, '')}`,
      `https://${directFile.replace(/^\/+/, '')}`,
      'https://example.com/deliverables/I3713/direct.md',
      'ftp://files.internal/deliverables/I3713/direct.md',
    ]) {
      const res = resolveSafeWorkFilePath(uri, opts);
      assert.equal(res.ok, false, `URI scheme must be rejected: ${uri}`);
      if (!res.ok) {
        assert.equal(res.status, 400, `URI scheme must return 400 BAD_REQUEST: ${uri}`);
        assert.equal(res.code, 'BAD_REQUEST');
      }
    }

    // Legitimate <host>:/... deliverable key (no ://) continues to resolve cleanly
    const rHostPrefixed = resolveSafeWorkFilePath(`mac:${directFile}`, opts);
    assert.equal(rHostPrefixed.ok, true);
    if (rHostPrefixed.ok) assert.equal(rHostPrefixed.realPath, fs.realpathSync(directFile));

    // R1 P2 determinism: multi-workspace sibling fallback resolves in deterministic lexicographical order (ProjectA before ProjectB)
    const collisionB = path.join(workRoot, 'ProjectB/deliverables/I3713/collision.md');
    const collisionA = path.join(workRoot, 'ProjectA/deliverables/I3713/collision.md');
    fs.mkdirSync(path.dirname(collisionB), { recursive: true });
    fs.writeFileSync(collisionB, 'from B\n', 'utf8');
    fs.mkdirSync(path.dirname(collisionA), { recursive: true });
    fs.writeFileSync(collisionA, 'from A\n', 'utf8');

    const rCollision = resolveSafeWorkFilePath('deliverables/I3713/collision.md', opts);
    assert.equal(rCollision.ok, true);
    if (rCollision.ok) assert.equal(rCollision.realPath, fs.realpathSync(collisionA));
  });
});

describe('Gateway cleanup and hardening regressions', () => {
  it('deletes legacy DeliverablesIndex mirror files and reads getDeliverableOrigin strictly from authoritative deliverables table', () => {
    const storeDir = path.resolve(import.meta.dirname, '..', 'src', 'store');
    assert.equal(fs.existsSync(path.join(storeDir, 'deliverables-index.ts')), false);
    assert.equal(fs.existsSync(path.join(storeDir, 'deliverables-extract.ts')), false);
    assert.equal(fs.existsSync(path.join(storeDir, 'deliverables-table.ts')), false);

    const dir = makeTmpDir('leaf-i4096-origin-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = 1_780_000_000_000;
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?),
                    ('proj-a', 'worker', 'Alpha', 'root', 'proj-a', 'idle', 'gemini-4-neon', '.', 5000, 0, ?)`,
          )
          .run(now, now);
        // Active deliverable + soft-retired deliverable in authoritative table
        const insDeliv = kdb.raw.prepare(
          `INSERT INTO deliverables
             (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
           VALUES (?, ?, ?, ?, ?, 'md', 'link', ?, ?, ?, 0, ?, ?, ?)`,
        );
        insDeliv.run('issue', 'I10', 0, '~/LeafAgent/projects/report.md', 'report.md', 'body:I10', 'proj-a', now + 100, 'v1', now + 100, 0);
        insDeliv.run('hist', 'msg20', 0, '/Users/dev/LeafAgent/projects/report.md', 'report.md', 'msg20', 'proj-a', now + 200, 'v2', now + 200, 0);
        insDeliv.run('issue', 'I11', 0, '~/LeafAgent/projects/retired.md', 'retired.md', 'body:I11', 'proj-a', now + 300, 'retired', now + 300, 1);

        // Even if legacy issues/messages_meta still mention retired.md and a deletion sync_action exists,
        // Gateway must NOT bypass authoritative deliverables table.
        kdb.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
             VALUES ('I11', 11, 'Retired', 'See [[~/LeafAgent/projects/retired.md]]', 'todo', 1, 'root', ?, ?, '{}')`,
          )
          .run(now + 300, now + 300);
        kdb.appendSyncAction('issue', 'I99', 'delete', {}, now + 350);
      });

      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const origin = ro.getDeliverableOrigin('mac:~/LeafAgent/projects/report.md');
        assert.equal(origin.target, 'local:~/LeafAgent/projects/report.md');
        assert.equal(origin.message, 'msg20');
        assert.equal(origin.versions, 2);
        assert.equal(origin.from, 'proj-a');
        assert.equal(origin.origin?.project, 'proj-a');

        const retired = ro.getDeliverableOrigin('mac:~/LeafAgent/projects/retired.md');
        assert.equal(retired.origin, undefined, 'removed_from_source=1 must not be resurrected via legacy table bypass');
      } finally {
        ro.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/api/monitor/spend avoids SCAN mm on ANALYZEd tables, chunks async scans without freezing the event loop, and stays warm across unrelated DB writes', async () => {
    const dir = makeTmpDir('leaf-i4099-spend-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      kdb.inTransaction(() => {
        kdb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
             VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'openai/gpt-5', '.', 100000, 12000, ?)`,
          )
          .run(now);
        const ins = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, 'root', NULL, 'assistant', ?, '', NULL, 0, ?, ?, ?)`,
        );
        // 6,000 rows: half with usage/cost (exercising multiple chunks of 1,000), half empty meta
        for (let i = 0; i < 6_000; i += 1) {
          const kind = i % 10 === 0 ? 'delegate' : 'assistant';
          const hasSpend = i % 2 === 0;
          const meta = hasSpend
            ? JSON.stringify({ inputTokens: 100, cacheReadTokens: 40, outputTokens: 20, model: 'openai/gpt-5' })
            : '{}';
          ins.run(`m-${i}`, kind, hasSpend ? 1 : 0, now - (6_000 - i) * 100, meta);
        }
      });
      kdb.raw.exec('ANALYZE');

      // 1. Query plan check on ANALYZEd large table: zero SCAN mm on both ALL and WINDOW queries
      const allPlan = (
        kdb.raw.prepare(`EXPLAIN QUERY PLAN ${MONITOR_SPEND_MSG_ALL_SQL}`).all() as Array<{ detail: string }>
      ).map((r) => r.detail).join(' | ');
      const winPlan = (
        kdb.raw.prepare(`EXPLAIN QUERY PLAN ${MONITOR_SPEND_MSG_WINDOW_SQL}`).all(now - 86_400_000) as Array<{ detail: string }>
      ).map((r) => r.detail).join(' | ');
      assert.match(allPlan, /SEARCH mm USING INDEX idx_messages_kind_created/, `unexpected ALL plan: ${allPlan}`);
      assert.doesNotMatch(allPlan, /\bSCAN mm\b/);
      assert.match(winPlan, /SEARCH mm USING INDEX idx_messages_kind_created/, `unexpected WINDOW plan: ${winPlan}`);
      assert.doesNotMatch(winPlan, /\bSCAN mm\b/);

      // 2. Async spend build produces exact spend & token totals
      const ro = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const asyncAll = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!);
        assert.equal(asyncAll.windowSpentCents, 3_000);
        assert.equal(asyncAll.tokens.inputTokens, 3_000 * 140);
        assert.equal(asyncAll.tokens.cacheReadTokens, 3_000 * 40);
        assert.equal(asyncAll.tokens.outputTokens, 3_000 * 20);
        assert.equal(asyncAll.tokens.turnCount, 3_000);

        // Incremental O(delta) append updates window=all accurately
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
             VALUES ('m-delta', 'root', NULL, 'assistant', 'assistant', '', NULL, 0, 50, ?, ?)`,
          )
          .run(now + 10, JSON.stringify({ inputTokens: 200, outputTokens: 50 }));
        const afterDelta = await buildMonitorSpendAsync(ro, SPEND_WINDOWS.get('all')!);
        assert.equal(afterDelta.windowSpentCents, 3_050);
        assert.equal(afterDelta.tokens.turnCount, 3_001);

        // Unrelated inbox write bumps PRAGMA data_version but leaves spend freshness token unchanged
        const dvBefore = ro.getDataVersion();
        const tokenBefore = getMonitorSpendFreshnessToken(ro);
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES ('root', 'system', 'alarm', '{}', 'now', ?, ?)`,
          )
          .run(now + 20, now + 20);
        assert.notEqual(ro.getDataVersion(), dvBefore, 'unrelated inbox write must bump data_version');
        assert.equal(
          getMonitorSpendFreshnessToken(ro),
          tokenBefore,
          'unrelated inbox write must NOT invalidate monitor spend freshness token',
        );
      } finally {
        ro.close();
      }

      // 3. HTTP route /api/monitor/spend preserves ETag/304 across unrelated inbox writes and refreshes on new spend
      const gw = await startGateway({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        requireAuth: false,
      });
      try {
        const { url: baseUrl } = gw.address();
        const r1 = await fetch(`${baseUrl}/api/monitor/spend?window=all`);
        assert.equal(r1.status, 200);
        const etag1 = r1.headers.get('etag');
        assert.ok(etag1, 'expected ETag on /api/monitor/spend');
        const body1 = (await r1.json()) as { windowSpentCents: number };
        assert.equal(body1.windowSpentCents, 3_050);

        // Unrelated write to inbox -> still 304 Not Modified!
        kdb.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES ('root', 'system', 'alarm', '{}', 'now', ?, ?)`,
          )
          .run(now + 30, now + 30);
        const r2 = await fetch(`${baseUrl}/api/monitor/spend?window=all`, {
          headers: { 'If-None-Match': etag1 },
        });
        assert.equal(r2.status, 304, 'unrelated inbox writes must not thrash /api/monitor/spend response cache');

        // Real spend insert -> immediately returns 200 with updated spend!
        kdb.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
             VALUES ('m-live', 'root', NULL, 'assistant', 'assistant', '', NULL, 0, 75, ?, ?)`,
          )
          .run(now + 40, JSON.stringify({ inputTokens: 300, outputTokens: 60 }));
        const r3 = await fetch(`${baseUrl}/api/monitor/spend?window=all`, {
          headers: { 'If-None-Match': etag1 },
        });
        assert.equal(r3.status, 200);
        const body3 = (await r3.json()) as { windowSpentCents: number };
        assert.equal(body3.windowSpentCents, 3_125);
      } finally {
        await gw.close();
      }
    } finally {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards Kernel acquiredLease.leaseEpoch through buildActorTurnAssignInput and dispatchTurn so reused worktree reconnect aligns with LeaseStateMachine', async () => {
    // 1. Pure unit check on buildActorTurnAssignInput
    const baseCandidate = { actorId: 'worker-wt', kind: 'worker', oldestInboxSeq: 1 };
    const withEpoch = buildActorTurnAssignInput(baseCandidate, 'agy', 'turn-epoch-2', 'agy/gemini', 'wl-2', 2);
    assert.equal(withEpoch.leaseEpoch, 2);
    assert.equal(withEpoch.worktreeLeaseId, 'wl-2');
    const withoutEpoch = buildActorTurnAssignInput(baseCandidate, 'agy', 'turn-no-epoch', 'agy/gemini', 'wl-1', undefined);
    assert.equal('leaseEpoch' in withoutEpoch, false);
    const invalidEpoch = buildActorTurnAssignInput(baseCandidate, 'agy', 'turn-bad-epoch', 'agy/gemini', 'wl-1', 0);
    assert.equal('leaseEpoch' in invalidEpoch, false);

    // 2. End-to-end reused worktree reconnect test (Turn 1 epoch=1 -> release -> Turn 2 epoch=2 -> reconnect)
    const tmp = makeTmpDir('leaf-i4105-epoch-');
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'worker-wt-reuse');
    fs.mkdirSync(wtDir, { recursive: true });
    try {
      let now = 10_000;
      const leaseMachine = new LeaseStateMachine({ disableRealTimers: true, now: () => now });
      const dispatches: Array<{ nodeId: string; frame: BridgeTurnAssignInput }> = [];
      const node: RegisteredNodeState = {
        nodeId: 'node-1',
        os: 'linux',
        arch: 'x64',
        runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        status: 'online',
        placement: 'server',
        transportMode: 'local-fs',
        connected: true,
        sessionId: 'sess-1',
        connectedAt: now,
        lastSeenAt: now,
      };
      const bridge: NodeTurnDispatchBridge = {
        connectedNodeIds: () => [node.nodeId],
        listNodes: () => [node],
        getNode: (id) => (id === node.nodeId ? node : null),
        getTurnLease: (turnId) => leaseMachine.getLease(turnId),
        dispatchTurn: (nodeId, assignFrame): DispatchTurnResult => {
          assertProtocolHygiene(assignFrame, 'turn.assign');
          dispatches.push({ nodeId, frame: assignFrame });
          // Mirrors ControlPlaneWssServer.dispatchTurn: passes explicit req.leaseEpoch into LeaseStateMachine
          const res = leaseMachine.assignTurn(assignFrame.turnId, nodeId, now, assignFrame.leaseEpoch);
          return res.ok ? { ok: true, lease: res.lease } : res;
        },
        wssServer: { leaseMachine },
      };

      let kernelEpoch = 0;
      let seq = 1;
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: bridge,
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        getSchedulerState: () => ({ draining: false }),
        listRunnable: () => [
          {
            actorId: 'worker-wt-reuse',
            kind: 'worker',
            workDir: wtDir,
            workspace: {
              kind: 'worktree',
              id: 'worker-wt-reuse',
              root: wtDir,
              repo: path.join(tmp, 'repo'),
              branch: 'leaf/worker-wt-reuse',
              writeScope: ['.'],
            },
            oldestInboxSeq: seq,
          },
        ],
        now: () => now,
        kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
          if (req.op === 'worktree_lease.acquire') {
            kernelEpoch += 1;
            return {
              ok: true,
              reacquired: false,
              lease: {
                leaseId: String(req.leaseId),
                nodeId: String(req.nodeId),
                actorId: String(req.actorId),
                turnId: String(req.turnId),
                worktreePath: String(req.worktreePath),
                branch: req.branch ?? null,
                leaseEpoch: kernelEpoch,
                status: 'active',
                acquiredAt: now,
                heartbeatAt: now,
                expiresAt: now + 60_000,
                releasedAt: null,
              },
            } as T;
          }
          if (req.op === 'worktree_lease.release') {
            return { ok: true, released: true, lease: { leaseId: req.leaseId, status: 'released' } } as T;
          }
          return { ok: true } as T;
        },
        env: {},
      });

      // Turn 1 -> Kernel epoch 1
      assert.equal(await dispatcher.tickOnce(), 1);
      const turn1 = dispatches[0]!.frame;
      assert.equal(turn1.leaseEpoch, 1);
      assert.equal(leaseMachine.getLease(turn1.turnId)?.leaseEpoch, 1);

      // Complete Turn 1 so worktree is released and reused by Turn 2
      leaseMachine.completeTurn(turn1.turnId, 'node-1', 1, 'ok', now);
      dispatcher.onTurnComplete(turn1.turnId, 'ok', { leaseEpoch: 1, nodeId: 'node-1' });
      now += 100;
      seq += 1;

      // Turn 2 reuses same worktree -> Kernel increments leaseEpoch to 2
      assert.equal(await dispatcher.tickOnce(), 1);
      const turn2 = dispatches[1]!.frame;
      assert.equal(turn2.leaseEpoch, 2, 'dispatchTurn must forward Kernel worktree_lease.leaseEpoch=2');
      assert.equal(leaseMachine.getLease(turn2.turnId)?.leaseEpoch, 2, 'LeaseStateMachine must align with Kernel leaseEpoch=2');

      // Disconnect & reconnect with epoch=2 -> reconciled as continue (not stale_epoch!)
      leaseMachine.onNodeDisconnected('node-1', now + 50);
      const okReconcile = leaseMachine.reconcileNodeHandshake(
        'node-1',
        [{ turnId: turn2.turnId, leaseEpoch: 2, state: 'running' }],
        now + 100,
      );
      assert.equal(okReconcile.directives.length, 1);
      assert.equal(okReconcile.directives[0]!.action, 'continue');
      assert.equal(okReconcile.directives[0]!.leaseEpoch, 2);

      // Stale epoch=1 reconnect for turn2 must still be fenced with cancel_stale (stale_epoch)
      leaseMachine.onNodeDisconnected('node-1', now + 150);
      const staleReconcile = leaseMachine.reconcileNodeHandshake(
        'node-1',
        [{ turnId: turn2.turnId, leaseEpoch: 1, state: 'running' }],
        now + 200,
      );
      assert.equal(staleReconcile.directives.length, 1);
      assert.equal(staleReconcile.directives[0]!.action, 'cancel_stale');
      assert.equal(staleReconcile.directives[0]!.reason, 'stale_epoch');

      await dispatcher.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('gateway & feishu regressions', () => {
  const tempDirs: string[] = [];
  const makeTmpDir = (prefix: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Unicode / Chinese inbound filename preservation + safety
  // ---------------------------------------------------------------------------
  it('preserves distinct Chinese contract filenames in Feishu inbound poll + disk download + Gateway /api/attachments', async () => {
    const tmpDir = makeTmpDir('leaf-i4180-');
    const attachmentsDir = path.join(tmpDir, 'attachments');
    fs.mkdirSync(attachmentsDir, { recursive: true });

    const files = [
      { msgId: 'om_0', fileKey: 'fk_0', fileName: '采购合同原稿.txt', content: '合同条款0', mime: 'text/plain' },
      { msgId: 'om_1', fileKey: 'fk_1', fileName: '采购合同终稿.txt', content: '合同条款1', mime: 'text/plain' },
      { msgId: 'om_2', fileKey: 'fk_2', fileName: 'contract-final.txt', content: 'english terms', mime: 'text/plain' },
      { msgId: 'om_3', fileKey: 'fk_3', fileName: '..\\..\\采购合同补充.txt', content: '补充协议', mime: 'text/plain' },
    ] as const;

    const resources = new Map<string, { contentType: string; bytes: Buffer }>();
    for (const f of files) {
      resources.set(`${f.msgId}:${f.fileKey}:file`, {
        contentType: f.mime,
        bytes: Buffer.from(f.content, 'utf8'),
      });
    }
    resources.set('om_4:img_cn:image', { contentType: 'image/png', bytes: SAMPLE_PNG });

    const token = `t-i4180-${crypto.randomBytes(4).toString('hex')}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const pollItems = [
      ...files.map((f, idx) => ({
        message_id: f.msgId,
        chat_id: 'oc_contract_chat',
        msg_type: 'file',
        create_time: String(nowSec + idx),
        sender: { sender_type: 'user', id: 'ou_owner' },
        body: { content: JSON.stringify({ file_key: f.fileKey, file_name: f.fileName }) },
      })),
      {
        message_id: 'om_4',
        chat_id: 'oc_contract_chat',
        msg_type: 'file',
        create_time: String(nowSec + 10),
        sender: { sender_type: 'user', id: 'ou_owner' },
        body: { content: JSON.stringify({ file_key: 'img_cn', file_name: '合同截图.png' }) },
      },
    ];
    resources.set('om_4:img_cn:file', { contentType: 'image/png', bytes: SAMPLE_PNG });

    const mockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/open-apis/im/v1/chats/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { chat_mode: 'p2p' } }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/open-apis/im/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { items: pollItems, has_more: false } }));
        return;
      }
      const resMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(url.pathname);
      if (req.method === 'GET' && resMatch) {
        const key = `${decodeURIComponent(resMatch[1]!)}:${decodeURIComponent(resMatch[2]!)}:${url.searchParams.get('type')}`;
        const hit = resources.get(key);
        if (!hit) {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': hit.contentType });
        res.end(hit.bytes);
        return;
      }
      if (req.method === 'POST' && url.pathname.endsWith('/reactions')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { reaction_id: 'r_1' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const mockPort = (mockServer.address() as AddressInfo).port;
    const mockBaseUrl = `http://127.0.0.1:${mockPort}/open-apis`;

    const received: ImInboundMessage[] = [];
    const adapter = new FeishuAdapter({
      appId: 'cli_i4180',
      appSecret: 'sec_i4180',
      apiBase: mockBaseUrl,
      inboundMode: 'poll',
      ownerOpenId: 'ou_owner',
      defaultChatId: 'oc_contract_chat',
      attachmentsDir,
      inboundPollMs: 60_000,
    });

    try {
      await adapter.start({
        resolveRoute: async () => {
          throw new Error('Unexpected route resolution');
        },
        onInbound: async (msg) => {
          received.push(msg);
          return { inboxSeq: received.length, syncSeq: received.length };
        },
      });
      const count = await adapter.pollInboundOnce();
      assert.equal(count, 5);
      assert.equal(received.length, 5);

      // 1. Two same-length Chinese contract filenames remain distinct and legible everywhere
      const draft = received[0]!;
      const finalDoc = received[1]!;
      const english = received[2]!;
      const traversal = received[3]!;
      const cnImage = received[4]!;

      assert.equal(draft.attachments?.[0]?.name, '采购合同原稿.txt');
      assert.equal(finalDoc.attachments?.[0]?.name, '采购合同终稿.txt');
      assert.equal(english.attachments?.[0]?.name, 'contract-final.txt');
      assert.equal(traversal.attachments?.[0]?.name, '采购合同补充.txt');
      assert.equal(cnImage.attachments?.[0]?.name, '合同截图.png');

      assert.ok(draft.text.includes('[file: 采购合同原稿.txt]'), `draft text missing Chinese name: ${draft.text}`);
      assert.ok(finalDoc.text.includes('[file: 采购合同终稿.txt]'), `final text missing Chinese name: ${finalDoc.text}`);
      assert.equal(draft.text.includes('______.txt'), false);
      assert.equal(finalDoc.text.includes('______.txt'), false);

      assert.equal(fs.readFileSync(draft.attachments![0]!.localPath!, 'utf8'), '合同条款0');
      assert.equal(fs.readFileSync(finalDoc.attachments![0]!.localPath!, 'utf8'), '合同条款1');
      assert.equal(fs.readFileSync(english.attachments![0]!.localPath!, 'utf8'), 'english terms');
      assert.equal(fs.readFileSync(traversal.attachments![0]!.localPath!, 'utf8'), '补充协议');
      const canonicalAttachmentsDir = fs.realpathSync(attachmentsDir);
      assert.ok(
        path.resolve(traversal.attachments![0]!.localPath!).startsWith(`${canonicalAttachmentsDir}${path.sep}`),
        'traversal filename must remain strictly inside attachmentsDir',
      );

      // 2. Sanitizer safety invariants (traversal, control chars, bidi RLO, long CJK UTF-8 byte cap)
      assert.equal(sanitizeFileToken('采购合同原稿.txt'), '采购合同原稿.txt');
      assert.equal(sanitizeFileToken('采购合同终稿.txt'), '采购合同终稿.txt');
      assert.equal(sanitizeFileToken('合同\x00\r\n\u202e终稿.txt'), '合同____终稿.txt');
      assert.equal(sanitizeFileToken('../etc/passwd'), '_etc_passwd');
      assert.equal(sanitizeFileToken('...'), 'file');
      const longCjk = sanitizeFileToken(`${'合'.repeat(80)}.txt`);
      assert.ok(longCjk.endsWith('.txt'), `expected .txt preserved: ${longCjk}`);
      assert.ok(longCjk.length <= 80, `expected <=80 chars, got ${longCjk.length}`);
      assert.ok(Buffer.byteLength(longCjk, 'utf8') <= 160, `expected <=160 UTF-8 bytes, got ${Buffer.byteLength(longCjk, 'utf8')}`);

      // 3. Gateway GET /api/attachments/:name serves Unicode PNG filenames while keeping strict blocklist
      const dbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const socketPath = path.join(tmpDir, 'kernel.sock');
      fs.mkdirSync(tracesDir, { recursive: true });
      const kernelDb: KernelDb = openKernelDb(dbPath);
      const kernelServer = new KernelServer(kernelDb, {
        socketPath,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
      });
      await kernelServer.start();
      const gw = new GatewayServer({
        host: '127.0.0.1',
        port: 0,
        stateDbPath: dbPath,
        tracesDir,
        attachmentsDir,
        policyFilePath: path.join(tmpDir, 'policy.json'),
        socketPath,
        requireAuth: false,
        outbound: { pollMs: 60_000 },
      });
      try {
        await gw.start();
        const base = gw.address().url;
        const cnImageBase = path.basename(cnImage.attachments![0]!.localPath!);
        const okRes = await fetch(`${base}/api/attachments/${encodeURIComponent(cnImageBase)}`);
        assert.equal(okRes.status, 200, `expected 200 for Unicode attachment ${cnImageBase}`);
        assert.equal(okRes.headers.get('content-type'), 'image/png');
        assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), SAMPLE_PNG);

        // Unsafe characters / bidi override / over-255-byte UTF-8 name must still return 400
        for (const bad of [
          'bad$char.png',
          encodeURIComponent('om_1_\u202e合同.png'),
          encodeURIComponent(`${'合'.repeat(90)}.png`),
          '..%2F合同.png',
        ]) {
          const badRes = await fetch(`${base}/api/attachments/${bad}`);
          assert.equal(badRes.status, 400, `expected 400 for unsafe segment ${bad}, got ${badRes.status}`);
        }
      } finally {
        await gw.close();
        await kernelServer.close();
        kernelDb.close();
      }
    } finally {
      await adapter.stop();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  // ---------------------------------------------------------------------------
  // Gateway SQLite hot path (actor-runtime-projection) + async uploads usage
  // ---------------------------------------------------------------------------
  it('actor-runtime-projection uses composite (actor_id, attempt_id) index seek & epoch-scoped lookup without ROW_NUMBER sort', () => {
    const tmpDir = makeTmpDir('leaf-i4158-sql-');
    const kdb = openKernelDb(path.join(tmpDir, 'state.db'));
    const db = kdb.raw;

    try {
      const now = 1_700_100_000_000;
      const insertActor = db.prepare(
        `INSERT INTO actors (id, kind, parent_id, name, status, updated_at) VALUES (?, 'worker', 'agent1', ?, 'idle', ?)`,
      );
      insertActor.run('actor-current-epoch', 'CurrentEpoch', now);
      insertActor.run('actor-older-epoch', 'OlderEpoch', now);
      insertActor.run('actor-superseded', 'Superseded', now);

      const insertInbox = db.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, 'user', 'message', '{"text":"work"}', 'normal', ?, ?, ?)`,
      );
      const insertAttempt = db.prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, max_attempts, status, failure_reason, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 3, ?, ?, ?, ?)`,
      );
      const insertLink = db.prepare(
        `INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );

      // Seed 40 historical epochs so ANALYZE reflects realistic long-running history
      db.exec('BEGIN');
      for (let epoch = 1; epoch <= 40; epoch++) {
        for (let i = 0; i < 15; i++) {
          const ts = now - (50 - epoch) * 60_000 + i;
          const seq = Number(insertInbox.run('actor-current-epoch', ts, ts + 1, ts).lastInsertRowid);
          const attId = `hist-e${epoch}-${i}`;
          insertAttempt.run(attId, 'actor-current-epoch', `turn-${attId}`, epoch, 1, 'completed', null, ts, ts + 1);
          insertLink.run(attId, 'actor-current-epoch', seq, 1, 'completed', ts + 1);
        }
      }
      // Latest epoch (41): active retryable failure for actor-current-epoch
      const activeSeq = Number(insertInbox.run('actor-current-epoch', now - 1000, null, now - 1000).lastInsertRowid);
      insertAttempt.run('att-cur-fail', 'actor-current-epoch', 'turn-cur-fail', 41, 1, 'failed', 'upstream_503', now - 800, now - 500);
      insertLink.run('att-cur-fail', 'actor-current-epoch', activeSeq, 1, 'failed', now - 500);

      // Each actor's lease epochs are distinct, as in the global scheduler sequence. The actor with the global maximum is the only one eligible for the epoch fast path.
      const olderSeq = Number(insertInbox.run('actor-older-epoch', now - 5000, null, now - 5000).lastInsertRowid);
      insertAttempt.run('att-old-fail', 'actor-older-epoch', 'turn-old-fail', 42, 2, 'failed', '429 rate_limit', now - 4500, now - 4000);
      insertLink.run('att-old-fail', 'actor-older-epoch', olderSeq, 2, 'failed', now - 4000);

      // actor-superseded has the global maximum epoch and a newer completed attempt
      insertInbox.run('actor-superseded', now - 200, null, now - 200);
      insertAttempt.run('att-sup-1', 'actor-superseded', 'turn-sup-1', 40, 1, 'failed', 'upstream_502', now - 9000, now - 8000);
      insertAttempt.run('att-sup-2', 'actor-superseded', 'turn-sup-2', 43, 1, 'completed', null, now - 1000, now - 900);
      db.exec('COMMIT');
      db.exec('ANALYZE');

      // 1. Verify EXPLAIN QUERY PLAN for all four hot-path statements
      const planLines = (sql: string, ...params: (string | number)[]): string[] =>
        (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail);

      const fallbackPlan = planLines(LATEST_TURN_ATTEMPT_FOR_ACTOR_SQL, 'actor-older-epoch');
      assert.ok(
        fallbackPlan.some((d) => /SEARCH turn_attempts USING INDEX idx_turn_attempts_actor_lease \(actor_id=\?\)/i.test(d)),
        `expected actor/lease index fallback seek, got: ${fallbackPlan.join(' | ')}`,
      );
      assert.equal(fallbackPlan.some((d) => /CO-ROUTINE/i.test(d)), false);
      assert.equal(
        fallbackPlan.some((d) => /USE TEMP B-TREE/i.test(d)),
        false,
        `latest actor lookup must stream from actor/lease index: ${fallbackPlan.join(' | ')}`,
      );

      const taiPlan = planLines(TURN_ATTEMPT_INBOX_STATS_BY_ATTEMPT_SQL, now, 'actor-current-epoch', 'att-cur-fail');
      assert.ok(
        taiPlan.some((d) =>
          /SEARCH tai USING COVERING INDEX idx_turn_attempt_inbox_actor_attempt \(actor_id=\? AND attempt_id=\?\)/i.test(d),
        ),
        `expected composite (actor_id=?, attempt_id=?) covering seek on turn_attempt_inbox, got: ${taiPlan.join(' | ')}`,
      );
      assert.equal(
        taiPlan.some((d) => /USE TEMP B-TREE/i.test(d)),
        false,
        `point lookup on turn_attempt_inbox must not allocate temp B-tree: ${taiPlan.join(' | ')}`,
      );

      // 2. Verify behavioral parity across current-epoch, older-epoch fallback, and superseded actors
      const projected = batchProjectActorRuntimeStates(
        db,
        [
          makeActor('actor-current-epoch', { updated_at: now }),
          makeActor('actor-older-epoch', { updated_at: now }),
          makeActor('actor-superseded', { updated_at: now }),
        ],
        now,
      );

      assert.equal(projected.get('actor-current-epoch')?.kind, 'retrying');
      assert.equal(projected.get('actor-current-epoch')?.attempt, 2);
      assert.equal(projected.get('actor-current-epoch')?.reason, 'upstream_503');

      assert.equal(projected.get('actor-older-epoch')?.kind, 'cooldown');
      assert.equal(projected.get('actor-older-epoch')?.attempt, 3);
      assert.equal(projected.get('actor-older-epoch')?.reason, '429 rate_limit');

      assert.equal(projected.get('actor-superseded')?.kind, 'queued');
      assert.equal(projected.get('actor-superseded')?.pendingInboxCount, 1);
    } finally {
      kdb.close();
    }
  });

  it('getUploadsUsedBytes computes usage asynchronously with single-flight deduplication and zero sync fs scans', async () => {
    const uploadsDir = makeTmpDir('leaf-i4158-uploads-');
    const filesDir = path.join(uploadsDir, 'files');
    const imagesDir = path.join(uploadsDir, 'images');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(imagesDir, { recursive: true });

    fs.writeFileSync(path.join(filesDir, 'a.txt'), Buffer.alloc(128, 0x61));
    fs.writeFileSync(path.join(imagesDir, 'b.png'), Buffer.alloc(256, 0x62));
    const externalFile = path.join(makeTmpDir('leaf-i4158-ext-'), 'outside.bin');
    fs.writeFileSync(externalFile, Buffer.alloc(1024, 0x63));
    fs.symlinkSync(externalFile, path.join(filesDir, 'sym.bin'));

    let syncCalls = 0;
    let asyncReaddirCalls = 0;
    const origReaddirSync = fs.readdirSync;
    const origLstatSync = fs.lstatSync;
    const origReaddirAsync = fs.promises.readdir;

    (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
      syncCalls += 1;
      return origReaddirSync(...args);
    }) as typeof fs.readdirSync;
    (fs as unknown as { lstatSync: typeof fs.lstatSync }).lstatSync = ((...args: Parameters<typeof fs.lstatSync>) => {
      syncCalls += 1;
      return origLstatSync(...args);
    }) as typeof fs.lstatSync;
    (fs.promises as unknown as { readdir: typeof fs.promises.readdir }).readdir = ((...args: Parameters<typeof fs.promises.readdir>) => {
      asyncReaddirCalls += 1;
      return origReaddirAsync(...args);
    }) as typeof fs.promises.readdir;

    try {
      // Concurrent cold calls share a single in-flight async walk and make zero sync fs calls
      const results = await Promise.all([
        getUploadsUsedBytes(uploadsDir),
        getUploadsUsedBytes(uploadsDir),
        getUploadsUsedBytes(uploadsDir),
      ]);
      assert.deepEqual(results, [384, 384, 384]);
      assert.equal(syncCalls, 0, 'getUploadsUsedBytes must never invoke readdirSync/lstatSync on Gateway event loop');
      assert.equal(asyncReaddirCalls, 3, 'single-flight scan should visit root + files + images exactly once');

      // Warm cache hit does zero additional filesystem I/O
      const warm = await getUploadsUsedBytes(uploadsDir);
      assert.equal(warm, 384);
      assert.equal(asyncReaddirCalls, 3);
    } finally {
      (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = origReaddirSync;
      (fs as unknown as { lstatSync: typeof fs.lstatSync }).lstatSync = origLstatSync;
      (fs.promises as unknown as { readdir: typeof fs.promises.readdir }).readdir = origReaddirAsync;
    }
  });

  // ---------------------------------------------------------------------------
  // Bounded cleanup of `actor:*` buckets in `node-turn-results.db`
  // ---------------------------------------------------------------------------
  it('bounds actor:* buckets on eviction, actor cap overflow, orphans, age expiry, and terminal actors', () => {
    let store: NodeTurnResultStoreDb | null = null;
    try {
      let clockMs = 1_700_200_000_000;
      const terminalActors = new Set<string>(['del-aged-term', 'del-fresh-term']);

      store = new NodeTurnResultStoreDb(':memory:', {
        maxEntries: 16,
        maxActors: 6,
        maxEntryAgeMs: 10_000,
        terminalActorGraceMs: 2_000,
        sweepIntervalWrites: 4,
        isTerminalActor: (id) => terminalActors.has(id),
        now: () => clockMs,
      });

      // Seed 15 orphaned actor:* keys (no matching turn:* rows) + 1 expired turn + 1 aged terminal + 1 fresh terminal + 1 active
      for (let i = 0; i < 15; i++) {
        store.setRawKey(`actor:del-orphan-${i}`, [`gone-${i}`], clockMs - 50_000);
      }
      store.setRawKey(
        'turn:t-expired',
        { turnId: 't-expired', actorId: 'del-expired', outcome: 'ok', completedAt: clockMs - 20_000 },
        clockMs - 20_000,
      );
      store.setRawKey('actor:del-expired', ['t-expired'], clockMs - 20_000);

      store.setRawKey(
        'turn:t-aged-term',
        { turnId: 't-aged-term', actorId: 'del-aged-term', outcome: 'ok', completedAt: clockMs - 5_000 },
        clockMs - 5_000,
      );
      store.setRawKey('actor:del-aged-term', ['t-aged-term'], clockMs - 5_000);

      store.setRawKey(
        'turn:t-fresh-term',
        { turnId: 't-fresh-term', actorId: 'del-fresh-term', outcome: 'ok', completedAt: clockMs - 500 },
        clockMs - 500,
      );
      store.setRawKey('actor:del-fresh-term', ['t-fresh-term'], clockMs - 500);

      store.setRawKey(
        'turn:t-active',
        { turnId: 't-active', actorId: 'agent1', outcome: 'ok', completedAt: clockMs - 5_000 },
        clockMs - 5_000,
      );
      store.setRawKey('actor:agent1', ['t-active'], clockMs - 5_000);
      store.setRawKey('recent', ['t-fresh-term', 't-active', 't-aged-term', 't-expired'], clockMs);

      // 1. Sweep cleans orphans, expired turns, and aged terminal actors while keeping active + fresh terminal
      store.sweep();

      assert.equal(store.listKeysByPrefix('actor:').length, 2);
      assert.equal(store.getRawKey('actor:del-orphan-0'), null);
      assert.equal(store.getRawKey('actor:del-expired'), null);
      assert.equal(store.getRawKey('turn:t-expired'), null);
      assert.equal(store.getRawKey('actor:del-aged-term'), null);
      assert.equal(store.list({ actorId: 'del-fresh-term' }).length, 1);
      assert.equal(store.list({ actorId: 'agent1' }).length, 1);

      // 2. Churning 30 short-lived workers keeps actor:* strictly <= maxActors (6) and turn:* <= maxEntries (16)
      for (let i = 0; i < 30; i++) {
        clockMs += 100;
        store.set(`turn-short-${i}`, {
          turnId: `turn-short-${i}`,
          actorId: `del-short-${i}`,
          outcome: 'ok',
          completedAt: clockMs,
        });
      }

      const actorCountAfterChurn = store.listKeysByPrefix('actor:').length;
      const turnCountAfterChurn = store.listKeysByPrefix('turn:').length;
      assert.ok(actorCountAfterChurn <= 6, `actor:* rows must stay <= 6, got ${actorCountAfterChurn}`);
      assert.ok(turnCountAfterChurn <= 16, `turn:* rows must stay <= 16, got ${turnCountAfterChurn}`);
      assert.equal(store.getRawKey('actor:del-short-0'), null);
      assert.equal(store.list({ actorId: 'del-short-29' }).length, 1);

      // 3. Advancing clock past terminalActorGraceMs and triggering periodic sweep reclaims newly terminal actor
      terminalActors.add('del-short-29');
      clockMs += 3_000;
      for (let j = 0; j < 4; j++) {
        clockMs += 10;
        store.set(`turn-keep-${j}`, {
          turnId: `turn-keep-${j}`,
          actorId: 'agent1',
          outcome: 'ok',
          completedAt: clockMs,
        });
      }
      assert.equal(
        store.getRawKey('actor:del-short-29'),
        null,
        'aged terminal worker actor:* key must be reclaimed on periodic sweep',
      );
      assert.equal(store.list({ actorId: 'agent1' }).length, 4);
    } finally {
      store?.close();
    }
  });
});
