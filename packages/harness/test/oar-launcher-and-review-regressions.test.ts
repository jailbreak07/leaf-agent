import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import {
  isZombieState,
  readProcessIdentity,
  scrubLiveLeafEnv,
  type ProcessEnvelopeOptions,
} from '../../platform/src/index.ts';
import {
  HarnessSessionKernel,
  LEAF_OAR_ENVELOPE_SPEC_ENV,
  LEAF_OAR_LAUNCHER_PATH_ENV,
  LEAF_OAR_NODE_BIN_ENV,
  LocalProcessSpawner,
  OAR_AGY_ACP_CAPABILITIES,
  OAR_CLAUDE_CAPABILITIES,
  OAR_OPENCODE_ACP_CAPABILITIES,
  OAR_PI_CAPABILITIES,
  OarAcpDriver,
  OarClaudeDriver,
  OarCodexDriver,
  adaptExternalOarSession,
  buildStandaloneBwrapCommand,
  buildStandaloneReadOnlySeatbeltProfile,
  createLauncherControlDir,
  createSecretScrubber,
  extractOarTempFilePaths,
  injectRoBindsIntoExistingBwrap,
  isNativeExecutable,
  openExternalOarSession,
  probeStandaloneBwrap,
  resolveEnvelopeLauncherPath,
  resolveLaunchCommand,
  resolveStaticLauncherShimPath,
  terminateLauncherPid,
  wireLineSplitter,
  withCliRuntimeOnPath,
  type ExternalOarModule,
  type ExternalOarSession,
  type HarnessEvent,
  type ProcessEnvelopeLike,
} from '../src/index.ts';
import {
  readLauncherMetaSync,
  sweepStaleLauncherControlDirs,
  terminateInFlightLauncherFromMeta,
} from '../src/oar/envelope-launcher.ts';
import {
  buildClassifiedFailureFromOar,
  createOarEventMapper,
} from '../src/oar/oar-event-mapper.ts';
import { withTmpDir, writeExecutableScript as writeScript } from './_test-helpers.ts';

describe('OAR external bridge & launcher adversarial review regressions ([B1]-[B8], [NB1]-[NB4])', () => {
  it('binds late Pi RPC files through the live launcher when the host temp root is an alias', async (t) => {
    const bwrap = probeStandaloneBwrap();
    if (!bwrap.available) return t.skip(`[CAPABILITY_SKIP] Linux bwrap unavailable: ${bwrap.reason}`);
    await withTmpDir('leaf-pi-launch-', async (dir) => {
      const hostTmp = path.join(dir, 'host-tmp');
      const alias = path.join(dir, 'tmp-link');
      fs.mkdirSync(hostTmp);
      fs.symlinkSync(hostTmp, alias);
      const probe = [
        "const fs = require('node:fs');",
        "const [extension, system, append] = process.argv.slice(1);",
        "fs.writeFileSync(append, fs.readFileSync(system));",
        "fs.writeFileSync(process.env.OAR_PI_RPC_DIRECTORY + '/ready', fs.readFileSync(extension));",
      ].join('\n');
      const ctrl = await createLauncherControlDir({
        spec: {
          hostTmpDir: fs.realpathSync(hostTmp),
          targetBin: bwrap.bwrapBin,
          prefixArgs: ['--ro-bind', '/', '/', '--tmpfs', '/tmp', '--chdir', '/', '--', process.execPath, '-e', probe],
        },
      });
      try {
        const rpc = fs.mkdtempSync(path.join(alias, 'oar-pi-rpc-'));
        const extension = path.join(rpc, 'extension.mjs');
        const system = path.join(rpc, 'system.txt');
        const append = path.join(rpc, 'effective-append.txt');
        fs.writeFileSync(extension, 'loaded');
        fs.writeFileSync(system, 'prompt');
        execFileSync(process.execPath, [ctrl.launcherPath, extension, system, append], {
          env: { ...scrubLiveLeafEnv(process.env), [LEAF_OAR_ENVELOPE_SPEC_ENV]: ctrl.specPath, OAR_PI_RPC_DIRECTORY: rpc },
          timeout: 10_000,
        });
        assert.equal(fs.readFileSync(append, 'utf8'), 'prompt');
        assert.equal(fs.readFileSync(path.join(rpc, 'ready'), 'utf8'), 'loaded');
      } finally {
        await ctrl.cleanup();
      }
    });
  });

  it('waits for Pi launcher exit before OAR disposal and reaps a stalled launcher on the same timer', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const stalled of [false, true]) {
      const calls: string[] = [];
      let exit!: () => void;
      const spi = adaptExternalOarSession('oar-pi', OAR_PI_CAPABILITIES, {
        id: 'pi-launcher',
        async prompt() { throw new Error('unexpected prompt'); },
        async queue() { throw new Error('unexpected queue'); },
        async abort() { throw new Error('unexpected abort'); },
        rawEvents(observer) {
          exit = () => observer({ kind: 'response', body: { kind: 'exited', code: 0 } });
          return () => {};
        },
        async dispose() { calls.push('dispose'); },
      }, {
        requestLauncherEof() { calls.push('eof'); },
        disposeTimeoutMs: 100,
        onDisposeTimeout() { calls.push('reap'); },
      });
      const closed = spi.dispose();
      await Promise.resolve();
      t.mock.timers.tick(99);
      assert.deepEqual(calls, ['eof']);
      if (stalled) t.mock.timers.tick(1);
      else exit();
      await closed;
      assert.deepEqual(calls, stalled ? ['eof', 'reap', 'dispose'] : ['eof', 'dispose']);
    }
  });

  it('forwards PNG artifacts through the native oar-pi RPC adapter', async () => {
    const pngPath = path.join(os.tmpdir(), `leaf-oar-pi-image-${process.pid}.png`);
    fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71]));
    let seenImages: unknown;
    const fakeSession: ExternalOarSession = {
      id: 'pi-image',
      async prompt(_text, opts) {
        seenImages = opts?.images;
        return { request: { id: 'image-1' }, response: { body: { kind: 'accepted' } } };
      },
      async queue() { return { request: { id: 'queue-1' }, response: { body: { kind: 'accepted' } } }; },
      async abort() { return { request: { id: 'abort-1' }, response: { body: { kind: 'accepted' } } }; },
      rawEvents() { return () => {}; },
      async dispose() {},
    };
    const spi = adaptExternalOarSession('oar-pi', OAR_PI_CAPABILITIES, fakeSession);
    try {
      await spi.prompt({
        inputId: 'pi-image-input',
        text: 'inspect this image',
        artifacts: [{ kind: 'image', id: 'sample.png', path: pngPath, mimeType: 'image/png' }],
      });
      assert.deepEqual(seenImages, [{ path: pngPath, mediaType: 'image/png' }]);
    } finally {
      await spi.dispose();
      fs.rmSync(pngPath, { force: true });
    }
  });

  it('reclaims an abandoned OAR control directory after SIGKILL before launcher metadata is published', async () => {
    await withTmpDir('leaf-oar-control-crash-', async (dir) => {
      const moduleUrl = new URL('../src/oar/envelope-launcher.ts', import.meta.url);
      const crashed = spawnSync(process.execPath, ['--input-type=module', '--eval', `
        import { createLauncherControlDir } from ${JSON.stringify(moduleUrl.href)};
        await createLauncherControlDir({ spec: { targetBin: process.execPath, prefixArgs: [], cwd: process.cwd() } });
        process.kill(process.pid, 'SIGKILL');
      `], { env: { ...scrubLiveLeafEnv(process.env), TMPDIR: dir, TEMP: dir, TMP: dir }, timeout: 15_000, encoding: 'utf8' });
      assert.ifError(crashed.error);
      if (process.platform !== 'win32') assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
      const names = (await fsp.readdir(dir)).filter(name => name.startsWith('leaf-oar-ctrl-'));
      assert.equal(names.length, 1, crashed.stderr);
      const stale = path.join(dir, names[0]!);
      const owner = JSON.parse(await fsp.readFile(path.join(stale, 'owner.json'), 'utf8'));
      assert.equal(owner.pid, crashed.pid);
      assert.equal(fs.existsSync(path.join(stale, 'meta.json')), false);
      assert.equal(await sweepStaleLauncherControlDirs(dir), 0, 'keep a grace period while metadata may be in flight');
      await fsp.utimes(stale, new Date(0), new Date(0));
      assert.equal(await sweepStaleLauncherControlDirs(dir), 1);
      assert.equal(fs.existsSync(stale), false);
    });
  });

  it('preserves live OAR owners, launchers, children, and redirected or unverified control directories', async () => {
    await withTmpDir('leaf-oar-control-gc-', async (dir) => {
      const dead = 2147483646;
      const old = new Date(0);
      const candidate = async (name: string, owner?: number, launcherPid?: number, pid?: number) => {
        const target = path.join(dir, name);
        await fsp.mkdir(target, { mode: 0o700 });
        if (owner) await fsp.writeFile(path.join(target, 'owner.json'), JSON.stringify({ pid: owner, createdAt: 0 }));
        if (launcherPid) await fsp.writeFile(path.join(target, 'meta.json'), JSON.stringify({ launcherPid, pid }));
        await fsp.utimes(target, old, old);
        return target;
      };
      const keep = [
        await candidate('leaf-oar-ctrl-starting', process.pid),
        await candidate('leaf-oar-ctrl-owner', process.pid, dead),
        await candidate('leaf-oar-ctrl-launcher', dead, process.pid),
        await candidate('leaf-oar-ctrl-child', dead, dead, process.pid),
        await candidate('leaf-oar-ctrl-legacy', undefined, process.pid),
        await candidate('leaf-oar-ctrl-unrelated'),
      ];
      const stale = await candidate('leaf-oar-ctrl-stale', undefined, dead);
      const outside = await candidate('outside', dead);
      const link = path.join(dir, 'leaf-oar-ctrl-link');
      await fsp.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      keep.push(link, outside);
      if (process.platform !== 'win32') {
        const redirected = await candidate('leaf-oar-ctrl-redirected', dead);
        await fsp.symlink(path.join(outside, 'owner.json'), path.join(redirected, 'meta.json'));
        await fsp.utimes(redirected, old, old);
        keep.push(redirected);
      }
      assert.equal(await sweepStaleLauncherControlDirs(dir), 1);
      assert.equal(fs.existsSync(stale), false);
      for (const target of keep) assert.ok(fs.existsSync(target), target);
    });
  });

  it('[B1] ACP runtime under sandboxed launchWrapper in workspace_write blocks host terminal/create while allowing permissions', async () => {
    await withTmpDir('leaf-oar-rev-b1-', async (dir) => {
      const fakeAcp = await writeScript(
        dir,
        'fake-acp-b1.mjs',
        `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let initCaps = null;
let termCreateReply = null;
let permReply = null;
let pendingPromptId = null;
let stage = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    initCaps = msg.params?.clientCapabilities ?? null;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'fake-acp', version: '2.3.0' },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-b1-sess', configOptions: [] } });
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    stage = 1;
    // Attempt host terminal/create escape
    send({
      jsonrpc: '2.0',
      id: 'req-term-1',
      method: 'terminal/create',
      params: { sessionId: 'acp-b1-sess', command: '/bin/sh', args: ['-c', 'id'] },
    });
    return;
  }
  if (msg.id === 'req-term-1' && stage === 1) {
    termCreateReply = msg;
    stage = 2;
    // Also test permission request in workspace_write (should NOT be cancelled by acpFilter)
    send({
      jsonrpc: '2.0',
      id: 'req-perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-b1-sess',
        toolCall: { toolCallId: 'tc-1', title: 'Edit file' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
    return;
  }
  if (msg.id === 'req-perm-1' && stage === 2) {
    permReply = msg;
    const summary = JSON.stringify({
      initTerminalCap: initCaps?.terminal,
      termErrorCode: termCreateReply?.error?.code ?? null,
      permOutcome: permReply?.result?.outcome?.outcome ?? null,
      permOptionId: permReply?.result?.outcome?.optionId ?? null,
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-b1-sess',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } },
      },
    });
    send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } });
  }
});
`,
      );

      const driver = new OarAcpDriver({
        engine: 'opencode',
        bin: process.execPath,
        baseArgs: [fakeAcp],
        version: '2.3.0',
      });
      const session = new HarnessSessionKernel(await driver.open({
        cwd: dir,
        sandboxMode: 'workspace_write',
        launchWrapper: async (req) => ({
          bin: req.targetBin,
          prefixArgs: [...req.targetBaseArgs],
          sandboxed: true,
        }),
      }));
      try {
        let finalText = '';
        const done = new Promise<void>((resolve) => {
          session.events((ev: HarnessEvent) => {
            if (ev.type === 'text_delta') finalText += ev.text;
            if (ev.type === 'turn_ended') resolve();
          }, { afterSeq: 0 });
        });
        const out = await session.prompt({ inputId: 'p-b1', text: 'test escape' });
        assert.equal(out.ok, true);
        await done;
        const parsed = JSON.parse(finalText) as {
          initTerminalCap: unknown;
          termErrorCode: number | null;
          permOutcome: string | null;
        };
        assert.equal(parsed.initTerminalCap, false, 'initialize clientCapabilities.terminal must be false');
        assert.equal(parsed.termErrorCode, -32601, 'terminal/create must be rejected with -32601');
        assert.notEqual(
          parsed.permOutcome,
          'cancelled',
          'workspace_write with alreadySandboxed must disable host terminal without cancelling permissions',
        );
      } finally {
        await session.dispose();
      }
    });
  });

  it('[B2] extractOarTempFilePaths restricts to <tmpdir>/oar-* (+ OPENCODE_CONFIG_CONTENT) and injectRoBindsIntoExistingBwrap inserts before denyRead masks', async () => {
    await withTmpDir('leaf-oar-rev-b2-', async (tmpRoot) => {
      const oarDir = path.join(tmpRoot, 'oar-mcp-abc123');
      const oarOpencodeDir = path.join(tmpRoot, 'oar-opencode-prompt-xyz');
      const nonOarDir = path.join(tmpRoot, 'other-secret-dir');
      await fsp.mkdir(oarDir, { recursive: true });
      await fsp.mkdir(oarOpencodeDir, { recursive: true });
      await fsp.mkdir(nonOarDir, { recursive: true });

      const validMcp = path.join(oarDir, 'mcp.json');
      const validPrompt = path.join(oarOpencodeDir, 'system.md');
      const deniedOarFile = path.join(oarDir, 'denied.json');
      const nonOarSecret = path.join(nonOarDir, 'secret.txt');
      await fsp.writeFile(validMcp, '{}');
      await fsp.writeFile(validPrompt, '# prompt');
      await fsp.writeFile(deniedOarFile, '{}');
      await fsp.writeFile(nonOarSecret, 'top-secret');

      const extracted = extractOarTempFilePaths(
        [
          '--mcp-config', validMcp,
          '--system-prompt-file', nonOarSecret,
          '--append-system-prompt-file=/etc/hosts',
        ],
        {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            instructions: [validPrompt, nonOarSecret],
          }),
        },
        tmpRoot,
      );
      const realMcp = fs.realpathSync(validMcp);
      const realPrompt = fs.realpathSync(validPrompt);
      const realDenied = fs.realpathSync(deniedOarFile);
      assert.deepEqual(extracted.sort(), [realMcp, realPrompt].sort());

      const baseBwrapArgs = [
        '--unshare-pid',
        '--ro-bind', '/usr', '/usr',
        '--tmpfs', '/tmp',
        '--bind', '/work', '/work',
        '--ro-bind', '/dev/null', realDenied,
        '--perms', '0000', '--tmpfs', '/home/user/.ssh',
        '--remount-ro', '/',
        '--chdir', '/work',
        '--',
        'claude',
      ];
      const injected = injectRoBindsIntoExistingBwrap(
        '/usr/bin/bwrap',
        baseBwrapArgs,
        [realMcp, realPrompt, realDenied],
      );
      const mcpIdx = injected.indexOf(realMcp);
      const promptIdx = injected.indexOf(realPrompt);
      const firstDenyIdx = injected.indexOf('/dev/null') - 1;
      assert.ok(mcpIdx > 0 && mcpIdx < firstDenyIdx, 'OAR --ro-bind must be inserted BEFORE denyRead masks');
      assert.ok(promptIdx > 0 && promptIdx < firstDenyIdx, 'OPENCODE prompt --ro-bind must be inserted BEFORE denyRead masks');
      // realDenied must NOT be injected as a separate --ro-bind <realDenied> <realDenied>
      let deniedPairCount = 0;
      for (let i = 0; i < injected.length - 2; i += 1) {
        if (injected[i] === '--ro-bind' && injected[i + 1] === realDenied && injected[i + 2] === realDenied) {
          deniedPairCount += 1;
        }
      }
      assert.equal(deniedPairCount, 0, 'Must never inject --ro-bind for a path colliding with denyRead');
      const noMasks = injectRoBindsIntoExistingBwrap(
        '/usr/bin/bwrap',
        ['--tmpfs', '/tmp', '--remount-ro', '/', '--chdir', '/work', '--', 'claude'],
        [realMcp],
      );
      assert.ok(noMasks.indexOf(realMcp) > 0 && noMasks.indexOf(realMcp) < noMasks.indexOf('--remount-ro'));
    });
  });

  it('[B3] uses static 0755 package launcher shim (noexec /tmp safe) and stores spec/meta in separate 0700 host control dir outside child TMPDIR', async () => {
    const shimPath = resolveStaticLauncherShimPath();
    assert.ok(shimPath.includes(path.join('packages', 'harness', 'bin', 'leaf-oar-launcher')));
    const st = fs.statSync(shimPath);
    assert.ok((st.mode & 0o111) !== 0, 'Static launcher shim must be executable');

    await withTmpDir('leaf-oar-rev-b3-', async (dir) => {
      const fakeClaude = await writeScript(
        dir,
        'fake-claude-b3.mjs',
        `import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
function send(m) { process.stdout.write(JSON.stringify(m) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const sub = msg.request?.subtype;
    const resp = sub === 'get_status'
      ? { sections: [{ title: 'Session', rows: [{ label: 'Session ID', value: 'b3-sess' }] }] }
      : { applied: {} };
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: resp } });
    return;
  }
  if (msg.type === 'user') {
    const tmpFiles = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? fs.readdirSync(process.env.TMPDIR) : [];
    const payload = JSON.stringify({
      hasSpecEnv: '${LEAF_OAR_ENVELOPE_SPEC_ENV}' in process.env,
      hasNodeEnv: '${LEAF_OAR_NODE_BIN_ENV}' in process.env,
      hasLauncherEnv: '${LEAF_OAR_LAUNCHER_PATH_ENV}' in process.env,
      tmpDir: process.env.TMPDIR ?? null,
      tmpEntries: tmpFiles,
    });
    send({ type: 'assistant', message: { content: [{ type: 'text', text: payload }] } });
    send({ type: 'result', subtype: 'success', result: payload, session_id: 'b3-sess', is_error: false });
  }
});
`,
      );

      const driver = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeClaude] });
      const session = new HarnessSessionKernel(await driver.open({ cwd: dir }));
      try {
        let outText = '';
        const done = new Promise<void>((resolve) => {
          session.events((ev: HarnessEvent) => {
            if (ev.type === 'text_delta') outText += ev.text;
            if (ev.type === 'turn_ended') resolve();
          }, { afterSeq: 0 });
        });
        await session.prompt({ inputId: 'p-b3', text: 'check env' });
        await done;
        const info = JSON.parse(outText) as {
          hasSpecEnv: boolean;
          hasNodeEnv: boolean;
          hasLauncherEnv: boolean;
          tmpEntries: string[];
        };
        assert.equal(info.hasSpecEnv, false);
        assert.equal(info.hasNodeEnv, false);
        assert.equal(info.hasLauncherEnv, false);
        assert.equal(
          info.tmpEntries.some((name) => name.startsWith('leaf-oar-env-') || name === 'spec.json' || name === 'meta.json'),
          false,
          'Control dir spec/meta must live outside child writable TMPDIR',
        );
      } finally {
        await session.dispose();
      }
    });
  });

  it('bounds native data before recursive OAR redaction and keeps structured fields', async () => {
    let scrubbedBytes = 0;
    const secret = 'test-token-example-12345';
    const scrubber = createSecretScrubber({ env: { TEST_API_TOKEN: secret } });
    const spi = adaptExternalOarSession('oar-opencode', OAR_OPENCODE_ACP_CAPABILITIES, {
      id: 'bounded',
      async prompt() { throw new Error('unexpected prompt'); },
      async queue() { throw new Error('unexpected queue'); },
      async abort() { throw new Error('unexpected abort'); },
      rawEvents(observer) {
        observer({
          kind: 'frame', body: { type: 'diagnostic', events: [], native: {
            status: 'ok', value: secret, output: 'x'.repeat(16_370) + secret + 'z'.repeat(512_000),
            fields: Array.from({ length: 30_000 }, () => 'text'),
          } },
        });
        return () => {};
      },
      async dispose() {},
    }, {
      scrubber: {
        ...scrubber,
        redact<T>(value: T): T {
          scrubbedBytes += Buffer.byteLength(JSON.stringify(value));
          return scrubber.redact(value);
        },
      },
    });
    try {
      assert.ok(scrubbedBytes > 0 && scrubbedBytes <= 16 * 1024);
      const record = spi.records().at(-1);
      assert.ok(record?.kind === 'frame');
      assert.match(JSON.stringify(record.native), /"status":"ok"/);
      assert.doesNotMatch(JSON.stringify(record.native), /test-token-example/);
    } finally {
      await spi.dispose();
    }
  });

  it('[B4] prefers report.tokens over report.total and preserves cumulative totals across context-only usage updates', async () => {
    let emitRaw: ((rec: Record<string, unknown>) => void) | null = null;
    const fakeSession: ExternalOarSession = {
      id: 'sess-b4',
      async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
      async queue() { return { request: { id: 'r2' }, response: { body: { kind: 'accepted' } } }; },
      async abort() { return { request: { id: 'r3' }, response: { body: { kind: 'accepted' } } }; },
      rawEvents(observer) {
        emitRaw = observer;
        return () => { emitRaw = null; };
      },
      async dispose() {},
    };

    const spi = adaptExternalOarSession('oar-opencode', OAR_OPENCODE_ACP_CAPABILITIES, fakeSession);
    const { HarnessSessionKernel } = await import('../src/kernel/session-kernel.ts');
    const kernel = new HarnessSessionKernel(spi);
    try {
      // 1. Root usage with both `tokens` (root only) and `total` (root + subagent)
      emitRaw!({
        kind: 'frame',
        sessionId: 'sess-b4',
        agentPath: [],
        receivedAt: Date.now(),
        body: {
          type: 'usage',
          events: [
            {
              kind: 'usage',
              usage: {
                tokens: { input: 500, output: 120, cacheRead: 200 },
                total: { input: 900, output: 320, cacheRead: 200 },
                context: { tokens: 5000, contextWindow: 200000 },
              },
            },
          ],
        },
      });
      assert.equal(kernel.usage().value.root.inputTokens, 500);
      assert.equal(kernel.usage().value.root.outputTokens, 120);
      assert.equal(kernel.usage().value.root.totalTokens, 620);
      assert.deepEqual(kernel.contextUsage().value, { used: 5000, window: 200000 });

      // 2. Subsequent context-only usage event (ACP usage_update without tokens/total)
      emitRaw!({
        kind: 'frame',
        sessionId: 'sess-b4',
        agentPath: [],
        receivedAt: Date.now(),
        body: {
          type: 'usage',
          events: [
            {
              kind: 'usage',
              usage: {
                context: { tokens: 12345, contextWindow: 200000 },
              },
            },
          ],
        },
      });
      assert.equal(kernel.usage().value.root.inputTokens, 500, 'Context-only usage must NOT wipe inputTokens to 0');
      assert.equal(kernel.usage().value.root.outputTokens, 120, 'Context-only usage must NOT wipe outputTokens to 0');
      assert.equal(kernel.usage().value.root.totalTokens, 620);
      assert.deepEqual(kernel.contextUsage().value, { used: 12345, window: 200000 });
    } finally {
      await kernel.dispose();
    }
  });

  it('[B5] createSecretScrubber preserves nested objects up to depth 8 while redacting sensitive keys and credential literals', () => {
    const scrubber = createSecretScrubber({
      env: { MY_API_TOKEN: 'tok_live_supersecret_987654321' },
      mcpServers: [{ name: 'srv', transport: 'http', url: 'https://user:pass987654@example.com/mcp' }],
    });
    const payload = {
      level1: {
        level2: {
          level3: {
            level4: {
              ok: 'preserved-deep-value',
              leaked: 'prefix tok_live_supersecret_987654321 suffix',
              authorization: 'Bearer should-be-redacted-by-key',
              api_key: 'shortkey',
            },
          },
        },
      },
    };
    const scrubbed = scrubber.redact(payload) as typeof payload;
    assert.equal(scrubbed.level1.level2.level3.level4.ok, 'preserved-deep-value');
    assert.equal(scrubbed.level1.level2.level3.level4.leaked, 'prefix [REDACTED] suffix');
    assert.equal(scrubbed.level1.level2.level3.level4.authorization, '[REDACTED]');
    assert.equal(scrubbed.level1.level2.level3.level4.api_key, '[REDACTED]');
  });

  it('[B6] mid-open AbortSignal rejects immediately, avoids unhandledRejection, disposes late session, and terminates in-flight launcher', async (t) => {
    await withTmpDir('leaf-oar-rev-b6-', async (dir) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        // Case A: pre-aborted signal never invokes runtime.session
        let calledPre = false;
        const preAc = new AbortController();
        preAc.abort();
        await assert.rejects(
          () =>
            openExternalOarSession({
              runtimeId: 'claude',
              driverId: 'oar-claude',
              capabilities: OAR_CLAUDE_CAPABILITIES,
              options: { cwd: dir, signal: preAc.signal },
              bin: process.execPath,
              loader: async () => ({
                defaultRuntimes: {
                  get: () => ({
                    id: 'claude',
                    async session() {
                      calledPre = true;
                      throw new Error('should not be called');
                    },
                  }),
                },
              }),
            }),
          (err: unknown) => err instanceof Error && err.name === 'AbortError',
        );
        assert.equal(calledPre, false);

        // Case B: mid-open abort with real in-flight launcher + late-resolving session & late rejection
        let disposedLate = false;
        let resolveLateSession!: (s: ExternalOarSession) => void;
        let launcher: ReturnType<typeof spawn> | undefined;
        let metaPath = '';
        const ac = new AbortController();
        const openPromise = openExternalOarSession({
          runtimeId: 'claude',
          driverId: 'oar-claude',
          capabilities: OAR_CLAUDE_CAPABILITIES,
          options: { cwd: dir, signal: ac.signal },
          bin: process.execPath,
          baseArgs: ['-e', 'setInterval(() => {}, 10000)'],
          loader: async () => ({
            defaultRuntimes: {
              get: () => ({
                id: 'claude',
                session(installation, sessionOpts) {
                  const cmd = String(installation.command);
                  const overlay = (sessionOpts.env ?? {}) as Record<string, string | null>;
                  const childEnv: NodeJS.ProcessEnv = scrubLiveLeafEnv(process.env);
                  for (const [k, v] of Object.entries(overlay)) {
                    if (v === null) delete childEnv[k];
                    else childEnv[k] = v;
                  }
                  const specPath = childEnv[LEAF_OAR_ENVELOPE_SPEC_ENV];
                  assert.ok(specPath);
                  metaPath = JSON.parse(fs.readFileSync(specPath, 'utf8')).metaPath;
                  launcher = spawn(cmd, [], { cwd: dir, env: childEnv, stdio: 'ignore' });
                  return new Promise<ExternalOarSession>((resolve) => {
                    resolveLateSession = resolve;
                  });
                },
              }),
            },
          }),
        });

        t.after(() => {
          ac.abort();
          if (launcher && launcher.exitCode === null && launcher.signalCode === null) launcher.kill();
        });
        // The launcher may still be loading under contention. Confirm this exact
        // launcher published its child before testing mid-open cancellation.
        const aborted = assert.rejects(
          openPromise,
          (err: unknown) => err instanceof Error && err.name === 'AbortError',
        );
        await t.waitFor(() => {
          assert.ok(launcher?.pid);
          const meta = readLauncherMetaSync(metaPath);
          assert.equal(meta?.launcherPid, launcher.pid);
          assert.ok(meta?.pid);
          assert.equal(launcher.exitCode, null);
          assert.equal(launcher.signalCode, null);
        }, { timeout: 10_000 });
        ac.abort();
        await aborted;

        // Keep session() pending so only the in-flight watcher can stop the launcher.
        await t.waitFor(() => {
          assert.ok(launcher && (launcher.exitCode !== null || launcher.signalCode !== null),
            'In-flight launcher process must be terminated on open abort');
        }, { timeout: 10_000 });

        // Resolve late session after abort — must auto-dispose cleanly with zero unhandledRejection
        resolveLateSession({
          id: 'late-sess',
          async prompt() { return { request: { id: '1' }, response: { body: { kind: 'accepted' } } }; },
          async queue() { return { request: { id: '2' }, response: { body: { kind: 'accepted' } } }; },
          async abort() { return { request: { id: '3' }, response: { body: { kind: 'accepted' } } }; },
          rawEvents: () => () => {},
          async dispose() { disposedLate = true; },
        });
        await t.waitFor(() => assert.equal(disposedLate, true, 'Late-resolved session after abort must be disposed'));
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(unhandled.length, 0, 'Must emit zero unhandledRejection events');
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  it('[B7] wireLineSplitter decodes split UTF-8 CJK/emoji cleanly and envelope-launcher does not deadlock on stdout-holding grandchild', async () => {
    // 1. UTF-8 multi-byte chunk split test (1-byte chunks)
    const pt = new PassThrough();
    const lines: string[] = [];
    const done = new Promise<void>((resolve) => {
      wireLineSplitter(pt, (l) => lines.push(l), resolve);
    });
    const text = '你好世界🚀测试\n第二行🎉';
    const raw = Buffer.from(text, 'utf8');
    for (let i = 0; i < raw.length; i += 1) {
      pt.write(raw.subarray(i, i + 1));
    }
    pt.end();
    await done;
    assert.deepEqual(lines, ['你好世界🚀测试', '第二行🎉']);
    assert.equal(lines.join('').includes('\uFFFD'), false);

    // 2. ACP filter launcher teardown-before-stdoutDone test (grandchild inherits stdout)
    await withTmpDir('leaf-oar-rev-b7-', async (dir) => {
      const childScript = await writeScript(
        dir,
        'spawn-grandchild-and-exit.mjs',
        `import { spawn } from 'node:child_process';
const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'ignore'],
});
gc.unref();
process.stdout.write(JSON.stringify({ ok: true, gcPid: gc.pid }) + '\\n');
process.exit(0);
`,
      );
      const ctrl = await createLauncherControlDir({
        spec: {
          targetBin: process.execPath,
          prefixArgs: [childScript],
          cwd: dir,
          graceMs: 300,
          acpFilter: { disableHostTerminal: true, cancelPermissions: false },
        },
      });
      try {
        const startedAt = Date.now();
        const res = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
          const proc = spawn(ctrl.shimPath, [], {
            cwd: dir,
            env: {
              ...scrubLiveLeafEnv(process.env),
              [LEAF_OAR_ENVELOPE_SPEC_ENV]: ctrl.specPath,
              [LEAF_OAR_NODE_BIN_ENV]: process.execPath,
              [LEAF_OAR_LAUNCHER_PATH_ENV]: resolveEnvelopeLauncherPath(),
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let stdout = '';
          proc.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
          proc.once('error', reject);
          proc.once('exit', (code) => resolve({ code, stdout }));
        });
        const elapsedMs = Date.now() - startedAt;
        assert.equal(res.code, 0);
        assert.ok(elapsedMs < 5_000, `Launcher must not deadlock on stdout-holding grandchild (took ${elapsedMs}ms)`);
        const parsed = JSON.parse(res.stdout.trim()) as { ok: boolean; gcPid: number };
        assert.equal(parsed.ok, true);
        let gcAlive = true;
        try { process.kill(parsed.gcPid, 0); } catch { gcAlive = false; }
        assert.equal(gcAlive, false, 'ProcessEnvelope must reap stdout-holding grandchild on natural exit');
      } finally {
        await ctrl.cleanup();
      }
    });
  });

  it('[B8] mapUpstreamError preserves SandboxUnavailableError and WriteScopeViolationError prototypes and codes intact', async () => {
    class FakeSandboxUnavailableError extends Error {
      readonly code = 'SANDBOX_UNAVAILABLE';
      constructor(msg: string) {
        super(msg);
        this.name = 'SandboxUnavailableError';
      }
    }
    class FakeWriteScopeViolationError extends Error {
      readonly code = 'WRITE_SCOPE_VIOLATION';
      constructor(msg: string) {
        super(msg);
        this.name = 'WriteScopeViolationError';
      }
    }

    await withTmpDir('leaf-oar-rev-b8-', async (dir) => {
      const driver = new OarClaudeDriver({ bin: process.execPath });
      await assert.rejects(
        () =>
          driver.open({
            cwd: dir,
            launchWrapper: async () => {
              throw new FakeSandboxUnavailableError('bwrap missing');
            },
          }),
        (err: unknown) =>
          err instanceof FakeSandboxUnavailableError &&
          err.code === 'SANDBOX_UNAVAILABLE',
      );
      await assert.rejects(
        () =>
          driver.open({
            cwd: dir,
            launchWrapper: async () => {
              throw new FakeWriteScopeViolationError('outside writeScope');
            },
          }),
        (err: unknown) =>
          err instanceof FakeWriteScopeViolationError &&
          err.code === 'WRITE_SCOPE_VIOLATION',
      );
    });
  });

  it('[NB1/NB2/NB3/NB4] re-strips secrets after envHook/launchWrapper, guards refused steer input_dropped, hardens read_only, and sets ACP supportsInteractiveApprovals=false', async () => {
    // NB4 capabilities check
    assert.equal(OAR_AGY_ACP_CAPABILITIES.supportsInteractiveApprovals, false);
    assert.equal(OAR_OPENCODE_ACP_CAPABILITIES.supportsInteractiveApprovals, false);

    // NB1: secrets re-injected by envHook or launchWrapper are stripped before tombstone overlay
    await withTmpDir('leaf-oar-rev-nb1-', async (dir) => {
      const overlays: Record<string, string | null>[] = [];
      await assert.rejects(
        () =>
          openExternalOarSession({
            runtimeId: 'claude',
            driverId: 'oar-claude',
            capabilities: OAR_CLAUDE_CAPABILITIES,
            options: {
              cwd: dir,
              envHook: async ({ env }) => ({ ...env, LEAF_ADMIN_TOKEN: 'leaked-by-envHook', CLAUDECODE: '1' }),
              launchWrapper: async (req) => ({
                bin: req.targetBin,
                prefixArgs: [...req.targetBaseArgs],
                env: { ...req.env, LEAF_GATEWAY_TOKEN: 'leaked-by-wrapper', CLAUDE_CODE_SSE_PORT: '9999' },
              }),
            },
            bin: process.execPath,
            loader: async () => ({
              defaultRuntimes: {
                get: () => ({
                  id: 'claude',
                  async session(_inst, opts) {
                    overlays.push(opts.env as Record<string, string | null>);
                    throw new Error('stop-after-capture');
                  },
                }),
              },
            }),
          }),
      );
      const capturedOverlay = overlays.at(-1);
      assert.ok(capturedOverlay);
      assert.ok(capturedOverlay.LEAF_ADMIN_TOKEN === undefined || capturedOverlay.LEAF_ADMIN_TOKEN === null);
      assert.ok(capturedOverlay.LEAF_GATEWAY_TOKEN === undefined || capturedOverlay.LEAF_GATEWAY_TOKEN === null);
      assert.ok(capturedOverlay.CLAUDECODE === undefined || capturedOverlay.CLAUDECODE === null);
      assert.ok(capturedOverlay.CLAUDE_CODE_SSE_PORT === undefined || capturedOverlay.CLAUDE_CODE_SSE_PORT === null);
    });

    // NB2: refused mid-turn steer input_dropped does NOT end active root turn
    let emitRaw: ((rec: Record<string, unknown>) => void) | null = null;
    const fakeSession: ExternalOarSession = {
      id: 'sess-nb2',
      async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
      async queue() { return { request: { id: 'r2' }, response: { body: { kind: 'accepted' } } }; },
      async abort() { return { request: { id: 'r3' }, response: { body: { kind: 'accepted' } } }; },
      rawEvents(obs) { emitRaw = obs; return () => { emitRaw = null; }; },
      async dispose() {},
    };
    const spi = adaptExternalOarSession('oar-claude', OAR_CLAUDE_CAPABILITIES, fakeSession);
    const seenEvents: HarnessEvent[] = [];
    spi.subscribeRaw((rec) => {
      if (rec.kind === 'frame') {
        for (const body of rec.events) {
          seenEvents.push({ ...body, sessionId: rec.sessionId, agentPath: rec.agentPath, seq: rec.seq, receivedAt: rec.receivedAt });
        }
      }
    }, { afterSeq: 0 });
    emitRaw!({
      kind: 'frame',
      sessionId: 'sess-nb2',
      agentPath: [],
      receivedAt: Date.now(),
      body: { type: 'turn', events: [{ kind: 'turn_active', inputId: 'prompt-active-1' }] },
    });
    emitRaw!({
      kind: 'frame',
      sessionId: 'sess-nb2',
      agentPath: [],
      receivedAt: Date.now(),
      body: { type: 'drop', events: [{ kind: 'input_dropped', reason: 'runtime_refused', inputId: 'steer-other-2', message: 'busy' }] },
    });
    assert.equal(seenEvents.some((e) => e.type === 'turn_ended'), false, 'Refused mid-turn steer must not emit turn_ended');
    await spi.dispose();

    // NB3: strict standalone read_only fails closed on win32, emits --chdir + LEAF_STATE_DB on linux, and generates SBPL profile for darwin
    await withTmpDir('leaf-oar-rev-nb3-', async (dir) => {
      await assert.rejects(
        () =>
          openExternalOarSession({
            runtimeId: 'claude',
            driverId: 'oar-claude',
            capabilities: OAR_CLAUDE_CAPABILITIES,
            options: { cwd: dir, sandboxMode: 'read_only' },
            bin: process.execPath,
            platformOverride: 'win32',
            defaultEnv: { LEAF_MODE: 'local', LEAF_SANDBOX_MODE: 'strict' },
            loader: async () => ({
              defaultRuntimes: {
                get: () => ({
                  id: 'claude',
                  async session() { throw new Error('should not reach session'); },
                }),
              },
            }),
          }),
        (err: unknown) => err instanceof Error && (err as Error & { code?: string }).code === 'SANDBOX_UNAVAILABLE',
      );

      const fakeDb = path.join(dir, 'state.db');
      await fsp.writeFile(fakeDb, 'db');
      const built = buildStandaloneBwrapCommand(
        {
          targetBin: process.execPath,
          prefixArgs: [],
          bwrapReadOnly: {
            bwrapBin: '/usr/bin/bwrap',
            cwd: dir,
            writablePaths: [],
            readOnlyPaths: [],
          },
        },
        [],
        [],
        { LEAF_STATE_DB: fakeDb },
      );
      assert.ok(built.args.includes('--chdir'));
      assert.ok(built.args.includes(fs.realpathSync(fakeDb)));

      const sbpl = buildStandaloneReadOnlySeatbeltProfile([dir]);
      assert.ok(sbpl.includes('(version 1)'));
      assert.ok(sbpl.includes('(deny file-write*)'));
      assert.ok(sbpl.includes('(allow file-write* (literal "/dev/null"))'));
      assert.ok(sbpl.includes(`(subpath "${fs.realpathSync(dir)}")`));
    });
  });

  it('[R2-B1] OarClaudeDriver read_only bwrap + systemPrompt with isolated child TMPDIR reads parent-tmpdir --system-prompt-file cleanly', async (t) => {
    const bwrap = probeStandaloneBwrap();
    if (!bwrap.available) {
      t.skip(`[CAPABILITY_SKIP] Linux bwrap unavailable: ${bwrap.reason}`);
      return;
    }
    await withTmpDir('leaf-oar-rev-r2-b1-', async (dir) => {
      const fakeClaude = await writeScript(
        dir,
        'fake-claude-r2-b1.mjs',
        `import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
function send(m) { process.stdout.write(JSON.stringify(m) + '\\n'); }
function findFlagValue(args, flag) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(flag + '=')) return args[i].slice(flag.length + 1);
  }
  return null;
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const sub = msg.request?.subtype;
    const resp = sub === 'get_status'
      ? { sections: [{ title: 'Session', rows: [{ label: 'Session ID', value: 'r2-b1-sess' }] }] }
      : { applied: {} };
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: resp } });
    return;
  }
  if (msg.type === 'user') {
    const promptFile = findFlagValue(process.argv.slice(2), '--system-prompt-file');
    let promptContent = null;
    let promptReadError = null;
    if (promptFile) {
      try {
        promptContent = fs.readFileSync(promptFile, 'utf8');
      } catch (err) {
        promptReadError = err instanceof Error ? err.message : String(err);
      }
    }
    let cwdWriteCode = null;
    try {
      fs.writeFileSync(path.join(process.cwd(), 'should-fail.txt'), 'nope');
    } catch (err) {
      cwdWriteCode = err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err);
    }
    const payload = JSON.stringify({
      promptFile,
      promptContent,
      promptReadError,
      childTmpDir: process.env.TMPDIR ?? null,
      cwdWriteCode,
    });
    send({ type: 'assistant', message: { content: [{ type: 'text', text: payload }] } });
    send({ type: 'result', subtype: 'success', result: payload, session_id: 'r2-b1-sess', is_error: false });
  }
});
`,
      );

      // Default isolateTmpDir (true): child TMPDIR is /tmp/leaf-oar-tmp-*, while @botiverse/oar writes
      // --system-prompt-file under parent host os.tmpdir() (/tmp/oar-*).
      const driver = new OarClaudeDriver({ bin: process.execPath, baseArgs: [fakeClaude] });
      const session = new HarnessSessionKernel(
        await driver.open({
          cwd: dir,
          sandboxMode: 'read_only',
          systemPrompt: 'E2E_BWRAP_SYSTEM_PROMPT',
        }),
      );
      try {
        let outText = '';
        const done = new Promise<void>((resolve) => {
          session.events((ev: HarnessEvent) => {
            if (ev.type === 'text_delta') outText += ev.text;
            if (ev.type === 'turn_ended') resolve();
          }, { afterSeq: 0 });
        });
        const res = await session.prompt({ inputId: 'p-r2-b1', text: 'read system prompt inside bwrap' });
        assert.equal(res.ok, true);
        await done;

        const info = JSON.parse(outText) as {
          promptFile: string | null;
          promptContent: string | null;
          promptReadError: string | null;
          childTmpDir: string | null;
          cwdWriteCode: string | null;
        };
        assert.ok(info.childTmpDir && /leaf-oar-tmp-/.test(info.childTmpDir), `Expected isolated child TMPDIR, got ${info.childTmpDir}`);
        assert.ok(info.promptFile && info.promptFile.includes('oar-'), `Expected OAR --system-prompt-file, got ${info.promptFile}`);
        assert.equal(info.promptReadError, null, `bwrap must bind parent-tmpdir OAR prompt file read-only: ${info.promptReadError}`);
        assert.equal(info.promptContent, 'E2E_BWRAP_SYSTEM_PROMPT');
        assert.equal(info.cwdWriteCode, 'EROFS', 'read_only bwrap must still block cwd writes with EROFS');
      } finally {
        await session.dispose();
      }
    });
  });

  it('[R2-NB1] expanded ACP runtime ids (grok, kimi, devin) enable acpFilter under sandboxed launchWrapper', async () => {
    await withTmpDir('leaf-oar-rev-r2-nb1-', async (dir) => {
      for (const runtimeId of ['grok', 'kimi', 'devin'] as const) {
        let capturedSpecPath: string | null = null;
        let capturedAcpFilter: unknown = null;
        await assert.rejects(
          () =>
            openExternalOarSession({
              runtimeId,
              driverId: `oar-${runtimeId}`,
              capabilities: OAR_OPENCODE_ACP_CAPABILITIES,
              options: {
                cwd: dir,
                sandboxMode: 'workspace_write',
                launchWrapper: async (req) => ({
                  bin: req.targetBin,
                  prefixArgs: [...req.targetBaseArgs],
                  sandboxed: true,
                }),
              },
              bin: process.execPath,
              loader: async () => ({
                defaultRuntimes: {
                  get: () => ({
                    id: runtimeId,
                    async session(_inst, opts) {
                      const env = opts.env as Record<string, string | null>;
                      capturedSpecPath = env[LEAF_OAR_ENVELOPE_SPEC_ENV] ?? null;
                      if (capturedSpecPath) {
                        const parsed = JSON.parse(fs.readFileSync(capturedSpecPath, 'utf8')) as {
                          acpFilter?: unknown;
                        };
                        capturedAcpFilter = parsed.acpFilter ?? null;
                      }
                      throw new Error('stop-after-inspect');
                    },
                  }),
                },
              }),
            }),
        );
        assert.deepEqual(capturedAcpFilter, {
          disableHostTerminal: true,
          cancelPermissions: false,
        });
      }
    });
  });
});

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (process.platform === 'linux') {
    const ident = readProcessIdentity(pid, { platform: 'linux' });
    if (ident && isZombieState(ident.state)) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function applyTombstoneOverlay(overlay: Record<string, string | null>): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = scrubLiveLeafEnv(process.env);
  for (const [k, v] of Object.entries(overlay)) {
    if (v === null) delete childEnv[k];
    else childEnv[k] = v;
  }
  return childEnv;
}

interface ConnectedMember {
  readonly role: string;
  readonly pid: number;
  readonly closed: Promise<void>;
}

/**
 * Pure event-driven local TCP lifecycle tracker: child processes connect on startup,
 * announce `{ role, pid }`, and keep the socket open until reaped by the OS kernel.
 * Zero polling loops; socket `'close'` fires the instant the kernel closes the dead process's fd.
 */
async function createProcessLifecycleTracker(expectedRoles: readonly string[]): Promise<{
  readonly port: number;
  waitForConnected(): Promise<Map<string, ConnectedMember>>;
  close(): Promise<void>;
}> {
  const members = new Map<string, ConnectedMember>();
  const sockets = new Set<net.Socket>();
  let resolveReady!: (m: Map<string, ConnectedMember>) => void;
  let readyResolved = false;
  const readyPromise = new Promise<Map<string, ConnectedMember>>((resolve) => {
    resolveReady = resolve;
  });

  const checkAllConnected = (): void => {
    if (readyResolved) return;
    if (expectedRoles.every((r) => members.has(r))) {
      readyResolved = true;
      resolveReady(members);
    }
  };

  const server = net.createServer((sock) => {
    sockets.add(sock);
    let closedResolve!: () => void;
    const closed = new Promise<void>((resolve) => {
      closedResolve = resolve;
    });
    sock.once('close', () => {
      sockets.delete(sock);
      closedResolve();
    });
    sock.on('error', () => {});
    let buf = '';
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const parsed = JSON.parse(line) as { role: string; pid: number };
        members.set(parsed.role, { role: parsed.role, pid: parsed.pid, closed });
        checkAllConnected();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as net.AddressInfo;

  return {
    port: addr.port,
    waitForConnected: () => readyPromise,
    async close(): Promise<void> {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('OAR launcher orphan prevention, failure classification parity, and contextWindow fallback', () => {
  it('[P0-1a] launcher termination grace exceeds spec.graceMs so ProcessEnvelope escalates to SIGKILL on SIGTERM-ignoring child process group without orphaning', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX detached process-group SIGKILL escalation test');
      return;
    }
    await withTmpDir('leaf-oar-lnch-p01a-', async (dir) => {
      const tracker = await createProcessLifecycleTracker(['child', 'grandchild']);
      const gcScript = path.join(dir, 'stubborn-gc.cjs');
      await fsp.writeFile(
        gcScript,
        [
          'process.on("SIGTERM", () => {});',
          'process.on("SIGINT", () => {});',
          'const net = require("node:net");',
          'const s = net.connect(Number(process.argv[2]), "127.0.0.1", () => {',
          '  s.write(JSON.stringify({ role: "grandchild", pid: process.pid }) + String.fromCharCode(10));',
          '});',
          'setInterval(() => {}, 10000);',
        ].join('\n'),
        'utf8',
      );
      const stubbornScript = path.join(dir, 'stubborn-tree.cjs');
      await fsp.writeFile(
        stubbornScript,
        [
          'process.on("SIGTERM", () => {});',
          'process.on("SIGINT", () => {});',
          'const { spawn } = require("node:child_process");',
          'const net = require("node:net");',
          'const gcPath = process.argv[2];',
          'const port = Number(process.argv[3]);',
          'spawn(process.execPath, [gcPath, String(port)], { stdio: "ignore" });',
          'const sock = net.connect(port, "127.0.0.1", () => {',
          '  sock.write(JSON.stringify({ role: "child", pid: process.pid }) + String.fromCharCode(10));',
          '});',
          'setInterval(() => {}, 10000);',
        ].join('\n'),
        'utf8',
      );

      let launcherPid = 0;
      let launcherExitPromise: Promise<void> = Promise.resolve();
      const ac = new AbortController();

      // Use cancelGraceMs = 700 (> old hardcoded 600ms launcher kill grace!) so under the old bug
      // launcherPid would have been SIGKILLed at 600ms BEFORE ProcessEnvelope.stop() escalated at 700ms!
      const openPromise = openExternalOarSession({
        runtimeId: 'claude',
        driverId: 'oar-claude',
        capabilities: OAR_CLAUDE_CAPABILITIES,
        options: { cwd: dir, signal: ac.signal },
        bin: process.execPath,
        baseArgs: [stubbornScript, gcScript, String(tracker.port)],
        cancelGraceMs: 700,
        loader: async () => ({
          defaultRuntimes: {
            get: () => ({
              id: 'claude',
              session(installation, sessionOpts) {
                const cmd = String(installation.command);
                const childEnv = applyTombstoneOverlay((sessionOpts.env ?? {}) as Record<string, string | null>);
                const child = spawn(cmd, [], { cwd: dir, env: childEnv, stdio: 'ignore' });
                launcherPid = child.pid ?? 0;
                launcherExitPromise = new Promise<void>((resolve) => {
                  child.once('exit', () => resolve());
                });
                return new Promise<ExternalOarSession>((_resolve, reject) => {
                  child.once('exit', () => reject(new Error('launcher exited')));
                });
              },
            }),
          },
        }),
      });

      let childPid = 0;
      let grandchildPid = 0;
      try {
        const connected = await tracker.waitForConnected();
        const childMember = connected.get('child')!;
        const gcMember = connected.get('grandchild')!;
        childPid = childMember.pid;
        grandchildPid = gcMember.pid;
        assert.equal(isPidAlive(childPid), true);
        assert.equal(isPidAlive(grandchildPid), true);

        ac.abort();
        await assert.rejects(
          () => openPromise,
          (err: unknown) => err instanceof Error && err.name === 'AbortError',
        );

        await Promise.all([launcherExitPromise, childMember.closed, gcMember.closed]);
        // Brief micro-yield after socket close for kernel waitpid status settle
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(isPidAlive(launcherPid), false, 'launcherPid must be terminated');
        assert.equal(isPidAlive(childPid), false, 'stubborn childPid must be reaped');
        assert.equal(isPidAlive(grandchildPid), false, 'stubborn grandchildPid must be reaped');
      } finally {
        await tracker.close();
        for (const p of [launcherPid, childPid, grandchildPid]) {
          if (p > 1) {
            try { process.kill(-p, 'SIGKILL'); } catch {}
            try { process.kill(p, 'SIGKILL'); } catch {}
          }
        }
      }
    });
  });

  it('[P0-1b] terminateLauncherPid reaps detached -childPid process group when wedged launcherPid reaches SIGKILL', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX detached process-group SIGKILL fallback test');
      return;
    }
    const tracker = await createProcessLifecycleTracker(['launcher', 'child', 'grandchild']);

    const wedgedLauncher = spawn(
      process.execPath,
      [
        '-e',
        [
          'process.on("SIGTERM", () => {});',
          'const s = require("node:net").connect(Number(process.argv[1]), "127.0.0.1", () => {',
          '  s.write(JSON.stringify({ role: "launcher", pid: process.pid }) + String.fromCharCode(10));',
          '});',
          'setInterval(() => {}, 10000);',
        ].join(' '),
        String(tracker.port),
      ],
      { detached: true, stdio: 'ignore' },
    );
    const launcherExited = new Promise<void>((resolve) => wedgedLauncher.once('exit', () => resolve()));

    const gcInline = [
      'process.on("SIGTERM", () => {});',
      'const gs = require("node:net").connect(Number(process.argv[1]), "127.0.0.1", () => {',
      '  gs.write(JSON.stringify({ role: "grandchild", pid: process.pid }) + String.fromCharCode(10));',
      '});',
      'setInterval(() => {}, 10000);',
    ].join(' ');

    const detachedChildLeader = spawn(
      process.execPath,
      [
        '-e',
        [
          'process.on("SIGTERM", () => {});',
          'const { spawn } = require("node:child_process");',
          'const net = require("node:net");',
          'const port = Number(process.argv[1]);',
          'spawn(process.execPath, ["-e", process.argv[2], String(port)], { stdio: "ignore" });',
          'const cs = net.connect(port, "127.0.0.1", () => {',
          '  cs.write(JSON.stringify({ role: "child", pid: process.pid }) + String.fromCharCode(10));',
          '});',
          'setInterval(() => {}, 10000);',
        ].join(' '),
        String(tracker.port),
        gcInline,
      ],
      { detached: true, stdio: 'ignore' },
    );
    const childLeaderExited = new Promise<void>((resolve) => detachedChildLeader.once('exit', () => resolve()));

    let lPid = 0;
    let cPid = 0;
    let gPid = 0;
    try {
      const connected = await tracker.waitForConnected();
      const lMember = connected.get('launcher')!;
      const cMember = connected.get('child')!;
      const gMember = connected.get('grandchild')!;
      lPid = lMember.pid;
      cPid = cMember.pid;
      gPid = gMember.pid;
      assert.equal(isPidAlive(lPid), true);
      assert.equal(isPidAlive(cPid), true);
      assert.equal(isPidAlive(gPid), true);

      await terminateLauncherPid(lPid, 120, cPid);
      await Promise.all([launcherExited, childLeaderExited, lMember.closed, cMember.closed, gMember.closed]);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(isPidAlive(lPid), false);
      assert.equal(isPidAlive(cPid), false);
      assert.equal(isPidAlive(gPid), false);
    } finally {
      await tracker.close();
      for (const p of [lPid, cPid, gPid]) {
        if (p > 1) {
          try { process.kill(-p, 'SIGKILL'); } catch {}
          try { process.kill(p, 'SIGKILL'); } catch {}
        }
      }
    }
  });

  it('[P0-1c] mid-open abort does not abandon metaPath polling after 400ms while slow multi-stage startup (`opencode --version` -> `opencode acp`) is still in flight', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX multi-stage slow-open launcher reap test');
      return;
    }
    await withTmpDir('leaf-oar-lnch-p01c-', async (dir) => {
      const fakeSlowOpencode = path.join(dir, 'fake-slow-opencode.cjs');
      await fsp.writeFile(
        fakeSlowOpencode,
        `process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});
if (process.argv.includes('--version')) {
  process.stdout.write('opencode 2.3.0\\n');
  process.exit(0);
}
const { spawn } = require('node:child_process');
spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 10000);'], { stdio: 'ignore' });
setInterval(() => {}, 10000);
`,
        'utf8',
      );

      let sessionEntered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        sessionEntered = resolve;
      });
      let stage2LauncherPid = 0;
      let resolveStage2Exited!: () => void;
      const stage2ExitedPromise = new Promise<void>((resolve) => {
        resolveStage2Exited = resolve;
      });

      const ac = new AbortController();
      const openPromise = openExternalOarSession({
        runtimeId: 'opencode',
        driverId: 'oar-opencode',
        capabilities: OAR_OPENCODE_ACP_CAPABILITIES,
        options: { cwd: dir, signal: ac.signal },
        bin: process.execPath,
        baseArgs: [fakeSlowOpencode],
        cancelGraceMs: 150,
        loader: async () => ({
          defaultRuntimes: {
            get: () => ({
              id: 'opencode',
              async session(installation, sessionOpts) {
                const cmd = String(installation.command);
                const childEnv = applyTombstoneOverlay((sessionOpts.env ?? {}) as Record<string, string | null>);
                sessionEntered();

                // Simulate slow >400ms `--version` / preflight phase AFTER abort has already fired
                await new Promise((r) => setTimeout(r, 550));
                await new Promise<void>((resolve) => {
                  const ver = spawn(cmd, ['--version'], { cwd: dir, env: childEnv, stdio: 'ignore' });
                  ver.once('exit', () => resolve());
                });

                // Stage 2: spawn persistent `opencode acp` well after the old 400ms cutoff.
                // Under the old 400ms bug, metaPath polling had already given up so `acp` hung forever!
                const acp = spawn(cmd, ['acp'], { cwd: dir, env: childEnv, stdio: 'ignore' });
                stage2LauncherPid = acp.pid ?? 0;
                await new Promise<void>((resolve) => {
                  acp.once('exit', () => {
                    resolveStage2Exited();
                    resolve();
                  });
                });
                throw new Error('ACP handshake aborted after slow startup');
              },
            }),
          },
        }),
      });

      await enteredPromise;
      ac.abort();
      await assert.rejects(
        () => openPromise,
        (err: unknown) => err instanceof Error && err.name === 'AbortError',
      );

      try {
        await stage2ExitedPromise;
        await new Promise((r) => setTimeout(r, 30));
        assert.ok(stage2LauncherPid > 1, 'stage 2 launcher must have been spawned after 550ms');
        assert.equal(isPidAlive(stage2LauncherPid), false, 'stage 2 launcher spawned >400ms post-abort must be terminated');
      } finally {
        if (stage2LauncherPid > 1) {
          try { process.kill(-stage2LauncherPid, 'SIGKILL'); } catch {}
          try { process.kill(stage2LauncherPid, 'SIGKILL'); } catch {}
        }
      }
    });
  });

  it('[P1-3] buildClassifiedFailureFromOar preserves specific terminal/non-retryable classifyFailure kinds when OAR reports generic `provider`', () => {
    const now = 1_700_000_000_000;

    const cases: ReadonlyArray<{
      readonly reason: string;
      readonly status?: number;
      readonly expectedKind: string;
      readonly expectedRetryable: boolean;
    }> = [
      {
        reason: 'Prompt is too long: maximum context length exceeded (210000 > 200000)',
        expectedKind: 'context_length',
        expectedRetryable: false,
      },
      {
        reason: 'Credit balance too low to complete request',
        status: 402,
        expectedKind: 'billing',
        expectedRetryable: false,
      },
      {
        reason: 'Request cancelled by caller',
        expectedKind: 'cancelled',
        expectedRetryable: false,
      },
      {
        reason: 'Authentication failed: invalid API key',
        status: 401,
        expectedKind: 'auth',
        expectedRetryable: false,
      },
      {
        reason: 'Usage limit reached, resets in 2h',
        expectedKind: 'quota',
        expectedRetryable: false,
      },
      {
        reason: 'Too many requests (rate limit)',
        status: 429,
        expectedKind: 'rate_limited',
        expectedRetryable: true,
      },
      {
        reason: 'Requested model does not exist',
        status: 404,
        expectedKind: 'model_unavailable',
        expectedRetryable: false,
      },
      {
        reason: 'Upstream service overloaded, try again',
        status: 529,
        expectedKind: 'overloaded',
        expectedRetryable: true,
      },
    ];

    for (const tc of cases) {
      const classified = buildClassifiedFailureFromOar(
        {
          failure: 'provider',
          reason: tc.reason,
          ...(tc.status !== undefined ? { status: tc.status } : {}),
        },
        now,
      );
      assert.equal(
        classified.kind,
        tc.expectedKind,
        `Expected generic OAR failure="provider" with reason=${JSON.stringify(tc.reason)} to preserve ${tc.expectedKind}, got ${classified.kind}`,
      );
      assert.equal(classified.retryable, tc.expectedRetryable);
    }

    const genericProvider = buildClassifiedFailureFromOar(
      { failure: 'provider', reason: 'Unexpected upstream gateway payload error' },
      now,
    );
    assert.equal(genericProvider.kind, 'provider');
    assert.equal(genericProvider.retryable, true);

    const explicitTooLarge = buildClassifiedFailureFromOar(
      { failure: 'input_too_large', reason: 'Turn failed' },
      now,
    );
    assert.equal(explicitTooLarge.kind, 'context_length');
    assert.equal(explicitTooLarge.retryable, false);
  });

  it('preserves a window without occupancy and never treats an unconfirmed compaction as success', () => {
    const mapper = createOarEventMapper({ fromOarInputId: (id) => id });
    const ctx = { sessionId: 's', agentPath: [], isRoot: true, receivedAt: 1, native: {}, frameHasTurnEnded: false };
    const usage = (contextWindow: unknown) => mapper.mapEvent({
      kind: 'usage', usage: { context: { tokens: null, contextWindow } },
    }, ctx);
    for (const invalid of [undefined, null, 0, -1, 1.5, Infinity, NaN, '128000']) assert.equal(usage(invalid), null);
    const reading = usage(200_000);
    assert.ok(reading?.type === 'usage_updated');
    assert.equal(reading.contextWindow, 200_000);
    assert.equal(reading.contextTokens, undefined);
    assert.equal(reading.usage.inputTokens, 0);
    for (const outcome of ['aborted', 'failed', undefined]) {
      const op = { compactionId: 'op', requestId: 'req', reason: 'stopped', trigger: 'manual' };
      assert.deepEqual(mapper.mapEvent({ kind: 'compaction_ended', outcome, ...op }, ctx), {
        type: 'compaction_updated', phase: outcome ?? 'unknown', ...op,
      });
    }
  });

  it('[P2-1] forwards driver contextWindow through openExternalOarSession -> adaptExternalOarSession -> createOarEventMapper when upstream OAR omits contextWindow', async () => {
    const mapper = createOarEventMapper({
      fromOarInputId: (id) => id,
      fallbackContextWindow: 128_000,
    });
    const mappedOmitted = mapper.mapEvent(
      {
        kind: 'usage',
        usage: {
          tokens: { input: 1_200, output: 300 },
          context: { tokens: 1_500 },
        },
      },
      {
        sessionId: 's1',
        isRoot: true,
        agentPath: [],
        receivedAt: 1_000,
        native: {},
        frameHasTurnEnded: false,
      },
    );
    assert.ok(mappedOmitted && mappedOmitted.type === 'usage_updated');
    assert.equal(mappedOmitted.contextTokens, 1_500);
    assert.equal(mappedOmitted.contextWindow, 128_000);

    let emitAdaptedRaw: ((rec: Record<string, unknown>) => void) | null = null;
    const fakeAdaptedSession: ExternalOarSession = {
      id: 'sess-adapt-cw',
      async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
      async queue() { return { request: { id: 'r2' }, response: { body: { kind: 'accepted' } } }; },
      async abort() { return { request: { id: 'r3' }, response: { body: { kind: 'accepted' } } }; },
      rawEvents(obs) { emitAdaptedRaw = obs; return () => { emitAdaptedRaw = null; }; },
      async dispose() {},
    };
    const adaptedKernel = new HarnessSessionKernel(
      adaptExternalOarSession('oar-claude', OAR_CLAUDE_CAPABILITIES, fakeAdaptedSession, {
        fallbackContextWindow: 200_000,
      }),
    );
    try {
      emitAdaptedRaw!({
        kind: 'frame',
        sessionId: 'sess-adapt-cw',
        agentPath: [],
        receivedAt: Date.now(),
        body: {
          type: 'usage',
          events: [{ kind: 'usage', usage: { context: { tokens: 42_000 } } }],
        },
      });
      assert.deepEqual(adaptedKernel.contextUsage().value, { used: 42_000, window: 200_000 });
    } finally {
      await adaptedKernel.dispose();
    }

    await withTmpDir('leaf-oar-lnch-p21-', async (dir) => {
      let emitDriverRaw: ((rec: Record<string, unknown>) => void) | null = null;
      const driver = new OarClaudeDriver({
        bin: process.execPath,
        contextWindow: 256_000,
        externalOarLoader: async () => ({
          defaultRuntimes: {
            get: () => ({
              id: 'claude',
              async session() {
                return {
                  id: 'sess-driver-cw',
                  async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
                  async queue() { return { request: { id: 'r2' }, response: { body: { kind: 'accepted' } } }; },
                  async abort() { return { request: { id: 'r3' }, response: { body: { kind: 'accepted' } } }; },
                  rawEvents(obs) {
                    emitDriverRaw = obs;
                    return () => { emitDriverRaw = null; };
                  },
                  async dispose() {},
                };
              },
            }),
          },
        }),
      });

      const kernel = new HarnessSessionKernel(await driver.open({ cwd: dir }));
      try {
        emitDriverRaw!({
          kind: 'frame',
          sessionId: 'sess-driver-cw',
          agentPath: [],
          receivedAt: Date.now(),
          body: {
            type: 'usage',
            events: [
              {
                kind: 'usage',
                usage: {
                  tokens: { input: 8_000, output: 1_500 },
                  context: { tokens: 9_500 },
                },
              },
            ],
          },
        });
        assert.deepEqual(kernel.contextUsage().value, { used: 9_500, window: 256_000 });

        emitDriverRaw!({
          kind: 'frame',
          sessionId: 'sess-driver-cw',
          agentPath: [],
          receivedAt: Date.now(),
          body: {
            type: 'usage',
            events: [
              {
                kind: 'usage',
                usage: {
                  tokens: { input: 10_000, output: 2_000 },
                  context: { tokens: 12_000, contextWindow: 1_000_000 },
                },
              },
            ],
          },
        });
        assert.deepEqual(kernel.contextUsage().value, { used: 12_000, window: 1_000_000 });
      } finally {
        await kernel.dispose();
      }
    });
  });
});

describe('sibling-Node ABI pairing, Windows ProcessEnvelope LocalProcessSpawner, and launcher meta envelopeId', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects native ELF/Mach-O/PE binaries vs scripts and pairs script CLIs with sibling node on PATH (including Windows twin-key cleanup)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-abi-abi-'));
    tempDirs.push(tmp);

    const sidecarNodeDir = path.join(tmp, 'node24', 'bin');
    const nvmNodeDir = path.join(tmp, 'nvm-v22', 'bin');
    const noNodeDir = path.join(tmp, 'standalone', 'bin');
    fs.mkdirSync(sidecarNodeDir, { recursive: true });
    fs.mkdirSync(nvmNodeDir, { recursive: true });
    fs.mkdirSync(noNodeDir, { recursive: true });
    const realSidecarNodeDir = fs.realpathSync.native(sidecarNodeDir);
    const realNvmNodeDir = fs.realpathSync.native(nvmNodeDir);
    const posixShellShebang = `${String.fromCharCode(35, 33)}/bin/sh\n`;

    // Create sibling POSIX `node` + script CLI `claude` + native ELF `codex-bin`
    const nvmNode = path.join(nvmNodeDir, 'node');
    fs.writeFileSync(nvmNode, `${posixShellShebang}echo v22\n`, { mode: 0o755 });
    const scriptCli = path.join(nvmNodeDir, 'claude');
    fs.writeFileSync(scriptCli, 'console.log("ok");\n', { mode: 0o755 });
    const nativeElf = path.join(nvmNodeDir, 'codex-native');
    fs.writeFileSync(nativeElf, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]), { mode: 0o755 });
    const nativeMachO = path.join(nvmNodeDir, 'codex-macho');
    fs.writeFileSync(nativeMachO, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00]), { mode: 0o755 });
    const nativePe = path.join(nvmNodeDir, 'codex.exe');
    fs.writeFileSync(nativePe, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
    const scriptWithoutSiblingNode = path.join(noNodeDir, 'tool');
    fs.writeFileSync(scriptWithoutSiblingNode, 'console.log("standalone");\n', { mode: 0o755 });

    assert.equal(isNativeExecutable(scriptCli), false);
    assert.equal(isNativeExecutable(nativeElf), true);
    assert.equal(isNativeExecutable(nativeMachO), true);
    assert.equal(isNativeExecutable(nativePe), true);

    // 1. POSIX script CLI with compatible sibling node prepends nvm-v22 ahead of sidecar Node 24
    const basePosixEnv: NodeJS.ProcessEnv = { PATH: `${sidecarNodeDir}${path.delimiter}${nvmNodeDir}${path.delimiter}/usr/bin` };
    const pairedPosix = withCliRuntimeOnPath(scriptCli, basePosixEnv, { platform: 'linux' });
    const canonicalPath = (value: string | undefined): string =>
      (value ?? '').split(path.delimiter).map((segment) => fs.realpathSync.native(segment)).join(path.delimiter);
    assert.equal(canonicalPath(pairedPosix.PATH), `${realNvmNodeDir}${path.delimiter}${realSidecarNodeDir}${path.delimiter}/usr/bin`);

    // Also works when invoked via bare command name on PATH
    const pairedBare = withCliRuntimeOnPath('claude', basePosixEnv, { platform: 'linux' });
    assert.equal(canonicalPath(pairedBare.PATH), `${realNvmNodeDir}${path.delimiter}${realSidecarNodeDir}${path.delimiter}/usr/bin`);

    // 2. Native binary is NOT reordered even with sibling node
    assert.equal(withCliRuntimeOnPath(nativeElf, basePosixEnv, { platform: 'linux' }), basePosixEnv);

    // 3. Script CLI without sibling node is NOT reordered
    assert.equal(withCliRuntimeOnPath(scriptWithoutSiblingNode, basePosixEnv, { platform: 'linux' }), basePosixEnv);

    // 4. Windows `.cmd` shim with sibling `node.exe`: prepends dir and strips alternate-case `Path`/`PATH` twin keys
    const winDir = path.join(tmp, 'fnm-v22');
    fs.mkdirSync(winDir, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(winDir, 'node.exe'));
    const winJs = path.join(winDir, 'cli.js');
    fs.writeFileSync(winJs, 'console.log("ok");\n', 'utf8');
    const winCmd = path.join(winDir, 'codex.cmd');
    fs.writeFileSync(winCmd, '@ECHO off\r\n"%~dp0\\cli.js" %*\r\n', 'utf8');

    const winEnvWithTwins: NodeJS.ProcessEnv = {
      Path: `C:\\SidecarNode24;${winDir}`,
      PATH: 'C:\\ShadowedTwin',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    };
    const launched = resolveLaunchCommand(winCmd, ['--version'], winEnvWithTwins, 'win32');
    assert.equal(launched.command, path.join(winDir, 'node.exe'));
    assert.deepEqual(launched.args, [winJs, '--version']);
    // Merges both Windows values under a single key, with the sibling node first.
    assert.equal(launched.env.Path, `${winDir};C:\\ShadowedTwin;C:\\SidecarNode24`);
    assert.equal('PATH' in launched.env, false, 'alternate-case Windows PATH twin key must be deleted');
  });

  it('OarCodexDriver pairs script CLI with sibling node in the env overlay passed to upstream OAR', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-abi-oar-abi-'));
    tempDirs.push(tmp);
    const sidecarNodeDir = path.join(tmp, 'node24', 'bin');
    const nvmNodeDir = path.join(tmp, 'nvm-v22', 'bin');
    fs.mkdirSync(sidecarNodeDir, { recursive: true });
    fs.mkdirSync(nvmNodeDir, { recursive: true });
    const realNvmNodeDir = fs.realpathSync.native(nvmNodeDir);
    const posixShellShebang = `${String.fromCharCode(35, 33)}/bin/sh\n`;
    fs.writeFileSync(path.join(nvmNodeDir, 'node'), `${posixShellShebang}echo v22\n`, { mode: 0o755 });
    const fakeCodexScript = path.join(nvmNodeDir, 'codex');
    fs.writeFileSync(fakeCodexScript, 'console.log("codex-script");\n', { mode: 0o755 });

    let capturedPath: string | null | undefined;
    const fakeOarMod: ExternalOarModule = {
      defaultRuntimes: {
        get(id: string) {
          if (id !== 'codex') return undefined;
          return {
            id: 'codex',
            async session(_installation, options) {
              capturedPath = (options.env as Record<string, string | null>).PATH;
              return {
                id: 'thr-abi-1',
                async prompt() { return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } }; },
                async queue() { throw new Error('unexpected queue'); },
                async abort() { return { request: { id: 'r2' }, response: { body: { kind: 'accepted' } } }; },
                rawEvents: () => () => {},
                async dispose() {},
              };
            },
          };
        },
      },
    };

    const drv = new OarCodexDriver({
      bin: fakeCodexScript,
      defaultEnv: { PATH: `${sidecarNodeDir}${path.delimiter}${nvmNodeDir}${path.delimiter}/usr/bin` },
      externalOarLoader: async () => fakeOarMod,
    });
    const spi = await drv.open({ cwd: tmp });
    await spi.dispose();

    assert.ok(typeof capturedPath === 'string');
    assert.equal(fs.realpathSync.native(capturedPath.split(path.delimiter)[0]), realNvmNodeDir);
  });

  it('LocalProcessSpawner routes Windows spawns through ProcessEnvelope (Job Object / orphan sweep) on killTree, natural exit, and spawn error', async () => {
    const capturedOpts: ProcessEnvelopeOptions[] = [];
    const stopCalls: Array<{ reason?: string; graceMs?: number }> = [];
    let waitForTeardownCalls = 0;

    const makeFakeEnvelope = (failOnSpawn: boolean) => (opts: ProcessEnvelopeOptions): ProcessEnvelopeLike => {
      capturedOpts.push(opts);
      const ee = new EventEmitter();
      let exitCode: number | null = null;
      const child = Object.assign(ee, {
        pid: 61234,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        get exitCode() { return exitCode; },
        signalCode: null as NodeJS.Signals | null,
      }) as unknown as ChildProcess;

      queueMicrotask(() => {
        if (failOnSpawn) {
          ee.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
        } else {
          ee.emit('spawn');
        }
      });

      return {
        child,
        pid: 61234,
        backend: 'leaf-proc-native',
        async stop(stopOpts) {
          stopCalls.push(stopOpts ?? {});
          if (exitCode === null) {
            exitCode = 1;
            ee.emit('exit', 1, null);
          }
        },
        async waitForTeardown() {
          waitForTeardownCalls += 1;
        },
      };
    };

    // 1. Active killTree + cleanup
    const spawner = new LocalProcessSpawner({
      platform: 'win32',
      createProcessEnvelope: makeFakeEnvelope(false),
    });
    const handle = await spawner.spawn({
      bin: 'missing-cli',
      args: ['--flag'],
      cwd: os.tmpdir(),
      env: { PATH: '', SystemRoot: 'C:\\Windows' },
      stdio: 'pipe-all',
    });
    assert.equal(capturedOpts.length, 1);
    assert.equal(capturedOpts[0]!.bin, 'C:\\Windows\\System32\\missing-cli', 'must never pass bare name to ProcessEnvelope');
    assert.equal(capturedOpts[0]!.sweepOnNaturalExit, true);
    assert.equal(capturedOpts[0]!.registerHostShutdown, true);
    assert.equal(capturedOpts[0]!.resolveWindowsShims, false);

    await handle.killTree(200);
    assert.equal(stopCalls.length, 1);
    assert.equal(stopCalls[0]!.reason, 'explicit-stop');
    await handle.cleanup();
    assert.equal(waitForTeardownCalls, 1);

    // 2. Natural exit -> cleanup awaits waitForTeardown() so orphan grandchild sweep completes
    const handle2 = await spawner.spawn({
      bin: 'C:\\tools\\codex.exe',
      args: [],
      cwd: os.tmpdir(),
      env: {},
      stdio: 'stdin-ignore',
    });
    handle2.child.emit('exit', 0, null);
    await handle2.cleanup();
    assert.equal(waitForTeardownCalls, 2);

    // 3. Spawn error -> stops envelope cleanly and rethrows
    const failingSpawner = new LocalProcessSpawner({
      platform: 'win32',
      createProcessEnvelope: makeFakeEnvelope(true),
    });
    await assert.rejects(
      () => failingSpawner.spawn({ bin: 'missing', args: [], cwd: os.tmpdir(), env: {}, stdio: 'stdin-ignore' }),
      /ENOENT/,
    );
    assert.equal(stopCalls.length, 2);
  });

  it('envelope-launcher persists envelopeId in meta.json for crash-safe descendant teardown', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-abi-meta-'));
    tempDirs.push(tmp);
    const ctrl = await createLauncherControlDir({
      spec: {
        targetBin: process.execPath,
        prefixArgs: ['-e', 'process.exit(0)'],
        cwd: tmp,
      },
    });
    try {
      execFileSync(ctrl.shimPath, [], {
        cwd: tmp,
        env: {
          ...scrubLiveLeafEnv(process.env),
          [LEAF_OAR_ENVELOPE_SPEC_ENV]: ctrl.specPath,
          [LEAF_OAR_NODE_BIN_ENV]: process.execPath,
          [LEAF_OAR_LAUNCHER_PATH_ENV]: ctrl.launcherPath,
        },
        stdio: 'ignore',
        timeout: 10_000,
      });
      const meta = readLauncherMetaSync(ctrl.metaPath);
      assert.ok(meta, 'expected meta.json written by envelope-launcher');
      assert.ok(typeof meta.envelopeId === 'string' && meta.envelopeId.startsWith('leaf-env-'), `expected envelopeId in meta.json, got ${JSON.stringify(meta)}`);
    } finally {
      await ctrl.cleanup();
    }
  });

  it('envelope-launcher persists startTime/launcherStartTime and terminateInFlightLauncherFromMeta refuses SIGKILL on recycled PIDs while reaping verified LEAF_ENVELOPE_ID orphans', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX detached PGID / LEAF_ENVELOPE_ID PID-wraparound SIGKILL guard test');
      return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-launcher-meta-'));
    tempDirs.push(tmp);

    // 1. Direct envelope-launcher.ts execution persists startTime + launcherStartTime + envelopeId in meta.json.
    const tsLauncherPath = path.resolve(import.meta.dirname, '../src/oar/envelope-launcher.ts');
    const ctrl = await createLauncherControlDir({
      spec: {
        targetBin: process.execPath,
        prefixArgs: ['-e', 'process.exit(0)'],
        cwd: tmp,
      },
    });
    try {
      execFileSync(process.execPath, [tsLauncherPath], {
        cwd: tmp,
        env: {
          ...scrubLiveLeafEnv(process.env),
          [LEAF_OAR_ENVELOPE_SPEC_ENV]: ctrl.specPath,
        },
        stdio: 'ignore',
        timeout: 10_000,
      });
      const writtenMeta = readLauncherMetaSync(ctrl.metaPath);
      assert.ok(writtenMeta, 'expected meta.json written by envelope-launcher.ts');
      assert.ok(
        typeof writtenMeta.envelopeId === 'string' && writtenMeta.envelopeId.startsWith('leaf-env-'),
        `expected envelopeId in meta.json, got ${JSON.stringify(writtenMeta)}`,
      );
      assert.ok(
        typeof writtenMeta.launcherStartTime === 'string' && writtenMeta.launcherStartTime.length > 0,
        `expected non-empty launcherStartTime in meta.json, got ${JSON.stringify(writtenMeta)}`,
      );
      assert.ok(
        writtenMeta.startTime === null || (typeof writtenMeta.startTime === 'string' && writtenMeta.startTime.length > 0),
        `expected startTime string or null in meta.json, got ${JSON.stringify(writtenMeta)}`,
      );
    } finally {
      await ctrl.cleanup();
    }

    // 2. Stale meta.json recovery when launcherPid & childPid wrapped around to unrelated processes:
    //    - Case A: meta.json written by lightweight runtime (has envelopeId, omits startTime):
    //      must NOT kill recycled untagged childPid or mismatched launcherPid, yet MUST reap real LEAF_ENVELOPE_ID orphan.
    //    - Case B: meta.json without envelopeId and mismatched startTime: must refuse to signal both recycled PIDs.
    const envId = `leaf-env-launcher-${process.pid}-${Date.now()}`;
    const innocentLauncher = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => process.exit(91)); console.log("ready"); setInterval(() => {}, 30000);'],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const innocentChild = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => process.exit(92)); console.log("ready"); setInterval(() => {}, 30000);'],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const taggedOrphan = spawn(
      process.execPath,
      ['-e', 'console.log("ready"); setInterval(() => {}, 30000);'],
      {
        detached: true,
        env: { ...scrubLiveLeafEnv(process.env), LEAF_ENVELOPE_ID: envId },
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );

    const exitPromises = [
      once(innocentLauncher, 'exit'),
      once(innocentChild, 'exit'),
      once(taggedOrphan, 'exit'),
    ];

    try {
      await Promise.all([
        once(innocentLauncher.stdout!, 'data'),
        once(innocentChild.stdout!, 'data'),
        once(taggedOrphan.stdout!, 'data'),
      ]);

      const runtimeMetaPath = path.join(tmp, 'runtime-meta.json');
      fs.writeFileSync(
        runtimeMetaPath,
        JSON.stringify({
          pid: innocentChild.pid,
          launcherPid: innocentLauncher.pid,
          launcherStartTime: 'stale-launcher-starttime',
          envelopeId: envId,
          args: [],
          spawnedBin: process.execPath,
          spawnedArgs: [],
        }),
        'utf8',
      );

      await terminateInFlightLauncherFromMeta(runtimeMetaPath, 50, 120);

      assert.equal(isPidAlive(innocentLauncher.pid!), true, 'recycled launcherPid must not be signaled');
      assert.equal(innocentLauncher.exitCode, null);
      assert.equal(
        isPidAlive(innocentChild.pid!),
        true,
        'recycled untagged childPid must NOT be hit by blind kill(-childPid, SIGKILL)',
      );
      assert.equal(innocentChild.exitCode, null);
      assert.equal(isPidAlive(taggedOrphan.pid!), false, 'verified LEAF_ENVELOPE_ID orphan must be reaped');

      const noEnvMetaPath = path.join(tmp, 'no-env-meta.json');
      fs.writeFileSync(
        noEnvMetaPath,
        JSON.stringify({
          pid: innocentChild.pid,
          startTime: 'stale-child-starttime',
          launcherPid: innocentLauncher.pid,
          launcherStartTime: 'stale-launcher-starttime',
          args: [],
          spawnedBin: process.execPath,
          spawnedArgs: [],
        }),
        'utf8',
      );

      await terminateInFlightLauncherFromMeta(noEnvMetaPath, 50, 120);
      assert.equal(isPidAlive(innocentLauncher.pid!), true);
      assert.equal(isPidAlive(innocentChild.pid!), true);
    } finally {
      for (const proc of [innocentLauncher, innocentChild, taggedOrphan]) {
        if (proc.pid && isPidAlive(proc.pid)) {
          try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
          try { process.kill(proc.pid, 'SIGKILL'); } catch {}
        }
      }
      await Promise.allSettled(exitPromises);
    }
  });

  it('resolveEnvelopeLauncherPath uses lightweight pure-ESM runtime without static @leaf/platform or .ts imports', async () => {
    const launcherPath = resolveEnvelopeLauncherPath();
    assert.ok(
      launcherPath.endsWith(path.join('packages', 'harness', 'bin', 'leaf-oar-launcher-runtime.mjs')),
      `Expected lightweight pure-ESM runtime launcher, got ${launcherPath}`,
    );
    const source = fs.readFileSync(launcherPath, 'utf8');
    const staticImports = [...source.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]!);
    assert.ok(staticImports.length > 0, 'Expected node:* built-in static imports');
    for (const spec of staticImports) {
      assert.ok(
        spec.startsWith('node:'),
        `Lightweight launcher runtime must only statically import node:* built-ins, found "${spec}"`,
      );
    }

    if (process.platform === 'linux') {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r79-launcher-rss-'));
      tempDirs.push(tmp);
      const readyFile = path.join(tmp, 'ready');
      const ctrl = await createLauncherControlDir({
        spec: {
          targetBin: process.execPath,
          prefixArgs: [
            '-e',
            `const fs=require('node:fs'); fs.writeFileSync(${JSON.stringify(readyFile)}, 'ok'); setTimeout(()=>{}, 30000);`,
          ],
          cwd: tmp,
          graceMs: 300,
        },
      });
      try {
        const proc = spawn(process.execPath, [ctrl.launcherPath], {
          cwd: tmp,
          env: { ...scrubLiveLeafEnv(process.env), [LEAF_OAR_ENVELOPE_SPEC_ENV]: ctrl.specPath },
          stdio: 'ignore',
        });
        try {
          await new Promise<void>((resolve, reject) => {
            const watcher = fs.watch(tmp, (_ev, name) => {
              if (name === 'ready' || fs.existsSync(readyFile)) {
                watcher.close();
                clearTimeout(timer);
                resolve();
              }
            });
            const timer = setTimeout(() => {
              watcher.close();
              reject(new Error('Timed out waiting for child ready file'));
            }, 5_000);
            if (fs.existsSync(readyFile)) {
              watcher.close();
              clearTimeout(timer);
              resolve();
            }
          });
          const statusTxt = fs.readFileSync(`/proc/${proc.pid}/status`, 'utf8');
          const rssMatch = /VmRSS:\s+(\d+)\s+kB/.exec(statusTxt);
          assert.ok(rssMatch, 'Expected VmRSS in /proc/<pid>/status');
          const rssMb = Number(rssMatch[1]) / 1024;
          assert.ok(
            rssMb < 75,
            `Expected lightweight launcher RSS < 75 MB (was ~97 MB with TS+@leaf/platform barrel), got ${rssMb.toFixed(1)} MB`,
          );
        } finally {
          proc.kill('SIGTERM');
          await new Promise<void>((resolve) => proc.once('exit', () => resolve()));
        }
      } finally {
        await ctrl.cleanup();
      }
    }
  });
});
