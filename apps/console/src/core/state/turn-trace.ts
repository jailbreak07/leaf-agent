import { BoundedMap } from "./bounded-map.ts";
import type { LiveEvent, WireMessage } from "../protocol/types.ts";
import { MAX_DETAIL_CHARS, MAX_OUTPUT_CHARS, appendCapped, capBlock, clipLine, computeSummary, firstMeaningfulLine, formatStepHumanSummary, formatToolDetail, formatToolDisplay, isUserPostCommand, pickBlock, stringifyCompactArg, trimBlock } from "./turn-trace-format.ts";
import { asRecord, pickNumber, pickString } from "./utils.ts";
import { CLOCK_SKEW_MS, getLatestLiveTurnIssueId, isStaleLiveTurn, isStoppedTurnStatus, normalizeTraceIssueId, resolveTurnRowKey, scanLiveTurn, scopeLiveTurn, type LiveTurnCursor, type ReconcileLiveTurnsOptions, type TurnTrace, type TurnTraceStep } from "./live-turn.ts";
export { MAX_OUTPUT_CHARS };
export * from "./live-turn.ts";
interface ParsedLiveTurns { completedTurns: readonly TurnTrace[]; liveTurn: TurnTrace | null; }
interface AttachedHistoryTraces { byMessageId: ReadonlyMap<string, TurnTrace>; standaloneTraces: readonly TurnTrace[]; }
interface ScopedActorRunningInput { events: readonly LiveEvent[]; activeIssueId: string | null | undefined; actorRunning: boolean; actorIssueId?: string | null; actorUpdatedAt?: number; parsedTurns?: ParsedLiveTurns; }
interface TraceCursor extends LiveTurnCursor { thinking: number; narrating: boolean; }
interface TraceCache {
	prefix: LiveEvent[]; completedTurns: readonly TurnTrace[];
	completedEnd: number; resumeIndex: number; resumeTurnSeq: number;
	cursor: TraceCursor; beforeTail?: TraceCursor; tailSeq?: number;
}
interface CachedMessageTrace { meta: Record<string, unknown>; id: string; createdAt: number; issueId: string | null | undefined; trace: TurnTrace | null; }

const EMPTY_COMPLETED_TURNS: readonly TurnTrace[] = Object.freeze([]);
const EMPTY_PARSED_TURNS: ParsedLiveTurns = Object.freeze({ completedTurns: EMPTY_COMPLETED_TURNS, liveTurn: null });
const defaultPrefixCache = new WeakMap<LiveEvent, TraceCache>(), narrationPrefixCache = new WeakMap<LiveEvent, TraceCache>();
const filteredCompletedCache = new WeakMap<readonly TurnTrace[], Map<string | null, readonly TurnTrace[]>>(), reconciledStaleCache = new WeakMap<ParsedLiveTurns, ParsedLiveTurns>();
const messageTraceCache = new WeakMap<WireMessage, CachedMessageTrace>(), metaTraceCache = new WeakMap<Record<string, unknown>, CachedMessageTrace>();

export const extractMessageTurnId = (message: WireMessage) => pickString(message.meta?.turnId, message.meta?.turn_id);
const matchesIssueScope = (turnIssue: string | null | undefined, targetIssue: string | null) => normalizeTraceIssueId(turnIssue) === targetIssue;
// Sharing progress must not redirect follow-ups, Stop, or completed history.
export const matchesTurnDestination = (turn: TurnTrace, issue: string | null) =>
	turn.issueId === issue && (!turn.issueStarts || (issue ? turn.issueStarts.has(issue) : !!turn.mainInputSeq));

// Replay, ring eviction and adjacent delta coalescing can replace events
// anywhere. Compare references only, never parse a shared event twice.
function sharedPrefix(events: readonly LiveEvent[], prev: readonly LiveEvent[]) {
	let i = 0;
	const end = Math.min(events.length, prev.length);
	while (i < end && events[i] === prev[i]) i++;
	return i;
}

export function filterParsedTurnsByIssue(parsed: ParsedLiveTurns, activeIssueId: string | null | undefined): ParsedLiveTurns {
	const targetIssue = normalizeTraceIssueId(activeIssueId);
	const liveTurn = scopeLiveTurn(parsed.liveTurn, targetIssue);
	const src = parsed.completedTurns;
	let completedTurns = EMPTY_COMPLETED_TURNS;
	if (src.length > 0) {
		let byIssue = filteredCompletedCache.get(src);
		const cached = byIssue?.get(targetIssue);
		if (cached !== undefined) completedTurns = cached;
		else {
			const matched = src.filter(turn => matchesTurnDestination(turn, targetIssue));
			completedTurns = matched.length === src.length ? src : matched.length ? matched : EMPTY_COMPLETED_TURNS;
			if (!byIssue) { byIssue = new Map(); filteredCompletedCache.set(src, byIssue); }
			byIssue.set(targetIssue, completedTurns);
		}
	}
	return completedTurns === parsed.completedTurns && liveTurn === parsed.liveTurn ? parsed : { completedTurns, liveTurn };
}

export function isActorRunningInThreadScope({ events, activeIssueId, actorRunning, actorIssueId = null, actorUpdatedAt = 0, parsedTurns }: ScopedActorRunningInput): boolean {
	if (!actorRunning) return false;
	const normalizedActive = normalizeTraceIssueId(activeIssueId), liveTurn = parsedTurns ? parsedTurns.liveTurn : scanLiveTurn(events);
	if (liveTurn) return matchesTurnDestination(liveTurn, normalizedActive);
	if (!matchesIssueScope(actorIssueId, normalizedActive)) return false;
	const last = events.at(-1)?.ts ?? 0;
	return Boolean(normalizedActive || !last || actorUpdatedAt > last + 5_000 || !getLatestLiveTurnIssueId(events));
}

function finalizeTurn(turn: TurnTrace, status: string, endTs: number): TurnTrace {
	const isFailed = status.toLowerCase() === "error" || status.toLowerCase() === "failed";
	const steps = turn.steps.map((s) => (s.status === "running" ? { ...s, status: (isFailed ? "error" : "done") as "error" | "done", endTs: s.endTs ?? endTs } : s));
	return { ...turn, narrations: undefined, live: false, status, updatedAt: Math.max(turn.updatedAt, endTs), steps, latestSummary: computeSummary(steps), streamedTokens: "" };
}

// A replay or eviction loses the first-event key. Keep only weak references
// to the last completed snapshot and verify the whole result before sharing.
const previousHistory = new BoundedMap<string, WeakRef<readonly TurnTrace[]>>(64);

function sameFields<T extends object>(left: T, right: T): boolean {
	for (const key in left) if (!Object.hasOwn(right, key) || !Object.is(left[key], right[key])) return false;
	return Object.keys(left).length === Object.keys(right).length;
}

function sameCompletedTurn(a: TurnTrace, b: TurnTrace): boolean {
	const { steps, issueStarts, ...fields } = a;
	const { steps: other, issueStarts: starts, ...rest } = b;
	if (!sameFields(fields, rest) || steps.length !== other.length || issueStarts?.size !== starts?.size) return false;
	if (issueStarts) for (const [id, ts] of issueStarts) if (starts?.get(id) !== ts) return false;
	return steps.every((step, i) => sameFields(step, other[i]!));
}

function shareCompletedTurns(key: string, turns: TurnTrace[], replay: boolean): readonly TurnTrace[] {
	const prev = replay && previousHistory.get(key)?.deref();
	if (prev) {
		const byId = new Map(prev.map(turn => [turn.id, turn]));
		for (const [i, turn] of turns.entries()) {
			const old = byId.get(turn.id);
			if (old && sameCompletedTurn(old, turn)) turns[i] = old;
		}
		if (prev.length === turns.length && prev.every((turn, i) => turn === turns[i])) return prev;
	}
	previousHistory.set(key, new WeakRef(turns));
	return turns;
}

function applyLiveToolEvent(items: TurnTraceStep[], ev: LiveEvent): TurnTraceStep | null {
	// Turn-local positions keep step keys stable when older turns leave the ring.
	const index = items.length;
	const meta = asRecord(ev.meta), callId = pickString(meta?.callId);
	const rawToolName = ev.toolName ?? pickString(meta?.toolName), toolName = rawToolName ?? "工具";
	const exitCode = ev.exitCode ?? pickNumber(meta?.exitCode), isError = (exitCode !== undefined && exitCode !== 0) || meta?.isError === true;
	const push = (step: TurnTraceStep) => { items.push(step); return step; };

	if (ev.kind === "tool_start") {
		const summary = pickString(meta?.summary, meta?.toolSummary), rawDetail = trimBlock(ev.text);
		if (isUserPostCommand(toolName, rawDetail, summary)) return push({ id: `tool:${index}:${ev.ts}`, kind: "tool", text: "发送回复", toolName: "发送回复", callId, status: "running", ts: ev.ts });
		const detail = rawDetail ? capBlock(formatToolDetail(rawDetail) ?? rawDetail, MAX_DETAIL_CHARS) : undefined;
		return push({ id: `tool:${index}:${ev.ts}`, kind: "tool", text: formatToolDisplay(toolName, detail), toolName, ...(summary ? { summary } : {}), detail, callId, status: "running", ts: ev.ts });
	}
	let match = -1, running = -1;
	for (let i = items.length - 1; i >= 0; i--) {
		const step = items[i]!;
		if (step.kind !== "tool") continue;
		if (callId && step.callId === callId) { match = i; break; }
		if (step.status !== "running") continue;
		if (running < 0) running = i;
		if (match < 0 && (!rawToolName || step.toolName === rawToolName)) { match = i; if (!callId) break; }
	}
	if (match < 0) match = running;
	const target = items[match];
	if (ev.kind === "tool_stdout") {
		if (!target || !ev.text || target.toolName === "发送回复") return null;
		return items[match] = { ...target, output: appendCapped(target.output, ev.text) };
	}
	const endText = trimBlock(ev.text), status = isError ? "error" : "done";
	if (target) {
		let output = target.output;
		if (endText && target.toolName !== "发送回复" && (!output || (isError && !output.trimEnd().endsWith(endText))))
			output = appendCapped(output, output ? `\n${endText}` : endText);
		return items[match] = { ...target, status, endTs: ev.ts, exitCode: exitCode ?? 0, output };
	}
	if (!rawToolName && !endText) return null;
	return push({ id: `tool-end:${index}:${ev.ts}`, kind: "tool", text: formatToolDisplay(toolName, endText), toolName, output: endText ? appendCapped(undefined, endText) : undefined, callId, exitCode: exitCode ?? 0, status, ts: ev.ts, endTs: ev.ts });
}

/** One actor ring yields chronological completed turns and at most one live turn. */
export function parseLiveTurns(events: readonly LiveEvent[], opts?: { includeWorklogNarrations?: boolean }): ParsedLiveTurns {
	if (events.length === 0) return EMPTY_PARSED_TURNS;
	const includeWorklogNarrations = opts?.includeWorklogNarrations === true;
	const prefixCache = includeWorklogNarrations ? narrationPrefixCache : defaultPrefixCache;
	const firstEvent = events[0]!, cached = prefixCache.get(firstEvent);
	const shared = cached ? sharedPrefix(events, cached.prefix) : 0;
	const hit = cached && shared >= cached.completedEnd ? cached : undefined;
	let completedTurns = hit?.completedTurns ?? EMPTY_COMPLETED_TURNS, mutableCompleted: TurnTrace[] | undefined;
	let completedEnd = hit?.completedEnd ?? 0, resumeIndex = hit?.resumeIndex ?? 0, resumeTurnSeq = hit?.resumeTurnSeq ?? 0;
	let cursor: TraceCursor = { current: null, turnSeq: resumeTurnSeq, seen: new Set(), thinking: -1, narrating: false };
	let startIndex = resumeIndex, beforeTail: TraceCursor | undefined, tailSeq: number | undefined;
	if (hit && shared === hit.prefix.length) {
		if (shared === events.length) return { completedTurns, liveTurn: hit.cursor.current };
		cursor = hit.cursor;
		startIndex = shared;
	} else if (hit?.beforeTail && shared === hit.prefix.length - 1 && events.length > shared) {
		// LiveLane replaces the last token/stdout with a combined chunk.
		cursor = hit.beforeTail;
		if (hit.tailSeq !== undefined) cursor.seen.delete(hit.tailSeq);
		startIndex = shared;
	}

	// Share immutable steps on answer-only frames. Clone the array on first
	// write and replace only the affected step, keeping prior renders intact.
	let sharedSteps = cursor.current?.steps;
	const editSteps = (turn: TurnTrace, liveSeq = 0) => {
		if (turn.steps === sharedSteps) turn.steps = turn.steps.slice();
		// A coalesced tail starts from the same checkpoint on each update.
		turn.stepsRevision = Math.max((turn.stepsRevision ?? 0) + 1, liveSeq);
	};
	const settleThinking = (turn: TurnTrace, ts: number) => {
		if (cursor.thinking < 0) return;
		editSteps(turn);
		const i = cursor.thinking;
		turn.steps[i] = { ...turn.steps[i]!, status: "done", endTs: ts };
		cursor.thinking = -1;
	};
	const liveTurn = scanLiveTurn(events, {
		includeWorklogNarrations, startIndex, cursor,
		beforeTail(turn, seq) {
			sharedSteps = turn.steps;
			beforeTail = { ...cursor, current: { ...turn } };
			tailSeq = seq;
		},
		finish(turn, status, ts, index, byChanged, turnSeq) {
			completedEnd = index + 1;
			resumeIndex = byChanged ? index : index + 1;
			resumeTurnSeq = turnSeq;
			if (turn.steps.length) (mutableCompleted ??= [...completedTurns]).push(finalizeTurn(turn, status, ts));
			cursor.thinking = -1;
			cursor.narrating = false;
		},
		event(turn, ev, i) {
			if (ev.kind === "thinking") {
				editSteps(turn, ev.liveSeq);
				const raw = ev.text!, last = turn.steps.at(-1);
				if (last?.kind === "thinking") {
					const needsBreak = !last.text.endsWith("\n") && !raw.startsWith("\n") && ev.ts - (last.endTs ?? last.ts) > 2_000;
					turn.steps[turn.steps.length - 1] = { ...last, text: last.text + (needsBreak ? "\n" : "") + raw, endTs: ev.ts, status: "running" };
				} else {
					settleThinking(turn, ev.ts);
					turn.steps.push({ id: `th:${turn.steps.length}:${ev.ts}`, kind: "thinking", text: raw, status: "running", ts: ev.ts });
				}
				cursor.thinking = turn.steps.length - 1;
				turn.latestSummary = "正在思考…";
			} else if (ev.kind === "tool_start" || ev.kind === "tool_end" || ev.kind === "tool_stdout") {
				if (ev.kind !== "tool_stdout") cursor.narrating = false;
				if (ev.kind === "tool_start") settleThinking(turn, ev.ts);
				editSteps(turn, ev.liveSeq);
				const step = applyLiveToolEvent(turn.steps, ev);
				if (ev.kind === "tool_start" && step) turn.latestSummary = formatStepHumanSummary(step);
			} else if (ev.kind === "token" && ev.meta?.channel === "worklog") {
				const list = turn.narrations?.slice() ?? [], last = list.at(-1);
				if (cursor.narrating && last) list[list.length - 1] = { ...last, text: last.text + ev.text };
				else list.push({ id: `nar:${i}:${ev.ts}`, text: ev.text!, ts: ev.ts });
				turn.narrations = list;
				cursor.narrating = true;
			} else if (ev.kind === "token") {
				settleThinking(turn, ev.ts);
				turn.streamedTokens += ev.text;
			}
		},
	});
	if (beforeTail) beforeTail.turnSeq = cursor.turnSeq;
	if (mutableCompleted) completedTurns = shareCompletedTurns(`${includeWorklogNarrations}:${firstEvent.actorId}`, mutableCompleted, !hit);
	const prefix = cached?.prefix ?? [];
	prefix.length = shared;
	for (let i = shared; i < events.length; i++) prefix.push(events[i]!);
	prefixCache.set(firstEvent, { prefix, completedEnd, resumeIndex, resumeTurnSeq, completedTurns, cursor, beforeTail, tailSeq });
	return { completedTurns, liveTurn };
}

export function reconcileLiveTurns(parsed: ParsedLiveTurns, opts: ReconcileLiveTurnsOptions): ParsedLiveTurns {
	const { liveTurn } = parsed;
	if (!liveTurn || !isStaleLiveTurn(liveTurn, opts)) return parsed;
	const cached = reconciledStaleCache.get(parsed);
	if (cached) return cached;
	const finalized = finalizeTurn(liveTurn, "completed", liveTurn.updatedAt);
	const next: ParsedLiveTurns = { completedTurns: finalized.steps.length > 0 ? [...parsed.completedTurns, finalized] : parsed.completedTurns, liveTurn: null };
	reconciledStaleCache.set(parsed, next);
	return next;
}

function parseMetaStepList(raw: unknown, fallbackTs: number, prefix: string): TurnTraceStep[] {
	if (!Array.isArray(raw)) return [];
	const steps: TurnTraceStep[] = [];
	for (let i = 0; i < raw.length; i += 1) {
		const item = raw[i];
		if (typeof item === "string") {
			if (item.trim()) steps.push({ id: `${prefix}:${i}`, kind: "thinking", text: item.trim(), status: "done", ts: fallbackTs });
			continue;
		}
		const rec = asRecord(item);
		if (!rec) continue;
		const rawKind = (pickString(rec.kind, rec.type) ?? "").toLowerCase();
		const ts = pickNumber(rec.ts, rec.at, rec.timestamp) ?? fallbackTs, endTs = pickNumber(rec.endTs, rec.end_ts);
		const isError = rec.ok === false || rec.isError === true || rec.status === "error" || rec.status === "failed" || (typeof rec.exitCode === "number" && rec.exitCode !== 0);
		if (rawKind === "thinking" || rawKind === "reasoning" || rawKind === "thought") {
			const text = pickString(rec.text, rec.content, rec.thinking, rec.summary);
			if (text) steps.push({ id: pickString(rec.id) ?? `${prefix}:th:${i}`, kind: "thinking", text, status: isError ? "error" : "done", ts, ...(endTs !== undefined ? { endTs } : {}) });
			continue;
		}
		const toolName = pickString(rec.toolName, rec.tool_name, rec.tool, rec.name), summary = pickString(rec.summary, rec.toolSummary);
		const rawDetail = pickBlock(rec.detail, rec.gist, rec.text) ?? stringifyCompactArg(rec.args ?? rec.arguments ?? rec.input) ?? pickBlock(rec.summary);
		const id = pickString(rec.id, rec.callId, rec.call_id) ?? `${prefix}:tool:${i}`, callId = pickString(rec.callId, rec.call_id), status = isError ? "error" : "done";
		const exitCode = pickNumber(rec.exitCode, rec.exit_code);
		const exitMeta = exitCode !== undefined ? { exitCode } : {};
		if (isUserPostCommand(toolName, rawDetail, summary)) { steps.push({ id, kind: "tool", text: "发送回复", toolName: "发送回复", callId, status, ts, ...exitMeta, ...(endTs !== undefined ? { endTs } : {}) }); continue; }
		const detail = rawDetail ? capBlock(formatToolDetail(rawDetail) ?? rawDetail, MAX_DETAIL_CHARS) : undefined;
		if (!toolName && !detail && !summary) continue;
		const display = toolName ? formatToolDisplay(toolName, detail ?? summary) : clipLine(firstMeaningfulLine((detail ?? summary)!)), output = pickBlock(rec.output, rec.stdout, rec.result);
		steps.push({ id, kind: "tool", text: display, toolName: toolName ?? "工具", ...(summary ? { summary } : {}), detail, output: output ? appendCapped(undefined, output) : undefined, callId, status, ts, ...exitMeta, ...(endTs !== undefined ? { endTs } : {}) });
	}
	return steps;
}

/** Extracts a persisted historical thinking/tool trace from `WireMessage.meta` (when present). */
export function extractMessageTurnTrace(message: WireMessage): TurnTrace | null {
	const meta = asRecord(message.meta);
	if (!meta) return null;
	const fallbackTs = message.createdAt || 0, cached = messageTraceCache.get(message) ?? metaTraceCache.get(meta);
	if (cached && cached.meta === meta && cached.id === message.id && cached.createdAt === fallbackTs && cached.issueId === message.issueId) return cached.trace;
	const steps: TurnTraceStep[] = [];
	if (typeof meta.thinking === "string" && meta.thinking.trim()) steps.push({ id: `${message.id}:meta-thinking`, kind: "thinking", text: meta.thinking.trim(), status: "done", ts: fallbackTs });
	else if (Array.isArray(meta.thinking)) steps.push(...parseMetaStepList(meta.thinking, fallbackTs, `${message.id}:th`));
	steps.push(...parseMetaStepList(meta.steps ?? meta.trace ?? meta.toolCalls ?? meta.tool_calls ?? meta.actions ?? meta.blocks, fallbackTs, `${message.id}:step`));
	let trace: TurnTrace | null = null;
	if (steps.length > 0) {
		const turnId = extractMessageTurnId(message), issueId = normalizeTraceIssueId(message.issueId ?? meta.issueId ?? meta.issue_id);
		const startedAt = steps.reduce((min, s) => (s.ts > 0 && (min === 0 || s.ts < min) ? s.ts : min), fallbackTs);
		const updatedAt = steps.reduce((max, s) => Math.max(max, s.endTs ?? s.ts), fallbackTs);
		const rawDurationMs = pickNumber(meta.durationMs, meta.duration_ms), turnDurationMs = rawDurationMs !== undefined && rawDurationMs >= 0 ? rawDurationMs : undefined;
		trace = { id: resolveTurnRowKey(turnId, `msg-trace:${message.id}`), turnId, issueId, live: false, status: "completed", startedAt, updatedAt, ...(turnDurationMs !== undefined ? { turnDurationMs } : {}), steps, latestSummary: computeSummary(steps), streamedTokens: "" };
	}
	const entry: CachedMessageTrace = { meta, id: message.id, createdAt: fallbackTs, issueId: message.issueId, trace };
	messageTraceCache.set(message, entry); metaTraceCache.set(meta, entry);
	return trace;
}

const completedReports = new WeakMap<TurnTrace, BoundedMap<string, TurnTrace>>();

/** Bound a report to its own interval. Only a settled final report owns the remaining tail. */
export function reportTrace(turn: TurnTrace, previousAt: number | undefined, end: number): TurnTrace | undefined {
	const interval = `${previousAt}:${end}`;
	let reports = !turn.live ? completedReports.get(turn) : undefined;
	const cached = reports?.get(interval);
	if (cached) return cached;
	const steps = turn.steps.filter(step => (previousAt === undefined || step.ts > previousAt) && step.ts <= end);
	if (!steps.length) return;
	const startedAt = previousAt ?? turn.startedAt;
	const result = { ...turn, live: false, steps, startedAt, updatedAt: end, latestSummary: computeSummary(steps),
		turnDurationMs: Math.max(0, end - startedAt) };
	if (!turn.live) {
		if (!reports) completedReports.set(turn, reports = new BoundedMap(64));
		reports.set(interval, result);
	}
	return result;
}

export function attachHistoricalTurnTraces(messages: readonly WireMessage[], completedTurns: readonly TurnTrace[], opts?: { activeIssueId?: string | null; nextTurnStartedAt?: number | null }): AttachedHistoryTraces {
	const targetIssue = opts && Object.prototype.hasOwnProperty.call(opts, "activeIssueId") ? normalizeTraceIssueId(opts.activeIssueId) : undefined;
	const scopedCompletedTurns = targetIssue !== undefined ? completedTurns.filter((turn) => matchesIssueScope(turn.issueId, targetIssue)) : completedTurns;
	const byMessageId = new Map<string, TurnTrace>(), assistantMessages: WireMessage[] = [], userTimes: number[] = [];
	const reportsByTurn = new Map<string, WireMessage[]>();
	for (const msg of messages) {
		if (msg.pending || msg.role === "system") continue;
		if (msg.role === "user") { if (msg.createdAt > 0) userTimes.push(msg.createdAt); continue; }
		assistantMessages.push(msg);
		const turnId = scopedCompletedTurns.length && extractMessageTurnId(msg);
		if (turnId) {
			const reports = reportsByTurn.get(turnId);
			if (reports) reports.push(msg);
			else reportsByTurn.set(turnId, [msg]);
		}
		const metaTrace = extractMessageTurnTrace(msg);
		if (metaTrace) byMessageId.set(msg.id, metaTrace);
	}
	userTimes.sort((a, b) => a - b);
	const usedMessageIds = new Set<string>(), matchedByTurn = new Set<number>(), standaloneTraces: TurnTrace[] = [];
	for (let ti = 0; ti < scopedCompletedTurns.length; ti += 1) {
		const turn = scopedCompletedTurns[ti]!;
		if (!turn.steps.length || !turn.turnId) continue;
		const reports = reportsByTurn.get(turn.turnId)?.filter(msg => !usedMessageIds.has(msg.id));
		if (!reports?.length) continue;
		reports.sort((a, b) => a.createdAt - b.createdAt);
		for (const [i, msg] of reports.entries()) {
			usedMessageIds.add(msg.id);
			if (byMessageId.has(msg.id)) continue; // A persisted snapshot wins over a longer live ring.
			const end = i === reports.length - 1 ? Math.max(turn.updatedAt, msg.createdAt) : msg.createdAt;
			const trace = reports.length === 1 ? turn : reportTrace(turn, reports[i - 1]?.createdAt, end);
			if (trace) byMessageId.set(msg.id, trace);
		}
		matchedByTurn.add(ti);
	}
	for (let ti = 0; ti < scopedCompletedTurns.length; ti += 1) {
		const turn = scopedCompletedTurns[ti]!;
		if (turn.steps.length === 0 || matchedByTurn.has(ti)) continue;
		let matched: WireMessage | undefined;
		if (!isStoppedTurnStatus(turn.status)) {
			const turnEnd = Math.max(turn.startedAt, turn.updatedAt), nextTurnStart = scopedCompletedTurns[ti + 1]?.startedAt ?? (opts?.nextTurnStartedAt && opts.nextTurnStartedAt > 0 ? opts.nextTurnStartedAt : undefined);
			let prevUserTs = 0, nextUserTs: number | undefined;
			for (const ts of userTimes) { if (ts <= turn.startedAt) prevUserTs = ts; else if (ts > turnEnd) { nextUserTs = ts; break; } }
			const minTs = Math.max(turn.startedAt - CLOCK_SKEW_MS, prevUserTs);
			matched = assistantMessages.find((msg) => {
				const msgTurnId = !usedMessageIds.has(msg.id) ? extractMessageTurnId(msg) : null;
				return msgTurnId !== null && (!msgTurnId || msgTurnId === turn.turnId) && msg.createdAt >= minTs && msg.createdAt <= turnEnd + CLOCK_SKEW_MS && (nextTurnStart === undefined || msg.createdAt < nextTurnStart) && (nextUserTs === undefined || msg.createdAt < nextUserTs);
			});
			if (matched) usedMessageIds.add(matched.id);
		}
		if (matched) {
			const existing = byMessageId.get(matched.id);
			if (!existing || turn.steps.length > existing.steps.length) byMessageId.set(matched.id, existing?.turnDurationMs !== undefined && turn.turnDurationMs === undefined ? { ...turn, turnDurationMs: existing.turnDurationMs } : turn);
		} else standaloneTraces.push(turn);
	}
	return { byMessageId, standaloneTraces };
}

export function buildBranchToolTrace(steps: readonly { id: string; at: number; summary: string; ok: boolean }[], key: string): TurnTrace {
	const traceSteps: TurnTraceStep[] = steps.map((s) => ({ id: s.id, kind: "tool", text: s.summary, status: s.ok ? "done" : "error", ts: s.at }));
	const startedAt = steps[0]?.at ?? 0, updatedAt = steps[steps.length - 1]?.at ?? startedAt;
	return { id: key, issueId: null, live: false, status: "completed", startedAt, updatedAt, steps: traceSteps, latestSummary: computeSummary(traceSteps), streamedTokens: "" };
}
