import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readDeliverableFileView } from '../src/deliverables.ts';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-file-cache-'));
  fs.mkdirSync(path.join(root, 'deliverables'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { roots: [root], capSecret: 'test', at: 1 };
}

it('skips disk reads on settled 2 MiB previews while rebuilding per-request fields and preserving masking', async t => {
  const opts = fixture(t);
  const name = 'deliverables/brief.md';
  const file = path.join(opts.roots[0]!, name);
  const token = ['sk', 'x'.repeat(24)].join('-');
  const text = `# Report\n${token}\n`.padEnd(2 * 1024 * 1024, 'a');
  fs.writeFileSync(file, text);
  // The reader deliberately bypasses the cache within the racy stat window.
  await delay(80);
  const read = t.mock.method(fs, 'readSync');
  const start = performance.now();
  const first = readDeliverableFileView(name, 1, opts);
  const cold = performance.now() - start;
  assert.ok(first.ok);
  assert.ok(first.view.text?.includes('[redacted'));
  assert.ok(!first.view.text.includes(token));
  const reads = read.mock.callCount();
  assert.ok(reads > 0);
  const original = structuredClone(first);
  first.view.text = 'edited';
  first.view.live!.hash = 'edited';
  first.view.origin!.message = 'edited';
  first.view.assets!.names.push('edited');
  const hit = performance.now();
  const warm = readDeliverableFileView(name, 1, opts);
  const hot = performance.now() - hit;
  assert.deepStrictEqual(warm, original);
  const other = readDeliverableFileView(name, 2, { ...opts, message: 'different', from: 'reviewer', at: 2, versions: 7 });
  assert.ok(other.ok);
  assert.equal(other.view.text, original.view.text);
  assert.equal(other.view.at, 2);
  assert.deepStrictEqual(other.view.origin, { message: 'different', agent: 'reviewer' });
  assert.equal(other.view.v, 2);
  assert.equal(other.view.versions, 7);
  assert.match(other.view.raw!, /\/2\/raw$/);
  assert.equal(read.mock.callCount(), reads);
  t.diagnostic(`2 MiB Markdown cold ${cold.toFixed(2)} ms, hot ${hot.toFixed(2)} ms, zero repeated content reads`);
});

it('matches a fresh file after same-length overwrites, replacements and deletion', async t => {
  const opts = fixture(t);
  const name = 'deliverables/brief.md';
  const file = path.join(opts.roots[0]!, name);
  const stamp = new Date(1_700_000_000_000);
  fs.writeFileSync(file, 'version 0');
  fs.utimesSync(file, stamp, stamp);
  await delay(80);
  let previous = readDeliverableFileView(name, 1, opts);
  assert.ok(previous.ok);
  for (let i = 1; i <= 8; i++) {
    const fresh = fixture(t);
    const content = `version ${i}`;
    fs.writeFileSync(path.join(fresh.roots[0]!, name), content);
    const dest = i % 2 ? file : file + '.next';
    fs.writeFileSync(dest, content);
    fs.utimesSync(dest, stamp, stamp);
    if (dest !== file) fs.renameSync(dest, file);
    const updated = readDeliverableFileView(name, 1, opts);
    assert.deepStrictEqual(updated, readDeliverableFileView(name, 1, fresh));
    assert.ok(updated.ok);
    assert.notEqual(updated.view.hash, previous.view.hash);
    await delay(65);
    previous = readDeliverableFileView(name, 1, opts);
    assert.deepStrictEqual(previous, updated);
    assert.ok(previous.ok);
  }
  fs.unlinkSync(file);
  assert.equal(readDeliverableFileView(name, 1, opts).ok, false);
});

it('evicts least recently used previews and bypasses oversized files', async t => {
  const opts = fixture(t);
  const root = opts.roots[0]!;
  for (let i = 0; i <= 256; i++) fs.writeFileSync(path.join(root, 'deliverables', `${i}.md`), 'brief');
  fs.writeFileSync(path.join(root, 'deliverables', 'large.md'), Buffer.alloc(4 * 1024 * 1024 + 1));
  await delay(80);
  const view = (id: number | string) => assert.ok(readDeliverableFileView(`deliverables/${id}.md`, 1, opts).ok);
  for (let i = 0; i < 256; i++) view(i);
  view(0);
  view(256);
  const read = t.mock.method(fs, 'readSync');
  view(0);
  assert.equal(read.mock.callCount(), 0);
  view(1);
  assert.ok(read.mock.callCount() > 0);
  view('large');
  const before = read.mock.callCount();
  view('large');
  assert.ok(read.mock.callCount() > before);
});
