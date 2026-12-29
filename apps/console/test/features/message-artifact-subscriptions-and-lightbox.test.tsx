// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { coldCache, ColdCache } from "@/data/cold-cache.ts";
import { SyncStore } from "@/data/sync-store.ts";
import { ArtifactsLibraryPage } from "@/features/artifacts/ArtifactsLibraryPage.tsx";
import { MessageBody, MessageRow } from "@/features/chat/MessageRow.tsx";
import { InboxRail } from "@/features/workbench/InboxRail.tsx";
import { flushMicrotasks } from "../helpers/dom.ts";
import { makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { clearLocalBlobCache, registerLocalBlob } from "@/core/state/local-blob-cache.ts";
import { isSafeOpenUrl } from "@/core/state/utils.ts";
import { handleDesktopDownload } from "@/data/download.ts";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import type { WireArtifactTab, WireIssueSummary } from "@/core/protocol/types.ts";
import { recordCachedArtifactTitle, useArtifactMetaByTarget } from "@/data/artifact-html-cache.ts";
import { clearCachedArtifactTitles, getTitleStore } from "@/data/artifact-titles.ts";

describe("Platform hover text and message selection quote swap", () => {
	const host = document.createElement("div");

	let root: Root;

	beforeEach(() => {
		document.body.append(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => root.unmount());
		host.remove();
		vi.restoreAllMocks();
	});

	it.each([false, true])("shows the full rail title and clamps the measured tooltip (collapsed=%s)", (collapsed) => {
		const store = new SyncStore(), title = "验收 " + "abcdef09".repeat(8);
		seedOwnerRail(store, { pending: [makeOwnerRailItem({ id: "I4669", title, openRequestCount: 1 })] });
		act(() => root.render(<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} collapsed={collapsed}
			store={store} />));
		const anchor = host.querySelector<HTMLButtonElement>("[data-inbox-item]")!;
		if (!collapsed) expect(anchor.title).toBe(`${title} (${anchor.dataset.inboxItem})`);
		if (!collapsed) Object.defineProperty(anchor.querySelector("[data-inbox-title]"), "scrollWidth", { value: 436 });
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			return this === anchor ? new DOMRect(0, window.innerHeight - 40, 44, 40) : new DOMRect(0, 0, 280, 112);
		});
		act(() => anchor.focus());
		const tip = document.querySelector<HTMLElement>("[data-rail-tooltip]")!;
		expect(tip.textContent).toContain(title);
		expect(tip.className).toContain("[overflow-wrap:anywhere]");
		expect(tip.style.top).toBe(`${window.innerHeight - 112 - 8}px`);
		act(() => anchor.blur());
		expect(document.body.contains(tip)).toBe(false);
	});

	it("keeps native title tooltips on truncated inbox titles even when a pending request summary enables the rich rail tooltip", () => {
		const store = new SyncStore();
		const longTitle = "超长待拍板标题用于在窄侧栏截断并验证原生悬停提示始终存在";
		seedOwnerRail(store, {
			pending: [
				makeOwnerRailItem({
					id: "P1",
					title: longTitle,
					attentionKind: "needs_reply",
					openRequestCount: 1,
					openRequests: [{
						inboxSeq: 12, issueId: "P1", requestNum: 1, requestRef: "Q1", senderId: "agent1",
						summary: "请确认是否执行该方案", createdAt: Date.now(),
						resolvedAt: null, resolvedReason: null, resolvedBy: null, resolvedSourceSeq: null,
					}],
				}),
			],
		});
		act(() => root.render(<InboxRail selectedIssueId={null} onSelectIssue={vi.fn()} collapsed={false} store={store} />));
		const titleEl = host.querySelector<HTMLElement>('[data-inbox-title="P1"]');
		expect(titleEl?.getAttribute("title")).toBe(longTitle);
	});

	it("preserves platform suffixes and full hover text with and without a separate document title", async () => {
		const items = ["Windows", "macOS", "Linux"].map((platform, i) => {
			const name = "release-validation-".repeat(4) + platform + ".txt";
			return { id: platform, kind: "txt", path: "/deliverables/I1/" + name, name, label: i ? "发布验收" : name,
				issueId: "I1", issueTitle: "报告", issueStatus: "doing", updatedAt: Date.now() - i };
		});
		const fetchImpl = async (url: RequestInfo | URL) => String(url).startsWith("/api/artifacts?")
			? Response.json({ items }) : new Response("text");
		act(() => root.render(<ArtifactsLibraryPage store={new SyncStore()} cache={new ColdCache()}
			fetchImpl={fetchImpl} />));
		await flushMicrotasks();
		for (const item of items) {
			const row = host.querySelector<HTMLButtonElement>(`[data-artifact-library-item="${item.path}"]`)!;
			expect(row.title).toContain(item.name);
			expect(row.textContent).toContain(item.name);
			expect(row.querySelector(".shrink-0 > bdi")?.textContent).toContain(item.id + ".txt");
		}
	});

	it("replaces whole-message quote during selection and restores it after quoting only the excerpt", () => {
		const quote = vi.fn();
		const message = { id: "msg-77", threadId: "main", role: "assistant" as const, text: "需要核对这一段结论",
			createdAt: Date.now() };
		act(() => root.render(<MessageRow store={new SyncStore()} message={message} onQuoteMessage={quote} />));
		const node = host.querySelector("[data-turn-answer] p")!.firstChild!;
		act(() => {
			window.getSelection()!.setBaseAndExtent(node, 2, node, 4);
			document.dispatchEvent(new Event("selectionchange"));
		});
		expect(host.querySelector("[data-message-quote]")).toBeNull();
		const snippet = host.querySelector<HTMLButtonElement>("[data-quote-selection]")!;
		expect(snippet.title).toBe("引用所选内容");
		expect(snippet.getAttribute("aria-label")).toBe(snippet.title);
		act(() => snippet.click());
		expect(quote).toHaveBeenCalledWith(expect.objectContaining({ excerpt: "核对" }));
		expect(host.querySelector("[data-message-quote]")).not.toBeNull();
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

describe("Lightbox same-origin blob preview and image download", () => {
	describe("lightbox same-origin blob preview and remote image download", () => {
		let container: HTMLDivElement;
		let root: Root;

		const setApiBaseMeta = (value: string | null) => {
			document.querySelector('meta[name="leaf-api-base"]')?.remove();
			if (value !== null) {
				const meta = document.createElement("meta");
				meta.name = "leaf-api-base";
				meta.content = value;
				document.head.appendChild(meta);
			}
		};

		const openLightbox = (source: string) => {
			act(() => root.render(<MarkdownView source={source} />));
			const trigger = container.querySelector<HTMLButtonElement>("[data-md-image-trigger]");
			expect(trigger).not.toBeNull();
			act(() => trigger!.click());
			const dialog = document.querySelector<HTMLDialogElement>('[data-dialog-kind="image-lightbox"]');
			expect(dialog).not.toBeNull();
			return dialog!;
		};

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
			clearLocalBlobCache();
			setApiBaseMeta(null);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			clearLocalBlobCache();
			setApiBaseMeta(null);
			vi.restoreAllMocks();
			vi.unstubAllGlobals();
		});

		it("only allows same-origin blob: URLs in isSafeOpenUrl when explicitly opted in", () => {
			const sameOriginBlob = `blob:${location.origin}/550e8400-e29b-41d4-a716-446655440000`;
			expect(isSafeOpenUrl(sameOriginBlob)).toBe(false);
			expect(isSafeOpenUrl(sameOriginBlob, true)).toBe(true);

			for (const bad of [
				"blob:https://evil.example/uuid",
				"blob:http://localhost:9999/uuid",
				`blob:${location.origin}@evil.example/uuid`,
				"blob:null/uuid",
				"blob:/api/images/abc",
				"blob:javascript:alert(1)",
				"javascript:alert(1)",
				"data:image/png;base64,AA==",
			]) {
				expect(isSafeOpenUrl(bad, true), bad).toBe(false);
			}
		});

		it("keeps the blob for display only and resolves both actions against the API base", () => {
			const blobUrl = `blob:${location.origin}/session-upload-1`;
			registerLocalBlob("/api/images/local-1", blobUrl);
			setApiBaseMeta("https://gw.example/team");

			const dialog = openLightbox("![shot.png](/api/images/local-1)");
			expect(container.querySelector("[data-md-image-trigger] img")?.getAttribute("src")).toBe(blobUrl);
			expect(dialog.querySelector("[data-lightbox-error]")).toBeNull();
			expect(dialog.querySelector<HTMLImageElement>("[data-lightbox-img]")?.getAttribute("src")).toBe(blobUrl);
			expect(dialog.querySelector<HTMLButtonElement>("[data-lightbox-zoom]")?.disabled).toBe(false);
			expect(dialog.querySelector("[data-lightbox-original]")?.getAttribute("href")).toBe(
				"https://gw.example/team/api/images/local-1");

			const downloadLink = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]");
			expect(downloadLink?.getAttribute("href")).toBe("https://gw.example/team/api/images/local-1?download=1");
			expect(downloadLink?.getAttribute("download")).toBe("shot.png");
		});

		it.each(["截图.png", "截图"])("sends a cached %s through native Save As", async name => {
			const invoke = vi.fn().mockResolvedValue(true), fetch = vi.fn(async () => new Response("image"));
			vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
			vi.stubGlobal("fetch", fetch);
			registerLocalBlob("/api/images/photo", `blob:${location.origin}/pasted`);
			const dialog = openLightbox(`![${name}](/api/images/photo)`);
			expect(dialog.querySelector("[data-lightbox-original]")?.getAttribute("href")).toBe("/api/images/photo");
			const event = new MouseEvent("click", { cancelable: true });
			Object.defineProperty(event, "target", { value: dialog.querySelector("[data-lightbox-download] span") });
			await handleDesktopDownload(event);
			expect(event.defaultPrevented).toBe(true);
			expect(fetch).toHaveBeenCalledWith(`${location.origin}/api/images/photo?download=1`,
				expect.objectContaining({ mode: "same-origin" }));
			expect(invoke.mock.calls.map(([, args]) => args.phase)).toEqual(["startBinary", "append", "finish"]);
		});

		it("blocks cross-origin and opaque blob: URLs in lightbox", () => {
			for (const badBlob of ["blob:https://evil.example/uuid-1", "blob:null/uuid-2"]) {
				clearLocalBlobCache();
				registerLocalBlob("/api/images/bad-blob", badBlob);
				const dialog = openLightbox("![evil.png](/api/images/bad-blob)");
				expect(dialog.querySelector("[data-lightbox-error]")?.textContent).toContain("图片加载失败");
				expect(dialog.querySelector("[data-lightbox-img]")).toBeNull();
				expect(dialog.querySelector("[data-lightbox-original]")).toBeNull();
				expect(dialog.querySelector("[data-lightbox-download]")).toBeNull();
				expect(dialog.querySelector<HTMLButtonElement>("[data-lightbox-zoom]")?.disabled).toBe(true);
				act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());
			}
		});

		it("adds ?download=1 and preserves or infers real image extensions for remote Markdown images", () => {
			// 1. Historical /api/images/<sha> with extension in alt
			let dialog = openLightbox("![shot.png](/api/images/hist-1)");
			let dl = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]");
			expect(dl?.getAttribute("href")).toBe("/api/images/hist-1?download=1");
			expect(dl?.getAttribute("download")).toBe("shot.png");
			act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());

			// 2. Historical /api/images/<sha> with extensionless alt -> omit download attr so Gateway Content-Disposition
			// supplies real ext
			dialog = openLightbox("![架构图](/api/images/hist-2)");
			dl = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]");
			expect(dl?.getAttribute("href")).toBe("/api/images/hist-2?download=1");
			expect(dl?.getAttribute("download")).toBeNull();
			act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());

			// 3. Deliverable image with extensionless alt -> infer ext from encoded deliverable path + append ?download=1
			dialog = openLightbox("![架构图](/api/deliverables/deliverables%2FI5078%2Farch.webp/1/raw)");
			dl = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]");
			expect(dl?.getAttribute("href")).toBe("/api/deliverables/deliverables%2FI5078%2Farch.webp/1/raw?download=1");
			expect(dl?.getAttribute("download")).toBe("架构图.webp");
			act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());

			// 4. IM /api/attachments/ image -> infer ext without appending ?download=1 (Gateway rejects ?download=1 on /
			// api/attachments/)
			dialog = openLightbox("![v1.2 截图](/api/attachments/om_shot.JPG)");
			dl = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]");
			expect(dl?.getAttribute("href")).toBe("/api/attachments/om_shot.JPG");
			expect(dl?.getAttribute("download")).toBe("v1.2 截图.jpg");
			act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());

			// 5. External third-party image -> infer ext without mutating query params
			dialog = openLightbox("![小猫](https://cdn.example.com/photos/cat.png?w=800#top)");
			dl = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]");
			expect(dl?.getAttribute("href")).toBe("https://cdn.example.com/photos/cat.png?w=800#top");
			expect(dl?.getAttribute("download")).toBe("小猫.png");
			act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click());

			// 6. Decoupled API base -> append ?download=1 and infer deliverable extension
			setApiBaseMeta("https://gw.example/team");
			dialog = openLightbox("![图表](/api/deliverables/deliverables%2FI5078%2Ffig.jpeg/1/raw)");
			dl = dialog.querySelector<HTMLAnchorElement>("[data-lightbox-download]");
			expect(dl?.getAttribute("href")).toBe(
				"https://gw.example/team/api/deliverables/deliverables%2FI5078%2Ffig.jpeg/1/raw?download=1");
			expect(dl?.getAttribute("download")).toBe("图表.jpeg");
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

describe("Bounded artifact metadata subscriptions in MessageBody", () => {
	const NOW = 1_760_000_000_000;

	function makeWorkspaceStore(issueCount = 200, tabsPerIssue = 3): SyncStore {
		const store = new SyncStore();
		const openIssues: WireIssueSummary[] = [];
		for (let i = 1; i <= issueCount; i++) {
			const tabs: WireArtifactTab[] = [];
			for (let t = 0; t < tabsPerIssue; t++) {
				tabs.push({
					id: `tab-I${i}-${t}`,
					kind: t === 0 ? "md" : "html",
					label: `报告 I${i}-${t}`,
					path: `/workspace/LeafAgent/projects/Master/deliverables/I${i}/tab-${t}.${t === 0 ? "md" : "html"}`,
					updatedAt: NOW - i * 1_000 - t,
				});
			}
			openIssues.push({
				id: `I${i}`,
				title: `工单 ${i}`,
				state: "doing",
				status: "doing",
				priority: 2,
				updatedAt: NOW - i * 1_000,
				hasArtifacts: true,
				artifactCount: tabsPerIssue,
				artifactTabs: tabs,
				sources: [],
			});
		}
		store.hydrate({
			seq: 1,
			minSeq: 1,
			epoch: "e-i5142",
			serverTime: NOW,
			build: "test",
			actors: [],
			openIssues,
			issueDeps: [],
			recentMessages: [],
		});
		return store;
	}

	function seedCatalog(cache: ColdCache, count = 200): void {
		const items = Array.from({ length: count }, (_, idx) => ({
			path: `/workspace/LeafAgent/projects/Master/deliverables/I${900 + idx}/catalog-${idx}.html`,
			label: `目录报告 ${idx}`,
			title: `目录报告 ${idx}`,
			kind: "html",
			updatedAt: NOW - idx * 1_000,
		}));
		cache.set("artifacts:human-embedded", { items });
	}

	describe("MessageBody and useArtifactMetaByTarget bounded subscriptions and metadata parity", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			coldCache.clear();
			clearCachedArtifactTitles(coldCache);
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			coldCache.clear();
			clearCachedArtifactTitles(coldCache);
			vi.restoreAllMocks();
		});

		it("registers zero store/ColdCache/titleStore subscriptions for plain-text messages (fileTargets.length === 0)",
			() => {
			const store = makeWorkspaceStore(200, 3);
			seedCatalog(coldCache, 200);

			const cacheSubSpy = vi.spyOn(coldCache, "subscribe");
			const storeSubSpy = vi.spyOn(store, "subscribe");
			const issuesValuesSpy = vi.spyOn(store.issues, "values");
			const messages = Array.from({ length: 16 }, (_, i) =>
				i === 0 ? "普通纯文本消息，带工单链接 [[I1]] 但无文件引用" : `纯文本消息 #${i + 1}：没有附件或交付物路径`,
			);

			act(() => {
				root.render(
					<>
						{messages.map((text, idx) => (
							<MessageBody key={idx} source={text} store={store} />
						))}
					</>,
				);
			});

			expect(cacheSubSpy).toHaveBeenCalledTimes(0);
			expect(storeSubSpy).toHaveBeenCalledTimes(0);
			expect(issuesValuesSpy).toHaveBeenCalledTimes(0);
			expect(getTitleStore(coldCache).listeners.size).toBe(0);
		});

		it(
			"bounds ColdCache subscriptions to O(fileTargets) for targeted messages instead of " +
				"O(visible_msgs × total_workspace_tabs)",
			() => {
			const store = makeWorkspaceStore(200, 3); // 600 workspace artifact tabs
			seedCatalog(coldCache, 200);

			const cacheSubSpy = vi.spyOn(coldCache, "subscribe");
			const issuesValuesSpy = vi.spyOn(store.issues, "values");
			const messages = Array.from({ length: 16 }, (_, i) => `交付物更新：\n\n![[deliverables/I${i + 1}/tab-0.md]]`);

			act(() => {
				root.render(
					<>
						{messages.map((text, idx) => (
							<MessageBody key={idx} source={text} store={store} />
						))}
					</>,
				);
			});

			// Each message references 1 target (~7 ColdCache subs each); must never fan out across all 600 workspace tabs.
			expect(cacheSubSpy.mock.calls.length).toBeLessThanOrEqual(16 * 10);
			expect(cacheSubSpy.mock.calls.some(([key]) => key.includes("I199"))).toBe(false);
			expect(cacheSubSpy.mock.calls.some(([key]) => key.includes("I50"))).toBe(false);
			// Shared index scans store.issues once across all 16 mounted messages (not 16 times).
			expect(issuesValuesSpy.mock.calls.length).toBeLessThanOrEqual(1);

			// Unrelated issue mutation must not churn ColdCache subscriptions or re-scan store.issues per message.
			const subsBefore = cacheSubSpy.mock.calls.length;
			issuesValuesSpy.mockClear();
			const unrelated = store.issues.get("I199")!;
			act(() => {
				store.applyAction({
					seq: 2,
					entityType: "issue",
					entityId: "I199",
					op: "upsert",
					payload: { ...unrelated, title: "工单 199 更新", updatedAt: NOW + 5_000 },
				});
			});

			expect(cacheSubSpy.mock.calls.length).toBe(subsBefore);
			expect(issuesValuesSpy.mock.calls.length).toBeLessThanOrEqual(
				3); // sortIssues + cachedIssuesVersion + at most 1 shared index rebuild
		});

		it(
			"preserves exact title and metadata parity across store tabs, catalog fallback, cached titles," +
				" live updates, and explicit aliases",
			() => {
			const store = makeWorkspaceStore(50, 2);
			// Add an issue whose tab has updatedAt but no explicit title (so catalog title merges with tab updatedAt)
			store.upsertIssue({
				id: "I901",
				title: "合并测试",
				state: "doing",
				status: "doing",
				priority: 2,
				updatedAt: NOW,
				hasArtifacts: true,
				artifactCount: 1,
				artifactTabs: [
					{
						id: "tab-merge",
						kind: "html",
						label: "catalog-1.html",
						path: "/workspace/LeafAgent/projects/Master/deliverables/I901/catalog-1.html",
						updatedAt: NOW - 120_000,
					},
				],
				sources: [],
			});
			seedCatalog(coldCache, 10);

			const source = [
				"![[deliverables/I1/tab-0.md]]",
				"![[deliverables/I1/tab-0.md|手动覆盖标题]]",
				"![[deliverables/I900/catalog-0.html]]",
				"![[deliverables/I901/catalog-1.html]]",
				"![[deliverables/I888/cached.md]]",
			].join("\n\n");

			act(() => {
				root.render(<MessageBody source={source} store={store} />);
			});

			const storeCards = [...container.querySelectorAll<HTMLElement>('[data-ref-embed-card="deliverables/I1/tab-0.md"]')];
			expect(storeCards).toHaveLength(2);
			expect(storeCards[0]?.textContent).toContain("报告 I1-0");
			expect(storeCards[1]?.textContent).toContain("手动覆盖标题");
			expect(storeCards[1]?.textContent).not.toContain("报告 I1-0");

			const catalogCard = container.querySelector<HTMLElement>('[data-ref-embed-card="deliverables/I900/catalog-0.html"]');
			expect(catalogCard?.textContent).toContain("目录报告 0");

			const mergedCard = container.querySelector<HTMLElement>('[data-ref-embed-card="deliverables/I901/catalog-1.html"]');
			expect(mergedCard?.textContent).toContain("目录报告 1");

			// Live title update via recordCachedArtifactTitle updates card reactively
			const cachedCard = () => container.querySelector<HTMLElement>('[data-ref-embed-card="deliverables/I888/cached.md"]');
			expect(cachedCard()?.textContent).toContain("cached.md");
			act(() => {
				recordCachedArtifactTitle("/workspace/LeafAgent/projects/Master/deliverables/I888/cached.md",
					"# 动态缓存标题", "md", coldCache);
			});
			expect(cachedCard()?.textContent).toContain("动态缓存标题");

			// Live store artifactTab update updates card reactively
			const i1 = store.issues.get("I1")!;
			act(() => {
				store.applyAction({
					seq: 3,
					entityType: "issue",
					entityId: "I1",
					op: "upsert",
					payload: {
						...i1,
						updatedAt: NOW + 10_000,
						artifactTabs: i1.artifactTabs!.map((tab, idx) => (idx === 0 ? { ...tab, label: "报告 I1-0 更新版" } : tab)),
					},
				});
			});
			const updatedStoreCards = [...container.querySelectorAll<HTMLElement>(
				'[data-ref-embed-card="deliverables/I1/tab-0.md"]')];
			expect(updatedStoreCards[0]?.textContent).toContain("报告 I1-0 更新版");
			expect(updatedStoreCards[1]?.textContent).toContain("手动覆盖标题");
		});

		it(
			"short-circuits useArtifactMetaByTarget with zero subscriptions and empty Map when tabs and extraTargets are empty",
			() => {
			const localCache = new ColdCache();
			seedCatalog(localCache, 50);
			const subSpy = vi.spyOn(localCache, "subscribe");
			let observedSize = -1;

			function Probe() {
				const meta = useArtifactMetaByTarget([], [], localCache);
				observedSize = meta.size;
				return null;
			}

			act(() => {
				root.render(<Probe />);
			});

			expect(observedSize).toBe(0);
			expect(subSpy).toHaveBeenCalledTimes(0);
			expect(getTitleStore(localCache).listeners.size).toBe(0);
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
