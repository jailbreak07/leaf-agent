// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	previewTop,
	readView,
	resetReadingMemory,
	savePane,
	savePreview,
	saveView,
} from "@/core/state/reading-memory.ts";
import { type WorkbenchPaneContext, WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { flush } from "../helpers/dom.ts";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";
import { useScrollMemory } from "@/ui/view-memory.ts";

let container: HTMLDivElement, root: Root;
const issue = "issue:I4610";
beforeEach(() => {
	resetReadingMemory(false);
	localStorage.clear();
	sessionStorage.clear();
	container = document.body.appendChild(document.createElement("div"));
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("isolates tab order, active tab, dominant mode, body offset and explicit close between issues and main", () => {
	vi.stubGlobal("fetch", undefined);
	let ctx!: WorkbenchPaneContext;
	function Body({ id }: { id: string }) {
		return <div data-body="" ref={useScrollMemory("issue:" + id)}><article /></div>;
	}
	const show = (id: string | null) => act(() => root.render(
		<StrictMode><WorkbenchShell viewportWidth={1440} selectedIssueId={id}
			issueDetailPanel={view => { ctx = view; return <Body id={view.selectedIssueId!} />; }}
			overviewPanel={view => { ctx = view; return null; }} /></StrictMode>,
	));
	const body = () => container.querySelector<HTMLElement>("[data-body]")!;
	show("I4610");
	act(() => {
		ctx.openArtifacts([{ id: "a", label: "a", path: "a.md", kind: "md" }, { id: "b", label: "b",
			path: "b.html", kind: "html" }]);
		ctx.activateArtifactTab("b");
		ctx.toggleDominantMode();
	});
	body().scrollTop = 570;
	body().dispatchEvent(new Event("scroll"));
	show("I4611");
	expect(ctx.artifactsOpen).toBe(false);
	expect(body().scrollTop).toBe(0);
	act(() => ctx.openArtifactTab({ id: "b", label: "other", path: "other.txt", kind: "txt" }));
	show(null);
	expect(ctx.artifactsOpen).toBe(false);
	show("I4610");
	expect(ctx.paneState).toMatchObject({ mode: "workspace", workspace: { fullscreen: true }, tabs: ["a", "b"], active: "b" });
	expect(ctx.activeArtifactTab?.path).toBe("b.html");
	expect(body().scrollTop).toBe(570);
	act(() => ctx.closeAllArtifacts());
	show("I4611");
	expect(ctx.activeArtifactTab?.path).toBe("other.txt");
	show("I4610");
	expect(ctx.artifactsOpen).toBe(false);
});

const messages = Array.from({ length: 40 }, (_, i) => ({
	id: "msg" + i, role: "user" as const, text: String(i), senderId: "user", createdAt: 1000 + i,
}));
const showChat = (key: string, rows = messages, loading = false) => {
	act(() => root.render(<MessageList scrollKey={key} activeIssueId={key.split(":")[1]}
		messages={rows.map(row => ({ ...row, threadId: key }))} loadingIssueReplies={loading} />));
	return container.querySelector<HTMLElement>("[data-message-list] .overflow-y-auto")!;
};
function scroll(el: HTMLElement, top: number) {
	Object.defineProperties(el, { clientHeight: { value: 360 }, scrollHeight: { value: 3840 } });
	act(() => {
		el.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
		el.scrollTop = top;
		el.dispatchEvent(new Event("scroll"));
	});
}

it.each(["main", issue])("opens 40 tall messages at the measured tail of %s from the first frame", key => {
	vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
	try {
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			return new DOMRect(0, 0, 640, this.hasAttribute("data-row-key") ? 480 : this.classList.contains(
				"scroll-stable") ? 800 : 0);
		});
		const el = showChat(key, []);
		let top = 0, overflow = 0;
		Object.defineProperties(el, {
			clientHeight: { value: 800 },
			scrollHeight: { get: () => parseFloat((el.lastElementChild as HTMLElement).style.height) + overflow },
			scrollTop: { get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, el.scrollHeight -
				el.clientHeight)); } },
			scrollTo: { value: (options: ScrollToOptions) => { el.scrollTop = options.top!; } },
		});
		showChat(key, messages.map(m => ({ ...m, text: m.text.repeat(1000) })));
		const last = el.querySelector<HTMLElement>('[data-row-key="msg39"]')!;
		expect(last.style.top).toBe(`${el.scrollHeight - 480}px`);
		expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
		// The last attachment expands after commit, before ResizeObserver reports its height.
		overflow = 384;
		act(() => { vi.advanceTimersToNextFrame(); });
		expect(el.scrollTop).toBe(el.scrollHeight - el.clientHeight);
		// Reading above the tail must cancel the remaining index correction.
		const readingTop = el.scrollTop - 600;
		act(() => {
			el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -600 }));
			el.scrollTop = readingTop;
			el.dispatchEvent(new Event("scroll"));
		});
		overflow += 200;
		act(() => { vi.advanceTimersToNextFrame(); });
		expect(el.scrollTop).toBe(readingTop);
	} finally { vi.useRealTimers(); }
});

it("restores a message and its offset after partial replies, prepends and appends, until the user scrolls", () => {
	scroll(showChat(issue), 983);
	expect(readView(issue)?.chat).toMatchObject({ id: "msg10", offset: 23 });
	scroll(showChat("main"), 615);
	showChat(issue, messages.slice(-2), true);
	expect(container.querySelector("[data-row-key]")).toBeNull();
	const rows = [{ ...messages[0]!, id: "earlier", createdAt: 99 }, ...messages];
	const el = showChat(issue, rows);
	expect(el.scrollTop).toBe(1079);
	expect(container.querySelector("[data-jump-latest]")).not.toBeNull();
	expect(showChat(issue, [...rows, { ...messages[39]!, id: "latest" }]).scrollTop).toBe(1079);
	scroll(el, 228);
	expect(showChat("main").scrollTop).toBe(615);
	expect(showChat(issue, rows).scrollTop).toBe(228);
});

it("follows the new tail after leaving at the bottom and after explicitly jumping to latest", () => {
	scroll(showChat("main"), 3480);
	scroll(showChat(issue), 300);
	const el = showChat("main", [...messages, { ...messages[39]!, id: "new" }]);
	expect(el.scrollTop).toBeGreaterThan(3840);
	expect(container.querySelector("[data-jump-latest]")).toBeNull();
	showChat(issue);
	act(() => container.querySelector<HTMLButtonElement>("[data-jump-latest]")!.click());
	expect(readView(issue)?.chat).toBe("bottom");
});

it.each(["md", "txt", "csv", "code", "diff"] as const)("restores %s previews per issue, path and content version",
	async kind => {
	const cache = new ColdCache();
	const fetchImpl = async () => new Response("a,b\n1,2", { headers: { "content-type": "text/plain" } });
	const show = async (issueId: string, path: string, updatedAt = 1) => {
		act(() => root.render(<ArtifactViewer issueId={issueId} tab={{ id: path, label: path, path,
			kind, updatedAt }} cache={cache} fetchImpl={fetchImpl} />));
		await flush();
		return container.querySelector<HTMLElement>(".scroll-stable")!;
	};
	const file = "report." + kind;
	const el = await show("I4610", file);
	const left = kind === "code" || kind === "diff" || kind === "csv" ? 353 : 0;
	el.scrollTop = 820;
	el.scrollLeft = left;
	el.dispatchEvent(new Event("scroll"));
	const position = (view: HTMLElement) => [view.scrollLeft, view.scrollTop];
	expect(position(await show("I4611", file))).toEqual([0, 0]);
	expect(position(await show("I4610", "second." + kind))).toEqual([0, 0]);
	expect(position(await show("I4610", file))).toEqual([left, 820]);
	// Incremental timestamp/hash updates on the same preview file preserve the reader's scroll offsets.
	expect(position(await show("I4610", file, 2))).toEqual([left, 820]);
});

it("restores sandbox scroll only from valid messages for the same document and issue", () => {
	const mount = (key: string, issueId = "I1", srcDoc = "<p>one</p>", sourceId = "doc.html") => {
		act(() => root.render(<FrameHost key={key} issueId={issueId} sourceId={sourceId} srcDoc={srcDoc}
			title="Preview" fillHeight />));
		const frame = container.querySelector("iframe")!, win = frame.contentWindow!;
		const post = vi.spyOn(win, "postMessage");
		act(() => frame.dispatchEvent(new Event("load")));
		const { key: token, cap, scrollTop } = post.mock.calls[0]![0] as { key: string; cap: string; scrollTop: number };
		const send = (top: unknown, source: Window = win) => {
			window.dispatchEvent(new MessageEvent("message", { source, origin: "null", data: { leaf: "scroll",
				key: token, cap, top } }));
		};
		return { send, scrollTop };
	};
	const first = mount("a", "I1", '<base href="/api/deliverables/x/1/page/cap1/"><p>one</p>');
	expect(first.scrollTop).toBe(0);
	first.send(270);
	first.send(-3);
	first.send(Infinity);
	first.send(560, window);
	expect(mount("b", "I2").scrollTop).toBe(0);
	expect(mount("c", undefined, "<p>other</p>").scrollTop).toBe(270);
	expect(mount("other", undefined, undefined, "other.html").scrollTop).toBe(0);
	expect(mount("d", "I1", '<base href="/api/deliverables/x/1/page/cap2/"><p>one</p>').scrollTop).toBe(270);
});

it.each([1280, 1440])("resumes the split and chat anchor when switching via a pending reminder at %ipx", width => {
	vi.stubGlobal("fetch", undefined);
	const store = new SyncStore();
	const ids = ["I4610", "I4611"];
	store.hydrate(makeBootstrap({ openIssues: ids.map(id => makeIssue({ id })) }));
	seedOwnerRail(store, { pending: ids.map(id => makeOwnerRailItem({ id, openRequestCount: 1 })) });
	let ctx!: WorkbenchPaneContext;
	act(() => root.render(<StrictMode><WorkbenchShell store={store} viewportWidth={width} defaultSelectedIssueId="I4610"
		issueDetailPanel={view => { ctx = view; return null; }}
		chatPanel={({ pendingVisit, selectedIssueId }) => <MessageList key={pendingVisit?.seq} pendingVisit={pendingVisit}
			activeIssueId={selectedIssueId} scrollKey={"issue:" + selectedIssueId} messages={messages.map(
				m => ({ ...m, threadId: "issue:" + selectedIssueId }))} />}
	/></StrictMode>));
	const click = (id: string) => {
		act(() => container.querySelector<HTMLButtonElement>(
			'[data-inbox-item="' + id + '"]')!.click());
	};
	const chat = () => container.querySelector<HTMLElement>("[data-message-list] .overflow-y-auto")!;
	act(() => ctx.openArtifactTab({ id: "report", kind: "html", label: "Report" }));
	scroll(chat(), 983);
	click("I4611");
	expect(ctx.railFolded).toBe(false);
	expect(ctx.artifactsOpen).toBe(false);
	click("I4610");
	expect(ctx.railFolded).toBe(false);
	expect(ctx.artifactsOpen).toBe(true);
	expect(readView(issue)?.pane?.mode).toBe("workspace");
	expect(chat().scrollTop).toBe(983);
	click("I4610");
	expect(ctx.pendingVisit?.resume).toBe(false);
	expect(ctx.artifactsOpen).toBe(true);
});

const storage = "leaf.reading.v1";
it("reads legacy vertical positions and persists horizontal-only positions across reload", async () => {
	localStorage.setItem(storage, JSON.stringify([[issue, { previews: [["old", 100], ["bad", 23, "invalid"]] }]]));
	vi.resetModules();
	const memory = await import("@/core/state/reading-memory.ts");
	expect(memory.previewPosition(issue, "old")).toEqual(["old", 100]);
	expect(memory.previewPosition(issue, "bad")).toEqual(["bad", 23]);
	memory.savePreview(issue, "plan", 0, 353);
	window.dispatchEvent(new Event("pagehide"));
	vi.resetModules();
	const fresh = await import("@/core/state/reading-memory.ts");
	expect(fresh.previewPosition(issue, "plan")).toEqual(["plan", 0, 353]);
	expect(fresh.previewTop(issue, "old")).toBe(100);
	fresh.savePreview(issue, "plan", 0, 0);
	expect(fresh.previewPosition(issue, "plan")).toBeUndefined();
	fresh.resetReadingMemory(false);
});

it("migrates old sessions without overwriting newer local readings and keeps them after reopening", async () => {
	sessionStorage.setItem(storage, JSON.stringify([[issue, { body: 11 }], ["issue:I2", { body: 22 }]]));
	localStorage.setItem(storage, JSON.stringify([[issue, { body: 33 }]]));
	vi.resetModules();
	const migrated = await import("@/core/state/reading-memory.ts");
	expect(migrated.readView(issue)?.body).toBe(33);
	expect(sessionStorage.getItem(storage)).toBeNull();
	vi.resetModules();
	const reopened = await import("@/core/state/reading-memory.ts");
	expect(reopened.readView("issue:I2")?.body).toBe(22);
	expect(reopened.readView(issue)?.body).toBe(33);
});

it("leaves the legacy session intact when migration fails", async () => {
	sessionStorage.setItem(storage, JSON.stringify([[issue, { body: 11 }]]));
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
	vi.resetModules();
	const fresh = await import("@/core/state/reading-memory.ts");
	expect(fresh.readView(issue)?.body).toBe(11);
	expect(sessionStorage.getItem(storage)).not.toBeNull();
});

it("merges local changes with other tabs instead of flushing a stale snapshot on pagehide", () => {
	saveView(issue, { body: 41 });
	localStorage.setItem(storage, JSON.stringify([[issue, { chat: "bottom" }], ["issue:I2", { body: 22 }]]));
	window.dispatchEvent(new Event("pagehide"));
	const stored = new Map(JSON.parse(localStorage.getItem(storage)!));
	expect(stored.get(issue)).toEqual({ body: 41, chat: "bottom" });
	expect(stored.get("issue:I2")).toEqual({ body: 22 });
});

it("bounds LRU and tab metadata across reload, keeps the active tab, and tolerates storage errors", async () => {
	for (let i = 0; i < 50; ++i) saveView("issue:I" + i, { body: i });
	readView("issue:I0");
	const tabs = Array.from({ length: 40 }, (_, i) => ({ id: String(i), label: String(i), kind: "md" as const }));
	savePane(issue, { mode: "four_pane", tabs: tabs.map(t => t.id), active: "1", railPinned: false }, tabs);
	for (const tab of tabs) savePreview(issue, tab.id, 100);
	// Only new, explicitly selected fullscreen survives reload. Legacy dominant
	// entries could also have been automatic narrow-screen previews.
	savePane("issue:I2", { mode: "dominant", active: "1", tabs: ["1"], railPinned: false }, [tabs[1]!]);
	saveView("issue:I3", { pane: { mode: "dominant", active: "1", tabs: [tabs[1]!] } });
	window.dispatchEvent(new Event("pagehide"));
	vi.resetModules();
	const fresh = await import("@/core/state/reading-memory.ts");
	expect(fresh.readView("issue:I2")?.pane?.mode).toBe("dominant");
	expect(fresh.readView("issue:I3")?.pane).toMatchObject({ mode: "four_pane", active: "1" });
	expect(fresh.readingSessions.size).toBe(50);
	expect(fresh.readView("issue:I1")).toBeUndefined();
	expect(fresh.readView("issue:I0")?.body).toBe(0);
	expect(fresh.readView(issue)?.pane?.active).toBe("1");
	expect(fresh.readView(issue)?.pane?.tabs).toHaveLength(32);
	expect(fresh.readView(issue)?.previews).toHaveLength(32);
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
	savePreview(issue, "a", 200);
	// Only new, explicitly selected fullscreen survives reload. Legacy dominant
	// entries could also have been automatic narrow-screen previews.
	savePane("issue:I2", { mode: "dominant", active: "1", tabs: ["1"], railPinned: false }, [tabs[1]!]);
	saveView("issue:I3", { pane: { mode: "dominant", active: "1", tabs: [tabs[1]!] } });
	window.dispatchEvent(new Event("pagehide"));
	expect(previewTop(issue, "a")).toBe(200);
});

it.each([1280, 1495])("restores previews with manual rail choices at %ipx", width => {
	vi.stubGlobal("fetch", undefined);
	let ctx!: WorkbenchPaneContext;
	const show = (id: string) => act(() => root.render(
		<StrictMode><WorkbenchShell viewportWidth={width} selectedIssueId={id}
			issueDetailPanel={view => { ctx = view; return <div data-issue-detail-pane=""><div key={id}
				className="overflow-y-auto" /></div>; }} /></StrictMode>,
	));
	const body = () => container.querySelector<HTMLElement>("[data-issue-detail-pane] .overflow-y-auto")!;
	const key = "artifacts.rail.pinned." + (width === 1280 ? "medium" : "wide");
	try {
		localStorage.setItem(key, "1");
		show("I4610");
		act(() => ctx.openArtifactTab({ id: "a", kind: "md", label: "a" }));
		body().scrollTop = 384;
		if (width < 1440) act(() => ctx.toggleRailPin());
		expect(ctx.railFolded).toBe(width < 1440);
		show("I4611");
		expect(body().scrollTop).toBe(0);
		show("I4610");
		expect(ctx.railFolded).toBe(width < 1440);
		expect(ctx.artifactsOpen).toBe(true);
		expect(ctx.activeArtifactTab?.id).toBe("a");
		expect(container.querySelector("main")?.hasAttribute("aria-hidden")).toBe(false);
		expect(container.querySelector<HTMLElement>("[data-workbench-shell]")?.style.gridTemplateColumns)
			.toMatch(width < 1440 ? /^56px minmax/ : /^272px minmax/);
		if (width < 1440) act(() => ctx.toggleRailPin());
		act(() => root.render(null));
		show("I4610");
		expect(ctx.artifactsOpen).toBe(true);
		expect(ctx.railFolded).toBe(false);
		act(() => ctx.closeArtifactTab("a"));
		expect(ctx.railFolded).toBe(false);
	} finally {
		localStorage.removeItem(key);
	}
});

it("restores the selected tab on narrow desktop until dismissed", () => {
	vi.stubGlobal("fetch", undefined);
	let ctx!: WorkbenchPaneContext;
	const show = (id: string, width: number) => act(() => root.render(
		<WorkbenchShell viewportWidth={width} selectedIssueId={id} issueDetailPanel={view => { ctx = view; return null; }} />,
	));
	show("I4610", 1024);
	act(() => ctx.openArtifactTab({ id: "a", kind: "md", label: "a" }));
	expect(container.querySelector('[data-workspace-body="issue"]')?.hasAttribute("hidden")).toBe(true);
	expect(readView(issue)?.pane?.mode).toBe("workspace");
	show("I4611", 1024);
	show("I4610", 1024);
	expect(ctx.artifactsOpen).toBe(true);
	expect(readView(issue)?.pane?.active).toBe("a");
	expect(container.querySelector("main")?.hasAttribute("aria-hidden")).toBe(false);
	act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
	show("I4610", 1280);
	expect(ctx.artifactsOpen).toBe(false);
	expect(ctx.activeArtifactTab).toBeNull();
	expect(container.querySelector("main")?.hasAttribute("aria-hidden")).toBe(false);
});
