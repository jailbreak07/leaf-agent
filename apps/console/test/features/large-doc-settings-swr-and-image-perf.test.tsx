// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linkDefinitions, splitMarkdownBlocks } from "@/core/markdown/index.ts";
import { clearLocalBlobCache, registerLocalImageDimensions, resolveLocalImageDimensions } from "@/core/state/local-blob-cache.ts";
import { ColdCache, coldCache } from "@/data/cold-cache.ts";
import { RecordArtifactView } from "@/features/artifacts/ArtifactRenderers.tsx";
import { SettingsPage } from "@/features/settings/SettingsPage.tsx";
import { MarkdownImageLightbox } from "@/ui/markdown/AttachmentPreview.tsx";
import { CodeDiffView } from "@/ui/markdown/CodeDiffView.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { flushUntil } from "../helpers/dom.ts";
import { jsonRes } from "../helpers/fixtures.ts";

describe("Large document instant mount, SettingsPage SWR + IntersectionObserver, and image aspect reservation", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		localStorage.clear();
		clearLocalBlobCache();
		coldCache.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		clearLocalBlobCache();
		coldCache.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("scans 2MB Markdown linkDefinitions + splitMarkdownBlocks in < 100ms of CPU time and respects fenced code blocks", () => {
		const chunk = "## Report Section\n\nParagraph with `code`, arr[0]: item, [INFO]: ok.\n\n```md\n[fenced-def]: https://ignored.example/path\n```\n\n";
		const twoMbNoDefs = chunk.repeat(Math.ceil((2 * 1024 * 1024) / chunk.length));
		expect(twoMbNoDefs.length).toBeGreaterThanOrEqual(2 * 1024 * 1024);

		// This scan is synchronous. Exclude time descheduled by other Vitest workers.
		const start = process.threadCpuUsage();
		const split = splitMarkdownBlocks(twoMbNoDefs, false);
		const defs = linkDefinitions(twoMbNoDefs, split.frozen, "");
		const { user, system } = process.threadCpuUsage(start);
		const elapsedMs = (user + system) / 1000;

		expect(split.frozen.length).toBeGreaterThan(1000);
		expect(defs).toEqual([]);
		expect(elapsedMs).toBeLessThan(100);

		const withRealDef = `${twoMbNoDefs}\n[real-link]: https://example.com/guide\n\nSee [real-link] now.\n`;
		const splitWithDef = splitMarkdownBlocks(withRealDef, false);
		const resolvedDefs = linkDefinitions(withRealDef, splitWithDef.frozen, "");
		const nonEmpty = resolvedDefs.filter(Boolean);
		expect(nonEmpty).toHaveLength(1);
		expect(nonEmpty[0]).toContain("[real-link]: https://example.com/guide");
		expect(nonEmpty[0]).not.toContain("fenced-def");
	});

	it("applies content-visibility: auto to offscreen FrozenBlockView wrappers on large Markdown documents", () => {
		const para = `${"Long report body paragraph content for virtualized layout checks. ".repeat(14)}\n\n`;
		const largeMarkdown = Array.from({ length: 24 }, (_, idx) => `Paragraph ${idx + 1}: ${para}`).join("");
		expect(largeMarkdown.length).toBeGreaterThan(16 * 1024);

		act(() => root.render(<MarkdownView source={largeMarkdown} />));
		const wrappers = [...container.querySelectorAll<HTMLDivElement>(".prose > div")];
		expect(wrappers.length).toBeGreaterThanOrEqual(16);
		expect(wrappers[0]!.style.contentVisibility).toBe("");
		expect(wrappers[7]!.style.contentVisibility).toBe("");
		expect(wrappers[8]!.style.contentVisibility).toBe("auto");
		expect(wrappers[8]!.style.containIntrinsicSize).toBe("auto 120px");
	});

	it("windows multi-MB CodeDiffView and RecordArtifactView without full string.split('\\n')", () => {
		const diffLine = "+const value = computeMetric(item, 42); // sample diff line payload\n";
		const multiMbDiff = `diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1,3 +1,32000 @@\n${diffLine.repeat(32_000)}`;
		expect(multiMbDiff.length).toBeGreaterThan(2 * 1024 * 1024);

		const splitSpy = vi.spyOn(String.prototype, "split");
		act(() => root.render(<CodeDiffView text={multiMbDiff} isDiff />));
		expect(splitSpy).not.toHaveBeenCalledWith("\n");
		const diffRows = container.querySelectorAll("[data-diff-line]");
		expect(diffRows.length).toBeLessThan(100);
		expect(container.querySelector("[data-code-lines]")?.getAttribute("data-code-lines")).toBe("32004");

		splitSpy.mockClear();
		const jsonLine = '  {"id": 1, "status": "ok", "message": "log record entry line payload"},\n';
		const multiMbJson = `[\n${jsonLine.repeat(32_000)}  {"id": 99999}\n]`;
		expect(multiMbJson.length).toBeGreaterThan(2 * 1024 * 1024);

		act(() => root.render(<RecordArtifactView data={{ kind: "record", name: "trace.json", text: multiMbJson, total: multiMbJson.length }} />));
		expect(splitSpy).not.toHaveBeenCalledWith("\n");
		const pre = container.querySelector<HTMLPreElement>("[data-artifact-record] pre")!;
		expect(pre.textContent!.length).toBeLessThan(multiMbJson.length);
		expect(container.querySelector("[data-record-truncated]")).not.toBeNull();

		const beforeLen = pre.textContent!.length;
		const loadMore = container.querySelector<HTMLButtonElement>("[data-record-load-more]")!;
		act(() => loadMore.click());
		expect(pre.textContent!.length).toBeGreaterThan(beforeLen);
	});

	it("hydrates SettingsPage in 0ms from SWR coldCache on re-entry, revalidates in parallel, and preserves guardLeave", async () => {
		let settingsCalls = 0;
		let modelCalls = 0;
		let releaseRevalidateSettings: (() => void) | null = null;
		let releaseRevalidateModels: (() => void) | null = null;
		let holdSecondWave = false;

		const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.endsWith("/api/settings") && method === "GET") {
				settingsCalls += 1;
				const payload = settingsCalls === 1
					? {
						ok: true,
						settings: { rootRuntime: "api", projectRuntime: "api", "model.root": "gpt-4.1", reasoningEffort: "medium" },
						models: ["gpt-4.1", "gpt-5"],
						credentials: [{ provider: "openai", configured: true, source: "provider-keys.json" }],
					}
					: {
						ok: true,
						settings: { rootRuntime: "api", projectRuntime: "api", "model.root": "gpt-5", reasoningEffort: "high" },
						models: ["gpt-4.1", "gpt-5"],
						credentials: [{ provider: "openai", configured: true, source: "provider-keys.json" }],
					};
				if (holdSecondWave && settingsCalls >= 2) {
					return new Promise<Response>((resolve) => {
						releaseRevalidateSettings = () => resolve(jsonRes(payload));
					});
				}
				return Promise.resolve(jsonRes(payload));
			}
			if (url.endsWith("/api/settings/provider-models") && method === "POST") {
				modelCalls += 1;
				const payload = { models: modelCalls === 1 ? ["gpt-4.1", "gpt-5"] : ["gpt-4.1", "gpt-5", "o3"] };
				if (holdSecondWave && modelCalls >= 2) {
					return new Promise<Response>((resolve) => {
						releaseRevalidateModels = () => resolve(jsonRes(payload));
					});
				}
				return Promise.resolve(jsonRes(payload));
			}
			if (url.endsWith("/api/settings/provider-keys")) return Promise.resolve(jsonRes({ ok: true, providers: [{ provider: "openai", configured: true }] }));
			if (url.endsWith("/api/onboarding/status")) return Promise.resolve(jsonRes({ ok: true }));
			if (url.includes("/api/monitor/spend")) return Promise.resolve(jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] }));
			if (url.includes("/api/nodes")) return Promise.resolve(jsonRes({ ok: true, nodes: [] }));
			return Promise.resolve(jsonRes({ ok: true }));
		}) as unknown as typeof fetch;

		const spendCache = new ColdCache();
		// First visit populates coldCache.
		act(() => root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={spendCache} />));
		await flushUntil(() => container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value === "gpt-4.1");
		await flushUntil(() => modelCalls >= 1);

		// Unmount and re-enter while background revalidation is still pending.
		act(() => root.unmount());
		holdSecondWave = true;
		root = createRoot(container);
		const onBack = vi.fn();
		act(() => root.render(<SettingsPage showDesktopCapabilities={false} onBack={onBack} fetchImpl={fetchImpl} spendCache={spendCache} />));

		// 0ms SWR hydration: zero "正在读取配置…" flash and form is immediately interactive.
		expect(container.textContent).not.toContain("正在读取配置…");
		const rootSelect = container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')!;
		expect(rootSelect.disabled).toBe(false);
		expect(rootSelect.value).toBe("gpt-4.1");

		// Both /api/settings and /api/settings/provider-models launched in parallel before either resolved.
		await flushUntil(() => settingsCalls >= 2 && modelCalls >= 2);
		expect(releaseRevalidateSettings).not.toBeNull();
		expect(releaseRevalidateModels).not.toBeNull();

		// Background revalidation silently updates the clean form state.
		await act(async () => {
			releaseRevalidateSettings!();
			releaseRevalidateModels!();
			await Promise.resolve();
		});
		await flushUntil(() => container.querySelector<HTMLSelectElement>('[data-setting-select="model.root"]')?.value === "gpt-5");

		expect(modelCalls).toBe(2);
		expect(vi.mocked(fetchImpl).mock.calls.map(([url]) => String(url)).filter(url => url.endsWith("/api/onboarding/status") || url.endsWith("/api/settings/provider-keys"))).toEqual([]);

		// Unsaved-changes guardLeave remains intact after SWR hydration.
		act(() => {
			const highBtn = container.querySelector<HTMLButtonElement>('[data-thinking-option="low"]')!;
			highBtn.click();
		});
		act(() => {
			container.querySelector<HTMLButtonElement>("[data-settings-back]")!.click();
		});
		expect(onBack).not.toHaveBeenCalled();
		expect(container.querySelector("[data-settings-leave-dialog]")).not.toBeNull();
	});

	it("uses zero-reflow IntersectionObserver for SettingsPage section navigation without scroll-time getBoundingClientRect", async () => {
		const observed: Element[] = [];
		let observerCb: IntersectionObserverCallback | null = null;
		class MockIntersectionObserver implements IntersectionObserver {
			readonly root = null;
			readonly rootMargin = "";
			readonly thresholds = [0];
			constructor(cb: IntersectionObserverCallback) { observerCb = cb; }
			observe(el: Element) { observed.push(el); }
			unobserve() {}
			disconnect() {}
			takeRecords() { return []; }
		}
		vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.endsWith("/api/settings")) return jsonRes({ ok: true, settings: { rootRuntime: "api" }, models: [] });
			if (url.endsWith("/api/settings/provider-keys")) return jsonRes({ ok: true, providers: [] });
			if (url.includes("/api/monitor/spend")) return jsonRes({ window: "24h", totalUsd: 0, pools: [], breakdown: [], destinations: [] });
			if (url.includes("/api/nodes")) return jsonRes({ ok: true, nodes: [] });
			return jsonRes({ ok: true });
		}) as unknown as typeof fetch;

		act(() => root.render(<SettingsPage showDesktopCapabilities={false} fetchImpl={fetchImpl} spendCache={new ColdCache()} />));
		await flushUntil(() => observed.length > 0);
		expect(observed.some((el) => el.id === "settings-sec-appearance")).toBe(true);

		const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect");
		const scroller = container.querySelector<HTMLElement>("[data-settings-page]")!;
		act(() => {
			scroller.dispatchEvent(new Event("scroll"));
		});
		expect(rectSpy).not.toHaveBeenCalled();

		const appearanceEl = document.getElementById("settings-sec-appearance")!;
		act(() => {
			observerCb!(
				[{
					target: appearanceEl,
					isIntersecting: true,
					intersectionRatio: 0.5,
					boundingClientRect: { top: 40 } as DOMRectReadOnly,
					intersectionRect: { top: 40 } as DOMRectReadOnly,
					rootBounds: { top: 0 } as DOMRectReadOnly,
					time: 0,
				}],
				{} as IntersectionObserver,
			);
		});
		expect(container.querySelector('[data-settings-toc-item="settings-sec-appearance"]')?.getAttribute("aria-current")).toBe("location");
	});

	it("reserves natural aspect ratio on MarkdownImageLightbox and caches natural dimensions on load", () => {
		registerLocalImageDimensions("/api/images/cached-shot", { width: 1600, height: 900 });
		act(() => root.render(<MarkdownImageLightbox src="/api/images/cached-shot" alt="Cached shot" inAnchor={false} />));
		const cachedImg = container.querySelector<HTMLImageElement>("img")!;
		expect(cachedImg.getAttribute("width")).toBe("1600");
		expect(cachedImg.getAttribute("height")).toBe("900");
		expect(cachedImg.style.aspectRatio).toBe("1600 / 900");
		expect(cachedImg.style.height).toBe("auto");

		act(() => root.render(<MarkdownImageLightbox src="/api/images/fresh-shot" alt="Fresh shot" inAnchor={false} />));
		const freshImg = container.querySelector<HTMLImageElement>("img")!;
		Object.defineProperties(freshImg, { naturalWidth: { value: 1280, configurable: true }, naturalHeight: { value: 720, configurable: true } });
		act(() => {
			freshImg.dispatchEvent(new Event("load"));
		});
		expect(resolveLocalImageDimensions("/api/images/fresh-shot")).toEqual({ width: 1280, height: 720 });
	});
});
