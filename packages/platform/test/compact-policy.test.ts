import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_COMPACT_AT_TOKENS,
  PolicyStore,
  flushLiveActorContextTelemetry,
  markLiveActorContextTelemetrySettled,
  readLiveActorContextTelemetry,
  readRuntimeCompactAtTokens,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
  resolveCompactThresholds,
  resolveLiveTelemetrySidecarDir,
  resolveRuntimeCompactAtTokens,
  sweepLiveActorContextTelemetrySidecars,
  sweepLiveActorContextTelemetrySidecarsAsync,
} from '../src/index.ts';

describe('@leaf/platform compact-policy single source of truth', () => {
  it('exports DEFAULT_COMPACT_AT_TOKENS = 200_000 and handles numeric / empty overloads', () => {
    assert.equal(DEFAULT_COMPACT_AT_TOKENS, 200_000);
    assert.equal(readRuntimeCompactAtTokens, resolveRuntimeCompactAtTokens);
    assert.equal(resolveRuntimeCompactAtTokens(), 200_000);
    assert.equal(resolveRuntimeCompactAtTokens(145_000.9), 145_000);
    assert.equal(resolveRuntimeCompactAtTokens(3_999), 200_000);
    assert.equal(resolveRuntimeCompactAtTokens(Number.NaN), 200_000);
  });

  it('enforces Tier-0 precedence (explicit > policy.json > settings.json > LEAF_COMPACT_AT_TOKENS > 200_000) and hot-reloads edits', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-compact-policy-'));
    try {
      const dbPath = path.join(dir, 'state.db');
      const settingsPath = path.join(dir, 'settings.json');
      const env: NodeJS.ProcessEnv = { LEAF_COMPACT_AT_TOKENS: '165000' };

      // 1. Default when env is empty and no files exist
      assert.equal(resolveRuntimeCompactAtTokens({ dbPath, env: {} }), 200_000);

      // 2. Env fallback
      assert.equal(resolveRuntimeCompactAtTokens({ dbPath, env }), 165_000);

      // 3. settings.json (compactTrigger, then compactAtTokens) overrides env
      fs.writeFileSync(settingsPath, JSON.stringify({ compactTrigger: '172000' }), 'utf8');
      assert.equal(resolveRuntimeCompactAtTokens({ dbPath, env }), 172_000);
      fs.writeFileSync(settingsPath, JSON.stringify({ compactAtTokens: 180_000, compactTrigger: 172_000 }), 'utf8');
      assert.equal(resolveRuntimeCompactAtTokens({ dbPath, env }), 180_000);

      // 4. policy.json overrides settings.json and hot-reloads immediately without 250ms staleness
      const policyStore = new PolicyStore({ dbPath, env });
      policyStore.update({ compactAtTokens: 140_000 }, { actorId: 'root' });
      assert.equal(resolveRuntimeCompactAtTokens({ dbPath, env }), 140_000);
      policyStore.update({ compactAtTokens: 155_000 }, { actorId: 'root' });
      assert.equal(resolveRuntimeCompactAtTokens({ dbPath, env }), 155_000);

      // 5. Explicit override (`explicit` or `compactAtTokens`) wins over policy.json
      assert.equal(resolveRuntimeCompactAtTokens({ explicit: 120_000, dbPath, env }), 120_000);
      assert.equal(resolveRuntimeCompactAtTokens({ compactAtTokens: 125_000, dbPath, env }), 125_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards against polluted production paths during test runs and falls back to isolated dbPath directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-compact-policy-guard-'));
    try {
      const dbPath = path.join(dir, 'state.db');
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ compactAtTokens: 148_000 }), 'utf8');
      const pollutedEnv: NodeJS.ProcessEnv = {
        NODE_TEST_CONTEXT: 'child-v8',
        LEAF_DATA_DIR: '/var/lib/leaf/v4',
        LEAF_POLICY_FILE: '/var/lib/leaf/v4/policy.json',
        LEAF_SETTINGS_PATH: '/var/lib/leaf/v4/settings.json',
      };
      assert.equal(resolveRuntimeCompactAtTokens({ dbPath, env: pollutedEnv }), 148_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits policy.reload_warning on malformed regular policy.json while staying silent on symlink/device paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-compact-policy-warn-'));
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    let capturedStderr = '';
    process.stderr.write = ((chunk: string | Uint8Array) => {
      capturedStderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stderr.write;

    try {
      const dbPath = path.join(dir, 'state.db');

      // 1. Symlink / /dev/null non-regular policy path -> silent fallback, zero warnings
      const symlinkPolicy = path.join(dir, 'symlink-policy.json');
      fs.symlinkSync('/dev/null', symlinkPolicy);
      assert.equal(
        resolveRuntimeCompactAtTokens({ policyFilePath: symlinkPolicy, dbPath, env: {} }),
        DEFAULT_COMPACT_AT_TOKENS,
      );
      assert.equal(capturedStderr, '', `Expected zero stderr warnings for symlink/device policy path, got: ${capturedStderr}`);

      // 2. Direct /dev/null path (character device) -> silent fallback, zero warnings
      if (fs.existsSync('/dev/null')) {
        assert.equal(
          resolveRuntimeCompactAtTokens({ policyFilePath: '/dev/null', dbPath, env: {} }),
          DEFAULT_COMPACT_AT_TOKENS,
        );
        assert.equal(capturedStderr, '', `Expected zero stderr warnings for /dev/null policy path, got: ${capturedStderr}`);
      }

      // 3. Regular readable policy.json with corrupt JSON -> MUST emit policy.reload_warning diagnostic
      const corruptPolicy = path.join(dir, 'corrupt-policy.json');
      fs.writeFileSync(corruptPolicy, '{ not valid json', 'utf8');
      assert.equal(
        resolveRuntimeCompactAtTokens({ policyFilePath: corruptPolicy, dbPath, env: {} }),
        DEFAULT_COMPACT_AT_TOKENS,
      );
      assert.match(
        capturedStderr,
        /"event":"policy\.reload_warning"/,
        `Expected policy.reload_warning on stderr for corrupt regular policy.json, got: ${capturedStderr}`,
      );
    } finally {
      process.stderr.write = origStderrWrite;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves settings.json from LEAF_DATA_DIR and LEAF_STATE_DB when dbPath is omitted and exports canonical resolveCompactThresholds T100', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-compact-env-settings-'));
    try {
      const dbPath = path.join(dir, 'state.db');
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ compactAtTokens: 150_000 }), 'utf8');

      assert.equal(resolveRuntimeCompactAtTokens({ env: { LEAF_DATA_DIR: dir } }), 150_000);
      assert.equal(resolveRuntimeCompactAtTokens({ env: { LEAF_STATE_DB: dbPath } }), 150_000);
      assert.equal(resolveRuntimeCompactAtTokens({ dbPath, env: {} }), 150_000);
      assert.equal(
        resolveRuntimeCompactAtTokens({ env: { LEAF_DATA_DIR: dir } }),
        resolveRuntimeCompactAtTokens({ dbPath, env: { LEAF_DATA_DIR: dir } }),
      );

      // Canonical T100 clamping for 200k and 128k model windows
      assert.equal(
        resolveCompactThresholds({ contextWindowTokens: 200_000, compactAtTokens: 200_000 }).auto100Tokens,
        157_232,
      );
      assert.equal(
        resolveCompactThresholds({ contextWindowTokens: 128_000, compactAtTokens: 200_000 }).auto100Tokens,
        85_232,
      );
      assert.equal(
        resolveCompactThresholds({ contextWindowTokens: null, compactAtTokens: 150_000 }).auto100Tokens,
        150_000,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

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
