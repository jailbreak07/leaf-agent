import assert from 'node:assert/strict';
import test from 'node:test';
import { brotliCompressSync, constants } from 'node:zlib';
import type { ReportStepSummary } from '../../store/src/index.ts';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

function bytes(value: unknown) {
  const json = JSON.stringify(value);
  return { raw: Buffer.byteLength(json), br4: brotliCompressSync(json, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
  }).byteLength };
}

// Deterministic, distinct outputs. Repeating one character would compress away
// the entire fixture and measure only the framing overhead.
function output(seed: number) {
  const data = Buffer.alloc(150 * 1024);
  for (let i = 0; i < data.length; i += 4) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    data.writeUInt32LE(seed >>> 0, i);
  }
  return data.toString('base64');
}

test('bootstrap and issue HTTP responses defer 200 KiB per report and restore the original steps', async t => {
  const issue = 'I' + 74;
  const stepsFor = (index: number) => [
    { kind: 'thinking', text: 'review', ts: index },
    { kind: 'tool', toolName: 'bash', summary: 'inspect', ts: index + 1, output: output(index) },
  ];
  const token = 'fixture-session';
  const stack = await startGatewayStack({
    gatewayOptions: { authPassphrase: token },
    seed({ raw }) {
      raw.exec(`INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
        VALUES ('root', 'root', 'Root', 'idle', -1, 0, 1)`);
      raw.prepare(`INSERT INTO issues (id, num, title, status, priority, created_at, updated_at)
        VALUES (?, 74, 'test', 'doing', 1, 1, 1)`).run(issue);
      const trace = raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
        VALUES (?, 'root', ?, 'assistant', 'delegate', 'internal', ?, ?)`);
      const post = raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
        VALUES ('user', 'root', ?, ?, ?, ?, ?)`);
      for (let i = 1; i <= 130; i++) {
        const turnId = String(i);
        trace.run('trace-' + i, turnId, i + 2, JSON.stringify({ steps: stepsFor(i), durationMs: 5000 }));
        post.run(i <= 80 ? 'issue_say' : 'message', i <= 80 ? issue : null,
          JSON.stringify({ text: 'report ' + i, turnId }), i + 2, i + 2);
      }
    },
  });
  t.after(stack.cleanup);
  const api = stack.baseUrl + '/api';
  const headers = { Authorization: 'Bearer ' + token };
  type Trace = { turnId: string; stepSummary: ReportStepSummary; steps?: unknown[]; durationMs: number };
  const boot = await fetchJson<{ recentMessages: { meta: Trace }[]; dbEpoch: string }>(api + '/bootstrap', { headers });
  const detail = await fetchJson<{ replies: Trace[] }>(api + '/issues/' + issue, { headers });
  assert.equal(boot.status, 200);
  assert.equal(detail.status, 200);
  assert.equal(boot.body.recentMessages.length, 50);
  assert.equal(detail.body.replies.length, 80);
  for (const [name, response, records] of [
    ['bootstrap', boot.body, boot.body.recentMessages.map(m => m.meta)],
    ['issue', detail.body, detail.body.replies],
  ] as const) {
    const after = bytes(response);
    const sample = records[0]!;
    const url = api + '/turn-steps?ref=' + encodeURIComponent(sample.stepSummary.ref);
    assert.equal((await fetchJson(url)).status, 401);
    assert.equal((await fetchJson(url + '&dbEpoch=old', { headers })).status, 410);
    const expanded = await fetchJson(url + '&dbEpoch=' + encodeURIComponent(boot.body.dbEpoch), { headers });
    assert.equal(expanded.status, 200);
    assert.deepEqual(expanded.body.steps, stepsFor(Number(sample.turnId)));
    // Restore only the old inline field on the real wire response for comparison.
    for (const record of records) {
      assert.equal(record.steps, undefined);
      assert.equal(record.stepSummary.count, 2);
      assert.equal(record.durationMs, 5000);
      Reflect.deleteProperty(record, 'stepSummary');
      record.steps = stepsFor(Number(record.turnId));
    }
    const before = bytes(response);
    t.diagnostic(`${name} raw ${before.raw} -> ${after.raw} B, br4 ${before.br4} -> ${after.br4} B`);
    assert.ok(before.raw / after.raw >= 50 && before.br4 / after.br4 >= 50);
    assert.ok(after.raw < 120_000);
  }
  const branch = api + '/turn-steps?actor=root&ref=trace-1';
  const round = await fetchJson(branch, { headers });
  assert.equal(round.status, 200);
  assert.deepEqual(round.body.steps, [{ ...stepsFor(1)[1], id: 'trace-1:tool:1' }]);
  assert.equal((await fetchJson(api + '/turn-steps?ref=trace-1', { headers })).status, 404);
  assert.equal((await fetchJson(api + '/turn-steps?actor=missing&ref=trace-1', { headers })).status, 404);
});
