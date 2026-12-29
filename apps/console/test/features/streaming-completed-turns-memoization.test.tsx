// @vitest-environment jsdom
import type { LiveEvent, WireIssueDetail, WireMessage } from "@/core/protocol/types.ts";
import * as turnPresentation from "@/core/state/turn-presentation.ts";
import * as turnTrace from "@/core/state/turn-trace.ts";
import {
	attachHistoricalTurnTraces,
	extractMessageTurnTrace,
	filterParsedTurnsByIssue,
	parseLiveTurns,
	reconcileLiveTurns,
	type TurnTrace,
} from "@/core/state/turn-trace.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushMicrotasks } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const T0 = 1_760_000_000_000;

function makeTrackedHistoryMessage(
	id: string,
	createdAt: number,
	opts?: { issueId?: string | null; turnId?: string; stepCount?: number },
): { message: WireMessage; getStepsReads: () => number } {
	let stepsReads = 0;
	const rawSteps = Array.from({ length: opts?.stepCount ?? 2 }, (_, idx) => ({
		id: `${id}:tool:${idx}`,
		kind: "tool",
		toolName: "read_file",
		detail: `src/file-${idx}.ts`,
		ok: true,
		ts: createdAt - 1_000 + idx * 100,
		endTs: createdAt - 950 + idx * 100,
	}));
	const meta: Record<string, unknown> = {
		...(opts?.turnId ? { turnId: opts.turnId } : {}),
		durationMs: 1_200,
	};
	Object.defineProperty(meta, "steps", {
		enumerable: true,
		configurable: true,
		get() {
			stepsReads += 1;
			return rawSteps;
		},
	});
	const issueId = opts?.issueId ?? null;
	const message: WireMessage = {
		id,
		threadId: issueId ? `issue:${issueId}` : "main",
		issueId,
		role: "assistant",
		senderId: "root",
		senderName: "Leaf Agent",
		text: `Historical reply ${id}`,
		createdAt,
		meta,
	};
	return { message, getStepsReads: () => stepsReads };
}

describe("60 FPS live streaming preserves completedTurns identity and avoids re-parsing historical meta.steps", () => {
	let dom: DomHarness;

	beforeEach(() => {
		localStorage.clear();
		dom = createDomHarness();
	});

	afterEach(() => {
		dom.unmount();
		vi.restoreAllMocks();
	});

	it("preserves completedTurns array & element identity across streaming frames for both empty and multi-turn rings",
		() => {
		// 1. Empty completedTurns during single active streaming turn
		const singleTurnEvents: LiveEvent[] = [
			{ actorId: "root", turnId: "t-live", kind: "status", text: "running", ts: T0 },
		];
		const firstSingle = parseLiveTurns(singleTurnEvents);
		const firstSingleFiltered = filterParsedTurnsByIssue(firstSingle, null);
		const firstSingleReconciled = reconcileLiveTurns(firstSingleFiltered, { actorRunning: true });

		for (let f = 1; f <= 30; f += 1) {
			const frame = [
				...singleTurnEvents,
				{ actorId: "root", turnId: "t-live", kind: "thinking" as const, text: `frame-${f} `, ts: T0 + f * 16 },
			];
			const parsed = parseLiveTurns(frame);
			const filtered = filterParsedTurnsByIssue(parsed, null);
			const reconciled = reconcileLiveTurns(filtered, { actorRunning: true });
			expect(parsed.completedTurns).toBe(firstSingle.completedTurns);
			expect(filtered.completedTurns).toBe(firstSingleFiltered.completedTurns);
			expect(reconciled.completedTurns).toBe(firstSingleReconciled.completedTurns);
		}

		// 2. Non-empty completedTurns spanning multiple issue scopes + active live turn
		const completedPrefix: LiveEvent[] = [
			{ actorId: "root", turnId: "t-main-done", kind: "thinking", text: "main step", ts: T0 },
			{ actorId: "root", turnId: "t-main-done", kind: "status", text: "idle", ts: T0 + 100 },
			{ actorId: "root", turnId: "t-issue-done", kind: "tool_start", toolName: "read_file",
				text: "a.ts", meta: { issueId: "I5143" }, ts: T0 + 200 },
			{ actorId: "root", turnId: "t-issue-done", kind: "tool_end", toolName: "read_file", exitCode: 0,
				meta: { issueId: "I5143" }, ts: T0 + 300 },
			{ actorId: "root", turnId: "t-issue-done", kind: "status", text: "idle", meta: { issueId: "I5143" }, ts: T0 + 400 },
		];
		const liveTail: LiveEvent[] = [
			{ actorId: "root", turnId: "t-live-2", kind: "status", text: "running", meta: { issueId: "I5143" }, ts: T0 + 1_000 },
			{ actorId: "root", turnId: "t-live-2", kind: "tool_start", toolName: "bash", text: "npm test",
				meta: { callId: "c1", issueId: "I5143" }, ts: T0 + 1_016 },
		];

		const baseParsed = parseLiveTurns([...completedPrefix, ...liveTail]);
		const baseMain = filterParsedTurnsByIssue(baseParsed, null);
		const baseIssue = filterParsedTurnsByIssue(baseParsed, "I5143");
		expect(baseParsed.completedTurns).toHaveLength(2);
		expect(baseMain.completedTurns).toHaveLength(1);
		expect(baseIssue.completedTurns).toHaveLength(1);

		const growing = [...completedPrefix, ...liveTail];
		for (let f = 1; f <= 60; f += 1) {
			const kind = f % 3 === 0 ? "tool_stdout" : f % 3 === 1 ? "thinking" : "token";
			growing.push({
				actorId: "root",
				turnId: "t-live-2",
				kind,
				text: `chunk-${f}\n`,
				meta: { callId: "c1", issueId: "I5143" },
				ts: T0 + 1_016 + f * 16,
			});
			const snap = growing.slice();
			const parsed = parseLiveTurns(snap);
			const scopedMain = filterParsedTurnsByIssue(parsed, null);
			const scopedIssue = filterParsedTurnsByIssue(parsed, "I5143");
			const reconciledIssue = reconcileLiveTurns(scopedIssue, { actorRunning: true });

			expect(parsed.completedTurns).toBe(baseParsed.completedTurns);
			expect(parsed.completedTurns[0]).toBe(baseParsed.completedTurns[0]);
			expect(parsed.completedTurns[1]).toBe(baseParsed.completedTurns[1]);
			expect(scopedMain.completedTurns).toBe(baseMain.completedTurns);
			expect(scopedIssue.completedTurns).toBe(baseIssue.completedTurns);
			expect(reconciledIssue.completedTurns).toBe(baseIssue.completedTurns);
			expect(parsed.liveTurn?.turnId).toBe("t-live-2");
		}

		// 3. Completing the live turn cleanly appends a 3rd completed turn while keeping earlier turn refs
		growing.push({ actorId: "root", turnId: "t-live-2", kind: "tool_end", toolName: "bash",
			exitCode: 0, meta: { callId: "c1", issueId: "I5143" }, ts: T0 + 3_000 });
		growing.push({ actorId: "root", turnId: "t-live-2", kind: "status", text: "idle", meta: {
			issueId: "I5143" }, ts: T0 + 3_016 });
		const settled = parseLiveTurns(growing.slice());
		expect(settled.liveTurn).toBeNull();
		expect(settled.completedTurns).toHaveLength(3);
		expect(settled.completedTurns[0]).toBe(baseParsed.completedTurns[0]);
		expect(settled.completedTurns[1]).toBe(baseParsed.completedTurns[1]);
		expect(settled.completedTurns[2]!.turnId).toBe("t-live-2");

		// 4. Implicit turn completion via turnId change (without idle status) also stabilizes completedTurns &
		// isolates worklog narration mode
		const e0: LiveEvent = { actorId: "w1", turnId: "t1", kind: "thinking", text: "step 1", ts: T0 };
		const e1: LiveEvent = { actorId: "w1", turnId: "t2", kind: "token", text: "worklog A", meta: {
			channel: "worklog" }, ts: T0 + 100 };
		const e2: LiveEvent = { actorId: "w1", turnId: "t2", kind: "thinking", text: "step 2", ts: T0 + 116 };
		const e3: LiveEvent = { actorId: "w1", turnId: "t2", kind: "token", text: " worklog B", meta: {
			channel: "worklog" }, ts: T0 + 132 };
		const noNar1 = parseLiveTurns([e0, e1, e2]);
		const noNar2 = parseLiveTurns([e0, e1, e2, e3]);
		const withNar1 = parseLiveTurns([e0, e1, e2], { includeWorklogNarrations: true });
		const withNar2 = parseLiveTurns([e0, e1, e2, e3], { includeWorklogNarrations: true });
		expect(noNar1.completedTurns).toHaveLength(1);
		expect(noNar2.completedTurns).toBe(noNar1.completedTurns);
		expect(noNar2.liveTurn?.narrations).toBeUndefined();
		expect(withNar2.completedTurns).toBe(withNar1.completedTurns);
		expect(withNar2.liveTurn?.narrations?.[0]?.text).toBe("worklog A worklog B");
	});

	it("caches per-message extractMessageTurnTrace by message + meta reference and invalidates when meta changes", () => {
		const tracked = makeTrackedHistoryMessage("m-cache-1", T0 + 500, { turnId: "t-cache-1" });
		const first = extractMessageTurnTrace(tracked.message);
		const second = extractMessageTurnTrace(tracked.message);
		const clonedSameMeta = extractMessageTurnTrace({ ...tracked.message, seenAt: T0 + 900 });

		expect(first).not.toBeNull();
		expect(second).toBe(first);
		expect(clonedSameMeta).toBe(first);
		expect(tracked.getStepsReads()).toBe(1);

		// Calling attachHistoricalTurnTraces again with a different completedTurns array still reuses the cached
		// message trace
		const attachedA = attachHistoricalTurnTraces([tracked.message], []);
		const attachedB = attachHistoricalTurnTraces([tracked.message], []);
		expect(attachedA.byMessageId.get("m-cache-1")).toBe(first);
		expect(attachedB.byMessageId.get("m-cache-1")).toBe(first);
		expect(tracked.getStepsReads()).toBe(1);

		// Replacing meta invalidates cache and recomputes cleanly
		const updated = extractMessageTurnTrace({
			...tracked.message,
			meta: { turnId: "t-cache-1", durationMs: 2_500, steps: [{ id: "s-new", kind: "tool",
				toolName: "bash", detail: "echo hi", ok: true, ts: T0 + 600 }] },
		});
		expect(updated).not.toBe(first);
		expect(updated?.turnDurationMs).toBe(2_500);
		expect(updated?.steps).toHaveLength(1);
	});

	it(
		"keeps MessageList historical turnTrace identity and attachHistoricalTurnTraces / meta.steps " +
			"parse counts constant across 60 FPS streaming frames",
		() => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-i5143-msglist",
			serverTime: T0,
			actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: T0 + 10_000 }],
		}));

		const trackedMessages = Array.from({ length: 12 }, (_, idx) =>
			makeTrackedHistoryMessage(`hist-${idx}`, T0 - 20_000 + idx * 1_000, { turnId: `hist-turn-${idx}` }),
		);
		const messages: WireMessage[] = [
			...trackedMessages.map((t) => t.message),
			{ id: "inbox:99", seq: 99, threadId: "main", issueId: null, role: "user", senderId: "user",
				text: "Run tests", createdAt: T0 - 50 },
		];

		// Seed one completed turn + start active streaming turn in liveLane
		lane.push({ actorId: "root", turnId: "ring-done-1", kind: "thinking", text: "earlier turn", ts: T0 - 500 });
		lane.push({ actorId: "root", turnId: "ring-done-1", kind: "status", text: "idle", ts: T0 - 400 });
		lane.push({ actorId: "root", turnId: "ring-live-2", kind: "status", text: "running", meta: {
			mainInputSeq: 99 }, ts: T0 });
		lane.push({ actorId: "root", turnId: "ring-live-2", kind: "tool_start", toolName: "bash",
			text: "npm run test", meta: { callId: "c-live", mainInputSeq: 99 }, ts: T0 + 16 });
		lane.flushNow();

		const origAttach = turnTrace.attachHistoricalTurnTraces;
		const capturedMaps: ReadonlyMap<string, TurnTrace>[] = [];
		const attachSpy = vi.spyOn(turnTrace, "attachHistoricalTurnTraces").mockImplementation((...args) => {
			const res = origAttach(...args);
			capturedMaps.push(res.byMessageId);
			return res;
		});
		const presentationSpy = vi.spyOn(turnPresentation, "buildTurnPresentation");

		dom.render(
			<MessageList
				messages={messages}
				store={store}
				liveLane={lane}
				liveActorId="root"
				liveActorName="Leaf Agent"
				liveActorRunning={true}
				liveActorUpdatedAt={T0 + 10_000}
			/>,
		);

		const initialAttachCalls = attachSpy.mock.calls.length;
		const initialStepsReads = trackedMessages.map((t) => t.getStepsReads());
		const initialTraces = trackedMessages.map((t) => capturedMaps.at(-1)?.get(t.message.id));
		const initialHistoryPresentationCalls = presentationSpy.mock.calls.filter(([opts]) => !opts.live).length;
		const initialLivePresentationCalls = presentationSpy.mock.calls.filter(([opts]) => opts.live).length;
		expect(initialAttachCalls).toBe(1);
		expect(initialStepsReads.every((n) => n === 1)).toBe(true);
		expect(initialTraces.every((tr) => tr != null)).toBe(true);
		expect(initialHistoryPresentationCalls).toBeGreaterThan(0);
		expect(dom.container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

		// Stream 30 live frames (thinking / tool_stdout / token) while completedTurns is unchanged
		for (let f = 1; f <= 30; f += 1) {
			act(() => {
				const kind = f % 3 === 0 ? "tool_stdout" : f % 3 === 1 ? "thinking" : "token";
				lane.push({
					actorId: "root",
					turnId: "ring-live-2",
					kind,
					text: `stream-delta-${f}\n`,
					meta: { callId: "c-live", mainInputSeq: 99 },
					ts: T0 + 16 + f * 16,
				});
				lane.flushNow();
			});
		}

		expect(attachSpy.mock.calls.length).toBe(initialAttachCalls);
		expect(trackedMessages.map((t) => t.getStepsReads())).toEqual(initialStepsReads);
		// Historical visible rows did NOT cascade-rerender TurnTraceBlock on any streaming frame, while active live
		// tail DID update
		expect(presentationSpy.mock.calls.filter(([opts]) => !opts.live).length).toBe(initialHistoryPresentationCalls);
		expect(presentationSpy.mock.calls.filter(([opts]) => opts.live).length).toBeGreaterThan(initialLivePresentationCalls);
		// Historical turnTrace object identity never changed
		for (let i = 0; i < trackedMessages.length; i += 1) {
			expect(capturedMaps.at(-1)?.get(trackedMessages[i]!.message.id)).toBe(initialTraces[i]);
		}
		// Active live tail still renders & updates
		expect(dom.container.querySelector('[data-turn-trace="live"]')).not.toBeNull();
	});

	it("keeps IssueDetailPane (modal & 3-pane) free of per-frame historical meta.steps re-parsing during 60 FPS streaming",
		async () => {
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		const issue = makeIssue({ id: "I5143", title: "Streaming completedTurns memoization",
			status: "doing", state: "open", assigneeId: "root", updatedAt: T0 });
		store.hydrate(makeBootstrap({
			epoch: "ep-i5143-issue",
			serverTime: T0,
			actors: [{ id: "root", name: "Leaf Agent", kind: "root", status: "running", issueId: "I5143",
				updatedAt: T0 + 10_000 }],
			openIssues: [issue],
		}));

		const trackedReplies = Array.from({ length: 8 }, (_, idx) =>
			makeTrackedHistoryMessage(`reply-${idx}`, T0 - 15_000 + idx * 1_000, { issueId: "I5143",
				turnId: `reply-turn-${idx}` }),
		);
		const detail: WireIssueDetail = {
			...issue,
			body: "Issue body",
			replies: [
				...trackedReplies.map((t) => t.message),
				{ id: "reply-user-latest", threadId: "issue:I5143", issueId: "I5143", role: "user",
					senderId: "user", text: "Please check", createdAt: T0 - 50 },
			],
		};
		const fetchImpl = vi.fn(async () => jsonRes(detail)) as unknown as typeof fetch;

		lane.push({ actorId: "root", turnId: "issue-done-1", kind: "thinking", text: "done", meta: {
			issueId: "I5143" }, ts: T0 - 500 });
		lane.push({ actorId: "root", turnId: "issue-done-1", kind: "status", text: "idle", meta: {
			issueId: "I5143" }, ts: T0 - 400 });
		lane.push({ actorId: "root", turnId: "issue-live-2", kind: "status", text: "running", meta: {
			issueId: "I5143" }, ts: T0 });
		lane.push({ actorId: "root", turnId: "issue-live-2", kind: "thinking", text: "working", meta: {
			issueId: "I5143" }, ts: T0 + 16 });
		lane.flushNow();

		const attachSpy = vi.spyOn(turnTrace, "attachHistoricalTurnTraces");

		dom.render(
			<IssueDetailPane
				issueId="I5143"
				variant="modal"
				store={store}
				liveLane={lane}
				cache={new ColdCache()}
				fetchImpl={fetchImpl}
			/>,
		);
		await flushMicrotasks();

		const baselineAttachCalls = attachSpy.mock.calls.length;
		const baselineReads = trackedReplies.map((t) => t.getStepsReads());
		expect(baselineReads.every((n) => n === 1)).toBe(true);

		for (let f = 1; f <= 30; f += 1) {
			act(() => {
				lane.push({
					actorId: "root",
					turnId: "issue-live-2",
					kind: f % 2 === 0 ? "token" : "thinking",
					text: `modal-frame-${f} `,
					meta: { issueId: "I5143" },
					ts: T0 + 16 + f * 16,
				});
				lane.flushNow();
			});
		}

		expect(attachSpy.mock.calls.length).toBe(baselineAttachCalls);
		expect(trackedReplies.map((t) => t.getStepsReads())).toEqual(baselineReads);
		expect(dom.container.querySelector('[data-turn-trace="live"]')).not.toBeNull();

		// 3-pane workbench mode (variant="pane", effectiveShowReplies=false) should not even run
		// attachHistoricalTurnTraces on streaming frames
		attachSpy.mockClear();
		dom.render(
			<IssueDetailPane
				issueId="I5143"
				variant="pane"
				store={store}
				liveLane={lane}
				cache={new ColdCache()}
				fetchImpl={fetchImpl}
			/>,
		);
		await flushMicrotasks();
		for (let f = 31; f <= 50; f += 1) {
			act(() => {
				lane.push({
					actorId: "root",
					turnId: "issue-live-2",
					kind: "thinking",
					text: `pane-frame-${f} `,
					meta: { issueId: "I5143" },
					ts: T0 + 16 + f * 16,
				});
				lane.flushNow();
			});
		}
		expect(attachSpy.mock.calls.length).toBe(0);
	});
});
