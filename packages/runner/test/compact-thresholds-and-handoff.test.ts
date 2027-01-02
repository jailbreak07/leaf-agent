import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { compactApiView, resolveApiCompactToolModel } from './helpers/mock-turn-compact.ts';
import { appendPendingInboxStepEntries, createApiView, hydrateTurnContext } from './helpers/mock-turn-context.ts';
import {
  buildWorldSnapshotWithDigest,
  formatCompactBackgroundControlNotice,
} from '../src/world-snapshot.ts';
import {
  assembleCompactHandoff,
  COMPACT_HANDOFF_LLM_PROMPT,
  COMPACT_HANDOFF_REQUIRED_SECTIONS,
  extractFactualAnchors,
  formatFactualAnchorDigest,
} from '../src/compact-handoff.ts';
import { findPriorAgySession } from '../src/harness-turn-env.ts';
import {
  AUTO_COMPACT_LLM_PROMPT,
  DEFAULT_COMPACT_AT_TOKENS,
  POLICY_CONTEXT_WINDOW_CAP,
  buildAutoCompactHandoff,
  evaluateContextPressure,
  executeAutoCompact,
  planCompaction,
  readRuntimeCompactAtTokens,
  resolveCompactThresholds,
  type CompactEntry,
} from '../src/pi-core/compact.ts';
import type { ReadOnlyLocalStore } from '../src/store-ro.ts';
import { createKernelWithClient } from './helpers/kernel.ts';
import { withTmpDirSync } from './helpers/tmp.ts';

interface FakeMessage {
  id: string;
  role?: string;
  kind: string;
  summary?: string;
  createdAt?: number;
  meta?: Record<string, unknown> | null;
}

function makeFakeMessageStore(msgs: FakeMessage[]): ReadOnlyLocalStore {
  return { messages: { listByActor: () => msgs } } as unknown as ReadOnlyLocalStore;
}

describe('Compact thresholds, 6-section handoff schema & factual anchor recall', () => {
  it('enforces 200K default, 400K policy window cap, 65%/80%/90%/100% ladder, and 6-section LLM prompt schema', () => {
    assert.equal(DEFAULT_COMPACT_AT_TOKENS, 200_000);
    assert.equal(POLICY_CONTEXT_WINDOW_CAP, 400_000);
    assert.equal(readRuntimeCompactAtTokens({ env: {} }), 200_000);

    const t400 = resolveCompactThresholds({ contextWindowTokens: 1_000_000 });
    assert.equal(t400.policyWindow, 400_000);
    assert.equal(t400.triggerTokens, 200_000);
    assert.equal(t400.auto100Tokens, 200_000);
    assert.equal(t400.urgent90Tokens, 180_000);
    assert.equal(t400.warn80Tokens, 160_000);
    assert.equal(t400.warn65Tokens, 130_000);

    const tClamp = resolveCompactThresholds({ contextWindowTokens: 400_000, compactAtTokens: 390_000 });
    assert.equal(tClamp.triggerTokens, 340_000);
    assert.equal(tClamp.urgent90Tokens, Math.floor(340_000 * 0.9));
    assert.equal(tClamp.warn80Tokens, Math.floor(340_000 * 0.8));
    assert.equal(tClamp.warn65Tokens, Math.floor(340_000 * 0.65));

    const t128 = resolveCompactThresholds({ contextWindowTokens: 128_000, compactAtTokens: 200_000 });
    assert.equal(t128.policyWindow, 128_000);
    assert.equal(t128.triggerTokens, 85_232);
    assert.equal(t128.urgent90Tokens, Math.floor(85_232 * 0.9));

    assert.equal(evaluateContextPressure(129_999, 400_000, t400).level, 'none');
    assert.equal(evaluateContextPressure(130_000, 400_000, t400).level, 'hint_65');
    assert.equal(evaluateContextPressure(160_000, 400_000, t400).level, 'hint_80');
    const urgent = evaluateContextPressure(180_000, 400_000, t400);
    assert.equal(urgent.level, 'hint_90');
    assert.ok(urgent.hintText?.includes('<sys kind="compact_hint" urgency="urgent"'));
    assert.ok(urgent.hintText?.includes('Finish your current atomic delivery step without starting new work, then run `ctx compact` now'));
    assert.equal(urgent.hintText?.includes('STOP new work'), false);
    assert.doesNotMatch(urgent.hintText ?? '', /\b\d+%|\b\d+k\/|\bused=|\bcap=|\blevel=/);
    assert.equal(evaluateContextPressure(180_000, 400_000, t400, { isFirstTurn: true }).level, 'none');
    assert.equal(evaluateContextPressure(200_000, 400_000, t400, { isFirstTurn: true }).level, 'auto_100');
    assert.equal(evaluateContextPressure(200_000, 400_000, t400).level, 'auto_100');
    assert.equal(evaluateContextPressure(200_000, 400_000, t400).hintText, undefined);

    assert.equal(AUTO_COMPACT_LLM_PROMPT, COMPACT_HANDOFF_LLM_PROMPT);
    assert.deepEqual([...COMPACT_HANDOFF_REQUIRED_SECTIONS], [
      'Goal & Owner Redlines',
      'Verified State & Anchors',
      'Active Workers, Branches & Waits',
      'Ruled-Out Errors & Blockers',
      'Verification Status',
      'Next Steps',
    ]);
    assert.ok(AUTO_COMPACT_LLM_PROMPT.includes('exact 6 sections'));
    assert.ok(AUTO_COMPACT_LLM_PROMPT.includes('<scheduled_messages>'));
    assert.ok(AUTO_COMPACT_LLM_PROMPT.includes('<background_commands>'));
    for (const sec of COMPACT_HANDOFF_REQUIRED_SECTIONS) {
      assert.ok(AUTO_COMPACT_LLM_PROMPT.includes(`## ${sec}`));
    }
  });

  it('hot-reads settings.json next to dbPath in readRuntimeCompactAtTokens', () => {
    withTmpDirSync('leaf-compact-settings-', (tmpDir) => {
      const dbPath = path.join(tmpDir, 'state.db');
      const settingsPath = path.join(tmpDir, 'settings.json');
      assert.equal(readRuntimeCompactAtTokens({ dbPath, env: {} }), 200_000);
      fs.writeFileSync(settingsPath, JSON.stringify({ compactAtTokens: 150_000 }), 'utf8');
      assert.equal(readRuntimeCompactAtTokens({ dbPath, env: {} }), 150_000);
      fs.writeFileSync(settingsPath, JSON.stringify({ compactAtTokens: 240_000 }), 'utf8');
      assert.equal(readRuntimeCompactAtTokens({ dbPath, env: {} }), 240_000);
    });
  });

  it('preserves Owner im:feishu:* inputs in planCompaction and audits all 6 sections without Verified/Verification false positives', () => {
    const plan = planCompaction(
      [
        { id: 'in-1', kind: 'input', from: 'im:feishu:ou_abc123', text: 'Owner Feishu directive: set 300K', active: true },
        { id: 'tool-1', kind: 'tool', from: 'harness', text: 'x'.repeat(2000), active: true },
        { id: 'in-2', kind: 'input', from: 'im:feishu:ou_abc123', text: 'Second Feishu instruction: ship P0 fixes', active: true },
      ],
      { selfActorId: 'agent1' },
    );
    const keptIds = plan.kept.map((k) => k.entryId);
    assert.ok(keptIds.includes('in-1') && keptIds.includes('in-2'));
    assert.equal(COMPACT_HANDOFF_REQUIRED_SECTIONS.length, 6);
  });

  it('preserves exact factual anchors in buildAutoCompactHandoff and rescues omitted anchors/LLM failures in executeAutoCompact', async () => {
    const entries: CompactEntry[] = [
      { id: 'in-1', kind: 'input', from: 'user', isGoal: true, active: true, text: 'Goal I3541: lower compactAtTokens to 200_000. MUST NOT touch apps/console/**.' },
      {
        id: 'tool-1', kind: 'tool', from: 'harness', active: true,
        text: [
          'Edited packages/runner/src/pi-core/compact.ts:16 and packages/runner/src/compact-handoff.ts:34.',
          'Commit deadbeef12 on leaf/i3541-compact-200k; worker del-worker-eval active on feat/i3541-bench.',
          'Error: ERR_ASSERTION ruled out XML attribute mutation in packages/runner/test/compact-handoff-manifest.test.ts:378.',
          'Verification: npm run check:arch 17/17 pass; npm run build:dist ok.',
        ].join('\n'),
      },
    ];
    const autoHandoff = buildAutoCompactHandoff(entries, { selfActorId: 'agent-1' });
    for (const anchor of ['[compacted-anchors]', 'packages/runner/src/pi-core/compact.ts:16', 'deadbeef12', 'del-worker-eval', 'ERR_ASSERTION', '17/17 pass']) {
      assert.ok(autoHandoff.handoffBody.includes(anchor), `missing anchor: ${anchor}`);
    }
    assert.equal(
      formatFactualAnchorDigest(extractFactualAnchors(entries), { existingText: autoHandoff.handoffBody }),
      '',
    );

    // Hot-cache LLM summary + deterministic fallback on LLM error
    const view12 = Array.from({ length: 12 }, (_, i) => ({ entryId: `m-${i + 1}`, entryKind: i % 2 === 0 ? 'assistant' : 'tool', position: i + 1 }));
    const map12 = new Map(view12.map((ve, i) => [ve.entryId, { role: ve.entryKind, summary: `Detailed engineering progress step ${i + 1} with file paths and SHAs.` }]));
    const runCompact = async (
      viewEntries: Array<{ entryId: string; entryKind: string; position: number }>,
      msgMap: Map<string, { role: string; summary: string }>,
      summarizeWithLlm: () => Promise<string>,
    ) => {
      let committed = '';
      const res = await executeAutoCompact({
        actorId: 'agent1', sessionId: 'sess-1', step: 5, attempt: 1, contextWindowTokens: 400_000,
        store: { getActiveViewEntries: () => viewEntries, getMessage: (id) => msgMap.get(id) },
        pendingInbox: [], modelMessages: [], fallbackNextViewPos: viewEntries.length + 1,
        commitCompact: async (c) => ((committed = c.notes[0]!.content), { watermarkPos: viewEntries.length, compactNoteId: 'note-c', seq: 1 }),
        summarizeWithLlm,
      });
      return { res, committed };
    };

    const llmOk = await runCompact(view12, map12, async () => '## Handoff Summary\n- Completed P0-1 wiring of compactAtTokens=300K\n- Next: deploy');
    assert.ok(llmOk.committed.includes('Completed P0-1 wiring of compactAtTokens=300K'));
    assert.equal(llmOk.res.compactNoteId, 'note-c');

    const llmFail = await runCompact(view12, map12, async () => { throw new Error('provider temporarily unavailable'); });
    assert.ok(llmFail.committed.includes('Detailed engineering progress step 12'));
    assert.ok(!llmFail.committed.includes('Prior context compacted automatically to stay within context window limits.'));
    assert.ok(
      buildAutoCompactHandoff(view12.map((ve) => ({ id: ve.entryId, kind: ve.entryKind, from: 'agent1', text: map12.get(ve.entryId)!.summary, active: true }))).handoffBody.includes('Detailed engineering progress step 12'),
    );

    // Missing-anchor safety net appends only when LLM drops anchors
    const view2 = [{ entryId: 'in-1', entryKind: 'input', position: 1 }, { entryId: 'asst-1', entryKind: 'assistant', position: 2 }];
    const map2 = new Map([
      ['in-1', { role: 'user', summary: 'Implement I3541; MUST NOT touch packages/kernel/**.' }],
      ['asst-1', { role: 'assistant', summary: 'Updated packages/runner/src/pi-core/compact.ts:16 (commit 7a9c1e2b on leaf/i3541-work). Worker del-worker-9 active. Ruled out SQLITE_BUSY root cause. check:arch 17/17 pass.' }],
    ]);
    const lossy = await runCompact(view2, map2, async () => '## Goal & Owner Redlines\n- Working on I3541; MUST NOT touch packages/kernel/**.\n## Verified State & Anchors\n- Updated packages/runner/src/pi-core/compact.ts:16.');
    for (const rescued of ['[compacted-anchors]', '7a9c1e2b', 'del-worker-9', 'SQLITE_BUSY']) {
      assert.ok(lossy.committed.includes(rescued));
    }
    const complete = await runCompact(view2, map2, async () => [
      '## Goal & Owner Redlines\n- Implement I3541; MUST NOT touch packages/kernel/**.',
      '## Verified State & Anchors\n- Updated packages/runner/src/pi-core/compact.ts:16 (commit 7a9c1e2b on leaf/i3541-work).',
      '## Active Workers, Branches & Waits\n- Worker del-worker-9 active on leaf/i3541-work.',
      '## Ruled-Out Errors & Blockers\n- Ruled out SQLITE_BUSY root cause.',
      '## Verification Status\n- check:arch 17/17 pass.',
      '## Next Steps\n1. Actionable now: commit cleanly.',
    ].join('\n'));
    assert.equal(complete.committed.includes('[compacted-anchors]'), false);
    assert.equal(formatFactualAnchorDigest(extractFactualAnchors([{ text: 'plain short note' }])), '');
  });

  it('sends only historical channel envelopes and folded receipts to the API summarizer with pending replay', async t => {
    const { dbPath, kClient, store, cleanup } = await createKernelWithClient('leaf-compact-replay-');
    t.after(cleanup);
    await kClient.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' } });
    const actor = store.actors.get('root')!;
    const item = (seq: number, senderId: string, kind: string, text: string) => ({
      seq, senderId, kind, targetActorId: 'root', payload: { text }, readUrgency: 'soon',
      createdAt: 10, deliverAt: 10, refId: null, drainedAt: null, dedupKey: null,
    });
    const opts = { store, actorId: 'root', readTraceBodies: {}, env: {} };
    const history = hydrateTurnContext({ ...opts, peekedInbox: [
      item(1, 'user', 'user_message', '暂停本地测试'),
      item(2, 'user', 'user_message', '上条撤回，继续跑本地测试'),
      item(3, 'bridge', 'external', 'outside'),
      ...Array.from({ length: 8 }, (_, n) => item(4 + n, 'child', 'message', `${n}:${'x'.repeat(5500)}`)),
    ] });
    const messages: Parameters<typeof appendPendingInboxStepEntries>[1] = [];
    const viewEntries: Parameters<typeof appendPendingInboxStepEntries>[2] = [];
    appendPendingInboxStepEntries(history.pendingInboxPersist, messages, viewEntries, 1);
    // Native history can have sender and timestamp but no cached rendering.
    delete messages[2]!.meta!.renderedEnvelope;
    await kClient.request({ op: 'boundary.commit', boundary: { actorId: 'root', messages, viewEntries } });
    const pending = item(12, 'child', 'message', 'pending replay');
    const hydrated = hydrateTurnContext({ ...opts, peekedInbox: [pending] });
    const frozen = { spec: { model: 'mock', sessionId: 'compact' }, system: 'system', tools: [] } as unknown as Parameters<typeof compactApiView>[0]['frozen'];
    const summary = '## Handoff Summary\n- Owner withdrew the pause. Continue testing locally.';
    let submitted: string[] = [];
    let committed = '';
    await compactApiView({
      ctx: {
        config: { actorId: 'root', sessionId: 'compact', dbPath }, actor, store, env: {},
        client: { commitCompact: async (compact: { notes: { content: string }[] }) => {
          committed = compact.notes[0]!.content;
          return kClient.request({ op: 'compact.commit', compact });
        } },
        isHandshake: true, readTraceBodies: {}, progress: { interrupted: false },
      } as unknown as Parameters<typeof compactApiView>[0]['ctx'],
      view: createApiView(hydrated), modelMessages: hydrated.modelMessages, frozen,
      contextWindowTokens: 32_000, compactHintScopeKey: 'test::compact-replay',
      resetFrozenHeadAfterCompact: () => frozen, resolvePendingInboxRecords: () => [pending],
      providerKind: 'mock', step: 1, stepRecoveryBanner: null, reactive: false,
      generate: async req => {
        submitted = req.messages.slice(0, -1).map(m => m.content);
        return { text: summary, toolCalls: [], stopReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } };
      },
      checkpoint: async () => {},
    });
    assert.deepEqual(submitted, history.modelMessages.map(m => m.content));
    assert.match(submitted[0]!, /^<ch:owner id="inbox:root:1"/);
    assert.match(submitted[2]!, /^<ch:external id="inbox:root:3"/);
    assert.equal(submitted.filter(text => text.startsWith('<ch:worker') && text.includes('ctx show inbox:root:')).length, 4);
    assert.ok(committed.includes(summary));
    assert.doesNotMatch(committed, /暂停本地测试|compacted-directives/);
    assert.match(hydrated.modelMessages.at(-1)!.content, /pending replay/);
  });

  it('respects supersession and exact Owner ID disposition under a narrow handoff budget', async () => {
    const stop = '不要修改本地文件，暂停测试 ' + 'x'.repeat(1650);
    const run = async (citation: string | null, newerOwner?: 'history' | 'replay') => {
      const ids = newerOwner === 'history' ? ['inbox:root:1', 'inbox:root:2'] : ['inbox:root:1'];
      const result = await executeAutoCompact({
        actorId: 'root', sessionId: 'session', step: 1, attempt: 1, contextWindowTokens: 32_000, maxSummaryTokens: 100,
        store: {
          getActiveViewEntries: () => ids.map((entryId, position) => ({ entryId, entryKind: 'user', position })),
          getMessage: id => ({ role: 'user', summary: id === ids[0] ? stop : '恢复测试', meta: { senderId: 'user' } }),
        },
        pendingInbox: [], modelMessages: [], fallbackNextViewPos: 3, replayingOwnerInput: newerOwner === 'replay',
        commitCompact: async () => ({ watermarkPos: 2, compactNoteId: 'compact', seq: 1 }),
        summarizeWithLlm: async () => citation === null ? null : `## Handoff Summary\n- SUPERSEDED ${citation}. Continue testing locally.`,
      });
      return result.handoffBody;
    };
    for (const text of [await run('', 'history'), await run('', 'replay'), await run('inbox:root:1')]) {
      assert.match(text, /Continue testing locally/);
      assert.doesNotMatch(text, /暂停测试|compacted-directives/);
    }
    const fallback = await run(null, 'history');
    assert.match(fallback, /恢复测试/);
    assert.doesNotMatch(fallback, /暂停测试/);
    assert.match(await run('inbox:root:10'), /暂停测试/);
  });

  it('restores each multi-note compact batch once in view order across native & API hydration without expanding sources', async () => {
    const env = await createKernelWithClient('leaf-compact-multinote-');
    try {
      await env.kClient.request({ op: 'actor.upsert', actor: { id: 'proj-mn', kind: 'root', name: 'MultiNote', status: 'idle', model: 'gemini-4-neon' } });
      await env.kClient.request({ op: 'note.create', note: { actorId: 'proj-mn', id: 'old-log-1', content: 'Old noisy tool log to compact.' } });
      for (const id of ['KEPT_ONE', 'KEPT_TWO']) {
        await env.kClient.request({ op: 'note.create', note: { actorId: 'proj-mn', id, content: `${id}_BODY` } });
      }
      const commitRes = await env.kClient.request<{ compactNoteId: string }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-mn',
          keepIds: ['KEPT_TWO', 'KEPT_ONE', 'KEPT_ONE'],
          notes: [
            { id: 'cmp-first', content: 'FIRST_BODY', sources: ['old-log-1'] },
            { id: 'cmp-part-1', content: '## Goal & Owner Redlines\n- Ship I3541 at 200K.', sources: ['old-log-1'] },
            { id: 'cmp-part-2', content: '## Ruled-Out Errors & Blockers\n- Do not alter <entry> XML tags.', sources: ['old-log-1'] },
          ],
        },
      });
      assert.equal(commitRes.compactNoteId, 'cmp-part-2');
      await env.kClient.request({ op: 'note.create', note: { actorId: 'proj-mn', id: 'after-compact', content: 'Post-compact work after batch.' } });

      const checkBatch = (boundary: string, expected: string[]) => {
        const native = assembleCompactHandoff(env.store, 'proj-mn', boundary);
        assert.ok(native && !native.includes('Post-compact work after batch.'));
        const api = hydrateTurnContext({ store: env.store, actorId: 'proj-mn', peekedInbox: [], readTraceBodies: {} }).modelMessages.map((m) => m.content).join('\n');
        for (const text of [native, api]) {
          assert.deepEqual(text.match(/KEPT_ONE_BODY|KEPT_TWO_BODY|FIRST_BODY|Ship I3541|Do not alter|Old noisy tool log|NEW_BODY/g), expected);
        }
        assert.equal(api.match(/<compact-handoff>/g)?.length, 1);
      };

      const first = ['KEPT_ONE_BODY', 'KEPT_TWO_BODY', 'FIRST_BODY', 'Ship I3541', 'Do not alter'];
      checkBatch(commitRes.compactNoteId, first);
      env.db.raw.exec(`UPDATE messages_meta SET meta = json_remove(meta, '$.compactSiblingIds') WHERE id = 'cmp-part-2'`);
      checkBatch(commitRes.compactNoteId, first);

      await env.kClient.request({
        op: 'compact.commit',
        compact: { actorId: 'proj-mn', notes: [{ id: 'cmp-next', content: 'NEW_BODY', sources: [commitRes.compactNoteId] }] },
      });
      env.db.raw.exec(`UPDATE messages_meta SET created_at = 100 WHERE actor_id = 'proj-mn'`);
      checkBatch('cmp-next', ['NEW_BODY']);
      env.db.raw.exec(`UPDATE messages_meta SET meta = json_remove(meta, '$.compactSiblingIds') WHERE id = 'cmp-next'`);
      checkBatch('cmp-next', ['NEW_BODY']);
    } finally {
      await env.cleanup();
    }
  });
});

describe('findPriorAgySession: contextTokens fallback & compact boundary guards', () => {
  it('falls back to earlier same-session contextTokens when latest is null or 0 (never cumIn)', () => {
    const nullCase = findPriorAgySession(
      makeFakeMessageStore([
        { id: 'm1', role: 'assistant', kind: 'assistant', createdAt: 1000, meta: { agySessionId: 'sess-a', runtimeId: 'rt-1', continuationKey: 'agy', contextTokens: 140_909, inputTokens: 120_000, cacheReadTokens: 20_909 } },
        { id: 'm2', role: 'assistant', kind: 'assistant', createdAt: 2000, meta: { agySessionId: 'sess-a', runtimeId: 'rt-1', continuationKey: 'agy', contextTokens: null, inputTokens: 380_000, cacheReadTokens: 5_000_000 } },
      ]),
      'actor-1',
      'agy',
    );
    assert.equal(nullCase?.sessionId, 'sess-a');
    assert.equal(nullCase?.lastInputTokens, 140_909);
    assert.equal(nullCase?.lastCumulativeInputTokens, 5_380_000);

    const zeroCase = findPriorAgySession(
      makeFakeMessageStore([
        { id: 'm1', role: 'assistant', kind: 'assistant', createdAt: 1000, meta: { externalSessionId: 'sess-b', runtimeId: 'rt-1', continuationKey: 'codex', contextTokens: 120_000 } },
        { id: 'm2', role: 'assistant', kind: 'assistant', createdAt: 2000, meta: { conversationId: 'sess-b', runtimeId: 'rt-1', continuationKey: 'codex', contextTokens: 0, inputTokens: 2_500_000, cacheReadTokens: 1_500_000 } },
      ]),
      'actor-1',
      'codex',
    );
    assert.equal(zeroCase?.sessionId, 'sess-b');
    assert.equal(zeroCase?.lastInputTokens, 120_000);
    assert.equal(zeroCase?.lastCumulativeInputTokens, 4_000_000);
  });

  it('ignores cross-session contextTokens, stops at compact boundary, floors positive values, and rejects incompatible continuations', () => {
    const diffSess = findPriorAgySession(
      makeFakeMessageStore([
        { id: 'm1', role: 'assistant', kind: 'assistant', createdAt: 1000, meta: { agySessionId: 'sess-old', runtimeId: 'rt-1', continuationKey: 'agy', contextTokens: 150_000 } },
        { id: 'm2', role: 'assistant', kind: 'assistant', createdAt: 2000, meta: { agySessionId: 'sess-new', runtimeId: 'rt-1', continuationKey: 'agy', contextTokens: null, inputTokens: 1_000_000, cacheReadTokens: 4_380_000 } },
      ]),
      'actor-1',
      'agy',
    );
    assert.equal(diffSess?.sessionId, 'sess-new');
    assert.equal(diffSess?.lastInputTokens, 0);
    assert.equal(diffSess?.lastCumulativeInputTokens, 5_380_000);

    const acrossCompact = findPriorAgySession(
      makeFakeMessageStore([
        { id: 'm1', role: 'assistant', kind: 'assistant', createdAt: 1000, meta: { agySessionId: 'sess-c', runtimeId: 'rt-1', continuationKey: 'agy', contextTokens: 185_000 } },
        { id: 'c1', role: 'system', kind: 'compact', summary: 'Compacted handoff', createdAt: 1500, meta: { content: 'Compacted handoff' } },
        { id: 'm2', role: 'assistant', kind: 'assistant', createdAt: 2000, meta: { agySessionId: 'sess-c', runtimeId: 'rt-1', continuationKey: 'agy', contextTokens: undefined, inputTokens: 900_000, cacheReadTokens: 3_100_000 } },
      ]),
      'actor-1',
      'agy',
    );
    assert.equal(acrossCompact?.sessionId, null);
    assert.equal(acrossCompact?.compactBoundary, 'c1');
    assert.equal(acrossCompact?.lastInputTokens, 0);
    assert.equal(acrossCompact?.lastCumulativeInputTokens, 0);

    const floored = findPriorAgySession(
      makeFakeMessageStore([
        { id: 'm1', role: 'assistant', kind: 'assistant', createdAt: 1000, meta: { agySessionId: 'sess-d', runtimeId: 'rt-1', continuationKey: 'agy', contextTokens: 99_000 } },
        { id: 'm2', role: 'assistant', kind: 'assistant', createdAt: 2000, meta: { agySessionId: 'sess-d', runtimeId: 'rt-1', continuationKey: 'agy', contextTokens: 143_800.7, inputTokens: 100_000, cacheReadTokens: 43_800 } },
      ]),
      'actor-1',
      'agy',
    );
    assert.equal(floored?.sessionId, 'sess-d');
    assert.equal(floored?.lastInputTokens, 143_800);
    assert.equal(floored?.lastCumulativeInputTokens, 143_800);

    const incompatible = findPriorAgySession(
      makeFakeMessageStore([
        { id: 'm1', role: 'assistant', kind: 'assistant', createdAt: 1000, meta: { externalSessionId: 'codex-sess-1', runtimeId: 'rt-codex', continuationKey: 'codex', contextTokens: 250_000, inputTokens: 300_000 } },
      ]),
      'actor-1',
      'agy',
    );
    assert.equal(incompatible?.sessionId, null);
    assert.equal(incompatible?.incompatibleContinuation, true);
    assert.equal(incompatible?.lastInputTokens, 0);
    assert.equal(incompatible?.lastCumulativeInputTokens, 0);
  });
});

describe('Generic multi-language factual anchor extraction & false-positive guards', () => {
  it('extracts file paths and verification commands across Python, Rust, Go, and TypeScript external projects', () => {
    const pyAnchors = extractFactualAnchors([
      {
        id: 'py-1',
        kind: 'tool',
        from: 'harness',
        text: [
          'Patched src/billing/invoice.py:42 and tests/test_invoice.py:18-30; checked lib/utils/decimal.py and acme_api/handlers.py.',
          'Ran pytest -q tests/test_invoice.py -> 24 passed, 0 failed.',
          'Ran uv run ruff check src/ && mypy src/billing/invoice.py.',
        ].join('\n'),
      },
    ]);
    assert.deepEqual(
      [...pyAnchors.filePaths].sort(),
      [
        'acme_api/handlers.py',
        'lib/utils/decimal.py',
        'src/billing/invoice.py',
        'src/billing/invoice.py:42',
        'tests/test_invoice.py',
        'tests/test_invoice.py:18-30',
      ],
    );
    assert.ok(pyAnchors.verificationResults.some((v) => v.includes('pytest -q')));
    assert.ok(pyAnchors.verificationResults.some((v) => v.includes('ruff check')));

    const rustAnchors = extractFactualAnchors([
      {
        id: 'rs-1',
        kind: 'tool',
        from: 'harness',
        text: [
          'Updated crates/engine/src/lib.rs:120:8, src/main.rs:15, benches/throughput.rs, and crates/engine/Cargo.toml.',
          'Verification: cargo test --workspace -> test result: ok. 87 passed; 0 failed.',
          'Checked cargo clippy --all-targets.',
        ].join('\n'),
      },
    ]);
    assert.deepEqual(
      [...rustAnchors.filePaths].sort(),
      [
        'benches/throughput.rs',
        'crates/engine/Cargo.toml',
        'crates/engine/src/lib.rs:120:8',
        'src/main.rs:15',
      ],
    );
    assert.ok(rustAnchors.verificationResults.some((v) => v.includes('cargo test --workspace')));
    assert.ok(rustAnchors.verificationResults.some((v) => v.includes('cargo clippy')));

    const goAnchors = extractFactualAnchors([
      {
        id: 'go-1',
        kind: 'tool',
        from: 'harness',
        text: [
          'Modified cmd/server/main.go:55, internal/auth/jwt.go:12-30, pkg/client/http.go, and docker/Dockerfile.',
          'Ran go test ./... and go vet ./... -> --- PASS: TestAuth (0.02s).',
          'Ran make test -> all green.',
        ].join('\n'),
      },
    ]);
    assert.deepEqual(
      [...goAnchors.filePaths].sort(),
      [
        'cmd/server/main.go:55',
        'docker/Dockerfile',
        'internal/auth/jwt.go:12-30',
        'pkg/client/http.go',
      ],
    );
    assert.ok(goAnchors.verificationResults.some((v) => v.includes('go test ./...')));
    assert.ok(goAnchors.verificationResults.some((v) => v.includes('make test')));

    const tsAnchors = extractFactualAnchors([
      {
        id: 'ts-1',
        kind: 'tool',
        from: 'harness',
        text: [
          'Edited ./src/components/Button.tsx:19, ../shared/schema.ts:8, .github/workflows/ci.yml, and lib/router.mjs.',
          'Ran pnpm test && yarn build && jest --runInBand (Tests: 31 passed, 31 total).',
          'Checked tsc --noEmit.',
        ].join('\n'),
      },
    ]);
    assert.deepEqual(
      [...tsAnchors.filePaths].sort(),
      [
        '../shared/schema.ts:8',
        '.github/workflows/ci.yml',
        'lib/router.mjs',
        'src/components/Button.tsx:19',
      ],
    );
    assert.ok(tsAnchors.verificationResults.some((v) => v.includes('pnpm test')));
    assert.ok(tsAnchors.verificationResults.some((v) => v.includes('tsc --noEmit')));
  });

  it('rejects URLs, dates, versions, slash-separated prose words, MIME types, and git branches as file paths', () => {
    const noisy = extractFactualAnchors([
      {
        id: 'neg-1',
        kind: 'assistant',
        from: 'agent1',
        text: [
          'Docs: https://example.com/src/app.ts http://localhost:3000/api/users.json ftp://files.example.org/lib/foo.py',
          'Bare domains: github.com/org/repo/blob/main/src/index.ts docs.python.org/3/library/unittest.html bun.sh/install.sh',
          'Query URL path: api/users.json?page=2',
          'Dates: 2026/12/20, 12/20/2026, 01/02/25.',
          'Versions & ratios: v1.2.3/v1.2.4, 1.0.0/2.0.0, node/20.11.0, python/3.12.1, docs/v1.0.2, 17/17, 3/5.',
          'Slash words: read/write, pass/fail, true/false, yes/no, and/or, input/output, client/server, frontend/backend, internal/external, src/dist, lib/bin, test/prod, test/dev, CI/CD, HTTP/1.1, HTTP/2, TCP/IP, UTF-8/ASCII, A/B, N/A, macOS/Linux.',
          'MIME types: application/json, text/plain, multipart/form-data.',
          'Branches: leaf/i4347-generic-anchors, feat/auth-refresh, fix/null-deref, release/v2.1.0.',
          'Plain prose: We need to build a better cache and test the hypothesis; let us make sure we go through the notes.',
        ].join('\n'),
      },
    ]);

    assert.deepEqual(
      noisy.filePaths,
      [],
      `negative samples must produce zero filePaths, got: ${JSON.stringify(noisy.filePaths)}`,
    );
    assert.deepEqual(
      noisy.verificationResults,
      [],
      `plain prose without real verification commands must produce zero verificationResults, got: ${JSON.stringify(noisy.verificationResults)}`,
    );
    assert.ok(noisy.workerAndBranchIds.includes('leaf/i4347-generic-anchors'));
    assert.ok(noisy.workerAndBranchIds.includes('feat/auth-refresh'));
  });

  it('preserves 100% anchor recall in buildAutoCompactHandoff for an external Rust/Python repo while keeping Leaf repo compatibility', () => {
    const entries: CompactEntry[] = [
      {
        id: 'ext-in-1',
        kind: 'input',
        from: 'user',
        isGoal: true,
        active: true,
        text: 'Fix parser crash; MUST NOT touch crates/proto/schema.rs.',
      },
      {
        id: 'ext-tool-1',
        kind: 'tool',
        from: 'harness',
        active: true,
        text: [
          'Edited crates/core/src/parser.rs:88:12 and tests/test_parser.py:14.',
          'Commit a1b2c3d4 on feat/parser-fix.',
          'Error: AssertionError root cause was unescaped quote in lexer.',
          'Verification: cargo test --workspace (45/45 pass) && pytest -q (12 passed).',
        ].join('\n'),
      },
    ];

    const autoHandoff = buildAutoCompactHandoff(entries, { selfActorId: 'agent-ext' });
    assert.ok(autoHandoff.handoffBody.includes('crates/core/src/parser.rs:88:12'));
    assert.ok(autoHandoff.handoffBody.includes('tests/test_parser.py:14'));
    assert.ok(autoHandoff.handoffBody.includes('cargo test --workspace'));

    // Already-present anchors (including :line:col matched by path-only citation) must not be duplicated by rescue digest
    assert.equal(
      formatFactualAnchorDigest(extractFactualAnchors(entries), { existingText: autoHandoff.handoffBody }),
      '',
    );
    assert.equal(
      formatFactualAnchorDigest(extractFactualAnchors([{ text: 'Edited crates/core/src/parser.rs:88:12.' }]), {
        existingText: 'Updated crates/core/src/parser.rs.',
      }),
      '',
    );
  });

  it('accurately extracts and audits pure-Chinese CJK Owner constraints, bg/cmd/wait IDs, and proposal branches', () => {
    const sources = [
      {
        id: 'inbox:coord-a:42',
        kind: 'issue_say',
        from: 'user',
        text: [
          '严禁从主力机直连裸爬外部网页，所有外部采集必须先申请独立代理。',
          '合入前必须先给 Owner 拍板，绝不允许静默覆盖旧交付物 deliverables/I4347/carbon-compact-ab-and-diff.html。',
        ].join('\n'),
      },
      {
        id: 'tool-99',
        kind: 'tool',
        from: 'harness',
        text: 'Active periodic cmd-health-1, bg-bench-42, wait-owner-7 on proposal/i4347-compact-carbon touching bench/compact-v3/scripts/run_compact_bench.py:206.',
      },
    ];

    const anchors = extractFactualAnchors(sources);
    assert.equal(anchors.ownerConstraints.length, 2);
    assert.ok(anchors.filePaths.includes('deliverables/I4347/carbon-compact-ab-and-diff.html'));
    assert.ok(anchors.filePaths.includes('bench/compact-v3/scripts/run_compact_bench.py:206'));
    for (const id of ['cmd-health-1', 'bg-bench-42', 'wait-owner-7', 'proposal/i4347-compact-carbon']) {
      assert.ok(anchors.workerAndBranchIds.includes(id), `expected ${id} in workerAndBranchIds`);
    }

    // Paraphrased Chinese handoff that preserves the constraints must need no rescue digest
    const preservedHandoff = [
      '## Goal & Owner Redlines',
      '- 红线：主力机严禁直连裸爬外部网页（须先申请独立代理）；合入前先给 Owner 拍板，绝不允许静默覆盖旧交付物 deliverables/I4347/carbon-compact-ab-and-diff.html。',
      '## Verified State & Anchors',
      '- Updated bench/compact-v3/scripts/run_compact_bench.py:206.',
      '## Active Workers, Branches & Waits',
      '- Branch proposal/i4347-compact-carbon; cmd-health-1, bg-bench-42, wait-owner-7.',
      '## Ruled-Out Errors & Blockers',
      '- None.',
      '## Verification Status',
      '- Pending.',
      '## Next Steps',
      '1. Actionable now: run bench.',
    ].join('\n');
    assert.equal(formatFactualAnchorDigest(anchors, { existingText: preservedHandoff }), '');

    // Handoff that drops the Chinese constraints must be rescued via formatFactualAnchorDigest
    const rescueDigest = formatFactualAnchorDigest(anchors, { existingText: '## Goal & Owner Redlines\n- Run benchmark only.' });
    assert.ok(rescueDigest.includes('严禁从主力机直连裸爬外部网页'));
  });

  it('routes API auto-compact summarization to an API-compatible lightweight tool model with clean fallback to frozen.spec.model', async () => {
    // 1. Pure provider compatibility resolution
    assert.equal(
      resolveApiCompactToolModel({
        providerKind: 'openai',
        policy: { roleModels: { tool: { model: 'api:openai/gpt-4o-mini' } } },
        settings: {},
      }),
      'gpt-4o-mini',
    );
    assert.equal(
      resolveApiCompactToolModel({
        providerKind: 'gemini',
        policy: null,
        settings: { 'model.tool': 'gemini-2.5-flash' },
      }),
      'gemini-2.5-flash',
    );
    assert.equal(
      resolveApiCompactToolModel({
        providerKind: 'custom',
        policy: { roleModels: { tool: { model: 'api:custom/google/gemini-2.5-flash' } } },
        settings: {},
      }),
      'google/gemini-2.5-flash',
    );
    // Reject CLI models, cross-provider API models, and auto sentinel
    assert.equal(
      resolveApiCompactToolModel({
        providerKind: 'openai',
        policy: { roleModels: { tool: { model: 'agy-cli/gemini-helium' } } },
        settings: {},
      }),
      null,
    );
    assert.equal(
      resolveApiCompactToolModel({
        providerKind: 'openai',
        policy: { roleModels: { tool: { model: 'api:anthropic/claude-haiku-4-5' } } },
        settings: {},
      }),
      null,
    );
    assert.equal(
      resolveApiCompactToolModel({
        providerKind: 'openai',
        policy: null,
        settings: { 'model.tool': 'auto' },
      }),
      null,
    );

    // 2. End-to-end compactApiView: uses configured tool model first, and falls back to frozen.spec.model on error
    const { dir, dbPath, kClient, store, cleanup } = await createKernelWithClient('leaf-compact-tool-model-');
    try {
      const policyFilePath = path.join(dir, 'policy.json');
      const settingsPath = path.join(dir, 'settings.json');
      fs.writeFileSync(
        policyFilePath,
        JSON.stringify({ schemaVersion: 1, roleModels: { tool: { model: 'api:openai/gpt-4o-mini' } } }),
        'utf8',
      );
      fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'api', activeProviderKind: 'openai' }), 'utf8');

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'gpt-4.1', workDir: dir },
      });
      await kClient.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'root',
          messages: [
            { id: 'm1', role: 'user', kind: 'input', summary: 'Summarize this architecture cleanly.' },
            { id: 'm2', role: 'assistant', kind: 'assistant', summary: 'Done reviewing module boundaries.' },
          ],
          viewEntries: [
            { entryId: 'm1', entryKind: 'input', position: 0 },
            { entryId: 'm2', entryKind: 'assistant', position: 1 },
          ],
        },
      });

      const actor = store.actors.get('root')!;
      const runCase = async (failToolModel: boolean) => {
        const calledModels: string[] = [];
        const hydrated = hydrateTurnContext({
          store,
          actorId: 'root',
          peekedInbox: [],
          hiddenStopEntryIds: new Set(),
          readTraceBodies: {},
          env: {},
        });
        const view = createApiView(hydrated);
        const frozen = {
          spec: { model: 'gpt-4.1', sessionId: 'sess-compact' },
          system: 'You are Leaf.',
          tools: [],
        } as unknown as Parameters<typeof compactApiView>[0]['frozen'];

        await compactApiView({
          ctx: {
            config: { actorId: 'root', sessionId: 'sess-compact', dbPath, policyFilePath, settingsPath },
            actor,
            env: {},
            store,
            client: {
              commitCompact: async (compact: Record<string, unknown>) =>
                await kClient.request({ op: 'compact.commit', compact }),
            },
            isHandshake: true,
            turnId: undefined as unknown as string,
            readTraceBodies: {},
            progress: { failurePhase: 'none', interrupted: false },
            turnAbort: new AbortController(),
          } as unknown as Parameters<typeof compactApiView>[0]['ctx'],
          view,
          modelMessages: [...hydrated.modelMessages],
          frozen,
          contextWindowTokens: 32_000,
          compactHintScopeKey: 'test::compact-tool',
          resetFrozenHeadAfterCompact: () => frozen,
          resolvePendingInboxRecords: () => [],
          providerKind: 'openai',
          generate: async (req) => {
            calledModels.push(req.model);
            if (failToolModel && req.model === 'gpt-4o-mini') {
              throw new Error('tool model temporarily unavailable');
            }
            return {
              text: '## Goal & Owner Redlines\n- Compacted summary.',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costCents: 0 },
            };
          },
          checkpoint: async () => undefined,
          step: 1,
          stepRecoveryBanner: null,
          reactive: false,
        });
        return calledModels;
      };

      assert.deepEqual(await runCase(false), ['gpt-4o-mini']);
      assert.deepEqual(await runCase(true), ['gpt-4o-mini', 'gpt-4.1']);
    } finally {
      await cleanup();
    }
  });
});
