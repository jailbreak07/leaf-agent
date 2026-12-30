import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { runnerChildEnv } from './runner-child-env.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { putTrace, startKernel } from '../../kernel/src/index.ts';
import { BoundaryClient, BoundaryStale } from '../src/boundary-client.ts';
import type { TurnSummary } from './helpers/mock-process.ts';
import { EXPIRED_TOOL_PLACEHOLDER, ReadOnlyLocalStore } from '../src/store-ro.ts';

const RUNNER_ENTRY = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  './helpers/mock-process.ts',
);

interface ChildRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  summary?: TurnSummary;
}

function spawnRunnerProcess(env: Record<string, string>): Promise<ChildRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--conditions=@leaf/source', RUNNER_ENTRY], {
      env: { ...runnerChildEnv(), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      let summary: TurnSummary | undefined;
      const trimmed = stdout.trim();
      if (trimmed.length > 0) {
        try {
          summary = JSON.parse(trimmed.split('\n').at(-1)!) as TurnSummary;
        } catch {
          // Killed mid-flight
        }
      }
      resolve({ code, signal, stdout, stderr, summary });
    });
  });
}

describe('leaf-runner OS child process E2E against REAL @leaf/kernel Unix Socket + state.db + CAS', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-runner-real-e2e-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('runs a 3-step turn in an independent OS child process against real leaf-kernel with 0 read IPC', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    try {
      const now = Date.now();
      await admin.upsertActor({
        id: 'agent10',
        kind: 'worker',
        name: 'worker-10',
        model: 'openai/gpt-5.4',
        budgetCents: 200,
      });

      putTrace(kernel.db, kernel.config.tracesDir, 'tool51', 'cold trace content for tool51', {
        now,
        expiresAt: now + 86_400_000,
      });
      putTrace(kernel.db, kernel.config.tracesDir, 'tool52', 'already expired trace', {
        now,
        expiresAt: now - 5_000,
      });

      const { inboxSeq } = await admin.postInbox({
        targetActorId: 'agent10',
        senderId: 'user',
        kind: 'message',
        refId: 'tool51',
        payload: { text: 'Inspect ![[tool51]] and ![[tool52]]', refs: ['tool52'] },
      });

      const res = await spawnRunnerProcess({
        LEAF_STATE_DB: kernel.config.stateDbPath,
        LEAF_TRACES_DIR: kernel.config.tracesDir,
        LEAF_KERNEL_SOCK: kernel.config.socketPath,
        LEAF_ACTOR_ID: 'agent10',
        LEAF_SESSION_ID: 'sess10',
        LEAF_MOCK_STEPS: '3',
        LEAF_RESERVE_CENTS: '25',
        LEAF_ACTUAL_CENTS: '15',
      });

      assert.equal(res.code, 0, `runner stderr: ${res.stderr}`);
      assert.ok(res.summary, 'runner emitted TurnSummary JSON');
      assert.equal(res.summary.status, 'completed');
      assert.equal(res.summary.stepsCompleted, 3);
      assert.deepEqual(res.summary.drainedInboxSeqs, [inboxSeq]);
      assert.ok(res.summary.frozenPrefixHash && res.summary.frozenPrefixHash.length === 64);

      assert.deepEqual(res.summary.readTraceBodies.tool51, {
        text: 'cold trace content for tool51',
        expired: false,
      });
      assert.deepEqual(res.summary.readTraceBodies.tool52, {
        text: EXPIRED_TOOL_PLACEHOLDER,
        expired: true,
      });

      // Zero cross-process read IPC
      assert.equal(res.summary.storeStats.ipcReads, 0);
      assert.ok(res.summary.storeStats.sqliteReads > 0);
      assert.equal(res.summary.ipcSent['store.read'] ?? 0, 0);
      assert.equal(res.summary.ipcSent['budget.reserve'], 3);
      // 3 step boundary commits + 2 pre-tool main-step spend checkpoints (Steps 1 & 2)
      assert.equal(res.summary.ipcSent['boundary.commit'], 5);

      // Spend settled accurately (3 * 15 = 45 cents) and 0 dangling reservations
      const ledger = kernel.server.ledger.getActor('agent10')!;
      assert.equal(ledger.spentCents, 45);
      assert.equal(ledger.reservedCents, 0);
      assert.equal(ledger.remainingCents, 155);
    } finally {
      await admin.close();
      await kernel.stop();
    }
  });

  it('enforces single-actor turn mutex across 2 concurrent OS child processes and prevents double-spend', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'agent20',
        kind: 'worker',
        name: 'worker-20',
        budgetCents: 100,
      });
      await admin.postInbox({
        targetActorId: 'agent20',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'concurrent task' },
      });

      const [r1, r2] = await Promise.all([
        spawnRunnerProcess({
          LEAF_STATE_DB: kernel.config.stateDbPath,
          LEAF_TRACES_DIR: kernel.config.tracesDir,
          LEAF_KERNEL_SOCK: kernel.config.socketPath,
          LEAF_ACTOR_ID: 'agent20',
          LEAF_SESSION_ID: 'sess20-a',
          LEAF_MOCK_STEPS: '2',
          LEAF_RESERVE_CENTS: '60',
          LEAF_ACTUAL_CENTS: '25',
          LEAF_STEP_DELAY_MS: '250',
        }),
        spawnRunnerProcess({
          LEAF_STATE_DB: kernel.config.stateDbPath,
          LEAF_TRACES_DIR: kernel.config.tracesDir,
          LEAF_KERNEL_SOCK: kernel.config.socketPath,
          LEAF_ACTOR_ID: 'agent20',
          LEAF_SESSION_ID: 'sess20-b',
          LEAF_MOCK_STEPS: '2',
          LEAF_RESERVE_CENTS: '60',
          LEAF_ACTUAL_CENTS: '25',
          LEAF_STEP_DELAY_MS: '250',
        }),
      ]);

      const statuses = [r1.summary?.status, r2.summary?.status].sort();
      assert.deepEqual(statuses, ['busy', 'completed']);
      const ledger = kernel.server.ledger.getActor('agent20')!;
      assert.equal(ledger.spentCents, 50);
      assert.equal(ledger.reservedCents, 0);
    } finally {
      await admin.close();
      await kernel.stop();
    }
  });

  it('releases reservation on LLM error before commit without draining inbox', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'agent25',
        kind: 'worker',
        name: 'worker-25',
        budgetCents: 100,
      });
      const { inboxSeq } = await admin.postInbox({
        targetActorId: 'agent25',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'will error' },
      });

      const res = await spawnRunnerProcess({
        LEAF_STATE_DB: kernel.config.stateDbPath,
        LEAF_TRACES_DIR: kernel.config.tracesDir,
        LEAF_KERNEL_SOCK: kernel.config.socketPath,
        LEAF_ACTOR_ID: 'agent25',
        LEAF_SESSION_ID: 'sess25',
        LEAF_MOCK_STEPS: '2',
        LEAF_RESERVE_CENTS: '40',
        LEAF_SIMULATE_LLM_ERROR_AT_STEP: '1',
      });

      assert.equal(res.code, 1);
      assert.equal(res.summary?.status, 'failed');
      assert.equal(kernel.server.ledger.activeReservationCount, 0);
      assert.equal(kernel.server.ledger.getActor('agent25')?.spentCents, 0);

      const ro = new ReadOnlyLocalStore({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
      });
      try {
        const pending = ro.inbox.peek('agent25');
        assert.equal(pending.length, 1);
        assert.equal(pending[0].seq, inboxSeq);
      } finally {
        ro.close();
      }
    } finally {
      await admin.close();
      await kernel.stop();
    }
  });

  it('recovers with zero message loss and zero leaked budget after child SIGKILL (kill -9) before commit', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'agent30',
        kind: 'worker',
        name: 'worker-30',
        budgetCents: 100,
      });
      const { inboxSeq } = await admin.postInbox({
        targetActorId: 'agent30',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'survive kill -9' },
      });

      // 1. Child crashes with SIGKILL right after budget.reserve, before boundary.commit
      const crashed = await spawnRunnerProcess({
        LEAF_STATE_DB: kernel.config.stateDbPath,
        LEAF_TRACES_DIR: kernel.config.tracesDir,
        LEAF_KERNEL_SOCK: kernel.config.socketPath,
        LEAF_ACTOR_ID: 'agent30',
        LEAF_SESSION_ID: 'sess30-crashed',
        LEAF_MOCK_STEPS: '2',
        LEAF_RESERVE_CENTS: '60',
        LEAF_ACTUAL_CENTS: '20',
        LEAF_CRASH_AT: 'after_reserve_before_commit',
      });
      assert.equal(crashed.signal, 'SIGKILL');

      await new Promise((r) => setTimeout(r, 30));

      // Verify: inbox STILL undrained, reservation auto-released on socket close, turn lock auto-released!
      assert.equal(kernel.server.ledger.activeReservationCount, 0);
      assert.equal(kernel.server.ledger.getActor('agent30')?.spentCents, 0);
      assert.equal(kernel.server.scheduler.getActiveTurn('agent30'), undefined);

      // 2. Restarted child process picks up the exact same undrained inbox item and completes cleanly!
      const recovered = await spawnRunnerProcess({
        LEAF_STATE_DB: kernel.config.stateDbPath,
        LEAF_TRACES_DIR: kernel.config.tracesDir,
        LEAF_KERNEL_SOCK: kernel.config.socketPath,
        LEAF_ACTOR_ID: 'agent30',
        LEAF_SESSION_ID: 'sess30-recovered',
        LEAF_MOCK_STEPS: '2',
        LEAF_RESERVE_CENTS: '60',
        LEAF_ACTUAL_CENTS: '20',
      });
      assert.equal(recovered.code, 0, `recovered stderr: ${recovered.stderr}`);
      assert.equal(recovered.summary?.status, 'completed');
      assert.deepEqual(recovered.summary?.drainedInboxSeqs, [inboxSeq]);
      assert.equal(kernel.server.ledger.getActor('agent30')?.spentCents, 40);
      assert.equal(kernel.server.ledger.getActor('agent30')?.reservedCents, 0);
    } finally {
      await admin.close();
      await kernel.stop();
    }
  });

  it('enforces idempotencyKey and BoundaryStale optimistic guard against real leaf-kernel', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const client = new BoundaryClient(kernel.config.socketPath);
    await client.connect();

    try {
      const up = await client.upsertActor({
        id: 'agent40',
        kind: 'worker',
        name: 'worker-40',
        budgetCents: 100,
      });

      const first = await client.commitBoundary({
        actorId: 'agent40',
        idempotencyKey: 'batch:sess40:1',
        expectedSyncSeq: up.seq,
        actualCostCents: 25,
        messages: [{ id: 'm1', role: 'assistant', kind: 'assistant', summary: 'idem' }],
      });
      const second = await client.commitBoundary({
        actorId: 'agent40',
        idempotencyKey: 'batch:sess40:1',
        expectedSyncSeq: up.seq,
        actualCostCents: 25,
        messages: [{ id: 'm1', role: 'assistant', kind: 'assistant', summary: 'idem' }],
      });
      assert.equal(second.seq, first.seq);
      assert.equal(second.spentCents, 25);
      assert.equal(second.idempotent, true);

      await assert.rejects(
        () =>
          client.commitBoundary({
            actorId: 'agent40',
            idempotencyKey: 'batch:sess40:2',
            expectedSyncSeq: up.seq,
            actualCostCents: 10,
          }),
        (err: unknown) => err instanceof BoundaryStale && err.latestSyncSeq === first.seq,
      );
    } finally {
      await client.close();
      await kernel.stop();
    }
  });
});
