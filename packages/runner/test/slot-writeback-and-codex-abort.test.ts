import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { it, type TestContext } from 'node:test';
import { createDelegateAdapter, createExecdClient, createExecdDaemon, type DelegateRunResult } from '../../execd/src/index.ts';
import { snapshotSlotCredentialFiles, withSlotCredentialLock, writebackSlotCredentialsLocked } from '../src/credential-lock.ts';
import { createRunnerHarnessRegistry, runDirectHarnessAttempt, runDirectHarnessDelegateAttempt, type DirectHarnessAttemptConfig } from '../src/harness-turn-executors.ts';
import { createTurnWatchdog } from '../src/turn-watchdog.ts';
import { PersistentWorkerLifecycleManager } from '../src/worker-lifecycle.ts';

const linux = { skip: process.platform !== 'linux', timeout: 12_000 };
function isolatedDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-slot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it('refuses a late timestamp-less write with a stale seed baseline', async t => {
  const dir = isolatedDir(t);
  const seedHomeDir = path.join(dir, 'seed');
  const actorHomeDir = path.join(dir, 'actor');
  const opts = { dbPath: path.join(dir, 'state.db'), slotId: 'slot', seedHomeDir, actorHomeDir, credentialSyncPaths: ['login'] };
  for (const home of [seedHomeDir, actorHomeDir]) {
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, 'login'), 'initial');
  }
  const baselineSeedSnapshots = snapshotSlotCredentialFiles(seedHomeDir, opts);
  const baselineActorSnapshots = snapshotSlotCredentialFiles(actorHomeDir, opts);
  fs.writeFileSync(path.join(seedHomeDir, 'login'), 'peer');
  fs.writeFileSync(path.join(actorHomeDir, 'login'), 'late');
  const later = Date.now() / 1000 + 60;
  fs.utimesSync(path.join(actorHomeDir, 'login'), later, later);
  const result = await writebackSlotCredentialsLocked({ ...opts, baselineActorSnapshots, baselineSeedSnapshots });
  assert.equal(result.skippedFiles[0]?.reason, 'seed_changed_since_baseline');
  assert.equal(fs.readFileSync(path.join(seedHomeDir, 'login'), 'utf8'), 'peer');
});

function fixture(t: TestContext, watchdogOpts?: { stalledToolTimeoutMs?: number; cancelGraceMs?: number }) {
  const cwd = isolatedDir(t);
  const bin = path.join(cwd, 'codex.mjs');
  fs.writeFileSync(bin, `#!/usr/bin/env node
import readline from 'node:readline';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const send = m => console.log(JSON.stringify(m));
const threadId = 'thread';
const turn = { id: 'turn' };
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.172.0' } });
  if (method === 'thread/start' || method === 'thread/resume') {
    if (fs.existsSync('preexisting')) {
      const job = spawn('sleep', ['10'], { detached: true, stdio: 'ignore' });
      fs.writeFileSync('earlier', String(job.pid));
      process.stdin.once('end', () => job.kill());
    }
    send({ id, result: { thread: { id: threadId }, model: 'gpt-5' } });
  }
  if (method === 'turn/start') {
    fs.writeFileSync('started', JSON.stringify({ pid: process.pid, home: process.env.HOME }));
    const text = params.input[0].text;
    if (text === 'rotate-hang') {
      fs.writeFileSync(process.env.HOME + '/.codex/auth.json', '{"version":2}');
      fs.writeFileSync('rotated', '');
      return;
    }
    if (text === 'hang') return;
    send({ id, result: { turn } });
    send({ method: 'turn/started', params: { threadId, turn } });
    if (text === 'sleep') {
      const child = spawn('sleep', ['10'], { detached: true, stdio: 'ignore' });
      fs.writeFileSync('child', String(child.pid));
      send({ method: 'item/started', params: { threadId, turnId: turn.id,
        item: { type: 'commandExecution', id: 'tool', command: 'sleep 10', status: 'inProgress' } } });
      return;
    }
    const auth = process.env.HOME + '/.codex/auth.json';
    const old = JSON.parse(fs.readFileSync(auth)).version;
    if (text === 'rotate') fs.writeFileSync(auth, JSON.stringify({ version: old + 1 }));
    send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, delta: 'read-' + old } });
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
  }
  if (method === 'turn/interrupt') {
    send({ id, result: { interrupted: true } });
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'interrupted' } } });
  }
});
`, { mode: 0o755 });
  const seedHomeDir = path.join(cwd, 'seed');
  const auth = path.join(seedHomeDir, '.codex/auth.json');
  fs.mkdirSync(path.dirname(auth), { recursive: true });
  fs.writeFileSync(auth, '{"version":1}');
  const dbPath = path.join(cwd, 'state.db');
  const env = { PATH: process.env.PATH, HOME: cwd, LEAF_DELEGATE_CODEX_BIN: bin, LEAF_STATE_DB: dbPath,
    LEAF_DELEGATE_HOMES_DIR: path.join(cwd, 'homes') };
  const registry = createRunnerHarnessRegistry(env);
  const actor = { id: 'worker', kind: 'worker', workDir: cwd };
  const turnAbort = new AbortController();
  const params = { actor, store: { dbPath, getActor: () => actor, getIssue: () => null }, dbPath,
    turnId: 'test', sessionId: 'test', peekedInbox: [], client: {}, turnAbort,
    getInterrupted: () => ({ interrupted: false }), live: { emit() {}, emitDelta() {} },
  } as unknown as Parameters<typeof runDirectHarnessDelegateAttempt>[0]['params'];
  let threshold = 0;
  const watchdog = createTurnWatchdog({
    hardTurnTimeoutMs: 5_000, setupTimeoutMs: 3_000, idleNoOutputTimeoutMs: 3_000,
    activeToolGraceMs: 2_000,
    stalledToolTimeoutMs: watchdogOpts?.stalledToolTimeoutMs ?? 200,
    cancelGraceMs: watchdogOpts?.cancelGraceMs ?? 100,
  }, (reason, snapshot) => { threshold = snapshot.thresholdMs; turnAbort.abort(reason); }, { checkIntervalMs: 30 });
  t.after(() => watchdog.dispose());
  const security = { sandboxMode: 'workspace_write', permissionMode: 'auto' } as const;
  const base = { params, rawCli: 'codex', env, localRuntime: null, reusableWarmHandle: null, resumeSid: null,
    hasRootToken: false, rootTokenExpiresAtMs: null, watchdog, watchdogTimedOutReason: watchdog.getTimedOutReason };
  const direct = { ...base, registry, wtInfo: { worktreeRoot: cwd, delegateCwd: cwd }, delegateModel: 'gpt-5',
    runtimeEnv: {}, attemptStartedAt: Date.now(), resolveSecurity: () => security, onDelegateEvent(event: unknown) {
      const ev = event as { type: string; callId: string };
      if (ev.type === 'tool_started') watchdog.onToolStart(ev.callId);
    } };
  const started = () => JSON.parse(fs.readFileSync(path.join(cwd, 'started'), 'utf8'));
  return { cwd, env, seedHomeDir, auth, dbPath, turnAbort, started, direct, threshold: () => threshold,
    native: { ...base, mode: 'native' as const, params: params as unknown as Extract<DirectHarnessAttemptConfig, { mode: 'native' }>['params'], driver: registry.resolve('codex')!, model: 'gpt-5',
      cwd, worktreeRoot: cwd, childEnv: env, kernelSockPath: '', forceStripKernelSocket: true, requireProxyWhenKernelSock: true,
      security, retainedDriverId: 'codex', retainedContinuationKey: 'codex',
      onToolStart: (_name: string, id?: string) => watchdog.onToolStart(id!) } };
}

it('direct ephemeral Codex writes back before HOME cleanup and cannot stay warm', linux, async t => {
  const f = fixture(t);
  const result = await runDirectHarnessDelegateAttempt({ ...f.direct, ephemeralHome: true, seedHomeDir: f.seedHomeDir,
    attemptPrompt: 'rotate', workerLifecycle: new PersistentWorkerLifecycleManager() });
  assert.equal(result.result.exitCode, 0, result.result.error);
  assert.equal(result.result.text, 'read-1');
  assert.equal(result.retainedSessionHandle, null);
  assert.equal(fs.existsSync(f.started().home), false);
  assert.equal(JSON.parse(fs.readFileSync(f.auth, 'utf8')).version, 2);
});

it('forced disposal writes the rotated ephemeral credential under lock before deleting HOME', linux, async t => {
  const f = fixture(t);
  const pending = runDirectHarnessDelegateAttempt({ ...f.direct, ephemeralHome: true, seedHomeDir: f.seedHomeDir,
    attemptPrompt: 'rotate-hang' });
  const rotated = path.join(f.cwd, 'rotated');
  for (let i = 0; i < 200 && !fs.existsSync(rotated); i++) await delay(10);
  assert.ok(fs.existsSync(rotated));
  const { home, pid } = f.started();
  await withSlotCredentialLock(f.dbPath, 'codex', async () => {
    f.turnAbort.abort('user_stop');
    for (let i = 0; i < 220 && fs.existsSync('/proc/' + pid); i++) await delay(10);
    assert.equal(fs.existsSync('/proc/' + pid), false);
    assert.equal(fs.existsSync(home), true);
    assert.equal(JSON.parse(fs.readFileSync(f.auth, 'utf8')).version, 1);
  });
  const out = await pending;
  assert.equal(out.result.aborted, true);
  assert.equal(fs.existsSync(home), false);
  assert.equal(JSON.parse(fs.readFileSync(f.auth, 'utf8')).version, 2);
});

it('Execd locks seeding and publishes rotations across cold and ephemeral sandbox turns', { ...linux, timeout: 30_000 }, async t => {
  const f = fixture(t);
  const socketPath = path.join(f.cwd, 'execd.sock');
  const daemon = createExecdDaemon({ socketPath, allowedWorktreeRoots: [f.cwd], sandboxMode: 'lightweight', env: f.env });
  await daemon.start();
  const client = createExecdClient({ socketPath });
  t.after(async () => { await client.close(); await daemon.close(); });
  const run = (actorId: string, ephemeralHome: boolean) => client.runDelegate({
    provider: 'codex', worktreeRoot: f.cwd, workDir: f.cwd, prompt: 'rotate', actorId, ephemeralHome,
    model: 'gpt-5', runtimeId: 'slot', seedHomeDir: f.seedHomeDir, credentialSyncPaths: ['.codex/auth.json'],
  });
  let first: Promise<DelegateRunResult> | undefined;
  await withSlotCredentialLock(f.dbPath, 'slot', async () => {
    first = run('w1', false);
    await delay(120);
    assert.equal(fs.existsSync(path.join(f.cwd, 'started')), false);
  });
  const a = await first!;
  assert.equal(a.text, 'read-1', a.stderr);
  assert.equal(a.credentialsWritten, true);
  const b = await run('w2', true);
  assert.equal(b.text, 'read-2');
  assert.equal(fs.existsSync(b.ephemeralHomeDir!), false);
  assert.equal((await run('w1', false)).text, 'read-3');
  assert.equal(JSON.parse(fs.readFileSync(f.auth, 'utf8')).version, 4);
});

it('Execd allows warm reuse only for the same seed content and reauth epoch', linux, async t => {
  const f = fixture(t);
  const adapter = createDelegateAdapter(f.env);
  t.after(() => adapter.dispose());
  const actorId = 'w1';
  let last: DelegateRunResult | undefined;
  async function run(reauthEpoch: number) {
    last = await adapter.run({
      actorId, runtimeId: 'slot', reauthEpoch, seedHomeDir: f.seedHomeDir, cwd: f.cwd,
      provider: 'codex', model: 'gpt-5', prompt: 'read',
      conversationId: last?.conversationId, persistedSessionWatermark: 'watermark',
    });
    assert.equal(adapter.commitSessionWatermark({
      actorId, retentionKey: last.retainedSessionKey, runId: last.runId, watermark: 'watermark',
    }), true);
    return f.started().pid;
  }
  const first = await run(1);
  assert.equal(await run(1), first);
  const second = await run(2);
  assert.notEqual(second, first);
  fs.writeFileSync(f.auth, '{"version":9}');
  assert.notEqual(await run(2), second);
  assert.equal(last?.text, 'read-9');
});

for (const mode of ['native', 'delegate-direct'] as const) {
  it(mode + ' disposes a Codex process stuck before the turn/start reply', linux, async t => {
    const f = fixture(t);
    const run = mode === 'native'
      ? runDirectHarnessAttempt({ ...f.native, attemptPrompt: 'hang', timeoutMs: 300 })
      : runDirectHarnessDelegateAttempt({ ...f.direct, attemptPrompt: 'hang' }).then(r => r.result);
    if (mode === 'delegate-direct') {
      for (let i = 0; i < 150 && !fs.existsSync(path.join(f.cwd, 'started')); i++) await delay(10);
      f.turnAbort.abort('user_stop');
    }
    const result = await run;
    assert.equal(Boolean(result.timedOut), mode === 'native', result.error);
    assert.equal(result.aborted, mode === 'delegate-direct');
    const { pid } = f.started();
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });

  it(mode + ' samples a silent command and aborts on the short idle window', linux, async t => {
    const f = fixture(t);
    if (mode === 'native') await runDirectHarnessAttempt({ ...f.native, attemptPrompt: 'sleep' });
    else await runDirectHarnessDelegateAttempt({ ...f.direct, attemptPrompt: 'sleep' });
    assert.equal(f.threshold(), 200);
  });
}

it('cooperative user_stop reaps detached commands and keeps the idle server', linux, async t => {
  const f = fixture(t, { stalledToolTimeoutMs: 2_000, cancelGraceMs: 1_500 });
  fs.writeFileSync(path.join(f.cwd, 'preexisting'), '');
  const pending = runDirectHarnessDelegateAttempt({ ...f.direct, attemptPrompt: 'sleep',
    workerLifecycle: new PersistentWorkerLifecycleManager() });
  const child = path.join(f.cwd, 'child');
  for (let i = 0; i < 150 && !fs.existsSync(child); i++) await delay(10);
  await delay(60);
  f.turnAbort.abort('user_stop');
  const out = await pending;
  t.after(async () => { await out.retainedSessionHandle?.closeProcess(); });
  assert.equal(out.result.aborted, true, out.result.error);
  assert.equal(out.retainedSessionHandle?.pid, f.started().pid);
  const pid = Number(fs.readFileSync(child, 'utf8'));
  for (let i = 0; i < 100 && fs.existsSync('/proc/' + pid); i++) await delay(10);
  assert.equal(fs.existsSync('/proc/' + pid), false);
  assert.equal(out.retainedSessionHandle?.isExited(), false);
  assert.equal(process.kill(f.started().pid, 0), true);
  const earlier = Number(fs.readFileSync(path.join(f.cwd, 'earlier'), 'utf8'));
  assert.equal(fs.existsSync('/proc/' + earlier), true);
});
