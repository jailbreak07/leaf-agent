import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { BoundaryMessageInput } from '../../kernel/src/index.ts';
import { expandEmbeds, type InboxRecord, type TraceSummary } from '../../store/src/index.ts';
import { formatChannelEnvelope } from '../src/harness-inbox-format.ts';
import { formatCompactHintEnvelope } from '../src/pi-core/compact.ts';
import { TurnTrace } from '../src/turn-trace.ts';
import { createTestStore } from './helpers/kernel.ts';

function inbox(text: string, seq = 1): InboxRecord {
  return {
    seq, targetActorId: 'root', senderId: 'user', kind: 'user_message', payload: { text },
    createdAt: 10, deliverAt: 10, refId: null, readUrgency: 'now', drainedAt: null, dedupKey: null,
  };
}

it('keeps plain inbox bytes in history and skips watermark hints without discarding the real trigger', async t => {
  const { store, db, tracesDir, cleanup } = createTestStore();
  t.after(cleanup);
  db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)");
  const text = 'real trigger';
  const item = inbox(text);
  const trace = new TurnTrace(store.actors.get('root')!, tracesDir, [item]);
  const result = expandEmbeds(text, { resolve: () => undefined });
  trace.expansion('inbox:root:1', item.kind, text, result);
  const received = formatChannelEnvelope(item, result.text);
  trace.received(item, received);
  const hint = formatCompactHintEnvelope({ level: 'hint_65', usedTokens: 65, capTokens: 100, tsMs: 10 });
  const request = trace.api({
    model: 'mock', system: 'system', tools: [], stream: false,
    messages: [{ role: 'user', content: received }, { role: 'user', content: hint }],
  }, false);
  assert.equal(request.sizes.embed.chars, 0);
  assert.equal(request.sizes.history.chars, received.length + 1 + hint.length);
  assert.deepEqual(request.embeds, []);
  const message: BoundaryMessageInput = { id: 'reply', role: 'assistant', kind: 'assistant', summary: 'done' };
  await trace.attach(message);
  assert.equal((message.meta!.contextSummary as TraceSummary).triggerPreview, received.replace(/\s+/g, ' '));
});

it('counts visible reference bodies once, excluding envelope, prose, duplicates and unresolved references', t => {
  const { store, db, tracesDir, cleanup } = createTestStore();
  t.after(cleanup);
  db.raw.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Root', 'idle', 10)");
  const original = 'Opening ![[a]] ![[a]] ![[absent]] closing';
  const item = inbox(original);
  const trace = new TurnTrace(store.actors.get('root')!, tracesDir, [item]);
  const result = expandEmbeds(original, {
    resolve: id => id === 'absent' ? undefined : { id, kind: 'note', text: id === 'a' ? 'outer ![[b]]' : 'inside' },
  });
  trace.expansion('inbox:root:1', item.kind, original, result);
  const received = formatChannelEnvelope(item, result.text);
  trace.received(item, received);
  const sizes = trace.cli(received, 'mock', 'main').sizes;
  assert.equal(sizes.embed.chars, result.stats.references[0]!.expandedChars);
  assert.equal(sizes.history.chars + sizes.embed.chars, received.length);
  const receipt = '<ch:worker>Opening … closing [ctx show inbox:root:1]</ch:worker>';
  trace.received(item, receipt);
  assert.equal(trace.cli(receipt, 'mock', 'main').sizes.embed.chars, 0);

  const worker = formatChannelEnvelope({ ...item, senderId: 'child', kind: 'message' }, result.text);
  trace.received(item, worker);
  const escaped = trace.cli(worker, 'mock', 'main').sizes;
  assert.equal(escaped.embed.chars, 'outer &lt;embed id="b" kind="note">\ninside\n&lt;/embed>'.length);
  assert.equal(escaped.embed.chars + escaped.history.chars, worker.length);

  trace.expansion('compact', 'compact', original, result);
  const handoff = `<compact-handoff>\n${result.text}\n</compact-handoff>`;
  trace.handoff(handoff);
  const compact = trace.cli(handoff, 'mock', 'main').sizes;
  assert.equal(compact.embed.chars, result.stats.references[0]!.expandedChars);
  assert.equal(compact.embed.chars + compact.handoff.chars, handoff.length);
  assert.equal(compact.history.chars, 0);
});
