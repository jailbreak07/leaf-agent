// Standalone OS child-process runner CLI entrypoint and persistent single-actor pool loop.

import { BoundaryClient } from '../boundary-client.ts';
import { ReadOnlyLocalStore } from '../store-ro.ts';
import type { RunnerLoopConfig, TurnSummary } from './types.ts';

interface StandalonePoolLoopOptions<TSummary extends { status: string; committedSeq: number }> {
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  actorId: string;
  sessionId: string;
  poolMaxTurns: number;
  poolIdleExitMs: number;
  initialBatchSeq: number;
  runTurn: (turnOpts: {
    sessionId: string;
    initialBatchSeq: number;
    existingStore: ReadOnlyLocalStore;
    existingClient: BoundaryClient;
  }) => Promise<TSummary>;
}

async function runStandalonePoolLoop<TSummary extends { status: string; committedSeq: number }>(
  opts: StandalonePoolLoopOptions<TSummary>,
): Promise<void> {
  const sharedStore = new ReadOnlyLocalStore({ dbPath: opts.dbPath, tracesDir: opts.tracesDir });
  const sharedClient = new BoundaryClient(opts.socketPath);
  await sharedClient.connect();
  try {
    let turnsRun = 0;
    let idleSince = 0;
    let idleSleepMs = 8;
    let seq = opts.initialBatchSeq;
    while (turnsRun < opts.poolMaxTurns) {
      if (!sharedStore.inbox.hasWaking(opts.actorId)) {
        if (idleSince === 0) idleSince = Date.now();
        if (Date.now() - idleSince >= opts.poolIdleExitMs) break;
        await new Promise((r) => setTimeout(r, idleSleepMs));
        idleSleepMs = Math.min(250, idleSleepMs * 2);
        continue;
      }
      const summary = await opts.runTurn({
        sessionId: `${opts.sessionId}:t${turnsRun + 1}`,
        initialBatchSeq: seq,
        existingStore: sharedStore,
        existingClient: sharedClient,
      });
      if (summary.status === 'idle' || summary.status === 'busy') {
        if (idleSince === 0) idleSince = Date.now();
        if (Date.now() - idleSince >= opts.poolIdleExitMs) break;
        await new Promise((r) => setTimeout(r, idleSleepMs));
        idleSleepMs = Math.min(250, idleSleepMs * 2);
        continue;
      }
      idleSince = 0;
      idleSleepMs = 8;
      seq = summary.committedSeq;
      turnsRun += 1;
      process.stdout.write(`${JSON.stringify(summary)}\n`);
    }
  } finally {
    await sharedClient.close();
    sharedStore.close();
  }
}

export async function executeStandaloneRunnerCli(
  run: (config: RunnerLoopConfig) => Promise<TurnSummary>,
): Promise<never> {
  const {
    LEAF_STATE_DB: dbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: socketPath,
    LEAF_ACTOR_ID: actorId,
    LEAF_SESSION_ID: sessionId,
  } = process.env;
  if (!dbPath || !tracesDir || !socketPath || !actorId || !sessionId) {
    process.stderr.write(
      `${JSON.stringify({ level: 'error', msg: 'missing required env vars: LEAF_STATE_DB, LEAF_TRACES_DIR, LEAF_KERNEL_SOCK, LEAF_ACTOR_ID, LEAF_SESSION_ID' })}\n`,
    );
    process.exit(2);
  }
  const numEnv = (k: string): number | undefined => (process.env[k] ? Number(process.env[k]) : undefined);
  const poolMaxTurns = numEnv('LEAF_POOL_MAX_TURNS') ?? 1;
  const reserveCents = numEnv('LEAF_RESERVE_CENTS');
  if (poolMaxTurns <= 1) {
    const summary = await run({
      dbPath,
      tracesDir,
      socketPath,
      actorId,
      sessionId,
      turnId: process.env.LEAF_TURN_ID,
      reserveCents,
      initialBatchSeq: numEnv('LEAF_INITIAL_BATCH_SEQ'),
    });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    process.exit(summary.status === 'failed' ? 1 : 0);
  }
  await runStandalonePoolLoop({
    dbPath,
    tracesDir,
    socketPath,
    actorId,
    sessionId,
    poolMaxTurns,
    poolIdleExitMs: numEnv('LEAF_POOL_IDLE_EXIT_MS') ?? 300,
    initialBatchSeq: numEnv('LEAF_INITIAL_BATCH_SEQ') ?? 0,
    runTurn: ({ sessionId: turnSessionId, initialBatchSeq, existingStore, existingClient }) =>
      run({
        dbPath,
        tracesDir,
        socketPath,
        actorId,
        sessionId: turnSessionId,
        reserveCents,
        initialBatchSeq,
        existingStore,
        existingClient,
      }),
  });
  process.exit(0);
}
