// @vitest-environment jsdom
import type { BootstrapResponse, LiveEvent, WireActor, WireIssueSummary, WireMessage } from "@/core/protocol/types.ts";
import { denoiseIssueHistory } from "@/core/state/issue-history.ts";
import { extractMessageTurnTrace, MAX_OUTPUT_CHARS, parseLiveTurns, type TurnTrace } from "@/core/state/turn-trace.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { mergeActorUpsert, SyncStore } from "@/data/sync-store.ts";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { TurnTraceBlock } from "@/ui/feedback/TurnTraceBlock.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const T0 = 1_700_000_000_000;

function actor(id: string, status: WireActor["status"], extra: Partial<WireActor> = {}): WireActor {
	return { id, name: id, kind: "worker", status, updatedAt: T0, ...extra };
}

function bootstrap(actors: WireActor[], issues: WireIssueSummary[] = []): BootstrapResponse {
	return {
		epoch: "ep-b23",
		minSeq: 1,
		seq: 10,
		serverTime: T0,
		build: "vnext-test",
		actors,
		openIssues: issues,
		issueDeps: [],
		recentMessages: [],
		unreadRepliesCount: 0,
	};
}

describe("WireActor.issueId sync-store normalization", () => {
	it("preserves issueId on status-only upserts, clears on explicit null, normalizes casing", () => {
		const store = new SyncStore();
		store.hydrate(bootstrap([actor("w1", "idle", { issueId: "I100" })]));
		expect(store.actors.get("w1")?.issueId).toBe("I100");

		store.applyAction({ seq: 11, op: "upsert", entityType: "actor", entityId: "w1", payload: actor("w1", "running") });
		expect(store.actors.get("w1")?.status).toBe("running");
		expect(store.actors.get("w1")?.issueId).toBe("I100");

		store.applyAction({ seq: 12, op: "upsert", entityType: "actor", entityId: "w1", payload: actor(
			"w1", "running", { issueId: null }) });
		expect(store.actors.get("w1")?.issueId).toBeNull();

		store.applyAction({ seq: 13, op: "upsert", entityType: "actor", entityId: "w1", payload: actor(
			"w1", "running", { issueId: " i200 " }) });
		expect(store.actors.get("w1")?.issueId).toBe("I200");

		store.applyAction({ seq: 14, op: "upsert", entityType: "actor", entityId: "w1", payload: actor("w1", "idle") });
		expect(store.actors.get("w1")?.issueId).toBe("I200");
	});

	it("mergeActorUpsert never invents an issueId key when neither side has one", () => {
		const merged = mergeActorUpsert(undefined, actor("w2", "idle"));
		expect("issueId" in merged).toBe(false);
	});
});

describe("right-pane ChatPane omits duplicate IssueLiveActivityBar (Astra v4)", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("does not mount duplicate IssueLiveActivityBar in ChatPane issue mode", () => {
		const issue: WireIssueSummary = {
			id: "I100",
			title: "Batch 2 issue",
			state: "doing",
			priority: 1,
			assigneeId: "w4",
			updatedAt: T0,
		} as WireIssueSummary;
		const store = new SyncStore();
		store.hydrate(bootstrap([actor("w1", "running", { issueId: "I100", name: "Alpha" })], [issue]));
		act(() => {
			root.render(<ChatPane store={store} issueId="I100" />);
		});
		expect(container.querySelector("[data-issue-live-activity]")).toBeNull();
	});
});

describe("left-pane changelog denoising", () => {
	it("collapses consecutive identical status entries and keeps distinct transitions in order", () => {
		const out = denoiseIssueHistory([
			{ id: "h1", kind: "created", actorId: "u", summary: "创建工单", ts: T0 },
			{ id: "h2", kind: "updated", actorId: "w1", summary: "更新工单 · 进行中", ts: T0 + 10 },
			{ id: "h3", kind: "updated", actorId: "w1", summary: "更新工单 ·  进行中 ", ts: T0 + 20 },
			{ id: "h4", kind: "updated", actorId: "w1", summary: "更新工单 · 进行中", ts: T0 + 30 },
			{ id: "h5", kind: "updated", actorId: "w1", summary: "更新工单 · 已完成", ts: T0 + 40 },
			{ id: "h6", kind: "updated", actorId: "w1", summary: "   ", ts: T0 + 50 },
			{ id: "h7", kind: "updated", actorId: "w1", summary: "更新工单 · 进行中", ts: T0 + 60 },
		]);
		expect(out.map((h) => h.id)).toEqual(["h1", "h2", "h5", "h7"]);
		expect(out[1]!.count).toBe(3);
		expect(out[1]!.ts).toBe(T0 + 30);
		expect(out[1]!.firstTs).toBe(T0 + 10);
		expect(out[2]!.count).toBe(1);
	});
});

describe("full tool args/output in turn traces", () => {
	const multilineArgs = "cat <<'EOF' > a.ts\nexport const a = 1;\n  indented();\nEOF";
	const bigOutput = Array.from({ length: 400 }, (_, i) => `line ${String(i).padStart(4,
		"0")} ${"x".repeat(20)}`).join("\n");

	it("preserves multiline tool args and 8–16 KB outputs; keeps latestSummary to one concise line", () => {
		expect(MAX_OUTPUT_CHARS).toBe(16_640);
		expect(MAX_OUTPUT_CHARS).toBeGreaterThan(16_384);
		expect(bigOutput.length).toBeGreaterThan(8_000);
		expect(bigOutput.length).toBeLessThan(MAX_OUTPUT_CHARS);
		const events: LiveEvent[] = [
			{ actorId: "agent1", turnId: "t1", kind: "tool_start", toolName: "bash", text: multilineArgs,
				meta: { callId: "c1" }, ts: T0 },
			{ actorId: "agent1", turnId: "t1", kind: "tool_end", toolName: "bash", text: bigOutput,
				exitCode: 0, meta: { callId: "c1" }, ts: T0 + 10 },
		];
		const { liveTurn } = parseLiveTurns(events);
		const step = liveTurn!.steps[0]!;
		expect(step.detail).toBe(multilineArgs);
		expect(step.output).toBe(bigOutput);
		expect(step.output!.length).toBeGreaterThan(600);
		expect(step.text).toBe("bash: cat <<'EOF' > a.ts");
		expect(liveTurn!.latestSummary).toBe("运行命令 · cat <<'EOF' > a.ts");
		expect(liveTurn!.latestSummary).not.toContain("\n");

		const longLine = `bash: ${"y".repeat(2_000)}`;
		const { liveTurn: longTurn } = parseLiveTurns([
			{ actorId: "agent1", turnId: "t2", kind: "tool_start", toolName: "bash", text: longLine, ts: T0 },
		]);
		expect(longTurn!.latestSummary!.length).toBeLessThanOrEqual(200);
		expect(longTurn!.steps[0]!.detail).toBe(longLine);
	});

	it("caps streamed stdout at MAX_OUTPUT_CHARS (not 600) and preserves persisted meta args/output", () => {
		const chunk = "z".repeat(5_000);
		const { liveTurn } = parseLiveTurns([
			{ actorId: "agent1", turnId: "t3", kind: "tool_start", toolName: "bash", text: "yes", meta: {
				callId: "c3" }, ts: T0 },
			...[1, 2, 3, 4].map((n) => ({ actorId: "agent1", turnId: "t3", kind: "tool_stdout" as const,
				text: chunk, meta: { callId: "c3" }, ts: T0 + n })),
		]);
		const out = liveTurn!.steps[0]!.output!;
		expect(out.length).toBe(MAX_OUTPUT_CHARS);
		expect(out).toContain("… 已省略中间刷屏输出，保留末尾关键日志 …");
		expect(out.endsWith(chunk)).toBe(true);

		const msg: WireMessage = {
			id: "m1",
			threadId: "main",
			role: "assistant",
			senderId: "agent1",
			text: "done",
			createdAt: T0,
			meta: {
				toolCalls: [
					{ tool: "edit", input: { file: "a.ts", patch: "- a\n+ b" }, output: bigOutput, ok: true },
					{ tool: "bash", detail: multilineArgs, output: "ok\n  indented" },
				],
			},
		};
		const trace = extractMessageTurnTrace(msg)!;
		expect(trace.steps[0]!.detail).toBe("--- a/a.ts\n+++ b/a.ts\n- a\n+ b");
		expect(trace.steps[0]!.output).toBe(bigOutput);
		expect(trace.steps[1]!.detail).toBe(multilineArgs);
		expect(trace.steps[1]!.output).toBe("ok\n  indented");
		expect(trace.latestSummary).toBe("运行命令 · cat <<'EOF' > a.ts");
	});
});

describe("3: TurnTraceBlock rendering", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	const output = Array.from({ length: 300 }, (_, i) => `out ${i}`).join("\n");
	const trace: TurnTrace = {
		id: "turn:bg",
		issueId: null,
		live: false,
		status: "completed",
		startedAt: T0,
		updatedAt: T0 + 100,
		latestSummary: "执行工具: bash: npm run build",
		streamedTokens: "",
		steps: [
			{ id: "s1", kind: "tool", toolName: "bash", text: "bash: npm run build",
				detail: "npm run build \\\n  --mode production", output, status: "done", ts: T0 },
			{ id: "s2", kind: "tool", toolName: "read", text: "read: a.ts", detail: "a.ts", status: "done", ts: T0 + 50 },
		],
	};

	it("background history turns stay collapsed with a clean inline-flex heading and no noisy preview", () => {
		act(() => {
			root.render(<TurnTraceBlock trace={trace} actorId="agent1" />);
		});
		const block = container.querySelector('[data-turn-trace="history"]')!;
		expect(block.getAttribute("data-turn-trace-expanded")).toBe("false");
		expect(container.querySelector("[data-turn-trace-steps]")).toBeNull();
		const toggle = block.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!;
		expect(toggle.className.split(/\s+/)).toContain("turn-process-trigger");
		expect(toggle.className.split(/\s+/)).not.toContain("w-full");
		expect(toggle.textContent).toContain("2 步");
		expect(toggle.textContent).not.toContain("npm run build");
		expect(toggle.querySelector(".font-mono")).toBeNull();
	});

	it(
		"2-level progressive disclosure: Level 1 shows summary rows without <pre>, clicking a step " +
			"reveals unified detail/output with whole-line truncation and zero nested scrollbars",
		() => {
		act(() => {
			root.render(<TurnTraceBlock trace={trace} actorId="agent1" open onToggle={() => {}} />);
		});
		const rootEl = container.querySelector('[data-turn-trace="history"]')!;
		expect(rootEl.hasAttribute("data-touch-compact")).toBe(true);

		const stepsWrap = container.querySelector<HTMLElement>("[data-turn-trace-steps]")!;
		expect(stepsWrap.className).toContain("turn-process-timeline");
		expect(stepsWrap.className).not.toContain("bg-well/50");
		const list = stepsWrap.querySelector("ol")!;
		expect(list.className).not.toContain("max-h-[420px]");
		expect(list.className).not.toContain("overflow-y-auto");

		// Level 1: compact summary rows only, zero <pre> auto-expanded
		expect(container.querySelector("pre")).toBeNull();
		expect(container.querySelector("[data-turn-trace-tool-detail]")).toBeNull();
		expect(container.querySelector("[data-turn-trace-output]")).toBeNull();
		const verbs = Array.from(container.querySelectorAll("[data-turn-trace-tool-name]")).map((el) => el.textContent);
		const targets = Array.from(container.querySelectorAll("[data-turn-trace-tool-target]")).map((el) => el.textContent);
		expect(verbs).toEqual(["运行命令", "读取文件"]);
		expect(targets).toEqual(["npm run build \\", "a.ts"]);

		// Level 2: click step 1 row to reveal unified detail + output card
		const stepToggles = container.querySelectorAll<HTMLButtonElement>("[data-turn-trace-step-toggle]");
		expect(stepToggles.length).toBe(2);
		act(() => {
			stepToggles[0]!.click();
		});
		const blockDetail = container.querySelector<HTMLElement>('[data-turn-trace-tool-detail="block"]')!;
		expect(blockDetail.textContent).toBe("$ npm run build \\\n  --mode production");
		expect(blockDetail.className).not.toContain("max-h-64");
		expect(blockDetail.className).not.toContain("overflow-y-auto");
		expect(blockDetail.className).toContain("whitespace-pre-wrap");

		const out = container.querySelector<HTMLElement>("[data-turn-trace-output]")!;
		expect(out.tagName).toBe("PRE");
		expect(out.className).not.toContain("max-h-64");
		expect(out.className).not.toContain("overflow-y-auto");
		expect(out.textContent!.split("\n")).toHaveLength(16);
		const expandBtn = container.querySelector<HTMLButtonElement>('[data-turn-trace-expand-lines="output"]')!;
		expect(expandBtn.textContent).toContain("展开全部 (共 300 行)");

		act(() => {
			expandBtn.click();
		});
		expect(container.querySelector<HTMLElement>("[data-turn-trace-output]")!.textContent).toBe(output);
		expect(expandBtn.textContent).toBe("收起");
		expect(container.querySelector("[data-turn-trace-copy]")?.textContent).toContain("复制");

		// Click step 2 to reveal its detail
		act(() => {
			stepToggles[1]!.click();
		});
		const details = Array.from(container.querySelectorAll("[data-turn-trace-tool-detail]")).map((el) => el.textContent);
		expect(details).toContain("a.ts");
	});

	it("TurnTraceBlock renders expanded multi-step output with zero nested scrollbars or pixel max-h clipping", () => {
		act(() => {
			root.render(<TurnTraceBlock trace={trace} actorId="agent1" />);
		});
		const toggle = container.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")!;
		act(() => {
			toggle.click();
		});
		const stepToggle = container.querySelector<HTMLButtonElement>("[data-turn-trace-step-toggle]");
		if (stepToggle) {
			act(() => {
				stepToggle.click();
			});
		}
		const elements = [container, ...Array.from(container.querySelectorAll<HTMLElement>("*"))];
		for (const el of elements) {
			const tokens = (typeof el.className === "string" ? el.className : "").split(/\s+/);
			expect(tokens).not.toContain("max-h-[420px]");
			expect(tokens).not.toContain("max-h-64");
			expect(tokens).not.toContain("max-h-48");
			expect(tokens).not.toContain("overflow-y-auto");
			expect(el.style.overflowY).not.toBe("auto");
			expect(el.style.maxHeight).toBe("");
		}
	});
});

describe("Review fixes: snake_case actor.issue_id", () => {
	function snake(id: string, status: WireActor["status"], issue_id: string | null | undefined,
		extra: Partial<WireActor> = {}): WireActor {
		const a = actor(id, status, extra) as WireActor & { issue_id?: string | null };
		if (issue_id !== undefined) a.issue_id = issue_id;
		return a;
	}

	it("reads issue_id on bootstrap and normalizes lowercase", () => {
		const store = new SyncStore();
		store.hydrate(bootstrap([snake("w1", "running", " i300 "), snake("w2", "running", "I301")]));
		expect(store.actors.get("w1")?.issueId).toBe("I300");
		expect(store.actors.get("w2")?.issueId).toBe("I301");
		expect("issue_id" in store.actors.get("w1")!).toBe(false);
	});

	it("applies issue_id on upsert, keeps it on omission, clears it on explicit null", () => {
		const store = new SyncStore();
		store.hydrate(bootstrap([actor("w1", "idle")]));
		store.applyAction({ seq: 11, op: "upsert", entityType: "actor", entityId: "w1", payload: snake(
			"w1", "running", "i400") });
		expect(store.actors.get("w1")?.issueId).toBe("I400");

		store.applyAction({ seq: 12, op: "upsert", entityType: "actor", entityId: "w1", payload: actor("w1", "running") });
		expect(store.actors.get("w1")?.issueId).toBe("I400");

		store.applyAction({ seq: 13, op: "upsert", entityType: "actor", entityId: "w1", payload: snake(
			"w1", "running", null) });
		expect(store.actors.get("w1")?.issueId).toBeNull();
	});

	it("mergeActorUpsert: issue_id null clears prev.issueId; camelCase wins over snake_case", () => {
		const prev = actor("w1", "running", { issueId: "I500" });
		expect(mergeActorUpsert(prev, snake("w1", "running", null)).issueId).toBeNull();
		expect(mergeActorUpsert(prev, snake("w1", "running", "i501")).issueId).toBe("I501");
		expect(mergeActorUpsert(prev, snake("w1", "running", "I999", { issueId: "I502" })).issueId).toBe("I502");
		expect(mergeActorUpsert(undefined, snake("w1", "running", "i600")).issueId).toBe("I600");
	});
});

describe("Review fixes: denoiseIssueHistory meta + skipped blanks", () => {
	it("never merges consecutive entries with different meta; key order is irrelevant", () => {
		const out = denoiseIssueHistory([
			{ id: "h1", kind: "updated", actorId: "w1", summary: "更新工单", ts: T0, meta: { assigneeId: "a", priority: 1 } },
			{ id: "h2", kind: "updated", actorId: "w1", summary: "更新工单", ts: T0 + 1, meta: { priority: 1, assigneeId: "a" } },
			{ id: "h3", kind: "updated", actorId: "w1", summary: "更新工单", ts: T0 + 2, meta: { assigneeId: "b", priority: 1 } },
			{ id: "h4", kind: "updated", actorId: "w1", summary: "更新工单", ts: T0 + 3, meta: { status: "done" } },
			{ id: "h5", kind: "updated", actorId: "w1", summary: "更新工单", ts: T0 + 4 },
		]);
		expect(out.map((h) => [h.id, h.count])).toEqual([
			["h1", 2],
			["h3", 1],
			["h4", 1],
			["h5", 1],
		]);
	});

	it("a skipped blank-summary entry breaks adjacency", () => {
		const out = denoiseIssueHistory([
			{ id: "h1", kind: "updated", actorId: "w1", summary: "进行中", ts: T0 },
			{ id: "h2", kind: "updated", actorId: "w1", summary: "  ", ts: T0 + 1 },
			{ id: "h3", kind: "updated", actorId: "w1", summary: "进行中", ts: T0 + 2 },
		]);
		expect(out.map((h) => [h.id, h.count])).toEqual([
			["h1", 1],
			["h3", 1],
		]);
	});
});

describe("Review fixes: IssueDetailPane renders denoised ×N history", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("shows a ×3 badge for a repeated run and keeps the timestamp right-aligned via ml-auto", async () => {
		const issue = { id: "I700", title: "历史去噪", state: "doing", priority: 1, assigneeId: "w1",
			updatedAt: T0 } as WireIssueSummary;
		const store = new SyncStore();
		store.hydrate(bootstrap([actor("w1", "running", { name: "Alpha" })], [issue]));
		const detail = {
			id: "I700",
			title: "历史去噪",
			body: "正文",
			state: "doing",
			priority: 1,
			assigneeId: "w1",
			updatedAt: T0,
			history: [
				{ id: "h1", kind: "created", actorId: "w1", summary: "创建工单", ts: T0 },
				{ id: "h2", kind: "updated", actorId: "w1", summary: "更新工单 · 进行中", ts: T0 + 60_000 },
				{ id: "h3", kind: "updated", actorId: "w1", summary: "更新工单 · 进行中", ts: T0 + 120_000 },
				{ id: "h4", kind: "updated", actorId: "w1", summary: "更新工单 · 进行中", ts: T0 + 180_000 },
			],
		};
		const fetchImpl: typeof fetch = vi.fn(
			async () => new Response(JSON.stringify(detail), { status: 200, headers: { "content-type": "application/json" } }),
		);
		await act(async () => {
			root.render(<IssueDetailPane issueId="I700" store={store} cache={new ColdCache()} fetchImpl={fetchImpl} />);
			await Promise.resolve();
			await Promise.resolve();
		});
		const rows = container.querySelectorAll("[data-issue-history-item]");
		expect(rows.length).toBe(2);
		const repeated = container.querySelector('[data-issue-history-count="3"]');
		expect(repeated).not.toBeNull();
		expect(repeated!.querySelector("[data-issue-history-repeat]")?.textContent).toBe("×3");
		expect(repeated!.querySelector(".flex-1")).toBeNull();
		expect(repeated!.querySelector(".ml-auto")).not.toBeNull();
	});
});

describe("Review fixes: turn-trace args/output and meta.steps", () => {
	it("pretty-prints full object args (path + content siblings) up to 32 KB instead of a bare path", () => {
		const content = "x".repeat(20_000);
		const msg: WireMessage = {
			id: "m2",
			threadId: "main",
			role: "assistant",
			senderId: "agent1",
			text: "done",
			createdAt: T0,
			meta: {
				toolCalls: [
					{ tool: "write", input: { path: "a.ts", content } },
					{ tool: "edit", input: { filePath: "b.ts", old_string: "a", new_string: "b" } },
					{ tool: "read", input: { path: "c.ts" } },
				],
			},
		};
		const trace = extractMessageTurnTrace(msg)!;
		const writeDetail = trace.steps[0]!.detail!;
		expect(writeDetail).toContain("--- a/a.ts\n+++ b/a.ts");
		expect(writeDetail).toContain(content);
		expect(writeDetail.endsWith("…")).toBe(false);
		expect(trace.steps[1]!.detail).toContain("--- a/b.ts\n+++ b/b.ts");
		expect(trace.steps[1]!.detail).toContain("-a\n+b");
		expect(trace.steps[2]!.detail).toBe("c.ts");
	});

	it("parses persisted WireMessage.meta.steps", () => {
		const msg: WireMessage = {
			id: "m3",
			threadId: "main",
			role: "assistant",
			senderId: "agent1",
			text: "done",
			createdAt: T0,
			meta: { steps: [{ tool: "bash", detail: "ctx ps\n  --all", output: "PID 1" }] },
		};
		const trace = extractMessageTurnTrace(msg)!;
		expect(trace.steps).toHaveLength(1);
		expect(trace.steps[0]!.kind).toBe("tool");
		expect(trace.steps[0]!.detail).toBe("ctx ps\n  --all");
		expect(trace.steps[0]!.output).toBe("PID 1");
	});

	it("keeps the backend truncation marker that follows a full 16 KB output", () => {
		const marker = "\n…[truncated: 2048 of 18432 bytes omitted]";
		const body = "y".repeat(16_384);
		const { liveTurn } = parseLiveTurns([
			{ actorId: "agent1", turnId: "t9", kind: "tool_start", toolName: "bash", text: "yes", meta: {
				callId: "c9" }, ts: T0 },
			{ actorId: "agent1", turnId: "t9", kind: "tool_stdout", text: body + marker, meta: { callId: "c9" }, ts: T0 + 1 },
		]);
		expect(liveTurn!.steps[0]!.output).toBe(body + marker);
	});
});

describe("Review fixes: detail-less ToolStepBody keeps step.text", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("renders the full legacy `bash: ctx ps` text when no detail/output is present", () => {
		const trace: TurnTrace = {
			id: "turn:legacy",
			issueId: null,
			live: false,
			status: "completed",
			startedAt: T0,
			updatedAt: T0,
			latestSummary: "执行工具: bash: ctx ps",
			streamedTokens: "",
			steps: [
				{ id: "s1", kind: "tool", toolName: "bash", text: "bash: ctx ps", status: "done", ts: T0 },
				{ id: "s2", kind: "tool", toolName: "read", text: "read: x", output: "file body", status: "done", ts: T0 + 1 },
			],
		};
		act(() => {
			root.render(<TurnTraceBlock trace={trace} actorId="agent1" open onToggle={() => {}} />);
		});
		const names = Array.from(container.querySelectorAll("[data-turn-trace-tool-name]")).map((el) => el.textContent);
		const targets = Array.from(container.querySelectorAll("[data-turn-trace-tool-target]")).map((el) => el.textContent);
		expect(names).toEqual(["运行命令", "读取文件"]);
		expect(targets).toEqual(["ctx ps", "x"]);
	});
});
