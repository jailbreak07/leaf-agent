import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { DEFAULT_CAS_PULL_CONCURRENCY } from '../src/blob-store.ts';
import {
  DEFAULT_CAS_HTTP_MAX_PUSH_INFLIGHT_BYTES,
  CasHttpBlobSyncAdapter,
  CasHttpError,
  DEFAULT_CAS_HTTP_MAX_RETRIES,
  DEFAULT_CAS_HTTP_PULL_CONCURRENCY,
  DEFAULT_CAS_HTTP_TIMEOUT_MS,
  formatCasUploadFailureReason,
  formatRemoteCasUploadError,
  isRetryableCasPushError,
} from '../src/cas-http-client.ts';
import { generateNodeEd25519Keypair } from '../src/leaf-sig.ts';
import {
  ActiveTurnBlobPins,
  BlobIntegrityError,
  LocalCasBlobStore,
  computeSha256,
  type RemoteBlobSyncAdapter,
} from '../src/index.ts';
import { makeTmpDir as makeTempDir } from './helpers/tmp.ts';

function setMtime(filePath: string, ms: number): void {
  fs.utimesSync(filePath, ms / 1000, ms / 1000);
}

describe('@leaf/node LocalCasBlobStore (sha256 local-first CAS aligned with @leaf/kernel)', () => {
  it('writes atomically to <root>/<aa>/<sha256> (raw) and <root>/<aa>/<sha256>.zst (zstd) with zero sidecar files', async () => {
    const dir = makeTempDir('leaf-blob-cas-');
    try {
      const store = new LocalCasBlobStore({ rootDir: dir });
      const payload = 'hello local-first sha256 content-addressed store';
      const expectedHash = computeSha256(payload);

      const first = await store.put(payload, { contentType: 'text/plain' });
      assert.equal(first.sha256, expectedHash);
      assert.equal(first.deduplicated, false);
      assert.equal(first.codec, 'raw');
      assert.equal(first.remoteSynced, false);

      const expectedPath = path.join(dir, expectedHash.slice(0, 2), expectedHash);
      assert.equal(first.localPath, expectedPath);
      assert.equal(store.getLocalPath(expectedHash), expectedPath);
      assert.equal(fs.readFileSync(expectedPath, 'utf8'), payload);

      // Zero .tmp or .meta.json sidecar files
      const shardFiles = fs.readdirSync(path.dirname(expectedPath));
      assert.equal(shardFiles.some((f) => f.includes('.tmp.') || f.endsWith('.meta.json')), false);

      const second = await store.put(payload);
      assert.equal(second.deduplicated, true);
      assert.equal(second.localPath, expectedPath);

      // zstd layout matches packages/kernel/src/store/cas.ts (`<aa>/<sha256>.zst`)
      const zstdStore = new LocalCasBlobStore({ rootDir: dir, defaultCodec: 'zstd' });
      const big = 'compressible-kernel-compatible-blob-'.repeat(100);
      const zRes = await zstdStore.put(big);
      assert.equal(zRes.codec, 'zstd');
      assert.equal(zRes.localPath, path.join(dir, zRes.sha256.slice(0, 2), `${zRes.sha256}.zst`));
      assert.ok(zRes.storedBytes < zRes.rawBytes);
      assert.equal(await store.getText(zRes.sha256), big);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles binary Buffer payloads, corruption detection, and concurrent mixed-codec writes/reads cleanly', async () => {
    const dir = makeTempDir('leaf-blob-binary-');
    try {
      const rawStore = new LocalCasBlobStore({ rootDir: dir, defaultCodec: 'raw' });
      const zstdStore = new LocalCasBlobStore({ rootDir: dir, defaultCodec: 'zstd' });

      // Binary non-UTF8 buffer (0x00..0xff repeated)
      const bin = Buffer.from(Array.from({ length: 1024 }, (_, i) => i & 0xff));
      const binHash = computeSha256(bin);

      // Concurrent mixed-codec writes + reads for the SAME sha256
      const ops: Array<Promise<unknown>> = [];
      for (let i = 0; i < 12; i += 1) {
        ops.push(
          (i % 2 === 0 ? rawStore : zstdStore).put(bin).then(async (res) => {
            assert.equal(res.sha256, binHash);
            const got = await (i % 3 === 0 ? zstdStore : rawStore).get(binHash);
            assert.ok(got !== null);
            assert.equal(Buffer.compare(got.data, bin), 0);
          }),
        );
      }
      await Promise.all(ops);

      // Corrupt disk file -> BlobIntegrityError on read
      const bad = rawStore.putSync('integrity-check-data', { codec: 'raw' });
      fs.writeFileSync(bad.localPath, 'corrupted-data');
      assert.throws(() => rawStore.getSync(bad.sha256), BlobIntegrityError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps zstd decompression size to prevent decompression-bomb OOM on remote pulls', async () => {
    const dir = makeTempDir('leaf-blob-bomb-');
    try {
      const bombRaw = Buffer.alloc(256 * 1024, 0x41); // 256 KiB of 'A' compresses to < 100 bytes
      const bombHash = computeSha256(bombRaw);
      const bombCompressed = zstdCompressSync(bombRaw);
      assert.ok(bombCompressed.byteLength < 1024);

      const store = new LocalCasBlobStore({
        rootDir: dir,
        maxDecompressBytes: 4096,
        remoteSync: {
          async push() {},
          async pull(sha) {
            return sha === bombHash ? { data: bombCompressed, codec: 'zstd' } : null;
          },
        },
      });

      await assert.rejects(
        () => store.get(bombHash),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE',
      );
      assert.equal(store.has(bombHash), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('implements readTrace / writeTraceAtomic and blocks traversal, colons, and Windows reserved names', () => {
    const dir = makeTempDir('leaf-blob-trace-');
    try {
      const store = new LocalCasBlobStore(dir);
      assert.equal(store.readTrace('missing-trace'), null);

      const localPath = store.writeTraceAtomic('tool-42', 'stdout line 1\nstdout line 2\n');
      assert.ok(fs.existsSync(localPath));
      assert.equal(store.readTrace('tool-42'), 'stdout line 1\nstdout line 2\n');

      store.writeTraceAtomic('tool-42', 'updated trace content');
      assert.equal(store.readTrace('tool-42'), 'updated trace content');

      for (const badId of ['../escape', 'dir/sub', 'bad\0id', 'bad:colon', 'CON', 'nul', 'AUX', 'PRN', 'COM1', 'LPT9', 'con.txt']) {
        assert.throws(() => store.writeTraceAtomic(badId, 'bad'), /Invalid traceId/, `Should reject ${badId}`);
        assert.throws(() => store.readTrace(badId), /Invalid traceId/, `Should reject ${badId}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never hairpins to remote on local hit, and triggers RemoteBlobSyncAdapter ONLY on local miss or deliverable sync', async () => {
    const dirA = makeTempDir('leaf-blob-host-a-');
    const dirB = makeTempDir('leaf-blob-host-b-');
    try {
      const remoteBucket = new Map<string, { data: Buffer; contentType?: string }>();
      let pushCount = 0;
      let pullCount = 0;
      const remoteAdapter: RemoteBlobSyncAdapter = {
        async push(sha256, data, meta) {
          pushCount += 1;
          remoteBucket.set(sha256, { data: Buffer.from(data), contentType: meta.contentType });
        },
        async pull(sha256) {
          pullCount += 1;
          const entry = remoteBucket.get(sha256);
          return entry ? { data: Buffer.from(entry.data), codec: 'raw', contentType: entry.contentType } : null;
        },
      };

      const hostA = new LocalCasBlobStore({ rootDir: dirA, remoteSync: remoteAdapter });
      const hostB = new LocalCasBlobStore({ rootDir: dirB, remoteSync: remoteAdapter });

      const localOnly = await hostA.put('local scratch artifact');
      assert.equal(pushCount, 0);
      assert.equal(localOnly.remoteSynced, false);

      const localHit = await hostA.get(localOnly.sha256);
      assert.equal(localHit?.source, 'local');
      assert.equal(pullCount, 0);

      const deliverable = await hostA.put('final deliverable report', {
        syncDeliverable: true,
        contentType: 'text/markdown',
      });
      assert.equal(pushCount, 1);
      assert.equal(deliverable.remoteSynced, true);

      assert.equal(hostB.getLocalPath(deliverable.sha256), null);
      const fetched = await hostB.get(deliverable.sha256);
      assert.equal(fetched?.source, 'remote');
      assert.equal(fetched?.data.toString('utf8'), 'final deliverable report');
      assert.equal(pullCount, 1);

      const secondRead = await hostB.get(deliverable.sha256);
      assert.equal(secondRead?.source, 'local');
      assert.equal(pullCount, 1);

      const goodHash = computeSha256('expected content');
      remoteBucket.set(goodHash, { data: Buffer.from('tampered content') });
      await assert.rejects(() => hostB.get(goodHash), BlobIntegrityError);
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it('statSync returns metadata without reading/decompressing payload and refuses symlinks', () => {
    const dir = makeTempDir('leaf-blob-stat-');
    try {
      const store = new LocalCasBlobStore({ rootDir: dir, defaultCodec: 'raw', maxDecompressBytes: 1024 });

      // Missing blob -> null
      assert.equal(store.statSync('a'.repeat(64)), null);

      // Raw blob -> exact storedBytes and rawBytes
      const rawBuf = Buffer.from('raw-stat-payload');
      const rawPut = store.putSync(rawBuf, { codec: 'raw' });
      const rawStat = store.statSync(rawPut.sha256);
      assert.deepEqual(rawStat, {
        sha256: rawPut.sha256,
        localPath: rawPut.localPath,
        codec: 'raw',
        storedBytes: rawBuf.byteLength,
        rawBytes: rawBuf.byteLength,
      });

      // Zstd blob (including one whose raw payload exceeds maxDecompressBytes) -> rawBytes: null without decompressing
      const bigRaw = Buffer.alloc(16 * 1024, 0x55);
      const zPut = new LocalCasBlobStore(dir).putSync(bigRaw, { codec: 'zstd' });
      const zStat = store.statSync(zPut.sha256);
      assert.ok(zStat !== null);
      assert.equal(zStat.codec, 'zstd');
      assert.equal(zStat.rawBytes, null);
      assert.equal(zStat.storedBytes, zPut.storedBytes);

      // Symlinked blob -> null (O_NOFOLLOW)
      const symSha = 'c'.repeat(64);
      const symDir = path.join(dir, symSha.slice(0, 2));
      fs.mkdirSync(symDir, { recursive: true });
      fs.symlinkSync(rawPut.localPath, path.join(symDir, symSha));
      assert.equal(store.statSync(symSha), null);

      // Symlinked shard directory -> null
      const symShardSha = 'd'.repeat(64);
      fs.symlinkSync(symDir, path.join(dir, symShardSha.slice(0, 2)));
      assert.equal(store.statSync(symShardSha), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

for (const codec of ['raw', 'zstd'] as const) {
  it(`repairs damaged ${codec} blobs and rejects oversized writes before commit`, async (t) => {
    const dir = makeTempDir('leaf-cas-repair-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new LocalCasBlobStore({ rootDir: dir, defaultCodec: codec, maxDecompressBytes: 256 });
    const data = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const { sha256, localPath } = store.putSync(data);
    for (const corrupt of [Buffer.alloc(256), fs.readFileSync(localPath).subarray(0, 5), Buffer.alloc(1024)]) {
      fs.writeFileSync(localPath, corrupt);
      if (corrupt.length === 1024) assert.throws(() => store.getSync(sha256), { code: 'ERR_BUFFER_TOO_LARGE' });
      assert.equal((await store.put(data)).deduplicated, false);
      assert.deepEqual(store.getSync(sha256)?.data, data);
      assert.equal(store.putSync(data).deduplicated, true);
    }
    const oversized = Buffer.alloc(257);
    await assert.rejects(store.put(oversized, { syncDeliverable: true }), { code: 'ERR_BUFFER_TOO_LARGE' });
    assert.equal(store.has(computeSha256(oversized)), false);
  });
}

for (const codec of ['raw', 'zstd'] as const) {
  it(`avoids disk reads on verified ${codec} hits but validates cold hits`, t => {
    const rootDir = makeTempDir('leaf-cas-hit-');
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    const store = new LocalCasBlobStore({ rootDir });
    const data = Buffer.alloc(1024 * 1024, 7);
    store.putSync(data, { codec });
    // Use a distinct touch time even on filesystems with coarse timestamps.
    assert.ok(store.putSync(data, { codec, now: 1000 }).deduplicated);
    const reads = t.mock.method(fs, 'readSync');
    for (let i = 0; i < 3; i++) assert.ok(store.putSync(data, { codec, now: 2000 + i * 1000 }).deduplicated);
    assert.equal(reads.mock.callCount(), 0);
    const cold = new LocalCasBlobStore({ rootDir });
    assert.ok(cold.putSync(data, { codec }).deduplicated);
    assert.ok(reads.mock.callCount() > 0);
  });
}

describe('LocalCasBlobStore TTL + capacity GC', () => {
  it('keeps a streaming pull through local and concurrent GC even beyond the grace period', async t => {
    const rootDir = makeTempDir('leaf-cas-gc-hydrate-');
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    const data = Buffer.from('slow download');
    const other = new LocalCasBlobStore({ rootDir });
    const store = new LocalCasBlobStore({
      rootDir,
      remoteSync: {
        handlesPullRetry: true,
        async push() {},
        async pull() { return null; },
        async pullToFile(_sha, dest) {
          fs.writeFileSync(dest, data.subarray(0, 4));
          const now = Date.now() + 20 * 60_000;
          assert.equal(store.sweepGc({ now, staleTmpGraceMs: 0 }).sweptTmpFiles, 0);
          assert.equal(other.sweepGc({ now }).sweptTmpFiles, 0);
          fs.appendFileSync(dest, data.subarray(4));
          return { bytes: data.length, codec: 'raw' };
        },
      },
    });
    const blob = await store.hydrate(computeSha256(data));
    assert.ok(blob);
    assert.deepEqual(fs.readFileSync(blob.localPath), data);
  });

  it('removes the partial when a streaming adapter returns an oversized download', async t => {
    const rootDir = makeTempDir('leaf-cas-gc-oversized-');
    t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
    const store = new LocalCasBlobStore({
      rootDir, maxDecompressBytes: 1,
      remoteSync: {
        async push() {},
        async pull() { return null; },
        async pullToFile(_sha, dest) {
          fs.writeFileSync(dest, 'ab');
          return { bytes: 2, codec: 'raw' };
        },
      },
    });
    const sha = computeSha256('ab');
    await assert.rejects(store.hydrate(sha), { code: 'ERR_BUFFER_TOO_LARGE' });
    assert.deepEqual(fs.readdirSync(path.dirname(store.resolveBlobPath(sha))), []);
  });

  it('sweeps TTL-expired raw and .zst blobs + stale .tmp files while preserving fresh blobs and honoring dryRun', (t) => {
    const root = makeTempDir('leaf-cas-gc-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new LocalCasBlobStore({ rootDir: root });
    const now = 1_750_000_000_000;
    const ttlMs = 24 * 60 * 60_000;
    const minAgeMs = 30 * 60_000;

    const oldRaw = store.putSync('old-raw-blob-content', { codec: 'raw', now });
    const oldZst = store.putSync('old-zst-blob-content', { codec: 'zstd', now });
    const recentRaw = store.putSync('recent-raw-blob-content', { codec: 'raw', now });
    setMtime(oldRaw.localPath, now - ttlMs - 60_000);
    setMtime(oldZst.localPath, now - ttlMs - 120_000);
    setMtime(recentRaw.localPath, now - 2 * 60 * 60_000);

    const shardDir = path.dirname(oldRaw.localPath);
    const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
    assert.ok(deadPid > 0);
    const staleTmp = path.join(shardDir, `${oldRaw.sha256}.tmp.${deadPid}.abcdef`);
    const freshTmp = path.join(shardDir, `${recentRaw.sha256}.tmp.${deadPid}.123456`);
    fs.writeFileSync(staleTmp, 'partial-stale');
    fs.writeFileSync(freshTmp, 'partial-fresh');
    setMtime(staleTmp, now - 11 * 60_000);
    setMtime(freshTmp, now - 9 * 60_000);

    const dry = store.sweepGc({ now, ttlMs, minAgeMs, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.sweptExpiredFiles, 2);
    assert.equal(dry.sweptCapacityFiles, 0);
    assert.equal(dry.sweptBlobFiles, 2);
    assert.equal(dry.sweptTmpFiles, 1);
    assert.equal(dry.keptBlobFiles, 1);
    assert.equal(fs.existsSync(oldRaw.localPath), true);
    assert.equal(fs.existsSync(oldZst.localPath), true);
    assert.equal(fs.existsSync(staleTmp), true);

    const stats = store.sweepGc({ now, ttlMs, minAgeMs });
    assert.equal(stats.dryRun, false);
    assert.equal(stats.sweptExpiredFiles, 2);
    assert.equal(stats.sweptCapacityFiles, 0);
    assert.equal(stats.sweptBlobFiles, 2);
    assert.equal(stats.sweptTmpFiles, 1);
    assert.equal(stats.keptBlobFiles, 1);
    assert.ok(stats.freedBytes > 0);
    assert.equal(fs.existsSync(oldRaw.localPath), false);
    assert.equal(fs.existsSync(oldZst.localPath), false);
    assert.equal(fs.existsSync(recentRaw.localPath), true);
    assert.equal(fs.existsSync(staleTmp), false);
    assert.equal(fs.existsSync(freshTmp), true);
  });

  it('evicts oldest-mtime-first under maxTotalBytes while respecting touch() and minAgeMs in-flight grace', (t) => {
    const root = makeTempDir('leaf-cas-gc-cap-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new LocalCasBlobStore({ rootDir: root });
    const now = 1_750_000_000_000;
    const minAgeMs = 30 * 60_000;

    const [b1, b2, b3, inFlight] = ['1', '2', '3', '4'].map((c) => store.putSync(c.repeat(1000), { codec: 'raw', now })) as [
      ReturnType<LocalCasBlobStore['putSync']>,
      ReturnType<LocalCasBlobStore['putSync']>,
      ReturnType<LocalCasBlobStore['putSync']>,
      ReturnType<LocalCasBlobStore['putSync']>,
    ];
    setMtime(b1.localPath, now - 5 * 60 * 60_000);
    setMtime(b2.localPath, now - 4 * 60 * 60_000);
    setMtime(b3.localPath, now - 2 * 60 * 60_000);
    setMtime(inFlight.localPath, now - 5 * 60_000);

    assert.equal(store.touch(b1.sha256, now - 1_000), true);
    const stats = store.sweepGc({ now, ttlMs: 0, maxTotalBytes: 2500, minAgeMs });
    assert.equal(stats.sweptExpiredFiles, 0);
    assert.equal(stats.sweptCapacityFiles, 2);
    assert.equal(stats.sweptBlobFiles, 2);
    assert.equal(stats.keptBlobFiles, 2);
    assert.equal(stats.keptBytes, 2000);
    assert.equal(stats.protectedBlobFiles, 2);
    assert.equal(fs.existsSync(b1.localPath), true, 'touched blob must be protected');
    assert.equal(fs.existsSync(inFlight.localPath), true, 'in-flight blob newer than minAgeMs must be protected');
    assert.equal(fs.existsSync(b2.localPath), false, 'oldest unprotected blob must be evicted');
    assert.equal(fs.existsSync(b3.localPath), false, 'second oldest unprotected blob must be evicted to meet cap');
  });

  it('overlapping pins survive duplicate release and discover a late manifest on the next sweep', (t) => {
    const root = makeTempDir('leaf-cas-shared-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const store = new LocalCasBlobStore({ rootDir: root });
    const pins = new ActiveTurnBlobPins();
    const chunk = computeSha256('chunk');
    const direct = computeSha256('shared');
    const reportChunk = computeSha256('report part');
    const manifest = JSON.stringify({
      gitSync: { mode: 'bundle', bundleChunks: [chunk] },
      deliverables: { files: [{ sha256: computeSha256('whole report'), chunks: [reportChunk] }] },
    });
    const sha = computeSha256(manifest);
    const turn = { inputManifestSha256: sha, blobRefs: [direct] };
    const first = pins.pin(turn);
    const second = pins.pin(turn);
    assert.deepEqual(pins.collectProtectedSha256(store), new Set([sha, direct]));
    first();
    first();
    store.putSync(manifest);
    assert.deepEqual(pins.collectProtectedSha256(store), new Set([sha, direct, chunk, reportChunk]));
    second();
    assert.equal(pins.collectProtectedSha256(store).size, 0);
  });

  it('never evicts blobs referenced by pending-turns checkpoints, traces/*.ref, or protectedSha256, and ignores symlinks/non-CAS files', (t) => {
    const root = makeTempDir('leaf-cas-gc-pin-');
    const outside = makeTempDir('leaf-cas-gc-out-');
    t.after(() => {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    });
    const store = new LocalCasBlobStore({ rootDir: root });
    const now = 1_750_000_000_000;
    const oldTime = now - 10 * 24 * 60 * 60_000;

    const pendingUpload = store.putSync('pending-upload-artifact', { codec: 'raw', now });
    const pendingOutput = store.putSync('pending-turn-output', { codec: 'raw', now });
    const callerPinned = store.putSync('caller-pinned-blob', { codec: 'raw', now });
    const disposable = store.putSync('disposable-old-blob', { codec: 'raw', now });
    const traceBlobPath = store.writeTraceAtomic('trace-keep-1', 'trace-ref-content');
    for (const p of [pendingUpload.localPath, pendingOutput.localPath, callerPinned.localPath, disposable.localPath, traceBlobPath]) {
      setMtime(p, oldTime);
    }

    const scopeDir = path.join(root, 'pending-turns', 'a'.repeat(64));
    fs.mkdirSync(scopeDir, { recursive: true });
    const turnHash = crypto.createHash('sha256').update('turn-pending-1').digest('hex');
    fs.writeFileSync(
      path.join(scopeDir, `${turnHash}.json`),
      JSON.stringify({
        encoded: JSON.stringify({ type: 'turn.complete', turnId: 'turn-pending-1', outputSha256: pendingOutput.sha256 }),
        uploads: [pendingUpload.sha256],
      }),
    );

    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideFile, 'do-not-delete');
    setMtime(outsideFile, oldTime);
    const shardDir = path.join(root, 'aa');
    fs.mkdirSync(shardDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(shardDir, `aa${'0'.repeat(62)}`));
    const nonSha = path.join(shardDir, 'notes.txt');
    fs.writeFileSync(nonSha, 'keep-non-sha');
    setMtime(nonSha, oldTime);

    const stats = store.sweepGc({
      now,
      ttlMs: 60_000,
      maxTotalBytes: 1,
      minAgeMs: 0,
      protectedSha256: new Set([callerPinned.sha256]),
    });
    assert.equal(stats.sweptBlobFiles, 1);
    assert.equal(stats.keptBlobFiles, 4);
    assert.equal(stats.protectedBlobFiles, 4);
    assert.equal(fs.existsSync(disposable.localPath), false, 'disposable old blob should be swept');
    assert.equal(fs.existsSync(pendingUpload.localPath), true, 'pending-turns upload blob must be preserved');
    assert.equal(fs.existsSync(pendingOutput.localPath), true, 'pending-turns outputSha256 blob must be preserved');
    assert.equal(fs.existsSync(traceBlobPath), true, 'traces/*.ref blob must be preserved');
    assert.equal(fs.existsSync(callerPinned.localPath), true, 'caller protectedSha256 blob must be preserved');
    assert.equal(fs.existsSync(outsideFile), true, 'symlink target outside root must never be deleted');
    assert.equal(fs.existsSync(nonSha), true, 'non-CAS file must never be deleted');
  });
});

describe('CasHttpBlobSyncAdapter streaming & error handling', () => {
  const sampleData = Buffer.from('x');
  const sampleDigest = computeSha256(sampleData);

  it('exposes valid Retry-After delays on rate-limited PUTs', async () => {
    const now = Date.UTC(2026, 0, 1);
    for (const [value, expected] of [
      ['57', 57_000], [new Date(now + 42_000).toUTCString(), 42_000],
      ['invalid', undefined], ['999999999999999999', undefined], ['-1', undefined],
    ] as const) {
      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cas.invalid', now: () => now,
        fetchImpl: async () => new Response(null, { status: 429, headers: { 'Retry-After': value } }),
      });
      await assert.rejects(adapter.push(sampleDigest, sampleData), { status: 429, retryAfterMs: expected });
    }
  });

  for (const [method, status] of [['GET', 500], ['PUT', 500], ['GET', 404], ['PUT', 200]] as const) {
    it(`CAS ${method} ${status} cancels the unused response without draining it`, async () => {
      let pulls = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(Buffer.alloc(16 * 1024, 'x'));
          if (++pulls === 64) controller.close();
        },
        cancel() { cancelled = true; },
      });
      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cas.invalid',
        maxBlobBytes: 1024,
        maxRetries: 0,
        fetchImpl: async () => new Response(body, { status }),
      });
      const result = method === 'GET' ? adapter.pull(sampleDigest) : adapter.push(sampleDigest, sampleData);
      if (status === 500) {
        await assert.rejects(result, (error) => {
          assert.ok(error instanceof CasHttpError);
          assert.equal(error.status, status);
          assert.equal(error.method, method);
          assert.ok(error.message.endsWith(': ' + 'x'.repeat(256)));
          return true;
        });
      } else {
        assert.equal(await result, status === 404 ? null : undefined);
      }
      assert.ok(pulls <= (status === 500 ? 2 : 1), `pulled ${pulls} chunks`);
      assert.equal(cancelled, true);
      assert.equal(body.locked, false);
    });
  }

  it('preserves HTTP status on error-body read failure, uploads verified SharedArrayBuffer slice, and verifies multi-MiB stream resets', async () => {
    const errBody = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error('connection reset')); },
    });
    const errAdapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxRetries: 0,
      fetchImpl: async () => new Response(errBody, { status: 503 }),
    });
    await assert.rejects(errAdapter.pull(sampleDigest), { name: 'CasHttpError', status: 503 });
    assert.equal(errBody.locked, false);

    const shared = Buffer.from(new SharedArrayBuffer(3));
    shared.set([1, 120, 2]);
    const sliceAdapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      fetchImpl: async (_url, init) => {
        shared.fill(0);
        assert.ok(init?.body instanceof Uint8Array);
        assert.deepEqual(Buffer.from(init.body), sampleData);
        return new Response(null);
      },
    });
    await sliceAdapter.push(sampleDigest, shared.subarray(1, 2));

    const bytes = Buffer.alloc(4 * 1024 * 1024, 0x42);
    const sha = computeSha256(bytes);
    let attempts = 0;
    const streamAdapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxBlobBytes: bytes.length,
      maxRetries: 0,
      fetchImpl: async () => {
        const attempt = ++attempts;
        let offset = 0;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset && attempt === 1) return controller.error(new Error('connection reset'));
            if (offset === bytes.length) {
              if (attempt === 4) controller.enqueue(Uint8Array.of(1));
              return controller.close();
            }
            const chunk = Uint8Array.from(bytes.subarray(offset, offset + 65536));
            offset += chunk.length;
            if (attempt === 3 && offset === bytes.length) chunk[chunk.length - 1] = 0;
            controller.enqueue(chunk);
          },
        }));
      },
    });
    await assert.rejects(streamAdapter.pull(sha), /connection reset/);
    assert.deepEqual((await streamAdapter.pull(sha))?.data, bytes);
    await assert.rejects(streamAdapter.pull(sha), { name: 'BlobIntegrityError' });
    await assert.rejects(streamAdapter.pull(sha), /exceeds maxBlobBytes/);
  });
});

describe('R67 #4: CAS pull exponential backoff retry, timeout & bounded concurrency', () => {
  it('exposes weak-link friendly defaults for timeout, retries, and pull concurrency', () => {
    assert.ok(DEFAULT_CAS_HTTP_TIMEOUT_MS >= 120_000, `expected >= 120s timeout, got ${DEFAULT_CAS_HTTP_TIMEOUT_MS}`);
    assert.ok(DEFAULT_CAS_HTTP_MAX_RETRIES >= 5, `expected >= 5 retries, got ${DEFAULT_CAS_HTTP_MAX_RETRIES}`);
    assert.ok(
      DEFAULT_CAS_HTTP_PULL_CONCURRENCY >= 4 && DEFAULT_CAS_HTTP_PULL_CONCURRENCY <= 6,
      `expected pull concurrency in [4, 6], got ${DEFAULT_CAS_HTTP_PULL_CONCURRENCY}`,
    );
    assert.equal(DEFAULT_CAS_PULL_CONCURRENCY, DEFAULT_CAS_HTTP_PULL_CONCURRENCY);
  });

  it('retries transient 503/502/429/network errors with fresh LeafSig headers and succeeds on recovery', async () => {
    const payload = Buffer.from('recovered-after-transient-503');
    const sha = computeSha256(payload);
    const { privateKeyPem } = generateNodeEd25519Keypair();
    const authHeaders: string[] = [];
    let attempts = 0;

    const adapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      nodeId: 'node-r67',
      privateKeyPem,
      maxRetries: 5,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 25,
      fetchImpl: async (_url, init) => {
        attempts += 1;
        const headers = init?.headers as Record<string, string> | undefined;
        if (headers?.Authorization) authHeaders.push(headers.Authorization);
        if (attempts === 1) return new Response('gateway unavailable', { status: 503 });
        if (attempts === 2) return new Response('bad gateway', { status: 502 });
        if (attempts === 3) return new Response('rate limited', { status: 429 });
        if (attempts === 4) throw new TypeError('fetch failed: ECONNRESET');
        return new Response(payload, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      },
    });

    const res = await adapter.pull(sha);
    assert.ok(res !== null);
    assert.deepEqual(res.data, payload);
    assert.equal(attempts, 5);
    assert.equal(authHeaders.length, 5);
    assert.equal(new Set(authHeaders).size, 5, 'each retry attempt must re-sign LeafSig with a fresh nonce');
  });

  it('retries per-attempt timeouts and succeeds when a later attempt responds within timeoutMs', async () => {
    const payload = Buffer.from('recovered-after-timeout');
    const sha = computeSha256(payload);
    let attempts = 0;

    const adapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      timeoutMs: 25,
      maxRetries: 3,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 20,
      fetchImpl: async (_url, init) => {
        attempts += 1;
        if (attempts <= 2) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'));
            }, { once: true });
          });
        }
        return new Response(payload, { status: 200 });
      },
    });

    const res = await adapter.pull(sha);
    assert.ok(res !== null);
    assert.deepEqual(res.data, payload);
    assert.equal(attempts, 3);
  });

  it('stops retrying after maxRetries is exhausted on persistent 503', async () => {
    const sha = computeSha256('persistent-503');
    let attempts = 0;

    const adapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
      fetchImpl: async () => {
        attempts += 1;
        return new Response('still unavailable', { status: 503 });
      },
    });

    await assert.rejects(
      adapter.pull(sha),
      (err) => err instanceof CasHttpError && err.status === 503,
    );
    assert.equal(attempts, 3, '1 initial attempt + 2 retries = 3 total attempts');
  });

  it('fails fast without retrying on 404, non-retryable 4xx, integrity mismatch, oversized blob, and caller abort', async () => {
    const payload = Buffer.from('expected-bytes');
    const sha = computeSha256(payload);

    // 404 -> returns null in 1 attempt
    let attempts404 = 0;
    const adapter404 = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxRetries: 5,
      retryBaseDelayMs: 5,
      fetchImpl: async () => {
        attempts404 += 1;
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(await adapter404.pull(sha), null);
    assert.equal(attempts404, 1);

    // 403 -> throws CasHttpError in 1 attempt
    let attempts403 = 0;
    const adapter403 = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxRetries: 5,
      retryBaseDelayMs: 5,
      fetchImpl: async () => {
        attempts403 += 1;
        return new Response('forbidden', { status: 403 });
      },
    });
    await assert.rejects(adapter403.pull(sha), (err) => err instanceof CasHttpError && err.status === 403);
    assert.equal(attempts403, 1);

    // 400 -> throws CasHttpError in 1 attempt
    let attempts400 = 0;
    const adapter400 = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxRetries: 5,
      retryBaseDelayMs: 5,
      fetchImpl: async () => {
        attempts400 += 1;
        return new Response('bad request', { status: 400 });
      },
    });
    await assert.rejects(adapter400.pull(sha), (err) => err instanceof CasHttpError && err.status === 400);
    assert.equal(attempts400, 1);

    // Integrity mismatch -> BlobIntegrityError in 1 attempt
    let attemptsCorrupt = 0;
    const adapterCorrupt = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxRetries: 5,
      retryBaseDelayMs: 5,
      fetchImpl: async () => {
        attemptsCorrupt += 1;
        return new Response(Buffer.from('corrupted-bytes'), { status: 200 });
      },
    });
    await assert.rejects(adapterCorrupt.pull(sha), BlobIntegrityError);
    assert.equal(attemptsCorrupt, 1);

    // Oversized blob -> ERR_BUFFER_TOO_LARGE in 1 attempt
    let attemptsOversized = 0;
    const adapterOversized = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxBlobBytes: 4,
      maxRetries: 5,
      retryBaseDelayMs: 5,
      fetchImpl: async () => {
        attemptsOversized += 1;
        return new Response(payload, { status: 200, headers: { 'content-length': String(payload.byteLength) } });
      },
    });
    await assert.rejects(adapterOversized.pull(sha), /exceeds maxBlobBytes/);
    assert.equal(attemptsOversized, 1);

    // Caller abort during backoff -> cancels immediately without extra attempts
    const callerController = new AbortController();
    let attemptsAbort = 0;
    const adapterAbort = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      maxRetries: 5,
      retryBaseDelayMs: 5_000,
      retryMaxDelayMs: 5_000,
      fetchImpl: async () => {
        attemptsAbort += 1;
        setTimeout(() => callerController.abort(new Error('caller_cancelled')), 10);
        return new Response('transient', { status: 503 });
      },
    });
    await assert.rejects(adapterAbort.pull(sha, { signal: callerController.signal }), /caller_cancelled/);
    assert.equal(attemptsAbort, 1);
  });

  it('CasHttpBlobSyncAdapter.pullMany enforces bounded concurrency, deduplicates, handles 404, and aborts siblings on fatal error', async () => {
    const items = Array.from({ length: 14 }, (_, i) => {
      const data = Buffer.from(`blob-payload-${i}`);
      return { sha: computeSha256(data), data };
    });
    const missingSha = computeSha256('missing-blob-404');
    const bySha = new Map(items.map((item) => [item.sha, item.data]));

    let inFlight = 0;
    let maxInFlight = 0;
    let totalRequests = 0;

    const adapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      pullConcurrency: 4,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      fetchImpl: async (url) => {
        totalRequests += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 15));
          const sha = String(url).split('/').pop()!;
          const data = bySha.get(sha);
          if (!data) return new Response('missing', { status: 404 });
          return new Response(data, { status: 200 });
        } finally {
          inFlight -= 1;
        }
      },
    });

    // Include duplicate digests and a 404 digest
    const requested = [...items.map((x) => x.sha), items[0]!.sha, items[1]!.sha, missingSha];
    const results = await adapter.pullMany(requested);

    assert.equal(results.size, items.length + 1);
    assert.equal(totalRequests, items.length + 1, 'duplicate digests must be deduplicated');
    assert.ok(maxInFlight <= 4, `concurrency exceeded bound 4: observed ${maxInFlight}`);
    assert.ok(maxInFlight >= 2, `expected concurrent pulls, observed maxInFlight=${maxInFlight}`);
    for (const item of items) {
      assert.deepEqual(results.get(item.sha)?.data, item.data);
    }
    assert.equal(results.get(missingSha), null);

    // Fatal 403 aborts sibling in-flight pulls cleanly
    const fatalSha = computeSha256('fatal-403-blob');
    let abortedSiblings = 0;
    const abortingAdapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://cas.invalid',
      pullConcurrency: 4,
      maxRetries: 3,
      retryBaseDelayMs: 1,
      fetchImpl: async (url, init) => {
        const sha = String(url).split('/').pop()!;
        if (sha === fatalSha) return new Response('denied', { status: 403 });
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedSiblings += 1;
            reject(init.signal?.reason ?? new Error('aborted'));
          }, { once: true });
        });
      },
    });
    await assert.rejects(
      abortingAdapter.pullMany([items[0]!.sha, items[1]!.sha, fatalSha, items[2]!.sha]),
      (err) => err instanceof CasHttpError && err.status === 403,
    );
    assert.ok(abortedSiblings >= 1, `expected sibling requests to be aborted, got ${abortedSiblings}`);
  });

  it('LocalCasBlobStore.get/getMany avoids double-retrying with CasHttpBlobSyncAdapter and serves local hits without network', async () => {
    const dir = makeTempDir('leaf-r67-cas-store-');
    try {
      const localData = Buffer.from('already-local');
      const remoteItems = Array.from({ length: 8 }, (_, i) => {
        const data = Buffer.from(`remote-blob-${i}`);
        return { sha: computeSha256(data), data };
      });
      const remoteMap = new Map(remoteItems.map((x) => [x.sha, x.data]));
      const failOnceSha = remoteItems[0]!.sha;
      const attemptsBySha = new Map<string, number>();
      let inFlight = 0;
      let maxInFlight = 0;

      const httpAdapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cas.invalid',
        maxRetries: 2,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
        pullConcurrency: 3,
        fetchImpl: async (url) => {
          const sha = String(url).split('/').pop()!;
          const count = (attemptsBySha.get(sha) ?? 0) + 1;
          attemptsBySha.set(sha, count);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await new Promise((resolve) => setTimeout(resolve, 10));
            if (sha === failOnceSha && count === 1) {
              return new Response('transient 503', { status: 503 });
            }
            const data = remoteMap.get(sha);
            return data ? new Response(data, { status: 200 }) : new Response('not found', { status: 404 });
          } finally {
            inFlight -= 1;
          }
        },
      });

      const store = new LocalCasBlobStore({
        rootDir: dir,
        remoteSync: httpAdapter,
        pullConcurrency: 3,
      });
      const localPut = store.putSync(localData);

      const batch = await store.getMany([localPut.sha256, ...remoteItems.map((x) => x.sha)]);
      assert.equal(batch.get(localPut.sha256)?.source, 'local');
      assert.equal(attemptsBySha.get(localPut.sha256), undefined, 'local hit must never touch remote');
      for (const item of remoteItems) {
        const got = batch.get(item.sha);
        assert.equal(got?.source, 'remote');
        assert.deepEqual(got?.data, item.data);
      }
      assert.equal(attemptsBySha.get(failOnceSha), 2, 'transient 503 retried once and succeeded');
      assert.ok(maxInFlight <= 3, `concurrency exceeded bound 3: observed ${maxInFlight}`);
      assert.ok(maxInFlight >= 2, `expected concurrent batch fetch, observed maxInFlight=${maxInFlight}`);

      // Second call must hit local cache for all blobs with zero remote requests
      const totalBefore = Array.from(attemptsBySha.values()).reduce((a, b) => a + b, 0);
      const cached = await store.pullMany([localPut.sha256, ...remoteItems.map((x) => x.sha)]);
      const totalAfter = Array.from(attemptsBySha.values()).reduce((a, b) => a + b, 0);
      assert.equal(totalAfter, totalBefore);
      for (const item of remoteItems) {
        assert.equal(cached.get(item.sha)?.source, 'local');
      }

      // Verify zero double-retry on persistent 503 through LocalCasBlobStore.get()
      const persistent503Sha = computeSha256('persistent-503-via-store');
      let persistentAttempts = 0;
      const storePersistent = new LocalCasBlobStore({
        rootDir: dir,
        remoteSync: new CasHttpBlobSyncAdapter({
          baseUrl: 'https://cas.invalid',
          maxRetries: 2,
          retryBaseDelayMs: 1,
          retryMaxDelayMs: 5,
          fetchImpl: async () => {
            persistentAttempts += 1;
            return new Response('down', { status: 503 });
          },
        }),
      });
      await assert.rejects(storePersistent.get(persistent503Sha), (err) => err instanceof CasHttpError && err.status === 503);
      assert.equal(persistentAttempts, 3, 'must not double-retry across LocalCasBlobStore and CasHttpBlobSyncAdapter');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('LocalCasBlobStore retries custom RemoteBlobSyncAdapter transient failures and uses bounded concurrency fallback in getMany', async () => {
    const dir = makeTempDir('leaf-r67-custom-adapter-');
    try {
      const items = Array.from({ length: 6 }, (_, i) => {
        const data = Buffer.from(`custom-remote-${i}`);
        return { sha: computeSha256(data), data };
      });
      const bySha = new Map(items.map((x) => [x.sha, x.data]));
      const attempts = new Map<string, number>();
      let inFlight = 0;
      let maxInFlight = 0;
      const forbiddenSha = computeSha256('custom-403');

      const customAdapter: RemoteBlobSyncAdapter = {
        async push() {},
        async pull(sha256) {
          const n = (attempts.get(sha256) ?? 0) + 1;
          attempts.set(sha256, n);
          if (sha256 === forbiddenSha) {
            throw Object.assign(new Error('forbidden'), { status: 403 });
          }
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await new Promise((resolve) => setTimeout(resolve, 12));
            if (sha256 === items[0]!.sha && n <= 2) {
              throw Object.assign(new Error('service unavailable'), { status: 503 });
            }
            const data = bySha.get(sha256);
            return data ? { data, codec: 'raw' } : null;
          } finally {
            inFlight -= 1;
          }
        },
      };

      const store = new LocalCasBlobStore({
        rootDir: dir,
        remoteSync: customAdapter,
        pullMaxRetries: 3,
        pullRetryBaseDelayMs: 1,
        pullRetryMaxDelayMs: 5,
        pullConcurrency: 3,
      });

      const res = await store.getMany(items.map((x) => x.sha));
      assert.equal(attempts.get(items[0]!.sha), 3);
      assert.ok(maxInFlight <= 3, `fallback concurrency exceeded bound 3: observed ${maxInFlight}`);
      assert.ok(maxInFlight >= 2, `expected concurrent fallback pulls, observed maxInFlight=${maxInFlight}`);
      for (const item of items) {
        assert.deepEqual(res.get(item.sha)?.data, item.data);
      }

      // Custom adapter 403 fails fast without retrying
      await assert.rejects(store.get(forbiddenSha), /forbidden/);
      assert.equal(attempts.get(forbiddenSha), 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LocalCasBlobStore mutable .ref vs immutable putSync EEXIST semantics', () => {
  it('[P2-#5] LocalCasBlobStore.writeTraceAtomic rethrows EEXIST/EPERM on mutable .ref rename while immutable putSync still deduplicates on EEXIST', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3679-p25-'));
    const origRenameSync = fs.renameSync;
    try {
      const store = new LocalCasBlobStore({ rootDir: tmpRoot });
      store.writeTraceAtomic('trace-mutable-1', 'version-1');
      assert.equal(store.readTrace('trace-mutable-1'), 'version-1');

      // Inject EEXIST on .ref rename -> writeTraceAtomic MUST rethrow (not silently lose update)
      (fs as { renameSync: typeof fs.renameSync }).renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
        if (String(newPath).endsWith('.ref')) {
          const err = new Error('Simulated EEXIST on ref rename') as NodeJS.ErrnoException;
          err.code = 'EEXIST';
          throw err;
        }
        return origRenameSync(oldPath, newPath);
      }) as typeof fs.renameSync;

      assert.throws(
        () => store.writeTraceAtomic('trace-mutable-1', 'version-2'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EEXIST',
      );
      // Original ref remains intact and wasn't silently reported as updated
      assert.equal(store.readTrace('trace-mutable-1'), 'version-1');

      // Inject EPERM on .ref rename -> writeTraceAtomic MUST rethrow
      (fs as { renameSync: typeof fs.renameSync }).renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
        if (String(newPath).endsWith('.ref')) {
          const err = new Error('Simulated EPERM on ref rename') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          throw err;
        }
        return origRenameSync(oldPath, newPath);
      }) as typeof fs.renameSync;

      assert.throws(
        () => store.writeTraceAtomic('trace-mutable-1', 'version-3'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EPERM',
      );

      // Immutable putSync hitting concurrent EEXIST on blob rename MUST still succeed as deduplicated
      const payload = 'immutable-concurrent-blob-i3679';
      (fs as { renameSync: typeof fs.renameSync }).renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
        // Simulate concurrent writer winning the rename right before us
        origRenameSync(oldPath, newPath);
        const err = new Error('Simulated concurrent EEXIST on immutable blob') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      }) as typeof fs.renameSync;

      const putRes = store.putSync(payload);
      assert.equal(putRes.deduplicated, true);
      assert.equal(store.getSync(putRes.sha256)?.data.toString('utf8'), payload);
    } finally {
      (fs as { renameSync: typeof fs.renameSync }).renameSync = origRenameSync;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('CAS return dedup, bounded concurrent push, and zero-Buffer streaming hydration', () => {
  it('syncManyToRemote uses POST /api/node/cas/missing dedup + bounded concurrent PUTs, and falls back to concurrent HEAD on 404', async () => {
    const dir = makeTempDir('leaf-i4867-push-dedup-');
    try {
      const remoteExisting = new Set<string>();
      const putShas: string[] = [];
      let missingPosts = 0;
      let headCalls = 0;
      let inFlightPuts = 0;
      let maxInFlightPuts = 0;
      let disableMissingRoute = false;

      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cas.invalid',
        pushConcurrency: 6,
        maxRetries: 1,
        retryBaseDelayMs: 1,
        fetchImpl: async (url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const u = String(url);
          if (method === 'POST' && u.endsWith('/api/node/cas/missing')) {
            missingPosts += 1;
            if (disableMissingRoute) return new Response('not found', { status: 404 });
            const parsed = JSON.parse(Buffer.from(init!.body as Uint8Array).toString('utf8')) as { digests: string[] };
            const missing = parsed.digests.filter((d) => !remoteExisting.has(d));
            return new Response(JSON.stringify({ ok: true, missing }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          const sha = u.split('/').pop()!;
          if (method === 'HEAD') {
            headCalls += 1;
            await new Promise((r) => setTimeout(r, 5));
            return new Response(null, { status: remoteExisting.has(sha) ? 200 : 404 });
          }
          if (method === 'PUT') {
            inFlightPuts += 1;
            maxInFlightPuts = Math.max(maxInFlightPuts, inFlightPuts);
            try {
              await new Promise((r) => setTimeout(r, 15));
              putShas.push(sha);
              remoteExisting.add(sha);
              return new Response(JSON.stringify({ ok: true, sha256: sha, deduplicated: false }), { status: 200 });
            } finally {
              inFlightPuts -= 1;
            }
          }
          return new Response('unexpected', { status: 500 });
        },
      });

      const store = new LocalCasBlobStore({ rootDir: dir, remoteSync: adapter });
      const shas: string[] = [];
      for (let i = 0; i < 22; i += 1) {
        shas.push(store.putSync(Buffer.from(`return-artifact-${i}`)).sha256);
      }
      // Pre-seed 10 blobs as already present on Gateway
      for (let i = 0; i < 10; i += 1) remoteExisting.add(shas[i]!);

      // 1) Batch POST /api/node/cas/missing + bounded concurrent PUT (concurrency=6)
      assert.equal(await store.syncManyToRemote(shas, { concurrency: 6 }), true);
      assert.equal(missingPosts, 1, 'should probe all 22 digests in a single POST /api/node/cas/missing');
      assert.equal(headCalls, 0, 'should not issue individual HEAD calls when /missing succeeds');
      assert.equal(putShas.length, 12, 'must PUT only the 12 missing blobs and skip 10 existing blobs');
      assert.deepEqual(new Set(putShas), new Set(shas.slice(10)));
      assert.ok(maxInFlightPuts >= 2 && maxInFlightPuts <= 6, `expected bounded concurrency in [2,6], got ${maxInFlightPuts}`);

      // 2) Single syncToRemote performs HEAD dedup and skips PUT when already present
      const putsBeforeSingle = putShas.length;
      assert.equal(await store.syncToRemote(shas[0]!), true);
      assert.equal(headCalls, 1);
      assert.equal(putShas.length, putsBeforeSingle, 'syncToRemote must skip PUT on HEAD 200');

      // 3) Fallback to bounded concurrent HEAD when Gateway returns 404 on /api/node/cas/missing
      disableMissingRoute = true;
      const fallbackShas: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        fallbackShas.push(store.putSync(Buffer.from(`fallback-artifact-${i}`)).sha256);
      }
      for (let i = 0; i < 4; i += 1) remoteExisting.add(fallbackShas[i]!);
      putShas.length = 0;
      headCalls = 0;
      maxInFlightPuts = 0;

      assert.equal(await store.syncManyToRemote(fallbackShas, { concurrency: 4 }), true);
      assert.equal(headCalls, 10, 'fallback must HEAD all 10 digests');
      assert.equal(putShas.length, 6, 'fallback must PUT only the 6 missing digests');
      assert.deepEqual(new Set(putShas), new Set(fallbackShas.slice(4)));
      assert.ok(maxInFlightPuts >= 2 && maxInFlightPuts <= 4, `expected bounded fallback concurrency in [2,4], got ${maxInFlightPuts}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hydrateMany streams remote blobs directly to disk via pullToFile with zero retained Buffer payloads (raw & zstd) and cleans up on corruption', async () => {
    const dirRaw = makeTempDir('leaf-i4867-hydrate-raw-');
    const dirZst = makeTempDir('leaf-i4867-hydrate-zst-');
    try {
      const items = Array.from({ length: 12 }, (_, i) => {
        const buf = Buffer.alloc(256 * 1024, (i + 1) & 0xff);
        buf.writeUInt32BE(i, 0);
        return { sha: computeSha256(buf), data: buf };
      });
      const bySha = new Map(items.map((it) => [it.sha, it.data]));
      const corruptSha = computeSha256(Buffer.from('expected-valid-payload'));
      let fetchCount = 0;

      const makeStreamResponse = (buf: Buffer) => {
        let offset = 0;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= buf.byteLength) {
              controller.close();
              return;
            }
            const next = Math.min(offset + 32 * 1024, buf.byteLength);
            controller.enqueue(Uint8Array.from(buf.subarray(offset, next)));
            offset = next;
          },
        }), { status: 200, headers: { 'content-length': String(buf.byteLength) } });
      };

      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cas.invalid',
        pullConcurrency: 4,
        maxRetries: 0,
        fetchImpl: async (url) => {
          fetchCount += 1;
          const sha = String(url).split('/').pop()!;
          if (sha === corruptSha) {
            return makeStreamResponse(Buffer.from('tampered-corrupt-stream'));
          }
          const data = bySha.get(sha);
          return data ? makeStreamResponse(data) : new Response('not found', { status: 404 });
        },
      });

      for (const [rootDir, defaultCodec] of [[dirRaw, 'raw'], [dirZst, 'zstd']] as const) {
        fetchCount = 0;
        const store = new LocalCasBlobStore({ rootDir, remoteSync: adapter, defaultCodec, pullConcurrency: 4 });
        const hydrated = await store.hydrateMany(items.map((x) => x.sha));
        assert.equal(hydrated.size, items.length);
        assert.equal(fetchCount, items.length);

        for (const item of items) {
          const entry = hydrated.get(item.sha);
          assert.ok(entry, `missing hydrated entry for ${item.sha}`);
          assert.equal(entry.source, 'remote');
          assert.equal(entry.codec, defaultCodec);
          assert.equal('data' in entry, false, 'HydrateBlobResult must never retain payload Buffer in memory');
          assert.equal(fs.existsSync(entry.localPath), true);
          assert.deepEqual(store.getSync(item.sha)?.data, item.data);
        }

        // Second hydrateMany serves entirely from local disk with zero network fetches
        const cached = await store.hydrateMany(items.map((x) => x.sha));
        assert.equal(fetchCount, items.length);
        for (const item of items) {
          assert.equal(cached.get(item.sha)?.source, 'local');
        }

        // Corrupted stream throws BlobIntegrityError and leaves zero .tmp.* or target files
        await assert.rejects(store.hydrate(corruptSha), BlobIntegrityError);
        const tmpFiles: string[] = [];
        for (const d of fs.readdirSync(rootDir, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          for (const f of fs.readdirSync(path.join(rootDir, d.name))) {
            if (f.includes('.tmp.') || f.startsWith(corruptSha)) tmpFiles.push(f);
          }
        }
        assert.deepEqual(tmpFiles, [], 'no .tmp.* or corrupt target file may remain after integrity failure');
      }
    } finally {
      fs.rmSync(dirRaw, { recursive: true, force: true });
      fs.rmSync(dirZst, { recursive: true, force: true });
    }
  });

  it('syncToRemote & syncManyToRemote propagate { signal, timeoutMs } to push and abort in-flight sibling PUTs on caller cancel or failure', async () => {
    const dir = makeTempDir('leaf-i3519-push-signal-');
    try {
      let inFlightPuts = 0;
      const abortedShas: string[] = [];
      let allPutsStartedResolve!: () => void;
      const allPutsStarted = new Promise<void>((r) => {
        allPutsStartedResolve = r;
      });

      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cas.invalid',
        timeoutMs: 120_000,
        pushConcurrency: 3,
        fetchImpl: async (url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const u = String(url);
          if (method === 'POST' && u.endsWith('/api/node/cas/missing')) {
            const parsed = JSON.parse(Buffer.from(init!.body as Uint8Array).toString('utf8')) as { digests: string[] };
            return Response.json({ ok: true, missing: parsed.digests });
          }
          if (method === 'PUT') {
            const sha = u.split('/').pop()!;
            inFlightPuts += 1;
            if (inFlightPuts === 3) allPutsStartedResolve();
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => {
                  inFlightPuts -= 1;
                  abortedShas.push(sha);
                  reject(init.signal?.reason ?? new Error('aborted'));
                },
                { once: true },
              );
            });
          }
          return new Response('unexpected', { status: 500 });
        },
      });

      const store = new LocalCasBlobStore({ rootDir: dir, remoteSync: adapter });
      const shas = [
        store.putSync(Buffer.from('large-put-0')).sha256,
        store.putSync(Buffer.from('large-put-1')).sha256,
        store.putSync(Buffer.from('large-put-2')).sha256,
      ];

      const turnAbort = new AbortController();
      const syncPromise = store.syncManyToRemote(shas, {
        signal: turnAbort.signal,
        timeoutMs: 60_000,
        concurrency: 3,
      });
      await allPutsStarted;
      turnAbort.abort(new Error('turn_aborted_during_large_put'));

      await assert.rejects(() => syncPromise, /turn_aborted_during_large_put/);
      assert.equal(inFlightPuts, 0);
      assert.equal(abortedShas.length, 3, 'all 3 concurrent in-flight PUTs must abort immediately on caller abort');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reverse-proxy /api/node/cas/missing fallback & sanitized upload failure diagnostics', () => {
  it('probeMissing falls back to HEAD on proxy 401/403/302/HTML-200 while preserving fast-fail on genuine 401 HEAD', async () => {
    const shaPresent = computeSha256('i5255-already-present');
    const shaMissing = computeSha256('i5255-new-cargo-lock');

    for (const proxyMode of ['401', '403', '302', 'html200'] as const) {
      let missingPosts = 0;
      let headCalls = 0;
      const seenRedirects: Array<RequestRedirect | undefined> = [];
      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://console.example.invalid',
        authToken: 'valid-node-token',
        pushConcurrency: 2,
        fetchImpl: async (url, init) => {
          seenRedirects.push(init?.redirect);
          const method = (init?.method ?? 'GET').toUpperCase();
          const u = String(url);
          if (method === 'POST' && u.endsWith('/api/node/cas/missing')) {
            missingPosts += 1;
            if (proxyMode === '401') return new Response('401 Unauthorized (Authelia)', { status: 401 });
            if (proxyMode === '403') return new Response('403 Forbidden', { status: 403 });
            if (proxyMode === '302') {
              return new Response(null, { status: 302, headers: { location: 'https://auth.example.invalid/login' } });
            }
            return new Response('<html><body>Sign in</body></html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            });
          }
          if (method === 'HEAD') {
            headCalls += 1;
            const sha = u.split('/').pop()!;
            return new Response(null, { status: sha === shaPresent ? 200 : 404 });
          }
          return new Response('unexpected', { status: 500 });
        },
      });

      const firstMissing = await adapter.probeMissing([shaPresent, shaMissing]);
      assert.deepEqual(firstMissing, [shaMissing], `proxyMode=${proxyMode} must identify missing digest via HEAD`);
      assert.equal(missingPosts, 1);
      assert.equal(headCalls, 2);
      assert.ok(seenRedirects.every((r) => r === 'manual'), 'all CAS HTTP requests must enforce redirect: manual');

      // Subsequent batch must skip POST /api/node/cas/missing because batchProbeUnsupported is cached
      const secondMissing = await adapter.probeMissing([shaPresent, shaMissing]);
      assert.deepEqual(secondMissing, [shaMissing]);
      assert.equal(missingPosts, 1, `proxyMode=${proxyMode} must cache batchProbeUnsupported after HEAD succeeds`);
      assert.equal(headCalls, 4);
    }

    // Genuine invalid/revoked credentials (both POST /missing and HEAD /:sha return 401) must still throw 401
    // and must NOT cache batchProbeUnsupported if transient auth recovers later.
    let genuineAuthorized = false;
    let genuineMissingPosts = 0;
    const genuineAdapter = new CasHttpBlobSyncAdapter({
      baseUrl: 'https://console.example.invalid',
      authToken: 'revoked-token',
      fetchImpl: async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        const u = String(url);
        if (!genuineAuthorized) {
          if (method === 'POST' && u.endsWith('/api/node/cas/missing')) genuineMissingPosts += 1;
          return new Response('{"ok":false,"error":{"code":"UNAUTHORIZED","message":"Invalid or revoked node credentials"}}', {
            status: 401,
          });
        }
        if (method === 'POST' && u.endsWith('/api/node/cas/missing')) {
          genuineMissingPosts += 1;
          return Response.json({ ok: true, missing: [shaMissing] });
        }
        return new Response(null, { status: 200 });
      },
    });
    await assert.rejects(
      () => genuineAdapter.probeMissing([shaPresent, shaMissing]),
      (err: unknown) => err instanceof CasHttpError && err.method === 'HEAD' && err.status === 401,
    );
    genuineAuthorized = true;
    assert.deepEqual(await genuineAdapter.probeMissing([shaPresent, shaMissing]), [shaMissing]);
    assert.equal(genuineMissingPosts, 2, 'must not cache batchProbeUnsupported when HEAD itself failed with 401');
  });

  it('syncManyToRemote falls back to direct PUT when proxy blocks both POST /missing and HEAD /:sha, and formats redacted upload errors', async () => {
    const dir = makeTempDir('leaf-i5255-put-fallback-');
    try {
      const putShas: string[] = [];
      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://console.example.invalid',
        authToken: 'valid-put-only-token',
        fetchImpl: async (url, init) => {
          const method = (init?.method ?? 'GET').toUpperCase();
          const u = String(url);
          if (method === 'POST' || method === 'HEAD') {
            return new Response('proxy blocks probe methods', { status: 403 });
          }
          if (method === 'PUT') {
            const sha = u.split('/').pop()!;
            putShas.push(sha);
            return Response.json({ ok: true, sha256: sha, deduplicated: false });
          }
          return new Response('unexpected', { status: 500 });
        },
      });
      const store = new LocalCasBlobStore({ rootDir: dir, remoteSync: adapter });
      const s1 = store.putSync('cargo-lock-bytes').sha256;
      const s2 = store.putSync('turn-output-bytes').sha256;
      assert.equal(await store.syncManyToRemote([s1, s2]), true);
      assert.deepEqual(new Set(putShas), new Set([s1, s2]));

      // Verify formatRemoteCasUploadError & formatCasUploadFailureReason structured extraction + secret redaction
      const secretTok = 'sk-proj-' + 'superSecretTokenValue1234567890abcdef';
      const httpErr = new CasHttpError(
        'PUT',
        s1,
        413,
        JSON.stringify({
          ok: false,
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message: `Request body too large at https://user:pass@cp.example.invalid/api/node/cas/${s1}?token=${secretTok} Bearer ${secretTok}`,
          },
        }),
      );
      const formattedHttp = formatRemoteCasUploadError('artifact', s1, httpErr);
      assert.match(formattedHttp, new RegExp(`^remote_cas_artifact_upload_failed:${s1}: HTTP PUT 413 \\(PAYLOAD_TOO_LARGE:`));
      assert.equal(formattedHttp.includes(secretTok), false, 'secret token must be redacted');
      assert.equal(formattedHttp.includes('user:pass'), false, 'inline URL userinfo must be stripped');

      const netCause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8443'), { code: 'ECONNREFUSED' });
      const fetchErr = new TypeError('fetch failed', { cause: netCause });
      const formattedNet = formatRemoteCasUploadError('output', s2, fetchErr);
      assert.equal(
        formattedNet,
        `remote_cas_output_upload_failed:${s2}: connect ECONNREFUSED 127.0.0.1:8443`,
      );
      const enospcErr = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      assert.equal(
        formatRemoteCasUploadError('artifact', s1, enospcErr),
        `remote_cas_artifact_upload_failed:${s1}: ENOSPC: no space left on device`,
      );
      assert.equal(formatCasUploadFailureReason(undefined), '');
      // Never degrade to bare `<sha256>` without diagnostic reason; support path suffix, HTML <title>, and DOMException name.
      assert.equal(
        formatRemoteCasUploadError('artifact', s1, undefined),
        `remote_cas_artifact_upload_failed:${s1}: unknown_upload_error`,
      );
      assert.equal(
        formatRemoteCasUploadError('artifact', s1, new Error(''), 'Cargo.lock'),
        `remote_cas_artifact_upload_failed:${s1}: unknown_upload_error [path=Cargo.lock]`,
      );
      assert.equal(
        formatRemoteCasUploadError('deliverable', s1, new DOMException('', 'AbortError'), 'report.html'),
        `remote_cas_deliverable_upload_failed:${s1}: AbortError [path=report.html]`,
      );
      const htmlProxyErr = new CasHttpError(
        'PUT',
        s1,
        403,
        '<!doctype html><html><head><title>403 Forbidden by WAF</title></head><body>blocked</body></html>',
      );
      assert.equal(
        formatRemoteCasUploadError('deliverable', s1, htmlProxyErr, 'blocked.bin'),
        `remote_cas_deliverable_upload_failed:${s1}: HTTP PUT 403 (403 Forbidden by WAF) [path=blocked.bin]`,
      );
      assert.equal(isRetryableCasPushError(new CasHttpError('PUT', s1, 503)), true);
      assert.equal(isRetryableCasPushError(new CasHttpError('PUT', s1, 429)), true);
      assert.equal(isRetryableCasPushError(new CasHttpError('PUT', s1, 408)), true);
      assert.equal(isRetryableCasPushError(new CasHttpError('PUT', s1, 403)), false);
      assert.equal(isRetryableCasPushError(new CasHttpError('PUT', s1, 413)), false);
      assert.equal(isRetryableCasPushError(new CasHttpError('PUT', s1, 507)), false);
      assert.equal(isRetryableCasPushError(enospcErr), false);
      assert.equal(isRetryableCasPushError(new Error('remote_sync_unavailable')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds concurrent push/pushFromFile memory via maxPushInflightBytes and streams .zst decompression safely', async () => {
    const dir = makeTempDir('leaf-cas-http-budget-');
    try {
      assert.equal(DEFAULT_CAS_HTTP_MAX_PUSH_INFLIGHT_BYTES, 64 * 1024 * 1024);
      const kp = generateNodeEd25519Keypair();
      let inflight = 0;
      let peakInflight = 0;
      const uploaded = new Map<string, Buffer>();
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
      let firstEntered!: () => void;
      const firstStarted = new Promise<void>((resolve) => { firstEntered = resolve; });

      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'https://cp.example.invalid',
        nodeId: 'node-budget',
        privateKeyPem: kp.privateKeyPem,
        maxPushInflightBytes: 80 * 1024,
        fetchImpl: (async (input, init) => {
          const url = String(input);
          const sha = url.slice(url.lastIndexOf('/') + 1);
          inflight += 1;
          peakInflight = Math.max(peakInflight, inflight);
          if (uploaded.size === 0) {
            firstEntered();
            await firstGate;
          }
          const body = init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.alloc(0);
          uploaded.set(sha, body);
          inflight -= 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      });

      const b1 = Buffer.alloc(64 * 1024, 0x41);
      const b2 = Buffer.alloc(64 * 1024, 0x42);
      const s1 = computeSha256(b1);
      const s2 = computeSha256(b2);

      const p1 = adapter.push(s1, b1);
      await firstStarted;
      const p2 = adapter.push(s2, b2);
      // Aborted waiter queued behind the budget must reject immediately without leaking budget
      const ac = new AbortController();
      const b3 = Buffer.alloc(64 * 1024, 0x43);
      const p3 = adapter.push(computeSha256(b3), b3, undefined, { signal: ac.signal });
      ac.abort();
      await assert.rejects(p3, /AbortError|aborted/i);

      releaseFirst();
      await Promise.all([p1, p2]);
      assert.equal(peakInflight, 1, 'maxPushInflightBytes must serialize concurrent pushes exceeding memory budget');
      assert.deepEqual(uploaded.get(s1), b1);
      assert.deepEqual(uploaded.get(s2), b2);

      // pushFromFile streams .zst decompression and verifies SHA-256
      const zstPayload = Buffer.alloc(96 * 1024, 0x5a);
      const zstSha = computeSha256(zstPayload);
      const zstPath = path.join(dir, `${zstSha}.zst`);
      fs.writeFileSync(zstPath, zstdCompressSync(zstPayload));
      await adapter.pushFromFile(zstSha, zstPath);
      assert.deepEqual(uploaded.get(zstSha), zstPayload);

      // Integrity mismatch in pushFromFile throws BlobIntegrityError
      await assert.rejects(
        adapter.pushFromFile('a'.repeat(64), zstPath),
        (err: unknown) => err instanceof BlobIntegrityError,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
