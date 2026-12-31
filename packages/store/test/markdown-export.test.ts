import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { exportWorkspaceMarkdown } from '../src/markdown-export.ts';

function buildSyntheticSecrets() {
  return {
    openai: ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-'),
    anthropic: ['sk', 'ant', 'api03', '1234567890abcdef'].join('-'),
    openrouter: ['sk', 'or', 'v1', '1234567890abcdef1234567890abcdef'].join('-'),
    stripe: ['sk', 'live', '1234567890abcdef12345678'].join('_'),
    github: ['ghp', '1234567890abcdefghij'].join('_'),
    aws: ['AK', 'IAIOSFODNN7EXAMPLE'].join(''),
    jwt: ['eyJ', 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123'].join(''),
    pem: ['-----BEGIN ', 'RSA PRIVATE KEY-----\nprivate-key-content\n-----END RSA PRIVATE KEY-----'].join(''),
  };
}

describe('workspace Markdown export', () => {
  it('uses ref/source indexes for single-issue replies and deliverables', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-markdown-export-plan-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const keys = ['I1', 'i1', ' I1', 'i1 ', ' I1 '];
      const placeholders = keys.map(() => '?').join(',');
      const inboxPlan = db.raw.prepare(
        `EXPLAIN QUERY PLAN SELECT seq FROM inbox WHERE ref_id IN (${placeholders})`,
      ).all(...keys) as Array<{ detail?: string }>;
      const deliverablePlan = db.raw.prepare(
        `EXPLAIN QUERY PLAN SELECT file_path FROM deliverables
         WHERE source_kind = 'issue' AND source_id IN (${placeholders})
           AND COALESCE(removed_from_source, 0) = 0`,
      ).all(...keys) as Array<{ detail?: string }>;
      const inboxDetails = inboxPlan.map((row) => String(row.detail ?? '')).join('\n');
      const deliverableDetails = deliverablePlan.map((row) => String(row.detail ?? '')).join('\n');
      assert.match(inboxDetails, /idx_inbox_ref_id/);
      assert.match(deliverableDetails, /sqlite_autoindex_deliverables_1/);
      assert.doesNotMatch(inboxDetails, /SCAN inbox/i);
      assert.doesNotMatch(deliverableDetails, /SCAN deliverables/i);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps chronological main-chat text, emits target-actor ctx show anchors, and omits empty issue section', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-markdown-export-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const insert = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?)`,
      );
      insert.run('root', 'user', 'user_message', JSON.stringify({ text: 'first' }), 10, 10);
      insert.run('user', 'root', 'message', JSON.stringify({ text: 'second' }), 20, 20);
      const markdown = exportWorkspaceMarkdown(db.raw);
      assert.match(markdown, /\[inbox:root:1\]/);
      assert.match(markdown, /\[inbox:user:2\]/);
      assert.doesNotMatch(markdown, /\[inbox:user:1\]/);
      assert.doesNotMatch(markdown, /\[inbox:root:2\]/);
      assert.doesNotMatch(markdown, /^## 工单$/m);
      assert.ok(markdown.indexOf('first') < markdown.indexOf('second'));
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes internal timer entries and exports full issue discussions including issue.request and issue.comment', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-markdown-export-full-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const insertInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('I1', 1, 'Release checklist', 'Verify docs and changelog.', 'doing', 100, 100);
      db.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, title)
         VALUES ('issue', 'I1', 1, 'deliverables/I1/report.md', 'report.md', 'md', 'deliverable', 'm1', 'root', 120, '')`,
      ).run();

      insertInbox.run('root', 'user', 'user_message', null, JSON.stringify({ text: 'main question' }), 10, 10);
      insertInbox.run('root', 'root', 'timer', null, JSON.stringify({ text: 'internal heartbeat check' }), 15, 15);
      insertInbox.run('root', 'root', 'alarm', null, JSON.stringify({ text: 'internal alarm' }), 16, 16);
      insertInbox.run('user', 'root', 'message', null, JSON.stringify({ text: 'main answer' }), 20, 20);
      insertInbox.run('user', 'root', 'issue.request', 'I1', JSON.stringify({ text: 'Ready to cut tag?', requestRef: 'Q1' }), 30, 30);
      insertInbox.run('root', 'user', 'issue_say', 'I1', JSON.stringify({ text: 'Yes, proceed.' }), 40, 40);
      insertInbox.run('user', 'root', 'issue.comment', 'I1', JSON.stringify({ text: 'Checklist note added.' }), 50, 50);
      insertInbox.run('root', 'user', 'issue.approved', 'I1', JSON.stringify({ note: 'Approved release' }), 60, 60);
      insertInbox.run('user', 'root', 'issue.closed', 'I1', JSON.stringify({ status: 'done', summary: 'Shipped cleanly' }), 70, 70);
      insertInbox.run('root', 'root', 'issue_say', 'I1', JSON.stringify({ text: 'silent cc copy', cc: true }), 75, 75);
      insertInbox.run('root', 'root', 'timer', 'I1', JSON.stringify({ text: 'issue timer noise' }), 76, 76);

      const fullMarkdown = exportWorkspaceMarkdown(db.raw);
      assert.match(fullMarkdown, /main question/);
      assert.match(fullMarkdown, /main answer/);
      assert.doesNotMatch(fullMarkdown, /internal heartbeat check/);
      assert.doesNotMatch(fullMarkdown, /internal alarm/);
      assert.doesNotMatch(fullMarkdown, /silent cc copy/);
      assert.doesNotMatch(fullMarkdown, /issue timer noise/);

      assert.match(fullMarkdown, /^## 工单$/m);
      assert.match(fullMarkdown, /^### I1 · Release checklist$/m);
      assert.match(fullMarkdown, /Verify docs and changelog\./);
      assert.match(fullMarkdown, /Ready to cut tag\?/);
      assert.match(fullMarkdown, /Yes, proceed\./);
      assert.match(fullMarkdown, /Checklist note added\./);
      assert.match(fullMarkdown, /Approved release/);
      assert.match(fullMarkdown, /Shipped cleanly/);
      assert.match(fullMarkdown, /- \[report\.md\]\(deliverables\/I1\/report\.md\)/);
      assert.match(fullMarkdown, /\[inbox:root:1\]/);
      assert.match(fullMarkdown, /\[inbox:user:4\]/);
      assert.match(fullMarkdown, /\[inbox:user:5\]/);
      assert.match(fullMarkdown, /\[inbox:root:6\]/);
      assert.match(fullMarkdown, /\[inbox:user:7\]/);
      assert.match(fullMarkdown, /\[inbox:root:8\]/);
      assert.match(fullMarkdown, /\[inbox:user:9\]/);

      const issueMarkdown = exportWorkspaceMarkdown(db.raw, { issueId: 'I1' });
      assert.match(issueMarkdown, /^## I1 · Release checklist$/m);
      assert.match(issueMarkdown, /Ready to cut tag\?/);
      assert.match(issueMarkdown, /Yes, proceed\./);
      assert.match(issueMarkdown, /Checklist note added\./);
      assert.match(issueMarkdown, /Approved release/);
      assert.match(issueMarkdown, /Shipped cleanly/);
      assert.doesNotMatch(issueMarkdown, /main question/);
      assert.doesNotMatch(issueMarkdown, /silent cc copy/);
      assert.doesNotMatch(issueMarkdown, /issue timer noise/);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts credentials across main chat, issue titles/bodies, comments, and deliverables while preserving benign prose', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-markdown-export-redact-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    const secrets = buildSyntheticSecrets();
    try {
      const insertInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const safeProse = [
        'Basic Overview of sk-learn and sk-image.',
        'Context budget: max_token: 128000 and token: 500 used.',
        'Safe env vars: _MAX_TOKEN_COUNT=128000 and _OPENAI_API_KEY=${OPENAI_API_KEY} and _PIN=-1.',
        'Auth note: cookie: SameSite=Lax; HttpOnly prevents CSRF.',
        '![[deliverables/I1/token=128k-report.md|Budget Report]]',
      ].join('\n');

      const envOpenAiVal = ['env', 'openai', 'val', '91827364'].join('_');
      const underscoreOpenAiVal = ['under', 'openai', 'val', '44556677'].join('_');
      const doubleUnderTokenVal = ['dunder', 'tok', 'val', '77889900'].join('_');
      const underscorePassVal = ['under', 'pass', 'val', '33445566'].join('_');
      const exportUnderKeyVal = ['export', 'under', 'key', '11223344'].join('_');
      const underscoreSessionVal = ['9f8e7d6c5b4a', '3210fedcba99'].join('');

      const issueBody = [
        safeProse,
        `OPENAI_API_KEY=${envOpenAiVal}`,
        `_OPENAI_API_KEY=${underscoreOpenAiVal}`,
        `__SECRET_TOKEN=${doubleUnderTokenVal}`,
        `_CUSTOM_PASSWORD="${underscorePassVal}"`,
        `export _MY_API_KEY=${exportUnderKeyVal}`,
        `Backtick: \`_OPENAI_API_KEY=${underscoreOpenAiVal}\``,
        `_SESSION_ID=${underscoreSessionVal}`,
        `OpenAI: ${secrets.openai}`,
        `Anthropic: ${secrets.anthropic}`,
        `OpenRouter: ${secrets.openrouter}`,
        `Stripe: ${secrets.stripe}`,
        `GitHub: ${secrets.github}`,
        `AWS: ${secrets.aws}`,
        `Auth1: Authorization: Bearer ${secrets.jwt}`,
        'Auth2: Bearer short-token',
        'Auth3: Basic dXNlcjpwYXNz',
        'Cookie: session=abc123def456; csrf=xyz789; HttpOnly',
        'Spaced: api key: spaced_secret_777',
        'Numeric: access_token: 12345 and token=12345',
        'Session: session_id=9f8e7d6c5b4a3210fedcba',
        'Alias: ![[deliverables/I1/sk-learn.md|api_key=alias_secret_666]]',
        secrets.pem,
      ].join('\n');

      db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('I1', 1, `Deploy key=${secrets.openai} _OPENAI_API_KEY=${underscoreOpenAiVal}`, issueBody, 'doing', 100, 100);
      db.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, title)
         VALUES ('issue', 'I1', 1, 'deliverables/I1/token=128k-report.md', 'token=128k-report.md', 'md', 'deliverable', 'm1', 'root', 110, ?)`,
      ).run(`Audit report token=${secrets.github}`);

      insertInbox.run(
        'root',
        'user',
        'user_message',
        null,
        JSON.stringify({
          text: `Main chat secret ${secrets.stripe}, _OPENAI_API_KEY=${underscoreOpenAiVal}, and password="x8B3m6Lp9! Vq0"`,
        }),
        10,
        10,
      );
      insertInbox.run(
        'user',
        'root',
        'issue.request',
        'I1',
        JSON.stringify({ text: `Confirm ${secrets.anthropic} and _MY_API_KEY=${exportUnderKeyVal}` }),
        20,
        20,
      );
      insertInbox.run(
        'root',
        'user',
        'issue.comment',
        'I1',
        JSON.stringify({ text: `Check ${secrets.aws}, __SECRET_TOKEN=${doubleUnderTokenVal}, and /etc/leaf/secret` }),
        30,
        30,
      );
      insertInbox.run(
        'user',
        'root',
        'message',
        null,
        JSON.stringify({ text: '/etc/leaf/private-config' }),
        40,
        40,
      );

      for (const markdown of [exportWorkspaceMarkdown(db.raw), exportWorkspaceMarkdown(db.raw, { issueId: 'I1' })]) {
        assert.match(markdown, /\[REDACTED\]/);
        assert.match(markdown, /\[REDACTED_PRIVATE_KEY\]/);
        assert.ok(markdown.includes('Basic Overview of sk-learn and sk-image.'));
        assert.ok(markdown.includes('max_token: 128000 and token: 500 used.'));
        assert.ok(markdown.includes('Safe env vars: _MAX_TOKEN_COUNT=128000 and _OPENAI_API_KEY=${OPENAI_API_KEY} and _PIN=-1.'));
        assert.ok(markdown.includes('Backtick: `_OPENAI_API_KEY=[REDACTED]`'));
        assert.ok(markdown.includes('cookie: SameSite=Lax; HttpOnly prevents CSRF.'));
        assert.ok(markdown.includes('![[deliverables/I1/token=128k-report.md|Budget Report]]'));
        assert.ok(markdown.includes('(deliverables/I1/token=128k-report.md)'));

        for (const leaked of [
          envOpenAiVal,
          underscoreOpenAiVal,
          doubleUnderTokenVal,
          underscorePassVal,
          exportUnderKeyVal,
          underscoreSessionVal,
          secrets.openai,
          secrets.anthropic,
          secrets.openrouter,
          secrets.stripe,
          secrets.github,
          secrets.aws,
          'signature123',
          'private-key-content',
          'short-token',
          'dXNlcjpwYXNz',
          'abc123def456',
          'xyz789',
          'spaced_secret_777',
          '12345',
          '9f8e7d6c5b4a3210fedcba',
          'alias_secret_666',
          'x8B3m6Lp9',
          '/etc/leaf/private-config',
        ]) {
          assert.equal(markdown.includes(leaked), false, `expected secret to be redacted: ${leaked}`);
        }
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('includes non-issue deliverable_reply and inbox-ref user replies chronologically in main chat without leaking into single-issue exports or duplicating issue replies', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-markdown-export-deliv-reply-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    const stripeKey = ['sk', 'live', '11223344556677889900aabb'].join('_');
    try {
      const insertInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('I1', 1, 'Launch review', 'Issue one body', 'doing', 100, 100);
      db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('I2', 2, 'Secondary check', 'Issue two body', 'doing', 110, 110);

      // seq 1: main-chat report message (no issue)
      insertInbox.run('user', 'root', 'message', null, JSON.stringify({ text: '主对话报告 ![[deliverables/main-report.html]]' }), 10, 10);
      // seq 2: main-chat deliverable_reply pointing to inbox:1
      insertInbox.run(
        'root',
        'user',
        'deliverable_reply',
        'inbox:1',
        JSON.stringify({
          text: `暂缓发布，先核对 ${stripeKey}`,
          file: 'deliverables/main-report.html',
          deliverablePath: 'deliverables/main-report.html',
          version: 1,
          about: 'inbox:1',
          source: 'deliverable_page_reply',
        }),
        20,
        20,
      );
      // seq 3: main-chat deliverable_reply with empty ref_id
      insertInbox.run(
        'root',
        'user',
        'deliverable_reply',
        null,
        JSON.stringify({
          text: '无 ref_id 的主对话交付物批复',
          deliverablePath: 'deliverables/null-ref-report.html',
          source: 'deliverable_page_reply',
        }),
        30,
        30,
      );
      // seq 4: standalone deliverable_reply whose ref_id equals deliverablePath (no origin message)
      insertInbox.run(
        'root',
        'user',
        'deliverable_reply',
        'deliverables/standalone.html',
        JSON.stringify({
          text: '独立交付物无来源消息批复',
          file: 'deliverables/standalone.html',
          deliverablePath: 'deliverables/standalone.html',
          about: null,
          source: 'deliverable_page_reply',
        }),
        40,
        40,
      );
      // seq 5: main-chat user_message referencing inbox:1
      insertInbox.run(
        'root',
        'user',
        'user_message',
        'inbox:1',
        JSON.stringify({ text: '主对话引用 inbox:1 的追问' }),
        50,
        50,
      );
      // seq 6: silent CC deliverable_reply must stay excluded
      insertInbox.run(
        'root',
        'user',
        'deliverable_reply',
        'inbox:1',
        JSON.stringify({ text: 'silent deliverable cc copy', cc: true }),
        55,
        55,
      );
      // seq 7: issue-bound deliverable_reply (lowercase ref_id variant)
      insertInbox.run(
        'worker-a',
        'user',
        'deliverable_reply',
        'i1',
        JSON.stringify({
          text: '工单 I1 的 deliverable_reply 批复',
          deliverablePath: 'deliverables/I1/spec.html',
          source: 'deliverable_page_reply',
        }),
        60,
        60,
      );
      // seq 8: issue-bound issue_say from deliverable page reply
      insertInbox.run(
        'worker-a',
        'user',
        'issue_say',
        'I1',
        JSON.stringify({
          text: '工单 I1 的 issue_say 交付物批复',
          deliverablePath: 'deliverables/I1/spec.html',
          about: 'inbox:10',
          source: 'deliverable_page_reply',
          issueId: 'I1',
        }),
        70,
        70,
      );
      // seq 9: deliverable_reply with sensitive absolute path must redact secret path
      insertInbox.run(
        'root',
        'user',
        'deliverable_reply',
        'message102',
        JSON.stringify({
          text: '旧消息来源的交付物批复',
          deliverablePath: '/etc/leaf/private-report.html',
          about: 'message102',
          source: 'deliverable_page_reply',
        }),
        80,
        80,
      );

      const fullMarkdown = exportWorkspaceMarkdown(db.raw);
      const issueSectionIdx = fullMarkdown.indexOf('\n## 工单\n');
      assert.ok(issueSectionIdx > 0, 'full export should contain issue section');
      const mainSection = fullMarkdown.slice(0, issueSectionIdx);
      const issueSection = fullMarkdown.slice(issueSectionIdx);

      // Main-chat timeline includes all non-issue deliverable_reply & inbox-ref user_message in chronological order
      assert.match(mainSection, /\[inbox:user:1\]/);
      assert.match(mainSection, /\[inbox:root:2\]/);
      assert.match(mainSection, /回复目标：`inbox:1` · 交付物：`deliverables\/main-report\.html`/);
      assert.match(mainSection, /暂缓发布，先核对 \[REDACTED\]/);
      assert.equal(fullMarkdown.includes(stripeKey), false);
      assert.match(mainSection, /\[inbox:root:3\]/);
      assert.match(mainSection, /交付物：`deliverables\/null-ref-report\.html`/);
      assert.match(mainSection, /无 ref_id 的主对话交付物批复/);
      assert.match(mainSection, /\[inbox:root:4\]/);
      assert.match(mainSection, /交付物：`deliverables\/standalone\.html`/);
      assert.doesNotMatch(mainSection, /回复目标：`deliverables\/standalone\.html`/);
      assert.match(mainSection, /\[inbox:root:5\]/);
      assert.match(mainSection, /回复目标：`inbox:1`\n\n主对话引用 inbox:1 的追问/);
      assert.match(mainSection, /\[inbox:root:9\]/);
      assert.match(mainSection, /回复目标：`message102` · 交付物：`\[REDACTED\]`/);
      assert.equal(fullMarkdown.includes('/etc/leaf/private-report.html'), false);
      assert.doesNotMatch(fullMarkdown, /silent deliverable cc copy/);

      // Chronological order in main chat: seq 1 < 2 < 3 < 4 < 5 < 9
      const positions = [
        mainSection.indexOf('[inbox:user:1]'),
        mainSection.indexOf('[inbox:root:2]'),
        mainSection.indexOf('[inbox:root:3]'),
        mainSection.indexOf('[inbox:root:4]'),
        mainSection.indexOf('[inbox:root:5]'),
        mainSection.indexOf('[inbox:root:9]'),
      ];
      for (let i = 1; i < positions.length; i++) {
        assert.ok(positions[i - 1]! >= 0 && positions[i]! > positions[i - 1]!, `expected chronological main order: ${JSON.stringify(positions)}`);
      }

      // Main-chat deliverable_reply entries must NOT leak into issue section or orphan issue headers
      assert.doesNotMatch(issueSection, /### inbox:1/);
      assert.doesNotMatch(issueSection, /### message102/);
      assert.doesNotMatch(issueSection, /暂缓发布/);
      assert.doesNotMatch(issueSection, /独立交付物无来源消息批复/);

      // Issue-bound deliverable_reply & issue_say must appear ONCE under I1 and NEVER in main chat
      assert.equal(mainSection.includes('工单 I1 的 deliverable_reply 批复'), false);
      assert.equal(mainSection.includes('工单 I1 的 issue_say 交付物批复'), false);
      assert.equal(fullMarkdown.split('工单 I1 的 deliverable_reply 批复').length - 1, 1);
      assert.equal(fullMarkdown.split('工单 I1 的 issue_say 交付物批复').length - 1, 1);
      assert.match(issueSection, /\[inbox:worker-a:7\]/);
      assert.match(issueSection, /交付物：`deliverables\/I1\/spec\.html`\n\n工单 I1 的 deliverable_reply 批复/);
      assert.match(issueSection, /\[inbox:worker-a:8\]/);
      assert.match(issueSection, /回复目标：`inbox:10` · 交付物：`deliverables\/I1\/spec\.html`/);

      // Single-issue export for I1 includes I1's deliverable_reply & issue_say, never main-chat replies
      const issue1Markdown = exportWorkspaceMarkdown(db.raw, { issueId: 'I1' });
      assert.equal(issue1Markdown.split('工单 I1 的 deliverable_reply 批复').length - 1, 1);
      assert.equal(issue1Markdown.split('工单 I1 的 issue_say 交付物批复').length - 1, 1);
      assert.equal(issue1Markdown.includes('暂缓发布'), false);
      assert.equal(issue1Markdown.includes('无 ref_id 的主对话交付物批复'), false);
      assert.equal(issue1Markdown.includes('独立交付物无来源消息批复'), false);
      assert.equal(issue1Markdown.includes('主对话引用 inbox:1 的追问'), false);
      assert.equal(issue1Markdown.includes('旧消息来源的交付物批复'), false);

      // Single-issue export for I2 includes neither I1 replies nor main-chat deliverable replies
      const issue2Markdown = exportWorkspaceMarkdown(db.raw, { issueId: 'I2' });
      assert.equal(issue2Markdown.includes('工单 I1 的 deliverable_reply 批复'), false);
      assert.equal(issue2Markdown.includes('暂缓发布'), false);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
