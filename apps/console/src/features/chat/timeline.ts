import type { WireMessage } from "@/core/protocol/types.ts";
import { localDayStart } from "@/core/state/relative-time.ts";
import { extractMessageTurnId, resolveTurnRowKey, type TurnTrace } from "@/core/state/turn-trace.ts";
import { classifyMessageSource, effectiveMessageAt } from "@/data/sync-store.ts";

type TimelineItem =
	| { kind: "message"; key: string; at: number; msg: WireMessage; replyId?: string }
	| { kind: "notices"; key: string; at: number; msgs: WireMessage[] }
	| { kind: "trace"; key: string; at: number; trace: TurnTrace };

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
		out.push({ kind: "notices", key: `notices:${run[0]!.id}`, at: effectiveMessageAt(run[0]!), msgs: run });
		run = [];
	};
	const drainTracesBefore = (at: number, includeEqual = true) => {
		while (ti < traces.length && (traces[ti]!.at < at || (includeEqual && traces[ti]!.at === at))) {
			flush();
			const entry = traces[ti++]!, prev = out[out.length - 1];
			if (prev?.kind === "trace" && canMergeTraces(prev.trace, entry.trace)) {
				prev.trace = mergeAdjacentTraces(prev.trace, entry.trace);
			} else out.push({ kind: "trace", key: claimKey(entry.trace.turnId, `trace:${entry.trace.id}`), ...entry });
		}
	};
	for (const msg of messages) {
		const effectiveAt = effectiveMessageAt(msg);
		// A single acquire can claim several inputs at the trace's first millisecond.
		drainTracesBefore(effectiveAt, msg.role !== "user");
		const info = classifyMessageSource(msg);
		if (foldNotices && info.isSystemNotice && !msg.pending) {
			// Each folded group has a single date divider.
			if (run.length && localDayStart(effectiveMessageAt(run[0]!)) !== localDayStart(effectiveAt)) flush();
			run.push(msg);
			continue;
		}
		flush();
		const reply = info.role === "assistant" || info.role === "agent";
		const turnId = reply ? extractMessageTurnId(msg) ?? attachedTracesByMessageId?.get(msg.id)?.turnId : undefined;
		const replyId = reply && !msg.pending && msg.text.trim() ? msg.id : undefined;
		out.push({ kind: "message", key: claimKey(turnId, msg.id), at: effectiveAt, msg, replyId });
	}
	drainTracesBefore(Number.POSITIVE_INFINITY);
	flush();
	return out;
}
