import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createExecdClient, createExecdDaemon } from '../../execd/src/index.ts';
import { seedDefaultActors } from '../../gateway/test/helpers/fixtures.ts';
import { postJson } from '../../gateway/test/helpers/http.ts';
import { startGatewayStack } from '../../gateway/test/helpers/stack.ts';
import { isZombieState, readPosixProcessGroup, readProcessIdentity } from '../../platform/src/index.ts';
import { waitForCondition } from './helpers/async.ts';

// The first CLI acknowledges the interrupt without completing its command. Release
// the stale write only after the replacement commits, independent of machine speed.
const codex = `#!/usr/bin/env node
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
const send = m => console.log(JSON.stringify(m));
const writer = \`
  const fs = require('node:fs');
  fs.writeFileSync('pid', String(process.pid));
  fs.renameSync('pid', 'ready');
  setInterval(() => {
    if (fs.existsSync('release')) {
      fs.writeFileSync('result', 'old');
      process.exit();
    }
  }, 10);
  setTimeout(() => process.exit(1), 25000);
\`;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.172.0' } });
  if (method === 'thread/start' || method === 'thread/resume') {
    send({ id, result: { thread: { id: params.threadId || 'thread' }, model: 'gpt-5' } });
  }
  if (method === 'turn/interrupt') {
    fs.writeFileSync('interrupt', '');
    send({ id, result: {} });
  }
  if (method !== 'turn/start') return;
  const threadId = params.threadId;
  const turn = { id: 'turn-' + process.pid };
  send({ id, result: { turn } });
  send({ method: 'turn/started', params: { threadId, turn } });
  if (!fs.existsSync('ready')) {
    const helper = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 25000)'],
      { detached: true, stdio: 'ignore' });
    fs.writeFileSync('old-pids', JSON.stringify([process.pid, helper.pid, process.ppid]));
    send({ method: 'item/started', params: { threadId, turnId: turn.id,
      item: { type: 'commandExecution', id: 'tool', command: 'write', status: 'inProgress' } } });
    spawn(process.execPath, ['-e', writer], { stdio: 'ignore' });
    return;
  }
  const old = [...JSON.parse(fs.readFileSync('old-pids')), Number(fs.readFileSync('ready'))];
  const alive = old.filter(pid => {
    // A container's init may not yet have reaped an exited grandchild.
    try { return !/^State:\\s+[ZXx]/m.test(fs.readFileSync('/proc/' + pid + '/status', 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
  fs.writeFileSync('overlap', JSON.stringify(alive));
  fs.writeFileSync('result', 'new');
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId: turn.id, delta: 'done' } });
  send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
});
`;

for (const scenario of ['follow-up', 'frozen Runner handover', 'frozen Runner without replacement']) {
  it('drains old execd CLI groups on ' + scenario,
    { skip: process.platform !== 'linux' && 'Checks SIGSTOP and process groups through Linux procfs', timeout: 35_000 }, async t => {
      const freeze = scenario !== 'follow-up';
      const actorId = 'del-sim-w1';
      const stack = await startGatewayStack({
        prefix: 'fence-', createWorkDir: true,
        kernelOptions: { env: freeze ? { LEAF_TURN_LEASE_TTL_MS: '2000' } : {}, logStream: { write() {} } },
        gatewayOptions: { requireAuth: false },
        seed(db, paths) {
          seedDefaultActors(db);
          db.raw.prepare("UPDATE actors SET model='delegate:codex', work_dir=?, budget_cents=500 WHERE id=?").run(paths.workDir, actorId);
        },
      });
      const { dir, workDir, dbPath, tracesDir, socketPath } = stack;
      const file = (name: string) => path.join(workDir, name);
      const read = (name: string) => fs.readFileSync(file(name), 'utf8');
      const bin = path.join(dir, 'codex.mjs');
      fs.writeFileSync(bin, codex, { mode: 0o755 });
      const env = {
        PATH: process.env.PATH, HOME: dir, TMPDIR: dir, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
        LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: socketPath, LEAF_KERNEL_SOCKET: socketPath, LEAF_WORKTREE_ROOT: workDir,
        LEAF_EXECD_SOCK: path.join(dir, 'execd.sock'), LEAF_ADMISSION_MODE: 'local-concurrency',
        LEAF_DELEGATE_CODEX_BIN: bin, LEAF_DELEGATE_HOMES_DIR: path.join(dir, 'homes'),
        LEAF_USER_INTERRUPT_STEP_GRACE_MS: '150', LEAF_RUNNER_AUTO_DISPATCH: '1', LEAF_RUNNER_POLL_MS: '25',
        LEAF_RUNNER_DRAIN_MS: '250',
      };
      const daemon = createExecdDaemon({ env, sandboxMode: 'lightweight', log() {}, worktreeGc: false });
      const client = createExecdClient({ socketPath: env.LEAF_EXECD_SOCK });
      const runners: ChildProcess[] = [];
      let logs = '';
      function startRunner() {
        const proc = spawn(process.execPath, ['--conditions=@leaf/source', fileURLToPath(new URL('../src/runner-daemon.ts', import.meta.url))],
          { env, stdio: ['ignore', 'pipe', 'pipe'] });
        runners.push(proc);
        for (const pipe of [proc.stdout, proc.stderr]) pipe.on('data', data => { logs += data; });
        return proc;
      }
      const say = async (text: string) => {
        const res = await postJson(stack.baseUrl + '/api/say', { to: actorId, text });
        assert.equal(res.status, 200, res.rawText);
      };
      const selectAttempts = stack.db.raw.prepare(
        'SELECT status, failure_reason, lease_epoch FROM turn_attempts WHERE actor_id=? ORDER BY lease_epoch',
      );
      const attempts = () => selectAttempts.all(actorId);
      try {
        await daemon.start();
        const first = startRunner();
        await say('write old');
        await waitForCondition(() => fs.existsSync(file('ready')), 10_000, 10, 'old writer');
        assert.equal((await client.ping()).activeSandboxCount, 1);
        const [cli, helper, launcher] = JSON.parse(read('old-pids'));
        const pgid = readProcessIdentity(cli)!.pgid!;
        assert.equal(readProcessIdentity(Number(read('ready')))?.pgid, pgid);
        assert.equal(readProcessIdentity(helper)?.pgid, helper);
        assert.equal(readProcessIdentity(launcher)?.pgid, launcher);
        const assertDrained = async () => {
          for (const group of [launcher, pgid, helper]) {
            assert.deepEqual(readPosixProcessGroup(group).filter(p => !isZombieState(p.state)), []);
          }
          assert.equal((await client.ping()).activeSandboxCount, 0);
        };
        if (freeze) {
          const noReplacement = scenario === 'frozen Runner without replacement';
          if (noReplacement) {
            // First let a healthy Runner renew beyond the original deadline.
            const initial = stack.kernel.scheduler.getActiveTurn(actorId)!;
            const expiry = initial.expiresAt;
            await delay(Math.max(0, expiry - Date.now()) + 200);
            assert.ok(stack.kernel.scheduler.getActiveTurn(actorId)!.expiresAt > expiry);
            assert.equal(fs.existsSync(file('interrupt')), false);
            assert.equal((await client.ping()).activeSandboxCount, 1);
          }
          assert.ok(first.kill('SIGSTOP'));
          await waitForCondition(() => readProcessIdentity(first.pid!)?.state === 'T');
          if (noReplacement) {
            await waitForCondition(async () => (await client.ping()).activeSandboxCount === 0, 9_000, 50, 'lease cutoff');
            assert.equal(readProcessIdentity(first.pid!)?.state, 'T');
            assert.equal(attempts().length, 1);
            assert.match(String(attempts()[0]!.failure_reason), /^turn_lease_expired(_mid_turn)?$/);
            await assertDrained();
            return;
          }
          startRunner();
        } else {
          await say('replace with new');
        }
        await waitForCondition(() => attempts().some(r => r.status === 'completed'), 15_000, 10, 'replacement');
        const rows = attempts();
        assert.deepEqual(rows.map(r => r.status), [freeze ? 'interrupted' : 'released', 'completed']);
        assert.match(String(rows[0]!.failure_reason), freeze ? /^turn_lease_expired(_mid_turn)?$/ : /^user_input_interrupt$/);
        assert.ok(Number(rows[1]!.lease_epoch) > Number(rows[0]!.lease_epoch));
        if (!freeze) assert.ok(fs.existsSync(file('interrupt')));
        assert.equal(read('result'), 'new');
        fs.writeFileSync(file('release'), '');
        await delay(150);
        assert.equal(read('result'), 'new');
        assert.deepEqual(JSON.parse(read('overlap')), []);
        await assertDrained();
        if (freeze) {
          assert.ok(first.kill('SIGCONT'));
          await waitForCondition(() => readProcessIdentity(first.pid!)?.state !== 'T');
          assert.equal(read('result'), 'new');
        }
      } catch (error) {
        t.diagnostic(JSON.stringify(attempts()) + '\n' + logs.slice(-4000));
        throw error;
      } finally {
        await Promise.all(runners.map(async proc => {
          if (proc.exitCode !== null || proc.signalCode !== null) return;
          const exit = once(proc, 'exit');
          proc.kill('SIGCONT');
          proc.kill('SIGTERM');
          const timer = setTimeout(() => proc.kill('SIGKILL'), 3000).unref();
          try { await exit; } finally { clearTimeout(timer); }
        }));
        await client.close();
        await daemon.close();
        await stack.cleanup();
      }
    });
}
