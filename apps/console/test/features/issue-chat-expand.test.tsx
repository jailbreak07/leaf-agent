// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { ChatHeaderBar } from "@/features/chat/ChatHeaderBar.tsx";
import { ChatPane } from "@/features/chat/ChatPane.tsx";
import { IssueSessionPill } from "@/features/chat/IssueSessionPill.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { makeIssue, makeStore } from "../helpers/fixtures.ts";

const fetchStub = vi.fn(async () => new Response(JSON.stringify({ id: "I101", title: "Demo issue", body: "Detail body", replies: [] }), {
	status: 200,
	headers: { "content-type": "application/json" },
})) as unknown as typeof fetch;

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	resetReadingMemory(true);
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	sessionStorage.clear();
	resetReadingMemory(true);
});

function renderIssueWorkbench(viewportWidth: number, selectedIssueId: string | null = "I101") {
	const i101 = makeIssue({ id: "I101", title: "Issue conversation expand regression", state: "doing", status: "doing" });
	const i102 = makeIssue({ id: "I102", title: "Second issue", state: "doing", status: "doing" });
	const store = makeStore({ openIssues: [i101, i102] });
	const cache = new ColdCache();
	const makeEl = (issueId: string | null) => (
		<WorkbenchShell
			store={store}
			viewportWidth={viewportWidth}
			selectedIssueId={issueId}
			issueDetailPanel={(ctx) => ctx.selectedIssueId ? (
				<IssueDetailPane issueId={ctx.selectedIssueId} store={store} cache={cache} fetchImpl={fetchStub} />
			) : null}
			standaloneMainChatPanel={() => (
				<ChatPane store={store} cache={cache} fetchImpl={fetchStub} selectedIssue={null} issueId={null} title="主对话" centered />
			)}
			chatPanel={(ctx) => (
				<ChatPane
					store={store}
					cache={cache}
					fetchImpl={fetchStub}
					selectedIssue={ctx.selectedIssue ?? null}
					issueId={ctx.selectedIssueId}
					title="主对话"
					minimalHeader
					dockedTabs
					centered={ctx.chatExpanded}
					mobileMode={ctx.isMobile}
					onMobileSegmentChange={ctx.setMobileSegment}
					onMobileBack={ctx.mobileBackToInbox}
					onCollapseDock={ctx.onCollapseDock}
					onExpand={ctx.onToggleChatExpand}
					expanded={ctx.chatExpanded}
					headerTrailing={ctx.collaborationTrigger}
				/>
			)}
		/>
	);
	const rendered = render(makeEl(selectedIssueId));
	return { ...rendered, selectIssue: (nextId: string | null) => rendered.rerender(makeEl(nextId)) };
}

describe("Issue conversation expand / maximize toggle", () => {
	it("toggles issue chat fullscreen with Esc parity, preserves rail state, and coexists with stage fullscreen", () => {
		const { container, selectIssue } = renderIssueWorkbench(1440, "I101");
		const shell = container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const main = container.querySelector<HTMLElement>('[data-pane="main"]')!;
		const expandBtn = () => container.querySelector<HTMLButtonElement>("[data-chat-expand]")!;

		expect(shell.dataset.chatMode).toBe("dock");
		expect(shell.dataset.railFolded).toBe("false");
		expect(expandBtn()).not.toBeNull();
		expect(expandBtn().getAttribute("aria-label")).toBe("全屏展开对话");
		expect(container.querySelector("[data-chat-dock-resizer]")).not.toBeNull();

		// Click expand -> full width centered chat beside rail, main hidden, chat resizer hidden
		act(() => expandBtn().click());
		expect(shell.dataset.chatMode).toBe("full");
		expect(shell.dataset.railFolded).toBe("false");
		expect(main.classList.contains("hidden")).toBe(true);
		expect(main.getAttribute("aria-hidden")).toBe("true");
		expect(container.querySelector("[data-chat-dock-resizer]")).toBeNull();
		expect(container.querySelector<HTMLElement>("[data-chat-pane]")?.dataset.chatCentered).toBe("true");
		expect(container.querySelector("[data-chat-full-issue-id]")?.textContent).toBe("I101");
		expect(container.querySelector("[data-chat-full-title]")?.textContent).toBe("Issue conversation expand regression");
		expect(expandBtn().getAttribute("aria-label")).toBe("还原分栏");
		expect(expandBtn().getAttribute("aria-pressed")).toBe("true");

		// Esc inside editable textarea blurs first, second Esc restores docked split view
		const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
		act(() => textarea.focus());
		expect(document.activeElement).toBe(textarea);
		act(() => {
			textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(shell.dataset.chatMode).toBe("full");
		expect(document.activeElement).not.toBe(textarea);

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(shell.dataset.chatMode).toBe("dock");
		expect(main.classList.contains("hidden")).toBe(false);
		expect(container.querySelector("[data-chat-dock-resizer]")).not.toBeNull();

		// Switching issues exits expanded chat cleanly
		act(() => expandBtn().click());
		expect(shell.dataset.chatMode).toBe("full");
		act(() => selectIssue("I102"));
		expect(shell.dataset.chatMode).toBe("dock");
		expect(main.classList.contains("hidden")).toBe(false);

		// Stage fullscreen remains intact
		act(() => container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!.click());
		expect(shell.dataset.chatMode).toBe("collapsed");
		act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
		expect(shell.dataset.chatMode).toBe("dock");
	});

	it("omits expand toggle in standalone main chat, narrow overlay desktop, and mobile views", () => {
		const standalone = renderIssueWorkbench(1440, null);
		expect(standalone.container.querySelector("[data-chat-expand]")).toBeNull();
		standalone.unmount();

		const overlay = renderIssueWorkbench(780, "I101");
		expect(overlay.container.querySelector("[data-chat-expand]")).toBeNull();
		overlay.unmount();

		const mobile = renderIssueWorkbench(390, "I101");
		expect(mobile.container.querySelector("[data-chat-expand]")).toBeNull();
		mobile.unmount();
	});

	it("keeps docked issue header with IssueSessionPill + expand + collapse shrink-safe", () => {
		const onExpand = vi.fn();
		const onCollapse = vi.fn();
		const { container } = render(
			<ChatHeaderBar
				minimalHeader
				hasContextIssue
				activeDockTab="issue"
				onDockTabChange={() => {}}
				issueTag="#I101"
				issueTitle="Long title"
				title="主对话"
				sessionBadge={<IssueSessionPill issueId="I101" actorId="lead1" model="delegate:codex" usedPct={28} toRoot={false} onSwitch={() => {}} />}
				headerTrailing={<button type="button" data-test-collab="" className="size-8 shrink-0">C</button>}
				onExpand={onExpand}
				onCollapseDock={onCollapse}
			/>,
		);
		const header = container.querySelector<HTMLElement>("[data-chat-dock-tabs]")!;
		const pill = header.querySelector<HTMLButtonElement>("button[title*='codex']")!;
		const expand = header.querySelector<HTMLButtonElement>("[data-chat-expand]")!;
		const collapse = header.querySelector<HTMLButtonElement>("[data-chat-collapse]")!;
		expect(pill.className).toContain("min-w-0");
		expect(pill.className).toContain("shrink");
		expect(expand.className).toContain("shrink-0");
		expect(collapse.className).toContain("shrink-0");
		act(() => { expand.click(); collapse.click(); });
		expect(onExpand).toHaveBeenCalledTimes(1);
		expect(onCollapse).toHaveBeenCalledTimes(1);
	});
});
