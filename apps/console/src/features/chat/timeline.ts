import type { WireMessage } from "@/core/protocol/types.ts";
import { localDayStart } from "@/core/state/relative-time.ts";
import { extractMessageTurnId, resolveTurnRowKey, type TurnTrace } from "@/core/state/turn-trace.ts";
import { classifyMessageSource, effectiveMessageAt } from "@/data/sync-store.ts";

type TimelineItem =
	| { kind: "message"; key: string; at: number; msg: WireMessage; replyId?: string }
	| { kind: "notices"; key: string; at: number; msgs: WireMessage[] }
	| { kind: "trace"; key: string; at: number; trace: TurnTrace };

const messageRows = new WeakMap<WireMessage, Extract<TimelineItem, { kind: "message" }>>();
type TraceRow = Extract<TimelineItem, { kind: "trace" }>;
const traceRows = new WeakMap<TurnTrace, TraceRow>();
const mergedRows = new WeakMap<TraceRow, WeakMap<TurnTrace, TraceRow>>();
const noticeRows = new WeakMap<WireMessage, Extract<TimelineItem, { kind: "notices" }>>();

function canMergeTraces(prev: TurnTrace, next: TurnTrace): boolean {
	const prevTurn = prev.turnId?.trim();
	const nextTurn = next.turnId?.trim();
	if (!prevTurn || !nextTurn || prevTurn !== nextTurn) return false;
	if ((prev.actorId || next.actorId) && prev.actorId !== next.actorId) return false;
	return prev.issueId === next.issueId;
}

function mergeAdjacentTraces(prev: TurnTrace, next: TurnTrace): TurnTrace {
	const seenStepIds = new Set(prev.steps.map(step => step.id));
	const mergedSteps = [...prev.steps];
	for (const step of next.steps) {
		// Dedupe replayed events by original step ID instead of fabricating rewritten IDs (Astra §4.4).
		if (seenStepIds.has(step.id)) continue;
		seenStepIds.add(step.id);
		mergedSteps.push(step);
	}
	const startedAt = prev.startedAt > 0 && next.startedAt > 0 ? Math.min(prev.startedAt, next.startedAt) : prev.startedAt || next.startedAt;
	const updatedAt = Math.max(prev.updatedAt, next.updatedAt);
	return {
		...prev, live: prev.live || next.live, status: next.status || prev.status, startedAt, updatedAt, steps: mergedSteps,
		latestSummary: next.latestSummary ?? prev.latestSummary, streamedTokens: next.streamedTokens || prev.streamedTokens,
	};
}

/** Interleave background traces chronologically and fold adjacent notices or matching traces. */
export function buildTimeline(
	messages: readonly WireMessage[],
	foldNotices = true,
	standaloneTraces: readonly TurnTrace[] = [],
	attachedTracesByMessageId?: ReadonlyMap<string, TurnTrace>,
	turnKeyAliases?: ReadonlyMap<string, string>,
): TimelineItem[] {
	const out: TimelineItem[] = [];
	const usedKeys = new Set<string>();
	const claimKey = (turnId: string | null | undefined, fallback: string): string => {
		const trimmed = turnId?.trim();
		const aliased = trimmed ? turnKeyAliases?.get(trimmed) : undefined;
		const preferred = aliased ?? resolveTurnRowKey(turnId, fallback);
		const key = usedKeys.has(preferred) ? fallback : preferred;
		usedKeys.add(key);
		return key;
	};
	const traces = standaloneTraces
		.map((trace) => ({ at: trace.startedAt || trace.updatedAt, trace }))
		.sort((a, b) => a.at - b.at);

	let ti = 0;
	let run: WireMessage[] = [];
	const flush = () => {
		if (run.length === 0) return;
		const first = run[0]!, cached = noticeRows.get(first);
		if (cached && cached.msgs.length === run.length && run.every((msg, i) => msg === cached.msgs[i])) out.push(cached);
		else {
			const row = { kind: "notices" as const, key: `notices:${first.id}`, at: effectiveMessageAt(first), msgs: run };
			noticeRows.set(first, row);
			out.push(row);
		}
		run = [];
	};
	const drainTracesBefore = (at: number, includeEqual = true) => {
		while (ti < traces.length && (traces[ti]!.at < at || (includeEqual && traces[ti]!.at === at))) {
			flush();
			const entry = traces[ti++]!, prev = out[out.length - 1];
			if (prev?.kind === "trace" && canMergeTraces(prev.trace, entry.trace)) {
				let merged = mergedRows.get(prev);
				if (!merged) mergedRows.set(prev, merged = new WeakMap());
				let row = merged.get(entry.trace);
				if (!row) merged.set(entry.trace, row = { ...prev, trace: mergeAdjacentTraces(prev.trace, entry.trace) });
				out[out.length - 1] = row;
			} else {
				const key = claimKey(entry.trace.turnId, `trace:${entry.trace.id}`), cached = traceRows.get(entry.trace);
				if (cached && cached.key === key && cached.at === entry.at) out.push(cached);
				else {
					const row = { kind: "trace" as const, key, ...entry };
					traceRows.set(entry.trace, row);
					out.push(row);
				}
			}
		}
	};
	for (const msg of messages) {
		const effectiveAt = effectiveMessageAt(msg);
		// A single acquire can claim several inputs at the trace's first millisecond.
		drainTracesBefore(effectiveAt, msg.role !== "user");
		const info = classifyMessageSource(msg);
		if (foldNotices && info.isSystemNotice && !msg.pending && msg.kind !== "issue_session_transition") {
			// Each folded group has a single date divider.
			if (run.length && localDayStart(effectiveMessageAt(run[0]!)) !== localDayStart(effectiveAt)) flush();
			run.push(msg);
			continue;
		}
		flush();
		const reply = info.role === "assistant" || info.role === "agent";
		const turnId = reply ? extractMessageTurnId(msg) ?? attachedTracesByMessageId?.get(msg.id)?.turnId : undefined;
		const replyId = reply && !msg.pending && msg.text.trim() ? msg.id : undefined;
		const key = claimKey(turnId, msg.id), cached = messageRows.get(msg);
		if (cached && cached.key === key && cached.at === effectiveAt && cached.replyId === replyId) out.push(cached);
		else {
			const row = { kind: "message" as const, key, at: effectiveAt, msg, replyId };
			messageRows.set(msg, row);
			out.push(row);
		}
	}
	drainTracesBefore(Number.POSITIVE_INFINITY);
	flush();
	return out;
}
