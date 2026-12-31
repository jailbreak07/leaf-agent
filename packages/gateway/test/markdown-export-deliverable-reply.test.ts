import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fetchJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

test('GET /api/workspace/export?format=markdown includes main-chat page/reply deliverable_reply and isolates single-issue exports', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-md-deliv-reply-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let mainReportFile = '';
  let issueReportFile = '';
  let mainReportSeq = 0;

  const stack = await startGatewayStack({
    dir,
    createWorkDir: true,
    seed: (db, paths) => {
      const now = Date.now();
      mainReportFile = path.join(paths.workDir, 'deliverables', 'main-report.html');
      issueReportFile = path.join(paths.workDir, 'deliverables', 'I1', 'issue-report.html');
      fs.mkdirSync(path.dirname(mainReportFile), { recursive: true });
      fs.mkdirSync(path.dirname(issueReportFile), { recursive: true });
      fs.writeFileSync(mainReportFile, '<!doctype html><html><body><h1>Main Report</h1></body></html>\n');
      fs.writeFileSync(issueReportFile, '<!doctype html><html><body><h1>Issue Report</h1></body></html>\n');

      db.raw.prepare("INSERT INTO actors(id,kind,name,work_dir,updated_at) VALUES ('root','root','Leaf',?,?)").run(paths.workDir, now);
      db.raw.prepare("INSERT INTO issues(id,num,title,body,status,assignee_id,created_by,created_at,updated_at) VALUES ('I1',1,'Ship checklist',?,'doing','root','root',?,?)")
        .run(`请查看报告 ![[deliverables/I1/issue-report.html]]`, now, now);

      const info = db.raw
        .prepare(
          `INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,created_at,deliver_at)
           VALUES ('user','root','message',NULL,?,?,?)`,
        )
        .run(JSON.stringify({ text: '主对话报告 ![[deliverables/main-report.html]]' }), now, now);
      mainReportSeq = Number(info.lastInsertRowid);

      db.raw
        .prepare(
          `INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source)
           VALUES ('inbox',?,0,'deliverables/main-report.html','main-report.html','html','embed',?,'root',?,1,'主对话报告',?,0)`,
        )
        .run(String(mainReportSeq), `inbox:${mainReportSeq}`, now, now);

      db.raw
        .prepare(
          `INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,message_id,from_actor,at,from_feed,title,human_exposed_at,removed_from_source)
           VALUES ('issue','I1',0,'deliverables/I1/issue-report.html','issue-report.html','html','embed','body:I1','root',?,0,'工单报告',?,0)`,
        )
        .run(now, now);

      // Direct issue-bound deliverable_reply row to verify single-issue & full export deduplication
      db.raw
        .prepare(
          `INSERT INTO inbox(target_actor_id,sender_id,kind,ref_id,payload,created_at,deliver_at)
           VALUES ('root','user','deliverable_reply','I1',?,?,?)`,
        )
        .run(
          JSON.stringify({
            text: '工单历史 deliverable_reply 批复',
            deliverablePath: 'deliverables/I1/issue-report.html',
            source: 'deliverable_page_reply',
          }),
          now + 10,
          now + 10,
        );
    },
    gatewayOptions: { requireAuth: false },
    kernelOptions: { idleSweepIntervalMs: 0 },
  });
  t.after(() => stack.cleanup());

  const originHeaders = { Origin: stack.baseUrl, 'Content-Type': 'application/json' };

  // 1. Submit real standalone page/reply on the non-issue main-chat deliverable
  const mainReplyRes = await fetchJson(
    `${stack.baseUrl}/api/deliverables/${encodeURIComponent('deliverables/main-report.html')}/1/page/reply`,
    {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ text: '暂缓发布：等待补充灰度指标' }),
    },
  );
  assert.equal(mainReplyRes.status, 200);
  const mainReplySeq = Number(mainReplyRes.body.inboxSeq);
  assert.ok(Number.isSafeInteger(mainReplySeq) && mainReplySeq > mainReportSeq);

  const persistedMainReply = stack.db.raw
    .prepare('SELECT kind, ref_id, target_actor_id, sender_id FROM inbox WHERE seq = ?')
    .get(mainReplySeq) as { kind: string; ref_id: string | null; target_actor_id: string; sender_id: string } | undefined;
  assert.ok(persistedMainReply);
  assert.deepEqual({ ...persistedMainReply }, {
    kind: 'deliverable_reply',
    ref_id: `inbox:${mainReportSeq}`,
    target_actor_id: 'root',
    sender_id: 'user',
  });

  // 2. Submit real standalone page/reply on the issue deliverable
  const issueReplyRes = await fetchJson(
    `${stack.baseUrl}/api/deliverables/${encodeURIComponent('deliverables/I1/issue-report.html')}/1/page/reply`,
    {
      method: 'POST',
      headers: originHeaders,
      body: JSON.stringify({ text: '工单报告审批通过' }),
    },
  );
  assert.equal(issueReplyRes.status, 200);
  const issueReplySeq = Number(issueReplyRes.body.inboxSeq);
  assert.ok(Number.isSafeInteger(issueReplySeq) && issueReplySeq > mainReplySeq);

  // 3. Full workspace Markdown export must include main-chat deliverable_reply in main chat only, and issue replies in I1 only
  const fullRes = await fetch(`${stack.baseUrl}/api/workspace/export?format=markdown`);
  assert.equal(fullRes.status, 200);
  const fullMd = await fullRes.text();
  const issueSectionIdx = fullMd.indexOf('\n## 工单\n');
  assert.ok(issueSectionIdx > 0, 'expected issue section in full markdown export');
  const mainSection = fullMd.slice(0, issueSectionIdx);
  const issueSection = fullMd.slice(issueSectionIdx);

  assert.match(mainSection, new RegExp(`\\[inbox:user:${mainReportSeq}\\]`));
  assert.match(mainSection, new RegExp(`\\[inbox:root:${mainReplySeq}\\]`));
  assert.match(mainSection, new RegExp(`回复目标：\`inbox:${mainReportSeq}\` · 交付物：\`deliverables/main-report\\.html\``));
  assert.match(mainSection, /暂缓发布：等待补充灰度指标/);
  assert.ok(mainSection.indexOf(`[inbox:user:${mainReportSeq}]`) < mainSection.indexOf(`[inbox:root:${mainReplySeq}]`));

  assert.equal(issueSection.includes('暂缓发布：等待补充灰度指标'), false);
  assert.equal(issueSection.includes(`### inbox:${mainReportSeq}`), false);
  assert.equal(mainSection.includes('工单历史 deliverable_reply 批复'), false);
  assert.equal(mainSection.includes('工单报告审批通过'), false);
  assert.equal(fullMd.split('工单历史 deliverable_reply 批复').length - 1, 1);
  assert.equal(fullMd.split('工单报告审批通过').length - 1, 1);
  assert.match(issueSection, new RegExp(`\\[inbox:root:${issueReplySeq}\\]`));

  // 4. Single-issue Markdown export must include I1's replies and NEVER leak the main-chat deliverable_reply
  const issueRes = await fetch(`${stack.baseUrl}/api/workspace/export?format=markdown&issue=I1`);
  assert.equal(issueRes.status, 200);
  const issueMd = await issueRes.text();
  assert.match(issueMd, /^## I1 · Ship checklist$/m);
  assert.equal(issueMd.split('工单历史 deliverable_reply 批复').length - 1, 1);
  assert.equal(issueMd.split('工单报告审批通过').length - 1, 1);
  assert.equal(issueMd.includes('暂缓发布：等待补充灰度指标'), false);
  assert.equal(issueMd.includes(`inbox:root:${mainReplySeq}`), false);
});
