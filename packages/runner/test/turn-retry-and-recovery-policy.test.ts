import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cmdPs } from '../../cli/src/ctx/commands/work.ts';
import {
  HarnessDriverRegistry,
  type HarnessDriver,
  type HarnessSessionSpi,
  type RawRecord,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, startKernel } from '../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/index.ts';
import { runReleaseHandshake } from '../../../scripts/release-handshake.ts';
import {
  checkCoordinatorRoutingParity,
  runVerifyDevRelease,
} from '../../../scripts/verify-dev-release.ts';
import { computeCtxBundleSourceFingerprint } from '../../../scripts/build-dist.mjs';
import { LiveEventPublisher } from '../src/boundary-client.ts';
import {
  runAgyCliTurn,
  runDelegateTurn,
  type AgyCliExecRequest,
  type DelegateExecutionRequest,
} from '../src/harness-turn-runner.ts';
import {
  BoundaryClient,
  DEFAULT_MAX_CONSECUTIVE_SAME_ERROR_ATTEMPTS,
  evaluateTurnRetryCircuitBreaker,
  isHardStopFatalReason,
  isNonRetryableInterruptReason,
  isRetryableNon429Failure,
  isTransientTurnFailure,
  normalizeTurnErrorSignature,
  ProviderHttpError,
  ReadOnlyLocalStore,
  resolveTurnRetryPolicy,
  runTurnLoop,
  type AgyCliProcessExecutor,
  type ModelProvider,
} from '../src/index.ts';
import { classifyReleaseTurnOutcome, HANDSHAKE_SYSTEM_PROMPT } from '../src/release-turn-outcome.ts';
import { DefaultFirstEnabledPolicy, RuntimeRegistry, type RuntimeProfile } from '../src/runtime-registry.ts';
import type { InboxRecord } from '../src/store-ro.ts';
import {
  evaluateZeroDeliveryGuard,
  inspectZeroDeliveryToolErrors,
  partitionSeqsByRetryDecision,
  shellTimeoutRecoveryReason,
} from '../src/turn-retry-policy.ts';
import { computeTurnRetryAndDrainDisposition } from '../src/turn-settlement-core.ts';
import { sleep } from './helpers/async.ts';
import { makeStubDriver, makeStubSpi as makeStubSpiBase } from './helpers/drivers.ts';
import { makeInbox } from './helpers/records.ts';
import { makeTmpDir as makeBaseTmpDir, makeTmpDir } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function makeStubSpi(opts: Parameters<typeof makeStubSpiBase>[0]): HarnessSessionSpi {
  return makeStubSpiBase(opts).spi;
}

describe('Fail-closed outcome classifier, 60s zero-tool handshake, and transient preflight', () => {
  it('classifyReleaseTurnOutcome is strictly fail-closed across all 4 classes', () => {
    assert.deepEqual(classifyReleaseTurnOutcome({ status: 'completed', exitCode: 0 }), {
      outcomeClass: 'ok',
      failureKind: null,
    });

    // Strict upstream allowlist
    assert.equal(classifyReleaseTurnOutcome({ status: 'failed', httpStatus: 429, reason: 'HTTP 429 Too Many Requests' }).outcomeClass, 'upstream_fault');
    assert.equal(classifyReleaseTurnOutcome({ status: 'failed', httpStatus: 503, reason: 'HTTP 503 Service Unavailable' }).outcomeClass, 'upstream_fault');
    assert.equal(classifyReleaseTurnOutcome({ status: 'failed', httpStatus: 529, reason: 'HTTP 529 Overloaded' }).outcomeClass, 'upstream_fault');
    assert.equal(classifyReleaseTurnOutcome({ status: 'failed', accountFatal: true, reason: 'account_fatal:403' }).outcomeClass, 'upstream_fault');
    assert.equal(classifyReleaseTurnOutcome({ status: 'failed', failureKind: 'quota', reason: 'quota exceeded' }).outcomeClass, 'upstream_fault');
    assert.equal(classifyReleaseTurnOutcome({ status: 'failed', failureKind: 'billing', httpStatus: 402 }).outcomeClass, 'upstream_fault');
    assert.equal(
      classifyReleaseTurnOutcome({ status: 'failed', failureKind: 'auth', credential: 'rejected', httpStatus: 401, reason: 'HTTP 401 invalid token' }).outcomeClass,
      'upstream_fault',
    );
    assert.equal(classifyReleaseTurnOutcome({ status: 'failed', errorCode: 'ECONNRESET', reason: 'socket hang up ECONNRESET' }).outcomeClass, 'upstream_fault');

    // User aborts
    assert.equal(classifyReleaseTurnOutcome({ status: 'interrupted', aborted: true, reason: 'user_input_interrupt' }).outcomeClass, 'user_abort');
    assert.equal(classifyReleaseTurnOutcome({ status: 'interrupted', isActorTerminatedOrHeld: true, reason: 'actor_killed' }).outcomeClass, 'user_abort');

    // Fail-closed local_fault cases
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', toolCallDuringHandshake: true }),
      { outcomeClass: 'local_fault', failureKind: 'tool_call_during_handshake' },
    );
    assert.equal(
      classifyReleaseTurnOutcome({ status: 'failed', reason: 'provider_error: No API key for provider: google' }).outcomeClass,
      'local_fault',
    );
    assert.equal(
      classifyReleaseTurnOutcome({ status: 'failed', failureKind: 'auth', credential: 'missing', reason: 'missing API key' }).outcomeClass,
      'local_fault',
    );
    assert.equal(
      classifyReleaseTurnOutcome({ status: 'failed', isNonTransientApiError: true, httpStatus: 404, reason: 'model_404: not found' }).outcomeClass,
      'local_fault',
    );
    assert.equal(
      classifyReleaseTurnOutcome({ status: 'failed', isNonTransientApiError: true, httpStatus: 400, reason: 'client_400_non_retryable' }).outcomeClass,
      'local_fault',
    );
    assert.equal(
      classifyReleaseTurnOutcome({ status: 'failed', timedOut: true, stepsCompleted: 0, streamEventsCount: 0 }).outcomeClass,
      'local_fault',
    );
    assert.equal(
      classifyReleaseTurnOutcome({ status: 'failed', errorCode: 'ENOENT', reason: 'spawn agy ENOENT' }).outcomeClass,
      'local_fault',
    );
    assert.equal(
      classifyReleaseTurnOutcome({ status: 'failed', reason: 'TypeError: unexpected undefined' }).outcomeClass,
      'local_fault',
    );
  });

  it('runner-loop respects caller config.env (never leaks process.env) and emits release_turn_outcomes on non-transient API errors before commit', async () => {
    const tmp = makeTmpDir('i3564-env-and-404-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'api-err-actor', kind: 'root', name: 'Root', status: 'idle', model: 'api:gemini/nonexistent', workDir: tmp },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'api-err-actor', senderId: 'user', kind: 'user', payload: { text: 'hello' } },
      });

      const failing404Provider: ModelProvider = {
        kind: 'gemini',
        async generate() {
          throw new ProviderHttpError({ provider: 'gemini', status: 404, body: 'models/nonexistent is not found' });
        },
      };

      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'api-err-actor',
        sessionId: 'sess-404',
        provider: failing404Provider,
        env: { LEAF_RELEASE_SHA: 'sha-caller-env' },
      });
      assert.equal(res.status, 'failed');

      const outcomes = (await client.request({
        op: 'release.query_turn_outcomes',
        query: { releaseSha: 'sha-caller-env', actorId: 'api-err-actor' },
      })) as { rows: Array<{ outcomeClass: string; failureKind: string | null; releaseSha: string }> };
      assert.equal(outcomes.rows.length, 1);
      assert.equal(outcomes.rows[0]?.releaseSha, 'sha-caller-env');
      assert.equal(outcomes.rows[0]?.outcomeClass, 'local_fault');
      assert.equal(outcomes.rows[0]?.failureKind, 'model_unavailable');
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('an unconfigured runtime holds the request for automatic resume without claiming a successful model turn', async () => {
    const tmp = makeTmpDir('i3564-hint-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'hint-actor', kind: 'root', name: 'Root', status: 'idle', workDir: tmp },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'hint-actor', senderId: 'user', kind: 'user', payload: { text: 'hello' } },
      });

      const summary = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'hint-actor', sessionId: 'hint',
        rejectUnconfiguredMockFallback: true, env: { LEAF_RELEASE_SHA: 'hint-sha' },
      });
      assert.equal(summary.reason, 'model_not_configured');
      assert.equal(summary.status, 'failed');
      assert.equal(summary.stepsCompleted, 0);
      assert.equal(summary.retryAfterMs, 0);
      assert.equal(summary.apiConfigHeld, true);
      assert.match(summary.finalReplyText ?? '', /完成配置或登录后将自动继续处理这条消息/);
      assert.equal(kernel.db.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'hint-actor' AND drained_at IS NULL").get()?.c, 1);
      assert.equal(kernel.db.raw.prepare("SELECT status FROM actors WHERE id = 'hint-actor'").get()?.status, 'held');

      await client.request({ op: 'actor.resume', actorId: 'hint-actor' });
      let providerCalls = 0;
      const resumed = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'hint-actor', sessionId: 'hint-resume',
        rejectUnconfiguredMockFallback: true,
        provider: {
          kind: 'mock',
          async generate() {
            providerCalls += 1;
            return { text: 'done', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
          },
        },
        env: { LEAF_RELEASE_SHA: 'hint-resume-sha' },
      });
      assert.equal(resumed.status, 'completed');
      assert.equal(providerCalls, 1);
      assert.equal(kernel.db.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'hint-actor' AND kind = 'user' AND drained_at IS NULL").get()?.c, 0);
      const outcomes = await client.request<{ rows: { outcomeClass: string; failureKind: string | null }[] }>({
        op: 'release.query_turn_outcomes', query: { releaseSha: 'hint-sha', actorId: 'hint-actor' },
      });
      assert.deepEqual(outcomes.rows.map(row => [row.outcomeClass, row.failureKind]), [['local_fault', 'model_not_configured']]);
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('drains CLI-originated unconfigured requests immediately so later setup never replays stale commands', async () => {
    const tmp = makeTmpDir('cli-unconfigured-drain-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'cli-root', kind: 'root', name: 'Root', status: 'idle', workDir: tmp },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'cli-root',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I1',
          payload: { text: 'hello from cli', issueId: 'I1', source: 'cli' },
        },
      });

      const summary = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'cli-root', sessionId: 'cli-unconf',
        rejectUnconfiguredMockFallback: true, env: { LEAF_RELEASE_SHA: 'cli-sha' },
      });
      assert.equal(summary.reason, 'model_not_configured');
      assert.equal(summary.status, 'failed');
      assert.equal(summary.apiConfigHeld, undefined);
      assert.equal(
        kernel.db.raw.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'cli-root' AND drained_at IS NULL").get()?.c,
        0,
        'CLI unconfigured request must be drained immediately',
      );
      assert.equal(
        kernel.db.raw.prepare("SELECT status FROM actors WHERE id = 'cli-root'").get()?.status,
        'idle',
        'CLI unconfigured request must leave root idle rather than quarantined',
      );

      // Configuring a provider later must NOT replay the already-failed CLI command.
      let providerCalls = 0;
      const afterSetup = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'cli-root', sessionId: 'cli-after-setup',
        rejectUnconfiguredMockFallback: true,
        provider: {
          kind: 'mock',
          async generate() {
            providerCalls += 1;
            return { text: 'should-not-run', toolCalls: [], stopReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
          },
        },
        env: { LEAF_RELEASE_SHA: 'cli-after-sha' },
      });
      assert.equal(providerCalls, 0);
      assert.equal(afterSetup.stepsCompleted, 0);
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('distinguishes HTTP 403 model_access_denied from HTTP 401 auth_error on terminal settlement', async () => {
    const tmp = makeTmpDir('api-403-vs-401-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-403', kind: 'root', name: 'Root', status: 'idle', workDir: tmp },
      });

      const runCase = async (status: number, body: string, text: string) => {
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: 'root-403', senderId: 'user', kind: 'user', payload: { text } },
        });
        await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'root-403', sessionId: `sess-${status}`,
          provider: {
            kind: 'mock',
            async generate() {
              const err = Object.assign(new Error(body), { status });
              throw err;
            },
          },
        });
        const row = kernel.db.raw
          .prepare("SELECT payload FROM inbox WHERE target_actor_id = 'user' AND kind = 'alert' ORDER BY seq DESC LIMIT 1")
          .get() as { payload?: string } | undefined;
        return JSON.parse(row?.payload ?? '{}') as { tag?: string; reason?: string; text?: string };
      };

      const alert403 = await runCase(403, '{"error":{"type":"permission_error","code":"model_access_denied"}}', 'try 403');
      assert.equal(alert403.tag, 'model_access_denied');
      assert.match(alert403.text ?? '', /当前密钥无权调用所选模型/);

      const alert401 = await runCase(401, '{"error":{"type":"authentication_error","code":"invalid_api_key"}}', 'try 401');
      assert.equal(alert401.tag, 'auth_error');
      assert.match(alert401.text ?? '', /API 认证失败/);
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('records model_name_required as a failed local_fault turn without claiming endpoint connection, drains inbox, and avoids retry loops', async () => {
    const tmp = makeTmpDir('i4633-missing-model-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: sockPath,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'custom-actor', kind: 'root', name: 'Root', status: 'idle', model: 'api:custom', workDir: tmp },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'custom-actor', senderId: 'user', kind: 'user', payload: { text: 'hello' } },
      });

      let providerCalls = 0;
      const customProvider: ModelProvider = {
        kind: 'custom',
        async generate() {
          providerCalls += 1;
          throw new Error('should not invoke upstream custom endpoint without a model name');
        },
      };
      const turnEnv: NodeJS.ProcessEnv = {
        HOME: tmp,
        LEAF_DATA_DIR: tmp,
        LEAF_RELEASE_SHA: 'missing-model-sha',
        LEAF_CUSTOM_GATEWAY_API_KEY: 'demo-key',
        LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://example.invalid/v1',
      };

      const summary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'custom-actor',
        sessionId: 'missing-model-sess',
        provider: customProvider,
        env: turnEnv,
      });
      assert.equal(providerCalls, 0);
      assert.equal(summary.status, 'failed');
      assert.equal(summary.reason, 'model_name_required');
      assert.equal(summary.stepsCompleted, 0);
      assert.equal(summary.retryAfterMs, 0);
      assert.match(summary.finalReplyText ?? '', /尚未设置具体模型名称/);
      assert.doesNotMatch(summary.finalReplyText ?? '', /已连接自定义模型端点/);

      const pendingRow = kernel.db.raw
        .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'custom-actor' AND drained_at IS NULL`)
        .get() as { c: number };
      assert.equal(pendingRow.c, 0);

      const attemptRow = kernel.db.raw
        .prepare(`SELECT status, had_progress, steps_completed, failure_reason FROM turn_attempts WHERE actor_id = 'custom-actor' ORDER BY started_at DESC LIMIT 1`)
        .get() as { status: string; had_progress: number; steps_completed: number; failure_reason: string | null } | undefined;
      assert.equal(attemptRow?.status, 'failed');
      assert.equal(attemptRow?.had_progress, 0);
      assert.equal(attemptRow?.steps_completed, 0);
      assert.equal(attemptRow?.failure_reason, 'model_name_required');

      const outcomes = await client.request<{ rows: Array<{ outcomeClass: string; failureKind: string | null }> }>({
        op: 'release.query_turn_outcomes',
        query: { releaseSha: 'missing-model-sha', actorId: 'custom-actor' },
      });
      assert.deepEqual(outcomes.rows.map((row) => [row.outcomeClass, row.failureKind]), [
        ['local_fault', 'model_name_required'],
      ]);

      // Subsequent poll must be idle (drained inbox prevents infinite retry loops)
      const nextSummary = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'custom-actor',
        sessionId: 'missing-model-sess-2',
        provider: customProvider,
        env: turnEnv,
      });
      assert.equal(nextSummary.status, 'idle');
      assert.equal(providerCalls, 0);
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scripts/release-handshake.ts E2E: (a) 0-tool "嗨呀" -> exit 0, (b) tool call -> exit 2, (c) missing key -> exit 2, (d) 429 -> exit 3, and canary hidden from ctx ps', async () => {
    const tmp = makeTmpDir('i3564-handshake-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const sha = 'sha-handshake-test';

    const kernel = await startKernel(
      { stateDbPath: dbPath, tracesDir, socketPath: sockPath, idleSweepIntervalMs: 0 },
      { LEAF_RELEASE_SHA: sha },
    );
    const client = new KernelClient(sockPath);

    async function runHandshakeWithRunner(
      rootModel: string,
      executeTurn: () => Promise<unknown>,
    ) {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle', model: rootModel, workDir: tmp },
      });

      const hsPromise = runReleaseHandshake({
        kernelSock: sockPath,
        expectSha: sha,
        timeoutMs: 10_000,
        match: '嗨呀',
        json: true,
        pollIntervalMs: 30,
      });

      // Wait for handshake script to post inbox item to __leaf_release_canary__
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const pending = kernel.db.raw
          .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = ? AND drained_at IS NULL`)
          .get(RELEASE_CANARY_ACTOR_ID) as { c: number };
        if (Number(pending.c) > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      await executeTurn();
      return await hsPromise;
    }

    try {
      await client.connect();

      // (a) Happy path: native agy-cli pinned-effort Pro model (gemini-4-carbon-high) replies "嗨呀" with 0 tools,
      //     passes --disable-slash-commands & minimal prompt, and NEVER injects conflicting --effort
      let observedArgs: readonly string[] = [];
      let observedStdin = '';
      const rOk = await runHandshakeWithRunner('agy-cli/gemini-4-carbon-high', () =>
        runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: RELEASE_CANARY_ACTOR_ID,
          sessionId: 'hs-ok',
          env: { LEAF_RELEASE_SHA: sha, LEAF_AGY_EFFORT: 'low' },
          agyCliExecutor: async (req) => {
            observedArgs = req.args;
            observedStdin = req.stdin ?? '';
            req.onEvent({ type: 'text_delta', text: '嗨呀' });
            req.onEvent({ type: 'result', text: '嗨呀' });
            return { exitCode: 0, stderr: '', durationMs: 12 };
          },
        }),
      );
      assert.equal(rOk.ok, true, JSON.stringify(rOk));
      assert.equal(rOk.exitCode, 0);
      assert.equal(rOk.verdict, 'verified');
      assert.equal(rOk.toolCallsCount, 0);
      assert.equal(rOk.replyExcerpt, '嗨呀');
      assert.ok(observedArgs.includes('--disable-slash-commands'), `expected --disable-slash-commands in ${JSON.stringify(observedArgs)}`);
      assert.equal(observedArgs.includes('--effort'), false, `pinned-effort agy model must not receive conflicting --effort: ${JSON.stringify(observedArgs)}`);
      assert.ok(observedStdin.includes(HANDSHAKE_SYSTEM_PROMPT));

      // Verify canary actor is closed and hidden from default `ctx ps`, visible with `--all`
      const canaryAfterOk = kernel.db.raw
        .prepare(`SELECT status FROM actors WHERE id = ?`)
        .get(RELEASE_CANARY_ACTOR_ID) as { status: string };
      assert.equal(canaryAfterOk.status, 'closed');

      const capturePs = async (args: string[]): Promise<string> => {
        const chunks: string[] = [];
        const origWrite = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((chunk: string | Uint8Array) => {
          chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
          return true;
        }) as typeof process.stdout.write;
        try {
          await cmdPs(args, {
            cwd: tmp,
            stateDbPath: dbPath,
            tracesDir,
            socketPath: sockPath,
            actorId: 'agent1',
            rawEnv: {},
          });
        } finally {
          process.stdout.write = origWrite;
        }
        return chunks.join('');
      };
      const defaultPsJson = JSON.parse(await capturePs(['--json'])) as { actors: Array<{ id: string }> };
      assert.equal(defaultPsJson.actors.some((a) => a.id === RELEASE_CANARY_ACTOR_ID), false);
      const allPsJson = JSON.parse(await capturePs(['--all', '--json'])) as { actors: Array<{ id: string }> };
      assert.equal(allPsJson.actors.some((a) => a.id === RELEASE_CANARY_ACTOR_ID), true);

      // (b) Tool call attempted during handshake -> immediately aborted -> exit 2 (local_fault)
      let abortedOnTool = false;
      const rTool = await runHandshakeWithRunner('agy-cli/gemini-4-neon', () =>
        runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: RELEASE_CANARY_ACTOR_ID,
          sessionId: 'hs-tool',
          env: { LEAF_RELEASE_SHA: sha },
          agyCliExecutor: async (req) => {
            req.signal?.addEventListener('abort', () => { abortedOnTool = true; });
            req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'c1', input: { command: 'ls' } });
            return { exitCode: 0, stderr: '', durationMs: 5 };
          },
        }),
      );
      assert.equal(abortedOnTool, true, 'expected child abort on tool_start during handshake');
      assert.equal(rTool.ok, false);
      assert.equal(rTool.exitCode, 2);
      assert.equal(rTool.verdict, 'local_fault');
      assert.equal(rTool.failureKind, 'tool_call_during_handshake');

      // (c) Missing API key / routing fault -> exit 2 (local_fault)
      const rMissingKey = await runHandshakeWithRunner('api:gemini/gemini-2.5-pro', () =>
        runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: RELEASE_CANARY_ACTOR_ID,
          sessionId: 'hs-no-key',
          env: { LEAF_RELEASE_SHA: sha },
          provider: {
            kind: 'gemini',
            async generate(req) {
              assert.equal(req.tools.length, 0, 'API handshake must expose 0 tools');
              assert.equal(req.system, HANDSHAKE_SYSTEM_PROMPT);
              throw new Error('No API key for provider: google');
            },
          },
        }),
      );
      assert.equal(rMissingKey.ok, false);
      assert.equal(rMissingKey.exitCode, 2);
      assert.equal(rMissingKey.verdict, 'local_fault');

      // (d) 429 rate-limit -> exit 3 (inconclusive_upstream)
      const r429 = await runHandshakeWithRunner('api:gemini/gemini-2.5-pro', () =>
        runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: RELEASE_CANARY_ACTOR_ID,
          sessionId: 'hs-429',
          env: { LEAF_RELEASE_SHA: sha },
          provider: {
            kind: 'gemini',
            async generate() {
              throw new ProviderHttpError({ provider: 'gemini', status: 429, body: 'RESOURCE_EXHAUSTED rate limit' });
            },
          },
        }),
      );
      assert.equal(r429.ok, false);
      assert.equal(r429.exitCode, 3);
      assert.equal(r429.verdict, 'inconclusive_upstream');
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scripts/verify-dev-release.ts catches routing/credential faults and passes clean prod-like config in <3s with 0 systemd units', async () => {
    const tmp = makeTmpDir('i3564-preflight-');
    const dbPath = path.join(tmp, 'state.db');
    const settingsPath = path.join(tmp, 'settings.json');
    const envPath = path.join(tmp, 'leaf.env');
    const poolsPath = path.join(tmp, 'pools.json');
    const seedHome = path.join(tmp, 'seed-agy-home');
    const fakeReleaseDir = path.join(tmp, 'release');
    const receiptPath = path.join(tmp, 'receipt.json');
    fs.mkdirSync(seedHome, { recursive: true });
    fs.mkdirSync(path.join(fakeReleaseDir, 'apps', 'console', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(fakeReleaseDir, 'package.json'), JSON.stringify({ name: 'leaf-agent' }));
    fs.writeFileSync(path.join(fakeReleaseDir, 'apps', 'console', 'dist', 'index.html'), '<html><script src="app.js"></script></html>');
    const cli = path.join(fakeReleaseDir, 'packages', 'cli');
    for (const entry of ['src/ctx/index.ts', 'dist/ctx/index.js', 'dist/ctx-bundle/index.js']) {
      const file = path.join(cli, entry);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'export function runCtxCli() { return 0; }');
    }
    fs.writeFileSync(path.join(cli, 'dist/ctx-bundle/.meta.json'), JSON.stringify({
      ...computeCtxBundleSourceFingerprint(fakeReleaseDir), version: 1,
    }));

    const db = openKernelDb(dbPath, { env: {} });
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, 1000, 0, ?)`,
      )
      .run('agent1', 'root', 'Root', 'idle', 'agy-cli/gemini-4-neon', now);
    db.close();

    try {
      // 1. Fail-closed when coordinator resolves to in-process-mock without LEAF_TEST_FORCE_DRIVER=mock
      const mockDbPath = path.join(tmp, 'mock-state.db');
      const mdb = openKernelDb(mockDbPath, { env: {} });
      mdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Root', 'idle', 'gemini-4-neon', 1000, 0, ?)`,
        )
        .run(now);
      mdb.close();
      const badMockRes = await checkCoordinatorRoutingParity(mockDbPath, {
        settingsPaths: [path.join(tmp, 'no-settings.json')],
        prodEnv: { LEAF_MODEL_PROVIDER: 'mock' },
      });
      assert.equal(badMockRes.ok, false);
      assert.match(badMockRes.detail, /in-process-mock/i);

      // 2. Full transient preflight passes clean prod-like config in <3s
      fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli', projectRuntime: 'agy-cli' }));
      fs.writeFileSync(
        poolsPath,
        JSON.stringify({
          pools: {
            agy: { slots: [{ id: 'agy-slot-1', seedHomeDir: seedHome, enabled: true }] },
          },
        }),
      );
      fs.writeFileSync(
        envPath,
        `LEAF_MODEL_PROVIDER=gemini\nLEAF_SLOT_POOLS_FILE=${poolsPath}\n`,
      );

      const t0 = Date.now();
      const receipt = await runVerifyDevRelease({
        sha: 'sha-preflight-ok',
        releaseDir: fakeReleaseDir,
        enforceReleaseDirMatch: false,
        stateDb: dbPath,
        prodEnvFile: envPath,
        receiptOut: receiptPath,
        skipHttpSmoke: false,
        noAgyProbe: true,
        json: true,
      });
      const elapsed = Date.now() - t0;
      assert.equal(receipt.passed, true, JSON.stringify(receipt, null, 2));
      assert.ok(elapsed < 3_000, `preflight took ${elapsed}ms (expected <3000ms)`);
      assert.equal(fs.existsSync(receiptPath), true);
      assert.ok(receipt.checks.some((c) => c.name === 'sqlite_clone_and_migrate' && c.ok));
      assert.ok(receipt.checks.some((c) => c.name === 'kernel_and_db' && c.ok));
      assert.ok(receipt.checks.some((c) => c.name === 'ephemeral_gateway_http_smoke' && c.ok));
      assert.ok(receipt.checks.some((c) => c.name === 'coordinator_routing_parity' && c.ok));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('0-retry account_fatal/engine.halt hard stops & consecutive same-error no-progress circuit-breaker', () => {
  it('limits consecutive shell silence per inbox item without exhausting fresh or model-only retries', () => {
    const snapshot = {
      reason: 'turn_timeout:no_output' as const, thresholdMs: 600_000, capturedAtMs: 600_000,
      noFrameMs: 600_000, lastRawFrameAtMs: 0, lastProgressAtMs: 0,
      activeTools: [{ callId: '1', toolName: 'commandExecution', inputSummary: 'bash [redacted, 42 chars]', startedAtMs: 0 }],
    };
    const reason = shellTimeoutRecoveryReason(snapshot);
    assert.ok(reason);
    assert.match(reason, /commandExecution bash .*600s/);
    assert.equal(shellTimeoutRecoveryReason({ ...snapshot, activeTools: [] }), undefined);
    const hard = shellTimeoutRecoveryReason({
      ...snapshot, reason: 'turn_timeout:hard_limit', noFrameMs: 10,
      activeTools: [{ ...snapshot.activeTools[0]!, toolName: 'bash' }],
    });
    assert.match(hard!, /turn_timeout:hard_limit .*bash .*turn reached its limit of 600s/);
    assert.doesNotMatch(hard!, /no runner activity/);
    const prior = { attempt: 1, reason, interrupted: false, exhausted: false, ts: 1, hadProgress: true };
    const decision = partitionSeqsByRetryDecision({
      pendingSeqs: [1, 2, 3], fallbackCurrentAttempt: 2,
      retryPolicy: resolveTurnRetryPolicy({ maxAttempts: 3 }),
      priorRetry: {
        ...prior, inboxSeqs: [1, 2], maxAttempts: 3,
        perSeqPrior: { '1': prior, '2': { ...prior, reason: 'turn_timeout:no_output' } },
      },
      reason: hard!, timedOut: true, hadProgress: true,
    });
    assert.deepEqual(decision.exhaustedSeqs, [1]);
    assert.deepEqual(decision.retryingSeqs, [2, 3]);
  });

  it('enforces strict 0-retry hard stop on account_fatal (HTTP 403 / ToS) and engine.halt / ENGINE_HALTED_FATAL', () => {
    for (const fatalReason of [
      'account_fatal:ACCOUNT_FATAL_403:HTTP 403 account suspended',
      'ACCOUNT_FATAL:HTTP_403:ToS violation',
      'engine_halted_fatal:pool:agy',
      'ENGINE_HALTED_FATAL:pool:agy:all_runtimes_halted_fatal',
      'engine.halt',
      'engine_halt:operator',
    ]) {
      assert.equal(isHardStopFatalReason(fatalReason), true, `expected hard stop for ${fatalReason}`);
      assert.equal(isNonRetryableInterruptReason(fatalReason), true, `expected non-retryable interrupt for ${fatalReason}`);
      assert.equal(
        isRetryableNon429Failure({
          accountFatal: null,
          isQuotaOrRateLimit: false,
          effectiveInterrupted: false,
          reason: fatalReason,
          effectiveTimedOut: false,
          exitCode: 1,
        }),
        false,
        `expected 0 retries for reason=${fatalReason}`,
      );
      assert.equal(
        isRetryableNon429Failure({
          accountFatal: null,
          isQuotaOrRateLimit: false,
          effectiveInterrupted: true,
          interruptReason: fatalReason,
          effectiveTimedOut: false,
          exitCode: null,
        }),
        false,
        `expected 0 retries for interruptReason=${fatalReason}`,
      );
    }

    assert.equal(
      isRetryableNon429Failure({
        accountFatal: { reason: 'HTTP 403 Account suspended', errorCode: 'ACCOUNT_FATAL_403', httpStatus: 403 },
        isQuotaOrRateLimit: false,
        effectiveInterrupted: false,
        effectiveTimedOut: false,
        exitCode: 1,
      }),
      false,
      'accountFatal object must strictly force 0 retries',
    );
  });

  it('normalizes volatile IDs/timestamps in error signatures and trips circuit-breaker on 2 consecutive identical non-transient zero-progress failures', () => {
    const policy = resolveTurnRetryPolicy({ maxAttempts: 5, backoffMs: [10, 20, 40] });
    assert.equal(policy.maxConsecutiveSameErrorAttempts, DEFAULT_MAX_CONSECUTIVE_SAME_ERROR_ATTEMPTS);
    assert.equal(policy.maxConsecutiveSameErrorAttempts, 2);

    const sig1 = normalizeTurnErrorSignature({
      reason: 'agy_cli_exit_code:1',
      detail: 'Error: unknown flag --bogus (req_12345abc at 2026-12-14T05:08:12.123Z, pid=987654321)',
    });
    const sig2 = normalizeTurnErrorSignature({
      reason: 'agy_cli_exit_code:1',
      detail: 'Error: unknown flag --bogus (req_99999xyz at 2026-12-14T05:09:45.999Z, pid=111222333)',
    });
    assert.equal(sig1, sig2, 'volatile request IDs / timestamps must normalize to the same signature');
    assert.equal(isTransientTurnFailure({ reason: 'agy_cli_exit_code:1', detail: 'Error: unknown flag --bogus' }), false);

    // Attempt 1: non-transient failure, zero progress -> 1 bounded retry allowed
    const d1 = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 1,
      retryPolicy: policy,
      priorRetry: null,
      reason: 'agy_cli_exit_code:1',
      detail: 'Error: unknown flag --bogus (req_12345abc)',
      hadProgress: false,
    });
    assert.equal(d1.isTransient, false);
    assert.equal(d1.consecutiveSameErrorCount, 1);
    assert.equal(d1.circuitBreakerTripped, false);
    assert.equal(d1.retryExhausted, false);
    assert.equal(d1.willRetry, true);
    assert.equal(d1.retryAfterMs, 10);

    // Attempt 2: identical normalized non-transient failure, zero progress -> trips circuit breaker immediately!
    const d2 = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 2,
      retryPolicy: policy,
      priorRetry: {
        attempt: 1,
        maxAttempts: 5,
        inboxSeqs: [1],
        reason: 'agy_cli_exit_code:1',
        interrupted: false,
        exhausted: false,
        errorSignature: d1.errorSignature,
        consecutiveSameErrorCount: d1.consecutiveSameErrorCount,
        hadProgress: false,
        nonTransient: true,
        ts: Date.now(),
      },
      reason: 'agy_cli_exit_code:1',
      detail: 'Error: unknown flag --bogus (req_99999xyz)',
      hadProgress: false,
    });
    assert.equal(d2.consecutiveSameErrorCount, 2);
    assert.equal(d2.circuitBreakerTripped, true);
    assert.equal(d2.retryExhausted, true);
    assert.equal(d2.willRetry, false);
    assert.equal(d2.retryAfterMs, undefined);

    // Progress resets spin counter (does NOT trip circuit breaker)
    const dProgress = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 2,
      retryPolicy: policy,
      priorRetry: {
        attempt: 1,
        maxAttempts: 5,
        inboxSeqs: [1],
        reason: 'agy_cli_exit_code:1',
        interrupted: false,
        exhausted: false,
        errorSignature: d1.errorSignature,
        consecutiveSameErrorCount: 1,
        hadProgress: false,
        nonTransient: true,
        ts: Date.now(),
      },
      reason: 'agy_cli_exit_code:1',
      detail: 'Error: unknown flag --bogus (req_99999xyz)',
      hadProgress: true,
    });
    assert.equal(dProgress.consecutiveSameErrorCount, 0);
    assert.equal(dProgress.circuitBreakerTripped, false);
    assert.equal(dProgress.willRetry, true);

    // Different error signature resets consecutive counter (does NOT trip on attempt 2)
    const dDifferent = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 2,
      retryPolicy: policy,
      priorRetry: {
        attempt: 1,
        maxAttempts: 5,
        inboxSeqs: [1],
        reason: 'agy_cli_exit_code:1',
        interrupted: false,
        exhausted: false,
        errorSignature: d1.errorSignature,
        consecutiveSameErrorCount: 1,
        hadProgress: false,
        nonTransient: true,
        ts: Date.now(),
      },
      reason: 'agy_cli_exit_code:1',
      detail: 'Error: ENOSPC no space left on device',
      hadProgress: false,
    });
    assert.equal(dDifferent.consecutiveSameErrorCount, 1);
    assert.equal(dDifferent.circuitBreakerTripped, false);
    assert.equal(dDifferent.willRetry, true);

    // Transient failure never prematurely trips non-transient circuit breaker before maxAttempts
    const dTransient = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 2,
      retryPolicy: resolveTurnRetryPolicy({ maxAttempts: 3, backoffMs: [10, 20, 40] }),
      priorRetry: {
        attempt: 1,
        maxAttempts: 3,
        inboxSeqs: [1],
        reason: 'agy_cli_exit_code:1',
        interrupted: false,
        exhausted: false,
        errorSignature: normalizeTurnErrorSignature({
          reason: 'agy_cli_exit_code:1',
          detail: 'stream input cancelled: context canceled',
        }),
        consecutiveSameErrorCount: 1,
        hadProgress: false,
        nonTransient: false,
        ts: Date.now(),
      },
      reason: 'agy_cli_exit_code:1',
      detail: 'stream input cancelled: context canceled',
      hadProgress: false,
    });
    assert.equal(dTransient.isTransient, true);
    assert.equal(dTransient.circuitBreakerTripped, false);
    assert.equal(dTransient.retryExhausted, false);
    assert.equal(dTransient.willRetry, true);
  });

  it('halts native CLI turns on 0-retry account_fatal (HTTP 403) and trips same-error circuit-breaker at attempt 2 even with retryMaxAttempts=5', async () => {
    const dir = makeTmpDir('leaf-i3637-breaker-cli-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'worker-spin',
        kind: 'worker',
        name: 'SpinWorker',
        parentId: 'root',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'worker-fatal',
        kind: 'worker',
        name: 'FatalWorker',
        parentId: 'root',
        model: 'agy/gemini-4-neon',
        status: 'idle',
        workDir: dir,
        budgetCents: 10_000,
      });

      // Part A: Same non-transient zero-progress error with retryMaxAttempts=5 MUST stop at attempt 2
      const spinPosted = await admin.postInbox({
        targetActorId: 'worker-spin',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'Run deterministic failing CLI command' },
      });

      let spinCalls = 0;
      const nonTransientSpinExec: AgyCliProcessExecutor = async () => {
        spinCalls += 1;
        return {
          exitCode: 2,
          signal: null,
          timedOut: false,
          aborted: false,
          stderr: `Error: invalid tool schema for "apply_patch" (request_id=req_${spinCalls}abc)`,
          durationMs: 8,
        };
      };

      const s1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-spin',
        sessionId: 'spin-1',
        runtimeMode: 'agy-cli',
        agyCliExecutor: nonTransientSpinExec,
        retryMaxAttempts: 5,
        retryBackoffMs: [10, 20, 40, 80, 160],
      });
      assert.equal(s1.status, 'failed');
      assert.equal(s1.retryAttempt, 1);
      assert.equal(s1.retryMaxAttempts, 5);
      assert.equal(s1.retryExhausted, false);
      assert.equal(s1.retryCircuitBreakerTripped, undefined);
      assert.equal(s1.retryAfterMs, 10);
      assert.deepEqual(s1.drainedInboxSeqs, []);

      await sleep(20);
      const s2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-spin',
        sessionId: 'spin-2',
        runtimeMode: 'agy-cli',
        agyCliExecutor: nonTransientSpinExec,
        retryMaxAttempts: 5,
        retryBackoffMs: [10, 20, 40, 80, 160],
      });
      assert.equal(s2.status, 'failed');
      assert.equal(s2.retryAttempt, 2);
      assert.equal(s2.retryMaxAttempts, 5);
      assert.equal(s2.retryExhausted, true, 'must trip circuit breaker on 2nd consecutive identical non-transient failure');
      assert.equal(s2.retryCircuitBreakerTripped, true);
      assert.equal(s2.retryAfterMs, undefined, 'tripped circuit breaker must NOT schedule further backoff');
      assert.deepEqual(s2.drainedInboxSeqs, [spinPosted.inboxSeq], 'tripped circuit breaker must drain poison-pill inbox');
      assert.equal(spinCalls, 2);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(ro.inbox.peek('worker-spin').length, 0);
        const rootAlerts = ro.inbox.peek('root');
        assert.equal(rootAlerts.length, 1);
        const alert = rootAlerts[0]!;
        assert.equal(alert.payload.event, 'turn.retry_exhausted');
        assert.equal(alert.payload.circuitBreakerTripped, true);
        assert.equal(alert.payload.consecutiveSameErrorCount, 2);
        assert.match(String(alert.payload.text), /same-error no-progress circuit breaker tripped/i);
      } finally {
        ro.close();
      }

      // Part B: account_fatal HTTP 403 ToS suspension -> strict 0-retry hard stop + engine.halt
      const fatalPosted = await admin.postInbox({
        targetActorId: 'worker-fatal',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'Should halt immediately on 403 account_fatal' },
      });
      let haltAlertsFired = 0;
      const fatalExec: AgyCliProcessExecutor = async (req) => {
        req.onEvent({
          type: 'account_fatal',
          statusCode: 403,
          code: 'ACCOUNT_SUSPENDED',
          message: 'HTTP 403 account suspended due to ToS violation',
          ts: Date.now(),
        });
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          aborted: false,
          stderr: 'HTTP 403 account suspended due to ToS violation',
          durationMs: 5,
        };
      };

      const f1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-fatal',
        sessionId: 'fatal-1',
        runtimeMode: 'agy-cli',
        agyCliExecutor: fatalExec,
        retryMaxAttempts: 5,
        retryBackoffMs: [10, 20, 40],
        onEngineHaltAlert: () => {
          haltAlertsFired += 1;
        },
      });
      assert.equal(f1.status, 'failed');
      assert.match(f1.reason ?? '', /^account_fatal:/i);
      assert.equal(f1.retryAttempt, undefined, 'account_fatal must execute with ZERO retries');
      assert.equal(f1.retryExhausted, undefined);
      assert.equal(f1.retryAfterMs, undefined, 'account_fatal must NEVER schedule retry backoff');
      assert.deepEqual(f1.drainedInboxSeqs, [], 'account_fatal preserves inbox until operator resolves halt');
      assert.equal(haltAlertsFired, 1, 'account_fatal must trip engine.halt alert immediately');

      // Kernel persisted halted_fatal state for engine pool:agy
      const healthRow = db.raw
        .prepare(`SELECT state, error_code FROM engine_health WHERE engine = 'pool:agy'`)
        .get() as { state: string; error_code: string } | undefined;
      assert.equal(healthRow?.state, 'halted_fatal', 'account_fatal must trip engine.halt in kernel');

      // Follow-up acquire on the same halted engine MUST be blocked immediately with 0 execution
      let secondFatalExecCalled = false;
      const f2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'worker-fatal',
        sessionId: 'fatal-2',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async () => {
          secondFatalExecCalled = true;
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 1 };
        },
      });
      assert.equal(f2.status, 'blocked');
      assert.match(f2.reason ?? '', /^ENGINE_HALTED_FATAL:/);
      assert.equal(secondFatalExecCalled, false, 'halted engine must strictly block all further execution');
      assert.ok(fatalPosted.inboxSeq > 0);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('trips consecutive same-error circuit-breaker on API runner-loop turns at attempt 2 even with retryMaxAttempts=4', async () => {
    const dir = makeTmpDir('leaf-i3637-breaker-api-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        budgetCents: 10_000,
      });
      await admin.upsertActor({
        id: 'api-spin',
        kind: 'worker',
        name: 'ApiSpinWorker',
        parentId: 'root',
        status: 'idle',
        model: 'openai/gpt-5.4',
        workDir: dir,
        budgetCents: 10_000,
      });
      const posted = await admin.postInbox({
        targetActorId: 'api-spin',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'Run API turn that hits deterministic non-transient error' },
      });

      // Use an unclassified repeatable non-transient provider failure (neither a 0-retry deterministic
      // invalidRequest error like unsupported reasoning_effort nor a known transient 503/socket
      // error that preserves full maxAttempts) so attempt 1 retries and attempt 2 trips same-error breaker.
      const nonTransientProvider: ModelProvider = {
        kind: 'openai',
        async generate() {
          throw new Error('provider response schema mismatch: missing assistant choices payload');
        },
      };

      const a1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'api-spin',
        sessionId: 'api-spin-1',
        runtimeMode: 'api',
        provider: nonTransientProvider,
        retryMaxAttempts: 4,
        retryBackoffMs: [10, 20, 40, 80],
      });
      assert.equal(a1.status, 'failed');
      assert.equal(a1.retryAttempt, 1);
      assert.equal(a1.retryExhausted, false);
      assert.equal(a1.retryAfterMs, 10);
      assert.deepEqual(a1.drainedInboxSeqs, []);

      await sleep(20);
      const a2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'api-spin',
        sessionId: 'api-spin-2',
        runtimeMode: 'api',
        provider: nonTransientProvider,
        retryMaxAttempts: 4,
        retryBackoffMs: [10, 20, 40, 80],
      });
      assert.equal(a2.status, 'failed');
      assert.equal(a2.retryAttempt, 2);
      assert.equal(a2.retryMaxAttempts, 4);
      assert.equal(a2.retryExhausted, true);
      assert.equal(a2.retryCircuitBreakerTripped, true);
      assert.equal(a2.retryAfterMs, undefined);
      assert.deepEqual(a2.drainedInboxSeqs, [posted.inboxSeq]);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies Node/undici network errors and underscore-joined timeouts as transient and matches account_fatal_403 hard stop', () => {
    const policy = resolveTurnRetryPolicy({ maxAttempts: 3, backoffMs: [10, 20, 40] });

    for (const sample of [
      { reason: 'provider_error: fetch failed', detail: 'TypeError: fetch failed' },
      { reason: 'turn_timeout: step stalled', detail: 'turn_timeout exceeded' },
      { reason: 'provider_error', detail: 'SocketError: other side closed' },
      { reason: 'provider_error', detail: 'ERR_STREAM_PREMATURE_CLOSE: premature close' },
      { reason: 'provider_error', detail: 'UND_ERR_CONNECT_TIMEOUT' },
      { reason: 'connection_failed', detail: 'upstream unreachable' },
      { reason: 'step_watchdog_fired', detail: 'idle watchdog triggered' },
    ]) {
      assert.equal(
        isTransientTurnFailure(sample),
        true,
        `expected isTransientTurnFailure=true for ${JSON.stringify(sample)}`,
      );
      const d2 = evaluateTurnRetryCircuitBreaker({
        currentAttempt: 2,
        retryPolicy: policy,
        priorRetry: {
          attempt: 1,
          maxAttempts: 3,
          inboxSeqs: [1],
          reason: sample.reason,
          interrupted: false,
          exhausted: false,
          errorSignature: normalizeTurnErrorSignature(sample),
          consecutiveSameErrorCount: 1,
          hadProgress: false,
          nonTransient: false,
          ts: Date.now(),
        },
        reason: sample.reason,
        detail: sample.detail,
        hadProgress: false,
      });
      assert.equal(d2.isTransient, true);
      assert.equal(d2.circuitBreakerTripped, false, `transient error must preserve full maxAttempts=3 (${sample.reason})`);
      assert.equal(d2.willRetry, true);
    }

    assert.equal(isHardStopFatalReason('account_fatal_403'), true);
    assert.equal(isHardStopFatalReason('ACCOUNT_FATAL_403'), true);
    assert.equal(isHardStopFatalReason('account_fatalism'), false);
    assert.equal(
      isRetryableNon429Failure({
        accountFatal: null,
        isQuotaOrRateLimit: false,
        effectiveInterrupted: false,
        reason: 'account_fatal_403',
        effectiveTimedOut: false,
        exitCode: 1,
      }),
      false,
    );
  });

  it('preserves semantic turn_*/session_*/request_* codes, normalizes volatile IDs and after-<dur>, and prevents signature collisions', () => {
    // 1. Distinct semantic error codes must NEVER collapse into `reason=<id>`
    const noOutputBare = normalizeTurnErrorSignature({ reason: 'turn_timeout:no_output' });
    const hardLimitBare = normalizeTurnErrorSignature({ reason: 'turn_timeout:hard_limit' });
    const turnCancelled = normalizeTurnErrorSignature({ reason: 'turn_cancelled' });
    const turnNotOwned = normalizeTurnErrorSignature({ reason: 'turn_not_owned' });
    const sessionInUse = normalizeTurnErrorSignature({ reason: 'session_in_use' });
    const sessionNotFound = normalizeTurnErrorSignature({ reason: 'session_not_found' });
    const requestTimeout = normalizeTurnErrorSignature({ reason: 'request_timeout' });

    assert.equal(noOutputBare, 'reason=turn_timeout:no_output');
    assert.equal(hardLimitBare, 'reason=turn_timeout:hard_limit');
    assert.equal(turnCancelled, 'reason=turn_cancelled');
    assert.equal(turnNotOwned, 'reason=turn_not_owned');
    assert.equal(sessionInUse, 'reason=session_in_use');
    assert.equal(sessionNotFound, 'reason=session_not_found');
    assert.equal(requestTimeout, 'reason=request_timeout');
    assert.notEqual(noOutputBare, hardLimitBare);
    assert.notEqual(sessionInUse, sessionNotFound);
    assert.notEqual(turnNotOwned, sessionNotFound);

    // 2. Dynamic durations (`after 1385s` vs `after 1257s`) normalize identically while preserving timeout subtype
    const timeoutNoOut1 = normalizeTurnErrorSignature({
      reason: 'turn_timeout:no_output',
      detail: 'delegate:agy timed out (turn_timeout:no_output) after 1385s',
    });
    const timeoutNoOut2 = normalizeTurnErrorSignature({
      reason: 'turn_timeout:no_output',
      detail: 'delegate:agy timed out (turn_timeout:no_output) after 1257s',
    });
    const timeoutHard = normalizeTurnErrorSignature({
      reason: 'turn_timeout:hard_limit',
      detail: 'delegate:agy timed out (turn_timeout:hard_limit) after 1800s',
    });
    assert.equal(
      timeoutNoOut1,
      'reason=turn_timeout:no_output|detail=delegate:agy timed out (turn_timeout:no_output) after <dur>',
    );
    assert.equal(timeoutNoOut1, timeoutNoOut2, 'identical timeout subtype with different durations must normalize equal');
    assert.equal(
      timeoutHard,
      'reason=turn_timeout:hard_limit|detail=delegate:agy timed out (turn_timeout:hard_limit) after <dur>',
    );
    assert.notEqual(timeoutNoOut1, timeoutHard, 'no_output and hard_limit must remain distinct signatures');

    // 3. Real volatile IDs (runner turn IDs, gw-turn-*, req_*, pid=*, session_id=*) are still normalized to <id>
    const volatileA = normalizeTurnErrorSignature({
      reason: 'session_not_found',
      detail:
        'turn:runner-1:900948-abc123 failed on gw-turn-550e8400-e29b-41d4-a716-446655440000 (req_12345abc, pid=12345, session_id=deadbeef01) after 42.5ms',
    });
    const volatileB = normalizeTurnErrorSignature({
      reason: 'session_not_found',
      detail:
        'turn:runner-2:112233-xyz999 failed on gw-turn-11111111-2222-3333-4444-555555555555 (req_98765zzz, pid=67890, session_id=cafebabe99) after 910ms',
    });
    assert.equal(volatileA, volatileB);
    assert.equal(
      volatileA,
      'reason=session_not_found|detail=<id> failed on <id> (<id>, <id>, <id>) after <dur>',
    );

    // 4. Circuit-breaker behavior: distinct non-transient semantic codes do NOT collide, while identical ones with different durations/IDs DO trip
    const policy = resolveTurnRetryPolicy({ maxAttempts: 5, backoffMs: [10, 20, 40] });
    const firstErr = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 1,
      retryPolicy: policy,
      priorRetry: null,
      reason: 'session_not_found',
      detail: 'session_not_found for turn:runner-1:1001-aa after 12s',
      hadProgress: false,
    });
    assert.equal(firstErr.consecutiveSameErrorCount, 1);
    assert.equal(firstErr.circuitBreakerTripped, false);

    // Different semantic code (`turn_not_owned`) must NOT collide with `session_not_found`
    const diffErr = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 2,
      retryPolicy: policy,
      priorRetry: {
        attempt: 1,
        maxAttempts: 5,
        inboxSeqs: [1],
        reason: 'session_not_found',
        interrupted: false,
        exhausted: false,
        errorSignature: firstErr.errorSignature,
        consecutiveSameErrorCount: firstErr.consecutiveSameErrorCount,
        hadProgress: false,
        nonTransient: true,
        ts: Date.now(),
      },
      reason: 'turn_not_owned',
      detail: 'turn_not_owned for turn:runner-1:1002-bb after 19s',
      hadProgress: false,
    });
    assert.equal(diffErr.consecutiveSameErrorCount, 1, 'distinct semantic error codes must not collide');
    assert.equal(diffErr.circuitBreakerTripped, false);

    // Same semantic code (`session_not_found`) with different duration & turn ID MUST trip same-error breaker at attempt 2
    const sameErr = evaluateTurnRetryCircuitBreaker({
      currentAttempt: 2,
      retryPolicy: policy,
      priorRetry: {
        attempt: 1,
        maxAttempts: 5,
        inboxSeqs: [1],
        reason: 'session_not_found',
        interrupted: false,
        exhausted: false,
        errorSignature: firstErr.errorSignature,
        consecutiveSameErrorCount: firstErr.consecutiveSameErrorCount,
        hadProgress: false,
        nonTransient: true,
        ts: Date.now(),
      },
      reason: 'session_not_found',
      detail: 'session_not_found for turn:runner-2:2002-cc after 87s',
      hadProgress: false,
    });
    assert.equal(sameErr.errorSignature, firstErr.errorSignature);
    assert.equal(sameErr.consecutiveSameErrorCount, 2);
    assert.equal(sameErr.circuitBreakerTripped, true);
    assert.equal(sameErr.retryExhausted, true);
  });
});

describe('evaluateZeroDeliveryGuard blind spots (unit + isolated Kernel E2E)', () => {
  const rootActor = { id: 'agent1', name: 'Master', kind: 'root' as const, parentId: null };
  const delegateWorker = { id: 'del-model-1', name: 'CodexWorker', kind: 'worker' as const, parentId: 'agent1' };

  it('inspectZeroDeliveryToolErrors accurately distinguishes writeback failures from unrelated commands', () => {
    const summary = inspectZeroDeliveryToolErrors([
      { kind: 'tool', status: 'error', toolName: 'bash', detail: 'rg "ctx post" packages/', output: 'exit 1' },
      { kind: 'tool', status: 'error', toolName: 'bash', detail: 'git grep "ctx issue say"', output: 'exit 1' },
      { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --waits bg:123', output: 'wait err' },
      { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx post --to user "ok"', output: 'posted' },
    ]);
    assert.equal(summary.totalWritebackErrors, 0);

    const writebacks = inspectZeroDeliveryToolErrors([
      { kind: 'tool', status: 'error', toolName: 'bash', detail: 'cd /repo && ctx post --to user "hi"', output: 'connect EPERM' },
      { kind: 'tool', status: 'error', toolName: 'bash', detail: 'bash -lc "ctx issue say I3748 done"', output: 'connect EPERM' },
    ]);
    assert.equal(writebacks.totalWritebackErrors, 2);
    assert.equal(writebacks.failedPostCount, 1);
    assert.equal(writebacks.failedPostToUserCount, 1);
    assert.equal(writebacks.failedIssueSayCount, 1);
    assert.match(writebacks.sampleError ?? '', /EPERM/);
  });

  it('Blind spot 1: alerts on non-Owner root turn when writeback tool fails, without false-positiving on clean empty return or unrelated tool error', () => {
    const workerReport = makeInbox({ seq: 10, targetActorId: 'agent1', senderId: 'del-model-1', kind: 'message' });
    const alarmMsg = makeInbox({ seq: 11, targetActorId: 'agent1', senderId: 'system', kind: 'alarm' });

    // Positive: worker report triggered root, ctx post --to user failed with EPERM -> MUST trigger
    const failedOnWorkerReport = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-nonowner-1',
      peekedInbox: [workerReport],
      pendingDrainSeqs: [10],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --to user "Update"', output: 'connect EPERM' },
      ],
      replyText: 'Tried to notify owner',
    });
    assert.equal(failedOnWorkerReport.triggered, true);
    assert.equal(failedOnWorkerReport.reason, 'zero_delivery_after_tool_error');
    assert.equal(failedOnWorkerReport.alerts?.[0]?.targetActorId, 'user');
    assert.equal(failedOnWorkerReport.failedWriteback?.failedPostToUserCount, 1);

    // Positive: timer/alarm triggered root, ctx issue say failed -> MUST trigger
    const failedOnAlarm = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-nonowner-alarm',
      peekedInbox: [alarmMsg],
      pendingDrainSeqs: [11],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 "Heartbeat alert"', output: 'connect EPERM' },
      ],
    });
    assert.equal(failedOnAlarm.triggered, true);
    assert.equal(failedOnAlarm.alerts?.[0]?.targetActorId, 'user');

    // Negative control 1: legitimate clean empty return (toolErrorCount=0) -> MUST NOT trigger
    const cleanEmpty = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-nonowner-clean',
      peekedInbox: [workerReport],
      pendingDrainSeqs: [10],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 0,
      toolSteps: [{ kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx show I3748', output: 'ok' }],
      replyText: '',
    });
    assert.equal(cleanEmpty.triggered, false, 'legitimate empty return on non-Owner root turn MUST NOT false-positive');

    // Negative control 2: unrelated non-writeback tool error (e.g. rg exit 1) -> MUST NOT trigger
    const unrelatedErr = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-nonowner-rg',
      peekedInbox: [workerReport],
      pendingDrainSeqs: [10],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [{ kind: 'tool', status: 'error', toolName: 'bash', detail: 'rg "nonexistent" src/', output: '' }],
      replyText: '',
    });
    assert.equal(unrelatedErr.triggered, false, 'unrelated rg exit-1 on non-Owner root turn MUST NOT spam Owner');
  });

  it('Blind spot 2: internal delegate delivery does NOT mask Owner-facing writeback failure, including clean missing replies, while preserving retried success', () => {
    const ownerMsg = makeInbox({ seq: 20, targetActorId: 'agent1', senderId: 'user', kind: 'user' });
    const internalDelegate = { targetActorId: 'del-model-1', kind: 'delegate', refId: 'I3748' };

    // Positive: root delegates internally, then ctx post --to user fails -> MUST trigger!
    const maskedUserPost = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-masked-1',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [20],
      sentDuringTurn: [internalDelegate],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx delegate codex --issue I3748 "fix"', output: 'spawned' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --to user "Dispatched"', output: 'connect EPERM' },
      ],
      issueId: 'I3748',
    });
    assert.equal(maskedUserPost.triggered, true, 'internal delegate MUST NOT mask failed ctx post --to user');
    assert.equal(maskedUserPost.reason, 'writeback_delivery_failed');
    assert.equal(maskedUserPost.alerts?.[0]?.targetActorId, 'user');

    // Positive: root delegates internally, then ctx issue say fails -> MUST trigger!
    const maskedIssueSay = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-masked-2',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [20],
      sentDuringTurn: [internalDelegate],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 "Dispatched"', output: 'connect EPERM' },
      ],
      issueId: 'I3748',
    });
    assert.equal(maskedIssueSay.triggered, true, 'internal delegate MUST NOT mask failed ctx issue say');
    assert.equal(maskedIssueSay.reason, 'writeback_delivery_failed');

    // Clean silent delegation leaves Owner chat unanswered
    const cleanDelegate = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-clean-delegate',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [20],
      sentDuringTurn: [internalDelegate],
      pendingOutboundInbox: [],
      toolErrorCount: 0,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx delegate codex --issue I3748 "fix"', output: 'spawned' },
      ],
    });
    assert.equal(cleanDelegate.reason, 'zero_delivery_clean_exit');
    assert.equal(cleanDelegate.alerts, undefined);
    assert.equal(cleanDelegate.deliveryHint?.readUrgency, 'now');

    // Negative control 2: first ctx post --to user failed, retry succeeded -> MUST NOT trigger
    const recoveredRetry = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-recovered-retry',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [20],
      sentDuringTurn: [internalDelegate, { targetActorId: 'user', kind: 'message', refId: null }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --to user "Dispatched"', output: 'transient' },
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx post --to user "Dispatched"', output: 'posted' },
      ],
    });
    assert.equal(recoveredRetry.triggered, false, 'retried and delivered ctx post --to user MUST NOT alert');
  });

  it('Blind spot 3: delegate:* worker ctx issue say failure triggers explicit alert to parent, without false-positiving on normal clean exits', () => {
    const delegateTask = makeInbox({ seq: 30, targetActorId: 'del-model-1', senderId: 'agent1', kind: 'delegate', refId: 'I3748' });

    // Positive 1: delegate worker fails ctx issue say with zero deliveries -> MUST alert parent
    const failedIssueSay = evaluateZeroDeliveryGuard({
      actor: delegateWorker,
      turnId: 't-del-1',
      peekedInbox: [delegateTask],
      pendingDrainSeqs: [30],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 "Done"', output: 'connect EPERM' },
      ],
      isDelegate: true,
      issueId: 'I3748',
      replyText: 'Tried to update issue',
    });
    assert.equal(failedIssueSay.triggered, true);
    assert.equal(failedIssueSay.reason, 'writeback_delivery_failed');
    assert.equal(failedIssueSay.alerts?.[0]?.targetActorId, 'agent1');
    assert.equal(failedIssueSay.failedWriteback?.failedIssueSayCount, 1);

    // Positive 2: delegate worker fails ctx issue say AND runs ctx post --to parent --end -> STILL alerts parent!
    const failedIssueSayAfterPost = evaluateZeroDeliveryGuard({
      actor: delegateWorker,
      turnId: 't-del-2',
      peekedInbox: [delegateTask],
      pendingDrainSeqs: [30],
      sentDuringTurn: [{ targetActorId: 'agent1', kind: 'message', refId: null }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 "Done"', output: 'connect EPERM' },
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx post --to parent --end "Done"', output: 'posted' },
      ],
      isDelegate: true,
      endedByPost: true,
      issueId: 'I3748',
    });
    assert.equal(failedIssueSayAfterPost.triggered, true, 'ctx post --to parent MUST NOT swallow failed ctx issue say');
    assert.equal(failedIssueSayAfterPost.alerts?.[0]?.targetActorId, 'agent1');

    // Negative control 1: normal delegate worker with test error (not writeback) -> MUST NOT trigger
    const normalDelegateWithTestErr = evaluateZeroDeliveryGuard({
      actor: delegateWorker,
      turnId: 't-del-normal',
      peekedInbox: [delegateTask],
      pendingDrainSeqs: [30],
      sentDuringTurn: [],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'npm test', output: '1 failing' },
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'npm test', output: 'all passing' },
      ],
      isDelegate: true,
      issueId: 'I3748',
      replyText: 'Fixed and all tests pass',
    });
    assert.equal(normalDelegateWithTestErr.triggered, false, 'normal delegate exit without writeback failure MUST NOT alert');

    // Negative control 2: retried ctx issue say succeeded -> MUST NOT trigger
    const recoveredIssueSay = evaluateZeroDeliveryGuard({
      actor: delegateWorker,
      turnId: 't-del-recovered',
      peekedInbox: [delegateTask],
      pendingDrainSeqs: [30],
      sentDuringTurn: [{ targetActorId: 'agent1', kind: 'issue_say', refId: 'I3748' }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 "Done"', output: 'transient' },
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue say I3748 "Done"', output: 'said on I3748' },
      ],
      isDelegate: true,
      issueId: 'I3748',
    });
    assert.equal(recoveredIssueSay.triggered, false);
  });

  it('Blind spot 4 (mixed delivery): evaluates failed writebacks per target (main chat vs specific issue_say:<Ixxxx>) without cross-target masking or retry false positives', () => {
    const ownerMsg = makeInbox({ seq: 40, targetActorId: 'agent1', senderId: 'user', kind: 'user' });

    // 1. Main chat succeeded + direct issue question still unanswered -> MUST trigger alert
    const mainChatPlusFailedIssueSay = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-mixed-1',
      peekedInbox: [ownerMsg, { ...ownerMsg, seq: 41, kind: 'issue_say', refId: 'I3748' }],
      pendingDrainSeqs: [40, 41],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'message', refId: null }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx post --to user "主聊已回复"', output: 'posted' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 reply --to user', output: 'connect EPERM' },
      ],
      issueId: 'I3748',
    });
    assert.equal(mainChatPlusFailedIssueSay.triggered, true, 'main-chat delivery MUST NOT mask failed ctx issue say I3748 --to user');
    assert.equal(mainChatPlusFailedIssueSay.reason, 'writeback_delivery_failed');
    assert.equal(mainChatPlusFailedIssueSay.alerts?.[0]?.targetActorId, 'user');
    assert.deepEqual(mainChatPlusFailedIssueSay.failedWriteback?.failedIssueSayTargets, [
      { issueId: 'I3748', toScope: 'user' },
    ]);

    // 2. Other issue succeeded + target issue ctx issue say --to user failed -> MUST trigger alert
    const otherIssuePlusFailedIssueSay = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-mixed-2',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [40],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'issue_say', refId: 'I2222' }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue say I2222 "done" --to user', output: 'said on I2222' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 reply --to user', output: 'connect EPERM' },
      ],
      issueId: 'I3748',
    });
    assert.equal(otherIssuePlusFailedIssueSay.triggered, true, 'issue_say on I2222 MUST NOT mask failed ctx issue say on I3748');
    assert.equal(otherIssuePlusFailedIssueSay.reason, 'writeback_delivery_failed');
    assert.equal(otherIssuePlusFailedIssueSay.alerts?.[0]?.targetActorId, 'user');

    // 3. Flag-before-id parsing: ctx issue say --to user <id> "see <other>" failed while other issue succeeded -> MUST trigger alert
    const flagsBeforeIdFailed = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-mixed-2b',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [40],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'issue_say', refId: 'I2222' }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say --to user I3748 "see I2222"', output: 'connect EPERM' },
      ],
      issueId: 'I3748',
    });
    assert.equal(flagsBeforeIdFailed.triggered, true);
    assert.equal(flagsBeforeIdFailed.reason, 'writeback_delivery_failed');
    assert.deepEqual(flagsBeforeIdFailed.failedWriteback?.failedIssueSayTargets, [
      { issueId: 'I3748', toScope: 'user' },
    ]);

    // 4. ctx issue say --to user failed first, then retried and succeeded on the same issue -> MUST NOT false-positive
    const sameIssueRetriedSuccess = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-mixed-3',
      peekedInbox: [{ ...ownerMsg, kind: 'issue_say', refId: 'I3748' }],
      pendingDrainSeqs: [40],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'issue_say', refId: 'I3748' }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 reply --to user', output: 'transient socket error' },
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue say I3748 reply --to user', output: 'said on I3748' },
      ],
      issueId: 'I3748',
    });
    assert.equal(sameIssueRetriedSuccess.triggered, false, 'retried ctx issue say on same I3748 MUST NOT false-positive');

    // 5. Issue reply succeeded + main chat ctx post --to user failed -> MUST trigger alert
    const issueSayPlusFailedUserPost = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-mixed-4',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [40],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'issue_say', refId: 'I3748' }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue say I3748 "工单已更新" --to user', output: 'said on I3748' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --to user "主聊同步"', output: 'connect EPERM' },
      ],
      issueId: 'I3748',
    });
    assert.equal(issueSayPlusFailedUserPost.triggered, true, 'issue_say on I3748 MUST NOT mask failed main-chat ctx post --to user');
    assert.equal(issueSayPlusFailedUserPost.reason, 'writeback_delivery_failed');
    assert.equal(issueSayPlusFailedUserPost.alerts?.[0]?.targetActorId, 'user');

    // 6. Negative control: main chat succeeded + internal-only ctx issue say / ctx post to worker failed -> MUST NOT spam Owner
    const mainChatPlusInternalIssueSayErr = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-mixed-neg-internal-say',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [40],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'message', refId: null }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx post --to user "已收到"', output: 'posted' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 --to del-model-1 "internal note"', output: 'FAILED_PRECONDITION' },
      ],
      issueId: 'I3748',
    });
    assert.equal(mainChatPlusInternalIssueSayErr.triggered, false, 'internal-only ctx issue say --to worker failure MUST NOT false-positive after user delivery');

    const mainChatPlusInternalPostErr = evaluateZeroDeliveryGuard({
      actor: rootActor,
      turnId: 't-mixed-neg-internal-post',
      peekedInbox: [ownerMsg],
      pendingDrainSeqs: [40],
      sentDuringTurn: [{ targetActorId: 'user', kind: 'message', refId: null }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx post --to user "已收到"', output: 'posted' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx post --to del-model-1 "follow up"', output: 'FAILED_PRECONDITION' },
      ],
      issueId: 'I3748',
    });
    assert.equal(mainChatPlusInternalPostErr.triggered, false, 'internal-only ctx post --to worker failure MUST NOT false-positive after user delivery');

    // 7. Delegate worker: one issue succeeded + target issue failed -> MUST still alert parent
    const delegateTask = makeInbox({ seq: 41, targetActorId: 'del-model-1', senderId: 'agent1', kind: 'delegate', refId: 'I3748' });
    const delegateOtherIssuePlusFailed = evaluateZeroDeliveryGuard({
      actor: delegateWorker,
      turnId: 't-mixed-del-1',
      peekedInbox: [delegateTask],
      pendingDrainSeqs: [41],
      sentDuringTurn: [{ targetActorId: 'agent1', kind: 'issue_say', refId: 'I2222' }],
      pendingOutboundInbox: [],
      toolErrorCount: 1,
      toolSteps: [
        { kind: 'tool', status: 'done', toolName: 'bash', detail: 'ctx issue say I2222 "done"', output: 'said on I2222' },
        { kind: 'tool', status: 'error', toolName: 'bash', detail: 'ctx issue say I3748 "done"', output: 'connect EPERM' },
      ],
      isDelegate: true,
      issueId: 'I3748',
    });
    assert.equal(delegateOtherIssuePlusFailed.triggered, true, 'delegate issue_say on I2222 MUST NOT mask failed issue_say on I3748');
    assert.equal(delegateOtherIssuePlusFailed.reason, 'writeback_delivery_failed');
    assert.equal(delegateOtherIssuePlusFailed.alerts?.[0]?.targetActorId, 'agent1');
  });

  it('T6 E2E (isolated Kernel + runTurnLoop): surfaces alerts for root non-Owner writeback error, root masked post failure, and delegate ctx issue say failure', async () => {
    const tmp = makeTmpDir('leaf-i3748-g4-e2e-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const admin = new KernelClient(socketPath);
    const boundary = new BoundaryClient(socketPath);
    let store: ReadOnlyLocalStore | null = null;

    try {
      store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      await admin.connect();
      await boundary.connect();

      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', model: 'agy-cli/test', workDir: tmp },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'del-w1', kind: 'worker', name: 'DelWorker', parentId: 'root', status: 'idle', model: 'delegate:codex', workDir: tmp },
      });
      await admin.request({
        op: 'issue.create',
        issue: { id: 'I3748', num: 3748, title: 'G4 E2E', createdBy: 'user', assigneeId: 'root' },
      });

      // Scenario 1: root woken by worker report -> ctx post --to user fails -> MUST emit alert to user
      const nonOwnerDriver = makeStubDriver('agy-stream-json', async () =>
        makeStubSpi({
          driverId: 'agy-stream-json',
          externalSessionId: 'sess-g4-nonowner',
          onPrompt({ inputId, emit, nextSeq }) {
            queueMicrotask(() => {
              emit({ kind: 'frame', sessionId: 'sess-g4-nonowner', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/turn_started', native: {}, events: [{ type: 'turn_started', inputId }] });
              emit({ kind: 'frame', sessionId: 'sess-g4-nonowner', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/tool_start', native: {}, events: [{ type: 'tool_started', callId: 'c1', toolName: 'bash', input: { raw: { command: 'ctx post --to user "Worker done"' } } }] });
              emit({ kind: 'frame', sessionId: 'sess-g4-nonowner', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/tool_end', native: {}, events: [{ type: 'tool_ended', callId: 'c1', toolName: 'bash', output: { raw: { stderr: 'connect EPERM /run/leaf-ctx/p.sock' }, isError: true } }] });
              emit({ kind: 'frame', sessionId: 'sess-g4-nonowner', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/result', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'Unable to send user update' }] });
            });
            return { ok: true };
          },
        }),
      );
      const nonOwnerReg = new HarnessDriverRegistry();
      nonOwnerReg.register(nonOwnerDriver);
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'del-w1', kind: 'message', readUrgency: 'now', payload: { text: 'Worker finished task' } },
      });
      await runTurnLoop({
        actorId: 'root',
        sessionId: 'sess-g4-1',
        dbPath,
        tracesDir,
        socketPath,
        existingStore: store, existingClient: boundary,
        harnessRegistry: nonOwnerReg,
        env: { ...process.env, HOME: tmp },
      });

      // Scenario 2: root handles Owner message, posts internal delegate, then ctx post --to user fails -> MUST emit alert to user
      const maskedDriver = makeStubDriver('agy-stream-json', async () =>
        makeStubSpi({
          driverId: 'agy-stream-json',
          externalSessionId: 'sess-g4-masked',
          async onPrompt({ inputId, emit, nextSeq }) {
            // Simulate internal ctx delegate succeeding during the turn
            await admin.request({
              op: 'inbox.post',
              message: { targetActorId: 'del-w1', senderId: 'root', kind: 'delegate', refId: 'I3748', readUrgency: 'now', payload: { goal: 'subtask' } },
            });
            queueMicrotask(() => {
              emit({ kind: 'frame', sessionId: 'sess-g4-masked', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/turn_started', native: {}, events: [{ type: 'turn_started', inputId }] });
              emit({ kind: 'frame', sessionId: 'sess-g4-masked', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/tool_start', native: {}, events: [{ type: 'tool_started', callId: 'c2', toolName: 'bash', input: { raw: { command: 'ctx post --to user "On it"' } } }] });
              emit({ kind: 'frame', sessionId: 'sess-g4-masked', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/tool_end', native: {}, events: [{ type: 'tool_ended', callId: 'c2', toolName: 'bash', output: { raw: { stderr: 'connect EPERM' }, isError: true } }] });
              emit({ kind: 'frame', sessionId: 'sess-g4-masked', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/result', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'Delegated to worker' }] });
            });
            return { ok: true };
          },
        }),
      );
      const maskedReg = new HarnessDriverRegistry();
      maskedReg.register(maskedDriver);
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'Please handle I3748' } },
      });
      await runTurnLoop({
        actorId: 'root',
        sessionId: 'sess-g4-2',
        dbPath,
        tracesDir,
        socketPath,
        existingStore: store, existingClient: boundary,
        harnessRegistry: maskedReg,
        env: { ...process.env, HOME: tmp },
      });

      // Scenario 3: delegate:codex worker runs ctx issue say -> fails with EPERM, exits 0 -> MUST emit alert to parent ('root')
      const delegateTurnSummary = await runTurnLoop({
        actorId: 'del-w1',
        sessionId: 'sess-g4-3',
        dbPath,
        tracesDir,
        socketPath,
        existingStore: store, existingClient: boundary,
        delegateExecutor: {
          async runDelegate(_req, onEvent) {
            onEvent?.({ type: 'tool_started', callId: 'd1', toolName: 'bash', input: { raw: { command: 'ctx issue say I3748 "Fixed"' } } });
            onEvent?.({ type: 'tool_ended', callId: 'd1', toolName: 'bash', output: { raw: { stderr: 'connect EPERM' }, isError: true } });
            return { exitCode: 0, text: 'Completed code edits, failed to comment on issue' };
          },
        },
        env: { ...process.env, HOME: tmp },
      });
      assert.equal(delegateTurnSummary.status, 'completed');

      // Scenario 4 (Negative control): clean non-Owner root turn (no errors, empty return) -> MUST NOT alert
      const cleanRootDriver = makeStubDriver('agy-stream-json', async () =>
        makeStubSpi({
          driverId: 'agy-stream-json',
          externalSessionId: 'sess-g4-clean-root',
          onPrompt({ inputId, emit, nextSeq }) {
            queueMicrotask(() => {
              emit({ kind: 'frame', sessionId: 'sess-g4-clean-root', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/turn_started', native: {}, events: [{ type: 'turn_started', inputId }] });
              emit({ kind: 'frame', sessionId: 'sess-g4-clean-root', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), frameType: 'agy/result', native: {}, events: [{ type: 'turn_ended', outcome: 'completed', finalText: '' }] });
            });
            return { ok: true };
          },
        }),
      );
      const cleanRootReg = new HarnessDriverRegistry();
      cleanRootReg.register(cleanRootDriver);
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'root', senderId: 'del-w1', kind: 'message', readUrgency: 'now', payload: { text: 'FYI heartbeat' } },
      });
      await runTurnLoop({
        actorId: 'root',
        sessionId: 'sess-g4-4',
        dbPath,
        tracesDir,
        socketPath,
        existingStore: store, existingClient: boundary,
        harnessRegistry: cleanRootReg,
        env: { ...process.env, HOME: tmp },
      });

      // Scenario 5 (Negative control): normal clean delegate:codex turn -> plain message to parent, ZERO alert
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-w1', senderId: 'root', kind: 'delegate', refId: 'I3748', readUrgency: 'now', payload: { goal: 'clean task' } },
      });
      const cleanDelSummary = await runTurnLoop({
        actorId: 'del-w1',
        sessionId: 'sess-g4-5',
        dbPath,
        tracesDir,
        socketPath,
        existingStore: store, existingClient: boundary,
        delegateExecutor: {
          async runDelegate(_req, onEvent) {
            onEvent?.({ type: 'tool_started', callId: 'd2', toolName: 'bash', input: { raw: { command: 'npm test' } } });
            onEvent?.({ type: 'tool_ended', callId: 'd2', toolName: 'bash', output: { raw: { stdout: 'ok' }, isError: false } });
            return { exitCode: 0, text: 'Clean delegate report' };
          },
        },
        env: { ...process.env, HOME: tmp },
      });
      assert.equal(cleanDelSummary.status, 'completed');

      const db = openKernelDb(dbPath);
      try {
        const userAlerts = db.raw
          .prepare(`SELECT kind, sender_id, payload FROM inbox WHERE target_actor_id = 'user' AND payload LIKE '%turn.zero_delivery_guard%' ORDER BY seq ASC`)
          .all() as Array<{ kind: string; sender_id: string; payload: string }>;
        assert.equal(userAlerts.length, 2, 'Expected strictly 2 user alerts (Scenario 1 + Scenario 2; Scenario 4 clean empty return MUST NOT alert)');
        assert.equal((JSON.parse(userAlerts[0]!.payload) as { reason?: string }).reason, 'zero_delivery_after_tool_error');
        assert.equal((JSON.parse(userAlerts[1]!.payload) as { reason?: string }).reason, 'writeback_delivery_failed');

        const delegateAlerts = db.raw
          .prepare(`SELECT kind, sender_id, payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'del-w1' AND kind = 'alert' AND payload LIKE '%turn.zero_delivery_guard%'`)
          .all() as Array<{ kind: string; sender_id: string; payload: string }>;
        assert.equal(delegateAlerts.length, 1, 'Expected strictly 1 explicit alert to parent (Scenario 3 only; Scenario 5 clean delegate MUST NOT alert)');
        const delPayload = JSON.parse(delegateAlerts[0]!.payload) as {
          reason?: string;
          failedWriteback?: { failedIssueSayCount?: number };
        };
        assert.equal(delPayload.reason, 'writeback_delivery_failed');
        assert.equal(delPayload.failedWriteback?.failedIssueSayCount, 1);

        // Also ensure no duplicate plain message fallback was emitted alongside the delegate alert
        const delegatePlainMsgs = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'del-w1' AND kind = 'message' AND payload LIKE '%Completed code edits%'`)
          .get() as { cnt: number };
        assert.equal(delegatePlainMsgs.cnt, 0, 'Alert replaces duplicate plain fallback message for delegate writeback failure');

        // Scenario 5 clean delegate turn MUST still deliver its plain message to parent
        const cleanDelMsgs = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'del-w1' AND kind = 'message' AND payload LIKE '%Clean delegate report%'`)
          .get() as { cnt: number };
        assert.equal(cleanDelMsgs.cnt, 1, 'Clean delegate turn MUST deliver normal message to parent');
      } finally {
        db.close();
      }
    } finally {
      await boundary.close().catch(() => {});
      await admin.close().catch(() => {});
      store?.close();
      await kernel.stop().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('immediate exhaustion & parent escalation for unpooled / all-expired auth_required (no 60s infinite spin)', () => {
  const tempDirs: string[] = [];

  function makeTmpDir(prefix: string): string {
    const dir = makeBaseTmpDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  function makeSlotProfiles(rootDir: string, ids: readonly string[]): RuntimeProfile[] {
    return ids.map((id, idx) => {
      const seed = path.join(rootDir, `seed-${id}`);
      fs.mkdirSync(path.join(seed, '.cfg'), { recursive: true });
      fs.writeFileSync(path.join(seed, '.cfg', 'session.json'), JSON.stringify({ slot: id }));
      return {
        id,
        agentType: 'agy',
        enabled: true,
        seedHomeDir: seed,
        credentialSyncPaths: ['.cfg/session.json'],
        upstreamProxyUrl: `http://127.0.0.${idx + 1}:1990${idx + 1}`,
        maxConcurrency: 4,
        weight: 1,
      };
    });
  }

  async function startRealKernel(prefix: string) {
    const tmpDir = makeTmpDir(prefix);
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const cleanup = async () => {
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close().catch(() => {});
      kdb.close();
    };
    return { tmpDir, dbPath, tracesDir, sockPath, kdb, server, kClient, client, store, cleanup };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('1. unpooled CLI (runtimeLease === null, delegate:devin): records attempt 1, emits deduplicated user alert, exhausts on attempt 1, drains inbox, and alerts parent (no 60s infinite spin)', async () => {
    const env = await startRealKernel('leaf-i3764-unpooled-devin-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'issue.create',
        issue: { id: 'I3764', num: 3764, title: 'Fix auth_required spin', status: 'doing', assigneeId: 'agent1' },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-devin-unpooled',
          kind: 'worker',
          name: 'DevinWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:devin/gpt-6-3',
          workDir: env.tmpDir,
          issueId: 'I3764',
        },
      });
      const posted = await env.kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-devin-unpooled',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I3764',
          payload: { goal: 'run unpooled devin task' },
        },
      });

      const runDevinAttempt = async (turnIdx: number) => {
        const turnId = `t-devin-${turnIdx}`;
        const acq = await env.client.acquireTurn('del-devin-unpooled', turnId);
        assert.equal(acq.ok, true);
        if (!acq.ok) throw new Error('acquire failed');
        const res = await runDelegateTurn({
          actor: env.store.actors.get('del-devin-unpooled')!,
          peekedInbox: env.store.inbox.peek('del-devin-unpooled'),
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: `s-devin-${turnIdx}`,
          turnId,
          leaseEpoch: acq.leaseEpoch,
          kernelAttemptNum: acq.attemptNum,
          kernelSeqPriorAttempts: acq.seqPriorAttempts,
          kernelPriorRetry: acq.priorRetry ? {
            attempt: acq.priorRetry.attempt,
            maxAttempts: acq.priorRetry.maxAttempts,
            inboxSeqs: acq.priorRetry.inboxSeqs,
            seqAttempts: acq.priorRetry.seqAttempts,
            perSeqPrior: acq.priorRetry.perSeqPrior,
            reason: acq.priorRetry.reason,
            interrupted: acq.priorRetry.interrupted,
            exhausted: acq.priorRetry.exhausted,
            errorSignature: acq.priorRetry.errorSignature,
            consecutiveSameErrorCount: acq.priorRetry.consecutiveSameErrorCount,
            hadProgress: acq.priorRetry.hadProgress,
            ts: acq.priorRetry.ts ?? 0,
          } : null,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, 'del-devin-unpooled', turnId),
          // Explicitly NO runtimeRegistry -> runtimeLease === null!
          delegateExecutor: {
            async runDelegate(_req: DelegateExecutionRequest) {
              return {
                exitCode: 1,
                text: '',
                stderr: "Error: authentication required. Run 'devin' to log in, then retry.\n",
                durationMs: 18,
              };
            },
          },
          env: {},
        });
        await env.client.releaseTurn('del-devin-unpooled', turnId, acq.leaseEpoch);
        return res;
      };

      // Attempt 1: immediate exhaustion (NOT 'released' infinite spin), records messages_meta, emits deduplicated user alert
      const r1 = await runDevinAttempt(1);
      assert.equal(r1.status, 'failed');
      assert.equal(r1.reason, 'delegate_auth_required:devin');
      assert.equal(r1.retryAttempt, 1);
      assert.equal(r1.retryExhausted, true);
      assert.equal(r1.retryAfterMs, undefined);
      assert.deepEqual(r1.drainedInboxSeqs, [posted.inboxSeq]);

      const attempt1Row = env.kdb.raw
        .prepare(`SELECT status, failure_reason FROM turn_attempts WHERE actor_id = ? AND turn_id = ?`)
        .get('del-devin-unpooled', 't-devin-1') as { status: string; failure_reason: string | null };
      assert.equal(attempt1Row.status, 'exhausted');
      assert.equal(attempt1Row.failure_reason, 'delegate_auth_required:devin');

      const msgCountAfter1 = (env.kdb.raw
        .prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE actor_id = ?`)
        .get('del-devin-unpooled') as { c: number }).c;
      assert.ok(msgCountAfter1 >= 1, 'unpooled auth failure must persist diagnostic record in messages_meta');

      const userAlerts1 = env.store.inbox
        .peek('user', 20)
        .filter((m) => m.payload.event === 'runner.runtime.auth_required');
      assert.equal(userAlerts1.length, 1, 'user must receive 1 deduplicated auth_required alert on attempt 1');
      assert.equal(userAlerts1[0]!.dedupKey, 'runtime_auth_required:devin:standalone');
      assert.equal(userAlerts1[0]!.payload.remainingHealthy, 0);
      assert.match(String(userAlerts1[0]!.payload.text), /devin/);



      // Pending inbox is now EMPTY -> worker can NEVER enter 60s infinite spin!
      assert.equal(env.store.inbox.peek('del-devin-unpooled', 10).length, 0);

      // Parent receives deduplicated escalation alert with exact auth reason & CLI stderr detail
      const parentAlerts = env.store.inbox
        .peek('agent1', 20)
        .filter((m) => m.kind === 'alert' && m.payload.event === 'turn.retry_exhausted');
      assert.equal(parentAlerts.length, 1);
      assert.equal(parentAlerts[0]!.dedupKey, `turn_retry_exhausted:del-devin-unpooled:${posted.inboxSeq}`);
      assert.equal(parentAlerts[0]!.payload.reason, 'delegate_auth_required:devin');
      assert.equal(parentAlerts[0]!.payload.circuitBreakerTripped, undefined);
      assert.match(String(parentAlerts[0]!.payload.detail ?? ''), /authentication required/i);

      // User alert stays deduplicated (still strictly 1 undrained alert, zero spam)
      const userAlerts2 = env.store.inbox
        .peek('user', 20)
        .filter((m) => m.payload.event === 'runner.runtime.auth_required');
      assert.equal(userAlerts2.length, 1);
    } finally {
      await env.cleanup();
    }
  });

  it('headerless 429s get the retry schedule and billing exhaustion is held without retries', async () => {
    const env = await startRealKernel('leaf-quota-billing-settlement-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'issue.create',
        issue: { id: ['I', '5866'].join(''), num: 5866, title: 'quota settlement test', status: 'doing', assigneeId: 'agent1' },
      });
      for (const [actorId, stderr] of [
        ['del-headerless-429', 'HTTP 429 Too Many Requests'],
        ['del-billing-402', 'HTTP 402 Payment required: credit balance is too low'],
      ] as const) {
        await env.kClient.request({
          op: 'actor.upsert',
          actor: { id: actorId, kind: 'worker', name: actorId, parentId: 'agent1', status: 'idle', model: 'delegate:agy/gemini-4-neon', workDir: env.tmpDir },
        });
        await env.kClient.request({
          op: 'inbox.post',
          message: { targetActorId: actorId, senderId: 'agent1', kind: 'delegate', refId: ['I', '5866'].join(''), payload: { goal: 'exercise quota settlement' } },
        });
        const turnId = `t-${actorId}`;
        const acq = await env.client.acquireTurn(actorId, turnId);
        assert.equal(acq.ok, true);
        if (!acq.ok) throw new Error('acquire failed');
        const result = await runDelegateTurn({
          actor: env.store.actors.get(actorId)!,
          peekedInbox: env.store.inbox.peek(actorId),
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: `s-${actorId}`,
          turnId,
          leaseEpoch: acq.leaseEpoch,
          kernelAttemptNum: acq.attemptNum,
          kernelSeqPriorAttempts: acq.seqPriorAttempts,
          kernelPriorRetry: null,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, actorId, turnId),
          delegateExecutor: {
            async runDelegate(_req: DelegateExecutionRequest) {
              return { exitCode: 1, text: '', stderr, durationMs: 5 };
            },
          },
          env: {},
        });
        await env.client.releaseTurn(actorId, turnId, acq.leaseEpoch);
        if (actorId === 'del-headerless-429') {
          assert.equal(result.reason, 'delegate_rate_limited_429:agy');
          assert.equal(result.drainedInboxSeqs.length, 0);
          assert.ok((result.retryAfterMs ?? 0) >= 5_000, 'headerless 429 must never release with a zero delay');
          assert.ok((result.quarantinedBackoffMs ?? 0) >= 5_000);
          assert.equal(env.store.inbox.peek(actorId, 10).length, 1);
        } else {
          assert.equal(result.reason, 'billing_required:agy');
          assert.equal(result.retryAttempt, undefined, 'billing must not spend turn retries');
          assert.equal(result.retryAfterMs, undefined);
          assert.equal(result.drainedInboxSeqs.length, 0);
          assert.equal(result.billingHeld, 'billing_required:agy');
          assert.equal(env.store.inbox.peek(actorId, 10).length, 1);
          const alert = env.store.inbox.peek('agent1', 10).find((m) => m.payload.event === 'runner.actor.billing_held');
          assert.ok(alert);
          assert.match(String(alert?.payload.text ?? ''), /余额|账单/);
        }
      }
    } finally {
      await env.cleanup();
    }
  });

  it('2. unpooled native CLI (runtimeLease === null) with explicit auth required: treated as non-transient auth failure, exhausts at attempt 1, never trips 403 halt', async () => {
    const env = await startRealKernel('leaf-i3764-unpooled-native-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-3', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-native-standalone',
          kind: 'worker',
          name: 'StandaloneNative',
          parentId: 'agent1',
          status: 'idle',
          model: 'agy/gemini-3',
          workDir: env.tmpDir,
        },
      });
      const posted = await env.kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-native-standalone',
          senderId: 'user',
          kind: 'user',
          payload: { text: 'standalone native auth failure' },
        },
      });

      const runNative = async (turnIdx: number) => {
        const turnId = `t-nat-${turnIdx}`;
        const acq = await env.client.acquireTurn('w-native-standalone', turnId);
        assert.equal(acq.ok, true);
        if (!acq.ok) throw new Error('acquire failed');
        const res = await runAgyCliTurn({
          actor: env.store.actors.get('w-native-standalone')!,
          peekedInbox: env.store.inbox.peek('w-native-standalone'),
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: `s-nat-${turnIdx}`,
          turnId,
          leaseEpoch: acq.leaseEpoch,
          kernelAttemptNum: acq.attemptNum,
          kernelSeqPriorAttempts: acq.seqPriorAttempts,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, 'w-native-standalone', turnId),
          executor: async (_req: AgyCliExecRequest) => ({
            exitCode: 1,
            stderr: "Error: authentication required. Run 'agy' to log in, then retry.\n",
            durationMs: 12,
          }),
          env: {},
        });
        await env.client.releaseTurn('w-native-standalone', turnId, acq.leaseEpoch);
        return res;
      };

      const r1 = await runNative(1);
      assert.equal(r1.status, 'failed');
      assert.equal(r1.reason, 'agy_cli_auth_required');
      assert.equal(r1.retryAttempt, 1);
      assert.equal(r1.retryExhausted, true);
      assert.equal(r1.retryAfterMs, undefined);
      assert.deepEqual(r1.drainedInboxSeqs, [posted.inboxSeq]);
      assert.equal(env.store.inbox.peek('w-native-standalone', 10).length, 0);
      assert.notEqual((await env.client.getEngineStatus('pool:agy')).state, 'halted_fatal');

      const parentAlerts = env.store.inbox
        .peek('agent1', 20)
        .filter((m) => m.kind === 'alert' && m.payload.event === 'turn.retry_exhausted');
      assert.equal(parentAlerts.length, 1);
      assert.equal(parentAlerts[0]!.payload.reason, 'agy_cli_auth_required');
    } finally {
      await env.cleanup();
    }
  });

  it('3. multi-slot pool: preserves 0-retry seamless single-slot failover when backup slot is healthy, and bounds/drains when all slots become auth_required (post-exec -> pre-acquire)', async () => {
    const env = await startRealKernel('leaf-i3764-pool-all-auth-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-3', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'issue.create',
        issue: { id: 'I3764', num: 3764, title: 'Pool auth failover & exhaustion', status: 'doing', assigneeId: 'agent1' },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-pool',
          kind: 'worker',
          name: 'AgyPoolWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy',
          workDir: env.tmpDir,
          issueId: 'I3764',
        },
      });

      const profiles = makeSlotProfiles(env.tmpDir, ['slot-a', 'slot-b']);
      let nowMs = 1_760_000_000_000;
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: env.tmpDir,
        now: () => nowMs,
      });

      const runPoolTurn = async (turnIdx: number, failSlots: ReadonlySet<string>) => {
        const turnId = `t-pool-${turnIdx}`;
        const acq = await env.client.acquireTurn('del-sim-pool', turnId);
        assert.equal(acq.ok, true);
        if (!acq.ok) throw new Error('acquire failed');
        const executedOn: string[] = [];
        const res = await runDelegateTurn({
          actor: env.store.actors.get('del-sim-pool')!,
          peekedInbox: env.store.inbox.peek('del-sim-pool'),
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: `s-pool-${turnIdx}`,
          turnId,
          leaseEpoch: acq.leaseEpoch,
          kernelAttemptNum: acq.attemptNum,
          kernelSeqPriorAttempts: acq.seqPriorAttempts,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, 'del-sim-pool', turnId),
          runtimeRegistry: registry,
          delegateExecutor: {
            async runDelegate(req: DelegateExecutionRequest) {
              const rtId = req.runtimeId ?? 'unknown';
              executedOn.push(rtId);
              if (failSlots.has(rtId)) {
                return {
                  exitCode: 1,
                  text: '',
                  stderr: "Error: authentication required. Run 'agy' to log in, then retry.\n",
                  durationMs: 10,
                };
              }
              return { exitCode: 0, text: `ok on ${rtId}`, stderr: '', durationMs: 20 };
            },
          },
          env: {},
        });
        await env.client.releaseTurn('del-sim-pool', turnId, acq.leaseEpoch);
        return { res, executedOn };
      };

      // (a) Single-slot failover: slot-a fails auth, slot-b is healthy -> seamless in-turn failover, 0 retries burned!
      await env.kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-pool', senderId: 'agent1', kind: 'delegate', refId: 'I3764', payload: { goal: 'task 1 failover' } },
      });
      const failover = await runPoolTurn(1, new Set(['slot-a']));
      assert.equal(failover.res.status, 'completed');
      assert.equal(failover.res.retryAttempt, undefined, 'healthy single-slot failover must burn 0 turn retries');
      assert.deepEqual(failover.executedOn, ['slot-a', 'slot-b']);
      assert.equal(registry.getSnapshots('agy', nowMs).find((s) => s.profile.id === 'slot-a')?.state, 'auth_required');
      assert.equal(registry.getSnapshots('agy', nowMs).find((s) => s.profile.id === 'slot-b')?.state, 'active');

      // (b) Now slot-b ALSO expires -> zero healthy failover slots left!
      const task2 = await env.kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-pool', senderId: 'agent1', kind: 'delegate', refId: 'I3764', payload: { goal: 'task 2 all expired' } },
      });


      const allAuth1 = await runPoolTurn(2, new Set(['slot-a', 'slot-b']));
      assert.deepEqual(allAuth1.executedOn, ['slot-b']);
      assert.equal(allAuth1.res.status, 'failed');
      assert.equal(allAuth1.res.reason, 'delegate_auth_required:agy');
      assert.equal(allAuth1.res.retryAttempt, 1);
      assert.equal(allAuth1.res.retryExhausted, true);
      assert.deepEqual(allAuth1.res.drainedInboxSeqs, [task2.inboxSeq]);
      assert.equal(allAuth1.res.retryAfterMs, undefined);
      assert.equal(registry.getSnapshots('agy', nowMs).find((s) => s.profile.id === 'slot-b')?.state, 'auth_required');

      // A new message arriving after quarantine must also stop without spawning a CLI.
      const task3 = await env.kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-pool', senderId: 'agent1', kind: 'delegate', refId: 'I3764', payload: { goal: 'task 3' } },
      });
      const allAuth2 = await runPoolTurn(3, new Set(['slot-a', 'slot-b']));
      assert.deepEqual(allAuth2.executedOn, []);
      assert.equal(allAuth2.res.retryAttempt, 1);
      assert.equal(allAuth2.res.retryExhausted, true);
      assert.equal(allAuth2.res.retryAfterMs, undefined);
      assert.deepEqual(allAuth2.res.drainedInboxSeqs, [task3.inboxSeq]);
      assert.equal(env.store.inbox.peek('del-sim-pool', 10).length, 0);

      const parentAlerts = env.store.inbox
        .peek('agent1', 20)
        .filter((m) => m.kind === 'alert' && m.payload.event === 'turn.retry_exhausted');
      assert.equal(parentAlerts.length, 2);
      assert.equal(parentAlerts[0]!.payload.reason, 'delegate_auth_required:agy');
      assert.deepEqual(parentAlerts[0]!.payload.inboxSeqs, [task2.inboxSeq]);

      const attemptStatuses = env.kdb.raw
        .prepare(`SELECT turn_id, status FROM turn_attempts WHERE actor_id = ? AND turn_id IN ('t-pool-2', 't-pool-3') ORDER BY turn_id ASC`)
        .all('del-sim-pool') as Array<{ turn_id: string; status: string }>;
      assert.deepEqual(
        attemptStatuses.map((r) => ({ turn_id: r.turn_id, status: r.status })),
        [
          { turn_id: 't-pool-2', status: 'exhausted' },
          { turn_id: 't-pool-3', status: 'exhausted' },
        ],
      );
    } finally {
      await env.cleanup();
    }
  });

  it('4. single-slot RuntimeRegistry pool failing auth exhausts cleanly on attempt 1 (no infinite loop)', async () => {
    const env = await startRealKernel('leaf-i3764-single-slot-pool-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-3', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'issue.create',
        issue: { id: 'I3764', num: 3764, title: 'Single slot auth fail', status: 'doing', assigneeId: 'agent1' },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-single',
          kind: 'worker',
          name: 'SingleSlotWorker',
          parentId: 'agent1',
          status: 'idle',
          model: 'delegate:agy',
          workDir: env.tmpDir,
          issueId: 'I3764',
        },
      });
      const posted = await env.kClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'del-sim-single', senderId: 'agent1', kind: 'delegate', refId: 'I3764', payload: { goal: 'single slot auth fail' } },
      });

      const profiles = makeSlotProfiles(env.tmpDir, ['only-slot']);
      let nowMs = 1_760_100_000_000;
      const registry = new RuntimeRegistry({
        profiles,
        policy: new DefaultFirstEnabledPolicy(),
        dataDir: env.tmpDir,
        now: () => nowMs,
      });

      const runOnce = async (idx: number) => {
        const turnId = `t-single-${idx}`;
        const acq = await env.client.acquireTurn('del-sim-single', turnId);
        assert.equal(acq.ok, true);
        if (!acq.ok) throw new Error('acquire failed');
        const res = await runDelegateTurn({
          actor: env.store.actors.get('del-sim-single')!,
          peekedInbox: env.store.inbox.peek('del-sim-single'),
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: `s-single-${idx}`,
          turnId,
          leaseEpoch: acq.leaseEpoch,
          kernelAttemptNum: acq.attemptNum,
          kernelSeqPriorAttempts: acq.seqPriorAttempts,
          reserveCents: 10,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(env.client, 'del-sim-single', turnId),
          runtimeRegistry: registry,
          delegateExecutor: {
            async runDelegate() {
              return { exitCode: 1, text: '', stderr: "Error: authentication required. Run 'agy' to log in, then retry.\n", durationMs: 10 };
            },
          },
          env: {},
        });
        await env.client.releaseTurn('del-sim-single', turnId, acq.leaseEpoch);
        return res;
      };

      const r1 = await runOnce(1);
      assert.equal(r1.status, 'failed');
      assert.equal(r1.retryAttempt, 1);
      assert.equal(r1.retryExhausted, true);
      assert.equal(r1.retryAfterMs, undefined);
      assert.deepEqual(r1.drainedInboxSeqs, [posted.inboxSeq]);
      assert.equal(env.store.inbox.peek('del-sim-single', 10).length, 0);
    } finally {
      await env.cleanup();
    }
  });

  it('5. unit: computeTurnRetryAndDrainDisposition & isRetryableNon429Failure distinguish healthy failover vs unrecoverable slotAuthExpired (fail-closed)', async () => {
    const env = await startRealKernel('leaf-i3764-disp-unit-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'mock/v1', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-unit', kind: 'worker', name: 'UnitWorker', parentId: 'agent1', status: 'idle', model: 'delegate:devin', workDir: env.tmpDir },
      });
      await env.kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-unit', senderId: 'agent1', kind: 'input', payload: { text: 'msg 1' } },
      });
      const peeked = env.store.inbox.peek('w-unit', 10);
      const actor = env.store.actors.get('w-unit')!;
      const retryPolicy = resolveTurnRetryPolicy({ maxAttempts: 3, maxConsecutiveSameErrorAttempts: 2 });

      // Healthy failover slot -> non-retry-burning 'released', preserves inbox
      assert.equal(
        isRetryableNon429Failure({
          accountFatal: null,
          isQuotaOrRateLimit: false,
          isSlotAuthExpired: true,
          hasAuthFailoverSlot: true,
          effectiveInterrupted: false,
          effectiveTimedOut: false,
          exitCode: 1,
          reason: 'delegate_auth_required:agy',
        }),
        false,
      );
      const failoverDisp = computeTurnRetryAndDrainDisposition({
        store: env.store,
        actor,
        peekedInbox: peeked,
        pendingDrainSeqs: peeked.map((i) => i.seq),
        retryPolicy,
        currentAttempt: 1,
        recoverySource: 'harness_turn',
        isQuotaOrRateLimit: false,
        isSlotAuthExpired: true,
        hasAuthFailoverSlot: true,
        effectiveInterrupted: false,
        effectiveTimedOut: false,
        exitCode: 1,
        turnSucceeded: false,
        reason: 'delegate_auth_required:agy',
        hadProgress: false,
      });
      assert.equal(failoverDisp.retryableFailure, false);
      assert.equal(failoverDisp.preserveInbox, true);
      assert.equal(failoverDisp.effectiveDrainInboxSeqs, undefined);
      assert.equal(failoverDisp.turnAttemptSettlement.status, 'released');

      // No healthy failover slot (explicit false OR omitted fail-closed) -> immediate exhaustion, drains on exhaustion!
      for (const hasAuthFailoverSlot of [false, undefined] as const) {
        assert.equal(
          isRetryableNon429Failure({
            accountFatal: null,
            isQuotaOrRateLimit: false,
            isSlotAuthExpired: true,
            ...(hasAuthFailoverSlot !== undefined ? { hasAuthFailoverSlot } : {}),
            effectiveInterrupted: false,
            effectiveTimedOut: false,
            exitCode: 1,
            reason: 'delegate_auth_required:devin',
          }),
          false,
        );
        const exhaustedDisp = computeTurnRetryAndDrainDisposition({
          store: env.store,
          actor,
          peekedInbox: peeked,
          pendingDrainSeqs: peeked.map((i) => i.seq),
          retryPolicy,
          priorRetry: {
            attempt: 1,
            maxAttempts: 3,
            inboxSeqs: peeked.map((i) => i.seq),
            reason: 'delegate_auth_required:devin',
            errorSignature: 'reason=delegate_auth_required:devin',
            consecutiveSameErrorCount: 1,
            hadProgress: false,
            interrupted: false,
            exhausted: false,
            ts: Date.now() - 1000,
          },
          currentAttempt: 2,
          recoverySource: 'harness_turn',
          isQuotaOrRateLimit: false,
          isSlotAuthExpired: true,
          ...(hasAuthFailoverSlot !== undefined ? { hasAuthFailoverSlot } : {}),
          effectiveInterrupted: false,
          effectiveTimedOut: false,
          exitCode: 1,
          turnSucceeded: false,
          reason: 'delegate_auth_required:devin',
          detail: 'delegate_auth_required:devin',
          alertDetail: "Error: authentication required. Run 'devin' to log in.",
          hadProgress: false,
        });
        assert.equal(exhaustedDisp.retryableFailure, false);
        assert.equal(exhaustedDisp.retryExhausted, true);
        assert.equal(exhaustedDisp.retryCircuitBreakerTripped, true);
        assert.equal(exhaustedDisp.preserveInbox, false);
        assert.deepEqual(exhaustedDisp.effectiveDrainInboxSeqs, peeked.map((i) => i.seq));
        assert.equal(exhaustedDisp.turnAttemptSettlement.status, 'exhausted');
        assert.ok(exhaustedDisp.retryExhaustedAlert);
        assert.equal(exhaustedDisp.retryExhaustedAlert?.targetActorId, 'agent1');
      }
    } finally {
      await env.cleanup();
    }
  });
});
