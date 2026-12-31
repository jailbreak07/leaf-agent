import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AgyStreamJsonDriver,
  createHarnessDriverRegistry,
  HarnessDriverRegistry,
  prepareSeededHome,
  resolvePersistentDelegateHomeRoot,
  resolvePersistentHomePath,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type RawRecord,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { ensurePersistentActorHome } from '../src/harness-child-env.ts';
import {
  createBoundedEventLog,
  createBoundedStderrBuffer,
  createBoundedTextBuffer,
  DEFAULT_TURN_STDERR_MAX_BYTES,
  runDirectHarnessAttempt,
  runDirectHarnessDelegateAttempt,
} from '../src/harness-turn-executors.ts';
import {
  BoundaryClient,
  DEFAULT_AUTH_PROBATION_COOLDOWN_MS,
  DEFAULT_AUTH_QUARANTINE_MS,
  DEFAULT_CLI_CREDENTIAL_SYNC_PATHS,
  DefaultFirstEnabledPolicy,
  LiveEventPublisher,
  PersistentWorkerLifecycleManager,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  SeedCredentialPreflightError,
  buildReauthCommandHint,
  buildRuntimeAuthRequiredAlert,
  classifySlotFailure,
  computeSlotCredentialCombinedHash,
  detectSlotAuthExpiredFailure,
  getDefaultCredentialSyncPathsForCli,
  isAmbiguousAuthTimeoutFailure,
  parseAllLocalRuntimes,
  preflightSeedCredentials,
  probeSeedCredentialObservation,
  resolveCredentialSyncPaths,
  resolveLocalRuntimeEnv,
  resolveRuntimeAuthImpactTier,
  resolveSlotCredentialLockPath,
  runAgyCliTurn,
  runDelegateTurn,
  settleSlotAuthExpiredLease,
  snapshotSlotCredentialFiles,
  syncSlotCredentialsToActorHome,
  validateCredentialPayload,
  withSlotCredentialLock,
  writebackSlotCredentialsFromActorHome,
  writebackSlotCredentialsLocked,
  type DelegateExecutionRequest,
  type PreflightSeedCredentialsFsOps,
  type RuntimeProfile,
  type RuntimeRegistryAlert,
  type RuntimeRegistryStateChangeEvent,
} from '../src/index.ts';
import { isQuotaOrRateLimitFailure } from '../src/local-runtime-env.ts';
import type { ProviderErrorRule } from '../src/provider-error-classifier.ts';
import { createTurnWatchdog } from '../src/turn-watchdog.ts';
import { makeFakeWatchdog } from './helpers/records.ts';
import { makeTmpDir } from './helpers/tmp.ts';

async function startTestKernel(prefix: string) {
  const tmpDir = makeTmpDir(prefix);
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  const server = new KernelServer(kdb, {
    socketPath: sockPath,
    tracesDir,
    groupCommitMs: 1,
    idleSweepIntervalMs: 0,
  });
  await server.start();
  const kClient = new KernelClient(sockPath);
  const client = new BoundaryClient(sockPath);
  await kClient.connect();
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  return {
    tmpDir,
    dbPath,
    tracesDir,
    sockPath,
    socketPath: sockPath,
    kdb,
    server,
    kClient,
    client,
    store,
    async cleanup() {
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close().catch(() => {});
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Runtime auth recovery, seed preflight, anti-false-positive probation, and A/B/C tiered alerts', () => {
  it('1) built-in CLI default credentialSyncPaths + bounded passive hash/mtime auto-unquarantine on acquire() breaks 4h re-login deadlock', async () => {
    const tmpDir = makeTmpDir('leaf-i4029-default-creds-');
    try {
      // 1a) Built-in CLI defaults and precedence: explicit > LEAF_CREDENTIAL_SYNC_PATHS > CLI built-in default
      assert.deepEqual(DEFAULT_CLI_CREDENTIAL_SYNC_PATHS.codex, ['.codex/auth.json']);
      assert.deepEqual(getDefaultCredentialSyncPathsForCli('codex'), ['.codex/auth.json']);
      assert.deepEqual(getDefaultCredentialSyncPathsForCli('delegate:codex'), ['.codex/auth.json']);
      assert.deepEqual(getDefaultCredentialSyncPathsForCli('claude'), ['.claude/.credentials.json']);
      assert.deepEqual(resolveCredentialSyncPaths(undefined, {}, 'codex'), ['.codex/auth.json']);
      assert.deepEqual(
        resolveCredentialSyncPaths(undefined, { LEAF_CREDENTIAL_SYNC_PATHS: '.custom/auth.json' }, 'codex'),
        ['.custom/auth.json'],
      );
      assert.deepEqual(resolveCredentialSyncPaths(['.explicit/auth.json'], {}, 'codex'), ['.explicit/auth.json']);
      assert.deepEqual(resolveCredentialSyncPaths([], {}, 'codex'), []);

      // 1b) local-runtime-env automatically populates built-in codex default when unset in pools file / env
      const seedDir = path.join(tmpDir, 'codex-codex-slot-1');
      fs.mkdirSync(path.join(seedDir, '.codex'), { recursive: true });
      const authPath = path.join(seedDir, '.codex', 'auth.json');
      fs.writeFileSync(authPath, JSON.stringify({ tokens: { access_token: 'expired-tok-v1' } }), { mode: 0o600 });
      const fixedSec = Math.floor(Date.now() / 1000) - 600;
      fs.utimesSync(authPath, fixedSec, fixedSec);

      const poolsFile = path.join(tmpDir, 'pools.json');
      fs.writeFileSync(
        poolsFile,
        JSON.stringify({
          version: 1,
          pools: {
            codex: {
              slots: [{ id: 'codex-slot-1', enabled: true, seedHomeDir: seedDir }],
            },
          },
        }),
      );
      const parsedCodex = parseAllLocalRuntimes('codex', { LEAF_SLOT_POOLS_FILE: poolsFile }, { validateIsolation: false });
      assert.equal(parsedCodex.length, 1);
      assert.deepEqual(parsedCodex[0]!.credentialSyncPaths, ['.codex/auth.json']);

      const resolvedCodex = resolveLocalRuntimeEnv('codex', { LEAF_DELEGATE_CODEX_SEED_HOME: seedDir });
      assert.deepEqual(resolvedCodex?.credentialSyncPaths, ['.codex/auth.json']);

      // 1c) Bare RuntimeProfile WITHOUT explicit credentialSyncPaths still probes .codex/auth.json via CLI default
      const bareProfile: RuntimeProfile = {
        id: 'codex-slot-1',
        agentType: 'codex',
        enabled: true,
        seedHomeDir: seedDir,
        maxConcurrency: 4,
        weight: 1,
      };
      const obs1 = probeSeedCredentialObservation(bareProfile, {});
      assert.equal(obs1.kind, 'present');
      if (obs1.kind === 'present') {
        assert.ok(obs1.fileHashes?.['.codex/auth.json'], 'must compute SHA-256 hash of seed credential');
      }

      // 1d) Reproduce 17:24 -> 17:27 deadlock: quarantine codex-slot-1 for 4h -> all_auth_required ->
      //     Owner re-logs in (updating auth.json even with identical mtime!) -> acquire() auto-clears quarantine!
      const dataDir = path.join(tmpDir, 'runtime-data');
      fs.mkdirSync(dataDir, { recursive: true });
      let nowMs = Date.parse('2026-12-19T09:08:47Z');
      const events: RuntimeRegistryStateChangeEvent[] = [];
      const registry = new RuntimeRegistry({
        profiles: [bareProfile],
        policy: new DefaultFirstEnabledPolicy(),
        dataDir,
        env: {},
        now: () => nowMs,
        onStateChange: (ev) => events.push(ev),
      });

      registry.recordAuthExpired('codex-slot-1', {
        reason: '401 Unauthorized: Encountered invalidated oauth token',
        errorCode: 'AUTH_EXPIRED',
        quarantineMs: DEFAULT_AUTH_QUARANTINE_MS,
        nowMs,
      });
      await registry.flushPersistedState();

      // Still quarantined before re-login
      nowMs += 60_000;
      const blocked = registry.acquire({
        agentType: 'codex',
        actorId: 'del-model-before-relogin',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(blocked.ok, false);
      if (!blocked.ok) {
        assert.equal(blocked.reason, 'all_auth_required');
      }

      // Owner runs `codex login --device-auth`: rewrite auth.json with NEW token content, keeping SAME mtime!
      fs.writeFileSync(authPath, JSON.stringify({ tokens: { access_token: 'fresh-tok-v2' } }), { mode: 0o600 });
      fs.utimesSync(authPath, fixedSec, fixedSec);

      // 3 minutes later (17:27), well inside 4h quarantine window, acquire() detects hash change and auto-clears!
      nowMs += 3 * 60_000;
      const admitted = registry.acquire({
        agentType: 'codex',
        actorId: 'del-model-12605864',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(admitted.ok, true, 'acquire() must auto-clear quarantine when seed auth.json hash updates');
      if (admitted.ok) {
        assert.equal(admitted.lease.runtime.id, 'codex-slot-1');
        admitted.lease.release();
      }
      assert.ok(events.some((e) => e.kind === 'auth_quarantine_cleared' && e.runtimeId === 'codex-slot-1'));

      // 1e) Persistence across process restart: quarantine -> restart registry -> rewrite auth.json (same mtime) -> auto-clears!
      nowMs += 10_000;
      registry.recordAuthExpired('codex-slot-1', {
        reason: '401 Unauthorized: second outage',
        nowMs,
      });
      await registry.flushPersistedState();

      const restarted = new RuntimeRegistry({
        profiles: [bareProfile],
        policy: new DefaultFirstEnabledPolicy(),
        dataDir,
        env: {},
        now: () => nowMs,
      });
      assert.equal(restarted.observeSnapshots('codex', nowMs)[0]?.state, 'auth_required');

      // Update auth.json with v3 content (still same mtime!) -> restarted registry detects persisted seed hash change
      fs.writeFileSync(authPath, JSON.stringify({ tokens: { access_token: 'fresh-tok-v3' } }), { mode: 0o600 });
      fs.utimesSync(authPath, fixedSec, fixedSec);
      nowMs += 10_000;
      const afterRestartAcq = restarted.acquire({
        agentType: 'codex',
        actorId: 'del-model-after-restart',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(afterRestartAcq.ok, true, 'restarted registry must detect seed hash change and clear quarantine');
      if (afterRestartAcq.ok) afterRestartAcq.lease.release();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2) seed credential preflight catches ENOENT & EACCES with structured diagnostics and NEVER triggers 4h auth_required quarantine', async () => {
    const env = await startTestKernel('leaf-i4029-preflight-');
    const chmodRestore: Array<{ p: string; mode: number }> = [];
    try {
      // 2a) Unit preflight diagnostics for EACCES via injected fsOps (always runs even as root)
      const eaccesErr = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      const eaccesFsOps: PreflightSeedCredentialsFsOps = {
        realpathSync: fs.realpathSync,
        lstatSync: fs.lstatSync,
        statSync: fs.statSync,
        accessSync: () => {
          throw eaccesErr;
        },
      };
      const seedWithConfigOnly = path.join(env.tmpDir, 'seed-codex-missing-auth');
      fs.mkdirSync(path.join(seedWithConfigOnly, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(seedWithConfigOnly, '.codex', 'config.toml'), 'model = "gpt-5"\n');

      const unreadableRes = preflightSeedCredentials({
        seedHomeDir: seedWithConfigOnly,
        agentType: 'codex',
        env: {},
        fsOps: eaccesFsOps,
      });
      assert.equal(unreadableRes.ok, false);
      assert.equal(unreadableRes.code, 'seed_home_unreadable');
      assert.ok(unreadableRes.errorCodes.includes('EACCES'));

      // 2b) Missing .codex/auth.json while .codex/config.toml exists (exact 09:08 scenario!)
      const missingRes = preflightSeedCredentials({
        seedHomeDir: seedWithConfigOnly,
        agentType: 'codex',
        env: {},
      });
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.code, 'seed_credential_missing');
      assert.deepEqual(missingRes.missingPaths, ['.codex/auth.json']);
      assert.equal(missingRes.diagnostics[0]?.status, 'missing');
      assert.equal(missingRes.diagnostics[0]?.errnoCode, 'ENOENT');

      // syncSlotCredentialsToActorHome with requirePresent throws SeedCredentialPreflightError instead of silently skipping
      const actorHome = path.join(env.tmpDir, 'actor-home');
      fs.mkdirSync(actorHome, { recursive: true });
      assert.throws(
        () =>
          syncSlotCredentialsToActorHome(seedWithConfigOnly, actorHome, {
            agentType: 'codex',
            requirePresent: true,
            env: {},
          }),
        (err: unknown) => err instanceof SeedCredentialPreflightError && err.code === 'seed_credential_missing',
      );

      // 2c) End-to-end runDelegateTurn: missing .codex/auth.json fails fast as host_env_error:seed_credential_missing,
      //     NEVER invokes Codex CLI, NEVER quarantines codex-slot-1 for 4h, and NEVER emits user auth alert!
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'issue.create',
        issue: { id: 'I4029', num: 4029, title: 'I4029 preflight test', status: 'doing', assigneeId: 'agent1' },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-model-92ae5952',
          kind: 'worker',
          name: 'CodexWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:codex',
          workDir: env.tmpDir,
          issueId: 'I4029',
        },
      });
      await env.kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-92ae5952',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I4029',
          payload: { goal: 'verify preflight stops empty CODEX_HOME' },
        },
      });

      const regAlerts: RuntimeRegistryAlert[] = [];
      const registry = new RuntimeRegistry({
        profiles: [
          {
            id: 'codex-slot-1',
            agentType: 'codex',
            enabled: true,
            seedHomeDir: seedWithConfigOnly,
            maxConcurrency: 4,
            weight: 1,
          },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(env.tmpDir, 'rt-state'),
        env: {},
        onAlert: (a) => regAlerts.push(a),
      });

      let cliSpawnCount = 0;
      const acq1 = await env.client.acquireTurn('del-model-92ae5952', 't-preflight-enoent');
      assert.equal(acq1.ok, true);
      if (!acq1.ok) return;
      const resMissing = await runDelegateTurn({
        actor: env.store.actors.get('del-model-92ae5952')!,
        peekedInbox: env.store.inbox.peek('del-model-92ae5952'),
        store: env.store,
        client: env.client,
        tracesDir: env.tracesDir,
        sessionId: 's-preflight-1',
        turnId: 't-preflight-enoent',
        leaseEpoch: acq1.leaseEpoch,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(env.client, 'del-model-92ae5952', 't-preflight-enoent'),
        runtimeRegistry: registry,
        delegateExecutor: {
          async runDelegate(_req: DelegateExecutionRequest) {
            cliSpawnCount += 1;
            return { exitCode: 1, text: '', stderr: 'HTTP 401 Unauthorized', durationMs: 5 };
          },
        },
        env: {},
      });
      await env.client.releaseTurn('del-model-92ae5952', 't-preflight-enoent', acq1.leaseEpoch);

      assert.equal(cliSpawnCount, 0, 'preflight must block launching Codex when .codex/auth.json is missing');
      assert.equal(resMissing.status, 'failed');
      assert.equal(resMissing.reason, 'host_env_error:seed_credential_missing');
      assert.equal(
        registry.getSnapshots('codex')[0]?.state,
        'active',
        'host seed ENOENT must NEVER trigger 4h auth_required quarantine',
      );
      assert.equal(regAlerts.filter((a) => a.code === 'runtime_auth_required').length, 0);
      assert.equal(env.store.inbox.peek('user', 20).length, 0);

      // 2d) Real filesystem chmod 0o000 (EACCES) on .codex/auth.json (when non-root)
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const authFile = path.join(seedWithConfigOnly, '.codex', 'auth.json');
        fs.writeFileSync(authFile, JSON.stringify({ tokens: { access_token: 'valid-tok' } }), { mode: 0o600 });
        fs.chmodSync(authFile, 0o000);
        chmodRestore.push({ p: authFile, mode: 0o600 });

        assert.throws(
          () => syncSlotCredentialsToActorHome(seedWithConfigOnly, actorHome, { agentType: 'codex', env: {} }),
          (err: unknown) => err instanceof SeedCredentialPreflightError && err.code === 'seed_credential_unreadable',
        );

        const acq2 = await env.client.acquireTurn('del-model-92ae5952', 't-preflight-eacces');
        assert.equal(acq2.ok, true);
        if (!acq2.ok) return;
        const resEacces = await runDelegateTurn({
          actor: env.store.actors.get('del-model-92ae5952')!,
          peekedInbox: env.store.inbox.peek('del-model-92ae5952'),
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: 's-preflight-2',
          turnId: 't-preflight-eacces',
          leaseEpoch: acq2.leaseEpoch,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, 'del-model-92ae5952', 't-preflight-eacces'),
          runtimeRegistry: registry,
          delegateExecutor: {
            async runDelegate() {
              cliSpawnCount += 1;
              return { exitCode: 1, text: '', stderr: 'HTTP 401 Unauthorized', durationMs: 5 };
            },
          },
          env: {},
        });
        await env.client.releaseTurn('del-model-92ae5952', 't-preflight-eacces', acq2.leaseEpoch);

        assert.equal(cliSpawnCount, 0);
        assert.equal(resEacces.status, 'failed');
        assert.equal(resEacces.reason, 'host_env_error:seed_credential_unreadable');
        assert.equal(
          registry.getSnapshots('codex')[0]?.state,
          'active',
          'host EACCES permission fault must NEVER trigger 4h auth_required quarantine',
        );
        assert.equal(env.store.inbox.peek('user', 20).length, 0);
      }
    } finally {
      for (const { p, mode } of chmodRestore.reverse()) {
        try {
          fs.chmodSync(p, mode);
        } catch {
          // ignore
        }
      }
      await env.cleanup();
    }
  });

  it('3) anti-false-positive probation: ambiguous "authentication failed or timed out" (17:10 AppArmor storm) uses short probation + failover with 0 4h quarantines and 0 Feishu alerts, escalating only after confirmed post-probation repeat', async () => {
    const env = await startTestKernel('leaf-i4029-ambiguous-probation-');
    try {
      const apparmorAmbiguousStderr =
        'authentication failed or timed out | stderr: warning: --mode auto is not available: AppArmor restricts unprivileged user namespaces';
      const explicit401Stderr = 'HTTP 401 Unauthorized: Encountered invalidated oauth token for user';

      // 3a) Classifier confidence distinction
      assert.equal(isAmbiguousAuthTimeoutFailure({ stderr: apparmorAmbiguousStderr }), true);
      assert.equal(isAmbiguousAuthTimeoutFailure({ httpStatus: 401, stderr: apparmorAmbiguousStderr }), false);
      assert.equal(isAmbiguousAuthTimeoutFailure({ stderr: explicit401Stderr }), false);

      const cAmbig = classifySlotFailure({ stderr: apparmorAmbiguousStderr });
      assert.equal(cAmbig.outcome, 'transient_error');
      assert.equal(cAmbig.errorCode, 'AUTH_TIMEOUT_TRANSIENT');

      const dAmbig = detectSlotAuthExpiredFailure({ exitCode: 1, stderr: apparmorAmbiguousStderr, toolCallsCount: 0 });
      assert.equal(dAmbig, null);

      const dHard = detectSlotAuthExpiredFailure({ exitCode: 1, stderr: explicit401Stderr, toolCallsCount: 0 });
      assert.equal(dHard?.authConfidence, 'high');

      // 3b) Reproduce 17:10 incident: 3 healthy Agy slots hit ambiguous timeout simultaneously,
      //     fail over to 4th slot acct-4 -> 0 4h quarantines, 0 user alerts, slots auto-recover after 45s!
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: env.tmpDir },
      });

      const slotIds = ['acct-1', 'acct-2', 'acct-3', 'acct-4'] as const;
      const profiles: RuntimeProfile[] = slotIds.map((id, idx) => {
        const seed = path.join(env.tmpDir, `seed-${id}`);
        fs.mkdirSync(path.join(seed, '.gemini'), { recursive: true });
        fs.writeFileSync(path.join(seed, '.gemini', 'oauth_creds.json'), JSON.stringify({ slot: id }));
        return {
          id,
          agentType: 'agy',
          enabled: true,
          seedHomeDir: seed,
          upstreamProxyUrl: `http://127.0.0.1:${19701 + idx}`,
          credentialSyncPaths: ['.gemini/oauth_creds.json'],
          maxConcurrency: 4,
          weight: 1,
        };
      });

      let nowMs = Date.parse('2026-12-19T09:10:05Z');
      const regAlerts: RuntimeRegistryAlert[] = [];
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(env.tmpDir, 'agy-rt'),
        env: {},
        now: () => nowMs,
        onAlert: (a) => regAlerts.push(a),
      });

      await env.kClient.request({
        op: 'issue.create',
        issue: { id: 'I4029', num: 4029, title: 'I4029 probation test', status: 'doing', assigneeId: 'agent1' },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-storm',
          kind: 'worker',
          name: 'StormWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy',
          workDir: env.tmpDir,
          issueId: 'I4029',
        },
      });
      await env.kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-sim-storm',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I4029',
          payload: { goal: 'survive 17:10 transient AppArmor startup timeout' },
        },
      });

      const attemptedSlots: string[] = [];
      const acq = await env.client.acquireTurn('del-sim-storm', 't-storm-1');
      assert.equal(acq.ok, true);
      if (!acq.ok) return;
      const stormRes = await runDelegateTurn({
        actor: env.store.actors.get('del-sim-storm')!,
        peekedInbox: env.store.inbox.peek('del-sim-storm'),
        store: env.store,
        client: env.client,
        tracesDir: env.tracesDir,
        sessionId: 's-storm-1',
        turnId: 't-storm-1',
        leaseEpoch: acq.leaseEpoch,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(env.client, 'del-sim-storm', 't-storm-1'),
        runtimeRegistry: registry,
        delegateExecutor: {
          async runDelegate(req: DelegateExecutionRequest) {
            const rtId = req.runtimeId ?? 'unknown';
            attemptedSlots.push(rtId);
            if (rtId !== 'acct-4') {
              return { exitCode: 1, text: '', stderr: apparmorAmbiguousStderr, durationMs: 25 };
            }
            return { exitCode: 0, text: 'completed cleanly on acct-4', stderr: '', durationMs: 40 };
          },
        },
        env: {},
      });
      await env.client.releaseTurn('del-sim-storm', 't-storm-1', acq.leaseEpoch);

      // Ambiguous "authentication failed or timed out" is treated as a retryable transient
      // network/startup error rather than auth_required — zero 4h quarantines, zero Feishu alerts,
      // and the inbox message remains queued for retry instead of triggering permanent hold.
      assert.equal(stormRes.status, 'failed');
      assert.notEqual(stormRes.reason, 'delegate_auth_required:agy');
      assert.equal(stormRes.retryExhausted, false);
      assert.deepEqual(attemptedSlots, ['acct-1']);

      const snapsNow = registry.getSnapshots('agy', nowMs);
      for (const id of ['acct-1', 'acct-2', 'acct-3', 'acct-4']) {
        const snap = snapsNow.find((s) => s.profile.id === id);
        assert.equal(snap?.state, 'active', `${id} must remain active, NOT 4h auth_required`);
        assert.equal(snap?.authQuarantinedUntil, null);
      }
      assert.equal(regAlerts.filter((a) => a.code === 'runtime_auth_required').length, 0);
      assert.equal(env.store.inbox.peek('user', 20).length, 0, 'ambiguous storm must emit 0 alerts to user/Feishu');

      // 3c) Direct RuntimeRegistry.recordAuthProbation two-strike confirmation still works cleanly:
      const firstProb = registry.recordAuthProbation('acct-1', {
        reason: apparmorAmbiguousStderr,
        errorCode: 'AUTH_TIMEOUT_AMBIGUOUS',
        nowMs,
        actorId: 'del-sim-first-check',
      });
      assert.equal(firstProb.promotedToAuthRequired, false);
      assert.equal(registry.getSnapshots('agy', nowMs).find((s) => s.profile.id === 'acct-1')?.state, 'cooldown');

      // After 45s probation cooldown elapses, acct-1 automatically becomes active again
      nowMs += DEFAULT_AUTH_PROBATION_COOLDOWN_MS + 1_000;
      assert.equal(registry.getSnapshots('agy', nowMs).find((s) => s.profile.id === 'acct-1')?.state, 'active');

      // If acct-1 fails AGAIN after its probation cooldown elapsed (within 5m window),
      // recordAuthProbation promotes it to real auth_required.
      const promoted = registry.recordAuthProbation('acct-1', {
        reason: apparmorAmbiguousStderr,
        errorCode: 'AUTH_TIMEOUT_AMBIGUOUS',
        nowMs,
        actorId: 'del-sim-second-check',
      });
      assert.equal(promoted.promotedToAuthRequired, true);
    } finally {
      await env.cleanup();
    }
  });

  it('4) A/B/C impact-tiered alert routing + exact actionable host/slot/reauth guidance in harness-turn-settlement', () => {
    const tmpDir = makeTmpDir('leaf-i4029-tiered-alerts-');
    try {
      const mkSeed = (name: string) => {
        const d = path.join(tmpDir, name);
        fs.mkdirSync(path.join(d, '.codex'), { recursive: true });
        fs.writeFileSync(path.join(d, '.codex', 'auth.json'), '{}');
        return d;
      };
      const codexSeed = mkSeed('codex-codex-slot-1');
      const agySeed1 = mkSeed('agy-slot-1');
      const agySeed2 = mkSeed('agy-slot-2');
      const nowMs = Date.parse('2026-12-19T09:08:47Z');

      // Helper assertions
      assert.equal(
        buildReauthCommandHint({ rawCli: 'codex', seedHomeDir: '/var/lib/leaf/codex-homes/codex-slot-1' }),
        'env HOME=/var/lib/leaf/codex-homes/codex-slot-1 CODEX_HOME=/var/lib/leaf/codex-homes/codex-slot-1/.codex codex login --device-auth',
      );
      assert.equal(buildReauthCommandHint({ rawCli: 'pi' }), 'pi');
      assert.equal(
        buildReauthCommandHint({ rawCli: 'pi', seedHomeDir: '/tmp/pi-slot-1' }),
        'env HOME=/tmp/pi-slot-1 PI_CODING_AGENT_DIR=/tmp/pi-slot-1/.pi/agent pi',
      );
      assert.equal(
        resolveRuntimeAuthImpactTier({
          actor: { id: 'del-model-1', parentId: 'agent1', kind: 'worker' },
          engine: 'delegate:codex',
          remainingHealthy: 1,
        }),
        'C',
      );
      assert.equal(
        resolveRuntimeAuthImpactTier({
          actor: { id: 'del-model-1', parentId: 'agent1', kind: 'worker' },
          engine: 'delegate:codex',
          remainingHealthy: 0,
        }),
        'B',
      );
      assert.equal(
        resolveRuntimeAuthImpactTier({
          actor: { id: 'agent1', parentId: null, kind: 'root' },
          engine: 'pool:agy',
          remainingHealthy: 0,
        }),
        'A',
      );

      // --- Tier C: single slot down while healthy slots remain -> silent to user, structured log emitted ---
      const agyReg = new RuntimeRegistry({
        profiles: [
          {
            id: 'agy-slot-1',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: agySeed1,
            upstreamProxyUrl: 'http://127.0.0.1:19801',
            maxConcurrency: 4,
            weight: 1,
          },
          {
            id: 'agy-slot-2',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: agySeed2,
            upstreamProxyUrl: 'http://127.0.0.1:19802',
            maxConcurrency: 4,
            weight: 1,
          },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        now: () => nowMs,
      });

      const acqC = agyReg.acquire({
        agentType: 'agy',
        actorId: 'del-sim-w1',
        actorKind: 'worker',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(acqC.ok, true);
      if (!acqC.ok) return;

      const structuredLogs: Record<string, unknown>[] = [];
      const tierC = settleSlotAuthExpiredLease({
        runtimeLease: acqC.lease,
        slotAuth: { outcome: 'auth_expired', reason: 'HTTP 401 token expired', errorCode: 'AUTH_EXPIRED', authConfidence: 'high' },
        actor: { id: 'del-sim-w1', parentId: 'agent1', kind: 'worker' },
        engine: 'delegate:agy',
        rawCli: 'agy',
        hostname: 'host-02',
        onStructuredLog: (rec) => structuredLogs.push(rec),
        nowMs,
      });
      assert.equal(tierC.impactTier, 'C');
      assert.equal(tierC.suppressedUserAlert, true);
      assert.equal(tierC.alert, undefined, 'Tier C must NOT emit noisy user/Feishu alert when remainingHealthy > 0');
      assert.equal(tierC.parentAlert, undefined);
      assert.equal(structuredLogs.length, 1);
      assert.equal(structuredLogs[0]!.event, 'runner.runtime.auth_required.tier_c_suppressed');
      assert.equal(structuredLogs[0]!.runtimeId, 'agy-slot-1');
      assert.equal(structuredLogs[0]!.hostname, 'host-02');
      assert.equal(structuredLogs[0]!.remainingHealthy, 1);

      // --- Tier B: non-root sub-model pool (delegate:codex) exhausted -> non-panic system_alert + parent alert ---
      const codexReg = new RuntimeRegistry({
        profiles: [
          {
            id: 'codex-slot-1',
            agentType: 'codex',
            enabled: true,
            seedHomeDir: codexSeed,
            maxConcurrency: 4,
            weight: 1,
          },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        now: () => nowMs,
      });
      const acqB = codexReg.acquire({
        agentType: 'codex',
        actorId: 'del-model-92ae5952',
        actorKind: 'worker',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(acqB.ok, true);
      if (!acqB.ok) return;

      const tierB = settleSlotAuthExpiredLease({
        runtimeLease: acqB.lease,
        slotAuth: { outcome: 'auth_expired', reason: '401 Unauthorized', errorCode: 'AUTH_EXPIRED', authConfidence: 'high' },
        actor: { id: 'del-model-92ae5952', parentId: 'agent1', kind: 'worker' },
        engine: 'delegate:codex',
        rawCli: 'codex',
        hostname: 'host-02',
        nowMs,
      });
      assert.equal(tierB.impactTier, 'B');
      assert.ok(tierB.alert, 'Tier B must emit non-panic ops system_alert');
      assert.equal(tierB.alert.targetActorId, 'user');
      assert.equal(tierB.alert.kind, 'system_alert');
      assert.equal(tierB.alert.dedupKey, 'runtime_auth_exhausted:codex');
      const bPayload = tierB.alert.payload as Record<string, unknown>;
      assert.equal(bPayload.impactTier, 'B');
      assert.equal(bPayload.severity, 'warning');
      assert.equal(bPayload.hostname, 'host-02');
      assert.equal(bPayload.runtimeId, 'codex-slot-1');
      const bText = String(bPayload.text ?? '');
      assert.match(bText, /仅 codex 子模型池暂不可用，主控与其他模型正常运行/);
      assert.match(bText, /host-02/);
      assert.match(bText, /codex-slot-1/);
      assert.match(bText, /codex login --device-auth/);
      assert.doesNotMatch(bText, /相关对话和任务会暂时停住/);
      assert.doesNotMatch(bText, /控制台恢复/);

      // Tier B also notifies Master (parentId = 'agent1') so coordinator can route around codex
      assert.ok(tierB.parentAlert, 'Tier B must notify parent/Master to route around exhausted sub-pool');
      assert.equal(tierB.parentAlert.targetActorId, 'agent1');
      assert.equal((tierB.parentAlert.payload as Record<string, unknown>).event, 'runner.runtime.subpool_auth_exhausted');

      // --- Tier A: root/Master pool exhausted -> high-priority critical alert with host, slot, and reauth guidance ---
      const acqA = agyReg.acquire({
        agentType: 'agy',
        actorId: 'agent1',
        actorKind: 'root',
        priorRuntimeId: null,
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: nowMs + 1_000,
      });
      assert.equal(acqA.ok, true);
      if (!acqA.ok) return;

      const tierA = settleSlotAuthExpiredLease({
        runtimeLease: acqA.lease,
        slotAuth: { outcome: 'auth_expired', reason: '401 Unauthorized', errorCode: 'AUTH_REQUIRED', authConfidence: 'high' },
        actor: { id: 'agent1', parentId: null, kind: 'root' },
        engine: 'pool:agy',
        rawCli: 'agy',
        hostname: 'host-02',
        nowMs: nowMs + 1_000,
      });
      assert.equal(tierA.impactTier, 'A');
      assert.ok(tierA.alert, 'Tier A root pool exhaustion must emit high-priority alert to user');
      assert.equal(tierA.alert.targetActorId, 'user');
      assert.equal(tierA.alert.kind, 'alert');
      assert.equal(tierA.alert.readUrgency, 'now');
      assert.equal(tierA.alert.dedupKey, 'runtime_auth_exhausted:agy');
      assert.equal(tierA.parentAlert, undefined);
      const aPayload = tierA.alert.payload as Record<string, unknown>;
      assert.equal(aPayload.impactTier, 'A');
      assert.equal(aPayload.priority, 'high');
      assert.equal(aPayload.severity, 'critical');
      assert.equal(aPayload.poolExhausted, true);
      const aText = String(aPayload.text ?? '');
      assert.match(aText, /host-02/);
      assert.match(aText, /agy-slot-2/);
      assert.match(aText, /agy/);
      assert.match(aText, /重新登录/);

      // Direct buildRuntimeAuthRequiredAlert call also supports Tier B explicitly
      const directB = buildRuntimeAuthRequiredAlert({
        actor: { id: 'del-model-1', parentId: 'agent1', kind: 'worker' },
        engine: 'delegate:codex',
        rawCli: 'codex',
        runtimeId: 'codex-slot-1',
        reason: '401 Unauthorized',
        errorCode: 'AUTH_EXPIRED',
        remainingHealthy: 0,
        quarantinedUntil: nowMs + DEFAULT_AUTH_QUARANTINE_MS,
        poolExhausted: true,
        hostname: 'host-02',
        seedHomeDir: '/var/lib/leaf/codex-homes/codex-slot-1',
      });
      assert.equal(directB.kind, 'system_alert');
      assert.match(String((directB.payload as Record<string, unknown>).text), /codex login --device-auth/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Slot credential lock, bidirectional refresh-token writeback, and codex app-server warm cap governance', () => {
  it('1) withSlotCredentialLock strictly serializes concurrent in-process callers FIFO, isolates distinct slots, and handles timeouts without deadlocking subsequent waiters', async () => {
    const tmp = makeTmpDir('leaf-i4029-p2-lock-');
    const dbPath = path.join(tmp, 'state.db');
    try {
      let activeOnSlotA = 0;
      let maxActiveOnSlotA = 0;
      const order: string[] = [];

      const runTask = (slotId: string, label: string, holdMs: number) =>
        withSlotCredentialLock(dbPath, slotId, async () => {
          if (slotId === 'slot-a') {
            activeOnSlotA += 1;
            maxActiveOnSlotA = Math.max(maxActiveOnSlotA, activeOnSlotA);
          }
          order.push(`start:${label}`);
          await delay(holdMs);
          order.push(`end:${label}`);
          if (slotId === 'slot-a') {
            activeOnSlotA -= 1;
          }
          return label;
        });

      const results = await Promise.all([
        runTask('slot-a', 'a1', 35),
        runTask('slot-a', 'a2', 20),
        runTask('slot-a', 'a3', 15),
        runTask('slot-b', 'b1', 20),
      ]);
      assert.deepEqual(results, ['a1', 'a2', 'a3', 'b1']);
      assert.equal(maxActiveOnSlotA, 1, 'same-slot callers must never overlap');

      const aEvents = order.filter((e) => e.endsWith(':a1') || e.endsWith(':a2') || e.endsWith(':a3'));
      assert.deepEqual(
        aEvents,
        ['start:a1', 'end:a1', 'start:a2', 'end:a2', 'start:a3', 'end:a3'],
        'same-slot waiters must execute strictly in FIFO order',
      );

      // Timeout resilience: waiter 2 times out while waiter 1 holds the lock; waiter 3 MUST still wait for waiter 1 and succeed!
      let holderActive = false;
      let waiter3SawHolderActive = false;
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((resolve) => {
        releaseHolder = resolve;
      });

      const p1 = withSlotCredentialLock(dbPath, 'slot-timeout', async () => {
        holderActive = true;
        await holderReady;
        await delay(15);
        holderActive = false;
        return 'p1-ok';
      });
      // Give p1 a tick to enter critical section
      await delay(10);

      const p2 = withSlotCredentialLock(
        dbPath,
        'slot-timeout',
        async () => 'p2-should-not-run',
        30,
      );
      const p3 = withSlotCredentialLock(dbPath, 'slot-timeout', async () => {
        waiter3SawHolderActive = holderActive;
        return 'p3-ok';
      });

      await assert.rejects(p2, /Timed out/);
      releaseHolder();
      const [r1, r3] = await Promise.all([p1, p3]);
      assert.equal(r1, 'p1-ok');
      assert.equal(r3, 'p3-ok');
      assert.equal(waiter3SawHolderActive, false, 'timed-out waiter must NEVER allow waiter 3 to bypass active holder');
      assert.equal(fs.existsSync(resolveSlotCredentialLockPath(dbPath, 'slot-timeout')), false, 'lock file cleaned up');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2) writebackSlotCredentialsFromActorHome safely writes back refreshed valid tokens atomically, rejects corrupt/stale payloads, and blocks symlink escapes', async () => {
    const tmp = makeTmpDir('leaf-i4029-p2-writeback-');
    const seedDir = path.join(tmp, 'seed-slot-alpha');
    const actorADir = path.join(tmp, 'actor-a');
    const actorBDir = path.join(tmp, 'actor-b');
    try {
      fs.mkdirSync(path.join(seedDir, '.codex'), { recursive: true });
      fs.mkdirSync(path.join(actorADir, '.codex'), { recursive: true });
      fs.mkdirSync(path.join(actorBDir, '.codex'), { recursive: true });

      const seedAuth = path.join(seedDir, '.codex', 'auth.json');
      const actorAAuth = path.join(actorADir, '.codex', 'auth.json');
      const actorBAuth = path.join(actorBDir, '.codex', 'auth.json');

      const v1Payload = JSON.stringify({
        tokens: { access_token: 'access-v1', refresh_token: 'refresh-v1' },
        last_refresh: '2026-12-19T08:00:00.000Z',
      });
      fs.writeFileSync(seedAuth, v1Payload, { mode: 0o640 });
      const t1 = Math.floor(Date.now() / 1000) - 300;
      fs.utimesSync(seedAuth, t1, t1);

      // Sync seed -> actorA (preserves seed mtime)
      const sync1 = syncSlotCredentialsToActorHome(seedDir, actorADir, { agentType: 'codex', env: {} });
      assert.deepEqual(sync1.updatedFiles, ['.codex/auth.json']);
      const baseActorSnaps = snapshotSlotCredentialFiles(actorADir, { agentType: 'codex', env: {} });
      const baseSeedSnaps = snapshotSlotCredentialFiles(seedDir, { agentType: 'codex', env: {} });

      // Unchanged actor file -> skipped
      const wbUnchanged = writebackSlotCredentialsFromActorHome(actorADir, seedDir, {
        agentType: 'codex',
        env: {},
        baselineActorSnapshots: baseActorSnaps,
        baselineSeedSnapshots: baseSeedSnaps,
      });
      assert.deepEqual(wbUnchanged.writtenFiles, []);
      assert.equal(wbUnchanged.skippedFiles[0]?.reason, 'unchanged_since_baseline');

      // Corrupt / truncated / empty JSON payloads -> MUST be rejected, seed stays intact!
      assert.equal(validateCredentialPayload('.codex/auth.json', Buffer.from('')).ok, false);
      assert.equal(validateCredentialPayload('.codex/auth.json', Buffer.from('   \n')).ok, false);
      assert.equal(validateCredentialPayload('.codex/auth.json', Buffer.from('{"tokens":')).ok, false);
      assert.equal(validateCredentialPayload('.codex/auth.json', Buffer.from('{}')).ok, false);
      assert.equal(validateCredentialPayload('.codex/auth.json', Buffer.from('["array"]')).ok, false);

      fs.writeFileSync(actorAAuth, '{"tokens": {"access_token": "truncated');
      const wbCorrupt = writebackSlotCredentialsFromActorHome(actorADir, seedDir, {
        agentType: 'codex',
        env: {},
        baselineActorSnapshots: baseActorSnaps,
        baselineSeedSnapshots: baseSeedSnaps,
      });
      assert.deepEqual(wbCorrupt.writtenFiles, []);
      assert.match(wbCorrupt.skippedFiles[0]?.reason ?? '', /^invalid_payload:invalid_json/);
      assert.equal(fs.readFileSync(seedAuth, 'utf8'), v1Payload, 'seed must remain untouched on corrupt actor payload');

      // Actor A validly refreshes refresh_token R1 -> R2
      const v2Payload = JSON.stringify({
        tokens: { access_token: 'access-v2', refresh_token: 'refresh-v2' },
        last_refresh: '2026-12-19T09:00:00.000Z',
      });
      fs.writeFileSync(actorAAuth, v2Payload, { mode: 0o600 });
      const t2 = t1 + 120;
      fs.utimesSync(actorAAuth, t2, t2);

      const wbSuccess = writebackSlotCredentialsFromActorHome(actorADir, seedDir, {
        agentType: 'codex',
        env: {},
        baselineActorSnapshots: baseActorSnaps,
        baselineSeedSnapshots: baseSeedSnaps,
      });
      assert.deepEqual(wbSuccess.writtenFiles, ['.codex/auth.json']);
      assert.deepEqual(wbSuccess.errors, []);
      assert.equal(fs.readFileSync(seedAuth, 'utf8'), v2Payload, 'seed must receive atomic refreshed token R2');
      // Verify no leftover temp files in seed/.codex
      const seedEntries = fs.readdirSync(path.join(seedDir, '.codex'));
      assert.deepEqual(seedEntries, ['auth.json']);
      // Verify safe mode preserved (0o640 or 0o600, zero world bits)
      const seedMode = fs.statSync(seedAuth).mode & 0o777;
      assert.equal(seedMode & 0o077 & ~0o040, 0, 'seed credential must never become world-readable or group-writable');

      // Stale actor B (holding older last_refresh even with newer filesystem mtime!) MUST NOT clobber seed R2
      const stalePayload = JSON.stringify({
        tokens: { access_token: 'access-v1-stale', refresh_token: 'refresh-v1-stale' },
        last_refresh: '2026-12-19T08:30:00.000Z',
      });
      fs.writeFileSync(actorBAuth, stalePayload, { mode: 0o600 });
      const t3 = t2 + 60;
      fs.utimesSync(actorBAuth, t3, t3);

      const wbStale = writebackSlotCredentialsFromActorHome(actorBDir, seedDir, {
        agentType: 'codex',
        env: {},
      });
      assert.deepEqual(wbStale.writtenFiles, []);
      assert.equal(wbStale.skippedFiles[0]?.reason, 'seed_timestamp_newer');
      assert.equal(fs.readFileSync(seedAuth, 'utf8'), v2Payload, 'stale actor must NEVER overwrite newer seed');

      // Worker B locked bidirectional sync now receives R2 from seed!
      const dbPath = path.join(tmp, 'state.db');
      const lockedSync = await withSlotCredentialLock(path.dirname(dbPath), 'slot-alpha', () => {
        const writeback = writebackSlotCredentialsFromActorHome(actorBDir, seedDir, {
          requireNewerTimestamp: true,
          agentType: 'codex',
          env: {},
        });
        const sync = syncSlotCredentialsToActorHome(seedDir, actorBDir, {
          agentType: 'codex',
          env: {},
        });
        return { writeback, sync };
      });
      assert.deepEqual(lockedSync.writeback.writtenFiles, []);
      assert.deepEqual(lockedSync.sync.updatedFiles, ['.codex/auth.json']);
      assert.equal(fs.readFileSync(actorBAuth, 'utf8'), v2Payload, 'Worker B must receive refreshed R2 from seed');

      // Symlink escape guard
      const outsideSecret = path.join(tmp, 'outside-secret.json');
      fs.writeFileSync(outsideSecret, '{"secret":"do-not-touch"}');
      const escapeActorDir = path.join(tmp, 'actor-escape');
      fs.mkdirSync(path.join(escapeActorDir, '.codex'), { recursive: true });
      fs.symlinkSync(outsideSecret, path.join(escapeActorDir, '.codex', 'auth.json'));
      const wbEscape = writebackSlotCredentialsFromActorHome(escapeActorDir, seedDir, {
        agentType: 'codex',
        env: {},
      });
      assert.deepEqual(wbEscape.writtenFiles, []);
      assert.ok(wbEscape.errors.length > 0, 'symlink escape must be rejected');
      assert.equal(fs.readFileSync(seedAuth, 'utf8'), v2Payload);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3) ensurePersistentActorHome promotes fresher actor tokens under withSlotCredentialLock before prepareSeededHome so refreshSeedCredentials never clobbers a refreshed token with an older seed', async () => {
    const tmp = makeTmpDir('leaf-i4029-p2-preseed-wb-');
    const seedDir = path.join(tmp, 'seed-codex');
    const dbPath = path.join(tmp, 'state.db');
    try {
      fs.mkdirSync(path.join(seedDir, '.codex'), { recursive: true });
      const seedAuth = path.join(seedDir, '.codex', 'auth.json');
      const v1 = JSON.stringify({
        tokens: { access_token: 'acc-1', refresh_token: 'ref-1' },
        last_refresh: '2026-12-19T08:00:00.000Z',
      });
      fs.writeFileSync(seedAuth, v1, { mode: 0o600 });
      const t1 = Math.floor(Date.now() / 1000) - 600;
      fs.utimesSync(seedAuth, t1, t1);

      const actorHome1 = await ensurePersistentActorHome({
        seedHomeDir: seedDir,
        slotId: 'codex-slot-1',
        actorId: 'worker-a',
        dbPath,
        engine: 'codex',
        baseEnv: {},
      });
      const actorAuth = path.join(actorHome1, '.codex', 'auth.json');
      assert.equal(fs.readFileSync(actorAuth, 'utf8'), v1);

      // Simulate worker-a refreshing OAuth token locally (e.g., before crash or turn restart)
      const v2 = JSON.stringify({
        tokens: { access_token: 'acc-2', refresh_token: 'ref-2' },
        last_refresh: '2026-12-19T09:15:00.000Z',
      });
      fs.writeFileSync(actorAuth, v2, { mode: 0o600 });
      const t2 = t1 + 300;
      fs.utimesSync(actorAuth, t2, t2);

      // Re-prepare worker-a's persistent home -> MUST NOT overwrite v2 with stale v1; MUST promote v2 to seed!
      const actorHome2 = await ensurePersistentActorHome({
        seedHomeDir: seedDir,
        slotId: 'codex-slot-1',
        actorId: 'worker-a',
        dbPath,
        engine: 'codex',
        baseEnv: {},
      });
      assert.equal(actorHome2, actorHome1);
      assert.equal(fs.readFileSync(actorAuth, 'utf8'), v2, 'fresher actor token must survive re-seeding');
      assert.equal(fs.readFileSync(seedAuth, 'utf8'), v2, 'fresher actor token must be promoted to seed');

      // New worker-b cold-starting on the same slot now immediately gets v2!
      const actorBHome = await ensurePersistentActorHome({
        seedHomeDir: seedDir,
        slotId: 'codex-slot-1',
        actorId: 'worker-b',
        dbPath,
        engine: 'codex',
        baseEnv: {},
      });
      assert.equal(fs.readFileSync(path.join(actorBHome, '.codex', 'auth.json'), 'utf8'), v2);

      // Now simulate operator re-login updating seed to v3 -> both workers pick up v3 cleanly!
      const v3 = JSON.stringify({
        tokens: { access_token: 'acc-3', refresh_token: 'ref-3' },
        last_refresh: '2026-12-19T10:30:00.000Z',
      });
      fs.writeFileSync(seedAuth, v3, { mode: 0o600 });
      const t3 = t2 + 300;
      fs.utimesSync(seedAuth, t3, t3);

      await ensurePersistentActorHome({
        seedHomeDir: seedDir,
        slotId: 'codex-slot-1',
        actorId: 'worker-a',
        dbPath,
        engine: 'codex',
        baseEnv: {},
      });
      assert.equal(fs.readFileSync(actorAuth, 'utf8'), v3, 'operator re-login v3 must propagate to actor-a');
      assert.equal(fs.readFileSync(seedAuth, 'utf8'), v3, 'seed must keep operator re-login v3');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4) runDelegateTurn retries ONCE on the same slot without quarantining when 401 collides with a concurrent seed credential refresh', async () => {
    const tmp = makeTmpDir('leaf-i4029-p2-401-retry-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const seedDir = path.join(tmp, 'seed-codex');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(path.join(seedDir, '.codex'), { recursive: true });

    const authPath = path.join(seedDir, '.codex', 'auth.json');
    const v1 = JSON.stringify({
      tokens: { access_token: 'old-acc', refresh_token: 'old-ref' },
      last_refresh: '2026-12-19T08:00:00.000Z',
    });
    const v2 = JSON.stringify({
      tokens: { access_token: 'new-acc', refresh_token: 'new-ref' },
      last_refresh: '2026-12-19T09:00:00.000Z',
    });
    fs.writeFileSync(authPath, v1, { mode: 0o600 });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);
    const bClient = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await server.start();
      await kClient.connect();
      await bClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/default', workDir: tmp },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I1001', num: 1001, title: 'Test concurrent refresh retry', status: 'doing', assigneeId: 'agent1' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-model-b',
          kind: 'worker',
          name: 'CodexWorkerB',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:codex',
          workDir: tmp,
          issueId: 'I1001',
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-b',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I1001',
          payload: { goal: 'Run test check' },
        },
      });

      const profiles: RuntimeProfile[] = [
        {
          id: 'codex-slot-1',
          agentType: 'codex',
          enabled: true,
          seedHomeDir: seedDir,
          credentialSyncPaths: ['.codex/auth.json'],
          maxConcurrency: 2,
          weight: 1,
        },
      ];
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: path.join(tmp, 'rt-state'),
      });
      const lifecycle = new PersistentWorkerLifecycleManager();

      let attempts = 0;
      const hashBefore = computeSlotCredentialCombinedHash(seedDir, { agentType: 'codex', env: {} });
      assert.ok(hashBefore);

      const acqTurn = await bClient.acquireTurn('del-model-b', 'turn-p2-1');
      assert.equal(acqTurn.ok, true);
      if (!acqTurn.ok) return;

      const actor = store.actors.get('del-model-b')!;
      const peekedInbox = store.inbox.peek('del-model-b', 10);
      const summary = await runDelegateTurn({
        actor,
        peekedInbox,
        client: bClient,
        store,
        tracesDir,
        sessionId: 'sess-p2-1',
        turnId: 'turn-p2-1',
        leaseEpoch: acqTurn.leaseEpoch,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        live: new LiveEventPublisher(bClient, actor.id, 'turn-p2-1'),
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        env: {},
        runtimeRegistry: registry,
        workerLifecycle: lifecycle,
        delegateExecutor: {
          async runDelegate() {
            attempts += 1;
            if (attempts === 1) {
              // Simulate Worker A refreshing & writing back v2 to seedHomeDir while Worker B hit 401 on v1!
              fs.writeFileSync(authPath, v2, { mode: 0o600 });
              return {
                exitCode: 1,
                aborted: false,
                text: '',
                error: 'HTTP 401 Unauthorized: Encountered invalidated oauth token for user',
                stderr: 'HTTP 401 Unauthorized: Encountered invalidated oauth token for user',
                events: [{ type: 'error', message: 'HTTP 401 Unauthorized: invalidated oauth token' }],
                durationMs: 25,
              };
            }
            return {
              exitCode: 0,
              aborted: false,
              text: 'Recovered cleanly with refreshed credential v2',
              stderr: '',
              events: [],
              durationMs: 20,
            };
          },
        },
      });
      await bClient.releaseTurn('del-model-b', 'turn-p2-1', acqTurn.leaseEpoch);

      assert.equal(attempts, 2, 'must retry once on the same slot after concurrent seed credential refresh');
      assert.equal(summary.status, 'completed');
      const snap = registry.getSnapshots('codex').find((s) => s.profile.id === 'codex-slot-1');
      assert.equal(snap?.state, 'active', 'slot must NOT be quarantined for 4h after concurrent refresh recovery');
    } finally {
      store.close();
      await bClient.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('delegate-direct credential locking, baseline sampling, utimesSync, nested timestamps, and warm reuse sync', () => {
  it('syncSlotCredentialsToActorHome aligns mtime even when dstHash === srcHash, and nested logical timestamps block stale overwrite', () => {
    const tmp = makeTmpDir('leaf-auth-sync-3a-');
    try {
      const seedDir = path.join(tmp, 'seed-claude');
      const actorDir = path.join(tmp, 'actor-a');
      fs.mkdirSync(path.join(seedDir, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(actorDir, '.claude'), { recursive: true });

      const seedCred = path.join(seedDir, '.claude', '.credentials.json');
      const actorCred = path.join(actorDir, '.claude', '.credentials.json');

      const v1 = JSON.stringify({
        claudeAiOauth: {
          accessToken: 'at-v1',
          refreshToken: 'rt-v1',
          expiresAt: 1_760_000_000_000,
        },
      });
      fs.writeFileSync(seedCred, v1, { mode: 0o600 });
      const oldTime = Math.floor(Date.now() / 1000) - 600;
      fs.utimesSync(seedCred, oldTime, oldTime);

      // Copy without preserving mtime (simulating copyFileAtomically leaving a newer wall-clock mtime)
      fs.copyFileSync(seedCred, actorCred);
      assert.ok(
        fs.statSync(actorCred).mtimeMs > fs.statSync(seedCred).mtimeMs + 1000,
        'precondition: actor copy has wall-clock mtime newer than seed',
      );

      // syncSlotCredentialsToActorHome MUST still align mtime even though content hashes match!
      syncSlotCredentialsToActorHome(seedDir, actorDir, { agentType: 'claude', env: {} });
      assert.ok(
        Math.abs(fs.statSync(actorCred).mtimeMs - fs.statSync(seedCred).mtimeMs) < 5,
        'syncSlotCredentialsToActorHome must align mtime even when dstHash === srcHash',
      );

      // Nested logical timestamps: validateCredentialPayload extracts claudeAiOauth.expiresAt, expiry_date, and opencode expires
      const parsedClaude = validateCredentialPayload('.claude/.credentials.json', Buffer.from(v1));
      assert.equal(parsedClaude.ok, true);
      if (parsedClaude.ok) assert.equal(parsedClaude.parsedTimestampMs, 1_760_000_000_000);

      const parsedOpenCode = validateCredentialPayload(
        '.local/share/opencode/auth.json',
        Buffer.from(JSON.stringify({ anthropic: { type: 'oauth', access: 'a', refresh: 'r', expires: 1_760_003_600_000 } })),
      );
      assert.equal(parsedOpenCode.ok, true);
      if (parsedOpenCode.ok) assert.equal(parsedOpenCode.parsedTimestampMs, 1_760_003_600_000);

      // Relative duration like expires: 3600 must NOT be mistaken for epoch 1970
      const parsedRelative = validateCredentialPayload(
        'auth.json',
        Buffer.from(JSON.stringify({ access_token: 'x', expires: 3600, expires_in: 3600 })),
      );
      assert.equal(parsedRelative.ok, true);
      if (parsedRelative.ok) assert.equal(parsedRelative.parsedTimestampMs, null);

      // Seed advances to v2 with newer claudeAiOauth.expiresAt (even with OLDER filesystem mtime than actor's stale v1)
      const v2 = JSON.stringify({
        claudeAiOauth: {
          accessToken: 'at-v2',
          refreshToken: 'rt-v2',
          expiresAt: 1_760_007_200_000,
        },
      });
      fs.writeFileSync(seedCred, v2, { mode: 0o600 });
      fs.utimesSync(seedCred, oldTime + 10, oldTime + 10);

      // Give actor's stale v1 a NEWER filesystem mtime (T2 > T1)
      const futureMtime = Math.floor(Date.now() / 1000);
      fs.utimesSync(actorCred, futureMtime, futureMtime);

      const wbStale = writebackSlotCredentialsFromActorHome(actorDir, seedDir, { agentType: 'claude', env: {} });
      assert.deepEqual(wbStale.writtenFiles, []);
      assert.equal(wbStale.skippedFiles[0]?.reason, 'seed_timestamp_newer');
      assert.equal(fs.readFileSync(seedCred, 'utf8'), v2, 'stale claudeAiOauth.expiresAt must NEVER overwrite newer seed');

      // Fresher actor v3 MUST write back cleanly
      const v3 = JSON.stringify({
        claudeAiOauth: {
          accessToken: 'at-v3',
          refreshToken: 'rt-v3',
          expiresAt: 1_760_010_800_000,
        },
      });
      fs.writeFileSync(actorCred, v3, { mode: 0o600 });
      const wbFresh = writebackSlotCredentialsFromActorHome(actorDir, seedDir, { agentType: 'claude', env: {} });
      assert.deepEqual(wbFresh.writtenFiles, ['.claude/.credentials.json']);
      assert.equal(fs.readFileSync(seedCred, 'utf8'), v3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('delegate-direct locks seed sync before baseline sampling, prevents stale H1 overwrite over concurrent H2 (even without logical timestamps), and syncs seed on warm reuse', async () => {
    const env = await startTestKernel('leaf-auth-sync-direct-');
    try {
      const persistentRoot = path.join(env.tmpDir, 'persistent-homes');
      const seedDir = path.join(env.tmpDir, 'seed-slot-alpha');
      const credRel = '.custom-auth/opaque.json';
      fs.mkdirSync(path.join(seedDir, '.custom-auth'), { recursive: true });

      const h0Payload = JSON.stringify({ token: 'H0-very-old' });
      const h1Payload = JSON.stringify({ token: 'H1-seed-at-start' });
      const h2Payload = JSON.stringify({ token: 'H2-refreshed-by-worker-B' });

      const t0 = Math.floor(Date.now() / 1000) - 300;
      const t1 = t0 + 60;

      // Seed currently holds H1 with mtime T0
      const seedFile = path.join(seedDir, credRel);
      fs.writeFileSync(seedFile, h1Payload, { mode: 0o600 });
      fs.utimesSync(seedFile, t0, t0);

      // Actor A already has a persistent home with stale H0 (triggering the baseline mtime mismatch bug previously)
      const actorId = 'del-claude-a1b2c3';
      const slotId = 'slot-alpha';
      const actorHome = resolvePersistentHomePath({
        persistentRootDir: persistentRoot,
        slotId: `claude-${slotId}`,
        actorId,
      }).homeDir;
      fs.mkdirSync(path.join(actorHome, '.custom-auth'), { recursive: true });
      const actorFile = path.join(actorHome, credRel);
      fs.writeFileSync(actorFile, h0Payload, { mode: 0o600 });
      fs.utimesSync(actorFile, t0 - 120, t0 - 120);

      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: actorId, name: 'Worker A', kind: 'worker', status: 'idle', model: 'delegate:claude', workDir: env.tmpDir },
      });

      const workerBHome = path.join(env.tmpDir, 'worker-b-home');
      fs.mkdirSync(path.join(workerBHome, '.custom-auth'), { recursive: true });
      const workerBFile = path.join(workerBHome, credRel);
      fs.writeFileSync(workerBFile, h2Payload, { mode: 0o600 });
      fs.utimesSync(workerBFile, t1, t1);

      const testEnv: NodeJS.ProcessEnv = {
        LEAF_DELEGATE_HOMES_DIR: persistentRoot,
      };
      assert.equal(resolvePersistentDelegateHomeRoot(testEnv), fs.realpathSync(persistentRoot));

      const openedHomeIsolations: Array<HarnessOpenOptions['homeIsolation']> = [];
      let actorFileContentAtPrompt = '';
      let actorFileMtimeAtPrompt = 0;

      const caps = {
        transport: 'stdio' as const,
        supportsPersistentSession: true,
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'none' as const,
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        supportsLiveModelSwitch: false,
        supportsLiveEffortSwitch: false,
        supportsLivePermissionSwitch: false,
        supportsNativeSandbox: false,
        attribution: 'none' as const,
        queue: { durable: false },
        refusedOptions: {},
        resumeSemantics: { systemPrompt: 'immediate' as const, model: 'immediate' as const, cwdEnforced: false },
      };

      const makeDirectDriver = (): HarnessDriver => ({
        id: 'claude',
        transport: 'stdio',
        continuationKey: 'claude',
        matchesModel: () => true,
        normalizeModel: (m) => m,
        capabilities: () => caps,
        probe: async () => ({ driverId: 'claude', transport: 'stdio', available: true }),
        open: async (openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> => {
          openedHomeIsolations.push(openOpts.homeIsolation);
          const seeded = openOpts.homeIsolation
            ? await prepareSeededHome(openOpts.homeIsolation)
            : null;
          const observers = new Set<(rec: RawRecord) => void>();
          const retained: RawRecord[] = [];
          let seq = 0;
          const emit = (rec: RawRecord) => {
            retained.push(rec);
            for (const o of [...observers]) o(rec);
          };
          return {
            driverId: 'claude',
            capabilities: caps,
            externalSessionId: 'sid-sync-1',
            pid: 99111,
            records: () => retained,
            setInteractionHandler: () => {},
            subscribeRaw: (obs) => {
              observers.add(obs);
              return () => { observers.delete(obs); };
            },
            prompt: async (input) => {
              // Capture what actor A sees on disk at prompt time
              const isFirstPrompt = !actorFileContentAtPrompt;
              actorFileContentAtPrompt = fs.readFileSync(actorFile, 'utf8');
              actorFileMtimeAtPrompt = fs.statSync(actorFile).mtimeMs;

              if (isFirstPrompt) {
                // While Worker A is mid-turn (and never modifies credentials), Worker B writes H2 (mtime T1) to seed!
                const wbB = await writebackSlotCredentialsLocked({
                  dbPath: env.dbPath,
                  slotId,
                  actorHomeDir: workerBHome,
                  seedHomeDir: seedDir,
                  credentialSyncPaths: [credRel],
                  agentType: 'claude',
                  env: testEnv,
                });
                assert.deepEqual(wbB.writtenFiles, [credRel], 'Worker B must successfully rotate seed to H2');
              }

              queueMicrotask(() => {
                emit({
                  kind: 'frame',
                  sessionId: 'sid-sync-1',
                  agentPath: [],
                  seq: ++seq,
                  receivedAt: Date.now(),
                  frameType: 'assistant',
                  native: {},
                  events: [{ type: 'text_delta', text: 'done without touching creds' }],
                });
                emit({
                  kind: 'frame',
                  sessionId: 'sid-sync-1',
                  agentPath: [],
                  seq: ++seq,
                  receivedAt: Date.now(),
                  frameType: 'result',
                  native: {},
                  events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'done without touching creds' }],
                });
              });
              return { ok: true, requestId: input.inputId };
            },
            queue: async (input) => ({ ok: true, requestId: input.inputId }),
            withdraw: async (id) => ({ ok: true, requestId: id }),
            abort: async () => ({ ok: true, requestId: 'abort' }),
            dispose: async () => {
              await seeded?.cleanup().catch(() => {});
            },
          };
        },
      });

      const driver = makeDirectDriver();
      const registry = { resolve: () => driver };
      const workerLifecycle = new PersistentWorkerLifecycleManager({ closeTimeoutMs: 2_000 });
      const actorRec = env.store.actors.get(actorId)!;

      // Turn 1 (cold open): Worker A starts with H0 in actorHome, seed has H1 (mtime T0).
      // Mid-turn, Worker B rotates seed to H2 (mtime T1). Worker A finishes without modifying credentials.
      const turn1 = await runDirectHarnessDelegateAttempt({
        params: {
          actor: actorRec,
          peekedInbox: [],
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: 's-sync-1',
          turnId: 't-sync-1',
          leaseEpoch: 1,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, actorId, 't-sync-1'),
        },
        rawCli: 'claude',
        wtInfo: { worktreeRoot: env.tmpDir, delegateCwd: env.tmpDir },
        env: testEnv,
        runtimeEnv: {},
        localRuntime: {
          id: slotId,
          seedHomeDir: seedDir,
          credentialSyncPaths: [credRel],
        },
        seedHomeDir: seedDir,
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        resumeSid: null,
        attemptPrompt: 'turn 1',
        attemptStartedAt: Date.now(),
        watchdog: makeFakeWatchdog(),
        watchdogTimedOutReason: () => null,
        registry,
        workerLifecycle,
        reusableWarmHandle: null,
        resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
        onDelegateEvent: () => {},
      });

      assert.equal(turn1.result.exitCode, 0);
      assert.equal(actorFileContentAtPrompt, h1Payload, 'Worker A must receive H1 synced under lock before prompt');
      assert.ok(
        Math.abs(actorFileMtimeAtPrompt - t0 * 1000) < 5,
        `actor credential mtime must stay aligned to seed T0 (${t0 * 1000}), got ${actorFileMtimeAtPrompt}`,
      );
      assert.equal(openedHomeIsolations.length, 1);
      assert.equal(
        openedHomeIsolations[0]?.mode === 'persistent' ? openedHomeIsolations[0].seedHomeDir : undefined,
        undefined,
        'driver.open must NOT re-read seedHomeDir outside withSlotCredentialLock after locked pre-sync',
      );
      assert.equal(
        fs.readFileSync(seedFile, 'utf8'),
        h2Payload,
        'CRITICAL I4146: unmodified Worker A MUST NOT overwrite Worker B newer H2 in seedHomeDir with stale H1',
      );
      assert.ok(turn1.retainedSessionHandle, 'Turn 1 should retain warm session handle for warm reuse check');

      // Turn 2 (WARM REUSE): Worker A reuses retained warm handle (skipping driver.open!).
      // Seed currently holds H2 (while Worker A's persistent home still held H1 from Turn 1).
      // Before warm prompt runs, Worker A's persistent home MUST be synced to H2!
      const warmHandle = turn1.retainedSessionHandle!;
      const origPrompt = (warmHandle.session as HarnessSession).prompt.bind(warmHandle.session);
      let actorFileAtWarmPrompt = '';
      (warmHandle.session as { prompt: HarnessSession['prompt'] }).prompt = async (input) => {
        actorFileAtWarmPrompt = fs.readFileSync(actorFile, 'utf8');
        return await origPrompt(input);
      };

      const turn2 = await runDirectHarnessDelegateAttempt({
        params: {
          actor: actorRec,
          peekedInbox: [],
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: 's-sync-2',
          turnId: 't-sync-2',
          leaseEpoch: 2,
          reserveCents: 10,
          committedSeq: 1,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, actorId, 't-sync-2'),
        },
        rawCli: 'claude',
        wtInfo: { worktreeRoot: env.tmpDir, delegateCwd: env.tmpDir },
        env: testEnv,
        runtimeEnv: {},
        localRuntime: {
          id: slotId,
          seedHomeDir: seedDir,
          credentialSyncPaths: [credRel],
        },
        seedHomeDir: seedDir,
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        resumeSid: 'sid-sync-1',
        attemptPrompt: 'turn 2 warm reuse',
        attemptStartedAt: Date.now(),
        watchdog: makeFakeWatchdog(),
        watchdogTimedOutReason: () => null,
        registry,
        workerLifecycle,
        reusableWarmHandle: warmHandle,
        resolveSecurity: () => ({ sandboxMode: 'workspace_write', permissionMode: 'auto' }),
        onDelegateEvent: () => {},
      });

      assert.equal(turn2.result.exitCode, 0);
      assert.equal(openedHomeIsolations.length, 1, 'warm reuse must skip driver.open');
      assert.equal(
        actorFileAtWarmPrompt,
        h2Payload,
        'CRITICAL I4146: warm session reuse must sync latest seed H2 into persistentActorHomeDir before prompt',
      );
      assert.equal(fs.readFileSync(seedFile, 'utf8'), h2Payload);

      await Promise.resolve(turn2.retainedSessionHandle?.closeProcess()).catch(() => {});
      await workerLifecycle.shutdown();
    } finally {
      await env.cleanup();
    }
  });
});

describe('RuntimeRegistry.recordAuthProbation persistence, reconciliation, non-sliding window & cross-process visibility', () => {
  function makeProfiles(tmp: string): RuntimeProfile[] {
    const seedA = path.join(tmp, 'seed-a');
    const seedB = path.join(tmp, 'seed-b');
    fs.mkdirSync(seedA, { recursive: true });
    fs.mkdirSync(seedB, { recursive: true });
    return [
      {
        id: 'slot-a',
        agentType: 'agy',
        enabled: true,
        seedHomeDir: seedA,
        upstreamProxyUrl: 'http://127.0.0.1:19401',
        maxConcurrency: 2,
        weight: 1,
      },
      {
        id: 'slot-b',
        agentType: 'agy',
        enabled: true,
        seedHomeDir: seedB,
        upstreamProxyUrl: 'http://127.0.0.1:19402',
        maxConcurrency: 2,
        weight: 1,
      },
    ];
  }

  it('4A) sibling disk writes and reconcileCommittedRuntimeStates preserve authProbation cooldown and persist Gateway fields', async () => {
    const tmp = makeTmpDir('leaf-i4147-4a-');
    try {
      const dataDir = path.join(tmp, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      let nowMs = Date.parse('2026-12-19T12:00:00Z');
      const profiles = makeProfiles(tmp);

      const reg = new RuntimeRegistry({
        profiles,
        dataDir,
        now: () => nowMs,
      });

      // Strike 1 on slot-a: 60s probation
      const p1 = reg.recordAuthProbation('slot-a', {
        probationMs: 60_000,
        reason: 'authentication failed or timed out',
        nowMs,
        actorId: 'w-1',
      });
      assert.equal(p1.promotedToAuthRequired, false);
      assert.equal(p1.cooldownUntil, nowMs + 60_000);

      // Immediately trigger a sibling disk write on slot-b (and flush!) — previously this triggered
      // reconcileCommittedRuntimeStates and wiped slot-a's in-memory probation cooldown to null!
      reg.recordRateLimit429('slot-b', { retryAfterMs: 15_000, reason: '429', nowMs });
      await reg.flushPersistedState();

      // Clear slot-b's 429 via recordSuccess (which also triggers another disk commit + reconcile!)
      // so slot-b becomes active while slot-a must REMAIN in probation cooldown.
      nowMs += 20_000;
      reg.recordSuccess('slot-b', nowMs, nowMs);
      await reg.flushPersistedState();
      const snaps = reg.getSnapshots('agy', nowMs);
      const snapA = snaps.find((s) => s.profile.id === 'slot-a')!;
      assert.equal(snapA.state, 'cooldown', 'slot-a must remain in probation cooldown after sibling disk flush');
      assert.equal(snapA.cooldownUntil, p1.cooldownUntil);
      assert.equal(snapA.authProbationUntil, p1.cooldownUntil);
      assert.equal(snapA.authProbationReason, 'authentication failed or timed out');
      assert.equal(snapA.available, 0);

      // acquire() must skip slot-a and pick slot-b
      const acq = reg.acquire({
        agentType: 'agy',
        actorId: 'w-2',
        priorRuntimeId: 'slot-a',
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(acq.ok, true);
      if (acq.ok) {
        assert.equal(acq.lease.runtime.id, 'slot-b', 'acquire must NOT select slot-a during active probation');
        acq.lease.release();
      }

      // Verify raw runtime-state.json has exact Gateway-visible fields (authProbationUntil / authProbationReason)
      const statePath = path.join(dataDir, 'runtime-state.json');
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
        runtimes: Record<string, { authProbationUntil?: number; authProbationReason?: string }>;
      };
      assert.equal(raw.runtimes['slot-a']?.authProbationUntil, p1.cooldownUntil);
      assert.equal(raw.runtimes['slot-a']?.authProbationReason, 'authentication failed or timed out');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4B) probation deadline is non-sliding during active window and reliably promotes to auth_required after deadline elapses (single & cross-process)', async () => {
    const tmp = makeTmpDir('leaf-i4147-4b-');
    try {
      const dataDir = path.join(tmp, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const t0 = Date.parse('2026-12-19T12:10:00Z');
      let nowMs = t0;
      const profiles = makeProfiles(tmp);

      const regA = new RuntimeRegistry({
        profiles,
        dataDir,
        now: () => nowMs,
      });

      // Strike 1 at t0: probationUntil = t0 + 60_000
      const s1 = regA.recordAuthProbation('slot-a', {
        probationMs: 60_000,
        reason: 'ambiguous auth timeout',
        nowMs: t0,
        actorId: 'w-1',
      });
      assert.equal(s1.promotedToAuthRequired, false);
      assert.equal(s1.cooldownUntil, t0 + 60_000);

      // Concurrent failure at t0 + 25_000 MUST NOT slide probationUntil forward to t0 + 85_000
      nowMs = t0 + 25_000;
      const sConcurrent = regA.recordAuthProbation('slot-a', {
        probationMs: 60_000,
        reason: 'ambiguous auth timeout',
        nowMs,
        actorId: 'w-2',
      });
      assert.equal(sConcurrent.promotedToAuthRequired, false);
      assert.equal(
        sConcurrent.cooldownUntil,
        t0 + 60_000,
        'concurrent hit within active probation must keep original deadline fixed (non-sliding)',
      );
      await regA.flushPersistedState();

      // Separate peer process loads persisted runtime-state.json at t0 + 30_000 -> sees slot-a in probation!
      let peerNowMs = t0 + 30_000;
      const regPeer = new RuntimeRegistry({
        profiles,
        dataDir,
        now: () => peerNowMs,
      });
      const peerSnapA = regPeer.getSnapshots('agy', peerNowMs).find((s) => s.profile.id === 'slot-a')!;
      assert.equal(peerSnapA.state, 'cooldown', 'peer process must observe persisted probation cooldown');
      assert.equal(peerSnapA.authProbationUntil, t0 + 60_000);
      assert.equal(peerSnapA.authProbationReason, 'ambiguous auth timeout');

      // Peer acquire() at t0 + 30_000 skips slot-a
      const peerAcq = regPeer.acquire({
        agentType: 'agy',
        actorId: 'peer-worker',
        priorRuntimeId: 'slot-a',
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs: peerNowMs,
      });
      assert.equal(peerAcq.ok, true);
      if (peerAcq.ok) {
        assert.equal(peerAcq.lease.runtime.id, 'slot-b');
        peerAcq.lease.release();
      }

      // After original 60s deadline elapses (t0 + 61_000), peer strikes again -> promotedToAuthRequired = true!
      peerNowMs = t0 + 61_000;
      const promoted = regPeer.recordAuthProbation('slot-a', {
        probationMs: 60_000,
        reason: 'ambiguous auth timeout',
        nowMs: peerNowMs,
        actorId: 'peer-worker-2',
      });
      assert.equal(
        promoted.promotedToAuthRequired,
        true,
        'cross-process post-probation repeat must promote to auth_required',
      );
      await regPeer.flushPersistedState();

      const rawAfterPromote = JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime-state.json'), 'utf8')) as {
        runtimes: Record<string, { authProbationUntil?: number }>;
      };
      assert.equal(
        rawAfterPromote.runtimes['slot-a']?.authProbationUntil,
        undefined,
        'persisted authProbationUntil must be cleared upon promotion',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4C) stale in-flight lease success does NOT wipe newer probation, while post-probation success clears persisted probation', async () => {
    const tmp = makeTmpDir('leaf-i4147-4c-');
    try {
      const dataDir = path.join(tmp, 'data');
      fs.mkdirSync(dataDir, { recursive: true });
      const t0 = Date.parse('2026-12-19T12:20:00Z');
      let nowMs = t0;
      const profiles = makeProfiles(tmp);

      const reg = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir,
        now: () => nowMs,
      });

      // Lease acquired BEFORE probation starts
      const preLeaseRes = reg.acquire({
        agentType: 'agy',
        actorId: 'w-pre',
        priorRuntimeId: 'slot-a',
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(preLeaseRes.ok, true);
      if (!preLeaseRes.ok) return;
      assert.equal(preLeaseRes.lease.runtime.id, 'slot-a');

      // Sibling turn records probation on slot-a at t0 + 1000
      nowMs = t0 + 1_000;
      reg.recordAuthProbation('slot-a', { probationMs: 45_000, reason: 'auth timeout', nowMs });

      // Older in-flight lease finishes with success -> MUST NOT wipe newer probation!
      preLeaseRes.lease.settle({ kind: 'success', nowMs: t0 + 2_000 });
      await reg.flushPersistedState();

      const snapMid = reg.getSnapshots('agy', t0 + 5_000).find((s) => s.profile.id === 'slot-a')!;
      assert.equal(snapMid.state, 'cooldown', 'stale pre-probation lease success must NOT clear newer probation');
      assert.equal(snapMid.authProbationUntil, t0 + 46_000);

      // After probation elapses (t0 + 50_000), a fresh turn succeeds on slot-a -> clears persisted probation!
      nowMs = t0 + 50_000;
      const postLeaseRes = reg.acquire({
        agentType: 'agy',
        actorId: 'w-post',
        priorRuntimeId: 'slot-a',
        priorSessionId: null,
        priorLastTurnAtMs: null,
        priorCompacted: false,
        nowMs,
      });
      assert.equal(postLeaseRes.ok, true);
      if (postLeaseRes.ok) {
        assert.equal(postLeaseRes.lease.runtime.id, 'slot-a');
        postLeaseRes.lease.settle({ kind: 'success', nowMs: t0 + 51_000 });
      }
      await reg.flushPersistedState();

      const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'runtime-state.json'), 'utf8')) as {
        runtimes: Record<string, { authProbationUntil?: number; authProbationReason?: string }>;
      };
      assert.equal(raw.runtimes['slot-a']?.authProbationUntil, undefined);
      assert.equal(raw.runtimes['slot-a']?.authProbationReason, undefined);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Runner errorRules rate-limit, structured Agy 401/429, and bounded stderr', () => {
  const tempDirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeSeedHome(rootDir: string, id: string): string {
    const seed = path.join(rootDir, `seed-${id}`);
    fs.mkdirSync(path.join(seed, '.cfg'), { recursive: true });
    fs.writeFileSync(path.join(seed, '.cfg', 'session.json'), JSON.stringify({ slot: id }));
    return seed;
  }

  function writeFakeAgyCli(dir: string, scriptBody: string): string {
    const scriptPath = path.join(dir, 'fake-agy.mjs');
    fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
    return scriptPath;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Slot/pool-level declarative errorRules rate_limit classification
  // ---------------------------------------------------------------------------

  it('isQuotaOrRateLimitFailure honors declarative errorRules and respects non-rate-limit overrides', () => {
    const customRule: ProviderErrorRule[] = [
      { priority: 50, outcome: 'rate_limit', messagePatterns: ['VENDOR_CAP_42'] },
    ];
    assert.equal(isQuotaOrRateLimitFailure('VENDOR_CAP_42', ''), false);
    assert.equal(isQuotaOrRateLimitFailure('VENDOR_CAP_42', '', { rules: customRule }), true);
    assert.equal(isQuotaOrRateLimitFailure('UNRELATED_ERROR_99', '', { rules: customRule }), false);

    // Higher-priority non-rate-limit rule (e.g. proxy_error) must not be misclassified as rate_limit
    const proxyOverride: ProviderErrorRule[] = [
      { priority: 50, outcome: 'proxy_error', messagePatterns: ['CORP_PROXY_GATE'] },
    ];
    assert.equal(
      isQuotaOrRateLimitFailure('HTTP 429 CORP_PROXY_GATE', '', { rules: proxyOverride }),
      false,
    );
    assert.equal(classifySlotFailure({ text: 'VENDOR_CAP_42', rules: customRule }).outcome, 'rate_limit');
  });

  it('slot-level and pool-level errorRules put matching slot into cooldown and fall back to healthy slot without affecting unconfigured/unmatched failures', async () => {
    const env = await startTestKernel('leaf-i3875-error-rules-');
    try {
      const seedA = makeSeedHome(env.tmpDir, 'slot-a');
      const seedB = makeSeedHome(env.tmpDir, 'slot-b');
      const poolsFile = path.join(env.tmpDir, 'slot-pools.json');
      fs.writeFileSync(
        poolsFile,
        JSON.stringify({
          pools: {
            agy: {
              errorRules: [{ priority: 40, outcome: 'rate_limit', messagePatterns: ['POOL_THROTTLE_99'] }],
              slots: [
                {
                  id: 'slot-a',
                  enabled: true,
                  seedHomeDir: seedA,
                  upstreamProxyUrl: 'http://127.0.0.1:19801',
                  credentialSyncPaths: ['.cfg/session.json'],
                  errorRules: [{ priority: 50, outcome: 'rate_limit', messagePatterns: ['VENDOR_CAP_42'] }],
                },
                {
                  id: 'slot-b',
                  enabled: true,
                  seedHomeDir: seedB,
                  upstreamProxyUrl: 'http://127.0.0.2:19802',
                  credentialSyncPaths: ['.cfg/session.json'],
                },
              ],
            },
          },
        }),
      );

      const parsed = parseAllLocalRuntimes('agy', { LEAF_SLOT_POOLS_FILE: poolsFile });
      const profiles: RuntimeProfile[] = parsed.map((p) => ({
        id: p.id,
        agentType: p.agentType,
        enabled: p.enabled,
        seedHomeDir: p.seedHomeDir,
        upstreamProxyUrl: p.upstreamProxyUrl,
        credentialSyncPaths: p.credentialSyncPaths,
        errorRules: p.errorRules,
        maxConcurrency: 4,
        weight: 1,
      }));
      let nowMs = 1_750_000_000_000;
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        now: () => nowMs,
      });

      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'actor-i3875',
          kind: 'root',
          name: 'Master',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: env.tmpDir,
        },
      });

      const postAndRun = async (
        turnId: string,
        text: string,
        executor: (proxy: string) => { exitCode: number; errorMsg?: string; reply?: string },
      ) => {
        await env.kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'actor-i3875', senderId: 'user', kind: 'user', payload: { text } },
        });
        await env.kClient.request({ op: 'actor.resume', actorId: 'actor-i3875' });
        const acq = await env.client.acquireTurn('actor-i3875', turnId);
        assert.equal(acq.ok, true);
        if (!acq.ok) throw new Error('acquire failed');
        const usedProxies: string[] = [];
        try {
          const summary = await runAgyCliTurn({
            actor: env.store.actors.get('actor-i3875')!,
            peekedInbox: env.store.inbox.peek('actor-i3875'),
            store: env.store,
            client: env.client,
            tracesDir: env.tracesDir,
            sessionId: `s-${turnId}`,
            turnId,
            leaseEpoch: acq.leaseEpoch,
            reserveCents: 10,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: new LiveEventPublisher(env.client, 'actor-i3875', turnId),
            runtimeRegistry: registry,
            dbPath: env.dbPath,
            env: { LEAF_MODE: 'local' },
            executor: async (req) => {
              const proxy = req.env.HTTPS_PROXY ?? '';
              usedProxies.push(proxy);
              const res = executor(proxy);
              if (res.errorMsg) {
                req.onEvent({ type: 'error', message: res.errorMsg });
              }
              if (res.reply) {
                req.onEvent({ type: 'result', text: res.reply });
              }
              return { exitCode: res.exitCode, stderr: '', durationMs: 5 };
            },
          });
          return { summary, usedProxies };
        } finally {
          await env.client.releaseTurn('actor-i3875', turnId, acq.leaseEpoch);
        }
      };

      // Turn 1: slot-a hits its slot-level custom rule `VENDOR_CAP_42` -> must cool down slot-a!
      const t1 = await postAndRun('t-i3875-1', 'first prompt', () => ({
        exitCode: 1,
        errorMsg: 'VENDOR_CAP_42',
      }));
      assert.equal(t1.summary.status, 'failed');
      assert.equal(t1.summary.reason, 'agy_cli_rate_limited_429');
      assert.deepEqual(t1.usedProxies, ['http://127.0.0.1:19801']);
      const snapAfterT1 = registry.observeSnapshots('agy', nowMs);
      const slotAState1 = snapAfterT1.find((s) => s.profile.id === 'slot-a')!;
      const slotBState1 = snapAfterT1.find((s) => s.profile.id === 'slot-b')!;
      assert.ok(slotAState1.cooldownByFamily && Object.keys(slotAState1.cooldownByFamily).length > 0, 'slot-a must enter model-family cooldown');
      assert.equal(Object.keys(slotBState1.cooldownByFamily ?? {}).length, 0, 'slot-b must remain healthy');

      // Turn 2: slot-a is in cooldown -> falls back to slot-b and succeeds!
      const t2 = await postAndRun('t-i3875-2', 'second prompt', () => ({
        exitCode: 0,
        reply: 'ok from slot-b',
      }));
      assert.equal(t2.summary.status, 'completed');
      assert.deepEqual(t2.usedProxies, ['http://127.0.0.2:19802']);

      // Turn 3: slot-b (inherits pool rule POOL_THROTTLE_99, NOT slot-a's VENDOR_CAP_42) fails with VENDOR_CAP_42
      // -> must remain an ordinary failure, NOT enter cooldown!
      const t3 = await postAndRun('t-i3875-3', 'third prompt', () => ({
        exitCode: 1,
        errorMsg: 'VENDOR_CAP_42',
      }));
      assert.equal(t3.summary.status, 'failed');
      assert.equal(t3.summary.reason, 'agy_cli_exit_code:1');
      assert.deepEqual(t3.usedProxies, ['http://127.0.0.2:19802']);
      const snapAfterT3 = registry.observeSnapshots('agy', nowMs);
      assert.equal(
        Object.keys(snapAfterT3.find((s) => s.profile.id === 'slot-b')!.cooldownByFamily ?? {}).length,
        0,
        'slot-b must NOT enter cooldown for unmatched slot-a rule',
      );

      // Turn 4: slot-b hits inherited pool-level rule `POOL_THROTTLE_99` -> MUST enter cooldown!
      const t4 = await postAndRun('t-i3875-4', 'fourth prompt', () => ({
        exitCode: 1,
        errorMsg: 'POOL_THROTTLE_99',
      }));
      assert.equal(t4.summary.status, 'failed');
      assert.equal(t4.summary.reason, 'agy_cli_rate_limited_429');
      assert.deepEqual(t4.usedProxies, ['http://127.0.0.2:19802']);
      const snapAfterT4 = registry.observeSnapshots('agy', nowMs);
      assert.ok(
        Object.keys(snapAfterT4.find((s) => s.profile.id === 'slot-b')!.cooldownByFamily ?? {}).length > 0,
        'slot-b must enter cooldown on pool-level errorRule hit',
      );
    } finally {
      await env.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // Native Agy structured 401/429 error frames preserve kind & httpStatus
  // ---------------------------------------------------------------------------

  it('structured statusCode/kind gates trigger auth_expired (401) and rate_limit (429) on neutral text without false positives', () => {
    // Neutral text without structured status -> neither rate limit nor auth
    assert.equal(isQuotaOrRateLimitFailure('Request declined', ''), false);
    assert.equal(detectSlotAuthExpiredFailure({ exitCode: 1, diagText: 'Request declined', stderr: '' }), null);

    // Structured 401 -> auth_expired, NOT rate_limit
    assert.equal(
      isQuotaOrRateLimitFailure('Request declined', '', { httpStatus: 401, failureKind: 'auth' }),
      false,
    );
    const auth401 = detectSlotAuthExpiredFailure({
      exitCode: 1,
      diagText: 'Request declined',
      stderr: '',
      httpStatus: 401,
      failureKind: 'auth',
    });
    assert.ok(auth401);
    assert.equal(auth401.outcome, 'auth_expired');
    assert.equal(auth401.httpStatus, 401);

    // Structured 429 -> rate_limit, NOT auth_expired
    assert.equal(
      isQuotaOrRateLimitFailure('Request declined', '', { httpStatus: 429, failureKind: 'rate_limited' }),
      true,
    );
    assert.equal(
      detectSlotAuthExpiredFailure({
        exitCode: 1,
        diagText: 'Request declined',
        stderr: '',
        httpStatus: 429,
        failureKind: 'rate_limited',
      }),
      null,
    );

    // Structured 500 -> ordinary failure (neither rate_limit nor auth_expired)
    assert.equal(
      isQuotaOrRateLimitFailure('Request declined', '', { httpStatus: 500, failureKind: 'provider' }),
      false,
    );
    assert.equal(
      detectSlotAuthExpiredFailure({
        exitCode: 1,
        diagText: 'Request declined',
        stderr: '',
        httpStatus: 500,
        failureKind: 'provider',
      }),
      null,
    );
  });

  it('real AgyStreamJsonDriver structured 401 fails over slot, 429 cools down slot, and 500 stays ordinary failure with neutral text and empty stderr', async () => {
    const env = await startTestKernel('leaf-i3876-structured-agy-');
    try {
      const seedA = makeSeedHome(env.tmpDir, 'slot-a');
      const seedB = makeSeedHome(env.tmpDir, 'slot-b');
      const fakeBin = writeFakeAgyCli(
        env.tmpDir,
        `
        const fs = await import('node:fs');
        const mode = process.env.FAKE_AGY_MODE || 'ok';
        const proxy = process.env.HTTPS_PROXY || '';
        const logFile = process.env.FAKE_AGY_LOG;
        if (logFile) fs.appendFileSync(logFile, proxy + '\\n');
        // Consume stdin cleanly if piped
        process.stdin.resume();
        if (proxy.endsWith(':19811') && mode === '401_then_ok') {
          process.stdout.write(JSON.stringify({ type: 'error', error: { message: 'Request declined', statusCode: 401 } }) + '\\n');
          process.exit(1);
        }
        if (proxy.endsWith(':19811') && mode === '429') {
          process.stdout.write(JSON.stringify({ type: 'error', error: { message: 'Request declined', statusCode: 429 } }) + '\\n');
          process.exit(1);
        }
        if (proxy.endsWith(':19811') && mode === '500') {
          process.stdout.write(JSON.stringify({ type: 'error', error: { message: 'Request declined', statusCode: 500 } }) + '\\n');
          process.exit(1);
        }
        process.stdout.write(JSON.stringify({ type: 'result', result: 'ok-from-' + proxy }) + '\\n');
        process.exit(0);
        `,
      );
      const callLog = path.join(env.tmpDir, 'calls.log');

      const buildRegistry = () => {
        const nowMs = 1_750_000_100_000;
        const profiles: RuntimeProfile[] = [
          {
            id: 'slot-a',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: seedA,
            upstreamProxyUrl: 'http://127.0.0.1:19811',
            credentialSyncPaths: ['.cfg/session.json'],
            maxConcurrency: 4,
            weight: 1,
          },
          {
            id: 'slot-b',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: seedB,
            upstreamProxyUrl: 'http://127.0.0.2:19812',
            credentialSyncPaths: ['.cfg/session.json'],
            maxConcurrency: 4,
            weight: 1,
          },
        ];
        return {
          nowMs,
          registry: new RuntimeRegistry({ profiles, policy: new DefaultFirstEnabledPolicy(), now: () => nowMs }),
        };
      };

      const makeHarnessRegistry = () => {
        const reg = createHarnessDriverRegistry();
        reg.register(new AgyStreamJsonDriver({ id: 'agy', bin: fakeBin }), { replace: true });
        return reg;
      };

      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'actor-i3876',
          kind: 'root',
          name: 'Master',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: env.tmpDir,
        },
      });

      const runWithMode = async (
        turnId: string,
        mode: string,
        registry: RuntimeRegistry,
      ) => {
        fs.writeFileSync(callLog, '');
        await env.kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'actor-i3876', senderId: 'user', kind: 'user', payload: { text: `prompt-${turnId}` } },
        });
        await env.kClient.request({ op: 'actor.resume', actorId: 'actor-i3876' });
        const acq = await env.client.acquireTurn('actor-i3876', turnId);
        assert.equal(acq.ok, true);
        if (!acq.ok) throw new Error('acquire failed');
        try {
          const summary = await runAgyCliTurn({
            actor: env.store.actors.get('actor-i3876')!,
            peekedInbox: env.store.inbox.peek('actor-i3876'),
            store: env.store,
            client: env.client,
            tracesDir: env.tracesDir,
            sessionId: `s-${turnId}`,
            turnId,
            leaseEpoch: acq.leaseEpoch,
            reserveCents: 10,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: new LiveEventPublisher(env.client, 'actor-i3876', turnId),
            harnessRegistry: makeHarnessRegistry(),
            runtimeRegistry: registry,
            dbPath: env.dbPath,
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              LEAF_MODE: 'local',
              LEAF_AGY_BIN: fakeBin,
              LEAF_HARNESS_DRIVER: 'agy-stream-json',
              FAKE_AGY_MODE: mode,
              FAKE_AGY_LOG: callLog,
            },
          });
          const proxies = fs.readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean);
          return { summary, proxies };
        } finally {
          await env.client.releaseTurn('actor-i3876', turnId, acq.leaseEpoch);
        }
      };

      // Case 1: Structured 401 with neutral text -> quarantines slot-a and seamlessly fails over in-turn to slot-b!
      {
        const { registry, nowMs } = buildRegistry();
        const res = await runWithMode('t-i3876-401', '401_then_ok', registry);
        assert.equal(res.summary.status, 'completed', `unexpected failure: reason=${res.summary.reason} text=${res.summary.finalReplyText}`);
        assert.match(res.summary.finalReplyText ?? '', /ok-from-http:\/\/127\.0\.0\.2:19812/);
        assert.deepEqual(res.proxies, ['http://127.0.0.1:19811', 'http://127.0.0.2:19812']);
        const snap = registry.observeSnapshots('agy', nowMs);
        assert.equal(snap.find((s) => s.profile.id === 'slot-a')!.state, 'auth_required');
        assert.equal(snap.find((s) => s.profile.id === 'slot-b')!.state, 'active');
      }

      // Case 2: Structured 429 with neutral text -> cools down slot-a (NOT auth_required), next turn uses slot-b!
      {
        const { registry, nowMs } = buildRegistry();
        const res1 = await runWithMode('t-i3876-429-1', '429', registry);
        assert.equal(res1.summary.status, 'failed');
        assert.equal(res1.summary.reason, 'agy_cli_rate_limited_429');
        assert.deepEqual(res1.proxies, ['http://127.0.0.1:19811']);
        const snap = registry.observeSnapshots('agy', nowMs);
        const slotA = snap.find((s) => s.profile.id === 'slot-a')!;
        assert.notEqual(slotA.state, 'auth_required');
        assert.ok(Object.keys(slotA.cooldownByFamily ?? {}).length > 0, 'slot-a must enter cooldown on structured 429');

        const res2 = await runWithMode('t-i3876-429-2', '429', registry);
        assert.equal(res2.summary.status, 'completed');
        assert.deepEqual(res2.proxies, ['http://127.0.0.2:19812']);
      }

      // Case 3: Structured 500 with neutral text -> ordinary failure; slot-a stays healthy (no false failover or cooldown)!
      {
        const { registry, nowMs } = buildRegistry();
        const res = await runWithMode('t-i3876-500', '500', registry);
        assert.equal(res.summary.status, 'failed');
        assert.equal(res.summary.reason, 'agy_cli_exit_code:1');
        assert.deepEqual(res.proxies, ['http://127.0.0.1:19811']);
        const snap = registry.observeSnapshots('agy', nowMs);
        const slotA = snap.find((s) => s.profile.id === 'slot-a')!;
        assert.equal(slotA.state, 'active');
        assert.equal(Object.keys(slotA.cooldownByFamily ?? {}).length, 0);
      }
    } finally {
      await env.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // Bounded per-turn CLI stderr buffer under large & concurrent stderr
  // ---------------------------------------------------------------------------

  it('createBoundedStderrBuffer keeps exact content under cap and bounds memory via UTF-8-safe head+tail window over cap', () => {
    // 1) Under cap -> lossless
    const small = createBoundedStderrBuffer(1024);
    small.push('line 1\n');
    small.push('line 2\n');
    assert.equal(small.truncated, false);
    assert.equal(small.toString(), 'line 1\nline 2\n');
    assert.equal(small.retainedBytes, Buffer.byteLength('line 1\nline 2\n', 'utf8'));

    // 2) Streaming megabytes across many chunks -> strictly bounded, retains startup head + tail rate-limit/exit signal
    const maxBytes = 8 * 1024;
    const streamed = createBoundedStderrBuffer(maxBytes);
    streamed.push('STARTUP_DIAG_HEAD: proxy=127.0.0.1:19801\n');
    const filler = 'x'.repeat(4096) + '\n';
    for (let i = 0; i < 600; i += 1) {
      streamed.push(filler);
    }
    streamed.push('TAIL_FINAL_SIGNAL: HTTP 429 Too Many Requests (resets in 2m)\n');

    assert.equal(streamed.truncated, true);
    assert.ok(streamed.totalBytes > 2 * 1024 * 1024);
    assert.ok(streamed.retainedBytes <= maxBytes);
    const out = streamed.toString();
    assert.ok(Buffer.byteLength(out, 'utf8') <= maxBytes, `output bytes ${Buffer.byteLength(out, 'utf8')} must be <= ${maxBytes}`);
    assert.match(out, /STARTUP_DIAG_HEAD: proxy=127\.0\.0\.1:19801/);
    assert.match(out, /stderr truncated: \d+ bytes omitted/);
    assert.match(out, /TAIL_FINAL_SIGNAL: HTTP 429 Too Many Requests \(resets in 2m\)/);

    // 3) Single giant multi-byte UTF-8 chunk -> bounded, zero U+FFFD replacement characters
    const utf8Buf = createBoundedStderrBuffer(1024);
    utf8Buf.push('首部错误：连接初始化失败\n' + '中文噪音🔥'.repeat(500) + '\n尾部致命：HTTP 429 限流触发');
    assert.equal(utf8Buf.truncated, true);
    const utf8Out = utf8Buf.toString();
    assert.ok(Buffer.byteLength(utf8Out, 'utf8') <= 1024);
    assert.equal(utf8Out.includes('\uFFFD'), false, 'must never split multibyte UTF-8 characters');
    assert.match(utf8Out, /首部错误：连接初始化失败/);
    assert.match(utf8Out, /尾部致命：HTTP 429 限流触发/);
  });

  it('multi-megabyte CLI stderr across concurrent turns stays bounded and still classifies tail 429 rate-limit cleanly', async () => {
    const env = await startTestKernel('leaf-i3877-bounded-stderr-');
    try {
      const seedA = makeSeedHome(env.tmpDir, 'slot-a');
      const seedB = makeSeedHome(env.tmpDir, 'slot-b');
      const fakeBin = writeFakeAgyCli(
        env.tmpDir,
        `
        process.stdin.resume();
        const chunks = Number(process.env.FAKE_STDERR_CHUNKS || '128');
        const line = 'N'.repeat(16384) + '\\n'; // 16 KiB per chunk -> 2 MiB at 128 chunks
        const writeChunk = (str) => new Promise((resolve) => {
          if (process.stderr.write(str)) resolve();
          else process.stderr.once('drain', resolve);
        });
        await writeChunk('HEAD_BOOT_MARKER\\n');
        for (let i = 0; i < chunks; i += 1) {
          await writeChunk(line);
        }
        await new Promise((resolve) => process.stderr.write('TAIL_RATE_LIMIT: HTTP 429 Too Many Requests\\n', resolve));
        process.exit(1);
        `,
      );

      // Part A: 4 concurrent direct harness attempts each emitting 1 MiB stderr stay strictly bounded per turn
      const driver = new AgyStreamJsonDriver({ id: 'agy', bin: fakeBin });
      const concurrentRuns = await Promise.all(
        [0, 1, 2, 3].map(async (idx) => {
          const turnAbort = new AbortController();
          const watchdog = createTurnWatchdog({ setupTimeoutMs: 30000, idleNoOutputTimeoutMs: 30000, activeToolGraceMs: 30000, hardTurnTimeoutMs: 30000, cancelGraceMs: 100 }, () => turnAbort.abort());
          try {
            const res = await runDirectHarnessAttempt({
              mode: 'native',
              driver,
              rawCli: 'agy',
              cwd: env.tmpDir,
              worktreeRoot: env.tmpDir,
              env: {
                PATH: process.env.PATH ?? '/usr/bin:/bin',
                LEAF_RUNNER_STDERR_MAX_BYTES: '16384',
              },
              childEnv: {
                PATH: process.env.PATH ?? '/usr/bin:/bin',
                FAKE_STDERR_CHUNKS: '64', // ~1 MiB each
              },
              kernelSockPath: '',
              forceStripKernelSocket: false,
              requireProxyWhenKernelSock: false,
              security: { sandboxMode: 'workspace_write', permissionMode: 'auto' },
              retainedDriverId: 'agy',
              retainedContinuationKey: 'agy',
              hasRootToken: false,
              rootTokenExpiresAtMs: null,
              localRuntime: null,
              params: {
                actor: {
                  id: `actor-conc-${idx}`,
                  kind: 'root',
                  name: 'Master',
                  status: 'running',
                  model: 'agy/gemini-4-neon',
                  workDir: env.tmpDir,
                  parentId: null,
                  projectId: null,
                } as unknown as Parameters<typeof runAgyCliTurn>[0]['actor'],
                peekedInbox: [],
                store: env.store,
                client: env.client,
                tracesDir: env.tracesDir,
                sessionId: `s-conc-${idx}`,
                turnId: `t-conc-${idx}`,
                reserveCents: 10,
                committedSeq: 0,
                sealedCalls: 0,
                readTraceBodies: {},
                turnAbort,
                getInterrupted: () => ({ interrupted: false }),
                live: new LiveEventPublisher(env.client, `actor-conc-${idx}`, `t-conc-${idx}`),
              },
              reusableWarmHandle: null,
              resumeSid: null,
              attemptPrompt: 'hello',
              watchdog,
              watchdogTimedOutReason: () => null,
            });
            return res;
          } finally {
            watchdog.dispose();
          }
        }),
      );

      for (const res of concurrentRuns) {
        assert.equal(res.exitCode, 1);
        assert.ok(
          Buffer.byteLength(res.stderr, 'utf8') <= 16_384,
          `concurrent turn stderr must stay <= 16384 bytes, got ${Buffer.byteLength(res.stderr, 'utf8')}`,
        );
        assert.match(res.stderr, /HEAD_BOOT_MARKER/);
        assert.match(res.stderr, /TAIL_RATE_LIMIT: HTTP 429 Too Many Requests/);
        assert.match(res.stderr, /stderr truncated:/);
      }

      // Part B: Full runAgyCliTurn with 2 MiB stderr settles as 429 cooldown without crashing settlement
      const nowMs = 1_750_000_200_000;
      const registry = new RuntimeRegistry({
        profiles: [
          {
            id: 'slot-a',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: seedA,
            upstreamProxyUrl: 'http://127.0.0.1:19821',
            credentialSyncPaths: ['.cfg/session.json'],
            maxConcurrency: 4,
            weight: 1,
          },
          {
            id: 'slot-b',
            agentType: 'agy',
            enabled: true,
            seedHomeDir: seedB,
            upstreamProxyUrl: 'http://127.0.0.2:19822',
            credentialSyncPaths: ['.cfg/session.json'],
            maxConcurrency: 4,
            weight: 1,
          },
        ],
        policy: new DefaultFirstEnabledPolicy(),
        now: () => nowMs,
      });

      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'actor-i3877',
          kind: 'root',
          name: 'Master',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: env.tmpDir,
        },
      });
      await env.kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'actor-i3877', senderId: 'user', kind: 'user', payload: { text: 'noisy stderr turn' } },
      });
      const acq = await env.client.acquireTurn('actor-i3877', 't-i3877-e2e');
      assert.equal(acq.ok, true);
      if (!acq.ok) throw new Error('acquire failed');
      try {
        const summary = await runAgyCliTurn({
          actor: env.store.actors.get('actor-i3877')!,
          peekedInbox: env.store.inbox.peek('actor-i3877'),
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: 's-i3877-e2e',
          turnId: 't-i3877-e2e',
          leaseEpoch: acq.leaseEpoch,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, 'actor-i3877', 't-i3877-e2e'),
          harnessRegistry: (() => {
            const reg = createHarnessDriverRegistry();
            reg.register(driver, { replace: true });
            return reg;
          })(),
          runtimeRegistry: registry,
          dbPath: env.dbPath,
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            LEAF_MODE: 'local',
            LEAF_AGY_BIN: fakeBin,
            LEAF_HARNESS_DRIVER: 'agy-stream-json',
            FAKE_STDERR_CHUNKS: '128', // ~2 MiB stderr
          },
        });
        assert.equal(summary.status, 'failed');
        assert.equal(summary.reason, 'agy_cli_rate_limited_429', `reply=${summary.finalReplyText}`);
        assert.ok(
          Buffer.byteLength(summary.finalReplyText ?? '', 'utf8') <= DEFAULT_TURN_STDERR_MAX_BYTES + 4096,
          'final diagnostic text must remain bounded',
        );
        const snap = registry.observeSnapshots('agy', nowMs);
        assert.ok(
          Object.keys(snap.find((s) => s.profile.id === 'slot-a')!.cooldownByFamily ?? {}).length > 0,
          'slot-a must enter cooldown from tail 429 even after 2 MiB of stderr noise',
        );
      } finally {
        await env.client.releaseTurn('actor-i3877', 't-i3877-e2e', acq.leaseEpoch);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('createBoundedTextBuffer, createBoundedEventLog, and runDirectHarnessDelegateAttempt bound deltaParts and evLog while preserving control events', async () => {
    // 1. Bounded text accumulator: lossless under cap, UTF-8-safe head+tail over cap, clearable across tool segments
    const textBuf = createBoundedTextBuffer(1024);
    textBuf.push('段首标记：开始处理\n');
    for (let i = 0; i < 80; i += 1) {
      textBuf.push(`流式输出-${i}-中文🚀-${'a'.repeat(40)}\n`);
    }
    textBuf.push('段尾标记：处理完毕');
    assert.equal(textBuf.truncated, true);
    assert.ok(textBuf.retainedBytes <= 1024);
    const rendered = textBuf.toString();
    assert.ok(Buffer.byteLength(rendered, 'utf8') <= 1024);
    assert.equal(rendered.includes('\uFFFD'), false);
    assert.match(rendered, /段首标记：开始处理/);
    assert.match(rendered, /段尾标记：处理完毕/);
    textBuf.clear();
    assert.equal(textBuf.toString(), '');
    assert.equal(textBuf.truncated, false);

    // 2. Bounded event log: caps entry count & payload bytes while pinning critical control events
    const evLog = createBoundedEventLog({ maxEntries: 16, maxBytes: 8192, maxFieldChars: 512 });
    evLog.push({ type: 'session_opened', externalSessionId: 'sid-pinned-1' });
    evLog.push({ type: 'ctx_post', end: true });
    for (let i = 0; i < 200; i += 1) {
      evLog.push({ type: 'text_delta', seq: i + 1, text: `delta-${i}-${'z'.repeat(1000)}` });
    }
    evLog.push({ type: 'turn_ended', outcome: 'completed' });
    assert.equal(evLog.truncated, true);
    assert.ok(evLog.retainedEntries <= 16, `retainedEntries ${evLog.retainedEntries} must be <= 16`);
    assert.ok(evLog.retainedBytes <= 8192, `retainedBytes ${evLog.retainedBytes} must be <= 8192`);
    const arr = evLog.toArray();
    assert.ok(arr.some((e) => e.type === 'session_opened' && e.externalSessionId === 'sid-pinned-1'));
    assert.ok(arr.some((e) => e.type === 'ctx_post' && e.end === true));
    assert.equal(arr[arr.length - 1]?.type, 'turn_ended');

    // 3. Direct delegate attempt with tight env caps bounds primaryText and result.events under delta flood
    const env = await startTestKernel('leaf-i5201-f6-direct-');
    try {
      const fakeBin = writeFakeAgyCli(
        env.tmpDir,
        `
        import readline from 'node:readline';
        const rl = readline.createInterface({ input: process.stdin });
        rl.once('close', () => process.exit(0));
        const emit = (obj) => new Promise((r) => {
          const line = JSON.stringify(obj) + '\\n';
          if (process.stdout.write(line)) r();
          else process.stdout.once('drain', r);
        });
        rl.once('line', async () => {
          await emit({ event: 'init', conversation_id: 'sid-f6-direct', init: { model: 'gemini-4-neon' } });
          await emit({ event: 'step_update', step_update: { conversation_id: 'sid-f6-direct', step_index: 1, state: 'GENERATING', step_type: 'agent_response', text_delta: 'HEAD_DIRECT_F6\\n' } });
          for (let i = 0; i < 120; i += 1) {
            await emit({ event: 'step_update', step_update: { conversation_id: 'sid-f6-direct', step_index: 1, state: 'GENERATING', step_type: 'agent_response', text_delta: 'X'.repeat(512) + '\\n' } });
          }
          await emit({ event: 'step_update', step_update: { conversation_id: 'sid-f6-direct', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'TAIL_DIRECT_F6' } });
          await emit({ event: 'result', result: { conversation_id: 'sid-f6-direct', status: 'COMPLETED' } });
        });
        `,
      );
      await env.client.upsertActor({
        id: 'w-f6-direct',
        kind: 'worker',
        name: 'w-f6-direct',
        status: 'idle',
        model: 'delegate:agy',
        workDir: env.tmpDir,
      });
      const reg = createHarnessDriverRegistry({ includeBuiltins: false });
      reg.register(new AgyStreamJsonDriver({ id: 'agy', bin: fakeBin }), { aliases: ['agy'] });
      const proxyDir = path.join(env.tmpDir, 'px');
      fs.mkdirSync(proxyDir, { recursive: true });
      const testEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: env.tmpDir,
        TMPDIR: env.tmpDir,
        LEAF_MODE: 'local',
        LEAF_AGY_BIN: fakeBin,
        LEAF_CTX_PROXY_DIR: proxyDir,
        LEAF_EPHEMERAL_HOME_ROOT: path.join(env.tmpDir, 'ephemeral-homes'),
        LEAF_DELEGATE_HOME_ROOT: path.join(env.tmpDir, 'delegate-homes'),
        LEAF_WORKER_TMP_ROOT: path.join(env.tmpDir, 'worker-tmp'),
        LEAF_RUNNER_TEXT_MAX_BYTES: '4096',
        LEAF_RUNNER_EVENT_LOG_MAX_ENTRIES: '24',
        LEAF_RUNNER_EVENT_LOG_MAX_BYTES: '16384',
      };
      const collectedDelegateEvents: unknown[] = [];
      const attempt = await runDirectHarnessDelegateAttempt({
        params: {
          actor: env.store.actors.get('w-f6-direct')!,
          peekedInbox: [],
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          dbPath: env.dbPath,
          sessionId: 'sess-f6',
          turnId: 'turn-f6',
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, 'w-f6-direct', 'turn-f6'),
          harnessRegistry: reg,
        },
        registry: reg,
        rawCli: 'agy',
        ephemeralHome: true,
        wtInfo: { worktreeRoot: env.tmpDir, delegateCwd: env.tmpDir },
        env: testEnv,
        runtimeEnv: testEnv,
        localRuntime: null,
        hasRootToken: false,
        rootTokenExpiresAtMs: null,
        reusableWarmHandle: null,
        resumeSid: null,
        attemptPrompt: 'stream huge output',
        attemptStartedAt: Date.now(),
        watchdog: {
          onActivity() {},
          onToolStart() {},
          onToolEnd() {},
          dispose() {},
        },
        watchdogTimedOutReason: () => null,
        resolveSecurity: () => ({ sandboxMode: 'full_access', permissionMode: 'full_access' }),
        onDelegateEvent: (ev) => {
          collectedDelegateEvents.push(ev);
        },
      });
      assert.equal(attempt.result.exitCode, 0);
      assert.ok(Buffer.byteLength(attempt.result.text ?? '', 'utf8') <= 4096);
      assert.match(attempt.result.text ?? '', /HEAD_DIRECT_F6/);
      assert.match(attempt.result.text ?? '', /TAIL_DIRECT_F6/);
      assert.ok((attempt.result.events ?? []).length <= 24);
      assert.ok((attempt.result.events ?? []).some((e) => (e as { type?: string }).type === 'session_opened'));
      assert.ok((attempt.result.events ?? []).some((e) => (e as { type?: string }).type === 'turn_ended'));
    } finally {
      await env.cleanup();
    }
  });
});
