import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ImStateStore, type WireIssue } from '../../gateway/src/index.ts';
import {
  FEISHU_POST_MAX_BYTES,
  FEISHU_POST_MAX_CHARS,
  FeishuAdapter,
  buildIssueReminderCard,
  buildSystemAlertCard,
  formatFeishuMediaFallbackReason,
  formatOwnerFacingSenderLabel,
  larkMarkdown,
  linkifyFeishuIssueRefs,
  literalTildes,
  splitFeishuMarkdown,
} from '../src/index.ts';
import { findInlineCodeSpans } from '../../platform/src/markdown-spans.ts';
import { extractAndStripEmbeddedLocalMedia } from '../src/message-parser.ts';
import { SAMPLE_PNG as VALID_PNG, createTmpTracker, makeWireIssue } from './helpers.ts';

const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf8');
const tmp = createTmpTracker();
const mkTmp = tmp.mkTmp;
afterEach(() => tmp.cleanup());

function makeIssue(overrides: Partial<WireIssue> = {}): WireIssue {
  return makeWireIssue({
    id: 'I3510',
    title: 'Feishu issue link mismatch',
    body: 'Check button URL and prose references.',
    status: 'doing',
    assignee_id: 'agent1',
    created_at: Date.UTC(2026, 11, 11, 10, 0, 0),
    updated_at: Date.UTC(2026, 11, 11, 10, 0, 0),
    ...overrides,
  });
}

interface CapturedMessage {
  url: string;
  msgType: string;
  receiveId?: string;
  uuid?: string;
  content: Record<string, unknown>;
}

interface CapturedUpload {
  endpoint: string;
}

async function startMockFeishuMediaServer() {
  const messages: CapturedMessage[] = [];
  const uploads: CapturedUpload[] = [];
  let msgSeq = 0;
  let uploadSeq = 0;
  let failNextImageUploads = 0;
  let failNextFileUploads = 0;

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'POST' && url === '/auth/v3/tenant_access_token/internal') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            tenant_access_token: 't-i3576-token',
            expire: 7200,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url === '/im/v1/images') {
        uploads.push({ endpoint: url });
        if (failNextImageUploads > 0) {
          failNextImageUploads -= 1;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 50000, msg: 'transient image upload failure' }));
          return;
        }
        uploadSeq += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { image_key: `img_i3576_${uploadSeq}` } }));
        return;
      }

      if (req.method === 'POST' && url === '/im/v1/files') {
        uploads.push({ endpoint: url });
        if (failNextFileUploads > 0) {
          failNextFileUploads -= 1;
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 50000, msg: 'transient file upload failure' }));
          return;
        }
        uploadSeq += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { file_key: `file_i3576_${uploadSeq}` } }));
        return;
      }

      if (req.method === 'POST' && url.startsWith('/im/v1/messages')) {
        msgSeq += 1;
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const content =
          typeof body.content === 'string'
            ? (JSON.parse(body.content) as Record<string, unknown>)
            : {};
        messages.push({
          url,
          msgType: String(body.msg_type ?? ''),
          receiveId: typeof body.receive_id === 'string' ? body.receive_id : undefined,
          uuid: typeof body.uuid === 'string' ? body.uuid : undefined,
          content,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { message_id: `om_i3576_${msgSeq}` } }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: `Not found: ${url}` }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;

  return {
    apiBase: `http://127.0.0.1:${addr.port}`,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    messages,
    uploads,
    reset() {
      messages.length = 0;
      uploads.length = 0;
    },
    setFailNextImageUploads(n: number) {
      failNextImageUploads = n;
    },
    setFailNextFileUploads(n: number) {
      failNextFileUploads = n;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function getPostMarkdown(msg: CapturedMessage): string {
  const zhCn = msg.content.zh_cn as { content: Array<Array<{ tag: string; text: string }>> };
  return zhCn.content[0]![0]!.text;
}

describe('Feishu outbound ![[...]] local-media stripping and issue-embed formatting', () => {
  let tmpDir: string;
  let workDir: string;
  let imgPath: string;
  let pdfPath: string;
  let mock: Awaited<ReturnType<typeof startMockFeishuMediaServer>>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3576-feishu-'));
    workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    imgPath = path.join(workDir, 'preview.png');
    pdfPath = path.join(workDir, 'report.pdf');
    fs.writeFileSync(imgPath, VALID_PNG);
    fs.writeFileSync(pdfPath, VALID_PDF);
    mock = await startMockFeishuMediaServer();
  });

  afterEach(async () => {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(a) strips extracted ![[/abs/path/img.png]] from mixed prose, collapses excess newlines, and sends native attachment', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i3576',
      appSecret: 'sec_i3576',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const missingPath = path.join(workDir, 'does-not-exist.png');
    const mixedText = [
      '第一段说明：图表已生成。',
      '',
      `![[${imgPath}]]`,
      '',
      `![[${imgPath}|重复引用也应剥离]]`,
      '',
      `不存在的路径保持原样：![[${missingPath}]]`,
      '',
      `![[${pdfPath}]]   `,
    ].join('\n');

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: mixedText,
      idempotencyKey: 'i3576-mixed-1',
    });

    assert.equal(receipt.ok, true);
    assert.equal(mock.uploads.length, 2, 'image and pdf should each be uploaded once');
    assert.equal(mock.uploads[0]!.endpoint, '/im/v1/images');
    assert.equal(mock.uploads[1]!.endpoint, '/im/v1/files');

    assert.equal(mock.messages.length, 3, 'should send 1 cleaned markdown post + 1 image + 1 file');
    assert.equal(mock.messages[0]!.msgType, 'post');
    assert.equal(mock.messages[1]!.msgType, 'image');
    assert.equal(mock.messages[1]!.content.image_key, 'img_i3576_1');
    assert.equal(mock.messages[2]!.msgType, 'file');
    assert.equal(mock.messages[2]!.content.file_key, 'file_i3576_2');

    const renderedText = getPostMarkdown(mock.messages[0]!);
    assert.equal(renderedText.includes(imgPath), false, 'raw extracted image path must not leak into chat bubble');
    assert.equal(renderedText.includes(pdfPath), false, 'raw extracted file path must not leak into chat bubble');
    assert.equal(renderedText.includes('\n\n\n'), false, '3+ consecutive newlines must be collapsed to \\n\\n');
    assert.equal(renderedText, renderedText.trimEnd(), 'trailing whitespace must be trimmed');
    assert.equal(
      renderedText,
      `第一段说明：图表已生成。\n\n[配图 1]\n\n[配图 1：重复引用也应剥离]\n\n不存在的路径保持原样：![[${missingPath}]]`,
    );
  });

  it('(a-2) preserves inline image anchors at paragraph positions and tidies surrounding spaces', () => {
    const leadingRes = extractAndStripEmbeddedLocalMedia(`![[${imgPath}]]\n\n上方是最终效果`);
    assert.equal(leadingRes.attachments.length, 1);
    assert.equal(leadingRes.cleanedText, '[配图 1]\n\n上方是最终效果');

    const inlineRes = extractAndStripEmbeddedLocalMedia(`请看图 ![[${imgPath}]] 已确认`);
    assert.equal(inlineRes.attachments.length, 1);
    assert.equal(inlineRes.cleanedText, '请看图 [配图 1] 已确认');
  });

  it('(b) standalone ![[/abs/path/img.png]] sends ONLY image attachment (0 empty text bubble) with idempotency receipt', async () => {
    const stateStore = new ImStateStore(path.join(tmpDir, 'im-state.db'));
    try {
      const adapter = new FeishuAdapter({
        appId: 'cli_i3576',
        appSecret: 'sec_i3576',
        apiBase: mock.apiBase,
        defaultChatId: 'oc_chat_1',
        uploadRoots: [workDir],
        stateStore,
      });

      const first = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: `  ![[${imgPath}]]  \n`,
        idempotencyKey: 'i3576-standalone-1',
      });

      assert.equal(first.ok, true);
      assert.equal(first.externalMessageId, 'om_i3576_1');
      assert.equal(mock.uploads.length, 1);
      assert.equal(mock.messages.length, 1, 'must NOT send an empty markdown post message');
      assert.equal(mock.messages[0]!.msgType, 'image');
      assert.equal(mock.messages[0]!.content.image_key, 'img_i3576_1');
      assert.match(mock.messages[0]!.uuid!, /^i3576-standalone-1:att:[a-f0-9]{24}$/);

      // Re-sending with the same idempotencyKey must deduplicate cleanly without re-uploading or re-posting
      const replay = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: `  ![[${imgPath}]]  \n`,
        idempotencyKey: 'i3576-standalone-1',
      });
      assert.equal(replay.ok, true);
      assert.equal(mock.uploads.length, 1, 'replay must not re-upload');
      assert.equal(mock.messages.length, 1, 'replay must not re-send');

      // Multiple standalone embeds with no surrounding prose also emit 0 text bubbles
      const multi = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: `![[${imgPath}]]\n\n![[${pdfPath}]]`,
        idempotencyKey: 'i3576-standalone-multi',
      });
      assert.equal(multi.ok, true);
      assert.equal(mock.messages.length, 3);
      assert.equal(mock.messages[1]!.msgType, 'image');
      assert.equal(mock.messages[2]!.msgType, 'file');

      // When attachments.length === 0, empty text preserves existing send behavior
      const emptyNoAtt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: '',
        idempotencyKey: 'i3576-empty-no-att',
      });
      assert.equal(emptyNoAtt.ok, true);
      assert.equal(mock.messages.length, 4);
      assert.equal(mock.messages[3]!.msgType, 'post');
    } finally {
      stateStore.close();
    }
  });

  it('(c) preserves ![[/abs/path/img.png]] inside inline code and fenced code blocks without uploading or stripping', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i3576',
      appSecret: 'sec_i3576',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const codeOnlyText = [
      `行内单反引号示例：\`![[${imgPath}]]\` 和双反引号 \`\`![[${pdfPath}]]\`\``,
      `行内三反引号示例：\`\`\`![[${imgPath}]]\`\`\``,
      '```md',
      `![[${imgPath}]]`,
      `![[${pdfPath}]]`,
      '```',
      '~~~markdown',
      `![[${imgPath}]]`,
      '~~~',
      '代码里的敏感路径示例：`![[/etc/hosts]]` 不触发上传校验。',
    ].join('\n');

    assert.deepEqual(extractAndStripEmbeddedLocalMedia(codeOnlyText).attachments, []);

    const codeOnlyReceipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: codeOnlyText,
    });
    assert.equal(codeOnlyReceipt.ok, true);
    assert.equal(mock.uploads.length, 0, 'code examples must never be uploaded');
    assert.equal(mock.messages.length, 1);
    assert.equal(mock.messages[0]!.msgType, 'post');
    assert.equal(getPostMarkdown(mock.messages[0]!), codeOnlyText);

    // Mixed: real prose embed IS uploaded & stripped, while same path in code stays untouched
    const mixedWithCode = [
      '真实截图：',
      `![[${imgPath}]]`,
      '',
      `语法说明：\`![[${imgPath}]]\``,
      '```md',
      `![[${imgPath}]]`,
      '```',
    ].join('\n');

    const mixedReceipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: mixedWithCode,
    });
    assert.equal(mixedReceipt.ok, true);
    assert.equal(mock.uploads.length, 1);
    assert.equal(mock.messages.length, 3);
    assert.equal(mock.messages[1]!.msgType, 'post');
    assert.equal(mock.messages[2]!.msgType, 'image');
    assert.equal(
      getPostMarkdown(mock.messages[1]!),
      [
        '真实截图：',
        '[配图 1]',
        '',
        `语法说明：\`![[${imgPath}]]\``,
        '```md',
        `![[${imgPath}]]`,
        '```',
      ].join('\n'),
    );
  });

  it('(d) renders ![[I42]] and ![[I42|标题]] cleanly outside code blocks with and without consoleBaseUrl', async () => {
    const base = 'https://console.example.com/';

    const input = [
      '### ![[I3564]] 与 ![[I3564|Feishu 渲染修复]]',
      '正文引用 ![[I3565]]、**![[I3566|带标题工单]]**、![[I3567|I3567 已含编号]] 以及 [[I3568|普通链接标题]]。',
      '兼容上游预转链：![I3569](https://console.example.com/issue/I3569)，真实图片不变 ![图](https://console.example.com/api/attachments/a.png)。',
      '行内代码 `![[I3570]]` 与 ``![[I3571|标题]]`` 与 `![I3572](https://console.example.com/issue/I3572)` 保持原样。',
      '已有链接 [查看 ![[I3573]]](https://other.example.com/x) 与裸链 https://example.com/?q=![[I3574]] 保持原样。',
      '```md',
      '![[I3575]]',
      '![[I3576|代码块里的标题]]',
      '```',
    ].join('\n');

    const withBase = larkMarkdown(linkifyFeishuIssueRefs(literalTildes(input), base));
    assert.equal(
      withBase,
      [
        '##### [I3564](https://console.example.com/issue/I3564) 与 [I3564 Feishu 渲染修复](https://console.example.com/issue/I3564)',
        '正文引用 [I3565](https://console.example.com/issue/I3565)、**[I3566 带标题工单](https://console.example.com/issue/I3566)**、[I3567 已含编号](https://console.example.com/issue/I3567) 以及 [I3568 普通链接标题](https://console.example.com/issue/I3568)。',
        '兼容上游预转链：[I3569](https://console.example.com/issue/I3569)，真实图片不变 ![图](https://console.example.com/api/attachments/a.png)。',
        '行内代码 `![[I3570]]` 与 ``![[I3571|标题]]`` 与 `![I3572](https://console.example.com/issue/I3572)` 保持原样。',
        '已有链接 [查看 ![[I3573]]](https://other.example.com/x) 与裸链 https://example.com/?q=![[I3574]] 保持原样。',
        '```md',
        '![[I3575]]',
        '![[I3576|代码块里的标题]]',
        '```',
      ].join('\n'),
    );

    // Without consoleBaseUrl: ![[I42]] / ![[I42|标题]] still never leak raw ![[...]] syntax in prose,
    // while inline/fenced code and plain [[I42]] stay untouched.
    const noBaseInput = [
      '请查看 ![[I3564]] 与 **![[I3565|Feishu 渲染]]**，普通引用 [[I3510]] 保持兼容。',
      '代码 `![[I3564]]` 和 `![[I3565|Feishu 渲染]]` 不变。',
      '```',
      '![[I3566|fenced]]',
      '```',
    ].join('\n');
    assert.equal(
      linkifyFeishuIssueRefs(noBaseInput, undefined),
      [
        '请查看 I3564 与 **I3565 Feishu 渲染**，普通引用 [[I3510]] 保持兼容。',
        '代码 `![[I3564]]` 和 `![[I3565|Feishu 渲染]]` 不变。',
        '```',
        '![[I3566|fenced]]',
        '```',
      ].join('\n'),
    );

    // End-to-end adapter.send() combining issue embeds, local media embed, and code examples
    const adapterWithBase = new FeishuAdapter({
      appId: 'cli_i3576',
      appSecret: 'sec_i3576',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
      consoleBaseUrl: 'https://console.example.com',
    });

    const combinedReceipt = await adapterWithBase.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: [
        '已修复 ![[I3564|Feishu 外发渲染]]，效果图如下：',
        '',
        `![[${imgPath}]]`,
        '',
        `代码保留：\`![[I3564]]\` / \`![[${imgPath}]]\``,
      ].join('\n'),
    });
    assert.equal(combinedReceipt.ok, true);
    assert.equal(mock.uploads.length, 1);
    assert.equal(mock.messages.length, 2);
    assert.equal(mock.messages[0]!.msgType, 'post');
    assert.equal(mock.messages[1]!.msgType, 'image');
    assert.equal(
      getPostMarkdown(mock.messages[0]!),
      [
        '已修复 [I3564 Feishu 外发渲染](https://console.example.com/issue/I3564)，效果图如下：',
        '',
        '[配图 1]',
        '',
        `代码保留：\`![[I3564]]\` / \`![[${imgPath}]]\``,
      ].join('\n'),
    );

    // End-to-end adapter.send() without consoleBaseUrl also never leaks raw ![[I42]]
    const adapterNoBase = new FeishuAdapter({
      appId: 'cli_i3576',
      appSecret: 'sec_i3576',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });
    const noBaseReceipt = await adapterNoBase.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: '进展同步：![[I3564]] / ![[I3564|标题]]（代码 `![[I3564]]`）',
    });
    assert.equal(noBaseReceipt.ok, true);
    assert.equal(mock.messages.length, 3);
    assert.equal(
      getPostMarkdown(mock.messages[2]!),
      '进展同步：I3564 / I3564 标题（代码 `![[I3564]]`）',
    );
  });

  it('(e) [B1] normalizes CRLF (\\r\\n) inputs cleanly across local-media stripping, markdown formatting, and adapter.send()', async () => {
    // Mixed CRLF paragraph collapsing & trailing whitespace before \r
    const crlfMixed = `第一段\r\n\r\n![[${imgPath}]]\r\n\r\n第二段`;
    const mixedRes = extractAndStripEmbeddedLocalMedia(crlfMixed);
    assert.equal(mixedRes.attachments.length, 1);
    assert.equal(mixedRes.cleanedText, '第一段\n\n[配图 1]\n\n第二段');
    assert.equal(mixedRes.cleanedText.includes('\r'), false);

    // Leading CRLF embed preserves inline anchor cleanly without leading blank lines
    const crlfLeading = `![[${imgPath}]]\r\n\r\n第二段`;
    assert.equal(extractAndStripEmbeddedLocalMedia(crlfLeading).cleanedText, '[配图 1]\n\n第二段');

    // Inline spaces before \r must be trimmed cleanly
    const crlfTrailingSpace = `请看图 ![[${imgPath}]]   \r\n第二段`;
    assert.equal(extractAndStripEmbeddedLocalMedia(crlfTrailingSpace).cleanedText, '请看图 [配图 1]\n第二段');

    // Code block interior blank lines preserved across CRLF normalization + larkMarkdown
    const crlfWithCode = [
      '# 标题一',
      '## 标题二',
      '',
      '',
      '',
      `![[${imgPath}]]`,
      '',
      '```md',
      'line1',
      '',
      '',
      `![[${imgPath}]]`,
      '```',
    ].join('\r\n');
    const stripped = extractAndStripEmbeddedLocalMedia(crlfWithCode);
    assert.equal(stripped.attachments.length, 1);
    const formatted = larkMarkdown(stripped.cleanedText);
    assert.equal(
      formatted,
      [
        '#### 标题一',
        '',
        '##### 标题二',
        '',
        '[配图 1]',
        '',
        '```md',
        'line1',
        '',
        '',
        `![[${imgPath}]]`,
        '```',
      ].join('\n'),
    );

    // End-to-end adapter.send() with CRLF payload
    const adapter = new FeishuAdapter({
      appId: 'cli_i3576',
      appSecret: 'sec_i3576',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
      consoleBaseUrl: 'https://console.example.com',
    });
    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: `### 汇报\r\n\r\n![[${imgPath}]]\r\n\r\n关联 ![[I3564|修复[P0]]]，耗时 10~20s`,
    });
    assert.equal(receipt.ok, true);
    assert.equal(mock.messages.length, 2);
    assert.equal(mock.messages[0]!.msgType, 'post');
    assert.equal(mock.messages[1]!.msgType, 'image');
    assert.equal(
      getPostMarkdown(mock.messages[0]!),
      '##### 汇报\n\n[配图 1]\n\n关联 [I3564 修复\\[P0\\]](https://console.example.com/issue/I3564)，耗时 10～20s',
    );
  });

  it('(f) [B2] protects CommonMark multi-backtick spans (``x```y`![[I42]]``) and unmatched backticks identically across pipeline', () => {
    const base = 'https://console.example.com';

    // Multi-backtick span containing a longer inner backtick run + single backtick
    const multiTickIssue = '示例 ``x```y`![[I3564]]`` 与正常 ![[I3565]]';
    assert.equal(
      linkifyFeishuIssueRefs(multiTickIssue, base),
      '示例 ``x```y`![[I3564]]`` 与正常 [I3565](https://console.example.com/issue/I3565)',
    );
    assert.equal(
      linkifyFeishuIssueRefs(multiTickIssue, undefined),
      '示例 ``x```y`![[I3564]]`` 与正常 I3565',
    );

    // Unmatched single backtick before a valid double-backtick inline code span
    const unmatchedTick = '含未闭合 ` 符号后接 ``![[I3564]]`` 以及正文 ![[I3565]]';
    assert.equal(
      linkifyFeishuIssueRefs(unmatchedTick, base),
      '含未闭合 ` 符号后接 ``![[I3564]]`` 以及正文 [I3565](https://console.example.com/issue/I3565)',
    );

    // Code span containing a URL must not swallow the following prose issue embed
    const urlInCodeThenEmbed = '`https://example.com/`![[I3564]]';
    assert.equal(
      linkifyFeishuIssueRefs(urlInCodeThenEmbed, base),
      '`https://example.com/`[I3564](https://console.example.com/issue/I3564)',
    );

    // literalTildes also uses CommonMark inline code spans
    assert.equal(
      literalTildes('范围 ``x```y`10~20`` 与正文 30~40'),
      '范围 ``x```y`10~20`` 与正文 30～40',
    );
    assert.equal(
      literalTildes('单反引号 ` 后接 ``10~20`` 与 30~40'),
      '单反引号 ` 后接 ``10~20`` 与 30～40',
    );

    // Local media extraction also protects multi-backtick & unmatched backtick cases
    const mediaCode = `示例 \`\`x\`\`\`y\`![[${imgPath}]]\`\` 与未闭合 \` 后接 \`\`![[${pdfPath}]]\`\``;
    const mediaRes = extractAndStripEmbeddedLocalMedia(mediaCode);
    assert.deepEqual(mediaRes.attachments, []);
    assert.equal(mediaRes.cleanedText, mediaCode);
  });

  it('(g) [B3 + NB3] handles bracket-ending aliases (![[I42|修复[P0]]]), outer brackets, backticks, and URLs in aliases', () => {
    const base = 'https://console.example.com';

    // Bracket-ending alias must not truncate the final `]` or leave a dangling `]`
    assert.equal(
      linkifyFeishuIssueRefs('进度：![[I3564|修复[P0]]]', base),
      '进度：[I3564 修复\\[P0\\]](https://console.example.com/issue/I3564)',
    );
    assert.equal(
      linkifyFeishuIssueRefs('进度：![[I3564|修复[P0]]]', undefined),
      '进度：I3564 修复[P0]',
    );

    // Multiple bracket groups and nested brackets
    assert.equal(
      linkifyFeishuIssueRefs('![[I3564|修复[P0][Feishu]]]', base),
      '[I3564 修复\\[P0\\]\\[Feishu\\]](https://console.example.com/issue/I3564)',
    );

    // Outer enclosing brackets around an alias without brackets remain balanced
    assert.equal(
      linkifyFeishuIssueRefs('[注 ![[I3564|标题]]]', base),
      '[注 [I3564 标题](https://console.example.com/issue/I3564)]',
    );

    // Alias containing inline code (with and without brackets inside backticks) and bare URLs
    assert.equal(
      linkifyFeishuIssueRefs('已处理 ![[I3564|修复 `foo` 崩溃]]', base),
      '已处理 [I3564 修复 `foo` 崩溃](https://console.example.com/issue/I3564)',
    );
    assert.equal(
      linkifyFeishuIssueRefs('已处理 ![[I3564|修复 `[P0]` 崩溃]]', base),
      '已处理 [I3564 修复 `[P0]` 崩溃](https://console.example.com/issue/I3564)',
    );
    assert.equal(
      linkifyFeishuIssueRefs('已处理 ![[I3564|参考 https://example.com/docs]]', base),
      '已处理 [I3564 参考 https://example.com/docs](https://console.example.com/issue/I3564)',
    );

    // Existing Markdown image link ![[I42]](url) must stay untouched
    assert.equal(
      linkifyFeishuIssueRefs('已有图片链接 ![[I3564]](https://other.example.com/c)', base),
      '已有图片链接 ![[I3564]](https://other.example.com/c)',
    );

    // Idempotency across all complex aliases
    const complexOut = linkifyFeishuIssueRefs(
      '![[I3564|修复[P0]]] / ![[I3565|修复 `foo` 崩溃]] / ![[I3566|参考 https://example.com/docs]]',
      base,
    );
    assert.equal(linkifyFeishuIssueRefs(complexOut, base), complexOut);
  });

  it('(h) [NB1] removes orphan list/blockquote markers when a line contained only stripped media embeds', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i3576',
      appSecret: 'sec_i3576',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    // Standalone bullet / blockquote embed sends ONLY the image (zero orphan "-" or ">" bubble)
    const bulletOnly = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: `- ![[${imgPath}]]`,
    });
    assert.equal(bulletOnly.ok, true);
    assert.equal(mock.messages.length, 1);
    assert.equal(mock.messages[0]!.msgType, 'image');

    const quoteOnly = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: `> ![[${imgPath}]]`,
    });
    assert.equal(quoteOnly.ok, true);
    assert.equal(mock.messages.length, 2);
    assert.equal(mock.messages[1]!.msgType, 'image');

    // Mixed list/quote: non-image marker-only lines disappear, inline images keep numbered anchors
    const mixed = [
      '交付物：',
      `- ![[${imgPath}]]`,
      `> ![[${pdfPath}]]`,
      `1. ![[${imgPath}]]`,
      `- ![[${imgPath}]] 保留说明文字`,
    ].join('\n');
    const res = extractAndStripEmbeddedLocalMedia(mixed);
    assert.equal(res.attachments.length, 2);
    assert.equal(res.cleanedText, '交付物：\n- [配图 1]\n\n1. [配图 1]\n- [配图 1] 保留说明文字');
  });

  it('(i) [NB4] uploads .html non-image local deliverables via /im/v1/files and strips raw path', async () => {
    const htmlPath = path.join(workDir, 'report.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body><h1>Report</h1></body></html>', 'utf8');

    const adapter = new FeishuAdapter({
      appId: 'cli_i3576',
      appSecret: 'sec_i3576',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const mixedReceipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: `交互式 HTML 报告已生成：\n\n![[${htmlPath}]]`,
      idempotencyKey: 'i3576-html-mixed',
    });
    assert.equal(mixedReceipt.ok, true);
    assert.equal(mock.uploads.length, 1);
    assert.equal(mock.uploads[0]!.endpoint, '/im/v1/files');
    assert.equal(mock.messages.length, 2);
    assert.equal(mock.messages[0]!.msgType, 'post');
    assert.equal(getPostMarkdown(mock.messages[0]!), '交互式 HTML 报告已生成：');
    assert.equal(mock.messages[1]!.msgType, 'file');
    assert.equal(mock.messages[1]!.content.file_key, 'file_i3576_1');

    // Standalone .html embed sends ONLY the file message (0 empty text bubble)
    const standaloneReceipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: `![[${htmlPath}]]`,
      idempotencyKey: 'i3576-html-standalone',
    });
    assert.equal(standaloneReceipt.ok, true);
    assert.equal(mock.uploads.length, 2);
    assert.equal(mock.uploads[1]!.endpoint, '/im/v1/files');
    assert.equal(mock.messages.length, 3);
    assert.equal(mock.messages[2]!.msgType, 'file');
  });

  it('(j) [NB4] standalone attachment upload failure returns { ok: false } without silent drop and succeeds on retry', async () => {
    const stateStore = new ImStateStore(path.join(tmpDir, 'im-state-retry.db'));
    try {
      const adapter = new FeishuAdapter({
        appId: 'cli_i3576',
        appSecret: 'sec_i3576',
        apiBase: mock.apiBase,
        defaultChatId: 'oc_chat_1',
        uploadRoots: [workDir],
        stateStore,
      });

      mock.setFailNextImageUploads(1);
      const first = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: `![[${imgPath}]]`,
        idempotencyKey: 'i3576-upload-retry-1',
      });
      assert.equal(first.ok, false, 'upload failure must return ok=false (no silent drop)');
      assert.equal(first.error?.retryable, true);
      assert.equal(mock.uploads.length, 1);
      assert.equal(mock.messages.length, 0, 'must not send any message when standalone upload fails');

      // Retry with the same idempotencyKey must succeed once upload recovers
      const retry = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: `![[${imgPath}]]`,
        idempotencyKey: 'i3576-upload-retry-1',
      });
      assert.equal(retry.ok, true);
      assert.equal(mock.uploads.length, 2);
      assert.equal(mock.messages.length, 1);
      assert.equal(mock.messages[0]!.msgType, 'image');
      assert.equal(mock.messages[0]!.content.image_key, 'img_i3576_1');

      // Subsequent replay with the same idempotencyKey deduplicates cleanly
      const replay = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: `![[${imgPath}]]`,
        idempotencyKey: 'i3576-upload-retry-1',
      });
      assert.equal(replay.ok, true);
      assert.equal(mock.uploads.length, 2, 'replay must not re-upload');
      assert.equal(mock.messages.length, 1, 'replay must not re-send');
    } finally {
      stateStore.close();
    }
  });

  it('(k) [R2-B2, R2-B3, R2-NB1..NB4] handles unclosed EOF fences, URL/tag span boundaries, bracketed media aliases, backticked broken embeds, and ~~~/4-char chunk splitting', () => {
    const base = 'https://console.example.com';

    // R2-NB1: balanced brackets inside media alias consume full outer `]]` with zero dangling `]`
    const bracketedMedia = extractAndStripEmbeddedLocalMedia(`请看 ![[${imgPath}|截图[1]]] 已更新`);
    assert.equal(bracketedMedia.attachments.length, 1);
    assert.equal(bracketedMedia.cleanedText, '请看 [配图 1：截图[1]] 已更新');

    // R2-B2: unclosed backtick and tilde fences at EOF protect ![[Ixxxx]], 10~20, # Heading, and blank lines
    const unclosedBacktick = [
      '正文 ![[I3564]]',
      '```md',
      '# Heading inside unclosed fence',
      '![[I3565]]',
      '10~20',
      '',
      '',
      'tail',
    ].join('\n');
    assert.equal(
      larkMarkdown(linkifyFeishuIssueRefs(literalTildes(unclosedBacktick), base)),
      [
        '正文 [I3564](https://console.example.com/issue/I3564)',
        '```md',
        '# Heading inside unclosed fence',
        '![[I3565]]',
        '10~20',
        '',
        '',
        'tail',
      ].join('\n'),
    );

    const unclosedTilde = ['正文 10~20', '~~~', '# H1', '![[I3566]]', '30~40'].join('\n');
    assert.equal(
      larkMarkdown(linkifyFeishuIssueRefs(literalTildes(unclosedTilde), base)),
      ['正文 10～20', '~~~', '# H1', '![[I3566]]', '30~40'].join('\n'),
    );

    // R2-NB2: CommonMark §4.5 indentation (0-3 spaces opens fence; 4 spaces does NOT)
    const indented4 = ['    ```', '![[I3564]]', '    ```'].join('\n');
    assert.equal(
      linkifyFeishuIssueRefs(indented4, base),
      ['    ```', '[I3564](https://console.example.com/issue/I3564)', '    ```'].join('\n'),
    );
    const indented3 = ['   ```', '![[I3564]]', '   ```'].join('\n');
    assert.equal(linkifyFeishuIssueRefs(indented3, base), indented3);

    // R2-B3: bare URL and `<...>` tag spans inside aliases must never bleed past `]]`
    assert.equal(
      linkifyFeishuIssueRefs('![[I3564|见 https://example.com/docs]]![[I3565]]', base),
      '[I3564 见 https://example.com/docs](https://console.example.com/issue/I3564)[I3565](https://console.example.com/issue/I3565)',
    );
    assert.equal(
      linkifyFeishuIssueRefs('![[I3564|修复 <a]] 和 ![[I3565|b>]]', base),
      '[I3564 修复 <a](https://console.example.com/issue/I3564) 和 [I3565 b>](https://console.example.com/issue/I3565)',
    );

    // R2-NB4: broken embed link containing inline backticks & brackets in label is repaired cleanly
    assert.equal(
      linkifyFeishuIssueRefs(
        '修复 ![I3564 修复 `[P0]` 崩溃](https://console.example.com/issue/I3564)（代码 ``![I3564 修复 `[P0]` 崩溃](https://console.example.com/issue/I3564)`` 不变）',
        base,
      ),
      '修复 [I3564 修复 `[P0]` 崩溃](https://console.example.com/issue/I3564)（代码 ``![I3564 修复 `[P0]` 崩溃](https://console.example.com/issue/I3564)`` 不变）',
    );

    // R2-NB3: splitFeishuMarkdown balances ~~~ and 4-char ```` fences across chunks
    const longTilde = `~~~~md\n${'const x = "abcdef";\n'.repeat(20)}~~~~`;
    const tildeChunks = splitFeishuMarkdown(longTilde, 160, 320);
    assert.ok(tildeChunks.length >= 2);
    assert.ok(tildeChunks[0]!.startsWith('~~~~md\n'));
    assert.ok(tildeChunks[0]!.endsWith('\n~~~~'));
    assert.ok(tildeChunks[1]!.startsWith('~~~~md\n'));
    assert.ok(tildeChunks[tildeChunks.length - 1]!.endsWith('\n~~~~'));
  });

  it('(l) [R2-B1, R3-B1, R3-NB1, R4-B1/B2/NB1] guarantees strict O(N) (< 100ms under parallel CPU load) and rejects prose <...> false-positive tags', () => {
    const base = 'https://console.example.com';

    // R4-B1: prose comparisons `< ... >` must never swallow ![[Ixxxx]] or 10~20,
    // while genuine CommonMark autolinks, HTML open/close tags, and comments stay protected
    assert.equal(
      linkifyFeishuIssueRefs('if x < 5 then ![[I1]] and y > 2', base),
      `if x < 5 then [I1](${base}/issue/I1) and y > 2`,
    );
    assert.equal(
      linkifyFeishuIssueRefs('if a<b then ![[I1]] and c>d', base),
      `if a<b then [I1](${base}/issue/I1) and c>d`,
    );
    assert.equal(
      literalTildes('if a < b then 10~20 and c > d'),
      'if a < b then 10～20 and c > d',
    );
    assert.equal(
      literalTildes('if a<b then 10~20 and c>d'),
      'if a<b then 10～20 and c>d',
    );
    assert.equal(
      linkifyFeishuIssueRefs(
        'Keep <https://example.com/![[I1]]> and <a href="![[I1]]"> and <!-- ![[I1]] --> but link ![[I2]]',
        base,
      ),
      `Keep <https://example.com/![[I1]]> and <a href="![[I1]]"> and <!-- ![[I1]] --> but link [I2](${base}/issue/I2)`,
    );

    // 1. 100KB unclosed `![[` + unclosed `![a](` in extractAndStripEmbeddedLocalMedia
    const mediaPathological1 = '![['.repeat(5000) + 'a'.repeat(85_000);
    const t1Start = performance.now();
    const m1 = extractAndStripEmbeddedLocalMedia(mediaPathological1);
    const t1Ms = performance.now() - t1Start;
    assert.equal(m1.attachments.length, 0);
    assert.ok(t1Ms < 100, `extractAndStripEmbeddedLocalMedia(![[x5000) took ${t1Ms.toFixed(2)}ms (expected < 100ms)`);

    const mediaPathological2 = '![a]('.repeat(5000) + 'x'.repeat(75_000);
    const t1bStart = performance.now();
    const m2 = extractAndStripEmbeddedLocalMedia(mediaPathological2);
    const t1bMs = performance.now() - t1bStart;
    assert.equal(m2.attachments.length, 0);
    assert.ok(t1bMs < 100, `extractAndStripEmbeddedLocalMedia(![a](x5000) took ${t1bMs.toFixed(2)}ms (expected < 100ms)`);

    // 2. 100KB unclosed `![[I1|aaaa` (with and without trailing `]]`) in linkifyFeishuIssueRefs
    const issuePathologicalUnclosed = '![[I1|aaaa'.repeat(5000);
    const t2aStart = performance.now();
    const r2a = linkifyFeishuIssueRefs(issuePathologicalUnclosed, base);
    const t2aMs = performance.now() - t2aStart;
    assert.equal(r2a, issuePathologicalUnclosed);
    assert.ok(t2aMs < 100, `linkifyFeishuIssueRefs(unclosed ![[I1|x5000) took ${t2aMs.toFixed(2)}ms (expected < 100ms)`);

    const issuePathologicalTailClose = `${issuePathologicalUnclosed}]]`;
    const t2bStart = performance.now();
    const r2b = linkifyFeishuIssueRefs(issuePathologicalTailClose, base);
    const t2bMs = performance.now() - t2bStart;
    assert.ok(r2b.endsWith('[I1 aaaa](https://console.example.com/issue/I1)'));
    assert.ok(t2bMs < 100, `linkifyFeishuIssueRefs(unclosed+]] x5000) took ${t2bMs.toFixed(2)}ms (expected < 100ms)`);

    // 3. 100KB unmatched `](x)` backward expansion
    const unmatchedLinkInput = `${'aaaa](x)'.repeat(4000)} ![[I1]]`;
    const t3Start = performance.now();
    const r3 = linkifyFeishuIssueRefs(unmatchedLinkInput, base);
    const t3Ms = performance.now() - t3Start;
    assert.ok(r3.endsWith(' [I1](https://console.example.com/issue/I1)'));
    assert.ok(t3Ms < 100, `linkifyFeishuIssueRefs(aaaa](x) x4000) took ${t3Ms.toFixed(2)}ms (expected < 100ms)`);

    // 4. 100KB unmatched `![\\\\...` broken-embed repair
    const brokenEmbedPathological = `${('![' + '\\\\'.repeat(10)).repeat(4000)}![I1](${base}/issue/I1)`;
    const t4Start = performance.now();
    const r4 = linkifyFeishuIssueRefs(brokenEmbedPathological, base);
    const t4Ms = performance.now() - t4Start;
    assert.ok(r4.endsWith(`[I1](${base}/issue/I1)`));
    assert.equal(r4.endsWith(`![I1](${base}/issue/I1)`), false);
    assert.ok(t4Ms < 100, `broken-embed strip (100KB) took ${t4Ms.toFixed(2)}ms (expected < 100ms)`);

    // 5. 100KB distinct backtick run lengths 1..446 in findInlineCodeSpans
    let distinctBackticks = '';
    for (let k = 1; k <= 446; k += 1) distinctBackticks += `${'`'.repeat(k)}x`;
    const t5Start = performance.now();
    const spans = findInlineCodeSpans(distinctBackticks);
    const t5Ms = performance.now() - t5Start;
    assert.deepEqual(spans, []);
    assert.ok(t5Ms < 100, `findInlineCodeSpans(1..446) took ${t5Ms.toFixed(2)}ms (expected < 100ms)`);

    // 6. [R3-B1 & R4-NB1] 100KB nested `![` + `](/` + `)` and `![` + `](/a` + `)` without O(N^2) rescan or statSync storm
    const nestedMdImageInput = `${'!['.repeat(2000)}${'](/'.repeat(2000)}${'a'.repeat(90_000)})`;
    const t6Start = performance.now();
    const m6 = extractAndStripEmbeddedLocalMedia(nestedMdImageInput);
    const t6Ms = performance.now() - t6Start;
    assert.equal(m6.attachments.length, 0);
    assert.ok(t6Ms < 100, `R3-B1 nested ![ + ](/ + ) took ${t6Ms.toFixed(2)}ms (expected < 100ms)`);

    const nestedMdShortInput = `${'!['.repeat(2000)}${'](/a'.repeat(2000)})`;
    const t6bStart = performance.now();
    const m6b = extractAndStripEmbeddedLocalMedia(nestedMdShortInput);
    const t6bMs = performance.now() - t6bStart;
    assert.equal(m6b.attachments.length, 0);
    assert.ok(t6bMs < 100, `R4-NB1 nested ![ + ](/a + ) took ${t6bMs.toFixed(2)}ms (expected < 100ms)`);

    // 7. [R3-NB1 & R4-B1] 100KB unmatched `<`, `](`, `<a `, and `<!--` in linkifyFeishuIssueRefs
    const unmatchedAngles = `${'<'.repeat(5000)}${'a'.repeat(95_000)} ![[I1]]`;
    const t7Start = performance.now();
    const r7 = linkifyFeishuIssueRefs(unmatchedAngles, base);
    const t7Ms = performance.now() - t7Start;
    assert.ok(r7.endsWith(` [I1](${base}/issue/I1)`));
    assert.ok(t7Ms < 100, `R3-NB1 unmatched < x5000 took ${t7Ms.toFixed(2)}ms (expected < 100ms)`);

    const unmatchedLinkOpeners = `${']('.repeat(5000)}${'a'.repeat(90_000)} ![[I1]]`;
    const t8Start = performance.now();
    const r8 = linkifyFeishuIssueRefs(unmatchedLinkOpeners, base);
    const t8Ms = performance.now() - t8Start;
    assert.ok(r8.endsWith(` [I1](${base}/issue/I1)`));
    assert.ok(t8Ms < 100, `R3-NB1 unmatched ]( x5000 took ${t8Ms.toFixed(2)}ms (expected < 100ms)`);

    const unclosedOpenTags = `${'<a '.repeat(5000)}${'x'.repeat(80_000)} ![[I1]]`;
    const t9Start = performance.now();
    const r9 = linkifyFeishuIssueRefs(unclosedOpenTags, base);
    const t9Ms = performance.now() - t9Start;
    assert.ok(r9.endsWith(` [I1](${base}/issue/I1)`));
    assert.ok(t9Ms < 100, `R4-B1 unclosed <a x5000 took ${t9Ms.toFixed(2)}ms (expected < 100ms)`);

    const unclosedComments = `${'<!--'.repeat(5000)}${'x'.repeat(80_000)} ![[I1]]`;
    const t10Start = performance.now();
    const r10 = linkifyFeishuIssueRefs(unclosedComments, base);
    const t10Ms = performance.now() - t10Start;
    assert.ok(r10.endsWith(` [I1](${base}/issue/I1)`));
    assert.ok(t10Ms < 100, `R4-B1 unclosed <!-- x5000 took ${t10Ms.toFixed(2)}ms (expected < 100ms)`);

    // Valid Wikipedia-style URL with parens & valid <tag>/autolink remain protected
    const validProtected =
      'Wiki [Foo ![[I1]]](https://en.wikipedia.org/wiki/Foo_(bar)) 与 <https://example.com/![[I2]]> 与 <tag attr="![[I3]]"> 与 ![[I4]]';
    assert.equal(
      linkifyFeishuIssueRefs(validProtected, base),
      `Wiki [Foo ![[I1]]](https://en.wikipedia.org/wiki/Foo_(bar)) 与 <https://example.com/![[I2]]> 与 <tag attr="![[I3]]"> 与 [I4](${base}/issue/I4)`,
    );
  });
});


describe('Feishu embedded local-media path policy & existence side-channel elimination', () => {
  let tmpDir: string;
  let workDir: string;
  let outsideDir: string;
  let allowedPng: string;
  let outsideExistingTxt: string;
  let outsideExistingPng: string;
  let outsideMissingTxt: string;
  let mock: Awaited<ReturnType<typeof startMockFeishuServer>>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4023-feishu-'));
    workDir = path.join(tmpDir, 'work');
    outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    allowedPng = path.join(workDir, 'deliverable.png');
    outsideExistingTxt = path.join(outsideDir, 'host-note.txt');
    outsideExistingPng = path.join(outsideDir, 'private.png');
    outsideMissingTxt = path.join(outsideDir, 'does-not-exist-i4023.txt');

    fs.writeFileSync(allowedPng, VALID_PNG);
    fs.writeFileSync(outsideExistingTxt, 'outside text\n', 'utf8');
    fs.writeFileSync(outsideExistingPng, VALID_PNG);

    mock = await startMockFeishuMediaServer();
  });

  afterEach(async () => {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('keeps out-of-root embedded paths as plain text identically whether the file exists or not (no FEISHU_MEDIA_PATH_DENIED drop or side-channel)', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i4023',
      appSecret: 'sec_i4023',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const traversalToOutside = path.join(workDir, '..', 'outside', 'host-note.txt');
    const existingEtcHosts = '/etc/hosts';
    const missingEtcPath = '/etc/i4023-nonexistent-probe-target';

    const cases: Array<{ label: string; text: string }> = [
      { label: 'wiki link to existing outside file', text: `参考路径 [[${outsideExistingTxt}]] 说明` },
      { label: 'wiki link to missing outside file', text: `参考路径 [[${outsideMissingTxt}]] 说明` },
      { label: 'embed syntax to existing outside file', text: `请看 ![[${outsideExistingTxt}]] 详情` },
      { label: 'embed syntax to missing outside file', text: `请看 ![[${outsideMissingTxt}]] 详情` },
      { label: 'embed syntax with alias to existing outside file', text: `请看 ![[${outsideExistingTxt}|备注]] 详情` },
      { label: 'standalone embed to /etc/hosts', text: `![[${existingEtcHosts}]]` },
      { label: 'standalone embed to missing /etc path', text: `![[${missingEtcPath}]]` },
      { label: 'wiki link to /etc/hosts', text: `host 配置在 [[${existingEtcHosts}]] 里` },
      { label: 'wiki link to missing /etc path', text: `host 配置在 [[${missingEtcPath}]] 里` },
      { label: 'file:// URI to existing outside file', text: `链接 [[file://${outsideExistingTxt}]] 结束` },
      { label: 'markdown image to existing outside png', text: `示例 ![out](${outsideExistingPng}) 结束` },
      { label: 'traversal path escaping workDir', text: `越界 [[${traversalToOutside}]] 测试` },
    ];

    for (const tc of cases) {
      mock.reset();
      const receipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: tc.text,
      });
      assert.equal(receipt.ok, true, `${tc.label}: must succeed instead of dropping with ${receipt.error?.code}`);
      assert.equal(mock.uploads.length, 0, `${tc.label}: must not upload disallowed path`);
      assert.equal(mock.messages.length, 1, `${tc.label}: must send exactly 1 plain post message`);
      assert.equal(mock.messages[0]!.msgType, 'post', `${tc.label}: message type must be post`);
      assert.equal(getPostMarkdown(mock.messages[0]!), tc.text, `${tc.label}: text must remain verbatim`);
    }
  });

  it('keeps sensitive files, symlinks, and hardlinks inside uploadRoots as plain text when embedded in prose', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i4023',
      appSecret: 'sec_i4023',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const envFile = path.join(workDir, '.env');
    const secretFile = path.join(workDir, 'secrets', 'token.txt');
    const stateDb = path.join(workDir, 'state.db');
    const pemFile = path.join(workDir, 'certs', 'server.pem');
    const symlinkInside = path.join(workDir, 'link-to-allowed.png');
    const symlinkEscape = path.join(workDir, 'link-escape.txt');
    const hardlinkOrig = path.join(workDir, 'shared-orig.txt');
    const hardlinkCopy = path.join(workDir, 'shared-hardlink.txt');

    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.mkdirSync(path.dirname(pemFile), { recursive: true });
    fs.writeFileSync(envFile, 'SECRET=1\n', 'utf8');
    fs.writeFileSync(secretFile, 'tok_123\n', 'utf8');
    fs.writeFileSync(stateDb, 'SQLite format 3\0', 'utf8');
    fs.writeFileSync(pemFile, '-----BEGIN ' + 'PRIVATE KEY-----\n', 'utf8');
    fs.symlinkSync(allowedPng, symlinkInside);
    fs.symlinkSync(outsideExistingTxt, symlinkEscape);
    fs.writeFileSync(hardlinkOrig, 'shared\n', 'utf8');
    fs.linkSync(hardlinkOrig, hardlinkCopy);

    const blockedPaths = [
      envFile,
      secretFile,
      stateDb,
      pemFile,
      symlinkInside,
      symlinkEscape,
      hardlinkCopy,
      path.join(workDir, '.env.nonexistent'),
    ];

    for (const p of blockedPaths) {
      for (const text of [`检查 [[${p}]] 完成`, `检查 ![[${p}]] 完成`]) {
        mock.reset();
        const receipt = await adapter.send({
          channel: 'feishu',
          conversationId: 'oc_chat_1',
          text,
        });
        assert.equal(receipt.ok, true, `embedded blocked path ${p} must not fail send`);
        assert.equal(mock.uploads.length, 0, `embedded blocked path ${p} must not upload`);
        assert.equal(mock.messages.length, 1);
        assert.equal(mock.messages[0]!.msgType, 'post');
        assert.equal(getPostMarkdown(mock.messages[0]!), text);
      }
    }
  });

  it('strips and uploads allowed deliverables while preserving disallowed embedded paths in the same message', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i4023',
      appSecret: 'sec_i4023',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const envFile = path.join(workDir, '.env');
    fs.writeFileSync(envFile, 'TOKEN=abc\n', 'utf8');

    const text = [
      '交付物如下：',
      '',
      `![[${allowedPng}]]`,
      '',
      '参考文件：[[/etc/hosts]]',
      `不要上传：![[${envFile}]]`,
    ].join('\n');

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text,
    });

    assert.equal(receipt.ok, true);
    assert.equal(mock.uploads.length, 1);
    assert.equal(mock.uploads[0]?.endpoint, '/im/v1/images');
    assert.equal(mock.messages.length, 2);
    assert.equal(mock.messages[0]!.msgType, 'post');
    assert.equal(mock.messages[1]!.msgType, 'image');
    assert.equal(
      getPostMarkdown(mock.messages[0]!),
      `交付物如下：\n\n[配图 1]\n\n参考文件：[[/etc/hosts]]\n不要上传：![[${envFile}]]`,
    );
  });

  it('fails closed for embedded paths when adapter has no uploadRoots configured, while keeping prose deliverable', async () => {
    const closedAdapter = new FeishuAdapter({
      appId: 'cli_i4023',
      appSecret: 'sec_i4023',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
    });

    const text = `文件在这里：![[${allowedPng}]] 和 [[/etc/hosts]]`;
    const proseRes = await closedAdapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text,
    });
    assert.equal(proseRes.ok, true);
    assert.equal(mock.uploads.length, 0);
    assert.equal(mock.messages.length, 1);
    assert.equal(mock.messages[0]!.msgType, 'post');
    assert.equal(getPostMarkdown(mock.messages[0]!), text);

    // Explicit attachment on the same closed adapter delivers prose while still failing closed on the upload
    mock.reset();
    const explicitRes = await closedAdapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: 'explicit attachment',
      attachments: [{ kind: 'image', type: 'image', name: 'deliverable.png', localPath: allowedPng }],
    });
    assert.equal(explicitRes.ok, false);
    assert.equal(explicitRes.error?.code, 'FEISHU_MEDIA_PATH_DENIED');
    assert.equal(explicitRes.error?.retryable, false);
    assert.equal(mock.uploads.length, 0);
    assert.equal(mock.messages.length, 1);
    assert.equal(mock.messages[0]!.msgType, 'post');
    assert.equal(getPostMarkdown(mock.messages[0]!), 'explicit attachment');

    // Attachment-only message without prose sends nothing on a closed adapter
    mock.reset();
    const explicitNoTextRes = await closedAdapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: '',
      attachments: [{ kind: 'image', type: 'image', name: 'deliverable.png', localPath: allowedPng }],
    });
    assert.equal(explicitNoTextRes.ok, false);
    assert.equal(explicitNoTextRes.error?.code, 'FEISHU_MEDIA_PATH_DENIED');
    assert.equal(explicitNoTextRes.error?.retryable, false);
    assert.equal(mock.uploads.length, 0);
    assert.equal(mock.messages.length, 0);
  });

  it('preserves strict validation semantics for explicit message.attachments', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i4023',
      appSecret: 'sec_i4023',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const envFile = path.join(workDir, '.env');
    const symlinkInside = path.join(workDir, 'sym.png');
    const hardlinkOrig = path.join(workDir, 'hl-orig.txt');
    const hardlinkCopy = path.join(workDir, 'hl-copy.txt');
    fs.writeFileSync(envFile, 'SECRET=1\n', 'utf8');
    fs.symlinkSync(allowedPng, symlinkInside);
    fs.writeFileSync(hardlinkOrig, 'data\n', 'utf8');
    fs.linkSync(hardlinkOrig, hardlinkCopy);

    const expectedFailures: Array<{ localPath: string; kind: 'image' | 'file'; expectedCode: string }> = [
      { localPath: '/etc/hosts', kind: 'file', expectedCode: 'FEISHU_MEDIA_PATH_DENIED' },
      { localPath: outsideExistingTxt, kind: 'file', expectedCode: 'FEISHU_MEDIA_PATH_DENIED' },
      { localPath: envFile, kind: 'file', expectedCode: 'FEISHU_MEDIA_PATH_DENIED' },
      { localPath: symlinkInside, kind: 'image', expectedCode: 'FEISHU_MEDIA_PATH_DENIED' },
      { localPath: hardlinkCopy, kind: 'file', expectedCode: 'FEISHU_MEDIA_HARDLINK_BLOCKED' },
      { localPath: path.join(workDir, 'missing.png'), kind: 'image', expectedCode: 'FEISHU_MEDIA_NOT_FOUND' },
    ];

    for (const tc of expectedFailures) {
      mock.reset();
      const res = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: 'with explicit attachment',
        attachments: [{ kind: tc.kind, type: tc.kind, name: path.basename(tc.localPath), localPath: tc.localPath }],
      });
      assert.equal(res.ok, false, `explicit attachment ${tc.localPath} must fail`);
      assert.equal(res.error?.code, tc.expectedCode);
      assert.equal(res.error?.retryable, false);
      assert.equal(mock.uploads.length, 0);
      assert.equal(mock.messages.length, 1);
      assert.equal(mock.messages[0]!.msgType, 'post');
      assert.equal(getPostMarkdown(mock.messages[0]!), 'with explicit attachment');
    }

    // Valid explicit attachment succeeds
    mock.reset();
    const okRes = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_1',
      text: 'with valid attachment',
      attachments: [{ kind: 'image', type: 'image', name: 'deliverable.png', localPath: allowedPng }],
    });
    assert.equal(okRes.ok, true);
    assert.equal(mock.uploads.length, 1);
    assert.equal(mock.messages.length, 2);
  });

  it('extractAndStripEmbeddedLocalMedia / extractEmbeddedLocalMedia enforce uploadRoots when provided', () => {
    const envFile = path.join(workDir, '.env');
    fs.writeFileSync(envFile, 'SECRET=1\n', 'utf8');

    const input = `ok ![[${allowedPng}]] out ![[${outsideExistingTxt}]] sec ![[${envFile}]]`;
    const withRoots = extractAndStripEmbeddedLocalMedia(input, { uploadRoots: [workDir] });
    assert.equal(withRoots.attachments.length, 1);
    assert.equal(withRoots.attachments[0]!.localPath, allowedPng);
    assert.equal(withRoots.cleanedText, `ok [配图 1] out ![[${outsideExistingTxt}]] sec ![[${envFile}]]`);

    assert.deepEqual(
      extractAndStripEmbeddedLocalMedia(input, { uploadRoots: [workDir] }).attachments.map((a) => a.localPath),
      [allowedPng],
    );

    const withEmptyRoots = extractAndStripEmbeddedLocalMedia(input, { uploadRoots: [] });
    assert.deepEqual(withEmptyRoots.attachments, []);
    assert.equal(withEmptyRoots.cleanedText, input);
  });
});


describe('Feishu outbound delivers prose before per-attachment validation without short-circuiting', () => {
  let tmpDir: string;
  let workDir: string;
  let outsideDir: string;
  let allowedPng: string;
  let outsideExistingTxt: string;
  let missingTxt: string;
  let mock: Awaited<ReturnType<typeof startMockFeishuMediaServer>>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5000-feishu-'));
    workDir = path.join(tmpDir, 'work');
    outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    allowedPng = path.join(workDir, 'chart.png');
    outsideExistingTxt = path.join(outsideDir, 'secret-outside.txt');
    missingTxt = path.join(workDir, 'removed.txt');

    fs.writeFileSync(allowedPng, VALID_PNG);
    fs.writeFileSync(outsideExistingTxt, 'sensitive outside data\n', 'utf8');

    mock = await startMockFeishuMediaServer();
  });

  afterEach(async () => {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('delivers prose when accompanied by a missing attachment, logs warning, and deduplicates text across retries', async () => {
    const logs: Array<{ level: string; event: string; data?: Record<string, unknown> }> = [];
    const stateStore = new ImStateStore(path.join(tmpDir, 'im-state.db'));
    try {
      const adapter = new FeishuAdapter({
        appId: 'cli_i5000',
        appSecret: 'sec_i5000',
        apiBase: mock.apiBase,
        defaultChatId: 'oc_chat_1',
        uploadRoots: [workDir],
        stateStore,
        log: (level, event, data) => logs.push({ level, event, data }),
      });

      const body = '代码合并完成，临时构建产物报告如下。';
      const msg = {
        channel: 'feishu' as const,
        conversationId: 'oc_chat_1',
        idempotencyKey: 'outbound:user:5000',
        text: body,
        attachments: [{ kind: 'file' as const, type: 'file' as const, name: 'removed.txt', localPath: missingTxt }],
      };

      const receipt = await adapter.send(msg);
      assert.equal(receipt.ok, false);
      assert.equal(receipt.error?.code, 'FEISHU_MEDIA_NOT_FOUND');
      assert.equal(receipt.error?.retryable, false);
      assert.equal(mock.uploads.length, 0);
      assert.equal(mock.messages.length, 1);
      assert.equal(mock.messages[0]!.msgType, 'post');
      assert.equal(getPostMarkdown(mock.messages[0]!), body);
      assert.ok(
        logs.some((l) => l.level === 'warn' && l.event === 'feishu.outbound.attachment_failed' && l.data?.code === 'FEISHU_MEDIA_NOT_FOUND'),
        'expected structured warning log for failed attachment',
      );

      // Retrying the same idempotencyKey must not resend the already-delivered prose.
      const retryReceipt = await adapter.send(msg);
      assert.equal(retryReceipt.ok, false);
      assert.equal(retryReceipt.error?.code, 'FEISHU_MEDIA_NOT_FOUND');
      assert.equal(mock.messages.length, 1);
      assert.equal(mock.uploads.length, 0);
    } finally {
      stateStore.close();
    }
  });

  it('delivers prose when accompanied by an out-of-root attachment while strictly blocking upload', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i5000',
      appSecret: 'sec_i5000',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const body = '排查结论已整理完成，正文先发给你。';
    for (const deniedPath of [outsideExistingTxt, '/etc/hosts']) {
      mock.reset();
      const receipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: body,
        attachments: [{ kind: 'file', type: 'file', name: path.basename(deniedPath), localPath: deniedPath }],
      });
      assert.equal(receipt.ok, false);
      assert.equal(receipt.error?.code, 'FEISHU_MEDIA_PATH_DENIED');
      assert.equal(receipt.error?.retryable, false);
      assert.equal(mock.uploads.length, 0, `out-of-root path ${deniedPath} must never be uploaded`);
      assert.equal(mock.messages.length, 1);
      assert.equal(mock.messages[0]!.msgType, 'post');
      assert.equal(getPostMarkdown(mock.messages[0]!), body);
    }
  });

  it('delivers prose and the valid attachment when mixed with a missing or out-of-root attachment in either order', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i5000',
      appSecret: 'sec_i5000',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    const cases = [
      {
        label: 'missing before valid',
        expectedCode: 'FEISHU_MEDIA_NOT_FOUND',
        attachments: [
          { kind: 'file' as const, type: 'file' as const, name: 'removed.txt', localPath: missingTxt },
          { kind: 'image' as const, type: 'image' as const, name: 'chart.png', localPath: allowedPng },
        ],
      },
      {
        label: 'out-of-root before valid',
        expectedCode: 'FEISHU_MEDIA_PATH_DENIED',
        attachments: [
          { kind: 'file' as const, type: 'file' as const, name: 'secret-outside.txt', localPath: outsideExistingTxt },
          { kind: 'image' as const, type: 'image' as const, name: 'chart.png', localPath: allowedPng },
        ],
      },
      {
        label: 'valid before out-of-root',
        expectedCode: 'FEISHU_MEDIA_PATH_DENIED',
        attachments: [
          { kind: 'image' as const, type: 'image' as const, name: 'chart.png', localPath: allowedPng },
          { kind: 'file' as const, type: 'file' as const, name: 'secret-outside.txt', localPath: outsideExistingTxt },
        ],
      },
    ];

    for (const tc of cases) {
      mock.reset();
      const body = `混合附件场景：${tc.label}`;
      const receipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: body,
        attachments: tc.attachments,
      });
      assert.equal(receipt.ok, false, `${tc.label}: should report permanent attachment failure`);
      assert.equal(receipt.error?.code, tc.expectedCode, `${tc.label}: expected ${tc.expectedCode}`);
      assert.equal(receipt.error?.retryable, false);
      assert.equal(mock.uploads.length, 1, `${tc.label}: only the valid attachment may be uploaded`);
      assert.equal(mock.uploads[0]?.endpoint, '/im/v1/images');
      assert.deepEqual(
        mock.messages.map((m) => m.msgType),
        ['post', 'image'],
        `${tc.label}: Feishu must receive both prose and the valid attachment`,
      );
      assert.equal(getPostMarkdown(mock.messages[0]!), body);
    }
  });

  it('returns the original FEISHU_MEDIA_NOT_FOUND error with zero requests for attachment-only missing file', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_i5000',
      appSecret: 'sec_i5000',
      apiBase: mock.apiBase,
      defaultChatId: 'oc_chat_1',
      uploadRoots: [workDir],
    });

    for (const blankText of ['', '   \n\t  ']) {
      mock.reset();
      const receipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_1',
        text: blankText,
        attachments: [{ kind: 'file', type: 'file', name: 'removed.txt', localPath: missingTxt }],
      });
      assert.equal(receipt.ok, false);
      assert.equal(receipt.error?.code, 'FEISHU_MEDIA_NOT_FOUND');
      assert.equal(receipt.error?.retryable, false);
      assert.equal(mock.uploads.length, 0);
      assert.equal(mock.messages.length, 0);
    }
  });
});


describe('Feishu outbound relative deliverables/... attachment extraction & traversal guards', () => {
  it('resolves relative deliverables/... embeds against direct & container uploadRoots, preserves legacy absolute paths, and rejects traversal/symlinks', () => {
    const base = mkTmp('leaf-i4346-feishu-parser-');
    const workRoot = path.join(base, 'projects');
    const masterDir = path.join(workRoot, 'Master');
    const delivDir = path.join(masterDir, 'deliverables', 'I123');
    const outsideFile = path.join(base, 'outside.md');
    fs.mkdirSync(delivDir, { recursive: true });

    const mdFile = path.join(delivDir, 'report.md');
    const pngFile = path.join(delivDir, 'chart.png');
    fs.writeFileSync(mdFile, '# I123 交付报告\n', 'utf8');
    fs.writeFileSync(pngFile, VALID_PNG);
    fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8');

    // 1. Direct workspace uploadRoot (`Master`): wiki embed + markdown image
    const directRes = extractAndStripEmbeddedLocalMedia(
      '请查看报告：\n![[deliverables/I123/report.md]]\n附图：![[deliverables/I123/chart.png|架构图]]',
      { uploadRoots: [masterDir] },
    );
    assert.deepEqual(
      directRes.attachments.map((a) => ({ kind: a.kind, name: a.name, localPath: a.localPath })),
      [
        { kind: 'file', name: 'report.md', localPath: mdFile },
        { kind: 'image', name: 'chart.png', localPath: pngFile },
      ],
    );
    assert.equal(directRes.cleanedText, '请查看报告：\n\n附图：[配图 1：架构图]');
    assert.ok(!directRes.cleanedText.includes('![[deliverables/'));

    // 2. Container uploadRoot (`projects`): resolves `Master/deliverables/I123/...`
    const containerRes = extractAndStripEmbeddedLocalMedia(
      '结果如下 ![[deliverables/I123/report.md]] 已归档',
      { uploadRoots: [workRoot] },
    );
    assert.equal(containerRes.attachments.length, 1);
    assert.equal(containerRes.attachments[0]!.localPath, mdFile);
    assert.equal(containerRes.cleanedText, '结果如下 已归档');

    // 3. Markdown image syntax `![alt](deliverables/...)` extracts attachment AND leaves inline caption anchor
    const mdImgRes = extractAndStripEmbeddedLocalMedia('图：![diagram](deliverables/I123/chart.png)', {
      uploadRoots: [workRoot],
    });
    assert.equal(mdImgRes.attachments.length, 1);
    assert.equal(mdImgRes.attachments[0]!.kind, 'image');
    assert.equal(mdImgRes.attachments[0]!.localPath, pngFile);
    assert.equal(mdImgRes.cleanedText, '图：[配图 1：diagram]');

    // 4. Legacy absolute path inside uploadRoots still works
    const legacyRes = extractAndStripEmbeddedLocalMedia(`旧路径 ![[${mdFile}]]`, {
      uploadRoots: [workRoot],
    });
    assert.equal(legacyRes.attachments.length, 1);
    assert.equal(legacyRes.attachments[0]!.localPath, mdFile);
    assert.equal(legacyRes.cleanedText, '旧路径');

    // 5. Path traversal, arbitrary relative paths, file:// relative, and empty/omitted uploadRoots are rejected
    const hostileInput = [
      '![[../../etc/passwd]]',
      '![[deliverables/../../outside.md]]',
      '![[file://deliverables/I123/report.md]]',
      '![[other/I123/report.md]]',
    ].join('\n');
    const hostileRes = extractAndStripEmbeddedLocalMedia(hostileInput, { uploadRoots: [masterDir, workRoot] });
    assert.deepEqual(hostileRes.attachments, []);
    assert.equal(hostileRes.cleanedText, hostileInput);

    assert.deepEqual(
      extractAndStripEmbeddedLocalMedia('![[deliverables/I123/report.md]]', { uploadRoots: [] }).attachments,
      [],
    );
    assert.deepEqual(extractAndStripEmbeddedLocalMedia('![[deliverables/I123/report.md]]').attachments, []);

    // 6. Symlink inside deliverables/ is rejected fail-closed (both out-of-root and in-root)
    if (process.platform !== 'win32') {
      const escapeLink = path.join(delivDir, 'escape.md');
      fs.symlinkSync(outsideFile, escapeLink);
      const inRootLink = path.join(delivDir, 'in-root-link.md');
      fs.symlinkSync(mdFile, inRootLink);

      const symRes = extractAndStripEmbeddedLocalMedia(
        '![[deliverables/I123/escape.md]] ![[deliverables/I123/in-root-link.md]]',
        { uploadRoots: [masterDir, workRoot] },
      );
      assert.deepEqual(symRes.attachments, []);
    }
  });

  it('FeishuAdapter.send uploads relative deliverables/... attachment and strips raw ![[...]] syntax', async () => {
    const base = mkTmp('leaf-i4346-feishu-adapter-');
    const workRoot = path.join(base, 'projects');
    const masterDir = path.join(workRoot, 'Master');
    const delivDir = path.join(masterDir, 'deliverables', 'I4346');
    fs.mkdirSync(delivDir, { recursive: true });

    const reportPath = path.join(delivDir, 'summary.md');
    fs.writeFileSync(reportPath, '# I4346 修复验证报告\n', 'utf8');

    const uploads: Array<{ url: string; contentType: string }> = [];
    const sentMessages: Array<{ msg_type: string; content: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok-test', expire: 7200 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/im/v1/files')) {
        uploads.push({ url, contentType: 'file' });
        return new Response(JSON.stringify({ code: 0, data: { file_key: 'file_v2_rel_4346' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { msg_type: string; content: string };
        sentMessages.push(body);
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: `om_${sentMessages.length}` } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const adapter = new FeishuAdapter({
      appId: 'cli_test',
      appSecret: 'sec_test',
      uploadRoots: [workRoot],
      fetchImpl: mockFetch,
    });

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat_i4346',
      text: '已生成报告，请查收：\n\n![[deliverables/I4346/summary.md]]',
    });

    assert.equal(receipt.ok, true, `expected send to succeed, got: ${JSON.stringify(receipt)}`);
    assert.equal(uploads.length, 1, 'relative deliverable file must be uploaded to Feishu');
    assert.equal(sentMessages.length, 2, 'must send cleaned text + uploaded file message');
    assert.ok(
      !sentMessages[0]!.content.includes('![[deliverables/I4346/summary.md]]'),
      `outbound message must strip raw ![[deliverables/...]] syntax, got: ${sentMessages[0]!.content}`,
    );
    assert.equal(sentMessages[1]!.msg_type, 'file');
    assert.ok(sentMessages[1]!.content.includes('file_v2_rel_4346'));
  });
});


it('retries C and D after successfully sent embeds A and B disappear', async (t) => {
  const root = mkTmp('leaf-i4676-');
  const files = ['A', 'B', 'C', 'D'].map((id) => {
    const file = path.join(root, id, 'report.md');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, id);
    return file;
  });
  const stateStore = new ImStateStore(path.join(root, 'im-state.db'));
  t.after(() => stateStore.close());
  const uploads: string[] = [];
  const sent: string[] = [];
  const uuids: string[] = [];
  const adapter = new FeishuAdapter({
    appId: 'cli_test',
    appSecret: 'sec_test',
    uploadRoots: [root],
    stateStore,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.includes('/auth/v3/tenant_access_token/internal')) {
        return Response.json({ code: 0, tenant_access_token: 'tok-test', expire: 7200 });
      }
      if (url.endsWith('/im/v1/files')) {
        const file = (init?.body as FormData).get('file') as File;
        const id = await file.text();
        uploads.push(id);
        if (id === 'C' && uploads.length === 3) {
          return Response.json({ code: 50000, msg: 'temporary failure' }, { status: 500 });
        }
        return Response.json({ code: 0, data: { file_key: id } });
      }
      if (url.includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body));
        sent.push(body.msg_type === 'file' ? JSON.parse(body.content).file_key : body.msg_type);
        uuids.push(body.uuid);
        return Response.json({ code: 0, data: { message_id: `om_${sent.length}` } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });
  const message = {
    channel: 'feishu',
    conversationId: 'oc_test',
    idempotencyKey: 'outbound:user:4676',
    text: ['Reports', ...files.map((file) => `![[${file}]]`)].join('\n'),
  };
  const first = await adapter.send(message);
  assert.equal(first.ok, false);
  assert.equal(first.error?.retryable, true);
  assert.deepEqual(uploads, ['A', 'B', 'C']);
  assert.deepEqual(sent, ['post', 'A', 'B']);

  fs.unlinkSync(files[0]!);
  fs.unlinkSync(files[1]!);
  assert.equal((await adapter.send(message)).ok, true);
  assert.deepEqual(uploads, ['A', 'B', 'C', 'C', 'D']);
  assert.deepEqual(sent, ['post', 'A', 'B', 'C', 'D']);
  assert.equal(new Set(uuids).size, 5, 'Feishu must also see distinct UUIDs for all parts');

  fs.writeFileSync(files[0]!, 'A');
  fs.writeFileSync(files[1]!, 'B');
  assert.equal((await adapter.send(message)).ok, true);
  assert.equal(uploads.length, 5, 'restoring the original order must not cause re-uploads');
  assert.equal(sent.length, 5);
});

describe('Feishu issue links (reminder card button + prose [[Ixxxx]] linkification)', () => {
  it('builds issue reminder card button URL with singular /issue/:id route', () => {
    const card = buildIssueReminderCard(makeIssue({ id: 'I3510' }), 'https://console.example.com///');
    const actionEl = card.elements.find((el) => el.tag === 'action') as
      | { actions?: Array<{ tag?: string; url?: string }> }
      | undefined;

    assert.ok(actionEl, 'expected action element with console button');
    assert.equal(actionEl.actions?.[0]?.url, 'https://console.example.com/issue/I3510');

    const cardNoBase = buildIssueReminderCard(makeIssue({ id: 'I3510' }), '   ');
    assert.equal(
      cardNoBase.elements.find((el) => el.tag === 'action'),
      undefined,
      'whitespace-only consoleBaseUrl should not emit button',
    );
  });

  it('buildIssueReminderCard enforces Owner firewall (never leaks internal actor IDs or retired project_id, renders natural Chinese labels)', () => {
    for (const [rawSender, expectedLabel] of [
      ['agent1', '助手'],
      ['root', '助手'],
      ['Master', '助手'],
      ['del-sim-64e2b8d0', '后台助手'],
      ['agy:del-model-9988aabb', '后台助手'],
      ['worker-1', '后台助手'],
    ] as const) {
      const card = buildIssueReminderCard(
        makeIssue({
          id: 'I5508',
          status: 'doing',
          priority: 1,
          project_id: 'proj-secret-internal',
          assignee_id: 'del-sim-64e2b8d0',
        }),
        'https://console.example.com',
        {
          requestRef: 'Q1',
          requestNum: 1,
          senderId: rawSender,
          summary: '请确认发布方案',
          inboxSeq: 42,
        },
      );
      const serialized = JSON.stringify(card);
      assert.ok(!serialized.includes(rawSender), `card must not leak internal senderId "${rawSender}"`);
      assert.ok(!serialized.includes('proj-secret-internal'), 'card must not leak retired project_id');
      assert.ok(!serialized.includes('**项目**'), 'card must not render retired 项目 metadata');
      assert.ok(!serialized.includes('doing'), 'card must render Chinese status instead of raw doing');
      assert.match(serialized, /\*\*状态\*\*：进行中/);
      assert.match(serialized, new RegExp(`\\*\\*提问方\\*\\*：${expectedLabel}`));
      assert.match(card.header.title.content, /^\[待你拍板 Q1\] I5508 /);
    }

    // Parenthesized actor IDs like "研究助手 (del-sim-...)" or "Master (agent1)" must never leak internal IDs
    assert.equal(formatOwnerFacingSenderLabel('Master (agent1)'), '助手');
    assert.equal(formatOwnerFacingSenderLabel('研究助手 (del-sim-64e2b8d0)'), '研究助手');
    assert.equal(formatOwnerFacingSenderLabel('worker-a (del-sim-64e2b8d0)'), '后台助手');
    assert.equal(formatOwnerFacingSenderLabel('dream-agent1-c195'), '后台助手');
  });

  it('buildSystemAlertCard renders humanized Chinese labels and strips internal actor IDs and raw FEISHU_MEDIA_* codes', () => {
    const tsMs = Date.UTC(2026, 11, 25, 15, 48, 26); // 2026-12-25 23:48:26 UTC+8

    const rootCard = buildSystemAlertCard(
      {
        severity: 'critical',
        source: 'agent1',
        title: 'System alert (alert)',
        detail: '【任务暂停】Master (agent1) 处理工单 I1001 时附件上传失败 FEISHU_MEDIA_PATH_DENIED',
      },
      tsMs,
    );
    const rootJson = JSON.stringify(rootCard);
    assert.equal(/agent1|CRITICAL|Severity:|Source:|System alert|FEISHU_MEDIA_/.test(rootJson), false, rootJson);
    assert.match(rootCard.header.title.content, /^严重提醒｜系统运行提醒$/);
    assert.match(rootJson, /\*\*来源\*\*：主助手/);
    assert.match(rootJson, /\*\*发生时间\*\*：2026-12-25 23:48:26/);
    assert.match(rootJson, /\*\*关联工单\*\*：I1001/);
    assert.match(rootJson, /\*\*异常说明\*\*：.*主助手.*附件暂无法直接读取，请重新发送标准格式图片或文件后再试。/);

    const workerCard = buildSystemAlertCard(
      {
        severity: 'warning',
        source: 'del-sim-11223344',
        title: '工作区预算已达上限',
        detail: '【任务因工作区预算上限已暂停等待】研究助手 (del-sim-11223344) 与 dream-agent1-c195（工单 I1002）已暂停执行。',
      },
      tsMs,
    );
    const workerJson = JSON.stringify(workerCard);
    assert.equal(/del-sim-|dream-agent1|WARNING|Severity:|Source:/.test(workerJson), false, workerJson);
    assert.match(workerCard.header.title.content, /^注意提醒｜工作区预算已达上限$/);
    assert.match(workerJson, /\*\*来源\*\*：后台协作任务/);
    assert.match(workerJson, /\*\*关联工单\*\*：I1002/);
    assert.match(workerJson, /\*\*异常说明\*\*：.*后台协作任务/);

    assert.equal(
      formatFeishuMediaFallbackReason('FEISHU_MEDIA_TOO_LARGE'),
      '附件体积超出上限，请压缩或拆分后重新发送。',
    );
    assert.equal(
      formatFeishuMediaFallbackReason('FEISHU_MEDIA_PATH_DENIED'),
      '附件暂无法直接读取，请重新发送标准格式图片或文件后再试。',
    );
    assert.equal(
      formatFeishuMediaFallbackReason('FEISHU_MEDIA_INVALID_IMAGE'),
      '附件暂无法直接读取，请重新发送标准格式图片或文件后再试。',
    );
  });

  it('converts prose [[I42]] and **[[I42]]** into clickable Console links', () => {
    const base = 'https://console.example.com/';
    const input = [
      '### [[I3510]] 进度同步',
      '请查看 [[I3510]] 和 **[[I3511]]**，预计耗时 10~20 分钟。',
      '[注] 关联工单 [[I3512]] 详见 [文档](https://docs.example.com/guide)。',
    ].join('\n');

    const formatted = larkMarkdown(linkifyFeishuIssueRefs(literalTildes(input), base));
    assert.equal(
      formatted,
      [
        '##### [I3510](https://console.example.com/issue/I3510) 进度同步',
        '请查看 [I3510](https://console.example.com/issue/I3510) 和 **[I3511](https://console.example.com/issue/I3511)**，预计耗时 10～20 分钟。',
        '[注] 关联工单 [I3512](https://console.example.com/issue/I3512) 详见 [文档](https://docs.example.com/guide)。',
      ].join('\n'),
    );

    assert.equal(
      larkMarkdown(linkifyFeishuIssueRefs(literalTildes('处理 **[[I3510]]** 完成'), base)),
      '处理 **[I3510](https://console.example.com/issue/I3510)** 完成',
    );
  });

  it('preserves inline code, fenced code blocks, URLs, and existing Markdown links without double-wrapping', () => {
    const base = 'https://console.example.com';
    const input = [
      '行内代码 `[[I3510]]` 和双反引号 ``[[I3511]]`` 不应替换。',
      '已有链接 [查看 [[I3512]]](https://other.example.com/a) 不应重复包裹。',
      '嵌套括号链接 [[[I3513]]](https://other.example.com/b) 和 [[I3514]](https://other.example.com/c) 不应重复包裹。',
      '含行内代码的链接 [`a]` [[I3515]]](https://other.example.com/d) 不应重复包裹。',
      '标准链接 [I3516](https://console.example.com/issue/I3516) 与裸链 https://example.com/?ref=[[I3517]] 不变。',
      '```ts',
      'const ref = "[[I3518]]";',
      '// **[[I3519]]** inside fenced block',
      '```',
      '尾部正文 [[I3520]] 正常替换。',
    ].join('\n');

    const out = larkMarkdown(linkifyFeishuIssueRefs(literalTildes(input), base));
    assert.ok(out.includes('行内代码 `[[I3510]]` 和双反引号 ``[[I3511]]`` 不应替换。'));
    assert.ok(out.includes('已有链接 [查看 [[I3512]]](https://other.example.com/a) 不应重复包裹。'));
    assert.ok(
      out.includes(
        '嵌套括号链接 [[[I3513]]](https://other.example.com/b) 和 [[I3514]](https://other.example.com/c) 不应重复包裹。',
      ),
    );
    assert.ok(out.includes('含行内代码的链接 [`a]` [[I3515]]](https://other.example.com/d) 不应重复包裹。'));
    assert.ok(
      out.includes(
        '标准链接 [I3516](https://console.example.com/issue/I3516) 与裸链 https://example.com/?ref=[[I3517]] 不变。',
      ),
    );
    assert.ok(out.includes('const ref = "[[I3518]]";'));
    assert.ok(out.includes('// **[[I3519]]** inside fenced block'));
    assert.ok(out.includes('尾部正文 [I3520](https://console.example.com/issue/I3520) 正常替换。'));
  });

  it('leaves [[I42]] unchanged when consoleBaseUrl is empty or unset', () => {
    const text = '请查看 [[I3510]] 与 **[[I3511]]**';
    const pipeline = (base?: string | null) => larkMarkdown(linkifyFeishuIssueRefs(literalTildes(text), base));
    assert.equal(pipeline(), text);
    assert.equal(pipeline(''), text);
    assert.equal(pipeline('   '), text);
    assert.equal(pipeline(null), text);
    assert.equal(linkifyFeishuIssueRefs(text, undefined), text);
    assert.equal(linkifyFeishuIssueRefs(text, ''), text);
  });

  describe('FeishuAdapter outbound rendering integration', () => {
    let mock: Awaited<ReturnType<typeof startMockFeishuMediaServer>>;

    beforeEach(async () => {
      mock = await startMockFeishuMediaServer();
    });

    afterEach(async () => {
      await mock.close();
    });

    it('passes configured consoleBaseUrl through adapter.send() and leaves prose untouched when unset', async () => {
      const linkedAdapter = new FeishuAdapter({
        appId: 'cli_test',
        appSecret: 'sec_test',
        apiBase: mock.apiBase,
        defaultChatId: 'oc_dm',
        consoleBaseUrl: 'https://console.example.com/',
      });

      const receipt1 = await linkedAdapter.send({
        channel: 'feishu',
        conversationId: 'oc_dm',
        text: '请审阅 **[[I3510]]**（代码 `[[I3510]]` 不变）',
      });
      assert.equal(receipt1.ok, true);
      assert.equal(mock.messages.length, 1);
      assert.equal(
        getPostMarkdown(mock.messages[0]!),
        '请审阅 **[I3510](https://console.example.com/issue/I3510)**（代码 `[[I3510]]` 不变）',
      );

      const unlinkedAdapter = new FeishuAdapter({
        appId: 'cli_test',
        appSecret: 'sec_test',
        apiBase: mock.apiBase,
        defaultChatId: 'oc_dm',
      });

      const receipt2 = await unlinkedAdapter.send({
        channel: 'feishu',
        conversationId: 'oc_dm',
        text: '请审阅 [[I3510]]',
      });
      assert.equal(receipt2.ok, true);
      assert.equal(mock.messages.length, 2);
      assert.equal(getPostMarkdown(mock.messages[1]!), '请审阅 [[I3510]]');
    });
  });
});


describe('Feishu long code fence chunking', () => {
  for (const fence of ['```', '~~~']) {
    for (const n of [4490, 4500]) {
      it(`sends every character once across ${fence} chunks with ${n} info characters`, async () => {
        const chunks: string[] = [];
        const fake = {
          config: {},
          async postMessage(_id: string, _type: string, content: string) {
            chunks.push(JSON.parse(content).zh_cn.content[0][0].text);
            return { ok: true };
          },
        };
        const header = fence + 'a'.repeat(n) + '\n';
        const body = 'b'.repeat(8999 - n) + '\nEND';
        const closing = '\n' + fence;
        const receipt = await FeishuAdapter.prototype.sendMarkdown.call(fake, 'offline', header + body + closing);
        assert.ok(receipt.ok);
        assert.equal(chunks.length, 2);
        const parts = chunks.map(chunk => {
          assert.ok(chunk.length <= FEISHU_POST_MAX_CHARS);
          assert.ok(Buffer.byteLength(chunk) <= FEISHU_POST_MAX_BYTES);
          assert.ok(chunk.startsWith(header) && chunk.endsWith(closing));
          const part = chunk.slice(header.length, -closing.length);
          assert.ok(part.length > 0);
          return part;
        });
        assert.equal(parts.join(''), body);
      });
    }
  }
  
  it('reopens with a bare marker when repeating the header would leave no room for code', () => {
    const header = '~~~' + 'a'.repeat(85);
    const body = '0123456789'.repeat(5);
    const chunks = splitFeishuMarkdown(`${header}\n${body}\n~~~`, 100);
    assert.deepEqual(chunks, [`${header}\n~~~`, `~~~\n${body}\n~~~`]);
  });
});

describe('Outbound standard Markdown ![alt](local-path) stripping without host-path leakage', () => {
  it('strips extracted ![alt](/abs/path), ![alt](deliverables/...), and ![alt](file:///...) while preserving remote URLs, code spans, and security boundaries', () => {
    const base = mkTmp('leaf-i5033-md-img-strip-');
    const workRoot = path.join(base, 'projects');
    const delivDir = path.join(workRoot, 'Master', 'deliverables', 'I5033');
    const outsideImg = path.join(base, 'outside.png');
    fs.mkdirSync(delivDir, { recursive: true });

    const chartPng = path.join(delivDir, 'chart.png');
    const flowPng = path.join(delivDir, 'flow.png');
    const reportPdf = path.join(delivDir, 'report.pdf');
    fs.writeFileSync(chartPng, VALID_PNG);
    fs.writeFileSync(flowPng, VALID_PNG);
    fs.writeFileSync(reportPdf, VALID_PDF);
    fs.writeFileSync(outsideImg, VALID_PNG);

    // 1. Absolute path, relative deliverables/ path, file:// URI, nested brackets in alt, duplicate refs
    const mixed = [
      '架构总览如下：',
      '',
      `![架构图 [v2]](${chartPng})`,
      '',
      `重复引用：![同图](${chartPng})`,
      `行内图片 ![流程](deliverables/I5033/flow.png) 已确认`,
      `- ![文件URI](file://${chartPng})`,
      `> ![PDF附件](${reportPdf})`,
      '远端图片保留：![外链](https://example.com/chart.png)',
      `行内代码保留：\`![示例](${chartPng})\``,
      '```md',
      `![代码块示例](${chartPng})`,
      '```',
      `越界与缺失保留原样：![越界](${outsideImg}) ![缺失](deliverables/I5033/missing.png)`,
    ].join('\n');

    const res = extractAndStripEmbeddedLocalMedia(mixed, { uploadRoots: [workRoot] });
    assert.deepEqual(
      res.attachments.map((a) => ({ kind: a.kind, name: a.name, localPath: a.localPath })),
      [
        { kind: 'image', name: 'chart.png', localPath: chartPng },
        { kind: 'image', name: 'flow.png', localPath: flowPng },
        { kind: 'file', name: 'report.pdf', localPath: reportPdf },
      ],
    );
    assert.equal(
      res.cleanedText,
      [
        '架构总览如下：',
        '',
        '[配图 1：架构图 [v2]]',
        '',
        '重复引用：[配图 1：同图]',
        '行内图片 [配图 2：流程] 已确认',
        '- [配图 1：文件URI]',
        '',
        '远端图片保留：![外链](https://example.com/chart.png)',
        `行内代码保留：\`![示例](${chartPng})\``,
        '```md',
        `![代码块示例](${chartPng})`,
        '```',
        `越界与缺失保留原样：![越界](${outsideImg}) ![缺失](deliverables/I5033/missing.png)`,
      ].join('\n'),
    );
    assert.ok(!res.cleanedText.includes('![架构图 [v2]]'));
    assert.ok(!res.cleanedText.includes('deliverables/I5033/flow.png'));
    assert.ok(!res.cleanedText.includes('file://'));
    assert.ok(!res.cleanedText.includes(reportPdf));

    // 2. Standalone standard Markdown local image collapses to empty string
    const standaloneAbs = extractAndStripEmbeddedLocalMedia(`![架构图](${chartPng})`, { uploadRoots: [workRoot] });
    assert.equal(standaloneAbs.attachments.length, 1);
    assert.equal(standaloneAbs.cleanedText, '');

    const standaloneRel = extractAndStripEmbeddedLocalMedia('  ![流程图](deliverables/I5033/flow.png)  \n', {
      uploadRoots: [workRoot],
    });
    assert.equal(standaloneRel.attachments.length, 1);
    assert.equal(standaloneRel.cleanedText, '');
  });

  it('FeishuAdapter.send uploads ![alt](local-path) attachments without leaking host paths or emitting orphan image bubbles', async () => {
    const base = mkTmp('leaf-i5033-send-');
    const workRoot = path.join(base, 'projects');
    const delivDir = path.join(workRoot, 'Master', 'deliverables', 'I5033');
    fs.mkdirSync(delivDir, { recursive: true });
    const chartPng = path.join(delivDir, 'chart.png');
    const flowPng = path.join(delivDir, 'flow.png');
    fs.writeFileSync(chartPng, VALID_PNG);
    fs.writeFileSync(flowPng, VALID_PNG);

    const mock = await startMockFeishuMediaServer();
    try {
      const adapter = new FeishuAdapter({
        appId: 'cli_i5033_send',
        appSecret: 'sec_i5033_send',
        apiBase: mock.apiBase,
        defaultChatId: 'oc_chat_i5033',
        uploadRoots: [workRoot],
      });

      // 1. Mixed prose + absolute & relative ![alt](path) -> 1 cleaned post + 2 image messages, 0 path leaks
      const mixedReceipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_i5033',
        text: [
          '结果图如下：',
          '',
          `![架构图](${chartPng})`,
          '',
          '![流程图](deliverables/I5033/flow.png)',
        ].join('\n'),
        idempotencyKey: 'i5033-mixed',
      });
      assert.equal(mixedReceipt.ok, true);
      assert.equal(mock.uploads.length, 2);
      assert.equal(mock.messages.length, 3);
      assert.equal(mock.messages[0]!.msgType, 'post');
      assert.equal(mock.messages[1]!.msgType, 'image');
      assert.equal(mock.messages[2]!.msgType, 'image');
      const sentPost = getPostMarkdown(mock.messages[0]!);
      assert.equal(sentPost, '结果图如下：\n\n[配图 1：架构图]\n\n[配图 2：流程图]');
      assert.ok(!sentPost.includes(chartPng), 'host absolute path must never leak into outbound Feishu post');
      assert.ok(!sentPost.includes('deliverables/I5033/'), 'relative local path must never leak into outbound Feishu post');

      // 2. Standalone ![alt](local-path) -> sends ONLY the image attachment (0 empty text bubble)
      const standaloneReceipt = await adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat_i5033',
        text: `![架构图](${chartPng})`,
        idempotencyKey: 'i5033-standalone',
      });
      assert.equal(standaloneReceipt.ok, true);
      assert.equal(mock.messages.length, 4, 'standalone ![alt](path) must NOT send an extra post text bubble');
      assert.equal(mock.messages[3]!.msgType, 'image');
    } finally {
      await mock.close();
    }
  });
});

describe('Feishu 28KB Card V2 native table preservation and inline image anchors', () => {
  it('renders 9,050–15,000 char comparison-table reports as native Card V2 without falling back to post code blocks, and splits >28KB reports into sequential Card V2 chunks', async () => {
    const sent: Array<{ msgType: string; content: string; idempotencyKey?: string; isBackgroundNotification?: boolean }> = [];
    const fake = {
      config: { consoleBaseUrl: 'https://console.example.com', now: () => 1_750_000_000_000 },
      channel: 'feishu' as const,
      stateStore: undefined,
      async postMessage(
        _receiveId: string,
        msgType: string,
        content: string,
        opts?: { idempotencyKey?: string; isBackgroundNotification?: boolean },
      ) {
        sent.push({
          msgType,
          content,
          idempotencyKey: opts?.idempotencyKey,
          isBackgroundNotification: opts?.isBackgroundNotification,
        });
        return { ok: true as const, channel: 'feishu' as const, deliveredAt: 1_750_000_000_000, externalMessageId: `om_${sent.length}` };
      },
    };

    const tableRows = Array.from({ length: 12 }, (_, idx) => {
      const n = idx + 1;
      return `| Option ${n} | [[I${5100 + n}]] | [[deliverables/I${5100 + n}/report.html|Option ${n} Report]] | ${(10 + n * 1.5).toFixed(1)} ms |`;
    });
    const report9050 = [
      '# Comparison Report',
      '',
      'Summary paragraph: '.concat('Benchmark analysis details for candidate evaluation. '.repeat(170)),
      '',
      '| Candidate | Issue | Deliverable | Latency |',
      '| :--- | :--- | :--- | :--- |',
      ...tableRows,
    ].join('\n');

    assert.ok(report9050.length > 9_000, `expected >9000 chars, got ${report9050.length}`);
    const singleReceipt = await FeishuAdapter.prototype.sendMarkdown.call(fake, 'oc_chat_tbl', report9050, {
      idempotencyKey: 'tbl-9050',
    });
    assert.equal(singleReceipt.ok, true);
    assert.equal(sent.length, 1, 'should emit a single native Card V2 message when UTF-8 JSON <= 28,000 B');
    assert.equal(sent[0]!.msgType, 'interactive');
    assert.ok(Buffer.byteLength(sent[0]!.content, 'utf8') <= 28_000);
    const singleCard = JSON.parse(sent[0]!.content) as {
      schema: string;
      body: { elements: Array<{ tag: string; content: string }> };
    };
    assert.equal(singleCard.schema, '2.0');
    const cardMd = singleCard.body.elements[0]!.content;
    assert.ok(cardMd.includes('| Candidate | Issue | Deliverable | Latency |'), 'native pipe table must stay intact');
    assert.ok(!cardMd.includes('```text'), 'must not downgrade to monospace code block');
    assert.ok(cardMd.includes('[Option 1 Report](https://console.example.com/api/deliverables/'), 'clickable links must stay live');

    // Oversized table-bearing report (> 28,000 B Card V2 JSON) splits cleanly into sequential Card V2 chunks
    sent.length = 0;
    const hugeTableRows = Array.from({ length: 160 }, (_, idx) => {
      const n = idx + 1;
      return `| Candidate-${n} | [[I${6000 + n}]] | [[deliverables/I${6000 + n}/report.html|Candidate ${n} Interactive Review]] | P95=${n}ms |`;
    });
    const hugeReport = [
      '# Large Convergence Table',
      '',
      '| Candidate | Issue | Deliverable | Notes |',
      '| :--- | :--- | :--- | :--- |',
      ...hugeTableRows,
    ].join('\n');
    const multiReceipt = await FeishuAdapter.prototype.sendMarkdown.call(fake, 'oc_chat_tbl', hugeReport, {
      idempotencyKey: 'tbl-huge',
    });
    assert.equal(multiReceipt.ok, true);
    assert.ok(sent.length >= 2, `expected multiple Card V2 chunks, got ${sent.length}`);
    for (let i = 0; i < sent.length; i += 1) {
      const item = sent[i]!;
      assert.equal(item.msgType, 'interactive', `chunk ${i + 1} must remain Card V2 interactive`);
      assert.ok(
        Buffer.byteLength(item.content, 'utf8') <= 28_000,
        `chunk ${i + 1} exceeds 28,000 B: ${Buffer.byteLength(item.content, 'utf8')}`,
      );
      const parsed = JSON.parse(item.content) as { schema: string; body: { elements: Array<{ content: string }> } };
      assert.equal(parsed.schema, '2.0');
      const md = parsed.body.elements[0]!.content;
      assert.ok(md.includes('| Candidate | Issue | Deliverable | Notes |'), `chunk ${i + 1} must repeat GFM table header`);
      assert.ok(!md.includes('```text'), `chunk ${i + 1} must not collapse into code block`);
      assert.equal(item.idempotencyKey, `tbl-huge:p${i + 1}/${sent.length}`);
      assert.equal(item.isBackgroundNotification, i > 0);
    }
  });

  it('preserves ordered paragraph image anchors [配图 N：caption] across multi-section reports', () => {
    const base = mkTmp('leaf-img-anchors-');
    const workRoot = path.join(base, 'projects');
    const delivDir = path.join(workRoot, 'Master', 'deliverables', 'I900');
    fs.mkdirSync(delivDir, { recursive: true });
    const img1 = path.join(delivDir, 'latency.png');
    const img2 = path.join(delivDir, 'memory.png');
    const img3 = path.join(delivDir, 'flame.png');
    fs.writeFileSync(img1, VALID_PNG);
    fs.writeFileSync(img2, VALID_PNG);
    fs.writeFileSync(img3, VALID_PNG);

    const report = [
      '## 第 1 节：延迟分析',
      '![延迟对比图](deliverables/I900/latency.png)',
      '如上图所示，P95 下降明显。',
      '',
      '## 第 2 节：内存水位',
      `![[${img2}|内存水位图]]`,
      '',
      '## 第 3 节：火焰图',
      `![[${img3}]]`,
    ].join('\n');

    const res = extractAndStripEmbeddedLocalMedia(report, { uploadRoots: [workRoot] });
    assert.deepEqual(
      res.attachments.map((a) => a.localPath),
      [img1, img2, img3],
    );
    assert.equal(
      res.cleanedText,
      [
        '## 第 1 节：延迟分析',
        '[配图 1：延迟对比图]',
        '如上图所示，P95 下降明显。',
        '',
        '## 第 2 节：内存水位',
        '[配图 2：内存水位图]',
        '',
        '## 第 3 节：火焰图',
        '[配图 3]',
      ].join('\n'),
    );
  });
});
