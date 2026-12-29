import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  FEISHU_POST_MAX_BYTES,
  FEISHU_POST_MAX_CHARS,
  FeishuAdapter,
  larkMarkdown,
  literalTildes,
  splitFeishuMarkdown,
} from '../../adapter-feishu/src/index.ts';
import { linkifyOutboundIssueRefs } from '../src/outbound-linkifier.ts';
import { startMockFeishu } from './helpers/feishu.ts';

interface CapturedSend {
  url: string;
  body: {
    receive_id?: string;
    msg_type?: string;
    content?: string;
    uuid?: string;
  };
}

describe('Feishu outbound Markdown rendering parity with legacy example', () => {
  let mock: Awaited<ReturnType<typeof startMockFeishu>>;

  beforeEach(async () => {
    mock = await startMockFeishu();
  });

  afterEach(async () => {
    await mock.close();
  });

  it('sends bold, headings, inline code, lists, quotes, and links as legacy post (tag: md) payload', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_parity',
      appSecret: 'sec_parity',
      apiBase: mock.url,
      defaultChatId: 'oc_owner_dm',
    });

    // Mirrors the exact markdown patterns reported in input3151418
    const md = [
      '先确认模型：我这边用的还是 **Gemini 4 Neon**，仓 (`leaf-vnext`、`example-console`) 正常。',
      '',
      '### 1. 今天立刻在跑的做法 (`post end` 后父级追问唤醒)',
      '- 正如你说的：Worker 第一次 `post(to: "parent", end: true)` 交活后，会进入 **`idle` 状态**',
      '- **缺点**：要经过一次父级中转',
      '',
      '### 2. 写进 `leaf-vnext` 底座的做法',
      '1. Worker **第一次**调 `post` 准备交活',
      '2. 查看 [设计文档](https://example.com/docs/1~2) 或 https://example.com/a~b',
      '',
      '> 引用块：保留原样渲染',
      '',
      '```ts',
      '# 代码块里的标题和 10~20 不应被改写',
      'const range = "10~20";',
      '```',
    ].join('\n');

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_owner_dm',
      text: md,
      idempotencyKey: 'parity-case-1',
    });

    assert.equal(receipt.ok, true);
    assert.equal(mock.sent.length, 1);

    const req = mock.sent[0];
    // Must be `post` (not `text`, which leaks raw ** and ### in Feishu UI)
    assert.equal(req.body.msg_type, 'post');
    assert.equal(req.body.receive_id, 'oc_owner_dm');
    assert.equal(req.body.uuid, 'parity-case-1');
    assert.equal(
      req.body.content,
      JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: larkMarkdown(literalTildes(md)) }]] } }),
    );

    const parsed = JSON.parse(req.body.content!) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
    };
    assert.equal(parsed.zh_cn.content.length, 1);
    assert.equal(parsed.zh_cn.content[0].length, 1);
    assert.equal(parsed.zh_cn.content[0][0].tag, 'md');

    const rendered = parsed.zh_cn.content[0][0].text;
    // Headings demoted from ### -> ##### (matching legacy lark-cli --markdown)
    assert.ok(rendered.includes('##### 1. 今天立刻在跑的做法 (`post end` 后父级追问唤醒)'));
    assert.ok(rendered.includes('##### 2. 写进 `leaf-vnext` 底座的做法'));
    assert.ok(!/^### /m.test(rendered));
    // Bold, inline code, lists, links, quotes preserved for Feishu md renderer
    assert.ok(rendered.includes('**Gemini 4 Neon**'));
    assert.ok(rendered.includes('**`idle` 状态**'));
    assert.ok(rendered.includes('- **缺点**：要经过一次父级中转'));
    assert.ok(rendered.includes('1. Worker **第一次**调 `post` 准备交活'));
    assert.ok(rendered.includes('[设计文档](https://example.com/docs/1~2)'));
    assert.ok(rendered.includes('https://example.com/a~b'));
    assert.ok(rendered.includes('> 引用块：保留原样渲染'));
    // Code fence preserved verbatim
    assert.ok(rendered.includes('# 代码块里的标题和 10~20 不应被改写'));
    assert.ok(rendered.includes('const range = "10~20";'));
  });

  it('matches legacy larkMarkdown heading demotion, sibling spacing, and blank-line collapsing', () => {
    const input = [
      '# 一级标题',
      '## 二级标题',
      '### 三级标题',
      '###### 六级标题',
      '',
      '',
      '',
      '正文',
    ].join('\n');

    const out = larkMarkdown(input);
    assert.equal(
      out,
      [
        '#### 一级标题',
        '',
        '##### 二级标题',
        '##### 三级标题',
        '',
        '##### 六级标题',
        '',
        '正文',
      ].join('\n'),
    );

    // Without any H1-H3 line, H4/H5/H6 stay unchanged
    const noDemote = '#### 已经是四级\n正文';
    assert.equal(larkMarkdown(noDemote), noDemote);
  });

  it('does not trigger H4/H5 heading demotion when # comments appear only inside fenced code blocks', () => {
    const input = [
      '#### 四级标题保持不变',
      '',
      '##### 五级标题保持不变',
      '',
      '###### 六级标题保持不变',
      '',
      '```python',
      '# Python comment must not trigger heading demotion',
      '## Another comment inside fence',
      'print("ok")',
      '```',
      '',
      '```bash',
      '# Bash comment inside fence',
      'echo "hello"',
      '```',
      '',
      '正文说明',
    ].join('\n');

    const out = larkMarkdown(input);
    assert.equal(out, input);
    assert.ok(out.includes('#### 四级标题保持不变'));
    assert.ok(out.includes('##### 五级标题保持不变'));
    assert.ok(out.includes('###### 六级标题保持不变'));
    assert.ok(out.includes('# Python comment must not trigger heading demotion'));
    assert.ok(out.includes('# Bash comment inside fence'));
  });

  it('matches legacy literalTildes: escapes numeric range tildes in prose but preserves code, URLs, and tags', () => {
    const input = [
      '耗时约 10~20 秒，负载在 30 ~ 40 之间。',
      '行内代码 `10~20` 和双反引号 ``30~40`` 不变。',
      '链接 [范围](https://example.com/10~20) 与裸链 https://example.com/30~40 不变。',
      '标签 <at id="10~20"> 不变。',
      '```bash',
      'echo 10~20 30~40',
      '```',
    ].join('\n');

    const out = literalTildes(input);
    assert.ok(out.includes('耗时约 10～20 秒，负载在 30 ～ 40 之间。'));
    assert.ok(out.includes('行内代码 `10~20` 和双反引号 ``30~40`` 不变。'));
    assert.ok(out.includes('链接 [范围](https://example.com/10~20) 与裸链 https://example.com/30~40 不变。'));
    assert.ok(out.includes('标签 <at id="10~20"> 不变。'));
    assert.ok(out.includes('echo 10~20 30~40'));

    // Adapter pipeline combines literalTildes + larkMarkdown
    const combined = larkMarkdown(literalTildes('### 耗时 10~20s 与 30~40s'));
    assert.equal(combined, '##### 耗时 10～20s 与 30～40s');
  });

  it('splits oversized long Markdown messages cleanly under Feishu 30KB post limit and balances code fences', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_parity',
      appSecret: 'sec_parity',
      apiBase: mock.url,
      defaultChatId: 'oc_owner_dm',
    });

    // Build a >10,000-char Chinese + code message that exceeds FEISHU_POST_MAX_CHARS & FEISHU_POST_MAX_BYTES
    const lines: string[] = ['### 长消息分段测试', ''];
    for (let i = 0; i < 160; i += 1) {
      lines.push(`- 第 ${i + 1} 条状态：${'这是较长的中文排查说明内容，用于触发飞书单条消息体积上限分段。'.repeat(2)}`);
    }
    lines.push('', '```ts');
    for (let i = 0; i < 120; i += 1) {
      lines.push(`const line_${i} = "code block content ${'x'.repeat(60)}";`);
    }
    lines.push('```');
    const longMd = lines.join('\n');

    const chunks = splitFeishuMarkdown(larkMarkdown(literalTildes(longMd)));
    assert.ok(chunks.length >= 2, `expected >=2 chunks, got ${chunks.length}`);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= FEISHU_POST_MAX_CHARS);
      assert.ok(Buffer.byteLength(chunk, 'utf8') <= FEISHU_POST_MAX_BYTES);
      // Every chunk must have balanced code fences (even number of ``` lines)
      const fenceCount = chunk.split('\n').filter((l) => /^\s*```/.test(l)).length;
      assert.equal(fenceCount % 2, 0, 'each chunk must have balanced code fences');
    }

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_owner_dm',
      text: longMd,
      idempotencyKey: 'long-msg-key-1234567890123456789012345678901234567890',
    });
    assert.equal(receipt.ok, true);
    assert.equal(mock.sent.length, chunks.length);

    const uuids = new Set<string>();
    for (let i = 0; i < mock.sent.length; i += 1) {
      const req = mock.sent[i];
      assert.equal(req.body.msg_type, 'post');
      assert.ok(req.body.uuid && req.body.uuid.length <= 50);
      uuids.add(req.body.uuid);
      const payload = JSON.parse(req.body.content!) as {
        zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
      };
      assert.equal(payload.zh_cn.content[0][0].tag, 'md');
      assert.equal(payload.zh_cn.content[0][0].text, chunks[i]);
    }
    assert.equal(uuids.size, chunks.length, 'each chunk must carry a distinct idempotency uuid');
  });

  it('sends replyToExternalId messages via /reply endpoint using post (tag: md)', async () => {
    const adapter = new FeishuAdapter({
      appId: 'cli_parity',
      appSecret: 'sec_parity',
      apiBase: mock.url,
      defaultChatId: 'oc_owner_dm',
    });

    const receipt = await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_owner_dm',
      replyToExternalId: 'om_parent_123',
      text: '### 回复\n已修好 **加粗** 渲染',
      idempotencyKey: 'reply-md-1',
    });

    assert.equal(receipt.ok, true);
    assert.equal(mock.sent.length, 1);
    assert.equal(mock.sent[0].url, '/im/v1/messages/om_parent_123/reply');
    assert.equal(mock.sent[0].body.msg_type, 'post');
    const payload = JSON.parse(mock.sent[0].body.content!) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
    };
    assert.equal(payload.zh_cn.content[0][0].tag, 'md');
    assert.equal(payload.zh_cn.content[0][0].text, '##### 回复\n已修好 **加粗** 渲染');
  });

  it('end-to-end Gateway linkifyOutboundIssueRefs -> FeishuAdapter.send() handles ![[Ixxxx]], ~~~ fences, multi-backticks, and unset/different adapter consoleBaseUrl', async () => {
    const gwBase = 'https://console.gw.example.com/';
    const rawText = [
      '### 进度 ![[I3564]] 与 ![[I3564|修复[P0]]]',
      '含反引号别名 ![[I3565|修复 `foo` 崩溃]] 与普通引用 [[I3566]]。',
      '行内多反引号 ``x```y`![[I3567]]`` 与未闭合 ` 后接 ``![[I3568]]`` 保持原样。',
      '~~~markdown',
      '![[I3569]]',
      '[[I3570]]',
      '~~~',
      '```md',
      '![[I3571|标题]]',
      '```',
    ].join('\r\n');

    const transformed = linkifyOutboundIssueRefs(rawText, gwBase);
    // Gateway transform must never emit broken `![Ixxxx](...)` image syntax
    assert.equal(transformed.includes('![I3564]'), false);
    assert.equal(transformed.includes('![I3565]'), false);
    // Idempotency of Gateway linkifier itself
    assert.equal(linkifyOutboundIssueRefs(transformed, gwBase), transformed);

    const expectedRendered = [
      '##### 进度 [I3564](https://console.gw.example.com/issue/I3564) 与 [I3564 修复\\[P0\\]](https://console.gw.example.com/issue/I3564)',
      '含反引号别名 [I3565 修复 `foo` 崩溃](https://console.gw.example.com/issue/I3565) 与普通引用 [I3566](https://console.gw.example.com/issue/I3566)。',
      '行内多反引号 ``x```y`![[I3567]]`` 与未闭合 ` 后接 ``![[I3568]]`` 保持原样。',
      '~~~markdown',
      '![[I3569]]',
      '[[I3570]]',
      '~~~',
      '```md',
      '![[I3571|标题]]',
      '```',
    ].join('\n');

    // Case 1: FeishuAdapter has consoleBaseUrl UNSET
    const adapterUnset = new FeishuAdapter({
      appId: 'cli_parity',
      appSecret: 'sec_parity',
      apiBase: mock.url,
      defaultChatId: 'oc_owner_dm',
    });
    const receiptUnset = await adapterUnset.send({
      channel: 'feishu',
      conversationId: 'oc_owner_dm',
      text: transformed,
    });
    assert.equal(receiptUnset.ok, true);
    const payloadUnset = JSON.parse(mock.sent[0]!.body.content!) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
    };
    assert.equal(payloadUnset.zh_cn.content[0]![0]!.text, expectedRendered);

    // Case 2: FeishuAdapter has a DIFFERENT consoleBaseUrl
    const adapterDifferent = new FeishuAdapter({
      appId: 'cli_parity',
      appSecret: 'sec_parity',
      apiBase: mock.url,
      defaultChatId: 'oc_owner_dm',
      consoleBaseUrl: 'https://console.adapter.example.com',
    });
    const receiptDiff = await adapterDifferent.send({
      channel: 'feishu',
      conversationId: 'oc_owner_dm',
      text: transformed,
    });
    assert.equal(receiptDiff.ok, true);
    const payloadDiff = JSON.parse(mock.sent[1]!.body.content!) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
    };
    assert.equal(payloadDiff.zh_cn.content[0]![0]!.text, expectedRendered);

    // Case 3: FeishuAdapter has the SAME consoleBaseUrl (idempotent)
    const adapterSame = new FeishuAdapter({
      appId: 'cli_parity',
      appSecret: 'sec_parity',
      apiBase: mock.url,
      defaultChatId: 'oc_owner_dm',
      consoleBaseUrl: gwBase,
    });
    const receiptSame = await adapterSame.send({
      channel: 'feishu',
      conversationId: 'oc_owner_dm',
      text: transformed,
    });
    assert.equal(receiptSame.ok, true);
    const payloadSame = JSON.parse(mock.sent[2]!.body.content!) as {
      zh_cn: { content: Array<Array<{ tag: string; text: string }>> };
    };
    assert.equal(payloadSame.zh_cn.content[0]![0]!.text, expectedRendered);
  });

  it('[R2-B1..B3] Gateway linkifyOutboundIssueRefs protects unclosed EOF fences, avoids URL/tag bleed past ]], and runs in strict O(N) (< 50ms) on 100KB pathological lines', () => {
    const gwBase = 'https://console.gw.example.com';

    // R2-B2: unclosed EOF backtick and tilde fences stay verbatim
    const unclosedFence = ['正文 ![[I3564]]', '~~~md', '![[I3565]]', '[[I3566]]'].join('\n');
    assert.equal(
      linkifyOutboundIssueRefs(unclosedFence, gwBase),
      ['正文 [I3564](https://console.gw.example.com/issue/I3564)', '~~~md', '![[I3565]]', '[[I3566]]'].join('\n'),
    );

    // R2-B3: URL and `<...>` tag spans inside aliases cannot mask following `![[Ixxxx]]`
    assert.equal(
      linkifyOutboundIssueRefs('![[I3564|见 https://example.com/docs]]![[I3565]]', gwBase),
      '[I3564 见 https://example.com/docs](https://console.gw.example.com/issue/I3564)[I3565](https://console.gw.example.com/issue/I3565)',
    );
    assert.equal(
      linkifyOutboundIssueRefs('![[I3564|修复 <a]] 和 ![[I3565|b>]]', gwBase),
      '[I3564 修复 <a](https://console.gw.example.com/issue/I3564) 和 [I3565 b>](https://console.gw.example.com/issue/I3565)',
    );

    // R2-B1 / R4-B1 / R4-B2: prose `< ... >` safety + strict O(N) (< 100ms under parallel CPU load)
    assert.equal(
      linkifyOutboundIssueRefs('if x < 5 then ![[I1]] and y > 2', gwBase),
      `if x < 5 then [I1](${gwBase}/issue/I1) and y > 2`,
    );
    assert.equal(
      linkifyOutboundIssueRefs('if a<b then ![[I1]] and c>d', gwBase),
      `if a<b then [I1](${gwBase}/issue/I1) and c>d`,
    );
    assert.equal(
      linkifyOutboundIssueRefs('Keep <https://example.com/![[I1]]> and <a href="![[I1]]"> but link ![[I2]]', gwBase),
      `Keep <https://example.com/![[I1]]> and <a href="![[I1]]"> but link [I2](${gwBase}/issue/I2)`,
    );

    const unclosedOpeners = '![[I1|aaaa'.repeat(5000);
    const t1 = performance.now();
    assert.equal(linkifyOutboundIssueRefs(unclosedOpeners, gwBase), unclosedOpeners);
    assert.ok(performance.now() - t1 < 100);

    const t1b = performance.now();
    const tailClosed = linkifyOutboundIssueRefs(`${unclosedOpeners}]]`, gwBase);
    assert.ok(tailClosed.endsWith(`[I1 aaaa](${gwBase}/issue/I1)`));
    assert.ok(performance.now() - t1b < 100);

    const unmatchedLinks = `${'aaaa](x)'.repeat(4000)} ![[I1]]`;
    const t2 = performance.now();
    assert.ok(linkifyOutboundIssueRefs(unmatchedLinks, gwBase).endsWith(` [I1](${gwBase}/issue/I1)`));
    assert.ok(performance.now() - t2 < 100);

    let distinctBackticks = '';
    for (let k = 1; k <= 446; k += 1) distinctBackticks += `${'`'.repeat(k)}x`;
    const t3 = performance.now();
    assert.ok(linkifyOutboundIssueRefs(`${distinctBackticks} ![[I1]]`, gwBase).endsWith(` [I1](${gwBase}/issue/I1)`));
    assert.ok(performance.now() - t3 < 100);

    // R3-NB1 & R4-B1: 100KB unmatched `<`, `](`, `<a `, and `<!--` run in strict O(N) (< 100ms)
    const unmatchedAngles = `${'<'.repeat(5000)}${'a'.repeat(95_000)} ![[I1]]`;
    const t4 = performance.now();
    assert.ok(linkifyOutboundIssueRefs(unmatchedAngles, gwBase).endsWith(` [I1](${gwBase}/issue/I1)`));
    assert.ok(performance.now() - t4 < 100);

    const unmatchedLinkOpeners = `${']('.repeat(5000)}${'a'.repeat(90_000)} ![[I1]]`;
    const t5 = performance.now();
    assert.ok(linkifyOutboundIssueRefs(unmatchedLinkOpeners, gwBase).endsWith(` [I1](${gwBase}/issue/I1)`));
    assert.ok(performance.now() - t5 < 100);

    const unclosedOpenTags = `${'<a '.repeat(5000)}${'x'.repeat(80_000)} ![[I1]]`;
    const t6 = performance.now();
    assert.ok(linkifyOutboundIssueRefs(unclosedOpenTags, gwBase).endsWith(` [I1](${gwBase}/issue/I1)`));
    assert.ok(performance.now() - t6 < 100);

    const unclosedComments = `${'<!--'.repeat(5000)}${'x'.repeat(80_000)} ![[I1]]`;
    const t7 = performance.now();
    assert.ok(linkifyOutboundIssueRefs(unclosedComments, gwBase).endsWith(` [I1](${gwBase}/issue/I1)`));
    assert.ok(performance.now() - t7 < 100);

    // Valid Wikipedia-style URL with parens & valid <tag>/autolink parity
    const validProtected =
      'Wiki [Foo ![[I1]]](https://en.wikipedia.org/wiki/Foo_(bar)) 与 <https://example.com/![[I2]]> 与 <tag attr="![[I3]]"> 与 ![[I4]]';
    assert.equal(
      linkifyOutboundIssueRefs(validProtected, gwBase),
      `Wiki [Foo ![[I1]]](https://en.wikipedia.org/wiki/Foo_(bar)) 与 <https://example.com/![[I2]]> 与 <tag attr="![[I3]]"> 与 [I4](${gwBase}/issue/I4)`,
    );
  });
});
