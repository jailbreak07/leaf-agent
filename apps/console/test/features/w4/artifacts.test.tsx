// @vitest-environment jsdom
import type { WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { dedupeArtifactTabs, inferFileArtifactKind, resolveRefAction } from "@/core/state/issue-artifacts.ts";
import { clearAuthRequiredHandler, setAuthRequiredHandler } from "@/data/api.ts";
import { resolveHtmlArtifactUrl } from "@/data/artifact-html-cache.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import {
	loadRecordArtifact,
	loadTextArtifact,
	parseCsv,
	resolveArtifactDownloadUrl,
	resolveImageArtifactUrl,
	resolveOpenInNewTabUrl,
} from "@/features/artifacts/artifact-loader.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { MessageList } from "@/features/chat/MessageList.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeOwnerRailItem, seedOwnerRail } from "../../helpers/owner-rail.ts";
import { flushMicrotasks } from "../../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../../helpers/fixtures.ts";

function makeResponse(body: string, contentType = "text/plain", status = 200): Response {
	return new Response(body, {
		status,
		headers: { "content-type": contentType },
	});
}

describe("W4 Artifacts: ArtifactViewer & ArtifactsPane", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
	});

	it("keeps the old page painted until load and evicts the least recently visited HTML tab", () => {
		const tabs = ["a", "b", "c", "d", "e", "f", "g"].map(id => ({ id, kind: "html" as const, label: id, url: `https://example.org/${id}.html` }));
		const show = (id: string) => {
			act(() => root.render(<ArtifactsPane tabs={tabs} activeTabId={id} />));
			return container.querySelector<HTMLIFrameElement>(`iframe[title="${id}"]`)!;
		};
		const load = (frame: HTMLIFrameElement) => act(() => frame.dispatchEvent(new Event("load")));
		const first = show("a");
		expect(container.querySelector("[data-artifacts-issue-id]")).toBeNull();
		load(first);
		const next = show("b");
		expect(first.closest("[hidden]")).toBeNull();
		expect(first.closest("[inert]")).not.toBeNull();
		load(next);
		expect(first.closest("[hidden]")).not.toBeNull();
		for (const id of ["c", "d", "e", "f"]) load(show(id));
		expect(container.querySelectorAll("iframe")).toHaveLength(6);
		expect(show("a")).toBe(first);
		expect(first.closest("[inert]")).toBeNull();
		load(show("g"));
		expect(next.isConnected).toBe(false);
		expect(container.querySelectorAll("iframe")).toHaveLength(6);
	});

	it("reactivates retained HTML after an identical background refresh without a second load or bridge ready", async () => {
		const cache = new ColdCache();
		const html = `<button>Run</button><!--${"x".repeat(416_000)}-->`;
		const fetchImpl = vi.fn(async () => makeResponse(html, "text/html"));
		const show = async (activeTabId: string, updatedAt = 1) => {
			const tabs = ["large", "second", "third"].map(id => ({
				id, label: id, kind: "html" as const, path: `deliverables/${id}.html`, updatedAt: id === "large" ? updatedAt : 1,
			}));
			act(() => root.render(<ArtifactsPane tabs={tabs} activeTabId={activeTabId} cache={cache} fetchImpl={fetchImpl} />));
			await flushMicrotasks();
			return container.querySelector<HTMLIFrameElement>(`iframe[title="${activeTabId}"]`)!;
		};
		const frames = new Map<string, HTMLIFrameElement>();
		for (const id of ["large", "second", "third"]) {
			const frame = await show(id);
			frames.set(id, frame);
			expect(frame.srcdoc).toContain("<button>Run</button>");
			act(() => frame.dispatchEvent(new Event("load")));
			expect(frame.closest("[inert], [hidden]")).toBeNull();
		}
		await show("third", 2);
		expect(container.querySelector('iframe[title="large"]')).toBe(frames.get("large"));
		for (const id of ["large", "second", "third", "large"]) {
			const frame = await show(id, 2);
			expect(frame).toBe(frames.get(id));
			expect(frame.closest("[inert], [hidden]")).toBeNull();
			for (const other of frames.values()) if (other !== frame) expect(other.closest("[hidden][inert]")).not.toBeNull();
		}
	});

	it("bounds the outgoing tab even without paint or load, cancelling stale cutovers on rapid switches", () => {
		vi.useFakeTimers();
		try {
			const tabs = ["first", "slow", "latest"].map(id => ({ id, label: id, kind: "html" as const, url: `https://example.org/${id}` }));
			const show = (activeTabId: string) => {
				act(() => root.render(<ArtifactsPane tabs={tabs} activeTabId={activeTabId} />));
				return container.querySelector<HTMLIFrameElement>(`iframe[title="${activeTabId}"]`)!;
			};
			const first = show("first");
			act(() => first.dispatchEvent(new Event("load")));
			const slow = show("slow");
			act(() => { vi.advanceTimersByTime(400); });
			const latest = show("latest");
			act(() => slow.dispatchEvent(new Event("load")));
			act(() => { vi.advanceTimersByTime(300); });
			expect(first.closest("[hidden]")).toBeNull();
			expect(latest.closest("[inert]")).not.toBeNull();
			act(() => { vi.advanceTimersByTime(300); });
			expect(first.closest("[hidden][inert]")).not.toBeNull();
			expect(latest.closest("[inert], [hidden]")).toBeNull();
			expect(show("slow")).toBe(slow);
			expect(slow.closest("[inert], [hidden]")).toBeNull();
		} finally { vi.useRealTimers(); }
	});

	it("uses explicit preview state for the fullscreen icon and hides the duplicate issue link", async () => {
		const shell = document.createElement("div");
		shell.setAttribute("data-workbench-shell", "");
		shell.dataset.chatMode = "dock";
		const chat = document.createElement("aside");
		chat.dataset.pane = "chat";
		shell.append(container);
		document.body.append(shell);
		const tabs: WireArtifactTab[] = [{ id: "report", kind: "md", label: "报告", path: "deliverables/I3501/report.md" }];
		const onToggleDominant = vi.fn(() => {
			shell.dataset.chatMode = "collapsed";
			chat.classList.add("hidden");
		});
		shell.append(chat);
		act(() => root.render(<ArtifactsPane issueId="I3501" tabs={tabs} isDominant onToggleDominant={onToggleDominant} onReturnToIssue={vi.fn()} onOpenIssue={vi.fn()} headerTrailing={<span />} />));
		await act(async () => { await flushMicrotasks(); });
		const toggle = container.querySelector<HTMLButtonElement>("[data-dominant-toggle]")!;
		expect(toggle.getAttribute("aria-label")).toBe("退出全屏，恢复分栏预览");
		expect(container.querySelector("[data-artifact-open-issue]")).toBeNull();
		act(() => toggle.click());
		expect(onToggleDominant).toHaveBeenCalledTimes(1);
		act(() => root.render(<ArtifactsPane issueId="I3501" tabs={tabs} isDominant onToggleDominant={onToggleDominant} onReturnToIssue={vi.fn()} onOpenIssue={vi.fn()} headerTrailing={<span />} />));
		await act(async () => { await flushMicrotasks(); });
		expect(toggle.getAttribute("aria-label")).toBe("退出全屏，恢复分栏预览");
		act(() => root.render(<ArtifactsPane issueId="I3501" tabs={tabs} onToggleDominant={onToggleDominant} onOpenIssue={vi.fn()} />));
		await act(async () => { await flushMicrotasks(); });
		expect(container.querySelector("[data-artifact-open-issue]")).not.toBeNull();
		shell.remove();
	});

	it("keeps pending requests and follow-up controls out of the desktop issue preview", () => {
		const store = makeStore(), issueId = "I9";
		const request = { issueId, inboxSeq: 1, requestNum: 1, requestRef: "Q1", senderId: "root", summary: "**Approve?** ![[decision.html]]",
			createdAt: 1, resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null };
		seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: issueId, openRequestCount: 1, openRequests: [request] })] });
		const tabs: WireArtifactTab[] = [{ id: "t", kind: "html", label: "Decision", url: "https://example.org/decision.html" }];
		for (const isDominant of [false, true]) {
			act(() => root.render(<ArtifactsPane store={store} issueId={issueId} draftKey="leaf:draft:issue:I9" tabs={tabs}
				isDominant={isDominant} onReturnToIssue={vi.fn()} onOpenIssue={vi.fn()} />));
			expect(container.querySelector(`header [data-artifacts-issue-id="${issueId}"]`)?.textContent).toBe(issueId);
			const frame = container.querySelector("[data-artifacts-body] iframe")!;
			const stage = container.querySelector("[data-artifacts-body]")!.firstElementChild!;
			for (const element of [stage.parentElement!, stage, stage.firstElementChild!, frame.closest("[data-frame-host]")!, frame]) {
				expect(element.classList.contains("min-w-0")).toBe(true);
				expect(element.classList.contains("w-full")).toBe(true);
			}
			expect(container.querySelector("[data-open-requests-strip], [data-artifacts-followup-bar], textarea")).toBeNull();
			expect(container.textContent).not.toContain("Approve?");
		}
	});

	it("passes the source issue through body, reply, chat and pane links for the same HTML", async () => {
		const path = "deliverables/I1/共同方案.html", body = `![[${path}]]`;
		const issue = makeIssue({ id: "I2", bodyPreview: body });
		const reply = { id: "msg1", threadId: "issue:I2", issueId: "I2", text: "![[deliverables/I1/extra.htm]]", senderId: "root", role: "assistant" as const, createdAt: 1 };
		const store = makeStore({ openIssues: [issue] }), cache = new ColdCache();
		const fetchImpl: typeof fetch = async () => jsonRes({ ...issue, body, replies: [reply] });
		act(() => root.render(<IssueDetailPane issueId="I2" store={store} cache={cache} fetchImpl={fetchImpl} showReplies />));
		await flushMicrotasks();
		expect(container.querySelector('[data-issue-header-id="I2"]')?.textContent).toBe("I2");
		const issues = () => [...container.querySelectorAll<HTMLAnchorElement>('[data-ref-action="open-tab"], [data-artifacts-open-tab]')]
			.map(a => new URL(a.href).searchParams.get("issueId"));
		expect(issues()).toEqual(["I2", "I2"]);
		act(() => root.render(<MessageList messages={[{ ...reply, text: body }]} activeIssueId="I2" store={store} />));
		expect(issues()).toEqual(["I2"]);
		const tabs: WireArtifactTab[] = [{ id: "t", kind: "html", label: "共享", path }];
		for (const issueId of ["I2", "I1", undefined]) {
			act(() => root.render(<ArtifactsPane issueId={issueId} tabs={tabs} store={store} cache={cache} fetchImpl={fetchImpl} />));
			await flushMicrotasks();
			expect(issues()).toEqual([issueId ?? "I1"]);
			expect(container.querySelector("[data-artifacts-issue-id]")?.textContent).toBe(issueId ?? "I1");
		}
	});

	it("keeps literal directory paths distinct through navigation, tab deduplication and cached Gateway requests", async () => {
		const entries = ["验收#2.md", "报价 单.md", "报价%20单.md", "README%2Emd", "README.md", "验收#L1-L2.md"]
			.map(name => ({ name, path: `/docs/${name}` }));
		const cache = new ColdCache(), requests: string[] = [], tabs: WireArtifactTab[] = [];
		const fetchImpl: typeof fetch = async input => {
			const url = new URL(String(input), "http://localhost");
			const path = url.searchParams.get("path");
			if (path === "/docs") return Response.json({ kind: "directory", entries });
			requests.push(url.pathname + url.search);
			return makeResponse(String(path));
		};
		const onRefClick = (ref: string) => {
			const action = resolveRefAction(ref);
			if (action?.kind === "artifact") tabs.push(action.tab);
		};
		const tab: WireArtifactTab = { id: "docs", kind: "txt", label: "docs", path: "/docs" };
		act(() => root.render(<ArtifactViewer tab={tab} cache={cache} fetchImpl={fetchImpl} onRefClick={onRefClick} />));
		await flushMicrotasks();
		for (const button of container.querySelectorAll<HTMLButtonElement>("li button")) act(() => button.click());
		expect(dedupeArtifactTabs([tabs]).map(t => t.path)).toEqual(entries.map(e => e.path));
		for (const [index, { name, path }] of entries.entries()) {
			const opened = tabs[index]!;
			expect(opened).toMatchObject({ id: `path:${path}`, label: name, kind: name.endsWith(".md") ? "md" : "code" });
			expect(resolveRefAction(path, "route")).toEqual({ kind: "artifact", tab: opened });
			expect((await loadTextArtifact(opened, { cache, fetchImpl })).text).toBe(path);
		}
		for (const opened of tabs) expect((await loadTextArtifact(opened, { cache, fetchImpl })).text).toBe(opened.path);
		expect(requests).toEqual(entries.map(e => `/api/work-file?path=${encodeURIComponent(e.path)}`));
		expect(resolveRefAction("/docs/报价%20单.md#L1-L2")).toEqual({ kind: "artifact", tab: tabs[1] });
	});

	it.each([200, 402])("shows the full directory count and opens later entries among %i files", async (total) => {
		const tab: WireArtifactTab = { id: "docs", kind: "txt", label: "docs", path: "/docs" };
		const files = Array.from({ length: total }, (_, i) => ({ name: String(i + 1), path: `/docs/${i + 1}` }));
		const onRefClick = vi.fn(), offsets: number[] = [];
		const fetchImpl: typeof fetch = async (input) => {
			const url = new URL(String(input), "http://localhost");
			const offset = Number(url.searchParams.get("offset"));
			offsets.push(offset);
			return Response.json({ kind: "directory", total, truncated: offset + 200 < total, entries: files.slice(offset, offset + 200) });
		};
		act(() => root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} onRefClick={onRefClick} />));
		await flushMicrotasks();
		const more = () => Array.from(container.querySelectorAll("button")).find(b => b.textContent === "加载更多");
		expect(container.querySelectorAll("li")).toHaveLength(200);
		for (let i = 200; i < total; i += 200) {
			expect(container.textContent).toContain(`已显示 ${i} / 共 ${total} 项`);
			act(() => more()!.click());
			await flushMicrotasks();
			act(() => container.querySelectorAll<HTMLButtonElement>("li button")[i]!.click());
			expect(onRefClick).toHaveBeenLastCalledWith(`/docs/${i + 1}`);
		}
		expect(offsets).toEqual(total === 200 ? [0] : [0, 200, 400]);
		expect(more()).toBeUndefined();
		expect(container.textContent).toContain(`共 ${total} 项`);
		expect(container.textContent).not.toContain("已显示");
		act(() => container.querySelector<HTMLButtonElement>("li:last-child button")!.click());
		expect(onRefClick).toHaveBeenLastCalledWith(`/docs/${total}`);
	});

	it.each(["audit.log", "audit.txt"])("preserves warnings and original numbering in %s", async (path) => {
		const text = "[ERROR]: PAYMENT_REJECTED\n[WARN]: DO_NOT_RETRY\n\n1001. 已结算\n1007. 暂缓付款\n";
		const tab = { id: path, kind: inferFileArtifactKind(path), label: path, path };
		act(() => {
			root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={async () => makeResponse(text)} />);
		});
		await flushMicrotasks();
		expect(container.querySelector("pre")?.textContent).toBe(text);
	});

	it.each([
		["payments.tsv", "客户\t金额\t状态\n甲\t12,000\t暂缓付款\n乙\t600\t可付款"],
		["payments.csv", '客户,金额,状态\r\n甲,"12,000",暂缓付款\r\n乙,600,可付款'],
		["payments.TSV", "客户,编号\t金额\n甲\t12,000\t暂缓付款\n乙\t600\t可付款"],
	])("keeps payment amounts and status visible for %s", async (path, text) => {
		const tab: WireArtifactTab = { id: path, kind: "csv", label: "对账表", path };
		act(() => {
			root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={async () => makeResponse(text)} />);
		});
		await flushMicrotasks();
		expect(container.textContent).toContain("共 2 行 · 3 列");
		expect(Array.from(container.querySelectorAll("tbody tr"), row =>
			Array.from(row.querySelectorAll("td"), cell => cell.textContent),
		)).toEqual([["1", "甲", "12,000", "暂缓付款"], ["2", "乙", "600", "可付款"]]);
	});

	it("preserves quoted separators, escaped quotes, line breaks and empty fields", () => {
		expect(parseCsv('\uFEFF"a,b"\tc\r\n"甲\t""乙""\n丙"\t12,000\r\n\t')).toEqual([
			["a,b", "c"], ['甲\t"乙"\n丙', "12,000"], ["", ""],
		]);
		expect(parseCsv('a,,b,\r\n12",,"a,b",\r\n""', ",")).toEqual([
			["a", "", "b", ""], ['12"', "", "a,b", ""], [""],
		]);
		expect(parseCsv("\t\t", "\t")).toEqual([["", "", ""]]);
	});

	it("renders all 6 artifact categories correctly (md/txt, html via FrameHost, image raw URL, csv, code/diff, record expired 200)", async () => {
		const cache = new ColdCache();

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("spec.md")) {
				return makeResponse("# 架构蓝图\n\n正文段落内容。", "text/markdown");
			}
			if (url.includes("metrics.csv")) {
				return makeResponse('name,score,note\n"alpha,1",98,ok\nbeta,95,good', "text/csv");
			}
			if (url.includes("patch.diff")) {
				return makeResponse("@@ -1,2 +1,2 @@\n-old line\n+new line\n context", "text/plain");
			}
			if (url.includes("/api/record/tool2910442")) {
				return makeResponse(
					JSON.stringify({
						name: "tool2910442",
						kind: "tool",
						text: "[tool2910442 output expired]",
						expired: true,
						from: 0,
						next: null,
						total: 28,
					}),
					"application/json",
					200,
				);
			}
			return makeResponse("ok", "text/plain");
		}) as unknown as typeof fetch;

		// 1. Markdown
		const mdTab: WireArtifactTab = { id: "t-md", kind: "md", label: "spec.md", path: "docs/spec.md" };
		act(() => {
			root.render(<ArtifactViewer tab={mdTab} cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-artifact-markdown]")).not.toBeNull();
		expect(container.textContent).toContain("架构蓝图");
		expect(container.textContent).toContain("正文段落内容");

		// 2. HTML via FrameHost (strictly sandbox="allow-scripts", no allow-same-origin, full-height fill)
		const htmlTab: WireArtifactTab = {
			id: "t-html",
			kind: "html",
			label: "report.html",
			path: "out/report.html",
		};
		act(() => {
			root.render(<ArtifactViewer tab={htmlTab} issueId="I3501" cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		const htmlWrapper = container.querySelector<HTMLDivElement>("[data-artifact-html]");
		const frameHost = container.querySelector<HTMLDivElement>("[data-frame-host]");
		const iframe = container.querySelector("iframe");
		expect(htmlWrapper?.className).toContain("flex-1");
		expect(htmlWrapper?.className).toContain("min-h-0");
		expect(htmlWrapper?.className).toContain("h-full");
		expect(frameHost?.getAttribute("data-frame-fill")).toBe("true");
		expect(iframe).not.toBeNull();
		expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
		expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
		expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
		expect(iframe?.getAttribute("src")).toContain("/api/deliverables/out%2Freport.html/1/page");
		expect(iframe?.className).toContain("h-full");
		expect(iframe?.className).toContain("flex-1");
		expect(iframe?.style.height).toBe("");

		// 3. Image (direct <img> via /api/deliverables/:path/1/raw, NEVER /page)
		const imgTab: WireArtifactTab = {
			id: "t-img",
			kind: "image",
			label: "preview.png",
			path: "shots/preview.png",
		};
		act(() => {
			root.render(<ArtifactViewer tab={imgTab} cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		const img = container.querySelector("img");
		expect(img).not.toBeNull();
		expect(img?.getAttribute("src")).toContain("/api/deliverables/shots%2Fpreview.png/1/raw");
		expect(img?.getAttribute("src")).not.toContain("/page");

		// 4. CSV
		const csvTab: WireArtifactTab = { id: "t-csv", kind: "csv", label: "metrics.csv", path: "data/metrics.csv" };
		act(() => {
			root.render(<ArtifactViewer tab={csvTab} cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-artifact-csv]")).not.toBeNull();
		expect(container.querySelectorAll("tbody tr").length).toBe(2);
		expect(container.textContent).toContain("alpha,1");

		// 5. Diff
		const diffTab: WireArtifactTab = { id: "t-diff", kind: "diff", label: "patch.diff", path: "patch.diff" };
		act(() => {
			root.render(<ArtifactViewer tab={diffTab} cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		expect(container.querySelector('[data-diff-line="add"]')?.textContent).toContain("+new line");
		expect(container.querySelector('[data-diff-line="del"]')?.textContent).toContain("-old line");
		expect(container.querySelector('[data-diff-line="hunk"]')?.textContent).toContain("@@ -1,2 +1,2 @@");

		// 6. Record (HTTP 200 expired placeholder)
		const recordTab: WireArtifactTab = {
			id: "t-rec",
			kind: "record",
			label: "tool2910442",
			recordId: "tool2910442",
		};
		act(() => {
			root.render(<ArtifactViewer tab={recordTab} cache={cache} fetchImpl={fetchImpl} />);
		});
		await flushMicrotasks();
		const expiredEl = container.querySelector("[data-record-expired]");
		expect(expiredEl).not.toBeNull();
		expect(expiredEl?.textContent).toContain("tool2910442");
		expect(expiredEl?.textContent).toContain("已过期");
		expect(expiredEl?.textContent).toContain("[tool2910442 output expired]");
	});

	it("aborts in-flight fetch via AbortSignal when switching tabs quickly so stale content never overwrites", async () => {
		const cache = new ColdCache();
		let slowSignal: AbortSignal | undefined;
		let resolveSlow: ((res: Response) => void) | undefined;

		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("slow.md")) {
				slowSignal = init?.signal ?? undefined;
				return new Promise<Response>((resolve, reject) => {
					resolveSlow = resolve;
					init?.signal?.addEventListener("abort", () => {
						const err = new Error("Aborted");
						err.name = "AbortError";
						reject(err);
					});
				});
			}
			return Promise.resolve(makeResponse("# 快速文档 B", "text/markdown"));
		}) as unknown as typeof fetch;

		const tabSlow: WireArtifactTab = { id: "slow", kind: "md", label: "slow.md", path: "slow.md" };
		const tabFast: WireArtifactTab = { id: "fast", kind: "md", label: "fast.md", path: "fast.md" };

		act(() => {
			root.render(<ArtifactViewer tab={tabSlow} cache={cache} fetchImpl={fetchImpl} />);
		});
		expect(slowSignal).toBeDefined();
		expect(slowSignal?.aborted).toBe(false);

		// Immediately switch to tabFast before tabSlow resolves
		act(() => {
			root.render(<ArtifactViewer tab={tabFast} cache={cache} fetchImpl={fetchImpl} />);
		});
		expect(slowSignal?.aborted).toBe(true);

		// Even if slow promise tries to resolve later, fast content stays rendered
		resolveSlow?.(makeResponse("# 过期慢文档 A", "text/markdown"));
		await flushMicrotasks();

		expect(container.textContent).toContain("快速文档 B");
		expect(container.textContent).not.toContain("过期慢文档 A");
	});

	it("runs the active viewer actions from the keyboard-accessible overflow menu", async () => {
		const writeText = vi.fn(async () => undefined);
		const previous = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		try {
			const fetchImpl = vi.fn(async () => makeResponse("# First", "text/markdown"));
			const tabs: WireArtifactTab[] = [{ id: "a", kind: "md", label: "First", path: "deliverables/I2/report.md" }];
			await act(async () => root.render(<ArtifactsPane tabs={tabs} cache={new ColdCache()} fetchImpl={fetchImpl} />));
			const more = container.querySelector<HTMLButtonElement>('[aria-label="更多操作"]')!;
			const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]'));
			act(() => more.click());
			expect(items().map(el => el.textContent)).toEqual(["刷新预览", "复制内容", "下载文件"]);
			expect(document.activeElement).toBe(items()[0]);
			await act(async () => { items()[1]!.click(); await flushMicrotasks(); });
			expect(writeText).toHaveBeenCalledWith("# First");
			expect(items()[1]?.textContent).toBe("已复制");
			const download = container.querySelector<HTMLAnchorElement>("[data-artifact-download]")!;
			const clicked = vi.fn((e: Event) => e.preventDefault());
			download.addEventListener("click", clicked);
			act(() => items()[2]!.click());
			expect(clicked).toHaveBeenCalledTimes(1);
			expect(items()).toHaveLength(0);
			act(() => more.click());
			fetchImpl.mockClear();
			await act(async () => { items()[0]!.click(); await flushMicrotasks(); });
			expect(fetchImpl).toHaveBeenCalled();
			expect(items()).toHaveLength(0);
		} finally {
			if (previous) Object.defineProperty(navigator, "clipboard", previous);
			else Reflect.deleteProperty(navigator, "clipboard");
		}
	});

	it("reveals a newly selected deliverable without moving focus or resetting scroll on other renders", async () => {
		const tabs: WireArtifactTab[] = Array.from({ length: 5 }, (_, i) => ({ id: String(i), label: `report-${i}.png`, path: `report-${i}.png`, kind: "image" }));
		const render = (id: string) => act(async () => root.render(<ArtifactsPane tabs={[...tabs]} activeTabId={id} />));
		await render("0");
		const buttons = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
		const list = container.querySelector<HTMLElement>('[role="tablist"]')!;
		Object.defineProperties(list, { clientWidth: { value: 180 }, scrollWidth: { value: 360, configurable: true } });
		const edges = (left: number) => {
			list.scrollLeft = left;
			list.dispatchEvent(new Event("scroll"));
			return [list.hasAttribute("data-fade-left"), list.hasAttribute("data-fade-right")];
		};
		expect(edges(0)).toEqual([false, true]);
		expect(edges(100)).toEqual([true, true]);
		expect(edges(180)).toEqual([true, false]);
		Object.defineProperty(list, "scrollWidth", { value: 180 });
		expect(edges(0)).toEqual([false, false]);
		const reveal = vi.fn();
		buttons[4]!.parentElement!.scrollIntoView = reveal;
		const focus = document.activeElement;
		await render("4");
		expect(buttons[4]!.getAttribute("aria-selected")).toBe("true");
		expect(reveal).toHaveBeenCalledWith({ behavior: "auto", block: "nearest", inline: "nearest" });
		expect(document.activeElement).toBe(focus);
		await render("4");
		expect(reveal).toHaveBeenCalledTimes(1);
	});

	it("supports tab switching, dominant toggle, and dismissedIssue callback in ArtifactsPane", async () => {
		const cache = new ColdCache();
		const store = new SyncStore();
		const onDismissIssue = vi.fn();
		const onClose = vi.fn();
		const onToggleDominant = vi.fn();

		const fetchImpl = vi.fn(async () => makeResponse("# 方案说明", "text/markdown")) as unknown as typeof fetch;

		const issue: WireIssueSummary = {
			id: "I3501",
			title: "多 Tab 阅览窗验证",
			state: "open",
			priority: 1,
			assigneeId: "agent209",
			updatedAt: 1796512450000,
			hasArtifacts: true,
			artifactCount: 2,
			artifactTabs: [
				{ id: "tab-1", kind: "md", label: "readme.md", path: "readme.md" },
				{ id: "tab-2", kind: "image", label: "ui.png", path: "ui.png" },
			],
			sources: [],
		};

		act(() => {
			root.render(
				<ArtifactsPane
					issue={issue}
					cache={cache}
					fetchImpl={fetchImpl}
					store={store}
					onToggleDominant={onToggleDominant}
					onDismissIssue={onDismissIssue}
					onClose={onClose}
				/>,
			);
		});
		await flushMicrotasks();

		expect(container.querySelectorAll('[role="tab"]').length).toBe(2);
		expect(container.textContent).toContain("方案说明");

		// Switch to image tab
		act(() => {
			(container.querySelector('[data-tab-id="tab-2"]') as HTMLButtonElement | null)?.click();
		});
		await flushMicrotasks();
		expect(container.querySelector("img")?.getAttribute("src")).toContain("ui.png");

		// Dominant toggle button
		act(() => {
			(container.querySelector("[data-dominant-toggle]") as HTMLButtonElement | null)?.click();
		});
		expect(onToggleDominant).toHaveBeenCalledTimes(1);

		// Close pane triggers onDismissIssue("I3501") + onClose
		act(() => {
			(container.querySelector("[data-artifacts-close]") as HTMLButtonElement | null)?.click();
		});
		expect(onDismissIssue).toHaveBeenCalledWith("I3501");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("routes loadTextArtifact through apiFetch and triggers 401 authRequiredHandler", async () => {
		const cache = new ColdCache();
		const onAuthRequired = vi.fn();
		setAuthRequiredHandler(onAuthRequired);

		const fetchImpl = vi.fn(async () =>
			makeResponse(JSON.stringify({ code: "signin", error: "需要重新登录" }), "application/json", 401),
		) as unknown as typeof fetch;

		try {
			await expect(
				loadTextArtifact(
					{ id: "t-unauth", kind: "md", label: "secret.md", path: "secret.md" },
					{ cache, fetchImpl },
				),
			).rejects.toThrow("需要重新登录");
			expect(onAuthRequired).toHaveBeenCalledWith("需要重新登录");
		} finally {
			clearAuthRequiredHandler(onAuthRequired);
		}
	});

	it("blocks unsafe image URLs (javascript:, data:, //) and truncates oversized CSV (>500 rows) and Code (>2000 lines)", async () => {
		const cache = new ColdCache();

		// 1. Unsafe image URLs must be blocked without rendering <a> or <img>
		for (const badUrl of [
			"javascript:alert(1)",
			"data:image/svg+xml,<svg onload=alert(1)>",
			"//attacker.example/evil.png",
		]) {
			const badImgTab: WireArtifactTab = {
				id: `img-${badUrl}`,
				kind: "image",
				label: "evil.png",
				url: badUrl,
			};
			act(() => {
				root.render(<ArtifactViewer tab={badImgTab} cache={cache} />);
			});
			expect(container.querySelector("[data-artifact-image-blocked]")).not.toBeNull();
			expect(container.querySelector("a")).toBeNull();
			expect(container.querySelector("img")).toBeNull();
		}

		// 2. Large CSV (> 500 rows) is capped at 500 rendered body rows with truncation notice
		const bigCsv = ["col1,col2", ...Array.from({ length: 650 }, (_, i) => `row-${i},${i}`)].join("\n");
		const bigCode = Array.from({ length: 2300 }, (_, i) => `const line_${i} = ${i};`).join("\n");
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("big.csv")) return makeResponse(bigCsv, "text/csv");
			return makeResponse(bigCode, "text/plain");
		}) as unknown as typeof fetch;

		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "big-csv", kind: "csv", label: "big.csv", path: "big.csv" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-csv-truncated]")).not.toBeNull();
		expect(container.querySelectorAll("tbody tr").length).toBe(500);

		// 3. Large code renders just the visible window
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "big-code", kind: "code", label: "big.ts", path: "big.ts" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();
		expect(Number(container.querySelector("[data-code-lines]")?.getAttribute("data-code-lines"))).toBeGreaterThan(2000);
		expect(container.querySelectorAll("[data-artifact-code='code'] .leading-relaxed").length).toBeLessThan(100);
	});

	it("aligns work-file JSON, uploaded /api/files/:id, /api/deliverables raw/page, and /api/record/:name + /api/notes/:id fallback with real leaf-vnext Gateway", async () => {
		const cache = new ColdCache();
		const requestedUrls: string[] = [];

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url.includes("/api/work-file?path=docs%2Fguide.md")) {
				return makeResponse(
					JSON.stringify({
						path: "docs/guide.md",
						name: "guide.md",
						kind: "markdown",
						text: "# 真实工作文件\n\n来自 /api/work-file JSON 包装。",
						size: 48,
						hash: "abc123",
						mtime: 1796512450000,
					}),
					"application/json",
				);
			}
			if (url === "/api/files/up-77") {
				return makeResponse("上传附件正文内容", "text/markdown");
			}
			if (url.includes("/api/deliverables/deliver%2Fpage.html/1/page")) {
				return makeResponse("<!doctype html><html><body>Page</body></html>", "text/html", 200);
			}
			if (url.includes("/api/deliverables/deliver%2Fchart.png/1/raw")) {
				return new Response(null, { status: 200, headers: { "content-type": "image/png", "content-length": "128" } });
			}
			if (url.includes("/api/record/note88")) {
				return makeResponse(
					JSON.stringify({ code: "NOT_FOUND", error: "Record not found: note88" }),
					"application/json",
					404,
				);
			}
			if (url.includes("/api/notes/note88")) {
				return makeResponse(
					JSON.stringify({
						note: {
							id: "note88",
							actor_id: "agent1",
							text: "来自 /api/notes/note88 的笔记正文",
							summary: "架构笔记",
							sources: [],
							trace_id: null,
							created_at: 1796512450000,
						},
						chain: [],
						issues: [],
						backlinks: [],
					}),
					"application/json",
				);
			}
			return makeResponse("not found", "text/plain", 404);
		}) as unknown as typeof fetch;

		// 1. Real WireWorkFile JSON from /api/work-file
		const workFile = await loadTextArtifact(
			{ id: "wf1", kind: "md", label: "guide.md", path: "docs/guide.md" },
			{ cache, fetchImpl },
		);
		expect(workFile.text).toContain("真实工作文件");
		expect(workFile.sizeBytes).toBe(48);

		// 2. Uploaded file uses real single-segment /api/files/:id (never retired /api/files/:msg/:idx)
		const uploaded = await loadTextArtifact(
			{ id: "mf1", kind: "md", label: "summary.md", url: "/api/files/up-77" },
			{ cache, fetchImpl },
		);
		expect(uploaded.text).toBe("上传附件正文内容");
		expect(requestedUrls).toContain("/api/files/up-77");
		expect(requestedUrls.some((u) => /\/api\/files\/[^/]+\/\d+/.test(u))).toBe(false);

		// 2b. Missing path/url fails closed without hitting retired /api/files/:msg/:idx
		await expect(
			loadTextArtifact({ id: "mf-missing", kind: "md", label: "orphan.md" }, { cache, fetchImpl }),
		).rejects.toMatchObject({ code: "missing_path" });

		// 3. HTML deliverable resolves /api/deliverables/:path/1/page
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "mf2", kind: "html", label: "page.html", path: "deliver/page.html" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();
		expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("Page");

		// 4. Image deliverable resolves /api/deliverables/:path/1/raw
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "mf3", kind: "image", label: "chart.png", path: "deliver/chart.png" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();
		expect(container.querySelector("img")?.getAttribute("src")).toContain(
			"/api/deliverables/deliver%2Fchart.png/1/raw",
		);

		// 5. Record 404 falls back to /api/notes/:id
		const noteRec = await loadRecordArtifact(
			{ id: "rec-note", kind: "record", label: "note88", recordId: "note88" },
			{ cache, fetchImpl },
		);
		expect(noteRec.kind).toBe("note");
		expect(noteRec.text).toContain("来自 /api/notes/note88 的笔记正文");
		expect(noteRec.author).toBe("agent1");

		// 6. Direct URL helpers rewrite /api/deliverables/.../page -> /raw for images
		expect(
			resolveImageArtifactUrl({
				id: "img-rewrite",
				kind: "image",
				label: "pic.png",
				url: "/api/deliverables/shots%2Fpic.png/1/page",
			}),
		).toBe("/api/deliverables/shots%2Fpic.png/1/raw");
		expect(
			resolveHtmlArtifactUrl({
				id: "html-path",
				kind: "html",
				label: "index.html",
				path: "deliver/index.html",
			}),
		).toBe("/api/deliverables/deliver%2Findex.html/1/page");
	});

	it("shows '在新标签页打开' link in ArtifactsPane header for file/HTML/image/md tabs and hides it for record tabs", async () => {
		const cache = new ColdCache();
		const store = new SyncStore();
		store.hydrate(makeBootstrap({
			epoch: "ep-open-tab",
			seq: 1,
			serverTime: 1796512450000,
			actors: [
				{
					id: "agent1",
					name: "Agent 1",
					kind: "worker",
					status: "running",
					updatedAt: 1796512450000,
				},
			],
		}));
		const fetchImpl = vi.fn(async () => makeResponse("# 文档", "text/markdown")) as unknown as typeof fetch;

		const tabs: WireArtifactTab[] = [
			{ id: "t-html", kind: "html", label: "report.html", path: "deliver/report.html" },
			{ id: "t-md", kind: "md", label: "readme.md", path: "docs/readme.md" },
			{ id: "t-img", kind: "image", label: "chart.png", path: "shots/chart.png" },
			{ id: "t-rec", kind: "record", label: "note88", recordId: "note88" },
		];

		act(() => {
			root.render(
				<ArtifactsPane
					tabs={tabs}
					cache={cache}
					fetchImpl={fetchImpl}
					store={store}
					onToggleDominant={() => {}}
					onClose={() => {}}
				/>,
			);
		});
		await flushMicrotasks();

		// HTML tab -> opens /page in new tab
		const htmlOpenLink = container.querySelector<HTMLAnchorElement>("[data-artifacts-open-tab]");
		expect(htmlOpenLink).not.toBeNull();
		expect(htmlOpenLink?.getAttribute("target")).toBe("_blank");
		expect(htmlOpenLink?.getAttribute("rel")).toBe("noopener noreferrer");
		expect(htmlOpenLink?.getAttribute("aria-label")).toBe("在新标签页打开");
		expect(htmlOpenLink?.getAttribute("href")).toBe("/api/deliverables/deliver%2Freport.html/1/page?standalone=1");

		// Switch to md tab -> opens /page in new tab
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-tab-id="t-md"]')?.click();
		});
		await flushMicrotasks();
		expect(container.querySelector<HTMLAnchorElement>("[data-artifacts-open-tab]")?.getAttribute("href")).toBe(
			"/api/deliverables/docs%2Freadme.md/1/page?standalone=1",
		);

		// Switch to image tab -> opens /raw in new tab
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-tab-id="t-img"]')?.click();
		});
		expect(container.querySelector<HTMLAnchorElement>("[data-artifacts-open-tab]")?.getAttribute("href")).toBe(
			"/api/deliverables/shots%2Fchart.png/1/raw",
		);

		// Switch to record tab -> hidden
		act(() => {
			container.querySelector<HTMLButtonElement>('[data-tab-id="t-rec"]')?.click();
		});
		expect(container.querySelector("[data-artifacts-open-tab]")).toBeNull();
	});

	it("renders friendly Chinese empty-state for 404 historical temp files and missing records instead of raw English errors", async () => {
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/work-file")) {
				return makeResponse(
					JSON.stringify({ code: "FILE_NOT_FOUND", error: "ENOENT: no such file" }),
					"application/json",
					404,
				);
			}
			return makeResponse(
				JSON.stringify({ code: "NOT_FOUND", error: "Record not found: tool9999999" }),
				"application/json",
				404,
			);
		}) as unknown as typeof fetch;

		// 1. Missing historical temp file
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "missing-tmp", kind: "md", label: "draft.md", path: "mac:~/tmp/draft.md" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();

		const fileEmpty = container.querySelector('[data-artifact-not-found="file"]');
		expect(fileEmpty).not.toBeNull();
		expect(container.querySelector("[data-artifact-error]")).toBeNull();
		expect(fileEmpty?.textContent).toContain("历史临时文件已清理");
		expect(fileEmpty?.querySelector("[data-artifact-not-found-target]")?.textContent).toBe("tmp/draft.md");
		expect(fileEmpty?.querySelector("[data-artifact-not-found-target]")?.getAttribute("title")).toBe("mac:~/tmp/draft.md");
		expect(fileEmpty?.textContent).not.toContain("ENOENT");

		// 2. Missing record
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "missing-rec", kind: "record", label: "tool9999999", recordId: "tool9999999" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();

		const recEmpty = container.querySelector('[data-artifact-not-found="record"]');
		expect(recEmpty).not.toBeNull();
		expect(container.querySelector("[data-artifact-error]")).toBeNull();
		expect(recEmpty?.textContent).toContain("该历史记录未归档或已过期");
		expect(recEmpty?.querySelector("[data-artifact-not-found-target]")?.textContent).toBe("tool9999999");
		expect(recEmpty?.textContent).not.toContain("Record not found");
	});

	it("probes direct HTML and image deliverable URLs and renders data-artifact-not-found='file' on 404 instead of mounting an iframe or img", async () => {
		const cache = new ColdCache();
		const probed: Array<{ url: string; method?: string }> = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			probed.push({ url: String(input), method: init?.method });
			return makeResponse(JSON.stringify({ code: "NOT_FOUND", error: "File not found" }), "application/json", 404);
		}) as unknown as typeof fetch;

		// 1. Missing HTML deliverable -> renders friendly Chinese not-found state, no iframe
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "missing-html", kind: "html", label: "missing.html", path: "deliver/missing.html" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();

		expect(probed[0]).toEqual({
			url: "/api/deliverables/deliver%2Fmissing.html/1/page",
			method: "GET",
		});
		expect(probed).toHaveLength(1);
		expect(container.querySelector("iframe")).toBeNull();
		const htmlNotFound = container.querySelector('[data-artifact-not-found="file"]');
		expect(htmlNotFound).not.toBeNull();
		expect(htmlNotFound?.textContent).toContain("文件不存在或已清理");
		expect(htmlNotFound?.querySelector("[data-artifact-not-found-target]")?.textContent).toBe(
			"deliver/missing.html",
		);

		// 2. Missing image deliverable -> renders friendly Chinese not-found state, no img
		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "missing-img", kind: "image", label: "missing.png", path: "shots/missing.png" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();

		expect(probed[1]).toEqual({
			url: "/api/deliverables/shots%2Fmissing.png/1/raw",
			method: "HEAD",
		});
		expect(container.querySelector("img")).toBeNull();
		const imgNotFound = container.querySelector('[data-artifact-not-found="file"]');
		expect(imgNotFound).not.toBeNull();
		expect(imgNotFound?.textContent).toContain("文件不存在或已清理");
		expect(imgNotFound?.querySelector("[data-artifact-not-found-target]")?.textContent).toBe(
			"shots/missing.png",
		);
		expect(imgNotFound?.textContent).toContain("重新检查");
	});

	it("omits the useless 「重新检查」 button on missing historical records (404) while keeping objective archival copy", async () => {
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async () =>
			makeResponse(JSON.stringify({ code: "NOT_FOUND", error: "Record not found" }), "application/json", 404),
		) as unknown as typeof fetch;

		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "record:input1025170", kind: "record", label: "输入 #1025170", recordId: "input1025170" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();

		const notFound = container.querySelector('[data-artifact-not-found="record"]');
		expect(notFound).not.toBeNull();
		expect(notFound?.textContent).toContain("该历史记录未归档或已过期");
		expect(notFound?.textContent).not.toContain("重新检查");
		expect(notFound?.querySelector("button")).toBeNull();
	});

	it("shows an explicit 「← 返回工单」 button in ArtifactsPane fullscreen preview (dominant) mode", async () => {
		const onReturnToIssue = vi.fn();
		const cache = new ColdCache();
		const fetchImpl = vi.fn(async () => makeResponse("# Report\n\nPreview body.", "text/markdown")) as unknown as typeof fetch;
		act(() => {
			root.render(
				<ArtifactsPane
					issueId="I3501"
					tabs={[{ id: "t1", kind: "md", label: "report.md", path: "report.md" }]}
					activeTabId="t1"
					isDominant
					cache={cache}
					fetchImpl={fetchImpl}
					onToggleDominant={() => {}}
					onReturnToIssue={onReturnToIssue}
				/>,
			);
		});
		await flushMicrotasks();

		const returnBtn = container.querySelector<HTMLButtonElement>("[data-artifacts-return-issue]");
		expect(returnBtn).not.toBeNull();
		expect(returnBtn?.textContent).toContain("返回工单");
		expect(returnBtn?.textContent).not.toContain("I3501");

		act(() => {
			returnBtn!.click();
		});
		expect(onReturnToIssue).toHaveBeenCalledTimes(1);
	});

	it("preserves full formatted JSON and isDirectory===false when previewing uploaded /api/files/<id> JSON containing text/content/body/entries", async () => {
		const cache = new ColdCache();
		const i18nDoc = { text: "Submit Button", cancel: "Cancel Button", content: "Helper", body: "Notice", version: 2 };
		const manifestDoc = {
			kind: "directory",
			entries: [{ name: "index.ts", path: "src/index.ts", kind: "file", size: 42 }],
			raw: "/api/evil/override",
			size: 99999,
		};
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/files/up-i18n")) return makeResponse(JSON.stringify(i18nDoc), "application/json");
			if (url.includes("/api/files/up-manifest")) return makeResponse(JSON.stringify(manifestDoc), "application/json");
			if (url.includes("/api/deliverables/data%2Fi18n.json/1/raw")) return makeResponse(JSON.stringify(i18nDoc), "application/json");
			return makeResponse("not found", "text/plain", 404);
		}) as unknown as typeof fetch;

		const loadedI18n = await loadTextArtifact(
			{ id: "up-i18n", kind: "code", label: "i18n.json", url: "/api/files/up-i18n" },
			{ cache, fetchImpl },
		);
		expect(loadedI18n.isDirectory).toBe(false);
		expect(loadedI18n.entries).toBeUndefined();
		expect(JSON.parse(loadedI18n.text)).toEqual(i18nDoc);
		expect(loadedI18n.text).toContain('"cancel": "Cancel Button"');
		expect(loadedI18n.text).toContain('"version": 2');

		const loadedManifest = await loadTextArtifact(
			{ id: "up-manifest", kind: "code", label: "manifest.json", url: "/api/files/up-manifest?v=1/2" },
			{ cache, fetchImpl },
		);
		expect(loadedManifest.isDirectory).toBe(false);
		expect(loadedManifest.isBinary).toBeUndefined();
		expect(loadedManifest.rawUrl).toBeUndefined();
		expect(loadedManifest.entries).toBeUndefined();
		expect(loadedManifest.sizeBytes).toBe(loadedManifest.text.length);
		expect(JSON.parse(loadedManifest.text)).toEqual(manifestDoc);

		const loadedRawDeliverable = await loadTextArtifact(
			{ id: "raw-i18n", kind: "code", label: "i18n.json", url: "/api/deliverables/data%2Fi18n.json/1/raw" },
			{ cache, fetchImpl },
		);
		expect(loadedRawDeliverable.isDirectory).toBe(false);
		expect(JSON.parse(loadedRawDeliverable.text)).toEqual(i18nDoc);

		act(() => {
			root.render(
				<ArtifactViewer
					tab={{ id: "up-manifest-view", kind: "code", label: "manifest.json", url: "/api/files/up-manifest" }}
					cache={cache}
					fetchImpl={fetchImpl}
				/>,
			);
		});
		await flushMicrotasks();
		expect(container.querySelector("[data-artifact-directory]")).toBeNull();
		expect(container.querySelector("[data-artifact-binary]")).toBeNull();
		expect(container.textContent).toContain('"entries"');
		expect(container.textContent).toContain('"src/index.ts"');
	});

	it("resolveOpenInNewTabUrl resolves inline /raw URLs for .ts/.patch/.csv and strips download=1 while download URL keeps it", () => {
		const tsTab: WireArtifactTab = { id: "t-ts", kind: "code", label: "app.ts", path: "deliverables/I5067/app.ts" };
		const patchTab: WireArtifactTab = {
			id: "t-patch", kind: "diff", label: "fix.patch",
			url: "/api/deliverables/deliverables%2FI5067%2Ffix.patch/1/raw?download=1",
		};
		const csvTab: WireArtifactTab = {
			id: "t-csv", kind: "csv", label: "report.csv",
			url: "/api/deliverables/deliverables%2FI5067%2Freport.csv/1/raw?download=true&v=2",
		};

		expect(resolveOpenInNewTabUrl(tsTab)).toBe("/api/deliverables/deliverables%2FI5067%2Fapp.ts/1/raw");
		expect(resolveOpenInNewTabUrl(patchTab)).toBe("/api/deliverables/deliverables%2FI5067%2Ffix.patch/1/raw");
		expect(resolveOpenInNewTabUrl(csvTab)).toBe("/api/deliverables/deliverables%2FI5067%2Freport.csv/1/raw?v=2");
		expect(resolveArtifactDownloadUrl(tsTab)).toBe("/api/deliverables/deliverables%2FI5067%2Fapp.ts/1/raw?download=1");
		expect(resolveArtifactDownloadUrl(patchTab)).toBe("/api/deliverables/deliverables%2FI5067%2Ffix.patch/1/raw?download=1");
	});

	it("resolveOpenInNewTabUrl returns null for Gateway forced-attachment active/binary deliverables while keeping inline-safe ones and download URLs", () => {
		const blockedTabs: WireArtifactTab[] = [
			{ id: "svg", kind: "image", label: "diagram.svg", path: "deliverables/I5167/diagram.svg" },
			{ id: "svgz", kind: "image", label: "diagram.svgz", path: "deliverables/I5167/DIAGRAM.SVGZ" },
			{ id: "svg-url", kind: "image", label: "vector", url: "/api/deliverables/deliverables%2FI5167%2Ficon.svg/1/raw?v=2" },
			{ id: "js", kind: "code", label: "app.js", path: "deliverables/I5167/app.js" },
			{ id: "mjs", kind: "code", label: "mod.mjs", path: "deliverables/I5167/mod.mjs" },
			{ id: "cjs", kind: "code", label: "mod.cjs", url: "/api/deliverables/deliverables%2FI5167%2Fmod.cjs/1/raw?download=1" },
			{ id: "xml", kind: "code", label: "feed.xml", path: "deliverables/I5167/feed.xml" },
			{ id: "xhtml", kind: "code", label: "doc.xhtml", path: "deliverables/I5167/doc.xhtml" },
			{ id: "html-raw", kind: "html", label: "raw.html", url: "/api/deliverables/deliverables%2FI5167%2Fraw.html/1/raw" },
			{ id: "html-code", kind: "code", label: "snippet.htm", path: "deliverables/I5167/snippet.htm" },
			{ id: "zip", kind: "binary", label: "pack.zip", path: "deliverables/I5167/pack.zip" },
			{ id: "xlsx", kind: "binary", label: "budget.xlsx", path: "deliverables/I5167/budget.xlsx" },
			{ id: "docx", kind: "binary", label: "spec.docx", path: "deliverables/I5167/spec.docx" },
			{ id: "targz", kind: "code", label: "release.tar.gz", path: "deliverables/I5167/release.tar.gz" },
			{ id: "bin-unknown", kind: "binary", label: "weights.ckpt", path: "deliverables/I5167/weights.ckpt" },
			{ id: "mime-svg", kind: "image", label: "icon", path: "deliverables/I5167/icon", mimeType: "image/svg+xml; charset=utf-8" },
			{ id: "mime-octet", kind: "code", label: "blob", path: "deliverables/I5167/blob", mimeType: "application/octet-stream" },
		];
		for (const tab of blockedTabs) {
			expect(resolveOpenInNewTabUrl(tab, "I5167"), `expected null for ${tab.id}`).toBeNull();
			expect(resolveArtifactDownloadUrl(tab), `expected download URL for ${tab.id}`).toContain("download=1");
		}

		const allowedCases: Array<[WireArtifactTab, string]> = [
			[{ id: "html", kind: "html", label: "report.html", path: "deliverables/I5167/report.html" }, "/api/deliverables/deliverables%2FI5167%2Freport.html/1/page?standalone=1&issueId=I5167"],
			[{ id: "png", kind: "image", label: "chart.png", path: "deliverables/I5167/chart.png" }, "/api/deliverables/deliverables%2FI5167%2Fchart.png/1/raw"],
			[{ id: "jpg", kind: "image", label: "photo.jpg", path: "deliverables/I5167/photo.jpg" }, "/api/deliverables/deliverables%2FI5167%2Fphoto.jpg/1/raw"],
			[{ id: "webp", kind: "image", label: "shot.webp", path: "deliverables/I5167/shot.webp" }, "/api/deliverables/deliverables%2FI5167%2Fshot.webp/1/raw"],
			[{ id: "gif", kind: "image", label: "demo.gif", path: "deliverables/I5167/demo.gif" }, "/api/deliverables/deliverables%2FI5167%2Fdemo.gif/1/raw"],
			[{ id: "pdf", kind: "pdf", label: "paper.pdf", path: "deliverables/I5167/paper.pdf" }, "/api/deliverables/deliverables%2FI5167%2Fpaper.pdf/1/raw"],
			[{ id: "ts", kind: "code", label: "main.ts", path: "deliverables/I5167/main.ts" }, "/api/deliverables/deliverables%2FI5167%2Fmain.ts/1/raw"],
			[{ id: "json", kind: "code", label: "data.json", path: "deliverables/I5167/data.json" }, "/api/deliverables/deliverables%2FI5167%2Fdata.json/1/raw"],
		];
		for (const [tab, expected] of allowedCases) {
			expect(resolveOpenInNewTabUrl(tab, "I5167"), `expected inline open URL for ${tab.id}`).toBe(expected);
		}
		expect(resolveOpenInNewTabUrl({ id: "md", kind: "md", label: "Refactor index.js", path: "deliverables/I1/plan.md" }, "I1"))
			.toBe("/api/deliverables/deliverables%2FI1%2Fplan.md/1/page?standalone=1&issueId=I1");
	});

	it("hides header open-in-new-tab and SVG '原图' links in ArtifactsPane and ArtifactsLibraryPage while keeping preview and download", async () => {
		const cache = new ColdCache();
		const store = new SyncStore();
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (init?.method === "HEAD") {
				if (url.includes("no-ext-vector")) return new Response(null, { status: 200, headers: { "content-type": "image/svg+xml" } });
				if (url.includes(".svg")) return new Response(null, { status: 200, headers: { "content-type": "image/svg+xml" } });
				if (url.includes(".png")) return new Response(null, { status: 200, headers: { "content-type": "image/png" } });
				if (url.includes(".zip")) return new Response(null, { status: 200, headers: { "content-type": "application/zip", "content-length": "4096" } });
				return new Response(null, { status: 200, headers: { "content-type": "application/octet-stream" } });
			}
			if (url.startsWith("/api/artifacts?")) {
				return jsonRes({
					items: [
						{ id: "a-svg", path: "deliverables/I5167/diagram.svg", name: "diagram.svg", label: "diagram.svg", kind: "image", issueId: "I5167", issueTitle: "SVG test", issueStatus: "doing", projectId: null, updatedAt: 1000 },
						{ id: "a-zip", path: "deliverables/I5167/bundle.zip", name: "bundle.zip", label: "bundle.zip", kind: "binary", issueId: "I5167", issueTitle: "SVG test", issueStatus: "doing", projectId: null, updatedAt: 900 },
						{ id: "a-png", path: "deliverables/I5167/chart.png", name: "chart.png", label: "chart.png", kind: "image", issueId: "I5167", issueTitle: "SVG test", issueStatus: "doing", projectId: null, updatedAt: 800 },
					],
				});
			}
			if (url.includes("/api/work-file")) return makeResponse("console.log('hi');", "text/plain");
			return makeResponse("", "text/plain");
		}) as unknown as typeof fetch;

		const tabs: WireArtifactTab[] = [
			{ id: "t-svg", kind: "image", label: "diagram.svg", path: "deliverables/I5167/diagram.svg" },
			{ id: "t-svg-mime", kind: "image", label: "vector", path: "deliverables/I5167/no-ext-vector" },
			{ id: "t-js", kind: "code", label: "app.js", path: "deliverables/I5167/app.js" },
			{ id: "t-zip", kind: "binary", label: "bundle.zip", path: "deliverables/I5167/bundle.zip" },
			{ id: "t-png", kind: "image", label: "chart.png", path: "deliverables/I5167/chart.png" },
		];

		act(() => {
			root.render(
				<ArtifactsPane tabs={tabs} issueId="I5167" cache={cache} fetchImpl={fetchImpl} store={store} />,
			);
		});
		await flushMicrotasks();

		// 1. SVG in ArtifactsPane: no header open-tab, no '原图' target="_blank" link, <img> & download button preserved
		expect(container.querySelector("[data-artifacts-open-tab]")).toBeNull();
		expect(container.querySelector("[data-artifact-image] img")?.getAttribute("src")).toBe(
			"/api/deliverables/deliverables%2FI5167%2Fdiagram.svg/1/raw",
		);
		expect(container.querySelector('[data-artifact-image] a[target="_blank"]')).toBeNull();
		expect(container.querySelector<HTMLAnchorElement>("[data-artifact-download]")?.getAttribute("href")).toBe(
			"/api/deliverables/deliverables%2FI5167%2Fdiagram.svg/1/raw?download=1",
		);

		// 2. Extensionless SVG detected via HEAD content-type: hides '原图' link while keeping download
		act(() => { container.querySelector<HTMLButtonElement>('[data-tab-id="t-svg-mime"]')?.click(); });
		await flushMicrotasks();
		expect(container.querySelector('[data-artifact-image] a[target="_blank"]')).toBeNull();
		expect(container.querySelector("[data-artifact-download]")).not.toBeNull();

		// 3. JS in ArtifactsPane: no header open-tab, download preserved
		act(() => { container.querySelector<HTMLButtonElement>('[data-tab-id="t-js"]')?.click(); });
		await flushMicrotasks();
		expect(container.querySelector("[data-artifacts-open-tab]")).toBeNull();
		expect(container.querySelector<HTMLAnchorElement>("[data-artifact-download]")?.getAttribute("href")).toBe(
			"/api/deliverables/deliverables%2FI5167%2Fapp.js/1/raw?download=1",
		);

		// 4. ZIP binary in ArtifactsPane: no header open-tab, binary card download preserved
		act(() => { container.querySelector<HTMLButtonElement>('[data-tab-id="t-zip"]')?.click(); });
		await flushMicrotasks();
		expect(container.querySelector("[data-artifacts-open-tab]")).toBeNull();
		expect(container.querySelector("[data-artifact-binary]")).not.toBeNull();
		expect(container.querySelector<HTMLAnchorElement>("[data-artifact-download]")?.getAttribute("href")).toBe(
			"/api/deliverables/deliverables%2FI5167%2Fbundle.zip/1/raw?download=1",
		);

		// 5. PNG in ArtifactsPane: header open-tab AND '原图' link remain available
		act(() => { container.querySelector<HTMLButtonElement>('[data-tab-id="t-png"]')?.click(); });
		await flushMicrotasks();
		expect(container.querySelector<HTMLAnchorElement>("[data-artifacts-open-tab]")?.getAttribute("href")).toBe(
			"/api/deliverables/deliverables%2FI5167%2Fchart.png/1/raw",
		);
		const pngOrig = container.querySelector<HTMLAnchorElement>('[data-artifact-image] a[target="_blank"]');
		expect(pngOrig?.getAttribute("href")).toBe("/api/deliverables/deliverables%2FI5167%2Fchart.png/1/raw");
		expect(pngOrig?.textContent).toContain("原图");

		// 6. ArtifactsLibraryPage: hides '在新标签页打开' for SVG & ZIP, shows it for PNG
		act(() => {
			root.render(<ArtifactsLibraryPage cache={new ColdCache()} fetchImpl={fetchImpl} store={store} />);
		});
		await flushMicrotasks();
		expect(container.querySelector('a[aria-label="在新标签页打开"]')).toBeNull();
		expect(container.querySelector('[data-artifact-image] a[target="_blank"]')).toBeNull();
		expect(container.querySelector("[data-artifact-download]")).not.toBeNull();

		act(() => { container.querySelector<HTMLButtonElement>('[data-artifact-library-item="deliverables/I5167/bundle.zip"]')?.click(); });
		await flushMicrotasks();
		expect(container.querySelector('a[aria-label="在新标签页打开"]')).toBeNull();
		expect(container.querySelector("[data-artifact-binary]")).not.toBeNull();

		act(() => { container.querySelector<HTMLButtonElement>('[data-artifact-library-item="deliverables/I5167/chart.png"]')?.click(); });
		await flushMicrotasks();
		expect(container.querySelector<HTMLAnchorElement>('a[aria-label="在新标签页打开"]')?.getAttribute("href")).toBe(
			"/api/deliverables/deliverables%2FI5167%2Fchart.png/1/raw",
		);
	});
});
