import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { startNodeDaemon, type RunningNodeDaemon } from '../../cli/src/node-daemon.ts';
import { makeFakeDriver } from '../../cli/test/helpers/stubs.ts';
import { KernelClient } from '../../kernel/src/index.ts';
import {
  DEFAULT_GRACE_DISCONNECT_MS, GatewayNodeTurnDispatcher, generateNodeEd25519Keypair,
  parseRemoteModel, remoteRuntimeId, RuntimeDriverRegistry,
} from '../../node/src/index.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { loginOwner, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

const nodeId = 'remote-test';

async function setup(t: TestContext) {
  const stack = await startGatewayStack({
    kernelOptions: { env: {} },
    gatewayOptions: {
      requireAuth: true, authPassphrase: 'test-admin-passphrase',
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      nodeTurnDispatcher: { tickMs: 20, syncPollMs: 10, log: () => {} },
      env: {},
    },
  });
  const { raw } = stack.db;
  const client = new KernelClient(stack.socketPath);
  let node: RunningNodeDaemon | undefined;
  t.after(async () => {
    await node?.stop();
    await client.close();
    await stack.cleanup();
  });
  await client.connect();
  await client.request({ op: 'actor.upsert', actor: { id: 'coord', kind: 'root', name: 'Coord', status: 'idle' } });
  await client.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Remote task' } });
  async function delegate(id: string, model: string, pin: Record<string, unknown> = { preferredNodeId: nodeId }) {
    await client.request({
      op: 'actor.upsert',
      actor: { id, name: id, model, kind: 'worker', parentId: 'coord', issueId: 'I1', requireOpenIssue: true, status: 'idle', workspace: { kind: 'none' } },
      delegation: {
        targetActorId: id, senderId: 'coord', kind: 'delegate', refId: 'I1',
        payload: { goal: id, sandboxMode: 'read_only', ...pin },
      },
    });
  }
  async function connect(agentType: string, drivers?: RuntimeDriverRegistry, mock = true) {
    const dataDir = path.join(stack.dir, 'node');
    const kp = generateNodeEd25519Keypair();
    const creds = stack.kernel.nodeCredentials;
    const { code } = creds.createPairingToken({ deviceLabel: 'Test node' });
    assert.ok(creds.exchangePairingToken({ code, nodeId, publicKeyPem: kp.publicKeyPem }).ok);
    node = await startNodeDaemon({
      nodeId, privateKeyPem: kp.privateKeyPem, url: stack.wsUrl, mode: 'remote-cas', dataDir,
      env: { HOME: dataDir, PATH: '', ...(mock ? { LEAF_TEST_FORCE_DRIVER: 'mock' } : {}) },
      emitLogs: false, explicitAgents: true,
      remoteTurnFetch: async () => { throw new Error('No local model servers'); },
      runtimes: [{ agentType, maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      remoteTurnRuntimeDrivers: drivers,
    });
  }
  const actor = (id: string) => raw.prepare('SELECT status, hold_reason, status_line FROM actors WHERE id=?').get(id)!;
  const reports = () => raw.prepare("SELECT sender_id, kind, payload FROM inbox WHERE target_actor_id='coord' ORDER BY seq").all();
  const pending = (id: string) => raw.prepare('SELECT seq FROM inbox WHERE target_actor_id=? AND drained_at IS NULL').get(id);
  const attempt = (id: string) => raw.prepare('SELECT status, failure_reason FROM turn_attempts WHERE actor_id=?').get(id);
  return { stack, client, delegate, connect, actor, reports, pending, attempt };
}

it('routes both API spellings to the node API harness and commits the answer to the parent exactly once', async t => {
  const { stack, client, delegate, connect, actor, reports, pending, attempt } = await setup(t);
  for (const alias of ['api', 'http-api']) {
    assert.equal(remoteRuntimeId(alias), 'api');
    assert.deepEqual(parseRemoteModel(`${alias}:openai/Test-Model`), { driverId: 'api', model: 'openai/Test-Model' });
  }
  // The Hub has no API credentials. Queue before pairing and the first hello.
  await delegate('first', 'api:openai/Test-Model');
  const originalSeq = Number(pending('first')!.seq);
  await stack.gateway.nodeTurnDispatcher.tickOnce();
  assert.equal(actor('first').status, 'idle');
  await connect('api');
  await waitFor(() => reports().length === 1, 5000, 'API answer');
  await assert.rejects(client.request({
    op: 'actor.hold', actorId: 'first', reason: 'stale pin', holdReason: 'recovery_gate', placementInboxSeq: originalSeq,
  }), /placement changed/);
  await delegate('second', 'http-api:openai/Test-Model');
  await waitFor(() => reports().length === 2, 5000, 'alias answer');
  for (const [index, id] of ['first', 'second'].entries()) {
    const report = reports()[index]!;
    assert.equal(report.sender_id, id);
    const payload = JSON.parse(String(report.payload));
    assert.equal(payload.body, 'ok');
    assert.equal(payload.end, true);
    assert.equal(attempt(id)?.status, 'completed');
    assert.equal(actor(id).status, 'idle');
    assert.equal(pending(id), undefined);
  }
  assert.equal(stack.gateway.nodeTurnDispatcher.getMetrics().dispatchedCount, 2);
});

it('refuses to advertise an explicit API slot without node credentials', async t => {
  const { connect, stack } = await setup(t);
  await assert.rejects(connect('http-api', undefined, false), /configure API provider credentials/);
  assert.equal(stack.gateway.nodeBridge.connectedNodeIds().length, 0);
});

it('uses the node data directory provider and model for bare API requests, including text history on follow-up', async t => {
  const { stack, client, delegate, connect, reports } = await setup(t);
  const calls: Array<{ auth?: string; model: string; messages: unknown }> = [];
  const provider = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model, messages } = JSON.parse(body);
    calls.push({ auth: req.headers.authorization, model, messages });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = {
      id: 'chatcmpl-test', model, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: `reply-${calls.length}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
    };
    res.end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.close(); });
  const addr = provider.address();
  assert.ok(addr && typeof addr === 'object');
  const dir = path.join(stack.dir, 'node');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'provider-keys.json'), JSON.stringify({
    providers: { custom: { apiKey: 'node-test-key', model: 'node-model', apiMode: 'chat',
      baseUrl: `http://127.0.0.1:${addr.port}/v1` } },
  }), { mode: 0o600 });
  await connect('http-api', undefined, false);
  await delegate('summary', 'api');
  await waitFor(() => reports().length === 1, 5000, 'first HTTP answer');
  assert.equal(JSON.parse(String(reports()[0]!.payload)).body, 'reply-1');
  await client.request({ op: 'inbox.post', message: {
    targetActorId: 'summary', senderId: 'coord', kind: 'message', refId: 'I1', payload: { body: 'follow-up' },
  } });
  await waitFor(() => reports().length === 2, 5000, 'follow-up HTTP answer');
  assert.equal(JSON.parse(String(reports()[1]!.payload)).body, 'reply-2');
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.auth, 'Bearer node-test-key');
  assert.equal(calls[0]!.model, 'node-model');
  assert.match(JSON.stringify(calls[1]!.messages), /reply-1.*follow-up/s);
  assert.ok(!JSON.stringify(reports()).includes('node-test-key'));
});

it('holds impossible node and capability pins after startup grace with one parent report each', async t => {
  const { client, delegate, actor, pending, reports } = await setup(t);
  await delegate('unknown', 'delegate:codex');
  await delegate('missing', 'delegate:codex', { requiredCapabilities: ['special'] });
  await client.request({ op: 'wait.register', wait: { actorId: 'coord', waitKind: 'agent', targetId: 'unknown' } });
  assert.equal(reports().length, 0);
  await waitFor(() => reports().length >= 2, 16500, 'offline placement holds');
  for (const id of ['unknown', 'missing']) {
    assert.equal(actor(id).status, 'held');
    assert.equal(actor(id).hold_reason, 'recovery_gate');
    assert.match(String(actor(id).status_line), /node_placement/);
    assert.ok(pending(id));
  }
  assert.equal(reports().length, 2);
  assert.match(String(reports().find(r => r.kind === 'wait.satisfied')?.payload), /agent_held.*remote-test/);
  assert.match(String(reports().find(r => r.kind === 'message')?.payload), /missing.*special/);
  await client.request({ op: 'actor.resume', actorId: 'unknown' });
  assert.equal(actor('unknown').status_line, null);
});

it('respects the full reconnect grace for a paired node before hello and reads durable revocations', async t => {
  const { stack, delegate, actor, reports } = await setup(t);
  const creds = stack.kernel.nodeCredentials;
  const { code } = creds.createPairingToken({ deviceLabel: 'Disconnected node' });
  assert.ok(creds.exchangePairingToken({ code, nodeId, publicKeyPem: generateNodeEd25519Keypair().publicKeyPem }).ok);
  await delegate('offline', 'delegate:codex');
  let now = Date.now();
  const dispatcher = new GatewayNodeTurnDispatcher({
    nodeBridge: stack.gateway.nodeBridge, store: { db: stack.db.raw }, kernelSocketPath: stack.socketPath,
    env: {}, now: () => now, getNodeDispatchPolicy: () => ({ mode: 'active' }), log: () => {},
  });
  try {
    await dispatcher.tickOnce();
    now += DEFAULT_GRACE_DISCONNECT_MS - 1;
    await dispatcher.tickOnce();
    assert.equal(actor('offline').status, 'idle');
    assert.equal(reports().length, 0);
    now++;
    await dispatcher.tickOnce();
    assert.equal(actor('offline').status, 'held');
    assert.match(String(actor('offline').status_line), /pinned_node_offline/);
    creds.revokeCredential(nodeId, 'test');
    await delegate('revoked', 'delegate:codex');
    await dispatcher.tickOnce();
    assert.equal(actor('revoked').status, 'held');
    assert.match(String(actor('revoked').status_line), /credential_revoked/);
    assert.equal(reports().length, 2);
  } finally {
    await dispatcher.stop();
  }
});

it('revocation directly holds idle pins with delayed, cancelled or ready inbox rows without polling', async t => {
  const { stack, client, delegate, actor, pending, reports } = await setup(t);
  // No background dispatch pass can mask a missed hold during cancellation.
  await stack.gateway.nodeTurnDispatcher.stop();
  const creds = stack.kernel.nodeCredentials;
  const { code } = creds.createPairingToken({ deviceLabel: 'Offline node' });
  assert.ok(creds.exchangePairingToken({ code, nodeId, publicKeyPem: generateNodeEd25519Keypair().publicKeyPem }).ok);
  const ids = ['delayed', 'cancelled', 'ready', 'queued'];
  const later = Date.now() + 3_600_000;
  for (const id of ids) {
    await delegate(id, 'delegate:codex');
    if (id !== 'queued') {
      await client.request({ op: 'inbox.drain', ownerActorId: id, seqs: [Number(pending(id)!.seq)] });
    }
    await client.request({ op: 'inbox.post', message: {
      targetActorId: id, senderId: 'coord', kind: 'message', refId: 'I1', readUrgency: 'now',
      ...(id === 'delayed' || id === 'queued' ? { deliverAt: later } : {}),
      payload: { body: 'follow-up', ...(id === 'cancelled' ? { cancelled: true } : {}) },
    } });
    assert.equal(actor(id).status, 'idle');
  }
  await delegate('other', 'delegate:codex', { preferredNodeId: 'other-node' });
  const inputs = () => stack.db.raw.prepare(`SELECT seq, deliver_at, payload FROM inbox
    WHERE target_actor_id != 'coord' AND drained_at IS NULL ORDER BY seq`).all();
  const before = inputs();
  assert.equal(before.length, 6);
  assert.equal(before.filter(row => row.deliver_at === later).length, 2);
  assert.equal(before.filter(row => JSON.parse(String(row.payload)).cancelled).length, 1);
  const dispatcher = new GatewayNodeTurnDispatcher({
    nodeBridge: stack.gateway.nodeBridge, store: { db: stack.db.raw }, kernelSocketPath: stack.socketPath,
    env: {}, getNodeDispatchPolicy: () => ({ mode: 'active' }), log: () => {},
  });
  creds.revokeCredential(nodeId, 'test');
  assert.deepEqual(dispatcher.cancelNodeTurns(nodeId, 'credential_revoked'), []);
  await dispatcher.stop(); // Flush only the RPCs issued by cancelNodeTurns.
  assert.deepEqual(ids.map(id => [id, actor(id).status]), ids.map(id => [id, 'held']));
  for (const id of ids) {
    assert.equal(actor(id).hold_reason, 'recovery_gate');
    assert.match(String(actor(id).status_line), /credential_revoked/);
  }
  assert.equal(actor('other').status, 'idle');
  assert.deepEqual(inputs(), before);
  assert.equal(reports().filter(r => String(r.payload).includes('credential_revoked')).length, ids.length);
});

it('keeps busy slots queued, then interrupts active and holds pinned idle workers on credential revocation', async t => {
  const { stack, delegate, connect, actor, pending, attempt, reports } = await setup(t);
  let running = false;
  const registry = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req, signal) {
    if (req.prompt.includes('in-flight')) {
      running = true;
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      return;
    }
    yield { type: 'completed', runtimeId: 'codex', text: 'done', latencyMs: 1, timestamp: Date.now() };
  })]);
  const token = await loginOwner(stack.baseUrl);
  await connect('codex', registry);
  await delegate('between', 'delegate:codex');
  await waitFor(() => !pending('between'));
  await delegate('in-flight', 'delegate:codex');
  await waitFor(() => running);
  await delegate('queued', 'delegate:codex');
  await sleep(150);
  assert.equal(actor('queued').status, 'idle');
  assert.equal(attempt('queued'), undefined);
  await delegate('unsupported', 'api:openai/Test-Model');
  await waitFor(() => actor('unsupported').status === 'held');
  assert.match(String(actor('unsupported').status_line), /unsupported_remote_runtime:api/);
  const revoke = await postJson(`${stack.baseUrl}/api/nodes/${nodeId}/revoke`, {}, { Authorization: `Bearer ${token}` });
  assert.equal(revoke.status, 200);
  assert.equal(revoke.body.cancelledTurns, 1);
  await waitFor(() => ['in-flight', 'between', 'queued'].every(id => actor(id).status === 'held'), 2500, 'revocation holds');
  assert.equal(attempt('in-flight')?.status, 'interrupted');
  assert.equal(attempt('in-flight')?.failure_reason, 'credential_revoked');
  assert.ok(pending('in-flight'));
  assert.ok(pending('queued'));
  assert.equal(pending('between'), undefined);
  assert.equal(reports().filter(r => String(r.payload).includes('credential_revoked')).length, 3);
});

it('counts only active turns cancelled by the revoke across both sides of the credential RPC', async t => {
  const { stack } = await setup(t);
  const { bridge, nodeBridge } = stack.gateway;
  const token = await loginOwner(stack.baseUrl);
  const creds = stack.kernel.nodeCredentials;
  const { code } = creds.createPairingToken({ deviceLabel: 'Revoke test' });
  assert.ok(creds.exchangePairingToken({ code, nodeId, publicKeyPem: generateNodeEd25519Keypair().publicKeyPem }).ok);

  const leases = nodeBridge.wssServer.leaseMachine;
  for (const id of ['old', 'early', 'late', 'finished', 'manual', 'reused']) {
    assert.ok(leases.assignTurn(id, nodeId).ok);
  }
  assert.ok(leases.assignTurn('other', 'other-node').ok);
  assert.ok(leases.cancelTurn('old', 'worktree_lease_fast_release').cancelled);

  // Force the lease release to win the race without relying on poll timing.
  const revoke = bridge.revokeNodeCredential.bind(bridge);
  t.mock.method(bridge, 'revokeNodeCredential', async (...args: Parameters<typeof revoke>) => {
    const result = await revoke(...args);
    if (result.ok && result.revoked) {
      assert.ok(leases.cancelTurn('early', 'worktree_lease_fast_release').cancelled);
      assert.ok(leases.completeTurn('finished', nodeId, 1, 'ok').accepted);
      assert.ok(leases.cancelTurn('manual', 'manual_stop').cancelled);
      assert.ok(leases.cancelTurn('reused', 'manual_stop').cancelled);
      assert.ok(leases.assignTurn('reused', nodeId).ok);
      assert.ok(leases.cancelTurn('reused', 'worktree_lease_fast_release').cancelled);
    }
    return result;
  });

  const request = () => postJson(`${stack.baseUrl}/api/nodes/${nodeId}/revoke`, {}, { Authorization: `Bearer ${token}` });
  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(first.body.cancelledTurns, 2);
  assert.equal(leases.getLease('late')?.cancelReason, 'credential_revoked');
  assert.equal(leases.getLease('other')?.state, 'connected');
  const repeated = await request();
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.cancelledTurns, 0);
});
