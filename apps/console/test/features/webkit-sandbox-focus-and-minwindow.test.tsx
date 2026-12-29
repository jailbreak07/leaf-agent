// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureOpener } from "@/core/state/opener-focus.ts";
import { draftKeyForThread, writeDraft } from "@/core/state/drafts.ts";
import { readingSessions } from "@/core/state/reading-memory.ts";
import { isOtherEditablePasteTarget } from "@/data/upload-attachment.ts";
import { ChatComposer } from "@/features/chat/ChatComposer.tsx";
import { KanbanBoard } from "@/features/monitor/KanbanBoard.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { loadConsoleCss, mediaStyleRules, mountStylesheet } from "../helpers/cssom.ts";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";

let host: HTMLDivElement, root: Root;
const get = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const pointerDown = (target: Element) => target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
const escape = () => act(() => {
	document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
});

beforeEach(() => {
	localStorage.clear();
	readingSessions.clear();
	vi.stubGlobal("fetch", async () => jsonRes({ actors: [], issues: [], more: false }));
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	delete document.documentElement.dataset.leafPlatform;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("never reads an opaque frame during composer binding, load, focus, blur or paste", () => {
	const frame = document.body.appendChild(document.createElement("iframe"));
	try {
		frame.setAttribute("sandbox", "allow-scripts allow-downloads");
		const read = vi.spyOn(frame, "contentDocument", "get");
		const textareaRef = createRef<HTMLTextAreaElement>();
		act(() => root.render(<ChatComposer textareaRef={textareaRef} draft="" issueTag={null} error={null}
			onDraftChange={vi.fn()} onUploadFiles={vi.fn()} onSend={vi.fn()} />));
		act(() => {
			frame.dispatchEvent(new Event("load"));
			frame.focus();
			window.dispatchEvent(new Event("blur"));
		});
		expect(document.activeElement).toBe(frame);
		expect(isOtherEditablePasteTarget(document.body, textareaRef.current)).toBe(false);
		frame.setAttribute("sandbox", "");
		frame.dispatchEvent(new Event("load"));
		expect(read).not.toHaveBeenCalled();

		for (const sandbox of ["allow-same-origin", null]) {
			if (sandbox === null) frame.removeAttribute("sandbox");
			else frame.setAttribute("sandbox", sandbox);
			read.mockClear();
			frame.dispatchEvent(new Event("load"));
			expect(read).toHaveBeenCalled();
			const doc = frame.contentDocument!;
			doc.body.appendChild(doc.createElement("input")).focus();
			expect(isOtherEditablePasteTarget(document.body, textareaRef.current)).toBe(true);
		}
	} finally { frame.remove(); }
});

it("restores the clicked card from WebKit's pane focus and preserves a later user focus change", () => {
	const store = makeStore({ openIssues: [makeIssue()] });
	const tab = { id: "report", label: "report.html", kind: "html" as const, path: "report.html" };
	act(() => root.render(<WorkbenchShell store={store} viewportWidth={1440} selectedIssueId="I1"
		issueDetailPanel={ctx => <button data-card="" onClick={() => ctx.openArtifactTab(tab)}><span /></button>} chatPanel={<button data-other="" />} />));
	const card = get("[data-card]"), other = get("[data-other]");
	for (const changeFocus of [false, true]) {
		act(() => {
			pointerDown(get("[data-card] span"));
			get('[data-pane="main"]').focus();
			card.click();
		});
		expect(get("[data-workbench-shell]").dataset.artifactsOpen).toBe("true");
		if (changeFocus) other.focus();
		escape();
		expect(get("[data-workbench-shell]").dataset.artifactsOpen).toBe("false");
		expect(document.activeElement).toBe(changeFocus ? other : card);
	}
});

it.each([false, true])("restores the collaboration trigger after a pointer click on its icon (modal=%s)", async modal => {
	const store = makeStore({ openIssues: [makeIssue()] });
	act(() => root.render(<WorkbenchShell store={store} viewportWidth={1440} selectedIssueId={modal ? "I1" : null}
		standaloneMainChatPanel={ctx => ctx.collaborationTrigger} issueDetailPanel={ctx => ctx.collaborationTrigger} />));
	const trigger = get("[data-collaboration-trigger]");
	await act(async () => {
		pointerDown(trigger.querySelector("svg")!);
		get("[data-workbench-shell]").focus();
		trigger.click();
		await import("@/features/workbench/WorkbenchCollaborationDrawer.tsx");
	});
	expect(get("[data-collaboration-drawer]").contains(document.activeElement)).toBe(true);
	// Modal focus restoration runs after React clears inert on sibling panes.
	await escape();
	expect(get("[data-collaboration-drawer]")).toBeNull();
	expect(document.activeElement).toBe(trigger);
});

it("discards stale, cancelled, disconnected or keyboard-superseded pointer targets", () => {
	act(() => root.render(<WorkbenchShell store={makeStore()} viewportWidth={1440} overviewPanel={<button data-item="" />} />));
	vi.useFakeTimers();
	const item = get("[data-item]");
	pointerDown(item);
	vi.advanceTimersByTime(1500);
	expect(captureOpener()).toBeNull();
	pointerDown(item);
	item.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true }));
	expect(captureOpener()).toBeNull();
	pointerDown(item);
	item.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
	expect(captureOpener()).toBeNull();
	const temp = host.appendChild(document.createElement("button"));
	pointerDown(temp);
	temp.remove();
	expect(captureOpener()).toBeNull();
});

it("makes board chat reachable as an overlay at minimum width and docks it again on resize", () => {
	const store = makeStore();
	const render = (width: number, nav: "board" | "artifacts" = "board") => act(() => root.render(
		<WorkbenchShell store={store} viewportWidth={width} activeNav={nav} artifactsHasChrome
			stageContent={nav === "board" ? <section data-board-page=""><KanbanBoard store={store} /></section> : <div />}
			chatPanel={<textarea />} />
	));
	render(960);
	const shell = get("[data-workbench-shell]");
	expect(shell.style.gridTemplateColumns).toBe("56px minmax(0px, 1fr)");
	const style = mountStylesheet(loadConsoleCss());
	try {
		const columns = host.querySelectorAll("[data-kanban-column]");
		const minWidth = mediaStyleRules(style, "min-width: 768px").find(r => columns[0]!.matches(r.selectorText))?.style.minWidth;
		// Subtract the rail, page padding, inter-column gaps and trailing board padding.
		const available = 960 - 56 - 40 - (columns.length - 1) * 10 - 4;
		expect(Number.parseFloat(minWidth!) * columns.length).toBeLessThanOrEqual(available);
	} finally { style.remove(); }
	expect(get('[data-pane="chat"] textarea')).toBeNull();
	act(() => get("[data-chat-overlay-toggle]").click());
	expect(document.activeElement).toBe(get('[data-pane="chat"][aria-modal="true"] textarea'));
	escape();
	expect(document.activeElement).toBe(get("[data-chat-overlay-toggle]"));
	act(() => get("[data-chat-overlay-toggle]").click());
	for (const width of [1100, 1280, 1440]) {
		render(width);
		expect(shell.style.gridTemplateColumns).toMatch(/ 360px$/);
		expect(get("[data-chat-overlay-toggle]")).toBeNull();
		expect(get("[data-chat-dock-resizer]")).toBeTruthy();
	}
	render(1099);
	expect(get('[data-pane="chat"] textarea')).toBeNull();
	render(960, "artifacts");
	expect(shell.style.gridTemplateColumns).toMatch(/ 360px$/);
});

it("keeps the collapsed dock and draft indicator in the active stage toolbar across reloads", () => {
	const store = makeStore();
	const render = (nav: "board" | "artifacts", key = "initial") => act(() => root.render(
		<WorkbenchShell key={key} store={store} viewportWidth={1440} activeNav={nav} artifactsHasChrome
			stageContent={ctx => {
				const controls = ctx.chatReopenTrigger && <>{ctx.collaborationTrigger}{ctx.chatReopenTrigger}</>;
				return nav === "board" ? <KanbanBoard store={store} windowControls={controls} /> : <header>{controls}</header>;
			}}
			chatPanel={ctx => <button type="button" data-chat-collapse="" onClick={ctx.onCollapseDock} />}
		/>
	));
	render("board");
	act(() => get("[data-chat-collapse]").click());
	expect(get('[data-pane="chat"]')).toBeNull();
	expect(get("[data-kanban-toolbar] [data-chat-reopen]")).toBe(document.activeElement);
	expect(get("[data-kanban-toolbar] [data-collaboration-trigger]")).toBeTruthy();
	expect(get("[data-chat-draft-dot]")).toBeNull();
	act(() => writeDraft(draftKeyForThread(), "draft"));
	expect(get("[data-chat-reopen] [data-chat-draft-dot]")).toBeTruthy();
	act(() => writeDraft(draftKeyForThread(), ""));
	expect(get("[data-chat-draft-dot]")).toBeNull();
	render("artifacts");
	act(() => get("[data-chat-collapse]").click());
	render("board", "reload");
	expect(get("[data-workbench-shell]").dataset.chatMode).toBe("collapsed");
	act(() => get("[data-chat-reopen]").click());
	render("artifacts", "reload");
	expect(get("[data-workbench-shell]").dataset.chatMode).toBe("collapsed");
	render("board", "reload");
	expect(get("[data-workbench-shell]").dataset.chatMode).toBe("dock");
});

it("limits dragging to the header and its top gutters, keeping page bodies and controls interactive", () => {
	document.documentElement.dataset.leafPlatform = "macos-desktop";
	act(() => root.render(<WorkbenchShell store={makeStore()} viewportWidth={1440} stageContent={<>
		<section data-settings-page=""><div><header><div><button /><h1 /></div></header><nav data-settings-toc=""><a href="#section" /></nav></div></section>
		<main data-resources-pane=""><div><header><h1 /><button /></header></div></main>
	</>} />));
	for (const page of ["[data-settings-page]", "[data-resources-pane]"]) {
		for (const part of ["header", "h1"]) expect(get(page + " " + part).hasAttribute("data-tauri-drag-region")).toBe(true);
		expect(get(page).hasAttribute("data-tauri-drag-region")).toBe(false);
		expect(get(page + " button").hasAttribute("data-tauri-drag-region")).toBe(false);
	}
	expect(get("[data-settings-toc] a").hasAttribute("data-tauri-drag-region")).toBe(false);
	const style = mountStylesheet(loadConsoleCss());
	try {
		const rules = mediaStyleRules(style, "min-width: 768px");
		const band = rules.find(r => r.selectorText.includes("::before") && r.selectorText.includes("::after"))!;
		expect(band.style.width).toBe("var(--page-gutter)");
		expect(band.style.height).toBe("38px");
		const header = rules.find(r => r.selectorText.includes("[data-resources-pane]") && r.selectorText.endsWith("> header"))!;
		const toc = rules.find(r => r.selectorText.endsWith("[data-settings-toc]"))!;
		expect(header.style.paddingLeft).toBe("max(0px, var(--header-inset) - var(--page-gutter))");
		expect(toc.style.marginLeft).toBe(header.style.paddingLeft);
	} finally { style.remove(); }
});
