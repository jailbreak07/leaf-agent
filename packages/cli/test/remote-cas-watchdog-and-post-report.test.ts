import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import {
  LocalCasBlobStore,
  RuntimeDriverRegistry,
  type TurnEvent,
  type TurnProgressFrame,
  type TurnTelemetry,
} from '../../node/src/index.ts';
import { createDefaultRemoteCasTurnExecutor } from '../src/node-daemon.ts';
import { makeFakeDriver } from './helpers/stubs.ts';

function makeRegistry(handler: Parameters<typeof makeFakeDriver>[1]): RuntimeDriverRegistry {
  const reg = new RuntimeDriverRegistry();
  reg.register(makeFakeDriver('codex', handler));
  return reg;
}

function trace(...events: NonNullable<TurnProgressFrame['events']>) {
  return { type: 'delta' as const, text: '', timestamp: Date.now(), traceEvents: events };
}

function runReportTurn(
  t: TestContext,
  handler: Parameters<typeof makeRegistry>[0],
  signal = new AbortController().signal,
) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-rcas-reap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const inputManifestSha256 = cas.putSync(JSON.stringify({ prompt: 'report to parent' })).sha256;
  const execute = createDefaultRemoteCasTurnExecutor({
    nodeId: 'peer-reap',
    dataDir: path.join(dir, 'data'),
    capabilitiesConfigPath: false,
    runtimeDrivers: makeRegistry(handler),
    env: {
      HOME: dir,
      PATH: dir,
      LEAF_TURN_POST_END_REAP_MS: '50',
      LEAF_TURN_POST_REPORT_IDLE_REAP_MS: '120',
      LEAF_TURN_IDLE_TIMEOUT_MS: '60000',
    },
  });
  return execute(
    {
      type: 'turn.assign', turnId: 'turn-post', leaseEpoch: 1, agentType: 'codex', ts: Date.now(),
      timeoutMs: 60_000, sandboxMode: 'full_access', inputManifestSha256, actionScope: 'test',
    },
    { actorId: 'worker-reap', sessionId: 'node:turn-post' },
    signal,
    cas,
  );
}

describe('Remote-CAS turn executor watchdog, post-report quiet reap & live context telemetry', () => {
  it('aborts a silent post-first-frame hung remote driver via TurnWatchdog and forwards live step telemetry', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-rcas-wd-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    const inputManifestSha256 = cas.putSync(JSON.stringify({ prompt: 'inspect repo' })).sha256;

    const progressTelemetry: TurnTelemetry[] = [];
    const registry = makeRegistry(async function* (_req, signal) {
      yield {
        type: 'delta',
        text: 'working...',
        telemetry: {
          usage: { inputTokens: 0, outputTokens: 0, contextTokens: 52_000 },
          contextWindowTokens: 200_000,
        },
      } as TurnEvent & { telemetry?: TurnTelemetry };
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      yield { type: 'error', code: 'CANCELLED', message: String(signal.reason ?? 'aborted') };
    });

    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'peer-wd',
      dataDir: path.join(dir, 'data'),
      capabilitiesConfigPath: false,
      runtimeDrivers: registry,
      env: {
        HOME: dir,
        PATH: dir,
        LEAF_TURN_IDLE_TIMEOUT_MS: '150',
        LEAF_TURN_SETUP_TIMEOUT_MS: '5000',
      },
    });

    const started = Date.now();
    const res = await execute(
      {
        type: 'turn.assign',
        turnId: 'turn-wd-silent',
        leaseEpoch: 1,
        agentType: 'codex',
        ts: started,
        timeoutMs: 60_000,
        sandboxMode: 'full_access',
        inputManifestSha256,
        actionScope: 'test',
      },
      { actorId: 'worker-wd', sessionId: 'node:turn-wd-silent' },
      new AbortController().signal,
      cas,
      {
        onProgress: (_status, _summary, _events, telemetry) => {
          if (telemetry) progressTelemetry.push(telemetry);
        },
      },
    );
    const elapsed = Date.now() - started;

    assert.equal(res.outcome, 'error');
    assert.ok(elapsed < 5_000, `watchdog must abort silent remote turn quickly, took ${elapsed}ms`);
    assert.match(String(res.error ?? ''), /turn_timeout:no_output|idle_no_output_timeout|watchdog|timed out/i);
    assert.ok(
      progressTelemetry.some((tel) => tel.usage?.contextTokens === 52_000 && tel.contextWindowTokens === 200_000),
      'live mid-turn context telemetry must be forwarded via onProgress',
    );
  });

  it('does not reap searches, failed posts or help text, and preserves an external abort', async (t) => {
    const controller = new AbortController();
    let abortReason: unknown;
    const result = await runReportTurn(t, async function* (_req, signal) {
      yield trace(
        { kind: 'tool_end', toolName: 'bash', detail: "git grep -F 'ctx post --to parent --end' docs", exitCode: 0, ts: Date.now() },
        { kind: 'tool_end', toolName: 'Grep', detail: 'ctx post --to parent --end', exitCode: 0, ts: Date.now() },
        { kind: 'tool_start', toolName: 'Grep', callId: 'search', detail: 'ctx post --to parent --end', ts: Date.now() },
        { kind: 'tool_end', callId: 'search', exitCode: 0, ts: Date.now() },
        { kind: 'tool_end', toolName: 'bash', detail: 'ctx post --to parent --end', exitCode: 1, ts: Date.now() },
        { kind: 'tool_end', toolName: 'bash', detail: 'ctx post --to parent --end', ts: Date.now() },
        { kind: 'tool_end', toolName: 'bash', detail: 'ctx post --to parent --end --help', exitCode: 0, ts: Date.now() },
        { kind: 'tool_end', toolName: 'bash', detail: 'ctx post --to parent --when +1h -m later', exitCode: 0, ts: Date.now() },
      );
      t.mock.timers.tick(200);
      controller.abort('test_abort');
      abortReason = signal.reason;
      yield { type: 'error', code: 'CANCELLED', message: String(abortReason), timestamp: Date.now() };
    }, controller.signal);
    assert.equal(abortReason, 'test_abort');
    assert.equal(result.outcome, 'cancelled');
  });

  it('keeps a driver timeout reported before the post-end timer fires during shutdown', async (t) => {
    const result = await runReportTurn(t, async function* () {
      yield trace({ kind: 'tool_end', toolName: 'bash', detail: 'ctx post --to parent --end -m done', exitCode: 0, ts: Date.now() });
      yield { type: 'error', code: 'VERIFY_TIMEOUT', message: 'driver timed out', timestamp: Date.now() };
      t.mock.timers.tick(100);
    });
    assert.equal(result.outcome, 'error');
    assert.match(result.error ?? '', /driver timed out/);
  });

  for (const [name, detail, reason, delay] of [
    ['terminal post', 'ctx post --to parent --end -m done', 'remote_post_end_reap', 50],
    ['terminal heredoc', "ctx post --to parent --read now --end --file - <<'EOF'\n| a | b |\nx && y; z\nEOF", 'remote_post_end_reap', 50],
    ['ordinary report', 'ctx post --to parent -m "recheck --end behavior"', 'remote_post_report_idle_reap', 120],
    ['ordinary heredoc', 'ctx post --to parent --file - <<-"REPORT"\r\n--end | a && b; c\r\nREPORT', 'remote_post_report_idle_reap', 120],
    ['issue reply', "ctx issue say topic --to parent --file - <<EOF\na && b; c\nEOF", 'remote_post_report_idle_reap', 120],
  ] as const) {
    it(`settles a hung driver cleanly after a successful ${name}`, async (t) => {
      let abortReason: unknown;
      const result = await runReportTurn(t, async function* (_req, signal) {
        yield trace(
          { kind: 'tool_start', toolName: 'bash', callId: 'post', detail, ts: Date.now() },
          { kind: 'tool_end', toolName: 'bash', callId: 'post', exitCode: 0, ts: Date.now() },
        );
        t.mock.timers.tick(delay - 1);
        assert.equal(signal.aborted, false);
        t.mock.timers.tick(1);
        abortReason = signal.reason;
        // A cancelled CLI probe reports VERIFY_TIMEOUT even on intentional idle cleanup.
        yield { type: 'error', code: 'VERIFY_TIMEOUT', message: 'cancelled', timestamp: Date.now() };
      });
      assert.equal(abortReason, reason);
      assert.equal(result.outcome, 'ok', result.error);
    });
  }

  for (const [flags, reason, delay] of [
    ['--end', 'remote_post_end_reap', 50],
    ['', 'remote_post_report_idle_reap', 120],
  ] as const) {
    it(`defers ${reason} while tools run and restarts the quiet window on stream activity`, async (t) => {
      let abortReason: unknown;
      const result = await runReportTurn(t, async function* (_req, signal) {
        yield trace({
          kind: 'tool_end', toolName: 'command_execution', callId: 'post',
          detail: `ctx post --to parent ${flags} -m done`, exitCode: 0, ts: Date.now(),
        });
        t.mock.timers.tick(delay - 1);
        yield trace({ kind: 'tool_start', toolName: 'bash', callId: 'build', detail: 'npm run build', ts: Date.now() });
        t.mock.timers.tick(2 * delay);
        assert.equal(signal.aborted, false, 'build is still active');
        yield trace({ kind: 'tool_end', toolName: 'bash', callId: 'build', exitCode: 0, ts: Date.now() });
        t.mock.timers.tick(delay - 1);
        yield { type: 'delta', text: 'build finished', timestamp: Date.now() };
        t.mock.timers.tick(delay - 1);
        assert.equal(signal.aborted, false, 'new stream output resets the idle window');
        t.mock.timers.tick(1);
        abortReason = signal.reason;
        yield { type: 'error', code: 'CANCELLED', message: String(abortReason), timestamp: Date.now() };
      });
      assert.equal(abortReason, reason);
      assert.equal(result.outcome, 'ok', result.error);
    });
  }
});
