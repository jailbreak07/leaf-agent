import type { LiveEvent } from "../protocol/types.ts";
import { pickString, positiveInt } from "./utils.ts";

export interface TurnTraceStep {
	id: string; kind: "thinking" | "tool"; text: string; toolName?: string; summary?: string; detail?: string;
	output?: string; callId?: string; exitCode?: number; status: "running" | "done" | "error"; ts: number; endTs?: number;
}
export interface NarrationView { id: string; text: string; ts: number; }
export interface StepSummary {
	ref: string; count: number; failedCount: number; failedTool?: string; firstTs?: number; lastTs?: number;
}
export interface TurnTrace {
	id: string; turnId?: string; actorId?: string; issueId: string | null; issueStarts?: ReadonlyMap<string, number>; mainInputSeq?: number | null;
	live: boolean; status: string; startedAt: number; updatedAt: number; turnDurationMs?: number;
	steps: TurnTraceStep[]; stepSummary?: StepSummary; stepsRevision?: number; narrations?: NarrationView[]; latestSummary: string | null; streamedTokens: string;
}
export interface ReconcileLiveTurnsOptions { actorRunning?: boolean; awaitingReplySince?: number | null; latestUserMessageTs?: number; latestAssistantMessageTs?: number; latestUserReadAt?: number; }

export function resolveTurnRowKey(turnId: string | null | undefined, fallback: string): string {
	const trimmed = pickString(turnId);
	if (!trimmed) return fallback;
	const normalized = trimmed.replace(/^(?:turn:){2,}/, "turn:");
	return normalized.startsWith("turn:") ? normalized : `turn:${normalized}`;
}

export function normalizeTraceIssueId(raw: unknown): string | null {
	const trimmed = pickString(raw);
	return trimmed && /^I\d+$/i.test(trimmed) ? trimmed.toUpperCase() : null;
}

function extractLiveEventIssueId(ev: LiveEvent): string | null {
	return normalizeTraceIssueId((ev as { issueId?: unknown }).issueId) ?? normalizeTraceIssueId(ev.meta?.issueId ?? ev.meta?.issue_id ?? ev.meta?.refId ?? ev.meta?.ref_id);
}

const extractLiveEventMainInputSeq = (ev: LiveEvent): number | null =>
	positiveInt((ev as { mainInputSeq?: unknown }).mainInputSeq ?? ev.meta?.mainInputSeq ?? ev.meta?.main_input_seq) ?? null;

export function getLatestLiveTurnIssueId(events: readonly LiveEvent[]): string | null | undefined {
	if (!events.length) return undefined;
	let targetTurnId: string | undefined, sawNonTerminal = false;
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const ev = events[i]!, isTerminal = ev.kind === "status" && isInactiveTurnStatus(ev.text);
		if ((targetTurnId && ev.turnId && ev.turnId !== targetTurnId) || (isTerminal && sawNonTerminal)) break;
		if (!targetTurnId && ev.turnId) targetTurnId = ev.turnId;
		if (!isTerminal) sawNonTerminal = true;
		const issue = extractLiveEventIssueId(ev);
		if (issue !== null) return issue;
	}
	return null;
}

interface ScopedActorRunningInput { events: readonly LiveEvent[]; activeIssueId: string | null | undefined; actorRunning: boolean; actorIssueId?: string | null; actorUpdatedAt?: number; parsedTurns?: { liveTurn: TurnTrace | null }; }
// Sharing progress must not redirect follow-ups, Stop, or completed history.
export const matchesTurnDestination = (turn: TurnTrace, issue: string | null) =>
	turn.issueId === issue && (!turn.issueStarts || (issue ? turn.issueStarts.has(issue) : !!turn.mainInputSeq));

export function isActorRunningInThreadScope({ events, activeIssueId, actorRunning, actorIssueId = null, actorUpdatedAt = 0, parsedTurns }: ScopedActorRunningInput): boolean {
	if (!actorRunning) return false;
	const normalizedActive = normalizeTraceIssueId(activeIssueId), liveTurn = parsedTurns ? parsedTurns.liveTurn : scanLiveTurn(events);
	if (liveTurn) return matchesTurnDestination(liveTurn, normalizedActive);
	if (normalizeTraceIssueId(actorIssueId) !== normalizedActive) return false;
	const last = events.at(-1)?.ts ?? 0;
	return Boolean(normalizedActive || !last || actorUpdatedAt > last + 5_000 || !getLatestLiveTurnIssueId(events));
}

// Progress may cover several conversations. Only the reply channel owns text.
export function scopeLiveTurn(turn: TurnTrace | null, issueId: string | null): TurnTrace | null {
	if (!turn) return null;
	if (!turn.issueStarts) return turn.issueId === issueId ? turn : null;
	const startedAt = issueId ? turn.issueStarts.get(issueId) : turn.mainInputSeq ? turn.startedAt : undefined;
	if (startedAt === undefined) return null;
	// A mid-turn question must not inherit tools from before it was picked up.
	const steps = startedAt === turn.startedAt ? turn.steps : turn.steps.filter(step => step.ts >= startedAt);
	return { ...turn, issueId, startedAt, steps, latestSummary: null, streamedTokens: "", narrations: undefined };
}

const INACTIVE_STATUSES = new Set([
	"idle", "completed", "done", "exited", "killed", "held", "paused", "closed",
	"error", "failed", "interrupted", "aborted", "cancelled", "canceled",
	"blocked", "stopped", "timeout", "timed_out",
	"cooldown", "at_capacity", "retrying", "backoff", "waiting", "queued",
]);

const STOPPED_STATUSES = new Set(["stopped", "interrupted", "aborted", "cancelled", "canceled", "killed"]);
export const isInactiveTurnStatus = (status: string | undefined | null): boolean => Boolean(status && INACTIVE_STATUSES.has(status.trim().toLowerCase()));
export const isStoppedTurnStatus = (status: string | undefined | null): boolean => Boolean(status && STOPPED_STATUSES.has(status.trim().toLowerCase()));

export const CLOCK_SKEW_MS = 2_000;

const liveTurnMemo = new WeakMap<readonly LiveEvent[], { len: number; value: TurnTrace | null }>();

export interface LiveTurnCursor { current: TurnTrace | null; turnSeq: number; seen: Set<number>; }

/** Share turn boundaries and metadata with the inbox without building tool output or history there. */
export function scanLiveTurn(events: readonly LiveEvent[], trace?: {
	includeWorklogNarrations?: boolean;
	startIndex?: number;
	cursor?: LiveTurnCursor;
	beforeTail?: (turn: TurnTrace, seq: number | undefined) => void;
	event: (turn: TurnTrace, ev: LiveEvent, index: number) => void;
	finish: (turn: TurnTrace, status: string, ts: number, index: number, byChanged: boolean, turnSeq: number) => void;
}): TurnTrace | null {
	if (!trace) {
		const hit = liveTurnMemo.get(events);
		if (hit && hit.len === events.length) return hit.value;
	}
	const cursor = trace?.cursor;
	let current = cursor?.current ? { ...cursor.current } : null, turnSeq = cursor?.turnSeq ?? 0;
	const seen = cursor?.seen ?? new Set<number>();
	for (let i = trace?.startIndex ?? 0; i < events.length; i++) {
		const ev = events[i]!, seq = ev.liveSeq;
		const changed = current && ev.turnId && current.turnId && ev.turnId !== current.turnId;
		if (!changed && typeof seq === "number" && seen.has(seq)) continue;
		if (current && !changed && i === events.length - 1 && (ev.kind === "token" || ev.kind === "thinking" || ev.kind === "tool_stdout")) {
			trace?.beforeTail?.(current, seq);
		}
		if (ev.kind === "status" && isInactiveTurnStatus(ev.text)) {
			if (!changed) { if (current) trace?.finish(current, ev.text!.trim(), ev.ts, i, false, turnSeq); current = null; seen.clear(); }
			continue;
		}
		if (ev.kind === "thinking" && !ev.text?.trim()) continue;
		if (ev.kind === "token" && (!ev.text || (ev.meta?.channel === "worklog" ? !trace?.includeWorklogNarrations : ev.meta?.internal === true))) continue;
		if (ev.kind === "tool_stdout") {
			if (!current || !ev.text) continue;
		} else if (ev.kind === "status" || ev.kind === "thinking" || ev.kind === "token" || ev.kind === "tool_start" || ev.kind === "tool_end") {
			if (current && changed) {
				trace?.finish(current, "completed", current.updatedAt, i, true, turnSeq);
				current = null; seen.clear();
			}
			if (!current) {
				current = {
					id: resolveTurnRowKey(ev.turnId, `live:${++turnSeq}:${ev.ts}`), turnId: ev.turnId, actorId: ev.actorId, issueId: null,
					live: true, status: "running", startedAt: ev.ts, updatedAt: ev.ts, steps: [], latestSummary: null, streamedTokens: "",
				};
			}
			if (!current.turnId && ev.turnId) { current.turnId = ev.turnId; current.id = resolveTurnRowKey(ev.turnId, current.id); }
			const ids = ev.meta?.issueIds;
			if (!ids || ev.meta?.channel !== "reply") current.issueId ??= extractLiveEventIssueId(ev);
			// The publisher repeats the growing set on every frame, including after ring eviction.
			if (Array.isArray(ids) && ids.length > (current.issueStarts?.size ?? 0)) {
				const starts = new Map(current.issueStarts);
				for (const id of ids) if (!starts.has(id)) starts.set(id, ev.ts);
				current.issueStarts = starts;
			}
			current.mainInputSeq = extractLiveEventMainInputSeq(ev) ?? current.mainInputSeq;
			if (ev.kind === "status") current.status = ev.text?.trim() || "running";
		} else continue;
		current.updatedAt = Math.max(current.updatedAt, ev.ts);
		if (typeof seq === "number") seen.add(seq);
		trace?.event(current, ev, i);
	}
	if (cursor) { cursor.current = current; cursor.turnSeq = turnSeq; }
	if (!trace) liveTurnMemo.set(events, { len: events.length, value: current });
	return current;
}

export function isStaleLiveTurn(liveTurn: TurnTrace, opts: ReconcileLiveTurnsOptions): boolean {
	if (opts.actorRunning) return false;
	const { awaitingReplySince, latestUserMessageTs = 0, latestAssistantMessageTs = 0, latestUserReadAt = 0 } = opts;
	return liveTurn.updatedAt < Math.max(awaitingReplySince ?? 0, latestUserMessageTs) - CLOCK_SKEW_MS ||
		(opts.actorRunning === false && (
			(latestAssistantMessageTs > 0 && latestAssistantMessageTs >= liveTurn.startedAt - CLOCK_SKEW_MS) ||
			(!awaitingReplySince && latestUserReadAt > 0 && latestUserReadAt >= latestUserMessageTs - CLOCK_SKEW_MS)
		));
}

export function findLatestMessageTimestamps(
	messages: ReadonlyArray<{ role?: string; pending?: boolean; createdAt?: number; receipt?: { readAt?: number | null } | null }>,
	extraAssistant?: ReadonlyArray<{ createdAt: number }>,
) {
	let latestUserMessageTs = 0, latestAssistantMessageTs = 0, latestUserReadAt = 0;
	for (const m of messages) {
		const ts = m.createdAt ?? 0;
		if (m.role === "user") {
			if (ts >= latestUserMessageTs) { latestUserMessageTs = ts; const r = m.receipt?.readAt; latestUserReadAt = r && r > 0 ? r : 0; }
		} else if (m.role !== "system" && !m.pending) latestAssistantMessageTs = Math.max(ts, latestAssistantMessageTs);
	}
	for (const m of extraAssistant ?? []) latestAssistantMessageTs = Math.max(m.createdAt, latestAssistantMessageTs);
	return { latestUserMessageTs, latestAssistantMessageTs, latestUserReadAt };
}
