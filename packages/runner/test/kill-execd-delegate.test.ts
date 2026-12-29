import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ExecdClient } from '../../execd/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForPidFile(pidFile: string, timeoutMs = 5_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = fs.readFileSync(pidFile, 'utf8').trim();
      const pid = Number.parseInt(raw, 10);
      if (Number.isInteger(pid) && pid > 0) return pid;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for pid file: ${pidFile}`);
}

async function waitForPidDead(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

function writeSleepingMockAgy(scriptPath: string, pidFile: string): void {
  fs.writeFileSync(
    scriptPath,
    [
      '#!/usr/bin/env node',
      'import fs from "node:fs";',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'console.log(JSON.stringify({ type: "session", conversationId: "sleep-conv-1" }));',
      'setInterval(() => {}, 1000);',
    ].join('\n'),
    { mode: 0o755 },
  );
}

describe('ctx kill -> leaf-execd real process termination', () => {
  it('terminates live delegate child process in leaf-execd when actor.kill is invoked by actor name', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-kill-live-'));
    const workDir = path.join(tmpDir, 'work');
    const tracesDir = path.join(tmpDir, 'traces');
    const dbPath = path.join(tmpDir, 'state.db');
    const kernelSock = path.join(tmpDir, 'kernel.sock');
    const execdSock = path.join(tmpDir, 'execd.sock');
    const pidFile = path.join(tmpDir, 'child.pid');
    const mockAgy = path.join(tmpDir, 'mock-agy-sleep.mjs');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    writeSleepingMockAgy(mockAgy, pidFile);

    const cleanEnv = { ...process.env, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: 'agy-stream-json', LEAF_SANDBOX_MODE: 'local', LEAF_EXECD_AUTH_TOKEN: '' };
    const kdb = openKernelDb(dbPath);
    const execd = createTestExecdDaemon({
      socketPath: execdSock,
      authToken: '',
      sandboxMode: 'local',
      env: cleanEnv,
      log: () => {},
    });
    const kernel = new KernelServer(kdb, {
      socketPath: kernelSock,
      tracesDir,
      execdSockPath: execdSock,
      execdAuthToken: '',
      env: { ...cleanEnv, LEAF_EXECD_SOCK: execdSock },
    });
    const kClient = new KernelClient(kernelSock);
    const execdClient = new ExecdClient({ socketPath: execdSock, authToken: '', env: cleanEnv });

    let childPid: number | null = null;
    try {
      await execd.start();
      await kernel.start();
      await kClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-kill-live',
          kind: 'worker',
          name: 'kill-target-worker',
          status: 'idle',
          model: 'delegate:agy',
          workDir,
          budgetCents: 5_000,
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-kill-live', senderId: 'agent1', kind: 'message', payload: { text: 'stay busy' } },
      });

      const turnPromise = runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'w-kill-live',
        sessionId: 'sess-kill-live',
        delegateExecutor: execdClient,
      });

      childPid = await waitForPidFile(pidFile);
      assert.equal(isPidAlive(childPid), true, 'mock agy process must be running before actor.kill');

      const killRes = (await kClient.request({
        op: 'actor.kill',
        actorId: 'kill-target-worker',
        reason: 'operator-stop',
      })) as { actorId: string; interrupted: boolean; execdCancelled: boolean };

      assert.equal(killRes.actorId, 'w-kill-live');
      assert.equal(killRes.interrupted || killRes.execdCancelled, true);

      const summary = await turnPromise;
      assert.equal(summary.status, 'interrupted');

      const dead = await waitForPidDead(childPid, 2_500);
      assert.equal(dead, true, `delegate OS process ${childPid} must be terminated after actor.kill`);

      const row = kdb.raw.prepare('SELECT status FROM actors WHERE id = ?').get('w-kill-live') as { status: string };
      assert.equal(row.status, 'killed');
    } finally {
      if (childPid && isPidAlive(childPid)) {
        try { process.kill(-childPid, 'SIGKILL'); } catch {}
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
      await execdClient.close();
      await kClient.close();
      await kernel.close();
      await execd.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('terminates orphaned leaf-execd delegate even when KernelServer has no active turn (post-restart / lost runner)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-kill-orphan-'));
    const workDir = path.join(tmpDir, 'work');
    const tracesDir = path.join(tmpDir, 'traces');
    const dbPath = path.join(tmpDir, 'state.db');
    const kernelSock = path.join(tmpDir, 'kernel.sock');
    const execdSock = path.join(tmpDir, 'execd.sock');
    const pidFile = path.join(tmpDir, 'orphan.pid');
    const mockAgy = path.join(tmpDir, 'mock-agy-orphan.mjs');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    writeSleepingMockAgy(mockAgy, pidFile);

    const cleanEnv = { ...process.env, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: 'agy-stream-json', LEAF_SANDBOX_MODE: 'local', LEAF_EXECD_AUTH_TOKEN: '' };
    const kdb = openKernelDb(dbPath);
    const execd = createTestExecdDaemon({
      socketPath: execdSock,
      authToken: '',
      sandboxMode: 'local',
      env: cleanEnv,
      log: () => {},
    });
    const kernel = new KernelServer(kdb, {
      socketPath: kernelSock,
      tracesDir,
      execdSockPath: execdSock,
      execdAuthToken: '',
      env: { ...cleanEnv, LEAF_EXECD_SOCK: execdSock },
    });
    const kClient = new KernelClient(kernelSock);
    const execdClient = new ExecdClient({ socketPath: execdSock, authToken: '', env: cleanEnv });

    let childPid: number | null = null;
    try {
      await execd.start();
      await kernel.start();
      await kClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-kill-orphan',
          kind: 'worker',
          name: 'orphan-worker',
          status: 'running',
          model: 'delegate:agy',
          workDir,
          budgetCents: 5_000,
        },
      });

      const delegatePromise = execdClient.runDelegate({
        provider: 'agy',
        prompt: 'orphan run',
        worktreeRoot: workDir,
        workDir,
        actorId: 'w-kill-orphan',
        runId: 'run-orphan-1',
      });

      childPid = await waitForPidFile(pidFile);
      assert.equal(isPidAlive(childPid), true, 'orphaned mock agy process must be running');

      const killRes = (await kClient.request({
        op: 'actor.kill',
        actorId: 'w-kill-orphan',
        reason: 'orphan-cleanup',
      })) as { actorId: string; interrupted: boolean; execdCancelled: boolean };

      assert.equal(killRes.actorId, 'w-kill-orphan');
      assert.equal(killRes.interrupted, false);
      assert.equal(killRes.execdCancelled, true, 'KernelServer must directly cancel orphaned delegate via leaf-execd');

      const delOutcome = await delegatePromise;
      assert.equal(delOutcome.aborted, true);

      const dead = await waitForPidDead(childPid, 2_500);
      assert.equal(dead, true, `orphaned OS process ${childPid} must be dead after actor.kill`);
    } finally {
      if (childPid && isPidAlive(childPid)) {
        try { process.kill(-childPid, 'SIGKILL'); } catch {}
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
      await execdClient.close();
      await kClient.close();
      await kernel.close();
      await execd.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts active delegate child process in leaf-execd when runner client socket disconnects abruptly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-kill-disconnect-'));
    const workDir = path.join(tmpDir, 'work');
    const execdSock = path.join(tmpDir, 'execd.sock');
    const pidFile = path.join(tmpDir, 'disconnect.pid');
    const mockAgy = path.join(tmpDir, 'mock-agy-disconnect.mjs');
    fs.mkdirSync(workDir, { recursive: true });
    writeSleepingMockAgy(mockAgy, pidFile);

    const cleanEnv = { ...process.env, LEAF_DELEGATE_AGY_BIN: mockAgy, LEAF_HARNESS_DRIVER: 'agy-stream-json', LEAF_SANDBOX_MODE: 'local', LEAF_EXECD_AUTH_TOKEN: '' };
    const execd = createTestExecdDaemon({
      socketPath: execdSock,
      authToken: '',
      sandboxMode: 'local',
      env: cleanEnv,
      log: () => {},
    });

    let childPid: number | null = null;
    try {
      await execd.start();

      const sock = net.createConnection(execdSock);
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', () => resolve());
        sock.once('error', reject);
      });
      sock.write(
        `${JSON.stringify({
          id: 'req-drop-1',
          method: 'delegate.run',
          params: {
            provider: 'agy',
            prompt: 'disconnect test',
            worktreeRoot: workDir,
            workDir,
            actorId: 'w-sock-drop',
            runId: 'run-sock-drop-1',
          },
        })}\n`,
      );

      childPid = await waitForPidFile(pidFile);
      assert.equal(isPidAlive(childPid), true, 'delegate child must be running before abrupt disconnect');

      sock.destroy();

      const dead = await waitForPidDead(childPid, 2_500);
      assert.equal(dead, true, `delegate OS process ${childPid} must be terminated when client socket drops`);
    } finally {
      if (childPid && isPidAlive(childPid)) {
        try { process.kill(-childPid, 'SIGKILL'); } catch {}
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
      await execd.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('terminates in-flight executeTool (bash) child process in leaf-execd on actor.kill', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-kill-tool-'));
    const workDir = path.join(tmpDir, 'work');
    const tracesDir = path.join(tmpDir, 'traces');
    const dbPath = path.join(tmpDir, 'state.db');
    const kernelSock = path.join(tmpDir, 'kernel.sock');
    const execdSock = path.join(tmpDir, 'execd.sock');
    const pidFile = path.join(tmpDir, 'bash.pid');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });

    const cleanEnv = { ...process.env, LEAF_SANDBOX_MODE: 'local', LEAF_EXECD_AUTH_TOKEN: '' };
    const kdb = openKernelDb(dbPath);
    const execd = createTestExecdDaemon({
      socketPath: execdSock,
      authToken: '',
      sandboxMode: 'local',
      env: cleanEnv,
      log: () => {},
    });
    const kernel = new KernelServer(kdb, {
      socketPath: kernelSock,
      tracesDir,
      execdSockPath: execdSock,
      execdAuthToken: '',
      env: { ...cleanEnv, LEAF_EXECD_SOCK: execdSock },
    });
    const kClient = new KernelClient(kernelSock);
    const execdClient = new ExecdClient({ socketPath: execdSock, authToken: '', env: cleanEnv });

    let childPid: number | null = null;
    try {
      await execd.start();
      await kernel.start();
      await kClient.connect();

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-bash-kill', kind: 'worker', name: 'bash-worker', status: 'running', workDir, budgetCents: 5_000 },
      });

      const toolPromise = execdClient.execute(
        { tool: 'bash', args: { command: `echo $$ > ${JSON.stringify(pidFile)}; sleep 30` } },
        {
          worktreeRoot: workDir,
          workDir,
          actorId: 'w-bash-kill',
          timeoutMs: 30_000,
        },
      );

      childPid = await waitForPidFile(pidFile);
      assert.equal(isPidAlive(childPid), true, 'bash tool process must be running before actor.kill');

      const killRes = (await kClient.request({
        op: 'actor.kill',
        actorId: 'w-bash-kill',
        reason: 'kill-bash-tool',
      })) as { actorId: string; execdCancelled: boolean };
      assert.equal(killRes.execdCancelled, true, 'actor.kill must cancel in-flight executeTool processes for actor');

      await toolPromise.catch(() => {});

      const dead = await waitForPidDead(childPid, 2_500);
      assert.equal(dead, true, `in-flight bash process ${childPid} must be terminated after actor.kill`);
    } finally {
      if (childPid && isPidAlive(childPid)) {
        try { process.kill(-childPid, 'SIGKILL'); } catch {}
        try { process.kill(childPid, 'SIGKILL'); } catch {}
      }
      await execdClient.close();
      await kClient.close();
      await kernel.close();
      await execd.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
