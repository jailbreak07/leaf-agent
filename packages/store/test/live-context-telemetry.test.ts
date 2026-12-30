import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  flushLiveActorContextTelemetry,
  markLiveActorContextTelemetrySettled,
  readLiveActorContextTelemetry,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
  resolveLiveTelemetrySidecarDir,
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
});
