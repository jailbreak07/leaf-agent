import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { formatUnsupportedSandboxMessage, type RuntimeCommandProbe } from '../src/index.ts';
import { lookupBinaryOnPath, type WindowsExecutableFsOps } from '../src/scan/platform-paths.ts';
import { clearCodexExecCapabilityCacheForTests } from '../src/setup/drivers.ts';
import { CLI_PROMPT_ARGV_MAX_BYTES, CLI_STREAM_MAX_PENDING_BYTES, createDefaultRuntimeDriverRegistry, defaultRuntimeCommandProbe, sanitizeCliExecuteEnv, type TurnEvent } from '../src/setup/index.ts';
import { waitFor } from './helpers/async.ts';
import { makeTmpDir, rmTmpDir, writeExecutable } from './helpers/tmp.ts';

describe("Remote CLI driver streaming and process-group lifecycle", () => {
  function isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  async function waitForPidFile(filePath: string): Promise<number> {
    let text = '';
    await waitFor(() => {
      try {
        text = fs.readFileSync(filePath, 'utf8').trim();
        return text.length > 0;
      } catch {
        return false;
      }
    }, 4_000, 25);
    return Number.parseInt(text, 10);
  }

  describe('Remote CLI driver streaming bounds, long-prompt stdin delivery, process-group reaping & sandbox messages', () => {
    it('isolates CLI errors from stdin notices, conversation and tool output', async t => {
      const home = makeTmpDir('leaf-remote-errors-');
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      const registry = createDefaultRuntimeDriverRegistry();
      for (const id of ['codex', 'agy', 'gemini', 'claude']) {
        writeExecutable(path.join(home, process.platform === 'win32' ? id + '.exe' : id));
      }
      const banner = 'Reading additional input from stdin. Close stdin to start the turn.';
      const prompt = 'x'.repeat(CLI_PROMPT_ARGV_MAX_BYTES + 1);
      const check = async (runtimeId: string, stdout: string, message: string, auth = false, stderr = banner, exitCode = 1) => {
        const events = await Array.fromAsync(registry.get(runtimeId)!.execute(
          { runtimeId, prompt }, new AbortController().signal,
          { env: { HOME: home, PATH: home }, runCommand: async (_bin, _args, opts) => {
            assert.ok(opts.stdin?.includes(prompt));
            return { exitCode, stdout, stderr };
          } },
        ));
        const last = events.at(-1);
        assert.ok(last?.type === 'error');
        assert.equal(last.code, auth ? 'AUTH_REQUIRED' : 'INFERENCE_FAILED', stdout);
        assert.equal(last.message, message);
      };
      const text = 'checking sign in button -> 401 Unauthorized';
      const tool = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: text } });
      const reset = 'stream disconnected before completion: ECONNRESET';
      const failure = JSON.stringify({ type: 'error', message: reset });
      await check('codex', [tool, failure, '{"type":"turn.failed"}'].join('\n'), reset);
      await check('codex', tool, 'Codex CLI exited with code 1');
      await check('codex', text, 'Codex CLI exited with code 1');
      await check('codex', tool, reset, false, banner + '\r\n' + reset);
      await check('codex', tool, 'Not logged in', true, banner + '\nNot logged in');
      await check('codex', 'Please sign in', 'Please sign in', true);
      await check('codex', '{"type":"turn.failed","error":{"message":"401 Unauthorized"}}', '401 Unauthorized', true);
      await check('codex', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })
        + '\n{"type":"turn.failed"}', 'Codex CLI returned an error.', false, '', 0);
      await check('agy', '{"event":"error","message":"Authentication failed"}', 'Authentication failed', true);
      await check('agy', JSON.stringify({ event: 'result', result: { status: 'failed', error: { message: reset }, response: text } }), reset);
      await check('agy', JSON.stringify({ event: 'result', result: { status: 'ok', response: text } }), reset, false, reset);
      await check('gemini', JSON.stringify({ response: text, error: { message: reset } }), reset);
      await check('gemini', JSON.stringify({ error: { message: 'Invalid API key' } }), 'Invalid API key', true);
      await check('claude', JSON.stringify({ type: 'result', is_error: true, result: reset }), reset);
    });

    it('preserves reported model and usage on nonzero exit, provider error and empty text', async t => {
      const home = makeTmpDir('leaf-remote-failure-usage-');
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      writeExecutable(path.join(home, process.platform === 'win32' ? 'claude.exe' : 'claude'));
      const driver = createDefaultRuntimeDriverRegistry().get('claude')!;
      for (const [exitCode, is_error, result] of [[1, false, 'partial'], [0, true, 'failed'], [0, false, '']] as const) {
        const stdout = JSON.stringify({ type: 'result', model: 'sonnet', result, is_error,
          total_cost_usd: 0.18, usage: { input_tokens: 123, output_tokens: 45 } });
        let last: TurnEvent | undefined;
        for await (const event of driver.execute(
          { runtimeId: 'claude', prompt: 'test' }, t.signal,
          { env: { HOME: home, PATH: home }, runCommand: async () => ({ exitCode, stdout, stderr: '' }) },
        )) last = event;
        assert.ok(last?.type === 'error');
        assert.equal(last.code, result ? 'INFERENCE_FAILED' : 'EMPTY_INFERENCE_RESPONSE');
        assert.equal(last.model, 'sonnet');
        assert.deepEqual(last.usage, { inputTokens: 123, outputTokens: 45, inputTokensIncludesCache: false, costUsd: 0.18 });
      }
    });

    it('reads only current-turn Codex last_token_usage, never the session or turn total', async t => {
      const home = makeTmpDir('leaf-remote-codex-context-');
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      writeExecutable(path.join(home, process.platform === 'win32' ? 'codex.exe' : 'codex'));
      const created = new Date(2026, 10, 2, 12).getTime().toString(16).padStart(12, '0');
      const thread = `${created.slice(0, 8)}-${created.slice(8)}-7000-8000-123456789abc`;
      const dir = path.join(home, 'isolated', 'sessions', '2026', '11', '02');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `rollout-2026-11-02T12-00-00-${thread}.jsonl`);
      const start = Date.UTC(2026, 11, 21);
      const count = (time: number, total_tokens: number) => JSON.stringify({
        timestamp: new Date(time).toISOString(), type: 'event_msg',
        payload: { type: 'token_count', info: {
          total_token_usage: { total_tokens: 900_000 }, last_token_usage: { total_tokens },
        } },
      });
      const driver = createDefaultRuntimeDriverRegistry().get('codex')!;
      const run = async (contextTokens?: number) => {
        const stdout = [
          { type: 'thread.started', thread_id: thread },
          { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
          { type: 'turn.completed', usage: { input_tokens: 220_000, cached_input_tokens: 180_000, output_tokens: 400, contextTokens } },
        ].map(o => JSON.stringify(o)).join('\n');
        const events = await Array.fromAsync(driver.execute(
          { runtimeId: 'codex', prompt: 'continue', resumeSessionId: thread }, new AbortController().signal,
          { env: { PATH: home, HOME: home, CODEX_HOME: path.join(home, 'isolated') }, now: () => start,
            runCommand: async () => ({ exitCode: 0, stdout, stderr: '' }) },
        ));
        const usage = events.find(e => e.type === 'completed')?.usage;
        assert.equal(usage?.inputTokens, 220_000);
        return usage?.contextTokens;
      };
      assert.equal(await run(), undefined);
      fs.writeFileSync(file, count(start - 1, 99_000) + '\n');
      assert.equal(await run(), undefined);
      fs.appendFileSync(file, [
        count(start, 80_000), count(start, 26_000),
        JSON.stringify({ timestamp: new Date(start).toISOString(), type: 'event_msg', payload: { type: 'token_count', info: null } }),
        count(start + 1000, 200_000),
      ].join('\n'));
      assert.equal(await run(), 26_000);
      assert.equal(await run(31_000), 31_000);
    });

    it('uses the last root Claude prompt and only single-request Gemini counters', async t => {
      const home = makeTmpDir('leaf-remote-step-context-');
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      const run = async (id: string, records: unknown[]) => {
        writeExecutable(path.join(home, process.platform === 'win32' ? id + '.exe' : id));
        const events = await Array.fromAsync(createDefaultRuntimeDriverRegistry().get(id)!.execute(
          { runtimeId: id, prompt: 'test' }, new AbortController().signal,
          { env: { PATH: home, HOME: home }, runCommand: async () => ({
            exitCode: 0, stdout: records.map(r => JSON.stringify(r)).join('\n'), stderr: '',
          }) },
        ));
        const usage = events.find(e => e.type === 'completed')?.usage;
        assert.equal(usage?.inputTokens, 1200);
        return usage?.contextTokens;
      };
      const result = { type: 'result', result: 'ok', num_turns: 2, usage: { input_tokens: 1200 } };
      assert.equal(await run('claude', [
        { type: 'assistant', message: { usage: { input_tokens: 900 } } },
        { type: 'assistant', message: { usage: { input_tokens: 300, cache_read_input_tokens: 50, cache_creation_input_tokens: 5 } } },
        { type: 'assistant', parent_tool_use_id: 'child', message: { usage: { input_tokens: 200 } } },
        result,
      ]), 355);
      assert.equal(await run('claude', [result]), undefined);
      for (const totalRequests of [1, 3]) {
        assert.equal(await run('gemini', [{ response: 'ok', stats: { models: {
          gemini: { api: { totalRequests }, tokens: { prompt: 1200, cached: 700 } },
        } } }]), totalRequests === 1 ? 1200 : undefined);
      }
    });

    it('keeps verbose Claude tool records out of progress and failure messages', async t => {
      const home = makeTmpDir('leaf-remote-verbose-');
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      writeExecutable(path.join(home, process.platform === 'win32' ? 'claude.exe' : 'claude'));
      const events = await Array.fromAsync(createDefaultRuntimeDriverRegistry().get('claude')!.execute(
        { runtimeId: 'claude', prompt: 'test' }, new AbortController().signal,
        { env: { PATH: home, HOME: home }, runCommand: async (_bin, _args, opts) => {
          const tool = JSON.stringify({ type: 'user', tool_use_result: 'x'.repeat(80_000) + 'private-tool-text' });
          const result = JSON.stringify({ type: 'result', is_error: true, result: 'command failed' });
          opts.onStdoutChunk?.(tool.slice(0, 70_000));
          opts.onStdoutChunk?.(tool.slice(70_000) + '\n' + result + '\n');
          return { exitCode: 1, stdout: tool + '\n' + result, stderr: '' };
        } },
      ));
      assert.doesNotMatch(JSON.stringify(events), /private-tool-text/);
      assert.equal(events.find(e => e.type === 'error')?.message, 'command failed');
    });

    it('collects >2 MiB stdout without ERR_CHILD_PROCESS_STDIO_MAXBUFFER and bounds >maxOutputBytes preserving head+tail', async () => {
      const payloadSize = 2 * 1024 * 1024 + 4096;
      const largeRes = await defaultRuntimeCommandProbe(
        process.execPath,
        ['-e', `process.stdout.write("A".repeat(${payloadSize}))`],
        { env: process.env, timeoutMs: 10_000 },
      );
      assert.equal(largeRes.exitCode, 0);
      assert.equal(largeRes.stdoutTruncated, undefined);
      assert.equal(Buffer.byteLength(largeRes.stdout, 'utf8'), payloadSize);

      const boundedRes = await defaultRuntimeCommandProbe(
        process.execPath,
        [
          '-e',
          [
            'process.stdout.write(JSON.stringify({ type: "init", session_id: "sess-head-1" }) + "\\n");',
            'const pad = "x".repeat(4000);',
            'for (let i = 0; i < 40; i++) process.stdout.write(JSON.stringify({ type: "delta", text: pad }) + "\\n");',
            'process.stdout.write(JSON.stringify({ type: "result", result: "final-tail-answer", session_id: "sess-head-1" }) + "\\n");',
          ].join(''),
        ],
        { env: process.env, timeoutMs: 10_000, maxOutputBytes: 8 * 1024 },
      );
      assert.equal(boundedRes.exitCode, 0);
      assert.equal(boundedRes.stdoutTruncated, true);
      assert.ok(Buffer.byteLength(boundedRes.stdout, 'utf8') <= 8 * 1024 + 64);
      assert.ok(boundedRes.stdout.includes('sess-head-1'), 'head init line must be retained');
      assert.ok(boundedRes.stdout.includes('final-tail-answer'), 'tail result line must be retained');
    });

    it('delivers >128 KiB prompts via stdin for claude, codex, gemini, and agy without OS E2BIG', async (t) => {
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
      const tmpDir = makeTmpDir('leaf-remote-cli-prompt-');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
      const longPrompt = `LONG_PROMPT_START_${'P'.repeat(200 * 1024)}_LONG_PROMPT_END`;
      const expectedBytes = Buffer.byteLength(longPrompt, 'utf8');
      assert.ok(expectedBytes > 128 * 1024);
      assert.ok(expectedBytes > CLI_PROMPT_ARGV_MAX_BYTES);

      const writeFakeCli = (name: string, jsBody: string) =>
        writeExecutable(path.join(binDir, name), `#!/usr/bin/env node\n${jsBody}\n`);

      writeFakeCli(
        'claude',
        `const fs = require('node:fs');
  const stdin = fs.readFileSync(0, 'utf8');
  if (process.argv.some((a) => a.includes('LONG_PROMPT_START_'))) { process.stderr.write('unexpected prompt in argv'); process.exit(2); }
  process.stdout.write(JSON.stringify({ type: 'result', session_id: 'claude-long-1', result: 'claude-stdin-len=' + Buffer.byteLength(stdin, 'utf8') }) + '\\n');`,
      );
      writeFakeCli(
        'codex',
        `const fs = require('node:fs');
  const stdin = fs.readFileSync(0, 'utf8');
  if (process.argv.at(-1) !== '-' || process.argv.some((a) => a.includes('LONG_PROMPT_START_'))) { process.stderr.write('expected stdin "-" arg without prompt in argv'); process.exit(2); }
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-long-1' }) + '\\n' + JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex-stdin-len=' + Buffer.byteLength(stdin, 'utf8') } }) + '\\n');`,
      );
      writeFakeCli(
        'gemini',
        `const fs = require('node:fs');
  const stdin = fs.readFileSync(0, 'utf8');
  if (process.argv.some((a) => a.startsWith('--prompt') || a.includes('LONG_PROMPT_START_'))) { process.stderr.write('unexpected --prompt in argv'); process.exit(2); }
  process.stdout.write(JSON.stringify({ response: 'gemini-stdin-len=' + Buffer.byteLength(stdin, 'utf8') }) + '\\n');`,
      );
      writeFakeCli(
        'agy',
        `const fs = require('node:fs');
  const stdin = fs.readFileSync(0, 'utf8').trim();
  if (!process.argv.includes('--input-format') || process.argv.some((a) => a.includes('LONG_PROMPT_START_'))) { process.stderr.write('expected --input-format stream-json without prompt in argv'); process.exit(2); }
  const content = JSON.parse(stdin)?.message?.content ?? '';
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'ok', session_id: 'agy-long-1', response: 'agy-stdin-len=' + Buffer.byteLength(content, 'utf8') } }) + '\\n');`,
      );

      const registry = createDefaultRuntimeDriverRegistry();
      const ctx = { homeDir: tmpDir, platform: process.platform, env: { HOME: tmpDir, PATH: `${binDir}:${process.env.PATH ?? ''}` } };

      for (const id of ['claude', 'codex', 'gemini', 'agy'] as const) {
        const events = await Array.fromAsync(
          registry.get(id)!.execute(
            { runtimeId: id, prompt: longPrompt, cwd: tmpDir, timeoutMs: 10_000 },
            new AbortController().signal,
            ctx,
          ),
        );
        const completed = events.find((e) => e.type === 'completed');
        assert.ok(completed, `${id} should complete with 200 KiB prompt; got ${JSON.stringify(events)}`);
        if (completed.type === 'completed') {
          assert.equal(completed.text, `${id}-stdin-len=${expectedBytes}`);
        }
      }
    });

    it('delivers short agy prompts via --input-format stream-json stdin instead of positional args after -p/--', async (t) => {
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
      const tmpDir = makeTmpDir('leaf-remote-agy-short-prompt-');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');

      // Mirror real `agy` CLI contract: reject positional args (e.g. `-p ... -- <prompt>`) and read stream-json from stdin.
      writeExecutable(
        path.join(binDir, 'agy'),
        `#!/usr/bin/env node
  const fs = require('node:fs');
  const argv = process.argv.slice(2);
  if (argv.includes('-p') || argv.includes('--print') || argv.includes('--')) {
    process.stderr.write('Error: unexpected argument. Prompts are read only from -p/--print, -i/--prompt-interactive, or stdin.\\n');
    process.exit(1);
  }
  const inFmtIdx = argv.indexOf('--input-format');
  const outFmtIdx = argv.indexOf('--output-format');
  if (inFmtIdx < 0 || argv[inFmtIdx + 1] !== 'stream-json' || outFmtIdx < 0 || argv[outFmtIdx + 1] !== 'stream-json') {
    process.stderr.write('expected --input-format stream-json --output-format stream-json\\n');
    process.exit(2);
  }
  const raw = fs.readFileSync(0, 'utf8');
  const frame = JSON.parse(raw.trim());
  if (frame.event !== 'user' || frame.message?.role !== 'user' || typeof frame.message?.content !== 'string') {
    process.stderr.write('invalid stream-json user frame\\n');
    process.exit(3);
  }
  process.stdout.write(JSON.stringify({ event: 'init', init: { conversation_id: 'conv-i4643-1' } }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: { status: 'ok', conversation_id: 'conv-i4643-1', response: 'echo:' + frame.message.content },
  }) + '\\n');
  `,
      );

      const registry = createDefaultRuntimeDriverRegistry();
      const driver = registry.get('agy')!;
      const ctx = { homeDir: tmpDir, platform: process.platform, env: { HOME: tmpDir, PATH: `${binDir}:${process.env.PATH ?? ''}` } };

      // 1. End-to-end execution with short prompts including `<leaf-system-context>` and leading `-`.
      for (const shortPrompt of ['<leaf-system-context>hello</leaf-system-context>', '--leading-dash prompt']) {
        assert.ok(Buffer.byteLength(shortPrompt, 'utf8') <= CLI_PROMPT_ARGV_MAX_BYTES);
        const events = await Array.fromAsync(
          driver.execute(
            { runtimeId: 'agy', prompt: shortPrompt, model: 'gemini-4-neon', resumeSessionId: 'conv-prev-1', sandboxMode: 'full_access', cwd: tmpDir, timeoutMs: 10_000 },
            new AbortController().signal,
            ctx,
          ),
        );
        const completed = events.find((e) => e.type === 'completed');
        assert.ok(completed, `agy should complete with short prompt; got ${JSON.stringify(events)}`);
        if (completed.type === 'completed') {
          assert.equal(completed.text, `echo:${shortPrompt}`);
          assert.equal(completed.sessionId, 'conv-i4643-1');
        }
      }

      // 2. Verify exact argv and stdin frame shape via probe spy.
      let capturedArgs: string[] = [];
      let capturedStdin: string | undefined;
      const probeEvents = await Array.fromAsync(
        driver.execute(
          { runtimeId: 'agy', prompt: '<leaf-system-context>hi</leaf-system-context>', model: 'gemini-4-neon', resumeSessionId: 'conv-prev-1', sandboxMode: 'full_access', cwd: tmpDir },
          new AbortController().signal,
          {
            ...ctx,
            runCommand: async (_bin, args, opts) => {
              capturedArgs = [...args];
              capturedStdin = opts.stdin;
              return {
                exitCode: 0,
                stdout: JSON.stringify({ event: 'result', result: { status: 'ok', conversation_id: 'conv-prev-1', response: 'ok' } }),
                stderr: '',
              };
            },
          },
        ),
      );
      assert.equal(probeEvents.at(-1)?.type, 'completed');
      assert.deepEqual(capturedArgs, [
        '--mode', 'auto', '--dangerously-skip-permissions',
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--model', 'gemini-4-neon', '--resume', 'conv-prev-1',
      ]);
      assert.equal(
        capturedStdin,
        `${JSON.stringify({ event: 'user', message: { role: 'user', content: '<leaf-system-context>hi</leaf-system-context>' } })}\n`,
      );
    });

    it('reaps entire detached process group (including grandchildren) on timeout and AbortSignal cancel', async (t) => {
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
      const tmpDir = makeTmpDir('leaf-remote-cli-pgid-');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      const helperScript = path.join(tmpDir, 'spawn-grandchild.mjs');
      fs.writeFileSync(
        helperScript,
        `import { spawn } from 'node:child_process';
  import fs from 'node:fs';
  const pidFile = process.argv[2];
  const ignoreTerm = process.argv[3] === 'ignore-term';
  if (ignoreTerm) process.on('SIGTERM', () => {});
  const grand = spawn(process.execPath, ['-e', 'if (process.env.IGNORE_TERM === "1") process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
    env: { ...process.env, IGNORE_TERM: ignoreTerm ? '1' : '0' },
    stdio: 'ignore',
  });
  fs.writeFileSync(pidFile, String(grand.pid), 'utf8');
  setInterval(() => {}, 1000);`,
        'utf8',
      );

      const timeoutPidFile = path.join(tmpDir, 'grand-timeout.pid');
      const timeoutPromise = defaultRuntimeCommandProbe(process.execPath, [helperScript, timeoutPidFile, 'normal'], {
        env: process.env,
        timeoutMs: 400,
      });
      const grandTimeoutPid = await waitForPidFile(timeoutPidFile);
      assert.ok(Number.isInteger(grandTimeoutPid) && grandTimeoutPid > 0);
      assert.equal(isPidAlive(grandTimeoutPid), true);
      assert.equal((await timeoutPromise).timedOut, true);
      await waitFor(() => !isPidAlive(grandTimeoutPid), 3_000, 30);

      const abortPidFile = path.join(tmpDir, 'grand-abort.pid');
      const ac = new AbortController();
      const abortPromise = defaultRuntimeCommandProbe(process.execPath, [helperScript, abortPidFile, 'ignore-term'], {
        env: process.env,
        timeoutMs: 15_000,
        signal: ac.signal,
      });
      const grandAbortPid = await waitForPidFile(abortPidFile);
      assert.ok(Number.isInteger(grandAbortPid) && grandAbortPid > 0);
      assert.equal(isPidAlive(grandAbortPid), true);
      ac.abort('user_cancelled');
      const abortRes = await abortPromise;
      assert.equal(abortRes.aborted, true);
      assert.equal(abortRes.timedOut, true);
      await waitFor(() => !isPidAlive(grandAbortPid), 3_000, 30);
    });

    it('formats readable Chinese unsupported sandbox messages and emits UNSUPPORTED_SANDBOX on non-full_access CLI modes', async (t) => {
      const claudeRo = formatUnsupportedSandboxMessage({
        driverId: 'claude',
        driverLabel: 'Claude Code',
        sandboxMode: 'read_only',
        supportedModes: ['full_access'],
      });
      for (const token of ['Claude Code（claude）', '只读沙箱（read_only）', '仅支持 full_access', 'codex', '本地执行']) {
        assert.ok(claudeRo.includes(token), claudeRo);
      }

      const agyWw = formatUnsupportedSandboxMessage({
        driverId: 'agy',
        driverLabel: 'Antigravity CLI',
        sandboxMode: 'workspace_write',
        supportedModes: ['full_access'],
      });
      for (const token of ['Antigravity CLI（agy）', '受限工作区写沙箱（workspace_write）', '仅支持 full_access']) {
        assert.ok(agyWw.includes(token), agyWw);
      }

      const localRoOnly = formatUnsupportedSandboxMessage({
        driverId: 'ollama',
        driverLabel: 'Ollama',
        sandboxMode: 'full_access',
        supportedModes: ['read_only'],
      });
      for (const token of ['Ollama（ollama）', '完全访问模式（full_access）', '当前仅支持：read_only']) {
        assert.ok(localRoOnly.includes(token), localRoOnly);
      }

      const dir = makeTmpDir('leaf-remote-cli-sandbox-');
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const registry = createDefaultRuntimeDriverRegistry();
      const runCommand: RuntimeCommandProbe = async () => {
        throw new Error('must not execute CLI when sandbox is unsupported');
      };

      for (const id of ['claude', 'gemini', 'agy'] as const) {
        writeExecutable(path.join(dir, id));
        const driver = registry.get(id)!;
        for (const sandboxMode of ['read_only', 'workspace_write'] as const) {
          const events = await Array.fromAsync(
            driver.execute(
              { runtimeId: id, prompt: 'inspect', sandboxMode },
              new AbortController().signal,
              { homeDir: dir, platform: 'linux', env: { HOME: dir, PATH: dir }, runCommand },
            ),
          );
          const last = events.at(-1);
          assert.equal(last?.type, 'error');
          if (last?.type === 'error') {
            assert.equal(last.code, 'UNSUPPORTED_SANDBOX');
            assert.ok(last.message.includes(id), last.message);
            assert.ok(last.message.includes(sandboxMode), last.message);
            assert.ok(last.message.includes('仅支持 full_access'), last.message);
            assert.ok(last.message.includes('codex'), last.message);
          }
        }
      }
    });
  });

  describe('R67 remote CLI driver: execution env denylist & real-time streaming progress', () => {
    it('sanitizeCliExecuteEnv preserves developer toolchain & model-routing env while stripping Leaf control-plane, nested session markers & host secrets', () => {
      const rawEnv: NodeJS.ProcessEnv = {
        // Developer toolchain variables (must be preserved)
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: '/home/dev',
        CARGO_HOME: '/home/dev/.cargo',
        RUSTUP_HOME: '/home/dev/.rustup',
        GOPATH: '/home/dev/go',
        GOMODCACHE: '/home/dev/go/pkg/mod',
        GOCACHE: '/home/dev/.cache/go-build',
        JAVA_HOME: '/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home',
        ANDROID_HOME: '/home/dev/Android/Sdk',
        ANDROID_SDK_ROOT: '/home/dev/Android/Sdk',
        DEVELOPER_DIR: '/Applications/Xcode-16.app/Contents/Developer',
        SDKROOT: '/Applications/Xcode-16.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk',
        VIRTUAL_ENV: '/home/dev/proj/.venv',
        CONDA_PREFIX: '/home/dev/miniconda3/envs/ml',
        PYTHONPATH: '/home/dev/proj/src',
        NODE_OPTIONS: '--max-old-space-size=4096',
        DOCKER_HOST: 'unix:///var/run/docker.sock',
        KUBECONFIG: '/home/dev/.kube/config',
        SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
        PKG_CONFIG_PATH: '/opt/homebrew/lib/pkgconfig',
        CC: 'clang',
        CXX: 'clang++',
        LD_LIBRARY_PATH: '/usr/local/lib',
        DYLD_LIBRARY_PATH: '/opt/homebrew/lib',
        DOTNET_ROOT: '/usr/local/share/dotnet',
        FLUTTER_HOME: '/home/dev/flutter',

        // Cloud / non-OAuth model routing variables (must be preserved)
        ANTHROPIC_BASE_URL: 'https://anthropic-proxy.corp.internal',
        OPENAI_BASE_URL: 'https://openai-proxy.corp.internal/v1',
        CLAUDE_CODE_USE_VERTEX: '1',
        CLAUDE_CODE_USE_BEDROCK: '0',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '16384',
        GOOGLE_CLOUD_PROJECT: 'my-gcp-project',
        AWS_PROFILE: 'dev-readonly',
        AWS_REGION: 'us-west-2',

        // Leaf / Pi Plus / Larksuite control-plane & proxy isolation vars (must be stripped)
        LEAF_GATEWAY_TOKEN: 'leaf-gw-secret',
        LEAF_ADMIN_TOKEN: 'leaf-admin-secret',
        LEAF_KERNEL_SOCK: '/tmp/leaf-kernel.sock',
        LEAF_CTX_PROXY_SOCK: '/tmp/leaf-ctx-proxy.sock',
        LEAF_BG_PROXY_SOCK: '/tmp/leaf-bg-proxy.sock',
        LEAF_ROOT_TOKEN: 'v1.root.token',
        LEAF_ROOT_TOKEN_SECRET: 'root-hmac-secret',
        LEAF_CONTAINER_ISOLATED: '1',
        LEAF_DELIVERABLES_DIR: '/should/be/stripped/from/ambient',
        PI_PLUS_PAGE_TOKEN: 'pi-page-secret',
        LARKSUITE_CLI_APP_SECRET: 'lark-secret',

        // Nested parent-agent session markers (must be stripped)
        CLAUDECODE: '1',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        CLAUDE_CODE_SSE_PORT: '12345',
        CLAUDE_CODE_SESSION_ID: 'parent-session-1',
        CLAUDE_CODE_PARENT_SESSION_ID: 'parent-session-0',

        // Ambient provider API keys & host credentials (must be stripped)
        ANTHROPIC_API_KEY: 'sk-' + 'ant-ambient',
        ANTHROPIC_AUTH_TOKEN: 'ant-auth-ambient',
        CLAUDE_CODE_OAUTH_TOKEN: 'claude-oauth-ambient',
        OPENAI_API_KEY: 'sk-openai-ambient',
        CODEX_API_KEY: 'sk-codex-ambient',
        GEMINI_API_KEY: 'gm-ambient',
        GOOGLE_API_KEY: 'goog-ambient',
        AWS_ACCESS_KEY_ID: 'AK' + 'IAEXAMPLE',
        AWS_SECRET_ACCESS_KEY: 'aws-secret-example',
        AWS_SESSION_TOKEN: 'aws-session-example',
        GITHUB_TOKEN: 'gh' + 'p_example',
        GH_TOKEN: 'gh' + 'o_example',
        FORGEJO_TOKEN: 'fj_example',
        DB_PASSWORD: 'super-secret-password',
        CUSTOM_API_KEY: 'custom-key',
        INTERNAL_SECRET: 'internal-secret',
        AUTH_COOKIE: 'cookie-val',
      };

      const sanitized = sanitizeCliExecuteEnv(rawEnv);
      assert.equal(sanitized.LEAF_REMOTE_CAS_WORKER, '1');

      // Toolchain & routing vars preserved
      for (const key of [
        'PATH',
        'HOME',
        'CARGO_HOME',
        'RUSTUP_HOME',
        'GOPATH',
        'GOMODCACHE',
        'GOCACHE',
        'JAVA_HOME',
        'ANDROID_HOME',
        'ANDROID_SDK_ROOT',
        'DEVELOPER_DIR',
        'SDKROOT',
        'VIRTUAL_ENV',
        'CONDA_PREFIX',
        'PYTHONPATH',
        'NODE_OPTIONS',
        'DOCKER_HOST',
        'KUBECONFIG',
        'SSH_AUTH_SOCK',
        'PKG_CONFIG_PATH',
        'CC',
        'CXX',
        'LD_LIBRARY_PATH',
        'DYLD_LIBRARY_PATH',
        'DOTNET_ROOT',
        'FLUTTER_HOME',
        'ANTHROPIC_BASE_URL',
        'OPENAI_BASE_URL',
        'CLAUDE_CODE_USE_VERTEX',
        'CLAUDE_CODE_USE_BEDROCK',
        'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
        'GOOGLE_CLOUD_PROJECT',
        'AWS_PROFILE',
        'AWS_REGION',
      ]) {
        assert.equal(sanitized[key], rawEnv[key], `expected ${key} to be preserved`);
      }

      // Control-plane, nested markers & secrets stripped
      for (const key of [
        'LEAF_GATEWAY_TOKEN',
        'LEAF_ADMIN_TOKEN',
        'LEAF_KERNEL_SOCK',
        'LEAF_CTX_PROXY_SOCK',
        'LEAF_BG_PROXY_SOCK',
        'LEAF_ROOT_TOKEN',
        'LEAF_ROOT_TOKEN_SECRET',
        'LEAF_CONTAINER_ISOLATED',
        'LEAF_DELIVERABLES_DIR',
        'PI_PLUS_PAGE_TOKEN',
        'LARKSUITE_CLI_APP_SECRET',
        'CLAUDECODE',
        'CLAUDE_CODE_ENTRYPOINT',
        'CLAUDE_CODE_SSE_PORT',
        'CLAUDE_CODE_SESSION_ID',
        'CLAUDE_CODE_PARENT_SESSION_ID',
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CODE_OAUTH_TOKEN',
        'OPENAI_API_KEY',
        'CODEX_API_KEY',
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_SESSION_TOKEN',
        'GITHUB_TOKEN',
        'GH_TOKEN',
        'FORGEJO_TOKEN',
        'DB_PASSWORD',
        'CUSTOM_API_KEY',
        'INTERNAL_SECRET',
        'AUTH_COOKIE',
      ]) {
        assert.equal(sanitized[key], undefined, `expected ${key} to be stripped`);
      }
    });

    it('keeps strict allowlist for inspect() while using denylist + explicit LEAF_DELIVERABLES_DIR for execute()', async (t) => {
      const tmpDir = makeTmpDir('leaf-r67-env-contrast-');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      const binDir = path.join(tmpDir, 'bin');
      writeExecutable(path.join(binDir, 'claude'));

      const registry = createDefaultRuntimeDriverRegistry();
      const claude = registry.get('claude')!;

      let inspectEnv: NodeJS.ProcessEnv | undefined;
      let executeEnv: NodeJS.ProcessEnv | undefined;

      const baseEnv: NodeJS.ProcessEnv = {
        LEAF_MODE: 'server',
        HOME: tmpDir,
        PATH: binDir,
        CARGO_HOME: '/custom/cargo',
        GOPATH: '/custom/go',
        JAVA_HOME: '/custom/jdk',
        DEVELOPER_DIR: '/custom/xcode',
        DOCKER_HOST: 'unix:///custom/docker.sock',
        SSH_AUTH_SOCK: '/custom/ssh.sock',
        ANTHROPIC_BASE_URL: 'https://proxy.example.test',
        CLAUDE_CODE_USE_VERTEX: '1',
        CLAUDECODE: '1',
        CLAUDE_CODE_SESSION_ID: 'nested-1',
        LEAF_GATEWAY_TOKEN: 'secret-gw',
        ANTHROPIC_API_KEY: 'sk-' + 'ant-ambient',
      };

      const inspectEvidence = await claude.inspect(
        { runtimeId: 'claude', label: 'Claude Code', kind: 'cli', binaryPath: path.join(binDir, 'claude') },
        {
          homeDir: tmpDir,
          platform: 'linux',
          timeoutMs: 4_000,
          env: { ...baseEnv, LEAF_SKIP_CLI_AUTH_PROBE: '1' },
          runCommand: async (_bin, _args, opts) => {
            inspectEnv = opts.env;
            return { exitCode: 0, stdout: 'claude 1.2.3\n', stderr: '' };
          },
        },
      );
      assert.equal(inspectEvidence.state, 'needs_sign_in');
      assert.ok(inspectEnv);
      // inspect() still uses strict probe allowlist
      assert.equal(inspectEnv.CARGO_HOME, undefined);
      assert.equal(inspectEnv.GOPATH, undefined);
      assert.equal(inspectEnv.DEVELOPER_DIR, undefined);
      assert.equal(inspectEnv.ANTHROPIC_BASE_URL, undefined);
      assert.equal(inspectEnv.CLAUDE_CODE_USE_VERTEX, undefined);
      assert.equal(inspectEnv.ANTHROPIC_API_KEY, undefined);
      assert.equal(inspectEnv.LEAF_GATEWAY_TOKEN, undefined);

      const deliverablesDir = path.join(tmpDir, 'deliverables');
      const events = await Array.fromAsync(
        claude.execute(
          { runtimeId: 'claude', prompt: 'build project', cwd: tmpDir, deliverablesDir, timeoutMs: 5_000 },
          new AbortController().signal,
          {
            homeDir: tmpDir,
            platform: 'linux',
            env: baseEnv,
            runCommand: async (_bin, _args, opts) => {
              executeEnv = opts.env;
              return {
                exitCode: 0,
                stdout: JSON.stringify({ type: 'result', result: 'build ok', session_id: 'sess-1' }) + '\n',
                stderr: '',
              };
            },
          },
        ),
      );
      assert.equal(events.at(-1)?.type, 'completed');
      assert.ok(executeEnv);
      // execute() preserves toolchain & model routing vars + explicit LEAF_DELIVERABLES_DIR
      assert.equal(executeEnv.CARGO_HOME, '/custom/cargo');
      assert.equal(executeEnv.GOPATH, '/custom/go');
      assert.equal(executeEnv.JAVA_HOME, '/custom/jdk');
      assert.equal(executeEnv.DEVELOPER_DIR, '/custom/xcode');
      assert.equal(executeEnv.DOCKER_HOST, 'unix:///custom/docker.sock');
      assert.equal(executeEnv.SSH_AUTH_SOCK, '/custom/ssh.sock');
      assert.equal(executeEnv.ANTHROPIC_BASE_URL, 'https://proxy.example.test');
      assert.equal(executeEnv.CLAUDE_CODE_USE_VERTEX, '1');
      assert.equal(executeEnv.LEAF_DELIVERABLES_DIR, deliverablesDir);
      assert.equal(executeEnv.LEAF_REMOTE_CAS_WORKER, '1');
      assert.equal(executeEnv.ANTHROPIC_API_KEY, undefined);

      // Local/desktop mode aligns inspect() and execute() with cli-probe-env:
      // ambient API keys and cloud-IAM variables are retained while Leaf control-plane,
      // nested parent-session markers, VCS tokens, and arbitrary host secrets stay stripped.
      const localKey = ['sk', 'ant', 'local-dev'].join('-');
      const localAuthToken = ['local', 'auth', 'tok'].join('-');
      const localOauthToken = ['local', 'oauth', 'tok'].join('-');
      const localAwsKey = ['AK', 'IA', 'LOCALEXAMPLE'].join('');
      const localAwsSecret = ['aws', 'secret', 'local'].join('-');
      const localGhToken = ['gh', 'p_', 'hostShouldStrip'].join('');
      const localEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        LEAF_MODE: 'local',
        ANTHROPIC_API_KEY: localKey,
        ANTHROPIC_AUTH_TOKEN: localAuthToken,
        CLAUDE_CODE_OAUTH_TOKEN: localOauthToken,
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Program Files\\Git\\bin\\bash.exe',
        AWS_ACCESS_KEY_ID: localAwsKey,
        AWS_SECRET_ACCESS_KEY: localAwsSecret,
        AWS_SESSION_TOKEN: ['aws', 'session', 'local'].join('-'),
        GITHUB_TOKEN: localGhToken,
        CUSTOM_DB_SECRET: 'must-strip',
      };
      let localInspectAuthEnv: NodeJS.ProcessEnv | undefined;
      const localInspect = await claude.inspect(
        { runtimeId: 'claude', label: 'Claude Code', kind: 'cli', binaryPath: path.join(binDir, 'claude') },
        {
          homeDir: tmpDir,
          platform: 'linux',
          timeoutMs: 4_000,
          env: localEnv,
          runCommand: async (_bin, args, opts) => {
            if (args[0] === 'auth') {
              localInspectAuthEnv = opts.env;
              return { exitCode: 1, stdout: '', stderr: 'Not logged in\n' };
            }
            return { exitCode: 0, stdout: 'claude 1.2.3\n', stderr: '' };
          },
        },
      );
      assert.equal(localInspect.state, 'unverified');
      assert.equal(localInspect.authenticated, true);
      assert.doesNotMatch(localInspect.nextAction ?? '', /isolates host API keys/i);
      assert.equal(localInspectAuthEnv?.ANTHROPIC_API_KEY, localKey);
      assert.equal(localInspectAuthEnv?.CLAUDE_CODE_OAUTH_TOKEN, localOauthToken);
      assert.equal(localInspectAuthEnv?.CLAUDE_CODE_USE_BEDROCK, '1');
      assert.equal(localInspectAuthEnv?.CLAUDE_CODE_SESSION_ID, undefined);
      assert.equal(localInspectAuthEnv?.LEAF_GATEWAY_TOKEN, undefined);
      assert.equal(localInspectAuthEnv?.GITHUB_TOKEN, undefined);

      const localExecSanitized = sanitizeCliExecuteEnv(localEnv, { preserveAmbientProviderKeys: true });
      assert.equal(localExecSanitized.ANTHROPIC_API_KEY, localKey);
      assert.equal(localExecSanitized.ANTHROPIC_AUTH_TOKEN, localAuthToken);
      assert.equal(localExecSanitized.CLAUDE_CODE_OAUTH_TOKEN, localOauthToken);
      assert.equal(localExecSanitized.CLAUDE_CODE_USE_BEDROCK, '1');
      assert.equal(localExecSanitized.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe');
      assert.equal(localExecSanitized.AWS_ACCESS_KEY_ID, localAwsKey);
      assert.equal(localExecSanitized.AWS_SECRET_ACCESS_KEY, localAwsSecret);
      assert.equal(localExecSanitized.LEAF_GATEWAY_TOKEN, undefined);
      assert.equal(localExecSanitized.CLAUDECODE, undefined);
      assert.equal(localExecSanitized.CLAUDE_CODE_SESSION_ID, undefined);
      assert.equal(localExecSanitized.GITHUB_TOKEN, undefined);
      assert.equal(localExecSanitized.CUSTOM_DB_SECRET, undefined);
      // execute() still strips control-plane, nested markers & host API keys
      assert.equal(executeEnv.LEAF_GATEWAY_TOKEN, undefined);
      assert.equal(executeEnv.ANTHROPIC_API_KEY, undefined);
      assert.equal(executeEnv.CLAUDECODE, undefined);
      assert.equal(executeEnv.CLAUDE_CODE_SESSION_ID, undefined);
    });

    it('streams real-time delta events BEFORE subprocess exits for codex and agy', async (t) => {
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
      const tmpDir = makeTmpDir('leaf-r67-realtime-stream-');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');

      const codexReleaseFile = path.join(tmpDir, 'codex-release.flag');
      writeExecutable(
        path.join(binDir, 'codex'),
        `#!/usr/bin/env node
  const fs = require('node:fs');
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'thr-stream-1' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'cargo test' } }) + '\\n');
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(codexReleaseFile)})) {
      clearInterval(timer);
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'all cargo tests passed' } }) + '\\n');
      process.exit(0);
    }
  }, 20);
  `,
      );

      const agyReleaseFile = path.join(tmpDir, 'agy-release.flag');
      writeExecutable(
        path.join(binDir, 'agy'),
        `#!/usr/bin/env node
  const fs = require('node:fs');
  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Analyzing workspace...' } }) + '\\n');
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(agyReleaseFile)})) {
      clearInterval(timer);
      process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'ok', session_id: 'agy-stream-1', response: 'agy finished cleanly' } }) + '\\n');
      process.exit(0);
    }
  }, 20);
  `,
      );

      const registry = createDefaultRuntimeDriverRegistry();
      const ctx = { homeDir: tmpDir, platform: process.platform, env: { HOME: tmpDir, PATH: `${binDir}:${process.env.PATH ?? ''}` } };

      // Codex: child will NOT exit until we observe the live delta and create codexReleaseFile
      const codexEvents: TurnEvent[] = [];
      let codexReleasedBeforeExit = false;
      for await (const ev of registry.get('codex')!.execute(
        { runtimeId: 'codex', prompt: 'run tests', cwd: tmpDir, timeoutMs: 8_000 },
        new AbortController().signal,
        ctx,
      )) {
        codexEvents.push(ev);
        const traceEvents = (ev as { traceEvents?: ReadonlyArray<{ kind: string; detail?: string }> }).traceEvents ?? [];
        if (
          ev.type === 'delta' &&
          traceEvents.some((te) => te.kind === 'tool_start' && te.detail === 'cargo test') &&
          !codexReleasedBeforeExit
        ) {
          assert.equal(ev.text.includes('[cmd]'), false, 'structured tool events must not pollute assistant token text');
          codexReleasedBeforeExit = true;
          fs.writeFileSync(codexReleaseFile, 'go', 'utf8');
        }
      }
      assert.equal(codexReleasedBeforeExit, true, 'must receive live delta before codex child exits');
      const codexCompleted = codexEvents.find((e) => e.type === 'completed');
      assert.ok(codexCompleted && codexCompleted.type === 'completed');
      assert.equal(codexCompleted.text, 'all cargo tests passed');
      assert.equal(codexCompleted.sessionId, 'thr-stream-1');

      // Agy: child will NOT exit until we observe the live step_update delta and create agyReleaseFile
      const agyEvents: TurnEvent[] = [];
      let agyReleasedBeforeExit = false;
      for await (const ev of registry.get('agy')!.execute(
        { runtimeId: 'agy', prompt: 'analyze', cwd: tmpDir, timeoutMs: 8_000 },
        new AbortController().signal,
        ctx,
      )) {
        agyEvents.push(ev);
        if (ev.type === 'delta' && ev.text.includes('Analyzing workspace...') && !agyReleasedBeforeExit) {
          agyReleasedBeforeExit = true;
          fs.writeFileSync(agyReleaseFile, 'go', 'utf8');
        }
      }
      assert.equal(agyReleasedBeforeExit, true, 'must receive live delta before agy child exits');
      const agyCompleted = agyEvents.find((e) => e.type === 'completed');
      assert.ok(agyCompleted && agyCompleted.type === 'completed');
      assert.equal(agyCompleted.text, 'agy finished cleanly');
      assert.equal(agyCompleted.sessionId, 'agy-stream-1');
    });

    it('emits streamed progress deltas before timeout or non-zero exit error (so progress_tail is non-empty) while suppressing stale-session error deltas', async (t) => {
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
      const tmpDir = makeTmpDir('leaf-r67-stream-fail-');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');

      // 1. Timeout after emitting progress (including a secret that must be redacted)
      const codexBin = path.join(binDir, 'codex');
      writeExecutable(
        codexBin,
        `#!/usr/bin/env node
  if (process.argv[2] === '--warmup') process.exit(0);
  process.stdout.write(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'npm run build' } }) + '\\n');
  process.stderr.write('compiling module with OPENAI_API_KEY=${'sk-proj-'}secret1234567890abcdefghij\\n');
  setInterval(() => {}, 1000);
  `,
      );

      // 2. Stale resume session fails immediately without producing valid work
      const claudeBin = path.join(binDir, 'claude');
      writeExecutable(
        claudeBin,
        `#!/usr/bin/env node
  if (process.argv[2] === '--warmup') process.exit(0);
  process.stderr.write('Error: No conversation found with session ID: stale-sess-404\\n');
  process.exit(1);
  `,
      );
      const warmupEnv = {
        ...process.env,
        PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      };
      execFileSync(codexBin, ['--warmup'], { stdio: 'ignore', env: warmupEnv });
      execFileSync(claudeBin, ['--warmup'], { stdio: 'ignore', env: warmupEnv });

      const registry = createDefaultRuntimeDriverRegistry();
      const ctx = { homeDir: tmpDir, platform: process.platform, env: { HOME: tmpDir, PATH: `${binDir}:${process.env.PATH ?? ''}` } };

      const timeoutEvents = await Array.fromAsync(
        registry.get('codex')!.execute(
          { runtimeId: 'codex', prompt: 'build', cwd: tmpDir, timeoutMs: 450 },
          new AbortController().signal,
          ctx,
        ),
      );
      const timeoutDeltas = timeoutEvents.filter((e): e is Extract<TurnEvent, { type: 'delta' }> => e.type === 'delta');
      const timeoutErr = timeoutEvents.at(-1);
      assert.ok(timeoutDeltas.length >= 1, `expected streaming deltas before timeout; got ${JSON.stringify(timeoutEvents)}`);
      const combinedProgress = timeoutDeltas.map((d) => d.text).join('');
      const combinedTraceEvents = timeoutDeltas.flatMap(
        (d) => (d as { traceEvents?: ReadonlyArray<{ kind: string; detail?: string; text?: string }> }).traceEvents ?? [],
      );
      assert.ok(
        combinedTraceEvents.some((te) => te.kind === 'tool_start' && te.detail === 'npm run build'),
        JSON.stringify(combinedTraceEvents),
      );
      assert.equal(combinedProgress.includes('[cmd]'), false, 'tool_start must not leak [cmd] into assistant token text');
      assert.ok(!combinedProgress.includes('sk-proj-' + 'secret1234567890abcdefghij'), 'secrets in streaming deltas must be redacted');
      assert.equal(timeoutErr?.type, 'error');
      if (timeoutErr?.type === 'error') {
        assert.equal(timeoutErr.code, 'VERIFY_TIMEOUT');
      }

      // Stale session error must NOT emit spurious delta (preserves definitelyUnexecuted retry invariant)
      const staleEvents = await Array.fromAsync(
        registry.get('claude')!.execute(
          { runtimeId: 'claude', prompt: 'continue', resumeSessionId: 'stale-sess-404', cwd: tmpDir, timeoutMs: 5_000 },
          new AbortController().signal,
          ctx,
        ),
      );
      const staleDeltas = staleEvents.filter((e) => e.type === 'delta');
      assert.equal(staleDeltas.length, 0, `stale session error must not emit delta; got ${JSON.stringify(staleEvents)}`);
      const staleErr = staleEvents.at(-1);
      assert.equal(staleErr?.type, 'error');
      if (staleErr?.type === 'error') {
        assert.equal(staleErr.code, 'INFERENCE_FAILED');
      }
    });

    it('throttles bursty streaming deltas with bounded pending buffer and preserves multi-byte UTF-8 across chunk splits', async (t) => {
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
      const tmpDir = makeTmpDir('leaf-r67-stream-bounds-');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(binDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');

      // Flood 200 rapid delta lines totaling >100 KiB in a tight burst
      writeExecutable(
        path.join(binDir, 'agy'),
        `#!/usr/bin/env node
  const chunk = '进度分片_' + 'x'.repeat(600);
  for (let i = 0; i < 200; i++) {
    process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: chunk + '#' + i + '\\n' } }) + '\\n');
  }
  process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'ok', response: 'burst done' } }) + '\\n');
  `,
      );

      const registry = createDefaultRuntimeDriverRegistry();
      const ctx = { homeDir: tmpDir, platform: process.platform, env: { HOME: tmpDir, PATH: `${binDir}:${process.env.PATH ?? ''}` } };
      const events = await Array.fromAsync(
        registry.get('agy')!.execute(
          { runtimeId: 'agy', prompt: 'burst', cwd: tmpDir, timeoutMs: 8_000 },
          new AbortController().signal,
          ctx,
        ),
      );
      const deltas = events.filter((e): e is Extract<TurnEvent, { type: 'delta' }> => e.type === 'delta');
      assert.ok(deltas.length >= 1, 'must emit at least one throttled delta');
      assert.ok(deltas.length < 30, `expected throttled coalescing (<30 deltas for 200 burst lines), got ${deltas.length}`);
      for (const d of deltas) {
        assert.ok(
          Buffer.byteLength(d.text, 'utf8') <= CLI_STREAM_MAX_PENDING_BYTES,
          `each coalesced delta must stay within ${CLI_STREAM_MAX_PENDING_BYTES} bytes`,
        );
        assert.ok(!d.text.includes('\uFFFD'), 'bounded truncation must not split multi-byte UTF-8 chars');
      }
      const completed = events.at(-1);
      assert.equal(completed?.type, 'completed');
      if (completed?.type === 'completed') {
        assert.equal(completed.text, 'burst done');
      }

      // Verify defaultRuntimeCommandProbe decodes split multi-byte UTF-8 cleanly via onStdoutChunk
      const receivedChunks: string[] = [];
      const probeRes = await defaultRuntimeCommandProbe(
        process.execPath,
        [
          '-e',
          [
            'const b = Buffer.from("你好世界", "utf8");',
            'process.stdout.write(b.subarray(0, 2));',
            'setTimeout(() => { process.stdout.write(b.subarray(2)); }, 30);',
          ].join(''),
        ],
        {
          env: process.env,
          timeoutMs: 5_000,
          onStdoutChunk: (chunk) => receivedChunks.push(chunk),
        },
      );
      assert.equal(probeRes.exitCode, 0);
      assert.equal(receivedChunks.join(''), '你好世界');
      assert.ok(!receivedChunks.join('').includes('\uFFFD'));
    });
  });
});

describe("Windows shim resolution, UNC lookup, and POSIX detached child reaping", () => {
  function codexProbe(captured: { bins: string[]; paths: string[]; stdin?: string }): RuntimeCommandProbe {
    return async (bin, args, options) => {
      captured.bins.push(bin);
      captured.paths.push(options.env.PATH ?? options.env.Path ?? '');
      if (options.stdin !== undefined) captured.stdin = options.stdin;
      if (args[0] === '--version') return { exitCode: 0, stdout: 'codex-cli 1.0.0\n', stderr: '' };
      if (args[0] === 'login' && args[1] === 'status') {
        return { exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
      }
      return {
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 'thread-regression' }),
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }),
          JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
        ].join('\n'),
        stderr: '',
      };
    };
  }

  describe('remote CLI regressions', () => {
    it('pairs a script CLI with its sibling Node and keeps a 200 KiB turn on stdin', async () => {
      const root = makeTmpDir('remote-cli-paired-');
      try {
        const brokenNodeDir = path.join(root, 'older-node');
        const cliDir = path.join(root, 'cli-bin');
        fs.mkdirSync(brokenNodeDir, { recursive: true });
        writeExecutable(path.join(brokenNodeDir, 'node'), '#!/bin/sh\nexit 1\n');
        writeExecutable(path.join(cliDir, 'node'), '#!/bin/sh\necho v22.14.0\n');
        writeExecutable(path.join(cliDir, 'codex'), '#!/usr/bin/env node\n');

        const env = { HOME: root, PATH: `${brokenNodeDir}:${cliDir}` };
        const captured = { bins: [] as string[], paths: [] as string[], stdin: undefined as string | undefined };
        const driver = createDefaultRuntimeDriverRegistry().get('codex')!;
        const evidence = await driver.inspect(
          { runtimeId: 'codex', label: 'Codex CLI', kind: 'cli', binaryPath: path.join(cliDir, 'codex') },
          { env, homeDir: root, platform: 'linux', runCommand: codexProbe(captured) },
        );
        assert.equal(evidence.state, 'unverified');
        assert.ok(captured.paths.every((value) => value.split(':')[0] === cliDir), captured.paths.join('\n'));

        const prompt = 'x'.repeat(200 * 1024);
        const events = await Array.fromAsync(driver.execute(
          { runtimeId: 'codex', prompt },
          new AbortController().signal,
          { env, homeDir: root, platform: 'linux', runCommand: codexProbe(captured) },
        ));
        assert.equal(events.at(-1)?.type, 'completed');
        assert.equal(captured.stdin, prompt);
        assert.equal(fs.realpathSync(captured.paths.at(-1)!.split(':')[0]!), fs.realpathSync(cliDir));
      } finally {
        rmTmpDir(root);
      }
    });

    it('resolves case-insensitive .PS1 shims through PowerShell before remote execution', async () => {
      const root = makeTmpDir('remote-cli-ps1-');
      try {
        const cliDir = path.join(root, 'cli-bin');
        fs.mkdirSync(cliDir, { recursive: true });
        writeExecutable(path.join(cliDir, 'node.exe'));
        writeExecutable(path.join(cliDir, 'pwsh.exe'));
        writeExecutable(path.join(cliDir, 'CodeX.PS1'), 'Write-Output ok\n');
        const captured = { bins: [] as string[], paths: [] as string[], stdin: undefined as string | undefined };
        const env = { HOME: root, PATH: cliDir, PATHEXT: '.EXE;.PS1', SystemRoot: root };
        const driver = createDefaultRuntimeDriverRegistry().get('codex')!;
        const events = await Array.fromAsync(driver.execute(
          { runtimeId: 'codex', prompt: 'x'.repeat(200 * 1024) },
          new AbortController().signal,
          { env, homeDir: root, platform: 'win32', runCommand: codexProbe(captured) },
        ));
        assert.equal(events.at(-1)?.type, 'completed');
        assert.ok(captured.bins.length >= 1);
        assert.match(captured.bins.at(-1)!.toLowerCase(), /(?:^|[\\/])pwsh\.exe$/);
        assert.equal(captured.stdin?.length, 200 * 1024);
      } finally {
        rmTmpDir(root);
      }
    });

    it('preserves a forward-slash UNC root during Windows PATH lookup', () => {
      const seenDirs: string[] = [];
      const fsOps: WindowsExecutableFsOps = {
        readdirSync: (dirPath) => {
          seenDirs.push(dirPath);
          return ['CodeX.EXE'];
        },
        statSync: () => ({ isFile: () => true }),
        lstatSync: () => ({ isDirectory: () => false }),
      };
      const found = lookupBinaryOnPath(
        'codex',
        { PATH: '//server/share/bin', PATHEXT: '.EXE' },
        'win32',
        fsOps,
      );
      assert.ok(found);
      assert.match(found!, /^\\\\server\\share\\bin\\/i);
      assert.equal(seenDirs[0], '//server/share/bin');
    });

    it('reaps detached POSIX children without relying on inherited host environment', async () => {
      const result = await defaultRuntimeCommandProbe(process.execPath, ['-e', 'process.stdout.write("ok")'], {
        env: { PATH: process.env.PATH ?? '', HOME: '/tmp' },
        timeoutMs: 5_000,
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout, 'ok');
    });

    it('propagates calibrated effort, subagents, and normalized models across codex, claude, agy, and gemini drivers', async (t) => {
      const root = makeTmpDir('remote-cli-effort-');
      t.after(() => rmTmpDir(root));
      const binDir = path.join(root, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const ext = process.platform === 'win32' ? '.exe' : '';
      for (const name of ['codex', 'claude', 'agy', 'gemini']) {
        writeExecutable(path.join(binDir, `${name}${ext}`), '#!/bin/sh\necho ok\n');
      }
      const registry = createDefaultRuntimeDriverRegistry();
      const baseEnv = { PATH: binDir, HOME: root, ...(process.platform === 'win32' ? { PATHEXT: '.EXE' } : {}) };

      const runWithCapture = async (
        driverId: 'codex' | 'claude' | 'agy' | 'gemini',
        req: Partial<Parameters<NonNullable<ReturnType<typeof registry.get>>['execute']>[0]>,
      ) => {
        const calls: Array<{ args: readonly string[]; stdin?: string; env: NodeJS.ProcessEnv }> = [];
        const probe: RuntimeCommandProbe = async (_bin, args, opts) => {
          calls.push({ args: [...args], stdin: opts.stdin, env: opts.env });
          const stdout =
            driverId === 'codex'
              ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } })
              : driverId === 'claude'
                ? JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })
                : driverId === 'agy'
                  ? JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' })
                  : JSON.stringify({ response: 'ok' });
          return { exitCode: 0, stdout, stderr: '' };
        };
        const events = await Array.fromAsync(
          registry.get(driverId)!.execute(
            { runtimeId: driverId, prompt: 'run check', sandboxMode: 'full_access', ...req },
            new AbortController().signal,
            { env: baseEnv, homeDir: root, platform: process.platform, runCommand: probe },
          ),
        );
        return { events, call: calls[0] };
      };

      // Codex: low, high, xhigh, persistent produce distinct reasoning effort flags without conflating persistent with goals.
      const codexLow = await runWithCapture('codex', { model: 'gpt-5.4', effort: 'low' });
      const codexHigh = await runWithCapture('codex', { model: 'gpt-5.4', effort: 'high' });
      const codexXhigh = await runWithCapture('codex', { model: 'gpt-5.4', effort: 'xhigh' });
      const codexPersistent = await runWithCapture('codex', { model: 'gpt-5.4', effort: 'persistent' });
      assert.equal(codexLow.events.at(-1)?.type, 'completed');
      assert.equal(codexHigh.events.at(-1)?.type, 'completed');
      assert.equal(codexXhigh.events.at(-1)?.type, 'completed');
      assert.equal(codexPersistent.events.at(-1)?.type, 'completed');
      assert.ok(codexLow.call!.args.includes('model_reasoning_effort="low"'));
      assert.ok(codexHigh.call!.args.includes('model_reasoning_effort="high"'));
      assert.ok(codexXhigh.call!.args.includes('model_reasoning_effort="xhigh"'));
      assert.ok(codexPersistent.call!.args.includes('model_reasoning_effort="persistent"'));
      assert.equal(codexPersistent.call!.args.includes('features.goals=true'), false);
      assert.notDeepEqual(codexLow.call!.args, codexHigh.call!.args);
      assert.notDeepEqual(codexHigh.call!.args, codexXhigh.call!.args);

      // Codex: model clamping (o3 clamps xhigh -> high), subagents before resume, and sentinel model stripping.
      const codexO3 = await runWithCapture('codex', {
        model: 'codex/o3',
        effort: 'xhigh',
        subagents: false,
        resumeSessionId: 'thread-123',
      });
      assert.equal(codexO3.events.at(-1)?.type, 'completed');
      const o3Args = codexO3.call!.args;
      assert.ok(o3Args.includes('--model') && o3Args[o3Args.indexOf('--model') + 1] === 'o3');
      assert.ok(o3Args.includes('model_reasoning_effort="high"'));
      assert.ok(o3Args.includes('--no-subagents'));
      assert.ok(o3Args.indexOf('--no-subagents') < o3Args.indexOf('resume'));
      assert.ok(o3Args.indexOf('model_reasoning_effort="high"') < o3Args.indexOf('resume'));

      const codexDefaultModel = await runWithCapture('codex', { model: 'default', effort: 'high', subagents: true });
      assert.equal(codexDefaultModel.call!.args.includes('--model'), false);
      assert.ok(codexDefaultModel.call!.args.includes('model_reasoning_effort="high"'));
      assert.ok(codexDefaultModel.call!.args.includes('--subagents'));

      // Claude: forwards --effort for opus, clamps minimal -> low, omits for haiku.
      const claudeOpus = await runWithCapture('claude', { model: 'claude-opus-4-6', effort: 'xhigh' });
      assert.ok(claudeOpus.call!.args.includes('--effort'));
      assert.equal(claudeOpus.call!.args[claudeOpus.call!.args.indexOf('--effort') + 1], 'xhigh');
      const claudeMinimal = await runWithCapture('claude', { model: 'claude-opus-4-6', effort: 'minimal' });
      assert.equal(claudeMinimal.call!.args[claudeMinimal.call!.args.indexOf('--effort') + 1], 'low');
      const claudeHaiku = await runWithCapture('claude', { model: 'claude-haiku-4-5', effort: 'high' });
      assert.equal(claudeHaiku.call!.args.includes('--effort'), false);

      // Agy: forwards --effort for claude and base gemini-4-neon (clamping max -> xhigh), omits for pinned-effort variants.
      const agyClaude = await runWithCapture('agy', { model: 'claude-opus-4-6', effort: 'max' });
      assert.ok(agyClaude.call!.args.includes('--effort'));
      assert.equal(agyClaude.call!.args[agyClaude.call!.args.indexOf('--effort') + 1], 'max');
      const agyBaseNeon = await runWithCapture('agy', { model: 'gemini-4-neon', effort: 'xhigh' });
      assert.ok(agyBaseNeon.call!.args.includes('--effort'));
      assert.equal(agyBaseNeon.call!.args[agyBaseNeon.call!.args.indexOf('--effort') + 1], 'xhigh');
      const agyBaseNeonMax = await runWithCapture('agy', { model: 'gemini-4-neon', effort: 'max' });
      assert.equal(agyBaseNeonMax.call!.args[agyBaseNeonMax.call!.args.indexOf('--effort') + 1], 'xhigh');
      const agyPinnedNeon = await runWithCapture('agy', { model: 'gemini-4-neon-high', effort: 'low' });
      assert.equal(agyPinnedNeon.call!.args.includes('--effort'), false);

      // Gemini: never injects unsupported --effort flag.
      const geminiRun = await runWithCapture('gemini', { model: 'gemini-2.5-pro', effort: 'high' });
      assert.equal(geminiRun.call!.args.includes('--effort'), false);

      // Invalid effort fails closed with INVALID_EFFORT before spawning any process.
      const invalidRun = await runWithCapture('codex', {
        model: 'gpt-5.4',
        effort: '--inject' as never,
      });
      assert.equal(invalidRun.events.at(-1)?.type, 'error');
      if (invalidRun.events.at(-1)?.type === 'error') {
        assert.equal((invalidRun.events.at(-1) as { code: string }).code, 'INVALID_EFFORT');
      }
      assert.equal(invalidRun.call, undefined);
    });

    it('gates Codex exec --subagents/--no-subagents by probed help/version capability and caches per binary', async (t) => {
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX shell fixtures');
      const root = makeTmpDir('remote-codex-subagents-gate-');
      t.after(() => {
        clearCodexExecCapabilityCacheForTests();
        rmTmpDir(root);
      });
      clearCodexExecCapabilityCacheForTests();

      const registry = createDefaultRuntimeDriverRegistry();
      const runCodex = async (binDir: string, subagents: boolean) => {
        const captured: string[][] = [];
        const probe: RuntimeCommandProbe = async (_bin, args) => {
          captured.push([...args]);
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }),
            stderr: '',
          };
        };
        const events = await Array.fromAsync(
          registry.get('codex')!.execute(
            { runtimeId: 'codex', prompt: 'check', sandboxMode: 'full_access', subagents },
            new AbortController().signal,
            { env: { PATH: binDir, HOME: root }, homeDir: root, platform: process.platform, runCommand: probe },
          ),
        );
        return { events, args: captured[0] ?? [] };
      };

      // 1. Older Codex whose `exec --help` omits `--subagents`/`--no-subagents`
      const oldBinDir = path.join(root, 'old-bin');
      const oldCountPath = path.join(root, 'old-count.txt');
      fs.mkdirSync(oldBinDir, { recursive: true });
      writeExecutable(
        path.join(oldBinDir, 'codex'),
        [
          '#!/bin/sh',
          `printf x >> ${JSON.stringify(oldCountPath)}`,
          'if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then',
          '  echo "Usage: codex exec [OPTIONS] [PROMPT]"',
          '  echo "Options:"',
          '  echo "  --json"',
          '  exit 0',
          'fi',
          'echo "codex-cli 0.177.3"',
        ].join('\n') + '\n',
      );
      const oldTrue = await runCodex(oldBinDir, true);
      const oldFalse = await runCodex(oldBinDir, false);
      assert.equal(oldTrue.events.at(-1)?.type, 'completed');
      assert.equal(oldFalse.events.at(-1)?.type, 'completed');
      assert.equal(oldTrue.args.includes('--subagents'), false);
      assert.equal(oldFalse.args.includes('--no-subagents'), false);
      assert.equal(fs.readFileSync(oldCountPath, 'utf8').length, 1, 'old codex help probe must be cached');

      // 2. Newer Codex whose `exec --help` exposes `--subagents` and `--no-subagents`
      const newBinDir = path.join(root, 'new-bin');
      const newCountPath = path.join(root, 'new-count.txt');
      fs.mkdirSync(newBinDir, { recursive: true });
      writeExecutable(
        path.join(newBinDir, 'codex'),
        [
          '#!/bin/sh',
          `printf x >> ${JSON.stringify(newCountPath)}`,
          'if [ "$1" = "exec" ] && [ "$2" = "--help" ]; then',
          '  echo "Usage: codex exec [OPTIONS] [PROMPT]"',
          '  echo "  --subagents"',
          '  echo "  --no-subagents"',
          '  exit 0',
          'fi',
          'echo "codex-cli 0.179.0"',
        ].join('\n') + '\n',
      );
      const newTrue = await runCodex(newBinDir, true);
      const newFalse = await runCodex(newBinDir, false);
      assert.equal(newTrue.args.includes('--subagents'), true);
      assert.equal(newFalse.args.includes('--no-subagents'), true);
      assert.equal(fs.readFileSync(newCountPath, 'utf8').length, 1, 'new codex help probe must be cached');

      // 3. Fallback to `--version` when `exec --help` is unavailable
      const verBinDir = path.join(root, 'ver-bin');
      fs.mkdirSync(verBinDir, { recursive: true });
      writeExecutable(
        path.join(verBinDir, 'codex'),
        [
          '#!/bin/sh',
          'if [ "$1" = "--version" ]; then',
          '  echo "codex-cli 0.177.3"',
          '  exit 0',
          'fi',
          'exit 1',
        ].join('\n') + '\n',
      );
      const verOld = await runCodex(verBinDir, false);
      assert.equal(verOld.args.includes('--no-subagents'), false);
    });

    it('extracts structured thinking, tool_start, tool_stdout, tool_end, and clean assistant tokens across Claude Code, Codex, and AGY', async (t) => {
      const tmpDir = makeTmpDir('leaf-structured-trace-');
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      const registry = createDefaultRuntimeDriverRegistry();
      for (const id of ['claude', 'codex', 'agy']) {
        writeExecutable(path.join(tmpDir, process.platform === 'win32' ? `${id}.exe` : id));
      }

      const runStructured = async (runtimeId: string, lines: readonly unknown[]) => {
        const stdout = `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
        const emitted = await Array.fromAsync(
          registry.get(runtimeId)!.execute(
            { runtimeId, prompt: 'run tests' },
            new AbortController().signal,
            {
              env: { HOME: tmpDir, PATH: tmpDir },
              runCommand: async (_bin, _args, opts) => {
                opts.onStdoutChunk?.(stdout);
                return { exitCode: 0, stdout, stderr: '' };
              },
            },
          ),
        );
        const deltas = emitted.filter((e): e is Extract<TurnEvent, { type: 'delta' }> => e.type === 'delta');
        const traceEvents = deltas.flatMap(
          (d) =>
            (d as {
              traceEvents?: ReadonlyArray<{
                kind: string;
                toolName?: string;
                callId?: string;
                detail?: string;
                text?: string;
                exitCode?: number;
                isError?: boolean;
              }>;
            }).traceEvents ?? [],
        );
        const assistantText = deltas.map((d) => d.text).join('');
        return { traceEvents, assistantText };
      };

      // Claude Code: thinking + tool_use + user tool_result + assistant text
      const claudeRes = await runStructured('claude', [
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'inspecting tests first' },
              { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'node --test a.test.ts' } },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'tu-1', content: '# pass 3\n# fail 0\n', is_error: false },
            ],
          },
        },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Claude verified all tests.' }] },
        },
        { type: 'result', result: 'Claude verified all tests.' },
      ]);
      assert.ok(claudeRes.traceEvents.some((e) => e.kind === 'thinking' && e.text?.includes('inspecting tests first')));
      assert.ok(
        claudeRes.traceEvents.some(
          (e) => e.kind === 'tool_start' && e.callId === 'tu-1' && e.toolName === 'Bash' && e.detail === 'node --test a.test.ts',
        ),
      );
      assert.ok(
        claudeRes.traceEvents.some((e) => e.kind === 'tool_end' && e.callId === 'tu-1' && e.text?.includes('# pass 3')),
      );
      assert.ok(claudeRes.assistantText.includes('Claude verified all tests.'));
      assert.equal(claudeRes.assistantText.includes('[tool]'), false);
      assert.equal(claudeRes.assistantText.includes('[cmd]'), false);

      // Codex: reasoning + command_execution started/completed + agent_message
      const codexRes = await runStructured('codex', [
        { type: 'item.completed', item: { type: 'reasoning', text: 'checking cargo output' } },
        { type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'cargo test' } },
        {
          type: 'item.completed',
          item: {
            id: 'cmd-1',
            type: 'command_execution',
            command: 'cargo test',
            aggregated_output: 'test result: ok. 5 passed; 0 failed',
            exit_code: 0,
          },
        },
        { type: 'item.completed', item: { type: 'agent_message', text: 'Codex verified cargo tests.' } },
      ]);
      assert.ok(codexRes.traceEvents.some((e) => e.kind === 'thinking' && e.text?.includes('checking cargo output')));
      assert.ok(codexRes.traceEvents.some((e) => e.kind === 'tool_start' && e.callId === 'cmd-1' && e.detail === 'cargo test'));
      assert.ok(codexRes.traceEvents.some((e) => e.kind === 'tool_end' && e.callId === 'cmd-1' && e.exitCode === 0));
      assert.ok(codexRes.assistantText.includes('Codex verified cargo tests.'));
      assert.equal(codexRes.assistantText.includes('[cmd]'), false);

      // AGY: thought + tool_call start/end + agent_response
      const agyRes = await runStructured('agy', [
        { event: 'step_update', step_update: { step_type: 'thought', text_delta: 'planning fix' } },
        {
          event: 'step_update',
          step_update: {
            step_type: 'tool_call',
            step_id: 'agy-c1',
            tool_name: 'run_command',
            command: 'npx vitest run',
            status: 'running',
          },
        },
        {
          event: 'step_update',
          step_update: {
            step_type: 'tool_call',
            step_id: 'agy-c1',
            tool_name: 'run_command',
            status: 'completed',
            output: 'Tests  2 passed',
            exit_code: 0,
          },
        },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'AGY finished.' } },
        { event: 'result', result: { status: 'ok', response: 'AGY finished.' } },
      ]);
      assert.ok(agyRes.traceEvents.some((e) => e.kind === 'thinking' && e.text?.includes('planning fix')));
      assert.ok(agyRes.traceEvents.some((e) => e.kind === 'tool_start' && e.callId === 'agy-c1' && e.detail === 'npx vitest run'));
      assert.ok(agyRes.traceEvents.some((e) => e.kind === 'tool_end' && e.callId === 'agy-c1' && e.exitCode === 0));
      assert.ok(agyRes.assistantText.includes('AGY finished.'));
      assert.equal(agyRes.assistantText.includes('[tool]'), false);
    });
  });
});
