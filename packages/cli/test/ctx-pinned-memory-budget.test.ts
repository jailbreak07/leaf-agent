import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createWorkerCapabilityProxy } from '../../execd/src/index.ts';
import { GatewayRoStore, GatewayServer } from '../../gateway/src/index.ts';
import { openKernelDb } from '../../kernel/src/index.ts';
import { buildSystemPrompt } from '../../runner/src/prompt-builder.ts';
import { ReadOnlyLocalStore } from '../../runner/src/store-ro.ts';
import {
  DEFAULT_PINNED_MEMORY_MAX_CHARS,
  DEFAULT_PINNED_NOTE_LIMIT,
  evaluatePinnedMemoryBudget,
  evaluatePinnedMemoryBudgetForActor,
  type TraceMemories,
} from '../../store/src/index.ts';
import {
  formatPinnedMemoryBudgetLines,
  formatTurnTelemetryLines,
} from '../src/ctx/commands/diag.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

function insertPinnedNote(
  db: ReturnType<typeof openKernelDb>['raw'],
  opts: {
    id: string;
    actorId: string;
    scope: string;
    topic: string;
    content: string;
    createdAt: number;
    pinnedBy?: string;
  },
): void {
  const meta = JSON.stringify({
    sources: [],
    content: opts.content,
    systemPin: true,
    scope: opts.scope,
    topic: opts.topic,
    topicSource: 'explicit',
    pinnedBy: opts.pinnedBy ?? opts.actorId,
    pinnedAt: opts.createdAt,
  });
  db.prepare(
    `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
     VALUES (?, ?, NULL, 'system', 'note', ?, NULL, ?, 0, ?, ?)`,
  ).run(
    opts.id,
    opts.actorId,
    opts.content.slice(0, 512),
    Math.max(1, Math.ceil(opts.content.length / 4)),
    opts.createdAt,
    meta,
  );
}

function makeExactEntryContent(
  id: string,
  scope: string,
  topic: string,
  targetEntryChars: number,
  fillChar = 'A',
): string {
  const prefix = `- [${id}] [${scope}] ${topic}: `;
  const bodyLen = targetEntryChars - prefix.length;
  assert.ok(bodyLen > 0, `targetEntryChars (${targetEntryChars}) must exceed prefix length (${prefix.length})`);
  return fillChar.repeat(bodyLen);
}

describe('pinned <memory> 16k budget parity & CLI observability', () => {
  const tmp = createTempDirTracker('leaf-pin-budget-');
  afterEach(() => tmp.cleanup());

  it('matches prompt-builder <memory> 16k char & 50-note truncation character-for-character (including CJK, user-profile, and provenance rendering)', () => {
    const dir = tmp.makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const baseTs = 1_700_000_000_000;
    kdb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', ?, -1, 0, ?)`,
      )
      .run(dir, baseTs);

    const runParityCheck = (label: string) => {
      const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = roStore.actors.get('agent1')!;
        let traceMem: TraceMemories | null = null;
        let truncations = 0;
        buildSystemPrompt({
          actor,
          model: 'gemini-4-neon',
          store: roStore,
          onMemories: (t) => { traceMem = t; },
          onTruncation: (info) => {
            if (info.sources.includes('pinned_memories')) truncations += 1;
          },
        });
        assert.ok(traceMem, `${label}: expected traceMemories`);
        const evalRes = evaluatePinnedMemoryBudgetForActor(kdb.raw, {
          id: 'agent1',
          kind: 'root',
          parentId: null,
          projectId: null,
        });
        const promptIncludedMemoryIds = (traceMem as TraceMemories).included
          .filter((entry) => entry.topic.trim().toLowerCase() !== 'user-profile')
          .map((entry) => entry.id);
        const promptExcludedMemoryIds = (traceMem as TraceMemories).excluded
          .filter((entry) => entry.reason === 'char_budget' || entry.reason === 'count_limit')
          .map((entry) => entry.id);

        assert.deepEqual(evalRes.budget.includedNoteIds, promptIncludedMemoryIds, `${label}: includedNoteIds mismatch`);
        assert.deepEqual(evalRes.budget.droppedNoteIds, promptExcludedMemoryIds, `${label}: droppedNoteIds mismatch`);
        assert.equal(evalRes.budget.truncated, truncations > 0, `${label}: truncated boolean mismatch`);
        return evalRes.budget;
      } finally {
        roStore.close();
      }
    };

    try {
      // 1) Exact 16,000-char boundary (8,000 + '\n' + 7,999 = 16,000) + independent user-profile pins + provenance lines.
      insertPinnedNote(kdb.raw, {
        id: 'note-profile-old',
        actorId: 'agent1',
        scope: 'global',
        topic: 'user-profile',
        content: '旧版画像'.repeat(400),
        createdAt: baseTs + 1,
      });
      insertPinnedNote(kdb.raw, {
        id: 'note-profile-cur',
        actorId: 'agent1',
        scope: 'global',
        topic: 'user-profile',
        content: '新版用户画像：偏好直白中文。'.repeat(200),
        createdAt: baseTs + 2,
      });
      insertPinnedNote(kdb.raw, {
        id: 'note-old-cjk',
        actorId: 'agent1',
        scope: 'global',
        topic: '规则一',
        content: `# 规则一\n来源：input100, note20\n${makeExactEntryContent('note-old-cjk', 'global', '规则一', 7_999, '红')}`,
        createdAt: baseTs + 10,
      });
      insertPinnedNote(kdb.raw, {
        id: 'note-new-cjk',
        actorId: 'agent1',
        scope: 'global',
        topic: '规则二',
        content: makeExactEntryContent('note-new-cjk', 'global', '规则二', 8_000, '线'),
        createdAt: baseTs + 20,
      });

      const exact16k = runParityCheck('exact-16000-chars');
      assert.equal(exact16k.usedChars, DEFAULT_PINNED_MEMORY_MAX_CHARS);
      assert.equal(exact16k.keptChars, DEFAULT_PINNED_MEMORY_MAX_CHARS);
      assert.equal(exact16k.truncated, false);
      assert.equal(exact16k.userProfileNoteId, 'note-profile-cur');
      assert.deepEqual(exact16k.supersededUserProfileNoteIds, ['note-profile-old']);

      // 2) Add 1 char to newest note -> 8,001 + '\n' + 7,999 = 16,001 -> oldest note dropped!
      // Also add an even older tiny note to confirm ALL older notes after overflow are omitted.
      insertPinnedNote(kdb.raw, {
        id: 'note-tiny-oldest',
        actorId: 'agent1',
        scope: 'global',
        topic: 'Tiny',
        content: 'tiny',
        createdAt: baseTs + 5,
      });
      kdb.raw.prepare(`DELETE FROM messages_meta WHERE id = 'note-new-cjk'`).run();
      insertPinnedNote(kdb.raw, {
        id: 'note-new-cjk',
        actorId: 'agent1',
        scope: 'global',
        topic: '规则二',
        content: makeExactEntryContent('note-new-cjk', 'global', '规则二', 8_001, '线'),
        createdAt: baseTs + 20,
      });

      const over16k = runParityCheck('over-16000-chars');
      assert.equal(over16k.truncated, true);
      assert.equal(over16k.truncationReason, 'char_budget');
      assert.equal(over16k.keptChars, 8_001);
      assert.ok(over16k.usedChars > DEFAULT_PINNED_MEMORY_MAX_CHARS);
      assert.deepEqual(over16k.includedNoteIds, ['note-new-cjk']);
      assert.deepEqual(over16k.droppedNoteIds, ['note-old-cjk', 'note-tiny-oldest']);

      // 3) Single oversized note (> 16k) must still be included (lines.length === 0 rule); second note dropped.
      const singleOver = evaluatePinnedMemoryBudget([
        { id: 'n-big', scope: 'global', topic: 'Big', content: 'X'.repeat(17_000) },
      ]);
      assert.equal(singleOver.truncated, false);
      assert.deepEqual(singleOver.includedNoteIds, ['n-big']);
      assert.deepEqual(singleOver.droppedNoteIds, []);

      const singleOverPlusTiny = evaluatePinnedMemoryBudget([
        { id: 'n-big', scope: 'global', topic: 'Big', content: 'X'.repeat(17_000) },
        { id: 'n-small', scope: 'global', topic: 'Small', content: 'ok' },
      ]);
      assert.equal(singleOverPlusTiny.truncated, true);
      assert.deepEqual(singleOverPlusTiny.includedNoteIds, ['n-big']);
      assert.deepEqual(singleOverPlusTiny.droppedNoteIds, ['n-small']);

      // 4) 50-note count_limit truncation when total chars < 16k.
      kdb.raw.prepare(`DELETE FROM messages_meta`).run();
      for (let i = 1; i <= DEFAULT_PINNED_NOTE_LIMIT + 2; i += 1) {
        insertPinnedNote(kdb.raw, {
          id: `note-c${i}`,
          actorId: 'agent1',
          scope: 'global',
          topic: `T${i}`,
          content: `short body ${i}`,
          createdAt: baseTs + i * 10,
        });
      }
      const overCount = runParityCheck('over-50-notes');
      assert.equal(overCount.truncated, true);
      assert.equal(overCount.truncationReason, 'count_limit');
      assert.equal(overCount.keptNotes, DEFAULT_PINNED_NOTE_LIMIT);
      assert.deepEqual(overCount.droppedNoteIds, ['note-c2', 'note-c1']);
    } finally {
      kdb.close();
    }
  });

  it('warns on ctx note --pin and ctx note pin overflow (human stderr + JSON budgetWarning), ignores user-profile, and annotates ctx note list --pinned [--all]', async () => {
    const fx = await startCtxKernel({
      dir: tmp.makeDir(),
      actors: [
        { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'gemini-4-neon' },
        { id: 'worker-1', kind: 'worker', parentId: 'agent1', name: 'Worker1', status: 'idle', model: 'gemini-4-neon' },
      ],
    });
    const rootEnv = fx.envFor('agent1');
    const workerEnv = fx.envFor('worker-1');

    try {
      // Seed 2 older root-visible notes + 1 worker-only note (must not count against root's budget).
      const nOld1 = await runCtxMain(
        ['note', '-m', 'O'.repeat(6_000), '--pin', '--scope', 'global', '--topic', 'OldRule1', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(nOld1.exitCode, 0, nOld1.stderr);
      const old1 = JSON.parse(nOld1.stdout) as { id: string; budgetWarning?: unknown };
      assert.equal(old1.budgetWarning, undefined, 'within 16k must not emit budgetWarning');
      assert.equal(nOld1.stderr, '');

      const nOld2 = await runCtxMain(
        ['note', '-m', 'P'.repeat(6_000), '--pin', '--scope', 'global', '--topic', 'OldRule2', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(nOld2.exitCode, 0, nOld2.stderr);
      const old2 = JSON.parse(nOld2.stdout) as { id: string; budgetWarning?: unknown };
      assert.equal(old2.budgetWarning, undefined);

      const nWorker = await runCtxMain(
        ['note', '-m', 'W'.repeat(5_000), '--pin', '--scope', 'actor:worker-1', '--topic', 'WorkerOnly', '--json'],
        { env: workerEnv, cwd: fx.dir },
      );
      assert.equal(nWorker.exitCode, 0, nWorker.stderr);
      const workerPin = JSON.parse(nWorker.stdout) as { id: string; budgetWarning?: unknown };
      // Worker sees global (12k) + worker-only (5k) = 17k -> overflows worker-1's view!
      assert.ok(workerPin.budgetWarning, 'worker view exceeding 16k should emit budgetWarning');

      // Now push root's <memory> over 16k via human `ctx note --pin`.
      const nPushHuman = await runCtxMain(
        ['note', '-m', 'N'.repeat(6_000), '--pin', '--scope', 'global', '--topic', 'NewRule3'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(nPushHuman.exitCode, 0);
      assert.match(nPushHuman.stdout, /\(pinned in <memory>: global\)/);
      assert.match(nPushHuman.stderr, /warning: <memory> budget exceeded for agent1 \(\d+\/16000 chars/);
      assert.match(nPushHuman.stderr, new RegExp(old1.id));

      // Also verify `--json` on `ctx note --pin` includes structured budgetWarning while keeping existing fields.
      const nPushJson = await runCtxMain(
        ['note', '-m', 'M'.repeat(4_500), '--pin', '--scope', 'actor:agent1', '--topic', 'NewRule4', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(nPushJson.exitCode, 0);
      const pushJsonObj = JSON.parse(nPushJson.stdout) as {
        id: string;
        systemPin: boolean;
        scope: string;
        budgetWarning?: {
          actorId: string;
          usedChars: number;
          keptChars: number;
          maxChars: number;
          droppedCount: number;
          droppedNoteIds: string[];
          reason: string;
        };
      };
      assert.equal(pushJsonObj.systemPin, true);
      assert.equal(pushJsonObj.scope, 'actor:agent1');
      assert.ok(pushJsonObj.budgetWarning, 'expected budgetWarning in --json');
      assert.equal(pushJsonObj.budgetWarning.actorId, 'agent1');
      assert.equal(pushJsonObj.budgetWarning.maxChars, 16_000);
      assert.ok(pushJsonObj.budgetWarning.usedChars > 16_000);
      assert.ok(pushJsonObj.budgetWarning.keptChars <= 16_000);
      assert.equal(pushJsonObj.budgetWarning.reason, 'char_budget');
      assert.deepEqual(pushJsonObj.budgetWarning.droppedNoteIds, [old2.id, old1.id]);

      // Updating/creating user-profile while <memory> is over 16k must NOT emit a <memory> 16k warning.
      const profileRes = await runCtxMain(
        ['note', '-m', 'Owner prefers concise Chinese.', '--pin', '--scope', 'global', '--topic', 'user-profile', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(profileRes.exitCode, 0);
      assert.equal(profileRes.stderr, '');
      const profileObj = JSON.parse(profileRes.stdout) as { id: string; budgetWarning?: unknown };
      assert.equal(profileObj.budgetWarning, undefined);

      // Pinning an existing plain note via `ctx note pin <noteId>` also emits budgetWarning.
      const plainRes = await runCtxMain(['note', '-m', 'Q'.repeat(1_000), '--json'], { env: rootEnv, cwd: fx.dir });
      assert.equal(plainRes.exitCode, 0, plainRes.stderr);
      const plainId = (JSON.parse(plainRes.stdout) as { id: string }).id;
      const pinExistingRes = await runCtxMain(
        ['note', 'pin', plainId, '--scope', 'actor:agent1', '--topic', 'PinnedExisting', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(pinExistingRes.exitCode, 0);
      const pinExistingObj = JSON.parse(pinExistingRes.stdout) as {
        id: string;
        budgetWarning?: { droppedNoteIds: string[]; maxChars: number };
      };
      assert.equal(pinExistingObj.id, plainId);
      assert.equal(pinExistingObj.budgetWarning?.maxChars, 16_000);
      assert.ok(pinExistingObj.budgetWarning?.droppedNoteIds.includes(old1.id));
      assert.match(pinExistingRes.stderr, /warning: <memory> budget exceeded for agent1/);

      // `ctx note list --pinned` human output marks omitted rows with [omitted >16k] and shows budget summary.
      const listHuman = await runCtxMain(['note', 'list', '--pinned'], { env: rootEnv, cwd: fx.dir });
      assert.equal(listHuman.exitCode, 0, listHuman.stderr);
      assert.match(listHuman.stdout, new RegExp(`${old1.id}\\t\\[global\\] \\[omitted >16k\\]`));
      assert.match(listHuman.stdout, new RegExp(`${old2.id}\\t\\[global\\] \\[omitted >16k\\]`));
      assert.doesNotMatch(listHuman.stdout, new RegExp(`${profileObj.id}.*\\[omitted >16k\\]`));
      assert.match(listHuman.stdout, /<memory> budget: \d+ \/ 16000 chars \(\d+ kept, 2 omitted: /);

      // Even with `--limit 2`, summary still reflects full actor budget and dropped IDs.
      const listLimited = await runCtxMain(['note', 'list', '--pinned', '--limit', '2'], { env: rootEnv, cwd: fx.dir });
      assert.equal(listLimited.exitCode, 0, listLimited.stderr);
      assert.match(listLimited.stdout, new RegExp(`2 omitted: ${old2.id}, ${old1.id}`));

      // `ctx note list --pinned --json` attaches promptStatus / omittedFromPrompt / omittedReason / promptChars.
      const listJson = await runCtxMain(['note', 'list', '--pinned', '--json'], { env: rootEnv, cwd: fx.dir });
      assert.equal(listJson.exitCode, 0, listJson.stderr);
      const listedItems = JSON.parse(listJson.stdout) as Array<{
        id: string;
        promptStatus: string;
        omittedFromPrompt: boolean;
        omittedReason: string | null;
        promptChars: number | null;
      }>;
      const byId = new Map(listedItems.map((item) => [item.id, item]));
      assert.equal(byId.get(old1.id)?.promptStatus, 'omitted_char_budget');
      assert.equal(byId.get(old1.id)?.omittedFromPrompt, true);
      assert.equal(byId.get(old1.id)?.omittedReason, 'char_budget');
      assert.equal(byId.get(profileObj.id)?.promptStatus, 'user_profile');
      assert.equal(byId.get(profileObj.id)?.omittedFromPrompt, false);
      assert.equal(byId.get(profileObj.id)?.promptChars, null);
      assert.equal(byId.get(plainId)?.promptStatus, 'included');
      assert.equal(byId.get(plainId)?.omittedFromPrompt, false);

      // `ctx note list --pinned --all` evaluates root view, names the view in summary, and marks worker-only out_of_scope.
      const listAllHuman = await runCtxMain(['note', 'list', '--pinned', '--all'], { env: rootEnv, cwd: fx.dir });
      assert.equal(listAllHuman.exitCode, 0, listAllHuman.stderr);
      assert.match(listAllHuman.stdout, /<memory> budget \(agent1\): \d+ \/ 16000 chars/);
      assert.match(listAllHuman.stdout, new RegExp(`${old1.id}\\t\\[worker-visible\\]\\t\\[global\\] \\[omitted >16k\\]`));
      assert.doesNotMatch(listAllHuman.stdout, new RegExp(`${workerPin.id}.*\\[omitted >16k\\]`));

      const listAllJson = await runCtxMain(['note', 'list', '--pinned', '--all', '--json'], { env: rootEnv, cwd: fx.dir });
      assert.equal(listAllJson.exitCode, 0, listAllJson.stderr);
      const allById = new Map(
        (JSON.parse(listAllJson.stdout) as Array<{ id: string; promptStatus: string; omittedFromPrompt: boolean }>)
          .map((item) => [item.id, item]),
      );
      assert.equal(allById.get(workerPin.id)?.promptStatus, 'out_of_scope');
      assert.equal(allById.get(workerPin.id)?.omittedFromPrompt, false);
      assert.equal(allById.get(old1.id)?.promptStatus, 'omitted_char_budget');

      // Cross-actor scope impact: root pinning --actor worker-1 --scope global still warns on affected view.
      const crossActorRes = await runCtxMain(
        ['note', '-m', 'X'.repeat(500), '--pin', '--actor', 'worker-1', '--scope', 'global', '--topic', 'CrossActor', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(crossActorRes.exitCode, 0);
      const crossActorObj = JSON.parse(crossActorRes.stdout) as {
        id: string;
        budgetWarning?: { actorId: string; droppedNoteIds: string[] };
      };
      assert.ok(crossActorObj.budgetWarning, 'cross-actor global pin must still emit budgetWarning');
      assert.ok(crossActorObj.budgetWarning.droppedNoteIds.length > 0);

      // Proxied worker (no local state.db access) still gets budget annotations & write-time warning via proxy fallback.
      const proxySock = path.join(fx.dir, 'w-proxy.sock');
      const proxy = createWorkerCapabilityProxy({
        socketPath: proxySock,
        upstreamSocketPath: fx.sockPath,
        actorId: 'worker-1',
        actorKind: 'worker',
        parentId: 'agent1',
      });
      await proxy.start();
      try {
        const sandboxedWorkerEnv = cleanCtxTestEnv({
          LEAF_CTX_PROXY_SOCK: proxySock,
          LEAF_STATE_DB: path.join(fx.dir, 'missing-sandboxed.db'),
          LEAF_TRACES_DIR: fx.tracesDir,
          LEAF_ACTOR_ID: 'worker-1',
        });
        const proxiedList = await runCtxMain(['note', 'list', '--pinned'], { env: sandboxedWorkerEnv, cwd: fx.dir });
        assert.equal(proxiedList.exitCode, 0, proxiedList.stderr);
        assert.match(proxiedList.stdout, /<memory> budget: \d+ \/ 16000 chars/);
        assert.match(proxiedList.stdout, /\[omitted >16k\]/);
      } finally {
        await proxy.close();
      }
    } finally {
      await fx.close();
    }
  });

  it('surfaces pinned_overflow note IDs in ctx status --diag (both alongside trunc=N and proactively when trunc=0)', async () => {
    // Unit-check formatter functions including sanitization.
    assert.deepEqual(formatPinnedMemoryBudgetLines(null), []);
    assert.deepEqual(formatPinnedMemoryBudgetLines({ truncated: false, droppedNoteIds: [] }), []);
    const formattedBudget = formatPinnedMemoryBudgetLines({
      actorId: 'agent1\ninj',
      usedChars: 18_500,
      keptChars: 15_831,
      maxChars: 16_000,
      maxNotes: 50,
      totalNotes: 31,
      keptNotes: 27,
      truncated: true,
      truncationReason: 'char_budget',
      droppedNoteIds: ['note704', 'note425\n', 'note37'],
    });
    assert.equal(formattedBudget.length, 1);
    assert.equal(
      formattedBudget[0],
      'pinned_memory(agent1 inj): 18500/16000 chars (15831 kept, 3 omitted) pinned_overflow=note704,note425,note37',
    );
    for (const line of formattedBudget) assert.doesNotMatch(line, /[\r\n]/);

    const ttWithOverflow = formatTurnTelemetryLines(
      {
        window1h: {
          turnCount: 2,
          faults: { nonZeroExitCount: 0, nonZeroExitRate: 0, alreadyActiveCount: 0, timeoutCount: 0, byErrorCode: {} },
          promptTruncationCount: 1,
        },
        window24h: {
          turnCount: 5,
          latencyMs: { turnWallMs: { count: 5, p50: 1000, p95: 2000 } },
          tokens: { input: 5000, cacheRead: 2000, output: 100, weightedCacheHitRate: 0.4, byRole: {} },
          faults: { nonZeroExitCount: 0, nonZeroExitRate: 0, alreadyActiveCount: 0, timeoutCount: 0, byErrorCode: {} },
          promptTruncationCount: 4,
        },
      },
      { truncated: true, droppedNoteIds: ['note704', 'note37'] },
    );
    assert.equal(ttWithOverflow.length, 3);
    assert.match(ttWithOverflow[2]!, /trunc=1\/4 pinned_overflow=note704,note37$/);

    // End-to-end `ctx status --diag` with real SQLite + read-only Gateway.
    const dir = tmp.makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      kdb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'root', 'Master', NULL, NULL, 'idle', 'gemini-4-neon', ?, -1, 0, ?)`,
        )
        .run(dir, now);
      insertPinnedNote(kdb.raw, {
        id: 'note37',
        actorId: 'agent1',
        scope: 'global',
        topic: 'Baseline1',
        content: 'B'.repeat(4_000),
        createdAt: now - 300_000,
      });
      insertPinnedNote(kdb.raw, {
        id: 'note425',
        actorId: 'agent1',
        scope: 'global',
        topic: 'Baseline2',
        content: 'C'.repeat(4_000),
        createdAt: now - 200_000,
      });
      insertPinnedNote(kdb.raw, {
        id: 'note2001',
        actorId: 'agent1',
        scope: 'global',
        topic: 'Recent1',
        content: 'R'.repeat(7_000),
        createdAt: now - 100_000,
      });
      insertPinnedNote(kdb.raw, {
        id: 'note2002',
        actorId: 'agent1',
        scope: 'global',
        topic: 'Recent2',
        content: 'S'.repeat(7_000),
        createdAt: now - 50_000,
      });
    });
    kdb.close();

    const store = new GatewayRoStore({ dbPath, tracesDir });
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: false,
      store,
      tracesDir,
      settingsPath: path.join(dir, 'settings.json'),
      socketPath: path.join(dir, 'missing-kernel.sock'),
      env: cleanCtxTestEnv({ LEAF_DATA_DIR: dir }),
      outbound: { log: () => {} },
    });
    const addr = await gw.start();
    const env = cleanCtxTestEnv({
      LEAF_CTX_PROXY_SOCK: '',
      LEAF_STATE_DB: dbPath,
      LEAF_KERNEL_SOCK: path.join(dir, 'missing-kernel.sock'),
      LEAF_ACTOR_ID: 'agent1',
    });

    try {
      // Case A: trunc=0 (no turns recorded yet), but root pins already exceed 16k -> proactive pinned_memory line!
      const diagProactive = await runCtxMain(['status', '--diag', '--gateway', addr.url], { env, cwd: dir });
      assert.equal(diagProactive.exitCode, 0, diagProactive.stderr);
      assert.match(
        diagProactive.stdout,
        /pinned_memory\(agent1\): \d+\/16000 chars \(\d+ kept, 2 omitted\) pinned_overflow=note425,note37/,
      );

      // Case B: record a turn with promptTruncation.truncated = true -> both faults line AND pinned_memory show IDs!
      const kdb2 = openKernelDb(dbPath);
      kdb2.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('m-trunc-1', 'agent1', 't-1', 'assistant', 'assistant', 'ok', NULL, 50, 0, ?, ?)`,
        )
        .run(
          now - 10_000,
          JSON.stringify({
            exitCode: 0,
            inputTokens: 1000,
            cacheReadTokens: 0,
            outputTokens: 50,
            promptTruncation: {
              truncated: true,
              rawBytes: 22_000,
              keptBytes: 14_000,
              droppedEntries: 2,
              sources: ['pinned_memories'],
            },
          }),
        );
      kdb2.close();

      const diagWithTrunc = await runCtxMain(['status', '--diag', '--gateway', addr.url], { env, cwd: dir });
      assert.equal(diagWithTrunc.exitCode, 0, diagWithTrunc.stderr);
      assert.match(diagWithTrunc.stdout, /trunc=1\/1 pinned_overflow=note425,note37/);
      assert.match(
        diagWithTrunc.stdout,
        /pinned_memory\(agent1\): \d+\/16000 chars \(\d+ kept, 2 omitted\) pinned_overflow=note425,note37/,
      );

      const diagSummary = await runCtxMain(['status', '--diag', '--gateway', addr.url, '--summary'], { env, cwd: dir });
      assert.equal(diagSummary.exitCode, 0, diagSummary.stderr);
      assert.ok(diagSummary.stdout.trimEnd().split('\n').length <= 30);
      assert.match(diagSummary.stdout, /pinned_overflow=note425,note37/);

      const diagJson = await runCtxMain(['status', '--diag', '--gateway', addr.url, '--json'], { env, cwd: dir });
      assert.equal(diagJson.exitCode, 0, diagJson.stderr);
      const parsed = JSON.parse(diagJson.stdout) as {
        pinnedMemoryBudget?: {
          actorId: string;
          usedChars: number;
          keptChars: number;
          maxChars: number;
          truncated: boolean;
          droppedNoteIds: string[];
        };
      };
      assert.equal(parsed.pinnedMemoryBudget?.actorId, 'agent1');
      assert.equal(parsed.pinnedMemoryBudget?.maxChars, 16_000);
      assert.equal(parsed.pinnedMemoryBudget?.truncated, true);
      assert.deepEqual(parsed.pinnedMemoryBudget?.droppedNoteIds, ['note425', 'note37']);

      // Case C: when root pins drop back under 16k, diag omits pinned_memory(...) and pinned_overflow=.
      const kdb3 = openKernelDb(dbPath);
      kdb3.raw.prepare(`DELETE FROM messages_meta WHERE id IN ('note2001', 'note2002')`).run();
      kdb3.close();

      const diagHealthy = await runCtxMain(['status', '--diag', '--gateway', addr.url], { env, cwd: dir });
      assert.equal(diagHealthy.exitCode, 0, diagHealthy.stderr);
      assert.doesNotMatch(diagHealthy.stdout, /pinned_memory\(/);
      assert.doesNotMatch(diagHealthy.stdout, /pinned_overflow=/);
    } finally {
      await gw.close();
      store.close();
    }
  });
});
