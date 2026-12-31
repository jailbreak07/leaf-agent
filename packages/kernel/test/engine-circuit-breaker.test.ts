import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  actorEngineCandidates,
  classifyFaultDomain,
  isProviderCircuitBreakerReason,
  KernelClient,
  type KernelNotify,
  KernelServer,
  normalizeProviderCircuitKey,
  openKernelDb,
  ProviderCircuitBreaker,
  resolveActorProviderCircuitKey,
  resolveProviderCircuitKey,
  TurnScheduler,
} from '../src/index.ts';
import { SpendLedgerMap } from '../src/store/group-commit.ts';
import { makeTmpDir } from './helpers.ts';
import { pollUntil as waitFor } from './helpers/async.ts';

describe('Kernel SQLite-persisted engine-scoped circuit breaker (threshold=1)', () => {
  it('halts engine at threshold=1 on 403/ToS ban, interrupts active siblings, isolates other engines, persists across restart, and recovers only on explicit engine.reset', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-engine-cb-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock1 = path.join(tmp, 'kernel-1.sock');
    const sock2 = path.join(tmp, 'kernel-2.sock');

    const db1 = openKernelDb(dbPath);
    const server1 = new KernelServer(db1, { socketPath: sock1, tracesDir });

    try {
      await server1.start();
      const admin = new KernelClient(sock1);
      const siblingClient = new KernelClient(sock1);
      const healthyClient = new KernelClient(sock1);
      await admin.connect();
      await siblingClient.connect();
      await healthyClient.connect();

      const siblingNotifies: KernelNotify[] = [];
      const healthyNotifies: KernelNotify[] = [];
      siblingClient.onNotify((n) => siblingNotifies.push(n));
      healthyClient.onNotify((n) => healthyNotifies.push(n));

      // Upsert actors across two delegate engines and one official API engine
      for (const actor of [
        { id: 'w-agy-1', kind: 'worker' as const, name: 'agy-1', model: 'delegate:agy', status: 'idle' },
        { id: 'w-agy-2', kind: 'worker' as const, name: 'agy-2', model: 'delegate:agy', status: 'idle' },
        { id: 'w-agy-3', kind: 'worker' as const, name: 'agy-3', model: 'delegate:agy', status: 'idle' },
        { id: 'w-claude-1', kind: 'worker' as const, name: 'claude-1', model: 'delegate:claude', status: 'idle' },
        { id: 'root-api', kind: 'root' as const, name: 'root', model: 'google/gemini-2.5-pro', status: 'idle' },
      ]) {
        await admin.request({ op: 'actor.upsert', actor });
      }

      // Unseen engine starts healthy
      const initStatus = await admin.request<{ engine: string; state: string }>({
        op: 'engine.status',
        engine: 'delegate:agy',
      });
      assert.equal(initStatus.engine, 'delegate:agy');
      assert.equal(initStatus.state, 'healthy');

      // Acquire active turns for w-agy-1 (tripping actor), w-agy-2 (sibling), and w-claude-1 (different engine)
      const acq1 = await admin.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'w-agy-1',
        turnId: 't-agy-1',
      });
      const acq2 = await siblingClient.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'w-agy-2',
        turnId: 't-agy-2',
      });
      const acqClaude = await healthyClient.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'w-claude-1',
        turnId: 't-claude-1',
      });
      assert.equal(acq1.ok, true);
      assert.equal(acq2.ok, true);
      assert.equal(acqClaude.ok, true);

      // Single 403 / ToS ban triggers immediate threshold-1 engine.halt
      const haltRes = await admin.request<{
        engine: string;
        state: string;
        reason: string;
        errorCode: string;
        trippedByActor: string;
        trippedAt: number;
        siblingActorIds: string[];
        interruptedSiblings: Array<{ actorId: string; turnId: string; interrupted: boolean }>;
      }>({
        op: 'engine.halt',
        engine: 'delegate:agy',
        reason: 'HTTP 403 PERMISSION_DENIED: ToS violation / account banned',
        errorCode: 'HTTP_403_TOS_BAN',
        trippedByActor: 'w-agy-1',
      });

      assert.equal(haltRes.engine, 'delegate:agy');
      assert.equal(haltRes.state, 'halted_fatal');
      assert.equal(haltRes.errorCode, 'HTTP_403_TOS_BAN');
      assert.equal(haltRes.trippedByActor, 'w-agy-1');
      assert.ok(haltRes.trippedAt > 0);
      assert.deepEqual(haltRes.siblingActorIds, ['w-agy-2']);
      assert.equal(haltRes.interruptedSiblings.length, 1);
      assert.equal(haltRes.interruptedSiblings[0]!.actorId, 'w-agy-2');
      assert.equal(haltRes.interruptedSiblings[0]!.interrupted, true);

      // Active sibling on delegate:agy receives immediate interrupt notification; delegate:claude does NOT
      await waitFor(() => siblingNotifies.length > 0);
      assert.equal(siblingNotifies.length, 1);
      assert.equal(siblingNotifies[0]!.event, 'interrupt');
      assert.equal((siblingNotifies[0]!.payload as { actorId?: string }).actorId, 'w-agy-2');
      assert.equal((siblingNotifies[0]!.payload as { code?: string }).code, 'ENGINE_HALTED_FATAL');
      assert.equal(healthyNotifies.length, 0);

      // New turns on halted engine are refused with structured ENGINE_HALTED_FATAL
      const blockedTurn = await admin.request<{
        ok: boolean;
        reason: string;
        code?: string;
        engine?: string;
        errorCode?: string;
      }>({
        op: 'turn.acquire',
        actorId: 'w-agy-3',
        turnId: 't-agy-3',
      });
      assert.equal(blockedTurn.ok, false);
      assert.equal(blockedTurn.reason, 'engine_halted_fatal');
      assert.equal(blockedTurn.code, 'ENGINE_HALTED_FATAL');
      assert.equal(blockedTurn.engine, 'delegate:agy');
      assert.equal(blockedTurn.errorCode, 'HTTP_403_TOS_BAN');

      // Other healthy engines (official API + delegate:claude) remain completely schedulable
      const rootTurn = await admin.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'root-api',
        turnId: 't-root-1',
      });
      assert.equal(rootTurn.ok, true);

      // actor.resume MUST NOT clear a persisted engine halted_fatal state
      await admin.request({ op: 'actor.resume', actorId: 'w-agy-3' });
      const stillBlocked = await admin.request<{ ok: boolean; code?: string }>({
        op: 'turn.acquire',
        actorId: 'w-agy-3',
        turnId: 't-agy-3b',
      });
      assert.equal(stillBlocked.ok, false);
      assert.equal(stillBlocked.code, 'ENGINE_HALTED_FATAL');

      await admin.close();
      await siblingClient.close();
      await healthyClient.close();
      await server1.close();
      db1.close();

      // Restart KernelServer on the SAME state.db — halted_fatal MUST survive restart!
      const db2 = openKernelDb(dbPath);
      const server2 = new KernelServer(db2, { socketPath: sock2, tracesDir });
      try {
        await server2.start();
        const client2 = new KernelClient(sock2);
        await client2.connect();

        const persistedStatus = await client2.request<{
          engine: string;
          state: string;
          errorCode: string | null;
          trippedByActor: string | null;
        }>({
          op: 'engine.status',
          engine: 'delegate:agy',
        });
        assert.equal(persistedStatus.state, 'halted_fatal');
        assert.equal(persistedStatus.errorCode, 'HTTP_403_TOS_BAN');
        assert.equal(persistedStatus.trippedByActor, 'w-agy-1');

        const allStatuses = await client2.request<{
          engines: Array<{ engine: string; state: string }>;
        }>({ op: 'engine.status' });
        assert.equal(allStatuses.engines.length, 1);
        assert.equal(allStatuses.engines[0]!.engine, 'delegate:agy');

        // Turn acquisition is STILL blocked after restart
        const blockedAfterRestart = await client2.request<{
          ok: boolean;
          reason: string;
          code?: string;
        }>({
          op: 'turn.acquire',
          actorId: 'w-agy-3',
          turnId: 't-agy-after-restart',
        });
        assert.equal(blockedAfterRestart.ok, false);
        assert.equal(blockedAfterRestart.reason, 'engine_halted_fatal');
        assert.equal(blockedAfterRestart.code, 'ENGINE_HALTED_FATAL');

        // Healthy engine still acquires turns after restart
        const healthyAfterRestart = await client2.request<{ ok: boolean }>({
          op: 'turn.acquire',
          actorId: 'w-claude-1',
          turnId: 't-claude-after-restart',
        });
        assert.equal(healthyAfterRestart.ok, true);

        // Explicit operator recovery via engine.reset
        const resetRes = await client2.request<{
          engine: string;
          state: string;
          previousState: string;
        }>({
          op: 'engine.reset',
          engine: 'delegate:agy',
          reason: 'operator verified account restored',
        });
        assert.equal(resetRes.engine, 'delegate:agy');
        assert.equal(resetRes.state, 'healthy');
        assert.equal(resetRes.previousState, 'halted_fatal');

        // Turn acquisition now succeeds
        const recoveredTurn = await client2.request<{ ok: boolean }>({
          op: 'turn.acquire',
          actorId: 'w-agy-3',
          turnId: 't-agy-recovered',
        });
        assert.equal(recoveredTurn.ok, true);

        await client2.close();
      } finally {
        await server2.close();
        db2.close();
      }
    } finally {
      await server1.close().catch(() => {});
      db1.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('matches native agy-cli, delegate:agy, and default-model actors when halting pool:agy or delegate:agy (interrupts siblings + blocks tryAcquireTurn)', async () => {
    // Unit verification of actorEngineCandidates across native agy-cli, delegate:agy, and null-model inheriting LEAF_DEFAULT_MODEL
    const nativeCands = actorEngineCandidates('agy-cli/gemini-4-neon', null);
    assert.ok(nativeCands.includes('pool:agy'));
    assert.ok(nativeCands.includes('delegate:agy'));
    assert.ok(!nativeCands.some((c) => c.startsWith('api:')));
    assert.ok(nativeCands.includes('agy-cli'));

    const delegateCands = actorEngineCandidates('delegate:agy', null);
    assert.ok(delegateCands.includes('pool:agy'));
    assert.ok(delegateCands.includes('delegate:agy'));
    assert.ok(!delegateCands.some((c) => c.startsWith('api:')));
    assert.ok(delegateCands.includes('agy-cli'));

    const defaultNullCands = actorEngineCandidates(null, 'agy-cli/gemini-4-neon');
    assert.ok(defaultNullCands.includes('pool:agy'));
    assert.ok(defaultNullCands.includes('delegate:agy'));

    const otherCands = actorEngineCandidates('google/gemini-2.5-pro', 'agy-cli/gemini-4-neon');
    assert.ok(!otherCands.includes('pool:agy'));
    assert.ok(!otherCands.includes('delegate:agy'));

    // End-to-end KernelServer test with LEAF_DEFAULT_MODEL=agy-cli/gemini-4-neon
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-agy-pool-halt-'));
    const db = openKernelDb(path.join(tmp, 'state.db'));
    const sock = path.join(tmp, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      tracesDir: path.join(tmp, 'traces'),
      env: { ...process.env, LEAF_DEFAULT_MODEL: 'agy-cli/gemini-4-neon' },
    });

    try {
      await server.start();
      const admin = new KernelClient(sock);
      const sibNative = new KernelClient(sock);
      const sibDelegate = new KernelClient(sock);
      const sibDefault = new KernelClient(sock);
      const sibClaude = new KernelClient(sock);
      await Promise.all([
        admin.connect(),
        sibNative.connect(),
        sibDelegate.connect(),
        sibDefault.connect(),
        sibClaude.connect(),
      ]);

      const notifiesNative: KernelNotify[] = [];
      const notifiesDelegate: KernelNotify[] = [];
      const notifiesDefault: KernelNotify[] = [];
      const notifiesClaude: KernelNotify[] = [];
      sibNative.onNotify((n) => notifiesNative.push(n));
      sibDelegate.onNotify((n) => notifiesDelegate.push(n));
      sibDefault.onNotify((n) => notifiesDefault.push(n));
      sibClaude.onNotify((n) => notifiesClaude.push(n));

      for (const actor of [
        { id: 'w-trip', kind: 'worker' as const, name: 'trip', model: 'agy-cli/gemini-4-neon', status: 'idle' },
        { id: 'w-native', kind: 'worker' as const, name: 'native', model: 'agy-cli/gemini-4-neon', status: 'idle' },
        { id: 'w-delegate', kind: 'worker' as const, name: 'delegate', model: 'delegate:agy', status: 'idle' },
        { id: 'w-default-null', kind: 'worker' as const, name: 'default-null', model: null, status: 'idle' },
        { id: 'w-waiting-new', kind: 'worker' as const, name: 'waiting-new', model: null, status: 'idle' },
        { id: 'w-claude', kind: 'worker' as const, name: 'claude', model: 'delegate:claude', status: 'idle' },
      ]) {
        await admin.request({ op: 'actor.upsert', actor });
      }

      assert.equal((await admin.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'w-trip', turnId: 't-trip' })).ok, true);
      const acqNative = await sibNative.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w-native', turnId: 't-native' });
      assert.equal(acqNative.ok, true);
      assert.equal((await sibDelegate.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'w-delegate', turnId: 't-delegate' })).ok, true);
      assert.equal((await sibDefault.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'w-default-null', turnId: 't-default' })).ok, true);
      assert.equal((await sibClaude.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'w-claude', turnId: 't-claude' })).ok, true);

      // Native agy-cli 403 halts engine "pool:agy" -> must interrupt native, delegate:agy, and default-null siblings, NOT delegate:claude
      const haltPool = await admin.request<{
        engine: string;
        state: string;
        siblingActorIds: string[];
      }>({
        op: 'engine.halt',
        engine: 'pool:agy',
        reason: 'HTTP 403 Forbidden',
        errorCode: 'ACCOUNT_FATAL_403',
        trippedByActor: 'w-trip',
      });
      assert.equal(haltPool.engine, 'pool:agy');
      assert.equal(haltPool.state, 'halted_fatal');
      assert.deepEqual([...haltPool.siblingActorIds].sort(), ['w-default-null', 'w-delegate', 'w-native']);

      await waitFor(() => notifiesNative.length > 0 && notifiesDelegate.length > 0 && notifiesDefault.length > 0);
      assert.equal(notifiesNative[0]!.event, 'interrupt');
      assert.equal(notifiesDelegate[0]!.event, 'interrupt');
      assert.equal(notifiesDefault[0]!.event, 'interrupt');
      assert.equal(notifiesClaude.length, 0);

      // New turn.acquire for null-model (default agy-cli), explicit agy-cli, and delegate:agy all return engine_halted_fatal
      const blockedNull = await admin.request<{ ok: boolean; reason: string; engine?: string }>({
        op: 'turn.acquire',
        actorId: 'w-waiting-new',
        turnId: 't-wait-1',
      });
      assert.equal(blockedNull.ok, false);
      assert.equal(blockedNull.reason, 'engine_halted_fatal');
      assert.equal(blockedNull.engine, 'pool:agy');

      await admin.request({
        op: 'turn.release',
        actorId: 'w-native',
        turnId: 't-native',
        leaseEpoch: acqNative.leaseEpoch,
      });
      const blockedNative = await admin.request<{ ok: boolean; reason: string }>({
        op: 'turn.acquire',
        actorId: 'w-native',
        turnId: 't-native-2',
      });
      assert.equal(blockedNative.ok, false);
      assert.equal(blockedNative.reason, 'engine_halted_fatal');

      // Reset pool:agy, then halt delegate:agy -> must ALSO block native agy-cli & default-null actors!
      await admin.request({ op: 'engine.reset', engine: 'pool:agy', reason: 'test-reset' });
      await admin.request({ op: 'actor.resume', actorId: 'w-waiting-new' });
      await admin.request({ op: 'actor.resume', actorId: 'w-native' });
      const haltDelegate = await admin.request<{ engine: string; siblingActorIds: string[] }>({
        op: 'engine.halt',
        engine: 'delegate:agy',
        reason: 'HTTP 403 Forbidden',
        errorCode: 'ACCOUNT_FATAL_403',
        trippedByActor: 'w-delegate',
      });
      assert.equal(haltDelegate.engine, 'delegate:agy');
      assert.ok(haltDelegate.siblingActorIds.includes('w-default-null'));
      assert.ok(haltDelegate.siblingActorIds.includes('w-trip'));

      const blockedNativeByDelegateHalt = await admin.request<{ ok: boolean; reason: string; engine?: string }>({
        op: 'turn.acquire',
        actorId: 'w-native',
        turnId: 't-native-3',
      });
      assert.equal(blockedNativeByDelegateHalt.ok, false);
      assert.equal(blockedNativeByDelegateHalt.reason, 'engine_halted_fatal');
      assert.equal(blockedNativeByDelegateHalt.engine, 'delegate:agy');

      await Promise.all([
        admin.close(),
        sibNative.close(),
        sibDelegate.close(),
        sibDefault.close(),
        sibClaude.close(),
      ]);
    } finally {
      await server.close().catch(() => {});
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('Per-Provider Independent Circuit Breaker (Kernel)', () => {
  it('canonicalizes provider keys orthogonally across CLI pools, delegates, generic CLI families, and unified API aliases', () => {
    assert.equal(resolveProviderCircuitKey('agy-cli/gemini-4-neon', null), 'pool:agy');
    assert.equal(resolveProviderCircuitKey('delegate:agy/gemini-4-neon', null), 'pool:agy');
    assert.equal(resolveProviderCircuitKey('oar-agy/gemini-4-neon', null), 'pool:agy');
    assert.equal(resolveProviderCircuitKey('pool:agy', null), 'pool:agy');

    assert.equal(resolveProviderCircuitKey('claude-cli/claude-opus-4-6', null), 'pool:claude');
    assert.equal(resolveProviderCircuitKey('delegate:claude', null), 'pool:claude');
    assert.equal(resolveProviderCircuitKey('codex-cli/gpt-5', null), 'pool:codex');
    assert.equal(resolveProviderCircuitKey('delegate:codex/gpt-5', null), 'pool:codex');
    assert.equal(resolveProviderCircuitKey('delegate:devin/astra-high', null), 'pool:devin');
    assert.equal(resolveProviderCircuitKey('devin-cli/astra-high', null), 'pool:devin');
    assert.equal(resolveProviderCircuitKey('oar-devin/astra-high', null), 'pool:devin');
    assert.equal(resolveProviderCircuitKey('opencode/gpt-5', null), 'pool:opencode');

    // Generic unknown CLI families normalize identically without hardcoding
    assert.equal(resolveProviderCircuitKey('delegate:cursor/composer', null), 'pool:cursor');
    assert.equal(resolveProviderCircuitKey('cursor-cli/composer', null), 'pool:cursor');
    assert.equal(resolveProviderCircuitKey('oar-cursor/composer', null), 'pool:cursor');
    assert.equal(resolveProviderCircuitKey('pool:cursor', null), 'pool:cursor');

    // Unified Google / Gemini / AI Studio HTTP API alias -> api:gemini
    assert.equal(resolveProviderCircuitKey('google/gemini-2.5-pro', null), 'api:gemini');
    assert.equal(resolveProviderCircuitKey('api:google', null), 'api:gemini');
    assert.equal(resolveProviderCircuitKey('aistudio/gemini-2.5-pro', null), 'api:gemini');
    assert.equal(resolveProviderCircuitKey('gemini/gemini-2.5-pro', null), 'api:gemini');
    assert.equal(resolveProviderCircuitKey('gemini-4-neon', null), 'api:gemini');

    assert.equal(resolveProviderCircuitKey('anthropic/claude-sonnet-4', null), 'api:anthropic');
    assert.equal(resolveProviderCircuitKey('openai/gpt-5', null), 'api:openai');
    assert.equal(resolveProviderCircuitKey('openai-compatible/qwen-3', null), 'api:openai-compatible');
    assert.equal(resolveProviderCircuitKey('claude-opus-4-6', null), 'api:anthropic');
    assert.equal(resolveProviderCircuitKey('gpt-5.2', null), 'api:openai');
    assert.equal(resolveProviderCircuitKey(null, null), 'default');
    assert.equal(normalizeProviderCircuitKey('  '), 'default');

    // P2: Prototype-chain keys must never match Object.prototype properties
    assert.equal(normalizeProviderCircuitKey('constructor'), 'constructor');
    assert.equal(normalizeProviderCircuitKey('toString'), 'tostring');
    assert.equal(normalizeProviderCircuitKey('api:constructor'), 'api:constructor');
    assert.equal(normalizeProviderCircuitKey('constructor/foo'), 'api:constructor');

    // Separate CLI channel vs direct API channel for the same vendor
    assert.notEqual(
      resolveProviderCircuitKey('claude-cli/claude-opus-4-6', null),
      resolveProviderCircuitKey('anthropic/claude-opus-4-6', null),
    );
    assert.notEqual(
      resolveProviderCircuitKey('agy-cli/gemini-4-neon', null),
      resolveProviderCircuitKey('google/gemini-2.5-pro', null),
    );

    // P1 #3: Bare-model actors running on a CLI runtime via settings.json resolve to pool:<cli>
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'proj1', kind: 'project', model: 'gemini-4-neon' },
        { settings: { projectRuntime: 'agy-cli' }, env: {} },
      ),
      'pool:agy',
    );
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-bare', kind: 'worker', model: 'gemini-4-neon' },
        { settings: { actorRuntimes: { 'w-bare': 'agy-cli' } }, env: {} },
      ),
      'pool:agy',
    );
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'agent1', kind: 'root', model: 'gpt-5.2' },
        { settings: { rootRuntime: 'codex-cli' }, env: {} },
      ),
      'pool:codex',
    );
  });

  it('P1 #3: TurnScheduler resolves bare-model actors on sibling settings.json CLI runtime to the same pool:<cli> key as delegate:<cli>', () => {
    const dir = makeTmpDir('leaf-i3710-settings-key-');
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ projectRuntime: 'agy-cli', actorRuntimes: { 'w-bare': 'agy-cli' } }),
    );
    const db = openKernelDb(path.join(dir, 'state.db'), { env: {} });
    const scheduler = new TurnScheduler(db, new SpendLedgerMap(), {
      env: {},
      providerCbThreshold: 2,
      providerCbPauseMs: 5_000,
      logStream: { write: () => {} },
    });
    try {
      const now = 1_000_000;
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, model, status, updated_at) VALUES ('w-bare', 'worker', 'Bare', 'gemini-4-neon', 'idle', ?)`)
        .run(now);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, model, status, updated_at) VALUES ('w-del', 'worker', 'Del', 'delegate:agy/gemini-4-neon', 'idle', ?)`)
        .run(now);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, model, status, updated_at) VALUES ('w-claude', 'worker', 'Cl', 'claude-cli/claude-opus-4-6', 'idle', ?)`)
        .run(now);

      assert.equal(scheduler.resolveActorProviderKey('w-bare'), 'pool:agy');
      assert.equal(scheduler.resolveActorProviderKey('w-del'), 'pool:agy');
      assert.equal(scheduler.resolveActorProviderKey('w-claude'), 'pool:claude');

      scheduler.quarantineActor('w-bare', { reason: 'HTTP 503 service_unavailable', faultDomain: 'provider_outage', now });
      const res2 = scheduler.quarantineActor('w-del', { reason: 'HTTP 503 service_unavailable', faultDomain: 'provider_outage', now: now + 10 });
      assert.equal(res2.provider, 'pool:agy');
      assert.equal(res2.providerCircuitOpen, true);
      assert.equal(scheduler.checkActorSchedulable('w-claude', now + 20), null);
    } finally {
      scheduler.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates Provider A (Gemini/agy-cli) outage without ever blocking Provider B/C/D (Claude, Codex, Devin, OpenAI-compat)', async () => {
    const dir = makeTmpDir('leaf-i3710-iso-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '3',
        LEAF_PROVIDER_CB_PAUSE_MS: '5000',
      },
      logStream: { write: () => {} },
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      const actors = [
        { id: 'agy-1', model: 'agy-cli/gemini-4-neon' },
        { id: 'agy-2', model: 'delegate:agy/gemini-4-neon' },
        { id: 'agy-3', model: 'agy-cli/gemini-4-neon' },
        { id: 'agy-healthy', model: 'agy-cli/gemini-4-neon' },
        { id: 'claude-1', model: 'claude-cli/claude-opus-4-6' },
        { id: 'codex-1', model: 'codex-cli/gpt-5' },
        { id: 'devin-1', model: 'delegate:devin/astra-high' },
        { id: 'oai-compat-1', model: 'openai-compatible/llama-3' },
      ];
      for (const a of actors) {
        await client.request({
          op: 'actor.upsert',
          actor: { id: a.id, kind: 'worker', name: a.id, model: a.model, status: 'idle', budgetCents: 1000 },
        });
      }

      for (const id of ['agy-1', 'agy-2']) {
        const res = await client.request<{ provider: string; circuitState: string; providerCircuitOpen: boolean }>({
          op: 'actor.quarantine',
          actorId: id,
          reason: 'HTTP 503 service_unavailable',
          fatal: false,
          backoffMs: 1000,
          faultDomain: 'provider_outage',
        });
        assert.equal(res.provider, 'pool:agy');
        assert.equal(res.circuitState, 'closed');
        assert.equal(res.providerCircuitOpen, false);
      }

      const tripped = await client.request<{
        provider: string;
        circuitState: string;
        providerCircuitOpen: boolean;
        failuresInWindow: number;
      }>({
        op: 'actor.quarantine',
        actorId: 'agy-3',
        reason: 'HTTP 503 service_unavailable',
        fatal: false,
        backoffMs: 1000,
        faultDomain: 'provider_outage',
      });
      assert.equal(tripped.provider, 'pool:agy');
      assert.equal(tripped.circuitState, 'open');
      assert.equal(tripped.providerCircuitOpen, true);
      assert.equal(tripped.failuresInWindow, 3);

      const blockedAgy = await client.request<{
        ok: boolean;
        reason?: string;
        provider?: string;
        circuitState?: string;
        retryAfterMs?: number;
      }>({
        op: 'turn.acquire',
        actorId: 'agy-healthy',
        turnId: 't-agy-blocked',
      });
      assert.equal(blockedAgy.ok, false);
      assert.equal(blockedAgy.reason, 'provider_circuit_open');
      assert.equal(blockedAgy.provider, 'pool:agy');
      assert.equal(blockedAgy.circuitState, 'open');
      assert.ok((blockedAgy.retryAfterMs ?? 0) > 0);

      for (const healthyId of ['claude-1', 'codex-1', 'devin-1', 'oai-compat-1']) {
        const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
          op: 'turn.acquire',
          actorId: healthyId,
          turnId: `t-${healthyId}`,
        });
        assert.equal(acq.ok, true, `healthy actor ${healthyId} on unrelated provider MUST NOT be blocked`);
        await client.request({
          op: 'turn.release',
          actorId: healthyId,
          turnId: `t-${healthyId}`,
          leaseEpoch: acq.leaseEpoch,
        });
      }

      const metrics = await client.request<{
        providerCircuitOpen: boolean;
        openProviderCircuits: string[];
        providerCircuits: Record<string, { state: string; failuresInWindow: number }>;
      }>({ op: 'scheduler.metrics' });
      assert.equal(metrics.providerCircuitOpen, true);
      assert.deepEqual(metrics.openProviderCircuits, ['pool:agy']);
      assert.equal(metrics.providerCircuits['pool:agy']?.state, 'open');
      assert.equal(metrics.providerCircuits['pool:claude'], undefined);

      const statusAll = await client.request<{
        engines: unknown[];
        providerCircuits: Array<{ provider: string; state: string }>;
      }>({ op: 'engine.status' });
      assert.ok(statusAll.providerCircuits.some((c) => c.provider === 'pool:agy' && c.state === 'open'));

      await client.request({ op: 'actor.resume', actorId: 'claude-1', resetCircuit: true });
      assert.equal(server.scheduler.isProviderCircuitOpen(Date.now(), 'pool:agy'), true);

      await client.request({ op: 'engine.reset', engine: 'pool:agy', reason: 'operator_verified' });
      assert.equal(server.scheduler.isProviderCircuitOpen(Date.now(), 'pool:agy'), false);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1 #4: classifies upstream connection-aborted / 5xx-aborted as provider_outage while strictly excluding benign user_abort & tool errors', () => {
    // Real upstream errors containing "aborted" / "cancelled" MUST NOT be masked as benign!
    const upstreamAbortedErrors = [
      'HTTP 503: upstream connection aborted',
      'ECONNRESET: read aborted',
      'Connection aborted',
      'ECONNABORTED: stream aborted by peer',
      'HTTP 502: bad_gateway request cancelled upstream',
    ];
    for (const reason of upstreamAbortedErrors) {
      assert.equal(classifyFaultDomain(reason), 'provider_outage', `expected provider_outage: ${reason}`);
      assert.equal(isProviderCircuitBreakerReason(reason), true, `expected CB-eligible: ${reason}`);
    }
    assert.equal(classifyFaultDomain('HTTP 429: request cancelled due to rate limit'), 'account_auth');
    assert.equal(isProviderCircuitBreakerReason('HTTP 429: request cancelled due to rate limit'), false);

    const benignReasons = [
      'user_abort',
      'abort_signal',
      'user_input_interrupt',
      'inbox_interrupt',
      'turn_cancelled',
      'cancelled by user',
      'Operation aborted',
      'tool_error: grep exited 1',
      'logical_tool_error: assertion failed',
      'tool_failed: file not found',
      'WORKTREE_REJECTED: read-only',
    ];
    for (const reason of benignReasons) {
      assert.equal(isProviderCircuitBreakerReason(reason), false, `must not trip CB: ${reason}`);
      assert.equal(classifyFaultDomain(reason), 'local_infra', `expected local_infra: ${reason}`);
    }

    const dir = makeTmpDir('leaf-i3710-benign-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const scheduler = new TurnScheduler(db, new SpendLedgerMap(), {
      providerCbThreshold: 2,
      providerCbWindowMs: 60_000,
      providerCbPauseMs: 5_000,
      logStream: { write: () => {} },
    });
    try {
      const now = 1_000_000;
      for (const id of ['g-1', 'g-2']) {
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, model, status, updated_at) VALUES (?, 'worker', ?, 'agy-cli/gemini-4-neon', 'idle', ?)`)
          .run(id, id, now);
      }
      for (let i = 0; i < benignReasons.length; i += 1) {
        const res = scheduler.quarantineActor('g-1', {
          reason: benignReasons[i]!,
          fatal: false,
          backoffMs: 10,
          faultDomain: 'provider_outage',
          countTowardsGlobalCb: true,
          now: now + i,
        });
        assert.equal(res.providerCircuitOpen, false, `benign reason tripped CB: ${benignReasons[i]}`);
        assert.equal(res.failuresInWindow, 0, `benign reason counted: ${benignReasons[i]}`);
      }
      assert.equal(scheduler.getProviderCircuitStatus('pool:agy', now + 100).state, 'closed');
    } finally {
      scheduler.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P0 #1 & P0 #2 & P2: uncommitted turn.release NEVER closes half_open; strict probe fencing blocks late pre-open/non-probe failures; committed completion closes cleanly', async () => {
    const dir = makeTmpDir('leaf-i3710-fencing-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '2',
        LEAF_PROVIDER_CB_PAUSE_MS: '120',
        LEAF_PROVIDER_CB_MAX_PAUSE_MS: '480',
      },
      logStream: { write: () => {} },
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      for (const [id, model] of [
        ['agy-a', 'agy-cli/gemini-4-neon'],
        ['agy-b', 'agy-cli/gemini-4-neon'],
        ['agy-probe', 'agy-cli/gemini-4-neon'],
        ['agy-other', 'agy-cli/gemini-4-neon'],
      ] as const) {
        await client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, model, status: 'idle', budgetCents: 10_000 },
        });
      }

      // 1) Trip pool:agy -> open (120ms)
      await client.request({
        op: 'actor.quarantine', actorId: 'agy-a', reason: 'HTTP 503 service_unavailable',
        fatal: false, backoffMs: 50, faultDomain: 'provider_outage',
      });
      const tripped = await client.request<{ circuitState: string; providerCircuitOpen: boolean }>({
        op: 'actor.quarantine', actorId: 'agy-b', reason: 'HTTP 503 service_unavailable',
        fatal: false, backoffMs: 50, faultDomain: 'provider_outage',
      });
      assert.equal(tripped.circuitState, 'open');
      assert.equal(tripped.providerCircuitOpen, true);

      // 2) Wait for cooldown expiry -> half_open
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:agy').state, 'half_open');
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:agy').consecutiveOpens, 1);

      // P0 #2a: Late pre-open actor.quarantine from agy-a (NOT holding active probe) MUST NOT re-open or bump consecutiveOpens!
      const lateQ = await client.request<{ circuitState: string; providerCircuitOpen: boolean }>({
        op: 'actor.quarantine', actorId: 'agy-a', reason: 'HTTP 503 late pre-open failure',
        fatal: false, backoffMs: 50, faultDomain: 'provider_outage',
      });
      assert.equal(lateQ.circuitState, 'half_open');
      assert.equal(lateQ.providerCircuitOpen, false);
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:agy').consecutiveOpens, 1);

      // 3) P0 #1: agy-probe acquires half_open probe and exits via plain turn.release (e.g. inbox_empty) -> MUST stay half_open & release probe!
      const probeEmpty = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire', actorId: 'agy-probe', turnId: 't-empty-release',
      });
      assert.equal(probeEmpty.ok, true);
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:agy').probeActorId, 'agy-probe');

      // P0 #2b: Non-probe actor failure while agy-probe holds active probe MUST NOT re-open or wipe agy-probe!
      const nonProbeFail = await client.request<{ circuitState: string; providerCircuitOpen: boolean }>({
        op: 'actor.quarantine', actorId: 'agy-b', reason: 'HTTP 503 unrelated late failure',
        fatal: false, backoffMs: 50, faultDomain: 'provider_outage',
      });
      assert.equal(nonProbeFail.circuitState, 'half_open');
      assert.equal(nonProbeFail.providerCircuitOpen, false);
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:agy').probeActorId, 'agy-probe');

      // Plain uncommitted turn.release (outcome: 'released') MUST NOT close half_open!
      await client.request({
        op: 'turn.release', actorId: 'agy-probe', turnId: 't-empty-release', leaseEpoch: probeEmpty.leaseEpoch,
      });
      const afterPlainRelease = server.scheduler.getProviderCircuitStatus('pool:agy');
      assert.equal(afterPlainRelease.state, 'half_open', 'uncommitted turn.release MUST NOT close half_open');
      assert.equal(afterPlainRelease.probeActorId, null, 'turn.release must cleanly free the probe slot');

      // 4) Next probe fails with provider outage -> re-opens with 2x exponential backoff (240ms)!
      const probeFail = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire', actorId: 'agy-probe', turnId: 't-probe-fail',
      });
      assert.equal(probeFail.ok, true);
      await client.request({
        op: 'turn.release',
        actorId: 'agy-probe',
        turnId: 't-probe-fail',
        leaseEpoch: probeFail.leaseEpoch,
        outcome: 'failed',
        failureReason: 'HTTP 503: upstream connection aborted',
      });
      const afterProbeFail = server.scheduler.getProviderCircuitStatus('pool:agy');
      assert.equal(afterProbeFail.state, 'open');
      assert.equal(afterProbeFail.consecutiveOpens, 2);
      assert.ok(afterProbeFail.retryAfterMs > 120 && afterProbeFail.retryAfterMs <= 240);

      // 5) Wait past 240ms cooldown -> half_open -> probe commits via boundary.commit(completed) -> closes to closed!
      await new Promise((r) => setTimeout(r, 270));
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:agy').state, 'half_open');

      const probeWin = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire', actorId: 'agy-probe', turnId: 't-probe-win',
      });
      assert.equal(probeWin.ok, true);
      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agy-probe',
          turnId: 't-probe-win',
          leaseEpoch: probeWin.leaseEpoch,
          actorStatus: 'idle',
          idempotencyKey: 'idem-probe-win',
          turnAttemptSettlement: { status: 'completed' },
        },
      });
      await client.request({
        op: 'turn.release', actorId: 'agy-probe', turnId: 't-probe-win', leaseEpoch: probeWin.leaseEpoch,
      });

      const afterCommit = server.scheduler.getProviderCircuitStatus('pool:agy');
      assert.equal(afterCommit.state, 'closed', 'committed completed probe MUST close half_open');
      assert.equal(afterCommit.consecutiveOpens, 0);
      assert.equal(afterCommit.probeActorId, null);

      // Concurrent actors on pool:agy now acquire freely
      const c1 = await client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'agy-probe', turnId: 't-c1' });
      const c2 = await client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'agy-other', turnId: 't-c2' });
      assert.equal(c1.ok, true);
      assert.equal(c2.ok, true);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2: direct non-RPC releaseTurn frees probe synchronously and restoreTurnAfterRecoveryRollback re-claims probe', () => {
    const dir = makeTmpDir('leaf-i3710-p2-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const scheduler = new TurnScheduler(db, new SpendLedgerMap(), {
      providerCbThreshold: 1,
      providerCbPauseMs: 500,
      logStream: { write: () => {} },
    });
    try {
      const t0 = 5_000_000;
      for (const id of ['a1', 'a2']) {
        db.raw
          .prepare(`INSERT INTO actors (id, kind, name, model, status, updated_at) VALUES (?, 'worker', ?, 'agy-cli/gemini-4-neon', 'idle', ?)`)
          .run(id, id, t0);
      }

      // Trip open -> advance past cooldown -> late pre-open failure transitions to half_open without re-opening
      scheduler.quarantineActor('a1', { reason: 'HTTP 503', faultDomain: 'provider_outage', backoffMs: 10, now: t0 });
      const lateAfterExpiry = scheduler.quarantineActor('a1', { reason: 'HTTP 503 late', faultDomain: 'provider_outage', backoffMs: 10, now: t0 + 600 });
      assert.equal(lateAfterExpiry.circuitState, 'half_open');
      assert.equal(lateAfterExpiry.providerCircuitOpen, false);

      // Acquire probe on a2 -> direct non-RPC releaseTurn frees probe immediately for a1!
      const p1 = scheduler.tryAcquireTurn('a2', 't1', 'conn:1', t0 + 620);
      assert.equal(p1.ok, true);
      if (p1.ok) {
        // Test disconnect detach + rollback restores probe ownership cleanly
        const detached = scheduler.detachTurnForDisconnectRecovery('a2', 'conn:1', p1.leaseEpoch);
        assert.ok(detached);
        assert.equal(scheduler.getProviderCircuitStatus('pool:agy', t0 + 625).probeActorId, null);
        scheduler.restoreTurnAfterRecoveryRollback(detached!);
        assert.equal(scheduler.getProviderCircuitStatus('pool:agy', t0 + 626).probeActorId, 'a2');

        // Direct non-RPC releaseTurn frees probe immediately
        scheduler.releaseTurn('a2', 't1', t0 + 630, p1.leaseEpoch);
        assert.equal(scheduler.getProviderCircuitStatus('pool:agy', t0 + 630).probeActorId, null);
      }

      // a1 can immediately claim the half_open probe without stalling
      const p2 = scheduler.tryAcquireTurn('a1', 't2', 'conn:1', t0 + 635);
      assert.equal(p2.ok, true);
      assert.equal(scheduler.getProviderCircuitStatus('pool:agy', t0 + 635).probeActorId, 'a1');
    } finally {
      scheduler.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ProviderCircuitBreaker rejects stale/wrong-epoch probe settlements and caps exponential backoff', () => {
    const breaker = new ProviderCircuitBreaker({
      threshold: 1,
      windowMs: 60_000,
      basePauseMs: 1_000,
      maxPauseMs: 4_000,
      probeTimeoutMs: 10_000,
      logStream: { write: () => {} },
    });
    try {
      const t0 = 9_000_000;
      breaker.recordFailure('api:google', 'a1', 'HTTP 503', 0, t0);
      assert.equal(breaker.getSnapshot('api:gemini', t0).state, 'open');

      const acc = breaker.checkAccess('api:gemini', 'a2', t0 + 1_100);
      assert.equal(acc.allowed, true);
      assert.equal(acc.state, 'half_open');
      assert.equal(breaker.claimProbe('api:gemini', 'a2', 't-2', 7, t0 + 1_100), true);

      // Wrong epoch or wrong actor MUST NOT close or re-open!
      assert.equal(breaker.recordSuccess('api:gemini', t0 + 1_150, { actorId: 'a2', turnId: 't-2', leaseEpoch: 6 }), false);
      assert.equal(breaker.recordSuccess('api:gemini', t0 + 1_150, { actorId: 'a1', turnId: 't-2', leaseEpoch: 7 }), false);
      assert.equal(breaker.getSnapshot('api:gemini', t0 + 1_150).state, 'half_open');

      const wrongFail = breaker.recordFailure('api:gemini', 'a2', 'HTTP 503', 0, t0 + 1_160, {
        probe: { actorId: 'a2', turnId: 't-2', leaseEpoch: 6 },
      });
      assert.equal(wrongFail.tripped, false);
      assert.equal(wrongFail.state, 'half_open');

      // Exact matching probe failure re-opens with 2x backoff (2000ms), then 4000ms, then capped at 4000ms
      const r2 = breaker.recordFailure('api:gemini', 'a2', 'HTTP 503', 0, t0 + 1_200, {
        probe: { actorId: 'a2', turnId: 't-2', leaseEpoch: 7 },
      });
      assert.equal(r2.tripped, true);
      assert.equal(r2.retryAfterMs, 2_000);

      breaker.checkAccess('api:gemini', 'a2', t0 + 3_300);
      breaker.claimProbe('api:gemini', 'a2', 't-3', 8, t0 + 3_300);
      const r3 = breaker.recordFailure('api:gemini', 'a2', 'HTTP 503', 0, t0 + 3_310, {
        probe: { actorId: 'a2', turnId: 't-3', leaseEpoch: 8 },
      });
      assert.equal(r3.retryAfterMs, 4_000);

      breaker.checkAccess('api:gemini', 'a2', t0 + 7_400);
      breaker.claimProbe('api:gemini', 'a2', 't-4', 9, t0 + 7_400);
      const r4 = breaker.recordFailure('api:gemini', 'a2', 'HTTP 503', 0, t0 + 7_410, {
        probe: { actorId: 'a2', turnId: 't-4', leaseEpoch: 9 },
      });
      assert.equal(r4.consecutiveOpens, 4);
      assert.equal(r4.retryAfterMs, 4_000, 'exponential backoff must cap at maxPauseMs');
    } finally {
      breaker.close();
    }
  });

  it('Round-2 P1: boundary.commit(failed) + turn.release(failed) + actor.quarantine in closed state counts each failed turn exactly 1x (zero 2x amplification)', async () => {
    const dir = makeTmpDir('leaf-i3710-no-2x-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '5',
        LEAF_PROVIDER_CB_PAUSE_MS: '5000',
      },
      logStream: { write: () => {} },
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      for (let i = 1; i <= 5; i += 1) {
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: `w-amp-${i}`,
            kind: 'worker',
            name: `w-amp-${i}`,
            model: 'agy-cli/gemini-4-neon',
            status: 'idle',
            budgetCents: 10_000,
          },
        });
      }

      // Simulate 4 full failed provider-outage turns: turn.acquire -> boundary.commit(failed, HTTP 503) -> turn.release(failed, HTTP 503) -> actor.quarantine(HTTP 503).
      // Each turn MUST increment failuresInWindow by exactly 1 (total 4, NOT 8 or 12), so threshold=5 does NOT trip yet!
      for (let i = 1; i <= 4; i += 1) {
        const actorId = `w-amp-${i}`;
        const turnId = `t-amp-${i}`;
        const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
          op: 'turn.acquire',
          actorId,
          turnId,
        });
        assert.equal(acq.ok, true);

        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId,
            turnId,
            leaseEpoch: acq.leaseEpoch,
            actorStatus: 'idle',
            idempotencyKey: `idem-amp-${i}`,
            turnAttemptSettlement: { status: 'failed', failureReason: 'HTTP 503 service_unavailable' },
          },
        });
        await client.request({
          op: 'turn.release',
          actorId,
          turnId,
          leaseEpoch: acq.leaseEpoch,
          outcome: 'failed',
          failureReason: 'HTTP 503 service_unavailable',
        });

        // Before actor.quarantine: boundary.commit(failed) + turn.release(failed) MUST NOT have incremented closed failuresInWindow
        assert.equal(
          server.scheduler.getProviderCircuitStatus('pool:agy').failuresInWindow,
          i - 1,
          `closed boundary.commit/turn.release must not pre-increment failuresInWindow on turn ${i}`,
        );

        const qRes = await client.request<{
          failuresInWindow: number;
          providerCircuitOpen: boolean;
          circuitState: string;
        }>({
          op: 'actor.quarantine',
          actorId,
          reason: 'HTTP 503 service_unavailable',
          fatal: false,
          backoffMs: 1000,
          countTowardsGlobalCb: true,
        });
        assert.equal(qRes.failuresInWindow, i, `expected exact 1x count=${i} on turn ${i}`);
        assert.equal(qRes.providerCircuitOpen, false, `must not trip threshold=5 at failure ${i}`);
        assert.equal(qRes.circuitState, 'closed');
      }

      // 5th failed turn trips threshold=5 cleanly!
      const acq5 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w-amp-5',
        turnId: 't-amp-5',
      });
      assert.equal(acq5.ok, true);
      await client.request({
        op: 'turn.release',
        actorId: 'w-amp-5',
        turnId: 't-amp-5',
        leaseEpoch: acq5.leaseEpoch,
        outcome: 'failed',
        failureReason: 'HTTP 503 service_unavailable',
      });
      const q5 = await client.request<{
        failuresInWindow: number;
        providerCircuitOpen: boolean;
        circuitState: string;
      }>({
        op: 'actor.quarantine',
        actorId: 'w-amp-5',
        reason: 'HTTP 503 service_unavailable',
        fatal: false,
        backoffMs: 1000,
        countTowardsGlobalCb: true,
      });
      assert.equal(q5.failuresInWindow, 5);
      assert.equal(q5.providerCircuitOpen, true);
      assert.equal(q5.circuitState, 'open');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1a/1b: same-batch GroupCommitQueue probe settlement never stalls half_open, never drops re-open, blocks same-actor probe hijack, and preserves rollback symmetry', async () => {
    const dir = makeTmpDir('leaf-i3710-same-batch-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 30,
      idleSweepIntervalMs: 0,
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '1',
        LEAF_PROVIDER_CB_PAUSE_MS: '100',
        LEAF_PROVIDER_CB_MAX_PAUSE_MS: '400',
      },
      logStream: { write: () => {} },
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    const waitForHalfOpen = async (provider: string, maxMs = 1000) => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        if (server.scheduler.getProviderCircuitStatus(provider).state === 'half_open') return;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(server.scheduler.getProviderCircuitStatus(provider).state, 'half_open');
    };

    try {
      for (const id of ['batch-a', 'batch-b', 'batch-stale']) {
        await client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, model: 'agy-cli/gemini-4-neon', status: 'idle', budgetCents: 10_000 },
        });
      }

      // --- 1a(i): same-batch boundary.commit(completed) + turn.release(released) MUST close half_open -> closed ---
      await client.request({
        op: 'actor.quarantine', actorId: 'batch-b', reason: 'HTTP 503 service_unavailable',
        fatal: false, backoffMs: 10, faultDomain: 'provider_outage',
      });
      await waitForHalfOpen('pool:agy');

      const acq1 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire', actorId: 'batch-a', turnId: 't-1a-complete',
      });
      assert.equal(acq1.ok, true);

      const batchesBefore1 = server.queue.getMetrics().totalBatches;
      await Promise.all([
        client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'batch-a',
            turnId: 't-1a-complete',
            leaseEpoch: acq1.leaseEpoch,
            actorStatus: 'idle',
            idempotencyKey: 'idem-1a-complete',
            turnAttemptSettlement: { status: 'completed' },
          },
        }),
        client.request({
          op: 'turn.release',
          actorId: 'batch-a',
          turnId: 't-1a-complete',
          leaseEpoch: acq1.leaseEpoch,
          outcome: 'released',
        }),
      ]);
      assert.equal(
        server.queue.getMetrics().totalBatches - batchesBefore1,
        1,
        'boundary.commit + turn.release must execute in the same GroupCommitQueue batch',
      );
      const snapAfterComplete = server.scheduler.getProviderCircuitStatus('pool:agy');
      assert.equal(snapAfterComplete.state, 'closed', 'same-batch boundary.commit(completed) + turn.release(released) must close half_open');
      assert.equal(snapAfterComplete.probeActorId, null);

      // --- 1a(ii): same-batch boundary.commit(failed, HTTP 503) + turn.release(released) MUST re-open half_open -> open ---
      await client.request({
        op: 'actor.quarantine', actorId: 'batch-b', reason: 'HTTP 503 service_unavailable',
        fatal: false, backoffMs: 10, faultDomain: 'provider_outage',
      });
      await waitForHalfOpen('pool:agy');

      const acq2 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire', actorId: 'batch-a', turnId: 't-1a-fail-boundary',
      });
      assert.equal(acq2.ok, true);

      const batchesBefore2 = server.queue.getMetrics().totalBatches;
      await Promise.all([
        client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'batch-a',
            turnId: 't-1a-fail-boundary',
            leaseEpoch: acq2.leaseEpoch,
            actorStatus: 'idle',
            idempotencyKey: 'idem-1a-fail-boundary',
            turnAttemptSettlement: { status: 'failed', failureReason: 'HTTP 503 service_unavailable' },
          },
        }),
        client.request({
          op: 'turn.release',
          actorId: 'batch-a',
          turnId: 't-1a-fail-boundary',
          leaseEpoch: acq2.leaseEpoch,
          outcome: 'released',
        }),
      ]);
      assert.equal(server.queue.getMetrics().totalBatches - batchesBefore2, 1);
      const snapAfterFailBoundary = server.scheduler.getProviderCircuitStatus('pool:agy');
      assert.equal(snapAfterFailBoundary.state, 'open', 'same-batch boundary.commit(failed) + turn.release(released) must re-open');
      assert.equal(snapAfterFailBoundary.consecutiveOpens, 2);

      // Reset to clean state for next sub-case
      await client.request({ op: 'engine.reset', engine: 'pool:agy', reason: 'test_reset' });

      // --- 1a(iii): same-batch actor.quarantine(HTTP 503) + turn.release(released) MUST re-open half_open -> open ---
      await client.request({
        op: 'actor.quarantine', actorId: 'batch-b', reason: 'HTTP 503 service_unavailable',
        fatal: false, backoffMs: 10, faultDomain: 'provider_outage',
      });
      await waitForHalfOpen('pool:agy');

      const acq3 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire', actorId: 'batch-a', turnId: 't-1a-quarantine',
      });
      assert.equal(acq3.ok, true);

      const batchesBefore3 = server.queue.getMetrics().totalBatches;
      const [qRes3] = await Promise.all([
        client.request<{ circuitState: string; providerCircuitOpen: boolean }>({
          op: 'actor.quarantine',
          actorId: 'batch-a',
          reason: 'HTTP 503 service_unavailable',
          fatal: false,
          backoffMs: 10,
          faultDomain: 'provider_outage',
        }),
        client.request({
          op: 'turn.release',
          actorId: 'batch-a',
          turnId: 't-1a-quarantine',
          leaseEpoch: acq3.leaseEpoch,
          outcome: 'released',
        }),
      ]);
      assert.equal(server.queue.getMetrics().totalBatches - batchesBefore3, 1);
      assert.equal(qRes3.circuitState, 'open');
      assert.equal(qRes3.providerCircuitOpen, true);
      const snapAfterQuarantine = server.scheduler.getProviderCircuitStatus('pool:agy');
      assert.equal(snapAfterQuarantine.state, 'open', 'same-batch actor.quarantine + turn.release(released) must re-open');
      assert.equal(snapAfterQuarantine.consecutiveOpens, 2);

      await client.request({ op: 'engine.reset', engine: 'pool:agy', reason: 'test_reset' });
      server.scheduler.clearQuarantine('batch-a');

      // --- 1b: same-batch turn.release(failed, HTTP 503) + same-actor turn.acquire(T2) MUST reject T2 and re-open ---
      await client.request({
        op: 'actor.quarantine', actorId: 'batch-b', reason: 'HTTP 503 service_unavailable',
        fatal: false, backoffMs: 10, faultDomain: 'provider_outage',
      });
      await waitForHalfOpen('pool:agy');

      const acq4 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire', actorId: 'batch-a', turnId: 't-1b-first',
      });
      assert.equal(acq4.ok, true);

      const batchesBefore4 = server.queue.getMetrics().totalBatches;
      const [relRes4, acqHijack] = await Promise.all([
        client.request<{ released: boolean }>({
          op: 'turn.release',
          actorId: 'batch-a',
          turnId: 't-1b-first',
          leaseEpoch: acq4.leaseEpoch,
          outcome: 'failed',
          failureReason: 'HTTP 503 service_unavailable',
        }),
        client.request<{ ok: boolean; reason?: string; circuitState?: string }>({
          op: 'turn.acquire',
          actorId: 'batch-a',
          turnId: 't-1b-hijack',
        }),
      ]);
      assert.equal(server.queue.getMetrics().totalBatches - batchesBefore4, 1);
      assert.equal(relRes4.released, true);
      assert.equal(acqHijack.ok, false, 'same-batch acquire on same actor MUST NOT overwrite unsettled probe');
      assert.equal(acqHijack.reason, 'provider_circuit_open');
      assert.equal(acqHijack.circuitState, 'half_open');
      const snapAfterHijackAttempt = server.scheduler.getProviderCircuitStatus('pool:agy');
      assert.equal(snapAfterHijackAttempt.state, 'open', 'T1 failure settlement must still re-open circuit cleanly');
      assert.equal(snapAfterHijackAttempt.consecutiveOpens, 2);
      assert.equal(server.scheduler.getActiveTurn('batch-a'), undefined);

      // --- Rollback + fallback symmetry: same-batch boundary.commit(completed) + turn.release(released) + failing STALE boundary ---
      await client.request({ op: 'engine.reset', engine: 'pool:agy', reason: 'test_reset' });
      await client.request({
        op: 'actor.quarantine', actorId: 'batch-b', reason: 'HTTP 503 service_unavailable',
        fatal: false, backoffMs: 10, faultDomain: 'provider_outage',
      });
      await waitForHalfOpen('pool:agy');

      const acq5 = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire', actorId: 'batch-a', turnId: 't-rollback-win',
      });
      assert.equal(acq5.ok, true);

      const fallbackBefore = server.queue.getMetrics().fallbackRetries;
      const [bc5, rel5, staleErr] = await Promise.all([
        client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'batch-a',
            turnId: 't-rollback-win',
            leaseEpoch: acq5.leaseEpoch,
            actorStatus: 'idle',
            idempotencyKey: 'idem-rollback-win',
            turnAttemptSettlement: { status: 'completed' },
          },
        }),
        client.request({
          op: 'turn.release',
          actorId: 'batch-a',
          turnId: 't-rollback-win',
          leaseEpoch: acq5.leaseEpoch,
          outcome: 'released',
        }),
        client
          .request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'batch-stale',
              expectedSyncSeq: 0,
              actorStatus: 'idle',
              idempotencyKey: 'idem-force-stale',
            },
          })
          .then(
            () => null,
            (err) => err as Error & { code?: string },
          ),
      ]);
      assert.ok(bc5);
      assert.ok(rel5);
      assert.ok(staleErr, 'sibling STALE commit should fail and trigger batch rollback + fallback');
      assert.ok(server.queue.getMetrics().fallbackRetries > fallbackBefore, 'batch must have exercised fallback retry');
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:agy').state, 'closed');
      assert.equal(server.scheduler.getProviderCircuitStatus('pool:agy').probeActorId, null);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2a & 2c: normalizes cli:<family> aliases, prioritizes http-api apiProviderHint over model prefix, and maps in-process-mock to mock', () => {
    // 2a: cli:<family> capability format -> pool:<family>
    assert.equal(normalizeProviderCircuitKey('cli:agy'), 'pool:agy');
    assert.equal(normalizeProviderCircuitKey('cli:agy-cli'), 'pool:agy');
    assert.equal(normalizeProviderCircuitKey('cli:agy/gemini-4-neon'), 'pool:agy');
    assert.equal(normalizeProviderCircuitKey('cli:claude-code'), 'pool:claude');
    assert.equal(normalizeProviderCircuitKey('cli:codex-exec'), 'pool:codex');
    assert.equal(normalizeProviderCircuitKey('cli:devin'), 'pool:devin');
    assert.equal(normalizeProviderCircuitKey('cli:'), 'default');

    // 2c: http-api respects plan.apiProviderHint before falling back to effectiveModel
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-or-1', kind: 'worker', model: 'claude-opus-4-6' },
        { env: { LEAF_MODEL_PROVIDER: 'openrouter' } },
      ),
      'api:openrouter',
    );
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-or-2', kind: 'worker', model: 'api:anthropic/claude-opus-4-6' },
        { env: { LEAF_MODEL_PROVIDER: 'openrouter' } },
      ),
      'api:openrouter',
    );
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-direct', kind: 'worker', model: 'claude-opus-4-6' },
        { env: {} },
      ),
      'api:anthropic',
    );
    // Explicit CLI prefixes (including non-builtin CLI families & pool:/cli: prefixes) still beat LEAF_MODEL_PROVIDER
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-cli', kind: 'worker', model: 'agy-cli/gemini-4-neon' },
        { env: { LEAF_MODEL_PROVIDER: 'openrouter' } },
      ),
      'pool:agy',
    );
    const nonBuiltinCliCases: ReadonlyArray<readonly [string, string]> = [
      ['devin-cli/astra-high', 'pool:devin'],
      ['oar-devin/astra-high', 'pool:devin'],
      ['cursor-cli/composer', 'pool:cursor'],
      ['pool:agy/gemini-4-neon', 'pool:agy'],
      ['cli:agy/gemini-4-neon', 'pool:agy'],
    ];
    for (const [model, expected] of nonBuiltinCliCases) {
      assert.equal(
        resolveActorProviderCircuitKey({ id: 'w-ext-cli', kind: 'worker', model }, { env: {} }),
        expected,
        `expected ${model} (env={}) -> ${expected}`,
      );
      assert.equal(
        resolveActorProviderCircuitKey(
          { id: 'w-ext-cli', kind: 'worker', model },
          { env: { LEAF_MODEL_PROVIDER: 'openrouter' } },
        ),
        expected,
        `expected ${model} (LEAF_MODEL_PROVIDER=openrouter) -> ${expected}`,
      );
    }

    // 2c: in-process-mock always resolves to 'mock'
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-mock-1', kind: 'worker', model: 'claude-opus-4-6' },
        { env: { LEAF_MODEL_PROVIDER: 'mock' } },
      ),
      'mock',
    );
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-mock-2', kind: 'worker', model: 'claude-opus-4-6' },
        { env: { LEAF_TEST_FORCE_DRIVER: 'mock' } },
      ),
      'mock',
    );
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-mock-3', kind: 'worker', model: null },
        { env: { LEAF_MODEL_PROVIDER: 'mock' } },
      ),
      'mock',
    );
    assert.equal(
      resolveActorProviderCircuitKey(
        { id: 'w-mock-4', kind: 'worker', model: 'mock/leaf-agent' },
        { env: {} },
      ),
      'mock',
    );
  });

  it('3a/3b/3c: quarantineActor preserves providerOutage on longer quarantine, reuses active.providerKey mid-probe, and close() blocks post-close timers', async () => {
    const dir = makeTmpDir('leaf-i3710-p2-fixes-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const scheduler = new TurnScheduler(db, new SpendLedgerMap(), {
      env: {},
      providerCbThreshold: 1,
      providerCbPauseMs: 500,
      logStream: { write: () => {} },
    });

    try {
      const t0 = 8_000_000;
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, model, status, updated_at) VALUES ('root', 'root', 'Master', 'agy-cli/gemini-4-neon', 'idle', ?)`)
        .run(t0);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, model, status, updated_at) VALUES ('w-probe', 'worker', 'Probe', 'agy-cli/gemini-4-neon', 'idle', ?)`)
        .run(t0);

      // --- 3a: long HTTP 503 quarantine on root + shorter non-provider quarantine must preserve providerOutage=true ---
      scheduler.quarantineActor('root', {
        reason: 'HTTP 503 service_unavailable',
        faultDomain: 'provider_outage',
        backoffMs: 60_000,
        now: t0,
      });
      scheduler.quarantineActor('root', {
        reason: 'tool_error: grep exited 1',
        backoffMs: 5_000,
        now: t0 + 50,
      });
      // Still quarantined while circuit is open
      assert.equal(scheduler.checkActorSchedulable('root', t0 + 100)?.ok, false);
      // Circuit recovers (half_open) at t0 + 600 -> Root's providerOutage quarantine MUST be cleared!
      const schedAfterRecovery = scheduler.checkActorSchedulable('root', t0 + 600);
      assert.equal(schedAfterRecovery, null, 'Root must not stay stuck in HTTP 503 quarantine after circuit recovers');

      // Reverse 3a check: long non-provider quarantine + shorter provider outage must keep providerOutage=false
      scheduler.resetProviderCircuit(undefined, 'pool:agy');
      scheduler.quarantineActor('root', {
        reason: 'client_400_non_retryable',
        faultDomain: 'session_client',
        backoffMs: 60_000,
        now: t0 + 1_000,
      });
      scheduler.quarantineActor('root', {
        reason: 'HTTP 503 service_unavailable',
        faultDomain: 'provider_outage',
        backoffMs: 5_000,
        now: t0 + 1_050,
      });
      scheduler.resetProviderCircuit(undefined, 'pool:agy');
      const stillQuarantined = scheduler.checkActorSchedulable('root', t0 + 1_100);
      assert.equal(stillQuarantined?.ok, false);
      assert.equal(stillQuarantined && !stillQuarantined.ok ? stillQuarantined.reason : '', 'actor_quarantined');
      scheduler.clearQuarantine('root');

      // --- 3b: mid-probe model change still settles/releases active.providerKey instead of leaking old probe ---
      scheduler.quarantineActor('root', {
        reason: 'HTTP 503 service_unavailable',
        faultDomain: 'provider_outage',
        backoffMs: 10,
        now: t0 + 2_000,
      });
      const probeAcq1 = scheduler.tryAcquireTurn('w-probe', 't-mid-1', 'conn:1', t0 + 2_600);
      assert.equal(probeAcq1.ok, true);
      assert.equal(scheduler.getProviderCircuitStatus('pool:agy', t0 + 2_600).probeActorId, 'w-probe');

      // Change actor's model in DB mid-probe to claude-cli
      db.raw.prepare(`UPDATE actors SET model = 'claude-cli/claude-opus-4-6' WHERE id = 'w-probe'`).run();
      // P2-1: Same-turn reconnect mid-probe after model change MUST preserve existing.providerKey ('pool:agy') and advance probe epoch cleanly!
      const reconn = scheduler.tryAcquireTurn('w-probe', 't-mid-1', 'conn:2', t0 + 2_605);
      assert.equal(reconn.ok, true);
      assert.equal(scheduler.getActiveTurn('w-probe')?.providerKey, 'pool:agy');
      assert.equal(scheduler.getActiveTurn('w-probe')?.isCircuitProbe, true);
      assert.equal(scheduler.getProviderCircuitStatus('pool:agy', t0 + 2_605).probeActorId, 'w-probe');

      // P2-2: Blank/whitespace opts.provider must still fall back to active.providerKey ('pool:agy') and release its probe!
      const qNonProv = scheduler.quarantineActor('w-probe', {
        provider: '   ',
        reason: 'client_400_non_retryable',
        faultDomain: 'session_client',
        backoffMs: 10,
        now: t0 + 2_610,
      });
      assert.equal(qNonProv.provider, 'pool:agy');
      assert.equal(
        scheduler.getProviderCircuitStatus('pool:agy', t0 + 2_610).probeActorId,
        null,
        'mid-probe non-provider quarantine with blank provider must free original active.providerKey probe slot',
      );
      if (reconn.ok) {
        scheduler.releaseTurn('w-probe', 't-mid-1', t0 + 2_615, reconn.leaseEpoch);
      }
      scheduler.clearQuarantine('w-probe');

      // Repeat with provider_outage failure mid-probe after model change: must re-open pool:agy and leave pool:claude closed
      db.raw.prepare(`UPDATE actors SET model = 'agy-cli/gemini-4-neon' WHERE id = 'w-probe'`).run();
      const probeAcq2 = scheduler.tryAcquireTurn('w-probe', 't-mid-2', 'conn:1', t0 + 2_620);
      assert.equal(probeAcq2.ok, true);
      db.raw.prepare(`UPDATE actors SET model = 'claude-cli/claude-opus-4-6' WHERE id = 'w-probe'`).run();
      const qProvFail = scheduler.quarantineActor('w-probe', {
        reason: 'HTTP 503 service_unavailable',
        faultDomain: 'provider_outage',
        backoffMs: 10,
        now: t0 + 2_630,
      });
      assert.equal(qProvFail.provider, 'pool:agy');
      assert.equal(qProvFail.circuitState, 'open');
      assert.equal(scheduler.getProviderCircuitStatus('pool:agy', t0 + 2_630).state, 'open');
      assert.equal(scheduler.getProviderCircuitStatus('pool:claude', t0 + 2_630).state, 'closed');

      // --- 3c: ProviderCircuitBreaker.close() prevents scheduleRecoveryTimer from arming timers ---
      let recoveredAfterClose = 0;
      const breaker = new ProviderCircuitBreaker({
        threshold: 1,
        windowMs: 60_000,
        basePauseMs: 40,
        logStream: { write: () => {} },
        onCircuitRecovered: () => {
          recoveredAfterClose += 1;
        },
      });
      breaker.close();
      breaker.recordFailure('pool:agy', 'a1', 'HTTP 503', 0, Date.now());
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(recoveredAfterClose, 0, 'closed ProviderCircuitBreaker must never arm or fire recovery timers');

      // --- Direct ProviderCircuitBreaker probe fencing checks (1b unit level) ---
      const fenceBreaker = new ProviderCircuitBreaker({
        threshold: 1,
        windowMs: 60_000,
        basePauseMs: 100,
        logStream: { write: () => {} },
      });
      try {
        const bt0 = 1_000_000;
        fenceBreaker.recordFailure('pool:agy', 'a1', 'HTTP 503', 0, bt0);
        assert.equal(fenceBreaker.checkAccess('pool:agy', 'a1', bt0 + 150).allowed, true);
        assert.equal(fenceBreaker.claimProbe('pool:agy', 'a1', 't-1', 1, bt0 + 150), true);
        // Without matching expectedProbe, same actor MUST NOT pass checkAccess or overwrite claimProbe
        assert.equal(fenceBreaker.checkAccess('pool:agy', 'a1', bt0 + 160).allowed, false);
        assert.equal(
          fenceBreaker.checkAccess('pool:agy', 'a1', bt0 + 160, { actorId: 'a1', turnId: 't-2', leaseEpoch: 2 }).allowed,
          false,
        );
        assert.equal(fenceBreaker.claimProbe('pool:agy', 'a1', 't-2', 2, bt0 + 160), false);
        assert.equal(fenceBreaker.claimProbe('pool:agy', 'a1', 't-1', 2, bt0 + 160), false);
        assert.equal(fenceBreaker.getSnapshot('pool:agy', bt0 + 160).probeTurnId, 't-1');
        // Matching expectedProbe allows legitimate same-turn reconnect epoch advance
        assert.equal(
          fenceBreaker.checkAccess('pool:agy', 'a1', bt0 + 170, { actorId: 'a1', turnId: 't-1', leaseEpoch: 1 }).allowed,
          true,
        );
        assert.equal(
          fenceBreaker.claimProbe('pool:agy', 'a1', 't-1', 2, bt0 + 170, { actorId: 'a1', turnId: 't-1', leaseEpoch: 1 }),
          true,
        );
        assert.equal(fenceBreaker.getSnapshot('pool:agy', bt0 + 170).probeTurnId, 't-1');
      } finally {
        fenceBreaker.close();
      }
    } finally {
      scheduler.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces threshold-1 engine.halt, sibling interrupts, cross-prefix engine.reset + pending hold across bare CLI+settings, bare API models, and google/* aliases', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i5332-engine-halt-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    await fsp.writeFile(
      path.join(tmp, 'settings.json'),
      JSON.stringify({
        runtimeMode: 'claude-cli',
        actorRuntimes: { w1: 'claude-cli', w2: 'claude-cli', w3: 'claude-cli' },
      }),
    );

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sock, tracesDir, env: {} });
    const clients: KernelClient[] = [];
    t.after(async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      await server.close().catch(() => {});
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    });

    await server.start();
    const admin = new KernelClient(sock);
    const cliSibClient = new KernelClient(sock);
    const delSibClient = new KernelClient(sock);
    const apiSibClient = new KernelClient(sock);
    const gemSibClient = new KernelClient(sock);
    clients.push(admin, cliSibClient, delSibClient, apiSibClient, gemSibClient);
    await Promise.all([
      admin.connect(),
      cliSibClient.connect(),
      delSibClient.connect(),
      apiSibClient.connect(),
      gemSibClient.connect(),
    ]);

      const cliSibNotifies: KernelNotify[] = [];
      const delSibNotifies: KernelNotify[] = [];
      const apiSibNotifies: KernelNotify[] = [];
      const gemSibNotifies: KernelNotify[] = [];
      cliSibClient.onNotify((n) => { if (n.event === 'interrupt') cliSibNotifies.push(n); });
      delSibClient.onNotify((n) => { if (n.event === 'interrupt') delSibNotifies.push(n); });
      apiSibClient.onNotify((n) => { if (n.event === 'interrupt') apiSibNotifies.push(n); });
      gemSibClient.onNotify((n) => { if (n.event === 'interrupt') gemSibNotifies.push(n); });

      for (const actor of [
        { id: 'agent1', kind: 'root' as const, name: 'Master', model: 'claude-opus-4-6', status: 'idle' },
        { id: 'w1', kind: 'worker' as const, name: 'W1', parentId: 'agent1', model: 'claude-opus-4-6', status: 'idle' },
        { id: 'w2', kind: 'worker' as const, name: 'W2', parentId: 'agent1', model: 'claude-opus-4-6', status: 'idle' },
        { id: 'w3', kind: 'worker' as const, name: 'W3', parentId: 'agent1', model: 'claude-opus-4-6', status: 'idle' },
        { id: 'w_del', kind: 'worker' as const, name: 'WDel', parentId: 'agent1', model: 'delegate:claude/claude-opus-4-6', status: 'idle' },
        { id: 'w_bare_api', kind: 'worker' as const, name: 'WBareApi', parentId: 'agent1', model: 'claude-opus-4-6', status: 'idle' },
        { id: 'w_bare_api_sib', kind: 'worker' as const, name: 'WBareApiSib', parentId: 'agent1', model: 'claude-sonnet-4-5', status: 'idle' },
        { id: 'w_gem', kind: 'worker' as const, name: 'WGem', parentId: 'agent1', model: 'google/gemini-2.5-pro', status: 'idle' },
        { id: 'w_gem_sib', kind: 'worker' as const, name: 'WGemSib', parentId: 'agent1', model: 'api:gemini/gemini-2.5-flash', status: 'idle' },
      ]) {
        await admin.request({ op: 'actor.upsert', actor });
      }

      // Enqueue pending work for w3 (bare CLI via actorRuntimes), w_bare_api_sib, and w_gem
      for (const targetActorId of ['w3', 'w_bare_api_sib', 'w_gem']) {
        await admin.request({
          op: 'inbox.post',
          message: { targetActorId, senderId: 'agent1', kind: 'task', readUrgency: 'now', payload: { text: 'pending' } },
        });
      }

      // Acquire active turns for w1 (tripping), w2 (bare CLI sibling), w_del (delegate:claude sibling), w_bare_api (API), w_gem (Gemini API)
      assert.equal((await admin.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'w1', turnId: 't-w1' })).ok, true);
      assert.equal((await cliSibClient.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'w2', turnId: 't-w2' })).ok, true);
      assert.equal((await delSibClient.request<{ ok: boolean }>({ op: 'turn.acquire', actorId: 'w_del', turnId: 't-wdel' })).ok, true);
      const acqBareApi = await apiSibClient.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w_bare_api', turnId: 't-bare-api' });
      assert.equal(acqBareApi.ok, true);
      const acqGem = await gemSibClient.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'w_gem', turnId: 't-gem' });
      assert.equal(acqGem.ok, true);

      // 1. Halting pool:claude interrupts bare-CLI w2 + delegate:claude w_del, NOT bare-API w_bare_api or w_gem
      const haltClaude = await admin.request<{
        engine: string;
        state: string;
        siblingActorIds: string[];
      }>({
        op: 'engine.halt',
        engine: 'pool:claude',
        reason: 'HTTP 403 account_fatal',
        errorCode: 'ACCOUNT_FATAL_403',
        trippedByActor: 'w1',
      });
      assert.equal(haltClaude.engine, 'pool:claude');
      assert.equal(haltClaude.state, 'halted_fatal');
      assert.deepEqual([...haltClaude.siblingActorIds].sort(), ['w2', 'w_del']);

      await waitFor(() => cliSibNotifies.length > 0 && delSibNotifies.length > 0);
      assert.equal(cliSibNotifies[0]!.event, 'interrupt');
      assert.equal((cliSibNotifies[0]!.payload as { code?: string }).code, 'ENGINE_HALTED_FATAL');
      assert.equal(delSibNotifies[0]!.event, 'interrupt');
      assert.equal(apiSibNotifies.length, 0, 'pool:claude halt must NOT interrupt bare Anthropic API actor');
      assert.equal(gemSibNotifies.length, 0, 'pool:claude halt must NOT interrupt Gemini API actor');

      // 2. Subsequent turn.acquire on agent1 (bare root + runtimeMode: claude-cli) and w3 (bare worker + actorRuntimes) are blocked
      const acqRootBlocked = await admin.request<{ ok: boolean; reason: string; code?: string }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 't-root-blocked',
      });
      assert.equal(acqRootBlocked.ok, false);
      assert.equal(acqRootBlocked.reason, 'engine_halted_fatal');
      assert.equal(acqRootBlocked.code, 'ENGINE_HALTED_FATAL');

      const acqW3Blocked = await admin.request<{ ok: boolean; reason: string; code?: string }>({
        op: 'turn.acquire',
        actorId: 'w3',
        turnId: 't-w3-blocked',
      });
      assert.equal(acqW3Blocked.ok, false);
      assert.equal(acqW3Blocked.reason, 'engine_halted_fatal');
      assert.equal(acqW3Blocked.code, 'ENGINE_HALTED_FATAL');

      // Cross-prefix engine.status sees halted_fatal
      const delStatus = await admin.request<{ state: string }>({ op: 'engine.status', engine: 'delegate:claude' });
      assert.equal(delStatus.state, 'halted_fatal');

      // Healthy API actors remain schedulable while pool:claude is halted
      const acqBareApiSib = await apiSibClient.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w_bare_api_sib',
        turnId: 't-bare-api-sib',
      });
      assert.equal(acqBareApiSib.ok, true);
      const acqGemSib = await gemSibClient.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'w_gem_sib',
        turnId: 't-gem-sib',
      });
      assert.equal(acqGemSib.ok, true);

      // 3. Rollback atomicity for cross-prefix resetEngine('delegate:claude') preserves halted_fatal in haltedCache
      assert.throws(() => {
        db.inTransaction(() => {
          server.scheduler.resetEngine('delegate:claude', Date.now(), { onCommit: () => {} });
          throw new Error('simulated_cross_prefix_reset_rollback');
        });
      }, /simulated_cross_prefix_reset_rollback/);
      assert.equal(server.scheduler.engineHealth.getStatus('pool:claude').state, 'halted_fatal');
      assert.ok(server.scheduler.engineHealth.findHaltedForEngine('pool:claude') !== null);

      // 4. Cross-prefix engine.reset('delegate:claude') clears pool:claude and holds pending non-root w3
      const resetClaude = await admin.request<{ engine: string; state: string; previousState: string }>({
        op: 'engine.reset',
        engine: 'delegate:claude',
        reason: 'operator_restored_claude',
      });
      assert.equal(resetClaude.previousState, 'halted_fatal');
      assert.equal(resetClaude.state, 'healthy');
      assert.equal((await admin.request<{ state: string }>({ op: 'engine.status', engine: 'pool:claude' })).state, 'healthy');
      assert.equal((await admin.request<{ state: string }>({ op: 'engine.status', engine: 'delegate:claude' })).state, 'healthy');
      const w3Row = db.raw.prepare(`SELECT status FROM actors WHERE id = 'w3'`).get() as { status: string };
      assert.equal(w3Row.status, 'held', 'pending bare-CLI worker w3 must transition to held on cross-prefix reset');
      const acqRootAfterReset = await admin.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 't-root-ok',
      });
      assert.equal(acqRootAfterReset.ok, true);
      await admin.request({ op: 'turn.release', actorId: 'agent1', turnId: 't-root-ok', leaseEpoch: acqRootAfterReset.leaseEpoch });

      // 5. Bare API model enforcement: engine.halt('api:anthropic') interrupts bare-API sibling and blocks new acquires,
      //    while leaving claude-cli agent1 healthy; cross-prefix reset clears and holds pending bare-API worker.
      const haltAnthropic = await admin.request<{ state: string; siblingActorIds: string[] }>({
        op: 'engine.halt',
        engine: 'api:anthropic',
        reason: 'HTTP 403 api key banned',
        errorCode: 'ACCOUNT_FATAL_403',
        trippedByActor: 'w_bare_api',
      });
      assert.equal(haltAnthropic.state, 'halted_fatal');
      assert.deepEqual(haltAnthropic.siblingActorIds, ['w_bare_api_sib']);
      await waitFor(() => apiSibNotifies.length > 0);
      assert.equal(apiSibNotifies[0]!.event, 'interrupt');
      await apiSibClient.request({ op: 'turn.release', actorId: 'w_bare_api_sib', turnId: 't-bare-api-sib', leaseEpoch: acqBareApiSib.leaseEpoch });

      const bareApiBlocked = await admin.request<{ ok: boolean; reason: string }>({
        op: 'turn.acquire',
        actorId: 'w_bare_api_sib',
        turnId: 't-bare-api-sib-2',
      });
      assert.equal(bareApiBlocked.ok, false);
      assert.equal(bareApiBlocked.reason, 'engine_halted_fatal');

      // CLI root agent1 is NOT affected by api:anthropic halt
      const rootStillOk = await admin.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 't-root-still-ok',
      });
      assert.equal(rootStillOk.ok, true);
      await admin.request({ op: 'turn.release', actorId: 'agent1', turnId: 't-root-still-ok', leaseEpoch: rootStillOk.leaseEpoch });

      const resetAnthropic = await admin.request<{ previousState: string; state: string }>({
        op: 'engine.reset',
        engine: 'claude-opus-4-6',
        reason: 'anthropic_key_replaced',
      });
      assert.equal(resetAnthropic.previousState, 'halted_fatal');
      assert.equal(resetAnthropic.state, 'healthy');
      assert.equal((db.raw.prepare(`SELECT status FROM actors WHERE id = 'w_bare_api_sib'`).get() as { status: string }).status, 'held');

      // 6. google/* <-> api:gemini alias enforcement: engine.halt('api:gemini') interrupts api:gemini sibling,
      //    blocks google/gemini-2.5-pro acquires, and cross-prefix engine.reset('api:google') clears & holds w_gem.
      const haltGemini = await admin.request<{ state: string; siblingActorIds: string[] }>({
        op: 'engine.halt',
        engine: 'api:gemini',
        reason: 'HTTP 403 gemini banned',
        errorCode: 'ACCOUNT_FATAL_403',
        trippedByActor: 'w_gem',
      });
      assert.equal(haltGemini.state, 'halted_fatal');
      assert.deepEqual(haltGemini.siblingActorIds, ['w_gem_sib']);
      await waitFor(() => gemSibNotifies.length > 0);
      assert.equal(gemSibNotifies[0]!.event, 'interrupt');
      await gemSibClient.request({ op: 'turn.release', actorId: 'w_gem', turnId: 't-gem', leaseEpoch: acqGem.leaseEpoch });

      const gemBlocked = await admin.request<{ ok: boolean; reason: string; code?: string }>({
        op: 'turn.acquire',
        actorId: 'w_gem',
        turnId: 't-gem-blocked',
      });
      assert.equal(gemBlocked.ok, false);
      assert.equal(gemBlocked.reason, 'engine_halted_fatal');
      assert.equal(gemBlocked.code, 'ENGINE_HALTED_FATAL');

      const resetGemini = await admin.request<{ previousState: string; state: string }>({
        op: 'engine.reset',
        engine: 'api:google',
        reason: 'gemini_key_replaced',
      });
      assert.equal(resetGemini.previousState, 'halted_fatal');
      assert.equal(resetGemini.state, 'healthy');
      assert.equal((await admin.request<{ state: string }>({ op: 'engine.status', engine: 'api:gemini' })).state, 'healthy');
      assert.equal((db.raw.prepare(`SELECT status FROM actors WHERE id = 'w_gem'`).get() as { status: string }).status, 'held');
  });

  it('keeps provider circuit trips from CLI exit codes as retrying rather than rate-limit cooldown', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-quarantine-kind-'));
    const dbPath = path.join(tmp, 'state.db');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      tracesDir: path.join(tmp, 'traces'),
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '2',
        LEAF_PROVIDER_CB_PAUSE_MS: '30000',
      },
      logStream: { write: () => {} },
    });
    const client = new KernelClient(sock);
    try {
      await server.start();
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-cli-err', kind: 'worker', name: 'CliWorker', model: 'agy-cli/gemini-4-neon', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-rate-limit', kind: 'worker', name: 'RateWorker', model: 'codex-cli', status: 'idle' },
      });

      await client.request({
        op: 'actor.quarantine',
        actorId: 'w-cli-err',
        reason: 'agy_cli_exit_code:1',
        backoffMs: 5_000,
        faultDomain: 'provider_outage',
      });
      const second = await client.request<{ providerCircuitOpen: boolean; seq: number }>({
        op: 'actor.quarantine',
        actorId: 'w-cli-err',
        reason: 'agy_cli_exit_code:1',
        backoffMs: 5_000,
        faultDomain: 'provider_outage',
      });
      assert.equal(second.providerCircuitOpen, true);
      const cliRow = db.raw.prepare(`SELECT status_line FROM actors WHERE id = 'w-cli-err'`).get() as { status_line: string };
      assert.match(cliRow.status_line, /^\[retrying until=\d+\] agy_cli_exit_code:1$/);
      const cliSync = db.raw
        .prepare(`SELECT payload FROM sync_actions WHERE seq = ?`)
        .get(second.seq) as { payload: string };
      assert.equal(JSON.parse(cliSync.payload).runtimeState?.kind, 'retrying');

      const rateRes = await client.request<{ seq: number }>({
        op: 'actor.quarantine',
        actorId: 'w-rate-limit',
        reason: '429 rate_limit',
        backoffMs: 15_000,
      });
      const rateRow = db.raw.prepare(`SELECT status_line FROM actors WHERE id = 'w-rate-limit'`).get() as { status_line: string };
      assert.match(rateRow.status_line, /^\[cooldown until=\d+\] 429 rate_limit$/);
      const rateSync = db.raw
        .prepare(`SELECT payload FROM sync_actions WHERE seq = ?`)
        .get(rateRes.seq) as { payload: string };
      assert.equal(JSON.parse(rateSync.payload).runtimeState?.kind, 'cooldown');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
