// @vitest-environment jsdom
import type { BootstrapResponse, WireActor, WireMessage } from "@/core/protocol/types.ts";
import { LiveLaneStore } from "@/data/live-lane.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeBootstrap } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const T0 = 1_800_000_000_000;

function makeRoot(): WireActor {
	return { id: "root", name: "Leaf Agent", kind: "root", status: "running", updatedAt: T0 };
}

function makeReport(steps?: readonly Record<string, unknown>[], overrides: Partial<WireMessage> = {}): WireMessage {
	return {
		id: "inbox:trace-report",
		seq: 1_000_000_001,
		threadId: "main",
		role: "assistant",
		senderId: "root",
		senderName: "Leaf Agent",
		text: "已完成检查。",
		createdAt: T0 + 1_000,
		meta: { turnId: "master-turn", durationMs: 1_000, ...(steps ? { steps } : {}) },
		...overrides,
	};
}

describe("Master turn trace survives ctx post, completion, and reload", () => {
	let dom: DomHarness;

	beforeEach(() => { dom = createDomHarness(); });
	afterEach(() => { dom.unmount(); });

	it("keeps one folded trace attached to the owner report while live and after a fresh bootstrap", () => {
		const steps = [
			{ id: "step-read", kind: "tool", toolName: "read_file", detail: "README.md", text: "read_file: README.md", status: "done", ts: T0, endTs: T0 + 300 },
			{ id: "step-post", kind: "tool", toolName: "发送回复", text: "发送回复", status: "done", ts: T0 + 400, endTs: T0 + 500 },
		];
		const user: WireMessage = { id: "inbox:owner", seq: 1_000_000_000, threadId: "main", role: "user", senderId: "user", text: "请检查项目", createdAt: T0 - 500 };
		const root = makeRoot();
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		store.hydrate(makeBootstrap({ epoch: "trace-epoch", seq: 0, serverTime: T0, actors: [root], recentMessages: [user] }));

		// Before ctx post, only the live folded trace is visible.
		act(() => {
			lane.push({ actorId: "root", turnId: "master-turn", kind: "status", text: "running", ts: T0, meta: { mainInputSeq: user.seq } });
			lane.push({ actorId: "root", turnId: "master-turn", kind: "tool_start", toolName: "read_file", text: "README.md", ts: T0 + 100, meta: { callId: "step-read" } });
			lane.flushNow();
			dom.render(<MessageList messages={[user]} store={store} liveActorId="root" liveActorRunning liveLane={lane} />);
		});
		expect(dom.container.querySelectorAll('[data-turn-trace="live"]')).toHaveLength(1);

		// ctx post arrives before the root turn settles. The report row owns the
		// trace and does not leave a duplicate standalone trace behind.
		const report = makeReport();
		act(() => {
			store.applyAction({ seq: 2, op: "upsert", entityType: "message", entityId: report.id, payload: report });
			dom.render(<MessageList messages={store.getThreadMessages("main")} store={store} liveActorId="root" liveActorRunning liveLane={lane} />);
		});
		const attachedWhileRunning = dom.container.querySelector<HTMLElement>(`[data-message-id="${report.id}"] [data-turn-trace="history"]`);
		expect(attachedWhileRunning).not.toBeNull();
		expect(dom.container.querySelectorAll('[data-turn-trace]')).toHaveLength(1);
		expect(attachedWhileRunning?.getAttribute("data-turn-trace-expanded")).toBe("false");
		act(() => attachedWhileRunning?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click());
		expect(attachedWhileRunning?.querySelector("[data-turn-trace-steps]")?.textContent).toContain("README.md");

		// The completed root turn keeps the same report attachment.
		act(() => {
			lane.push({ actorId: "root", turnId: "master-turn", kind: "tool_end", toolName: "read_file", exitCode: 0, ts: T0 + 300, meta: { callId: "step-read" } });
			lane.push({ actorId: "root", turnId: "master-turn", kind: "status", text: "idle", ts: T0 + 1_100 });
			lane.flushNow();
			dom.render(<MessageList messages={store.getThreadMessages("main")} store={store} liveActorId="root" liveActorRunning={false} liveLane={lane} />);
		});
		expect(dom.container.querySelectorAll('[data-turn-trace="history"]')).toHaveLength(1);

		// The settled upsert replaces the unhydrated mid-turn report with the
		// durable three-step trace before the next turn starts.
		const settledReport = makeReport(steps);
		act(() => {
			store.applyAction({ seq: 3, op: "upsert", entityType: "message", entityId: settledReport.id, payload: settledReport });
			dom.render(<MessageList messages={store.getThreadMessages("main")} store={store} liveActorId="root" liveActorRunning={false} liveLane={lane} />);
		});
		expect(dom.container.querySelectorAll('[data-turn-trace="history"]')).toHaveLength(1);

		// A fresh bootstrap has no live lane at all. Persisted meta.steps alone
		// must still render the collapsed, expandable history trace.
		const refreshed = new SyncStore();
		const boot: BootstrapResponse = makeBootstrap({ epoch: "trace-epoch", seq: 3, serverTime: T0 + 2_000, actors: [{ ...root, status: "idle" }], recentMessages: [user, settledReport] });
		refreshed.hydrate(boot);
		const freshLane = new LiveLaneStore();
		const freshDom = createDomHarness();
		freshDom.render(<MessageList messages={refreshed.getThreadMessages("main")} store={refreshed} liveActorId="root" liveActorRunning={false} liveLane={freshLane} />);
		const afterReload = freshDom.container.querySelector<HTMLElement>(`[data-message-id="${report.id}"] [data-turn-trace="history"]`);
		expect(afterReload).not.toBeNull();
		expect(afterReload?.getAttribute("data-turn-trace-expanded")).toBe("false");
		expect(afterReload?.querySelector("[data-turn-trace-summary]")?.textContent).toContain("2 步");
		freshDom.unmount();
	});

	it("keeps a hydrated trace through slim SSE upserts without crossing sender, thread or turn boundaries", () => {
		const store = new SyncStore();
		const step = { kind: "tool", toolName: "read_file", ts: T0 };
		const report = makeReport([step]);
		store.hydrate(makeBootstrap({ seq: 0, recentMessages: [report] }));
		let seq = 0;
		const upsert = (payload: WireMessage) => {
			store.applyAction({ seq: ++seq, op: "upsert", entityType: "message", entityId: report.id, payload });
			return store.messages.get(report.id)?.meta;
		};
		for (const meta of [undefined, { steps: [] }, { turnId: "master-turn", steps: [] }, { turnId: "master-turn" }]) {
			expect(upsert({ ...report, meta })).toEqual(report.meta);
		}
		const updated = makeReport([step, { ...step, toolName: "post" }]);
		expect(upsert(updated)).toEqual(updated.meta);
		for (const other of [{ senderId: "worker" }, { threadId: "other" }, { meta: { turnId: "different" } }]) {
			upsert(report);
			expect(upsert({ ...report, meta: undefined, ...other })?.steps).toBeUndefined();
		}
	});

	it("partitions two unhydrated reports without stealing or duplicating live steps", () => {
		const user: WireMessage = { id: "inbox:owner-2", seq: 1_000_000_010, threadId: "main", role: "user", senderId: "user", text: "继续检查", createdAt: T0 - 500 };
		const root = makeRoot();
		const store = new SyncStore();
		const lane = new LiveLaneStore();
		store.hydrate(makeBootstrap({ epoch: "trace-epoch-2", seq: 0, serverTime: T0, actors: [root], recentMessages: [user] }));
		const first = makeReport(undefined, { id: "inbox:trace-report-1", createdAt: T0 + 1_200 });
		const second = makeReport(undefined, { id: "inbox:trace-report-2", createdAt: T0 + 2_000 });
		act(() => {
			store.applyAction({ seq: 1, op: "upsert", entityType: "message", entityId: first.id, payload: first });
			store.applyAction({ seq: 2, op: "upsert", entityType: "message", entityId: second.id, payload: second });
			lane.push({ actorId: "root", turnId: "master-turn", kind: "status", text: "running", ts: T0 });
			lane.push({ actorId: "root", turnId: "master-turn", kind: "tool_start", toolName: "read_file", text: "read", ts: T0 + 1_000, meta: { callId: "step-read" } });
			lane.push({ actorId: "root", turnId: "master-turn", kind: "tool_end", toolName: "read_file", exitCode: 0, ts: T0 + 1_100, meta: { callId: "step-read" } });
			lane.push({ actorId: "root", turnId: "master-turn", kind: "tool_start", toolName: "post_reply", text: "post", ts: T0 + 1_500, meta: { callId: "step-post" } });
			lane.push({ actorId: "root", turnId: "master-turn", kind: "tool_end", toolName: "post_reply", exitCode: 0, ts: T0 + 1_600, meta: { callId: "step-post" } });
			lane.push({ actorId: "root", turnId: "master-turn", kind: "tool_start", toolName: "delegate", text: "delegate", ts: T0 + 2_500, meta: { callId: "step-delegate" } });
			lane.flushNow();
			dom.render(<MessageList messages={store.getThreadMessages("main")} store={store} liveActorId="root" liveActorRunning liveLane={lane} />);
		});
		const firstTrace = dom.container.querySelector<HTMLElement>(`[data-message-id="${first.id}"] [data-turn-trace="history"]`);
		const secondTrace = dom.container.querySelector<HTMLElement>(`[data-message-id="${second.id}"] [data-turn-trace="history"]`);
		expect(firstTrace).not.toBeNull();
		expect(secondTrace).not.toBeNull();
		act(() => {
			firstTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
			secondTrace?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click();
		});
		const firstSteps = firstTrace?.querySelectorAll("[data-turn-trace-step]") ?? [];
		const secondSteps = secondTrace?.querySelectorAll("[data-turn-trace-step]") ?? [];
		expect(firstSteps).toHaveLength(1);
		expect(secondSteps).toHaveLength(1);
		const tail = dom.container.querySelector('[data-turn-trace="live"]');
		expect(tail).not.toBeNull();
		act(() => tail?.querySelector<HTMLButtonElement>("[data-turn-trace-toggle]")?.click());
		expect(tail?.querySelectorAll("[data-turn-trace-step]")).toHaveLength(1);
		act(() => { lane.settleActor("root", "completed"); lane.flushNow(); });
		expect(dom.container.querySelector('[data-turn-trace="live"]')).toBeNull();
		expect(firstTrace?.querySelectorAll("[data-turn-trace-step]")).toHaveLength(1);
		expect(secondTrace?.querySelectorAll("[data-turn-trace-step]")).toHaveLength(2);
		const firstStepText = firstSteps[0]?.textContent ?? "";
		const secondStepTexts = Array.from(secondTrace!.querySelectorAll("[data-turn-trace-step]"), step => step.textContent ?? "");
		expect(secondStepTexts).toHaveLength(2);
		expect(new Set(secondStepTexts).size).toBe(2);
		expect(secondStepTexts).not.toContain(firstStepText);
	});
});
