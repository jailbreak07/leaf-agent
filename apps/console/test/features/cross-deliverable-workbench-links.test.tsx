// @vitest-environment jsdom
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { injectArtifactHostRuntime } from "@/core/security/artifact-host-inject.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import { ArtifactsPane } from "@/features/artifacts/ArtifactsPane.tsx";
import { openRefTarget } from "@/features/workbench/open-ref.ts";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function flush(times = 5): Promise<void> {
	for (let i = 0; i < times; i++) {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 15));
		});
	}
}

describe("in-workbench cross-deliverable links (openLink / <a href> / ../) and external link routing", () => {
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
		"opens /api/deliverables/.../{raw|page}, sibling relative, and ../ cross-issue links in the " +
			"Console multi-tab viewer and keeps download attributes separate from preview and external links",
		() => {
		const origin = window.location.origin;
		const cap = "v2.m5x9z.l.0123456789abcdef0123456789abcdef";
		const capBasePath = `/api/deliverables/deliverables%2FI1%2Freport2.html/1/page/${cap}/`;
		const pageUrl = `${origin}/api/deliverables/deliverables%2FI1%2Freport2.html/1/page`;

		const rawGatewayHtml = [
			"<!doctype html>",
			"<html><head>",
			`<base href="${capBasePath}">`,
			"<title>I5410 Overview Report</title>",
			"</head><body>",
			'<a id="raw-md" href="/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw">Notes Raw</a>',
			'<a id="sibling-html" href="sibling.html">Sibling Report</a>',
			'<a id="cross-md" href="../I3/notes.md">Cross-Issue Notes</a>',
			'<a id="cross-pdf" href="../I3/spec.pdf">Cross-Issue Spec</a>',
			"<div id=\"card\"><a id=\"ext-link\" href=\"https://arxiv.org/abs/2401.00001\" " +
				"target=\"_blank\"><span>ArXiv Paper</span></a></div>",
			'<a id="dmg-dl" href="./Leaf%20Agent_0.1.0_aarch64.dmg" download>Download DMG</a>',
			'<a id="text-dl" href="notes.txt?view=1" download="report.txt"><span>Save</span></a>',
			'<a id="forced-dl" href="/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw?download=1">Download Notes</a>',
			"</body></html>",
		].join("\n");

		const srcDoc = injectArtifactHostRuntime(rawGatewayHtml, { baseHref: pageUrl })!;
		expect(srcDoc).toBeTruthy();
		const parsed = new DOMParser().parseFromString(srcDoc, "text/html");
		const injectedBase = parsed.querySelector("base")?.getAttribute("href") ?? "";
		expect(injectedBase).toBe(`${origin}${capBasePath}`);

		const openedTabs: WireArtifactTab[] = [];
		const selectedIssues: string[] = [];
		const onRefClick = vi.fn((refTarget: string) => {
			openRefTarget(refTarget, {
				selectIssue: (id) => selectedIssues.push(id),
				openArtifacts: (tabs) => openedTabs.push(...tabs),
			});
		});
		const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });

		act(() => {
			root.render(<FrameHost title="I5410 Overview" srcDoc={srcDoc} capability={cap} issueId="I1"
				onRefClick={onRefClick} />);
		});
		const iframe = container.querySelector("iframe")!;
		const frameWin = iframe.contentWindow!;
		const challengeSpy = vi.spyOn(frameWin, "postMessage");
		act(() => {
			iframe.dispatchEvent(new Event("load"));
		});
		const challenge = challengeSpy.mock.calls[0]?.[0] as { key: string; cap: string };

		const baseEl = document.createElement("base");
		baseEl.setAttribute("href", injectedBase);
		document.head.appendChild(baseEl);
		const hostDiv = document.createElement("div");
		hostDiv.innerHTML = parsed.body.innerHTML;
		document.body.appendChild(hostDiv);

		// Simulate clickable card calling stopPropagation on external anchor
		const extAnchor = hostDiv.querySelector<HTMLAnchorElement>("#ext-link")!;
		extAnchor.addEventListener("click", (e) => e.stopPropagation());

		const postedToParent: Array<Record<string, unknown>> = [];
		vi.spyOn(window.parent, "postMessage").mockImplementation((msg: unknown) => {
			postedToParent.push(msg as Record<string, unknown>);
		});

		try {
			const bridgeScript = parsed.querySelector("script[data-leaf-artifact-bridge]")?.textContent ?? "";
			new Function(bridgeScript)();
			window.dispatchEvent(
				new MessageEvent("message", {
					source: window.parent,
					data: { leaf: "challenge", key: challenge.key, cap: challenge.cap },
				}),
			);
			const bridge = (window as unknown as { leafBridge: { openLink: (u: string) => boolean } }).leafBridge;

			const deliverLastPostToFrameHost = () => {
				const msg = postedToParent.at(-1);
				expect(msg).toBeTruthy();
				act(() => {
					iframe.focus();
					window.dispatchEvent(new MessageEvent("message", { source: frameWin, origin: "null", data: msg }));
				});
			};

			// 1. leafBridge.openLink('/api/deliverables/.../notes.md/1/raw') -> opens md tab in Console, zero window.open
			bridge.openLink("/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw");
			deliverLastPostToFrameHost();
			expect(openSpy).not.toHaveBeenCalled();
			expect(openedTabs.at(-1)).toMatchObject({ kind: "md", label: "notes.md", path: "deliverables/I3/notes.md" });

			// 2. leafBridge.openLink('/api/deliverables/.../notes.md/1/page') -> opens md tab cleanly (no HTTP 415 popup!)
			openedTabs.length = 0;
			bridge.openLink("/api/deliverables/deliverables%2FI3%2Fnotes.md/1/page");
			deliverLastPostToFrameHost();
			expect(openSpy).not.toHaveBeenCalled();
			expect(openedTabs.at(-1)).toMatchObject({ kind: "md", label: "notes.md", path: "deliverables/I3/notes.md" });

			// 3. Same-directory <a href="sibling.html"> -> opens html tab in Console
			openedTabs.length = 0;
			const sibClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			hostDiv.querySelector<HTMLAnchorElement>("#sibling-html")!.dispatchEvent(sibClick);
			expect(sibClick.defaultPrevented).toBe(true);
			deliverLastPostToFrameHost();
			expect(openSpy).not.toHaveBeenCalled();
			expect(openedTabs.at(-1)).toMatchObject({ kind: "html", label: "sibling.html",
				path: "deliverables/I1/sibling.html" });

			// 4. Cross-issue <a href="../I3/notes.md"> and <a href="../I3/spec.pdf"> -> rewrites & opens tabs in Console
			// (no 403!)
			openedTabs.length = 0;
			const crossMdClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			hostDiv.querySelector<HTMLAnchorElement>("#cross-md")!.dispatchEvent(crossMdClick);
			expect(crossMdClick.defaultPrevented).toBe(true);
			expect(postedToParent.at(-1)?.url).toBe(`${origin}/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw`);
			deliverLastPostToFrameHost();
			expect(openedTabs.at(-1)).toMatchObject({ kind: "md", label: "notes.md", path: "deliverables/I3/notes.md" });

			const crossPdfClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			hostDiv.querySelector<HTMLAnchorElement>("#cross-pdf")!.dispatchEvent(crossPdfClick);
			expect(crossPdfClick.defaultPrevented).toBe(true);
			deliverLastPostToFrameHost();
			expect(openedTabs.at(-1)).toMatchObject({ kind: "pdf", label: "spec.pdf", path: "deliverables/I3/spec.pdf" });
			expect(openSpy).not.toHaveBeenCalled();

			// Also handles unrewritten stripped-cap URL (/page/I3/notes.md) if constructed manually by author script
			openedTabs.length = 0;
			bridge.openLink(`${origin}/api/deliverables/deliverables%2FI1%2Freport2.html/1/page/I3/notes.md`);
			deliverLastPostToFrameHost();
			expect(openedTabs.at(-1)).toMatchObject({ kind: "md", label: "notes.md", path: "deliverables/I3/notes.md" });
			expect(openSpy).not.toHaveBeenCalled();

			// 5. Standard external <a href="https://..."> (even with stopPropagation) -> window.open with noopener,noreferrer
			const extSpan = hostDiv.querySelector<HTMLElement>("#ext-link span")!;
			const extClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			extSpan.dispatchEvent(extClick);
			expect(extClick.defaultPrevented).toBe(true);
			deliverLastPostToFrameHost();
			expect(openSpy).toHaveBeenCalledTimes(1);
			expect(openSpy).toHaveBeenLastCalledWith("https://arxiv.org/abs/2401.00001", "_blank", "noopener,noreferrer");

			// Opaque frames need a same-origin host anchor, including for an empty download attribute.
			const downloads: string[][] = [];
			vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
				downloads.push([this.href, this.download]);
			});
			openedTabs.length = 0;
			for (const selector of ["#dmg-dl", "#text-dl span"]) {
				hostDiv.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
				expect(postedToParent.at(-1)?.leaf).toBe("download");
				deliverLastPostToFrameHost();
			}
			expect(downloads).toEqual([
				[`${origin}${capBasePath}Leaf%20Agent_0.1.0_aarch64.dmg?download=1`, ""],
				[`${origin}${capBasePath}notes.txt?view=1&download=1`, "report.txt"],
			]);
			expect(openedTabs).toEqual([]);
			expect(openSpy).toHaveBeenCalledTimes(1);

			const dlClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
			hostDiv.querySelector<HTMLAnchorElement>("#forced-dl")!.dispatchEvent(dlClick);
			deliverLastPostToFrameHost();
			expect(openSpy).toHaveBeenCalledTimes(2);
			expect(openSpy).toHaveBeenLastCalledWith(
				`${origin}/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw?download=1`,
				"_blank",
				"noopener",
			);
			expect(selectedIssues).toEqual([]);
		} finally {
			hostDiv.remove();
			baseEl.remove();
		}
	});

	it("switches ArtifactsPane multi-tab viewer from HTML report to linked Markdown deliverable with rendered prose",
		async () => {
		const cache = new ColdCache();
		const cap = "v2.m5x9z.l.fedcba9876543210fedcba9876543210";
		const htmlBody = [
			"<!doctype html><html><head>",
			`<base href="/api/deliverables/deliverables%2FI1%2Freport2.html/1/page/${cap}/">`,
			"<title>总览报告</title></head><body>",
			"<h1>总览报告</h1>",
			'<a id="to-md" href="../I3/notes.md">查看跨单明细</a>',
			"</body></html>",
		].join("");
		const mdBody = "# 跨单调研明细\n\n这里是渲染后的 **Markdown** 正文。";

		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("report2.html") && url.includes("/page")) {
				return new Response(htmlBody, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
			}
			if (url.includes("notes.md")) {
				return new Response(mdBody, {
					status: 200,
					headers: { "content-type": "application/json; charset=utf-8" },
				});
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		const wrappedFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/work-file") && url.includes("notes.md")) {
				return new Response(
					JSON.stringify({
						ok: true,
						path: "deliverables/I3/notes.md",
						name: "notes.md",
						format: "md",
						mime: "text/markdown; charset=utf-8",
						size: mdBody.length,
						truncated: false,
						content: mdBody,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return fetchImpl(input, init);
		}) as unknown as typeof fetch;

		function Harness() {
			const [tabs, setTabs] = useState<WireArtifactTab[]>([
				{ id: "path:deliverables/I1/report2.html", kind: "html", label: "report2.html",
					path: "deliverables/I1/report2.html" },
			]);
			const [activeId, setActiveId] = useState<string | null>("path:deliverables/I1/report2.html");
			return (
				<ArtifactsPane
					tabs={tabs}
					activeTabId={activeId}
					issueId="I1"
					cache={cache}
					fetchImpl={wrappedFetch}
					onSelectTab={setActiveId}
					onCloseTab={(id) => setTabs((prev) => prev.filter((t) => t.id !== id))}
					onClose={() => {}}
					onRefClick={(ref) => {
						openRefTarget(ref, {
							selectIssue: () => {},
							openArtifacts: (incoming) => {
								setTabs((prev) => {
									const next = [...prev];
									for (const t of incoming) {
										if (!next.some((e) => e.path === t.path)) next.push(t);
									}
									return next;
								});
								if (incoming[0]) setActiveId(incoming[0].id);
							},
						});
					}}
				/>
			);
		}

		vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
		const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

		act(() => {
			root.render(<Harness />);
		});
		await flush();

		const iframe = container.querySelector("iframe")!;
		expect(iframe).not.toBeNull();
		const frameWin = iframe.contentWindow!;
		const challengeSpy = vi.spyOn(frameWin, "postMessage");
		act(() => {
			iframe.dispatchEvent(new Event("load"));
		});
		const challenge = challengeSpy.mock.calls[0]?.[0] as { key: string; cap: string };

		act(() => {
			iframe.focus();
			window.dispatchEvent(
				new MessageEvent("message", {
					source: frameWin,
					origin: "null",
					data: {
						leaf: "openLink",
						key: challenge.key,
						cap: challenge.cap,
						url: `${window.location.origin}/api/deliverables/deliverables%2FI3%2Fnotes.md/1/raw`,
					},
				}),
			);
		});
		await flush();

		expect(openSpy).not.toHaveBeenCalled();
		expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
		expect(container.querySelector("[data-artifact-markdown]")?.textContent).toContain("跨单调研明细");
	});
});
