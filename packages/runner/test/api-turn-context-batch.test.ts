import assert from 'node:assert/strict';
import { it } from 'node:test';
import { hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { createTestStore } from './helpers/kernel.ts';

it('hydrates active view entries in position order with one message read per 500 distinct IDs', t => {
  const { db: { raw: db }, store, cleanup } = createTestStore();
  t.after(cleanup);
  db.exec("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'root', 'idle', 1)");
  const message = db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
    VALUES (?, 'root', ?, ?, ?, ?, ?)`);
  const view = db.prepare(`INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, created_at, updated_at)
    VALUES ('root', ?, ?, ?, ?, 1, 1)`);
  const read = () => {
    const before = store.stats().sqliteReads;
    const result = hydrateTurnContext({ store, actorId: 'root', peekedInbox: [], readTraceBodies: {} });
    return { result, reads: store.stats().sqliteReads - before };
  };
  const compare = (expectedReads: number, expectedSavings: number) => {
    const batch = read();
    const prefetch = t.mock.method(store.messages, 'prefetch', () => {});
    const single = read();
    prefetch.mock.restore();
    assert.deepEqual(batch.result, single.result);
    assert.equal(single.reads - batch.reads, expectedSavings);
    assert.equal(batch.reads - fixedReads, expectedReads);
    return batch.result;
  };
  const fixedReads = read().reads;
  const add = (i: number) => {
    const id = `m-${i}`, role = i % 2 ? 'assistant' : 'user';
    message.run(id, role, role, `summary ${i}`, i, JSON.stringify({ content: `body ${i}`, senderId: role }));
    view.run(id, role, -i, 1);
  };
  db.exec('BEGIN');
  for (let i = 1; i <= 200; i++) add(i);
  view.run('inactive', 'user', 1, 0);
  db.exec('COMMIT');
  const { viewMetaSnapshots, modelMessages } = compare(1, 199);
  assert.deepEqual(viewMetaSnapshots.map(m => m.entryId), Array.from({ length: 200 }, (_, i) => `m-${200 - i}`));
  assert.match(modelMessages[0]!.content, /body 200/);
  db.exec('BEGIN');
  for (let i = 201; i <= 1001; i++) add(i);
  view.run('m-5', 'assistant', 2, 1);
  view.run('missing', 'note', 3, 1);
  message.run('canonical', 'system', 'note', 'restored', 10, '{"legacyId":"note-old"}');
  view.run('note-old', 'note', 4, 1);
  db.exec('COMMIT');
  const large = compare(4, 1000);
  assert.equal(large.viewMetaSnapshots.at(-2)?.kind, null);
  assert.equal(large.viewMetaSnapshots.at(-1)?.kind, 'note');
});
