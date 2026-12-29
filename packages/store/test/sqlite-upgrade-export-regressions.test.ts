import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb, stageWorkspaceBackup } from '../../kernel/src/index.ts';
import {
  backupReportRenames,
  exportWorkspace,
  remapBackupReportPaths,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('Workspace Export Boundary Regressions', () => {
  const { makeTempDir, makeStoreEnv } = useTempDirs('export-regressions-');

  describe('Workspace Backup Extensionless Collision Renaming & Backslash Embedded Deliverable Remapping', () => {
    it('renames extensionless deliverables colliding with directories (including >255-byte digest fallback) and rejects invalid traversal paths', () => {
      // (a) Extensionless file colliding with directory & existing -1 sibling
      const renames = backupReportRenames([
        'deliverables/I101/topic',
        'deliverables/I101/topic/child.html',
        'deliverables/I101/topic-1',
      ]);
      assert.equal(renames.get('deliverables/I101/topic'), 'deliverables/I101/topic-2');
      assert.equal(renames.has('deliverables/I101/topic/child.html'), false);

      // (b) 255-byte extensionless basename overflows 255 bytes on `-1` and falls back to 16-hex SHA-256 digest
      const maxBase = 'x'.repeat(255);
      const longFile = `deliverables/I101/${maxBase}`;
      const expectedDigest = createHash('sha256').update(longFile).digest('hex').slice(0, 16);
      const longRenames = backupReportRenames([longFile, `${longFile}/nested.md`]);
      assert.equal(longRenames.get(longFile), `deliverables/I101/${expectedDigest}-1`);

      // (c) Invalid / non-portable parent paths still fail closed
      for (const badPaths of [
        ['../escape/topic', '../escape/topic/child'],
        ['deliverables/.hidden/topic', 'deliverables/.hidden/topic/child'],
      ]) {
        assert.throws(() => backupReportRenames(badPaths), /Invalid workspace backup report name/);
      }
    });

    it('remaps Windows backslash ![[deliverables\\...]] references across remapBackupReportPaths and end-to-end exportWorkspace + stageWorkspaceBackup', async () => {
      // Direct unit check on extensionless + HTML backslash embeds
      const unitRenames = backupReportRenames([
        'deliverables/I101/topic',
        'deliverables/I101/topic/a.md',
        'deliverables/I101/chart.html',
        'deliverables/I101/chart.html/b.md',
      ]);
      assert.equal(unitRenames.get('deliverables/I101/topic'), 'deliverables/I101/topic-1');
      assert.equal(unitRenames.get('deliverables/I101/chart.html'), 'deliverables/I101/chart-1.html');

      const msgRow: Record<string, unknown> = {
        text: 'Refs: ![[deliverables\\I101\\topic]] and ![[deliverables\\I101\\chart.html#sec-2|Chart View]]',
        summary: 'Summary ![[deliverables/I101/chart.html]]',
      };
      remapBackupReportPaths('inbox', msgRow, unitRenames);
      assert.equal(
        msgRow.text,
        'Refs: ![[deliverables/I101/topic-1]] and ![[deliverables/I101/chart-1.html#sec-2|Chart View]]',
      );
      assert.equal(msgRow.summary, 'Summary ![[deliverables/I101/chart-1.html]]');

      // End-to-end exportWorkspace(includeAttachments: true) with file/dir collision across two roots + backslash embeds + secret redaction
      const env = makeStoreEnv('export-e2e-');
      const rootA = makeTempDir('export-rootA-');
      const rootB = makeTempDir('export-rootB-');
      const t0 = 1_774_500_000_000;

      // rootA has file `deliverables/topic.html`; rootB has directory `deliverables/topic.html/sub.md`
      fs.mkdirSync(path.join(rootA, 'deliverables', 'I101'), { recursive: true });
      fs.writeFileSync(path.join(rootA, 'deliverables', 'I101', 'topic.html'), '<!doctype html><title>Topic</title>');
      fs.mkdirSync(path.join(rootB, 'deliverables', 'I101', 'topic.html'), { recursive: true });
      fs.writeFileSync(path.join(rootB, 'deliverables', 'I101', 'topic.html', 'sub.md'), '# Sub-report\n');

      const k = openKernelDb(env.dbPath);
      try {
        k.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
             VALUES ('agent1', 'root', 'Master', 'idle', ?, ?)`,
          )
          .run(rootA, t0);

        k.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, created_by, created_at, updated_at, meta)
             VALUES ('I101', 101, 'Export Collision Issue', ?, 'doing', 1, 'user', ?, ?, ?)`,
          )
          .run(
            'Overview ![[deliverables\\I101\\topic.html#sec1|Win Embed]] key=sk_live_' + '1234567890abcdef12345678',
            t0,
            t0,
            JSON.stringify({ result: 'Final ![[deliverables\\I101\\topic.html]]' }),
          );

        k.raw
          .prepare(
            `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, delivered_at, created_at)
             VALUES (1, 'user', 'agent1', 'issue_say', 'I101', ?, ?, ?, ?)`,
          )
          .run(JSON.stringify({ text: 'Delivered ![[deliverables\\I101\\topic.html|Open]]' }), t0, t0, t0);

        k.raw
          .prepare(
            `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
             VALUES ('issue', 'I101', 1, 'deliverables\\I101\\topic.html', 'topic.html', 'html', 'embed', 'body:I101', 'agent1', ?, 0, 'Topic')`,
          )
          .run(t0);
      } finally {
        k.close();
      }

      const chunks: Buffer[] = [];
      for await (const chunk of exportWorkspace(env.dbPath, {
        includeAttachments: true,
        historicalWorkFileRoots: [rootB],
        env: {},
      })) {
        chunks.push(chunk);
      }
      const backupBytes = Buffer.concat(chunks);
      const exported = JSON.parse(backupBytes.toString('utf8')) as {
        version: number;
        attachmentsComplete: boolean;
        issues: Array<{ id: string; body: string; result: string | null }>;
        inbox: Array<{ seq: number; text: string }>;
        deliverables: Array<{ file_path: string; file_name: string }>;
        reportFiles: Array<{ path: string; omitted?: string }>;
      };

      assert.equal(exported.version, 3);
      assert.equal(exported.attachmentsComplete, true);
      assert.equal(
        exported.issues[0]?.body,
        'Overview ![[deliverables/I101/topic-1.html#sec1|Win Embed]] key=[REDACTED]',
      );
      assert.equal(exported.issues[0]?.result, 'Final ![[deliverables/I101/topic-1.html]]');
      assert.equal(exported.inbox[0]?.text, 'Delivered ![[deliverables/I101/topic-1.html|Open]]');
      assert.equal(exported.deliverables[0]?.file_path, 'deliverables/I101/topic-1.html');
      assert.equal(exported.deliverables[0]?.file_name, 'topic-1.html');

      const reportFilePaths = exported.reportFiles.map((r) => r.path).sort();
      assert.deepEqual(reportFilePaths, [
        'deliverables/I101/topic-1.html',
        'deliverables/I101/topic.html/sub.md',
      ]);
      assert.equal(
        exported.reportFiles.some((r) => r.omitted !== undefined),
        false,
        'Backslash embedded deliverable already present on disk must not emit spurious missing omission',
      );

      // Verify stageWorkspaceBackup accepts the exported v3 stream cleanly
      const restoreWorkspace = path.join(makeTempDir('restore-parent-'), 'workspace');
      fs.mkdirSync(restoreWorkspace, { recursive: true });
      const staged = await stageWorkspaceBackup(
        restoreWorkspace,
        (async function* () {
          yield backupBytes;
        })(),
        async () => 'committed' as const,
      );
      assert.equal(staged.result, 'committed');
      assert.equal(staged.incomplete, false);
      assert.equal(staged.files, 2);
    });
  });
});
