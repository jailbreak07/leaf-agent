import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { settleRunnerTurnSummary, type RunnerTurnState } from '../../cli/src/runner-turn-outcome.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { classifyFailure, type ClassifiedFailure } from '../../harness/src/index.ts';
import { LiveEventPublisher } from '../src/boundary-client.ts';
import { toStructuredTurnFailure } from '../src/harness-turn-executors.ts';
import { runAgyCliTurn, type AgyCliExecRequest } from '../src/harness-turn-runner.ts';
import {
  BoundaryClient,
  classifySlotFailure,
  detectSlotAuthExpiredFailure,
  isAmbiguousAuthTimeoutFailure,
  ReadOnlyLocalStore,
  reconcileKernelAccountFatal,
} from '../src/index.ts';
import { isNetworkOrProxyAuthFailure } from '../src/provider-error-classifier.ts';
import {
  detectDeterministicConfigRejection,
  isRetryableNon429Failure,
  resolveTurnRetryPolicy,
} from '../src/turn-retry-policy.ts';
import { computeTurnRetryAndDrainDisposition } from '../src/turn-settlement-core.ts';
import { makeTmpDir } from './helpers/tmp.ts';

async function startIsolatedKernel(prefix: string) {
  const tmpDir = makeTmpDir(prefix);
  const dbPath = path.join(tmpDir, 'state.db');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  const tracesDir = path.join(tmpDir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const kdb = openKernelDb(dbPath);
  const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, groupCommitMs: 1, idleSweepIntervalMs: 0 });
  await server.start();
  const kClient = new KernelClient(sockPath);
  await kClient.connect();
  const client = new BoundaryClient(sockPath);
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
  return {
    tmpDir,
    tracesDir,
    kClient,
    client,
    store,
    cleanup: async () => {
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close().catch(() => {});
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('distinguish proxy/network auth timeouts from genuine auth_required', () => {
  it('classifies proxy/network/timeout auth request failures as retryable transient/proxy errors, NEVER auth_expired', () => {
    const transientCases: Array<{ label: string; opts: Parameters<typeof classifySlotFailure>[0]; expectedOutcomes: string[] }> = [
      {
        label: 'agy authentication failed or timed out',
        opts: { stderr: 'Error: authentication failed or timed out' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'authentication failed or timed out with AppArmor warning',
        opts: { stderr: 'authentication failed or timed out | stderr: warning: AppArmor restricts unprivileged user namespaces' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'auth refresh timed out',
        opts: { stderr: 'Error: OAuth token refresh timed out after 15000ms' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'ETIMEDOUT during authentication',
        opts: { stderr: 'Error: authentication failed: connect ETIMEDOUT 142.250.1.1:443' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'structured ETIMEDOUT errorCode with auth prose',
        opts: { stderr: 'Error: authentication failed', errorCode: 'ETIMEDOUT' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'ECONNREFUSED to local proxy during auth',
        opts: { stderr: 'Error: authentication failed: connect ECONNREFUSED 127.0.0.1:7890' },
        expectedOutcomes: ['proxy_error'],
      },
      {
        label: 'ECONNRESET during token refresh',
        opts: { stderr: 'Error: authentication failed: read ECONNRESET' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'fetch failed during auth',
        opts: { stderr: 'Error: authentication failed: TypeError: fetch failed' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'socket hang up during auth',
        opts: { stderr: 'Error: authentication failed: socket hang up' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'proxy connect timed out during auth',
        opts: { stderr: 'Error: authentication failed: proxy connect timed out' },
        expectedOutcomes: ['transient_error', 'proxy_error'],
      },
      {
        label: 'proxy unreachable / error during auth',
        opts: { stderr: 'Error: proxy error while refreshing credentials' },
        expectedOutcomes: ['transient_error', 'proxy_error'],
      },
      {
        label: 'socks5 proxy failure during auth',
        opts: { stderr: 'Error: authentication failed: socks5 handshake failed' },
        expectedOutcomes: ['proxy_error', 'transient_error'],
      },
      {
        label: 'DNS ENOTFOUND during auth',
        opts: { stderr: 'Error: authentication failed: getaddrinfo ENOTFOUND oauth2.googleapis.com' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'TLS handshake timeout during auth',
        opts: { stderr: 'Error: auth failed: net/http: TLS handshake timeout' },
        expectedOutcomes: ['transient_error'],
      },
      {
        label: 'HTTP 502 bad gateway during auth refresh',
        opts: { httpStatus: 502, stderr: 'Error: authentication failed: 502 Bad Gateway' },
        expectedOutcomes: ['transient_error'],
      },
    ];

    for (const tc of transientCases) {
      const classified = classifySlotFailure(tc.opts);
      assert.ok(
        tc.expectedOutcomes.includes(classified.outcome),
        `${tc.label}: expected ${tc.expectedOutcomes.join('|')}, got ${classified.outcome} (${classified.errorCode ?? 'no-code'})`,
      );
      assert.notEqual(classified.outcome, 'auth_expired', `${tc.label} must NEVER be auth_expired`);
      assert.equal(isNetworkOrProxyAuthFailure(tc.opts), true, `${tc.label}: isNetworkOrProxyAuthFailure must be true`);

      // Must return null from detectSlotAuthExpiredFailure even when upstream driver tagged failureKind='auth'
      assert.equal(
        detectSlotAuthExpiredFailure({
          exitCode: 1,
          stderr: tc.opts.stderr,
          diagText: tc.opts.text,
          httpStatus: tc.opts.httpStatus,
          errorCode: tc.opts.errorCode,
          failureKind: 'auth',
          toolCallsCount: 0,
        }),
        null,
        `${tc.label}: detectSlotAuthExpiredFailure must return null`,
      );
    }
  });

  it('keeps explicit credential invalidation and missing login as high-confidence auth_expired', () => {
    const hardAuthCases: Array<{ label: string; opts: Parameters<typeof classifySlotFailure>[0]; expectedCode: string }> = [
      {
        label: 'not logged in (codex)',
        opts: { stderr: 'Error: Not logged in. Run `codex login` or set CODEX_API_KEY.' },
        expectedCode: 'AUTH_REQUIRED',
      },
      {
        label: 'generic please log in',
        opts: { stderr: 'Error: please log in to continue.' },
        expectedCode: 'AUTH_REQUIRED',
      },
      {
        label: 'agy authentication required + run agy to log in',
        opts: { stderr: "Error: authentication required. Run 'agy' to log in, then retry." },
        expectedCode: 'AUTH_REQUIRED',
      },
      {
        label: 'OAuth invalid_grant',
        opts: { stderr: 'OAuth error: invalid_grant: Token has been expired or revoked.' },
        expectedCode: 'AUTH_EXPIRED',
      },
      {
        label: 'OAuth refresh_token_reused',
        opts: { stderr: 'Error: refresh_token_reused - please re-authenticate' },
        expectedCode: 'AUTH_EXPIRED',
      },
      {
        label: 'plain unauthorized without network/timeout error',
        opts: { stderr: 'Error: unauthorized' },
        expectedCode: 'AUTH_EXPIRED',
      },
      {
        label: 'plain unauthenticated without network/timeout error',
        opts: { stderr: 'Error: unauthenticated' },
        expectedCode: 'AUTH_EXPIRED',
      },
      {
        label: 'HTTP 401 Unauthorized',
        opts: { httpStatus: 401, stderr: 'HTTP 401 Unauthorized' },
        expectedCode: 'AUTH_EXPIRED',
      },
      {
        label: 'HTTP 401 invalidated oauth token',
        opts: { stderr: 'HTTP 401 Unauthorized: Encountered invalidated oauth token for user' },
        expectedCode: 'AUTH_EXPIRED',
      },
      {
        label: 'gRPC UNAUTHENTICATED token rejected',
        opts: {
          stderr: 'AGY_ERROR: {"short_error":"token rejected","status":"UNAUTHENTICATED","error_code":16,"code_kind":"grpc"}',
        },
        expectedCode: 'AUTH_EXPIRED',
      },
    ];

    for (const tc of hardAuthCases) {
      const classified = classifySlotFailure(tc.opts);
      assert.equal(classified.outcome, 'auth_expired', `${tc.label}: expected auth_expired, got ${classified.outcome}`);
      assert.equal(classified.authConfidence, 'high', `${tc.label}: expected high authConfidence`);
      assert.equal(classified.errorCode, tc.expectedCode, `${tc.label}: unexpected errorCode`);
      assert.equal(isNetworkOrProxyAuthFailure(tc.opts), false, `${tc.label}: must not be network/proxy failure`);

      const detected = detectSlotAuthExpiredFailure({
        exitCode: 1,
        stderr: tc.opts.stderr,
        diagText: tc.opts.text,
        httpStatus: tc.opts.httpStatus,
        errorCode: tc.opts.errorCode,
        toolCallsCount: 0,
      });
      assert.equal(detected?.outcome, 'auth_expired', `${tc.label}: detectSlotAuthExpiredFailure must detect auth_expired`);
    }
  });

  it('handles mixed error scenarios accurately (network-wrapped soft auth vs hard credential revocation)', () => {
    // Mixed A: soft auth wrapper + concrete network/proxy/timeout cause -> retryable transient/proxy, NEVER auth_expired
    const networkWrappedSoftAuth = [
      'Error: unauthorized: request timed out (ETIMEDOUT)',
      'Error: UNAUTHENTICATED: fetch failed (socket hang up)',
      'Error: unauthenticated: proxy connection reset (ECONNRESET)',
      'Error: authentication required (proxy connect timed out)',
      'Error: access_token_expired; failed to refresh token: fetch failed (ETIMEDOUT)',
      'AGY_ERROR: {"short_error":"auth failed: context deadline exceeded","status":"UNAUTHENTICATED","error_code":16,"code_kind":"grpc"}',
    ];
    for (const stderr of networkWrappedSoftAuth) {
      const c = classifySlotFailure({ stderr });
      assert.notEqual(c.outcome, 'auth_expired', `mixed network-wrapped auth must not be auth_expired: ${stderr}`);
      assert.equal(
        detectSlotAuthExpiredFailure({ exitCode: 1, stderr, failureKind: 'auth', toolCallsCount: 0 }),
        null,
        `detectSlotAuthExpiredFailure must return null for network-wrapped auth: ${stderr}`,
      );
    }

    // Mixed B: hard credential revocation / missing login / explicit HTTP 401 -> stays auth_expired even if proxy/timeout text is present
    const hardAuthWithNoise: Array<{ label: string; opts: Parameters<typeof classifySlotFailure>[0] }> = [
      {
        label: 'not logged in + http_proxy env dump',
        opts: { stderr: 'Error: not logged in (http_proxy=http://127.0.0.1:7890)' },
      },
      {
        label: 'invalid_grant via proxy',
        opts: { stderr: 'OAuth error: invalid_grant while contacting oauth2.googleapis.com via proxy 127.0.0.1:7890' },
      },
      {
        label: 'refresh_token_reused via proxy',
        opts: { stderr: 'Error: refresh_token_reused (proxy=socks5://127.0.0.1:1080)' },
      },
      {
        label: 'explicit HTTP 401 + authentication failed or timed out',
        opts: { httpStatus: 401, stderr: 'Error: authentication failed or timed out' },
      },
      {
        label: 'authentication failed or timed out + explicit Run agy to log in',
        opts: { stderr: "Error: authentication failed or timed out. Run 'agy' to log in, then retry." },
      },
      {
        label: 'please log in + proxy env mention',
        opts: { stderr: 'Error: please log in (https_proxy=http://127.0.0.1:7890)' },
      },
    ];
    for (const tc of hardAuthWithNoise) {
      const c = classifySlotFailure(tc.opts);
      assert.equal(c.outcome, 'auth_expired', `${tc.label}: hard credential failure must stay auth_expired`);
      assert.equal(c.authConfidence, 'high');
      assert.equal(
        detectSlotAuthExpiredFailure({
          exitCode: 1,
          stderr: tc.opts.stderr,
          httpStatus: tc.opts.httpStatus,
          toolCallsCount: 0,
        })?.outcome,
        'auth_expired',
        `${tc.label}: detectSlotAuthExpiredFailure must preserve auth_expired`,
      );
    }

    // Priority preservation: 403 account_fatal > 407 proxy_error > 429 rate_limit > transient > auth_expired
    assert.equal(
      classifySlotFailure({ httpStatus: 403, stderr: 'HTTP 403 account suspended (ToS violation)' }).outcome,
      'account_fatal',
    );
    assert.equal(
      classifySlotFailure({ httpStatus: 403, stderr: 'HTTP 403 authentication failed' }).outcome,
      'transient_error',
    );
    assert.equal(
      classifySlotFailure({ stderr: 'HTTP 407 Proxy authentication required' }).outcome,
      'proxy_error',
    );
    assert.equal(
      classifySlotFailure({ stderr: 'HTTP 429 RESOURCE_EXHAUSTED: authentication failed or timed out' }).outcome,
      'rate_limit',
    );
    assert.equal(
      reconcileKernelAccountFatal({
        existing: null,
        exitCode: 1,
        timedOut: false,
        text: '',
        stderr: 'Error: authentication failed or timed out',
      }),
      null,
    );
    assert.equal(isAmbiguousAuthTimeoutFailure({ stderr: 'Error: authentication failed or timed out' }), true);
    assert.equal(isAmbiguousAuthTimeoutFailure({ httpStatus: 401, stderr: 'Error: authentication failed or timed out' }), false);
  });

  it('end-to-end: standalone agy proxy/auth timeout retries without holding root actor, recovers after proxy returns, and genuine auth_required uses plain Chinese alert without ctx actor resume', async () => {
    const env = await startIsolatedKernel('leaf-proxy-auth-e2e-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: env.tmpDir,
        },
      });
      await env.kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user',
          payload: { text: 'hello while proxy is flaky' },
        },
      });

      const turnState: RunnerTurnState = {
        actorCooldownUntil: new Map(),
        actorFailures: new Map(),
        actorErrorStatusVisible: new Set(),
        actorFastFailoverHops: new Map(),
      };
      const emitted: Array<Record<string, unknown>> = [];

      // Attempt 1: proxy disconnected -> agy emits "authentication failed or timed out"
      const acq1 = await env.client.acquireTurn('agent1', 't-proxy-1');
      assert.equal(acq1.ok, true);
      if (!acq1.ok) throw new Error('acquire 1 failed');
      const sum1 = await runAgyCliTurn({
        actor: env.store.actors.get('agent1')!,
        peekedInbox: env.store.inbox.peek('agent1'),
        store: env.store,
        client: env.client,
        tracesDir: env.tracesDir,
        sessionId: 's-proxy-1',
        turnId: 't-proxy-1',
        leaseEpoch: acq1.leaseEpoch,
        kernelAttemptNum: acq1.attemptNum,
        kernelSeqPriorAttempts: acq1.seqPriorAttempts,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(env.client, 'agent1', 't-proxy-1'),
        executor: async (_req: AgyCliExecRequest) => ({
          exitCode: 1,
          stderr: 'Error: authentication failed or timed out\n',
          durationMs: 15,
        }),
        env: { LEAF_TURN_RETRY_BACKOFF_MS: '50,100,200' },
      });
      await env.client.releaseTurn('agent1', 't-proxy-1', acq1.leaseEpoch);

      assert.equal(sum1.status, 'failed');
      assert.notEqual(sum1.reason, 'agy_cli_auth_required', 'proxy/auth timeout must NEVER map to agy_cli_auth_required');
      assert.equal(sum1.retryExhausted, false, 'proxy/auth timeout must remain retryable');
      assert.equal(env.store.inbox.peek('agent1', 10).length, 1, 'user message must stay queued for retry');

      await settleRunnerTurnSummary({
        summary: sum1,
        actorId: 'agent1',
        actorName: 'Master',
        actorKind: 'root',
        parentId: null,
        client: env.client,
        store: env.store,
        runnerId: 'runner-proxy-auth',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: (ev) => emitted.push(ev),
        signalWakeup: () => {},
        state: turnState,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
        provider: 'cli:agy',
      });

      assert.equal(env.store.actors.get('agent1')?.status, 'idle', 'root actor must remain idle (NOT held) on proxy timeout');
      assert.notEqual(emitted.at(-1)?.status, 'held');
      assert.equal(
        env.store.inbox.peek('user', 20).filter((m) => m.dedupKey === 'runner_auth_hold:agent1:agy').length,
        0,
        'proxy timeout must emit zero auth_hold alerts',
      );

      // Attempt 2: after short transient backoff elapses and proxy recovers, turn succeeds automatically without manual resume
      await new Promise((r) => setTimeout(r, 80));
      const acq2 = await env.client.acquireTurn('agent1', 't-proxy-2');
      assert.equal(acq2.ok, true);
      if (!acq2.ok) throw new Error('acquire 2 failed');
      const sum2 = await runAgyCliTurn({
        actor: env.store.actors.get('agent1')!,
        peekedInbox: env.store.inbox.peek('agent1'),
        store: env.store,
        client: env.client,
        tracesDir: env.tracesDir,
        sessionId: 's-proxy-2',
        turnId: 't-proxy-2',
        leaseEpoch: acq2.leaseEpoch,
        kernelAttemptNum: acq2.attemptNum,
        kernelSeqPriorAttempts: acq2.seqPriorAttempts,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(env.client, 'agent1', 't-proxy-2'),
        executor: async (_req: AgyCliExecRequest) => {
          await env.kClient.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'user',
              senderId: 'agent1',
              kind: 'message',
              payload: { text: 'Recovered cleanly after proxy came back!' },
            },
          });
          return {
            exitCode: 0,
            text: 'Recovered cleanly after proxy came back!',
            stderr: '',
            durationMs: 20,
          };
        },
        env: {},
      });
      await env.client.releaseTurn('agent1', 't-proxy-2', acq2.leaseEpoch);
      assert.equal(sum2.status, 'completed');
      assert.equal(env.store.inbox.peek('agent1', 10).length, 0);

      // Attempt 3: genuine missing login -> triggers agy_cli_auth_required, holds root actor,
      // and posts plain Chinese alert with NO `ctx actor resume` developer jargon.
      await env.kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user',
          payload: { text: 'after real logout' },
        },
      });
      const acq3 = await env.client.acquireTurn('agent1', 't-proxy-3');
      assert.equal(acq3.ok, true);
      if (!acq3.ok) throw new Error('acquire 3 failed');
      const sum3 = await runAgyCliTurn({
        actor: env.store.actors.get('agent1')!,
        peekedInbox: env.store.inbox.peek('agent1'),
        store: env.store,
        client: env.client,
        tracesDir: env.tracesDir,
        sessionId: 's-proxy-3',
        turnId: 't-proxy-3',
        leaseEpoch: acq3.leaseEpoch,
        kernelAttemptNum: acq3.attemptNum,
        kernelSeqPriorAttempts: acq3.seqPriorAttempts,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(env.client, 'agent1', 't-proxy-3'),
        executor: async (_req: AgyCliExecRequest) => ({
          exitCode: 1,
          stderr: "Error: authentication required. Run 'agy' to log in, then retry.\n",
          durationMs: 12,
        }),
        env: {},
      });
      await env.client.releaseTurn('agent1', 't-proxy-3', acq3.leaseEpoch);
      assert.equal(sum3.reason, 'agy_cli_auth_required');
      assert.equal(sum3.cliAuthHeld, 'auth_required:agy');
      assert.equal(env.store.actors.get('agent1')?.status, 'held');
      assert.equal(env.store.inbox.peek('agent1')[0]?.payload.text, 'after real logout');
      assert.equal((await env.client.acquireTurn('agent1', 't-while-held')).ok, false);
      // A fast re-login can beat the daemon processing the failed turn summary.
      await env.kClient.request({ op: 'actor.resume', actorId: 'agent1' });

      await settleRunnerTurnSummary({
        summary: sum3,
        actorId: 'agent1',
        actorName: 'Master',
        actorKind: 'root',
        parentId: null,
        client: env.client,
        store: env.store,
        runnerId: 'runner-proxy-auth',
        pollMs: 100,
        busySkipCooldownMs: 1_000,
        emit: (ev) => emitted.push(ev),
        signalWakeup: () => {},
        state: turnState,
        flags: { quarantinedDuringTurn: false, circuitBrokenDuringTurn: false, providerCircuitOpenDuringTurn: false },
        provider: 'cli:agy',
      });

      assert.equal(env.store.actors.get('agent1')?.status, 'idle');
      assert.equal(turnState.actorCooldownUntil.has('agent1'), false);
      const holdAlerts = env.store.inbox
        .peek('user', 20)
        .filter((m) => m.kind === 'alert' && m.dedupKey === 'runner_auth_hold:agent1:agy');
      assert.equal(holdAlerts.length, 1);
      const alertText = String(holdAlerts[0]!.payload.text ?? '');
      assert.match(alertText, /【登录状态已过期，任务已暂停】/);
      assert.match(alertText, /设置 → 模型与凭据/);
      assert.match(alertText, /重新完成登录/);
      assert.doesNotMatch(alertText, /主控|auth_required:|设置 → 引擎|ctx actor resume/, 'user-facing hold alert must NOT leak internal actor/reason or CLI command');
    } finally {
      await env.cleanup();
    }
  });
});

describe('align harness, slot, and turn-retry classifiers on transient network/proxy auth failures', () => {
  it('routes all 4 transient auth-phase network/proxy/502/timeout patterns to retryable transient backoff without cli_auth_required or draining inbox', async () => {
    const env = await startIsolatedKernel('leaf-proxy-align-');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'agent1',
          kind: 'root',
          name: 'Master',
          status: 'idle',
          model: 'agy/gemini-4-neon',
          workDir: env.tmpDir,
        },
      });
      await env.kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user',
          payload: { text: 'important user task that must not be swallowed' },
        },
      });
      const actor = env.store.actors.get('agent1')!;
      const peekedInbox = env.store.inbox.peek('agent1', 10);
      assert.equal(peekedInbox.length, 1);

      const retryPolicy = resolveTurnRetryPolicy({
        LEAF_TURN_RETRY_MAX_ATTEMPTS: '4',
        LEAF_TURN_RETRY_BACKOFF_MS: '100,200,400',
      });

      const patterns: Array<{
        label: string;
        message: string;
        httpStatus?: number;
        directDriverFailure?: ClassifiedFailure;
      }> = [
        {
          label: 'fetch failed (socket hang up)',
          message: 'Authentication failed: fetch failed (socket hang up)',
        },
        {
          label: 'ECONNRESET while refreshing token',
          message: 'Authentication failed: ECONNRESET while refreshing token',
        },
        {
          label: 'upstream HTTP 502 Bad Gateway',
          message: 'Authentication failed: upstream HTTP 502 Bad Gateway',
          httpStatus: 502,
        },
        {
          label: 'direct driver kind:auth with authentication failed or timed out',
          message: 'authentication failed or timed out',
          directDriverFailure: {
            kind: 'auth',
            message: 'authentication failed or timed out',
            retryable: false,
          },
        },
      ];

      for (const p of patterns) {
        // 1. Harness classifier SSOT
        const harnessClassified = classifyFailure({
          message: p.message,
          ...(p.httpStatus !== undefined ? { httpStatus: p.httpStatus } : {}),
          ...(p.directDriverFailure ? { kind: p.directDriverFailure.kind } : {}),
          exitCode: 1,
        } as Parameters<typeof classifyFailure>[0]);
        assert.equal(harnessClassified.kind, 'provider', `${p.label}: harness kind must be provider`);
        assert.equal(harnessClassified.retryable, true, `${p.label}: harness must be retryable`);

        // 2. Slot classifier
        assert.equal(
          isNetworkOrProxyAuthFailure({ text: p.message, httpStatus: p.httpStatus }),
          true,
          `${p.label}: isNetworkOrProxyAuthFailure must be true`,
        );
        const slotClassified = classifySlotFailure({ text: p.message, httpStatus: p.httpStatus });
        assert.equal(slotClassified.outcome, 'transient_error', `${p.label}: slot outcome must be transient_error`);
        assert.equal(
          detectSlotAuthExpiredFailure({
            exitCode: 1,
            diagText: p.message,
            httpStatus: p.httpStatus,
            failureKind: p.directDriverFailure?.kind ?? harnessClassified.kind,
            toolCallsCount: 0,
          }),
          null,
          `${p.label}: detectSlotAuthExpiredFailure must be null`,
        );

        // 3. Executor structuredFailure + turn-retry deterministic config rejection
        const rawFailure = p.directDriverFailure ?? harnessClassified;
        const sf = toStructuredTurnFailure(rawFailure);
        assert.notEqual(sf?.code, 'cli_auth_required', `${p.label}: toStructuredTurnFailure must not stamp cli_auth_required`);
        assert.notEqual(sf?.nonRetryable, true, `${p.label}: toStructuredTurnFailure must not stamp nonRetryable`);
        assert.equal(
          detectDeterministicConfigRejection({
            structuredFailure: sf,
            diagText: p.message,
            stderr: p.message,
          }),
          null,
          `${p.label}: detectDeterministicConfigRejection must return null`,
        );
        assert.equal(
          isRetryableNon429Failure({
            accountFatal: null,
            isQuotaOrRateLimit: false,
            isSlotAuthExpired: false,
            effectiveInterrupted: false,
            effectiveTimedOut: false,
            exitCode: 1,
            reason: 'agy_cli_exit_code:1',
            nonRetryableConfigError: false,
            structuredFailure: sf,
          }),
          true,
          `${p.label}: must remain retryable`,
        );

        // 4. Turn retry & drain disposition: attempt 1 of 4 must retry and preserve user inbox
        const disp = computeTurnRetryAndDrainDisposition({
          store: env.store,
          actor,
          peekedInbox,
          pendingDrainSeqs: [peekedInbox[0]!.seq],
          retryPolicy,
          currentAttempt: 1,
          recoverySource: 'harness_turn',
          isQuotaOrRateLimit: false,
          isSlotAuthExpired: false,
          effectiveInterrupted: false,
          effectiveTimedOut: false,
          exitCode: 1,
          turnSucceeded: false,
          reason: 'agy_cli_exit_code:1',
          detail: p.message,
          hadProgress: false,
          nonRetryableConfigError: false,
          structuredFailure: sf,
        });
        assert.equal(disp.willRetry, true, `${p.label}: attempt 1 must schedule retry`);
        assert.equal(disp.retryExhausted, false, `${p.label}: attempt 1 must not exhaust`);
        assert.equal(disp.effectiveDrainInboxSeqs, undefined, `${p.label}: must preserve user inbox message`);
        assert.equal(disp.turnAttemptSettlement.status, 'failed', `${p.label}: settlement must be failed (retryable), not exhausted`);
        assert.equal(disp.retryPartition?.isTransient, true, `${p.label}: retry partition must mark failure as transient`);
      }

      // End-to-end real isolated Kernel runAgyCliTurn verification for fetch failed / ECONNRESET / HTTP 502
      for (const [idx, stderr] of [
        'Authentication failed: fetch failed (socket hang up)\n',
        'Authentication failed: ECONNRESET while refreshing token\n',
        'Authentication failed: upstream HTTP 502 Bad Gateway\n',
      ].entries()) {
        const turnId = `t-align-${idx + 1}`;
        const acq = await env.client.acquireTurn('agent1', turnId);
        assert.equal(acq.ok, true, `acquire ${turnId} failed`);
        if (!acq.ok) throw new Error('acquire failed');
        const summary = await runAgyCliTurn({
          actor: env.store.actors.get('agent1')!,
          peekedInbox: env.store.inbox.peek('agent1'),
          store: env.store,
          client: env.client,
          tracesDir: env.tracesDir,
          sessionId: `s-align-${idx + 1}`,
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
          live: new LiveEventPublisher(env.client, 'agent1', turnId),
          executor: async (_req: AgyCliExecRequest) => ({
            exitCode: 1,
            stderr,
            durationMs: 10,
          }),
          env: {
            LEAF_TURN_RETRY_MAX_ATTEMPTS: '4',
            LEAF_TURN_RETRY_BACKOFF_MS: '10,20,40',
          },
        });
        await env.client.releaseTurn('agent1', turnId, acq.leaseEpoch);
        assert.equal(summary.status, 'failed');
        assert.doesNotMatch(summary.reason ?? '', /auth_required/i, `${turnId}: must never be auth_required`);
        assert.equal(summary.retryExhausted, false, `${turnId}: attempt ${idx + 1}/4 must not exhaust`);
        assert.equal(env.store.inbox.peek('agent1', 10).length, 1, `${turnId}: user message must remain queued`);
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      await env.cleanup();
    }
  });
});
