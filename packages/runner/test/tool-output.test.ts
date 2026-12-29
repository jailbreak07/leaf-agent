import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createTurnStepCollector,
  formatAgyToolInputDetail,
  formatAgyToolOutputDetail,
  forwardDelegateEventToLive,
  summarizeAgyToolInput,
} from '../src/harness-turn-helpers.ts';
import { capToolOutput } from '../src/pi-core/calls.ts';

const limit = 16 * 1024;

function capped(text: string, bytes = limit) {
  const result = capToolOutput(text, 'tool42', bytes);
  assert.equal(result.originalBytes, Buffer.byteLength(text));
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.text) <= bytes, `exceeded ${bytes} bytes`);
  assert.ok(!result.text.includes('\uFFFD'));
  return result.text;
}

describe('inline tool output', () => {
  it('preserves the original representation when uncapped or at the exact byte limit', () => {
    const text = '  [ { "id": "中文" } ]\n';
    const originalBytes = Buffer.byteLength(text);
    for (const bytes of [undefined, originalBytes]) {
      assert.deepEqual(capToolOutput(text, 'tool42', bytes), { text, originalBytes, truncated: false });
    }
  });

  it('keeps 100/100 complete ID fields per 16 KiB batch, including the last row and both payload edges', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: `tool${1000000 + i}`,
      output: 'HEAD' + '界📦'.repeat(400) + 'TAIL',
    }));
    const raw = JSON.stringify(rows);
    const text = capped(raw);
    const { preview, items, notice, originalBytes } = JSON.parse(text);
    assert.equal(items, rows.length);
    assert.equal(originalBytes, Buffer.byteLength(raw));
    assert.match(notice, /output truncated to 16384 bytes; full output in tool42/);
    assert.deepEqual(preview.map((row: { id: string }) => row.id), rows.map(row => row.id));
    for (const row of preview) assert.match(row.output, /^HEAD.*….*TAIL$/u);
  });

  it('surfaces late status and error fields ahead of bulk data in a nested object', () => {
    const raw = JSON.stringify({
      log: 'x'.repeat(30000),
      results: Array.from({ length: 50 }, (_, i) => ({
        output: '\n"\\'.repeat(500),
        taskId: i,
        status: i === 24 ? 'failed' : 'ok',
        ...(i === 24 ? { error: { message: 'ENOSPC', code: 28 }, exitCode: 1 } : {}),
      })),
      request_id: 'abc',
      total: 50,
      ok: false,
    });
    const { preview } = JSON.parse(capped(raw));
    assert.equal(preview.request_id, 'abc');
    assert.equal(preview.total, 50);
    assert.equal(preview.ok, false);
    assert.equal(preview.results[49].taskId, 49);
    const failure = preview.results[24];
    assert.equal(failure.exitCode, 1);
    assert.equal(failure.status, 'failed');
    assert.deepEqual(failure.error, { code: 28, message: 'ENOSPC' });
  });

  it('aggregates a dense list into IDs and indexed failure samples', () => {
    const rows = Array.from({ length: 1200 }, (_, i) => ({
      id: `r${i}`, status: i === 555 ? 'failed' : 'ok', ...(i === 555 ? { error: 'EIO' } : {}),
    }));
    const { preview } = JSON.parse(capped(JSON.stringify(rows)));
    assert.equal(preview.items, rows.length);
    assert.deepEqual(preview.ids, rows.map(row => row.id));
    assert.deepEqual(preview.failureIndexes, [555]);
    assert.equal(preview[555].error, 'EIO');
  });

  it('does not round large integer IDs or confuse specially named keys with object methods', () => {
    const raw = `{"__proto__":{"status":"ok"},"id":9007199254740993,"log":"${'x'.repeat(limit)}"}`;
    const { preview } = JSON.parse(capped(raw));
    assert.equal(preview.id, '9007199254740993');
    assert.ok(Object.hasOwn(preview, '__proto__'));
  });

  it('keeps log edges, line count and the existing trace notice for text and malformed or mixed JSON', () => {
    for (const start of ['log', '{"id":', '[invalid,', '{"ok":true}\n[stderr]']) {
      const raw = start + '\n' + '中文📦\n'.repeat(500) + 'exit 1';
      const text = capped(raw, 256);
      assert.ok(text.startsWith(start));
      assert.ok(text.endsWith('exit 1'));
      assert.match(text, /\[output truncated to 256 bytes; full output in tool42\]/);
      assert.ok(text.includes(`${raw.split('\n').length} lines total`));
    }
  });

  it('bounds small budgets including notices, JSON escapes, multibyte edges and deep input', () => {
    const raw = JSON.stringify({ id: '测试', log: '📦\u0001\n"\\'.repeat(100) });
    for (let bytes = 0; bytes <= 256; bytes++) {
      capped('📦中文'.repeat(100), bytes);
      const text = capped(raw, bytes);
      if (bytes >= 2) JSON.parse(text);
    }
    const deep = '['.repeat(20000) + '0' + ']'.repeat(20000);
    JSON.parse(capped(deep));
  });
});

describe('Batch 3 runner tool detail & 16KB output end-to-end passthrough', () => {
  it('preserves full multiline command arguments and edit diffs up to 8KB without collapsing to 160 chars', () => {
    const multilineCmd = [
      'set -euo pipefail',
      'echo "line 1"',
      'echo "line 2"',
      'echo "line 3: ' + 'a'.repeat(400) + '"',
    ].join('\n');

    const detail = formatAgyToolInputDetail('run_command', {
      raw: { CommandLine: multilineCmd },
      command: multilineCmd,
      summary: 'set -euo pipefail echo "line 1"…',
    });

    assert.equal(detail, multilineCmd);
    assert.ok(detail!.includes('\n'), 'multiline command newlines must be preserved');
    assert.ok(detail!.length > 400, 'command must not be truncated to 160 chars');

    const editDetail = formatAgyToolInputDetail('edit_file', {
      raw: { Path: '/repo/a.ts', Target: 'old\nline', Replacement: 'new\nline' },
      filePath: '/repo/a.ts',
      oldString: 'old\nline',
      newString: 'new\nline',
      summary: '/repo/a.ts',
    });
    assert.ok(editDetail?.includes('/repo/a.ts'));
    assert.ok(editDetail?.includes('-old\n-line'));
    assert.ok(editDetail?.includes('+new\n+line'));
  });

  it('preserves full tool stdout and stderr up to 16KB without 320-char truncation', () => {
    const bigStdout = `header\n${'x'.repeat(10_000)}\ntail-marker`;
    const output = formatAgyToolOutputDetail({
      raw: { stdout: bigStdout, stderr: 'warn line' },
      isError: false,
      stdout: bigStdout,
      stderr: 'warn line',
      summary: 'header xxxxx…',
    });

    assert.ok(output);
    assert.ok(output.length > 10_000, '10KB output must not be truncated to 320 chars');
    assert.ok(output.includes('tail-marker'));
    assert.ok(output.includes('[stderr]\nwarn line'));

    const errOnly = formatAgyToolOutputDetail({
      raw: { stdout: '', stderr: 'fatal: permission denied\nline 2' },
      isError: true,
      stdout: '',
      stderr: 'fatal: permission denied\nline 2',
    });
    assert.equal(errOnly, 'fatal: permission denied\nline 2');
  });

  it('forwards full tool detail and output through forwardDelegateEventToLive and bounds persisted steps budget', () => {
    const emitted: Array<{ kind: string; text?: string }> = [];
    const collector = createTurnStepCollector();
    const bigCmd = `cat <<'EOF'\n${'cmd-line\n'.repeat(60)}EOF`;
    const bigOut = `out-start\n${'y'.repeat(9_000)}\nout-end`;

    forwardDelegateEventToLive(
      {
        type: 'tool_started',
        callId: 'c1',
        toolName: 'run_command',
        input: { raw: { CommandLine: bigCmd }, command: bigCmd, summary: 'short summary' },
      },
      {
        emitDelta: () => {},
        emit: (ev) => emitted.push({ kind: ev.kind, text: ev.text }),
      },
      collector,
    );
    forwardDelegateEventToLive(
      {
        type: 'tool_ended',
        callId: 'c1',
        toolName: 'run_command',
        output: { raw: { stdout: bigOut }, isError: false, stdout: bigOut, summary: 'short out' },
      },
      {
        emitDelta: () => {},
        emit: (ev) => emitted.push({ kind: ev.kind, text: ev.text }),
      },
      collector,
    );

    assert.equal(emitted.length, 2);
    assert.equal(emitted[0]!.text, bigCmd);
    assert.equal(emitted[1]!.text, bigOut);
    const steps = collector.getSteps();
    assert.equal(steps.length, 1);
    assert.equal(steps[0]!.detail, bigCmd);
    assert.equal(steps[0]!.output, bigOut);

    const marathon = createTurnStepCollector();
    for (let i = 0; i < 128; i += 1) {
      marathon.onToolStart('bash', `cmd-${i}`, `call-${i}`, i);
      marathon.onToolEnd('bash', 'z'.repeat(15_000), false, `call-${i}`, i + 1);
    }
    const marathonSteps = marathon.getSteps();
    assert.equal(marathonSteps.length, 128);
    assert.ok((marathonSteps[0]!.output?.length ?? 0) >= 14_000, 'early steps retain full 15KB output');
    assert.equal(marathonSteps[127]!.detail, 'cmd-127');
    assert.match(marathonSteps[127]!.output!, /truncated/);
    assert.ok(marathonSteps[127]!.output!.length <= 512, 'post-budget steps cap gracefully');
  });

  it('keeps late thinking, matching tool results and standalone errors in long turns', () => {
    const collector = createTurnStepCollector();
    collector.onToolStart('bash', 'npm test', 'test', 0);
    for (let i = 1; i <= 64; i += 1) {
      collector.onToolStart('read_file', 'feature.ts', `read-${i}`, i);
      collector.onToolEnd('read_file', 'ok', false, `read-${i}`, i);
    }
    collector.onThinking('Checking results', 66);
    collector.onToolEnd('bash', 'passed', false, 'test', 67);
    collector.onToolEnd('bash', 'failed', true, 'standalone', 68);
    const steps = collector.getSteps();
    assert.equal(steps.length, 67);
    assert.equal(steps[0]!.output, 'passed');
    assert.equal(steps[0]!.endTs, 67);
    assert.equal(steps[65]!.text, 'Checking results');
    assert.equal(steps[66]!.callId, 'standalone');
    assert.equal(steps[66]!.status, 'error');
  });

  it('detects Windows PowerShell $utf8NoBom ctx post --to user before 160-char, 512B and 8KB truncation', () => {
    const makePsPost = (padChars: number, tail = 'ctx post --to user --file "$PWD\\body.txt"') =>
      [
        '$utf8NoBom = New-Object System.Text.UTF8Encoding($false)',
        "$msg = @'",
        '阶段验收进展同步：' + 'a'.repeat(padChars),
        "'@",
        '[System.IO.File]::WriteAllText("$PWD\\body.txt", $msg, $utf8NoBom)',
        tail,
        'Remove-Item "$PWD\\body.txt" -Force',
      ].join('\n');

    const cmdMedium = makePsPost(600);
    const cmdHuge = makePsPost(10_000);
    const driverTruncatedSummary = cmdMedium.replace(/\s+/g, ' ').slice(0, 160);
    assert.ok(!driverTruncatedSummary.includes('ctx post'));

    // 1. summarizeAgyToolInput must identify ctx post --to user BEFORE 160-char clip
    assert.equal(summarizeAgyToolInput('run_command', { CommandLine: cmdMedium }), 'ctx post --to user');
    assert.equal(summarizeAgyToolInput('bash', { command: cmdHuge }), 'ctx post --to user');
    // Negative control: ctx post --to parent must NOT be misclassified as --to user
    const parentSummary = summarizeAgyToolInput('run_command', { CommandLine: makePsPost(600, 'ctx post --to parent --file "$PWD\\body.txt"') });
    assert.notEqual(parentSummary, 'ctx post --to user');

    // 2. formatAgyToolInputDetail must preserve ctx post --to user even when >8KB
    const hugeDetail = formatAgyToolInputDetail('run_command', {
      raw: { CommandLine: cmdHuge },
      command: cmdHuge,
      summary: driverTruncatedSummary,
    });
    assert.match(hugeDetail ?? '', /\bctx\s+post\b.*--to\s+user\b/);

    // 3. forwardDelegateEventToLive overrides driver-truncated 160-char summary and preserves marker over 256KB step budget
    const emitted: Array<{ kind: string; text?: string; meta?: Record<string, unknown> }> = [];
    const collector = createTurnStepCollector();
    for (let i = 0; i < 24; i += 1) {
      collector.onToolStart('bash', `cmd-${i}`, `pre-${i}`, i);
      collector.onToolEnd('bash', 'z'.repeat(15_000), false, `pre-${i}`, i + 1);
    }
    forwardDelegateEventToLive(
      {
        type: 'tool_started',
        callId: 'c-win-post',
        toolName: 'run_command',
        input: { raw: { CommandLine: cmdMedium }, command: cmdMedium, summary: driverTruncatedSummary },
      },
      {
        emitDelta: () => {},
        emit: (ev) => emitted.push({ kind: ev.kind, text: ev.text, meta: ev.meta }),
      },
      collector,
    );
    assert.equal(emitted[0]?.meta?.summary, 'ctx post --to user');
    const persisted = collector.getSteps().at(-1)!;
    assert.equal(persisted.summary, 'ctx post --to user');
    assert.match(persisted.detail ?? '', /\bctx\s+post\b.*--to\s+user\b/);
  });
});
