import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  exportWorkspace,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
} from '../../store/src/index.ts';
import {
  KernelClient,
  openKernelDb,
  restoreWorkspaceOffline,
  stageWorkspaceBackup,
  startKernel,
} from '../src/index.ts';
import { indexDeliverableInTx, indexIssueByIdInTx, indexMessageMetaInTx } from '../src/store/search-index-writer.ts';
import { restoreWorkspaceInTx } from '../src/store/workspace-restore.ts';
import { createTempEnv, seedRootActor, startTestKernel } from './helpers.ts';

async function collectExport(dbPath: string, opts?: Parameters<typeof exportWorkspace>[1]): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of exportWorkspace(dbPath, opts)) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

describe('Workspace export/restore metadata fidelity, report snapshot consistency, and WAL non-pinning', () => {
  it('preserves note temporal/supersession/pin metadata, search_temporal, search_edges, and issues.meta across export -> offline restore', async () => {
    const src = createTempEnv('leaf-i5323-src-');
    const dst = createTempEnv('leaf-i5323-dst-');
    try {
      const srcWork = path.join(src.dir, 'work');
      const dstWork = path.join(dst.dir, 'work');
      fs.mkdirSync(srcWork, { recursive: true });
      fs.mkdirSync(dstWork, { recursive: true });

      const t0 = 1_798_173_400_000;
      const tInvalid = 1_798_173_403_777;
      const srcDb = openKernelDb(src.dbPath);
      try {
        seedRootActor(srcDb, 'root', srcWork);
        srcDb.raw
          .prepare(
            `INSERT INTO actors(id, kind, name, parent_id, status, model, updated_at)
             VALUES ('w1', 'worker', 'Worker One', 'root', 'idle', 'mock/test', ?)`,
          )
          .run(t0);

        const issue1Meta = JSON.stringify({
          specState: 'agreed',
          bodyUpdatedAt: t0 + 500,
          decidedBy: 'user',
          note: 'note1',
          stage: 'verifying',
          result: 'Completed spec alignment',
        });
        srcDb.raw
          .prepare(
            `INSERT INTO issues(id, num, title, body, status, priority, created_by, created_at, updated_at, owner_exposed_at, meta)
             VALUES ('I1', 1, 'Spec issue', 'Tracks canonical spec note1', 'doing', 1, 'root', ?, ?, ?, ?),
                    ('I2', 2, 'Secondary issue', 'Follow-up referencing I1', 'todo', 2, 'root', ?, ?, NULL, '{}')`,
          )
          .run(t0, t0 + 600, t0 + 600, issue1Meta, t0 + 100, t0 + 100);

        const note1Meta = JSON.stringify({
          content: 'CANONICALALPHA active rule',
          topic: 'Canonical Alpha',
          topicSource: 'explicit',
          scope: 'global',
          systemPin: true,
          pinnedBy: 'w1',
          pinnedAt: t0 + 1000,
          validAt: t0 + 1000,
          sources: ['I1', 'note2'],
        });
        const note2Meta = JSON.stringify({
          content: 'DEPRECATEDOMEGA retired rule',
          topic: 'Legacy Omega',
          topicSource: 'derived',
          scope: 'global',
          systemPin: false,
          pinnedBy: 'root',
          pinnedAt: t0,
          unpinnedBy: 'root',
          unpinnedAt: tInvalid,
          unpinReason: 'superseded by note1',
          validAt: t0,
          invalidAt: tInvalid,
          supersededBy: 'note1',
          supersededAt: tInvalid,
          sources: ['I2'],
        });

        const insMsg = srcDb.raw.prepare(
          `INSERT INTO messages_meta(id, actor_id, turn_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', NULL, 'system', 'note', ?, ?, ?)`,
        );
        const r1 = insMsg.run('note1', 'CANONICALALPHA active rule', t0 + 1000, note1Meta);
        const r2 = insMsg.run('note2', 'DEPRECATEDOMEGA retired rule', t0, note2Meta);

        indexMessageMetaInTx(srcDb.raw, {
          rowid: Number(r1.lastInsertRowid),
          id: 'note1',
          role: 'system',
          kind: 'note',
          actorId: 'root',
          summary: 'CANONICALALPHA active rule',
          meta: note1Meta,
          isNew: true,
        });
        indexMessageMetaInTx(srcDb.raw, {
          rowid: Number(r2.lastInsertRowid),
          id: 'note2',
          role: 'system',
          kind: 'note',
          actorId: 'root',
          summary: 'DEPRECATEDOMEGA retired rule',
          meta: note2Meta,
          isNew: true,
        });
        indexIssueByIdInTx(srcDb.raw, 'I1');
        indexIssueByIdInTx(srcDb.raw, 'I2');

        const srcEdges = srcDb.raw
          .prepare(
            `SELECT src_kind, src_id, dst_kind, dst_id, edge_type
             FROM search_edges
             ORDER BY src_kind, src_id, dst_kind, dst_id, edge_type`,
          )
          .all() as Array<Record<string, string>>;
        assert.ok(srcEdges.some((e) => e.edge_type === 'supersedes' && e.src_id === 'note1' && e.dst_id === 'note2'));
        assert.ok(srcEdges.some((e) => e.edge_type === 'mentions_issue' && e.src_id === 'note1' && e.dst_id === 'I1'));
        assert.ok(srcEdges.some((e) => e.edge_type === 'mentions_note' && e.src_id === 'note1' && e.dst_id === 'note2'));
        assert.ok(srcEdges.some((e) => e.edge_type === 'mentions_note' && e.src_id === 'I1' && e.dst_id === 'note1'));

        const exported = await collectExport(src.dbPath, {
          includeAttachments: true,
          uploadsDir: path.join(src.dir, 'uploads'),
          attachmentsDir: path.join(src.dir, 'attachments'),
        });

        // Stage & restore offline into an empty destination workspace
        await stageWorkspaceBackup(
          dst.dbPath,
          Readable.from([exported]),
          async (target) =>
            restoreWorkspaceOffline(
              {
                ...target,
                uploadsDir: path.join(dst.dir, 'uploads'),
                attachmentsDir: path.join(dst.dir, 'attachments'),
              },
              dstWork,
            ),
        );

        const dstDb = openKernelDb(dst.dbPath);
        try {
          // 1. Verify issues.meta fields survived restore
          const restoredI1 = dstDb.raw.prepare(`SELECT meta FROM issues WHERE id = 'I1'`).get() as { meta: string };
          const restoredI1Meta = JSON.parse(restoredI1.meta) as Record<string, unknown>;
          assert.equal(restoredI1Meta.specState, 'agreed');
          assert.equal(restoredI1Meta.bodyUpdatedAt, t0 + 500);
          assert.equal(restoredI1Meta.decidedBy, 'user');
          assert.equal(restoredI1Meta.note, 'note1');
          assert.equal(restoredI1Meta.stage, 'verifying');
          assert.equal(restoredI1Meta.result, 'Completed spec alignment');

          // 2. Verify messages_meta.meta fields survived restore for both note1 and note2
          const n1Row = dstDb.raw.prepare(`SELECT meta FROM messages_meta WHERE id = 'note1'`).get() as { meta: string };
          const n1Meta = JSON.parse(n1Row.meta) as Record<string, unknown>;
          assert.equal(n1Meta.systemPin, true);
          assert.equal(n1Meta.pinnedBy, 'w1');
          assert.equal(n1Meta.pinnedAt, t0 + 1000);
          assert.equal(n1Meta.validAt, t0 + 1000);
          assert.equal(n1Meta.topicSource, 'explicit');
          assert.deepEqual(n1Meta.sources, ['I1', 'note2']);

          const n2Row = dstDb.raw.prepare(`SELECT meta FROM messages_meta WHERE id = 'note2'`).get() as { meta: string };
          const n2Meta = JSON.parse(n2Row.meta) as Record<string, unknown>;
          assert.equal(n2Meta.systemPin, false);
          assert.equal(n2Meta.pinnedBy, 'root');
          assert.equal(n2Meta.pinnedAt, t0);
          assert.equal(n2Meta.unpinnedBy, 'root');
          assert.equal(n2Meta.unpinnedAt, tInvalid);
          assert.equal(n2Meta.unpinReason, 'superseded by note1');
          assert.equal(n2Meta.validAt, t0);
          assert.equal(n2Meta.invalidAt, tInvalid);
          assert.equal(n2Meta.supersededBy, 'note1');
          assert.equal(n2Meta.supersededAt, tInvalid);
          assert.deepEqual(n2Meta.sources, ['I2']);

          // 3. Verify search_temporal & default search exclude superseded note2
          const n2Temporal = dstDb.raw
            .prepare(`SELECT valid_at, invalid_at FROM search_temporal WHERE entity_kind = 'note' AND entity_id = 'note2'`)
            .get() as { valid_at: number; invalid_at: number | null } | undefined;
          assert.equal(n2Temporal?.valid_at, t0);
          assert.equal(n2Temporal?.invalid_at, tInvalid);

          const storeCtx = new ReadOnlyStoreContext({ dbPath: dst.dbPath, tracesDir: dst.tracesDir });
          try {
            const queries = new SearchReadOnlyQueries(storeCtx);
            const obsoleteSearch = queries.search('DEPRECATEDOMEGA', 10, 'all');
            assert.equal(
              obsoleteSearch.hits.some((h) => h.id === 'note2'),
              false,
              'superseded note2 must NOT resurrect in default search',
            );
            assert.equal(
              obsoleteSearch.hits.some((h) => h.id === 'note1'),
              true,
              'rebuilt supersedes edge should surface active replacement note1 instead of invalidated note2',
            );
            const obsoleteFixed = queries.search('DEPRECATEDOMEGA', 10, 'messages', { fixed: true });
            assert.equal(obsoleteFixed.hits.length, 0, 'invalidated note2 must return 0 direct hits');
            const activeSearch = queries.search('CANONICALALPHA', 10, 'all');
            assert.equal(activeSearch.hits[0]?.id, 'note1');
            assert.equal(activeSearch.hits.some((h) => h.id === 'note2'), false);
          } finally {
            storeCtx.close();
          }

          // 4. Verify search_edges exact parity with source workspace
          const dstEdges = dstDb.raw
            .prepare(
              `SELECT src_kind, src_id, dst_kind, dst_id, edge_type
               FROM search_edges
               ORDER BY src_kind, src_id, dst_kind, dst_id, edge_type`,
            )
            .all() as Array<Record<string, string>>;
          assert.deepEqual(dstEdges, srcEdges);
        } finally {
          dstDb.close();
        }

        // 5. Verify w1 retains unpin authority over note1 (pinnedBy='w1') on live KernelServer
        const k = await startTestKernel({
          dir: dst.dir,
          serverOptions: { disableTimers: true, logStream: { write: () => {} } },
        });
        try {
          const unpinRes = await k.client.request<{ unpinned: boolean; id: string }>({
            op: 'note.unpin',
            noteId: 'note1',
            actorId: 'w1',
            callerActorId: 'w1',
          });
          assert.equal(unpinRes.unpinned, true);
          assert.equal(unpinRes.id, 'note1');
        } finally {
          await k.cleanup();
        }
      } finally {
        srcDb.close();
      }
    } finally {
      fs.rmSync(src.dir, { recursive: true, force: true });
      fs.rmSync(dst.dir, { recursive: true, force: true });
    }
  });

  it('detects mid-export reportFiles overwrite tearing via snapshot hash, sets attachmentsComplete=false, and triggers onIncomplete', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5323-tear-'));
    try {
      const dbPath = path.join(dir, 'state.db');
      const db = openKernelDb(dbPath);
      try {
        seedRootActor(db, 'root', dir);
        const reportDir = path.join(dir, 'deliverables', 'I1');
        fs.mkdirSync(reportDir, { recursive: true });
        const reportFile = path.join(reportDir, 'report.html');
        const originalHtml = '<!doctype html><html><body><h1>EXPORT_DELIV_HTML_1</h1></body></html>';
        fs.writeFileSync(reportFile, originalHtml, 'utf8');

        // Make issues body large enough (>64 KiB) so streaming yields chunks before reportFiles
        const paddedBody = `![[deliverables/I1/report.html]]\n${'A'.repeat(140_000)}`;
        db.raw
          .prepare(
            `INSERT INTO issues(id, num, title, body, status, priority, created_by, created_at, updated_at)
             VALUES ('I1', 1, 'Torn report check', ?, 'doing', 1, 'root', 100, 100)`,
          )
          .run(paddedBody);
        const insDeliv = db.raw.prepare(
          `INSERT INTO deliverables(
             source_kind, source_id, file_n, file_path, file_name, file_format, file_role,
             message_id, from_actor, at, from_feed, title, removed_from_source, content_mtime, content_hash, content_excerpt
           ) VALUES ('issue', 'I1', 1, 'deliverables/I1/report.html', 'report.html', 'html', 'deliverable',
                     'body:I1', 'root', 100, 0, 'Report', 0, 100, 'abc123', 'EXPORT_DELIV_HTML_1')`,
        );
        const delivRes = insDeliv.run();
        indexDeliverableInTx(db.raw, {
          rowid: Number(delivRes.lastInsertRowid),
          sourceKind: 'issue',
          sourceId: 'I1',
          fileN: 1,
          filePath: 'deliverables/I1/report.html',
          fileName: 'report.html',
          fromActor: 'root',
          title: 'Report',
          preExtractedBody: null,
        });

        let incompleteFired = false;
        let mutated = false;
        const chunks: Buffer[] = [];
        for await (const chunk of exportWorkspace(dbPath, {
          includeAttachments: true,
          uploadsDir: path.join(dir, 'uploads'),
          attachmentsDir: path.join(dir, 'attachments'),
          onIncomplete: () => {
            incompleteFired = true;
          },
        })) {
          chunks.push(chunk);
          if (!mutated) {
            mutated = true;
            // Overwrite report.html in-place mid-export while consumer is draining issues chunks
            fs.writeFileSync(
              reportFile,
              '<!doctype html><html><body><h1>MUTATED_MID_EXPORT_CONTENT</h1></body></html>',
              'utf8',
            );
          }
        }

        assert.equal(mutated, true);
        assert.equal(incompleteFired, true, 'onIncomplete must fire when reportFiles changed mid-export');
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          attachmentsComplete: boolean;
          deliverables: Array<{ file_path: string; content_excerpt: string }>;
          reportFiles: Array<{ path: string; omitted?: string; base64?: string }>;
        };
        assert.equal(parsed.attachmentsComplete, false, 'attachmentsComplete must be false on torn report');
        assert.equal(parsed.deliverables[0]?.content_excerpt, 'EXPORT_DELIV_HTML_1');
        const rep = parsed.reportFiles.find((r) => r.path === 'deliverables/I1/report.html');
        assert.equal(rep?.omitted, 'changed');
        assert.equal(rep?.base64, undefined, 'torn mutated bytes must never be embedded');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases SQLite read transaction before streaming chunks so slow consumers do not pin WAL checkpoints on 11,100 rows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5323-wal-'));
    try {
      const dbPath = path.join(dir, 'state.db');
      const db = openKernelDb(dbPath, { walAutoCheckpoint: 0 });
      try {
        seedRootActor(db, 'root', dir);
        db.inTransaction(() => {
          const ins = db.raw.prepare(
            `INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, 'root', 'assistant', 'message', ?, ?, '{}')`,
          );
          for (let i = 1; i <= 11_100; i += 1) {
            ins.run(`m-${i}`, `Row payload ${i} ${'x'.repeat(80)}`, 1000 + i);
          }
        });
        db.checkpoint('TRUNCATE');

        const iter = exportWorkspace(dbPath);
        const first = await iter.next();
        assert.equal(first.done, false);
        assert.ok(first.value.length <= 65536);

        // Simulate a slow consumer paused after chunk 1 while 300 concurrent pinned-note writes + WAL checkpoints run
        const insPin = db.raw.prepare(
          `INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'system', 'note', 'wal', ?, ?)`,
        );
        for (let i = 1; i <= 300; i += 1) {
          insPin.run(
            `note-concurrent-${i}`,
            20_000 + i,
            JSON.stringify({
              systemPin: true,
              scope: 'global',
              topic: 'wal',
              content: `concurrent write ${i} ${'y'.repeat(1024)}`,
            }),
          );
        }

        const passive = db.checkpoint('PASSIVE');
        assert.equal(passive.busy, 0, 'PASSIVE checkpoint must not be blocked while slow consumer drains export');
        assert.equal(
          passive.checkpointed,
          passive.log,
          `PASSIVE checkpoint must reclaim all WAL frames (log=${passive.log}, checkpointed=${passive.checkpointed})`,
        );
        const truncate = db.checkpoint('TRUNCATE');
        assert.equal(truncate.busy, 0, 'TRUNCATE checkpoint must succeed (busy=0) during slow export consumption');

        const chunks: Buffer[] = [first.value];
        for await (const chunk of iter) {
          assert.ok(chunk.length <= 65536);
          chunks.push(chunk);
        }
        const exported = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages: Array<{ id: string }>;
          memories?: Array<{ id: string }>;
        };
        assert.equal(exported.messages.length, 11_100, 'snapshot must remain point-in-time consistent before concurrent writes');
        assert.equal(exported.memories, undefined);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('workspace restore timer rehydration and per-instance storage isolation', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');

  function attachmentBytes(data: Buffer) {
    return {
      size: data.length,
      base64: data.toString('base64'),
      sha256: createHash('sha256').update(data).digest('hex'),
    };
  }

  function makeWorkspace(prefix: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const dbPath = path.join(dir, 'state.db');
    return { dir, dbPath };
  }

  async function restoreBackup(
    dbPath: string,
    backup: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) {
    const db = openKernelDb(dbPath);
    try {
      return await stageWorkspaceBackup(
        dbPath,
        [Buffer.from(JSON.stringify(backup))],
        async (target) => {
          const outcome = db.inTransaction(() =>
            restoreWorkspaceInTx(db, { ...target, ...extra }, () => {}),
          );
          outcome.publish?.();
          return { issues: outcome.issues, messages: outcome.messages };
        },
      );
    } finally {
      db.close();
    }
  }

  test('restore keeps future timers and closed manual unread state', async (t) => {
    const { dir, dbPath } = makeWorkspace('leaf-restore-timers-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const db = openKernelDb(dbPath);
    seedRootActor(db, 'root', path.join(dir, 'work'));
    db.raw.exec(`
      INSERT INTO actors (id, kind, name, parent_id, issue_id, status, updated_at)
      VALUES ('candidate', 'worker', 'candidate', 'root', 'I1', 'idle', 1);
    `);
    // These additive attribution tables are intentionally outside the restore
    // history manifest. Seed a row with FK checks briefly disabled so the
    // restore clear pass must remove it without making the destination non-empty.
    db.raw.exec(`PRAGMA foreign_keys = OFF;
      INSERT INTO issue_draft_authors (issue_id, file_path, actor_id)
      VALUES ('I1', 'deliverables/I1/old.md', 'candidate');
      PRAGMA foreign_keys = ON;`);
    db.close();

    const deliverAt = Date.now() + 60 * 60 * 1000;
    const backup = {
      version: 1,
      exportedAt: new Date().toISOString(),
      issues: [{
        id: 'I2', num: 2, title: 'closed unread', body: 'saved', status: 'done', priority: 1,
        assignee_id: null, parent_id: null, created_by: 'root',
        created_at: 1, updated_at: 2, owner_exposed_at: 2, owner_signal: 'quiet',
        notify_at: 0, defer_until: null,
      }],
      ownerIssueState: [{
        issue_id: 'I2', last_read_seq: 0, last_read_at: 0, manual_unread: 1, starred: 0, updated_at: 3,
      }],
      closeEvents: [],
      dependencies: [],
      inbox: [{
        seq: 3, target_actor_id: 'user', sender_id: 'root', kind: 'message', ref_id: null,
        created_at: Date.now(), deliver_at: deliverAt, drained_at: null, text: 'future reminder',
      }],
      messages: [],
    };

    await restoreBackup(dbPath, backup);
    const restored = openKernelDb(dbPath);
    try {
      assert.equal(restored.raw.prepare('SELECT count(*) AS n FROM issue_draft_authors').get()?.n, 0);
      assert.equal(restored.raw.prepare('PRAGMA foreign_key_check').all().length, 0);
      const timer = restored.raw.prepare(
        'SELECT deliver_at, drained_at, delivered_at, console_seen_at FROM inbox WHERE seq = 3',
      ).get() as Record<string, number | null>;
      assert.equal(timer.deliver_at, deliverAt);
      assert.equal(timer.drained_at, null);
      assert.equal(timer.delivered_at, null);
      assert.equal(timer.console_seen_at, null);

      const issue = restored.raw.prepare('SELECT status, meta FROM issues WHERE id = ?').get('I2') as
        | { status: string; meta: string }
        | undefined;
      assert.equal(issue?.status, 'done');
      assert.equal(JSON.parse(issue!.meta).closedManualUnread, true);

      const visibleTimer = restored.raw.prepare(`
        SELECT 1 FROM inbox
        WHERE seq = 3 AND drained_at IS NULL AND delivered_at IS NULL
          AND deliver_at > created_at AND deliver_at > ?
      `).get(Date.now());
      assert.ok(visibleTimer, 'future timer remains eligible for /api/timers');
    } finally {
      restored.close();
    }
  });

  test('online restore rehydrates and fires a future inbox timer', async (t) => {
    const { dir, dbPath } = makeWorkspace('leaf-restore-online-');
    const socketPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const kernel = await startKernel({
      stateDbPath: dbPath,
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(socketPath);
    await client.connect();
    t.after(async () => {
      await client.close().catch(() => {});
      await kernel.stop().catch(() => {});
    });

    const deliverAt = Date.now() + 2_000;
    const backup = {
      version: 1,
      exportedAt: new Date().toISOString(),
      issues: [], closeEvents: [], dependencies: [], inbox: [{
        seq: 3, target_actor_id: 'user', sender_id: 'root', kind: 'message', ref_id: null,
        created_at: Date.now(), deliver_at: deliverAt, drained_at: null, text: 'online reminder',
      }],
      messages: [],
    };
    await stageWorkspaceBackup(
      dbPath,
      [Buffer.from(JSON.stringify(backup))],
      async (target) => client.request({ op: 'history.restore', target }),
    );

    assert.equal(kernel.server.timers.getMetrics().armedInboxTimers, 1);
    await sleep(Math.max(0, deliverAt - Date.now() + 500));
    const row = kernel.db.raw.prepare(
      'SELECT delivered_at, drained_at FROM inbox WHERE seq = 3',
    ).get() as { delivered_at: number | null; drained_at: number | null } | undefined;
    assert.ok(row && row.delivered_at !== null, 'restored timer fired in the running Kernel');
    assert.equal(row?.drained_at, null);
  });

  test('explicit Kernel instance owns startup cleanup, reset, and restore storage', async (t) => {
    const root = makeWorkspace('leaf-instance-dirs-');
    const ambient = path.join(root.dir, 'ambient-a');
    const instance = path.join(root.dir, 'instance-b');
    const ambientDb = path.join(ambient, 'state.db');
    const ambientUploads = path.join(ambient, 'uploads');
    const ambientAttachments = path.join(ambient, 'attachments');
    const instanceDb = path.join(instance, 'state.db');
    const instanceUploads = path.join(instance, 'uploads');
    const instanceAttachments = path.join(instance, 'attachments');
    const socketPath = path.join(instance, 'kernel.sock');
    const tracesDir = path.join(instance, 'traces');
    fs.mkdirSync(path.join(ambientUploads, 'files'), { recursive: true });
    fs.mkdirSync(ambientAttachments, { recursive: true });
    fs.mkdirSync(path.join(instanceUploads, 'files'), { recursive: true });
    fs.mkdirSync(instanceAttachments, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(path.join(ambientUploads, 'files', 'ambient.txt'), 'ambient');
    fs.writeFileSync(path.join(ambientAttachments, 'ambient.png'), png);
    fs.mkdirSync(path.join(ambientUploads, '.delete-prev', 'files'), { recursive: true });
    fs.mkdirSync(path.join(ambientAttachments, '.delete-prev'), { recursive: true });
    fs.writeFileSync(path.join(ambientUploads, '.delete-prev', 'files', 'stale.txt'), 'ambient stale');
    fs.writeFileSync(path.join(ambientAttachments, '.delete-prev', 'stale.png'), png);
    fs.mkdirSync(path.join(instanceUploads, '.delete-prev', 'files'), { recursive: true });
    fs.mkdirSync(path.join(instanceAttachments, '.delete-prev'), { recursive: true });
    fs.writeFileSync(path.join(instanceUploads, '.delete-prev', 'files', 'stale.txt'), 'instance stale');
    fs.writeFileSync(path.join(instanceAttachments, '.delete-prev', 'stale.png'), png);
    t.after(() => fs.rmSync(root.dir, { recursive: true, force: true }));

    const env = {
      ...process.env,
      LEAF_STATE_DB: ambientDb,
      LEAF_DATA_DIR: ambient,
      LEAF_UPLOADS_DIR: ambientUploads,
      LEAF_ATTACHMENTS_DIR: ambientAttachments,
      LEAF_TRACES_DIR: path.join(ambient, 'traces'),
    };
    const kernel = await startKernel(
      {
        stateDbPath: instanceDb,
        bootstrapDataDir: instance,
        socketPath,
        tracesDir,
        disableTimers: true,
      },
      env,
    );
    const client = new KernelClient(socketPath);
    await client.connect();
    t.after(async () => {
      await client.close().catch(() => {});
      await kernel.stop().catch(() => {});
    });

    // Startup reconciliation must inspect B. A's stale staging is untouched.
    assert.equal(fs.existsSync(path.join(ambientUploads, '.delete-prev', 'files', 'stale.txt')), true);
    assert.equal(fs.existsSync(path.join(ambientAttachments, '.delete-prev', 'stale.png')), true);
    assert.equal(fs.existsSync(path.join(instanceUploads, '.delete-prev')), false);
    assert.equal(fs.existsSync(path.join(instanceAttachments, '.delete-prev')), false);

    fs.writeFileSync(path.join(ambientUploads, 'files', 'ambient-reset.txt'), 'keep ambient');
    fs.writeFileSync(path.join(ambientAttachments, 'ambient-reset.png'), png);
    fs.writeFileSync(path.join(instanceUploads, 'files', 'instance-reset.txt'), 'remove instance');
    fs.writeFileSync(path.join(instanceAttachments, 'instance-reset.png'), png);
    await client.request({ op: 'history.reset', target: { workspace: instanceDb, confirm: true } });
    assert.equal(fs.existsSync(path.join(ambientUploads, 'files', 'ambient-reset.txt')), true);
    assert.equal(fs.existsSync(path.join(ambientAttachments, 'ambient-reset.png')), true);
    assert.equal(fs.existsSync(path.join(instanceUploads, 'files', 'instance-reset.txt')), false);
    assert.equal(fs.existsSync(path.join(instanceAttachments, 'instance-reset.png')), false);

    const upload = Buffer.from('instance upload');
    const backup = {
      version: 3,
      exportedAt: new Date().toISOString(),
      issues: [], closeEvents: [], dependencies: [], inbox: [], messages: [],
      ownerIssueState: [], deliverables: [], reportFiles: [], attachmentsComplete: true,
      attachments: [
        { url: '/api/files/instance-file', name: 'instance.txt', ...attachmentBytes(upload) },
        { url: '/api/attachments/instance.png', name: 'instance.png', ...attachmentBytes(png) },
      ],
    };
    await stageWorkspaceBackup(
      instanceDb,
      [Buffer.from(JSON.stringify(backup))],
      async (target) => client.request({ op: 'history.restore', target }),
    );
    assert.equal(fs.existsSync(path.join(ambientUploads, 'files', 'instance-file.bin')), false);
    assert.equal(fs.existsSync(path.join(ambientAttachments, 'instance.png')), false);
    assert.equal(fs.existsSync(path.join(instanceUploads, 'files', 'instance-file.bin')), true);
    assert.equal(fs.existsSync(path.join(instanceAttachments, 'instance.png')), true);
  });
});
