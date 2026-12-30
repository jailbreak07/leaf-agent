// @vitest-environment jsdom
import type { WireMessage } from "@/core/protocol/types.ts";
import { App } from "@/app/App.tsx";
import { resetWorkspaceDrafts } from "@/core/state/draft-attachments.ts";
import { clearDraft, draftKeyForIssue, draftKeyForThread, readDraftState } from "@/core/state/drafts.ts";
import { resetReadingMemory } from "@/core/state/reading-memory.ts";
import { coldCache } from "@/data/cold-cache.ts";
import { resetOwnerRailRuntime } from "@/data/owner-rail.ts";
import { syncEngine } from "@/data/sync-engine.ts";
import { syncStore } from "@/data/sync-store.ts";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flush, flushLazy, setTextareaValue } from "../helpers/dom.ts";
import { jsonRes, makeBootstrap, makeIssue } from "../helpers/fixtures.ts";
import { makeOwnerRail, makeOwnerRailItem, seedOwnerRail } from "../helpers/owner-rail.ts";
import { createDomHarness, type DomHarness } from "../helpers/render.ts";

const reqUrl = (input: RequestInfo | URL): string => (typeof input === "string" ? input
	: input instanceof URL ? input.href : input.url);

function makeMainMsg(overrides: Partial<WireMessage> & { id: string; text: string }): WireMessage {
	return {
		seq: 1,
		threadId: "main",
		issueId: null,
		role: "assistant",
		senderId: "root",
		createdAt: Date.now() - 1000,
		...overrides,
	};
}

function setViewport(width: number, height = 900) {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
	Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
	Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, value: width });
}

function activeTextareas(container: HTMLElement): HTMLTextAreaElement[] {
	return [...container.querySelectorAll<HTMLTextAreaElement>("textarea")].filter(
		(el) => !el.disabled && !el.closest("[inert], [aria-hidden='true'], .hidden"),
	);
}

function connectFrameBridge(iframe: HTMLIFrameElement): { source: Window; key: string; cap: string } {
	const source = iframe.contentWindow!;
	const spy = vi.spyOn(source, "postMessage");
	vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: true } });
	act(() => {
		iframe.dispatchEvent(new Event("load"));
		iframe.focus();
	});
	const initMsg = spy.mock.calls.find((call) => {
		const payload = call[0] as Record<string, unknown> | null;
		return Boolean(payload && typeof payload.key === "string" && typeof payload.cap === "string");
	})?.[0] as { key: string; cap: string } | undefined;
	if (!initMsg) throw new Error("FrameHost bridge init postMessage not captured");
	return { source, key: initMsg.key, cap: initMsg.cap };
}

async function flushFrames(): Promise<void> {
	await flush();
	await act(async () => {
		await new Promise((r) => setTimeout(r, 60));
	});
	await flush();
}

describe("collapsed issue chat, HTML choices and standalone conversation previews",
	() => {
	let dom: DomHarness;

	beforeEach(() => {
		dom = createDomHarness();
		localStorage.clear();
		sessionStorage.clear();
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		resetOwnerRailRuntime(syncStore);
		coldCache.clear();
		syncEngine.stop();
		vi.spyOn(syncEngine, "start").mockImplementation(() => {});
		vi.spyOn(syncEngine, "stop").mockImplementation(() => {});
		vi.spyOn(syncEngine, "onAuthChange").mockImplementation(() => {});
		syncStore.setAuthState({ checked: true, authenticated: true });
	});

	afterEach(() => {
		syncEngine.stop();
		dom.unmount();
		window.history.replaceState(null, "", "/");
		clearDraft(draftKeyForIssue("I55581"));
		clearDraft(draftKeyForIssue("I55211"));
		clearDraft(draftKeyForThread("main"));
		resetWorkspaceDrafts(true);
		resetReadingMemory(true);
		resetOwnerRailRuntime(syncStore);
		coldCache.clear();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it(
		"keeps desktop chat collapsed and preserves iframe focus during multi-choice HTML leafBridge " +
			"selection across fullscreen transitions, then sends the choices from the reopened chat",
		async () => {
		setViewport(1440, 900);
		const now = Date.now();
		const issue = makeIssue({
			id: "I55581",
			title: "桌面收起对话栏点选交互交付物",
			state: "doing",
			assigneeId: "root",
			openRequestCount: 1,
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "tab-decision", kind: "html", label: "decision.html",
				path: "deliverables/I55581/decision.html" }],
		});
		const q1 = {
			issueId: "I55581",
			inboxSeq: 11,
			requestNum: 1,
			requestRef: "Q1",
			senderId: "root",
			summary: "本周五切流我们采用方案 A 还是方案 B？",
			createdAt: now - 1000,
			resolvedAt: null,
			resolvedReason: null,
			resolvedBy: null,
			resolvedSourceSeq: null,
		} as const;
		let rail = makeOwnerRail({
			pending: [makeOwnerRailItem({ id: "I55581", title: issue.title, status: "doing", openRequestCount: 1,
				openRequests: [q1], attentionKind: "needs_reply" })],
		});
		const boot = makeBootstrap({ openIssues: [issue] });
		syncStore.hydrate(boot);
		seedOwnerRail(syncStore, { pending: rail.pending });

		const sentPayloads: Array<Record<string, unknown>> = [];
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = reqUrl(input);
			if (url.includes("/api/bootstrap")) return jsonRes(boot);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(rail);
			if (url.includes("/api/issues/I55581/say")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				sentPayloads.push(body);
				rail = makeOwnerRail({
					recent: [makeOwnerRailItem({ id: "I55581", title: issue.title, status: "doing", openRequestCount: 0,
						openRequests: [], attentionKind: null, section: "recent" })],
				});
				return jsonRes({ ok: true, seq: 90, inboxSeq: 90 });
			}
			if (url.includes("/api/issues/I55581")) {
				return jsonRes({ issue: { ...issue, body: "请审阅方案：\n\n![[deliverables/I55581/decision.html]]" }, replies: [] });
			}
			if (url.includes("/page")) {
				return new Response("<html><body><button>方案 A</button></body></html>", { status: 200, headers: {
					"content-type": "text/html" } });
			}
			return jsonRes({ ok: true });
		}));

		window.history.replaceState(null, "", "/issue/I55581");
		dom.render(<App />);
		await flushLazy(() => dom.container.querySelector('[data-ref-action="open-pane"]') !== null &&
			dom.container.querySelector("[data-chat-collapse]") !== null, 10_000);

		// Open HTML deliverable. Expanding the report now hides the right chat dock in the same action.
		act(() => { dom.container.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!.click(); });
		await flushLazy(() => dom.container.querySelector("[data-stage-fullscreen-toggle]") !== null, 10_000);
		expect(dom.container.querySelector("[data-issue-header-id]")?.textContent).toBe(issue.id);
		expect(dom.container.querySelector("[data-artifact-open-issue]")).toBeNull();
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!.click(); });
		await flush();
		await flushLazy(() => dom.container.querySelector("[data-artifact-html] iframe") !== null, 10_000);

		const shell = dom.container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		const draft = () => readDraftState(draftKeyForIssue(issue.id)).text;
		expect(shell.dataset.chatMode).toBe("collapsed");
		expect(activeTextareas(dom.container)).toHaveLength(0);

		// Trigger first leafBridge toggle inside focused HTML iframe
		const iframe = dom.container.querySelector<HTMLIFrameElement>("[data-artifact-html] iframe")!;
		const { source, key, cap } = connectFrameBridge(iframe);
		expect(document.activeElement).toBe(iframe);

		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source,
				origin: "null",
				data: { leaf: "draft", key, cap, id: "opt-1", mode: "toggle", itemId: "opt-1", text: "采用方案 A" },
			}));
		});
		await flushFrames();

		expect(shell.dataset.chatMode).toBe("collapsed");
		expect(dom.container.querySelector("[data-stage-controls] [data-chat-draft-pending] [data-chat-draft-dot]")).not.toBeNull();
		expect(dom.container.querySelector("[data-chat-reopen]")?.getAttribute("aria-label")).toBe("展开对话栏（草稿已更新）");
		expect(draft()).toBe("采用方案 A");
		expect(document.activeElement).toBe(iframe);

		// Second multi-select choice works uninterrupted with iframe still focused
		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source,
				origin: "null",
				data: { leaf: "draft", key, cap, id: "opt-2", mode: "toggle", itemId: "opt-2", text: "灰度比例 20%" },
			}));
		});
		await flushFrames();

		expect(shell.dataset.chatMode).toBe("collapsed");
		expect(document.activeElement).toBe(iframe);
		expect(draft()).toContain("采用方案 A");
		expect(draft()).toContain("灰度比例 20%");

		// Restore the docked chat column, then collapse it again to continue the iframe-only choice flow.
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-chat-reopen]")!.click(); });
		await flush();
		expect(shell.dataset.artifactsOpen).toBe("true");
		expect(shell.dataset.chatMode).toBe("dock");
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-chat-collapse]")!.click(); });
		await flush();
		expect(shell.dataset.chatMode).toBe("collapsed");
		act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
		expect(shell.dataset.artifactsOpen).toBe("true");
		expect(shell.dataset.chatMode).toBe("dock");
		expect(dom.container.querySelector("[data-artifact-html] iframe")).toBe(iframe);
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-stage-fullscreen-toggle]")!.click(); });
		expect(shell.dataset.chatMode).toBe("collapsed");
		act(() => { iframe.focus(); });
		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source,
				origin: "null",
				data: { leaf: "draft", key, cap, id: "opt-3", mode: "toggle", itemId: "opt-3", text: "保留监控告警" },
			}));
		});
		await flushFrames();
		expect(shell.dataset.chatMode).toBe("collapsed");
		expect(document.activeElement).toBe(iframe);
		expect(draft()).toContain("保留监控告警");
		expect(activeTextareas(dom.container)).toHaveLength(0);
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-chat-reopen]")!.click(); });
		await flushLazy(() => activeTextareas(dom.container).length === 1);
		const textarea = dom.container.querySelector<HTMLTextAreaElement>('[data-pane="chat"] textarea')!;
		expect(textarea.value).toContain("保留监控告警");
		act(() => { dom.container.querySelector<HTMLButtonElement>('[data-pane="chat"] [data-chat-send]')!.click(); });
		await flushLazy(() => sentPayloads.length === 1);
		expect(sentPayloads[0]?.text).toContain("采用方案 A");
		expect(sentPayloads[0]?.seenRequestSeqs).toEqual([11]);
		expect(dom.container.querySelector('[data-open-requests-summary="I55581"]')).toBeNull();
	});

	it("keeps one rightmost chat across split, fullscreen and narrow desktop previews",
		async () => {
		setViewport(1440, 900);
		const msg = makeMainMsg({
			id: "m-main-1",
			seq: 1,
			text: "主对话调研报告：\n\n![[docs/architecture-review.md]]\n\n![[notes/options.html]]",
		});
		const boot = makeBootstrap({ openIssues: [], recentMessages: [msg] });
		syncStore.hydrate(boot);

		const mainSent: Array<Record<string, unknown>> = [];
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = reqUrl(input);
			if (url.includes("/api/bootstrap")) return jsonRes(boot);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail());
			if (url.includes("/api/say")) {
				mainSent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return jsonRes({ ok: true, seq: 2, inboxSeq: 2 });
			}
			if (url.includes("/api/work-file")) {
				return jsonRes({ path: "docs/architecture-review.md", name: "architecture-review.md",
					kind: "markdown", text: "# 架构评审\n\n核心结论", size: 24 });
			}
			if (url.includes("/page")) {
				return new Response("<html><body><button>方案 B</button></body></html>", { status: 200, headers: {
					"content-type": "text/html" } });
			}
			return jsonRes({ ok: true });
		}));

		window.history.replaceState(null, "", "/");
		dom.render(<App />);
		await flushLazy(() => dom.container.querySelector(
			'[data-ref-embed-card="docs/architecture-review.md"] [data-ref-action="open-pane"]') !== null, 10_000);

		act(() => {
			dom.container.querySelector<HTMLButtonElement>(
				'[data-ref-embed-card="docs/architecture-review.md"] [data-ref-action="open-pane"]')!.click();
		});
		await flushLazy(() => dom.container.querySelector("[data-dominant-toggle]") !== null, 10_000);
		const main = dom.container.querySelector<HTMLElement>('[data-pane="main"]')!;
		const preview = dom.container.querySelector<HTMLElement>('[data-pane="artifacts"]')!;
		expect(preview.style.gridColumn).toBe("2");
		expect(main.style.gridColumn).toBe("3");
		const dominantComposer = main.querySelector<HTMLElement>("[data-chat-pane]")!;
		const dominantTextarea = dominantComposer.querySelector<HTMLTextAreaElement>("textarea")!;
		expect(activeTextareas(dom.container)).toHaveLength(1);

		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-dominant-toggle]")!.click(); });
		expect(main.hasAttribute("inert")).toBe(true);
		expect(preview.querySelector("textarea")).toBeNull();
		expect(dom.container.querySelectorAll("[data-chat-composer-bar]")).toHaveLength(1);
		expect(activeTextareas(dom.container)).toHaveLength(0);
		act(() => preview.querySelector<HTMLButtonElement>("[data-artifacts-followup-chat]")!.click());
		await flush();
		expect(activeTextareas(dom.container)).toEqual([dominantTextarea]);
		act(() => {
			dominantTextarea.focus();
			setTextareaValue(dominantTextarea, "结论清晰，按第二阶段直接推进");
		});
		act(() => { dominantComposer.querySelector<HTMLButtonElement>("[data-chat-send]")!.click(); });
		await flushLazy(() => mainSent.length === 1);
		expect(mainSent[0]?.text).toBe("结论清晰，按第二阶段直接推进");

		act(() => preview.querySelector<HTMLButtonElement>("[data-dominant-toggle]")!.click());
		act(() => {
			setViewport(780, 800);
			window.dispatchEvent(new Event("resize"));
		});
		await flush();
		expect(dom.container.querySelector('[data-pane="main"]')?.hasAttribute("inert")).toBe(true);
		expect(activeTextareas(dom.container)).toHaveLength(0);
		expect(preview.querySelector("textarea")).toBeNull();

		// 4. Open non-issue HTML artifact in main-chat dominant mode and toggle an option -> writes to main draft &
		// keeps iframe focus
		act(() => {
			setViewport(1440, 900);
			window.dispatchEvent(new Event("resize"));
		});
		await flush();
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-dominant-toggle]")!.click(); });
		await flush();
		act(() => {
			dom.container.querySelector<HTMLButtonElement>(
				'[data-ref-embed-card="notes/options.html"] [data-ref-action="open-pane"]')!.click();
		});
		await flushLazy(() => dom.container.querySelector("[data-artifact-html] iframe") !== null, 10_000);
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-dominant-toggle]")!.click(); });
		await flush();

		const htmlFrame = dom.container.querySelector<HTMLIFrameElement>("[data-artifact-html] iframe")!;
		const bridge = connectFrameBridge(htmlFrame);
		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source: bridge.source,
				origin: "null",
				data: { leaf: "draft", key: bridge.key, cap: bridge.cap, id: "main-opt", mode: "toggle",
					itemId: "main-opt", text: "采用方案 B" },
			}));
		});
		await flushFrames();
		expect(dominantTextarea.value).toBe("采用方案 B");
		expect(preview.querySelector("textarea")).toBeNull();
		expect(document.activeElement).toBe(htmlFrame);
		expect(activeTextareas(dom.container)).toHaveLength(0);

		act(() => {
			window.dispatchEvent(new MessageEvent("message", {
				source: bridge.source, origin: "null",
				data: { leaf: "draft", key: bridge.key, cap: bridge.cap, id: "main-quote",
					mode: "append", quote: true, text: "Excerpt" },
			}));
		});
		await flushFrames();
		expect(dominantTextarea.value).toContain("Excerpt");
		expect(activeTextareas(dom.container)).toEqual([dominantTextarea]);
		expect(main.hasAttribute("inert")).toBe(false);
		expect(preview.querySelector("iframe")).toBe(htmlFrame);
	});

	it(
		"returns from mobile preview to the only main chat before sending",
		async () => {
		setViewport(390, 844);
		const msg = makeMainMsg({
			id: "m-mob-1",
			seq: 1,
			text: "周报已生成：\n\n![[docs/weekly-summary.md]]",
		});
		const boot = makeBootstrap({ openIssues: [], recentMessages: [msg] });
		syncStore.hydrate(boot);

		const mainSent: Array<Record<string, unknown>> = [];
		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = reqUrl(input);
			if (url.includes("/api/bootstrap")) return jsonRes(boot);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail());
			if (url.includes("/api/say")) {
				mainSent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
				return jsonRes({ ok: true, seq: 3, inboxSeq: 3 });
			}
			if (url.includes("/api/work-file")) {
				return jsonRes({ path: "docs/weekly-summary.md", name: "weekly-summary.md", kind: "markdown",
					text: "# 本周总结\n\n进展顺利", size: 20 });
			}
			return jsonRes({ ok: true });
		}));

		window.history.replaceState(null, "", "/chat");
		dom.render(<App />);
		await flushLazy(() => dom.container.querySelector(
			'[data-ref-embed-card="docs/weekly-summary.md"] [data-ref-action="open-pane"]') !== null, 10_000);

		act(() => {
			dom.container.querySelector<HTMLButtonElement>(
				'[data-ref-embed-card="docs/weekly-summary.md"] [data-ref-action="open-pane"]')!.click();
		});
		await flushLazy(() => !!dom.container.querySelector("[data-artifacts-followup-chat]"));

		const shell = dom.container.querySelector<HTMLElement>("[data-workbench-shell]")!;
		expect(shell.getAttribute("data-compact-pane")).toBe("artifacts");
		expect(dom.container.querySelector("[data-artifacts-pane] textarea")).toBeNull();
		act(() => dom.container.querySelector<HTMLButtonElement>("[data-artifacts-followup-chat]")!.click());
		await flushLazy(() => !!dom.container.querySelector("[data-chat-pane] textarea"));
		const mobileComposer = dom.container.querySelector<HTMLElement>("[data-chat-pane]")!;
		const mobileTextarea = mobileComposer.querySelector<HTMLTextAreaElement>("textarea")!;
		expect(activeTextareas(dom.container)).toEqual([mobileTextarea]);

		act(() => {
			mobileTextarea.focus();
			setTextareaValue(mobileTextarea, "手机端已读周报，下周重点跟进性能");
		});
		act(() => { mobileComposer.querySelector<HTMLButtonElement>("[data-chat-send]")!.click(); });
		await flushLazy(() => mainSent.length === 1);
		expect(mainSent[0]?.text).toBe("手机端已读周报，下周重点跟进性能");
		expect(shell.getAttribute("data-compact-pane")).toBe("chat");
	});

	it.each([390, 1280])("opens only the issue chat on explicit body and report quotes at %ipx", async width => {
		setViewport(width);
		const issue = makeIssue({ state: "doing", hasArtifacts: true, artifactCount: 1,
			artifactTabs: [{ id: "report", kind: "md", label: "report.md", path: "reports/report.md" }] });
		const boot = makeBootstrap({ openIssues: [issue] });
		syncStore.hydrate(boot);
		vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
			const url = reqUrl(input);
			if (url.includes("/api/bootstrap")) return jsonRes(boot);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(makeOwnerRail());
			if (url.includes("/api/issues/" + issue.id)) return jsonRes({
				issue: { ...issue, body: "Original\n\n![[reports/report.md]]" }, replies: [],
			});
			if (url.includes("/api/work-file")) return jsonRes({ path: "reports/report.md", kind: "markdown", text: "Excerpt" });
			return jsonRes({ ok: true });
		});
		window.history.replaceState(null, "", "/issue/" + issue.id);
		dom.render(<App />);
		const get = (sel: string) => dom.container.querySelector<HTMLElement>(sel);
		const composer = () => get('[data-pane="chat"] textarea') as HTMLTextAreaElement | null;
		const quote = async (target: string, button: string) => {
			await flushLazy(() => !!get(target));
			expect(composer()).toBeNull();
			const range = document.createRange();
			range.selectNodeContents(get(target)!);
			let y = 120;
			range.getBoundingClientRect = () => new DOMRect(80, y, 100, 20);
			act(() => {
				window.getSelection()!.removeAllRanges();
				window.getSelection()!.addRange(range);
				document.dispatchEvent(new Event("selectionchange"));
			});
			const findButton = () => document.querySelector<HTMLButtonElement>(button);
			expect(findButton()).not.toBeNull();
			y = -30;
			act(() => { window.dispatchEvent(new Event("scroll")); });
			expect(findButton()).toBeNull();
			y = 120;
			act(() => { window.dispatchEvent(new Event("scroll")); });
			await act(async () => findButton()!.click());
			await flushLazy(() => !!composer());
			expect(activeTextareas(dom.container)).toEqual([composer()]);
			expect(get(":is([data-issue-detail-pane], [data-artifacts-pane]) textarea")).toBeNull();
			if (width >= 768) expect(document.activeElement).toBe(composer());
		};
		if (width >= 768) {
			await flushLazy(() => !!get("[data-chat-collapse]"));
			act(() => get("[data-chat-collapse]")!.click());
		}
		await quote("[data-issue-body] p", "[data-quote-selection]");
		expect(get("[data-quote-excerpt]")?.textContent).toBe("Original");
		expect(composer()?.value).not.toContain("Original");
		act(() => get(width >= 768 ? "[data-chat-collapse]" : '[data-pane="chat"] [data-mobile-issue-tab="detail"]')!.click());
		act(() => get('[data-ref-action="open-pane"]')!.click());
		await quote("[data-artifact-markdown] p", "[data-artifact-quote-selection]");
		expect(get("[data-quote-excerpt]")?.textContent).toBe("Original");
		expect(composer()?.value).not.toContain("Original");
		expect(composer()?.value).toContain("> Excerpt");
		if (width >= 768) {
			act(() => get("[data-quote-jump]")!.click());
			expect(get('[data-workspace-body="issue"]')?.hidden).toBe(false);
		}
		act(() => get("[data-quote-clear]")!.click());
		expect(get("[data-quote-strip]")).toBeNull();
		expect(composer()?.value).toContain("> Excerpt");
		expect(readDraftState(draftKeyForThread()).text).toBe("");
	});

	it(
		"keeps both the issue and the preview input-free when chat is collapsed, including pending decisions",
		async () => {
		setViewport(1440, 900);
		const now = Date.now();
		const issue = makeIssue({
			id: "I55211",
			title: "网关连接握手架构升级",
			state: "doing",
			assigneeId: "root",
			openRequestCount: 2,
			hasArtifacts: true,
			artifactCount: 1,
			artifactTabs: [{ id: "tab-r", kind: "md", label: "report.md", path: "deliverables/I55211/report.md" }],
		});
		const q1 = {
			issueId: "I55211",
			inboxSeq: 21,
			requestNum: 1,
			requestRef: "Q1",
			senderId: "root",
			summary: "本周五切流采用灰度还是全量？",
			createdAt: now - 2000,
			resolvedAt: null,
			resolvedReason: null,
			resolvedBy: null,
			resolvedSourceSeq: null,
		} as const;
		const q2 = {
			issueId: "I55211",
			inboxSeq: 22,
			requestNum: 2,
			requestRef: "Q2",
			senderId: "root",
			summary: "超时阈值是否调整为 8 秒？",
			createdAt: now - 1000,
			resolvedAt: null,
			resolvedReason: null,
			resolvedBy: null,
			resolvedSourceSeq: null,
		} as const;
		const rail = makeOwnerRail({
			pending: [makeOwnerRailItem({ id: "I55211", title: issue.title, status: "doing", openRequestCount: 2,
				openRequests: [q1, q2], attentionKind: "needs_reply" })],
		});
		const boot = makeBootstrap({ openIssues: [issue] });
		syncStore.hydrate(boot);
		seedOwnerRail(syncStore, { pending: rail.pending });

		vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
			const url = reqUrl(input);
			if (url.includes("/api/bootstrap")) return jsonRes(boot);
			if (url.includes("/api/issues/owner-rail")) return jsonRes(rail);
			if (url.includes("/api/issues/I55211")) {
				return jsonRes({ issue: { ...issue, body: "![[deliverables/I55211/report.md]]" }, replies: [] });
			}
			if (url.includes("/api/work-file")) {
				return jsonRes({ path: "deliverables/I55211/report.md", name: "report.md", kind: "markdown",
					text: "# 方案对比", size: 12 });
			}
			return jsonRes({ ok: true });
		}));

		window.history.replaceState(null, "", "/issue/I55211");
		dom.render(<App />);
		await flushLazy(() => dom.container.querySelector("[data-chat-collapse]") !== null &&
			dom.container.querySelector('[data-ref-action="open-pane"]') !== null, 10_000);

		const expectReadingOnly = () => {
			expect(dom.container.querySelector(":is([data-issue-detail-pane], [data-artifacts-pane]) :is(textarea, input, [data-chat-pane])")).toBeNull();
		};
		expectReadingOnly();
		expect(activeTextareas(dom.container)).toHaveLength(1);
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-chat-collapse]")!.click(); });
		expectReadingOnly();
		expect(activeTextareas(dom.container)).toHaveLength(0);
		act(() => { dom.container.querySelector<HTMLButtonElement>('[data-ref-action="open-pane"]')!.click(); });
		await flushLazy(() => !!dom.container.querySelector("[data-artifacts-pane] [data-chat-reopen]"));
		expectReadingOnly();
		expect(activeTextareas(dom.container)).toHaveLength(0);
		act(() => { dom.container.querySelector<HTMLButtonElement>("[data-chat-reopen]")!.click(); });
		await flushLazy(() => dom.container.querySelector('[data-pane="chat"] textarea') !== null);
		expectReadingOnly();
		expect(activeTextareas(dom.container)).toHaveLength(1);
	});
});
