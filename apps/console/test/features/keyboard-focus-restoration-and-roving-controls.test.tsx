// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { classifyIssue } from "@/core/state/issue-classify.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { IssueHeaderBar } from "@/features/issue/IssueHeaderBar.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { InboxRail, WorkbenchShell } from "@/features/workbench/index.ts";
import { viewMemory } from "@/ui/view-memory.ts";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";

let host: HTMLDivElement, root: Root;
const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const click = (selector: string) => act(() => get(selector).click());
const focus = (selector: string) => act(() => get(selector).focus());
const focused = (selector: string) => expect(document.activeElement?.matches(selector), selector).toBe(true);
function press(key: string, init?: KeyboardEventInit) {
	const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
	act(() => { document.activeElement!.dispatchEvent(event); });
	return event.defaultPrevented;
}

beforeEach(() => {
	vi.stubGlobal("fetch", undefined);
	localStorage.clear();
	viewMemory.inboxTab = "pending";
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it.each(["flag", "done"])("shows pending and recent while folded and restores the %s tab on expansion", tab => {
	const store = makeStore();
	const pending = makeOwnerRailItem({ id: "pending", attentionKind: "needs_reply" });
	const recent = makeOwnerRailItem({ id: "recent" });
	seedOwnerRail(store, { pending: [pending], recent: [recent] });
	const render = (collapsed: boolean) => act(() => root.render(
		<InboxRail collapsed={collapsed} selectedIssueId={null} onSelectIssue={vi.fn()} store={store} />
	));
	render(false);
	focus('[data-inbox-tab="pending"]');
	press(tab === "flag" ? "ArrowRight" : "End");
	const selected = `[data-inbox-tab="${tab}"][aria-selected="true"]`;
	focused(selected);
	expect(get("[data-inbox-item]")).toBeNull();

	render(true);
	expect([...host.querySelectorAll<HTMLElement>("[data-inbox-strip-item]")].map(el => el.dataset.inboxStripItem))
		.toEqual([pending.id, recent.id]);
	expect(get("[data-inbox-tab]")).toBeNull();
	render(false);
	expect(get(selected)).not.toBeNull();
	expect(get("[data-inbox-item]")).toBeNull();
});

it("skips disabled and hidden actions and closes only the issue menu inside a modal", () => {
	const issue = makeIssue(), store = makeStore(), trigger = "[data-issue-more-trigger]";
	act(() => root.render(<div role="dialog" aria-modal="true">
		<IssueHeaderBar isModal issueId={issue.id} backLabel="" effectiveIssue={issue} stateMeta={classifyIssue(issue)} store={store} />
	</div>));
	click(trigger);
	focused("[data-menu-flag]");
	get("[data-action-mark-unread]").setAttribute("disabled", "");
	get("[data-action-close]").hidden = true;
	press("ArrowDown");
	focused("[data-menu-copy-id]");
	press("ArrowDown");
	focused("[data-action-park]");
	press("ArrowDown");
	focused("[data-action-cancel]");
	press("ArrowDown");
	focused('[role="menuitem"]:last-child');
	expect(press("Tab", { shiftKey: true })).toBe(true);
	focused(trigger);
	click(trigger);
	press("Escape");
	focused(trigger);
});

it.each([false, true])("keeps one roving option across dividers and virtual pages (collapsed=%s)", collapsed => {
	const store = makeStore(), select = vi.fn();
	seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: "I1" })],
		recent: Array.from({ length: 80 }, (_, i) => makeOwnerRailItem({ id: "I" + (i + 2) })) });
	act(() => root.render(<InboxRail collapsed={collapsed} selectedIssueId="I2" onSelectIssue={select} store={store} />));
	const stop = (id: string) => {
		const options = [...host.querySelectorAll<HTMLElement>('[role="option"][tabindex="0"]')];
		expect(options.map(el => el.dataset.inboxItem)).toEqual([id]);
	};
	stop("I2");
	focus('[data-inbox-item="I2"]');
	expect(press("ArrowUp")).toBe(true);
	focused('[data-inbox-item="I1"]');
	stop("I1");
	expect(get('[data-inbox-item="I81"]')).toBeNull();
	press("End");
	focused('[data-inbox-item="I81"]');
	stop("I81");
	press("ArrowUp");
	focused('[data-inbox-item="I80"]');
	press("Home");
	press("ArrowDown");
	focused('[data-inbox-item="I2"]');
	expect(press("Tab")).toBe(false);
	expect(select).not.toHaveBeenCalled();
});

it("traps Tab only in overlay mode and hands focus to each chat control across collapse and reopen", () => {
	const store = makeStore({ openIssues: [makeIssue()] });
	const render = (width: number) => act(() => root.render(
		<WorkbenchShell store={store} viewportWidth={width} selectedIssueId="I1" artifactsHasChrome
			issueDetailPanel={ctx => ctx.chatReopenTrigger}
			chatPanel={ctx => <><button data-collapse="" onClick={ctx.onCollapseDock} /><textarea /></>} />
	));
	render(780);
	click("[data-chat-overlay-toggle]");
	focused('[aria-modal="true"] textarea');
	expect(press("Tab")).toBe(true);
	focused("[data-collapse]");
	expect(press("Tab", { shiftKey: true })).toBe(true);
	focused("textarea");
	expect(press("Escape", { isComposing: true })).toBe(false);
	expect(press("Escape")).toBe(true);
	focused("[data-chat-overlay-toggle]");
	click("[data-chat-overlay-toggle]");
	click("[data-collapse]");
	focused("[data-chat-overlay-toggle]");
	render(1440);
	click("[data-collapse]");
	focused("[data-chat-reopen]");
	click("[data-chat-reopen]");
	focused("textarea");
	expect(press("Tab")).toBe(false);
});

it("moves to the adjacent preview on close and focuses the pinned issue tab after the last tab", () => {
	const store = makeStore({ openIssues: [makeIssue()] });
	const tabs = ["a", "b", "c", "d"].map(id => ({ id, label: id, kind: "image" as const, path: id + ".png" }));
	act(() => root.render(<WorkbenchShell selectedIssueId="I1" viewportWidth={1440} store={store} artifactsHasChrome
		issueDetailPanel={ctx => <button data-open="" onClick={() => ctx.openArtifacts(tabs)} />}
		artifactsPanel={ctx => ctx.artifactsOpen && <ArtifactsPane tabs={ctx.artifactTabs} activeTabId={ctx.activeArtifactTab?.id}
			onCloseTab={ctx.closeArtifactTab} onSelectTab={ctx.activateArtifactTab} store={store} />} />));
	click("[data-open]");
	focus('[data-tab-id="a"]');
	press("ArrowRight");
	focused('[data-tab-id="b"][tabindex="0"]');
	expect(get('[data-tab-id="a"]').tabIndex).toBe(-1);
	for (const [id, next] of [["b", "c"], ["a", "c"], ["d", "c"]] as const) {
		const close = '[aria-label="关闭 ' + id + '"]';
		focus(close);
		click(close);
		focused('[data-tab-id="' + next + '"][aria-selected="true"]');
	}
	click('[aria-label="关闭 c"]');
	focused('[data-tab-id="issue"]');
});

it.each([true, false])("keeps the card focused during a move and after the result (success=%s)", async ok => {
	const issue = makeIssue(), parked = Array.from({ length: 40 }, (_, i) => makeIssue({ id: "I" + (100 + i), deferUntil: -1 }));
	const store = makeStore({ openIssues: [...parked, issue] });
	let finish!: (res: Response) => void;
	const reply = new Promise<Response>(resolve => { finish = resolve; });
	act(() => root.render(<KanbanBoard store={store} fetchImpl={() => reply} />));
	const hint = () => host.querySelector('[data-contextual-hint="board"]');
	expect(hint()?.textContent).toContain("卡片可直接拖动换列，点优先级可随时插队");
	click('[data-kanban-priority-trigger="I1"]');
	focused('[data-kanban-priority-option="2"]');
	press("ArrowRight");
	focused('[data-kanban-priority-option="3"]');
	press("Tab");
	focused("[data-kanban-priority-trigger]");
	click('[data-kanban-move-trigger="I1"]');
	focused('[data-kanban-move-to="doing"]');
	press("ArrowDown");
	focused('[data-kanban-move-to="parked"]');
	click('[data-kanban-move-to="parked"]');
	focused('[data-kanban-column="parked"] [data-kanban-card="I1"]');
	expect(hint()).not.toBeNull();
	await act(async () => finish(ok ? jsonRes({ issue: { ...issue, updatedAt: 1, deferUntil: -1 }, seq: 11 }) : jsonRes({}, 500)));
	expect(Boolean(hint())).toBe(!ok);
	focused('[data-kanban-column="' + (ok ? "parked" : "todo") + '"] [data-kanban-move-trigger="I1"]');
	if (ok) expect(document.activeElement?.closest("[data-index]")?.getAttribute("data-index")).toBe("40");
});

it("does not steal focus back if the user has left the moving card", async () => {
	const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
	let finish!: (res: Response) => void;
	const reply = new Promise<Response>(resolve => { finish = resolve; });
	act(() => root.render(<KanbanBoard store={store} fetchImpl={() => reply} />));
	click("[data-kanban-move-trigger]");
	click('[data-kanban-move-to="parked"]');
	focus("[data-kanban-search]");
	await act(async () => finish(jsonRes({}, 500)));
	focused("[data-kanban-search]");
});

it("retains focus when the focused card is dragged to a different column", async () => {
	const issue = makeIssue(), store = makeStore({ openIssues: [issue] });
	const fetchImpl = async () => jsonRes({ issue: { ...issue, deferUntil: -1 }, seq: 11 });
	act(() => root.render(<KanbanBoard store={store} fetchImpl={fetchImpl} />));
	focus("[data-kanban-card]");
	const bag = new Map<string, string>();
	const dt = { get types() { return [...bag.keys()]; }, setData: (k: string, v: string) => bag.set(k, v), getData: (k: string) => bag.get(k) ?? "" };
	const make = (type: string) => { const ev = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(ev, "dataTransfer", { value: dt }); return ev; };
	await act(async () => {
		get(`[data-kanban-card-shell="${issue.id}"]`).dispatchEvent(make("dragstart"));
		get('[data-kanban-column="parked"]').dispatchEvent(make("drop"));
	});
	focused('[data-kanban-column="parked"] [data-kanban-move-trigger="I1"]');
});

it("changes the new issue priority with a single roving radio stop", () => {
	act(() => root.render(<KanbanBoard store={makeStore()} />));
	click("[data-kanban-new-issue]");
	focus('[data-create-issue-priority="2"]');
	press("ArrowRight");
	focused('[data-create-issue-priority="3"][aria-checked="true"]');
	press("ArrowDown");
	focused('[data-create-issue-priority="0"][tabindex="0"]');
	expect(host.querySelectorAll('[role="radio"][tabindex="0"]')).toHaveLength(1);
});
