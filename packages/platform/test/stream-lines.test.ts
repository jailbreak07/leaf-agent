import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { finished } from 'node:stream/promises';
import { describe, it } from 'node:test';
import { createNdjsonChunkHandler } from '../src/index.ts';

describe('NDJSON socket framing', () => {
  it('joins split UTF-8 sequences, skips blank lines and discards an unterminated final frame', async () => {
    const lines: string[] = [];
    const stream = new PassThrough().setEncoding('utf8');
    stream.on('data', createNdjsonChunkHandler({
      onLine: (line) => lines.push(line),
      limit: { maxFrameBytes: 10, onOversized: () => assert.fail('frame fits exactly') },
    }));

    // The two quotes, 3-byte and 4-byte characters, and CR exactly fill the cap.
    for (const byte of Buffer.from('"中🚀"\r')) stream.write(Buffer.from([byte]));
    assert.deepEqual(lines, []);
    stream.write('\n \n{}\n"中');
    stream.end('🚀"\n{"x":1}');
    await finished(stream);
    assert.deepEqual(lines, ['"中🚀"', '{}', '"中🚀"']);
  });

  it('rejects an oversized UTF-8 frame before dispatching later lines in the same chunk', () => {
    const lines: string[] = [];
    const read = createNdjsonChunkHandler({
      onLine: (line) => lines.push(line),
      limit: { maxFrameBytes: 5, onOversized: () => lines.push('oversized') },
    });
    read('{}\n"中');
    read('"\r\n{}\n');
    assert.deepEqual(lines, ['{}', 'oversized']);
  });

  it('stops within a coalesced chunk and ignores later data from a replaced socket', () => {
    const lines: string[] = [];
    const read = createNdjsonChunkHandler({
      onLine: (line) => lines.push(line),
      isStopped: () => lines.length > 0,
      limit: null,
    });
    read('{"a":');
    read('1}\n{}\n');
    read('{}\n');
    assert.deepEqual(lines, ['{"a":1}']);
  });

  it('scans and measures only new fragments of a large frame', (t) => {
    const chunk = 'x'.repeat(16 * 1024);
    const size = 64 * chunk.length;
    const lines: string[] = [];
    const read = createNdjsonChunkHandler({
      onLine: (line) => lines.push(line),
      limit: { maxFrameBytes: size, onOversized: () => assert.fail('unexpected overflow') },
    });
    // Measure work directly so the regression check is independent of CPU speed.
    const scans = t.mock.method(String.prototype, 'indexOf');
    const counts = t.mock.method(Buffer, 'byteLength');
    try {
      for (let i = 0; i < 64; i++) read(chunk);
      read('\n');
    } finally {
      scans.mock.restore();
      counts.mock.restore();
    }
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.length, size);
    const scanned = scans.mock.calls.reduce((n, call) => n + (call.this as string).length, 0);
    const counted = counts.mock.calls.reduce((n, call) => n + (call.result ?? 0), 0);
    assert.ok(scanned <= size + 1, 'newline search revisited buffered text');
    assert.ok(counted <= size, 'byte counting revisited buffered text');
  });
});
