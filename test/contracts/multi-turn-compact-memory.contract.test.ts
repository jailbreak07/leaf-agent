// Slice P-Deep: Zero-Mock Full-Stack Contract Tests for
//   1. Multi-Turn Auto-Compact End-to-End (KernelServer + SQLite + GatewayServer +
//      RunnerLoop + loopback OpenAI-compatible HTTP + real packages/cli/bin/ctx CLI)
//   2. Pinned-Note Memory Loop End-to-End (scoped/global note.create + ctx note --pin,
//      out-of-scope isolation, prompt reflection, CLI/Kernel note.unpin, retired
//      memory.set/memory.delete rejection, and post-compact prompt refresh)

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCtxMain } from '../../packages/cli/src/ctx/index.ts';
import { GatewayServer } from '../../packages/gateway/src/index.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelDb,
} from '../../packages/kernel/src/index.ts';
import {
  BUILTIN_TOOL_DECLARATIONS,
  createModelProvider,
  ReadOnlyLocalStore,
  runTurnLoop,
  ToolExecutorBridge,
} from '../../packages/runner/src/index.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BIN_CTX = path.join(REPO_ROOT, 'packages/cli/bin/ctx');
const OWNER_PASS = 'p-deep-owner-pass-2026';

interface CapturedLlmRequest {
  url: string;
  body: {
    model?: string;
    messages?: Array<{ role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }>;
    [key: string]: unknown;
  };
}

interface LlmScriptResponse {
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  promptTokens?: number;
  completionTokens?: number;
}

async function startLoopbackOpenAiServer(
  handler: (req: CapturedLlmRequest, index: number) => LlmScriptResponse,
): Promise<{
  baseUrl: string;
  captured: CapturedLlmRequest[];
  close: () => Promise<void>;
}> {
  const captured: CapturedLlmRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const parsed: CapturedLlmRequest = {
        url: req.url ?? '',
        body: raw ? (JSON.parse(raw) as CapturedLlmRequest['body']) : {},
      };
      const idx = captured.length;
      captured.push(parsed);
      const reply = handler(parsed, idx);

      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const promptTokens = reply.promptTokens ?? 180;
      const completionTokens = reply.completionTokens ?? 40;

      if (reply.toolCalls && reply.toolCalls.length > 0) {
        if (reply.text) {
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-pdeep-${idx}`,
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }],
            })}\n\n`,
          );
        }
        reply.toolCalls.forEach((tc, tcIdx) => {
          const argStr = JSON.stringify(tc.arguments);
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-pdeep-${idx}`,
              object: 'chat.completion.chunk',
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: tcIdx,
                        id: tc.id,
                        type: 'function',
                        function: { name: tc.name, arguments: argStr },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        });
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-pdeep-${idx}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-pdeep-${idx}`,
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: { content: reply.text ?? 'ok' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: promptTokens,
              completion_tokens: completionTokens,
              total_tokens: promptTokens + completionTokens,
            },
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

function runCtxSubprocess(
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string = REPO_ROOT,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(BIN_CTX, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      stdout += c;
    });
    child.stderr.on('data', (c: string) => {
      stderr += c;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => part?.type === 'text' ? part.text : JSON.stringify(part)).join('\n');
  }
  return JSON.stringify(content);
}

function extractSystemPrompt(req: CapturedLlmRequest): string {
  const msgs = req.body.messages ?? [];
  const sys = msgs.find((m) => m.role === 'system' || m.role === 'developer');
  if (!sys) return '';
  return messageText(sys.content);
}

function extractNonSystemMessages(
  req: CapturedLlmRequest,
): Array<{ role: string; text: string }> {
  const msgs = req.body.messages ?? [];
  return msgs
    .filter((m) => m.role !== 'system' && m.role !== 'developer')
    .map((m) => ({
      role: m.role,
      text: messageText(m.content),
    }));
}

interface DeepStack {
  tmpDir: string;
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  db: KernelDb;
  kernel: KernelServer;
  gateway: GatewayServer;
  gatewayUrl: string;
  kc: KernelClient;
  authHeaders: Record<string, string>;
  ctxEnvFor(actorId: string): NodeJS.ProcessEnv;
  createIssue(opts: { title: string; assignee: string; project?: string }): Promise<string>;
  sayOnIssue(issueId: string, text: string, to?: string): Promise<Record<string, unknown>>;
  cleanup(): Promise<void>;
}

async function createDeepStack(prefix: string): Promise<DeepStack> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = path.join(tmpDir, 'kernel.sock');

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, {
    socketPath,
    tracesDir,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
  });
  await kernel.start();

  const gateway = new GatewayServer({
    host: '127.0.0.1',
    port: 0,
    stateDbPath: dbPath,
    tracesDir,
    socketPath,
    requireAuth: true,
    authPassphrase: OWNER_PASS,
    sessionSecret: 'p-deep-hmac-secret',
    ssePollMs: 15,
    sseHeartbeatMs: 10_000,
  });
  const addr = await gateway.start();

  const kc = new KernelClient(socketPath);
  await kc.connect();

  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${OWNER_PASS}`,
  };

  return {
    tmpDir,
    dbPath,
    tracesDir,
    socketPath,
    db,
    kernel,
    gateway,
    gatewayUrl: addr.url,
    kc,
    authHeaders,

    ctxEnvFor(actorId: string): NodeJS.ProcessEnv {
      return {
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: socketPath,
        LEAF_ACTOR_ID: actorId,
        LEAF_TURN_ID: '',
        LEAF_LEASE_EPOCH: '',
      };
    },

    async createIssue(opts) {
      const res = await fetchJson(`${addr.url}/api/issues`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: opts.title,
          project: opts.project ?? 'proj-alpha',
          assignee: opts.assignee,
        }),
      });
      assert.equal(res.status, 201, `createIssue failed: ${JSON.stringify(res.body)}`);
      return (res.body.issue as Record<string, unknown>).id as string;
    },

    async sayOnIssue(issueId, text, to) {
      const res = await fetchJson(`${addr.url}/api/issues/${issueId}/say`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text, ...(to ? { to } : {}) }),
      });
      assert.equal(res.status, 200, `sayOnIssue failed: ${JSON.stringify(res.body)}`);
      return res.body;
    },

    async cleanup() {
      await kc.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try {
        db.close();
      } catch {
        // already closed
      }
      await fsp.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Slice P-Deep: Zero-Mock Multi-Turn Auto-Compact + Memory Live Broadcast Contract Suite', () => {
  it('1A: multi-turn auto-compact E2E persists compact note with valid sources, advances session, starts next turn cleanly, and keeps pre-compact entries readable by ID', async () => {
    const stack = await createDeepStack('leaf-pdeep-autocompact-');
    let llmCallIdx = 0;
    const llm = await startLoopbackOpenAiServer((_req) => {
      llmCallIdx += 1;
      if (llmCallIdx === 1) {
        // Turn 1 step 1: invoke a real built-in `read` tool call on a real workspace file
        return {
          text: 'Inspecting deployment diagnostics first.',
          toolCalls: [
            {
              id: 'call_diag_t1',
              name: 'read',
              arguments: { path: 'deploy-diag.txt' },
            },
          ],
          promptTokens: 200,
          completionTokens: 35,
        };
      }
      if (llmCallIdx === 2) {
        // Turn 1 step 2: final assistant reply after tool output
        return {
          text: 'ASSISTANT_T1_MARKER: verified initial diagnostics.',
          promptTokens: 320,
          completionTokens: 42,
        };
      }
      if (llmCallIdx === 3) {
        // Turn 2: reply before hitting auto-compact threshold
        return {
          text: 'ASSISTANT_T2_MARKER: logged intermediate checkpoint.',
          promptTokens: 500,
          completionTokens: 45,
        };
      }
      if (llmCallIdx === 4) {
        // Pre-flight compaction requests a summary before the regular turn reply.
        return { text: 'Diagnostics verified. Continue with telemetry analysis.' };
      }
      if (llmCallIdx === 5) {
        // Turn 3: after auto-compact triggered pre-flight
        return {
          text: 'ASSISTANT_T3_POST_COMPACT: continuing smoothly after automatic compaction.',
          promptTokens: 260,
          completionTokens: 40,
        };
      }
      // Turn 4: subsequent turn starting cleanly from the persisted compact note
      return {
        text: 'ASSISTANT_T4_CLEAN_FOLLOWUP: confirmed clean post-compact session.',
        promptTokens: 290,
        completionTokens: 38,
      };
    });

    try {
      await stack.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'root',
          kind: 'root',
          name: 'root',
          model: 'gpt-4o-mini',
          workDir: stack.tmpDir,
          budgetCents: -1,
          status: 'idle',
        },
      });
      await stack.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-compact',
          kind: 'worker',
          name: 'worker-compact',
          parentId: 'root',
          projectId: 'proj-alpha',
          model: 'gpt-4o-mini',
          workDir: stack.tmpDir,
          budgetCents: 20_000,
          status: 'idle',
        },
      });

      const issueId = await stack.createIssue({
        title: 'Multi-turn auto-compact contract verification',
        project: 'proj-alpha',
        assignee: 'worker-compact',
      });

      const provider = createModelProvider({
        kind: 'openai',
        apiMode: 'chat',
        baseUrl: llm.baseUrl,
        apiKey: 'sk-pdeep-local-test-key',
        retry: false,
      });

      // Write a real file inside the actor's workDir for the built-in `read` tool to inspect
      await fsp.writeFile(
        path.join(stack.tmpDir, 'deploy-diag.txt'),
        [
          'DIAG_HEADER: subsystem=deploy-log',
          'TOOL_SECRET_MARKER_T1: sha256=9f86d081884c7d659a2feaa0c55ad015',
          'STATUS: healthy',
        ].join('\n'),
        'utf8',
      );

      const tools = BUILTIN_TOOL_DECLARATIONS.filter((t) => t.name === 'read');
      const toolExecutor = new ToolExecutorBridge({
        tracesDir: stack.tracesDir,
        runtime: {
          worktreeRoot: stack.tmpDir,
          actorId: 'worker-compact',
        },
        alwaysSpillToCas: true,
      });

      // Split telemetry across turns so Turn 2 stays below 90% (including the persisted
      // baseline <world> frame) and Turn 3 crosses 90% to trigger pre-flight auto-compact.
      const telemetry = Array.from(
        { length: 225 },
        (_, i) => `chunk-${i.toString().padStart(3, '0')}=telemetry_payload_abcdef0123456789`,
      );
      const CONTEXT_WINDOW = 4500;

      // Turn 1: Goal + tool call + assistant reply
      await stack.sayOnIssue(
        issueId,
        'GOAL_MARKER_ALPHA: audit release pipeline and preserve evidence across turns.',
      );
      const t1 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'worker-compact',
        sessionId: 'sess-compact-e2e',
        provider,
        tools,
        toolExecutor,
        contextWindowTokens: CONTEXT_WINDOW,
      });
      assert.equal(t1.status, 'completed', `Turn 1 failed: ${t1.reason}`);
      assert.equal(t1.finalReplyText, 'ASSISTANT_T1_MARKER: verified initial diagnostics.');
      assert.equal(t1.sessionId, 'sess-compact-e2e');
      assert.equal(t1.autoCompacted, undefined, 'Turn 1 must not auto-compact');

      // Capture pre-compact tool & assistant entry IDs from SQLite
      const preCompactMessages = stack.db.raw
        .prepare(
          `SELECT id, role, kind, summary FROM messages_meta
           WHERE actor_id = 'worker-compact' ORDER BY created_at ASC, rowid ASC`,
        )
        .all() as Array<{ id: string; role: string; kind: string; summary: string }>;
      const t1ToolEntry = preCompactMessages.find((m) => m.kind === 'tool' || m.role === 'tool');
      const t1AssistantEntry = preCompactMessages.find((m) =>
        m.summary.includes('ASSISTANT_T1_MARKER'),
      );
      assert.ok(t1ToolEntry, 'Expected persisted tool entry from Turn 1');
      assert.ok(t1AssistantEntry, 'Expected persisted assistant entry from Turn 1');

      // Persist a real note via packages/cli/bin/ctx subprocess referencing Turn 1's assistant entry
      const noteCli = await runCtxSubprocess(
        [
          'note',
          '-m',
          'NOTE_MARKER_T1: recorded pre-compact diagnostic summary for audit trail.',
          '--sources',
          t1AssistantEntry.id,
          '--actor',
          'worker-compact',
          '--json',
        ],
        stack.ctxEnvFor('worker-compact'),
      );
      assert.equal(noteCli.status, 0, `ctx note failed: ${noteCli.stderr}`);
      const createdNote = JSON.parse(noteCli.stdout) as { id: string; position: number };
      assert.ok(createdNote.id, 'ctx note must return a persisted note ID');

      // Turn 2: Intermediate turn that adds pre-compact history without crossing 90%
      await stack.sayOnIssue(
        issueId,
        `TURN2_STALE_PAYLOAD: intermediate checklist item before compaction. ${telemetry.slice(0, 130).join(' ')}`,
      );
      const t2 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'worker-compact',
        sessionId: 'sess-compact-e2e',
        initialBatchSeq: t1.committedSeq,
        provider,
        tools,
        toolExecutor,
        contextWindowTokens: CONTEXT_WINDOW,
      });
      assert.equal(t2.status, 'completed', `Turn 2 failed: ${t2.reason}`);
      assert.equal(t2.finalReplyText, 'ASSISTANT_T2_MARKER: logged intermediate checkpoint.');
      assert.equal(t2.sessionId, 'sess-compact-e2e');
      assert.equal(t2.autoCompacted, undefined, 'Turn 2 must stay below auto-compact threshold');

      // Turn 3: Large payload pushes estimated tokens >= 90% of CONTEXT_WINDOW -> triggers real auto-compact!
      const largeFiller = telemetry.slice(130).join(' ');
      await stack.sayOnIssue(
        issueId,
        `TURN3_TRIGGER_MARKER: analyze batch telemetry and advance cleanly. ${largeFiller}`,
      );
      const t3 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'worker-compact',
        sessionId: 'sess-compact-e2e',
        initialBatchSeq: t2.committedSeq,
        provider,
        tools,
        toolExecutor,
        contextWindowTokens: CONTEXT_WINDOW,
      });
      assert.equal(t3.status, 'completed', `Turn 3 failed: ${t3.reason}`);
      assert.equal(t3.autoCompacted, true, 'Turn 3 must trigger automatic compaction');
      assert.ok(t3.compactNoteId, 'Turn 3 must return persisted compactNoteId');
      assert.notEqual(
        t3.sessionId,
        'sess-compact-e2e',
        'Auto-compact must advance actor active session ID',
      );
      assert.match(t3.sessionId, /^sess-compact-e2e:c\d+$/);
      assert.equal(
        t3.finalReplyText,
        'ASSISTANT_T3_POST_COMPACT: continuing smoothly after automatic compaction.',
      );

      // (a) Verify compact note persisted with valid sources & deactivated pre-compact view entries
      const compactMsgRow = stack.db.raw
        .prepare(`SELECT id, role, kind, trace_id, meta FROM messages_meta WHERE id = ?`)
        .get(t3.compactNoteId) as
        | { id: string; role: string; kind: string; trace_id: string | null; meta: string }
        | undefined;
      assert.ok(compactMsgRow, 'Compact note must exist in messages_meta');
      assert.equal(compactMsgRow.kind, 'compact');
      assert.equal(compactMsgRow.role, 'system');
      const compactMeta = JSON.parse(compactMsgRow.meta) as {
        compact?: boolean;
        sources?: string[];
        content?: string;
      };
      assert.equal(compactMeta.compact, true);
      assert.ok(
        Array.isArray(compactMeta.sources) && compactMeta.sources.length > 0,
        `Compact note must persist non-empty sources, got: ${JSON.stringify(compactMeta.sources)}`,
      );
      assert.ok(
        compactMeta.sources.includes(t1AssistantEntry.id) ||
          compactMeta.sources.includes(createdNote.id) ||
          compactMeta.sources.some((s) => s.startsWith('inbox:worker-compact:')),
        `Compact note sources must reference pre-compact entries, got: ${JSON.stringify(compactMeta.sources)}`,
      );

      const activeViewAfterT3 = stack.db.raw
        .prepare(
          `SELECT entry_id, entry_kind, position, active FROM view_entries
           WHERE actor_id = 'worker-compact' AND active = 1 ORDER BY position ASC`,
        )
        .all() as Array<{ entry_id: string; entry_kind: string; position: number; active: number }>;
      const inactiveViewAfterT3 = stack.db.raw
        .prepare(
          `SELECT entry_id, entry_kind, active FROM view_entries
           WHERE actor_id = 'worker-compact' AND active = 0`,
        )
        .all() as Array<{ entry_id: string; entry_kind: string; active: number }>;
      assert.equal(
        activeViewAfterT3[0]?.entry_id,
        t3.compactNoteId,
        'Active view after auto-compact must start with the compact note',
      );
      assert.equal(activeViewAfterT3[0]?.entry_kind, 'compact');
      assert.ok(
        inactiveViewAfterT3.length >= 4,
        `Expected pre-compact entries deactivated, found ${inactiveViewAfterT3.length}`,
      );
      const inactiveIds = new Set(inactiveViewAfterT3.map((r) => r.entry_id));
      assert.ok(inactiveIds.has(t1AssistantEntry.id), 'Turn 1 assistant entry must be deactivated');
      assert.ok(inactiveIds.has(t1ToolEntry.id), 'Turn 1 tool entry must be deactivated');
      assert.ok(inactiveIds.has(createdNote.id), 'Pre-compact ctx note must be deactivated');

      // Real packages/cli/bin/ctx show reads the persisted compact note by ID
      const catCompact = await runCtxSubprocess(
        ['show', t3.compactNoteId, '--json'],
        stack.ctxEnvFor('worker-compact'),
      );
      assert.equal(catCompact.status, 0, `ctx show compactNoteId failed: ${catCompact.stderr}`);
      const catCompactBody = JSON.parse(catCompact.stdout) as { id: string; content: string };
      assert.equal(catCompactBody.id, t3.compactNoteId);
      assert.ok(catCompactBody.content.length > 0, 'Compact note content must be non-empty');

      // (b) Turn 4: next turn starts cleanly from the compact note (not stale pre-compact history)
      await stack.sayOnIssue(issueId, 'TURN4_POST_COMPACT_QUESTION: confirm active session state.');
      const t4 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'worker-compact',
        sessionId: 'sess-compact-e2e',
        initialBatchSeq: t3.committedSeq,
        provider,
        tools,
        toolExecutor,
        contextWindowTokens: CONTEXT_WINDOW,
      });
      assert.equal(t4.status, 'completed', `Turn 4 failed: ${t4.reason}`);
      assert.equal(t4.autoCompacted, undefined, 'The follow-up must fit without a second compact');
      assert.equal(
        t4.sessionId,
        t3.sessionId,
        'Turn 4 must restore the post-compact session, not revert to pre-compact session',
      );

      const t4Req = llm.captured[llm.captured.length - 1]!;
      const t4Messages = extractNonSystemMessages(t4Req);
      assert.ok(t4Messages.length >= 2, `Expected compact + followup messages, got ${t4Messages.length}`);
      assert.equal(t4Messages[0]!.role, 'user');
      assert.ok(
        t4Messages[0]!.text.includes(`<recovery-notice reason="compact_handoff" boundary="${t3.compactNoteId}"`) &&
          t4Messages[0]!.text.includes('<compact-handoff>'),
        `Turn 4 context must start with compact recovery notice for ${t3.compactNoteId}, got: ${t4Messages[0]!.text.slice(0, 200)}`,
      );
      const t4Combined = t4Messages.map((m) => m.text).join('\n');
      assert.ok(
        t4Combined.includes('ASSISTANT_T3_POST_COMPACT'),
        'Turn 4 context must include post-compact Turn 3 reply',
      );
      assert.ok(
        t4Combined.includes('TURN4_POST_COMPACT_QUESTION'),
        'Turn 4 context must include Turn 4 user message',
      );
      assert.ok(
        !t4Combined.includes('TOOL_SECRET_MARKER_T1'),
        'Turn 4 context must NOT include stale pre-compact tool output',
      );
      assert.ok(
        !t4Combined.includes('ASSISTANT_T1_MARKER'),
        'Turn 4 context must NOT include stale pre-compact Turn 1 assistant message',
      );
      assert.ok(
        !t4Combined.includes('NOTE_MARKER_T1'),
        'Turn 4 context must NOT include stale pre-compact note text',
      );
      assert.ok(
        !t4Combined.includes('TURN2_STALE_PAYLOAD'),
        'Turn 4 context must NOT include stale pre-compact Turn 2 payload',
      );

      // (c) Verify pre-compact entries remain intact & readable by ID via real CLI & Store read paths
      const catNote = await runCtxSubprocess(
        ['show', createdNote.id, '--json'],
        stack.ctxEnvFor('worker-compact'),
      );
      assert.equal(catNote.status, 0, `ctx show note failed: ${catNote.stderr}`);
      const catNoteBody = JSON.parse(catNote.stdout) as { id: string; content: string };
      assert.equal(catNoteBody.id, createdNote.id);
      assert.ok(catNoteBody.content.includes('NOTE_MARKER_T1'));

      const catTool = await runCtxSubprocess(
        ['show', t1ToolEntry.id, '--json'],
        stack.ctxEnvFor('worker-compact'),
      );
      assert.equal(catTool.status, 0, `ctx show tool failed: ${catTool.stderr}`);
      const catToolBody = JSON.parse(catTool.stdout) as { id: string; content: string };
      assert.equal(catToolBody.id, t1ToolEntry.id);
      assert.ok(catToolBody.content.includes('TOOL_SECRET_MARKER_T1'));

      const catAssistant = await runCtxSubprocess(
        ['show', t1AssistantEntry.id, '--json'],
        stack.ctxEnvFor('worker-compact'),
      );
      assert.equal(catAssistant.status, 0, `ctx show assistant failed: ${catAssistant.stderr}`);
      const catAssistantBody = JSON.parse(catAssistant.stdout) as { id: string; content: string };
      assert.equal(catAssistantBody.id, t1AssistantEntry.id);
      assert.ok(catAssistantBody.content.includes('ASSISTANT_T1_MARKER'));

      // Real ctx log --all lists deactivated pre-compact entries alongside active compact/post-compact entries
      const logAll = await runCtxMain(
        ['log', '--all', '--json'],
        { cwd: REPO_ROOT, env: { ...process.env, ...stack.ctxEnvFor('worker-compact') } },
      );
      assert.equal(logAll.exitCode, 0, `ctx log --all failed: ${logAll.stderr}`);
      const logParsed = JSON.parse(logAll.stdout) as Array<{ id?: string; entry_id?: string }>;
      const logIds = new Set(logParsed.map((e) => e.id ?? e.entry_id));
      assert.ok(logIds.has(createdNote.id), 'ctx log --all must retain pre-compact note');
      assert.ok(logIds.has(t1ToolEntry.id), 'ctx log --all must retain pre-compact tool output');
      assert.ok(logIds.has(t3.compactNoteId), 'ctx log --all must include compact note');

      // Direct ReadOnlyLocalStore read path & Gateway /api/notes/:id for pre-compact note
      const roStore = new ReadOnlyLocalStore({ dbPath: stack.dbPath, tracesDir: stack.tracesDir });
      try {
        const readPreNote = roStore.messages.readBody(createdNote.id);
        assert.ok(readPreNote.text.includes('NOTE_MARKER_T1'));
        const readPreTool = roStore.messages.readBody(t1ToolEntry.id);
        assert.ok(readPreTool.text.includes('TOOL_SECRET_MARKER_T1'));
      } finally {
        roStore.close();
      }

      const gwPreNote = await fetchJson(
        `${stack.gatewayUrl}/api/notes/${encodeURIComponent(createdNote.id)}`,
        { headers: stack.authHeaders },
      );
      assert.equal(gwPreNote.status, 200);
      assert.equal((gwPreNote.body.note as Record<string, unknown>).id, createdNote.id);

      // Gateway /api/notes/:id must also serve persisted compact notes (kind = 'compact')
      const gwCompactNote = await fetchJson(
        `${stack.gatewayUrl}/api/notes/${encodeURIComponent(t3.compactNoteId)}`,
        { headers: stack.authHeaders },
      );
      assert.equal(
        gwCompactNote.status,
        200,
        `GET /api/notes/${t3.compactNoteId} failed: ${JSON.stringify(gwCompactNote.body)}`,
      );
      const gwCompactBody = gwCompactNote.body.note as {
        id: string;
        text: string;
        sources: string[];
      };
      assert.equal(gwCompactBody.id, t3.compactNoteId);
      assert.equal(gwCompactBody.text, compactMeta.content);
      assert.deepEqual(gwCompactBody.sources, compactMeta.sources);
    } finally {
      await llm.close();
      await stack.cleanup();
    }
  });

  it('1B: manual CLI ctx compact enforces source provenance, deactivates pre-compact view, and rotates frozen session head on next turn', async () => {
    const stack = await createDeepStack('leaf-pdeep-clicompact-');
    let callCount = 0;
    const llm = await startLoopbackOpenAiServer(() => {
      callCount += 1;
      return {
        text: callCount === 1 ? 'CLI_PRE_COMPACT_REPLY' : 'CLI_POST_COMPACT_REPLY',
      };
    });

    try {
      await stack.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'root',
          kind: 'root',
          name: 'root',
          model: 'gpt-4o-mini',
          workDir: stack.tmpDir,
          budgetCents: -1,
          status: 'idle',
        },
      });
      await stack.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-cli-compact',
          kind: 'worker',
          name: 'worker-cli-compact',
          parentId: 'root',
          projectId: 'proj-alpha',
          model: 'gpt-4o-mini',
          workDir: stack.tmpDir,
          budgetCents: 20_000,
          status: 'idle',
        },
      });

      const issueId = await stack.createIssue({
        title: 'Manual CLI compact verification',
        project: 'proj-alpha',
        assignee: 'worker-cli-compact',
      });

      const provider = createModelProvider({
        kind: 'openai',
        apiMode: 'chat',
        baseUrl: llm.baseUrl,
        apiKey: 'sk-pdeep-cli-compact',
        retry: false,
      });

      // Turn 1: create pre-compact session and history
      await stack.sayOnIssue(issueId, 'PRE_COMPACT_SECRET_INPUT: legacy state before manual compact');
      const t1 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'worker-cli-compact',
        sessionId: 'sess-cli-v1',
        provider,
        tools: [],
      });
      assert.equal(t1.status, 'completed');
      assert.equal(t1.sessionId, 'sess-cli-v1');

      const preEntry = stack.db.raw
        .prepare(
          `SELECT id FROM messages_meta WHERE actor_id = 'worker-cli-compact' AND role = 'assistant' LIMIT 1`,
        )
        .get() as { id: string };
      assert.ok(preEntry?.id);

      // Verify Kernel rejects compact.commit with empty sources when active entries exist
      await assert.rejects(
        () =>
          stack.kc.request({
            op: 'compact.commit',
            compact: {
              actorId: 'worker-cli-compact',
              notes: [{ content: 'invalid empty sources compact', sources: [] }],
            },
          }),
        /requires non-empty sources/i,
      );

      // Run real packages/cli/bin/ctx compact with valid sources
      const compactCli = await runCtxSubprocess(
        [
          'compact',
          '-m',
          'HANDOFF_SUMMARY_CLI: distilled state from pre-compact turn.',
          '--sources',
          preEntry.id,
          '--actor',
          'worker-cli-compact',
          '--json',
        ],
        stack.ctxEnvFor('worker-cli-compact'),
      );
      assert.equal(compactCli.status, 0, `ctx compact failed: ${compactCli.stderr}`);
      const compactRes = JSON.parse(compactCli.stdout) as {
        deactivated: number;
        compactNoteId: string;
      };
      assert.ok(compactRes.deactivated >= 2);
      assert.ok(compactRes.compactNoteId);

      // Turn 2 with a new sessionId: pre-compact frozen head is invalidated by compact anchor,
      // so RunnerLoop starts cleanly from the CLI compact note under sess-cli-v2
      await stack.sayOnIssue(issueId, 'POST_CLI_COMPACT_TASK: proceed from handoff.');
      const t2 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'worker-cli-compact',
        sessionId: 'sess-cli-v2',
        initialBatchSeq: t1.committedSeq,
        provider,
        tools: [],
      });
      assert.equal(t2.status, 'completed');
      assert.equal(t2.sessionId, 'sess-cli-v2');

      const t2Msgs = extractNonSystemMessages(llm.captured[1]!);
      assert.ok(
        t2Msgs[0]!.text.includes(`<recovery-notice reason="compact_handoff" boundary="${compactRes.compactNoteId}"`) &&
          t2Msgs[0]!.text.includes('<compact-handoff>'),
      );
      assert.ok(t2Msgs[0]!.text.includes('HANDOFF_SUMMARY_CLI'));
      const t2Combined = t2Msgs.map((m) => m.text).join('\n');
      assert.ok(!t2Combined.includes('PRE_COMPACT_SECRET_INPUT'));
      assert.ok(!t2Combined.includes('CLI_PRE_COMPACT_REPLY'));

      // Verify pre-compact entry is still readable via packages/cli/bin/ctx show
      const catPre = await runCtxSubprocess(
        ['show', preEntry.id, '--json'],
        stack.ctxEnvFor('worker-cli-compact'),
      );
      assert.equal(catPre.status, 0);
      assert.ok((JSON.parse(catPre.stdout) as { content: string }).content.includes('CLI_PRE_COMPACT_REPLY'));
    } finally {
      await llm.close();
      await stack.cleanup();
    }
  });

  it('settings pin changes reach the next API turn without compacting or dropping chat history', async (t) => {
    const stack = await createDeepStack('leaf-pdeep-pins-');
    t.after(() => stack.cleanup());
    const llm = await startLoopbackOpenAiServer((_, i) => ({ text: `reply-${i + 1}` }));
    t.after(() => llm.close());
    const { dbPath, tracesDir, socketPath, gatewayUrl, authHeaders } = stack;
    await stack.kc.request({
      op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'root', model: 'gpt-4o-mini', workDir: stack.tmpDir, budgetCents: -1 },
    });
    const provider = createModelProvider({
      kind: 'openai', apiMode: 'chat', baseUrl: llm.baseUrl, apiKey: 'local-test', retry: false,
    });
    const write = async (method: string, route: string, text?: string) => {
      const { status, body } = await fetchJson(gatewayUrl + route, {
        method, headers: authHeaders, body: text === undefined ? undefined : JSON.stringify({ text }),
      });
      assert.equal(status, 200, JSON.stringify(body));
      return body;
    };
    const extractMessageText = (msgs: Array<{ content?: unknown }>): string =>
      msgs
        .map((m) =>
          typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
              ? m.content
                  .map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
                  .join('\n')
              : '',
        )
        .join('\n');
    let seenMessageCount = 0;
    const turn = async (week: number) => {
      await write('POST', '/api/say', `请准备第${week}周的周报`);
      const result = await runTurnLoop({
        dbPath, tracesDir, socketPath, actorId: 'root', sessionId: `week-${week}`, runtimeMode: 'api', provider,
      });
      assert.equal(result.status, 'completed', result.reason);
      assert.equal(llm.captured.length, week);
      const req = llm.captured[week - 1]!;
      assert.equal(req.url, '/v1/chat/completions');
      const allMessages = Array.isArray(req.body.messages) ? (req.body.messages as Array<{ content?: unknown }>) : [];
      const newMessages = extractMessageText(allMessages.slice(seenMessageCount));
      seenMessageCount = allMessages.length;
      return { result, system: extractSystemPrompt(req), messages: extractMessageText(allMessages), newMessages };
    };

    const english = await write('POST', '/api/notes', '所有周报都用英文。');
    const first = await turn(1);
    assert.match(first.system, /所有周报都用英文。/);

    await write('DELETE', `/api/notes/${english.id}`);
    const empty = await turn(2);
    assert.equal(empty.system, first.system);
    assert.equal(empty.result.frozenPrefixHash, first.result.frozenPrefixHash);
    assert.equal(empty.result.sessionId, first.result.sessionId);
    assert.match(empty.newMessages, new RegExp(`<memory-delta>[\\s\\S]*<unpinned id="${english.id}" />`));
    assert.match(empty.messages, /请准备第1周的周报/);

    const chinese = await write('POST', '/api/notes', '所有周报都用中文。');
    const replaced = await turn(3);
    assert.equal(replaced.system, first.system);
    assert.equal(replaced.result.frozenPrefixHash, first.result.frozenPrefixHash);
    assert.equal(replaced.result.sessionId, first.result.sessionId);
    assert.match(replaced.newMessages, new RegExp(`<added id="${chinese.id}">[\\s\\S]*所有周报都用中文。`));
    assert.doesNotMatch(replaced.newMessages, /所有周报都用英文。/);
    assert.match(replaced.messages, /请准备第1周的周报/);

    await write('PUT', `/api/notes/${chinese.id}`, '所有周报都用日文。');
    const edited = await turn(4);
    assert.equal(edited.system, first.system);
    assert.equal(edited.result.sessionId, first.result.sessionId);
    assert.match(edited.newMessages, new RegExp(`<updated id="${chinese.id}">[\\s\\S]*所有周报都用日文。`));
    assert.doesNotMatch(edited.newMessages, /所有周报都用中文。/);

    await stack.kc.request({
      op: 'note.create', note: { actorId: 'root', systemPin: true, scope: 'worker', content: 'Worker-only pin' },
    });
    const unchanged = await turn(5);
    assert.equal(unchanged.system, edited.system);
    assert.equal(unchanged.result.frozenPrefixHash, edited.result.frozenPrefixHash);
    assert.equal(unchanged.result.sessionId, edited.result.sessionId);
    assert.doesNotMatch(unchanged.newMessages, /<memory-delta>|Worker-only pin/);

    // Simulate resuming a head persisted before per-note pin fingerprints were introduced.
    const legacy = stack.db.raw.prepare(`UPDATE messages_meta SET meta = json_remove(meta, '$.frozenHead.pinnedNotes', '$.frozenHead.pinnedNotesHash')
      WHERE id = 'msg:week-1:a1' AND (json_type(meta, '$.frozenHead.pinnedNotes') = 'array' OR json_type(meta, '$.frozenHead.pinnedNotesHash') = 'text')`).run();
    assert.equal(legacy.changes, 1);
    await write('DELETE', `/api/notes/${chinese.id}`);
    const upgraded = await turn(6);
    assert.equal(upgraded.system, first.system);
    assert.equal(upgraded.result.sessionId, first.result.sessionId);
    assert.match(upgraded.newMessages, new RegExp(`<unpinned id="${chinese.id}" />`));
    assert.doesNotMatch(upgraded.newMessages, /所有周报都用日文。|Worker-only pin/);

    // Stream deltas for the newest 50 rules, including the sourcing restriction,
    // then verify unpinning an already-omitted oldest note leaves the visible baseline intact
    // and compacting folds the final pin set cleanly into the new frozen head.
    const oldest = await write('POST', '/api/notes', 'Oldest rule');
    for (let i = 1; i < 50; i++) await write('POST', '/api/notes', `Rule ${i}`);
    const latest = await write('POST', '/api/notes', '周报规范\n来源：仅限公司公告。\n来源：[[input42]]');
    const limited = await turn(7);
    assert.ok(limited.newMessages.includes(`<added id="${latest.id}">\n- [${latest.id}] [workspace] 周报规范: 来源：仅限公司公告。\n</added>`));
    assert.doesNotMatch(limited.newMessages, /Oldest rule|来源：\[\[input42\]\]/);
    await write('DELETE', `/api/notes/${oldest.id}`);
    const complete = await turn(8);
    assert.equal(complete.result.frozenPrefixHash, limited.result.frozenPrefixHash);
    assert.doesNotMatch(complete.newMessages, /<memory-delta>/);

    const activeIds = (stack.db.raw
      .prepare(`SELECT entry_id FROM view_entries WHERE actor_id = 'root' AND active = 1 ORDER BY position ASC`)
      .all() as Array<{ entry_id: string }>).map((r) => r.entry_id);
    await stack.kc.request({
      op: 'compact.commit',
      compact: {
        actorId: 'root',
        notes: [{ content: 'Compacted after pin updates', sources: activeIds }],
      },
    });
    seenMessageCount = 0;
    const folded = await turn(9);
    assert.match(folded.system, /来源：仅限公司公告。/);
    assert.doesNotMatch(folded.system, /pinned notes? omitted|Oldest rule|所有周报都用英文。|Worker-only pin/);
    assert.notEqual(folded.result.frozenPrefixHash, limited.result.frozenPrefixHash);
  });

  it('2: pinned-note memory loop E2E covers scoped/global pin, out-of-scope isolation, prompt reflection, CLI/Kernel unpin, and post-compact prompt refresh', async () => {
    const stack = await createDeepStack('leaf-pdeep-memory-');
    const llm = await startLoopbackOpenAiServer((_req, idx) => ({
      text: `memory-turn-reply-${idx + 1}`,
    }));

    try {
      // All workers report to root. projectId only groups them for memory visibility.
      const actors = [
        { id: 'root', kind: 'root', name: 'root', parentId: null, projectId: null, status: 'idle' },
        { id: 'proj-a', kind: 'worker', name: 'alpha', parentId: 'root', projectId: 'proj-a', status: 'running' },
        { id: 'worker-a1', kind: 'worker', name: 'worker-a1', parentId: 'root', projectId: 'proj-a', status: 'idle' },
        { id: 'worker-a2', kind: 'worker', name: 'worker-a2', parentId: 'root', projectId: 'proj-a', status: 'idle' },
        { id: 'worker-closed', kind: 'worker', name: 'worker-closed', parentId: 'root', projectId: 'proj-a', status: 'closed' },
        { id: 'proj-b', kind: 'worker', name: 'beta', parentId: 'root', projectId: 'proj-b', status: 'running' },
        { id: 'worker-b1', kind: 'worker', name: 'worker-b1', parentId: 'root', projectId: 'proj-b', status: 'idle' },
      ] as const;

      for (const a of actors) {
        await stack.kc.request({
          op: 'actor.upsert',
          actor: {
            id: a.id,
            kind: a.kind,
            name: a.name,
            parentId: a.parentId,
            projectId: a.projectId,
            model: 'gpt-4o-mini',
            workDir: stack.tmpDir,
            budgetCents: a.kind === 'root' ? -1 : 20_000,
            status: a.status,
          },
        });
      }

      const provider = createModelProvider({
        kind: 'openai',
        apiMode: 'chat',
        baseUrl: llm.baseUrl,
        apiKey: 'sk-pdeep-memory-key',
        retry: false,
      });

      // still omits the block when no memories match.
      const emptyIssue = await stack.createIssue({
        title: 'Empty worker memory',
        project: 'proj-b',
        assignee: 'worker-b1',
      });
      await stack.sayOnIssue(emptyIssue, 'Check the initial session.');
      const emptyTurn = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'worker-b1',
        sessionId: 'sess-b1-empty',
        provider,
        tools: [],
      });
      assert.equal(emptyTurn.status, 'completed', emptyTurn.reason);
      const emptyPrompt = extractSystemPrompt(llm.captured[0]!);
      assert.ok(emptyPrompt.length > 0);
      assert.doesNotMatch(emptyPrompt, /^<memory>$/m);
      assert.ok(!emptyPrompt.includes('ALPHA_CANARY_POLICY'));
      assert.ok(!emptyPrompt.includes('GLOBAL_ORG_RULE'));

      // -----------------------------------------------------------------------
      // 2A. Retired ctx memory / memory.set / memory.delete fail fast; canonical pinned notes
      // -----------------------------------------------------------------------
      // Verify removed `ctx memory` fails fast as unknown command
      const removedCliMem = await runCtxSubprocess(
        ['memory', 'set', '--scope', 'project:proj-a', '--topic', 'x', '--content', 'y'],
        stack.ctxEnvFor('worker-a1'),
      );
      assert.equal(removedCliMem.status, 2);
      assert.match(removedCliMem.stderr, /Unknown ctx command: memory/);

      // Verify retired Kernel memory.set / memory.delete RPCs are removed
      await assert.rejects(
        () =>
          stack.kc.request({
            op: 'memory.set',
            actorId: 'root',
            memory: { id: 'mem-retired', scope: 'global', topic: 'retired', content: 'retired' },
          } as never),
        /Unknown op: memory\.set/,
      );
      await assert.rejects(
        () =>
          stack.kc.request({
            op: 'memory.delete',
            actorId: 'root',
            memoryId: 'mem-retired',
          } as never),
        /Unknown op: memory\.delete/,
      );

      // Canonical CLI pinned note scoped to project:proj-a (as root)
      const cliPinAlpha = await runCtxSubprocess(
        [
          'note',
          '--pin',
          '--scope',
          'project:proj-a',
          '--topic',
          'deploy-policy-note',
          '--id',
          'note-alpha-pin',
          '-m',
          'ALPHA_NOTE_PIN_POLICY: Always verify canary via pinned note.',
          '--json',
        ],
        stack.ctxEnvFor('root'),
      );
      assert.equal(cliPinAlpha.status, 0, `ctx note --pin failed: ${cliPinAlpha.stderr}`);
      const cliPinAlphaRes = JSON.parse(cliPinAlpha.stdout) as { id: string; scope: string; systemPin?: boolean };
      assert.equal(cliPinAlphaRes.id, 'note-alpha-pin');
      assert.equal(cliPinAlphaRes.scope, 'project:proj-a');
      assert.equal(cliPinAlphaRes.systemPin, true);

      // Canonical Kernel note.create(systemPin: true) scoped to project:proj-a
      const rpcPinAlpha = await stack.kc.request<{ id: string; scope?: string; systemPin?: boolean; seq: number }>({
        op: 'note.create',
        callerActorId: 'root',
        note: {
          id: 'note-alpha-policy',
          actorId: 'root',
          scope: 'project:proj-a',
          topic: 'deploy-policy',
          content: 'ALPHA_CANARY_POLICY: Always run canary before prod deploy.',
          systemPin: true,
        },
      });
      assert.equal(rpcPinAlpha.id, 'note-alpha-policy');
      assert.equal(rpcPinAlpha.scope, 'project:proj-a');
      assert.equal(rpcPinAlpha.systemPin, true);

      // -----------------------------------------------------------------------
      // 2B. Global pinned notes via real KernelClient as root + CLI pinned list
      // -----------------------------------------------------------------------
      const globalPin = await stack.kc.request<{
        id: string;
        scope?: string;
        systemPin?: boolean;
        seq: number;
      }>({
        op: 'note.create',
        callerActorId: 'root',
        note: {
          id: 'note-global-rule',
          actorId: 'root',
          scope: 'global',
          topic: 'org-rule',
          content: 'GLOBAL_ORG_RULE: Zero mock tolerance in deep-water contracts.',
          systemPin: true,
        },
      });
      assert.equal(globalPin.id, 'note-global-rule');
      assert.equal(globalPin.systemPin, true);

      // Keep an unrelated global rule through unpinning and prompt refresh.
      const keep = await stack.kc.request<{ id: string }>({
        op: 'note.create',
        callerActorId: 'root',
        note: {
          id: 'note-keep',
          actorId: 'root',
          scope: 'global',
          topic: 'ops',
          content: 'RETAINED_RULE: verify cache invalidation.',
          systemPin: true,
        },
      });
      assert.equal(keep.id, 'note-keep');

      const listPinnedIds = async () => {
        const result = await runCtxSubprocess(
          ['note', 'list', '--pinned', '--actor', 'proj-a', '--json'],
          stack.ctxEnvFor('proj-a'),
        );
        assert.equal(result.status, 0, result.stderr);
        return new Set((JSON.parse(result.stdout) as Array<{ id: string }>).map((note) => note.id));
      };
      const before = await listPinnedIds();
      assert.ok(before.has('note-alpha-policy'));
      assert.ok(before.has('note-global-rule'));
      assert.ok(before.has('note-keep'));
      assert.ok(before.has('note-alpha-pin'));

      // -----------------------------------------------------------------------
      // 2C. workers see matching scoped and global memories.
      const issueA = await stack.createIssue({
        title: 'Project A memory prompt verification',
        project: 'proj-a',
        assignee: 'proj-a',
      });
      const issueB = await stack.createIssue({
        title: 'Project B memory isolation verification',
        project: 'proj-b',
        assignee: 'proj-b',
      });
      const issueWorker = await stack.createIssue({
        title: 'Worker memory visibility verification',
        project: 'proj-a',
        assignee: 'worker-a2',
      });

      await stack.sayOnIssue(issueA, 'Check active policies for Project A.');
      const turnA1 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'proj-a',
        sessionId: 'sess-proja-v1',
        provider,
        tools: [],
      });
      assert.equal(turnA1.status, 'completed', `proj-a turn 1 failed: ${turnA1.reason}`);

      const sysPromptA1 = extractSystemPrompt(llm.captured[1]!);
      assert.ok(
        sysPromptA1.includes('ALPHA_CANARY_POLICY'),
        'proj-a system prompt must reflect project:proj-a memory',
      );
      assert.ok(
        sysPromptA1.includes('ALPHA_NOTE_PIN_POLICY'),
        'proj-a system prompt must reflect project:proj-a ctx note --pin',
      );
      assert.ok(
        sysPromptA1.includes('GLOBAL_ORG_RULE'),
        'proj-a system prompt must reflect global memory',
      );

      await stack.sayOnIssue(issueB, 'Check active policies for Project B.');
      const turnB1 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'proj-b',
        sessionId: 'sess-projb-v1',
        provider,
        tools: [],
      });
      assert.equal(turnB1.status, 'completed', `proj-b turn 1 failed: ${turnB1.reason}`);

      const sysPromptB1 = extractSystemPrompt(llm.captured[2]!);
      assert.ok(
        sysPromptB1.includes('GLOBAL_ORG_RULE'),
        'proj-b system prompt must reflect global memory',
      );
      assert.ok(
        !sysPromptB1.includes('ALPHA_CANARY_POLICY'),
        'proj-b system prompt must NOT leak project:proj-a memory',
      );
      assert.ok(
        !sysPromptB1.includes('ALPHA_NOTE_PIN_POLICY'),
        'proj-b system prompt must NOT leak project:proj-a pinned note',
      );

      // A second worker in scope sees the same policies.
      await stack.sayOnIssue(issueWorker, 'Worker turn check.');
      const turnW1 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'worker-a2',
        sessionId: 'sess-a2-v1',
        provider,
        tools: [],
      });
      assert.equal(turnW1.status, 'completed', `worker-a2 turn 1 failed: ${turnW1.reason}`);
      const sysPromptW1 = extractSystemPrompt(llm.captured[3]!);
      assert.match(sysPromptW1, /^<memory>$/m, 'worker system prompt must include <memory> block');
      assert.ok(sysPromptW1.includes('ALPHA_CANARY_POLICY'));
      assert.ok(sysPromptW1.includes('GLOBAL_ORG_RULE'));
      assert.ok(sysPromptW1.includes('ALPHA_NOTE_PIN_POLICY'));

      // -----------------------------------------------------------------------
      // 2D. Unpin via Kernel note.unpin + canonical CLI `packages/cli/bin/ctx note unpin`
      const unpinAlpha = await stack.kc.request<{ unpinned: boolean; id: string; source: string }>({
        op: 'note.unpin',
        callerActorId: 'root',
        actorId: 'root',
        noteId: 'note-alpha-policy',
      });
      assert.equal(unpinAlpha.id, 'note-alpha-policy');
      assert.equal(unpinAlpha.unpinned, true);
      assert.equal(unpinAlpha.source, 'note');

      // Unpin note-alpha-pin via canonical CLI `packages/cli/bin/ctx note unpin` as root
      const cliUnpinAlpha = await runCtxSubprocess(
        ['note', 'unpin', 'note-alpha-pin', '--actor', 'root', '--reason', 'superseded', '--json'],
        stack.ctxEnvFor('root'),
      );
      assert.equal(cliUnpinAlpha.status, 0, `ctx note unpin failed: ${cliUnpinAlpha.stderr}`);
      assert.ok(!(await listPinnedIds()).has('note-alpha-pin'), 'Unpinned note must disappear from ctx note list --pinned');

      // Unpin note-global-rule via Kernel RPC as root
      const unpinGlobal = await stack.kc.request<{ unpinned: boolean; id: string; source: string }>({
        op: 'note.unpin',
        callerActorId: 'root',
        actorId: 'root',
        noteId: 'note-global-rule',
      });
      assert.equal(unpinGlobal.unpinned, true);
      assert.equal(unpinGlobal.id, 'note-global-rule');
      assert.equal(unpinGlobal.source, 'note');

      const after = await listPinnedIds();
      assert.ok(!after.has('note-alpha-policy'));
      assert.ok(!after.has('note-global-rule'));
      assert.ok(!after.has('note-alpha-pin'));
      assert.ok(after.has('note-keep'), 'Unrelated pinned note must remain intact');

      // Compact proj-a so its next turn builds a fresh session head from live DB memory,
      // and verify deleted memories disappear from the live LLM system prompt!
      const projAMsg = stack.db.raw
        .prepare(`SELECT id FROM messages_meta WHERE actor_id = 'proj-a' AND role = 'assistant' LIMIT 1`)
        .get() as { id: string };
      await stack.kc.request({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-a',
          notes: [{ content: 'Post-deletion session handoff for proj-a.', sources: [projAMsg.id] }],
        },
      });

      await stack.sayOnIssue(issueA, 'Re-check active policies after memory deletions.');
      const turnA2 = await runTurnLoop({
        dbPath: stack.dbPath,
        tracesDir: stack.tracesDir,
        socketPath: stack.socketPath,
        actorId: 'proj-a',
        sessionId: 'sess-proja-v2',
        initialBatchSeq: turnA1.committedSeq,
        provider,
        tools: [],
      });
      assert.equal(turnA2.status, 'completed', `proj-a post-delete turn failed: ${turnA2.reason}`);

      const sysPromptA2 = extractSystemPrompt(llm.captured[4]!);
      assert.ok(
        !sysPromptA2.includes('ALPHA_CANARY_POLICY'),
        'Deleted project memory must disappear from next session prompt',
      );
      assert.ok(
        !sysPromptA2.includes('ALPHA_NOTE_PIN_POLICY'),
        'Unpinned project note must disappear from next session prompt',
      );
      assert.ok(
        !sysPromptA2.includes('GLOBAL_ORG_RULE'),
        'Deleted global memory must disappear from next session prompt',
      );
      assert.ok(
        sysPromptA2.includes('RETAINED_RULE'),
        'Remaining active global memory must still appear in next session prompt',
      );
    } finally {
      await llm.close();
      await stack.cleanup();
    }
  });
});
