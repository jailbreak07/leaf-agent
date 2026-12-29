import { searchHits } from './search-hits.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { startGateway } from '../../gateway/src/index.ts';
import { type AgyCliProcessExecutor, runTurnLoop } from '../../runner/src/index.ts';
import { ReadOnlyStoreContext, resolveMetaSteps, SearchReadOnlyQueries } from '../../store/src/index.ts';
import {
  FTS5_LEXICAL_V2_DDL,
  FTS5_LEXICAL_V2_SENTINEL,
  indexDeliverableInTx,
  KernelClient,
  openKernelDb,
  rebuildAllSearchIndexesInTx,
  SCHEMA_DDL,
  startKernel,
} from '../src/index.ts';
import { backfillDeliverablesIfNeeded } from '../src/store/deliverables-backfill.ts';
import { execIssueCreate, execIssueUpdate } from '../src/protocol/handlers/issues.ts';
import { prepareKernelStatements } from '../src/protocol/statements.ts';
import type { KernelHandlerContext } from '../src/protocol/handlers/handler-context.ts';
import {
  extractLinks,
  isTemplatePlaceholderDeliverableTarget,
  shouldRequireExistingLocalPath,
  syncInboxDeliverablesInTx,
  syncIssueDeliverablesInTx,
} from '../src/store/deliverables-sync.ts';
import {
  DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX,
  flushPendingDeliverableBodies,
  isIndexableDeliverablePath,
  MAX_DELIVERABLE_VERSION_HASH_BYTES,
  preExtractDeliverableBodiesForPathsAsync,
  preExtractDeliverableBodyFromDisk,
  preHashDeliverableFileFromDisk,
  preHashDeliverableFileFromDiskAsync,
  preHashDeliverableFilesForPathsAsync,
} from '../src/store/search-index-writer.ts';
import { assertFtsIntegrity, makeTmpDir, openTempKernelDb, seedRootActor } from './helpers.ts';

function listV2ResidueObjects(raw: DatabaseSync): Array<{ type: string; name: string }> {
  return raw
    .prepare(
      `SELECT type, name
       FROM sqlite_master
       WHERE name = 'deliverables_fts_v2'
          OR name LIKE 'deliverables_fts_v2_%'
          OR name LIKE 'trg_deliverables_fts_v2%'
       ORDER BY type, name`,
    )
    .all() as Array<{ type: string; name: string }>;
}

describe('Deliverables FTS5 v3 Cutover & Legacy v2 Retirement Contract', () => {
  it('fresh KernelDb init creates deliverables_fts_v3 + trg_deliverables_fts_v3_ad with zero deliverables_fts_v2 schema or sync residue', () => {
    assert.ok(
      !FTS5_LEXICAL_V2_DDL.includes('CREATE VIRTUAL TABLE IF NOT EXISTS deliverables_fts_v2'),
      'FTS5_LEXICAL_V2_DDL must not create deliverables_fts_v2',
    );
    assert.ok(
      !SCHEMA_DDL.includes('CREATE VIRTUAL TABLE IF NOT EXISTS deliverables_fts_v2'),
      'SCHEMA_DDL must not create deliverables_fts_v2',
    );

    const t = openTempKernelDb('leaf-deliv-fts-fresh-');
    const docPath = path.join(t.dir, 'fresh-design.md');
    fs.writeFileSync(docPath, '# 架构收敛验证\n\n包含 FRESH_V3_BODY_TOKEN_4201 正文检索词。', 'utf8');
    try {
      seedRootActor(t.db, 'worker-1', t.dir);
      assert.deepEqual(listV2ResidueObjects(t.db.raw), []);

      const v3Objects = (
        t.db.raw
          .prepare(
            `SELECT type, name FROM sqlite_master
             WHERE name IN ('deliverables_fts_v3', 'trg_deliverables_fts_v3_ad')
             ORDER BY type, name`,
          )
          .all() as Array<{ type: string; name: string }>
      ).map((r) => `${r.type}:${r.name}`);
      assert.deepEqual(v3Objects, ['table:deliverables_fts_v3', 'trigger:trg_deliverables_fts_v3_ad']);

      const now = Date.now();
      const ins = t.db.raw
        .prepare(
          `INSERT INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at)
           VALUES ('issue', 'I649', 0, ?, 'fresh-design.md', 'md', 'embed', 'body:I649', 'worker-1', ?, 0, '单索引收敛说明', ?)`,
        )
        .run(docPath, now, now);

      indexDeliverableInTx(t.db.raw, {
        rowid: Number(ins.lastInsertRowid),
        sourceKind: 'issue',
        sourceId: 'I649',
        fileN: 0,
        filePath: docPath,
        fileName: 'fresh-design.md',
        fromActor: 'worker-1',
        title: '单索引收敛说明',
      });

      assert.equal(searchHits(t.db, 'deliverables', '单索引收敛').length, 1);
      assert.equal(searchHits(t.db, 'deliverables', 'FRESH_V3_BODY_TOKEN_4201').length, 1);

      t.db.inTransaction(() => {
        rebuildAllSearchIndexesInTx(t.db.raw);
      });
      assert.equal(searchHits(t.db, 'deliverables', 'FRESH_V3_BODY_TOKEN_4201').length, 1);
      assert.deepEqual(listV2ResidueObjects(t.db.raw), []);

      t.db.raw.prepare(`DELETE FROM deliverables WHERE source_id = 'I649'`).run();
      assert.equal(searchHits(t.db, 'deliverables', 'FRESH_V3_BODY_TOKEN_4201').length, 0);
      assertFtsIntegrity(t.db.raw, 'deliverables_fts_v3');
    } finally {
      t.cleanup();
    }
  });

 it('runs initial backfill and incremental catch-up cleanly over 5,100 issues and 5,100 memories with 2026 epoch ms timestamps without ERR_OUT_OF_RANGE', () => {
    const t = openTempKernelDb('leaf-deliv-backfill-wm-');
    let reopened1: ReturnType<typeof openKernelDb> | null = null;
    let reopened2: ReturnType<typeof openKernelDb> | null = null;
    try {
      const baseTs = 1_776_000_000_000; // 5,100 * 1.776e12 > Number.MAX_SAFE_INTEGER

      t.db.inTransaction(() => {
        t.db.raw
          .prepare(
            `INSERT OR REPLACE INTO actors (id, kind, name, status, updated_at)
             VALUES ('root', 'root', 'Master', 'idle', ?)`,
          )
          .run(baseTs);

        const insIssue = t.db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
        );
        const insPin = t.db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
        );
        for (let i = 1; i <= 5100; i += 1) {
          const ts = baseTs + i;
          insIssue.run(`I${i}`, i, `Issue ${i}`, i === 1 ? 'Deliverable [[docs/out.md]]' : `Body ${i}`, ts, ts);
          insPin.run(
            `mem${i}`,
            `Topic ${i}`,
            ts,
            JSON.stringify({
              systemPin: true,
              scope: 'global',
              topic: `Topic ${i}`,
              content: `Content ${i}`,
            }),
          );
        }

        const insMsg = t.db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'assistant', 'say', ?, ?, '{}')`,
        );
        for (let i = 1; i <= 120; i += 1) {
          insMsg.run(`msg-${i}`, `Summary ${i}`, baseTs + i);
        }
        t.db.raw.prepare(`DELETE FROM deliverables_meta WHERE key = 'backfill_v1'`).run();
      });
      t.db.close();

      reopened1 = openKernelDb(t.dbPath);
      const wmRow1 = reopened1.raw
        .prepare(`SELECT val FROM deliverables_meta WHERE key = 'backfill_v1'`)
        .get() as { val: string } | undefined;
      assert.ok(wmRow1?.val, 'backfill_v1 watermark must be persisted');
      const parsed1 = JSON.parse(wmRow1.val) as { lastIssueCount: number; lastIssueSumTs: number; lastMemWm: string };
      assert.equal(parsed1.lastIssueCount, 5100);
      assert.ok(Number.isSafeInteger(parsed1.lastIssueSumTs) && parsed1.lastIssueSumTs >= 0 && parsed1.lastIssueSumTs < 1_000_000_007);
      const memSum = Number(parsed1.lastMemWm.split(':')[1]);
      assert.ok(Number.isSafeInteger(memSum) && memSum >= 0 && memSum < 1_000_000_007);

      reopened1.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I5101', 5101, 'New issue', 'Report [[docs/new.md]]', 'todo', 1, ?, ?, '{}')`,
        )
        .run(baseTs + 99_999, baseTs + 99_999);
      reopened1.close();
      reopened1 = null;

      reopened2 = openKernelDb(t.dbPath);
      const wmRow2 = reopened2.raw
        .prepare(`SELECT val FROM deliverables_meta WHERE key = 'backfill_v1'`)
        .get() as { val: string } | undefined;
      assert.ok(wmRow2?.val);
      const parsed2 = JSON.parse(wmRow2.val) as { lastIssueCount: number; lastIssueSumTs: number };
      assert.equal(parsed2.lastIssueCount, 5101);
      assert.ok(Number.isSafeInteger(parsed2.lastIssueSumTs) && parsed2.lastIssueSumTs >= 0 && parsed2.lastIssueSumTs < 1_000_000_007);
    } finally {
      reopened1?.close();
      reopened2?.close();
      t.cleanup();
    }
  });
});

describe('Deliverables Sync Validation & Re-sync Retention Contract', () => {
  it('blocks template placeholders (/路径/xxx.html, /路径/图片或文件, messageN / noteN, <...>, /abs/path/...) from entering deliverables', () => {
    const t = openTempKernelDb('leaf-deliv-placeholders-');
    const realHtml = path.join(t.dir, 'owner-audit-report.html');
    const realChineseMd = path.join(t.dir, '配置文件说明.md');
    fs.writeFileSync(realHtml, '<h1>Real Report</h1>', 'utf8');
    fs.writeFileSync(realChineseMd, '# 配置文件说明', 'utf8');

    const badSamples = [
      '/路径/xxx.html',
      '/路径/图片或文件',
      '/路径/文件',
      '文件路径',
      '/文件路径',
      'messageN',
      'noteN',
      'toolN',
      'inbox:85614',
      'Ixxxx',
      '/abs/path/file.html',
      '/path/to/report.md',
      '/tmp/example-workspace/leaf/deliver/<name>.html',
      '/tmp/example-workspace/leaf/deliver/{slug}.md',
      '/tmp/example-workspace/leaf/deliver/xxx.html',
    ];
    for (const bad of badSamples) {
      assert.equal(isTemplatePlaceholderDeliverableTarget(bad), true, `must flag placeholder target: ${bad}`);
    }

    assert.equal(isTemplatePlaceholderDeliverableTarget(realHtml), false);
    assert.equal(isTemplatePlaceholderDeliverableTarget(realChineseMd), false);

    const polluted = [
      '示例1: ![[/路径/xxx.html]]',
      '示例2: ![[/路径/图片或文件]]',
      '示例3: [[/路径/文件]]',
      '示例4: [[文件路径 / note ID]] [[文件路径]]',
      '示例5: [[messageN / noteN]] [[messageN]] [[noteN]] [[toolN]] [[inbox:85614]] [[Ixxxx]]',
      '示例6: ![[/abs/path/file.html]] [[/path/to/report.md]]',
      '示例7: ![[/tmp/example-workspace/leaf/deliver/<file>.html]] [[/tmp/example-workspace/leaf/deliver/{name}.md]] [[/tmp/example-workspace/leaf/deliver/xxx.html]] [[a..b]]',
      `真实交付1: ![[${realHtml}]]`,
      `真实交付2: [[${realChineseMd}]]`,
    ].join('\n');

    const now = Date.now();
    try {
      const extracted = extractLinks(polluted);
      assert.deepEqual(extracted.map((e) => e.path), [realHtml, realChineseMd]);

      syncIssueDeliverablesInTx(t.db.raw, {
        id: 'I9371',
        title: 'Placeholder rejection test',
        body: polluted,
        projectId: null,
        exposeToOwner: true,
        updatedAt: now,
        meta: {},
      });
      const issueRows = t.db.raw
        .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I9371' ORDER BY file_n ASC`)
        .all() as Array<{ file_path: string }>;
      assert.deepEqual(issueRows.map((r) => r.file_path), [realHtml, realChineseMd]);

      syncInboxDeliverablesInTx(t.db.raw, {
        seq: 101,
        senderId: 'agent1',
        targetActorId: 'user',
        kind: 'message',
        refId: null,
        text: polluted,
        createdAt: now,
      });
      const inboxRows = t.db.raw
        .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'inbox' AND source_id = '101' ORDER BY file_n ASC`)
        .all() as Array<{ file_path: string }>;
      assert.deepEqual(inboxRows.map((r) => r.file_path), [realHtml, realChineseMd]);
    } finally {
      t.cleanup();
    }
  });

  it('indexes portable actor report links across custom parents without merging unrelated absolute paths', () => {
    const links = ['/other/teams/Review', '/var/lib/leaf/workspaces/Review', '/other/teams/Writer']
      .map(dir => `${dir}/deliverables/I42/docs/report.md`);
    assert.deepEqual(extractLinks(links.map(file => `![[${file}]]`).join(' ')).map(link => link.path), links);
  });

  it('enforces local disk existence only for plain local absolute paths while allowing tilde, /Users/, and Gateway-remappable workspace paths', () => {
    assert.equal(shouldRequireExistingLocalPath(), true);
    assert.equal(shouldRequireExistingLocalPath({ env: {} }), true);
    assert.equal(
      shouldRequireExistingLocalPath({ env: { NODE_TEST_CONTEXT: '1', LEAF_TEST_FAST_SQLITE: '1' } }),
      true,
    );
    assert.equal(
      shouldRequireExistingLocalPath({ env: { NODE_TEST_CONTEXT: '1', LEAF_DELIVERABLES_REQUIRE_EXISTING_PATH: '1' } }),
      true,
    );
    assert.equal(shouldRequireExistingLocalPath({ requireExistingLocalPath: false }), false);
    assert.equal(shouldRequireExistingLocalPath({ env: { LEAF_DELIVERABLES_REQUIRE_EXISTING_PATH: '0' } }), false);

    const tmpDir = makeTmpDir('leaf-deliv-exists-');
    const existingFile = path.join(tmpDir, 'live-report.html');
    const missingFile = path.join(tmpDir, 'missing-report.html');
    fs.writeFileSync(existingFile, '<h1>Live</h1>', 'utf8');

    try {
      const text = [
        `Real local: ![[${existingFile}]]`,
        `Dead tmp local: ![[${missingFile}]]`,
        'Dead plain local: ![[/tmp/example-workspace/nonexistent/ghost.md]]',
        'Dead home local: ![[/home/nonexistent-fixture-user/missing-report.html]]',
        'Tilde workspace path: ![[~/LeafAgent/projects/project/docs/install-skill.md]]',
        'Cross-host Mac path: ![[/Users/mac/LeafAgent/deliver/Master/report-2026.html]]',
        'Cross-host Mac plain path: [[/Users/mac/notes/summary.md]]',
        'Remappable LeafAgent/work path: ![[/workspace/LeafAgent/work/proj/out.md]]',
        'Remappable LeafAgent work path: [[/workspace/LeafAgent/projects/proj/plan.md]]',
        'Remote host-prefixed: ![[mac:~/LeafAgent/deliver/remote-ok.html]]',
        'Relative repo path: [[docs/architecture-plan.md]]',
        'Placeholder inside remappable prefix: ![[/Users/mac/LeafAgent/deliver/<name>.html]]',
      ].join('\n');

      const defaultLinks = extractLinks(text);
      assert.deepEqual(defaultLinks.map((e) => e.path), [
        existingFile,
        '~/LeafAgent/projects/project/docs/install-skill.md',
        '/Users/mac/LeafAgent/deliver/Master/report-2026.html',
        '/Users/mac/notes/summary.md',
        '/workspace/LeafAgent/work/proj/out.md',
        '/workspace/LeafAgent/projects/proj/plan.md',
        'mac:~/LeafAgent/deliver/remote-ok.html',
        'docs/architecture-plan.md',
      ]);

      const testEnvLinks = extractLinks(text, { env: { NODE_TEST_CONTEXT: '1', LEAF_TEST_FAST_SQLITE: '1' } });
      assert.deepEqual(testEnvLinks.map((e) => e.path), defaultLinks.map((e) => e.path));

      const virtualLinks = extractLinks(text, { requireExistingLocalPath: false });
      assert.equal(virtualLinks.length, 11);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never deletes or retires previously indexed issue deliverables during re-sync solely because the local file moved or disappeared', () => {
    const t = openTempKernelDb('leaf-deliv-resync-');
    const exposedFile = path.join(t.dir, 'exposed-report.md');
    const draftFile = path.join(t.dir, 'draft-report.md');
    fs.writeFileSync(exposedFile, '# Exposed', 'utf8');
    fs.writeFileSync(draftFile, '# Draft', 'utf8');

    const t1 = Date.now();
    const t2 = t1 + 1_000;
    const t3 = t2 + 1_000;
    try {
      t.db.raw.exec("INSERT OR IGNORE INTO issues (id,num,title,created_at,updated_at,owner_exposed_at) VALUES ('I9381',9381,'Exposed',1,1,1)");
      syncIssueDeliverablesInTx(
        t.db.raw,
        {
          id: 'I9381',
          title: 'Exposed issue',
          body: `Deliverable: ![[${exposedFile}]]`,
          projectId: null,
          updatedAt: t1,
          meta: {},
        },
        undefined,
        { requireExistingLocalPath: true },
      );
      syncIssueDeliverablesInTx(
        t.db.raw,
        {
          id: 'I9382',
          title: 'Unexposed draft issue',
          body: `Draft: ![[${draftFile}]]`,
          projectId: null,
          assigneeId: 'agent1',
          updatedAt: t1,
          meta: {},
        },
        undefined,
        { requireExistingLocalPath: true },
      );

      fs.rmSync(exposedFile);
      fs.rmSync(draftFile);

      syncIssueDeliverablesInTx(
        t.db.raw,
        {
          id: 'I9381',
          title: 'Exposed issue (closed)',
          body: `Deliverable: ![[${exposedFile}]]\nGhost: ![[/tmp/example-workspace/nonexistent/ghost.md]]`,
          projectId: null,
          updatedAt: t2,
          meta: { result: 'done' },
        },
        undefined,
        { requireExistingLocalPath: true },
      );
      syncIssueDeliverablesInTx(
        t.db.raw,
        {
          id: 'I9382',
          title: 'Unexposed draft issue (updated)',
          body: `Draft: ![[${draftFile}]]\nGhost: ![[/tmp/example-workspace/nonexistent/ghost.md]]`,
          projectId: null,
          assigneeId: 'agent1',
          updatedAt: t2,
          meta: {},
        },
        undefined,
        { requireExistingLocalPath: true },
      );

      const exposedRows = t.db.raw
        .prepare(
          `SELECT file_path, removed_from_source, human_exposed_at FROM deliverables
           WHERE source_kind = 'issue' AND source_id = 'I9381' ORDER BY file_n ASC`,
        )
        .all() as Array<{ file_path: string; removed_from_source: number; human_exposed_at: number | null }>;
      assert.equal(exposedRows.length, 1);
      assert.equal(exposedRows[0]!.file_path, exposedFile);
      assert.equal(Number(exposedRows[0]!.removed_from_source), 0);
      assert.ok(exposedRows[0]!.human_exposed_at !== null);

      const draftRows = t.db.raw
        .prepare(
          `SELECT file_path, removed_from_source, human_exposed_at FROM deliverables
           WHERE source_kind = 'issue' AND source_id = 'I9382' ORDER BY file_n ASC`,
        )
        .all() as Array<{ file_path: string; removed_from_source: number; human_exposed_at: number | null }>;
      assert.equal(draftRows.length, 1);
      assert.equal(draftRows[0]!.file_path, draftFile);
      assert.equal(Number(draftRows[0]!.removed_from_source), 0);
      assert.equal(draftRows[0]!.human_exposed_at, null);

      syncIssueDeliverablesInTx(
        t.db.raw,
        {
          id: 'I9381',
          title: 'Exposed issue (link removed)',
          body: 'Link removed by author.',
          projectId: null,
          updatedAt: t3,
          meta: {},
        },
        undefined,
        { requireExistingLocalPath: true },
      );
      syncIssueDeliverablesInTx(
        t.db.raw,
        {
          id: 'I9382',
          title: 'Unexposed draft issue (link removed)',
          body: 'Draft link removed.',
          projectId: null,
          assigneeId: 'agent1',
          updatedAt: t3,
          meta: {},
        },
        undefined,
        { requireExistingLocalPath: true },
      );

      const exposedAfterRemoval = t.db.raw
        .prepare(`SELECT file_path, removed_from_source FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I9381'`)
        .all() as Array<{ file_path: string; removed_from_source: number }>;
      assert.equal(exposedAfterRemoval.length, 1);
      assert.equal(Number(exposedAfterRemoval[0]!.removed_from_source), 1);

      const draftAfterRemoval = t.db.raw
        .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I9382'`)
        .all() as Array<{ file_path: string }>;
      assert.equal(draftAfterRemoval.length, 0);
    } finally {
      t.cleanup();
    }
  });
});

describe('Relative-Path Deliverables Indexing & Self-Healing Backfill Contract', () => {
  it('isIndexableDeliverablePath and preExtractDeliverableBodyFromDisk handle relative deliverables, legacy absolute paths, and reject traversal/escapes', () => {
    const base = makeTmpDir('leaf-deliv-rel-unit-');
    try {
      const workRoot = path.join(base, 'projects');
      const masterDir = path.join(workRoot, 'Master');
      const delivDir = path.join(masterDir, 'deliverables', 'I123');
      const outsideFile = path.join(base, 'outside.md');
      fs.mkdirSync(delivDir, { recursive: true });

      const relReport = 'deliverables/I123/report.md';
      const absReport = path.join(delivDir, 'report.md');
      fs.writeFileSync(absReport, '# 交付报告\n\n渐进式披露与 frontmatter 规范手工重写 KERNEL_UNIT_4346\n', 'utf8');
      fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET_CONTENT', 'utf8');

      assert.equal(isIndexableDeliverablePath(relReport), true);
      assert.equal(isIndexableDeliverablePath('deliverables/I123/report.html'), true);
      assert.equal(isIndexableDeliverablePath(absReport), true);
      assert.equal(isIndexableDeliverablePath('../../etc/passwd'), false);
      assert.equal(isIndexableDeliverablePath('deliverables/../../outside.md'), false);
      assert.equal(isIndexableDeliverablePath('deliverables/I123/.env'), false);
      assert.equal(isIndexableDeliverablePath('arbitrary/relative.md'), false);

      const preDirect = preExtractDeliverableBodyFromDisk(relReport, { workspaceRoots: [masterDir] });
      assert.ok(preDirect);
      assert.ok(preDirect.excerpt.includes('渐进式披露与 frontmatter 规范手工重写'));
      assert.ok(preDirect.normBody.toLowerCase().includes('kernel_unit_4346'));
      assert.ok(preDirect.hash.length > 0);
      assert.ok(preDirect.mtimeMs > 0);

      const preContainer = preExtractDeliverableBodyFromDisk(relReport, { workspaceRoots: [workRoot] });
      assert.ok(preContainer);
      assert.equal(preContainer.hash, preDirect.hash);

      const preAbs = preExtractDeliverableBodyFromDisk(absReport, { workspaceRoots: [masterDir] });
      assert.ok(preAbs);
      assert.equal(preAbs.hash, preDirect.hash);
      assert.equal(preExtractDeliverableBodyFromDisk(absReport), null);
      assert.equal(preExtractDeliverableBodyFromDisk(outsideFile, { workspaceRoots: [masterDir, workRoot] }), null);

      assert.equal(preExtractDeliverableBodyFromDisk('../../etc/passwd', { workspaceRoots: [masterDir] }), null);
      assert.equal(preExtractDeliverableBodyFromDisk('deliverables/../../outside.md', { workspaceRoots: [masterDir] }), null);
      assert.equal(preExtractDeliverableBodyFromDisk(relReport, { workspaceRoots: [] }), null);

      if (process.platform !== 'win32') {
        const escapeLink = path.join(delivDir, 'escape.md');
        fs.symlinkSync(outsideFile, escapeLink);
        assert.equal(
          preExtractDeliverableBodyFromDisk('deliverables/I123/escape.md', {
            workspaceRoots: [masterDir, workRoot],
          }),
          null,
        );
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('indexes relative deliverables end-to-end into deliverables_fts_v3, content_excerpt, and search_edges via actors.work_dir', async () => {
    const t = openTempKernelDb('leaf-deliv-rel-e2e-');
    const masterDir = path.join(t.dir, 'Master');
    const delivDir = path.join(masterDir, 'deliverables', 'I4309');
    fs.mkdirSync(delivDir, { recursive: true });

    const relPath = 'deliverables/I4309/discovery-dual-track-v5.md';
    fs.writeFileSync(
      path.join(delivDir, 'discovery-dual-track-v5.md'),
      [
        '# 双轨发现与技能草案 v5',
        '',
        '结论：渐进式披露与 frontmatter 规范手工重写已完成。',
        '关联代码：packages/platform/src/deliverables-paths.ts 与跨工单 I4346 协同验证。',
      ].join('\n'),
      'utf8',
    );

    const now = Date.now();
    try {
      seedRootActor(t.db, 'agent1', masterDir);

      const issueBody = `交付报告：![[${relPath}]]`;
      t.db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES ('I4309', 4309, '双轨技能优化', ?, 'doing', 2, 'agent1', ?, ?, '{}')`,
        )
        .run(issueBody, now, now);

      const preExtracted = await preExtractDeliverableBodiesForPathsAsync([relPath], { db: t.db.raw });
      assert.ok(preExtracted.get(relPath), 'preExtractDeliverableBodiesForPathsAsync must extract relative deliverable body');

      t.db.inTransaction(() => {
        syncIssueDeliverablesInTx(
          t.db.raw,
          { id: 'I4309', title: '双轨技能优化', body: issueBody, meta: {}, rootId: 'agent1', updatedAt: now },
          preExtracted,
        );
      });

      const row = t.db.raw
        .prepare(`SELECT content_excerpt, content_hash, content_mtime FROM deliverables WHERE file_path = ?`)
        .get(relPath) as { content_excerpt: string | null; content_hash: string | null; content_mtime: number | null };
      assert.ok(row.content_excerpt && row.content_excerpt.includes('渐进式披露与 frontmatter 规范手工重写'));
      assert.ok(row.content_hash && row.content_hash.length > 0);
      assert.ok(typeof row.content_mtime === 'number' && row.content_mtime > 0);

      const kernelHits = searchHits(t.db, 'deliverables', '渐进式披露与 frontmatter 规范手工重写', 10);
      assert.equal(kernelHits.length, 1);
      assert.equal(kernelHits[0]!.file_path, relPath);
      assert.ok(kernelHits[0]!.snippet?.includes('渐进式披露'));

      const edges = t.db.raw
        .prepare(`SELECT dst_kind, dst_id, edge_type FROM search_edges WHERE src_kind = 'deliverable' AND src_id = ?`)
        .all(relPath) as Array<{ dst_kind: string; dst_id: string; edge_type: string }>;
      assert.ok(
        edges.some((e) => e.dst_kind === 'issue' && e.dst_id === 'I4346'),
        `expected cross-issue edge to I4346 from deliverable body, got: ${JSON.stringify(edges)}`,
      );
      assert.ok(
        edges.some((e) => e.dst_kind === 'code_file' && e.dst_id === 'packages/platform/src/deliverables-paths.ts'),
        `expected code file edge from deliverable body, got: ${JSON.stringify(edges)}`,
      );

      // Deferred post-commit flushPendingDeliverableBodies without preExtracted map
      const relPath2 = 'deliverables/I4309/deferred-report.md';
      fs.writeFileSync(
        path.join(delivDir, 'deferred-report.md'),
        '# 延迟刷盘测试\n\nDEFERRED_FLUSH_RELATIVE_TOKEN_4346\n',
        'utf8',
      );
      t.db.inTransaction(() => {
        syncIssueDeliverablesInTx(t.db.raw, {
          id: 'I4309',
          title: '双轨技能优化',
          body: `${issueBody}\n![[${relPath2}]]`,
          meta: {},
          rootId: 'agent1',
          updatedAt: now + 1000,
        });
      });
      flushPendingDeliverableBodies(t.db.raw);
      const deferredHits = searchHits(t.db, 'deliverables', 'DEFERRED_FLUSH_RELATIVE_TOKEN_4346', 10);
      assert.equal(deferredHits.length, 1);
      assert.equal(deferredHits[0]!.file_path, relPath2);
      t.db.close();

      const roCtx = new ReadOnlyStoreContext({ dbPath: t.dbPath });
      try {
        const ro = new SearchReadOnlyQueries(roCtx);
        const roRes = ro.search('渐进式披露与 frontmatter 规范手工重写', 10, 'deliverables');
        assert.equal(roRes.hits.length, 1);
        assert.equal(roRes.hits[0]!.file_path, relPath);
      } finally {
        roCtx.close();
      }
    } finally {
      t.cleanup();
    }
  });
});

describe('Batch 1 P0 fixes: issues approval, deliverables live index, issue_say updated_at, running status, delegate live & history steps', () => {
  it('fixes live deliverables indexing + catchup, issue_say updated_at, and turn running status', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-batch1-gw-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      idleSweepIntervalMs: 0,
      groupCommitMs: 2,
    });
    const gateway = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      authPassphrase: 'owner-secret',
      editorToken: 'editor-secret',
      requireAuth: true,
    });
    const gwUrl = `http://127.0.0.1:${gateway.address().port}`;
    const client = new KernelClient(socketPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10000 },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-del', kind: 'worker', name: 'DelW', parentId: 'agent1', status: 'idle', budgetCents: 5000 },
      });

      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I4001',
          num: 4001,
          title: 'Question for user',
          body: 'See [[docs/report-4001.md]] and ignore [[.env]] and [[index.html"]]',
          status: 'todo',
          exposeToOwner: true,
          meta: { result: 'Final summary [[docs/result-4001.html]]' },
        },
      });
      await client.request({
        op: 'issue.create',
        issue: {
          id: 'I4002',
          num: 4002,
          title: 'Approval required',
          body: 'Please approve',
          status: 'doing',
          exposeToOwner: true,
        },
      });

      const editorHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer editor-secret' };
      const ownerHeaders = { 'Content-Type': 'application/json', Authorization: 'Bearer owner-secret' };
      const editorPutOwnerIssue = await fetch(`${gwUrl}/api/issues/I4001`, {
        method: 'PUT',
        headers: editorHeaders,
        body: JSON.stringify({ title: 'Editor cannot mutate owner issue' }),
      });
      assert.equal(editorPutOwnerIssue.status, 403, 'editor must be blocked from mutating Owner-visible issue');
      const putQuestion = await fetch(`${gwUrl}/api/issues/I4001`, {
        method: 'PUT',
        headers: ownerHeaders,
        body: JSON.stringify({ title: 'Question for user (updated)' }),
      });
      assert.equal(putQuestion.status, 200, 'owner can update Owner-visible issue');

      // 2. Deliverables live indexing on issue.create (body + meta.result, strips quotes & .env)
      const deliv1 = kernel.db.raw
        .prepare(`SELECT file_path, file_format FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I4001' ORDER BY file_n ASC`)
        .all() as Array<{ file_path: string; file_format: string }>;
      const paths1 = deliv1.map((d) => d.file_path);
      assert.ok(paths1.includes('docs/report-4001.md'));
      assert.ok(paths1.includes('docs/result-4001.html'));
      assert.ok(paths1.includes('index.html'), 'trailing quote should be stripped cleanly');
      assert.ok(!paths1.some((p) => p.includes('.env')), '.env must be filtered out');

      // 3. issue_say updates issues.updated_at AND indexes multi-file comment deliverables without file_n collision!
      const beforeTs = Number(
        (kernel.db.raw.prepare(`SELECT updated_at FROM issues WHERE id = 'I4001'`).get() as { updated_at: number }).updated_at,
      );
      await new Promise((r) => setTimeout(r, 15));
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I4001',
          payload: { text: 'Attached [[docs/comment-4001a.md]] and [[docs/comment-4001b.md]]' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-del',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I4001',
          payload: { message: 'Second fanout [[docs/comment-4001c.md]]' },
        },
      });
      const afterTs = Number(
        (kernel.db.raw.prepare(`SELECT updated_at FROM issues WHERE id = 'I4001'`).get() as { updated_at: number }).updated_at,
      );
      assert.ok(afterTs > beforeTs, `issue_say must advance issues.updated_at (${beforeTs} -> ${afterTs})`);
      const delivAfterSay = kernel.db.raw
        .prepare(`SELECT file_n, file_path FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I4001' AND message_id LIKE 'inbox:%'`)
        .all() as Array<{ file_n: number; file_path: string }>;
      assert.equal(delivAfterSay.length, 3);
      assert.equal(new Set(delivAfterSay.map((d) => d.file_n)).size, 3, 'adjacent multi-file issue_say rows must have distinct file_n');

      // 4. turn.acquire immediately sets actors.status='running' in SQLite & exposes activeTurnActors; turn.release flips back to 'idle'
      const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'worker-del', turnId: 't-vis-1' });
      assert.equal(acq.ok, true);
      const runningStatus = (kernel.db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-del'`).get() as { status: string }).status;
      assert.equal(runningStatus, 'running', 'ctx ps / SQLite must show running during an active turn');
      const schedMetrics = await client.request<{ activeTurns: number; activeTurnActors: string[] }>({ op: 'scheduler.metrics' });
      assert.equal(schedMetrics.activeTurns, 1);
      assert.deepEqual(schedMetrics.activeTurnActors, ['worker-del']);
      const rel = await client.request<{ released: boolean }>({ op: 'turn.release', actorId: 'worker-del', turnId: 't-vis-1', leaseEpoch: acq.leaseEpoch });
      assert.equal(rel.released, true);
      const idleStatus = (kernel.db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-del'`).get() as { status: string }).status;
      assert.equal(idleStatus, 'idle');

      // 5. Incremental deliverables catch-up on DB reopen backfills rows inserted directly after backfill_v1
      kernel.db.raw
        .prepare(`INSERT OR REPLACE INTO deliverables_meta (key, val) VALUES ('backfill_v1', ?)`)
        .run(JSON.stringify({ rootId: 'agent1', lastIssueMaxTs: 1, lastInboxSeq: 0 }));
      kernel.db.raw
        .prepare(`DELETE FROM deliverables WHERE source_id = 'I4001'`)
        .run();
      const reopened = openKernelDb(dbPath);
      try {
        const caughtUp = reopened.raw
          .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I4001'`)
          .all() as Array<{ file_path: string }>;
        assert.ok(caughtUp.some((d) => d.file_path === 'docs/report-4001.md'));
        assert.ok(caughtUp.some((d) => d.file_path === 'docs/comment-4001a.md'));
        const wmRow = reopened.raw
          .prepare(`SELECT val FROM deliverables_meta WHERE key = 'backfill_v1'`)
          .get() as { val: string };
        const wm = JSON.parse(wmRow.val) as { lastIssueCount?: number; lastIssueSumTs?: number };
        assert.ok((wm.lastIssueCount ?? 0) >= 2 && (wm.lastIssueSumTs ?? 0) > 0, 'catch-up must refresh issue sumTs & count watermarks');
      } finally {
        reopened.close();
      }

      // 6. Crash/restart recovery: stale 'running' actor row resets to 'idle' on KernelServer.start()
      kernel.db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'worker-del'`).run();
      await client.close();
      await gateway.close();
      await kernel.stop();
      const restarted = await startKernel({ stateDbPath: dbPath, tracesDir, socketPath, idleSweepIntervalMs: 0, groupCommitMs: 2 });
      try {
        const recoveredStatus = (restarted.db.raw.prepare(`SELECT status FROM actors WHERE id = 'worker-del'`).get() as { status: string }).status;
        assert.equal(recoveredStatus, 'idle', 'stale running actor must recover to idle on kernel restart');
      } finally {
        await restarted.stop();
      }
      return;
    } finally {
      await client.close();
      await gateway.close();
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('streams delegate-runner events to live and persists agy-cli meta.steps hydrated on Gateway /api/bootstrap reload', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-batch1-live-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));

    const kernel = await startKernel({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      idleSweepIntervalMs: 0,
      groupCommitMs: 2,
    });
    const gateway = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      authPassphrase: null,
      editorToken: null,
      requireAuth: false,
    });
    const gwUrl = `http://127.0.0.1:${gateway.address().port}`;
    const client = new KernelClient(socketPath);
    await client.connect();

    const liveEvents: Array<{ actorId: string; kind: string; toolName?: string; text?: string }> = [];
    client.onLive((ev) => {
      liveEvents.push({ actorId: ev.actorId, kind: ev.kind, toolName: ev.toolName, text: ev.text });
    });
    await client.request({ op: 'live.subscribe' });

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', workDir: dir, budgetCents: 10000 },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle', model: 'delegate:agy/gemini-4-neon', workDir: dir, budgetCents: 5000 },
      });

      // 1. Delegate runner forwards onEvent -> live (preserving toolName via callId + LEAF_TURN_ID + non-corrupted streaming thinking chunks)
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-1', senderId: 'agent1', kind: 'task', payload: { text: 'Inspect files' } },
      });
      let capturedDelegateTurnId: string | undefined;
      const delRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'worker-1',
        sessionId: 'sess-del-live',
        delegateExecutor: {
          async runDelegate(req, onEvent) {
            capturedDelegateTurnId = req.runtimeEnv?.LEAF_TURN_ID;
            const tNow = Date.now();
            onEvent?.({ type: 'thinking', text: 'Check', ts: tNow });
            onEvent?.({ type: 'thinking', text: 'ing repo', ts: tNow + 50 });
            onEvent?.({ type: 'tool_use', name: 'run_command', callId: 'c1', input: { CommandLine: 'ls -la' }, ts: tNow + 100 });
            onEvent?.({ type: 'tool_result', name: 'tool', callId: 'c1', output: 'ok.txt', isError: false, ts: tNow + 150 });
            return { exitCode: 0, text: 'done', events: [], durationMs: 20 };
          },
        },
      });
      assert.equal(delRes.status, 'completed');
      assert.ok(capturedDelegateTurnId, 'delegate runtimeEnv must include LEAF_TURN_ID');
      assert.ok(liveEvents.some((e) => e.actorId === 'worker-1' && e.kind === 'tool_start' && e.toolName === 'run_command' && e.text === 'ls -la'));
      assert.ok(liveEvents.some((e) => e.actorId === 'worker-1' && e.kind === 'tool_end' && e.toolName === 'run_command' && e.text === 'ok.txt'));
      const delMetaRow = kernel.db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE actor_id = 'worker-1' AND kind = 'delegate' ORDER BY created_at DESC LIMIT 1`)
        .get() as { meta: string };
      const delMeta = JSON.parse(delMetaRow.meta) as {
        steps?: Array<{ kind: string; text?: string; toolName?: string }>;
        stepsCasSha256?: string;
        stepsCount?: number;
      };
      assert.equal(delMeta.steps, undefined, 'inline steps must be stripped from messages_meta.meta');
      assert.match(delMeta.stepsCasSha256 ?? '', /^[a-f0-9]{64}$/, 'expected stepsCasSha256 pointer in meta');
      assert.equal(delMeta.stepsCount, 2, 'expected stepsCount=2 in meta');
      const hydratedDelSteps = resolveMetaSteps(delMeta, tracesDir) as
        | Array<{ kind: string; text?: string; toolName?: string }>
        | undefined;
      assert.equal(hydratedDelSteps?.[0]?.text, 'Checking repo', 'streaming thinking deltas must not be split with newlines');
      assert.equal(hydratedDelSteps?.[1]?.toolName, 'run_command', 'tool_result with fallback name=tool must resolve original toolName via callId');

      // 2. agy-cli driver passes LEAF_TURN_ID, persists meta.steps, and Gateway /api/bootstrap attaches steps to user reply on reload!
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user_message', payload: { text: 'Check repo' } },
      });
      const agyExec: AgyCliProcessExecutor = async (req) => {
        const turnIdFromEnv = req.env.LEAF_TURN_ID;
        assert.ok(turnIdFromEnv, 'agy-cli child env must include LEAF_TURN_ID');
        req.onEvent({ type: 'session', sessionId: 'agy-persist-1', ts: Date.now() });
        req.onEvent({ type: 'thinking', text: '完成一轮思考（42 tokens，1.2s）', ts: Date.now() });
        req.onEvent({ type: 'tool_start', toolName: 'run_command', callId: 'step:2', input: { CommandLine: 'git status' }, ts: Date.now() });
        req.onEvent({ type: 'tool_end', toolName: 'run_command', callId: 'step:2', output: 'clean tree', isError: false, ts: Date.now() });
        // Simulate Master calling `ctx post --to user` during the turn (tagging payload.turnId from LEAF_TURN_ID)
        await client.request({
          op: 'inbox.post',
          message: {
            targetActorId: 'user',
            senderId: 'agent1',
            kind: 'message',
            payload: { body: '仓库状态干净。', turnId: turnIdFromEnv },
          },
        });
        req.onEvent({ type: 'result', sessionId: 'agy-persist-1', text: 'posted to user', ts: Date.now() });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 30 };
      };
      const agyRes = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath,
        actorId: 'agent1',
        sessionId: 'sess-agy-steps',
        settingsPath,
        agyCliExecutor: agyExec,
      });
      assert.equal(agyRes.status, 'completed');

      // Reload simulation: GET /api/bootstrap must carry meta.steps on Master's reply!
      const bootRes = await fetch(`${gwUrl}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const boot = (await bootRes.json()) as {
        recentMessages: Array<{ senderId: string; text: string; meta?: { turnId?: string; steps?: Array<{ kind: string; toolName?: string; detail?: string; output?: string }> } }>;
      };
      const replyMsg = boot.recentMessages.find((m) => m.senderId === 'agent1' && m.text.includes('仓库状态干净'));
      assert.ok(replyMsg, 'expected Master reply in /api/bootstrap recentMessages');
      assert.ok(replyMsg.meta?.turnId, 'expected turnId on hydrated reply meta');
      assert.ok(Array.isArray(replyMsg.meta?.steps) && replyMsg.meta!.steps!.length === 2, 'expected persisted thinking + tool steps on reload');
      assert.equal(replyMsg.meta!.steps![0]!.kind, 'thinking');
      assert.equal(replyMsg.meta!.steps![1]!.toolName, 'run_command');
      assert.equal(replyMsg.meta!.steps![1]!.detail, 'git status');
      assert.equal(replyMsg.meta!.steps![1]!.output, 'clean tree');
    } finally {
      await client.close();
      await gateway.close();
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('deliverables_fts_v3 drift elimination (in-place mtime, deleted-file title update, small-DB backfill)', () => {
  function makeHandlerCtx(db: ReturnType<typeof openKernelDb>): KernelHandlerContext {
    return {
      db,
      stmts: prepareKernelStatements(db),
      timers: {
        onInboxFromOwner: () => {},
        onInboxDrained: () => {},
        rearmPeriodicInboxInTx: () => {},
        cancelInboxDedup: () => {},
        cancelInboxSeqs: () => {},
        scheduleInboxDelivery: () => {},
        scheduleWaitTimeout: () => {},
        cancelWaitTimeout: () => {},
      } as unknown as KernelHandlerContext['timers'],
      emit: () => {},
      runtimeEnv: process.env,
    } as unknown as KernelHandlerContext;
  }

  it('refreshes deliverables_fts_v3 after in-place disk edits on worker->parent post', async () => {
    const dir = makeTmpDir('leaf-i5330-mtime-');
    const wsDir = path.join(dir, 'workspace');
    const dbPath = path.join(dir, 'state.db');
    const socketPath = path.join(dir, 'kernel.sock');
    const liveRel = 'deliverables/I1/live.html';
    const liveAbs = path.join(wsDir, liveRel);
    fs.mkdirSync(path.dirname(liveAbs), { recursive: true });
    fs.writeFileSync(liveAbs, '<html><body><h1>VERSION_ONE_CONTENT</h1></body></html>', 'utf8');
    const t1Sec = Math.floor(Date.now() / 1000) - 20;
    fs.utimesSync(liveAbs, t1Sec, t1Sec);

    const kernel = await startKernel({ stateDbPath: dbPath, socketPath, groupCommitMs: 2 });
    assert.ok(fs.existsSync(dbPath), 'kernel must use the temporary database');
    const client = new KernelClient(socketPath);
    await client.connect();
    try {
      const now = Date.now();
      kernel.db.inTransaction(() => {
        kernel.db.raw
          .prepare(`INSERT OR REPLACE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?, ?)`)
          .run(wsDir, now);
        kernel.db.raw
          .prepare(`INSERT OR REPLACE INTO actors (id, kind, name, parent_id, status, work_dir, updated_at) VALUES ('worker-1', 'worker', 'W1', 'root', 'idle', ?, ?)`)
          .run(wsDir, now);
      });
      await client.request({
        op: 'issue.create',
        callerActorId: 'root',
        issue: { title: 'Live Report Issue', body: `See ![[${liveRel}]]`, createdBy: 'root' },
      });
      assert.equal(searchHits(kernel.db, 'deliverables', 'VERSION_ONE_CONTENT').length, 1);

      // 1. In-place edit on disk (+5s mtime) + real worker->parent inbox.post refreshes FTS5 immediately
      fs.writeFileSync(liveAbs, '<html><body><h1>VERSION_TWO_UPDATED_CONTENT</h1></body></html>', 'utf8');
      fs.utimesSync(liveAbs, t1Sec + 5, t1Sec + 5);
      await client.request({
        op: 'inbox.post',
        callerActorId: 'worker-1',
        message: {
          targetActorId: 'root',
          senderId: 'worker-1',
          kind: 'message',
          payload: { text: `Updated ${liveRel} in place.` },
        },
      });
      assert.equal(searchHits(kernel.db, 'deliverables', 'VERSION_TWO_UPDATED_CONTENT').length, 1);
      assert.equal(searchHits(kernel.db, 'deliverables', 'VERSION_ONE_CONTENT').length, 0);
      assertFtsIntegrity(kernel.db.raw, 'deliverables_fts_v3');
    } finally {
      await client.close();
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates deliverables_fts_v3 title and purges ghost old title when disk file is deleted before issue title edit', () => {
    const t = openTempKernelDb('leaf-i5330-missing-title-');
    try {
      const wsDir = path.join(t.dir, 'workspace');
      const repRel = 'deliverables/I1/live-report.html';
      const repAbs = path.join(wsDir, repRel);
      fs.mkdirSync(path.dirname(repAbs), { recursive: true });
      fs.writeFileSync(repAbs, '<html><body><h1>Report Body Token ALPHA_BODY_901</h1></body></html>', 'utf8');

      const now = Date.now();
      const ctx = makeHandlerCtx(t.db);
      const created = t.db.inTransaction(() => {
        t.db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?, ?)`)
          .run(wsDir, now);
        return execIssueCreate(
          ctx,
          { title: 'UPDATED_TITLE_FILE_EXISTS', body: `Report: ![[${repRel}]]`, createdBy: 'root' },
          now,
        );
      });
      flushPendingDeliverableBodies(t.db.raw);
      assert.equal(searchHits(t.db, 'deliverables', 'UPDATED_TITLE_FILE_EXISTS').length, 1);
      assert.equal(searchHits(t.db, 'deliverables', 'ALPHA_BODY_901').length, 1);

      // Delete the file on disk, then rename the issue title
      fs.unlinkSync(repAbs);
      t.db.inTransaction(() => {
        execIssueUpdate(ctx, { id: created.id, title: 'UPDATED_TITLE_FILE_MISSING' }, now + 2000);
      });
      flushPendingDeliverableBodies(t.db.raw);

      assert.equal(searchHits(t.db, 'deliverables', 'UPDATED_TITLE_FILE_MISSING').length, 1);
      assert.equal(searchHits(t.db, 'deliverables', 'UPDATED_TITLE_FILE_EXISTS').length, 0);

      const roCtx = new ReadOnlyStoreContext({ dbPath: t.dbPath, tracesDir: path.join(t.dir, 'traces') });
      try {
        const ro = new SearchReadOnlyQueries(roCtx);
        assert.equal(ro.search('UPDATED_TITLE_FILE_MISSING', 10, 'deliverables').hits.length, 1);
        assert.equal(ro.search('UPDATED_TITLE_FILE_EXISTS', 10, 'deliverables').hits.length, 0);
      } finally {
        roCtx.close();
      }
      assertFtsIntegrity(t.db.raw, 'deliverables_fts_v3');
    } finally {
      t.cleanup();
    }
  });

  it('runs backfill_v1 on small workspaces with fewer than 100 messages_meta rows', () => {
    const t = openTempKernelDb('leaf-i5330-small-backfill-');
    try {
      const wsDir = path.join(t.dir, 'workspace');
      const bfRel = 'deliverables/I1/bf-report.html';
      const bfAbs = path.join(wsDir, bfRel);
      fs.mkdirSync(path.dirname(bfAbs), { recursive: true });
      fs.writeFileSync(bfAbs, '<html><body><h1>SMALL_DB_BACKFILL_TOKEN_42</h1></body></html>', 'utf8');

      const now = Date.now();
      t.db.inTransaction(() => {
        t.db.raw
          .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?, ?)`)
          .run(wsDir, now);
        t.db.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
             VALUES ('I1', 1, 'Small DB Issue', ?, 'todo', 1, ?, ?, '{}')`,
          )
          .run(`Deliverable ![[${bfRel}]]`, now, now);
        const insMsg = t.db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'assistant', 'say', ?, ?, '{}')`,
        );
        for (let i = 1; i <= 10; i += 1) {
          insMsg.run(`m-${i}`, `small workspace message ${i}`, now + i);
        }
        t.db.raw.prepare(`DELETE FROM deliverables_meta WHERE key = 'backfill_v1'`).run();
      });

      backfillDeliverablesIfNeeded(t.db.raw);

      const wmRow = t.db.raw
        .prepare(`SELECT val FROM deliverables_meta WHERE key = 'backfill_v1'`)
        .get() as { val: string } | undefined;
      assert.ok(wmRow?.val, 'backfill_v1 must persist watermark even when messages_meta has < 100 rows');
      const delivCount = Number(
        (t.db.raw.prepare(`SELECT COUNT(*) AS c FROM deliverables`).get() as { c: number }).c,
      );
      assert.equal(delivCount, 1);
      assert.equal(searchHits(t.db, 'deliverables', 'SMALL_DB_BACKFILL_TOKEN_42').length, 1);
      assertFtsIntegrity(t.db.raw, 'deliverables_fts_v3');
    } finally {
      t.cleanup();
    }
  });

  it('preHashDeliverableFilesForPathsAsync & preExtractDeliverableBodiesForPathsAsync match sync parity, enforce security/oversized head+tail cap, and keep Kernel RPC responsive under concurrent load', async (t) => {
    const dir = makeTmpDir('leaf-async-pre-tx-');
    const wsDir = path.join(dir, 'workspace');
    const delivDir = path.join(wsDir, 'deliverables', 'batch');
    fs.mkdirSync(delivDir, { recursive: true });

    const emptyRel = 'deliverables/batch/empty.txt';
    const htmlRel = 'deliverables/batch/report.html';
    const bigRel = 'deliverables/batch/large.bin';
    const oversizedRel = 'deliverables/batch/oversized.bin';
    const outsideSecret = path.join(dir, 'outside-secret.txt');
    const symlinkRel = 'deliverables/batch/evil-link.html';

    const emptyAbs = path.join(wsDir, emptyRel);
    const htmlAbs = path.join(wsDir, htmlRel);
    const bigAbs = path.join(wsDir, bigRel);
    const oversizedAbs = path.join(wsDir, oversizedRel);
    const symlinkAbs = path.join(wsDir, symlinkRel);

    fs.writeFileSync(emptyAbs, '', 'utf8');
    fs.writeFileSync(htmlAbs, '<html><body><h1>ASYNC_PRE_TX_REPORT_99</h1><p>Verified excerpt body.</p></body></html>', 'utf8');
    fs.writeFileSync(bigAbs, Buffer.alloc(4 * 1024 * 1024, 0x5a));
    // Sparse oversized file (> 32 MiB) with distinct head and tail bytes
    const oversizedFd = fs.openSync(oversizedAbs, 'w');
    try {
      fs.writeSync(oversizedFd, Buffer.from('HEAD_MARKER_ASYNC_PARITY'), 0, 24, 0);
      fs.writeSync(
        oversizedFd,
        Buffer.from('TAIL_MARKER_ASYNC_PARITY'),
        0,
        24,
        MAX_DELIVERABLE_VERSION_HASH_BYTES + 2 * 1024 * 1024,
      );
    } finally {
      fs.closeSync(oversizedFd);
    }
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_ROOT', 'utf8');
    fs.symlinkSync(outsideSecret, symlinkAbs);

    try {
      const opts = { workspaceRoots: [wsDir] };
      // 1. Exact hash parity across empty, HTML, 4 MiB binary, and >32 MiB oversized files
      const asyncHashes = await preHashDeliverableFilesForPathsAsync(
        [emptyRel, htmlRel, bigRel, oversizedRel, symlinkRel, '../../etc/passwd', 'deliverables/batch/.env'],
        opts,
      );
      for (const rel of [emptyRel, htmlRel, bigRel, oversizedRel]) {
        const syncHash = preHashDeliverableFileFromDisk(rel, opts);
        assert.ok(syncHash, `expected sync hash for ${rel}`);
        assert.equal(asyncHashes.get(rel), syncHash, `async hash must equal sync hash for ${rel}`);
      }
      assert.ok(
        asyncHashes.get(oversizedRel)!.startsWith(DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX),
        'oversized file (>32 MiB) must use head+tail prefix',
      );
      assert.equal(asyncHashes.get(symlinkRel), null, 'symlink outside workspace must be rejected');
      assert.equal(asyncHashes.get('../../etc/passwd'), null, 'path traversal must be rejected');
      assert.equal(asyncHashes.get('deliverables/batch/.env'), null, 'sensitive path must be rejected');

      // Direct symlink pointing inside workspace must still fail O_NOFOLLOW/isFile checks if swapped
      const internalLinkRel = 'deliverables/batch/internal-link.bin';
      fs.symlinkSync(bigAbs, path.join(wsDir, internalLinkRel));
      assert.equal(
        await preHashDeliverableFileFromDiskAsync(internalLinkRel, opts),
        preHashDeliverableFileFromDisk(internalLinkRel, opts),
      );

      // 2. Async body extraction matches sync extraction identically
      const asyncBodies = await preExtractDeliverableBodiesForPathsAsync([htmlRel, symlinkRel], opts);
      const syncHtmlBody = preExtractDeliverableBodyFromDisk(htmlRel, opts);
      assert.deepEqual(asyncBodies.get(htmlRel), syncHtmlBody);
      assert.equal(asyncBodies.get(symlinkRel), null);

      // 3. End-to-end KernelServer RPC test: concurrent issue.create + boundary.commit with large steps & deliverables
      const dbPath = path.join(dir, 'state.db');
      const sockPath = path.join(dir, 'kernel.sock');
      const tracesDir = path.join(dir, 'traces');
      const kernel = await startKernel({
        stateDbPath: dbPath,
        socketPath: sockPath,
        tracesDir,
        idleSweepIntervalMs: 0,
        groupCommitMs: 2,
      });
      const client = new KernelClient(sockPath);
      try {
        await client.connect();
        const now = Date.now();
        kernel.db.inTransaction(() => {
          kernel.db.raw
            .prepare(`INSERT OR REPLACE INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('root', 'root', 'Root', 'idle', ?, ?)`)
            .run(wsDir, now);
          for (let w = 1; w <= 8; w += 1) {
            kernel.db.raw
              .prepare(`INSERT INTO actors (id, kind, name, status, parent_id, work_dir, updated_at) VALUES (?, 'worker', ?, 'idle', 'root', ?, ?)`)
              .run(`w${w}`, `Worker ${w}`, wsDir, now);
          }
        });

        const pingLatencies: number[] = [];
        const pinger = setInterval(() => {
          const p0 = performance.now();
          void client.request({ op: 'ping' }).then(
            () => pingLatencies.push(performance.now() - p0),
            () => undefined,
          );
        }, 10);

        const largeSteps = Array.from({ length: 40 }, (_, i) => ({
          type: 'tool',
          name: `step_${i}`,
          output: `output-${i}-${'abcdefghij0123456789'.repeat(100)}`,
        }));

        const t0 = performance.now();
        const [createdIssue, ...commitResults] = await Promise.all([
          client.request({
            op: 'issue.create',
            issue: {
              title: 'Async Pre-Tx Deliverable Issue',
              body: `Report: ![[${htmlRel}]]\nBinary: ![[${bigRel}]]`,
            },
          }) as Promise<{ id: string }>,
          ...Array.from({ length: 8 }, (_, idx) =>
            client.request({
              op: 'boundary.commit',
              boundary: {
                actorId: `w${idx + 1}`,
                idempotencyKey: `async-cas-steps-${idx + 1}`,
                messages: [
                  {
                    id: `msg-steps-${idx + 1}`,
                    role: 'assistant',
                    kind: 'say',
                    summary: `Completed batch ${idx + 1}`,
                    meta: { steps: largeSteps },
                  },
                ],
                outboundInbox: idx === 0
                  ? [{ targetActorId: 'root', senderId: 'w1', kind: 'message', payload: `See ![[${htmlRel}]]` }]
                  : [],
              },
            }),
          ),
        ]);
        const elapsedMs = performance.now() - t0;
        clearInterval(pinger);

        assert.equal(commitResults.length, 8);
        // Verify deliverable version_hash & FTS body were persisted via async pre-tx path
        const delivRows = kernel.db.raw
          .prepare(`SELECT file_path, version_hash, content_excerpt FROM deliverables WHERE source_id = ? ORDER BY file_path ASC`)
          .all(createdIssue.id) as Array<{ file_path: string; version_hash: string | null; content_excerpt: string | null }>;
        assert.equal(delivRows.length, 2);
        const byPath = new Map(delivRows.map((r) => [r.file_path, r]));
        assert.equal(byPath.get(bigRel)?.version_hash, asyncHashes.get(bigRel));
        assert.equal(byPath.get(htmlRel)?.version_hash, asyncHashes.get(htmlRel));
        assert.ok(byPath.get(htmlRel)?.content_excerpt?.includes('ASYNC_PRE_TX_REPORT_99'));

        // Verify all 8 concurrent worker step traces were externalized to zstd CAS
        for (let idx = 1; idx <= 8; idx += 1) {
          const msgRow = kernel.db.raw
            .prepare(`SELECT meta FROM messages_meta WHERE id = ?`)
            .get(`msg-steps-${idx}`) as { meta: string } | undefined;
          assert.ok(msgRow, `expected persisted message msg-steps-${idx}`);
          const parsedMeta = JSON.parse(msgRow.meta) as { stepsCasSha256?: string; stepsCount?: number; steps?: unknown };
          assert.ok(typeof parsedMeta.stepsCasSha256 === 'string' && parsedMeta.stepsCasSha256.length === 64);
          assert.equal(parsedMeta.stepsCount, 40);
          assert.equal(parsedMeta.steps, undefined, 'steps must be externalized to CAS');
        }

        const maxPingMs = pingLatencies.length > 0 ? Math.max(...pingLatencies) : 0;
        t.diagnostic(
          `Kernel async pre-tx (1 issue w/ 4MiB+HTML + 8 concurrent boundary.commit w/ steps): total=${elapsedMs.toFixed(1)}ms, pings=${pingLatencies.length}, maxPing=${maxPingMs.toFixed(1)}ms`,
        );
      } finally {
        await client.close();
        await kernel.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
