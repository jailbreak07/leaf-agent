import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyRunnerFailureTag,
  isFatalClient400Reason,
  isProviderHttpFailureReason,
} from '../../cli/src/runner-daemon-helpers.ts';
import {
  detectAccountFatal as detectExecdAccountFatal,
  detectStderrAccountFatal as detectExecdStderrAccountFatal,
} from '../../execd/src/index.ts';
import { classifyFailure, isBillingFailure, isRetryableAgyGrpcError, type ClassifiedFailure } from '../../harness/src/index.ts';
import {
  ProviderHttpError,
  classifyError,
  classifySlotFailure,
  isFatalActorRequestError,
  isQuotaOrRateLimitFailure,
  reconcileKernelAccountFatal,
} from '../src/index.ts';
import { classifyStructuredTurnFailureFromError, toStructuredTurnFailure } from '../src/harness-turn-executors.ts';
import {
  detectAccountFatal as detectRunnerAccountFatal,
  detectStderrAccountFatalNarrow,
} from '../src/harness-usage-and-fatal.ts';
import { classifyReleaseTurnOutcome } from '../src/release-turn-outcome.ts';
import { detectDeterministicConfigRejection, isRetryableNon429Failure } from '../src/turn-retry-policy.ts';

const httpErr = (provider: string, status: number, body: string) =>
  new ProviderHttpError({ provider, status, body });

describe('Error classification parity over @leaf/harness SSOT', () => {
  it('classifies HTTP 400/401/402/403/404/407/413/429/500/503/529 consistently across harness, slot, pi-core, and cli helpers', () => {
    // 400 invalid request
    assert.equal(classifyFailure({ httpStatus: 400, message: 'invalid_request_error' }).invalidRequest, true);
    assert.equal(classifyError(httpErr('anthropic', 400, 'invalid_request_error')).kind, 'request');
    assert.equal(isFatalClient400Reason('anthropic HTTP 400: invalid_request_error'), true);
    assert.equal(classifyRunnerFailureTag('anthropic HTTP 400: invalid_request_error'), 'fatal_4xx');

    // 401 auth expired
    assert.equal(classifyFailure({ httpStatus: 401, message: 'HTTP 401 Unauthorized' }).kind, 'auth');
    assert.equal(classifySlotFailure({ httpStatus: 401, text: 'HTTP 401 Unauthorized' }).outcome, 'auth_expired');
    assert.equal(classifyError(httpErr('openai', 401, 'Unauthorized')).kind, 'auth');
    assert.equal(isFatalClient400Reason('HTTP 401 Unauthorized'), false);

    // 402 billing
    assert.equal(classifyFailure({ httpStatus: 402, message: 'Payment required' }).kind, 'billing');
    const piBilling = classifyError(httpErr('openai', 402, 'Payment required'));
    assert.equal(piBilling.status, 402);
    assert.equal(piBilling.billing, true);
    assert.equal(isBillingFailure(piBilling), true);

    // 403 account_fatal (explicit suspension)
    const msg403 = 'HTTP 403 Forbidden: Account suspended';
    assert.equal(classifyFailure({ httpStatus: 403, message: msg403 }).kind, 'account_fatal');
    assert.equal(classifySlotFailure({ httpStatus: 403, stderr: msg403 }).outcome, 'account_fatal');
    assert.ok(detectExecdAccountFatal(msg403, 403));
    assert.ok(detectExecdStderrAccountFatal(msg403));
    assert.equal(isQuotaOrRateLimitFailure(msg403, ''), false);

    // 404 model unavailable
    assert.equal(classifyFailure({ httpStatus: 404, message: 'HTTP 404 model_not_found' }).kind, 'model_unavailable');
    assert.equal(classifyRunnerFailureTag('HTTP 404 model_not_found'), 'model_404');
    assert.equal(isFatalClient400Reason('HTTP 404 model_not_found'), false);

    // 407 proxy error
    assert.equal(classifyFailure({ httpStatus: 407, message: 'HTTP 407 Proxy authentication required' }).proxyError, true);
    assert.equal(classifySlotFailure({ stderr: 'HTTP 407 Proxy authentication required' }).outcome, 'proxy_error');

    // 413 context length
    assert.equal(classifyFailure({ httpStatus: 413, message: 'Payload too large' }).kind, 'context_length');
    assert.equal(classifyError(httpErr('anthropic', 413, 'too large')).kind, 'context_length');
    assert.equal(isFatalClient400Reason('HTTP 413 prompt is too long'), false);

    // 429 rate limit
    assert.equal(classifyFailure({ httpStatus: 429, message: 'HTTP 429 Too Many Requests' }).kind, 'rate_limited');
    assert.equal(classifySlotFailure({ stderr: 'HTTP 429 Too Many Requests' }).outcome, 'rate_limit');
    assert.equal(isQuotaOrRateLimitFailure('', 'HTTP 429 Too Many Requests'), true);
    assert.equal(isProviderHttpFailureReason('HTTP 429 Too Many Requests'), true);
    assert.equal(isFatalClient400Reason('HTTP 429 Too Many Requests'), false);

    // 500 / 503 / 529
    assert.equal(classifyFailure({ httpStatus: 500, message: 'HTTP 500 internal server error' }).kind, 'provider');
    assert.equal(classifyError(httpErr('openai', 500, 'err')).kind, 'transport');
    assert.equal(isProviderHttpFailureReason('HTTP 500 internal server error'), true);
    assert.equal(classifyFailure({ httpStatus: 503, message: 'HTTP 503 service unavailable' }).kind, 'overloaded');
    assert.equal(classifyError(httpErr('openai', 503, 'Service Unavailable')).kind, 'transport');
    assert.equal(isQuotaOrRateLimitFailure('HTTP 503 Service Unavailable', ''), false);
    assert.equal(classifyFailure({ httpStatus: 529, message: 'HTTP 529 overloaded' }).kind, 'overloaded');
    assert.equal(classifyError(httpErr('anthropic', 529, 'overloaded')).kind, 'throttle');
  });

  it('never triggers account_fatal on routine curl/npm/git 403 tool stderr across all entry points', () => {
    for (const sample of [
      'curl: (22) The requested URL returned error: HTTP 403',
      'npm ERR! status code 403 Forbidden',
      "fatal: unable to access 'https://example.com/repo.git': The requested URL returned error: 403",
      'remote: Permission denied to repo.git',
    ]) {
      assert.notEqual(classifyFailure({ httpStatus: 403, message: sample }).kind, 'account_fatal');
      assert.notEqual(classifySlotFailure({ httpStatus: 403, stderr: sample }).outcome, 'account_fatal');
      assert.equal(detectExecdAccountFatal(sample, 403), null);
      assert.equal(detectExecdStderrAccountFatal(sample), null);
    }
  });

  it('covers error-classifier regressions across slot, runner fatal, pi-core, and cli helpers', () => {
    const proxyOverrideRules = [
      { priority: 50, outcome: 'proxy_error' as const, messagePatterns: ['corporate proxy'] },
    ];
    assert.equal(
      detectStderrAccountFatalNarrow('HTTP 403 account suspended via corporate proxy', { errorRules: proxyOverrideRules }),
      null,
    );
    assert.equal(classifyFailure({ httpStatus: 404, message: 'too many tokens' }).kind, 'model_unavailable');
    assert.equal(classifyFailure({ httpStatus: 400, message: 'upstream failure' }).invalidRequest, true);
    assert.equal(classifyFailure({ httpStatus: 400, message: 'try again later' }).invalidRequest, true);

    assert.equal(classifySlotFailure({ httpStatus: 403, text: 'RESOURCE_EXHAUSTED rate limit exceeded' }).outcome, 'rate_limit');
    assert.equal(classifySlotFailure({ httpStatus: 403, text: 'tunneling socket could not be established' }).outcome, 'proxy_error');
    assert.equal(classifySlotFailure({ httpStatus: 401, text: 'account suspended' }).outcome, 'auth_expired');

    assert.equal(classifyError(httpErr('openai', 407, 'Proxy Authentication Required')).kind, 'transport');
    assert.equal(isFatalClient400Reason('HTTP 407 Proxy Authentication Required'), false);
    assert.notEqual(classifyRunnerFailureTag('HTTP 407 Proxy Authentication Required'), 'fatal_4xx');
    assert.equal(isFatalClient400Reason('HTTP 402 Payment Required'), false);
    assert.equal(classifyError(httpErr('google', 400, '{"error":{"status":"RESOURCE_EXHAUSTED"}}')).kind, 'throttle');

    assert.equal(classifyError(httpErr('openai', 429, 'Quota resets in 2m')).retryAfterMs, 120_000);
    assert.equal(classifyError(httpErr('openai', 503, 'Retry-After: 25')).retryAfterMs, 25_000);
    assert.equal(classifyError(httpErr('google', 500, '{"error":{"details":[{"retryDelay":"18s"}]}}')).retryAfterMs, 18_000);

    for (const message of ['Failed after 403 retries', 'HTTP 403 Forbidden: private repo']) {
      assert.equal(detectRunnerAccountFatal({ exitCode: 1, text: '', stderr: '', events: [{ type: 'error', message }] }), null);
    }

    const slotRetry = classifySlotFailure({
      text: '{"error":{"code":429,"details":[{"retryDelay":"45s"}]}}',
      stderr: 'extra stderr',
    });
    assert.equal(slotRetry.outcome, 'rate_limit');
    assert.equal(slotRetry.retryAfterMs, 60_000);
    assert.equal(classifyError(new Error('permission_denied')).kind, 'auth');
    assert.equal(isQuotaOrRateLimitFailure('API returned 429', ''), true);
  });

  it('covers error-classifier monotonic priority, 402 non-fatal-request, SSOT gates, and turn_ended suppression', () => {
    const err402 = httpErr('openai', 402, 'Payment required');
    const cls402 = classifyError(err402);
    assert.equal(cls402.kind, 'unknown');
    assert.equal(cls402.retryable, false);
    assert.equal(cls402.status, 402);
    assert.equal(isFatalActorRequestError(err402), false);

    assert.equal(classifyError(httpErr('google', 403, '{"error":{"status":"RESOURCE_EXHAUSTED"}}')).kind, 'throttle');

    assert.equal(detectExecdAccountFatal('RESOURCE_EXHAUSTED: quota exceeded', 403), null);
    assert.equal(detectExecdAccountFatal('tunneling socket could not be established', 403), null);
    assert.equal(detectExecdAccountFatal('account suspended', 401), null);
    assert.equal(detectExecdAccountFatal('HTTP 401: account suspended'), null);

    const turnEndedFatalRes = {
      exitCode: 1,
      text: '',
      stderr: '',
      events: [{
        type: 'turn_ended',
        failure: { kind: 'account_fatal', httpStatus: 403, message: 'HTTP 403 blocked by corporate proxy' },
      }],
    };
    const proxyRule = [{ priority: 50, outcome: 'proxy_error' as const, messagePatterns: ['corporate proxy'] }];
    assert.equal(detectRunnerAccountFatal(turnEndedFatalRes, { errorRules: proxyRule }), null);

    const prevRulesEnv = process.env.LEAF_PROVIDER_ERROR_RULES_JSON;
    try {
      process.env.LEAF_PROVIDER_ERROR_RULES_JSON = JSON.stringify(proxyRule);
      assert.equal(detectRunnerAccountFatal(turnEndedFatalRes), null);
    } finally {
      if (prevRulesEnv === undefined) delete process.env.LEAF_PROVIDER_ERROR_RULES_JSON;
      else process.env.LEAF_PROVIDER_ERROR_RULES_JSON = prevRulesEnv;
    }

    assert.equal(isFatalClient400Reason('HTTP 400 permission_denied'), false);
    assert.equal(classifyError(httpErr('anthropic', 400, 'permission_denied')).kind, 'auth');
    assert.equal(classifySlotFailure({ httpStatus: 429, text: '{"retryDelay":"0s"}; resets in 5m' }).retryAfterMs, 315_000);
  });
});

describe('agy upstream gRPC EOF network disconnect classification', () => {
  const PROD_AGY_GRPC_EOF_STDERR = [
    'error: There was a network issue connecting to the server, please try again.',
    'AGY_ERROR: {"short_error":"agent executor error: generating and executing: request failed: Post \\"https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse\\": EOF","status":"UNKNOWN","error_code":2,"code_kind":"grpc","retryable":true,"details":[]}',
  ].join('\n');

  it('classifies exact production agy gRPC EOF stderr as retryable provider / upstream_fault', () => {
    assert.equal(isRetryableAgyGrpcError(PROD_AGY_GRPC_EOF_STDERR), true);
    const failure = classifyFailure({ message: PROD_AGY_GRPC_EOF_STDERR, exitCode: 1 });
    assert.equal(failure.kind, 'provider');
    assert.equal(failure.retryable, true);
    assert.deepEqual(
      classifyReleaseTurnOutcome({
        status: 'failed',
        exitCode: 1,
        failed: true,
        stderr: PROD_AGY_GRPC_EOF_STDERR,
        errorMessage: PROD_AGY_GRPC_EOF_STDERR,
      }),
      { outcomeClass: 'upstream_fault', failureKind: 'provider' },
    );
  });

  it('recognizes each upstream agy network disconnect signal independently', () => {
    const cases: Array<[string, boolean]> = [
      ['error: There was a network issue connecting to the server, please try again.', false],
      ['AGY_ERROR: {"short_error":"agent executor error: stream interrupted","status":"UNKNOWN","error_code":2,"code_kind":"grpc","retryable":true}', true],
      ['AGY_ERROR: {"short_error":"request failed","status":"UNKNOWN","code_kind":"grpc","retryable":true,"extra":"cut-off', true],
      ['request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": unexpected EOF', false],
    ];
    for (const [sample, expectGrpcHelper] of cases) {
      if (expectGrpcHelper) assert.equal(isRetryableAgyGrpcError(sample), true);
      const failure = classifyFailure({ message: sample, exitCode: 1 });
      assert.equal(failure.kind, 'provider');
      assert.equal(failure.retryable, true);
      assert.deepEqual(
        classifyReleaseTurnOutcome({ status: 'failed', exitCode: 1, stderr: sample }),
        { outcomeClass: 'upstream_fault', failureKind: 'provider' },
      );
    }
  });

  it('stays fail-closed for non-retryable AGY_ERROR, loopback EOF, local infra errors, and higher-priority auth/rate-limit codes', () => {
    const nonRetryableAgy =
      'AGY_ERROR: {"short_error":"bad payload","status":"UNKNOWN","error_code":2,"code_kind":"grpc","retryable":false}';
    assert.equal(isRetryableAgyGrpcError(nonRetryableAgy), false);
    assert.equal(classifyFailure({ message: nonRetryableAgy, exitCode: 1 }).kind, 'runtime_exited');
    assert.equal(classifyFailure({ message: nonRetryableAgy, exitCode: 1 }).retryable, false);
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', exitCode: 1, stderr: nonRetryableAgy }),
      { outcomeClass: 'local_fault', failureKind: 'runtime_exited' },
    );

    const loopbackEof = 'request failed: Post "http://127.0.0.1:4100/rpc": EOF';
    assert.equal(classifyFailure({ message: loopbackEof, exitCode: 1 }).kind, 'runtime_exited');
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', exitCode: 1, stderr: loopbackEof }),
      { outcomeClass: 'local_fault', failureKind: 'runtime_exited' },
    );

    const authGrpc =
      'AGY_ERROR: {"short_error":"token rejected","status":"UNAUTHENTICATED","error_code":16,"code_kind":"grpc","retryable":true}';
    assert.equal(classifyFailure({ message: authGrpc, exitCode: 1 }).kind, 'auth');

    const rateLimitedGrpc =
      'AGY_ERROR: {"short_error":"quota hit","status":"RESOURCE_EXHAUSTED","error_code":8,"code_kind":"grpc","retryable":true}';
    assert.equal(classifyFailure({ message: rateLimitedGrpc, exitCode: 1 }).kind, 'rate_limited');
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', exitCode: 1, stderr: rateLimitedGrpc }),
      { outcomeClass: 'upstream_fault', failureKind: 'rate_limited' },
    );

    const localEnoent = 'spawn agy ENOENT\nerror: There was a network issue connecting to the server';
    assert.deepEqual(
      classifyReleaseTurnOutcome({ status: 'failed', exitCode: 1, stderr: localEnoent }),
      { outcomeClass: 'local_fault', failureKind: 'runtime_exited' },
    );
  });
});

describe('runner structuredFailure restoration from execd RPC', () => {
  it('restores 429 cooldown timing from retryAfterMs and resetsAtMs', () => {
    const nowMs = 1_700_000_000_000;
    const resetsAtFailure: ClassifiedFailure = {
      kind: 'rate_limited',
      message: 'Quota exceeded',
      retryable: true,
      httpStatus: 429,
      code: 'rate_limit_exceeded',
      resetsAtMs: nowMs + 90_000,
    };

    const restored = toStructuredTurnFailure(resetsAtFailure, nowMs);
    assert.ok(restored);
    assert.equal(restored.kind, 'rate_limited');
    assert.equal(restored.httpStatus, 429);
    assert.equal(restored.code, 'rate_limit_exceeded');
    assert.equal(restored.resetsAtMs, nowMs + 90_000);
    assert.equal(restored.retryAfterMs, 90_000);
  });

  it('restores configRefused / invalidRequest and short-circuits retries deterministically', () => {
    const configRefusal: ClassifiedFailure = {
      kind: 'provider',
      message: 'Unsupported reasoning effort level',
      retryable: false,
      httpStatus: 400,
      configRefused: true,
      invalidRequest: true,
      refusedOption: 'effort',
    };

    const restored = toStructuredTurnFailure(configRefusal);
    assert.ok(restored);
    assert.equal(restored.configRefused, true);
    assert.equal(restored.invalidRequest, true);
    assert.equal(restored.nonRetryable, true);
    assert.equal(restored.refusedOption, 'effort');

    const det = detectDeterministicConfigRejection({ structuredFailure: restored });
    assert.ok(det, 'detectDeterministicConfigRejection must trigger for configRefused');

    const retryable = isRetryableNon429Failure({
      accountFatal: null,
      isQuotaOrRateLimit: false,
      effectiveInterrupted: false,
      effectiveTimedOut: false,
      exitCode: 1,
      structuredFailure: restored,
    });
    assert.equal(retryable, false, 'configRefused / invalidRequest must short-circuit retries');
  });

  it('detects agy "is not recognized as a known model" as deterministic model_unavailable on attempt 1', () => {
    const det = detectDeterministicConfigRejection({
      stderr: 'error: invalid model selection (gemini-2.5-pro): model gemini-2.5-pro is not recognized as a known model',
      reason: 'agy_cli_exit_code:1',
    });
    assert.ok(det, 'expected deterministic rejection for unrecognized agy model');
    assert.equal(det.code, 'model_unavailable');
  });

  it('structured 403 quota/rate_limited triggers slot failover instead of account_fatal, and HTTP 400 billing/quota/context_length never locks retries as invalid_config_option', () => {
    // 1. Structured 403 with authoritative failureKind='quota'|'rate_limited' must route to cooldown/failover
    assert.equal(
      isQuotaOrRateLimitFailure('Upstream gateway rejected tier quota', '', {
        httpStatus: 403,
        failureKind: 'quota',
      }),
      true,
    );
    assert.equal(
      isQuotaOrRateLimitFailure('Upstream gateway throttled workspace', '', {
        httpStatus: 403,
        failureKind: 'rate_limited',
      }),
      true,
    );
    // Explicit 403 account ban still stays false (account_fatal wins)
    assert.equal(
      isQuotaOrRateLimitFailure('HTTP 403 Account suspended for ToS violation', '', {
        httpStatus: 403,
        failureKind: 'quota',
      }),
      false,
    );
    // reconcileKernelAccountFatal never promotes a bare non-explicit 403 into account_fatal
    assert.equal(
      reconcileKernelAccountFatal({
        existing: null,
        exitCode: 1,
        timedOut: false,
        text: 'Organization spend limit exceeded',
        stderr: '',
        httpStatus: 403,
      }),
      null,
    );

    // 2. HTTP 400 billing / quota / context_length (even carrying invalid_request_error prose or stale invalidRequest:true)
    //    must NOT be stamped nonRetryable/invalidRequest or misclassified as invalid_config_option!
    for (const sample of [
      {
        kind: 'billing' as const,
        message: 'invalid_request_error: Your credit balance is too low to access the Anthropic API.',
        retryable: false,
        httpStatus: 400,
        invalidRequest: true,
      },
      {
        kind: 'quota' as const,
        message: 'invalid_request_error: You have reached your specified API usage limits.',
        retryable: false,
        httpStatus: 400,
        invalidRequest: true,
      },
      {
        kind: 'context_length' as const,
        message: 'invalid_request_error: Prompt too long',
        retryable: false,
        httpStatus: 400,
        invalidRequest: true,
      },
      {
        kind: 'billing' as const,
        message: 'Your credit balance is too low.',
        retryable: false,
      },
    ]) {
      const sf = toStructuredTurnFailure(sample);
      assert.ok(sf, `expected structuredFailure preserved for ${sample.kind}`);
      assert.equal(sf.kind, sample.kind);
      assert.equal(sf.invalidRequest, undefined);
      assert.equal(sf.nonRetryable, undefined);
      assert.equal(
        detectDeterministicConfigRejection({ structuredFailure: sf, diagText: sample.message, stderr: sample.message }),
        null,
        `managed ${sample.kind} must never become invalid_config_option`,
      );
      assert.equal(
        isRetryableNon429Failure({
          accountFatal: null,
          isQuotaOrRateLimit: sample.kind === 'quota',
          effectiveInterrupted: false,
          effectiveTimedOut: false,
          exitCode: 1,
          structuredFailure: sf,
        }),
        sample.kind === 'billing' ? false : sample.kind !== 'quota',
      );
    }

    // 3. classifyStructuredTurnFailureFromError preserves billing / overloaded / context_length
    const fromBillingErr = classifyStructuredTurnFailureFromError(
      Object.assign(new Error('Your credit balance is too low to access the Anthropic API.'), { status: 400 }),
    );
    assert.equal(fromBillingErr?.kind, 'billing');
    assert.equal(fromBillingErr?.invalidRequest, undefined);
  });
});
