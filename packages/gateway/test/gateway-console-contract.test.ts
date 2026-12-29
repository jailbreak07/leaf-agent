import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { KernelClient } from '../../kernel/src/index.ts';
import { toCompatMessageFromFeed } from '../src/routes/sync-vnext-mappers.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function diffRecords(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  ignoreKeys: readonly string[] = [],
): Record<string, { bootstrap: unknown; sync: unknown }> {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diffs: Record<string, { bootstrap: unknown; sync: unknown }> = {};
  for (const k of keys) {
    if (ignoreKeys.includes(k)) continue;
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
      diffs[k] = { bootstrap: a[k], sync: b[k] };
    }
  }
  return diffs;
}

function sendRawHttpJson(
  urlStr: string,
  method: string,
  headers: Record<string, string>,
  bodyObj: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const u = new URL(urlStr);
  const payload = JSON.stringify(bodyObj);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: Record<string, unknown> = {};
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            parsed = { raw };
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('Gateway <-> Console HTTP, SSE, Deliverable, Reopen & Search contracts', () => {
  const stacks: GatewayStackHandle[] = [];
  const clients: KernelClient[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()!.close().catch(() => {});
    }
    while (stacks.length > 0) {
      await stacks.pop()!.cleanup();
    }
  });

  async function bootStack(extraGatewayOpts: Record<string, unknown> = {}) {
    const stack = await startGatewayStack({
      prefix: 'leaf-gw-contract-',
      createWorkDir: true,
      seed: (db, paths) => {
        const now = Date.now();
        db.inTransaction(() => {
          db.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('agent1', 'root', 'Master', null, null, 'idle', 'gemini-4-neon', paths.workDir, -1, 0, now);
          db.raw
            .prepare(
              `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('proj-core', 'worker', 'CoreWorker', 'agent1', 'proj-core', 'idle', 'gemini-4-neon', paths.workDir, 10000, 100, now);
        });
      },
      gatewayOptions: (paths) => ({
        workFileRoots: [paths.workDir],
        ssePollMs: 15,
        sseHeartbeatMs: 5000,
        ...extraGatewayOpts,
      }),
    });
    stacks.push(stack);
    const kc = new KernelClient(stack.socketPath);
    await kc.connect();
    clients.push(kc);
    return { stack, kc };
  }

  it('maintains 100% bootstrap/sync/SSE field parity across create -> say -> close (unread) -> read -> reopen -> image reply', async () => {
    const { stack, kc } = await bootStack();
    const { baseUrl } = stack;

    const boot0 = await fetchJson(`${baseUrl}/api/bootstrap`);
    assert.equal(boot0.status, 200);
    const dbEpoch = String(boot0.body.dbEpoch);
    const startSeq = Number(boot0.body.seq);

    // Connect live SSE stream before rapid lifecycle mutations
    const sseActions: Array<Record<string, unknown>> = [];
    const sseAbort = new AbortController();
    const sseTask = (async () => {
      const res = await fetch(
        `${baseUrl}/api/sync/stream?since=${startSeq}&epoch=${encodeURIComponent(String(boot0.body.epoch))}&dbEpoch=${encodeURIComponent(dbEpoch)}`,
        { signal: sseAbort.signal },
      );
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = 'message';
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (ev === 'sync' && dataLines.length > 0) {
            const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
            if (Array.isArray(parsed.actions)) {
              sseActions.push(...(parsed.actions as Array<Record<string, unknown>>));
            } else if (typeof parsed.seq === 'number') {
              sseActions.push(parsed);
            }
          }
        }
      }
    })().catch(() => {});

    await new Promise((r) => setTimeout(r, 80));

    let cursor = startSeq;
    const assertStepParity = async (label: string, issueId: string, expectMsgNeedle?: string) => {
      const syncRes = await fetchJson(`${baseUrl}/api/sync?since=${cursor}&limit=200`);
      assert.equal(syncRes.status, 200, `${label}: /api/sync failed`);
      const bootRes = await fetchJson(`${baseUrl}/api/bootstrap?includeClosed=1`);
      assert.equal(bootRes.status, 200, `${label}: /api/bootstrap failed`);
      assert.equal(syncRes.body.dbEpoch, bootRes.body.dbEpoch, `${label}: dbEpoch mismatch`);

      const actions = (syncRes.body.actions ?? []) as Array<Record<string, unknown>>;
      const issueUpserts = actions.filter(
        (a) => a.entityType === 'issue' && a.entityId === issueId && a.op === 'upsert',
      );
      const syncIssue = issueUpserts[issueUpserts.length - 1]?.payload as Record<string, unknown> | undefined;
      const bootIssue = ((bootRes.body.openIssues ?? []) as Array<Record<string, unknown>>).find(
        (i) => i.id === issueId,
      );
      assert.ok(syncIssue, `${label}: expected issue upsert in /api/sync`);
      assert.ok(bootIssue, `${label}: expected issue in /api/bootstrap?includeClosed=1`);
      assert.deepEqual(
        diffRecords(bootIssue, syncIssue),
        {},
        `${label}: issue payload diverged between /api/bootstrap and /api/sync`,
      );

      if (expectMsgNeedle) {
        const syncMsg = actions
          .filter(
            (a) =>
              a.entityType === 'message' &&
              a.op === 'upsert' &&
              typeof (a.payload as Record<string, unknown> | undefined)?.text === 'string' &&
              String((a.payload as Record<string, unknown>).text).includes(expectMsgNeedle),
          )
          .pop()?.payload as Record<string, unknown> | undefined;
        const bootMsg = ((bootRes.body.recentMessages ?? []) as Array<Record<string, unknown>>)
          .filter((m) => typeof m.text === 'string' && m.text.includes(expectMsgNeedle))
          .pop();
        assert.ok(syncMsg, `${label}: expected message "${expectMsgNeedle}" in /api/sync`);
        assert.ok(bootMsg, `${label}: expected message "${expectMsgNeedle}" in /api/bootstrap`);
        assert.deepEqual(
          diffRecords(bootMsg, syncMsg, ['seq']),
          {},
          `${label}: message payload diverged between /api/bootstrap and /api/sync`,
        );
      }

      cursor = Number(syncRes.body.cursor ?? cursor);
      return { bootIssue, syncIssue };
    };

    // 1. Create issue with created_by='root' + meta.createdBy='proj-core'
    const createRes = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '同步契约压测工单',
        body: '验证 bootstrap 与增量 sync / SSE 一致性',
        status: 'doing',
        assignee: 'proj-core',
        created_by: 'root',
        meta: { createdBy: 'proj-core' },
        priority: 1,
      }),
    });
    assert.equal(createRes.status, 201);
    const issueId = String((createRes.body.issue as Record<string, unknown>).id);
    const step1 = await assertStepParity('create', issueId);
    assert.equal(step1.bootIssue.createdBy, 'proj-core');

    // 2. Agent say --to user --needs-reply with replyTo + turnId
    const askPost = await kc.request<{ inboxSeq: number; syncSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'proj-core',
        kind: 'issue_say',
        refId: issueId,
        readUrgency: 'now',
        payload: {
          issueId,
          text: 'AGENT_ASK_PARITY：请确认发布计划',
          needsReply: true,
          replyTo: 'inbox:1',
          turnId: 'turn-contract-1',
        },
      },
    });
    const step2 = await assertStepParity('agent say --to user', issueId, 'AGENT_ASK_PARITY');
    assert.ok(typeof step2.bootIssue.ownerExposedAt === 'number');
    assert.equal(step2.bootIssue.openRequestCount, 1);

    // 3. Agent close -> unread (待看) in handled rail
    await kc.request({
      op: 'issue.update',
      issue: {
        id: issueId,
        status: 'done',
        updatedBy: 'proj-core',
        closedBy: 'proj-core',
        closeSummary: '已交付验收总结',
        ownerSignal: 'quiet',
      },
    });
    await assertStepParity('agent close unread', issueId);
    const handledBeforeRead = await fetchJson(`${baseUrl}/api/issues?state=handled`);
    assert.equal(handledBeforeRead.status, 200);
    const handledIssues = (handledBeforeRead.body.issues ?? []) as Array<Record<string, unknown>>;
    assert.ok(
      handledIssues.some((it) => it.id === issueId && Number(it.latestUnreadSeq ?? 0) > 0),
      'Agent-closed unread issue must remain unread in handled rail',
    );

    // 4. Mark read
    const readRes = await fetchJson(`${baseUrl}/api/issues/${issueId}/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Leaf-Db-Epoch': dbEpoch },
      body: JSON.stringify({}),
    });
    assert.equal(readRes.status, 200);
    const step4 = await assertStepParity('mark read', issueId);
    assert.ok(Number(step4.bootIssue.lastReadAt) > 0);
    assert.ok(Number(step4.bootIssue.lastReadSeq) > 0);

    // 5. User replies on closed issue -> auto-reopen + meta.replyTo parity
    const reopenReply = await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Leaf-Db-Epoch': dbEpoch },
      body: JSON.stringify({
        text: 'USER_REOPEN_PARITY：结单后追问细节',
        replyTo: `inbox:${askPost.inboxSeq}`,
        clientMutationId: 'cmid-reopen-parity',
      }),
    });
    assert.equal(reopenReply.status, 200);
    const step5 = await assertStepParity('reopen reply', issueId, 'USER_REOPEN_PARITY');
    assert.equal(step5.bootIssue.status, 'doing');

    // 6. Upload image + say with images and replyTo
    const uploadRes = await fetchJson(`${baseUrl}/api/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Leaf-Filename': 'check.png' },
      body: PNG_1X1,
    });
    assert.ok(uploadRes.status === 200 || uploadRes.status === 201);
    const imgUrl = String(uploadRes.body.url);
    const imgReply = await fetchJson(`${baseUrl}/api/issues/${issueId}/say`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Leaf-Db-Epoch': dbEpoch },
      body: JSON.stringify({
        text: `USER_IMAGE_PARITY：附图 ![check.png](${imgUrl})`,
        images: [imgUrl],
        replyTo: `inbox:${(reopenReply.body.input as Record<string, unknown>).seq}`,
        clientMutationId: 'cmid-image-parity',
      }),
    });
    assert.equal(imgReply.status, 200);
    await assertStepParity('image reply', issueId, 'USER_IMAGE_PARITY');

    // Verify SSE stream received every action without drops and with matching meta.replyTo
    await new Promise((r) => setTimeout(r, 250));
    sseAbort.abort();
    await sseTask;

    const fullSync = await fetchJson(`${baseUrl}/api/sync?since=${startSeq}&limit=500`);
    const expectedSeqs = ((fullSync.body.actions ?? []) as Array<{ seq: number }>).map((a) => a.seq);
    const sseSeqSet = new Set(sseActions.map((a) => Number(a.seq)));
    for (const seq of expectedSeqs) {
      assert.ok(sseSeqSet.has(seq), `SSE stream missed sync seq ${seq}`);
    }
    const sseImgMsg = sseActions
      .find(
        (a) =>
          a.entityType === 'message' &&
          a.op === 'upsert' &&
          String((a.payload as Record<string, unknown> | undefined)?.text ?? '').includes('USER_IMAGE_PARITY'),
      )
      ?.payload as Record<string, unknown> | undefined;
    assert.equal(
      (sseImgMsg?.meta as Record<string, unknown> | undefined)?.replyTo,
      `inbox:${(reopenReply.body.input as Record<string, unknown>).seq}`,
    );

    // Also verify issue.closed sender resolution passes canonical rootId in toCompatMessageFromFeed
    const closedCompat = toCompatMessageFromFeed(
      {
        kind: 'event',
        inboxKind: 'issue.closed',
        status: 'done',
        at: Date.now(),
        text: 'closed',
        ref: 'inbox:999',
        from: 'root',
        about: issueId,
        seq: 999,
      },
      new Map([['agent1', 'Master']]),
      undefined,
      undefined,
      'agent1',
    );
    assert.equal(closedCompat.senderId, 'agent1');
    assert.equal(closedCompat.senderName, 'Master');
  });

  it('allows standalone deliverable page replies on done/cancelled issues without 409 and enforces trustProxy Origin CSRF', async () => {
    const { stack, kc } = await bootStack({ trustProxy: true });
    const { baseUrl, workDir } = stack;

    for (const [id, finalStatus] of [
      ['I1', 'done'],
      ['I2', 'cancelled'],
    ] as const) {
      const relPath = `deliverables/${id}/report.html`;
      fs.mkdirSync(path.join(workDir, 'deliverables', id), { recursive: true });
      fs.writeFileSync(
        path.join(workDir, relPath),
        `<!doctype html><html><head><meta charset="utf-8"><title>${id} report</title></head><body><h1>${id}</h1></body></html>`,
      );
      const created = await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Deliverable ${id}`,
          body: `![[${relPath}|${id} 报告]]`,
          status: 'doing',
          assignee: 'proj-core',
        }),
      });
      assert.equal(created.status, 201);
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'proj-core',
          kind: 'issue_say',
          refId: id,
          readUrgency: 'now',
          payload: { issueId: id, text: `交付 ![[${relPath}|${id} 报告]]` },
        },
      });
      await kc.request({
        op: 'issue.update',
        issue: {
          id,
          status: finalStatus,
          updatedBy: 'proj-core',
          closedBy: 'proj-core',
          closeSummary: `${id} ${finalStatus}`,
          ownerSignal: 'quiet',
        },
      });

      const enc = encodeURIComponent(relPath);
      const replyUrl = `${baseUrl}/api/deliverables/${enc}/1/page/reply`;

      // Valid proxied Origin behind trustProxy=true succeeds with 200 and auto-reopens closed issue (zero 409 wall)
      const okRes = await sendRawHttpJson(
        replyUrl,
        'POST',
        {
          Host: '127.0.0.1:9999',
          'X-Forwarded-Host': 'console.example.test',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://console.example.test',
          'Sec-Fetch-Site': 'same-origin',
        },
        {
          text: `在已关闭(${finalStatus})工单的独立交付物页追问`,
          issueId: id,
          clientMutationId: `page-reopen-${id}`,
        },
      );
      assert.equal(okRes.status, 200, `${id} (${finalStatus}) standalone reply failed: ${JSON.stringify(okRes.body)}`);
      assert.equal(okRes.body.ok, true);
      assert.equal(okRes.body.issue, id);

      const afterIssue = await fetchJson(`${baseUrl}/api/issues/${id}`);
      assert.equal((afterIssue.body.issue as Record<string, unknown>).status, 'doing');

      // Mismatched Origin is still rejected with 403 CSRF_ORIGIN_DENIED
      const badOriginRes = await sendRawHttpJson(
        replyUrl,
        'POST',
        {
          Host: '127.0.0.1:9999',
          'X-Forwarded-Host': 'console.example.test',
          'X-Forwarded-Proto': 'https',
          Origin: 'https://evil.example.test',
        },
        {
          text: 'cross-origin attempt',
          issueId: id,
          clientMutationId: `page-evil-${id}`,
        },
      );
      assert.equal(badOriginRes.status, 403);
      assert.equal(badOriginRes.body.code, 'CSRF_ORIGIN_DENIED');
    }
  });

  it('handles CJK, closed issues, deliverable HTML bodies, and all FTS5 special punctuation in /api/search without errors', async () => {
    const { stack, kc } = await bootStack();
    const { baseUrl, workDir } = stack;

    for (const spec of [
      { id: 'I1', status: 'doing', title: '正在推进的交付验收', token: 'SEARCH_ACTIVE_TOKEN_101' },
      { id: 'I2', status: 'done', title: '已结单的历史归档报告', token: 'SEARCH_DONE_TOKEN_102' },
      { id: 'I3', status: 'cancelled', title: '已取消的旧版灰度实验', token: 'SEARCH_CANCEL_TOKEN_103' },
    ]) {
      const relPath = `deliverables/${spec.id}/report.html`;
      fs.mkdirSync(path.join(workDir, 'deliverables', spec.id), { recursive: true });
      fs.writeFileSync(
        path.join(workDir, relPath),
        `<!doctype html><html><head><meta charset="utf-8"><title>${spec.title}</title></head><body><h1>${spec.title}</h1><p>独立正文标记：${spec.token}</p></body></html>`,
      );
      await fetchJson(`${baseUrl}/api/issues`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: spec.title,
          body: `详情 ![[${relPath}|${spec.title}]]`,
          status: 'doing',
          assignee: 'proj-core',
        }),
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'proj-core',
          kind: 'issue_say',
          refId: spec.id,
          readUrgency: 'now',
          payload: { issueId: spec.id, text: `完成交付 ![[${relPath}|${spec.title}]]` },
        },
      });
      if (spec.status !== 'doing') {
        await kc.request({
          op: 'issue.update',
          issue: {
            id: spec.id,
            status: spec.status,
            updatedBy: 'proj-core',
            closedBy: 'proj-core',
            closeSummary: `${spec.id} 已关闭`,
            ownerSignal: 'quiet',
          },
        });
      }
    }

    await kc.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'user',
        senderId: 'agent1',
        kind: 'say',
        refId: null,
        readUrgency: 'now',
        payload: { text: '主对话检索测试消息 MAIN_SEARCH_PROBE_888' },
      },
    });

    const consoleQs = 'scope=issues,messages,inbox,deliverables,files&view=console';

    // Exact #I2 (done), #I3 (cancelled), CJK substring, deliverable HTML body, main chat message
    for (const [q, check] of [
      ['#I2', (hits: Array<Record<string, unknown>>) => hits.some((h) => h.kind === 'issue' && h.id === 'I2')],
      ['#I3', (hits: Array<Record<string, unknown>>) => hits.some((h) => h.kind === 'issue' && h.id === 'I3')],
      ['灰度实验', (hits: Array<Record<string, unknown>>) => hits.some((h) => h.kind === 'issue' && h.id === 'I3')],
      ['SEARCH_DONE_TOKEN_102', (hits: Array<Record<string, unknown>>) => hits.some((h) => h.kind === 'deliverable')],
      ['MAIN_SEARCH_PROBE_888', (hits: Array<Record<string, unknown>>) => hits.some((h) => h.kind === 'inbox')],
    ] as const) {
      const res = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent(q)}&${consoleQs}`);
      assert.equal(res.status, 200, `query ${q} failed`);
      const hits = (res.body.hits ?? []) as Array<Record<string, unknown>>;
      assert.ok(check(hits), `query ${q} missed expected hit: ${JSON.stringify(hits.slice(0, 5))}`);
    }

    // FTS5 punctuation / operator / malformed param torture matrix (must never 500)
    const punctuationQueries = [
      '', ' ', '""', '"foo', 'foo"', '"""', 'a-b', '-foo', 'foo-', '--',
      'I1: ', 'I1：', ':', 'foo:bar', 'title:foo', 'body:bar', 'id:I1', 'kind:note',
      '#', '#foo', '@', '@root', '[', ']', '[foo]', '(', ')', '(foo', 'foo)', '((()))',
      '*', '*foo', 'foo*', '**', '^', '^foo', '+', '+foo',
      'NOT', 'AND', 'OR', 'NEAR', 'NEAR/3', 'a AND', 'OR b', 'AND OR NOT',
      "'", "''", '\\', '\\\\', '%', '_', '/?&=;', '; DROP TABLE issues;--',
      '中文"引号', '中文(括号', '中文*星号', '😀🔥',
    ];
    for (const q of punctuationQueries) {
      for (const extra of [consoleQs, 'scope=issues&fixed=1&limit=12&view=console']) {
        const res = await fetchJson(`${baseUrl}/api/search?q=${encodeURIComponent(q)}&${extra}`);
        assert.equal(res.status, 200, `punctuation query ${JSON.stringify(q)} (${extra}) returned ${res.status}`);
        assert.ok(Array.isArray(res.body.hits), `punctuation query ${JSON.stringify(q)} missing hits array`);
      }
    }

    // Malformed pagination/limit params also degrade safely without 500
    for (const qs of ['q=I1&cursor=invalid', 'q=I1&cursor=f99999999t0', 'q=I1&limit=0', 'q=I1&limit=-5']) {
      const res = await fetchJson(`${baseUrl}/api/search?${qs}&${consoleQs}`);
      assert.equal(res.status, 200, `edge query "${qs}" returned ${res.status}`);
      assert.ok(Array.isArray(res.body.hits));
    }
  });
});
