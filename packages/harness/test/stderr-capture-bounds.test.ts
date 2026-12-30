import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import type { HarnessCapabilities, ProcessSpawner, SpawnedProcessHandle } from '../src/contracts/driver.ts';
import type { RawRecord } from '../src/contracts/records.ts';
import {
  createBoundedStderrBuffer,
  MAX_CAPTURED_STDERR_BYTES,
  StreamJsonSessionSpi,
} from '../src/drivers/stream-json-session.ts';

const STDERR_TEST_CAPS: HarnessCapabilities = {
  transport: 'stdio',
  supportsPersistentSession: false,
  supportsResume: false,
  supportsFork: false,
  supportsSteer: 'none',
  supportsInteractiveApprovals: false,
  supportsUserQuestions: false,
  supportsArtifacts: false,
  attribution: 'attributed',
  queue: { durable: false },
  refusedOptions: {},
};

interface SyntheticProcessRig {
  readonly spawner: ProcessSpawner;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly stdin: PassThrough;
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
}

function createSyntheticProcessRig(): SyntheticProcessRig {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const emitter = new EventEmitter();
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let killed = false;

  const fakeChild = Object.assign(emitter, {
    pid: 42_424,
    stdin,
    stdout,
    stderr,
    get exitCode() { return exitCode; },
    get signalCode() { return signalCode; },
    get killed() { return killed; },
    kill(sig?: NodeJS.Signals | number) {
      killed = true;
      signalCode = typeof sig === 'string' ? sig : 'SIGTERM';
      return true;
    },
  }) as unknown as ChildProcess;

  const handle: SpawnedProcessHandle = {
    child: fakeChild,
    pid: 42_424,
    killTree: async () => {
      killed = true;
      if (exitCode === null && signalCode === null) {
        signalCode = 'SIGTERM';
        emitter.emit('exit', null, 'SIGTERM');
        emitter.emit('close', null, 'SIGTERM');
      }
    },
    cleanup: async () => {},
  };

  const spawner: ProcessSpawner = {
    async spawn() {
      return handle;
    },
  };

  return {
    spawner,
    stdout,
    stderr,
    stdin,
    emitExit(code: number | null, signal: NodeJS.Signals | null = null) {
      exitCode = code;
      signalCode = signal;
      emitter.emit('exit', code, signal);
      emitter.emit('close', code, signal);
    },
  };
}

describe('Bounded stderr capture (64 KiB UTF-8 safe cap)', () => {
  it('strictly caps a single 10 MiB ASCII chunk to 64 KiB and accurately tracks dropped bytes', () => {
    const buf = createBoundedStderrBuffer();
    assert.equal(buf.maxBytes, MAX_CAPTURED_STDERR_BYTES);
    assert.equal(MAX_CAPTURED_STDERR_BYTES, 64 * 1024);

    const tenMiB = 10 * 1024 * 1024;
    const hugeChunk = 'E'.repeat(tenMiB);
    const res = buf.push(hugeChunk);

    assert.equal(res.capturedBytes, MAX_CAPTURED_STDERR_BYTES);
    assert.equal(res.droppedBytes, tenMiB - MAX_CAPTURED_STDERR_BYTES);
    assert.equal(buf.retainedBytes, MAX_CAPTURED_STDERR_BYTES);
    assert.equal(buf.droppedBytes, tenMiB - MAX_CAPTURED_STDERR_BYTES);
    assert.equal(buf.totalBytes, tenMiB);
    assert.equal(buf.truncated, true);
    assert.equal(Buffer.byteLength(buf.toString(), 'utf8'), MAX_CAPTURED_STDERR_BYTES);
    assert.equal(buf.retainedBytes + buf.droppedBytes, buf.totalBytes);

    // Subsequent chunks after truncation are dropped cleanly without growing retained buffer.
    const nextRes = buf.push('more-stderr');
    assert.equal(nextRes.captured, '');
    assert.equal(nextRes.capturedBytes, 0);
    assert.equal(nextRes.droppedBytes, 11);
    assert.equal(buf.retainedBytes, MAX_CAPTURED_STDERR_BYTES);
    assert.equal(buf.droppedBytes, tenMiB - MAX_CAPTURED_STDERR_BYTES + 11);
    assert.equal(buf.totalBytes, tenMiB + 11);
  });

  it('truncates multi-byte UTF-8 CJK and 4-byte emoji chunks at exact codepoint boundaries without U+FFFD corruption', () => {
    // 1. Single oversized 3-byte CJK chunk crossing 64 KiB boundary
    // 'aa' (2B) + 25_000 * '中' (75_000B) = 75_002B.
    // Remaining after 'aa' is 65_534B -> floor(65_534 / 3) = 21_844 chars = 65_532B -> total retained = 65_534B.
    const cjkBuf = createBoundedStderrBuffer();
    const cjkChunk = 'aa' + '中'.repeat(25_000);
    const cjkTotalBytes = Buffer.byteLength(cjkChunk, 'utf8');
    const cjkPush = cjkBuf.push(cjkChunk);

    assert.equal(cjkPush.capturedBytes, 65_534);
    assert.equal(cjkBuf.retainedBytes, 65_534);
    assert.equal(cjkBuf.droppedBytes, cjkTotalBytes - 65_534);
    assert.equal(cjkBuf.truncated, true);
    const cjkStr = cjkBuf.toString();
    assert.equal(Buffer.byteLength(cjkStr, 'utf8'), 65_534);
    assert.equal(cjkStr.includes('\uFFFD'), false, 'must not contain UTF-8 replacement character');
    assert.equal(cjkStr, 'aa' + '中'.repeat(21_844));

    // 2. Single oversized 4-byte emoji chunk crossing 64 KiB boundary
    // 'a' (1B) + 20_000 * '🚀' (80_000B) = 80_001B.
    // Remaining after 'a' is 65_535B -> floor(65_535 / 4) = 16_383 emojis = 65_532B -> total retained = 65_533B.
    const emojiBuf = createBoundedStderrBuffer();
    const emojiChunk = 'a' + '🚀'.repeat(20_000);
    const emojiTotalBytes = Buffer.byteLength(emojiChunk, 'utf8');
    const emojiPush = emojiBuf.push(emojiChunk);

    assert.equal(emojiPush.capturedBytes, 65_533);
    assert.equal(emojiBuf.retainedBytes, 65_533);
    assert.equal(emojiBuf.droppedBytes, emojiTotalBytes - 65_533);
    const emojiStr = emojiBuf.toString();
    assert.equal(Buffer.byteLength(emojiStr, 'utf8'), 65_533);
    assert.equal(emojiStr.includes('\uFFFD'), false, 'must not split surrogate pair or 4-byte UTF-8 sequence');
    assert.equal(emojiStr, 'a' + '🚀'.repeat(16_383));

    // 3. Chunked stream where remaining quota (2B) cannot fit a 3-byte char; subsequent ASCII must NOT splice past dropped char.
    const splitBuf = createBoundedStderrBuffer();
    splitBuf.push('a'.repeat(MAX_CAPTURED_STDERR_BYTES - 2));
    assert.equal(splitBuf.retainedBytes, MAX_CAPTURED_STDERR_BYTES - 2);
    assert.equal(splitBuf.truncated, false);

    const dropCjk = splitBuf.push('中文');
    assert.equal(dropCjk.captured, '');
    assert.equal(dropCjk.capturedBytes, 0);
    assert.equal(dropCjk.droppedBytes, 6);
    assert.equal(splitBuf.retainedBytes, MAX_CAPTURED_STDERR_BYTES - 2);
    assert.equal(splitBuf.truncated, true);

    const afterDrop = splitBuf.push('xy');
    assert.equal(afterDrop.captured, '');
    assert.equal(afterDrop.capturedBytes, 0);
    assert.equal(afterDrop.droppedBytes, 2);
    assert.equal(splitBuf.retainedBytes, MAX_CAPTURED_STDERR_BYTES - 2);
    assert.equal(splitBuf.droppedBytes, 8);
    assert.equal(splitBuf.totalBytes, MAX_CAPTURED_STDERR_BYTES - 2 + 8);
    assert.equal(splitBuf.toString(), 'a'.repeat(MAX_CAPTURED_STDERR_BYTES - 2));
  });

  it('StreamJsonSessionSpi enforces 64 KiB cap on a single 10 MiB stderr chunk across turn capture and emitted frames', async () => {
    const rig = createSyntheticProcessRig();
    const spi = new StreamJsonSessionSpi({
      driverId: 'test-stderr-cap',
      capabilities: STDERR_TEST_CAPS,
      spawner: rig.spawner,
      buildTurnSpawn: () => ({ bin: 'fake', args: [], cwd: process.cwd(), env: {} }),
      createLineAdapter: () => ({ parseLine: () => ({ frameType: 'test/empty', events: [] }) }),
    });

    const records: RawRecord[] = [];
    spi.subscribeRaw((rec) => records.push(rec));

    const outcome = await spi.prompt({ inputId: 'in-1', text: 'hello' });
    assert.equal(outcome.ok, true);

    // Push a single 10 MiB multi-byte UTF-8 chunk directly into child stderr in one event.
    const prefix = 'FATAL_HEAD:';
    const singleBigChunk = prefix + '中'.repeat(3_500_000); // > 10 MiB UTF-8
    const singleBigChunkBytes = Buffer.byteLength(singleBigChunk, 'utf8');
    assert.ok(singleBigChunkBytes > 10 * 1024 * 1024);

    rig.stderr.emit('data', singleBigChunk);

    const activeTurn = (spi as unknown as {
      activeTurn: {
        stderrBuf: {
          retainedBytes: number;
          droppedBytes: number;
          totalBytes: number;
          toString(): string;
        };
      } | null;
    }).activeTurn;
    assert.ok(activeTurn, 'activeTurn must exist before process exit');
    assert.ok(
      activeTurn.stderrBuf.retainedBytes <= MAX_CAPTURED_STDERR_BYTES,
      `retainedBytes=${activeTurn.stderrBuf.retainedBytes} must be <= ${MAX_CAPTURED_STDERR_BYTES}`,
    );
    assert.equal(
      activeTurn.stderrBuf.retainedBytes + activeTurn.stderrBuf.droppedBytes,
      singleBigChunkBytes,
    );
    assert.equal(activeTurn.stderrBuf.toString().includes('\uFFFD'), false);
    assert.ok(activeTurn.stderrBuf.toString().startsWith(prefix));

    rig.emitExit(1, null);
    await spi.whenTurnExited();

    const stderrFrames = records.filter(
      (r): r is Extract<RawRecord, { kind: 'frame' }> => r.kind === 'frame' && r.frameType === 'stream-json/stderr',
    );
    assert.equal(stderrFrames.length, 1);
    const frameNative = stderrFrames[0]!.native as {
      text: string;
      droppedBytes?: number;
      capturedDroppedBytes?: number;
      totalStderrDroppedBytes?: number;
    };
    const emittedBytes = Buffer.byteLength(frameNative.text, 'utf8');
    assert.ok(emittedBytes <= MAX_CAPTURED_STDERR_BYTES, `emitted stderr frame bytes=${emittedBytes} exceeded 64 KiB`);
    assert.equal(frameNative.text.includes('\uFFFD'), false);
    assert.equal(emittedBytes + (frameNative.droppedBytes ?? 0), singleBigChunkBytes);
    assert.equal(frameNative.capturedDroppedBytes, activeTurn.stderrBuf.droppedBytes);
    assert.equal(frameNative.totalStderrDroppedBytes, activeTurn.stderrBuf.droppedBytes);

    const stderrEvent = stderrFrames[0]!.events.find((e) => e.type === 'stderr_chunk');
    assert.ok(stderrEvent && stderrEvent.type === 'stderr_chunk');
    assert.equal(stderrEvent.text, frameNative.text);

    const turnEndedFrame = records.find(
      (r): r is Extract<RawRecord, { kind: 'frame' }> => r.kind === 'frame' && r.frameType === 'stream-json/turn_ended',
    );
    assert.ok(turnEndedFrame);
    const endNative = turnEndedFrame.native as { stderrDroppedBytes?: number };
    assert.equal(endNative.stderrDroppedBytes, activeTurn.stderrBuf.droppedBytes);

    const endEv = turnEndedFrame.events.find((e) => e.type === 'turn_ended');
    assert.ok(endEv && endEv.type === 'turn_ended' && endEv.outcome === 'failed');
    assert.ok(endEv.failure?.message.includes('FATAL_HEAD:'));
    assert.equal(endEv.failure?.message.includes('\uFFFD'), false);

    await spi.dispose();
  });

  it('StreamJsonSessionSpi handles real child process multi-MB stderr and clamps overflowing cancelGraceMs without timer warnings', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === 'TimeoutOverflowWarning' || warning.message.includes('32-bit signed integer')) {
        warnings.push(`${warning.name}: ${warning.message}`);
      }
    };
    process.on('warning', onWarning);
    try {
      const spi = new StreamJsonSessionSpi({
        driverId: 'test-real-stderr-cap',
        capabilities: STDERR_TEST_CAPS,
        cancelGraceMs: 1e20,
        buildTurnSpawn: () => ({
          bin: process.execPath,
          args: [
            '-e',
            "process.stderr.write('REAL_ERR:' + '🚀'.repeat(400_000), () => process.exit(2));",
          ],
          cwd: process.cwd(),
          env: process.env,
        }),
        createLineAdapter: () => ({ parseLine: () => ({ frameType: 'test/empty', events: [] }) }),
      });

      const records: RawRecord[] = [];
      spi.subscribeRaw((rec) => records.push(rec));

      const outcome = await spi.prompt({ inputId: 'real-1', text: 'go' });
      assert.equal(outcome.ok, true);
      await spi.whenTurnExited();

      const turnEndedFrame = records.find(
        (r): r is Extract<RawRecord, { kind: 'frame' }> => r.kind === 'frame' && r.frameType === 'stream-json/turn_ended',
      );
      assert.ok(turnEndedFrame);
      const endNative = turnEndedFrame.native as { stderrDroppedBytes?: number };
      const expectedTotalBytes = Buffer.byteLength('REAL_ERR:' + '🚀'.repeat(400_000), 'utf8');
      assert.ok(
        typeof endNative.stderrDroppedBytes === 'number' &&
          endNative.stderrDroppedBytes >= expectedTotalBytes - MAX_CAPTURED_STDERR_BYTES,
        `expected stderrDroppedBytes >= ${expectedTotalBytes - MAX_CAPTURED_STDERR_BYTES}, got ${String(endNative.stderrDroppedBytes)}`,
      );

      for (const rec of records) {
        if (rec.kind === 'frame' && rec.frameType === 'stream-json/stderr') {
          const text = (rec.native as { text?: string }).text ?? '';
          assert.ok(Buffer.byteLength(text, 'utf8') <= MAX_CAPTURED_STDERR_BYTES);
          assert.equal(text.includes('\uFFFD'), false);
        }
      }

      await spi.abort('stop');
      await spi.dispose();
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(warnings, [], 'overflowing cancelGraceMs must not emit TimeoutOverflowWarning');
    } finally {
      process.off('warning', onWarning);
    }
  });
});
