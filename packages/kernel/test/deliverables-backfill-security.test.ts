import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { openKernelDb } from '../src/index.ts';
import {
  backfillDeliverablesIfNeeded,
  syncInboxDeliverablesInTx,
  syncIssueDeliverablesInTx,
} from '../src/store/deliverables-backfill.ts';

describe('kernel/store/deliverables-backfill unified security filtering', () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-kernel-deliv-sec-'));
    dbPath = path.join(tmpDir, 'state.db');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('filters issue links, inbox links, and historical note meta.files through canonical isSensitiveFilePath without false positives', () => {
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    try {
      // 1. Live issue & inbox sync filters sensitive paths and keeps legitimate source/docs/deliverables
      syncIssueDeliverablesInTx(kdb.raw, {
        id: 'I9001',
        title: 'Security audit',
        body: [
          'Deliverables:',
          '[[deliver/report.html]]',
          '[[packages/runner/src/credential-lock.ts]]',
          '[[packages/platform/src/secret-guard.ts]]',
          '[[docs/secret-audit.md]]',
          '[[foo.env.local]]',
          '[[certs/server.pem]]',
          '[[ops/handover-prod.json]]',
          '[[login.keychain-db]]',
          '[[sub/auth.json]]',
          '[[sub/client_secret.json]]',
          '[[mac:~/LeafAgent/projects/secrets/token.txt]]',
        ].join('\n'),
        projectId: 'proj1',
        updatedAt: now,
        meta: {},
      });

      const issuePaths = (
        kdb.raw
          .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I9001' ORDER BY file_n ASC`)
          .all() as Array<{ file_path: string }>
      ).map((r) => r.file_path);

      assert.deepEqual(issuePaths, [
        'deliver/report.html',
        'packages/runner/src/credential-lock.ts',
        'packages/platform/src/secret-guard.ts',
        'docs/secret-audit.md',
      ]);

      syncInboxDeliverablesInTx(kdb.raw, {
        seq: 1,
        senderId: 'agent1',
        targetActorId: 'user',
        kind: 'message',
        refId: null,
        text: 'Done: [[deliver/secret-report.html]] and blocked [[server.key/x/..]] and [[.env.production]]',
        createdAt: now,
      });

      const inboxPaths = (
        kdb.raw
          .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'inbox' AND source_id = '1'`)
          .all() as Array<{ file_path: string }>
      ).map((r) => r.file_path);
      assert.deepEqual(inboxPaths, ['deliver/secret-report.html']);

      // 2. Backfill path: seed >= 100 messages_meta rows including note-files with sensitive meta.files
      kdb.inTransaction(() => {
        kdb.raw.prepare(`DELETE FROM deliverables_meta WHERE key = 'backfill_v1'`).run();
        const insMsg = kdb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'agent1', 'system', ?, ?, ?, ?)`,
        );
        for (let i = 0; i < 100; i += 1) {
          insMsg.run(`pad-${i}`, 'message', 'ok', now + i, '{}');
        }
        insMsg.run(
          'note-sec-1',
          'note-files',
          'note100',
          now + 200,
          JSON.stringify({
            note: 'note100',
            files: [
              'deliver/ok.md',
              'packages/runner/src/credential-lock.ts',
              'foo.env.local',
              'certs/tls.key',
              { path: 'ops/handover-2026.json', role: 'link' },
              { path: 'sub/my-credentials.json', role: 'link' },
              { path: 'docs/secret-audit.md', role: 'link' },
              { path: 'mac:~/LeafAgent/projects/auth.json', role: 'link' },
            ],
          }),
        );
      });

      backfillDeliverablesIfNeeded(kdb.raw);

      const histPaths = (
        kdb.raw
          .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'hist' AND source_id = 'note-sec-1' ORDER BY file_n ASC`)
          .all() as Array<{ file_path: string }>
      ).map((r) => r.file_path);

      assert.deepEqual(histPaths, [
        'deliver/ok.md',
        'packages/runner/src/credential-lock.ts',
        'docs/secret-audit.md',
      ]);
    } finally {
      kdb.close();
    }
  });
});
