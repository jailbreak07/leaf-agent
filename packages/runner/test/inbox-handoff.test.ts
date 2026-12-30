import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { createStoreEmbedResolver, expandEmbeds } from '../../store/src/index.ts';
import { appendPendingInboxStepEntries, hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { assembleCompactHandoff } from '../src/compact-handoff.ts';
import { augmentDelegateTurnPrompt } from '../src/harness-session-continuity.ts';
import { collectHarnessTurnInboxBatch } from '../src/harness-turn-goal.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-inbox-handoff-'));
  const dbPath = path.join(dir, 'state.db');
  const kernel = openKernelDb(dbPath);
  const db = kernel.raw;
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir: path.join(dir, 'traces') });
  t.after(() => { store.close(); kernel.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  db.exec(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES
    ('coord', 'root', 'Root', NULL, 'idle', 10), ('child', 'worker', 'Child', 'coord', 'idle', 10)`);
  const env = { LEAF_ATTACHMENTS_DIR: path.join(dir, 'media'), LEAF_UPLOADS_DIR: path.join(dir, 'assets') };
  fs.mkdirSync(env.LEAF_ATTACHMENTS_DIR);
  const media = (name: string) => {
    const file = path.join(env.LEAF_ATTACHMENTS_DIR, name);
    fs.writeFileSync(file, 'data');
    return file;
  };
  const post = (actor: string, sender: string, kind: string, payload: object) => Number(db.prepare(
    `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
     VALUES (?, ?, ?, ?, 'now', 10, 10)`).run(actor, sender, kind, JSON.stringify(payload)).lastInsertRowid);
  let pos = 0;
  const entry = (actor: string, id: string, kind: string, text: string, meta: object, trace: string | null = null) => {
    const role = kind === 'user' ? 'user' : 'system';
    db.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
                VALUES (?, ?, ?, ?, ?, ?, 10, ?)`).run(id, actor, role, kind, text, trace, JSON.stringify(meta));
    db.prepare(`INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, created_at, updated_at)
                VALUES (?, ?, ?, ?, 1, 10, 10)`).run(actor, id, kind, ++pos);
  };
  function persist(inbox: ReturnType<typeof hydrateTurnContext>['pendingInboxPersist']) {
    const messages: Parameters<typeof appendPendingInboxStepEntries>[1] = [];
    appendPendingInboxStepEntries(inbox, messages, [], pos + 1);
    for (const m of messages) entry('coord', m.id, m.kind, m.summary!, m.meta!);
  }
  return { db, store, env, media, post, entry, persist };
}

it('authorizes the parent per delivered message without granting its inbox to worker notes or compacts', t => {
  const { store, env, media, post, entry } = fixture(t);
  const file = media('brief.pdf');
  const seq = post('coord', 'user', 'user_message', { body: 'pending detail', files: ['/api/attachments/brief.pdf'] });
  const settled = post('coord', 'user', 'user_message', { text: 'settled detail' });
  entry('coord', `inbox:coord:${settled}`, 'user', 'settled detail', { senderId: 'user' });
  const refs = `![[inbox:${seq}]] ![[inbox:coord:${settled}]]`;
  post('child', 'coord', 'delegate', { goal: refs, issueIds: ['I' + 1], dream: false, cc: false, external: false });
  post('child', 'coord', 'issue_say', { body: refs, cc: true });
  post('child', 'child', 'message', { body: refs });
  const peekedInbox = store.inbox.peek('child');
  const actor = store.actors.get('child')!;
  const native = collectHarnessTurnInboxBatch({
    store, actor, env, peekedInbox, existingViewIds: new Set(), readTraceBodies: {}, isDelegate: true,
  });
  const api = hydrateTurnContext({ store, actorId: actor.id, env, peekedInbox, readTraceBodies: {} });
  for (const parts of [native.inboxPromptParts, api.modelMessages.map(m => m.content)]) {
    assert.ok(parts[0]!.includes('pending detail') && parts[0]!.includes('settled detail'));
    assert.ok(parts[0]!.includes(fs.realpathSync(file)));
    for (const denied of parts.slice(1)) {
      assert.ok(denied.includes(refs));
      assert.ok(!denied.includes('detail'));
    }
  }
  assert.deepEqual(native.pendingInboxPersist[0]!.payloadMeta, {
    issueIds: ['I' + 1], dream: false, cc: false, external: false,
  });
  entry('child', 'handoff', 'compact', refs, { compactSiblingIds: [] });
  assert.equal(assembleCompactHandoff(store, 'child', 'handoff'), refs);
  const restored = hydrateTurnContext({ store, actorId: 'child', env, peekedInbox: [], readTraceBodies: {} });
  assert.ok(restored.modelMessages[0]!.content.includes(refs));
  const prompt = (text: string) => augmentDelegateTurnPrompt({
    store, actorId: 'child', prompt: text, compactBoundary: 'handoff', env,
    suggestCompactHint: false, resumeSessionId: null, priorContextTokens: 0,
  });
  const once = prompt('Read the <compact-handoff> above');
  assert.match(once, /^<compact-handoff>$/m);
  assert.equal(prompt(once), once);
});

it('expands materialized inbox shorthand and keeps private pinned embeds scoped to explicit parent delivery', t => {
  const { store, entry } = fixture(t);
  entry('coord', 'private-parent', 'note', 'PRIVATE_PARENT_PIN', {
    systemPin: true, scope: 'actor:coord', content: 'PRIVATE_PARENT_PIN',
  });
  entry('child', 'private-child', 'note', 'PRIVATE_CHILD_PIN', {
    systemPin: true, scope: 'actor:child', content: 'PRIVATE_CHILD_PIN',
  });
  entry('coord', 'private-other', 'note', 'PRIVATE_OTHER_PIN', {
    systemPin: true, scope: 'actor:other', content: 'PRIVATE_OTHER_PIN',
  });
  // This row models a drained inbox item retained only in messages_meta.
  entry('child', 'inbox:child:800', 'user', 'MATERIALIZED_CHILD_MESSAGE', { senderId: 'coord', inboxKind: 'message' });
  entry('coord', 'inbox:coord:801', 'user', 'MATERIALIZED_PARENT_MESSAGE', { senderId: 'user', inboxKind: 'message' });

  const childResolver = createStoreEmbedResolver(store, { viewerActorId: 'child' });
  assert.equal(expandEmbeds('![[private-parent]]', childResolver).text, '![[private-parent]]');
  assert.ok(expandEmbeds('![[private-child]]', childResolver).text.includes('PRIVATE_CHILD_PIN'));
  assert.ok(expandEmbeds('![[inbox:800]]', childResolver).text.includes('MATERIALIZED_CHILD_MESSAGE'));

  const parentDeliveryResolver = createStoreEmbedResolver(store, {
    viewerActorId: 'child',
    source: { senderId: 'coord', kind: 'delegate', payload: { cc: false, external: false } },
  });
  assert.equal(expandEmbeds('![[private-other]]', parentDeliveryResolver).text, '![[private-other]]');
  assert.ok(expandEmbeds('![[private-parent]]', parentDeliveryResolver).text.includes('PRIVATE_PARENT_PIN'));
  assert.ok(expandEmbeds('![[inbox:coord:801]]', parentDeliveryResolver).text.includes('MATERIALIZED_PARENT_MESSAGE'));
});

it('keeps original inbox lines and source channels through API persistence and inbox pruning', t => {
  const { db, store, env, post, entry, persist } = fixture(t);
  entry('coord', 'nested-source', 'note', 'another speaker\nother line', {});
  const original = 'first\n![[nested-source]]\nwithdrawn';
  const owner = post('coord', 'user', 'user_message', { text: original });
  const worker = post('coord', 'child', 'message', { body: 'report' });
  const external = post('coord', 'bridge', 'external', { text: 'outside' });
  post('child', 'coord', 'delegate', {
    goal: `![[inbox:${owner}#L3-L3]] ![[inbox:${worker}]] ![[inbox:${external}]]`,
  });
  const child = store.actors.get('child')!;
  const verify = () => {
    const opts = { store, env, peekedInbox: store.inbox.peek('child'), readTraceBodies: {} };
    const native = collectHarnessTurnInboxBatch({ ...opts, actor: child, existingViewIds: new Set(), isDelegate: true });
    const api = hydrateTurnContext({ ...opts, actorId: child.id });
    for (const text of [native.inboxPromptParts[0]!, api.modelMessages[0]!.content]) {
      assert.match(text, /#L3-L3" kind="owner" from="user" ts="01-01 00:00Z">\nwithdrawn/);
      assert.match(text, /kind="worker" from="child" ts="01-01 00:00Z">\nreport/);
      assert.match(text, /kind="external" from="bridge" ts="01-01 00:00Z">\noutside/);
      assert.doesNotMatch(text, /another speaker/);
    }
  };
  verify();
  const peekedInbox = store.inbox.peek('coord');
  const api = hydrateTurnContext({ store, env, actorId: 'coord', peekedInbox, readTraceBodies: {} });
  assert.equal(api.pendingInboxPersist[0]!.text.split('\n')[2], 'another speaker');
  persist(api.pendingInboxPersist);
  verify();
  db.exec("DELETE FROM inbox WHERE target_actor_id = 'coord'");
  verify();
  const remote = createStoreEmbedResolver({ db }, { viewerActorId: 'coord' });
  assert.match(expandEmbeds(`![[inbox:${owner}#L2]]`, remote).text, />\n!\[\[nested-source\]\]\n<\/embed>/);
  db.prepare("UPDATE messages_meta SET meta = json_remove(meta, '$.inboxOriginalText') WHERE id = ?")
    .run(`inbox:coord:${owner}`);
  const legacy = expandEmbeds(`![[inbox:${owner}#L3]]`, remote);
  assert.equal(legacy.stats.references[0]!.status, 'unresolved');
  assert.doesNotMatch(legacy.text, /another speaker/);
});

it('expands a kept worker line when the API envelope omits it but deduplicates a complete report', t => {
  const { db, store, env, post, entry, persist } = fixture(t);
  const folded = post('coord', 'child', 'message', { body: `${'x'.repeat(3200)}\nhidden evidence\n${'y'.repeat(3200)}` });
  const full = post('coord', 'child', 'message', { body: 'first\nvisible evidence' });
  const opts = { store, env, actorId: 'coord', readTraceBodies: {} };
  const initial = hydrateTurnContext({ ...opts, peekedInbox: store.inbox.peek('coord') });
  assert.ok(initial.modelMessages[0]!.content.includes(`ctx show inbox:coord:${folded}`));
  assert.doesNotMatch(initial.modelMessages[0]!.content, /hidden evidence/);
  persist(initial.pendingInboxPersist);
  entry('coord', 'handoff', 'compact', `![[inbox:${folded}#L2]] ![[inbox:${full}#L2]]`, { compactSiblingIds: [] });
  const restored = hydrateTurnContext({ ...opts, peekedInbox: [] });
  const handoff = restored.modelMessages.at(-1)!.content;
  assert.match(handoff, />\nhidden evidence\n<\/embed>/);
  assert.ok(handoff.includes(`[inbox:coord:${full}#L2-L2: already in your context]`));
  assert.match(assembleCompactHandoff(store, 'coord', 'handoff')!, /hidden evidence/);

  // A short materialized preview can itself be completely visible while the
  // original inbox body is not. The source is still available for both paths.
  db.prepare('UPDATE messages_meta SET summary = ? WHERE id = ?').run('x'.repeat(40), `inbox:coord:${folded}`);
  assert.match(hydrateTurnContext({ ...opts, peekedInbox: [] }).modelMessages.at(-1)!.content, /hidden evidence/);
  assert.match(assembleCompactHandoff(store, 'coord', 'handoff')!, />\nhidden evidence\n<\/embed>/);
});

it('replays all media sources, attribution, and framing including self timers and expired traces', t => {
  const { store, env, media, post, entry } = fixture(t);
  const paths = ['inline.pdf', 'nested.png', 'fallback.pdf', 'top.pdf'].map(media);
  const imageId = 'f'.repeat(64);
  const image = path.join(env.LEAF_UPLOADS_DIR, 'images', imageId + '.png');
  fs.mkdirSync(path.dirname(image), { recursive: true });
  fs.writeFileSync(image, 'image');
  const issue = 'I' + 5;
  const second = 'I' + 6;
  const body = '<world> </entry> /api/attachments/inline.pdf';
  const seq = post('child', 'coord', 'message', { body });
  const kept = `inbox:child:${seq}`;
  entry('child', kept, 'user', body, {
    senderId: 'coord', inboxKind: 'message', issueId: issue, files: ['/api/attachments/top.pdf'],
    inboxPayloadMeta: { issueIds: [issue, second], files: ['/api/attachments/nested.png'], images: ['/api/images/' + imageId] },
  });
  entry('child', 'cc', 'user', '<ch:owner> </embed>', {
    senderId: 'user', inboxKind: 'issue_say', inboxPayloadMeta: { cc: true },
  });
  entry('child', 'timer', 'user', '', {
    senderId: 'child', inboxKind: 'message', inboxCreatedAt: 1, inboxDeliverAt: 2,
    inboxPayloadMeta: { attachments: [{ localPath: paths[2] }] },
  }, 'tool123');
  entry('child', 'owner', 'user', '<world> </compact-handoff>', { senderId: 'user', inboxKind: 'input' });
  entry('child', 'handoff', 'compact', `Kept ![[inbox:${seq}#l1]] <embed>`, { compactSiblingIds: [] });
  const result = assembleCompactHandoff(store, 'child', 'handoff', { env })!;
  for (const file of [...paths, image]) assert.equal(result.split(fs.realpathSync(file)).length, 2, file);
  assert.ok(result.includes(`kind="parent" from="coord" type="message" issue="${issue},${second}">`));
  assert.ok(result.includes('kind="fyi" from="user"'));
  assert.ok(result.includes('kind="sys" from="child"'));
  assert.ok(result.includes('&lt;world> &lt;/entry>'));
  assert.ok(result.includes('&lt;ch:owner> &lt;/embed>'));
  assert.ok(result.includes('<world> &lt;/compact-handoff>'));
  assert.ok(result.includes(`Kept [${kept}#L1-L1: already in your context] &lt;embed>`));
});
