// @vitest-environment jsdom
import type { OwnerRailProjection, WireActor, WireMessage } from "@/core/protocol/types.ts";
import { MainChatDispatchCapsule } from "@/features/chat/DispatchCapsule.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeOwnerRailItem } from "../helpers/owner-rail.ts";

const state = vi.hoisted(() => ({ rail: null as OwnerRailProjection | null, now: 0 }));
vi.mock(import("@/data/owner-rail.ts"), async original => ({ ...await original(), useOwnerRail: () => state.rail }));
vi.mock("@/ui/view-memory.ts", () => ({ useMinuteNow: () => state.now }));

const BASE = Date.UTC(2027, 0, 2, 12, 0, 0);
const message = (text: string, createdAt = BASE): WireMessage => ({
	id: `m-${createdAt}`, threadId: "main", role: "user", text, createdAt,
});
const worker = (id: string, issueId: string): WireActor => ({
	id, name: id, kind: "worker", status: "running", issueId, updatedAt: BASE,
} as WireActor);
const renderCapsule = (container: HTMLDivElement, actors: ReadonlyMap<string, WireActor>, messages: readonly WireMessage[], onOpenIssue = vi.fn()) => {
	const root = createRoot(container);
	act(() => root.render(<MainChatDispatchCapsule messages={messages} actors={actors} store={{} as never} onOpenIssue={onOpenIssue} />));
	return { root, onOpenIssue };
};

describe("MainChatDispatchCapsule", () => {
	let container: HTMLDivElement;
	let root: Root | undefined;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
		state.now = BASE + 65_000;
		state.rail = { pending: [], recent: [], counts: { pending: 0, pendingNeedsReply: 0, pendingUnread: 0, recent: 0, unread: 0, totalExposed: 0 } };
	});
	afterEach(() => {
		if (root) act(() => root!.unmount());
		root = undefined;
		container.remove();
	});

	it("shows a deterministic running capsule with worker count and elapsed time", () => {
		const issue = makeOwnerRailItem({ id: "I901", title: "整理发布演示", status: "doing", createdAt: BASE, updatedAt: BASE });
		state.rail = { ...state.rail!, pending: [issue], counts: { ...state.rail!.counts, pending: 1, totalExposed: 1 } };
		const rendered = renderCapsule(container, new Map([["w1", worker("w1", "I901")], ["w2", worker("w2", "I901")]]), [message("请派单")]);
		root = rendered.root;
		const capsule = container.querySelector<HTMLElement>("[data-main-chat-dispatch-capsule='I901']");
		expect(capsule?.textContent).toContain("整理发布演示");
		expect(capsule?.textContent).toContain("后台任务运行中 · 2 个");
		expect(capsule?.textContent).toContain("1m5s");
	});

	it("suppresses stale dispatches and explicit links to the same issue", () => {
		const issue = makeOwnerRailItem({ id: "I902", title: "旧工单", status: "doing", createdAt: BASE, updatedAt: BASE });
		state.rail = { ...state.rail!, pending: [issue], counts: { ...state.rail!.counts, pending: 1, totalExposed: 1 } };
		const stale = renderCapsule(container, new Map(), [message("刚才的新一轮", BASE + 10_000)]);
		root = stale.root;
		expect(container.querySelector("[data-main-chat-dispatch-capsule]")).toBeNull();
		act(() => root!.render(<MainChatDispatchCapsule messages={[message("派单"), message("详情见 I902", BASE + 2_000)]} actors={new Map()} store={{} as never} />));
		expect(container.querySelector("[data-main-chat-dispatch-capsule]")).toBeNull();
	});

	it("opens the matching issue and reflects completion after the rail moves to recent", () => {
		const issue = makeOwnerRailItem({ id: "I903", title: "验收结果", status: "doing", createdAt: BASE, updatedAt: BASE });
		state.rail = { ...state.rail!, pending: [issue], counts: { ...state.rail!.counts, pending: 1, totalExposed: 1 } };
		const onOpenIssue = vi.fn();
		const rendered = renderCapsule(container, new Map([["w1", worker("w1", "I903")]]), [message("派单")], onOpenIssue);
		root = rendered.root;
		act(() => container.querySelector<HTMLButtonElement>("[data-main-chat-dispatch-capsule='I903']")!.click());
		expect(onOpenIssue).toHaveBeenCalledWith("I903");
		state.rail = { ...state.rail!, pending: [], recent: [{ ...issue, status: "done", section: "recent" }], counts: { ...state.rail!.counts, pending: 0, recent: 1, totalExposed: 1 } };
		act(() => root!.render(<MainChatDispatchCapsule messages={[message("派单")]} actors={new Map()} store={{} as never} onOpenIssue={onOpenIssue} />));
		expect(container.querySelector("[data-main-chat-dispatch-capsule='I903']")?.textContent).toContain("已交付");
	});
});
