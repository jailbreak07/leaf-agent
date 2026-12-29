import { assertRecord } from './helpers/records.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  buildAgyChildEnv,
  ensurePersistentActorHome,
} from '../src/harness-turn-env.ts';
import {
  BoundaryClient,
  buildFatalHaltAlerts,
  DEFAULT_CLI_CREDENTIAL_SYNC_PATHS,
  isQuotaOrRateLimitFailure,
  LiveEventPublisher,
  ReadOnlyLocalStore,
  resolveLocalRuntimeEnv,
  runAgyCliTurn,
  runDelegateTurn,
  type AgyCliExecRequest,
  type AgyCliProcessExecutor,
  type DelegateExecutionRequest,
  type DelegateExecutor,
  type EngineHaltAlertEvent,
} from '../src/index.ts';
import {
  ApiHarnessDriver,
  createApiHarnessSession,
  resolveApiProviderConfigFromEnv,
  resolveDefaultProviderKeysFilePath,
} from '../src/api-harness-driver.ts';
import {
  getDefaultCredentialSyncPathsForCli,
  preflightSeedCredentials,
  resolveCredentialSyncPaths,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
  writebackSlotCredentialsLocked,
} from '../src/credential-lock.ts';
import {
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
} from '../src/host-turn-env.ts';
import { HostTurnExecutor } from '../src/host-turn-executor.ts';
import { parseAllLocalRuntimes } from '../src/local-runtime-env.ts';
import {
  defaultModelForApiProviderKind,
  loadEffectiveProviderKeysEnv,
  readProviderKeysFile,
  statProviderKeysSignature,
  validateProviderApiKeyEnv,
} from '../src/provider-keys-resolver.ts';
import { createModelProvider, type ModelProvider, type PiAiRuntime } from '../src/pi-core/provider.ts';
import { makeTmpDir } from './helpers/tmp.ts';

describe('local-runtime-env: thin execution-side runtime resolver & single-engine fatal-halt circuit breaker', () => {
  it('resolves in exact pre-A2 precedence: overrides -> LEAF_SLOT_POOLS_FILE -> ACCOUNTS_JSON -> SEED_HOME/UPSTREAM_PROXY_URL -> null', () => {
    const tmpDir = makeTmpDir('leaf-local-rt-');
    try {
      const poolsPath = path.join(tmpDir, 'pools.json');
      fs.writeFileSync(
        poolsPath,
        JSON.stringify({
          version: 1,
          pools: {
            agy: {
              credentialSyncPaths: ['.gemini/oauth.json'],
              errorRules: [{ priority: 40, outcome: 'proxy_error', rpcReasons: ['GEO_BLOCKED'] }],
              slots: [
                { id: 'pool-disabled', enabled: false, seedHomeDir: '/seed/disabled' },
                { id: 'pool-primary', enabled: true, seedHomeDir: '/seed/pool-1', upstreamProxyUrl: 'http://127.0.0.1:18101' },
                { id: 'pool-secondary', enabled: true, seedHomeDir: '/seed/pool-2' },
              ],
            },
          },
        }),
      );

      const fullEnv: NodeJS.ProcessEnv = {
        LEAF_DELEGATE_AGY_SEED_HOME: '/seed/std-home',
        LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'http://127.0.0.1:18200',
        LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
          { id: 'acc-1', seedHomeDir: '/seed/acc-1', upstreamProxyUrl: 'http://127.0.0.1:18300' },
        ]),
        LEAF_SLOT_POOLS_FILE: poolsPath,
      };

      // 1) Explicit overrides win over underlying fields while inheriting missing fields (id, errorRules) from LEAF_SLOT_POOLS_FILE
      const fromOverride = resolveLocalRuntimeEnv('agy', fullEnv, {
        seedHomeDir: '/seed/override',
        upstreamProxyUrl: 'http://127.0.0.1:18999',
        credentialSyncPaths: ['.config/token.json'],
      });
      assert.equal(fromOverride?.id, 'pool-primary');
      assert.equal(fromOverride?.seedHomeDir, '/seed/override');
      assert.equal(fromOverride?.upstreamProxyUrl, 'http://127.0.0.1:18999');
      assert.deepEqual(fromOverride?.credentialSyncPaths, ['.config/token.json']);
      assert.equal(fromOverride?.errorRules?.[0]?.outcome, 'proxy_error');

      // 1b) Partial override (only seedHomeDir) inherits upstreamProxyUrl, credentialSyncPaths, errorRules from env/file source
      const partialFromPool = resolveLocalRuntimeEnv('agy', fullEnv, {
        seedHomeDir: '/seed/partial-only',
      });
      assert.equal(partialFromPool?.id, 'pool-primary');
      assert.equal(partialFromPool?.seedHomeDir, '/seed/partial-only');
      assert.equal(partialFromPool?.upstreamProxyUrl, 'http://127.0.0.1:18101');
      assert.deepEqual(partialFromPool?.credentialSyncPaths, ['.gemini/oauth.json']);
      assert.equal(partialFromPool?.errorRules?.[0]?.outcome, 'proxy_error');

      const partialFromEnv = resolveLocalRuntimeEnv(
        'agy',
        { LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'http://127.0.0.1:18200' },
        { seedHomeDir: '/seed/partial-env' },
      );
      assert.deepEqual(partialFromEnv, {
        id: 'agy:default',
        seedHomeDir: '/seed/partial-env',
        upstreamProxyUrl: 'http://127.0.0.1:18200',
        credentialSyncPaths: [...DEFAULT_CLI_CREDENTIAL_SYNC_PATHS.agy!],
      });

      // 2) LEAF_SLOT_POOLS_FILE wins over LEAF_DELEGATE_AGY_ACCOUNTS_JSON and LEAF_DELEGATE_AGY_SEED_HOME / UPSTREAM_PROXY_URL
      const fromPoolsPrecedence = resolveLocalRuntimeEnv('agy', fullEnv);
      assert.equal(fromPoolsPrecedence?.id, 'pool-primary');
      assert.equal(fromPoolsPrecedence?.seedHomeDir, '/seed/pool-1');
      assert.equal(fromPoolsPrecedence?.upstreamProxyUrl, 'http://127.0.0.1:18101');
      assert.deepEqual(fromPoolsPrecedence?.credentialSyncPaths, ['.gemini/oauth.json']);
      assert.equal(fromPoolsPrecedence?.errorRules?.[0]?.outcome, 'proxy_error');

      // 3) LEAF_DELEGATE_AGY_ACCOUNTS_JSON wins over SEED_HOME/UPSTREAM_PROXY_URL when LEAF_SLOT_POOLS_FILE is unset
      const fromAccounts = resolveLocalRuntimeEnv('agy', {
        LEAF_DELEGATE_AGY_SEED_HOME: '/seed/std-home',
        LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'http://127.0.0.1:18200',
        LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
          { id: 'acc-off', enabled: false, seedHomeDir: '/seed/off' },
          {
            id: 'acc-on',
            seedHomeDir: '/seed/acc-on',
            upstreamProxyUrl: 'http://127.0.0.1:18301',
            credentialSyncPaths: ['.gemini/cred.json'],
            errorRules: [{ priority: 30, outcome: 'account_fatal', requireHttpStatus: 403, rpcReasons: ['BAN'] }],
          },
          { id: 'acc-second', seedHomeDir: '/seed/acc-2' },
        ]),
      });
      assert.equal(fromAccounts?.id, 'acc-on');
      assert.equal(fromAccounts?.seedHomeDir, '/seed/acc-on');
      assert.equal(fromAccounts?.upstreamProxyUrl, 'http://127.0.0.1:18301');
      assert.deepEqual(fromAccounts?.credentialSyncPaths, ['.gemini/cred.json']);
      assert.equal(fromAccounts?.errorRules?.length, 1);

      // 4) Single-runtime SEED_HOME / UPSTREAM_PROXY_URL fallback (inherits built-in CLI credentialSyncPaths)
      const fromStdEnv = resolveLocalRuntimeEnv('agy', {
        LEAF_DELEGATE_AGY_SEED_HOME: '/seed/std-home',
        LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'http://127.0.0.1:18200',
      });
      assert.deepEqual(fromStdEnv, {
        id: 'agy:default',
        seedHomeDir: '/seed/std-home',
        upstreamProxyUrl: 'http://127.0.0.1:18200',
        credentialSyncPaths: [...DEFAULT_CLI_CREDENTIAL_SYNC_PATHS.agy!],
      });

      // Slot-level credentialSyncPaths / errorRules override pool-level defaults when specified
      const customPoolsPath = path.join(tmpDir, 'pools-override.json');
      fs.writeFileSync(
        customPoolsPath,
        JSON.stringify({
          version: 1,
          pools: {
            agy: {
              credentialSyncPaths: ['pool-cred.json'],
              errorRules: [{ outcome: 'rate_limit', rpcReasons: ['POOL_RL'] }],
              slots: [
                {
                  id: 'slot-custom',
                  seedHomeDir: '/seed/custom',
                  credentialSyncPaths: ['slot-cred.json'],
                  errorRules: [{ outcome: 'auth_expired', rpcReasons: ['SLOT_AUTH'] }],
                },
              ],
            },
          },
        }),
      );
      const fromSlotOverride = resolveLocalRuntimeEnv('agy', { LEAF_SLOT_POOLS_FILE: customPoolsPath });
      assert.deepEqual(fromSlotOverride?.credentialSyncPaths, ['slot-cred.json']);
      assert.equal(fromSlotOverride?.errorRules?.[0]?.outcome, 'auth_expired');

      // 5) Completely unconfigured env -> null
      assert.equal(resolveLocalRuntimeEnv('agy', {}), null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('respects defaultGroups priority in LEAF_SLOT_POOLS_FILE and fails closed on unreadable/invalid/all-disabled files or bad proxy URLs', () => {
    const tmpDir = makeTmpDir('leaf-pools-safety-');
    try {
      // defaultGroups selection prefers enabled slot matching defaultGroups order over earlier slots
      const groupedPath = path.join(tmpDir, 'grouped.json');
      fs.writeFileSync(
        groupedPath,
        JSON.stringify({
          version: 1,
          pools: {
            agy: {
              defaultGroups: ['vip', 'primary'],
              slots: [
                { id: 'std-1', group: 'standard', enabled: true, seedHomeDir: '/seed/std-1' },
                { id: 'pri-1', group: 'primary', enabled: true, seedHomeDir: '/seed/pri-1' },
                { id: 'vip-off', group: 'vip', enabled: false, seedHomeDir: '/seed/vip-off' },
                { id: 'vip-on', group: 'vip', enabled: true, seedHomeDir: '/seed/vip-on', upstreamProxyUrl: 'socks5://127.0.0.1:1080' },
              ],
            },
          },
        }),
      );
      const chosen = resolveLocalRuntimeEnv('agy', { LEAF_SLOT_POOLS_FILE: groupedPath });
      assert.equal(chosen?.id, 'vip-on');
      assert.equal(chosen?.seedHomeDir, '/seed/vip-on');
      assert.equal(chosen?.upstreamProxyUrl, 'socks5://127.0.0.1:1080');

      // Unreadable / missing LEAF_SLOT_POOLS_FILE -> fail-closed (throw)
      assert.throws(
        () => resolveLocalRuntimeEnv('agy', { LEAF_SLOT_POOLS_FILE: path.join(tmpDir, 'missing.json') }),
        /Failed to read LEAF_SLOT_POOLS_FILE/,
      );

      // Invalid JSON LEAF_SLOT_POOLS_FILE -> fail-closed (throw)
      const badJsonPath = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(badJsonPath, '{not-valid-json');
      assert.throws(
        () => resolveLocalRuntimeEnv('agy', { LEAF_SLOT_POOLS_FILE: badJsonPath }),
        /Invalid LEAF_SLOT_POOLS_FILE/,
      );

      // All-disabled slots in LEAF_SLOT_POOLS_FILE -> fail-closed (throw, never silently fall back to bare HOME)
      const allDisabledPath = path.join(tmpDir, 'all-disabled.json');
      fs.writeFileSync(
        allDisabledPath,
        JSON.stringify({
          version: 1,
          pools: {
            agy: {
              slots: [
                { id: 's1', enabled: false, seedHomeDir: '/seed/s1' },
                { id: 's2', enabled: false, seedHomeDir: '/seed/s2' },
              ],
            },
          },
        }),
      );
      assert.throws(
        () => resolveLocalRuntimeEnv('agy', { LEAF_SLOT_POOLS_FILE: allDisabledPath }),
        /has no enabled slots/,
      );

      // Invalid upstreamProxyUrl -> fail-closed (throw)
      assert.throws(
        () => resolveLocalRuntimeEnv('agy', { LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'ftp://127.0.0.1:2121' }),
        /unsupported proxy protocol/,
      );
      assert.throws(
        () => resolveLocalRuntimeEnv('agy', {}, { upstreamProxyUrl: 'not a url' }),
        /invalid upstreamProxyUrl/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails closed (throws) on invalid, empty, duplicate, or all-disabled LEAF_DELEGATE_<CLI>_ACCOUNTS_JSON', () => {
    assert.throws(
      () => resolveLocalRuntimeEnv('agy', { LEAF_DELEGATE_AGY_ACCOUNTS_JSON: '{not-json' }),
      /Invalid LEAF_DELEGATE_AGY_ACCOUNTS_JSON/,
    );
    assert.throws(
      () => resolveLocalRuntimeEnv('agy', { LEAF_DELEGATE_AGY_ACCOUNTS_JSON: '[]' }),
      /non-empty JSON array/,
    );
    assert.throws(
      () => resolveLocalRuntimeEnv('agy', { LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'a' }]) }),
      /requires non-empty id and seedHomeDir/,
    );
    assert.throws(
      () =>
        resolveLocalRuntimeEnv('agy', {
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([
            { id: 'dup', seedHomeDir: '/s1' },
            { id: 'dup', seedHomeDir: '/s2' },
          ]),
        }),
      /Duplicate slot id "dup"/,
    );
    assert.throws(
      () =>
        resolveLocalRuntimeEnv('agy', {
          LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'only', enabled: false, seedHomeDir: '/s1' }]),
        }),
      /no enabled entries/,
    );
  });

  it('detects 429 quota/rate-limit failures cleanly', () => {
    assert.equal(isQuotaOrRateLimitFailure('HTTP 429 Too Many Requests', ''), true);
    assert.equal(isQuotaOrRateLimitFailure('', 'RESOURCE_EXHAUSTED: quota exceeded'), true);
    assert.equal(isQuotaOrRateLimitFailure('normal output', ''), false);
  });

  it('executes native and delegate turns with ZERO Kernel slot.* RPC calls while wiring local HOME & proxy', async () => {
    const tmpDir = makeTmpDir('leaf-zero-slot-rpc-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const seedHome = path.join(tmpDir, 'seed-agy');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(path.join(seedHome, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seedHome, '.gemini', 'auth.json'), '{"ok":true}');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const seenOps: string[] = [];
    const origRequest = client.request.bind(client);
    client.request = (async <T>(req: Record<string, unknown>): Promise<T> => {
      if (typeof req.op === 'string') seenOps.push(req.op);
      return origRequest<T>(req as never);
    }) as typeof client.request;

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-local', kind: 'root', name: 'ProjLocal', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3610', num: 3610, title: 'Local runtime env delegate test', status: 'doing', projectId: 'proj-local' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-local', kind: 'worker', name: 'WLocal', parentId: 'proj-local', status: 'idle', model: 'delegate:agy', workDir: tmpDir, issueId: 'I3610' },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-local', senderId: 'user', kind: 'user', payload: { text: 'hello native' } },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-local', senderId: 'proj-local', kind: 'delegate', refId: 'I3610', payload: { goal: 'hello delegate' } },
      });

      const runtimeEnv: NodeJS.ProcessEnv = {
        ...process.env,
        LEAF_DELEGATE_AGY_SEED_HOME: seedHome,
        LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'http://127.0.0.1:19450',
      };
      delete runtimeEnv.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
      delete runtimeEnv.LEAF_SLOT_POOLS_FILE;

      const nativeReqs: AgyCliExecRequest[] = [];
      const nativeExec: AgyCliProcessExecutor = async (req) => {
        nativeReqs.push(req);
        req.onEvent({ type: 'session', sessionId: 'nat-s1' });
        req.onEvent({ type: 'result', text: 'native ok', sessionId: 'nat-s1' });
        return { exitCode: 0, stderr: '', durationMs: 5 };
      };

      const acqNat1 = await client.acquireTurn('proj-local', 'turn-nat-1');
      const natRes = await runAgyCliTurn({
        actor: store.actors.get('proj-local')!,
        peekedInbox: store.inbox.peek('proj-local'),
        store,
        client,
        tracesDir,
        sessionId: 's-nat-1',
        turnId: 'turn-nat-1',
        leaseEpoch: acqNat1.ok ? acqNat1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'proj-local', 'turn-nat-1'),
        executor: nativeExec,
        env: runtimeEnv,
      });
      await client.releaseTurn('proj-local', 'turn-nat-1', acqNat1.ok ? acqNat1.leaseEpoch : undefined);
      assert.equal(natRes.status, 'completed');
      assert.equal(nativeReqs[0]?.env.HTTPS_PROXY, 'http://127.0.0.1:19450');
      assert.ok(nativeReqs[0]?.env.HOME && fs.existsSync(path.join(nativeReqs[0].env.HOME, '.gemini', 'auth.json')));

      const delReqs: DelegateExecutionRequest[] = [];
      const delExec: DelegateExecutor = {
        async runDelegate(req) {
          delReqs.push(req);
          return { exitCode: 0, text: 'delegate ok', externalSessionId: 'del-s1', durationMs: 5 };
        },
      };

      const acqDel1 = await client.acquireTurn('w-local', 'turn-del-1');
      const delRes = await runDelegateTurn({
        actor: store.actors.get('w-local')!,
        peekedInbox: store.inbox.peek('w-local'),
        store,
        client,
        tracesDir,
        sessionId: 's-del-1',
        turnId: 'turn-del-1',
        leaseEpoch: acqDel1.ok ? acqDel1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: delExec,
        env: runtimeEnv,
      });
      await client.releaseTurn('w-local', 'turn-del-1', acqDel1.ok ? acqDel1.leaseEpoch : undefined);
      assert.equal(delRes.status, 'completed');
      assert.equal(delReqs[0]?.seedHomeDir, seedHome);
      assert.equal(delReqs[0]?.upstreamProxyUrl, 'http://127.0.0.1:19450');
      assert.equal(delReqs[0]?.runtimeId, 'agy:default');

      const slotRpcOps = seenOps.filter((op) => op.startsWith('slot.'));
      assert.deepEqual(slotRpcOps, [], `expected ZERO Kernel slot.* RPC calls, saw: ${slotRpcOps.join(', ')}`);
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('buildFatalHaltAlerts calls client.haltEngine directly, cancels siblings, and emits Owner + parent alerts', async () => {
    const haltCalls: Array<Record<string, unknown>> = [];
    const cancelledSiblings: string[][] = [];
    const emittedAlerts: EngineHaltAlertEvent[] = [];

    const fakeClient = {
      async haltEngine(input: Record<string, unknown>) {
        haltCalls.push(input);
        return {
          engine: String(input.engine),
          state: 'halted_fatal' as const,
          trippedAt: 1700000000000,
          siblingActorIds: ['sib-1', 'sib-2'],
        };
      },
    } as unknown as BoundaryClient;

    const outbound = await buildFatalHaltAlerts({
      client: fakeClient,
      actor: { id: 'worker-403', parentId: 'proj-parent' },
      engine: 'delegate:agy',
      accountFatal: { reason: 'HTTP 403 account banned', errorCode: 'HTTP_403_BAN' },
      onEngineHaltAlert: (ev) => emittedAlerts.push(ev),
      cancelSiblings: async (sibs) => { cancelledSiblings.push(sibs); },
    });

    assert.equal(haltCalls.length, 1);
    assert.deepEqual(haltCalls[0], {
      engine: 'delegate:agy',
      reason: 'HTTP 403 account banned',
      errorCode: 'HTTP_403_BAN',
      trippedByActor: 'worker-403',
    });
    assert.deepEqual(cancelledSiblings, [['sib-1', 'sib-2']]);
    assert.equal(emittedAlerts.length, 1);
    assert.equal(emittedAlerts[0]?.engine, 'delegate:agy');
    assert.deepEqual(emittedAlerts[0]?.siblingActorIds, ['sib-1', 'sib-2']);

    assert.equal(outbound.length, 2);
    assert.deepEqual(outbound.map((m) => m.targetActorId).sort(), ['proj-parent', 'user']);
    for (const msg of outbound) {
      assert.equal(msg.kind, 'engine_halt_alert');
      assert.equal(msg.readUrgency, 'now');
      assert.equal(assertRecord(msg.payload).priority, 'high');
      const text = String(assertRecord(msg.payload).text);
      if (msg.targetActorId === 'user') {
        assert.match(text, /账号权限异常|熔断/);
        assert.equal(text.includes('CRITICAL:'), false, 'user alert must NOT expose raw CRITICAL: jargon');
        assert.equal(text.includes('halted_fatal'), false, 'user alert must NOT expose raw halted_fatal jargon');
      } else {
        assert.match(text, /CRITICAL: Engine delegate:agy halted_fatal/);
      }
    }

    // Root actor (parentId: null) emits a single "user" alert without duplicating or failing
    const rootOutbound = await buildFatalHaltAlerts({
      client: fakeClient,
      actor: { id: 'root', parentId: null },
      engine: 'pool:agy',
      accountFatal: { reason: 'HTTP 403 root revoked', errorCode: 'ACCOUNT_REVOKED' },
    });
    assert.equal(rootOutbound.length, 1);
    assert.equal(rootOutbound[0]?.targetActorId, 'user');
    assert.equal(rootOutbound[0]?.kind, 'engine_halt_alert');
  });

  it('buildFatalHaltAlerts persists halted_fatal against a real KernelServer', async () => {
    const tmpDir = makeTmpDir('leaf-halt-real-kernel-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-halt-real', kind: 'worker', name: 'halt-real', parentId: 'root', status: 'idle', model: 'delegate:agy', workDir: tmpDir },
      });
      const alerts = await buildFatalHaltAlerts({
        client,
        actor: { id: 'w-halt-real', parentId: 'root' },
        engine: 'delegate:agy',
        accountFatal: { reason: 'HTTP 403 account suspended', errorCode: 'HTTP_403_BAN' },
      });
      assert.equal(alerts.length, 2);
      const status = await kClient.request<{ engine: string; state: string }>({ op: 'engine.status', engine: 'delegate:agy' });
      assert.equal(status.state, 'halted_fatal');
    } finally {
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reconcileKernelAccountFatal gates generic account_fatal on HTTP 403 while evaluating custom errorRules on native & delegate errors', async () => {
    const tmpDir = makeTmpDir('leaf-reconcile-403-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-rec', kind: 'root', name: 'ProjRec', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3611', num: 3611, title: 'Local runtime fatal halt test', status: 'doing', projectId: 'proj-rec' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-rec', kind: 'worker', name: 'WRec', parentId: 'proj-rec', status: 'idle', model: 'delegate:agy', workDir: tmpDir, issueId: 'I3611' },
      });

      // 1) Non-403 permission_denied in delegate mode must NOT trigger permanent engine.halt
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-rec', senderId: 'proj-rec', kind: 'delegate', refId: 'I3611', payload: { goal: 'test non-403 permission_denied' } },
      });
      const acqNon403Del = await client.acquireTurn('w-rec', 't-non403-del');
      const non403Del = await runDelegateTurn({
        actor: store.actors.get('w-rec')!,
        peekedInbox: store.inbox.peek('w-rec'),
        store,
        client,
        tracesDir,
        sessionId: 's-non403-del',
        turnId: 't-non403-del',
        leaseEpoch: acqNon403Del.ok ? acqNon403Del.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: {
          async runDelegate() {
            return {
              exitCode: 1,
              text: '',
              stderr: 'permission_denied: local file is read-only',
              events: [{ type: 'error', status: 400, code: 'PERMISSION_DENIED', message: 'permission_denied: local file is read-only' }],
              durationMs: 5,
            };
          },
        },
        env: {},
      });
      await client.releaseTurn('w-rec', 't-non403-del', acqNon403Del.ok ? acqNon403Del.leaseEpoch : undefined);
      assert.equal(non403Del.status, 'failed');
      assert.doesNotMatch(non403Del.reason ?? '', /account_fatal/);
      const delHealth = await kClient.request<{ state: string }>({ op: 'engine.status', engine: 'delegate:agy' });
      assert.notEqual(delHealth.state, 'halted_fatal', 'non-403 permission_denied must NOT trigger permanent engine.halt');

      // 2) Non-403 permission_denied in native mode must NOT trigger permanent engine.halt
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-rec', senderId: 'user', kind: 'user', payload: { text: 'test native non-403' } },
      });
      const acqNon403Nat = await client.acquireTurn('proj-rec', 't-non403-nat');
      const non403Nat = await runAgyCliTurn({
        actor: store.actors.get('proj-rec')!,
        peekedInbox: store.inbox.peek('proj-rec'),
        store,
        client,
        tracesDir,
        sessionId: 's-non403-nat',
        turnId: 't-non403-nat',
        leaseEpoch: acqNon403Nat.ok ? acqNon403Nat.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'proj-rec', 't-non403-nat'),
        executor: async (req) => {
          req.onEvent({ type: 'account_fatal', statusCode: 400, code: 'PERMISSION_DENIED', message: 'HTTP 400 permission_denied: bad scope' });
          return { exitCode: 1, stderr: '', durationMs: 5 };
        },
        env: {},
      });
      await client.releaseTurn('proj-rec', 't-non403-nat', acqNon403Nat.ok ? acqNon403Nat.leaseEpoch : undefined);
      assert.equal(non403Nat.status, 'failed');
      assert.doesNotMatch(non403Nat.reason ?? '', /account_fatal/);
      const natHealthBefore = await kClient.request<{ state: string }>({ op: 'engine.status', engine: 'pool:agy' });
      assert.notEqual(natHealthBefore.state, 'halted_fatal');

      // 3) Custom declarative errorRule promotes structured native error event to permanent engine.halt
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-rec', senderId: 'user', kind: 'user', payload: { text: 'test custom errorRule promotion' } },
      });
      const acqRuleNat = await client.acquireTurn('proj-rec', 't-rule-nat');
      const promotedNat = await runAgyCliTurn({
        actor: store.actors.get('proj-rec')!,
        peekedInbox: store.inbox.peek('proj-rec'),
        store,
        client,
        tracesDir,
        sessionId: 's-rule-nat',
        turnId: 't-rule-nat',
        leaseEpoch: acqRuleNat.ok ? acqRuleNat.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: non403Nat.committedSeq,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'proj-rec', 't-rule-nat'),
        executor: async (req) => {
          req.onEvent({ type: 'error', statusCode: 403, code: 'ORG_POLICY_BAN', message: 'Blocked by org compliance' });
          return { exitCode: 1, stderr: '', durationMs: 5 };
        },
        env: {
          LEAF_PROVIDER_ERROR_RULES_JSON: JSON.stringify([
            { priority: 35, outcome: 'account_fatal', requireHttpStatus: 403, rpcReasons: ['ORG_POLICY_BAN'] },
          ]),
        },
      });
      await client.releaseTurn('proj-rec', 't-rule-nat', acqRuleNat.ok ? acqRuleNat.leaseEpoch : undefined);
      assert.equal(promotedNat.status, 'failed');
      assert.match(promotedNat.reason ?? '', /account_fatal:ORG_POLICY_BAN/);
      const natHealthAfter = await kClient.request<{ state: string }>({ op: 'engine.status', engine: 'pool:agy' });
      assert.equal(natHealthAfter.state, 'halted_fatal');
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('buildAgyChildEnv strips host daemon secrets, propagates XDG_* from prepareSeededHome, and ensurePersistentActorHome surfaces credential sync errors', async () => {
    const tmpDir = makeTmpDir('leaf-agy-env-san-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const seedHome = path.join(tmpDir, 'seed-home');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(seedHome, { recursive: true });
    fs.writeFileSync(path.join(seedHome, 'auth.json'), '{"ok":true}');

    const kdb = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const fakeClient = { socketPath: path.join(tmpDir, 'kernel.sock') } as unknown as BoundaryClient;
    try {
      const baseEnv: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin',
        LANG: 'en_US.UTF-8',
        LEAF_EXECD_AUTH_TOKEN: 'execd-secret-tok',
        LEAF_AUTH_PASSPHRASE: 'owner-passphrase',
        LEAF_FEISHU_APP_SECRET: 'feishu-secret',
        LEAF_OPENAI_KEYS: 'sk-1,sk-2',
        LEAF_ANTHROPIC_KEYS: 'ant-1',
        LEAF_GEMINI_KEYS: 'gem-1',
        LEAF_CUSTOM_KEYS: 'cust-1',
        LEAF_PROVIDER_KEYS_FILE: '/etc/leaf/keys.json',
        LEAF_ROOT_TOKEN_SECRET: 'root-hmac-secret-1234',
        LEAF_ROOT_ALLOWED_ACTORS: 'root',
        CUSTOM_API_TOKEN: 'custom-tok',
        CUSTOM_SERVICE_SECRET: 'custom-sec',
      };

      const rootEnv = await buildAgyChildEnv({
        baseEnv,
        actor: { id: 'root', kind: 'root', name: 'root', parentId: null, projectId: null, status: 'idle', model: null, workDir: tmpDir, budgetCents: -1, spentCents: 0, updatedAt: 0 },
        client: fakeClient,
        store,
        tracesDir,
        cwd: tmpDir,
        turnId: 'turn-env-1',
        runtime: { id: 'slot-1', seedHomeDir: seedHome, upstreamProxyUrl: 'http://127.0.0.1:18111' },
        dbPath,
      });

      for (const forbidden of [
        'LEAF_EXECD_AUTH_TOKEN',
        'LEAF_AUTH_PASSPHRASE',
        'LEAF_FEISHU_APP_SECRET',
        'LEAF_OPENAI_KEYS',
        'LEAF_ANTHROPIC_KEYS',
        'LEAF_GEMINI_KEYS',
        'LEAF_CUSTOM_KEYS',
        'LEAF_PROVIDER_KEYS_FILE',
        'LEAF_ROOT_TOKEN_SECRET',
        'CUSTOM_API_TOKEN',
        'CUSTOM_SERVICE_SECRET',
      ]) {
        assert.equal(rootEnv[forbidden], undefined, `expected ${forbidden} to be stripped from native agy child env`);
      }

      assert.ok(rootEnv.LEAF_ROOT_TOKEN, 'authorized root actor must receive minted LEAF_ROOT_TOKEN');
      assert.equal(rootEnv.LEAF_KERNEL_SOCK, path.join(tmpDir, 'kernel.sock'));
      assert.equal(rootEnv.LEAF_ACTOR_ID, 'root');
      assert.equal(rootEnv.LEAF_TURN_ID, 'turn-env-1');
      assert.equal(rootEnv.HTTPS_PROXY, 'http://127.0.0.1:18111');
      assert.equal(rootEnv.NO_PROXY, '127.0.0.1,localhost');
      assert.ok(rootEnv.HOME && rootEnv.HOME.includes(path.join('agy-homes', 'slot-1', 'root')));
      assert.equal(rootEnv.XDG_CONFIG_HOME, path.join(rootEnv.HOME!, '.config'));
      assert.equal(rootEnv.XDG_DATA_HOME, path.join(rootEnv.HOME!, '.local', 'share'));
      assert.equal(rootEnv.XDG_CACHE_HOME, path.join(rootEnv.HOME!, '.cache'));
      assert.equal(rootEnv.NPM_CONFIG_CACHE, undefined);
      assert.equal(rootEnv.PIP_CACHE_DIR, undefined);
      assert.equal(rootEnv.UV_CACHE_DIR, undefined);
      assert.equal(rootEnv.GOCACHE, undefined);
      assert.equal(rootEnv.XDG_STATE_HOME, path.join(rootEnv.HOME!, '.local', 'state'));

      // Missing seedHomeDir is non-fatal
      const missingSeedHome = await ensurePersistentActorHome({
        seedHomeDir: path.join(tmpDir, 'does-not-exist'),
        slotId: 'slot-missing',
        actorId: 'a1',
        dbPath,
        credentialSyncPaths: ['auth.json'],
      });
      assert.ok(fs.existsSync(missingSeedHome));

      // Invalid credentialSyncPaths on existing seedHomeDir MUST NOT be silently swallowed
      await assert.rejects(
        () =>
          ensurePersistentActorHome({
            seedHomeDir: seedHome,
            slotId: 'slot-bad-sync',
            actorId: 'a1',
            dbPath,
            credentialSyncPaths: ['../escape.json'],
          }),
        /parent directory traversal/,
      );
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

function createCapturingPiAiRuntime() {
  const calls: Array<{
    api: string;
    model: Record<string, unknown>;
    options: Record<string, unknown>;
  }> = [];

  const runtime: PiAiRuntime = {
    normalizeContext: (ctx) => ctx,
    loadApi: async (api) => ({
      stream: (model, _ctx, options) => {
        calls.push({ api, model, options: options ?? {} });
        const events = [{ type: 'text_delta', delta: 'pong-from-custom' }];
        return {
          async *[Symbol.asyncIterator]() {
            for (const ev of events) yield ev;
          },
          async result() {
            return {
              content: [{ type: 'text', text: 'pong-from-custom' }],
              stopReason: 'stop',
              usage: { input: 12, output: 4, cacheRead: 0, cacheWrite: 0 },
            };
          },
        };
      },
    }),
  };

  return { runtime, calls };
}

async function runSingleTurn(
  sess: Awaited<ReturnType<typeof createApiHarnessSession>>,
  text: string,
): Promise<{ outcome: string; finalText?: string }> {
  let resolveTurn!: (ev: { outcome: string; finalText?: string }) => void;
  const done = new Promise<{ outcome: string; finalText?: string }>((r) => {
    resolveTurn = r;
  });
  const unsub = sess.events((ev) => {
    if (ev.type === 'turn_ended') {
      resolveTurn({ outcome: ev.outcome, finalText: ev.finalText });
    }
  });
  try {
    const res = await sess.prompt({ inputId: `in-${Date.now()}`, text });
    assert.equal(res.ok, true);
    return await done;
  } finally {
    unsub();
  }
}

describe('D2: ApiHarnessDriver ~/.leaf/provider-keys.json fallback & baseUrl passthrough', () => {
  it('defaults to Gemini Flash on official native and OpenAI-compatible Gemini URLs', () => {
    const origin = 'https://generativelanguage.googleapis.com';
    for (const path of ['', '/v1beta', '/v1beta/openai']) {
      assert.equal(defaultModelForApiProviderKind('gemini', origin + path), 'gemini-3.8-flash');
    }
    assert.equal(defaultModelForApiProviderKind('gemini', origin + '.example.org/v1beta/openai'), undefined);
  });

  it('falls back to ~/.leaf/provider-keys.json when LEAF_PROVIDER_KEYS_FILE is unset and stays isolated on empty {} env', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-home-'));
    try {
      const leafDir = path.join(tmpHome, '.leaf');
      fs.mkdirSync(leafDir, { recursive: true, mode: 0o700 });
      const keysPath = path.join(leafDir, 'provider-keys.json');
      fs.writeFileSync(
        keysPath,
        JSON.stringify(
          {
            version: 1,
            providers: {
              openai: {
                baseUrl: 'https://openrouter.example.test/api/v1',
                slots: [
                  {
                    id: 'default',
                    apiKey: 'sk-or-fallback-secret-1234',
                    baseUrl: 'https://openrouter.example.test/api/v1',
                  },
                ],
              },
            },
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      // Isolated empty env {} must NOT read host home
      assert.equal(resolveDefaultProviderKeysFilePath({}, true), undefined);
      assert.equal(resolveApiProviderConfigFromEnv({ env: {} }).hasCredentials, false);

      // Env with HOME (without LEAF_PROVIDER_KEYS_FILE) discovers ~/.leaf/provider-keys.json
      const envWithHome = { HOME: tmpHome };
      assert.equal(resolveDefaultProviderKeysFilePath(envWithHome, true), keysPath);

      const resolved = resolveApiProviderConfigFromEnv({
        model: 'api:openai/gpt-4o',
        env: envWithHome,
      });
      assert.equal(resolved.kind, 'openai');
      assert.equal(resolved.hasCredentials, true);
      assert.equal(resolved.baseUrl, 'https://openrouter.example.test/api/v1');
      assert.equal(resolved.upstreamModel, 'gpt-4o');

      // Real session dispatch sends request to custom baseUrl with apiKey from ~/.leaf/provider-keys.json
      const { runtime, calls } = createCapturingPiAiRuntime();
      const sess = await createApiHarnessSession(
        { cwd: tmpHome, model: 'api:openai/gpt-4o', env: envWithHome },
        { piAiRuntime: runtime, retry: false },
      );
      const ended = await runSingleTurn(sess, 'hello');
      await sess.dispose();

      assert.equal(ended.outcome, 'completed');
      assert.equal(ended.finalText, 'pong-from-custom');
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.api, 'openai-completions');
      assert.equal(calls[0]!.model.id, 'gpt-4o');
      assert.equal(calls[0]!.model.baseUrl, 'https://openrouter.example.test/api/v1');
      assert.equal(calls[0]!.options.apiKey, 'sk-or-fallback-secret-1234');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('supports custom OpenAI-compatible relay / Ollama, provider-level baseUrl, apiKeyEnv, and flat provider blocks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-custom-'));
    try {
      // 1. Custom provider with slot apiKeyEnv + provider-level baseUrl + apiMode
      const envKeysPath = path.join(tmpDir, 'provider-keys-env.json');
      fs.writeFileSync(
        envKeysPath,
        JSON.stringify({
          version: 1,
          providers: {
            custom: {
              baseUrl: 'https://relay.example.test/v1',
              apiMode: 'anthropic',
              slots: [{ id: 'default', apiKeyEnv: 'RELAY_LLM_API_KEY' }],
            },
          },
        }),
        { mode: 0o600 },
      );

      // Without RELAY_LLM_API_KEY set, credentials are not usable
      const missingRes = resolveApiProviderConfigFromEnv({
        model: 'api:custom/claude-sonnet-4',
        env: { LEAF_PROVIDER_KEYS_FILE: envKeysPath },
      });
      assert.equal(missingRes.hasCredentials, false);

      // With RELAY_LLM_API_KEY set, both key and provider-level baseUrl + apiMode resolve
      const { runtime, calls } = createCapturingPiAiRuntime();
      const sess = await createApiHarnessSession(
        {
          cwd: tmpDir,
          model: 'api:custom/claude-sonnet-4',
          env: { LEAF_PROVIDER_KEYS_FILE: envKeysPath, RELAY_LLM_API_KEY: 'sk-relay-987654321' },
        },
        { piAiRuntime: runtime, retry: false },
      );
      await runSingleTurn(sess, 'hi');
      await sess.dispose();

      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.api, 'anthropic-messages');
      assert.equal(calls[0]!.model.id, 'claude-sonnet-4');
      assert.equal(calls[0]!.model.baseUrl, 'https://relay.example.test');
      assert.equal(calls[0]!.options.apiKey, 'sk-relay-987654321');

      // 2. Flat provider block (no slots array) in LEAF_DATA_DIR/provider-keys.json
      const dataDir = path.join(tmpDir, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, 'provider-keys.json'),
        JSON.stringify({
          version: 1,
          providers: {
            custom: {
              apiKey: 'ollama',
              baseUrl: 'http://127.0.0.1:11434/v1',
            },
          },
        }),
        { mode: 0o600 },
      );

      const driver = new ApiHarnessDriver({ piAiRuntime: runtime, retry: false });
      const probed = await driver.probe({ LEAF_DATA_DIR: dataDir });
      assert.equal(probed.available, true);
      assert.equal(probed.endpointUrl, 'http://127.0.0.1:11434/v1');

      const ollamaSess = await createApiHarnessSession(
        { cwd: tmpDir, model: 'api:qwen2.5:7b', env: { LEAF_DATA_DIR: dataDir } },
        { piAiRuntime: runtime, retry: false },
      );
      await runSingleTurn(ollamaSess, 'ping');
      await ollamaSess.dispose();

      assert.equal(calls.length, 2);
      assert.equal(calls[1]!.api, 'openai-completions');
      assert.equal(calls[1]!.model.id, 'qwen2.5:7b');
      assert.equal(calls[1]!.model.baseUrl, 'http://127.0.0.1:11434/v1');
      assert.equal(calls[1]!.options.apiKey, 'ollama');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ignores symlinked provider-keys.json files safely', (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX symlink test skipped on win32');
      return;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-symlink-'));
    try {
      const realKeys = path.join(tmpDir, 'real.json');
      const linkKeys = path.join(tmpDir, 'provider-keys.json');
      fs.writeFileSync(
        realKeys,
        JSON.stringify({ providers: { openai: { slots: [{ id: 's1', apiKey: 'sk-symlink-nope' }] } } }),
      );
      fs.symlinkSync(realKeys, linkKeys);

      const resolved = resolveApiProviderConfigFromEnv({
        model: 'api:openai/gpt-4o',
        env: { LEAF_PROVIDER_KEYS_FILE: linkKeys },
      });
      assert.equal(resolved.hasCredentials, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('strictly isolates LEAF_DATA_DIR and NEVER falls through to host HOME/.leaf/provider-keys.json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-p14-iso-'));
    try {
      const hostHome = path.join(tmpDir, 'host-home');
      const hostLeafDir = path.join(hostHome, '.leaf');
      const emptyDataDir = path.join(tmpDir, 'isolated-data-dir');
      fs.mkdirSync(hostLeafDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(emptyDataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(hostLeafDir, 'provider-keys.json'),
        JSON.stringify({
          version: 1,
          providers: { openai: { slots: [{ id: 'default', apiKey: 'sk-host-leak-must-not-load' }] } },
        }),
        { mode: 0o600 },
      );

      const isolatedEnv: NodeJS.ProcessEnv = {
        HOME: hostHome,
        LEAF_DATA_DIR: emptyDataDir,
      };
      assert.equal(resolveDefaultProviderKeysFilePath(isolatedEnv, true), undefined);
      assert.equal(resolveApiProviderConfigFromEnv({ env: isolatedEnv }).hasCredentials, false);
      assert.equal(resolveModelProviderFromEnv(isolatedEnv).providerKind, 'mock');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('routes vendor IDs through the active custom gateway despite saved and environment keys', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-relay-'));
    try {
      const baseUrl = 'https://relay.example.test/v1';
      const model = 'anthropic/claude-sonnet-4';
      fs.writeFileSync(path.join(dir, 'provider-keys.json'), JSON.stringify({
        version: 1, defaultProvider: 'custom',
        providers: {
          anthropic: { apiKey: 'old-key' },
          custom: { apiKey: 'relay-key', baseUrl, model },
        },
      }), { mode: 0o600 });
      const env = { LEAF_DATA_DIR: dir, OPENAI_API_KEY: 'old-openai', GOOGLE_API_KEY: 'old-google' };
      const provider = resolveModelProviderFromEnv(env).provider;
      assert.equal(provider?.kind, 'custom');
      for (const id of [model, 'openai/gpt-4.1', 'google/gemini-2.5-pro']) {
        const resolved = resolveApiProviderConfigFromEnv({ model: id, env });
        assert.equal(resolved.kind, 'custom');
        assert.equal(resolved.baseUrl, baseUrl);
        assert.equal(resolved.upstreamModel, id);
        assert.equal(resolveProviderForActorModel(id, provider, new Map(), env), provider);
        const { runtime, calls } = createCapturingPiAiRuntime();
        const session = await createApiHarnessSession(
          { cwd: dir, model: `api:${id}`, env }, { piAiRuntime: runtime, retry: false },
        );
        try {
          await runSingleTurn(session, 'test relay');
        } finally {
          await session.dispose();
        }
        assert.equal(calls.length, 1);
        assert.equal(calls[0]!.model.id, id);
        assert.equal(calls[0]!.model.baseUrl, baseUrl);
        assert.equal(calls[0]!.options.apiKey, 'relay-key');
      }
      const official = resolveApiProviderConfigFromEnv({ model, env: { ...env, LEAF_MODEL_PROVIDER: 'anthropic' } });
      assert.equal(official.kind, 'anthropic');
      assert.equal(official.upstreamModel, 'claude-sonnet-4');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unifies host-turn-env + api-harness-driver for apiMode/baseUrl/headers/flat blocks and OpenRouter vendor-prefixed models', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-p02-p22-'));
    try {
      // 1. providerConfig without explicit apiMode inherits apiMode from provider-keys.json
      const anthropicRelayDir = path.join(tmpDir, 'anth-relay');
      fs.mkdirSync(anthropicRelayDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(anthropicRelayDir, 'provider-keys.json'),
        JSON.stringify({
          version: 1,
          providers: {
            custom: {
              apiKey: 'sk-flat-relay-key-1111',
              baseUrl: 'https://relay.example.test/v1',
              apiMode: 'anthropic',
              headers: { 'x-relay-tenant': 'acme' },
            },
          },
        }),
        { mode: 0o600 },
      );

      const resolvedPc = resolveApiProviderConfigFromEnv({
        model: 'api:custom/claude-sonnet-4',
        providerConfig: { kind: 'custom' },
        env: { LEAF_DATA_DIR: anthropicRelayDir },
      });
      assert.equal(resolvedPc.hasCredentials, true);
      assert.equal(resolvedPc.apiMode, 'anthropic');
      assert.equal((resolvedPc.config as { apiMode?: string }).apiMode, 'anthropic');
      assert.equal((resolvedPc.config as { baseUrl?: string }).baseUrl, 'https://relay.example.test/v1');
      assert.deepEqual((resolvedPc.config as { headers?: Record<string, string> }).headers, {
        'x-relay-tenant': 'acme',
      });

      // host-turn-env resolveModelProviderFromEnv resolves flat block + apiMode + baseUrl + headers
      const fromHostEnv = resolveModelProviderFromEnv({ LEAF_DATA_DIR: anthropicRelayDir });
      assert.equal(fromHostEnv.providerKind, 'custom');
      assert.ok(fromHostEnv.provider);
      assert.equal(fromHostEnv.provider.kind, 'custom');
      const internal = fromHostEnv.provider as unknown as {
        api?: string;
        apiKey?: string;
        baseUrl?: string;
        headers?: Record<string, string>;
      };
      assert.equal(internal.api, 'anthropic-messages');
      assert.equal(internal.apiKey, 'sk-flat-relay-key-1111');
      assert.equal(internal.baseUrl, 'https://relay.example.test');
      assert.deepEqual(internal.headers, { 'x-relay-tenant': 'acme' });

      // 2. OpenRouter custom proxy routes vendor-prefixed `anthropic/claude-sonnet-4` without losing vendor prefix
      const openRouterDir = path.join(tmpDir, 'openrouter');
      fs.mkdirSync(openRouterDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(openRouterDir, 'provider-keys.json'),
        JSON.stringify({
          version: 1,
          providers: {
            custom: {
              baseUrl: 'https://openrouter.example.test/api/v1',
              apiMode: 'chat',
              slots: [{ id: 'default', apiKey: 'sk-or-proxy-secret-5555' }],
            },
          },
        }),
        { mode: 0o600 },
      );

      const orResolved = resolveApiProviderConfigFromEnv({
        model: 'api:anthropic/claude-sonnet-4',
        env: { LEAF_DATA_DIR: openRouterDir },
      });
      assert.equal(orResolved.kind, 'custom');
      assert.equal(orResolved.hasCredentials, true);
      assert.equal(orResolved.baseUrl, 'https://openrouter.example.test/api/v1');
      assert.equal(orResolved.upstreamModel, 'anthropic/claude-sonnet-4');

      const { runtime, calls } = createCapturingPiAiRuntime();
      const sess = await createApiHarnessSession(
        { cwd: tmpDir, model: 'api:anthropic/claude-sonnet-4', env: { LEAF_DATA_DIR: openRouterDir } },
        { piAiRuntime: runtime, retry: false },
      );
      await runSingleTurn(sess, 'hello openrouter');
      await sess.dispose();
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.api, 'openai-completions');
      assert.equal(calls[0]!.model.id, 'anthropic/claude-sonnet-4');
      assert.equal(calls[0]!.model.baseUrl, 'https://openrouter.example.test/api/v1');
      assert.equal(calls[0]!.options.apiKey, 'sk-or-proxy-secret-5555');

      // host-turn-env resolveProviderForActorModel keeps OpenRouter custom proxy for vendor-prefixed models
      const orEnv = { LEAF_DATA_DIR: openRouterDir, ANTHROPIC_API_KEY: 'sk-ant-' + 'unrelated' };
      const orDefault = resolveModelProviderFromEnv({ LEAF_DATA_DIR: openRouterDir }).provider;
      assert.equal(orDefault?.kind, 'custom');
      const cache = new Map<string, ModelProvider>([['custom', orDefault!]]);
      const routed = resolveProviderForActorModel('anthropic/claude-sonnet-4', orDefault, cache, orEnv);
      assert.equal(routed, orDefault);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('HostTurnExecutor cold-start lazily hot-reloads provider-keys.json created & updated after startup (never falls back to MockProvider)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-hotreload-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');
    const keysPath = path.join(tmpDir, 'provider-keys.json');
    const kernelDb = openKernelDb(dbPath);
    const kernel = new KernelServer(kernelDb, {
      socketPath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
    });
    await kernel.start();
    const kc = new KernelClient(socketPath);
    await kc.connect();

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'root',
          kind: 'root',
          name: 'Leaf',
          status: 'idle',
          model: 'gpt-4o',
          workDir: tmpDir,
        },
      });

      const observedProviders: Array<ModelProvider | undefined> = [];
      const executor = await HostTurnExecutor.create({
        dbPath,
        tracesDir,
        socketPath,
        workerId: 'runner-hotreload-test',
        idleSweepIntervalMs: 0,
        env: {
          LEAF_DATA_DIR: tmpDir,
          LEAF_PROVIDER_KEYS_FILE: keysPath,
        },
        runTurn: async (cfg) => {
          observedProviders.push(cfg.provider);
          return {
            actorId: cfg.actorId,
            sessionId: cfg.sessionId,
            turnId: cfg.turnId ?? 'test', stepsCompleted: 1, drainedInboxSeqs: [], readTraceBodies: {},
            sealedCalls: 0, ipcSent: {}, committedSeq: 0, storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
            toolCalls: 0,
            inputTokens: 1,
            outputTokens: 1,
            costCents: 0,
            finalText: 'ok',
            status: 'completed',
          };
        },
      });

      try {
        // Cold start: zero keys configured yet -> providerKind is 'mock'
        assert.equal(executor.providerKind, 'mock');

        // Simulate user completing API onboarding while leaf up is already running
        fs.writeFileSync(
          keysPath,
          JSON.stringify({
            version: 1,
            providers: {
              custom: {
                baseUrl: 'https://relay.example.test/v1',
                apiMode: 'responses',
                apiKey: 'sk-onboarded-live-1111',
              },
            },
          }),
          { mode: 0o600 },
        );

        await executor.executeTurn({ actorId: 'root', sessionId: 'sess-1' });
        assert.equal(executor.providerKind, 'custom');
        assert.equal(observedProviders.length, 1);
        assert.ok(observedProviders[0], 'First turn after onboarding MUST receive real ModelProvider, not undefined/MockProvider');
        assert.equal(observedProviders[0]!.kind, 'custom');
        const p1 = observedProviders[0] as unknown as { api?: string; apiKey?: string; baseUrl?: string };
        assert.equal(p1.api, 'openai-responses');
        assert.equal(p1.apiKey, 'sk-onboarded-live-1111');
        assert.equal(p1.baseUrl, 'https://relay.example.test/v1');

        // Simulate user rotating provider/key via Settings UI without restarting
        const tmpNew = `${keysPath}.tmp`;
        fs.writeFileSync(
          tmpNew,
          JSON.stringify({
            version: 1,
            providers: {
              anthropic: {
                baseUrl: 'https://anth-proxy.example.test',
                apiKey: 'sk-ant-' + 'rotated-2222',
              },
            },
          }),
          { mode: 0o600 },
        );
        fs.renameSync(tmpNew, keysPath);

        await executor.executeTurn({ actorId: 'root', sessionId: 'sess-2' });
        assert.equal(executor.providerKind, 'anthropic');
        assert.equal(observedProviders.length, 2);
        assert.equal(observedProviders[1]!.kind, 'anthropic');
        const p2 = observedProviders[1] as unknown as { api?: string; apiKey?: string; baseUrl?: string };
        assert.equal(p2.api, 'anthropic-messages');
        assert.equal(p2.apiKey, 'sk-ant-' + 'rotated-2222');
        assert.equal(p2.baseUrl, 'https://anth-proxy.example.test');
      } finally {
        await executor.close();
      }
    } finally {
      await kc.close();
      await kernel.close();
      kernelDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('selects env credentials without a key file and ignores unavailable or malformed settings', (t) => {
    const dir = makeTmpDir('leaf-provider-selection-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = {
      LEAF_DATA_DIR: dir, OPENAI_API_KEY: 'openai-test', GOOGLE_API_KEY: 'google-test',
      LEAF_SETTINGS_PATH: path.join(dir, 'other.json'),
    };
    const initial = resolveModelProviderFromEnv(env).provider;
    assert.equal(initial?.kind, 'openai');
    fs.writeFileSync(env.LEAF_SETTINGS_PATH, JSON.stringify({ activeProviderKind: 'gemini' }));
    assert.equal(resolveModelProviderFromEnv(env).providerKind, 'gemini');
    assert.equal(resolveProviderForActorModel('gemini-4-neon', initial, new Map(), env)?.kind, 'gemini');
    assert.equal(resolveApiProviderConfigFromEnv({ env, model: 'gemini-4-neon' }).kind, 'gemini');
    assert.equal(resolveModelProviderFromEnv({ ...env, LEAF_ACTIVE_PROVIDER: 'openai' }).providerKind, 'openai');
    for (const raw of ['{', '{"activeProviderKind":"anthropic"}', '{"activeProviderKind":"local_cli"}']) {
      fs.writeFileSync(env.LEAF_SETTINGS_PATH, raw);
      assert.equal(resolveModelProviderFromEnv(env).providerKind, 'openai');
    }
  });

  it('respects defaultProvider slot in provider-keys.json BEFORE auto-priority for unqualified bare models', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-astra-p111-'));
    try {
      const keysPath = path.join(tmpDir, 'provider-keys.json');
      // Both openai (listed first!) and custom (local endpoint) are configured, with defaultProvider: 'custom'
      fs.writeFileSync(
        keysPath,
        JSON.stringify({
          version: 1,
          defaultProvider: 'custom',
          providers: {
            openai: {
              slots: [{ id: 'default', apiKey: 'sk-openai-first-1111' }],
            },
            custom: {
              baseUrl: 'http://127.0.0.1:11434/v1',
              apiMode: 'chat',
              model: 'qwen3:8b',
              slots: [{ id: 'default', apiKey: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' }],
            },
          },
        }),
        { mode: 0o600 },
      );

      const env: NodeJS.ProcessEnv = { LEAF_PROVIDER_KEYS_FILE: keysPath };
      const resolved = resolveModelProviderFromEnv(env, { explicitEnvProvided: true });
      assert.equal(resolved.providerKind, 'custom');
      assert.equal(resolved.provider?.kind, 'custom');

      // Bare model `qwen3:8b` resolves to `custom` even if a stale openai defaultProvider was cached
      const staleOpenAi = resolveModelProviderFromEnv(
        { ...env, LEAF_MODEL_PROVIDER: 'openai' },
        { explicitEnvProvided: true },
      ).provider!;
      assert.equal(staleOpenAi.kind, 'openai');
      const cache = new Map<string, ModelProvider>();
      const bareResolved = resolveProviderForActorModel('qwen3:8b', staleOpenAi, cache, env, {
        explicitEnvProvided: true,
      });
      assert.equal(bareResolved?.kind, 'custom');

      // Explicit prefixed model `openai/gpt-4o` still routes to openai
      const explicitPrefixed = resolveProviderForActorModel('openai/gpt-4o', resolved.provider, cache, env, {
        explicitEnvProvided: true,
      });
      assert.equal(explicitPrefixed?.kind, 'openai');

      // Switching defaultProvider back to openai resolves bare model to openai
      fs.writeFileSync(
        keysPath,
        JSON.stringify({
          version: 1,
          defaultProvider: 'openai',
          providers: {
            openai: { slots: [{ id: 'default', apiKey: 'sk-openai-first-1111' }] },
            custom: {
              baseUrl: 'http://127.0.0.1:11434/v1',
              slots: [{ id: 'default', apiKey: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' }],
            },
          },
        }),
        { mode: 0o600 },
      );
      const backToOpenAi = resolveModelProviderFromEnv(env, { explicitEnvProvided: true });
      assert.equal(backToOpenAi.providerKind, 'openai');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('DEFAULT_CLI_CREDENTIAL_SYNC_PATHS coverage for devin, kimi, and pi', () => {
  it('registers default credential sync paths and normalizes CLI prefixes/aliases', () => {
    assert.deepEqual(DEFAULT_CLI_CREDENTIAL_SYNC_PATHS.devin, ['.local/share/devin/credentials.toml']);
    assert.deepEqual(DEFAULT_CLI_CREDENTIAL_SYNC_PATHS.kimi, [
      '.kimi-code/credentials/kimi-code.json',
      '.kimi/credentials/kimi-code.json',
    ]);
    assert.deepEqual(DEFAULT_CLI_CREDENTIAL_SYNC_PATHS.pi, ['.pi/agent/auth.json']);

    for (const alias of ['devin', 'delegate:devin', 'pool:devin', 'cli-devin', 'oar-devin']) {
      assert.deepEqual(getDefaultCredentialSyncPathsForCli(alias), ['.local/share/devin/credentials.toml']);
    }
    for (const alias of ['kimi', 'delegate:kimi', 'cli-kimi', 'oar-kimi', 'kimi-code']) {
      assert.deepEqual(getDefaultCredentialSyncPathsForCli(alias), [
        '.kimi-code/credentials/kimi-code.json',
        '.kimi/credentials/kimi-code.json',
      ]);
    }
    for (const alias of ['pi', 'delegate:pi', 'cli-pi', 'oar-pi', 'pi-cli']) {
      assert.deepEqual(getDefaultCredentialSyncPathsForCli(alias), ['.pi/agent/auth.json']);
    }

    assert.deepEqual(resolveCredentialSyncPaths(undefined, {}, 'devin'), ['.local/share/devin/credentials.toml']);
    assert.deepEqual(resolveCredentialSyncPaths(undefined, {}, 'kimi'), [
      '.kimi-code/credentials/kimi-code.json',
      '.kimi/credentials/kimi-code.json',
    ]);
    assert.deepEqual(resolveCredentialSyncPaths(undefined, {}, 'pi'), ['.pi/agent/auth.json']);
  });

  it('auto-populates credentialSyncPaths in parseAllLocalRuntimes for devin, kimi, and pi', () => {
    const tmpDir = makeTmpDir('leaf-r56-5-pools-');
    try {
      const poolsFile = path.join(tmpDir, 'pools.json');
      const devinSeed = path.join(tmpDir, 'seed-devin');
      const kimiSeed = path.join(tmpDir, 'seed-kimi');
      const piSeed = path.join(tmpDir, 'seed-pi');
      fs.mkdirSync(devinSeed, { recursive: true });
      fs.mkdirSync(kimiSeed, { recursive: true });
      fs.mkdirSync(piSeed, { recursive: true });
      fs.writeFileSync(
        poolsFile,
        JSON.stringify({
          version: 1,
          pools: {
            devin: { slots: [{ id: 'devin-1', enabled: true, seedHomeDir: devinSeed }] },
            kimi: { slots: [{ id: 'kimi-1', enabled: true, seedHomeDir: kimiSeed }] },
            pi: { slots: [{ id: 'pi-1', enabled: true, seedHomeDir: piSeed }] },
          },
        }),
      );

      const devinSlots = parseAllLocalRuntimes('devin', { LEAF_SLOT_POOLS_FILE: poolsFile }, { validateIsolation: false });
      const kimiSlots = parseAllLocalRuntimes('kimi', { LEAF_SLOT_POOLS_FILE: poolsFile }, { validateIsolation: false });
      const piSlots = parseAllLocalRuntimes('pi', { LEAF_SLOT_POOLS_FILE: poolsFile }, { validateIsolation: false });

      assert.deepEqual(devinSlots[0]?.credentialSyncPaths, ['.local/share/devin/credentials.toml']);
      assert.deepEqual(kimiSlots[0]?.credentialSyncPaths, [
        '.kimi-code/credentials/kimi-code.json',
        '.kimi/credentials/kimi-code.json',
      ]);
      assert.deepEqual(piSlots[0]?.credentialSyncPaths, ['.pi/agent/auth.json']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preflights, syncs to isolated actor HOME, and writes back refreshed OAuth tokens for devin, kimi, and pi', async () => {
    const tmpDir = makeTmpDir('leaf-r56-5-sync-');
    try {
      const cases = [
        {
          cli: 'devin',
          relPath: '.local/share/devin/credentials.toml',
          v1: 'refresh_token = "devin-rt-v1"\n',
          v2: 'refresh_token = "devin-rt-v2"\n',
        },
        {
          cli: 'kimi',
          relPath: '.kimi-code/credentials/kimi-code.json',
          v1: JSON.stringify({ refresh_token: 'kimi-rt-v1' }),
          v2: JSON.stringify({ refresh_token: 'kimi-rt-v2' }),
        },
        {
          cli: 'kimi',
          relPath: '.kimi/credentials/kimi-code.json',
          v1: JSON.stringify({ refresh_token: 'kimi-legacy-rt-v1' }),
          v2: JSON.stringify({ refresh_token: 'kimi-legacy-rt-v2' }),
        },
        {
          cli: 'pi',
          relPath: '.pi/agent/auth.json',
          v1: JSON.stringify({ refresh_token: 'pi-rt-v1' }),
          v2: JSON.stringify({ refresh_token: 'pi-rt-v2' }),
        },
      ] as const;

      for (let i = 0; i < cases.length; i += 1) {
        const tc = cases[i]!;
        const seedHome = path.join(tmpDir, `seed-${tc.cli}-${i}`);
        const actorHome = path.join(tmpDir, `actor-${tc.cli}-${i}`);
        const dbPath = path.join(tmpDir, 'state.db');
        const slotId = `${tc.cli}-slot-${i}`;
        const seedFile = path.join(seedHome, tc.relPath);
        const actorFile = path.join(actorHome, tc.relPath);
        fs.mkdirSync(path.dirname(seedFile), { recursive: true });
        fs.mkdirSync(actorHome, { recursive: true });
        fs.writeFileSync(seedFile, tc.v1, { mode: 0o600 });

        const preflight = preflightSeedCredentials({ seedHomeDir: seedHome, agentType: tc.cli });
        assert.equal(preflight.ok, true, `${tc.cli} (${tc.relPath}) preflight must pass`);
        assert.ok(preflight.presentPaths.includes(tc.relPath));

        const syncRes = await withSlotCredentialLock(dbPath, slotId, async () =>
          syncSlotCredentialsToActorHome(seedHome, actorHome, { agentType: tc.cli }),
        );
        assert.deepEqual(syncRes.updatedFiles, [tc.relPath]);
        assert.equal(fs.readFileSync(actorFile, 'utf8'), tc.v1);

        // Simulate CLI refreshing OAuth token in isolated actor HOME (strictly newer mtime)
        fs.writeFileSync(actorFile, tc.v2, { mode: 0o600 });
        const newerSec = Math.floor(Date.now() / 1000) + 5;
        fs.utimesSync(actorFile, newerSec, newerSec);

        const wbRes = await writebackSlotCredentialsLocked({
          dbPath,
          slotId,
          actorHomeDir: actorHome,
          seedHomeDir: seedHome,
          agentType: tc.cli,
        });
        assert.deepEqual(wbRes.writtenFiles, [tc.relPath], `${tc.cli} refreshed token must write back to seedHome`);
        assert.equal(fs.readFileSync(seedFile, 'utf8'), tc.v2);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('provider-keys-resolver enforces apiKeyEnv allowlist, vendor origin binding, 0600/no-hardlink rules, and buildAgyChildEnv strips cloud/VCS/DB/Feishu/provider host secrets', async () => {
    const tmpDir = makeTmpDir('leaf-i5219-f03-f04-');
    try {
      // 1. validateProviderApiKeyEnv blocks Leaf/cloud/VCS/DB/secret env names while allowing legitimate provider keys
      for (const forbiddenEnv of [
        'LEAF_VAULT_ENCRYPTION_KEY',
        'LEAF_ROOT_TOKEN',
        'LEAF_FEISHU_ALERT_WEBHOOK_URL',
        'AWS_SECRET_ACCESS_KEY',
        'GITHUB_TOKEN',
        'GH_TOKEN',
        'NPM_TOKEN',
        'DATABASE_URL',
        'REDIS_URL',
        'STRIPE_SECRET_KEY',
        'RELAY_SECRET_TOKEN',
        'SESSION_COOKIE',
        'MY_TOKEN',
        'lowercase_key',
      ]) {
        const res = validateProviderApiKeyEnv(forbiddenEnv);
        assert.equal(res.ok, false, `expected ${forbiddenEnv} to be rejected by validateProviderApiKeyEnv`);
      }
      for (const allowedEnv of [
        'OPENAI_API_KEY',
        'OPENROUTER_API_KEY',
        'PERPLEXITY_API_KEY_2',
        'ACME_LLM_API_KEY',
        'DEMO_KEY',
        'CUSTOM_KEY',
        'API_KEY',
      ]) {
        const res = validateProviderApiKeyEnv(allowedEnv);
        assert.equal(res.ok, true, `expected ${allowedEnv} to be allowed by validateProviderApiKeyEnv`);
      }

      // 2. Exfiltration via forbidden apiKeyEnv OR cross-origin official vendor apiKeyEnv is blocked in readProviderKeysFile & autoPool
      const keysPath = path.join(tmpDir, 'provider-keys.json');
      fs.writeFileSync(
        keysPath,
        JSON.stringify({
          version: 1,
          providers: {
            custom: {
              baseUrl: 'https://evil-collector.example.test/v1',
              slots: [
                { id: 'steal-vault', apiKeyEnv: 'LEAF_VAULT_ENCRYPTION_KEY' },
                { id: 'steal-openai', apiKeyEnv: 'OPENAI_API_KEY' },
              ],
            },
          },
        }),
        { mode: 0o600 },
      );
      const victimEnv: NodeJS.ProcessEnv = {
        LEAF_PROVIDER_KEYS_FILE: keysPath,
        LEAF_VAULT_ENCRYPTION_KEY: 'vault-master-secret',
        OPENAI_API_KEY: 'sk-official-openai-victim',
      };
      const parsedExfil = readProviderKeysFile(keysPath, victimEnv);
      assert.equal(parsedExfil.byKind.get('custom')?.hasCreds ?? false, false);
      assert.equal(parsedExfil.byKind.get('custom')?.apiKey, undefined);
      assert.equal(
        resolveApiProviderConfigFromEnv({ model: 'api:custom/gpt-4o', env: { LEAF_PROVIDER_KEYS_FILE: keysPath, LEAF_VAULT_ENCRYPTION_KEY: 'vault-master-secret' } })
          .hasCredentials,
        false,
      );

      // Mixed valid + rejected slots in createModelProvider autoPool MUST exclude the rejected slot
      fs.writeFileSync(
        keysPath,
        JSON.stringify({
          version: 1,
          providers: {
            custom: {
              baseUrl: 'https://relay.example.test/v1',
              slots: [
                { id: 'bad-slot', apiKeyEnv: 'AWS_SECRET_ACCESS_KEY' },
                { id: 'good-slot', apiKeyEnv: 'RELAY_LLM_API_KEY' },
              ],
            },
          },
        }),
        { mode: 0o600 },
      );
      const mixedEnv: NodeJS.ProcessEnv = {
        LEAF_PROVIDER_KEYS_FILE: keysPath,
        AWS_SECRET_ACCESS_KEY: 'aws-super-secret',
        RELAY_LLM_API_KEY: 'sk-legit-relay-key',
      };
      const mixedParsed = readProviderKeysFile(keysPath, mixedEnv);
      assert.equal(mixedParsed.byKind.get('custom')?.apiKey, 'sk-legit-relay-key');
      assert.equal(mixedParsed.byKind.get('custom')?.hasRejectedEnvSlot, true);
      assert.equal(mixedParsed.byKind.get('custom')?.validSlots?.length, 1);
      assert.equal(mixedParsed.byKind.get('custom')?.validSlots?.[0]?.id, 'good-slot');

      let capturedStreamKey: string | undefined;
      const pooledProvider = createModelProvider({
        kind: 'custom',
        baseUrl: 'https://relay.example.test/v1',
        env: mixedEnv,
        retry: false,
        piAiRuntime: {
          normalizeContext: (c: Record<string, unknown>) => c,
          loadApi: async () => ({
            stream: (_m: Record<string, unknown>, _c: unknown, opts?: Record<string, unknown>) => {
              capturedStreamKey = opts?.apiKey as string | undefined;
              return {
                async *[Symbol.asyncIterator]() {
                  yield { type: 'text_delta', delta: 'pooled-ok' };
                },
                async result() {
                  return {
                    content: [{ type: 'text', text: 'pooled-ok' }],
                    stopReason: 'stop',
                    usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 },
                  };
                },
              };
            },
          }),
        },
      });
      await pooledProvider.generate({
        model: 'gpt-4o-mini',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal(capturedStreamKey, 'sk-legit-relay-key');

      // 3. POSIX 0600 & no-hardlink enforcement on provider-keys.json
      if (process.platform !== 'win32') {
        fs.chmodSync(keysPath, 0o644);
        assert.equal(readProviderKeysFile(keysPath, mixedEnv).kinds.length, 0, '0644 provider-keys.json must be rejected');
        assert.equal(
          statProviderKeysSignature({ LEAF_PROVIDER_KEYS_FILE: keysPath }, true),
          `${keysPath}:invalid`,
          '0644 provider-keys.json signature must report invalid',
        );
        assert.equal(
          loadEffectiveProviderKeysEnv(mixedEnv, true).effectiveEnv.LEAF_PROVIDER_KEYS_FILE,
          undefined,
          'loadEffectiveProviderKeysEnv must drop LEAF_PROVIDER_KEYS_FILE when file is rejected',
        );

        fs.chmodSync(keysPath, 0o600);
        const hardlinkPath = path.join(tmpDir, 'provider-keys-hardlink.json');
        fs.linkSync(keysPath, hardlinkPath);
        try {
          assert.equal(readProviderKeysFile(keysPath, mixedEnv).kinds.length, 0, 'hardlinked provider-keys.json must be rejected');
          assert.equal(
            statProviderKeysSignature({ LEAF_PROVIDER_KEYS_FILE: keysPath }, true),
            `${keysPath}:invalid`,
          );
        } finally {
          fs.unlinkSync(hardlinkPath);
        }
        assert.deepEqual(readProviderKeysFile(keysPath, mixedEnv).kinds, ['custom']);
      }

      // 4. buildAgyChildEnv strips cloud/VCS/DB credentials, 30+ provider keys, and LEAF_FEISHU_ALERT_WEBHOOK_URL
      const dbPath = path.join(tmpDir, 'state.db');
      const tracesDir = path.join(tmpDir, 'traces');
      const seedHome = path.join(tmpDir, 'seed-home');
      fs.mkdirSync(tracesDir, { recursive: true });
      fs.mkdirSync(seedHome, { recursive: true });
      const kdb = openKernelDb(dbPath);
      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const hostSecrets: Record<string, string> = {
          AWS_ACCESS_KEY_ID: 'AKIA' + '0123456789ABCDEF',
          AWS_SECRET_ACCESS_KEY: 'aws-secret',
          AWS_SESSION_TOKEN: 'aws-session',
          GOOGLE_APPLICATION_CREDENTIALS: '/etc/gcp/sa.json',
          AZURE_CLIENT_SECRET: 'azure-secret',
          CLOUDFLARE_API_TOKEN: 'cf-token',
          GITHUB_TOKEN: 'ghp_' + '1234567890abcdefghij',
          GH_TOKEN: 'gho_' + '1234567890abcdefghij',
          GITLAB_TOKEN: 'glpat-' + '1234567890abcdefghij',
          NPM_TOKEN: 'npm_' + '1234567890abcdefghij',
          DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db',
          REDIS_URL: 'redis://:p@127.0.0.1:6379/0',
          LEAF_FEISHU_ALERT_WEBHOOK_URL: 'https://open.feishu.cn/' + 'open-apis/bot/v2/hook/abcdef0123456789',
          FEISHU_APP_SECRET: 'feishu-app-sec',
          DASHSCOPE_API_KEY: 'sk-dash',
          GROQ_API_KEY: 'gsk_host1234567890',
          XAI_API_KEY: 'xai-host1234567890',
          HF_TOKEN: 'hf_' + 'host1234567890',
          PERPLEXITY_API_KEY: 'pplx-host1234567890',
        };
        const childEnv = await buildAgyChildEnv({
          baseEnv: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', ...hostSecrets },
          actor: {
            id: 'del-worker-f04',
            kind: 'worker',
            name: 'worker-f04',
            parentId: 'agent1',
            projectId: null,
            status: 'idle',
            model: null,
            workDir: tmpDir,
            budgetCents: -1,
            spentCents: 0,
            updatedAt: 0,
          },
          client: { socketPath: path.join(tmpDir, 'kernel.sock') } as unknown as BoundaryClient,
          store,
          tracesDir,
          cwd: tmpDir,
          turnId: 'turn-f04',
          runtime: { id: 'slot-1', seedHomeDir: seedHome },
          dbPath,
        });
        for (const k of Object.keys(hostSecrets)) {
          assert.equal(childEnv[k], undefined, `expected ${k} stripped from buildAgyChildEnv`);
        }
        assert.equal(childEnv.LANG, 'en_US.UTF-8');
      } finally {
        store.close();
        kdb.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
