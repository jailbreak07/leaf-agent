// @vitest-environment jsdom
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BRIDGE_RUNTIME } from "@leaf/platform/artifact-bridge";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import {
	clearDraft,
	draftKeyForIssue,
	readDraft, resetDraftMemory,
	readDraftState,
	writeDraft,
	writeDraftState,
} from "@/core/state/drafts.ts";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";
import { extractBareDeliverablePaths, linkifyMarkdownRefs } from "@/core/markdown/refs.ts";
import type { WireArtifactTab } from "@/core/protocol/types.ts";
import { collectIssueArtifactTabs, inferFileArtifactKind, resolveRefAction } from "@/core/state/issue-artifacts.ts";
import { ColdCache } from "@/data/cold-cache.ts";
import {
	resolveArtifactDownloadUrl,
	resolveArtifactRawUrl,
	resolveImageArtifactUrl,
} from "@/features/artifacts/artifact-loader.ts";
import { ArtifactViewer } from "@/features/artifacts/ArtifactViewer.tsx";
import { flushMicrotasks } from "../helpers/dom.ts";

describe("Bidirectional host-iframe draft toggle sync", () => {
	interface LeafBridgeApi {
		isConnected: () => boolean;
		toggleDraftItem: (id: string, text: string, opts?: { group?: string }) => Promise<{ ok: boolean;
			status?: string; selected?: boolean; error?: string }>;
		getDraftItems?: () => Array<{ id: string; group?: string }>;
		onDraftSync?: (fn: (items: Array<{ id: string; group?: string }>) => void) => () => void;
	}

	const PLAN_HTML = `
		<button type="button" id="btn-a" data-item="plan-a" data-group="decision" aria-pressed="false">方案 A</button>
		<button type="button" id="btn-b" data-item="plan-b" data-group="decision" aria-pressed="false">方案 B</button>
		<button type="button" id="btn-extra" data-item="extra-1" aria-pressed="false">附加项</button>
		<button type="button" id="btn-legacy" aria-pressed="false">旧方案</button>
	`;

	describe("bidirectional host <-> iframe draft sync for toggleDraftItem", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			localStorage.clear();
			resetDraftMemory();
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
			localStorage.clear();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
		});

		function mountInteractiveFrame(opts: { issueId?: string; sourceId?: string; draftKey?: string; html?: string } = {}) {
			const issueId = opts.issueId ?? "I5120";
			const sourceId = opts.sourceId ?? "/api/deliverables/I5120/plan.html";
			const key = opts.draftKey ?? draftKeyForIssue(issueId);
			const hostToFrame: Array<Record<string, unknown>> = [];
			const hostToParent: Array<Record<string, unknown>> = [];

			act(() => {
				root.render(
					<FrameHost
						title="方案对比"
						srcDoc="<p>placeholder</p>"
						sourceId={sourceId}
						issueId={issueId}
						capability="cap-5120"
						fillHeight
						onDraft={(req) => injectArtifactDraft(req, key)}
					/>,
				);
			});

			const iframe = container.querySelector("iframe")!;
			const frameWin = iframe.contentWindow as Window & { Function: FunctionConstructor;
				MessageEvent: typeof MessageEvent; leafBridge?: LeafBridgeApi };
			const frameDoc = iframe.contentDocument!;
			frameDoc.body.innerHTML = opts.html ?? PLAN_HTML;

			// Wire bidirectional postMessage delivery synchronously between host window and iframe contentWindow.
			vi.spyOn(frameWin, "postMessage").mockImplementation((data: unknown) => {
				hostToFrame.push(data as Record<string, unknown>);
				frameWin.dispatchEvent(new frameWin.MessageEvent("message", { source: frameWin.parent, data }));
			});
			const parentPostSpy = vi.spyOn(frameWin.parent, "postMessage").mockImplementation((data: unknown) => {
				hostToParent.push(data as Record<string, unknown>);
				window.dispatchEvent(new MessageEvent("message", { source: frameWin, origin: "null", data }));
			});

			// Execute the real BRIDGE_RUNTIME inside the iframe window.
			new frameWin.Function(BRIDGE_RUNTIME)();

			// Wire author click handlers matching skills/issue/references/artifacts.md + a legacy button without data-item.
			for (const btn of Array.from(frameDoc.querySelectorAll<HTMLButtonElement>("button[data-item]"))) {
				btn.addEventListener("click", async () => {
					const id = btn.dataset.item!;
					const group = btn.dataset.group;
					const text = btn.textContent!.trim();
					const peers = group ? Array.from(frameDoc.querySelectorAll<HTMLButtonElement>(
						`button[data-group="${group}"]`)) : [btn];
					const res = await frameWin.leafBridge!.toggleDraftItem(id, text, group ? { group } : undefined);
					if (res?.ok) peers.forEach((b) => b.setAttribute("aria-pressed", String(b === btn && Boolean(res.selected))));
				});
			}
			const legacyBtn = frameDoc.getElementById("btn-legacy") as HTMLButtonElement | null;
			legacyBtn?.addEventListener("click", async () => {
				const res = await frameWin.leafBridge!.toggleDraftItem("legacy-a", "旧方案", { group: "legacy" });
				if (res?.ok) legacyBtn.setAttribute("aria-pressed", String(Boolean(res.selected)));
			});

			// Trigger FrameHost's onLoad -> sends challenge (including initial draftItems).
			act(() => {
				iframe.dispatchEvent(new Event("load"));
			});

			const flush = async () => {
				await act(async () => {
					await Promise.resolve();
					await Promise.resolve();
					await Promise.resolve();
				});
			};

			const clickBtn = async (id: string) => {
				vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
				Object.defineProperty(frameWin.navigator, "userActivation", {
					configurable: true,
					value: { isActive: true, hasBeenActive: true },
				});
				const btn = frameDoc.getElementById(id) as HTMLButtonElement;
				act(() => {
					btn.focus();
					iframe.focus();
					btn.click();
				});
				await flush();
			};

			const pressed = (id: string) => frameDoc.getElementById(id)?.getAttribute("aria-pressed");
			const cleanup = () => {
				parentPostSpy.mockRestore();
				act(() => root.unmount());
				root = createRoot(container);
			};

			return { iframe, frameWin, frameDoc, key, hostToFrame, hostToParent, clickBtn, pressed, flush, cleanup };
		}

		it("clears iframe button highlight on Enter send (clearDraft) and restores highlight on undo", async () => {
			const frame = mountInteractiveFrame();
			await frame.clickBtn("btn-a");
			await frame.clickBtn("btn-extra");
			expect(readDraft(frame.key)).toBe("方案 A\n\n附加项");
			expect(frame.pressed("btn-a")).toBe("true");
			expect(frame.pressed("btn-extra")).toBe("true");

			const snapshot = readDraftState(frame.key);

			// Symptom ①: Enter send clears the composer draft -> iframe buttons must reset immediately.
			act(() => {
				clearDraft(frame.key);
			});
			await frame.flush();
			expect(readDraft(frame.key)).toBe("");
			expect(frame.pressed("btn-a")).toBe("false");
			expect(frame.pressed("btn-extra")).toBe("false");

			// Undo send restores draft + choices -> grouped button highlight restores automatically.
			act(() => {
				writeDraftState(frame.key, snapshot);
			});
			await frame.flush();
			expect(frame.pressed("btn-a")).toBe("true");
		});

		it("a standalone storage event clears a checkbox without losing the remaining note or the next click", async () => {
			const frame = mountInteractiveFrame({ issueId: "I5136", sourceId: "/work/decision.html" });
			await frame.clickBtn("btn-extra");
			expect(readDraftState(frame.key).choices.map(c => c.itemId)).toEqual(["extra-1"]);
			const replace = (value: string | null) => act(() => {
				if (value === null) localStorage.removeItem(frame.key);
				else localStorage.setItem(frame.key, value);
				window.dispatchEvent(new StorageEvent("storage", { key: frame.key, newValue: value, storageArea: localStorage }));
			});
			replace("独立窗口批注");
			await frame.flush();
			expect(frame.pressed("btn-extra")).toBe("false");
			await frame.clickBtn("btn-extra");
			expect(readDraft(frame.key)).toBe("独立窗口批注\n\n附加项");
			expect(frame.pressed("btn-extra")).toBe("true");
			replace(null);
			await frame.flush();
			expect(frame.pressed("btn-extra")).toBe("false");
			expect(JSON.stringify(frame.hostToFrame)).not.toContain("独立窗口批注");
		});

		it("clears iframe highlight when composer is manually cleared or edited, including legacy buttons without data-item",
			async () => {
			const frame = mountInteractiveFrame();
			await frame.clickBtn("btn-a");
			await frame.clickBtn("btn-legacy");
			expect(frame.pressed("btn-a")).toBe("true");
			expect(frame.pressed("btn-legacy")).toBe("true");

			// Typing a suffix keeps intact choice highlighted without leaking user text to the iframe.
			const beforeEditCount = frame.hostToFrame.length;
			act(() => {
				writeDraft(frame.key, `${readDraft(frame.key)}\n\n我的私密备注 sk-secret-123`);
			});
			await frame.flush();
			expect(frame.pressed("btn-a")).toBe("true");
			expect(frame.hostToFrame.length).toBe(beforeEditCount);
			expect(JSON.stringify(frame.hostToFrame)).not.toContain("私密备注");

			// Symptom ②: manually clearing the composer resets both standard and legacy buttons.
			act(() => {
				writeDraft(frame.key, "");
			});
			await frame.flush();
			expect(frame.pressed("btn-a")).toBe("false");
			expect(frame.pressed("btn-legacy")).toBe("false");

			// Re-selecting after manual clear appends cleanly on the first click.
			await frame.clickBtn("btn-a");
			expect(readDraft(frame.key)).toBe("方案 A");
			expect(frame.pressed("btn-a")).toBe("true");

			// Manually editing the choice line breaks ownership -> button unhighlights.
			act(() => {
				writeDraft(frame.key, "方案 A（我改了文案）");
			});
			await frame.flush();
			expect(frame.pressed("btn-a")).toBe("false");
		});

		it(
			"restores selected state after page switch / iframe remount and deselects on first click, isolating other artifacts",
			async () => {
			const first = mountInteractiveFrame({ sourceId: "/api/deliverables/I5120/plan-1.html" });
			await first.clickBtn("btn-a");
			await first.clickBtn("btn-extra");
			expect(readDraft(first.key)).toBe("方案 A\n\n附加项");
			first.cleanup();

			// A different HTML artifact on the same issue must NOT inherit plan-1's highlights.
			const other = mountInteractiveFrame({ sourceId: "/api/deliverables/I5120/plan-2.html" });
			expect(other.pressed("btn-a")).toBe("false");
			expect(other.pressed("btn-extra")).toBe("false");
			other.cleanup();

			// Symptom ③: returning to plan-1 remounts iframe -> buttons immediately sync to selected.
			const returned = mountInteractiveFrame({ sourceId: "/api/deliverables/I5120/plan-1.html" });
			expect(returned.pressed("btn-a")).toBe("true");
			expect(returned.pressed("btn-b")).toBe("false");
			expect(returned.pressed("btn-extra")).toBe("true");

			// Clicking a synced button in the remounted iframe must deselect on the FIRST click.
			await returned.clickBtn("btn-a");
			expect(returned.pressed("btn-a")).toBe("false");
			expect(readDraft(returned.key)).toBe("附加项");

			await returned.clickBtn("btn-extra");
			expect(returned.pressed("btn-extra")).toBe("false");
			expect(readDraft(returned.key)).toBe("");
		});

		it("exposes window.leafBridge.onDraftSync and getDraftItems and ignores foreign-key draftSync messages", async () => {
			const frame = mountInteractiveFrame();
			const seen: Array<Array<{ id: string; group?: string }>> = [];
			const off = frame.frameWin.leafBridge!.onDraftSync!((items) => seen.push(items));
			expect(seen).toEqual([[]]);
			expect(frame.frameWin.leafBridge!.getDraftItems!()).toEqual([]);

			await frame.clickBtn("btn-a");
			expect(frame.frameWin.leafBridge!.getDraftItems!()).toEqual([{ id: "plan-a", group: "decision" }]);
			expect(seen.at(-1)).toEqual([{ id: "plan-a", group: "decision" }]);

			// Forged key draftSync must be ignored.
			frame.frameWin.dispatchEvent(
				new frame.frameWin.MessageEvent("message", {
					source: window,
					data: { leaf: "draftSync", key: "forged", cap: "cap-5120", items: [] },
				}),
			);
			expect(frame.pressed("btn-a")).toBe("true");
			expect(frame.frameWin.leafBridge!.getDraftItems!()).toEqual([{ id: "plan-a", group: "decision" }]);

			act(() => clearDraft(frame.key));
			await frame.flush();
			expect(seen.at(-1)).toEqual([]);
			expect(frame.frameWin.leafBridge!.getDraftItems!()).toEqual([]);

			off();
			await frame.clickBtn("btn-b");
			expect(seen.at(-1)).toEqual([]);
		});

		it("supports declarative choices, Unicode groups, tabs, and frame errors without extra wiring", async () => {
			const frame = mountInteractiveFrame({ html: `
				<div data-leaf-group="方案">
					<button id="choice-b" data-leaf-choice="plan-b" data-leaf-draft="方案 B">方案 B</button>
					<button id="choice-c" data-leaf-choice="plan-c" data-leaf-draft="方案 C">方案 C</button>
				</div>
				<div data-leaf-tabs>
					<button id="tab-one" data-tab="t1" aria-selected="true">一</button>
					<button id="tab-two" data-tab="t2">二</button>
				</div>
				<section id="t1">面板一</section><section id="t2">面板二</section>
			` });
			await frame.clickBtn("choice-b");
			expect(frame.frameDoc.getElementById("choice-b")?.getAttribute("aria-pressed")).toBe("true");
			expect(frame.frameDoc.getElementById("choice-c")?.getAttribute("aria-pressed")).toBe("false");
			expect(readDraftState(frame.key).choices).toEqual([
				expect.objectContaining({ itemId: "plan-b", group: expect.stringMatching(/^u:/), text: "方案 B" }),
			]);
			expect(frame.hostToParent.some((msg: any) => msg?.type === "leaf:select-choice")).toBe(false);

			await frame.clickBtn("choice-c");
			expect(frame.frameDoc.getElementById("choice-b")?.getAttribute("aria-pressed")).toBe("false");
			expect(frame.frameDoc.getElementById("choice-c")?.getAttribute("aria-pressed")).toBe("true");
			expect(readDraftState(frame.key).choices.map(c => c.itemId)).toEqual(["plan-c"]);

			act(() => frame.frameDoc.getElementById("tab-two")!.click());
			expect(frame.frameDoc.getElementById("tab-two")?.getAttribute("aria-selected")).toBe("true");
			expect(frame.frameDoc.getElementById("t1")?.hidden).toBe(true);
			expect(frame.frameDoc.getElementById("t2")?.hidden).toBe(false);

			const error = new ErrorEvent("error", { message: "render failed", filename: "/artifact.html?cap=secret", lineno: 42 });
			frame.frameWin.dispatchEvent(error);
			expect(frame.hostToParent).toEqual(expect.arrayContaining([
				expect.objectContaining({ type: "leaf:frame-error", name: "Error", message: "render failed", source: "/artifact.html", lineno: 42 }),
			]));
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

describe("PDF and tabular deliverable auto-linking and preview", () => {
	describe("PDF & binary/tabular deliverables auto-linking, classification, preview and download", () => {
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(() => {
			(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
			container = document.createElement("div");
			document.body.appendChild(container);
			root = createRoot(container);
		});

		afterEach(() => {
			act(() => root.unmount());
			container.remove();
		});

		it("auto-links bare deliverable paths for pdf, csv, tsv, json, txt, office docs, and archives", () => {
			const md = [
				"核心产出：deliverables/I4349/report.pdf、deliverables/I4349/metrics.csv、deliverables/I4349/raw.tsv。",
				"结构化与文本：~/deliverables/I4349/config.json 与 /tmp/example-workspace/work/deliverables/I4349/notes.txt。",
				"办公与归档：deliverables/I4349/budget.xlsx、deliverables/I4349/spec.docx、deliverables/I4349/" +
					"deck.pptx、deliverables/I4349/release.tar.gz、deliverables/I4349/pack.zip。",
				"内联代码保持原样：`deliverables/I4349/ignored.pdf`",
				"外部链接保持原样：https://example.com/deliverables/I4349/remote.pdf",
				"越权路径忽略：deliverables/../secret.pdf",
			].join("\n");

			expect(extractBareDeliverablePaths(md)).toEqual([
				"deliverables/I4349/report.pdf",
				"deliverables/I4349/metrics.csv",
				"deliverables/I4349/raw.tsv",
				"~/deliverables/I4349/config.json",
				"/tmp/example-workspace/work/deliverables/I4349/notes.txt",
				"deliverables/I4349/budget.xlsx",
				"deliverables/I4349/spec.docx",
				"deliverables/I4349/deck.pptx",
				"deliverables/I4349/release.tar.gz",
				"deliverables/I4349/pack.zip",
			]);

			const linked = linkifyMarkdownRefs(md);
			expect(linked).toContain("[report.pdf](#leaf-embed:deliverables%2FI4349%2Freport.pdf)");
			expect(linked).toContain("[metrics.csv](#leaf-embed:deliverables%2FI4349%2Fmetrics.csv)");
			expect(linked).toContain("[budget.xlsx](#leaf-embed:deliverables%2FI4349%2Fbudget.xlsx)");
			expect(linked).toContain("[release.tar.gz](#leaf-embed:deliverables%2FI4349%2Frelease.tar.gz)");
			expect(linked).toContain("`deliverables/I4349/ignored.pdf`");
			expect(linked).toContain("https://example.com/deliverables/I4349/remote.pdf");
			expect(linked).toContain("deliverables/../secret.pdf");

			const tabs = collectIssueArtifactTabs({
				id: "I4349",
				title: "Deliverables",
				state: "doing",
				priority: 1,
				updatedAt: 1000,
				hasArtifacts: true,
				artifactCount: 4,
				sources: [],
				body: "见 deliverables/I4349/report.pdf 与 deliverables/I4349/budget.xlsx 与 deliverables/I4349/" +
					"metrics.csv 与 deliverables/I4349/release.tar.gz",
			});
			expect(tabs.map((t) => [t.label, t.kind])).toEqual([
				["report.pdf", "pdf"],
				["budget.xlsx", "binary"],
				["metrics.csv", "csv"],
				["release.tar.gz", "binary"],
			]);
		});

		it("classifies pdf and common binary/office/archive extensions without falling back to code", () => {
			expect(inferFileArtifactKind("deliverables/I1/report.pdf")).toBe("pdf");
			expect(inferFileArtifactKind("deliverables/I1/report.PDF?v=2")).toBe("pdf");
			expect(inferFileArtifactKind("deliverables/I1/no-ext", "pdf")).toBe("pdf");
			expect(inferFileArtifactKind("deliverables/I1/data.csv")).toBe("csv");
			expect(inferFileArtifactKind("deliverables/I1/data.tsv")).toBe("csv");
			expect(inferFileArtifactKind("deliverables/I1/sheet.xlsx")).toBe("binary");
			expect(inferFileArtifactKind("deliverables/I1/doc.docx")).toBe("binary");
			expect(inferFileArtifactKind("deliverables/I1/slides.pptx")).toBe("binary");
			expect(inferFileArtifactKind("deliverables/I1/archive.zip")).toBe("binary");
			expect(inferFileArtifactKind("deliverables/I1/bundle.tar.gz")).toBe("binary");
			expect(inferFileArtifactKind("deliverables/I1/app.dmg")).toBe("binary");
			expect(inferFileArtifactKind("deliverables/I1/data.json")).toBe("code");
			expect(inferFileArtifactKind("deliverables/I1/notes.txt")).toBe("txt");

			expect(resolveRefAction("deliverables/I1/report.pdf")).toMatchObject({
				kind: "artifact",
				tab: { kind: "pdf", label: "report.pdf", path: "deliverables/I1/report.pdf" },
			});
			expect(resolveRefAction("deliverables/I1/sheet.xlsx")).toMatchObject({
				kind: "artifact",
				tab: { kind: "binary", label: "sheet.xlsx", path: "deliverables/I1/sheet.xlsx" },
			});
			const pageRoute = `/api/deliverables/${encodeURIComponent("deliverables/I1/report.html")}/1/page`;
			expect(resolveRefAction(pageRoute, "route")).toMatchObject({
				kind: "artifact",
				tab: { kind: "html", label: "report.html", path: "deliverables/I1/report.html" },
			});
		});

		it("normalizes /api/deliverables/:path/:v JSON view URLs to /raw for raw and download helpers", () => {
			const tab: WireArtifactTab = { id: "pdf1", kind: "pdf", label: "report.pdf", url: "/api/deliverables/report.pdf/1" };
			expect(resolveImageArtifactUrl(tab)).toBe("/api/deliverables/report.pdf/1/raw");
			expect(resolveArtifactRawUrl(tab)).toBe("/api/deliverables/report.pdf/1/raw");
			expect(resolveArtifactDownloadUrl(tab)).toBe("/api/deliverables/report.pdf/1/raw?download=1");
		});

		it("renders native PDF preview with open-in-new-tab and download links without calling /api/work-file", async () => {
			const tab: WireArtifactTab = { id: "pdf", kind: "pdf", label: "report.pdf", path: "deliverables/I4349/report.pdf" };
			const calls: Array<{ url: string; method: string }> = [];
			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				calls.push({ url: String(input), method: init?.method ?? "GET" });
				return new Response(null, { status: 200, headers: { "content-type": "application/pdf",
					"content-length": "42000" } });
			});

			act(() => root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} />));
			await flushMicrotasks();

			expect(calls).toEqual([{ url: "/api/deliverables/deliverables%2FI4349%2Freport.pdf/1/raw", method: "HEAD" }]);
			expect(container.querySelector("[data-artifact-error]")).toBeNull();
			expect(container.querySelector("[data-artifact-pdf]")).not.toBeNull();
			const frame = container.querySelector<HTMLIFrameElement>("[data-artifact-pdf-frame]");
			expect(frame?.tagName).toBe("IFRAME");
			expect(frame?.getAttribute("src")).toBe("/api/deliverables/deliverables%2FI4349%2Freport.pdf/1/raw");
			expect(frame?.getAttribute("referrerpolicy")).toBe("no-referrer");
			expect(container.querySelector<HTMLAnchorElement>("[data-artifact-pdf-open]")?.getAttribute("href")).toBe(
				"/api/deliverables/deliverables%2FI4349%2Freport.pdf/1/raw",
			);
			const dl = container.querySelector<HTMLAnchorElement>("[data-artifact-download]");
			expect(dl?.getAttribute("href")).toBe("/api/deliverables/deliverables%2FI4349%2Freport.pdf/1/raw?download=1");
			expect(dl?.getAttribute("download")).toBe("report.pdf");

			const nextTab: WireArtifactTab = { id: "pdf2", kind: "pdf", label: "appendix.pdf",
				path: "deliverables/I4349/appendix.pdf" };
			act(() => root.render(<ArtifactViewer tab={nextTab} cache={new ColdCache()} fetchImpl={fetchImpl} />));
			await flushMicrotasks();

			const nextFrame = container.querySelector<HTMLIFrameElement>("[data-artifact-pdf-frame]");
			expect(nextFrame).not.toBeNull();
			expect(nextFrame).not.toBe(frame);
			expect(nextFrame?.getAttribute("src")).toBe("/api/deliverables/deliverables%2FI4349%2Fappendix.pdf/1/raw");
		});

		it("shows not-found state when PDF HEAD probe returns 404 and blocks unsafe PDF URLs", async () => {
			const missingTab: WireArtifactTab = { id: "missing", kind: "pdf", label: "gone.pdf",
				path: "deliverables/I4349/gone.pdf" };
			const fetch404: typeof fetch = vi.fn(async () => new Response(null, { status: 404 }));
			act(() => root.render(<ArtifactViewer tab={missingTab} cache={new ColdCache()} fetchImpl={fetch404} />));
			await flushMicrotasks();
			expect(container.querySelector('[data-artifact-not-found="file"]')).not.toBeNull();

			const unsafeTab: WireArtifactTab = { id: "unsafe", kind: "pdf", label: "bad.pdf", url: "javascript:alert(1)" };
			act(() => root.render(<ArtifactViewer tab={unsafeTab} cache={new ColdCache()} fetchImpl={fetch404} />));
			await flushMicrotasks();
			expect(container.querySelector("[data-artifact-pdf-blocked]")).not.toBeNull();
		});

		it("renders Chinese file info card with download button for binary deliverables without calling /api/work-file",
			async () => {
			const tab: WireArtifactTab = { id: "xlsx", kind: "binary", label: "budget.xlsx",
				path: "deliverables/I4349/budget.xlsx" };
			const calls: Array<{ url: string; method: string }> = [];
			const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
				calls.push({ url: String(input), method: init?.method ?? "GET" });
				return new Response(null, {
					status: 200,
					headers: {
						"content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
						"content-length": "15360",
					},
				});
			});

			act(() => root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} />));
			await flushMicrotasks();

			expect(calls).toEqual([{ url: "/api/deliverables/deliverables%2FI4349%2Fbudget.xlsx/1/raw", method: "HEAD" }]);
			const card = container.querySelector("[data-artifact-binary]");
			expect(card).not.toBeNull();
			expect(card?.textContent).toContain("budget.xlsx");
			expect(card?.textContent).toContain("电子表格");
			expect(card?.textContent).toContain("XLSX");
			expect(card?.textContent).toContain("15.0 KB");
			expect(card?.textContent).toContain("下载原文件");
			expect(container.querySelector<HTMLAnchorElement>("[data-artifact-download]")?.getAttribute("href")).toBe(
				"/api/deliverables/deliverables%2FI4349%2Fbudget.xlsx/1/raw?download=1",
			);
		});

		it(
			"gracefully falls back to binary card when /api/work-file returns 400 refused binary file for an unknown extension",
			async () => {
			const tab: WireArtifactTab = { id: "ckpt", kind: "code", label: "weights.ckpt",
				path: "deliverables/I4349/weights.ckpt" };
			const fetchImpl: typeof fetch = vi.fn(async () =>
				Response.json({ code: "refused", error: "deliverables/I4349/weights.ckpt is a binary file" }, { status: 400 }),
			);

			act(() => root.render(<ArtifactViewer tab={tab} cache={new ColdCache()} fetchImpl={fetchImpl} />));
			await flushMicrotasks();

			expect(container.querySelector("[data-artifact-error]")).toBeNull();
			const card = container.querySelector("[data-artifact-binary]");
			expect(card).not.toBeNull();
			expect(card?.textContent).toContain("weights.ckpt");
			expect(container.querySelector<HTMLAnchorElement>("[data-artifact-download]")?.getAttribute("href")).toBe(
				"/api/deliverables/deliverables%2FI4349%2Fweights.ckpt/1/raw?download=1",
			);
		});

		it(
			"never dumps WireFileView metadata JSON into CodeDiffView when /api/deliverables/:path/:v " +
				"omits text for PDF or binary",
			async () => {
			const pdfMetaTab: WireArtifactTab = {
				id: "meta-pdf",
				kind: "code",
				label: "report.pdf",
				url: "/api/deliverables/deliverables%2FI4349%2Freport.pdf/1",
			};
			const fetchPdfMeta: typeof fetch = vi.fn(async () =>
				Response.json({
					n: 0,
					name: "report.pdf",
					format: "pdf",
					mime: "application/pdf",
					size: 20480,
					raw: "/api/deliverables/deliverables%2FI4349%2Freport.pdf/1/raw",
				}),
			);
			act(() => root.render(<ArtifactViewer tab={pdfMetaTab} cache={new ColdCache()} fetchImpl={fetchPdfMeta} />));
			await flushMicrotasks();
			expect(container.querySelector("[data-artifact-pdf]")).not.toBeNull();
			expect(container.textContent).not.toContain('"format"');

			const binMetaTab: WireArtifactTab = {
				id: "meta-bin",
				kind: "code",
				label: "custom.dat",
				url: "/api/deliverables/deliverables%2FI4349%2Fcustom.dat/1",
			};
			const fetchBinMeta: typeof fetch = vi.fn(async () =>
				Response.json({
					n: 0,
					name: "custom.dat",
					format: "other",
					mime: "application/octet-stream",
					size: 8192,
					raw: "/api/deliverables/deliverables%2FI4349%2Fcustom.dat/1/raw",
				}),
			);
			act(() => root.render(<ArtifactViewer tab={binMetaTab} cache={new ColdCache()} fetchImpl={fetchBinMeta} />));
			await flushMicrotasks();
			const card = container.querySelector("[data-artifact-binary]");
			expect(card).not.toBeNull();
			expect(card?.textContent).toContain("8.0 KB");
			expect(container.textContent).not.toContain('"format"');
			expect(container.querySelector<HTMLAnchorElement>("[data-artifact-download]")?.getAttribute("href")).toBe(
				"/api/deliverables/deliverables%2FI4349%2Fcustom.dat/1/raw?download=1",
			);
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
