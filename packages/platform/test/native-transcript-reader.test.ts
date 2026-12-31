import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { nativeTranscriptReader } from '../src/index.ts';

function keyFixture(): string {
  return ['sk', 'live', 'native-transcript-reader-fixture'].join('_');
}

function line(row: Record<string, unknown>): string {
  return JSON.stringify(row) + '\n';
}

describe('native transcript reader', () => {
  it('reads only transcript_full, freezes historical cutoffs, redacts records, and advances a verified cursor', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-native-reader-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'home');
    const logs = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'agy-session', '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const full = path.join(logs, 'transcript_full.jsonl');
    // This sibling is intentionally truncated. The reader must never select it.
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), line({ type: 'USER_INPUT', content: '[truncated]' }));
    const prompt = '<ch:owner>inspect the retained request</ch:owner>';
    const firstAt = Date.UTC(2026, 6, 1, 8);
    const secret = keyFixture();
    const initial = [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(firstAt).toISOString(), content: 'provider system' },
      { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(firstAt + 1_000).toISOString(), content: prompt },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(firstAt + 2_000).toISOString(), content: 'secret=' + secret },
    ];
    fs.writeFileSync(full, initial.map(line).join(''));
    const reader = nativeTranscriptReader('antigravity', { HOME: home }, root)!;
    const historical = await reader('agy-session', prompt, undefined, { cutoff: firstAt + 2_500 });
    assert.ok(historical);
    assert.equal(historical.source, 'agy-full');
    assert.equal(historical.records.length, 3);
    assert.equal(JSON.stringify(historical.records).includes(secret), false);
    const firstEnd = historical.end;
    fs.appendFileSync(full, line({
      step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
      created_at: new Date(firstAt + 10_000).toISOString(), content: 'future input must stay out',
    }));
    const frozen = await reader('agy-session', prompt, undefined, { cutoff: firstAt + 2_500 });
    assert.ok(frozen);
    assert.equal(frozen.records.length, 3);
    assert.equal(frozen.records.some(record => JSON.stringify(record).includes('future input')), false);
    const delta = await reader('agy-session', prompt, historical, { cutoff: firstAt + 20_000 });
    assert.ok(delta);
    assert.equal(delta.start, firstEnd);
    assert.equal(delta.records.length, 1);
  });

  it('rejects a symlinked provider root before opening a retained transcript', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-native-reader-link-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, 'home');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(outside, 'brain', 'session', '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'brain', 'session', '.system_generated', 'logs', 'transcript_full.jsonl'), line({
      type: 'USER_INPUT', content: 'must not escape profile', created_at: new Date().toISOString(),
    }));
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    fs.symlinkSync(path.join(outside), path.join(home, '.gemini', 'antigravity-cli'), 'dir');
    const reader = nativeTranscriptReader('agy', { HOME: home }, root)!;
    assert.equal(await reader('session', 'must not escape profile'), undefined);
  });
});
