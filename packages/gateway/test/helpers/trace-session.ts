import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { localAgyHomeIsolation, resolvePersistentHomePath } from '../../../harness/src/index.ts';
import { nativeTranscriptReader } from '../../../platform/src/index.ts';
import type { BoundaryMessageInput } from '../../../kernel/src/index.ts';
import { TurnTrace } from '../../../runner/src/turn-trace.ts';
import { ReadOnlyLocalStore } from '../../../store/src/index.ts';
import type { GatewayStackHandle } from './stack.ts';

type Provider = 'agy' | 'codex' | 'pi' | 'claude';
type Row = Record<string, unknown>;

const tasks = [
  '从头过一遍桌面端安装过程，找出第一次启动卡住的原因。',
  '在空目录里重新安装，保留每一步输出和退出码。',
  '再看一下导入旧项目时目录选择的默认值。',
  '把第一次启动和第二次启动的日志按时间排在一起。',
  '确认重试时没有覆盖本地已有的项目设置。',
  '看一下离线启动，网络超时时也要能打开工作区。',
  '先排除系统代理的影响，分别跑一次有代理和无代理。',
  '我还想知道为什么第二次打开速度快了这么多。',
  '核对缓存目录权限，检查换一个账号还能不能复现。',
  '把导入项目后的首次索引也算进去。',
  '清理测试缓存后重新测一次，确认数据一致。',
  '对照修改前的基线，再跑一次完整启动流程。',
  '只汇报复现条件、修复位置和最后一轮验证结果。',
  '下一件事，回到项目导入页面。',
];
const tools = [{ name: 'shell', description: 'Run a command', input_schema: { type: 'object', properties: { cmd: { type: 'string' } } } }];
const leaf = '<leaf-system-context>\nReview one workspace at a time. Preserve the user’s files.\n<memory>Keep existing project settings.</memory>\n</leaf-system-context>';
const handoff = '<compact-handoff>前次已确认安装包可以正常解压，继续验证第一次启动。</compact-handoff>';

export async function seedTranscriptSession(
  stack: GatewayStackHandle,
  provider: Provider,
  withNative = true,
  retainNativeFile = false,
) {
  const { db, tracesDir, workDir, dir } = stack;
  const actorId = 'coordinator-' + provider;
  const sid = provider === 'codex'
    ? '019f1af9-b400-7abc-8def-000000000001'
    : 'session-' + provider;
  const active = 'I' + 87;
  const other = 'I' + 29;
  const runtimeId = 'test-slot';
  const desktop = path.join(dir, 'home');
  const local = localAgyHomeIsolation({ actorId, runtimeId, env: { HOME: desktop }, dbPath: stack.dbPath });
  const home = provider === 'agy' ? resolvePersistentHomePath(local).homeDir
    : provider === 'codex' ? path.join(dir, 'delegate-homes', 'codex-' + runtimeId, actorId)
    : provider === 'claude' ? path.join(dir, 'harness-homes', 'claude', runtimeId, actorId)
    : desktop;
  const file = provider === 'agy' ? path.join(home, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs', 'transcript_full.jsonl')
    : provider === 'codex' ? path.join(home, '.codex', 'sessions', '2026', '07', '01', 'rollout-2026-07-01T08-00-00-' + sid + '.jsonl')
    : provider === 'pi' ? path.join(home, '.pi', 'agent', 'sessions', '--' + workDir.replace(/^[/\\]/u, '').replaceAll(/[/\\:]/gu, '-') + '--', '2026-07-01T08-00-00_' + sid + '.jsonl')
    : path.join(home, '.claude', 'projects', workDir.replace(/[^a-zA-Z0-9]/g, '-'), sid + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const read = nativeTranscriptReader(provider, { HOME: home }, workDir)!;
  db.raw.prepare("INSERT INTO actors (id, kind, name, status, updated_at, work_dir) VALUES (?, 'root', '主助手', 'idle', 1, ?)").run(actorId, workDir);
  const insertIssue = db.raw.prepare(`INSERT INTO issues (id,num,title,body,status,priority,created_at,updated_at,meta)
    VALUES (?,?,?,'','doing',2,1,1,'{}')`);
  insertIssue.run(active, 87, '桌面端首次启动');
  insertIssue.run(other, 29, '导入已有项目');
  const store = new ReadOnlyLocalStore({ dbPath: stack.dbPath, tracesDir });
  const actor = store.actors.get(actorId)!;
  const rawMarker = '载入工作区启动检查环境 · ' + provider;
  const reply = '空目录首次启动时，应用等待网络探测完成。已将探测移到工作区打开之后。离线、有代理和无代理三组启动验证均通过，原有项目设置保留。';
  let seq = 0;
  let parentId: string | null = null;
  let step = 0;
  let before = 0;
  let storedRecords = 0;
  let totalRecords = 0;
  const startTime = Date.UTC(2026, 6, 1);
  try {
    for (let n = 1; n <= tasks.length; n++) {
      const at = startTime + n * 60_000;
      const issue = n === 1 || n % 3 === 0 ? '' : n % 4 === 2 ? other : active;
      const prompt = (n === 1 ? leaf + '\n' + handoff + '\n' : '') +
        (n === 1 ? '<world>active=1</world>' : '<world-delta>active=' + n + '</world-delta>') + '\n<ch:owner' + (issue ? ' issue="' + issue + '"' : '') +
        '>\n' + tasks[n - 1] + '\n</ch:owner>';
      const trace = new TurnTrace(actor, tracesDir, [], issue);
      if (n === 1) { trace.systemPrompt = leaf; trace.handoff(handoff); }
      if (n === 5) trace.issueIds.add(other);
      const req = trace.cli(prompt, provider === 'pi' ? 'oar-pi' : provider, n === 1 ? 'main' : 'resume');
      req.at = at;
      const rows: Row[] = [];
      const write = (row: Row) => {
        const timestamp = new Date(at + (rows.length + 1) * 1_000).toISOString();
        rows.push(provider === 'agy' ? {
          step_index: step++, created_at: timestamp, status: 'DONE',
          ...(row.type === 'PLANNER_RESPONSE' ? {
            model: 'test-model', input_tokens: 1200 * n, cache_read_tokens: 1100 * (n - 1), output_tokens: 60,
          } : {}),
          ...row,
        } : { timestamp, ...row });
      };
      if (n === 1) {
        if (provider === 'codex') write({ type: 'session_meta', payload: { id: sid, base_instructions: { text: rawMarker }, dynamic_tools: tools } });
        if (provider === 'agy') write({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: rawMarker });
        if (provider === 'pi') write({ type: 'session', version: 3, id: sid, cwd: workDir });
      }
      function message(role: string, text: string) {
        if (provider === 'agy') write({ source: role === 'user' ? 'USER_EXPLICIT' : 'MODEL', type: role === 'user' ? 'USER_INPUT' : 'PLANNER_RESPONSE', content: text });
        if (provider === 'codex') {
          write({ type: 'event_msg', payload: { type: role === 'user' ? 'user_message' : 'agent_message', message: text } });
          write({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
        }
        if (provider === 'pi' || provider === 'claude') nested(role, [{ type: 'text', text }]);
      }
      function nested(role: string, content: Row[], extra: Row = {}) {
        const id = 'node-' + (++step);
        const body = { role, content, timestamp: at, ...extra };
        if (provider === 'pi') write({ type: 'message', id, parentId, message: body });
        else write({ type: role, sessionId: sid, uuid: id, parentUuid: parentId, message: body });
        parentId = id;
      }
      message('user', prompt);
      const tool = (j: number, cmd: string, output: string) => {
        const call = 'call-' + n + '-' + j;
        const args = { cmd };
        req.steps.push({ kind: 'tool', ts: at, input: args, output, toolName: 'shell', callId: call, status: 'done' });
        if (provider === 'agy') {
          write({ type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: { CommandLine: cmd } }] });
          write({ type: 'GENERIC', source: 'MODEL', content: output });
        } else if (provider === 'codex') {
          write({ type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: call, arguments: JSON.stringify(args) } });
          write({ type: 'response_item', payload: { type: 'function_call_output', call_id: call, output } });
        } else if (provider === 'pi') {
          nested('assistant', [{ type: 'toolCall', id: call, name: 'shell', arguments: args }]);
          nested('toolResult', [{ type: 'text', text: output }], { toolName: 'shell', toolCallId: call, isError: false });
        } else {
          nested('assistant', [{ type: 'tool_use', id: call, name: 'shell', input: args }]);
          nested('user', [{ type: 'tool_result', tool_use_id: call, content: output }]);
        }
      };
      message('assistant', '检查第 ' + n + ' 组启动记录。' + (n === 1 && (provider === 'pi' || provider === 'claude') ? rawMarker : ''));
      const long = Array.from({ length: 460 }, (_, i) => 'boot ' + n + ' · step ' + i + ' · cache ready, workspace opened (exit 0)').join('\n');
      tool(1, 'node scripts/check-startup.mjs --sample ' + n, long + '\nEND-OF-LOG-' + n);
      tool(2, 'node scripts/check-settings.mjs --sample ' + n, '配置完整，未覆盖文件。');
      if (n === 13) {
        seq = Number(db.raw.prepare("INSERT INTO inbox (target_actor_id,sender_id,kind,ref_id,payload,deliver_at,created_at) VALUES ('user',?,'issue_say',?,?,?,?)")
          .run(actorId, active, JSON.stringify({ body: reply, turnId: sid + '-' + n }), at + 9_500, at + 9_500).lastInsertRowid);
        tool(3, 'ctx issue say ' + active + ' --file -\n' + reply, 'posted inboxSeq=' + seq);
        tool(4, 'echo after-delivery', 'after-delivery-marker');
      }
      req.response = '完成第 ' + n + ' 组检查。';
      message('assistant', req.response);
      totalRecords += rows.length;
      fs.appendFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      if (withNative) {
        const cursor = trace.transcriptCursor(db.raw, sid);
        const slice = await read(sid, prompt, cursor, { cutoff: at + 30_000 });
        assert.ok(slice, provider + ' native round ' + n);
        assert.equal(slice.start, before, 'no prior bytes copied into a new manifest');
        assert.equal(slice.records.length, rows.length);
        before = slice.end;
        storedRecords += slice.records.length;
        req.harness = slice;
      }
      const messageId = 'msg-' + sid + '-' + n;
      const assistant: BoundaryMessageInput = { id: messageId, role: 'assistant', kind: 'assistant', summary: req.response, meta: {
        externalSessionId: sid, continuationKey: provider, runtimeId,
        ...(provider === 'agy' ? { agySessionId: sid } : {}),
        ...(provider === 'codex' ? { delegateProvider: provider } : {}),
      } };
      await trace.attach(assistant);
      assert.ok(assistant.contextBlobs?.length);
      db.raw.prepare("INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, 'assistant', 'assistant', ?, ?, ?)")
        .run(messageId, actorId, sid + '-' + n, req.response, at + 30_000, JSON.stringify(assistant.meta));
      for (const blob of assistant.contextBlobs) db.raw.prepare('INSERT INTO trace_context_refs (message_id,sha256) VALUES (?,?)').run(messageId, blob.sha256);
    }
  } finally {
    store.close();
  }
  if (withNative) assert.equal(storedRecords, totalRecords);
  if (!retainNativeFile) fs.unlinkSync(file);
  const query = '?actor=' + actorId + '&issue=' + active + '&messageId=inbox:' + seq;
  return { query, reply, seq, active, actorId, tasks, rawMarker, sid, file };
}
