import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  clearLiveActorContextTelemetry,
  flushLiveActorContextTelemetry,
  hasLiveActorContextTelemetryInMemory,
  markLiveActorContextTelemetrySettled,
  normalizeLiveTelemetryDbPath,
  readLiveActorContextTelemetry,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
  resolveLiveTelemetrySidecarDir,
  resolveSqliteDbFilePath,
  sweepLiveActorContextTelemetrySidecars,
  sweepLiveActorContextTelemetrySidecarsAsync,
} from '../src/index.ts';

describe('@leaf/store live-context-telemetry sidecar sweep', () => {
  it('sweeps expired live-context-telemetry sidecars, corrupt files, and stale .json.tmp.* crash leftovers via directory sweep and controlled read auto-sweep', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-telemetry-sweep-'));
    const dbPath = path.join(dir, 'state.db');
    fs.writeFileSync(dbPath, '', 'utf8');
    const now = Date.now();
    const oldTs = now - 48 * 60 * 60 * 1000;
    resetLiveActorContextTelemetryMemoryForTests();
    try {
      for (const id of ['w-live-1', 'w-live-2', 'w-live-3']) {
        recordLiveActorContextTelemetry({
          actorId: id,
          dbPath,
          contextTokens: 42_000,
          contextWindowTokens: 200_000,
          turnId: `t-${id}`,
          nowMs: oldTs,
          env: {},
        });
        markLiveActorContextTelemetrySettled({ actorId: id, dbPath, turnId: `t-${id}`, env: {} });
      }
      recordLiveActorContextTelemetry({
        actorId: 'w-live-fresh',
        dbPath,
        contextTokens: 88_500,
        contextWindowTokens: 200_000,
        turnId: 't-fresh',
        nowMs: now,
        env: {},
      });
      await flushLiveActorContextTelemetry();

      const sidecarDir = resolveLiveTelemetrySidecarDir(dbPath)!;
      const staleTmp = path.join(sidecarDir, 'deadbeef0000000000000000.json.tmp.99999.aabbccdd');
      const corruptJson = path.join(sidecarDir, 'badcafe00000000000000000.json');
      fs.writeFileSync(staleTmp, '{"partial":true', 'utf8');
      fs.utimesSync(staleTmp, new Date(oldTs), new Date(oldTs));
      fs.writeFileSync(corruptJson, '{not-json', 'utf8');

      const dry = sweepLiveActorContextTelemetrySidecars(dbPath, { nowMs: now, dryRun: true, env: {} });
      assert.equal(dry.removedExpired, 3);
      assert.equal(dry.removedTmp, 1);
      assert.equal(dry.removedCorrupt, 1);
      assert.equal(dry.kept, 1);

      const swept = await sweepLiveActorContextTelemetrySidecarsAsync(dbPath, { nowMs: now, env: {} });
      assert.equal(swept.removedExpired, 3);
      assert.equal(swept.removedTmp, 1);
      assert.equal(swept.removedCorrupt, 1);
      assert.equal(swept.kept, 1);
      assert.equal(fs.readdirSync(sidecarDir).length, 1);
      assert.equal(readLiveActorContextTelemetry('w-live-fresh', dbPath, { nowMs: now, env: {} })?.contextTokens, 88_500);

      // Verify controlled background sweep on readLiveActorContextTelemetry cleans another actor's stale files
      resetLiveActorContextTelemetryMemoryForTests();
      const orphanTmp = path.join(sidecarDir, 'orphan000000000000000000.json.tmp.88888.11223344');
      fs.writeFileSync(orphanTmp, '{}', 'utf8');
      fs.utimesSync(orphanTmp, new Date(oldTs), new Date(oldTs));
      readLiveActorContextTelemetry('w-unrelated', dbPath, { nowMs: now, env: {} });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(fs.existsSync(orphanTmp), false, 'controlled read auto-sweep must remove stale .json.tmp.*');
    } finally {
      resetLiveActorContextTelemetryMemoryForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('canonicalizes symlinked db paths so PRAGMA database_list writes and symlinked reads share one in-memory entry', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-telemetry-symlink-'));
    const realDir = path.join(baseDir, 'real-ws');
    const linkDir = path.join(baseDir, 'link-ws');
    fs.mkdirSync(realDir, { recursive: true });
    fs.symlinkSync(realDir, linkDir, 'dir');

    const symlinkDbPath = path.join(linkDir, 'state.db');
    const realDbPath = path.join(fs.realpathSync(realDir), 'state.db');
    const db = new DatabaseSync(symlinkDbPath);
    const now = Date.now();
    const noDiskEnv: NodeJS.ProcessEnv = { LEAF_LIVE_TELEMETRY_DISK: '0' };
    resetLiveActorContextTelemetryMemoryForTests();
    try {
      const pragmaDbPath = resolveSqliteDbFilePath(db);
      assert.ok(pragmaDbPath, 'resolveSqliteDbFilePath must resolve opened file DB');
      assert.equal(normalizeLiveTelemetryDbPath(symlinkDbPath), realDbPath);
      assert.equal(normalizeLiveTelemetryDbPath(pragmaDbPath), realDbPath);
      assert.equal(
        resolveLiveTelemetrySidecarDir(symlinkDbPath),
        resolveLiveTelemetrySidecarDir(pragmaDbPath),
      );

      // Record using SQLite PRAGMA database_list path; read immediately via symlinked config path without disk I/O.
      const recorded = recordLiveActorContextTelemetry({
        actorId: 'w-symlink-remote',
        dbPath: pragmaDbPath,
        contextTokens: 64_500,
        contextWindowTokens: 200_000,
        turnId: 'turn-sym-1',
        nowMs: now,
        env: noDiskEnv,
      });
      assert.ok(recorded);
      assert.equal(hasLiveActorContextTelemetryInMemory('w-symlink-remote', symlinkDbPath), true);
      const viaSymlink = readLiveActorContextTelemetry('w-symlink-remote', symlinkDbPath, {
        db,
        nowMs: now,
        readDisk: false,
        skipAutoSweep: true,
        env: noDiskEnv,
      });
      assert.equal(viaSymlink?.contextTokens, 64_500);
      assert.equal(viaSymlink?.contextWindowTokens, 200_000);

      // Settle via symlinked path and observe settled flag via PRAGMA path.
      markLiveActorContextTelemetrySettled({
        actorId: 'w-symlink-remote',
        dbPath: symlinkDbPath,
        turnId: 'turn-sym-1',
        env: noDiskEnv,
      });
      const settledViaPragma = readLiveActorContextTelemetry('w-symlink-remote', pragmaDbPath, {
        db,
        nowMs: now,
        readDisk: false,
        skipAutoSweep: true,
        env: noDiskEnv,
      });
      assert.equal(settledViaPragma?.settled, true);

      // Clear via symlinked path and confirm PRAGMA path observes removal.
      clearLiveActorContextTelemetry({
        actorId: 'w-symlink-remote',
        dbPath: symlinkDbPath,
        turnId: 'turn-sym-1',
        env: noDiskEnv,
      });
      assert.equal(hasLiveActorContextTelemetryInMemory('w-symlink-remote', pragmaDbPath), false);
      assert.equal(
        readLiveActorContextTelemetry('w-symlink-remote', pragmaDbPath, {
          db,
          nowMs: now,
          readDisk: false,
          skipAutoSweep: true,
          env: noDiskEnv,
        }),
        null,
      );

      // Non-existent db paths (single-level and nested) under a symlinked ancestor also canonicalize identically.
      const pendingSingleViaLink = path.join(linkDir, 'not-created-yet.db');
      const pendingSingleReal = path.join(fs.realpathSync(realDir), 'not-created-yet.db');
      assert.equal(normalizeLiveTelemetryDbPath(pendingSingleViaLink), pendingSingleReal);

      const pendingNestedViaLink = path.join(linkDir, 'nested-new', 'dir', 'state.db');
      const pendingNestedReal = path.join(fs.realpathSync(realDir), 'nested-new', 'dir', 'state.db');
      assert.equal(normalizeLiveTelemetryDbPath(pendingNestedViaLink), pendingNestedReal);
      assert.equal(normalizeLiveTelemetryDbPath(':memory:'), '');
      assert.equal(normalizeLiveTelemetryDbPath('file::memory:'), '');
    } finally {
      resetLiveActorContextTelemetryMemoryForTests();
      db.close();
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
