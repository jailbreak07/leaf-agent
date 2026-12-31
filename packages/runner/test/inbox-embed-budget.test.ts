import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import { createTestStore } from './helpers/kernel.ts';
import { hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { collectHarnessTurnInboxBatch } from '../src/harness-turn-goal.ts';
import { buildHarnessTurnPrompts } from '../src/harness-turn-settlement.ts';
import { applyWorkerReportOverflowValve } from '../src/harness-inbox-format.ts';
import { drainMidTurnInboxIntoLastToolResult } from '../src/step-inbox-drain.ts';
import { remoteBatchContent, parseTrustedRoutingInboxRows } from '../../node/src/node-turn-routing/inbox-payload-routing.ts';
import { createStoreEmbedResolver } from '../../store/src/embed-resolver.ts';
import { estimateTokens } from '../../platform/src/index.ts';
import { EMBED_MAX_TOKENS } from '../src/pi-core/embed.ts';

function fixture(t: TestContext) {
  const { db: { raw: db }, store, cleanup } = createTestStore();
  t.after(cleanup);
  db.exec(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES
    ('root','root','Root',NULL,'idle',1), ('child','worker','Child','root','idle',1)`);
  const actor = store.actors.get('root')!;
  const addNote = (id: string, text: string, pos?: number, kind = 'note') => {
    db.prepare(`INSERT INTO messages_meta (id,actor_id,role,kind,summary,created_at,meta)
      VALUES (?,'root','system',?,?,1,'{}')`).run(id, kind, text);
    if (pos) db.prepare(`INSERT INTO view_entries (actor_id,entry_id,entry_kind,position,active,created_at,updated_at)
      VALUES ('root',?,?,?,1,1,1)`).run(id, kind, pos);
  };
  const post = (body: string, worker = false) => db.prepare(`INSERT INTO inbox
    (target_actor_id,sender_id,kind,payload,read_urgency,deliver_at,created_at)
    VALUES ('root',?,?,?,'soon',1,1)`).run(worker ? 'child' : 'user', worker ? 'message' : 'user_message', JSON.stringify({ body }));
  const options = () => ({
    store, actor, actorId: actor.id, env: {}, readTraceBodies: {}, peekedInbox: store.inbox.peek(actor.id),
    existingViewIds: new Set(store.view.entries(actor.id, true).map(e => e.entryId)), isDelegate: true,
  });
  return { actor, store, addNote, post, options };
}

it('shares visibility and a single UTF-8 budget on resume, in API hydration and in a tool result', t => {
  const { actor, store, addNote, post, options } = fixture(t);
  addNote('shown', 'x'.repeat(8100), 1);
  for (let i = 0; i < 4; i++) addNote('source' + i, 'Z'.repeat(100_000));
  for (const id of ['shown', 'source0', 'source0#L1', 'source1', 'source2', 'source3']) post(`![[${id}]]`);
  const prior = hydrateTurnContext({ ...options(), peekedInbox: [] }).modelMessages;
  const frozen = JSON.stringify(prior);
  const modelMessages = [...prior, { role: 'tool' as const, content: 'result' }];
  const drained = drainMidTurnInboxIntoLastToolResult({
    store, actorId: actor.id, seenInboxSeqs: new Set(), modelMessages, mode: 'tool_result_note',
    stepMessages: [{ id: 'tool', role: 'tool' }],
  });
  assert.equal(JSON.stringify(prior), frozen);
  assert.equal(drained.injectedCount, 6);
  for (const text of [
    collectHarnessTurnInboxBatch(options()).inboxPromptParts.join('\n'),
    hydrateTurnContext(options()).modelMessages.slice(1).map(m => m.content).join('\n'),
    drained.noteText!,
  ]) {
    assert.match(text, /shown: already in your context/);
    assert.match(text, /source0#L1-L1: already in your context/);
    assert.equal(text.match(/Z{2,}/g)!.join('').length, 128_000);
    assert.equal(text.match(/<embed id=/g)?.length, 2);
    assert.equal(text.match(/<\/embed>/g)?.length, 2);
    assert.equal(text.match(/32k embed budget reached/g)?.length, 2);
  }
});

it('shares a handoff with the fresh inbox and rebuilds the same budget on session recovery', t => {
  const { actor, store, addNote, post, options } = fixture(t);
  addNote('huge', 'X'.repeat(100_000));
  addNote('another', 'Y'.repeat(100_000));
  addNote('kept', 'kept text', 1);
  addNote('summary', 'Read ![[huge]]', 2, 'compact');
  post('![[kept]] ![[huge]] ![[another]]');
  const prepared = buildHarnessTurnPrompts({
    actor, store, env: {}, compactBoundary: 'summary', isDelegate: true, controlledPi: true,
    resolvedModelRaw: 'mock', effectiveNativeRuntimeMode: 'delegate', targetContinuationKey: 'pi',
    priorNative: null, priorDelegateRuntimeId: null, priorDelegateContinuationKey: null,
    priorHadSession: false, nativeRuntimeChanged: false, delegateRuntimeChanged: false,
    resumeSessionId: null, localRuntime: null, pendingInboxIds: new Set(), retryRecoveryBanner: null,
    suggestCompactHint: false, nativeOpts: {}, userMessageBlock: '', worldCache: new Map(),
    renderFreshInbox: embedState => collectHarnessTurnInboxBatch({ ...options(), embedState }).inboxPromptParts.join('\n'),
  });
  for (const prompt of [prepared.prompt, prepared.buildFreshNativePrompt(false),
    hydrateTurnContext(options()).modelMessages.map(m => m.content).join('\n')]) {
    assert.match(prompt, /kept: already in your context/);
    assert.match(prompt, /huge: already in your context/);
    assert.equal(prompt.match(/X{100,}/g)!.join('').length, 100_000);
    assert.equal(prompt.match(/Y{100,}/g)!.join('').length, 28_000);
  }
  const rows = parseTrustedRoutingInboxRows(['huge', 'huge', 'another'].map((id, i) => ({
    seq: i + 1, senderId: 'user', kind: 'user_message', payload: JSON.stringify({ text: `![[${id}]]` }),
  })));
  const remote = remoteBatchContent(rows, {
    createEmbedResolver: opts => createStoreEmbedResolver(store, opts),
  }, actor.id);
  assert.equal(remote.prompt.match(/[XY]{100,}/g)!.join('').length, 128_000);
});

it('keeps worker report pointers and raw failure lines without claiming a folded reference was delivered', t => {
  const { post, addNote, options } = fixture(t);
  addNote('nested', 'FAIL ' + 'q'.repeat(8100));
  addNote('outer', '![[nested]]');
  post('![[outer]]', true);
  post('![[outer]]', true);
  post('![[nested]]\n' + 'a'.repeat(3500) + '\nERROR exit code 1\n' + 'b'.repeat(3500) + '\n![[outer]]', true);
  const cli = collectHarnessTurnInboxBatch(options());
  const api = hydrateTurnContext(options());
  for (const parts of [cli.inboxPromptParts, api.modelMessages.map(m => m.content)]) {
    assert.match(parts[0]!, /ctx show outer/);
    assert.match(parts[1]!, /ctx show outer/);
    assert.match(parts[2]!, /ERROR exit code 1/);
    assert.match(parts[2]!, /ctx show inbox:root:/);
    assert.doesNotMatch(parts.join(''), /embed id=|\/embed>|already in your context|q{10}/);
  }
  assert.ok(cli.pendingInboxPersist[0]!.text.includes('q'.repeat(8100)));
  assert.equal(cli.pendingInboxPersist[0]!.originalText, '![[outer]]');
  const nested = `<embed id="outer" kind="note"><embed id="inner" kind="note">${'E'.repeat(8000)}</embed></embed>`;
  const clipped = applyWorkerReportOverflowValve('P'.repeat(1000) + nested + 'T'.repeat(1000), 'inbox:root:large');
  assert.doesNotMatch(clipped, /<\/?embed/);
  assert.match(clipped, /P{1000}.*T{1000}/);
  assert.match(clipped, /ctx show inbox:root:large/);
});

it('keeps a truncated embed reference retrievable after the worker overflow valve folds it', t => {
  const { addNote, post, options } = fixture(t);
  addNote('oversized', 'R'.repeat(200_000));
  post('![[oversized]]', true);
  post('![[oversized]]', true);
  const batch = collectHarnessTurnInboxBatch(options());
  assert.equal(batch.inboxPromptParts.length, 2);
  for (const part of batch.inboxPromptParts) {
    assert.match(part, /ctx show oversized/);
    assert.doesNotMatch(part, /oversized: already in your context/);
    assert.doesNotMatch(part, /<embed id=|<\/embed>/);
  }
});

it('shares a 32K estimated-token budget across CJK embeds and preserves balanced tags under >24K batch folding', t => {
  const { addNote, post, options } = fixture(t);
  // Each note has 30,000 CJK chars (~20,400 estimated tokens). Two together exceed 32,000 tokens.
  addNote('cjkA', '中'.repeat(30_000));
  addNote('cjkB', '文'.repeat(30_000));
  addNote('cjkC', '字'.repeat(30_000));
  post('![[cjkA]]');
  post('![[cjkB]]');
  post('![[cjkC]]');

  const cli = collectHarnessTurnInboxBatch(options());
  const api = hydrateTurnContext(options());
  for (const joined of [
    cli.inboxPromptParts.join('\n'),
    api.modelMessages.map(m => String(m.content)).join('\n'),
  ]) {
    const aLen = joined.match(/中+/g)?.join('').length ?? 0;
    const bLen = joined.match(/文+/g)?.join('').length ?? 0;
    const cLen = joined.match(/字+/g)?.join('').length ?? 0;
    assert.equal(aLen, 30_000);
    assert.ok(bLen > 16_000 && bLen < 18_000, `expected second CJK embed capped to remaining ~11.6K tokens (~17K chars), got ${bLen}`);
    assert.equal(cLen, 0, 'third CJK embed must be omitted once shared 32K token budget is exhausted');
    assert.ok(
      estimateTokens('中'.repeat(aLen) + '文'.repeat(bLen)) <= EMBED_MAX_TOKENS,
      'combined CJK embed bodies must stay <= 32,000 estimated tokens',
    );
    assert.match(joined, /cjkC: omitted, 32k embed budget reached/);
    assert.equal(joined.match(/<embed id=/g)?.length, joined.match(/<\/embed>/g)?.length);
  }
});

it('folds >24K multi-worker report batches cleanly without slicing neutralized &lt;embed> tags in half', t => {
  const { addNote, post, options } = fixture(t);
  for (let i = 1; i <= 7; i += 1) {
    addNote(`rep${i}`, `Line ${i} ` + '报'.repeat(1_800));
    // Under 6,000 chars individually (~1,850 chars) so individual valve keeps them expanded,
    // while 7 reports together exceed the 24,000-char batch cap and fold overflow receipts.
    post(`Worker report #${i}: ![[rep${i}]] ${'x'.repeat(2_200)}`, true);
  }
  const cli = collectHarnessTurnInboxBatch(options());
  const api = hydrateTurnContext(options());
  for (const parts of [cli.inboxPromptParts, api.modelMessages.map(m => String(m.content))]) {
    assert.equal(parts.length, 7);
    let foldedReceipts = 0;
    for (const part of parts) {
      const opens = part.match(/&lt;embed id=/g)?.length ?? 0;
      const closes = part.match(/&lt;\/embed>/g)?.length ?? 0;
      assert.equal(opens, closes, `every delivered worker envelope must have balanced &lt;embed> tags: ${part.slice(0, 200)}`);
      if (part.includes('[ctx show inbox:root:')) foldedReceipts += 1;
    }
    assert.ok(foldedReceipts >= 1, 'batch > 24,000 chars must fold overflow worker reports to receipts');
  }
});
