// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { readView, resetReadingMemory, savePane } from "@/core/state/reading-memory.ts";
import { singlePane } from "@/core/state/workspace-layout.ts";
import { issueDetailCacheKey } from "@/data/issue-feeds.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { WorkbenchShell, type WorkbenchPaneContext } from "@/features/workbench/WorkbenchShell.tsx";
import { WorkspaceStage } from "@/features/workbench/WorkspaceStage.tsx";
import { makeIssue, makeStore } from "../helpers/fixtures.ts";
import { railItemFromIssue, seedOwnerRail } from "../helpers/owner-rail.ts";

const documents = ["a", "b", "c", "d"].map(id => ({
	id, label: id + ".md", path: "docs/" + id + ".md", kind: "md" as const, updatedAt: 1700000000000,
}));
const issue = makeIssue({ artifactTabs: documents, hasArtifacts: true, artifactCount: documents.length });
const query = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const tab = (id: string) => query('[data-tab-id="' + id + '"]');
const panes = () => [...document.querySelectorAll<HTMLElement>("[data-workspace-pane]")];
const active = () => panes().map(el => el.querySelector<HTMLElement>('[aria-selected="true"]')?.dataset.tabId);
function drag(id: string, target: string, x: number, y: number) {
	fireEvent.dragStart(tab(id));
	const pane = tab(target).closest("[data-workspace-pane]")!;
	const zone = pane.querySelector<HTMLElement>("[data-drop-target]")!;
	zone.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
	const mouse = (type: string) => fireEvent(zone, new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));
	mouse("dragover");
	const preview = query("[data-drop-zone]").dataset.dropZone;
	mouse("drop");
	expect(query("[data-dragging-tab]")).toBeNull();
	return preview;
}

afterEach(() => {
	cleanup();
	resetReadingMemory(true);
	coldCache.clear();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	localStorage.clear();
});

it("tiles the issue and reports, resizes locally, and restores the layout after switching issues", () => {
	vi.stubGlobal("fetch", undefined);
	const store = makeStore({ openIssues: [issue, makeIssue({ id: "I2" })] });
	let ctx!: WorkbenchPaneContext;
	const shell = (id = issue.id) => <WorkbenchShell selectedIssueId={id} store={store} viewportWidth={1280}
		issueDetailPanel={view => { ctx = view; return <div data-detail="" />; }}
		chatPanel={view => <>{view.collaborationTrigger}<button data-collapse="" onClick={view.onCollapseDock} /></>}
		artifactsPanel={view => <div data-viewer={view.activeArtifactTab!.id} />} />;
	const { rerender } = render(shell());
	const detail = query("[data-detail]");
	expect(active()).toEqual(["issue"]);
	expect([...document.querySelectorAll("[data-workspace-tab]")].map(el => el.textContent)).toEqual([
		"工单" + issue.id, ...documents.map(t => t.label),
	]);
	expect(document.querySelectorAll("[data-artifact-tab-new]")).toHaveLength(4);
	expect(query("[data-workspace-header] button[aria-label^='关闭 ']")).toBeNull();
	fireEvent.click(tab("a"));
	expect(detail.closest("[hidden]")).not.toBeNull();
	expect(drag("issue", "a", 10, 50)).toBe("left");
	expect(active()).toEqual(["issue", "a"]);
	expect(drag("b", "issue", 50, 95)).toBe("bottom");
	expect(active()).toEqual(["issue", "b", "a"]);
	expect(drag("c", "a", 50, 90)).toBe("bottom");
	expect(active()).toEqual(["issue", "b", "a", "c"]);
	expect(query("[data-detail]")).toBe(detail);
	expect(document.querySelectorAll("[data-stage-fullscreen-toggle]")).toHaveLength(1);
	expect(document.querySelectorAll("[data-split-pane-close]")).toHaveLength(4);
	expect(document.querySelectorAll('[aria-label="调整上下分屏比例"]')).toHaveLength(2);
	const sash = query('[aria-label="调整左右分屏比例"]');
	const percent = () => sash.getAttribute("aria-valuenow");
	fireEvent.keyDown(sash, { key: "ArrowRight" });
	expect(percent()).toBe("55");
	fireEvent.doubleClick(sash);
	expect(percent()).toBe("50");
	sash.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 500);
	fireEvent.pointerDown(sash, { pointerId: 1, clientX: 500 });
	expect(query("[data-workspace-stage]").dataset.resizing).toBe("true");
	fireEvent.pointerMove(window, { pointerId: 2, clientX: 100 });
	expect(percent()).toBe("50");
	fireEvent.pointerMove(window, { pointerId: 1, clientX: 680 });
	expect(percent()).toBe("68");
	fireEvent.pointerUp(window, { pointerId: 1, clientX: 680 });
	const toggle = () => query("[data-stage-fullscreen-toggle]");
	const rail = query('[data-pane="inbox"]');
	expect(toggle().title).toBe("全屏");
	fireEvent.click(toggle());
	expect(toggle().title).toBe("退出全屏 (Esc)");
	expect(query('[data-pane="chat"]')).toBeNull();
	expect(query("[data-stage-controls] [data-collaboration-trigger]")).toBeTruthy();
	expect(document.querySelectorAll("[data-collaboration-trigger]")).toHaveLength(1);
	expect(query("[data-workbench-shell]").dataset.railFolded).toBe("false");
	fireEvent.click(query("[data-inbox-collapse-toggle]"));
	fireEvent.click(toggle());
	expect(query('[data-pane="chat"]')).toBeTruthy();
	expect(query("[data-workbench-shell]").dataset.railFolded).toBe("true");
	expect(query('[data-pane="inbox"]')).toBe(rail);
	fireEvent.click(query("[data-collapse]"));
	fireEvent.click(query("[data-chat-reopen]"));
	expect(toggle().title).toBe("全屏");
	expect(percent()).toBe("68");
	rerender(shell("I2"));
	expect(active()).toEqual(["issue"]);
	rerender(shell());
	expect(active()).toEqual(["issue", "b", "a", "c"]);
	expect(query("[data-split-resizer]").getAttribute("aria-valuenow")).toBe("68");
	// A multi-tab source cannot create pane 5, but a single-tab source can move.
	expect(drag("d", "issue", 99, 50)).toBe("center");
	expect(panes()).toHaveLength(4);
	expect(drag("b", "a", 50, 5)).toBe("top");
	expect(panes()).toHaveLength(4);
	fireEvent.dragStart(tab("c"));
	fireEvent.drop(tab("a"));
	expect(panes()).toHaveLength(3);
	expect(active()).toContain("c");
	fireEvent.click(query("[data-split-pane-close]"));
	expect(panes()).toHaveLength(2);
	expect(document.querySelectorAll("[data-workspace-tab]")).toHaveLength(5);
	act(() => ctx.openArtifactTab({ id: "other", kind: "txt", path: "other.txt", label: "other.txt" }));
	expect(active()).toContain("other");
	fireEvent.click(query('[aria-label="关闭 other.txt"]'));
	expect(tab("other")).toBeNull();
	expect(tab("issue")).toBeTruthy();
});

it("marks both visible reports after rendering and only auto-reads a closed issue once its tab is visible", async () => {
	vi.useFakeTimers();
	const closed = { ...issue, state: "done" as const, status: "done" as const };
	const store = makeStore({ openIssues: [closed] });
	seedOwnerRail(store, { pending: [railItemFromIssue(closed, { isUnread: true, attentionKind: "unread" })] });
	const reads: { tabSeen?: Record<string, number>; clearManualUnread?: boolean }[] = [];
	const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith("/read")) {
			const body = JSON.parse(String(init?.body));
			reads.push(body);
			return Response.json({ ok: true, issueId: closed.id, tabSeenAt: body.tabSeen });
		}
		if (url.includes("work-file")) return new Response("# Report", { headers: { "content-type": "text/markdown" } });
		return Response.json({ issue: closed, artifactTabs: documents, replies: [], history: [] });
	};
	vi.stubGlobal("fetch", fetchImpl);
	const key = "issue:" + closed.id;
	savePane(key, { mode: "workspace", active: "a", workspace: singlePane(documents.map(t => t.id), "a") }, documents);
	render(<WorkbenchShell selectedIssueId={closed.id} store={store} viewportWidth={1440}
		issueDetailPanel={<div />} artifactsPanel={view => <ArtifactsPane issue={closed} store={store}
			visible={view.artifactsOpen} tabs={view.artifactTabs} activeTabId={view.activeArtifactTab!.id} fetchImpl={fetchImpl} />} />);
	drag("b", "a", 95, 50);
	await act(() => vi.advanceTimersByTimeAsync(500));
	expect(reads.map(r => Object.keys(r.tabSeen ?? {})).flat().sort()).toEqual(["docs/a.md", "docs/b.md"]);
	expect(reads).toHaveLength(2);
	expect(readView(key)?.pane?.workspace?.root.kind).toBe("split");
	drag("issue", "b", 50, 5);
	await act(() => vi.advanceTimersByTimeAsync(500));
	expect(reads).toHaveLength(3);
	expect(reads[2]).toMatchObject({ clearManualUnread: false });
});

it("keeps every native document when the list grows and routes external previews to the focused pane", () => {
	vi.stubGlobal("fetch", undefined);
	const many = Array.from({ length: 10 }, (_, i) => ({ id: "doc-" + i, kind: "txt" as const, label: "file-" + i, path: "file-" + i + ".txt" }));
	const store = makeStore({ openIssues: [{ ...issue, artifactTabs: many }] });
	const handled = vi.fn();
	const shell = (path?: string) => <WorkbenchShell store={store} selectedIssueId={issue.id} viewportWidth={1440}
		artifactOpenRequest={path ? { path, issueId: issue.id } : undefined} onArtifactOpenRequestHandled={handled}
		issueDetailPanel={<div />} artifactsPanel={view => <div data-viewer={view.activeArtifactTab?.id} />} />;
	const { rerender } = render(shell());
	expect(document.querySelectorAll("[data-workspace-tab]")).toHaveLength(11);
	drag("doc-9", "issue", 95, 50);
	rerender(shell("file-3.txt"));
	expect(active()).toEqual(["issue", "doc-3"]);
	fireEvent.click(tab("issue"));
	rerender(shell("file-3.txt"));
	expect(active()).toEqual(["issue", "doc-3"]);
	expect(tab("doc-3").closest("[data-focused]")).toBeTruthy();
	expect(handled).toHaveBeenCalledTimes(2);
	act(() => store.upsertIssue({ ...issue, artifactTabs: [...many, ...documents] }));
	expect(active()).toEqual(["issue", "doc-3"]);
	expect(document.querySelectorAll("[data-workspace-tab]")).toHaveLength(15);
	expect(document.querySelectorAll("[data-split-pane-close]")).toHaveLength(2);
	expect(query("[data-workspace-header] button[aria-label^='关闭 ']")).toBeNull();
});

it("opens reply history in its originating workspace pane, including fullscreen", async () => {
	const store = makeStore({ openIssues: [issue] });
	const paths = ["deliverables/fixture/first.md", "deliverables/fixture/second.md"];
	coldCache.set(issueDetailCacheKey(issue.id, true), { ...issue, replies: paths.map(path => ({ text: `![[${path}]]` })) });
	const requests: string[] = [];
	const fetchImpl = async (input: RequestInfo | URL) => {
		requests.push(decodeURIComponent(String(input)));
		return new Response("# Report", { headers: { "content-type": "text/markdown" } });
	};
	vi.stubGlobal("fetch", fetchImpl);
	render(<WorkbenchShell selectedIssueId={issue.id} store={store} viewportWidth={1440} issueDetailPanel={<div />}
		artifactsPanel={view => <ArtifactsPane issue={issue} store={store} tabs={view.artifactTabs}
			overviewTabs={view.artifactOverviewTabs} historyTabs={view.artifactHistoryTabs}
			activeTabId={view.activeArtifactTab!.id} visible={view.artifactsOpen} onOpenTab={view.openArtifactTab} />} />);
	drag("b", "issue", 95, 50);
	for (const path of paths) {
		fireEvent.click(tab("a"));
		const menu = panes()[1]!.querySelector<HTMLElement>("[data-artifact-history-menu]")!;
		expect(menu.textContent).toBe("历史 (2)");
		const id = "path:" + path;
		expect(tab(id)).toBeNull();
		fireEvent.click(menu);
		const item = query(`[data-artifact-history-item="${id}"]`);
		await act(async () => { fireEvent.focus(item); });
		expect(requests.some(url => url.includes(path))).toBe(true);
		await act(async () => { fireEvent.click(item); });
		expect(active()).toEqual(["a", id]);
		expect(query("[data-artifact-history-item]")).toBeNull();
		fireEvent.click(query("[data-stage-fullscreen-toggle]"));
	}
});

it("reuses the last Markdown preview across tabs and releases it when another document opens", () => {
	vi.stubGlobal("fetch", undefined);
	const store = makeStore({ openIssues: [issue] });
	render(<WorkbenchShell selectedIssueId={issue.id} store={store} viewportWidth={1440}
		issueDetailPanel={<div />} artifactsPanel={view => <div data-preview={view.activeArtifactTab!.id} />} />);
	fireEvent.click(tab("a"));
	const preview = query('[data-preview="a"]');
	preview.scrollTop = 480;
	fireEvent.click(tab("issue"));
	expect(preview.closest("[hidden][inert]")).toBeTruthy();
	fireEvent.click(tab("a"));
	expect(query('[data-preview="a"]')).toBe(preview);
	expect(preview.scrollTop).toBe(480);
	fireEvent.click(tab("b"));
	expect(preview.isConnected).toBe(false);
	expect(query('[data-preview="b"]')).toBeTruthy();
});

it("retains six HTML workspace bodies and marks evicted bodies before releasing their frames", () => {
	const htmlTabs = Array.from({ length: 7 }, (_, index) => ({
		id: "html-" + index, label: "html-" + index, kind: "html" as const, url: "https://example.org/html-" + index + ".html",
	}));
	const store = makeStore({ openIssues: [makeIssue({ id: "workspace-html", artifactTabs: htmlTabs })] });
	const Harness = () => {
		const [layout, setLayout] = useState(() => singlePane(htmlTabs.map(tab => tab.id), htmlTabs[0]!.id));
		return <WorkspaceStage layout={layout} onChange={setLayout} issueId="workspace-html" issue={undefined} tabs={htmlTabs} store={store}
			nativeIds={new Set()} onCloseTab={() => undefined} issuePanel={<div data-workspace-issue-panel="" />}
			renderArtifact={(tab, visible) => <ArtifactsPane tabs={[tab]} activeTabId={tab.id} visible={visible} />}
			windowControls={null} toggleFullscreen={() => undefined} />;
	};
	render(<Harness />);
	const frame = (id: string) => query(`iframe[title="${id}"]`) as HTMLIFrameElement;
	const select = (id: string) => fireEvent.click(tab(id));
	const first = frame("html-0");
	for (const index of [1, 2, 3, 4, 5]) select("html-" + index);
	expect(document.querySelectorAll("[data-workspace-body] iframe")).toHaveLength(6);
	select("html-0");
	expect(frame("html-0")).toBe(first);
	select("html-6");
	expect(document.querySelectorAll("[data-workspace-body] iframe")).toHaveLength(6);
	expect(first.isConnected).toBe(true);
	// The least-recently visited body was released after the seventh tab opened.
	expect(document.querySelector('iframe[title="html-1"]')).toBeNull();
	select("html-1");
	const hiddenBody = document.querySelector('[data-workspace-body="html-6"]');
	expect(hiddenBody?.hasAttribute("hidden")).toBe(true);
	expect(hiddenBody?.hasAttribute("inert")).toBe(true);
});

it("renders historical HTML and Markdown deliverables from pre-bodyUpdatedAt replies with real message kinds and pipe labels", async () => {
	const currentTab = {
		id: "path:deliverables/fixture/final.html",
		label: "终版方案",
		title: "终版方案",
		kind: "html" as const,
		path: "deliverables/fixture/final.html",
		updatedAt: 1_700_000_005_000,
	};
	const multiRoundIssue = makeIssue({
		id: "I9",
		updatedAt: 1_700_000_006_000,
		bodyUpdatedAt: 1_700_000_005_000,
		artifactTabs: [currentTab],
		hasArtifacts: true,
		artifactCount: 1,
	});
	const store = makeStore({ openIssues: [multiRoundIssue] });
	coldCache.set(issueDetailCacheKey(multiRoundIssue.id, true), {
		...multiRoundIssue,
		body: "![[deliverables/fixture/final.html|终版方案]]",
		replies: [
			{
				id: "r1",
				kind: "report",
				role: "agent",
				createdAt: 1_700_000_001_000,
				text: "首轮稿：![[deliverables/fixture/round-1.html|第一轮架构对比]]",
			},
			{
				id: "r2",
				kind: "issue_say",
				role: "agent",
				createdAt: 1_700_000_002_000,
				text: "评审记录：![[deliverables/fixture/round-2.md|第二轮评审纪要]]",
			},
			{
				id: "r3",
				kind: "user",
				role: "user",
				createdAt: 1_700_000_003_000,
				text: "补充日志：![[deliverables/fixture/notes.txt]]",
			},
			{
				id: "r4",
				kind: "report",
				role: "agent",
				createdAt: 1_700_000_006_000,
				text: "最新补充：![[deliverables/fixture/latest-followup.md|最新补充]]",
			},
		],
		unsyncedReplyArtifacts: [
			{
				id: "path:deliverables/fixture/latest-followup.md",
				kind: "md",
				label: "latest-followup.md",
				path: "deliverables/fixture/latest-followup.md",
				replyId: "r4",
				replyAt: 1_700_000_006_000,
			},
		],
	});
	const fetchImpl = async (input: RequestInfo | URL) => {
		const url = decodeURIComponent(String(input));
		if (url.includes("final.html")) return new Response("<!doctype html><h1>终版方案正文</h1>", { headers: { "content-type": "text/html" } });
		if (url.includes("round-1.html")) return new Response("<!doctype html><h1>第一轮历史画布</h1>", { headers: { "content-type": "text/html" } });
		if (url.includes("round-2.md")) return new Response("# 第二轮历史正文\n\n历史 Markdown 渲染正常。", { headers: { "content-type": "text/markdown" } });
		if (url.includes("notes.txt")) return new Response("plain-text-log", { headers: { "content-type": "text/plain" } });
		if (url.includes("latest-followup.md")) return new Response("# 最新补充正文", { headers: { "content-type": "text/markdown" } });
		return new Response("not found", { status: 404 });
	};
	vi.stubGlobal("fetch", fetchImpl);

	render(
		<WorkbenchShell
			selectedIssueId={multiRoundIssue.id}
			store={store}
			viewportWidth={1440}
			issueDetailPanel={<div data-detail="" />}
			artifactsPanel={view => (
				<ArtifactsPane
					issue={multiRoundIssue}
					store={store}
					tabs={view.artifactTabs}
					overviewTabs={view.artifactOverviewTabs}
					historyTabs={view.artifactHistoryTabs}
					activeTabId={view.activeArtifactTab!.id}
					visible={view.artifactsOpen}
					fetchImpl={fetchImpl}
					onOpenTab={view.openArtifactTab}
				/>
			)}
		/>,
	);

	// Open the current HTML artifact first so the workspace header exposes the history menu.
	await act(async () => { fireEvent.click(tab(currentTab.id)); });
	const historyBtn = query("[data-artifact-history-menu]");
	expect(historyBtn.textContent).toBe("历史 (4)");
	fireEvent.click(historyBtn);

	const menuItems = [...document.querySelectorAll<HTMLElement>("[data-artifact-history-item]")];
	expect(menuItems.map(el => el.textContent)).toEqual(["最新补充", "notes.txt", "第二轮评审纪要", "第一轮架构对比"]);

	// 1. Open historical HTML from pre-bodyUpdatedAt reply with kind: "report"
	const htmlHistoryId = "path:deliverables/fixture/round-1.html";
	await act(async () => { fireEvent.click(query(`[data-artifact-history-item="${htmlHistoryId}"]`)); });
	const htmlBody = query(`[data-workspace-body="${htmlHistoryId}"]`);
	const htmlFrame = htmlBody.querySelector<HTMLIFrameElement>('[data-artifact-html] iframe');
	expect(htmlFrame).not.toBeNull();
	expect(htmlFrame?.title).toBe("第一轮架构对比");
	expect(htmlFrame?.getAttribute("srcdoc")).toContain("第一轮历史画布");

	// 2. Open historical Markdown from pre-bodyUpdatedAt reply with kind: "issue_say"
	fireEvent.click(query("[data-artifact-history-menu]"));
	const mdHistoryId = "path:deliverables/fixture/round-2.md";
	await act(async () => { fireEvent.click(query(`[data-artifact-history-item="${mdHistoryId}"]`)); });
	const mdBody = query(`[data-workspace-body="${mdHistoryId}"]`);
	const mdContainer = mdBody.querySelector<HTMLElement>("[data-artifact-markdown]");
	expect(mdContainer).not.toBeNull();
	expect(mdContainer?.textContent).toContain("第二轮历史正文");
	expect(mdContainer?.textContent).toContain("历史 Markdown 渲染正常。");

	// 3. Switch back and forth between current deliverable and historical HTML without losing either view
	await act(async () => { fireEvent.click(tab(currentTab.id)); });
	expect(query(`[data-workspace-body="${currentTab.id}"] [data-artifact-html] iframe`).getAttribute("srcdoc")).toContain("终版方案正文");
	await act(async () => { fireEvent.click(tab(htmlHistoryId)); });
	expect(query(`[data-workspace-body="${htmlHistoryId}"] [data-artifact-html] iframe`).getAttribute("srcdoc")).toContain("第一轮历史画布");
});
