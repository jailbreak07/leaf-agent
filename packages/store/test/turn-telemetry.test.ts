import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  estimateEquivalentCostCents,
  extractPromptTokensFromTuple,
  matchDefaultModelPricing,
  queryTurnTelemetryDiagnostics,
} from '../src/index.ts';
import { createTelemetryDb } from './helpers/db.ts';

function seedTelemetryDb() {
  const db = createTelemetryDb();
  db.prepare(`INSERT INTO actors (id, kind) VALUES ('del-1', 'worker'), ('root', 'root')`).run();
  const ins = db.prepare(
    `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
     VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?)`,
  );
  return { db, ins };
}

it('uses Gemini 3.8 Flash rates for subscription spend estimates with a provider prefix', () => {
  const cents = estimateEquivalentCostCents('agy/gemini-3.8-flash-minimal', {
    uncachedInputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 2_000_000,
    cacheWriteTokens: 1_000_000,
  });
  assert.equal(cents, 75 + 375 + 2 * 7.5 + 75);
});

it('uses provider fallback pricing and runner rounding for <cli>-cli/default placeholders', () => {
  const tokens = { uncachedInputTokens: 6_655, cacheReadTokens: 27_565, cacheWriteTokens: 0, outputTokens: 307 };
  for (const [cli, placeholder, expected] of [
    ['codex', 'codex-cli/default', 5],
    ['claude', 'claude-cli/default', 3],
    ['agy', 'agy-cli/default', 1],
  ] as const) {
    assert.equal(estimateEquivalentCostCents(placeholder, tokens), expected);
    assert.equal(estimateEquivalentCostCents(placeholder, tokens), estimateEquivalentCostCents(cli, tokens));
  }
});

it('aligns equivalent pricing across recommended OpenAI, Gemini, Anthropic, and Grok models with strict priority and boundaries', () => {
  // 1,000,000 uncached input + 100,000 output tokens -> exact cents = inRate + 0.1 * outRate
  const baseTokens = { uncachedInputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100_000 };
  const cases: ReadonlyArray<readonly [string, number]> = [
    // OpenAI GPT-4.1 / o-series / GPT-5 nano & mini tiers
    ['openai/gpt-4.1', 280],
    ['gpt-4.1-mini-2025-04-14', 56],
    ['openai/gpt-4.1-nano', 14],
    ['openai/o3', 280],
    ['codex/o3-mini', 154],
    ['openai/o3-pro', 2800],
    ['codex/o4-mini', 154],
    ['openai/o1', 2100],
    ['openai/o1-mini', 154],
    ['codex/gpt-5-nano', 9],
    ['codex/gpt-5-mini', 45],
    ['codex/gpt-5.4-mini', 120],
    ['codex/gpt-5.4-nano', 33], // 20 + 12.5 = 32.5 -> ceil 33
    ['codex/gpt-5.4', 350],
    // Google Gemini Flash / Flash-Lite / Gemini 4 Helium & Hydrogen
    ['google/gemini-2.5-flash', 55],
    ['google/gemini-2.5-flash-lite', 14],
    ['gemini-2.5-flash-lite-preview-06-17', 14],
    ['gemini-2.0-flash', 21],
    ['gemini-3-flash-preview', 80],
    ['agy/gemini-helium', 42],
    ['agy/gemini-helium-low', 42],
    ['agy/gemini-helium-xhigh', 42],
    ['agy/gemini-4-helium', 42],
    ['agy/gemini-4-hydrogen', 21],
    ['agy/gemini-4-carbon', 450],
    ['agy/gemini-4-carbon-high', 450],
    ['agy/gemini-4-neon', 113], // 75 + 37.5 = 112.5 -> ceil 113 (Flash/medium tier vs flagship carbon)
    ['google/gemini-2.5-pro', 225],
    // Anthropic Opus 4.5/4.6 ($5/$25) + Haiku 4.5 ($1/$5) while preserving legacy Opus 3/4/4.1 ($15/$75)
    ['claude/claude-opus-4-5', 750],
    ['anthropic/claude-opus-4-5-20251101', 750],
    ['claude/claude-opus-4-6', 750],
    ['anthropic/claude-opus-4.6', 750],
    ['anthropic/claude-opus-4-1', 2250],
    ['anthropic/claude-opus-4-20250514', 2250],
    ['claude-3-opus-20240229', 2250],
    ['claude/opus', 2250],
    ['anthropic/claude-haiku-4-5', 150],
    ['claude-3-5-haiku-20241022', 120],
    // xAI Grok family
    ['x-ai/grok-4', 450],
    ['x-ai/grok-4-fast', 25],
    ['x-ai/grok-3-mini', 35],
    ['x-ai/grok-code-fast-1', 35],
    ['grok-2-1212', 300],
  ];
  for (const [model, expectedCents] of cases) {
    assert.equal(
      estimateEquivalentCostCents(model, baseTokens),
      expectedCents,
      `unexpected equivalent cost for ${model}`,
    );
  }

  // Gemini 4 tier ordering: hydrogen < helium < neon < carbon
  const g4Cost = (m: string) => estimateEquivalentCostCents(m, baseTokens);
  assert.ok(g4Cost('agy/gemini-4-hydrogen') < g4Cost('agy/gemini-4-helium'));
  assert.ok(g4Cost('agy/gemini-4-helium') < g4Cost('agy/gemini-4-neon'));
  assert.ok(g4Cost('agy/gemini-4-neon') < g4Cost('agy/gemini-4-carbon'));
  assert.equal(
    estimateEquivalentCostCents('agy/gemini-4-neon', {
      uncachedInputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
      outputTokens: 0,
    }),
    8, // 7.5 -> ceil 8
  );

  // Cache read/write rates stay accurate on synced models
  assert.equal(
    estimateEquivalentCostCents('agy/gemini-4-helium', {
      uncachedInputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
      outputTokens: 0,
    }),
    3,
  );
  assert.equal(
    estimateEquivalentCostCents('claude/claude-opus-4-6', {
      uncachedInputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      outputTokens: 0,
    }),
    50 + 625,
  );

  // Short o1/o3/o4 and flash-lite patterns must never collide with unrelated custom models
  for (const unknown of ['acme/video3-7b', 'acme/demo1-7b', 'acme/o300-llm', 'acme/private-flash-7b', 'openrouter/auto']) {
    assert.equal(matchDefaultModelPricing(unknown), null, `must not misclassify unknown model ${unknown}`);
  }
});

describe('turn-telemetry-ro diagnostics classification', () => {
  it('classifies legacy/fallback "A turn is already active" rows as turn_already_active without false positives on healthy rows', () => {
    const { db, ins } = seedTelemetryDb();
    const now = Date.now();
    try {
      ins.run(
        'm-already-1', 'del-1', 't1', 'assistant', 'A turn is already active', now - 10_000,
        JSON.stringify({
          exitCode: 1, failed: true,
          turnRetry: { attempt: 1, maxAttempts: 3, reason: 'agy_cli_exit_code:1', interrupted: false, exhausted: false },
        }),
      );
      ins.run(
        'm-already-2', 'del-1', 't2', 'delegate', 'Error: turn_already_active on warm worker', now - 20_000,
        JSON.stringify({ turnRetry: { attempt: 1, maxAttempts: 3, reason: 'agy_cli_exit_code:1' } }),
      );
      ins.run(
        'm-already-3', 'del-1', 't3', 'assistant', 'busy', now - 30_000,
        JSON.stringify({ exitCode: 1, failed: true, errorCode: 'turn_already_active' }),
      );
      ins.run(
        'm-already-4', 'del-1', 't3b', 'assistant', 'A turn is already active', now - 35_000,
        JSON.stringify({ exitCode: 1, failed: true, errorCode: 'harness_nonzero_exit' }),
      );
      ins.run(
        'm-generic-fail', 'del-1', 't4', 'assistant', 'segfault in child process', now - 40_000,
        JSON.stringify({ exitCode: 2, failed: true }),
      );
      ins.run(
        'm-healthy-mention', 'root', 't5', 'assistant', 'Fixed telemetry classification for "A turn is already active" rows.', now - 50_000,
        JSON.stringify({ exitCode: 0, failed: false }),
      );
      ins.run(
        'm-aborted', 'root', 't6', 'assistant', 'A turn is already active', now - 60_000,
        JSON.stringify({ aborted: true }),
      );
      ins.run('m-corrupt', 'del-1', 't7', 'assistant', 'A turn is already active', now - 70_000, '{corrupt');

      const diag = queryTurnTelemetryDiagnostics(db, { nowMs: now });
      assert.equal(diag.window1h.turnCount, 8);
      assert.equal(diag.window1h.faults.alreadyActiveCount, 4);
      assert.equal(diag.window1h.faults.byErrorCode.turn_already_active, 4);
      assert.equal(diag.window1h.faults.byErrorCode.harness_nonzero_exit, 1);
      assert.equal(diag.window1h.faults.byErrorCode.user_abort, 1);
      assert.equal(diag.window24h.faults.alreadyActiveCount, 4);
      assert.equal(diag.window24h.faults.byErrorCode.turn_already_active, 4);
    } finally {
      db.close();
    }
  });

  it('ignores false-positive meta.errorCode="turn_already_active" on clean exitCode=0 rows while preserving real failures/retries', () => {
    const { db, ins } = seedTelemetryDb();
    const now = Date.now();
    try {
      ins.run(
        'fp-assistant', 'root', 't-fp-1', 'assistant', 'Diagnosed "A turn is already active" telemetry bug and shipped fix.', now - 10_000,
        JSON.stringify({ exitCode: 0, timedOut: false, aborted: false, errorCode: 'turn_already_active' }),
      );
      ins.run(
        'fp-delegate', 'del-1', 't-fp-2', 'delegate', 'turn_already_active documentation updated', now - 15_000,
        JSON.stringify({ exitCode: 0, errorCode: 'turn_already_active' }),
      );
      ins.run(
        'real-nonzero', 'del-1', 't-r1', 'assistant', 'A turn is already active', now - 20_000,
        JSON.stringify({ exitCode: 1, failed: true, errorCode: 'turn_already_active' }),
      );
      ins.run(
        'real-null-exit', 'del-1', 't-r2', 'assistant', 'busy', now - 25_000,
        JSON.stringify({ exitCode: null, errorCode: 'turn_already_active' }),
      );
      ins.run(
        'real-failed-flag', 'del-1', 't-r3', 'assistant', 'failed despite 0', now - 30_000,
        JSON.stringify({ exitCode: 0, failed: true, errorCode: 'turn_already_active' }),
      );
      ins.run(
        'real-retried', 'del-1', 't-r4', 'delegate', 'recovered on retry', now - 35_000,
        JSON.stringify({
          exitCode: 0, errorCode: 'turn_already_active',
          turnRetry: { attempt: 2, maxAttempts: 3, reason: 'turn_already_active' },
        }),
      );
      ins.run(
        'real-kind-error', 'del-1', 't-r5', 'error', 'A turn is already active', now - 40_000,
        JSON.stringify({ exitCode: 0, errorCode: 'turn_already_active' }),
      );
      ins.run(
        'real-kind-interrupted', 'del-1', 't-r5b', 'turn_interrupted', 'A turn is already active', now - 42_000,
        JSON.stringify({ exitCode: 0, errorCode: 'turn_already_active' }),
      );
      ins.run(
        'real-other-err', 'del-1', 't-r6', 'assistant', 'rate limited', now - 45_000,
        JSON.stringify({ exitCode: 0, errorCode: 'rate_limited' }),
      );

      const diag = queryTurnTelemetryDiagnostics(db, { nowMs: now });
      assert.equal(diag.window1h.turnCount, 9);
      assert.equal(diag.window1h.faults.alreadyActiveCount, 6);
      assert.equal(diag.window1h.faults.byErrorCode.turn_already_active, 6);
      assert.equal(diag.window1h.faults.byErrorCode.rate_limited, 1);
      assert.equal(diag.window1h.faults.nonZeroExitCount, 3, 'nonzero exit + failed flag + kind=error');
      assert.equal(diag.window24h.faults.alreadyActiveCount, 6);
      assert.equal(diag.window24h.faults.byErrorCode.turn_already_active, 6);
    } finally {
      db.close();
    }
  });

  it('prevents cache double-counting on current and historical OAR Claude/Agy rows while preserving genuine additive rows', () => {
    // Historical OAR Claude & Agy rows persisted with buggy inputTokensIncludesCache:false despite totalTokens === input + output
    for (const [engine, runtimeMode, contKey] of [
      ['claude', 'claude-cli', 'claude'],
      ['agy', 'agy-cli', 'agy'],
    ] as const) {
      const rescued = extractPromptTokensFromTuple([
        {
          inputTokens: 70_000,
          outputTokens: 300,
          cacheReadTokens: 65_000,
          cacheWriteTokens: 0,
          totalTokens: 70_300,
          inputTokensIncludesCache: false,
        },
        70_000, null, 65_000, 0, 300, 70_000, 70_300, false, null, runtimeMode, contKey, null, engine,
      ]);
      assert.equal(rescued.promptTokens, 70_000, `${engine} must not double-count cacheReadTokens`);
      assert.equal(rescued.uncachedInputTokens, 5_000);
      assert.equal(rescued.cacheReadTokens, 65_000);
      assert.equal(rescued.outputTokens, 300);
    }

    // Genuine legacy additive row where totalTokens === input + cacheRead + output stays additive
    const legacyAdditive = extractPromptTokensFromTuple([
      {
        inputTokens: 12_000,
        outputTokens: 854,
        cacheReadTokens: 6_000,
        cacheWriteTokens: 0,
        totalTokens: 18_854,
        inputTokensIncludesCache: false,
      },
      12_000, null, 6_000, 0, 854, 18_000, 18_854, false, null, 'agy-cli', 'agy', null, 'agy',
    ]);
    assert.equal(legacyAdditive.promptTokens, 18_000);
    assert.equal(legacyAdditive.uncachedInputTokens, 12_000);

    // End-to-end SQLite diagnostics match across Claude, Agy, Codex, Pi, and OpenCode
    const { db, ins } = seedTelemetryDb();
    const now = Date.now();
    try {
      for (const [id, engine, includesCache] of [
        ['t-claude', 'claude', true],
        ['t-agy', 'agy', true],
        ['t-codex', 'codex', true],
        ['t-pi', 'pi', true],
        ['t-opencode', 'opencode', true],
        ['t-hist-claude', 'claude', false],
      ] as const) {
        ins.run(
          id, 'del-1', id, 'assistant', 'ok', now - 5_000,
          JSON.stringify({
            engine,
            exitCode: 0,
            inputTokens: 700,
            cacheReadTokens: 400,
            cacheWriteTokens: 0,
            outputTokens: 30,
            usage: {
              inputTokens: 700,
              cacheReadTokens: 400,
              cacheWriteTokens: 0,
              outputTokens: 30,
              totalTokens: 730,
              inputTokensIncludesCache: includesCache,
            },
          }),
        );
      }
      const diag = queryTurnTelemetryDiagnostics(db, { nowMs: now });
      assert.equal(diag.window1h.tokens.input, 700 * 6);
      assert.equal(diag.window1h.tokens.uncachedInput, 300 * 6);
      assert.equal(diag.window1h.tokens.cacheRead, 400 * 6);
      assert.equal(diag.window1h.tokens.weightedCacheHitRate, Math.round((400 / 700) * 10_000) / 10_000);
    } finally {
      db.close();
    }
  });
});
