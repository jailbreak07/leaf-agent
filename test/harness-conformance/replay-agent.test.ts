import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPLAY_AGENT = path.join(TEST_DIR, 'replay-agent.mjs');
const GOLDEN_DIR = path.join(TEST_DIR, 'golden');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirQuiet(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

interface SpawnedProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdoutLines: string[];
  stderrText: string;
  rawStdoutChunks: Buffer[];
}

function runReplayOnce(
  args: string[],
  stdinLines: string[],
  cwd?: string,
): Promise<SpawnedProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [REPLAY_AGENT, ...args], {
      cwd: cwd ?? TEST_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rawStdoutChunks: Buffer[] = [];
    const decoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    const stdoutLines: string[] = [];
    let stderrText = '';

    child.stdout.on('data', (chunk: Buffer) => {
      rawStdoutChunks.push(Buffer.from(chunk));
      stdoutBuf += decoder.write(chunk);
      let idx = stdoutBuf.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).replace(/\r$/, '');
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line.trim() !== '') stdoutLines.push(line);
        idx = stdoutBuf.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
    });

    child.once('error', reject);
    child.once('close', (exitCode, signal) => {
      const tail = (stdoutBuf + decoder.end()).replace(/\r$/, '');
      if (tail.trim() !== '') stdoutLines.push(tail);
      resolve({ exitCode, signal, stdoutLines, stderrText, rawStdoutChunks });
    });

    for (const line of stdinLines) {
      child.stdin.write(`${line}\n`, 'utf8');
    }
    child.stdin.end();
  });
}

class InteractiveAgentClient {
  readonly child;
  readonly received: unknown[] = [];
  stderrText = '';
  private readonly lineQueue: string[] = [];
  private readonly lineWaiters: Array<(line: string | null) => void> = [];
  private closed = false;
  readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(args: string[], cwd?: string) {
    this.child = spawn(process.execPath, [REPLAY_AGENT, ...args], {
      cwd: cwd ?? TEST_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const decoder = new StringDecoder('utf8');
    let remainder = '';

    const enqueueLine = (line: string) => {
      if (this.lineWaiters.length > 0) {
        const waiter = this.lineWaiters.shift()!;
        waiter(line);
      } else {
        this.lineQueue.push(line);
      }
    };

    this.child.stdout.on('data', (chunk: Buffer) => {
      remainder += decoder.write(chunk);
      let idx = remainder.indexOf('\n');
      while (idx !== -1) {
        const line = remainder.slice(0, idx).replace(/\r$/, '');
        remainder = remainder.slice(idx + 1);
        if (line.trim() !== '') enqueueLine(line);
        idx = remainder.indexOf('\n');
      }
    });

    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrText += chunk.toString('utf8');
    });

    this.exitPromise = new Promise((resolve, reject) => {
      this.child.once('error', reject);
      this.child.once('close', (code, signal) => {
        const tail = (remainder + decoder.end()).replace(/\r$/, '');
        if (tail.trim() !== '') enqueueLine(tail);
        this.closed = true;
        while (this.lineWaiters.length > 0) {
          this.lineWaiters.shift()!(null);
        }
        resolve({ code, signal });
      });
    });
  }

  sendJson(obj: unknown): void {
    this.child.stdin.write(`${JSON.stringify(obj)}\n`, 'utf8');
  }

  async nextJson(timeoutMs = 5_000): Promise<Record<string, unknown>> {
    const line = await this.nextRawLine(timeoutMs);
    assert.notEqual(line, null, `Expected JSON line from replay-agent, got EOF (stderr=${this.stderrText})`);
    const parsed = JSON.parse(line!) as Record<string, unknown>;
    this.received.push(parsed);
    return parsed;
  }

  private nextRawLine(timeoutMs: number): Promise<string | null> {
    if (this.lineQueue.length > 0) {
      return Promise.resolve(this.lineQueue.shift()!);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.lineWaiters.indexOf(onLine);
        if (idx !== -1) this.lineWaiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for stdout line after ${timeoutMs}ms (stderr=${this.stderrText})`));
      }, timeoutMs);
      const onLine = (line: string | null) => {
        clearTimeout(timer);
        resolve(line);
      };
      this.lineWaiters.push(onLine);
    });
  }
}

describe('replay-agent.mjs — stream-json mode', () => {
  it('replays stream-json-basic-and-tools.jsonl with step_update, tool_use/tool_result, warm-cache tokens, and CJK UTF-8', async () => {
    const tmpWs = makeTempDir('leaf-replay-ws-');
    try {
      const tracePath = path.join(GOLDEN_DIR, 'stream-json-basic-and-tools.jsonl');
      const res = await runReplayOnce(
        ['--mode', 'stream-json', '--trace', tracePath, '--workspace', tmpWs],
        [JSON.stringify({ event: 'user', message: { role: 'user', content: 'Check workspace status' } })],
        tmpWs,
      );

      assert.equal(res.exitCode, 0, `stderr=${res.stderrText}`);
      const frames = res.stdoutLines.map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(frames.length, 10);

      // Verify init frame
      assert.equal(frames[0].event, 'init');
      assert.equal(frames[0].session_id, 'sess-golden-stream-001');

      // Verify workspace expansion in step_update tool parameters
      const stepToolStart = frames[2].step_update as Record<string, unknown>;
      const toolInfo = stepToolStart.tool_info as Record<string, unknown>;
      const toolParams = toolInfo.parameters as Record<string, unknown>;
      assert.equal(toolParams.path, `${path.resolve(tmpWs)}/README.md`);

      // Verify direct tool_use & tool_result pair
      assert.equal(frames[4].type, 'tool_use');
      assert.equal(frames[4].id, 'call-direct-002');
      assert.equal(frames[5].type, 'tool_result');
      assert.equal(frames[5].tool_use_id, 'call-direct-002');

      // Verify CJK multi-byte text deltas reconstructed cleanly (zero U+FFFD)
      const delta1 = (frames[6].step_update as Record<string, unknown>).text_delta as string;
      const delta2 = (frames[7].step_update as Record<string, unknown>).text_delta as string;
      const combined = `${delta1}${delta2}`;
      assert.equal(combined, '检查完成：工作区核心模块状态正常 🚀，多字节中文与表情切分回放验证通过。');
      assert.equal(combined.includes('\uFFFD'), false);

      // Verify warm-cache usage (cache_read_tokens + input_tokens) in step_update & final result
      const resultObj = frames[9].result as Record<string, unknown>;
      const usage = resultObj.usage as Record<string, number>;
      assert.equal(usage.input_tokens, 180);
      assert.equal(usage.output_tokens, 64);
      assert.equal(usage.cache_read_tokens, 4096);
      assert.equal(usage.cache_write_tokens, 128);
      assert.equal(resultObj.response, combined);
    } finally {
      rmDirQuiet(tmpWs);
    }
  });

  it('simulates CJK multi-byte UTF-8 tear safely with --chunk-split-bytes 2', async () => {
    const tracePath = path.join(GOLDEN_DIR, 'stream-json-basic-and-tools.jsonl');
    const res = await runReplayOnce(
      ['--mode', 'stream-json', '--trace', tracePath, '--chunk-split-bytes', '2', '--chunk-delay-ms', '1'],
      [JSON.stringify({ event: 'user', message: { role: 'user', content: 'CJK split test' } })],
    );

    assert.equal(res.exitCode, 0, `stderr=${res.stderrText}`);
    // Confirm pipe actually delivered tiny fragmented byte chunks (proving multi-byte tearing occurred)
    const smallChunks = res.rawStdoutChunks.filter((b) => b.length <= 2);
    assert.ok(smallChunks.length >= 20, `Expected >=20 fragmented <=2B chunks, got ${smallChunks.length}`);

    // Confirm naive chunk.toString('utf8') WOULD have corrupted split multi-byte UTF-8 sequences
    const naiveDecoded = res.rawStdoutChunks.map((b) => b.toString('utf8')).join('');
    assert.ok(
      naiveDecoded.includes('\uFFFD'),
      'Expected naive per-chunk UTF-8 decode to exhibit U+FFFD tear on 2-byte split CJK stream',
    );

    // Confirm StringDecoder-reconstructed JSON lines have ZERO corruption
    const fullClean = res.stdoutLines.join('\n');
    assert.equal(fullClean.includes('\uFFFD'), false);
    const frames = res.stdoutLines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const finalResult = frames.at(-1)?.result as Record<string, unknown>;
    assert.equal(
      finalResult.response,
      '检查完成：工作区核心模块状态正常 🚀，多字节中文与表情切分回放验证通过。',
    );
  });

  it('replays stream-json-resume-and-cancel.jsonl across two processes with mid-turn SIGTERM clean exit', async () => {
    const tmpDir = makeTempDir('leaf-replay-resume-');
    const statusFile = path.join(tmpDir, 'status.json');
    const tracePath = path.join(GOLDEN_DIR, 'stream-json-resume-and-cancel.jsonl');

    try {
      // Turn 1: establish session
      const turn1 = await runReplayOnce(
        ['--mode', 'stream-json', '--trace', tracePath, '--status-file', statusFile],
        [JSON.stringify({ event: 'user', message: { role: 'user', content: 'Start session' } })],
      );
      assert.equal(turn1.exitCode, 0, `turn1 stderr=${turn1.stderrText}`);
      const turn1Frames = turn1.stdoutLines.map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal((turn1Frames.at(-1)?.result as Record<string, unknown>).session_id, 'sess-golden-resume-001');

      const statusAfterTurn1 = JSON.parse(fs.readFileSync(statusFile, 'utf8')) as Record<string, unknown>;
      assert.equal(statusAfterTurn1.failure, null);
      assert.equal(statusAfterTurn1.cursor, 5);

      // Turn 2: resume from atomic status cursor, then send SIGTERM mid-turn
      const client = new InteractiveAgentClient([
        '--mode',
        'stream-json',
        '--trace',
        tracePath,
        '--status-file',
        statusFile,
      ]);

      client.sendJson({ event: 'user', message: { role: 'user', content: 'Run long task' } });
      const init2 = await client.nextJson();
      assert.equal(init2.event, 'init');
      assert.equal(init2.resumed, true);
      assert.equal(init2.session_id, 'sess-golden-resume-001');

      const partial = await client.nextJson();
      assert.equal((partial.step_update as Record<string, unknown>).step_type, 'agent_response');

      const toolRunning = await client.nextJson();
      assert.equal((toolRunning.step_update as Record<string, unknown>).state, 'RUNNING');

      // Deliver SIGTERM mid-turn
      client.child.kill('SIGTERM');

      const cancelled = await client.nextJson();
      const cancelResult = cancelled.result as Record<string, unknown>;
      assert.equal(cancelResult.stop_reason, 'cancelled');
      assert.equal(cancelResult.cancelled, true);

      const exit = await client.exitPromise;
      assert.equal(exit.code, 0);
      assert.match(client.stderrText, /Received SIGTERM; cancelling active turn cleanly/);

      const finalStatus = JSON.parse(fs.readFileSync(statusFile, 'utf8')) as Record<string, unknown>;
      assert.equal(finalStatus.cursor, finalStatus.totalSteps);
      assert.equal(finalStatus.exitStatus, 'cancelled');
      assert.equal(finalStatus.failure, null);
    } finally {
      rmDirQuiet(tmpDir);
    }
  });

  it('replays all 3 error scenarios in stream-json-errors.jsonl (429, 403, session-not-found)', async () => {
    const tracePath = path.join(GOLDEN_DIR, 'stream-json-errors.jsonl');
    const promptLine = JSON.stringify({ event: 'user', message: { role: 'user', content: 'Trigger error' } });

    const r429 = await runReplayOnce(
      ['--mode', 'stream-json', '--trace', tracePath, '--scenario', 'rate_limit_429'],
      [promptLine],
    );
    assert.equal(r429.exitCode, 1);
    assert.match(r429.stderrText, /HTTP 429/);
    const err429 = JSON.parse(r429.stdoutLines[0]) as Record<string, unknown>;
    assert.equal(err429.status, 429);
    assert.equal(err429.code, 'RATE_LIMIT_EXCEEDED');

    const r403 = await runReplayOnce(
      ['--mode', 'stream-json', '--trace', tracePath, '--scenario', 'auth_403'],
      [promptLine],
    );
    assert.equal(r403.exitCode, 1);
    assert.match(r403.stderrText, /HTTP 403/);
    const err403 = JSON.parse(r403.stdoutLines[0]) as Record<string, unknown>;
    assert.equal(err403.status, 403);
    assert.equal(err403.code, 'PERMISSION_DENIED');

    const r404 = await runReplayOnce(
      ['--mode', 'stream-json', '--trace', tracePath, '--scenario', 'session_not_found'],
      [promptLine],
    );
    assert.equal(r404.exitCode, 1);
    assert.match(r404.stderrText, /not found/i);
    const err404 = JSON.parse(r404.stdoutLines[0]) as Record<string, unknown>;
    assert.equal(err404.status, 404);
    assert.equal(err404.code, 'SESSION_NOT_FOUND');
  });

  it('fails fast with exit code 2 and status diff on inbound frame mismatch', async () => {
    const tmpDir = makeTempDir('leaf-replay-mismatch-');
    const statusFile = path.join(tmpDir, 'status.json');
    const tracePath = path.join(GOLDEN_DIR, 'stream-json-basic-and-tools.jsonl');
    try {
      const res = await runReplayOnce(
        ['--mode', 'stream-json', '--trace', tracePath, '--status-file', statusFile],
        [JSON.stringify({ event: 'wrong_event', payload: 123 })],
      );
      assert.equal(res.exitCode, 2);
      assert.match(res.stderrText, /replay-agent mismatch/);
      const st = JSON.parse(fs.readFileSync(statusFile, 'utf8')) as Record<string, unknown>;
      assert.equal(st.phase, 'failed');
      assert.ok(st.failure && typeof st.failure === 'object');
    } finally {
      rmDirQuiet(tmpDir);
    }
  });
});

describe('Golden trace fixtures hygiene & 4-line-type audit', () => {
  const EXPECTED_FIXTURES = [
    'stream-json-basic-and-tools.jsonl',
    'stream-json-resume-and-cancel.jsonl',
    'stream-json-errors.jsonl',
  ];

  it('all 3 golden trace fixtures exist and follow 4-line-type JSONL schema', () => {
    const validTypes = new Set(['in', 'out', 'stderr', 'exit']);
    for (const filename of EXPECTED_FIXTURES) {
      const fullPath = path.join(GOLDEN_DIR, filename);
      assert.ok(fs.existsSync(fullPath), `Missing golden fixture: ${filename}`);
      const lines = fs
        .readFileSync(fullPath, 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('#'));
      assert.ok(lines.length > 0, `Golden fixture ${filename} is empty`);
      for (const line of lines) {
        const rec = JSON.parse(line) as { type?: unknown };
        assert.ok(
          typeof rec.type === 'string' && validTypes.has(rec.type),
          `Invalid trace line type in ${filename}: ${String(rec.type)}`,
        );
      }
    }
  });
});
