// Consolidated domain suite: delegate routing (Codex/Devin), sandbox & goals timeout policy,
// worker fallback dedup & final-segment extraction, <world> snapshot & KV prefix stability,
// watchdog/error-rules/credential-sync, and usage/thinking/shift regressions.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { resolveModelProviderFromEnv } from '../../cli/src/runner-daemon-helpers.ts';
import {
  createHarnessDriverRegistry,
  createHarnessSession,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type RawRecord,
  type RawRecord as HarnessRawRecord,
} from '../../harness/src/index.ts';
import {
  KernelClient,
  KernelServer,
  actorEngineCandidates,
  openKernelDb,
  startKernel,
} from '../../kernel/src/index.ts';
import {
  resolveTurnExecutionPlan,
  validateDelegateModelSyntax,
} from '../../platform/src/index.ts';
import { BoundaryClient, LiveEventPublisher } from '../src/boundary-client.ts';
import {
  buildHarnessTurnPrompts,
  createInjectedWorldCache,
  EMPTY_WORLD_DIGEST,
  readPriorInjectedWorldFromStore,
} from '../src/harness-turn-settlement.ts';
import {
  DEFAULT_TURN_TIMEOUT_POLICY,
  GOALS_TURN_TIMEOUT_POLICY,
  PersistentWorkerLifecycleManager,
  ProviderHttpError,
  ProviderKeyPool,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  ScheduleWindowRotationPolicy,
  classifyError,
  classifySlotFailure,
  createModelProvider,
  createRunnerHarnessRegistry,
  evaluateTurnRetryCircuitBreaker,
  isResumeSessionNotFoundFailure,
  isSessionInUseFailure,
  isTransientTurnFailure,
  normalizeProviderErrorRules,
  parseProviderErrorRules,
  probeSeedCredentialObservation,
  resolveActorRuntimeMode,
  resolveDelegateExecutionOptions,
  resolveLocalRuntimeEnv,
  resolveNativeHarnessTarget,
  resolveTurnRetryPolicy,
  resolveTurnTimeoutPolicy,
  runAgyCliTurn,
  runDelegateTurn,
  runTurnLoop,
  syncSlotCredentialsToActorHome,
  validateRuntimeIsolation,
  type AgyCliProcessExecutor,
  type CredentialObservation,
  type CredentialObservationKind,
  type CredentialProbeFsOps,
  type DelegateExecutionRequest,
  type DelegateExecutionResult,
  type DelegateExecutor,
  type LoadRuntimeSelectorPolicyOptions,
  type PersistentCliSessionHandle,
  type RuntimeProfile,
  type RuntimeSnapshot,
} from '../src/index.ts';
import type { PiAiRuntime } from '../src/pi-core/provider.ts';
import {
  findPriorSessionCumulativeUsage,
  reconcileCumulativeSessionUsage,
  toStrictIntCents,
  type SessionCumulativeUsage,
} from '../src/usage-accounting.ts';
import { buildWorldSnapshot, buildWorldSnapshotWithDigest } from '../src/world-snapshot.ts';
import { createSpyCodexDriver } from './helpers/drivers.ts';
import { makeTmpDir, makeTmpDir as makeTempDir } from './helpers/tmp.ts';

async function writeFakeDevinAcp(scriptPath: string, logPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const xdgData = process.env.XDG_DATA_HOME || path.join(process.env.HOME || '', '.local', 'share');
const credPath = path.join(xdgData, 'devin', 'credentials.toml');
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  home: process.env.HOME || null,
  xdgDataHome: process.env.XDG_DATA_HOME || null,
  hasCred: fs.existsSync(credPath),
  credText: fs.existsSync(credPath) ? fs.readFileSync(credPath, 'utf8').trim() : null,
  actorId: process.env.LEAF_ACTOR_ID || null,
  turnId: process.env.LEAF_TURN_ID || null,
  worktreeRoot: process.env.LEAF_WORKTREE_ROOT || null,
  adminToken: process.env.LEAF_ADMIN_TOKEN || null,
  rootSecret: process.env.LEAF_ROOT_TOKEN_SECRET || null,
}) + '\\n');

let selectedModel = 'gpt-6.3-astra';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: 'devin', version: '3000.17.20' }, agentCapabilities: {} },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'devin-runner-sess-1',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: 'gpt-6.3-astra',
            options: [
              { value: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
              { value: 'gpt-6.3-astra-max', name: 'GPT-6.3 Astra Max' },
              { value: 'swe-2-1', name: 'SWE 2.1' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model' && typeof msg.params?.value === 'string') {
      selectedModel = msg.params.value;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: selectedModel,
            options: [
              { value: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
              { value: 'gpt-6.3-astra-max', name: 'GPT-6.3 Astra Max' },
              { value: 'swe-2-1', name: 'SWE 2.1' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'devin-runner-sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'devin-ok:' + selectedModel },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  await fsp.writeFile(scriptPath, script, { mode: 0o755 });
}

function createStubDelegateDriver(opts: {
  id: string;
  onPrompt: (ctx: { emit: (rec: RawRecord) => void; inputId: string }) => Promise<void> | void;
}): HarnessDriver {
  const capabilities = () => ({
    driverId: opts.id,
    transport: 'in-process' as const,
    supportsPersistentSession: false,
    supportsResume: true,
    supportsFork: false,
    supportsSteer: 'none' as const,
    supportsInteractiveApprovals: false,
    supportsUserQuestions: false,
    supportsArtifacts: false,
    supportsNativeSandbox: true,
    attribution: 'none' as const,
    queue: { durable: false },
    refusedOptions: {},
  });

  const driver: HarnessDriver = {
    transport: 'in-process',
    id: opts.id,
    continuationKey: opts.id,
    capabilities,
    probe: async () => ({ driverId: opts.id, transport: 'in-process', available: true }),
    open: async (openOpts) => {
      const observers = new Set<(rec: RawRecord) => void>();
      const records: RawRecord[] = [];
      let seq = 0;
      let disposed = false;
      let extSid: string | null = openOpts.sessionId ?? `ext-${opts.id}-1`;

      const emit = (rec: RawRecord) => {
        seq = Math.max(seq + 1, rec.seq);
        const stamped = { ...rec, seq };
        records.push(stamped);
        for (const fn of observers) fn(stamped);
      };

      const spi: HarnessSessionSpi = {
        driverId: opts.id,
        get externalSessionId() { return extSid; },
        capabilities: capabilities(),
        setInteractionHandler: () => {},
        subscribeRaw: (fn) => {
          observers.add(fn);
          return () => observers.delete(fn);
        },
        records: () => records,
        prompt: async (input) => {
          if (disposed) return { ok: false, code: 'closed', message: 'closed', requestId: input.inputId };
          void Promise.resolve(opts.onPrompt({ emit, inputId: input.inputId }));
          return { ok: true, requestId: input.inputId };
        },
        queue: async (input) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }),
        abort: async () => ({ ok: true, requestId: 'abort' }),
        dispose: async () => { disposed = true; },
      };
      return spi;
    },
  };
  return driver;
}


describe('OSS boundary cleanups, watchdog & timeout reporting, delegate slot-switch continuity', () => {
  it('keeps short stall detection separate from unobserved tools and the hard cap', () => {
    for (const [policy, minutes] of [
      [DEFAULT_TURN_TIMEOUT_POLICY, [20, 30, 150, 180]],
      [GOALS_TURN_TIMEOUT_POLICY, [40, 60, 210, 240]],
    ] as const) {
      assert.deepEqual(
        [policy.stalledToolTimeoutMs, policy.idleNoOutputTimeoutMs, policy.activeToolGraceMs, policy.hardTurnTimeoutMs],
        minutes.map(m => m * 60_000),
      );
      assert.equal(policy.setupTimeoutMs, 120_000);
    }
  });

  it('reports watchdog timeout accurately with non-zero durationMs instead of "exited with code 1" for delegate turns', async () => {
    const tmpDir = makeTempDir('leaf-p0-watchdog-del-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-wd', kind: 'root', name: 'proj-wd', status: 'idle', model: 'mock', workDir: tmpDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3510', num: 3510, title: 'Watchdog timeout delegate test', status: 'doing', projectId: 'proj-wd' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-wd', kind: 'worker', name: 'w-wd', parentId: 'proj-wd', projectId: 'proj-wd', status: 'idle', model: 'delegate:agy', workDir: tmpDir, budgetCents: 10_000, issueId: 'I3510' },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-wd', senderId: 'proj-wd', kind: 'delegate', refId: 'I3510', payload: { goal: 'long silent synthesis' } },
      });

      const executor: DelegateExecutor = {
        async runDelegate(_req, _onEvent, signal): Promise<DelegateExecutionResult> {
          return await new Promise<DelegateExecutionResult>((_resolve, reject) => {
            const onAbort = () => {
              const err = new Error('delegate aborted by watchdog') as Error & { code?: string };
              err.code = 'ABORTED';
              reject(err);
            };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          });
        },
      };

      const actor = store.actors.get('w-wd')!;
      const peekedInbox = store.inbox.peek('w-wd');
      const turnAbort = new AbortController();
      const acqWd = await client.acquireTurn('w-wd', 'turn-wd-1');
      const summary = await runDelegateTurn({
        actor,
        peekedInbox,
        store,
        client,
        tracesDir,
        sessionId: 'sess-wd-1',
        turnId: 'turn-wd-1',
        leaseEpoch: acqWd.ok ? acqWd.leaseEpoch : undefined,
        reserveCents: 5,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort,
        getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: executor,
        timeoutPolicy: {
          setupTimeoutMs: 500,
          idleNoOutputTimeoutMs: 120,
          activeToolGraceMs: 500,
          hardTurnTimeoutMs: 2_000,
          cancelGraceMs: 50,
        },
      });

      assert.equal(summary.status, 'failed');
      assert.equal(summary.reason, 'turn_timeout:no_output');
      assert.match(summary.finalReplyText ?? '', /^delegate:agy timed out \(turn_timeout:no_output\) after \d+s$/);
      assert.doesNotMatch(summary.finalReplyText ?? '', /exited with code 1/i);

      const msgs = store.messages.listByActor('w-wd');
      const lastMsg = msgs.at(-1);
      assert.ok(lastMsg);
      assert.equal(lastMsg.meta?.timedOut, true);
      assert.equal(typeof lastMsg.meta?.durationMs, 'number');
      assert.ok((lastMsg.meta?.durationMs as number) > 0, `expected durationMs > 0, got ${String(lastMsg.meta?.durationMs)}`);
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refreshes native watchdog on raw activity frames (onRawActivity) and reports accurate timeout text when idle', async () => {
    const tmpDir = makeTempDir('leaf-p0-watchdog-nat-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const client = new BoundaryClient(sockPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-nat', kind: 'root', name: 'proj-nat', status: 'idle', model: 'mock', workDir: tmpDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-nat', senderId: 'user', kind: 'user', payload: { text: 'stream raw frames' } },
      });

      const executor: AgyCliProcessExecutor = async (req) => {
        // Send raw activity pings every 40ms across 180ms (> 100ms idle timeout if not refreshed)
        for (let i = 0; i < 4; i += 1) {
          await new Promise((r) => setTimeout(r, 40));
          req.onRawActivity?.();
        }
        req.onEvent({ type: 'result', text: 'completed after raw pings' });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 165 };
      };

      const actor = store.actors.get('proj-nat')!;
      const live = new LiveEventPublisher(client, actor.id, 'turn-nat-1');
      const acqNat = await client.acquireTurn('proj-nat', 'turn-nat-1');
      const res = await runAgyCliTurn({
        actor,
        peekedInbox: store.inbox.peek('proj-nat'),
        store,
        client,
        tracesDir,
        sessionId: 'sess-nat-1',
        turnId: 'turn-nat-1',
        leaseEpoch: acqNat.ok ? acqNat.leaseEpoch : undefined,
        reserveCents: 5,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live,
        executor,
        timeoutPolicy: {
          setupTimeoutMs: 500,
          idleNoOutputTimeoutMs: 120,
          activeToolGraceMs: 500,
          hardTurnTimeoutMs: 2_000,
          cancelGraceMs: 50,
        },
      });
      assert.equal(res.status, 'completed');
      assert.equal(res.finalReplyText, 'completed after raw pings');
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('injects <session-continuity-recovery> history into delegate prompt on local runtime switch (priorDelegateSid + changed runtime id)', async () => {
    const tmpDir = makeTempDir('leaf-p0-slot-switch-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const slot1Seed = path.join(tmpDir, 'seed-slot-1');
    const slot2Seed = path.join(tmpDir, 'seed-slot-2');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(slot1Seed, { recursive: true });
    fs.mkdirSync(slot2Seed, { recursive: true });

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
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-sw', kind: 'root', name: 'proj-sw', status: 'idle', model: 'mock', workDir: tmpDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3511', num: 3511, title: 'Slot switch continuity test', status: 'doing', projectId: 'proj-sw' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-sw', kind: 'worker', name: 'w-sw', parentId: 'proj-sw', projectId: 'proj-sw', status: 'idle', model: 'delegate:agy', workDir: tmpDir, budgetCents: 10_000, issueId: 'I3511' },
      });

      const seenReqs: DelegateExecutionRequest[] = [];
      const executor: DelegateExecutor = {
        async runDelegate(req): Promise<DelegateExecutionResult> {
          seenReqs.push(req);
          return {
            exitCode: 0,
            timedOut: false,
            aborted: false,
            durationMs: 25,
            text: `Completed turn on ${req.runtimeId}: analyzed architecture`,
            stderr: '',
            externalSessionId: `ext-sid-${seenReqs.length}`,
            events: [],
          };
        },
      };

      // Turn 1: establishes prior delegate session on slot-a and records assistant history
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-sw', senderId: 'proj-sw', kind: 'delegate', refId: 'I3511', payload: { goal: 'Step 1: inspect module' } },
      });
      const acqSw1 = await client.acquireTurn('w-sw', 'turn-sw-1');
      const t1 = await runDelegateTurn({
        actor: store.actors.get('w-sw')!,
        peekedInbox: store.inbox.peek('w-sw'),
        store,
        client,
        tracesDir,
        sessionId: 'sess-sw-1',
        turnId: 'turn-sw-1',
        leaseEpoch: acqSw1.ok ? acqSw1.leaseEpoch : undefined,
        reserveCents: 5,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: executor,
        env: { LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'slot-a', seedHomeDir: slot1Seed }]) },
      });
      assert.equal(t1.status, 'completed');
      assert.equal(seenReqs[0]?.runtimeId, 'slot-a');
      assert.equal(seenReqs[0]?.externalSessionId, null);

      // Turn 2: host runtime switched slot-a -> slot-b; must drop prior externalSessionId AND inject continuity recovery prompt
      await client.releaseTurn('w-sw', 'turn-sw-1', acqSw1.ok ? acqSw1.leaseEpoch : undefined);
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-sw', senderId: 'proj-sw', kind: 'delegate', refId: 'I3511', payload: { goal: 'Step 2: finish report' } },
      });
      const acqSw2 = await client.acquireTurn('w-sw', 'turn-sw-2');
      const t2 = await runDelegateTurn({
        actor: store.actors.get('w-sw')!,
        peekedInbox: store.inbox.peek('w-sw'),
        store,
        client,
        tracesDir,
        sessionId: 'sess-sw-2',
        turnId: 'turn-sw-2',
        leaseEpoch: acqSw2.ok ? acqSw2.leaseEpoch : undefined,
        reserveCents: 5,
        committedSeq: t1.committedSeq,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: executor,
        env: { LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'slot-b', seedHomeDir: slot2Seed }]) },
      });
      assert.equal(t2.status, 'completed');
      assert.equal(seenReqs.length, 2);
      assert.equal(seenReqs[1]?.runtimeId, 'slot-b');
      assert.equal(seenReqs[1]?.externalSessionId, null);
      assert.match(seenReqs[1]!.prompt, /<session-continuity-recovery>/);
      assert.match(seenReqs[1]!.prompt, /Execution runtime switched \(slot-a -> slot-b\)/);
      assert.match(seenReqs[1]!.prompt, /Completed turn on slot-a: analyzed architecture/);
      assert.match(seenReqs[1]!.prompt, /Step 2: finish report/);
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports declarative ProviderErrorRule[] via options and LEAF_PROVIDER_ERROR_RULES_JSON env var', () => {
    const envRulesJson = JSON.stringify([
      { priority: 40, outcome: 'proxy_error', rpcReasons: ['GEO_RESTRICTED'] },
      { priority: 30, outcome: 'account_fatal', requireHttpStatus: 403, messagePatterns: ['policy_hard_block'] },
      { priority: 15, outcome: 'rate_limit', rpcReasons: ['CUSTOM_THROTTLE'] },
    ]);
    const parsed = parseProviderErrorRules(envRulesJson);
    assert.equal(parsed.length, 3);

    // Priority 40 proxy_error beats 403 account_fatal when both match
    const cGeo = classifySlotFailure({
      text: '{"error":{"code":403,"message":"policy_hard_block","details":[{"reason":"GEO_RESTRICTED"}]}}',
      env: { LEAF_PROVIDER_ERROR_RULES_JSON: envRulesJson },
    });
    assert.equal(cGeo.outcome, 'proxy_error');
    assert.equal(cGeo.errorCode, 'GEO_RESTRICTED');

    // requireHttpStatus: 403 gate respected on declarative account_fatal rule
    const c400 = classifySlotFailure({
      text: 'HTTP 400 policy_hard_block',
      env: { LEAF_PROVIDER_ERROR_RULES_JSON: envRulesJson },
    });
    assert.notEqual(c400.outcome, 'account_fatal');

    const c403 = classifySlotFailure({
      text: 'HTTP 403 policy_hard_block',
      env: { LEAF_PROVIDER_ERROR_RULES_JSON: envRulesJson },
    });
    assert.equal(c403.outcome, 'account_fatal');
    assert.equal(c403.httpStatus, 403);

    // Explicit rules option overrides env
    const cRate = classifySlotFailure({
      text: '{"error":{"code":503,"details":[{"reason":"CUSTOM_THROTTLE"}]}}',
      rules: parsed,
    });
    assert.equal(cRate.outcome, 'rate_limit');
    assert.equal(cRate.errorCode, 'CUSTOM_THROTTLE');

    // Generic HTTP 403 revoked fallback still works with zero rules
    const cGeneric = classifySlotFailure({
      text: 'HTTP 403 access permanently denied',
      rules: [],
    });
    assert.equal(cGeneric.outcome, 'account_fatal');
    assert.equal(cGeneric.httpStatus, 403);
  });

  it('defaults credentialSyncPaths to [] (no-op), supports LEAF_CREDENTIAL_SYNC_PATHS, and rejects traversal & symlink escape', () => {
    const dir = makeTempDir('leaf-p0-cred-sec-');
    try {
      const seedDir = path.join(dir, 'seed');
      const actorDir = path.join(dir, 'actor');
      const outsideDir = path.join(dir, 'outside');
      fs.mkdirSync(path.join(seedDir, 'sub'), { recursive: true });
      fs.mkdirSync(actorDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      fs.writeFileSync(path.join(seedDir, 'sub', 'token.json'), '{"k":"ok"}');
      fs.writeFileSync(path.join(outsideDir, 'secret.json'), '{"secret":"host"}');

      // 1. Default empty -> strict no-op
      const noop = syncSlotCredentialsToActorHome(seedDir, actorDir, { env: {} });
      assert.deepEqual(noop, { updatedFiles: [], combinedHash: null });
      assert.equal(fs.existsSync(path.join(actorDir, 'sub', 'token.json')), false);

      // 2. Env CSV works for valid relative path
      const viaEnv = syncSlotCredentialsToActorHome(seedDir, actorDir, {
        env: { LEAF_CREDENTIAL_SYNC_PATHS: 'sub/token.json' },
      });
      assert.equal(viaEnv.updatedFiles.length, 1);
      assert.equal(fs.readFileSync(path.join(actorDir, 'sub', 'token.json'), 'utf8'), '{"k":"ok"}');

      // 3. Reject absolute paths
      assert.throws(
        () => syncSlotCredentialsToActorHome(seedDir, actorDir, { credentialSyncPaths: ['/etc/passwd'] }),
        /absolute paths are forbidden/i,
      );

      // 4. Reject parent directory traversal
      assert.throws(
        () => syncSlotCredentialsToActorHome(seedDir, actorDir, { credentialSyncPaths: ['../outside/secret.json'] }),
        /parent directory traversal/i,
      );
      assert.throws(
        () => syncSlotCredentialsToActorHome(seedDir, actorDir, { credentialSyncPaths: ['sub/../../outside/secret.json'] }),
        /parent directory traversal/i,
      );

      // 5. Reject symlink escape in seedHomeDir
      fs.symlinkSync(path.join(outsideDir, 'secret.json'), path.join(seedDir, 'escape-src.json'));
      assert.throws(
        () => syncSlotCredentialsToActorHome(seedDir, actorDir, { credentialSyncPaths: ['escape-src.json'] }),
        /symlink escapes seedHomeDir/i,
      );

      // 6. Reject symlink escape in actorHomeDir
      fs.writeFileSync(path.join(seedDir, 'escape-dst.json'), '{"k":"new"}');
      fs.symlinkSync(outsideDir, path.join(actorDir, 'linked-dir'));
      fs.mkdirSync(path.join(seedDir, 'linked-dir'), { recursive: true });
      fs.writeFileSync(path.join(seedDir, 'linked-dir', 'pwn.json'), '{"pwn":1}');
      assert.throws(
        () => syncSlotCredentialsToActorHome(seedDir, actorDir, { credentialSyncPaths: ['linked-dir/pwn.json'] }),
        /symlink escapes actorHomeDir/i,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('generalizes ProviderKeyPool / custom gateway env vars cleanly', () => {
    const pool = new ProviderKeyPool({
      provider: 'gemini',
      env: { LEAF_GEMINI_KEYS: 'gem-key-1111,gem-key-2222' },
    });
    assert.equal(pool.snapshot().totalSlots, 2);

    const revokedErr = classifyError(
      new ProviderHttpError({ provider: 'gemini', status: 403, body: 'API key revoked' }),
      'gemini',
    );
    const decision = pool.markFailure('gemini-1', revokedErr);
    assert.equal(decision.reason, 'revoked');
    assert.equal(decision.newState, 'disabled_revoked');

    const genericPool = new ProviderKeyPool({
      provider: 'openai',
      env: { LEAF_OPENAI_KEYS: 'oa-key-1111' },
    });
    assert.equal(genericPool.snapshot().totalSlots, 1);

    const compatProv = createModelProvider({
      kind: 'openai-compatible',
      env: { OPENAI_API_KEY: 'sk-std', OPENAI_BASE_URL: 'http://127.0.0.1:4100/v1' },
    });
    assert.equal(compatProv.kind, 'custom');

    const resolvedCustom = resolveModelProviderFromEnv({
      LEAF_CUSTOM_GATEWAY_API_KEY: 'gw-secret',
      LEAF_CUSTOM_GATEWAY_BASE_URL: 'http://127.0.0.1:4200/v1',
      LEAF_CUSTOM_GATEWAY_API_MODE: 'anthropic',
    });
    assert.equal(resolvedCustom.providerKind, 'custom');
    assert.equal(resolvedCustom.provider?.kind, 'custom');
  });

  it('inherits pool-level errorRules from LEAF_SLOT_POOLS_FILE into resolveLocalRuntimeEnv -> classifySlotFailure and preserves env fallback on empty errorRules', () => {
    const dir = makeTempDir('leaf-p0-rules-e2e-');
    const poolsJson = JSON.stringify({
      version: 1,
      pools: {
        custom: {
          errorRules: [
            { priority: 40, outcome: 'proxy_error', rpcReasons: ['GEO_RESTRICTED'] },
            { priority: 30, outcome: 'credential_fatal', requireHttpStatus: 403, messagePatterns: ['policy_hard_block'] },
            { priority: 15, outcome: 'rate_limit', httpStatus: 429, errorCode: 'CUSTOM_THROTTLE', pattern: 'slow_down_custom' },
          ],
          slots: [{ id: 's1', seedHomeDir: dir }],
        },
        unconfigured: {
          slots: [{ id: 'u1', seedHomeDir: dir }],
        },
      },
    });
    const cfgPath = path.join(dir, 'pools.json');
    fs.writeFileSync(cfgPath, poolsJson, { mode: 0o640 });

    try {
      // 1. resolveLocalRuntimeEnv -> pool errorRules inheritance -> classifySlotFailure
      const rt = resolveLocalRuntimeEnv('custom', { LEAF_SLOT_POOLS_FILE: cfgPath });
      assert.ok(rt);
      assert.equal(rt.id, 's1');
      assert.equal(rt.errorRules?.length, 3);

      const cFatal = classifySlotFailure({ text: 'HTTP 403 policy_hard_block', rules: rt.errorRules });
      assert.equal(cFatal.outcome, 'account_fatal');
      assert.equal(cFatal.httpStatus, 403);

      const cGeo = classifySlotFailure({
        text: '{"error":{"code":403,"message":"policy_hard_block","details":[{"reason":"GEO_RESTRICTED"}]}}',
        rules: rt.errorRules,
      });
      assert.equal(cGeo.outcome, 'proxy_error');
      assert.equal(cGeo.errorCode, 'GEO_RESTRICTED');

      const cAlias = classifySlotFailure({ text: 'HTTP 429 slow_down_custom', rules: rt.errorRules });
      assert.equal(cAlias.outcome, 'rate_limit');

      // 2. normalizeProviderErrorRules accepts shorthand aliases & rejects bare no-op rules
      const normalized = normalizeProviderErrorRules([
        { outcome: 'credential_fatal', httpStatus: 403, errorCode: 'KEY_DEAD', pattern: 'hard_revoked' },
        { outcome: 'account_fatal' }, // bare no-op rule -> dropped
      ]);
      assert.deepEqual(normalized, [
        { outcome: 'account_fatal', requireHttpStatus: 403, rpcReasons: ['KEY_DEAD'], messagePatterns: ['hard_revoked'] },
      ]);

      // 3. Empty/absent errorRules MUST NOT suppress LEAF_PROVIDER_ERROR_RULES_JSON
      const envRulesJson = JSON.stringify([
        { priority: 45, outcome: 'proxy_error', rpcReasons: ['ENV_PROXY_BLOCK'] },
      ]);
      const directFallback = classifySlotFailure({
        text: '{"error":{"code":403,"details":[{"reason":"ENV_PROXY_BLOCK"}]}}',
        rules: [],
        env: { LEAF_PROVIDER_ERROR_RULES_JSON: envRulesJson },
      });
      assert.equal(directFallback.outcome, 'proxy_error');
      assert.equal(directFallback.errorCode, 'ENV_PROXY_BLOCK');

      const uncfgRt = resolveLocalRuntimeEnv('unconfigured', {
        LEAF_SLOT_POOLS_FILE: cfgPath,
        LEAF_PROVIDER_ERROR_RULES_JSON: envRulesJson,
      });
      assert.ok(uncfgRt);
      assert.equal(uncfgRt.errorRules, undefined);
      const envHit = classifySlotFailure({
        text: '{"error":{"code":403,"details":[{"reason":"ENV_PROXY_BLOCK"}]}}',
        rules: uncfgRt.errorRules,
        env: { LEAF_PROVIDER_ERROR_RULES_JSON: envRulesJson },
      });
      assert.equal(envHit.outcome, 'proxy_error');
      assert.equal(envHit.errorCode, 'ENV_PROXY_BLOCK');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists delegate runtimeId from local runtime env, supports legacy meta.accountSlotId read fallback, and triggers continuity recovery when runtime identity changes', async () => {
    const tmpDir = makeTempDir('leaf-p1-del-slot-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const slot1Seed = path.join(tmpDir, 'seed-a');
    const slot2Seed = path.join(tmpDir, 'seed-b');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(slot1Seed, { recursive: true });
    fs.mkdirSync(slot2Seed, { recursive: true });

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
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kClient.connect();
      await client.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-f2', kind: 'root', name: 'proj-f2', status: 'idle', model: 'mock', workDir: tmpDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3512', num: 3512, title: 'Local runtime continuity test', status: 'doing', projectId: 'proj-f2' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-local', kind: 'worker', name: 'w-local', parentId: 'proj-f2', projectId: 'proj-f2', status: 'idle', model: 'delegate:agy', workDir: tmpDir, budgetCents: 10_000, issueId: 'I3512' },
      });

      const localReqs: DelegateExecutionRequest[] = [];
      const makeExec = (sink: DelegateExecutionRequest[]): DelegateExecutor => ({
        async runDelegate(req): Promise<DelegateExecutionResult> {
          sink.push(req);
          return {
            exitCode: 0, timedOut: false, aborted: false, durationMs: 20,
            text: `Done on ${req.runtimeId}: preserved work`, stderr: '',
            externalSessionId: sink.length === 1 ? 'conv-a' : 'conv-b', events: [],
          };
        },
      });

      await kClient.request({ op: 'inbox.post', message: { targetActorId: 'w-local', senderId: 'proj-f2', kind: 'delegate', refId: 'I3512', payload: { goal: 'Local turn 1' } } });
      const acqLoc1 = await client.acquireTurn('w-local', 't-loc-1');
      const lt1 = await runDelegateTurn({
        actor: store.actors.get('w-local')!, peekedInbox: store.inbox.peek('w-local'), store, client, tracesDir,
        sessionId: 's-loc-1', turnId: 't-loc-1', leaseEpoch: acqLoc1.ok ? acqLoc1.leaseEpoch : undefined, reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: makeExec(localReqs),
        env: { LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'slot-a', seedHomeDir: slot1Seed }]) },
      });
      assert.equal(lt1.status, 'completed');
      assert.equal(localReqs[0]?.runtimeId, 'slot-a');
      const t1Msg = store.messages.listByActor('w-local').at(-1);
      assert.equal(t1Msg?.meta?.externalSessionId, 'conv-a');
      assert.equal(t1Msg?.meta?.runtimeId, 'slot-a');
      assert.equal(t1Msg?.meta?.accountSlotId, undefined);

      await client.releaseTurn('w-local', 't-loc-1', acqLoc1.ok ? acqLoc1.leaseEpoch : undefined);
      await kClient.request({ op: 'inbox.post', message: { targetActorId: 'w-local', senderId: 'proj-f2', kind: 'delegate', refId: 'I3512', payload: { goal: 'Local turn 2 after runtime switch' } } });
      const acqLoc2 = await client.acquireTurn('w-local', 't-loc-2');
      const lt2 = await runDelegateTurn({
        actor: store.actors.get('w-local')!, peekedInbox: store.inbox.peek('w-local'), store, client, tracesDir,
        sessionId: 's-loc-2', turnId: 't-loc-2', leaseEpoch: acqLoc2.ok ? acqLoc2.leaseEpoch : undefined, reserveCents: 5, committedSeq: lt1.committedSeq, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: makeExec(localReqs),
        env: { LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'slot-b', seedHomeDir: slot2Seed }]) },
      });
      assert.equal(lt2.status, 'completed');
      assert.equal(localReqs[1]?.runtimeId, 'slot-b');
      assert.equal(localReqs[1]?.externalSessionId, null);
      assert.match(localReqs[1]!.prompt, /<session-continuity-recovery>/);
      assert.match(localReqs[1]!.prompt, /Execution runtime switched \(slot-a -> slot-b\)/);
      assert.match(localReqs[1]!.prompt, /Done on slot-a: preserved work/);

      // Legacy DB row read fallback: rows written pre-A2 with meta.accountSlotId (without meta.runtimeId)
      // must still be recognized as prior runtime identity and trigger continuity recovery on change.
      await client.releaseTurn('w-local', 't-loc-2', acqLoc2.ok ? acqLoc2.leaseEpoch : undefined);
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-legacy', kind: 'worker', name: 'w-legacy', parentId: 'proj-f2', projectId: 'proj-f2', status: 'idle', model: 'delegate:agy', workDir: tmpDir, budgetCents: 10_000, issueId: 'I3512' },
      });
      kdb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, meta, created_at)
           VALUES (?, ?, 'assistant', 'delegate', ?, NULL, 10, 0, ?, ?)`,
        )
        .run(
          'msg:legacy-1',
          'w-legacy',
          'Legacy row summary from old DB',
          JSON.stringify({ externalSessionId: 'conv-legacy', accountSlotId: 'legacy-slot-1' }),
          Date.now(),
        );
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-legacy', senderId: 'proj-f2', kind: 'delegate', refId: 'I3512', payload: { goal: 'Continue after legacy row' } },
      });
      const legacyReqs: DelegateExecutionRequest[] = [];
      const acqLeg = await client.acquireTurn('w-legacy', 't-leg-1');
      const ltLegacy = await runDelegateTurn({
        actor: store.actors.get('w-legacy')!, peekedInbox: store.inbox.peek('w-legacy'), store, client, tracesDir,
        sessionId: 's-leg-1', turnId: 't-leg-1', leaseEpoch: acqLeg.ok ? acqLeg.leaseEpoch : undefined, reserveCents: 5, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: makeExec(legacyReqs),
        env: { LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'runtime-new', seedHomeDir: slot2Seed }]) },
      });
      assert.equal(ltLegacy.status, 'completed');
      assert.equal(legacyReqs[0]?.runtimeId, 'runtime-new');
      assert.equal(legacyReqs[0]?.externalSessionId, null);
      assert.match(legacyReqs[0]!.prompt, /Execution runtime switched \(legacy-slot-1 -> runtime-new\)/);
      assert.match(legacyReqs[0]!.prompt, /Legacy row summary from old DB/);
      const newLegacyMsg = store.messages.listByActor('w-legacy').at(-1);
      assert.equal(newLegacyMsg?.meta?.runtimeId, 'runtime-new');
      assert.equal(newLegacyMsg?.meta?.accountSlotId, undefined);
    } finally {
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});


describe('Runner regressions: fractional costCents, Anthropic thinking+toolChoice, mixed-agent shift capacity', () => {
  it('B1: preserves fractional cumulative costCents watermarks and achieves zero-drift integer-cent billing across sub-cent turns', () => {
    // 1. $0.009 -> $0.011 cumulative session: must bill 1 + 0 = 1 cent (NOT 0.9 + 1 = 1.9!)
    const t1 = reconcileCumulativeSessionUsage(
      { inputTokens: 1_000, outputTokens: 100, costCents: 0.9, usageKind: 'cumulative_session' },
      null,
      true,
    );
    assert.equal(t1.persistedUsage.costCents, 1);
    assert.equal(Number.isSafeInteger(t1.persistedUsage.costCents), true);
    assert.equal(t1.sessionCumulativeUsage?.costCents, 0.9, 'watermark must keep exact fractional costCents (not Math.floor -> 0)');

    const t2 = reconcileCumulativeSessionUsage(
      { inputTokens: 1_500, outputTokens: 150, costCents: 1.1, usageKind: 'cumulative_session' },
      t1.sessionCumulativeUsage!,
      true,
    );
    assert.equal(t2.deltaApplied, true);
    assert.equal(t2.persistedUsage.costCents, 0);
    assert.equal(Number.isSafeInteger(t2.persistedUsage.costCents), true);
    assert.equal(t2.sessionCumulativeUsage?.costCents, 1.1);
    assert.equal((t1.persistedUsage.costCents ?? 0) + (t2.persistedUsage.costCents ?? 0), 1);

    // 2. Turn 3 omits costCents -> fractional watermark 1.1 carries forward to Turn 4 (3.47 -> rounds to 3, delta = 3 - 1 = 2)
    const t3 = reconcileCumulativeSessionUsage(
      { inputTokens: 2_000, outputTokens: 200, usageKind: 'cumulative_session' },
      t2.sessionCumulativeUsage!,
      true,
    );
    assert.equal(t3.persistedUsage.costCents, undefined);
    assert.equal(t3.sessionCumulativeUsage?.costCents, 1.1);

    const t4 = reconcileCumulativeSessionUsage(
      { inputTokens: 3_000, outputTokens: 300, costCents: 3.47, usageKind: 'cumulative_session' },
      t3.sessionCumulativeUsage!,
      true,
    );
    assert.equal(t4.persistedUsage.costCents, 2);
    assert.equal(t4.sessionCumulativeUsage?.costCents, 3.47);
    assert.equal(
      (t1.persistedUsage.costCents ?? 0) + (t2.persistedUsage.costCents ?? 0) + (t4.persistedUsage.costCents ?? 0),
      Math.round(3.47),
    );

    // 3. Zero-drift stress test: 1000 sub-cent cumulative turns of $0.002 (0.2 cents each -> $2.00 = 200 cents)
    let wm: SessionCumulativeUsage | null = null;
    let totalBilledCents = 0;
    for (let i = 1; i <= 1_000; i += 1) {
      const cumCost = Math.round(i * 0.2 * 1e6) / 1e6;
      const rec = reconcileCumulativeSessionUsage(
        { inputTokens: i * 100, outputTokens: i * 10, costCents: cumCost, usageKind: 'cumulative_session' },
        wm,
        true,
      );
      assert.equal(Number.isSafeInteger(rec.persistedUsage.costCents), true, `turn ${i} must emit integer costCents`);
      totalBilledCents += rec.persistedUsage.costCents ?? 0;
      wm = rec.sessionCumulativeUsage ?? null;
    }
    assert.equal(totalBilledCents, 200, '1000 sub-cent turns of 0.2c must sum to exactly 200 integer cents with zero drift');
    assert.equal(wm?.costCents, 200);

    // 4. Non-cumulative turns ($0.002, $0.009, $0.0347) round cleanly to safe integers
    assert.equal(reconcileCumulativeSessionUsage({ inputTokens: 10, outputTokens: 5, costCents: 0.2 }, null, false).persistedUsage.costCents, 0);
    assert.equal(reconcileCumulativeSessionUsage({ inputTokens: 10, outputTokens: 5, costCents: 0.9 }, null, false).persistedUsage.costCents, 1);
    assert.equal(reconcileCumulativeSessionUsage({ inputTokens: 10, outputTokens: 5, costCents: 3.47 }, null, false).persistedUsage.costCents, 3);

    // 5. findPriorSessionCumulativeUsage preserves fractional costCents from stored meta.sessionCumulativeUsage
    const fakeStore = {
      messages: {
        listByActor: () => [
          {
            id: 'm1',
            role: 'assistant',
            kind: 'assistant',
            costCents: 1,
            meta: {
              agySessionId: 'sess-frac',
              sessionCumulativeUsage: {
                inputTokens: 1_000,
                outputTokens: 100,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                totalTokens: 1_100,
                costCents: 0.9,
              },
            },
          },
        ],
      },
    } as unknown as Pick<ReadOnlyLocalStore, 'messages'>;
    const found = findPriorSessionCumulativeUsage(fakeStore, 'actor-1', 'sess-frac');
    assert.equal(found?.costCents, 0.9);

    // 6. toStrictIntCents edge cases
    assert.equal(toStrictIntCents(0.2), 0);
    assert.equal(toStrictIntCents(0.5), 1);
    assert.equal(toStrictIntCents(3.47), 3);
    assert.equal(toStrictIntCents(-5), 0);
    assert.equal(toStrictIntCents(Number.NaN), 0);
    assert.equal(toStrictIntCents(undefined), 0);
  });

  it('disables Anthropic thinkingEnabled when toolChoice === required while preserving thinking for auto/none/undefined', async () => {
    const captured: Array<{
      api: string;
      options: Record<string, unknown>;
      patchedPayload?: Record<string, unknown>;
    }> = [];
    const fakeRuntime: PiAiRuntime = {
      normalizeContext: (c) => c,
      loadApi: async (api) => ({
        stream: (_model, _ctx, options) => {
          const entry: { api: string; options: Record<string, unknown>; patchedPayload?: Record<string, unknown> } = {
            api,
            options: { ...options },
          };
          captured.push(entry);
          return {
            async *[Symbol.asyncIterator]() {
              if (typeof options?.onPayload === 'function') {
                entry.patchedPayload = await options.onPayload({ model: 'claude-sonnet-4-6' }, { id: 'claude-sonnet-4-6' });
              }
            },
            result: async () => ({ content: [{ type: 'text', text: 'ok' }], usage: { input: 10, output: 5 }, stopReason: 'stop' }),
          };
        },
      }),
    };

    const tools = [{ name: 'bash', description: 'run shell', parameters: { type: 'object' } }];
    const anthropic = createModelProvider({
      kind: 'anthropic',
      apiKey: 'test-key',
      env: { LEAF_REASONING_EFFORT: 'high' },
      retry: false,
      piAiRuntime: fakeRuntime,
    } as any);

    // 1. toolChoice === 'required' -> MUST disable thinkingEnabled and still emit tool_choice: { type: 'any' }
    await anthropic.generate({
      model: 'claude-sonnet-4-6',
      system: 'sys',
      messages: [{ role: 'user', content: 'run tool' }],
      tools,
      toolChoice: 'required',
      maxTokens: 4096,
    });
    const reqCapture = captured.at(-1)!;
    assert.equal(reqCapture.api, 'anthropic-messages');
    assert.equal(reqCapture.options.thinkingEnabled, false, 'Anthropic thinkingEnabled must be false when toolChoice === required');
    assert.equal(reqCapture.options.thinkingBudgetTokens, undefined);
    assert.equal(reqCapture.options.thinkingDisplay, undefined);
    assert.equal(reqCapture.options.maxTokens, 4096, 'maxTokens should not be inflated by disabled thinking budget');
    assert.deepEqual(reqCapture.patchedPayload?.tool_choice, { type: 'any' });

    // 2. toolChoice === 'auto' -> thinking stays enabled
    await anthropic.generate({
      model: 'claude-sonnet-4-6',
      system: 'sys',
      messages: [{ role: 'user', content: 'think freely' }],
      tools,
      toolChoice: 'auto',
    });
    const autoCapture = captured.at(-1)!;
    assert.equal(autoCapture.options.thinkingEnabled, true);
    assert.equal(autoCapture.options.thinkingBudgetTokens, 16384);
    assert.equal(autoCapture.options.thinkingDisplay, 'summarized');
    assert.deepEqual(autoCapture.patchedPayload?.tool_choice, { type: 'auto' });

    // 3. toolChoice === undefined -> thinking stays enabled
    await anthropic.generate({
      model: 'claude-sonnet-4-6',
      system: 'sys',
      messages: [{ role: 'user', content: 'default choice' }],
      tools,
    });
    const undefCapture = captured.at(-1)!;
    assert.equal(undefCapture.options.thinkingEnabled, true);
    assert.equal(undefCapture.options.thinkingBudgetTokens, 16384);

    // 4. OpenAI / Gemini unaffected when toolChoice === 'required'
    const openai = createModelProvider({
      kind: 'openai',
      apiMode: 'responses',
      apiKey: 'test-key',
      env: { LEAF_REASONING_EFFORT: 'high' },
      retry: false,
      piAiRuntime: fakeRuntime,
    } as any);
    await openai.generate({
      model: 'gpt-5',
      system: 'sys',
      messages: [{ role: 'user', content: 'run' }],
      tools,
      toolChoice: 'required',
    });
    assert.equal(captured.at(-1)!.options.reasoningEffort, 'high');
  });

  it('getEffectiveCapacity groups mixed-agent snapshots cleanly and supports explicit agentType filtering', () => {
    const policy = new ScheduleWindowRotationPolicy({
      timezone: 'UTC',
      maxJitterMinutes: 0,
      hostMaxConcurrency: 20,
      emergencyStandbyMaxConcurrency: 2,
      emergencyStandbyTtlMs: 30 * 60_000,
      shifts: [
        { runtimeId: 'agy-1', activeStart: '00:00', drainStart: '11:00', shiftEnd: '12:00' },
        { runtimeId: 'agy-2', activeStart: '12:00', drainStart: '23:00', shiftEnd: '23:59' },
        { runtimeId: 'codex-1', activeStart: '00:00', drainStart: '11:00', shiftEnd: '12:00' },
        { runtimeId: 'codex-2', activeStart: '12:00', drainStart: '23:00', shiftEnd: '23:59' },
      ],
    });
    const nowMs = Date.UTC(2026, 5, 1, 6, 0, 0); // 06:00 UTC -> *-1 ACTIVE, *-2 RESTING
    const mkSnap = (
      id: string,
      agentType: string,
      state: RuntimeSnapshot['state'],
      inFlight = 0,
    ): RuntimeSnapshot => ({
      profile: { id, agentType, enabled: true, seedHomeDir: `/tmp/${id}`, maxConcurrency: 4, weight: 1 },
      state,
      inFlight,
      available: Math.max(0, 4 - inFlight),
      cooldownUntil: null,
      consecutive429s: 0,
      lastUsedAt: null,
      last429At: null,
      haltedAt: state === 'halted_fatal' ? nowMs - 1_000 : null,
      haltReason: null,
      haltErrorCode: null,
    });

    // Wake emergency standby agy-2 for agentType='agy'
    const agyWake = policy.select(
      [mkSnap('agy-1', 'agy', 'halted_fatal'), mkSnap('agy-2', 'agy', 'active')],
      { agentType: 'agy', actorId: 'a1', priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false, nowMs },
    );
    assert.equal(agyWake.ok, true);
    assert.equal(policy.getEmergencyStandbyState(nowMs, 'agy')?.runtimeId, 'agy-2');

    // Mixed snapshots: agy on emergency standby (cap 2, inFlight 1 -> avail 1) + codex healthy ACTIVE (cap 4, inFlight 1 -> avail 3)
    const agyFirst = [
      mkSnap('agy-1', 'agy', 'halted_fatal', 0),
      mkSnap('agy-2', 'agy', 'active', 1),
      mkSnap('codex-1', 'codex', 'active', 1),
      mkSnap('codex-2', 'codex', 'active', 0),
    ];
    const codexFirst = [
      mkSnap('codex-1', 'codex', 'active', 1),
      mkSnap('codex-2', 'codex', 'active', 0),
      mkSnap('agy-1', 'agy', 'halted_fatal', 0),
      mkSnap('agy-2', 'agy', 'active', 1),
    ];

    // Order-independent mixed-agent aggregation: agy standby (2) + codex active (4) = 6 max, 4 avail, degraded
    const capAgyFirst = policy.getEffectiveCapacity(agyFirst, nowMs);
    const capCodexFirst = policy.getEffectiveCapacity(codexFirst, nowMs);
    assert.deepEqual(capAgyFirst, { maxConcurrency: 6, availableConcurrency: 4, health: 'degraded' });
    assert.deepEqual(capCodexFirst, capAgyFirst, 'mixed-agent capacity must not depend on enabled[0].profile.agentType');

    // Explicit agentType filter isolates each agent cleanly even when passed mixed snapshots
    assert.deepEqual(policy.getEffectiveCapacity(codexFirst, nowMs, 'agy'), {
      maxConcurrency: 2,
      availableConcurrency: 1,
      health: 'degraded',
    });
    assert.deepEqual(policy.getEffectiveCapacity(agyFirst, nowMs, 'codex'), {
      maxConcurrency: 4,
      availableConcurrency: 3,
      health: 'healthy',
    });

    // Both agents on independent emergency standbys -> both standbys counted independently (2 + 2 = 4)
    const bothStandby = [
      mkSnap('agy-1', 'agy', 'halted_fatal', 0),
      mkSnap('agy-2', 'agy', 'active', 0),
      mkSnap('codex-1', 'codex', 'halted_fatal', 0),
      mkSnap('codex-2', 'codex', 'active', 0),
    ];
    assert.deepEqual(policy.getEffectiveCapacity(bothStandby, nowMs), {
      maxConcurrency: 4,
      availableConcurrency: 4,
      health: 'degraded',
    });
  });
});


describe('<world> Live Snapshot, Snapshot Visibility & KV Prefix Cache Stability', () => {
  it('reflects post-compact worker completion, enforces snapshot visibility, XML-escapes untrusted text, and preserves byte-identical prefix across rapid <world> changes', async (t) => {
    const dir = makeTempDir('leaf-i3713-world-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new KernelClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/test' },
      });
      const issue = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Ship <release> & verify', createdBy: 'user', assigneeId: 'agent1' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-a',
          kind: 'worker',
          name: 'Builder <A>',
          parentId: 'agent1',
          issueId: issue.id,
          status: 'running',
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issue.id,
          needsReply: true,
          payload: { issueId: issue.id, text: 'Approve <tag> & deploy?' },
        },
      });
      await client.request({
        op: 'issue.owner_state',
        state: { issueId: issue.id, lastReadSeq: 1, manualUnread: true, starred: true },
      });
      // Commit a compact note so fresh prompt includes <leaf-system-context> + <compact-handoff>
      const compactRes = await client.request<{ compactNoteId: string }>({
        op: 'compact.commit',
        compact: {
          actorId: 'agent1',
          notes: [{ content: '## Goal & Owner Redlines\n- Ship safely after worker-a completes' }],
        },
      });

      const actorRow = store.actors.get('agent1')!;
      const makePrompt = () =>
        buildHarnessTurnPrompts({
          isDelegate: false,
          actor: actorRow,
          resolvedModelRaw: 'mock/test',
          effectiveNativeRuntimeMode: 'harness',
          targetContinuationKey: 'native:mock',
          store,
          env: {},
          compactBoundary: compactRes.compactNoteId,
          priorNative: null,
          priorDelegateRuntimeId: null,
          priorDelegateContinuationKey: null,
          priorHadSession: false,
          nativeRuntimeChanged: false,
          delegateRuntimeChanged: false,
          resumeSessionId: null,
          localRuntime: null,
          pendingInboxIds: new Set(),
          retryRecoveryBanner: null,
          userMessageBlock: '<sys kind="message">continue</sys>',
          suggestCompactHint: false,
          nativeOpts: { dbPath },
        });

      const turn1 = makePrompt().prompt;
      const date = t.mock.method(globalThis, 'Date');
      const now = t.mock.method(Date, 'now');
      const world1 = buildWorldSnapshot(store, actorRow)!;
      t.mock.restoreAll();
      assert.equal(date.mock.callCount() + now.mock.callCount(), 0, 'snapshot must not read the wall clock');
      assert.ok(world1.includes('<world>') && world1.includes('</world>'));
      assert.ok(world1.includes('ref="Q1"'));
      assert.ok(world1.includes('from="agent1"'), 'Section 5.2: trusted sender identity MUST be readable');
      assert.ok(world1.includes('Approve &lt;tag&gt; &amp; deploy?'), 'Untrusted summary MUST be XML-escaped');
      assert.ok(world1.includes('id="worker-a"') && world1.includes('status="running"'));

      // Snapshot visibility: NONE of these internal/owner-control fields may appear in <world>
      for (const forbidden of [
        'drained_at',
        'owner_exposed_at',
        'last_read_seq',
        'manual_unread',
        'starred',
        'console_seen_at',
        'inbox_seq',
      ]) {
        assert.equal(world1.includes(forbidden), false, `<world> must NOT expose hidden field "${forbidden}"`);
      }

      // Worker finishes AFTER compact + Q1 resolved + Q2 opened -> <world> immediately reflects live state!
      await client.request({
        op: 'actor.patch',
        actorId: 'worker-a',
        patch: { status: 'exited' },
      });
      await client.request({
        op: 'issue.request.resolve',
        callerActorId: 'agent1',
        resolve: { issueId: issue.id, requestRef: 'Q1', reason: 'obsolete' },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issue.id,
          needsReply: true,
          payload: { issueId: issue.id, text: 'Q2: Ready for canary?' },
        },
      });

      const turn2 = makePrompt().prompt;
      const world2 = buildWorldSnapshot(store, actorRow)!;
      assert.ok(world2.includes('status="exited"'), 'P1-13: <world> MUST show post-compact worker completion');
      assert.equal(world2.includes('ref="Q1"'), false, 'Resolved Q1 removed from <open_owner_requests>');
      assert.ok(world2.includes('ref="Q2"'), 'New Q2 present in <open_owner_requests>');

      // High-frequency <world> mutation MUST keep the entire prefix BEFORE <world> byte-for-byte identical!
      const idx1 = turn1.indexOf('\n<world>\n');
      const idx2 = turn2.indexOf('\n<world>\n');
      assert.ok(idx1 > 0 && idx2 > 0, 'Both turns must inject <world> after stable prefix');
      const prefix1 = turn1.slice(0, idx1);
      const prefix2 = turn2.slice(0, idx2);
      assert.equal(
        prefix1,
        prefix2,
        'P1-14: stable <leaf-system-context> + <compact-handoff> prefix MUST remain byte-identical across <world> changes',
      );
      assert.ok(prefix1.includes('<leaf-system-context>') && prefix1.includes('<compact-handoff>'));

      // Consecutive resumed turn with unchanged <world> MUST NOT append duplicate <world>
      const makeResumed = (userMsg: string, boundary = compactRes.compactNoteId, sid = 'sess-123') =>
        buildHarnessTurnPrompts({
          isDelegate: false,
          actor: actorRow,
          resolvedModelRaw: 'mock/test',
          effectiveNativeRuntimeMode: 'harness',
          targetContinuationKey: 'native:mock',
          store,
          env: {},
          compactBoundary: boundary,
          priorNative: null,
          priorDelegateRuntimeId: null,
          priorDelegateContinuationKey: null,
          priorHadSession: true,
          nativeRuntimeChanged: false,
          delegateRuntimeChanged: false,
          resumeSessionId: sid,
          localRuntime: null,
          pendingInboxIds: new Set(),
          retryRecoveryBanner: null,
          userMessageBlock: userMsg,
          suggestCompactHint: false,
          nativeOpts: { dbPath },
        }).prompt;

      const resumedUnchanged = makeResumed('<ch:owner>go</ch:owner>');
      assert.equal(
        resumedUnchanged.includes('<world>'),
        false,
        'P2-3: unchanged <world> must not be duplicated onto resumed turn',
      );
      assert.equal(resumedUnchanged, '<ch:owner>go</ch:owner>');

      // When live <world> actually changes, resumed turn injects updated <world> before userMessageBlock
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: issue.id,
          needsReply: true,
          payload: { issueId: issue.id, text: 'Q3: Proceed with rollout?' },
        },
      });
      const resumedChanged = makeResumed('<ch:owner>go 2</ch:owner>');
      assert.ok(resumedChanged.startsWith('<world-delta ') && resumedChanged.includes('ref="Q3"'));
      assert.ok(resumedChanged.indexOf('<world-delta ') < resumedChanged.indexOf('<ch:owner>go 2</ch:owner>'));

      // Subsequent resumed turn with unchanged <world> again skips duplicate <world>
      const resumedUnchanged2 = makeResumed('<ch:owner>go 3</ch:owner>');
      assert.equal(resumedUnchanged2.includes('<world>'), false);

      // New compact boundary or fresh session always re-injects <world>
      const freshAfterCompact = makePrompt().prompt;
      assert.ok(freshAfterCompact.includes('<world>') && freshAfterCompact.includes('ref="Q3"'));
    } finally {
      store.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never truncates running or actively waited workers at prod scale, reserves recent finished slots, and emits truncated="k"', async () => {
    const dir = makeTempDir('leaf-i3713-world-scale-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const baseTs = 1_700_000_000_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, 'idle', baseTs);

      // Seed 30 running workers (> default maxWorkers=24), 1 actively waited idle worker,
      // 35 other idle workers, and 40 closed/exited workers (total = 106 workers).
      for (let i = 0; i < 30; i += 1) {
        insActor.run(
          `w-run-${String(i).padStart(2, '0')}`,
          'worker',
          `Run ${i}`,
          'agent1',
          'running',
          baseTs + 1000 + i,
        );
      }
      insActor.run('w-waited-idle', 'worker', 'Waited Idle', 'agent1', 'idle', baseTs + 5);
      db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, next_hint, created_at)
           VALUES ('wait-1', 'agent1', 'agent', 'w-waited-idle', 'waiting', 'check output', ?)`,
        )
        .run(baseTs + 10);

      for (let i = 0; i < 35; i += 1) {
        insActor.run(
          `w-idle-${String(i).padStart(2, '0')}`,
          'worker',
          `Idle ${i}`,
          'agent1',
          'idle',
          baseTs + 2000 + i,
        );
      }
      for (let i = 0; i < 40; i += 1) {
        insActor.run(
          `w-done-${String(i).padStart(2, '0')}`,
          'worker',
          `Done ${i}`,
          'agent1',
          i % 2 === 0 ? 'exited' : 'closed',
          baseTs + 3000 + i,
        );
      }

      const actorRow = store.actors.get('agent1')!;
      const snapNow = baseTs + 5_000;
      const snap1 = buildWorldSnapshot(store, actorRow, { maxWorkers: 24, nowMs: snapNow })!;
      const snap2 = buildWorldSnapshot(store, actorRow, { maxWorkers: 24, nowMs: snapNow })!;
      assert.equal(snap1, snap2, 'snapshot must remain 100% deterministic');

      // ALL 30 running workers + the actively waited worker MUST be present (zero live truncation!)
      for (let i = 0; i < 30; i += 1) {
        const id = `w-run-${String(i).padStart(2, '0')}`;
        assert.ok(snap1.includes(`id="${id}"`), `running worker ${id} must NEVER be truncated`);
      }
      assert.ok(snap1.includes('id="w-waited-idle"'), 'actively waited worker must NEVER be truncated');
      assert.ok(snap1.includes('waiting="true"'), 'actively waited worker should be marked waiting="true"');

      // Top 6 warm idle workers (<30m) and top 4 recently finished workers (<15m) MUST be visible!
      assert.ok(snap1.includes('id="w-idle-34"'), 'most recent warm idle worker must be visible');
      assert.ok(snap1.includes('id="w-idle-29"'), 'top 6 warm idle workers must be visible');
      assert.equal(snap1.includes('id="w-idle-00"'), false, 'excess warm idle workers beyond 6 should be truncated');
      assert.ok(snap1.includes('id="w-done-39"'), 'most recently finished worker must be visible');
      assert.ok(snap1.includes('id="w-done-36"'), 'top 4 recently finished workers must be visible');
      assert.equal(snap1.includes('id="w-done-00"'), false, 'oldest finished workers should be truncated');

      // Exact eligible-window truncated count: (35 - 6 warm idle) + (40 - 4 recent finished) = 65 omitted
      assert.ok(
        snap1.includes('<workers running="30" truncated="65">'),
        `expected explicit running="30" truncated="65" attributes, got:\n${snap1.slice(0, 400)}`,
      );

      // Open owner requests & waits overflow observability + nonempty-to-empty transition
      const issue = db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at)
           VALUES ('I900', 900, 'Overflow test', '', 'doing', 2, 'agent1', 'user', ?, ?)`,
        )
        .run(baseTs, baseTs);
      void issue;
      const insReq = db.raw.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (?, 'I900', ?, 'agent1', ?, ?)`,
      );
      for (let i = 1; i <= 22; i += 1) {
        insReq.run(5000 + i, i, `Question ${i}`, baseTs + i);
      }
      const insWait = db.raw.prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, next_hint, created_at)
         VALUES (?, 'agent1', 'agent', ?, 'waiting', ?, ?)`,
      );
      for (let i = 2; i <= 22; i += 1) {
        insWait.run(`wait-${i}`, `w-run-${String(i - 2).padStart(2, '0')}`, `hint ${i}`, baseTs + i);
      }
      const snapOverflow = buildWorldSnapshot(store, actorRow, { maxOpenRequests: 20, maxWaits: 20 })!;
      assert.ok(snapOverflow.includes('<open_owner_requests truncated="2">'), 'F13: open requests overflow must be reported');
      assert.ok(snapOverflow.includes('<waits truncated="2">'), 'F13: waits overflow must be reported');
    } finally {
      store.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('multi-runner <world> dedup: skips unchanged across runners, prevents A->B->A stale skip, and emits cross-runner <world /> clear', async () => {
    const dir = makeTempDir('leaf-i3710-multi-runner-world-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new BoundaryClient(sockPath);
    await client.connect();

    // Simulate 3 independent runner OS processes: each has its own ReadOnlyLocalStore + isolated local Map.
    const runners = {
      r1: {
        store: new ReadOnlyLocalStore({ dbPath, tracesDir }),
        cache: createInjectedWorldCache(),
      },
      r2: {
        store: new ReadOnlyLocalStore({ dbPath, tracesDir }),
        cache: createInjectedWorldCache(),
      },
      r3: {
        store: new ReadOnlyLocalStore({ dbPath, tracesDir }),
        cache: createInjectedWorldCache(),
      },
    };

    const extractPromptFromStdin = (stdin: string | undefined): string => {
      if (!stdin) return '';
      const line = stdin.trim().split('\n')[0] ?? '';
      try {
        const parsed = JSON.parse(line) as {
          message?: { content?: string | Array<{ type?: string; text?: string }> };
        };
        const content = parsed.message?.content;
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
          return content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
        }
      } catch {
        // fallback to raw stdin
      }
      return stdin;
    };

    let turnCounter = 0;
    let committedSeq = 0;
    const SHARED_SESSION_ID = 'agy-sess-multi-1';

    const runSimulatedRunnerTurn = async (
      runnerId: 'r1' | 'r2' | 'r3',
      userText: string,
      opts?: { abortWithZeroEvents?: boolean },
    ) => {
      turnCounter += 1;
      const runner = runners[runnerId];
      const posted = await client.postInbox({
        targetActorId: 'agent1',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: userText },
      });
      const turnId = `turn-${runnerId}-${turnCounter}`;
      const sessionId = `sess-local-${turnCounter}`;
      const acq = await client.acquireTurn('agent1', turnId, { inboxSeqs: [posted.inboxSeq] });
      assert.equal(acq.ok, true, `failed to acquire turn ${turnId}`);

      const actor = runner.store.actors.get('agent1')!;
      const peekedInbox = runner.store.inbox.peek('agent1', 20);
      const turnAbort = new AbortController();
      let capturedPrompt = '';
      let capturedResumeArg: string | null = null;

      try {
        const summary = await runAgyCliTurn({
          actor,
          peekedInbox,
          store: runner.store,
          client,
          tracesDir,
          sessionId,
          turnId,
          leaseEpoch: acq.leaseEpoch,
          reserveCents: 0,
          committedSeq,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort,
          getInterrupted: () => ({
            interrupted: Boolean(opts?.abortWithZeroEvents),
            ...(opts?.abortWithZeroEvents ? { reason: 'user_input_interrupt' } : {}),
          }),
          live: new LiveEventPublisher(client, 'agent1', turnId),
          env: { LEAF_STATE_DB: dbPath },
          dbPath,
          runtimeMode: 'agy-cli',
          worldCache: runner.cache,
          executor: async (req) => {
            capturedPrompt = extractPromptFromStdin(req.stdin);
            const resumeIdx = req.args.indexOf('--resume');
            capturedResumeArg = resumeIdx >= 0 ? (req.args[resumeIdx + 1] ?? null) : null;
            if (opts?.abortWithZeroEvents) {
              // Simulate abort before CLI emits any stream events
              return { exitCode: null, aborted: true, stderr: '' };
            }
            req.onEvent({ type: 'session', sessionId: SHARED_SESSION_ID });
            req.onEvent({ type: 'assistant_text', text: `ack:${turnId}` });
            req.onEvent({
              type: 'result',
              sessionId: SHARED_SESSION_ID,
              text: `ack:${turnId}`,
              usage: { inputTokens: 100, outputTokens: 20, contextTokens: 120 },
            });
            return { exitCode: 0, stderr: '' };
          },
        });
        committedSeq = summary.committedSeq;
        return { summary, prompt: capturedPrompt, resumeArg: capturedResumeArg };
      } finally {
        await client.releaseTurn('agent1', turnId, acq.leaseEpoch, {
          outcome: opts?.abortWithZeroEvents ? 'interrupted' : 'released',
        });
      }
    };

    try {
      await client.upsertActor({
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'agy/gemini-4-neon',
        workDir,
      });
      await client.upsertActor({
        id: 'w-alpha',
        kind: 'worker',
        name: 'Alpha',
        parentId: 'agent1',
        status: 'running',
      });

      const digestA = buildWorldSnapshotWithDigest(runners.r1.store, runners.r1.store.actors.get('agent1')!).digest!;
      assert.ok(digestA, 'State A must produce a non-empty world digest');

      // 1) Turn 1 on runner@1 (fresh session, State A): injects full <leaf-system-context> + <world> A
      const t1 = await runSimulatedRunnerTurn('r1', 'turn-1-fresh-A');
      assert.equal(t1.summary.status, 'completed');
      assert.equal(t1.resumeArg, null);
      assert.ok(t1.prompt.includes('<leaf-system-context>'));
      assert.ok(t1.prompt.includes('<world>') && t1.prompt.includes('id="w-alpha"'));
      assert.equal(runners.r2.cache.size, 0, 'runner@2 process-local cache must start empty');

      // 2) Turn 2 on runner@2 (resumed same session, UNCHANGED State A): MUST skip redundant <world> re-injection!
      const t2 = await runSimulatedRunnerTurn('r2', 'turn-2-r2-unchanged-A');
      assert.equal(t2.summary.status, 'completed');
      assert.equal(t2.resumeArg, SHARED_SESSION_ID);
      assert.equal(
        t2.prompt.includes('<world>'),
        false,
        'Scenario 1: unchanged <world> across runner@1 -> runner@2 MUST skip redundant re-injection',
      );
      assert.equal(t2.prompt.includes('<world />'), false);
      assert.ok(t2.prompt.includes('turn-2-r2-unchanged-A'));

      // 3) Mutate world A -> B (register a transient wait) and run Turn 3 on runner@2
      await client.request({
        op: 'wait.register',
        wait: {
          actorId: 'agent1',
          waitKind: 'agent',
          targetId: 'w-alpha',
          nextHint: 'wait for alpha',
        },
      });
      const digestB = buildWorldSnapshotWithDigest(runners.r2.store, runners.r2.store.actors.get('agent1')!).digest!;
      assert.notEqual(digestB, digestA, 'State B must have a distinct world digest');

      const t3 = await runSimulatedRunnerTurn('r2', 'turn-3-r2-changed-B');
      assert.equal(t3.summary.status, 'completed');
      assert.equal(t3.resumeArg, SHARED_SESSION_ID);
      assert.ok(t3.prompt.includes('<world>') && t3.prompt.includes('wait for alpha'), 'runner@2 must inject State B');

      // Verify runner@1's local cache STILL holds stale digest A!
      const r1StaleCached = Array.from(runners.r1.cache.values())[0];
      assert.equal(r1StaleCached?.digest, digestA, 'precondition: runner@1 local Map still holds stale digest A');

      // 4) Revert world B -> A (clear the transient wait) and run Turn 4 BACK on runner@1 (A -> B -> A)
      db.raw.prepare(`DELETE FROM actor_waits WHERE actor_id = 'agent1'`).run();
      const digestBackToA = buildWorldSnapshotWithDigest(
        runners.r1.store,
        runners.r1.store.actors.get('agent1')!,
      ).digest!;
      assert.equal(digestBackToA, digestA, 'world must revert cleanly to exact State A digest');

      const t4 = await runSimulatedRunnerTurn('r1', 'turn-4-r1-reverted-A');
      assert.equal(t4.summary.status, 'completed');
      assert.equal(t4.resumeArg, SHARED_SESSION_ID);
      assert.ok(
        t4.prompt.includes('<world>') && t4.prompt.includes('id="w-alpha"') && !t4.prompt.includes('wait for alpha'),
        'Scenario 2: runner@1 (A) -> runner@2 (B) -> runner@1 (A) MUST re-inject A instead of stale-skipping from local Map',
      );

      // 5) Non-empty -> empty transition across runners: clear all workers so world becomes empty
      db.raw.prepare(`DELETE FROM actors WHERE id = 'w-alpha'`).run();
      assert.equal(
        buildWorldSnapshot(runners.r3.store, runners.r3.store.actors.get('agent1')!),
        null,
        'world must now be completely empty',
      );
      assert.equal(runners.r3.cache.size, 0, 'runner@3 process-local cache must start empty');

      // 5a) First try an aborted empty-clear turn with 0 stream events on runner@3 -> commits uncertain=true, hadNonEmpty=true
      const t5Abort = await runSimulatedRunnerTurn('r3', 'turn-5-r3-abort-clear', {
        abortWithZeroEvents: true,
      });
      assert.equal(t5Abort.summary.status, 'interrupted');
      assert.ok(
        t5Abort.prompt.startsWith('<world />\n\n'),
        'Scenario 3: runner@3 (cold cache) MUST emit <world /> on nonempty-to-empty transition',
      );

      // 5b) Next turn on runner@2 (still empty): because t5Abort had 0 stream events, runner@2 MUST retry emitting <world />!
      const t6Clear = await runSimulatedRunnerTurn('r2', 'turn-6-r2-confirmed-clear');
      assert.equal(t6Clear.summary.status, 'completed');
      assert.ok(
        t6Clear.prompt.startsWith('<world />\n\n'),
        'After 0-event abort during <world /> clear, next runner MUST fail-safe retry <world />',
      );

      // 5c) Following turn on runner@1 (still empty after confirmed clear): MUST NOT emit duplicate <world />
      const t7StillEmpty = await runSimulatedRunnerTurn('r1', 'turn-7-r1-still-empty');
      assert.equal(t7StillEmpty.summary.status, 'completed');
      assert.equal(
        t7StillEmpty.prompt.includes('<world'),
        false,
        'Once <world /> clear is confirmed, subsequent empty turns across runners must not re-emit <world />',
      );

      // Verify persisted worldSnapshot metadata in messages_meta
      const latestMsgs = runners.r1.store.messages.listRecentByActor('agent1', {
        limit: 5,
        kinds: ['assistant'],
      });
      const latestWs = latestMsgs[0]?.meta?.worldSnapshot as { digest?: string; sessionId?: string } | undefined;
      assert.equal(latestWs?.sessionId, SHARED_SESSION_ID);
      assert.equal(latestWs?.digest, EMPTY_WORLD_DIGEST);
    } finally {
      runners.r1.store.close();
      runners.r2.store.close();
      runners.r3.store.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fail-safe: unavailable/throwing store and untracked legacy session turns never throw or stale-skip from local cache', async () => {
    const dir = makeTempDir('leaf-i3710-failsafe-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
           VALUES ('agent1', 'root', 'Master', NULL, 'idle', ?)`,
        )
        .run(now);
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
           VALUES ('w-1', 'worker', 'Worker 1', 'agent1', 'running', ?)`,
        )
        .run(now);

      const actor = store.actors.get('agent1')!;
      const snap = buildWorldSnapshotWithDigest(store, actor);
      assert.ok(snap.block && snap.digest);

      const localCache = createInjectedWorldCache();
      const scopeKey = `${dbPath}::agent1`;
      // Seed local cache with matching digest A (worst case for stale-skip!)
      localCache.set(scopeKey, { boundary: 'genesis', sessionId: 'sess-legacy', digest: snap.digest });

      // Case A: Store has a newer persisted turn on `sess-legacy` WITHOUT `worldSnapshot` (older runner during rolling upgrade)
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES ('msg-legacy-1', 'agent1', 't-legacy', 'assistant', 'assistant', 'ok', ?, ?)`,
        )
        .run(
          now + 10,
          JSON.stringify({ agySessionId: 'sess-legacy', sessionCompactBoundary: 'genesis' }),
        );

      const lookupUntracked = readPriorInjectedWorldFromStore(store, 'agent1', 'genesis', 'sess-legacy');
      assert.equal(lookupUntracked.status, 'untracked');

      const promptUntracked = buildHarnessTurnPrompts({
        isDelegate: false,
        actor,
        resolvedModelRaw: 'mock/test',
        effectiveNativeRuntimeMode: 'agy-cli',
        targetContinuationKey: 'agy',
        store,
        env: {},
        compactBoundary: 'genesis',
        priorNative: null,
        priorDelegateRuntimeId: null,
        priorDelegateContinuationKey: null,
        priorHadSession: true,
        nativeRuntimeChanged: false,
        delegateRuntimeChanged: false,
        resumeSessionId: 'sess-legacy',
        localRuntime: null,
        pendingInboxIds: new Set(),
        retryRecoveryBanner: null,
        userMessageBlock: '<ch:owner>ping</ch:owner>',
        suggestCompactHint: false,
        nativeOpts: { dbPath },
        worldCache: localCache,
      }).prompt;
      assert.ok(
        promptUntracked.includes('<world>'),
        'Untracked legacy session message must fail-safe re-inject <world> instead of trusting stale local cache',
      );

      // Case B: Throwing / unavailable store MUST fail-safe without throwing and MUST NOT trust stale local cache
      localCache.set(scopeKey, { boundary: 'genesis', sessionId: 'sess-broken', digest: snap.digest });
      const throwingStore = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === 'messages') {
            return {
              listRecentByActor() {
                throw new Error('SQLITE_READONLY_OR_UNAVAILABLE');
              },
              listByActor() {
                throw new Error('SQLITE_READONLY_OR_UNAVAILABLE');
              },
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const lookupBroken = readPriorInjectedWorldFromStore(throwingStore, 'agent1', 'genesis', 'sess-broken');
      assert.equal(lookupBroken.status, 'unavailable');

      const promptBroken = buildHarnessTurnPrompts({
        isDelegate: false,
        actor,
        resolvedModelRaw: 'mock/test',
        effectiveNativeRuntimeMode: 'agy-cli',
        targetContinuationKey: 'agy',
        store: throwingStore,
        env: {},
        compactBoundary: 'genesis',
        priorNative: null,
        priorDelegateRuntimeId: null,
        priorDelegateContinuationKey: null,
        priorHadSession: true,
        nativeRuntimeChanged: false,
        delegateRuntimeChanged: false,
        resumeSessionId: 'sess-broken',
        localRuntime: null,
        pendingInboxIds: new Set(),
        retryRecoveryBanner: null,
        userMessageBlock: '<ch:owner>ping 2</ch:owner>',
        suggestCompactHint: false,
        nativeOpts: { dbPath },
        worldCache: localCache,
      }).prompt;
      assert.ok(
        promptBroken.includes('<world>'),
        'Unavailable/throwing store must fail-safe re-inject <world> cleanly without crashing',
      );

      // Case C: untracked legacy session OR unavailable/throwing store (including throwing
      // `store.messages` getter) with EMPTY current `<world>` MUST emit `<world />` instead of skipping and
      // poisoning `messages_meta` with confirmed `EMPTY_WORLD_DIGEST`.
      db.raw.prepare(`DELETE FROM actors WHERE id = 'w-1'`).run();
      assert.equal(buildWorldSnapshot(store, actor), null, 'precondition: world is now empty');

      const untrackedEmpty = buildHarnessTurnPrompts({
        isDelegate: false,
        actor,
        resolvedModelRaw: 'mock/test',
        effectiveNativeRuntimeMode: 'agy-cli',
        targetContinuationKey: 'agy',
        store,
        env: {},
        compactBoundary: 'genesis',
        priorNative: null,
        priorDelegateRuntimeId: null,
        priorDelegateContinuationKey: null,
        priorHadSession: true,
        nativeRuntimeChanged: false,
        delegateRuntimeChanged: false,
        resumeSessionId: 'sess-legacy',
        localRuntime: null,
        pendingInboxIds: new Set(),
        retryRecoveryBanner: null,
        userMessageBlock: '<ch:owner>empty-after-legacy</ch:owner>',
        suggestCompactHint: false,
        nativeOpts: { dbPath },
        worldCache: createInjectedWorldCache(),
      });
      assert.ok(
        untrackedEmpty.prompt.startsWith('<world />\n\n'),
        'P0-1: untracked legacy session with empty world MUST fail-safe emit <world />',
      );
      assert.equal(untrackedEmpty.getInjectedWorldState().injected, true);
      assert.equal(untrackedEmpty.getInjectedWorldState().hadNonEmpty, true);

      const throwingGetterStore = new Proxy(store, {
        get(target, prop, receiver) {
          if (prop === 'messages') {
            throw new Error('SQLITE_MESSAGES_GETTER_UNAVAILABLE');
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.equal(
        readPriorInjectedWorldFromStore(throwingGetterStore, 'agent1', 'genesis', 'sess-broken').status,
        'unavailable',
        'P2-1: throwing store.messages getter must be caught and treated as unavailable',
      );
      const unavailableEmpty = buildHarnessTurnPrompts({
        isDelegate: false,
        actor,
        resolvedModelRaw: 'mock/test',
        effectiveNativeRuntimeMode: 'agy-cli',
        targetContinuationKey: 'agy',
        store: throwingGetterStore,
        env: {},
        compactBoundary: 'genesis',
        priorNative: null,
        priorDelegateRuntimeId: null,
        priorDelegateContinuationKey: null,
        priorHadSession: true,
        nativeRuntimeChanged: false,
        delegateRuntimeChanged: false,
        resumeSessionId: 'sess-broken',
        localRuntime: null,
        pendingInboxIds: new Set(),
        retryRecoveryBanner: null,
        userMessageBlock: '<ch:owner>empty-while-store-down</ch:owner>',
        suggestCompactHint: false,
        nativeOpts: { dbPath },
        worldCache: createInjectedWorldCache(),
      });
      assert.ok(
        unavailableEmpty.prompt.startsWith('<world />\n\n'),
        'P0-1: unavailable/throwing store with empty world MUST fail-safe emit <world />',
      );
      assert.equal(unavailableEmpty.getInjectedWorldState().injected, true);
      assert.equal(unavailableEmpty.getInjectedWorldState().hadNonEmpty, true);
    } finally {
      store.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delegate resumeNotFound injects <world>, skipped session-switch never stamps stale digest, and 0-event accountFatal marks uncertain', async () => {
    const dir = makeTempDir('leaf-i3710-r1-regressions-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const workDir = path.join(dir, 'work');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const storeR1 = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const storeR2 = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const cacheR1 = createInjectedWorldCache();
    const cacheR2 = createInjectedWorldCache();

    const extractPromptFromStdin = (stdin: string | undefined): string => {
      if (!stdin) return '';
      const line = stdin.trim().split('\n')[0] ?? '';
      try {
        const parsed = JSON.parse(line) as {
          message?: { content?: string | Array<{ type?: string; text?: string }> };
        };
        const content = parsed.message?.content;
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
          return content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
        }
      } catch {
        // fallback
      }
      return stdin;
    };

    try {
      await client.upsertActor({
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'agy/gemini-4-neon',
        workDir,
      });
      await client.request({
        op: 'issue.create',
        issue: { id: 'I777', title: 'R1 regression issue', createdBy: 'user', assigneeId: 'agent1' },
      });
      await client.upsertActor({
        id: 'del-w1',
        kind: 'worker',
        name: 'Delegate W1',
        parentId: 'agent1',
        issueId: 'I777',
        status: 'idle',
        model: 'delegate:agy',
        workDir,
      });

      // --- Part A: delegate resumeNotFound recovers with fresh prompt INCLUDING <world> ---
      const delCalls: Array<{ extSid: string | null; prompt: string }> = [];
      let delSeq = 0;
      let delCommitted = 0;
      const runDelegateStep = async (
        runner: { store: ReadOnlyLocalStore; cache: ReturnType<typeof createInjectedWorldCache> },
        text: string,
        responder: (req: { externalSessionId?: string | null; prompt: string }, idx: number) => Promise<{
          exitCode: number;
          text: string;
          stderr?: string;
          externalSessionId?: string | null;
          endedByCtxPost?: boolean;
        }>,
      ) => {
        delSeq += 1;
        const posted = await client.postInbox({
          targetActorId: 'del-w1',
          senderId: 'agent1',
          kind: 'message',
          payload: { text },
        });
        const turnId = `del-turn-${delSeq}`;
        const sessionId = `del-local-${delSeq}`;
        const acq = await client.acquireTurn('del-w1', turnId, { inboxSeqs: [posted.inboxSeq] });
        assert.equal(acq.ok, true);
        try {
          const summary = await runDelegateTurn({
            actor: runner.store.actors.get('del-w1')!,
            peekedInbox: runner.store.inbox.peek('del-w1', 20),
            store: runner.store,
            client,
            tracesDir,
            sessionId,
            turnId,
            leaseEpoch: acq.leaseEpoch,
            reserveCents: 0,
            committedSeq: delCommitted,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            env: { LEAF_STATE_DB: dbPath },
            dbPath,
            worldCache: runner.cache,
            requireSandboxedDelegate: true,
            delegateExecutor: {
              async runDelegate(req) {
                const idx = delCalls.length;
                delCalls.push({ extSid: req.externalSessionId ?? null, prompt: req.prompt });
                return await responder(req, idx);
              },
            },
          });
          delCommitted = summary.committedSeq;
          return summary;
        } finally {
          await client.releaseTurn('del-w1', turnId, acq.leaseEpoch, { outcome: 'released' });
        }
      };

      const d1 = await runDelegateStep({ store: storeR1, cache: cacheR1 }, 'step 1', async () => ({
        exitCode: 0,
        text: 'done 1',
        externalSessionId: 'del-sess-1',
        endedByCtxPost: true,
      }));
      assert.equal(d1.status, 'completed');
      assert.ok(delCalls[0]!.prompt.includes('<world>') && delCalls[0]!.prompt.includes('id="I777"'));

      // Turn 2 on runner@2: unchanged <world> skipped on Attempt 1 (del-sess-1), hits resumeNotFound,
      // recovers via buildFreshDelegatePrompt() -> Attempt 2 on del-sess-2 MUST receive <world>!
      const d2 = await runDelegateStep({ store: storeR2, cache: cacheR2 }, 'step 2', async (_req, idx) => {
        if (idx === 1) {
          return { exitCode: 1, text: '', stderr: 'Error: conversation del-sess-1 not found' };
        }
        return { exitCode: 0, text: 'done 2', externalSessionId: 'del-sess-2', endedByCtxPost: true };
      });
      assert.equal(d2.status, 'completed');
      assert.equal(delCalls.length, 3);
      assert.equal(delCalls[1]!.extSid, 'del-sess-1');
      assert.equal(delCalls[1]!.prompt.includes('<world>'), false, 'Attempt 1 skipped unchanged <world>');
      assert.equal(delCalls[2]!.extSid, null, 'Attempt 2 opened fresh session');
      assert.ok(
        delCalls[2]!.prompt.includes('<world>') && delCalls[2]!.prompt.includes('id="I777"'),
        'P1-1: delegate resumeNotFound recovery prompt MUST include current <world> on new session',
      );
      assert.ok(delCalls[2]!.prompt.includes('<session-continuity-recovery>'));

      // Turn 3 on runner@1 resuming del-sess-2 with unchanged world: cleanly skips since del-sess-2 received <world> on Turn 2
      const d3 = await runDelegateStep({ store: storeR1, cache: cacheR1 }, 'step 3', async () => ({
        exitCode: 0,
        text: 'done 3',
        externalSessionId: 'del-sess-2',
        endedByCtxPost: true,
      }));
      assert.equal(d3.status, 'completed');
      assert.equal(delCalls[3]!.extSid, 'del-sess-2');
      assert.equal(delCalls[3]!.prompt.includes('<world>'), false);

      // --- Part B: native legacy executor session switch & 0-event accountFatal ---
      let nativeSeq = 0;
      let nativeCommitted = 0;
      const runNativeStep = async (
        runner: { store: ReadOnlyLocalStore; cache: ReturnType<typeof createInjectedWorldCache> },
        text: string,
        execImpl: (prompt: string, resumeArg: string | null, emit: (ev: Record<string, unknown>) => void) => Promise<{
          exitCode: number | null;
          stderr: string;
        }>,
      ) => {
        nativeSeq += 1;
        const posted = await client.postInbox({
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text },
        });
        const turnId = `nat-turn-${nativeSeq}`;
        const sessionId = `nat-local-${nativeSeq}`;
        const acq = await client.acquireTurn('agent1', turnId, { inboxSeqs: [posted.inboxSeq] });
        assert.equal(acq.ok, true);
        let capturedPrompt = '';
        let capturedResume: string | null = null;
        try {
          const summary = await runAgyCliTurn({
            actor: runner.store.actors.get('agent1')!,
            peekedInbox: runner.store.inbox.peek('agent1', 20),
            store: runner.store,
            client,
            tracesDir,
            sessionId,
            turnId,
            leaseEpoch: acq.leaseEpoch,
            reserveCents: 0,
            committedSeq: nativeCommitted,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: new LiveEventPublisher(client, 'agent1', turnId),
            env: { LEAF_STATE_DB: dbPath },
            dbPath,
            runtimeMode: 'agy-cli',
            worldCache: runner.cache,
            executor: async (req) => {
              capturedPrompt = extractPromptFromStdin(req.stdin);
              const idx = req.args.indexOf('--resume');
              capturedResume = idx >= 0 ? (req.args[idx + 1] ?? null) : null;
              return await execImpl(capturedPrompt, capturedResume, (ev) => req.onEvent(ev as never));
            },
          });
          nativeCommitted = summary.committedSeq;
          return { summary, prompt: capturedPrompt, resumeArg: capturedResume };
        } finally {
          await client.releaseTurn('agent1', turnId, acq.leaseEpoch, { outcome: 'released' });
        }
      };

      // Native Turn 1: establishes root-sess-1 with State A
      const n1 = await runNativeStep({ store: storeR1, cache: cacheR1 }, 'n1', async (_p, _r, emit) => {
        emit({ type: 'session', sessionId: 'root-sess-1' });
        emit({ type: 'assistant_text', text: 'ok-1' });
        emit({ type: 'result', sessionId: 'root-sess-1', text: 'ok-1' });
        return { exitCode: 0, stderr: '' };
      });
      assert.equal(n1.summary.status, 'completed');
      assert.ok(n1.prompt.includes('<world>'));

      // Native Turn 2: unchanged <world> skipped expecting root-sess-1,
      // but legacy executor silently switches sessionId to root-sess-2 without running buildFreshNativePrompt!
      const n2 = await runNativeStep({ store: storeR2, cache: cacheR2 }, 'n2', async (_p, _r, emit) => {
        emit({ type: 'session', sessionId: 'root-sess-2' });
        emit({ type: 'assistant_text', text: 'ok-2-switched' });
        emit({ type: 'result', sessionId: 'root-sess-2', text: 'ok-2-switched' });
        return { exitCode: 0, stderr: '' };
      });
      assert.equal(n2.summary.status, 'completed');
      assert.equal(n2.resumeArg, 'root-sess-1');
      assert.equal(n2.prompt.includes('<world>'), false);
      const n2Msg = storeR1.messages.listRecentByActor('agent1', { limit: 1, kinds: ['assistant'] })[0]!;
      const n2Ws = n2Msg.meta?.worldSnapshot as { sessionId?: string; digest?: string | null; uncertain?: boolean } | undefined;
      assert.equal(n2Ws?.sessionId, 'root-sess-2');
      assert.equal(n2Ws?.digest, null, 'P1-1: skipped digest for root-sess-1 MUST NOT be stamped onto root-sess-2');
      assert.equal(n2Ws?.uncertain, true);

      // Native Turn 3 resuming root-sess-2 with unchanged <world>: MUST inject <world> since root-sess-2 never received it!
      const n3 = await runNativeStep({ store: storeR1, cache: cacheR1 }, 'n3', async (_p, _r, emit) => {
        emit({ type: 'session', sessionId: 'root-sess-2' });
        emit({ type: 'assistant_text', text: 'ok-3' });
        emit({ type: 'result', sessionId: 'root-sess-2', text: 'ok-3' });
        return { exitCode: 0, stderr: '' };
      });
      assert.equal(n3.summary.status, 'completed');
      assert.equal(n3.resumeArg, 'root-sess-2');
      assert.ok(
        n3.prompt.includes('<world>'),
        'P1-1: Turn 3 resuming silently-switched root-sess-2 MUST inject <world>',
      );

      // Native Turn 4: mutate world A -> B so Turn 4 injects <world> B, then fail with 0-event accountFatal (HTTP 403)!
      await client.request({
        op: 'actor.patch',
        actorId: 'del-w1',
        patch: { status: 'running' },
      });
      await client.request({
        op: 'wait.register',
        wait: {
          actorId: 'agent1',
          waitKind: 'agent',
          targetId: 'del-w1',
          nextHint: 'wait for del-w1',
        },
      });
      const n4Fatal = await runNativeStep({ store: storeR2, cache: cacheR2 }, 'n4-fatal', async (_p, _r, emit) => {
        emit({ type: 'account_fatal', message: 'HTTP 403 account suspended', statusCode: 403, code: 'ACCOUNT_FATAL_403' });
        return { exitCode: 1, stderr: 'HTTP 403 account suspended' };
      });
      assert.equal(n4Fatal.summary.status, 'failed');
      assert.ok(n4Fatal.prompt.includes('<world>') && n4Fatal.prompt.includes('wait for del-w1'));
      const n4Msg = storeR1.messages.listRecentByActor('agent1', { limit: 1, kinds: ['assistant'] })[0]!;
      const n4Ws = n4Msg.meta?.worldSnapshot as {
        sessionId?: string;
        digest?: string | null;
        uncertain?: boolean;
        hadNonEmpty?: boolean;
      } | undefined;
      assert.equal(n4Msg.meta?.failed, true);
      assert.equal(n4Ws?.sessionId, 'root-sess-2');
      assert.equal(n4Ws?.digest, null, 'P1-2: 0-event accountFatal MUST NOT persist injected <world> as confirmed');
      assert.equal(n4Ws?.uncertain, true, 'P1-2: 0-event accountFatal MUST persist uncertain=true');
      assert.equal(n4Ws?.hadNonEmpty, true);

      // Native Turn 5 on runner@1 after engine reset (still State B): MUST re-inject <world> B!
      await client.request({ op: 'engine.reset', engine: 'pool:agy' }).catch(() => {});
      const n5 = await runNativeStep({ store: storeR1, cache: cacheR1 }, 'n5-after-fatal', async (_p, _r, emit) => {
        emit({ type: 'session', sessionId: 'root-sess-2' });
        emit({ type: 'assistant_text', text: 'ok-5' });
        emit({ type: 'result', sessionId: 'root-sess-2', text: 'ok-5' });
        return { exitCode: 0, stderr: '' };
      });
      assert.equal(n5.summary.status, 'completed');
      assert.ok(
        n5.prompt.includes('<world>') && n5.prompt.includes('wait for del-w1'),
        'P1-2: next turn after 0-event accountFatal MUST fail-safe re-inject <world> B',
      );
    } finally {
      storeR1.close();
      storeR2.close();
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('Codex 0.179.0 goals/persistent timeout policy, delegate option recovery & native sandbox pass-through', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('relaxes hardTurnTimeoutMs & idleNoOutputTimeoutMs for goals tasks and explicit long timeouts without regressing defaults', () => {
    // 1. Default policy uses 3h outer fallback ceiling (deferring normal timeouts to underlying harness)
    const def = resolveTurnTimeoutPolicy({});
    assert.deepEqual(def, DEFAULT_TURN_TIMEOUT_POLICY);
    assert.equal(def.hardTurnTimeoutMs, 10_800_000);
    assert.deepEqual(resolveTurnTimeoutPolicy({}, { goals: true }), GOALS_TURN_TIMEOUT_POLICY);
    const longer = resolveTurnTimeoutPolicy({}, 21_600_000);
    assert.deepEqual(longer, { ...def, hardTurnTimeoutMs: 21_600_000 });

    // 2. goals: true breaks a lower LEAF_TURN_HARD_TIMEOUT_MS env override
    const goalsPolicy = resolveTurnTimeoutPolicy(
      { LEAF_TURN_HARD_TIMEOUT_MS: '1800000', LEAF_TURN_IDLE_TIMEOUT_MS: '480000' },
      { goals: true },
    );
    assert.equal(goalsPolicy.hardTurnTimeoutMs, GOALS_TURN_TIMEOUT_POLICY.hardTurnTimeoutMs);
    assert.equal(goalsPolicy.idleNoOutputTimeoutMs, GOALS_TURN_TIMEOUT_POLICY.idleNoOutputTimeoutMs);
    assert.equal(goalsPolicy.activeToolGraceMs, GOALS_TURN_TIMEOUT_POLICY.activeToolGraceMs);
    assert.ok(goalsPolicy.hardTurnTimeoutMs >= 7_200_000, 'goals policy must support >= 2h research tasks');

    // 3. Explicit LEAF_GOALS_TURN_* env overrides and explicit hardTurnTimeoutMs win for goals tasks
    const envGoals = resolveTurnTimeoutPolicy(
      { LEAF_GOALS_TURN_HARD_TIMEOUT_MS: '21600000', LEAF_GOALS_TURN_IDLE_TIMEOUT_MS: '2700000' },
      { goals: true },
    );
    assert.equal(envGoals.hardTurnTimeoutMs, 21_600_000);
    assert.equal(envGoals.idleNoOutputTimeoutMs, 2_700_000);

    const explicit2h = resolveTurnTimeoutPolicy({}, { hardTurnTimeoutMs: 7_200_000 });
    assert.equal(explicit2h.hardTurnTimeoutMs, 7_200_000);
    assert.equal(explicit2h.idleNoOutputTimeoutMs, DEFAULT_TURN_TIMEOUT_POLICY.idleNoOutputTimeoutMs);
    assert.equal(explicit2h.activeToolGraceMs, 7_200_000);

    const explicitEnvIdle = resolveTurnTimeoutPolicy(
      { LEAF_TURN_IDLE_TIMEOUT_MS: '300000', LEAF_TURN_ACTIVE_TOOL_GRACE_MS: '900000' },
      {},
    );
    assert.equal(explicitEnvIdle.hardTurnTimeoutMs, 10_800_000);
    assert.equal(explicitEnvIdle.idleNoOutputTimeoutMs, 300_000);
    assert.equal(explicitEnvIdle.activeToolGraceMs, 900_000);
    assert.equal(explicitEnvIdle.stalledToolTimeoutMs, undefined);
    assert.equal(resolveTurnTimeoutPolicy({}, { activeToolGraceMs: 3_600_000 }).stalledToolTimeoutMs, undefined);
    assert.equal(resolveTurnTimeoutPolicy({ LEAF_GOALS_TURN_ACTIVE_TOOL_GRACE_MS: '3600000' },
      { goals: true }).stalledToolTimeoutMs, undefined);
    assert.deepEqual(resolveTurnTimeoutPolicy({ LEAF_TURN_ACTIVE_TOOL_GRACE_MS: '900000' },
      { goals: true }), GOALS_TURN_TIMEOUT_POLICY);

    // 4. Short numeric override still clamps idle/setup cleanly (backwards compatibility)
    const shortNumeric = resolveTurnTimeoutPolicy({}, 30_000);
    assert.equal(shortNumeric.hardTurnTimeoutMs, 30_000);
    assert.equal(shortNumeric.idleNoOutputTimeoutMs, 30_000);
    assert.equal(shortNumeric.activeToolGraceMs, 30_000);
    assert.equal(shortNumeric.stalledToolTimeoutMs, undefined);
    assert.equal(shortNumeric.setupTimeoutMs, 30_000);
  });

  it('recovers Turn-1 delegate options across Turn 1 and Turn 2+ and forwards goals, subagents, persistent effort, long timeout & native sandbox', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-i3716-goals-'));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const kClient = new KernelClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;

    try {
      await kClient.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3716', num: 3716, title: 'Codex goals runner test', status: 'doing', assigneeId: 'root' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-model-goals-1',
          kind: 'worker',
          name: 'codex-goals',
          parentId: 'root',
          status: 'idle',
          model: 'delegate:codex/gpt-6.3-astra',
          workDir,
          issueId: 'I3716',
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-goals-1',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I3716',
          payload: {
            cli: 'codex/gpt-6.3-astra',
            goal: 'run 2-hour persistent research',
            workDir,
            goals: true,
            subagents: true,
            effort: 'persistent',
            timeoutMs: 7_200_000,
          },
        },
      });

      const actor = store.actors.get('del-model-goals-1')!;
      const turn1Inbox = store.inbox.peek('del-model-goals-1', 10);
      assert.deepEqual(resolveDelegateExecutionOptions(actor, turn1Inbox, store), {
        goals: true,
        subagents: true,
        effort: 'persistent',
        timeoutMs: 7_200_000,
      });

      // Turn 2+ follow-up (empty/message peekedInbox) still recovers authoritative Turn-1 options from store.db
      assert.deepEqual(resolveDelegateExecutionOptions(actor, [], store), {
        goals: true,
        subagents: true,
        effort: 'persistent',
        timeoutMs: 7_200_000,
      });

      // End-to-end runDelegateTurn forwards goals, subagents, effort:'persistent', timeoutMs:7_200_000,
      // passes full_access under LEAF_SANDBOX_MODE=lightweight,
      // and preserves RunnerCtxProxy + env hygiene!
      const capturedReqs: DelegateExecutionRequest[] = [];
      const mockDelegateExec: DelegateExecutor = {
        async runDelegate(req) {
          capturedReqs.push(req);
          return {
            exitCode: 0,
            text: 'research completed',
            externalSessionId: 'thr-codex-goals-99',
          };
        },
      };

      const { BoundaryClient } = await import('../src/index.ts');
      const bClient = new BoundaryClient(socketPath);
      await bClient.connect();
      try {
        const acq = await bClient.acquireTurn('del-model-goals-1', 'turn-goals-1');
        assert.equal(acq.ok, true);
        const res = await runDelegateTurn({
          actor,
          peekedInbox: turn1Inbox,
          store,
          client: bClient,
          tracesDir,
          sessionId: 'sess-goals-1',
          turnId: 'turn-goals-1',
          leaseEpoch: acq.leaseEpoch,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          delegateExecutor: mockDelegateExec,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            LEAF_SANDBOX_MODE: 'lightweight',
            LEAF_ADMIN_TOKEN: 'secret-must-be-scrubbed',
          },
        });
        assert.equal(res.status, 'completed', res.reason);
        assert.equal(capturedReqs.length, 1);
        const req = capturedReqs[0]!;
        assert.equal(req.provider, 'codex');
        assert.equal(req.model, 'gpt-6.3-astra');
        assert.equal(req.effort, 'persistent');
        assert.equal(req.goals, true);
        assert.equal(req.subagents, true);
        assert.equal(req.timeoutMs, 7_200_000);
        assert.equal(req.sandboxMode, 'full_access', 'I3748 explicit safe baseline passes full_access in lightweight mode (never unguarded inherit)');
        assert.ok(req.runtimeEnv?.LEAF_CTX_PROXY_SOCK, 'RunnerCtxProxy socket must remain wired for worker');
        assert.equal(req.runtimeEnv?.LEAF_KERNEL_SOCK, undefined, 'raw LEAF_KERNEL_SOCK must remain stripped');
        assert.equal(req.runtimeEnv?.LEAF_ADMIN_TOKEN, undefined, 'host secrets must remain scrubbed');
      } finally {
        await bClient.close();
      }
    } finally {
      store?.close();
      await kClient.close();
      await kernel.stop();
    }
  });

  it('native Codex enforces workspace_write when LEAF_SERVER_STRICT_ISOLATION or LEAF_STRICT_SANDBOX is set, and defaults to full_access in non-strict mode', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-i3716-p1-1-'));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(socketPath);
    const bClient = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;

    try {
      await kClient.connect();
      await bClient.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'nat-codex-1', kind: 'worker', name: 'Native Codex', status: 'idle', model: 'codex/gpt-6.3-astra', workDir },
      });

      const runCase = async (turnId: string, envExtra: NodeJS.ProcessEnv): Promise<HarnessOpenOptions> => {
        const spy = createSpyCodexDriver();
        const registry = createHarnessDriverRegistry({
          includeBuiltins: false,
          defaultDriverId: 'oar-codex',
          drivers: [{ driver: spy.driver, aliases: ['codex', 'codex-cli'] }],
        });
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'nat-codex-1', senderId: 'user', kind: 'user', payload: { text: `prompt-${turnId}` } },
        });
        const actor = store!.actors.get('nat-codex-1')!;
        const inbox = store!.inbox.peek('nat-codex-1', 10);
        const acq = await bClient.acquireTurn('nat-codex-1', turnId);
        assert.equal(acq.ok, true);
        const res = await runAgyCliTurn({
          live: new LiveEventPublisher(bClient, actor.id, turnId),
          actor,
          peekedInbox: inbox,
          store: store!,
          client: bClient,
          tracesDir,
          sessionId: `sess-${turnId}`,
          turnId,
          leaseEpoch: acq.leaseEpoch,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          harnessRegistry: registry,
          env: { PATH: process.env.PATH, HOME: tmp, ...envExtra },
        });
        await bClient.releaseTurn('nat-codex-1', turnId, acq.leaseEpoch);
        assert.equal(res.status, 'completed', res.reason);
        assert.equal(spy.openCalls.length, 1);
        return spy.openCalls[0]!;
      };

      // Non-strict lightweight: explicit full_access baseline (never unguarded inherit -> readOnly/on-request)
      const lightOpen = await runCase('turn-nat-light', { LEAF_SANDBOX_MODE: 'lightweight' });
      assert.equal(lightOpen.sandboxMode, 'full_access');
      assert.equal(lightOpen.permissionMode, 'full_access');

      // LEAF_SERVER_STRICT_ISOLATION=1 (without LEAF_SANDBOX_MODE=strict): MUST enforce workspace_write + auto
      const serverStrictOpen = await runCase('turn-nat-server-strict', { LEAF_SERVER_STRICT_ISOLATION: '1' });
      assert.equal(serverStrictOpen.sandboxMode, 'workspace_write');
      assert.equal(serverStrictOpen.permissionMode, 'auto');

      // LEAF_STRICT_SANDBOX=true (without LEAF_SANDBOX_MODE=strict): MUST enforce workspace_write + auto
      const strictSandboxOpen = await runCase('turn-nat-strict-sandbox', { LEAF_STRICT_SANDBOX: 'true' });
      assert.equal(strictSandboxOpen.sandboxMode, 'workspace_write');
      assert.equal(strictSandboxOpen.permissionMode, 'auto');
    } finally {
      await bClient.close();
      store?.close();
      await kClient.close();
      await kernel.stop();
    }
  });

  it('direct delegate fallback (delegateExecutor: null) forces read_only on writeScope: [] even in lightweight mode', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-i3716-p1-2-'));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(socketPath);
    const bClient = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;

    try {
      await kClient.connect();
      await bClient.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3716', num: 3716, title: 'Direct read-only test', status: 'doing', assigneeId: 'root' },
      });

      // Case A: Read-only delegate (writeScope: []) under LEAF_SANDBOX_MODE=lightweight
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-model-ro',
          kind: 'worker',
          name: 'codex-ro',
          parentId: 'root',
          status: 'idle',
          model: 'delegate:codex/gpt-6.3-astra',
          workDir,
          issueId: 'I3716',
          workspace: { kind: 'dir', root: workDir, writeScope: [] },
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-ro',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I3716',
          payload: { cli: 'codex/gpt-6.3-astra', goal: 'read-only audit', workDir, writeScope: [] },
        },
      });
      const roSpy = createSpyCodexDriver();
      const roRegistry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'oar-codex',
        drivers: [{ driver: roSpy.driver, aliases: ['codex', 'codex-cli'] }],
      });
      const roAcq = await bClient.acquireTurn('del-model-ro', 'turn-ro-direct');
      assert.equal(roAcq.ok, true);
      const roRes = await runDelegateTurn({
        actor: store.actors.get('del-model-ro')!,
        peekedInbox: store.inbox.peek('del-model-ro', 10),
        store,
        client: bClient,
        tracesDir,
        sessionId: 'sess-ro-direct',
        turnId: 'turn-ro-direct',
        leaseEpoch: roAcq.leaseEpoch,
        reserveCents: 0,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),

        harnessRegistry: roRegistry,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SANDBOX_MODE: 'lightweight' },
      });
      assert.equal(roRes.status, 'completed', roRes.reason);
      assert.equal(roSpy.openCalls.length, 1);
      assert.equal(roSpy.openCalls[0]!.sandboxMode, 'read_only', 'writeScope: [] MUST fail-closed to read_only on direct Codex fallback');
      assert.equal(roSpy.openCalls[0]!.permissionMode, 'auto');

      // Case B: Writable delegate (writeScope: ['.']) under LEAF_SANDBOX_MODE=lightweight defaults to full_access
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-model-rw',
          kind: 'worker',
          name: 'codex-rw',
          parentId: 'root',
          status: 'idle',
          model: 'delegate:codex/gpt-6.3-astra',
          workDir,
          issueId: 'I3716',
          workspace: { kind: 'dir', root: workDir, writeScope: ['.'] },
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-rw',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I3716',
          payload: { cli: 'codex/gpt-6.3-astra', goal: 'writable work', workDir, writeScope: ['.'] },
        },
      });
      const rwSpy = createSpyCodexDriver();
      const rwRegistry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'oar-codex',
        drivers: [{ driver: rwSpy.driver, aliases: ['codex', 'codex-cli'] }],
      });
      const rwAcq = await bClient.acquireTurn('del-model-rw', 'turn-rw-direct');
      assert.equal(rwAcq.ok, true);
      const rwRes = await runDelegateTurn({
        actor: store.actors.get('del-model-rw')!,
        peekedInbox: store.inbox.peek('del-model-rw', 10),
        store,
        client: bClient,
        tracesDir,
        sessionId: 'sess-rw-direct',
        turnId: 'turn-rw-direct',
        leaseEpoch: rwAcq.leaseEpoch,
        reserveCents: 0,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),

        harnessRegistry: rwRegistry,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SANDBOX_MODE: 'lightweight' },
      });
      assert.equal(rwRes.status, 'completed', rwRes.reason);
      assert.equal(rwSpy.openCalls.length, 1);
      assert.equal(rwSpy.openCalls[0]!.sandboxMode, 'full_access');
      assert.equal(rwSpy.openCalls[0]!.permissionMode, 'full_access');
    } finally {
      await bClient.close();
      store?.close();
      await kClient.close();
      await kernel.stop();
    }
  });

  it('resolves newest authoritative delegate options (reverse peekedInbox + ORDER BY seq DESC) and prevents stale Turn-1 resurrection', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-i3716-p1-3-'));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;

    try {
      await kClient.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3716', num: 3716, title: 'Re-dispatch option recovery', status: 'doing', assigneeId: 'root' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'del-model-redispatch', kind: 'worker', name: 'codex-rd', parentId: 'root', status: 'idle', model: 'delegate:codex', workDir, issueId: 'I3716' },
      });

      // Turn 1: initial dispatch with goals=true, subagents=true, effort=persistent, timeoutMs=2h
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-redispatch',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I3716',
          payload: { cli: 'codex', goal: 'turn 1', goals: true, subagents: true, effort: 'persistent', timeoutMs: 7_200_000 },
        },
      });
      // Turn 2: parent re-dispatches with explicit goals=false, subagents=false, effort=medium, timeoutMs=30m
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-redispatch',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I3716',
          payload: { cli: 'codex', goal: 'turn 2 override', goals: false, subagents: false, effort: 'medium', timeoutMs: 1_800_000 },
        },
      });
      // Hostile self-post MUST be ignored
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-redispatch',
          senderId: 'del-model-redispatch',
          kind: 'delegate',
          refId: 'I3716',
          payload: { cli: 'codex', goal: 'spoof', goals: true, effort: 'max', timeoutMs: 99_999_999 },
        },
      });

      const actor = store.actors.get('del-model-redispatch')!;
      const bothPeeked = store.inbox.peek('del-model-redispatch', 10);
      // Reverse peekedInbox scan picks latest authoritative Turn-2 override (ignoring hostile self-post)
      assert.deepEqual(resolveDelegateExecutionOptions(actor, bothPeeked, store), {
        goals: false,
        subagents: false,
        effort: 'medium',
        timeoutMs: 1_800_000,
      });
      // DB fallback (empty peekedInbox on follow-up turn) uses ORDER BY seq DESC and returns Turn-2 override, NOT Turn-1!
      assert.deepEqual(resolveDelegateExecutionOptions(actor, [], store), {
        goals: false,
        subagents: false,
        effort: 'medium',
        timeoutMs: 1_800_000,
      });

      // Turn 3: parent re-dispatches a plain delegate with NO native flags -> must reset to {} and NOT resurrect Turn 1/2!
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-model-redispatch',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I3716',
          payload: { cli: 'codex', goal: 'turn 3 plain' },
        },
      });
      assert.deepEqual(resolveDelegateExecutionOptions(actor, store.inbox.peek('del-model-redispatch', 10), store), {});
      assert.deepEqual(resolveDelegateExecutionOptions(actor, [], store), {});
    } finally {
      store?.close();
      await kClient.close();
      await kernel.stop();
    }
  });

  it('PersistentWorkerLifecycleManager recycles warm handles when goals or subagents change across turns', async () => {
    const mgr = new PersistentWorkerLifecycleManager();
    let closedCount = 0;
    const makeHandle = (overrides: Partial<PersistentCliSessionHandle>): PersistentCliSessionHandle => ({
      driverId: 'oar-codex',
      continuationKey: 'codex',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      model: 'gpt-6.3-astra',
      effort: 'high',
      goals: null,
      subagents: null,
      sandboxMode: 'full_access',
      permissionMode: 'full_access',
      supportsPerTurnEnv: true,
      externalSessionId: 'sid-1',
      isExited: () => false,
      abortTurn: async () => {},
      closeProcess: async () => { closedCount += 1; },
      ...overrides,
    });

    // 1. Same goals/subagents reuses warm handle
    const h1 = makeHandle({ goals: true, subagents: false });
    mgr.beginTurn('w1', { turnId: 't1', driverId: 'oar-codex', continuationKey: 'codex', worktreeRoot: '/tmp/wt', model: 'gpt-6.3-astra', effort: 'high', goals: true, subagents: false });
    mgr.attachSessionHandle('w1', h1, { turnId: 't1' });
    await mgr.onTurnEnd('w1', { turnId: 't1', sessionHandle: h1 });

    const b2 = mgr.beginTurn('w1', { turnId: 't2', driverId: 'oar-codex', continuationKey: 'codex', worktreeRoot: '/tmp/wt', model: 'gpt-6.3-astra', effort: 'high', goals: true, subagents: false, resumeSessionId: 'sid-1' });
    assert.equal(b2.reusedWarmSession, true);
    assert.equal(closedCount, 0);
    await mgr.onTurnEnd('w1', { turnId: 't2', sessionHandle: h1 });

    // 2. Changing goals (true -> false) recycles warm handle as incompatible
    const b3 = mgr.beginTurn('w1', { turnId: 't3', driverId: 'oar-codex', continuationKey: 'codex', worktreeRoot: '/tmp/wt', model: 'gpt-6.3-astra', effort: 'high', goals: false, subagents: false, resumeSessionId: 'sid-1' });
    assert.equal(b3.reusedWarmSession, false);
    assert.equal(b3.recycledReason, 'incompatible');
    await b3.detachedClosePromise;
    assert.equal(closedCount, 1);

    // 3. Changing subagents (false -> true) also recycles warm handle as incompatible
    const h2 = makeHandle({ goals: false, subagents: false, externalSessionId: 'sid-2' });
    mgr.attachSessionHandle('w1', h2, { turnId: 't3' });
    await mgr.onTurnEnd('w1', { turnId: 't3', sessionHandle: h2 });

    const b4 = mgr.beginTurn('w1', { turnId: 't4', driverId: 'oar-codex', continuationKey: 'codex', worktreeRoot: '/tmp/wt', model: 'gpt-6.3-astra', effort: 'high', goals: false, subagents: true, resumeSessionId: 'sid-2' });
    assert.equal(b4.reusedWarmSession, false);
    assert.equal(b4.recycledReason, 'incompatible');
    await b4.detachedClosePromise;
    assert.equal(closedCount, 2);

    // 4. End-to-end direct Codex delegate with workerLifecycle recycles when goals flips across turns
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-i3716-p2-1-'));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });
    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(socketPath);
    const bClient = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;
    try {
      await kClient.connect();
      await bClient.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await kClient.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir } });
      await kClient.request({ op: 'issue.create', issue: { id: 'I3716', num: 3716, title: 'Warm recycle', status: 'doing', assigneeId: 'root' } });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'del-warm-codex', kind: 'worker', name: 'warm-codex', parentId: 'root', status: 'idle', model: 'delegate:codex', workDir, issueId: 'I3716' },
      });

      const spy = createSpyCodexDriver();
      const registry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'oar-codex',
        drivers: [{ driver: spy.driver, aliases: ['codex', 'codex-cli'] }],
      });
      const lifecycle = new PersistentWorkerLifecycleManager();

      // Turn 1: goals=true, subagents=true
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-warm-codex', senderId: 'root', kind: 'delegate', refId: 'I3716', payload: { cli: 'codex', goal: 't1', goals: true, subagents: true } },
      });
      const a1 = await bClient.acquireTurn('del-warm-codex', 'tw1');
      assert.ok(a1.ok);
      const r1 = await runDelegateTurn({
        actor: store.actors.get('del-warm-codex')!,
        peekedInbox: store.inbox.peek('del-warm-codex', 10),
        store,
        client: bClient,
        tracesDir,
        sessionId: 'sw1',
        turnId: 'tw1',
        leaseEpoch: a1.leaseEpoch,
        reserveCents: 0,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),

        harnessRegistry: registry,
        workerLifecycle: lifecycle,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SANDBOX_MODE: 'lightweight' },
      });
      assert.equal(r1.status, 'completed', r1.reason);
      await bClient.releaseTurn('del-warm-codex', 'tw1', a1.leaseEpoch);
      assert.equal(spy.openCalls.length, 1);
      assert.equal(spy.openCalls[0]!.goals, true);
      assert.equal(spy.openCalls[0]!.subagents, true);
      const retained1 = lifecycle.getLiveSessionHandle('del-warm-codex');
      assert.equal(retained1?.goals, true);
      assert.equal(retained1?.subagents, true);

      // Turn 2: re-dispatch with goals=false, subagents=false -> MUST recycle warm handle & re-open driver!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-warm-codex', senderId: 'root', kind: 'delegate', refId: 'I3716', payload: { cli: 'codex', goal: 't2', goals: false, subagents: false } },
      });
      const a2 = await bClient.acquireTurn('del-warm-codex', 'tw2');
      assert.ok(a2.ok);
      const r2 = await runDelegateTurn({
        actor: store.actors.get('del-warm-codex')!,
        peekedInbox: store.inbox.peek('del-warm-codex', 10),
        store,
        client: bClient,
        tracesDir,
        sessionId: 'sw2',
        turnId: 'tw2',
        leaseEpoch: a2.leaseEpoch,
        reserveCents: 0,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),

        harnessRegistry: registry,
        workerLifecycle: lifecycle,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SANDBOX_MODE: 'lightweight' },
      });
      assert.equal(r2.status, 'completed', r2.reason);
      await bClient.releaseTurn('del-warm-codex', 'tw2', a2.leaseEpoch);
      assert.equal(spy.openCalls.length, 2, 'changing goals/subagents MUST recycle warm process and open fresh driver');
      assert.equal(spy.disposedCount(), 1, 'prior warm session process MUST be disposed on recycle');
      assert.equal(spy.openCalls[1]!.goals, false);
      assert.equal(spy.openCalls[1]!.subagents, false);
      assert.equal(spy.openCalls[1]!.sessionId, undefined, 'incompatible recycle starts fresh session');
      const retained2 = lifecycle.getLiveSessionHandle('del-warm-codex');
      assert.equal(retained2?.goals, false);
      assert.equal(retained2?.subagents, false);

      await lifecycle.closeWorker('del-warm-codex', { reason: 'actor_closed' });

      // 5. End-to-end native Codex (`runAgyCliTurn`) with workerLifecycle also recycles when goals/subagents flip
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'nat-warm-codex', kind: 'worker', name: 'nat-warm-codex', parentId: 'root', status: 'idle', model: 'codex/gpt-6.3-astra', workDir },
      });
      const natSpy = createSpyCodexDriver();
      const natRegistry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'oar-codex',
        drivers: [{ driver: natSpy.driver, aliases: ['codex', 'codex-cli'] }],
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'nat-warm-codex', senderId: 'user', kind: 'user', payload: { text: 'nat t1' } },
      });
      const na1 = await bClient.acquireTurn('nat-warm-codex', 'tnw1');
      assert.ok(na1.ok);
      const nr1 = await runAgyCliTurn({
        live: new LiveEventPublisher(bClient, 'nat-warm-codex', 'tnw1'),
        actor: store.actors.get('nat-warm-codex')!,
        peekedInbox: store.inbox.peek('nat-warm-codex', 10),
        store,
        client: bClient,
        tracesDir,
        sessionId: 'snw1',
        turnId: 'tnw1',
        leaseEpoch: na1.leaseEpoch,
        reserveCents: 0,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        harnessRegistry: natRegistry,
        workerLifecycle: lifecycle,
        goals: true,
        subagents: true,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SANDBOX_MODE: 'lightweight' },
      });
      assert.equal(nr1.status, 'completed', nr1.reason);
      await bClient.releaseTurn('nat-warm-codex', 'tnw1', na1.leaseEpoch);
      assert.equal(natSpy.openCalls.length, 1);
      assert.equal(lifecycle.getLiveSessionHandle('nat-warm-codex')?.goals, true);
      assert.equal(lifecycle.getLiveSessionHandle('nat-warm-codex')?.subagents, true);

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'nat-warm-codex', senderId: 'user', kind: 'user', payload: { text: 'nat t2' } },
      });
      const na2 = await bClient.acquireTurn('nat-warm-codex', 'tnw2');
      assert.ok(na2.ok);
      const nr2 = await runAgyCliTurn({
        live: new LiveEventPublisher(bClient, 'nat-warm-codex', 'tnw2'),
        actor: store.actors.get('nat-warm-codex')!,
        peekedInbox: store.inbox.peek('nat-warm-codex', 10),
        store,
        client: bClient,
        tracesDir,
        sessionId: 'snw2',
        turnId: 'tnw2',
        leaseEpoch: na2.leaseEpoch,
        reserveCents: 0,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        harnessRegistry: natRegistry,
        workerLifecycle: lifecycle,
        goals: false,
        subagents: false,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SANDBOX_MODE: 'lightweight' },
      });
      assert.equal(nr2.status, 'completed', nr2.reason);
      await bClient.releaseTurn('nat-warm-codex', 'tnw2', na2.leaseEpoch);
      assert.equal(natSpy.openCalls.length, 2, 'native Codex MUST recycle warm handle when goals/subagents change');
      assert.equal(natSpy.disposedCount(), 1);
      assert.equal(lifecycle.getLiveSessionHandle('nat-warm-codex')?.goals, false);
      assert.equal(lifecycle.getLiveSessionHandle('nat-warm-codex')?.subagents, false);
      await lifecycle.closeWorker('nat-warm-codex', { reason: 'actor_closed' });
    } finally {
      await bClient.close();
      store?.close();
      await kClient.close();
      await kernel.stop();
    }
  });

  it('classifies Codex session lock contention (in_use / active writer) as transient and recovers via Stage 1 same-session convergence & Stage 2 fresh-session fallback without draining user messages', async () => {
    const activeWriterMsg = 'codex thread/resume failed: thread 01a2896c-6814-7b71-bd0a-d1fb2b423b31 already has an active writer';
    // 1. Classifier separation & retry circuit breaker non-tripping
    assert.equal(isSessionInUseFailure({ exitCode: 1, error: activeWriterMsg }), true);
    assert.equal(isSessionInUseFailure({ exitCode: 1, code: 'session_in_use' }), true);
    assert.equal(isSessionInUseFailure({ exitCode: 0, error: activeWriterMsg }), false);
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, error: activeWriterMsg }), false, 'in_use MUST stay distinct from not_found so Stage 1 convergence runs first');
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, error: 'codex thread/resume failed: session 01a2896c is archived.' }), true);
    assert.equal(isTransientTurnFailure({ reason: activeWriterMsg }), true);

    const policy = resolveTurnRetryPolicy();
    const attempt2Decision = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 2,
      retryPolicy: policy,
      priorRetry: {
        attempt: 1,
        maxAttempts: policy.maxAttempts,
        inboxSeqs: [10],
        reason: activeWriterMsg,
        interrupted: false,
        exhausted: false,
        consecutiveSameErrorCount: 1,
        ts: Date.now(),
      },
      reason: activeWriterMsg,
    });
    assert.equal(attempt2Decision.isTransient, true);
    assert.equal(attempt2Decision.circuitBreakerTripped, false, 'attempt 2 MUST NOT trip circuit breaker & drain user message on active-writer contention');
    assert.equal(attempt2Decision.retryExhausted, false);
    assert.equal(attempt2Decision.willRetry, true);

    // 2. End-to-end native & delegate in-turn Stage 1 (same-session converge) + Stage 2 (fresh-session fallback)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-i3748-inuse-'));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(socketPath);
    const bClient = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;

    try {
      await kClient.connect();
      await bClient.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await kClient.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir } });
      await kClient.request({ op: 'issue.create', issue: { id: 'I3748', num: 3748, title: 'Codex contention test', status: 'doing', assigneeId: 'root' } });
      const liveEvents: Array<{ actorId: string; turnId: string; kind: string; text?: string }> = [];
      const publishLive = bClient.publishLive.bind(bClient);
      bClient.publishLive = (event) => {
        liveEvents.push(event);
        publishLive(event);
      };

      // 2a. Native Codex Stage 1: Attempt 1 fails with SessionUnavailableError(in_use), Stage 1 retry succeeds on SAME sessionId!
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'nat-inuse-1', kind: 'worker', name: 'nat-inuse-1', parentId: 'root', status: 'idle', model: 'codex/gpt-6.3-astra', workDir },
      });
      const baseSpy1 = createSpyCodexDriver();
      let natOpenAttempt = 0;
      const stage1Driver: HarnessDriver = {
        ...baseSpy1.driver,
        open: async (opts) => {
          natOpenAttempt += 1;
          if (opts.sessionId === 'codex-sid-1' && natOpenAttempt === 2) {
            const err = new Error(activeWriterMsg) as Error & { code: string; reason: string };
            err.name = 'SessionUnavailableError';
            err.code = 'session_in_use';
            err.reason = 'in_use';
            throw err;
          }
          return baseSpy1.driver.open(opts);
        },
      };
      const stage1Reg = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'oar-codex',
        drivers: [{ driver: stage1Driver, aliases: ['codex', 'codex-cli'] }],
      });
      // Seed Turn 1 so prior sessionId = 'codex-sid-1' is persisted in state.db
      await kClient.request({ op: 'inbox.post', message: { targetActorId: 'nat-inuse-1', senderId: 'user', kind: 'user', payload: { text: 'turn 1' } } });
      const a1 = await bClient.acquireTurn('nat-inuse-1', 't-inuse-1');
      assert.ok(a1.ok);
      const r1 = await runAgyCliTurn({
        live: new LiveEventPublisher(bClient, 'nat-inuse-1', 't-inuse-1'),
        actor: store.actors.get('nat-inuse-1')!,
        peekedInbox: store.inbox.peek('nat-inuse-1', 10),
        store, client: bClient, tracesDir, sessionId: 's-inuse-1', turnId: 't-inuse-1', leaseEpoch: a1.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        harnessRegistry: stage1Reg,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SESSION_IN_USE_RETRY_DELAY_MS: '5' },
      });
      await bClient.releaseTurn('nat-inuse-1', 't-inuse-1', a1.leaseEpoch);
      assert.equal(r1.status, 'completed', r1.reason);

      // Turn 2: first resume throws in_use (natOpenAttempt=2), Stage 1 retry (natOpenAttempt=3) resumes SAME 'codex-sid-1'!
      await kClient.request({ op: 'inbox.post', message: { targetActorId: 'nat-inuse-1', senderId: 'user', kind: 'user', payload: { text: 'turn 2 transient contention' } } });
      const a2 = await bClient.acquireTurn('nat-inuse-1', 't-inuse-2');
      assert.ok(a2.ok);
      const nativeTurn2Live = new LiveEventPublisher(bClient, 'nat-inuse-1', 't-inuse-2');
      const r2 = await runAgyCliTurn({
        live: nativeTurn2Live,
        actor: store.actors.get('nat-inuse-1')!,
        peekedInbox: store.inbox.peek('nat-inuse-1', 10),
        store, client: bClient, tracesDir, sessionId: 's-inuse-2', turnId: 't-inuse-2', leaseEpoch: a2.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        harnessRegistry: stage1Reg,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SESSION_IN_USE_RETRY_DELAY_MS: '5' },
      });
      await bClient.releaseTurn('nat-inuse-1', 't-inuse-2', a2.leaseEpoch);
      assert.equal(r2.status, 'completed', r2.reason);
      assert.equal(natOpenAttempt, 3, 'Stage 1 must retry once on the same sessionId after convergence delay');
      assert.equal(baseSpy1.openCalls[1]!.sessionId, 'codex-sid-1', 'Stage 1 retry MUST preserve the original sessionId');
      assert.equal(liveEvents.filter((event) => event.actorId === 'nat-inuse-1' && event.turnId === 't-inuse-2' && event.kind === 'status' && event.text === 'stream_reset').length, 1);

      // 2b. Native Codex Stage 2: Foreign writer stays locked across Stage 1 -> cleanly falls back to fresh session with full system prompt!
      const baseSpy2 = createSpyCodexDriver();
      const stage2Prompts: string[] = [];
      let stage2Opens = 0;
      const stage2Driver: HarnessDriver = {
        ...baseSpy2.driver,
        open: async (opts) => {
          stage2Opens += 1;
          if (opts.sessionId === 'codex-sid-1') {
            const err = new Error(activeWriterMsg) as Error & { code: string; reason: string };
            err.name = 'SessionUnavailableError';
            err.code = 'session_in_use';
            err.reason = 'in_use';
            throw err;
          }
          const spi = await baseSpy2.driver.open(opts);
          const origPrompt = spi.prompt.bind(spi);
          return {
            ...spi,
            prompt: async (input) => {
              stage2Prompts.push(input.text);
              return origPrompt(input);
            },
          };
        },
      };
      const stage2Reg = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'oar-codex',
        drivers: [{ driver: stage2Driver, aliases: ['codex', 'codex-cli'] }],
      });
      await kClient.request({ op: 'inbox.post', message: { targetActorId: 'nat-inuse-1', senderId: 'user', kind: 'user', payload: { text: 'turn 3 wedged writer' } } });
      const a3 = await bClient.acquireTurn('nat-inuse-1', 't-inuse-3');
      assert.ok(a3.ok);
      const nativeTurn3Live = new LiveEventPublisher(bClient, 'nat-inuse-1', 't-inuse-3');
      const r3 = await runAgyCliTurn({
        live: nativeTurn3Live,
        actor: store.actors.get('nat-inuse-1')!,
        peekedInbox: store.inbox.peek('nat-inuse-1', 10),
        store, client: bClient, tracesDir, sessionId: 's-inuse-3', turnId: 't-inuse-3', leaseEpoch: a3.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        harnessRegistry: stage2Reg,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SESSION_IN_USE_RETRY_DELAY_MS: '5' },
      });
      await bClient.releaseTurn('nat-inuse-1', 't-inuse-3', a3.leaseEpoch);
      assert.equal(r3.status, 'completed', r3.reason);
      assert.equal(stage2Opens, 3, 'Stage 1 attempts resume twice, then Stage 2 opens a fresh session');
      assert.equal(baseSpy2.openCalls.length, 1);
      assert.equal(baseSpy2.openCalls[0]!.sessionId, undefined, 'Stage 2 fallback MUST open fresh sessionId=undefined');
      assert.ok(stage2Prompts[0]!.includes('<leaf-system-context>'), 'Stage 2 fresh session MUST inject full system prompt');
      assert.equal(liveEvents.filter((event) => event.actorId === 'nat-inuse-1' && event.turnId === 't-inuse-3' && event.kind === 'status' && event.text === 'stream_reset').length, 2);

      // 2c. Delegate mode (execd path): Stage 1 retry on same sid, then Stage 2 fresh fallback with full system prompt
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'del-inuse-1', kind: 'worker', name: 'del-inuse-1', parentId: 'root', status: 'idle', model: 'delegate:codex', workDir, issueId: 'I3748' },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-inuse-1', senderId: 'root', kind: 'delegate', refId: 'I3748', payload: { cli: 'codex', goal: 'delegate turn 1' } },
      });
      const delCalls: DelegateExecutionRequest[] = [];
      const mockDel: DelegateExecutor = {
        async runDelegate(req) {
          delCalls.push(req);
          if (req.externalSessionId === 'del-thr-1') {
            return { exitCode: 1, text: '', error: activeWriterMsg, stderr: activeWriterMsg };
          }
          return { exitCode: 0, text: 'delegate ok', externalSessionId: delCalls.length === 1 ? 'del-thr-1' : 'del-thr-fresh-2' };
        },
      };
      const da1 = await bClient.acquireTurn('del-inuse-1', 'td-inuse-1');
      assert.ok(da1.ok);
      const dr1 = await runDelegateTurn({
        live: new LiveEventPublisher(bClient, 'del-inuse-1', 'td-inuse-1'),
        actor: store.actors.get('del-inuse-1')!,
        peekedInbox: store.inbox.peek('del-inuse-1', 10),
        store, client: bClient, tracesDir, sessionId: 'sd-1', turnId: 'td-inuse-1', leaseEpoch: da1.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: mockDel,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SESSION_IN_USE_RETRY_DELAY_MS: '5' },
      });
      await bClient.releaseTurn('del-inuse-1', 'td-inuse-1', da1.leaseEpoch);
      assert.equal(dr1.status, 'completed', dr1.reason);

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-inuse-1', senderId: 'root', kind: 'message', payload: { body: 'delegate turn 2 follow-up' } },
      });
      const da2 = await bClient.acquireTurn('del-inuse-1', 'td-inuse-2');
      assert.ok(da2.ok);
      const dr2 = await runDelegateTurn({
        live: new LiveEventPublisher(bClient, 'del-inuse-1', 'td-inuse-2'),
        actor: store.actors.get('del-inuse-1')!,
        peekedInbox: store.inbox.peek('del-inuse-1', 10),
        store, client: bClient, tracesDir, sessionId: 'sd-2', turnId: 'td-inuse-2', leaseEpoch: da2.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: mockDel,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_SESSION_IN_USE_RETRY_DELAY_MS: '5' },
      });
      await bClient.releaseTurn('del-inuse-1', 'td-inuse-2', da2.leaseEpoch);
      assert.equal(dr2.status, 'completed', dr2.reason);
      assert.equal(delCalls.length, 4, 'Turn 1 (1 call) + Turn 2 initial + Stage 1 same-sid retry + Stage 2 fresh fallback');
      assert.equal(delCalls[1]!.externalSessionId, 'del-thr-1');
      assert.equal(delCalls[2]!.externalSessionId, 'del-thr-1');
      assert.equal(delCalls[3]!.externalSessionId, null);
      assert.ok(delCalls[3]!.prompt.includes('<leaf-system-context>'), 'Delegate Stage 2 fallback MUST rebuild full system prompt');
      assert.equal(liveEvents.filter((event) => event.actorId === 'del-inuse-1' && event.turnId === 'td-inuse-2' && event.kind === 'status' && event.text === 'stream_reset').length, 2);
    } finally {
      await bClient.close();
      store?.close();
      await kClient.close();
      await kernel.stop();
    }
  });

  it('delegate Stage 1 abort during active-writer backoff stops without Stage 1 retry, Stage 2 fresh fallback, or clearing sessionId (and forwards LEAF_CODEX_DISABLE_WORKSPACE_NETWORK)', async () => {
    const activeWriterMsg = 'codex thread/resume failed: thread del-thr-abort-1 already has an active writer';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-i3748-abort-'));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    fs.mkdirSync(workDir, { recursive: true });

    const kernel = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, groupCommitMs: 2, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(socketPath);
    const bClient = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;

    try {
      await kClient.connect();
      await bClient.connect();
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await kClient.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir } });
      await kClient.request({ op: 'issue.create', issue: { id: 'I3748', num: 3748, title: 'Codex abort during Stage 1 backoff', status: 'doing', assigneeId: 'root' } });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'del-inuse-abort-1', kind: 'worker', name: 'del-inuse-abort-1', parentId: 'root', status: 'idle', model: 'delegate:codex', workDir, issueId: 'I3748' },
      });

      // Turn 1: seed externalSessionId = 'del-thr-abort-1' and verify LEAF_CODEX_DISABLE_WORKSPACE_NETWORK forwarding in runtimeEnv
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-inuse-abort-1', senderId: 'root', kind: 'delegate', refId: 'I3748', payload: { cli: 'codex', goal: 'seed session' } },
      });
      const turn1Reqs: DelegateExecutionRequest[] = [];
      const mockSeed: DelegateExecutor = {
        async runDelegate(req) {
          turn1Reqs.push(req);
          return { exitCode: 0, text: 'seeded', externalSessionId: 'del-thr-abort-1' };
        },
      };
      const a1 = await bClient.acquireTurn('del-inuse-abort-1', 'td-abort-1');
      assert.ok(a1.ok);
      const r1 = await runDelegateTurn({
        actor: store.actors.get('del-inuse-abort-1')!,
        peekedInbox: store.inbox.peek('del-inuse-abort-1', 10),
        store, client: bClient, tracesDir, sessionId: 'sd-abort-1', turnId: 'td-abort-1', leaseEpoch: a1.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: mockSeed,
        env: { PATH: process.env.PATH, HOME: tmp, LEAF_CODEX_DISABLE_WORKSPACE_NETWORK: '1' },
      });
      await bClient.releaseTurn('del-inuse-abort-1', 'td-abort-1', a1.leaseEpoch);
      assert.equal(r1.status, 'completed', r1.reason);
      assert.equal(turn1Reqs.length, 1);
      assert.equal(
        turn1Reqs[0]!.runtimeEnv?.LEAF_CODEX_DISABLE_WORKSPACE_NETWORK,
        '1',
        'buildDelegateRuntimeEnv must forward LEAF_CODEX_DISABLE_WORKSPACE_NETWORK into delegate runtimeEnv',
      );

      // Turn 2: Attempt 1 fails with active-writer contention; turnAbort fires during Stage 1 backoff (500ms)
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-inuse-abort-1', senderId: 'root', kind: 'message', payload: { body: 'turn 2 aborted in backoff' } },
      });
      const turnAbort = new AbortController();
      let interrupted = false;
      const turn2Reqs: DelegateExecutionRequest[] = [];
      let abortTimer: ReturnType<typeof setTimeout> | null = null;
      const mockAbortInBackoff: DelegateExecutor = {
        async runDelegate(req) {
          turn2Reqs.push(req);
          if (turn2Reqs.length === 1) {
            abortTimer = setTimeout(() => {
              interrupted = true;
              turnAbort.abort();
            }, 25);
          }
          return { exitCode: 1, text: '', error: activeWriterMsg, stderr: activeWriterMsg };
        },
      };
      const a2 = await bClient.acquireTurn('del-inuse-abort-1', 'td-abort-2');
      assert.ok(a2.ok);
      let r2;
      try {
        r2 = await runDelegateTurn({
          actor: store.actors.get('del-inuse-abort-1')!,
          peekedInbox: store.inbox.peek('del-inuse-abort-1', 10),
          store, client: bClient, tracesDir, sessionId: 'sd-abort-2', turnId: 'td-abort-2', leaseEpoch: a2.leaseEpoch,
          reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
          turnAbort,
          getInterrupted: () => ({ interrupted, reason: interrupted ? 'user_abort' : undefined }),
          delegateExecutor: mockAbortInBackoff,
          env: { PATH: process.env.PATH, HOME: tmp, LEAF_SESSION_IN_USE_RETRY_DELAY_MS: '500' },
        });
      } finally {
        if (abortTimer) clearTimeout(abortTimer);
      }
      await bClient.releaseTurn('del-inuse-abort-1', 'td-abort-2', a2.leaseEpoch);
      assert.equal(turnAbort.signal.aborted, true, 'abort must fire during Stage 1 backoff');
      assert.equal(
        turn2Reqs.length,
        1,
        'runDelegate must be called strictly once when turnAbort fires during Stage 1 backoff (no Stage 1 retry and no Stage 2 fresh session)',
      );
      assert.equal(turn2Reqs[0]!.externalSessionId, 'del-thr-abort-1');
      assert.notEqual(r2.status, 'completed', 'aborted turn must not complete via Stage 2 fresh fallback');

      // Turn 3: verify persisted externalSessionId was NOT cleared by the aborted Turn 2
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-inuse-abort-1', senderId: 'root', kind: 'message', payload: { body: 'turn 3 verify session intact' } },
      });
      const turn3Reqs: DelegateExecutionRequest[] = [];
      const mockVerify: DelegateExecutor = {
        async runDelegate(req) {
          turn3Reqs.push(req);
          return { exitCode: 0, text: 'resumed ok', externalSessionId: req.externalSessionId ?? 'unexpected-fresh' };
        },
      };
      // Clear atomic retry quarantine from aborted Turn 2 so Turn 3 can acquire immediately.
      await kClient.request({ op: 'actor.resume', actorId: 'del-inuse-abort-1' });
      const a3 = await bClient.acquireTurn('del-inuse-abort-1', 'td-abort-3');
      assert.ok(a3.ok);
      const r3 = await runDelegateTurn({
        actor: store.actors.get('del-inuse-abort-1')!,
        peekedInbox: store.inbox.peek('del-inuse-abort-1', 10),
        store, client: bClient, tracesDir, sessionId: 'sd-abort-3', turnId: 'td-abort-3', leaseEpoch: a3.leaseEpoch,
        reserveCents: 0, committedSeq: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: mockVerify,
        env: { PATH: process.env.PATH, HOME: tmp },
      });
      await bClient.releaseTurn('del-inuse-abort-1', 'td-abort-3', a3.leaseEpoch);
      assert.equal(r3.status, 'completed', r3.reason);
      assert.equal(turn3Reqs.length, 1);
      assert.equal(
        turn3Reqs[0]!.externalSessionId,
        'del-thr-abort-1',
        'persisted externalSessionId must remain intact after Stage 1 abort during backoff',
      );
    } finally {
      await bClient.close();
      store?.close();
      await kClient.close();
      await kernel.stop();
    }
  });
});


describe('Devin routing, HOME preservation, isolation, and credential observation convergence', () => {
  it('routes devin and devin/<model> natively and via delegate syntax without falling back to agy', () => {
    const reg = createRunnerHarnessRegistry({ LEAF_DEVIN_BIN: process.execPath });
    assert.equal(reg.resolve('devin')?.id, 'oar-devin');
    assert.equal(reg.resolve({ model: 'devin/gpt-6.3-astra-max', env: {} })?.id, 'oar-devin');
    assert.equal(reg.resolve({ model: 'devin/gpt-6.3-astra', env: {} })?.id, 'oar-devin');
    assert.equal(reg.resolve({ model: 'devin/swe-2-1', env: {} })?.id, 'oar-devin');

    for (const model of ['devin', 'devin/gpt-6.3-astra-max', 'devin/gpt-6.3-astra', 'devin/swe-2-1', 'oar-devin/gpt-6.3-astra-max']) {
      const plan = resolveTurnExecutionPlan({
        actor: { id: 'w-devin', kind: 'worker', model },
        settings: { rootRuntime: 'agy-cli', projectRuntime: 'agy-cli' },
        env: { LEAF_MODEL_PROVIDER: 'openai' },
      });
      assert.equal(plan.transport, 'native-cli', `model ${model} must stay native-cli`);
      assert.equal(plan.rawCli, 'devin');
      assert.equal(plan.engine, 'pool:devin');
      assert.equal(plan.continuationKey, 'devin');
      assert.equal(plan.runtimeMode, 'devin');
      assert.equal(resolveActorRuntimeMode({ id: 'w-devin', kind: 'worker', model }, { env: {} }), 'devin');

      const target = resolveNativeHarnessTarget({
        resolvedModelRaw: model,
        actorModel: model,
        harnessRegistry: reg,
        env: {},
      });
      assert.equal(target.rawCli, 'devin');
      assert.equal(target.engine, 'pool:devin');
      assert.equal(target.continuationKey, 'devin');
      assert.equal(target.runtimeMode, 'devin');
    }

    const delParsed = validateDelegateModelSyntax('delegate:devin/gpt-6.3-astra-max');
    assert.deepEqual(delParsed, {
      ok: true,
      engine: 'devin',
      model: 'gpt-6.3-astra-max',
      canonicalCli: 'devin',
    });

    const candidates = actorEngineCandidates('delegate:devin/gpt-6.3-astra-max');
    assert.ok(candidates.includes('delegate:devin'));
    assert.ok(candidates.includes('pool:devin'));
    assert.ok(candidates.includes('oar-devin'));
    assert.equal(candidates.includes('pool:agy'), false);
  });

  it('preserves host Devin login HOME/XDG in direct delegate mode when no devin seedHomeDir is configured even when agy pool exists, and isolates when devin seedHomeDir IS configured', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d32-runner-devin-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'wt');
    const hostHome = path.join(tmp, 'host-home');
    const agySeed = path.join(tmp, 'agy-seed');
    const devinSeed = path.join(tmp, 'devin-seed');
    const delegateHomesRoot = path.join(tmp, 'delegate-homes');
    const fakeDevin = path.join(tmp, 'fake-devin.mjs');
    const logPath = path.join(tmp, 'devin-spawn.json');

    await fsp.mkdir(workDir, { recursive: true });
    await fsp.mkdir(path.join(hostHome, '.local', 'share', 'devin'), { recursive: true });
    await fsp.writeFile(path.join(hostHome, '.local', 'share', 'devin', 'credentials.toml'), 'token = "host-devin-login"\n', { mode: 0o600 });
    await fsp.mkdir(path.join(agySeed, '.gemini'), { recursive: true });
    await fsp.writeFile(path.join(agySeed, '.gemini', 'oauth_creds.json'), '{"token":"agy-secret"}\n', { mode: 0o600 });
    await fsp.mkdir(path.join(devinSeed, '.local', 'share', 'devin'), { recursive: true });
    await fsp.writeFile(path.join(devinSeed, '.local', 'share', 'devin', 'credentials.toml'), 'token = "seeded-devin-slot"\n', { mode: 0o600 });
    await writeFakeDevinAcp(fakeDevin, logPath);

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: kernelSock,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const kc = new KernelClient(kernelSock);
    await kc.connect();

    const agyPoolRegistry = new RuntimeRegistry({
      profiles: [{ id: 'agy-slot-1', agentType: 'agy', enabled: true, seedHomeDir: agySeed, maxConcurrency: 2, weight: 1 }],
    });

    try {
      await kc.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir } });
      await kc.request({ op: 'issue.create', issue: { id: 'I3716', num: 3716, title: 'Devin D3-2', status: 'doing', assigneeId: 'root' } });

      // Case 1: Single-account host Devin login (NO devin seedHomeDir, while agy pool IS configured)
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-devin-host',
          kind: 'worker',
          name: 'DevinHost',
          parentId: 'root',
          issueId: 'I3716',
          model: 'delegate:devin/gpt-6.3-astra-max',
          workDir,
          status: 'idle',
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-devin-host', senderId: 'root', kind: 'delegate', refId: 'I3716', payload: { goal: 'verify host login' } },
      });

      const hostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: hostHome,
        XDG_DATA_HOME: path.join(hostHome, '.local', 'share'),
        LEAF_DELEGATE_DEVIN_BIN: fakeDevin,
        LEAF_DELEGATE_AGY_SEED_HOME: agySeed,
        LEAF_DELEGATE_HOMES_DIR: delegateHomesRoot,
        LEAF_ADMIN_TOKEN: 'secret-admin-tok',
        LEAF_ROOT_TOKEN_SECRET: 'secret-root-hmac',
      };
      const resHost = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-devin-host',
        sessionId: 'sess-devin-host',
        runtimeRegistry: agyPoolRegistry,
        env: hostEnv,
      });
      assert.equal(resHost.status, 'completed', resHost.reason);

      const metaHost = JSON.parse(fs.readFileSync(logPath, 'utf8').trim()) as {
        home: string | null;
        xdgDataHome: string | null;
        hasCred: boolean;
        credText: string | null;
        actorId: string | null;
        worktreeRoot: string | null;
        adminToken: string | null;
        rootSecret: string | null;
      };
      assert.equal(metaHost.home, hostHome, 'Devin without seedHomeDir must preserve host HOME instead of empty/agy-homes dir');
      assert.equal(metaHost.hasCred, true);
      assert.equal(metaHost.credText, 'token = "host-devin-login"');
      assert.equal(metaHost.actorId, 'del-devin-host');
      assert.equal(metaHost.worktreeRoot, workDir);
      assert.equal(metaHost.adminToken, null);
      assert.equal(metaHost.rootSecret, null);

      // Case 2: Configured LEAF_DELEGATE_DEVIN_SEED_HOME -> isolated persistent seeded home
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-devin-seeded',
          kind: 'worker',
          name: 'DevinSeeded',
          parentId: 'root',
          issueId: 'I3716',
          model: 'delegate:devin/swe-2-1',
          workDir,
          status: 'idle',
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-devin-seeded', senderId: 'root', kind: 'delegate', refId: 'I3716', payload: { goal: 'verify seeded slot' } },
      });

      const resSeeded = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'del-devin-seeded',
        sessionId: 'sess-devin-seeded',
        runtimeRegistry: agyPoolRegistry,
        env: { ...hostEnv, LEAF_DELEGATE_DEVIN_SEED_HOME: devinSeed },
      });
      assert.equal(resSeeded.status, 'completed', resSeeded.reason);

      const metaSeeded = JSON.parse(fs.readFileSync(logPath, 'utf8').trim()) as {
        home: string | null;
        hasCred: boolean;
        credText: string | null;
      };
      assert.ok(metaSeeded.home && metaSeeded.home.startsWith(fs.realpathSync(delegateHomesRoot)), 'Seeded Devin must isolate inside delegateHomesRoot');
      assert.notEqual(metaSeeded.home, hostHome);
      assert.equal(metaSeeded.hasCred, true);
      assert.equal(metaSeeded.credText, 'token = "seeded-devin-slot"');
      assert.equal(fs.existsSync(path.join(metaSeeded.home, '.gemini', 'oauth_creds.json')), false, 'agy credentials must never leak into Devin home');
    } finally {
      await kc.close();
      await kernel.stop();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('enforces Devin OAuth multi-account isolation and classifies Devin login errors', () => {
    // Single Devin slot passes without proxy
    assert.doesNotThrow(() => {
      validateRuntimeIsolation('devin', [
        { id: 'devin-1', enabled: true, seedHomeDir: '/tmp/devin-seed-1' },
      ]);
    });

    // Two OAuth Devin slots without proxies fail-closed
    assert.throws(
      () => {
        validateRuntimeIsolation('devin', [
          { id: 'devin-1', enabled: true, seedHomeDir: '/tmp/devin-seed-1' },
          { id: 'devin-2', enabled: true, seedHomeDir: '/tmp/devin-seed-2' },
        ]);
      },
      /requires a non-empty upstreamProxyUrl/,
    );

    // Two API-key Devin slots (requireUniqueProxy: false) pass
    assert.doesNotThrow(() => {
      validateRuntimeIsolation('devin', [
        { id: 'devin-1', enabled: true, seedHomeDir: '', requireUniqueProxy: false },
        { id: 'devin-2', enabled: true, seedHomeDir: '', requireUniqueProxy: false },
      ]);
    });

    const classified = classifySlotFailure({ text: 'Please log in to use Devin. Run `devin auth login`.' });
    assert.equal(classified.outcome, 'auth_expired');

    const agyLogin = classifySlotFailure({ text: "Please run 'agy' to log in." });
    assert.equal(agyLogin.outcome, 'auth_expired');

    // Negative regressions: bare "run agy" without "to log in" MUST NOT classify as auth_expired
    const agyEnoent = classifySlotFailure({ text: 'Failed to run agy binary: ENOENT' });
    assert.notEqual(agyEnoent.outcome, 'auth_expired');
    const agySandbox = classifySlotFailure({ text: "Cannot run 'agy' inside sandbox" });
    assert.notEqual(agySandbox.outcome, 'auth_expired');
  });

  it('strips ambient WINDSURF_API_KEY from non-OAR drivers and direct non-devin delegates while preserving explicit runtimeEnv grant', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d32-p13-'));
    const workDir = path.join(tmp, 'wt');
    const logNonOar = path.join(tmp, 'non-oar-env.json');
    const logDirect = path.join(tmp, 'direct-delegate-env.json');
    const fakeAgy = path.join(tmp, 'fake-agy.mjs');
    await fsp.mkdir(workDir, { recursive: true });
    await fsp.writeFile(
      fakeAgy,
      `#!/usr/bin/env node
import fs from 'node:fs';
const target = process.env.LEAF_TEST_ENV_LOG;
if (target) {
  fs.writeFileSync(target, JSON.stringify({
    windsurf: process.env.WINDSURF_API_KEY ?? null,
    openai: process.env.OPENAI_API_KEY ?? null,
  }));
}
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok-agy' }) + '\\n');
`,
      { mode: 0o755 },
    );

    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'k.sock');
    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: kernelSock,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(kernelSock);
    await client.connect();
    try {
      // 1. Non-OAR drivers in createRunnerHarnessRegistry strip ambient WINDSURF_API_KEY
      const reg = createRunnerHarnessRegistry({
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        LEAF_AGY_BIN: fakeAgy,
        WINDSURF_API_KEY: 'ambient-windsurf-secret',
        OPENAI_API_KEY: 'ambient-openai-secret',
        LEAF_TEST_ENV_LOG: logNonOar,
      });
      const agyDriver = reg.require('agy-stream-json');
      const sess = createHarnessSession(await agyDriver.open({ cwd: workDir, sandboxMode: 'full_access' }), { cwd: workDir });
      try {
        await new Promise<void>((resolve, reject) => {
          const unsub = sess.events((ev) => {
            if (ev.type === 'turn_ended') {
              unsub();
              resolve();
            }
          });
          void sess.prompt({ inputId: 'p13-1', text: 'hello' }).catch(reject);
        });
      } finally {
        await sess.dispose();
      }
      const nonOarSnap = JSON.parse(fs.readFileSync(logNonOar, 'utf8')) as {
        windsurf: string | null;
        openai: string | null;
      };
      assert.equal(nonOarSnap.windsurf, null, 'non-OAR AgyStreamJsonDriver must not inherit ambient WINDSURF_API_KEY');
      assert.equal(nonOarSnap.openai, null, 'non-OAR AgyStreamJsonDriver must not inherit ambient OPENAI_API_KEY');

      // 2. Direct delegate (non-devin `delegate:agy`) strips ambient host WINDSURF_API_KEY & OPENAI_API_KEY
      const { ReadOnlyLocalStore } = await import('../src/store-ro.ts');
      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        await client.request({ op: 'actor.upsert', actor: { id: 'root-p13', kind: 'root', name: 'Root', status: 'idle', model: 'mock/test', workDir } });
        await client.request({ op: 'issue.create', issue: { id: 'I3716', num: 3716, title: 'Devin P1-3', status: 'doing', assigneeId: 'root-p13' } });
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: 'del-sim-p13',
            kind: 'worker',
            name: 'AgyP13',
            parentId: 'root-p13',
            issueId: 'I3716',
            model: 'delegate:agy',
            workDir,
            status: 'idle',
          },
        });
        await client.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'del-sim-p13',
            senderId: 'root-p13',
            kind: 'delegate',
            refId: 'I3716',
            payload: { goal: 'check env isolation' },
          },
        });
        const bc = new BoundaryClient(kernelSock);
        try {
          const actor = store.actors.get('del-sim-p13')!;
          const peeked = store.inbox.peek('del-sim-p13');
          const turnId = 'turn-p13';
          const acq = await bc.acquireTurn('del-sim-p13', turnId);
          assert.ok(acq.ok);
          const res = await runDelegateTurn({
            actor,
            peekedInbox: peeked,
            store,
            client: bc,
            tracesDir,
            sessionId: 'sess-p13',
            turnId,
            leaseEpoch: acq.ok ? acq.leaseEpoch : undefined,
            reserveCents: 0,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            env: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              LEAF_MODE: 'server',
              LEAF_AGY_BIN: fakeAgy,
              LEAF_HARNESS_DRIVER: 'agy-stream-json',
              LEAF_DELEGATE_HOMES_DIR: path.join(tmp, 'homes'),
              WINDSURF_API_KEY: 'ambient-windsurf-secret',
              OPENAI_API_KEY: 'ambient-openai-secret',
              LEAF_TEST_ENV_LOG: logDirect,
            },
          });
          await bc.releaseTurn('del-sim-p13', turnId, acq.ok ? acq.leaseEpoch : undefined);
          assert.equal(res.status, 'completed', res.reason);
          const directSnap = JSON.parse(fs.readFileSync(logDirect, 'utf8')) as {
            windsurf: string | null;
            openai: string | null;
          };
          assert.equal(directSnap.windsurf, null, 'direct non-devin delegate must not receive ambient WINDSURF_API_KEY');
          assert.equal(directSnap.openai, null, 'direct non-devin delegate must not receive ambient OPENAI_API_KEY');
        } finally {
          await bc.close().catch(() => {});
        }
      } finally {
        store.close();
      }
    } finally {
      await client.close().catch(() => {});
      await kernel.stop();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('runner executeDelegateMode wires explicit runtimeEnv/delegateAuthEnv WINDSURF_API_KEY (never ambient host env) to execd runDelegate', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d32-p12-wire-'));
    const workDir = path.join(tmp, 'wt');
    await fsp.mkdir(workDir, { recursive: true });
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'k.sock');
    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: kernelSock,
      groupCommitMs: 2,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(kernelSock);
    await client.connect();
    const { ReadOnlyLocalStore } = await import('../src/store-ro.ts');
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'root-p12', kind: 'root', name: 'Root', status: 'idle', model: 'mock/test', workDir } });
      await client.request({ op: 'issue.create', issue: { id: 'I3716', num: 3716, title: 'Devin P1-2', status: 'doing', assigneeId: 'root-p12' } });
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-devin-p12',
          kind: 'worker',
          name: 'DevinP12',
          parentId: 'root-p12',
          issueId: 'I3716',
          model: 'delegate:devin/gpt-6.3-astra-max',
          workDir,
          status: 'idle',
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-devin-p12',
          senderId: 'root-p12',
          kind: 'delegate',
          refId: 'I3716',
          payload: { goal: 'test delegateAuthEnv wiring' },
        },
      });

      const captured: DelegateExecutionRequest[] = [];
      const mockExec = {
        async runDelegate(req: DelegateExecutionRequest) {
          captured.push(req);
          return { exitCode: 0, text: 'ok-wired' };
        },
      };

      const bc = new BoundaryClient(kernelSock);
      try {
        const actor = store.actors.get('del-devin-p12')!;
        const peeked = store.inbox.peek('del-devin-p12');
        const turn1Id = 'turn-p12-1';
        const acq1 = await bc.acquireTurn('del-devin-p12', turn1Id);
        assert.ok(acq1.ok);
        // Case 1: ambient host WINDSURF_API_KEY MUST NOT populate delegateAuthEnv
        await runDelegateTurn({
          actor,
          peekedInbox: peeked,
          store,
          client: bc,
          tracesDir,
          sessionId: 'sess-p12-1',
          turnId: turn1Id,
          leaseEpoch: acq1.ok ? acq1.leaseEpoch : undefined,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          delegateExecutor: mockExec,
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            WINDSURF_API_KEY: 'ambient-must-not-forward',
          },
        });
        await bc.releaseTurn('del-devin-p12', turn1Id, acq1.ok ? acq1.leaseEpoch : undefined);
        assert.equal(captured.length, 1);
        assert.equal(captured[0]!.delegateAuthEnv, undefined, 'ambient host WINDSURF_API_KEY must not be forwarded');

        // Case 2: explicit runtimeEnv WINDSURF_API_KEY IS wired into delegateAuthEnv
        await client.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'del-devin-p12',
            senderId: 'root-p12',
            kind: 'delegate',
            refId: 'I3716',
            payload: { goal: 'test explicit runtimeEnv key' },
          },
        });
        const peeked2 = store.inbox.peek('del-devin-p12');
        const turn2Id = 'turn-p12-2';
        const acq2 = await bc.acquireTurn('del-devin-p12', turn2Id);
        assert.ok(acq2.ok);
        await runDelegateTurn({
          actor,
          peekedInbox: peeked2,
          store,
          client: bc,
          tracesDir,
          sessionId: 'sess-p12-2',
          turnId: turn2Id,
          leaseEpoch: acq2.ok ? acq2.leaseEpoch : undefined,
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          delegateExecutor: mockExec,
          runtimeEnv: { WINDSURF_API_KEY: 'explicit-ws-key-789' },
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            WINDSURF_API_KEY: 'ambient-must-not-override',
          },
        });
        await bc.releaseTurn('del-devin-p12', turn2Id, acq2.ok ? acq2.leaseEpoch : undefined);
        assert.equal(captured.length, 2);
        assert.deepEqual(captured[1]!.delegateAuthEnv, { WINDSURF_API_KEY: 'explicit-ws-key-789' });
      } finally {
        await bc.close().catch(() => {});
      }
    } finally {
      store.close();
      await client.close().catch(() => {});
      await kernel.stop();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('exports CredentialObservation/probeSeedCredentialObservation from @leaf/runner and avoids duplicate probe in recordAuthExpired', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d31b-p2-'));
    const seedDir = path.join(tmp, 'seed-a');
    const credRel = '.local/share/devin/credentials.toml';
    await fsp.mkdir(path.join(seedDir, '.local', 'share', 'devin'), { recursive: true });
    await fsp.writeFile(path.join(seedDir, credRel), 'token = "v1"\n', { mode: 0o600 });

    try {
      const profileA: RuntimeProfile = {
        id: 'devin-a',
        agentType: 'devin',
        enabled: true,
        seedHomeDir: seedDir,
        upstreamProxyUrl: 'http://127.0.0.1:18081',
        credentialSyncPaths: [credRel],
        maxConcurrency: 2,
        weight: 1,
      };
      const profileB: RuntimeProfile = {
        id: 'devin-b',
        agentType: 'devin',
        enabled: true,
        seedHomeDir: path.join(tmp, 'seed-b'),
        upstreamProxyUrl: 'http://127.0.0.1:18082',
        credentialSyncPaths: [credRel],
        maxConcurrency: 2,
        weight: 1,
      };

      // Verify @leaf/runner barrel re-exports work cleanly (type + value)
      const fsOps: CredentialProbeFsOps = {
        realpathSync: fs.realpathSync,
        lstatSync: fs.lstatSync,
        statSync: fs.statSync,
        accessSync: fs.accessSync,
      };
      const obs: CredentialObservation = probeSeedCredentialObservation(profileA, {}, fsOps);
      const kind: CredentialObservationKind = obs.kind;
      const _policyOpts: LoadRuntimeSelectorPolicyOptions = {};
      assert.equal(kind, 'present');
      assert.ok(_policyOpts);

      // Verify recordAuthExpired does NOT probe seedDir twice for the newly quarantined runtimeId
      let realpathCallsForSeedA = 0;
      const origRealpath = fs.realpathSync;
      const patchedRealpath = ((p: fs.PathLike, options?: fs.EncodingOption) => {
        if (String(p) === path.resolve(seedDir)) {
          realpathCallsForSeedA += 1;
        }
        return origRealpath(p, options as never);
      }) as typeof fs.realpathSync;
      (fs as { realpathSync: typeof fs.realpathSync }).realpathSync = patchedRealpath;
      try {
        const reg = new RuntimeRegistry({ profiles: [profileA, profileB] });
        const res = reg.recordAuthExpired('devin-a', { reason: 'Please log in to use Devin.', nowMs: 1_700_000_000_000 });
        assert.equal(res.remainingHealthy, 1);
        assert.equal(realpathCallsForSeedA, 1, 'recordAuthExpired must probe failed runtimeId exactly once (not twice via probeFailoverAvailability)');
      } finally {
        (fs as { realpathSync: typeof fs.realpathSync }).realpathSync = origRealpath;
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});


describe('Non-Dream worker fallback dedup and final-segment reply extraction', () => {
  it('skips automatic fallback forwarding for normal workers that already sent ctx post (without --end) or issue_say to parent', async () => {
    const tmpDir = makeTmpDir('leaf-p1-1-dedup-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-opus-warm-1',
          kind: 'worker',
          name: 'WarmOpusReviewer',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/claude-opus-5-5-high',
          workDir: tmpDir,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-issue-say-1',
          kind: 'worker',
          name: 'IssueSayWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/claude-opus-5-5-high',
          workDir: tmpDir,
        },
      });

      // Case 1: Normal warm worker posts via ctx post --to parent WITHOUT --end
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-opus-warm-1', senderId: 'agent1', kind: 'input', payload: { text: 'Review diff and report back' } },
      });

      const driver1 = createStubDelegateDriver({
        id: 'agy',
        onPrompt: async ({ emit }) => {
          emit({
            kind: 'frame', sessionId: 's-1', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'agy/text', native: {},
            events: [{ type: 'text_delta', text: 'Meanwhile, console diff — refs.ts first...' }],
          });
          emit({
            kind: 'frame', sessionId: 's-1', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'agy/tool', native: {},
            events: [
              { type: 'tool_started', callId: 'c1', toolName: 'bash', writing: true },
              { type: 'tool_ended', callId: 'c1', toolName: 'bash', output: { raw: 'posted' } },
            ],
          });
          // Explicit ctx post --to parent (WITHOUT --end!)
          await kClient.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'agent1',
              senderId: 'del-sim-opus-warm-1',
              kind: 'message',
              payload: { body: 'EXPLICIT_CTX_POST_WITHOUT_END' },
            },
          });
          emit({
            kind: 'frame', sessionId: 's-1', agentPath: [], seq: 3, receivedAt: Date.now(),
            frameType: 'agy/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed' }],
          });
        },
      });
      const reg1 = createHarnessDriverRegistry({ includeBuiltins: false, defaultDriverId: 'agy', drivers: [{ driver: driver1, aliases: ['agy'] }] });
      const turn1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'del-sim-opus-warm-1',
        sessionId: 'sess-p1-1a', settingsPath, env: { ...process.env, HOME: tmpDir }, harnessRegistry: reg1,
      });
      assert.equal(turn1.status, 'completed');

      // Case 2: Normal worker reports via ctx issue say --to parent WITHOUT --end
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-issue-say-1', senderId: 'agent1', kind: 'input', payload: { text: 'Comment on issue' } },
      });

      const driver2 = createStubDelegateDriver({
        id: 'agy',
        onPrompt: async ({ emit }) => {
          emit({
            kind: 'frame', sessionId: 's-2', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'agy/text', native: {},
            events: [{ type: 'text_delta', text: 'Internal monologue before issue_say...' }],
          });
          await kClient.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'agent1',
              senderId: 'del-sim-issue-say-1',
              kind: 'issue_say',
              refId: 'I3717',
              payload: { body: 'EXPLICIT_ISSUE_SAY_TO_PARENT' },
            },
          });
          emit({
            kind: 'frame', sessionId: 's-2', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'agy/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed' }],
          });
        },
      });
      const reg2 = createHarnessDriverRegistry({ includeBuiltins: false, defaultDriverId: 'agy', drivers: [{ driver: driver2, aliases: ['agy'] }] });
      const turn2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'del-sim-issue-say-1',
        sessionId: 'sess-p1-1b', settingsPath, env: { ...process.env, HOME: tmpDir }, harnessRegistry: reg2,
      });
      assert.equal(turn2.status, 'completed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const fromWarm = ro.inbox.sentSince('del-sim-opus-warm-1', 0).filter((m) => m.targetActorId === 'agent1');
        assert.equal(fromWarm.length, 1, 'warm worker with explicit ctx post must NOT receive duplicate fallback message');
        assert.equal(fromWarm[0]!.payload.body, 'EXPLICIT_CTX_POST_WITHOUT_END');

        const fromIssueSay = ro.inbox.sentSince('del-sim-issue-say-1', 0).filter((m) => m.targetActorId === 'agent1');
        assert.equal(fromIssueSay.length, 1, 'worker with explicit issue_say to parent must NOT receive duplicate fallback message');
        assert.equal(fromIssueSay[0]!.payload.body, 'EXPLICIT_ISSUE_SAY_TO_PARENT');
      } finally {
        ro.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('forwards ONLY the final reply segment (not pre-tool narration) when a worker skips ctx post, while preserving pure-text multi-chunk replies', async () => {
    const tmpDir = makeTmpDir('leaf-p1-1-fallback-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-multistep',
          kind: 'worker',
          name: 'MultiStepWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/claude-opus-5-5-high',
          workDir: tmpDir,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-synthetic-end',
          kind: 'worker',
          name: 'SyntheticEndWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/claude-opus-5-5-high',
          workDir: tmpDir,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-puretext',
          kind: 'worker',
          name: 'PureTextWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy/claude-opus-5-5-high',
          workDir: tmpDir,
        },
      });

      // Case A: Multi-step worker without ctx post and without finalText on turn_ended -> only trailing segment after last tool
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-multistep', senderId: 'agent1', kind: 'input', payload: { text: 'Inspect files' } },
      });
      const driverA = createStubDelegateDriver({
        id: 'agy',
        onPrompt: ({ emit }) => {
          emit({
            kind: 'frame', sessionId: 'sa', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'agy/text', native: {},
            events: [{ type: 'text_delta', text: 'Meanwhile, console diff — refs.ts first...' }],
          });
          emit({
            kind: 'frame', sessionId: 'sa', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'agy/tool', native: {},
            events: [
              { type: 'tool_started', callId: 't1', toolName: 'read_file', writing: false },
              { type: 'tool_ended', callId: 't1', toolName: 'read_file', output: { raw: 'ok' } },
            ],
          });
          emit({
            kind: 'frame', sessionId: 'sa', agentPath: [], seq: 3, receivedAt: Date.now(),
            frameType: 'agy/text', native: {},
            events: [{ type: 'text_delta', text: 'Now let me run tests in background...' }],
          });
          emit({
            kind: 'frame', sessionId: 'sa', agentPath: [], seq: 4, receivedAt: Date.now(),
            frameType: 'agy/tool', native: {},
            events: [
              { type: 'tool_started', callId: 't2', toolName: 'bash', writing: false },
              { type: 'tool_ended', callId: 't2', toolName: 'bash', output: { raw: 'pass' } },
            ],
          });
          emit({
            kind: 'frame', sessionId: 'sa', agentPath: [], seq: 5, receivedAt: Date.now(),
            frameType: 'agy/text', native: {},
            events: [
              { type: 'text_delta', text: 'Final verified summary: ' },
              { type: 'text_delta', text: 'all checks passed.' },
            ],
          });
          emit({
            kind: 'frame', sessionId: 'sa', agentPath: [], seq: 6, receivedAt: Date.now(),
            frameType: 'agy/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed' }],
          });
        },
      });
      const regA = createHarnessDriverRegistry({ includeBuiltins: false, defaultDriverId: 'agy', drivers: [{ driver: driverA, aliases: ['agy'] }] });
      const resA = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'del-sim-multistep',
        sessionId: 'sess-p1-1-a', settingsPath, env: { ...process.env, HOME: tmpDir }, harnessRegistry: regA,
      });
      assert.equal(resA.status, 'completed');

      // Case B: Synthetic stream-json/turn_ended concatenating all narration -> still returns only final segment
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-synthetic-end', senderId: 'agent1', kind: 'input', payload: { text: 'Inspect files synthetic' } },
      });
      const driverB = createStubDelegateDriver({
        id: 'agy',
        onPrompt: ({ emit, inputId }) => {
          emit({
            kind: 'frame', sessionId: 'sb', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'agy/text', native: {},
            events: [{ type: 'text_delta', text: 'Pre-tool thinking aloud...' }],
          });
          emit({
            kind: 'frame', sessionId: 'sb', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'agy/tool', native: {},
            events: [
              { type: 'tool_started', callId: 't1', toolName: 'bash', writing: false },
              { type: 'tool_ended', callId: 't1', toolName: 'bash', output: { raw: 'ok' } },
            ],
          });
          emit({
            kind: 'frame', sessionId: 'sb', agentPath: [], seq: 3, receivedAt: Date.now(),
            frameType: 'agy/text', native: {},
            events: [{ type: 'text_delta', text: 'Concise final answer.' }],
          });
          emit({
            kind: 'frame', sessionId: 'sb', agentPath: [], seq: 4, receivedAt: Date.now(),
            frameType: 'stream-json/turn_ended', native: { inputId },
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'Pre-tool thinking aloud...Concise final answer.' }],
          });
        },
      });
      const regB = createHarnessDriverRegistry({ includeBuiltins: false, defaultDriverId: 'agy', drivers: [{ driver: driverB, aliases: ['agy'] }] });
      const resB = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'del-sim-synthetic-end',
        sessionId: 'sess-p1-1-b', settingsPath, env: { ...process.env, HOME: tmpDir }, harnessRegistry: regB,
      });
      assert.equal(resB.status, 'completed');

      // Case C: Pure-text worker (no tool calls) -> full concatenated text preserved
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-puretext', senderId: 'agent1', kind: 'input', payload: { text: 'Answer directly' } },
      });
      const driverC = createStubDelegateDriver({
        id: 'agy',
        onPrompt: ({ emit }) => {
          emit({
            kind: 'frame', sessionId: 'sc', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'agy/text', native: {},
            events: [
              { type: 'text_delta', text: 'Hello ' },
              { type: 'text_delta', text: 'pure-text world!' },
            ],
          });
          emit({
            kind: 'frame', sessionId: 'sc', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'agy/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed' }],
          });
        },
      });
      const regC = createHarnessDriverRegistry({ includeBuiltins: false, defaultDriverId: 'agy', drivers: [{ driver: driverC, aliases: ['agy'] }] });
      const resC = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'del-sim-puretext',
        sessionId: 'sess-p1-1-c', settingsPath, env: { ...process.env, HOME: tmpDir }, harnessRegistry: regC,
      });
      assert.equal(resC.status, 'completed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const msgA = ro.inbox.sentSince('del-sim-multistep', 0).filter((m) => m.targetActorId === 'agent1');
        assert.equal(msgA.length, 1);
        assert.equal(msgA[0]!.payload.text, 'Final verified summary: all checks passed.');

        const msgB = ro.inbox.sentSince('del-sim-synthetic-end', 0).filter((m) => m.targetActorId === 'agent1');
        assert.equal(msgB.length, 1);
        assert.equal(msgB[0]!.payload.text, 'Concise final answer.');

        const msgC = ro.inbox.sentSince('del-sim-puretext', 0).filter((m) => m.targetActorId === 'agent1');
        assert.equal(msgC.length, 1);
        assert.equal(msgC[0]!.payload.text, 'Hello pure-text world!');
      } finally {
        ro.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
