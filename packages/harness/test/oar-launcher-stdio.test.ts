import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { finished } from 'node:stream/promises';
import { describe, it } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubLiveLeafEnv } from '../../platform/src/index.ts';
import * as runtime from '../bin/leaf-oar-launcher-runtime.mjs';
import {
  createLauncherControlDir, readLauncherMetaSync,
  LEAF_OAR_ENVELOPE_SPEC_ENV,
} from '../src/oar/envelope-launcher.ts';
import * as fallback from '../src/oar/sandbox-policy.ts';
import {
  OarAcpDriver,
  OarCodexDriver,
  createHarnessSession,
  type ProcessLaunchWrapper,
  type ProcessLaunchWrapperInput,
} from '../src/index.ts';
import { waitForEvent } from './_test-helpers.ts';

const policy = { disableHostTerminal: true, cancelPermissions: true };

it('pauses child output until both the host pipe and intercepted replies drain', async () => {
  const source = new PassThrough();
  const host = new PassThrough({ highWaterMark: 1 });
  const replies = new PassThrough({ highWaterMark: 1 });
  const forward = runtime.createLineForwarder(source);
  forward(host, 'one');
  forward(host, 'two');
  forward(replies, 'reply');
  assert.equal(source.isPaused(), true);
  assert.equal(host.listenerCount('drain'), 1);
  const drained = once(host, 'drain');
  let data = '';
  host.on('data', chunk => { data += chunk; });
  await drained;
  assert.equal(data, 'one\ntwo\n');
  assert.equal(source.isPaused(), true);
  replies.destroy();
  await once(replies, 'close');
  assert.equal(source.isPaused(), false);
  assert.equal(replies.listenerCount('drain'), 0);
  source.destroy();
  host.destroy();
});

for (const [name, { wireLineSplitter, filterAcpInboundLine, filterAcpOutboundLine }] of [
  ['standalone ESM', runtime],
  ['TypeScript fallback', fallback],
] as const) {
  describe('OAR ACP stdio — ' + name, () => {
    it('measures and searches only new fragments of a large line', (t) => {
      const input = new PassThrough().setEncoding('utf8');
      const chunk = 'x'.repeat(16 * 1024);
      const size = 64 * chunk.length;
      const lines: string[] = [];
      wireLineSplitter(input, (line: string) => lines.push(line), () => {});
      // Count scanned characters directly, independent of the host's CPU speed.
      const scans = t.mock.method(String.prototype, 'indexOf');
      const counts = t.mock.method(Buffer, 'byteLength');
      try {
        for (let i = 0; i < 64; i++) input.write(chunk);
        input.end('\n');
      } finally {
        scans.mock.restore();
        counts.mock.restore();
      }
      assert.deepEqual(lines, [chunk.repeat(64)]);
      const scanned = scans.mock.calls.reduce((n, call) => n + (call.this as string).length, 0);
      const measured = counts.mock.calls.reduce((n, call) => n + (call.result ?? 0), 0);
      assert.ok(scanned <= size + 1, 'newline search revisited buffered text');
      assert.ok(measured <= size + 1, 'byte counting revisited buffered text');
    });

    it('drops complete oversized frames through LF or EOF and resumes at the next line', async () => {
      const input = new PassThrough();
      const lines: string[] = [];
      const dropped: number[] = [];
      let ends = 0;
      wireLineSplitter(input, (line: string) => lines.push(line), () => { ends++; }, {
        maxLineBytes: 1024,
        onOversizedLine: (bytes: number) => dropped.push(bytes),
      });
      const exact = '🚀'.repeat(256);
      for (const byte of Buffer.from(exact + '\n')) input.write(Buffer.from([byte]));
      input.write(exact + '中');
      input.write('tail\nok\r\n\n' + 'a'.repeat(1025) + '\nnext\n');
      input.end(exact + '!');
      await finished(input);
      assert.deepEqual(lines, [exact, 'ok', '', 'next']);
      assert.deepEqual(dropped, [1032, 1026, 1025]);
      assert.equal(ends, 1);
    });

    it('flushes the final unterminated line once on error and close', () => {
      const input = new PassThrough();
      const lines: string[] = [];
      wireLineSplitter(input, (line: string) => lines.push(line), () => lines.push('end'));
      input.write('first\nlast\r');
      input.emit('error', new Error('closed'));
      input.destroy();
      input.emit('close');
      assert.deepEqual(lines, ['first', 'last', 'end']);
    });

    it('passes ordinary large frames verbatim without JSON.parse', (t) => {
      const data = 'a'.repeat(1024 * 1024);
      const frame = '  ' + JSON.stringify({ method: 'session/update', params: { data } }) + '  ';
      const parse = t.mock.method(JSON, 'parse');
      assert.equal(filterAcpOutboundLine(frame, policy), frame);
      assert.deepEqual(filterAcpInboundLine(frame, policy), { forwardLine: frame });
      assert.equal(parse.mock.callCount(), 0);
    });

    it('still enforces initialize, terminal and permission policy with JSON escapes', () => {
      for (const method of ['initialize', 'init\\u0069alize']) {
        const line = '{"method":"' + method + '","params":{"clientCapabilities":{"terminal":true}}}';
        assert.equal(JSON.parse(filterAcpOutboundLine(line, policy)).params.clientCapabilities.terminal, false);
      }
      for (const method of ['terminal/create', 'terminal\\/create', 'term\\u0069nal/create']) {
        const line = '{"id":0,"method":"' + method + '"}';
        const result = filterAcpInboundLine(line, policy);
        assert.ok('interceptedReply' in result);
        assert.equal(JSON.parse(result.interceptedReply).error.code, -32601);
      }
      for (const method of ['session/request_permission', 'session\\/request_permission', 'session/\\u0072equest_permission']) {
        const line = '{"id":1,"method":"' + method + '"}';
        const result = filterAcpInboundLine(line, policy);
        assert.ok('interceptedReply' in result);
        assert.equal(JSON.parse(result.interceptedReply).result.outcome.outcome, 'cancelled');
        assert.deepEqual(filterAcpInboundLine(line, { ...policy, cancelPermissions: false }), { forwardLine: line });
      }
      const text = '{"id":1,"method":"session/update","text":"terminal/create"}';
      assert.deepEqual(filterAcpInboundLine(text, policy), { forwardLine: text });
    });
  });
}

for (const standalone of [true, false]) {
  it(`delivers Pi EOF while OAR still holds stdin open (${standalone ? 'ESM' : 'TypeScript'})`, async (t) => {
    const ctrl = await createLauncherControlDir({
      spec: {
        targetBin: process.execPath,
        prefixArgs: ['-e', `
          process.stdin.on('data', chunk => process.stdout.write(chunk));
          process.stdin.on('end', () => process.stdout.write('EOF'));
        `],
        relayPiStdin: true,
      },
    });
    t.after(() => ctrl.cleanup());
    const launcher = standalone ? ctrl.launcherPath : fileURLToPath(new URL('../src/oar/envelope-launcher.ts', import.meta.url));
    const child = spawn(process.execPath, [launcher], {
      env: {
        ...scrubLiveLeafEnv(process.env),
        [LEAF_OAR_ENVELOPE_SPEC_ENV]: ctrl.specPath,
        OAR_PI_RPC_DIRECTORY: ctrl.dirPath,
      },
      stdio: ['pipe', 'pipe', 'pipe', process.platform === 'win32' ? 'overlapped' : 'pipe'],
      timeout: 15_000,
    });
    let output = '';
    let stderr = '';
    child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdout!.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (output === 'prompt') fs.writeFileSync(ctrl.specPath + '.eof', '');
    });
    child.stdin!.write('prompt');
    const [code, signal] = await once(child, 'close');
    assert.equal(code, 0, `launcher exited with ${signal}: ${stderr}`);
    assert.equal(output, 'promptEOF');
  });
}

it('scans /proc only once when the launcher child exits without descendants', async (t) => {
  if (process.platform !== 'linux') return t.skip('[PLATFORM_ONLY] Linux /proc sweep');
  const ctrl = await createLauncherControlDir({
    spec: { targetBin: process.execPath, prefixArgs: ['-e', 'process.exit(0)'] },
  });
  try {
    // Instrument just the launcher process, leaving its child and real teardown intact.
    const probe = [
      "import fs from 'node:fs';",
      'const original = fs.readdirSync;',
      'let scans = 0;',
      'fs.readdirSync = (path, ...args) => {',
      "  if (path === '/proc') scans++;",
      '  return original(path, ...args);',
      '};',
      "process.on('exit', () => fs.writeSync(1, String(scans)));",
    ].join('\n');
    const scans = execFileSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(probe), ctrl.launcherPath,
    ], {
      env: { ...scrubLiveLeafEnv(process.env), [LEAF_OAR_ENVELOPE_SPEC_ENV]: ctrl.specPath },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(scans, '1');
    const meta = readLauncherMetaSync(ctrl.metaPath);
    assert.match(meta?.startTime ?? '', /^\d+$/);
    assert.match(meta?.launcherStartTime ?? '', /^\d+$/);
  } finally {
    await ctrl.cleanup();
  }
});

const BLOCKING_WRITE_PROBE = `
import fs from 'node:fs';
import readline from 'node:readline';

const payload = 'x'.repeat(2 * 1024 * 1024);
const fdFlags = fs.readFileSync('/proc/self/fdinfo/1', 'utf8').match(/^flags:\\s*([0-7]+)/m)?.[1] ?? '0';

function writeAll(value) {
  const data = Buffer.from(JSON.stringify(value) + '\\n');
  let offset = 0;
  while (offset < data.length) {
    let written;
    try {
      written = fs.writeSync(1, data, offset, data.length - offset);
    } catch (err) {
      if (err?.code === 'EAGAIN' || err?.code === 'EWOULDBLOCK') {
        fs.writeSync(2, Buffer.from('blocking write probe saw EAGAIN\\n'));
        process.exit(42);
      }
      throw err;
    }
    if (written <= 0) process.exit(43);
    offset += written;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    writeAll({ id: msg.id, result: { userAgent: 'codex/0.179.0' } });
  } else if (msg.method === 'thread/start') {
    writeAll({ id: msg.id, result: { thread: { id: 'blocking-thread' }, model: 'gpt-6.3-astra' } });
  } else if (msg.method === 'turn/start') {
    const turnId = 'blocking-turn';
    writeAll({ id: msg.id, result: { turn: { id: turnId } } });
    writeAll({ method: 'turn/started', params: { threadId: 'blocking-thread', turn: { id: turnId } } });
    writeAll({ method: 'item/agentMessage/delta', params: { threadId: 'blocking-thread', turnId, itemId: 'flags', delta: 'FD_FLAGS=' + fdFlags } });
    writeAll({ method: 'item/agentMessage/delta', params: { threadId: 'blocking-thread', turnId, itemId: 'payload', delta: 'PAYLOAD_START' + payload + 'PAYLOAD_END' } });
    writeAll({ method: 'turn/completed', params: { threadId: 'blocking-thread', turn: { id: turnId, status: 'completed' } } });
  }
});
`;

const BLOCKING_WRITE_ACP_PROBE = `
import fs from 'node:fs';
import readline from 'node:readline';

const payload = 'x'.repeat(2 * 1024 * 1024);
const fdFlags = fs.readFileSync('/proc/self/fdinfo/1', 'utf8').match(/^flags:\\s*([0-7]+)/m)?.[1] ?? '0';

function writeAll(value) {
  const data = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
  let offset = 0;
  while (offset < data.length) {
    let written;
    try {
      written = fs.writeSync(1, data, offset, data.length - offset);
    } catch (err) {
      if (err?.code === 'EAGAIN' || err?.code === 'EWOULDBLOCK') {
        fs.writeSync(2, Buffer.from('blocking ACP write probe saw EAGAIN\\n'));
        process.exit(42);
      }
      throw err;
    }
    if (written <= 0) process.exit(43);
    offset += written;
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    writeAll({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    writeAll({ id: msg.id, result: { sessionId: 'blocking-acp-session', configOptions: [] } });
  } else if (msg.method === 'session/prompt') {
    writeAll({ method: 'session/update', params: { sessionId: 'blocking-acp-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FD_FLAGS=' + fdFlags } } } });
    writeAll({ method: 'session/update', params: { sessionId: 'blocking-acp-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PAYLOAD_START' + payload + 'PAYLOAD_END' } } } });
    writeAll({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

async function assertBlockingChildOutput(
  driver: OarCodexDriver | OarAcpDriver,
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly launchWrapper?: ProcessLaunchWrapper },
  inputText: string,
): Promise<void> {
  const session = createHarnessSession(await driver.open({
    cwd: options.cwd,
    env: options.env,
    ...(driver instanceof OarAcpDriver ? { sandboxMode: 'workspace_write' as const, launchWrapper: options.launchWrapper } : { sandboxMode: 'full_access' as const }),
  }), { cwd: options.cwd });
  try {
    const done = waitForEvent(session, (event) => event.type === 'turn_ended', 20_000);
    const prompt = await session.prompt({ inputId: 'blocking-write', text: inputText });
    assert.equal(prompt.ok, true);
    const ended = await done;
    assert.equal(ended.type, 'turn_ended');
    assert.equal(ended.outcome, 'completed');
    const finalText = ended.finalText ?? '';
    const flags = /FD_FLAGS=([0-7]+)/.exec(finalText)?.[1];
    assert.ok(flags, `child did not report fd 1 flags: ${finalText.slice(0, 200)}`);
    assert.equal(parseInt(flags, 8) & 0o4000, 0, `child fd 1 must stay blocking, got flags ${flags}`);
    assert.ok(finalText.includes('PAYLOAD_START') && finalText.includes('PAYLOAD_END'));
    assert.ok(finalText.length >= 2 * 1024 * 1024, `expected complete 2 MiB payload, got ${finalText.length} characters`);
  } finally {
    await session.dispose();
  }
}

it('keeps inherited and ACP child stdout blocking for multi-megabyte real OAR writes', async (t) => {
  if (process.platform !== 'linux') return t.skip('[PLATFORM_ONLY] Linux fdinfo O_NONBLOCK regression');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-oar-blocking-'));
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: cwd,
    TMPDIR: cwd,
  };
  const codexScript = `${cwd}/blocking-codex.mjs`;
  const acpScript = `${cwd}/blocking-acp.mjs`;
  fs.writeFileSync(codexScript, BLOCKING_WRITE_PROBE, { mode: 0o600 });
  fs.writeFileSync(acpScript, BLOCKING_WRITE_ACP_PROBE, { mode: 0o600 });
  try {
    await assertBlockingChildOutput(
      new OarCodexDriver({ bin: process.execPath, baseArgs: [codexScript], defaultEnv: cleanEnv }),
      { cwd, env: cleanEnv },
      'large inherited write',
    );
    await assertBlockingChildOutput(
      new OarAcpDriver({
        engine: 'opencode',
        bin: process.execPath,
        baseArgs: [acpScript],
        version: '2.3.0',
        defaultEnv: cleanEnv,
      }),
      {
        cwd,
        env: cleanEnv,
        launchWrapper: async (input: ProcessLaunchWrapperInput) => ({
          bin: input.targetBin,
          prefixArgs: [...input.targetBaseArgs],
          sandboxed: true,
        }),
      },
      'large ACP write',
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
