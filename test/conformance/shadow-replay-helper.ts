// Zero-Real-Account Offline First-Turn Payload Validator & Local Mock Anthropic Shadow Replay Gate.
//
// Validates:
//   (a) Offline construction & validation of first-turn Anthropic request payloads for ALL
//       non-terminal actors in v4.db with undrained inbox or active view entries:
//       - 0 unparsed F3 raw assistant JSON ({"role":"assistant","content":[...]} without toolCalls)
//       - 0 dangling tool_use blocks (tool_use without matching tool_result)
//       - 0 orphan tool_result blocks (tool_result without matching preceding tool_use)
//   (b) Live multi-runner shadow replay against an isolated copy of v4.db + real leaf-kernel +
//       2 concurrent runner-daemon processes pointing ONLY to 127.0.0.1 Mock Anthropic Gateway (0 external calls):
//       - 0 held actors scheduled, 100% of held actors keep status='held'
//       - 100% of HTTP requests received by Mock Gateway are valid Anthropic payloads
//       - HTTP 400 injection -> exact 1 attempt (0 retries), immediate actor hold across 2 runners
//       - 4-domain fault isolation: session_client (400), local_infra, and account_auth (429) NEVER increment global CB
//       - Global provider circuit breaker triggers at threshold (5 provider_outage failures / 60s) and blocks 6th healthy actor

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { KernelClient, KernelServer, openKernelDb } from '../../packages/kernel/src/index.ts';
import {
  ReadOnlyLocalStore,
  createStoreEmbedResolver,
  expandEmbeds,
  type ModelMessage,
  type ToolCallSpec,
} from '../../packages/runner/src/index.ts';
import {
  hydrateViewEntriesToModelMessages,
  sanitizeMessagesForAnthropic,
  type RawViewMessageEntry,
} from '../../packages/runner/src/pi-core/history-sanitizer.ts';
import {
  createLoopbackAnthropicPiAiRuntime,
  LOOPBACK_PI_AI_SHIM_PATH,
} from './loopback-pi-ai-shim.mjs';

export { createLoopbackAnthropicPiAiRuntime };

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RUNNER_DAEMON_SCRIPT = path.join(REPO_ROOT, 'packages', 'cli', 'src', 'runner-daemon.ts');

export interface PayloadViolation {
  actorId: string;
  actorStatus?: string;
  code:
    | 'unparsed_f3_assistant_json'
    | 'dangling_tool_use'
    | 'orphan_tool_result'
    | 'invalid_tool_use_id'
    | 'invalid_role';
  message: string;
  messageIndex: number;
  toolUseId?: string;
}

export interface AnthropicMessagePayload {
  role: string;
  content: string | Array<Record<string, unknown>>;
}

export interface OfflinePayloadValidationReport {
  ok: boolean;
  dbPath: string;
  checkedActors: number;
  activeWithInboxCount: number;
  activeWithViewCount: number;
  heldActorCount: number;
  violationCount: number;
  violations: PayloadViolation[];
}

export interface ShadowReplayReport {
  ok: boolean;
  mode: 'self-test' | 'v4-db';
  timestamp: string;
  durationMs: number;
  offlineValidation: OfflinePayloadValidationReport;
  liveShadow: {
    ok: boolean;
    heldActorsInDb: number;
    heldActorsScheduled: number;
    heldActorsStillHeld: boolean;
    totalMockRequests: number;
    invalidMockRequests: number;
    cb400RequestCount: number;
    cb400FinalStatus: string | null;
    globalCircuitTriggered: boolean;
    healthyActorBlockedReason: string | null;
    resumeRecovered: boolean;
    errors: string[];
  };
}

export function looksLikeUnparsedF3AssistantJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  if (!trimmed.includes('"role"') || !trimmed.includes('"content"')) return false;
  try {
    const parsed = JSON.parse(trimmed) as { role?: unknown; content?: unknown };
    return parsed.role === 'assistant' && Array.isArray(parsed.content);
  } catch {
    return false;
  }
}

export function validateAnthropicMessages(
  actorId: string,
  messages: readonly AnthropicMessagePayload[],
  actorStatus?: string,
): PayloadViolation[] {
  const violations: PayloadViolation[] = [];
  let pendingToolUseIds: Set<string> | null = null;
  let pendingToolUseIndex = -1;
  let matchedToolResultIds = new Set<string>();

  const flushPendingToolUses = () => {
    if (!pendingToolUseIds) return;
    for (const id of pendingToolUseIds) {
      if (!matchedToolResultIds.has(id)) {
        violations.push({
          actorId,
          actorStatus,
          code: 'dangling_tool_use',
          message: `Assistant tool_use id="${id}" at message[${pendingToolUseIndex}] has no matching tool_result in the immediately following user turn`,
          messageIndex: pendingToolUseIndex,
          toolUseId: id,
        });
      }
    }
    pendingToolUseIds = null;
    pendingToolUseIndex = -1;
    matchedToolResultIds = new Set<string>();
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role !== 'user' && msg.role !== 'assistant') {
      violations.push({
        actorId,
        actorStatus,
        code: 'invalid_role',
        message: `Unexpected Anthropic role "${msg.role}" at message[${i}]`,
        messageIndex: i,
      });
      continue;
    }

    if (msg.role === 'assistant') {
      flushPendingToolUses();

      if (typeof msg.content === 'string') {
        if (looksLikeUnparsedF3AssistantJson(msg.content)) {
          violations.push({
            actorId,
            actorStatus,
            code: 'unparsed_f3_assistant_json',
            message: `Assistant message[${i}] contains unparsed F3 raw JSON without structured toolCalls`,
            messageIndex: i,
          });
        }
        continue;
      }

      if (Array.isArray(msg.content)) {
        const toolUseIds = new Set<string>();
        for (const block of msg.content) {
          if (block.type === 'text' && typeof block.text === 'string') {
            if (looksLikeUnparsedF3AssistantJson(block.text)) {
              violations.push({
                actorId,
                actorStatus,
                code: 'unparsed_f3_assistant_json',
                message: `Assistant text block at message[${i}] contains unparsed F3 raw JSON`,
                messageIndex: i,
              });
            }
          } else if (block.type === 'tool_use') {
            const id = typeof block.id === 'string' ? block.id.trim() : '';
            if (!id) {
              violations.push({
                actorId,
                actorStatus,
                code: 'invalid_tool_use_id',
                message: `Assistant tool_use block at message[${i}] has empty id`,
                messageIndex: i,
              });
            } else {
              toolUseIds.add(id);
            }
          }
        }
        if (toolUseIds.size > 0) {
          pendingToolUseIds = toolUseIds;
          pendingToolUseIndex = i;
          matchedToolResultIds = new Set<string>();
        }
      }
      continue;
    }

    // msg.role === 'user'
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const toolResults = blocks.filter((b) => b && b.type === 'tool_result');

    if (toolResults.length > 0) {
      for (const tr of toolResults) {
        const useId = typeof tr.tool_use_id === 'string' ? tr.tool_use_id.trim() : '';
        if (!useId) {
          violations.push({
            actorId,
            actorStatus,
            code: 'orphan_tool_result',
            message: `User tool_result at message[${i}] has empty tool_use_id`,
            messageIndex: i,
          });
          continue;
        }
        if (!pendingToolUseIds || !pendingToolUseIds.has(useId)) {
          violations.push({
            actorId,
            actorStatus,
            code: 'orphan_tool_result',
            message: `User tool_result tool_use_id="${useId}" at message[${i}] does not match any tool_use in the immediately preceding assistant message`,
            messageIndex: i,
            toolUseId: useId,
          });
        } else {
          matchedToolResultIds.add(useId);
        }
      }
    } else {
      // Non-tool_result user turn ends the tool_result pairing window for the prior assistant message
      flushPendingToolUses();
    }
  }

  // End of conversation: any remaining unmatched tool_use is dangling
  flushPendingToolUses();

  return violations;
}

export function buildActorFirstTurnAnthropicMessages(
  store: ReadOnlyLocalStore,
  actorId: string,
): { messages: AnthropicMessagePayload[]; rawUnparsedAssistantViolations: PayloadViolation[] } {
  const embedResolver = createStoreEmbedResolver(store);
  const rawViewEntries: RawViewMessageEntry[] = [];
  const inboxMessages: ModelMessage[] = [];
  const rawUnparsedAssistantViolations: PayloadViolation[] = [];

  store.withReadBatch(() => {
    const activeView = store.view.entries(actorId, true);
    for (const ve of activeView) {
      const msg = store.messages.get(ve.entryId);
      let text = '';
      const traceRef = ve.traceId ?? msg?.traceId ?? null;
      if (traceRef) {
        const body = store.traces.readBody(traceRef);
        if (!body.corrupt && !body.expired && body.text.length > 0) {
          text = body.text;
        }
      }
      if (!text && typeof msg?.meta?.content === 'string') {
        text = msg.meta.content;
      }
      if (!text && msg?.summary) {
        text = msg.summary;
      }

      if (ve.entryKind === 'assistant' || msg?.role === 'assistant') {
        const tc = Array.isArray(msg?.meta?.toolCalls)
          ? (msg.meta.toolCalls as ToolCallSpec[])
          : undefined;
        if ((!tc || tc.length === 0) && looksLikeUnparsedF3AssistantJson(text)) {
          rawUnparsedAssistantViolations.push({
            actorId,
            code: 'unparsed_f3_assistant_json',
            message: `Active view entry ${ve.entryId} contains unparsed F3 assistant JSON without meta.toolCalls`,
            messageIndex: rawViewEntries.length,
          });
        }
      }

      rawViewEntries.push({
        entryId: ve.entryId,
        entryKind: ve.entryKind,
        role: msg?.role ?? null,
        text,
        meta: msg?.meta ?? null,
      });
    }

    const peekedInbox = store.inbox.peek(actorId, 64);
    for (const item of peekedInbox) {
      const rawText =
        typeof item.payload.text === 'string'
          ? item.payload.text
          : JSON.stringify(item.payload);
      const expanded = expandEmbeds(rawText, embedResolver);
      inboxMessages.push({
        role: 'user',
        content: expanded.text,
      });
    }
  });

  const hydrated = hydrateViewEntriesToModelMessages(rawViewEntries);
  const anthropicMessages = sanitizeMessagesForAnthropic([
    ...hydrated,
    ...inboxMessages,
  ]) as unknown as AnthropicMessagePayload[];

  return { messages: anthropicMessages, rawUnparsedAssistantViolations };
}

export function validateOfflineFirstTurnPayloads(
  dbPath: string,
  tracesDir?: string,
): OfflinePayloadValidationReport {
  const resolvedTracesDir = tracesDir ?? path.join(path.dirname(dbPath), 'traces');
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir: resolvedTracesDir });
  try {
    const heldRow = store.db
      .prepare(`SELECT COUNT(*) AS cnt FROM actors WHERE status = 'held'`)
      .get() as { cnt: number };

    const candidateActors = store.db
      .prepare(
        `SELECT a.id, a.status,
                EXISTS(SELECT 1 FROM inbox i WHERE i.target_actor_id = a.id AND i.drained_at IS NULL) AS has_inbox,
                EXISTS(SELECT 1 FROM view_entries v WHERE v.actor_id = a.id AND v.active = 1) AS has_view
         FROM actors a
         WHERE a.status NOT IN ('exited', 'killed', 'closed')
           AND (
             EXISTS(SELECT 1 FROM inbox i WHERE i.target_actor_id = a.id AND i.drained_at IS NULL)
             OR EXISTS(SELECT 1 FROM view_entries v WHERE v.actor_id = a.id AND v.active = 1)
           )
         ORDER BY a.id ASC`,
      )
      .all() as Array<{ id: string; status: string; has_inbox: number; has_view: number }>;

    let activeWithInboxCount = 0;
    let activeWithViewCount = 0;
    const violations: PayloadViolation[] = [];

    for (const actor of candidateActors) {
      if (actor.has_inbox) activeWithInboxCount += 1;
      if (actor.has_view) activeWithViewCount += 1;

      const { messages, rawUnparsedAssistantViolations } = buildActorFirstTurnAnthropicMessages(
        store,
        actor.id,
      );
      const payloadViolations = validateAnthropicMessages(actor.id, messages, actor.status);
      const seenKeys = new Set<string>();
      for (const v of [...rawUnparsedAssistantViolations, ...payloadViolations]) {
        const key = `${v.actorId}:${v.code}:${v.messageIndex}:${v.toolUseId ?? ''}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          violations.push({ ...v, actorStatus: actor.status });
        }
      }
    }

    return {
      ok: violations.length === 0,
      dbPath,
      checkedActors: candidateActors.length,
      activeWithInboxCount,
      activeWithViewCount,
      heldActorCount: Number(heldRow.cnt),
      violationCount: violations.length,
      violations,
    };
  } finally {
    store.close();
  }
}

async function waitFor(fn: () => boolean, timeoutMs: number, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function buildSelfTestV4Db(dbPath: string): void {
  const db = openKernelDb(dbPath);
  try {
    const now = Date.now();
    // 1. Held actors with undrained past-due inbox (must NEVER be scheduled)
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
         VALUES (?, 'worker', ?, 'held', 'agy-cli/gemini-4-neon', 10000, 0, ?)`,
      )
      .run('agent202', 'exam-banks', now);
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
         VALUES (?, 'worker', ?, 'held', 'agy-cli/gemini-4-neon', 10000, 0, ?)`,
      )
      .run('agent204', 'compliance', now);
    db.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, 'user', 'user_message', '{"text":"do not wake held actor"}', 'now', ?, NULL, ?)`,
      )
      .run('agent202', now - 5000, now - 5000);
    db.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, 'user', 'user_message', '{"text":"do not wake held actor 2"}', 'now', ?, NULL, ?)`,
      )
      .run('agent204', now - 5000, now - 5000);

    // 2. Active actor with valid paired tool_use / tool_result history + pending inbox
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
         VALUES ('shadow-healthy-1', 'worker', 'shadow-healthy-1', 'idle', 'agy-cli/gemini-4-neon', 10000, 0, ?)`,
      )
      .run(now);
    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, meta, created_at)
         VALUES ('m-u1', 'shadow-healthy-1', 'user', 'message', 'check status', '{}', ?)`,
      )
      .run(now - 3000);
    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, meta, created_at)
         VALUES ('m-a1', 'shadow-healthy-1', 'assistant', 'assistant', 'running check', ?, ?)`,
      )
      .run(
        JSON.stringify({
          toolCalls: [{ callId: 'call_ok_1', tool: 'bash', args: { command: 'echo ok' } }],
        }),
        now - 2000,
      );
    db.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, meta, created_at)
         VALUES ('m-t1', 'shadow-healthy-1', 'tool', 'tool', 'ok', ?, ?)`,
      )
      .run(JSON.stringify({ callId: 'call_ok_1', tool: 'bash' }), now - 1500);

    db.raw
      .prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES ('shadow-healthy-1', 'm-u1', 'user', 1, 1, 5, ?, ?),
                ('shadow-healthy-1', 'm-a1', 'assistant', 2, 1, 10, ?, ?),
                ('shadow-healthy-1', 'm-t1', 'tool', 3, 1, 5, ?, ?)`,
      )
      .run(now - 3000, now - 3000, now - 2000, now - 2000, now - 1500, now - 1500);
    db.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES ('shadow-healthy-1', 'user', 'user_message', '{"text":"ping"}', 'now', ?, NULL, ?)`,
      )
      .run(now - 1000, now - 1000);
  } finally {
    db.close();
  }
}

export function hasRealPiAiRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const envPath = env.LEAF_PI_AI_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return true;
  try {
    import.meta.resolve('@earendil-works/pi-ai');
    return true;
  } catch {
    return false;
  }
}

function extractActorIdFromText(text: string): string {
  if (!text) return 'unknown';
  // Match current buildSystemPrompt header: "You are <name> (<actorId>), a <role> actor..."
  const headerMatch = text.match(/You are [^\n()]*\(([^()\s]+)\)/);
  if (headerMatch) return headerMatch[1]!;
  // Fallback for legacy trailing "(<actorId>)." system prompt format
  const legacyMatch = text.match(/\(([^()]+)\)\.\s*$/);
  return legacyMatch ? legacyMatch[1]! : 'unknown';
}

function flattenContentBlocks(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  return raw
    .map((b) =>
      b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string'
        ? (b as { text: string }).text
        : '',
    )
    .join('\n');
}

function extractActorIdFromRequest(body: Record<string, unknown>): string {
  const fromSystem = extractActorIdFromText(flattenContentBlocks(body.system));
  if (fromSystem !== 'unknown') return fromSystem;
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!msg || typeof msg !== 'object') continue;
      const fromMsg = extractActorIdFromText(flattenContentBlocks((msg as { content?: unknown }).content));
      if (fromMsg !== 'unknown') return fromMsg;
    }
  }
  return 'unknown';
}

export async function runZeroRealAccountShadowReplay(opts: {
  v4Db?: string;
  tracesDir?: string;
  selfTest?: boolean;
}): Promise<ShadowReplayReport> {
  const t0 = performance.now();
  const mode: 'self-test' | 'v4-db' = opts.selfTest || !opts.v4Db ? 'self-test' : 'v4-db';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-shadow-replay-'));
  const workDbPath = path.join(tmpDir, 'shadow-v4.db');
  const workTracesDir = path.join(tmpDir, 'traces');
  const worktreeRoot = path.join(tmpDir, 'worktrees');
  const sockPath = path.join(tmpDir, 'kernel.sock');
  fs.mkdirSync(workTracesDir, { recursive: true });
  fs.mkdirSync(worktreeRoot, { recursive: true });

  const errors: string[] = [];
  let server: KernelServer | null = null;
  let db: ReturnType<typeof openKernelDb> | null = null;
  let mockServer: http.Server | null = null;
  let client: KernelClient | null = null;
  const runners: ChildProcess[] = [];

  try {
    if (mode === 'self-test') {
      buildSelfTestV4Db(workDbPath);
    } else {
      fs.copyFileSync(opts.v4Db!, workDbPath);
      if (fs.existsSync(`${opts.v4Db!}-wal`)) {
        fs.copyFileSync(`${opts.v4Db!}-wal`, `${workDbPath}-wal`);
      }
      if (fs.existsSync(`${opts.v4Db!}-shm`)) {
        fs.copyFileSync(`${opts.v4Db!}-shm`, `${workDbPath}-shm`);
      }
    }

    // Phase A: Offline full first-turn payload validation
    const offlineValidation = validateOfflineFirstTurnPayloads(
      workDbPath,
      opts.tracesDir ?? workTracesDir,
    );
    if (!offlineValidation.ok) {
      errors.push(
        `Offline first-turn payload validation failed with ${offlineValidation.violationCount} violation(s)`,
      );
    }

    // Collect all held actor IDs in DB before launching kernel + runners
    const roCheck = new DatabaseSync(workDbPath, { readOnly: true });
    const heldRowsBefore = roCheck
      .prepare(`SELECT id FROM actors WHERE status = 'held'`)
      .all() as Array<{ id: string }>;
    roCheck.close();
    const heldActorIds = new Set<string>(heldRowsBefore.map((r) => r.id));

    // Phase B: Local 127.0.0.1 Mock Anthropic Gateway HTTP server (ZERO external network calls)
    const mockRequestsByActor = new Map<string, number>();
    let totalMockRequests = 0;
    let invalidMockRequests = 0;
    const CB_400_ACTOR = 'shadow-cb-400';

    mockServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        totalMockRequests += 1;
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw || '{}') as Record<string, unknown>;
        } catch {
          invalidMockRequests += 1;
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'invalid json' } }));
          return;
        }

        const actorId = extractActorIdFromRequest(body);
        mockRequestsByActor.set(actorId, (mockRequestsByActor.get(actorId) ?? 0) + 1);

        const msgs = Array.isArray(body.messages)
          ? (body.messages as AnthropicMessagePayload[])
          : [];
        const reqViolations = validateAnthropicMessages(actorId, msgs);
        if (reqViolations.length > 0) {
          invalidMockRequests += 1;
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: `incomplete tool history: ${reqViolations[0]!.message}`,
              },
            }),
          );
          return;
        }

        if (actorId === CB_400_ACTOR) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message:
                  'incomplete tool history: tool_use ids were found without tool_result blocks immediately after',
              },
            }),
          );
          return;
        }

        // Valid Anthropic SSE response
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: { id: `msg_shadow_${totalMockRequests}`, usage: { input_tokens: 10, output_tokens: 0 } },
          })}\n\n`,
        );
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'SHADOW_OK' },
          })}\n\n`,
        );
        res.write(
          `event: content_block_stop\ndata: ${JSON.stringify({
            type: 'content_block_stop',
            index: 0,
          })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { input_tokens: 10, output_tokens: 2 },
          })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockServer!.listen(0, '127.0.0.1', resolve));
    const mockPort = (mockServer.address() as net.AddressInfo).port;
    const mockBaseUrl = `http://127.0.0.1:${mockPort}/v1`;

    // Start real leaf-kernel on the isolated copy
    const kernelLogs: Array<Record<string, unknown>> = [];
    db = openKernelDb(workDbPath);
    server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir: workTracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: {
        write: (chunk: string) => {
          try {
            kernelLogs.push(JSON.parse(chunk.trim()) as Record<string, unknown>);
          } catch {
            // ignore non-JSON
          }
        },
      },
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '5',
        LEAF_PROVIDER_CB_PAUSE_MS: '300000',
      },
    });
    await server.start();

    client = new KernelClient(sockPath);
    await client.connect();

    // Ensure there is at least 1 held sentinel actor with undrained past-due inbox
    const HELD_SENTINEL = 'shadow-held-sentinel';
    await client.request({
      op: 'actor.upsert',
      actor: {
        id: HELD_SENTINEL,
        kind: 'worker',
        name: HELD_SENTINEL,
        status: 'held',
        model: 'agy-cli/gemini-4-neon',
        budgetCents: 1000,
      },
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: HELD_SENTINEL,
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'held sentinel must never run' },
        deliverAt: Date.now() - 2000,
      },
    });
    heldActorIds.add(HELD_SENTINEL);

    // Ensure there is a healthy sentinel actor to prove runners are actively processing
    const HEALTHY_SENTINEL = 'shadow-healthy-sentinel';
    await client.request({
      op: 'actor.upsert',
      actor: {
        id: HEALTHY_SENTINEL,
        kind: 'worker',
        name: HEALTHY_SENTINEL,
        status: 'idle',
        model: 'agy-cli/gemini-4-neon',
        budgetCents: 1000,
      },
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: HEALTHY_SENTINEL,
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'hello shadow mock' },
      },
    });

    // Spawn 2 concurrent real runner-daemon processes pointing ONLY to 127.0.0.1 Mock Gateway
    const envPiAiPath = process.env.LEAF_PI_AI_PATH?.trim();
    const piAiPath = envPiAiPath && fs.existsSync(envPiAiPath)
      ? envPiAiPath
      : hasRealPiAiRuntime()
        ? undefined
        : LOOPBACK_PI_AI_SHIM_PATH;
    const runnerEvents: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 2; i += 1) {
      const child = spawn(process.execPath, [RUNNER_DAEMON_SCRIPT], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
          ...(piAiPath ? { LEAF_PI_AI_PATH: piAiPath } : {}),
          LEAF_STATE_DB: workDbPath,
          LEAF_TRACES_DIR: workTracesDir,
          LEAF_KERNEL_SOCK: sockPath,
          LEAF_RUNNER_ID: `shadow-runner-${i}`,
          LEAF_MODE: 'local',
          LEAF_RUNNER_AUTO_DISPATCH: '1',
          LEAF_RUNNER_POLL_MS: '20',
          LEAF_WORKTREE_ROOT: worktreeRoot,
          LEAF_TEST_FORCE_DRIVER: 'api',
          LEAF_MODEL_PROVIDER: 'custom',
          LEAF_CUSTOM_GATEWAY_API_MODE: 'anthropic',
          LEAF_CUSTOM_GATEWAY_API_KEY: 'zero-real-account-shadow-mock-key',
          LEAF_CUSTOM_GATEWAY_BASE_URL: mockBaseUrl,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      runners.push(child);
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            try {
              runnerEvents.push(JSON.parse(line) as Record<string, unknown>);
            } catch {
              // ignore non-JSON
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    }

    await waitFor(
      () => runnerEvents.filter((e) => e.event === 'runner.ready').length >= 2,
      8000,
    );

    // Wait for healthy sentinel to complete through Mock Gateway
    await waitFor(
      () =>
        runnerEvents.some(
          (e) =>
            e.event === 'runner.turn' &&
            e.actorId === HEALTHY_SENTINEL &&
            e.status === 'completed',
        ),
      20000,
    );

    // Inject HTTP 400 actor across the 2 concurrent runners
    await client.request({
      op: 'actor.upsert',
      actor: {
        id: CB_400_ACTOR,
        kind: 'worker',
        name: CB_400_ACTOR,
        status: 'idle',
        model: 'agy-cli/gemini-4-neon',
        budgetCents: 1000,
      },
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: CB_400_ACTOR,
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'trigger 400 circuit break' },
      },
    });

    await waitFor(() => {
      const row = db!.raw
        .prepare(`SELECT status FROM actors WHERE id = ?`)
        .get(CB_400_ACTOR) as { status: string } | undefined;
      return row?.status === 'held';
    }, 15000);

    // Give both runners 300ms to prove 0 retries occur after circuit break
    await new Promise((r) => setTimeout(r, 300));

    const cb400RequestCount = mockRequestsByActor.get(CB_400_ACTOR) ?? 0;
    const cb400Row = db.raw
      .prepare(`SELECT status FROM actors WHERE id = ?`)
      .get(CB_400_ACTOR) as { status: string } | undefined;
    const cb400FinalStatus = cb400Row?.status ?? null;

    // Verify 0 held actors were ever scheduled & all remain 'held'
    let heldActorsScheduled = 0;
    for (const hid of heldActorIds) {
      if ((mockRequestsByActor.get(hid) ?? 0) > 0) {
        heldActorsScheduled += 1;
      }
    }
    const placeholders = [...heldActorIds].map(() => '?').join(', ');
    const heldRowsAfter = db.raw
      .prepare(`SELECT id, status FROM actors WHERE id IN (${placeholders})`)
      .all(...heldActorIds) as Array<{ id: string; status: string }>;
    const heldActorsStillHeld =
      heldRowsAfter.length === heldActorIds.size &&
      heldRowsAfter.every((r) => r.status === 'held');

    // Phase C: 4-domain fault isolation + Global provider circuit breaker (threshold=5 within 60s)
    // Under 4-domain isolation:
    //   - session_client (CB_400_ACTOR HTTP 400), local_infra, and account_auth (429) MUST NOT increment global CB.
    //   - Only provider_outage (5xx / transport outage) increments the global provider_circuit_open window.
    const nonProviderQuarantines = [
      {
        actorId: 'shadow-local-infra-1',
        reason: 'WORKTREE_REJECTED: simulated read-only worktree',
        faultDomain: 'local_infra' as const,
      },
      {
        actorId: 'shadow-account-auth-1',
        reason: 'anthropic HTTP 429: simulated rate_limit_error',
        faultDomain: 'account_auth' as const,
      },
    ];
    for (const q of nonProviderQuarantines) {
      const qRes = await client.request<{
        providerCircuitOpen: boolean;
        failuresInWindow: number;
      }>({
        op: 'actor.quarantine',
        actorId: q.actorId,
        reason: q.reason,
        fatal: false,
        backoffMs: 5000,
        faultDomain: q.faultDomain,
      });
      if (qRes.failuresInWindow !== 0 || qRes.providerCircuitOpen) {
        errors.push(
          `4-domain isolation violation: ${q.faultDomain} (${q.actorId}) incremented global provider CB (failuresInWindow=${qRes.failuresInWindow}, open=${qRes.providerCircuitOpen})`,
        );
      }
    }

    // Report 5 provider_outage 5xx failures on pool:agy -> threshold=5 opens pool:agy circuit breaker
    // while leaving unrelated providers (e.g. pool:claude) completely unblocked.
    for (let k = 1; k <= 5; k += 1) {
      const qRes = await client.request<{
        providerCircuitOpen: boolean;
        failuresInWindow: number;
      }>({
        op: 'actor.quarantine',
        actorId: `shadow-transient-${k}`,
        provider: 'pool:agy',
        reason: `agy HTTP 500: simulated upstream outage #${k}`,
        fatal: false,
        backoffMs: 5000,
        faultDomain: 'provider_outage',
        countTowardsGlobalCb: true,
      });
      if (k < 5 && qRes.providerCircuitOpen) {
        errors.push(
          `Provider CB opened prematurely after ${k} provider_outage failures (expected threshold=5)`,
        );
      }
    }

    const HEALTHY_6 = 'shadow-healthy-6';
    const HEALTHY_UNRELATED = 'shadow-healthy-claude';
    await client.request({
      op: 'actor.upsert',
      actor: {
        id: HEALTHY_6,
        kind: 'worker',
        name: HEALTHY_6,
        status: 'idle',
        model: 'agy-cli/gemini-4-neon',
        budgetCents: 1000,
      },
    });
    await client.request({
      op: 'actor.upsert',
      actor: {
        id: HEALTHY_UNRELATED,
        kind: 'worker',
        name: HEALTHY_UNRELATED,
        status: 'idle',
        model: 'claude-cli/claude-opus-4-6',
        budgetCents: 1000,
      },
    });
    const acqBlocked = await client.request<{
      ok: boolean;
      reason?: string;
      retryAfterMs?: number;
    }>({
      op: 'turn.acquire',
      actorId: HEALTHY_6,
      turnId: 'shadow-turn-blocked',
    });

    const acqUnrelated = await client.request<{ ok: boolean; leaseEpoch?: number; reason?: string }>({
      op: 'turn.acquire',
      actorId: HEALTHY_UNRELATED,
      turnId: 'shadow-turn-unrelated-ok',
    });
    if (acqUnrelated.ok) {
      await client.request({
        op: 'turn.release',
        actorId: HEALTHY_UNRELATED,
        turnId: 'shadow-turn-unrelated-ok',
        leaseEpoch: acqUnrelated.leaseEpoch,
      });
    } else {
      errors.push(
        `Unrelated provider (pool:claude) was blocked when pool:agy circuit opened: ${JSON.stringify(acqUnrelated)}`,
      );
    }

    const globalCircuitTriggered =
      acqBlocked.ok === false &&
      acqBlocked.reason === 'provider_circuit_open' &&
      typeof acqBlocked.retryAfterMs === 'number' &&
      acqBlocked.retryAfterMs > 0;

    // Verify ctx resume (actor.resume) recovers CB_400_ACTOR AND resets pool:agy circuit when resuming a pool:agy actor
    await client.request({
      op: 'actor.resume',
      actorId: CB_400_ACTOR,
    });
    await client.request({
      op: 'actor.resume',
      actorId: HEALTHY_6,
      resetCircuit: true,
    });
    const acqAfterResume = await client.request<{ ok: boolean; leaseEpoch?: number; reason?: string }>({
      op: 'turn.acquire',
      actorId: HEALTHY_6,
      turnId: 'shadow-turn-after-resume',
    });
    if (acqAfterResume.ok) {
      await client.request({
        op: 'turn.release',
        actorId: HEALTHY_6,
        turnId: 'shadow-turn-after-resume',
        leaseEpoch: acqAfterResume.leaseEpoch,
      });
    }
    const resumeRecovered = acqAfterResume.ok === true;

    if (heldActorsScheduled !== 0) {
      errors.push(`Expected 0 held actors scheduled, got ${heldActorsScheduled}`);
    }
    if (!heldActorsStillHeld) {
      errors.push('One or more held actors lost status=held during shadow replay');
    }
    if (invalidMockRequests !== 0) {
      errors.push(`Mock Gateway received ${invalidMockRequests} invalid Anthropic request(s)`);
    }
    if (cb400RequestCount !== 1) {
      errors.push(`Expected exact 1 request for HTTP 400 actor (0 retries), got ${cb400RequestCount}`);
    }
    if (cb400FinalStatus !== 'held') {
      errors.push(`Expected HTTP 400 actor status='held', got ${cb400FinalStatus}`);
    }
    if (!globalCircuitTriggered) {
      errors.push(
        `Expected global provider_circuit_open after 5 failures, got ${JSON.stringify(acqBlocked)}`,
      );
    }
    if (!resumeRecovered) {
      errors.push(
        `Expected actor.resume to recover global circuit, got ${JSON.stringify(acqAfterResume)}`,
      );
    }

    const liveShadowOk = errors.length === 0 || (errors.length === 1 && !offlineValidation.ok);
    const overallOk = offlineValidation.ok && errors.length === 0;

    return {
      ok: overallOk,
      mode,
      timestamp: new Date().toISOString(),
      durationMs: Math.round((performance.now() - t0) * 100) / 100,
      offlineValidation,
      liveShadow: {
        ok: liveShadowOk && overallOk,
        heldActorsInDb: heldActorIds.size,
        heldActorsScheduled,
        heldActorsStillHeld,
        totalMockRequests,
        invalidMockRequests,
        cb400RequestCount,
        cb400FinalStatus,
        globalCircuitTriggered,
        healthyActorBlockedReason: acqBlocked.reason ?? null,
        resumeRecovered,
        errors,
      },
    };
  } finally {
    for (const child of runners) {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
      }
    }
    await Promise.all(
      runners.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null) return resolve();
            const timer = setTimeout(() => {
              child.kill('SIGKILL');
              resolve();
            }, 2000);
            child.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
          }),
      ),
    );
    await client?.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    db?.close();
    if (mockServer) await new Promise<void>((r) => mockServer!.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

