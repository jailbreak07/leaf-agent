import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import type { RegisteredNodeState, RuntimeCapability } from '../../node/src/index.ts';
import { scrubLiveLeafEnv, withFileLock } from '../../platform/src/index.ts';
import {
  createModelProvider,
  resolveApiProviderConfigFromEnv,
  type PiAiRuntime,
} from '../../runner/src/index.ts';
import {
  GatewayRoStore,
  GatewayServer,
  buildIsolatedSlotReauthEnv,
  clearCliOnboardingActionsForTests,
  normalizeGatewayLatencyRoute,
  resolveSlotCredentialLockPathForGateway,
  sanitizeOnboardingActionEnv,
  scanGatewayLocalTools,
  startGateway,
  type CliOnboardingActionCommandSpec,
  type CliOnboardingActionJob,
  type GatewayCliOnboardingActionRunner,
  type KernelWriteBridge,
  type RuntimePoolSlotView,
} from '../src/index.ts';
import {
  buildRemainingConcurrencyMap,
  resolveActorRoutingPlan,
  resolveCandidateAgentTypes,
  selectNodePlacement,
} from '../../node/src/index.ts';
import { isAllowedLoopbackHostHeader } from '../src/routes/context.ts';
import {
  commitStagedProviderKeyInFile,
  endpointsMatchForApiModeInheritance,
  evaluateOnboardingWorkspaceStatus,
  verifyProviderConnectivity,
} from '../src/routes/onboarding.ts';
import { applyRuntimeModeToActorModel, syncActorsForRuntimeSettings } from '../src/routes/settings.ts';
import { publishLiveEvent, RELEASE_CANARY_ACTOR_ID } from '../src/routes/sync-and-sse.ts';
import { RuntimeSettingsStore } from '../src/settings-store.ts';
import { makeNode } from './helpers/bridge.ts';
import { fetchJson, sendRawHttpRequest } from './helpers/http.ts';
import { createTestRouteContext } from './helpers/route-context.ts';
import { startGatewayStack, type GatewayStackHandle } from './helpers/stack.ts';
import { makeTmpDir, writeJson } from './helpers/tmp.ts';


interface ParsedSseFrame {
  id?: string;
  event?: string;
  data: Record<string, unknown>;
  rawData: string;
}

function connectSseCollector(url: string): {
  frames: ParsedSseFrame[];
  ready: Promise<void>;
  waitFor: (predicate: (frames: ParsedSseFrame[]) => boolean, timeoutMs?: number) => Promise<ParsedSseFrame[]>;
  close: () => void;
} {
  const frames: ParsedSseFrame[] = [];
  let buffer = '';
  let req: http.ClientRequest | null = null;
  let res: http.IncomingMessage | null = null;
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const fn of waiters.splice(0)) fn();
  };

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  req = http.get(url, (incoming) => {
    res = incoming;
    incoming.setEncoding('utf8');
    let sawConnected = false;
    incoming.on('data', (chunk: string) => {
      buffer += chunk;
      if (!sawConnected && buffer.includes(': connected')) {
        sawConnected = true;
        resolveReady();
      }
      for (;;) {
        const idx = buffer.indexOf('\n\n');
        if (idx < 0) break;
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        let id: string | undefined;
        let event: string | undefined;
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('id:')) id = line.slice(3).trim();
          else if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          const rawData = dataLines.join('\n');
          let data: Record<string, unknown> = {};
          try {
            data = JSON.parse(rawData) as Record<string, unknown>;
          } catch {
            data = { raw: rawData };
          }
          frames.push({ id, event, data, rawData });
          notify();
        }
      }
    });
    incoming.on('error', (err) => rejectReady(err));
  });
  req.on('error', (err) => rejectReady(err));

  return {
    frames,
    ready,
    waitFor: async (predicate, timeoutMs = 4_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(frames)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for SSE predicate (frames=${frames.length})`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(remaining, 100));
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      return frames.slice();
    },
    close: () => {
      res?.destroy();
      req?.destroy();
    },
  };
}

describe('S2: runtime settings propagation, __leaf_release_canary__ isolation, and R2 NB2 keepalive drop', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let uploadsDir: string;
  let settingsPath: string;
  let socketPath: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i3564-s2-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    uploadsDir = path.join(tmpDir, 'uploads');
    settingsPath = path.join(tmpDir, 'settings.json');
    socketPath = path.join(tmpDir, 'kernel.sock');

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      availableModels: ['gemini-4-neon', 'google/gemini-2.5-pro'],
      defaultModel: 'gemini-4-neon',
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmpDir, GEMINI_API_KEY: 'AI' + 'za-test-i3564-s2' },
      buildId: 'test-i3564-s2',
    });
    baseUrl = gw.address().url;
  });

  after(async () => {
    await gw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('applyRuntimeModeToActorModel rewrites known runtime prefixes and skips delegate/mock/empty models', () => {
    assert.equal(applyRuntimeModeToActorModel('agy-cli/gemini-4-neon', 'codex-cli'), 'codex-cli/gemini-4-neon');
    assert.equal(applyRuntimeModeToActorModel('agy-cli/gemini-4-neon', 'api'), 'gemini-4-neon');
    assert.equal(applyRuntimeModeToActorModel('gemini-4-neon', 'agy-cli'), 'agy-cli/gemini-4-neon');
    assert.equal(applyRuntimeModeToActorModel('gemini-4-neon', 'harness'), 'agy-cli/gemini-4-neon');
    assert.equal(applyRuntimeModeToActorModel('codex-exec/gpt-5', 'claude-code'), 'claude-cli/gpt-5');
    assert.equal(applyRuntimeModeToActorModel('claude-cli/claude-sonnet-4', 'opencode-acp'), 'opencode/claude-sonnet-4');
    assert.equal(applyRuntimeModeToActorModel('opencode/gemini-4-neon', 'oar-codex'), 'oar-codex/gemini-4-neon');
    assert.equal(applyRuntimeModeToActorModel('oar-agy/gemini-4-neon', 'oar-claude'), 'oar-claude/gemini-4-neon');
    assert.equal(applyRuntimeModeToActorModel('oar-opencode/gemini-4-neon', 'oar-agy'), 'oar-agy/gemini-4-neon');
    assert.equal(applyRuntimeModeToActorModel('api:openai/gpt-5', 'api'), 'gpt-5');
    assert.equal(applyRuntimeModeToActorModel('api:google/gemini-2.5-pro', 'api', 'gemini'), 'gemini-2.5-pro');
    assert.equal(applyRuntimeModeToActorModel('api:google/gemini-2.5-pro', 'api', 'custom'), 'google/gemini-2.5-pro');
    assert.equal(applyRuntimeModeToActorModel('api:ollama/qwen3:8b', 'api', 'custom'), 'qwen3:8b');
    assert.equal(applyRuntimeModeToActorModel('anthropic/claude-sonnet-4', 'api', 'anthropic'), 'anthropic/claude-sonnet-4');

    assert.equal(applyRuntimeModeToActorModel('delegate:codex', 'agy-cli'), null);
    assert.equal(applyRuntimeModeToActorModel('mock/test-model', 'codex-cli'), null);
    assert.equal(applyRuntimeModeToActorModel('', 'agy-cli'), null);
    assert.equal(applyRuntimeModeToActorModel(null, 'agy-cli'), null);
    assert.equal(applyRuntimeModeToActorModel('agy-cli/', 'codex-cli'), null);
    assert.equal(applyRuntimeModeToActorModel('gemini-4-neon', 'bogus-mode'), null);
  });

  it('PUT/POST /api/settings syncs active root actors and scoped worker overrides via actor.upsert while skipping exited/delegate/mock actors', async () => {
    const actors = [
      { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: 'agy-cli/gemini-4-neon' },
      { id: 'root-secondary', kind: 'root', name: 'Secondary Root', status: 'idle', model: 'agy-cli/gemini-4-neon' },
      { id: 'root-override', kind: 'root', name: 'Override Root', status: 'idle', model: 'agy-cli/gemini-4-neon' },
      { id: 'root-exited', kind: 'root', name: 'Exited Root', status: 'exited', model: 'agy-cli/gemini-4-neon' },
      { id: 'root-closed', kind: 'root', name: 'Closed Root', status: 'closed', model: 'agy-cli/gemini-4-neon' },
      { id: 'root-killed', kind: 'root', name: 'Killed Root', status: 'killed', model: 'agy-cli/gemini-4-neon' },
      { id: 'root-delegate', kind: 'root', name: 'Delegate Root', status: 'idle', model: 'delegate:codex' },
      { id: 'root-mock', kind: 'root', name: 'Mock Root', status: 'idle', model: 'mock/local' },
      { id: 'worker-override', kind: 'worker', name: 'Override Worker', parentId: 'agent1', status: 'idle', model: 'agy-cli/gemini-4-neon' },
      { id: 'worker-1', kind: 'worker', name: 'Worker', parentId: 'agent1', status: 'idle', model: 'agy-cli/gemini-4-neon' },
    ] as const;

    for (const actor of actors) {
      await kc.request({ op: 'actor.upsert', actor: { ...actor } });
    }

    // 1. Explicit scoped overrides for root-override and worker-override update targets immediately
    const scopedRootRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'runtimeMode', scope: 'root-override', value: 'claude-cli' }),
    });
    assert.equal(scopedRootRes.status, 200);
    assert.equal(gw.store.getAgent('root-override')?.model, 'claude-cli/gemini-4-neon');

    const scopedWorkerRes = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'runtimeMode', scope: 'worker-override', value: 'claude-cli' }),
    });
    assert.equal(scopedWorkerRes.status, 200);
    assert.equal(gw.store.getAgent('worker-override')?.model, 'claude-cli/gemini-4-neon');

    // 2. Unscoped projectRuntime -> codex-cli persists for new delegated workers without rewriting live root or worker actors
    const projToCodex = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { projectRuntime: 'codex-cli' } }),
    });
    assert.equal(projToCodex.status, 200);
    assert.equal(gw.store.getAgent('worker-1')?.model, 'agy-cli/gemini-4-neon', 'workers must not be rewritten by projectRuntime');
    assert.equal(gw.store.getAgent('agent1')?.model, 'agy-cli/gemini-4-neon', 'root must not be rewritten by projectRuntime');

    // 3. Unscoped rootRuntime -> codex-cli updates active root actors without overrides, skipping terminal/delegate/mock/workers
    const toCodex = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'codex-cli' } }),
    });
    assert.equal(toCodex.status, 200);
    assert.equal(gw.store.getAgent('agent1')?.model, 'codex-cli/gemini-4-neon');
    assert.equal(gw.store.getAgent('root-secondary')?.model, 'codex-cli/gemini-4-neon');
    assert.equal(gw.store.getAgent('root-override')?.model, 'claude-cli/gemini-4-neon', 'explicit per-actor override must be respected');
    assert.equal(gw.store.getAgent('root-exited')?.model, 'agy-cli/gemini-4-neon', 'exited root must be skipped');
    assert.equal(gw.store.getAgent('root-closed')?.model, 'agy-cli/gemini-4-neon', 'closed root must be skipped');
    assert.equal(gw.store.getAgent('root-killed')?.model, 'agy-cli/gemini-4-neon', 'killed root must be skipped');
    assert.equal(gw.store.getAgent('root-delegate')?.model, 'delegate:codex', 'delegate:* must be skipped');
    assert.equal(gw.store.getAgent('root-mock')?.model, 'mock/local', 'mock/* must be skipped');
    assert.equal(gw.store.getAgent('worker-1')?.model, 'agy-cli/gemini-4-neon', 'workers must not be rewritten by rootRuntime');

    // 4. Scoped runtimeMode -> api strips prefix back to bare baseModel without disturbing global provider state
    const scopedToApi = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'runtimeMode', scope: 'worker-override', value: 'api' }),
    });
    assert.equal(scopedToApi.status, 200);
    assert.equal(gw.store.getAgent('worker-override')?.model, 'gemini-4-neon');

    // 5. Expanded runtime modes (opencode, oar-codex) accepted & synced for rootRuntime
    const rootOpencode = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'opencode-acp' } }),
    });
    assert.equal(rootOpencode.status, 200);
    assert.equal(gw.store.getAgent('agent1')?.model, 'opencode/gemini-4-neon');

    const rootOar = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'oar-codex' } }),
    });
    assert.equal(rootOar.status, 200);
    assert.equal(gw.store.getAgent('agent1')?.model, 'oar-codex/gemini-4-neon');

    // 6. Dotted runtime.<actorId> override updates target worker actor
    const dotted = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { 'runtime.worker-1': 'oar-opencode' } }),
    });
    assert.equal(dotted.status, 200);
    assert.equal(gw.store.getAgent('worker-1')?.model, 'oar-opencode/gemini-4-neon');

    for (const scopeId of ['root-override', 'worker-override']) {
      await fetchJson(`${baseUrl}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: 'runtimeMode', scope: scopeId, value: null }),
      });
    }
    for (const id of ['root-secondary', 'root-override', 'root-exited', 'root-closed', 'root-killed', 'root-delegate', 'root-mock', 'worker-override']) {
      kernelDb.raw.prepare(`DELETE FROM actors WHERE id = ?`).run(id);
    }
  });

  it('PUT/POST/PATCH /api/settings fail closed when bridge.upsertActor rejects with UNSUPPORTED_OP or transport errors and succeed with contract-backed actor persistence', async () => {
    const beforeModel = gw.store.getAgent('agent1')?.model ?? null;
    const beforeSettings = await fetchJson<{ settings?: Record<string, unknown> }>(`${baseUrl}/api/settings`);
    const prevRootRuntime = beforeSettings.body.settings?.rootRuntime;

    const origPatch = gw.bridge.patchActor;
    const origUpsert = gw.bridge.upsertActor;
    try {
      const failureCases: Array<{
        method: 'PUT' | 'POST' | 'PATCH';
        body: Record<string, unknown>;
        errorMessage: string;
      }> = [
        { method: 'PUT', body: { settings: { rootRuntime: 'codex-cli' } }, errorMessage: 'UNSUPPORTED_OP' },
        { method: 'POST', body: { key: 'rootRuntime', value: 'codex-cli' }, errorMessage: 'UNSUPPORTED_OP' },
        { method: 'PATCH', body: { rootRuntime: 'codex-cli' }, errorMessage: 'UNSUPPORTED_OP' },
        { method: 'POST', body: { settings: { rootRuntime: 'codex-cli' } }, errorMessage: 'KERNEL_WRITE_TIMEOUT' },
        { method: 'PATCH', body: { settings: { rootRuntime: 'codex-cli' } }, errorMessage: 'KERNEL_WRITE_TIMEOUT' },
      ];

      for (const tc of failureCases) {
        (gw.bridge as { patchActor?: typeof gw.bridge.patchActor }).patchActor = undefined;
        (gw.bridge as { upsertActor: typeof gw.bridge.upsertActor }).upsertActor = async () => {
          throw new Error(tc.errorMessage);
        };

        const failRes = await fetchJson<{ code?: string; error?: { code?: string; message?: string } | string }>(
          `${baseUrl}/api/settings`,
          {
            method: tc.method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(tc.body),
          },
        );
        assert.equal(
          failRes.status,
          502,
          `${tc.method} /api/settings must surface 502 instead of fake 200 when bridge.upsertActor throws ${tc.errorMessage}`,
        );
        const failCode =
          failRes.body.code ?? (typeof failRes.body.error === 'object' ? failRes.body.error?.code : undefined);
        assert.equal(failCode, 'ACTOR_SYNC_FAILED');
        assert.equal(gw.store.getAgent('agent1')?.model ?? null, beforeModel);
        const afterFailSettings = await fetchJson<{ settings?: Record<string, unknown> }>(`${baseUrl}/api/settings`);
        assert.equal(afterFailSettings.body.settings?.rootRuntime, prevRootRuntime);
      }
    } finally {
      (gw.bridge as { patchActor?: typeof gw.bridge.patchActor }).patchActor = origPatch;
      (gw.bridge as { upsertActor: typeof gw.bridge.upsertActor }).upsertActor = origUpsert;
    }

    const okRes = await fetchJson<{ ok?: boolean }>(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { rootRuntime: 'codex-cli' } }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.ok, true);
    assert.equal(gw.store.getAgent('agent1')?.model, 'codex-cli/gemini-4-neon');

    if (typeof prevRootRuntime === 'string' && prevRootRuntime.length > 0) {
      const restoreRes = await fetchJson<{ ok?: boolean }>(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { rootRuntime: prevRootRuntime } }),
      });
      assert.equal(restoreRes.status, 200);
    }
  });

  it('hides __leaf_release_canary__ from /api/bootstrap, /api/sync, /api/feed, and live SSE, and drops late running keepalives for idle actors (R2 NB2)', async () => {
    const startSeq = gw.store.getLatestSyncSeq();
    const sse = connectSseCollector(`${baseUrl}/api/sync/stream?since=${startSeq}`);
    try {
      await sse.ready;

      // Seed canary actor, canary inbox message, canary messages_meta row, and canary live events
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: RELEASE_CANARY_ACTOR_ID,
          kind: 'worker',
          name: 'Release Handshake Canary',
          status: 'running',
          model: 'agy-cli/gemini-4-neon',
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: RELEASE_CANARY_ACTOR_ID,
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'canary handshake ping' },
        },
      });
      kernelDb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'msg-canary-1',
          RELEASE_CANARY_ACTOR_ID,
          'turn-canary-1',
          'assistant',
          'say',
          'canary handshake pong',
          null,
          10,
          0,
          Date.now(),
          JSON.stringify({ text: 'canary handshake pong' }),
        );
      kernelDb.appendSyncAction('message', 'msg-canary-1', 'upsert', {
        actorId: RELEASE_CANARY_ACTOR_ID,
        kind: 'say',
        text: 'canary handshake pong',
      });
      kernelDb.appendSyncAction('trace', 'turn-canary-1', 'upsert', {
        actorId: RELEASE_CANARY_ACTOR_ID,
        status: 'completed',
      });

      const canaryLiveDelivered = publishLiveEvent(gw.store, {
        actorId: RELEASE_CANARY_ACTOR_ID,
        turnId: 'turn-canary-1',
        kind: 'thinking',
        text: 'canary secret thought',
        ts: Date.now(),
      });
      assert.equal(canaryLiveDelivered, 0, 'publishLiveEvent must never broadcast canary actor events');

      // R2 NB2: seed an idle actor and a running actor; publish late status:'running' keepalive for idle actor
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'actor-idle-nb2',
          kind: 'worker',
          name: 'Idle NB2 Actor',
          parentId: 'agent1',
          status: 'idle',
          model: 'gemini-4-neon',
        },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'actor-running-nb2',
          kind: 'worker',
          name: 'Running NB2 Actor',
          parentId: 'agent1',
          status: 'running',
          model: 'gemini-4-neon',
        },
      });

      const lateKeepaliveDelivered = publishLiveEvent(gw.store, {
        actorId: 'actor-idle-nb2',
        turnId: 'turn-stale-nb2',
        kind: 'status',
        text: 'running',
        ts: Date.now(),
      });
      assert.equal(lateKeepaliveDelivered, 0, 'late running keepalive for idle actor must deliver 0 SSE frames');

      // Publish a sentinel real live frame for the running actor so we know the stream flushed everything before it
      const sentinelDelivered = publishLiveEvent(gw.store, {
        actorId: 'actor-running-nb2',
        turnId: 'turn-live-nb2',
        kind: 'thinking',
        text: 'sentinel real live event',
        ts: Date.now() + 1,
      });
      assert.ok(sentinelDelivered >= 1, 'real live event for running actor must be delivered');

      const collected = await sse.waitFor(
        (list) =>
          list.some((f) => f.event === 'live' && f.data.actorId === 'actor-running-nb2') &&
          list.some((f) => f.event === 'sync' && f.data.entityId === 'actor-running-nb2'),
      );

      // Verify zero canary frames and zero idle keepalive frames were broadcast on SSE
      assert.equal(
        collected.some((f) => f.rawData.includes(RELEASE_CANARY_ACTOR_ID)),
        false,
        `__leaf_release_canary__ must never appear on /api/sync/stream (got ${JSON.stringify(collected)})`,
      );
      assert.equal(
        collected.filter((f) => f.event === 'live' && f.data.actorId === 'actor-idle-nb2').length,
        0,
        'idle actor late running keepalive must broadcast 0 live SSE frames to connected subscribers',
      );

      // Verify /api/bootstrap omits canary completely
      const bootRes = await fetchJson(`${baseUrl}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      assert.equal(
        bootRes.raw.includes(RELEASE_CANARY_ACTOR_ID),
        false,
        '/api/bootstrap must not contain __leaf_release_canary__',
      );
      assert.equal(
        bootRes.raw.includes('canary handshake'),
        false,
        '/api/bootstrap recentMessages must not contain canary messages',
      );

      // Verify /api/sync omits canary completely
      const syncRes = await fetchJson(`${baseUrl}/api/sync?since=${startSeq}`);
      assert.equal(syncRes.status, 200);
      assert.equal(
        syncRes.raw.includes(RELEASE_CANARY_ACTOR_ID),
        false,
        '/api/sync must not contain __leaf_release_canary__',
      );
      assert.equal(
        syncRes.raw.includes('canary handshake'),
        false,
        '/api/sync must not contain canary messages',
      );

      // Verify /api/feed omits canary completely
      const feedRes = await fetchJson(`${baseUrl}/api/feed`);
      assert.equal(feedRes.status, 200);
      assert.equal(
        feedRes.raw.includes(RELEASE_CANARY_ACTOR_ID),
        false,
        '/api/feed must not contain __leaf_release_canary__',
      );
      assert.equal(
        feedRes.raw.includes('canary handshake'),
        false,
        '/api/feed must not contain canary messages',
      );
    } finally {
      sse.close();
    }
  });

  it('R58-2: PUT /api/settings clears incompatible worker and project models when switching projectRuntime', async () => {
    // 1. Seed codex-cli with codex worker/project models
    const seed = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'codex-cli',
          projectRuntime: 'codex-cli',
          'model.project': 'gpt-5.3-codex',
          worker: 'gpt-5.3-codex',
        },
      }),
    });
    assert.equal(seed.status, 200);
    assert.equal((seed.body.settings as Record<string, unknown>).worker, 'gpt-5.3-codex');

    // 2. Switch projectRuntime to claude-cli WITHOUT clearing worker/model.project (partial patch)
    const toClaude = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { projectRuntime: 'claude-cli' } }),
    });
    assert.equal(toClaude.status, 200);
    const sClaude = toClaude.body.settings as Record<string, unknown>;
    assert.equal(sClaude.projectRuntime, 'claude-cli');
    assert.equal(sClaude.worker, undefined, 'stale codex worker model must be cleared on projectRuntime switch');
    assert.equal(sClaude['model.project'], undefined, 'stale codex project model must be cleared on projectRuntime switch');

    // 3. Even if an older client echoes stale worker/model.project alongside the new runtime, server clears them
    const staleEcho = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          projectRuntime: 'claude-cli',
          worker: 'gpt-5.3-codex',
          'model.project': 'gpt-5.3-codex',
        },
      }),
    });
    assert.equal(staleEcho.status, 200);
    const sEcho = staleEcho.body.settings as Record<string, unknown>;
    assert.equal(sEcho.worker, undefined, 'cross-family bare worker model must not persist under claude-cli');
    assert.equal(sEcho['model.project'], undefined);

    // 4. Compatible worker under claude-cli is accepted, then cleared when switching to api/openai
    const setSonnet = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { projectRuntime: 'claude-cli', worker: 'sonnet' } }),
    });
    assert.equal(setSonnet.status, 200);
    assert.equal((setSonnet.body.settings as Record<string, unknown>).worker, 'sonnet');

    const toApi = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { projectRuntime: 'api', worker: 'sonnet' } }),
    });
    assert.equal(toApi.status, 200);
    assert.equal((toApi.body.settings as Record<string, unknown>).worker, undefined, 'CLI alias sonnet must be cleared when switching to api');
  });

  it('R74 #2: rejects explicit cross-vendor bare API model with 400 MODEL_PROVIDER_MISMATCH instead of silent wipe, while accepting explicit activeProviderKind switch', async () => {
    // Configure both openai (active) and anthropic (secondary) via /api/settings/provider-keys
    const addOpenAi = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'openai', apiKey: 'sk-openai-r74-1234', setAsRuntime: true, model: 'gpt-4.1' }),
    });
    assert.equal(addOpenAi.status, 200);
    const addAnthropic = await fetchJson(`${baseUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'anthropic', apiKey: 'sk-ant-' + 'r74-5678', setAsRuntime: false }),
    });
    assert.equal(addAnthropic.status, 200);

    // Explicit cross-vendor bare model without changing activeProviderKind MUST fail closed (400), never silently wipe
    const mismatch = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'api',
          projectRuntime: 'api',
          'model.root': 'claude-sonnet-4-6',
        },
      }),
    });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.code, 'MODEL_PROVIDER_MISMATCH');

    // Passing activeProviderKind: 'anthropic' alongside claude-sonnet-4-6 succeeds and persists the model
    const switched = await fetchJson(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'api',
          projectRuntime: 'api',
          activeProviderKind: 'anthropic',
          providerKind: 'anthropic',
          'model.root': 'claude-sonnet-4-6',
        },
      }),
    });
    assert.equal(switched.status, 200);
    const sSwitched = switched.body.settings as Record<string, unknown>;
    assert.equal(sSwitched.activeProviderKind, 'anthropic');
    assert.equal(sSwitched['model.root'], 'claude-sonnet-4-6');
  });
});

describe('Wave D3-2 P2-1: Gateway devin runtime-mode tables & node routing', () => {
  it('PATCH /api/settings accepts runtimeMode="devin" (and aliases) and applies actor model prefix cleanly', async () => {
    assert.equal(applyRuntimeModeToActorModel('gpt-6.3-astra', 'devin'), 'devin/gpt-6.3-astra');
    assert.equal(applyRuntimeModeToActorModel('agy-cli/gpt-6.3-astra', 'devin-cli'), 'devin/gpt-6.3-astra');
    assert.equal(applyRuntimeModeToActorModel('devin-acp/gpt-6.3-astra-max', 'devin'), 'devin/gpt-6.3-astra-max');
    assert.equal(applyRuntimeModeToActorModel('devin/gpt-6.3-astra-max', 'oar-devin'), 'oar-devin/gpt-6.3-astra-max');
    assert.equal(applyRuntimeModeToActorModel('oar-devin/gpt-6.3-astra', 'api'), 'gpt-6.3-astra');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d32-gw-settings-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const uploadsDir = path.join(tmp, 'uploads');
    const settingsPath = path.join(tmp, 'settings.json');
    const socketPath = path.join(tmp, 'kernel.sock');
    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      uploadsDir,
      settingsPath,
      socketPath,
      availableModels: ['gpt-6.3-astra', 'gpt-6.3-astra-max'],
      defaultModel: 'gpt-6.3-astra',
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: tmp },
      buildId: 'test-i3716-d32',
    });
    try {
      const baseUrl = gw.address().url;
      for (const runtimeMode of ['devin', 'devin-cli', 'devin-acp', 'oar-devin']) {
        const res = await fetch(`${baseUrl}/api/settings`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runtimeMode, rootRuntime: runtimeMode }),
        });
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(res.status, 200, `PUT /api/settings rejected runtimeMode=${runtimeMode}: ${JSON.stringify(body)}`);
      }
      const getRes = await fetch(`${baseUrl}/api/settings`);
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as { settings?: Record<string, unknown> };
      assert.equal(getBody.settings?.runtimeMode, 'oar-devin');
      assert.equal(getBody.settings?.rootRuntime, 'oar-devin');
    } finally {
      await gw.close();
      await kernel.close();
      kernelDb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('node-turn-routing resolves devin / devin-cli / devin-acp / oar-devin cross-aliases across nodes', () => {
    for (const model of [
      'devin/gpt-6.3-astra',
      'devin-cli/gpt-6.3-astra-max',
      'devin-acp/gpt-6.3-astra',
      'oar-devin/gpt-6.3-astra',
      'delegate:devin/gpt-6.3-astra-max',
    ]) {
      const resolved = resolveCandidateAgentTypes(model);
      assert.equal(resolved.explicit, true, `expected explicit match for ${model}`);
      for (const alias of ['devin', 'devin-cli', 'devin-acp', 'oar-devin']) {
        assert.ok(
          resolved.candidates.includes(alias),
          `expected candidates for ${model} to include ${alias}, got ${resolved.candidates.join(', ')}`,
        );
      }
    }

    // Cross-alias node placement: actor asks for `devin-acp/gpt-6.3-astra`, node advertises `devin`
    const candidate = { actorId: 'worker-devin-1', kind: 'worker', model: 'devin-acp/gpt-6.3-astra' };
    const plan = resolveActorRoutingPlan(candidate, {});
    const nodeWithDevin = makeNode('node-devin', [
      { agentType: 'devin', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
    ]);
    const nodeWithCodex = makeNode('node-codex', [
      { agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' },
    ]);
    const nodes = [nodeWithCodex, nodeWithDevin];
    const remaining = buildRemainingConcurrencyMap(nodes, [], 0, 0);
    const placement = selectNodePlacement(candidate, plan, nodes, remaining, new Map(), new Map(), 10_000);
    assert.ok(placement, 'expected node-devin to match devin-acp actor');
    assert.equal(placement.node.nodeId, 'node-devin');
  });
});

describe('Track A: Gateway verify-provider Proxy, Real Suggested Workspace & Loopback Host DNS Rebinding Guard', () => {
  let tmpDir: string;
  let fakeHome: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let kc: KernelClient;
  let gw: GatewayServer;
  let gwBaseUrl: string;
  let gwPort: number;
  let providerMockServer: http.Server;
  let providerMockBase: string;
  const capturedProviderReqs: Array<{ path: string; headers: http.IncomingHttpHeaders }> = [];

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i3727-track-a-'));
    fakeHome = path.join(tmpDir, 'fake-home');
    fs.mkdirSync(fakeHome, { recursive: true });

    // Real local HTTP server with ZERO CORS headers simulating OpenAI / Anthropic / Gemini / Ollama / LM Studio
    providerMockServer = http.createServer((req, res) => {
      capturedProviderReqs.push({ path: req.url ?? '/', headers: req.headers });
      if (req.url === '/no-cors/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-openai-1' }, { id: 'mock-openai-2' }] }));
        return;
      }
      if (req.url === '/anthropic/v1/models') {
        if (req.headers['x-api-key'] !== 'sk-ant-' + 'valid-9999' || !req.headers['anthropic-version']) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'invalid x-api-key' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }] }));
        return;
      }
      if (req.url === '/gemini/v1beta/models') {
        if (req.headers['x-goog-api-key'] !== 'AI' + 'za-secret-gemini-1234') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'forbidden' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-2.5-pro' }] }));
        return;
      }
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:14b' }] }));
        return;
      }
      if (req.url === '/ollama-fallback/v1/models') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url === '/lmstudio/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-r1-distill' }] }));
        return;
      }
      if (req.url === '/redirect/models') {
        res.writeHead(302, { Location: 'https://attacker.example/steal' });
        res.end();
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => providerMockServer.listen(0, '127.0.0.1', resolve));
    const mockPort = (providerMockServer.address() as { port: number }).port;
    providerMockBase = `http://127.0.0.1:${mockPort}`;

    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'state.db');
    const socketPath = path.join(dataDir, 'kernel.sock');
    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, { socketPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();
    kc = new KernelClient(socketPath);
    await kc.connect();
    await kc.request({
      op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'Leaf', status: 'idle', workDir: fakeHome },
    });

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir: path.join(dataDir, 'traces'),
      uploadsDir: path.join(dataDir, 'uploads'),
      settingsPath: path.join(dataDir, 'settings.json'),
      providerKeysPath: path.join(dataDir, 'provider-keys.json'),
      socketPath,
      buildId: '0.1.1+8252b3d5',
      env: { HOME: fakeHome, LEAF_LAUNCH_CWD: fakeHome, LEAF_DATA_DIR: dataDir, OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: '' },
    });
    gwBaseUrl = gw.address().url;
    gwPort = gw.address().port;
  });

  after(async () => {
    await gw.close();
    await kc.close();
    await kernel.close();
    kernelDb.close();
    await new Promise<void>((resolve) => providerMockServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const [route, theme] of [['settings', 'dark'], ['provider-keys', 'light']] as const) {
    it(`failed ${route} sync preserves a concurrent successful theme save`, async (t) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      assert.ok(gw.bridge.patchActor);
      t.mock.method(gw.bridge as Required<Pick<typeof gw.bridge, 'patchActor'>>, 'patchActor', async () => {
        entered.resolve();
        await release.promise;
        throw new Error('injected sync failure');
      });
      const url = gwBaseUrl + '/api/settings';
      const save = (settings: Record<string, string>) => fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings }),
      });
      const pending = route === 'settings'
        ? save({ rootRuntime: 'claude-cli', 'model.root': 'claude-sonnet-4-5' })
        : fetch(gwBaseUrl + '/api/settings/provider-keys', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ provider: 'openai', model: 'gpt-4o', apiKey: 'sk-test-failure' }),
          });
      try {
        await Promise.race([entered.promise, pending.then(() => assert.fail('expected actor sync'))]);
        assert.equal((await save({ theme })).status, 200);
      } finally {
        release.resolve();
      }
      assert.equal((await pending).status, 502);
      const file = path.join(tmpDir, 'data', 'settings.json');
      const current = await (await fetch(url)).json() as { settings: Record<string, unknown> };
      assert.equal(current.settings.theme, theme);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme });
      assert.deepEqual(new RuntimeSettingsStore(file).readAll(), { theme });
    });
  }

  it('Browser P0-2: GET /api/onboarding/status returns real suggestedWorkspaceDir (<HOME>/LeafAgent), workspaceExists, appVersion, and buildCommit', async () => {
    const res1 = await fetch(`${gwBaseUrl}/api/onboarding/status`);
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as Record<string, unknown>;
    assert.equal(body1.ok, true);
    assert.equal(body1.dataDir, path.join(tmpDir, 'data'));
    assert.equal(body1.suggestedWorkspaceDir, path.join(fakeHome, 'LeafAgent'));
    assert.notEqual(body1.suggestedWorkspaceDir, '/home/owner/workspace');
    assert.equal(body1.workspaceExists, false);
    assert.equal(body1.appVersion, '0.1.1');
    assert.equal(body1.buildCommit, '8252b3d5');

    const workspaceDir = path.join(fakeHome, 'LeafAgent');
    const verify = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerKind: 'openai', baseUrl: `${providerMockBase}/no-cors/v1`, workspaceDir }),
    });
    assert.equal((await verify.json() as { ok: boolean }).ok, true);
    assert.equal(fs.existsSync(workspaceDir), false);
    const save = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootRuntime: 'claude-cli', onboardingCompleted: true, workspaceDir }),
    });
    assert.equal(save.status, 200, await save.clone().text());
    assert.ok(fs.statSync(workspaceDir).isDirectory());
    const res2 = await fetch(`${gwBaseUrl}/api/onboarding/status`);
    const body2 = (await res2.json()) as Record<string, unknown>;
    assert.equal(body2.workspaceExists, true);
  });

  it('Browser P0-1: POST /api/onboarding/verify-provider proxies OpenAI, Anthropic, Gemini, Ollama, and LM Studio server-side without CORS and never leaks raw API keys', async () => {
    const existingWs = path.join(fakeHome, 'LeafAgent');
    fs.mkdirSync(existingWs, { recursive: true });

    // 1. OpenAI-compatible no-CORS local endpoint
    const rOpenAi = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerKind: 'openai',
        baseUrl: `${providerMockBase}/no-cors/v1`,
        workspaceDir: existingWs,
      }),
    });
    assert.equal(rOpenAi.status, 200);
    const bOpenAi = (await rOpenAi.json()) as Record<string, unknown>;
    assert.equal(bOpenAi.ok, true);
    assert.equal(bOpenAi.gatewayOk, true);
    assert.equal(bOpenAi.providerOk, true);
    assert.equal(bOpenAi.statusCode, 200);
    assert.equal(bOpenAi.workspaceExists, true);
    assert.deepEqual(bOpenAi.models, ['mock-openai-1', 'mock-openai-2']);
    assert.equal(bOpenAi.endpointChecked, `${providerMockBase}/no-cors/v1/models`);
    assert.equal(typeof bOpenAi.latencyMs, 'number');
    assert.match(String(bOpenAi.detail), /成功连通/);

    // 2. Anthropic with x-api-key + anthropic-version (never echoes key)
    const anthKey = 'sk-ant-' + 'valid-9999';
    const rAnth = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerKind: 'anthropic',
        baseUrl: `${providerMockBase}/anthropic`,
        apiKey: anthKey,
      }),
    });
    const rawAnth = await rAnth.text();
    assert.equal(rAnth.status, 200);
    assert.equal(rawAnth.includes(anthKey), false, 'raw API key must NEVER appear in response');
    const bAnth = JSON.parse(rawAnth) as Record<string, unknown>;
    assert.equal(bAnth.ok, true);
    assert.deepEqual(bAnth.models, ['claude-sonnet-4-5']);

    // 2b. Anthropic invalid key -> 401 with Chinese detail, no key echo
    const badKey = 'sk-ant-' + 'invalid-secret-7777';
    const rAnthBad = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerKind: 'anthropic',
        baseUrl: `${providerMockBase}/anthropic`,
        apiKey: badKey,
      }),
    });
    const rawAnthBad = await rAnthBad.text();
    assert.equal(rawAnthBad.includes(badKey), false);
    const bAnthBad = JSON.parse(rawAnthBad) as Record<string, unknown>;
    assert.equal(bAnthBad.ok, false);
    assert.equal(bAnthBad.providerOk, false);
    assert.equal(bAnthBad.statusCode, 401);
    assert.match(String(bAnthBad.detail), /鉴权失败/);

    // 3. Gemini with x-goog-api-key and `models/` prefix normalization
    const geminiKey = 'AI' + 'za-secret-gemini-1234';
    const rGemini = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerKind: 'gemini',
        baseUrl: `${providerMockBase}/gemini`,
        apiKey: geminiKey,
      }),
    });
    const rawGemini = await rGemini.text();
    assert.equal(rawGemini.includes(geminiKey), false);
    const bGemini = JSON.parse(rawGemini) as Record<string, unknown>;
    assert.equal(bGemini.ok, true);
    assert.deepEqual(bGemini.models, ['gemini-2.5-flash', 'gemini-2.5-pro']);

    // 4. Ollama fallback from /v1/models (404) -> /api/tags (200)
    const rOllama = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerKind: 'ollama',
        baseUrl: `${providerMockBase}/ollama-fallback/v1`,
      }),
    });
    const bOllama = (await rOllama.json()) as Record<string, unknown>;
    assert.equal(bOllama.ok, true);
    assert.deepEqual(bOllama.models, ['qwen2.5-coder:14b']);

    // 5. LM Studio /v1/models
    const rLm = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerKind: 'lmstudio',
        baseUrl: `${providerMockBase}/lmstudio`,
      }),
    });
    const bLm = (await rLm.json()) as Record<string, unknown>;
    assert.equal(bLm.ok, true);
    assert.deepEqual(bLm.models, ['deepseek-r1-distill']);

    // 6. Redirect blocked (no credential leakage)
    const rRedir = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerKind: 'custom',
        baseUrl: `${providerMockBase}/redirect`,
        apiKey: 'sk-must-not-redirect',
      }),
    });
    const bRedir = (await rRedir.json()) as Record<string, unknown>;
    assert.equal(bRedir.ok, false);
    assert.equal(bRedir.statusCode, 302);
    assert.match(String(bRedir.detail), /重定向/);

    // 7. Invalid scheme & SSRF cloud metadata blocked with 400
    const rBadUrl = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'file:///etc/passwd' }),
    });
    assert.equal(rBadUrl.status, 400);

    const rSsrf = await fetch(`${gwBaseUrl}/api/onboarding/verify-provider`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'http://169.254.169.254/latest' }),
    });
    assert.equal(rSsrf.status, 400);
    const bSsrf = (await rSsrf.json()) as Record<string, unknown>;
    assert.equal(bSsrf.ok, false);
    assert.match(String(bSsrf.detail), /SSRF/);
  });

  it('Opus P1-10: local no-auth Gateway rejects non-loopback Host headers (DNS rebinding) while allowing 127.0.0.1, localhost, and [::1]', async () => {
    // Pure helper checks
    assert.equal(isAllowedLoopbackHostHeader('127.0.0.1:17820'), true);
    assert.equal(isAllowedLoopbackHostHeader('127.0.0.1'), true);
    assert.equal(isAllowedLoopbackHostHeader('localhost:17820'), true);
    assert.equal(isAllowedLoopbackHostHeader('LOCALHOST:3140'), true);
    assert.equal(isAllowedLoopbackHostHeader('[::1]:17820'), true);
    assert.equal(isAllowedLoopbackHostHeader('[::1]'), true);
    assert.equal(isAllowedLoopbackHostHeader('evil.com:17820'), false);
    assert.equal(isAllowedLoopbackHostHeader('localhost.evil.com:17820'), false);
    assert.equal(isAllowedLoopbackHostHeader('127.0.0.1.evil.com:17820'), false);
    assert.equal(isAllowedLoopbackHostHeader('192.168.1.5:17820'), false);
    assert.equal(isAllowedLoopbackHostHeader('127.0.0.2:17820'), false);
    assert.equal(isAllowedLoopbackHostHeader(''), false);

    // Real TCP requests against live local no-auth Gateway
    const ok127 = await sendRawHttpRequest(
      gwPort,
      `GET /api/onboarding/status HTTP/1.1\r\nHost: 127.0.0.1:${gwPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(ok127.status, 200);

    const okLocalhost = await sendRawHttpRequest(
      gwPort,
      `GET /api/onboarding/status HTTP/1.1\r\nHost: localhost:${gwPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(okLocalhost.status, 200);

    const okIpv6 = await sendRawHttpRequest(
      gwPort,
      `GET /api/onboarding/status HTTP/1.1\r\nHost: [::1]:${gwPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(okIpv6.status, 200);

    // DNS rebinding attack: Host AND Origin both match evil.com:<port> -> MUST be rejected 403!
    const evilGet = await sendRawHttpRequest(
      gwPort,
      `GET /api/onboarding/status HTTP/1.1\r\nHost: evil.com:${gwPort}\r\nOrigin: http://evil.com:${gwPort}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(evilGet.status, 403);
    assert.match(evilGet.body, /FORBIDDEN_HOST/);

    const evilPost = await sendRawHttpRequest(
      gwPort,
      `POST /api/say HTTP/1.1\r\nHost: rebind.attacker.example:${gwPort}\r\nOrigin: http://rebind.attacker.example:${gwPort}\r\nContent-Type: application/json\r\nContent-Length: 17\r\nConnection: close\r\n\r\n{"text":"pwned!"}`,
    );
    assert.equal(evilPost.status, 403);
    assert.match(evilPost.body, /FORBIDDEN_HOST/);
  });

  it('Astra P0-01: workspaceDir updates sync root actor workDir without onboardingCompleted, auto-create missing dirs, reject regular files, and surface patchActor errors', async () => {
    const dirA = path.join(tmpDir, 'ws-a');
    const dirB = path.join(tmpDir, 'ws-b-existing');
    const dirC = path.join(tmpDir, 'ws-c-missing', 'nested');
    const regularFile = path.join(tmpDir, 'not-a-dir.txt');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(regularFile, 'hello', 'utf8');

    // Seed root actor in dirA
    const seedRes = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { workspaceDir: dirA } }),
    });
    assert.equal(seedRes.status, 200);
    assert.equal(gw.store.getAgent('root')?.work_dir, fs.realpathSync(dirA));

    // 1. Settings-shaped patch (NO onboardingCompleted!) moving A -> existing B updates root actor work_dir
    const moveRes = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { workspaceDir: dirB } }),
    });
    assert.equal(moveRes.status, 200);
    assert.equal(gw.store.getAgent('root')?.work_dir, fs.realpathSync(dirB));

    // 2. Missing directory C is auto-created and synced to root actor
    assert.equal(fs.existsSync(dirC), false);
    const createRes = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { workspaceDir: dirC } }),
    });
    assert.equal(createRes.status, 200);
    assert.equal(fs.statSync(dirC).isDirectory(), true);
    assert.equal(gw.store.getAgent('root')?.work_dir, fs.realpathSync(dirC));

    // 3. Regular file is rejected with 400 INVALID_WORKSPACE_DIR and root actor remains in C
    const fileRes = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { workspaceDir: regularFile } }),
    });
    assert.equal(fileRes.status, 400);
    assert.equal(gw.store.getAgent('root')?.work_dir, fs.realpathSync(dirC));

    // 4. Direct syncActorsForRuntimeSettings MUST NOT swallow patchActor failures
    const failSyncCtx = createTestRouteContext({
      store: gw.store,
      dbPath: path.join(tmpDir, 'data', 'state.db'),
      tracesDir: path.join(tmpDir, 'data', 'traces'),
      bridgeOverrides: {
        patchActor: async () => {
          throw new Error('kernel write failed');
        },
      },
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), HOME: fakeHome, LEAF_DATA_DIR: path.join(tmpDir, 'data') },
    });
    await assert.rejects(
      () => syncActorsForRuntimeSettings(failSyncCtx, { workspaceDir: dirB }),
      (err: unknown) => err instanceof Error && /kernel write failed/.test(err.message),
    );
  });

  it('Astra P1-04: saving a provider key with setAsRuntime=false does NOT mark onboardingCompleted or bootstrap.onboardingDone true', async () => {
    const freshTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-astra-p104-'));
    const freshDb = openKernelDb(path.join(freshTmp, 'state.sqlite'));
    const freshKernel = new KernelServer(freshDb, {
      socketPath: path.join(freshTmp, 'kernel.sock'),
      tracesDir: path.join(freshTmp, 'traces'),
      env: { HOME: freshTmp },
    });
    await freshKernel.start();
    const freshGw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: path.join(freshTmp, 'state.sqlite'),
      tracesDir: path.join(freshTmp, 'traces'),
      uploadsDir: path.join(freshTmp, 'uploads'),
      settingsPath: path.join(freshTmp, 'settings.json'),
      providerKeysPath: path.join(freshTmp, 'provider-keys.json'),
      socketPath: path.join(freshTmp, 'kernel.sock'),
      env: { HOME: freshTmp },
    });
    try {
      const url = freshGw.address().url;
      // Save key with setAsRuntime: false (simulating Step 1 of split save before settings PUT fails)
      const saveRes = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          apiKey: 'sk-proj-' + 'staged-only-key-1234',
          setAsRuntime: false,
        }),
      });
      assert.equal(saveRes.status, 200);

      const stRes = await fetch(`${url}/api/onboarding/status`);
      const stBody = (await stRes.json()) as Record<string, unknown>;
      assert.equal(stBody.onboardingCompleted, false, 'GET /api/onboarding/status must remain incomplete');

      const bootRes = await fetch(`${url}/api/bootstrap`);
      const bootBody = (await bootRes.json()) as Record<string, unknown>;
      assert.equal(bootBody.onboardingDone, false, 'GET /api/bootstrap onboardingDone must match status predicate');
    } finally {
      await freshGw.close();
      await freshKernel.close();
      freshDb.close();
      fs.rmSync(freshTmp, { recursive: true, force: true });
    }
  });

  it('Astra P1-09 & P1-12: Gemini OpenAI-compat URL never double-appends /v1beta, and non-JSON HTML 200 or empty local catalogs fail closed', async () => {
    const geminiCompatBase = 'https://generativelanguage.googleapis.com/v1beta/openai';
    const seenUrls: string[] = [];
    const seenHeaders: Array<Record<string, string>> = [];
    const stubFetch = (async (input: string | URL, init?: RequestInit) => {
      const u = String(input);
      seenUrls.push(u);
      seenHeaders.push((init?.headers as Record<string, string>) ?? {});
      if (u === `${geminiCompatBase}/models`) {
        return Response.json({ data: [{ id: 'gemini-2.5-flash' }] });
      }
      if (u === 'https://generativelanguage.googleapis.com/v1beta/models') {
        return Response.json({ models: [{ name: 'models/gemini-2.5-pro' }] });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    // 1. Both providerKind='openai' and providerKind='gemini' with /v1beta/openai hit /v1beta/openai/models + Bearer
    for (const kind of ['openai', 'gemini'] as const) {
      const res = await verifyProviderConnectivity({
        providerKind: kind,
        baseUrl: geminiCompatBase,
        apiKey: 'AI' + 'za-test-key',
        fetchImpl: stubFetch,
      });
      assert.equal(res.httpStatus, 200);
      assert.equal(res.payload.ok, true);
      assert.equal(res.payload.endpointChecked, `${geminiCompatBase}/models`);
      assert.equal(seenHeaders.at(-1)?.authorization, 'Bearer AI' + 'za-test-key');
    }

    // 2. Native Gemini /v1beta hits /v1beta/models (never /v1beta/v1beta/models) + x-goog-api-key
    const nativeGem = await verifyProviderConnectivity({
      providerKind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AI' + 'za-native-key',
      fetchImpl: stubFetch,
    });
    assert.equal(nativeGem.payload.ok, true);
    assert.equal(nativeGem.payload.endpointChecked, 'https://generativelanguage.googleapis.com/v1beta/models');
    assert.equal(seenHeaders.at(-1)?.['x-goog-api-key'], 'AI' + 'za-native-key');

    // 3. P1-12: HTTP 200 HTML maintenance page MUST fail closed
    const htmlRes = await verifyProviderConnectivity({
      providerKind: 'custom',
      baseUrl: 'https://example.test/v1',
      fetchImpl: (async () => new Response('<html><body>Maintenance</body></html>', { status: 200 })) as typeof fetch,
    });
    assert.equal(htmlRes.payload.ok, false);
    assert.equal(htmlRes.payload.providerOk, false);
    assert.match(htmlRes.payload.detail, /JSON/);

    // 4. P1-12: Empty local Ollama/LM Studio catalog MUST fail closed
    const emptyLm = await verifyProviderConnectivity({
      providerKind: 'lmstudio',
      baseUrl: 'http://127.0.0.1:1234',
      fetchImpl: (async () => Response.json({ data: [] })) as typeof fetch,
    });
    assert.equal(emptyLm.payload.ok, false);
    assert.equal(emptyLm.payload.providerOk, false);
    assert.match(emptyLm.payload.detail, /未检测到已加载的可用模型/);
  });

  it('maps undici network failures without exposing fetch errors', async () => {
    for (const [code, expected] of [
      ['ECONNREFUSED', '目标端口拒绝连接'],
      ['ENOTFOUND', '域名无法解析'],
      ['EAI_AGAIN', '域名无法解析'],
      ['CERT_HAS_EXPIRED', '证书校验失败'],
      ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', '证书校验失败'],
      ['DEPTH_ZERO_SELF_SIGNED_CERT', '证书校验失败'],
      ['ETIMEDOUT', '超时'],
      ['UND_ERR_CONNECT_TIMEOUT', '超时'],
      ['AbortError', '超时'],
      ['', '请确认本地或远程服务正在运行且地址可达'],
    ] as const) {
      const failure = code === 'AbortError' ? new DOMException('aborted', code) : new TypeError('fetch failed', { cause: { code } });
      const result = await verifyProviderConnectivity({
        providerKind: 'custom',
        baseUrl: 'http://127.0.0.1:8000/v1',
        fetchImpl: async () => { throw failure; },
      });
      assert.equal(result.payload.ok, false);
      assert.match(result.payload.detail, new RegExp(expected));
      assert.doesNotMatch(result.payload.detail, /fetch failed/i);
    }
  });

  it('Astra P1-10 & P2-02: switching primary CLI with clearDefaultModel clears stale actor model override, and retired IDs are stripped from persisted desktop.imports', async () => {
    // Seed root actor with claude-cli/claude-sonnet-4-5
    const setClaude = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          'desktop.imports': { codingCliIds: ['cli-claude-code', 'cli-antigravity'] },
          rootRuntime: 'claude-cli',
          projectRuntime: 'claude-cli',
          'model.root': 'claude-sonnet-4-5',
        },
      }),
    });
    assert.equal(setClaude.status, 200);
    assert.equal(gw.store.getAgent('root')?.model, 'claude-cli/claude-sonnet-4-5');

    // Switch to agy-cli with clearDefaultModel: true -> binds the CLI default (NEVER agy-cli/claude-sonnet-4-5)
    const switchAgy = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'agy-cli',
          projectRuntime: 'agy-cli',
          clearDefaultModel: true,
          defaultModel: '',
          'model.root': '',
        },
      }),
    });
    assert.equal(switchAgy.status, 200);
    assert.equal(gw.store.getAgent('root')?.model, 'agy-cli/default');

    // Persist a selection containing both active and retired CLI identifiers.
    const mixedRes = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        onboardingCompleted: true, rootRuntime: 'codex-cli',
        workspaceDir: path.join(fakeHome, 'LeafAgent'),
        'desktop.imports': {
          codingCliIds: ['cli-codex', 'cli-gemini', 'cli-opencli', 'cli-ollama'],
          primaryCodingCliId: 'cli-codex',
          mcpServerIds: [],
          modelRuntimeIds: [],
          gitRepoIds: [],
          browserProfileIds: [],
        },
      }),
    });
    assert.equal(mixedRes.status, 200);
    const settingsRes = await fetch(`${gwBaseUrl}/api/settings`);
    const settingsJson = (await settingsRes.json()) as { settings?: Record<string, unknown> };
    const storedImports = settingsJson.settings?.['desktop.imports'] as {
      codingCliIds?: string[];
      modelRuntimeIds?: string[];
      primaryCodingCliId?: string;
    };
    assert.deepEqual(storedImports.codingCliIds, ['cli-codex']);
    assert.equal(storedImports.primaryCodingCliId, 'cli-codex');
    assert.deepEqual(storedImports.modelRuntimeIds, ['rt-ollama']);
  });

  it('Astra R2 P0-01: compensates successful root actor writes when secondary actor fails and rejects no-op stubs via read-back verification', async () => {
    const dirA = path.join(tmpDir, 'r2-p0-a');
    const dirB = path.join(tmpDir, 'r2-p0-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    // Seed workspace A + claude-cli model + active worker actor via RPC
    await kc.request({
      op: 'actor.upsert',
      actor: {
        id: 'worker-r2',
        kind: 'worker',
        name: 'R2 Worker',
        parentId: 'root',
        status: 'idle',
        model: 'claude-cli/claude-sonnet-4-5',
        workDir: dirA,
      },
    });
    const seed = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          workspaceDir: dirA,
          'desktop.imports': { codingCliIds: ['cli-claude-code', 'cli-antigravity'] },
          rootRuntime: 'claude-cli',
          projectRuntime: 'claude-cli',
          'model.root': 'claude-sonnet-4-5',
        },
      }),
    });
    assert.equal(seed.status, 200);
    assert.equal(gw.store.getAgent('root')?.work_dir, fs.realpathSync(dirA));
    assert.equal(gw.store.getAgent('root')?.model, 'claude-cli/claude-sonnet-4-5');

    // 1. Inject failure ONLY on worker-r2 patch -> root patch succeeds first, then MUST be compensated back to dirA + previous model
    const origPatch = gw.bridge.patchActor!.bind(gw.bridge);
    (gw.bridge as { patchActor: typeof gw.bridge.patchActor }).patchActor = async (actorId, patch) => {
      if (actorId === 'worker-r2') {
        throw new Error('injected worker patch failure');
      }
      return await origPatch(actorId, patch);
    };
    try {
      const failRes = await fetch(`${gwBaseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            workspaceDir: dirB,
            rootRuntime: 'agy-cli',
            projectRuntime: 'agy-cli',
            'runtime.worker-r2': 'agy-cli',
            'model.root': '',
          },
        }),
      });
      assert.equal(failRes.status, 502);
      const failJson = (await failRes.json()) as { code?: string; error?: { code?: string } | string };
      assert.equal(failJson.code ?? (typeof failJson.error === 'object' ? failJson.error?.code : undefined), 'ACTOR_SYNC_FAILED');

      // Settings, live root actor work_dir + model, AND /api/bootstrap MUST all remain at A!
      assert.equal(gw.store.getAgent('root')?.work_dir, fs.realpathSync(dirA));
      assert.equal(gw.store.getAgent('root')?.model, 'claude-cli/claude-sonnet-4-5');
      const settingsAfter = (await (await fetch(`${gwBaseUrl}/api/settings`)).json()) as {
        settings?: Record<string, unknown>;
      };
      assert.equal(settingsAfter.settings?.workspaceDir, fs.realpathSync(dirA));
      const bootstrapAfter = (await (await fetch(`${gwBaseUrl}/api/bootstrap`)).json()) as {
        actors?: Array<{ id?: string; workDir?: string; work_dir?: string }>;
      };
      const bootRoot = bootstrapAfter.actors?.find((a) => a.id === 'root');
      assert.equal(bootRoot?.workDir ?? bootRoot?.work_dir, fs.realpathSync(dirA));
    } finally {
      (gw.bridge as { patchActor: typeof gw.bridge.patchActor }).patchActor = origPatch;
    }

    // 2. No-op stub returning { id, updatedFields: [], seq } without writing MUST fail closed with 502
    (gw.bridge as { patchActor: typeof gw.bridge.patchActor }).patchActor = async (actorId) => ({
      id: actorId,
      updatedFields: [],
      seq: 999,
    });
    try {
      const noopRes = await fetch(`${gwBaseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings: { workspaceDir: dirB } }),
      });
      assert.equal(noopRes.status, 502);
      assert.equal(gw.store.getAgent('root')?.work_dir, fs.realpathSync(dirA));
    } finally {
      (gw.bridge as { patchActor: typeof gw.bridge.patchActor }).patchActor = origPatch;
    }
  });

  it('Astra R2 P1-02: deduplicates duplicate POST /api/say and POST /api/issues/:id/say by clientMutationId without duplicate inbox rows', async () => {
    const cmid = `r2-say-${Date.now()}`;
    const first = await fetch(`${gwBaseUrl}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello once', clientMutationId: cmid }),
    });
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { inboxSeq: number; seq: number };

    const second = await fetch(`${gwBaseUrl}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello once', clientMutationId: cmid }),
    });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { inboxSeq: number; seq: number };
    assert.equal(secondBody.inboxSeq, firstBody.inboxSeq, 'duplicate POST /api/say must reuse same inboxSeq');
    assert.equal(secondBody.seq, firstBody.seq, 'duplicate POST /api/say must return same syncSeq');

    // Also verify issue say deduplication
    const createdIssue = await gw.bridge.createIssue({
      title: 'Dedup test issue',
      body: 'test',
      priority: 2,
      createdBy: 'user',
    });
    const issueCmid = `r2-issue-say-${Date.now()}`;
    const i1 = await fetch(`${gwBaseUrl}/api/issues/${createdIssue.id}/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'reply once', clientMutationId: issueCmid }),
    });
    assert.equal(i1.status, 200);
    const i1Body = (await i1.json()) as { input: { seq: number }; seq: number };

    const i2 = await fetch(`${gwBaseUrl}/api/issues/${createdIssue.id}/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'reply once', clientMutationId: issueCmid }),
    });
    assert.equal(i2.status, 200);
    const i2Body = (await i2.json()) as { input: { seq: number }; seq: number };
    assert.equal(i2Body.input.seq, i1Body.input.seq);
    assert.equal(i2Body.seq, i1Body.seq);
  });

  it('Astra R2 P1-04 / P1-11 / P1-12: staged provider switch keeps live slot untouched on failed PUT, commits atomically on success, blocks keyless remote relay, and rejects empty/mismatched catalogs', async () => {
    const provTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r2-p104-'));
    const provDataDir = path.join(provTmp, 'data');
    fs.mkdirSync(provDataDir, { recursive: true });
    const keysFile = path.join(provDataDir, 'provider-keys.json');
    const validWs = path.join(provTmp, 'valid-ws');
    const badWsFile = path.join(provTmp, 'not-a-dir.txt');
    fs.mkdirSync(validWs, { recursive: true });
    fs.writeFileSync(badWsFile, 'file', 'utf8');

    const pDb = openKernelDb(path.join(provDataDir, 'state.sqlite'));
    const pKernel = new KernelServer(pDb, {
      socketPath: path.join(provDataDir, 'kernel.sock'),
      tracesDir: path.join(provDataDir, 'traces'),
      env: { HOME: provTmp },
    });
    await pKernel.start();
    const pGw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: path.join(provDataDir, 'state.sqlite'),
      tracesDir: path.join(provDataDir, 'traces'),
      uploadsDir: path.join(provDataDir, 'uploads'),
      settingsPath: path.join(provDataDir, 'settings.json'),
      providerKeysPath: keysFile,
      socketPath: path.join(provDataDir, 'kernel.sock'),
      env: { HOME: provTmp, LEAF_DATA_DIR: provDataDir },
    });
    const url = pGw.address().url;
    try {
      // 1. Activate OpenAI provider
      const initOpenAi = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-openai-original-1234',
          model: 'gpt-4o',
          setAsRuntime: true,
          workspaceDir: validWs,
        }),
      });
      assert.equal(initOpenAi.status, 200);

      // 2. Stage Gemini OpenAI-compat preset (`stage: true`), then fail PUT /api/settings with file as workspace
      const stageRes = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          apiKey: 'AI' + 'za-gemini-staged-5678',
          model: 'gemini-2.5-flash',
          setAsRuntime: false,
          stage: true,
        }),
      });
      assert.equal(stageRes.status, 200);
      const stageJson = (await stageRes.json()) as { staged?: boolean; stagingId?: string };
      assert.equal(stageJson.staged, true);
      assert.ok(stageJson.stagingId);

      const badPut = await fetch(`${url}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            workspaceDir: badWsFile,
            rootRuntime: 'api',
            projectRuntime: 'api',
            activeProviderKind: 'openai',
            'model.root': 'gemini-2.5-flash',
            providerKeyStagingId: stageJson.stagingId,
          },
        }),
      });
      assert.equal(badPut.status, 400);

      // Live provider-keys.json MUST still have OpenAI's original baseUrl & key untouched!
      const rawDocAfterFail = JSON.parse(fs.readFileSync(keysFile, 'utf8')) as {
        defaultProvider?: string;
        providers?: { openai?: { baseUrl?: string; slots?: Array<{ apiKey?: string; baseUrl?: string }> } };
      };
      assert.equal(rawDocAfterFail.defaultProvider, 'openai');
      assert.equal(rawDocAfterFail.providers?.openai?.baseUrl, 'https://api.openai.com/v1');
      assert.equal(rawDocAfterFail.providers?.openai?.slots?.[0]?.apiKey, 'sk-openai-original-1234');

      // 3. Valid PUT /api/settings commits staged slot atomically
      const goodPut = await fetch(`${url}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            workspaceDir: validWs,
            rootRuntime: 'api',
            projectRuntime: 'api',
            activeProviderKind: 'openai',
            'model.root': 'gemini-2.5-flash',
            providerKeyStagingId: stageJson.stagingId,
          },
        }),
      });
      assert.equal(goodPut.status, 200);
      const rawDocAfterCommit = JSON.parse(fs.readFileSync(keysFile, 'utf8')) as {
        defaultProvider?: string;
        providers?: { openai?: { baseUrl?: string; slots?: Array<{ apiKey?: string }> } };
        staged?: Record<string, unknown>;
      };
      assert.equal(rawDocAfterCommit.providers?.openai?.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
      assert.equal(rawDocAfterCommit.providers?.openai?.slots?.[0]?.apiKey, 'AI' + 'za-gemini-staged-5678');
      assert.equal(rawDocAfterCommit.staged?.[stageJson.stagingId!], undefined);

      // 4. Keyless remote relay fails closed (400) rather than silently activating prior provider
      const keylessRemote = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.com/v1',
          setAsRuntime: false,
          stage: true,
        }),
      });
      assert.equal(keylessRemote.status, 400);

      // 5. P1-12: verifyProviderConnectivity rejects empty list AND mismatched model while distinguishing reachable:true
      const emptyProbe = await verifyProviderConnectivity({
        providerKind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ object: 'list', data: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
      });
      assert.equal(emptyProbe.payload.ok, false);
      assert.equal(emptyProbe.payload.reachable, true);

      const wrongModelProbe = await verifyProviderConnectivity({
        providerKind: 'custom',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-test',
        model: 'demo',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ data: [{ id: 'other-model-1' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
      });
      assert.equal(wrongModelProbe.payload.ok, false);
      assert.equal(wrongModelProbe.payload.reachable, true);
      assert.match(wrongModelProbe.payload.detail, /demo/);

      // 6. P2-02: Raw PUT /api/settings sanitizes desktop.imports (strips retired IDs & invalid primary)
      const rawImportsPut = await fetch(`${url}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            'desktop.imports': {
              codingCliIds: ['cli-claude', 'cli-gemini', 'cli-cursor', 'cli-opencli'],
              primaryCodingCliId: 'cli-gemini',
              localModelIds: ['rt-ollama'],
            },
          },
        }),
      });
      assert.equal(rawImportsPut.status, 200);
      const settingsAfterRaw = await fetch(`${url}/api/settings`);
      const settingsAfterRawJson = (await settingsAfterRaw.json()) as {
        settings?: { 'desktop.imports'?: { codingCliIds?: string[]; primaryCodingCliId?: string } };
      };
      assert.deepEqual(settingsAfterRawJson.settings?.['desktop.imports']?.codingCliIds, ['cli-claude-code']);
      assert.equal(settingsAfterRawJson.settings?.['desktop.imports']?.primaryCodingCliId, undefined);
    } finally {
      await pGw.close();
      await pKernel.close();
      pDb.close();
      fs.rmSync(provTmp, { recursive: true, force: true });
    }
  });

  it('Astra R3 P1-01 & P2-01: never inherits API keys across origins (OpenAI->Gemini, relay-A->relay-B, relay-A->Ollama) and enforces PROVIDER_NOT_CONFIGURED on clean install', async () => {
    const r3Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r3-p101-'));
    const r3DataDir = path.join(r3Tmp, 'data');
    fs.mkdirSync(r3DataDir, { recursive: true });
    const keysFile = path.join(r3DataDir, 'provider-keys.json');
    const validWs = path.join(r3Tmp, 'ws');
    fs.mkdirSync(validWs, { recursive: true });

    const rDb = openKernelDb(path.join(r3DataDir, 'state.sqlite'));
    const rKernel = new KernelServer(rDb, {
      socketPath: path.join(r3DataDir, 'kernel.sock'),
      tracesDir: path.join(r3DataDir, 'traces'),
      env: { HOME: r3Tmp },
    });
    await rKernel.start();
    const rGw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: path.join(r3DataDir, 'state.sqlite'),
      tracesDir: path.join(r3DataDir, 'traces'),
      uploadsDir: path.join(r3DataDir, 'uploads'),
      settingsPath: path.join(r3DataDir, 'settings.json'),
      providerKeysPath: keysFile,
      socketPath: path.join(r3DataDir, 'kernel.sock'),
      env: { HOME: r3Tmp, LEAF_DATA_DIR: r3DataDir },
    });
    const url = rGw.address().url;
    try {
      // 1. R3-P2-01: Clean install (no provider-keys.json, no env keys) rejects direct PUT /api/settings to API mode
      const unconfiguredPut = await fetch(`${url}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            workspaceDir: validWs,
            rootRuntime: 'api',
            projectRuntime: 'api',
            activeProviderKind: 'openai',
          },
        }),
      });
      assert.equal(unconfiguredPut.status, 400);
      const unconfiguredJson = (await unconfiguredPut.json()) as { code?: string };
      assert.equal(unconfiguredJson.code, 'PROVIDER_NOT_CONFIGURED');

      // 2. Save OpenAI official key, then attempt keyless switch to Gemini OpenAI-compat on shared 'openai' slot -> MUST 400
      const initOpenAi = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-openai-secret-999999',
          model: 'gpt-4o',
          setAsRuntime: true,
          workspaceDir: validWs,
        }),
      });
      assert.equal(initOpenAi.status, 200);

      const keylessGemini = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          model: 'gemini-2.5-flash',
          setAsRuntime: false,
          stage: true,
        }),
      });
      assert.equal(keylessGemini.status, 400);

      // Same-origin model update on OpenAI without re-sending apiKey STILL succeeds and preserves sk-openai-secret-999999
      const sameOriginUpdate = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4.1',
          setAsRuntime: false,
          stage: true,
        }),
      });
      assert.equal(sameOriginUpdate.status, 200);

      // 3. Save remote relay-A on 'custom' slot, then attempt keyless switch to relay-B -> MUST 400
      const initRelayA = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay-a.example.com/v1',
          apiKey: 'sk-relay-a-secret-1111',
          model: 'relay-model',
          setAsRuntime: true,
          workspaceDir: validWs,
        }),
      });
      assert.equal(initRelayA.status, 200);

      const keylessRelayB = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay-b.example.com/v1',
          model: 'relay-model-b',
          setAsRuntime: false,
          stage: true,
        }),
      });
      assert.equal(keylessRelayB.status, 400);

      // 4. Switch remote relay-A -> local loopback Ollama without key: succeeds with 'ollama' placeholder, NEVER copies sk-relay-a-secret-1111
      const localOllamaStage = await fetch(`${url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'llama3.2',
          setAsRuntime: false,
          stage: true,
        }),
      });
      assert.equal(localOllamaStage.status, 200);
      const localOllamaJson = (await localOllamaStage.json()) as { stagingId?: string };
      assert.ok(localOllamaJson.stagingId);

      const commitOllama = await fetch(`${url}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            workspaceDir: validWs,
            rootRuntime: 'api',
            projectRuntime: 'api',
            activeProviderKind: 'ollama',
            'model.root': 'llama3.2',
            providerKeyStagingId: localOllamaJson.stagingId,
          },
        }),
      });
      assert.equal(commitOllama.status, 200);

      const rawDocAfterOllama = JSON.parse(fs.readFileSync(keysFile, 'utf8')) as {
        providers?: { custom?: { baseUrl?: string; slots?: Array<{ apiKey?: string }> } };
      };
      assert.equal(rawDocAfterOllama.providers?.custom?.baseUrl, 'http://127.0.0.1:11434/v1');
      assert.equal(rawDocAfterOllama.providers?.custom?.slots?.[0]?.apiKey, 'ollama');
    } finally {
      await rGw.close();
      await rKernel.close();
      rDb.close();
      fs.rmSync(r3Tmp, { recursive: true, force: true });
    }
  });

  it('switching rootRuntime or projectRuntime clears only the cleared scope model and folds legacy model.project into worker', async () => {
    // Seed claude-cli on root and background/worker runtime
    const seedRes = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          'desktop.imports': { codingCliIds: ['cli-claude-code', 'cli-codex'] },
          rootRuntime: 'claude-cli',
          projectRuntime: 'claude-cli',
          'model.root': 'claude-sonnet-4-5',
          'model.project': 'claude-opus-4-6',
          worker: 'claude-sonnet-4-5',
        },
      }),
    });
    assert.equal(seedRes.status, 200);
    assert.equal(gw.store.getAgent('root')?.model, 'claude-cli/claude-sonnet-4-5');
    const seededJson = (await seedRes.json()) as { settings?: Record<string, unknown> };
    assert.equal(seededJson.settings?.worker, 'claude-sonnet-4-5');
    assert.equal(Object.prototype.hasOwnProperty.call(seededJson.settings ?? {}, 'model.project'), false);

    // 1. Switch ONLY rootRuntime to codex-cli with clearDefaultModel + empty model.root while keeping explicit worker
    const rootSwitch = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'codex-cli',
          projectRuntime: 'claude-cli',
          'model.root': '',
          clearDefaultModel: true,
          worker: 'claude-sonnet-4-5',
        },
      }),
    });
    assert.equal(rootSwitch.status, 200);
    assert.equal(gw.store.getAgent('root')?.model, 'codex-cli/default');
    const afterRootSwitch = (await rootSwitch.json()) as { settings?: Record<string, unknown> };
    assert.equal(afterRootSwitch.settings?.worker, 'claude-sonnet-4-5');

    // 2. Now switch projectRuntime to codex-cli with empty model.project + empty worker while giving root an explicit model
    const projSwitch = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'codex-cli',
          projectRuntime: 'codex-cli',
          'model.root': 'gpt-5',
          'model.project': '',
          worker: '',
        },
      }),
    });
    assert.equal(projSwitch.status, 200);
    assert.equal(gw.store.getAgent('root')?.model, 'codex-cli/gpt-5');
    const afterJson = (await projSwitch.json()) as { settings?: Record<string, unknown> };
    assert.equal(afterJson.settings?.['model.root'], 'gpt-5');
    assert.equal(Object.prototype.hasOwnProperty.call(afterJson.settings ?? {}, 'model.project'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(afterJson.settings ?? {}, 'worker'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(afterJson.settings ?? {}, 'clearDefaultModel'), false);
  });

  it('clearing only model.root with clearDefaultModel preserves unified worker model, eliminates model.project shadowing, and retains dual-clear contracts', async () => {
    const seedRes = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          'desktop.imports': { codingCliIds: ['cli-codex', 'cli-claude-code', 'cli-antigravity'] },
          rootRuntime: 'codex-cli',
          projectRuntime: 'codex-cli',
          'model.root': 'gpt-5.4',
          'model.project': 'gpt-5.3-codex',
          worker: 'o4-mini',
          'model.worker': 'gpt-4.1-mini',
        },
      }),
    });
    assert.equal(seedRes.status, 200);
    assert.equal(gw.store.getAgent('root')?.model, 'codex-cli/gpt-5.4');
    const seeded = (await seedRes.json()) as { settings?: Record<string, unknown> };
    assert.equal(seeded.settings?.worker, 'o4-mini');
    assert.equal(Object.prototype.hasOwnProperty.call(seeded.settings ?? {}, 'model.project'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(seeded.settings ?? {}, 'model.worker'), false);

    // 1. SettingsPage dirty-only patch clearing ONLY model.root (omitting unchanged worker/projectRuntime)
    const clearRootOnly = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          'model.root': '',
          clearDefaultModel: true,
        },
      }),
    });
    assert.equal(clearRootOnly.status, 200);
    const afterRootClear = (await clearRootOnly.json()) as { settings?: Record<string, unknown> };
    assert.equal(gw.store.getAgent('root')?.model, 'codex-cli/default');
    assert.equal(Object.prototype.hasOwnProperty.call(afterRootClear.settings ?? {}, 'model.root'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(afterRootClear.settings ?? {}, 'clearDefaultModel'), false);
    assert.equal(afterRootClear.settings?.worker, 'o4-mini');
    assert.equal(Object.prototype.hasOwnProperty.call(afterRootClear.settings ?? {}, 'model.project'), false);

    // 2. Switching ONLY rootRuntime with clearDefaultModel (omitting projectRuntime and worker) preserves worker model
    const switchRootRuntimeOnly = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'claude-cli',
          'model.root': '',
          clearDefaultModel: true,
        },
      }),
    });
    assert.equal(switchRootRuntimeOnly.status, 200);
    const afterRootRuntimeSwitch = (await switchRootRuntimeOnly.json()) as { settings?: Record<string, unknown> };
    assert.equal(gw.store.getAgent('root')?.model, 'claude-cli/default');
    assert.equal(afterRootRuntimeSwitch.settings?.worker, 'o4-mini');

    // 3. Saving legacy model.project alone updates unified worker instead of being silently shadowed by existing worker
    const legacyProjectWrite = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          'model.project': 'gpt-5.3-codex',
        },
      }),
    });
    assert.equal(legacyProjectWrite.status, 200);
    const afterLegacyWrite = (await legacyProjectWrite.json()) as { settings?: Record<string, unknown> };
    assert.equal(afterLegacyWrite.settings?.worker, 'gpt-5.3-codex');
    assert.equal(Object.prototype.hasOwnProperty.call(afterLegacyWrite.settings ?? {}, 'model.project'), false);

    // 4. Explicit simultaneous clear of root + worker clears both
    const clearAllExplicit = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          'model.root': '',
          clearDefaultModel: true,
          worker: '',
        },
      }),
    });
    assert.equal(clearAllExplicit.status, 200);
    const afterClearAll = (await clearAllExplicit.json()) as { settings?: Record<string, unknown> };
    assert.equal(Object.prototype.hasOwnProperty.call(afterClearAll.settings ?? {}, 'model.root'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(afterClearAll.settings ?? {}, 'model.project'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(afterClearAll.settings ?? {}, 'worker'), false);

    // 5. Dual runtime switch (onboarding/CLI switch targeting projectRuntime + clearDefaultModel without worker) clears stale worker
    const reseed = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'codex-cli',
          projectRuntime: 'codex-cli',
          'model.root': 'gpt-5.4',
          'model.project': 'gpt-5.3-codex',
        },
      }),
    });
    assert.equal(reseed.status, 200);
    const afterReseed = (await reseed.json()) as { settings?: Record<string, unknown> };
    assert.equal(afterReseed.settings?.worker, 'gpt-5.3-codex');

    const dualSwitch = await fetch(`${gwBaseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          rootRuntime: 'agy-cli',
          projectRuntime: 'agy-cli',
          'model.root': '',
          defaultModel: '',
          clearDefaultModel: true,
        },
      }),
    });
    assert.equal(dualSwitch.status, 200);
    const afterDualSwitch = (await dualSwitch.json()) as { settings?: Record<string, unknown> };
    assert.equal(gw.store.getAgent('root')?.model, 'agy-cli/default');
    assert.equal(Object.prototype.hasOwnProperty.call(afterDualSwitch.settings ?? {}, 'model.root'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(afterDualSwitch.settings ?? {}, 'model.project'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(afterDualSwitch.settings ?? {}, 'worker'), false);
  });
});

describe('Gateway /api/monitor/spend 3-way billing separation & dead dream.* settings removal', () => {
  it('cleanly separates API billed, subscription estimated, and local-free models without polluting totalUsd', async () => {
    const dir = makeTmpDir('leaf-i3778-gw-spend-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    const minMs = 60_000;

    kdb.inTransaction(() => {
      const insActor = kdb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, issue_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '/tmp', ?, ?, ?, ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, 'idle', 'agy/gemini-4-neon', -1, 0, null, now);
      insActor.run('worker-api', 'worker', 'API Worker', 'root', 'proj-api', 'idle', 'anthropic/claude-sonnet-4', 5000, 150, null, now);
      insActor.run('worker-sub', 'worker', 'Sub Worker', 'root', 'proj-sub', 'idle', 'agy/gemini-4-neon', -1, 0, null, now);
      insActor.run('worker-local', 'worker', 'Local Ollama Worker', 'root', 'proj-local', 'idle', 'ollama/qwen3:8b', -1, 0, null, now);

      const insMsg = kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, 'assistant', ?, ?, NULL, 100, ?, ?, ?)`,
      );

      // 1. Paid API turn ($1.50 = 150c)
      insMsg.run(
        'm-api-paid', 'worker-api', 't1', 'assistant', 'api paid', 150, now - 5 * minMs,
        JSON.stringify({
          billingMode: 'billed',
          issueId: 'I3778',
          inputTokens: 100_000,
          uncachedInputTokens: 20_000,
          cacheReadTokens: 80_000,
          cacheWriteTokens: 0,
          outputTokens: 5_000,
          usage: { inputTokens: 100_000, uncachedInputTokens: 20_000, cacheReadTokens: 80_000, cacheWriteTokens: 0, outputTokens: 5_000, inputTokensIncludesCache: true },
        }),
      );

      // 2. Sub-cent paid API turn (0c rounded, explicit billingMode='billed') — MUST stay billed, NOT subscription!
      insMsg.run(
        'm-api-subcent', 'worker-api', 't2', 'assistant', 'api micro', 0, now - 6 * minMs,
        JSON.stringify({
          billingMode: 'billed',
          issueId: 'I3778',
          inputTokens: 100,
          uncachedInputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 50,
          usage: { inputTokens: 100, uncachedInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50, inputTokensIncludesCache: true },
        }),
      );

      // 3. Subscription CLI turn (0 billed cents, explicit subscriptionEstimatedCents=42)
      insMsg.run(
        'm-sub-cli', 'worker-sub', 't3', 'assistant', 'sub turn', 0, now - 7 * minMs,
        JSON.stringify({
          runtimeMode: 'agy-cli',
          engine: 'pool:agy',
          billingMode: 'subscription_estimated',
          subscriptionEstimatedCents: 42,
          issueId: 'I3779',
          inputTokens: 80_000,
          cacheReadTokens: 120_000,
          cacheWriteTokens: 0,
          outputTokens: 4_000,
          usage: { inputTokens: 80_000, cacheReadTokens: 120_000, cacheWriteTokens: 0, outputTokens: 4_000, inputTokensIncludesCache: false },
        }),
      );

      // 4. Local-free Ollama turn (explicit billingMode='local_free' & localFree=true)
      insMsg.run(
        'm-local-ollama', 'worker-local', 't4', 'assistant', 'ollama turn', 0, now - 8 * minMs,
        JSON.stringify({
          billingMode: 'local_free',
          localFree: true,
          issueId: 'I3780',
          inputTokens: 50_000,
          uncachedInputTokens: 50_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 3_000,
          usage: { inputTokens: 50_000, uncachedInputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3_000, inputTokensIncludesCache: true },
        }),
      );

      // 5. Local-free LM Studio turn (detected via loopback baseUrl even without explicit localFree flag)
      insMsg.run(
        'm-local-lmstudio', 'worker-local', 't5', 'assistant', 'lmstudio turn', 0, now - 9 * minMs,
        JSON.stringify({
          baseUrl: 'http://127.0.0.1:1234/v1',
          issueId: 'I3780',
          inputTokens: 30_000,
          uncachedInputTokens: 30_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 2_000,
          usage: { inputTokens: 30_000, uncachedInputTokens: 30_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2_000, inputTokensIncludesCache: true },
        }),
      );
    });

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'missing.sock'),
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: dir },
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();
      const res = await fetchJson<Record<string, any>>(`${addr.url}/api/monitor/spend?window=24h`);
      assert.equal(res.status, 200);
      const s = res.body;

      // Real billed total is strictly $1.50 (150c) — zero pollution from subscription ($0.42) or local-free ($0.00)!
      assert.equal(s.totalUsd, 1.5);
      assert.equal(s.billedUsd, 1.5);
      assert.equal(s.billedCostCents, 150);
      assert.equal(s.windowSpentCents, 150);

      // Subscription estimated is cleanly separated
      assert.equal(s.subscriptionEstimatedCents, 42);
      assert.equal(s.subscriptionEstimatedUsd, 0.42);
      assert.equal(s.estimatedEquivalentCents, 192);

      // Local-free turns & tokens are tracked separately with $0 cost and $0 equivalent
      assert.equal(s.localFreeTurnCount, 2);
      assert.equal(s.localFreeInputTokens, 80_000);
      assert.equal(s.localFreeOutputTokens, 5_000);
      assert.equal(s.billingMode, 'mixed');

      // Explicit 3-way billingBreakdown contract
      assert.deepEqual(s.billingBreakdown, {
        apiBilled: { costCents: 150, usd: 1.5, turnCount: 2 },
        subscriptionEstimated: { estimatedCents: 42, estimatedUsd: 0.42, turnCount: 1, inputTokens: 200_000, outputTokens: 4_000 },
        localFree: { costCents: 0, usd: 0, turnCount: 2, inputTokens: 80_000, outputTokens: 5_000 },
      });

      // Per-project separation
      const pApi = s.byProject.find((p: any) => p.id === 'proj-api');
      const pSub = s.byProject.find((p: any) => p.id === 'proj-sub');
      const pLocal = s.byProject.find((p: any) => p.id === 'proj-local');
      assert.equal(pApi?.billingMode, 'billed');
      assert.equal(pApi?.billedCostCents, 150);
      assert.equal(pApi?.subscriptionEstimatedCents, 0);
      assert.equal(pApi?.localFreeTurnCount, 0);

      assert.equal(pSub?.billingMode, 'subscription_estimated');
      assert.equal(pSub?.billedCostCents, 0);
      assert.equal(pSub?.subscriptionEstimatedCents, 42);
      assert.equal(pSub?.localFreeTurnCount, 0);

      assert.equal(pLocal?.billingMode, 'local_free');
      assert.equal(pLocal?.billedCostCents, 0);
      assert.equal(pLocal?.subscriptionEstimatedCents, 0);
      assert.equal(pLocal?.estimatedEquivalentCents, 0);
      assert.equal(pLocal?.localFreeTurnCount, 2);
      assert.equal(pLocal?.localFreeInputTokens, 80_000);
      assert.equal(pLocal?.localFreeOutputTokens, 5_000);

      // Per-issue separation
      const iPaid = s.byIssue.find((i: any) => i.issueId === 'I3778');
      const iSub = s.byIssue.find((i: any) => i.issueId === 'I3779');
      const iLocal = s.byIssue.find((i: any) => i.issueId === 'I3780');
      assert.equal(iPaid?.billingMode, 'billed');
      assert.equal(iSub?.billingMode, 'subscription_estimated');
      assert.equal(iLocal?.billingMode, 'local_free');
      assert.equal(iLocal?.estimatedEquivalentCents, 0);

      // Pure local-free workspace returns top-level billingMode = 'local_free' and $0 totalUsd
      kdb.raw.exec("DELETE FROM messages_meta WHERE id IN ('m-api-paid', 'm-api-subcent', 'm-sub-cli')");
      kdb.raw.prepare("INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', 'worker-local', 'upsert', '{}')").run(now + 1);
      const localOnly = await fetchJson<Record<string, any>>(`${addr.url}/api/monitor/spend?window=24h`);
      assert.equal(localOnly.status, 200);
      assert.equal(localOnly.body.totalUsd, 0);
      assert.equal(localOnly.body.subscriptionEstimatedCents, 0);
      assert.equal(localOnly.body.estimatedEquivalentCents, 0);
      assert.equal(localOnly.body.billingMode, 'local_free');
      assert.equal(localOnly.body.localFreeTurnCount, 2);
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes dead dream.* default keys from GET /api/settings while keeping active default fields intact', async () => {
    const dir = makeTmpDir('leaf-i3778-gw-settings-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'missing.sock'),
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: dir },
      outbound: { log: () => {} },
    });

    try {
      const addr = await gw.start();
      const res = await fetchJson<{
        settings: Record<string, unknown>;
        fields: Array<{ key: string; value: unknown }>;
      }>(`${addr.url}/api/settings`);
      assert.equal(res.status, 200);

      const fieldKeys = new Set(res.body.fields.map((f) => f.key));
      for (const deadKey of [
        'dream.schedule',
        'dream.at',
        'dream.weekday',
        'dream.budgetDollars',
        'dream.dailyDollars',
      ]) {
        assert.equal(fieldKeys.has(deadKey), false, `dead setting key ${deadKey} must NOT appear in fields[]`);
        assert.equal(deadKey in res.body.settings, false, `dead setting key ${deadKey} must NOT appear in settings`);
      }

      // Active defaults stay intact
      for (const activeKey of ['worker', 'projectRuntime', 'rootRuntime', 'maxConcurrent', 'workerEnd']) {
        assert.equal(fieldKeys.has(activeKey), true, `active default key ${activeKey} must still exist`);
      }
    } finally {
      await gw.close();
      store.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

async function captureFirstTurnWireProtocol(dataDir: string): Promise<{
  api: string;
  baseUrl?: string;
  providerKind: string;
}> {
  const resolved = resolveApiProviderConfigFromEnv({
    env: {
      LEAF_DATA_DIR: dataDir,
    },
  });
  assert.ok(resolved, 'expected resolveApiProviderConfigFromEnv to resolve configured provider');

  let capturedApi = '';
  let capturedBaseUrl: string | undefined;

  const fakeRuntime: PiAiRuntime = {
    normalizeContext: (ctx) => ctx,
    loadApi: async (apiName) => {
      capturedApi = apiName;
      return {
        stream: (model) => {
          assert.ok(typeof model.baseUrl === 'string');
          capturedBaseUrl = model.baseUrl;
          const resultMessage = {
            content: [{ type: 'text', text: 'ok' }],
            stopReason: 'stop',
            usage: { input: 1, output: 1 },
          };
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text_delta' as const, delta: 'ok' };
            },
            result: async () => resultMessage,
          };
        },
      };
    },
  };

  assert.equal(resolved.config.kind, 'custom');
  const provider = createModelProvider({
    ...resolved.config,
    piAiRuntime: fakeRuntime,
  });
  await provider.generate({
    system: '', tools: [],
    model: 'test-model',
    messages: [{ role: 'user', content: 'hi' }],
  });

  return {
    api: capturedApi,
    baseUrl: capturedBaseUrl,
    providerKind: resolved.kind,
  };
}

describe('Gateway onboarding does not inherit stale custom apiMode across endpoint changes', () => {
  it('endpointsMatchForApiModeInheritance matches CLI setup semantics strictly', () => {
    assert.equal(
      endpointsMatchForApiModeInheritance('custom', 'https://example.org', 'http://127.0.0.1:1234/v1', false),
      false,
    );
    assert.equal(
      endpointsMatchForApiModeInheritance(
        'custom',
        'https://relay.example.test/responses',
        'https://relay.example.test/v1',
        false,
      ),
      false,
    );
    assert.equal(
      endpointsMatchForApiModeInheritance(
        'custom',
        'https://relay.example.test/responses',
        'https://relay.example.test/responses/',
        false,
      ),
      true,
    );
    assert.equal(
      endpointsMatchForApiModeInheritance('custom', 'https://relay.example.test/responses', undefined, false),
      true,
    );
    assert.equal(
      endpointsMatchForApiModeInheritance('openai', 'https://proxy.example.test/anthropic', undefined, true),
      false,
    );
    assert.equal(
      endpointsMatchForApiModeInheritance('openai', undefined, undefined, true),
      true,
    );
    assert.equal(
      endpointsMatchForApiModeInheritance('custom', 'https://example.org', undefined, true),
      false,
    );
  });

  it('preserves explicit apiMode on same-endpoint updates and clears stale anthropic/responses apiMode across path, origin, loopback, and staged switches', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i3863-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const providerKeysPath = path.join(tmpDir, 'provider-keys.json');
    fs.mkdirSync(tracesDir, { recursive: true });

    const probeRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rawHeaders = new Headers(init?.headers);
      const headers: Record<string, string> = {};
      rawHeaders.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      probeRequests.push({ url, headers });

      if (url === 'http://127.0.0.1:1234/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-coder-7b' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'http://127.0.0.1:1234/api/tags' || url.startsWith('http://127.0.0.1:11434/')) {
        return new Response('not found', { status: 404 });
      }
      return new Response(JSON.stringify({ data: [{ id: 'ok-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', 'gpt-4o', '.', -1, 0, ?)`,
      )
      .run(now);
    const kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();

    const gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(path.dirname(dbPath), 'settings.json'),
      socketPath,
      providerKeysPath,
      fetchImpl,
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: path.dirname(dbPath) },
    });
    const addr = await gateway.start();

    try {
      // 1. Configure remote custom provider with explicit `apiMode: 'anthropic'`
      const initRes = await fetchJson(`${addr.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.test/anthropic',
          apiKey: 'sk-remote-anthropic-11111111',
          apiMode: 'anthropic',
          model: 'claude-3-7-sonnet',
        }),
      });
      assert.equal(initRes.status, 200);
      assert.equal((initRes.body.credential as Record<string, unknown>).apiMode, 'anthropic');

      let stored = JSON.parse(fs.readFileSync(providerKeysPath, 'utf8')) as {
        providers: { custom: { baseUrl?: string; apiMode?: string; model?: string } };
      };
      assert.equal(stored.providers.custom.apiMode, 'anthropic');
      assert.equal(stored.providers.custom.model, 'claude-3-7-sonnet');

      // 2. Same-endpoint credential update (trailing slash, no apiMode) -> preserves `anthropic`
      //    and probes with Anthropic headers (`x-api-key`, `anthropic-version`).
      probeRequests.length = 0;
      const sameUrlRes = await fetchJson(`${addr.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.test/anthropic/',
          apiKey: 'sk-remote-anthropic-22222222',
          probe: true,
        }),
      });
      assert.equal(sameUrlRes.status, 200);
      assert.equal((sameUrlRes.body.credential as Record<string, unknown>).apiMode, 'anthropic');
      assert.equal(probeRequests.length, 1);
      assert.equal(probeRequests[0]!.headers['x-api-key'], 'sk-remote-anthropic-22222222');
      assert.ok(probeRequests[0]!.headers['anthropic-version']);

      // 3. Same-endpoint update omitting baseUrl -> still preserves `anthropic`
      const omitUrlRes = await fetchJson(`${addr.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          apiKey: 'sk-remote-anthropic-33333333',
        }),
      });
      assert.equal(omitUrlRes.status, 200);
      stored = JSON.parse(fs.readFileSync(providerKeysPath, 'utf8'));
      assert.equal(stored.providers.custom.apiMode, 'anthropic');

      // 4. Switch to a DIFFERENT path on the SAME origin without apiMode -> clears stale `anthropic`
      //    and probes with OpenAI Bearer header (NOT Anthropic headers).
      probeRequests.length = 0;
      const diffPathRes = await fetchJson(`${addr.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://relay.example.test/v1',
          apiKey: 'sk-remote-openai-44444444',
          probe: true,
        }),
      });
      assert.equal(diffPathRes.status, 200);
      assert.equal((diffPathRes.body.credential as Record<string, unknown>).apiMode, undefined);
      assert.equal(probeRequests.length, 1);
      assert.equal(probeRequests[0]!.headers['authorization'], 'Bearer sk-remote-openai-44444444');
      assert.equal(probeRequests[0]!.headers['anthropic-version'], undefined);

      stored = JSON.parse(fs.readFileSync(providerKeysPath, 'utf8'));
      assert.equal(stored.providers.custom.baseUrl, 'https://relay.example.test/v1');
      assert.equal(stored.providers.custom.apiMode, undefined);

      // 5. Re-configure with `responses`, then switch to local LM Studio via POST /api/onboarding
      //    without apiMode -> clears stale `responses` & stale remote model, and real runner first turn
      //    uses `openai-completions` (NOT `openai-responses` or `anthropic-messages`).
      const responsesRes = await fetchJson(`${addr.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://other-relay.example.test/responses',
          apiKey: 'sk-other-responses-55555555',
          apiMode: 'responses',
          model: 'gpt-4.1',
        }),
      });
      assert.equal(responsesRes.status, 200);
      assert.equal((responsesRes.body.credential as Record<string, unknown>).apiMode, 'responses');

      const localOnboardingRes = await fetchJson(`${addr.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'http://127.0.0.1:1234/v1',
        }),
      });
      assert.equal(localOnboardingRes.status, 200);
      assert.equal((localOnboardingRes.body.credential as Record<string, unknown>).apiMode, undefined);

      stored = JSON.parse(fs.readFileSync(providerKeysPath, 'utf8'));
      assert.equal(stored.providers.custom.baseUrl, 'http://127.0.0.1:1234/v1');
      assert.equal(stored.providers.custom.apiMode, undefined);
      assert.equal(stored.providers.custom.model, 'qwen2.5-coder-7b');

      const firstTurn = await captureFirstTurnWireProtocol(tmpDir);
      assert.equal(firstTurn.providerKind, 'custom');
      assert.equal(firstTurn.api, 'openai-completions');
      assert.equal(firstTurn.baseUrl, 'http://127.0.0.1:1234/v1');

      // 6. Staged save across endpoints also drops stale `anthropic` apiMode upon commit
      const setAnthropicAgain = await fetchJson(`${addr.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'https://anthropic-proxy.example.test/v1',
          apiKey: 'sk-anthropic-proxy-66666666',
          apiMode: 'anthropic',
          model: 'claude-sonnet-4',
        }),
      });
      assert.equal(setAnthropicAgain.status, 200);

      const stagedSwitch = await fetchJson(`${addr.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'custom',
          baseUrl: 'http://127.0.0.1:11434/v1',
          setAsRuntime: false,
          stage: true,
        }),
      });
      assert.equal(stagedSwitch.status, 200);
      assert.equal(stagedSwitch.body.staged, true);
      assert.equal((stagedSwitch.body.credential as Record<string, unknown>).apiMode, undefined);

      const commitRes = commitStagedProviderKeyInFile(
        providerKeysPath,
        String(stagedSwitch.body.stagingId),
        'custom',
      );
      assert.equal(commitRes.committed, true);
      stored = JSON.parse(fs.readFileSync(providerKeysPath, 'utf8'));
      assert.equal(stored.providers.custom.baseUrl, 'http://127.0.0.1:11434/v1');
      assert.equal(stored.providers.custom.apiMode, undefined);
      assert.equal(stored.providers.custom.model, undefined);
    } finally {
      await gateway.close();
      await kernelServer.close();
      kernelDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Gateway Owner Kanban/Issue creation, priority/title editing, and column drag APIs', () => {
  it('supports Owner issue creation with numeric priority & blockedBy, PATCH/PUT inline edits, and full Kanban column transitions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-i3829-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernelDb = openKernelDb(dbPath);
    const now = Date.now();
    kernelDb.inTransaction(() => {
      const ins = kernelDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      ins.run('root', 'root', 'Master', null, null, 'idle', 'gpt-4o', '.', -1, 0, now);
    });

    const kernelServer = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
    });
    await kernelServer.start();

    const gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      settingsPath: path.join(path.dirname(dbPath), 'settings.json'),
      socketPath,
      authPassphrase: 'owner-secret',
      editorToken: 'editor-secret',
      ssePollMs: 15,
      sseHeartbeatMs: 5000,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: path.dirname(dbPath) },
    });
    const addr = await gateway.start();
    const ownerHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };
    const editorHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer editor-secret' };

    try {
      // 1. Create prerequisite blocker issue and a new Owner backlog issue using numeric priority + blockedBy
      const depCreate = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I100',
          num: 100,
          title: 'Prerequisite task',
          priority: 1,
          assignee: null,
        }),
      });
      assert.equal(depCreate.status, 201);
      assert.equal((depCreate.body.issue as Record<string, unknown>).priority, 1);
      assert.equal((depCreate.body.issue as Record<string, unknown>).assignee_id, null);

      const mainCreate = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          id: 'I101',
          num: 101,
          title: '  Kanban editable card  ',
          body: 'Initial scope',
          priority: 1,
          assignee: null,
          blockedBy: ['I100'],
        }),
      });
      assert.equal(mainCreate.status, 201);
      const createdIssue = mainCreate.body.issue as Record<string, unknown>;
      assert.equal(createdIssue.title, 'Kanban editable card');
      assert.equal(createdIssue.priority, 1);
      assert.equal(createdIssue.status, 'todo');
      assert.equal(createdIssue.assignee_id, null);
      assert.equal(createdIssue.ownerSignal, 'quiet');
      assert.deepEqual(createdIssue.blockedBy, ['I100']);
      assert.deepEqual(createdIssue.blocks, []);

      // Invalid create priority -> 400
      const badCreatePriority = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ title: 'Bad priority', priority: 'super-p99' }),
      });
      assert.equal(badCreatePriority.status, 400);
      assert.equal(badCreatePriority.body.code, 'BAD_REQUEST');

      // 2. PATCH /api/issues/:id supports inline title trim, priority edit, and rejects blank titles
      const blankTitlePatch = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ title: '   ' }),
      });
      assert.equal(blankTitlePatch.status, 400);
      assert.equal(blankTitlePatch.body.code, 'BAD_REQUEST');

      const patchEdit = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ title: '  Renamed on board  ', priority: 'P0' }),
      });
      assert.equal(patchEdit.status, 200);
      const patchedIssue = patchEdit.body.issue as Record<string, unknown>;
      assert.equal(patchedIssue.title, 'Renamed on board');
      assert.equal(patchedIssue.priority, 0);

      // 3. Dragging an unassigned card to `doing` without assignee preserves 400 invariant;
      //    supplying assignee alongside `status: 'doing'` transitions cleanly.
      const unassignedDoing = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ status: 'doing' }),
      });
      assert.equal(unassignedDoing.status, 400);

      const moveToDoing = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ status: 'doing', assignee: 'root', blockedBy: [] }),
      });
      assert.equal(moveToDoing.status, 200);
      const doingIssue = moveToDoing.body.issue as Record<string, unknown>;
      assert.equal(doingIssue.status, 'doing');
      assert.equal(doingIssue.assignee_id, 'root');
      assert.deepEqual(doingIssue.blockedBy, []);

      // 4. Drag to `已搁置 (parked)` via PATCH { deferUntil: -1 } and un-park via PATCH { status: 'todo', deferUntil: null }
      const parkRes = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ deferUntil: -1 }),
      });
      assert.equal(parkRes.status, 200);
      assert.equal((parkRes.body.issue as Record<string, unknown>).deferUntil, -1);

      const unparkRes = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ status: 'todo', deferUntil: null }),
      });
      assert.equal(unparkRes.status, 200);
      const unparkedIssue = unparkRes.body.issue as Record<string, unknown>;
      assert.equal(unparkedIssue.status, 'todo');
      assert.equal(unparkedIssue.deferUntil, null);

      // 5. Park directly via PUT { deferUntil: -1 } and verify /api/bootstrap reflects parked state
      const parkViaPut = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ deferUntil: -1 }),
      });
      assert.equal(parkViaPut.status, 200);
      assert.equal((parkViaPut.body.issue as Record<string, unknown>).deferUntil, -1);

      const boot = await fetchJson(`${addr.url}/api/bootstrap`, { headers: ownerHeaders });
      assert.equal(boot.status, 200);
      const bootIssue = (boot.body.openIssues as Array<Record<string, unknown>>).find((i) => i.id === 'I101');
      assert.ok(bootIssue);
      assert.equal(bootIssue.deferUntil, -1);
      assert.equal(bootIssue.priority, 0);
      assert.equal(bootIssue.title, 'Renamed on board');

      // 6. Cancel via /close, reopen via PATCH { status: 'todo' } (clears stale closeReason),
      //    then close via PUT { state: 'closed' } -> becomes `done` (NOT stale `cancelled`)
      const cancelRes = await fetchJson(`${addr.url}/api/issues/I101/close`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ reason: 'not_planned' }),
      });
      assert.equal(cancelRes.status, 200);
      assert.equal((cancelRes.body.issue as Record<string, unknown>).status, 'cancelled');

      const reopenPatch = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PATCH',
        headers: ownerHeaders,
        body: JSON.stringify({ status: 'todo' }),
      });
      assert.equal(reopenPatch.status, 200);
      const reopenedIssue = reopenPatch.body.issue as Record<string, unknown>;
      assert.equal(reopenedIssue.status, 'todo');
      assert.equal((reopenedIssue.meta as Record<string, unknown>).closeReason, undefined);

      const closeDonePut = await fetchJson(`${addr.url}/api/issues/I101`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ state: 'done' }),
      });
      assert.equal(closeDonePut.status, 200);
      assert.equal((closeDonePut.body.issue as Record<string, unknown>).status, 'done');

      // 7. Auth guard: anonymous rejected (401); editor blocked on owner-assigned issue via PATCH (403)
      const ownerCard = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ id: 'I102', num: 102, title: 'Owner card' }),
      });
      assert.equal(ownerCard.status, 201);

      const anonPatch = await fetchJson(`${addr.url}/api/issues/I102`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ priority: 'P0' }),
      });
      assert.equal(anonPatch.status, 401);

      const editorPatchOwnerCard = await fetchJson(`${addr.url}/api/issues/I102`, {
        method: 'PATCH',
        headers: editorHeaders,
        body: JSON.stringify({ priority: 'P0' }),
      });
      assert.equal(editorPatchOwnerCard.status, 403);
    } finally {
      await gateway.close();
      await kernelServer.close();
      kernelDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Gateway regression pack:', () => {
  const stacks: GatewayStackHandle[] = [];
  const tmpDirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (stacks.length > 0) {
      const stack = stacks.pop()!;
      clearCliOnboardingActionsForTests(stack.gateway.store);
      await stack.cleanup();
    }
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  // -------------------------------------------------------------------------
  // Full untruncated OAuth URL extraction + interactive agy stdin flow
  // -------------------------------------------------------------------------
  it('extracts complete >240-char OAuth URL (even across chunk splits) and completes interactive agy login via stdin input endpoint', async () => {
    const tmp = makeTmpDir('leaf-i4138-');

    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    const receivedCodeFile = path.join(tmp, 'received-code.txt');
    const longOAuthUrl =
      'https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&prompt=consent&redirect_uri=http%3A%2F%2Flocalhost%3A51121%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+openid+email&state=state-xyz-9876543210-complete-tail';
    assert.ok(longOAuthUrl.length > 320);

    // Fake `agy` script that mimics real `agy acp --login`:
    // - emits >320-char OAuth2 URL split across two writes + interactive prompt
    // - immediately exits 1 if stdin hits EOF (e.g. stdio: ['ignore', ...])
    // - succeeds with exit 0 when a non-empty authorization code line is submitted on stdin
    const fakeAgyScript = `#!/usr/bin/env node
const fs = require('node:fs');
const url = ${JSON.stringify(longOAuthUrl)};
const splitAt = 210;
process.stdout.write('Open this URL in your browser:\\n' + url.slice(0, splitAt));
setTimeout(() => {
  process.stdout.write(url.slice(splitAt) + '\\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\\n');
}, 15);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const idx = buf.indexOf('\\n');
  if (idx !== -1) {
    const line = buf.slice(0, idx).trim();
    if (!line) {
      process.stderr.write('login cancelled: no authorization code was entered\\n');
      process.exit(1);
    }
    fs.writeFileSync(${JSON.stringify(receivedCodeFile)}, line, 'utf8');
    process.stdout.write('Login succeeded!\\n');
    process.exit(0);
  }
});
process.stdin.on('end', () => {
  process.stderr.write('login cancelled: no authorization code was entered\\n');
  process.exit(1);
});
`;
    fs.writeFileSync(path.join(binDir, 'agy'), fakeAgyScript, { mode: 0o755 });

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        env: {
          HOME: tmp,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
        },
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const startRes = await fetch(`${base}/api/onboarding/cli-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cliId: 'cli-antigravity', action: 'login', workspaceDir: tmp }),
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { ok: boolean; job: CliOnboardingActionJob };
    assert.equal(startBody.ok, true);
    assert.equal(startBody.job.status, 'running');

    // Poll until full URL & awaitingInput appear (verifying child did NOT exit on stdin EOF)
    let latestJob = startBody.job;
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const pollRes = await fetch(`${base}/api/onboarding/cli-action/${encodeURIComponent(latestJob.jobId)}`);
      assert.equal(pollRes.status, 200);
      latestJob = ((await pollRes.json()) as { job: CliOnboardingActionJob }).job;
      if (latestJob.authUrl === longOAuthUrl && latestJob.awaitingInput === true) break;
      if (latestJob.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(latestJob.status, 'running', `agy exited prematurely: ${JSON.stringify(latestJob)}`);
    assert.equal(latestJob.authUrl, longOAuthUrl);
    assert.ok(!latestJob.authUrl?.includes('%E2%80%A6'));
    assert.equal(latestJob.awaitingInput, true);
    // Output tail still stays bounded <= 240 chars per line
    assert.ok(latestJob.outputTail.every((line) => line.length <= 240));

    // Reject invalid multiline input
    const badInputRes = await fetch(`${base}/api/onboarding/cli-action/${encodeURIComponent(latestJob.jobId)}/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'line1\nline2' }),
    });
    assert.equal(badInputRes.status, 400);

    // Submit real authorization callback URL
    const submittedCallback = 'http://localhost:51121/oauth-callback?code=4/0AY0e-g7secretAuthCodeValue999';
    const inputRes = await fetch(`${base}/api/onboarding/cli-action/${encodeURIComponent(latestJob.jobId)}/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: submittedCallback }),
    });
    assert.equal(inputRes.status, 200);

    // Wait for child to finish with exit code 0
    const finishDeadline = Date.now() + 4_000;
    while (Date.now() < finishDeadline) {
      const pollRes = await fetch(`${base}/api/onboarding/cli-action/${encodeURIComponent(latestJob.jobId)}`);
      latestJob = ((await pollRes.json()) as { job: CliOnboardingActionJob }).job;
      if (latestJob.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(latestJob.status, 'succeeded');
    assert.equal(latestJob.exitCode, 0);
    assert.equal(latestJob.awaitingInput, false);
    assert.equal(fs.readFileSync(receivedCodeFile, 'utf8'), submittedCallback);
    // Submitted authorization code must never be echoed into outputTail or message
    assert.ok(!latestJob.outputTail.join('\n').includes('0AY0e-g7secretAuthCodeValue999'));
    assert.ok(!latestJob.message.includes('0AY0e-g7secretAuthCodeValue999'));
  });

  // -------------------------------------------------------------------------
  // Strict allowlist env sanitization for CLI install & login actions
  // -------------------------------------------------------------------------
  it('allowlist-sanitizes onboarding CLI install/login subprocess env so Gateway host secrets never leak', async () => {
    const poisonedHostEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp/user-home',
      LANG: 'en_US.UTF-8',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      DISPLAY: ':0',
      CODEX_HOME: '/tmp/user-home/.codex',
      CLAUDE_CONFIG_DIR: '/tmp/user-home/.claude',
      // Secrets & control-plane vars that MUST NEVER leak
      LEAF_ADMIN_TOKEN: 'admin-tok-secret-1',
      LEAF_GATEWAY_TOKEN: 'gw-tok-secret-2',
      LEAF_SESSION_SECRET: 'sess-secret-3',
      LEAF_ROOT_TOKEN_SECRET: 'root-secret-4',
      LEAF_EXECD_AUTH_TOKEN: 'execd-secret-5',
      LEAF_AUTH_PASSPHRASE: 'passphrase-6',
      LEAF_FEISHU_APP_SECRET: 'feishu-secret-7',
      LEAF_OPENAI_KEYS: 'sk-openai-secret-8',
      LEAF_ANTHROPIC_KEYS: 'sk-ant-' + 'secret-9',
      LEAF_GEMINI_KEYS: 'AI' + 'za-secret-10',
      LEAF_CUSTOM_KEYS: 'custom-key-11',
      LEAF_PROVIDER_KEYS_FILE: '/var/lib/leaf/provider-keys.json',
      LEAF_DELEGATE_CODEX_ACCOUNTS_JSON: '[{"id":"s1","seedHomeDir":"/tmp/example-workspace/s1"}]',
      OPENAI_API_KEY: 'sk-ambient-openai',
      ANTHROPIC_API_KEY: 'sk-' + 'ant-ambient',
      GITHUB_TOKEN: 'ghp_' + '1234567890abcdef',
      NPM_TOKEN: 'npm_secret_token',
      ARBITRARY_HOST_VAR: 'should-be-dropped-by-allowlist',
    };

    const installEnv = sanitizeOnboardingActionEnv(poisonedHostEnv, { action: 'install' });
    assert.equal(installEnv.PATH, poisonedHostEnv.PATH);
    assert.equal(installEnv.HOME, poisonedHostEnv.HOME);
    assert.equal(installEnv.LANG, 'en_US.UTF-8');
    assert.equal(installEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
    // Install action must NOT even inherit CLI config dirs or arbitrary/secret vars
    assert.equal(installEnv.CODEX_HOME, undefined);
    assert.equal(installEnv.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(installEnv.ARBITRARY_HOST_VAR, undefined);

    const loginEnv = sanitizeOnboardingActionEnv(poisonedHostEnv, { action: 'login' });
    assert.equal(loginEnv.CODEX_HOME, '/tmp/user-home/.codex');
    assert.equal(loginEnv.CLAUDE_CONFIG_DIR, '/tmp/user-home/.claude');
    assert.equal(loginEnv.ARBITRARY_HOST_VAR, undefined);

    const forbiddenKeys = [
      'LEAF_ADMIN_TOKEN',
      'LEAF_GATEWAY_TOKEN',
      'LEAF_SESSION_SECRET',
      'LEAF_ROOT_TOKEN_SECRET',
      'LEAF_EXECD_AUTH_TOKEN',
      'LEAF_AUTH_PASSPHRASE',
      'LEAF_FEISHU_APP_SECRET',
      'LEAF_OPENAI_KEYS',
      'LEAF_ANTHROPIC_KEYS',
      'LEAF_GEMINI_KEYS',
      'LEAF_CUSTOM_KEYS',
      'LEAF_PROVIDER_KEYS_FILE',
      'LEAF_DELEGATE_CODEX_ACCOUNTS_JSON',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GITHUB_TOKEN',
      'NPM_TOKEN',
    ];
    for (const key of forbiddenKeys) {
      assert.equal(installEnv[key], undefined, `install env leaked ${key}`);
      assert.equal(loginEnv[key], undefined, `login env leaked ${key}`);
    }

    // End-to-end real child process verification: spawn a fake `codex` binary via Gateway HTTP route
    // and inspect the actual env keys received by the OS child process.
    const tmp = makeTmpDir('leaf-i4149-');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    const dumpEnvPath = path.join(tmp, 'child-env.json');
    fs.writeFileSync(
      path.join(binDir, 'codex'),
      `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(dumpEnvPath)}, JSON.stringify(process.env), 'utf8');\nprocess.exit(0);\n`,
      { mode: 0o755 },
    );

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        requireAuth: false,
        env: {
          ...poisonedHostEnv,
          HOME: tmp,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
        },
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const startRes = await fetch(`${base}/api/onboarding/cli-action`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cliId: 'cli-codex', action: 'login', deviceAuth: true }),
    });
    assert.equal(startRes.status, 200);
    await startRes.json();

    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && !fs.existsSync(dumpEnvPath)) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(fs.existsSync(dumpEnvPath), 'child process did not dump env');
    const childEnv = JSON.parse(fs.readFileSync(dumpEnvPath, 'utf8')) as Record<string, string>;
    assert.equal(childEnv.HOME, tmp);
    for (const key of forbiddenKeys) {
      assert.equal(childEnv[key], undefined, `real child process received leaked ${key}`);
    }
    assert.equal(childEnv.ARBITRARY_HOST_VAR, undefined);
  });

  // -------------------------------------------------------------------------
  // Gateway local CLI & local model probe for browser mode (`leaf up`)
  // -------------------------------------------------------------------------
  it('GET /api/onboarding/local-tools probes host CLIs & loopback local models even when /api/nodes is empty', async () => {
    const tmp = makeTmpDir('leaf-i4139-');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    const authProbeEnvPath = path.join(tmp, 'auth-probe-env.json');

    // Fake logged-in `codex` and unauthenticated `agy`
    fs.writeFileSync(
      path.join(binDir, 'codex'),
      `#!/usr/bin/env node\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(authProbeEnvPath)}, JSON.stringify(process.env), 'utf8');\nconsole.log('Logged in using ChatGPT');\nprocess.exit(0);\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(binDir, 'agy'),
      `#!/usr/bin/env node\nconsole.error('Not logged in. Run agy acp --login');\nprocess.exit(1);\n`,
      { mode: 0o755 },
    );

    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('127.0.0.1:11434/api/tags')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }, { name: 'llama3.3:8b' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;

    // Direct scan check with includeSystemDirs: false for deterministic isolation
    const directScan = await scanGatewayLocalTools({
      env: {
        HOME: tmp,
        PATH: `${binDir}:${path.dirname(process.execPath)}`,
        LEAF_ADMIN_TOKEN: 'must-not-leak-to-auth-probe',
      },
      includeSystemDirs: false,
      fetchImpl: mockFetch,
    });
    assert.equal(directScan.ok, true);
    const codex = directScan.codingClis.find((c) => c.id === 'cli-codex');
    const agy = directScan.codingClis.find((c) => c.id === 'cli-antigravity');
    assert.ok(codex);
    assert.equal(codex.readiness, 'ready');
    assert.ok(agy);
    assert.equal(agy.readiness, 'needs_sign_in');
    assert.equal(agy.loginCommand, 'agy acp --login');
    const ollama = directScan.localModels.find((m) => m.id === 'rt-ollama');
    assert.ok(ollama);
    assert.equal(ollama.reachable, true);
    assert.deepEqual(ollama.models, ['llama3.3:8b', 'qwen2.5-coder:7b']);
    // Auth status probe child env must also be sanitized
    const probeChildEnv = JSON.parse(fs.readFileSync(authProbeEnvPath, 'utf8')) as Record<string, string>;
    assert.equal(probeChildEnv.LEAF_ADMIN_TOKEN, undefined);

    // HTTP route check on Gateway with empty `/api/nodes`
    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        scanLocalOnboardingTools: async () => directScan,
        env: { HOME: tmp, PATH: binDir },
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    const nodesRes = await (await fetch(`${base}/api/nodes`)).json() as { nodes: unknown[] };
    assert.deepEqual(nodesRes.nodes, []);

    assert.equal((await fetch(`${base}/api/onboarding/local-tools`, { method: 'POST' })).status, 405);
    const localToolsRes = await fetch(`${base}/api/onboarding/local-tools`);
    assert.equal(localToolsRes.status, 200);
    const localBody = (await localToolsRes.json()) as typeof directScan;
    assert.equal(localBody.ok, true);
    assert.ok(localBody.codingClis.some((c) => c.id === 'cli-codex' && c.readiness === 'ready'));
    assert.ok(localBody.localModels.some((m) => m.id === 'rt-ollama' && m.models.includes('qwen2.5-coder:7b')));
  });

  // -------------------------------------------------------------------------
  // Runtime-pools reauth lock, full env isolation, seedHomeDir guard,
  //        and non-blocking async quarantine clear
  // -------------------------------------------------------------------------
  it('rejects reauth without seedHomeDir, isolates all CLI/XDG/Windows env vars, holds slot-cred lock, and clears quarantine asynchronously without blocking event loop', async () => {
    const tmp = makeTmpDir('leaf-i4148-');

    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const trustedClaudeSeed = path.join(tmp, 'seeds', 'slot-claude-1');
    fs.mkdirSync(trustedClaudeSeed, { recursive: true });

    const poolsFile = path.join(tmp, 'slot-pools.json');
    writeJson(poolsFile, {
      pools: {
        claude: {
          slots: [{ id: 'slot-claude-1', seedHomeDir: trustedClaudeSeed, enabled: true, upstreamProxyUrl: 'http://test:private@slot-proxy:1234' }],
        },
      },
    });

    const now = Date.now();
    // Note: `slot-unconfigured-codex` exists ONLY in runtime-state.json (NO seedHomeDir in poolsFile!)
    writeJson(path.join(tmp, 'runtime-state.json'), {
      version: 1,
      stateRevision: 4,
      updatedAt: now - 1_000,
      pools: {
        claude: ['slot-claude-1'],
        codex: ['slot-unconfigured-codex'],
      },
      runtimes: {
        'slot-claude-1': {
          cooldownUntil: null,
          consecutive429s: 0,
          lastUsedAt: now - 5_000,
          last429At: null,
          authQuarantinedAt: now - 2_000,
          authQuarantinedUntil: now + 3_600_000,
          authQuarantineReason: '401 Unauthorized',
          authQuarantineErrorCode: 'AUTH_REQUIRED',
          authId: 'a1',
          authRev: 1,
        },
        'slot-unconfigured-codex': {
          cooldownUntil: null,
          consecutive429s: 0,
          lastUsedAt: now - 5_000,
          last429At: null,
          authQuarantinedAt: now - 2_000,
          authQuarantinedUntil: now + 3_600_000,
          authQuarantineReason: '401 Unauthorized',
          authQuarantineErrorCode: 'AUTH_REQUIRED',
          authId: 'a2',
          authRev: 1,
        },
      },
    });

    const capturedRuns: Array<{
      spec: CliOnboardingActionCommandSpec;
      env: NodeJS.ProcessEnv;
      onFinish: (outcome: { ok: boolean; exitCode: number | null; message?: string }) => void;
    }> = [];

    const runner: GatewayCliOnboardingActionRunner = (spec, opts, callbacks) => {
      capturedRuns.push({ spec, env: opts.env, onFinish: callbacks.onFinish });
      return { cancel: () => undefined };
    };

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        runCliOnboardingAction: runner,
        env: {
          HOME: path.join(tmp, 'host-operator-home'),
          PATH: binDir,
          LEAF_NODE_ID: 'node-pool-1',
          LEAF_SLOT_POOLS_FILE: poolsFile,
          LEAF_DELEGATE_CLAUDE_ACCOUNTS_JSON: JSON.stringify([{ id: 'slot-claude-1', seedHomeDir: tmp }]),
          LEAF_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS: '150',
          LEAF_ADMIN_TOKEN: 'gw-super-secret',
          CLAUDE_CONFIG_DIR: '/host/operator/.claude',
          XDG_CONFIG_HOME: '/host/operator/.config',
          XDG_DATA_HOME: '/host/operator/.local/share',
          XDG_STATE_HOME: '/host/operator/.local/state',
          XDG_CACHE_HOME: '/host/operator/.cache',
          USERPROFILE: '/host/operator/win',
          APPDATA: '/host/operator/appdata',
          LOCALAPPDATA: '/host/operator/localappdata',
        },
      },
    });
    stacks.push(stack);
    const gw = stack.gateway;
    const base = stack.baseUrl;

    // 1. Slot lacking configured seedHomeDir: GET reports reauthSupported: false, POST fails closed (409)
    const poolsBefore = (await (await fetch(`${base}/api/runtime-pools`)).json()) as {
      slots: RuntimePoolSlotView[];
    };
    const uncfgView = poolsBefore.slots.find((s) => s.slotId === 'slot-unconfigured-codex');
    assert.equal(uncfgView?.reauthSupported, false);

    const uncfgRes = await fetch(`${base}/api/runtime-pools/node-pool-1/slot-unconfigured-codex/reauth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(uncfgRes.status, 409);
    const uncfgErr = (await uncfgRes.json()) as { code: string };
    assert.equal(uncfgErr.code, 'SLOT_SEED_HOME_UNCONFIGURED');
    assert.equal(capturedRuns.length, 0);

    // 2. When another holder (e.g. Runner) already holds `slot-cred-slot-claude-1.lock`, reauth fails closed (409)
    const expectedLockPath = path.join(fs.realpathSync(tmp), 'locks', 'slot-cred-slot-claude-1.lock');
    assert.equal(
      resolveSlotCredentialLockPathForGateway(
        ({ config: gw.config, env: { HOME: tmp }, store: gw.store } as unknown) as Parameters<typeof resolveSlotCredentialLockPathForGateway>[0],
        'slot-claude-1',
        trustedClaudeSeed,
      ),
      expectedLockPath,
    );

    await withFileLock(
      expectedLockPath,
      async () => {
        const lockedRes = await fetch(`${base}/api/runtime-pools/node-pool-1/slot-claude-1/reauth`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        assert.equal(lockedRes.status, 409);
        const lockedBody = (await lockedRes.json()) as { code: string };
        assert.equal(lockedBody.code, 'SLOT_CREDENTIAL_LOCKED');
      },
      { timeoutMs: 1_000 },
    );
    assert.equal(capturedRuns.length, 0);

    // 3. Start reauth on configured slot -> acquires slot-cred lock & isolates ALL credential dirs
    const startRes = await fetch(`${base}/api/runtime-pools/node-pool-1/slot-claude-1/reauth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { job: CliOnboardingActionJob };
    assert.equal(capturedRuns.length, 1);

    const run = capturedRuns[0]!;
    assert.doesNotMatch(JSON.stringify([poolsBefore, startBody]), /slot-proxy|upstreamProxyUrl/);
    const loginEnv = sanitizeOnboardingActionEnv({ Https_Proxy: 'http://host', no_proxy: '*', GEMINI_HOME: '/host' }, run.spec);
    assert.equal(loginEnv.GEMINI_HOME, undefined);
    for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
      assert.equal(loginEnv[key], 'http://test:private@slot-proxy:1234');
    }
    assert.equal(loginEnv.Https_Proxy, undefined);
    assert.equal(loginEnv.no_proxy, '127.0.0.1,localhost');
    const isoExpected = buildIsolatedSlotReauthEnv(trustedClaudeSeed, 'cli-claude-code');
    assert.equal(run.spec.envAdditions?.HOME, trustedClaudeSeed);
    assert.equal(run.spec.envAdditions?.CLAUDE_CONFIG_DIR, isoExpected.envAdditions.CLAUDE_CONFIG_DIR);
    assert.equal(run.spec.envAdditions?.XDG_CONFIG_HOME, isoExpected.envAdditions.XDG_CONFIG_HOME);
    assert.equal(run.spec.envAdditions?.XDG_DATA_HOME, isoExpected.envAdditions.XDG_DATA_HOME);
    assert.equal(run.spec.envAdditions?.XDG_STATE_HOME, isoExpected.envAdditions.XDG_STATE_HOME);
    assert.equal(run.spec.envAdditions?.XDG_CACHE_HOME, isoExpected.envAdditions.XDG_CACHE_HOME);
    assert.equal(run.spec.envAdditions?.USERPROFILE, trustedClaudeSeed);
    assert.equal(run.spec.envAdditions?.APPDATA, isoExpected.envAdditions.APPDATA);
    assert.equal(run.spec.envAdditions?.LOCALAPPDATA, isoExpected.envAdditions.LOCALAPPDATA);
    // Verify host secrets were stripped & host CLAUDE_CONFIG_DIR/XDG_* were unset before runner
    assert.equal(run.env.LEAF_ADMIN_TOKEN, undefined);
    assert.equal(run.env.CLAUDE_CONFIG_DIR, undefined);
    assert.equal(run.env.XDG_CONFIG_HOME, undefined);

    // Verify slot-cred lock file is actively held while reauth is running!
    assert.ok(fs.existsSync(expectedLockPath), 'expected slot-cred lock file to be held during reauth');
    await assert.rejects(
      () => withFileLock(expectedLockPath, () => undefined, { timeoutMs: 80, pollMs: 10 }),
      /Timed out|lock/i,
    );

    // 4. Hold `runtime-state.lock` for 180ms while finishing reauth -> Gateway event loop stays responsive!
    const runtimeStateLockPath = path.join(tmp, 'locks', 'runtime-state.lock');
    let releaseRuntimeStateLock!: () => void;
    const runtimeStateLockHeld = new Promise<void>((resolve) => {
      releaseRuntimeStateLock = resolve;
    });
    let runtimeLockAcquired!: () => void;
    const waitRuntimeLock = new Promise<void>((resolve) => {
      runtimeLockAcquired = resolve;
    });

    const lockHolderPromise = withFileLock(
      runtimeStateLockPath,
      async () => {
        runtimeLockAcquired();
        await runtimeStateLockHeld;
      },
      { timeoutMs: 2_000 },
    );
    await waitRuntimeLock;

    // Trigger reauth completion while runtime-state.lock is held
    run.onFinish({ ok: true, exitCode: 0, message: 'Claude Code 登录完成' });

    // Event loop MUST NOT be blocked by sync file lock: /healthz responds quickly!
    const healthStarted = Date.now();
    const healthRes = await fetch(`${base}/healthz`);
    const healthLatencyMs = Date.now() - healthStarted;
    assert.equal(healthRes.status, 200);
    assert.ok(healthLatencyMs < 150, `Expected non-blocking /healthz, took ${healthLatencyMs}ms`);

    // Release runtime-state.lock after a short delay and verify async quarantine clear succeeds
    setTimeout(() => releaseRuntimeStateLock(), 80);
    await lockHolderPromise;

    const donePoll = (await (
      await fetch(`${base}/api/runtime-pools/reauth/${encodeURIComponent(startBody.job.jobId)}`)
    ).json()) as { job: CliOnboardingActionJob };
    assert.equal(donePoll.job.status, 'succeeded');
    assert.equal(donePoll.job.authCleared, true);
    assert.equal(donePoll.job.slotStatus, 'healthy');

    // Slot credential lock MUST now be released
    await withFileLock(expectedLockPath, () => undefined, { timeoutMs: 500 });
  });

  // -------------------------------------------------------------------------
  // Route normalization prevents 64-key latency overflow and propagates `ctx.env`
  // -------------------------------------------------------------------------
  it('normalizes high-cardinality routes without overflowing KeyedLatencyTracker and propagates ctx.env', async () => {
    // 1. Exhaustive pure route normalization checks
    assert.equal(normalizeGatewayLatencyRoute('/api/issues/owner-rail'), '/api/issues/owner-rail');
    assert.equal(normalizeGatewayLatencyRoute('/api/issues/I100/read'), '/api/issues/:id/read');
    assert.equal(normalizeGatewayLatencyRoute('/api/issues/I100/unread'), '/api/issues/:id/unread');
    assert.equal(normalizeGatewayLatencyRoute('/api/issues/I100/diff'), '/api/issues/:id/diff');
    assert.equal(normalizeGatewayLatencyRoute('/api/issues/I100/requests'), '/api/issues/I100/requests');
    assert.equal(normalizeGatewayLatencyRoute('/api/issues/I100/requests/resolve'), '/api/issues/I100/requests/resolve');
    assert.equal(normalizeGatewayLatencyRoute('/api/agents/agent-1'), '/api/agents/:id');
    assert.equal(normalizeGatewayLatencyRoute('/api/agents/agent-1/rounds'), '/api/agents/:id/rounds');
    assert.equal(normalizeGatewayLatencyRoute('/api/agents/agent-1/interrupt'), '/api/agents/:id/interrupt');
    assert.equal(normalizeGatewayLatencyRoute('/api/agents/agent-1/stop'), '/api/agents/:id/stop');
    assert.equal(normalizeGatewayLatencyRoute(`/api/node/cas/${'a'.repeat(64)}`), '/api/node/cas/:sha256');
    assert.equal(normalizeGatewayLatencyRoute('/api/nodes/node-1/revoke'), '/api/nodes/:id/revoke');
    assert.equal(normalizeGatewayLatencyRoute('/api/attachments/att-999'), '/api/attachments/:id');
    assert.equal(normalizeGatewayLatencyRoute('/api/runtime-pools/reauth/job-1'), '/api/runtime-pools/reauth/:jobId');
    assert.equal(normalizeGatewayLatencyRoute('/api/runtime-pools/reauth/job-1/cancel'), '/api/runtime-pools/reauth/:jobId/cancel');
    assert.equal(normalizeGatewayLatencyRoute('/api/runtime-pools/reauth/job-1/input'), '/api/runtime-pools/reauth/:jobId/input');
    assert.equal(normalizeGatewayLatencyRoute('/api/runtime-pools/n1/s1/reauth'), '/api/runtime-pools/:nodeId/:slotId/reauth');
    assert.equal(normalizeGatewayLatencyRoute('/api/runtime-pools/n1/s1/clear-auth'), '/api/runtime-pools/:nodeId/:slotId/clear-auth');
    assert.equal(normalizeGatewayLatencyRoute('/api/onboarding/cli-action/job-9'), '/api/onboarding/cli-action/:jobId');
    assert.equal(normalizeGatewayLatencyRoute('/api/onboarding/cli-action/job-9/input'), '/api/onboarding/cli-action/:jobId/input');
    assert.equal(normalizeGatewayLatencyRoute('/api/onboarding/cli-action/job-9/cancel'), '/api/onboarding/cli-action/:jobId/cancel');
    assert.equal(normalizeGatewayLatencyRoute('/api/settings/provider-keys/openai'), '/api/settings/provider-keys/:provider');

    // 2. Live Gateway test: blast 90 distinct parameterized URLs + verify ctx.env slow threshold
    const tmp = makeTmpDir('leaf-i4156-');

    const stack = await startGatewayStack({
      dir: tmp,
      gatewayOptions: {
        env: {
          HOME: tmp,
          LEAF_GATEWAY_SLOW_REQ_MS: '4321',
        },
      },
    });
    stacks.push(stack);
    const base = stack.baseUrl;

    // 30 distinct attachments + 30 distinct onboarding cli-action jobIds + 30 distinct agent round lists = 90 unique paths (> 64 bucket limit!)
    for (let i = 0; i < 30; i += 1) {
      await fetch(`${base}/api/attachments/att-${i}`);
      await fetch(`${base}/api/onboarding/cli-action/job-${i}`);
      await fetch(`${base}/api/agents/agent-${i}/rounds`);
    }

    const diagRes = await fetch(`${base}/api/diagnostics`);
    assert.equal(diagRes.status, 200);
    const diag = (await diagRes.json()) as {
      gateway: {
        slowRequestThresholdMs: number;
        latency: {
          overflowCount: number;
          top: Array<{ key: string; count: number }>;
        };
      };
    };

    // ctx.env.LEAF_GATEWAY_SLOW_REQ_MS must be respected by /api/diagnostics!
    assert.equal(diag.gateway.slowRequestThresholdMs, 4321);
    // Zero overflow into _other despite 90+ distinct entity URLs!
    assert.equal(diag.gateway.latency.overflowCount, 0);

    const byKey = new Map(diag.gateway.latency.top.map((entry) => [entry.key, entry.count]));
    assert.equal(byKey.get('/api/attachments/:id'), 30);
    assert.equal(byKey.get('/api/onboarding/cli-action/:jobId'), 30);
    assert.equal(byKey.get('/api/agents/:id/rounds'), 30);
  });
});

describe('onboarding/status workspace directory safety parity with workspace-path-policy', () => {
  let tmpDir: string;
  let forbiddenHome: string;
  let forbiddenWorkspace: string;
  let kernelDb: ReturnType<typeof openKernelDb>;
  let kernel: KernelServer;
  let gw: GatewayServer;
  let gwBaseUrl: string;
  let createdForbiddenDir = false;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4349-gw-'));
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, 'state.db');
    const socketPath = path.join(dataDir, 'kernel.sock');

    // Use /dev/shm when writable on Linux so the test reproduces the exact real-world failure
    // where HOME/LeafAgent actually exists on disk under a forbidden prefix.
    if (process.platform === 'linux' && fs.existsSync('/dev/shm')) {
      forbiddenHome = fs.mkdtempSync(path.join('/dev/shm', 'leaf-i4349-home-'));
      forbiddenWorkspace = path.join(forbiddenHome, 'LeafAgent');
      fs.mkdirSync(forbiddenWorkspace, { recursive: true });
      createdForbiddenDir = true;
    } else {
      forbiddenHome = path.join('/dev/shm', `leaf-i4349-home-${process.pid}`);
      forbiddenWorkspace = path.join(forbiddenHome, 'LeafAgent');
    }

    kernelDb = openKernelDb(dbPath);
    kernel = new KernelServer(kernelDb, { socketPath, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    await kernel.start();

    gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      settingsPath: path.join(dataDir, 'settings.json'),
      providerKeysPath: path.join(dataDir, 'provider-keys.json'),
      policyFilePath: path.join(dataDir, 'policy.json'),
      tracesDir: path.join(dataDir, 'traces'),
      attachmentsDir: path.join(dataDir, 'attachments'),
      uploadsDir: path.join(dataDir, 'uploads'),
      socketPath,
      env: {
        ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']),
        HOME: forbiddenHome,
        LEAF_LAUNCH_CWD: forbiddenHome,
        LEAF_DATA_DIR: dataDir,
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: '',
        GEMINI_API_KEY: '',
      },
    });
    gwBaseUrl = gw.address().url;
  });

  after(async () => {
    await gw.close();
    await kernel.close();
    kernelDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (createdForbiddenDir) {
      fs.rmSync(forbiddenHome, { recursive: true, force: true });
    }
  });

  it('GET /api/onboarding/status marks <HOME>/LeafAgent under /dev/shm as invalid with explicit reason instead of workspaceExists=true', async () => {
    const res = await fetch(`${gwBaseUrl}/api/onboarding/status`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.suggestedWorkspaceDir, forbiddenWorkspace);
    assert.equal(body.workspaceValid, false);
    assert.equal(body.workspaceExists, false);
    assert.equal(typeof body.workspaceError, 'string');
    assert.ok((body.workspaceError as string).length > 0);
    assert.match(body.workspaceError as string, /受保护|状态根目录/);
  });

  it('evaluateOnboardingWorkspaceStatus handles valid, missing, forbidden, protected dataDir, regular file, and dangling symlink', async () => {
    const safeHome = path.join(tmpDir, 'safe-home');
    const dataDir = path.join(tmpDir, 'eval-data');
    fs.mkdirSync(safeHome, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const env = { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), HOME: safeHome, LEAF_DATA_DIR: dataDir };

    // 1. Valid non-existent directory -> valid=true, exists=false
    const missingWs = path.join(safeHome, 'LeafAgent');
    const rMissing = await evaluateOnboardingWorkspaceStatus(missingWs, { env, probeExists: true });
    assert.deepEqual(rMissing, { workspaceValid: true, workspaceExists: false, workspaceError: null });

    // 2. Valid existing directory -> valid=true, exists=true
    fs.mkdirSync(missingWs, { recursive: true });
    const rExisting = await evaluateOnboardingWorkspaceStatus(missingWs, { env, probeExists: true });
    assert.deepEqual(rExisting, { workspaceValid: true, workspaceExists: true, workspaceError: null });

    // 3. Forbidden prefix (/dev/shm/...) -> valid=false, exists=false, explicit reason
    const rForbidden = await evaluateOnboardingWorkspaceStatus(forbiddenWorkspace, { env, probeExists: true });
    assert.equal(rForbidden.workspaceValid, false);
    assert.equal(rForbidden.workspaceExists, false);
    assert.ok(rForbidden.workspaceError && rForbidden.workspaceError.length > 0);

    // 4. Protected Leaf dataDir -> valid=false, exists=false
    const rDataDir = await evaluateOnboardingWorkspaceStatus(path.join(dataDir, 'sub'), { env, probeExists: true });
    assert.equal(rDataDir.workspaceValid, false);
    assert.equal(rDataDir.workspaceExists, false);
    assert.match(rDataDir.workspaceError ?? '', /Leaf 运行数据目录/);

    // 5. Regular file -> valid=false, exists=false
    const filePath = path.join(safeHome, 'not-a-dir');
    fs.writeFileSync(filePath, 'hello', 'utf8');
    const rFile = await evaluateOnboardingWorkspaceStatus(filePath, { env, probeExists: true });
    assert.equal(rFile.workspaceValid, false);
    assert.equal(rFile.workspaceExists, false);
    assert.match(rFile.workspaceError ?? '', /文件而非目录/);

    // 6. Dangling symlink -> valid=false, exists=false
    const danglingLink = path.join(safeHome, 'dangling-ws');
    fs.symlinkSync(path.join(safeHome, 'nonexistent-target'), danglingLink);
    const rDangling = await evaluateOnboardingWorkspaceStatus(danglingLink, { env, probeExists: true });
    assert.equal(rDangling.workspaceValid, false);
    assert.equal(rDangling.workspaceExists, false);
    assert.ok(rDangling.workspaceError && rDangling.workspaceError.length > 0);
  });
});

describe('R85 #3: Gateway verify-provider non-chat utility model filtering', () => {
  it('filters Embedding/Whisper/TTS models and rejects embedding-only catalogs on POST /api/onboarding/verify-provider', async () => {
    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'http://127.0.0.1:18081/v1/models') {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'text-embedding-3-small' },
              { id: 'whisper-1' },
              { id: 'tts-1' },
              { id: 'gpt-4o' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:18082/v1/models') {
        return new Response(
          JSON.stringify({
            data: [{ id: 'text-embedding-3-small' }, { id: 'nomic-embed-text:latest' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof fetch;

    const stack = await startGatewayStack({
      prefix: 'leaf-r85-verify-provider-',
      gatewayOptions: {
        fetchImpl: mockFetch,
      },
    });
    try {
      const base = stack.baseUrl;

      const mixedRes = await fetch(`${base}/api/onboarding/verify-provider`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ protocol: 'openai', baseUrl: 'http://127.0.0.1:18081/v1', apiKey: 'sk-test' }),
      });
      assert.equal(mixedRes.status, 200);
      const mixedBody = (await mixedRes.json()) as { ok: boolean; models?: string[] };
      assert.equal(mixedBody.ok, true);
      assert.deepEqual(mixedBody.models, ['gpt-4o']);

      const embedOnlyRes = await fetch(`${base}/api/onboarding/verify-provider`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ protocol: 'openai', baseUrl: 'http://127.0.0.1:18082/v1', apiKey: 'sk-test' }),
      });
      assert.equal(embedOnlyRes.status, 200);
      const embedOnlyBody = (await embedOnlyRes.json()) as { ok: boolean; models?: string[] };
      assert.equal(embedOnlyBody.ok, false);
      assert.deepEqual(embedOnlyBody.models, []);
    } finally {
      await stack.cleanup();
    }
  });
});
