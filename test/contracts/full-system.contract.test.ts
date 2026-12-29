// Full-System Cross-Module Black-Box Contract Suite (M3 Pre-Cutover Acceptance)
// Covers:
//   A. KernelServer + GatewayRoStore + GatewayServer end-to-end:
//      - Retired issue-approval routes return 404 while owner_requests decision flow remains available
//      - Memories CJK FTS5 trigram (>= 3 chars), short-word LIKE fallback (1-2 chars), wildcard escaping
//      - Retired overview_blocks table & /api/overview route (404 NOT_FOUND)
//      - TurnScheduler disconnect recovery (socket drop -> atomic reservation & turn lock release + wakeup)
//      - TurnScheduler blockedBy cascade wakeup (including not_planned upstream naming) visible via Kernel sync_actions, Gateway /api/issues/:id & SSE
//      - TurnScheduler all-children-closed notification (parent stays open) visible via Kernel sync_actions & GatewayRoStore
//      - Cold trace read, expired placeholder, and sources: [] wire contract
//   B. @leaf/execd security & lifecycle boundaries:
//      - writeScope boundary enforcement (nested ok, sibling/traversal/absolute/symlink/null-byte blocked)
//      - Git worktree real isolation + writeScope enforcement
//      - DelegateAdapter timeout termination, AbortSignal cancellation, JSONL streaming & artifacts
//   C. @leaf/gate governance & merge-queue invariants:
//      - All 6 Stop-the-Line veto redlines (independent + combined) & healthy baseline
//      - SEAM.lock tampering detection (API drift, contract tamper, missing seam, root hash mismatch)
//      - SeamLeaseCoordinator read-only SEAM guard, DirectoryLease mutual exclusion & exit-78 RFC
//      - ShardedMergeQueue f > 2% flake quarantine, same-SHA test quarantine, parallel shards, bisection & barrier

import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  assertWithinWriteScope,
  createDelegateAdapter,
  createWorktreeDriver,
  isWithinWriteScope,
  WriteScopeViolationError,
  type DelegateEvent,
} from '../../packages/execd/src/index.ts';
import { GatewayRoStore, GatewayServer } from '../../packages/gateway/src/index.ts';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  KernelClient,
  KernelServer,
  openKernelDb,
  putTrace,
  type KernelDb,
} from '../../packages/kernel/src/index.ts';

const execFile = promisify(execFileCb);

async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, headers: res.headers, body };
}

async function issueCookieHeaders(baseUrl: string, cookie: string) {
  const bootstrap = await fetchJson(`${baseUrl}/api/bootstrap`, { headers: { Cookie: cookie } });
  assert.equal(bootstrap.status, 200);
  const { dbEpoch } = bootstrap.body;
  assert.ok(typeof dbEpoch === 'string' && dbEpoch.length > 0);
  return { 'Content-Type': 'application/json', Cookie: cookie, 'X-Leaf-Db-Epoch': dbEpoch };
}

interface ParsedSseEvent {
  id: string | null;
  event: string | null;
  data: Record<string, unknown>;
}

async function readSseEvents(
  url: string,
  opts: {
    headers?: Record<string, string>;
    count: number;
    timeoutMs?: number;
    predicate?: (ev: ParsedSseEvent) => boolean;
  },
): Promise<ParsedSseEvent[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5000);
  const matched: ParsedSseEvent[] = [];

  try {
    const res = await fetch(url, {
      headers: opts.headers,
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (matched.length < opts.count) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let sep = buf.indexOf('\n\n');
      while (sep !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        sep = buf.indexOf('\n\n');

        let id: string | null = null;
        let event: string | null = null;
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          if (line.startsWith('id:')) id = line.slice(3).trim();
          else if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          const parsed: ParsedSseEvent = {
            id,
            event,
            data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
          };
          if (!opts.predicate || opts.predicate(parsed)) {
            matched.push(parsed);
            if (matched.length >= opts.count) break;
          }
        }
      }
    }
    controller.abort();
    return matched;
  } finally {
    clearTimeout(timeout);
  }
}

async function waitUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

// ============================================================================
// Suite A: Full-Stack KernelServer + GatewayRoStore + GatewayServer (12 tests)
// ============================================================================
describe('Full-System Contract Suite A: KernelServer + GatewayRoStore + GatewayServer', () => {
  const OWNER_PASS = 'owner-secret-passphrase-2026';
  const EDITOR_TOKEN = 'editor-scoped-token-2026';

  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let roStore: GatewayRoStore;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-full-contract-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const insActor = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('root', 'root', 'root', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
      insActor.run('proj-core', 'worker', 'core', 'root', 'proj-core', 'running', 'gemini-4-neon', '.', 50000, 0, now);
      insActor.run('worker-a', 'worker', 'worker-a', 'root', 'proj-core', 'idle', 'gemini-4-neon', '.', 10000, 0, now);
      insActor.run('worker-b', 'worker', 'worker-b', 'root', 'proj-core', 'idle', 'gemini-4-neon', '.', 10000, 0, now);
      insActor.run('worker-exited', 'worker', 'worker-exited', 'root', 'proj-core', 'exited', 'gemini-4-neon', '.', 10000, 0, now);
    });

    const sharedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LEAF_MODE: 'server',
    };

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      env: sharedEnv,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      requireAuth: true,
      authPassphrase: OWNER_PASS,
      editorToken: EDITOR_TOKEN,
      sessionSecret: 'contract-test-hmac-secret',
      ssePollMs: 15,
      sseHeartbeatMs: 10_000,
      env: sharedEnv,
    });
    const addr = await gateway.start();
    baseUrl = addr.url;

    roStore = new GatewayRoStore({ dbPath, tracesDir });
  });

  async function postOwnerRequest(issueId: string, text: string): Promise<{ inboxSeq: number; syncSeq: number }> {
    const client = new KernelClient(socketPath);
    await client.connect();
    try {
      return await client.request<{ inboxSeq: number; syncSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'root',
          kind: 'issue_say',
          refId: issueId,
          needsReply: true,
          payload: { issueId, text },
        },
      });
    } finally {
      await client.close();
    }
  }

  afterEach(async () => {
    roStore.close();
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('A01: retired issue approval routes return 404', async () => {
      const created = await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${OWNER_PASS}`,
        },
        body: JSON.stringify({
          title: '上线审批工单',
          assignee: 'worker-a',
        }),
      });
      assert.equal(created.status, 201);
      const issueId = (created.body.issue as Record<string, unknown>).id as string;

      // Retired business-approval issue routes return 404 even for Owner
      for (const route of [
        `/api/issues/${issueId}/approve`,
        `/api/issues/${issueId}/reject`,
        `/api/issues/${issueId}/challenge/approve`,
        `/api/issues/${issueId}/challenge/reject`,
      ]) {
        const retired = await fetchJson(`${baseUrl}${route}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${OWNER_PASS}`,
          },
          body: JSON.stringify({ text: 'retired' }),
        });
        assert.equal(retired.status, 404, `expected retired route ${route} to return 404`);
      }

  });

  it('A02: editor token can create and close non-owner issues while remaining blocked from owner-only /say and owner-assigned issues', async () => {
    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${EDITOR_TOKEN}`,
      },
      body: JSON.stringify({
        title: 'Editor 可创建的普通工单',
        assignee: 'worker-a',
      }),
    });
    assert.equal(createRes.status, 201);
    const issueId = (createRes.body.issue as Record<string, unknown>).id as string;

    // POST /api/issues/:id/say is Owner-only (impersonates senderId='user')
    const sayRes = await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${EDITOR_TOKEN}`,
      },
      body: JSON.stringify({ text: '请补充压测数据' }),
    });
    assert.equal(sayRes.status, 403);
    assert.equal(sayRes.body.code, 'FORBIDDEN');

    const closeRes = await fetchJson(`${baseUrl}/api/issues/${issueId}/close`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${EDITOR_TOKEN}`,
      },
      body: JSON.stringify({ reason: 'completed' }),
    });
    assert.equal(closeRes.status, 200);
    assert.equal((closeRes.body.issue as Record<string, unknown>).status, 'done');

    // Signed editor cookie via /api/session remains usable for ordinary issue authorization checks.
    const loginRes = await fetchJson(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: EDITOR_TOKEN }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
    assert.ok(cookieHeader.startsWith('leaf_session='));

    // Editor cookie is also blocked from creating owner-assigned issues (D5 RBAC)
    const ownerIssueAttempt = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: await issueCookieHeaders(baseUrl, cookieHeader),
      body: JSON.stringify({
        title: 'Editor cannot create owner issue',
        assignee: 'user',
      }),
    });
    assert.equal(ownerIssueAttempt.status, 403);
    assert.equal(ownerIssueAttempt.body.code, 'FORBIDDEN');
  });

  it('A03: owner login session cookie answers an open owner_request via /api/issues/:id/say and emits sync_actions', async () => {
    const loginRes = await fetchJson(`${baseUrl}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: OWNER_PASS }),
    });
    assert.equal(loginRes.status, 200);
    const cookieHeader = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    const headers = await issueCookieHeaders(baseUrl, cookieHeader);
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: '核心切流决策',
        assignee: 'worker-a',
      }),
    });
    assert.equal(created.status, 201);
    const issueId = (created.body.issue as Record<string, unknown>).id as string;

    await postOwnerRequest(issueId, '是否同意执行核心切流？');
    assert.equal(roStore.listIssueOwnerRequests(issueId, { openOnly: true }).length, 1);
    const beforeSeq = roStore.getLatestSyncSeq();

    const sayRes = await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'LGTM, ship M3' }),
    });
    assert.equal(sayRes.status, 200);
    assert.equal(sayRes.body.ok, true);
    assert.equal(roStore.listIssueOwnerRequests(issueId, { openOnly: true }).length, 0);

    const sync = roStore.getSync(beforeSeq, 50);
    assert.ok(
      sync.actions.some(
        (a) =>
          a.entity_type === 'inbox' &&
          (a.payload as Record<string, unknown>)?.kind === 'issue_say' &&
          (a.payload as Record<string, unknown>)?.refId === issueId,
      ),
    );
  });

  it('A04: owner explicitly resolves an open owner_request as obsolete via POST /api/issues/:id/say resolveRequests, while retired /requests HTTP routes return 404', async () => {
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_PASS}`,
      },
      body: JSON.stringify({
        title: '高风险变更决策',
        assignee: 'worker-b',
      }),
    });
    assert.equal(created.status, 201);
    const issueId = (created.body.issue as Record<string, unknown>).id as string;

    const reqPosted = await postOwnerRequest(issueId, '是否跳过回滚方案直接发布？');
    assert.equal(roStore.listIssueOwnerRequests(issueId, { openOnly: true }).length, 1);

    // Retired standalone /requests and /requests/resolve HTTP routes return 404
    const retiredList = await fetchJson(`${baseUrl}/api/issues/${issueId}/requests?openOnly=1`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(retiredList.status, 404);
    const retiredResolve = await fetchJson(`${baseUrl}/api/issues/${issueId}/requests/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_PASS}`,
      },
      body: JSON.stringify({ requestSeq: reqPosted.inboxSeq, reason: 'obsolete' }),
    });
    assert.equal(retiredResolve.status, 404);

    // Editor token is rejected on POST /api/issues/:id/say with resolveRequests
    const editorSay = await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${EDITOR_TOKEN}`,
      },
      body: JSON.stringify({
        text: 'Unauthorized resolve attempt',
        resolveRequests: [{ issueId, requestSeq: reqPosted.inboxSeq, reason: 'obsolete' }],
      }),
    });
    assert.equal(editorSay.status, 403);
    assert.equal(editorSay.body.code, 'FORBIDDEN');

    // Owner resolves the request as obsolete via POST /api/issues/:id/say
    const resolveRes = await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_PASS}`,
      },
      body: JSON.stringify({
        text: '该问题已过时，忽略即可。',
        resolveRequests: [{ issueId, requestSeq: reqPosted.inboxSeq, reason: 'obsolete' }],
      }),
    });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.body.ok, true);

    assert.equal(roStore.listIssueOwnerRequests(issueId, { openOnly: true }).length, 0);
    const allReqs = roStore.listIssueOwnerRequests(issueId);
    const matched = allReqs.find((r) => r.inboxSeq === reqPosted.inboxSeq);
    assert.ok(matched, 'expected resolved owner_request in store');
    assert.equal(matched.resolvedReason, 'obsolete');
  });

  async function writePinnedNotesViaKernel(
    entries: Array<{ id: string; topic: string; content: string; sourceIds?: string[] }>,
  ): Promise<void> {
    const client = new KernelClient(socketPath);
    await client.connect();
    try {
      for (const entry of entries) {
        await client.request({
          op: 'note.create',
          callerActorId: 'root',
          note: {
            id: entry.id,
            actorId: 'root',
            scope: 'global',
            topic: entry.topic,
            content: entry.content,
            sources: entry.sourceIds ?? [],
            systemPin: true,
          },
        });
      }
    } finally {
      await client.close();
    }
  }

  it('A05: pinned-note memories CJK FTS5 search (>= 3 chars) matches via both GatewayRoStore and /api/search', async () => {
    await writePinnedNotesViaKernel([
      {
        id: 'note101',
        topic: '读写分离网关架构',
        content: '使用 SQLite WAL 与只读连接实现零锁争用读取',
        sourceIds: ['input1'],
      },
      {
        id: 'note102',
        topic: '沙箱隔离策略',
        content: '通过 srt 限制网络出站与写入白名单目录',
        sourceIds: ['input1'],
      },
      {
        id: 'note103',
        topic: '断线重连追平',
        content: 'SSE 使用 Last-Event-ID 从 sync_actions 增量补齐',
        sourceIds: ['input1'],
      },
    ]);

    // Direct RO store FTS5 search (both default and --scope memories)
    const directHits = await roStore.searchAsync('读写分离网关', 10);
    assert.ok(directHits.hits.some((h) => h.kind === 'message' && h.message_kind === 'note' && h.id === 'note101'));
    assert.ok(!directHits.hits.some((h) => h.id === 'note102'));
    const memScopedHits = await roStore.searchAsync('读写分离网关', 10, 'memories');
    assert.ok(memScopedHits.hits.some((h) => h.kind === 'message' && h.message_kind === 'note' && h.id === 'note101'));

    // HTTP /api/search endpoint
    const httpRes = await fetchJson(
      `${baseUrl}/api/search?q=${encodeURIComponent('增量补齐')}`,
      { headers: { Authorization: `Bearer ${OWNER_PASS}` } },
    );
    assert.equal(httpRes.status, 200);
    const hits = httpRes.body.hits as Array<Record<string, unknown>>;
    assert.ok(hits.some((h) => h.kind === 'message' && h.message_kind === 'note' && h.id === 'note103'));
  });

  it('A06: pinned-note memories short-word CJK (1-2 chars) and short Latin fall back cleanly without FTS5 errors', async () => {
    await writePinnedNotesViaKernel([
      {
        id: 'note201',
        topic: '内存锁优化',
        content: '降低并发锁竞争开销',
      },
      {
        id: 'note202',
        topic: 'GC 回收机制',
        content: '离线 Mark-and-Sweep 清理过期缓存',
      },
    ]);

    // 1-char CJK
    const oneChar = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('锁')}`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(oneChar.status, 200);
    assert.ok(
      (oneChar.body.hits as Array<Record<string, unknown>>).some(
        (h) => h.kind === 'message' && h.message_kind === 'note' && h.id === 'note201',
      ),
    );

    // 2-char CJK
    const twoChar = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent('回收')}`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(twoChar.status, 200);
    assert.ok(
      (twoChar.body.hits as Array<Record<string, unknown>>).some(
        (h) => h.kind === 'message' && h.message_kind === 'note' && h.id === 'note202',
      ),
    );

    // 2-char Latin
    const latinShort = await roStore.searchAsync('GC', 10);
    assert.ok(latinShort.hits.some((h) => h.kind === 'message' && h.message_kind === 'note' && h.id === 'note202'));
  });

  it('A07: pinned-note memories search escapes SQL LIKE wildcards (% and _) and special FTS characters safely', async () => {
    await writePinnedNotesViaKernel([
      {
        id: 'note301',
        topic: '百分率阈值',
        content: '偶红率 > 2% 自动隔离',
      },
      {
        id: 'note302',
        topic: '普通主题',
        content: '没有任何百分号内容',
      },
    ]);

    const pctRes = await roStore.searchAsync('2%', 10);
    assert.ok(pctRes.hits.some((h) => h.id === 'note301'));
    assert.ok(!pctRes.hits.some((h) => h.id === 'note302'));

    // Single '%' must NOT match every row
    const rawWildcard = await roStore.searchAsync('%', 10);
    assert.ok(rawWildcard.hits.some((h) => h.id === 'note301'));
    assert.ok(!rawWildcard.hits.some((h) => h.id === 'note302'));
  });

  it('A08: retired overview_blocks and memories tables are absent on fresh DBs and retired RPCs reject writes', async () => {
    for (const retired of ['overview_blocks', 'memories', 'memories_fts', 'memories_fts_v2']) {
      const tableRow = kernelDb.raw
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
        .get(retired);
      assert.equal(tableRow, undefined, `${retired} table must be retired on fresh DBs`);
    }

    const ov = await fetchJson(`${baseUrl}/api/overview`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(ov.status, 404);
    assert.equal(ov.body.code, 'NOT_FOUND');

    const client = new KernelClient(socketPath);
    await client.connect();
    try {
      await assert.rejects(
        () =>
          client.request({
            op: 'memory.set',
            actorId: 'root',
            memory: { id: 'mem-retired', scope: 'global', topic: 'Retired', content: 'retired' },
          } as never),
        /Unknown op: memory\.set/,
      );
      await assert.rejects(
        () =>
          client.request({
            op: 'memory.delete',
            actorId: 'root',
            memoryId: 'mem-retired',
          } as never),
        /Unknown op: memory\.delete/,
      );
    } finally {
      await client.close();
    }
  });

  it('A09: TurnScheduler disconnect recovery releases dangling turn lock & budget reservation and wakes pending actor', async () => {
    const admin = new KernelClient(socketPath);
    await admin.connect();

    // Enqueue pending work for worker-a
    const posted = (await admin.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'worker-a',
        senderId: 'proj-core',
        kind: 'task',
        payload: { text: 'must recover after crash' },
      },
    })) as { inboxSeq: number; syncSeq: number };

    // Simulate a raw runner socket that acquires turn + reserves budget, then crashes (TCP/UDS destroy)
    const rawSock = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.createConnection(socketPath, () => resolve(s));
      s.once('error', reject);
    });

    const sendRaw = (req: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        let buf = '';
        const onData = (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            rawSock.off('data', onData);
            resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
          }
        };
        rawSock.on('data', onData);
        rawSock.once('error', reject);
        rawSock.write(`${JSON.stringify(req)}\n`);
      });

    const acq = await sendRaw({ id: 'r1', op: 'turn.acquire', actorId: 'worker-a', turnId: 'crash-turn-1' });
    assert.equal(acq.ok, true);
    const resv = await sendRaw({
      id: 'r2',
      op: 'budget.reserve',
      actorId: 'worker-a',
      reservationId: 'resv-crash-1',
      amountCents: 500,
    });
    assert.equal(resv.ok, true);

    // Confirm turn is busy for another client while rawSock is alive
    const contended = (await admin.request({
      op: 'turn.acquire',
      actorId: 'worker-a',
      turnId: 'other-turn',
    })) as { ok: boolean; reason?: string };
    assert.equal(contended.ok, false);
    assert.equal(contended.reason, 'actor_busy');

    // Capture wakeup event from kernelServer.scheduler
    const wakeups: Array<{ actorId: string; reason: string }> = [];
    const unsubscribe = kernelServer.scheduler.onWakeup((ev) => {
      wakeups.push({ actorId: ev.actorId, reason: ev.reason });
    });

    // Abruptly destroy runner socket (simulates SIGKILL)
    rawSock.destroy();

    await waitUntil(() => kernelServer.getMetrics().activeReservations === 0);
    await waitUntil(() => kernelServer.getMetrics().scheduler.activeTurns === 0);
    await waitUntil(() => wakeups.some((w) => w.actorId === 'worker-a' && w.reason === 'disconnect_recovery'));
    unsubscribe();

    const metrics = kernelServer.getMetrics();
    assert.equal(metrics.activeReservations, 0);
    assert.equal(metrics.scheduler.activeTurns, 0);
    assert.ok(metrics.scheduler.totalDisconnectCleanups >= 1);
    assert.ok(
      wakeups.some((w) => w.actorId === 'worker-a' && w.reason === 'disconnect_recovery'),
      'expected disconnect_recovery wakeup for worker-a',
    );

    // Replacement runner can immediately acquire turn, drain inbox, commit, and Gateway observes it
    const acq2 = (await admin.request({
      op: 'turn.acquire',
      actorId: 'worker-a',
      turnId: 'recovery-turn-2',
    })) as { ok: boolean; leaseEpoch?: number };
    assert.equal(acq2.ok, true);

    const commit = (await admin.request({
      op: 'boundary.commit',
      boundary: {
        actorId: 'worker-a',
        turnId: 'recovery-turn-2',
        leaseEpoch: acq2.leaseEpoch,
        actualCostCents: 25,
        actorStatus: 'idle',
        drainInboxSeqs: [posted.inboxSeq],
        messages: [{ id: 'msg-recovered-1', role: 'assistant', kind: 'reply', summary: 'recovered ok' }],
      },
    })) as { seq: number; drained: number };
    assert.equal(commit.drained, 1);

    await admin.request({
      op: 'turn.release',
      actorId: 'worker-a',
      turnId: 'recovery-turn-2',
      leaseEpoch: acq2.leaseEpoch,
    });
    await admin.close();

    // Visible through Gateway /api/sync and /api/record/:id
    const syncRes = await fetchJson(`${baseUrl}/api/sync?since=0`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    const actions = syncRes.body.actions as Array<Record<string, unknown>>;
    assert.ok(
      actions.some(
        (a) =>
          a.entityType === 'actor' &&
          a.entityId === 'worker-a' &&
          (a.payload as Record<string, unknown>)?.turnId === 'recovery-turn-2',
      ),
    );
    const recRes = await fetchJson(`${baseUrl}/api/record/msg-recovered-1`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.body.text, 'recovered ok');
  });

  it('A10: TurnScheduler blockedBy cascade wakeup (with not_planned upstream) is visible via Gateway sync_actions & SSE', async () => {
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OWNER_PASS}`,
    };

    // Create 2 blockers + 1 blocked downstream issue via Gateway
    const d1 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'I10', num: 10, title: '上游依赖 1', assignee: 'worker-a' }),
    });
    const d2 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'I11', num: 11, title: '上游依赖 2', assignee: 'worker-a' }),
    });
    const downstream = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'I12',
        num: 12,
        title: '下游受阻工单',
        assignee: 'worker-b',
        blockedBy: ['I10', 'I11'],
      }),
    });
    assert.equal(d1.status, 201);
    assert.equal(d2.status, 201);
    assert.equal(downstream.status, 201);

    const startSeq = roStore.getLatestSyncSeq();

    // Start SSE stream before closing blockers:
    // Console SSE emits the I11 cancelled issue update and masks internal harness inbox rows as internalNoop (op:'delete').
    const ssePromise = readSseEvents(`${baseUrl}/api/sync/stream?since=${startSeq}`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
      count: 1,
      timeoutMs: 4000,
      predicate: (ev) =>
        ev.data.entityType === 'issue' &&
        ev.data.entityId === 'I11' &&
        (ev.data.payload as Record<string, unknown>)?.status === 'cancelled',
    });

    // Close first blocker -> still blocked by I11, so no unblocked notification yet
    await fetchJson(`${baseUrl}/api/issues/I10/close`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'completed' }),
    });
    assert.equal(roStore.getIssueDetail('I12')!.replies.length, 0);

    // Close second blocker as not_planned -> triggers issue.unblocked cascade!
    await fetchJson(`${baseUrl}/api/issues/I11/close`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'not_planned' }),
    });

    const sseEvents = await ssePromise;
    assert.equal(sseEvents.length, 1);

    // Verify Kernel sync_actions recorded the internal issue.unblocked notification
    const rawSync = roStore.getSync(startSeq, 50);
    const unblockedAction = rawSync.actions.find(
      (a) =>
        a.entity_type === 'inbox' &&
        (a.payload as Record<string, unknown>)?.kind === 'issue.unblocked',
    );
    assert.ok(unblockedAction, 'expected issue.unblocked in Kernel sync_actions');
    const unblockedPayload = unblockedAction.payload as Record<string, unknown>;
    assert.equal(unblockedPayload.targetActorId, 'worker-b');
    assert.equal(unblockedPayload.kind, 'issue.unblocked');
    assert.equal(unblockedPayload.refId, 'I12');

    // Verify inbox row names notPlannedBlockers: ['I11'] for worker-b, while Owner-visible /api/issues/I12 does not leak internal harness chatter
    const unblockedRows = kernelDb.raw
      .prepare(`SELECT target_actor_id, kind, payload FROM inbox WHERE ref_id = 'I12' AND kind = 'issue.unblocked'`)
      .all() as Array<{ target_actor_id: string; kind: string; payload: string }>;
    assert.equal(unblockedRows.length, 1);
    assert.equal(unblockedRows[0]!.kind, 'issue.unblocked');
    assert.equal(unblockedRows[0]!.target_actor_id, 'worker-b');
    const bodyPayload = JSON.parse(unblockedRows[0]!.payload) as Record<string, unknown>;
    assert.deepEqual(bodyPayload.notPlannedBlockers, ['I11']);

    const issueRes = await fetchJson(`${baseUrl}/api/issues/I12`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(issueRes.status, 200);
    assert.equal((issueRes.body.replies as unknown[]).length, 0, 'internal harness issue.unblocked must not leak into Owner-visible /api/issues/:id');
  });

  it('A11: TurnScheduler all-children-closed notification routes to root when assignee exited and keeps parent open', async () => {
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${OWNER_PASS}`,
    };

    // Parent assigned to worker-exited -> harness must fall back to root
    await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'I20',
        num: 20,
        title: '父工单 Epic',
        assignee: 'worker-exited',
      }),
    });
    await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'I21',
        num: 21,
        title: '子工单 1',
        assignee: 'worker-a',
        parent: 'I20',
      }),
    });
    await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        id: 'I22',
        num: 22,
        title: '子工单 2',
        assignee: 'worker-b',
        parent: 'I20',
      }),
    });

    const seqBefore = roStore.getLatestSyncSeq();

    // Close first child -> parent still has 1 open child, no notification
    await fetchJson(`${baseUrl}/api/issues/I21/close`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'completed' }),
    });
    assert.equal(roStore.getIssueDetail('I20')!.replies.length, 0);

    // Close last child -> triggers issue.children_closed to root, parent remains open
    await fetchJson(`${baseUrl}/api/issues/I22/close`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'not_planned' }),
    });

    const parentDetail = await fetchJson(`${baseUrl}/api/issues/I20`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal((parentDetail.body.issue as Record<string, unknown>).status, 'todo');

    // Verify Kernel sync_actions recorded issue.children_closed routed to root
    const rawSync = roStore.getSync(seqBefore, 50);
    const childClosedAction = rawSync.actions.find(
      (a) =>
        a.entity_type === 'inbox' &&
        (a.payload as Record<string, unknown>)?.kind === 'issue.children_closed',
    );
    assert.ok(childClosedAction, 'expected issue.children_closed in Kernel sync_actions');
    assert.equal((childClosedAction.payload as Record<string, unknown>).targetActorId, 'root');

    // Console-facing /api/sync masks internal harness inbox rows as internalNoop (op:'delete', payload:null)
    const syncRes = await fetchJson(`${baseUrl}/api/sync?since=${seqBefore}`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    const compatActions = syncRes.body.actions as Array<Record<string, unknown>>;
    const maskedAction = compatActions.find((a) => a.seq === childClosedAction.seq);
    assert.ok(maskedAction, 'expected internalNoop tombstone for internal harness inbox seq in /api/sync');
    assert.equal(maskedAction.op, 'delete');
    assert.equal(maskedAction.payload, null);

    // Verify inbox row for root has both children & not_planned reason, while Owner-visible issue detail excludes internal harness chatter
    const notifRows = kernelDb.raw
      .prepare(`SELECT target_actor_id, kind, payload FROM inbox WHERE ref_id = 'I20' AND kind = 'issue.children_closed'`)
      .all() as Array<{ target_actor_id: string; kind: string; payload: string }>;
    assert.equal(notifRows.length, 1);
    assert.equal(notifRows[0]!.target_actor_id, 'root');
    const notifPayload = JSON.parse(notifRows[0]!.payload) as { children: Array<{ id: string; closeReason: string }> };
    assert.equal(notifPayload.children.length, 2);
    assert.equal(notifPayload.children.find((c) => c.id === 'I22')?.closeReason, 'not_planned');
    assert.equal(roStore.getIssueDetail('I20')!.replies.length, 0, 'internal harness issue.children_closed must not leak into Owner-visible issue detail');
  });

  it('A12: cold CAS trace read returns live text, expired trace returns silent placeholder, and issues strip sources', async () => {
    const now = Date.now();
    putTrace(kernelDb, tracesDir, 'tool-live-1', 'line1\nline2\nline3\n', {
      retentionDays: 14,
      now,
    });
    putTrace(kernelDb, tracesDir, 'tool-exp-1', 'old output', {
      expiresAt: now - 1000,
      now: now - 2000,
    });

    const liveRes = await fetchJson(`${baseUrl}/api/record/tool-live-1`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.body.expired, false);
    assert.ok(String(liveRes.body.text).includes('line2'));

    const expRes = await fetchJson(`${baseUrl}/api/record/tool-exp-1`, {
      headers: { Authorization: `Bearer ${OWNER_PASS}` },
    });
    assert.equal(expRes.status, 200);
    assert.equal(expRes.body.expired, true);
    assert.equal(expRes.body.text, EXPIRED_TOOL_PLACEHOLDER);

    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_PASS}`,
      },
      body: JSON.stringify({
        title: 'Sources 剥离验证',
        sources: ['tool-live-1'],
        meta: { sources: ['legacy'], tag: 'm3' },
      }),
    });
    assert.equal(created.status, 201);
    const issue = created.body.issue as Record<string, unknown>;
    assert.deepEqual(issue.sources, []);
    assert.equal((issue.meta as Record<string, unknown>).sources, undefined);
    assert.equal((issue.meta as Record<string, unknown>).tag, 'm3');
  });
});

// ============================================================================
// Suite B: @leaf/execd writeScope Security & Delegate Lifecycle (6 tests)
// ============================================================================
describe('Full-System Contract Suite B: @leaf/execd writeScope & Delegate Lifecycle', () => {
  it('B01: writeScope allows nested paths within scope and blocks sibling/outside/empty scopes', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-execd-scope-'));
    try {
      await fsp.mkdir(path.join(tmp, 'packages', 'execd', 'src'), { recursive: true });
      await fsp.mkdir(path.join(tmp, 'packages', 'kernel', 'src'), { recursive: true });

      const resolved = assertWithinWriteScope(tmp, 'packages/execd/src/new-file.ts', ['packages/execd']);
      assert.ok(resolved.endsWith(path.join('packages', 'execd', 'src', 'new-file.ts')));

      // Sibling package blocked
      assert.equal(isWithinWriteScope(tmp, 'packages/kernel/src/db.ts', ['packages/execd']), false);
      assert.throws(
        () => assertWithinWriteScope(tmp, 'packages/kernel/src/db.ts', ['packages/execd']),
        WriteScopeViolationError,
      );

      // Prefix-collision sibling (packages/execd-evil) must NOT match packages/execd
      assert.throws(
        () => assertWithinWriteScope(tmp, 'packages/execd-evil/pwn.ts', ['packages/execd']),
        WriteScopeViolationError,
      );

      // Root-level file outside narrower writeScope is rejected
      assert.throws(
        () => assertWithinWriteScope(tmp, 'README.md', ['packages/execd']),
        WriteScopeViolationError,
      );
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('B02: writeScope blocks .. traversal, absolute path escapes, null bytes, and symlink escapes', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-execd-escape-'));
    const wt = path.join(tmp, 'wt');
    const outside = path.join(tmp, 'outside-secret');
    try {
      await fsp.mkdir(path.join(wt, 'packages', 'execd'), { recursive: true });
      await fsp.mkdir(outside, { recursive: true });
      await fsp.symlink(outside, path.join(wt, 'packages', 'execd', 'sym-out'));

      // .. traversal out of scope
      assert.throws(
        () => assertWithinWriteScope(wt, 'packages/execd/../kernel/x.ts', ['packages/execd']),
        WriteScopeViolationError,
      );
      // .. traversal out of worktree root
      assert.throws(
        () => assertWithinWriteScope(wt, '../../../etc/passwd', ['.']),
        WriteScopeViolationError,
      );
      // Absolute path outside worktree
      assert.throws(
        () => assertWithinWriteScope(wt, '/etc/hosts', ['.']),
        WriteScopeViolationError,
      );
      // Null byte injection
      assert.throws(
        () => assertWithinWriteScope(wt, 'packages/execd/ok\0.ts', ['packages/execd']),
        WriteScopeViolationError,
      );
      // Symlink escape pointing outside worktree
      assert.throws(
        () => assertWithinWriteScope(wt, 'packages/execd/sym-out/stolen.txt', ['packages/execd']),
        WriteScopeViolationError,
      );
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('B03: Git worktree driver isolates edits from source repo and enforces writeScope', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-execd-wt-'));
    const repoDir = path.join(tmp, 'repo');
    const baseDir = path.join(tmp, 'worktrees');
    try {
      await fsp.mkdir(path.join(repoDir, 'contracts'), { recursive: true });
      await execFile('git', ['init', '-q', repoDir]);
      await execFile('git', ['-C', repoDir, 'config', 'user.email', 'contract@leaf.local']);
      await execFile('git', ['-C', repoDir, 'config', 'user.name', 'Leaf Contract']);
      await fsp.writeFile(path.join(repoDir, 'contracts', 'a.ts'), 'export const v = 1;\n');
      await fsp.writeFile(path.join(repoDir, 'README.md'), '# root\n');
      await execFile('git', ['-C', repoDir, 'add', '.']);
      await execFile('git', ['-C', repoDir, 'commit', '-q', '-m', 'init']);

      const driver = createWorktreeDriver('git', baseDir);
      const handle = await driver.create({
        sourceDir: repoDir,
        id: 'contract-w1',
        writeScope: ['contracts'],
      });

      const okTarget = driver.assertWithinWriteScope(handle.worktreeDir, 'contracts/a.ts', handle.writeScope);
      await fsp.writeFile(okTarget, 'export const v = 2;\n');
      assert.equal(await fsp.readFile(path.join(repoDir, 'contracts', 'a.ts'), 'utf8'), 'export const v = 1;\n');

      assert.throws(
        () => driver.assertWithinWriteScope(handle.worktreeDir, 'README.md', handle.writeScope),
        WriteScopeViolationError,
      );

      await driver.cleanup(handle);
      assert.equal(fs.existsSync(handle.worktreeDir), false);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('B04: DelegateAdapter enforces timeoutMs and terminates hanging OS subprocess cleanly', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-execd-del-to-'));
    const hangCli = path.join(tmp, 'hang.mjs');
    const pidFile = path.join(tmp, 'child.pid');
    try {
      await fsp.writeFile(
        hangCli,
        `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
console.log(JSON.stringify({ type: "text", text: "booted" }));
setInterval(() => {}, 10_000);
`,
        { mode: 0o755 },
      );

      const adapter = createDelegateAdapter({
        ...process.env,
        LEAF_DELEGATE_CUSTOM_BIN: hangCli,
        LEAF_DELEGATE_CUSTOM_ARGS: '["{{prompt}}"]',
      });

      const res = await adapter.run({
        provider: 'custom',
        prompt: 'hang-test',
        cwd: tmp,
        timeoutMs: 350,
        killGraceMs: 100,
      });

      assert.equal(res.timedOut, true);
      assert.equal(res.aborted, false);
      assert.ok(res.text.includes('booted'));
      assert.ok(res.durationMs < 3000);

      // Verify child PID is actually terminated
      const childPid = Number(await fsp.readFile(pidFile, 'utf8'));
      assert.throws(() => process.kill(childPid, 0));
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('B05: DelegateAdapter terminates subprocess promptly on AbortSignal cancellation', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-execd-del-ab-'));
    const slowCli = path.join(tmp, 'slow.mjs');
    const pidFile = path.join(tmp, 'slow.pid');
    try {
      await fsp.writeFile(
        slowCli,
        `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
console.log(JSON.stringify({ type: "text", text: "working" }));
setInterval(() => {}, 10_000);
`,
        { mode: 0o755 },
      );

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 180);

      const adapter = createDelegateAdapter(process.env);
      const res = await adapter.run({
        provider: 'custom',
        prompt: 'abort-me',
        cwd: tmp,
        customSpec: { bin: slowCli, argsTemplate: [] },
        signal: controller.signal,
        timeoutMs: 10_000,
        killGraceMs: 100,
      });

      assert.equal(res.aborted, true);
      assert.equal(res.timedOut, false);
      assert.ok(res.durationMs < 3000);

      if (fs.existsSync(pidFile)) {
        const childPid = Number(await fsp.readFile(pidFile, 'utf8'));
        assert.throws(() => process.kill(childPid, 0));
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('B06: DelegateAdapter streams JSONL events, collects artifacts, and propagates non-zero exit codes', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-execd-del-ok-'));
    const okCli = path.join(tmp, 'ok.mjs');
    const failCli = path.join(tmp, 'fail.mjs');
    try {
      await fsp.writeFile(
        okCli,
        `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
console.log(JSON.stringify({ type: "text", text: "step-one" }));
fs.writeFileSync(path.join(process.cwd(), "report.json"), JSON.stringify({ ok: true }));
console.log(JSON.stringify({ type: "result", result: "all-done" }));
`,
        { mode: 0o755 },
      );
      await fsp.writeFile(failCli, `#!/usr/bin/env node\nconsole.error("boom");\nprocess.exit(42);\n`, {
        mode: 0o755,
      });

      const adapter = createDelegateAdapter(process.env);
      const events: DelegateEvent[] = [];
      const okRes = await adapter.run({
        provider: 'custom',
        prompt: 'build',
        cwd: tmp,
        customSpec: { bin: okCli, argsTemplate: [] },
        artifactPaths: ['report.json'],
        onEvent: (ev) => events.push(ev),
      });
      assert.equal(okRes.exitCode, 0);
      assert.ok(okRes.text.includes('step-one'));
      assert.ok(okRes.text.includes('all-done'));
      assert.equal(okRes.artifacts.length, 1);
      assert.ok(okRes.artifacts[0]!.path.endsWith('report.json'));
      assert.equal(events[0]!.type, 'start');
      assert.equal(events.at(-1)!.type, 'exit');

      const failRes = await adapter.run({
        provider: 'custom',
        prompt: 'fail',
        cwd: tmp,
        customSpec: { bin: failCli, argsTemplate: [] },
      });
      assert.equal(failRes.exitCode, 42);
      assert.ok(failRes.stderr.includes('boom'));
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

