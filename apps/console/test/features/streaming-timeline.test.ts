import { expect, it } from "vitest";
import type { LiveEvent, WireMessage } from "@/core/protocol/types.ts";
import { attachHistoricalTurnTraces, parseLiveTurns } from "@/core/state/turn-trace.ts";
import { buildTimeline } from "@/features/chat/timeline.ts";

it("reuses every historical message, completed trace and standalone row through 120 replayed streaming frames", () => {
	const messages = Array.from({ length: 400 }, (_, i): WireMessage => ({
		id: `m-${i}`, threadId: "main", senderId: "root", role: "assistant", text: "reply", createdAt: 10 * i + 4,
		meta: { turnId: `done-${i}` },
	}));
	const history: LiveEvent[] = [];
	for (let i = 0; i < 63; i++) {
		const base = { actorId: "root", turnId: i === 62 ? "standalone" : `done-${i}` };
		history.push(
			{ ...base, kind: "tool_start", toolName: "read", text: "file", ts: 10 * i + 1 },
			{ ...base, kind: "tool_end", text: "result", ts: 10 * i + 2 },
			{ ...base, kind: "status", text: "idle", ts: 10 * i + 3 },
		);
	}
	const frame = (i: number) => {
		// A replay can replace every event object, even when only the live tail changed.
		const ring: LiveEvent[] = history.map(event => ({ ...event }));
		ring.push({ actorId: "root", turnId: "active", kind: "thinking", text: `delta-${i}`, ts: 5000 + i });
		const parsed = parseLiveTurns(ring);
		const attached = attachHistoricalTurnTraces(messages, parsed.completedTurns);
		const rows = buildTimeline(messages, true, attached.standaloneTraces, attached.byMessageId);
		return { ...parsed, ...attached, rows };
	};
	const first = frame(0);
	expect(first.completedTurns).toHaveLength(63);
	expect(first.byMessageId.size).toBe(62);
	expect(first.rows).toHaveLength(401);
	let traces = 0, rows = 0;
	for (let i = 1; i <= 120; i++) {
		const next = frame(i);
		if (next.completedTurns.every((turn, j) => turn === first.completedTurns[j]) &&
			[...next.byMessageId].every(([id, trace]) => trace === first.byMessageId.get(id))) traces++;
		if (next.rows.every((row, j) => row === first.rows[j])) rows++;
		expect(next.liveTurn?.steps[0]?.text).toBe(`delta-${i}`);
	}
	expect({ traces, rows }).toEqual({ traces: 120, rows: 120 });
	history[1]!.text = "corrected";
	const changed = frame(121);
	expect(changed.byMessageId.get("m-0")?.steps[0]?.output).toBe("corrected");
	expect(first.byMessageId.get("m-0")?.steps[0]?.output).toBe("result");
	expect(changed.completedTurns[1]).toBe(first.completedTurns[1]);
	history.splice(0, 3);
	expect(frame(122).completedTurns[0]).toBe(first.completedTurns[1]);
});

it("preserves split reports and merged rows without modifying earlier snapshots or freezing aliases", () => {
	const base = { actorId: "root", turnId: "split" };
	const turn = parseLiveTurns([
		{ ...base, kind: "tool_start", text: "a", ts: 1 },
		{ ...base, kind: "tool_start", text: "b", ts: 3 },
		{ ...base, kind: "status", text: "idle", ts: 5 },
	]).completedTurns[0]!;
	const report: WireMessage = { id: "one", role: "assistant", threadId: "main", text: "first", createdAt: 2, meta: base };
	const reports = [report, { ...report, id: "two", createdAt: 4 }];
	const attach = () => attachHistoricalTurnTraces(reports, [turn]).byMessageId;
	const first = attach();
	expect(first.get("one")?.steps).toEqual(turn.steps.slice(0, 1));
	expect(attach().get("one")).toBe(first.get("one"));
	expect(attach().get("two")).toBe(first.get("two"));
	const aliases = new Map<string, string>();
	const timeline = () => buildTimeline(reports, true, [], first, aliases);
	const before = timeline();
	aliases.set("split", "new-key");
	expect(timeline()[0]?.key).toBe("new-key");
	expect(before[0]?.key).toBe("turn:split");

	const parts = [...first.values()];
	const single = buildTimeline([], true, parts.slice(0, 1))[0]!;
	const merged = buildTimeline([], true, parts)[0]!;
	expect(buildTimeline([], true, parts)[0]).toBe(merged);
	expect(merged.kind === "trace" && merged.trace.steps).toHaveLength(2);
	expect(single.kind === "trace" && single.trace.steps).toHaveLength(1);
});
