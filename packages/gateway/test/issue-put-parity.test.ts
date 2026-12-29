import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { GatewayServer } from '../src/index.ts';
import { fetchJson } from './helpers/http.ts';

describe('PUT /api/issues/:id Console & legacy parity', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let socketPath: string;
  let kernelDb: KernelDb;
  let kernelServer: KernelServer;
  let gateway: GatewayServer;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-issue-put-parity-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const ins = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      ins.run('root', 'root', 'root', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
      ins.run('proj-alpha', 'worker', 'alpha', 'root', 'proj-alpha', 'idle', 'gemini-4-neon', '.', 10000, 0, now);
      ins.run('proj-beta', 'worker', 'beta', 'root', 'proj-beta', 'idle', 'gemini-4-neon', '.', 10000, 0, now);
      ins.run('worker-1', 'worker', 'worker-1', 'proj-alpha', 'proj-alpha', 'idle', 'gemini-4-neon', '.', 5000, 0, now);
    });

    kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();

    gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
    });
    const addr = await gateway.start();
    baseUrl = addr.url;
  });

  afterEach(async () => {
    await gateway.close();
    await kernelServer.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('merges against the row at write time and reopens with no stale column fields', async t => {
    const send = (suffix: string, body: object) => fetchJson(`${baseUrl}/api/issues${suffix}`, {
      method: suffix === '/I99' ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal((await send('', { id: 'I99', num: 99, title: 'Move', assignee: null })).status, 201);
    const request = KernelClient.prototype.request;
    let serial = 0;
    // Deterministically land a sibling write after the gateway read and before each update.
    t.mock.method(KernelClient.prototype, 'request', async function (this: KernelClient, payload: Parameters<typeof request>[0]) {
      if (payload.op === 'issue.update') {
        serial++;
        kernelDb.raw.prepare("UPDATE issues SET meta=json_set(meta, ?, ?) WHERE id='I99'").run('$.sibling' + serial, serial);
      }
      return request.call(this, payload);
    });
    const read = () => {
      const row = kernelDb.raw.prepare("SELECT status, defer_until, meta FROM issues WHERE id='I99'").get() as
        { status: string; defer_until: number | null; meta: string };
      return { ...row, meta: JSON.parse(row.meta) };
    };
    assert.equal((await send('/I99', { meta: { keep: 'yes', nullable: null } })).status, 200);
    assert.equal((await send('/I99/close', { reason: 'done' })).status, 200);
    kernelDb.raw.exec(`UPDATE issues SET defer_until=-1, meta=json_patch(meta,
      '{"stage":"blocked","revisitAt":123}')
      WHERE id='I99'`);
    assert.equal((await send('/I99/reopen', { status: 'doing' })).status, 400);
    assert.equal(read().status, 'done');
    assert.equal(read().defer_until, -1);
    assert.equal(read().meta.stage, 'blocked');
    assert.equal((await send('/I99/reopen', { status: 'todo' })).status, 200);
    const row = read();
    assert.equal(row.status, 'todo');
    assert.equal(row.defer_until, null);
    assert.equal(serial, 4);
    for (let n = 1; n <= serial; n++) assert.equal(row.meta['sibling' + n], n);
    assert.equal(row.meta.keep, 'yes');
    assert.equal(row.meta.nullable, null);
    for (const key of ['closeReason', 'stage', 'revisitAt']) {
      assert.equal(Object.hasOwn(row.meta, key), false, key);
    }
  });

  it('updates title, body, numeric & string priority, assignee, state, blockedBy, due, why, result and returns Console WireIssue shape', async () => {
    // Seed blocker issues and target issue
    const b1 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'I1', num: 1, title: 'Blocker 1' }),
    });
    assert.equal(b1.status, 201);
    const b2 = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'I2', num: 2, title: 'Blocker 2' }),
    });
    assert.equal(b2.status, 201);
    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'I3',
        num: 3,
        title: 'Initial title',
        body: 'Initial body',
        priority: 2,
        assignee: 'worker-1',
        blockedBy: ['I1'],
      }),
    });
    assert.equal(created.status, 201);

    // 1. Console PriorityPick sends string priority name ("high"), plus title/body/assignee/blockedBy/due/why/result
    const put1 = await fetchJson(`${baseUrl}/api/issues/I3`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Updated title',
        body: 'Updated body markdown',
        priority: 'high',
        assignee: 'root',
        blockedBy: ['I2'],
        due: '2026-12-31',
        why: 'Blocks release cutover',
        result: 'Draft ready',
      }),
    });
    assert.equal(put1.status, 200);
    assert.equal(put1.body.ok, true);
    assert.equal(typeof put1.body.seq, 'number');

    const issue1 = put1.body.issue as Record<string, unknown>;
    assert.ok(issue1 && typeof issue1 === 'object');
    assert.equal(issue1.id, 'I3');
    assert.equal(issue1.handle, 'I3');
    assert.equal(issue1.no, 3);
    assert.equal(issue1.num, 3);
    assert.equal(issue1.title, 'Updated title');
    assert.equal(issue1.body, 'Updated body markdown');
    assert.equal(issue1.priority, 1);
    assert.equal(issue1.assignee, 'root');
    assert.equal(issue1.assignee_id, 'root');
    assert.equal(issue1.state, 'open');
    assert.equal(issue1.status, 'todo');
    assert.equal(issue1.open, true);
    assert.equal(typeof issue1.column, 'string');
    assert.equal(typeof issue1.createdAt, 'number');
    assert.equal(typeof issue1.updatedAt, 'number');
    assert.equal(typeof issue1.stateAt, 'number');
    assert.deepEqual(issue1.sources, []);
    assert.deepEqual(issue1.blockedBy, ['I2']);
    assert.deepEqual(issue1.blocks, []);

    const meta1 = issue1.meta as Record<string, unknown>;
    assert.equal(meta1.due, '2026-12-31');
    assert.equal(meta1.why, 'Blocks release cutover');
    assert.equal(meta1.result, 'Draft ready');

    // 2. Priority string variants: urgent -> 0, normal -> 2, low -> 3, numeric -> preserved
    for (const [input, expected] of [
      ['urgent', 0],
      ['normal', 2],
      ['low', 3],
      ['P1', 1],
      [0, 0],
    ] as const) {
      const pRes = await fetchJson(`${baseUrl}/api/issues/I3`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priority: input }),
      });
      assert.equal(pRes.status, 200, `Expected 200 for priority=${JSON.stringify(input)}`);
      assert.equal((pRes.body.issue as Record<string, unknown>).priority, expected);
    }

    // 3. Updating state ("closed" -> "open") and clearing due/why/blockedBy
    const closePut = await fetchJson(`${baseUrl}/api/issues/I3`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        state: 'done',
        blockedBy: [],
        due: null,
        why: null,
      }),
    });
    assert.equal(closePut.status, 200);
    const closedIssue = closePut.body.issue as Record<string, unknown>;
    assert.equal(closedIssue.state, 'closed');
    assert.equal(closedIssue.status, 'done');
    assert.equal(closedIssue.open, false);
    assert.equal(closedIssue.column, 'done');
    assert.deepEqual(closedIssue.blockedBy, []);
    const closedMeta = closedIssue.meta as Record<string, unknown>;
    assert.equal(closedMeta.due, undefined);
    assert.equal(closedMeta.why, undefined);

    const reopenPut = await fetchJson(`${baseUrl}/api/issues/I3`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'todo' }),
    });
    assert.equal(reopenPut.status, 200);
    assert.equal((reopenPut.body.issue as Record<string, unknown>).state, 'open');
  });

  it('returns 404 on unknown issue and 400 on invalid payloads', async () => {
    const missing = await fetchJson(`${baseUrl}/api/issues/I999999`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Nope' }),
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'NOT_FOUND');

    const created = await fetchJson(`${baseUrl}/api/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'I10', num: 10, title: 'Validation target' }),
    });
    assert.equal(created.status, 201);

    for (const badPayload of [
      { title: 123 },
      { body: ['bad'] },
      { priority: 'super-urgent-invalid' },
      { priority: null },
      { priority: { level: 1 } },
      { state: 'archived' },
      { state: 123 },
      { blockedBy: 'I1' },
      { blockedBy: [123] },
      { due: { date: '2026-12-31' } },
      { due: true },
      { why: 42 },
      { result: ['done'] },
      { assignee: { id: 'user' } },
    ]) {
      const res = await fetchJson(`${baseUrl}/api/issues/I10`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(badPayload),
      });
      assert.equal(
        res.status,
        400,
        `Expected 400 for invalid PUT payload ${JSON.stringify(badPayload)}, got ${res.status}`,
      );
      assert.equal(res.body.code, 'BAD_REQUEST');
    }
  });

  it('enforces user-level auth on PUT /api/issues/:id and blocks non-owner state bypass on pending approval issues', async () => {
    const authGateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      authPassphrase: 'owner-pass',
      editorToken: 'editor-tok',
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
    });
    const addr = await authGateway.start();
    try {
      // Seed normal issue & pending-approval issue as owner
      const createNormal = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-pass',
        },
        body: JSON.stringify({ id: 'I20', num: 20, title: 'Normal issue', created_by: 'worker-1', assignee: 'worker-1' }),
      });
      assert.equal(createNormal.status, 201);

      const createApproval = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-pass',
        },
        body: JSON.stringify({ id: 'I21', num: 21, title: 'Approval issue' }),
      });
      assert.equal(createApproval.status, 201);

      // Editor passing ownerSignal/owner_signal on POST /api/issues or PUT/PATCH /api/issues/:id -> 403 FORBIDDEN first
      for (const reqSpec of [
        { method: 'POST', path: '/api/issues', body: { title: 'Editor ghost', ownerSignal: 'notify' } },
        { method: 'POST', path: '/api/issues', body: { title: 'Editor ghost 2', owner_signal: 'quiet' } },
        { method: 'PUT', path: '/api/issues/I20', body: { ownerSignal: 'notify' } },
        { method: 'PATCH', path: '/api/issues/I20', body: { owner_signal: 'needs_decision' } },
      ]) {
        const res = await fetchJson(`${addr.url}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer editor-tok' },
          body: JSON.stringify(reqSpec.body),
        });
        assert.equal(res.status, 403, `expected 403 for editor ${reqSpec.method} ${reqSpec.path}`);
        assert.equal(res.body.code, 'FORBIDDEN');
      }

      // Owner passing ownerSignal/owner_signal on POST /api/issues or PUT/PATCH /api/issues/:id -> 400 BAD_REQUEST
      for (const reqSpec of [
        { method: 'POST', path: '/api/issues', body: { id: 'I-ghost', num: 99, title: 'Owner ghost', ownerSignal: 'notify' } },
        { method: 'POST', path: '/api/issues', body: { id: 'I-ghost-q', num: 98, title: 'Owner ghost quiet', owner_signal: 'quiet' } },
        { method: 'PUT', path: '/api/issues/I20', body: { ownerSignal: 'notify' } },
        { method: 'PATCH', path: '/api/issues/I20', body: { owner_signal: 'needs_decision' } },
      ]) {
        const res = await fetchJson(`${addr.url}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner-pass' },
          body: JSON.stringify(reqSpec.body),
        });
        assert.equal(res.status, 400, `expected 400 for owner ${reqSpec.method} ${reqSpec.path}`);
        assert.equal(res.body.code, 'BAD_REQUEST');
      }
      const ghostCheck = await fetchJson(`${addr.url}/api/issues/I-ghost`, {
        headers: { Authorization: 'Bearer owner-pass' },
      });
      assert.equal(ghostCheck.status, 404);

      // Unauthenticated PUT -> 401
      const unauth = await fetchJson(`${addr.url}/api/issues/I20`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Should fail' }),
      });
      assert.equal(unauth.status, 401);

      // Invalid bearer token -> 401
      const badTok = await fetchJson(`${addr.url}/api/issues/I20`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-token',
        },
        body: JSON.stringify({ title: 'Should fail' }),
      });
      assert.equal(badTok.status, 401);

      // Editor (user-level) PUT on normal issue -> 200
      const editorOk = await fetchJson(`${addr.url}/api/issues/I20`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer editor-tok',
        },
        body: JSON.stringify({ title: 'Editor updated', priority: 'high' }),
      });
      assert.equal(editorOk.status, 200);
      assert.equal((editorOk.body.issue as Record<string, unknown>).priority, 1);

      // Editor PUT attempting to close pending-approval issue via `state: 'done'` -> 403
      const editorStateBypass = await fetchJson(`${addr.url}/api/issues/I21`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer editor-tok',
        },
        body: JSON.stringify({ state: 'done' }),
      });
      assert.equal(editorStateBypass.status, 403);
      assert.equal(editorStateBypass.body.code, 'FORBIDDEN');

      // Owner PUT can close pending-approval issue via `state: 'done'` -> 200
      const ownerClose = await fetchJson(`${addr.url}/api/issues/I21`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner-pass',
        },
        body: JSON.stringify({ state: 'done' }),
      });
      assert.equal(ownerClose.status, 200);
      assert.equal((ownerClose.body.issue as Record<string, unknown>).state, 'closed');
    } finally {
      await authGateway.close();
    }
  });
});
