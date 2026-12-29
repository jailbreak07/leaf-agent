// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppRouter } from "@/app/use-app-router.ts";
import { formatAppLocation, HOME_LOCATION } from "@/core/state/app-route.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flush, flushUntil, setInputValue } from "../helpers/dom.ts";
import { jsonRes, makeIssue, makeStore } from "../helpers/fixtures.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";

describe("Artifacts library issue selection and search open", () => {
	const shared = "deliverables/I1/报告 & 方案.md";

	function row(issueId: string, path = shared) {
		return { id: issueId + ":" + path, path, label: issueId, name: "报告.md", kind: "md", issueId,
			issueStatus: "doing", issueTitle: issueId, updatedAt: 1 };
	}

	const link = (issueId: string | null) => formatAppLocation({ ...HOME_LOCATION, tab: "artifacts",
		artifactPath: shared, artifactIssueId: issueId });

	const container = document.createElement("div");

	const find = (selector: string) => container.querySelector<HTMLElement>(selector);

	const click = (selector: string) => act(() => find(selector)!.click());

	let unmount: () => void;

	afterEach(() => { unmount(); container.remove(); history.replaceState(null, "", "/"); localStorage.clear(); });

	async function mount(initial: string, catalog: (params: URLSearchParams) => Response | Promise<Response>) {
		const cache = new ColdCache(), store = makeStore({ openIssues: ["I1", "I2"].map(id => makeIssue(
			{ id, state: "doing" })) });
		const opened: string[] = [];
		const fetchImpl: typeof fetch = async input => {
			const url = new URL(String(input), location.href);
			if (url.pathname === "/api/artifacts") return catalog(url.searchParams);
			if (url.pathname === "/api/work-file") return new Response("# 历史正文\n\n[[docs/appendix.md]]");
			return jsonRes({ ok: true, seq: 15, inboxSeq: 12 });
		};
		function Library() {
			const { location: loc, navigate } = useAppRouter();
			return <ArtifactsLibraryPage cache={cache} store={store} fetchImpl={fetchImpl}
				selectedPath={loc.artifactPath} selectedIssueId={loc.artifactIssueId} selectedRef={loc.artifactRef}
				onSelectPath={(artifactPath, artifactIssueId, replace) => navigate({ ...HOME_LOCATION,
					tab: "artifacts", artifactPath, artifactIssueId }, { replace })}
				onSelectRef={artifactRef => navigate({ ...loc, artifactRef })}
				onOpenIssue={id => opened.push(id)} />;
		}
		history.replaceState(null, "", initial);
		document.body.append(container);
		const root = createRoot(container);
		unmount = () => act(() => root.unmount());
		act(() => root.render(<Library />));
		await flush();
		return { store, opened };
	}

	it.each(["body-only phrase", "I2 季度"])("keeps server full-text results for %s and shows server totals", async query => {
		const hit = { ...row("I2", "deliverables/I2/chart.md"), label: "季度" };
		await mount("/artifacts", params => jsonRes(params.get("q") === query
			? { items: [hit], hasMore: true, total: 312 }
			: { items: [row("I1")], hasMore: true, total: 2000 }));
		expect(find("[data-artifacts-count]")?.textContent).toBe("2000");
		act(() => setInputValue(container.querySelector<HTMLInputElement>("[data-artifacts-search]")!, query));
		await flushUntil(() => !!find('[data-artifact-open-issue="I2"]'));
		expect(find("[data-artifacts-count]")?.textContent).toBe("312");
		expect(find('[role="option"][aria-selected="true"]')?.dataset.artifactLibraryItem).toBe(hit.path);
		expect(find('[data-artifact-open-issue="I2"]')).toBeTruthy();
	});

	it("shows only unseen revisions in the library, independently of the selected row", async () => {
		const { store } = await mount("/artifacts", () => jsonRes({ items: [row("I1"), row("I2")] }));
		const badge = '[data-artifacts-issue-group="I2"] [data-artifact-unread]';
		expect(find(badge)).toBeTruthy();
		act(() => { store.patchIssueOwnerStateOptimistic("I2", { tabSeen: { [shared]: 1 } }); });
		expect(find(badge)).toBeNull();
	});

	it("new tab follows the library issue selection when both rows use the same HTML", async () => {
		const path = "deliverables/I1/共同方案.html";
		await mount("/artifacts", () => jsonRes({ items: ["I1", "I2"].map(id => ({ ...row(id, path),
			kind: "html", name: "共同方案.html" })) }));
		for (const id of ["I1", "I2"]) {
			click(`[data-artifacts-issue-group="${id}"] [data-artifact-library-item]`);
			await flush();
			const href = container.querySelector<HTMLAnchorElement>('a[aria-label="在新标签页打开"]')!.href;
			expect(new URL(href).searchParams.get("issueId")).toBe(id);
		}
	});

	it("Enter opens the only search hit and links to its issue even for a shared path", async () => {
		const { opened } = await mount("/artifacts", () => jsonRes({ items: [row("I1"), row("I2")] }));
		const input = container.querySelector<HTMLInputElement>("[data-artifacts-search]")!;
		const enter = (isComposing = false) => act(() => { input.dispatchEvent(new KeyboardEvent(
			"keydown", { key: "Enter", isComposing, bubbles: true })); });
		enter();
		act(() => setInputValue(input, "I2"));
		enter(true);
		expect(location.pathname + location.search).toBe(link("I1"));
		enter();
		await flush();
		expect(find('[data-artifacts-issue-group="I2"] [aria-selected="true"]')).toBeTruthy();
		expect(location.pathname + location.search).toBe(link("I2"));
		click("[data-artifact-open-issue]");
		expect(opened).toEqual(["I2"]);
	});

	it("switches the preview and actual reply target across nonempty scopes, including shared paths", async () => {
		const open = row("I1", "deliverables/I1/old.md");
		const pending = { ...row("I3"), openRequestCount: 1 };
		const closed = { ...row("I4"), issueStatus: "done" };
		const lookups: string[] = [];
		const { opened } = await mount("/artifacts", params => {
			if (params.has("path")) {
				lookups.push(params.get("issueId")!);
				return jsonRes({ items: [open, pending, closed].filter(it => it.issueId === params.get("issueId")) });
			}
			switch (params.get("status")) {
				case "pending_reply": return jsonRes({ items: [pending] });
				case "closed": return jsonRes({ items: [closed] });
				case "open": return jsonRes({ items: [open] });
				default: return jsonRes({ items: [open, pending] });
			}
		});
		const historyLength = history.length;
		for (const [scope, item] of [["pending", pending], ["closed", closed], ["open", open]] as const) {
			click(`[data-artifacts-scope="${scope}"]`);
			await flush();
			expect(find('[role="option"][aria-selected="true"]')?.dataset.artifactLibraryItem).toBe(item.path);
			expect(find("[data-artifact-open-issue]")?.dataset.artifactOpenIssue).toBe(item.issueId);
			expect(new URLSearchParams(location.search).get("issue")).toBe(item.issueId);
			expect(new URLSearchParams(location.search).get("path")).toBe(item.path);
			expect(history.length).toBe(historyLength);
			expect(find("textarea")).toBeNull();
			click("[data-artifact-open-issue]");
			expect(opened.at(-1)).toBe(item.issueId);
		}
		expect(lookups).toEqual([]);
	});

	it.each(["kind", "search"])("selects the first %s match without Enter and keeps an explicit matching link",
		async filter => {
		const old = { ...row("I1", "deliverables/I1/old.txt"), name: "old.txt", kind: "txt" };
		const matches = [row("I2"), row("I3", "deliverables/I3/next.md")];
		const { opened } = await mount("/artifacts", params => {
			if (params.has("path")) return jsonRes({ items: [old, ...matches].filter(it => it.issueId ===
				params.get("issueId")) });
			return jsonRes({ items: params.has("q") || params.has("kind") ? matches : [old, ...matches] });
		});
		if (filter === "kind") click('[data-artifacts-kind="md"]');
		else act(() => setInputValue(container.querySelector<HTMLInputElement>("[data-artifacts-search]")!, "报告"));
		await flushUntil(() => location.pathname + location.search === link("I2"));
		expect(location.pathname + location.search).toBe(link("I2"));
		expect(find('[data-artifacts-issue-group="I2"] [aria-selected="true"]')).toBeTruthy();
		expect(find("textarea")).toBeNull();
		click("[data-artifact-open-issue]");
		expect(opened).toEqual(["I2"]);

		click('[data-artifacts-issue-group="I3"] [role="option"]');
		click('[data-artifacts-scope="open"]');
		await flush();
		expect(find('[data-artifacts-issue-group="I3"] [aria-selected="true"]')).toBeTruthy();
		expect(find('[data-artifact-open-issue="I3"]')).toBeTruthy();
		expect(new URLSearchParams(location.search).get("issue")).toBe("I3");
	});

	it("hides the excluded reply target while searching and respects a click before the response", async () => {
		let resolve!: (response: Response) => void, requested = false;
		const delayed = new Promise<Response>(done => { resolve = done; });
		const choice = { ...row("I2"), label: "季度方案" };
		await mount("/artifacts", params => {
			if (params.has("q")) { requested = true; return delayed; }
			return jsonRes({ items: [row("I1", "deliverables/I1/old.md"), choice] });
		});
		expect(find('[data-artifact-open-issue="I1"]')).toBeTruthy();
		act(() => setInputValue(container.querySelector<HTMLInputElement>("[data-artifacts-search]")!, "季度"));
		expect(find("[data-artifact-open-issue]")).toBeNull();
		await flushUntil(() => requested);
		expect(requested).toBe(true);
		expect(find("[data-artifact-open-issue]")).toBeNull();
		click('[data-artifacts-issue-group="I2"] [role="option"]');
		resolve(jsonRes({ items: [{ ...row("I3", "deliverables/I3/new.md"), label: "季度报告" }, choice] }));
		await flush();
		expect(find('[data-artifacts-issue-group="I3"]')).toBeTruthy();
		expect(location.pathname + location.search).toBe(link("I2"));
		expect(find('[data-artifact-open-issue="I2"]')).toBeTruthy();
	});

	it("preserves a matching deep link hidden by path deduplication during a filter edit", async () => {
		await mount(link("I1"), params => jsonRes({ items: [row(params.get("issueId") ?? "I2")] }));
		const issueLink = find('[data-artifact-open-issue="I1"]');
		expect(issueLink).toBeTruthy();
		click('[data-artifacts-kind="md"]');
		await flush();
		expect(find('[data-artifacts-issue-group="I2"] [aria-selected="false"]')).toBeTruthy();
		expect(location.pathname + location.search).toBe(link("I1"));
		expect(find('[data-artifact-open-issue="I1"]')).toBeTruthy();
	});

	it("pins the actual issue link across search, status, SSE reorder and ref back", async () => {
		let latest = "I2", updatedAt = Date.now();
		const { store, opened } = await mount("/artifacts", params => {
			if (params.get("path") && params.get("path") !== shared || params.has("status")) return jsonRes({ items: [] });
			return jsonRes({ items: [row(params.get("issueId") ?? params.get("q") ?? latest)] });
		});
		expect(location.pathname + location.search).toBe(link("I2"));
		act(() => setInputValue(container.querySelector<HTMLInputElement>("[data-artifacts-search]")!, "I1"));
		await flushUntil(() => !!find('[data-artifacts-issue-group="I1"]'));
		click("[data-artifact-library-item]");
		click('[aria-label="清空搜索"]');
		await flush();
		expect(find('[data-artifacts-issue-group="I2"] [aria-selected="false"]')).toBeTruthy();
		expect(find('[data-artifact-open-issue="I1"]')).toBeTruthy();
		click('[data-artifacts-scope="closed"]');
		await flush();
		expect(find("[data-artifact-library-item]")).toBeNull();
		expect(find("[data-artifact-open-issue]")).toBeNull();
		expect(location.pathname + location.search).toBe(link("I1"));
		click('[data-artifacts-scope="all"]');
		await flushUntil(() => !!find('[data-artifact-open-issue="I1"]'));
		expect(find('[data-artifact-open-issue="I1"]')).toBeTruthy();
		for (const id of ["I1", "I2"]) {
			latest = id;
			act(() => store.upsertIssue(makeIssue({ id: "I2", title: "其他更新 " + id, updatedAt: ++updatedAt, state: "doing" })));
			await flush();
			expect(find(`[data-artifacts-issue-group="${id}"]`)).toBeTruthy();
			expect(find('[data-artifact-open-issue="I1"]')).toBeTruthy();
			expect(location.pathname + location.search).toBe(link("I1"));
		}
		click("[data-artifact-open-issue]");
		expect(opened).toEqual(["I1"]);
		click('[data-ref="docs/appendix.md"]');
		await flush();
		expect(find("[data-artifact-open-issue]")).toBeNull();
		click("[data-artifacts-mobile-back]");
		await flush();
		expect(location.pathname + location.search).toBe(link("I1"));
		expect(find('[data-artifact-open-issue="I1"]')).toBeTruthy();
	});

	it.each(["I1", null])("opens a cold historical link (%s), pages both ways and filters across pages", async issueId => {
		const lookups: URLSearchParams[] = [];
		const first = Array.from({ length: 200 }, (_, i) => ({ ...row("I2", `deliverables/I2/${i}.html`), kind: "html" }));
		await mount(link(issueId), params => {
			if (params.has("path")) {
				lookups.push(params);
				return jsonRes({ items: [row("I1")] });
			}
			return params.get("offset") === "200" || params.get("kind") === "md"
				? jsonRes({ items: [row("I1")] }) : jsonRes({ items: first, hasMore: true });
		});
		expect(location.pathname + location.search).toBe(link("I1"));
		expect(lookups[0]?.get("path")).toBe(shared);
		expect(lookups[0]?.get("issueId")).toBe(issueId);
		expect(find("[data-artifact-markdown]")?.textContent).toContain("历史正文");
		const issueLink = find('[data-artifact-open-issue="I1"]');
		expect(issueLink).toBeTruthy();
		expect(container.querySelectorAll("[data-artifact-library-item]")).toHaveLength(200);
		expect(find("[data-artifacts-count]")?.textContent).toBe("200+");
		click('nav[aria-label="交付物分页"] button:last-child');
		await flush();
		expect(find("[data-artifacts-count]")?.textContent).toBe("201");
		expect(find('[data-artifact-library-item][aria-selected="true"]')).toBeTruthy();
		click('nav[aria-label="交付物分页"] button:first-child');
		await flush();
		expect(container.querySelectorAll("[data-artifact-library-item]")).toHaveLength(200);
		click('[data-artifacts-kind="md"]');
		await flush();
		expect(find('[data-artifact-library-item][aria-selected="true"]')).toBeTruthy();
		expect(find('[data-artifact-open-issue="I1"]')).toBeTruthy();
	});

	it("previews a valid deliverable path even when it is omitted from the artifact list", async () => {
		await mount(link("I1"), params => jsonRes({ items: params.has("issueId") ? [] : [row("I2")] }));
		await flushUntil(() => !!find("[data-artifact-markdown]"));
		expect(find("[data-artifact-markdown]")?.textContent).toContain("历史正文");
		expect(find("textarea")).toBeNull();
		expect(find("[data-artifact-open-issue]")).toBeNull();
	});

	it("ignores an older lookup that finishes after another issue was explicitly selected", async () => {
		let resolve!: (response: Response) => void;
		const pending = new Promise<Response>(done => { resolve = done; });
		await mount(link("I1"), params => params.has("path") ? pending : jsonRes({ items: [row("I2")] }));
		expect(find("[data-artifact-open-issue]")).toBeNull();
		click("[data-artifact-library-item]");
		resolve(jsonRes({ items: [row("I1")] }));
		await flush();
		expect(location.pathname + location.search).toBe(link("I2"));
		expect(find('[data-artifact-open-issue="I2"]')).toBeTruthy();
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

describe("Zero-match filter preview clearing and narrow layout", () => {
	const HTML_ITEM = {
		id: "I5001:deliverables/I5001/report.html",
		path: "deliverables/I5001/report.html",
		name: "report.html",
		label: "季度经营复盘与改进方案报告",
		kind: "html" as const,
		issueId: "I5001",
		issueTitle: "经营复盘",
		issueStatus: "doing",
		projectId: null,
		updatedAt: Date.UTC(2026, 11, 21, 15, 30, 0),
	};

	describe("Artifacts zero-match filter clears preview and issue link and narrow header layout stays readable", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.append(container);
			root = createRoot(container);
			history.replaceState(null, "", "/artifacts");
			localStorage.clear();
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			history.replaceState(null, "", "/");
			localStorage.clear();
		});

		it(
			"immediately clears stale HTML preview and issue link when filter matches 0 " +
				"items, and restores on reset",
			async () => {
			const cache = new ColdCache();
			const store = makeStore({ openIssues: [makeIssue({ id: "I5001", title: "经营复盘", state: "doing" })] });
			const fetchImpl: typeof fetch = async (input) => {
				const url = new URL(String(input), location.href);
				if (url.pathname === "/api/artifacts") {
					if (url.searchParams.has("path")) return jsonRes({ items: [HTML_ITEM] });
					const kind = url.searchParams.get("kind");
					const status = url.searchParams.get("status");
					const q = url.searchParams.get("q");
					if (kind === "image" || status === "closed" || q === "no-match-xyz") return jsonRes({ items: [] });
					return jsonRes({ items: [HTML_ITEM] });
				}
				if (url.pathname.endsWith("/page")) return new Response("<html><body><h1>Report</h1></body></html>",
					{ headers: { "content-type": "text/html" } });
				return jsonRes({ ok: true });
			};

			function RoutedLibrary({ resetFiltersSeq = 0 }) {
				const { location: loc, navigate } = useAppRouter();
				return (
					<ArtifactsLibraryPage
						cache={cache}
						resetFiltersSeq={resetFiltersSeq}
						store={store}
						fetchImpl={fetchImpl}
						selectedPath={loc.artifactPath}
						selectedIssueId={loc.artifactIssueId}
						selectedRef={loc.artifactRef}
						onSelectPath={(artifactPath, artifactIssueId, replace) =>
							navigate({ ...HOME_LOCATION, tab: "artifacts", artifactPath, artifactIssueId }, { replace })
						}
						onSelectRef={(artifactRef) => navigate({ ...loc, artifactRef })}
						onOpenIssue={() => {}}
					/>
				);
			}

			act(() => root.render(<RoutedLibrary />));
			await flushUntil(() => !!container.querySelector("[data-artifact-html]"));
			expect(container.querySelector("[data-artifact-html]")).not.toBeNull();
			expect(container.querySelector('[data-artifact-open-issue="I5001"]')).not.toBeNull();

			// Only available kinds are shown. An empty status filter still unmounts the preview.
			expect(Array.from(container.querySelectorAll<HTMLElement>("[data-artifacts-kind]"), el => el.dataset.artifactsKind))
				.toEqual(["all", "html"]);
			act(() => container.querySelector<HTMLButtonElement>('[data-artifacts-scope="closed"]')!.click());
			await flush();
			expect(container.querySelector("[data-artifacts-count]")?.textContent).toBe("0");
			expect(container.querySelector("[data-artifact-library-item]")).toBeNull();
			expect(container.querySelector("[data-artifact-html]")).toBeNull();
			expect(container.querySelector("[data-artifact-open-issue]")).toBeNull();
			expect(container.querySelector("textarea")).toBeNull();
			expect(container.querySelector("[data-chat-send]")).toBeNull();
			expect(container.querySelector("[data-artifacts-preview-empty]")?.textContent).toContain("当前筛选条件下无交付物");
			expect(container.querySelector("[data-artifacts-library-list]")?.textContent).not.toContain("清空筛选");
			expect(container.querySelectorAll("[data-artifacts-kind]")).toHaveLength(0);

			// 2. Click 「清空筛选条件」 -> restores list, preview, and issue link cleanly.
			act(() => container.querySelector<HTMLButtonElement>("[data-artifacts-reset-filters]")!.click());
			await flushUntil(() => !!container.querySelector("[data-artifact-html]"));
			expect(container.querySelector("[data-artifact-html]")).not.toBeNull();

			// 3. Search with 0 matches -> also hides stale preview and issue link.
			act(() => setInputValue(container.querySelector<HTMLInputElement>("[data-artifacts-search]")!, "no-match-xyz"));
			await flushUntil(() => container.querySelector("[data-artifacts-preview-empty]")?.textContent
				?.includes("当前筛选条件下无交付物") ?? false);
			expect(container.querySelector("[data-artifact-open-issue]")).toBeNull();
			expect(container.querySelector("[data-artifact-html]")).toBeNull();

			// An explicit re-open of this same URL clears filters exactly once.
			act(() => root.render(<RoutedLibrary resetFiltersSeq={1} />));
			await flushUntil(() => !!container.querySelector("[data-artifact-html]"));
			expect(container.querySelector<HTMLInputElement>("[data-artifacts-search]")!.value).toBe("");
			expect(container.querySelector("[data-artifact-html]")).not.toBeNull();
			act(() => container.querySelector<HTMLButtonElement>('[data-artifacts-scope="closed"]')!.click());
			await flush();
			act(() => root.render(<RoutedLibrary resetFiltersSeq={1} />));
			expect(container.querySelector("[data-artifact-open-issue]")).toBeNull();
			expect(container.querySelector("[data-artifact-html]")).toBeNull();
		});

		it(
			"uses container-responsive widths and flex truncation in ArtifactsLibraryPage header so title never crushes to 0px",
			async () => {
			const fetchImpl: typeof fetch = async (input) => {
				const url = new URL(String(input), location.href);
				if (url.pathname === "/api/artifacts") return jsonRes({ items: [HTML_ITEM] });
				return new Response("<html><body>Report</body></html>", { headers: { "content-type": "text/html" } });
			};
			act(() =>
				root.render(
					<ArtifactsLibraryPage
						cache={new ColdCache()}
						store={makeStore()}
						fetchImpl={fetchImpl}
						onOpenIssue={() => {}}
					/>,
				),
			);
			await flushUntil(() => !!container.querySelector("[data-artifacts-library-preview] h2"));

			const page = container.querySelector<HTMLElement>("[data-artifacts-library-page]")!;
			const list = container.querySelector<HTMLElement>("[data-artifacts-library-list]")!;
			const preview = container.querySelector<HTMLElement>("[data-artifacts-library-preview]")!;
			const title = preview.querySelector<HTMLElement>("header h2")!;
			const titleRow = title.parentElement!;
			const updatedAt = Array.from(preview.querySelectorAll("header span")).find((el) => el.textContent?.includes("更新于"))!;
			const openIssueBtn = preview.querySelector<HTMLElement>('[data-artifact-open-issue="I5001"]')!;

			expect(page.className).toContain("[container-type:inline-size]");
			expect(preview.className).toContain("[container-type:inline-size]");
			expect(preview.className).toContain("[container-name:artifacts-pane]");
			expect(list.className).not.toContain("lg:w-[356px]");
			expect(list.className).toContain("md:w-[clamp(224px,40%_-_64px,356px)]");
			expect(titleRow.className).toContain("min-w-0");
			expect(titleRow.className).toContain("flex-1");
			expect(titleRow.className).toContain("overflow-hidden");
			expect(title.className).toContain("min-w-0");
			expect(title.className).toContain("flex-1");
			expect(title.className).toContain("truncate");
			expect(title.textContent).toBe("季度经营复盘与改进方案报告");
			expect(title.title).toBe("季度经营复盘与改进方案报告");
			expect(list.querySelector("[data-artifact-card-title]")?.textContent).toBe(title.title);
			expect(updatedAt.className).not.toContain("lg:inline");
			expect(updatedAt.className).toMatch(/@\[\d+px\]:inline/);
			expect(preview.querySelector("header [data-artifacts-issue-id]")?.textContent).toBe(openIssueBtn.dataset.artifactOpenIssue);
			expect(openIssueBtn.querySelector("span")?.className).toMatch(/@\[\d+px\]:inline/);
		});

		it("routes the library overflow menu to the active HTML viewer and restores keyboard focus", async () => {
			const fetchImpl: typeof fetch = async input => {
				const url = new URL(String(input), location.href);
				if (url.pathname === "/api/artifacts") return jsonRes({ items: [HTML_ITEM] });
				if (url.pathname.endsWith("/raw")) return new Promise<Response>(() => {}); // Keep copy pending during navigation.
				return new Response("<html><body>Report</body></html>");
			};
			await act(async () => root.render(<ArtifactsLibraryPage cache={new ColdCache()} store={makeStore()} fetchImpl={fetchImpl} onOpenIssue={vi.fn()} />));
			const header = container.querySelector("[data-artifacts-library-preview] header")!;
			const more = header.querySelector<HTMLButtonElement>("[data-artifact-actions-host]:not(:empty) + [data-artifact-more]")!;
			expect(header.querySelector("[data-artifact-open-issue] .lucide-ticket")).not.toBeNull();
			expect(header.querySelector('a[target="_blank"] .lucide-external-link')).not.toBeNull();
			const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
			const down = () => act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
			act(() => more.click());
			expect(items().map(item => item.textContent)).toEqual(["刷新预览", "复制内容", "下载文件"]);
			expect(document.activeElement).toBe(items()[0]);
			const refresh = vi.fn();
			header.querySelector("[data-artifact-refresh]")!.addEventListener("click", refresh);
			await act(async () => items()[0]!.click());
			expect(refresh).toHaveBeenCalledOnce();
			expect(document.activeElement).toBe(more);

			act(() => more.click());
			down();
			expect(document.activeElement).toBe(items()[1]);
			await act(async () => items()[1]!.click());
			expect(items()[1]!.getAttribute("aria-disabled")).toBe("true");
			expect(document.activeElement).toBe(items()[1]);
			down();
			expect(document.activeElement).toBe(items()[2]);
			const download = vi.fn((e: Event) => e.preventDefault());
			header.querySelector("[data-artifact-download]")!.addEventListener("click", download);
			act(() => items()[2]!.click());
			expect(download).toHaveBeenCalledOnce();
			expect(items()).toHaveLength(0);
			expect(document.activeElement).toBe(more);
		});

		it.each(["ux.html", "inbox-layout.md", "metrics-review.md"])("keeps the stem and extension adjacent for %s", async name => {
			const item = { ...HTML_ITEM, name, label: name };
			const fetchImpl: typeof fetch = async input => String(input).startsWith("/api/artifacts?")
				? jsonRes({ items: [item] }) : new Response("<html><body>Report</body></html>");
			await act(async () => root.render(<ArtifactsLibraryPage cache={new ColdCache()} store={makeStore()} fetchImpl={fetchImpl} />));
			const title = container.querySelector<HTMLElement>("[data-artifact-card-title]")!;
			const stem = title.querySelector<HTMLElement>(".flex > span")!;
			expect(title.textContent).toBe(name);
			expect(stem.textContent).toBe(name.slice(0, name.lastIndexOf(".")));
			expect(stem.classList.contains("truncate")).toBe(true);
			expect(stem.className).not.toMatch(/flex-1|min-w-\[4ch\]/);
			expect(stem.nextElementSibling?.textContent).toBe(name.slice(name.lastIndexOf(".")));
		});

		it("keeps the tab list and reopen control in a single preview toolbar",
			() => {
			act(() =>
				root.render(
					<ArtifactsPane
						issueId="I5001"
						tabs={[{ id: "t1", kind: "image", label: "quarterly-ops-review.png",
							path: "deliverables/I5001/quarterly-ops-review.png" }]}
						activeTabId="t1"
						onReturnToIssue={() => {}}
						onToggleDominant={() => {}}
						onClose={() => {}}
						headerTrailing={
							<button type="button" data-chat-reopen="">
								<span>展开对话 · I5001</span>
							</button>
						}
					/>,
				),
			);

			const pane = container.querySelector<HTMLElement>("[data-artifacts-pane]")!;
			const tablist = pane.querySelector<HTMLElement>('[role="tablist"]')!;
			const trailing = pane.querySelector<HTMLElement>("[data-artifact-trailing]")!;
			expect(pane.className).toContain("[container-type:inline-size]");
			expect(tablist.className).toContain("min-w-0");
			expect(tablist.className).toContain("flex-1");
			expect(tablist.className).toContain("overflow-x-auto");
			expect(trailing.parentElement).toBe(tablist.closest("header"));
			expect(trailing.parentElement?.className).toContain("h-14");
			expect(trailing.parentElement?.className).not.toContain("flex-wrap");
			expect(trailing.parentElement?.querySelector("[data-artifact-actions-host]")).not.toBeNull();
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
