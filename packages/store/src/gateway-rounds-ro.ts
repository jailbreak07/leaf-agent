import type { StatementSync } from 'node:sqlite';
import { readTrace, readTraceFromIndexRow, resolveMetaSteps, type TraceIndexRow } from './cas-ro.ts';
import { safeParseJsonOrEmpty } from './record-helpers.ts';
import { extractPromptTokensFromTuple } from './turn-telemetry-ro.ts';
import { deliveredInboxNowSqlPredicate, FEED_INBOX_SELECT, FEED_INBOX_WHERE, type ReadOnlyStoreContext } from './watermarks.ts';

interface TriggerMessage {
  ref: string;
  from: string;
  at: number;
  text: string;
  inboxKind?: string;
}

// Runner rows contain expanded model input (including non-Owner envelopes). Only
// the delivered inbox row identifies the original text, destination and send time.
const DIRECT_INPUTS = `SELECT seq, target_actor_id, feed_text AS text, created_at AS at
  FROM (SELECT ${FEED_INBOX_SELECT} FROM inbox
    WHERE target_actor_id != 'user' AND ref_id IS NULL
      AND ${FEED_INBOX_WHERE}
      AND (NOT json_valid(payload) OR NULLIF(TRIM(json_extract(payload, '$.issueId')), '') IS NULL))
  WHERE NULLIF(TRIM(feed_about), '') IS NULL AND feed_text != ''`;
const DIRECT_INPUT_SQL = `${DIRECT_INPUTS} AND target_actor_id = ?`;

// The original delivery and its consumed mirror must agree on the destination.
// A parent task and a direct chat can share a turn (ctx inbox --take).
export const DIRECT_WORKER_TURNS_SQL = `SELECT i.target_actor_id AS actor_id, m.turn_id, m.id, i.seq
  FROM messages_meta m JOIN (${DIRECT_INPUTS}) i
    ON i.target_actor_id = m.actor_id
    AND i.seq = CASE WHEN json_valid(m.meta) THEN json_extract(m.meta, '$.inboxSeq') END
  JOIN actors a ON a.id = m.actor_id AND a.kind = 'worker'
  WHERE m.role = 'user' AND +m.kind = 'user' AND m.turn_id IS NOT NULL`;

type DirectInput = { seq: number; text: string; at: number };

function directTrigger(row: DirectInput): TriggerMessage {
  return { ref: `inbox:${row.seq}`, from: 'user', at: row.at, text: row.text };
}

// Keep the original brief independent of the tool/round window. Only include
// explicit deliveries between a worker and its coordinators, never model input.
export const WORKER_MAIL_SQL = `SELECT seq, sender_id, kind, MAX(created_at, deliver_at) AS at,
    CASE WHEN json_valid(payload) THEN json_extract(payload, '$.turnId') END AS turn_id,
    COALESCE(${['goal', 'text', 'body', 'message'].map(key =>
      `CASE WHEN json_type(payload, '$.${key}') = 'text' AND TRIM(json_extract(payload, '$.${key}')) != ''
        THEN json_extract(payload, '$.${key}') END`).join(', ')}) AS body
  FROM inbox WHERE ${deliveredInboxNowSqlPredicate()}
    AND CASE WHEN json_valid(payload) THEN COALESCE(json_extract(payload, '$.cc'), 0) != 1 ELSE 0 END
    AND body IS NOT NULL`;
export const PARENT_INPUT_SQL = `${WORKER_MAIL_SQL}
  AND target_actor_id = ? AND target_actor_id != 'user' AND sender_id IN (?, ?, 'root')
  AND kind IN ('delegate', 'goal', 'message', 'issue_say')`;

function workerMessage(row: Record<string, unknown>): TriggerMessage {
  return { ref: `inbox:${row.seq}`, from: String(row.sender_id), at: Number(row.at),
    text: String(row.body), inboxKind: String(row.kind) };
}

interface RoundMessageRow {
  rowid: number;
  id: string;
  actor_id: string;
  turn_id: string | null;
  role: string;
  kind: string;
  summary: string;
  trace_id: string | null;
  token_count: number;
  cost_cents: number;
  created_at: number;
  meta: string;
}

const SIMPLE_NUMERIC_MESSAGE_ID_RE = /^[A-Za-z_-]*(\d+)$/;

/**
 * Resolves a stable, collision-free numeric round ID for a `messages_meta` row.
 * Preserves explicit trailing numeric IDs for simple legacy/fixture keys (`message701`,
 * `tool702`, `msg-del-101`, `m_straddle_3`) while using the unique SQLite `rowid` for
 * composite colon-delimited runner IDs (`msg:runner-inline-1:...:s2:a1`, `inbox:root:5`)
 * that otherwise all collide to `1` under `replace(/^\D+/, '')`.
 */
function resolveRoundNumericId(r: Pick<RoundMessageRow, 'id' | 'rowid'>, fallbackIdx: number): number {
  const simpleMatch = SIMPLE_NUMERIC_MESSAGE_ID_RE.exec(String(r.id));
  if (simpleMatch) {
    const parsed = Number.parseInt(simpleMatch[1]!, 10);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  if (typeof r.rowid === 'number' && Number.isSafeInteger(r.rowid) && r.rowid > 0) {
    return r.rowid;
  }
  return fallbackIdx + 1;
}

function extractMetaDurationMs(meta: Record<string, unknown>): number {
  if (typeof meta.durationMs === 'number' && Number.isFinite(meta.durationMs) && meta.durationMs >= 0) {
    return Math.round(meta.durationMs);
  }
  const timing =
    meta.timing && typeof meta.timing === 'object' && !Array.isArray(meta.timing)
      ? (meta.timing as Record<string, unknown>)
      : null;
  if (timing && typeof timing.turnWallMs === 'number' && Number.isFinite(timing.turnWallMs) && timing.turnWallMs >= 0) {
    return Math.round(timing.turnWallMs);
  }
  return 0;
}

function extractMetaToolCallCount(meta: Record<string, unknown>): number | null {
  const timing =
    meta.timing && typeof meta.timing === 'object' && !Array.isArray(meta.timing)
      ? (meta.timing as Record<string, unknown>)
      : null;
  if (
    timing &&
    typeof timing.toolCallCount === 'number' &&
    Number.isFinite(timing.toolCallCount) &&
    timing.toolCallCount >= 0
  ) {
    return Math.floor(timing.toolCallCount);
  }
  return null;
}

function extractMetaUsageTokens(meta: Record<string, unknown>): number | null {
  const usage =
    meta.usage && typeof meta.usage === 'object' && !Array.isArray(meta.usage)
      ? (meta.usage as Record<string, unknown>)
      : null;
  const extracted = extractPromptTokensFromTuple([
    usage,
    meta.inputTokens,
    meta.uncachedInputTokens,
    meta.cacheReadTokens,
    meta.cacheWriteTokens,
    meta.outputTokens,
    meta.contextTokens,
    meta.totalTokens,
    meta.inputTokensIncludesCache,
    meta.agySessionId,
    meta.runtimeMode,
    meta.continuationKey,
    meta.delegateProvider,
    meta.engine,
  ]);
  const thinking =
    typeof usage?.thinkingTokens === 'number' && Number.isFinite(usage.thinkingTokens) && usage.thinkingTokens > 0
      ? Math.floor(usage.thinkingTokens)
      : typeof meta.thinkingTokens === 'number' && Number.isFinite(meta.thinkingTokens) && meta.thinkingTokens > 0
        ? Math.floor(meta.thinkingTokens)
        : 0;
  const explicitTotal =
    typeof usage?.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0
      ? Math.floor(usage.totalTokens)
      : typeof meta.totalTokens === 'number' && Number.isFinite(meta.totalTokens) && meta.totalTokens > 0
        ? Math.floor(meta.totalTokens)
        : 0;
  const computed = extracted.promptTokens + extracted.outputTokens + thinking;
  const total = Math.max(explicitTotal, computed);
  return total > 0 ? total : null;
}

function toTriggerMessage(
  r: { id: string; actor_id: string; role: string; summary: string; created_at: number },
  meta: Record<string, unknown>,
  textOverride?: string,
): TriggerMessage {
  const from = (typeof meta.from === 'string' && meta.from)
    || (typeof meta.sender === 'string' && meta.sender)
    || (r.role === 'user' ? 'user' : r.actor_id || 'agent');
  const text = typeof textOverride === 'string'
    ? textOverride
    : typeof meta.content === 'string' && meta.content.length > 0
      ? meta.content
      : typeof meta.text === 'string' && meta.text.length > 0
        ? meta.text
        : (r.summary ?? '');
  return { ref: String(r.id), from, at: Number(r.created_at) || Date.now(), text };
}

function normalizeTriggerMessages(
  raw: unknown,
  fallback: TriggerMessage[],
  def: TriggerMessage,
): TriggerMessage[] {
  if (!Array.isArray(raw)) return fallback;
  return raw.map((item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const o = item as Record<string, unknown>;
      return {
        ref: typeof o.ref === 'string' ? o.ref : typeof o.id === 'string' ? o.id : def.ref,
        from: typeof o.from === 'string' ? o.from : def.from,
        at: typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : def.at,
        text: typeof o.text === 'string' ? o.text : typeof o.content === 'string' ? o.content : '',
      };
    }
    return { ...def, ref: typeof item === 'string' && item ? item : def.ref };
  });
}

type ReplyContext = {
  db?: ReadOnlyStoreContext['db'];
  tracesDir: string;
  lookupTraceIndex?: (id: string) => TraceIndexRow | undefined;
};
export type WorkerReplyRow = Pick<RoundMessageRow, 'id' | 'actor_id' | 'turn_id' | 'role' | 'kind' | 'summary' | 'trace_id' | 'created_at'>;

function resolveRowText(ctx: ReplyContext, r: WorkerReplyRow, meta: Record<string, unknown>): string {
  if (typeof meta.content === 'string' && meta.content.length > 0) return meta.content;
  if (typeof meta.text === 'string' && meta.text.length > 0) return meta.text;
  if (r.trace_id) {
    try {
      const traced = ctx.lookupTraceIndex
        ? readTraceFromIndexRow(ctx.lookupTraceIndex(r.trace_id), ctx.tracesDir, r.trace_id)
        : ctx.db
          ? readTrace(ctx.db, ctx.tracesDir, r.trace_id)
          : null;
      if (traced?.hit) return traced.content;
    } catch {
      // ignore unreadable trace blob and fall back to summary
    }
  }
  return r.summary;
}

export function workerReply(ctx: ReplyContext, r: WorkerReplyRow, meta: Record<string, unknown>,
  reports?: ReadonlySet<string>, terminalReport?: TriggerMessage): TriggerMessage | null {
  // A terminal parent post can coexist with a distinct direct answer.
  if (r.role !== 'assistant' || (r.kind !== 'assistant' && r.kind !== 'delegate')) return null;
  // Backups omit raw tool arguments and failure metadata. Preserve a negative
  // classification too, so that losing those fields never publishes a step.
  if (meta.directReply === false || meta.turnRetry != null) return null;
  // A worker may finish by posting its answer to its coordinator with
  // `ctx post --to parent --end`. The terminal post is the user-visible answer
  // for the branch too. Keep the normal direct-reply guard for every other
  // outbound target, while allowing the concrete delivered report through.
  if (meta.failed || meta.aborted || meta.timedOut || (meta.to && meta.to !== 'user' && !terminalReport)) return null;
  if ((meta.stopReason && meta.stopReason !== 'stop') || (Array.isArray(meta.toolCalls) && meta.toolCalls.length)) return null;
  if (meta.endedByCtxPost === true && terminalReport) return terminalReport;
  const text = resolveRowText(ctx, r, meta);
  const label = meta.delegateProvider ? `delegate:${meta.delegateProvider}` : meta.runtimeMode;
  if (!text.trim() || reports?.has(text.trim()) || (label && text === `${label} completed`)) return null;
  return { ref: r.id, from: r.actor_id, at: r.created_at, text };
}

const VISIBLE_ROUND = `kind != 'turn_interrupted'
  AND NOT (COALESCE(json_valid(meta), 0) = 1 AND json_extract(meta, '$.turnRetry') IS NOT NULL)`;

function roundTool(raw: unknown) {
  const step = raw as Record<string, unknown> | null;
  if (step?.kind !== 'tool') return;
  const gist = step.summary || step.toolName;
  if (typeof gist === 'string') return { step, gist };
}

/** Only tools exposed by the rounds projection can be expanded. */
export function getRoundToolSteps(ctx: ReadOnlyStoreContext, actor: string, round: string) {
  const row = ctx.db.prepare(`SELECT meta FROM messages_meta WHERE id = ? AND actor_id = ?
    AND role = 'assistant' AND ${VISIBLE_ROUND}`).get(round, actor);
  if (!row) return;
  const meta = safeParseJsonOrEmpty(String(row.meta)) as Record<string, unknown>;
  // Legacy actions are already inline in the rounds response.
  if (Array.isArray(meta.actions) && meta.actions.length) return;
  return resolveMetaSteps(meta, ctx.tracesDir)?.flatMap((raw, i) => {
    const tool = roundTool(raw);
    return tool ? [{ ...tool.step, id: `${round}:tool:${i}` }] : [];
  });
}

export class AgentRoundsReadOnlyQueries {
  private readonly ctx: ReadOnlyStoreContext;
  private readonly stmtDirectInputs: StatementSync;
  private readonly stmtParentInputs: StatementSync;
  private readonly stmtFirstBrief: StatementSync;
  private readonly stmtWorkerReports: StatementSync;
  private readonly stmtDirectTurns: StatementSync;
  private readonly stmtAgentRoundRows: StatementSync;

  constructor(ctx: ReadOnlyStoreContext) {
    this.ctx = ctx;
    this.stmtDirectInputs = ctx.db.prepare(`${DIRECT_INPUT_SQL} ORDER BY at DESC, seq DESC LIMIT ?`);
    this.stmtParentInputs = ctx.db.prepare(`${PARENT_INPUT_SQL} ORDER BY seq DESC LIMIT ?`);
    this.stmtFirstBrief = ctx.db.prepare(`${PARENT_INPUT_SQL} AND kind IN ('delegate', 'goal') ORDER BY seq ASC LIMIT 1`);
    // ctx post uses body. Delegate fallback copies (text/delegate/exitCode)
    // would duplicate direct replies and can also contain failure diagnostics.
    this.stmtWorkerReports = ctx.db.prepare(`${WORKER_MAIL_SQL}
      AND sender_id = ? AND target_actor_id IN (?, ?, 'root') AND kind = 'message'
      AND CASE WHEN json_valid(payload) THEN json_type(payload, '$.body') = 'text' END
      ORDER BY created_at DESC, seq DESC LIMIT ?`);
    // The user row can fall outside the rounds window after many tool calls.
    // Match only the requested actor and turns against the delivered direct inbox.
    this.stmtDirectTurns = ctx.db.prepare(
      `SELECT DISTINCT turn_id FROM (${DIRECT_WORKER_TURNS_SQL})
       WHERE actor_id = ? AND turn_id IN (SELECT value FROM json_each(?))`,
    );
    this.stmtAgentRoundRows = ctx.db.prepare(
      `SELECT rowid, id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta
       FROM messages_meta
       WHERE actor_id = ?
         AND ${VISIBLE_ROUND}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    );
  }

  private directWorkerTurns(agentId: string, rows: RoundMessageRow[]): Set<string> {
    const turns = new Set(rows.flatMap(r => r.role === 'assistant' && r.turn_id ? [r.turn_id] : []));
    if (!turns.size) return turns;
    const matches = this.stmtDirectTurns.all(agentId, JSON.stringify([...turns]));
    return new Set(matches.map(row => String(row.turn_id)));
  }

  listAgentRounds(agentId: string, limit: number = 50): {
    rounds: Array<Record<string, unknown>>;
    more: boolean;
    directMessages?: TriggerMessage[];
    workerMessages?: TriggerMessage[];
  } {
    const lim = Math.max(1, Math.min(limit, 500));
    const rows = this.stmtAgentRoundRows.all(agentId, lim + 1) as unknown as RoundMessageRow[];
    const more = rows.length > lim;
    const sliced = more ? rows.slice(0, lim) : rows;
    // Keep an independent window for messages still queued or displaced by tool steps.
    const agent = this.ctx.getActorRow(agentId);
    const root = this.ctx.getRootActorId();
    const inputs = agentId === root || agentId === 'root' ? []
      : this.stmtDirectInputs.all(agentId, lim + 1) as unknown as DirectInput[];
    const direct = new Map(inputs.slice(0, lim).map(row => [row.seq, directTrigger(row)]));
    const worker = agent?.kind === 'worker';
    const directTurns = worker ? this.directWorkerTurns(agentId, sliced) : new Set<string>();
    const parents = new Map<number, TriggerMessage>();
    const reports: TriggerMessage[] = [];
    const reportTexts = new Map<string, Set<string>>();
    const reportsByTurn = new Map<string, TriggerMessage>();
    let truncated = more || inputs.length > lim;
    if (worker) {
      const args = [agentId, agent.parent_id, root] as const;
      const incoming = this.stmtParentInputs.all(...args, lim + 1);
      const outgoing = this.stmtWorkerReports.all(...args, lim + 1);
      truncated ||= incoming.length > lim || outgoing.length > lim;
      const brief = this.stmtFirstBrief.get(...args);
      if (brief) parents.set(Number(brief.seq), workerMessage(brief));
      for (const row of incoming.slice(0, lim)) parents.set(Number(row.seq), workerMessage(row));
      // Only suppress a duplicate if the matching report is visible on this page.
      for (const row of outgoing.slice(0, lim)) {
        const report = workerMessage(row);
        reports.push(report);
        if (typeof row.turn_id !== 'string') continue;
        const texts = reportTexts.get(row.turn_id) ?? new Set<string>();
        texts.add(report.text.trim());
        reportTexts.set(row.turn_id, texts);
        reportsByTurn.set(row.turn_id, report);
      }
    }
    const rounds = sliced.map((r, idx) => {
      const meta = safeParseJsonOrEmpty(r.meta) as Record<string, unknown>;
      const metaTrigger =
        meta.trigger && typeof meta.trigger === 'object' && !Array.isArray(meta.trigger)
          ? (meta.trigger as Record<string, unknown>)
          : null;
      const computedId = resolveRoundNumericId(r, idx);
      const triggerKind =
        typeof metaTrigger?.kind === 'string' && metaTrigger.kind
          ? metaTrigger.kind
          : r.role === 'user'
            ? 'user'
            : r.kind === 'alarm'
              ? 'timer'
              : r.role === 'system'
                ? 'harness'
                : 'agent';
      const isInput = r.kind === 'input' || r.kind === 'say' || String(r.id).startsWith('input');
      const isMessage = r.kind === 'message' || String(r.id).startsWith('message');
      const rawTrigInputs = metaTrigger?.inputs;
      let triggerInputs: Record<string, { editor?: true; owner?: true }> | undefined;
      if (rawTrigInputs && typeof rawTrigInputs === 'object' && !Array.isArray(rawTrigInputs)) {
        triggerInputs = rawTrigInputs as Record<string, { editor?: true; owner?: true }>;
      } else if (Array.isArray(rawTrigInputs) && rawTrigInputs.length > 0) {
        triggerInputs = {};
        for (const ref of rawTrigInputs) {
          if (typeof ref === 'string' && ref) triggerInputs[ref] = r.role === 'user' ? { owner: true } : {};
        }
      } else if (isInput && r.id) {
        triggerInputs = { [String(r.id)]: r.role === 'user' ? { owner: true } : {} };
      }
      const rowTriggerMsg = toTriggerMessage(r, meta);
      const triggerMessages = normalizeTriggerMessages(
        metaTrigger?.messages,
        isMessage && r.id ? [rowTriggerMsg] : [],
        rowTriggerMsg,
      );
      if (r.kind === 'user' && typeof meta.inboxSeq === 'number') {
        const input = direct.get(meta.inboxSeq) ?? parents.get(meta.inboxSeq);
        if (input) {
          if (!triggerMessages.some(msg => msg.ref === input.ref)) triggerMessages.push(input);
          direct.delete(meta.inboxSeq);
          parents.delete(meta.inboxSeq);
        }
      }
      const hasDirectAnswer = meta.directReply === true || (r.turn_id ? directTurns.has(r.turn_id) : false);
      const terminalReport = worker && r.turn_id && meta.endedByCtxPost === true && !hasDirectAnswer
        ? reportsByTurn.get(r.turn_id) : undefined;
      const reply = worker && r.turn_id &&
        (hasDirectAnswer || terminalReport !== undefined)
        ? workerReply(this.ctx, r, meta, reportTexts.get(r.turn_id), terminalReport) : null;
      const toolName =
        typeof meta.tool === 'string' && meta.tool
          ? meta.tool
          : typeof meta.name === 'string' && meta.name
            ? meta.name
            : 'tool';
      const callGist =
        typeof meta.gist === 'string'
          ? meta.gist
          : typeof r.summary === 'string'
            ? r.summary
            : '';
      const callOk = meta.ok !== false && meta.error === undefined && meta.isError !== true;
      const callResult =
        typeof meta.result === 'string'
          ? meta.result
          : typeof meta.error === 'string'
            ? meta.error
            : typeof r.summary === 'string'
              ? r.summary
              : '';
      const actions = Array.isArray(meta.actions)
        ? meta.actions
        : r.kind === 'tool' && r.id
          ? [
              {
                kind: 'call',
                ref: String(r.id),
                tool: toolName,
                gist: callGist,
                ok: callOk,
                result: callResult,
                summary: r.summary ?? '',
              },
            ]
          : [];
      // Harness turns persist their tools on the assistant row. Project just
      // the timed summaries for cold reloads, excluding thinking and raw output.
      const fromSteps = r.role === 'assistant' && !actions.length;
      if (fromSteps) {
        const steps = resolveMetaSteps(meta, this.ctx.tracesDir);
        steps?.forEach((raw, i) => {
          const tool = roundTool(raw);
          if (!tool) return;
          const { step, gist } = tool;
          actions.push({ kind: 'call', ref: `${r.id}:tool:${i}`, at: step.ts ?? r.created_at,
            gist, ok: step.status !== 'error', turnId: r.turn_id });
        });
      }
      const children = Array.isArray(meta.children) ? meta.children : [];
      const failed =
        typeof meta.failed === 'number' && Number.isFinite(meta.failed)
          ? meta.failed
          : meta.failed === true || r.kind === 'error'
            ? 1
            : 0;
      const createdAt = Number(r.created_at) || Date.now();
      const durationMs = extractMetaDurationMs(meta);
      const at = durationMs > 0 ? Math.max(0, createdAt - durationMs) : createdAt;
      const end = createdAt;
      const tokens = extractMetaUsageTokens(meta) ?? (Number(r.token_count) || 0);
      const timingToolCalls = extractMetaToolCallCount(meta);
      const actionCallCount = actions.filter(
        (a) => a && typeof a === 'object' && (a as { kind?: unknown }).kind === 'call',
      ).length;
      const calls =
        timingToolCalls !== null
          ? Math.max(timingToolCalls, actionCallCount)
          : Math.max(actionCallCount, r.kind === 'tool' || Boolean(r.trace_id) ? 1 : 0);
      return {
        id: computedId,
        roundId: r.id,
        ...(fromSteps && actions.length ? { stepsRef: r.id } : {}),
        turnId: r.turn_id ?? null,
        at,
        end,
        durationMs,
        trigger: {
          kind: triggerKind,
          refs: Array.isArray(metaTrigger?.refs)
            ? metaTrigger.refs
            : r.id
              ? [String(r.id)]
              : [],
          ...(triggerInputs && Object.keys(triggerInputs).length > 0 ? { inputs: triggerInputs } : {}),
          messages: triggerMessages,
        },
        ...(reply ? { reply } : {}),
        outcome: {
          kind: failed > 0 ? 'error' : 'sent',
        },
        requests: 1,
        tokens,
        dollars: Math.round((Number(r.cost_cents) || 0) * 1e4) / 1e6,
        calls,
        actions,
        children,
        failed,
      };
    });
    const workerMessages = [...parents.values(), ...reports];
    return { rounds, more: truncated, ...(direct.size ? { directMessages: [...direct.values()] } : {}),
      ...(workerMessages.length ? { workerMessages } : {}) };
  }
}
