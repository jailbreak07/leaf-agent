// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSafeMarkdownHref, slugifyMarkdownHeading } from "@/core/markdown/render.ts";
import { normalizeArtifactSourceId, trackFrameGestures, verifyFrameMessage, createFrameEntry } from "@/core/security/frame-bridge.ts";
import { writeUi } from "@/core/state/ui-prefs.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { parseCsv } from "@/features/artifacts/artifact-loader.ts";
import { CsvTableView, ImageArtifactView } from "@/features/artifacts/ArtifactRenderers.tsx";
import { VideoArtifactView } from "@/features/artifacts/VideoArtifactView.tsx";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";
import { CodeDiffView } from "@/ui/markdown/CodeDiffView.tsx";
import { MarkdownView } from "@/ui/markdown/MarkdownView.tsx";
import { flushLazy, flushUntil } from "../helpers/dom.ts";

const flush = async (ticks = 6) => {
	for (let i = 0; i < ticks; i++) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
};

describe("Artifact bridge, Markdown, media, and Mermaid regression suite", () => {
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
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("accepts valid in-frame WebKit gesture proof within 5.5s while rejecting raw spoofed messages", () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
		const frame = document.createElement("iframe");
		document.body.appendChild(frame);
		const gestures = trackFrameGestures();
		try {
			// Outer host click at t=10_000
			window.dispatchEvent(new Event("pointerdown", { bubbles: true }));
			clock.mockReturnValue(10_200);

			// Raw spoofed message without iframe gesture proof is still blocked during 5.5s window
			expect(gestures.accept(frame)).toBe(false);
			// Stale iframe gesture before or equal to outer interaction is blocked
			expect(gestures.accept(frame, 9_999)).toBe(false);
			expect(gestures.accept(frame, 10_000)).toBe(false);
			// Valid recent in-frame gesture after outer interaction is accepted immediately (0ms blackhole!)
			expect(gestures.accept(frame, 10_150)).toBe(true);
			// Expired (>1500ms) or far-future iframe gesture is rejected
			clock.mockReturnValue(12_000);
			expect(gestures.accept(frame, 10_150)).toBe(false);
			expect(gestures.accept(frame, 13_000)).toBe(false);

			// Explicit inactive userActivation always blocks even with gestureAt
			vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: false } });
			expect(gestures.accept(frame, 11_990)).toBe(false);

			// verifyFrameMessage forwards gestureAt only when present
			const win = {};
			const entry = createFrameEntry({ id: "f-g", contentWindow: win, cap: "cap-g", keyGenerator: () => "key-g" });
			expect(verifyFrameMessage(entry, win, { leaf: "openRef", key: "key-g", cap: "cap-g", target: "I42", gestureAt: 10_150 }, "null")).toEqual({
				ok: true,
				action: { kind: "openRef", target: "I42", gestureAt: 10_150 },
			});
			expect(verifyFrameMessage(entry, win, { leaf: "openRef", key: "key-g", cap: "cap-g", target: "I42" }, "null")).toEqual({
				ok: true,
				action: { kind: "openRef", target: "I42" },
			});
		} finally {
			gestures.dispose();
			frame.remove();
			clock.mockRestore();
		}
	});

	it("rejects gesture-backed actions from retained frames after they become hidden or inert", () => {
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
		const frame = document.createElement("iframe"), holder = document.createElement("div");
		holder.append(frame); document.body.append(holder);
		const gestures = trackFrameGestures();
		try {
			window.dispatchEvent(new Event("pointerdown"));
			expect(gestures.accept(frame, Date.now() + 1)).toBe(true);
			holder.hidden = true;
			expect(gestures.accept(frame, Date.now() + 1)).toBe(false);
			holder.hidden = false;
			holder.setAttribute("inert", "");
			expect(gestures.accept(frame, Date.now() + 1)).toBe(false);
		} finally {
			gestures.dispose(); holder.remove();
		}
	});

	it("avoids duplicate block IDs and preserves link definitions in >16KiB Markdown with footnotes or regex [^", async () => {
		// Case A: >16 KiB with real GFM footnotes + reference link definition in later block
		const fillerA = Array.from({ length: 30 }, (_, i) => `Paragraph ${i}: ${"x".repeat(650)}`).join("\n\n");
		const docWithFootnotes = [
			"Intro[^1].",
			fillerA,
			"Later reference [Design Spec][spec-link] and footnote[^2].",
			"[^1]: First note",
			"[^2]: Second note",
			"[spec-link]: https://example.com/spec",
		].join("\n\n");

		act(() => root.render(<MarkdownView source={docWithFootnotes} />));
		await flushUntil(() => container.querySelector("[data-markdown-progressive]") === null);

		expect(container.querySelectorAll("section[data-footnotes]")).toHaveLength(1);
		const specLink = container.querySelector<HTMLAnchorElement>('a[href="https://example.com/spec"]');
		expect(specLink).not.toBeNull();
		expect(specLink?.textContent).toBe("Design Spec");
		const ids = [...container.querySelectorAll("[id]")].map((el) => el.id);
		expect(new Set(ids).size).toBe(ids.length);
		// Ensure the paragraph containing "Later reference" is rendered exactly once
		const matches = (container.textContent ?? "").match(/Later reference/g) ?? [];
		expect(matches).toHaveLength(1);

		// Case B: >16 KiB with zero footnote definitions, only a regex /[^/]+/ inside a fenced code block
		const fillerB = Array.from({ length: 28 }, (_, i) => `Block ${i}: ${"y".repeat(650)}`).join("\n\n");
		const docWithRegex = [
			fillerB,
			"```js\nconst re = /[^/]+/;\n```",
			"Trailing [Guide][g].",
			"[g]: https://example.com/guide",
		].join("\n\n");

		act(() => root.render(<MarkdownView source={docWithRegex} />));
		await flushUntil(() => container.querySelector("[data-markdown-progressive]") === null);

		expect((container.textContent ?? "").match(/const re = \/\[\^\/\]\+\//g)).toHaveLength(1);
		expect(container.querySelector('a[href="https://example.com/guide"]')).not.toBeNull();
	});

	it("validates safe relative Markdown hrefs and generates deterministic heading slug IDs with smooth TOC scroll", () => {
		expect(isSafeMarkdownHref("./foo.png")).toBe(true);
		expect(isSafeMarkdownHref("images/bar.svg")).toBe(true);
		expect(isSafeMarkdownHref("sibling.md")).toBe(true);
		expect(isSafeMarkdownHref("dir/sub.html#sec")).toBe(true);
		expect(isSafeMarkdownHref("sub/a/../b.png")).toBe(true);

		expect(isSafeMarkdownHref("../secret.md")).toBe(false);
		expect(isSafeMarkdownHref("a/../../secret.md")).toBe(false);
		expect(isSafeMarkdownHref("%2e%2e/secret.md")).toBe(false);
		expect(isSafeMarkdownHref("//evil.com/x")).toBe(false);
		expect(isSafeMarkdownHref("/\\evil.com/x")).toBe(false);
		expect(isSafeMarkdownHref("javascript:alert(1)")).toBe(false);
		expect(isSafeMarkdownHref("data:text/html,<script>alert(1)</script>")).toBe(false);
		expect(isSafeMarkdownHref("vbscript:msgbox(1)")).toBe(false);
		expect(isSafeMarkdownHref("images\\bar.png")).toBe(false);

		expect(slugifyMarkdownHeading("Overview")).toBe("overview");
		expect(slugifyMarkdownHeading("架构设计")).toBe("架构设计");
		expect(slugifyMarkdownHeading("Section 1: API & UX")).toBe("section-1-api-ux");

		const md = [
			"- [Overview](#overview)",
			"- [架构设计](#架构设计)",
			"- [Appendix](./appendix.md)",
			"",
			"## Overview",
			"",
			"![Diagram](./arch.png)",
			"",
			"## 架构设计",
			"",
			"## Overview",
		].join("\n");

		act(() => root.render(<MarkdownView source={md} />));

		const headings = [...container.querySelectorAll("h2")];
		expect(headings.map((h) => h.id)).toEqual(["overview", "架构设计", "overview-1"]);
		expect(container.querySelector('img[src="./arch.png"]')).not.toBeNull();
		expect(container.querySelector('a[href="./appendix.md"]')).not.toBeNull();

		const scrollSpy = vi.fn();
		headings[0]!.scrollIntoView = scrollSpy;
		const tocLink = container.querySelector<HTMLAnchorElement>('a[href="#overview"]')!;
		act(() => {
			tocLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		});
		expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
	});

	it("uses native dimensions from the top left after a complete double click sequence", () => {
		act(() => root.render(<ImageArtifactView url="/api/images/demo.png" title="demo.png" />));
		const img = container.querySelector("img")!;
		for (const [type, detail] of [["click", 1], ["click", 2], ["dblclick", 2]] as const) {
			act(() => { img.dispatchEvent(new MouseEvent(type, { detail, bubbles: true })); });
			expect(img.closest("button")?.getAttribute("aria-label")).toBe("适应窗口");
		}
		expect(img.style.transform).toBe("scale(1)");
		expect(img.style.transformOrigin).toBe("left top");
		expect(img.classList.contains("max-w-none")).toBe(true);
		expect(img.closest(".overflow-auto")).toBeTruthy();
	});

	it("preserves zoomed pan drag on ImageArtifactView, ignores plain wheel zoom, and only disables touchAction when zoomed", () => {
		act(() => root.render(<ImageArtifactView url="/api/images/demo.png" title="demo.png" />));
		const btn = container.querySelector<HTMLButtonElement>('button[aria-label="原图比例"]')!;
		const img = container.querySelector<HTMLImageElement>("img")!;

		// At 1x scale, touchAction allows natural panning
		expect(btn.style.touchAction).toBe("pan-x pan-y");

		// Plain wheel without Ctrl/Meta must NOT zoom
		const plainWheel = new WheelEvent("wheel", { deltaY: -100, ctrlKey: false, metaKey: false, bubbles: true, cancelable: true });
		act(() => { btn.dispatchEvent(plainWheel); });
		expect(plainWheel.defaultPrevented).toBe(false);
		expect(img.style.transform).toContain("scale(1)");

		// Ctrl+wheel zooms in and switches touchAction to none
		const ctrlWheel = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
		act(() => { btn.dispatchEvent(ctrlWheel); });
		expect(ctrlWheel.defaultPrevented).toBe(true);
		expect(btn.style.touchAction).toBe("none");

		// Pan the scrollport itself so dragging can never leave a negative image origin.
		const viewport = btn.closest<HTMLElement>(".overflow-auto")!;
		viewport.scrollLeft = 100;
		viewport.scrollTop = 60;
		act(() => {
			btn.dispatchEvent(new MouseEvent("pointerdown", { clientX: 100, clientY: 100, button: 0, bubbles: true }));
		});
		act(() => {
			btn.dispatchEvent(new MouseEvent("pointermove", { clientX: 180, clientY: 60, button: 0, bubbles: true }));
		});
		act(() => {
			btn.dispatchEvent(new MouseEvent("pointerup", { clientX: 180, clientY: 60, button: 0, bubbles: true }));
			btn.click();
		});
		expect(viewport.scrollLeft).toBe(20);
		expect(viewport.scrollTop).toBe(100);
		expect(img.style.transformOrigin).toBe("left top");
		expect(img.style.transform).toBe("scale(1.12)");
		expect(btn.getAttribute("aria-label")).toBe("适应窗口");

		// A plain click without dragging still resets zoom back to 1x
		act(() => {
			btn.dispatchEvent(new MouseEvent("pointerdown", { clientX: 100, clientY: 100, button: 0, bubbles: true }));
			btn.dispatchEvent(new MouseEvent("pointerup", { clientX: 101, clientY: 100, button: 0, bubbles: true }));
			btn.click();
		});
		expect(btn.getAttribute("aria-label")).toBe("原图比例");
		expect(btn.style.touchAction).toBe("pan-x pan-y");
	});

	it("normalizes host:~/ and Windows drive paths distinctly without null-origin collisions", () => {
		expect(normalizeArtifactSourceId("Master:~/deliverables/report.html?t=1#sec")).toBe("Master:~/deliverables/report.html");
		expect(normalizeArtifactSourceId("local:~/deliverables/report.html")).toBe("local:~/deliverables/report.html");
		expect(normalizeArtifactSourceId("Master:~/deliverables/report.html")).not.toBe(
			normalizeArtifactSourceId("local:~/deliverables/report.html"),
		);
		expect(normalizeArtifactSourceId("C:\\work\\deliverables\\report.html?v=2#top")).toBe("C:/work/deliverables/report.html");
		expect(normalizeArtifactSourceId("c:/work/deliverables/report.html")).toBe("C:/work/deliverables/report.html");
		expect(normalizeArtifactSourceId("D:/work/deliverables/report.html")).toBe("D:/work/deliverables/report.html");
	});

	it("scrolls VideoArtifactView chapters only on chapter change, strips CRLF in CodeDiffView, and fixes CSV parsing & load-more", async () => {
		// 1. VideoArtifactView: scrollIntoView runs only when activeCueIdx changes
		const vttText = "WEBVTT\n\n00:00.000 --> 00:10.000\nChapter 1\n\n00:10.000 --> 00:20.000\nChapter 2\n";
		const fetchImpl = vi.fn(async () => new Response(vttText, { status: 200, headers: { "content-type": "text/vtt" } })) as unknown as typeof fetch;
		const scrollCalls: number[] = [];
		const origScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = function () {
			scrollCalls.push(Number((this as HTMLElement).getAttribute("data-video-chapter")));
		};
		try {
			act(() => root.render(<VideoArtifactView url="/api/deliverables/demo.mp4/1/raw" title="demo.mp4" sidecars={["vtt"]} cache={new ColdCache()} fetchImpl={fetchImpl} />));
			await flush(6);
			const video = container.querySelector<HTMLVideoElement>("video")!;
			expect(scrollCalls).toEqual([0]);

			// Multiple timeupdate ticks within chapter 0 must NOT re-trigger scrollIntoView
			for (const sec of [1.2, 2.5, 4.0, 7.8]) {
				Object.defineProperty(video, "currentTime", { value: sec, configurable: true });
				act(() => { video.dispatchEvent(new Event("timeupdate")); });
			}
			expect(scrollCalls).toEqual([0]);

			// Moving into chapter 1 triggers scrollIntoView once
			Object.defineProperty(video, "currentTime", { value: 12.0, configurable: true });
			act(() => { video.dispatchEvent(new Event("timeupdate")); });
			expect(scrollCalls).toEqual([0, 1]);
		} finally {
			Element.prototype.scrollIntoView = origScroll;
		}

		// 2. CodeDiffView: CRLF stripped + chunk-boundary classification stays accurate
		const crlfDiff = [
			"diff --git a/a.ts b/a.ts",
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1,2 +1,2 @@",
			"-old line",
			"+new line",
			" ctx",
		].join("\r\n") + "\r\n";
		act(() => root.render(<CodeDiffView text={crlfDiff} isDiff />));
		const rows = [...container.querySelectorAll<HTMLElement>("[data-diff-line]")];
		expect(rows).toHaveLength(7);
		for (const row of rows) expect(row.textContent).not.toContain("\r");
		expect(rows.map((r) => r.getAttribute("data-diff-line"))).toEqual(["meta", "meta", "meta", "hunk", "del", "add", "context"]);

		// 3. parseCsv & CsvTableView: space before quote, semicolon delimiter, ragged padding, fixed summary, load-more
		expect(parseCsv('name,note\nAlice, "hello, world"\nBob, "ok, fine"')).toEqual([
			["name", "note"],
			["Alice", "hello, world"],
			["Bob", "ok, fine"],
		]);
		expect(parseCsv("a;b;c\n1;2;3")).toEqual([
			["a", "b", "c"],
			["1", "2", "3"],
		]);

		const raggedAndLong = [
			"col1,col2",
			"1,2,3,4",
			...Array.from({ length: 550 }, (_, i) => `r-${i}`),
		].join("\n");
		act(() => root.render(<CsvTableView text={raggedAndLong} />));
		// Summary bar sits outside the overflow-auto table wrapper
		const summary = container.querySelector("[data-csv-summary]")!;
		expect(summary.nextElementSibling?.querySelector("table")).not.toBeNull();
		// Header and ragged rows are padded to 4 columns (+1 for # column = 5)
		expect(container.querySelectorAll("thead th")).toHaveLength(5);
		expect(container.querySelectorAll("tbody tr")[1]!.querySelectorAll("td")).toHaveLength(5);
		expect(container.querySelectorAll("tbody tr")).toHaveLength(500);
		const loadMore = container.querySelector<HTMLButtonElement>("[data-csv-load-more]")!;
		expect(loadMore.textContent).toBe("加载更多");
		act(() => loadMore.click());
		expect(container.querySelectorAll("tbody tr")).toHaveLength(551);
		expect(container.querySelector("[data-csv-truncated]")).toBeNull();
	});

	it("keeps Mermaid SVG visible across theme switches without flashing source and clears FrameHost double-buffer inert after timeout", async () => {
		// 1. MermaidDiagram theme switch retains previous SVG while re-rendering
		writeUi("theme", "light");
		writeUi("skin", "estuary");
		document.documentElement.dataset.theme = "light";
		document.documentElement.dataset.skin = "estuary";
		const md = "```mermaid\ngraph LR\n  A[Start] --> B[End]\n```";
		act(() => root.render(<MarkdownView source={md} />));
		await flushLazy(() => container.querySelector('img[alt="Mermaid 图表"]') !== null, 3000);
		const firstImg = container.querySelector<HTMLImageElement>('img[alt="Mermaid 图表"]');
		expect(firstImg).not.toBeNull();
		const firstSrc = firstImg!.src;

		// Switch theme to dark: img must stay mounted immediately (no flash back to <pre>)
		act(() => {
			document.documentElement.dataset.theme = "dark";
			writeUi("theme", "dark");
		});
		expect(container.querySelector('img[alt="Mermaid 图表"]')).not.toBeNull();
		await flushLazy(() => container.querySelector<HTMLImageElement>('img[alt="Mermaid 图表"]')?.src !== firstSrc, 3000);
		expect(container.querySelector<HTMLImageElement>('img[alt="Mermaid 图表"]')?.src).not.toBe(firstSrc);

		// 2. FrameHost double-buffer timeout safety net clears stuck inert if new iframe never fires load
		vi.useFakeTimers();
		act(() => root.render(<FrameHost title="first" srcDoc="<p>first</p>" capability="cap-1" />));
		const firstFrame = container.querySelector<HTMLIFrameElement>('iframe[title="first"]')!;
		act(() => { firstFrame.dispatchEvent(new Event("load")); });
		expect(firstFrame.hasAttribute("inert")).toBe(false);

		act(() => root.render(<FrameHost title="stalled" src="/api/deliverables/stalled.html/1/page" capability="cap-2" />));
		const stalledFrame = container.querySelector<HTMLIFrameElement>('iframe[title="stalled"]')!;
		expect(stalledFrame.hasAttribute("inert")).toBe(true);
		expect(container.querySelectorAll("iframe")).toHaveLength(2);

		act(() => { vi.advanceTimersByTime(600); });
		expect(container.querySelectorAll("iframe")).toHaveLength(1);
		expect(stalledFrame.hasAttribute("inert")).toBe(false);
	});
});
