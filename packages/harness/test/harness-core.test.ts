import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  StreamJsonSessionSpi,
  createBoundedTurnTextBuffer,
} from '../src/drivers/stream-json-session.ts';
import {
  MAX_FOLDED_ARTIFACTS,
  appendBoundedFoldText,
} from '../src/kernel/fold-state.ts';
import {
  HARNESS_FAILURE_KINDS,
  RUNTIME_MODE_RANK,
  UnsupportedOptionError,
  assertSupportedOpenOptions,
  buildTerminalSummary,
  classifyFailure,
  compareCancelReason,
  createFoldCheckpointStore,
  createHarnessSession,
  createInitialFoldedState,
  createInitialSteerCancelState,
  createLocalProcessSpawner,
  createSessionSealer,
  detectAccountFatal,
  extractBodyRetryAfterMs,
  higherCancelReason,
  isPermissionModeAllowed,
  isRetryableFailure,
  parseFatalPatterns,
  parseProviderErrorRules,
  parseRetryAfterHeaderMs,
  makeToolCallKey,
  prepareSeededHome,
  redactSecrets,
  redactValue,
  reduceHarnessEvent,
  reduceHarnessRecord,
  reduceSteerCancel,
  type ArtifactRef,
  type CancelReason,
  type ControlOutcome,
  type HarnessCapabilities,
  type HarnessEvent,
  type HarnessFailureKind,
  type HarnessSessionSpi,
  type InteractionHandler,
  type QueueInput,
  type RawRecord,
  type ResolvedPromptInput,
  type RuntimeEventBody,
  type SteerInput,
} from '../src/index.ts';

function createFakeSpi(overrides: Partial<HarnessCapabilities> = {}, opts: { supportsSteerMethod?: boolean } = {}) {
  const capabilities: HarnessCapabilities = {
    transport: 'in-process',
    supportsResume: true,
    supportsFork: false,
    supportsSteer: opts.supportsSteerMethod ? 'native' : 'cancel_resend',
    supportsInteractiveApprovals: true,
    supportsUserQuestions: true,
    supportsArtifacts: true,
    supportsLiveModelSwitch: true,
    supportsLiveEffortSwitch: true,
    supportsLivePermissionSwitch: true,
    attribution: 'nested',
    queue: { durable: false },
    refusedOptions: {},
    ...overrides,
  };

  let seq = 0;
  let extSessionId: string | null = 'sess-root';
  const records: RawRecord[] = [];
  const observers = new Set<(r: RawRecord) => void>();
  const prompts: ResolvedPromptInput[] = [];
  const steers: SteerInput[] = [];
  const queued: QueueInput[] = [];
  const aborts: CancelReason[] = [];
  let disposedCount = 0;
  let interactionHandler: InteractionHandler | null = null;

  const emitRecord = (record: RawRecord) => {
    records.push(record);
    for (const fn of [...observers]) fn(record);
  };

  const emitFrame = (
    events: readonly RuntimeEventBody[],
    meta: { sessionId?: string; agentPath?: readonly string[]; native?: unknown; frameType?: string; receivedAt?: number } = {},
  ): RawRecord => {
    seq += 1;
    const rec: RawRecord = {
      kind: 'frame',
      sessionId: meta.sessionId ?? 'sess-root',
      agentPath: meta.agentPath ?? [],
      seq,
      receivedAt: meta.receivedAt ?? 1_000 + seq * 10,
      frameType: meta.frameType ?? 'fake/frame',
      native: meta.native ?? { seq },
      events,
    };
    emitRecord(rec);
    return rec;
  };

  const emitExit = (exitCode: number | null, signal: NodeJS.Signals | null = null) => {
    seq += 1;
    emitRecord({
      kind: 'response',
      sessionId: 'sess-root',
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq * 10,
      requestId: 'exit',
      body: { status: 'exited', exitCode, signal },
    });
  };

  const spi: HarnessSessionSpi = {
    driverId: 'fake-driver',
    get externalSessionId() { return extSessionId; },
    capabilities,
    async prompt(input): Promise<ControlOutcome> {
      prompts.push(input);
      emitFrame([{ type: 'turn_started', inputId: input.inputId }]);
      return { ok: true, requestId: input.inputId };
    },
    ...(opts.supportsSteerMethod
      ? {
          async steer(input: SteerInput): Promise<ControlOutcome> {
            steers.push(input);
            return { ok: true, requestId: input.inputId };
          },
        }
      : {}),
    async queue(input): Promise<ControlOutcome> {
      queued.push(input);
      return { ok: true, requestId: input.inputId };
    },
    async abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
      aborts.push(reason);
      return { ok: true, requestId: `abort-${aborts.length}` };
    },
    setInteractionHandler(handler) {
      interactionHandler = handler;
    },
    subscribeRaw(observer, subOpts) {
      observers.add(observer);
      if (subOpts?.afterSeq !== undefined) {
        for (const r of records) {
          if (r.seq > subOpts.afterSeq) observer(r);
        }
      }
      return () => { observers.delete(observer); };
    },
    records: () => records,
    async dispose() {
      disposedCount += 1;
    },
  };

  return {
    spi,
    emitFrame,
    emitExit,
    prompts,
    steers,
    queued,
    aborts,
    getDisposedCount: () => disposedCount,
    getInteractionHandler: () => interactionHandler,
    setExternalSessionId: (id: string | null) => { extSessionId = id; },
  };
}

describe('contracts/failure: 15-state classifier and secret redaction', () => {
  it('classifies all 15 canonical HarnessFailureKind states generically', () => {
    const now = 1_700_000_000_000;
    const cases: Array<readonly [HarnessFailureKind, Parameters<typeof classifyFailure>[0]]> = [
      ['account_fatal', { httpStatus: 403, message: 'HTTP 403 Forbidden: account suspended' }],
      ['auth', { httpStatus: 401, message: 'Unauthorized: invalid api_key' }],
      ['quota', { httpStatus: 429, message: 'Quota exceeded. Resets in 2h30m10s' }],
      ['rate_limited', { httpStatus: 429, message: 'Too many requests, retry-after: 15s' }],
      ['billing', { httpStatus: 402, message: 'Payment required: insufficient balance' }],
      ['overloaded', { httpStatus: 529, message: 'Service temporarily overloaded' }],
      ['model_unavailable', { httpStatus: 404, message: 'Model not found: model-xyz' }],
      ['context_length', { message: 'Maximum context length exceeded: too many tokens' }],
      ['session_poisoned', { message: 'Corrupted session state detected' }],
      ['session_lost', { rpcCode: -32002, message: 'Session not found' }],
      ['cwd_mismatch', { message: 'Working directory mismatch for resumed session' }],
      ['provider', { httpStatus: 502, message: 'Bad gateway from upstream provider' }],
      ['runtime_exited', { exitCode: 137, signal: 'SIGKILL', message: 'Child process crashed' }],
      ['cancelled', { aborted: true, message: 'Operation cancelled by caller' }],
      ['unknown', { message: 'Something completely unexpected happened' }],
    ];

    assert.equal(HARNESS_FAILURE_KINDS.length, 15);
    const seen = new Set<HarnessFailureKind>();

    for (const [expectedKind, input] of cases) {
      const result = classifyFailure(input, now);
      assert.equal(result.kind, expectedKind, `Expected ${expectedKind} for ${JSON.stringify(input)}`);
      assert.equal(result.retryable, isRetryableFailure(expectedKind));
      seen.add(result.kind);
    }

    assert.deepEqual([...seen].sort(), [...HARNESS_FAILURE_KINDS].sort());

    const quotaRes = classifyFailure({ message: 'Quota exceeded. Resets in 1h5m10s' }, now);
    assert.equal(quotaRes.kind, 'quota');
    assert.equal(quotaRes.retryAfterMs, (3600 + 300 + 10) * 1000);
    assert.equal(quotaRes.resetsAtMs, now + (3600 + 300 + 10) * 1000);

    const prodAgyQuota = classifyFailure(
      {
        message:
          'transport error (ResourceExhausted, HTTP 429): 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 29m51s. RESOURCE_EXHAUSTED (code 429)',
      },
      now,
    );
    assert.equal(prodAgyQuota.kind, 'quota');
    assert.equal(prodAgyQuota.retryAfterMs, (29 * 60 + 51) * 1000);
    assert.equal(prodAgyQuota.resetsAtMs, now + (29 * 60 + 51) * 1000);

    assert.equal(classifyFailure({ message: 'Resets in 45s.' }, now).retryAfterMs, 45 * 1000);
    assert.equal(classifyFailure({ message: 'Resets in 2h30m.' }, now).retryAfterMs, (2 * 3600 + 30 * 60) * 1000);
    assert.equal(classifyFailure({ message: 'Resets in 1h2m3s.' }, now).retryAfterMs, (3600 + 2 * 60 + 3) * 1000);
    assert.equal(classifyFailure({ message: 'Resets in 155h55m.' }, now).retryAfterMs, (155 * 3600 + 55 * 60) * 1000);
    assert.equal(classifyFailure({ message: 'Quota resets in a bit. Resets in 29m51s.' }, now).retryAfterMs, (29 * 60 + 51) * 1000);

    const authMissing = classifyFailure({ rpcCode: -32000, message: 'Authentication required' });
    assert.equal(authMissing.kind, 'auth');
    assert.equal(authMissing.credential, 'missing');

    const fatal = detectAccountFatal('Account banned: access permanently denied');
    assert.ok(fatal);
    assert.equal(fatal.kind, 'account_fatal');
    assert.equal(fatal.retryable, false);

    const netErr = classifyFailure({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:9999' });
    assert.equal(netErr.kind, 'provider');
    assert.equal(netErr.retryable, true);
  });

  it('does not classify bare HTTP 403 / status code 403 tool errors as account_fatal', () => {
    assert.equal(detectAccountFatal('curl: (22) HTTP 403'), null);
    assert.equal(detectAccountFatal('npm ERR! status code 403'), null);
    assert.equal(detectAccountFatal('HTTP 403 Forbidden: resource access denied'), null);

    const curlErr = classifyFailure({ message: 'curl: (22) HTTP 403', exitCode: 22 });
    assert.equal(curlErr.kind, 'auth');
    assert.equal(curlErr.httpStatus, 403);

    const npmErr = classifyFailure({ message: 'npm ERR! status code 403', exitCode: 1 });
    assert.equal(npmErr.kind, 'auth');
    assert.equal(npmErr.httpStatus, 403);

    const generic403 = classifyFailure('HTTP 403 Forbidden: private repository');
    assert.equal(generic403.kind, 'auth');
    assert.equal(generic403.httpStatus, 403);

    const structuredCurl = classifyFailure({ httpStatus: 403, message: 'curl: (22) HTTP 403' });
    assert.equal(structuredCurl.kind, 'auth');

    const revokedCode = classifyFailure({ code: 'account_revoked', message: 'Policy enforcement' });
    assert.equal(revokedCode.kind, 'account_fatal');

    const accountDisabled = classifyFailure({ message: 'Your account has been disabled' });
    assert.equal(accountDisabled.kind, 'account_fatal');
  });

  it('redacts secrets in classified failure messages and nested objects', () => {
    const jwt = 'eyJ' + 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const raw =
      `Authorization: Bearer secret_token_value_12345 failed for https://alice:superpass@example.com/api?api_key=abc123&ok=1 ` +
      `with key ${'sk-'}1234567890abcdefghijklmnop and jwt ${jwt} and {"refresh_token":"rt_99999"}`;

    const redacted = redactSecrets(raw);
    assert.doesNotMatch(redacted, /secret_token_value_12345/);
    assert.doesNotMatch(redacted, /superpass/);
    assert.doesNotMatch(redacted, /abc123/);
    assert.doesNotMatch(redacted, new RegExp('sk-' + '1234567890abcdefghijklmnop'));
    assert.doesNotMatch(redacted, /SflKxwRJSMeKKF2/);
    assert.doesNotMatch(redacted, /rt_99999/);
    assert.match(redacted, /ok=1/);

    const classified = classifyFailure({ httpStatus: 401, message: `Invalid header Bearer my-secret-token-987654` });
    assert.equal(classified.kind, 'auth');
    assert.doesNotMatch(classified.message, /my-secret-token-987654/);

    const obj = redactValue({
      authorization: 'Bearer abcdef123456',
      nested: { apiKey: 'secret-val', safe: 'ok', url: 'https://u:pw@host.test/p?token=xyz' },
    }) as Record<string, unknown>;
    assert.equal(obj.authorization, '[REDACTED]');
    const nested = obj.nested as Record<string, unknown>;
    assert.equal(nested.apiKey, '[REDACTED]');
    assert.equal(nested.safe, 'ok');
    assert.doesNotMatch(String(nested.url), /pw|xyz/);
  });

  it('prevents upstream gRPC context canceled from masquerading as local abort, supports proxy 407, declarative rules, retry-after, and fatal patterns', () => {
    // D2-P1: upstream gRPC context canceled & deadline exceeded classify as retryable provider errors, NOT local cancelled
    const grpcCanceled = classifyFailure({ message: 'rpc error: code = Canceled desc = context canceled' });
    assert.equal(grpcCanceled.kind, 'provider');
    assert.equal(grpcCanceled.retryable, true);

    const ctxCanceled = classifyFailure({ message: 'context canceled' });
    assert.equal(ctxCanceled.kind, 'provider');
    assert.equal(ctxCanceled.retryable, true);

    const upstreamAbort = classifyFailure({ message: 'operation aborted by upstream' });
    assert.notEqual(upstreamAbort.kind, 'cancelled');

    const localAbort = classifyFailure({ aborted: true, message: 'aborted' });
    assert.equal(localAbort.kind, 'cancelled');
    assert.equal(localAbort.cancellationSource, 'explicit');

    // HTTP 407 proxy_error takes priority over auth ("authentication required")
    const proxy407 = classifyFailure({ message: 'HTTP 407 Proxy authentication required' });
    assert.equal(proxy407.kind, 'provider');
    assert.equal(proxy407.proxyError, true);
    assert.equal(proxy407.httpStatus, 407);
    assert.equal(proxy407.code, 'PROXY_AUTH_REQUIRED');

    // Declarative rules override 403 account_fatal when higher priority
    const rules = parseProviderErrorRules(
      JSON.stringify([{ priority: 40, outcome: 'proxy_error', rpcReasons: ['GEO_BLOCKED'] }]),
    );
    const geoHit = classifyFailure({
      message: '{"error":{"code":403,"details":[{"reason":"GEO_BLOCKED"}]}}',
      rules,
    });
    assert.equal(geoHit.kind, 'provider');
    assert.equal(geoHit.proxyError, true);
    assert.equal(geoHit.ruleOutcome, 'proxy_error');
    assert.equal(geoHit.code, 'GEO_BLOCKED');

    // Unified retry-after parsing (structured JSON retryDelay > Retry-After > relative prose)
    assert.equal(extractBodyRetryAfterMs('{"retryDelay":"42s"}'), 42_000);
    assert.equal(extractBodyRetryAfterMs('{"retryDelay":"45s"}', { marginMs: 15_000 }), 60_000);
    assert.equal(extractBodyRetryAfterMs('Retry-After: 300', { marginMs: 15_000 }), 300_000);
    assert.equal(parseRetryAfterHeaderMs('Wed, 06 Dec 2026 00:00:05 GMT', Date.parse('Wed, 06 Dec 2026 00:00:00 GMT')), 5_000);

    // Operator fatal patterns & routine git/curl 403 guard
    assert.equal(parseFatalPatterns({ LEAF_DELEGATE_FATAL_PATTERNS: '["CUSTOM_LOCK_\\d+"]' }).length, 1);
    assert.equal(detectAccountFatal("fatal: unable to access 'https://example.com/repo.git': 403", 403), null);
    assert.ok(detectAccountFatal('HTTP 403 CUSTOM_LOCK_7', undefined, undefined, { env: { LEAF_DELEGATE_FATAL_PATTERNS: 'CUSTOM_LOCK_\\d+' } }));
    assert.equal(classifyFailure({ httpStatus: 400, message: 'invalid_request_error' }).invalidRequest, true);
  });

  it('failure classifier regressions: precedence, 403/401 disambiguation, retry-after bounds/dates, embedded JSON, and env inheritance', () => {
    const now = Date.parse('2026-12-18T15:59:00Z');

    // R1 #1: declarative rule > explicit abort; 404 > context_length; 400 > provider/overloaded prose
    const abortRuleHit = classifyFailure({
      aborted: true,
      message: 'CUSTOM_RULE_ABORT_OVERRIDE',
      rules: [{ priority: 50, outcome: 'rate_limit', messagePatterns: ['CUSTOM_RULE_ABORT_OVERRIDE'] }],
    });
    assert.equal(abortRuleHit.kind, 'rate_limited');
    assert.equal(abortRuleHit.ruleOutcome, 'rate_limit');

    const http404TooManyTokens = classifyFailure({ httpStatus: 404, message: 'Model not found: too many tokens' });
    assert.equal(http404TooManyTokens.kind, 'model_unavailable');

    const http400Upstream = classifyFailure({ httpStatus: 400, message: 'Bad request: upstream failure' });
    assert.equal(http400Upstream.kind, 'unknown');
    assert.equal(http400Upstream.invalidRequest, true);

    const http400TryAgain = classifyFailure({ httpStatus: 400, message: 'Bad request: try again later' });
    assert.equal(http400TryAgain.kind, 'unknown');
    assert.equal(http400TryAgain.invalidRequest, true);

    // R1 #2: bare 403 + RESOURCE_EXHAUSTED -> rate_limited; bare 403 + proxy tunnel -> proxy_error; 401 + account suspended -> auth
    const bare403Quota = classifyFailure({ httpStatus: 403, message: 'RESOURCE_EXHAUSTED: rate_limit_exceeded' });
    assert.equal(bare403Quota.kind, 'rate_limited');

    const bare403Proxy = classifyFailure({
      httpStatus: 403,
      message: 'tunneling socket could not be established, statusCode=403',
    });
    assert.equal(bare403Proxy.kind, 'provider');
    assert.equal(bare403Proxy.proxyError, true);

    const http401Suspended = classifyFailure({ httpStatus: 401, message: 'Unauthorized: account suspended' });
    assert.equal(http401Suspended.kind, 'auth');

    // R1 #4: provider (500) preserves timingExtra
    const http500Retry = classifyFailure({ httpStatus: 500, message: 'Internal server error; Retry-After: 12' }, now);
    assert.equal(http500Retry.kind, 'provider');
    assert.equal(http500Retry.retryAfterMs, 12_000);
    assert.equal(http500Retry.resetsAtMs, now + 12_000);

    // R1 #6: finite bounds, word boundaries, ISO/RFC 7231 body dates, Retry-After: 0 fallthrough, DEADLINE_EXCEEDED, returned 429, env inheritance
    assert.equal(parseRetryAfterHeaderMs('1e308'), undefined);
    assert.equal(parseRetryAfterHeaderMs('999999999999999999999'), undefined);
    assert.equal(extractBodyRetryAfterMs('Retry-After: 999999999999999999'), undefined);
    assert.equal(extractBodyRetryAfterMs('Retry-After: 30 more attempts'), 30_000);
    assert.equal(extractBodyRetryAfterMs('Retry-After: 2026-12-18T16:00:00Z', { nowMs: now }), 60_000);
    assert.equal(
      extractBodyRetryAfterMs('Retry-After: Fri, 18 Dec 2026 16:00:30 GMT', { nowMs: now }),
      90_000,
    );
    assert.equal(extractBodyRetryAfterMs('Retry-After: 0; resets in 5m'), 300_000);

    const deadlineErr = classifyFailure({ message: 'DEADLINE_EXCEEDED while calling backend' });
    assert.equal(deadlineErr.kind, 'provider');
    assert.equal(deadlineErr.retryable, true);

    const returned429 = classifyFailure({ message: 'API returned 429' });
    assert.equal(returned429.kind, 'rate_limited');
    assert.equal(returned429.httpStatus, 429);

    const prevFatalEnv = process.env.LEAF_DELEGATE_FATAL_PATTERNS;
    try {
      process.env.LEAF_DELEGATE_FATAL_PATTERNS = 'ENV_INHERITED_FATAL_99';
      assert.ok(detectAccountFatal('HTTP 403 ENV_INHERITED_FATAL_99'));
    } finally {
      if (prevFatalEnv === undefined) delete process.env.LEAF_DELEGATE_FATAL_PATTERNS;
      else process.env.LEAF_DELEGATE_FATAL_PATTERNS = prevFatalEnv;
    }

    // R2 regressions: detectAccountFatal SSOT non-403 & bare-403 proxy/rate-limit gate, retryDelay "0s" fallthrough, permission_denied/error auth
    assert.equal(detectAccountFatal('RESOURCE_EXHAUSTED', 403), null);
    assert.equal(detectAccountFatal('tunneling socket could not be established', 403), null);
    assert.equal(detectAccountFatal('account suspended', 401), null);
    assert.equal(detectAccountFatal('HTTP 401: account suspended'), null);
    assert.equal(extractBodyRetryAfterMs('{"retryDelay":"0s"}; resets in 5m'), 300_000);
    assert.equal(classifyFailure({ httpStatus: 400, message: 'permission_denied' }).kind, 'auth');
    assert.equal(classifyFailure({ code: 'PERMISSION_ERROR', message: 'denied' }).kind, 'auth');
  });
});

describe('contracts/driver: permission ranking and refused options', () => {
  it('enforces permission ceiling and fail-closed RefusedSessionOptions', () => {
    assert.ok(RUNTIME_MODE_RANK.supervised < RUNTIME_MODE_RANK.accept_edits);
    assert.ok(RUNTIME_MODE_RANK.accept_edits < RUNTIME_MODE_RANK.auto);
    assert.ok(RUNTIME_MODE_RANK.auto < RUNTIME_MODE_RANK.full_access);

    assert.equal(isPermissionModeAllowed('accept_edits', 'auto'), true);
    assert.equal(isPermissionModeAllowed('full_access', 'accept_edits'), false);

    const caps: HarnessCapabilities = {
      transport: 'stdio',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'cancel_resend',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: true,
      attribution: 'attributed',
      queue: { durable: false },
      refusedOptions: {
        mcpServerCredentials: 'Credentials in MCP config are refused by policy.',
        fork: 'Driver does not support forking.',
      },
    };

    assert.doesNotThrow(() =>
      assertSupportedOpenOptions('test-drv', caps, {
        cwd: '/tmp/ws',
        permissionMode: 'accept_edits',
        maxRuntimeMode: 'auto',
        mcpServers: [{ name: 'local', transport: 'stdio', command: 'echo' }],
      }),
    );

    assert.throws(
      () =>
        assertSupportedOpenOptions('test-drv', caps, {
          cwd: '/tmp/ws',
          mcpServers: [{ name: 'secret', transport: 'http', url: 'https://x.test', headers: { Authorization: 'x' } }],
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'mcpServerCredentials',
    );

    assert.throws(
      () =>
        assertSupportedOpenOptions('test-drv', caps, {
          cwd: '/tmp/ws',
          permissionMode: 'full_access',
          maxRuntimeMode: 'supervised',
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativePermissions',
    );
  });
});

describe('kernel/steer-cancel: stop > close > steer precedence & single-cancel invariant', () => {
  it('enforces strict total order stop > close > steer and drops pending steer on escalation', () => {
    assert.ok(compareCancelReason('stop', 'close') > 0);
    assert.ok(compareCancelReason('close', 'steer') > 0);
    assert.equal(higherCancelReason('steer', 'close'), 'close');
    assert.equal(higherCancelReason('close', 'stop'), 'stop');

    let st = createInitialSteerCancelState();
    st = reduceSteerCancel(st, { type: 'turn_started', inputId: 'in-1' }).state;

    // Steer via cancel_resend dispatches exactly ONE cancel and stages pendingSteer
    const r1 = reduceSteerCancel(st, {
      type: 'request_steer',
      inputId: 'steer-1',
      text: 'change direction',
      mode: 'cancel_resend',
      nowMs: 1_000,
      graceMs: 2_000,
    });
    st = r1.state;
    assert.deepEqual(r1.effects, [{ type: 'dispatch_cancel', inputId: 'in-1', reason: 'steer' }]);
    assert.equal(st.pendingSteer?.inputId, 'steer-1');

    // Escalate to 'close': drops pending steer, does NOT dispatch a duplicate cancel for in-1
    const r2 = reduceSteerCancel(st, { type: 'request_cancel', reason: 'close', nowMs: 1_100 });
    st = r2.state;
    assert.equal(st.activeReason, 'close');
    assert.equal(st.pendingSteer, null);
    assert.deepEqual(r2.effects, [{ type: 'steer_dropped', inputId: 'steer-1', reason: 'close' }]);

    // Another steer while 'close' is active is rejected
    const r3 = reduceSteerCancel(st, {
      type: 'request_steer',
      inputId: 'steer-2',
      text: 'too late',
      mode: 'native',
      nowMs: 1_200,
    });
    assert.equal(r3.effects[0]?.type, 'reject_steer');

    // Reclaim timeout escalates to reclaim
    const r4 = reduceSteerCancel(st, { type: 'reclaim_timeout', nowMs: 3_500 });
    st = r4.state;
    assert.equal(st.phase, 'reclaiming');
    assert.deepEqual(r4.effects, [{ type: 'escalate_reclaim', inputId: 'in-1', reason: 'close' }]);

    // Escalating from 'close' to 'stop' while reclaiming emits escalate_reclaim('stop')
    const r5 = reduceSteerCancel(st, { type: 'request_cancel', reason: 'stop', nowMs: 3_600 });
    st = r5.state;
    assert.equal(st.activeReason, 'stop');
    assert.deepEqual(r5.effects, [{ type: 'escalate_reclaim', inputId: 'in-1', reason: 'stop' }]);

    // Settling after stop/close never dispatches any staged steer
    const r6 = reduceSteerCancel(st, { type: 'turn_settled', inputId: 'in-1' });
    assert.equal(r6.state.phase, 'settled');
    assert.deepEqual(r6.effects, []);
  });

  it('dispatches staged steer prompt when turn settles after steer-only cancel', () => {
    let st = createInitialSteerCancelState();
    st = reduceSteerCancel(st, { type: 'turn_started', inputId: 'in-1' }).state;
    st = reduceSteerCancel(st, {
      type: 'request_steer',
      inputId: 'steer-1',
      text: 'new prompt',
      mode: 'cancel_resend',
      nowMs: 500,
    }).state;
    const settled = reduceSteerCancel(st, { type: 'turn_settled', inputId: 'in-1' });
    assert.deepEqual(settled.effects, [{ type: 'dispatch_prompt', inputId: 'steer-1', text: 'new prompt' }]);
  });
});

describe('kernel/fold-state: (agentPath, callId) isolation and O(1) checkpoints', () => {
  it('isolates tool calls by (agentPath, callId), protects root state from child events, and matches checkpoint replay', () => {
    const artifact: ArtifactRef = { id: 'art-1', kind: 'screenshot', mimeType: 'image/png', uri: 'cas://shot-1' };
    const events: HarnessEvent[] = [
      { type: 'session_opened', externalSessionId: 'ext-9', resumed: false, sessionId: 'root', agentPath: [], seq: 1, receivedAt: 100 },
      { type: 'config_updated', model: 'root-model', effort: 'high', mode: 'accept_edits', agentInitiated: false, sessionId: 'root', agentPath: [], seq: 2, receivedAt: 110 },
      { type: 'turn_started', inputId: 't1', sessionId: 'root', agentPath: [], seq: 3, receivedAt: 120 },
      { type: 'tool_started', callId: 'call-1', toolName: 'root_write', writing: true, sessionId: 'root', agentPath: [], seq: 4, receivedAt: 130 },
      // Child agent starts tool with the EXACT SAME callId 'call-1' and tries to change config
      { type: 'config_updated', model: 'child-model', effort: 'low', mode: 'full_access', agentInitiated: true, sessionId: 'root', agentPath: ['child-a'], seq: 5, receivedAt: 140 },
      { type: 'tool_started', callId: 'call-1', toolName: 'child_read', sessionId: 'root', agentPath: ['child-a'], seq: 6, receivedAt: 150 },
      { type: 'tool_started', callId: 'call-1', toolName: 'nested_grep', sessionId: 'root', agentPath: ['child-a', 'grandchild'], seq: 7, receivedAt: 160 },
      {
        type: 'usage_updated',
        usage: { inputTokens: 100, outputTokens: 50, thinkingTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 5, totalTokens: 185, contextTokens: 150 },
        contextTokens: 150,
        contextWindow: 1000,
        sessionId: 'root',
        agentPath: [],
        seq: 8,
        receivedAt: 170,
      },
      {
        type: 'usage_updated',
        usage: { inputTokens: 40, outputTokens: 10, thinkingTokens: 5, totalTokens: 55 },
        contextTokens: 999,
        contextWindow: 999,
        sessionId: 'root',
        agentPath: ['child-a'],
        seq: 9,
        receivedAt: 180,
      },
      // Ending child's call-1 MUST NOT clear root's call-1 or change root phase!
      { type: 'tool_ended', callId: 'call-1', output: { raw: 'ok', artifacts: [artifact] }, sessionId: 'root', agentPath: ['child-a'], seq: 10, receivedAt: 190 },
      { type: 'thinking_delta', text: 'pondering...', sessionId: 'root', agentPath: [], seq: 11, receivedAt: 200 },
      { type: 'tool_ended', callId: 'call-1', output: { raw: 'done', exitCode: 0 }, sessionId: 'root', agentPath: [], seq: 12, receivedAt: 210 },
      { type: 'text_delta', text: 'Hello ', sessionId: 'root', agentPath: [], seq: 13, receivedAt: 220 },
      { type: 'text_delta', text: 'world!', sessionId: 'root', agentPath: [], seq: 14, receivedAt: 230 },
      { type: 'turn_ended', outcome: 'completed', sessionId: 'root', agentPath: [], seq: 15, receivedAt: 240 },
    ];

    const store = createFoldCheckpointStore('root', { checkpointInterval: 3 });
    for (const ev of events) {
      store.applyEvent(ev);
      if (ev.seq === 10) {
        const mid = store.snapshot().state;
        assert.ok(makeToolCallKey([], 'call-1') in mid.activeTools, 'root tool call-1 must remain active');
        assert.ok(!(makeToolCallKey(['child-a'], 'call-1') in mid.activeTools), 'child-a call-1 must be ended');
        assert.ok(makeToolCallKey(['child-a', 'grandchild'], 'call-1') in mid.activeTools, 'nested call-1 must remain active');
        assert.deepEqual(mid.phase, { tool: 'root_write', callId: 'call-1', writing: true });
      }
    }

    const fromCheckpoint = store.snapshot().state;
    const fromFullReplay = events.reduce(
      (acc, ev) => reduceHarnessEvent(acc, ev, 'root'),
      createInitialFoldedState('root'),
    );
    assert.deepEqual(fromCheckpoint, fromFullReplay);

    // Root model/effort/contextUsage were never polluted by child-a
    assert.equal(fromCheckpoint.model, 'root-model');
    assert.equal(fromCheckpoint.effort, 'high');
    assert.equal(fromCheckpoint.permissionMode, 'accept_edits');
    assert.deepEqual(fromCheckpoint.contextUsage, { used: 150, window: 1000 });

    // Root vs withChildren usage
    assert.equal(fromCheckpoint.usage.root.inputTokens, 100);
    assert.equal(fromCheckpoint.usage.root.thinkingTokens, 20);
    assert.equal(fromCheckpoint.usage.root.cacheReadTokens, 10);
    assert.equal(fromCheckpoint.usage.root.cacheWriteTokens, 5);
    assert.equal(fromCheckpoint.usage.root.contextTokens, 150);
    assert.equal(fromCheckpoint.usage.withChildren.inputTokens, 140);
    assert.equal(fromCheckpoint.usage.withChildren.thinkingTokens, 25);
    assert.equal(fromCheckpoint.artifacts.length, 1);
    assert.equal(fromCheckpoint.artifacts[0].id, 'art-1');
    assert.equal(fromCheckpoint.finalText, 'Hello world!');
    assert.equal(fromCheckpoint.thinkingText, 'pondering...');

    // O(1) checkpoint anchor lookup + partial replay equivalence
    assert.ok(store.checkpointCount() >= 4);
    const cp = store.getCheckpointAtOrBefore(9);
    assert.ok(cp.seq <= 9 && cp.seq > 0);
    let resumed = cp.state;
    for (const ev of events) {
      if (ev.seq > cp.seq) resumed = reduceHarnessEvent(resumed, ev, 'root');
    }
    assert.deepEqual(resumed, fromFullReplay);

    // Subsequent usage_updated without contextWindow preserves prior contextUsage.window
    const updatedCtx = reduceHarnessEvent(
      fromFullReplay,
      {
        type: 'usage_updated',
        usage: { inputTokens: 20, outputTokens: 10, contextTokens: 240 },
        contextTokens: 240,
        sessionId: 'root',
        agentPath: [],
        seq: 16,
        receivedAt: 250,
      },
      'root',
    );
    assert.deepEqual(updatedCtx.contextUsage, { used: 240, window: 1000 });
  });
});

describe('kernel/seal-session: idempotent sealing and terminal summary', () => {
  it('runs onSeal once across concurrent and repeated calls and safely captures errors', async () => {
    let state = createInitialFoldedState('s-1', 100);
    state = reduceHarnessEvent(state, {
      type: 'turn_started', inputId: 'p1', sessionId: 's-1', agentPath: [], seq: 1, receivedAt: 100,
    });
    state = reduceHarnessEvent(state, {
      type: 'tool_started', callId: 'c1', toolName: 'run', sessionId: 's-1', agentPath: [], seq: 2, receivedAt: 110,
    });

    let sealCalls = 0;
    const sealer = createSessionSealer({
      driverId: 'drv',
      getState: () => state,
      now: () => 500,
      onSeal: async () => {
        sealCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        throw new Error('dispose hook transient error');
      },
    });

    const [s1, s2] = await Promise.all([sealer.seal(), sealer.seal()]);
    const s3 = await sealer.seal();

    assert.equal(sealCalls, 1);
    assert.strictEqual(s1, s2);
    assert.strictEqual(s2, s3);
    assert.equal(sealer.isSealed(), true);
    assert.equal(s1.sealed, true);
    assert.equal(s1.danglingToolsCount, 1);
    assert.equal(s1.sealError, 'dispose hook transient error');

    const directSummary = buildTerminalSummary(state, { driverId: 'drv', sealedAt: 999 });
    assert.equal(directSummary.driverId, 'drv');
    assert.equal(directSummary.sealedAt, 999);
  });
});

describe('kernel/session-kernel: end-to-end with fake SPI', () => {
  it('supports subscribe-then-replay, observer isolation, bounded retention, deliver(), interrupt, and idempotent seal()', async () => {
    const fake = createFakeSpi({}, { supportsSteerMethod: false });
    const kernel = createHarnessSession(fake.spi, {
      rootSessionId: 'sess-root',
      continuationKey: 'fake-key',
      cwd: '/repo',
      retainedBytes: 420,
    });

    fake.emitFrame(
      [{ type: 'config_updated', model: 'm-1', effort: 'high', mode: 'accept_edits', agentInitiated: false }],
      { native: { big: 'x'.repeat(200) } },
    );

    // Subscribe with afterSeq: 0 replays frame 1 exactly once, and isolates throwing observers
    const seenEvents: HarnessEvent[] = [];
    const unsubBad = kernel.events(() => { throw new Error('observer boom'); }, { afterSeq: 0 });
    const unsubGood = kernel.events((ev) => { seenEvents.push(ev); }, { afterSeq: 0 });

    assert.equal(seenEvents.length, 1);
    assert.equal(seenEvents[0].type, 'config_updated');
    assert.equal(kernel.model().value, 'm-1');
    assert.equal(kernel.effort().value, 'high');

    // Deliver when idle -> prompted
    const d1 = await kernel.deliver({ inputId: 'in-1', text: 'first task' });
    assert.deepEqual(d1, { landed: 'prompted', inputId: 'in-1' });
    assert.equal(kernel.status().value.state, 'running');

    // Emit large frames to trigger bounded native elision while preserving seq & events
    fake.emitFrame(
      [{ type: 'text_delta', text: 'working...' }],
      { native: { payload: 'y'.repeat(400) } },
    );
    const firstRetained = kernel.records()[0];
    assert.equal(firstRetained.kind, 'frame');
    assert.equal(firstRetained.elided, true);
    assert.equal(firstRetained.native, null);

    // Deliver with when: 'after_turn' -> queued
    const d2 = await kernel.deliver({ inputId: 'in-2', text: 'queued task', when: 'after_turn' });
    assert.deepEqual(d2, { landed: 'queued', inputId: 'in-2' });
    assert.equal(fake.queued.length, 1);

    // Deliver with when: 'interrupt' -> cancels active turn via steer-cancel, waits for turn_ended, re-prompts
    const interruptPromise = kernel.deliver({
      inputId: 'in-3',
      text: 'urgent pivot',
      when: 'interrupt',
      maxWaitForToolsMs: 100,
    });

    // Give interrupt microtasks a tick to issue abort, then emit turn_ended(cancelled)
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(fake.aborts, ['steer']);
    fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);

    const d3 = await interruptPromise;
    assert.deepEqual(d3, { landed: 'interrupted_and_prompted', inputId: 'in-3' });
    assert.equal(fake.prompts[fake.prompts.length - 1].inputId, 'in-3');

    // Verify fold equivalence between kernel live O(1) state and full record replay
    const replayed = kernel.records().reduce(
      (acc, rec) => reduceHarnessRecord(acc, rec, 'sess-root'),
      createInitialFoldedState('sess-root'),
    );
    assert.equal(kernel.foldedState().value.turnCount, replayed.turnCount);
    assert.equal(kernel.model().value, replayed.model);

    // Complete turn and seal idempotently
    fake.emitFrame([{ type: 'text_delta', text: 'Done.' }]);
    fake.emitFrame([{ type: 'turn_ended', outcome: 'completed' }]);
    const sum1 = await kernel.seal();
    const sum2 = await kernel.seal();
    assert.strictEqual(sum1, sum2);
    assert.equal(sum1.outcome, 'completed');
    assert.equal(sum1.finalText, 'Done.');
    assert.equal(fake.getDisposedCount(), 1);

    // Post-seal deliver rejects cleanly
    const postSeal = await kernel.deliver({ text: 'after close' });
    assert.equal(postSeal.landed, 'rejected');
    assert.equal(postSeal.code, 'sealed');

    unsubBad();
    unsubGood();
  });

  it('aborts with stop > steer priority and drops pending interrupt', async () => {
    const fake = createFakeSpi({}, { supportsSteerMethod: false });
    const kernel = createHarnessSession(fake.spi, { rootSessionId: 'sess-root' });

    await kernel.deliver({ inputId: 't1', text: 'start' });
    const interruptPromise = kernel.deliver({ inputId: 't2', text: 'pivot', when: 'interrupt' });
    await new Promise((r) => setTimeout(r, 10));

    // Higher priority stop arrives before turn settles -> must NOT re-dispatch prompt for t2
    await kernel.abort('stop');
    assert.deepEqual(fake.aborts, ['steer']); // single cancel per prompt preserved
    fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);

    const outcome = await interruptPromise;
    assert.equal(outcome.landed, 'rejected');
    assert.equal(fake.prompts.length, 1);

    await kernel.dispose();
  });

  it('succeeds on deliver({ when: "interrupt" }) when spi.abort() awaits turn settlement and preserves steerState on busy prompt', async () => {
    const fake = createFakeSpi({}, { supportsSteerMethod: false });
    let activeTurn = false;
    const origPrompt = fake.spi.prompt.bind(fake.spi);
    const syncSettlingSpi: HarnessSessionSpi = {
      ...fake.spi,
      async prompt(input) {
        if (activeTurn) {
          return { ok: false, code: 'busy', message: 'A turn is already active', requestId: input.inputId };
        }
        activeTurn = true;
        return origPrompt(input);
      },
      async abort(reason = 'stop') {
        fake.aborts.push(reason);
        // Simulate StreamJsonSessionSpi / MockHarnessSessionSpi settling the turn BEFORE abort() returns
        activeTurn = false;
        fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);
        return { ok: true, requestId: `abort-${fake.aborts.length}` };
      },
    };

    const kernel = createHarnessSession(syncSettlingSpi, { rootSessionId: 'sess-root' });
    const first = await kernel.deliver({ inputId: 't-active', text: 'first turn' });
    assert.deepEqual(first, { landed: 'prompted', inputId: 't-active' });

    // Rejected busy prompt must NOT clobber active turn steerState
    const busyRes = await kernel.prompt({ inputId: 't-busy', text: 'should be busy' });
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.code, 'busy');

    // deliver({ when: 'interrupt' }) must capture pendingSteer even when spi.abort() settles turn before resolving
    const interrupted = await kernel.deliver({ inputId: 't-pivot', text: 'pivot now', when: 'interrupt' });
    assert.deepEqual(interrupted, { landed: 'interrupted_and_prompted', inputId: 't-pivot' });
    assert.deepEqual(fake.aborts, ['steer']);
    assert.equal(fake.prompts.at(-1)?.inputId, 't-pivot');

    await kernel.dispose();
  });
});

describe('spawner/home-seeder: inherit, ephemeral, and persistent lifecycles', () => {
  it('seeds ephemeral and persistent homes cleanly, skips transient/symlink entries, and cleans up safely', async () => {
    const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-seeder-test-'));
    const seedDir = path.join(tmpBase, 'seed');
    const persistentRoot = path.join(tmpBase, 'persistent');
    const ephemeralRoot = path.join(tmpBase, 'ephemeral');

    try {
      await fsp.mkdir(path.join(seedDir, 'sub'), { recursive: true });
      await fsp.mkdir(path.join(seedDir, 'cache'), { recursive: true });
      await fsp.writeFile(path.join(seedDir, 'config.json'), '{"theme":"dark"}', 'utf8');
      await fsp.writeFile(path.join(seedDir, 'sub', 'prefs.txt'), 'v1', 'utf8');
      await fsp.writeFile(path.join(seedDir, 'cache', 'blob.bin'), 'skip-me', 'utf8');
      await fsp.writeFile(path.join(seedDir, 'agent.lock'), 'skip-lock', 'utf8');
      await fsp.writeFile(path.join(seedDir, 'state.db-wal'), 'skip-wal', 'utf8');
      await fsp.symlink(path.join(seedDir, 'config.json'), path.join(seedDir, 'link.json'));

      // 1. Inherit mode
      const inherited = await prepareSeededHome({ mode: 'inherit', baseEnv: { HOME: seedDir } });
      assert.equal(inherited.homeDir, seedDir);
      assert.equal(inherited.seededFiles, 0);
      await inherited.cleanup();
      assert.equal(fs.existsSync(seedDir), true);

      // 2. Ephemeral mode with attached child process teardown
      const eph = await prepareSeededHome({
        mode: 'ephemeral',
        seedHomeDir: seedDir,
        ephemeralRootDir: ephemeralRoot,
        baseEnv: { PATH: process.env.PATH ?? '' },
      });
      assert.equal(eph.seededFiles, 2);
      assert.equal(eph.env.HOME, eph.homeDir);
      assert.equal(eph.env.XDG_CONFIG_HOME, path.join(eph.homeDir, '.config'));
      assert.equal(fs.existsSync(path.join(eph.homeDir, 'config.json')), true);
      assert.equal(fs.existsSync(path.join(eph.homeDir, 'sub', 'prefs.txt')), true);
      assert.equal(fs.existsSync(path.join(eph.homeDir, 'cache', 'blob.bin')), false);
      assert.equal(fs.existsSync(path.join(eph.homeDir, 'agent.lock')), false);
      assert.equal(fs.existsSync(path.join(eph.homeDir, 'state.db-wal')), false);
      assert.equal(fs.existsSync(path.join(eph.homeDir, 'link.json')), false);

      // Spawn a short-lived detached sleeper to verify process-tree teardown on cleanup
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        detached: true,
        stdio: 'ignore',
      });
      const exitWait = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      eph.attachProcess({ pid: child.pid, detached: true, graceMs: 200 });
      await eph.cleanup();
      await exitWait;
      // Idempotent second cleanup
      await eph.cleanup();
      assert.equal(fs.existsSync(eph.homeDir), false);

      // 3. Persistent mode preserves existing files and survives cleanup
      const pers1 = await prepareSeededHome({
        mode: 'persistent',
        seedHomeDir: seedDir,
        persistentRootDir: persistentRoot,
        slotId: 'slot/01',
        actorId: 'actor:alpha',
      });
      assert.equal(pers1.seededFiles, 2);
      await fsp.writeFile(path.join(pers1.homeDir, 'config.json'), '{"theme":"custom"}', 'utf8');
      await pers1.cleanup();
      assert.equal(fs.existsSync(pers1.homeDir), true);

      // Re-seeding same persistent slot/actor must NOT overwrite existing actor files
      const pers2 = await prepareSeededHome({
        mode: 'persistent',
        seedHomeDir: seedDir,
        persistentRootDir: persistentRoot,
        slotId: 'slot/01',
        actorId: 'actor:alpha',
      });
      assert.equal(pers2.homeDir, pers1.homeDir);
      assert.equal(pers2.seededFiles, 0);
      assert.equal(await fsp.readFile(path.join(pers2.homeDir, 'config.json'), 'utf8'), '{"theme":"custom"}');
    } finally {
      await fsp.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it('LocalProcessSpawner.killTree reaps detached setsid() grandchildren that ignore SIGTERM', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX detached setsid() grandchild test');
      return;
    }
    const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-local-spawner-pgkill-'));
    const pidFile = path.join(tmpBase, 'grandchild.pid');
    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    };
    let grandchildPid = 0;
    try {
      const spawner = createLocalProcessSpawner({ defaultGraceMs: 120, orphanSweepGraceMs: 120 });
      const parentScript = [
        `const { spawn } = require('node:child_process');`,
        `const fs = require('node:fs');`,
        `const gc = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000);'], { detached: true, stdio: 'ignore' });`,
        `gc.unref();`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid), 'utf8');`,
        `process.stdout.write('READY\\n');`,
        `setInterval(() => {}, 60000);`,
      ].join(' ');
      const handle = await spawner.spawn({
        bin: process.execPath,
        args: ['-e', parentScript],
        cwd: tmpBase,
        env: { ...process.env },
      });

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for READY')), 5_000);
        let buf = '';
        handle.child.stdout?.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      grandchildPid = Number.parseInt(await fsp.readFile(pidFile, 'utf8'), 10);
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1, 'grandchild pid recorded');
      assert.notEqual(grandchildPid, handle.pid, 'grandchild must be a separate process');
      assert.equal(isPidAlive(grandchildPid), true, 'grandchild alive before killTree');

      await handle.killTree(120);
      await handle.cleanup();

      assert.equal(isPidAlive(grandchildPid), false, 'detached setsid() grandchild must be dead after killTree');
      if (handle.pid) {
        assert.equal(isPidAlive(handle.pid), false, 'root child must be dead after killTree');
      }
    } finally {
      if (grandchildPid > 1) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already dead */ }
      }
      await fsp.rm(tmpBase, { recursive: true, force: true });
    }
  });
});

describe('bounded StreamJson turn text buffer and FoldCheckpointStore / artifacts bounds', () => {
  it('bounds StreamJsonSessionSpi turn text accumulation via UTF-8-safe head+tail window', async () => {
    const buf = createBoundedTurnTextBuffer(1024);
    buf.push('首部上下文：初始化正常\n');
    for (let i = 0; i < 120; i += 1) {
      buf.push(`块-${i}-中文🔥-${'x'.repeat(64)}\n`);
    }
    buf.push('尾部结论：全部完成');

    assert.equal(buf.truncated, true);
    assert.equal(buf.hasChunks, true);
    assert.equal(buf.hasNonEmptyText, true);
    assert.ok(buf.retainedBytes <= 1024);
    const rendered = buf.toString();
    assert.ok(Buffer.byteLength(rendered, 'utf8') <= 1024);
    assert.equal(rendered.includes('\uFFFD'), false);
    assert.match(rendered, /首部上下文：初始化正常/);
    assert.match(rendered, /output truncated: \d+ bytes omitted/);
    assert.match(rendered, /尾部结论：全部完成/);

    // Also verify StreamJsonSessionSpi synthesizes bounded finalText on clean exit when requireTerminalResultFrame=false
    const spi = new StreamJsonSessionSpi({
      driverId: 'test-stream-bounded',
      capabilities: {
        driverId: 'test-stream-bounded',
        transport: 'stdio',
        supportsResume: false,
        supportsPersistentSession: false,
        supportsSteer: false,
        supportsCancel: true,
        supportsSubagents: false,
        supportsBackgroundTasks: false,
        supportsPermissionPrompts: false,
        supportedSandboxModes: ['full_access'],
        supportedPermissionModes: ['full_access'],
      },
      maxTurnTextBytes: 2048,
      requireTerminalResultFrame: false,
      buildTurnSpawn: () => ({
        bin: process.execPath,
        args: [
          '-e',
          [
            `console.log(JSON.stringify({ text: 'HEAD_TOKEN_' }));`,
            `for (let i = 0; i < 200; i++) console.log(JSON.stringify({ text: 'M'.repeat(64) }));`,
            `console.log(JSON.stringify({ text: '_TAIL_TOKEN' }));`,
          ].join(' '),
        ],
        cwd: os.tmpdir(),
        env: { ...process.env },
      }),
      createLineAdapter: () => ({
        parseLine(line) {
          const parsed = JSON.parse(line) as { text: string };
          return {
            frameType: 'mock/text',
            native: parsed,
            events: [{ type: 'text_delta', text: parsed.text, provisional: false }],
          };
        },
      }),
    });

    const endedTexts: string[] = [];
    const done = new Promise<void>((resolve) => {
      spi.subscribeRaw((rec) => {
        if (rec.kind === 'frame') {
          for (const ev of rec.events) {
            if (ev.type === 'turn_ended') {
              endedTexts.push(ev.finalText ?? '');
              resolve();
            }
          }
        }
      });
    });

    const p = await spi.prompt({ inputId: 'in-bounded-1', text: 'stream large output' });
    assert.equal(p.ok, true);
    await done;
    await spi.dispose();

    assert.equal(endedTexts.length, 1);
    assert.ok(Buffer.byteLength(endedTexts[0]!, 'utf8') <= 2048);
    assert.match(endedTexts[0]!, /^HEAD_TOKEN_/);
    assert.match(endedTexts[0]!, /_TAIL_TOKEN$/);
    assert.match(endedTexts[0]!, /output truncated:/);
  });

  it('evicts old FoldCheckpointStore snapshots, resets artifacts on turn_started, caps per-turn artifacts, and preserves UTF-16 surrogates', () => {
    const store = createFoldCheckpointStore('root-s', {
      checkpointInterval: 2,
      maxCheckpoints: 4,
    });

    let seq = 0;
    // Turn 1: produces 300 artifacts -> capped at MAX_FOLDED_ARTIFACTS (256)
    store.applyEvent({
      type: 'turn_started',
      inputId: 'turn-1',
      sessionId: 'root-s',
      agentPath: [],
      seq: ++seq,
      receivedAt: seq * 10,
    });
    for (let i = 0; i < 300; i += 1) {
      store.applyEvent({
        type: 'artifact_produced',
        artifact: { id: `art-${i}`, kind: 'file', path: `/tmp/f-${i}` },
        sessionId: 'root-s',
        agentPath: [],
        seq: ++seq,
        receivedAt: seq * 10,
      });
    }
    const turn1Snap = store.snapshot().state;
    assert.equal(turn1Snap.artifacts.length, MAX_FOLDED_ARTIFACTS);
    assert.equal(turn1Snap.artifacts[0]?.id, `art-${300 - MAX_FOLDED_ARTIFACTS}`);
    assert.equal(turn1Snap.artifacts[MAX_FOLDED_ARTIFACTS - 1]?.id, 'art-299');
    assert.ok(store.checkpointCount() <= 4, `checkpointCount ${store.checkpointCount()} must be <= 4`);

    // Turn 2: turn_started MUST reset artifacts to [] so prior turns' artifacts do not accumulate indefinitely
    store.applyEvent({
      type: 'turn_started',
      inputId: 'turn-2',
      sessionId: 'root-s',
      agentPath: [],
      seq: ++seq,
      receivedAt: seq * 10,
    });
    assert.deepEqual(store.snapshot().state.artifacts, []);

    for (let i = 0; i < 20; i += 1) {
      store.applyEvent({
        type: 'text_delta',
        text: `chunk-${i} `,
        sessionId: 'root-s',
        agentPath: [],
        seq: ++seq,
        receivedAt: seq * 10,
      });
    }
    assert.equal(store.checkpointCount(), 4);
    // Asking for an evicted historical seq returns the safe seq=0 initial anchor (<= requested seq)
    const oldAnchor = store.getCheckpointAtOrBefore(3);
    assert.equal(oldAnchor.seq, 0);
    assert.deepEqual(oldAnchor.state.artifacts, []);
    const recentAnchor = store.getCheckpointAtOrBefore(seq);
    assert.ok(recentAnchor.seq > 300 && recentAnchor.seq <= seq);

    // Surrogate-safe bounded fold text helper
    const emojiStream = appendBoundedFoldText('HEAD🚀' + '🔥'.repeat(80), '✨'.repeat(80) + 'TAIL🎯', 128);
    assert.ok(emojiStream.length <= 128);
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiStream), false);
    assert.ok(emojiStream.startsWith('HEAD🚀'));
    assert.ok(emojiStream.endsWith('TAIL🎯'));
  });
});
