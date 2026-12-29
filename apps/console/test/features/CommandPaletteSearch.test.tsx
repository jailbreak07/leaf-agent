// @vitest-environment jsdom
import { readingSessions } from "@/core/state/reading-memory.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { CommandPalette } from "@/features/settings/CommandPalette.tsx";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const selectIssue = vi.fn(), selectActor = vi.fn(), navigate = vi.fn();
const search = vi.fn<(url: URL, signal: AbortSignal) => Promise<Response>>();
const container = document.createElement("div");
let root: ReturnType<typeof createRoot>, input: HTMLInputElement;
const advance = async (ms = 200) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const commandIds = () => Array.from(container.querySelectorAll<HTMLElement>("[data-command-item]"), (row) => row.dataset.commandItem);
function type(value: string) {
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
beforeEach(async () => {
	vi.useFakeTimers();
	coldCache.clear();
	vi.spyOn(globalThis, "fetch").mockImplementation(async (path, init) => {
		const url = new URL(String(path), location.href);
		if (url.pathname === "/api/search") return search(url, init!.signal!);
		if (url.pathname === "/api/issues") return Response.json({ issues: Array.from({ length: 50 }, (_, n) => ({
			id: `I${100 + n}`, title: n === 30 ? "校对样稿" : "近期归档", status: "done",
			bodyPreview: n < 30 ? `校${"历史记录".repeat(30)}稿` : "## 发布清单\n![[report.md|Title]] [[I8]] [API](/docs) `GET /v1/orders` __cache__ **TinyLFU",
		})) });
		if (url.pathname === "/api/artifacts") return Response.json({ items: [
			{ id: "proof", label: "发布报告", name: "report.md", path: "deliverables/I130/校对/样稿/report.md", issueId: "I130", issueTitle: "校对样稿" },
			{ id: "I101:local:~/LeafAgent/deliver/cutover-decision.html", label: "多机切流方案对比确认", name: "cutover-decision.html", path: "local:~/LeafAgent/deliver/cutover-decision.html", issueId: "I101", issueTitle: "多机切流方案" },
			{ id: "I102:/tmp/leaf-alias/deliverables/I102/bench.md", label: "网关压测报告", name: "bench.md", path: "/tmp/leaf-alias/deliverables/I102/bench.md", issueId: "I102", issueTitle: "网关压测" },
		] });
		return Response.json({ items: [] });
	});
	document.body.append(container);
	root = createRoot(container);
	await act(async () => root.render(<CommandPalette open store={new SyncStore()} onClose={() => {}} onSelectIssue={selectIssue} onSelectActor={selectActor} onNavigate={navigate} />));
	input = document.querySelector("input[role=combobox]")!;
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.restoreAllMocks();
	vi.resetAllMocks();
	vi.useRealTimers();
});

it("keeps the split body flush with both dialog edges and preserves its accessible name", () => {
	const body = container.querySelector("[data-command-palette]")!.parentElement!;
	expect(body.classList.contains("p-0")).toBe(true);
	expect(body.className).not.toMatch(/px-5|py-4|scroll-stable/);
	const dialog = body.closest("dialog")!;
	expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("快速命令面板");
});

it("uses reading history, reveals appearance choices in place, and previews local issues immediately", async () => {
	readingSessions.set("issue:I130", { chat: "bottom" });
	try {
		await act(async () => root.render(<CommandPalette open currentIssueId="I130" store={new SyncStore()} onClose={() => {}} />));
		const groups = () => [...container.querySelectorAll('[role="group"]')].map(el => el.getAttribute("aria-label"));
		expect(groups()).toEqual(["最近看过", "全局导航"]);
		expect(commandIds()[0]).toBe("issue:I130");
		expect(container.querySelector("[data-command-preview]")?.textContent).toContain("发布清单 Title I8 API GET /v1/orders cache TinyLFU");
		expect(commandIds().some(id => id?.startsWith("skin:"))).toBe(false);
		act(() => container.querySelector<HTMLElement>('[data-command-item="action:appearance"]')!.click());
		expect(commandIds().filter(id => /^(skin|theme):/.test(id!))).toHaveLength(5);
		expect(document.activeElement).toBe(input);
		type("校对样稿");
		expect(groups()).toContain("工单");
		expect(search).not.toHaveBeenCalled();
	} finally { readingSessions.delete("issue:I130"); }
});

it("waits for IME commit and reuses the last remote result within the same palette", async () => {
	search.mockResolvedValueOnce(Response.json({ hits: [{ kind: "issue", id: "I8", title: "Archive", snippet: "match" }] }));
	act(() => { input.dispatchEvent(new Event("compositionstart", { bubbles: true })); });
	type("archive");
	await advance(300);
	expect(search).not.toHaveBeenCalled();
	act(() => { input.dispatchEvent(new Event("compositionend", { bubbles: true })); });
	await advance(120);
	expect(commandIds()).toContain("issue:I8");
	type("archive2");
	type("archive");
	expect(commandIds()).toContain("issue:I8");
	await advance(300);
	expect(search).toHaveBeenCalledTimes(1);
});

it.each([false, true])("resolves remote deliverable ownership and preserves Alt=%s while Enter waits", async altKey => {
	const open = vi.fn();
	await act(async () => root.render(<CommandPalette open store={new SyncStore()} onClose={() => {}}
		onNavigate={navigate} onOpenArtifactInWorkbench={open} />));
	search.mockResolvedValueOnce(Response.json({ hits: [{ kind: "deliverable", id: "issue:I8:1", source_kind: "issue",
		source_id: "I8", file_path: "deliverables/archive.html", title: "Archive", snippet: "matched snippet" }] }));
	type("server-only");
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey, bubbles: true })); });
	await advance(0);
	expect(container.querySelector("[data-command-preview]")?.textContent).toContain("I8");
	expect(container.querySelector("[data-command-preview]")?.textContent).toContain("matched snippet");
	if (altKey) {
		expect(navigate).toHaveBeenCalledWith("/artifacts?path=deliverables%2Farchive.html&issue=I8");
		expect(open).not.toHaveBeenCalled();
	} else {
		expect(open).toHaveBeenCalledWith("I8", "deliverables/archive.html");
		expect(navigate).not.toHaveBeenCalled();
	}
});

it("debounces full-text search, merges archive and comment hits, and opens historical issues and chats", async () => {
	search.mockResolvedValue(Response.json({ hits: [
		{ kind: "issue", id: "I7", status: "done", title: "早期归档", snippet: "正文中的 A&B" },
		{ kind: "inbox", id: "inbox:2", sender_id: "del-worker", target_actor_id: "agent1", title: "内部回报", snippet: "内部回报" },
		{ kind: "inbox", id: "inbox:1", sender_id: "user", ref_id: "I7", title: "回复", snippet: "A&B" },
		{ kind: "message", id: "msg2", actor_id: "worker2", title: "历史对话", snippet: "讨论 A&B" },
		{ kind: "deliverable", id: "f1", file_path: "deliverables/I7/a b.md", title: "报告", snippet: "A&B" },
	] }));
	type("A");
	await advance(100);
	type(" A&B ");
	await advance(119);
	expect(search).not.toHaveBeenCalled();
	await advance(1);
	expect(search).toHaveBeenCalledTimes(1);
	expect(search.mock.calls[0]![0].searchParams.get("q")).toBe("A&B");
	expect(document.querySelectorAll('[data-command-item="issue:I7"]')).toHaveLength(1);
	expect(container.textContent).toContain("正文中的 A&B");
	expect(container.textContent).toContain("讨论 A&B");
	expect(container.textContent).not.toContain("内部回报");
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
	expect(selectIssue).toHaveBeenCalledWith("I7", { id: "inbox:1", seq: 1 });
	act(() => document.querySelector<HTMLElement>('[data-command-item="message:msg2"]')!.click());
	expect(selectActor).toHaveBeenCalledWith("worker2");
	act(() => document.querySelector<HTMLElement>('[data-command-item^="artifact:"]')!.click());
	expect(navigate).toHaveBeenCalledWith("/artifacts?path=deliverables%2FI7%2Fa%20b.md&ref=deliverables%2FI7%2Fa%20b.md");
});

it("aborts the prior request immediately and ignores a late response", async () => {
	let resolve!: (response: Response) => void;
	search.mockReturnValueOnce(new Promise((done) => { resolve = done; }))
		.mockResolvedValueOnce(Response.json({ hits: [{ kind: "message", id: "note1", actor_id: "agent1", message_kind: "note", snippet: "新笔记" }] }));
	type("旧笔记");
	await advance();
	type("新笔记");
	expect(search.mock.calls[0]![1].aborted).toBe(true);
	await advance();
	await act(async () => resolve(Response.json({ hits: [{ kind: "issue", id: "I8", title: "旧笔记" }] })));
	expect(container.textContent).toContain("新笔记");
	expect(container.textContent).not.toContain("旧笔记");
});

it("keeps instant local matches usable offline", async () => {
	search.mockRejectedValue(new Error("offline"));
	type("设置");
	expect(container.textContent).toContain("设置");
	await advance();
	act(() => document.querySelector<HTMLElement>('[data-command-item="route:settings"]')!.click());
	expect(navigate).toHaveBeenCalledWith("/settings");
});

it("enriches a loaded result with the matching comment without duplicating the issue", async () => {
	search.mockResolvedValue(Response.json({ hits: [
		{ kind: "inbox", id: "inbox:2", ref_id: "I100", sender_id: "user", target_actor_id: "agent1", title: "评论", snippet: "I100 的跟进" },
	] }));
	type("I100");
	const row = container.querySelector('[data-command-item="issue:I100"]')!;
	expect(row.querySelector("p")?.textContent).toBe("近期归档");
	expect(row.lastElementChild?.textContent).toBe("I100");
	await advance();
	expect(container.querySelectorAll('[data-command-item="issue:I100"]')).toHaveLength(1);
	expect(container.textContent).toContain("I100 的跟进");
	act(() => container.querySelector<HTMLElement>('[data-command-item="issue:I100"]')!.click());
	expect(selectIssue).toHaveBeenCalledWith("I100");
});

it("ranks a full-text message before a fuzzy title and ignores 30 scattered preview matches", async () => {
	search.mockResolvedValue(Response.json({ hits: [
		{ kind: "message", id: "proof", actor_id: "agent1", feed_seq: 42, title: "主对话", snippet: "校稿完成" },
	] }));
	type("校稿");
	await advance();
	// A single unspaced CJK query no longer creates a local subsequence hit.
	expect(commandIds()).toEqual(["message:proof"]);
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
	expect(selectActor).toHaveBeenCalledWith("agent1", { id: "proof", seq: 42 });
});

it("requires every local term in any order across keywords, titles and previews", () => {
	for (const query of ["花费 设置", "设置   花费", "暗色 配色"]) {
		type(query);
		expect(commandIds()).toEqual(["route:settings"]);
	}
	type("清单 校对");
	expect(commandIds()).toEqual(["issue:I130"]);
	type("花费 校对");
	expect(container.querySelector("[data-command-item]")).toBeNull();
});

it("matches literal path segments and promotes a fuzzy issue once when a comment matches", async () => {
	type("样稿/report");
	expect(commandIds()).toEqual(["artifact:proof"]);
	const report = container.querySelector('[data-command-item="artifact:proof"]')!;
	expect(report.querySelector("p")?.textContent).toBe("发布报告");
	expect(report.lastElementChild?.textContent).toBe("I130");
	search.mockResolvedValue(Response.json({ hits: [
		{ kind: "inbox", id: "inbox:3", ref_id: "I130", sender_id: "user", title: "评论", snippet: "请校稿" },
	] }));
	type("校稿");
	expect(commandIds()).toEqual([]);
	await advance();
	expect(commandIds()).toEqual(["issue:I130"]);
	expect(container.querySelector('[data-command-item="issue:I130"] p')?.textContent).toBe("校对样稿");
	expect(container.textContent).toContain("请校稿");
});

it("deduplicates deliverables across /api/artifacts and /api/search path forms and strips markdown/footnotes from subtitles", async () => {
	search.mockResolvedValue(Response.json({ hits: [
		{ kind: "deliverable", id: "issue:I101:1", file_path: "/workspace/LeafAgent/deliver/cutover-decision.html", title: "cutover-decision.html", snippet: "多机切流方案对比确认：灰度步骤[^1]" },
		{ kind: "deliverable", id: "issue:I101:2", file_path: "mac:~/LeafAgent/deliver/cutover-decision.html", title: "cutover-decision.html", snippet: "重复旧路径命中" },
		{ kind: "deliverable", id: "issue:I102:1", file_path: "local:~/LeafAgent/projects/Master/deliverables/I102/bench.md", title: "bench.md", snippet: "压测 P99 指标" },
		{ kind: "issue", id: "I101", status: "doing", title: "多机切流方案", snippet: "…deliver/cutover-decision.html|多机切流方案对比确认]]，详见附录[^1]" },
		{ kind: "issue", id: "I102", status: "doing", title: "网关压测", snippet: "查看 ![[deliverables/I102/bench.md|网关压测报告]] 与 ![[deliverables/I102/notes.md|补充说明…" },
		{ kind: "issue", id: "I103", status: "doing", title: "切流截断", snippet: "…deliver/cutover-decision.html|多机切流方…" },
	] }));
	type("多机切流");
	await advance();
	const cutoverRows = Array.from(container.querySelectorAll<HTMLElement>('[data-command-item^="artifact:"]')).filter((el) => el.textContent?.includes("多机切流") || el.textContent?.includes("cutover-decision"));
	expect(cutoverRows).toHaveLength(1);
	expect(cutoverRows[0]!.dataset.commandItem).toBe("artifact:I101:local:~/LeafAgent/deliver/cutover-decision.html");
	expect(cutoverRows[0]!.textContent).toContain("多机切流方案对比确认");
	expect(cutoverRows[0]!.textContent).not.toContain("[^1]");
	const benchRows = Array.from(container.querySelectorAll<HTMLElement>('[data-command-item^="artifact:"]')).filter((el) => el.textContent?.includes("压测") || el.textContent?.includes("bench.md"));
	expect(benchRows).toHaveLength(1);
	expect(benchRows[0]!.dataset.commandItem).toBe("artifact:I102:/tmp/leaf-alias/deliverables/I102/bench.md");
	expect(container.textContent).not.toContain("![[");
	expect(container.textContent).not.toContain("]]");
	expect(container.textContent).not.toContain("deliver/cutover-decision.html|");
	expect(container.textContent).not.toContain("[^1]");
	expect(container.textContent).toContain("详见附录");
	act(() => cutoverRows[0]!.click());
	expect(navigate).toHaveBeenCalledWith("/artifacts?path=local%3A~%2FLeafAgent%2Fdeliver%2Fcutover-decision.html&issue=I101");
});

it("keeps keyboard-selected item pinned by stable id when late /api/search results insert ahead of it", async () => {
	let resolveSearch!: (response: Response) => void;
	search.mockReturnValueOnce(new Promise((done) => { resolveSearch = done; }));
	const scrollSpy = vi.fn();
	const origScroll = HTMLElement.prototype.scrollIntoView;
	HTMLElement.prototype.scrollIntoView = scrollSpy;
	try {
		type("afac");
		const beforeIds = commandIds();
		const artifactsBefore = beforeIds.indexOf("route:artifacts");
		expect(artifactsBefore).toBeGreaterThanOrEqual(0);
		// Explicitly select the first fuzzy result even when it is already highlighted.
		act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
		act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));

		for (let i = 0; i < artifactsBefore; i++) {
			act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
		}
		const artifactsRow = () => container.querySelector<HTMLElement>('[data-command-item="route:artifacts"]')!;
		expect(artifactsRow().getAttribute("aria-selected")).toBe("true");
		expect(input.getAttribute("aria-activedescendant")).toBe(artifactsRow().id);

		// Resolve after keyboard selection to exercise regrouping.
		await advance(200);
		expect(search).toHaveBeenCalledTimes(1);
		scrollSpy.mockClear();
		await advance(150);
		await act(async () => resolveSearch(Response.json({ hits: [
			{ kind: "issue", id: "I777", title: "无关工单 A", snippet: "at hit A" },
			{ kind: "issue", id: "I778", title: "无关工单 B", snippet: "at hit B" },
		] })));

		const afterIds = commandIds();
		const artifactsAfter = afterIds.indexOf("route:artifacts");
		const displacedId = afterIds[artifactsBefore]!;
		expect(artifactsAfter).toBe(artifactsBefore + 2);
		expect(displacedId).toMatch(/^issue:I77[78]$/);

		// Focus stays on route:artifacts (not hijacked by the inserted issue at the old index)
		expect(artifactsRow().getAttribute("aria-selected")).toBe("true");
		expect(container.querySelector<HTMLElement>(`[data-command-item="${displacedId}"]`)!.getAttribute("aria-selected")).toBe("false");
		expect(input.getAttribute("aria-activedescendant")).toBe(artifactsRow().id);
		expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

		// ArrowUp / ArrowDown continue from the shifted position
		const prevId = afterIds[artifactsAfter - 1]!;
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
		expect(container.querySelector<HTMLElement>(`[data-command-item="${prevId}"]`)!.getAttribute("aria-selected")).toBe("true");
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
		expect(artifactsRow().getAttribute("aria-selected")).toBe("true");

		// Enter executes route:artifacts, never the displaced issue
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
		expect(navigate).toHaveBeenCalledExactlyOnceWith("/artifacts");
		expect(selectIssue).not.toHaveBeenCalled();
	} finally {
		HTMLElement.prototype.scrollIntoView = origScroll;
	}
});

it("keeps hovered item pinned across late /api/search insertion and resets selection when query changes", async () => {
	let resolveFirst!: (response: Response) => void;
	search
		.mockReturnValueOnce(new Promise((done) => { resolveFirst = done; }))
		.mockResolvedValueOnce(Response.json({ hits: [
			{ kind: "message", id: "top-hit", actor_id: "agent1", feed_seq: 9, title: "主对话", snippet: "校稿置顶" },
		] }));

	type("at");
	const artifactsRow = () => container.querySelector<HTMLElement>('[data-command-item="route:artifacts"]')!;
	act(() => {
		artifactsRow().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 300, clientY: 240 }));
		artifactsRow().dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 300, clientY: 240 }));
	});
	expect(artifactsRow().getAttribute("aria-selected")).toBe("true");

	await advance(200);
	await act(async () => resolveFirst(Response.json({ hits: [
		{ kind: "issue", id: "I779", title: "插队工单", snippet: "at hit" },
	] })));

	// Even if a stationary mouseover fires on the newly inserted row under the cursor, selection stays on route:artifacts
	const insertedRow = container.querySelector<HTMLElement>('[data-command-item="issue:I779"]')!;
	act(() => {
		insertedRow.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, clientX: 300, clientY: 240 }));
		insertedRow.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 300, clientY: 240 }));
	});
	expect(artifactsRow().getAttribute("aria-selected")).toBe("true");
	expect(insertedRow.getAttribute("aria-selected")).toBe("false");

	// Typing a new query resets explicit selection so the new top remote hit becomes active by default
	type("校稿");
	await advance(200);
	expect(commandIds()[0]).toBe("message:top-hit");
	expect(container.querySelector<HTMLElement>('[data-command-item="message:top-hit"]')!.getAttribute("aria-selected")).toBe("true");
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
	expect(selectActor).toHaveBeenCalledWith("agent1", { id: "top-hit", seq: 9 });
});

it("falls back to the first result cleanly if the selected item disappears without query change", async () => {
	const liveStore = new SyncStore();
	liveStore.hydrate(makeBootstrap({
		openIssues: [makeIssue({ id: "I881", title: "同步条目甲" }), makeIssue({ id: "I882", title: "同步条目乙" })],
	}));
	await act(async () => root.render(<CommandPalette open store={liveStore} onClose={() => {}} onSelectIssue={selectIssue} onSelectActor={selectActor} onNavigate={navigate} />));
	input = document.querySelector("input[role=combobox]")!;

	type("同步条目");
	expect(commandIds()).toEqual(["issue:I881", "issue:I882"]);
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
	expect(container.querySelector<HTMLElement>('[data-command-item="issue:I882"]')!.getAttribute("aria-selected")).toBe("true");

	// Selected item disappears from store while query is unchanged -> falls back to index 0 (I881)
	act(() => {
		liveStore.hydrate(makeBootstrap({
			seq: 11,
			openIssues: [makeIssue({ id: "I881", title: "同步条目甲" }), makeIssue({ id: "I883", title: "同步条目丙" })],
		}));
	});
	expect(commandIds()).toEqual(["issue:I881", "issue:I883"]);
	expect(container.querySelector<HTMLElement>('[data-command-item="issue:I881"]')!.getAttribute("aria-selected")).toBe("true");
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
	expect(selectIssue).toHaveBeenCalledExactlyOnceWith("I881");
});

function enter() {
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
}

it("opens local issue numbers immediately and waits for missing archives before opening a mention", async () => {
	const store = new SyncStore();
	store.hydrate(makeBootstrap({ openIssues: [
		makeIssue({ id: "I1201", title: "Audit #201 #1001 #1002 #I1001 #I1002" }),
		makeIssue({ id: "I201", title: "Payment review" }),
	] }));
	await act(async () => root.render(<CommandPalette open store={store} onClose={() => {}} onSelectIssue={selectIssue} />));
	for (const prefix of ["#", "", "I", "#I"]) {
		type(`${prefix}201`);
		expect(commandIds()[0]).toBe("issue:I201");
		enter();
		expect(selectIssue).toHaveBeenLastCalledWith("I201");
	}
	for (const [num, status] of [[1001, "done"], [1002, "cancelled"]] as const) {
		for (const prefix of ["#", "", "I", "#I"]) {
			selectIssue.mockClear();
			search.mockResolvedValueOnce(Response.json({ hits: [
				{ kind: "issue", id: "I1201", title: "Audit #1001 #1002" },
				{ kind: "inbox", id: "inbox:15", ref_id: `I${num}`, sender_id: "user", title: "A reply", snippet: "A reply" },
				{ kind: "issue", id: `I${num}`, title: "Archive", status },
			] }));
			type(`${prefix}${num}`);
			expect(commandIds()).toContain("issue:I1201");
			enter();
			expect(selectIssue).not.toHaveBeenCalled();
			await advance(0);
			expect(commandIds()[0]).toBe(`issue:I${num}`);
			expect(selectIssue).toHaveBeenCalledExactlyOnceWith(`I${num}`);
		}
	}
});

it("keeps Enter from opening a local mention if the remote issue lookup fails", async () => {
	const store = new SyncStore();
	store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I1201", title: "See #1002" })] }));
	await act(async () => root.render(<CommandPalette open store={store} onClose={() => {}} onSelectIssue={selectIssue} />));
	search.mockRejectedValueOnce(new Error("offline"));
	type("#1002");
	enter();
	await advance(0);
	expect(container.querySelector("[data-command-search-error]")).toBeTruthy();
	expect(selectIssue).not.toHaveBeenCalled();
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
	enter();
	expect(selectIssue).toHaveBeenCalledExactlyOnceWith("I1201");
});

it("uses the issue title from a later hit, a comment-only page, or the live rail and keeps the reply anchor", async () => {
	const store = new SyncStore();
	await act(async () => root.render(<CommandPalette open store={store} onClose={() => {}} onSelectIssue={selectIssue} />));
	act(() => {
		seedOwnerRail(store, {
			pending: [makeOwnerRailItem({ id: "I502", title: "Pending report", status: "done", isUnread: true })],
			recent: [makeOwnerRailItem({ id: "I503", title: "Recent report", status: "cancelled" })],
		});
	});
	type("Pending report");
	expect(commandIds()[0]).toBe("issue:I502");
	search.mockResolvedValueOnce(Response.json({ hits: [
		...[500, 501, 502, 503].map((num) => ({
			kind: "inbox", id: `inbox:${num}`, ref_id: `I${num}`, sender_id: "user",
			title: "Reply first line", snippet: "coralreef", issue_title: num === 501 ? "Archive" : undefined,
		})),
		{ kind: "issue", id: "I500", title: "Retired", status: "cancelled", snippet: "Body" },
	] }));
	type("coralreef");
	await advance();
	const rows = Array.from(container.querySelectorAll('[data-command-item^="issue:"]'));
	expect(rows.map((row) => row.querySelector("p")?.textContent)).toEqual([
		"Retired", "Archive", "Pending report", "Recent report",
	]);
	expect(rows.map(row => row.lastElementChild?.textContent)).toEqual(["I500", "I501", "I502", "I503"]);
	expect(rows.every((row) => row.querySelector("p:last-child")?.textContent === "coralreef")).toBe(true);
	enter();
	expect(selectIssue).toHaveBeenCalledExactlyOnceWith("I500", { id: "inbox:500", seq: 500 });
});

it("opens the matching main chat message and cleans clipped report aliases", async () => {
	search.mockResolvedValueOnce(Response.json({ hits: [
		{ kind: "inbox", id: "inbox:10", sender_id: "user", target_actor_id: "root", feed_seq: 1000000010,
			title: "Unique detail", snippet: "Unique detail [[I202]]" },
		{ kind: "issue", id: "I202", title: "Payment review", snippet: "…[deliverables/I202/done-audit.html|I202 Audit report]]" },
		{ kind: "issue", id: "I203", title: "Other review", snippet: "…[deliverables/I203/review.md|Partial title]…" },
		{ kind: "issue", id: "I204", title: "Ledger", snippet: "…ables/I204/ledger.html|Ledger summary]…" },
		{ kind: "issue", id: "I205", title: "Index", snippet: "…[deliverables/I205/appendix.md]…" },
	] }));
	type("Unique detail");
	await advance();
	expect(commandIds()[0]).toBe("inbox:inbox:10");
	expect(container.textContent).toContain("…I202 Audit report");
	expect(container.textContent).toContain("…Partial title…");
	expect(container.textContent).toContain("…Ledger summary…");
	expect(container.textContent).toContain("…appendix.md…");
	expect(container.textContent).not.toMatch(/deliverables\/|ables\/I204|\]\]/);
	enter();
	expect(selectActor).toHaveBeenCalledExactlyOnceWith("root", { id: "inbox:10", seq: 1000000010 });
});

it.each([["深色", "theme:dark"], ["浅色", "theme:light"], ["外观", "theme:light"], ["看板", "route:board"], ["设置", "route:settings"]])(
	"prioritizes the %s action even with more than one page of matching issues", async (q, id) => {
		const store = new SyncStore();
		store.hydrate(makeBootstrap({ openIssues: Array.from({ length: 36 }, (_, i) => makeIssue({ id: "I" + (i + 1), title: q })) }));
		await act(async () => root.render(<CommandPalette open store={store} onClose={vi.fn()} onSelectIssue={selectIssue} onNavigate={navigate} />));
		search.mockResolvedValue(Response.json({ hits: [{ kind: "issue", id: "I70", title: q, snippet: q }] }));
		type(q);
		await advance();
		expect(commandIds()[0]).toBe(id);
		expect(commandIds()).toContain("issue:I70");
		expect(container.textContent).not.toContain("独立库页");
		if (q === "深色") {
			const prev = document.documentElement.dataset.theme;
			try {
				act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
				expect(document.documentElement.dataset.theme).toBe("dark");
				expect(selectIssue).not.toHaveBeenCalled();
			} finally {
				if (prev) document.documentElement.dataset.theme = prev; else delete document.documentElement.dataset.theme;
				localStorage.removeItem("leaf.theme");
			}
		}
	},
);

it.each(["decision-matrix", "decision-matrix.html"])("opens a local tab by %s before search or catalog indexing", async q => {
	const store = new SyncStore(), open = vi.fn(), path = "deliverables/I6/decision-matrix.html";
	store.hydrate(makeBootstrap({ openIssues: [makeIssue({ id: "I6", artifactTabs: [{ id: "t", label: "Matrix", path, kind: "html" }] })] }));
	await act(async () => root.render(<CommandPalette open store={store} onClose={vi.fn()} onOpenArtifactInWorkbench={open} />));
	type(q);
	expect(input.hasAttribute("aria-activedescendant")).toBe(true);
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
	expect(open).toHaveBeenCalledWith("I6", path);
	expect(search).not.toHaveBeenCalled();
});

it.each([["MacIntel", "Option+Enter"], ["Win32", "Alt+Enter"]])("shows the library shortcut only for deliverables on %s", async (platform, key) => {
	vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
	search.mockResolvedValue(Response.json({ hits: [
		{ kind: "code_file", id: "a", file_path: "deliverables/I6/a.md", title: "a.md" },
		{ kind: "docs", id: "b", file_path: "deliverables/b.html", title: "b.html" },
		{ kind: "issue", id: "I42", title: "issue" },
	] }));
	type("mixed-kinds");
	await advance();
	expect(container.textContent).toContain("工单交付物 · I6");
	expect(container.textContent).toContain("交付物 · deliverables/b.html");
	expect(container.textContent).toContain(key + " 独立库页");
	act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
	expect(container.textContent).not.toContain("独立库页");
});

it("gives each navigation route a distinct icon, uses bg-selected focus styling, and avoids echoing route subtitles in the preview pane", async () => {
	const routeIds = ["route:workbench", "route:chat", "route:conversations", "route:board", "route:resources", "route:artifacts", "route:settings"];
	const iconKeys = routeIds.map((id) => container.querySelector(`[data-command-item="${id}"] [data-command-icon]`)?.getAttribute("data-command-icon"));
	expect(iconKeys.every(Boolean)).toBe(true);
	expect(new Set(iconKeys).size).toBe(routeIds.length);

	const activeRow = container.querySelector<HTMLElement>('[data-command-item][aria-selected="true"]')!;
	expect(activeRow.className).toContain("bg-selected");
	expect(activeRow.className).not.toContain("bg-active");

	const listbox = container.querySelector<HTMLElement>('ul[role="listbox"]')!;
	expect(listbox.className).toContain("max-h-[min(32rem,68dvh)]");
	expect(container.querySelector("[data-command-preview]")).toBeNull();

	readingSessions.set("issue:I130", { chat: "bottom" });
	try {
		await act(async () => root.render(<CommandPalette open currentIssueId="I130" store={new SyncStore()} onClose={() => {}} />));
		expect(container.querySelector("[data-command-preview]")).not.toBeNull();
		act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
		const previewText = container.querySelector("[data-command-preview]")?.textContent ?? "";
		expect(previewText).toContain("工作台");
		expect(previewText).not.toContain("待处理与工单列表");
	} finally { readingSessions.delete("issue:I130"); }
});
