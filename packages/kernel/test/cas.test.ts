import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { zstdDecompressSync } from 'node:zlib';
import { describe, it } from 'node:test';
import {
  CAS_CODEC,
  DEFAULT_UNREFERENCED_BLOB_GRACE_MS,
  EXPIRED_TOOL_PLACEHOLDER,
  getTraceBlobPath,
  openKernelDb,
  openReadOnlyDb,
  putTrace,
  readTrace,
  readTraceText,
  runCasGcAsync,
  SWEEP_EXPIRED_TRACE_INDEX_SQL,
  writeTraceBlobAtomic,
} from '../src/index.ts';
import { writeTraceBlobAtomicAsync, zstdCompressBoundedAsync } from '../src/store/cas.ts';
import { makeTmpDir } from './helpers.ts';
import { listTraceTurns, readTraceTurn, resolveCatEntry, TRACE_TEXT_REF, TraceUnavailableError } from '../../store/src/index.ts';

describe('CAS zstd cold trace store & Mark-and-Sweep GC', () => {
  it('keeps the default unreferenced grace longer than the maximum turn window', () => {
    assert.ok(DEFAULT_UNREFERENCED_BLOB_GRACE_MS >= 4 * 60 * 60_000);
  });

  it('runCasGcAsync protects live writers and only sweeps abandoned partials after grace', async t => {
      const gc = runCasGcAsync;
      const dir = makeTmpDir();
      const db = openKernelDb(path.join(dir, 'state.db'));
      t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
      const tracesDir = path.join(dir, 'traces');
      const shard = path.join(tracesDir, 'aa');
      fs.mkdirSync(shard, { recursive: true });
      const writer = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
      t.after(() => { if (!writer.stdin.writableEnded) writer.stdin.end(); });
      await once(writer, 'spawn');
      const partial = path.join(shard, `${'a'.repeat(64)}.zst.tmp.${writer.pid}.abcdef`);
      fs.writeFileSync(partial, 'partial');
      const now = Date.now();
      const later = now + 11 * 60_000;
      assert.equal((await gc(db, tracesDir, { now: later })).sweptTmpFiles, 0);
      assert.equal(fs.existsSync(partial), true);

      const exited = once(writer, 'exit');
      writer.stdin.end();
      await exited;
      assert.equal((await gc(db, tracesDir, { now: now + 9 * 60_000 })).sweptTmpFiles, 0);
      assert.equal((await gc(db, tracesDir, { now: later, dryRun: true })).sweptTmpFiles, 1);
      assert.equal((await gc(db, tracesDir, { now: later })).sweptTmpFiles, 1);
      assert.equal(fs.existsSync(partial), false);
    });

  it('removes a partial trace on write failure even while its PID stays alive', t => {
    const dir = makeTmpDir();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const write = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (file: string) => {
      write(file, 'partial');
      throw new Error('disk full');
    });
    assert.throws(() => writeTraceBlobAtomic(dir, 'trace'), /disk full/);
    assert.ok(!fs.readdirSync(dir, { recursive: true }).some(name => name.includes('.tmp.')));
  });

  it('stores zstd-compressed blobs at traces/<prefix>/<sha256>.zst with deduplication and cold reads', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const db = openKernelDb(dbPath);
    const ro = openReadOnlyDb(dbPath);

    try {
      const payload = 'hello leaf-vnext zstd content '.repeat(200);
      const now = 1_700_000_000_000;

      const r1 = putTrace(db, tracesDir, 'tool1', payload, { retentionDays: 14, now });
      assert.equal(r1.codec, CAS_CODEC);
      assert.equal(r1.deduplicated, false);
      assert.ok(r1.compressedBytes < r1.bytes, 'zstd should compress repetitive payload');
      assert.equal(r1.blobPath, getTraceBlobPath(tracesDir, r1.sha256));
      assert.ok(fs.existsSync(r1.blobPath));

      // Duplicate content under another tool ID deduplicates on disk
      const r2 = putTrace(db, tracesDir, 'tool2', payload, { retentionDays: 14, now });
      assert.equal(r2.sha256, r1.sha256);
      assert.equal(r2.deduplicated, true);

      // Cold read works on both KernelDb and ReadOnly DatabaseSync
      const read1 = readTrace(ro, tracesDir, 'tool1', now + 1000);
      assert.equal(read1.hit, true);
      assert.equal(read1.content, payload);
      assert.equal(readTraceText(db, tracesDir, 'tool2', now + 1000), payload);
    } finally {
      ro.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('silently returns fixed placeholder when toolN is expired, missing, or blob purged (no throw, no warn)', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');
    const origWarn = console.warn;
    let warnCalls = 0;
    console.warn = () => {
      warnCalls += 1;
    };

    try {
      const now = 1_700_000_000_000;
      const put = putTrace(db, tracesDir, 'tool10', 'ephemeral output', {
        expiresAt: now + 5_000,
        now,
      });

      // 1. Expired timestamp
      const expired = readTrace(db, tracesDir, 'tool10', now + 10_000);
      assert.equal(expired.hit, false);
      assert.equal(expired.content, EXPIRED_TOOL_PLACEHOLDER);
      assert.equal(expired.reason, 'expired');

      // 2. Missing index ID
      const missingIdx = readTrace(db, tracesDir, 'tool9999', now);
      assert.equal(missingIdx.hit, false);
      assert.equal(missingIdx.content, EXPIRED_TOOL_PLACEHOLDER);
      assert.equal(missingIdx.reason, 'missing_index');

      // 3. Blob file deleted on disk even though index row is still within retention
      fs.unlinkSync(put.blobPath);
      const missingBlob = readTrace(db, tracesDir, 'tool10', now + 1_000);
      assert.equal(missingBlob.hit, false);
      assert.equal(missingBlob.content, EXPIRED_TOOL_PLACEHOLDER);
      assert.equal(missingBlob.reason, 'missing_blob');

      assert.equal(warnCalls, 0, 'readTrace must never log console.warn');
    } finally {
      console.warn = origWarn;
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Mark-and-Sweep GC preserves active view_entries, pinned, and unexpired traces while sweeping expired blobs', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');

    try {
      const t0 = 1_700_000_000_000;
      const gcNow = t0 + 20 * 86_400_000; // +20 days

      // 1. Expired & unreferenced -> should be swept
      const expired = putTrace(db, tracesDir, 'tool_expired', 'old unreferenced content', {
        retentionDays: 14,
        now: t0,
      });

      // 2. Expired BUT referenced by active view_entries -> MUST be preserved
      const activeRef = putTrace(db, tracesDir, 'tool_active_view', 'still in active context', {
        retentionDays: 14,
        now: t0,
      });
      db.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
           VALUES ('a1', 'tool_active_view', 'tool', 1, 1, 10, 'tool_active_view', ?, ?)`,
        )
        .run(t0, t0);

      // 3. Expired & referenced ONLY by inactive view_entries -> should be swept
      const inactiveRef = putTrace(db, tracesDir, 'tool_inactive_view', 'compacted away output', {
        retentionDays: 14,
        now: t0,
      });
      db.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
           VALUES ('a1', 'tool_inactive_view', 'tool', 0, 0, 10, 'tool_inactive_view', ?, ?)`,
        )
        .run(t0, t0);

      // 4. Pinned trace -> MUST be preserved
      const pinned = putTrace(db, tracesDir, 'tool_pinned', 'permanent pinned artifact', {
        pinned: true,
        now: t0,
      });

      // 5. Unexpired trace -> MUST be preserved
      const fresh = putTrace(db, tracesDir, 'tool_fresh', 'fresh within 30d window', {
        retentionDays: 30,
        now: t0,
      });

      // Align disk mtime with synthetic creation timestamp t0 so unreferencedBlobGraceMs evaluates against t0 -> gcNow
      for (const tr of [expired, activeRef, inactiveRef, pinned, fresh]) {
        fs.utimesSync(tr.blobPath, t0 / 1000, t0 / 1000);
      }

      // Dry run first
      const dryStats = await runCasGcAsync(db, tracesDir, { now: gcNow, dryRun: true });
      assert.equal(dryStats.dryRun, true);
      assert.equal(dryStats.sweptIndexRows, 2);
      assert.equal(dryStats.sweptBlobFiles, 2);
      assert.equal(dryStats.keptIndexRows, 3);
      assert.ok(fs.existsSync(expired.blobPath), 'dryRun must not delete blobs');

      // Real GC run
      const stats = await runCasGcAsync(db, tracesDir, { now: gcNow, dryRun: false });
      assert.equal(stats.dryRun, false);
      assert.equal(stats.sweptIndexRows, 2);
      assert.equal(stats.sweptBlobFiles, 2);
      assert.equal(stats.keptIndexRows, 3);
      assert.equal(stats.keptBlobFiles, 3);
      assert.ok(stats.freedBytes > 0);

      assert.equal(fs.existsSync(expired.blobPath), false);
      assert.equal(fs.existsSync(inactiveRef.blobPath), false);
      assert.equal(fs.existsSync(activeRef.blobPath), true);
      assert.equal(fs.existsSync(pinned.blobPath), true);
      assert.equal(fs.existsSync(fresh.blobPath), true);

      // Swept tool silently returns placeholder
      assert.equal(readTraceText(db, tracesDir, 'tool_expired', gcNow), EXPIRED_TOOL_PLACEHOLDER);
      // Pinned and fresh return original content
      assert.equal(readTraceText(db, tracesDir, 'tool_pinned', gcNow), 'permanent pinned artifact');
      assert.equal(readTraceText(db, tracesDir, 'tool_fresh', gcNow), 'fresh within 30d window');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writeTraceBlobAtomicAsync matches sync parity, redacts secrets, deduplicates, and keeps event loop responsive under concurrent zstd load', async (t) => {
    const dir = makeTmpDir();
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true, mode: 0o755 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tracesDir, 0o755);
    }

    try {
      const smallPayload = JSON.stringify({
        step: 1,
        secret: 'sk-or-v1-' + '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      });
      const asyncSmall = await writeTraceBlobAtomicAsync(tracesDir, smallPayload, 1_750_000_000_000);
      const syncSmall = writeTraceBlobAtomic(tracesDir, smallPayload, 1_750_000_000_001);
      assert.equal(asyncSmall.sha256, syncSmall.sha256);
      assert.equal(asyncSmall.bytes, syncSmall.bytes);
      assert.equal(asyncSmall.deduplicated, false);
      assert.equal(syncSmall.deduplicated, true);
      const diskText = zstdDecompressSync(fs.readFileSync(asyncSmall.blobPath)).toString('utf8');
      assert.equal(diskText.includes('sk-or-v1-' + '0123456789abcdef'), false);
      assert.ok(diskText.includes('[REDACTED]'));
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(tracesDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(asyncSmall.blobPath).mode & 0o777, 0o600);
      }

      // Verify deduplication mtime refresh in async path
      const oldSec = Math.floor((Date.now() - 2 * 60 * 60_000) / 1000);
      fs.utimesSync(asyncSmall.blobPath, oldSec, oldSec);
      const nowRefresh = Date.now();
      const dedupHit = await writeTraceBlobAtomicAsync(tracesDir, smallPayload, nowRefresh);
      assert.equal(dedupHit.deduplicated, true);
      assert.ok(fs.statSync(asyncSmall.blobPath).mtimeMs >= nowRefresh - 2_000);

      // Verify bounded async zstd compression parity and event-loop responsiveness under 12x 1 MiB concurrent blobs
      const payloads = Array.from({ length: 12 }, (_, idx) => {
        const chunk = `step-${idx}-${'0123456789abcdef'.repeat(40)}-${idx * 7919}\n`;
        return Buffer.from(chunk.repeat(1600), 'utf8'); // ~1 MiB each
      });
      let maxTickGapMs = 0;
      let lastTick = performance.now();
      let tickCount = 0;
      const ticker = setInterval(() => {
        const cur = performance.now();
        maxTickGapMs = Math.max(maxTickGapMs, cur - lastTick);
        lastTick = cur;
        tickCount += 1;
      }, 5);
      const t0 = performance.now();
      const blobs = await Promise.all(
        payloads.map((buf) => writeTraceBlobAtomicAsync(tracesDir, buf)),
      );
      const elapsedMs = performance.now() - t0;
      clearInterval(ticker);

      assert.equal(blobs.length, 12);
      for (let i = 0; i < payloads.length; i += 1) {
        const roundTrip = zstdDecompressSync(fs.readFileSync(blobs[i]!.blobPath));
        assert.equal(Buffer.compare(roundTrip, payloads[i]!), 0);
      }
      const directCompressed = await zstdCompressBoundedAsync(payloads[0]!);
      assert.equal(Buffer.compare(zstdDecompressSync(directCompressed), payloads[0]!), 0);

      t.diagnostic(
        `writeTraceBlobAtomicAsync 12x1MiB: total=${elapsedMs.toFixed(1)}ms, ticks=${tickCount}, maxTickGap=${maxTickGapMs.toFixed(1)}ms`,
      );
      assert.ok(maxTickGapMs < 150, `expected non-blocking event loop during async zstd, got maxTickGap=${maxTickGapMs.toFixed(1)}ms`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R3-A: Kernel CAS dedup mtime refresh & async GC pre-unlink recheck', () => {
  it('1. writeBlobAtomic dedup hit refreshes old mtime on existing .zst blob so grace window resets', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');

    try {
      const now = Date.now();
      const twoHoursAgo = now - 2 * 60 * 60_000;
      const content = 'shared-dedup-trace-payload';

      const first = putTrace(db, tracesDir, 'trace-1', content, { now: twoHoursAgo });
      assert.equal(first.deduplicated, false);

      // Backdate the existing .zst blob to 2 hours ago
      const oldSec = twoHoursAgo / 1000;
      fs.utimesSync(first.blobPath, oldSec, oldSec);
      const beforeStat = fs.statSync(first.blobPath);
      assert.ok(now - beforeStat.mtimeMs > 60 * 60_000, 'blob should be backdated before dedup write');

      // Dedup hit must refresh mtime to ~now
      const second = putTrace(db, tracesDir, 'trace-2', content, { now });
      assert.equal(second.deduplicated, true);
      assert.equal(second.sha256, first.sha256);

      const afterStat = fs.statSync(second.blobPath);
      assert.ok(
        Math.abs(afterStat.mtimeMs - now) < 5_000,
        `expected dedup hit to refresh mtime near ${now}, got ${afterStat.mtimeMs}`,
      );

      // Even if trace_index rows were removed (simulating in-flight write), refreshed mtime protects blob within 30m grace
      db.raw.prepare('DELETE FROM trace_index').run();
      const gcStats = await runCasGcAsync(db, tracesDir, { now, unreferencedBlobGraceMs: 30 * 60_000 });
      assert.equal(fs.existsSync(second.blobPath), true, 'refreshed dedup blob must be preserved by grace window');
      assert.equal(gcStats.keptBlobFiles, 1);
      assert.equal(gcStats.sweptBlobFiles, 0);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. runCasGcAsync preserves an old unreferenced blob if referenced in trace_index during async yield before unlink', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');

    try {
      const now = Date.now();
      const twoHoursAgo = now - 2 * 60 * 60_000;
      const sha256 = 'c'.repeat(64);
      const blobPath = getTraceBlobPath(tracesDir, sha256);
      fs.mkdirSync(path.dirname(blobPath), { recursive: true });
      fs.writeFileSync(blobPath, Buffer.from('raced-blob-bytes'));
      const oldSec = twoHoursAgo / 1000;
      fs.utimesSync(blobPath, oldSec, oldSec);

      // Start async GC: sweepTraceIndexRows runs synchronously before first await,
      // so liveSha256 does NOT contain sha256.
      const gcPromise = runCasGcAsync(db, tracesDir, {
        now,
        unreferencedBlobGraceMs: 30 * 60_000,
      });

      // While GC is suspended on async readdir/yield, insert trace_index reference
      // (without changing mtime, specifically testing the DB re-check before unlink).
      db.raw
        .prepare(
          `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('trace-raced', sha256, 16, 16, CAS_CODEC, now, now + 86_400_000, 0);

      const stats = await gcPromise;
      assert.equal(
        fs.existsSync(blobPath),
        true,
        'runCasGcAsync must NOT unlink blob freshly referenced in trace_index during async yield',
      );
      assert.equal(stats.sweptBlobFiles, 0);
      assert.equal(stats.keptBlobFiles, 1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. runCasGcAsync preserves an unreferenced blob whose mtime was refreshed during async yield before unlink', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');

    try {
      const now = Date.now();
      const twoHoursAgo = now - 2 * 60 * 60_000;
      const sha256 = 'd'.repeat(64);
      const blobPath = getTraceBlobPath(tracesDir, sha256);
      fs.mkdirSync(path.dirname(blobPath), { recursive: true });
      fs.writeFileSync(blobPath, Buffer.from('raced-mtime-blob'));
      const oldSec = twoHoursAgo / 1000;
      fs.utimesSync(blobPath, oldSec, oldSec);

      const gcPromise = runCasGcAsync(db, tracesDir, {
        now,
        unreferencedBlobGraceMs: 30 * 60_000,
      });

      // Refresh mtime while GC is suspended in async readdir/yield
      const nowDate = new Date(now);
      fs.utimesSync(blobPath, nowDate, nowDate);

      const stats = await gcPromise;
      assert.equal(
        fs.existsSync(blobPath),
        true,
        'runCasGcAsync must NOT unlink blob whose mtime was refreshed during async yield',
      );
      assert.equal(stats.sweptBlobFiles, 0);
      assert.equal(stats.keptBlobFiles, 1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('(F-02): writeTraceBlobAtomic and putTrace redact secrets before zstd CAS persistence and enforce 0700/0600 permissions', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');
    // Pre-create tracesDir with overly permissive 0755 to verify CAS tightens it to 0700
    fs.mkdirSync(tracesDir, { recursive: true, mode: 0o755 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tracesDir, 0o755);
    }

    try {
      const rawLeak = [
        'OPENROUTER=sk-or-v1-' + '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        'JSON_BODY="{\\"apiKey\\":\\"raw-cas-secret-value-999\\",\\"passphrase\\":\\"lan-cas-pass-888\\"}"',
        'WEBHOOK=https://open.feishu.cn/' + 'open-apis/bot/v2/hook/fedcba9876543210abcdef12',
      ].join('\n');

      const directBlob = writeTraceBlobAtomic(tracesDir, rawLeak);
      const rawDiskText1 = zstdDecompressSync(fs.readFileSync(directBlob.blobPath)).toString('utf8');
      for (const secretFragment of [
        'sk-or-v1-' + '0123456789abcdef',
        'raw-cas-secret-value-999',
        'lan-cas-pass-888',
        'fedcba9876543210abcdef12',
      ]) {
        assert.equal(rawDiskText1.includes(secretFragment), false, `CAS blob leaked ${secretFragment} on disk`);
      }
      assert.ok(rawDiskText1.includes('[REDACTED]'));

      const indexed = putTrace(db, tracesDir, 'tool_f02', `${rawLeak}\nextra=1`);
      const rawDiskText2 = zstdDecompressSync(fs.readFileSync(indexed.blobPath)).toString('utf8');
      assert.equal(rawDiskText2.includes('raw-cas-secret-value-999'), false);
      assert.equal(readTraceText(db, tracesDir, 'tool_f02'), rawDiskText2);

      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(tracesDir).mode & 0o777, 0o700, 'tracesDir must be tightened to 0700');
        assert.equal(fs.statSync(path.dirname(directBlob.blobPath)).mode & 0o777, 0o700, 'shard prefixDir must be 0700');
        assert.equal(fs.statSync(directBlob.blobPath).mode & 0o777, 0o600, 'CAS .zst blob must be 0600');
        assert.equal(fs.statSync(indexed.blobPath).mode & 0o777, 0o600, 'putTrace .zst blob must be 0600');
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evicts oldest unpinned unreferenced traces when tracesDir exceeds LEAF_CAS_MAX_BYTES while protecting pinned & active-view traces', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');

    try {
      const t0 = 1_750_000_000_000;
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'running', ?)`)
        .run(t0);

      // Write 5 distinct incompressible random payloads so compressed sizes are predictable (~4 KiB each)
      const makePayload = (seedByte: number) => {
        const buf = Buffer.alloc(4096);
        for (let i = 0; i < buf.length; i += 1) {
          buf[i] = (seedByte * 31 + i * 17 + ((i * i) >>> 3)) & 0xff;
        }
        return buf;
      };

      // 1. Oldest blob: pinned = 1 (MUST NEVER be evicted)
      const pinnedRes = putTrace(db, tracesDir, 'trace-pinned', makePayload(1), { pinned: true, now: t0 + 100 });
      // 2. Second oldest: unpinned, referenced by active view_entries (MUST NEVER be evicted)
      const activeRes = putTrace(db, tracesDir, 'trace-active', makePayload(2), { pinned: false, now: t0 + 200 });
      db.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
           VALUES ('root', 've-active', 'tool', 1, 1, 10, 'trace-active', ?, ?)`,
        )
        .run(t0 + 200, t0 + 200);
      // 3-5. Three unpinned, unreferenced blobs well within 14-day TTL (oldest -> newest)
      const old1 = putTrace(db, tracesDir, 'trace-old-1', makePayload(3), { pinned: false, now: t0 + 300 });
      const old2 = putTrace(db, tracesDir, 'trace-old-2', makePayload(4), { pinned: false, now: t0 + 400 });
      const newest = putTrace(db, tracesDir, 'trace-newest', makePayload(5), { pinned: false, now: t0 + 500 });

      const allSizes = [pinnedRes, activeRes, old1, old2, newest].map((r) => fs.statSync(r.blobPath).size);
      const totalBytes = allSizes.reduce((a, b) => a + b, 0);
      // Set budget to hold 3 blobs (~pinned + active + newest) with target watermark = budget
      const budgetBytes = allSizes[0]! + allSizes[1]! + allSizes[4]! + 128;
      assert.ok(totalBytes > budgetBytes, 'total bytes must exceed quota to trigger byte-budget eviction');

      // Dry-run reports eviction without deleting files or trace_index rows
      const dryStats = await runCasGcAsync(db, tracesDir, {
        now: t0 + 10_000, // well within 14-day TTL!
        dryRun: true,
        env: { LEAF_CAS_MAX_BYTES: String(budgetBytes) },
        targetBytes: budgetBytes,
      });
      assert.equal(dryStats.sweptIndexRows, 2);
      assert.equal(dryStats.sweptBlobFiles, 2);
      assert.equal(fs.existsSync(old1.blobPath), true);
      assert.equal(fs.existsSync(old2.blobPath), true);

      // Real run evicts ONLY old1 & old2, preserving pinned, active-view, and newest
      const realStats = await runCasGcAsync(db, tracesDir, {
        now: t0 + 10_000,
        env: { LEAF_CAS_MAX_BYTES: String(budgetBytes) },
        targetBytes: budgetBytes,
      });
      assert.equal(realStats.sweptIndexRows, 2);
      assert.equal(realStats.sweptBlobFiles, 2);
      assert.equal(realStats.keptIndexRows, 3);
      assert.equal(realStats.keptBlobFiles, 3);
      assert.ok(realStats.freedBytes >= allSizes[2]! + allSizes[3]!);

      assert.equal(fs.existsSync(pinnedRes.blobPath), true, 'pinned trace must survive byte-budget GC');
      assert.equal(fs.existsSync(activeRes.blobPath), true, 'active-view trace must survive byte-budget GC');
      assert.equal(fs.existsSync(newest.blobPath), true, 'newest trace must survive byte-budget GC');
      assert.equal(fs.existsSync(old1.blobPath), false, 'oldest evictable trace must be deleted');
      assert.equal(fs.existsSync(old2.blobPath), false, 'second oldest evictable trace must be deleted');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reclaims diagnostic steps independently of retained messages while sweeping orphaned steps', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const tracesDir = path.join(dir, 'traces');

    try {
      const t0 = 1_750_000_000_000;
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?)`)
        .run(t0);

      const makeStepsPayload = (tag: string) =>
        JSON.stringify([{ kind: 'tool', toolName: 'run_command', detail: tag, output: `${tag}:${'x'.repeat(2500)}`, status: 'done', ts: t0 + 50 }]);

      // 1. Historical automatically pinned steps:<msgId> linked by messages_meta.id.
      // The GC must release this old implicit pin before applying the byte quota.
      const legacyByIdSteps = makeStepsPayload('legacy-by-id');
      const legacyById = putTrace(db, tracesDir, 'steps:msg-live-id', legacyByIdSteps, { pinned: true, retentionDays: 14, now: t0 + 100 });
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, created_at, meta)
           VALUES ('msg-live-id', 'root', 't-live-id', 'assistant', 'delegate', 'ok', NULL, ?, ?)`,
        )
        .run(t0 + 100, JSON.stringify({ stepsCasSha256: legacyById.sha256, stepsCount: 1 }));

      // 2. Legacy unpinned steps:<msgId> linked by messages_meta.trace_id
      const legacyByTraceSteps = makeStepsPayload('legacy-by-trace');
      const legacyByTrace = putTrace(db, tracesDir, 'steps:msg-live-trace', legacyByTraceSteps, { pinned: false, retentionDays: 14, now: t0 + 200 });
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, created_at, meta)
           VALUES ('msg-alt-row', 'root', 't-live-trace', 'assistant', 'delegate', 'ok', 'steps:msg-live-trace', ?, ?)`,
        )
        .run(t0 + 200, JSON.stringify({ stepsCasSha256: legacyByTrace.sha256, stepsCount: 1 }));

      // 3. Orphaned unpinned steps:<msgId> (no matching messages_meta row) -> MUST be evictable
      const orphanSteps = makeStepsPayload('orphan-steps');
      const orphan = putTrace(db, tracesDir, 'steps:msg-deleted', orphanSteps, { pinned: false, retentionDays: 14, now: t0 + 300 });

      // 4. Ordinary unpinned tool trace -> MUST be evictable under quota pressure
      const toolTrace = putTrace(db, tracesDir, 'tool-evictable', makeStepsPayload('tool-evictable'), { pinned: false, retentionDays: 14, now: t0 + 400 });

      // Align disk mtimes with synthetic t0 so unreferencedBlobGraceMs evaluates against t0 -> farFuture.
      for (const tr of [legacyById, legacyByTrace, orphan, toolTrace]) {
        fs.utimesSync(tr.blobPath, t0 / 1000, t0 / 1000);
      }

      // Force severe byte-quota pressure 1 second after commit: budget = 1 byte, target = 0 bytes.
      const quotaStats = await runCasGcAsync(db, tracesDir, {
        now: t0 + 1_000,
        maxBytes: 1,
        targetBytes: 0,
      });
      assert.equal(quotaStats.sweptIndexRows, 4, 'all diagnostic steps may be evicted independently of message summaries');
      assert.equal(fs.existsSync(legacyById.blobPath), false, 'historical implicit step pin must not block quota GC');
      assert.equal(fs.existsSync(legacyByTrace.blobPath), false, 'live messages_meta.trace_id steps blob may be reclaimed');
      assert.equal(resolveCatEntry(db.raw, tracesDir, 'steps:msg-live-id')?.detailsReclaimed, true);
      assert.equal(resolveCatEntry(db.raw, tracesDir, 'msg-alt-row')?.detailsReclaimed, true);
      assert.equal(fs.existsSync(orphan.blobPath), false, 'orphaned steps blob must be evicted under quota GC');
      assert.equal(fs.existsSync(toolTrace.blobPath), false, 'unreferenced tool blob must be evicted under quota GC');
      const retainedMessages = (db.raw
        .prepare(`SELECT id, summary FROM messages_meta WHERE id IN ('msg-live-id', 'msg-alt-row') ORDER BY id`)
        .all() as Array<{ id: string; summary: string }>).map((row) => ({ id: row.id, summary: row.summary }));
      assert.deepEqual(retainedMessages, [
        { id: 'msg-alt-row', summary: 'ok' },
        { id: 'msg-live-id', summary: 'ok' },
      ], 'message summaries remain after diagnostic step eviction');

      // Advance well past 14-day TTL. The step rows were already reclaimed, while
      // the message summaries remain queryable and no stale trace row is revived.
      const farFuture = t0 + 30 * 86_400_000;
      const sweepPlan = (
        db.raw.prepare(`EXPLAIN QUERY PLAN ${SWEEP_EXPIRED_TRACE_INDEX_SQL}`).all(farFuture, 100) as Array<{ detail: string }>
      ).map((r) => r.detail);
      assert.equal(
        sweepPlan.some((d) => /\bSCAN\s+(?:messages_meta|m|view_entries|v)\b/i.test(d)),
        false,
        `SWEEP_EXPIRED_TRACE_INDEX_SQL must never full-scan messages_meta or view_entries:\n${sweepPlan.join('\n')}`,
      );
      const ttlStats = await runCasGcAsync(db, tracesDir, { now: farFuture });
      assert.equal(ttlStats.sweptIndexRows, 0);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('protects shared context from TTL, then releases whole turns oldest first under pressure', async (t) => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const tracesDir = path.join(dir, 'traces');
    const now = 1_750_000_000_000;
    const old = now - 15 * 86_400_000;
    const context = (content: string, createdAt: number) => {
      const blob = putTrace(db, tracesDir, 'temporary', content, { retentionDays: 14, now: createdAt });
      db.raw.prepare('UPDATE trace_index SET id = ? WHERE id = ?').run(`context:${blob.sha256}`, blob.id);
      fs.utimesSync(blob.blobPath, createdAt / 1000, createdAt / 1000);
      return blob;
    };
    const shared = context('shared prompt', old);
    const addTurn = (id: string, createdAt: number, content = JSON.stringify({
      version: 1, requests: [{ model: id, systemPrompt: TRACE_TEXT_REF + shared.sha256 }],
    })) => {
      const manifest = context(content, createdAt);
      db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
        VALUES (?, 'root', ?, 'assistant', 'assistant', 'retained summary', ?, ?)`)
        .run(id, id, createdAt, JSON.stringify({ contextManifestCasSha256: manifest.sha256 }));
      const link = db.raw.prepare('INSERT INTO trace_context_refs (message_id, sha256) VALUES (?, ?)');
      link.run(id, manifest.sha256);
      link.run(id, shared.sha256);
      return manifest;
    };
    const first = addTurn('older', old);
    const second = addTurn('newer', now);
    const header = (messageId: string) => listTraceTurns(db.raw, { messageId })[0]!;
    const before = header('older');
    assert.deepEqual(before.requestKinds, ['api']);
    assert.equal(before.actorName, 'root');
    assert.equal(before.sizes.system.chars, 0);
    assert.equal((await runCasGcAsync(db, tracesDir, { now, maxBytes: 0 })).sweptIndexRows, 0);
    assert.equal((await readTraceTurn(db.raw, tracesDir, header('newer'))).manifest.requests[0]?.systemPrompt, 'shared prompt');
    const maxBytes = second.compressedBytes + shared.compressedBytes;
    const stats = await runCasGcAsync(db, tracesDir, { now, maxBytes, targetBytes: maxBytes });
    assert.equal(stats.sweptIndexRows, 1);
    assert.equal(fs.existsSync(first.blobPath), false);
    assert.equal(fs.existsSync(shared.blobPath), true);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM trace_context_refs').get()?.n, 2);
    assert.equal(header('older').detailsReclaimed, true);
    assert.equal((await readTraceTurn(db.raw, tracesDir, before)).detailsReclaimed, true);
    assert.equal(resolveCatEntry(db.raw, tracesDir, 'older')?.content, 'retained summary');
    assert.equal(resolveCatEntry(db.raw, tracesDir, `context:${first.sha256}`)?.detailsReclaimed, true);
    assert.equal((await readTraceTurn(db.raw, tracesDir, header('newer'))).manifest.requests[0]?.systemPrompt, 'shared prompt');
    const last = await runCasGcAsync(db, tracesDir, { now, maxBytes: 1 });
    assert.equal(last.sweptIndexRows, 2);
    assert.equal(fs.existsSync(shared.blobPath), false);
    assert.equal(db.raw.prepare('SELECT count(*) AS n FROM trace_context_refs').get()?.n, 0);
    writeTraceBlobAtomic(tracesDir, 'shared prompt');
    for (const [id, invalid] of [['bad-json', '{'], ['bad-version', '{"version":2,"requests":[]}']]) {
      addTurn(id, now, invalid);
      await assert.rejects(readTraceTurn(db.raw, tracesDir, header(id)), TraceUnavailableError);
    }
  });

  it('keeps externalized notes, compacts and delegate bodies under byte pressure', async (t) => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const tracesDir = path.join(dir, 'traces');
    for (const kind of ['note', 'compact', 'delegate']) {
      const id = kind + '-body';
      const blob = putTrace(db, tracesDir, id, kind + ' full text');
      db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at)
        VALUES (?, 'root', 'assistant', ?, 'short', ?, ?)`).run('msg-' + kind, kind, blob.id, Date.now());
    }
    putTrace(db, tracesDir, 'steps:other', 'delegate full text');
    assert.equal((await runCasGcAsync(db, tracesDir, { maxBytes: 1 })).sweptBlobFiles, 0);
    for (const kind of ['note', 'compact', 'delegate']) {
      assert.equal(readTraceText(db, tracesDir, kind + '-body'), kind + ' full text');
    }
  });
});
