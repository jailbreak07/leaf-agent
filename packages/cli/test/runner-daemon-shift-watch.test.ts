import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { startRunnerLoop } from '../src/runner-daemon.ts';

describe('runner-daemon fs.watch fallback to LEAF_RUNTIME_SHIFT_SCHEDULE_FILE', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('installs fs.watch on env.LEAF_RUNTIME_SHIFT_SCHEDULE_FILE outside LEAF_DATA_DIR and wakes idle runner immediately on edit', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5196-watch-data-'));
    const externalConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5196-watch-sched-'));
    const dbPath = path.join(dataDir, 'state.db');
    const tracesDir = path.join(dataDir, 'traces');
    const sockPath = path.join(dataDir, 'kernel.sock');
    const schedulePath = path.join(externalConfigDir, 'shift-schedule.json');
    const rtAHome = path.join(dataDir, 'home-a');
    const rtBHome = path.join(dataDir, 'home-b');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(rtAHome, { recursive: true });
    fs.mkdirSync(rtBHome, { recursive: true });

    const initialSchedule = {
      version: 1,
      timezone: 'UTC',
      maxJitterMinutes: 0,
      hostMaxConcurrency: 10,
      shifts: [
        { runtimeId: 'acct-a', activeStart: '00:00', drainStart: '12:00', shiftEnd: '13:00', maxConcurrency: 4 },
        { runtimeId: 'acct-b', activeStart: '12:00', drainStart: '23:00', shiftEnd: '23:59', maxConcurrency: 4 },
      ],
    };
    fs.writeFileSync(schedulePath, JSON.stringify(initialSchedule, null, 2), 'utf8');

    // PolicyStore specifies selector='schedule-window' WITHOUT scheduleConfigPath, relying purely on LEAF_RUNTIME_SHIFT_SCHEDULE_FILE
    const policyStore = new PolicyStore({ dataDir });
    policyStore.update({ runtimePolicy: { selector: 'schedule-window' } }, { actorId: 'root' });

    const runtimesJson = JSON.stringify([
      { id: 'acct-a', seedHomeDir: rtAHome, upstreamProxyUrl: 'http://127.0.0.1:18901', enabled: true, maxConcurrency: 4, weight: 1 },
      { id: 'acct-b', seedHomeDir: rtBHome, upstreamProxyUrl: 'http://127.0.0.1:18902', enabled: true, maxConcurrency: 4, weight: 1 },
    ]);
    const env: NodeJS.ProcessEnv = {
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: dbPath,
      LEAF_RUNTIME_SHIFT_SCHEDULE_FILE: schedulePath,
      LEAF_DELEGATE_AGY_ACCOUNTS_JSON: runtimesJson,
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, env, logStream: { write: () => {} } });
    await server.start();
    cleanups.push(async () => {
      await server.close();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(externalConfigDir, { recursive: true, force: true });
    });

    const events: Array<Record<string, unknown>> = [];
    // Use a huge pollMs (10_000ms) so idle timer polling CANNOT mask a missing fs.watch!
    const runner = await startRunnerLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      runnerId: 'runner-i5196-env-watch',
      pollMs: 10_000,
      autoDispatch: false,
      env,
      emitLogs: false,
      onEvent: (ev) => events.push(ev),
    });
    cleanups.push(async () => {
      await runner.stop('test_done');
    });

    const readyEv = events.find((e) => e.event === 'runner.ready');
    assert.equal(readyEv?.runtimePolicy, 'schedule-window');

    // Let runner settle into parked waitForNextTick
    await new Promise((r) => setTimeout(r, 80));

    // Edit external shift-schedule.json in-place (expanding single-account cap 4 -> 10, host cap 10 -> 20)
    const updatedSchedule = {
      ...initialSchedule,
      hostMaxConcurrency: 20,
      shifts: [
        { runtimeId: 'acct-a', activeStart: '00:00', drainStart: '12:00', shiftEnd: '13:00', maxConcurrency: 10 },
        { runtimeId: 'acct-b', activeStart: '12:00', drainStart: '23:00', shiftEnd: '23:59', maxConcurrency: 10 },
      ],
    };
    const editStart = Date.now();
    fs.writeFileSync(schedulePath, JSON.stringify(updatedSchedule, null, 2), 'utf8');

    const deadline = Date.now() + 2_500;
    while (
      Date.now() < deadline &&
      !events.some((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy')
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const elapsedMs = Date.now() - editStart;
    const reloadEvents = events.filter((e) => e.event === 'runner.policy.reloaded' && e.field === 'runtimePolicy');
    assert.ok(
      reloadEvents.length >= 1,
      'editing LEAF_RUNTIME_SHIFT_SCHEDULE_FILE must wake parked runner via fs.watch without waiting for 10s pollMs',
    );
    assert.equal(reloadEvents[0]?.next, 'schedule-window');
    assert.ok(elapsedMs < 2_500, `expected fs.watch wakeup < 2500ms (way below 10000ms pollMs), got ${elapsedMs}ms`);
  });
});
