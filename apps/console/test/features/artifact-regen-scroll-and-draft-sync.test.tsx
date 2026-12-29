// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRIDGE_RUNTIME } from "@leaf/platform/artifact-bridge";
import { injectArtifactDraft } from "@/app/artifact-draft.ts";
import { clearDraft, draftKeyForIssue, readDraft, resetDraftMemory, writeDraft } from "@/core/state/drafts.ts";
import { previewTop, readingKey, resetReadingMemory } from "@/core/state/reading-memory.ts";
import { ToastHost } from "@/ui/feedback/Toast.tsx";
import { FrameHost } from "@/ui/frame/FrameHost.tsx";

interface LeafBridgeApi {
	isConnected: () => boolean;
	toggleDraftItem: (
		id: string,
		text: string,
		opts?: { group?: string },
	) => Promise<{ ok: boolean; status?: string; selected?: boolean; error?: string }>;
	getDraftItems: () => Array<{ id: string; group?: string }>;
}

const REPORT_V1_HTML = `
	<h1>方案甲：边缘网关缓存 (v1)</h1>
	<button type="button" id="btn-a" data-item="opt-a" data-group="plan" aria-pressed="false">方案 A（v1 预算 5 万）</button>
	<button type="button" id="btn-b" data-item="opt-b" data-group="plan" aria-pressed="false">方案 B（仅开启静态压缩）</button>
	<button type="button" id="btn-c" data-item="opt-c" data-group="plan" aria-pressed="false">方案 C（全站静态化）</button>
	<button type="button" id="btn-extra" data-item="extra-1" aria-pressed="false">保留灰度回滚开关</button>
`;

const REPORT_V2_HTML = `
	<h1>方案甲：边缘网关缓存 (v2 更新版)</h1>
	<button type="button" id="btn-a" data-item="opt-a" data-group="plan" aria-pressed="false">方案 A（v2 预算暴涨至 50 万）</button>
	<button type="button" id="btn-b" data-item="opt-b" data-group="plan" aria-pressed="false">方案 B（仅开启静态压缩）</button>
	<button type="button" id="btn-c" data-item="opt-c" data-group="plan" aria-pressed="false">方案 C（全站静态化）</button>
	<button type="button" id="btn-extra" data-item="extra-1" aria-pressed="false">保留灰度回滚开关</button>
`;

describe("HTML deliverable regeneration scroll retention, option text drift protection, and edited radio group toast", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		resetReadingMemory(false);
		localStorage.clear();
		resetDraftMemory();
		sessionStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		for (const closeBtn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-toast-host] button[aria-label="关闭提示"]'))) {
			act(() => closeBtn.click());
		}
		act(() => root.unmount());
		container.remove();
		resetReadingMemory(false);
		localStorage.clear();
		sessionStorage.clear();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	function renderDeliverable(opts: {
		issueId?: string;
		sourceId?: string;
		srcDoc: string;
		bodyHtml: string;
		scrollHeight?: number;
		viewportHeight?: number;
	}) {
		const issueId = opts.issueId ?? "I301";
		const key = draftKeyForIssue(issueId);
		const scrollHeight = opts.scrollHeight ?? 2600;
		const viewportHeight = opts.viewportHeight ?? 800;

		act(() => {
			root.render(
				<div>
					<ToastHost />
					<FrameHost
						title="方案评审"
						srcDoc={opts.srcDoc}
						sourceId={opts.sourceId}
						issueId={issueId}
						capability="cap-regen"
						fillHeight
						onDraft={(req) => injectArtifactDraft(req, key)}
					/>
				</div>,
			);
		});

		const iframe = container.querySelector("iframe")!;
		const frameWin = iframe.contentWindow as Window & {
			Event: typeof Event;
			Function: FunctionConstructor;
			MessageEvent: typeof MessageEvent;
			leafBridge?: LeafBridgeApi;
		};
		const frameDoc = iframe.contentDocument!;
		frameDoc.body.innerHTML = opts.bodyHtml;

		let currentScrollY = 0;
		Object.defineProperty(frameDoc.documentElement, "scrollHeight", { configurable: true, get: () => scrollHeight });
		Object.defineProperty(frameDoc.documentElement, "clientHeight", { configurable: true, get: () => viewportHeight });
		Object.defineProperty(frameDoc.body, "scrollHeight", { configurable: true, get: () => scrollHeight });
		Object.defineProperty(frameWin, "innerHeight", { configurable: true, get: () => viewportHeight });
		Object.defineProperty(frameWin, "scrollY", { configurable: true, get: () => currentScrollY });
		frameWin.scrollTo = ((arg?: ScrollToOptions | number, y?: number) => {
			const top = typeof arg === "number" ? (y ?? 0) : (arg?.top ?? 0);
			currentScrollY = Math.max(0, Math.min(top, Math.max(0, scrollHeight - viewportHeight)));
		}) as typeof window.scrollTo;

		const hostMessages: Array<Record<string, unknown>> = [];
		vi.spyOn(frameWin, "postMessage").mockImplementation((data: unknown) => {
			hostMessages.push(data as Record<string, unknown>);
			frameWin.dispatchEvent(new frameWin.MessageEvent("message", { source: frameWin.parent, data }));
		});
		vi.spyOn(frameWin.parent, "postMessage").mockImplementation((data: unknown) => {
			window.dispatchEvent(new MessageEvent("message", { source: frameWin, origin: "null", data }));
		});

		new frameWin.Function(BRIDGE_RUNTIME)();

		for (const btn of Array.from(frameDoc.querySelectorAll<HTMLButtonElement>("button[data-item]"))) {
			btn.addEventListener("click", async () => {
				const id = btn.dataset.item!;
				const group = btn.dataset.group;
				const text = btn.textContent!.trim();
				const peers = group ? Array.from(frameDoc.querySelectorAll<HTMLButtonElement>(`button[data-group="${group}"]`)) : [btn];
				const res = await frameWin.leafBridge!.toggleDraftItem(id, text, group ? { group } : undefined);
				if (res?.ok) peers.forEach((b) => b.setAttribute("aria-pressed", String(b === btn && Boolean(res.selected))));
			});
		}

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

		const userScrollTo = (nextTop: number) => {
			act(() => {
				frameWin.dispatchEvent(new frameWin.Event("wheel"));
				currentScrollY = Math.max(0, Math.min(nextTop, Math.max(0, scrollHeight - viewportHeight)));
				frameWin.dispatchEvent(new frameWin.Event("scroll"));
			});
		};

		const clickOption = async (btnId: string) => {
			vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true, hasBeenActive: true } });
			Object.defineProperty(frameWin.navigator, "userActivation", {
				configurable: true,
				value: { isActive: true, hasBeenActive: true },
			});
			const btn = frameDoc.getElementById(btnId) as HTMLButtonElement;
			act(() => {
				btn.focus();
				iframe.focus();
				btn.click();
			});
			await flush();
		};

		const pressed = (btnId: string) => frameDoc.getElementById(btnId)?.getAttribute("aria-pressed");
		const toasts = () => Array.from(container.querySelectorAll("[data-toast-host] [role='status'] span")).map((n) => n.textContent);

		return {
			iframe,
			frameWin,
			frameDoc,
			key,
			hostMessages,
			getScrollY: () => currentScrollY,
			userScrollTo,
			clickOption,
			pressed,
			toasts,
			flush,
		};
	}

	it("preserves reading scrollTop across live v1->v2 HTML regeneration and clamps when v3 shrinks, while pure inline srcDoc falls back to content hash", () => {
		const sourceId = "deliverables/I301/plan-a.html";
		const v1 = renderDeliverable({
			issueId: "I301",
			sourceId,
			srcDoc: '<base href="/api/deliverables/plan-a/1/page/cap1/"><h1>v1</h1>',
			bodyHtml: REPORT_V1_HTML,
			scrollHeight: 2600,
			viewportHeight: 800,
		});
		expect(v1.getScrollY()).toBe(0);

		// User reads down to 950px in v1.
		v1.userScrollTo(950);
		expect(v1.getScrollY()).toBe(950);
		expect(previewTop(readingKey("I301"), "html:/deliverables/I301/plan-a.html")).toBe(950);

		// Agent regenerates plan-a.html (v2 content + rotated base capability) -> hot-refresh restores 950px instead of 0px.
		const v2 = renderDeliverable({
			issueId: "I301",
			sourceId,
			srcDoc: '<base href="/api/deliverables/plan-a/1/page/cap2/"><h1>v2 updated</h1><p>extra metrics</p>',
			bodyHtml: REPORT_V2_HTML,
			scrollHeight: 3000,
			viewportHeight: 800,
		});
		expect(v2.hostMessages[0]).toMatchObject({ leaf: "challenge", scrollTop: 950 });
		expect(v2.getScrollY()).toBe(950);

		// Agent regenerates a concise v3 (scrollHeight=1220, viewport=800 -> max scrollTop=420) -> clamps cleanly to 420px.
		const v3 = renderDeliverable({
			issueId: "I301",
			sourceId,
			srcDoc: '<base href="/api/deliverables/plan-a/1/page/cap3/"><h1>v3 concise</h1>',
			bodyHtml: REPORT_V2_HTML,
			scrollHeight: 1220,
			viewportHeight: 800,
		});
		expect(v3.getScrollY()).toBe(420);
		expect(previewTop(readingKey("I301"), "html:/deliverables/I301/plan-a.html")).toBe(420);

		// Different deliverable path in the same issue starts at 0px; different issue starts at 0px.
		const sibling = renderDeliverable({
			issueId: "I301",
			sourceId: "deliverables/I301/plan-b.html",
			srcDoc: "<h1>plan-b</h1>",
			bodyHtml: "<p>sibling</p>",
		});
		expect(sibling.getScrollY()).toBe(0);

		const otherIssue = renderDeliverable({
			issueId: "I302",
			sourceId: "deliverables/I302/plan-a.html",
			srcDoc: "<h1>other issue</h1>",
			bodyHtml: "<p>other</p>",
		});
		expect(otherIssue.getScrollY()).toBe(0);

		// Pure inline srcDoc (no sourceId and no src) falls back to content hash.
		const inlineA = renderDeliverable({
			issueId: "I301",
			sourceId: undefined,
			srcDoc: '<base href="/api/deliverables/inline/1/page/cap1/"><p>inline body A</p>',
			bodyHtml: "<p>inline body A</p>",
		});
		inlineA.userScrollTo(360);
		const inlineSameBody = renderDeliverable({
			issueId: "I301",
			sourceId: undefined,
			srcDoc: '<base href="/api/deliverables/inline/1/page/cap2/"><p>inline body A</p>',
			bodyHtml: "<p>inline body A</p>",
		});
		expect(inlineSameBody.getScrollY()).toBe(360);
		const inlineChangedBody = renderDeliverable({
			issueId: "I301",
			sourceId: undefined,
			srcDoc: "<p>inline body B</p>",
			bodyHtml: "<p>inline body B</p>",
		});
		expect(inlineChangedBody.getScrollY()).toBe(0);
	});

	it("never highlights a v2 button whose option text drifted from the composer draft, and replaces unedited v1 text on explicit v2 click", async () => {
		const sourceId = "/api/deliverables/I301/plan-a.html";
		const v1 = renderDeliverable({
			issueId: "I301",
			sourceId,
			srcDoc: "<h1>v1</h1>",
			bodyHtml: REPORT_V1_HTML,
		});

		await v1.clickOption("btn-a");
		await v1.clickOption("btn-extra");
		expect(readDraft(v1.key)).toBe("方案 A（v1 预算 5 万）\n\n保留灰度回滚开关");
		expect(v1.pressed("btn-a")).toBe("true");
		expect(v1.pressed("btn-extra")).toBe("true");

		// Hot-refresh to v2 where opt-a changed from 5 万 to 50 万 while extra-1 stayed unchanged.
		const v2 = renderDeliverable({
			issueId: "I301",
			sourceId,
			srcDoc: "<h1>v2</h1>",
			bodyHtml: REPORT_V2_HTML,
		});
		expect(v2.frameDoc.getElementById("btn-a")?.textContent).toBe("方案 A（v2 预算暴涨至 50 万）");
		expect(v2.pressed("btn-a")).toBe("false");
		expect(v2.pressed("btn-extra")).toBe("true");
		expect(v2.frameWin.leafBridge?.getDraftItems()).toEqual([{ id: "extra-1" }]);
		expect(readDraft(v2.key)).toBe("方案 A（v1 预算 5 万）\n\n保留灰度回滚开关");

		// Clicking the unhighlighted v2 opt-a replaces the unedited v1 choice in-place and lights up btn-a.
		await v2.clickOption("btn-a");
		expect(v2.pressed("btn-a")).toBe("true");
		expect(readDraft(v2.key)).toBe("方案 A（v2 预算暴涨至 50 万）\n\n保留灰度回滚开关");
		expect(v2.toasts()).toEqual([]);

		// If the user manually edited opt-a before another regeneration, v3 keeps btn-a unhighlighted and clicking appends with toast.
		act(() => {
			writeDraft(v2.key, "方案 A（我手改为预算上限 8 万）\n\n保留灰度回滚开关");
		});
		await v2.flush();
		expect(v2.pressed("btn-a")).toBe("false");

		const v3 = renderDeliverable({
			issueId: "I301",
			sourceId,
			srcDoc: "<h1>v3</h1>",
			bodyHtml: REPORT_V2_HTML.replace("50 万", "12 万"),
		});
		expect(v3.pressed("btn-a")).toBe("false");
		expect(v3.pressed("btn-extra")).toBe("true");

		await v3.clickOption("btn-a");
		expect(v3.pressed("btn-a")).toBe("true");
		expect(readDraft(v3.key)).toBe("方案 A（我手改为预算上限 8 万）\n\n保留灰度回滚开关\n\n方案 A（v2 预算暴涨至 12 万）");
		expect(v3.toasts()).toContain("你已修改过上次插入的内容，新内容已追加到草稿末尾");
	});

	it("shows retention toast when user manually edits a radio choice and then clicks a mutually exclusive sibling option", async () => {
		const frame = renderDeliverable({
			issueId: "I301",
			sourceId: "/api/deliverables/I301/plan-a.html",
			srcDoc: "<h1>v1</h1>",
			bodyHtml: REPORT_V1_HTML,
		});

		// 1. Select opt-a, then manually edit budget in composer draft.
		await frame.clickOption("btn-a");
		expect(readDraft(frame.key)).toBe("方案 A（v1 预算 5 万）");
		expect(frame.pressed("btn-a")).toBe("true");
		expect(frame.toasts()).toEqual([]);

		act(() => {
			writeDraft(frame.key, "方案 A（预算砍到 3 万）");
		});
		await frame.flush();
		expect(frame.pressed("btn-a")).toBe("false");

		// 2. Click mutually exclusive sibling opt-b in the same group ("plan") -> preserves edit, appends opt-b, and pops Toast!
		await frame.clickOption("btn-b");
		expect(frame.pressed("btn-a")).toBe("false");
		expect(frame.pressed("btn-b")).toBe("true");
		expect(readDraft(frame.key)).toBe("方案 A（预算砍到 3 万）\n\n方案 B（仅开启静态压缩）");
		expect(frame.toasts()).toEqual(["你已修改过上次插入的内容，新内容已追加到草稿末尾"]);

		// 3. Immediately switching to opt-c without editing opt-b replaces opt-b in-place without firing another toast.
		await frame.clickOption("btn-c");
		expect(frame.pressed("btn-b")).toBe("false");
		expect(frame.pressed("btn-c")).toBe("true");
		expect(readDraft(frame.key)).toBe("方案 A（预算砍到 3 万）\n\n方案 C（全站静态化）");
		expect(frame.toasts()).toHaveLength(1);

		// 4. Deleting the choice block completely (keeping only user prefix notes) and picking opt-b does NOT fire a false toast.
		for (const closeBtn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-toast-host] button[aria-label="关闭提示"]'))) {
			act(() => closeBtn.click());
		}
		act(() => {
			clearDraft(frame.key);
			writeDraft(frame.key, "新一轮补充说明");
		});
		await frame.flush();
		await frame.clickOption("btn-a");
		expect(readDraft(frame.key)).toBe("新一轮补充说明\n\n方案 A（v1 预算 5 万）");
		expect(frame.toasts()).toEqual([]);
		act(() => {
			writeDraft(frame.key, "新一轮补充说明\n\n");
		});
		await frame.flush();
		await frame.clickOption("btn-b");
		expect(readDraft(frame.key)).toBe("新一轮补充说明\n\n方案 B（仅开启静态压缩）");
		expect(frame.toasts()).toEqual([]);

		// 5. Clearing draft (send) resets group edit tracking so fresh user text + picking opt-a does not trigger a false toast.
		act(() => {
			clearDraft(frame.key);
			writeDraft(frame.key, "发送后重新补充说明");
		});
		await frame.flush();
		await frame.clickOption("btn-a");
		expect(readDraft(frame.key)).toBe("发送后重新补充说明\n\n方案 A（v1 预算 5 万）");
		expect(frame.toasts()).toEqual([]);
	});
});
