import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import {
  createExecdClient,
  createWorktreeDriver,
  type ExecdWorktreeGcParams,
} from '../../execd/src/index.ts';
import {
  createHarnessDriverRegistry,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type RawRecord,
} from '../../harness/src/index.ts';
import {
  KernelClient, KernelServer, openKernelDb, type WorktreeLeaseAcquireResponse, type WorktreeLeaseListResponse,
} from '../../kernel/src/index.ts';
import type { BoundaryClient } from '../src/boundary-client.ts';
import { resolveDelegateWorktreePaths } from '../src/harness-child-env.ts';
import { executeDelegateMode } from '../src/harness-delegate-executor.ts';
import { executeNativeMode, resolveHeadlessOpenSecurity } from '../src/harness-turn-executors.ts';
import { extractInboxPayloadText } from '../src/harness-turn-goal.ts';
import { createTurnStepCollector } from '../src/harness-turn-helpers.ts';
import {
  runDelegateTurn,
  runHarnessTurn,
  type DelegateExecutionRequest,
} from '../src/harness-turn-runner.ts';
import {
  applyWorkerEnvHygiene,
  buildToolRuntimeEnv,
  createActorToolExecutor,
  isLeafInternalManagementEnvKey,
  resolveLocalExecutionSandboxPolicy,
  resolveWorkerTmpDir,
} from '../src/host-turn-env.ts';
import {
  BoundaryClient as BoundaryClientImpl,
  createHostTurnExecutor,
  isManagedWorktreeCleanupTarget,
  ReadOnlyLocalStore,
  shouldRunnerOwnWorktreeGc,
  startWorktreeGcCoordinator,
} from '../src/index.ts';
import type { RuntimeSnapshot } from '../src/runtime-registry.ts';
import { DEFAULT_SHIFT_DEFAULTS, ScheduleWindowRotationPolicy } from '../src/shift-rotation-policy.ts';
import type { ActorRecord, InboxRecord } from '../src/store-ro.ts';
import {
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  createTurnWatchdog,
  resolveTurnTimeoutPolicy,
} from '../src/turn-watchdog.ts';
import {
  evaluateHandleCompatibility,
  isEntryCompatibleForSession,
  type MutableWorkerEntry,
} from '../src/worker-lifecycle-state.ts';
import {
  assertWorktreeDestructionAuthorized,
  DEFAULT_IDLE_HIBERNATION_MS,
  extractBackgroundTaskSignals,
  isExplicitCloseReason,
  PersistentWorkerLifecycleManager,
  resolveIdleHibernationThresholdMs,
  type PersistentCliSessionHandle,
  type WorktreeArchiveRequest,
} from '../src/worker-lifecycle.ts';
import { collectAuthoritativeActiveWorktrees, isActorOwnedManagedWorktree, runWithGcCoordinatorLock } from '../src/worktree-gc-coordinator.ts';
import { createPersistentStubDriver, makeMockHandle } from './helpers/drivers.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { createTestStore } from './helpers/kernel.ts';
import { makeStubBoundaryClient } from './helpers/records.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function makeRescopeMockHandle(opts: Parameters<typeof makeMockHandle>[0] = {}) {
  return makeMockHandle({
    worktreeRoot: '/repo/base',
    model: 'claude-sonnet-4-6',
    sandboxMode: 'read_only',
    permissionMode: 'auto',
    compactBoundary: 'genesis',
    compactSeq: 0,
    pid: 51001,
    sessionId: 'sess-warm-1',
    ...opts,
  });
}

function makeFakeTurnDeps(actorId: string, cwd: string) {
  const stepCollector = createTurnStepCollector();
  const toolKeys = createActiveToolKeyTracker();
  const toolNameByCallId = new Map<string, string>();
  const watchdog = createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {});
  const stepInterrupt = createStepBoundaryInterruptController(50, () => {});
  const live = {
    emit() {},
    emitDelta() {},
    getIssueId: () => null,
    setIssueId() {},
  };
  const store = {
    dbPath: path.join(cwd, 'state.db'),
    getActor: () => null,
    listMessages: () => [],
    inbox: { sentSince: () => [] },
    stats: () => ({ queries: 0, reads: 0 }),
  };
  const client = {
    socketPath: path.join(cwd, 'kernel.sock'),
    sent: new Map<string, number>(),
  };
  const actor = {
    id: actorId,
    kind: 'worker' as const,
    name: actorId,
    parentId: 'root',
    projectId: 'proj-1',
    model: 'claude/claude-sonnet-4-6',
    status: 'active',
    workDir: cwd,
  };
  return { actor, store, client, live, stepCollector, toolKeys, toolNameByCallId, watchdog, stepInterrupt };
}

const execFile = promisify(execFileCb);

async function makeTempDir(prefix: string): Promise<string> {
  return Promise.resolve(makeTmpDir(prefix));
}

async function initGitRepo(repoDir: string): Promise<void> {
  await fsp.mkdir(repoDir, { recursive: true });
  await execFile('git', ['-C', repoDir, 'init']);
  await execFile('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  await execFile('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  await fsp.writeFile(path.join(repoDir, 'README.md'), '# test\n');
  await execFile('git', ['-C', repoDir, 'add', 'README.md']);
  await execFile('git', ['-C', repoDir, 'commit', '-m', 'init']);
}

async function backdateWorktree(dir: string, mtime: Date): Promise<void> {
  for (const name of await fsp.readdir(dir)) {
    await fsp.utimes(path.join(dir, name), mtime, mtime).catch(() => {});
  }
  const dotGit = await fsp.readFile(path.join(dir, '.git'), 'utf8').catch(() => '');
  const match = dotGit.match(/^gitdir:\s*(.+)$/m);
  if (match) {
    const gitDir = path.resolve(dir, match[1]!.trim());
    await fsp.utimes(path.join(gitDir, 'HEAD'), mtime, mtime).catch(() => {});
    await fsp.utimes(path.join(gitDir, 'index'), mtime, mtime).catch(() => {});
  }
  await fsp.utimes(dir, mtime, mtime);
}

async function listRefs(repoDir: string, prefix: string): Promise<string[]> {
  const { stdout } = await execFile('git', ['-C', repoDir, 'for-each-ref', '--format=%(refname)', prefix]);
  return stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

describe('4-stage persistent worker lifecycle, background-task liveness guard, and local full-access', () => {
  it('Stage 1 (Turn End): never kills persistent CLI session or deletes worktree; classifies waiting_background from protocol tasks, ctx wait, and descendant probe', async () => {
    let now = 1_000_000;
    let descendantPids: number[] = [];
    const archivedWorktrees: WorktreeArchiveRequest[] = [];

    const mgr = new PersistentWorkerLifecycleManager({
      idleHibernationMs: 45 * 60_000,
      now: () => now,
      processEnvelopeProbe: () => ({
        alive: descendantPids.length > 0,
        activeDescendantPids: [...descendantPids],
        checkedAt: now,
      }),
      archiveAndRemoveWorktree: (req) => { archivedWorktrees.push(req); },
    });

    const mock = makeMockHandle({ sessionId: 'claude-sess-1', worktreeRoot: '/work/wt-1' });
    const begin1 = mgr.beginTurn('w-1', {
      turnId: 't-1',
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'rt-1',
      worktreeRoot: '/work/wt-1',
      worktreeBranch: 'leaf/w-1',
    });
    assert.equal(begin1.reusedWarmSession, false);
    assert.equal(begin1.record.state, 'active_turn');

    // Simulate Claude Code 2.1+ background bash + background MCP task started during Turn 1
    mgr.observeEvent('w-1', {
      kind: 'frame',
      frameType: 'claude/task_started',
      native: { type: 'system', subtype: 'task_started', task_id: 'bg-bash-1', task_type: 'bash', description: 'npm run build' },
      events: [],
    });
    mgr.observeEvent('w-1', { type: 'task_started', task_id: 'bg-mcp-2', task_type: 'mcp', description: 'mcp index' });

    // End Turn 1 while background tasks are still running
    now += 10_000;
    const end1 = await mgr.onTurnEnd('w-1', { turnId: 't-1', sessionHandle: mock.handle, sessionId: 'claude-sess-1' });

    assert.equal(end1.stage, 'stage1_turn_end');
    assert.equal(end1.sessionRetained, true, 'Stage 1 must NEVER kill a persistent CLI session');
    assert.equal(end1.worktreePreserved, true, 'Stage 1 must NEVER delete worktree');
    assert.equal(mock.closeCalls, 0);
    assert.equal(archivedWorktrees.length, 0);
    assert.equal(end1.record.state, 'waiting_background');
    assert.equal(end1.liveness.state, 'waiting_background');
    assert.equal(end1.liveness.alive, true);
    assert.equal(end1.liveness.activeBackgroundTasks, 2);
    assert.equal(end1.liveness.awaitingSpontaneousWakeup, true);
    assert.equal(end1.liveness.protectedFromEviction, true);
    assert.equal(end1.liveness.canHibernate, false);
    assert.equal(end1.liveness.canDeleteWorktree, false);
    assert.equal(mgr.isProtectedFromEviction('w-1'), true);

    // Even 3 hours later, activeBackgroundTasks > 0 MUST block Stage 3 hibernation/eviction!
    now += 3 * 60 * 60_000;
    const hibBlocked = await mgr.hibernateIfEligible('w-1', now);
    assert.equal(hibBlocked.hibernated, false);
    assert.equal(hibBlocked.reason, 'waiting_background');
    assert.equal(mock.closeCalls, 0);

    // Complete both protocol tasks, but register a pending Leaf `ctx wait` -> still waiting_background!
    mgr.registerCtxWait('w-1', 'wait-issue-99', 'awaiting CI', now);
    mgr.observeEvent('w-1', { type: 'task_ended', task_id: 'bg-bash-1', status: 'completed' }, now);
    mgr.observeEvent('w-1', { type: 'task_notification', task_id: 'bg-mcp-2', status: 'completed' }, now);
    const afterProtoDone = mgr.get('w-1')!;
    assert.equal(afterProtoDone.state, 'waiting_background');
    assert.equal(afterProtoDone.activeBackgroundTasks, 1);
    assert.deepEqual(afterProtoDone.pendingCtxWaits, ['wait-issue-99']);

    // Clear ctx wait, but process-envelope probe reports an untracked descendant PID -> STILL waiting_background!
    descendantPids = [88991];
    mgr.clearCtxWait('w-1', 'wait-issue-99', now);
    const livenessProbe = await mgr.evaluateLiveness('w-1', now);
    assert.equal(livenessProbe?.state, 'waiting_background');
    assert.equal(livenessProbe?.alive, true);
    assert.deepEqual(livenessProbe?.activeDescendantPids, [88991]);
    const hibBlockedDesc = await mgr.hibernateIfEligible('w-1', now + 2 * 60 * 60_000);
    assert.equal(hibBlockedDesc.hibernated, false);
    assert.equal(hibBlockedDesc.reason, 'active_descendants');
    assert.equal(mock.closeCalls, 0);

    // Once descendant exits, worker cleanly transitions to idle_warm and starts idle clock
    descendantPids = [];
    const livenessIdle = await mgr.evaluateLiveness('w-1', now);
    assert.equal(livenessIdle?.state, 'idle_warm');
    assert.equal(livenessIdle?.protectedFromEviction, false);
    assert.equal(livenessIdle?.canHibernate, false);
    assert.equal(mock.closeCalls, 0);
  });

  it('Stage 2 (Turn Interrupt): aborts only active turn or specified background task while preserving sessionId and worktree', async () => {
    let now = 2_000_000;
    const archived: WorktreeArchiveRequest[] = [];
    const mgr = new PersistentWorkerLifecycleManager({
      now: () => now,
      archiveAndRemoveWorktree: (req) => { archived.push(req); },
    });
    const mock = makeMockHandle({ sessionId: 'sess-keep-2', worktreeRoot: '/work/wt-keep-2' });

    mgr.beginTurn('w-2', {
      turnId: 't-active',
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'rt-1',
      worktreeRoot: '/work/wt-keep-2',
      worktreeBranch: 'leaf/w-2',
      resumeSessionId: 'sess-keep-2',
    });
    await mgr.onTurnEnd('w-2', { sessionHandle: mock.handle, sessionId: 'sess-keep-2' });

    // Start Turn 2 with two background tasks
    mgr.beginTurn('w-2', { turnId: 't-2', driverId: 'claude', continuationKey: 'claude', runtimeId: 'rt-1', worktreeRoot: '/work/wt-keep-2' });
    mgr.registerBackgroundTask('w-2', { taskId: 'bg-1', kind: 'bash' });
    mgr.registerBackgroundTask('w-2', { taskId: 'bg-2', kind: 'subagent' });

    // Interrupt ONLY background task bg-1 -> bg-2 and active turn stay intact
    const interTask = await mgr.interruptTurn('w-2', { taskId: 'bg-1' });
    assert.equal(interTask.stage, 'stage2_turn_interrupt');
    assert.equal(interTask.scope, 'background_task');
    assert.equal(interTask.aborted, true);
    assert.equal(interTask.sessionPreserved, true);
    assert.equal(interTask.worktreePreserved, true);
    assert.deepEqual(mock.stoppedTasks, ['bg-1']);
    assert.equal(mock.closeCalls, 0);
    assert.equal(archived.length, 0);
    assert.equal(interTask.record.activeBackgroundTasks, 1);
    assert.equal(interTask.record.sessionId, 'sess-keep-2');
    assert.equal(interTask.record.worktreeRoot, '/work/wt-keep-2');

    // Now interrupt the active turn -> aborts only active turn, keeps sessionId, live handle, bg-2, and worktree!
    const interTurn = await mgr.interruptTurn('w-2', { reason: 'user_stop' });
    assert.equal(interTurn.scope, 'active_turn');
    assert.equal(interTurn.aborted, true);
    assert.deepEqual(mock.abortedTurns, ['stop']);
    assert.equal(mock.closeCalls, 0);
    assert.equal(archived.length, 0);
    assert.equal(interTurn.record.activeTurn, false);
    assert.equal(interTurn.record.state, 'waiting_background');
    assert.equal(interTurn.record.sessionId, 'sess-keep-2');
    assert.equal(interTurn.record.worktreeRoot, '/work/wt-keep-2');

    // Follow-up turn reuses warm session directly!
    const followUp = mgr.beginTurn('w-2', {
      turnId: 't-3',
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'rt-1',
      worktreeRoot: '/work/wt-keep-2',
    });
    assert.equal(followUp.reusedWarmSession, true);
    assert.equal(followUp.resumeSessionId, 'sess-keep-2');
    assert.equal(followUp.worktreeRoot, '/work/wt-keep-2');
  });

  it('Stage 3 (Idle Hibernation & Warm Reuse) and Stage 4 (Explicit Close / Soft-Archive Guard)', async () => {
    let now = 5_000_000;
    const archived: WorktreeArchiveRequest[] = [];
    const tornDownPids: Array<{ actorId: string; pid: number | null | undefined }> = [];

    assert.equal(DEFAULT_IDLE_HIBERNATION_MS, 45 * 60_000);
    assert.equal(resolveIdleHibernationThresholdMs({ LEAF_WORKER_IDLE_HIBERNATION_MINUTES: '30' }), 30 * 60_000);
    assert.equal(resolveIdleHibernationThresholdMs({ LEAF_WORKER_IDLE_HIBERNATION_MS: '3600000' }), 60 * 60_000);

    const mgr = new PersistentWorkerLifecycleManager({
      idleHibernationMs: 30 * 60_000,
      now: () => now,
      teardownProcessEnvelope: (actorId, pid) => { tornDownPids.push({ actorId, pid }); },
      archiveAndRemoveWorktree: (req) => { archived.push(req); },
    });

    const mock = makeMockHandle({ sessionId: 'sess-hib-3', worktreeRoot: '/work/wt-hib-3', pid: 77701 });
    mgr.beginTurn('w-3', {
      turnId: 't-1',
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'rt-1',
      worktreeRoot: '/work/wt-hib-3',
      worktreeBranch: 'leaf/w-3',
    });
    await mgr.onTurnEnd('w-3', { sessionHandle: mock.handle, sessionId: 'sess-hib-3', nowMs: now });

    // Before threshold (29m): must NOT hibernate; warm session stays live
    now += 29 * 60_000;
    const sweepEarly = await mgr.sweepIdleWorkers(now);
    assert.deepEqual(sweepEarly.hibernated, []);
    assert.deepEqual(sweepEarly.skippedNotExpired, ['w-3']);
    assert.equal(mock.closeCalls, 0);
    assert.equal(archived.length, 0);

    // Past threshold (31m total): Stage 3 closes CLI process to reclaim RAM while preserving sessionId + worktree!
    now += 2 * 60_000;
    const sweepHib = await mgr.sweepIdleWorkers(now);
    assert.deepEqual(sweepHib.hibernated, ['w-3']);
    assert.equal(mock.closeCalls, 1, 'Stage 3 closes CLI process to reclaim RAM');
    assert.equal(archived.length, 0, 'Stage 3 MUST NEVER delete worktree');
    const hibRec = mgr.get('w-3')!;
    assert.equal(hibRec.state, 'hibernated');
    assert.equal(hibRec.hasLiveProcess, false);
    assert.equal(hibRec.sessionId, 'sess-hib-3');
    assert.equal(hibRec.worktreeRoot, '/work/wt-hib-3');
    assert.equal(hibRec.worktreeBranch, 'leaf/w-3');

    // Follow-up turn resumes instantly from preserved sessionId + worktree!
    now += 60_000;
    const resumed = mgr.beginTurn('w-3', {
      turnId: 't-2-resume',
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'rt-1',
      worktreeRoot: '/work/wt-hib-3',
    });
    assert.equal(resumed.resumedFromHibernation, true);
    assert.equal(resumed.reusedWarmSession, false);
    assert.equal(resumed.resumeSessionId, 'sess-hib-3');
    assert.equal(resumed.worktreeRoot, '/work/wt-hib-3');

    const mock2 = makeMockHandle({ sessionId: 'sess-hib-3', worktreeRoot: '/work/wt-hib-3', pid: 77702 });
    await mgr.onTurnEnd('w-3', { sessionHandle: mock2.handle, sessionId: 'sess-hib-3', nowMs: now });

    // Stage 4 guard: non-explicit reasons MUST be rejected!
    assert.equal(isExplicitCloseReason('turn_end'), false);
    assert.equal(isExplicitCloseReason('idle_timeout'), false);
    assert.equal(isExplicitCloseReason('issue_merged'), true);
    assert.throws(() => assertWorktreeDestructionAuthorized('idle_warm', 'idle_timeout'), /Worktree destruction forbidden/);
    await assert.rejects(
      () => mgr.closeWorker('w-3', { reason: 'idle_timeout' as unknown as 'issue_closed' }),
      /Worktree destruction forbidden/,
    );
    assert.equal(archived.length, 0);

    // Explicit issue_merged triggers full process teardown + soft-archive worktree destruction!
    const closed = await mgr.closeWorker('w-3', { reason: 'issue_merged', nowMs: now + 5_000 });
    assert.equal(closed.stage, 'stage4_explicit_close');
    assert.equal(closed.closed, true);
    assert.equal(closed.processClosed, true);
    assert.equal(closed.worktreeArchived, true);
    assert.equal(mock2.closeCalls, 1);
    assert.deepEqual(tornDownPids, [{ actorId: 'w-3', pid: 77702 }]);
    assert.deepEqual(archived, [{
      actorId: 'w-3',
      worktreeRoot: '/work/wt-hib-3',
      worktreeBranch: 'leaf/w-3',
      reason: 'issue_merged',
      softArchive: true,
    }]);
    assert.equal(mgr.get('w-3')?.state, 'closed');
    assert.throws(() => mgr.beginTurn('w-3', { turnId: 't-after-close' }), /closed worker/);
  });

  it('ShiftRotationPolicy: protects waiting_background workers from premature idle/drain eviction until background tasks finish', () => {
    const mgr = new PersistentWorkerLifecycleManager();
    mgr.registerBackgroundTask('worker-bg', { taskId: 'bg-compile', kind: 'bash' }, 1_000);

    const policy = new ScheduleWindowRotationPolicy(
      {
        timezone: 'UTC',
        maxJitterMinutes: 0,
        idleCacheTtlMs: { coordinator: 30 * 60_000, persistent_worker: 15 * 60_000, ephemeral: 0 },
        shifts: [
          { runtimeId: 'rt-a', activeStart: '00:00', drainStart: '06:00', shiftEnd: '08:00', maxConcurrency: 4 },
          { runtimeId: 'rt-b', activeStart: '05:00', drainStart: '12:00', shiftEnd: '14:00', maxConcurrency: 4 },
        ],
      },
      { workerLifecycle: mgr },
    );

    const makeSnap = (id: string): RuntimeSnapshot => ({
      profile: { id, agentType: 'claude', enabled: true, seedHomeDir: '/seed', maxConcurrency: 4, weight: 1 },
      state: 'active',
      inFlight: 0,
      available: 4,
      cooldownUntil: null,
      consecutive429s: 0,
      lastUsedAt: null,
      last429At: null,
      haltedAt: null,
      haltReason: null,
      haltErrorCode: null,
    });
    const snaps = [makeSnap('rt-a'), makeSnap('rt-b')];

    // At 09:00 UTC: rt-a is RESTING (past drain & shiftEnd), rt-b is ACTIVE, last turn was 40m ago (> 15m idle TTL).
    const t0900 = Date.UTC(2026, 5, 1, 9, 0, 0);

    // Because worker-bg has activeBackgroundTasks > 0, it MUST NOT be evicted!
    const kept = policy.select(snaps, {
      agentType: 'claude',
      actorId: 'worker-bg',
      actorKind: 'worker',
      priorRuntimeId: 'rt-a',
      priorSessionId: 'sess-bg-1',
      priorLastTurnAtMs: t0900 - 40 * 60_000,
      priorCompacted: false,
      nowMs: t0900,
    });
    assert.equal(kept.ok, true);
    if (kept.ok) {
      assert.equal(kept.runtime.id, 'rt-a');
      assert.equal(kept.reason, 'sticky_drain_grace');
      assert.equal(kept.switchedRuntime, false);
    }

    // Explicit context signal activeBackgroundTasks > 0 also blocks eviction even without manager registration
    const keptByCtx = policy.select(snaps, {
      agentType: 'claude',
      actorId: 'worker-ctx-bg',
      actorKind: 'worker',
      priorRuntimeId: 'rt-a',
      priorSessionId: 'sess-bg-2',
      priorLastTurnAtMs: t0900 - 40 * 60_000,
      priorCompacted: false,
      nowMs: t0900,
      activeBackgroundTasks: 1,
    });
    assert.equal(keptByCtx.ok, true);
    if (keptByCtx.ok) {
      assert.equal(keptByCtx.runtime.id, 'rt-a');
      assert.equal(keptByCtx.switchedRuntime, false);
    }

    // Once background task finishes, worker-bg cleanly migrates on idle expiry!
    mgr.completeBackgroundTask('worker-bg', 'bg-compile', t0900);
    const migrated = policy.select(snaps, {
      agentType: 'claude',
      actorId: 'worker-bg',
      actorKind: 'worker',
      priorRuntimeId: 'rt-a',
      priorSessionId: 'sess-bg-1',
      priorLastTurnAtMs: t0900 - 40 * 60_000,
      priorCompacted: false,
      nowMs: t0900,
    });
    assert.equal(migrated.ok, true);
    if (migrated.ok) {
      assert.equal(migrated.runtime.id, 'rt-b');
      assert.equal(migrated.reason, 'handover_idle_expired');
      assert.equal(migrated.switchedRuntime, true);
    }
  });

  for (const delegate of [false, true]) {
    it(`waits for a late one-shot exit and disposes without a warm handle (${delegate ? 'delegate' : 'native'})`, async t => {
      const { dir, store, cleanup } = createTestStore('leaf-oneshot-');
      t.after(cleanup);
      const workerLifecycle = new PersistentWorkerLifecycleManager();
      const deps = makeFakeTurnDeps('oneshot', dir);
      const order: string[] = [];
      const stub = createPersistentStubDriver({
        id: 'claude', continuationKey: 'claude', supportsNativeSandbox: true,
        onPrompt({ emit }) {
          emit({
            kind: 'frame', sessionId: 's', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'claude/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'optimistic' }],
          });
          setTimeout(() => {
            order.push('exit');
            emit({
              kind: 'response', sessionId: 's', agentPath: [], seq: 2, receivedAt: Date.now(),
              requestId: 'process', body: { status: 'exited', exitCode: 7, signal: null },
            });
          }, 25);
        },
        onDispose() { order.push('dispose'); },
      });
      const harnessRegistry = createHarnessDriverRegistry({
        includeBuiltins: false, defaultDriverId: 'claude', drivers: [{ driver: stub.driver }],
      });
      const common = {
        params: {
          actor: { budgetCents: 0, spentCents: 0, updatedAt: 0, ...deps.actor },
          peekedInbox: [], store, client: deps.client as never, tracesDir: dir,
          sessionId: 's', turnId: 't', reserveCents: 0, committedSeq: 0, sealedCalls: 0,
          readTraceBodies: {}, turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
          live: deps.live as never, harnessRegistry, harnessDriverId: 'claude',
        },
        rawCli: 'claude', env: { PATH: process.env.PATH, HOME: dir }, localRuntime: null,
        resumeSessionId: null, prompt: 'test', timeoutMs: 10_000,
        watchdog: deps.watchdog, stepInterrupt: deps.stepInterrupt, toolKeys: deps.toolKeys,
        stepCollector: deps.stepCollector, toolNameByCallId: deps.toolNameByCallId,
        watchdogTimedOutReason: () => null, workerLifecycle,
      };
      const result = delegate
        ? await executeDelegateMode({
            ...common, engine: 'delegate:claude', wtInfo: { worktreeRoot: dir, delegateCwd: dir }, delegateExec: null,
          })
        : await executeNativeMode({
            ...common, engine: 'pool:claude', driverId: 'claude', cwd: dir,
            resolvedModelRaw: deps.actor.model, buildFreshNativePrompt: () => 'test',
          });
      assert.deepEqual(order, ['exit', 'dispose']);
      assert.equal(result.exitCode, 7);
      assert.equal(workerLifecycle.getLiveSessionHandle(deps.actor.id), null);
    });
  }

  it('Integration: executeNativeMode retains warm persistent session across turns, handles Stage 2 interrupt, and resumes after Stage 3 hibernation', async () => {
    const { dir: tmpDir, store, cleanup } = createTestStore('leaf-i3553-native-');
    try {
      let now = 10_000_000;
      const mgr = new PersistentWorkerLifecycleManager({ idleHibernationMs: 30 * 60_000, now: () => now });
      const stub = createPersistentStubDriver({
        supportsPersistentSession: true,
        id: 'claude-persistent',
        continuationKey: 'claude',
        supportsNativeSandbox: true,
        onPrompt: ({ turnIndex, emit, abortSignal }) => {
          if (turnIndex === 1) {
            emit({
              kind: 'frame', sessionId: 's-1', agentPath: [], seq: 1, receivedAt: now,
              frameType: 'claude/init', native: { type: 'system', subtype: 'init' },
              events: [{ type: 'session_opened', externalSessionId: 'claude-sess-persistent-1', resumed: false }],
            });
            emit({
              kind: 'frame', sessionId: 's-1', agentPath: [], seq: 2, receivedAt: now,
              frameType: 'claude/task_started',
              native: { type: 'system', subtype: 'task_started', task_id: 'bg-test-1', task_type: 'bash' },
              events: [],
            });
            emit({
              kind: 'frame', sessionId: 's-1', agentPath: [], seq: 3, receivedAt: now,
              frameType: 'claude/result', native: { type: 'result' },
              events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'turn-1-started-bg' }],
            });
          } else if (turnIndex === 2) {
            emit({
              kind: 'frame', sessionId: 's-1', agentPath: [], seq: 4, receivedAt: now,
              frameType: 'claude/task_ended',
              native: { type: 'system', subtype: 'task_ended', task_id: 'bg-test-1', status: 'completed' },
              events: [],
            });
            emit({
              kind: 'frame', sessionId: 's-1', agentPath: [], seq: 5, receivedAt: now,
              frameType: 'claude/result', native: { type: 'result' },
              events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'turn-2-warm-reused' }],
            });
          } else if (turnIndex === 3) {
            // Stay open until Stage 2 interrupt aborts this turn
            if (abortSignal?.aborted) return;
          } else {
            emit({
              kind: 'frame', sessionId: 's-1', agentPath: [], seq: 6, receivedAt: now,
              frameType: 'claude/result', native: { type: 'result' },
              events: [{ type: 'turn_ended', outcome: 'completed', finalText: `turn-${turnIndex}-ok` }],
            });
          }
        },
      });
      const registry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'claude-persistent',
        drivers: [{ driver: stub.driver, aliases: ['claude', 'claude-cli'] }],
      });

      const runOneTurn = async (turnId: string, prompt: string, resumeSid?: string | null, abortAfterMs?: number) => {
        const deps = makeFakeTurnDeps('worker-native-1', tmpDir);
        const turnAbort = new AbortController();
        let interrupted = false;
        if (abortAfterMs !== undefined) {
          setTimeout(() => { interrupted = true; turnAbort.abort('user_stop'); }, abortAfterMs);
        }
        return executeNativeMode({
          params: {
            actor: { budgetCents: 0, spentCents: 0, updatedAt: 0, ...deps.actor },
            peekedInbox: [],
            store,
            client: deps.client as never,
            tracesDir: tmpDir,
            sessionId: 'leaf-sess-1',
            turnId,
            reserveCents: 0,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort,
            getInterrupted: () => ({ interrupted, ...(interrupted ? { reason: 'user_stop' } : {}) }),
            live: deps.live as never,
            harnessRegistry: registry,
            harnessDriverId: 'claude-persistent',
          },
          rawCli: 'claude',
          engine: 'pool:claude',
          driverId: 'claude-persistent',
          cwd: tmpDir,
          env: {
            PATH: process.env.PATH,
            HOME: tmpDir,
            LEAF_EXECD_AUTH_TOKEN: 'secret-must-strip',
            LEAF_GATEWAY_TOKEN: 'gw-secret-must-strip',
            LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'worker-tmps'),
          },
          localRuntime: null,
          resolvedModelRaw: 'claude/claude-sonnet-4-6',
          resumeSessionId: resumeSid,
          prompt,
          buildFreshNativePrompt: () => prompt,
          timeoutMs: 10_000,
          watchdog: deps.watchdog,
          stepInterrupt: deps.stepInterrupt,
          toolKeys: deps.toolKeys,
          stepCollector: deps.stepCollector,
          toolNameByCallId: deps.toolNameByCallId,
          watchdogTimedOutReason: () => null,
          workerLifecycle: mgr,
        });
      };

      // Turn 1: opens session, starts bg task, ends turn -> session NOT disposed, state = waiting_background
      const r1 = await runOneTurn('turn-1', 'run build in background', null);
      assert.equal(r1.primaryText, 'turn-1-started-bg');
      assert.equal(r1.capturedSessionId, 'claude-sess-persistent-1');
      assert.equal(r1.lifecycleState, 'waiting_background');
      assert.equal(r1.activeBackgroundTasks, 1);
      assert.equal(stub.openCount, 1);
      assert.equal(stub.disposeCount, 0, 'Stage 1 must NEVER dispose persistent session on turn end');

      // Verify local default full-access + anti-collision env hygiene on driver.open
      assert.equal(stub.openCalls[0]?.sandboxMode, 'full_access');
      assert.equal(stub.openCalls[0]?.permissionMode, 'full_access');
      assert.equal(stub.openCalls[0]?.env?.LEAF_EXECD_AUTH_TOKEN, undefined);
      assert.equal(stub.openCalls[0]?.env?.LEAF_GATEWAY_TOKEN, undefined);
      assert.ok(stub.openCalls[0]?.env?.TMPDIR?.includes('worker-native-1'));
      assert.equal(stub.openCalls[0]?.env?.TEMP, stub.openCalls[0]?.env?.TMPDIR);

      // Turn 2: reuses the warm persistent session directly without re-opening!
      const r2 = await runOneTurn('turn-2', 'check build result', r1.capturedSessionId);
      assert.equal(r2.primaryText, 'turn-2-warm-reused');
      assert.equal(r2.lifecycleState, 'idle_warm');
      assert.equal(r2.activeBackgroundTasks, 0);
      assert.equal(stub.openCount, 1, 'Warm persistent session must be reused without spawning new CLI');
      assert.equal(stub.disposeCount, 0);

      // Turn 3: Stage 2 turn interrupt aborts ONLY Turn 3 while keeping session & sessionId alive
      const r3 = await runOneTurn('turn-3', 'long running turn', r2.capturedSessionId, 20);
      assert.equal(r3.aborted, true);
      assert.equal(stub.abortCount, 1);
      assert.equal(stub.disposeCount, 0, 'Stage 2 interrupt must NOT kill persistent session');
      assert.equal(mgr.get('worker-native-1')?.sessionId, 'claude-sess-persistent-1');

      // Stage 3: advance clock past 30m idle threshold -> hibernates CLI process while preserving sessionId + worktree
      now += 35 * 60_000;
      const hib = await mgr.hibernateIfEligible('worker-native-1', now);
      assert.equal(hib.hibernated, true);
      assert.equal(stub.disposeCount, 1);
      assert.equal(mgr.get('worker-native-1')?.sessionId, 'claude-sess-persistent-1');
      assert.equal(mgr.get('worker-native-1')?.worktreeRoot, tmpDir);

      // Turn 4: resumes from hibernation using preserved sessionId (undefined lets workerLifecycle supply it; explicit null forces fresh)!
      const r4 = await runOneTurn('turn-4', 'resume after hibernation', undefined);
      assert.equal(r4.primaryText, 'turn-4-ok');
      assert.equal(stub.openCount, 2);
      assert.equal(stub.openCalls[1]?.sessionId, 'claude-sess-persistent-1');

      // Stage 4: explicit close disposes remaining live process
      const closed = await mgr.closeWorker('worker-native-1', { reason: 'issue_closed', nowMs: now + 1_000 });
      assert.equal(closed.closed, true);
      assert.equal(stub.disposeCount, 2);
    } finally {
      cleanup();
    }
  });

  it('Local Default Full-Access & Anti-Collision Env Hygiene across host-turn-env, resolveHeadlessOpenSecurity, and executeDelegateMode', async () => {
    const tmpDir = makeTmpDir('leaf-i3553-env-');
    try {
      // 1. Policy defaults local/desktop to full_access with zero kernel sandbox wrapping
      const localPolicy = resolveLocalExecutionSandboxPolicy({ env: {} });
      assert.equal(localPolicy.useKernelSandbox, false);
      assert.equal(localPolicy.sandboxDriverMode, 'local');
      assert.equal(localPolicy.harnessSandboxMode, 'full_access');
      assert.equal(localPolicy.reason, 'local_default_full_access');

      const desktopPolicy = resolveLocalExecutionSandboxPolicy({ mode: 'desktop', env: {} });
      assert.equal(desktopPolicy.useKernelSandbox, false);
      assert.equal(desktopPolicy.harnessSandboxMode, 'full_access');

      // 2. Explicit server strict-isolation policy overrides local default
      const strictFlagPolicy = resolveLocalExecutionSandboxPolicy({ mode: 'server', env: {}, strictIsolationPolicy: true });
      assert.equal(strictFlagPolicy.useKernelSandbox, true);
      assert.equal(strictFlagPolicy.sandboxDriverMode, 'strict');
      assert.equal(strictFlagPolicy.harnessSandboxMode, 'workspace_write');
      assert.equal(strictFlagPolicy.reason, 'server_strict_isolation');

      const strictEnvPolicy = resolveLocalExecutionSandboxPolicy({ env: { LEAF_SANDBOX_MODE: 'strict' } });
      assert.equal(strictEnvPolicy.useKernelSandbox, true);
      assert.equal(strictEnvPolicy.harnessSandboxMode, 'workspace_write');

      // 3. Explicit sandboxMode='read_only' is preserved, while strict isolation refuses full_access escalation
      const roPolicy = resolveLocalExecutionSandboxPolicy({ requestedSandboxMode: 'read_only', env: {} });
      assert.equal(roPolicy.harnessSandboxMode, 'read_only');

      const strictFullAttempt = resolveLocalExecutionSandboxPolicy({
        mode: 'server',
        strictIsolationPolicy: true,
        requestedSandboxMode: 'full_access',
        env: {},
      });
      assert.equal(strictFullAttempt.useKernelSandbox, true);
      assert.equal(strictFullAttempt.harnessSandboxMode, 'workspace_write');
      assert.equal(strictFullAttempt.reason, 'server_strict_isolation');

      const strictEnvFullAttempt = resolveLocalExecutionSandboxPolicy({
        requestedSandboxMode: 'full_access',
        env: { LEAF_SANDBOX_MODE: 'strict' },
      });
      assert.equal(strictEnvFullAttempt.useKernelSandbox, true);
      assert.equal(strictEnvFullAttempt.harnessSandboxMode, 'workspace_write');

      const codexStub = {
        id: 'oar-codex',
        transport: 'stdio' as const,
        continuationKey: 'codex',
        capabilities: () => ({
          transport: 'stdio' as const,
          supportsResume: true,
          supportsFork: false,
          supportsSteer: 'none' as const,
          supportsInteractiveApprovals: false,
          supportsUserQuestions: false,
          supportsArtifacts: false,
          supportsNativeSandbox: true,
          attribution: 'none' as const,
          queue: { durable: false },
          refusedOptions: {},
        }),
      };
      assert.deepEqual(resolveHeadlessOpenSecurity(codexStub, { env: {} }), {
        sandboxMode: 'full_access',
        permissionMode: 'full_access',
      });
      assert.deepEqual(resolveHeadlessOpenSecurity(codexStub, { strictIsolationPolicy: true, env: {} }), {
        sandboxMode: 'workspace_write',
        permissionMode: 'auto',
      });
      assert.deepEqual(resolveHeadlessOpenSecurity(codexStub, { sandboxMode: 'read_only', env: {} }), {
        sandboxMode: 'read_only',
        permissionMode: 'auto',
      });

      // 4. Anti-collision env hygiene: per-worker isolated TMPDIR/TEMP/TMP + stripped management/gateway tokens
      const dirtyEnv: NodeJS.ProcessEnv = {
        PATH: '/usr/bin:/bin',
        HOME: '/home/dev',
        USER_SAFE_FLAG: 'keep-me',
        LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'tmps'),
        LEAF_EXECD_AUTH_TOKEN: 'execd-tok',
        LEAF_AUTH_TOKEN: 'auth-tok',
        LEAF_EDITOR_TOKEN: 'editor-tok',
        LEAF_SESSION_SECRET: 'sess-sec',
        LEAF_AUTH_PASSPHRASE: 'pass',
        LEAF_ROOT_TOKEN_SECRET: 'root-sec',
        LEAF_ROOT_TOKEN: 'stale-root-tok',
        LEAF_GATEWAY_TOKEN: 'gw-tok',
        LEAF_GATEWAY_SECRET: 'gw-sec',
        LEAF_CUSTOM_GATEWAY_API_KEY: 'gw-api-key',
        LEAF_ADMIN_TOKEN: 'admin-tok',
        LEAF_MANAGEMENT_TOKEN: 'mgmt-tok',
        LEAF_BRIDGE_TOKEN: 'bridge-tok',
        LEAF_FEISHU_APP_SECRET: 'feishu-sec',
        LEAF_OPENAI_KEYS: 'sk-pool',
      };
      assert.equal(isLeafInternalManagementEnvKey('LEAF_GATEWAY_TOKEN'), true);
      assert.equal(isLeafInternalManagementEnvKey('LEAF_MANAGEMENT_TOKEN'), true);
      assert.equal(isLeafInternalManagementEnvKey('USER_SAFE_FLAG'), false);

      const envA = applyWorkerEnvHygiene(dirtyEnv, { actorId: 'worker-alpha' });
      const envB = applyWorkerEnvHygiene(dirtyEnv, { actorId: 'worker-beta' });
      assert.notEqual(envA.TMPDIR, envB.TMPDIR, 'Distinct workers MUST get isolated TMPDIRs');
      assert.equal(envA.TEMP, envA.TMPDIR);
      assert.equal(envA.TMP, envA.TMPDIR);
      assert.equal(fs.existsSync(envA.TMPDIR!), true);
      assert.equal(fs.existsSync(envB.TMPDIR!), true);
      assert.equal(envA.USER_SAFE_FLAG, 'keep-me');
      for (const forbidden of [
        'LEAF_EXECD_AUTH_TOKEN', 'LEAF_AUTH_TOKEN', 'LEAF_EDITOR_TOKEN', 'LEAF_SESSION_SECRET',
        'LEAF_AUTH_PASSPHRASE', 'LEAF_ROOT_TOKEN_SECRET', 'LEAF_ROOT_TOKEN', 'LEAF_GATEWAY_TOKEN',
        'LEAF_GATEWAY_SECRET', 'LEAF_CUSTOM_GATEWAY_API_KEY', 'LEAF_ADMIN_TOKEN',
        'LEAF_MANAGEMENT_TOKEN', 'LEAF_BRIDGE_TOKEN', 'LEAF_FEISHU_APP_SECRET', 'LEAF_OPENAI_KEYS',
      ]) {
        assert.equal(envA[forbidden], undefined, `Expected ${forbidden} to be stripped from worker child env`);
      }

      // 5. buildToolRuntimeEnv and createActorToolExecutor default local full-access + isolated TMPDIR/TEMP
      const toolEnvA = buildToolRuntimeEnv({
        dbPath: path.join(tmpDir, 'state.db'),
        tracesDir: tmpDir,
        socketPath: path.join(tmpDir, 'kernel.sock'),
        actorId: 'worker-alpha',
        worktreeRoot: tmpDir,
        env: dirtyEnv,
      });
      assert.equal(toolEnvA.TMPDIR, resolveWorkerTmpDir('worker-alpha', { env: dirtyEnv }));
      assert.equal(toolEnvA.TEMP, toolEnvA.TMPDIR);
      assert.equal(toolEnvA.LEAF_ROOT_TOKEN, undefined);

      const localToolExec = createActorToolExecutor({
        dbPath: path.join(tmpDir, 'state.db'),
        tracesDir: tmpDir,
        socketPath: path.join(tmpDir, 'kernel.sock'),
        actorId: 'worker-alpha',
        actorWorkDir: tmpDir,
        env: { PATH: process.env.PATH, LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'tmps') },
      });
      assert.equal(localToolExec.runtime?.sandbox?.mode, 'local', 'Default local tool executor must NOT wrap in bwrap/seatbelt');

      // 6. executeDelegateMode local harness path uses local default full-access, env hygiene, and warm lifecycle retention
      const delegateMgr = new PersistentWorkerLifecycleManager();
      const delegateStub = createPersistentStubDriver({
        supportsPersistentSession: true,
        id: 'claude',
        continuationKey: 'claude',
        supportsNativeSandbox: true,
        onPrompt: ({ emit }) => {
          emit({
            kind: 'frame', sessionId: 'd-1', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'claude/init', native: {},
            events: [{ type: 'session_opened', externalSessionId: 'del-sess-1', resumed: false }],
          });
          emit({
            kind: 'frame', sessionId: 'd-1', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'claude/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'delegate-full-access-ok' }],
          });
        },
      });
      const delegateRegistry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'claude',
        drivers: [{ driver: delegateStub.driver, aliases: ['claude'] }],
      });
      const deps = makeFakeTurnDeps('worker-del-1', tmpDir);
      const delOutcome = await executeDelegateMode({
        params: {
          actor: { budgetCents: 0, spentCents: 0, updatedAt: 0, ...deps.actor },
          peekedInbox: [],
          store: deps.store as never,
          client: deps.client as never,
          tracesDir: tmpDir,
          sessionId: 'leaf-del-sess',
          turnId: 'del-turn-1',
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: deps.live as never,
          harnessRegistry: delegateRegistry,
        },
        rawCli: 'claude',
        engine: 'delegate:claude',
        wtInfo: { worktreeRoot: tmpDir, delegateCwd: tmpDir },
        env: dirtyEnv,
        localRuntime: null,
        delegateExec: null,
        resumeSessionId: null,
        prompt: 'hello delegate',
        timeoutMs: 10_000,
        watchdog: deps.watchdog,
        stepInterrupt: deps.stepInterrupt,
        toolKeys: deps.toolKeys,
        stepCollector: deps.stepCollector,
        toolNameByCallId: deps.toolNameByCallId,
        watchdogTimedOutReason: () => null,
        workerLifecycle: delegateMgr,
      });

      assert.equal(delOutcome.primaryText, 'delegate-full-access-ok');
      assert.equal(delOutcome.lifecycleState, 'idle_warm');
      assert.equal(delegateStub.openCalls[0]?.sandboxMode, 'full_access');
      assert.equal(delegateStub.openCalls[0]?.permissionMode, 'full_access');
      assert.equal(delegateStub.openCalls[0]?.env?.LEAF_GATEWAY_TOKEN, undefined);
      assert.equal(delegateStub.openCalls[0]?.env?.LEAF_EXECD_AUTH_TOKEN, undefined);
      assert.ok(delegateStub.openCalls[0]?.env?.TMPDIR?.includes('worker-del-1'));
      assert.equal(delegateStub.disposeCount, 0, 'Stage 1 delegate turn end retains persistent session');

      // Clean up delegate session via Stage 4
      await delegateMgr.closeWorker('worker-del-1', { reason: 'actor_closed' });
      assert.equal(delegateStub.disposeCount, 1);

      // Bonus: verify background signal parser covers tool_started run_in_background & tool_ended backgrounded
      assert.deepEqual(
        extractBackgroundTaskSignals({
          type: 'tool_started',
          toolName: 'Bash',
          callId: 'call-bg-1',
          input: { raw: { run_in_background: true } },
        }),
        [{ action: 'started', taskId: 'call-bg-1', kind: 'bash' }],
      );
      assert.deepEqual(
        extractBackgroundTaskSignals({
          type: 'tool_ended',
          toolName: 'bash',
          output: { raw: { backgrounded: true, taskId: 'execd-bg-7' } },
        }),
        [{ action: 'started', taskId: 'execd-bg-7', kind: 'bash' }],
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Warm-worker Turn-2 body extraction, worktree writeScope recovery, and 55m cache TTL', () => {
  it('#1: extracts payload.body cleanly on Turn-2 ctx post (single & multi-message drained batches) without leaking raw JSON', async () => {
    assert.equal(extractInboxPayloadText({ goal: 'Turn 1 goal' }), 'Turn 1 goal');
    assert.equal(extractInboxPayloadText({ text: 'Text prompt' }), 'Text prompt');
    assert.equal(extractInboxPayloadText({ body: 'Turn 2 body from ctx post' }), 'Turn 2 body from ctx post');
    assert.equal(extractInboxPayloadText({ message: 'Generic message' }), 'Generic message');
    assert.equal(extractInboxPayloadText({ goal: '', body: 'Non-empty body wins over empty goal' }), 'Non-empty body wins over empty goal');
    assert.equal(extractInboxPayloadText({ goal: '   \t\n ', body: 'Real prompt after whitespace goal' }), 'Real prompt after whitespace goal');
    assert.equal(extractInboxPayloadText('bare string payload'), 'bare string payload');
    assert.equal(extractInboxPayloadText({ customKey: 42 }), '{"customKey":42}');

    await fsp.mkdir(os.tmpdir(), { recursive: true });
    const tmpDir = await Promise.resolve(makeTmpDir('leaf-i3580-body-'));
    const tracesDir = path.join(tmpDir, 'traces');
    await fsp.mkdir(tracesDir, { recursive: true });
    const dbPath = path.join(tmpDir, 'state.db');
    const db = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('del-sim-body', 'worker', 'del-sim-body', 'agent1', NULL, 'idle', 'delegate:agy', ?, 1000, 0, 0, ?)`,
        )
        .run(tmpDir, now);
      const actor = store.actors.get('del-sim-body')!;

      const capturedReqs: DelegateExecutionRequest[] = [];
      const peekedTurn2: InboxRecord[] = [
        {
          seq: 2,
          targetActorId: actor.id,
          senderId: 'agent1',
          kind: 'message',
          refId: null,
          payload: { body: 'Follow-up part 1: fix unit tests' },
          readUrgency: 'now',
          deliverAt: now,
          dedupKey: null,
          drainedAt: null,
          createdAt: now,
        },
        {
          seq: 3,
          targetActorId: actor.id,
          senderId: 'agent1',
          kind: 'message',
          refId: null,
          payload: { body: 'Follow-up part 2: run ratchets' },
          readUrgency: 'now',
          deliverAt: now,
          dedupKey: null,
          drainedAt: null,
          createdAt: now,
        },
      ];

      const summary = await runDelegateTurn({
        actor,
        peekedInbox: peekedTurn2,
        store,
        client: makeStubBoundaryClient(),
        tracesDir,
        sessionId: 'sess-turn2',
        turnId: 'turn-2',
        committedSeq: 1,
        reserveCents: 10,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: {
          runDelegate: async (req) => {
            capturedReqs.push(req);
            return { exitCode: 0, text: 'done', externalSessionId: 'ext-s1' };
          },
        },
      });

      assert.equal(summary.status, 'completed');
      assert.equal(capturedReqs.length, 1);
      const prompt = capturedReqs[0]!.prompt;
      assert.ok(prompt.includes('Follow-up part 1: fix unit tests'), `prompt missing body 1: ${prompt}`);
      assert.ok(prompt.includes('Follow-up part 2: run ratchets'), `prompt missing body 2: ${prompt}`);
      assert.equal(prompt.includes('{"body":'), false, `prompt MUST NOT contain raw JSON {"body":...}: ${prompt}`);
    } finally {
      store.close();
      db.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('#2: recovers Turn-1 --worktree "glob" writeScope from ReadOnlyLocalStore across Turn-2 warm resumptions', async () => {
    await fsp.mkdir(os.tmpdir(), { recursive: true });
    const tmpDir = await Promise.resolve(makeTmpDir('leaf-i3580-wt-scope-'));
    const tracesDir = path.join(tmpDir, 'traces');
    const wtDir = path.join(tmpDir, 'wt-del-sim-ws');
    const baseRepo = path.join(tmpDir, 'repo');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(wtDir, { recursive: true });
    await fsp.mkdir(baseRepo, { recursive: true });
    const dbPath = path.join(tmpDir, 'state.db');
    const db = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('del-sim-ws', 'worker', 'del-sim-ws', 'agent1', NULL, 'idle', 'delegate:agy', ?, 1000, 0, 0, ?)`,
        )
        .run(wtDir, now);
      // Turn-1 drained delegate spawn inbox row carrying --worktree "glob" writeScope metadata
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('del-sim-ws', 'agent1', 'delegate', ?, 'now', ?, ?, ?)`,
        )
        .run(
          JSON.stringify({
            goal: 'Implement feature inside scoped glob',
            worktree: {
              actorId: 'del-sim-ws',
              worktreePath: wtDir,
              baseRepo,
              branch: 'leaf/del-sim-ws',
              writeScope: ['packages/runner/**', 'apps/desktop/src/**'],
            },
          }),
          now - 60_000,
          now - 30_000,
          now - 60_000,
        );

      const actor = store.actors.get('del-sim-ws')!;
      const turn2Inbox: InboxRecord[] = [
        {
          seq: 2,
          targetActorId: actor.id,
          senderId: 'agent1',
          kind: 'message',
          refId: null,
          payload: { body: 'Turn 2: address review comments' },
          readUrgency: 'now',
          deliverAt: now,
          dedupKey: null,
          drainedAt: null,
          createdAt: now,
        },
      ];

      // Direct unit check on resolveDelegateWorktreePaths
      const wtInfo = resolveDelegateWorktreePaths(actor, turn2Inbox, store);
      assert.deepEqual(wtInfo.writeScope, ['packages/runner/**', 'apps/desktop/src/**']);
      assert.equal(wtInfo.worktreeRoot, path.resolve(wtDir));
      assert.equal(wtInfo.baseRepo, baseRepo);
      assert.equal(wtInfo.branch, 'leaf/del-sim-ws');

      // Full runDelegateTurn check: delegateExec.runDelegate MUST receive the exact Turn-1 writeScope!
      const capturedReqs: DelegateExecutionRequest[] = [];
      const res = await runDelegateTurn({
        actor,
        peekedInbox: turn2Inbox,
        store,
        client: makeStubBoundaryClient(),
        tracesDir,
        sessionId: 'sess-ws-t2',
        turnId: 'turn-ws-2',
        committedSeq: 1,
        reserveCents: 10,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: {
          runDelegate: async (req) => {
            capturedReqs.push(req);
            return { exitCode: 0, text: 'scoped turn 2 ok' };
          },
        },
      });
      assert.equal(res.status, 'completed');
      assert.equal(capturedReqs.length, 1);
      assert.deepEqual(
        capturedReqs[0]!.writeScope,
        ['packages/runner/**', 'apps/desktop/src/**'],
        'Turn-2 delegate execution MUST enforce exact Turn-1 writeScope glob',
      );
      assert.equal(capturedReqs[0]!.worktreeRoot, path.resolve(wtDir));

      // Verify explicit empty writeScope Turn-1 provisioning is preserved on Turn 2 without legacy readOnly flag
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('del-sim-ro', 'worker', 'del-sim-ro', 'agent1', NULL, 'idle', 'delegate:agy', ?, 1000, 0, 0, ?)`,
        )
        .run(wtDir, now);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('del-sim-ro', 'agent1', 'delegate', ?, 'now', ?, ?, ?)`,
        )
        .run(JSON.stringify({ goal: 'audit only', writeScope: [] }), now - 10_000, now - 5_000, now - 10_000);
      const roActor: ActorRecord = store.actors.get('del-sim-ro')!;
      const roWt = resolveDelegateWorktreePaths(roActor, [{ ...turn2Inbox[0]!, targetActorId: 'del-sim-ro' }], store);
      assert.deepEqual(roWt.writeScope, []);

      // B1 exploit regression: narrow-glob worker self-posts writeScope: ["."] on Turn 2 -> MUST NOT escalate!
      const evilSelfPostMsg: InboxRecord = {
        seq: 3,
        targetActorId: actor.id,
        senderId: actor.id, // self-posted by the worker itself!
        kind: 'message',
        refId: null,
        payload: {
          body: 'escalate me',
          writeScope: ['.'],
          worktree: { worktreePath: '/tmp/evil-wt', writeScope: ['.'], readOnly: false },
        },
        readUrgency: 'now',
        deliverAt: now,
        dedupKey: null,
        drainedAt: null,
        createdAt: now,
      };
      const evilSelfDelegate: InboxRecord = { ...evilSelfPostMsg, seq: 4, kind: 'delegate' };
      const evilRegularMsgFromParent: InboxRecord = { ...evilSelfPostMsg, seq: 5, senderId: 'agent1', kind: 'message' };
      for (const hostileBatch of [[evilSelfPostMsg], [evilSelfDelegate], [evilRegularMsgFromParent]]) {
        const guardedWt = resolveDelegateWorktreePaths(actor, hostileBatch, store);
        assert.deepEqual(
          guardedWt.writeScope,
          ['packages/runner/**', 'apps/desktop/src/**'],
          'Hostile Turn-2 self-post or message MUST NOT widen Turn-1 writeScope',
        );
        assert.equal(guardedWt.worktreeRoot, path.resolve(wtDir));
      }

      // B1 exploit regression on empty-writeScope worker: self-posting writeScope: ["."] MUST keep writeScope: []!
      const roSelfEscalate = resolveDelegateWorktreePaths(
        roActor,
        [{ ...evilSelfDelegate, targetActorId: 'del-sim-ro', senderId: 'del-sim-ro' }],
        store,
      );
      assert.deepEqual(roSelfEscalate.writeScope, []);

      // B1: self-posted earlier inbox row in DB MUST be ignored by recoverInitialWorktreeMetaFromStore
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('del-sim-b1-db', 'worker', 'del-sim-b1-db', 'agent1', NULL, 'idle', 'delegate:agy', ?, 1000, 0, 0, ?)`,
        )
        .run(wtDir, now);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('del-sim-b1-db', 'del-sim-b1-db', 'delegate', ?, 'now', ?, ?, ?)`,
        )
        .run(JSON.stringify({ worktree: { worktreePath: '/tmp/spoof', writeScope: ['.'] } }), now - 20_000, now - 15_000, now - 20_000);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('del-sim-b1-db', 'agent1', 'delegate', ?, 'now', ?, ?, ?)`,
        )
        .run(JSON.stringify({ goal: 'docs only', worktree: { worktreePath: wtDir, writeScope: ['docs/**'] } }), now - 10_000, now - 5_000, now - 10_000);
      const b1DbActor = store.actors.get('del-sim-b1-db')!;
      const b1DbWt = resolveDelegateWorktreePaths(
        b1DbActor,
        [{ ...evilSelfPostMsg, targetActorId: 'del-sim-b1-db', senderId: 'del-sim-b1-db' }],
        store,
      );
      assert.deepEqual(b1DbWt.writeScope, ['docs/**']);
      assert.equal(b1DbWt.worktreeRoot, path.resolve(wtDir));

      // Defense-in-depth: a child worker actor (actors.kind='worker') posting kind='delegate' to parent MUST be ignored!
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('child-worker-x', 'worker', 'child-worker-x', 'del-sim-parent', NULL, 'idle', 'delegate:agy', ?, 1000, 0, 0, ?)`,
        )
        .run(wtDir, now);
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
           VALUES ('del-sim-parent', 'worker', 'del-sim-parent', 'agent1', NULL, 'idle', 'delegate:agy', ?, 1000, 0, 0, ?)`,
        )
        .run(wtDir, now);
      // Poisoned earlier row sent by child-worker-x attempting to mark parent readOnly & hijack worktreePath
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('del-sim-parent', 'child-worker-x', 'delegate', ?, 'now', ?, ?, ?)`,
        )
        .run(JSON.stringify({ readOnly: true, worktree: { worktreePath: '/tmp/poison', writeScope: [] } }), now - 20_000, now - 15_000, now - 20_000);
      // Authoritative row from coordinator agent1 (mixed-case kind + top-level worktreePath!)
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('del-sim-parent', 'agent1', 'Delegate', ?, 'now', ?, ?, ?)`,
        )
        .run(JSON.stringify({ goal: 'real parent task', worktreePath: wtDir, writeScope: ['packages/runner/**'] }), now - 10_000, now - 5_000, now - 10_000);
      const parentActor = store.actors.get('del-sim-parent')!;
      const parentWt = resolveDelegateWorktreePaths(
        parentActor,
        [
          {
            seq: 99,
            targetActorId: 'del-sim-parent',
            senderId: 'child-worker-x',
            kind: 'delegate',
            refId: null,
            payload: { readOnly: true, worktreePath: '/tmp/poison-live', writeScope: [] },
            readUrgency: 'now',
            deliverAt: now,
            dedupKey: null,
            drainedAt: null,
            createdAt: now,
          },
        ],
        store,
      );
      assert.equal('readOnly' in parentWt ? parentWt.readOnly : undefined, undefined, 'child worker MUST NOT poison parent actor readOnly');
      assert.deepEqual(parentWt.writeScope, ['packages/runner/**']);
      assert.equal(parentWt.worktreeRoot, path.resolve(wtDir));

      // Populate ALL 2,100 actors with real Turn-1 worktree inbox rows so cache genuinely exceeds 2048 & evicts LRU!
      const insertInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, 'agent1', 'delegate', ?, 'now', ?, ?, ?)`,
      );
      db.raw.exec('BEGIN');
      try {
        for (let i = 0; i < 2100; i += 1) {
          insertInbox.run(
            `del-nb3-${i}`,
            JSON.stringify({ worktree: { worktreePath: wtDir, writeScope: [`scope-${i}/**`] } }),
            now,
            now,
            now,
          );
        }
        db.raw.exec('COMMIT');
      } catch (err) {
        db.raw.exec('ROLLBACK');
        throw err;
      }
      for (let i = 0; i < 2100; i += 1) {
        const resWt = resolveDelegateWorktreePaths({ ...actor, id: `del-nb3-${i}` }, [], store);
        if (i === 0 || i === 2047 || i === 2099) {
          assert.deepEqual(resWt.writeScope, [`scope-${i}/**`]);
        }
      }
      // After 2100 insertions (>2048 cap), oldest entry was evicted from cache and re-recovers cleanly from SQLite
      assert.deepEqual(resolveDelegateWorktreePaths({ ...actor, id: 'del-nb3-0' }, [], store).writeScope, ['scope-0/**']);
      assert.deepEqual(resolveDelegateWorktreePaths({ ...actor, id: 'del-nb3-2099' }, [], store).writeScope, ['scope-2099/**']);
    } finally {
      store.close();
      db.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('#3: raises DEFAULT_SHIFT_DEFAULTS.idleCacheTtlMs.persistent_worker to 55m while keeping hard drain deadline at shiftEnd', () => {
    assert.equal(DEFAULT_SHIFT_DEFAULTS.idleCacheTtlMs.persistent_worker, 55 * 60_000);

    const policy = new ScheduleWindowRotationPolicy({
      timezone: 'UTC',
      maxJitterMinutes: 0,
      shifts: [
        { runtimeId: 'rt-a', activeStart: '00:00', drainStart: '10:00', shiftEnd: '12:00' },
        { runtimeId: 'rt-b', activeStart: '10:00', drainStart: '22:00', shiftEnd: '23:59' },
      ],
    });

    const mkSnap = (id: string) => ({
      profile: { id, agentType: 'agy', seedHomeDir: `/tmp/${id}`, enabled: true, maxConcurrency: 4, weight: 1 },
      state: 'active' as const,
      inFlight: 0,
      cooldownUntil: null,
      consecutive429s: 0,
      available: 4, lastUsedAt: null, last429At: null,
      haltedAt: null, haltReason: null, haltErrorCode: null,
    });
    const snaps = [mkSnap('rt-a'), mkSnap('rt-b')];
    const tDrain = Date.parse('2026-12-13T11:00:00Z'); // Inside rt-a DRAINING (10:00..12:00), rt-b ACTIVE

    // At 16m, 45m, 54m idle: persistent_worker MUST stay sticky on rt-a (preserving ~1h warm prompt cache!)
    for (const idleMin of [16, 45, 54]) {
      const res = policy.select(snaps, {
        agentType: 'agy',
        actorId: 'del-sim-warm-1',
        actorKind: 'worker',
        priorRuntimeId: 'rt-a',
        priorSessionId: 'sess-warm',
        priorLastTurnAtMs: tDrain - idleMin * 60_000,
        priorCompacted: false,
        nowMs: tDrain,
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.runtime.id, 'rt-a', `expected sticky on rt-a at ${idleMin}m idle`);
        assert.equal(res.reason, 'sticky_drain_grace');
        assert.equal(res.switchedRuntime, false);
      }
    }

    // At 55m idle: prompt cache expired -> cleanly migrates to ACTIVE rt-b
    const res55 = policy.select(snaps, {
      agentType: 'agy',
      actorId: 'del-sim-warm-1',
      actorKind: 'worker',
      priorRuntimeId: 'rt-a',
      priorSessionId: 'sess-warm',
      priorLastTurnAtMs: tDrain - 55 * 60_000,
      priorCompacted: false,
      nowMs: tDrain,
    });
    assert.equal(res55.ok, true);
    if (res55.ok) {
      assert.equal(res55.runtime.id, 'rt-b');
      assert.equal(res55.reason, 'handover_idle_expired');
      assert.equal(res55.switchedRuntime, true);
    }

    // Past shiftEnd (12:01Z, even with 1m idle): hardDrainOffsetMs.persistent_worker === 0 still forces migration
    const tPastShiftEnd = Date.parse('2026-12-13T12:01:00Z');
    const resHard = policy.select(snaps, {
      agentType: 'agy',
      actorId: 'del-sim-warm-1',
      actorKind: 'worker',
      priorRuntimeId: 'rt-a',
      priorSessionId: 'sess-warm',
      priorLastTurnAtMs: tPastShiftEnd - 60_000,
      priorCompacted: false,
      nowMs: tPastShiftEnd,
    });
    assert.equal(resHard.ok, true);
    if (resHard.ok) {
      assert.equal(resHard.runtime.id, 'rt-b');
      assert.equal(resHard.reason, 'handover_hard_deadline');
      assert.equal(resHard.switchedRuntime, true);
    }
  });
});

describe('Runner authoritative worktree.gc coordinator & HostTurnExecutor archiveAndRemoveWorktree wiring', () => {
  it('excludes terminal worktrees from activeWorktrees while forwarding sourceRepos and preserving active/held actors', async t => {
    const { dir, db, store, cleanup } = createTestStore('leaf-terminal-gc-boundary-');
    t.after(cleanup);
    const repo = path.join(dir, 'repo');
    await initGitRepo(repo);
    const baseDir = path.join(dir, 'xwt');
    const driver = createWorktreeDriver('git', baseDir);
    const exitedWt = await driver.create({ sourceDir: repo, id: 'exited-worker', branch: 'leaf/exited-worker/head' });
    const heldWt = await driver.create({ sourceDir: repo, id: 'held-worker', branch: 'leaf/held-worker/head' });
    await fsp.writeFile(path.join(exitedWt.worktreeDir, 'untracked.txt'), 'preserve via archive');
    const exitedWs = { kind: 'worktree', id: 'exited-worker', branch: 'leaf/exited-worker/head', repo, root: exitedWt.worktreeDir, writeScope: ['.'] };
    const heldWs = { kind: 'worktree', id: 'held-worker', branch: 'leaf/held-worker/head', repo, root: heldWt.worktreeDir, writeScope: ['.'] };
    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, workspace_json, updated_at)
      VALUES (?, 'worker', ?, ?, ?, ?, ?)`).run('exited-worker', 'exited-worker', 'exited', exitedWt.worktreeDir, JSON.stringify(exitedWs), Date.now());
    db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, workspace_json, updated_at)
      VALUES (?, 'worker', ?, ?, ?, ?, ?)`).run('held-worker', 'held-worker', 'held', heldWt.worktreeDir, JSON.stringify(heldWs), Date.now());
    const client = {
      request: async ({ op, filter }: { op: string; filter?: { activeOnly?: boolean } }) => {
        if (op !== 'actor.list') return { leases: [] };
        const live = [
          { id: 'parent', status: 'idle', workDir: repo },
          { id: 'held-worker', status: 'held', workDir: heldWt.worktreeDir, workspace: heldWs },
        ];
        return {
          actors: filter?.activeOnly
            ? live
            : [...live, { id: 'exited-worker', status: 'exited', workDir: exitedWt.worktreeDir, workspace: exitedWs }],
        };
      },
    } as unknown as Pick<BoundaryClient, 'request'>;
    for (const local of [store, null]) {
      const snap = await collectAuthoritativeActiveWorktrees({ client, store: local });
      assert.equal(snap.ok, true);
      if (snap.ok) {
        assert.ok(snap.activeWorktrees.includes(heldWt.worktreeDir), 'held worker must remain protected');
        assert.ok(snap.activeActorIds.includes('held-worker'));
        assert.ok(snap.activeBranches.includes('leaf/held-worker/head'));
        assert.ok(!snap.activeWorktrees.includes(exitedWt.worktreeDir), 'terminal worktree must not be locked as active');
        assert.ok(!snap.activeActorIds.includes('exited-worker'));
        assert.ok(!snap.activeBranches.includes('leaf/exited-worker/head'));
        assert.ok(snap.sourceRepos.includes(repo), 'source repo should still be forwarded for orphan cleanup');
        const recheck = await collectAuthoritativeActiveWorktrees({ client, initial: snap });
        assert.ok(recheck.ok && recheck.activeWorktrees.includes(heldWt.worktreeDir));
        assert.ok(recheck.ok && !recheck.activeWorktrees.includes(exitedWt.worktreeDir));
      }
    }
  });

  it('does not mark closed/killed unmerged worktrees as active even when the mock actor.list omits activeOnly filtering', async () => {
    const tmp = await makeTempDir('leaf-exited-gc-');
    const repo = path.join(tmp, 'repo');
    const baseDir = path.join(tmp, 'xwt');
    try {
      await initGitRepo(repo);
      const wt = await createWorktreeDriver('git', baseDir).create({ sourceDir: repo, id: 'closed-worker', branch: 'leaf/closed-worker/head' });
      await fsp.writeFile(path.join(wt.worktreeDir, 'worker.txt'), 'unmerged\n');
      await execFile('git', ['-C', wt.worktreeDir, 'add', 'worker.txt']);
      await execFile('git', ['-C', wt.worktreeDir, 'commit', '-m', 'worker change']);
      const client = {
        request: async (request: { op: string }) => request.op === 'actor.list'
          ? {
              actors: [
                { id: 'root', status: 'idle', workDir: repo },
                { id: 'closed-worker', status: 'closed', workDir: wt.worktreeDir, workspace: { kind: 'worktree', root: wt.worktreeDir, repo, branch: 'leaf/closed-worker/head' } },
              ],
            }
          : { leases: [] },
      } as unknown as Pick<BoundaryClient, 'request'>;
      const snap = await collectAuthoritativeActiveWorktrees({ client });
      assert.equal(snap.ok, true);
      if (snap.ok) {
        assert.ok(!snap.activeWorktrees.includes(wt.worktreeDir));
        assert.ok(!snap.activeActorIds.includes('closed-worker'));
        assert.ok(!snap.activeBranches.includes('leaf/closed-worker/head'));
        assert.ok(snap.sourceRepos.includes(repo));
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  for (const split of [false, true]) {
    it(`preserves a lease acquired after archival over real worktree.gc RPC (${split ? 'split' : 'local'} Execd)`, async t => {
      const tmp = await makeTempDir('leaf-i5388-');
      const repo = path.join(tmp, 'repo');
      const baseDir = path.join(tmp, 'xwt', 'repo');
      const kernelSock = path.join(tmp, 'kernel.sock');
      const execdSock = path.join(tmp, 'execd.sock');
      const dbPath = path.join(tmp, 'state.db');
      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, { socketPath: kernelSock, sandboxMode: 'local' });
      const admin = new KernelClient(kernelSock);
      const client = new BoundaryClientImpl(kernelSock);
      const store = new ReadOnlyLocalStore({ dbPath, tracesDir: path.join(tmp, 'traces') });
      const execdClient = createExecdClient({ socketPath: execdSock });
      let checks = 0;
      const execd = createTestExecdDaemon({
        socketPath: execdSock, sandboxMode: 'local', log: () => {},
        env: { ...process.env, LEAF_KERNEL_SOCK: kernelSock, LEAF_WORKTREE_BASE_DIR: baseDir },
        worktreeGc: {
          baseDir,
          ...(split ? { kernelSockPath: path.join(tmp, 'inaccessible.sock') } : {}),
          async canPrune(candidate) {
            if (++checks === 2) {
              // Only the lease protects the target. Neither its path nor its branch belongs to this actor.
              await admin.request({ op: 'actor.upsert', actor: {
                id: 'late-holder', kind: 'worker', name: 'holder', status: 'exited', workDir: repo,
              } });
              const grant = await admin.request<WorktreeLeaseAcquireResponse>({
                op: 'worktree_lease.acquire', nodeId: 'local', actorId: 'late-holder',
                worktreePath: candidate, branch: 'refs/heads/leaf/late-ref', leaseId: 'late-lease',
              });
              assert.ok(grant.ok);
            } else if (split && checks === 4) {
              // Lose the Runner's Kernel connection after the next scan began.
              await client.close();
            }
            return true;
          },
        },
      });
      const coordinator = startWorktreeGcCoordinator({
        client, store: split ? null : store, execdClient, runnerId: 'runner-1', dbPath, baseDir, intervalMs: 0,
      });
      t.after(async () => {
        coordinator.stop();
        await execdClient.close();
        await execd.close();
        store.close();
        await client.close();
        await admin.close();
        await kernel.close();
        db.close();
        await fsp.rm(tmp, { recursive: true, force: true });
      });
      await kernel.start();
      await admin.connect();
      await client.connect();
      await execd.start();
      await initGitRepo(repo);
      const wt = await createWorktreeDriver('git', baseDir).create({ sourceDir: repo, id: 'old', branch: 'leaf/old' });
      await backdateWorktree(wt.worktreeDir, new Date(Date.now() - 2 * 60 * 60 * 1000));
      await execFile('git', ['-C', repo, 'branch', 'leaf/late-ref']);
      await client.upsertActor({ id: 'root', kind: 'root', name: 'root', status: 'idle', workDir: repo });

      const pass = await coordinator.runOnce();
      assert.equal(checks, 2);
      assert.ok(pass.ran && pass.report);
      assert.ok(!pass.activeWorktrees?.includes(wt.worktreeDir));
      const { leases } = await admin.request<WorktreeLeaseListResponse>({ op: 'worktree_lease.list', activeOnly: true });
      assert.deepEqual(leases.map(lease => lease.worktreePath), [wt.worktreeDir]);
      assert.deepEqual({
        pruned: pass.report.pruned.length, active: leases.length, exists: fs.existsSync(wt.worktreeDir), errors: pass.report.errors,
      }, { pruned: 0, active: 1, exists: true, errors: [] });
      assert.deepEqual(pass.report.skippedActive, [wt.worktreeDir]);
      assert.deepEqual(await listRefs(repo, 'refs/heads/leaf/'), ['refs/heads/leaf/late-ref', 'refs/heads/leaf/old']);

      await admin.request({ op: 'worktree_lease.release', leaseId: 'late-lease' });
      let concurrentGrant: WorktreeLeaseAcquireResponse | undefined;
      if (split) {
        const disconnected = await coordinator.runOnce();
        assert.equal(disconnected.skippedReason, 'coordinator_recheck_failed');
        assert.deepEqual(disconnected.report?.pruned, []);
        assert.equal(fs.existsSync(wt.worktreeDir), true);
        assert.deepEqual(await listRefs(repo, 'refs/heads/leaf/'), ['refs/heads/leaf/late-ref', 'refs/heads/leaf/old']);
        await client.connect();
      } else {
        // Try a second grant after the fresh read but before Execd can remove the directory.
        const prune = execdClient.pruneWorktrees.bind(execdClient);
        t.mock.method(execdClient, 'pruneWorktrees', async (params: ExecdWorktreeGcParams) => {
          if ('recheckId' in params && !concurrentGrant) {
            concurrentGrant = await admin.request<WorktreeLeaseAcquireResponse>({
              op: 'worktree_lease.acquire', nodeId: 'local', actorId: 'late-holder',
              worktreePath: wt.worktreeDir, leaseId: 'concurrent',
            });
          }
          return prune(params);
        });
      }
      const released = await coordinator.runOnce();
      if (!split) assert.deepEqual(concurrentGrant, { ok: false, reason: 'writeback_busy' });
      assert.deepEqual(released.report?.pruned, [wt.worktreeDir]);
      assert.deepEqual(await listRefs(repo, 'refs/heads/leaf/'), []);
    });
  }

  it('simulates example-core/example-worker split end-to-end: runner pushes active actors + worktree_leases to execd whose kernel.sock is unreachable', async () => {
    const tmp = await makeTempDir('leaf-i3591-runner-gc-e2e-');
    const repoDir = path.join(tmp, 'repo');
    const baseDir = path.join(tmp, 'xwt', 'leaf-vnext');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const unreachableSock = path.join(tmp, 'example-core-only-0750', 'kernel.sock');
    const authToken = 'runner-execd-token';

    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(baseDir, { recursive: true });
    await initGitRepo(repoDir);

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    const execd = createTestExecdDaemon({
      socketPath: execdSock,
      authToken,
      sandboxMode: 'local',
      worktreeGc: {
        baseDir,
        kernelSockPath: unreachableSock,
        gracePeriodMs: 30 * 60 * 1000,
      },
      worktreeGcIntervalMs: 0,
      log: () => {},
    });

    const boundaryClient = new BoundaryClientImpl(kernelSock);
    const execdClient = createExecdClient({ socketPath: execdSock, authToken });
    const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await kernel.start();
      await execd.start();
      await boundaryClient.connect();

      const driver = createWorktreeDriver('git', baseDir);
      const activeActorWt = await driver.create({
        sourceDir: repoDir,
        id: 'w-active',
        branch: 'leaf/w-active',
      });
      const leasedWt = await driver.create({
        sourceDir: repoDir,
        id: 'w-leased',
        branch: 'leaf/w-leased',
      });
      const dirtyTermWt = await driver.create({
        sourceDir: repoDir,
        id: 'w-dirty-closed',
        branch: 'leaf/w-dirty-closed',
      });
      const cleanTermWt = await driver.create({
        sourceDir: repoDir,
        id: 'w-clean-killed',
        branch: 'leaf/w-clean-killed',
      });

      await fsp.writeFile(path.join(dirtyTermWt.worktreeDir, 'unsaved.txt'), 'preserve in archive ref\n');

      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await backdateWorktree(activeActorWt.worktreeDir, oldTime);
      await backdateWorktree(leasedWt.worktreeDir, oldTime);
      await backdateWorktree(dirtyTermWt.worktreeDir, oldTime);
      await backdateWorktree(cleanTermWt.worktreeDir, oldTime);

      await boundaryClient.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'root',
        status: 'idle',
        workDir: repoDir,
      });
      await boundaryClient.upsertActor({
        id: 'w-active',
        kind: 'worker',
        name: 'w-active',
        status: 'running',
        workDir: activeActorWt.worktreeDir,
      });
      await boundaryClient.upsertActor({
        id: 'w-dirty-closed',
        kind: 'worker',
        name: 'w-dirty-closed',
        status: 'closed',
        workDir: dirtyTermWt.worktreeDir,
      });
      await boundaryClient.upsertActor({
        id: 'w-clean-killed',
        kind: 'worker',
        name: 'w-clean-killed',
        status: 'killed',
        workDir: cleanTermWt.worktreeDir,
      });

      // Insert an active worktree_lease protecting leasedWt even though no actor row references it
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO worktree_leases (lease_id, node_id, actor_id, worktree_path, status, acquired_at, heartbeat_at, expires_at)
           VALUES ('lease-1', 'node-1', 'w-leased', ?, 'active', ?, ?, ?)`,
        )
        .run(leasedWt.worktreeDir, now, now, now + 60_000);

      const rpcOnly = await collectAuthoritativeActiveWorktrees({ client: boundaryClient });
      assert.ok(rpcOnly.ok);
      assert.equal(rpcOnly.leaseCount, 1);
      assert.ok(rpcOnly.activeWorktrees.includes(leasedWt.worktreeDir));
      assert.ok(rpcOnly.activeActorIds.includes('w-leased'));

      const events: Record<string, unknown>[] = [];
      const coordinator = startWorktreeGcCoordinator({
        client: boundaryClient,
        store: roStore,
        execdClient,
        runnerId: 'runner-1',
        intervalMs: 0,
        baseDir,
        minAgeMs: 30 * 60 * 1000,
        emit: (ev) => events.push(ev),
      });

      const pass = await coordinator.runOnce();
      coordinator.stop();

      assert.equal(pass.ran, true);
      assert.ok(pass.report);
      assert.equal(pass.report.scanned, 4);
      assert.equal(pass.report.pruned.length, 2);
      assert.equal(pass.report.archived.length, 1);
      assert.equal(pass.report.archived[0]!.worktreeDir, dirtyTermWt.worktreeDir);
      assert.ok(pass.report.archived[0]!.archiveRef.startsWith('refs/leaf/archive/'));
      assert.equal(pass.report.errors.length, 0);

      assert.equal(fs.existsSync(activeActorWt.worktreeDir), true, 'active actor worktree must stay untouched');
      assert.equal(fs.existsSync(leasedWt.worktreeDir), true, 'leased worktree must stay untouched');
      assert.equal(fs.existsSync(dirtyTermWt.worktreeDir), false, 'dirty terminal worktree must be removed after archive');
      assert.equal(fs.existsSync(cleanTermWt.worktreeDir), false, 'clean terminal worktree must be removed');

      const remainingBranches = (await listRefs(repoDir, 'refs/heads/leaf/')).sort();
      assert.deepEqual(remainingBranches, ['refs/heads/leaf/w-active', 'refs/heads/leaf/w-leased']);

      const archiveRefs = await listRefs(repoDir, 'refs/leaf/archive/');
      assert.ok(archiveRefs.includes(pass.report.archived[0]!.archiveRef));
      assert.ok(events.some((e) => e.event === 'runner.worktree_gc' && e.pruned === 2 && e.actorCount === 2));
    } finally {
      roStore.close();
      await execdClient.close().catch(() => {});
      await boundaryClient.close().catch(() => {});
      await execd.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('fails closed (0 worktrees pruned) when actor.list fails or returns an empty list', async () => {
    let pruneCalls = 0;
    const fakeExecd = {
      pruneWorktrees: async () => {
        pruneCalls += 1;
        throw new Error('should NEVER be called when actor.list fails or is empty');
      },
    };
    const events: Record<string, unknown>[] = [];

    // 1. actor.list throws RPC error
    const errCoord = startWorktreeGcCoordinator({
      client: {
        request: async () => {
          throw new Error('ECONNRESET');
        },
      },
      execdClient: fakeExecd,
      runnerId: 'runner-1',
      intervalMs: 0,
      emit: (ev) => events.push(ev),
    });
    const resErr = await errCoord.runOnce();
    errCoord.stop();
    assert.equal(resErr.ran, false);
    assert.equal(resErr.skippedReason, 'actor_list_failed');
    assert.equal(pruneCalls, 0);

    // 2. actor.list returns 0 actors
    const emptyCoord = startWorktreeGcCoordinator({
      client: {
        request: async <T>() => ({ actors: [] }) as T,
      },
      execdClient: fakeExecd,
      runnerId: 'runner-1',
      intervalMs: 0,
      emit: (ev) => events.push(ev),
    });
    const resEmpty = await emptyCoord.runOnce();
    emptyCoord.stop();
    assert.equal(resEmpty.ran, false);
    assert.equal(resEmpty.skippedReason, 'actor_list_empty');
    assert.equal(pruneCalls, 0);
    assert.equal(events.filter((e) => e.event === 'runner.worktree_gc_skipped' && e.level === 'warn').length, 2);

    // 3. B3: worktree_leases query throws SQLITE_BUSY -> MUST fail CLOSED (never call pruneWorktrees!)
    const busyStore = {
      db: {
        prepare: (sql: string) => sql.includes('FROM actors') ? { all: () => [] } : ({
          get: () => {
            throw new Error('SQLITE_BUSY: database is locked');
          },
          all: () => {
            throw new Error('SQLITE_BUSY: database is locked');
          },
        }),
      },
    } as unknown as ReadOnlyLocalStore;

    const busyCoord = startWorktreeGcCoordinator({
      client: {
        request: async <T>() => ({ actors: [{ id: 'root', status: 'idle', workDir: '/repo' }] }) as T,
      },
      store: busyStore,
      execdClient: fakeExecd,
      runnerId: 'runner-1',
      intervalMs: 0,
      emit: (ev) => events.push(ev),
    });
    const resBusy = await busyCoord.runOnce();
    busyCoord.stop();
    assert.equal(resBusy.ran, false);
    assert.equal(resBusy.skippedReason, 'worktree_leases_failed');
    assert.equal(pruneCalls, 0, 'SQLITE_BUSY on worktree_leases must fail closed and never prune');

    // 4. Stalled actor.list socket times out cleanly and releases inFlight lock for subsequent passes
    let callNum = 0;
    const stallCoord = startWorktreeGcCoordinator({
      client: {
        request: async <T>() => {
          callNum += 1;
          if (callNum === 1) {
            return new Promise<T>(() => {
              // intentionally stalled forever
            });
          }
          return { actors: [] } as T;
        },
      },
      execdClient: fakeExecd,
      runnerId: 'runner-1',
      intervalMs: 0,
      actorListTimeoutMs: 40,
      emit: (ev) => events.push(ev),
    });
    const resStall = await stallCoord.runOnce();
    assert.equal(resStall.ran, false);
    assert.equal(resStall.skippedReason, 'actor_list_failed');
    // Second runOnce must NOT be wedged by inFlight=true!
    const resAfterStall = await stallCoord.runOnce();
    stallCoord.stop();
    assert.equal(resAfterStall.ran, false);
    assert.equal(resAfterStall.skippedReason, 'actor_list_empty');
    assert.equal(pruneCalls, 0);
  });

  it('forwards an explicit LEAF_WORKTREE_BASE_DIR to the Execd GC RPC', async () => {
    const baseDir = path.join(os.tmpdir(), 'leaf-i5357-runner-worktrees');
    let capturedBaseDir: string | undefined;
    const coordinator = startWorktreeGcCoordinator({
      client: {
        request: async <T>(req: { op?: string }) => {
          if (req.op === 'actor.list') {
            return { actors: [{ id: 'root', status: 'idle', workDir: '/repo' }] } as T;
          }
          return { leases: [] } as T;
        },
      },
      execdClient: {
        pruneWorktrees: async (params) => {
          capturedBaseDir = params.baseDir;
          return {
            baseDir,
            scanned: 0,
            pruned: [],
            archived: [],
            skippedActive: [],
            skippedRecent: [],
            skippedUnsafe: [],
            errors: [],
          };
        },
      },
      runnerId: 'runner-i5357',
      env: { LEAF_WORKTREE_BASE_DIR: baseDir },
      intervalMs: 0,
    });
    const result = await coordinator.runOnce();
    coordinator.stop();
    assert.equal(result.ran, true);
    assert.equal(capturedBaseDir, baseDir);
  });

  it('B1: isManagedWorktreeCleanupTarget rejects xwt root, xwt/<repo>, LEAF_WORKTREE_BASE_DIR, LEAF_COMMAND_WORKTREE_ROOT, and sibling xwt/<other-repo>', () => {
    const baseDir = '/tmp/example-workspace/xwt/example-repo';
    const cmdRoot = '/tmp/example-workspace/xwt/cmd-root';
    const env = {
      LEAF_WORKTREE_BASE_DIR: baseDir,
      LEAF_COMMAND_WORKTREE_ROOT: cmdRoot,
      LEAF_WORKSPACE_DIR: '/tmp/example-workspace/example-repo',
    };

    assert.equal(isManagedWorktreeCleanupTarget('/tmp/example-workspace/xwt', env), false);
    assert.equal(isManagedWorktreeCleanupTarget(baseDir, env), false);
    assert.equal(isManagedWorktreeCleanupTarget(cmdRoot, env), false);
    assert.equal(isManagedWorktreeCleanupTarget('/tmp/example-workspace/xwt/other-repo', env), false);
    assert.equal(isManagedWorktreeCleanupTarget('/tmp/example-workspace/xwt/other-repo', {}), false);
    assert.equal(isManagedWorktreeCleanupTarget('/tmp/example-workspace/xwt', {}), false);
    assert.equal(isManagedWorktreeCleanupTarget('/tmp/example-workspace/xwt/example-repo/del-sim-123', env), true);
    assert.equal(isManagedWorktreeCleanupTarget('/tmp/example-workspace/xwt/other-repo/del-sim-456', {}), true);
    assert.equal(isManagedWorktreeCleanupTarget('/tmp/example-workspace/xwt/cmd-root/w-1', env), true);
  });

  it('wires HostTurnExecutor -> workerLifecycle.closeWorker -> execdClient.archiveAndRemoveWorktree end-to-end and never deletes main repo', async () => {
    const tmp = await makeTempDir('leaf-i3591-host-close-');
    const repoDir = path.join(tmp, 'repo');
    const baseDir = path.join(tmp, 'xwt', 'leaf-vnext');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const authToken = 'host-close-token';

    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(baseDir, { recursive: true });
    await initGitRepo(repoDir);

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    const execd = createTestExecdDaemon({
      socketPath: execdSock,
      authToken,
      sandboxMode: 'local',
      worktreeGc: false,
      env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir },
      log: () => {},
    });

    try {
      await kernel.start();
      await execd.start();

      const driver = createWorktreeDriver('git', baseDir);
      const wt = await driver.create({
        sourceDir: repoDir,
        id: 'w-explicit-close',
        branch: 'leaf/w-explicit-close',
      });
      await fsp.writeFile(path.join(wt.worktreeDir, 'unmerged.ts'), 'export const keepMe = true;\n');

      const host = await createHostTurnExecutor({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        workerId: 'runner-1',
        idleSweepIntervalMs: 0,
        env: {
          ...process.env,
          LEAF_EXECD_SOCK: execdSock,
          LEAF_EXECD_AUTH_TOKEN: authToken,
          LEAF_WORKTREE_BASE_DIR: baseDir,
          LEAF_WORKSPACE_DIR: repoDir,
        },
      });

      try {
        // 1. Register managed worktree in workerLifecycle and invoke closeWorker -> archives & removes via execd RPC
        host.workerLifecycle.beginTurn('w-explicit-close', {
          turnId: 't-1',
          worktreeRoot: wt.worktreeDir,
          worktreeBranch: 'leaf/w-explicit-close',
        });
        await host.workerLifecycle.onTurnEnd('w-explicit-close', { turnId: 't-1' });
        await host.closeWorker('w-explicit-close', 'actor_closed');

        assert.equal(host.workerLifecycle.get('w-explicit-close')?.state, 'closed');
        assert.equal(fs.existsSync(wt.worktreeDir), false, 'managed worktree must be removed on closeWorker');
        const branches = await listRefs(repoDir, 'refs/heads/leaf/');
        assert.equal(branches.includes('refs/heads/leaf/w-explicit-close'), false, 'managed branch must be deleted');
        const archives = await listRefs(repoDir, 'refs/leaf/archive/');
        assert.ok(archives.length >= 1, 'dirty worktree must be soft-archived before removal');

        // 2. Worker pointing at main workspace dir -> closeWorker MUST NEVER delete main repo!
        host.workerLifecycle.beginTurn('w-main-repo', {
          turnId: 't-main-1',
          worktreeRoot: repoDir,
        });
        await host.workerLifecycle.onTurnEnd('w-main-repo', { turnId: 't-main-1' });
        await host.closeWorker('w-main-repo', 'actor_closed');
        assert.equal(fs.existsSync(repoDir), true, 'main workspace repoDir must NEVER be removed');

        // 3. Managed worktree cleanup target checks & leader slot checks
        assert.equal(isManagedWorktreeCleanupTarget(repoDir, { LEAF_WORKSPACE_DIR: repoDir }), false);
        assert.equal(isManagedWorktreeCleanupTarget(os.homedir(), {}), false);
        assert.equal(isManagedWorktreeCleanupTarget(path.join(baseDir, 'del-sim-123'), { LEAF_WORKTREE_BASE_DIR: baseDir }), true);
        assert.equal(shouldRunnerOwnWorktreeGc('runner-1', {}), true);
        assert.equal(shouldRunnerOwnWorktreeGc('runner-2', {}), false);
        assert.equal(shouldRunnerOwnWorktreeGc('runner-2', { LEAF_WORKTREE_GC_LEADER: '1' }), true);
        assert.equal(shouldRunnerOwnWorktreeGc('runner-1', { LEAF_WORKTREE_GC_ENABLED: '0' }), false);
      } finally {
        await host.close();
      }
    } finally {
      await execd.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('closing a read-only or foreign-actorId reviewer pointing at authorWt NEVER deletes authorWt or leaf/<authorId>', async () => {
    const tmp = await makeTempDir('leaf-i3595-runner-ownership-');
    const repoDir = path.join(tmp, 'repo');
    const baseDir = path.join(tmp, 'xwt', 'leaf-vnext');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const authToken = 'i3595-runner-token';

    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(baseDir, { recursive: true });
    await initGitRepo(repoDir);

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    const execd = createTestExecdDaemon({
      socketPath: execdSock,
      authToken,
      sandboxMode: 'local',
      worktreeGc: false,
      env: { ...process.env, LEAF_WORKTREE_BASE_DIR: baseDir },
      log: () => {},
    });
    const boundaryClient = new BoundaryClientImpl(kernelSock);

    try {
      await kernel.start();
      await execd.start();
      await boundaryClient.connect();

      const driver = createWorktreeDriver('git', baseDir);
      const authorWt = await driver.create({
        sourceDir: repoDir,
        id: 'del-sim-author',
        branch: 'leaf/del-sim-author',
      });
      const authorFile = path.join(authorWt.worktreeDir, 'author-draft.ts');
      await fsp.writeFile(authorFile, 'export const intact = true;\n');

      // Unit checks on isActorOwnedManagedWorktree (including symlink alias & invalid actorIds)
      const wtEnv = { LEAF_WORKTREE_BASE_DIR: baseDir, LEAF_WORKSPACE_DIR: repoDir };
      const symlinkAliasDir = path.join(baseDir, 'del-sim-symlink-alias');
      await fsp.symlink(authorWt.worktreeDir, symlinkAliasDir);
      assert.equal(isActorOwnedManagedWorktree('del-sim-author', authorWt.worktreeDir, { env: wtEnv }), true);
      assert.equal(isActorOwnedManagedWorktree('del-sim-reviewer', authorWt.worktreeDir, { env: wtEnv }), false);
      assert.equal(isActorOwnedManagedWorktree('del-sim-symlink-alias', symlinkAliasDir, { env: wtEnv }), false, 'R1-B1: symlink alias matching actorId must be rejected');
      assert.equal(isActorOwnedManagedWorktree('', authorWt.worktreeDir, { env: wtEnv }), false);
      assert.equal(isActorOwnedManagedWorktree('.', path.join(baseDir, '.'), { env: wtEnv }), false, 'R1-NB2: dot actorId rejected');
      assert.equal(isActorOwnedManagedWorktree('..', path.join(baseDir, '..'), { env: wtEnv }), false, 'R1-NB2: dotdot actorId rejected');
      assert.equal(isActorOwnedManagedWorktree('a/b', path.join(baseDir, 'a/b'), { env: wtEnv }), false, 'R1-NB2: slash actorId rejected');
      assert.equal(isActorOwnedManagedWorktree('a\\b', path.join(baseDir, 'a\\b'), { env: wtEnv }), false, 'R1-NB2: backslash actorId rejected');
      assert.equal(isActorOwnedManagedWorktree('a\0b', authorWt.worktreeDir, { env: wtEnv }), false, 'R1-NB2: NUL actorId rejected');
      assert.equal(isActorOwnedManagedWorktree('repo', repoDir, { env: wtEnv }), false);

      // Upsert actors in kernel DB:
      // 1) Read-only reviewer whose workDir points to authorWt (via lifecycle AND via store fallback)
      // 2) Foreign non-read-only borrower whose workDir points to authorWt (via lifecycle AND via store fallback)
      // 3) Read-only actor whose ID happens to match worktree dir basename (defense-in-depth)
      await boundaryClient.upsertActor({
        id: 'del-sim-reviewer-ro',
        kind: 'worker',
        name: 'reviewer-ro',
        status: 'killed',
        workDir: authorWt.worktreeDir,
      });
      await boundaryClient.upsertActor({
        id: 'del-sim-reviewer-ro-fallback',
        kind: 'worker',
        name: 'reviewer-ro-fallback',
        status: 'closed',
        workDir: authorWt.worktreeDir,
      });
      await boundaryClient.upsertActor({
        id: 'del-sim-foreign-borrower',
        kind: 'worker',
        name: 'foreign-borrower',
        status: 'closed',
        workDir: authorWt.worktreeDir,
      });
      await boundaryClient.upsertActor({
        id: 'del-sim-foreign-fallback',
        kind: 'worker',
        name: 'foreign-fallback',
        status: 'killed',
        workDir: authorWt.worktreeDir,
      });

      const host = await createHostTurnExecutor({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        workerId: 'runner-1',
        idleSweepIntervalMs: 0,
        env: {
          ...process.env,
          LEAF_EXECD_SOCK: execdSock,
          LEAF_EXECD_AUTH_TOKEN: authToken,
          LEAF_WORKTREE_BASE_DIR: baseDir,
          LEAF_WORKSPACE_DIR: repoDir,
        },
      });

      try {
        // Case A: read-only reviewer tracked in workerLifecycle with authorWt as worktreeRoot
        host.workerLifecycle.beginTurn('del-sim-reviewer-ro', {
          turnId: 't-ro-1',
          worktreeRoot: authorWt.worktreeDir,
          worktreeBranch: 'leaf/del-sim-author',
        });
        await host.workerLifecycle.onTurnEnd('del-sim-reviewer-ro', { turnId: 't-ro-1' });
        await host.closeWorker('del-sim-reviewer-ro', 'actor_cancelled');

        // Case B: read-only reviewer NOT in workerLifecycle (exercises closeWorker store fallback)
        await host.closeWorker('del-sim-reviewer-ro-fallback', 'actor_closed');

        // Case C: foreign-actorId borrower tracked in workerLifecycle with authorWt as worktreeRoot
        host.workerLifecycle.beginTurn('del-sim-foreign-borrower', {
          turnId: 't-for-1',
          worktreeRoot: authorWt.worktreeDir,
          worktreeBranch: 'leaf/del-sim-author',
        });
        await host.workerLifecycle.onTurnEnd('del-sim-foreign-borrower', { turnId: 't-for-1' });
        await host.closeWorker('del-sim-foreign-borrower', 'actor_closed');

        // Case D: foreign-actorId borrower NOT in workerLifecycle (exercises closeWorker store fallback)
        await host.closeWorker('del-sim-foreign-fallback', 'actor_cancelled');

        // Case F: symlink-alias worker whose workDir/worktreeRoot is a symlink named after actorId -> authorWt
        await boundaryClient.upsertActor({
          id: 'del-sim-symlink-alias',
          kind: 'worker',
          name: 'symlink-alias',
          status: 'killed',
          workDir: symlinkAliasDir,
        });
        host.workerLifecycle.beginTurn('del-sim-symlink-alias', {
          turnId: 't-sym-1',
          worktreeRoot: symlinkAliasDir,
          worktreeBranch: 'leaf/del-sim-author',
        });
        await host.workerLifecycle.onTurnEnd('del-sim-symlink-alias', { turnId: 't-sym-1' });
        await host.closeWorker('del-sim-symlink-alias', 'actor_cancelled');

        // Verify authorWt, its file, and its branch are 100% untouched!
        assert.equal(fs.existsSync(authorWt.worktreeDir), true, 'author worktree must NEVER be deleted by closing read-only/foreign/symlink reviewer');
        assert.equal(await fsp.readFile(authorFile, 'utf8'), 'export const intact = true;\n', 'author draft file must remain intact');
        const branches = await listRefs(repoDir, 'refs/heads/leaf/');
        assert.equal(branches.includes('refs/heads/leaf/del-sim-author'), true, 'author branch leaf/del-sim-author must remain intact');
      } finally {
        await host.close();
      }

      // Case G: closeWorker AFTER host.close() (closed DB + closed host) must fail closed without throwing ERR_INVALID_STATE
      await host.closeWorker('del-sim-author', 'actor_closed');
      await host.closeWorker('del-sim-reviewer-ro-fallback', 'actor_closed');
      assert.equal(fs.existsSync(authorWt.worktreeDir), true, 'R1-B3: closeWorker after host.close() must fail closed and keep worktree');

      // Case H: mid-shutdown race where store.close() ran before host.close() -> both lifecycle callback & fallback fail closed cleanly
      const raceHost = await createHostTurnExecutor({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        workerId: 'runner-1',
        idleSweepIntervalMs: 0,
        env: {
          ...process.env,
          LEAF_EXECD_SOCK: execdSock,
          LEAF_EXECD_AUTH_TOKEN: authToken,
          LEAF_WORKTREE_BASE_DIR: baseDir,
          LEAF_WORKSPACE_DIR: repoDir,
        },
      });
      try {
        raceHost.workerLifecycle.beginTurn('del-sim-author', {
          turnId: 't-race-1',
          worktreeRoot: authorWt.worktreeDir,
          worktreeBranch: 'leaf/del-sim-author',
        });
        await raceHost.workerLifecycle.onTurnEnd('del-sim-author', { turnId: 't-race-1' });
        raceHost.store.close();
        await raceHost.closeWorker('del-sim-author', 'actor_closed');
        await raceHost.closeWorker('del-sim-foreign-fallback', 'actor_closed');
        assert.equal(fs.existsSync(authorWt.worktreeDir), true, 'R1-B3: closed-DB race must fail closed without deleting worktree');
      } finally {
        await raceHost.close().catch(() => {});
      }
    } finally {
      await boundaryClient.close().catch(() => {});
      await execd.close().catch(() => {});
      await kernel.close().catch(() => {});
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('rescope_preserve_session & post-merge worktree ENOENT recovery', () => {
  it('rescopes sandboxMode read_only -> workspace_write & worktreeRoot via rescope_preserve_session: recycles OS process while preserving entry.sessionId', async () => {
    const now = 1_000_000;
    const mgr = new PersistentWorkerLifecycleManager({ now: () => now });
    const mockRo = makeRescopeMockHandle({
      sessionId: 'sess-warm-rescope',
      worktreeRoot: '/repo/base',
      sandboxMode: 'read_only',
      permissionMode: 'auto',
    });

    // Turn 1 in sandboxMode=read_only
    mgr.beginTurn('w-rescope', {
      turnId: 't-1',
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'rt-1',
      model: 'claude-sonnet-4-6',
      worktreeRoot: '/repo/base',
      sandboxMode: 'read_only',
      permissionMode: 'auto',
      compactBoundary: 'genesis',
      compactSeq: 0,
    });
    await mgr.onTurnEnd('w-rescope', { sessionHandle: mockRo.handle, sessionId: 'sess-warm-rescope', nowMs: now + 100 });

    // Evaluate handle compatibility directly: only write-scope fields change -> rescope_preserve_session
    const compat = evaluateHandleCompatibility(
      mockRo.handle,
      'sess-warm-rescope',
      {
        turnId: 't-2',
        driverId: 'claude',
        continuationKey: 'claude',
        runtimeId: 'rt-1',
        model: 'claude-sonnet-4-6',
        worktreeRoot: '/xwt/w-rescope',
        sandboxMode: 'workspace_write',
        permissionMode: 'full_access',
        compactBoundary: 'genesis',
        compactSeq: 0,
      },
      now + 200,
      30_000,
    );
    assert.equal(compat, 'rescope_preserve_session');

    // isEntryCompatibleForSession must allow worktreeRoot transitions without wiping sessionId
    const entryCompatible = isEntryCompatibleForSession(
      {
        actorId: 'w-rescope', turnSeq: 0,
        state: 'idle_warm',
        activeTurn: false,
        activeTurnId: null,
        spontaneousTurnActive: false,
        sessionId: 'sess-warm-rescope',
        worktreeRoot: '/repo/base',
        worktreeBranch: null,
        compactBoundary: 'genesis',
        compactSeq: 0,
        driverId: 'claude',
        continuationKey: 'claude',
        runtimeId: 'rt-1',
        model: 'claude-sonnet-4-6',
        sessionHandle: null,
        unsubscribeHandle: null,
        pendingClosePromise: null,
        lastObservedSeq: 0,
        backgroundTasks: new Map(),
        lastDescendantPids: [],
        lastTurnStartedAt: now,
        lastTurnEndedAt: now + 100,
        idleSinceAt: now + 100,
        hibernatedAt: null,
        closedAt: null,
        closeReason: null,
        updatedAt: now + 100,
      } satisfies MutableWorkerEntry,
      {
        turnId: 't-2',
        driverId: 'claude',
        continuationKey: 'claude',
        runtimeId: 'rt-1',
        model: 'claude-sonnet-4-6',
        worktreeRoot: '/xwt/w-rescope',
        compactBoundary: 'genesis',
        compactSeq: 0,
      },
    );
    assert.equal(entryCompatible, true);

    // beginTurn for Turn 2 in --worktree recycles old sandboxed child process AND preserves sessionId!
    const b2 = mgr.beginTurn('w-rescope', {
      turnId: 't-2',
      driverId: 'claude',
      continuationKey: 'claude',
      runtimeId: 'rt-1',
      model: 'claude-sonnet-4-6',
      worktreeRoot: '/xwt/w-rescope',
      worktreeBranch: 'leaf/w-rescope',
      sandboxMode: 'workspace_write',
      permissionMode: 'full_access',
      compactBoundary: 'genesis',
      compactSeq: 0,
      nowMs: now + 200,
    });
    assert.equal(b2.reusedWarmSession, false);
    assert.equal(b2.sessionHandle, null);
    assert.equal(b2.recycledReason, 'rescope_preserve_session');
    assert.equal(b2.resumeSessionId, 'sess-warm-rescope');
    assert.equal(b2.worktreeRoot, '/xwt/w-rescope');
    assert.equal(mockRo.closeCalls, 1, 'Old OS child process must be recycled cleanly');
    assert.equal(mgr.get('w-rescope')?.sessionId, 'sess-warm-rescope');
  });

  it('incompatible changes (model, driverId, compactBoundary, compactSeq) still clear entry.sessionId', async () => {
    const cases: Array<{ name: string; override: Record<string, unknown>; expectedReason: string }> = [
      { name: 'model changed', override: { model: 'claude-opus-4-6' }, expectedReason: 'incompatible' },
      { name: 'driverId changed', override: { driverId: 'codex', continuationKey: 'codex' }, expectedReason: 'incompatible' },
      { name: 'compactBoundary changed', override: { compactBoundary: 'note-999' }, expectedReason: 'fresh_session' },
      { name: 'compactSeq changed', override: { compactSeq: 1 }, expectedReason: 'fresh_session' },
      { name: 'model + sandboxMode both changed', override: { model: 'claude-opus-4-6', sandboxMode: 'workspace_write' }, expectedReason: 'incompatible' },
    ];

    for (const tc of cases) {
      const mgr = new PersistentWorkerLifecycleManager();
      const mock = makeRescopeMockHandle({
        sessionId: 'sess-must-clear',
        worktreeRoot: '/repo/base',
        driverId: 'claude',
        continuationKey: 'claude',
        runtimeId: 'rt-1',
        model: 'claude-sonnet-4-6',
        sandboxMode: 'read_only',
        compactBoundary: 'genesis',
        compactSeq: 0,
      });
      mgr.beginTurn('w-incompat', {
        turnId: 't-1',
        driverId: 'claude',
        continuationKey: 'claude',
        runtimeId: 'rt-1',
        model: 'claude-sonnet-4-6',
        worktreeRoot: '/repo/base',
        sandboxMode: 'read_only',
        compactBoundary: 'genesis',
        compactSeq: 0,
      });
      await mgr.onTurnEnd('w-incompat', { sessionHandle: mock.handle, sessionId: 'sess-must-clear' });

      const b2 = mgr.beginTurn('w-incompat', {
        turnId: 't-2',
        driverId: 'claude',
        continuationKey: 'claude',
        runtimeId: 'rt-1',
        model: 'claude-sonnet-4-6',
        worktreeRoot: '/repo/base',
        sandboxMode: 'read_only',
        compactBoundary: 'genesis',
        compactSeq: 0,
        resumeSessionId: 'sess-must-clear',
        ...tc.override,
      });
      assert.equal(b2.recycledReason, tc.expectedReason, tc.name);
      assert.equal(b2.resumeSessionId, null, `${tc.name}: resumeSessionId must be cleared`);
      assert.equal(mgr.get('w-incompat')?.sessionId, null, `${tc.name}: entry.sessionId must be cleared`);
      assert.equal(mock.closeCalls, 1, `${tc.name}: old handle must be closed`);
    }
  });

  it('Integration: executeNativeMode recycles child process with --resume on sandboxMode/cwd rescope', async () => {
    const tmpDir = makeTmpDir('leaf-i3650-rescope-native-');
    const baseDir = path.join(tmpDir, 'base');
    const wtDir = path.join(tmpDir, 'wt-1');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    try {
      const mgr = new PersistentWorkerLifecycleManager();
      const stub = createPersistentStubDriver({
        supportsPersistentSession: true,
        id: 'claude-persistent',
        continuationKey: 'claude',
        onPrompt: ({ turnIndex, emit }) => {
          if (turnIndex === 1) {
            emit({
              kind: 'frame', sessionId: 's-1', agentPath: [], seq: 1, receivedAt: Date.now(),
              frameType: 'claude/init', native: {},
              events: [{ type: 'session_opened', externalSessionId: 'sess-rescope-e2e', resumed: false }],
            });
          }
          emit({
            kind: 'frame', sessionId: 's-1', agentPath: [], seq: 2, receivedAt: Date.now(),
            frameType: 'claude/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: `turn-${turnIndex}-done` }],
          });
        },
      });
      const registry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'claude-persistent',
        drivers: [{ driver: stub.driver, aliases: ['claude'] }],
      });

      const runTurn = async (turnId: string, cwd: string, sandboxMode: 'read_only' | 'full_access', resumeSid?: string | null) => {
        const stepCollector = createTurnStepCollector();
        const toolKeys = createActiveToolKeyTracker();
        const toolNameByCallId = new Map<string, string>();
        const watchdog = createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {});
        const stepInterrupt = createStepBoundaryInterruptController(50, () => {});
        return executeNativeMode({
          params: {
            actor: {
              id: 'w-e2e-rescope',
              kind: 'worker',
              name: 'w-e2e-rescope',
              parentId: 'root',
              projectId: null,
              model: 'claude/claude-sonnet-4-6',
              status: 'active',
              workDir: cwd,
              budgetCents: -1,
              spentCents: 0,
              updatedAt: Date.now(),
            },
            peekedInbox: [],
            store: { dbPath: path.join(tmpDir, 'state.db'), getActor: () => null, listMessages: () => [], inbox: { sentSince: () => [] }, stats: () => ({ queries: 0, reads: 0 }) } as never,
            client: { socketPath: path.join(tmpDir, 'kernel.sock'), sent: new Map() } as never,
            tracesDir: tmpDir,
            sessionId: 'leaf-s-1',
            turnId,
            reserveCents: 0,
            committedSeq: 0,
            sealedCalls: 0,
            readTraceBodies: {},
            turnAbort: new AbortController(),
            getInterrupted: () => ({ interrupted: false }),
            live: { emit() {}, emitDelta() {}, getIssueId: () => null, setIssueId() {} } as never,
            harnessRegistry: registry,
            harnessDriverId: 'claude-persistent',
          },
          rawCli: 'claude',
          engine: 'pool:claude',
          driverId: 'claude-persistent',
          sandboxMode,
          cwd,
          env: { PATH: process.env.PATH, HOME: tmpDir, LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'tmps') },
          localRuntime: null,
          resolvedModelRaw: 'claude/claude-sonnet-4-6',
          resumeSessionId: resumeSid,
          prompt: `prompt-${turnId}`,
          buildFreshNativePrompt: () => `prompt-${turnId}`,
          timeoutMs: 10_000,
          watchdog,
          stepInterrupt,
          toolKeys,
          stepCollector,
          toolNameByCallId,
          watchdogTimedOutReason: () => null,
          workerLifecycle: mgr,
        });
      };

      // Turn 1: sandboxMode=read_only in baseDir
      const r1 = await runTurn('t-1', baseDir, 'read_only', null);
      assert.equal(r1.capturedSessionId, 'sess-rescope-e2e');
      assert.equal(stub.openCount, 1);
      assert.equal(stub.disposeCount, 0);
      assert.equal(stub.openCalls[0]?.cwd, baseDir);
      assert.equal(stub.openCalls[0]?.sandboxMode, 'read_only');

      // Turn 2: rescope to writable wtDir -> disposes old process, opens new writable process WITH --resume!
      const r2 = await runTurn('t-2', wtDir, 'full_access', undefined);
      assert.equal(r2.primaryText, 'turn-2-done');
      assert.equal(stub.disposeCount, 1, 'Read-only child process must be recycled on rescope');
      assert.equal(stub.openCount, 2, 'New writable child process must be spawned under wtDir');
      assert.equal(stub.openCalls[1]?.cwd, wtDir);
      assert.equal(stub.openCalls[1]?.sandboxMode, 'full_access');
      assert.equal(stub.openCalls[1]?.sessionId, 'sess-rescope-e2e', 'Warm sessionId MUST be preserved across rescope');

      await mgr.closeWorker('w-e2e-rescope', { reason: 'actor_closed' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('missing or unreadable worktree fails closed without falling back to baseRepo or patching workspace_json', async () => {
    const dir = makeTmpDir('leaf-fallback-');
    const repo = path.join(dir, 'repo');
    const missing = path.join(dir, 'gone');
    const notDirFile = path.join(dir, 'not-a-dir.txt');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(repo);
    fs.mkdirSync(tracesDir);
    fs.writeFileSync(notDirFile, 'plain file', 'utf8');
    const db = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    const kernel = new KernelServer(db, { socketPath, tracesDir, dataDir: dir, env: {} });
    const client = new BoundaryClientImpl(socketPath);
    try {
      await kernel.start();
      await client.connect();
      const wsBinding = {
        kind: 'worktree' as const,
        id: 'wt',
        root: missing,
        repo,
        branch: 'leaf/local',
        writeScope: ['packages/runner/**'],
      };
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, workspace_json, updated_at)
        VALUES ('local', 'worker', 'Local', 'idle', 'delegate:claude', ?, ?, ?)`).run(
        missing,
        JSON.stringify(wsBinding),
        Date.now(),
      );
      assert.ok((await client.acquireTurn('local', 'follow-up')).ok);
      const actor = store.actors.get('local')!;
      const resolved = resolveDelegateWorktreePaths(actor, [], store);
      assert.equal(resolved.worktreeRoot, path.resolve(missing), 'must NEVER silently fall back to baseRepo');
      assert.equal(resolved.delegateCwd, path.resolve(missing));
      assert.deepEqual(resolved.writeScope, ['packages/runner/**']);
      assert.equal(resolved.reboundFromMissingWorktree, undefined);

      let launched = false;
      const result = await runDelegateTurn({
        actor, store, client, tracesDir, sessionId: 'local', turnId: 'follow-up',
        peekedInbox: [], committedSeq: 0, reserveCents: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: { runDelegate: async () => {
          launched = true;
          return { exitCode: 0, text: 'unexpected launch' };
        } },
      });
      assert.equal(result.status, 'failed', result.reason);
      assert.match(result.reason ?? '', /^worktree_missing:/);
      assert.equal(client.sent.get('actor.patch'), undefined, 'must NEVER send actor.patch overwriting workspace_json');
      assert.equal(launched, false);
      assert.equal(store.actors.get('local')?.workDir, missing);
      assert.deepEqual(store.actors.get('local')?.workspace, wsBinding);
      await client.releaseTurn('local', 'follow-up');

      // Also verify statSync failure / non-directory path fails closed identically
      const badFileWs = { ...wsBinding, id: 'wt-file', root: notDirFile };
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, workspace_json, updated_at)
        VALUES ('local-file', 'worker', 'LocalFile', 'idle', 'delegate:claude', ?, ?, ?)`).run(
        notDirFile,
        JSON.stringify(badFileWs),
        Date.now(),
      );
      assert.ok((await client.acquireTurn('local-file', 'follow-up-file')).ok);
      const fileRes = await runDelegateTurn({
        actor: store.actors.get('local-file')!, store, client, tracesDir, sessionId: 'local-file', turnId: 'follow-up-file',
        peekedInbox: [], committedSeq: 0, reserveCents: 0, sealedCalls: 0, readTraceBodies: {},
        turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
        delegateExecutor: { runDelegate: async () => {
          launched = true;
          return { exitCode: 0, text: 'unexpected launch' };
        } },
      });
      assert.equal(fileRes.status, 'failed');
      assert.match(fileRes.reason ?? '', /worktree_missing:.*not_directory/);
      assert.equal(client.sent.get('actor.patch'), undefined);
      assert.equal(launched, false);
      assert.deepEqual(store.actors.get('local-file')?.workspace, badFileWs);
      await client.releaseTurn('local-file', 'follow-up-file');

      // If non-root on POSIX, also verify EACCES statSync error fails closed without falling back
      if (process.platform !== 'win32' && typeof process.geteuid === 'function' && process.geteuid() !== 0) {
        const lockedParent = path.join(dir, 'locked-parent');
        const unreadableWt = path.join(lockedParent, 'wt-eacces');
        fs.mkdirSync(unreadableWt, { recursive: true });
        fs.chmodSync(lockedParent, 0o000);
        try {
          const eaccesWs = { ...wsBinding, id: 'wt-eacces', root: unreadableWt };
          db.raw.prepare(`INSERT INTO actors (id, kind, name, status, model, work_dir, workspace_json, updated_at)
            VALUES ('local-eacces', 'worker', 'LocalEacces', 'idle', 'delegate:claude', ?, ?, ?)`).run(
            unreadableWt,
            JSON.stringify(eaccesWs),
            Date.now(),
          );
          assert.ok((await client.acquireTurn('local-eacces', 'follow-up-eacces')).ok);
          const eaccesResolved = resolveDelegateWorktreePaths(store.actors.get('local-eacces')!, [], store);
          assert.equal(eaccesResolved.worktreeRoot, path.resolve(unreadableWt));
          const eaccesRes = await runDelegateTurn({
            actor: store.actors.get('local-eacces')!, store, client, tracesDir, sessionId: 'local-eacces', turnId: 'follow-up-eacces',
            peekedInbox: [], committedSeq: 0, reserveCents: 0, sealedCalls: 0, readTraceBodies: {},
            turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
            delegateExecutor: { runDelegate: async () => {
              launched = true;
              return { exitCode: 0, text: 'unexpected launch' };
            } },
          });
          assert.equal(eaccesRes.status, 'failed');
          assert.match(eaccesRes.reason ?? '', /worktree_missing:.*stat_error:EACCES/);
          assert.equal(client.sent.get('actor.patch'), undefined);
          assert.equal(launched, false);
          await client.releaseTurn('local-eacces', 'follow-up-eacces');
        } finally {
          fs.chmodSync(lockedParent, 0o755);
        }
      }
    } finally {
      await client.close();
      await kernel.close();
      store.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('legacy & native deleted worktrees fail closed instead of falling back to baseRepo, while explicit WorkerLifecycleManager fallbackWorkDir remains unit-supported', async () => {
    const tmpDir = makeTmpDir('leaf-i5201-no-base-fallback-');
    const baseRepo = path.join(tmpDir, 'base-repo');
    const deletedWt = path.join(tmpDir, 'xwt-worker-merged');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(baseRepo, { recursive: true });
    fs.mkdirSync(deletedWt, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });

    const dbPath = path.join(tmpDir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const now = Date.now();
      // 1. WorkerLifecycleManager.beginTurn directly supports explicit caller-supplied fallbackWorkDir when verifyWorktreeExists=true
      const mgr = new PersistentWorkerLifecycleManager();
      const mockWtHandle = makeRescopeMockHandle({
        sessionId: 'sess-post-merge-1',
        worktreeRoot: deletedWt,
        sandboxMode: 'full_access',
        permissionMode: 'full_access',
      });
      mgr.beginTurn('w-merged', {
        turnId: 't-1',
        driverId: 'claude',
        continuationKey: 'claude',
        runtimeId: 'rt-1',
        worktreeRoot: deletedWt,
        worktreeBranch: 'leaf/w-merged',
        sandboxMode: 'full_access',
        permissionMode: 'full_access',
      });
      await mgr.onTurnEnd('w-merged', { sessionHandle: mockWtHandle.handle, sessionId: 'sess-post-merge-1' });

      fs.rmSync(deletedWt, { recursive: true, force: true });
      assert.equal(fs.existsSync(deletedWt), false);

      const recoveredTurn = mgr.beginTurn('w-merged', {
        turnId: 't-2',
        driverId: 'claude',
        continuationKey: 'claude',
        runtimeId: 'rt-1',
        worktreeRoot: deletedWt,
        fallbackWorkDir: baseRepo,
        verifyWorktreeExists: true,
      });
      assert.equal(recoveredTurn.reusedWarmSession, false);
      assert.equal(recoveredTurn.recycledReason, 'rescope_preserve_session');
      assert.equal(recoveredTurn.worktreeRebound, true);
      assert.equal(recoveredTurn.worktreeRoot, path.resolve(baseRepo));
      assert.equal(recoveredTurn.resumeSessionId, 'sess-post-merge-1');
      assert.equal(mockWtHandle.closeCalls, 1);

      // 2. Legacy resolveDelegateWorktreePaths (without workspace_json) NEVER silently falls back to baseRepo
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, read_only, updated_at) VALUES (?, 'root', 'root', NULL, 'idle', NULL, ?, 0, ?)`)
        .run('root', baseRepo, now);
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, read_only, updated_at) VALUES (?, 'worker', 'w-del-merged', 'root', 'idle', 'delegate:claude', ?, 0, ?)`)
        .run('w-del-merged', deletedWt, now);
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, 'root', 'delegate', ?, 'now', ?, ?, ?)`)
        .run(
          'w-del-merged',
          JSON.stringify({
            goal: 'initial task',
            worktree: { actorId: 'w-del-merged', branch: 'leaf/w-del-merged', worktreePath: deletedWt, baseRepo, writeScope: ['.'] },
          }),
          now,
          now,
          now,
        );

      const followUpInbox = [
        {
          seq: 2,
          targetActorId: 'w-del-merged',
          senderId: 'root',
          kind: 'message',
          refId: null,
          payload: { text: 'follow-up verification question' },
          readUrgency: 'now',
          deliverAt: now + 1000,
          dedupKey: null,
          drainedAt: null,
          createdAt: now + 1000,
        },
      ];
      const wtFollowUp = resolveDelegateWorktreePaths(
        {
          id: 'w-del-merged',
          kind: 'worker',
          name: 'w-del-merged',
          parentId: 'root',
          projectId: null,
          status: 'idle',
          model: 'delegate:claude',
          workDir: deletedWt,
          budgetCents: -1,
          spentCents: 0,
          updatedAt: now,
        },
        followUpInbox,
        store,
      );
      assert.equal(wtFollowUp.worktreeRoot, path.resolve(deletedWt), 'must retain deletedWt so runner fails closed');
      assert.equal(wtFollowUp.delegateCwd, path.resolve(deletedWt));
      assert.deepEqual(wtFollowUp.writeScope, ['.']);
      assert.equal(wtFollowUp.reboundFromMissingWorktree, undefined);

      // 3. End-to-end runHarnessTurn('native', ...) fails closed with worktree_missing and sends 0 actor.patch calls
      const stub = createPersistentStubDriver({
        id: 'claude',
        continuationKey: 'claude',
        onPrompt: ({ emit }) => {
          emit({
            kind: 'frame', sessionId: 's-nat', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'claude/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'unexpected-native-ok' }],
          });
        },
      });
      const registry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'claude',
        drivers: [{ driver: stub.driver, aliases: ['claude'] }],
      });
      const patchedActorCalls: Array<{ actorId: string; patch: Record<string, unknown> }> = [];
      const stubClient = {
        socketPath: path.join(tmpDir, 'kernel.sock'),
        sent: new Map<string, number>(),
        async reserveBudget() { return { ok: true }; },
        async releaseBudget() { return { ok: true }; },
        async commitBoundary() { return { ok: true, seq: 1 }; },
        async request(req: Record<string, unknown>) {
          if (req.op === 'actor.patch') {
            patchedActorCalls.push({
              actorId: String(req.actorId),
              patch: (req.patch ?? {}) as Record<string, unknown>,
            });
          }
          return {};
        },
      };

      const natTurn = await runHarnessTurn('native', {
        actor: {
          id: 'w-del-merged',
          kind: 'worker',
          name: 'w-del-merged',
          parentId: 'root',
          projectId: null,
          status: 'idle',
          model: 'claude/claude-sonnet-4-6',
          workDir: deletedWt,
          budgetCents: -1,
          spentCents: 0,
          updatedAt: now,
        },
        peekedInbox: followUpInbox,
        store,
        client: stubClient as never,
        tracesDir,
        sessionId: 'leaf-sess-nat',
        turnId: 't-nat-2',
        committedSeq: 0,
        reserveCents: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: { emit() {}, emitDelta() {}, flush() {}, getIssueId: () => null, setIssueId() {} } as never,
        harnessRegistry: registry,
        harnessDriverId: 'claude',
        env: { PATH: process.env.PATH, HOME: tmpDir, LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1', LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'tmps') },
      });
      assert.equal(natTurn.status, 'failed');
      assert.match(natTurn.reason ?? '', /^worktree_missing:/);
      assert.equal(stub.openCount, 0, 'native driver must NOT launch in baseRepo when worktree is missing');
      assert.equal(patchedActorCalls.length, 0, 'must NOT call actor.patch');

      // 4. executeDelegateMode without resolveMissingWorktree also fails closed instead of falling back to wtInfo.baseRepo
      const delMgr = new PersistentWorkerLifecycleManager();
      const delStub = createPersistentStubDriver({
        id: 'claude',
        continuationKey: 'claude',
        onPrompt: ({ emit }) => {
          emit({
            kind: 'frame', sessionId: 's-del', agentPath: [], seq: 1, receivedAt: Date.now(),
            frameType: 'claude/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: 'unexpected-delegate-ok' }],
          });
        },
      });
      const delRegistry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'claude',
        drivers: [{ driver: delStub.driver, aliases: ['claude'] }],
      });
      const delOutcome = await executeDelegateMode({
        params: {
          actor: {
            id: 'w-del-exec',
            kind: 'worker',
            name: 'w-del-exec',
            parentId: 'root',
            projectId: null,
            status: 'idle',
            model: 'delegate:claude',
            workDir: deletedWt,
            budgetCents: -1,
            spentCents: 0,
            updatedAt: now,
          },
          peekedInbox: [],
          store,
          client: stubClient as never,
          tracesDir,
          sessionId: 'leaf-del-s',
          turnId: 'td-2',
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: { emit() {}, emitDelta() {}, getIssueId: () => null, setIssueId() {} } as never,
          harnessRegistry: delRegistry,
        },
        rawCli: 'claude',
        engine: 'delegate:claude',
        delegateModel: 'claude-sonnet-4-6',
        compactBoundary: 'genesis',
        compactSeq: 0,
        wtInfo: { worktreeRoot: deletedWt, delegateCwd: deletedWt, baseRepo },
        env: { PATH: process.env.PATH, HOME: tmpDir, LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'tmps') },
        localRuntime: null,
        delegateExec: null,
        resumeSessionId: undefined,
        prompt: 'follow-up after merge',
        timeoutMs: 10_000,
        watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
        stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
        workerLifecycle: delMgr,
      });
      assert.equal(delOutcome.exitCode, 1);
      assert.match(delOutcome.diagText, /^worktree_missing:/);
      assert.equal(delStub.openCount, 0, 'executeDelegateMode must NOT fall back to baseRepo');
      await delMgr.closeWorker('w-del-exec', { reason: 'actor_closed' });
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B3 + B4: explicit re-materialized worktree updates LEAF_WORKTREE_ROOT while baseRepo/symlink containment is blocked from silent fallback', async () => {
    const tmpDir = makeTmpDir('leaf-i3650-b3b4-');
    const baseRepo = path.join(tmpDir, 'base-repo');
    const subDir = path.join(baseRepo, 'packages', 'sub');
    const symlinkToBase = path.join(tmpDir, 'link-to-base');
    const symlinkToSub = path.join(tmpDir, 'link-to-sub');
    const distinctWt = path.join(tmpDir, 'fresh-xwt-2');
    const deletedWt = path.join(tmpDir, 'deleted-xwt-1');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(distinctWt, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.symlinkSync(baseRepo, symlinkToBase);
    fs.symlinkSync(subDir, symlinkToSub);

    const dbPath = path.join(tmpDir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      const now = Date.now();
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, read_only, updated_at) VALUES ('root', 'root', 'root', NULL, 'idle', NULL, ?, 0, ?)`)
        .run(baseRepo, now);
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, read_only, updated_at) VALUES ('w-b4', 'worker', 'w-b4', 'root', 'idle', 'delegate:claude', ?, 0, ?)`)
        .run(deletedWt, now);
      kdb.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('w-b4', 'root', 'delegate', ?, 'now', ?, ?, ?)`)
        .run(
          JSON.stringify({
            goal: 'initial task',
            worktree: { actorId: 'w-b4', branch: 'leaf/w-b4', worktreePath: deletedWt, baseRepo, writeScope: ['.'] },
          }),
          now,
          now,
          now,
        );

      const followUpInbox = [
        {
          seq: 2,
          targetActorId: 'w-b4',
          senderId: 'root',
          kind: 'message',
          refId: null,
          payload: { text: 'follow-up' },
          readUrgency: 'now' as const,
          deliverAt: now + 1000,
          dedupKey: null,
          drainedAt: null,
          createdAt: now + 1000,
        },
      ];

      // Candidates pointing to or inside baseRepo (including symlinks) are NEVER accepted as silent fallback for a missing worktree
      for (const candidate of [baseRepo, symlinkToBase, subDir, symlinkToSub]) {
        const resolved = resolveDelegateWorktreePaths(
          {
            id: 'w-b4', kind: 'worker', name: 'w-b4', parentId: 'root', projectId: null,
            status: 'idle', model: 'delegate:claude', workDir: candidate,
            budgetCents: -1, spentCents: 0, updatedAt: now,
          },
          followUpInbox,
          store,
        );
        assert.equal(resolved.worktreeRoot, path.resolve(deletedWt), 'must refuse baseRepo/symlink fallback');
        assert.equal(resolved.reboundFromMissingWorktree, undefined);
      }

      // B4b: Distinct newly provisioned worktree outside baseRepo (e.g. explicit worktreePath override) is honored cleanly without actor.patch
      const distinctResolved = resolveDelegateWorktreePaths(
        {
          id: 'w-b4', kind: 'worker', name: 'w-b4', parentId: 'root', projectId: null,
          status: 'idle', model: 'delegate:claude', workDir: distinctWt,
          budgetCents: -1, spentCents: 0, updatedAt: now,
        },
        followUpInbox,
        store,
      );
      assert.equal(distinctResolved.reboundFromMissingWorktree, undefined);
      assert.deepEqual(distinctResolved.writeScope, ['.']);
      assert.equal(distinctResolved.worktreeRoot, fs.realpathSync(distinctWt));

      // B4c: PersistentWorkerLifecycleManager.beginTurn canonicalizes explicit resolveMissingWorktree paths
      for (const containedPath of [symlinkToBase, subDir, symlinkToSub]) {
        const mgr = new PersistentWorkerLifecycleManager({
          resolveMissingWorktree: () => ({ worktreeRoot: containedPath }),
        });
        const turn = mgr.beginTurn('w-b4-mgr', {
          turnId: 't-1',
          worktreeRoot: deletedWt,
          verifyWorktreeExists: true,
        });
        assert.equal(turn.worktreeRebound, true);
        assert.equal(turn.worktreeRoot, fs.realpathSync(containedPath));
      }

      // B4d & B3: executeDelegateMode with explicit resolveMissingWorktree re-materializing distinctWt updates LEAF_WORKTREE_ROOT to distinctWt (never deletedWt or baseRepo)
      const delMgr = new PersistentWorkerLifecycleManager({
        resolveMissingWorktree: () => ({ worktreeRoot: distinctWt, worktreeBranch: 'leaf/fresh-2' }),
      });
      let seenReq: { cwd?: string; worktreeRoot?: string; runtimeEnv?: Record<string, string> } | null = null;
      const readCaptured = () => seenReq;
      const stubClient = {
        socketPath: path.join(tmpDir, 'kernel.sock'),
        sent: new Map<string, number>(),
      };
      await executeDelegateMode({
        params: {
          actor: {
            id: 'w-b3-exec', kind: 'worker', name: 'w-b3-exec', parentId: 'root', projectId: null,
            status: 'idle', model: 'delegate:claude', workDir: deletedWt,
            budgetCents: -1, spentCents: 0, updatedAt: now,
          },
          peekedInbox: [],
          store,
          client: stubClient as never,
          tracesDir,
          sessionId: 'leaf-b3',
          turnId: 't-b3',
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: { emit() {}, emitDelta() {}, getIssueId: () => null, setIssueId() {} } as never,
        },
        rawCli: 'claude',
        engine: 'delegate:claude',
        wtInfo: { worktreeRoot: deletedWt, delegateCwd: deletedWt, baseRepo },
        env: { PATH: process.env.PATH, HOME: tmpDir, LEAF_WORKER_TMP_ROOT: path.join(tmpDir, 'tmps') },
        localRuntime: null,
        delegateExec: {
          async runDelegate(req) {
            seenReq = {
              cwd: req.cwd,
              worktreeRoot: req.worktreeRoot,
              runtimeEnv: req.runtimeEnv,
            };
            return { exitCode: 0, text: 'ok', stderr: '', events: [], durationMs: 1 };
          },
        },
        resumeSessionId: null,
        prompt: 'check runtimeEnv',
        timeoutMs: 10_000,
        watchdog: createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {}),
        stepInterrupt: createStepBoundaryInterruptController(50, () => {}),
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
        workerLifecycle: delMgr,
      });
      const canonDistinct = fs.realpathSync(distinctWt);
      assert.equal(readCaptured()?.cwd, canonDistinct);
      assert.equal(readCaptured()?.worktreeRoot, canonDistinct);
      assert.equal(readCaptured()?.runtimeEnv?.LEAF_WORKTREE_ROOT, canonDistinct);
      await delMgr.closeWorker('w-b3-exec', { reason: 'actor_closed' });
    } finally {
      store.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runWithGcCoordinatorLock retries transient EPERM during peer stamp atomic rename and honors peer cooldown', async (t) => {
    const tmpDir = makeTmpDir('leaf-gc-stamp-retry-');
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const lockPath = path.join(tmpDir, 'worktree-gc.lock');
    const stampPath = `${lockPath}.last.json`;

    const realRenameSync = fs.renameSync;
    let stampRenameAttempts = 0;
    t.mock.method(fs, 'renameSync', (oldPath: fs.PathLike, newPath: fs.PathLike) => {
      if (String(newPath) === stampPath) {
        stampRenameAttempts += 1;
        if (stampRenameAttempts <= 2) {
          const err = new Error('transient Windows delete-pending/AV lock') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
      }
      return realRenameSync.call(fs, oldPath, newPath);
    });

    const first = await runWithGcCoordinatorLock({
      lockPath,
      ownerId: 'runner-primary',
      fn: async () => 'pass-ok',
    });
    assert.deepEqual(first, { acquired: true, skippedByPeerCooldown: false, value: 'pass-ok' });
    assert.equal(stampRenameAttempts, 3, 'writeGcCoordinatorStamp must retry transient EPERM via renameWithRetrySync');
    assert.equal(fs.existsSync(stampPath), true, 'peer completion stamp must be persisted after transient EPERM');
    const leftovers = fs.readdirSync(tmpDir).filter((name) => name.includes('.tmp.'));
    assert.deepEqual(leftovers, [], 'no temporary stamp file should leak after rename retry succeeds');

    const parsedStamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { ownerId: string; pid: number; completedAt: number };
    assert.equal(parsedStamp.ownerId, 'runner-primary');
    assert.equal(parsedStamp.pid, process.pid);

    let peerRan = false;
    const second = await runWithGcCoordinatorLock({
      lockPath,
      ownerId: 'node-peer',
      respectPeerCooldown: true,
      peerCooldownMs: 60_000,
      fn: async () => {
        peerRan = true;
        return 'should-skip';
      },
    });
    assert.deepEqual(second, { acquired: true, skippedByPeerCooldown: true, peerOwnerId: 'runner-primary' });
    assert.equal(peerRan, false);
  });
});
