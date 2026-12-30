import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  DEFAULT_RETRY_ALERT_DETAIL_MAX_CHARS,
  ReadOnlyLocalStore,
  RuntimeRegistry,
  buildRetryExhaustedAlert,
  formatRetryAlertDetail,
  type AgyCliProcessExecutor,
  type InboxRecord,
  type ModelProvider,
  type ModelResponse,
} from '../src/index.ts';
import { classifySlotFailure } from '../src/provider-error-classifier.ts';
import { formatTurnFailureReason } from '../src/runner-loop.ts';
import { DefaultFirstEnabledPolicy } from '../src/runtime-registry.ts';
import { detectDeterministicConfigRejection } from '../src/turn-retry-policy.ts';
import { assertRecord } from './helpers/records.ts';
import { createTestKernel } from './helpers/kernel.ts';

function okResponse(text: string): ModelResponse {
  return { text, toolCalls: [], stopReason: 'stop', usage: { inputTokens: 10, outputTokens: 5, costCents: 0 } };
}

function makeSampleInbox(seq = 7): InboxRecord {
  return {
    seq, refId: null, dedupKey: null, deliverAt: 1_700_000_000_000,
    targetActorId: 'worker-cli', senderId: 'root', kind: 'message', readUrgency: 'now',
    payload: { text: 'Run task on macOS CLI runtime' },
    createdAt: 1_700_000_000_000, drainedAt: null,
  };
}

describe('Retry-After cooldown and RuntimeRegistry model-family isolation', () => {
  for (const [hint, seconds] of [
    ['retry after 2 hours', 7200],
    ['retry after 120 minutes', 7200],
    ['retry after 1h30m', 5400],
    ['Retry-After: 120', 120],
  ] as const) {
    it(`429 ${hint} blocks only the affected model family until expiry`, () => {
      const start = 1_700_000_000_000;
      let now = start;
      const registry = new RuntimeRegistry({
        profiles: [{
          id: 'a', agentType: 'agy', enabled: true, weight: 1, maxConcurrency: 1,
          seedHomeDir: '/unused', upstreamProxyUrl: 'http://127.0.0.1:8080',
        }],
        policy: new DefaultFirstEnabledPolicy(),
        now: () => now,
      });
      const acquire = (modelFamily: 'claude' | 'gemini') => registry.acquire({
        agentType: 'agy', actorId: 'w', modelFamily, nowMs: now,
        priorRuntimeId: null, priorSessionId: null, priorLastTurnAtMs: null, priorCompacted: false,
      });
      const first = acquire('claude');
      assert.ok(first.ok);
      const failure = classifySlotFailure({ text: 'HTTP 429 ' + hint, env: {} });
      assert.equal(failure.retryAfterMs, seconds * 1000);
      first.lease.settle({ kind: 'rate_limit_429', retryAfterMs: failure.retryAfterMs, nowMs: now });
      now += 31_000;
      assert.equal(acquire('claude').ok, false);
      const other = acquire('gemini');
      assert.ok(other.ok);
      other.lease.settle({ kind: 'success', nowMs: now });
      now = start + seconds * 1000 - 1;
      assert.equal(acquire('claude').ok, false);
      now++;
      assert.equal(acquire('claude').ok, true);
    });
  }

  it('preserves subsecond rounding and milliseconds in Retry-After', () => {
    assert.equal(classifySlotFailure({ text: 'HTTP 429 Retry-After: 0.0011 seconds', env: {} }).retryAfterMs, 2);
    assert.equal(classifySlotFailure({ text: 'HTTP 429 Retry-After: 750ms', env: {} }).retryAfterMs, 750);
  });

  it('preserves ~300s retryAfterMs from Kernel actor_quarantined and provider_circuit_open with 0 sync_actions writes', async () => {
    const k = await createTestKernel('leaf-retry-after-q-', {
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: { ...process.env, LEAF_PROVIDER_CB_THRESHOLD: '1', LEAF_PROVIDER_CB_PAUSE_MS: '300000' },
    });
    try {
      for (const id of ['w-q', 'w-cb']) {
        await k.client.upsertActor({ id, kind: 'worker', name: id, status: 'idle', budgetCents: 10_000 });
        await k.client.postInbox({ targetActorId: id, senderId: 'user', kind: 'user_message', payload: { text: 'hi' } });
      }

      await k.client.request({
        op: 'actor.quarantine', actorId: 'w-q', reason: 'rate_limited_429',
        fatal: false, backoffMs: 300_000, countTowardsGlobalCb: false,
      });
      const seqBeforeQ = k.db.getLatestSyncSeq();
      const qSummary = await runFixtureTurn({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath, actorId: 'w-q', sessionId: 'sess-q-1',
      });
      assert.equal(qSummary.status, 'idle');
      assert.equal(qSummary.reason, 'actor_quarantined');
      assert.ok(typeof qSummary.retryAfterMs === 'number' && qSummary.retryAfterMs >= 295_000 && qSummary.retryAfterMs <= 300_000);
      assert.equal(k.db.getLatestSyncSeq(), seqBeforeQ);

      await k.client.request({
        op: 'actor.quarantine', actorId: 'w-q', reason: 'HTTP 503 service_unavailable',
        fatal: false, backoffMs: 300_000, countTowardsGlobalCb: true,
      });
      const seqBeforeCb = k.db.getLatestSyncSeq();
      const cbSummary = await runFixtureTurn({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath, actorId: 'w-cb', sessionId: 'sess-cb-1',
      });
      assert.equal(cbSummary.status, 'idle');
      assert.equal(cbSummary.reason, 'provider_circuit_open');
      assert.ok(typeof cbSummary.retryAfterMs === 'number' && cbSummary.retryAfterMs >= 295_000 && cbSummary.retryAfterMs <= 300_000);
      assert.equal(k.db.getLatestSyncSeq(), seqBeforeCb);
    } finally {
      await k.cleanup();
    }
  });

  it('propagates 300s retryAfterMs from single-runtime CLI 429 output and from RuntimeRegistry all_cooldown', async () => {
    const k = await createTestKernel('leaf-retry-after-429-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const seedHome = path.join(k.dir, 'seed-agy-1');
    fs.mkdirSync(seedHome, { recursive: true });
    try {
      await k.client.upsertActor({
        id: 'w-single-429', kind: 'worker', name: 'w-single-429', model: 'agy/gemini-3', status: 'idle', budgetCents: 10_000,
      });
      await k.client.postInbox({
        targetActorId: 'w-single-429', senderId: 'user', kind: 'user_message', payload: { text: 'hello' },
      });

      const singleSummary = await runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        actorId: 'w-single-429', sessionId: 'sess-single-429', runtimeMode: 'agy-cli',
        agyCliExecutor: async () => ({
          exitCode: 1, timedOut: false, aborted: false, durationMs: 10, stdout: '',
          stderr: 'HTTP 429 RESOURCE_EXHAUSTED Retry-After: 300',
        }),
      });
      assert.equal(singleSummary.status, 'failed');
      assert.equal(singleSummary.reason, 'agy_cli_rate_limited_429');
      assert.equal(singleSummary.retryAfterMs, 300_000);

      const registry = new RuntimeRegistry({
        profiles: [{ id: 'rt-1', agentType: 'agy', enabled: true, seedHomeDir: seedHome, maxConcurrency: 2, weight: 1 }],
        validateIsolation: false,
      });
      registry.recordRateLimit429('rt-1', { retryAfterMs: 300_000, reason: 'HTTP 429' });

      // Resume through the kernel to clear actor backoff before the immediate retry.
      await k.client.request({ op: 'actor.resume', actorId: 'w-single-429' });
      const regSummary = await runTurnLoop({
        dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath,
        actorId: 'w-single-429', sessionId: 'sess-reg-cooldown', runtimeMode: 'agy-cli',
        runtimeRegistry: registry,
        agyCliExecutor: async () => {
          throw new Error('executor must not run when all runtimes are in cooldown');
        },
      });
      assert.equal(regSummary.status, 'busy', regSummary.reason);
      assert.equal(regSummary.reason, 'all_cooldown');
      // Pre-acquire cooldown admission gate returns retryAfterMs without opening a second Kernel turn_attempts row
      const attempts = k.db.raw.prepare("SELECT status, failure_reason FROM turn_attempts WHERE actor_id = 'w-single-429'").all();
      assert.deepEqual(attempts.map(row => [row.status, row.failure_reason]), [
        ['released', 'agy_cli_rate_limited_429'],
      ]);
      assert.ok(typeof regSummary.retryAfterMs === 'number' && regSummary.retryAfterMs >= 295_000 && regSummary.retryAfterMs <= 300_000);
    } finally {
      await k.cleanup();
    }
  });
});

describe('Per-provider independent circuit breaker (Runner + Kernel E2E)', () => {
  it('tripping api:gemini blocks Gemini only, lets Claude complete cleanly, keeps half_open across empty turn.release, and closes on committed probe completion', async () => {
    const k = await createTestKernel('leaf-provider-cb-e2e-', {
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_THRESHOLD: '2',
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_PAUSE_MS: '120',
      },
      logStream: { write: () => {} },
    });
    try {
      await k.client.upsertActor({ id: 'w-gem-1', kind: 'worker', name: 'Gem1', model: 'google/gemini-2.5-pro', status: 'idle', budgetCents: 10_000 });
      await k.client.upsertActor({ id: 'w-gem-empty', kind: 'worker', name: 'GemEmpty', model: 'gemini/gemini-2.5-pro', status: 'idle', budgetCents: 10_000 });
      await k.client.upsertActor({ id: 'w-gem-2', kind: 'worker', name: 'Gem2', model: 'gemini/gemini-2.5-pro', status: 'idle', budgetCents: 10_000 });
      await k.client.upsertActor({ id: 'w-claude', kind: 'worker', name: 'Claude1', model: 'anthropic/claude-sonnet-4', status: 'idle', budgetCents: 10_000 });
      await k.client.postInbox({ targetActorId: 'w-gem-2', senderId: 'user', kind: 'user_message', payload: { text: 'ping gemini' } });
      await k.client.postInbox({ targetActorId: 'w-claude', senderId: 'user', kind: 'user_message', payload: { text: 'ping claude' } });

      await k.client.request({
        op: 'actor.quarantine', actorId: 'w-gem-1', reason: 'HTTP 503: upstream connection aborted',
        fatal: false, backoffMs: 1_000, faultDomain: 'provider_outage',
      });
      const tripped = await k.client.request<{ provider: string; circuitState: string; providerCircuitOpen: boolean }>({
        op: 'actor.quarantine', actorId: 'w-gem-1', reason: 'ECONNRESET: read aborted',
        fatal: false, backoffMs: 1_000, faultDomain: 'provider_outage',
      });
      assert.equal(tripped.provider, 'api:gemini');
      assert.equal(tripped.circuitState, 'open');
      assert.equal(tripped.providerCircuitOpen, true);

      const mockOkProvider: ModelProvider = { kind: 'anthropic', generate: async () => okResponse('ok-reply') };
      const base = { dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath, runtimeMode: 'api' as const };

      const gemBlocked = await runFixtureTurn({ ...base, actorId: 'w-gem-2', sessionId: 'sess-gem-blocked', provider: mockOkProvider });
      assert.equal(gemBlocked.status, 'idle');
      assert.equal(gemBlocked.reason, 'provider_circuit_open');

      const claudeSummary = await runFixtureTurn({ ...base, actorId: 'w-claude', sessionId: 'sess-claude-ok', provider: mockOkProvider });
      assert.equal(claudeSummary.status, 'completed');

      await new Promise((r) => setTimeout(r, 160));
      assert.equal(k.server.scheduler.getProviderCircuitStatus('api:gemini').state, 'half_open');

      const emptyProbe = await runFixtureTurn({
        ...base, actorId: 'w-gem-empty', sessionId: 'sess-gem-empty',
        provider: { kind: 'gemini', generate: async () => okResponse('should-not-run') },
      });
      assert.equal(emptyProbe.status, 'idle');
      assert.equal(k.server.scheduler.getProviderCircuitStatus('api:gemini').state, 'half_open');
      assert.equal(k.server.scheduler.getProviderCircuitStatus('api:gemini').probeActorId, null);

      const gemProbe = await runFixtureTurn({
        ...base, actorId: 'w-gem-2', sessionId: 'sess-gem-probe',
        provider: { kind: 'gemini', generate: async () => okResponse('gemini-recovered') },
      });
      assert.equal(gemProbe.status, 'completed');
      assert.equal(k.server.scheduler.getProviderCircuitStatus('api:gemini').state, 'closed');
      assert.equal(k.server.scheduler.getProviderCircuitStatus('api:gemini').consecutiveOpens, 0);
    } finally {
      await k.cleanup();
    }
  });
});

describe('RunnerLoop explicit TurnSummary.reason reporting', () => {
  it('formats failure reasons cleanly for acquire, model_404, and provider_error phases', () => {
    assert.equal(formatTurnFailureReason(new Error('HTTP 404 model_not_found'), 'provider'), 'model_404: HTTP 404 model_not_found');
    assert.equal(formatTurnFailureReason(new Error('connection failed after 404 ms'), 'provider'), 'provider_error: connection failed after 404 ms');
    assert.equal(formatTurnFailureReason(new Error('503 upstream overloaded'), 'provider'), 'provider_error: 503 upstream overloaded');
    assert.equal(formatTurnFailureReason(new Error('socket closed'), 'acquire'), 'acquire_failed: socket closed');
    const wtErr = Object.assign(new Error('worktreeRoot is read-only and not writable: "/tmp/wt"'), { code: 'WORKTREE_REJECTED' });
    assert.equal(formatTurnFailureReason(wtErr, 'turn'), 'WORKTREE_REJECTED: worktreeRoot is read-only and not writable: "/tmp/wt"');
  });

  it('returns explicit reason for actor_not_found, inbox_empty, budget_exceeded, model_404, and provider_error', async () => {
    const k = await createTestKernel('leaf-turn-reasons-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const base = { dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath };
    try {
      const missingRes = await runFixtureTurn({ ...base, actorId: 'ghost-actor', sessionId: 's-missing' });
      assert.equal(missingRes.status, 'failed');
      assert.equal(missingRes.reason, 'actor_not_found: ghost-actor');

      await k.client.upsertActor({ id: 'idle-actor', kind: 'worker', name: 'idle-actor', status: 'idle' });
      const idleRes = await runFixtureTurn({ ...base, actorId: 'idle-actor', sessionId: 's-idle' });
      assert.equal(idleRes.status, 'idle');
      assert.equal(idleRes.reason, 'inbox_empty');

      await k.client.upsertActor({
        id: 'broke-actor', kind: 'worker', name: 'broke-actor', status: 'idle', budgetCents: 10, spentCents: 10,
      });
      await k.client.postInbox({ targetActorId: 'broke-actor', senderId: 'user', kind: 'user_message', payload: { text: 'hello' } });
      const blockedRes = await runFixtureTurn({ ...base, actorId: 'broke-actor', sessionId: 's-broke', reserveCents: 25 });
      assert.equal(blockedRes.status, 'blocked');
      assert.equal(blockedRes.reason, 'budget_exceeded');

      await k.client.upsertActor({ id: 'err-actor', kind: 'worker', name: 'err-actor', status: 'idle' });
      await k.client.postInbox({ targetActorId: 'err-actor', senderId: 'user', kind: 'user_message', payload: { text: 'trigger 404' } });

      const res404 = await runFixtureTurn({
        ...base, actorId: 'err-actor', sessionId: 's-404',
        provider: {
          kind: 'openai',
          async generate() {
            throw Object.assign(new Error('HTTP 404: model not found'), { status: 404 });
          },
        },
      });
      assert.equal(res404.status, 'failed');
      assert.match(res404.reason ?? '', /^model_404:/);

      assert.equal(res404.apiConfigHeld, true);
      await k.client.request({ op: 'actor.resume', actorId: 'err-actor' });
      const res500 = await runFixtureTurn({
        ...base, actorId: 'err-actor', sessionId: 's-500',
        provider: {
          kind: 'openai',
          async generate() {
            throw new Error('500 internal error');
          },
        },
      });
      assert.equal(res500.status, 'failed');
      assert.match(res500.reason ?? '', /^provider_error:/);
    } finally {
      await k.cleanup();
    }
  });
});

describe('Retry-exhausted alert cards and redacted CLI stderr detail', () => {
  it('formatRetryAlertDetail strips ANSI escapes, redacts secrets, collapses lines, truncates <= 280 chars, and ignores empty/duplicate noise', () => {
    for (const input of [undefined, '', '   \n\t  ', 'agy_cli_exit_code:1', '  AGY_CLI_EXIT_CODE:1\n']) {
      assert.equal(formatRetryAlertDetail(input, 'agy_cli_exit_code:1'), undefined);
    }

    const rawSecretStderr = [
      '\x1b[31mError:\x1b[0m upstream CLI failed (HTTP 502)',
      'Authorization: Bearer secret_bearer_token_9876543210',
      'key=\x1b[1msk-proj-' + '1234567890abcdefXYZ\x1b[0m',
      'alt=sk-ant-' + 'api03-abcdef1234567890',
      'google=AI' + 'zaSyA1234567890abcdefGHIJKL',
      'Cookie: sid=super_secret_sid_123; csrf=tok_456',
      '\x1b]0;terminal-title\x07',
    ].join('\n');

    const cleaned = formatRetryAlertDetail(rawSecretStderr, 'claude_cli_exit_code:1');
    assert.ok(cleaned);
    assert.ok(cleaned.includes('Error: upstream CLI failed (HTTP 502)'));
    assert.ok(!cleaned.includes('\x1b'));
    assert.ok(!cleaned.includes('\n'));
    for (const leaked of [
      'secret_bearer_token_9876543210', 'sk-proj-' + '1234567890abcdefXYZ',
      'sk-ant-' + 'api03-abcdef1234567890', 'AI' + 'zaSyA1234567890abcdefGHIJKL',
      'super_secret_sid_123', 'tok_456',
    ]) {
      assert.ok(!cleaned.includes(leaked));
    }
    assert.ok(cleaned.includes('[REDACTED]'));
    assert.ok(cleaned.length <= DEFAULT_RETRY_ALERT_DETAIL_MAX_CHARS);

    const truncated = formatRetryAlertDetail(`fatal error: ${'detailed_cli_diagnostic_segment '.repeat(25)}`, 'codex_cli_exit_code:1');
    assert.ok(truncated && truncated.length <= DEFAULT_RETRY_ALERT_DETAIL_MAX_CHARS && truncated.endsWith('...'));
  });

  it('distinguishes missing CLI launch errors from unrelated files and transient failures', () => {
    for (const stderr of ['spawn claude ENOENT', 'spawn /opt/tools/codex ENOENT', 'not_found']) {
      assert.equal(detectDeterministicConfigRejection({ stderr })?.code, 'cli_not_found');
    }
    for (const stderr of ['spawn git ENOENT', 'open config.json ENOENT', 'getaddrinfo ENOTFOUND', 'claude_cli_exit_code:1']) {
      assert.equal(detectDeterministicConfigRejection({ stderr }), null);
    }
    const alert = buildRetryExhaustedAlert({
      actor: { id: 'root', name: 'Master', kind: 'root', parentId: null },
      targetActorId: 'user', reason: 'claude_cli_auth_required', attempts: 1, maxAttempts: 1,
      peekedInbox: [makeSampleInbox()],
    });
    assert.match(String(alert.payload.text), /claude.*重新登录.*切换/);
  });

  it('buildRetryExhaustedAlert surfaces redacted detail in payload.detail & text while preserving exact legacy output when detail is empty', () => {
    const baseOpts = {
      actor: { id: 'worker-cli', name: 'CliWorker', kind: 'worker' as const, parentId: 'root' },
      targetActorId: 'root',
      reason: 'claude_cli_exit_code:1',
      attempts: 3,
      maxAttempts: 3,
      peekedInbox: [makeSampleInbox(11)],
      ts: 1_700_000_000_123,
    };

    const withoutDetail = buildRetryExhaustedAlert(baseOpts);
    assert.equal('detail' in assertRecord(withoutDetail.payload), false);
    assert.equal(
      assertRecord(withoutDetail.payload).text,
      'ALERT: Turn retry exhausted for CliWorker (worker-cli) after 3/3 attempts (reason: claude_cli_exit_code:1). Affected inbox seq(s): [11]. Preview: #11 (root/message): Run task on macOS CLI runtime',
    );
    assert.deepEqual(buildRetryExhaustedAlert({ ...baseOpts, detail: '   \n  ' }), withoutDetail);
    assert.deepEqual(buildRetryExhaustedAlert({ ...baseOpts, detail: 'claude_cli_exit_code:1' }), withoutDetail);

    const withDetail = buildRetryExhaustedAlert({
      ...baseOpts,
      detail: '\x1b[31mError: missing binary /opt/cli with key sk-' + '1234567890abcdefghij\x1b[0m',
    });
    assert.equal(assertRecord(withDetail.payload).reason, 'claude_cli_exit_code:1');
    assert.equal(assertRecord(withDetail.payload).detail, 'Error: missing binary /opt/cli with key [REDACTED]');
    const text = String(assertRecord(withDetail.payload).text);
    assert.ok(text.includes('(reason: claude_cli_exit_code:1).'));
    assert.ok(text.includes('Details: Error: missing binary /opt/cli with key [REDACTED].'));
    assert.ok(!text.includes('sk-' + '1234567890abcdefghij') && !text.includes('\x1b'));
  });

  it('runTurnLoop surfaces redacted CLI stderr in retry-exhausted alert and preserves legacy format on empty stderr', async () => {
    const k = await createTestKernel('leaf-alert-detail-', { groupCommitMs: 2 });
    const base = { dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath };
    try {
      await k.client.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await k.client.upsertActor({ id: 'worker-with-stderr', kind: 'worker', name: 'StderrWorker', parentId: 'root', status: 'idle', workDir: k.dir, budgetCents: 10_000 });
      await k.client.upsertActor({ id: 'worker-empty-stderr', kind: 'worker', name: 'QuietWorker', parentId: 'root', status: 'idle', workDir: k.dir, budgetCents: 10_000 });

      for (const explicit of [false, true]) {
        const missing = await k.client.postInbox({
          targetActorId: 'root', senderId: 'user', kind: 'message', payload: { text: 'missing CLI' },
        });
        const result = await runTurnLoop({
          ...base, actorId: 'root', sessionId: `missing-cli-${explicit}`,
          runtimeMode: 'claude-cli', retryMaxAttempts: 3,
          env: { HOME: k.dir, PATH: k.dir, LEAF_MODE: 'local', ...(explicit ? { LEAF_CLAUDE_BIN: path.join(k.dir, 'claude') } : {}) },
        });
        assert.equal(result.reason, 'cli_not_found:claude', JSON.stringify(result));
        assert.equal(result.retryAttempt, 1);
        assert.equal(result.retryExhausted, true);
        assert.equal(result.retryAfterMs, undefined);
        assert.deepEqual(result.drainedInboxSeqs, [missing.inboxSeq]);
        const refresh = k.db.raw.prepare(`SELECT 1 FROM sync_actions WHERE entity_type = 'inbox' AND entity_id = ?
          AND op = 'upsert' AND json_extract(payload, '$.receiptOnly') = 1`).get(String(missing.inboxSeq));
        assert.ok(refresh);
        const alertsDb = new ReadOnlyLocalStore({ dbPath: k.dbPath, tracesDir: k.tracesDir });
        try {
          const alert = alertsDb.inbox.peek('user').find((a) => a.payload.event === 'turn.retry_exhausted');
          assert.match(String(alert?.payload.text), /找不到 claude.*安装.*切换/);
        } finally {
          alertsDb.close();
        }
      }

      const posted1 = await k.client.postInbox({
        targetActorId: 'worker-with-stderr', senderId: 'root', kind: 'message', payload: { text: 'Execute failing CLI task' },
      });
      const failingWithStderr: AgyCliProcessExecutor = async () => ({
        exitCode: 1, signal: null, timedOut: false, aborted: false, durationMs: 5,
        stderr: '\x1b[31mFATAL:\x1b[0m dial tcp 127.0.0.1:443: connect: connection refused (Bearer tok_live_abc123456789, key=AI' + 'zaSyD9876543210abcdef)',
      });
      const res1 = await runTurnLoop({
        ...base, actorId: 'worker-with-stderr', sessionId: 'alert-stderr-1',
        runtimeMode: 'agy-cli', agyCliExecutor: failingWithStderr, retryMaxAttempts: 1,
      });
      assert.equal(res1.status, 'failed');
      assert.equal(res1.retryExhausted, true);

      const posted2 = await k.client.postInbox({
        targetActorId: 'worker-empty-stderr', senderId: 'root', kind: 'message', payload: { text: 'Execute silent failing CLI task' },
      });
      const res2 = await runTurnLoop({
        ...base, actorId: 'worker-empty-stderr', sessionId: 'alert-quiet-1',
        runtimeMode: 'agy-cli',
        agyCliExecutor: async () => ({ exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 5 }),
        retryMaxAttempts: 1,
      });
      assert.equal(res2.status, 'failed');
      assert.equal(res2.retryExhausted, true);

      const alerts = k.store.inbox.peek('root');
      assert.equal(alerts.length, 2);

      const stderrAlert = alerts.find((a) => a.senderId === 'worker-with-stderr');
      assert.ok(stderrAlert);
      assert.equal(stderrAlert.payload.event, 'turn.retry_exhausted');
      assert.equal(stderrAlert.payload.reason, 'agy_cli_exit_code:1');
      assert.deepEqual(stderrAlert.payload.inboxSeqs, [posted1.inboxSeq]);
      const detail = String(stderrAlert.payload.detail ?? '');
      const text = String(stderrAlert.payload.text ?? '');
      assert.ok(detail.includes('FATAL: dial tcp 127.0.0.1:443: connect: connection refused'));
      assert.ok(!detail.includes('tok_live_abc123456789') && !detail.includes('AI' + 'zaSyD9876543210abcdef') && !detail.includes('\x1b'));
      assert.ok(text.includes('(reason: agy_cli_exit_code:1).') && text.includes(`Details: ${detail}`));
      assert.ok(!text.includes('tok_live_abc123456789') && !text.includes('AI' + 'zaSyD9876543210abcdef'));

      const quietAlert = alerts.find((a) => a.senderId === 'worker-empty-stderr');
      assert.ok(quietAlert);
      assert.equal(quietAlert.payload.event, 'turn.retry_exhausted');
      assert.equal(quietAlert.payload.reason, 'agy_cli_exit_code:1');
      assert.equal('detail' in quietAlert.payload, false);
      assert.equal(
        quietAlert.payload.text,
        `ALERT: Turn retry exhausted for QuietWorker (worker-empty-stderr) after 1/1 attempts (reason: agy_cli_exit_code:1). Affected inbox seq(s): [${posted2.inboxSeq}]. Preview: #${posted2.inboxSeq} (root/message): Execute silent failing CLI task`,
      );
    } finally {
      await k.cleanup();
    }
  });
});
