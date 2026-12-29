import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalCasBlobStore } from '../../node/src/index.ts';
import { openKernelDb, runCasGcAsync } from '../../kernel/src/index.ts';
import { NodeCasPolicy } from '../../node/src/index.ts';
import { startGatewayStack } from './helpers/stack.ts';

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeTempTracesDir(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-cas-reconcile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('NodeCasPolicy ledger reconciliation & compaction', () => {
  it('reopens an inode-replaced ledger before charging and preserves pending records across GC rotation', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const firstBlob = cas.putSync(Buffer.alloc(1024, 0x31), { compress: false });
    const secondBlob = cas.putSync(Buffer.alloc(1024, 0x32), { compress: false });
    const policy = new NodeCasPolicy(tracesDir, env);
    const ledgerPath = path.join(tracesDir, '.node-uploads.jsonl');
    try {
      // Leave the first charge queued, then emulate Kernel GC's atomic ledger
      // replacement before the policy's write microtask gets the old fd.
      assert.equal(policy.charge('mac-1', firstBlob.sha256, 1024), true);
      const replacement = `${ledgerPath}.gc-test`;
      fs.writeFileSync(replacement, '');
      fs.renameSync(replacement, ledgerPath);

      assert.equal(policy.charge('mac-1', secondBlob.sha256, 1024), true);
      await policy.flushWrites();
    } finally {
      policy.close();
    }

    const reopened = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(reopened.remaining('mac-1', sha256Hex('future')), 2048);
      const rows = fs.readFileSync(ledgerPath, 'utf8');
      assert.match(rows, new RegExp(firstBlob.sha256));
      assert.match(rows, new RegExp(secondBlob.sha256));
    } finally {
      reopened.close();
    }
  });

  it('waits for an in-flight write replay after GC replaces the ledger inode', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const blob = cas.putSync(Buffer.alloc(1024, 0x35), { compress: false });
    const secondBlob = cas.putSync(Buffer.alloc(1024, 0x36), { compress: false });
    const policy = new NodeCasPolicy(tracesDir, env);
    const ledgerPath = path.join(tracesDir, '.node-uploads.jsonl');
    const originalWrite = fs.write;
    const mutableFs = fs as { write: typeof fs.write };
    let writeCompleted: (() => void) | undefined;
    const writeStarted = new Promise<void>((resolve) => { writeCompleted = resolve; });
    mutableFs.write = ((
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | null,
      callback: (err: NodeJS.ErrnoException | null, bytesWritten: number, writtenBuffer: Buffer) => void,
    ) => originalWrite(fd, buffer, offset, length, position, (err, bytesWritten, writtenBuffer) => {
      writeCompleted?.();
      writeCompleted = undefined;
      setTimeout(() => callback(err, bytesWritten, writtenBuffer), 25);
    })) as typeof fs.write;
    try {
      assert.equal(policy.charge('mac-1', blob.sha256, 1024), true);
      const flushed = policy.flushWrites();
      // The write syscall has completed, but its callback is held back so the
      // replacement lands while NodeCasPolicy still considers it in flight.
      await writeStarted;
      const replacement = `${ledgerPath}.gc-test`;
      fs.writeFileSync(replacement, '');
      fs.renameSync(replacement, ledgerPath);
      assert.equal(policy.charge('mac-1', secondBlob.sha256, 1024), true);
      await flushed;
      const rows = fs.readFileSync(ledgerPath, 'utf8');
      assert.match(rows, new RegExp(blob.sha256));
      assert.match(rows, new RegExp(secondBlob.sha256));
    } finally {
      mutableFs.write = originalWrite;
      policy.close();
    }
  });

  it('keeps a charged staged upload through Kernel CAS GC until its atomic commit', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const blob = cas.putSync(Buffer.alloc(1024, 0x41), { compress: false });
    const stagedPath = `${blob.localPath}.tmp.${process.pid}.i5386`;
    fs.renameSync(blob.localPath, stagedPath);
    fs.utimesSync(stagedPath, new Date(0), new Date(0));
    const db = openKernelDb(path.join(tracesDir, 'state.db'));
    const policy = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(policy.charge('mac-1', blob.sha256, 1024), true);
      await policy.flushWrites();
      const stats = await runCasGcAsync(db, tracesDir, { now: 1_800_000_000_000, unreferencedBlobGraceMs: 1_000 });
      assert.equal(stats.sweptBlobFiles, 0, 'the active staged upload must survive GC');
      assert.equal(fs.existsSync(stagedPath), true);
      fs.renameSync(stagedPath, blob.localPath);
    } finally {
      policy.close();
      db.close();
    }

    const reopened = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(reopened.remaining('mac-1', sha256Hex('future')), 3072);
    } finally {
      reopened.close();
    }
  });

  it('reclaims quota and compacts .node-uploads.jsonl on restart after CAS GC deletes blobs', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '2048',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const b1 = cas.putSync(Buffer.alloc(1024, 0x11));
    const b2 = cas.putSync(Buffer.alloc(1024, 0x22));
    const nextSha = sha256Hex(Buffer.alloc(64, 0x33));

    const first = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(first.charge('mac-1', b1.sha256, 1024), true);
      assert.equal(first.charge('mac-1', b2.sha256, 1024), true);
      assert.equal(first.remaining('mac-1', nextSha), 0);
      assert.equal(await first.reserve('mac-1', nextSha, 2048, 64), null);
    } finally {
      first.close();
    }

    // Simulate Kernel CAS GC deleting all blob files while preserving .node-uploads.jsonl.
    fs.rmSync(b1.localPath);
    fs.rmSync(b2.localPath);
    const ledgerPath = path.join(tracesDir, '.node-uploads.jsonl');
    assert.equal(fs.existsSync(ledgerPath), true);

    // Restart NodeCasPolicy: stale entries must be pruned and quota fully restored.
    const reopened = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(reopened.remaining('mac-1', nextSha), 2048);
      const reserved = await reopened.reserve('mac-1', nextSha, 2048, 64);
      assert.ok(reserved, 'reserve() must succeed after CAS GC + restart');
      reserved.release();
      assert.equal(fs.readFileSync(ledgerPath, 'utf8'), '');
    } finally {
      reopened.close();
    }
  });

  it('reconciles at runtime without restart when quota is tight and preserves live raw/zst blobs', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '2048',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const rawBlob = cas.putSync(Buffer.alloc(1024, 0x41), { compress: false });
    const zstBlob = cas.putSync(Buffer.alloc(1024, 0x42), { compress: true });
    const nextSha = sha256Hex(Buffer.alloc(512, 0x43));

    const policy = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(policy.charge('mac-1', rawBlob.sha256, 1024), true);
      assert.equal(policy.charge('mac-1', zstBlob.sha256, 1024), true);
      assert.equal(policy.remaining('mac-1', nextSha), 0);

      // Delete only the raw blob; keep the zst blob alive.
      fs.rmSync(rawBlob.localPath);

      // Without restarting, remaining() and reserve() reconcile and restore 1024 bytes.
      assert.equal(policy.remaining('mac-1', nextSha), 1024);
      const reserved = await policy.reserve('mac-1', nextSha, 2048, 1024);
      assert.ok(reserved, 'reserve() must succeed for freed 1024 bytes without restart');
      reserved.release();

      // Ledger must retain only the live zst blob record.
      const ledgerLines = fs.readFileSync(path.join(tracesDir, '.node-uploads.jsonl'), 'utf8').trim().split('\n');
      assert.equal(ledgerLines.length, 1);
      assert.deepEqual(JSON.parse(ledgerLines[0]!), ['mac-1', zstBlob.sha256, 1024]);
    } finally {
      policy.close();
    }
  });

  it('reclaims global quota from deleted/revoked nodes once their blobs are GCd', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '2048',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '2048',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const oldBlob = cas.putSync(Buffer.alloc(2048, 0x55));
    const newSha = sha256Hex(Buffer.alloc(1024, 0x66));

    const policy = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(policy.charge('revoked-node', oldBlob.sha256, 2048), true);
      assert.equal(policy.remaining('active-node', newSha), 0);

      // Simulate GC removing the revoked node's blob.
      fs.rmSync(oldBlob.localPath);

      assert.equal(policy.remaining('active-node', newSha), 2048);
      const reserved = await policy.reserve('active-node', newSha, 2048, 1024);
      assert.ok(reserved, 'active-node must reclaim global quota after revoked-node blobs are GCd');
      reserved.release();
      assert.equal(fs.readFileSync(path.join(tracesDir, '.node-uploads.jsonl'), 'utf8'), '');
    } finally {
      policy.close();
    }
  });

  it('does not prune an in-flight upload between charge() and commit() while its temp file is staged', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '2048',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '4096',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
    };
    const inFlightSha = sha256Hex(Buffer.alloc(1024, 0x77));
    const shardDir = path.join(tracesDir, inFlightSha.slice(0, 2));
    fs.mkdirSync(shardDir, { recursive: true });
    const tmpPath = path.join(shardDir, `${inFlightSha}.tmp.${process.pid}.abcdef123456`);
    fs.writeFileSync(tmpPath, Buffer.alloc(1024, 0x77));

    const policy = new NodeCasPolicy(tracesDir, env);
    try {
      const reserved = await policy.reserve('mac-1', inFlightSha, 2048, 1024);
      assert.ok(reserved);
      assert.equal(policy.charge('mac-1', inFlightSha, 1024), true);

      // Concurrent reconcile while staged tmp file exists must preserve the in-flight charge.
      assert.equal(policy.reconcile(), 0);
      assert.equal(policy.remaining('mac-1', sha256Hex('other')), 1024);

      // If commit fails and tmp file is cleaned up + reservation released, reconcile reclaims it.
      fs.rmSync(tmpPath);
      reserved.release();
      assert.equal(policy.reconcile(), 1);
      assert.equal(policy.remaining('mac-1', sha256Hex('other')), 2048);
    } finally {
      policy.close();
    }
  });
});

describe('NodeCasPolicy async coalesced ledger persistence (zero main-thread fsyncSync stall)', () => {
  it('charges 1,000 blobs immediately in memory without calling fs.fsyncSync or fs.writeFileSync, flushes durably, and survives reopen', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: String(1000 * 64 + 1024),
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: String(1000 * 64 + 2048),
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
      LEAF_NODE_CAS_FSYNC_DEBOUNCE_MS: '25',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const shas: string[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const payload = Buffer.alloc(64);
      payload.writeUInt32BE(i, 0);
      shas.push(cas.putSync(payload, { compress: false }).sha256);
    }

    const origFsyncSync = fs.fsyncSync;
    const origWriteFileSync = fs.writeFileSync;
    let fsyncSyncCalls = 0;
    let writeFileSyncCalls = 0;

    const policy = new NodeCasPolicy(tracesDir, env);
    try {
      (fs as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = ((fd: number) => {
        fsyncSyncCalls += 1;
        return origFsyncSync(fd);
      }) as typeof fs.fsyncSync;
      (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        writeFileSyncCalls += 1;
        return origWriteFileSync(...args);
      }) as typeof fs.writeFileSync;

      const t0 = performance.now();
      for (const sha of shas) {
        assert.equal(policy.charge('mac-1', sha, 64), true);
      }
      const elapsedMs = performance.now() - t0;

      // Quota accounting must take effect immediately in memory before any async disk I/O completes.
      assert.equal(policy.remaining('mac-1', sha256Hex('extra')), 1024);
      assert.equal(fsyncSyncCalls, 0, 'charge() must never call fs.fsyncSync on the main thread');
      assert.equal(writeFileSyncCalls, 0, 'charge() must never call fs.writeFileSync on the main thread');
      assert.ok(elapsedMs < 1_000, `1,000 charge() calls should be non-blocking, took ${elapsedMs.toFixed(1)}ms`);

      // flushWrites() makes every charged record visible on disk before commit().
      await policy.flushWrites();
      const ledgerPath = path.join(tracesDir, '.node-uploads.jsonl');
      const lines = fs.readFileSync(ledgerPath, 'utf8').trim().split('\n');
      assert.equal(lines.length, 1000);

      // flush() completes async fdatasync without using fsyncSync.
      await policy.flush();
      assert.equal(fsyncSyncCalls, 0, 'flush() must use async fdatasync, not fs.fsyncSync');
    } finally {
      (fs as { fsyncSync: typeof fs.fsyncSync }).fsyncSync = origFsyncSync;
      (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = origWriteFileSync;
      policy.close();
    }

    // Reopening replays all 1,000 live blobs accurately with zero lost charges.
    const reopened = new NodeCasPolicy(tracesDir, env);
    try {
      assert.equal(reopened.remaining('mac-1', sha256Hex('extra')), 1024);
      assert.equal(reopened.reconcile(), 0);
    } finally {
      reopened.close();
    }
  });

  it('resolves concurrent flushWrites() and flush() callers that join while a write or fdatasync is already in flight', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '1048576',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '1048576',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
      LEAF_NODE_CAS_FSYNC_DEBOUNCE_MS: '0',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const policy = new NodeCasPolicy(tracesDir, env);
    try {
      for (let i = 0; i < 40; i += 1) {
        const b = cas.putSync(Buffer.from(`concurrent-flush-${i}`), { compress: false });
        assert.equal(policy.charge('mac-1', b.sha256, b.rawBytes), true);
        // Fire multiple concurrent flushWrites() and flush() calls on the same tick while write/fdatasync are in flight.
        await Promise.all([
          policy.flushWrites(),
          policy.flushWrites(),
          policy.flush(),
          policy.flush(),
        ]);
      }
    } finally {
      policy.close();
    }
  });
});

describe('NodeCasPolicy GC cooldown reset, commit lifecycle, and 507 diagnostics', () => {
  it('clears reconcile cooldown immediately when Kernel CAS GC replaces the ledger inode with >=256 objects', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const objectCount = 260;
    const blobBytes = 32;
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: String(objectCount * blobBytes),
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: String(objectCount * blobBytes * 2),
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
      LEAF_NODE_CAS_RECONCILE_COOLDOWN_MS: '60000',
    };
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    const blobs: Array<{ sha256: string; localPath: string }> = [];
    for (let i = 0; i < objectCount; i += 1) {
      const payload = Buffer.alloc(blobBytes);
      payload.writeUInt32BE(i, 0);
      blobs.push(cas.putSync(payload, { compress: false }));
    }

    const policy = new NodeCasPolicy(tracesDir, env);
    try {
      for (const blob of blobs) {
        assert.equal(policy.charge('mac-1', blob.sha256, blobBytes), true);
      }
      await policy.flushWrites();

      const nextSha = sha256Hex('after-gc-rotation');
      // First quota check runs a noop reconcile while all 260 blobs are still on disk, arming the 60s cooldown.
      const blocked = await policy.reserveDetailed('mac-1', nextSha, 1024, 64);
      assert.equal(blocked.ok, false);
      assert.match(blocked.reason, /^node_quota_bytes:/);

      // Emulate Kernel CAS GC sweeping blobs and atomically replacing .node-uploads.jsonl within the cooldown window.
      for (const blob of blobs.slice(0, 10)) {
        fs.rmSync(blob.localPath);
      }
      const ledgerPath = path.join(tracesDir, '.node-uploads.jsonl');
      const replacement = `${ledgerPath}.gc-rotated`;
      fs.writeFileSync(
        replacement,
        blobs.slice(10).map((b) => JSON.stringify(['mac-1', b.sha256, blobBytes])).join('\n') + '\n',
        { mode: 0o600 },
      );
      fs.renameSync(replacement, ledgerPath);

      // Next reserveDetailed() must detect the rotated inode, clear the 60s noop cooldown, and immediately reclaim freed quota.
      const reserved = await policy.reserveDetailed('mac-1', nextSha, 1024, 64);
      assert.equal(reserved.ok, true, `expected reserveDetailed to reclaim quota after GC ledger rotation, got: ${reserved.ok ? 'ok' : reserved.reason}`);
      reserved.release();
      // Calling release() more than once must be idempotent.
      reserved.release();
    } finally {
      policy.close();
    }
  });

  it('prunes failed commits after finishCommit() even while another upload is staged, and surfaces structured 507 reasons over HTTP', async (t) => {
    const tracesDir = makeTempTracesDir(t);
    const failedSha = sha256Hex('failed-commit');
    const otherSha = sha256Hex('active-staged');
    const env: NodeJS.ProcessEnv = {
      LEAF_NODE_CAS_NODE_QUOTA_BYTES: '1024',
      LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '1536',
      LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
    };
    const policy = new NodeCasPolicy(tracesDir, env);
    try {
      const stagedOther = await policy.reserveDetailed('mac-2', otherSha, 1024, 256);
      assert.equal(stagedOther.ok, true);
      assert.equal(policy.charge('mac-1', failedSha, 1024), true);
      policy.finishCommit(failedSha);
      assert.equal(policy.reconcile(), 1);
      assert.equal(policy.remaining('mac-1', sha256Hex('fresh')), 1024);

      const neg = await policy.reserveDetailed('mac-1', sha256Hex('neg'), 1024, -1);
      assert.equal(neg.ok, false);
      assert.match(neg.reason, /^invalid_content_length:/);
      stagedOther.release();
    } finally {
      policy.close();
    }

    const stack = await startGatewayStack({
      prefix: 'leaf-cas-507-reason-',
      gatewayOptions: {
        nodeTokens: { 'node-a': 'tok-a', 'node-b': 'tok-b' },
        env: {
          LEAF_NODE_CAS_NODE_QUOTA_BYTES: '4',
          LEAF_NODE_CAS_TOTAL_QUOTA_BYTES: '6',
          LEAF_NODE_CAS_MIN_FREE_BYTES: '1',
        },
      },
      kernelOptions: { env: {} },
    });
    t.after(() => stack.cleanup());

    const put = (token: string, body: string) =>
      fetch(`${stack.baseUrl}/api/node/cas/${sha256Hex(body)}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
        body,
      });

    assert.equal((await put('tok-a', 'abcd')).status, 200);
    const nodeQuotaRes = await put('tok-a', 'e');
    assert.equal(nodeQuotaRes.status, 507);
    const nodeQuotaBody = (await nodeQuotaRes.json()) as { code?: string; error?: string };
    assert.equal(nodeQuotaBody.code, 'CAS_QUOTA_EXCEEDED');
    assert.match(String(nodeQuotaBody.error ?? ''), /node_quota_bytes: used=4\/4, requested=1/);

    const totalQuotaRes = await put('tok-b', 'xyz');
    assert.equal(totalQuotaRes.status, 507);
    const totalQuotaBody = (await totalQuotaRes.json()) as { code?: string; error?: string };
    assert.equal(totalQuotaBody.code, 'CAS_QUOTA_EXCEEDED');
    assert.match(String(totalQuotaBody.error ?? ''), /total_quota_bytes: used=4\/6, requested=3/);
  });

  it('projects activeTurnCount/activeLeases on GET /api/nodes and nodeId/deviceLabel on GET /api/resources', async (t) => {
    const stack = await startGatewayStack({
      prefix: 'leaf-node-lease-proj-',
      gatewayOptions: {
        env: {},
      },
      kernelOptions: { env: {} },
    });
    t.after(() => stack.cleanup());

    const nodeId = 'laptop-lease-proj-1';
    const startPairRes = await fetch(`${stack.baseUrl}/api/nodes/pair/start`, {
      method: 'POST',
      headers: { Origin: stack.baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceLabel: 'Dev Laptop Pro', ttlMs: 60_000 }),
    });
    assert.equal(startPairRes.status, 200);
    const minted = (await startPairRes.json()) as { ok: boolean; code: string };
    assert.ok(minted.ok && minted.code);
    const keyPair = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const claimRes = await fetch(`${stack.baseUrl}/api/nodes/pair/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: minted.code,
        nodeId,
        publicKeyPem,
        deviceLabel: 'Dev Laptop Pro',
        os: 'darwin',
        arch: 'arm64',
      }),
    });
    assert.equal(claimRes.status, 200);

    await stack.kernel.handleRequest({
      op: 'issue.create',
      issue: { id: 'I81', num: 81, title: 'Lease projection issue', status: 'doing', createdBy: 'user' },
    });
    await stack.kernel.handleRequest({
      op: 'actor.upsert',
      actor: {
        id: 'w-remote-lease',
        kind: 'worker',
        name: 'Remote Lease Worker',
        status: 'running',
        parentId: 'agent1',
        issueId: 'I81',
      },
    });
    await stack.kernel.handleRequest({
      op: 'actor.upsert',
      actor: {
        id: 'w-local-worker',
        kind: 'worker',
        name: 'Local Worker',
        status: 'running',
        parentId: 'agent1',
      },
    });

    const leaseCreatedAt = Date.now() - 5_000;
    const activeLease = {
      turnId: 'turn-proj-1',
      nodeId,
      leaseEpoch: 1,
      state: 'connected' as const,
      createdAt: leaseCreatedAt,
      updatedAt: leaseCreatedAt,
      disconnectedAt: null,
      graceExpiresAt: null,
      completedAt: null,
    };
    t.mock.method(stack.gateway.nodeBridge, 'listActiveTurnLeases', (filterNodeId?: string) =>
      !filterNodeId || filterNodeId === nodeId ? [activeLease] : [],
    );
    t.mock.method(stack.gateway.nodeTurnDispatcher, 'getActiveActorTurn', (actorId: string) =>
      actorId === 'w-remote-lease'
        ? { turnId: 'turn-proj-1', nodeId, issueId: 'I81', startedAt: leaseCreatedAt }
        : null,
    );
    t.mock.method(stack.gateway.nodeTurnDispatcher, 'getDispatchedTurnSummary', (turnId: string) =>
      turnId === 'turn-proj-1'
        ? { actorId: 'w-remote-lease', nodeId, issueId: 'I81', startedAt: leaseCreatedAt }
        : null,
    );

    // 1. GET /api/nodes projects activeTurnCount & activeLeases
    const nodesRes = await fetch(`${stack.baseUrl}/api/nodes`);
    assert.equal(nodesRes.status, 200);
    const nodesBody = (await nodesRes.json()) as {
      ok: boolean;
      nodes: Array<{
        nodeId: string;
        deviceLabel: string | null;
        activeTurnCount?: number;
        activeLeases?: Array<{ actorId: string | null; issueId: string | null; startedAt: number }>;
      }>;
    };
    const projectedNode = nodesBody.nodes.find((n) => n.nodeId === nodeId);
    assert.ok(projectedNode, 'expected paired node in GET /api/nodes');
    assert.equal(projectedNode.activeTurnCount, 1);
    assert.deepEqual(projectedNode.activeLeases, [
      { actorId: 'w-remote-lease', issueId: 'I81', startedAt: leaseCreatedAt },
    ]);

    // 2. GET /api/resources enriches remote active worker with nodeId & deviceLabel
    const resourcesRes = await fetch(`${stack.baseUrl}/api/resources`);
    assert.equal(resourcesRes.status, 200);
    const resourcesBody = (await resourcesRes.json()) as {
      blocks: {
        projects: {
          items: Array<{ id: string; nodeId?: string; deviceLabel?: string | null }>;
        };
      };
    };
    const remoteItem = resourcesBody.blocks.projects.items.find((w) => w.id === 'w-remote-lease');
    const localItem = resourcesBody.blocks.projects.items.find((w) => w.id === 'w-local-worker');
    assert.ok(remoteItem, 'expected remote worker in /api/resources');
    assert.equal(remoteItem.nodeId, nodeId);
    assert.equal(remoteItem.deviceLabel, 'Dev Laptop Pro');
    assert.ok(localItem, 'expected local worker in /api/resources');
    assert.equal(localItem.nodeId, undefined);
    assert.equal(localItem.deviceLabel, undefined);
  });
});
