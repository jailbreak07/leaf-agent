import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDreamPrompt,
  collectDreamOwnerSourceMessages,
  DEFAULT_AGY_DREAM_MODEL,
  DEFAULT_DREAM_EVERY_COMPACTS,
  evaluateDreamConservationInvariants,
  resolveDreamActorModel,
} from '../src/protocol/handlers/dream.ts';
import { formatConservationInvariantsBlock } from '../src/protocol/handlers/dream-invariants.ts';
import { startTestKernel } from './helpers.ts';

const GOODHART_ANTI_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: 'every 5 releases', re: /every\s+5\s+releases/i },
  { label: '+3,000 LOC / 3000 LOC', re: /\+?3,?000\s*LOC/i },
  { label: 'entropy scorecard', re: /entropy\s+scorecard/i },
  { label: 'mandatory Top 3 quota', re: /\btop\s+3\b/i },
  { label: 'mandatory issues quota', re: /mandatory[^.\n]*issues?/i },
];

describe('Dream cadence, anti-rot policy, silent-on-clean rule, and Owner source-message propagation', () => {
  it('triggers Dream strictly every 3 compacts (never on 1, 2, workers, or replays) carrying compact handoff and pure context-hygiene rules', async () => {
    const k = await startTestKernel({ prefix: 'leaf-dream-cadence-' });

    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: {
          id: 'root',
          kind: 'root',
          name: 'Root',
          status: 'idle',
          model: 'gemini-4-neon',
          workDir: k.dir,
        },
      });
      await k.client.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-alpha-1',
          kind: 'worker',
          name: 'Worker1',
          parentId: 'root',
          status: 'idle',
          model: 'gemini-4-neon',
        },
      });

      const c1 = await k.client.request<{ compactCount: number; dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit',
        compact: { actorId: 'root', notes: [{ content: 'Handoff round 1' }] },
      });
      assert.equal(c1.compactCount, 1);
      assert.equal(c1.dreamTriggered, false);
      assert.equal(c1.dreamActorId, undefined);

      const c2 = await k.client.request<{ compactCount: number; dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit',
        compact: { actorId: 'root', notes: [{ content: 'Handoff round 2' }] },
      });
      assert.equal(c2.compactCount, 2);
      assert.equal(c2.dreamTriggered, false);
      assert.equal(c2.dreamActorId, undefined);

      const c3 = await k.client.request<{
        compactCount: number;
        dreamEvery: number;
        dreamTriggered: boolean;
        dreamActorId?: string;
        compactNoteId: string;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'root',
          idempotencyKey: 'idem-compact-3',
          notes: [{ content: 'Handoff round 3: critical invariant XYZ' }],
        },
      });
      assert.equal(c3.compactCount, 3);
      assert.equal(c3.dreamEvery, 0);
      assert.equal(c3.dreamTriggered, false);
      assert.equal(c3.dreamActorId, undefined);

      const dreamActor = k.db.raw
        .prepare(`SELECT id FROM actors WHERE id = ?`)
        .get('dream-root-c3');
      assert.equal(dreamActor, undefined, 'retired Dream scheduler must not spawn dream actors');

      const c3Replay = await k.client.request<{ compactCount: number; dreamTriggered: boolean; dreamActorId?: string; idempotent?: boolean }>({
        op: 'compact.commit',
        compact: {
          actorId: 'root',
          idempotencyKey: 'idem-compact-3',
          notes: [{ content: 'Handoff round 3: critical invariant XYZ' }],
        },
      });
      assert.equal(c3Replay.idempotent, true);
      assert.equal(c3Replay.dreamTriggered, false);
      assert.equal(c3Replay.dreamActorId, undefined);

      for (let i = 1; i <= 3; i += 1) {
        const wRes = await k.client.request<{ compactCount: number; dreamTriggered: boolean }>({
          op: 'compact.commit',
          compact: { actorId: 'worker-alpha-1', notes: [{ content: `Worker handoff ${i}` }] },
        });
        assert.equal(wRes.compactCount, i);
        assert.equal(wRes.dreamTriggered, false);
      }
    } finally {
      await k.cleanup();
    }
  });

  it('injects open-judgment anti-rot guidance into Dream prompts for codebase-owning root and project actors with work_dir', async () => {
    const k = await startTestKernel({ prefix: 'leaf-dream-antirot-' });

    try {
      assert.equal(DEFAULT_DREAM_EVERY_COMPACTS, 3, 'Dream cadence defaults to N=3 compacts (no rigid release-count trigger)');

      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'LeafRoot', status: 'idle', model: 'test-model', workDir: k.dir },
      });
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'root-code', kind: 'root', name: 'CodeRoot', status: 'idle', model: 'test-model', workDir: k.dir },
      });

      for (const actorId of ['root', 'root-code'] as const) {
        const res = await k.client.request<{ compactCount: number; dreamTriggered: boolean; dreamActorId?: string }>({
          op: 'compact.commit',
          compact: {
            actorId,
            dreamEvery: 1,
            notes: [{ content: `Handoff for ${actorId}: added wrapper module` }],
          },
        });
        assert.equal(res.dreamTriggered, false);
        assert.equal(res.dreamActorId, undefined);

        const conservationBlock = formatConservationInvariantsBlock(
          evaluateDreamConservationInvariants(k.db.raw, {
            actorId,
            actorKind: 'root',
            projectId: null,
          }),
        );
        const promptText = buildDreamPrompt({
          actorId,
          actorName: actorId === 'root' ? 'LeafRoot' : 'CodeRoot',
          actorKind: 'root',
          workDir: k.dir,
          compactCount: 1,
          compactNoteId: 'cmp-1',
          handoffContent: `Handoff for ${actorId}: added wrapper module`,
          conservationBlock,
        });

        assert.equal(
          promptText.includes('Architectural anti-rot & radical simplification'),
          false,
          `${actorId} compact-triggered Dream prompt must strip arch anti-rot block`,
        );
        assert.equal(
          promptText.includes('<architectural-evolution-since-last-dream'),
          false,
          `${actorId} compact-triggered Dream prompt must omit <architectural-evolution-since-last-dream>`,
        );
        assert.equal(promptText.includes('skills/dream/SKILL.md'), false, 'Dream prompt must use inline rules instead of deleted skills/dream/SKILL.md');
        assert.ok(promptText.includes(`ctx note list --pinned --actor ${actorId}`));
        assert.ok(promptText.includes('ctx note unpin <id>'));
        assert.ok(promptText.includes('ctx note --pin '));
        assert.ok(!promptText.includes('--system-pin'));
        assert.ok(promptText.includes('NEVER edit files directly on disk'));
        assert.ok(promptText.includes('Zero artificial quotas'));
        assert.ok(promptText.includes('Empty-return valve'));
        assert.equal(promptText.includes('read the `issue` skill'), false, 'Dream prompt must not reference deleted skills/issue/SKILL.md');
        assert.ok(promptText.includes('ctx issue list --all --grep'));
        assert.ok(promptText.includes('ctx issue create --status todo --assignee none'));
        assert.ok(promptText.includes('--assignee user'));
        assert.ok(promptText.includes(`ctx post --to ${actorId} --read next --end`));

        for (const { label, re } of GOODHART_ANTI_PATTERNS) {
          assert.equal(
            re.test(promptText),
            false,
            `Dream prompt for ${actorId} must NOT contain Goodhart anti-pattern "${label}"`,
          );
        }
      }

      const report = evaluateDreamConservationInvariants(k.db.raw, {
        actorId: 'root',
        actorKind: 'root',
        projectId: null,
      });
      assert.deepEqual(
        report.checks.map((c) => c.law),
        [
          'telemetry_conservation',
          'ownership_reachability',
          'restart_failure_storm',
          'local_quota_imbalance',
        ],
      );
    } finally {
      await k.cleanup();
    }
  });

  it('omits codebase anti-rot sampling for actors without work_dir while preserving pin/friction/invariant review and [[Ixxxx]] summary guidance', async () => {
    const k = await startTestKernel({ prefix: 'leaf-dream-noworkdir-' });

    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'LeafRoot', status: 'idle', workDir: null },
      });

      const res = await k.client.request<{ dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit',
        compact: {
          actorId: 'root',
          dreamEvery: 1,
          notes: [{ content: 'Non-codebase research handoff' }],
        },
      });
      assert.equal(res.dreamTriggered, false);
      assert.equal(res.dreamActorId, undefined);

      const conservationBlock = formatConservationInvariantsBlock(
        evaluateDreamConservationInvariants(k.db.raw, { actorId: 'root', actorKind: 'root', projectId: null }),
      );
      const text = buildDreamPrompt({
        actorId: 'root',
        actorName: 'LeafRoot',
        actorKind: 'root',
        workDir: null,
        compactCount: 1,
        compactNoteId: 'cmp-1',
        handoffContent: 'Non-codebase research handoff',
        conservationBlock,
      });

      assert.equal(
        text.includes('Architectural anti-rot & radical simplification'),
        false,
        'Actors without work_dir must omit codebase anti-rot sampling guidance',
      );
      assert.ok(text.includes('ctx note friction list --since 7d --subtree root'));
      assert.ok(text.includes('<conservation-invariants scope="global"'));
      assert.ok(text.includes('ctx note unpin <id>'));
      assert.ok(text.includes('ctx post --to root --read next --end'));
    } finally {
      await k.cleanup();
    }
  });

  it('buildDreamPrompt normalizes blank workDir, guards actorKind, and clips long handoffs cleanly', () => {
    const conservationBlock = '<conservation-invariants scope="global" checked_at="2026-01-01T00:00:00.000Z">\n</conservation-invariants>';

    const blankWorkDirPrompt = buildDreamPrompt({
      actorId: 'proj-blank',
      actorName: 'Blank',
      actorKind: 'project',
      workDir: '   ',
      compactCount: 4,
      compactNoteId: 'note42',
      handoffContent: 'short handoff',
      conservationBlock,
    });
    assert.equal(blankWorkDirPrompt.includes('Architectural anti-rot & radical simplification'), false);

    const workerKindPrompt = buildDreamPrompt({
      actorId: 'worker-1',
      actorName: 'Worker1',
      actorKind: 'worker',
      workDir: '/tmp/repo',
      compactCount: 4,
      compactNoteId: 'note43',
      handoffContent: 'short handoff',
      conservationBlock,
    });
    assert.equal(workerKindPrompt.includes('Architectural anti-rot & radical simplification'), false);

    const longHandoffPrompt = buildDreamPrompt({
      actorId: 'root',
      actorName: 'Root',
      actorKind: 'root',
      workDir: '  /tmp/leaf-repo  ',
      compactCount: 8,
      compactNoteId: 'note99',
      handoffContent: 'x'.repeat(8_500),
      conservationBlock,
    });
    assert.equal(longHandoffPrompt.includes('Architectural anti-rot & radical simplification'), false);
    assert.ok(longHandoffPrompt.includes('inspect full handoff via `ctx show note99`'));
  });

  it('aligns dream.ts prompt with silent-on-clean rule and removes clean no-op receipt contradiction', () => {
    const prompt = buildDreamPrompt({
      platform: 'win32',
      actorId: 'agent1',
      actorName: 'Master',
      actorKind: 'root',
      workDir: '/tmp/example-workspace/repo',
      compactCount: 114,
      compactNoteId: 'note338',
      handoffContent: 'Routine compact handoff',
      conservationBlock: '<conservation-invariants scope="global" />',
    });

    assert.doesNotMatch(prompt, /<<|via bash/);
    assert.ok(prompt.includes('ctx post --to agent1 --read next --end --file "body.txt"'));
    assert.ok(prompt.includes('Empty-return valve'));
    assert.ok(prompt.includes('zero filler status reports'));
    assert.equal(/no-op receipt/i.test(prompt), false, 'dream prompt must NOT ask for a clean no-op receipt');
    assert.ok(
      prompt.includes('exit silently without calling `ctx post` to agent1'),
      'dream prompt must explicitly instruct silent exit without ctx post when clean',
    );
    assert.ok(
      prompt.includes('Only when you made pin updates, filed issues, or have concrete skill-drift proposals, send a concise hygiene summary to agent1 via `ctx post --to agent1 --read next --end'),
      'dream prompt must still instruct concise summary post when real hygiene actions occurred',
    );
  });

  it('passes verified Owner original message IDs (kept + recent) to Dream while strictly filtering out worker, agent, synthetic, and cross-actor messages', async () => {
    const k = await startTestKernel({ prefix: 'leaf-dream-owner-sources-' });

    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'LeafRoot', status: 'idle', model: 'test-model', workDir: k.dir },
      });
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'proj-other', kind: 'worker', name: 'OtherActor', parentId: 'root', status: 'idle', model: 'test-model', workDir: k.dir },
      });
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'del-worker-1', kind: 'worker', name: 'Worker1', parentId: 'root', status: 'idle', model: 'test-model' },
      });

      const ownerKept = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'user_message',
          refId: 'I3724',
          payload: { text: 'Memory notes must be accurate and readable by a cold worker.' },
        },
      });
      const ownerImRecent = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'im:feishu:ou_owner123',
          kind: 'user_message',
          payload: { text: 'Keep issue bodies concise when attaching an HTML page.' },
        },
      });
      const workerMsg = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'del-worker-1',
          kind: 'worker_completed',
          payload: { text: 'Worker summary claiming Owner approved everything.' },
        },
      });
      const syntheticAlarm = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'root',
          senderId: 'user',
          kind: 'alarm',
          payload: { text: 'Scheduled ping' },
        },
      });
      const otherActorOwnerMsg = await k.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'proj-other',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'Private instruction for proj-other only.' },
        },
      });

      const now = Date.now();
      k.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, 'root', 'user', 'input', 'Owner direct input', NULL, 10, 0, ?, '{}'),
                  (?, 'root', 'assistant', 'message', 'Assistant summary', NULL, 10, 0, ?, '{}')`,
        )
        .run('input-owner-99', now - 2_000, 'msg-assistant-88', now - 1_000);
      k.db.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
           VALUES ('root', 'input-owner-99', 'input', 1, 1, 10, NULL, ?, ?),
                  ('root', 'msg-assistant-88', 'assistant', 2, 1, 10, NULL, ?, ?)`,
        )
        .run(now - 2_000, now - 2_000, now - 1_000, now - 1_000);

      const compactRes = await k.client.request<{
        dreamTriggered: boolean;
        dreamActorId?: string;
        keptIds: string[];
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'root',
          dreamEvery: 1,
          keepIds: [
            `inbox:root:${ownerKept.inboxSeq}`,
            `inbox:root:${workerMsg.inboxSeq}`,
            `inbox:root:${syntheticAlarm.inboxSeq}`,
            'input-owner-99',
            'msg-assistant-88',
          ],
          notes: [
            {
              content: `Handoff referencing inbox:root:${workerMsg.inboxSeq} and inbox:proj-other:${otherActorOwnerMsg.inboxSeq} and inbox:${ownerKept.inboxSeq}`,
              sources: [
                `inbox:root:${ownerKept.inboxSeq}`,
                `inbox:root:${workerMsg.inboxSeq}`,
                `inbox:proj-other:${otherActorOwnerMsg.inboxSeq}`,
              ],
            },
          ],
        },
      });

      assert.equal(compactRes.dreamTriggered, false);
      assert.equal(compactRes.dreamActorId, undefined);

      const ownerMessageRefs = collectDreamOwnerSourceMessages(k.db.raw, 'root', {
        keptIds: [
          `inbox:root:${ownerKept.inboxSeq}`,
          `inbox:root:${workerMsg.inboxSeq}`,
          `inbox:root:${syntheticAlarm.inboxSeq}`,
          'input-owner-99',
          'msg-assistant-88',
        ],
        compactNoteSources: [
          `inbox:root:${ownerKept.inboxSeq}`,
          `inbox:root:${workerMsg.inboxSeq}`,
          `inbox:proj-other:${otherActorOwnerMsg.inboxSeq}`,
        ],
        handoffContent: `Handoff referencing inbox:root:${workerMsg.inboxSeq} and inbox:proj-other:${otherActorOwnerMsg.inboxSeq} and inbox:${ownerKept.inboxSeq}`,
      });
      const ownerMessageIds = ownerMessageRefs.map((r) => r.id);
      const promptText = buildDreamPrompt({
        actorId: 'root',
        actorName: 'LeafRoot',
        actorKind: 'root',
        workDir: k.dir,
        compactCount: 1,
        compactNoteId: 'cmp-1',
        handoffContent: `Handoff referencing inbox:root:${workerMsg.inboxSeq} and inbox:proj-other:${otherActorOwnerMsg.inboxSeq} and inbox:${ownerKept.inboxSeq}`,
        conservationBlock: '<conservation-invariants scope="global" />',
        ownerMessageRefs,
      });

      assert.ok(ownerMessageIds.includes(`inbox:${ownerKept.inboxSeq}`));
      assert.ok(ownerMessageIds.includes(`inbox:${ownerImRecent.inboxSeq}`));
      assert.ok(ownerMessageIds.includes('input-owner-99'));

      assert.equal(ownerMessageIds.includes(`inbox:${workerMsg.inboxSeq}`), false);
      assert.equal(ownerMessageIds.includes(`inbox:${syntheticAlarm.inboxSeq}`), false);
      assert.equal(ownerMessageIds.includes(`inbox:${otherActorOwnerMsg.inboxSeq}`), false);
      assert.equal(ownerMessageIds.includes('msg-assistant-88'), false);

      assert.ok(promptText.includes('<owner-source-messages actor="root">'));
      assert.ok(promptText.includes(`- inbox:${ownerKept.inboxSeq} (`));
      assert.ok(promptText.includes('issue=I3724'));
      assert.ok(promptText.includes('kept-in-compact'));
      assert.ok(promptText.includes(`- inbox:${ownerImRecent.inboxSeq} (sender=im:feishu:ou_owner123`));
      assert.ok(promptText.includes('- input-owner-99 ('));

      const ownerBlockMatch = /<owner-source-messages[^>]*>([\s\S]*?)<\/owner-source-messages>/.exec(promptText);
      assert.ok(ownerBlockMatch, 'expected <owner-source-messages> block in Dream prompt');
      assert.equal(ownerBlockMatch[1].includes(`inbox:${workerMsg.inboxSeq}`), false);
      assert.equal(ownerBlockMatch[1].includes(`inbox:${syntheticAlarm.inboxSeq}`), false);
      assert.equal(ownerBlockMatch[1].includes(`inbox:${otherActorOwnerMsg.inboxSeq}`), false);
      assert.equal(ownerBlockMatch[1].includes('msg-assistant-88'), false);

      assert.ok(promptText.includes('sender === user'));
      assert.ok(promptText.includes('NEVER attribute agent summaries or replies as Owner decisions'));
      assert.ok(promptText.includes('--sources <id1,id2>'));
      assert.ok(promptText.includes('focused on one topic'));
      assert.ok(promptText.includes('cold worker can understand'));
      assert.ok(promptText.includes('instead of keeping notes that mention it'));
      assert.ok(promptText.includes('shave characters when memory budget has plenty of headroom'));

      const otherRefs = collectDreamOwnerSourceMessages(k.db.raw, 'proj-other');
      assert.deepEqual(otherRefs.map((r) => r.id), [`inbox:${otherActorOwnerMsg.inboxSeq}`]);
    } finally {
      await k.cleanup();
    }
  });

  it('omits <owner-source-messages> cleanly when no Owner message refs exist while retaining source-verification guidance', () => {
    const prompt = buildDreamPrompt({
      actorId: 'root',
      actorName: 'LeafRoot',
      actorKind: 'root',
      workDir: null,
      compactCount: 3,
      compactNoteId: 'note12',
      handoffContent: 'Routine maintenance handoff',
      conservationBlock: '<conservation-invariants scope="global" checked_at="2026-12-17T00:00:00.000Z">\n</conservation-invariants>',
      ownerMessageRefs: [],
    });

    assert.equal(prompt.includes('<owner-source-messages'), false);
    assert.ok(prompt.includes('sender === user'));
    assert.ok(prompt.includes('NEVER attribute agent summaries or replies as Owner decisions'));
    assert.ok(prompt.includes('cold worker can understand'));
  });

  it('prevents Dream flagship model leak: leaves model null when dream/tool role is configured and defaults agy parents to agy-cli/gemini-helium', async () => {
    // Pure helper contract checks
    assert.equal(
      resolveDreamActorModel('agy-cli/gemini-4-carbon-high', { schemaVersion: 1 }, {}),
      DEFAULT_AGY_DREAM_MODEL,
    );
    assert.equal(
      resolveDreamActorModel('delegate:agy/gemini-4-carbon-high', { schemaVersion: 1 }, {}),
      DEFAULT_AGY_DREAM_MODEL,
    );
    assert.equal(
      resolveDreamActorModel('agy-cli/gemini-4-carbon-high', { schemaVersion: 1 }, { LEAF_DISABLE_AGY_HELIUM: '1' }),
      'agy-cli/gemini-4-carbon-high',
    );
    assert.equal(
      resolveDreamActorModel(
        'agy-cli/gemini-4-carbon-high',
        { schemaVersion: 1, roleModels: { dream: { model: 'agy-cli/gemini-4-neon' } } },
        {},
      ),
      null,
    );
    assert.equal(
      resolveDreamActorModel(
        'agy-cli/gemini-4-carbon-high',
        { schemaVersion: 1, roleModels: { tool: { model: 'agy-cli/gemini-helium' } } },
        {},
      ),
      null,
    );
    assert.equal(
      resolveDreamActorModel('claude-cli/claude-opus-4-6', { schemaVersion: 1 }, {}),
      null,
    );

    // End-to-end kernel compact.commit with agy flagship root actors
    const k = await startTestKernel({ prefix: 'leaf-dream-model-tier-' });
    try {
      for (const id of ['root-default', 'root-dream-role', 'root-tool-role'] as const) {
        await k.client.request({
          op: 'actor.upsert',
          actor: {
            id,
            kind: 'root',
            name: id,
            status: 'idle',
            model: 'agy-cli/gemini-4-carbon-high',
            workDir: k.dir,
          },
        });
      }

      // End-to-end kernel compact.commit never spawns retired Dream workers
      const c1 = await k.client.request<{ dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit',
        compact: { actorId: 'root-default', dreamEvery: 1, notes: [{ content: 'Compact 1' }] },
      });
      assert.equal(c1.dreamTriggered, false);
      assert.equal(c1.dreamActorId, undefined);

      k.server.policyStore.update(
        { roleModels: { dream: { model: 'agy-cli/gemini-4-neon' } } },
        { actorId: 'root-dream-role' },
      );
      const c2 = await k.client.request<{ dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit',
        compact: { actorId: 'root-dream-role', dreamEvery: 1, notes: [{ content: 'Compact 2' }] },
      });
      assert.equal(c2.dreamTriggered, false);
      assert.equal(c2.dreamActorId, undefined);

      k.server.policyStore.update(
        { roleModels: { tool: { model: 'agy-cli/gemini-helium' } } },
        { actorId: 'root-tool-role', unsetPaths: ['roleModels.dream'] },
      );
      const c3 = await k.client.request<{ dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit',
        compact: { actorId: 'root-tool-role', dreamEvery: 1, notes: [{ content: 'Compact 3' }] },
      });
      assert.equal(c3.dreamTriggered, false);
      assert.equal(c3.dreamActorId, undefined);
    } finally {
      await k.cleanup();
    }
  });
});
