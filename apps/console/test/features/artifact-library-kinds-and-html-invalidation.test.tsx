// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { fireEvent } from "@testing-library/react";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import { draftKeyForIssue, readDraft, writeDraft } from "@/core/state/drafts.ts";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { flush } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";
import { ARTIFACT_HTML_KEEPALIVE_LIMIT, ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import type { WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { artifactTabVersion, htmlRequestVersion } from "@/core/state/issue-artifacts.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { createRoot, type Root } from "react-dom/client";
import { IssueDetailPane } from "@/features/issue/IssueDetailPane.tsx";
import { WorkbenchShell } from "@/features/workbench/WorkbenchShell.tsx";

describe("Artifact kind filters and closed issue drafts", () => {
	let dom: DomHarness;

	beforeEach(() => { dom = createDomHarness(); });

	afterEach(() => { dom.unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

	const find = (selector: string) => dom.container.querySelector<HTMLElement>(selector);

	const textarea = () => dom.container.querySelector("textarea");

	const click = (selector: string) => act(() => find(selector)!.click());

	const row = (issueId: string, name: string, issueStatus = "done", kind = "md") => ({
		id: issueId + name, issueId, issueTitle: issueId, issueStatus, kind, name, label: name,
		path: `deliverables/${issueId}/${name}`, updatedAt: 1,
	});

	async function mount(items: ReturnType<typeof row>[]) {
		const store = makeStore(), cache = new ColdCache(), kinds: (string | null)[] = [];
		const fetchImpl: typeof fetch = async input => {
			const url = new URL(String(input), location.href);
			if (url.pathname.endsWith("/page")) return new Response("<h1>Report</h1>", { headers: {
				"content-type": "text/html" } });
			if (url.pathname !== "/api/artifacts") return new Response("Report body");
			const kind = url.searchParams.get("kind");
			kinds.push(kind);
			return jsonRes({ items: items.filter(item => !kind || item.kind === kind) });
		};
		dom.render(<ArtifactsLibraryPage store={store} cache={cache} fetchImpl={fetchImpl}
			onHtmlDraft={(req, id) => injectArtifactDraft(req, draftKeyForIssue(id))}
			onOpenIssue={vi.fn()} />);
		await flush();
		return kinds;
	}

	it("keeps library drafts scoped to closed issues without stealing iframe focus", async () => {
		writeDraft(draftKeyForIssue("I3"), "已有草稿");
		await mount([row("I1", "a.md"), row("I2", "b.html", "cancelled", "html"), row("I3", "c.md"), row("I4", "d.md")]);
		expect(find('[data-artifact-open-issue="I1"]')).toBeTruthy();
		expect(textarea()).toBeNull();
		click('[data-artifacts-issue-group="I2"] [role="option"]');
		expect(textarea()).toBeNull();
		act(() => { writeDraft(draftKeyForIssue("I1"), "不同工单"); });
		expect(textarea()).toBeNull();
		await flush();
		const iframe = dom.container.querySelector("iframe")!, source = iframe.contentWindow!;
		const spy = vi.spyOn(source, "postMessage");
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
		act(() => { iframe.dispatchEvent(new Event("load")); iframe.focus(); });
		const { key, cap } = spy.mock.calls[0]![0] as { key: string; cap: string };
		act(() => {
			window.dispatchEvent(new MessageEvent("message", { source, origin: "null", data: { leaf: "draft",
				key, cap, id: "d1", text: "补充依据" } }));
		});
		await flush();
		expect(readDraft(draftKeyForIssue("I2"))).toBe("补充依据");
		expect(document.activeElement).toBe(iframe);
		click('[data-artifacts-issue-group="I3"] [role="option"]');
		expect(readDraft(draftKeyForIssue("I3"))).toBe("已有草稿");
		expect(textarea()).toBeNull();
	});

	it("sends and displays each of the nine artifact kinds and resets to all", async () => {
		const kinds = ["html", "md", "image", "pdf", "csv", "txt", "code", "diff", "binary"];
		const requests = await mount(kinds.map(kind => row("I1", "report." + kind, "done", kind)));
		for (const kind of kinds) {
			click(`[data-artifacts-kind="${kind}"]`);
			await flush();
			expect(requests.at(-1)).toBe(kind);
			expect(find("[data-artifacts-count]")?.textContent).toBe("1");
			expect(find('[role="option"]')?.dataset.artifactLibraryItem).toBe("deliverables/I1/report." + kind);
		}
		click('[data-artifacts-kind="all"]');
		await flush();
		expect(find("[data-artifacts-count]")?.textContent).toBe("9");
	});

	it("keeps HTML documents across issues in stable DOM order and evicts the least recently viewed", async () => {
		const items = Array.from({ length: ARTIFACT_HTML_KEEPALIVE_LIMIT + 1 },
			(_, i) => row(`I${i + 1}`, `${i}.html`, "done", "html"));
		await mount(items);
		const frames = () => [...dom.container.querySelectorAll("iframe")];
		const show = async (index: number) => {
			const item = items[index]!;
			click(`[data-artifact-library-item="${item.path}"]`);
			await flush();
			const frame = frames().find(el => !el.closest("[aria-hidden=true]"))!;
			act(() => frame.dispatchEvent(new Event("load")));
			expect(find("[data-artifact-open-issue]")?.dataset.artifactOpenIssue).toBe(item.issueId);
			expect(find("header [data-artifacts-issue-id]")?.textContent).toBe(item.issueId);
			expect(frame.closest("[inert]")).toBeNull();
			return frame;
		};
		const opened: HTMLIFrameElement[] = [];
		for (let i = 0; i < ARTIFACT_HTML_KEEPALIVE_LIMIT; i++) opened.push(await show(i));
		expect(await show(0)).toBe(opened[0]);
		expect(frames()).toEqual(opened);
		const next = await show(ARTIFACT_HTML_KEEPALIVE_LIMIT);
		expect(frames()).toEqual([opened[0], ...opened.slice(2), next]);
		expect(opened[1]!.isConnected).toBe(false);
	});

	it("folds reply-only reports into history and activates a hovered history version without a load flash", async () => {
		const current: WireArtifactTab = { id: "current", kind: "html", label: "当前.html", path: "deliverables/fixture/current.html" };
		const history: WireArtifactTab[] = [
			{ id: "old-2", kind: "html", label: "第二轮.html", path: "deliverables/fixture/old-2.html" },
			{ id: "old-1", kind: "html", label: "第一轮.html", path: "deliverables/fixture/old-1.html" },
		];
		const fetchSpy = vi.fn(async (input: RequestInfo | URL) => new Response(`<h1>${String(input)}</h1>`, { headers: { "content-type": "text/html" } }));
		const fetchImpl = fetchSpy as unknown as typeof fetch;
		const issue = makeIssue({ id: "fixture" }), store = makeStore({ openIssues: [issue] });
		let active = current.id, tabs: WireArtifactTab[] = [current];
		const renderPane = () => dom.render(<ArtifactsPane store={store} issue={issue} tabs={tabs} overviewTabs={[current]} historyTabs={history} activeTabId={active}
			onOpenTab={(tab) => { active = tab.id; tabs = [current, tab]; }} fetchImpl={fetchImpl} />);
		renderPane();
		expect(find("[data-artifact-history-menu]")?.textContent).toContain("历史 (2)");
		expect(find('[data-tab-id="old-1"]')).toBeNull();
		act(() => (find("[data-artifact-history-menu]") as HTMLButtonElement).click());
		const item = document.querySelector<HTMLButtonElement>('[data-artifact-history-item="old-1"]');
		expect(item).toBeTruthy();
		fireEvent.mouseEnter(item!);
		await flush();
		expect(fetchSpy.mock.calls.some(([input]) => String(input).includes("old-1.html"))).toBe(true);
		act(() => item!.click());
		renderPane();
		await flush();
		expect(fetchSpy.mock.calls.filter(([input]) => String(input).includes("old-1.html"))).toHaveLength(1);
		expect(find('[data-tab-id="old-1"]')?.getAttribute("aria-selected")).toBe("true");
		expect(find("[data-artifact-history-menu]")?.textContent).toContain("历史 (2)");
	});

	it("keeps the mounted iframe until the last arrow settles and cancels the timer on a click", async () => {
		const items = Array.from({ length: 21 }, (_, i) => row(`I${i + 1}`, `${i}.html`, "done", "html"));
		await mount(items);
		const original = find("iframe");
		expect(original).toBeTruthy();
		vi.useFakeTimers();
		try {
			const step = (key: string) => act(() => {
				document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
			});
			find('[role="option"][tabindex="0"]')!.focus();
			for (let i = 1; i <= 20; i++) {
				step("ArrowDown");
				expect(find('[role="option"][aria-selected="true"]')?.dataset.artifactLibraryItem).toBe(items[i]!.path);
				expect(find("iframe")).toBe(original);
				act(() => { vi.advanceTimersByTime(20); });
			}
			act(() => { vi.advanceTimersByTime(99); });
			expect(find("iframe")).toBe(original);
			await act(async () => { await vi.advanceTimersByTimeAsync(1); });
			const next = [...dom.container.querySelectorAll("iframe")].find(el => el !== original);
			expect(next).toBeTruthy();
			expect(next?.closest("[hidden]")).toBeNull();
			expect(original?.closest("[hidden]")).not.toBeNull();
			expect(find("[data-artifact-open-issue]")?.dataset.artifactOpenIssue).toBe("I21");
			step("ArrowUp");
			click('[data-artifacts-issue-group="I1"] [role="option"]');
			await act(async () => { await vi.advanceTimersByTimeAsync(140); });
			expect(find("[data-artifact-open-issue]")?.dataset.artifactOpenIssue).toBe("I1");
			expect(original?.isConnected).toBe(true);
			expect(original?.closest("[hidden]")).toBeNull();
		} finally { vi.useRealTimers(); }
	});

	it("moves focus and preview together in visible order across groups and in flat mode, stopping at the edges",
		async () => {
		await mount([row("I1", "a.md"), row("I2", "b.md"), row("I1", "c.md")]);
		const step = (key: string, name: string) => {
			act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key,
				bubbles: true, cancelable: true })); });
			expect(document.activeElement).toBe(find('[role="option"][aria-selected="true"]'));
			expect(document.activeElement?.getAttribute("tabindex")).toBe("0");
			expect(find("[data-artifacts-library-preview] h2")?.textContent).toBe(name);
		};
		find('[role="option"][tabindex="0"]')!.focus();
		step("ArrowUp", "a.md");
		step("ArrowDown", "c.md");
		step("ArrowDown", "b.md");
		step("ArrowDown", "b.md");
		step("ArrowUp", "c.md");
		click("[data-artifacts-group]");
		find('[role="option"][tabindex="0"]')!.focus();
		step("ArrowUp", "b.md");
		step("ArrowUp", "a.md");
		step("ArrowDown", "b.md");
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("HTML cache invalidation on fileMtime updates", () => {
	async function flush(turns = 6): Promise<void> {
		for (let i = 0; i < turns; i++) await act(async () => { await Promise.resolve(); });
	}

	describe("htmlRequestVersion and ArtifactViewer invalidate cached HTML when fileMtime advances", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			vi.restoreAllMocks();
		});

		it("incorporates fileMtime alongside updatedAt in artifactTabVersion and htmlRequestVersion", () => {
			const tabV1: WireArtifactTab = {
				id: "path:deliverables/I1/report.html",
				kind: "html",
				label: "Report",
				path: "deliverables/I1/report.html",
				updatedAt: 1798176793508,
				fileMtime: 1798176768670,
			};
			const tabV2: WireArtifactTab = { ...tabV1, fileMtime: 1798176775710 };
			expect(artifactTabVersion(tabV1)).not.toBe(artifactTabVersion(tabV2));
			expect(htmlRequestVersion(tabV1, 1798176793508)).not.toBe(htmlRequestVersion(tabV2, 1798176793508));
			expect(String(htmlRequestVersion(tabV1, 1798176793508)).startsWith(":")).toBe(false);
			expect(String(htmlRequestVersion(tabV2, 1798176793508)).startsWith(":")).toBe(false);
			expect(htmlRequestVersion(tabV1, 1798176793508)).toBe(htmlRequestVersion({ ...tabV1 }, 1798176793508));
		});

		it("invalidates syncCachedDoc and fetches fresh HTML when fileMtime changes with identical updatedAt", async () => {
			const store = new SyncStore();
			const cache = new ColdCache();
			const issue = makeIssue({ id: "I5377", updatedAt: 1798176793508 });
			store.hydrate(makeBootstrap({ openIssues: [issue] }));

			let htmlContent = "<h1>VERSION ONE</h1>";
			const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
				new Response(htmlContent, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
			);

			const tabV1: WireArtifactTab = {
				id: "path:deliverables/I5377/report.html",
				kind: "html",
				label: "Report",
				path: "deliverables/I5377/report.html",
				updatedAt: 1798176793508,
				fileMtime: 1798176768670,
			};
			const tabV2: WireArtifactTab = { ...tabV1, fileMtime: 1798176775710 };

			const renderTab = async (tab: WireArtifactTab) => {
				act(() => root.render(<ArtifactViewer tab={tab} store={store} issueId={issue.id} cache={cache}
					fetchImpl={fetchImpl as unknown as typeof fetch} />));
				await flush();
			};

			// First open fetches v1 and caches it
			await renderTab(tabV1);
			expect(fetchImpl).toHaveBeenCalledTimes(1);
			expect(container.querySelector("iframe")?.srcdoc).toContain("VERSION ONE");

			// Revisit with identical updatedAt + fileMtime hits syncCachedDoc with 0 extra fetches
			act(() => root.render(null));
			await renderTab(tabV1);
			expect(fetchImpl).toHaveBeenCalledTimes(1);
			expect(container.querySelector("iframe")?.srcdoc).toContain("VERSION ONE");

			// In-place overwrite on disk advances fileMtime while updatedAt stays unchanged -> invalidates cache & fetches v2
			htmlContent = "<h1>VERSION TWO UPDATED</h1>";
			await renderTab(tabV2);
			expect(fetchImpl).toHaveBeenCalledTimes(2);
			expect(fetchImpl.mock.calls[1]?.[1]?.cache).toBe("no-cache");
			expect(container.querySelector("iframe")?.srcdoc).toContain("VERSION TWO UPDATED");

			// Revisit with v2 hits ColdCache with 0 extra fetches
			act(() => root.render(null));
			await renderTab(tabV2);
			expect(fetchImpl).toHaveBeenCalledTimes(2);
			expect(container.querySelector("iframe")?.srcdoc).toContain("VERSION TWO UPDATED");
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});

describe("Deliverable new-badge retention on transient load failure", () => {
	const NOW = Date.UTC(2026, 11, 22, 6, 50, 0);

	const CUTOVER = NOW - 60_000;

	function makeIssue(overrides: Partial<WireIssueSummary> = {}): WireIssueSummary {
		return {
			id: "I5058",
			title: "交付物预览 503 不误清「新」标记",
			state: "doing",
			status: "doing",
			priority: 2,
			assigneeId: "agent1",
			ownerSignal: "notify",
			updatedAt: NOW,
			hasArtifacts: true,
			artifactCount: 2,
			sources: [],
			tabSeenAt: {},
			...overrides,
		};
	}

	async function flushMicrotasks(): Promise<void> {
		for (let i = 0; i < 6; i += 1) {
			await act(async () => {
				await Promise.resolve();
			});
		}
	}

	describe("deliverable preview keeps 「新」 badge until content actually loads", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			sessionStorage.clear();
			coldCache.clear();
			Object.defineProperty(document, "hidden", { value: false, configurable: true });
			Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			coldCache.clear();
			vi.restoreAllMocks();
		});

		it(
			"preserves 「新」 badge when clicking deliverable card or switching tab hits HTTP 503, and " +
				"clears only after load succeeds",
			async () => {
			const reportPath = "deliverables/I5058/report.md";
			const notesPath = "deliverables/I5058/notes.md";
			const reportTab: WireArtifactTab = { id: `path:${reportPath}`, kind: "md", label: "report.md",
				path: reportPath, updatedAt: NOW - 2_000 };
			const notesTab: WireArtifactTab = { id: `path:${notesPath}`, kind: "md", label: "notes.md",
				path: notesPath, updatedAt: NOW - 1_000 };
			const issue = makeIssue({ artifactTabs: [reportTab, notesTab] });
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				epoch: "ep-i5058",
				seq: 10,
				serverTime: NOW,
				unreadCutoverAt: CUTOVER,
				actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: NOW }],
				openIssues: [issue],
			}));

			const readBodies: Array<Record<string, unknown>> = [];
			let reportAttempt = 0;
			let notesAttempt = 0;
			let resolveFirstReport!: (res: Response) => void;
			let resolveFirstNotes!: (res: Response) => void;

			const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
				const url = decodeURIComponent(String(input));
				if (url.includes("/api/issues/I5058/read")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					readBodies.push(body);
					return Promise.resolve(Response.json({ ok: true, issueId: "I5058", tabSeenAt: body.tabSeen ?? {} }));
				}
				if (url.includes("/api/issues/I5058")) {
					return Promise.resolve(Response.json({
						id: "I5058",
						title: issue.title,
						body: `![[${reportPath}]]\n\n![[${notesPath}]]`,
						status: "doing",
						artifactTabs: [reportTab, notesTab],
					}));
				}
				if (url.includes("/api/work-file") && url.includes(reportPath)) {
					reportAttempt += 1;
					if (reportAttempt === 1) {
						return new Promise<Response>((resolve) => { resolveFirstReport = resolve; });
					}
					return Promise.resolve(new Response("# 交付报告正文", { status: 200, headers: { "content-type": "text/markdown" } }));
				}
				if (url.includes("/api/work-file") && url.includes(notesPath)) {
					notesAttempt += 1;
					if (notesAttempt === 1) {
						return new Promise<Response>((resolve) => { resolveFirstNotes = resolve; });
					}
					return Promise.resolve(new Response("# 补充记录正文", { status: 200, headers: { "content-type": "text/markdown" } }));
				}
				return Promise.resolve(Response.json({ ok: true }));
			}) as unknown as typeof fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);

			const cache = new ColdCache();
			act(() => {
				root.render(
					<WorkbenchShell
						store={store}
						viewportWidth={1440}
						defaultSelectedIssueId="I5058"
						artifactsHasChrome
						issueDetailPanel={(ctx) => (
							<IssueDetailPane
								issueId={ctx.selectedIssueId!}
								store={store}
								cache={cache}
								fetchImpl={fetchImpl}
								onOpenArtifacts={ctx.openArtifacts}
								onRefClick={ctx.openRef}
							/>
						)}
						artifactsPanel={(ctx) => ctx.paneState.mode !== "three_pane" ? (
							<ArtifactsPane
								issue={ctx.selectedIssue}
								issueId={ctx.selectedIssueId ?? undefined}
								tabs={ctx.artifactTabs}
								activeTabId={ctx.activeArtifactTab?.id ?? null}
								onSelectTab={ctx.activateArtifactTab}
								onClose={ctx.closeAllArtifacts}
								store={store}
								cache={cache}
								fetchImpl={fetchImpl}
							/>
						) : null}
						chatPanel={<div />}
					/>,
				);
			});
			await flushMicrotasks();

			const shell = () => container.querySelector<HTMLElement>("[data-workbench-shell]");
			expect(shell()?.dataset.artifactsOpen).toBe("false");
			expect(container.querySelector(`[data-ref-embed-new="${reportPath}"]`)?.textContent?.trim()).toBe("新");

			// 1. Click deliverable card while GET /api/work-file is pending -> must NOT clear 「新」 or POST /read
			act(() => {
				container.querySelector<HTMLButtonElement>(`[data-ref="${reportPath}"][data-ref-embed="card"]`)!.click();
			});
			await flushMicrotasks();
			expect(shell()?.dataset.artifactsOpen).toBe("true");
			expect(container.querySelector("[data-artifact-loading]")).not.toBeNull();
			expect(readBodies).toEqual([]);
			expect(container.querySelector(`[data-ref-embed-new="${reportPath}"]`)?.textContent?.trim()).toBe("新");
			expect(container.querySelector(`[data-artifact-tab-new="${reportTab.id}"]`)).not.toBeNull();

			// 2. GET /api/work-file fails with HTTP 503 -> must STILL NOT clear 「新」 or POST /read
			await act(async () => {
				resolveFirstReport(Response.json({ error: "Service Unavailable" }, { status: 503 }));
			});
			await flushMicrotasks();
			expect(container.querySelector("[data-artifact-error]")).not.toBeNull();
			expect(readBodies).toEqual([]);
			expect(container.querySelector(`[data-ref-embed-new="${reportPath}"]`)?.textContent?.trim()).toBe("新");
			expect(container.querySelector(`[data-artifact-tab-new="${reportTab.id}"]`)).not.toBeNull();

			// 3. Close preview after 503 failure -> 「新」 badge stays intact on the card
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-tab-id='issue']")!.click();
			});
			await flushMicrotasks();
			expect(shell()?.dataset.artifactsOpen).toBe("false");
			expect(readBodies).toEqual([]);
			expect(container.querySelector(`[data-ref-embed-new="${reportPath}"]`)?.textContent?.trim()).toBe("新");

			// 4. Re-click deliverable card and succeed (HTTP 200) -> renders content and clears 「新」 via POST /read
			act(() => {
				container.querySelector<HTMLButtonElement>(`[data-ref="${reportPath}"][data-ref-embed="card"]`)!.click();
			});
			await flushMicrotasks();
			expect(container.textContent).toContain("交付报告正文");
			expect(readBodies).toEqual([{ tabSeen: { [reportPath]: reportTab.updatedAt } }]);
			expect(container.querySelector(`[data-ref-embed-new="${reportPath}"]`)).toBeNull();
			expect(container.querySelector(`[data-artifact-tab-new="${reportTab.id}"]`)).toBeNull();

			// 5. Switch to second tab via WorkbenchShell.activateArtifactTab when /api/work-file fails with 503 -> keeps 「新」
			act(() => {
				container.querySelector<HTMLButtonElement>(`[data-tab-id="${notesTab.id}"]`)!.click();
			});
			await flushMicrotasks();
			expect(container.querySelector("[data-artifact-loading]")).not.toBeNull();
			expect(readBodies).toHaveLength(1);
			expect(container.querySelector(`[data-artifact-tab-new="${notesTab.id}"]`)).not.toBeNull();

			await act(async () => {
				resolveFirstNotes(Response.json({ error: "Service Unavailable" }, { status: 503 }));
			});
			await flushMicrotasks();
			expect(container.querySelector("[data-artifact-error]")).not.toBeNull();
			expect(readBodies).toHaveLength(1);
			expect(container.querySelector(`[data-artifact-tab-new="${notesTab.id}"]`)).not.toBeNull();

			// 6. Retry second tab -> HTTP 200 -> clears 「新」 and posts tabSeen for notes.md
			act(() => {
				container.querySelector<HTMLButtonElement>("[data-artifact-error] button")!.click();
			});
			await flushMicrotasks();
			expect(container.textContent).toContain("补充记录正文");
			expect(readBodies).toEqual([
				{ tabSeen: { [reportPath]: reportTab.updatedAt } },
				{ tabSeen: { [notesPath]: notesTab.updatedAt } },
			]);
			expect(container.querySelector(`[data-artifact-tab-new="${notesTab.id}"]`)).toBeNull();
		});

		it("does not clear 「新」 when ArtifactsPane is mounted while hidden, and clears once visible", async () => {
			const path = "deliverables/I5058/hidden.md";
			const tab: WireArtifactTab = { id: `path:${path}`, kind: "md", label: "hidden.md", path, updatedAt: NOW - 500 };
			const issue = makeIssue({ artifactCount: 1, artifactTabs: [tab] });
			const store = new SyncStore();
			store.hydrate(makeBootstrap({
				epoch: "ep-i5058-hidden",
				seq: 11,
				serverTime: NOW,
				unreadCutoverAt: CUTOVER,
				actors: [{ id: "agent1", name: "Leaf", kind: "root", status: "idle", updatedAt: NOW }],
				openIssues: [issue],
			}));

			const readBodies: Array<Record<string, unknown>> = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.includes("/read")) {
					const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
					readBodies.push(body);
					return Response.json({ ok: true, issueId: "I5058", tabSeenAt: body.tabSeen ?? {} });
				}
				return new Response("# 已加载但面板隐藏", { status: 200, headers: { "content-type": "text/markdown" } });
			}) as unknown as typeof fetch;

			const cache = new ColdCache();
			const renderPane = (visible: boolean) => act(() => {
				root.render(
					<ArtifactsPane
						issue={issue}
						issueId="I5058"
						tabs={[tab]}
						activeTabId={tab.id}
						visible={visible}
						store={store}
						cache={cache}
						fetchImpl={fetchImpl}
					/>,
				);
			});

			renderPane(false);
			await flushMicrotasks();
			expect(container.textContent).toContain("已加载但面板隐藏");
			expect(readBodies).toEqual([]);
			expect(container.querySelector(`[data-artifact-tab-new="${tab.id}"]`)?.textContent?.trim()).toBe("新");

			renderPane(true);
			await flushMicrotasks();
			expect(readBodies).toEqual([{ tabSeen: { [path]: tab.updatedAt } }]);
			expect(container.querySelector(`[data-artifact-tab-new="${tab.id}"]`)).toBeNull();
		});
	});

	afterAll(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.history.replaceState(null, "", "/");
		document.title = "";
	});
});
