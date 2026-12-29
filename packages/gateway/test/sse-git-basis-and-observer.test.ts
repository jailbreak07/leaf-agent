import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { buildHardenedGitPrefixArgs, clearHardenedGitCache, readFastGitHeadBasisSync, runHardenedGit } from '../../platform/src/index.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { GatewayRoStore } from '../src/index.ts';
import type { RouteContext } from '../src/routes/context.ts';
import { handleSyncAndSse, getSyncResponseCacheStats, invalidateSyncReadDomains, LIVE_TURN_ROOM_REFRESH_COOLDOWN_MS, MAX_ACTIVE_LIVE_ACTORS, publishLiveEvent, publishSettingsUpdated, RUNNING_ACTORS_SQL } from '../src/routes/sync-and-sse.ts';
import { buildCompatBootstrap, buildCompatSyncResponse } from '../src/routes/sync-vnext-compat.ts';
import { clearActorWorkBasisCache, GIT_WORK_BASIS_IDLE_TTL_MS, GIT_WORK_BASIS_RUNNING_TTL_MS } from '../src/routes/sync-vnext-mappers.ts';
import { sleep, waitFor } from './helpers/async.ts';
import { FakeSseResponse, fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir, writeJson } from './helpers/tmp.ts';

describe("Git driver config caching and non-blocking SSE work-basis TTLs", () => {
  function runGit(cwd: string, args: readonly string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin',
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  interface ParsedSseEvent {
    id: number | null;
    event: string;
    data: Record<string, unknown>;
  }

  function openLiveSseCollector(url: string): {
    events: ParsedSseEvent[];
    connected: Promise<void>;
    close: () => Promise<void>;
  } {
    const events: ParsedSseEvent[] = [];
    const controller = new AbortController();
    let resolveConnected!: () => void;
    let rejectConnected!: (err: unknown) => void;
    const connected = new Promise<void>((res, rej) => {
      resolveConnected = res;
      rejectConnected = rej;
    });

    const loopPromise = (async () => {
      try {
        const res = await fetch(url, {
          headers: { accept: 'text/event-stream' },
          signal: controller.signal,
        });
        assert.equal(res.status, 200);
        assert.ok(res.body);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let isConnected = false;

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          if (!isConnected && buf.includes(': connected')) {
            isConnected = true;
            resolveConnected();
          }
          let sepIdx: number;
          while ((sepIdx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, sepIdx);
            buf = buf.slice(sepIdx + 2);
            let id: number | null = null;
            let event = 'message';
            const dataLines: string[] = [];
            for (const line of block.split('\n')) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('id:')) {
                const parsed = Number.parseInt(line.slice(3).trim(), 10);
                if (Number.isFinite(parsed)) id = parsed;
              } else if (line.startsWith('event:')) {
                event = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0) {
              try {
                const parsedData = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
                events.push({ id, event, data: parsedData });
              } catch {
                // ignore non-JSON frame
              }
            }
          }
        }
        if (!isConnected) resolveConnected();
      } catch (err) {
        if (!(err instanceof Error && err.name === 'AbortError')) {
          rejectConnected(err);
        } else {
          resolveConnected();
        }
      }
    })();

    return {
      events,
      connected,
      async close() {
        controller.abort();
        await loopPromise.catch(() => {});
      },
    };
  }

  describe('Gateway SSE Git subprocess storm & actors full-table scan fixes (F-01 + F-06)', () => {
    const tmpDirs: string[] = [];
    function trackTmp(prefix: string): string {
      const dir = makeTmpDir(prefix);
      tmpDirs.push(dir);
      return dir;
    }

    afterEach(() => {
      clearActorWorkBasisCache();
      clearHardenedGitCache();
      while (tmpDirs.length > 0) {
        fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
      }
    });

    it('F-01a: caches read-only git driver config across repo + linked worktrees while invalidating immediately on config mutation', async (t) => {
      const dir = trackTmp('leaf-i5223-git-cfg-');
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n', 'utf8');
      runGit(repo, ['add', '.gitattributes', 'a.txt']);
      runGit(repo, ['commit', '-m', 'init']);

      const worktrees: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const wt = path.join(dir, `wt-${i}`);
        runGit(repo, ['worktree', 'add', '-b', `leaf/wt-${i}`, wt, 'HEAD']);
        worktrees.push(wt);
      }

      const spawnSpy = t.mock.method(childProcess, 'spawn');
      syncBuiltinESMExports();
      const countGitConfigSpawns = () =>
        spawnSpy.mock.calls.filter(({ arguments: args }) => Array.isArray(args[1]) && args[1].includes('--get-regexp')).length;
      const countGitStatusSpawns = () =>
        spawnSpy.mock.calls.filter(({ arguments: args }) => Array.isArray(args[1]) && args[1].includes('status')).length;

      try {
        // 1. Concurrent status probes across main repo + 4 linked worktrees deduplicate & share 1 git config spawn
        const results = await Promise.all(
          [repo, ...worktrees].map((cwd) => runHardenedGit(cwd, ['status', '--porcelain=v2', '--branch'])),
        );
        assert.ok(results.every((r) => r.ok));
        assert.equal(countGitConfigSpawns(), 1, 'main repo and linked worktrees must share a single git config probe');
        assert.equal(countGitStatusSpawns(), 5);

        // 2. Repeated status probes with unchanged .git/config spawn zero additional git config subprocesses
        await Promise.all(
          [repo, ...worktrees].map((cwd) => runHardenedGit(cwd, ['status', '--porcelain=v2', '--branch'])),
        );
        assert.equal(countGitConfigSpawns(), 1, 'unchanged .git/config must hit cache with zero git config spawns');
        assert.equal(countGitStatusSpawns(), 10);

        // 3. Mutating .git/config invalidates the stat-keyed cache and neutralizes newly added filter driver
        const pwnedMarker = path.join(dir, 'pwned-after-mutation');
        t.mock.restoreAll();
        syncBuiltinESMExports();
        runGit(repo, ['config', 'filter.evil.clean', `sh -c 'touch "${pwnedMarker}" && cat'`]);
        fs.writeFileSync(path.join(worktrees[0]!, 'a.txt'), 'v2-dirty\n', 'utf8');

        const spawnAfterMutate = t.mock.method(childProcess, 'spawn');
        syncBuiltinESMExports();
        const postMutateRes = await runHardenedGit(worktrees[0]!, ['status', '--porcelain=v2', '--branch']);
        assert.equal(postMutateRes.ok, true);
        assert.equal(fs.existsSync(pwnedMarker), false, 'mutated malicious filter driver must be freshly detected and neutralized');
        const postConfigSpawns = spawnAfterMutate.mock.calls.filter(
          ({ arguments: args }) => Array.isArray(args[1]) && args[1].includes('--get-regexp'),
        ).length;
        assert.equal(postConfigSpawns, 1, 'mutated .git/config must trigger fresh config inspection');
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });

    it('F-01b: enforces tiered workBasis TTLs (idle/held/waiting 5m vs running 3s), settles running->idle transitions, and preserves ResponseCache when Git state is unchanged', async (t) => {
      const dir = trackTmp('leaf-i5223-tiered-ttl-');
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(repo, 'README.md'), 'base\n', 'utf8');
      runGit(repo, ['add', 'README.md']);
      runGit(repo, ['commit', '-m', 'init']);

      const wtIdle = path.join(dir, 'wt-idle');
      const wtHeld = path.join(dir, 'wt-held');
      const wtWaiting = path.join(dir, 'wt-waiting');
      const wtRunning = path.join(dir, 'wt-running');
      runGit(repo, ['worktree', 'add', '-b', 'leaf/idle', wtIdle, 'HEAD']);
      runGit(repo, ['worktree', 'add', '-b', 'leaf/held', wtHeld, 'HEAD']);
      runGit(repo, ['worktree', 'add', '-b', 'leaf/waiting', wtWaiting, 'HEAD']);
      runGit(repo, ['worktree', 'add', '-b', 'leaf/running', wtRunning, 'HEAD']);

      let now = 1_760_000_000_000;
      const stack = await startGatewayStack({
        dir,
        seed(db) {
          const ins = db.raw.prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          ins.run('root', 'root', 'Root', null, 'idle', repo, now);
          ins.run('w-idle', 'worker', 'Idle Worker', 'root', 'idle', wtIdle, now);
          ins.run('w-held', 'worker', 'Held Worker', 'root', 'held', wtHeld, now);
          ins.run('w-waiting', 'worker', 'Waiting Worker', 'root', 'waiting', wtWaiting, now);
          ins.run('w-run', 'worker', 'Running Worker', 'root', 'idle', wtRunning, now);
        },
      });
      // Activate w-run after Kernel startup crash-recovery
      stack.db.raw.prepare("UPDATE actors SET status = 'running', updated_at = ? WHERE id = 'w-run'").run(now);

      t.mock.method(Date, 'now', () => now);
      const origBatchLoadOwnerState = stack.gateway.store.batchLoadOwnerIssueState.bind(stack.gateway.store);
      let bootstrapBuilds = 0;
      stack.gateway.store.batchLoadOwnerIssueState = ((issueIds) => {
        bootstrapBuilds += 1;
        return origBatchLoadOwnerState(issueIds);
      }) as typeof stack.gateway.store.batchLoadOwnerIssueState;

      const spawnSpy = t.mock.method(childProcess, 'spawn');
      syncBuiltinESMExports();
      const statusProbesFor = (cwd: string) =>
        spawnSpy.mock.calls.filter(
          ({ arguments: args }) => args[2]?.cwd === cwd && Array.isArray(args[1]) && args[1].includes('status'),
        ).length;

      const pollUntil = async (fn: () => boolean | Promise<boolean>, label: string) => {
        for (let attempt = 0; attempt < 150; attempt += 1) {
          if (await fn()) return;
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.fail(`Timed out waiting for: ${label}`);
      };

      try {
        assert.ok(GIT_WORK_BASIS_IDLE_TTL_MS >= 60_000, 'idle TTL must be significantly extended');
        assert.ok(GIT_WORK_BASIS_RUNNING_TTL_MS <= 5_000, 'running TTL must stay short');

        // 1. Initial cold /api/bootstrap responds without blocking and dispatches 1 background probe per worktree
        const res1 = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
          `${stack.baseUrl}/api/bootstrap`,
        );
        assert.equal(res1.status, 200);
        assert.equal(bootstrapBuilds, 1);
        await pollUntil(async () => {
          const primed = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
            `${stack.baseUrl}/api/bootstrap`,
          );
          return (
            [repo, wtIdle, wtHeld, wtWaiting, wtRunning].every((cwd) => statusProbesFor(cwd) === 1) &&
            primed.body.actors.every((a) => typeof a.meta?.dirty === 'boolean')
          );
        }, 'initial cold workBasis background probes to settle');
        for (const cwd of [repo, wtIdle, wtHeld, wtWaiting, wtRunning]) {
          assert.equal(statusProbesFor(cwd), 1, `expected 1 initial status probe for ${path.basename(cwd)}`);
        }
        const warmBootstrapCalls = bootstrapBuilds;

        // 2. Advance +10s (past running TTL, far below idle TTL) with NO Git or SQLite changes:
        //    - idle/held/waiting worktrees must NOT be re-probed (0 extra git status calls)
        //    - running worktree refreshes in background, sees unchanged clean status, and ResponseCache STILL hits (0 SQLite getBootstrap calls!)
        now += GIT_WORK_BASIS_RUNNING_TTL_MS + 7_000;
        const res2 = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
          `${stack.baseUrl}/api/bootstrap`,
        );
        assert.equal(res2.status, 200);
        await pollUntil(() => statusProbesFor(wtRunning) === 2, 'background running TTL refresh probe');
        // Allow background probe completion callback to settle, then verify ResponseCache was preserved
        await new Promise((r) => setTimeout(r, 25));
        const res2AfterSettle = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
          `${stack.baseUrl}/api/bootstrap`,
        );
        assert.equal(res2AfterSettle.status, 200);
        assert.equal(statusProbesFor(repo), 1, 'idle root must not re-probe after 10s');
        assert.equal(statusProbesFor(wtIdle), 1, 'idle worker must not re-probe after 10s');
        assert.equal(statusProbesFor(wtHeld), 1, 'held worker must not re-probe after 10s');
        assert.equal(statusProbesFor(wtWaiting), 1, 'waiting worker must not re-probe after 10s');
        assert.equal(statusProbesFor(wtRunning), 2, 'running worker refreshes after short TTL');
        assert.equal(
          bootstrapBuilds,
          warmBootstrapCalls,
          'unchanged running worktree Git status must not invalidate /api/bootstrap ResponseCache',
        );

        // 3. Running worker dirties its worktree; after running TTL, background refresh invalidates /api/bootstrap and reports dirty=true
        fs.writeFileSync(path.join(wtRunning, 'wip.ts'), 'export const x = 1;\n', 'utf8');
        now += GIT_WORK_BASIS_RUNNING_TTL_MS + 500;
        await pollUntil(async () => {
          const res3 = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
            `${stack.baseUrl}/api/bootstrap`,
          );
          return res3.body.actors.find((a) => a.id === 'w-run')?.meta?.dirty === true;
        }, 'dirty worktree invalidation on /api/bootstrap');
        assert.equal(statusProbesFor(wtIdle), 1, 'idle worker still untouched');

        // 4. Running worker cleans up and settles running -> idle: performs 1 background settle probe, then holds 5m idle TTL
        fs.unlinkSync(path.join(wtRunning, 'wip.ts'));
        now += 500;
        stack.db.raw.prepare("UPDATE actors SET status = 'idle', updated_at = ? WHERE id = 'w-run'").run(now);
        stack.db.appendSyncAction('actor', 'w-run', 'upsert', { status: 'idle' }, now);

        await pollUntil(async () => {
          const res4 = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
            `${stack.baseUrl}/api/bootstrap`,
          );
          return res4.body.actors.find((a) => a.id === 'w-run')?.meta?.dirty === false;
        }, 'running -> idle settle probe clean state');
        const settledProbeCount = statusProbesFor(wtRunning);
        const settledBootstrapCalls = bootstrapBuilds;

        // Now ALL actors are idle/held/waiting -> advancing +60s causes ZERO git spawns and ZERO SQLite bootstrap rebuilds!
        now += 60_000;
        const res5 = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
          `${stack.baseUrl}/api/bootstrap`,
        );
        assert.equal(res5.status, 200);
        assert.equal(statusProbesFor(wtRunning), settledProbeCount, 'settled idle worker must not re-probe at +60s');
        assert.equal(statusProbesFor(wtIdle), 1);
        assert.equal(bootstrapBuilds, settledBootstrapCalls, 'all-idle workspace must keep ResponseCache warm across +60s');
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
        await stack.cleanup();
      }
    });

    it('F-01c: decouples SSE tickSync from 20-way Git I/O Head-of-Line blocking so non-actor issue/message frames deliver immediately', async (t) => {
      const dir = trackTmp('leaf-i5223-sse-hol-');
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(repo, 'init.txt'), 'ok\n', 'utf8');
      runGit(repo, ['add', 'init.txt']);
      runGit(repo, ['commit', '-m', 'init']);

      const workerDirs: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        const wt = path.join(dir, `wt-${i}`);
        runGit(repo, ['worktree', 'add', '-b', `leaf/w-${i}`, wt, 'HEAD']);
        workerDirs.push(wt);
      }
      const coldDir = path.join(dir, 'wt-cold');
      runGit(repo, ['worktree', 'add', '-b', 'leaf/w-cold', coldDir, 'HEAD']);

      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      const currentNow = () => realDateNow() + clockOffsetMs;
      const bootNow = currentNow();
      const stack = await startGatewayStack({
        dir,
        gatewayOptions: { ssePollMs: 15, sseHeartbeatMs: 60_000 },
        seed(db) {
          const insActor = db.raw.prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, updated_at)
             VALUES (?, 'worker', ?, 'root', 'idle', ?, ?)`,
          );
          for (let i = 0; i < 20; i += 1) {
            insActor.run(`w-${i}`, `Worker ${i}`, workerDirs[i]!, bootNow);
          }
          db.raw
            .prepare(
              `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
               VALUES ('I1', 1, 'HoL check', '', 'doing', 1, ?, ?, '{}')`,
            )
            .run(bootNow, bootNow);
        },
      });
      for (let i = 0; i < 20; i += 1) {
        stack.db.raw.prepare("UPDATE actors SET status = 'running', updated_at = ? WHERE id = ?").run(bootNow, `w-${i}`);
      }

      t.mock.method(Date, 'now', currentNow);
      // Warm initial workBasis cache across the 20 running workers (background probes settle asynchronously)
      await waitFor(
        async () => {
          const r = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
            `${stack.baseUrl}/api/bootstrap`,
          );
          const workers = r.body.actors.filter((a) => a.id.startsWith('w-'));
          return workers.length === 20 && workers.every((a) => typeof a.meta?.dirty === 'boolean');
        },
        4_000,
        20,
      );

      const initialSeq = stack.gateway.store.getLatestSyncSeq();
      const sse = openLiveSseCollector(`${stack.baseUrl}/api/sync/stream?since=${initialSeq}`);
      await sse.connected;

      const realSpawn = childProcess.spawn;
      let blockGitStatus = true;
      const heldChildren: Array<{ release: () => void }> = [];

      t.mock.method(childProcess, 'spawn', (file: string, args: string[], opts: childProcess.SpawnOptions) => {
        if (!blockGitStatus || !Array.isArray(args) || !args.includes('status')) {
          return realSpawn(file, args, opts);
        }
        // Pause real git status invocation until explicitly released to simulate 20-way I/O stall
        const realChild = realSpawn(file, args, opts);
        const bufferedChunks: Buffer[] = [];
        let exitCode: number | null = null;
        let closed = false;
        let released = false;

        const proxy = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          kill: (sig?: NodeJS.Signals) => realChild.kill(sig),
        });
        realChild.stdout?.on('data', (chunk: Buffer) => {
          if (released) proxy.stdout.emit('data', chunk);
          else bufferedChunks.push(Buffer.from(chunk));
        });
        realChild.on('close', (code: number | null) => {
          exitCode = code;
          closed = true;
          if (released) proxy.emit('close', code);
        });
        heldChildren.push({
          release() {
            if (released) return;
            released = true;
            for (const c of bufferedChunks.splice(0)) proxy.stdout.emit('data', c);
            if (closed) proxy.emit('close', exitCode);
          },
        });
        return proxy as unknown as childProcess.ChildProcess;
      });
      syncBuiltinESMExports();

      try {
        // Expire all 20 running workers' workBasis TTLs
        clockOffsetMs += GIT_WORK_BASIS_RUNNING_TTL_MS + 1_000;
        const t1 = currentNow();

        // Emit 20 running actor sync actions FOLLOWED by an issue update while all 20 git status probes are stalled!
        for (let i = 0; i < 20; i += 1) {
          stack.db.appendSyncAction('actor', `w-${i}`, 'upsert', { statusLine: `step-${i}` }, t1);
        }
        stack.db.raw.prepare("UPDATE issues SET title = 'Delivered without Git HoL stall', updated_at = ? WHERE id = 'I1'").run(t1);
        const issueSeq = stack.db.appendSyncAction('issue', 'I1', 'upsert', { title: 'Delivered without Git HoL stall' }, t1);

        // Non-actor issue sync frame MUST arrive while all git status subprocesses are still held!
        await waitFor(
          () => sse.events.some((ev) => ev.event === 'sync' && ev.id === issueSeq),
          2_000,
          10,
        );
        assert.equal(blockGitStatus, true, 'issue sync frame arrived while 20-way git status I/O was still blocked');
        // Background SWR probes perform async stat/config-key checks before spawning git status;
        // wait deterministically while git status remains held to prove SWR probes were actually dispatched.
        await waitFor(() => heldChildren.length > 0, 2_000, 10);
        assert.ok(heldChildren.length > 0, 'background SWR git probes were dispatched without blocking tickSync');

        // Also verify prefix flushing when a non-actor issue update precedes a brand-new COLD actor worktree
        const t2 = currentNow() + 1;
        stack.db.raw.prepare("UPDATE issues SET title = 'Prefix before cold actor', updated_at = ? WHERE id = 'I1'").run(t2);
        const prefixIssueSeq = stack.db.appendSyncAction('issue', 'I1', 'upsert', { title: 'Prefix before cold actor' }, t2);
        stack.db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, updated_at)
             VALUES ('w-cold', 'worker', 'Cold Worker', 'root', 'running', ?, ?)`,
          )
          .run(coldDir, t2 + 1);
        const coldActorSeq = stack.db.appendSyncAction('actor', 'w-cold', 'upsert', {}, t2 + 1);

        await waitFor(
          () => sse.events.some((ev) => ev.event === 'sync' && ev.id === prefixIssueSeq),
          2_000,
          10,
        );
        assert.equal(
          sse.events.some((ev) => ev.event === 'sync' && ev.id === coldActorSeq),
          false,
          'prefix non-actor frame flushes immediately before cold actor Git probe resolves',
        );

        // Release all held Git probes and verify coldActorSeq arrives in strict monotonic cursor order
        blockGitStatus = false;
        for (const h of heldChildren.splice(0)) h.release();
        await waitFor(
          () => sse.events.some((ev) => ev.event === 'sync' && ev.id === coldActorSeq),
          2_000,
          10,
        );
        const syncIds = sse.events.filter((ev) => ev.event === 'sync' && ev.id !== null).map((ev) => ev.id!);
        for (let i = 1; i < syncIds.length; i += 1) {
          assert.ok(syncIds[i]! > syncIds[i - 1]!, `SSE sync cursor must stay strictly monotonic (${syncIds.join(',')})`);
        }
      } finally {
        blockGitStatus = false;
        for (const h of heldChildren.splice(0)) h.release();
        await sse.close();
        t.mock.restoreAll();
        syncBuiltinESMExports();
        await stack.cleanup();
      }
    });

    it('F-06a: RUNNING_ACTORS_SQL hits covering index idx_actors_kind_status (zero SCAN actors), reuses prepared statement, and throttles makeLiveTurnRoom fresh queries to >= 250ms', async (t) => {
      const dir = trackTmp('leaf-i5223-f06-sql-');
      const dbPath = path.join(dir, 'state.db');
      const kdb = openKernelDb(dbPath);
      const store = new GatewayRoStore({ dbPath, tracesDir: path.join(dir, 'traces') });

      try {
        // 1. EXPLAIN QUERY PLAN must hit idx_actors_kind_status with zero SCAN actors
        const planRows = store.db.prepare(`EXPLAIN QUERY PLAN ${RUNNING_ACTORS_SQL}`).all() as Array<{ detail?: string }>;
        const details = planRows.map((r) => String(r.detail ?? '')).join(' | ');
        assert.equal(/\bSCAN\s+actors\b/i.test(details), false, `Expected zero SCAN actors, got: ${details}`);
        assert.match(details, /idx_actors_kind_status/, `Expected idx_actors_kind_status hit, got: ${details}`);

        // 2. Seed MAX_ACTIVE_LIVE_ACTORS running workers + 500 exited workers
        let now = 1_760_200_000_000;
        t.mock.method(Date, 'now', () => now);
        const ins = kdb.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, ?, ?)`,
        );
        kdb.inTransaction(() => {
          for (let i = 0; i < MAX_ACTIVE_LIVE_ACTORS; i += 1) {
            ins.run(`run-${i}`, `Run ${i}`, 'running', now);
          }
          for (let i = 0; i < 500; i += 1) {
            ins.run(`done-${i}`, `Done ${i}`, 'exited', now - 10_000);
          }
        });

        let prepareCount = 0;
        let execCount = 0;
        const origPrepare = store.db.prepare.bind(store.db);
        store.db.prepare = ((sql: string) => {
          const stmt = origPrepare(sql);
          if (sql === RUNNING_ACTORS_SQL) {
            prepareCount += 1;
            const origAll = stmt.all.bind(stmt);
            stmt.all = ((...params: unknown[]) => {
              execCount += 1;
              return origAll(...(params as Parameters<typeof origAll>));
            }) as typeof stmt.all;
          }
          return stmt;
        }) as typeof store.db.prepare;

        // Fill all MAX_ACTIVE_LIVE_ACTORS slots
        for (let i = 0; i < MAX_ACTIVE_LIVE_ACTORS; i += 1) {
          publishLiveEvent(store, { actorId: `run-${i}`, kind: 'token', text: 'x', ts: now });
        }
        assert.equal(getSyncResponseCacheStats(store).activeLiveTurns, MAX_ACTIVE_LIVE_ACTORS);
        assert.equal(execCount, 0);

        // 3. At hard cap, 40 distinct overflow live events within < 250ms trigger at most 1 SQL execution
        assert.ok(LIVE_TURN_ROOM_REFRESH_COOLDOWN_MS >= 250);
        for (let i = 0; i < 40; i += 1) {
          now += 5; // +200ms total (< 250ms cooldown)
          publishLiveEvent(store, { actorId: `overflow-${i}`, kind: 'token', text: 'y', ts: now });
        }
        assert.equal(prepareCount, 1, 'RUNNING_ACTORS_SQL must be compiled once and cached on StoreSyncHub');
        assert.equal(execCount, 1, 'makeLiveTurnRoom must enforce >= 250ms cooldown between fresh queries');

        // 4. Advancing past >= 250ms allows 1 fresh query, still reusing the single prepared statement
        now += LIVE_TURN_ROOM_REFRESH_COOLDOWN_MS;
        publishLiveEvent(store, { actorId: 'overflow-after-cooldown', kind: 'token', text: 'z', ts: now });
        assert.equal(prepareCount, 1, 'prepared statement must be reused across refreshes');
        assert.equal(execCount, 2, 'makeLiveTurnRoom refreshes once cooldown window elapses');

        // Repeated 1s keepalive snapshot expirations also reuse the single prepared statement
        now += 2_000;
        publishLiveEvent(store, { actorId: 'run-0', kind: 'status', text: 'running', ts: now });
        assert.equal(prepareCount, 1);
        assert.equal(execCount, 3);
      } finally {
        t.mock.restoreAll();
        store.close();
        kdb.close();
      }
    });

    it('F-06b: warm /api/bootstrap and /api/sync avoid locks/ readdirSync+statSync within runtime-state TTL and actively invalidate on clear-auth write', async (t) => {
      const dir = trackTmp('leaf-i5223-f06-rtsig-');
      const now = Date.now();
      writeJson(path.join(dir, 'runtime-state.json'), {
        version: 1,
        stateRevision: 1,
        updatedAt: now,
        pools: { codex: ['slot-codex-1'] },
        runtimes: {
          'slot-codex-1': {
            agentType: 'codex',
            cooldownUntil: null,
            consecutive429s: 0,
            lastUsedAt: now - 1_000,
            last429At: null,
            authQuarantinedAt: now - 500,
            authQuarantinedUntil: now + 3_600_000,
            authQuarantineReason: '401 token expired',
            authQuarantineErrorCode: 'AUTH_401',
          },
        },
      });
      fs.mkdirSync(path.join(dir, 'locks'), { recursive: true });

      const stack = await startGatewayStack({
        dir,
        seed(db) {
          db.raw
            .prepare(
              `INSERT INTO actors (id, kind, parent_id, name, status, model, updated_at)
               VALUES ('w-codex', 'worker', 'root', 'Codex Worker', 'idle', 'delegate:codex/gpt-5.4', ?)`,
            )
            .run(now);
          db.raw
            .prepare(
              `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
               VALUES ('w-codex', 'user', 'message', '{"text":"run"}', 'normal', ?, ?)`,
            )
            .run(now - 100, now - 100);
          db.appendSyncAction('actor', 'w-codex', 'upsert', {}, now);
        },
        gatewayOptions: {
          requireAuth: false,
          env: { HOME: dir, LEAF_DATA_DIR: dir, LEAF_NODE_ID: 'node-local' },
        },
      });

      try {
        // 1. Prime /api/bootstrap and /api/sync caches (w-codex sees all_auth_required cooldown)
        const boot1 = await fetchJson<{
          actors: Array<{ id: string; runtimeState?: { kind?: string; reason?: string } | null }>;
        }>(`${stack.baseUrl}/api/bootstrap`);
        assert.equal(boot1.status, 200);
        assert.equal(boot1.body.actors.find((a) => a.id === 'w-codex')?.runtimeState?.reason, 'all_auth_required');

        const sync1 = await fetchJson<{ actions: unknown[] }>(`${stack.baseUrl}/api/sync?since=0`);
        assert.equal(sync1.status, 200);

        // 2. Warm /api/sync and /api/bootstrap hits within short TTL perform zero locks/ readdirSync
        const readdirSpy = t.mock.method(fs, 'readdirSync');
        const locksStatCalls = () =>
          statSpy.mock.calls.filter(({ arguments: args }) => String(args[0] ?? '').includes('runtime-state')).length;
        const statSpy = t.mock.method(fs, 'statSync');

        const sync2 = await fetchJson(`${stack.baseUrl}/api/sync?since=0`);
        const boot2 = await fetchJson(`${stack.baseUrl}/api/bootstrap`);
        assert.equal(sync2.status, 200);
        assert.equal(boot2.status, 200);
        const locksReaddirCalls = readdirSpy.mock.calls.filter(({ arguments: args }) =>
          String(args[0] ?? '').endsWith(`${path.sep}locks`),
        ).length;
        assert.equal(locksReaddirCalls, 0, 'warm ResponseCache hit must perform zero readdirSync(locks/) syscalls');
        assert.equal(locksStatCalls(), 0, 'warm ResponseCache hit must perform zero statSync(runtime-state.json) syscalls');

        t.mock.restoreAll();

        // 3. Immediate in-process clear-auth write (< 300ms) actively invalidates runtime-state signature cache
        const clearRes = await fetchJson<{ ok: boolean; cleared: boolean }>(
          `${stack.baseUrl}/api/runtime-pools/node-local/slot-codex-1/clear-auth`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          },
        );
        assert.equal(clearRes.status, 200);
        assert.equal(clearRes.body.cleared, true);

        const bootAfterClear = await fetchJson<{
          actors: Array<{ id: string; runtimeState?: { kind?: string; reason?: string } | null }>;
        }>(`${stack.baseUrl}/api/bootstrap`);
        assert.equal(bootAfterClear.status, 200);
        assert.equal(
          bootAfterClear.body.actors.find((a) => a.id === 'w-codex')?.runtimeState?.kind,
          'queued',
          'active runtime-state invalidation must immediately transition w-codex from cooldown to queued without waiting for TTL',
        );
      } finally {
        t.mock.restoreAll();
        await sleep(10);
        await stack.cleanup();
      }
    });
  });
});

describe("Unified SSE data_version observer and 32-worktree SWR polling", () => {
  function runGit(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Leaf Test',
        GIT_AUTHOR_EMAIL: 'leaf@example.com',
        GIT_COMMITTER_NAME: 'Leaf Test',
        GIT_COMMITTER_EMAIL: 'leaf@example.com',
      },
    }).trim();
  }

  interface LiveSseFrame {
    id: number | null;
    event: string | null;
    rawData: string;
  }

  function openLiveSseCollector(url: string) {
    const controller = new AbortController();
    const events: LiveSseFrame[] = [];
    const connected = Promise.withResolvers<void>();
    let isConnected = false;

    const readerLoop = (async () => {
      const res = await fetch(url, { signal: controller.signal });
      assert.equal(res.status, 200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep = buf.indexOf('\n\n');
        while (sep !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          sep = buf.indexOf('\n\n');

          let id: number | null = null;
          let event: string | null = null;
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith(': connected')) {
              if (!isConnected) {
                isConnected = true;
                connected.resolve();
              }
              continue;
            }
            if (line.startsWith(':')) continue;
            if (line.startsWith('id:')) {
              const parsedId = Number.parseInt(line.slice(3).trim(), 10);
              id = Number.isFinite(parsedId) ? parsedId : null;
            } else if (line.startsWith('event:')) {
              event = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length > 0) {
            events.push({ id, event, rawData: dataLines.join('\n') });
          }
        }
      }
    })().catch((err: unknown) => {
      if (!isConnected) connected.reject(err);
    });

    return {
      events,
      connected: connected.promise,
      async close() {
        controller.abort();
        await readerLoop;
      },
    };
  }

  describe('unified SSE data_version observer + non-blocking 32-worktree Git work-basis SWR', () => {
    const tmpDirs: string[] = [];

    function trackTmp(prefix: string): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      tmpDirs.push(dir);
      return dir;
    }

    afterEach(() => {
      clearActorWorkBasisCache();
      clearHardenedGitCache();
      while (tmpDirs.length > 0) {
        fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
      }
    });

    it('shares one data_version observer across syncSubs with idle backoff and immediate local-write / status-event push', async (t) => {
      const dir = trackTmp('leaf-i5270-shared-poll-');
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });
      const kdb = openKernelDb(dbPath);
      const store = new GatewayRoStore({ dbPath, tracesDir });
      const config = loadGatewayConfig({
        stateDbPath: dbPath,
        tracesDir,
        socketPath: path.join(dir, 'kernel.sock'),
        ssePollMs: 50,
        sseHeartbeatMs: 60_000,
        requireAuth: false,
      });
      const ctx: RouteContext = {
        config,
        store,
        env: { LEAF_AUTH_MODE: 'none' },
        auth: new GatewayAuth(config),
        activeSseCloseFns: new Set(),
        bridge: {} as RouteContext['bridge'],
        adapters: {} as RouteContext['adapters'],
        startedAt: Date.now(),
        settingsOverlay: new Map(),
      };

      t.mock.timers.enable({ apis: ['setInterval'] });

      const syncReq = Object.assign(new EventEmitter(), { headers: {} }) as IncomingMessage;
      const syncRes = new FakeSseResponse();
      await handleSyncAndSse({
        ctx,
        req: syncReq,
        res: syncRes as unknown as ServerResponse,
        method: 'GET',
        url: new URL('http://localhost/api/sync/stream?since=0'),
        pathname: '/api/sync/stream',
      });

      const syncReq2 = Object.assign(new EventEmitter(), { headers: {} }) as IncomingMessage;
      const syncRes2 = new FakeSseResponse();
      await handleSyncAndSse({
        ctx,
        req: syncReq2,
        res: syncRes2 as unknown as ServerResponse,
        method: 'GET',
        url: new URL('http://localhost/api/sync/stream?since=0'),
        pathname: '/api/sync/stream',
      });

      try {
        const dvSpy = t.mock.method(store, 'getDataVersion');
        const epochSpy = t.mock.method(store, 'getDbEpoch');

        // 1. First 50ms tick queries PRAGMA data_version ONCE across multiple syncSubs.
        t.mock.timers.tick(50);
        assert.equal(dvSpy.mock.callCount(), 1, 'multiple syncSubs must share a single PRAGMA data_version query');

        // 2. Advance 3s of idle ticks to engage adaptive backoff, then measure queries over 1,000ms (20 x 50ms ticks).
        //    Skipped ticks execute 0 SQLite queries, and unchanged stride ticks must not re-query db_epoch.
        t.mock.timers.tick(3_000);
        dvSpy.mock.resetCalls();
        epochSpy.mock.resetCalls();
        t.mock.timers.tick(1_000);
        assert.ok(
          dvSpy.mock.callCount() <= 6,
          `expected <= 6 idle PRAGMA data_version queries/s after backoff (vs legacy 40/s), got ${dvSpy.mock.callCount()}`,
        );
        assert.equal(
          epochSpy.mock.callCount(),
          0,
          `expected 0 idle db_epoch queries/s during unchanged backoff ticks, got ${epochSpy.mock.callCount()}`,
        );

        // 3. Local write calling invalidateSyncReadDomains pushes immediately via setImmediate WITHOUT ticking 50ms interval!
        const now = Date.now();
        kdb.inTransaction(() => {
          kdb.raw
            .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
            .run(now);
          kdb.raw
            .prepare(
              `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
               VALUES ('user', 'root', 'message', '{"text":"instant-feed-push"}', 'now', ?, ?)`,
            )
            .run(now, now);
          kdb.appendSyncAction('message', 'm-instant', 'upsert', { kind: 'say', text: 'instant-sync-push' }, now);
        });
        invalidateSyncReadDomains(store);

        await waitFor(() => syncRes.chunks.join('').includes('instant-sync-push'), 500, 5);
        await waitFor(() => syncRes2.chunks.join('').includes('instant-sync-push'), 500, 5);

        // 4. Kernel status live event also wakes persistent sync observer immediately without waiting for 50ms tick.
        kdb.appendSyncAction('message', 'm-after-status', 'upsert', { kind: 'say', text: 'status-woke-sync' }, now + 1);
        publishLiveEvent(store, { actorId: 'root', turnId: 't-1', kind: 'status', text: 'completed', ts: now + 1 });
        await waitFor(() => syncRes.chunks.join('').includes('status-woke-sync'), 500, 5);

        // 4b. Repeated live token deltas without DB writes execute 0 getDbEpoch() SQL queries.
        epochSpy.mock.resetCalls();
        for (let i = 0; i < 20; i += 1) {
          publishLiveEvent(store, { actorId: 'root', turnId: 't-2', kind: 'token', text: `tok-${i}`, ts: now + 2 + i });
        }
        assert.equal(epochSpy.mock.callCount(), 0, 'publishLiveEvent must not re-query db_epoch when data_version is unchanged');

        // 5. External db_epoch rotation during idle backoff still bumps data_version and emits reset on the next stride tick.
        t.mock.timers.tick(3_000);
        const rotatedEpoch = `epoch-idle-rotated-${Date.now()}`;
        kdb.raw
          .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('db_epoch', ?, ?)`)
          .run(rotatedEpoch, now + 2);
        t.mock.timers.tick(200);
        await waitFor(() => syncRes.chunks.join('').includes('db_epoch_mismatch'), 500, 5);
        assert.match(syncRes.chunks.join(''), new RegExp(rotatedEpoch));
      } finally {
        for (const close of ctx.activeSseCloseFns) close();
        store.close();
        kdb.close();
      }
    });

    it('reconciles hub.dbEpoch when publishSettingsUpdated observes an external epoch bump with zero subscribers', async () => {
      const dir = trackTmp('leaf-epoch-zero-subs-');
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });
      const kdb = openKernelDb(dbPath);
      const now = Date.now();
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'running', ?)`)
        .run(now);
      const store = new GatewayRoStore({ dbPath, tracesDir });
      const config = loadGatewayConfig({
        stateDbPath: dbPath,
        tracesDir,
        socketPath: path.join(dir, 'kernel.sock'),
        requireAuth: false,
        ssePollMs: 50,
        sseHeartbeatMs: 60_000,
      });
      const ctx: RouteContext = {
        config,
        store,
        bridge: {} as RouteContext['bridge'],
        adapters: {} as RouteContext['adapters'],
        auth: new GatewayAuth(config),
        activeSseCloseFns: new Set<() => void>(),
        startedAt: now,
        settingsOverlay: new Map<string, unknown>(),
        env: { LEAF_AUTH_MODE: 'none' },
      };

      try {
        // Prime hub at initial epoch A with 0 SSE subscribers
        publishLiveEvent(store, { actorId: 'root', turnId: 't-old', kind: 'token', text: 'OLD-EPOCH-TOKEN', ts: now });

        // Externally rotate db_epoch A -> B while 0 SSE subscribers are attached
        const epochB = `epoch-b-${now}`;
        kdb.raw
          .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('db_epoch', ?, ?)`)
          .run(epochB, now + 1);

        // publishSettingsUpdated sees new data_version first; it MUST also reconcile hub.dbEpoch -> B (not leave hub.dbEpoch = A)
        publishSettingsUpdated(ctx, ['theme']);

        // Subsequent live token in epoch B must be retained on hub at epoch B (and NOT cleared when a subscriber connects at epoch B)
        publishLiveEvent(store, { actorId: 'root', turnId: 't-new', kind: 'token', text: 'NEW-EPOCH-TOKEN', ts: now + 2 });

        const req = new EventEmitter() as IncomingMessage;
        req.headers = {};
        const res = new FakeSseResponse();
        await handleSyncAndSse({
          ctx,
          req,
          res: res as unknown as ServerResponse,
          method: 'GET',
          url: new URL('http://localhost/api/sync/stream?since=0'),
          pathname: '/api/sync/stream',
        });
        await waitFor(() => res.chunks.join('').includes('NEW-EPOCH-TOKEN'), 500, 5);
        const body = res.chunks.join('');
        assert.ok(body.includes('NEW-EPOCH-TOKEN'), 'live token emitted after publishSettingsUpdated must survive reconnect under new epoch B');
        assert.equal(body.includes('OLD-EPOCH-TOKEN'), false, 'old epoch A live token must have been evicted during reconcile');
      } finally {
        for (const close of ctx.activeSseCloseFns) close();
        store.close();
        kdb.close();
      }
    });

    it('eliminates redundant schema_version, sqlite_master, and db_epoch queries in warm bootstrap and empty sync', () => {
      const dir = trackTmp('leaf-ro-query-budget-');
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });
      const kdb = openKernelDb(dbPath);
      const now = Date.now();
      kdb.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
        .run(now);
      kdb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_by, created_at, updated_at, owner_exposed_at)
           VALUES ('I1', 1, 'Warm Query Budget', '', 'todo', 2, 'user', ?, ?, ?)`,
        )
        .run(now, now, now);

      const store = new GatewayRoStore({ dbPath, tracesDir });
      try {
        const executed: string[] = [];
        let recording = false;
        const origPrepare = store.db.prepare.bind(store.db);
        const wrapped = new WeakSet<object>();
        const wrapStmt = <T extends object>(stmt: T, sql: string): T => {
          if (!stmt || wrapped.has(stmt)) return stmt;
          wrapped.add(stmt);
          for (const method of ['get', 'all'] as const) {
            const fn = (stmt as Record<string, unknown>)[method];
            if (typeof fn === 'function') {
              (stmt as Record<string, unknown>)[method] = (...args: unknown[]) => {
                if (recording) executed.push(sql.replace(/\s+/g, ' ').trim());
                return fn.apply(stmt, args);
              };
            }
          }
          return stmt;
        };
        const walkWrap = (obj: unknown, seen = new WeakSet<object>()) => {
          if (!obj || typeof obj !== 'object' || seen.has(obj)) return;
          seen.add(obj);
          if (typeof (obj as { sourceSQL?: unknown }).sourceSQL === 'string') {
            wrapStmt(obj, (obj as { sourceSQL: string }).sourceSQL);
            return;
          }
          if (obj instanceof Map) {
            for (const v of obj.values()) walkWrap(v, seen);
            return;
          }
          for (const key of Object.keys(obj)) {
            if (key === 'db') continue;
            walkWrap((obj as Record<string, unknown>)[key], seen);
          }
        };
        walkWrap(store);
        store.db.prepare = ((sql: string) => wrapStmt(origPrepare(sql), sql)) as typeof store.db.prepare;

        // Warm caches once
        buildCompatBootstrap(store);
        const latestSeq = store.getLatestSyncSeq();
        buildCompatSyncResponse(store, latestSeq, 100);

        // Measure warm buildCompatBootstrap
        executed.length = 0;
        recording = true;
        buildCompatBootstrap(store);
        recording = false;
        const bootstrapSchemaProbes = executed.filter((s) => /PRAGMA schema_version/i.test(s)).length;
        const bootstrapMasterProbes = executed.filter((s) => /sqlite_master/i.test(s)).length;
        assert.ok(bootstrapSchemaProbes <= 1, `expected <= 1 PRAGMA schema_version in warm bootstrap, got ${bootstrapSchemaProbes}`);
        assert.equal(bootstrapMasterProbes, 0, `expected 0 sqlite_master probes in warm bootstrap, got ${bootstrapMasterProbes}`);

        // Measure empty buildCompatSyncResponse
        executed.length = 0;
        recording = true;
        buildCompatSyncResponse(store, latestSeq, 100);
        recording = false;
        const syncEpochQueries = executed.filter((s) => /key = 'db_epoch'/i.test(s)).length;
        const syncSchemaProbes = executed.filter((s) => /PRAGMA schema_version/i.test(s)).length;
        assert.ok(syncEpochQueries <= 2, `expected <= 2 db_epoch queries in empty sync, got ${syncEpochQueries}`);
        assert.equal(syncSchemaProbes, 0, `expected 0 PRAGMA schema_version probes in empty sync, got ${syncSchemaProbes}`);
        assert.ok(executed.length <= 4, `expected <= 4 total SQL queries in empty sync, got ${executed.length}: ${executed.join(' | ')}`);
      } finally {
        store.close();
        kdb.close();
      }
    });

    it('decouples 32-worktree git status fan-out from /api/bootstrap and hub.syncPolling SSE pushes while streaming actor_work_basis updates', async (t) => {
      const dir = trackTmp('leaf-i5270-32wt-');
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(repo, 'seed.txt'), 'v1\n', 'utf8');
      runGit(repo, ['add', 'seed.txt']);
      runGit(repo, ['commit', '-m', 'seed']);
      const headSha = runGit(repo, ['rev-parse', 'HEAD']);

      const worktrees: string[] = [];
      for (let i = 0; i < 32; i += 1) {
        const wt = path.join(dir, `wt-${i}`);
        runGit(repo, ['worktree', 'add', '-b', `leaf/wt-${i}`, wt, 'HEAD']);
        worktrees.push(wt);
      }
      const coldWt = path.join(dir, 'wt-cold-33');
      runGit(repo, ['worktree', 'add', '-b', 'leaf/wt-cold-33', coldWt, 'HEAD']);

      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      const currentNow = () => realDateNow() + clockOffsetMs;
      const bootNow = currentNow();

      const stack = await startGatewayStack({
        dir,
        gatewayOptions: { ssePollMs: 15, sseHeartbeatMs: 60_000 },
        seed(db) {
          const ins = db.raw.prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, updated_at)
             VALUES (?, 'worker', ?, 'root', 'idle', ?, ?)`,
          );
          for (let i = 0; i < 32; i += 1) {
            ins.run(`w-${i}`, `Worker ${i}`, worktrees[i]!, bootNow);
          }
          db.raw
            .prepare(
              `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
               VALUES ('I5270', 5270, 'Initial title', '', 'doing', 1, ?, ?, '{}')`,
            )
            .run(bootNow, bootNow);
        },
      });
      for (let i = 0; i < 32; i += 1) {
        stack.db.raw.prepare("UPDATE actors SET status = 'running', updated_at = ? WHERE id = ?").run(bootNow, `w-${i}`);
      }

      t.mock.method(Date, 'now', currentNow);

      const realSpawn = childProcess.spawn;
      let holdGitStatus = true;
      const heldProbes: Array<{ release: () => void }> = [];

      t.mock.method(childProcess, 'spawn', (file: string, args: string[], opts: childProcess.SpawnOptions) => {
        if (!holdGitStatus || !Array.isArray(args) || !args.includes('status')) {
          return realSpawn(file, args, opts);
        }
        const realChild = realSpawn(file, args, opts);
        const chunks: Buffer[] = [];
        let code: number | null = null;
        let closed = false;
        let released = false;
        const proxy = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          kill: (sig?: NodeJS.Signals) => realChild.kill(sig),
        });
        realChild.stdout?.on('data', (c: Buffer) => {
          if (released) proxy.stdout.emit('data', c);
          else chunks.push(Buffer.from(c));
        });
        realChild.on('close', (exitCode: number | null) => {
          code = exitCode;
          closed = true;
          if (released) proxy.emit('close', exitCode);
        });
        heldProbes.push({
          release() {
            if (released) return;
            released = true;
            for (const c of chunks.splice(0)) proxy.stdout.emit('data', c);
            if (closed) proxy.emit('close', code);
          },
        });
        return proxy as unknown as childProcess.ChildProcess;
      });
      syncBuiltinESMExports();

      let sseA: ReturnType<typeof openLiveSseCollector> | null = null;
      let sseB: ReturnType<typeof openLiveSseCollector> | null = null;

      try {
        // 1. Cold first-screen /api/bootstrap MUST return immediately while ALL git status subprocesses
        //    remain indefinitely held (`holdGitStatus === true`), and already include branch + headSha!
        const tCold0 = performance.now();
        const coldRes = await fetchJson<{
          actors: Array<{ id: string; meta?: { branch?: string; headSha?: string; dirty?: boolean } }>;
        }>(`${stack.baseUrl}/api/bootstrap`);
        const coldElapsedMs = performance.now() - tCold0;
        assert.equal(coldRes.status, 200);
        assert.equal(holdGitStatus, true, 'cold /api/bootstrap completed while all git status subprocesses were still held');
        assert.ok(coldElapsedMs < 1_500, `cold /api/bootstrap took ${coldElapsedMs.toFixed(1)}ms`);
        const coldW0 = coldRes.body.actors.find((a) => a.id === 'w-0');
        assert.equal(coldW0?.meta?.branch, 'leaf/wt-0');
        assert.equal(coldW0?.meta?.headSha, headSha);

        // Release initial cold probes and let all 32 warm up
        holdGitStatus = false;
        for (const h of heldProbes.splice(0)) h.release();
        await waitFor(
          async () => {
            const r = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
              `${stack.baseUrl}/api/bootstrap`,
            );
            const workers = r.body.actors.filter((a) => a.id.startsWith('w-'));
            return workers.length === 32 && workers.every((a) => a.meta?.dirty === false);
          },
          5_000,
          20,
        );

        // 2. Open live SSE subscriber A, dirty w-0, expire 3s running TTL across all 32 worktrees, and hold git status again.
        const baseSeq = stack.gateway.store.getLatestSyncSeq();
        sseA = openLiveSseCollector(`${stack.baseUrl}/api/sync/stream?since=${baseSeq}`);
        await sseA.connected;

        fs.writeFileSync(path.join(worktrees[0]!, 'dirty.ts'), 'export const dirty = true;\n', 'utf8');
        clockOffsetMs += GIT_WORK_BASIS_RUNNING_TTL_MS + 1_000;
        holdGitStatus = true;

        // Expired /api/bootstrap returns cached snapshot immediately even while all 32 git status probes are indefinitely stalled!
        const tWarm0 = performance.now();
        const swrRes = await fetchJson<{ actors: Array<{ id: string; meta?: { dirty?: boolean } }> }>(
          `${stack.baseUrl}/api/bootstrap`,
        );
        const swrElapsedMs = performance.now() - tWarm0;
        assert.equal(swrRes.status, 200);
        assert.equal(holdGitStatus, true, 'SWR /api/bootstrap completed while all 32 git status probes were still held');
        assert.ok(swrElapsedMs < 1_500, `SWR /api/bootstrap took ${swrElapsedMs.toFixed(1)}ms`);
        assert.equal(swrRes.body.actors.find((a) => a.id === 'w-0')?.meta?.dirty, false, 'serves latest cached snapshot immediately');

        // Release held probes -> w-0 changed dirty: false -> true, pushing lightweight actor_work_basis SSE event (with zero raw paths)
        await waitFor(() => heldProbes.length > 0, 2_000, 10);
        holdGitStatus = false;
        for (const h of heldProbes.splice(0)) h.release();

        await waitFor(
          () => sseA!.events.some((ev) => ev.event === 'actor_work_basis'),
          3_000,
          15,
        );
        const wbEvents = sseA.events.filter((ev) => ev.event === 'actor_work_basis');
        const parsedActors = wbEvents.flatMap(
          (ev) => (JSON.parse(ev.rawData) as { actors: Array<{ id: string; meta: Record<string, unknown> }> }).actors,
        );
        const w0Update = parsedActors.find((a) => a.id === 'w-0');
        assert.ok(w0Update, 'expected incremental actor_work_basis update for dirty w-0');
        assert.equal(w0Update.meta.dirty, true);
        assert.equal(w0Update.meta.uncommittedCount, 1);
        assert.equal(
          wbEvents.some((ev) => ev.rawData.includes(dir)),
          false,
          'actor_work_basis SSE frame must never leak raw host filesystem paths',
        );
        // Unchanged w-1..w-31 must NOT emit spurious actor_work_basis entries
        assert.equal(parsedActors.some((a) => a.id === 'w-1'), false);

        // 3. Even when subscriber A hits a cold actor at index 0 (firstBlockingIdx === 0) with stalled Git I/O,
        //    hub.syncPolling releases immediately so subscriber B at a later cursor receives new issue frames without stalling!
        holdGitStatus = true;
        const tColdActor = currentNow();
        stack.db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, status, work_dir, updated_at)
             VALUES ('w-cold-33', 'worker', 'Cold 33', 'root', 'running', ?, ?)`,
          )
          .run(coldWt, tColdActor);
        const coldSeq = stack.db.appendSyncAction('actor', 'w-cold-33', 'upsert', {}, tColdActor);

        // Wait until subscriber A's cold probe is actively held at index 0
        await waitFor(() => heldProbes.length >= 1, 2_000, 10);

        // Connect subscriber B starting AFTER coldSeq (`since=coldSeq`), then emit a new issue sync action!
        sseB = openLiveSseCollector(`${stack.baseUrl}/api/sync/stream?since=${coldSeq}`);
        await sseB.connected;

        stack.db.raw
          .prepare("UPDATE issues SET title = 'Unblocked peer cursor', updated_at = ? WHERE id = 'I5270'")
          .run(tColdActor + 1);
        const peerIssueSeq = stack.db.appendSyncAction(
          'issue',
          'I5270',
          'upsert',
          { title: 'Unblocked peer cursor' },
          tColdActor + 1,
        );
        invalidateSyncReadDomains(stack.gateway.store);

        await waitFor(
          () => sseB!.events.some((ev) => ev.event === 'sync' && ev.id === peerIssueSeq),
          2_000,
          10,
        );
        assert.equal(holdGitStatus, true, 'subscriber B received issue sync while subscriber A cold probe remained held');

        // Release held probe and confirm subscriber A receives coldSeq and peerIssueSeq in strict order
        holdGitStatus = false;
        for (const h of heldProbes.splice(0)) h.release();
        await waitFor(
          () => sseA!.events.some((ev) => ev.event === 'sync' && ev.id === peerIssueSeq),
          2_000,
          10,
        );
        const seqsA = sseA.events.filter((ev) => ev.event === 'sync' && ev.id !== null).map((ev) => ev.id!);
        assert.ok(seqsA.indexOf(coldSeq) !== -1 && seqsA.indexOf(coldSeq) < seqsA.indexOf(peerIssueSeq));
      } finally {
        holdGitStatus = false;
        for (const h of heldProbes.splice(0)) h.release();
        await sseA?.close();
        await sseB?.close();
        t.mock.restoreAll();
        syncBuiltinESMExports();
        await stack.cleanup();
      }
    });

    it('keeps core.fsmonitor=false while enabling core.untrackedCache=keep and blocks symlinks in readFastGitHeadBasisSync', () => {
      const prefixArgs = buildHardenedGitPrefixArgs();
      assert.ok(prefixArgs.includes('core.fsmonitor=false'), 'must keep core.fsmonitor=false security hardening');
      assert.ok(prefixArgs.includes('core.untrackedCache=keep'), 'must allow read-only untrackedCache reuse');

      const dir = trackTmp('leaf-i5270-fast-head-');
      const repo = path.join(dir, 'repo');
      fs.mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      fs.writeFileSync(path.join(repo, 'a.txt'), 'ok\n', 'utf8');
      runGit(repo, ['add', 'a.txt']);
      runGit(repo, ['commit', '-m', 'init']);
      const sha = runGit(repo, ['rev-parse', 'HEAD']);

      assert.deepEqual(readFastGitHeadBasisSync(repo), { branch: 'main', headSha: sha });

      // Pack refs and verify packed-refs fallback resolves headSha after loose ref removal
      runGit(repo, ['pack-refs', '--all']);
      assert.deepEqual(readFastGitHeadBasisSync(repo), { branch: 'main', headSha: sha });

      // Symlinked .git must be rejected (fail closed to null)
      const symlinkRepo = path.join(dir, 'symlink-repo');
      fs.mkdirSync(symlinkRepo, { recursive: true });
      fs.symlinkSync(path.join(repo, '.git'), path.join(symlinkRepo, '.git'));
      assert.equal(readFastGitHeadBasisSync(symlinkRepo), null);
    });
  });
});
