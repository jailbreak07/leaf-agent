import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  GatewayNodeTurnDispatcher,
  type RunnableActorCandidate,
} from '../../node/src/index.ts';
import { createMockBridge, makeNode } from '../../gateway/test/helpers/bridge.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { startLeafStack as startSupervisorStack } from '../src/supervisor.ts';
import { startLeafStack } from '../src/up.ts';
import { waitForCondition } from './helpers/async.ts';
import { makeIsolatedHomeEnv } from './helpers/clean-ctx-env.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const LOOPBACK_PI_AI_SHIM = path.join(REPO_ROOT, 'test/conformance/loopback-pi-ai-shim.mjs');

interface InboxRow {
  kind: string;
  drained_at: number | null;
  payload: string;
}

function readInboxRows(dbPath: string): InboxRow[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT kind, drained_at, payload FROM inbox WHERE target_actor_id = 'root' ORDER BY seq")
      .all() as InboxRow[];
  } finally {
    db.close();
  }
}

function hasPendingText(rows: InboxRow[], text: string): boolean {
  return rows.some((row) => {
    if (row.drained_at !== null || typeof row.payload !== 'string') return false;
    try {
      const payload = JSON.parse(row.payload) as { text?: unknown };
      return typeof payload.text === 'string' && payload.text.includes(text);
    } catch {
      return false;
    }
  });
}

function pendingRootCount(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM inbox WHERE target_actor_id = 'root' AND drained_at IS NULL")
      .get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  } finally {
    db.close();
  }
}

async function readSchedulerMetrics(client: KernelClient): Promise<{
  activeTurns: number;
  activeTurnDetails: unknown[];
}> {
  const result = await client.request<{ scheduler?: { activeTurns?: number; activeTurnDetails?: unknown[] } }>({
    op: 'metrics',
  });
  return {
    activeTurns: Number(result?.scheduler?.activeTurns ?? 0),
    activeTurnDetails: Array.isArray(result?.scheduler?.activeTurnDetails)
      ? result.scheduler.activeTurnDetails
      : [],
  };
}

type Mode = 'local-inline' | 'multi';
type Gate = {
  panicEngaged?: unknown;
  updateDraining?: unknown;
  nodePaused?: unknown;
};

interface RunningGateFixture {
  mode: Mode;
  dir: string;
  stack: Awaited<ReturnType<typeof startLeafStack>>;
  client: KernelClient;
  actorId: string;
  requestJson(
    method: 'GET' | 'PUT',
    route: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  stop(): Promise<void>;
}

async function startGateFixture(mode: Mode): Promise<RunningGateFixture> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-exec-gate-${mode}-`));
  const env = makeIsolatedHomeEnv(dir, {
    LEAF_REQUIRE_AUTH: '0',
    LEAF_MODEL_PROVIDER: 'mock',
    LEAF_SKIP_CLI_AUTH_PROBE: '1',
    LEAF_TEST_FAST_SQLITE: '1',
    LEAF_CONTAINER_ISOLATED: '1',
    LEAF_SANDBOX_MODE: 'local',
    PATH: path.dirname(process.execPath),
  });
  const stack = await startLeafStack(
    {
      mode: mode === 'local-inline' ? 'local' : 'server',
      processModel: mode === 'local-inline' ? 'inline' : 'multi',
      dataDir: path.join(dir, 'data'),
      gatewayHost: '127.0.0.1',
      gatewayPort: 0,
      runnerCount: 0,
      runnerPollMs: 20,
      startupTimeoutMs: 15_000,
      shutdownTimeoutMs: 5_000,
    },
    env,
  );
  const client = new KernelClient(stack.ready.kernel.socketPath, {
    authToken: stack.ready.kernel.authToken,
  });
  const actorId = `exec-gate-${mode}`;
  await client.connect();
  await client.request({
    op: 'actor.upsert',
    actor: { id: actorId, kind: 'root', name: actorId, status: 'idle', budgetCents: 1000 },
  });

  const requestJson = async (
    method: 'GET' | 'PUT',
    route: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const response = await fetch(`${stack.ready.gateway.url}${route}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const payload = (await response.json()) as Record<string, unknown>;
    assert.equal(response.status, 200, `${mode} ${method} ${route}: ${JSON.stringify(payload)}`);
    return payload;
  };

  const stop = async (): Promise<void> => {
    await client.close().catch(() => {});
    await stack.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { mode, dir, stack, client, actorId, requestJson, stop };
}

async function readGate(fixture: RunningGateFixture): Promise<Required<Gate>> {
  const state = await fixture.client.request<Gate>({ op: 'execution.gate.get' });
  return {
    panicEngaged: state.panicEngaged === true,
    updateDraining: state.updateDraining === true,
    nodePaused: state.nodePaused === true,
  };
}

async function assertTurnBlocked(fixture: RunningGateFixture, turnId: string): Promise<void> {
  assert.deepEqual(
    await fixture.client.request({ op: 'turn.acquire', actorId: fixture.actorId, turnId }),
    { ok: false, reason: 'scheduler_draining', actorId: fixture.actorId },
  );
}

async function acquireAndRelease(fixture: RunningGateFixture, turnId: string): Promise<void> {
  const acquired = await fixture.client.request<{ ok: boolean; leaseEpoch?: number }>({
    op: 'turn.acquire',
    actorId: fixture.actorId,
    turnId,
  });
  assert.equal(acquired.ok, true, `${fixture.mode} should acquire ${turnId}`);
  await fixture.client.request({
    op: 'turn.release',
    actorId: fixture.actorId,
    turnId,
    leaseEpoch: acquired.leaseEpoch,
  });
}

async function setSettings(fixture: RunningGateFixture, settings: Record<string, unknown>): Promise<void> {
  await fixture.requestJson('PUT', '/api/settings', { settings });
}

function makeKernelDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('multi-process durable panic/update execution gate', () => {
  it('blocks API and timer claims across two runner processes until each hold is cleared', { timeout: 45_000 }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-mp-gate-'));
    const homeDir = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const isolatedDir = path.join(tmp, 'isolated');
    fs.mkdirSync(homeDir, { recursive: true });

    let modelCalls = 0;
    let responseDelayMs = 0;
    const modelServer = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/messages') {
        res.statusCode = 404;
        res.end();
        return;
      }
      modelCalls += 1;
      let requestBody = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { requestBody += chunk; });
      req.on('end', () => {
        assert.ok(requestBody.length > 0, 'loopback model should receive a request body');
        const finish = () => {
          if (res.destroyed) return;
          const events = [
            { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
            { type: 'content_block_stop', index: 0 },
            { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
            { type: 'message_stop' },
          ];
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const event of events) {
            res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          }
          res.end();
        };
        setTimeout(finish, responseDelayMs).unref?.();
      });
    });
    await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
    const modelPort = (modelServer.address() as { port: number }).port;

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: homeDir,
      TMPDIR: tmp,
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: path.join(isolatedDir, 'state.db'),
      LEAF_TRACES_DIR: path.join(isolatedDir, 'traces'),
      LEAF_KERNEL_SOCK: path.join(isolatedDir, 'kernel.sock'),
      LEAF_KERNEL_SOCKET: path.join(isolatedDir, 'kernel.sock'),
      LEAF_MODE: 'server',
      LEAF_PROCESS_MODEL: 'multi',
      LEAF_REQUIRE_AUTH: '0',
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_CONTAINER_ISOLATED: '1',
      LEAF_RUNNER_AUTO_DISPATCH: '1',
      LEAF_RUNNER_POLL_MS: '20',
      LEAF_TEST_FORCE_DRIVER: 'api',
      LEAF_PI_AI_PATH: LOOPBACK_PI_AI_SHIM,
    };

    let stack: Awaited<ReturnType<typeof startSupervisorStack>> | undefined;
    let kernelClient: KernelClient | undefined;
    t.after(async () => {
      await kernelClient?.close().catch(() => {});
      await stack?.stop().catch(() => {});
      await new Promise<void>((resolve) => modelServer.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    // An explicit dataDir isolates the stack from host model and gateway variables.
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'provider-keys.json'),
      JSON.stringify({
        version: 1,
        providers: {
          custom: {
            model: 'gate-test-model',
            apiMode: 'anthropic',
            apiKey: 'gate-test-key',
            baseUrl: `http://127.0.0.1:${modelPort}/v1`,
          },
        },
      }),
      { mode: 0o600 },
    );

    stack = await startSupervisorStack(
      {
        mode: 'server',
        processModel: 'multi',
        dataDir,
        stateDbPath: env.LEAF_STATE_DB,
        tracesDir: env.LEAF_TRACES_DIR,
        socketPath: env.LEAF_KERNEL_SOCK,
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 2,
        runnerPollMs: 20,
        startupTimeoutMs: 15_000,
        shutdownTimeoutMs: 5_000,
      },
      env,
    );
    const gatewayUrl = stack.ready.gateway.url;
    kernelClient = new KernelClient(stack.ready.kernel.socketPath, {
      authToken: stack.ready.kernel.authToken,
    });
    await kernelClient.connect();

    const postSay = async (text: string): Promise<void> => {
      const response = await fetch(`${gatewayUrl}/api/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      assert.equal(response.status, 200, await response.clone().text());
    };
    const setGate = async (draining: boolean, reason: string): Promise<{ draining: boolean; activeTurnCount?: number }> => {
      const response = await fetch(`${gatewayUrl}/api/desktop/update-drain`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draining, reason }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()) as { draining: boolean; activeTurnCount?: number };
    };
    const getGate = async (): Promise<boolean> => {
      const response = await fetch(`${gatewayUrl}/api/desktop/update-drain`);
      assert.equal(response.status, 200);
      return Boolean(((await response.json()) as { draining?: unknown }).draining);
    };
    const readKernelGate = async (): Promise<{ panicEngaged: boolean; updateDraining: boolean }> => {
      const state = await kernelClient!.request<{ panicEngaged?: unknown; updateDraining?: unknown }>({
        op: 'execution.gate.get',
      });
      return {
        panicEngaged: state?.panicEngaged === true,
        updateDraining: state?.updateDraining === true,
      };
    };

    // Establish a completed baseline request so later assertions measure only held work.
    await postSay('gate baseline');
    await waitForCondition(() => modelCalls >= 1, 8_000, 20, 'baseline model request');
    await waitForCondition(async () => (await readSchedulerMetrics(kernelClient!)).activeTurns === 0, 8_000);

    // Start an in-flight API turn, then panic-stop it through the Gateway. The Kernel
    // notification releases the active lease before new work is considered.
    responseDelayMs = 1_500;
    await postSay('gate active panic turn');
    await waitForCondition(() => modelCalls >= 2, 8_000, 20, 'active model request');
    await waitForCondition(
      async () => (await readSchedulerMetrics(kernelClient!)).activeTurns > 0,
      8_000,
      20,
      'active turn lease',
    );
    const panic = await setGate(true, 'panic_stop');
    assert.equal(panic.draining, false, 'panic hold does not change software update-drain status');
    assert.ok((panic.activeTurnCount ?? 0) >= 1, `panic should report the active turn: ${JSON.stringify(panic)}`);
    await waitForCondition(
      async () => (await readSchedulerMetrics(kernelClient!)).activeTurns === 0,
      4_000,
      20,
      'panic interrupt release',
    );

    // Pre-schedule the timer before the panic-held /api/say. Both must remain queued
    // after the timer becomes due, across both independent Runner processes.
    await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'gate-test',
        kind: 'timer',
        readUrgency: 'now',
        deliverAt: Date.now() + 250,
        payload: { text: 'gate panic timer' },
      },
    });
    await postSay('gate panic queued');
    const panicHeldCalls = modelCalls;
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(modelCalls, panicHeldCalls, 'panic_stop must prevent every new model request');
    assert.equal(await getGate(), false, 'software update-drain status stays orthogonal to panic');
    assert.deepEqual(await readKernelGate(), { panicEngaged: true, updateDraining: false });
    const panicRows = readInboxRows(env.LEAF_STATE_DB!);
    assert.equal(hasPendingText(panicRows, 'gate panic timer'), true);
    assert.equal(hasPendingText(panicRows, 'gate panic queued'), true);

    responseDelayMs = 0;
    await setGate(false, 'panic_stop');
    assert.deepEqual(await readKernelGate(), { panicEngaged: false, updateDraining: false });
    await waitForCondition(() => modelCalls > panicHeldCalls, 8_000, 20, 'panic-held queue resumes');
    await waitForCondition(
      async () => {
        const rows = readInboxRows(env.LEAF_STATE_DB!);
        return !hasPendingText(rows, 'gate panic timer') && !hasPendingText(rows, 'gate panic queued');
      },
      8_000,
      20,
      'panic-held inbox drains',
    );
    await waitForCondition(() => pendingRootCount(env.LEAF_STATE_DB!) === 0, 8_000, 20, 'panic follow-up inbox drains');
    await waitForCondition(
      async () => (await readSchedulerMetrics(kernelClient!)).activeTurns === 0,
      8_000,
      20,
      'panic follow-up turn settles',
    );
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Repeat the same check for software update drain. The pre-scheduled timer is
    // deliberately posted before the hold to cover timer-woken dispatch.
    await kernelClient.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'gate-test',
        kind: 'timer',
        readUrgency: 'now',
        deliverAt: Date.now() + 750,
        payload: { text: 'gate update timer' },
      },
    });
    await setGate(true, 'update_drain');
    await postSay('gate update queued');
    const updateHeldCalls = modelCalls;
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(modelCalls, updateHeldCalls, 'update_drain must prevent every new model request');
    assert.equal(await getGate(), true);
    assert.deepEqual(await readKernelGate(), { panicEngaged: false, updateDraining: true });
    const updateRows = readInboxRows(env.LEAF_STATE_DB!);
    assert.equal(hasPendingText(updateRows, 'gate update timer'), true);
    assert.equal(hasPendingText(updateRows, 'gate update queued'), true);

    await setGate(false, 'update_drain');
    await waitForCondition(() => modelCalls > updateHeldCalls, 8_000, 20, 'update-held queue resumes');
    await waitForCondition(
      async () => {
        const rows = readInboxRows(env.LEAF_STATE_DB!);
        return !hasPendingText(rows, 'gate update timer') && !hasPendingText(rows, 'gate update queued');
      },
      8_000,
      20,
      'update-held inbox drains',
    );
  });
});

describe('execution gate parity across local-inline and multi', () => {
  it('node pause/resume is persisted in Kernel and gates turn.acquire in both modes', async () => {
    for (const mode of ['local-inline', 'multi'] as const) {
      const fixture = await startGateFixture(mode);
      try {
        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: true,
          reason: 'node_paused',
        });
        assert.deepEqual(await readGate(fixture), {
          panicEngaged: false,
          updateDraining: false,
          nodePaused: true,
        });
        await assertTurnBlocked(fixture, `${mode}-node-paused`);

        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: false,
          reason: 'node_resumed',
        });
        assert.deepEqual(await readGate(fixture), {
          panicEngaged: false,
          updateDraining: false,
          nodePaused: false,
        });
        await acquireAndRelease(fixture, `${mode}-node-resumed`);
      } finally {
        await fixture.stop();
      }
    }
  });

  it('node_resumed never clears an active software update drain', async () => {
    for (const mode of ['local-inline', 'multi'] as const) {
      const fixture = await startGateFixture(mode);
      try {
        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: true,
          reason: 'update_drain',
        });
        assert.equal(
          (await fixture.requestJson('GET', '/api/desktop/update-drain')).draining,
          true,
        );

        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: true,
          reason: 'node_paused',
        });
        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: false,
          reason: 'node_resumed',
        });
        assert.equal(
          (await fixture.requestJson('GET', '/api/desktop/update-drain')).draining,
          true,
          `${mode} node_resumed must preserve update_drain`,
        );
        const gate = await readGate(fixture);
        assert.equal(gate.nodePaused, false);
        if (mode === 'multi') {
          assert.equal(gate.updateDraining, true);
          await assertTurnBlocked(fixture, `${mode}-update-held`);
        } else {
          // Inline update drain is intentionally local so worker handoffs can settle.
          assert.equal(gate.updateDraining, false);
          await acquireAndRelease(fixture, `${mode}-update-local`);
        }

        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: false,
          reason: 'update_drain',
        });
        assert.equal(
          (await fixture.requestJson('GET', '/api/desktop/update-drain')).draining,
          false,
        );
        assert.deepEqual(await readGate(fixture), {
          panicEngaged: false,
          updateDraining: false,
          nodePaused: false,
        });
      } finally {
        await fixture.stop();
      }
    }
  });

  it('clearing panic while paused keeps nodePaused, then node_resumed releases the gate', async () => {
    for (const mode of ['local-inline', 'multi'] as const) {
      const fixture = await startGateFixture(mode);
      try {
        await setSettings(fixture, {
          'desktop.paused': true,
          'desktop.panicEngaged': false,
          'desktop.panicEngagedAt': null,
        });
        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: true,
          reason: 'node_paused',
        });
        await setSettings(fixture, {
          'desktop.panicEngaged': true,
          'desktop.panicEngagedAt': '2026-12-25T08:00:00.000Z',
        });
        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: true,
          reason: 'panic_stop',
        });
        assert.deepEqual(await readGate(fixture), {
          panicEngaged: true,
          updateDraining: false,
          nodePaused: true,
        });
        await assertTurnBlocked(fixture, `${mode}-panic-held`);

        await setSettings(fixture, {
          'desktop.panicEngaged': false,
          'desktop.panicEngagedAt': null,
          'desktop.paused': true,
        });
        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: true,
          reason: 'node_paused',
        });
        assert.deepEqual(await readGate(fixture), {
          panicEngaged: false,
          updateDraining: false,
          nodePaused: true,
        });
        await assertTurnBlocked(fixture, `${mode}-panic-cleared-but-paused`);

        await setSettings(fixture, { 'desktop.paused': false });
        await fixture.requestJson('PUT', '/api/desktop/update-drain', {
          draining: false,
          reason: 'node_resumed',
        });
        assert.deepEqual(await readGate(fixture), {
          panicEngaged: false,
          updateDraining: false,
          nodePaused: false,
        });
        await acquireAndRelease(fixture, `${mode}-after-node-resumed`);
      } finally {
        await fixture.stop();
      }
    }
  });
});

describe('topology-wide concurrency and update-drain contracts', () => {
  it('keeps runner.hello capacity workspace-wide when three Runner processes register', async () => {
    const dir = makeKernelDir('leaf-topology-runner-cap-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    fs.writeFileSync(policyFilePath, JSON.stringify({ schemaVersion: 1, runnerMaxConcurrency: 2 }));
    const server = new KernelServer(db, {
      socketPath,
      policyFilePath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const clients = [new KernelClient(socketPath), new KernelClient(socketPath), new KernelClient(socketPath)];
    await server.start();
    await Promise.all(clients.map((client) => client.connect()));
    try {
      await clients[0]!.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', status: 'idle', budgetCents: 1000 },
      });
      for (const id of ['w-1', 'w-2', 'w-3']) {
        await clients[0]!.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, parentId: 'root', status: 'idle' },
        });
      }

      const hello1 = await clients[0]!.request({ op: 'runner.hello', runnerId: 'runner-1', maxConcurrency: 8 });
      const hello2 = await clients[1]!.request({ op: 'runner.hello', runnerId: 'runner-2', maxConcurrency: 8 });
      const hello3 = await clients[2]!.request<{ ok: boolean; totalMaxConcurrency: number; runnerCount: number }>({
        op: 'runner.hello',
        runnerId: 'runner-3',
        maxConcurrency: 8,
      });
      assert.equal((hello1 as { totalMaxConcurrency: number }).totalMaxConcurrency, 2);
      assert.equal((hello2 as { totalMaxConcurrency: number }).totalMaxConcurrency, 2);
      assert.deepEqual(hello3, { ok: true, totalMaxConcurrency: 2, runnerCount: 3 });

      const first = await clients[0]!.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w-1',
        turnId: 'cap-1',
      });
      const second = await clients[0]!.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w-2',
        turnId: 'cap-2',
      });
      assert.equal(first.ok, true);
      assert.equal(second.ok, true);
      assert.deepEqual(
        await clients[0]!.request({ op: 'turn.acquire', actorId: 'w-3', turnId: 'cap-3' }),
        { ok: false, reason: 'scheduler_draining', actorId: 'w-3' },
      );

      const chat = await clients[1]!.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'root', turnId: 'chat' });
      assert.ok(chat.ok);
      await clients[0]!.request({ op: 'turn.release', actorId: 'w-1', turnId: 'cap-1', leaseEpoch: first.leaseEpoch });
      const afterRelease = await clients[2]!.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'w-3',
        turnId: 'cap-3',
      });
      assert.equal(afterRelease.ok, true);
      const metrics = await clients[0]!.request<{ activeTurns: number; activeTurnDetails: { actorId: string; isRoot?: boolean }[] }>({
        op: 'scheduler.metrics',
      });
      assert.equal(metrics.activeTurns, 3, 'drain and diagnostics must see all turns');
      assert.deepEqual(metrics.activeTurnDetails.filter(t => t.isRoot).map(t => t.actorId), ['root']);
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('allows only a pending worker-to-root handoff through update_drain', async () => {
    const dir = makeKernelDir('leaf-topology-handoff-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const socketPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, { socketPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const client = new KernelClient(socketPath);
    const runner = new KernelClient(socketPath);
    const runnerNotifies: Array<{ event?: string; actorId?: string; reason?: string }> = [];
    await server.start();
    await client.connect();
    await runner.connect();
    runner.onNotify((notify) => runnerNotifies.push(notify));
    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'root', status: 'idle' } });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker', kind: 'worker', name: 'worker', parentId: 'root', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'ordinary', kind: 'worker', name: 'ordinary', parentId: 'root', status: 'idle' },
      });
      await runner.request({ op: 'runner.hello', runnerId: 'runner-handoff', maxConcurrency: 2 });
      await client.request({ op: 'execution.gate', draining: true, reason: 'update_drain' });

      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'worker',
          kind: 'message',
          readUrgency: 'now',
          deliverAt: Date.now(),
          payload: { text: 'worker completed and returned its result' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'ordinary',
          senderId: 'user',
          kind: 'message',
          readUrgency: 'now',
          deliverAt: Date.now(),
          payload: { text: 'new ordinary work' },
        },
      });

      const wakeupDeadline = Date.now() + 1_500;
      while (
        !runnerNotifies.some((notify) => notify.event === 'wakeup' && notify.actorId === 'root') &&
        Date.now() < wakeupDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(
        runnerNotifies.some((notify) => notify.event === 'wakeup' && notify.actorId === 'root'),
        'worker -> root handoff must reach a registered runner during update_drain',
      );
      assert.equal(
        runnerNotifies.some((notify) => notify.event === 'wakeup' && notify.actorId === 'ordinary'),
        false,
        'ordinary new work must remain blocked during update_drain',
      );

      const handoff = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'root',
        turnId: 'handoff-root',
      });
      assert.equal(handoff.ok, true, 'worker -> root settlement must be admitted during update_drain');
      assert.deepEqual(
        await client.request({ op: 'turn.acquire', actorId: 'ordinary', turnId: 'ordinary-work' }),
        { ok: false, reason: 'scheduler_draining', actorId: 'ordinary' },
      );
      await client.request({
        op: 'turn.release',
        actorId: 'root',
        turnId: 'handoff-root',
        leaseEpoch: handoff.leaseEpoch,
      });
    } finally {
      await client.close();
      await runner.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shares one worker slot between local and remote turns independently of root', async () => {
    const { bridge, dispatches, leases } = createMockBridge([
      makeNode('node-1', [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }]),
    ], { useLeaseMachine: false });
    const coordinator = { actorId: 'chat', kind: 'root' };
    const worker = { actorId: 'worker', kind: 'worker' };
    let active = { actorId: 'local', turnId: 'work', isRoot: false };
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({
        draining: false, activeTurnActors: [active.actorId], activeTurnDetails: [active],
      }),
      listRunnable: () => [worker, coordinator, { actorId: 'excess', kind: 'worker' }],
      getSettings: () => ({ maxConcurrent: 1 }),
      env: {},
    });
    try {
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches[0]!.frame.actorId, 'chat', 'full local pool must allow remote root');
      active = { actorId: 'chat', turnId: dispatches[0]!.frame.turnId, isRoot: true };
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches[1]!.frame.actorId, 'worker');
      for (const d of dispatches) leases.get(d.frame.turnId)!.state = 'completed';
      active = { actorId: 'chat', turnId: 'local-chat', isRoot: true };
      assert.equal(await dispatcher.tickOnce(), 1, 'local root must leave the remote worker slot free');
      assert.equal(dispatches[2]!.frame.actorId, 'worker');
    } finally {
      await dispatcher.stop();
    }
  });

  it('applies workspace and per-CLI limits before remote node dispatch', async () => {
    const nodes = [
      makeNode(
        'node-remote',
        [{ agentType: 'codex', maxConcurrency: 8, availableConcurrency: 8, health: 'healthy' }],
        { transportMode: 'remote-cas', capabilities: ['desktop'] },
      ),
    ];
    const candidates: RunnableActorCandidate[] = [
      { actorId: 'remote-1', kind: 'worker', model: 'codex-cli/test', inputManifestSha256: 'a'.repeat(64) },
      { actorId: 'remote-2', kind: 'worker', model: 'codex-cli/test', inputManifestSha256: 'b'.repeat(64) },
    ];
    const { bridge, dispatches } = createMockBridge(nodes, { useLeaseMachine: false });
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => candidates,
      getSettings: () => ({ maxConcurrent: 4, cliMaxConcurrent: { 'cli-codex': 1 } }),
      env: {},
      now: () => 1_000,
    });
    try {
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 1, 'cliMaxConcurrent must cap two codex candidates to one');
      assert.equal(dispatches[0]!.frame.agentType, 'codex');
    } finally {
      await dispatcher.stop();
    }
  });

  it('honors the local-inline dispatch hold before attempting any /ws/node work', async () => {
    const node = makeNode(
      'node-held',
      [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      { transportMode: 'remote-cas', capabilities: ['desktop'] },
    );
    const { bridge, dispatches } = createMockBridge([node], { useLeaseMachine: false });
    const env: NodeJS.ProcessEnv = { LEAF_LOCAL_INLINE_DISPATCH_HOLD: '1' };
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      getSchedulerState: () => ({ draining: false }),
      listRunnable: () => [
        {
          actorId: 'held-remote',
          kind: 'worker',
          model: 'codex-cli/test',
          inputManifestSha256: 'c'.repeat(64),
        },
      ],
      getSettings: () => ({ maxConcurrent: 4 }),
      env,
      now: () => 1_000,
    });
    try {
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.equal(dispatches.length, 0, 'update_drain/node_paused must stop new remote dispatch');
      delete env.LEAF_LOCAL_INLINE_DISPATCH_HOLD;
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(dispatches.length, 1);
    } finally {
      await dispatcher.stop();
    }
  });
});
