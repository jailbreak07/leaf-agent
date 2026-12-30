import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import {
  clearCodexCapabilityProbeCacheForTests,
  openExternalOarSession,
  probeCodexMultiAgentV2Support,
} from '../src/oar/external-bridge.ts';
import {
  AGY_ARG_PROMPT_CLI_ARGS,
  AGY_DEFAULT_CLI_ARGS,
  AgyStreamJsonDriver,
  CLAUDE_RO_DISALLOWED,
  CLI_ARG_PROMPT_MAX_BYTES,
  CLI_TEMPLATE_CAPABILITIES,
  OAR_CODEX_CAPABILITIES,
  OarCodexDriver,
  StreamJsonSessionSpi,
  TemplateCliDriver,
  UnsupportedOptionError,
  buildAgyCliArgs,
  buildClaudeCliArgs,
  buildCliProviderArgs,
  buildCodexCliArgs,
  clampAgyReadOnlyTokens,
  clampClaudeReadOnlyTokens,
  clampCodexReadOnlyTokens,
  claudeReadOnlyArgs,
  createClaudeStreamLineAdapter,
  createCliTemplateLineAdapter,
  createCodexStreamLineAdapter,
  createHarnessDriverForPlan,
  createHarnessDriverRegistry,
  createHarnessSession,
  createLocalProcessSpawner,
  normalizeAgyUsage,
  parseAgyStreamLine,
  parseClaudeStreamLine,
  parseCodexStreamLine,
  resolveHarnessExecutionPlan,
  type ExternalOarModule,
  type ExternalOarSession,
  type HarnessEvent,
  type HarnessOpenOptions,
  type ProcessSpawnRequest,
  type ProcessSpawner,
} from '../src/index.ts';
import { prepareStreamJsonDriverEnv } from '../src/drivers/stream-json-session.ts';
import {
  createCapturingSpawner,
  createScriptedSpawner,
  getBuiltinCliSpec,
} from './_test-helpers.ts';

function makeMockSpawner(
  responder: (req: ProcessSpawnRequest, turnIdx: number, writeStdout: (line: string) => void, exit: (code: number) => void) => void,
  opts?: { waitForStdinFinish?: boolean },
): { spawner: ProcessSpawner; spawns: ProcessSpawnRequest[] } {
  const spawns: ProcessSpawnRequest[] = [];
  const spawner = createScriptedSpawner(
    (req, ctrl) => {
      const turnIdx = spawns.length;
      spawns.push(req);
      const writeStdout = (line: string) => {
        ctrl.stdout.write(`${line}\n`);
      };
      const finish = (code: number) => ctrl.close(code, null);
      let triggered = false;
      const trigger = () => {
        if (triggered) return;
        triggered = true;
        responder(req, turnIdx, writeStdout, finish);
      };
      if (opts?.waitForStdinFinish) {
        ctrl.stdin.on('data', () => {});
        ctrl.stdin.on('finish', trigger);
      } else {
        ctrl.stdin.on('data', trigger);
      }
    },
    { basePid: 61000, onKillTree: (ctrl) => ctrl.close(143, null) },
  );
  return { spawner, spawns };
}

function createFakeProcessSpawner(
  writer: (stdout: PassThrough, stderr: PassThrough, exit: (code: number | null, signal?: NodeJS.Signals | null) => void) => void,
): ProcessSpawner {
  return createScriptedSpawner((_req, ctrl) => {
    setImmediate(() => writer(ctrl.stdout, ctrl.stderr, (code, signal = null) => ctrl.close(code, signal)));
  });
}

async function runSingleTurn(
  session: ReturnType<typeof createHarnessSession>,
  inputId: string,
  text: string,
): Promise<HarnessEvent[]> {
  const evs: HarnessEvent[] = [];
  const done = new Promise<void>((resolve) => {
    const unsub = session.events((ev) => {
      evs.push(ev);
      if (ev.type === 'turn_ended') {
        unsub();
        resolve();
      }
    });
  });
  await session.prompt({ inputId, text });
  await done;
  return evs;
}

describe('D19B Driver P0/P1 Regressions', () => {
  it('P0-1: merges options.env with turnEnv and ALWAYS deletes LEAF_KERNEL_SOCK when LEAF_CTX_PROXY_SOCK is in merged env for the CLI stream driver', async () => {
    const driverSpecs = [
      {
        name: 'agy-stream-json',
        waitForStdinFinish: false,
        replyLine: JSON.stringify({ event: 'result', result: { response: 'ok' } }),
        create: (spawner: ProcessSpawner) =>
          new AgyStreamJsonDriver({
            bin: 'agy-fake',
            spawner,
            defaultEnv: {
              PATH: process.env.PATH ?? '',
              LEAF_KERNEL_SOCK: '/raw/kernel.sock',
              LEAF_ROOT_TOKEN_SECRET: 'host-secret',
              BASE_ONLY: 'base-val',
              SHARED_KEY: 'from-base',
            },
          }),
      },
    ];

    for (const spec of driverSpecs) {
      // Case 1: Without seededHome
      const { spawner, spawns } = makeMockSpawner(
        (_req, _idx, writeStdout, exit) => {
          writeStdout(spec.replyLine);
          exit(0);
        },
        { waitForStdinFinish: spec.waitForStdinFinish },
      );
      const driver = spec.create(spawner);
      const spi = await driver.open({
        cwd: process.cwd(),
        env: {
          LEAF_CTX_PROXY_SOCK: '/proxy/ctx.sock',
          OPT_ONLY: 'opt-val',
          SHARED_KEY: 'from-options',
          OVERRIDE_KEY: 'from-options',
        },
      });
      assert.ok(spi instanceof StreamJsonSessionSpi);
      const sess = createHarnessSession(spi, { cwd: process.cwd() });
      try {
        // Turn 1: without turnEnv
        await runSingleTurn(sess, `${spec.name}-t1`, 'turn 1');
        assert.equal(spawns[0]!.env.LEAF_CTX_PROXY_SOCK, '/proxy/ctx.sock', `${spec.name} T1 proxy sock`);
        assert.equal(spawns[0]!.env.LEAF_KERNEL_SOCK, undefined, `${spec.name} T1 must delete LEAF_KERNEL_SOCK`);
        assert.equal(spawns[0]!.env.LEAF_ROOT_TOKEN_SECRET, undefined);
        assert.equal(spawns[0]!.env.OPT_ONLY, 'opt-val');

        // Turn 2: with turnEnv that does NOT mention LEAF_CTX_PROXY_SOCK
        spi.setTurnEnv({ LEAF_TURN_ID: 'turn-2', OVERRIDE_KEY: 'from-turn' });
        await runSingleTurn(sess, `${spec.name}-t2`, 'turn 2');
        assert.equal(spawns[1]!.env.BASE_ONLY, 'base-val', `${spec.name} T2 keeps baseEnv`);
        assert.equal(spawns[1]!.env.OPT_ONLY, 'opt-val', `${spec.name} T2 MUST NOT discard options.env`);
        assert.equal(spawns[1]!.env.SHARED_KEY, 'from-options', `${spec.name} T2 options.env beats baseEnv`);
        assert.equal(spawns[1]!.env.OVERRIDE_KEY, 'from-turn', `${spec.name} T2 turnEnv beats options.env`);
        // Persistent children use the proxy's live lease across turns.
        assert.equal(spawns[1]!.env.LEAF_TURN_ID, spi.capabilities.supportsPersistentSession ? undefined : 'turn-2');
        assert.equal(spawns[1]!.env.LEAF_CTX_PROXY_SOCK, '/proxy/ctx.sock', `${spec.name} T2 preserves proxy sock from options.env`);
        assert.equal(spawns[1]!.env.LEAF_KERNEL_SOCK, undefined, `${spec.name} T2 MUST NEVER leak raw LEAF_KERNEL_SOCK`);
        assert.equal(spawns[1]!.env.LEAF_ROOT_TOKEN_SECRET, undefined);

        // Turn 3: even if turnEnv tries to pass LEAF_KERNEL_SOCK alongside merged LEAF_CTX_PROXY_SOCK, LEAF_KERNEL_SOCK is deleted
        spi.setTurnEnv({ LEAF_TURN_ID: 'turn-3', LEAF_KERNEL_SOCK: '/leaked/kernel.sock' });
        await runSingleTurn(sess, `${spec.name}-t3`, 'turn 3');
        assert.equal(spawns[2]!.env.LEAF_CTX_PROXY_SOCK, '/proxy/ctx.sock');
        assert.equal(spawns[2]!.env.LEAF_KERNEL_SOCK, undefined, `${spec.name} T3 must strip LEAF_KERNEL_SOCK when proxy sock present`);
      } finally {
        await sess.dispose();
      }

      // Case 2: With seededHome (ephemeral)
      const seededMock = makeMockSpawner(
        (_req, _idx, writeStdout, exit) => {
          writeStdout(spec.replyLine);
          exit(0);
        },
        { waitForStdinFinish: spec.waitForStdinFinish },
      );
      const seededDriver = spec.create(seededMock.spawner);
      const seededSpi = await seededDriver.open({
        cwd: process.cwd(),
        homeIsolation: { mode: 'ephemeral', actorId: `p0-1-${spec.name}` },
        env: { LEAF_CTX_PROXY_SOCK: '/proxy/seeded.sock', OPT_SEEDED: 'yes' },
      });
      assert.ok(seededSpi instanceof StreamJsonSessionSpi);
      const seededSess = createHarnessSession(seededSpi, { cwd: process.cwd() });
      try {
        seededSpi.setTurnEnv({ LEAF_TURN_ID: 'seeded-t2', LEAF_KERNEL_SOCK: '/raw/leak.sock' });
        await runSingleTurn(seededSess, `${spec.name}-st2`, 'seeded turn 2');
        assert.equal(seededMock.spawns[0]!.env.OPT_SEEDED, 'yes');
        assert.equal(seededMock.spawns[0]!.env.LEAF_CTX_PROXY_SOCK, '/proxy/seeded.sock');
        assert.equal(seededMock.spawns[0]!.env.LEAF_KERNEL_SOCK, undefined, `${spec.name} seeded T2 must strip LEAF_KERNEL_SOCK`);
      } finally {
        await seededSess.dispose();
      }
    }
  });

  it('prevents contextTokens false inflation, handles keepalive thinking_delta, preserves cache_write_tokens=0 subset semantics, and backfills outputTokens into totalTokens', async () => {
    // 1. cache_write_tokens: 0 MUST NOT flip OpenAI/Codex subset semantics to additive (no 2x double count!)
    const subsetWithZeroWrite = normalizeAgyUsage({
      input_tokens: 100_000,
      cached_input_tokens: 95_000,
      cache_write_tokens: 0,
      output_tokens: 500,
    });
    assert.ok(subsetWithZeroWrite);
    assert.equal(subsetWithZeroWrite.contextTokens, 100_000, 'cache_write_tokens: 0 must NOT double-count cached_input_tokens');
    assert.equal(subsetWithZeroWrite.totalTokens, 100_500);

    // 2. normalizeAgyUsage with usageKind: 'cumulative_session' does NOT synthesize contextTokens unless explicit
    const cumNoExplicit = normalizeAgyUsage(
      { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 400 },
      undefined,
      { usageKind: 'cumulative_session' },
    );
    assert.equal(cumNoExplicit?.contextTokens, undefined);
    const cumWithExplicit = normalizeAgyUsage(
      { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 400, context_tokens: 142_000 },
      undefined,
      { usageKind: 'cumulative_session' },
    );
    assert.equal(cumWithExplicit?.contextTokens, 142_000);

    // 3. AgyStreamJsonDriver:
    //    - Turn 1: active text_delta + tool call (NO step usage) + cumulative result (no explicit context_tokens) -> contextTokens MUST be undefined!
    //    - Turn 2: empty keepalive thinking_delta (RUNNING with no text) + cumulative result -> contextTokens MUST be undefined!
    //    - Turn 3: step_update with output_tokens=40, result with input_tokens=100, output_tokens=0, total_tokens=100 -> backfills outputTokens=40 AND recomputes totalTokens=140!
    const turns = [
      [
        JSON.stringify({ event: 'init', session_id: 'agy-p02-1' }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Working...' } }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'RUNNING', call_id: 'c1', tool_name: 'bash', input: { command: 'ls' } } }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', call_id: 'c1', tool_name: 'bash', output: 'ok' } }),
        JSON.stringify({ event: 'result', result: { response: 'Done', usage: { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 400 } } }),
      ],
      [
        JSON.stringify({ event: 'init', session_id: 'agy-p02-1', resumed: true }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', state: 'RUNNING' } }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'RUNNING' } }),
        JSON.stringify({ event: 'result', result: { cancelled: true, usage: { input_tokens: 186_275, cache_read_tokens: 3_338_819, output_tokens: 400 } } }),
      ],
      [
        JSON.stringify({ event: 'init', session_id: 'agy-p02-1', resumed: true }),
        JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hi', usage: { input_tokens: 100, output_tokens: 40 } } }),
        JSON.stringify({ event: 'result', result: { response: 'Hi', usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 } } }),
      ],
    ];
    const { spawner } = makeMockSpawner((_req, idx, writeStdout, exit) => {
      for (const l of turns[idx] ?? []) writeStdout(l);
      exit(0);
    });
    const driver = new AgyStreamJsonDriver({ bin: 'agy-fake', spawner });
    const sess = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });
    try {
      const evs1 = await runSingleTurn(sess, 'p02-t1', 't1');
      const u1 = evs1.find((e) => e.type === 'usage_updated');
      assert.ok(u1 && u1.type === 'usage_updated');
      assert.equal(u1.contextTokens, undefined, 'activityFallbackCtx must NOT synthesize 3.52M contextTokens from cumulative result');
      assert.equal(u1.usage.contextTokens, undefined);

      const evs2 = await runSingleTurn(sess, 'p02-t2', 't2');
      const u2 = evs2.find((e) => e.type === 'usage_updated');
      assert.ok(u2 && u2.type === 'usage_updated');
      assert.equal(u2.contextTokens, undefined, 'empty keepalive thinking_delta must NOT synthesize contextTokens');

      const evs3 = await runSingleTurn(sess, 'p02-t3', 't3');
      const u3 = evs3.filter((e) => e.type === 'usage_updated').at(-1);
      assert.ok(u3 && u3.type === 'usage_updated');
      assert.equal(u3.usage.outputTokens, 40, 'outputTokens backfilled from stepSum.out');
      assert.equal(u3.usage.totalTokens, 140, 'totalTokens MUST be recomputed after backfilling outputTokens');
    } finally {
      await sess.dispose();
    }
  });

  it('P1-6: preserves subset-thinking semantics and authoritative totalTokens when only thinkingTokens is backfilled on result frame', async () => {
    const turns = [
      // Turn 1 (exact P1-6 repro): step reports subset reasoning=4 inside output=10 (total=30);
      // result reports authoritative input=20, output=10, total=30 omitting reasoning -> totalTokens MUST stay 30 (not 34)!
      [
        JSON.stringify({ event: 'init', session_id: 'agy-p16-1' }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            step_type: 'agent_response',
            text_delta: 'Reasoning answer',
            usage: {
              input_tokens: 20,
              output_tokens: 10,
              output_tokens_details: { reasoning_tokens: 4 },
              total_tokens: 30,
            },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: {
            response: 'Reasoning answer',
            usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
          },
        }),
      ],
      // Turn 2: subset reasoning step + result omitting BOTH reasoning AND total_tokens -> totalTokens MUST still be 30!
      [
        JSON.stringify({ event: 'init', session_id: 'agy-p16-1', resumed: true }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            step_type: 'agent_response',
            text_delta: 'Second answer',
            usage: {
              input_tokens: 20,
              output_tokens: 10,
              reasoning_tokens: 4,
            },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: {
            response: 'Second answer',
            usage: { input_tokens: 20, output_tokens: 10 },
          },
        }),
      ],
      // Turn 3: additive thinking step (thinking_tokens=4, NOT subset) + result omitting thinking & total_tokens -> totalTokens MUST be 34!
      [
        JSON.stringify({ event: 'init', session_id: 'agy-p16-1', resumed: true }),
        JSON.stringify({
          event: 'step_update',
          step_update: {
            step_type: 'agent_response',
            text_delta: 'Additive thinking',
            usage: {
              input_tokens: 20,
              output_tokens: 10,
              thinking_tokens: 4,
            },
          },
        }),
        JSON.stringify({
          event: 'result',
          result: {
            response: 'Additive thinking',
            usage: { input_tokens: 20, output_tokens: 10 },
          },
        }),
      ],
    ];
    const { spawner } = makeMockSpawner((_req, idx, writeStdout, exit) => {
      for (const l of turns[idx] ?? []) writeStdout(l);
      exit(0);
    });
    const driver = new AgyStreamJsonDriver({ bin: 'agy-fake', spawner });
    const sess = createHarnessSession(await driver.open({ cwd: process.cwd() }), { cwd: process.cwd() });
    try {
      const evs1 = await runSingleTurn(sess, 'p16-t1', 't1');
      const u1 = evs1.filter((e) => e.type === 'usage_updated').at(-1);
      assert.ok(u1 && u1.type === 'usage_updated');
      assert.equal(u1.usage.inputTokens, 20);
      assert.equal(u1.usage.outputTokens, 10);
      assert.equal(u1.usage.thinkingTokens, 4);
      assert.equal(u1.usage.totalTokens, 30, 'authoritative total=30 must NOT be inflated to 34 when subset reasoning is backfilled');

      const evs2 = await runSingleTurn(sess, 'p16-t2', 't2');
      const u2 = evs2.filter((e) => e.type === 'usage_updated').at(-1);
      assert.ok(u2 && u2.type === 'usage_updated');
      assert.equal(u2.usage.thinkingTokens, 4);
      assert.equal(u2.usage.totalTokens, 30, 'subset reasoning backfill without explicit total_tokens must still compute 30');

      const evs3 = await runSingleTurn(sess, 'p16-t3', 't3');
      const u3 = evs3.filter((e) => e.type === 'usage_updated').at(-1);
      assert.ok(u3 && u3.type === 'usage_updated');
      assert.equal(u3.usage.thinkingTokens, 4);
      assert.equal(u3.usage.totalTokens, 34, 'additive thinking backfill without explicit total_tokens must still compute 34');
    } finally {
      await sess.dispose();
    }
  });

  it('P0-4: preserves account_fatal, checks httpStatus>=400 on result, prevents string status masking, preserves retryAfterSec===0, routes content_block_delta by type, and preserves thinking whitespace', () => {
    // 1. Explicit {"type":"account_fatal"} without 403 or regex match must stay account_fatal
    const fatalPlain = parseAgyStreamLine(JSON.stringify({ type: 'account_fatal', message: 'Permanent workspace lock' }));
    assert.equal(fatalPlain.failure?.kind, 'account_fatal');
    assert.equal(fatalPlain.failure?.retryable, false);
    assert.equal(fatalPlain.events.find((e) => e.type === 'turn_ended')?.outcome, 'failed');

    const fatalCustomCode = parseAgyStreamLine(JSON.stringify({ type: 'account_fatal', code: 'ORG_LOCKED', message: 'Locked' }));
    assert.equal(fatalCustomCode.failure?.kind, 'account_fatal');
    assert.equal(fatalCustomCode.failure?.code, 'ORG_LOCKED');

    // 2. result frame with httpStatus >= 400 (without is_error/error) must emit failed, NOT completed
    const res429 = parseAgyStreamLine(JSON.stringify({ event: 'result', result: { status: 429, response: 'Slow down' } }));
    assert.equal(res429.failure?.kind, 'rate_limited');
    assert.equal(res429.failure?.httpStatus, 429);
    assert.equal(res429.events.find((e) => e.type === 'turn_ended')?.outcome, 'failed');

    const res503 = parseAgyStreamLine(JSON.stringify({ type: 'result', statusCode: 503, text: 'Backend down' }));
    assert.equal(res503.failure?.kind, 'overloaded');
    assert.equal(res503.events.find((e) => e.type === 'turn_ended')?.outcome, 'failed');

    // 3. String obj.status === "failed" MUST NOT mask nested numeric HTTP status 429
    const masked429 = parseAgyStreamLine(
      JSON.stringify({ type: 'result', status: 'failed', error: { status: 429, message: 'Try later' } }),
    );
    assert.equal(masked429.failure?.kind, 'rate_limited');
    assert.equal(masked429.failure?.httpStatus, 429);

    // 4. retryAfterSec === 0 must be preserved (retryAfterMs: 0, resetsAtMs: nowMs)
    const nowMs = 1_700_000_000_000;
    const retryZero = parseAgyStreamLine(
      JSON.stringify({ type: 'error', status: 429, message: 'Rate limited', retry_after_seconds: 0 }),
      { nowMs },
    );
    assert.equal(retryZero.failure?.kind, 'rate_limited');
    assert.equal(retryZero.failure?.retryAfterMs, 0);
    assert.equal(retryZero.failure?.resetsAtMs, nowMs);

    // 5. content_block_delta checks d.type so thinking_delta with `text` field routes to thinking_delta (not text_delta)
    const thinkingTyped = parseAgyStreamLine(
      JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', text: 'Internal thought' } }),
    );
    assert.deepEqual(thinkingTyped.events, [{ type: 'thinking_delta', text: 'Internal thought' }]);

    const inputJsonDelta = parseAgyStreamLine(
      JSON.stringify({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a":1}', text: 'ignore' } }),
    );
    assert.deepEqual(inputJsonDelta.events, []);

    // 6. step_update thinking_delta preserves leading/trailing whitespace and space-only chunks
    const th1 = parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'Hello' } }));
    const th2 = parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: ' world ' } }));
    const th3 = parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: ' ' } }));
    const th4 = parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_type: 'thinking', text_delta: '\nnext' } }));
    const joined = [...th1.events, ...th2.events, ...th3.events, ...th4.events]
      .filter((e) => e.type === 'thinking_delta')
      .map((e) => e.text)
      .join('');
    assert.equal(joined, 'Hello world  \nnext');
  });

  it('Part C-1 (Claude stream adapter): fixes boolean dedup truncating subsequent/extended text and preserves costCents across step deltas & result', () => {
    const adapter = createClaudeStreamLineAdapter({ contextWindow: 200_000 });
    const lines = [
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'm1', usage: { input_tokens: 1000, output_tokens: 1 } } },
      }),
      // Partial stream_event followed by assistant frame carrying extended text -> must emit missing suffix!
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          content: [{ type: 'text', text: 'Hello world!' }],
          usage: { input_tokens: 1000, output_tokens: 20, cost_usd: 0.025 },
        },
      }),
      // Subsequent unstreamed assistant block (no message_start) with repeated/new text -> must NOT be truncated!
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: ' Second chunk.' }],
          usage: { input_tokens: 1000, output_tokens: 30, cost_usd: 0.04 },
        },
      }),
      // Result frame omitting total_cost_usd must still preserve accumulated costCents!
      JSON.stringify({
        type: 'result',
        result: 'Hello world! Second chunk.',
        is_error: false,
        usage: { input_tokens: 1000, output_tokens: 30 },
      }),
    ];

    const emitted = lines.flatMap((l) => adapter.parseLine(l, 1_000).events);
    const fullText = emitted
      .filter((e) => e.type === 'text_delta')
      .map((e) => e.text)
      .join('');
    assert.equal(fullText, 'Hello world! Second chunk.');

    const usageEvs = emitted.filter((e) => e.type === 'usage_updated');
    // Step delta from assistant #1 preserves costCents = 2.5
    assert.equal(usageEvs[1]!.usage.costCents, 2.5);
    // Step delta from assistant #2 preserves delta costCents = 1.5
    assert.equal(usageEvs[2]!.usage.costCents, 1.5);
    // Result frame preserves total costCents = 4 (not dropped!)
    assert.equal(usageEvs.at(-1)!.usage.costCents, 4);

    // Also verify Claude error status masking & retry_after_seconds=0
    const errRes = parseClaudeStreamLine(
      JSON.stringify({ type: 'error', status: 'failed', error: { status: 429, message: 'Throttled', retry_after_seconds: 0 } }),
      { nowMs: 5_000 },
    );
    assert.equal(errRes.failure?.kind, 'rate_limited');
    assert.equal(errRes.failure?.retryAfterMs, 0);
  });

  it('Part C-2 (Codex stream adapter): prevents garbled non-prefix snapshots, stops RECONNECTING_RE from swallowing 401/429, and isolates reasoning text from assistant output', () => {
    // 1. Non-prefix snapshot rewrite MUST NOT concatenate text.slice(prev.length)
    const adapter = createCodexStreamLineAdapter();
    const u1 = adapter.parseLine(JSON.stringify({ type: 'item.updated', item: { id: 'a1', type: 'agent_message', text: 'Draft answer.' } }), 1);
    const u2 = adapter.parseLine(JSON.stringify({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'Final corrected answer!' } }), 2);
    const done = adapter.parseLine(JSON.stringify({ type: 'turn.completed' }), 3);

    const deltas = [...u1.events, ...u2.events].filter((e) => e.type === 'text_delta').map((e) => e.text).join('');
    assert.equal(deltas, 'Draft answer.', 'non-prefix rewrite must NOT emit garbled "ed answer!" slice');
    const ended = done.events.find((e) => e.type === 'turn_ended');
    assert.ok(ended && ended.type === 'turn_ended');
    assert.equal(ended.finalText, 'Final corrected answer!', 'turn_ended.finalText must still carry authoritative completed snapshot');

    // 2. RECONNECTING_RE MUST NOT swallow 401 / 429 / 403 errors
    const reconn429 = parseCodexStreamLine(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (429 Too Many Requests)' }));
    assert.equal(reconn429.failure?.kind, 'rate_limited');
    assert.equal(reconn429.events.some((e) => e.type === 'turn_ended' && e.outcome === 'failed'), true);
    assert.equal(reconn429.events.some((e) => e.type === 'provider_retry'), false);

    const reconnBare429 = parseCodexStreamLine(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (429)' }));
    assert.equal(reconnBare429.failure?.kind, 'rate_limited');
    assert.equal(reconnBare429.events.some((e) => e.type === 'turn_ended' && e.outcome === 'failed'), true);

    const reconn401 = parseCodexStreamLine(JSON.stringify({ type: 'error', status: 401, message: 'Reconnecting... 1/5' }));
    assert.equal(reconn401.failure?.kind, 'auth');
    assert.equal(reconn401.events.some((e) => e.type === 'turn_ended' && e.outcome === 'failed'), true);

    const reconnBare401 = parseCodexStreamLine(JSON.stringify({ type: 'error', message: 'Reconnecting... 2/5 (401)' }));
    assert.equal(reconnBare401.failure?.kind, 'auth');
    assert.equal(reconnBare401.events.some((e) => e.type === 'turn_ended' && e.outcome === 'failed'), true);

    // Genuine transient disconnect still emits provider_retry
    const reconnTransient = parseCodexStreamLine(JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (stream disconnected)' }));
    assert.equal(reconnTransient.failure, undefined);
    assert.equal(reconnTransient.events[0]?.type, 'provider_retry');

    // 3. extractItemText MUST NOT mix reasoning / thinking / summary blocks into assistant message output
    const mixedMsg = parseCodexStreamLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'm-mix',
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'SECRET_REASONING' },
            { type: 'summary_text', text: 'SECRET_SUMMARY' },
            { type: 'thinking', text: 'SECRET_THINKING' },
            { type: 'output_text', text: 'Visible answer only' },
          ],
          summary: 'SHOULD_NOT_LEAK',
        },
      }),
    );
    assert.deepEqual(mixedMsg.events, [{ type: 'text_delta', text: 'Visible answer only' }]);

    const summaryOnlyMsg = parseCodexStreamLine(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'm-sum', type: 'agent_message', content: [], summary: 'Reasoning summary must not leak' },
      }),
    );
    assert.deepEqual(summaryOnlyMsg.events, []);

    // Reasoning item still extracts summary properly into thinking_delta
    const reasoningItem = parseCodexStreamLine(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'r-sum', type: 'reasoning', summary: [{ type: 'summary_text', text: 'Step 1 thought' }] },
      }),
    );
    assert.deepEqual(reasoningItem.events, [{ type: 'thinking_delta', text: 'Step 1 thought' }]);
  });
});

let turnSeq = 0;
async function runTurn(
  session: ReturnType<typeof createHarnessSession>,
  text: string,
): Promise<{ outcome: string; finalText?: string; failureMessage?: string }> {
  const inputId = `turn-${++turnSeq}`;
  let ended: Extract<HarnessEvent, { type: 'turn_ended' }> | null = null;
  const done = new Promise<void>((resolve) => {
    const unsub = session.events((ev) => {
      if (ev.type === 'turn_ended') {
        ended = ev;
        unsub();
        resolve();
      }
    });
  });
  await session.prompt({ inputId, text });
  await done;
  const terminal = ended as Extract<HarnessEvent, { type: 'turn_ended' }> | null;
  return {
    outcome: terminal?.outcome ?? 'unknown',
    finalText: terminal?.finalText,
    failureMessage: terminal?.failure?.message,
  };
}


describe('Codex stream error classification must never re-append unredacted additionalDetails', () => {
  it('uses structured reset times from Codex variants and error data', () => {
    const nowMs = 1_700_000_000_000;
    const reset = nowMs + 45_000;
    for (const hints of [
      { resetsAt: reset }, { resetsAt: new Date(reset).toISOString() }, { resets_at: reset / 1000 },
      { resets_in_seconds: '45' }, { retryAfterSeconds: 45 }, { retry_after_seconds: 45 },
    ]) {
      for (const error of [
        { codexErrorInfo: { rateLimitExceeded: hints } },
        { data: { codex_error_info: { rateLimitExceeded: hints } } },
        { data: { code: 'rate_limit_exceeded', ...hints } },
      ]) {
        const { failure } = parseCodexStreamLine(JSON.stringify({
          type: 'turn.failed', error: { message: '429 retry after 5 seconds', ...error },
        }), { nowMs });
        assert.equal(failure?.resetsAtMs, reset, JSON.stringify(error));
        assert.equal(failure?.retryAfterMs, 45_000);
      }
    }
  });

  it('redacts Bearer tokens, api_key, and opaque credentials in additionalDetails / additional_details without duplicating raw text', () => {
    const bearerSecret = 'sk-live-codex-secret-998877665544';
    const apiKeySecret = 'sk_test_' + 'codex_apikey_1122334455';
    const tokenSecret = 'tok_codex_opaque_secret_776655';

    // 1. Top-level error frame with message + additionalDetails
    const topErr = parseCodexStreamLine(
      JSON.stringify({
        type: 'error',
        message: 'Upstream request failed',
        additionalDetails: `Authorization: Bearer ${bearerSecret}`,
      }),
      { nowMs: 1_700_000_000_000 },
    );
    assert.ok(topErr.failure);
    assert.equal(topErr.failure.message.includes(bearerSecret), false, `secret leaked: ${topErr.failure.message}`);
    assert.ok(topErr.failure.message.includes('[REDACTED]'), `expected [REDACTED] in: ${topErr.failure.message}`);
    assert.equal(
      topErr.failure.message.split('[REDACTED]').length - 1,
      1,
      `details must not be appended twice: ${topErr.failure.message}`,
    );

    // 2. turn.failed with nested error.additional_details
    const turnFailed = parseCodexStreamLine(
      JSON.stringify({
        type: 'turn.failed',
        error: {
          message: 'Auth rejected',
          additional_details: `api_key=${apiKeySecret}`,
        },
      }),
      { nowMs: 1_700_000_000_000 },
    );
    assert.ok(turnFailed.failure);
    assert.equal(turnFailed.failure.message.includes(apiKeySecret), false, `secret leaked: ${turnFailed.failure.message}`);
    assert.ok(turnFailed.failure.message.includes('[REDACTED]'));

    // 3. item.completed error item with additionalDetails
    const itemErr = parseCodexStreamLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'err-1',
          type: 'error',
          error: 'Gateway rejected request',
          additionalDetails: `token=${tokenSecret}`,
        },
      }),
      { nowMs: 1_700_000_000_000 },
    );
    assert.ok(itemErr.failure);
    assert.equal(itemErr.failure.message.includes(tokenSecret), false, `secret leaked: ${itemErr.failure.message}`);
    assert.ok(itemErr.failure.message.includes('[REDACTED]'));

    // 4. Cross-boundary case: additionalDetails is the raw secret substring already redacted inside message
    const opaqueSubstr = 'opaque_value_only_redacted_with_key_prefix_987654';
    const crossBoundary = parseCodexStreamLine(
      JSON.stringify({
        type: 'error',
        message: `Upstream rejected api_key=${opaqueSubstr}`,
        additionalDetails: opaqueSubstr,
      }),
      { nowMs: 1_700_000_000_000 },
    );
    assert.ok(crossBoundary.failure);
    assert.equal(
      crossBoundary.failure.message.includes(opaqueSubstr),
      false,
      `cross-boundary secret leaked: ${crossBoundary.failure.message}`,
    );
    assert.ok(crossBoundary.failure.message.includes('[REDACTED]'));

    // 5. Error frame with ONLY additionalDetails (no message / error field)
    const onlyDetailsSecret = 'sk-only-details-secret-4433221100';
    const onlyDetails = parseCodexStreamLine(
      JSON.stringify({
        type: 'error',
        additionalDetails: `Authorization: Bearer ${onlyDetailsSecret}`,
      }),
      { nowMs: 1_700_000_000_000 },
    );
    assert.ok(onlyDetails.failure);
    assert.equal(onlyDetails.failure.message.includes(onlyDetailsSecret), false);
    assert.ok(onlyDetails.failure.message.includes('[REDACTED]'));

    // 6. Benign non-secret additionalDetails are preserved and still drive heuristics
    const benign = parseCodexStreamLine(
      JSON.stringify({
        type: 'error',
        message: 'Rate limit exceeded',
        codexErrorInfo: 'rateLimitExceeded',
        additionalDetails: 'Please retry in 30 seconds',
      }),
      { nowMs: 1_700_000_000_000 },
    );
    assert.ok(benign.failure);
    assert.equal(benign.failure.kind, 'rate_limited');
    assert.ok(benign.failure.message.includes('Please retry in 30 seconds'));

    // 7. Reconnecting provider_retry message also redacts secrets
    const reconnSecret = 'sk-reconnect-bearer-secret-55443322';
    const reconn = parseCodexStreamLine(
      JSON.stringify({
        type: 'error',
        message: `Reconnecting... 1/3 Authorization: Bearer ${reconnSecret}`,
      }),
      { nowMs: 1_700_000_000_000 },
    );
    const retryEv = reconn.events.find((e) => e.type === 'provider_retry');
    assert.ok(retryEv && retryEv.type === 'provider_retry');
    assert.equal(retryEv.message?.includes(reconnSecret), false);
    assert.ok(retryEv.message?.includes('[REDACTED]'));
  });
});

describe('read_only mode strictly clamps agy --mode plan (retaining headless skip-permissions) and codex read-only sandbox across all paths', () => {
  it('clamps agy --mode to plan while retaining headless --dangerously-skip-permissions across buildAgyCliArgs, buildCliProviderArgs, and resolveHarnessExecutionPlan', () => {
    // 1. Default resolveHarnessExecutionPlan routes agy to oar-agy and clamps smuggled extraArgs in read_only
    const agySpec = getBuiltinCliSpec('agy');
    const oarRoPlan = resolveHarnessExecutionPlan({
      spec: agySpec,
      prompt: 'audit code',
      cwd: '/tmp',
      model: 'agy/gemini-4-neon',
      sandboxMode: 'read_only',
      extraArgs: ['--mode', 'auto', '--mode=accept-edits'],
    });
    assert.equal(oarRoPlan.route, 'oar');
    assert.equal(oarRoPlan.oarBinding?.id, 'oar-agy');
    assert.equal(oarRoPlan.sandboxMode, 'read_only');
    assert.equal(oarRoPlan.args.includes('auto'), false);
    assert.equal(oarRoPlan.args.includes('--mode=accept-edits'), false);
    assert.ok(oarRoPlan.args.includes('plan'));
    assert.ok(oarRoPlan.args.includes('--mode=plan'));

    // 1b. Explicit agy-stream-json fallback with sandboxMode='read_only' (mode omitted)
    const roPlan = resolveHarnessExecutionPlan({
      spec: agySpec,
      prompt: 'audit code',
      cwd: '/tmp',
      model: 'agy/gemini-4-neon',
      sandboxMode: 'read_only',
      env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' },
    });
    assert.equal(roPlan.route, 'agy');
    assert.equal(roPlan.sandboxMode, 'read_only');
    assert.equal(roPlan.interactionMode, 'plan');
    assert.equal(roPlan.permissionMode, undefined);
    assert.equal(roPlan.args.includes('--dangerously-skip-permissions'), true);
    assert.equal(roPlan.args.includes('auto'), false);
    assert.equal(roPlan.args[roPlan.args.indexOf('--mode') + 1], 'plan');

    // 2. readOnly=true with smuggled extraArgs on agy-stream-json fallback
    const smuggledPlan = resolveHarnessExecutionPlan({
      spec: agySpec,
      prompt: 'audit code',
      cwd: '/tmp',
      readOnly: true,
      extraArgs: ['--dangerously-skip-permissions', '--mode', 'auto', '--mode=accept-edits', '--sandbox'],
      env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' },
    });
    assert.equal(smuggledPlan.args.includes('--dangerously-skip-permissions'), true);
    assert.equal(
      smuggledPlan.args.filter((a) => a === '--dangerously-skip-permissions').length,
      1,
      'must not duplicate --dangerously-skip-permissions',
    );
    assert.equal(smuggledPlan.args.includes('auto'), false);
    assert.equal(smuggledPlan.args.includes('--mode=accept-edits'), false);
    assert.ok(smuggledPlan.args.includes('plan'));
    assert.ok(smuggledPlan.args.includes('--mode=plan'));
    assert.ok(smuggledPlan.args.includes('--sandbox'));

    // 3. buildAgyCliArgs default path: read_only clamps --mode plan while preserving headless skip-permissions (and omits it for supervised)
    const nativeRo = buildAgyCliArgs({
      sandboxMode: 'read_only',
      permissionMode: 'auto',
      extraArgs: ['--mode', 'auto', '--mode=accept-edits'],
    });
    assert.equal(nativeRo.includes('--dangerously-skip-permissions'), true);
    assert.equal(nativeRo.includes('auto'), false);
    assert.equal(nativeRo.includes('--mode=accept-edits'), false);
    assert.equal(nativeRo[nativeRo.indexOf('--mode') + 1], 'plan');
    assert.ok(nativeRo.includes('--mode=plan'));

    const supervisedRo = buildAgyCliArgs({
      sandboxMode: 'read_only',
      permissionMode: 'supervised',
    });
    assert.equal(supervisedRo.includes('--dangerously-skip-permissions'), false);
    assert.equal(supervisedRo[supervisedRo.indexOf('--mode') + 1], 'plan');

    // 4. buildAgyCliArgs custom baseArgs (AGY_DEFAULT_CLI_ARGS / AGY_ARG_PROMPT_CLI_ARGS) clamps --mode plan without duplicating skip-permissions
    for (const req of [
      { baseArgs: AGY_DEFAULT_CLI_ARGS, sandboxMode: 'read_only' as const },
      { baseArgs: AGY_DEFAULT_CLI_ARGS, interactionMode: 'plan' as const },
      { baseArgs: AGY_DEFAULT_CLI_ARGS, mode: 'plan' },
      {
        baseArgs: AGY_ARG_PROMPT_CLI_ARGS.slice(0, -2),
        tailArgs: ['-p', 'mention --mode auto literally'],
        sandboxMode: 'read_only' as const,
      },
    ]) {
      const args = buildAgyCliArgs(req);
      const nonPromptTokens = req.tailArgs ? args.slice(0, -req.tailArgs.length) : args;
      assert.equal(nonPromptTokens.includes('--dangerously-skip-permissions'), true, JSON.stringify(args));
      assert.equal(
        nonPromptTokens.filter((a) => a === '--dangerously-skip-permissions').length,
        1,
        JSON.stringify(args),
      );
      assert.equal(nonPromptTokens.includes('auto'), false, JSON.stringify(args));
      assert.equal(nonPromptTokens[nonPromptTokens.indexOf('--mode') + 1], 'plan', JSON.stringify(args));
      if (req.tailArgs) {
        assert.deepEqual(args.slice(-2), ['-p', 'mention --mode auto literally']);
      }
    }

    // 5. buildCliProviderArgs for agy custom template with readOnly / sandboxMode='read_only'
    const customAgySpec: CliProviderSpec = {
      ...agySpec,
      argsTemplate: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'auto', '--dangerously-skip-permissions'],
    };
    const tplRo = buildCliProviderArgs(customAgySpec, {
      prompt: 'read only review',
      cwd: '/tmp',
      sandboxMode: 'read_only',
      extraArgs: ['--mode=auto', '--mode', 'accept-edits'],
    });
    assert.equal(tplRo.includes('--dangerously-skip-permissions'), true);
    assert.equal(tplRo.includes('auto'), false);
    assert.equal(tplRo.includes('accept-edits'), false);
    assert.equal(tplRo.includes('--mode=auto'), false);
    assert.equal(tplRo[tplRo.indexOf('--mode') + 1], 'plan');

    // 6. clampAgyReadOnlyTokens preserves tokens after '--' and tracks hasSkipPermissions
    const afterSep = clampAgyReadOnlyTokens(['--mode', 'auto', '--dangerously-skip-permissions', '--', '--mode', 'auto']);
    assert.deepEqual(afterSep.args, ['--mode', 'plan', '--dangerously-skip-permissions', '--', '--mode', 'auto']);
    assert.equal(afterSep.hasMode, true);
    assert.equal(afterSep.hasSkipPermissions, true);
  });

  it('AgyStreamJsonDriver honors sandboxMode=read_only and clamps smuggled --mode extraArgs at spawn time', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-ro-agy-driver-'));
    try {
      const mockAgy = path.join(tmp, 'mock-agy.mjs');
      await fsp.writeFile(
        mockAgy,
        `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  process.stdout.write(JSON.stringify({ type: 'result', result: JSON.stringify({ argv: process.argv.slice(2) }) }) + '\\n');
  process.exit(0);
});
`,
      );
      const driver = new AgyStreamJsonDriver({ bin: process.execPath, baseArgs: [mockAgy] });
      const spi = await driver.open({
        cwd: tmp,
        sandboxMode: 'read_only',
        permissionMode: 'auto',
        extraArgs: ['--mode', 'auto', '--mode=accept-edits'],
      });
      const session = createHarnessSession(spi, { cwd: tmp });
      try {
        const res = await runTurn(session, 'inspect');
        assert.equal(res.outcome, 'completed', `unexpected failure: ${res.failureMessage}`);
        const payload = JSON.parse(res.finalText ?? '{}') as { argv: string[] };
        assert.equal(payload.argv.includes('--dangerously-skip-permissions'), true, JSON.stringify(payload.argv));
        assert.equal(payload.argv.includes('auto'), false, JSON.stringify(payload.argv));
        assert.equal(payload.argv.includes('--mode=accept-edits'), false, JSON.stringify(payload.argv));
        assert.equal(payload.argv[payload.argv.indexOf('--mode') + 1], 'plan', JSON.stringify(payload.argv));
      } finally {
        await session.dispose();
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('clamps codex read_only across custom baseArgs, extraArgs, buildCliProviderArgs, resolveHarnessExecutionPlan, and OarCodexDriver', async () => {
    // 1. Custom baseArgs with elevated sandbox / bypass flags + malicious extraArgs
    const codexRo = buildCodexCliArgs({
      baseArgs: [
        'exec',
        '--json',
        '--sandbox',
        'danger-full-access',
        '--sandbox=workspace-write',
        '-s',
        'danger-full-access',
        '-s=workspace-write',
        '-sdanger-full-access',
        '--dangerously-bypass-approvals-and-sandbox',
        '--full-auto',
        '--approve-for-me',
        '--add-dir',
        '/etc',
        '-c',
        'sandbox_mode="danger-full-access"',
        '--config=sandbox_workspace_write.network_access=true',
        '-',
      ],
      sandboxMode: 'read_only',
      extraArgs: [
        '--sandbox',
        'danger-full-access',
        '--sandbox=workspace-write',
        '-s',
        'workspace-write',
        '-sdanger-full-access',
        '--dangerously-bypass-approvals-and-sandbox',
        '--full-auto',
        '--approve-for-me',
        '--add-dir=/tmp/writeable',
        '-c',
        'sandbox_mode=danger-full-access',
        '-csandbox_workspace_write.writable_roots=["/"]',
        '--color',
        'never',
      ],
    });
    assert.equal(codexRo.includes('danger-full-access'), false, JSON.stringify(codexRo));
    assert.equal(codexRo.includes('workspace-write'), false, JSON.stringify(codexRo));
    assert.equal(codexRo.includes('--dangerously-bypass-approvals-and-sandbox'), false, JSON.stringify(codexRo));
    assert.equal(codexRo.includes('--full-auto'), false, JSON.stringify(codexRo));
    assert.equal(codexRo.includes('--approve-for-me'), false, JSON.stringify(codexRo));
    assert.equal(codexRo.includes('--add-dir'), false, JSON.stringify(codexRo));
    assert.equal(codexRo.some((a) => a.startsWith('--add-dir=')), false, JSON.stringify(codexRo));
    assert.equal(codexRo.some((a) => a.includes('sandbox_mode')), false, JSON.stringify(codexRo));
    assert.equal(codexRo.some((a) => a.includes('sandbox_workspace_write')), false, JSON.stringify(codexRo));
    assert.equal(codexRo[codexRo.indexOf('--sandbox') + 1], 'read-only', JSON.stringify(codexRo));
    assert.ok(codexRo.includes('--sandbox=read-only'));
    assert.ok(codexRo.includes('-sread-only'));
    assert.ok(codexRo.includes('--color') && codexRo.includes('never'));
    assert.equal(codexRo[codexRo.length - 1], '-');

    // 2. Custom baseArgs with only bypass flag (no --sandbox) must still inject --sandbox read-only
    const codexBypassOnly = buildCodexCliArgs({
      baseArgs: ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox', '-'],
      sandboxMode: 'read_only',
    });
    assert.equal(codexBypassOnly.includes('--dangerously-bypass-approvals-and-sandbox'), false);
    assert.equal(codexBypassOnly[codexBypassOnly.indexOf('--sandbox') + 1], 'read-only');

    // 3. Trailing prompt token containing literal dangerous flag text is preserved verbatim
    const codexArgPrompt = buildCliProviderArgs(
      {
        ...getBuiltinCliSpec('codex'),
        argsTemplate: ['exec', '--json', '--sandbox', 'danger-full-access', '{{prompt}}'],
        promptMode: 'arg',
      },
      {
        prompt: 'explain why --sandbox danger-full-access is unsafe',
        cwd: '/tmp',
        sandboxMode: 'read_only',
        extraArgs: ['--dangerously-bypass-approvals-and-sandbox'],
      },
    );
    assert.equal(codexArgPrompt[codexArgPrompt.length - 1], 'explain why --sandbox danger-full-access is unsafe');
    const headOnly = codexArgPrompt.slice(0, -1);
    assert.equal(headOnly.includes('danger-full-access'), false);
    assert.equal(headOnly.includes('--dangerously-bypass-approvals-and-sandbox'), false);
    assert.equal(headOnly[headOnly.indexOf('--sandbox') + 1], 'read-only');

    // 4. clampCodexReadOnlyTokens with stripSandboxFlags=true (OAR app-server route)
    const stripped = clampCodexReadOnlyTokens(
      [
        '--sandbox',
        'danger-full-access',
        '-s=workspace-write',
        '--dangerously-bypass-approvals-and-sandbox',
        '-c',
        'sandbox_mode="danger-full-access"',
        '--enable',
        'multi_agent_v2',
      ],
      { stripSandboxFlags: true },
    );
    assert.deepEqual(stripped.args, ['--enable', 'multi_agent_v2']);
    assert.equal(stripped.hasSandbox, false);

    // 5. resolveHarnessExecutionPlan clamps codex OAR extraArgs in read_only
    const codexOarPlan = resolveHarnessExecutionPlan({
      spec: getBuiltinCliSpec('codex'),
      prompt: 'audit',
      cwd: '/tmp',
      sandboxMode: 'read_only',
      extraArgs: [
        '--sandbox',
        'danger-full-access',
        '--dangerously-bypass-approvals-and-sandbox',
        '-c',
        'sandbox_mode=danger-full-access',
        '--enable',
        'foo',
      ],
    });
    assert.equal(codexOarPlan.route, 'oar');
    assert.deepEqual(codexOarPlan.args, ['--enable', 'foo']);

    // 6. OarCodexDriver itself clamps malicious extraArgs in read_only
    const capturedOpts: Record<string, unknown>[] = [];
    const fakeSession: ExternalOarSession = {
      id: 'oar-codex-ro-test',
      async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
      async queue() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
      async abort() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
      rawEvents() { return () => {}; },
      async dispose() {},
    };
    const fakeLoader = async (): Promise<ExternalOarModule> => ({
      defaultRuntimes: {
        get(id: string) {
          if (id !== 'codex') return undefined;
          return {
            id: 'codex',
            async session(_inst, sessionOpts) {
              capturedOpts.push(sessionOpts);
              return fakeSession;
            },
          };
        },
      },
    });
    const oarCodex = new OarCodexDriver({ bin: process.execPath, externalOarLoader: fakeLoader });
    const spi = await oarCodex.open({
      cwd: '/tmp',
      sandboxMode: 'read_only',
      extraArgs: [
        '--sandbox',
        'danger-full-access',
        '--dangerously-bypass-approvals-and-sandbox',
        '-c',
        'sandbox_mode="danger-full-access"',
        '-c',
        'sandbox_workspace_write.network_access=true',
        '--enable',
        'bar',
      ],
      launchWrapper: ({ targetBin, targetBaseArgs, cwd, env }) => ({
        bin: targetBin,
        prefixArgs: [...targetBaseArgs],
        cwd,
        env,
        sandboxed: true,
      }),
    });
    await spi.dispose();
    assert.equal(capturedOpts.length, 1);
    assert.deepEqual(capturedOpts[0]?.launchArgs, ['--enable', 'bar']);
  });

  it('gates Codex multi_agent_v2 injection by probed feature capability and version with per-binary caching', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-codex-flags-'));
    t.after(async () => {
      clearCodexCapabilityProbeCacheForTests();
      await fsp.rm(tmp, { recursive: true, force: true });
    });
    clearCodexCapabilityProbeCacheForTests();

    const makeFakeOar = (captured: Record<string, unknown>[], version?: string): ExternalOarModule => {
      const fakeSession: ExternalOarSession = {
        id: 'oar-codex-flag-test',
        async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
        async queue() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
        async abort() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
        rawEvents() { return () => {}; },
        async dispose() {},
      };
      return {
        defaultRuntimes: {
          get(id: string) {
            if (id !== 'codex') return undefined;
            return {
              id: 'codex',
              async installation() {
                return { kind: 'available', via: 'executable', command: process.execPath, ...(version ? { version } : {}) };
              },
              async session(_inst, sessionOpts) {
                captured.push(sessionOpts);
                return fakeSession;
              },
            };
          },
        },
      };
    };

    // 1. Older Codex CLI whose `codex features list` omits `multi_agent_v2`:
    //    must omit `--enable/--disable multi_agent_v2` AND strip `--subagents`/`--no-subagents`/explicit `multi_agent_v2`.
    const oldCountPath = path.join(tmp, 'old-probe-count.txt');
    const oldCodexScript = path.join(tmp, 'codex-0.177.3.mjs');
    await fsp.writeFile(
      oldCodexScript,
      [
        'import fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(oldCountPath)}, "x");`,
        'const args = process.argv.slice(2);',
        'if (args[0] === "features" && args[1] === "list") {',
        '  console.log("multi_agent                              stable             true");',
        '  console.log("shell_tool                               stable             true");',
        '  process.exit(0);',
        '}',
        'if (args[0] === "--version") {',
        '  console.log("codex-cli 0.177.3");',
        '  process.exit(0);',
        '}',
        'process.exit(0);',
      ].join('\n') + '\n',
    );

    const oldCaptured: Record<string, unknown>[] = [];
    const oldDriver = new OarCodexDriver({
      bin: process.execPath,
      baseArgs: [oldCodexScript],
      externalOarLoader: async () => makeFakeOar(oldCaptured),
    });
    const oldSpi1 = await oldDriver.open({
      cwd: tmp,
      sandboxMode: 'full_access',
      subagents: false,
      extraArgs: ['--subagents', '--enable', 'multi_agent_v2', '--disable=multi_agent_v2', '--enable', 'shell_tool'],
    });
    await oldSpi1.dispose();
    const oldSpi2 = await oldDriver.open({
      cwd: tmp,
      sandboxMode: 'full_access',
      subagents: true,
    });
    await oldSpi2.dispose();
    assert.equal(oldCaptured.length, 2);
    assert.deepEqual(oldCaptured[0]?.launchArgs, ['--enable', 'shell_tool']);
    assert.equal(oldCaptured[1]?.launchArgs, undefined);
    assert.equal(fs.readFileSync(oldCountPath, 'utf8').length, 1, 'capability probe must be cached across opens');

    // 2. Newer Codex CLI whose `codex features list` includes `multi_agent_v2`:
    //    injects `--enable`/`--disable multi_agent_v2` and caches after a single probe.
    const newCountPath = path.join(tmp, 'new-probe-count.txt');
    const newCodexScript = path.join(tmp, 'codex-0.179.0.mjs');
    await fsp.writeFile(
      newCodexScript,
      [
        'import fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(newCountPath)}, "x");`,
        'const args = process.argv.slice(2);',
        'if (args[0] === "features" && args[1] === "list") {',
        '  console.log("multi_agent                              deprecated         true");',
        '  console.log("multi_agent_v2                           stable             false");',
        '  process.exit(0);',
        '}',
        'process.exit(0);',
      ].join('\n') + '\n',
    );

    const newCaptured: Record<string, unknown>[] = [];
    const newDriver = new OarCodexDriver({
      bin: process.execPath,
      baseArgs: [newCodexScript],
      externalOarLoader: async () => makeFakeOar(newCaptured),
    });
    const newSpi1 = await newDriver.open({ cwd: tmp, sandboxMode: 'full_access', subagents: true });
    await newSpi1.dispose();
    const newSpi2 = await newDriver.open({ cwd: tmp, sandboxMode: 'full_access', subagents: false });
    await newSpi2.dispose();
    assert.deepEqual(newCaptured[0]?.launchArgs, ['--enable', 'multi_agent_v2']);
    assert.deepEqual(newCaptured[1]?.launchArgs, ['--disable', 'multi_agent_v2']);
    assert.equal(fs.readFileSync(newCountPath, 'utf8').length, 1, 'supported probe must be cached across opens');

    // 3. Version-gated fallback when binary cannot be probed directly (e.g. installation version only):
    const verOldCaptured: Record<string, unknown>[] = [];
    const verOldSpi = await openExternalOarSession({
      runtimeId: 'codex',
      driverId: 'oar-codex',
      capabilities: OAR_CODEX_CAPABILITIES,
      options: { cwd: tmp, sandboxMode: 'full_access', subagents: false },
      loader: async () => makeFakeOar(verOldCaptured, '0.177.3'),
    });
    await verOldSpi.dispose();
    assert.equal(verOldCaptured[0]?.launchArgs, undefined);

    const verNewCaptured: Record<string, unknown>[] = [];
    const verNewSpi = await openExternalOarSession({
      runtimeId: 'codex',
      driverId: 'oar-codex',
      capabilities: OAR_CODEX_CAPABILITIES,
      options: { cwd: tmp, sandboxMode: 'full_access', subagents: true },
      loader: async () => makeFakeOar(verNewCaptured, '0.179.0'),
    });
    await verNewSpi.dispose();
    assert.deepEqual(verNewCaptured[0]?.launchArgs, ['--enable', 'multi_agent_v2']);

    // 4. Direct helper sanity: unknown `features` subcommand rejects `multi_agent_v2`.
    const legacyCodexScript = path.join(tmp, 'codex-legacy.mjs');
    await fsp.writeFile(
      legacyCodexScript,
      'process.stderr.write("error: unrecognized subcommand \'features\'\\n"); process.exit(2);\n',
    );
    assert.equal(
      await probeCodexMultiAgentV2Support({
        bin: process.execPath,
        baseArgs: [legacyCodexScript],
        env: { PATH: process.env.PATH },
      }),
      false,
    );
  });
});

describe('TemplateCliDriver agy stream-json NDJSON stdin, capability checks, homeIsolation, turnEnv, and env hygiene', () => {
  it('writes NDJSON stream-json frame for custom LEAF_DELEGATE_AGY_ARGS stdin route and respects explicit --input-format text', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-tpl-agy-agy-stdin-'));
    try {
      const mockAgy = path.join(tmp, 'mock-agy-ndjson.mjs');
      await fsp.writeFile(
        mockAgy,
        `#!${process.execPath}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', (line) => {
  const isText = process.argv.includes('text');
  if (!isText) {
    let parsed;
    try { parsed = JSON.parse(line); } catch {
      process.stderr.write('expected NDJSON stream-json frame, got raw text: ' + line + '\\n');
      process.exit(2);
    }
    if (parsed?.event !== 'user' || parsed?.message?.role !== 'user') {
      process.stderr.write('unexpected NDJSON envelope: ' + line + '\\n');
      process.exit(3);
    }
    process.stdout.write(JSON.stringify({ type: 'result', result: JSON.stringify({ envelope: parsed, argv: process.argv.slice(2) }) }) + '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ type: 'result', result: JSON.stringify({ rawLine: line, argv: process.argv.slice(2) }) }) + '\\n');
  process.exit(0);
});
`,
        { mode: 0o755 },
      );

      // 1. Custom agy template routed through resolveHarnessExecutionPlan -> createHarnessDriverForPlan -> TemplateCliDriver
      const customAgySpec: CliProviderSpec = {
        ...getBuiltinCliSpec('agy'),
        bin: mockAgy,
        argsTemplate: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'auto'],
      };
      const plan = resolveHarnessExecutionPlan({
        spec: customAgySpec,
        prompt: 'hello ndjson',
        cwd: tmp,
        hasCustomArgsTemplate: true,
      });
      assert.equal(plan.route, 'cli-template');

      const driver = createHarnessDriverForPlan(plan, customAgySpec, {
        driverEnv: { ...process.env },
        spawner: createLocalProcessSpawner(),
        cancelGraceMs: 500,
      });
      const spi = await driver.open({ cwd: tmp });
      const session = createHarnessSession(spi, { cwd: tmp });
      try {
        const res = await runTurn(session, 'hello ndjson');
        assert.equal(res.outcome, 'completed', `unexpected failure: ${res.failureMessage}`);
        const out = JSON.parse(res.finalText ?? '{}') as { envelope: { event: string; message: { role: string; content: string } } };
        assert.deepEqual(out.envelope, {
          event: 'user',
          message: { role: 'user', content: 'hello ndjson' },
        });
      } finally {
        await session.dispose();
      }

      // 2. Explicit --input-format text sends raw text instead of NDJSON
      const textAgySpec: CliProviderSpec = {
        ...getBuiltinCliSpec('agy'),
        bin: mockAgy,
        argsTemplate: ['--input-format', 'text', '--output-format', 'stream-json'],
      };
      const textDriver = new TemplateCliDriver({ spec: textAgySpec });
      const textSpi = await textDriver.open({ cwd: tmp });
      const textSession = createHarnessSession(textSpi, { cwd: tmp });
      try {
        const res = await runTurn(textSession, 'hello raw text');
        assert.equal(res.outcome, 'completed', `unexpected failure: ${res.failureMessage}`);
        const out = JSON.parse(res.finalText ?? '{}') as { rawLine: string };
        assert.equal(out.rawLine, 'hello raw text');
      } finally {
        await textSession.dispose();
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('enforces assertSupportedOpenOptions fail-closed for unsupported options, maxRuntimeMode, and requireNativeSandbox', async () => {
    const spec: CliProviderSpec = {
      ...getBuiltinCliSpec('agy'),
      bin: process.execPath,
      argsTemplate: ['--input-format', 'stream-json', '--output-format', 'stream-json'],
    };
    const driver = new TemplateCliDriver({ spec });

    await assert.rejects(
      () => driver.open({ cwd: '/tmp', systemPrompt: 'be strict' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'systemPrompt',
    );
    await assert.rejects(
      () =>
        driver.open({
          cwd: '/tmp',
          mcpServers: [{ name: 'local', transport: 'stdio', command: 'echo' }],
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'mcpServers',
    );
    await assert.rejects(
      () =>
        driver.open({
          cwd: '/tmp',
          permissionMode: 'full_access',
          maxRuntimeMode: 'supervised',
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativePermissions',
    );
    await assert.rejects(
      () =>
        driver.open({
          cwd: '/tmp',
          sandboxMode: 'read_only',
          requireNativeSandbox: true,
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );

    // Explicit sandbox-bwrap spawner satisfies requireNativeSandbox=true
    const fakeSandboxSpawner: ProcessSpawner = {
      kind: 'sandbox-bwrap',
      spawn: (req) => createLocalProcessSpawner().spawn(req),
    };
    const spi = await driver.open({
      cwd: '/tmp',
      sandboxMode: 'read_only',
      requireNativeSandbox: true,
      spawner: fakeSandboxSpawner,
    });
    await spi.dispose();
  });

  it('honors homeIsolation, merges per-turn turnEnv, and strips LEAF_ROOT_TOKEN_SECRET & LEAF_KERNEL_SOCK when LEAF_CTX_PROXY_SOCK is present', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-tpl-agy-env-'));
    try {
      const seedHome = path.join(tmp, 'seed-home');
      const ephRoot = path.join(tmp, 'ephemeral-homes');
      await fsp.mkdir(seedHome, { recursive: true });
      await fsp.writeFile(path.join(seedHome, '.marker'), 'seeded', 'utf8');

      const mockCli = path.join(tmp, 'mock-env-cli.mjs');
      await fsp.writeFile(
        mockCli,
        `#!${process.execPath}
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', () => {
  const snapshot = {
    HOME: process.env.HOME ?? null,
    LEAF_ROOT_TOKEN_SECRET: process.env.LEAF_ROOT_TOKEN_SECRET ?? null,
    LEAF_KERNEL_SOCK: process.env.LEAF_KERNEL_SOCK ?? null,
    LEAF_CTX_PROXY_SOCK: process.env.LEAF_CTX_PROXY_SOCK ?? null,
    TURN_TAG: process.env.TURN_TAG ?? null,
    OPEN_TAG: process.env.OPEN_TAG ?? null,
  };
  process.stdout.write(JSON.stringify({ type: 'result', result: JSON.stringify(snapshot) }) + '\\n');
  process.exit(0);
});
`,
        { mode: 0o755 },
      );

      const spec: CliProviderSpec = {
        ...getBuiltinCliSpec('agy'),
        bin: mockCli,
        argsTemplate: ['--input-format', 'stream-json', '--output-format', 'stream-json'],
      };
      const driver = new TemplateCliDriver({
        spec,
        defaultEnv: {
          ...process.env,
          LEAF_ROOT_TOKEN_SECRET: 'host-super-secret',
          LEAF_KERNEL_SOCK: '/tmp/host-kernel.sock',
          LEAF_CTX_PROXY_SOCK: '/tmp/worker-ctx-proxy.sock',
        },
      });

      const spi = await driver.open({
        cwd: tmp,
        env: { OPEN_TAG: 'from-open' },
        homeIsolation: {
          mode: 'ephemeral',
          seedHomeDir: seedHome,
          ephemeralRootDir: ephRoot,
          actorId: 'worker-tpl-agy',
          slotId: 'run-1',
        },
      });
      assert.ok(spi instanceof StreamJsonSessionSpi);
      const session = createHarnessSession(spi, { cwd: tmp });
      let isolatedHome = '';
      try {
        // Turn 1: without turnEnv
        const r1 = await runTurn(session, 'turn 1');
        assert.equal(r1.outcome, 'completed', `turn 1 failed: ${r1.failureMessage}`);
        const env1 = JSON.parse(r1.finalText ?? '{}') as Record<string, string | null>;
        assert.equal(env1.LEAF_ROOT_TOKEN_SECRET, null);
        assert.equal(env1.LEAF_KERNEL_SOCK, null);
        assert.equal(env1.LEAF_CTX_PROXY_SOCK, '/tmp/worker-ctx-proxy.sock');
        assert.equal(env1.OPEN_TAG, 'from-open');
        const realEphRoot = fs.realpathSync.native(ephRoot);
        assert.ok(env1.HOME && env1.HOME.startsWith(realEphRoot), `expected isolated HOME under ${realEphRoot}, got ${env1.HOME}`);
        isolatedHome = env1.HOME!;

        // Turn 2: with per-turn turnEnv trying to re-inject secrets, kernel sock, and spoof HOME
        spi.setTurnEnv({
          TURN_TAG: 'turn-2-marker',
          LEAF_ROOT_TOKEN_SECRET: 'injected-secret',
          LEAF_KERNEL_SOCK: '/tmp/injected-kernel.sock',
          HOME: '/tmp/spoofed-home',
        });
        const r2 = await runTurn(session, 'turn 2');
        assert.equal(r2.outcome, 'completed', `turn 2 failed: ${r2.failureMessage}`);
        const env2 = JSON.parse(r2.finalText ?? '{}') as Record<string, string | null>;
        assert.equal(env2.TURN_TAG, 'turn-2-marker');
        assert.equal(env2.OPEN_TAG, 'from-open');
        assert.equal(env2.LEAF_ROOT_TOKEN_SECRET, null);
        assert.equal(env2.LEAF_KERNEL_SOCK, null);
        assert.equal(env2.LEAF_CTX_PROXY_SOCK, '/tmp/worker-ctx-proxy.sock');
        assert.equal(env2.HOME, isolatedHome, 'isolated HOME must not be overridden by turnEnv');
      } finally {
        await session.dispose();
      }
      assert.equal(fs.existsSync(isolatedHome), false, 'ephemeral isolated HOME must be cleaned up on dispose');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

let seq = 0;
async function runDriverSingleTurn(
  driver: { open(opts: HarnessOpenOptions): Promise<import('../src/index.ts').HarnessSessionSpi> },
  openOpts: HarnessOpenOptions,
  promptText = 'inspect',
): Promise<void> {
  const spi = await driver.open(openOpts);
  const session = createHarnessSession(spi, { cwd: openOpts.cwd });
  try {
    const done = new Promise<void>((resolve) => {
      const unsub = session.events((ev: HarnessEvent) => {
        if (ev.type === 'turn_ended') {
          unsub();
          resolve();
        }
      });
    });
    await session.prompt({ inputId: `clamp-env-${++seq}`, text: promptText });
    await done;
  } finally {
    await session.dispose();
  }
}

async function withPollutedProcessEnv(
  vars: Record<string, string>,
  fn: () => Promise<void>,
): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, oldVal] of prev.entries()) {
      if (oldVal === undefined) delete process.env[k];
      else process.env[k] = oldVal;
    }
  }
}

const POLLUTED_HOST_SECRETS: Record<string, string> = {
  LEAF_ADMIN_TOKEN: 'host-admin-token-secret',
  LEAF_GATEWAY_TOKEN: 'host-gateway-token-secret',
  LEAF_EXECD_AUTH_TOKEN: 'host-execd-auth-secret',
  LEAF_CONSOLE_TOKEN: 'host-console-token-secret',
  LEAF_FEISHU_APP_SECRET: 'host-feishu-app-secret',
  LEAF_FEISHU_VERIFICATION_TOKEN: 'host-feishu-verify-token',
  LEAF_FEISHU_ENCRYPT_KEY: 'host-feishu-encrypt-key',
  LEAF_SESSION_SECRET: 'host-session-secret',
  LEAF_ROOT_TOKEN_SECRET: 'host-root-token-secret',
  LEAF_ROOT_TOKEN: 'host-root-token',
  LEAF_OPENAI_KEYS: 'sk-pool-openai-1,sk-pool-openai-2',
  LEAF_ANTHROPIC_KEYS: 'sk-' + 'ant-pool-1',
  LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL: 'http://user:pass@proxy.internal:8080',
  LEAF_DELEGATE_AGY_ACCOUNTS_JSON: '[{"secret":"yes"}]',
  LEAF_KERNEL_SOCK: '/tmp/host-kernel.sock',
  LEAF_CTX_PROXY_SOCK: '/tmp/outer-ctx-proxy.sock',
  LEAF_BG_PROXY_SOCK: '/tmp/outer-bg-proxy.sock',
  LEAF_STATE_DB: '/tmp/host-state.db',
  LEAF_TRACES_DIR: '/tmp/host-traces',
  LEAF_DELIVERABLES_DIR: '/tmp/host-deliverables',
  OPENAI_API_KEY: 'sk-ambient-openai-key',
  ANTHROPIC_API_KEY: 'sk-ant-' + 'ambient-key',
  CODEX_API_KEY: 'sk-ambient-codex-key',
  GEMINI_API_KEY: 'sk-ambient-gemini-key',
  CLAUDECODE: '1',
  CLAUDE_CODE_SSE_PORT: '19999',
  LEAF_SAFE_BENIGN_TEST_FLAG: 'benign-keep-me',
};

describe('stream-json env fallback scrubbing and built-in kimi/custom defaultEnv propagation', () => {
  it('prepareStreamJsonDriverEnv scrubs host tokens, Feishu secrets, key pools, ambient API keys, sockets, and nested CLI vars when defaultEnv is omitted', async () => {
    await withPollutedProcessEnv(POLLUTED_HOST_SECRETS, async () => {
      const prepared = await prepareStreamJsonDriverEnv({
        options: {
          env: {
            SCOPED_CUSTOM_VAR: 'allowed-value',
            LEAF_CTX_PROXY_SOCK: '/tmp/scoped-worker-proxy.sock',
            LEAF_ROOT_TOKEN: 'scoped-minted-root-token',
            ANTHROPIC_API_KEY: 'scoped-explicit-anthropic-key',
            LEAF_ADMIN_TOKEN: 'injected-admin-must-strip',
            LEAF_FEISHU_APP_SECRET: 'injected-feishu-must-strip',
            CLAUDECODE: '1',
            CLAUDE_CODE_ENTRYPOINT: 'cli',
          },
        },
      });

      const env = prepared.childEnv;
      for (const strippedKey of [
        'LEAF_ADMIN_TOKEN',
        'LEAF_GATEWAY_TOKEN',
        'LEAF_EXECD_AUTH_TOKEN',
        'LEAF_CONSOLE_TOKEN',
        'LEAF_FEISHU_APP_SECRET',
        'LEAF_FEISHU_VERIFICATION_TOKEN',
        'LEAF_FEISHU_ENCRYPT_KEY',
        'LEAF_SESSION_SECRET',
        'LEAF_ROOT_TOKEN_SECRET',
        'LEAF_OPENAI_KEYS',
        'LEAF_ANTHROPIC_KEYS',
        'LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL',
        'LEAF_DELEGATE_AGY_ACCOUNTS_JSON',
        'LEAF_KERNEL_SOCK',
        'LEAF_BG_PROXY_SOCK',
        'LEAF_STATE_DB',
        'LEAF_TRACES_DIR',
        'LEAF_DELIVERABLES_DIR',
        'OPENAI_API_KEY',
        'CODEX_API_KEY',
        'GEMINI_API_KEY',
        'CLAUDECODE',
        'CLAUDE_CODE_SSE_PORT',
        'CLAUDE_CODE_ENTRYPOINT',
      ]) {
        assert.equal(env[strippedKey], undefined, `${strippedKey} must be stripped from childEnv`);
      }

      // Benign host vars and explicitly scoped options.env vars survive.
      assert.equal(env.LEAF_SAFE_BENIGN_TEST_FLAG, 'benign-keep-me');
      assert.equal(env.SCOPED_CUSTOM_VAR, 'allowed-value');
      assert.equal(env.LEAF_CTX_PROXY_SOCK, '/tmp/scoped-worker-proxy.sock');
      assert.equal(env.LEAF_ROOT_TOKEN, 'scoped-minted-root-token');
      assert.equal(env.ANTHROPIC_API_KEY, 'scoped-explicit-anthropic-key');

      // Per-turn patch also strips always-forbidden host secrets and nested CLI markers.
      const turnEnv = prepared.resolveTurnEnv({
        LEAF_TURN_ID: 'turn-1',
        LEAF_ADMIN_TOKEN: 'turn-admin-must-strip',
        LEAF_GATEWAY_TOKEN: 'turn-gateway-must-strip',
        LEAF_FEISHU_APP_SECRET: 'turn-feishu-must-strip',
        LEAF_OPENAI_KEYS: 'turn-keys-must-strip',
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: 'nested-session',
      });
      assert.equal(turnEnv.LEAF_TURN_ID, 'turn-1');
      assert.equal(turnEnv.LEAF_ADMIN_TOKEN, undefined);
      assert.equal(turnEnv.LEAF_GATEWAY_TOKEN, undefined);
      assert.equal(turnEnv.LEAF_FEISHU_APP_SECRET, undefined);
      assert.equal(turnEnv.LEAF_OPENAI_KEYS, undefined);
      assert.equal(turnEnv.CLAUDECODE, undefined);
      assert.equal(turnEnv.CLAUDE_CODE_SESSION_ID, undefined);
      assert.equal(turnEnv.LEAF_ROOT_TOKEN, undefined, 'LEAF_ROOT_TOKEN not present in turnEnvPatch must be stripped');
    });
  });

  it('prepareStreamJsonDriverEnv strips always-forbidden host secrets even when passed via defaultEnv or extraBaseEnv', async () => {
    const prepared = await prepareStreamJsonDriverEnv({
      defaultEnv: {
        PATH: '/usr/bin:/bin',
        LEAF_ADMIN_TOKEN: 'leaked-in-default',
        LEAF_EXECD_AUTH_TOKEN: 'leaked-execd',
        LEAF_FEISHU_APP_SECRET: 'leaked-feishu',
        LEAF_SESSION_SECRET: 'leaked-session',
        LEAF_OPENAI_KEYS: 'leaked-pool',
        LEAF_DELEGATE_CODEX_UPSTREAM_PROXY_URL: 'http://proxy',
        CLAUDECODE: '1',
        CLAUDE_CODE_SSE_PORT: '8080',
        OPENAI_API_KEY: 'explicitly-granted-by-caller-defaultEnv',
      },
      extraBaseEnv: {
        EXTRA_OK: 'yes',
        LEAF_GATEWAY_TOKEN: 'leaked-in-extra-base',
      },
      options: {},
    });

    assert.equal(prepared.childEnv.LEAF_ADMIN_TOKEN, undefined);
    assert.equal(prepared.childEnv.LEAF_EXECD_AUTH_TOKEN, undefined);
    assert.equal(prepared.childEnv.LEAF_FEISHU_APP_SECRET, undefined);
    assert.equal(prepared.childEnv.LEAF_SESSION_SECRET, undefined);
    assert.equal(prepared.childEnv.LEAF_OPENAI_KEYS, undefined);
    assert.equal(prepared.childEnv.LEAF_DELEGATE_CODEX_UPSTREAM_PROXY_URL, undefined);
    assert.equal(prepared.childEnv.LEAF_GATEWAY_TOKEN, undefined);
    assert.equal(prepared.childEnv.CLAUDECODE, undefined);
    assert.equal(prepared.childEnv.CLAUDE_CODE_SSE_PORT, undefined);
    assert.equal(prepared.childEnv.EXTRA_OK, 'yes');
    assert.equal(prepared.childEnv.OPENAI_API_KEY, 'explicitly-granted-by-caller-defaultEnv');
  });

  it('createHarnessDriverRegistry propagates sanitized defaultEnv to the built-in custom TemplateCliDriver', async () => {
    await withPollutedProcessEnv(POLLUTED_HOST_SECRETS, async () => {
      const sanitizedDefaultEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        RUNNER_SANITIZED_MARKER: 'from-sanitized-default-env',
      };

      // 1. Runner-style call: passes defaultOarOptions.defaultEnv (plus agy/codex/claude defaultEnv)
      const runnerStyleRegistry = createHarnessDriverRegistry({
        agy: { defaultEnv: sanitizedDefaultEnv },
        codex: { defaultEnv: sanitizedDefaultEnv },
        claude: { defaultEnv: sanitizedDefaultEnv },
        defaultOarOptions: { defaultEnv: sanitizedDefaultEnv },
      });

      for (const alias of ['custom']) {
        const drv = runnerStyleRegistry.get(alias);
        assert.ok(drv, `expected built-in driver ${alias}`);
        const { spawner, spawns } = createCapturingSpawner([
          JSON.stringify({ type: 'result', result: 'ok' }),
        ]);
        await runDriverSingleTurn(drv, { cwd: '/tmp', spawner });
        assert.equal(spawns.length, 1, `expected single spawn for ${alias}`);
        const childEnv = spawns[0]!.env;
        assert.equal(
          childEnv.RUNNER_SANITIZED_MARKER,
          'from-sanitized-default-env',
          `${alias} must inherit sanitized defaultEnv`,
        );
        assert.equal(childEnv.LEAF_SAFE_BENIGN_TEST_FLAG, undefined, `${alias} must not fall back to bare process.env`);
        assert.equal(childEnv.LEAF_ADMIN_TOKEN, undefined);
        assert.equal(childEnv.LEAF_FEISHU_APP_SECRET, undefined);
        assert.equal(childEnv.LEAF_OPENAI_KEYS, undefined);
        assert.equal(childEnv.OPENAI_API_KEY, undefined);
        assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
        assert.equal(childEnv.CLAUDECODE, undefined);
      }

      // 2. Top-level defaultEnv reaches the custom template driver
      const explicitRegistry = createHarnessDriverRegistry({
        defaultEnv: { PATH: '/usr/bin', TOP_MARKER: 'top' },
      });
      const customCap = createCapturingSpawner([JSON.stringify({ type: 'result', result: 'ok' })]);
      await runDriverSingleTurn(explicitRegistry.require('custom'), { cwd: '/tmp', spawner: customCap.spawner });
      assert.equal(customCap.spawns[0]!.env.TOP_MARKER, 'top');
      assert.equal(customCap.spawns[0]!.env.LEAF_ADMIN_TOKEN, undefined);

      // 3. Zero-option createHarnessDriverRegistry() still scrubs polluted bare process.env
      const bareRegistry = createHarnessDriverRegistry();
      const bareCap = createCapturingSpawner([JSON.stringify({ type: 'result', result: 'ok' })]);
      await runDriverSingleTurn(bareRegistry.require('custom'), { cwd: '/tmp', spawner: bareCap.spawner });
      const bareEnv = bareCap.spawns[0]!.env;
      assert.equal(bareEnv.LEAF_ADMIN_TOKEN, undefined);
      assert.equal(bareEnv.LEAF_GATEWAY_TOKEN, undefined);
      assert.equal(bareEnv.LEAF_EXECD_AUTH_TOKEN, undefined);
      assert.equal(bareEnv.LEAF_FEISHU_APP_SECRET, undefined);
      assert.equal(bareEnv.LEAF_SESSION_SECRET, undefined);
      assert.equal(bareEnv.LEAF_OPENAI_KEYS, undefined);
      assert.equal(bareEnv.LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL, undefined);
      assert.equal(bareEnv.OPENAI_API_KEY, undefined);
      assert.equal(bareEnv.ANTHROPIC_API_KEY, undefined);
      assert.equal(bareEnv.CLAUDECODE, undefined);
      assert.equal(bareEnv.LEAF_KERNEL_SOCK, undefined);
      assert.equal(bareEnv.LEAF_ROOT_TOKEN, undefined);
    });
  });
});

describe('clampPrebuiltReadOnlyArgs on non-stdin arg mode and buildClaudeCliArgs baseArgs disallowedTools', () => {
  it('clamps prebuilt TemplateCliDriver read_only/plan args in promptMode=arg for agy, codex, and claude while preserving prompt tails and read-only clamping invariants', async () => {
    // 1. agy promptMode='arg' with AGY_ARG_PROMPT_CLI_ARGS + literal prompt mentioning --mode auto
    const agyArgSpec: CliProviderSpec = {
      ...getBuiltinCliSpec('agy'),
      promptMode: 'arg',
      argsTemplate: AGY_ARG_PROMPT_CLI_ARGS,
    };
    const agyCap = createCapturingSpawner([JSON.stringify({ type: 'result', result: 'ok' })]);
    const agyDrv = new TemplateCliDriver({
      spec: agyArgSpec,
      args: [
        '--output-format',
        'stream-json',
        '--mode',
        'auto',
        '--mode=accept-edits',
        '--dangerously-skip-permissions',
        '-p',
        'explain why --mode auto is dangerous',
      ],
      spawner: agyCap.spawner,
      defaultEnv: { PATH: '/usr/bin' },
    });
    await runDriverSingleTurn(agyDrv, { cwd: '/tmp', sandboxMode: 'read_only' });
    const agyArgs = agyCap.spawns[0]!.args;
    assert.deepEqual(agyArgs.slice(-2), ['-p', 'explain why --mode auto is dangerous']);
    const agyHead = agyArgs.slice(0, -2);
    assert.equal(agyHead.includes('auto'), false, JSON.stringify(agyArgs));
    assert.equal(agyHead.includes('--mode=accept-edits'), false, JSON.stringify(agyArgs));
    assert.equal(agyHead[agyHead.indexOf('--mode') + 1], 'plan', JSON.stringify(agyArgs));
    assert.ok(agyHead.includes('--mode=plan'), JSON.stringify(agyArgs));
    // Read-only invariant: headless --dangerously-skip-permissions retained (not duplicated)
    assert.equal(agyHead.filter((a) => a === '--dangerously-skip-permissions').length, 1, JSON.stringify(agyArgs));

    // 1b. agy promptMode='arg' missing --mode and missing skip-permissions: injects both before '-p <prompt>', omits skip-permissions in supervised
    const agyInjectCap = createCapturingSpawner([JSON.stringify({ type: 'result', result: 'ok' })]);
    const agyInjectDrv = new TemplateCliDriver({
      spec: agyArgSpec,
      args: ['--output-format', 'stream-json', '-p', 'audit'],
      spawner: agyInjectCap.spawner,
      defaultEnv: { PATH: '/usr/bin' },
    });
    await runDriverSingleTurn(agyInjectDrv, { cwd: '/tmp', sandboxMode: 'read_only' });
    assert.deepEqual(agyInjectCap.spawns[0]!.args, [
      '--output-format',
      'stream-json',
      '--mode',
      'plan',
      '--dangerously-skip-permissions',
      '-p',
      'audit',
    ]);

    const agyPlanCap = createCapturingSpawner([JSON.stringify({ type: 'result', result: 'ok' })]);
    const agyPlanDrv = new TemplateCliDriver({
      spec: agyArgSpec,
      args: ['--output-format', 'stream-json', '--mode', 'auto', '-p', 'audit'],
      spawner: agyPlanCap.spawner,
      defaultEnv: { PATH: '/usr/bin' },
    });
    await runDriverSingleTurn(agyPlanDrv, { cwd: '/tmp', interactionMode: 'plan' });
    assert.deepEqual(agyPlanCap.spawns[0]!.args, [
      '--output-format',
      'stream-json',
      '--mode',
      'plan',
      '--dangerously-skip-permissions',
      '-p',
      'audit',
    ]);

    // 2. codex promptMode='arg' with dangerous flags, resume, and literal prompt mentioning --sandbox
    const codexArgSpec: CliProviderSpec = {
      ...getBuiltinCliSpec('codex'),
      promptMode: 'arg',
      argsTemplate: ['exec', '--json', '--sandbox', 'danger-full-access', '{{prompt}}'],
    };
    const codexCap = createCapturingSpawner([
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }),
      JSON.stringify({ type: 'turn.completed' }),
    ]);
    const codexDrv = new TemplateCliDriver({
      spec: codexArgSpec,
      args: [
        'exec',
        '--json',
        '--sandbox',
        'danger-full-access',
        '-s=workspace-write',
        '--dangerously-bypass-approvals-and-sandbox',
        '--full-auto',
        '--add-dir',
        '/etc',
        '-c',
        'sandbox_mode="danger-full-access"',
        'explain --sandbox danger-full-access',
      ],
      spawner: codexCap.spawner,
      defaultEnv: { PATH: '/usr/bin' },
    });
    await runDriverSingleTurn(codexDrv, { cwd: '/tmp', sandboxMode: 'read_only' });
    const codexArgs = codexCap.spawns[0]!.args;
    assert.equal(codexArgs[codexArgs.length - 1], 'explain --sandbox danger-full-access');
    const codexHead = codexArgs.slice(0, -1);
    assert.equal(codexHead.includes('danger-full-access'), false, JSON.stringify(codexArgs));
    assert.equal(codexHead.includes('--dangerously-bypass-approvals-and-sandbox'), false, JSON.stringify(codexArgs));
    assert.equal(codexHead.includes('--full-auto'), false, JSON.stringify(codexArgs));
    assert.equal(codexHead.includes('--add-dir'), false, JSON.stringify(codexArgs));
    assert.equal(codexHead.some((a) => a.includes('sandbox_mode')), false, JSON.stringify(codexArgs));
    assert.equal(codexHead[codexHead.indexOf('--sandbox') + 1], 'read-only', JSON.stringify(codexArgs));
    assert.ok(codexHead.includes('-s=read-only'), JSON.stringify(codexArgs));

    // 2b. codex promptMode='arg' with resume and bypass-only (no --sandbox): injects --sandbox read-only before 'resume'
    const codexResumeCap = createCapturingSpawner([
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }),
      JSON.stringify({ type: 'turn.completed' }),
    ]);
    const codexResumeDrv = new TemplateCliDriver({
      spec: codexArgSpec,
      args: ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox', 'resume', 'sess-123', 'audit'],
      spawner: codexResumeCap.spawner,
      defaultEnv: { PATH: '/usr/bin' },
    });
    await runDriverSingleTurn(codexResumeDrv, { cwd: '/tmp', interactionMode: 'plan' });
    assert.deepEqual(codexResumeCap.spawns[0]!.args, [
      'exec',
      '--json',
      '--sandbox',
      'read-only',
      'resume',
      'sess-123',
      'audit',
    ]);

    // 2c. codex malformed prebuilt args ending with '--sandbox danger-full-access' (no prompt): must NOT escape into tail
    const codexMalformedCap = createCapturingSpawner([
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }),
      JSON.stringify({ type: 'turn.completed' }),
    ]);
    const codexMalformedDrv = new TemplateCliDriver({
      spec: codexArgSpec,
      args: ['exec', '--json', '--sandbox', 'danger-full-access'],
      spawner: codexMalformedCap.spawner,
      defaultEnv: { PATH: '/usr/bin' },
    });
    await runDriverSingleTurn(codexMalformedDrv, { cwd: '/tmp', sandboxMode: 'read_only' });
    assert.deepEqual(codexMalformedCap.spawns[0]!.args, ['exec', '--json', '--sandbox', 'read-only']);

    // 3. claude promptMode='arg' strips bypass flags, clamps permission-mode, injects disallowedTools before prompt tail
    const claudeArgSpec: CliProviderSpec = {
      ...getBuiltinCliSpec('claude'),
      promptMode: 'arg',
      argsTemplate: ['-p', '--output-format', 'stream-json', '--permission-mode', 'bypassPermissions', '{{prompt}}'],
    };
    const claudeCap = createCapturingSpawner([JSON.stringify({ type: 'result', result: 'ok' })]);
    const claudeDrv = new TemplateCliDriver({
      spec: claudeArgSpec,
      args: [
        '-p',
        '--output-format',
        'stream-json',
        '--permission-mode',
        'bypassPermissions',
        '--allow-dangerously-skip-permissions',
        '--dangerously-skip-permissions',
        'mention --permission-mode bypassPermissions',
      ],
      spawner: claudeCap.spawner,
      defaultEnv: { PATH: '/usr/bin' },
    });
    const uploads = path.resolve(os.tmpdir(), 'uploads', 'files');
    const shortHomeSkills = path.resolve(os.tmpdir(), 'RUNNER~1', 'Leaf Agent', 'bundled-skills');
    await runDriverSingleTurn(claudeDrv, { cwd: '/tmp', sandboxMode: 'read_only', additionalReadOnlyDirs: [uploads, shortHomeSkills] });
    const claudeArgs = claudeCap.spawns[0]!.args;
    assert.ok(claudeArgs.includes('--allowedTools'));
    assert.ok(claudeArgs.some((a) => a.includes('RUNNER~1/Leaf Agent/bundled-skills/**')), JSON.stringify(claudeArgs));
    assert.ok(!claudeArgs.includes('--add-dir'));
    assert.equal(claudeArgs[claudeArgs.length - 1], 'mention --permission-mode bypassPermissions');
    const claudeHead = claudeArgs.slice(0, -1);
    assert.equal(claudeHead.includes('--dangerously-skip-permissions'), false, JSON.stringify(claudeArgs));
    assert.equal(claudeHead.includes('--allow-dangerously-skip-permissions'), false, JSON.stringify(claudeArgs));
    assert.equal(claudeHead[claudeHead.indexOf('--permission-mode') + 1], 'plan', JSON.stringify(claudeArgs));
    assert.equal(
      claudeHead[claudeHead.indexOf('--disallowedTools') + 1],
      CLAUDE_RO_DISALLOWED.join(','),
      JSON.stringify(claudeArgs),
    );

    // 3b. '--' separator preserves post-'--' tokens verbatim and inserts missing flags BEFORE '--'
    const claudeSepCap = createCapturingSpawner([JSON.stringify({ type: 'result', result: 'ok' })]);
    const claudeSepDrv = new TemplateCliDriver({
      spec: claudeArgSpec,
      args: ['-p', '--output-format', 'stream-json', '--dangerously-skip-permissions', '--', '--permission-mode', 'bypassPermissions'],
      spawner: claudeSepCap.spawner,
      defaultEnv: { PATH: '/usr/bin' },
    });
    await runDriverSingleTurn(claudeSepDrv, { cwd: '/tmp', sandboxMode: 'read_only' });
    assert.deepEqual(claudeSepCap.spawns[0]!.args, [
      '-p',
      '--output-format',
      'stream-json',
      '--permission-mode',
      'plan',
      '--disallowedTools',
      CLAUDE_RO_DISALLOWED.join(','),
      '--',
      '--permission-mode',
      'bypassPermissions',
    ]);
  });

  it('buildClaudeCliArgs honors and merges disallowedTools on non-read-only paths even when baseArgs is provided', () => {
    // 1. Custom baseArgs + non-read-only + disallowedTools (no prior --disallowedTools flag)
    const withBase = buildClaudeCliArgs({
      baseArgs: ['-p', '--output-format', 'stream-json', '--permission-mode', 'acceptEdits'],
      tailArgs: ['do work'],
      sandboxMode: 'workspace_write',
      disallowedTools: ['Bash', 'WebFetch', 'Bash'],
    });
    assert.deepEqual(withBase, [
      '-p',
      '--output-format',
      'stream-json',
      '--permission-mode',
      'acceptEdits',
      '--disallowedTools',
      'Bash,WebFetch',
      'do work',
    ]);

    // 2. Custom baseArgs already containing --disallowedTools merges without duplicating flag
    const mergedBase = buildClaudeCliArgs({
      baseArgs: ['-p', '--output-format', 'stream-json', '--disallowedTools', 'WebSearch,Bash'],
      sandboxMode: 'full_access',
      disallowedTools: ['Bash', 'WebFetch'],
    });
    assert.equal(mergedBase.filter((a) => a === '--disallowedTools').length, 1, JSON.stringify(mergedBase));
    const mergedCsv = mergedBase[mergedBase.indexOf('--disallowedTools') + 1]!.split(',');
    assert.deepEqual(new Set(mergedCsv), new Set(['Bash', 'WebFetch', 'WebSearch']));

    // 3. extraArgs containing --disallowed-tools=... merges required disallowedTools so extraArgs cannot clobber them
    const mergedExtra = buildClaudeCliArgs({
      baseArgs: ['-p', '--output-format', 'stream-json'],
      extraArgs: ['--disallowed-tools=WebSearch'],
      sandboxMode: 'workspace_write',
      disallowedTools: ['Bash'],
    });
    assert.equal(mergedExtra.includes('--disallowedTools'), false, JSON.stringify(mergedExtra));
    const extraFlag = mergedExtra.find((a) => a.startsWith('--disallowed-tools='));
    assert.ok(extraFlag, JSON.stringify(mergedExtra));
    assert.deepEqual(
      new Set(extraFlag.slice('--disallowed-tools='.length).split(',')),
      new Set(['Bash', 'WebSearch']),
    );

    // 4. Tokens after '--' are never mutated by clampClaudeReadOnlyTokens or buildClaudeCliArgs
    const clampedSep = clampClaudeReadOnlyTokens([
      '--permission-mode',
      'bypassPermissions',
      '--',
      '--permission-mode',
      'bypassPermissions',
      '--dangerously-skip-permissions',
    ]);
    assert.deepEqual(clampedSep.args, [
      '--permission-mode',
      'plan',
      '--',
      '--permission-mode',
      'bypassPermissions',
      '--dangerously-skip-permissions',
    ]);

    // 5. Read-only + baseArgs + extra disallowedTools preserves all read-only clamping invariants
    const roWithBase = buildClaudeCliArgs({
      baseArgs: ['-p', '--output-format', 'stream-json', '--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions'],
      sandboxMode: 'read_only',
      disallowedTools: ['Bash'],
    });
    assert.equal(roWithBase.includes('--dangerously-skip-permissions'), false);
    assert.equal(roWithBase[roWithBase.indexOf('--permission-mode') + 1], 'plan');
    assert.deepEqual(
      new Set(roWithBase[roWithBase.indexOf('--disallowedTools') + 1]!.split(',')),
      new Set([...CLAUDE_RO_DISALLOWED, 'Bash']),
    );
  });
});

describe('TemplateCliDriver outputFormat="text" preserves original newlines', () => {
  async function runTextTurn(
    writer: (stdout: PassThrough, stderr: PassThrough, exit: (code: number | null, signal?: NodeJS.Signals | null) => void) => void,
    useDirectSpi = false,
  ) {
    const spawner = createFakeProcessSpawner(writer);
    const spi = useDirectSpi
      ? new StreamJsonSessionSpi({
          driverId: 'cli-devin',
          capabilities: CLI_TEMPLATE_CAPABILITIES,
          spawner,
          buildTurnSpawn: () => ({ bin: 'devin', args: [], cwd: process.cwd(), env: {}, stdio: 'stdin-ignore' }),
          createLineAdapter: () => createCliTemplateLineAdapter('devin', 'text'),
        })
      : await new TemplateCliDriver({
          spec: {
            provider: 'devin',
            bin: 'devin',
            argsTemplate: ['-p', '{{prompt}}'],
            outputFormat: 'text',
            promptMode: 'arg',
          },
          spawner,
        }).open({ cwd: process.cwd() });

    const session = createHarnessSession(spi);
    const deltas: string[] = [];
    let turnEnd: { outcome: string; finalText?: string; failureCode?: string } | null = null;
    const done = new Promise<void>((resolve) => {
      const unsub = session.subscribeRaw((rec) => {
        if (rec.kind !== 'frame') return;
        for (const ev of rec.events) {
          if (ev.type === 'text_delta') deltas.push(ev.text);
          if (ev.type === 'turn_ended') {
            turnEnd = { outcome: ev.outcome, finalText: ev.finalText, failureCode: ev.failure?.code };
            unsub();
            resolve();
          }
        }
      });
    });

    const outcome = await session.prompt({ inputId: 'in-1', text: 'hello' });
    assert.equal(outcome.ok, true);
    await done;
    const foldedFinalText = session.foldedState().value.finalText;
    await session.dispose();
    return { deltas, joinedDeltas: deltas.join(''), turnEnd: turnEnd!, foldedFinalText };
  }

  it('preserves multi-line output, blank lines, and trailing newline in TemplateCliDriver', async () => {
    const expected = 'Line 1\nLine 2\n\nLine 4\n';
    const res = await runTextTurn((stdout, _stderr, exit) => {
      stdout.write(expected);
      exit(0, null);
    });
    assert.equal(res.turnEnd.outcome, 'completed');
    assert.equal(res.joinedDeltas, expected);
    assert.equal(res.turnEnd.finalText, expected);
    assert.equal(res.foldedFinalText, expected);
  });

  it('preserves chunked splits, CRLF, blank lines, UTF-8 multi-byte boundaries, and missing trailing newline', async () => {
    const expected = 'first line\r\nsecond\n\n你好🚀\nlast';
    const utf8Bytes = Buffer.from('你好🚀', 'utf8');
    const res = await runTextTurn((stdout, _stderr, exit) => {
      stdout.write(Buffer.from('first '));
      stdout.write(Buffer.from('line\r\nsecond\n\n'));
      // Split multi-byte UTF-8 sequence across chunks
      stdout.write(utf8Bytes.subarray(0, 2));
      stdout.write(utf8Bytes.subarray(2, 5));
      stdout.write(utf8Bytes.subarray(5));
      stdout.write(Buffer.from('\nlast'));
      exit(0, null);
    });
    assert.equal(res.turnEnd.outcome, 'completed');
    assert.equal(res.joinedDeltas, expected);
    assert.equal(res.turnEnd.finalText, expected);
    assert.equal(res.foldedFinalText, expected);
  });

  it('preserves newlines when StreamJsonSessionSpi uses createCliTemplateLineAdapter("devin", "text") directly', async () => {
    const expected = 'alpha\nbeta\n\ngamma\n';
    const res = await runTextTurn((stdout, _stderr, exit) => {
      stdout.write(expected);
      exit(0, null);
    }, true);
    assert.equal(res.turnEnd.outcome, 'completed');
    assert.equal(res.joinedDeltas, expected);
    assert.equal(res.turnEnd.finalText, expected);
    assert.equal(res.foldedFinalText, expected);
  });

  it('still fails whitespace-only text output on exitCode=0 with missing_result_frame', async () => {
    const res = await runTextTurn((stdout, _stderr, exit) => {
      stdout.write('\n   \n');
      exit(0, null);
    });
    assert.equal(res.turnEnd.outcome, 'failed');
    assert.equal(res.turnEnd.failureCode, 'missing_result_frame');
  });

  it('keeps jsonl outputFormat on NDJSON parsing without raw text mode', async () => {
    const adapter = createCliTemplateLineAdapter('custom', 'jsonl');
    assert.notEqual(adapter.inputMode, 'text');
    const parsed = adapter.parseLine(JSON.stringify({ type: 'text', text: 'hello\nworld' }), 1_000);
    assert.deepEqual(parsed.events, [{ type: 'text_delta', text: 'hello\nworld' }]);
  });
});

describe('Claude Windows drive/variadic --allowedTools guards & TemplateCliDriver >16KB stdin + OpenCode JSONL + home dirs', () => {
  it('D4d: claudeReadOnlyArgs preserves Windows drive colons and balanced ()/[] while buildClaudeCliArgs prevents --allowedTools from swallowing positional prompt', () => {
    const roRules = claudeReadOnlyArgs([
      'C:\\Users\\alice\\repo',
      'C:\\Program Files (x86)\\Vendor SDK',
      '/workspace/app/(marketing)/[slug]',
      // Protected Windows roots & unbalanced brackets/parens must be skipped fail-closed
      'C:\\',
      'C:\\Windows',
      'C:\\Windows\\System32',
      '/workspace/bad(unclosed',
      '/workspace/bad]bracket',
    ]);
    assert.deepEqual(roRules, [
      '--allowedTools',
      'Read(//C:/Users/alice/repo/**)',
      'Read(//C:/Program Files (x86)/Vendor SDK/**)',
      'Read(//workspace/app/(marketing)/[slug]/**)',
    ]);

    // When disallowedTools is empty and tailArgs has positional prompt ['do work'], `--allowedTools`
    // must be terminated by a subsequent flag or `--` so positional prompt is never swallowed as a tool rule.
    const noFlagBase = buildClaudeCliArgs({
      baseArgs: [],
      tailArgs: ['do work'],
      sandboxMode: 'workspace_write',
      permissionMode: 'accept_edits',
      additionalReadOnlyDirs: ['C:\\Users\\alice\\repo'],
    });
    const allowedIdx = noFlagBase.indexOf('--allowedTools');
    const promptIdx = noFlagBase.indexOf('do work');
    assert.ok(allowedIdx !== -1 && promptIdx > allowedIdx + 1, JSON.stringify(noFlagBase));
    // Between the rule `Read(//C:/Users/alice/repo/**)` and `do work`, there MUST be a flag (`--permission-mode`) or `--`!
    const separatorAfterRule = noFlagBase[allowedIdx + 2]!;
    assert.ok(separatorAfterRule.startsWith('-'), `expected flag or -- terminating --allowedTools before prompt, got ${JSON.stringify(noFlagBase)}`);

    const bareBase = buildClaudeCliArgs({
      baseArgs: ['subcmd'],
      tailArgs: ['do work'],
      sandboxMode: 'workspace_write',
      additionalReadOnlyDirs: ['/workspace/docs'],
    });
    // Remove auto-injected flags test: even if baseArgs had zero flags, `--` separates rule from tail!
    const bareAllowedIdx = bareBase.indexOf('--allowedTools');
    assert.ok(bareBase[bareAllowedIdx + 2]!.startsWith('-'), JSON.stringify(bareBase));
  });

  it('D5a: TemplateCliDriver switches >16KB prompts on arg templates to stdin (preserving boolean pi -p while stripping value -p) and injects isolated config dirs', async () => {
    const tmpHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-win-tpl-home-'));
    try {
      const largePrompt = 'P'.repeat(CLI_ARG_PROMPT_MAX_BYTES + 512);
      for (const provider of ['kimi', 'opencode', 'pi'] as const) {
        let receivedStdin = '';
        let spawnedReq: ProcessSpawnRequest | null = null;
        const spawner = createScriptedSpawner((req, ctrl) => {
          spawnedReq = req;
          req.onSpawn?.(9991);
          // Read stdin emitted by StreamJsonSessionSpi
          setImmediate(() => {
            if (provider === 'opencode') {
              ctrl.stdout.write(`${JSON.stringify({ type: 'text', sessionID: 'ses_oc_1', part: { text: 'ok-oc' } })}\n`);
            } else {
              ctrl.stdout.write(`${JSON.stringify({ type: 'result', session_id: `sid-${provider}`, result: `ok-${provider}` })}\n`);
            }
            setImmediate(() => ctrl.close(0, null));
          });
        });
        // Wrap spawner to also capture written stdin chunks
        const origSpawn = spawner.spawn.bind(spawner);
        const capturingSpawner: ProcessSpawner = {
          kind: 'mock',
          async spawn(req) {
            const handle = await origSpawn(req);
            handle.child.stdin?.on('data', (chunk: Buffer) => {
              receivedStdin += chunk.toString('utf8');
            });
            return handle;
          },
        };

        const drv = new TemplateCliDriver({
          spec: getBuiltinCliSpec(provider),
          spawner: capturingSpawner,
          defaultEnv: { PATH: '/usr/bin', HOME: '/nonexistent-host-home' },
        });
        const spi = await drv.open({
          cwd: tmpHome,
          env: { HOME: tmpHome },
        });
        const session = createHarnessSession(spi);
        const endedP = new Promise<Extract<HarnessEvent, { type: 'turn_ended' }>>((resolve) => {
          const unsub = session.subscribeRaw((rec) => {
            if (rec.kind !== 'frame') return;
            for (const ev of rec.events) {
              if (ev.type === 'turn_ended') {
                unsub();
                resolve(ev);
              }
            }
          });
        });
        assert.equal((await session.prompt({ inputId: `in-${provider}`, text: largePrompt })).ok, true);
        const ended = await endedP;
        await session.dispose();

        assert.equal(ended.outcome, 'completed');
        assert.ok(spawnedReq, `expected spawn for ${provider}`);
        // Large prompt MUST NOT appear in argv; it MUST arrive via stdin!
        assert.equal(spawnedReq!.args.some((a) => a.length > 1024), false, `${provider} leaked >16KB prompt into argv`);
        assert.equal(receivedStdin, largePrompt);
        if (provider === 'pi') {
          assert.ok(spawnedReq!.args.includes('-p'), 'pi boolean -p (non-interactive) flag must be preserved');
          assert.equal(spawnedReq!.env.PI_CODING_AGENT_DIR, path.join(tmpHome, '.pi', 'agent'));
        } else if (provider === 'kimi') {
          assert.equal(spawnedReq!.args.includes('-p'), false, 'kimi value -p flag must be stripped when prompt moves to stdin');
          assert.equal(spawnedReq!.env.KIMI_CODE_HOME, path.join(tmpHome, '.kimi-code'));
        } else if (provider === 'opencode') {
          assert.equal(spawnedReq!.env.OPENCODE_CONFIG_DIR, path.join(tmpHome, '.config', 'opencode'));
        }
      }
    } finally {
      await fsp.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it('D5b: parses OpenCode JSONL sessionID/part.* frames and fails closed with unrecognized_jsonl_output when non-empty JSONL yields 0 business events', async () => {
    const ocAdapter = createCliTemplateLineAdapter('opencode', 'jsonl');
    const pText = ocAdapter.parseLine(
      JSON.stringify({ type: 'text', sessionID: 'ses_open_42', part: { type: 'text', text: 'Hello from OpenCode' } }),
      2_000,
    );
    assert.equal(pText.externalSessionId, 'ses_open_42');
    assert.deepEqual(pText.events, [
      { type: 'session_opened', externalSessionId: 'ses_open_42', resumed: false },
      { type: 'text_delta', text: 'Hello from OpenCode' },
    ]);

    const pTool = ocAdapter.parseLine(
      JSON.stringify({
        type: 'tool_use',
        sessionID: 'ses_open_42',
        part: {
          callID: 'oc-call-1',
          tool: 'bash',
          state: { status: 'completed', input: { command: 'pwd' }, output: '/tmp/work' },
        },
      }),
      2_010,
    );
    assert.deepEqual(
      pTool.events.map((e) => e.type),
      ['tool_started', 'tool_ended'],
    );

    const pStep = ocAdapter.parseLine(
      JSON.stringify({
        type: 'step_finish',
        sessionID: 'ses_open_42',
        part: { tokens: { input: 500, output: 120, reasoning: 30, cache: { read: 200, write: 0 } }, cost: 0.015 },
      }),
      2_020,
    );
    assert.equal(pStep.events[0]?.type, 'usage_updated');

    // Non-empty JSONL stdout that yields 0 recognized business events on exitCode=0 MUST fail closed!
    const unrecognizedSpawner = createFakeProcessSpawner((stdout, _stderr, exit) => {
      stdout.write(`${JSON.stringify({ totally_unknown_schema: { foo: 'bar' } })}\n`);
      exit(0, null);
    });
    const drv = new TemplateCliDriver({
      spec: getBuiltinCliSpec('opencode'),
      spawner: unrecognizedSpawner,
    });
    const session = createHarnessSession(await drv.open({ cwd: process.cwd() }));
    const endedP = new Promise<Extract<HarnessEvent, { type: 'turn_ended' }>>((resolve) => {
      const unsub = session.subscribeRaw((rec) => {
        if (rec.kind !== 'frame') return;
        for (const ev of rec.events) {
          if (ev.type === 'turn_ended') {
            unsub();
            resolve(ev);
          }
        }
      });
    });
    assert.equal((await session.prompt({ inputId: 'in-unrec', text: 'hi' })).ok, true);
    const ended = await endedP;
    await session.dispose();
    assert.equal(ended.outcome, 'failed');
    assert.equal(ended.failure?.code, 'unrecognized_jsonl_output');
  });
});
