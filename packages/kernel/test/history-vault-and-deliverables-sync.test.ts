// Domain contract suite: deliverables sync/backfill split & link extractor parity,
// multi-command ctx sql step friction attribution, and permanent issue history deletion
// (deliverables cleanup & atomic spend transfer).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  GroupCommitQueue,
  KernelServer,
  openKernelDb,
  queryRootCapacitySnapshot,
} from '../src/index.ts';
import { queryOwnerLeftRail } from '../../store/src/index.ts';
import { extractStepFrictionRecord } from '../src/protocol/handlers/step-friction.ts';
import { deleteHistory, resetWorkspaceHistory } from '../src/protocol/handlers/history.ts';
import * as deliverablesBackfill from '../src/store/deliverables-backfill.ts';
import * as deliverablesSync from '../src/store/deliverables-sync.ts';
import { reconcileCanonicalSchema } from '../src/store/migrations.ts';
import { isIndexableDeliverablePath } from '../src/store/search-index-writer.ts';
import { makeTmpDir, openTempKernelDb } from './helpers.ts';

describe('Deliverables sync/backfill split & extractor parity', () => {
  it('re-exports hot sync symbols identically from deliverables-backfill.ts and preserves end-to-end sync + heal behavior', () => {
    assert.strictEqual(deliverablesBackfill.stripCodeFromMarkdown, deliverablesSync.stripCodeFromMarkdown);
    assert.strictEqual(deliverablesBackfill.extractEmbeddedIssueIds, deliverablesSync.extractEmbeddedIssueIds);
    assert.strictEqual(deliverablesBackfill.isIssueHumanExposed, deliverablesSync.isIssueHumanExposed);
    assert.strictEqual(
      deliverablesBackfill.latchIssueFrontStageDeliverablesExposedInTx,
      deliverablesSync.latchIssueFrontStageDeliverablesExposedInTx,
    );
    assert.strictEqual(deliverablesBackfill.syncIssueDeliverablesInTx, deliverablesSync.syncIssueDeliverablesInTx);
    assert.strictEqual(deliverablesBackfill.syncInboxDeliverablesInTx, deliverablesSync.syncInboxDeliverablesInTx);

    const tmp = openTempKernelDb('leaf-deliv-split-');
    const now = Date.now();
    try {
      tmp.db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, assignee_id, created_at, updated_at, meta)
           VALUES ('I647', 647, 'Split verification', 'See [[deliver/spec.md]]', 'doing', 'agent1', ?, ?, '{}')`,
        )
        .run(now, now);

      const synced = deliverablesSync.syncIssueDeliverablesInTx(tmp.db.raw, {
        id: 'I647',
        title: 'Split verification',
        body: 'See [[deliver/spec.md]]',
        projectId: 'proj1',
        assigneeId: 'agent1',
        updatedAt: now,
        meta: {},
      });
      assert.equal(synced, 1);

      const beforeLatch = tmp.db.raw
        .prepare(`SELECT human_exposed_at FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I647'`)
        .get() as { human_exposed_at: number | null };
      assert.equal(beforeLatch.human_exposed_at, null);

      deliverablesSync.syncInboxDeliverablesInTx(tmp.db.raw, {
        seq: 1,
        senderId: 'agent1',
        targetActorId: 'user',
        kind: 'message',
        refId: null,
        text: 'Ready for review: ![[I647]]',
        createdAt: now + 1000,
      });

      const afterLatch = tmp.db.raw
        .prepare(`SELECT human_exposed_at FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I647'`)
        .get() as { human_exposed_at: number | null };
      assert.equal(afterLatch.human_exposed_at, now + 1000);
    } finally {
      tmp.cleanup();
    }
  });

  it('extractLinks promotes earlier [[p]] link to embed when ![[p]] appears later for same canonical path', () => {
    const syntaxOnlyOpts = { requireExistingLocalPath: false } as const;
    const exact = deliverablesSync.extractLinks(
      'Inline mention [[/ws/deliver/report.md]] and later embed ![[/ws/deliver/report.md]]',
      syntaxOnlyOpts,
    );
    assert.equal(exact.length, 1);
    assert.equal(exact[0]!.path, '/ws/deliver/report.md');
    assert.equal(exact[0]!.role, 'embed');

    const canon = deliverablesSync.extractLinks(
      [
        'Ref [[/workspace/LeafAgent/deliver/../deliver/design.html|Draft]]',
        'Embed ![[~/LeafAgent/deliver/design.html#top]]',
        'Rel link [[./docs/plan.md]] then ![[docs/plan.md]]',
      ].join('\n'),
      syntaxOnlyOpts,
    );
    assert.equal(canon.length, 2);
    assert.equal(canon[0]!.role, 'embed');
    assert.equal(canon[1]!.role, 'embed');

    const noDowngrade = deliverablesSync.extractLinks(
      '![[/ws/deliver/a.md]] and [[/ws/deliver/a.md]] plus [[/ws/deliver/b.md]] and [[/ws/deliver/b.md]]',
      syntaxOnlyOpts,
    );
    assert.equal(noDowngrade.length, 2);
    assert.equal(noDowngrade[0]!.role, 'embed');
    assert.equal(noDowngrade[1]!.role, 'link');

    const cross = deliverablesSync.extractIssueLinks(
      'See [[/ws/deliver/out.html]]',
      { result: 'Final: ![[/ws/deliver/out.html]]' },
      syntaxOnlyOpts,
    );
    assert.equal(cross.length, 1);
    assert.equal(cross[0]!.role, 'embed');

    const tmp = openTempKernelDb('leaf-deliv-extract-');
    const now = Date.now();
    try {
      deliverablesSync.syncIssueDeliverablesInTx(
        tmp.db.raw,
        {
          id: 'I9100',
          title: 'Link promotion DB test',
          body: 'First [[/ws/deliver/doc.html]] then ![[/ws/deliver/doc.html]]',
          projectId: null,
          updatedAt: now,
          meta: {},
        },
        undefined,
        syntaxOnlyOpts,
      );
      const issueRows = tmp.db.raw
        .prepare(`SELECT file_path, file_role FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I9100'`)
        .all() as Array<{ file_path: string; file_role: string }>;
      assert.equal(issueRows.length, 1);
      assert.equal(issueRows[0]!.file_role, 'embed');

      deliverablesSync.syncInboxDeliverablesInTx(
        tmp.db.raw,
        {
          seq: 1,
          senderId: 'agent1',
          targetActorId: 'user',
          kind: 'issue_say',
          refId: 'I9100',
          text: 'Mention [[/ws/deliver/comment.md]] and embed ![[/ws/deliver/comment.md]]',
          createdAt: now,
        },
        undefined,
        syntaxOnlyOpts,
      );
      const commentRows = tmp.db.raw
        .prepare(
          `SELECT file_path, file_role FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I9100' AND message_id = 'inbox:1'`,
        )
        .all() as Array<{ file_path: string; file_role: string }>;
      assert.equal(commentRows.length, 1);
      assert.equal(commentRows[0]!.file_role, 'embed');
    } finally {
      tmp.cleanup();
    }
  });

  it('attributes candidate drafts when publication switches between absolute, relative, and local-host paths', () => {
    const tmp = openTempKernelDb('leaf-deliv-attribution-');
    const now = Date.now();
    try {
      tmp.db.raw.exec(`
        INSERT INTO actors (id, kind, name, parent_id, issue_id, status, updated_at)
        VALUES ('root', 'root', 'root', NULL, NULL, 'idle', ${now}),
               ('cand', 'worker', 'candidate', 'root', 'I900', 'idle', ${now}),
               ('cand2', 'worker', 'candidate 2', 'root', 'I900', 'idle', ${now});
        INSERT INTO issues (id, num, title, body, status, assignee_id, created_at, updated_at, meta)
        VALUES ('I900', 900, 'Attribution', '', 'doing', 'cand', ${now}, ${now}, '{}');
        INSERT INTO actor_issue_sessions (actor_id, issue_id, role, created_at)
        VALUES ('cand', 'I900', 'candidate', ${now}),
               ('cand2', 'I900', 'candidate', ${now});
      `);
      const abs = '/workspace/LeafAgent/deliverables/I900/report.md';
      deliverablesSync.syncInboxDeliverablesInTx(
        tmp.db.raw,
        {
          seq: 1,
          senderId: 'cand',
          targetActorId: 'root',
          kind: 'message',
          refId: null,
          text: `Draft: [[${abs}]]`,
          createdAt: now,
          rootId: 'root',
        },
        undefined,
        { requireExistingLocalPath: false },
      );
      deliverablesSync.syncInboxDeliverablesInTx(
        tmp.db.raw,
        {
          seq: 2,
          senderId: 'cand2',
          targetActorId: 'root',
          kind: 'message',
          refId: null,
          text: 'Replacement: [[deliverables/I900/report.md]]',
          createdAt: now + 1,
          rootId: 'root',
        },
        undefined,
        { requireExistingLocalPath: false },
      );
      for (const [seq, filePath] of [
        [3, 'deliverables/I900/report.md'],
        [4, 'local:~/LeafAgent/deliverables/I900/report.md'],
      ] as const) {
        deliverablesSync.syncInboxDeliverablesInTx(
          tmp.db.raw,
          {
            seq,
            senderId: 'root',
            targetActorId: 'user',
            kind: 'issue_say',
            refId: 'I900',
            text: `Published: [[${filePath}]]`,
            createdAt: now + seq,
            rootId: 'root',
          },
          undefined,
          { requireExistingLocalPath: false },
        );
      }
      const rows = tmp.db.raw
        .prepare(
          `SELECT file_path, produced_by_actor_id FROM deliverables
           WHERE source_kind = 'issue' AND source_id = 'I900'
           ORDER BY rowid`,
        )
        .all() as Array<{ file_path: string; produced_by_actor_id: string | null }>;
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((row) => row.produced_by_actor_id), ['cand2', 'cand2']);
    } finally {
      tmp.cleanup();
    }
  });

  it('replaces a legacy exact-match republish trigger during schema reconciliation', () => {
    const tmp = openTempKernelDb('leaf-deliv-trigger-upgrade-');
    try {
      tmp.db.raw.exec(`
        DROP TRIGGER IF EXISTS issue_draft_republish;
        CREATE TRIGGER issue_draft_republish AFTER UPDATE OF from_actor ON deliverables
        WHEN NEW.source_kind = 'issue' AND NEW.from_actor IN (SELECT id FROM actors WHERE kind='root') BEGIN
          UPDATE deliverables SET produced_by_actor_id = (SELECT actor_id FROM issue_draft_authors
            WHERE issue_id = NEW.source_id AND file_path = NEW.file_path)
          WHERE rowid = NEW.rowid AND EXISTS (SELECT 1 FROM issue_draft_authors
            WHERE issue_id = NEW.source_id AND file_path = NEW.file_path);
        END;
      `);
      reconcileCanonicalSchema(tmp.db.raw);
      const trigger = tmp.db.raw
        .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='issue_draft_republish'")
        .get() as { sql?: string } | undefined;
      assert.match(trigger?.sql ?? '', /instr\(lower\(file_path\), '\/deliverables\/'\)/);
    } finally {
      tmp.cleanup();
    }
  });

  it('canonicalizeDeliverableLinkKey strips #fragment/?query, supports aliases, and preserves os.homedir() parity', () => {
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('/workspace/LeafAgent/deliver/report.md#L1-L20'),
      'local:~/LeafAgent/deliver/report.md',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('/workspace/LeafAgent/deliver/report.md#sec/sub/../end'),
      'local:~/LeafAgent/deliver/report.md',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('/workspace/LeafAgent/deliver/report.md?v=2&dir=a/../b#L10'),
      'local:~/LeafAgent/deliver/report.md',
    );
    const qPromoted = deliverablesSync.extractLinks(
      'Link [[/ws/deliver/q.md?v=1]] then embed ![[/ws/deliver/q.md]]',
      { requireExistingLocalPath: false },
    );
    assert.equal(qPromoted.length, 1);
    assert.equal(qPromoted[0]!.path, '/ws/deliver/q.md');
    assert.equal(qPromoted[0]!.format, 'md');
    assert.equal(qPromoted[0]!.role, 'embed');

    const homeNonLeaf = path.posix.join(os.homedir().replaceAll('\\', '/'), 'non-leaf-dir', 'doc.md');
    assert.equal(deliverablesSync.canonicalizeDeliverableLinkKey(homeNonLeaf), path.posix.normalize(homeNonLeaf));
    assert.notEqual(
      deliverablesSync.canonicalizeDeliverableLinkKey(homeNonLeaf),
      deliverablesSync.canonicalizeDeliverableLinkKey('~/non-leaf-dir/doc.md'),
    );

    const aliases = {
      '/mnt/shared': path.resolve('/tmp/example-workspace/policy-winner'),
      '/mnt/reverse': path.resolve('/workspace/LeafAgent/deliver'),
    };
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('/mnt/shared/report.md', { aliases }),
      `${path.resolve('/tmp/example-workspace/policy-winner').replaceAll('\\', '/')}/report.md`,
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('/mnt/reverse/deck.html', { aliases }),
      'local:~/LeafAgent/deliver/deck.html',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('/tmp/example-workspace/legacy-work/report.md'),
      '/tmp/example-workspace/legacy-work/report.md',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('~/legacy-work/report.md'),
      'local:~/legacy-work/report.md',
    );
  });

  it('handles Windows drive-letter paths across deliverables-sync & search-index-writer', () => {
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('C:/Users/Alice/LeafAgent/deliver/report.html'),
      'local:~/LeafAgent/deliver/report.html',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('C:\\Users\\Alice\\LeafAgent\\deliver\\report.html'),
      'local:~/LeafAgent/deliver/report.html',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('mac:~/LeafAgent/deliver/report.html'),
      'local:~/LeafAgent/deliver/report.html',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('D:\\Projects\\demo\\report.html'),
      'D:/Projects/demo/report.html',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('d:/Projects/demo/report.html'),
      'D:/Projects/demo/report.html',
    );
    assert.equal(
      deliverablesSync.canonicalizeDeliverableLinkKey('remote-box:~/LeafAgent/deliver/report.html'),
      'remote-box:~/LeafAgent/deliver/report.html',
    );
    assert.equal(deliverablesSync.baseName('C:\\Users\\Alice\\LeafAgent\\deliver\\report.html'), 'report.html');
    assert.equal(deliverablesSync.baseName('D:\\Projects\\docs\\'), 'docs');

    const extracted = deliverablesSync.extractLinks(
      [
        '![[C:\\Users\\Alice\\LeafAgent\\deliver\\report.html]]',
        '[[C:/Users/Alice/LeafAgent/deliver/report.html]]',
        '![[D:\\Projects\\demo\\summary.md]]',
        '[[d:/Projects/demo/summary.md]]',
        '[[D:\\Projects\\..\\notes.md]]',
      ].join('\n'),
      { requireExistingLocalPath: false },
    );
    assert.deepEqual(
      extracted.map((x) => ({ name: x.name, format: x.format, role: x.role })),
      [
        { name: 'report.html', format: 'html', role: 'embed' },
        { name: 'summary.md', format: 'md', role: 'embed' },
      ],
    );

    assert.equal(isIndexableDeliverablePath('C:/Users/Alice/work/report.html'), true);
    assert.equal(isIndexableDeliverablePath('D:\\Projects\\notes.md'), true);
    assert.equal(isIndexableDeliverablePath('C:\\Users\\alice.smith\\README'), false);
    assert.equal(isIndexableDeliverablePath('mac:~/LeafAgent/deliver/report.html'), false);
    assert.equal(isIndexableDeliverablePath('local:~/LeafAgent/deliver/report.html'), false);
    assert.equal(isIndexableDeliverablePath('C:\\Users\\Alice\\.env'), false);
  });

  it('extractLinks rejects bash [[ ... ]] test expressions, ellipses, globs, and dummy placeholders', () => {
    const pollutedText = [
      'if [[ ! -f "${REL}/apps/console-vnext/dist/index.html" ]]; then echo missing; fi',
      'if [[ -z "${CONSOLE_DIST_ENV}" && -r /etc/leaf/leaf.env ]]; then source /etc/leaf/leaf.env; fi',
      'if [[ "$p" == /var/lib/magpie/* ]]; then continue; fi',
      'if [[ /some/nonempty/string ]]; then ok; fi',
      'Shell OR without spaces: ![[/tmp/a.md || /tmp/b.md]]',
      'Placeholders: ![[a.md]], ![[path.md]], [[notes.md]], ![[*.md]], [[a..b]]',
      'Ellipses: ![[...draft-1-truncation-metadata.md]] and [[.../live-project-system-prompt-2026-12-02.txt]]',
      'Spaced label: [[文件路径 / note ID]] and ![[messageN / noteN / toolN / inbox:...]]',
      'Genuine embeds: ![[/workspace/LeafAgent/deliver/real-report.html]] and ![[~/LeafAgent/deliver/spec.md]]',
      'Real dir, git-range, and apostrophe: ![[~/workspace/demo-app/]] ![[/tmp/example-workspace/x/版本对比-a123456789..b987654321-2025-01-15.md]] ![[/Users/mac/Owner\'s draft.md]]',
      'Traversal rejected: ![[~/LeafAgent/work/../example-lockbox/README.txt]]',
      'Legit relative link: [[docs/architecture-plan.md]]',
    ].join('\n');

    const extracted = deliverablesSync.extractLinks(pollutedText, { requireExistingLocalPath: false });
    assert.deepEqual(
      extracted.map((e) => ({ path: e.path, role: e.role })),
      [
        { path: '/workspace/LeafAgent/deliver/real-report.html', role: 'embed' },
        { path: '~/LeafAgent/deliver/spec.md', role: 'embed' },
        { path: '~/workspace/demo-app/', role: 'embed' },
        { path: '/tmp/example-workspace/x/版本对比-a123456789..b987654321-2025-01-15.md', role: 'embed' },
        { path: "/Users/mac/Owner's draft.md", role: 'embed' },
        { path: 'docs/architecture-plan.md', role: 'link' },
      ],
    );
  });
});

describe('Multi-command ctx sql step friction attribution', () => {
  it('attributes multi-command bash ctx sql errors to ctx sql rather than trailing ctx subcommands', () => {
    const record = extractStepFrictionRecord([
      { toolName: 'run_command', detail: 'ctx sql "SELECT bad FROM issues"\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such column: bad' },
      { toolName: 'run_command', detail: 'ctx issue list && ctx sql "SELECT * FROM missing_tbl"', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such table: missing_tbl' },
      { toolName: 'run_command', detail: 'ctx sql "SELECT * FROM missing_tbl" || ctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such table: missing_tbl' },
      { toolName: 'run_command', detail: 'ctx sql "SELECT 1; SELECT 2"\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: Multi-statement SQL is not allowed in ctx sql; pass a single read-only query.' },
      { toolName: 'run_command', detail: 'ctx sql "DELETE FROM issues"\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: Only read-only SELECT queries are allowed' },
      { toolName: 'run_command', detail: 'ctx sql "DROP TABLE issues"\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: Read-only SQL only: forbidden keyword "DROP" is not allowed.' },
      { toolName: 'run_command', detail: 'ctx sql "SELECT FROM"\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: near "FROM": syntax error' },
      { toolName: 'run_command', detail: 'ctx sql "SELECT ("\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: SQL syntax error: unexpected EOF' },
      { toolName: 'run_command', detail: 'ctx sql "SELECT 1"\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: State database not found: /tmp/missing.db' },
    ]);

    assert.deepEqual(record.ctxErrors[0], ['ctx sql', 'no such column']);
    assert.deepEqual(record.ctxErrors[1], ['ctx sql', 'no such table']);
    assert.deepEqual(record.ctxErrors[2], ['ctx sql', 'no such table']);
    assert.equal(record.ctxErrors[3]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[3]?.[1] ?? '', /Multi-statement SQL is not allowed in ctx sql/);
    assert.equal(record.ctxErrors[4]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[4]?.[1] ?? '', /Only read-only SELECT/);
    assert.equal(record.ctxErrors[5]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[5]?.[1] ?? '', /Read-only SQL only/);
    assert.equal(record.ctxErrors[6]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[6]?.[1] ?? '', /near "FROM": syntax error/);
    assert.equal(record.ctxErrors[7]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[7]?.[1] ?? '', /SQL syntax error/);
    assert.equal(record.ctxErrors[8]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[8]?.[1] ?? '', /State database not found/);
  });

  it('preserves non-sql attribution across multiple ctx commands', () => {
    const record = extractStepFrictionRecord([
      { toolName: 'run_command', detail: 'ctx issue list\nctx inbox', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: near "foo": syntax error' },
      { toolName: 'run_command', detail: 'ctx search "foo"\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: State database not found: /tmp/missing.db' },
      { toolName: 'run_command', detail: 'ctx sql "SELECT 1" && ctx issue list --bad-flag', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unknown flag --bad-flag for "ctx issue".' },
    ]);

    assert.equal(record.ctxErrors[0]?.[0], 'ctx inbox');
    assert.equal(record.ctxErrors[1]?.[0], 'ctx issue');
    assert.deepEqual(record.ctxErrors[2], ['ctx issue', 'Unknown flag']);
  });

  it('does not misattribute standalone non-sql SQLite errors to ctx sql while preserving multi-cmd and sql-exclusive attribution', () => {
    const record = extractStepFrictionRecord([
      { toolName: 'run_command', detail: 'ctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such column: bad_col' },
      { toolName: 'run_command', detail: 'ctx search "hello"', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such table: search_idx' },
      { toolName: 'run_command', detail: 'ctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: ambiguous column name: id' },
      { toolName: 'run_command', detail: 'ctx issue list && ctx sql "SELECT bad_col FROM issues"', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: no such column: bad_col' },
      { toolName: 'run_command', detail: 'ctx issue list && ctx sql "SELECT id FROM issues JOIN actors"', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: ambiguous column name: id' },
      { toolName: 'run_command', detail: 'ctx issue list && ctx sql "SELECT ("', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unbalanced parentheses in SQL query' },
      { toolName: 'run_command', detail: 'ctx sql "SELECT \'unterminated"\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: Unterminated string literal in SQL query' },
      { toolName: 'run_command', detail: 'ctx sql ""\nctx issue list', status: 'done', output: 'Command exited with code 1.\n\nCommand output:\nctx error: SQL query is empty' },
    ]);

    assert.deepEqual(record.ctxErrors[0], ['ctx issue', 'no such column']);
    assert.deepEqual(record.ctxErrors[1], ['ctx search', 'no such table']);
    assert.equal(record.ctxErrors[2]?.[0], 'ctx issue');
    assert.match(record.ctxErrors[2]?.[1] ?? '', /ambiguous column name/);
    assert.deepEqual(record.ctxErrors[3], ['ctx sql', 'no such column']);
    assert.equal(record.ctxErrors[4]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[4]?.[1] ?? '', /ambiguous column name/);
    assert.equal(record.ctxErrors[5]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[5]?.[1] ?? '', /Unbalanced parentheses in SQL query/);
    assert.equal(record.ctxErrors[6]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[6]?.[1] ?? '', /Unterminated string literal in SQL query/);
    assert.equal(record.ctxErrors[7]?.[0], 'ctx sql');
    assert.match(record.ctxErrors[7]?.[1] ?? '', /SQL query is empty/);
  });
});

describe('Permanent issue history deletion: vault cleanup & atomic spend transfer', () => {
  it('history.delete checks dbEpoch inside the write queue, after a preceding reset', async t => {
    const { db, dbPath, cleanup } = openTempKernelDb();
    t.after(cleanup);
    const queue = new GroupCommitQueue(db);
    const target = { workspace: dbPath, confirm: true } as const;
    const dbEpoch = String(db.raw.prepare("SELECT val FROM kernel_meta WHERE key='db_epoch'").get()!.val);
    const reset = queue.enqueue((db, tx) => resetWorkspaceHistory(db, target, tx));
    const insert = queue.enqueue(db => db.raw.exec(`
      INSERT INTO inbox(target_actor_id,sender_id,kind,payload,deliver_at,created_at)
      VALUES ('root','user','message','{"text":"new"}',1,1);
    `));
    const stale = queue.enqueue((db, tx) => deleteHistory(db, { ...target, kind: 'inbox', key: '1', dbEpoch }, tx));
    queue.flushNow();
    (await reset).purge?.();
    await insert;
    await assert.rejects(stale, { code: 'DB_EPOCH_MISMATCH' });
    assert.equal(db.raw.prepare("SELECT payload ->> '$.text' AS text FROM inbox WHERE seq=1").get()?.text, 'new');
    assert.equal(await queue.enqueue((db, tx) => deleteHistory(db, { ...target, kind: 'inbox', key: '1' }, tx)), true);
  });

  it('permanent deletion removes only the selected issue deliverables and cancelled_chat_inputs', async (t) => {
    const tmp = openTempKernelDb('leaf-history-delete-');
    t.after(() => tmp.cleanup());
    const queue = new GroupCommitQueue(tmp.db);
    const workDir = path.join(tmp.dir, 'work');
    const delivRoot = path.join(workDir, 'deliverables');
    fs.mkdirSync(delivRoot, { recursive: true });
    tmp.db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?, 1)`)
      .run(workDir);

    async function remove(key: string) {
      const result = await queue.enqueue((db, tx) =>
        deleteHistory(db, { kind: 'issue', key, confirm: true, workspace: db.dbPath }, tx),
      );
      return typeof result === 'function' ? result() : result;
    }

    for (const num of [1, 2]) {
      const issueId = 'I' + num;
      tmp.db.raw.prepare("INSERT INTO issues(id,num,title,created_at,updated_at) VALUES (?,?,'test',1,1)").run(issueId, num);
      tmp.db.raw.prepare("INSERT INTO cancelled_chat_inputs VALUES ('',?,'pending',1)").run(issueId);
      const issueDir = path.join(delivRoot, issueId);
      fs.mkdirSync(issueDir, { recursive: true });
      fs.writeFileSync(path.join(issueDir, 'report.md'), `# Report ${num}`, 'utf8');
    }

    assert.equal(await remove('../I2'), false);
    assert.equal(await remove('I1'), true);
    assert.equal(fs.existsSync(path.join(delivRoot, 'I1')), false);
    assert.equal(fs.readFileSync(path.join(delivRoot, 'I2', 'report.md'), 'utf8'), '# Report 2');
    assert.deepEqual(
      tmp.db.raw
        .prepare('SELECT issue_id FROM cancelled_chat_inputs')
        .all()
        .map((r) => (r as { issue_id: string }).issue_id),
      ['I2'],
    );
  });

  it('clears issue draft authors during escape reset and issue deletion without FK orphans', async (t) => {
    const resetTmp = openTempKernelDb('leaf-draft-author-reset-');
    t.after(() => resetTmp.cleanup());
    resetTmp.db.raw.exec(`
      INSERT INTO actors (id, kind, name, status, updated_at)
      VALUES ('root', 'root', 'root', 'idle', 1), ('cand', 'worker', 'candidate', 'idle', 1);
      INSERT INTO issues (id, num, title, created_at, updated_at) VALUES ('I1', 1, 'reset', 1, 1);
      INSERT INTO actor_issue_sessions (actor_id, issue_id, role, created_at) VALUES ('cand', 'I1', 'candidate', 1);
      INSERT INTO issue_draft_authors (issue_id, file_path, actor_id) VALUES ('I1', 'deliverables/I1/a.md', 'cand');
    `);
    const resetQueue = new GroupCommitQueue(resetTmp.db);
    await resetQueue.enqueue((db, tx) => resetWorkspaceHistory(
      db,
      { workspace: resetTmp.dbPath, confirm: true },
      tx,
    ));
    assert.equal(resetTmp.db.raw.prepare('SELECT count(*) AS n FROM issue_draft_authors').get()?.n, 0);
    assert.equal(resetTmp.db.raw.prepare('PRAGMA foreign_key_check').all().length, 0);
    await resetQueue.close();

    const deleteTmp = openTempKernelDb('leaf-draft-author-delete-');
    t.after(() => deleteTmp.cleanup());
    deleteTmp.db.raw.exec(`
      INSERT INTO actors (id, kind, name, status, updated_at)
      VALUES ('root', 'root', 'root', 'idle', 1), ('cand', 'worker', 'candidate', 'idle', 1);
      INSERT INTO issues (id, num, title, created_at, updated_at) VALUES ('I2', 2, 'delete', 1, 1);
      INSERT INTO actor_issue_sessions (actor_id, issue_id, role, created_at) VALUES ('cand', 'I2', 'candidate', 1);
      INSERT INTO issue_draft_authors (issue_id, file_path, actor_id) VALUES ('I2', 'deliverables/I2/a.md', 'cand');
    `);
    const deleteQueue = new GroupCommitQueue(deleteTmp.db);
    const deleted = await deleteQueue.enqueue((db, tx) => deleteHistory(
      db,
      { workspace: deleteTmp.dbPath, confirm: true, kind: 'issue', key: 'I2' },
      tx,
    ));
    assert.equal(deleted, true);
    assert.equal(deleteTmp.db.raw.prepare('SELECT count(*) AS n FROM issue_draft_authors').get()?.n, 0);
    assert.equal(deleteTmp.db.raw.prepare('PRAGMA foreign_key_check').all().length, 0);
    await deleteQueue.close();
  });

  it('issue deletion transfers old delegate charges atomically at their original date', async (t) => {
    const db = openKernelDb(':memory:');
    t.after(() => db.close());
    const queue = new GroupCommitQueue(db);
    const remove = () =>
      queue.enqueue((kdb, tx) => deleteHistory(kdb, { kind: 'issue', key: 'I1', confirm: true, workspace: kdb.dbPath }, tx));
    db.raw.exec(`
      INSERT INTO issues(id,num,title,created_at,updated_at) VALUES ('I1',1,'test',1,1);
      INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at,meta)
        VALUES ('reply','worker','assistant','delegate',40,123,'{"issue":"I1"}');
      CREATE TRIGGER fail_delete BEFORE DELETE ON messages_meta
        BEGIN SELECT RAISE(ABORT, 'forced failure'); END;
    `);
    await assert.rejects(remove(), /forced failure/);
    assert.ok(db.raw.prepare("SELECT 1 FROM messages_meta WHERE id='reply'").get());
    assert.equal(db.raw.prepare('SELECT 1 FROM api_spend').get(), undefined);
    db.raw.exec('DROP TRIGGER fail_delete');
    await remove();
    assert.equal(db.raw.prepare("SELECT 1 FROM messages_meta WHERE id='reply'").get(), undefined);
    const row = db.raw.prepare('SELECT * FROM api_spend').get() as
      | { actor_id: string; created_at: number; cost_microcents: number; remainder: number }
      | undefined;
    assert.equal(row?.actor_id, 'worker');
    assert.equal(row?.created_at, 123);
    assert.equal(row?.cost_microcents, 40000000);
    assert.equal(row?.remainder, 0);
  });

  it('R82 #2: KernelServer startup reconciles post-commit and pre-commit .delete-* staging dirs for deliverables', async (t) => {
    const tmp = openTempKernelDb('leaf-r82-history-reconcile-');
    let server: KernelServer | null = null;
    let queue: GroupCommitQueue | null = null;
    t.after(async () => {
      await server?.close();
      await queue?.close();
      tmp.cleanup();
    });
    const workDir = path.join(tmp.dir, 'work');
    const delivRoot = path.join(workDir, 'deliverables');
    fs.mkdirSync(delivRoot, { recursive: true });

    const env: NodeJS.ProcessEnv = { LEAF_MODE: 'local' };

    // Provision root actor with work_dir so stageDeliverables & startup reconciliation discover deliverables/
    tmp.db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?, 1)`)
      .run(workDir);

    for (const num of [100, 101, 102]) {
      const issueId = `I${num}`;
      tmp.db.raw
        .prepare(`INSERT INTO issues(id, num, title, created_at, updated_at) VALUES (?, ?, ?, 1, 1)`)
        .run(issueId, num, `Issue ${num}`);
      const issueDelivDir = path.join(delivRoot, issueId);
      fs.mkdirSync(issueDelivDir, { recursive: true });
      fs.writeFileSync(path.join(issueDelivDir, 'report.md'), `# Report ${num}`, 'utf8');
    }

    // 2A: Simulate POST-COMMIT crash for I100 (SQLite committed delete, post-commit purge callback never ran)
    queue = new GroupCommitQueue(tmp.db);
    const postCommitCallback = await queue.enqueue((db, tx) =>
      deleteHistory(db, { kind: 'issue', key: 'I100', confirm: true, workspace: db.dbPath }, tx),
    );
    assert.equal(typeof postCommitCallback, 'function');
    // Intentionally DO NOT call postCommitCallback!
    assert.equal(tmp.db.raw.prepare("SELECT 1 FROM issues WHERE id = 'I100'").get(), undefined);
    assert.ok(fs.readdirSync(delivRoot).some((n) => n.startsWith('.delete-')));

    // 2B: Simulate PRE-COMMIT crash for I101 (staged into .delete-*, SQLite rolled back so I101 still exists)
    const preCommitDelivStage = fs.mkdtempSync(path.join(delivRoot, '.delete-'));
    fs.renameSync(path.join(delivRoot, 'I101'), path.join(preCommitDelivStage, 'I101'));

    // Also add an empty .delete-* dir and an external symlink trap named .delete-symlink-trap
    const emptyDelivStage = fs.mkdtempSync(path.join(delivRoot, '.delete-'));
    const outsideTarget = path.join(tmp.dir, 'outside-keep');
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.writeFileSync(path.join(outsideTarget, 'keep.txt'), 'do-not-delete', 'utf8');
    fs.symlinkSync(outsideTarget, path.join(delivRoot, '.delete-symlink-trap'), 'dir');

    // Before recovery: I101 deliverables are unreachable
    assert.equal(fs.existsSync(path.join(delivRoot, 'I101', 'report.md')), false);

    // Boot real KernelServer -> triggers startup reconciliation before serving RPCs
    const sockPath = path.join(tmp.dir, 'kernel.sock');
    server = new KernelServer(tmp.db, {
      socketPath: sockPath,
      disableTimers: true,
      env,
      logStream: { write: () => {} },
    });
    await server.start();

    // 2A verified: I100 orphaned .delete-* dirs are completely purged from deliverables
    const remainingDelivDeleteDirs = fs.readdirSync(delivRoot).filter((n) => n.startsWith('.delete-') && n !== '.delete-symlink-trap');
    assert.deepEqual(remainingDelivDeleteDirs, []);
    assert.equal(fs.existsSync(emptyDelivStage), false);

    // Symlink trap was NOT followed; outside target intact
    assert.equal(fs.readFileSync(path.join(outsideTarget, 'keep.txt'), 'utf8'), 'do-not-delete');

    // 2B verified: I101 deliverables are restored to canonical paths
    assert.equal(fs.readFileSync(path.join(delivRoot, 'I101', 'report.md'), 'utf8'), '# Report 101');

    // Untouched sibling I102 remains intact
    assert.equal(fs.readFileSync(path.join(delivRoot, 'I102', 'report.md'), 'utf8'), '# Report 102');
  });
});

{
  function explainPlan(db: DatabaseSync, sql: string, ...params: (string | number | null)[]): string[] {
    return (
      db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>
    ).map((r) => r.detail);
  }

  describe('R71 #4: view_entries(entry_id) index & batched history.delete(issue)', () => {
    it('eliminates SCAN view_entries in EXPLAIN QUERY PLAN for single, batched, and trace_index deletes', () => {
      const db = openKernelDb(':memory:');
      try {
        const idxNames = (
          db.raw
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'view_entries'`)
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        assert.ok(idxNames.includes('idx_view_entries_entry_id'), `missing idx_view_entries_entry_id: ${idxNames.join(', ')}`);
        assert.ok(idxNames.includes('idx_view_entries_trace_id'), `missing idx_view_entries_trace_id: ${idxNames.join(', ')}`);

        const singlePlan = explainPlan(db.raw, `DELETE FROM view_entries WHERE entry_id = ?`, 'msg-1');
        assert.ok(
          singlePlan.some((d) => d.includes('idx_view_entries_entry_id')),
          `expected idx_view_entries_entry_id for single delete, got:\n${singlePlan.join('\n')}`,
        );
        assert.equal(
          singlePlan.some((d) => /\bSCAN\s+view_entries\b/i.test(d)),
          false,
          `single delete must not SCAN view_entries:\n${singlePlan.join('\n')}`,
        );

        const batchPlan = explainPlan(db.raw, `DELETE FROM view_entries WHERE entry_id IN (?, ?, ?)`, 'm1', 'm2', 'm3');
        assert.ok(
          batchPlan.some((d) => d.includes('idx_view_entries_entry_id')),
          `expected idx_view_entries_entry_id for batch delete, got:\n${batchPlan.join('\n')}`,
        );
        assert.equal(
          batchPlan.some((d) => /\bSCAN\s+view_entries\b/i.test(d)),
          false,
          `batch delete must not SCAN view_entries:\n${batchPlan.join('\n')}`,
        );

        const tracePlan = explainPlan(
          db.raw,
          `DELETE FROM trace_index WHERE id IN (?, ?)
            AND NOT EXISTS (SELECT 1 FROM messages_meta WHERE trace_id = trace_index.id)
            AND NOT EXISTS (SELECT 1 FROM view_entries WHERE trace_id IS NOT NULL AND trace_id = trace_index.id)
            AND NOT EXISTS (SELECT 1 FROM view_entries WHERE entry_id = trace_index.id)`,
          'tr-1',
          'steps:m1',
        );
        assert.ok(
          tracePlan.some((d) => d.includes('idx_view_entries_trace_id')),
          `expected idx_view_entries_trace_id in trace_index cleanup plan, got:\n${tracePlan.join('\n')}`,
        );
        assert.ok(
          tracePlan.some((d) => d.includes('idx_view_entries_entry_id')),
          `expected idx_view_entries_entry_id in trace_index cleanup plan, got:\n${tracePlan.join('\n')}`,
        );
        assert.equal(
          tracePlan.some((d) => /\bSCAN\s+view_entries\b/i.test(d)),
          false,
          `trace_index cleanup must not SCAN view_entries:\n${tracePlan.join('\n')}`,
        );

        const historyIssuePlan = explainPlan(
          db.raw,
          `SELECT m.id FROM message_issue_refs r
           JOIN messages_meta m ON m.id = r.message_id
           WHERE r.issue_id = ?`,
          'I1',
        );
        assert.ok(
          historyIssuePlan.some((d) => d.includes('idx_message_issue_refs_issue')),
          `issue history lookup must use idx_message_issue_refs_issue, got:\n${historyIssuePlan.join('\n')}`,
        );
        assert.equal(
          historyIssuePlan.some((d) => /\bSCAN\s+messages_meta\b/i.test(d)),
          false,
          `issue history lookup must not scan messages_meta:\n${historyIssuePlan.join('\n')}`,
        );
      } finally {
        db.close();
      }
    });

    it('losslessly migrates legacy DBs lacking idx_view_entries_entry_id / idx_view_entries_trace_id', () => {
      const dir = makeTmpDir('leaf-r71-p4-mig-');
      const dbPath = path.join(dir, 'state.db');
      const now = Date.now();
      try {
        // 1. Seed a database with active + inactive view_entries rows.
        const initial = openKernelDb(dbPath);
        initial.raw.exec(`
          INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, trace_id, created_at, updated_at)
          VALUES
            ('a1', 'e-active', 'message', 1, 1, 'tr-active', ${now}, ${now}),
            ('a1', 'e-inactive', 'message', 2, 0, 'tr-inactive', ${now}, ${now}),
            ('a2', 'e-notrace', 'message', 1, 0, NULL, ${now}, ${now});
        `);
        initial.close();

        // 2. Drop the new indexes to simulate a pre-fix legacy DB on disk.
        const legacy = new DatabaseSync(dbPath);
        try {
          legacy.exec(`
            DROP INDEX IF EXISTS idx_view_entries_entry_id;
            DROP INDEX IF EXISTS idx_view_entries_trace_id;
          `);
          const prePlan = explainPlan(legacy, `DELETE FROM view_entries WHERE entry_id = ?`, 'e-inactive');
          assert.ok(
            prePlan.some((d) => /\bSCAN\s+view_entries\b/i.test(d)),
            `expected legacy DB without index to SCAN view_entries, got:\n${prePlan.join('\n')}`,
          );

          // 2a. Verify canonical schema reconciliation restores both indexes idempotently.
          reconcileCanonicalSchema(legacy);
          const midPlan = explainPlan(legacy, `DELETE FROM view_entries WHERE entry_id = ?`, 'e-inactive');
          assert.ok(
            midPlan.some((d) => d.includes('idx_view_entries_entry_id')),
            `canonical schema reconciliation must recreate idx_view_entries_entry_id, got:\n${midPlan.join('\n')}`,
          );

          // Drop again so we also verify full openKernelDb(dbPath) upgrade path.
          legacy.exec(`
            DROP INDEX IF EXISTS idx_view_entries_entry_id;
            DROP INDEX IF EXISTS idx_view_entries_trace_id;
          `);
        } finally {
          legacy.close();
        }

        // 3. Re-open via openKernelDb and verify indexes + lossless data preservation.
        const upgraded = openKernelDb(dbPath);
        try {
          const postPlan = explainPlan(upgraded.raw, `DELETE FROM view_entries WHERE entry_id = ?`, 'e-inactive');
          assert.ok(
            postPlan.some((d) => d.includes('idx_view_entries_entry_id')),
            `upgraded DB must use idx_view_entries_entry_id, got:\n${postPlan.join('\n')}`,
          );
          assert.equal(
            postPlan.some((d) => /\bSCAN\s+view_entries\b/i.test(d)),
            false,
            `upgraded DB must not SCAN view_entries:\n${postPlan.join('\n')}`,
          );

          const rows = (
            upgraded.raw
              .prepare(`SELECT actor_id, entry_id, active, trace_id FROM view_entries ORDER BY id ASC`)
              .all() as Array<{ actor_id: string; entry_id: string; active: number; trace_id: string | null }>
          ).map((r) => ({ ...r }));
          assert.deepEqual(rows, [
            { actor_id: 'a1', entry_id: 'e-active', active: 1, trace_id: 'tr-active' },
            { actor_id: 'a1', entry_id: 'e-inactive', active: 0, trace_id: 'tr-inactive' },
            { actor_id: 'a2', entry_id: 'e-notrace', active: 0, trace_id: null },
          ]);
        } finally {
          upgraded.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('deletes an issue with 500 messages under 100k unrelated history in <50ms while preserving unrelated, shared, protected, and billed data', async () => {
      const db = openKernelDb(':memory:');
      const server = new KernelServer(db, {
        socketPath: ':memory:',
        groupCommitMs: 1,
        idleSweepIntervalMs: 0,
      });
      try {
        const now = Date.now();
        await server.handleRequest({
          op: 'issue.create',
          issue: { id: 'I1', num: 1, title: 'Heavy history issue' },
        });

        const sql = db.raw;
        sql.exec('BEGIN');
        const insMsg = sql.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, cost_cents, created_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const insView = sql.prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, trace_id, created_at, updated_at)
           VALUES (?, ?, 'message', ?, ?, ?, ?, ?)`,
        );
        const insTrace = sql.prepare(
          `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, pinned, created_at, expires_at)
           VALUES (?, ?, 100, 50, 'zstd', 0, ?, ?)`,
        );

        // 100,000 unrelated background history rows + inactive view_entries.
        for (let i = 0; i < 100_000; i += 1) {
          const id = `other-${i}`;
          insMsg.run(id, 'other-actor', 'assistant', 'assistant', 'bg', null, 0, now, '{"issue":"I999"}');
          insView.run('other-actor', id, i, 0, null, now, now);
        }

        // 1 shared trace referenced by an unrelated active view_entries row.
        insTrace.run('tr-shared', 'f'.repeat(64), now, now + 60_000);
        insView.run('other-actor', 'other-shared-ref', 100_001, 1, 'tr-shared', now, now);

        // 500 target issue messages (> MESSAGE_DELETE_BATCH_SIZE=400 to exercise multi-chunk batching),
        // including traces and one billed delegate message.
        for (let i = 0; i < 500; i += 1) {
          const id = `target-${i}`;
          const traceId = i === 0 ? 'tr-shared' : `tr-target-${i}`;
          if (i > 0) {
            insTrace.run(traceId, String(i).padStart(64, 'a'), now, now + 60_000);
          }
          const kind = i === 1 ? 'delegate' : 'assistant';
          const costCents = i === 1 ? 25 : 0;
          insMsg.run(id, 'actor1', 'assistant', kind, 'issue msg', traceId, costCents, now, '{"issue":"I1"}');
          insView.run('actor1', id, i, 0, traceId, now, now);
        }

        // 1 protected system message tagged with I1 that must NOT be deleted.
        insMsg.run('target-system', 'actor1', 'system', 'system', 'sys', null, 0, now, '{"issue":"I1"}');
        insView.run('actor1', 'target-system', 501, 1, null, now, now);
        sql.exec('COMMIT');

        const t0 = performance.now();
        const deleted = await server.handleRequest<boolean>({
          op: 'history.delete',
          target: {
            kind: 'issue',
            key: 'I1',
            workspace: ':memory:',
            confirm: true,
          },
        });
        const elapsedMs = performance.now() - t0;

        assert.equal(deleted, true);
        assert.ok(
          elapsedMs < 50,
          `history.delete(I1) with 100k unrelated history + 500 messages took ${elapsedMs.toFixed(2)}ms (expected <50ms)`,
        );

        // Target non-protected messages & view_entries are gone; protected system message remains.
        const remainingTargetMsgs = (
          sql.prepare(`SELECT id FROM messages_meta WHERE actor_id = 'actor1'`).all() as Array<{ id: string }>
        ).map((r) => r.id);
        assert.deepEqual(remainingTargetMsgs, ['target-system']);

        const remainingTargetViews = (
          sql.prepare(`SELECT entry_id FROM view_entries WHERE actor_id = 'actor1'`).all() as Array<{ entry_id: string }>
        ).map((r) => r.entry_id);
        assert.deepEqual(remainingTargetViews, ['target-system']);

        // All 100,000 unrelated rows remain intact.
        const unrelatedCount = (
          sql.prepare(`SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = 'other-actor'`).get() as { c: number }
        ).c;
        assert.equal(unrelatedCount, 100_001);

        // Unshared traces removed; shared trace preserved.
        const remainingTraces = (
          sql.prepare(`SELECT id FROM trace_index`).all() as Array<{ id: string }>
        ).map((r) => r.id);
        assert.deepEqual(remainingTraces, ['tr-shared']);

        // Billed delegate spend preserved in api_spend.
        const spend = sql.prepare(`SELECT actor_id, cost_cents FROM api_spend`).get() as
          | { actor_id: string; cost_cents: number }
          | undefined;
        assert.ok(spend);
        assert.deepEqual({ ...spend }, { actor_id: 'actor1', cost_cents: 25 });

        // Delete tombstones written for all 500 removed messages + issue.
        const msgTombstones = (
          sql
            .prepare(`SELECT COUNT(*) AS c FROM sync_actions WHERE entity_type = 'message' AND op = 'delete'`)
            .get() as { c: number }
        ).c;
        assert.equal(msgTombstones, 500);
      } finally {
        await server.close();
        db.close();
      }
    });

    it('deleteHistory(inbox) on last open needs_reply clears owner_signal, prevents fake Q1 on restart, and preserves monotonic Q numbering', async (t) => {
      const dir = makeTmpDir('leaf-i4825-delete-req-');
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const stateDbPath = path.join(dir, 'state.db');
      const sockPath = path.join(dir, 'kernel.sock');

      // Phase 1: Ask Q1 ("周五上线？"), mark seen, then delete via history.delete(inbox)
      {
        const db = openKernelDb(stateDbPath);
        const server = new KernelServer(db, {
          socketPath: sockPath,
          groupCommitMs: 1,
          idleSweepIntervalMs: 0,
          logStream: { write: () => {} },
        });
        await server.start();
        try {
          await server.handleRequest({
            id: 'a1',
            op: 'actor.upsert',
            actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
          });
          await server.handleRequest({
            id: 'c1',
            op: 'issue.create',
            issue: { id: 'I1', num: 1, title: 'release', status: 'todo', assigneeId: 'agent1' },
          });
          const q1Post = await server.handleRequest<{ inboxSeq: number }>({
            id: 'p1',
            op: 'inbox.post',
            message: {
              targetActorId: 'user',
              senderId: 'agent1',
              kind: 'issue_say',
              refId: 'I1',
              needsReply: true,
              payload: { text: '周五上线？' },
            },
          });
          await server.handleRequest({
            id: 'r1',
            op: 'issue.owner_state',
            state: { issueId: 'I1', lastReadSeq: q1Post.inboxSeq, lastReadAt: Date.now() },
          });

          assert.equal(
            (db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = 'I1'`).get() as { owner_signal: string }).owner_signal,
            'needs_decision',
          );
          const capBefore = queryRootCapacitySnapshot(db.raw, { rootId: 'agent1' });
          assert.equal(capBefore.blockedTodoCount, 1);
          assert.equal(capBefore.readyTodoCount, 0);
          assert.equal(queryOwnerLeftRail(db.raw).counts.pendingNeedsReply, 1);

          const deleted = await server.handleRequest<boolean>({
            id: 'd1',
            op: 'history.delete',
            target: { kind: 'inbox', key: String(q1Post.inboxSeq), confirm: true, workspace: stateDbPath },
          });
          assert.equal(deleted, true);

          // Immediately after deleting the sole open request: issue unblocks and owner_signal clears to quiet
          const sigAfter = (
            db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = 'I1'`).get() as { owner_signal: string }
          ).owner_signal;
          assert.equal(sigAfter, 'quiet');
          const capAfter = queryRootCapacitySnapshot(db.raw, { rootId: 'agent1' });
          assert.equal(capAfter.blockedTodoCount, 0);
          assert.equal(capAfter.readyTodoCount, 1);
          assert.equal(queryOwnerLeftRail(db.raw).counts.pendingNeedsReply, 0);
          const openReqs = await server.handleRequest<Array<{ requestRef: string }>>({
            id: 'l1',
            op: 'issue.request.list',
            issueId: 'I1',
            openOnly: true,
          });
          assert.deepEqual(openReqs, []);
        } finally {
          await server.close();
          db.close();
        }
      }

      // Phase 2: Full Kernel restart must NOT synthesize a fake Q1 from the issue title,
      // and subsequent questions must allocate Q2 so stale `resolve I1 Q1` cannot obsolete the new question.
      {
        const db = openKernelDb(stateDbPath);
        const server = new KernelServer(db, {
          socketPath: sockPath,
          groupCommitMs: 1,
          idleSweepIntervalMs: 0,
          logStream: { write: () => {} },
        });
        await server.start();
        try {
          const allReqsAfterRestart = await server.handleRequest<Array<{ requestRef: string; summary: string }>>({
            id: 'l2',
            op: 'issue.request.list',
            issueId: 'I1',
          });
          assert.deepEqual(allReqsAfterRestart, []);
          assert.equal(
            (db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = 'I1'`).get() as { owner_signal: string }).owner_signal,
            'quiet',
          );
          const capRestart = queryRootCapacitySnapshot(db.raw, { rootId: 'agent1' });
          assert.equal(capRestart.blockedTodoCount, 0);
          assert.equal(capRestart.readyTodoCount, 1);

          // Ask a new question without reusing Q1
          const q2Post = await server.handleRequest<{ inboxSeq: number }>({
            id: 'p2',
            op: 'inbox.post',
            message: {
              targetActorId: 'user',
              senderId: 'agent1',
              kind: 'issue_say',
              refId: 'I1',
              needsReply: true,
              payload: { text: '是否发布英文版？' },
            },
          });
          const openReqsAfterQ2 = await server.handleRequest<Array<{ inboxSeq: number; requestNum: number; requestRef: string; summary: string }>>({
            id: 'l3',
            op: 'issue.request.list',
            issueId: 'I1',
            openOnly: true,
          });
          assert.equal(openReqsAfterQ2.length, 1);
          assert.equal(openReqsAfterQ2[0]?.inboxSeq, q2Post.inboxSeq);
          assert.equal(openReqsAfterQ2[0]?.requestNum, 2);
          assert.equal(openReqsAfterQ2[0]?.requestRef, 'Q2');
          assert.equal(openReqsAfterQ2[0]?.summary, '是否发布英文版？');

          // Stale `resolve I1 Q1` fails with NOT_FOUND instead of obsoleting Q2
          await assert.rejects(
            server.handleRequest({
              id: 'res-stale',
              op: 'issue.request.resolve',
              resolve: {
                issueId: 'I1',
                requestRef: 'Q1',
                reason: 'obsolete',
              },
              callerActorId: 'agent1',
            }),
            /Owner request not found: I1:Q1/,
          );
          const stillOpen = await server.handleRequest<Array<{ requestRef: string }>>({
            id: 'l4',
            op: 'issue.request.list',
            issueId: 'I1',
            openOnly: true,
          });
          assert.deepEqual(stillOpen.map((r) => r.requestRef), ['Q2']);

          // Deleting Q2 and re-asking via issue.update(needsReply: true) allocates Q3 (never reusing Q1/Q2)
          await server.handleRequest({
            id: 'dq2',
            op: 'history.delete',
            target: { kind: 'inbox', key: String(q2Post.inboxSeq), confirm: true, workspace: stateDbPath },
          });
          const updQ3 = await server.handleRequest<{ requestRef?: string }>({
            id: 'u-q3',
            op: 'issue.update',
            issue: { id: 'I1', body: '确认多语言文案？', needsReply: true },
          });
          assert.equal(updQ3.requestRef, 'Q3');


          // Multi-request partial delete, request numbering, and issue deletion cleanup
          await server.handleRequest({
            id: 'c2',
            op: 'issue.create',
            issue: { id: 'I2', num: 2, title: 'multi-ask', status: 'todo', assigneeId: 'agent1' },
          });
          const m1 = await server.handleRequest<{ inboxSeq: number }>({
            id: 'm1',
            op: 'inbox.post',
            message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I2', needsReply: true, payload: { text: 'First ask' } },
          });
          const m2 = await server.handleRequest<{ inboxSeq: number }>({
            id: 'm2',
            op: 'inbox.post',
            message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I2', needsReply: true, payload: { text: 'Second ask' } },
          });
          // Deleting Q2 while Q1 remains open keeps owner_signal='needs_decision', and next ask gets Q3
          await server.handleRequest({
            id: 'dm2',
            op: 'history.delete',
            target: { kind: 'inbox', key: String(m2.inboxSeq), confirm: true, workspace: stateDbPath },
          });
          assert.equal(
            (db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = 'I2'`).get() as { owner_signal: string }).owner_signal,
            'needs_decision',
          );
          const m3 = await server.handleRequest<{ inboxSeq: number }>({
            id: 'm3',
            op: 'inbox.post',
            message: { targetActorId: 'user', senderId: 'agent1', kind: 'issue_say', refId: 'I2', needsReply: true, payload: { text: 'Third ask' } },
          });
          const i2Reqs = await server.handleRequest<Array<{ requestRef: string }>>({
            id: 'l-i2',
            op: 'issue.request.list',
            issueId: 'I2',
            openOnly: true,
          });
          assert.deepEqual(i2Reqs.map((r) => r.requestRef), ['Q1', 'Q3']);

          // Deleting both Q1 and Q3 clears owner_signal; a new question gets Q4
          await server.handleRequest({
            id: 'dm1',
            op: 'history.delete',
            target: { kind: 'inbox', key: String(m1.inboxSeq), confirm: true, workspace: stateDbPath },
          });
          await server.handleRequest({
            id: 'dm3',
            op: 'history.delete',
            target: { kind: 'inbox', key: String(m3.inboxSeq), confirm: true, workspace: stateDbPath },
          });
          assert.equal(
            (db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = 'I2'`).get() as { owner_signal: string }).owner_signal,
            'quiet',
          );
          const next = await server.handleRequest<{ requestRef?: string }>({
            id: 'u-q4',
            op: 'issue.update',
            issue: { id: 'I2', body: 'Fourth ask', needsReply: true },
          });
          assert.equal(next.requestRef, 'Q4');

          // Deleting the entire issue I2 removes I2 from deleted_request_max metadata
          await server.handleRequest({
            id: 'di2',
            op: 'history.delete',
            target: { kind: 'issue', key: 'I2', confirm: true, workspace: stateDbPath },
          });
          const deletedReqMeta = db.raw
            .prepare(`SELECT val FROM kernel_meta WHERE key = 'deleted_request_max'`)
            .get() as { val?: string } | undefined;
          assert.equal(deletedReqMeta?.val ? JSON.parse(deletedReqMeta.val).I2 : undefined, undefined);
        } finally {
          await server.close();
          db.close();
        }
      }
    });
  });
}
