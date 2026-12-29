// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { DELIVERABLE_ARTIFACT_BASE_CSS } from "@leaf/platform/artifact-base-css";
import { extractHtmlPlainText, injectArtifactHostRuntime } from "@/core/security/artifact-host-inject.ts";
import { createFrameEntry, verifyFrameMessage } from "@/core/security/frame-bridge.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import * as toast from "@/ui/feedback/Toast.tsx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

describe("HTML deliverable plain-text copy and issue wiki-links", () => {
	async function flush(times = 5): Promise<void> {
		for (let i = 0; i < times; i++) {
			await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
		}
	}

	describe("HTML deliverable plain-text copy & clickable [[I42]] issue links", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			const w = window as unknown as Record<string, unknown>;
			delete w.__leafArtifactBridge;
			delete w.leafBridge;
			for (const attr of ["data-leaf-embedded", "data-theme", "data-skin", "style"]) {
				document.documentElement.removeAttribute(attr);
			}
			act(() => root.unmount());
			container.remove();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		it(
			"copies clean readable plain text for HTML deliverables (stripping style/script/HTML source) " +
				"while preserving Markdown and plain text verbatim",
			async () => {
			const cache = new ColdCache();
			const writeText = vi.fn(async (_text: string) => undefined);
			Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

			const rawHtml = [
				"<!doctype html>",
				'<html lang="zh-CN">',
				"<head>",
				'  <meta charset="utf-8">',
				"  <title>延迟排查报告</title>",
				"  <style>body{font-family:sans-serif;color:#333}.hidden{display:none}</style>",
				"  <script>console.log('head-script-noise');</script>",
				"</head>",
				"<body>",
				"  <h1>延迟排查报告</h1>",
				"  <p>第一段：P99 延迟升至 <strong>480ms</strong>，<br>详见关联工单 [[I1]] 与 [[I4850]]。</p>",
				"  <ul><li>根因一：连接池耗尽</li><li>根因二：慢查询未走索引</li></ul>",
				"  <table><thead><tr><th>指标</th><th>修复前</th><th>修复后</th></tr></thead>",
				"  <tbody><tr><td>P99</td><td>480ms</td><td>95ms</td></tr></tbody></table>",
				"  <pre><code>SELECT *\n  FROM events\n  WHERE latency &gt; 100;</code></pre>",
				'  <div hidden>隐藏块不应被复制</div>',
				'  <div style="display: none">隐藏样式不应被复制</div>',
				"  <svg><style>.s{fill:red}</style><text>Chart label</text><foreignObject><div>Chart value</div></foreignObject></svg>",
				"  <style>.inline-style{margin:0}</style>",
				"  <script>window.__noise = 'body-script-noise';</script>",
				"</body>",
				"</html>",
			].join("\n");

			const rawMd = "# 原始 Markdown\n\n- 保留 **语法** 与 [[I4850]]";
			const rawTxt = "第一行纯文本\n  第二行保留缩进 [[I1]]";

			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("latency.html") && url.includes("/raw")) {
					return new Response(rawHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
				}
				if (url.includes("latency.html") && url.includes("/page")) {
					return new Response("<!doctype html><html><body><p>page</p></body></html>", { status: 200,
						headers: { "content-type": "text/html" } });
				}
				if (url.includes("notes.md")) return new Response(rawMd, { status: 200, headers: {
					"content-type": "text/markdown" } });
				if (url.includes("plain.txt")) return new Response(rawTxt, { status: 200, headers: {
					"content-type": "text/plain" } });
				return new Response("not found", { status: 404 });
			}) as unknown as typeof fetch;

			const htmlTab: WireArtifactTab = {
				id: "html-1", kind: "html", label: "latency.html",
				path: "deliverables/I1/latency.html",
				url: "/api/deliverables/deliverables%2FI1%2Flatency.html/1/page",
			};
			act(() => root.render(<ArtifactViewer tab={htmlTab} cache={cache} fetchImpl={fetchImpl} />));
			await flush();

			act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
			await flush();

			expect(writeText).toHaveBeenCalledTimes(1);
			const copiedHtmlText = writeText.mock.calls[0]?.[0] ?? "";
			expect(copiedHtmlText).not.toContain("<!doctype");
			expect(copiedHtmlText).not.toContain("<style");
			expect(copiedHtmlText).not.toContain("font-family:sans-serif");
			expect(copiedHtmlText).not.toContain("head-script-noise");
			expect(copiedHtmlText).not.toContain("body-script-noise");
			expect(copiedHtmlText).not.toContain("隐藏块不应被复制");
			expect(copiedHtmlText).not.toContain("隐藏样式不应被复制");
			expect(copiedHtmlText).toContain("Chart label");
			expect(copiedHtmlText).toContain("Chart value");
			expect(copiedHtmlText).toContain("延迟排查报告");
			expect(copiedHtmlText).toContain("第一段：P99 延迟升至 480ms，\n详见关联工单 [[I1]] 与 [[I4850]]。");
			expect(copiedHtmlText).toContain("根因一：连接池耗尽\n根因二：慢查询未走索引");
			expect(copiedHtmlText).toContain("| 指标 | 修复前 | 修复后 |\n| --- | --- | --- |\n| P99 | 480ms | 95ms |");
			expect(copiedHtmlText).toContain("SELECT *\n  FROM events\n  WHERE latency > 100;");

			// Markdown stays verbatim
			const mdTab: WireArtifactTab = { id: "md-1", kind: "md", label: "notes.md", path: "deliverables/I1/notes.md" };
			act(() => root.render(<ArtifactViewer tab={mdTab} cache={cache} fetchImpl={fetchImpl} />));
			await flush();
			act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
			await flush();
			expect(writeText).toHaveBeenLastCalledWith(rawMd);

			// Plain text stays verbatim
			const txtTab: WireArtifactTab = { id: "txt-1", kind: "txt", label: "plain.txt", path: "deliverables/I1/plain.txt" };
			act(() => root.render(<ArtifactViewer tab={txtTab} cache={cache} fetchImpl={fetchImpl} />));
			await flush();
			act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
			await flush();
			expect(writeText).toHaveBeenLastCalledWith(rawTxt);
		});

		it("warns instead of copying empty text when an HTML file has no readable text", async () => {
			const showToast = vi.spyOn(toast, "showToast").mockReturnValue("");
			const writeText = vi.fn(async () => undefined);
			Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/raw")) return new Response(
					"<!doctype html><html><head><style>body{}</style></head><body><script>1</script></body></html>",
						{ status: 200, headers: { "content-type": "text/html" } });
				return new Response("<!doctype html><html><body></body></html>", { status: 200, headers: {
					"content-type": "text/html" } });
			}) as unknown as typeof fetch;

			const tab: WireArtifactTab = { id: "empty-html", kind: "html", label: "empty.html",
				path: "deliverables/I1/empty.html", url: "/api/deliverables/empty.html/1/page" };
			act(() => root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} />));
			await flush();

			act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
			await flush();
			expect(writeText).not.toHaveBeenCalled();
			expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "warn" }));
		});

		it(
			"bridge runtime linkifies prose [[I42]] references safely while skipping code/pre/script/" +
				"style/a/svg/placeholders and dispatches openRef on click",
			() => {
			expect(DELIVERABLE_ARTIFACT_BASE_CSS).toContain(":where(a.leaf-issue-ref)");
			expect(DELIVERABLE_ARTIFACT_BASE_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

			const injected = injectArtifactHostRuntime("<p>x</p>", {
				baseHref: "https://console.local/api/deliverables/report.html/1/page",
			})!;
			const bridgeCode = new DOMParser().parseFromString(injected, "text/html").querySelector(
				"script[data-leaf-artifact-bridge]")?.textContent ?? "";

			container.innerHTML = [
				'<p id="prose">详见关联工单 [[I1]]、[[I4850|性能排查]] 与占位符 [[Ixxxx]]。</p>',
				'<p id="xss">恶意别名 [[I42|&lt;img src=x onerror=alert(1)&gt;]]</p>',
				'<code id="inline-code">[[I2]] <span>[[I3]]</span></code>',
				'<pre id="pre-block"><code>ctx show [[I4]]</code></pre>',
				'<a id="existing-link" href="https://example.com">[[I5]]</a>',
				'<button id="btn" type="button">[[I6]]</button>',
				'<textarea id="ta">[[I7]]</textarea>',
				'<svg id="svg"><text>[[I8]]</text></svg>',
				'<div id="editable" contenteditable="true">[[I9]]</div>',
			].join("");

			const posted: Array<Record<string, unknown>> = [];
			vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => {
				posted.push(msg as Record<string, unknown>);
			});

			new Function(bridgeCode)();
			window.dispatchEvent(new MessageEvent("message", {
				source: window.parent,
				data: { leaf: "challenge", key: "k-ref", cap: "c-ref" },
			}));

			// Prose links created with safe attributes
			const proseLinks = Array.from(container.querySelectorAll("#prose a[data-leaf-issue-ref]"));
			expect(proseLinks.map((a) => a.getAttribute("data-leaf-issue-ref"))).toEqual(["I1", "I4850"]);
			expect(proseLinks[0]?.getAttribute("href")).toBe("#leaf-ref:I1");
			expect(proseLinks[0]?.textContent).toBe("I1");
			expect(proseLinks[1]?.textContent).toContain("I4850");
			expect(proseLinks[1]?.textContent).toContain("性能排查");
			expect(container.querySelector("#prose")?.textContent).toContain("[[Ixxxx]]");

			// Alias XSS neutralized (no <img> created)
			expect(container.querySelector("#xss img")).toBeNull();
			const xssLink = container.querySelector("#xss a[data-leaf-issue-ref='I42']");
			expect(xssLink).not.toBeNull();
			expect(xssLink?.textContent).toContain("<img src=x onerror=alert(1)>");

			// Code / pre / existing links / buttons / textarea / svg / contenteditable untouched
			for (const sel of ["#inline-code", "#pre-block", "#existing-link", "#btn", "#ta", "#svg", "#editable"]) {
				expect(container.querySelector(`${sel} a[data-leaf-issue-ref]`)).toBeNull();
			}
			expect(container.querySelector("#inline-code")?.textContent).toBe("[[I2]] [[I3]]");
			expect(container.querySelector("#pre-block")?.textContent).toBe("ctx show [[I4]]");

			// Clicking rendered issue link prevents default jump and posts openRef
			const clickEv = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			proseLinks[1]!.dispatchEvent(clickEv);
			expect(clickEv.defaultPrevented).toBe(true);
			expect(posted.at(-1)).toMatchObject({ leaf: "openRef", key: "k-ref", cap: "c-ref", target: "I4850" });
			expect(posted.at(-1)).not.toHaveProperty("piplus");
		});

		it("bridge runtime skips [[I42]] linkification when a host explicitly requests nativeLinks", () => {
			const injected = injectArtifactHostRuntime("<p>x</p>")!;
			const bridgeCode = new DOMParser().parseFromString(injected, "text/html").querySelector(
				"script[data-leaf-artifact-bridge]")?.textContent ?? "";
			container.innerHTML = '<p id="standalone-prose">详见 [[I4850]]</p>';
			vi.spyOn(window.parent, "postMessage").mockImplementation(() => undefined);
			new Function(bridgeCode)();
			window.dispatchEvent(new MessageEvent("message", {
				source: window.parent,
				data: { leaf: "challenge", key: "k-native", cap: "c-native", nativeLinks: true },
			}));
			expect(container.querySelector("#standalone-prose a[data-leaf-issue-ref]")).toBeNull();
			expect(container.querySelector("#standalone-prose")?.textContent).toBe("详见 [[I4850]]");
		});

		it(
			"validates openRef strictly in frame-bridge and enforces sandbox + focus + user gesture in ArtifactViewer/FrameHost",
			async () => {
			const win = { name: "frame" };
			const entry = createFrameEntry({ id: "f-ref", contentWindow: win, cap: "cap-r", keyGenerator: () => "key-r" });
			expect(verifyFrameMessage(entry, win, { leaf: "openRef", key: "key-r", cap: "cap-r",
				target: "I4850" }, "null")).toEqual({
				ok: true,
				action: { kind: "openRef", target: "I4850" },
			});
			for (const bad of ["", "Ixxxx", "javascript:alert(1)", "deliverables/I1/a.html", "../I1", "I123456789012345"]) {
				expect(verifyFrameMessage(entry, win, { leaf: "openRef", key: "key-r", cap: "cap-r",
					target: bad }, "null")).toEqual({
					ok: false,
					reason: "invalid_payload",
				});
			}

			const cache = new ColdCache();
			const onRefClick = vi.fn();
			const fetchImpl = vi.fn(async () => new Response("<!doctype html><html><body><p>见 [[I4850]]</p></body></html>", {
				status: 200, headers: { "content-type": "text/html" },
			})) as unknown as typeof fetch;

			const tab: WireArtifactTab = {
				id: "html-nav", kind: "html", label: "nav.html",
				path: "deliverables/I1/nav.html",
				url: "/api/deliverables/deliverables%2FI1%2Fnav.html/1/page",
			};
			act(() => root.render(<ArtifactViewer tab={tab} issueId="I1" cache={cache} fetchImpl={fetchImpl}
				onRefClick={onRefClick} />));
			await flush();

			const iframe = container.querySelector("iframe") as HTMLIFrameElement;
			expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
			expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");

			let challengeKey = "";
			let challengeCap = "";
			const fakeWin = {
				postMessage: vi.fn((msg: Record<string, unknown>) => {
					if (msg?.leaf === "challenge") {
						challengeKey = String(msg.key);
						challengeCap = String(msg.cap);
					}
				}),
			};
			Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
			act(() => iframe.dispatchEvent(new Event("load")));
			expect(challengeKey.length).toBeGreaterThan(0);

			const sendOpenRef = (target: string) => act(() => {
				window.dispatchEvent(new MessageEvent("message", {
					source: fakeWin as unknown as Window,
					origin: "null",
					data: { leaf: "openRef", key: challengeKey, cap: challengeCap, target },
				}));
			});

			// Host keydown must not authorize the frame.
			window.dispatchEvent(new KeyboardEvent("keydown"));
			Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
			sendOpenRef("I4850");
			expect(onRefClick).not.toHaveBeenCalled();

			// Blocked with focus when userActivation is inactive
			Object.defineProperty(document, "activeElement", { value: iframe, configurable: true });
			Object.defineProperty(navigator, "userActivation", { value: { isActive: false }, configurable: true });
			sendOpenRef("I4850");
			expect(onRefClick).not.toHaveBeenCalled();

			// Allowed with focus + active user gesture + valid issue target
			Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
			sendOpenRef("I4850");
			expect(onRefClick).toHaveBeenCalledExactlyOnceWith("I4850");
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

describe("HTML table empty-column preservation on copy", () => {
	async function flush(times = 5): Promise<void> {
		for (let i = 0; i < times; i++) {
			await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
		}
	}

	describe("HTML artifact copy preserves empty table columns and reads live interactive state", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			const w = window as unknown as Record<string, unknown>;
			delete w.__leafArtifactBridge;
			delete w.leafBridge;
			for (const attr of ["data-leaf-embedded", "data-theme", "data-skin", "style"]) {
				document.documentElement.removeAttribute(attr);
			}
			document.head.querySelectorAll("style[data-i5057-test]").forEach((el) => el.remove());
			act(() => root.unmount());
			container.remove();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		it("preserves empty middle, leading, trailing, consecutive, and whitespace-only table cells without column shifting",
			() => {
			const html = [
				"<!doctype html><html><head><title>空单元格对齐</title></head><body>",
				"<table>",
				"  <thead><tr><th>指标</th><th>修复前</th><th>修复后</th><th>备注</th></tr></thead>",
				"  <tbody>",
				"    <tr><td> P99 </td><td></td><td>95ms</td><td>正常</td></tr>",
				"    <tr><td></td><td>200ms</td><td></td><td></td></tr>",
				"    <tr><td>P50</td><td>&nbsp;</td><td>12ms</td><td>   </td></tr>",
				"    <tr><td>QPS</td><td></td><td></td><td>1200</td></tr>",
				'    <tr><td hidden>隐藏列</td><td>可见1</td><td></td><td>可见3</td></tr>',
				"  </tbody>",
				"</table>",
				"</body></html>",
			].join("\n");

			const lines = extractHtmlPlainText(html).split("\n");
			expect(lines).toEqual([
				"| 指标 | 修复前 | 修复后 | 备注 |",
				"| --- | --- | --- | --- |",
				"| P99 |  | 95ms | 正常 |",
				"|  | 200ms |  |  |",
				"| P50 |  | 12ms |  |",
				"| QPS |  |  | 1200 |",
				"| 可见1 |  | 可见3 |",
			]);
			expect(extractHtmlPlainText("<table><tr><th></th><th>B</th></tr><tr><td>1|2</td><td></td></tr></table>"))
				.toBe("|  | B |\n| --- | --- |\n| 1\\|2 |  |");
			// Table with only empty cells falls back to title or empty string
			expect(extractHtmlPlainText(
				"<html><head><title>纯空表</title></head><body><table><tr><td></td><td></td></tr></table></body></html>")).toBe("纯空表");
			expect(extractHtmlPlainText("<html><body><table><tr><td></td><td></td></tr></table></body></html>")).toBe("");
		});

		it(
			"bridge runtime responds to authenticated readText with live interactive DOM state, " +
				"CSS-hidden filtering, and preserved empty table columns",
			() => {
			const injected = injectArtifactHostRuntime("<p>x</p>")!;
			const bridgeCode = new DOMParser().parseFromString(injected, "text/html").querySelector(
				"script[data-leaf-artifact-bridge]")?.textContent ?? "";

			const style = document.createElement("style");
			style.setAttribute("data-i5057-test", "1");
			style.textContent = ".filtered-out { display: none; }";
			document.head.appendChild(style);

			container.innerHTML = [
				'<h1 id="title">审批看板</h1>',
				'<p id="status">待审批</p>',
				'<label><input id="chk" type="checkbox"> 启用降级</label>',
				'<input id="note" type="text" value="旧备注">',
				'<textarea id="ta">原始说明</textarea>',
				'<select id="sel"><option value="a" selected>方案 A</option><option value="b">方案 B</option></select>',
				'<details id="det"><summary>更多细节</summary><p>展开后可见细节</p></details>',
				"<table>",
				"  <tr><th>项</th><th>旧值</th><th>新值</th></tr>",
				'  <tr id="row-ok"><td>P99</td><td></td><td>95ms</td></tr>',
				'  <tr id="row-hide"><td>P50</td><td>20ms</td><td>10ms</td></tr>',
				"</table>",
				'<button type="button" data-leaf-sel-quote="1">引用批注</button>',
			].join("");

			const posted: Array<Record<string, unknown>> = [];
			vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => {
				posted.push(msg as Record<string, unknown>);
			});

			new Function(bridgeCode)();
			window.dispatchEvent(new MessageEvent("message", {
				source: window.parent,
				data: { leaf: "challenge", key: "k-live", cap: "c-live" },
			}));

			// Mutate interactive DOM state (simulating user clicks/inputs in Chromium)
			container.querySelector("#status")!.textContent = "已批准";
			(container.querySelector("#chk") as HTMLInputElement).checked = true;
			(container.querySelector("#note") as HTMLInputElement).value = "已核对上线窗口";
			(container.querySelector("#ta") as HTMLTextAreaElement).value = "更新后说明\n第二行";
			const sel = container.querySelector("#sel") as HTMLSelectElement;
			sel.options[0]!.selected = false;
			sel.options[1]!.selected = true;
			container.querySelector("#row-hide")!.classList.add("filtered-out");

			// Foreign key must be ignored
			const beforeCount = posted.length;
			window.dispatchEvent(new MessageEvent("message", {
				source: window.parent,
				data: { leaf: "readText", key: "wrong-key", id: "rt-bad" },
			}));
			expect(posted.length).toBe(beforeCount);

			// Authenticated readText reads live state (with <details> closed)
			window.dispatchEvent(new MessageEvent("message", {
				source: window.parent,
				data: { leaf: "readText", key: "k-live", id: "rt-1" },
			}));
			const firstReply = posted.at(-1)!;
			expect(firstReply).toMatchObject({ leaf: "textResult", key: "k-live", cap: "c-live", id: "rt-1" });
			expect(firstReply).not.toHaveProperty("piplus");
			const liveText1 = String(firstReply.text ?? "");
			expect(liveText1).toContain("已批准");
			expect(liveText1).not.toContain("待审批");
			expect(liveText1).toContain("[x] 启用降级");
			expect(liveText1).toContain("已核对上线窗口");
			expect(liveText1).not.toContain("旧备注");
			expect(liveText1).toContain("更新后说明\n第二行");
			expect(liveText1).not.toContain("原始说明");
			expect(liveText1).toContain("方案 B");
			expect(liveText1).not.toContain("方案 A");
			expect(liveText1).toContain("更多细节");
			expect(liveText1).not.toContain("展开后可见细节");
			expect(liveText1).toContain("| 项 | 旧值 | 新值 |\n| --- | --- | --- |\n| P99 |  | 95ms |");
			expect(liveText1).not.toContain("P50");
			expect(liveText1).not.toContain("引用批注");

			// Open <details> and re-read -> details body now included
			container.querySelector("#det")!.setAttribute("open", "");
			window.dispatchEvent(new MessageEvent("message", {
				source: window.parent,
				data: { leaf: "readText", key: "k-live", id: "rt-2" },
			}));
			expect(String(posted.at(-1)?.text ?? "")).toContain("展开后可见细节");
		});

		it(
			"ArtifactViewer copies live rendered state via FrameHost bridge without re-reading stale /raw," +
				" and handles empty live text & tab-switch cancellation",
			async () => {
			const win = { name: "frame" };
			const entry = createFrameEntry({ id: "f-rt", contentWindow: win, cap: "cap-rt", keyGenerator: () => "key-rt" });
			expect(verifyFrameMessage(entry, win, { leaf: "textResult", key: "key-rt", cap: "cap-rt",
				id: "rt-1", text: "A\t\tC" }, "null")).toEqual({
				ok: true,
				action: { kind: "textResult", id: "rt-1", text: "A\t\tC" },
			});
			expect(verifyFrameMessage(entry, win, { leaf: "textResult", key: "key-rt", cap: "cap-rt",
				id: "", text: "x" }, "null")).toEqual({
				ok: false,
				reason: "invalid_payload",
			});

			const cache = new ColdCache();
			const writeText = vi.fn(async (_text: string) => undefined);
			Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
			const showToast = vi.spyOn(toast, "showToast").mockReturnValue("");

			const rawFetchUrls: string[] = [];
			const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url.includes("/raw")) {
					rawFetchUrls.push(url);
					return new Response(
						"<!doctype html><html><body><p>旧文件内容</p><table><tr><td>A</td><td></td><td>C</td></tr></table></body></html>", {
						status: 200, headers: { "content-type": "text/html; charset=utf-8" },
					});
				}
				if (url.includes("other.md")) {
					return new Response("# Other", { status: 200, headers: { "content-type": "text/markdown" } });
				}
				return new Response("<!doctype html><html><body><p>旧文件内容</p></body></html>", {
					status: 200, headers: { "content-type": "text/html; charset=utf-8" },
				});
			}) as unknown as typeof fetch;

			const tab: WireArtifactTab = {
				id: "html-live", kind: "html", label: "interactive.html",
				path: "deliverables/I5057/interactive.html",
				url: "/api/deliverables/deliverables%2FI5057%2Finteractive.html/1/page",
			};
			act(() => root.render(<ArtifactViewer tab={tab} issueId="I5057" cache={cache} fetchImpl={fetchImpl} />));
			await flush();

			const iframe = container.querySelector("iframe") as HTMLIFrameElement;
			let challengeKey = "";
			let challengeCap = "";
			let nextReplyText: string | null = "已点击修改后的最新状态\nP99\t\t95ms";
			let holdReadTextId: string | null = null;

			const fakeWin = {
				postMessage: vi.fn((msg: Record<string, unknown>) => {
					if (msg?.leaf === "challenge") {
						challengeKey = String(msg.key);
						challengeCap = String(msg.cap);
						queueMicrotask(() => {
							window.dispatchEvent(new MessageEvent("message", {
								source: fakeWin as unknown as Window,
								origin: "null",
								data: { leaf: "ready", key: challengeKey, cap: challengeCap },
							}));
						});
					} else if (msg?.leaf === "readText") {
						const id = String(msg.id);
						if (nextReplyText === null) {
							holdReadTextId = id;
							return;
						}
						const text = nextReplyText;
						queueMicrotask(() => {
							window.dispatchEvent(new MessageEvent("message", {
								source: fakeWin as unknown as Window,
								origin: "null",
								data: { leaf: "textResult", key: challengeKey, cap: challengeCap, id, text },
							}));
						});
					}
				}),
			};
			Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
			act(() => iframe.dispatchEvent(new Event("load")));
			await flush();

			// 1) Click copy -> copies live interactive state without hitting /raw
			act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
			await flush();
			expect(rawFetchUrls).toHaveLength(0);
			expect(writeText).toHaveBeenCalledExactlyOnceWith("已点击修改后的最新状态\nP99\t\t95ms");

			// 2) Live iframe returns empty text -> warns instead of falling back to stale /raw
			nextReplyText = "";
			act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
			await flush();
			expect(rawFetchUrls).toHaveLength(0);
			expect(writeText).toHaveBeenCalledTimes(1);
			expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ tone: "warn" }));

			// 3) Tab switch while readText is in flight cancels cleanly and ignores late textResult
			nextReplyText = null;
			act(() => container.querySelector<HTMLButtonElement>("[data-artifact-copy]")!.click());
			const mdTab: WireArtifactTab = { id: "md-other", kind: "md", label: "other.md",
				path: "deliverables/I5057/other.md" };
			act(() => root.render(<ArtifactViewer tab={mdTab} issueId="I5057" cache={cache} fetchImpl={fetchImpl} />));
			await flush();
			expect(holdReadTextId).toBeTruthy();
			act(() => {
				window.dispatchEvent(new MessageEvent("message", {
					source: fakeWin as unknown as Window,
					origin: "null",
					data: { leaf: "textResult", key: challengeKey, cap: challengeCap, id: holdReadTextId, text: "迟到结果" },
				}));
			});
			await flush();
			expect(writeText).toHaveBeenCalledTimes(1);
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
