import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  indexDeliverableInTx,
  indexInboxInTx,
  indexIssueInTx,
  indexMessageMetaInTx,
  openKernelDb,
} from '../../kernel/src/index.ts';
import {
  SEARCH_MESSAGES_FTS_V2_SQL,
  SEARCH_NOTES_FTS_V2_SQL,
  wrapMessagesFtsMatchQuery,
  wrapNotesFtsMatchQuery,
} from '../src/gateway-search-scopes.ts';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  extractFeedText,
  searchWorkspaceFilesWithRg,
} from '../src/index.ts';
import { explainPlan } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

function addIndexedIssue(
  db: DatabaseSync,
  id: string,
  num: number,
  title: string,
  body: string,
  ts: number,
  opts?: { status?: string; priority?: number; projectId?: string | null; assigneeId?: string | null; createdBy?: string },
): void {
  const r = db
    .prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, participants, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, '{}')`,
    )
    .run(
      id,
      num,
      title,
      body,
      opts?.status ?? 'todo',
      opts?.priority ?? 2,
      opts?.assigneeId ?? null,
      opts?.createdBy ?? 'root',
      ts,
      ts,
    );
  indexIssueInTx(db, { rowid: Number(r.lastInsertRowid), id, title, body });
}

function addIndexedMsg(
  db: DatabaseSync,
  id: string,
  kind: string,
  content: string,
  ts: number,
  opts?: { actorId?: string; role?: string; summary?: string; meta?: Record<string, unknown> },
): void {
  const actorId = opts?.actorId ?? 'agent1';
  const role = opts?.role ?? 'assistant';
  const summary = opts?.summary ?? content.slice(0, 80);
  const meta = opts?.meta ?? { content };
  const r = db
    .prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, NULL, ?, ?, ?, NULL, 20, 0, ?, ?)`,
    )
    .run(id, actorId, role, kind, summary, ts, JSON.stringify(meta));
  indexMessageMetaInTx(db, { rowid: Number(r.lastInsertRowid), id, actorId, role, kind, summary, meta });
}

function addIndexedInbox(
  db: DatabaseSync,
  targetActorId: string,
  senderId: string,
  kind: string,
  refId: string | null,
  payload: Record<string, unknown>,
  ts: number,
  opts?: { seq?: number; urgency?: string },
): number {
  const r =
    opts?.seq != null
      ? db
          .prepare(
            `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(opts.seq, targetActorId, senderId, kind, refId, JSON.stringify(payload), opts.urgency ?? 'now', ts, ts)
      : db
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(targetActorId, senderId, kind, refId, JSON.stringify(payload), opts?.urgency ?? 'normal', ts, ts);
  const seq = Number(r.lastInsertRowid);
  indexInboxInTx(db, { seq, senderId, targetActorId, refId, kind, payload });
  return seq;
}

describe('deterministic ctx search dedup, ranking, worker knowledge scope, and rg filename matching (PR #1)', () => {
  const { makeStoreEnv: makeEnv } = useTempDirs('leaf-i3707-pr1-');

  it('ranks exact entity ID note145 #1 ahead of noisy short chatter mentioning note145 across all scopes and messages scope', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_780_000_000_000;
    try {
      addIndexedMsg(db.raw, 'note145', 'note', 'SQLite 迁移序与 FrozenHead 门禁红线说明：'.repeat(8) + ' 禁止未验证改 Prompt。', now - 20 * 86_400_000);
      for (let i = 1; i <= 25; i += 1) {
        addIndexedMsg(db.raw, `msg-chatter-${i}`, 'say', `note145 note145 check note145 #${i}`, now + i * 1000);
      }
      addIndexedIssue(db.raw, 'I3707', 3707, 'Review note145 gate', 'Discusses note145 policy', now + 50_000, { priority: 1 });
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      const allRes = await queries.searchAsync('note145', 20, 'issues,inbox,memories,deliverables,messages');
      assert.equal(allRes.hits[0]?.id, 'note145', 'note145 must rank #1 across all DB scopes');
      assert.equal(allRes.hits[0]?.message_kind, 'note');

      const msgRes = await queries.searchAsync('note145', 10, 'messages');
      assert.equal(msgRes.hits[0]?.id, 'note145', 'note145 must rank #1 in --scope messages');
      assert.ok(
        (msgRes.hits[0]!.score ?? 0) > (msgRes.hits[1]!.score ?? 0) * 3,
        'exact note145 hit should decisively outscore chatter mentioning note145',
      );
    } finally {
      storeCtx.close();
    }
  });

  it('eliminates inbox:% mirror duplicates in messages_meta and deduplicates deliverables by file_path', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_780_000_000_000;
    try {
      const seq = addIndexedInbox(db.raw, 'agent1', 'user', 'user_message', 'I3707', { text: '冷启动盲审 DedupMirrorToken99 验收结果' }, now);
      addIndexedMsg(db.raw, `inbox:agent1:${seq}`, 'inbox', '冷启动盲审 DedupMirrorToken99 验收结果', now + 1, { role: 'user' });

      const insDeliv = db.raw.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
         VALUES (?, ?, ?, ?, ?, 'md', 'embed', ?, 'agent1', ?, 0, ?)`,
      );
      const sharedPath = '/ws/reports/shared-audit.md';
      const rows = [
        ['issue', 'I3707', 0, sharedPath, 'shared-audit.md', 'body:I3707', now + 10, 'DedupPathToken88 Audit v1'],
        ['inbox', String(seq), 0, sharedPath, 'shared-audit.md', `inbox:${seq}`, now + 20, 'DedupPathToken88 Audit v2'],
        ['hist', 'msg-1', 0, sharedPath, 'shared-audit.md', 'msg-1', now + 30, 'DedupPathToken88 Audit v3'],
        ['issue', 'I3708', 0, sharedPath, 'shared-audit.md', 'body:I3708', now + 40, 'DedupPathToken88 Audit v4'],
        ['issue', 'I3709', 0, '/ws/reports/other-audit.md', 'other-audit.md', 'body:I3709', now + 50, 'DedupPathToken88 Other'],
      ] as const;
      for (const [sk, sid, fn, fp, fname, mid, at, title] of rows) {
        const res = insDeliv.run(sk, sid, fn, fp, fname, mid, at, title);
        indexDeliverableInTx(db.raw, {
          rowid: Number(res.lastInsertRowid),
          sourceKind: sk,
          sourceId: sid,
          fileN: fn,
          filePath: fp,
          fileName: fname,
          fromActor: 'agent1',
          title,
          preExtractedBody: null,
        });
      }
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      const mirrorRes = await queries.searchAsync('DedupMirrorToken99', 20, 'inbox,messages');
      assert.equal(mirrorRes.hits.length, 1);
      assert.equal(mirrorRes.hits[0]?.kind, 'inbox');
      assert.ok(!mirrorRes.hits.some((h) => h.kind === 'message' && h.id.startsWith('inbox:')));

      const delivRes = await queries.searchAsync('DedupPathToken88', 20, 'deliverables');
      assert.equal(delivRes.hits.length, 2);
      const paths = delivRes.hits.map((h) => h.file_path);
      assert.equal(new Set(paths).size, paths.length, 'deliverables hits must have zero duplicate file_path entries');
      assert.deepEqual(paths.sort(), ['/ws/reports/other-audit.md', '/ws/reports/shared-audit.md']);
    } finally {
      storeCtx.close();
    }
  });

  it('applies ranking adjustments (cancelled downweight, chatter downweight, user sender boost, recency decay) and matches CJK/camelCase queries end-to-end', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_780_000_000_000;
    const DAY = 86_400_000;
    try {
      addIndexedIssue(db.raw, 'I10', 10, 'RankTokenAlpha 方案', 'RankTokenAlpha 旧方案已废弃', now, { status: 'cancelled' });
      addIndexedIssue(db.raw, 'I11', 11, 'RankTokenAlpha 方案', 'RankTokenAlpha 现行方案', now - 10 * DAY);
      addIndexedIssue(db.raw, 'I20', 20, 'RecencyTokenBeta 决策', 'RecencyTokenBeta 旧版决策', now - 120 * DAY);
      addIndexedIssue(db.raw, 'I21', 21, 'RecencyTokenBeta 决策', 'RecencyTokenBeta 最新决策', now);
      addIndexedIssue(db.raw, 'I30', 30, '热复用为什么会变蠢分析', '实测发现热复用容易导致思维压缩变蠢，建议冷启动盲审。', now);
      addIndexedIssue(db.raw, 'I31', 31, '双时态覆写设计', '通过双时态区间避免静态布尔覆写泄漏。', now);
      addIndexedIssue(db.raw, 'I32', 32, '搜索索引写入器重构', '优化 packages/kernel/src/store/search-index-writer.ts 的批量写入路径。', now);

      addIndexedMsg(db.raw, 'note200', 'note', 'SQLite schema 迁移必须保持幂等顺序执行。', now, { summary: 'SQLite 迁移注意事项' });
      addIndexedMsg(db.raw, 'msg-chat-1', 'say', 'RankTokenAlpha 顺嘴提一句', now + 1000);
      addIndexedInbox(db.raw, 'agent1', 'worker-1', 'message', null, { text: 'OwnerBoostGamma 同步进度' }, now + 5000);
      addIndexedInbox(db.raw, 'agent1', 'user', 'message', null, { text: 'OwnerBoostGamma 同步进度' }, now);
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      const alphaRes = await queries.searchAsync('RankTokenAlpha', 10, 'issues,messages');
      assert.equal(alphaRes.hits[0]?.id, 'I11');
      assert.ok(alphaRes.hits.findIndex((h) => h.id === 'I11') < alphaRes.hits.findIndex((h) => h.id === 'I10'));
      assert.ok(alphaRes.hits.findIndex((h) => h.id === 'I11') < alphaRes.hits.findIndex((h) => h.id === 'msg-chat-1'));

      assert.deepEqual((await queries.searchAsync('RecencyTokenBeta', 10, 'issues')).hits.map((h) => h.id), ['I21', 'I20']);
      assert.equal((await queries.searchAsync('OwnerBoostGamma', 10, 'inbox')).hits[0]?.sender_id, 'user');

      assert.equal((await queries.searchAsync('为什么热复用会变蠢', 10, 'issues')).hits[0]?.id, 'I30');
      assert.equal((await queries.searchAsync('冷启动盲审', 10, 'issues')).hits[0]?.id, 'I30');
      assert.equal((await queries.searchAsync('双时态覆写', 10, 'issues')).hits[0]?.id, 'I31');
      assert.equal((await queries.searchAsync('SQLite迁移序', 10, 'messages')).hits[0]?.id, 'note200');
      assert.equal((await queries.searchAsync('searchIndexWriter', 10, 'issues')).hits[0]?.id, 'I32');
    } finally {
      storeCtx.close();
    }
  });

  it('grants cold-start Workers full workspace knowledge search (issues, deliverables canonical body, notes) while preserving private inbox/messages isolation and fail-closed unknown actorId', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_780_000_000_000;
    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, issue_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Root', null, null, null, now);
      insActor.run('proj1', 'worker', 'Project One', 'agent1', 'proj1', null, now);
      insActor.run('proj2', 'worker', 'Project Two', 'agent1', 'proj2', null, now);
      insActor.run('del-sim-cold', 'worker', 'Cold Worker', 'agent1', null, 'I3707', now);

      addIndexedIssue(db.raw, 'I3707', 3707, 'Search Infra PR1', 'Recommended context catalog', now, { assigneeId: 'agent1', createdBy: 'agent1' });
      addIndexedIssue(db.raw, 'I101', 101, 'Proj1 Issue', 'Proj1 body', now, { projectId: 'proj1', assigneeId: 'proj1', createdBy: 'proj1' });
      addIndexedIssue(db.raw, 'I201', 201, 'Proj2 Issue', 'Proj2 body', now, { projectId: 'proj2', assigneeId: 'proj2', createdBy: 'proj2' });

      addIndexedMsg(db.raw, 'note145', 'note', 'FrozenHead 门禁红线说明：禁止未验证改 Prompt。', now - 10_000);
      addIndexedMsg(db.raw, 'note50', 'note', 'Proj2 architecture note body', now, { actorId: 'proj2' });
      addIndexedMsg(db.raw, 'note189', 'compact', 'Agent1 private compact handoff SecretCompact88', now);
      addIndexedMsg(db.raw, 'msg-proj2-say', 'say', 'Proj2 private chatter SecretChatter99 mentioning note145', now + 1000, { actorId: 'proj2' });

      const seqProj2 = addIndexedInbox(db.raw, 'proj2', 'agent1', 'message', 'I201', { text: 'Proj2 private inbox SecretInbox77' }, now);

      const sharedReportPath = '/ws/shared/canonical-body-report.md';
      const insDeliv = db.raw.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
         VALUES (?, ?, 0, ?, 'canonical-body-report.md', 'md', 'embed', ?, ?, ?, 0, ?)`,
      );
      const bodyPayload = { normBody: 'shared file body CanonicalBodyToken777 content', excerpt: 'shared file body CanonicalBodyToken777 content', mtimeMs: now, hash: 'h1' };
      const rCanon = insDeliv.run('issue', 'I201', sharedReportPath, 'body:I201', 'proj2', now, 'Shared Canonical Report');
      indexDeliverableInTx(db.raw, { rowid: Number(rCanon.lastInsertRowid), sourceKind: 'issue', sourceId: 'I201', fileN: 0, filePath: sharedReportPath, fileName: 'canonical-body-report.md', fromActor: 'proj2', title: 'Shared Canonical Report', preExtractedBody: bodyPayload });
      const rDup = insDeliv.run('issue', 'I101', sharedReportPath, 'body:I101', 'proj1', now + 1, 'Proj1 Duplicate Report');
      indexDeliverableInTx(db.raw, { rowid: Number(rDup.lastInsertRowid), sourceKind: 'issue', sourceId: 'I101', fileN: 0, filePath: sharedReportPath, fileName: 'canonical-body-report.md', fromActor: 'proj1', title: 'Proj1 Duplicate Report', preExtractedBody: bodyPayload });

      const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(storeCtx);
        const allDbScopes = 'issues,inbox,memories,deliverables,messages';

        const workerI3707 = await queries.searchAsync('I3707', 10, allDbScopes, { actorId: 'del-sim-cold' });
        assert.equal(workerI3707.hits[0]?.id, 'I3707');

        const workerNote145 = await queries.searchAsync('note145', 10, allDbScopes, { actorId: 'del-sim-cold' });
        assert.equal(workerNote145.hits[0]?.id, 'note145');
        assert.equal(workerNote145.hits[0]?.message_kind, 'note');
        assert.equal((await queries.searchAsync('note145', 10, 'messages', { actorId: 'del-sim-cold' })).hits[0]?.id, 'note145');
        assert.equal((await queries.searchAsync('I201', 10, 'issues', { actorId: 'del-sim-cold' })).hits[0]?.id, 'I201');
        assert.equal((await queries.searchAsync('note50', 10, 'messages', { actorId: 'del-sim-cold' })).hits[0]?.id, 'note50');

        const workerBodyHits = await queries.searchAsync('CanonicalBodyToken777', 10, 'deliverables', { actorId: 'del-sim-cold' });
        assert.equal(workerBodyHits.hits.length, 1);
        assert.equal(workerBodyHits.hits[0]?.file_path, sharedReportPath);
        assert.ok(workerBodyHits.hits[0]?.snippet.includes('CanonicalBodyToken777'));

        assert.equal((await queries.searchAsync(`inbox:${seqProj2}`, 10, 'inbox', { actorId: 'del-sim-cold' })).hits[0]?.id, `inbox:${seqProj2}`);
        assert.equal((await queries.searchAsync('SecretInbox77', 10, 'inbox', { actorId: 'del-sim-cold' })).hits[0]?.id, `inbox:${seqProj2}`);
        assert.equal((await queries.searchAsync('SecretChatter99', 10, 'messages', { actorId: 'del-sim-cold' })).hits[0]?.id, 'msg-proj2-say');
        assert.equal((await queries.searchAsync('note189', 10, 'messages', { actorId: 'del-sim-cold' })).hits[0]?.id, 'note189');
        assert.equal((await queries.searchAsync('SecretCompact88', 10, 'messages', { actorId: 'del-sim-cold' })).hits[0]?.id, 'note189');
        assert.equal((await queries.searchAsync(`inbox:${seqProj2}`, 10, 'inbox', { actorId: 'proj1' })).hits[0]?.id, `inbox:${seqProj2}`);

        assert.equal((await queries.searchAsync('I3707 nonexistent_phrase', 10, allDbScopes, { actorId: 'del-sim-cold', fixed: true })).hits.length, 0);
        assert.equal((await queries.searchAsync('I3707', 10, 'issues', { actorId: 'del-sim-cold', fixed: true })).hits[0]?.id, 'I3707');

        for (const badActor of ['', '   ', 'ghost-actor']) {
          assert.equal((await queries.searchAsync('I3707', 10, allDbScopes, { actorId: badActor })).hits.length, 0);
          assert.equal((await queries.searchAsync('note145', 10, allDbScopes, { actorId: badActor })).hits.length, 0);
          assert.equal((await queries.searchAsync('CanonicalBodyToken777', 10, allDbScopes, { actorId: badActor })).hits.length, 0);
          assert.equal((await queries.searchAsync('SecretInbox77', 10, 'inbox', { actorId: badActor })).hits.length, 0);
          assert.equal((await queries.searchAsync('SecretCompact88', 10, 'messages', { actorId: badActor })).hits.length, 0);
        }
      } finally {
        storeCtx.close();
      }
    } finally {
      db.close();
    }
  });

  it('matches gateway-search-ro.ts by filename via rg --files alongside content search while blocking sensitive paths', async () => {
    const { dir, dbPath, tracesDir } = makeEnv('leaf-i3707-rg-fn-');
    const ws = path.join(dir, 'ws');
    const storeSrc = path.join(ws, 'packages', 'store', 'src');
    fs.mkdirSync(storeSrc, { recursive: true });

    fs.writeFileSync(path.join(storeSrc, 'gateway-search-ro.ts'), 'export class SearchReadOnlyQueries {}\n', 'utf8');
    fs.writeFileSync(path.join(storeSrc, 'index.ts'), "export * from './gateway-search-ro.ts';\n", 'utf8');
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=1\n', 'utf8');

    const rgRes = await searchWorkspaceFilesWithRg('gateway-search-ro.ts', { roots: [ws] });
    assert.equal(rgRes.rgMissing, false);
    assert.ok(rgRes.hits.length >= 2);
    assert.equal(rgRes.hits[0]?.fileName, 'gateway-search-ro.ts');
    assert.ok(rgRes.hits.some((h) => h.fileName === 'index.ts'));

    assert.equal((await searchWorkspaceFilesWithRg('store/src/gateway-search-ro.ts', { roots: [ws] })).hits[0]?.fileName, 'gateway-search-ro.ts');
    assert.equal((await searchWorkspaceFilesWithRg('.env', { roots: [ws] })).hits.length, 0);

    const singleDir = path.join(dir, 'single-ws');
    fs.mkdirSync(singleDir, { recursive: true });
    fs.writeFileSync(path.join(singleDir, 'self-match.ts'), '// self-match.ts content\n', 'utf8');
    const exactOne = await searchWorkspaceFilesWithRg('self-match.ts', { roots: [singleDir], maxFiles: 1 });
    assert.equal(exactOne.hits.length, 1);
    assert.equal(exactOne.hits[0]?.fileName, 'self-match.ts');
    assert.equal(exactOne.truncated, false);

    fs.writeFileSync(path.join(singleDir, 'other.ts'), '// references self-match.ts\n', 'utf8');
    const twoAtCap = await searchWorkspaceFilesWithRg('self-match.ts', { roots: [singleDir], maxFiles: 1 });
    assert.equal(twoAtCap.hits.length, 1);
    assert.equal(twoAtCap.truncated, true);

    openKernelDb(dbPath).close();
    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx, { defaultRoots: [ws] });
      assert.equal((await queries.searchAsync('gateway-search-ro.ts', 10, 'docs')).hits[0]?.file_name, 'gateway-search-ro.ts');
    } finally {
      storeCtx.close();
    }
  });
});

describe('FTS5 kind pushdown + subquery LIMIT, 1-hop hub governance, long-query tail segmentation & OR >=2 overlap floor', () => {
  const { makeStoreEnv } = useTempDirs('leaf-i4176-store-');

  it('P0-1: pushes kind filter into messages_meta_fts_v2 MATCH and applies subquery LIMIT before JOIN messages_meta', async () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4176-sql-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    try {
      db.inTransaction(() => {
        for (let i = 1; i <= 200; i += 1) {
          addIndexedMsg(db.raw, `msg-say-${i}`, 'say', `Chatter message ${i} mentioning QuantumShard QuantumShard QuantumShard`, now - i * 1000);
        }
        for (let i = 1; i <= 30; i += 1) {
          addIndexedMsg(db.raw, `inbox:${i}`, 'say', `Inbox mirror ${i} mentioning QuantumShard`, now + i * 1000);
        }
        addIndexedMsg(db.raw, 'note-q1', 'note', 'QuantumShard architecture decision note', now - 500_000);
        addIndexedMsg(db.raw, 'compact-q2', 'compact', 'QuantumShard compact handoff checkpoint', now - 400_000);
        addIndexedMsg(db.raw, 'note-pin-q3', 'note', 'QuantumShard pinned memory policy', now - 300_000, {
          meta: { pinned: true, systemPin: true, scope: 'global', topic: 'QuantumShard pin', content: 'QuantumShard pinned memory policy' },
        });
      });

      const notesPlan = explainPlan(db.raw, SEARCH_NOTES_FTS_V2_SQL, [wrapNotesFtsMatchQuery('"quantumshard"'), 20]);
      assert.ok(notesPlan.some((d) => d.includes('CO-ROUTINE f')), notesPlan.join('\n'));
      assert.ok(notesPlan.some((d) => d.includes('messages_meta_fts_v2 VIRTUAL TABLE')), notesPlan.join('\n'));
      assert.ok(notesPlan.some((d) => d.includes('SEARCH m USING INTEGER PRIMARY KEY (rowid=?)')), notesPlan.join('\n'));
      assert.equal(notesPlan.some((d) => /\bSCAN m\b/.test(d)), false, notesPlan.join('\n'));

      const msgsPlan = explainPlan(db.raw, SEARCH_MESSAGES_FTS_V2_SQL, [wrapMessagesFtsMatchQuery('"quantumshard"'), 20]);
      assert.ok(msgsPlan.some((d) => d.includes('CO-ROUTINE f')), msgsPlan.join('\n'));
      assert.ok(msgsPlan.some((d) => d.includes('SEARCH m USING INTEGER PRIMARY KEY (rowid=?)')), msgsPlan.join('\n'));
      assert.equal(msgsPlan.some((d) => /\bSCAN m\b/.test(d)), false, msgsPlan.join('\n'));
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const hitIds = (await queries.searchAsync('QuantumShard', 20, 'messages')).hits.map((h) => h.id);
      assert.ok(hitIds.includes('note-q1'));
      assert.ok(hitIds.includes('compact-q2'));
      assert.ok(hitIds.includes('note-pin-q3'));
      assert.ok(hitIds.every((id) => !id.startsWith('inbox:')));
      assert.ok(hitIds.some((id) => id.startsWith('msg-say-')));

      assert.deepEqual((await queries.searchAsync('QuantumShard', 10, 'memories')).hits.map((h) => h.id), ['note-pin-q3']);
    } finally {
      roCtx.close();
    }
  });

  it('P0-2: prevents 1-hop search_edges hub nodes from double-scoring with Pass-3 OR or crowding out exact target issues', async () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4176-hub-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    const DAY = 86_400_000;
    try {
      const insEdge = db.raw.prepare(
        `INSERT OR IGNORE INTO search_edges (src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      );
      db.inTransaction(() => {
        addIndexedIssue(db.raw, 'I4599', 4599, 'RetentionGc 主聊删除策略', '实现 RetentionGc 主聊删除与归档回收。', now - 20 * DAY, { status: 'done' });
        addIndexedInbox(db.raw, 'agent1', 'user', 'issue_say', 'I4599', { text: '确认 RetentionGc 主聊删除流程已经上线。' }, now - 5 * DAY, { seq: 10 });
        addIndexedIssue(db.raw, 'I4600', 4600, '冷备归档磁盘配额校验', '配合配额阈值巡检，不直接含查询关键词。', now - DAY);
        insEdge.run('issue', 'I4599', 'issue', 'I4600', 'mentions_issue', 1.0, now - 10 * DAY, now);

        addIndexedMsg(db.raw, 'note387', 'note', '季度全局汇总笔记：记录各模块日常删除、重构与发布清单。', now - DAY);
        insEdge.run('note', 'note387', 'issue', 'I4599', 'mentions_issue', 1.0, now - DAY, now);
        for (let k = 1; k <= 30; k += 1) {
          insEdge.run('note', 'note387', 'issue', `I80${k}`, 'mentions_issue', 1.0, now - DAY, now);
        }

        addIndexedMsg(db.raw, 'note287', 'note', '周报汇总：本周清理了若干临时删除任务。', now - DAY);
        insEdge.run('note', 'note287', 'issue', 'I4599', 'mentions_issue', 1.0, now - DAY, now);
        for (let k = 1; k <= 9; k += 1) {
          insEdge.run('note', 'note287', 'issue', `I90${k}`, 'mentions_issue', 1.0, now - DAY, now);
        }
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      for (const res of [
        await queries.searchAsync('RetentionGc 主聊删除', 10, 'issues,messages,inbox'),
        await queries.searchAsync('RetentionGc 主聊删除', 10, 'issues,messages,inbox'),
      ]) {
        const ids = res.hits.map((h) => h.id);
        const idxTarget = ids.indexOf('I4599');
        const idxPeer = ids.indexOf('I4600');
        const idxHub = ids.indexOf('note387');
        const idxMod = ids.indexOf('note287');

        assert.ok(idxTarget >= 0 && idxTarget <= 2, `I4599 must be in Top-3, got ${JSON.stringify(ids)}`);
        assert.ok(idxPeer >= 0, `low-degree 1-hop neighbor I4600 should be recalled, got ${JSON.stringify(ids)}`);
        const topStrongScore = res.hits[0]!.score ?? 0;
        const targetScore = res.hits[idxTarget]!.score ?? 0;
        assert.ok((res.hits[idxPeer]!.score ?? 0) <= topStrongScore * 0.65 + 1e-6);

        if (idxHub >= 0) {
          assert.ok(idxTarget < idxHub);
          assert.ok((res.hits[idxHub]!.score ?? 0) < targetScore);
        }
        if (idxMod >= 0) {
          assert.ok(idxTarget < idxMod);
          assert.ok((res.hits[idxMod]!.score ?? 0) <= topStrongScore * 0.65 + 1e-6);
        }
      }
    } finally {
      roCtx.close();
    }
  });

  it('P1-1: performs tail-first segmented retrieval on >128-token multi-paragraph queries without truncating the tail question', async () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4176-tail-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    try {
      db.inTransaction(() => {
        addIndexedIssue(db.raw, 'I5001', 5001, '主聊消息归档与冷备裁剪策略', '详细记录主聊消息归档批次与冷备裁剪保留窗口设计方案。', now - 10_000);
        addIndexedIssue(db.raw, 'I5002', 5002, '控制台左侧边栏折叠动画微调', '调整深色主题对比度、卡片阴影间距与滚动条圆角细节。', now);
        addIndexedIssue(db.raw, 'I5003', 5003, '显式引用的前置工单', '普通前置工单正文。', now - 20_000);
      });
    } finally {
      db.close();
    }

    const fillerPara1 =
      '今天上午把控制台左侧边栏的折叠动画、卡片阴影间距、深色主题对比度、字体行高以及滚动条圆角全部微调了一遍，整体视觉层次清晰了不少，构建产物大小也基本稳定没有明显膨胀。';
    const fillerPara2 =
      '中午顺便检查了本地测试脚本的并发参数、临时目录清理钩子、日志轮转策略和端口占用提示信息，目前本地全量回归跑下来耗时比上周缩短了一些，体验还算顺畅。';
    const tailQuestion = '顺便问下之前主聊消息归档和冷备裁剪策略是怎么设计的？';
    const longQuery = `${fillerPara1}\n\n${fillerPara2}\n\n${tailQuestion}`;

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      for (const res of [await queries.searchAsync(longQuery, 10, 'issues')]) {
        assert.equal(res.hits[0]?.id, 'I5001');
        assert.ok(res.hits[0]!.snippet.includes('主聊消息归档') || res.hits[0]!.snippet.includes('冷备裁剪'));
      }

      const withHeadIds = (await queries.searchAsync(`先同步一下 I5003 的进度：${longQuery}`, 10, 'issues')).hits.map((h) => h.id);
      assert.ok(withHeadIds.includes('I5001'));
      assert.ok(withHeadIds.includes('I5003'));
      assert.equal((await queries.searchAsync(longQuery, 10, 'issues', { fixed: true })).hits.length, 0);
    } finally {
      roCtx.close();
    }
  });

  it('P1-2: enforces >=2 content-term overlap floor on OR-only results to suppress single-word negative-sample noise', async () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i4176-or-floor-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    try {
      db.inTransaction(() => {
        addIndexedIssue(db.raw, 'I6001', 6001, '升级容器 Python 运行时版本', '将基础镜像中的 Python 3.11 升级到 Python 3.12。', now);
        addIndexedIssue(db.raw, 'I6002', 6002, 'SQLite WAL 写盘优化', '分析数据库高频写入导致硬盘写放大与 SSD 磨损。', now);
        addIndexedIssue(db.raw, 'I6003', 6003, '电池损耗观察', '记录本周设备损耗说明。', now + 1000);
      });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      for (const negRes of [
        await queries.searchAsync('用 Python 写一个快速排序并解释时间复杂度', 10, 'issues'),
        await queries.searchAsync('用 Python 写一个快速排序并解释时间复杂度', 10, 'issues'),
      ]) {
        assert.deepEqual(negRes.hits.map((h) => h.id), []);
      }

      for (const posRes of [
        await queries.searchAsync('如何降低数据库频繁写入硬盘损耗', 10, 'issues'),
        await queries.searchAsync('如何降低数据库频繁写入硬盘损耗', 10, 'issues'),
      ]) {
        assert.deepEqual(posRes.hits.map((h) => h.id), ['I6002']);
      }
    } finally {
      roCtx.close();
    }
  });
});

describe('close-summary SHA search, delegate goal snippets, compact/inbox graph edges, and recency/status ranking', () => {
  const { makeStoreEnv: makeEnv } = useTempDirs('leaf-i4353-store-');

  it('#1: finds closed issues via commit SHA and file path in issue_close_events.summary (inbox_seq IS NULL) with matching snippet and -F support', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i4353-sha-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    const DAY = 86_400_000;
    try {
      const rIssue = db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I4278', 4278, 'Delegate RPC runner cleanup', 'Keep worker rpc clean and predictable.', 'done', 2, ?, ?, '{}')`,
        )
        .run(now - 90 * DAY, now - 90 * DAY);
      db.raw
        .prepare(
          `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, inbox_seq, created_at)
           VALUES ('I4278', 'done', ?, 'agent1', NULL, ?)`,
        )
        .run('已合入 main（7a25c9cf4）：在 packages/execd/src/delegate/rpc-runner.ts 补齐超时退出清理。', now - 90 * DAY);
      indexIssueInTx(db.raw, { rowid: Number(rIssue.lastInsertRowid), id: 'I4278', title: 'Delegate RPC runner cleanup', body: 'Keep worker rpc clean and predictable.' });

      addIndexedIssue(db.raw, 'I4390', 4390, 'Active unrelated task', 'Unrelated body text.', now, { status: 'doing', priority: 1 });
      addIndexedMsg(db.raw, 'note777', 'compact', 'Verified fix 7a25c9cf4 during handoff.', now - 10 * DAY, { role: 'system', summary: 'Handoff referencing 7a25c9cf4' });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const shaRes = await queries.searchAsync('7a25c9cf4', 10, 'issues,messages');
      assert.equal(shaRes.hits[0]?.id, 'I4278');
      assert.ok(shaRes.hits[0]?.snippet.includes('7a25c9cf4'));

      assert.deepEqual((await queries.searchAsync('7a25c9cf4', 10, 'issues', { fixed: true })).hits.map((h) => h.id), ['I4278']);
      const shortSha = await queries.searchAsync('7a25c9c', 10, 'issues', { fixed: true });
      assert.deepEqual(shortSha.hits.map((h) => h.id), ['I4278']);
      assert.equal(shortSha.truncated, false);

      const fileRes = await queries.searchAsync('packages/execd/src/delegate/rpc-runner.ts', 10, 'issues');
      assert.equal(fileRes.hits[0]?.id, 'I4278');
      assert.ok(fileRes.hits[0]?.snippet.includes('rpc-runner.ts'));
    } finally {
      roCtx.close();
    }
  });

  it('#2: extractFeedText includes payload.goal and delegate search hits render real goal titles & snippets instead of empty stubs', async () => {
    assert.equal(extractFeedText({ goal: 'Fix compact handoff edge cases' }), 'Fix compact handoff edge cases');
    assert.equal(extractFeedText({ text: '  ', body: '', goal: 'Goal fallback text' }), 'Goal fallback text');
    assert.equal(extractFeedText({ text: 'Primary text', goal: 'Secondary goal' }), 'Primary text');

    const { dbPath, tracesDir } = makeEnv('leaf-i4353-delegate-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    try {
      addIndexedInbox(db.raw, 'worker-1', 'agent1', 'delegate', 'I4300', { goal: 'Investigate DelegateGoalToken99 in skills/compact/SKILL.md and add regression tests.' }, now);
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const res = await queries.searchAsync('DelegateGoalToken99', 10, 'inbox');
      assert.equal(res.hits.length, 1);
      assert.notEqual(res.hits[0]?.title, 'delegate I4300');
      assert.ok(res.hits[0]?.title.includes('DelegateGoalToken99'));
      assert.ok(res.hits[0]?.snippet.includes('DelegateGoalToken99'));

      const fixedRes = await queries.searchAsync('DelegateGoalToken99', 10, 'inbox', { fixed: true });
      assert.equal(fixedRes.hits.length, 1);
      assert.ok(fixedRes.hits[0]?.snippet.includes('DelegateGoalToken99'));
    } finally {
      roCtx.close();
    }
  });

  it('#3: weights compact handoffs above chatter and bridges Owner issue_say/user_message & compact handoffs via search_edges', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i4353-edges-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    try {
      addIndexedMsg(db.raw, 'note801', 'compact', 'CompactWeightToken77 handoff summary referencing skills/compact/SKILL.md', now, { summary: 'CompactWeightToken77 handoff summary' });
      addIndexedMsg(db.raw, 'msg-say-802', 'say', 'CompactWeightToken77 casual chatter', now + 1000);
      addIndexedInbox(db.raw, 'agent1', 'user', 'issue_say', 'I4353', { text: 'Owner决定：skills/compact/SKILL.md 必须保留 76641baf5 的交接锚点。' }, now);
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const weightRes = await queries.searchAsync('CompactWeightToken77', 10, 'messages');
      assert.equal(weightRes.hits[0]?.id, 'note801');
      assert.equal(weightRes.hits[0]?.message_kind, 'compact');
      assert.ok((weightRes.hits[0]!.score ?? 0) > (weightRes.hits[1]!.score ?? 0) * 1.5);

      const fileRes = await queries.searchAsync('skills/compact/SKILL.md', 10, 'messages,inbox');
      assert.ok(fileRes.hits.some((h) => h.id === 'note801'));
      assert.ok(fileRes.hits.some((h) => h.kind === 'inbox' && h.sender_id === 'user'));
    } finally {
      roCtx.close();
    }
  });

  it('ranks active todo/doing issues and recent done decisions above 2-month-old done tickets and stale test notes without suppressing exact ID lookups', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i4354-ranking-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    const DAY = 86_400_000;
    try {
      addIndexedIssue(db.raw, 'I513', 513, 'CompactMode99 blog post draft CompactMode99', 'CompactMode99 CompactMode99 CompactMode99 historical blog summary from two months ago.', now - 60 * DAY, { status: 'done' });
      addIndexedIssue(db.raw, 'I133', 133, 'CompactMode99 old audit CompactMode99', 'CompactMode99 CompactMode99 archived audit ticket from two months ago.', now - 65 * DAY, { status: 'done' });
      addIndexedMsg(db.raw, 'note1', 'note', 'NOTE_MARKER_T1: CompactMode99 pre-compact diagnostic summary.', now - 60 * DAY, { summary: 'NOTE_MARKER_T1: CompactMode99 diagnostic summary' });
      addIndexedIssue(db.raw, 'I4347', 4347, 'CompactMode99 live field review', 'Current active investigation of CompactMode99 behavior in production.', now, { status: 'doing' });
      addIndexedIssue(db.raw, 'I4348', 4348, 'CompactMode99 policy contract review', 'Pending review of CompactMode99 contract.', now - DAY, { status: 'doing' });
      addIndexedIssue(db.raw, 'I4349', 4349, 'CompactMode99 backlog follow-up', 'Planned follow-up work on CompactMode99.', now - 2 * DAY, { status: 'todo' });
      addIndexedIssue(db.raw, 'I4300', 4300, 'CompactMode99 bleeding fix merged', 'Recently merged fix for CompactMode99.', now - DAY, { status: 'done' });
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const ids = (await queries.searchAsync('CompactMode99', 10, 'issues,messages')).hits.map((h) => h.id);
      const idxDoing = ids.indexOf('I4347');
      const idxReview = ids.indexOf('I4348');
      const idxTodo = ids.indexOf('I4349');
      const idxRecentDone = ids.indexOf('I4300');
      const idxOldDone1 = ids.indexOf('I513');
      const idxOldDone2 = ids.indexOf('I133');
      const idxOldNote = ids.indexOf('note1');

      assert.ok(idxDoing >= 0 && idxReview >= 0 && idxTodo >= 0 && idxRecentDone >= 0);
      assert.ok(idxOldDone1 >= 0 && idxOldDone2 >= 0 && idxOldNote >= 0);
      assert.ok(idxDoing < idxOldDone1 && idxDoing < idxOldDone2 && idxDoing < idxOldNote);
      assert.ok(idxReview < idxOldDone1 && idxReview < idxOldDone2 && idxReview < idxOldNote);
      assert.ok(idxTodo < idxOldDone1 && idxTodo < idxOldDone2 && idxTodo < idxOldNote);
      assert.ok(idxRecentDone < idxOldDone1 && idxRecentDone < idxOldDone2);

      assert.equal((await queries.searchAsync('I513', 10, 'issues,messages')).hits[0]?.id, 'I513');
    } finally {
      roCtx.close();
    }
  });
});
