import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import {
  SPEND_WINDOWS,
  buildMonitorSpendAsync,
  clearMonitorSpendCache,
} from '../src/routes/monitor-spend.ts';
import {
  clearCliModelsCacheForTests,
  discoveryCliSummary,
  readRecentCliProbeSnapshot,
  readSharedShortCliProbeCache,
  resolveCliModelsCatalog,
  writeSharedShortCliProbeCache,
} from '../src/routes/onboarding-cli-models.ts';
import { withUploadQuota } from '../src/routes/upload-quota.ts';

describe('gateway spend cache compactness, upload-quota FD cleanup & CLI probe cache bounds', () => {
  it('preserves exact monitor-spend projections across windows and large token counts with compact storage', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-spend-compact-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    kdb.raw.exec('BEGIN');
    kdb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, project_id, issue_id, status, updated_at)
         VALUES ('a1', 'root', 'Root', 'p1', 'T1', 'running', ?)`,
      )
      .run(now);
    const insMsg = kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, cost_cents, created_at, meta)
       VALUES (?, 'a1', ?, 'assistant', 'assistant', ?, ?, ?)`,
    );
    // Spread across 35 days including an overflow (> 2^32) token value
    for (let i = 1; i <= 500; i += 1) {
      const ts = now - i * 3_600_000 * 2;
      const billed = i % 2 === 0;
      const meta = billed
        ? JSON.stringify({
            model: 'claude-sonnet-4',
            inputTokens: i === 2 ? 5_000_000_000 : 1_000,
            cacheReadTokens: 200,
            outputTokens: 100,
            issueId: `T${(i % 10) + 1}`,
          })
        : JSON.stringify({
            model: 'gpt-5',
            inputTokens: 500,
            outputTokens: 50,
            subscriptionEstimatedCents: 3,
          });
      insMsg.run(`m-${i}`, `t-${i}`, billed ? 4 : 0, ts, meta);
    }
    kdb.raw.exec('COMMIT');

    const hot = new GatewayRoStore({ dbPath, tracesDir: dir });
    const cold = new GatewayRoStore({ dbPath, tracesDir: dir });
    t.after(() => {
      clearMonitorSpendCache(hot.db);
      clearMonitorSpendCache(cold.db);
      hot.close();
      cold.close();
    });

    for (const winId of ['all', '30d', '7d', '24h'] as const) {
      const spec = SPEND_WINDOWS.get(winId)!;
      const hotRes = await buildMonitorSpendAsync(hot, spec, now);
      clearMonitorSpendCache(cold.db);
      const coldRes = await buildMonitorSpendAsync(cold, spec, now);
      assert.deepStrictEqual(hotRes, coldRes, `window ${winId} must match cold build identically`);
    }
    const allRes = await buildMonitorSpendAsync(hot, SPEND_WINDOWS.get('all')!, now);
    assert.ok(allRes.tokens.inputTokens >= 5_000_000_000, 'must preserve > 2^32 token counts losslessly');
  });

  it('closes inferred read-only state.db handle in upload-quota reclaim even when directory traversal fails', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-quota-fd-'));
    const uploadsRoot = path.join(dir, 'uploads');
    const filesDir = path.join(uploadsRoot, 'files');
    const lockedSubdir = path.join(uploadsRoot, 'locked-sub');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(lockedSubdir, { recursive: true });
    const stateDbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(stateDbPath);
    kdb.close();

    // Create a large existing file so quota reclaim triggers
    const oldFile = path.join(filesDir, '11111111-1111-4111-8111-111111111111.txt');
    const oldMeta = path.join(filesDir, '11111111-1111-4111-8111-111111111111.meta.json');
    fs.writeFileSync(oldFile, Buffer.alloc(1024, 65));
    fs.writeFileSync(oldMeta, '{}');
    const oldTime = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(oldFile, oldTime, oldTime);
    fs.utimesSync(oldMeta, oldTime, oldTime);

    t.after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const prevEnvDb = process.env.LEAF_STATE_DB;
    process.env.LEAF_STATE_DB = stateDbPath;
    t.after(() => {
      if (prevEnvDb === undefined) delete process.env.LEAF_STATE_DB;
      else process.env.LEAF_STATE_DB = prevEnvDb;
    });

    const countOpenDbFds = (): number => {
      try {
        const fdDir = '/proc/self/fd';
        let count = 0;
        for (const entry of fs.readdirSync(fdDir)) {
          try {
            const target = fs.readlinkSync(path.join(fdDir, entry));
            if (target.startsWith(stateDbPath)) count += 1;
          } catch {
            // ignore closed fd race
          }
        }
        return count;
      } catch {
        return -1;
      }
    };

    const beforeFds = countOpenDbFds();
    // Inject a synchronous error inside reclaim() right after inferReferenceVerifier() opens state.db
    const origJoin = path.join;
    let sawReclaimFilesJoin = false;
    t.mock.method(path, 'join', (...segments: string[]) => {
      if (segments.length === 2 && segments[0] === path.resolve(uploadsRoot) && segments[1] === 'files') {
        sawReclaimFilesJoin = true;
        throw new Error('simulated_reclaim_failure');
      }
      return origJoin(...segments);
    });

    await assert.rejects(
      () =>
        withUploadQuota(
          uploadsRoot,
          512,
          '22222222-2222-4222-8222-222222222222',
          new Set(['.txt']),
          async () => 256,
          async () => 256,
          { activeGraceMs: 0, draftGraceMs: 0 },
        ),
      /simulated_reclaim_failure/,
    );
    assert.equal(sawReclaimFilesJoin, true);
    if (beforeFds >= 0) {
      assert.equal(countOpenDbFds(), beforeFds, 'inferred SQLite DB FDs must not leak when reclaim throws');
    }
  });

  it('sweeps expired entries on read and enforces bounded LRU caps on CLI model probe caches', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cli-cache-bounds-'));
    t.after(() => {
      clearCliModelsCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    let nowMs = 1_700_000_000_000;
    let probeCalls = 0;
    const prober = async (req: { cliId: string; workspaceDir: string }) => {
      probeCalls += 1;
      return {
        ok: true,
        cliId: req.cliId as 'cli-codex',
        source: 'live' as const,
        authState: 'authenticated' as const,
        installationState: 'available' as const,
        models: [{ id: `model-${probeCalls}`, source: 'live' as const, isDefault: true }],
        defaultModel: `model-${probeCalls}`,
      };
    };

    // Populate 140 distinct workspace keys to exceed the 128-entry LRU cap.
    const dirs: string[] = [];
    for (let i = 0; i < 140; i += 1) {
      const ws = path.join(dir, `ws-${i}`);
      fs.mkdirSync(ws, { recursive: true });
      dirs.push(ws);
      await resolveCliModelsCatalog({
        cliId: 'cli-codex',
        workspaceDir: ws,
        probeCliModels: prober,
        useDiskCache: false,
        now: () => nowMs,
        ttlMs: 60_000,
      });
    }
    const callsAfterSeed = probeCalls;
    assert.equal(callsAfterSeed, 140);

    // Most recent workspace is still cached (LRU hit -> no new probe call).
    const recentHit = await resolveCliModelsCatalog({
      cliId: 'cli-codex',
      workspaceDir: dirs[139]!,
      probeCliModels: prober,
      useDiskCache: false,
      now: () => nowMs,
      ttlMs: 60_000,
    });
    assert.equal(recentHit.cached, true);
    assert.equal(probeCalls, callsAfterSeed);

    // Oldest workspace (ws-0) was evicted by the 128-entry cap (miss -> triggers probe).
    const oldestMiss = await resolveCliModelsCatalog({
      cliId: 'cli-codex',
      workspaceDir: dirs[0]!,
      probeCliModels: prober,
      useDiskCache: false,
      now: () => nowMs,
      ttlMs: 60_000,
    });
    assert.equal(oldestMiss.cached, false);
    assert.equal(probeCalls, callsAfterSeed + 1);

    // Expired entries are deleted cleanly on readRecentCliProbeSnapshot & discoveryCliSummary
    nowMs = Date.now() - 10_000;
    await resolveCliModelsCatalog({
      cliId: 'cli-claude-code',
      workspaceDir: dirs[1]!,
      probeCliModels: prober,
      useDiskCache: false,
      now: () => nowMs,
      ttlMs: 1_000,
    });
    const fakeCtx = { probeCliModels: prober, env: { HOME: dir } } as unknown as Parameters<typeof readRecentCliProbeSnapshot>[0];
    assert.equal(readRecentCliProbeSnapshot(fakeCtx, 'cli-claude-code'), null);
    assert.deepEqual(discoveryCliSummary(fakeCtx, dirs[1]!), []);

    // Shared short probe cache also caps at 128 entries and deletes expired entries.
    const bins: string[] = [];
    for (let i = 0; i < 135; i += 1) {
      const bin = path.join(dir, `agy-bin-${i}`);
      fs.writeFileSync(bin, `#!/bin/sh\necho ${i}\n`);
      bins.push(bin);
      writeSharedShortCliProbeCache({
        cliId: 'cli-antigravity',
        binaryPath: bin,
        env: { HOME: dir },
        authState: 'authenticated',
        models: [{ id: `m-${i}`, source: 'live', isDefault: true }],
        now: () => 1_800_000_000_000,
        ttlMs: 30_000,
      });
    }
    assert.equal(
      readSharedShortCliProbeCache({
        cliId: 'cli-antigravity',
        binaryPath: bins[0]!,
        env: { HOME: dir },
        now: () => 1_800_000_000_000,
      }),
      null,
      'oldest shared short probe entry should be evicted by 128 cap',
    );
    assert.ok(
      readSharedShortCliProbeCache({
        cliId: 'cli-antigravity',
        binaryPath: bins[134]!,
        env: { HOME: dir },
        now: () => 1_800_000_000_000,
      }),
      'newest shared short probe entry should remain cached',
    );
  });
});
